import fs from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "@/lib/db/client";
import { hashPassword } from "@/lib/auth/password";
import { createEmailAccount } from "@/lib/email/accounts";
import { ensureWorkspaceDefaults, updateWorkspaceSettings } from "@/lib/services/settings";
import { saveProspect } from "@/lib/services/prospects";
import { approveDraft, generateDraftForProspect } from "@/lib/services/drafts";
import { createCampaign, listCampaigns } from "@/lib/services/campaigns";
import { getCampaignExecutionData } from "@/lib/services/campaign-execution";
import { finishCampaignExecutionRun, recordCampaignExecutionEvent, startCampaignExecutionRun } from "@/lib/services/campaign-execution-telemetry";
import type { Category } from "@/lib/types";
import { assessmentFor } from "./helpers/lead-assessment";

const fixture = {
  userId: "",
  accountId: "",
  campaignId: "",
  prospects: [] as string[],
  drafts: [] as string[],
};

function prospectInput(name: string, domain: string) {
  return {
    businessName: name,
    websiteUrl: `https://${domain}`,
    categories: ["forex"] as Category[],
    signalDescription: `${name} sells paid trading signal subscriptions to retail traders.`,
    email: `hello@${domain}`,
    emailSourceType: "official_website" as const,
    emailSourceUrl: `https://${domain}/contact`,
    leadAssessment: assessmentFor(`https://${domain}`),
    evidenceSummary: "Synthetic service fixture with a published contact address.",
    sources: [{ url: `https://${domain}/pricing`, label: "Synthetic pricing page" }],
    actorType: "seed" as const,
    actorUserId: fixture.userId,
  };
}

async function createApprovedDraft(index: number) {
  const domain = `execution-${index}-${crypto.randomUUID().slice(0, 8)}.example.test`;
  const saved = await saveProspect(prospectInput(`Execution fixture ${index}`, domain));
  fixture.prospects.push(saved.prospect.id);
  const draft = await generateDraftForProspect({
    prospectId: saved.prospect.id,
    actorType: "seed",
    actorUserId: fixture.userId,
  });
  fixture.drafts.push(draft.id);
  await approveDraft(draft.id, fixture.userId);
  const db = await getDb();
  await db.query(`UPDATE prospects SET sending_profile_id = $2 WHERE id = $1`, [
    saved.prospect.id,
    fixture.accountId,
  ]);
  await db.query(`UPDATE drafts SET subject = $2, body = $3 WHERE id = $1`, [
    draft.id,
    `Draft subject ${index}`,
    `Draft body ${index}`,
  ]);
  return { draftId: draft.id, prospectId: saved.prospect.id, email: `hello@${domain}`, domain };
}

