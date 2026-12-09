import os
import json
import logging
from datetime import datetime, timezone
import httpx
from sqlalchemy.ext.asyncio import AsyncSession
from crud import (
    get_sync_meta,
    upsert_orders_batch,
    update_website_orders_sync_time,
    update_website_orders_sync_error,
)

logger = logging.getLogger("haltedb")

UPSERT_CHUNK_SIZE = 50
DEFAULT_LOOKBACK_DAYS = 30
MAX_CATCHUP_LOOKBACK_DAYS = 3650
SAFE_SAMPLE_FIELDS = (
    "id", "order_id", "orderId", "order_number", "orderNumber",
    "sku", "product_sku", "sku_code",
    "order_time", "created_at", "createdAt", "order_date",
    "order_state", "status", "state",
    "quantity", "price_at_purchase", "price", "unit_price", "total_amount",
)


def _clean_optional_str(value: object) -> str | None:
    if value is None:
        return None
    cleaned = str(value).strip()
    return cleaned or None


def _first_present(mapping: dict, keys: tuple[str, ...]) -> object:
    for k in keys:
        if k in mapping and mapping[k] is not None:
            return mapping[k]
    return None


def _parse_order_time(raw_time: object) -> datetime | None:
    if raw_time is None or raw_time == "":
        return None
    if isinstance(raw_time, (int, float)):
        ts = float(raw_time)
        if ts > 1e12:
            ts /= 1000.0
        return datetime.fromtimestamp(ts, tz=timezone.utc)
    if isinstance(raw_time, datetime):
        return raw_time if raw_time.tzinfo else raw_time.replace(tzinfo=timezone.utc)

    text = str(raw_time).strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
            try:
                dt = datetime.strptime(text, fmt)
                break
            except ValueError:
                dt = None
        if dt is None:
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _extract_order_rows(payload: object) -> list[dict]:
    """Normalize the response payload from halte.in/api/haltedb/orders into a list of dicts."""
    if isinstance(payload, str):
        stripped = payload.strip()
        if not stripped:
            return []
        try:
            payload = json.loads(stripped)
        except json.JSONDecodeError as exc:
            raise ValueError(f"Website API returned plain string instead of JSON list: {stripped[:300]}") from exc

    if isinstance(payload, dict):
        for key in ("orders", "data", "items", "results", "rows"):
            candidate = payload.get(key)
            if isinstance(candidate, list):
                payload = candidate
                break
        else:
            keys = list(payload.keys())[:10]
            raise ValueError(f"Website API returned dict without orders list (keys={keys}): {str(payload)[:300]}")

    if not isinstance(payload, list):
        raise ValueError(f"Website API returned {type(payload).__name__} instead of list: {str(payload)[:300]}")

    rows: list[dict] = []
    for item in payload:
        if isinstance(item, str):
            try:
                item = json.loads(item)
            except json.JSONDecodeError:
                logger.warning("Skipping non-JSON string element in website orders payload: %r", item[:120])
                continue
        if isinstance(item, dict):
            rows.append(item)
        else:
            logger.warning("Skipping non-dict element (%s) in website orders payload", type(item).__name__)
    return rows


def _expand_nested_order_rows(rows: list[dict]) -> list[dict]:
    """If an order dict wraps line items under items/order_items/line_items without top-level sku, expand it."""
    expanded: list[dict] = []
    for row in rows:
        has_sku = bool(_clean_optional_str(_first_present(row, ("sku", "product_sku", "sku_code", "variant_sku"))))
        nested = None
        if not has_sku:
            for item_key in ("items", "order_items", "line_items"):
                candidate = row.get(item_key)
                if isinstance(candidate, list) and candidate:
                    nested = candidate
                    break
        if nested is not None:
            for item in nested:
                if isinstance(item, dict):
                    merged = {**row, **item}
                    expanded.append(merged)
        else:
            expanded.append(row)
    return expanded


