import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";

import { closeDb, getDb } from "@/lib/db/client";
import { ensureWorkspaceDefaults } from "@/lib/services/settings";

/**
 * Migration 056 finishes the OAuth grant binding that 052 deliberately left open.
 *
 * 052 cannot enforce `grant_id NOT NULL`: between `npm run db:migrate` and the restart that follows
 * it, the previous revision is still serving and writes tokens without `grant_id`. 056 runs after
 * the new revision is on disk and must therefore (a) create a legacy grant for any still-unbound
 * row, (b) bind it, and only then (c) require the column. It must be safe to re-run and must never
 * rewrite an existing grant.
 *
 * The database this suite runs against has already applied every migration, so the test first
 * removes the constraint to reproduce the state 056 is given, then applies the real 056 file.
 */

const SQL = readFileSync("src/db/migrations/056_oauth_grant_binding_completion.sql", "utf8");
const STATEMENTS = SQL.split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n")
  .split(";")
  .map((statement) => statement.trim())
  .filter(Boolean);

let userId = "";
let clientId = "";

async function apply056() {
  const db = await getDb();
  for (const statement of STATEMENTS) await db.query(statement);
}

async function openWindow() {
  const db = await getDb();
  // Reproduce the deploy window: 052's constraint is not in place yet, so the old revision's
  // INSERT (which has no grant_id column) is accepted.
  await db.query(`ALTER TABLE oauth_tokens ALTER COLUMN grant_id DROP NOT NULL`);
  await db.query(`ALTER TABLE oauth_refresh_tokens ALTER COLUMN grant_id DROP NOT NULL`);
  await db.query(
    `INSERT INTO oauth_tokens (token_hash, client_id, user_id, scopes, expires_at)
     VALUES ('mig056_old_access', $1, $2, '["research:read","product_truth:read"]'::jsonb, now() + interval '8 hours')`,
    [clientId, userId],
  );
  await db.query(
    `INSERT INTO oauth_refresh_tokens (token_hash, client_id, user_id, scopes, expires_at)
     VALUES ('mig056_old_refresh', $1, $2, '["research:read"]'::jsonb, now() + interval '30 days')`,
    [clientId, userId],
  );
}

beforeAll(async () => {
  const db = await getDb();
  await ensureWorkspaceDefaults();
  userId = crypto.randomUUID();
  clientId = `nq_mig056_${crypto.randomUUID().slice(0, 8)}`;
  await db.query(
    `INSERT INTO users (id, email, normalized_email, name, password_hash, role)
     VALUES ($1, $2, $2, 'Mig 056', 'x', 'founder')`,
    [userId, `mig056-${userId.slice(0, 8)}@test.nomeriq.com`],
  );
  await db.query(
    `INSERT INTO oauth_clients (id, client_id, client_secret, client_name, redirect_uris)
     VALUES ($1, $2, 'x', 'Mig 056 client', '["https://example.invalid/cb"]'::jsonb)`,
    [crypto.randomUUID(), clientId],
  );
});

afterAll(async () => {
  const db = await getDb();
  await db.query(`DELETE FROM oauth_tokens WHERE client_id = $1`, [clientId]);
  await db.query(`DELETE FROM oauth_refresh_tokens WHERE client_id = $1`, [clientId]);
  await db.query(`DELETE FROM oauth_grants WHERE client_id = $1`, [clientId]);
  await db.query(`DELETE FROM oauth_clients WHERE client_id = $1`, [clientId]);
  await db.query(`DELETE FROM users WHERE id = $1`, [userId]);
  await closeDb();
  const dir = process.env.PGLITE_DIR;
  if (dir && dir.startsWith(".data/test-vitest-")) await fs.rm(dir, { recursive: true, force: true });
});

describe("migration 056 — OAuth grant binding completion", () => {
  it("binds a token the previous revision wrote during the deploy window, then enforces NOT NULL", async () => {
    const db = await getDb();
    await openWindow();

    const unbound = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM oauth_tokens WHERE grant_id IS NULL`,
    );
    expect(unbound.rows[0].n).toBeGreaterThan(0);

    await apply056();

    const expectedGrant = `legacy:${clientId}:${userId}`;
    const access = await db.query<{ grant_id: string }>(
      `SELECT grant_id FROM oauth_tokens WHERE token_hash = 'mig056_old_access'`,
    );
    const refresh = await db.query<{ grant_id: string }>(
      `SELECT grant_id FROM oauth_refresh_tokens WHERE token_hash = 'mig056_old_refresh'`,
    );
    expect(access.rows[0].grant_id).toBe(expectedGrant);
    expect(refresh.rows[0].grant_id).toBe(expectedGrant);

    // The union of the pair's token scopes, because the pre-grant schema recorded no per-connection
    // approval. Individual tokens keep their own narrower list.
    const grant = await db.query<{ scopes: string[] }>(
      `SELECT scopes FROM oauth_grants WHERE id = $1`, [expectedGrant],
    );
    expect([...grant.rows[0].scopes].sort()).toEqual(["product_truth:read", "research:read"]);

    const remaining = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM oauth_tokens WHERE grant_id IS NULL`,
    );
    expect(remaining.rows[0].n).toBe(0);

    // A token insert that omits grant_id must now be refused.
    await expect(
      db.query(
        `INSERT INTO oauth_tokens (token_hash, client_id, user_id, scopes, expires_at)
         VALUES ('mig056_should_fail', $1, $2, '[]'::jsonb, now() + interval '1 hour')`,
        [clientId, userId],
      ),
    ).rejects.toThrow(/null value|not-null/i);
  });

  it("re-runs without duplicating or rewriting the grant", async () => {
    const db = await getDb();
    const expectedGrant = `legacy:${clientId}:${userId}`;
    const before = await db.query<{ scopes: string[]; created_at: string }>(
      `SELECT scopes, created_at FROM oauth_grants WHERE id = $1`, [expectedGrant],
    );

    await apply056();
    await apply056();

    const after = await db.query<{ scopes: string[]; created_at: string }>(
      `SELECT scopes, created_at FROM oauth_grants WHERE id = $1`, [expectedGrant],
    );
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0].scopes).toEqual(before.rows[0].scopes);
    expect(new Date(after.rows[0].created_at).toISOString()).toBe(new Date(before.rows[0].created_at).toISOString());

    const count = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM oauth_grants WHERE client_id = $1`, [clientId],
    );
    expect(count.rows[0].n).toBe(1);
  });

  it("backfills and constrains the refresh token table as well", async () => {
    const db = await getDb();
    await expect(
      db.query(
        `INSERT INTO oauth_refresh_tokens (token_hash, client_id, user_id, scopes, expires_at)
         VALUES ('mig056_should_fail_refresh', $1, $2, '[]'::jsonb, now() + interval '1 day')`,
        [clientId, userId],
      ),
    ).rejects.toThrow(/null value|not-null/i);
  });
});
