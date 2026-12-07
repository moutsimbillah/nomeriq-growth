import crypto from "node:crypto";
import { isIP } from "node:net";

import { getDb } from "@/lib/db/client";
import { AppError } from "@/lib/utils";

export function assertSameOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  if (!origin) {
    throw new AppError(
      "This request is missing an Origin header and was blocked.",
      403,
      "origin_required",
    );
  }
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    throw new AppError("Invalid request origin.", 403, "invalid_origin");
  }

  const allowed = new Set<string>();
  try {
    allowed.add(new URL(request.url).host);
  } catch {
    // Ignore invalid request URL; the configured APP_URL is still checked.
  }
  if (process.env.APP_URL) {
    try {
      allowed.add(new URL(process.env.APP_URL).host);
    } catch {
      // Configuration error is surfaced elsewhere.
    }
  }
  const host = request.headers.get("host");
  if (host) allowed.add(host);

  if (!allowed.has(originUrl.host)) {
    throw new AppError("Cross-origin request blocked.", 403, "invalid_origin");
  }
}

const attempts = new Map<string, { count: number; resetAt: number }>();

export function checkLoginRateLimit(key: string): void {
  const now = Date.now();
  const record = attempts.get(key);
  if (!record || record.resetAt < now) {
    attempts.set(key, { count: 0, resetAt: now + 15 * 60_000 });
    return;
  }
  if (record.count >= 8) {
    throw new AppError(
      "Too many sign-in attempts. Try again in 15 minutes.",
      429,
      "rate_limited",
    );
  }
}

export function recordLoginFailure(key: string): void {
  const now = Date.now();
  const record = attempts.get(key);
  if (!record || record.resetAt < now) {
    attempts.set(key, { count: 1, resetAt: now + 15 * 60_000 });
  } else {
    record.count += 1;
  }
}

export function clearLoginFailures(key: string): void {
  attempts.delete(key);
}

/** Open DCR is bounded by a shared database-backed per-address budget and an atomic pending cap. */
export const OAUTH_REGISTRATIONS_PER_HOUR = 10;

function registrationAddressKey(ip: string): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) {
    throw new AppError("OAuth registration rate limiting is unavailable.", 503, "rate_limit_unavailable");
  }
  return crypto.createHmac("sha256", secret)
    .update("oauth-dcr-address\0", "utf8")
    .update(ip)
    .digest("hex");
}

export async function checkOAuthRegistrationRateLimit(ip: string): Promise<void> {
  const db = await getDb();
  const key = registrationAddressKey(ip);
  const result = await db.query<{ attempt_count: number }>(
    `INSERT INTO oauth_registration_rate_limits (address_key, window_started_at, attempt_count)
     VALUES ($1, now(), 1)
     ON CONFLICT (address_key) DO UPDATE SET
       window_started_at = CASE
         WHEN oauth_registration_rate_limits.window_started_at <= now() - interval '1 hour' THEN now()
         ELSE oauth_registration_rate_limits.window_started_at END,
       attempt_count = CASE
         WHEN oauth_registration_rate_limits.window_started_at <= now() - interval '1 hour' THEN 1
         ELSE oauth_registration_rate_limits.attempt_count + 1 END
     WHERE oauth_registration_rate_limits.window_started_at <= now() - interval '1 hour'
        OR oauth_registration_rate_limits.attempt_count < $2
     RETURNING attempt_count`,
    [key, OAUTH_REGISTRATIONS_PER_HOUR],
  );
  if (result.rows.length === 0) {
    throw new AppError(
      "Too many connector registrations from this address. Try again in an hour.",
      429,
      "rate_limited",
    );
  }
  // Keep only recent keyed entries; raw addresses are never stored.
  await db.query(
    `DELETE FROM oauth_registration_rate_limits
      WHERE window_started_at <= now() - interval '2 hours'`,
  );
}

/** Test seam: clears every persisted registration window. */
export async function resetOAuthRegistrationLimits(): Promise<void> {
  const db = await getDb();
  await db.query(`DELETE FROM oauth_registration_rate_limits`);
}

/**
 * Resolve DCR's address only from an explicitly configured, platform-trusted single-IP header.
 * Do not parse an untrusted X-Forwarded-For chain: the deployment must select a header that its
 * proxy sanitizes and sets to exactly the client IP. Missing/malformed values fail closed.
 */
export function trustedOAuthClientIp(request: Request): string {
  const headerName = process.env.TRUSTED_PROXY_IP_HEADER?.trim().toLowerCase();
  if (!headerName || !/^[a-z0-9-]+$/.test(headerName)) {
    throw new AppError("OAuth registration requires a trusted proxy IP header configuration.", 503, "trusted_proxy_not_configured");
  }
  const value = request.headers.get(headerName)?.trim();
  if (!value || value.includes(",") || isIP(value) === 0) {
    throw new AppError("OAuth registration could not verify the client address.", 503, "trusted_proxy_address_unavailable");
  }
  return value.toLowerCase();
}

/**
 * Best-effort address for the audit log and the sign-in limiter. `x-real-ip` wins when the proxy
 * sets it; otherwise the first hop of `x-forwarded-for` is used, which is what the documented
 * deployment supplies. This is deliberately NOT used for the OAuth DCR budget: that path requires
 * the single-value trusted header through `trustedOAuthClientIp`.
 */
export function clientIp(request: Request): string {
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || "unknown";
}
