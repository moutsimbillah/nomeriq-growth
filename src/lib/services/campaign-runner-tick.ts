import { getDb } from "@/lib/db/client";
import { iso } from "@/lib/utils";

export type CampaignRunnerTickOutcome = "running" | "succeeded" | "partial" | "failed";

export interface CampaignRunnerTickMetrics {
  queueDue?: number;
  queueSent?: number;
  queueBlocked?: number;
  queueDeferred?: number;
  campaignsRan?: number;
  campaignsFailed?: number;
  campaignsAutoStarted?: number;
  campaignsHeldOverdue?: number;
  campaignItemsSent?: number;
  campaignItemsFailed?: number;
  campaignItemsSkipped?: number;
}

export interface CampaignRunnerTickSnapshot extends CampaignRunnerTickMetrics {
  runId: string;
  outcome: CampaignRunnerTickOutcome;
  startedAt: string;
  finishedAt: string | null;
  errorSummary: string | null;
}

const WORKER_KEY = "cron_sends";
const ZERO_METRICS: Required<CampaignRunnerTickMetrics> = {
  queueDue: 0,
  queueSent: 0,
  queueBlocked: 0,
  queueDeferred: 0,
  campaignsRan: 0,
  campaignsFailed: 0,
  campaignsAutoStarted: 0,
  campaignsHeldOverdue: 0,
  campaignItemsSent: 0,
  campaignItemsFailed: 0,
  campaignItemsSkipped: 0,
};

function metrics(input: CampaignRunnerTickMetrics = {}): Required<CampaignRunnerTickMetrics> {
  const output = { ...ZERO_METRICS };
  for (const key of Object.keys(output) as Array<keyof CampaignRunnerTickMetrics>) {
    const value = input[key];
    if (value !== undefined) output[key] = Math.max(0, Math.floor(Number(value) || 0));
  }
  return output;
}

/** Record the start of one cron HTTP request; it is not a process heartbeat. */
export async function startCampaignRunnerTick(): Promise<string> {
  const db = await getDb();
  const runId = crypto.randomUUID();
  await db.query(
    `INSERT INTO campaign_runner_tick (worker_key, run_id, outcome, started_at, finished_at,
       queue_due, queue_sent, queue_blocked, queue_deferred, campaigns_ran, campaigns_failed,
       campaigns_auto_started, campaigns_held_overdue, campaign_items_sent, campaign_items_failed,
       campaign_items_skipped, error_summary, updated_at)
     VALUES ($1, $2, 'running', now(), NULL, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, now())
     ON CONFLICT (worker_key) DO UPDATE SET
       run_id = EXCLUDED.run_id, outcome = 'running', started_at = EXCLUDED.started_at,
       finished_at = NULL, queue_due = 0, queue_sent = 0, queue_blocked = 0,
       queue_deferred = 0, campaigns_ran = 0, campaigns_failed = 0,
       campaigns_auto_started = 0, campaigns_held_overdue = 0, campaign_items_sent = 0,
       campaign_items_failed = 0, campaign_items_skipped = 0, error_summary = NULL,
       updated_at = now()`,
    [WORKER_KEY, runId],
  );
  return runId;
}

/** Finalize only if this request is still the latest one; older overlapping ticks become no-ops. */
export async function finishCampaignRunnerTick(
  runId: string,
  outcome: "succeeded" | "partial",
  input: CampaignRunnerTickMetrics & { errorSummary?: string | null } = {},
): Promise<boolean> {
  const db = await getDb();
  const values = metrics(input);
  const result = await db.query(
    `UPDATE campaign_runner_tick SET
       outcome = $1, finished_at = now(),
       queue_due = $2, queue_sent = $3, queue_blocked = $4, queue_deferred = $5,
       campaigns_ran = $6, campaigns_failed = $7, campaigns_auto_started = $8,
       campaigns_held_overdue = $9, campaign_items_sent = $10,
       campaign_items_failed = $11, campaign_items_skipped = $12,
       error_summary = $13, updated_at = now()
     WHERE worker_key = $14 AND run_id = $15 AND outcome = 'running'`,
    [
      outcome,
      values.queueDue,
      values.queueSent,
      values.queueBlocked,
      values.queueDeferred,
      values.campaignsRan,
      values.campaignsFailed,
      values.campaignsAutoStarted,
      values.campaignsHeldOverdue,
      values.campaignItemsSent,
      values.campaignItemsFailed,
      values.campaignItemsSkipped,
      input.errorSummary?.slice(0, 240) ?? null,
      WORKER_KEY,
      runId,
    ],
  );
  return result.rowCount === 1;
}

/** Record a fixed failure summary; provider/server exception text is deliberately not persisted. */
export async function failCampaignRunnerTick(runId: string): Promise<boolean> {
  const db = await getDb();
  const result = await db.query(
    `UPDATE campaign_runner_tick SET outcome = 'failed', finished_at = now(),
       error_summary = 'The cron request failed before its full result was recorded; see application logs.',
       updated_at = now()
     WHERE worker_key = $1 AND run_id = $2 AND outcome = 'running'`,
    [WORKER_KEY, runId],
  );
  return result.rowCount === 1;
}

/** Return the single latest cron-request record, or null before the first observed request. */
export async function getLatestCampaignRunnerTick(): Promise<CampaignRunnerTickSnapshot | null> {
  const db = await getDb();
  const result = await db.query<any>(
    `SELECT run_id, outcome, started_at, finished_at, queue_due, queue_sent,
       queue_blocked, queue_deferred, campaigns_ran, campaigns_failed,
       campaigns_auto_started, campaigns_held_overdue, campaign_items_sent,
       campaign_items_failed, campaign_items_skipped, error_summary
     FROM campaign_runner_tick WHERE worker_key = $1`,
    [WORKER_KEY],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    runId: row.run_id,
    outcome: row.outcome,
    startedAt: iso(row.started_at) ?? "",
    finishedAt: iso(row.finished_at),
    queueDue: Number(row.queue_due),
    queueSent: Number(row.queue_sent),
    queueBlocked: Number(row.queue_blocked),
    queueDeferred: Number(row.queue_deferred),
    campaignsRan: Number(row.campaigns_ran),
    campaignsFailed: Number(row.campaigns_failed),
    campaignsAutoStarted: Number(row.campaigns_auto_started),
    campaignsHeldOverdue: Number(row.campaigns_held_overdue),
    campaignItemsSent: Number(row.campaign_items_sent),
    campaignItemsFailed: Number(row.campaign_items_failed),
    campaignItemsSkipped: Number(row.campaign_items_skipped),
    errorSummary: row.error_summary ?? null,
  };
}
