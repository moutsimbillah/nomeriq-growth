"use client";

import { useEffect, useMemo, useState } from "react";
import { Activity, LoaderCircle, RefreshCw } from "lucide-react";
import { apiRequest } from "./client-ui";
import { CampaignOutcomeSummary } from "./campaign-ui";
import { useWorkspaceTimezone } from "./workspace-timezone";
import { formatDateTime, relativeTime } from "@/lib/utils";
import type {
  CampaignExecutionData,
  CampaignExecutionItem,
  CampaignExecutionStatusFilter,
  CampaignJournalLevel,
} from "@/lib/services/campaign-execution";

const OUTCOME_LABEL: Record<CampaignExecutionItem["outcome"], string> = {
  queued: "Queued",
  processing: "Marked sending",
  accepted: "SMTP accepted",
  sandbox: "Sandbox — not sent",
  uncertain: "Delivery uncertain",
  bounced: "Bounced",
  failed: "Failed",
  skipped: "Skipped",
  unclassified: "No delivery record",
};

const OUTCOME_TONE: Record<CampaignExecutionItem["outcome"], string> = {
  queued: "border-line bg-white text-muted",
  processing: "border-forest/20 bg-lime/20 text-forest",
  accepted: "border-forest/20 bg-lime/20 text-forest",
  sandbox: "border-line bg-white text-muted",
  uncertain: "border-amber/30 bg-amber/[0.08] text-amber",
  bounced: "border-rust/20 bg-rust/[0.06] text-rust",
  failed: "border-rust/20 bg-rust/[0.06] text-rust",
  skipped: "border-amber/20 bg-amber/[0.06] text-amber",
  unclassified: "border-line bg-white text-faint",
};

const STATUS_OPTIONS: Array<[CampaignExecutionStatusFilter, string]> = [
  ["queued", "Queued"],
  ["processing", "Marked sending"],
  ["accepted", "SMTP accepted"],
  ["sandbox", "Sandbox"],
  ["uncertain", "Uncertain"],
  ["bounced", "Bounced"],
  ["failed", "Failed"],
  ["skipped", "Skipped"],
  ["unclassified", "No delivery record"],
];

const JOURNAL_OPTIONS: Array<[CampaignJournalLevel, string]> = [
  ["item_skipped", "Skipped item"],
  ["system_failure", "System failure"],
  ["paused", "Paused"],
  ["resumed", "Resumed"],
  ["completed", "Completed"],
  ["auto_started", "Auto-started"],
  ["auto_start_held", "Auto-start held"],
];

function formatMaybeDate(value: string | null, timezone: string): string {
  return value ? formatDateTime(value, timezone) : "Not recorded";
}

