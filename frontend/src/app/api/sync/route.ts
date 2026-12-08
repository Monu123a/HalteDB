import { NextResponse } from "next/server";
import { readSyncStatusFromDb, syncWebsiteOrdersDirect } from "@/lib/websiteOrdersSync";

const BACKEND_URL = process.env.BACKEND_URL || "http://localhost:8000";

/**
 * POST /api/sync
 * Syncs website orders directly (so halte.in sales never stall behind slow SP-API jobs)
 * and forwards the full sync trigger to the Python backend with a short timeout.
 */
export async function POST() {
  const [websiteResult, backendTrigger] = await Promise.all([
    syncWebsiteOrdersDirect(),
    fetch(`${BACKEND_URL}/sync-all`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(8_000),
    })
      .then(async (res) => ({ ok: res.ok, data: await res.json().catch(() => ({})) }))
      .catch((err) => ({ ok: false, data: { error: err instanceof Error ? err.message : "Backend unreachable" } })),
  ]);

  if (!websiteResult.ok && !backendTrigger.ok) {
    return NextResponse.json(
      {
        error: websiteResult.error || "Failed to reach backend sync endpoint",
        website_sync: websiteResult,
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
  if (backendTrigger.ok) {
    parts.push(backendTrigger.data.message || "Full sync started");
  }

  return NextResponse.json({
    ...(backendTrigger.ok ? backendTrigger.data : { status: "partial" }),
    message: parts.join(" · "),
    website_sync: websiteResult,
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
