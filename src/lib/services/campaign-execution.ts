import { getDb } from "@/lib/db/client";
import { classifyCampaignExecutionOutcome, summarizeCampaignExecutionOutcomes, type CampaignExecutionCounts } from "@/lib/campaigns/execution";
import { getLatestCampaignRunnerTick, type CampaignRunnerTickSnapshot } from "./campaign-runner-tick";
import { getCampaignExecutionTelemetry } from "./campaign-execution-telemetry";
import { AppError, iso } from "@/lib/utils";
import type { CampaignJournalEntry } from "@/lib/types";

export type CampaignExecutionStatusFilter =
  | "queued"
  | "processing"
  | "accepted"
  | "sandbox"
  | "uncertain"
  | "bounced"
  | "failed"
  | "skipped"
  | "unclassified";

export type CampaignJournalLevel =
  | "item_skipped"
  | "system_failure"
  | "paused"
  | "resumed"
  | "completed"
  | "auto_started"
  | "auto_start_held";

export interface CampaignExecutionItem {
  id: string;
  sequence: number;
  businessName: string;
  websiteUrl: string | null;
  recipientEmail: string | null;
  submittedRecipients: string[];
  recipientSource: "submitted_message" | "draft" | "draft_fallback";
  senderEmail: string;
  senderName: string;
  senderIdentitySource: "submitted_message" | "current_profile";
  configuredReplyTo: string | null;
  subject: string;
  body: string;
  emailType: string;
  itemStatus: string;
  outcome: ReturnType<typeof classifyCampaignExecutionOutcome>;
  sendStatus: string | null;
  deliveryStatus: string | null;
  actualSentAt: string | null;
  outcomeRecordedAt: string | null;
  sendStartedAt: string | null;
  lastActivityAt: string | null;
  failureReason: string | null;
  messageId: string | null;
  contentIsSubmittedSnapshot: boolean;
  attemptHistoryAvailable: boolean;
  attempts: Array<{
    id: string;
    attemptNumber: number;
    status: string;
    startedAt: string | null;
    finishedAt: string | null;
    senderEmail: string | null;
    senderName: string | null;
    recipientEmail: string;
    messageId: string | null;
    errorCode: string | null;
    errorSummary: string | null;
    retryReason: string | null;
  }>;
  attemptCount: number;
}

export interface CampaignExecutionData {
  asOf: string;
  campaign: {
    id: string;
    name: string;
    status: string;
    accountEmail: string;
    createdAt: string;
    scheduledAt: string | null;
    actualStartedAt: string | null;
    completedAt: string | null;
    lastActivityAt: string | null;
    perMinuteCap: number | null;
    dailySendLimitSnapshot: number;
    minIntervalSnapshot: number;
    lastError: string | null;
  };
  summary: CampaignExecutionCounts;
  senderProfile: {
    id: string;
    name: string;
    provider: string;
    emailAddress: string;
    fromName: string;
    replyTo: string | null;
    status: string;
    dailySendLimit: number;
    minIntervalSeconds: number;
    lastCheckedAt: string | null;
  };
  currentItem: CampaignExecutionItem | null;
  items: { limit: number; offset: number; total: number; rows: CampaignExecutionItem[] };
  activity: { limit: number; offset: number; total: number; rows: CampaignJournalEntry[] };
  senderCounts: Array<{ senderEmail: string; attempts: number; accepted: number; failed: number; uncertain: number }>;
  completionSummary: { completedRuns: number; succeeded: number; partial: number; failed: number; latestFinishedAt: string | null };
  latestCronRequest: CampaignRunnerTickSnapshot | null;
  telemetry: Awaited<ReturnType<typeof getCampaignExecutionTelemetry>>;
  workerHealthAvailable: false;
}

