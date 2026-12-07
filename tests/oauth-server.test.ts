import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs/promises";

import { hashPassword } from "@/lib/auth/password";
import { closeDb, getDb } from "@/lib/db/client";
import {
  clientAllowsRedirect,
  createAuthorizationCode,
  exchangeAuthorizationCode as exchangeAuthorizationCodeImpl,
  refreshAccessToken as refreshAccessTokenImpl,
  registerOAuthClient as registerOAuthClientImpl,
  scopesFromRequest,
  verifyOAuthToken,
  revokeOAuthClient,
  revokeOAuthGrant,
  revokeOAuthToken,
  getOAuthLifecycle,
  getOAuthClient,
} from "@/lib/oauth/server";
import { ensureWorkspaceDefaults } from "@/lib/services/settings";
import { ALLOWED_SCOPES, DEFAULT_OAUTH_SCOPES, DEFAULT_SCOPES } from "@/lib/agent/scopes";
import { SUPPORTED_SCOPES } from "@/lib/oauth/server";
import { POST as tokenPost } from "@/app/api/oauth/token/route";
import { POST as revokePost } from "@/app/api/oauth/revoke/route";
import { POST as registerPost } from "@/app/api/oauth/register/route";

const state = { userId: "" };
const testClientSecrets = new Map<string, string>();
const VERIFIER = crypto.randomUUID() + crypto.randomUUID();

async function registerOAuthClient(input: Parameters<typeof registerOAuthClientImpl>[0]) {
  const client = await registerOAuthClientImpl(input);
  testClientSecrets.set(client.clientId, client.clientSecret);
  return client;
}

function exchangeAuthorizationCode(input: Parameters<typeof exchangeAuthorizationCodeImpl>[0]) {
  return exchangeAuthorizationCodeImpl({
    ...input,
    redirectUri: Object.prototype.hasOwnProperty.call(input, "redirectUri")
      ? input.redirectUri
      : "https://example.com/callback",
    clientSecret: input.clientSecret ?? testClientSecrets.get(input.clientId) ?? null,
  });
}

function refreshAccessToken(input: Parameters<typeof refreshAccessTokenImpl>[0]) {
  return refreshAccessTokenImpl({
    ...input,
    clientSecret: input.clientSecret ?? testClientSecrets.get(input.clientId) ?? null,
  });
}

function challengeFor(verifier: string): string {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}

beforeAll(async () => {
  const db = await getDb();
  await ensureWorkspaceDefaults();
  await db.query(`DELETE FROM oauth_tokens`).catch(() => undefined);
  await db.query(`DELETE FROM oauth_refresh_tokens`).catch(() => undefined);
  await db.query(`DELETE FROM oauth_codes`).catch(() => undefined);
  await db.query(`DELETE FROM oauth_grants`).catch(() => undefined);
  await db.query(`DELETE FROM oauth_clients`).catch(() => undefined);

  state.userId = crypto.randomUUID();
  await db.query(
    `INSERT INTO users (id, email, normalized_email, name, password_hash, role)
     VALUES ($1, $2, $3, $4, $5, 'founder')`,
    [
      state.userId,
      "oauth@test.nomeriq.com",
      "oauth@test.nomeriq.com",
      "OAuth Test",
      hashPassword(crypto.randomUUID()),
    ],
  );
});

