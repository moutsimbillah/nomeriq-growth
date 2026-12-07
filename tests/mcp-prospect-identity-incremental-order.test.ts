import { afterEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const { getDb } = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock("@/lib/db/client", () => ({ getDb }));

import { listProspectIdentities } from "@/lib/agent/prospect-identities";

afterEach(() => getDb.mockReset());

describe("incremental identity change ordering", () => {
  it("pages change sequences in numeric order across text digit boundaries", async () => {
    const db = new PGlite();
    await db.exec(`
      CREATE TABLE identity_sync_clock (singleton boolean PRIMARY KEY, last_seq bigint NOT NULL);
      INSERT INTO identity_sync_clock VALUES (true, 12);
      CREATE TABLE prospect_identity_changes (
        change_seq bigint PRIMARY KEY,
        prospect_id uuid NOT NULL,
        operation text NOT NULL
      );
      INSERT INTO prospect_identity_changes (change_seq, prospect_id, operation)
      SELECT g,
        ('f0000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
        'delete'
      FROM generate_series(1, 12) AS g;
    `);
    getDb.mockResolvedValue(db as never);

    try {
      let page = await listProspectIdentities({ checkpoint: "0", limit: 5 });
      const observed = [...page.changes.map((change) => change.change_seq)];
      while (page.next_cursor) {
        page = await listProspectIdentities({ checkpoint: "0", cursor: page.next_cursor, limit: 5 });
        observed.push(...page.changes.map((change) => change.change_seq));
      }

      expect(observed).toEqual(Array.from({ length: 12 }, (_, index) => String(index + 1)));
      expect(page.checkpoint).toBe("12");
    } finally {
      await db.close();
    }
  });
});