export interface CampaignExecutionQuery {
  limit?: number;
  offset?: number;
  status?: CampaignExecutionStatusFilter;
  query?: string;
  activityLimit?: number;
  activityOffset?: number;
  activityLevel?: CampaignJournalLevel;
  eventLimit?: number;
  eventOffset?: number;
  attemptLimit?: number;
  attemptOffset?: number;
  runLimit?: number;
  runOffset?: number;
  sender?: string;
  prospect?: string;
  type?: string;
  reason?: string;
  sort?: "position" | "businessName" | "sender" | "type" | "reason" | "status" | "lastActivity";
  direction?: "asc" | "desc";
  activityQuery?: string;
}

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_OFFSET = 5000;
const DEFAULT_TELEMETRY_LIMIT = 25;
const MAX_TELEMETRY_LIMIT = 100;
const JOURNAL_LEVELS: CampaignJournalLevel[] = [
  "item_skipped",
  "system_failure",
  "paused",
  "resumed",
  "completed",
  "auto_started",
  "auto_start_held",
];

const ITEM_FROM = `
  FROM campaign_items ci
  JOIN prospects p ON p.id = ci.prospect_id
  JOIN drafts d ON d.id = ci.draft_id
  LEFT JOIN campaigns c ON c.id = ci.campaign_id
  LEFT JOIN email_accounts a ON a.id = c.account_id
  LEFT JOIN outbound_sends os ON os.draft_id = ci.draft_id
  LEFT JOIN LATERAL (
    SELECT m.id, m.from_email, m.from_name, m.to_emails, m.subject, m.body_text,
           m.message_id, m.sent_at, m.created_at, m.delivery_status, m.error
      FROM messages m
     WHERE m.draft_id = ci.draft_id AND m.direction = 'outbound'
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT 1
  ) m ON true
  LEFT JOIN LATERAL (
    SELECT count(*)::int AS attempt_count,
           COALESCE(jsonb_agg(jsonb_build_object(
             'id', a.id, 'attemptNumber', a.attempt_number, 'status', a.status,
             'startedAt', a.started_at, 'finishedAt', a.finished_at,
             'senderEmail', a.sender_email, 'senderName', a.sender_name,
             'recipientEmail', a.recipient_email, 'messageId', a.message_id,
             'errorCode', a.error_code, 'errorSummary', a.error_summary,
             'retryReason', a.retry_reason
           ) ORDER BY a.attempt_number DESC), '[]'::jsonb) AS attempts
      FROM (SELECT * FROM campaign_send_attempts
             WHERE item_id = ci.id ORDER BY attempt_number DESC LIMIT 20) a
  ) ah ON true`;
const DELIVERY_STATUS = "CASE WHEN m.delivery_status IN ('failed', 'bounced') THEN m.delivery_status ELSE COALESCE(os.status, m.delivery_status) END";
const OUTCOME_SQL = `CASE
  WHEN ${DELIVERY_STATUS} = 'uncertain' THEN 'uncertain'
  WHEN ${DELIVERY_STATUS} = 'bounced' THEN 'bounced'
  WHEN ${DELIVERY_STATUS} = 'accepted' THEN 'accepted'
  WHEN ${DELIVERY_STATUS} = 'sandbox' THEN 'sandbox'
  WHEN ${DELIVERY_STATUS} = 'failed' THEN 'failed'
  WHEN ${DELIVERY_STATUS} = 'blocked' THEN 'skipped'
  WHEN ci.status = 'failed' THEN 'failed'
  WHEN ci.status = 'skipped' THEN 'skipped'
  WHEN ci.status = 'sending' THEN 'processing'
  WHEN ci.status = 'queued' THEN 'queued'
  ELSE 'unclassified'
END`;

function bounded(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new AppError("Campaign execution page values must be whole numbers of 0 or more.", 400);
  }
  return Math.min(value, max);
}

function parseStringArray(value: unknown): string[] {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return [];
    }
  }
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

