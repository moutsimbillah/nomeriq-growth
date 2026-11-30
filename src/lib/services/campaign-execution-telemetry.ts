import { randomUUID } from "node:crypto";
import { getDb } from "@/lib/db/client";

const safeText = (value: unknown, max = 240): string | null => {
  if (typeof value !== "string") return null;
  return value.replace(/(?:bearer\s+|password\s*[=:]\s*|api[_-]?key\s*[=:]\s*|token\s*[=:]\s*)[^\s,;]+/gi, "[redacted]").replace(/[\r\n\t]+/g, " ").slice(0, max) || null;
};
const allowed = (v: unknown, max = 80) => safeText(v, max);
const asObj = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
function safeDiagnosticText(value: unknown, max = 240): string | null {
  const text = safeText(value, max * 2);
  if (!text) return null;
  return text
    .replace(/(?:smtp|smtps):[^@]*@/gi, "[SMTP credentials redacted]@")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+[.][A-Za-z]{2,}/gi, "[email]")
    .slice(0, max) || null;
}
function safeSmtpResponse(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const code = value.trim().match(/^([245][0-9]{2})/);
  return code ? `SMTP ${code[1]}` : "SMTP response received";
}
const SAFE_METADATA_KEYS = new Set(["attemptNumber", "status", "result", "reasonCode", "count", "sent", "failed", "skipped", "queued", "itemCount", "position", "batchSize", "nextAllowedAt", "rateLimitSeconds"]);
const SAFE_SUMMARY_KEYS = new Set(["queueDue", "queueSent", "queueBlocked", "queueDeferred", "campaignsRan", "campaignsFailed", "campaignItemsSent", "campaignItemsFailed", "campaignItemsSkipped", "itemCount", "acceptedCount", "failedCount", "skippedCount", "sent", "failed", "skipped", "errorCode", "errorSummary"]);
function sanitizeMetadata(input: Record<string, string | number | boolean | null> = {}): Record<string, string | number | boolean | null> {
  const result: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(input).slice(0, 32)) {
    if (!SAFE_METADATA_KEYS.has(key)) continue;
    if (value === null || typeof value === "boolean") result[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) result[key] = value;
    else if (typeof value === "string" && /^[A-Za-z0-9_.:+-]{1,80}$/.test(value)) result[key] = value;
  }
  return result;
}

