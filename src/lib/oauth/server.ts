import crypto from "node:crypto";

import { ALLOWED_SCOPES, DEFAULT_OAUTH_SCOPES } from "@/lib/agent/scopes";
import { getDb } from "@/lib/db/client";
import { AppError } from "@/lib/utils";

/**
 * OAuth 2.1 for hosted MCP connectors.
 *
 * claude.ai and ChatGPT will not accept a static API key for a remote connector: they
 * register themselves (dynamic client registration), send the founder through an
 * authorization-code flow, and then call the MCP with the token they received. Everything
 * here exists so that a connector ends up with an opaque token bound to one user and a
 * scope list limited to the founder's consent — email permissions are opt-in,
 * never send, approve, queue, delete, settings or job controls.
 */

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60 * 8;
export const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30;
export const AUTH_CODE_TTL_SECONDS = 60 * 10;
export const SUPPORTED_SCOPES = [...ALLOWED_SCOPES] as string[];

function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

function hashToken(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export async function authenticateOAuthClient(clientId: string, clientSecret?: string | null): Promise<boolean> {
  const db = await getDb();
  const clients = await db.query<{ client_secret: string; token_endpoint_auth_method: string }>(
    `SELECT client_secret, token_endpoint_auth_method
       FROM oauth_clients WHERE client_id = $1 AND revoked_at IS NULL`,
    [clientId],
  );
  const client = clients.rows[0];
  if (!client) return false;
  if (client.token_endpoint_auth_method === "none") return !clientSecret;
  if (client.token_endpoint_auth_method !== "client_secret_post" || !clientSecret) return false;
  const given = hashToken(clientSecret);
  return given.length === client.client_secret.length
    && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(client.client_secret));
}

export interface RegisteredClient {
  clientId: string;
  clientSecret: string;
  clientName: string;
  redirectUris: string[];
}

function cleanRedirectUris(input: unknown): string[] {
  if (!Array.isArray(input)) {
    throw new AppError("redirect_uris must be an array.", 400, "invalid_client_metadata");
  }

  const uris = input
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim())
    .slice(0, 10);

  if (!uris.length) {
    throw new AppError("At least one redirect_uri is required.", 400, "invalid_client_metadata");
  }

  for (const uri of uris) {
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      throw new AppError(`redirect_uri is not a valid URL: ${uri}`, 400, "invalid_client_metadata");
    }
    if (parsed.protocol !== "https:") {
      const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
      if (parsed.protocol !== "http:" || !loopbackHosts.has(parsed.hostname.toLowerCase())) {
        throw new AppError("redirect_uri must use HTTPS, except for a literal loopback HTTP URI.", 400, "invalid_client_metadata");
      }
    }
    if (parsed.username || parsed.password || parsed.hash) {
      throw new AppError("redirect_uri must not include user information or a fragment.", 400, "invalid_client_metadata");
    }
    if (uri.length > 2000) {
      throw new AppError("redirect_uri is too long.", 400, "invalid_client_metadata");
    }
  }

  return uris;
}

export const OAUTH_PENDING_CLIENT_LIMIT = 50;

/**
 * A client is "pending" until a token is issued for it — that is, until the founder has
 * actually approved a connector. Registration is open, so this cap is what stops an
 * unbounded flood of unapproved clients from growing the table forever.
 */
