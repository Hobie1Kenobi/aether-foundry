import { publicMissionResponse } from "@/lib/missions-public";

import { cacheControlFor } from "@/lib/cache-headers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = {
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
};

function json(status: number, body: unknown) {
  return Response.json(body, { status, headers: HEADERS });
}

export async function GET() {
  const result = await publicMissionResponse("GET", "feed");
  return Response.json(result.body, {
    status: result.status,
    headers: { ...HEADERS, "Cache-Control": cacheControlFor(result.status) },
  });
}

export async function POST() {
  const result = await publicMissionResponse("POST", "feed");
  return json(result.status, result.body);
}

export async function PUT() {
  const result = await publicMissionResponse("PUT", "feed");
  return json(result.status, result.body);
}

export async function DELETE() {
  const result = await publicMissionResponse("DELETE", "feed");
  return json(result.status, result.body);
}