def _describe_invalid_payload(raw_payload: object, rows: list[dict], counts: dict[str, int]) -> str:
    top_info = f"top={type(raw_payload).__name__}"
    if isinstance(raw_payload, dict):
        top_info += f"{list(raw_payload.keys())[:8]}"

    sample = rows[0] if rows else {}
    row_keys = list(sample.keys())[:15]
    safe_preview = {k: sample[k] for k in SAFE_SAMPLE_FIELDS if k in sample}
    for nested_key in ("items", "order_items", "line_items"):
        if nested_key in sample and isinstance(sample[nested_key], list) and sample[nested_key]:
            first_item = sample[nested_key][0]
            if isinstance(first_item, dict):
                safe_preview[f"{nested_key}[0]_keys"] = list(first_item.keys())[:10]

    return (
        f"0/{len(rows)} valid ({top_info}; counts={counts}; "
        f"row0_keys={row_keys}; preview={json.dumps(safe_preview, default=str)[:280]})"
    )[:950]


def compute_catchup_lookback_days(
    configured_days: int,
    last_sync: datetime | None,
    now: datetime | None = None,
) -> tuple[bool, int]:
    """Expand lookback window automatically so prolonged sync gaps still recover."""
    base_days = max(1, configured_days)
    if last_sync is None:
        return True, base_days

    ref_now = now or datetime.now(timezone.utc)
    if last_sync.tzinfo is None:
        last_sync = last_sync.replace(tzinfo=timezone.utc)
    elapsed_days = max(0, int((ref_now - last_sync).total_seconds() // 86400) + 2)
    return False, min(MAX_CATCHUP_LOOKBACK_DAYS, max(base_days, elapsed_days))


def _build_order_record(order: dict, diagnostics: dict[str, int] | None = None) -> dict | None:
    order_id = _clean_optional_str(_first_present(order, ("order_id", "id", "orderId", "order_number", "orderNumber")))
    sku = _clean_optional_str(_first_present(order, ("sku", "product_sku", "sku_code", "variant_sku")))
    raw_time = _first_present(order, ("order_time", "created_at", "createdAt", "order_date", "orderDate"))
    parsed_time = _parse_order_time(raw_time)

    if not order_id or not sku or parsed_time is None:
        if diagnostics is not None:
            if not order_id:
                diagnostics["missing_order_id"] += 1
            if not sku:
                diagnostics["missing_sku"] += 1
            if parsed_time is None:
                diagnostics["bad_or_missing_time"] += 1
        logger.warning(
            "Skipping invalid website order record: order_id=%r sku=%r order_time=%r keys=%r",
            order_id,
            sku,
            raw_time,
            list(order.keys())[:12],
        )
        return None

    quantity = int(float(_first_present(order, ("quantity", "qty")) or 0))
    unit_price = float(_first_present(order, ("price_at_purchase", "unit_price", "price")) or 0)
    if unit_price == 0 and order.get("total_amount") is not None:
        total_amt = float(order.get("total_amount") or 0)
        item_price = round(total_amt, 2)
    else:
        item_price = round(unit_price * (quantity if quantity > 0 else 1), 2)

    order_state = _clean_optional_str(_first_present(order, ("order_state", "status", "state")))

    shipping = order.get("shipping_address")
    if isinstance(shipping, str):
        try:
            shipping = json.loads(shipping)
        except Exception:
            shipping = None
    if not isinstance(shipping, dict):
        shipping = {}

    return {
        "amazon_order_id": order_id if order_id.startswith("HN-") else f"HN-{order_id}",
        "purchase_date": parsed_time,
        "last_updated_date": parsed_time,
        "order_status": order_state,
        "fulfillment_channel": "Halte Website",
        "sales_channel": "halte.in",
        "sku": sku,
        "item_status": order_state,
        "quantity": quantity,
        "currency": "INR",
        "item_price": item_price,
        "ship_city": _clean_optional_str(order.get("ship_city") or shipping.get("city")),
        "ship_state": _clean_optional_str(order.get("ship_state") or shipping.get("state")),
        "ship_postal_code": _clean_optional_str(order.get("ship_postal_code") or shipping.get("zip_code") or shipping.get("pincode")),
    }


async def _upsert_with_fallback(session: AsyncSession, batch: list[dict]) -> int:
    synced_count = 0
    for i in range(0, len(batch), UPSERT_CHUNK_SIZE):
        chunk = batch[i : i + UPSERT_CHUNK_SIZE]
        try:
            await upsert_orders_batch(session, chunk)
            synced_count += len(chunk)
        except Exception as chunk_err:
            logger.error(
                "Website orders chunk upsert failed (%d rows), rolling back and retrying row-by-row: %s",
                len(chunk),
                chunk_err,
            )
            await session.rollback()
            for row in chunk:
                try:
                    await upsert_orders_batch(session, [row])
                    synced_count += 1
                except Exception as row_err:
                    logger.error(
                        "Failed upserting website order %s (sku=%s): %s",
                        row.get("amazon_order_id"),
                        row.get("sku"),
                        row_err,
                    )
                    await session.rollback()
    return synced_count


async def run_website_orders_sync(session: AsyncSession, sync_all: bool = False):
    logger.info(f"Starting Website Orders Sync (sync_all={sync_all})")

    api_url = (os.getenv("HALTE_NEXT_API_URL") or "https://halte.in").strip().strip("\"'")
    api_key = (
        os.getenv("HALTE_NEXT_API_KEY")
        or os.getenv("DASHBOARD_API_KEY")
        or os.getenv("HALTE_WEBSITE_API_KEY")
        or ""
    ).strip().strip("\"'")

    try:
        configured_days = int(os.getenv("WEBSITE_ORDERS_SYNC_LOOKBACK_DAYS", str(DEFAULT_LOOKBACK_DAYS)))
    except ValueError:
        configured_days = DEFAULT_LOOKBACK_DAYS

    if not api_key:
        msg = "Missing HALTE_NEXT_API_KEY or DASHBOARD_API_KEY in backend env"
        logger.error(msg)
        await update_website_orders_sync_error(session, msg)
        return False

    try:
        meta = await get_sync_meta(session)
        auto_sync_all, lookback_days = compute_catchup_lookback_days(
            configured_days, meta.last_website_orders_sync
        )
        effective_sync_all = sync_all or auto_sync_all

        url = f"{api_url.rstrip('/')}/api/haltedb/orders"
        params = {
            "sync_all": "true" if effective_sync_all else "false",
            "lookback_days": str(lookback_days),
        }
        headers = {"x-api-key": api_key}

        async with httpx.AsyncClient(timeout=60.0, follow_redirects=True) as client:
            resp = await client.get(url, params=params, headers=headers)
            resp.raise_for_status()
            raw_payload = resp.json()

        website_orders = _expand_nested_order_rows(_extract_order_rows(raw_payload))
        if not website_orders:
            logger.info("No website orders found to sync.")
            await update_website_orders_sync_time(session, datetime.now(timezone.utc))
            return True

        diagnostics = {"missing_order_id": 0, "missing_sku": 0, "bad_or_missing_time": 0, "exceptions": 0}
        batch: list[dict] = []
        for o in website_orders:
            try:
                record = _build_order_record(o, diagnostics=diagnostics)
                if record is not None:
                    batch.append(record)
            except Exception as e:
                diagnostics["exceptions"] += 1
                order_id = o.get("order_id") if isinstance(o, dict) else repr(o)[:80]
                logger.error(f"Error processing website order {order_id}: {e}")

        if not batch:
            msg = _describe_invalid_payload(raw_payload, website_orders, diagnostics)
            logger.warning("Website orders sync rejected all rows: %s", msg)
            await update_website_orders_sync_error(session, msg)
            return False

        synced_count = await _upsert_with_fallback(session, batch)
        if synced_count == 0:
            msg = f"Website orders sync wrote 0 of {len(batch)} records to database"
            logger.error(msg)
            await update_website_orders_sync_error(session, msg)
            return False

        await update_website_orders_sync_time(session, datetime.now(timezone.utc))
        if synced_count < len(batch):
            await update_website_orders_sync_error(
                session,
                f"Partial sync: saved {synced_count}/{len(batch)} website order items",
            )
        logger.info(f"Successfully synced {synced_count}/{len(batch)} website order items (lookback={lookback_days}d).")
        return synced_count == len(batch)

    except httpx.HTTPStatusError as e:
        msg = f"HTTP {e.response.status_code} from {e.request.url.host}: {e.response.text[:200]}"
        logger.error("Website orders sync failed: %s", msg)
        await update_website_orders_sync_error(session, msg)
        return False
    except Exception as e:
        msg = f"{type(e).__name__}: {e}"
        logger.error(f"Failed to sync website orders: {e}", exc_info=True)
        await update_website_orders_sync_error(session, msg)
        return False
