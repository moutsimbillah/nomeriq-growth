import { NextResponse } from "next/server";

import { SUPPORTED_SCOPES } from "@/lib/oauth/server";
import { publicOrigin } from "@/lib/app-url";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** RFC 8414 authorization server metadata for the MCP connector flow. */
export async function GET(request: Request) {
  const origin = publicOrigin(request);

  return NextResponse.json(
    {
      issuer: origin,
      authorization_endpoint: `${origin}/api/oauth/authorize`,
      token_endpoint: `${origin}/api/oauth/token`,
      revocation_endpoint: `${origin}/api/oauth/revoke`,
      registration_endpoint: `${origin}/api/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      // New DCR clients are public and use PKCE; legacy registered confidential clients
      // remain supported with client_secret_post until explicitly rotated/re-registered.
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      scopes_supported: SUPPORTED_SCOPES,
      service_documentation: `${origin}/login`,
    },
    { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } },
  );
}