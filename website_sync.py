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


def _clean_optional_str(value: object) -> str | None:
    if value is None:
        return None
    cleaned = str(value).strip()
    return cleaned or None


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


def _parse_order_time(raw_time: object) -> datetime | None:
    if not raw_time:
        return None
    text = str(raw_time).strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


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


def _build_order_record(order: dict) -> dict | None:
    order_id = _clean_optional_str(order.get("order_id"))
    sku = _clean_optional_str(order.get("sku"))
    parsed_time = _parse_order_time(order.get("order_time"))

    if not order_id or not sku or parsed_time is None:
        logger.warning(
            "Skipping invalid website order record: order_id=%r sku=%r order_time=%r",
            order.get("order_id"),
            order.get("sku"),
            order.get("order_time"),
        )
        return None

    quantity = int(order.get("quantity") or 0)
    unit_price = float(order.get("price_at_purchase") or 0)
    item_price = round(unit_price * (quantity if quantity > 0 else 1), 2)
    order_state = _clean_optional_str(order.get("order_state"))

    return {
        "amazon_order_id": f"HN-{order_id}",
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
        "ship_city": _clean_optional_str(order.get("ship_city")),
        "ship_state": _clean_optional_str(order.get("ship_state")),
        "ship_postal_code": _clean_optional_str(order.get("ship_postal_code")),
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

        website_orders = _extract_order_rows(raw_payload)
        if not website_orders:
            logger.info("No website orders found to sync.")
            await update_website_orders_sync_time(session, datetime.now(timezone.utc))
            return True

        batch: list[dict] = []
        for o in website_orders:
            try:
                record = _build_order_record(o)
                if record is not None:
                    batch.append(record)
            except Exception as e:
                order_id = o.get("order_id") if isinstance(o, dict) else repr(o)[:80]
                logger.error(f"Error processing website order {order_id}: {e}")

        if not batch:
            msg = f"Website orders endpoint returned {len(website_orders)} rows but none were valid"
            logger.warning(msg)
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