export async function countPendingClients(): Promise<number> {
  const db = await getDb();
  const result = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM oauth_clients WHERE last_used_at IS NULL AND revoked_at IS NULL`,
  );
  return Number(result.rows[0]?.n ?? 0);
}

export async function assertClientCapacity(): Promise<void> {
  const pending = await countPendingClients();
  if (pending >= OAUTH_PENDING_CLIENT_LIMIT) {
    throw new AppError(
      `Too many connectors are waiting to be approved (${pending}). Approve or remove one before registering another.`,
      429,
      "client_capacity_reached",
    );
  }
}

export async function registerOAuthClient(input: {
  clientName?: unknown;
  redirectUris?: unknown;
  tokenEndpointAuthMethod?: "client_secret_post" | "none";
}): Promise<RegisteredClient> {
  const db = await getDb();
  const clientName =
    typeof input.clientName === "string" && input.clientName.trim()
      ? input.clientName.trim().slice(0, 100)
      : "MCP connector";
  const redirectUris = cleanRedirectUris(input.redirectUris);

  const clientId = `nq_${randomToken(16)}`;
  // The legacy schema requires a secret hash even for a public OAuth client. For method "none"
  // this random value is never returned or accepted; authentication is client_id + mandatory PKCE.
  const clientSecret = randomToken(32);
  const authMethod = input.tokenEndpointAuthMethod ?? "client_secret_post";

  await db.transaction(async (tx) => {
    // Serialize all DCR capacity decisions across app instances before count-then-insert.
    await tx.query("LOCK TABLE oauth_clients IN SHARE ROW EXCLUSIVE MODE");
    const pending = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM oauth_clients WHERE last_used_at IS NULL AND revoked_at IS NULL`,
    );
    const pendingCount = Number(pending.rows[0]?.n ?? 0);
    if (pendingCount >= OAUTH_PENDING_CLIENT_LIMIT) {
      throw new AppError(
        `Too many connectors are waiting to be approved (${pendingCount}). Approve or remove one before registering another.`,
        429,
        "client_capacity_reached",
      );
    }
    await tx.query(
      `INSERT INTO oauth_clients
         (id, client_id, client_secret, client_name, redirect_uris, token_endpoint_auth_method)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
      [crypto.randomUUID(), clientId, hashToken(clientSecret), clientName, JSON.stringify(redirectUris), authMethod],
    );
  });

  return { clientId, clientSecret, clientName, redirectUris };
}

export async function getOAuthClient(clientId: string) {
  const db = await getDb();
  const result = await db.query<{
    client_id: string;
    client_name: string;
    redirect_uris: string[];
  }>(`SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = $1 AND revoked_at IS NULL`, [
    clientId,
  ]);
  return result.rows[0] ?? null;
}

export async function clientAllowsRedirect(clientId: string, redirectUri: string): Promise<boolean> {
  const client = await getOAuthClient(clientId);
  if (!client) return false;
  const uris = Array.isArray(client.redirect_uris) ? client.redirect_uris : [];
  return uris.includes(redirectUri);
}

/** Parse an explicit grant without EVER replacing an empty grant with defaults. */
function explicitScopes(scope: string): string[] {
  const requested = [...new Set(scope.split(/\s+/).filter(Boolean))];
  if (requested.some((entry) => !SUPPORTED_SCOPES.includes(entry))) {
    throw new AppError("Unsupported scope requested.", 400, "invalid_scope");
  }
  return requested;
}

/** Defaults apply only at authorization-request ingress, not to stored grants. */
export function scopesFromRequest(scope: unknown): string[] {
  if (scope == null) return [...DEFAULT_OAUTH_SCOPES];
  if (typeof scope !== "string") {
    throw new AppError("scope must be a string.", 400, "invalid_scope");
  }
  return explicitScopes(scope);
}

export function isValidS256PkceChallenge(challenge: unknown, method: unknown): challenge is string {
  return method === "S256" && typeof challenge === "string" && /^[A-Za-z0-9_-]{43}$/.test(challenge);
}

export async function createAuthorizationCode(input: {
  clientId: string;
  redirectUri: string;
  scope: string;
  userId: string;
  codeChallenge?: string | null;
  codeChallengeMethod?: string | null;
}): Promise<string> {
  const db = await getDb();
  if (!isValidS256PkceChallenge(input.codeChallenge, input.codeChallengeMethod)) {
    throw new AppError("PKCE with a valid S256 challenge is required.", 400, "invalid_request");
  }
  const client = await db.query<{ redirect_uris: string[] }>(
    `SELECT redirect_uris FROM oauth_clients WHERE client_id = $1 AND revoked_at IS NULL`,
    [input.clientId],
  );
  const redirectUris = Array.isArray(client.rows[0]?.redirect_uris) ? client.rows[0]!.redirect_uris : [];
  if (!client.rows[0] || !redirectUris.includes(input.redirectUri)) {
    throw new AppError("Unknown client or unregistered redirect_uri.", 400, "invalid_request");
  }
  const scope = explicitScopes(input.scope).join(" ");
  const code = randomToken(32);

  await db.query(
    `INSERT INTO oauth_codes
       (code, client_id, redirect_uri, scope, code_challenge, code_challenge_method, user_id, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() + ($8 || ' seconds')::interval)`,
    [
      code,
      input.clientId,
      input.redirectUri,
      scope,
      input.codeChallenge ?? null,
      input.codeChallengeMethod ?? null,
      input.userId,
      String(AUTH_CODE_TTL_SECONDS),
    ],
  );

  return code;
}

function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const expected = crypto.createHash("sha256").update(verifier).digest("base64url");
  const a = Buffer.from(expected);
  const b = Buffer.from(challenge);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function exchangeAuthorizationCode(input: {
  code: string;
  clientId: string;
  clientSecret?: string | null;
  codeVerifier?: string | null;
  redirectUri?: string | null;
}): Promise<{
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
  tokenType: "Bearer";
}> {
  const db = await getDb();

  const clientRows = await db.query<{ redirect_uris: string[] }>(
    `SELECT redirect_uris FROM oauth_clients WHERE client_id = $1 AND revoked_at IS NULL`,
    [input.clientId],
  );
  const client = clientRows.rows[0];
  if (!client || !(await authenticateOAuthClient(input.clientId, input.clientSecret))) {
    throw new AppError("Unknown client or invalid client credentials.", 401, "invalid_client");
  }

  const codeRows = await db.query<{
    client_id: string;
    redirect_uri: string;
    scope: string;
    code_challenge: string | null;
    code_challenge_method: string | null;
    user_id: string;
    expired: boolean;
    used: boolean;
  }>(
    `SELECT client_id, redirect_uri, scope, code_challenge, code_challenge_method, user_id,
            (expires_at <= now()) AS expired, (used_at IS NOT NULL) AS used
       FROM oauth_codes WHERE code = $1`,
    [input.code],
  );
  const code = codeRows.rows[0];
  if (!code) throw new AppError("Unknown authorization code.", 400, "invalid_grant");
  if (code.used) throw new AppError("This authorization code was already used.", 400, "invalid_grant");
  if (code.expired) throw new AppError("This authorization code expired.", 400, "invalid_grant");
  if (code.client_id !== input.clientId) {
    throw new AppError("The code was issued to a different client.", 400, "invalid_grant");
  }
  if (!input.redirectUri || input.redirectUri !== code.redirect_uri) {
    throw new AppError("redirect_uri is required and must match the code.", 400, "invalid_grant");
  }
  if (!code.code_challenge || code.code_challenge_method !== "S256" || !input.codeVerifier) {
    throw new AppError("A valid S256 code_verifier is required.", 400, "invalid_grant");
  }
  if (!verifyPkceS256(input.codeVerifier, code.code_challenge)) {
    throw new AppError("The code_verifier does not match the S256 challenge.", 400, "invalid_grant");
  }

  // Each consent approval creates a separate grant so simultaneous clients/sessions remain
  // independently revocable; every token issued below is bound to this new grant.
  const scopes = explicitScopes(code.scope);
  const accessToken = randomToken(32);
  const refreshToken = randomToken(32);
  const grantId = `gr_${randomToken(24)}`;
  await db.transaction(async (tx) => {
    const lockedClient = await tx.query(
      `UPDATE oauth_clients SET last_used_at = now()
        WHERE client_id = $1 AND revoked_at IS NULL RETURNING client_id`,
      [input.clientId],
    );
    if (!lockedClient.rowCount) throw new AppError("Unknown or revoked client.", 401, "invalid_client");

    const claimed = await tx.query(
      `UPDATE oauth_codes SET used_at = now()
        WHERE code = $1 AND client_id = $2 AND used_at IS NULL AND expires_at > now()
          AND EXISTS (SELECT 1 FROM oauth_clients WHERE client_id = $2 AND revoked_at IS NULL)
        RETURNING code`,
      [input.code, input.clientId],
    );
    if (!claimed.rowCount) {
      throw new AppError("This authorization code was already used or expired.", 400, "invalid_grant");
    }

    await tx.query(
      `INSERT INTO oauth_grants (id, client_id, user_id, scopes)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [grantId, input.clientId, code.user_id, JSON.stringify(scopes)],
    );
    await tx.query(
      `INSERT INTO oauth_tokens (token_hash, client_id, user_id, scopes, expires_at, grant_id)
       VALUES ($1, $2, $3, $4::jsonb, now() + ($5 || ' seconds')::interval, $6)`,
      [hashToken(accessToken), input.clientId, code.user_id, JSON.stringify(scopes), String(ACCESS_TOKEN_TTL_SECONDS), grantId],
    );
    await tx.query(
      `INSERT INTO oauth_refresh_tokens (token_hash, client_id, user_id, scopes, expires_at, grant_id)
       VALUES ($1, $2, $3, $4::jsonb, now() + ($5 || ' seconds')::interval, $6)`,
      [hashToken(refreshToken), input.clientId, code.user_id, JSON.stringify(scopes), String(REFRESH_TOKEN_TTL_SECONDS), grantId],
    );
  });

  return {
    accessToken,
    refreshToken,
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    scope: scopes.join(" "),
    tokenType: "Bearer",
  };
}

