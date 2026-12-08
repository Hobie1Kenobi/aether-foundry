import { loadDeskStatus } from "@/lib/load-desk-status";
import { buildWall, downWall } from "@/lib/wall";

import { cacheControlFor } from "@/lib/cache-headers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = {
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
};

/**
 * Curated programs, a read-only amendment clock, and press headlines.
 * Cointelegraph RSS plus X recent search when X_BEARER_TOKEN is set.
 * Mainnet is server_info, feature, and account_info for allowlisted
 * mainnet-live accounts on one public host.
 * The desk does not sign and does not submit.
 */
export async function GET() {
  try {
    const status = await loadDeskStatus().catch(() => null);
    const payload = await buildWall({ status, fetch });
    return Response.json(payload, { headers: { ...HEADERS, "Cache-Control": cacheControlFor(200) } });
  } catch {
    return Response.json(downWall(), { status: 503, headers: HEADERS });
  }
}
