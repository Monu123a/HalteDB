import { NextResponse } from "next/server";
import { syncAmazonOrdersDirect } from "@/lib/amazonOrdersSync";
import { readSyncStatusFromDb, recordSyncError } from "@/lib/syncMetaDb";
import { syncWebsiteOrdersDirect } from "@/lib/websiteOrdersSync";

export const maxDuration = 60;

const BACKEND_URL = process.env.BACKEND_URL || "http://localhost:8000";

/**
 * POST /api/sync
 * Syncs website orders and (if SP-API env vars are present) Amazon orders directly,
 * while also triggering the Python backend `/sync-all` job with a 25s wake timeout.
 */
export async function POST() {
  const [websiteResult, amazonResult, backendTrigger] = await Promise.all([
    syncWebsiteOrdersDirect(),
    syncAmazonOrdersDirect(),
    fetch(`${BACKEND_URL}/sync-all`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(25_000),
    })
      .then(async (res) => ({ ok: res.ok, data: await res.json().catch(() => ({})) }))
      .catch((err) => ({ ok: false, data: { error: err instanceof Error ? err.message : "Backend unreachable" } })),
  ]);

  if (!backendTrigger.ok && !amazonResult.configured) {
    await recordSyncError(
      "last_orders_error",
      "Python backend unreachable; restart Render service or set SP_API_* env vars on Vercel",
    );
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