/**
 * Refresh grant. The presented refresh token is rotated: it is revoked and a new pair issued,
 * so a leaked refresh token cannot be replayed after the client has used it.
 */
export async function refreshAccessToken(input: {
  refreshToken: string;
  clientId: string;
  clientSecret?: string | null;
  scope?: string | null;
}): Promise<{
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
  tokenType: "Bearer";
}> {
  const db = await getDb();

  if (!(await authenticateOAuthClient(input.clientId, input.clientSecret))) {
    throw new AppError("Unknown client or invalid client credentials.", 401, "invalid_client");
  }

  const refreshHash = hashToken(input.refreshToken);
  const rows = await db.query<{
    client_id: string;
    user_id: string;
    grant_id: string;
    scopes: string[];
    grant_scopes: string[];
    expired: boolean;
    revoked: boolean;
    grant_revoked: boolean;
    client_revoked: boolean;
  }>(
    `SELECT token.client_id, token.user_id, token.grant_id, token.scopes,
            grant_row.scopes AS grant_scopes,
            (token.expires_at <= now()) AS expired,
            (token.revoked_at IS NOT NULL) AS revoked,
            (grant_row.revoked_at IS NOT NULL) AS grant_revoked,
            (client.revoked_at IS NOT NULL) AS client_revoked
       FROM oauth_refresh_tokens AS token
       JOIN oauth_clients AS client ON client.client_id = token.client_id
       JOIN oauth_grants AS grant_row ON grant_row.id = token.grant_id
      WHERE token.token_hash = $1`,
    [refreshHash],
  );
  const row = rows.rows[0];
  if (!row) throw new AppError("Unknown refresh token.", 400, "invalid_grant");
  if (row.revoked) throw new AppError("This refresh token was already used or revoked.", 400, "invalid_grant");
  if (row.expired) throw new AppError("This refresh token expired.", 400, "invalid_grant");
  if (row.grant_revoked || row.client_revoked) throw new AppError("This OAuth grant or client was revoked.", 400, "invalid_grant");
  if (row.client_id !== input.clientId) {
    throw new AppError("The refresh token was issued to a different client.", 400, "invalid_grant");
  }

  const granted = explicitScopes(row.scopes.join(" "));
  const grantScopes = explicitScopes(row.grant_scopes.join(" "));
  if (granted.some((scope) => !grantScopes.includes(scope))) {
    throw new AppError("Refresh token scopes exceed the active grant.", 400, "invalid_grant");
  }
  // An absent scope means "keep the grant"; a blank form field is the same absence, not a
  // deliberate request to drop every permission (which rotation would then persist).
  const requestedScope = typeof input.scope === "string" && input.scope.trim() === "" ? null : input.scope;
  const scopes = requestedScope == null ? granted : explicitScopes(requestedScope);
  if (scopes.some((scope) => !granted.includes(scope))) {
    throw new AppError("Refresh scope must be a subset of the original grant.", 400, "invalid_scope");
  }
  const accessToken = randomToken(32);
  const refreshToken = randomToken(32);

  await db.transaction(async (tx) => {
    const claimed = await tx.query(
      `UPDATE oauth_refresh_tokens SET revoked_at = now(), last_used_at = now()
        WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
          AND EXISTS (SELECT 1 FROM oauth_clients WHERE client_id = $2 AND revoked_at IS NULL)
          AND EXISTS (SELECT 1 FROM oauth_grants WHERE id = $3 AND revoked_at IS NULL)
        RETURNING token_hash`,
      [refreshHash, input.clientId, row.grant_id],
    );
    if (!claimed.rowCount) throw new AppError("This refresh token was used, expired or revoked.", 400, "invalid_grant");
    await tx.query(
      `INSERT INTO oauth_tokens (token_hash, client_id, user_id, scopes, expires_at, grant_id)
       VALUES ($1, $2, $3, $4::jsonb, now() + ($5 || ' seconds')::interval, $6)`,
      [hashToken(accessToken), input.clientId, row.user_id, JSON.stringify(scopes), String(ACCESS_TOKEN_TTL_SECONDS), row.grant_id],
    );
    await tx.query(
      `INSERT INTO oauth_refresh_tokens (token_hash, client_id, user_id, scopes, expires_at, grant_id)
       VALUES ($1, $2, $3, $4::jsonb, now() + ($5 || ' seconds')::interval, $6)`,
      [hashToken(refreshToken), input.clientId, row.user_id, JSON.stringify(scopes), String(REFRESH_TOKEN_TTL_SECONDS), row.grant_id],
    );
    await tx.query(`UPDATE oauth_grants SET last_used_at = now() WHERE id = $1 AND revoked_at IS NULL`, [row.grant_id]);
    await tx.query(`UPDATE oauth_clients SET last_used_at = now() WHERE client_id = $1 AND revoked_at IS NULL`, [input.clientId]);
  });

  return {
    accessToken,
    refreshToken,
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    scope: scopes.join(" "),
    tokenType: "Bearer",
  };
}

