import pool from "@/lib/db";

export interface SyncStatusSnapshot {
  last_orders_sync: string | null;
  last_orders_error: string | null;
  last_inventory_sync: string | null;
  last_inventory_error: string | null;
  last_website_orders_sync: string | null;
  last_website_orders_error: string | null;
  last_inbound_shipments_sync: string | null;
  last_inbound_shipments_error: string | null;
}

const VALID_TIME_COLS = new Set([
  "last_orders_sync",
  "last_inventory_sync",
  "last_website_orders_sync",
  "last_inbound_shipments_sync",
]);

const VALID_ERR_COLS = new Set([
  "last_orders_error",
  "last_inventory_error",
  "last_website_orders_error",
  "last_inbound_shipments_error",
]);

export function isUndefinedColumnError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "42703";
}

export async function recordSyncSuccess(
  timeCol: "last_orders_sync" | "last_website_orders_sync" | "last_inventory_sync",
  errCol: "last_orders_error" | "last_website_orders_error" | "last_inventory_error",
): Promise<void> {
  if (!VALID_TIME_COLS.has(timeCol) || !VALID_ERR_COLS.has(errCol)) {
    throw new Error(`Invalid sync_meta column pair: ${timeCol} / ${errCol}`);
  }
  await pool.query("INSERT INTO sync_meta (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  try {
    await pool.query(`UPDATE sync_meta SET ${timeCol} = NOW(), ${errCol} = NULL WHERE id = 1`);
  } catch (err) {
    if (!isUndefinedColumnError(err)) throw err;
    await pool.query(`UPDATE sync_meta SET ${timeCol} = NOW() WHERE id = 1`);
  }
}

export async function recordSyncError(
  errCol: "last_orders_error" | "last_website_orders_error" | "last_inventory_error",
  message: string,
): Promise<void> {
  if (!VALID_ERR_COLS.has(errCol)) {
    throw new Error(`Invalid sync_meta error column: ${errCol}`);
  }
  try {
    await pool.query("INSERT INTO sync_meta (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
    await pool.query(
      `UPDATE sync_meta SET ${errCol} = $1 WHERE id = 1`,
      [message.slice(0, 1000)],
    );
  } catch (err) {
    if (!isUndefinedColumnError(err)) {
      console.error(`Failed to record ${errCol}:`, err);
    }
  }
}

/** Auto-inserts missing base SKUs into `cogs` and fills missing `cogs_price`/`profit`. */
export async function backfillOrderCogsAndProfit(salesChannel?: string): Promise<void> {
  const channelFilter = salesChannel ? "WHERE sales_channel = $1" : "";
  const channelAnd = salesChannel ? "AND o.sales_channel = $1" : "";
  const params = salesChannel ? [salesChannel] : [];

  await pool.query(
    `INSERT INTO cogs (sku, cogs_price)
     SELECT DISTINCT base_sku, 0
     FROM (
       SELECT CASE
         WHEN sku ~ ' \\d+$' THEN REGEXP_REPLACE(sku, ' \\d+$', '')
         WHEN sku ~ '-[A-Za-z]$' THEN REGEXP_REPLACE(sku, '-[A-Za-z]$', '')
         ELSE sku
       END AS base_sku
       FROM orders
       ${channelFilter}
     ) sub
     WHERE base_sku IS NOT NULL AND base_sku <> ''
       AND base_sku NOT IN (SELECT sku FROM cogs)
     ON CONFLICT (sku) DO NOTHING`,
    params,
  );

  await pool.query(
    `UPDATE orders o
     SET cogs_price = c.cogs_price,
         profit = o.item_price - c.cogs_price - CASE
           WHEN LOWER(COALESCE(o.fulfillment_channel, '')) LIKE '%amazon%'
             OR LOWER(COALESCE(o.fulfillment_channel, '')) LIKE '%afn%'
           THEN COALESCE(
             NULLIF(o.shipping_price, 0),
             NULLIF((
               SELECT se.amazon_shipping_cost
               FROM shipment_estimates se
               WHERE se.amazon_order_id = o.amazon_order_id AND se.sku = o.sku
               LIMIT 1
             ), 0),
             0
           )
           ELSE COALESCE(o.shipping_price, 0)
         END
     FROM cogs c
     WHERE (o.sku = c.sku OR o.sku LIKE c.sku || ' %' OR o.sku LIKE c.sku || '-%')
       AND (o.cogs_price IS NULL OR o.profit IS NULL)
       ${channelAnd}`,
    params,
  );
}

/** Reads sync_meta directly from Supabase when the Python backend is unreachable or sleeping. */
export async function readSyncStatusFromDb(): Promise<SyncStatusSnapshot> {
  await pool.query("INSERT INTO sync_meta (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  const baseRes = await pool.query<{
    last_orders_sync: string | null;
    last_inventory_sync: string | null;
  }>("SELECT last_orders_sync, last_inventory_sync FROM sync_meta WHERE id = 1");

  const snap: SyncStatusSnapshot = {
    last_orders_sync: baseRes.rows[0]?.last_orders_sync ?? null,
    last_orders_error: null,
    last_inventory_sync: baseRes.rows[0]?.last_inventory_sync ?? null,
    last_inventory_error: null,
    last_website_orders_sync: null,
    last_website_orders_error: null,
    last_inbound_shipments_sync: null,
    last_inbound_shipments_error: null,
  };

  const optionalCols: Array<[string, (row: Record<string, string | null>) => void]> = [
    [
      "last_website_orders_sync, last_inbound_shipments_sync, last_inbound_shipments_error",
      (row) => {
        snap.last_website_orders_sync = row.last_website_orders_sync ?? null;
        snap.last_inbound_shipments_sync = row.last_inbound_shipments_sync ?? null;
        snap.last_inbound_shipments_error = row.last_inbound_shipments_error ?? null;
      },
    ],
    [
      "last_website_orders_error",
      (row) => {
        snap.last_website_orders_error = row.last_website_orders_error ?? null;
      },
    ],
    [
      "last_orders_error, last_inventory_error",
      (row) => {
        snap.last_orders_error = row.last_orders_error ?? null;
        snap.last_inventory_error = row.last_inventory_error ?? null;
      },
    ],
  ];

  for (const [cols, apply] of optionalCols) {
    try {
      const res = await pool.query<Record<string, string | null>>(
        `SELECT ${cols} FROM sync_meta WHERE id = 1`,
      );
      if (res.rows[0]) apply(res.rows[0]);
    } catch (err) {
      if (!isUndefinedColumnError(err)) throw err;
    }
  }

  return snap;
}
