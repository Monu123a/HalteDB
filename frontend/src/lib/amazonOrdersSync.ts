import { gunzipSync } from "node:zlib";
import pool from "@/lib/db";
import {
  backfillOrderCogsAndProfit,
  recordSyncError,
  recordSyncSuccess,
} from "@/lib/syncMetaDb";

export interface AmazonOrdersSyncResult {
  configured: boolean;
  ok: boolean;
  synced: number;
  error: string | null;
}

interface ParsedAmazonOrderRow {
  amazonOrderId: string;
  purchaseDate: string | null;
  lastUpdatedDate: string | null;
  orderStatus: string;
  fulfillmentChannel: string | null;
  salesChannel: string | null;
  sku: string;
  asin: string | null;
  itemStatus: string | null;
  quantity: number;
  currency: string | null;
  itemPrice: number;
  itemTax: number;
  shippingPrice: number;
  shipCity: string | null;
  shipState: string | null;
  shipPostalCode: string | null;
}

const REPORT_CHUNK_DAYS = 25;
const REPORT_POLL_INTERVAL_MS = 4_000;
const REPORT_POLL_DEADLINE_MS = 38_000;
const DB_BATCH_SIZE = 200;

const STATE_MAP: Record<string, string> = {
  Ap: "Andhra Pradesh", As: "Assam", Br: "Bihar", Ch: "Chandigarh", Dl: "Delhi",
  Ga: "Goa", Gj: "Gujarat", Hr: "Haryana", Jk: "Jammu & Kashmir", Ka: "Karnataka",
  Kl: "Kerala", Mh: "Maharashtra", Mp: "Madhya Pradesh", Pb: "Punjab", Rj: "Rajasthan",
  Tg: "Telangana", Tn: "Tamil Nadu", Up: "Uttar Pradesh", Wb: "West Bengal",
  Cg: "Chhattisgarh", Jh: "Jharkhand", Uk: "Uttarakhand", Or: "Odisha",
  Hp: "Himachal Pradesh", Sk: "Sikkim", Mn: "Manipur", Ml: "Meghalaya", Mz: "Mizoram",
  Nl: "Nagaland", Tr: "Tripura", Ar: "Arunachal Pradesh", Tamilnadu: "Tamil Nadu",
  "Telangana State": "Telangana", "New Delhi": "Delhi", Pondicherry: "Puducherry",
  "Jammu And Kashmir": "Jammu & Kashmir", Chattisgarh: "Chhattisgarh", Orissa: "Odisha",
};

function cleanEnv(name: string): string {
  return (process.env[name] || "").trim().replace(/^["']|["']$/g, "");
}

function toTitleCase(input: string): string {
  return input
    .toLowerCase()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function normalizeState(raw: string | undefined): string | null {
  const s = (raw || "").trim();
  if (!s) return null;
  const first = s.includes(",") ? s.split(",")[0].trim() : s;
  const titled = toTitleCase(first);
  return STATE_MAP[titled] || titled;
}

function normalizeCity(raw: string | undefined): string | null {
  let city = (raw || "").trim();
  if (!city) return null;
  if (city.includes(",")) city = city.split(",")[0].trim();
  if (city.includes(":")) city = city.split(":")[0].trim();
  if (city.includes("/")) city = city.split("/")[0].trim();
  city = city.replace(/\([^)]*\)/g, "").replace(/\d+/g, "").replace(/^[\s,;.\-:&]+|[\s,;.\-:&]+$/g, "");
  city = city.replace(/\s+/g, " ").trim();
  return city ? toTitleCase(city) : null;
}

function safeFloat(val: string | undefined): number {
  if (!val) return 0;
  const parsed = Number.parseFloat(val.replace(/,/g, "").trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

function safeIsoDate(val: string | undefined): string | null {
  const trimmed = (val || "").trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return null;
  if (ms > Date.now() + 86_400_000) return null;
  return new Date(ms).toISOString();
}

async function getLwaAccessToken(
  clientId: string,
  clientSecret: string,
  refreshToken: string,
): Promise<string> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
  });
  const res = await fetch("https://api.amazon.com/auth/o2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Amazon LWA auth HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error("Amazon LWA auth response missing access_token");
  }
  return data.access_token;
}

function parseOrdersTsv(tsvText: string): ParsedAmazonOrderRow[] {
  const lines = tsvText.split(/\r?\n/);
  let headers: string[] = [];
  const deduped = new Map<string, ParsedAmazonOrderRow>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const values = line.split("\t").map((v) => v.trim().replace(/^"|"$/g, ""));
    if (headers.length === 0) {
      headers = values;
      continue;
    }

    const row: Record<string, string> = {};
    for (let i = 0; i < headers.length; i += 1) {
      row[headers[i]] = values[i] ?? "";
    }

    const orderId = row["amazon-order-id"];
    const sku = row["sku"];
    if (!orderId || !sku) continue;

    deduped.set(`${orderId}\0${sku}`, {
      amazonOrderId: orderId,
      purchaseDate: safeIsoDate(row["purchase-date"]),
      lastUpdatedDate: safeIsoDate(row["last-updated-date"]),
      orderStatus: row["order-status"] || "UNKNOWN",
      fulfillmentChannel: row["fulfillment-channel"] || null,
      salesChannel: row["sales-channel"] || null,
      sku,
      asin: row["asin"] || null,
      itemStatus: row["item-status"] || null,
      quantity: Number.parseInt(row["quantity"] || "0", 10) || 0,
      currency: row["currency"] || null,
      itemPrice: safeFloat(row["item-price"]),
      itemTax: safeFloat(row["item-tax"]),
      shippingPrice: safeFloat(row["shipping-price"]),
      shipCity: normalizeCity(row["ship-city"]),
      shipState: normalizeState(row["ship-state"]),
      shipPostalCode: (row["ship-postal-code"] || "").trim() || null,
    });
  }
  return Array.from(deduped.values());
}