export async function verifyOAuthToken(token: string): Promise<{
  clientId: string;
  clientName: string;
  userId: string;
  scopes: string[];
} | null> {
  const db = await getDb();
  const tokenHash = hashToken(token);
  const result = await db.query<{
    client_id: string;
    user_id: string;
    grant_id: string;
    scopes: string[];
    client_name: string;
    expired: boolean;
    revoked: boolean;
    client_revoked: boolean;
    grant_revoked: boolean;
  }>(
    `SELECT token.client_id, token.user_id, token.grant_id, token.scopes, client.client_name,
            (token.expires_at <= now()) AS expired,
            (token.revoked_at IS NOT NULL) AS revoked,
            (client.revoked_at IS NOT NULL) AS client_revoked,
            (grant_row.revoked_at IS NOT NULL) AS grant_revoked
       FROM oauth_tokens AS token
       JOIN oauth_clients AS client ON client.client_id = token.client_id
       JOIN oauth_grants AS grant_row ON grant_row.id = token.grant_id
      WHERE token.token_hash = $1`,
    [tokenHash],
  );

  const row = result.rows[0];
  if (!row || row.expired || row.revoked || row.client_revoked || row.grant_revoked) return null;

  await db.transaction(async (tx) => {
    await tx.query(`UPDATE oauth_tokens SET last_used_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`, [tokenHash]);
    await tx.query(`UPDATE oauth_grants SET last_used_at = now() WHERE id = $1 AND revoked_at IS NULL`, [row.grant_id]);
    await tx.query(`UPDATE oauth_clients SET last_used_at = now() WHERE client_id = $1 AND revoked_at IS NULL`, [row.client_id]);
  });

  return {
    clientId: row.client_id,
    clientName: row.client_name,
    userId: row.user_id,
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
  };
}

