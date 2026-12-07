import { NextResponse } from "next/server";

import { fail, readJson } from "@/lib/api";
import { checkOAuthRegistrationRateLimit, trustedOAuthClientIp } from "@/lib/auth/request";
import { registerOAuthClient } from "@/lib/oauth/server";
import { DEFAULT_OAUTH_SCOPES } from "@/lib/agent/scopes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** RFC 7591 dynamic client registration — this is what claude.ai and ChatGPT call first. */
export async function POST(request: Request) {
  try {
    const body = await readJson<Record<string, unknown>>(request);
    // DCR only trusts a single-address header explicitly selected for the hosting proxy.
    await checkOAuthRegistrationRateLimit(trustedOAuthClientIp(request));

    const registered = await registerOAuthClient({
      clientName: body.client_name ?? body.clientName,
      redirectUris: body.redirect_uris ?? body.redirectUris,
      tokenEndpointAuthMethod: "none",
    });

    return NextResponse.json(
      {
        client_id: registered.clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: registered.clientName,
        redirect_uris: registered.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: DEFAULT_OAUTH_SCOPES.join(" "),
      },
      {
        status: 201,
        headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
      },
    );
  } catch (error) {
    return fail(error);
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    },
  });
}