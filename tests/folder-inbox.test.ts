import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { closeDb, getDb } from "@/lib/db/client";
import { ensureWorkspaceDefaults } from "@/lib/services/settings";
import { defaultFolder, getFolderInbox, isInboxFolder } from "@/lib/services/inbox";
import { addQualifiedOutreachAssessment } from "./helpers/qualified-outreach-fixture";
import { FOLDERS } from "@/lib/services/folders";
import { FOUNDER_STAGES, isFounderStage, setLeadStage } from "@/lib/services/stage";
import fs from "node:fs";
import path from "node:path";

/**
 * Email item 2 — the folder inbox service over real rows: every verified lead lands in exactly one
 * folder, counts are over all matching leads (not the loaded window), unverified candidates never
 * appear, archived leads only in Archived, and the list is newest activity first.
 */

const ids: string[] = [];
const hours = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();

async function lead(spec: {
  key: string; status: string; verified?: boolean; agent?: string | null; archived?: boolean;
  out?: number; inbound?: number; draft?: boolean; suppression?: string; doNotContact?: boolean;
}) {
  const db = await getDb();
  const id = crypto.randomUUID();
  ids.push(id);
  // Mail on the lead's own business domain: different leads may not share a business email domain.
  const email = `${spec.key}@${spec.key}.inbox.example.test`;
  await db.query(
    `INSERT INTO prospects (id, business_name, name_key, domain_key, status, qualification_status, created_by_type, source_agent, archived_at, do_not_contact)
     VALUES ($1, $2, $3, $4, $5, $6, 'founder', $7, $8, $9)`,
    [id, `Inbox ${spec.key}`, `inbox-${spec.key}`, `${spec.key}.inbox.example.test`, spec.status,
      spec.verified === false ? "candidate" : "verified", spec.agent ?? null, spec.archived ? hours(1) : null, spec.doNotContact === true],
  );
  await db.query(
    `INSERT INTO prospect_emails (id, prospect_id, email, normalized_email, source_url, source_type, is_primary)
     VALUES (gen_random_uuid(), $1, $2, $2, $3, 'official_website', true)`,
    [id, email, `https://${spec.key}.inbox.example.test`],
  );
  if (spec.verified !== false) await addQualifiedOutreachAssessment(db, id,
    `https://${spec.key}.inbox.example.test/signals`, `https://${spec.key}.inbox.example.test`);
  if (spec.suppression) {
    await db.query(`INSERT INTO suppressions (id, normalized_email, email, reason, prospect_id) VALUES (gen_random_uuid(), $1, $1, $2, $3)`, [email, spec.suppression, id]);
  }
  if (spec.draft) {
    await db.query(
      `INSERT INTO drafts (id, prospect_id, kind, sequence, status, subject, body, recipient_email, ai_generated, created_by_type, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'first_contact', 0, 'draft', 'S', 'B', $2, false, 'founder', now(), now())`,
      [id, email],
    );
  }
  if (spec.out || spec.inbound) {
    const conversation = crypto.randomUUID();
    await db.query(
      `INSERT INTO conversations (id, prospect_id, subject, last_message_at, last_inbound_at, last_outbound_at, unread_count)
       VALUES ($1, $2, 'S', $3, $4, $5, 0)`,
      [conversation, id, hours(Math.min(spec.out ?? 1e6, spec.inbound ?? 1e6)), spec.inbound ? hours(spec.inbound) : null, spec.out ? hours(spec.out) : null],
    );
    if (spec.inbound) {
      await db.query(
        `INSERT INTO messages (id, conversation_id, prospect_id, direction, source, from_email, subject, body_text, snippet, received_at)
         VALUES (gen_random_uuid(), $1, $2, 'inbound', 'seed', $3, 'Re: S', 'Their words', 'Their words', $4)`,
        [conversation, id, email, hours(spec.inbound)],
      );
    }
  }
  return id;
}

let needsOld = "";
let needsNew = "";
let stageLead = "";
let founderId = "";

beforeAll(async () => {
  await ensureWorkspaceDefaults();
  needsOld = await lead({ key: "needs-old", status: "replied", out: 50, inbound: 30, agent: "claude" });
  needsNew = await lead({ key: "needs-new", status: "replied", out: 10, inbound: 2, agent: "chatgpt" });
  await lead({ key: "approve", status: "draft_prepared", draft: true });
  await lead({ key: "waiting", status: "contacted", out: 20 });
  await lead({ key: "meeting", status: "demo", out: 5, inbound: 8 });
  await lead({ key: "won", status: "won", out: 100, inbound: 90 });
  await lead({ key: "optout", status: "contacted", out: 40, inbound: 30, suppression: "unsubscribe" });
  await lead({ key: "bounce", status: "contacted", out: 40, suppression: "bounce" });
  await lead({ key: "new", status: "new" });
  await lead({ key: "archived", status: "contacted", out: 40, archived: true });
  await lead({ key: "candidate", status: "new", verified: false });
  // The founder's own holds: do-not-contact alone, and the manual suppression marking it records.
  await lead({ key: "hold", status: "contacted", out: 40, doNotContact: true });
  await lead({ key: "hold-manual", status: "replied", out: 40, inbound: 3, doNotContact: true, suppression: "manual" });
  // An actual opt-out that also set do-not-contact stays in Opted out.
  await lead({ key: "optout-dnc", status: "lost", out: 60, inbound: 50, doNotContact: true, suppression: "unsubscribe" });
  stageLead = await lead({ key: "stage", status: "replied", out: 9, inbound: 7 });
  const db = await getDb();
  founderId = (await db.query<{ id: string }>(`SELECT id FROM users WHERE role = 'founder' LIMIT 1`)).rows[0]?.id ?? "";
});

