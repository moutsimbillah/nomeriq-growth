import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Buffer } from "node:buffer";
import fs from "node:fs/promises";

const auth = vi.hoisted(() => ({ authenticate: vi.fn() }));
vi.mock("@/lib/agent/apiKeys", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/agent/apiKeys")>(),
  authenticateApiKey: auth.authenticate,
}));

import { POST as mcpPost } from "@/app/api/mcp/route";
import { closeDb, getDb } from "@/lib/db/client";
import { runAgentAction } from "@/lib/agent/service";
import { listProspectIdentities } from "@/lib/agent/prospect-identities";

const key = {
  id: "oauth:identity-export-test",
  name: "Identity export test",
  assistant: "custom" as const,
  scopes: ["research:read"],
};
const prefix = "71111111-1111-4111-8111-";
const firstId = `${prefix}000000000001`;
const rowCount = 520;

beforeAll(async () => {
  const db = await getDb();
  await db.query(
    `INSERT INTO prospects (
       id, business_name, name_key, domain_key, qualification_status, status,
       archived_at, categories, instagram_key, instagram_url, youtube_key,
       youtube_url, telegram_key, telegram_url, x_key, x_url, linkedin_url,
       other_socials, created_at, updated_at
     )
     SELECT ($1 || lpad(i::text, 12, '0'))::uuid,
       'Identity fixture ' || i, 'identity-fixture-' || i, NULL,
       CASE i % 3 WHEN 0 THEN 'verified' WHEN 1 THEN 'candidate' ELSE 'rejected' END,
       CASE i % 3 WHEN 0 THEN 'verified' WHEN 1 THEN 'new' ELSE 'lost' END,
       CASE WHEN i % 5 = 0 THEN '2020-01-02T00:00:00Z'::timestamptz ELSE NULL END,
       jsonb_build_array(CASE i % 2 WHEN 0 THEN 'forex' ELSE 'crypto' END),
       CASE WHEN i = 1 THEN 'fixture_handle' END,
       CASE WHEN i = 1 THEN 'https://instagram.com/fixture_handle' END,
       CASE WHEN i = 1 THEN 'UCfixture' END,
       CASE WHEN i = 1 THEN 'https://youtube.com/channel/UCfixture' END,
       CASE WHEN i = 1 THEN 'fixture_channel' END,
       CASE WHEN i = 1 THEN 'https://t.me/fixture_channel' END,
       CASE WHEN i = 1 THEN 'fixture_x' END,
       CASE WHEN i = 1 THEN 'https://x.com/fixture_x' END,
       CASE WHEN i = 1 THEN 'https://linkedin.com/company/fixture' END,
       CASE WHEN i = 1 THEN '[{"platform":"discord","url":"https://discord.gg/fixture","research_notes":"private fixture","secret":"fixture"}]'::jsonb ELSE '[]'::jsonb END,
       '2020-01-01T00:00:00Z'::timestamptz,
       '2020-01-01T00:00:00Z'::timestamptz
     FROM generate_series(1, $2::integer) AS i`,
    [prefix, rowCount],
  );
  await db.query(
    `INSERT INTO prospect_aliases (id, prospect_id, alias, alias_key)
     VALUES ($1::uuid, $2::uuid, 'Fixture Alternative', 'fixture-alternative')`,
    [crypto.randomUUID(), firstId],
  );
  await db.query(
    `INSERT INTO prospect_emails (id, prospect_id, email, normalized_email, source_url, source_type)
     VALUES ($1::uuid, $2::uuid, 'Contact@Identity-Fixture.example', 'contact@identity-fixture.example',
       'https://identity-fixture.example/contact', 'official_website')`,
    [crypto.randomUUID(), firstId],
  );
});

afterAll(async () => {
  const db = await getDb();
  const ids = (await db.query<{ id: string }>("SELECT id FROM prospects WHERE id::text LIKE $1", [`${prefix}%`])).rows.map((row) => row.id);
  for (const table of ["prospect_emails", "prospect_aliases"]) {
    await db.query(`DELETE FROM ${table} WHERE prospect_id = ANY($1::uuid[])`, [ids]);
  }
  await db.query("DELETE FROM prospects WHERE id = ANY($1::uuid[])", [ids]);
  await closeDb();
  const dir = process.env.PGLITE_DIR;
  if (dir && dir.startsWith(".data/test-vitest-")) await fs.rm(dir, { recursive: true, force: true });
});