function csvCell(value: string): string {
  const safe = /^\s*[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

function journalPageCsv(rows: CampaignExecutionData["activity"]["rows"]): string {
  return [
    ["id", "level", "reason", "createdAt"].map(csvCell).join(","),
    ...rows.map((row) => [row.id, row.level, row.reason, row.createdAt].map(csvCell).join(",")),
  ].join(String.fromCharCode(13, 10));
}

function ExecutionItem({ item, timezone }: { item: CampaignExecutionItem; timezone: string }) {
  return (
    <details className="rounded-xl border border-line bg-white/50 px-3 py-2.5">
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2">
        <span className="min-w-0">
          <span className="mr-2 text-12 font-semibold text-faint">#{item.sequence}</span>
          <span className="text-13 font-semibold text-ink">{item.businessName}</span>
          {item.recipientEmail && <span className="ml-2 break-all text-12 text-muted">{item.recipientEmail}</span>}
        </span>
        <span
          data-execution-outcome={item.outcome}
          className={`badge shrink-0 ${OUTCOME_TONE[item.outcome]}`}
        >
          {OUTCOME_LABEL[item.outcome]}
        </span>
      </summary>
      <div className="mt-3 grid gap-3 border-t border-line pt-3 lg:grid-cols-2">
        <div className="min-w-0 space-y-1 text-12 leading-5 text-muted">
          <p>
            <strong className="text-ink">Recipient source:</strong>{" "}
            {item.recipientSource === "submitted_message"
              ? "submitted message snapshot"
              : item.recipientSource === "draft_fallback"
                ? "draft address (submitted message had no recipient snapshot)"
                : "draft address; no submitted-message snapshot"}
          </p>
          <p>
            <strong className="text-ink">
              {item.senderIdentitySource === "submitted_message" ? "Submitted sender:" : "Current sender profile:"}
            </strong>{" "}
            {item.senderName} &lt;{item.senderEmail}&gt;
          </p>
          <p>
            <strong className="text-ink">Current reply-to setting:</strong>{" "}
            {item.configuredReplyTo || "Not configured"} <span className="text-faint">(not a submitted snapshot)</span>
          </p>
          <p><strong className="text-ink">Email type:</strong> {item.emailType}</p>
          <p><strong className="text-ink">Item status:</strong> {item.itemStatus}</p>
          <p><strong className="text-ink">Delivery record:</strong> {item.deliveryStatus ?? "None"}</p>
          {item.sendStartedAt && <p><strong className="text-ink">Send ledger started:</strong> {formatMaybeDate(item.sendStartedAt, timezone)}</p>}
          {item.outcomeRecordedAt && <p><strong className="text-ink">Outcome recorded:</strong> {formatMaybeDate(item.outcomeRecordedAt, timezone)}</p>}
          {item.actualSentAt && <p><strong className="text-ink">Message timestamp:</strong> {formatMaybeDate(item.actualSentAt, timezone)}</p>}
          {item.lastActivityAt && <p><strong className="text-ink">Item activity:</strong> {relativeTime(item.lastActivityAt)}</p>}
          {item.messageId && <p className="break-all"><strong className="text-ink">Message ID:</strong> {item.messageId}</p>}
          <div className="mt-2 rounded-lg border border-line px-2 py-2">
            <strong className="text-ink">Persisted attempts ({item.attemptCount})</strong>
            {item.attempts.length > 0 ? <ul className="mt-1 space-y-2">{item.attempts.map((attempt) => <li key={attempt.id} className="border-t border-line pt-1">
              <span className="font-semibold">Attempt {attempt.attemptNumber} · {attempt.status}</span>
              <p>{attempt.senderName ?? "Unknown sender"} &lt;{attempt.senderEmail ?? "unknown sender address"}&gt; → {attempt.recipientEmail}</p>
              <p>{formatMaybeDate(attempt.startedAt, timezone)}{attempt.finishedAt ? ` · finished ${formatMaybeDate(attempt.finishedAt, timezone)}` : ""}</p>
              {attempt.messageId && <p className="break-all">Message ID: {attempt.messageId}</p>}
              {(attempt.errorCode || attempt.errorSummary) && <p className="text-rust">{attempt.errorCode ?? "Attempt error"}{attempt.errorSummary ? `: ${attempt.errorSummary}` : ""}</p>}
              {attempt.retryReason && <p>Retry reason: {attempt.retryReason}</p>}
            </li>)}</ul> : <p className="text-faint">No persisted attempt records.</p>}
            {item.attemptCount > item.attempts.length && <p className="mt-1 text-faint">Showing the latest {item.attempts.length} of {item.attemptCount} persisted attempts.</p>}
          </div>
          {item.failureReason && (
            <p className="rounded-lg border border-rust/15 bg-rust/[0.04] px-2 py-1 text-rust">
              {item.failureReason}
            </p>
          )}
          {(item.outcome === "failed" || item.outcome === "skipped")
            && !item.failureReason
            && !item.attempts.some((attempt) => attempt.errorCode || attempt.errorSummary || attempt.retryReason) && (
            <p className="text-faint">No source-backed reason is recorded for this outcome.</p>
          )}
          {item.outcome === "accepted" && (
            <p className="text-forest">The SMTP server accepted this message; inbox delivery is not confirmed.</p>
          )}
          {item.outcome === "sandbox" && <p>Sandbox mode recorded this result; no real email was sent.</p>}
          {item.outcome === "uncertain" && (
            <p className="rounded-lg border border-amber/20 bg-amber/[0.06] px-2 py-1 text-amber">
              Delivery is uncertain. Check the mailbox/provider before any retry; this panel does not retry it.
            </p>
          )}
          {item.outcome === "bounced" && <p className="text-rust">A bounce is recorded for this submitted message.</p>}
          {!item.attemptHistoryAvailable && (
            <p className="text-faint">Per-attempt history is not stored; no retry count is inferred.</p>
          )}
        </div>
        <div className="min-w-0 space-y-2">
          <div>
            <p className="label">{item.contentIsSubmittedSnapshot ? "Submitted subject snapshot" : "Current draft subject"}</p>
            <p className="break-words text-12 font-semibold text-ink">{item.subject || "(empty)"}</p>
          </div>
          <div>
            <p className="label">{item.contentIsSubmittedSnapshot ? "Submitted body snapshot" : "Current draft body"}</p>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-panel px-2.5 py-2 text-12 leading-5 text-ink">
              {item.body || "(empty)"}
            </pre>
          </div>
        </div>
      </div>
    </details>
  );
}

function tickDescription(data: CampaignExecutionData): string {
  const tick = data.latestCronRequest;
  if (!tick) return "No cron request has been recorded yet.";
  if (tick.outcome === "running") {
    return "The latest request has no finish record. It may still be running or may have been interrupted.";
  }
  if (tick.outcome === "partial") return "The latest request finished with one or more campaign-run errors.";
  if (tick.outcome === "failed") return "The latest request failed before its full result was recorded.";
  return "The latest request finished without campaign-run errors; recipient delivery is shown in the item records below.";
}

function runtimeStatus(data: CampaignExecutionData): string {
  const state = data.telemetry?.state;
  if (data.campaign.status === "paused") return "paused";
  if (data.campaign.status === "cancelled") return "cancelled";
  if (data.campaign.status === "completed") return "completed";
  if (data.campaign.status === "approved" && data.campaign.scheduledAt && Date.parse(data.campaign.scheduledAt) > Date.now()) return "scheduled";
  if (state?.status === "running" || state?.status === "processing") {
    return state.leaseExpiresAt && Date.parse(state.leaseExpiresAt) < Date.now() ? "stalled" : "processing";
  }
  if (["failed", "partial", "interrupted"].includes(state?.status ?? "")) return state!.status;
  if (["waiting", "succeeded"].includes(state?.status ?? "") || data.campaign.status === "scheduled") return data.campaign.status === "scheduled" ? "scheduled" : "waiting";
  return "unknown";
}

function executionRunSummary(summary: Record<string, unknown> | null): string | null {
  if (!summary) return null;
  const fields: Array<[string, string]> = [
    ["campaignsRan", "campaigns"],
    ["campaignsFailed", "campaign errors"],
    ["sent", "sent"],
    ["failed", "failed"],
    ["skipped", "skipped"],
    ["campaignItemsSent", "items sent"],
    ["campaignItemsFailed", "items failed"],
    ["campaignItemsSkipped", "items skipped"],
  ];
  const parts = fields.flatMap(([key, label]) => typeof summary[key] === "number" ? [`${label}: ${summary[key]}`] : []);
  return parts.length ? parts.join(" · ") : null;
}

export function CampaignExecutionCenter({ campaignId }: { campaignId: string }) {
  const timezone = useWorkspaceTimezone();
  const [data, setData] = useState<CampaignExecutionData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<CampaignExecutionStatusFilter | "all">("all");
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [activityLevel, setActivityLevel] = useState<CampaignJournalLevel | "all">("all");
  const [sender, setSender] = useState("");
  const [prospect, setProspect] = useState("");
  const [emailType, setEmailType] = useState("");
  const [reason, setReason] = useState("");
  const [sort, setSort] = useState("position");
  const [direction, setDirection] = useState("asc");
  const [activityQueryInput, setActivityQueryInput] = useState("");
  const [activityQuery, setActivityQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [activityOffset, setActivityOffset] = useState(0);
  const [eventOffset, setEventOffset] = useState(0);
  const [attemptOffset, setAttemptOffset] = useState(0);
  const [runOffset, setRunOffset] = useState(0);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [serviceHealth, setServiceHealth] = useState<{ ok: boolean; database: "reachable" | "unreachable" | "unknown"; observedAt: string | null } | null>(null);
  const [serviceHealthError, setServiceHealthError] = useState(false);

  useEffect(() => {
    let active = true;
    let inFlight = false;
    const refreshHealth = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      try {
        const response = await fetch("/api/health", { cache: "no-store" });
        const payload = await response.json() as Record<string, unknown>;
        const database = payload.database === "reachable" || payload.database === "unreachable" ? payload.database : "unknown";
        if (database === "unknown") throw new Error("Health response did not include database reachability.");
        if (active) {
          setServiceHealth({ ok: payload.ok === true && response.ok, database, observedAt: typeof payload.timestamp === "string" ? payload.timestamp : null });
          setServiceHealthError(false);
        }
      } catch {
        if (active) setServiceHealthError(true);
      } finally {
        inFlight = false;
      }
    };
    void refreshHealth();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshHealth();
    }, 30_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [refreshVersion]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(queryInput.trim());
      setOffset(0);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  useEffect(() => {
    const timer = window.setTimeout(() => { setActivityQuery(activityQueryInput.trim()); setActivityOffset(0); }, 250);
    return () => window.clearTimeout(timer);
  }, [activityQueryInput]);

  const requestPath = useMemo(() => {
    const params = new URLSearchParams({ limit: "25", offset: String(offset), activityLimit: "10", activityOffset: String(activityOffset), eventLimit: "25", eventOffset: String(eventOffset), attemptLimit: "25", attemptOffset: String(attemptOffset), runLimit: "25", runOffset: String(runOffset) });
    if (status !== "all") params.set("status", status);
    if (query) params.set("query", query);
    if (activityLevel !== "all") params.set("activityLevel", activityLevel);
    if (sender) params.set("sender", sender);
    if (prospect) params.set("prospect", prospect);
    if (emailType) params.set("type", emailType);
    if (reason) params.set("reason", reason);
    if (activityQuery) params.set("activityQuery", activityQuery);
    params.set("sort", sort); params.set("direction", direction);
    return `/api/campaigns/${campaignId}/execution?${params.toString()}`;
  }, [campaignId, offset, activityOffset, eventOffset, attemptOffset, runOffset, status, query, activityLevel, sender, prospect, emailType, reason, activityQuery, sort, direction]);

  useEffect(() => {
    let active = true;
    let inFlight = false;
    const refresh = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      setLoading(true);
      try {
        const next = (await apiRequest(requestPath, { method: "GET" })) as CampaignExecutionData;
        if (active) {
          setData(next);
          setError(null);
        }
      } catch (caught) {
        if (active) setError(caught instanceof Error ? caught.message : "Could not load persisted campaign activity.");
      } finally {
        inFlight = false;
        if (active) setLoading(false);
      }
    };
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 5_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [requestPath, refreshVersion]);

  const summary = data?.summary;
  const tick = data?.latestCronRequest;
  const canPrev = offset > 0;
  const canNext = data ? offset + data.items.limit < data.items.total : false;
  const canPrevActivity = activityOffset > 0;
  const canNextActivity = data ? activityOffset + data.activity.limit < data.activity.total : false;
  const telemetry = data?.telemetry;
  const canNextEvents = telemetry ? eventOffset + telemetry.events.limit < telemetry.events.total : false;
  const canNextAttempts = telemetry ? attemptOffset + telemetry.attempts.limit < telemetry.attempts.total : false;
  const canNextRuns = telemetry ? runOffset + telemetry.runs.limit < telemetry.runs.total : false;

  return (
    <section aria-label="Campaign execution details" className="mt-3 rounded-2xl border border-line bg-panel/60 p-3 sm:p-4">
      <nav aria-label="Campaign execution sections" className="mb-3 flex flex-wrap gap-2 text-12">{[["overview","Overview"],["live","Live status"],["recipients","Recipients"],["senders","Senders"],["logs","Logs"],["report","Report"]].map(([id,label]) => <a key={id} className="btn-secondary btn-xs" href={`#cec-${id}`}>{label}</a>)}</nav>
      <div id="cec-overview" className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-13 font-bold text-ink"><Activity size={14} /> Persisted execution details</h3>
          <p className="mt-0.5 text-12 leading-4 text-faint">Recipient outcomes and journal records come from the database, not simulated activity.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {data && <span className="text-12 text-faint">Snapshot {formatDateTime(data.asOf, timezone)}</span>}
          <button type="button" className="btn-secondary btn-xs" onClick={() => setRefreshVersion((value) => value + 1)} disabled={loading}>
            {loading ? <LoaderCircle size={11} className="spin" /> : <RefreshCw size={11} />} Refresh
          </button>
        </div>
      </div>

      {error && <div role="alert" className="mt-3 rounded-lg border border-rust/20 bg-rust/[0.05] px-3 py-2 text-12 text-rust">{error}</div>}
      {!data && loading && <div className="mt-3 flex items-center gap-2 text-12 text-muted"><LoaderCircle size={13} className="spin" /> Loading saved execution records…</div>}

      {data && (
        <div className="mt-3 space-y-4">
          <div id="cec-live" className="rounded-xl border border-line bg-white/50 p-3" aria-label="Execution runtime telemetry">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-12 font-bold text-ink">Execution runtime</h4>
              <span data-runtime-status={runtimeStatus(data)} className="badge border-line bg-white text-ink">{runtimeStatus(data)}</span>
            </div>
            {error && <p className="mt-2 text-12 text-rust">API disconnected; showing the last saved snapshot, which may be stale.</p>}
            {!error && loading && <p className="mt-2 text-12 text-faint">Refreshing persisted snapshot…</p>}
            <div className="mt-2 grid gap-x-4 gap-y-1 text-12 text-muted sm:grid-cols-2">
              <p><strong className="text-ink">Persisted stage:</strong> {telemetry?.state?.currentStage ?? "Not recorded"}</p>
              <p><strong className="text-ink">Persisted action:</strong> {telemetry?.state?.currentAction ?? "Not recorded"}</p>
              <p><strong className="text-ink">Elapsed campaign time:</strong> {data.campaign.actualStartedAt ? `${Math.max(0, Math.floor(((Date.parse(data.campaign.completedAt ?? data.asOf) - Date.parse(data.campaign.actualStartedAt)) / 60_000)))} min${data.campaign.completedAt ? " (completed)" : " (so far)"}` : "Not recorded"}</p>
              <p><strong className="text-ink">Configured sending limits:</strong> daily {data.campaign.dailySendLimitSnapshot} · minimum interval {data.campaign.minIntervalSnapshot}s · per-minute {data.campaign.perMinuteCap ?? "No cap"}</p>
              <p><strong className="text-ink">Current recipient / sender:</strong> {data.currentItem?.recipientEmail ?? "Not recorded"} / {data.currentItem?.senderEmail ?? "Not recorded"}</p>
              <p><strong className="text-ink">Waiting reason:</strong> {telemetry?.state?.waitingReason ?? "None recorded"}{telemetry?.state?.waitingReasonCode ? ` (${telemetry.state.waitingReasonCode})` : ""}</p><p><strong className="text-ink">Next permitted time:</strong> {formatMaybeDate(telemetry?.state?.nextExpectedAt ?? null, timezone)}</p>
              <p><strong className="text-ink">Next action:</strong> {telemetry?.state?.nextAction ?? "Not recorded"}{telemetry?.state?.nextExpectedAt ? ` · ${formatMaybeDate(telemetry.state.nextExpectedAt, timezone)}` : ""}</p>
              <p><strong className="text-ink">Last success / activity:</strong> {formatMaybeDate(telemetry?.state?.lastSuccessfulAt ?? null, timezone)} / {formatMaybeDate(telemetry?.state?.lastActivityAt ?? null, timezone)}</p>
              <p><strong className="text-ink">Heartbeat / lease:</strong> {formatMaybeDate(telemetry?.state?.heartbeatAt ?? null, timezone)} / {formatMaybeDate(telemetry?.state?.leaseExpiresAt ?? null, timezone)}</p>
              <p><strong className="text-ink">Latest invocation:</strong> {telemetry?.latestRun ? `${telemetry.latestRun.source} · ${telemetry.latestRun.status} · ${formatMaybeDate(telemetry.latestRun.startedAt, timezone)}` : "No invocation recorded"}</p>
                  <p><strong className="text-ink">API / database health:</strong> {serviceHealth ? `${serviceHealth.ok ? "healthy" : "degraded"}; database ${serviceHealth.database}${serviceHealth.observedAt ? ` · observed ${formatMaybeDate(serviceHealth.observedAt, timezone)}` : ""}` : serviceHealthError ? "health endpoint unavailable" : "checking…"}</p>
                  {telemetry?.latestRun?.errorSummary && <p className="text-rust">{telemetry.latestRun.errorCode ?? "Run error"}: {telemetry.latestRun.errorSummary}</p>}
                </div>
                <p className="mt-2 rounded-lg border border-amber/20 bg-amber/[0.05] px-2 py-1 text-12 text-muted">The health endpoint proves only that the application API and database responded at the observed time; it does not prove campaign worker health or scheduler cadence. Those remain unknown when worker health is unavailable.</p>
          </div>

          {telemetry && <div className="rounded-xl border border-line bg-white/50 p-3">
            <h4 className="text-12 font-bold text-ink">Execution run history ({telemetry.runs.total})</h4>
            <p className="mt-1 text-12 text-faint">A cron invocation may cover multiple campaigns; this history shows persisted run records, not scheduler cadence.</p>
            <ul className="mt-2 space-y-2">{telemetry.runs.rows.map((run: any) => {
              const stale = run.status === "running" && run.leaseExpiresAt && Date.parse(run.leaseExpiresAt) < Date.now();
              const runStatus = stale ? "stalled" : run.status;
              const summaryText = executionRunSummary(run.summary);
              return <li key={run.id} className="rounded-lg border border-line px-2 py-1 text-12">
                <strong>{run.source} · {runStatus}</strong> · Started {formatMaybeDate(run.startedAt, timezone)}{run.finishedAt ? ` · finished ${formatMaybeDate(run.finishedAt, timezone)}` : ""}
                {summaryText && <p className="text-muted">{summaryText}</p>}
                {run.errorSummary && <p className="text-rust">{run.errorCode ?? "Run error"}: {run.errorSummary}</p>}
              </li>;
            })}</ul>
            <div className="mt-2 flex justify-between text-12"><button className="btn-secondary btn-xs" disabled={runOffset === 0} onClick={() => setRunOffset((v) => Math.max(0, v - 25))}>Previous runs</button><button className="btn-secondary btn-xs" disabled={!canNextRuns} onClick={() => setRunOffset((v) => v + 25)}>Next runs</button></div>
          </div>}

          {telemetry && <div className="grid gap-3 xl:grid-cols-2">
            <div className="rounded-xl border border-line bg-white/50 p-3">
              <h4 className="text-12 font-bold text-ink">Persistent event timeline ({telemetry.events.total})</h4>
              <ul className="mt-2 space-y-2">{telemetry.events.rows.map((event: any) => <li key={event.id} className="rounded-lg border border-line px-2 py-1 text-12"><strong>{event.eventType}</strong> · {event.stage ?? "stage unknown"} / {event.action ?? "action unknown"} · {event.reason ?? "No reason recorded"}{event.nextExpectedAt && <span> · Next permitted: {formatMaybeDate(event.nextExpectedAt, timezone)}</span>} <time className="text-faint">{formatMaybeDate(event.occurredAt, timezone)}</time></li>)}</ul>
              <div className="mt-2 flex justify-between text-12"><button className="btn-secondary btn-xs" disabled={eventOffset === 0} onClick={() => setEventOffset((v) => Math.max(0, v - 25))}>Previous events</button><button className="btn-secondary btn-xs" disabled={!canNextEvents} onClick={() => setEventOffset((v) => v + 25)}>Next events</button></div>
            </div>
            <div className="rounded-xl border border-line bg-white/50 p-3">
              <h4 className="text-12 font-bold text-ink">Email send attempts ({telemetry.attempts.total})</h4>
              <ul className="mt-2 space-y-2">{telemetry.attempts.rows.map((attempt: any) => <li key={attempt.id} className="rounded-lg border border-line px-2 py-1 text-12"><strong>Attempt {attempt.attemptNumber} · {attempt.status}</strong> · {attempt.senderName} &lt;{attempt.senderEmail}&gt; → {attempt.recipientEmail}<br />Message ID: {attempt.messageId ?? "Not recorded"} · {attempt.smtpResponse ?? attempt.errorSummary ?? "No response/error recorded"}{attempt.retryReason ? ` · Retry: ${attempt.retryReason}` : ""}</li>)}</ul>
              <div className="mt-2 flex justify-between text-12"><button className="btn-secondary btn-xs" disabled={attemptOffset === 0} onClick={() => setAttemptOffset((v) => Math.max(0, v - 25))}>Previous attempts</button><button className="btn-secondary btn-xs" disabled={!canNextAttempts} onClick={() => setAttemptOffset((v) => v + 25)}>Next attempts</button></div>
            </div>
          </div>}

          <div id="cec-report" className="grid gap-3 xl:grid-cols-[1fr_1fr]">
            <div id="cec-senders" className="rounded-xl border border-line bg-white/50 p-3"><h4 className="text-12 font-bold text-ink">Sender counts</h4><ul className="mt-2 space-y-1 text-12">{data.senderCounts.map(row => <li key={row.senderEmail}>{row.senderEmail}: {row.attempts} attempts · {row.accepted} accepted · {row.failed} failed · {row.uncertain} uncertain</li>)}</ul>{data.senderCounts.length === 0 && <p className="text-12 text-muted">No sender attempts recorded.</p>}</div>
            <div className="rounded-xl border border-line bg-white/50 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-12 font-bold text-ink">Recipient outcomes</h4>
                <span className="text-12 text-faint">Campaign status: {data.campaign.status}</span>
              </div>
            <div className="mt-2"><CampaignOutcomeSummary counts={data.summary} compact /></div>
              <p className="mt-2 text-12 text-muted">Completion (latest 100 persisted runs): {data.completionSummary.completedRuns} completed runs · {data.completionSummary.succeeded} succeeded · {data.completionSummary.partial} partial · {data.completionSummary.failed} failed · latest finished {formatMaybeDate(data.completionSummary.latestFinishedAt, timezone)}</p>
              {data.campaign.lastError && (
                <p className="mt-2 rounded-lg border border-rust/15 bg-rust/[0.04] px-2 py-1 text-12 text-rust">
                  A campaign-level error is recorded; raw server/provider text is omitted here.
                </p>
              )}
            </div>

            <div className="rounded-xl border border-line bg-white/50 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-12 font-bold text-ink">Latest cron request</h4>
                {tick && <span className={`badge ${tick.outcome === "failed" ? OUTCOME_TONE.failed : tick.outcome === "partial" ? OUTCOME_TONE.uncertain : tick.outcome === "running" ? OUTCOME_TONE.processing : OUTCOME_TONE.accepted}`}>{tick.outcome}</span>}
              </div>
              <p className="mt-1 text-12 leading-5 text-muted">{tickDescription(data)}</p>
              {tick && <p className="mt-1 text-12 text-faint">Started {formatMaybeDate(tick.startedAt, timezone)}{tick.finishedAt ? ` · finished ${formatMaybeDate(tick.finishedAt, timezone)}` : ""}</p>}
              {tick && <p className="mt-2 text-12 text-muted">Campaign runs: {tick.campaignsRan} · errors: {tick.campaignsFailed} · auto-started: {tick.campaignsAutoStarted} · held overdue: {tick.campaignsHeldOverdue}</p>}
              {tick?.errorSummary && <p className="mt-1 text-12 text-rust">{tick.errorSummary}</p>}
              <p className="mt-2 rounded-lg border border-amber/20 bg-amber/[0.05] px-2 py-1.5 text-12 leading-4 text-muted">
                This is the latest application request only, not worker health. Scheduler installation, cadence, future ticks, process uptime, and overlapping requests are unknown. The five-second timer is display polling, not send cadence.
              </p>
            </div>
          </div>

          <div className="rounded-xl border border-line bg-white/50 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-12 font-bold text-ink">Persisted item marked sending</h4>
              {data.currentItem && <span className="text-12 text-faint">Last item update {relativeTime(data.currentItem.lastActivityAt)}</span>}
            </div>
            {data.currentItem ? (
              <div className="mt-2 rounded-lg border border-forest/15 bg-lime/[0.08] px-3 py-2 text-12 text-ink">
                <strong>{data.currentItem.businessName}</strong>{data.currentItem.recipientEmail ? ` · ${data.currentItem.recipientEmail}` : ""}
                <span className="ml-2 badge border-forest/20 bg-white text-forest">Persisted status: sending</span>
                <p className="mt-1 text-12 text-muted">A saved `sending` state is not proof of a live worker or an active SMTP attempt.</p>
              </div>
            ) : <p className="mt-2 text-12 text-muted">No recipient item is currently persisted with a sending status.</p>}
          </div>

          <div id="cec-recipients" className="space-y-3">
            <div className="flex flex-wrap items-end gap-2">
              <label className="min-w-[190px] flex-1">
                <span className="label">Find recipient or business</span>
                <input className="input w-full" value={queryInput} onChange={(event) => setQueryInput(event.target.value)} placeholder="Search saved recipient records" />
              </label>
              <label>
                <span className="label">Outcome</span>
                <select className="input" value={status} onChange={(event) => { setStatus(event.target.value as CampaignExecutionStatusFilter | "all"); setOffset(0); }}>
                  <option value="all">All outcomes</option>
                  {STATUS_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
              <input aria-label="Sender filter" className="input" placeholder="Sender" value={sender} onChange={e => {setSender(e.target.value);setOffset(0);}} /><input aria-label="Prospect filter" className="input" placeholder="Prospect" value={prospect} onChange={e => {setProspect(e.target.value);setOffset(0);}} /><input aria-label="Email type filter" className="input" placeholder="Email type" value={emailType} onChange={e => {setEmailType(e.target.value);setOffset(0);}} /><input aria-label="Reason filter" className="input" placeholder="Reason" value={reason} onChange={e => {setReason(e.target.value);setOffset(0);}} /><select aria-label="Sort recipients" className="input" value={sort} onChange={e => setSort(e.target.value)}>{["position","businessName","sender","type","reason","status","lastActivity"].map(v => <option key={v}>{v}</option>)}</select><select aria-label="Sort direction" className="input" value={direction} onChange={e => setDirection(e.target.value)}><option value="asc">Ascending</option><option value="desc">Descending</option></select><span className="text-12 text-faint">Per-item attempts and sender provenance are persisted below.</span>
            </div>

            <div className="space-y-2">
              {data.items.rows.map((item) => <ExecutionItem key={item.id} item={item} timezone={timezone} />)}
              {data.items.rows.length === 0 && <p className="rounded-lg border border-line px-3 py-4 text-12 text-muted">No persisted recipient rows match these filters.</p>}
              <div className="flex flex-wrap items-center justify-between gap-2 text-12 text-muted">
                <span>{data.items.total === 0 ? 0 : offset + 1}–{Math.min(offset + data.items.rows.length, data.items.total)} of {data.items.total} matching items</span>
                <div className="flex gap-2">
                  <button type="button" className="btn-secondary btn-xs" disabled={!canPrev} onClick={() => setOffset((value) => Math.max(0, value - 25))}>Previous</button>
                  <button type="button" className="btn-secondary btn-xs" disabled={!canNext} onClick={() => setOffset((value) => value + 25)}>Next</button>
                </div>
              </div>
            </div>
          </div>

          <div id="cec-logs" className="border-t border-line pt-3">
            <div className="flex flex-wrap items-end justify-between gap-2">
              <div>
                <h4 className="text-12 font-bold text-ink">Campaign run journal</h4>
                  <p className="text-12 text-faint">Campaign-level events from the existing journal; this is not a send-attempt history.</p>
                </div>
                <label className="min-w-[180px] flex-1"><span className="label">Search journal</span><input className="input w-full" value={activityQueryInput} onChange={e => setActivityQueryInput(e.target.value)} placeholder="Search journal" /></label>
                <button type="button" className="btn-secondary btn-xs" disabled={data.activity.rows.length === 0} onClick={() => {
                  const blob = new Blob([journalPageCsv(data.activity.rows)], { type: "text/csv;charset=utf-8" });
                  const url = URL.createObjectURL(blob);
                  const link = document.createElement("a");
                  link.href = url;
                  link.download = `campaign-${campaignId}-journal-page-${Math.floor(activityOffset / 10) + 1}.csv`;
                  link.click();
                  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
                }}>Export current page</button>
              <label>
                <span className="label">Event type</span>
                <select className="input" value={activityLevel} onChange={(event) => { setActivityLevel(event.target.value as CampaignJournalLevel | "all"); setActivityOffset(0); }}>
                  <option value="all">All events</option>
                  {JOURNAL_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
            </div>
            <ul className="mt-2 space-y-2">
              {data.activity.rows.map((entry) => (
                <li key={entry.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-lg border border-line px-3 py-2 text-12">
                  <span className="min-w-0"><strong className="mr-2 text-ink">{entry.level.replaceAll("_", " ")}</strong><span className="text-muted">{entry.reason}</span></span>
                  <time className="shrink-0 text-12 text-faint">{formatMaybeDate(entry.createdAt, timezone)}</time>
                </li>
              ))}
              {data.activity.rows.length === 0 && <li className="text-12 text-muted">No journal events match this filter.</li>}
            </ul>
            <p className="mt-1 text-12 text-faint">Export includes only the currently loaded filtered page; unsaved or unrequested journal rows are not included.</p>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-12 text-muted">
              <span>{data.activity.total === 0 ? 0 : activityOffset + 1}–{Math.min(activityOffset + data.activity.rows.length, data.activity.total)} of {data.activity.total} events</span>
              <div className="flex gap-2">
                <button type="button" className="btn-secondary btn-xs" disabled={!canPrevActivity} onClick={() => setActivityOffset((value) => Math.max(0, value - 10))}>Previous events</button>
                <button type="button" className="btn-secondary btn-xs" disabled={!canNextActivity} onClick={() => setActivityOffset((value) => value + 10)}>Next events</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {data && summary && <div className="sr-only" aria-live="polite">{summary.total} persisted campaign recipient rows.</div>}
    </section>
  );
}