beforeAll(async () => {
  await ensureWorkspaceDefaults();
  const db = await getDb();
  const user = await db.query<{ id: string }>(
    `INSERT INTO users (id, email, normalized_email, name, password_hash, role)
     VALUES (gen_random_uuid(), $1, $1, 'Execution Fixture Founder', $2, 'founder') RETURNING id`,
    [`execution-${crypto.randomUUID()}@local.test`, hashPassword(crypto.randomUUID())],
  );
  fixture.userId = user.rows[0].id;
  await updateWorkspaceSettings(
    {
      legalBusinessName: "Nomeriq",
      postalAddress: "1 Test Street, Test City",
      senderSignature: "Synthetic Founder\nNomeriq",
      footerNote: "Synthetic test footer.",
    },
    fixture.userId,
  );
  const account = await createEmailAccount(
    {
      name: "Execution fixture sender",
      provider: "sandbox",
      emailAddress: `execution-sender-${crypto.randomUUID().slice(0, 8)}@example.test`,
      fromName: "Current profile sender",
      replyTo: "current-reply@example.test",
      dailySendLimit: 200,
      minIntervalSeconds: 5,
      isDefault: false,
    },
    fixture.userId,
  );
  fixture.accountId = account.id;

  const records = await Promise.all([1, 2, 3, 4, 5].map(createApprovedDraft));
  const campaign = await createCampaign({
    name: "Execution fixture campaign",
    draftIds: records.map((record) => record.draftId),
    accountId: fixture.accountId,
    userId: fixture.userId,
    authorize: true,
  });
  fixture.campaignId = campaign.id;
  const executionRunId = await startCampaignExecutionRun("founder_step");
  await recordCampaignExecutionEvent({
    runId: executionRunId,
    campaignId: fixture.campaignId,
    eventType: "waiting",
    stage: "pacing",
    action: "wait_for_next_window",
    reasonCode: "per_minute_cap",
    reason: "Waiting for the campaign's next send window.",
    nextAction: "Resume with the next queued item.",
    nextExpectedAt: new Date(Date.now() + 60_000).toISOString(),
  });
  await finishCampaignExecutionRun(executionRunId, "succeeded", { itemCount: records.length });

  const accepted = records[0];
  const uncertain = records[1];
  const queued = records[2];
  const bounced = records[3];
  const processing = records[4];
  await db.query(`UPDATE campaign_items SET status = 'sent', updated_at = now() WHERE campaign_id = $1 AND draft_id = $2`, [fixture.campaignId, accepted.draftId]);
  await db.query(`UPDATE campaign_items SET status = 'failed', updated_at = now() WHERE campaign_id = $1 AND draft_id = $2`, [fixture.campaignId, uncertain.draftId]);
  await db.query(`UPDATE campaign_items SET status = 'sent', updated_at = now() WHERE campaign_id = $1 AND draft_id = $2`, [fixture.campaignId, bounced.draftId]);
  await db.query(`UPDATE campaign_items SET status = 'sending', updated_at = now() WHERE campaign_id = $1 AND draft_id = $2`, [fixture.campaignId, processing.draftId]);

  for (const [record, status] of [
    [accepted, "accepted"],
    [uncertain, "uncertain"],
    [bounced, "accepted"],
    [processing, "sending"],
  ] as const) {
    await db.query(
      `INSERT INTO outbound_sends (
         id, draft_id, kind, recipient_email, subject, account_id, prospect_id, campaign_id,
         idempotency_key, status, started_at, completed_at, error
       ) VALUES (gen_random_uuid(), $1, 'draft', $2, $3, $4, $5, $6, $7, $8,
         now() - interval '1 minute', $9, NULL)`,
      [
        record.draftId,
        record.email,
        `Recorded ${status}`,
        fixture.accountId,
        record.prospectId,
        fixture.campaignId,
        `execution-fixture-${crypto.randomUUID()}`,
        status,
        status === "sending" ? null : new Date().toISOString(),
      ],
    );
  }

  for (const [record, deliveryStatus] of [[accepted, "accepted"], [bounced, "bounced"]] as const) {
    await db.query(
      `INSERT INTO messages (
         id, prospect_id, account_id, direction, source, message_id, from_email, from_name,
         to_emails, subject, body_text, sent_at, is_sandbox, delivery_status, draft_id, campaign_id
       ) VALUES (gen_random_uuid(), $1, $2, 'outbound', 'seed', $3, $4, 'Submitted sender',
         $5::jsonb, $6, $7, now() - interval '30 seconds', false, $8, $9, $10)`,
      [
        record.prospectId,
        fixture.accountId,
        `fixture-${crypto.randomUUID()}@message.test`,
        "submitted-from@example.test",
        JSON.stringify([record.email]),
        `Submitted subject ${record.domain} api_key=sk-12345678901234567890`,
        `Submitted body ${record.domain}\nToken: synthetic-secret-value`,
        deliveryStatus,
        record.draftId,
        fixture.campaignId,
      ],
    );
  }

  await db.query(
    `INSERT INTO campaign_send_attempts (
       id, campaign_id, item_id, draft_id, attempt_number, status, sender_email,
       sender_name, recipient_email, error_code, error_summary, retry_reason
     ) SELECT gen_random_uuid(), $1, ci.id, ci.draft_id, 1, 'uncertain',
       'attempt-sender@example.test', 'Attempt sender', 'attempt-recipient@example.test',
       'smtp_timeout', 'Token: private diagnostic', 'retry after transient timeout'
       FROM campaign_items ci WHERE ci.campaign_id = $1 AND ci.draft_id = $2`,
    [fixture.campaignId, uncertain.draftId],
  );

  await db.query(
    `INSERT INTO campaign_run_journal (id, campaign_id, level, reason)
     VALUES (gen_random_uuid(), $1, 'item_skipped', 'Synthetic fixture journal entry')`,
    [fixture.campaignId],
  );
});

