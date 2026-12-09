import pool from "@/lib/db";

const DEFAULT_HALTE_API_URL = "https://halte.in";
const DEFAULT_LOOKBACK_DAYS = 30;
const MAX_CATCHUP_LOOKBACK_DAYS = 3650;

export interface WebsiteSyncResult {
  ok: boolean;
  synced: number;
  totalFetched: number;
  lookbackDays: number;
  error: string | null;
}

export interface SyncStatusSnapshot {
  last_orders_sync: string | null;
  last_inventory_sync: string | null;
  last_website_orders_sync: string | null;
  last_website_orders_error: string | null;
  last_inbound_shipments_sync: string | null;
  last_inbound_shipments_error: string | null;
}

interface RawWebsiteOrder {
  id?: string | number | null;
  order_id?: string | number | null;
  orderId?: string | number | null;
  order_number?: string | number | null;
  order_time?: string | null;
  created_at?: string | null;
  createdAt?: string | null;
  order_state?: string | null;
  status?: string | null;
  sku?: string | null;
  product_sku?: string | null;
  sku_code?: string | null;
  quantity?: number | string | null;
  price_at_purchase?: number | string | null;
  unit_price?: number | string | null;
  price?: number | string | null;
  total_amount?: number | string | null;
  ship_city?: string | null;
  ship_state?: string | null;
  ship_postal_code?: string | null;
  items?: RawWebsiteOrder[] | null;
  order_items?: RawWebsiteOrder[] | null;
  line_items?: RawWebsiteOrder[] | null;
}

interface NormalizedWebsiteOrderRow {
  amazonOrderId: string;
  purchaseDate: string;
  orderStatus: string | null;
  sku: string;
  quantity: number;
  itemPrice: number;
  shipCity: string | null;
  shipState: string | null;
  shipPostalCode: string | null;
}

function extractOrderRows(payload: unknown): RawWebsiteOrder[] {
  let current: unknown = payload;
  if (typeof current === "string") {
    const trimmed = current.trim();
    if (!trimmed) return [];
    try {
      current = JSON.parse(trimmed);
    } catch {
      throw new Error(`Website API returned plain string instead of JSON list: ${trimmed.slice(0, 300)}`);
    }
  }

  if (current && typeof current === "object" && !Array.isArray(current)) {
    const record = current as Record<string, unknown>;
    for (const key of ["orders", "data", "items", "results", "rows"]) {
      if (Array.isArray(record[key])) {
        current = record[key];
        break;
      }
    }
    if (!Array.isArray(current)) {
      const keys = Object.keys(record).slice(0, 10).join(", ");
      throw new Error(`Website API returned object without orders list (keys=[${keys}]): ${JSON.stringify(record).slice(0, 300)}`);
    }
  }

  if (!Array.isArray(current)) {
    throw new Error(`Website API returned unexpected payload (${typeof current}): ${String(current).slice(0, 300)}`);
  }

  const rows: RawWebsiteOrder[] = [];
  for (const item of current) {
    let entry: unknown = item;
    if (typeof entry === "string") {
      try {
        entry = JSON.parse(entry);
      } catch {
        continue;
      }
    }
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      rows.push(entry as RawWebsiteOrder);
    }
  }
  return rows;
}

function cleanStr(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  return s || null;
}

