import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { POST as registerRoute } from "@/app/api/oauth/register/route";
import {
  OAUTH_REGISTRATIONS_PER_HOUR,
  checkOAuthRegistrationRateLimit,
  resetOAuthRegistrationLimits,
} from "@/lib/auth/request";
import { closeDb, getDb } from "@/lib/db/client";
import {
  OAUTH_PENDING_CLIENT_LIMIT,
  assertClientCapacity,
  countPendingClients,
  registerOAuthClient,
} from "@/lib/oauth/server";
import { ensureWorkspaceDefaults } from "@/lib/services/settings";

async function clearClients(): Promise<void> {
  const db = await getDb();
  await db.query(`DELETE FROM oauth_clients`);
}

function registrationRequest(ip: string, name = "Test connector"): Request {
  return new Request("http://localhost:3100/api/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
    }),
  });
}

beforeAll(async () => {
  await ensureWorkspaceDefaults();
  process.env.TRUSTED_PROXY_IP_HEADER = "x-forwarded-for";
  await resetOAuthRegistrationLimits();
  await clearClients();
});

afterAll(async () => {
  await clearClients();
  await resetOAuthRegistrationLimits();
  await closeDb();
  const dir = process.env.PGLITE_DIR;
  if (dir && dir.startsWith(".data/test-vitest-")) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("connector registration rate limit", () => {
  it("keeps the runtime ceiling and the persisted CHECK from drifting apart", async () => {
    const sql = await fs.readFile(
      path.join(process.cwd(), "src/db/migrations/055_oauth_registration_rate_limits.sql"),
      "utf8",
    );
    const bound = /attempt_count BETWEEN 1 AND (\d+)/.exec(sql);
    expect(bound?.[1]).toBe(String(OAUTH_REGISTRATIONS_PER_HOUR));
  });

  it("allows the hourly budget and refuses the next one using shared database state", async () => {
    await resetOAuthRegistrationLimits();
    const ip = "203.0.113.10";

    for (let i = 0; i < OAUTH_REGISTRATIONS_PER_HOUR; i += 1) {
      await expect(checkOAuthRegistrationRateLimit(ip)).resolves.toBeUndefined();
    }
    await expect(checkOAuthRegistrationRateLimit(ip)).rejects.toMatchObject({
      code: "rate_limited",
      status: 429,
    });
  });

  it("serializes concurrent attempts and gives each address its own window", async () => {
    await resetOAuthRegistrationLimits();
    const attempts = await Promise.allSettled(
      Array.from({ length: OAUTH_REGISTRATIONS_PER_HOUR + 3 }, () =>
        checkOAuthRegistrationRateLimit("198.51.100.7"),
      ),
    );
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(OAUTH_REGISTRATIONS_PER_HOUR);
    expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(3);
    await expect(checkOAuthRegistrationRateLimit("198.51.100.8")).resolves.toBeUndefined();
  });

  it("fails closed when trusted proxy information is unavailable", async () => {
    const prior = process.env.TRUSTED_PROXY_IP_HEADER;
    try {
      delete process.env.TRUSTED_PROXY_IP_HEADER;
      const missing = await registerRoute(registrationRequest("192.0.2.66"));
      expect(missing.status).toBe(503);
      expect(((await missing.json()) as { code?: string }).code).toBe("trusted_proxy_not_configured");
      process.env.TRUSTED_PROXY_IP_HEADER = "x-forwarded-for";
      const chain = await registerRoute(registrationRequest("192.0.2.66, 198.51.100.2"));
      expect(chain.status).toBe(503);
      expect(((await chain.json()) as { code?: string }).code).toBe("trusted_proxy_address_unavailable");
    } finally {
      if (prior === undefined) delete process.env.TRUSTED_PROXY_IP_HEADER;
      else process.env.TRUSTED_PROXY_IP_HEADER = prior;
    }
  });

  it("is refused through the real route, not just the helper", async () => {
    await resetOAuthRegistrationLimits();
    await clearClients();
    const ip = "192.0.2.55";

    const statuses: number[] = [];
    for (let i = 0; i < OAUTH_REGISTRATIONS_PER_HOUR + 1; i += 1) {
      const response = await registerRoute(registrationRequest(ip, `Flood ${i}`));
      statuses.push(response.status);
    }

    expect(statuses.slice(0, OAUTH_REGISTRATIONS_PER_HOUR).every((s) => s === 201)).toBe(true);
    expect(statuses[OAUTH_REGISTRATIONS_PER_HOUR]).toBe(429);

    const last = await registerRoute(registrationRequest(ip));
    const body = (await last.json()) as { code?: string };
    expect(body.code).toBe("rate_limited");
  });
});

describe("unapproved client cap", () => {
  it("counts only clients no token was ever issued for", async () => {
    await clearClients();
    const db = await getDb();

    for (let i = 0; i < 3; i += 1) {
      await db.query(
        `INSERT INTO oauth_clients (id, client_id, client_secret, client_name, redirect_uris, last_used_at)
         VALUES ($1, $2, 'x', $3, '[]'::jsonb, $4)`,
        [crypto.randomUUID(), `nq_pending_${i}`, `pending ${i}`, null],
      );
    }
    await db.query(
      `INSERT INTO oauth_clients (id, client_id, client_secret, client_name, redirect_uris, last_used_at)
       VALUES ($1, 'nq_approved', 'x', 'approved', '[]'::jsonb, now())`,
      [crypto.randomUUID()],
    );

    expect(await countPendingClients()).toBe(3);
    await expect(assertClientCapacity()).resolves.toBeUndefined();
  });

  it("refuses registration once the pending cap is reached, and frees up when one is approved", async () => {
    await clearClients();
    const db = await getDb();

    for (let i = 0; i < OAUTH_PENDING_CLIENT_LIMIT; i += 1) {
      await db.query(
        `INSERT INTO oauth_clients (id, client_id, client_secret, client_name, redirect_uris)
         VALUES ($1, $2, 'x', $3, '[]'::jsonb)`,
        [crypto.randomUUID(), `nq_pending_${i}`, `pending ${i}`],
      );
    }

    expect(await countPendingClients()).toBe(OAUTH_PENDING_CLIENT_LIMIT);
    await expect(assertClientCapacity()).rejects.toMatchObject({
      code: "client_capacity_reached",
      status: 429,
    });

    // The route refuses too, so the cap is not merely advisory.
    await resetOAuthRegistrationLimits();
    const refused = await registerRoute(registrationRequest("192.0.2.99", "One too many"));
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { code?: string }).code).toBe("client_capacity_reached");

    // Approving any one connector (a token was issued) frees a slot.
    await db.query(
      `UPDATE oauth_clients SET last_used_at = now() WHERE client_id = 'nq_pending_0'`,
    );
    expect(await countPendingClients()).toBe(OAUTH_PENDING_CLIENT_LIMIT - 1);
    await expect(assertClientCapacity()).resolves.toBeUndefined();
  });

  it("serializes the capacity decision behind a table lock before counting", async () => {
    // PGlite funnels every query and transaction through one semaphore, so a Promise.allSettled
    // race below cannot prove mutual exclusion. Pin the mechanism itself: the count and the insert
    // must sit behind the documented table lock, or a second app instance could interleave.
    const source = await fs.readFile(
      path.join(process.cwd(), "src/lib/oauth/server.ts"),
      "utf8",
    );
    const lockIndex = source.indexOf("LOCK TABLE oauth_clients IN SHARE ROW EXCLUSIVE MODE");
    const countIndex = source.indexOf("SELECT count(*)::int AS n FROM oauth_clients", lockIndex);
    const insertIndex = source.indexOf("INSERT INTO oauth_clients", countIndex);
    expect(lockIndex).toBeGreaterThan(-1);
    expect(countIndex).toBeGreaterThan(lockIndex);
    expect(insertIndex).toBeGreaterThan(countIndex);
  });

  it("serializes concurrent inserts at the pending-client ceiling", async () => {
    await clearClients();
    const db = await getDb();
    for (let i = 0; i < OAUTH_PENDING_CLIENT_LIMIT - 1; i += 1) {
      await db.query(
        `INSERT INTO oauth_clients (id, client_id, client_secret, client_name, redirect_uris)
         VALUES ($1, $2, 'x', $3, '[]'::jsonb)`,
        [crypto.randomUUID(), `nq_concurrent_${i}`, `concurrent ${i}`],
      );
    }
    const registrations = await Promise.allSettled([
      registerOAuthClient({ redirectUris: ["https://example.invalid/one"], tokenEndpointAuthMethod: "none" }),
      registerOAuthClient({ redirectUris: ["https://example.invalid/two"], tokenEndpointAuthMethod: "none" }),
    ]);
    expect(registrations.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(registrations.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await countPendingClients()).toBe(OAUTH_PENDING_CLIENT_LIMIT);
  });
});