async function upsertOrderRows(rows: ParsedAmazonOrderRow[]): Promise<number> {
  let written = 0;
  for (let i = 0; i < rows.length; i += DB_BATCH_SIZE) {
    const chunk = rows.slice(i, i + DB_BATCH_SIZE);
    const valuesPlaceholders: string[] = [];
    const params: Array<string | number | null> = [];
    let p = 1;

    for (const r of chunk) {
      valuesPlaceholders.push(
        `($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++})`,
      );
      params.push(
        r.amazonOrderId, r.purchaseDate, r.lastUpdatedDate, r.orderStatus,
        r.fulfillmentChannel, r.salesChannel, r.sku, r.asin, r.itemStatus,
        r.quantity, r.currency, r.itemPrice, r.itemTax, r.shippingPrice,
        r.shipCity, r.shipState, r.shipPostalCode,
      );
    }

    await pool.query(
      `INSERT INTO orders (
        amazon_order_id, purchase_date, last_updated_date, order_status,
        fulfillment_channel, sales_channel, sku, asin, item_status,
        quantity, currency, item_price, item_tax, shipping_price,
        ship_city, ship_state, ship_postal_code
      ) VALUES ${valuesPlaceholders.join(",")}
      ON CONFLICT (amazon_order_id, sku) DO UPDATE SET
        last_updated_date = EXCLUDED.last_updated_date,
        order_status = EXCLUDED.order_status,
        item_status = EXCLUDED.item_status,
        quantity = EXCLUDED.quantity,
        item_price = EXCLUDED.item_price,
        item_tax = EXCLUDED.item_tax,
        shipping_price = EXCLUDED.shipping_price,
        ship_city = EXCLUDED.ship_city,
        ship_state = EXCLUDED.ship_state,
        ship_postal_code = EXCLUDED.ship_postal_code`,
      params,
    );
    written += chunk.length;
  }
  return written;
}