afterAll(async () => {
  const db = await getDb();
  await db.query(`DELETE FROM audit_log WHERE entity_type = 'prospect' AND entity_id::text = ANY($1::text[])`, [ids]);
  await db.query(`DELETE FROM messages WHERE prospect_id = ANY($1::uuid[])`, [ids]);
  await db.query(`DELETE FROM conversations WHERE prospect_id = ANY($1::uuid[])`, [ids]);
  await db.query(`DELETE FROM drafts WHERE prospect_id = ANY($1::uuid[])`, [ids]);
  await db.query(`DELETE FROM suppressions WHERE prospect_id = ANY($1::uuid[])`, [ids]);
  await db.query(`DELETE FROM prospect_assessments WHERE prospect_id = ANY($1::uuid[])`, [ids]);
  await db.query(`DELETE FROM prospect_emails WHERE prospect_id = ANY($1::uuid[])`, [ids]);
  await db.query(`DELETE FROM prospects WHERE id = ANY($1::uuid[])`, [ids]);
  await closeDb();
});

describe("the folder inbox", () => {
  it("puts every verified lead in exactly one folder, archived apart, candidates nowhere", async () => {
    const inbox = await getFolderInbox({ query: "inbox.example.test", folder: "needs_reply" });
    expect(inbox.counts).toMatchObject({
      needs_reply: 3, to_approve: 1, waiting: 1, meeting: 1, won: 1, opted_out: 2, failed: 1, new_leads: 1, archived: 1,
      on_hold: 2,
    });
    const placed = Object.values(inbox.counts).reduce((n, v) => n + v, 0);
    expect(placed).toBe(14); // 15 seeded, the unverified candidate is not in the email folders
    expect(Object.keys(inbox.counts).sort()).toEqual([...FOLDERS.map((f) => f.key), "archived"].sort());
  });

  it("lists the selected folder newest activity first, with the latest message line", async () => {
    const inbox = await getFolderInbox({ query: "inbox.example.test", folder: "needs_reply" });
    expect(inbox.rows.map((row) => row.prospectId)).toEqual([needsNew, stageLead, needsOld]);
    expect(inbox.rows[0]!.snippet).toBe("Their words");
    expect(inbox.rows[0]!.snippetDirection).toBe("inbound");
  });

  it("counts every match, not the loaded window", async () => {
    const inbox = await getFolderInbox({ query: "inbox.example.test", folder: "needs_reply", limit: 1 });
    expect(inbox.rows).toHaveLength(1);
    expect(inbox.total).toBe(3);
    expect(inbox.hasMore).toBe(true);
    expect(inbox.counts.needs_reply).toBe(3);
  });

  it("filters by agent and keeps the counts consistent with the filter", async () => {
    const inbox = await getFolderInbox({ query: "inbox.example.test", folder: "needs_reply", agent: "claude" });
    expect(inbox.rows.map((row) => row.prospectId)).toEqual([needsOld]);
    expect(inbox.counts.needs_reply).toBe(1);
  });

  it("opens on the first active folder with work in it, and rejects unknown folder names", () => {
    const empty = Object.fromEntries([...FOLDERS.map((f) => f.key), "archived"].map((k) => [k, 0])) as never;
    expect(defaultFolder({ ...(empty as object), waiting: 3 } as never)).toBe("waiting");
    expect(defaultFolder(empty)).toBe("needs_reply");
    expect(isInboxFolder("needs_reply")).toBe(true);
    expect(isInboxFolder("drop table")).toBe(false);
  });

  it("returns the open lead even after it leaves the selected folder", async () => {
    const inbox = await getFolderInbox({ query: "inbox.example.test", folder: "waiting", focus: needsOld });
    expect(inbox.rows.some((row) => row.prospectId === needsOld)).toBe(false);
    expect(inbox.focused?.prospectId).toBe(needsOld);
    expect(inbox.focused?.folder).toBe("needs_reply");
    expect(inbox.focused?.snippet).toBe("Their words");
  });

  it("puts the To approve draft id on the row, for bulk approval", async () => {
    const inbox = await getFolderInbox({ query: "inbox.example.test", folder: "to_approve" });
    expect(inbox.rows).toHaveLength(1);
    expect(inbox.rows[0]!.draftWaiting).toMatchObject({ kind: "first_contact", status: "draft" });
    expect(inbox.rows[0]!.draftWaiting!.id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("the stage buttons", () => {
  it("moves a lead to a founder stage, audits it, and the lead changes folder", async () => {
    expect(FOUNDER_STAGES).toEqual(["interested", "demo", "proposal", "won", "lost"]);
    expect(isFounderStage("contacted")).toBe(false);
    const result = await setLeadStage(stageLead, "demo", founderId);
    expect(result).toEqual({ from: "replied", to: "demo", changed: true });
    const inbox = await getFolderInbox({ query: "inbox.example.test", focus: stageLead });
    expect(inbox.focused?.folder).toBe("meeting");
    const db = await getDb();
    const audit = await db.query<{ action: string; metadata: unknown }>(
      `SELECT action, metadata FROM audit_log WHERE entity_type = 'prospect' AND entity_id::text = $1`,
      [stageLead],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.action).toBe("lead.stage_changed");
    const metadata = typeof audit.rows[0]!.metadata === "string" ? JSON.parse(audit.rows[0]!.metadata) : audit.rows[0]!.metadata;
    expect(metadata).toMatchObject({ from: "replied", to: "demo" });
  });

  it("is a no-op for the current stage and refuses automatic stages", async () => {
    expect(await setLeadStage(stageLead, "demo", founderId)).toMatchObject({ changed: false });
    await expect(setLeadStage(stageLead, "contacted" as never, founderId)).rejects.toThrow(/by hand/);
    await expect(setLeadStage(crypto.randomUUID(), "won", founderId)).rejects.toThrow(/not found/i);
  });
});

describe("contact history overrides qualification", () => {
  it("includes candidates and rejected leads with inbound/outbound conversations, plus orphan messages", async () => {
    const sent = await lead({ key: "repair-sent", status: "new", verified: false, out: 12 });
    const replied = await lead({ key: "repair-replied", status: "new", verified: false, inbound: 3 });
    const rejected = await lead({ key: "repair-rejected", status: "lost", verified: false, out: 20, doNotContact: true });
    const orphan = await lead({ key: "repair-orphan", status: "new", verified: false });
    const never = await lead({ key: "repair-never", status: "new", verified: false });
    const db = await getDb();
    await db.query(`UPDATE prospects SET qualification_status = 'rejected' WHERE id = $1`, [rejected]);
    await db.query(`INSERT INTO messages (id, prospect_id, direction, source, from_email, subject, body_text, received_at)
      VALUES (gen_random_uuid(), $1, 'inbound', 'seed', 'orphan@example.test', 'Hello', 'Hello', now())`, [orphan]);
    const expected = new Map([[sent, "waiting"], [replied, "needs_reply"], [rejected, "closed_lost"], [orphan, "needs_reply"]]);
    for (const [id, folder] of expected) {
      const inbox = await getFolderInbox({ query: "repair-", focus: id });
      expect(inbox.focused?.folder).toBe(folder);
      expect(Object.values(inbox.counts).reduce((sum, value) => sum + value, 0)).toBe(expected.size);
    }
    expect((await getFolderInbox({ query: "repair-", focus: never })).focused).toBeNull();
  });
});

describe("the main Email screen", () => {
  const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), "utf8");

  it("is the folder inbox at /email, with the old tabs behind ?tab= and the design URL redirected", () => {
    const page = read("src/app/(app)/email/page.tsx");
    expect(page).toContain("if (params.tab) return <EmailToolsPage");
    expect(page).toContain("<FolderInbox params={params} />");
    expect(read("src/app/(app)/email/folders/page.tsx")).toContain("redirect(`/email");
    const inbox = read("src/app/(app)/email/folder-inbox.tsx");
    for (const tool of ["/email?tab=sent", "/email?tab=campaigns", "/email?tab=followups"]) {
      expect(inbox, tool).toContain(tool);
    }
    expect(inbox).toContain("data-email-tools");
    expect(inbox).toContain("data-qualification-pills");
  });

  it("shows the thread newest first, leaves suggestion manual, and offers bulk approval", () => {
    const inbox = read("src/app/(app)/email/folder-inbox.tsx");
    expect(inbox).not.toContain(".reverse()");
    expect(inbox).toContain("latest={index === 0 && inbound}");
    expect(inbox).not.toContain("autoSuggest");
    expect(inbox).toContain("<ApproveSelectionList");
    const client = read("src/components/folder-inbox-client.tsx");
    expect(client).toContain('"/api/drafts/approve-bulk"');
    expect(client).toContain("Select all");
    expect(client).toContain("Approve selected");
    expect(client).toContain("/stage`");
    expect(client).not.toMatch(/sendDraft|campaigns\/start/);
  });

  it("applies Sender and Agent on change and has no Apply button", () => {
    const client = read("src/components/folder-inbox-client.tsx");
    expect(client).toContain("onChange={(event) => go({ sender:");
    expect(client).toContain("onChange={(event) => go({ agent:");
    expect(client).not.toMatch(/>\s*Apply\s*</);
    expect(read("src/app/(app)/email/folder-inbox.tsx")).not.toMatch(/>\s*Apply\s*</);
  });
});