afterAll(async () => {
  const db = await getDb();
  await db.query(`DELETE FROM users WHERE id = $1`, [state.userId]);
  await closeDb();
  const dir = process.env.PGLITE_DIR;
  if (dir && dir.startsWith(".data/test-vitest-")) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("oauth client registration", () => {
  it("dynamic registration advertises least-privilege OAuth scopes and supported grants", async () => {
    const response = await registerPost(new Request("https://growth.example/api/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "192.0.2.20" },
      body: JSON.stringify({ client_name: "Synthetic registration", redirect_uris: ["https://example.com/callback"] }),
    }));
    expect(response.status).toBe(201);
    const result = await response.json();
    expect(result.scope).toBe(DEFAULT_OAUTH_SCOPES.join(" "));
    expect(result.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(result.response_types).toEqual(["code"]);
    expect(result.token_endpoint_auth_method).toBe("none");
    expect(result).not.toHaveProperty("client_secret");
  });

  it("supports a public DCR client with mandatory PKCE and no client secret", async () => {
    const registration = await registerPost(new Request("https://growth.example/api/oauth/register", {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "192.0.2.20" },
      body: JSON.stringify({ client_name: "Public MCP", redirect_uris: ["https://example.com/callback"] }),
    }));
    const client = await registration.json();
    const code = await createAuthorizationCode({
      clientId: client.client_id, redirectUri: "https://example.com/callback", scope: "research:read",
      userId: state.userId, codeChallenge: challengeFor(VERIFIER), codeChallengeMethod: "S256",
    });
    const exchanged = await tokenPost(new Request("https://growth.example/api/oauth/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code", client_id: client.client_id, code,
        code_verifier: VERIFIER, redirect_uri: "https://example.com/callback",
      }),
    }));
    expect(exchanged.status).toBe(200);
    const tokens = await exchanged.json();
    const refreshed = await tokenPost(new Request("https://growth.example/api/oauth/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: client.client_id, refresh_token: tokens.refresh_token }),
    }));
    expect(refreshed.status).toBe(200);
  });

  it("registers a client and stores only a hash of its secret", async () => {
    const client = await registerOAuthClient({
      clientName: "Claude connector",
      redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
    });

    expect(client.clientId).toMatch(/^nq_/);
    expect(client.clientSecret.length).toBeGreaterThan(20);

    const db = await getDb();
    const row = await db.query<{ client_secret: string; client_name: string }>(
      `SELECT client_secret, client_name FROM oauth_clients WHERE client_id = $1`,
      [client.clientId],
    );
    expect(row.rows[0]!.client_name).toBe("Claude connector");
    expect(row.rows[0]!.client_secret).not.toBe(client.clientSecret);
    expect(row.rows[0]!.client_secret).toHaveLength(64);
  });

  it("refuses registration without a usable redirect_uri", async () => {
    await expect(registerOAuthClient({ redirectUris: [] })).rejects.toMatchObject({
      code: "invalid_client_metadata",
    });
    await expect(
      registerOAuthClient({ redirectUris: ["ftp://example.com/cb"] }),
    ).rejects.toMatchObject({ code: "invalid_client_metadata" });
    await expect(registerOAuthClient({ redirectUris: ["not a url"] })).rejects.toMatchObject({
      code: "invalid_client_metadata",
    });
  });

  it("requires HTTPS except for literal loopback redirect URIs", async () => {
    for (const uri of [
      "http://example.com/callback", "http://localhost.evil/callback", "http://127.0.0.1.evil/callback",
      "https://example.com/cb#fragment", "https://user@example.com/cb",
    ]) {
      await expect(registerOAuthClient({ redirectUris: [uri] })).rejects.toMatchObject({ code: "invalid_client_metadata" });
    }
    for (const uri of ["http://localhost:54321/callback", "http://127.0.0.1:54321/callback", "http://[::1]:54321/callback", "https://example.com/callback"]) {
      const client = await registerOAuthClient({ redirectUris: [uri] });
      expect(await clientAllowsRedirect(client.clientId, uri)).toBe(true);
    }
  });

  it("accepts only the redirect URIs that were registered", async () => {
    const client = await registerOAuthClient({
      redirectUris: ["https://example.com/callback"],
    });

    expect(await clientAllowsRedirect(client.clientId, "https://example.com/callback")).toBe(true);
    expect(await clientAllowsRedirect(client.clientId, "https://evil.example/callback")).toBe(false);
  });

  it("requires S256 PKCE and an active registered redirect before issuing a code", async () => {
    const client = await registerOAuthClient({ redirectUris: ["https://example.com/callback"] });
    const common = {
      clientId: client.clientId,
      redirectUri: "https://example.com/callback",
      scope: "research:read",
      userId: state.userId,
    };
    for (const invalid of [
      {},
      { codeChallenge: challengeFor(VERIFIER) },
      { codeChallenge: challengeFor(VERIFIER), codeChallengeMethod: "plain" },
      { codeChallenge: "short", codeChallengeMethod: "S256" },
    ]) {
      await expect(createAuthorizationCode({ ...common, ...invalid }))
        .rejects.toMatchObject({ code: "invalid_request" });
    }
    await expect(createAuthorizationCode({
      ...common,
      redirectUri: "https://evil.example/callback",
      codeChallenge: challengeFor(VERIFIER),
      codeChallengeMethod: "S256",
    })).rejects.toMatchObject({ code: "invalid_request" });
    await revokeOAuthClient(client.clientId);
    await expect(createAuthorizationCode({
      ...common,
      codeChallenge: challengeFor(VERIFIER),
      codeChallengeMethod: "S256",
    })).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("supports opt-in email permissions but leaves the exact default grants unchanged", () => {
    expect(DEFAULT_SCOPES).toEqual([
      "research:read", "research:write", "drafts:write", "progress:read", "product_truth:read",
    ]);
    expect(DEFAULT_OAUTH_SCOPES).toEqual(["research:read", "product_truth:read"]);
    expect(SUPPORTED_SCOPES).toEqual([...ALLOWED_SCOPES]);
    for (const missing of [undefined, null]) expect(scopesFromRequest(missing)).toEqual([...DEFAULT_OAUTH_SCOPES]);
    expect(scopesFromRequest("")).toEqual([]);
    expect(scopesFromRequest("research:read conversations:read folders:read followups:read followups:write")).toEqual([
      "research:read", "conversations:read", "folders:read", "followups:read", "followups:write",
    ]);
    for (const forbidden of ["*", "send:write", "drafts:approve", "drafts:queue", "records:delete", "settings:write", "jobs:write"]) {
      expect(() => scopesFromRequest(forbidden)).toThrow(/unsupported scope/i);
      expect(ALLOWED_SCOPES as readonly string[]).not.toContain(forbidden);
    }
  });
});