describe("list_prospect_identities", () => {
  it("exports more than 500 records once each and terminates with a null cursor", async () => {
    const ids: string[] = [];
    let cursor: string | undefined;
    let firstSnapshot = "";
    let total = 0;
    let pages = 0;
    do {
      const page = await listProspectIdentities({ limit: 137, ...(cursor ? { cursor } : {}) });
      pages += 1;
      total = page.total_count;
      firstSnapshot ||= page.snapshot_at;
      expect(page.snapshot_at).toBe(firstSnapshot);
      expect(page.returned_count).toBe(page.records.length);
      expect(page.records.length).toBeLessThanOrEqual(137);
      ids.push(...page.records.map((record) => record.id));
      cursor = page.next_cursor ?? undefined;
      expect(page.has_more).toBe(Boolean(cursor));
    } while (cursor);

    const exported = ids.filter((id) => id.startsWith(prefix));
    expect(pages).toBe(4);
    expect(total).toBeGreaterThanOrEqual(rowCount);
    expect(exported).toHaveLength(rowCount);
    expect(new Set(exported).size).toBe(rowCount);
  });

  it("replays identity migrations without duplicate triggers and uses non-escalating guard locks", async () => {
    const db = await getDb();
    await db.exec(await fs.readFile("src/db/migrations/047_prospect_identity_sync.sql", "utf8"));
    const correction = await fs.readFile("src/db/migrations/048_dedupe_duplicate_link_identity_events.sql", "utf8");
    await db.exec(correction);
    await db.exec(correction);
    const guardMigration = await fs.readFile("src/db/migrations/049_prospect_identity_guard_advisory_lock.sql", "utf8");
    await db.exec(guardMigration);
    await db.exec(guardMigration);
    const tables = await db.query<{ relname: string; relrowsecurity: boolean }>(
      "SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('identity_sync_clock','prospect_identity_changes')",
    );
    expect(tables.rows).toHaveLength(2);
    expect(tables.rows.every((row) => row.relrowsecurity)).toBe(true);
    const triggers = await db.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pg_trigger WHERE tgname LIKE 'growth_%_identity_change_log' AND NOT tgisinternal",
    );
    expect(triggers.rows[0].count).toBe("4");
    const guards = await db.query<{ proname: string; prosrc: string }>(`SELECT p.proname, p.prosrc
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.proname IN (
        'growth_guard_prospect_identity','growth_guard_prospect_email',
        'growth_guard_prospect_alias','growth_guard_prospect_audience'
      )`);
    expect(guards.rows.map((row) => row.proname).sort()).toEqual([
      "growth_guard_prospect_alias", "growth_guard_prospect_audience",
      "growth_guard_prospect_email", "growth_guard_prospect_identity",
    ]);
    expect(guards.rows.every((row) =>
      row.prosrc.includes("pg_catalog.pg_advisory_xact_lock(1970241711, 49049)") &&
      !row.prosrc.includes("LOCK TABLE prospects"),
    )).toBe(true);
  });

  it("deduplicates active duplicate-link events and ignores inactive edits", async () => {
    const db = await getDb();
    const idA = crypto.randomUUID();
    const idB = crypto.randomUUID();
    const idC = crypto.randomUUID();
    const idD = crypto.randomUUID();
    const linkId = crypto.randomUUID();
    const readSequence = async () => BigInt((await db.query<{ seq: string }>(
      "SELECT last_seq::text AS seq FROM identity_sync_clock WHERE singleton=true",
    )).rows[0].seq);

    try {
      await db.query(`INSERT INTO prospects (id,business_name,name_key,categories)
        VALUES ($1::uuid,'Duplicate A','duplicate-a','[]'::jsonb),
               ($2::uuid,'Duplicate B','duplicate-b','[]'::jsonb),
               ($3::uuid,'Duplicate C','duplicate-c','[]'::jsonb),
               ($4::uuid,'Duplicate D','duplicate-d','[]'::jsonb)`, [idA, idB, idC, idD]);
      let checkpoint = await readSequence();
      await db.query(`INSERT INTO prospect_duplicate_links (id,prospect_id,canonical_prospect_id,previous_state)
        VALUES ($1::uuid,$2::uuid,$3::uuid,'{}'::jsonb)`, [linkId, idA, idB]);
      expect((await readSequence()) - checkpoint).toBe(2n);

      checkpoint = await readSequence();
      await db.query("UPDATE prospect_duplicate_links SET restored_at=clock_timestamp() WHERE id=$1::uuid", [linkId]);
      expect((await readSequence()) - checkpoint).toBe(2n);

      checkpoint = await readSequence();
      await db.query("UPDATE prospect_duplicate_links SET prospect_id=$2::uuid, canonical_prospect_id=$3::uuid WHERE id=$1::uuid", [linkId, idC, idD]);
      expect((await readSequence()) - checkpoint).toBe(0n);

      checkpoint = await readSequence();
      await db.query("UPDATE prospect_duplicate_links SET restored_at=NULL WHERE id=$1::uuid", [linkId]);
      expect((await readSequence()) - checkpoint).toBe(2n);

      checkpoint = await readSequence();
      await db.query("UPDATE prospect_duplicate_links SET prospect_id=$2::uuid, canonical_prospect_id=$3::uuid WHERE id=$1::uuid", [linkId, idA, idD]);
      expect((await readSequence()) - checkpoint).toBe(3n);

      checkpoint = await readSequence();
      await db.query("UPDATE prospect_duplicate_links SET canonical_prospect_id=canonical_prospect_id WHERE id=$1::uuid", [linkId]);
      expect((await readSequence()) - checkpoint).toBe(0n);

      checkpoint = await readSequence();
      await db.query("DELETE FROM prospect_duplicate_links WHERE id=$1::uuid", [linkId]);
      expect((await readSequence()) - checkpoint).toBe(2n);
    } finally {
      await db.query("DELETE FROM prospect_duplicate_links WHERE id=$1::uuid", [linkId]);
      await db.query("DELETE FROM prospects WHERE id=ANY($1::uuid[])", [[idA, idB, idC, idD]]);
    }
  });

  it("keeps full cursors readable and accepts existing v1 cursors", async () => {
    const first = await listProspectIdentities({ limit: 2 });
    expect(first.next_cursor).toMatch(/^p2\.[0-9a-f-]{36}\.[0-9a-z]+\.[0-9a-z]+$/i);
    expect(first.sync_checkpoint).toMatch(/^\d+$/);
    const legacy = Buffer.from(JSON.stringify({
      version: 1,
      afterId: first.records[0].id,
      exportStartedAt: first.snapshot_at,
      totalCount: first.total_count,
    })).toString("base64url");
    const resumed = await listProspectIdentities({ limit: 2, cursor: legacy });
    expect(resumed.records[0].id).not.toBe(first.records[0].id);
    expect(resumed.total_count).toBe(first.total_count);
    await expect(listProspectIdentities({ limit: 2, cursor: "p9.unsupported" }))
      .rejects.toMatchObject({ code: "unsupported_cursor_version" });
  });

  it("captures complete mutations and replays bounded incremental pages", async () => {
    const db = await getDb();
    const id = "f0000000-0000-4000-8000-000000000001";
    const duplicateId = "f0000000-0000-4000-8000-000000000004";
    await db.query("DELETE FROM prospect_duplicate_links WHERE prospect_id=$1::uuid OR canonical_prospect_id=$1::uuid", [id]);
    await db.query("DELETE FROM prospects WHERE id=$1::uuid OR id=$2::uuid", [id, duplicateId]);
    await db.query(`INSERT INTO prospects (id,business_name,name_key,categories)
      VALUES ($1::uuid,'Sync fixture','sync-fixture','[]'::jsonb),
             ($2::uuid,'Sync duplicate','sync-duplicate','[]'::jsonb)`, [id, duplicateId]);
    const baseline = await listProspectIdentities({ limit: 1 });
    const checkpoint = baseline.sync_checkpoint!;
    await db.transaction(async (tx) => {
      await tx.query("UPDATE prospects SET business_name='Sync fixture updated', name_key='sync-fixture-updated', updated_at=clock_timestamp() WHERE id=$1::uuid", [id]);
      await tx.query(`INSERT INTO prospect_aliases(id,prospect_id,alias,alias_key)
        VALUES ('f0000000-0000-4000-8000-000000000002',$1::uuid,'New alias','new-alias')`, [id]);
      await tx.query(`INSERT INTO prospect_emails(id,prospect_id,email,normalized_email,source_url)
        VALUES ('f0000000-0000-4000-8000-000000000003',$1::uuid,'contact@sync-fixture.example','contact@sync-fixture.example','https://sync-fixture.example')`, [id]);
      await tx.query("UPDATE prospects SET archived_at=clock_timestamp(), updated_at=clock_timestamp() WHERE id=$1::uuid", [id]);
      await tx.query(`INSERT INTO prospect_duplicate_links(id,prospect_id,canonical_prospect_id,previous_state)
        VALUES ('f0000000-0000-4000-8000-000000000005',$1::uuid,$2::uuid,'{}'::jsonb)`, [duplicateId, id]);
    });
    const first = await listProspectIdentities({ checkpoint, limit: 2 });
    const replay = await listProspectIdentities({ checkpoint, limit: 2 });
    expect(replay.changes).toEqual(first.changes);
    expect(first.has_more).toBe(true);
    let page = first;
    const got = [...page.changes];
    while (page.next_cursor) {
      const cursor = page.next_cursor;
      page = await listProspectIdentities({ checkpoint, limit: 2, cursor });
      got.push(...page.changes);
    }
    expect(got.some((entry) => entry.id === id && entry.operation === "upsert" && entry.record?.business_name === "Sync fixture updated")).toBe(true);
    const record = got.find((entry) => entry.id === id && entry.record)?.record;
    expect(record?.aliases).toContainEqual({ alias: "New alias", identity: "new-alias" });
    expect(record?.emails).toContainEqual({ email: "contact@sync-fixture.example", identity: "contact@sync-fixture.example", domain: "sync-fixture.example" });
    expect(record?.archived_at).not.toBeNull();
    expect(record?.linked_duplicate_ids).toContain(duplicateId);
    const duplicateRecord = got.find((entry) => entry.id === duplicateId && entry.record)?.record;
    expect(duplicateRecord?.duplicate_of).toEqual({ id, business_name: "Sync fixture updated" });
    await db.query("DELETE FROM prospect_duplicate_links WHERE prospect_id=$1::uuid", [duplicateId]);
    await db.query("DELETE FROM prospects WHERE id=$1::uuid OR id=$2::uuid", [id, duplicateId]);
    const deleted = await listProspectIdentities({ checkpoint: page.checkpoint!, limit: 10 });
    expect(deleted.changes).toContainEqual(expect.objectContaining({ id, operation: "delete", record: null }));
    await db.query("DELETE FROM prospects WHERE id::text LIKE 'f0000000-0000-4000-8000-%'");
  });

  it("supports a full cache refresh after records change", async () => {
    const db = await getDb();
    const first = await listProspectIdentities({ limit: 100 });
    const changedId = `${prefix}${String(rowCount).padStart(12, "0")}`;
    const createdId = `${prefix}999999999999`;
    await db.query("UPDATE prospects SET updated_at = clock_timestamp() WHERE id = $1::uuid", [changedId]);
    await db.query(
      `INSERT INTO prospects (id, business_name, name_key, qualification_status, status, categories, created_at, updated_at)
       VALUES ($1::uuid, 'Concurrent identity fixture', 'concurrent-identity-fixture', 'candidate', 'new',
         '["forex"]'::jsonb, clock_timestamp(), clock_timestamp())`,
      [createdId],
    );

    expect(first.snapshot_at).toMatch(/^\d{4}-\d\d-\d\dT/);
    const refreshedIds: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listProspectIdentities({ limit: 500, ...(cursor ? { cursor } : {}) });
      refreshedIds.push(...page.records.map((record) => record.id));
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    expect(refreshedIds).toContain(changedId);
    expect(refreshedIds).toContain(createdId);
  });

  it("includes qualification and archive states and returns identity-only fields", async () => {
    const result = await listProspectIdentities({ limit: 500 });
    const records = result.records.filter((record) => record.id.startsWith(prefix));
    expect(new Set(records.map((record) => record.qualification_status))).toEqual(new Set(["verified", "candidate", "rejected"]));
    expect(records.some((record) => record.archived_at !== null)).toBe(true);
    expect(records.some((record) => record.record_status === "lost")).toBe(true);
    const fixture = records.find((record) => record.id === firstId)!;
    expect(fixture).toMatchObject({
      business_name: "Identity fixture 1",
      business_name_identity: "identity-fixture-1",
      aliases: [{ alias: "Fixture Alternative", identity: "fixture-alternative" }],
      website_url: null,
      website_domain: null,
      emails: [{ email: "Contact@Identity-Fixture.example", identity: "contact@identity-fixture.example", domain: "identity-fixture.example" }],
      email_domains: ["identity-fixture.example"],
      instagram: { identity: "fixture_handle", url: "https://instagram.com/fixture_handle" },
      youtube: { identity: "UCfixture", url: "https://youtube.com/channel/UCfixture" },
      telegram: { identity: "fixture_channel", url: "https://t.me/fixture_channel" },
      x: { identity: "fixture_x", url: "https://x.com/fixture_x" },
      other_socials: [
        { platform: "linkedin", url: "https://linkedin.com/company/fixture" },
        { platform: "discord", url: "https://discord.gg/fixture" },
      ],
      categories: ["crypto"],
      created_at: "2020-01-01T00:00:00.000Z",
      updated_at: "2020-01-01T00:00:00.000Z",
    });
    expect(Object.keys(fixture).sort()).toEqual([
      "aliases", "archived_at", "business_name", "business_name_identity", "categories", "created_at", "duplicate_of", "email_domains", "emails",
      "id", "instagram", "linked_duplicate_ids", "other_socials", "qualification_status", "record_status", "telegram", "updated_at",
      "website_domain", "website_url", "x", "youtube",
    ].sort());
    expect(JSON.stringify(fixture)).not.toMatch(/conversation|draft|credential|founder_notes|research_notes|evidence/i);
    expect(fixture.other_socials).toEqual([
      { platform: "linkedin", url: "https://linkedin.com/company/fixture" },
      { platform: "discord", url: "https://discord.gg/fixture" },
    ]);
  });

  it("performs no prospect writes and rejects unsupported incremental sync", async () => {
    const db = await getDb();
    const before = await db.query<{ n: string }>("SELECT count(*)::text AS n FROM prospects WHERE id::text LIKE $1", [`${prefix}%`]);
    await db.query("UPDATE prospects SET updated_at = clock_timestamp() WHERE id = $1::uuid", [firstId]);
    const stateBefore = await db.query<{ business_name: string; updated_at: string }>(
      "SELECT business_name, updated_at::text FROM prospects WHERE id = $1::uuid", [firstId],
    );
    await expect(listProspectIdentities({ updated_since: "2025-01-01T00:00:00.000Z" }))
      .rejects.toMatchObject({ code: "invalid_arguments" });
    const after = await db.query<{ n: string }>("SELECT count(*)::text AS n FROM prospects WHERE id::text LIKE $1", [`${prefix}%`]);
    const stateAfter = await db.query<{ business_name: string; updated_at: string }>(
      "SELECT business_name, updated_at::text FROM prospects WHERE id = $1::uuid", [firstId],
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
    expect(stateAfter.rows).toEqual(stateBefore.rows);
  });

  it("enforces research:read and validates bounds and cursors", async () => {
    await expect(runAgentAction({ ...key, scopes: [] }, "list_prospect_identities", {})).rejects.toMatchObject({ status: 403 });
    await expect(listProspectIdentities({ limit: 501 })).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(listProspectIdentities({ updated_since: "yesterday" })).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(listProspectIdentities({ cursor: "not-a-cursor" })).rejects.toMatchObject({ code: "invalid_cursor" });
    await expect(listProspectIdentities({ checkpoint: "9".repeat(20) })).rejects.toMatchObject({ code: "invalid_checkpoint" });
    const future = await listProspectIdentities({ limit: 1 });
    await expect(listProspectIdentities({ checkpoint: (BigInt(future.sync_checkpoint!) + 1n).toString() }))
      .rejects.toMatchObject({ code: "invalid_checkpoint" });
    const incremental = await listProspectIdentities({ checkpoint: "0", limit: 1 });
    if (incremental.next_cursor) {
      await expect(listProspectIdentities({ checkpoint: "1", cursor: incremental.next_cursor, limit: 1 }))
        .rejects.toMatchObject({ code: "invalid_checkpoint" });
    }
  });

  it("is discoverable through the authenticated MCP tools/list endpoint", async () => {
    auth.authenticate.mockResolvedValue(key);
    const response = await mcpPost(new Request("https://growth.example/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }));
    expect(response.status).toBe(200);
    const body = await response.json();
    const tool = body.result.tools.find((item: { name: string }) => item.name === "list_prospect_identities");
    expect(tool.inputSchema.properties.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 500, default: 100 });
    expect(tool.inputSchema.properties).toHaveProperty("cursor");
    expect(tool.inputSchema.properties).toHaveProperty("checkpoint");
    expect(tool.description).toContain("research:read");
    expect(tool.inputSchema.properties).not.toHaveProperty("updated_since");
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });
});
