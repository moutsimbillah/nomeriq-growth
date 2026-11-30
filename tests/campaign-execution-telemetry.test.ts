import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DbClient } from '@/lib/db/client';
import { withDbContext } from '@/lib/db/context';
import { finishCampaignExecutionRun, finishCampaignSendAttempt, getCampaignExecutionTelemetry, heartbeatCampaignExecutionRun, recordCampaignExecutionEvent, startCampaignExecutionRun, startCampaignSendAttempt } from '@/lib/services/campaign-execution-telemetry';

function client(db:PGlite):DbClient{return {query:async<T>(q:string,p:unknown[]=[])=>{const r=await db.query<T>(q,p);return {rows:r.rows as T[],rowCount:r.affectedRows??r.rows.length}},exec:async sql=>{await db.exec(sql)},transaction:async fn=>db.transaction(tx=>fn(client(tx as unknown as PGlite))),close:async()=>{await db.close();}};}
describe("campaign execution telemetry", () => {
  let raw: PGlite;
  let db: DbClient;
  const run = <T>(fn: () => Promise<T>) => withDbContext(db, fn);

  beforeEach(async () => {
    raw = new PGlite();
    await raw.waitReady;
    db = client(raw);
    await raw.exec(`CREATE TABLE campaigns(id uuid PRIMARY KEY);
      CREATE TABLE drafts(id uuid PRIMARY KEY);
      CREATE TABLE campaign_items(id uuid PRIMARY KEY,campaign_id uuid REFERENCES campaigns(id),draft_id uuid REFERENCES drafts(id));
      INSERT INTO campaigns VALUES('00000000-0000-4000-8000-000000000001');
      INSERT INTO drafts VALUES('00000000-0000-4000-8000-000000000003');
      INSERT INTO campaign_items VALUES('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000003');`);
    const sql = readFileSync("src/db/migrations/043_campaign_execution_telemetry.sql", "utf8");
    await raw.exec(sql);
    await raw.exec(sql);
    const scopeSql = readFileSync("src/db/migrations/044_campaign_telemetry_item_scope.sql", "utf8");
    await raw.exec(scopeSql);
    await raw.exec(scopeSql);
    const runsSql = readFileSync("src/db/migrations/045_campaign_execution_run_campaigns.sql", "utf8");
    await raw.exec(runsSql);
    await raw.exec(runsSql);
  });

  afterEach(async () => { await raw.close(); });

  it("replays migration and persists sanitized run, event, snapshot, attempts and histories", async () => run(async () => {
    const campaignId = "00000000-0000-4000-8000-000000000001";
    const itemId = "00000000-0000-4000-8000-000000000002";
    const draftId = "00000000-0000-4000-8000-000000000003";
    const runId = await startCampaignExecutionRun("founder_step");
    await recordCampaignExecutionEvent({ runId, campaignId, itemId, eventType: "send_started", stage: "sending", reason: "token=SECRET-xyz", metadata: { note: "password=hunter2", reasonCode: "smtp_retry" } });
    const first = await startCampaignSendAttempt({ runId, campaignId, itemId, draftId, recipientEmail: "recipient@example.com" });
    const second = await startCampaignSendAttempt({ runId, campaignId, itemId, draftId, recipientEmail: "recipient@example.com", retryReason: "temporary_error" });
    expect([first.attemptNumber, second.attemptNumber]).toEqual([1, 2]);
    await finishCampaignSendAttempt(first.id, { status: "failed", smtpResponse: "535 Authentication failed for recipient@example.com password=unsafe", errorSummary: "SMTP credentials rejected for recipient@example.com" });
    await finishCampaignExecutionRun(runId, "partial", { errorSummary: "Bearer abc123" });

    const got = await getCampaignExecutionTelemetry(campaignId);
    expect(got.latestRun?.status).toBe("partial");
    expect(got.latestRun?.durationMs).toEqual(expect.any(Number));
    expect(got.latestRun?.durationMs).toBeGreaterThanOrEqual(0);
    expect(got.events.rows[0].reason).toBe("[redacted]");
    expect(got.events.rows[0].metadata).not.toHaveProperty("note");
    expect(got.events.rows[0].metadata.reasonCode).toBe("smtp_retry");
    expect(got.attempts.rows).toHaveLength(2);
    const firstAttempt = got.attempts.rows.find((entry) => entry.id === first.id);
    expect(firstAttempt?.smtpResponse).toBe("SMTP 535");
    expect(firstAttempt?.errorSummary).not.toContain("recipient@example.com");
    expect(got.latestRun?.summary.errorSummary).toBe("[redacted]");
    expect(got.state).toMatchObject({ status: "partial", currentRunId: null, currentItemId: null, currentStage: null, currentAction: null });
    expect(got.runs).toMatchObject({ total: 1, rows: [{ id: runId, source: "founder_step" }] });
    await expect(startCampaignSendAttempt({ runId, campaignId, itemId, draftId: "00000000-0000-4000-8000-000000000004", recipientEmail: "recipient@example.com" })).rejects.toThrow("does not match");
    await expect(recordCampaignExecutionEvent({ runId: "00000000-0000-4000-8000-000000000007", campaignId, eventType: "missing_run" })).rejects.toThrow("does not exist");
    const persistedEvents = await db.query(`SELECT id FROM campaign_execution_events WHERE campaign_id = $1`, [campaignId]);
    expect(persistedEvents.rows).toHaveLength(1);
  }));

  it("allows only valid run outcomes and leaves transition final", async () => run(async () => {
    const campaignId = "00000000-0000-4000-8000-000000000001";
    const id = await startCampaignExecutionRun("cron_route");
    await recordCampaignExecutionEvent({ runId: id, campaignId, eventType: "started" });
    await finishCampaignExecutionRun(id, "succeeded", { itemCount: 2 });
    await finishCampaignExecutionRun(id, "failed");
    const got = await getCampaignExecutionTelemetry(campaignId);
    expect(got.latestRun?.status).toBe("succeeded");
    expect(got.latestRun?.summary).toEqual({ itemCount: 2 });
    expect(got.state?.lastSuccessfulAt).toBeTruthy();
  }));

  it("rejects telemetry rows that claim an item belongs to a different campaign", async () => {
    const otherCampaignId = "00000000-0000-4000-8000-000000000004";
    await raw.exec(`INSERT INTO campaigns VALUES('${otherCampaignId}')`);

    await expect(raw.query(
      `INSERT INTO campaign_execution_events(id,campaign_id,item_id,event_type)
       VALUES('00000000-0000-4000-8000-000000000005',$1,$2,'cross_campaign')`,
      [otherCampaignId, "00000000-0000-4000-8000-000000000002"],
    )).rejects.toThrow();

    await expect(raw.query(
      `INSERT INTO campaign_send_attempts
         (id,campaign_id,item_id,draft_id,attempt_number,status,recipient_email)
       VALUES('00000000-0000-4000-8000-000000000006',$1,$2,$3,1,'running','recipient@example.com')`,
      [otherCampaignId, "00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003"],
    )).rejects.toThrow();
  });

  it("links one cron invocation to every campaign it executes", async () => {
    const campaignId = "00000000-0000-4000-8000-000000000001";
    const secondCampaignId = "00000000-0000-4000-8000-000000000004";
    await raw.exec(`INSERT INTO campaigns VALUES('${secondCampaignId}')`);

    await run(async () => {
      const runId = await startCampaignExecutionRun("cron_route");
      await recordCampaignExecutionEvent({ runId, campaignId, eventType: "campaign_one_started" });
      await recordCampaignExecutionEvent({ runId, campaignId: secondCampaignId, eventType: "campaign_two_started" });

      const first = await getCampaignExecutionTelemetry(campaignId);
      const second = await getCampaignExecutionTelemetry(secondCampaignId);
      expect(first.latestRun?.id).toBe(runId);
      expect(second.latestRun?.id).toBe(runId);
      expect(first.runs.total).toBe(1);
      expect(second.runs.total).toBe(1);
    });
  });

  it("refreshes the lease and reports a running execution as stalled after expiry", async () => run(async () => {
    const campaignId = "00000000-0000-4000-8000-000000000001";
    const id = await startCampaignExecutionRun("cron_route");
    await recordCampaignExecutionEvent({ runId: id, campaignId, eventType: "processing", stage: "claiming" });
    await heartbeatCampaignExecutionRun(id, 30_000);
    const live = await getCampaignExecutionTelemetry(campaignId);
    expect(live.state?.status).toBe("running");
    expect(live.state?.leaseExpiresAt).toBeTruthy();
    await db.query(`UPDATE campaign_execution_state SET lease_expires_at = now() - interval '1 second' WHERE campaign_id = $1`, [campaignId]);
    const stalled = await getCampaignExecutionTelemetry(campaignId);
    expect(stalled.state?.status).toBe("stalled");
    expect(stalled.latestRun?.status).toBe("running");
  }));
});