function redactCredentialText(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return value
    .replace(/\b(password|passwd|token|secret|api[_ -]?key|authorization)\b\s*[:=]\s*["']?[^,\s;"']+/gi, "$1=[redacted]")
    .replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "[credential redacted]")
    .replace(/\/\/[^/@\s:]+:[^/@\s]+@/g, "//[credential redacted]@")
    .replace(/\b(?:sk|pk|rk|ghp|glpat|xox[baprs])-?[A-Za-z0-9_-]{16,}/gi, "[credential redacted]");
}

function safeStoredText(value: unknown): string | null {
  return redactCredentialText(value)?.slice(0, 500) ?? null;
}

function mapItem(row: any, profile: { emailAddress: string; fromName: string; replyTo: string | null }): CampaignExecutionItem {
  const sendStatus = row.send_status ?? null;
  const deliveryStatus = sendStatus ?? row.delivery_status;
  const submitted = row.message_row_id !== null && row.message_row_id !== undefined;
  const submittedRecipients = submitted ? parseStringArray(row.submitted_to_emails) : [];
  const recipientEmail = submittedRecipients[0] ?? row.draft_recipient_email ?? null;
  const senderEmail = submitted ? row.submitted_from_email : profile.emailAddress;
  const senderName = submitted ? row.submitted_from_name : profile.fromName;
  const outcome = classifyCampaignExecutionOutcome(row.item_status, sendStatus);
  const actualSentAt =
    row.message_sent_at ??
    (["accepted", "sandbox"].includes(deliveryStatus) ? row.send_completed_at : null);
  return {
    id: row.id,
    sequence: Number(row.position) + 1,
    businessName: row.business_name,
    websiteUrl: row.website_url ?? null,
    recipientEmail,
    submittedRecipients,
    recipientSource: submitted
      ? submittedRecipients.length > 0
        ? "submitted_message"
        : "draft_fallback"
      : "draft",
    senderEmail,
    senderName,
    senderIdentitySource: submitted ? "submitted_message" : "current_profile",
    configuredReplyTo: profile.replyTo,
    subject: redactCredentialText(submitted ? row.submitted_subject : row.draft_subject) ?? "",
    body: redactCredentialText(submitted ? row.submitted_body_text : row.draft_body) ?? "",
    emailType: row.draft_kind,
    itemStatus: row.item_status,
    outcome,
    sendStatus,
    deliveryStatus,
    actualSentAt: iso(actualSentAt),
    outcomeRecordedAt: iso(row.message_sent_at ?? row.send_completed_at),
    sendStartedAt: iso(row.send_started_at),
    lastActivityAt: iso(row.last_activity_at),
    failureReason: safeStoredText(row.item_error ?? row.send_error ?? row.message_error),
    messageId: row.transport_message_id ?? row.submitted_message_id ?? null,
    contentIsSubmittedSnapshot: submitted,
    attemptHistoryAvailable: Number(row.attempt_count ?? 0) > 0,
    attempts: Array.isArray(row.attempts) ? row.attempts.map((attempt: any) => ({
      id: attempt.id,
      attemptNumber: Number(attempt.attemptNumber),
      status: attempt.status,
      startedAt: iso(attempt.startedAt),
      finishedAt: iso(attempt.finishedAt),
      senderEmail: attempt.senderEmail ?? null,
      senderName: attempt.senderName ?? null,
      recipientEmail: attempt.recipientEmail,
      messageId: attempt.messageId ?? null,
      errorCode: attempt.errorCode ?? null,
      errorSummary: safeStoredText(attempt.errorSummary),
      retryReason: safeStoredText(attempt.retryReason),
    })) : [],
    attemptCount: Number(row.attempt_count ?? 0),
  };
}

const ITEM_SELECT = `SELECT ci.id, ci.position, ci.status AS item_status, ci.error AS item_error,
       ci.updated_at AS item_updated_at, p.business_name, p.website_url,
       d.recipient_email AS draft_recipient_email, d.subject AS draft_subject,
       d.body AS draft_body, d.kind AS draft_kind,
       os.status AS ledger_status, ${DELIVERY_STATUS} AS send_status,
       os.started_at AS send_started_at, os.completed_at AS send_completed_at,
       os.error AS send_error, os.transport_message_id,
       m.id AS message_row_id, m.from_email AS submitted_from_email,
       m.from_name AS submitted_from_name, m.to_emails AS submitted_to_emails,
       m.subject AS submitted_subject, m.body_text AS submitted_body_text,
       m.message_id AS submitted_message_id, m.sent_at AS message_sent_at,
       m.created_at AS message_created_at, m.delivery_status, m.error AS message_error,
       ah.attempt_count, ah.attempts,
       GREATEST(ci.updated_at, COALESCE(os.started_at, ci.updated_at),
         COALESCE(os.completed_at, ci.updated_at), COALESCE(m.created_at, ci.updated_at)) AS last_activity_at`;

export async function getCampaignExecutionData(
  campaignId: string,
  input: CampaignExecutionQuery = {},
): Promise<CampaignExecutionData> {
  const limit = Math.max(1, bounded(input.limit, DEFAULT_LIMIT, MAX_LIMIT));
  const offset = bounded(input.offset, 0, MAX_OFFSET);
  const activityLimit = Math.max(1, bounded(input.activityLimit, DEFAULT_LIMIT, MAX_LIMIT));
  const activityOffset = bounded(input.activityOffset, 0, MAX_OFFSET);
  const eventLimit = Math.max(1, bounded(input.eventLimit, DEFAULT_TELEMETRY_LIMIT, MAX_TELEMETRY_LIMIT));
  const eventOffset = bounded(input.eventOffset, 0, MAX_OFFSET);
  const attemptLimit = Math.max(1, bounded(input.attemptLimit, DEFAULT_TELEMETRY_LIMIT, MAX_TELEMETRY_LIMIT));
  const attemptOffset = bounded(input.attemptOffset, 0, MAX_OFFSET);
  const runLimit = Math.max(1, bounded(input.runLimit, DEFAULT_TELEMETRY_LIMIT, MAX_TELEMETRY_LIMIT));
  const runOffset = bounded(input.runOffset, 0, MAX_OFFSET);
  const query = input.query?.trim().slice(0, 120) ?? "";
  const activityQuery = input.activityQuery?.trim().slice(0, 120) ?? "";
  const direction = input.direction === "desc" ? "DESC" : "ASC";
  const sortColumns: Record<NonNullable<CampaignExecutionQuery["sort"]>, string> = {
    position: "ci.position", businessName: "p.business_name", sender: "COALESCE(m.from_email, a.email_address)",
    type: "d.kind", reason: "COALESCE(ci.error, os.error, m.error, '')", status: OUTCOME_SQL,
    lastActivity: "GREATEST(ci.updated_at, COALESCE(os.completed_at, ci.updated_at), COALESCE(m.created_at, ci.updated_at))",
  };
  const sortColumn = sortColumns[input.sort ?? "position"];
  if (input.activityLevel && !JOURNAL_LEVELS.includes(input.activityLevel)) {
    throw new AppError("Unknown campaign activity level.", 400);
  }

  const db = await getDb();
  const campaignResult = await db.query<any>(
    `SELECT c.id, c.name, c.status, c.created_at, c.scheduled_at, c.completed_at,
       c.per_minute_cap, c.daily_send_limit_snapshot, c.min_interval_snapshot, c.last_error,
       a.id AS account_id, a.name AS profile_name, a.provider, a.email_address,
       a.from_name, a.reply_to, a.status AS profile_status,
       a.daily_send_limit, a.min_interval_seconds, a.last_checked_at,
       (SELECT min(started.at) FROM (
          SELECT al.created_at AS at FROM audit_log al
           WHERE al.entity_type = 'campaign' AND al.entity_id = c.id::text
             AND al.action = 'campaign.started'
          UNION ALL
          SELECT j.created_at AS at FROM campaign_run_journal j
           WHERE j.campaign_id = c.id AND j.level = 'auto_started'
        ) started) AS actual_started_at,
       (SELECT max(activity.at) FROM (
          SELECT c.updated_at AS at
          UNION ALL SELECT ci.updated_at FROM campaign_items ci WHERE ci.campaign_id = c.id
          UNION ALL SELECT os.started_at FROM outbound_sends os WHERE os.campaign_id = c.id
          UNION ALL SELECT os.completed_at FROM outbound_sends os WHERE os.campaign_id = c.id
          UNION ALL SELECT j.created_at FROM campaign_run_journal j WHERE j.campaign_id = c.id
        ) activity) AS last_activity_at
     FROM campaigns c JOIN email_accounts a ON a.id = c.account_id
     WHERE c.id = $1`,
    [campaignId],
  );
  const row = campaignResult.rows[0];
  if (!row) throw new AppError("Campaign not found.", 404);

  const filterParams: unknown[] = [campaignId];
  const filters = ["ci.campaign_id = $1"];
  if (input.status) {
    filterParams.push(input.status);
    filters.push(`${OUTCOME_SQL} = $${filterParams.length}`);
  }
  if (query) {
    filterParams.push(`%${query}%`);
    const index = filterParams.length;
    filters.push(`(p.business_name ILIKE $${index} OR p.website_url ILIKE $${index}
      OR d.recipient_email ILIKE $${index} OR d.subject ILIKE $${index}
      OR m.subject ILIKE $${index})`);
  }
  if (input.sender?.trim()) {
    filterParams.push(`%${input.sender.trim().slice(0, 120)}%`);
    const n = filterParams.length;
    filters.push(`(m.from_email ILIKE $${n} OR a.email_address ILIKE $${n} OR EXISTS (SELECT 1 FROM campaign_send_attempts sa WHERE sa.item_id=ci.id AND sa.sender_email ILIKE $${n}))`);
  }
  if (input.prospect?.trim()) {
    filterParams.push(`%${input.prospect.trim().slice(0, 120)}%`);
    const n = filterParams.length;
    filters.push(`(p.business_name ILIKE $${n} OR p.website_url ILIKE $${n})`);
  }
  if (input.type?.trim()) {
    filterParams.push(`%${input.type.trim().slice(0, 120)}%`);
    filters.push(`d.kind ILIKE $${filterParams.length}`);
  }
  if (input.reason?.trim()) {
    filterParams.push(`%${input.reason.trim().slice(0, 120)}%`);
    const n = filterParams.length;
    filters.push(`(ci.error ILIKE $${n} OR os.error ILIKE $${n} OR m.error ILIKE $${n} OR EXISTS (SELECT 1 FROM campaign_send_attempts sa WHERE sa.item_id=ci.id AND (sa.error_summary ILIKE $${n} OR sa.retry_reason ILIKE $${n})))`);
  }
  const whereItems = filters.join(" AND ");
  const [summaryRows, itemsCount, itemsResult, currentResult, journalCount, journalResult, latestCronRequest, telemetry, senderRows, completionRows] =
    await Promise.all([
      db.query<any>(
        `SELECT ci.status AS "itemStatus", ${DELIVERY_STATUS} AS "sendStatus", count(*)::int AS count
           ${ITEM_FROM}
          WHERE ci.campaign_id = $1
          GROUP BY ci.status, ${DELIVERY_STATUS}`,
        [campaignId],
      ),
      db.query<{ count: string | number }>(
        `SELECT count(*) AS count ${ITEM_FROM} WHERE ${whereItems}`,
        filterParams,
      ),
      db.query<any>(
        `${ITEM_SELECT} ${ITEM_FROM} WHERE ${whereItems}
          ORDER BY ${sortColumn} ${direction} NULLS LAST, ci.id ASC LIMIT $${filterParams.length + 1}
          OFFSET $${filterParams.length + 2}`,
        [...filterParams, limit, offset],
      ),
      db.query<any>(
        `${ITEM_SELECT} ${ITEM_FROM}
          WHERE ci.campaign_id = $1 AND ${OUTCOME_SQL} = 'processing'
          ORDER BY ci.updated_at DESC, ci.position ASC LIMIT 1`,
        [campaignId],
      ),
      db.query<{ count: string | number }>(
        `SELECT count(*) AS count FROM campaign_run_journal WHERE campaign_id = $1
          ${input.activityLevel ? "AND level = $2" : ""}
          ${activityQuery ? `AND reason ILIKE $${input.activityLevel ? 3 : 2}` : ""}`,
        [campaignId, ...(input.activityLevel ? [input.activityLevel] : []), ...(activityQuery ? [`%${activityQuery}%`] : [])],
      ),
      db.query<any>(
        `SELECT id, level, reason, draft_id, created_at FROM campaign_run_journal
          WHERE campaign_id = $1 ${input.activityLevel ? "AND level = $2" : ""}
          ${activityQuery ? `AND reason ILIKE $${input.activityLevel ? 3 : 2}` : ""}
          ORDER BY created_at DESC, id DESC LIMIT $${(input.activityLevel ? 2 : 1) + (activityQuery ? 1 : 0) + 1}
          OFFSET $${(input.activityLevel ? 2 : 1) + (activityQuery ? 1 : 0) + 2}`,
        [...[campaignId, ...(input.activityLevel ? [input.activityLevel] : []), ...(activityQuery ? [`%${activityQuery}%`] : [])], activityLimit, activityOffset],
      ),
      getLatestCampaignRunnerTick(),
      getCampaignExecutionTelemetry(campaignId, {
        eventLimit,
        eventOffset,
        attemptLimit,
        attemptOffset,
        runLimit,
        runOffset,
      }),
      db.query<any>(`SELECT sender_email, count(*)::int attempts,
          count(*) FILTER (WHERE status='accepted')::int accepted,
          count(*) FILTER (WHERE status IN ('failed','bounced'))::int failed,
          count(*) FILTER (WHERE status='uncertain')::int uncertain
        FROM campaign_send_attempts WHERE campaign_id=$1 AND sender_email IS NOT NULL
        GROUP BY sender_email ORDER BY sender_email ASC LIMIT 100`, [campaignId]),
      db.query<any>(`SELECT count(*)::int completed_runs,
          count(*) FILTER (WHERE status='succeeded')::int succeeded,
          count(*) FILTER (WHERE status='partial')::int partial,
          count(*) FILTER (WHERE status IN ('failed','interrupted'))::int failed,
          max(finished_at) AS latest_finished_at
        FROM (SELECT r.status,r.finished_at FROM campaign_execution_runs r
          WHERE r.campaign_id=$1 OR EXISTS (SELECT 1 FROM campaign_execution_run_campaigns rc WHERE rc.run_id=r.id AND rc.campaign_id=$1)
          ORDER BY r.started_at DESC,r.id DESC LIMIT 100) recent`, [campaignId]),
    ]);

  const counts = summarizeCampaignExecutionOutcomes(summaryRows.rows);
  const profile = {
    id: row.account_id,
    name: row.profile_name,
    provider: row.provider,
    emailAddress: row.email_address,
    fromName: row.from_name,
    replyTo: row.reply_to ?? null,
    status: row.profile_status,
    dailySendLimit: Number(row.daily_send_limit),
    minIntervalSeconds: Number(row.min_interval_seconds),
    lastCheckedAt: iso(row.last_checked_at),
  };
  const map = (item: any) => mapItem(item, profile);
  const activityRows: CampaignJournalEntry[] = journalResult.rows.map((entry) => ({
    id: entry.id,
    level: entry.level,
    reason: safeStoredText(entry.reason) ?? "Recorded campaign event.",
    draftId: entry.draft_id ?? null,
    createdAt: iso(entry.created_at) ?? "",
  }));

  return {
    asOf: new Date().toISOString(),
    campaign: {
      id: row.id,
      name: row.name,
      status: row.status,
      accountEmail: row.email_address,
      createdAt: iso(row.created_at) ?? "",
      scheduledAt: iso(row.scheduled_at),
      actualStartedAt: iso(row.actual_started_at),
      completedAt: iso(row.completed_at),
      lastActivityAt: iso(row.last_activity_at),
      perMinuteCap:
        row.per_minute_cap === null || row.per_minute_cap === undefined
          ? null
          : Number(row.per_minute_cap),
      dailySendLimitSnapshot: Number(row.daily_send_limit_snapshot),
      minIntervalSnapshot: Number(row.min_interval_snapshot),
      lastError: safeStoredText(row.last_error),
    },
    summary: counts,
    senderProfile: profile,
    currentItem: currentResult.rows[0] ? map(currentResult.rows[0]) : null,
    items: {
      limit,
      offset,
      total: Number(itemsCount.rows[0]?.count ?? 0),
      rows: itemsResult.rows.map(map),
    },
    activity: {
      limit: activityLimit,
      offset: activityOffset,
      total: Number(journalCount.rows[0]?.count ?? 0),
      rows: activityRows,
    },
    senderCounts: senderRows.rows.map((r: any) => ({ senderEmail: r.sender_email, attempts: Number(r.attempts), accepted: Number(r.accepted), failed: Number(r.failed), uncertain: Number(r.uncertain) })),
    completionSummary: {
      completedRuns: Number(completionRows.rows[0]?.completed_runs ?? 0),
      succeeded: Number(completionRows.rows[0]?.succeeded ?? 0),
      partial: Number(completionRows.rows[0]?.partial ?? 0),
      failed: Number(completionRows.rows[0]?.failed ?? 0),
      latestFinishedAt: iso(completionRows.rows[0]?.latest_finished_at),
    },
    latestCronRequest,
    telemetry,
    workerHealthAvailable: false,
  };
}