afterAll(async () => {
  const dir = process.env.PGLITE_DIR;
  try {
    const db = await getDb();
    if (fixture.campaignId) {
      await db.query(`DELETE FROM campaign_run_journal WHERE campaign_id = $1`, [fixture.campaignId]);
      await db.query(`DELETE FROM campaign_items WHERE campaign_id = $1`, [fixture.campaignId]);
      await db.query(`DELETE FROM campaigns WHERE id = $1`, [fixture.campaignId]);
      await db.query(`DELETE FROM audit_log WHERE entity_id = $1`, [fixture.campaignId]);
    }
    if (fixture.prospects.length) {
      await db.query(`DELETE FROM messages WHERE prospect_id = ANY($1::uuid[])`, [fixture.prospects]);
      await db.query(`DELETE FROM outbound_sends WHERE prospect_id = ANY($1::uuid[])`, [fixture.prospects]);
      await db.query(`DELETE FROM drafts WHERE prospect_id = ANY($1::uuid[])`, [fixture.prospects]);
      for (const table of [
        "prospect_assessment_overrides",
        "prospect_assessments",
        "prospect_audience_observations",
        "prospect_contact_route_observations",
        "prospect_aliases",
      ]) {
        await db.query(`DELETE FROM ${table} WHERE prospect_id = ANY($1::uuid[])`, [fixture.prospects]);
      }
      await db.query(`DELETE FROM prospect_emails WHERE prospect_id = ANY($1::uuid[])`, [fixture.prospects]);
      await db.query(`DELETE FROM prospect_sources WHERE prospect_id = ANY($1::uuid[])`, [fixture.prospects]);
      await db.query(`DELETE FROM prospects WHERE id = ANY($1::uuid[])`, [fixture.prospects]);
    }
    if (fixture.accountId) await db.query(`DELETE FROM email_accounts WHERE id = $1`, [fixture.accountId]);
    if (fixture.userId) await db.query(`DELETE FROM users WHERE id = $1`, [fixture.userId]);
  } finally {
    await closeDb();
    if (dir?.startsWith(".data/test-vitest-")) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("campaign execution data", () => {
  it("reconciles persisted outcomes and separates submitted snapshots from current sender settings", async () => {
    const data = await getCampaignExecutionData(fixture.campaignId);
    expect(data.summary).toEqual({
      total: 5,
      queued: 1,
      processing: 1,
      accepted: 1,
      sandbox: 0,
      uncertain: 1,
      bounced: 1,
      failed: 0,
      skipped: 0,
      unclassified: 0,
    });
    expect(data.currentItem).toMatchObject({
      businessName: "Execution fixture 5",
      outcome: "processing",
      attemptHistoryAvailable: false,
    });
    expect(data.items.rows[0]).toMatchObject({
      businessName: "Execution fixture 1",
      outcome: "accepted",
      senderEmail: "submitted-from@example.test",
      senderName: "Submitted sender",
      senderIdentitySource: "submitted_message",
      configuredReplyTo: "current-reply@example.test",
      subject: expect.stringContaining("Submitted subject"),
      body: expect.stringContaining("Submitted body"),
      contentIsSubmittedSnapshot: true,
    });
    expect(data.items.rows[0].subject).toContain("api_key=[redacted]");
    expect(data.items.rows[0].subject).not.toContain("sk-12345678901234567890");
    expect(data.items.rows[0].body).toContain("Token=[redacted]");
    expect(data.items.rows[0].body).not.toContain("synthetic-secret-value");
    expect(data.items.rows[1]).toMatchObject({
      businessName: "Execution fixture 2",
      outcome: "uncertain",
      senderIdentitySource: "current_profile",
      senderEmail: data.senderProfile.emailAddress,
      subject: "Draft subject 2",
      contentIsSubmittedSnapshot: false,
      attemptHistoryAvailable: true,
      attemptCount: 1,
      attempts: [{
        attemptNumber: 1,
        status: "uncertain",
        senderEmail: "attempt-sender@example.test",
        senderName: "Attempt sender",
        recipientEmail: "attempt-recipient@example.test",
        errorCode: "smtp_timeout",
        errorSummary: "Token=[redacted] diagnostic",
        retryReason: "retry after transient timeout",
      }],
    });
    expect(data.items.rows[1].attempts[0].errorSummary).not.toContain("private diagnostic");
    expect(data.activity.total).toBe(1);
    expect(data.senderCounts).toEqual([{ senderEmail: "attempt-sender@example.test", attempts: 1, accepted: 0, failed: 0, uncertain: 1 }]);
    expect(data.completionSummary).toMatchObject({ completedRuns: 1, succeeded: 1, partial: 0, failed: 0 });
    expect(data.latestCronRequest).toBeNull();
    expect(data.telemetry.state?.lastSuccessfulAt).toBeTruthy();
    expect(data.telemetry.latestRun).toMatchObject({ source: "founder_step", status: "succeeded" });
    expect(data.telemetry.runs).toMatchObject({ total: 1, rows: [{ id: expect.any(String) }] });
    expect(data.telemetry.events).toMatchObject({
      total: 1,
      rows: [{ stage: "pacing", reasonCode: "per_minute_cap", nextAction: "Resume with the next queued item." }],
    });
    expect(JSON.stringify(data.telemetry)).not.toContain("Draft body");
    expect(data.workerHealthAvailable).toBe(false);
  });

  it("measures a large synthetic campaign read while keeping pages bounded", async () => {
    const tag = crypto.randomUUID().replaceAll("-", "");
    const db = await getDb();
    await db.query(
      `WITH synthetic AS (
         SELECT gen_random_uuid() AS prospect_id, i AS ordinal,
                'CEC performance ' || i AS business_name,
                'cec-performance-${tag}-' || i AS name_key,
                'cec-performance-${tag}-' || i || '.example.test' AS domain_key
           FROM generate_series(1, 2000) AS series(i)
       ), prospects_created AS (
         INSERT INTO prospects (id, business_name, name_key, website_url, domain_key, created_by_type)
         SELECT prospect_id, business_name, name_key, 'https://' || domain_key, domain_key, 'seed'
           FROM synthetic RETURNING id, domain_key
       ), drafts_created AS (
         INSERT INTO drafts (id, prospect_id, status, subject, body, recipient_email, created_by_type)
         SELECT gen_random_uuid(), id, 'approved', 'Synthetic performance subject',
                'Synthetic performance body', 'recipient+' || domain_key || '@example.test', 'seed'
           FROM prospects_created RETURNING id, prospect_id
       )
       INSERT INTO campaign_items (id, campaign_id, prospect_id, draft_id, position, status)
       SELECT gen_random_uuid(), $1, prospect_id, id,
              ROW_NUMBER() OVER (ORDER BY id)::integer + 5, 'queued'
         FROM drafts_created`,
      [fixture.campaignId],
    );
    const insertedProspects = await db.query<{ id: string }>(
      `SELECT id FROM prospects WHERE domain_key LIKE $1`,
      [`cec-performance-${tag}-%`],
    );
    const prospectIds = insertedProspects.rows.map(({ id }) => id);
    fixture.prospects.push(...prospectIds);
    try {
      const startedAt = performance.now();
      const page = await getCampaignExecutionData(fixture.campaignId, { limit: 10_000, offset: 150 });
      const elapsedMs = performance.now() - startedAt;
      expect(page.items.limit).toBe(100);
      expect(page.items.offset).toBe(150);
      expect(page.items.total).toBe(2005);
      expect(page.items.rows).toHaveLength(100);
      expect(elapsedMs).toBeLessThan(10_000);

      const maximumOffset = await getCampaignExecutionData(fixture.campaignId, { limit: 10_000, offset: 50_000 });
      expect(maximumOffset.items.offset).toBe(5000);
      expect(maximumOffset.items.total).toBe(2005);
      expect(maximumOffset.items.rows).toHaveLength(0);
    } finally {
      await db.query(`DELETE FROM campaign_items WHERE campaign_id = $1 AND prospect_id = ANY($2::uuid[])`, [fixture.campaignId, prospectIds]);
      await db.query(`DELETE FROM drafts WHERE prospect_id = ANY($1::uuid[])`, [prospectIds]);
      await db.query(`DELETE FROM prospects WHERE id = ANY($1::uuid[])`, [prospectIds]);
      fixture.prospects = fixture.prospects.filter((id) => !prospectIds.includes(id));
    }
  });

  it("bounds and filters recipient and journal pages against the selected campaign", async () => {
    const uncertain = await getCampaignExecutionData(fixture.campaignId, {
      status: "uncertain",
      limit: 10,
      query: "Execution fixture 2",
      activityLevel: "item_skipped",
      activityLimit: 1,
    });
    expect(uncertain.items.total).toBe(1);
    expect(uncertain.items.rows).toHaveLength(1);
    expect(uncertain.items.rows[0].outcome).toBe("uncertain");
    expect(uncertain.activity.total).toBe(1);
    expect(uncertain.activity.rows[0].level).toBe("item_skipped");

    const page = await getCampaignExecutionData(fixture.campaignId, { limit: 2, offset: 2 });
    expect(page.items.total).toBe(5);
    expect(page.items.rows).toHaveLength(2);
    expect(page.items.rows[0].businessName).toBe("Execution fixture 3");

    const filtered = await getCampaignExecutionData(fixture.campaignId, {
      sender: "attempt-sender", prospect: "Execution fixture 2", type: "first_contact",
      reason: "transient timeout", sort: "businessName", direction: "desc",
      activityQuery: "Synthetic fixture", activityLimit: 1,
    });
    expect(filtered.items.total).toBe(1);
    expect(filtered.items.rows[0].businessName).toBe("Execution fixture 2");
    expect(filtered.activity.total).toBe(1);
  });
});
