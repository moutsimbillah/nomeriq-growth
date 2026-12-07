import { NextResponse } from "next/server";

import { exchangeAuthorizationCode, refreshAccessToken } from "@/lib/oauth/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function jsonError(error: string, description: string, status = 400) {
  return NextResponse.json(
    { error, error_description: description },
    {
      status,
      headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
    },
  );
}

/**
 * Token endpoint for the authorization-code grant. MCP clients send this as
 * application/x-www-form-urlencoded; a JSON body is accepted too for convenience.
 */
export async function POST(request: Request) {
  let params: Record<string, string> = {};

  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    params = ((await request.json().catch(() => ({}))) ?? {}) as Record<string, string>;
  } else {
    const form = await request.formData().catch(() => null);
    if (form) {
      for (const [key, value] of form.entries()) params[key] = String(value);
    }
  }

  // Basic authentication is not a registered method: DCR selects none, while legacy
  // confidential clients were registered as client_secret_post.
  if (request.headers.has("authorization")) {
    return jsonError("invalid_client", "This client must use its registered authentication method.", 401);
  }

  if (params.grant_type === "refresh_token") {
    if (!params.refresh_token || !params.client_id) {
      return jsonError("invalid_request", "refresh_token and client_id are required.");
    }
    try {
      const refreshed = await refreshAccessToken({
        refreshToken: params.refresh_token,
        clientId: params.client_id,
        clientSecret: params.client_secret ?? null,
        scope: params.scope ?? null,
      });
      return NextResponse.json(
        {
          access_token: refreshed.accessToken,
          refresh_token: refreshed.refreshToken,
          token_type: refreshed.tokenType,
          expires_in: refreshed.expiresIn,
          scope: refreshed.scope,
        },
        { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } },
      );
    } catch (error) {
      const code = (error as { code?: string }).code;
      const message = error instanceof Error ? error.message : "Refresh failed.";
      if (code === "invalid_client") return jsonError("invalid_client", message, 401);
      return jsonError("invalid_grant", message);
    }
  }

  if (params.grant_type !== "authorization_code") {
    return jsonError("unsupported_grant_type", "Only authorization_code and refresh_token are supported.");
  }
  if (!params.code || !params.client_id) {
    return jsonError("invalid_request", "code and client_id are required.");
  }

  try {
    const token = await exchangeAuthorizationCode({
      code: params.code,
      clientId: params.client_id,
      clientSecret: params.client_secret ?? null,
      codeVerifier: params.code_verifier ?? null,
      redirectUri: params.redirect_uri ?? null,
    });

    return NextResponse.json(
      {
        access_token: token.accessToken,
        refresh_token: token.refreshToken,
        token_type: token.tokenType,
        expires_in: token.expiresIn,
        scope: token.scope,
      },
      { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const code = (error as { code?: string }).code;
    const message = error instanceof Error ? error.message : "Token exchange failed.";
    if (code === "invalid_client") return jsonError("invalid_client", message, 401);
    return jsonError("invalid_grant", message);
  }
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