function normalizeWebsiteOrder(raw: RawWebsiteOrder): NormalizedWebsiteOrderRow | null {
  const orderId = cleanStr(raw.order_id ?? raw.id ?? raw.orderId ?? raw.order_number);
  const sku = cleanStr(raw.sku ?? raw.product_sku ?? raw.sku_code);
  const rawTime = cleanStr(raw.order_time ?? raw.created_at ?? raw.createdAt);
  if (!orderId || !sku || !rawTime) return null;

  const parsed = new Date(rawTime);
  if (Number.isNaN(parsed.getTime())) return null;

  const quantity = Number.parseInt(String(raw.quantity ?? 0), 10) || 0;
  const unitPrice = Number.parseFloat(String(raw.price_at_purchase ?? raw.unit_price ?? raw.price ?? 0)) || 0;
  const totalAmount = Number.parseFloat(String(raw.total_amount ?? 0)) || 0;
  const itemPrice = unitPrice === 0 && totalAmount > 0
    ? Math.round(totalAmount * 100) / 100
    : Math.round(unitPrice * (quantity > 0 ? quantity : 1) * 100) / 100;

  return {
    amazonOrderId: orderId.startsWith("HN-") ? orderId : `HN-${orderId}`,
    purchaseDate: parsed.toISOString(),
    orderStatus: cleanStr(raw.order_state ?? raw.status),
    sku,
    quantity,
    itemPrice,
    shipCity: cleanStr(raw.ship_city),
    shipState: cleanStr(raw.ship_state),
    shipPostalCode: cleanStr(raw.ship_postal_code),
  };
}

function expandNestedOrderRows(rows: RawWebsiteOrder[]): RawWebsiteOrder[] {
  const out: RawWebsiteOrder[] = [];
  for (const row of rows) {
    const hasSku = Boolean(cleanStr(row.sku ?? row.product_sku ?? row.sku_code));
    const nested = !hasSku ? (row.items || row.order_items || row.line_items) : null;
    if (Array.isArray(nested) && nested.length > 0) {
      for (const item of nested) {
        if (item && typeof item === "object") {
          out.push({ ...row, ...item });
        }
      }
    } else {
      out.push(row);
    }
  }
  return out;
}

function isUndefinedColumnError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "42703";
}

async function recordWebsiteSyncSuccess(): Promise<void> {
  await pool.query("INSERT INTO sync_meta (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  try {
    await pool.query(
      "UPDATE sync_meta SET last_website_orders_sync = NOW(), last_website_orders_error = NULL WHERE id = 1",
    );
  } catch (err) {
    if (!isUndefinedColumnError(err)) throw err;
    await pool.query("UPDATE sync_meta SET last_website_orders_sync = NOW() WHERE id = 1");
  }
}

