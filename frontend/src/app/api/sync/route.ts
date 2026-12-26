import { NextResponse } from "next/server";
import { syncAmazonOrdersDirect } from "@/lib/amazonOrdersSync";
import { readSyncStatusFromDb, recordSyncError } from "@/lib/syncMetaDb";
import { syncWebsiteOrdersDirect } from "@/lib/websiteOrdersSync";

export const maxDuration = 60;

const BACKEND_URL = process.env.BACKEND_URL || "http://localhost:8000";

interface BackendTriggerResult {
  ok: boolean;
  status: number;
  data: {
    message?: string;
    error?: string;
    [key: string]: unknown;
  };
}

/**
 * POST /api/sync
 * Syncs website orders and (if SP-API env vars are present) Amazon orders directly,
 * while also triggering the Python backend `/sync-all` job with a 52s wake timeout.
 */
export async function POST() {
  const backendConfigured = Boolean(process.env.BACKEND_URL);
  const backendPromise: Promise<BackendTriggerResult> = fetch(`${BACKEND_URL}/sync-all`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // Render free instances take 50s+ to spin up from inactivity
    signal: AbortSignal.timeout(52_000),
  })
    .then(async (res): Promise<BackendTriggerResult> => {
      const text = await res.text().catch(() => "");
      let parsed: BackendTriggerResult["data"] = {};
      try {
        parsed = text ? (JSON.parse(text) as BackendTriggerResult["data"]) : {};
      } catch {
        parsed = {};
      }
      return {
        ok: res.ok,
        status: res.status,
        data: res.ok ? parsed : { error: typeof parsed.error === "string" ? parsed.error : `HTTP ${res.status}` },
      };
    })
    .catch((err): BackendTriggerResult => ({
      ok: false,
      status: 0,
      data: { error: err instanceof Error ? err.message : "Backend unreachable" },
    }));

  const [websiteResult, amazonResult, backendTrigger] = await Promise.all([
    syncWebsiteOrdersDirect(),
    syncAmazonOrdersDirect(),
    backendPromise,
  ]);

  if (!backendTrigger.ok && !amazonResult.configured) {
    const reason = !backendConfigured
      ? "BACKEND_URL missing on Vercel; set BACKEND_URL=https://haltedb.onrender.com or SP_API_* env vars"
      : `Python backend error (${backendTrigger.data.error || "unreachable"}); set SP_API_* env vars on Vercel`;
    await recordSyncError("last_orders_error", reason);
  }

  if (!websiteResult.ok && !amazonResult.ok && !backendTrigger.ok) {
    return NextResponse.json(
      {
        error: websiteResult.error || amazonResult.error || "Failed to reach backend sync endpoint",
        website_sync: websiteResult,
        amazon_sync: amazonResult,
        backend: backendTrigger.data,
      },
      { status: 502 },
    );
  }

  const parts: string[] = [];
  if (websiteResult.ok) {
    parts.push(`Website synced (${websiteResult.synced} items)`);
  } else if (websiteResult.error) {
    parts.push(`Website sync issue: ${websiteResult.error}`);
  }
  if (amazonResult.configured) {
    if (amazonResult.ok) {
      parts.push(`Amazon orders synced (${amazonResult.synced} rows)`);
    } else if (amazonResult.error) {
      parts.push(`Amazon sync issue: ${amazonResult.error}`);
    }
  }
  if (backendTrigger.ok) {
    parts.push(backendTrigger.data.message || "Full sync started");
  } else if (!amazonResult.configured) {
    parts.push("Amazon backend offline");
  }

  return NextResponse.json({
    ...(backendTrigger.ok ? backendTrigger.data : { status: "partial" }),
    message: parts.join(" · "),
    website_sync: websiteResult,
    amazon_sync: amazonResult,
    backend_reachable: backendTrigger.ok,
    shipment_estimation: "included_in_backend_sync",
  });
}

export async function GET() {
  try {
    const res = await fetch(`${BACKEND_URL}/sync-status`, {
      signal: AbortSignal.timeout(5_000),
      cache: "no-store",
    });
    if (res.ok) {
      const data = await res.json();
      return NextResponse.json(data);
    }
  } catch {
    // Fall back to direct Supabase sync_meta read when the Render worker is asleep or busy.
  }

  try {
    const snapshot = await readSyncStatusFromDb();
    return NextResponse.json(snapshot);
  } catch (error) {
    console.error("Sync status error:", error);
    return NextResponse.json(
      { error: "Failed to fetch sync status" },
      { status: 502 },
    );
  }
}