export async function revokeOAuthToken(input: {
  token: string;
  clientId?: string | null;
  clientSecret?: string | null;
}): Promise<boolean> {
  const db = await getDb();
  const tokenHash = hashToken(input.token);
  const found = await db.query<{ client_id: string; grant_id: string; token_type: "access" | "refresh" }>(
    `SELECT client_id, grant_id, 'access'::text AS token_type FROM oauth_tokens WHERE token_hash = $1
     UNION ALL
     SELECT client_id, grant_id, 'refresh'::text AS token_type FROM oauth_refresh_tokens WHERE token_hash = $1
     LIMIT 1`,
    [tokenHash],
  );
  const row = found.rows[0];
  if (!row || (input.clientId && input.clientId !== row.client_id)) return false;

  if (input.clientSecret) {
    const clients = await db.query<{ client_secret: string }>(
      `SELECT client_secret FROM oauth_clients WHERE client_id = $1`, [row.client_id],
    );
    const expected = clients.rows[0]?.client_secret;
    const given = hashToken(input.clientSecret);
    if (!expected || given.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
      return false;
    }
  }

  await db.transaction(async (tx) => {
    if (row.token_type === "refresh") {
      await tx.query(`UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE token_hash = $1`, [tokenHash]);
      // RFC 7009 recommends invalidating access tokens issued from a revoked refresh token.
      await tx.query(`UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE grant_id = $1`, [row.grant_id]);
    } else {
      await tx.query(`UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE token_hash = $1`, [tokenHash]);
    }
  });
  return true;
}