describe("authorization code exchange", () => {
  async function issue(scope = "research:read research:write") {
    const client = await registerOAuthClient({
      redirectUris: ["https://example.com/callback"],
    });
    const code = await createAuthorizationCode({
      clientId: client.clientId,
      redirectUri: "https://example.com/callback",
      scope,
      userId: state.userId,
      codeChallenge: challengeFor(VERIFIER),
      codeChallengeMethod: "S256",
    });
    return { client, code };
  }

  it.each(["", "research:read", DEFAULT_SCOPES.join(" "), "folders:read conversations:read followups:read followups:write"])(
    "preserves the exact stored grant through exchange and omitted-scope refresh: %s", async (scope) => {
      const { client, code } = await issue(scope);
      const token = await exchangeAuthorizationCode({
        code, clientId: client.clientId, clientSecret: client.clientSecret, codeVerifier: VERIFIER,
      });
      expect(token.scope).toBe(scope);
      expect((await verifyOAuthToken(token.accessToken))!.scopes).toEqual(scope.split(/\s+/).filter(Boolean));
      const next = await refreshAccessToken({ refreshToken: token.refreshToken, clientId: client.clientId });
      expect(next.scope).toBe(scope);
      expect((await verifyOAuthToken(next.accessToken))!.scopes).toEqual(scope.split(/\s+/).filter(Boolean));
    },
  );

  it.each(["followups:write", "research:read conversations:read", "*", "send:write", "research:read unknown:scope"])(
    "rejects refresh expansion or unknown permissions without consuming the grant: %s", async (scope) => {
      const { client, code } = await issue("research:read");
      const token = await exchangeAuthorizationCode({ code, clientId: client.clientId, codeVerifier: VERIFIER });
      await expect(refreshAccessToken({ refreshToken: token.refreshToken, clientId: client.clientId, scope }))
        .rejects.toMatchObject({ code: "invalid_scope" });
      const preserved = await refreshAccessToken({ refreshToken: token.refreshToken, clientId: client.clientId });
      expect(preserved.scope).toBe("research:read");
    },
  );

  it.each(["research:read"])("keeps an explicitly narrowed refresh grant narrowed on later omission: %s", async (scope) => {
    const { client, code } = await issue("research:read conversations:read followups:write");
    const token = await exchangeAuthorizationCode({ code, clientId: client.clientId, codeVerifier: VERIFIER });
    const narrowed = await refreshAccessToken({ refreshToken: token.refreshToken, clientId: client.clientId, scope });
    expect(narrowed.scope).toBe(scope);
    expect((await verifyOAuthToken(narrowed.accessToken))!.scopes).toEqual(scope.split(/\s+/).filter(Boolean));
    await expect(refreshAccessToken({
      refreshToken: narrowed.refreshToken, clientId: client.clientId, scope: "conversations:read",
    })).rejects.toMatchObject({ code: "invalid_scope" });
    const later = await refreshAccessToken({ refreshToken: narrowed.refreshToken, clientId: client.clientId });
    expect(later.scope).toBe(scope);
  });

  it("treats a blank refresh scope as absent instead of revoking every permission", async () => {
    const { client, code } = await issue("research:read conversations:read");
    const token = await exchangeAuthorizationCode({ code, clientId: client.clientId, codeVerifier: VERIFIER });
    // A form-encoded blank scope is a client encoding quirk, not a request to drop the whole grant.
    const blank = await refreshAccessToken({
      refreshToken: token.refreshToken, clientId: client.clientId, scope: "",
    });
    expect(blank.scope).toBe("research:read conversations:read");
    expect((await verifyOAuthToken(blank.accessToken))!.scopes).toEqual(["research:read", "conversations:read"]);
    // And the same for whitespace only.
    const spaced = await refreshAccessToken({
      refreshToken: blank.refreshToken, clientId: client.clientId, scope: "   ",
    });
    expect(spaced.scope).toBe("research:read conversations:read");
  });

  it("refuses a public client that presents any client_secret", async () => {
    const publicClient = await registerOAuthClient({
      redirectUris: ["https://example.com/callback"], tokenEndpointAuthMethod: "none",
    });
    const registered = await getOAuthClient(publicClient.clientId);
    expect(registered).not.toBeNull();
    const body = new URLSearchParams({
      grant_type: "authorization_code", code: "irrelevant", client_id: publicClient.clientId,
      client_secret: "not-the-registered-method", code_verifier: VERIFIER,
      redirect_uri: "https://example.com/callback",
    });
    const response = await tokenPost(new Request("https://growth.example/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    }));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "invalid_client" });
    // The same client without a secret is authenticated by client_id plus PKCE alone, so it must
    // reach the code check (invalid_grant) rather than failing authentication.
    const withoutSecret = await tokenPost(new Request("https://growth.example/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code", code: "irrelevant", client_id: publicClient.clientId,
        code_verifier: VERIFIER, redirect_uri: "https://example.com/callback",
      }),
    }));
    expect(withoutSecret.status).toBe(400);
    expect(await withoutSecret.json()).toMatchObject({ error: "invalid_grant" });
    await revokeOAuthClient(publicClient.clientId);
  });

  it.each([undefined, "", "research:read", "research:read conversations:read followups:write"])(
    "ignores forged token-endpoint scope and uses only the authorization code grant: %s", async (scope) => {
      const { client, code } = await issue("research:read research:write");
      const body = new URLSearchParams({
        grant_type: "authorization_code", code, client_id: client.clientId,
        client_secret: client.clientSecret, code_verifier: VERIFIER,
        redirect_uri: "https://example.com/callback",
      });
      if (scope !== undefined) body.set("scope", scope);
      const missingSecret = new URLSearchParams(body);
      missingSecret.delete("client_secret");
      const unauthenticated = await tokenPost(new Request("http://localhost:3100/api/oauth/token", {
        method: "POST", body: missingSecret,
      }));
      expect(unauthenticated.status).toBe(401);
      expect(await unauthenticated.json()).toMatchObject({ error: "invalid_client" });
      const response = await tokenPost(new Request("http://localhost:3100/api/oauth/token", { method: "POST", body }));
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.scope).toBe("research:read research:write");
      expect((await verifyOAuthToken(result.access_token))!.scopes).toEqual(["research:read", "research:write"]);
    },
  );

  it("exchanges a code with PKCE for a token that the MCP accepts", async () => {
    const { client, code } = await issue();

    const token = await exchangeAuthorizationCode({
      code,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      codeVerifier: VERIFIER,
      redirectUri: "https://example.com/callback",
    });

    expect(token.tokenType).toBe("Bearer");
    expect(token.expiresIn).toBeGreaterThan(0);

    const identity = await verifyOAuthToken(token.accessToken);
    expect(identity).not.toBeNull();
    expect(identity!.userId).toBe(state.userId);
    expect(identity!.clientId).toBe(client.clientId);
    expect(identity!.scopes).toEqual(["research:read", "research:write"]);
  });

  it("refuses to reuse a code", async () => {
    const { client, code } = await issue();

    await exchangeAuthorizationCode({
      code,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      codeVerifier: VERIFIER,
      redirectUri: "https://example.com/callback",
    });

    await expect(
      exchangeAuthorizationCode({
        code,
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        codeVerifier: VERIFIER,
        redirectUri: "https://example.com/callback",
      }),
    ).rejects.toThrow(/already used/i);
  });

  it("allows only one concurrent claim of a code and of its refresh token", async () => {
    const { client, code } = await issue("research:read");
    const exchange = () => exchangeAuthorizationCode({ code, clientId: client.clientId, codeVerifier: VERIFIER });
    const results = await Promise.allSettled([exchange(), exchange()]);
    expect(results.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((entry) => entry.status === "rejected")).toHaveLength(1);
    const token = results.find((entry) => entry.status === "fulfilled")!;
    if (token.status !== "fulfilled") throw new Error("Expected one exchange");
    const refresh = () => refreshAccessToken({ refreshToken: token.value.refreshToken, clientId: client.clientId });
    const refreshed = await Promise.allSettled([refresh(), refresh()]);
    expect(refreshed.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
    expect(refreshed.filter((entry) => entry.status === "rejected")).toHaveLength(1);
    const success = refreshed.find((entry) => entry.status === "fulfilled")!;
    if (success.status !== "fulfilled") throw new Error("Expected one refresh");
    expect(success.value.scope).toBe("research:read");
  });

  it("refuses a wrong PKCE verifier", async () => {
    const { client, code } = await issue();

    await expect(
      exchangeAuthorizationCode({
        code,
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        codeVerifier: crypto.randomUUID(),
        redirectUri: "https://example.com/callback",
      }),
    ).rejects.toThrow(/code_verifier/i);
  });

  it("requires the registered client_secret_post secret for confidential clients", async () => {
    const { client, code } = await issue();
    await expect(exchangeAuthorizationCodeImpl({ code, clientId: client.clientId, codeVerifier: VERIFIER }))
      .rejects.toMatchObject({ code: "invalid_client" });
    const token = await exchangeAuthorizationCode({ code, clientId: client.clientId, codeVerifier: VERIFIER });
    await expect(refreshAccessTokenImpl({ refreshToken: token.refreshToken, clientId: client.clientId }))
      .rejects.toMatchObject({ code: "invalid_client" });
    await expect(refreshAccessToken({ refreshToken: token.refreshToken, clientId: client.clientId }))
      .resolves.toMatchObject({ tokenType: "Bearer" });
  });

  it("refuses a wrong client secret", async () => {
    const { client, code } = await issue();

    await expect(
      exchangeAuthorizationCode({
        code,
        clientId: client.clientId,
        clientSecret: crypto.randomUUID(),
        codeVerifier: VERIFIER,
        redirectUri: "https://example.com/callback",
      }),
    ).rejects.toMatchObject({ code: "invalid_client" });
  });

  it("refuses a redirect_uri that differs from the one in the code", async () => {
    const { client, code } = await issue();

    await expect(
      exchangeAuthorizationCode({
        code,
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        codeVerifier: VERIFIER,
        redirectUri: "https://example.com/other",
      }),
    ).rejects.toThrow(/redirect_uri/i);
  });

  it("requires redirect_uri on token exchange and leaves the code usable after omission", async () => {
    const { client, code } = await issue();
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code_verifier: VERIFIER,
    });
    const missing = await tokenPost(new Request("http://localhost:3100/api/oauth/token", {
      method: "POST",
      body,
    }));
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: "invalid_grant" });

    const token = await exchangeAuthorizationCode({
      code,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      codeVerifier: VERIFIER,
      redirectUri: "https://example.com/callback",
    });
    expect(token.tokenType).toBe("Bearer");
  });

  it("refuses an expired token", async () => {
    const { client, code } = await issue();
    const token = await exchangeAuthorizationCode({
      code,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      codeVerifier: VERIFIER,
      redirectUri: "https://example.com/callback",
    });

    expect(await verifyOAuthToken(token.accessToken)).not.toBeNull();

    const db = await getDb();
    await db.query(`UPDATE oauth_tokens SET expires_at = now() - interval '1 hour'`);

    expect(await verifyOAuthToken(token.accessToken)).toBeNull();
  });

  it("does not treat a random string as a token", async () => {
    expect(await verifyOAuthToken(crypto.randomUUID())).toBeNull();
  });

  it("issues a refresh token and rotates it on use", async () => {
    const { client, code } = await issue();
    const first = await exchangeAuthorizationCode({
      code,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      codeVerifier: VERIFIER,
      redirectUri: "https://example.com/callback",
    });

    expect(first.refreshToken).toBeTruthy();

    const refreshed = await refreshAccessToken({
      refreshToken: first.refreshToken,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
    });

    expect(refreshed.accessToken).not.toBe(first.accessToken);
    expect(refreshed.refreshToken).not.toBe(first.refreshToken);
    expect(await verifyOAuthToken(refreshed.accessToken)).not.toBeNull();

    // The rotated token cannot be replayed.
    await expect(
      refreshAccessToken({
        refreshToken: first.refreshToken,
        clientId: client.clientId,
        clientSecret: client.clientSecret,
      }),
    ).rejects.toThrow(/already used/i);
  });

  it("refuses a refresh token from a different client", async () => {
    const { client, code } = await issue();
    const first = await exchangeAuthorizationCode({
      code,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      codeVerifier: VERIFIER,
      redirectUri: "https://example.com/callback",
    });

    const other = await registerOAuthClient({ redirectUris: ["https://other.example/cb"] });

    await expect(
      refreshAccessToken({
        refreshToken: first.refreshToken,
        clientId: other.clientId,
      }),
    ).rejects.toThrow(/different client/i);
  });

  it("revokes individual tokens and RFC 7009 treats unknown tokens identically", async () => {
    const { client, code } = await issue("research:read");
    const token = await exchangeAuthorizationCode({ code, clientId: client.clientId, codeVerifier: VERIFIER });
    expect(await verifyOAuthToken(token.accessToken)).not.toBeNull();
    expect(await revokeOAuthToken({ token: token.refreshToken, clientId: client.clientId })).toBe(true);
    expect(await verifyOAuthToken(token.accessToken)).toBeNull();
    expect(await revokeOAuthToken({ token: token.accessToken, clientId: client.clientId })).toBe(true);
    await expect(refreshAccessToken({ refreshToken: token.refreshToken, clientId: client.clientId }))
      .rejects.toMatchObject({ code: "invalid_grant" });
    expect(await revokeOAuthToken({ token: "not-a-token" })).toBe(false);
  });

  it("exposes RFC 7009 as a form-encoded, no-store token revocation endpoint", async () => {
    const { client, code } = await issue("research:read");
    const token = await exchangeAuthorizationCode({ code, clientId: client.clientId, codeVerifier: VERIFIER });
    const invalidCredentials = await revokePost(new Request("https://growth.example/api/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: token.refreshToken,
        client_id: client.clientId,
        client_secret: "incorrect-secret",
      }),
    }));
    expect(invalidCredentials.status).toBe(401);
    expect(await invalidCredentials.json()).toMatchObject({ error: "invalid_client" });
    const response = await revokePost(new Request("https://growth.example/api/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: token.refreshToken,
        client_id: client.clientId,
        client_secret: client.clientSecret,
      }),
    }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(refreshAccessToken({ refreshToken: token.refreshToken, clientId: client.clientId }))
      .rejects.toMatchObject({ code: "invalid_grant" });
    const missingAuth = await revokePost(new Request("https://growth.example/api/oauth/revoke", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: "unknown-token" }),
    }));
    expect(missingAuth.status).toBe(401);
    const unknown = await revokePost(new Request("https://growth.example/api/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: "unknown-token", client_id: client.clientId, client_secret: client.clientSecret }),
    }));
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({});
  });

  it("revokes a grant, its tokens, and the whole client lifecycle immediately", async () => {
    const { client, code } = await issue("research:read");
    const token = await exchangeAuthorizationCode({ code, clientId: client.clientId, codeVerifier: VERIFIER });
    const db = await getDb();
    const grantRows = await db.query<{ grant_id: string }>(
      `SELECT grant_id FROM oauth_tokens WHERE token_hash = $1`,
      [crypto.createHash("sha256").update(token.accessToken).digest("hex")],
    );
    const grantId = grantRows.rows[0]!.grant_id;
    const lifecycle = await getOAuthLifecycle();
    expect(lifecycle.clients.some((entry) => entry.client_id === client.clientId)).toBe(true);
    expect(lifecycle.grants.some((entry) => entry.id === grantId && entry.active_access_tokens === 1)).toBe(true);
    expect(await revokeOAuthGrant(grantId)).toBe(true);
    expect(await verifyOAuthToken(token.accessToken)).toBeNull();
    await expect(refreshAccessToken({ refreshToken: token.refreshToken, clientId: client.clientId }))
      .rejects.toMatchObject({ code: "invalid_grant" });
    expect(await revokeOAuthClient(client.clientId)).toBe(true);
    expect(await clientAllowsRedirect(client.clientId, "https://example.com/callback")).toBe(false);
    expect(await revokeOAuthGrant("missing-grant")).toBe(false);
  });

  it("refuses HTTP Basic on the token and revocation endpoints", async () => {
    const { client, code } = await issue("research:read");
    const token = await exchangeAuthorizationCode({
      code, clientId: client.clientId, clientSecret: client.clientSecret, codeVerifier: VERIFIER,
    });
    // DCR registers public clients, so HTTP Basic is never a registered method: a
    // credential presented that way must be refused rather than treated as authentication.
    const basic = `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64")}`;
    const tokenResponse = await tokenPost(new Request("https://growth.example/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: basic },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: token.refreshToken,
        client_id: client.clientId,
      }),
    }));
    expect(tokenResponse.status).toBe(401);
    expect(tokenResponse.headers.get("cache-control")).toBe("no-store");
    expect(await tokenResponse.json()).toMatchObject({ error: "invalid_client" });

    const revokeResponse = await revokePost(new Request("https://growth.example/api/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: basic },
      body: new URLSearchParams({ token: token.refreshToken, client_id: client.clientId }),
    }));
    expect(revokeResponse.status).toBe(401);
    expect(await revokeResponse.json()).toMatchObject({ error: "invalid_client" });

    // Nothing above was revoked or consumed: the same refresh token still rotates normally.
    const rotated = await refreshAccessToken({ refreshToken: token.refreshToken, clientId: client.clientId });
    expect(rotated.refreshToken).not.toBe(token.refreshToken);
  });
});