async function recordWebsiteSyncError(message: string): Promise<void> {
  try {
    await pool.query("INSERT INTO sync_meta (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
    await pool.query(
      "UPDATE sync_meta SET last_website_orders_error = $1 WHERE id = 1",
      [message.slice(0, 1000)],
    );
  } catch (err) {
    if (!isUndefinedColumnError(err)) {
      console.error("Failed to record website sync error:", err);
    }
  }
}

async function computeLookback(): Promise<{ syncAll: boolean; lookbackDays: number }> {
  const configured = Number.parseInt(
    process.env.WEBSITE_ORDERS_SYNC_LOOKBACK_DAYS || String(DEFAULT_LOOKBACK_DAYS),
    10,
  );
  const baseDays = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_LOOKBACK_DAYS;

  try {
    const res = await pool.query<{ last_website_orders_sync: string | null }>(
      "SELECT last_website_orders_sync FROM sync_meta WHERE id = 1",
    );
    const lastSyncRaw = res.rows[0]?.last_website_orders_sync;
    if (!lastSyncRaw) return { syncAll: true, lookbackDays: baseDays };

    const lastSyncMs = new Date(lastSyncRaw).getTime();
    if (Number.isNaN(lastSyncMs)) return { syncAll: false, lookbackDays: baseDays };

    const elapsedDays = Math.max(0, Math.floor((Date.now() - lastSyncMs) / 86_400_000) + 2);
    return {
      syncAll: false,
      lookbackDays: Math.min(MAX_CATCHUP_LOOKBACK_DAYS, Math.max(baseDays, elapsedDays)),
    };
  } catch {
    return { syncAll: false, lookbackDays: baseDays };
  }
}

/** Reads sync_meta directly from Supabase as a fallback when the Python backend is asleep or busy. */
export async function readSyncStatusFromDb(): Promise<SyncStatusSnapshot> {
  await pool.query("INSERT INTO sync_meta (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  const baseRes = await pool.query<{
    last_orders_sync: string | null;
    last_inventory_sync: string | null;
  }>("SELECT last_orders_sync, last_inventory_sync FROM sync_meta WHERE id = 1");

  const snap: SyncStatusSnapshot = {
    last_orders_sync: baseRes.rows[0]?.last_orders_sync ?? null,
    last_inventory_sync: baseRes.rows[0]?.last_inventory_sync ?? null,
    last_website_orders_sync: null,
    last_website_orders_error: null,
    last_inbound_shipments_sync: null,
    last_inbound_shipments_error: null,
  };

  try {
    const ext = await pool.query<{
      last_website_orders_sync: string | null;
      last_inbound_shipments_sync: string | null;
      last_inbound_shipments_error: string | null;
    }>(
      "SELECT last_website_orders_sync, last_inbound_shipments_sync, last_inbound_shipments_error FROM sync_meta WHERE id = 1",
    );
    snap.last_website_orders_sync = ext.rows[0]?.last_website_orders_sync ?? null;
    snap.last_inbound_shipments_sync = ext.rows[0]?.last_inbound_shipments_sync ?? null;
    snap.last_inbound_shipments_error = ext.rows[0]?.last_inbound_shipments_error ?? null;
  } catch (err) {
    if (!isUndefinedColumnError(err)) throw err;
  }

  try {
    const errRes = await pool.query<{ last_website_orders_error: string | null }>(
      "SELECT last_website_orders_error FROM sync_meta WHERE id = 1",
    );
    snap.last_website_orders_error = errRes.rows[0]?.last_website_orders_error ?? null;
  } catch (err) {
    if (!isUndefinedColumnError(err)) throw err;
  }

  return snap;
}

/**
 * Syncs orders directly from `halte.in/api/haltedb/orders` into PostgreSQL.
 * Acts as an immediate, non-blocking sync path when triggered from the dashboard
 * even if the Render SP-API worker is cold or busy in Finance actuals sync.
 */
export async function syncWebsiteOrdersDirect(): Promise<WebsiteSyncResult> {
  const apiUrl = (process.env.HALTE_NEXT_API_URL || DEFAULT_HALTE_API_URL).trim().replace(/^["']|["']$/g, "");
  const apiKey = (
    process.env.HALTE_NEXT_API_KEY
    || process.env.DASHBOARD_API_KEY
    || process.env.HALTE_WEBSITE_API_KEY
    || ""
  ).trim().replace(/^["']|["']$/g, "");

  if (!apiKey) {
    const msg = "Missing DASHBOARD_API_KEY / HALTE_NEXT_API_KEY";
    await recordWebsiteSyncError(msg);
    return { ok: false, synced: 0, totalFetched: 0, lookbackDays: DEFAULT_LOOKBACK_DAYS, error: msg };
  }

  const { syncAll, lookbackDays } = await computeLookback();
  const target = new URL("/api/haltedb/orders", apiUrl.endsWith("/") ? apiUrl : `${apiUrl}/`);
  target.searchParams.set("sync_all", syncAll ? "true" : "false");
  target.searchParams.set("lookback_days", String(lookbackDays));

  try {
    const upstream = await fetch(target.toString(), {
      method: "GET",
      headers: { "x-api-key": apiKey },
      cache: "no-store",
      signal: AbortSignal.timeout(25_000),
    });

    if (!upstream.ok) {
      const body = await upstream.text();
      const msg = `HTTP ${upstream.status} from ${target.host}: ${body.slice(0, 200)}`;
      await recordWebsiteSyncError(msg);
      return { ok: false, synced: 0, totalFetched: 0, lookbackDays, error: msg };
    }

    const rawPayload = (await upstream.json()) as unknown;
    const rawRows = expandNestedOrderRows(extractOrderRows(rawPayload));
    if (rawRows.length === 0) {
      await recordWebsiteSyncSuccess();
      return { ok: true, synced: 0, totalFetched: 0, lookbackDays, error: null };
    }

    // Deduplicate on (amazon_order_id, sku) inside the batch just like crud.py.
    const deduped = new Map<string, NormalizedWebsiteOrderRow>();
    for (const raw of rawRows) {
      const norm = normalizeWebsiteOrder(raw);
      if (norm) deduped.set(`${norm.amazonOrderId}\0${norm.sku}`, norm);
    }
    const rows = Array.from(deduped.values());
    if (rows.length === 0) {
      const sampleKeys = Object.keys(rawRows[0] || {}).slice(0, 12).join(", ");
      const msg = `0/${rawRows.length} valid website rows (row0_keys=[${sampleKeys}])`;
      await recordWebsiteSyncError(msg);
      return { ok: false, synced: 0, totalFetched: rawRows.length, lookbackDays, error: msg };
    }

    let synced = 0;
    const upsertSql = `
      INSERT INTO orders (
        amazon_order_id, purchase_date, last_updated_date,
        order_status, fulfillment_channel, sales_channel,
        sku, item_status, quantity, currency, item_price,
        ship_city, ship_state, ship_postal_code
      )
      VALUES ($1, $2, $3, $4, 'Halte Website', 'halte.in', $5, $6, $7, 'INR', $8, $9, $10, $11)
      ON CONFLICT (amazon_order_id, sku) DO UPDATE SET
        last_updated_date = EXCLUDED.last_updated_date,
        order_status = EXCLUDED.order_status,
        item_status = EXCLUDED.item_status,
        quantity = EXCLUDED.quantity,
        item_price = EXCLUDED.item_price,
        ship_city = EXCLUDED.ship_city,
        ship_state = EXCLUDED.ship_state,
        ship_postal_code = EXCLUDED.ship_postal_code
    `;

    for (const row of rows) {
      try {
        await pool.query(upsertSql, [
          row.amazonOrderId,
          row.purchaseDate,
          row.purchaseDate,
          row.orderStatus,
          row.sku,
          row.orderStatus,
          row.quantity,
          row.itemPrice,
          row.shipCity,
          row.shipState,
          row.shipPostalCode,
        ]);
        synced += 1;
      } catch (rowErr) {
        console.error(`Failed upserting website order ${row.amazonOrderId} (${row.sku}):`, rowErr);
      }
    }

    if (synced === 0) {
      const msg = `Failed to write ${rows.length} website order rows to database`;
      await recordWebsiteSyncError(msg);
      return { ok: false, synced: 0, totalFetched: rawRows.length, lookbackDays, error: msg };
    }

    // Backfill COGS & profit for newly synced website rows without waiting for Python.
    await pool.query(`
      INSERT INTO cogs (sku, cogs_price)
      SELECT DISTINCT base_sku, 0
      FROM (
        SELECT CASE
          WHEN sku ~ ' \\d+$' THEN REGEXP_REPLACE(sku, ' \\d+$', '')
          WHEN sku ~ '-[A-Za-z]$' THEN REGEXP_REPLACE(sku, '-[A-Za-z]$', '')
          ELSE sku
        END AS base_sku
        FROM orders
        WHERE sales_channel = 'halte.in'
      ) sub
      WHERE base_sku NOT IN (SELECT sku FROM cogs)
      ON CONFLICT (sku) DO NOTHING
    `);

    await pool.query(`
      UPDATE orders o
      SET cogs_price = c.cogs_price,
          profit = o.item_price - c.cogs_price - COALESCE(o.shipping_price, 0)
      FROM cogs c
      WHERE o.sales_channel = 'halte.in'
        AND (o.sku = c.sku OR o.sku LIKE c.sku || ' %' OR o.sku LIKE c.sku || '-%')
        AND (o.cogs_price IS NULL OR o.profit IS NULL)
    `);

    await recordWebsiteSyncSuccess();
    const partialErr = synced < rows.length
      ? `Partial sync: saved ${synced}/${rows.length} website order items`
      : null;
    if (partialErr) await recordWebsiteSyncError(partialErr);

    return {
      ok: synced === rows.length,
      synced,
      totalFetched: rawRows.length,
      lookbackDays,
      error: partialErr,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await recordWebsiteSyncError(msg);
    return { ok: false, synced: 0, totalFetched: 0, lookbackDays, error: msg };
  }
}
