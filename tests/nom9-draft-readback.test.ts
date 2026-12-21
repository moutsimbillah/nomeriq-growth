import { afterAll, beforeAll, expect, it } from "vitest";
import { getDb, closeDb } from "@/lib/db/client";
import { saveProspect } from "@/lib/services/prospects";
import { runAgentAction } from "@/lib/agent/service";
import { ensureWorkspaceDefaults } from "@/lib/services/settings";

const key = { id: crypto.randomUUID(), name: "Nom9 readback fixture", assistant: "hermes" as const,
  scopes: ["research:read", "drafts:write"] };
const ids: string[] = [];
let prospectId = "";
beforeAll(async () => {
  await ensureWorkspaceDefaults();
  const n = crypto.randomUUID();
  const saved = await saveProspect({ businessName: "Readback " + n, websiteUrl: "https://" + n + ".example.test",
    categories: ["forex"], qualificationStatus: "candidate", actorType: "api", actorKeyId: key.id });
  prospectId = saved.prospect.id; ids.push(prospectId);
  const db = await getDb();
  await db.query(`INSERT INTO drafts (id,prospect_id,kind,sequence,status,subject,body,created_by_type,source_client,recipient_email)
    VALUES ($1,$2,'first_contact',0,'draft','Fixture subject','Fixture body','api',$3,'fixture@example.test')`,
    [crypto.randomUUID(), prospectId, key.name]);
});
afterAll(async () => {
  const db = await getDb();
  await db.query("DELETE FROM drafts WHERE prospect_id=ANY($1::uuid[])", [ids]);
  for (const table of ["prospect_sources", "prospect_emails", "prospect_aliases"])
    await db.query(`DELETE FROM ${table} WHERE prospect_id=ANY($1::uuid[])`, [ids]);
  await db.query("DELETE FROM prospects WHERE id=ANY($1::uuid[])", [ids]);
  await closeDb();
});
it("returns only the creating research key's unedited first-contact draft", async () => {
  const read = (identity: typeof key) => runAgentAction(identity, "get_prospect", { prospectId });
  expect((await read(key)).data.preparedDraft).toMatchObject({ prospectId, status: "draft", body: "Fixture body" });
  expect(Object.keys((await read(key)).data.preparedDraft as object).sort())
    .toEqual(["body", "id", "prospectId", "status", "subject"]);
  expect((await read({ ...key, id: crypto.randomUUID() })).data.preparedDraft).toBeNull();
  expect((await read({ ...key, scopes: ["research:read"] })).data.preparedDraft).toBeNull();
  await expect(read({ ...key, scopes: ["drafts:write"] })).rejects.toMatchObject({ status: 403 });
  await (await getDb()).query("UPDATE drafts SET founder_edited=true WHERE prospect_id=$1", [prospectId]);
  expect((await read(key)).data.preparedDraft).toBeNull();
});