export async function revokeOAuthGrant(grantId: string): Promise<boolean> {
  const db = await getDb();
  return db.transaction(async (tx) => {
    const revoked = await tx.query(
      `UPDATE oauth_grants SET revoked_at = COALESCE(revoked_at, now())
        WHERE id = $1 RETURNING id`,
      [grantId],
    );
    if (!revoked.rowCount) return false;
    await tx.query(`UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE grant_id = $1`, [grantId]);
    await tx.query(`UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE grant_id = $1`, [grantId]);
    return true;
  });
}

export async function revokeOAuthClient(clientId: string): Promise<boolean> {
  const db = await getDb();
  return db.transaction(async (tx) => {
    const revoked = await tx.query(
      `UPDATE oauth_clients SET revoked_at = COALESCE(revoked_at, now())
        WHERE client_id = $1 RETURNING client_id`,
      [clientId],
    );
    if (!revoked.rowCount) return false;
    await tx.query(`UPDATE oauth_codes SET used_at = COALESCE(used_at, now()) WHERE client_id = $1`, [clientId]);
    await tx.query(`UPDATE oauth_grants SET revoked_at = COALESCE(revoked_at, now()) WHERE client_id = $1`, [clientId]);
    await tx.query(`UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE client_id = $1`, [clientId]);
    await tx.query(`UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE client_id = $1`, [clientId]);
    return true;
  });
}

export async function getOAuthLifecycle() {
  const db = await getDb();
  const clients = await db.query<{
    client_id: string;
    client_name: string;
    redirect_uris: string[];
    created_at: string;
    last_used_at: string | null;
    revoked_at: string | null;
    active_grant_count: number;
  }>(
    `SELECT client.client_id, client.client_name, client.redirect_uris, client.created_at,
            client.last_used_at, client.revoked_at,
            COUNT(grant_row.id) FILTER (WHERE grant_row.revoked_at IS NULL)::int AS active_grant_count
       FROM oauth_clients AS client
       LEFT JOIN oauth_grants AS grant_row ON grant_row.client_id = client.client_id
      GROUP BY client.client_id, client.client_name, client.redirect_uris,
                client.created_at, client.last_used_at, client.revoked_at
       ORDER BY client.created_at DESC`,
  );
  const grants = await db.query<{
    id: string;
    client_id: string;
    client_name: string;
    scopes: string[];
    created_at: string;
    last_used_at: string | null;
    revoked_at: string | null;
    active_access_tokens: number;
    active_refresh_tokens: number;
  }>(
    `SELECT grant_row.id, grant_row.client_id, client.client_name, grant_row.scopes,
            grant_row.created_at, grant_row.last_used_at, grant_row.revoked_at,
            (SELECT COUNT(*)::int FROM oauth_tokens AS token
              WHERE token.grant_id = grant_row.id AND token.revoked_at IS NULL AND token.expires_at > now()) AS active_access_tokens,
            (SELECT COUNT(*)::int FROM oauth_refresh_tokens AS token
              WHERE token.grant_id = grant_row.id AND token.revoked_at IS NULL AND token.expires_at > now()) AS active_refresh_tokens
       FROM oauth_grants AS grant_row
       JOIN oauth_clients AS client ON client.client_id = grant_row.client_id
      ORDER BY grant_row.created_at DESC`,
  );
  return { clients: clients.rows, grants: grants.rows };
}