async function fetchAndSyncChunk(
  endpoint: string,
  marketplaceId: string,
  accessToken: string,
  startIso: string,
  endIso: string,
  deadlineMs: number,
): Promise<number> {
  const headers = { "x-amz-access-token": accessToken, "Content-Type": "application/json" };
  const createRes = await fetch(`${endpoint}/reports/2021-06-30/reports`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      reportType: "GET_FLAT_FILE_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL",
      marketplaceIds: [marketplaceId],
      dataStartTime: startIso,
      dataEndTime: endIso,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!createRes.ok) {
    throw new Error(`SP-API createReport HTTP ${createRes.status}: ${(await createRes.text()).slice(0, 200)}`);
  }
  const { reportId } = (await createRes.json()) as { reportId: string };

  let documentId: string | null = null;
  while (Date.now() < deadlineMs) {
    await new Promise((resolve) => setTimeout(resolve, REPORT_POLL_INTERVAL_MS));
    const pollRes = await fetch(`${endpoint}/reports/2021-06-30/reports/${reportId}`, {
      headers: { "x-amz-access-token": accessToken },
      signal: AbortSignal.timeout(15_000),
    });
    if (!pollRes.ok) {
      throw new Error(`SP-API poll HTTP ${pollRes.status}: ${(await pollRes.text()).slice(0, 200)}`);
    }
    const statusData = (await pollRes.json()) as {
      processingStatus: string;
      reportDocumentId?: string;
    };
    if (statusData.processingStatus === "DONE") {
      documentId = statusData.reportDocumentId || null;
      break;
    }
    if (statusData.processingStatus === "DONE_NO_DATA") {
      return 0;
    }
    if (statusData.processingStatus === "CANCELLED" || statusData.processingStatus === "FATAL") {
      throw new Error(`SP-API report ${statusData.processingStatus}`);
    }
  }

  if (!documentId) {
    throw new Error(`SP-API report ${reportId} still processing after timeout`);
  }

  const docRes = await fetch(`${endpoint}/reports/2021-06-30/documents/${documentId}`, {
    headers: { "x-amz-access-token": accessToken },
    signal: AbortSignal.timeout(15_000),
  });
  if (!docRes.ok) {
    throw new Error(`SP-API document HTTP ${docRes.status}: ${(await docRes.text()).slice(0, 200)}`);
  }
  const docData = (await docRes.json()) as { url: string; compressionAlgorithm?: string };
  const fileRes = await fetch(docData.url, { signal: AbortSignal.timeout(20_000) });
  if (!fileRes.ok) {
    throw new Error(`SP-API download HTTP ${fileRes.status}`);
  }
  const rawBuf = Buffer.from(await fileRes.arrayBuffer());
  const text = docData.compressionAlgorithm === "GZIP"
    ? gunzipSync(rawBuf).toString("utf-8")
    : rawBuf.toString("utf-8");

  const parsed = parseOrdersTsv(text);
  return parsed.length > 0 ? upsertOrderRows(parsed) : 0;
}

/**
 * Syncs Amazon orders directly via SP-API if credentials are present on Vercel.
 * Returns `configured: false` cleanly when SP-API credentials are absent.
 */
export async function syncAmazonOrdersDirect(): Promise<AmazonOrdersSyncResult> {
  const refreshToken = cleanEnv("SP_API_REFRESH_TOKEN");
  const clientId = cleanEnv("SP_API_LWA_APP_ID");
  const clientSecret = cleanEnv("SP_API_LWA_CLIENT_SECRET");
  const endpoint = cleanEnv("SP_API_ENDPOINT") || "https://sellingpartnerapi-eu.amazon.com";
  const marketplaceId = cleanEnv("SP_API_MARKETPLACE_ID") || "A21TJRUUN4KGV";

  if (!refreshToken || !clientId || !clientSecret) {
    return { configured: false, ok: false, synced: 0, error: null };
  }

  try {
    const accessToken = await getLwaAccessToken(clientId, clientSecret, refreshToken);
    const metaRes = await pool.query<{ last_orders_sync: string | null }>(
      "SELECT last_orders_sync FROM sync_meta WHERE id = 1",
    );
    const lastSyncRaw = metaRes.rows[0]?.last_orders_sync;
    const nowMs = Date.now();
    const defaultStartMs = nowMs - 14 * 86_400_000;
    let startMs = defaultStartMs;
    if (lastSyncRaw) {
      const parsedMs = Date.parse(lastSyncRaw);
      if (!Number.isNaN(parsedMs)) {
        startMs = Math.max(nowMs - 365 * 86_400_000, parsedMs - 3_600_000);
      }
    }

    const deadlineMs = Date.now() + REPORT_POLL_DEADLINE_MS;
    const chunkMs = REPORT_CHUNK_DAYS * 86_400_000;
    let totalSynced = 0;

    let cursorMs = startMs;
    while (cursorMs < nowMs) {
      const nextMs = Math.min(cursorMs + chunkMs, nowMs);
      totalSynced += await fetchAndSyncChunk(
        endpoint,
        marketplaceId,
        accessToken,
        new Date(cursorMs).toISOString(),
        new Date(nextMs).toISOString(),
        deadlineMs,
      );
      cursorMs = nextMs;
    }

    if (totalSynced > 0) {
      await backfillOrderCogsAndProfit("Amazon.in");
    }
    await recordSyncSuccess("last_orders_sync", "last_orders_error");
    return { configured: true, ok: true, synced: totalSynced, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await recordSyncError("last_orders_error", msg);
    return { configured: true, ok: false, synced: 0, error: msg };
  }
}
