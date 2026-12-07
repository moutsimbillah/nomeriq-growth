import { NextResponse } from "next/server";

import { authenticateOAuthClient, revokeOAuthToken } from "@/lib/oauth/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function jsonError(error: string, description: string, status = 400) {
  return NextResponse.json(
    { error, error_description: description },
    { status, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } },
  );
}

export async function POST(request: Request) {
  let params: Record<string, string> = {};
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    params = ((await request.json().catch(() => ({}))) ?? {}) as Record<string, string>;
  } else {
    const form = await request.formData().catch(() => null);
    if (form) for (const [key, value] of form.entries()) params[key] = String(value);
  }

  if (request.headers.has("authorization")) {
    return jsonError("invalid_client", "This client must use its registered authentication method.", 401);
  }

  if (typeof params.token !== "string" || !params.token) {
    return jsonError("invalid_request", "token is required.");
  }
  if (!params.client_id || !(await authenticateOAuthClient(params.client_id, params.client_secret ?? null))) {
    return jsonError("invalid_client", "Client authentication failed.", 401);
  }
  // authenticateOAuthClient above is the only authentication decision on this route; passing the
  // secret on would re-compare it against the same client inside revokeOAuthToken and discard the
  // result.
  await revokeOAuthToken({ token: params.token, clientId: params.client_id ?? null });
  // RFC 7009: respond identically for known and unknown tokens.
  return NextResponse.json({}, { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}