export async function startCampaignExecutionRun(source: 'cron_route'|'founder_step'): Promise<string> {
  if (!['cron_route','founder_step'].includes(source)) throw new Error('Invalid execution source');
  const id = randomUUID(); const db = await getDb();
  await db.query(`INSERT INTO campaign_execution_runs(id,source,status,last_heartbeat_at,lease_expires_at) VALUES($1,$2,'running',now(),now()+interval '60 seconds')`, [id,source]);
  return id;
}
export async function heartbeatCampaignExecutionRun(runId:string,leaseMs=60000):Promise<void> {
  const db=await getDb(); await db.query(`UPDATE campaign_execution_runs SET last_heartbeat_at=now(),lease_expires_at=now()+($2::bigint * interval '1 millisecond') WHERE id=$1 AND status='running'`,[runId,Math.min(3600000,Math.max(1000,Math.floor(leaseMs)||60000))]);
  await db.query(`UPDATE campaign_execution_state s SET heartbeat_at=r.last_heartbeat_at,lease_expires_at=r.lease_expires_at,updated_at=now() FROM campaign_execution_runs r WHERE r.id=$1 AND s.current_run_id=r.id`,[runId]);
}
export async function finishCampaignExecutionRun(runId:string,outcome:'succeeded'|'partial'|'failed'|'interrupted',summary:object={}):Promise<void> {
  if(!['succeeded','partial','failed','interrupted'].includes(outcome)) throw new Error('Invalid outcome');
  const counts=asObj(summary); const db=await getDb();
  const sanitized: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(counts).slice(0, 24)) {
    if (!SAFE_SUMMARY_KEYS.has(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) sanitized[key] = value;
    else if (typeof value === "boolean") sanitized[key] = value;
    else if (key === "errorCode" && typeof value === "string") {
      const text = allowed(value, 64);
      if (text) sanitized[key] = text;
    } else if (key === "errorSummary" && typeof value === "string") {
      const text = safeDiagnosticText(value, 120);
      if (text) sanitized[key] = text;
    }
  }
  const err= safeDiagnosticText(counts.errorSummary ?? counts.error_summary);
  const code=allowed(counts.errorCode ?? counts.error_code,64);
  await db.query(`UPDATE campaign_execution_runs SET status=$2,finished_at=now(),summary=$3::jsonb,error_code=$4,error_summary=$5 WHERE id=$1 AND status='running'`,[runId,outcome,JSON.stringify(sanitized),code,err]);
  await db.query(`UPDATE campaign_execution_state SET
    status=CASE WHEN status IN ('waiting','paused') THEN status ELSE $2 END,
    current_run_id=NULL,
    current_item_id=CASE WHEN status IN ('waiting','paused') THEN current_item_id ELSE NULL END,
    current_stage=CASE WHEN status IN ('waiting','paused') THEN current_stage ELSE NULL END,
    current_action=CASE WHEN status IN ('waiting','paused') THEN current_action ELSE NULL END,
    waiting_reason_code=CASE WHEN status IN ('waiting','paused') THEN waiting_reason_code ELSE NULL END,
    waiting_reason=CASE WHEN status IN ('waiting','paused') THEN waiting_reason ELSE NULL END,
    next_action=CASE WHEN status IN ('waiting','paused') THEN next_action ELSE NULL END,
    next_expected_at=CASE WHEN status IN ('waiting','paused') THEN next_expected_at ELSE NULL END,
    heartbeat_at=NULL,lease_expires_at=NULL,
    last_successful_at=CASE WHEN $2='succeeded' THEN now() ELSE last_successful_at END,
    updated_at=now() WHERE current_run_id=$1`,[runId,outcome]);
}
export async function recordCampaignExecutionEvent(input: {
  runId?: string | null;
  campaignId: string;
  itemId?: string | null;
  draftId?: string | null;
  attemptId?: string | null;
  eventType: string;
  stage?: string | null;
  action?: string | null;
  reasonCode?: string | null;
  reason?: string | null;
  nextAction?: string | null;
  nextExpectedAt?: string | null;
  metadata?: Record<string, string | number | boolean | null>;
}): Promise<void> {
  const type = typeof input.eventType === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(input.eventType)
    ? input.eventType
    : null;
  if (!type) throw new Error("Invalid event type.");
  const metadata = sanitizeMetadata(input.metadata);
  const db = await getDb();
  await db.transaction(async (tx) => {
    if (input.runId) {
      const linkedRun = await tx.query(
        `SELECT id FROM campaign_execution_runs WHERE id = $1`,
        [input.runId],
      );
      if (!linkedRun.rows.length) throw new Error("Execution run does not exist.");
      await tx.query(
        `INSERT INTO campaign_execution_run_campaigns(run_id,campaign_id)
         VALUES($1,$2) ON CONFLICT(run_id,campaign_id) DO NOTHING`,
        [input.runId, input.campaignId],
      );
    }
    if (input.itemId) {
      const item = await tx.query(
        `SELECT id FROM campaign_items
          WHERE id = $1 AND campaign_id = $2 AND ($3::uuid IS NULL OR draft_id = $3)`,
        [input.itemId, input.campaignId, input.draftId ?? null],
      );
      if (!item.rows.length) throw new Error("Execution event does not match its campaign item.");
    }
    await tx.query(
      `INSERT INTO campaign_execution_events
        (id,campaign_id,run_id,item_id,draft_id,attempt_id,event_type,stage,action,reason_code,reason,next_action,next_expected_at,metadata)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)`,
      [randomUUID(), input.campaignId, input.runId ?? null, input.itemId ?? null,
        input.draftId ?? null, input.attemptId ?? null, type, allowed(input.stage),
        allowed(input.action), allowed(input.reasonCode), safeDiagnosticText(input.reason),
        safeDiagnosticText(input.nextAction), input.nextExpectedAt ?? null, JSON.stringify(metadata)],
    );
    const eventName = type.toLowerCase();
    const stoppedInactive = eventName.includes("inactive") && ["cancelled", "paused"].includes((input.reasonCode ?? "").toLowerCase());
    const stateStatus = eventName.includes("cancel") || eventName.includes("pause") || stoppedInactive
      ? "paused"
      : eventName.includes("wait") || eventName.includes("inactive") ? "waiting"
        : eventName.includes("complete") ? "succeeded" : input.runId ? "running" : "waiting";
    await tx.query(
      `INSERT INTO campaign_execution_state
        (campaign_id,status,current_run_id,current_item_id,current_stage,current_action,waiting_reason_code,waiting_reason,next_action,next_expected_at,last_activity_at,heartbeat_at,lease_expires_at)
       VALUES($1,$10,$2,$3,$4,$5,$6,$7,$8,$9,now(),
         (SELECT last_heartbeat_at FROM campaign_execution_runs WHERE id=$2),
         (SELECT lease_expires_at FROM campaign_execution_runs WHERE id=$2))
       ON CONFLICT(campaign_id) DO UPDATE SET status=EXCLUDED.status,
         current_run_id=EXCLUDED.current_run_id,current_item_id=EXCLUDED.current_item_id,
         current_stage=EXCLUDED.current_stage,current_action=EXCLUDED.current_action,
         waiting_reason_code=EXCLUDED.waiting_reason_code,waiting_reason=EXCLUDED.waiting_reason,
         next_action=EXCLUDED.next_action,next_expected_at=EXCLUDED.next_expected_at,
         last_activity_at=now(),heartbeat_at=EXCLUDED.heartbeat_at,
         lease_expires_at=EXCLUDED.lease_expires_at,updated_at=now()`,
      [input.campaignId, input.runId ?? null, input.itemId ?? null, allowed(input.stage),
        allowed(input.action), allowed(input.reasonCode), safeDiagnosticText(input.reason),
        safeDiagnosticText(input.nextAction), input.nextExpectedAt ?? null, stateStatus],
    );
  });
}
export async function startCampaignSendAttempt(input: {
  runId?: string | null;
  campaignId: string;
  itemId: string;
  draftId: string;
  senderEmail?: string | null;
  senderName?: string | null;
  recipientEmail: string;
  retryReason?: string | null;
}): Promise<{ id: string; attemptNumber: number }> {
  const db = await getDb();
  return db.transaction(async (tx) => {
    const item = await tx.query(
      `SELECT id FROM campaign_items WHERE id = $1 AND campaign_id = $2 AND draft_id = $3 FOR UPDATE`,
      [input.itemId, input.campaignId, input.draftId],
    );
    if (!item.rows.length) throw new Error("Campaign send attempt does not match its item.");
    const previous = await tx.query<{ n: number }>(
      `SELECT COALESCE(MAX(attempt_number), 0)::int + 1 AS n
         FROM campaign_send_attempts WHERE item_id = $1`,
      [input.itemId],
    );
    const attemptNumber = Number(previous.rows[0]?.n ?? 1);
    const id = randomUUID();
    await tx.query(
      `INSERT INTO campaign_send_attempts
        (id,campaign_id,run_id,item_id,draft_id,attempt_number,status,sender_email,sender_name,recipient_email,retry_reason)
       VALUES($1,$2,$3,$4,$5,$6,'running',$7,$8,$9,$10)`,
      [id, input.campaignId, input.runId ?? null, input.itemId, input.draftId, attemptNumber,
        safeText(input.senderEmail, 254), safeText(input.senderName, 120),
        safeText(input.recipientEmail, 254), safeDiagnosticText(input.retryReason)],
    );
    return { id, attemptNumber };
  });
}
export async function finishCampaignSendAttempt(id:string,input:{status:'accepted'|'sandbox'|'uncertain'|'failed'|'blocked',transportMessageId?:string|null,smtpResponse?:string|null,errorCode?:string|null,errorSummary?:string|null}):Promise<void> {
  if(!['accepted','sandbox','uncertain','failed','blocked'].includes(input.status)) throw new Error('Invalid attempt status'); const db=await getDb(); await db.query(`UPDATE campaign_send_attempts SET status=$2,finished_at=now(),message_id=$3,smtp_response=$4,error_code=$5,error_summary=$6 WHERE id=$1 AND status='running'`,[id,input.status,safeText(input.transportMessageId,180),safeSmtpResponse(input.smtpResponse),allowed(input.errorCode,64),safeDiagnosticText(input.errorSummary)]);
}
export async function getCampaignExecutionTelemetry(campaignId: string, query: {
  eventLimit?: number; eventOffset?: number; attemptLimit?: number; attemptOffset?: number;
  runLimit?: number; runOffset?: number;
} = {}) {
  const db = await getDb();
  const limit = (v: number | undefined) => Math.min(100, Math.max(1, Math.floor(v ?? 25)));
  const offset = (v: number | undefined) => Math.min(5000, Math.max(0, Math.floor(v ?? 0)));
  const el = limit(query.eventLimit), eo = offset(query.eventOffset);
  const al = limit(query.attemptLimit), ao = offset(query.attemptOffset);
  const rl = limit(query.runLimit), ro = offset(query.runOffset);
  const [s, r, ec, e, ac, a, rc, recentRuns] = await Promise.all([
    db.query<any>(`SELECT *, (status='running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= now()) AS lease_expired FROM campaign_execution_state WHERE campaign_id=$1`, [campaignId]),
    db.query<any>(`SELECT r.* FROM campaign_execution_runs r
      WHERE r.campaign_id=$1 OR EXISTS (
        SELECT 1 FROM campaign_execution_run_campaigns rc WHERE rc.run_id=r.id AND rc.campaign_id=$1
      ) ORDER BY r.started_at DESC,r.id DESC LIMIT 1`, [campaignId]),
    db.query<any>(`SELECT count(*)::int total FROM campaign_execution_events WHERE campaign_id=$1`, [campaignId]),
    db.query<any>(`SELECT * FROM campaign_execution_events WHERE campaign_id=$1 ORDER BY occurred_at DESC,id DESC LIMIT $2 OFFSET $3`, [campaignId, el, eo]),
    db.query<any>(`SELECT count(*)::int total FROM campaign_send_attempts WHERE campaign_id=$1`, [campaignId]),
    db.query<any>(`SELECT * FROM campaign_send_attempts WHERE campaign_id=$1 ORDER BY started_at DESC,id DESC LIMIT $2 OFFSET $3`, [campaignId, al, ao]),
    db.query<any>(`SELECT count(*)::int total FROM campaign_execution_runs r
      WHERE r.campaign_id=$1 OR EXISTS (
        SELECT 1 FROM campaign_execution_run_campaigns rc WHERE rc.run_id=r.id AND rc.campaign_id=$1
      )`, [campaignId]),
    db.query<any>(`SELECT r.* FROM campaign_execution_runs r
      WHERE r.campaign_id=$1 OR EXISTS (
        SELECT 1 FROM campaign_execution_run_campaigns rc WHERE rc.run_id=r.id AND rc.campaign_id=$1
      ) ORDER BY r.started_at DESC,r.id DESC LIMIT $2 OFFSET $3`, [campaignId, rl, ro]),
  ]);
  const iso = (v: any) => v == null ? null : new Date(v).toISOString();
  const mapRun = (run: any) => ({
    id: run.id, source: run.source, status: run.status, startedAt: iso(run.started_at),
    durationMs: Math.max(0, (run.finished_at ? new Date(run.finished_at).getTime() : Date.now()) - new Date(run.started_at).getTime()),
    lastHeartbeatAt: iso(run.last_heartbeat_at), leaseExpiresAt: iso(run.lease_expires_at),
    finishedAt: iso(run.finished_at), summary: run.summary, errorCode: run.error_code,
    errorSummary: run.error_summary,
  });
  const state = s.rows[0];
  const stalled = Boolean(state?.lease_expired);
  return {
    state: state ? {
      status: stalled ? "stalled" : state.status, currentRunId: state.current_run_id,
      currentItemId: state.current_item_id, currentStage: state.current_stage,
      currentAction: state.current_action, waitingReasonCode: state.waiting_reason_code,
      waitingReason: state.waiting_reason, nextAction: state.next_action,
      nextExpectedAt: iso(state.next_expected_at), lastActivityAt: iso(state.last_activity_at),
      lastSuccessfulAt: iso(state.last_successful_at), heartbeatAt: iso(state.heartbeat_at),
      leaseExpiresAt: iso(state.lease_expires_at),
    } : null,
    latestRun: r.rows[0] ? mapRun(r.rows[0]) : null,
    runs: { limit: rl, offset: ro, total: rc.rows[0].total, rows: recentRuns.rows.map(mapRun) },
    events: { limit: el, offset: eo, total: ec.rows[0].total, rows: e.rows.map((x: any) => ({
      id: x.id, runId: x.run_id, itemId: x.item_id, draftId: x.draft_id, attemptId: x.attempt_id,
      eventType: x.event_type, stage: x.stage, action: x.action, reasonCode: x.reason_code,
      reason: x.reason, nextAction: x.next_action, nextExpectedAt: iso(x.next_expected_at),
      metadata: x.metadata, occurredAt: iso(x.occurred_at),
    })) },
    attempts: { limit: al, offset: ao, total: ac.rows[0].total, rows: a.rows.map((x: any) => ({
      id: x.id, runId: x.run_id, itemId: x.item_id, draftId: x.draft_id,
      attemptNumber: x.attempt_number, status: x.status, startedAt: iso(x.started_at),
      finishedAt: iso(x.finished_at), senderEmail: x.sender_email, senderName: x.sender_name,
      recipientEmail: x.recipient_email, messageId: x.message_id, smtpResponse: x.smtp_response,
      errorCode: x.error_code, errorSummary: x.error_summary, retryReason: x.retry_reason,
    })) },
  };
}
