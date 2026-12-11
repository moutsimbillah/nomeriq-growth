import { getDb } from "@/lib/db/client";
import { getProspect, saveProspect, checkDuplicate } from "@/lib/services/prospects";
import { getLeadModel } from "@/lib/services/lead-model";
import { isQualifiedTargetModel } from "@/lib/leads/qualified-target";
import { generateDraftForProspect } from "@/lib/services/drafts";
import { getProductTruth, getWorkspaceSettings } from "@/lib/services/settings";
import {
  claimPendingCandidates,
  recordDiscoveredCandidates,
  releaseCandidateClaim,
  requeueExpiredCandidates,
  setCandidateResult,
  expireStaleClaims,
  candidateDisplayName,
  returnAccountingFailureClaims,
  type DiscoveryResult,
} from "@/lib/services/research-candidates";
import {
  getResearchJob,
  refreshResearchJobStatus,
  recordResearchEvent,
} from "@/lib/services/research";
import { recordResearchUsage } from "@/lib/services/research-usage";
import {
  markQueryRunning,
  recordQueryOutcome,
  recordQueryPlanned,
} from "@/lib/services/research-ledger";
import {
  getJobBudget,
  finishResearchRun,
  heartbeatResearchRun,
  markStaleRunsInterrupted,
  startResearchRun,
  claimJobLease,
  releaseJobLease,
  DEEPSEEK_WORKER_ID,
} from "@/lib/services/research-runs";
import { planResearchQueries } from "@/lib/services/research-queries";
import { publicUrlRefusal, verifyCandidate } from "@/lib/deepseek/verify-candidate";
import type { VerifiedCandidate } from "@/lib/deepseek/verify-candidate";
import { resolveLeadResearch } from "@/lib/services/research-routing";
import type { ResearchProvider } from "@/lib/deepseek/research-provider";
import { isResearchAccountingError } from "@/lib/deepseek/research-errors";
import type { Category, ResearchJob, ResearchTickResult } from "@/lib/types";
import { domainFromUrl } from "@/lib/utils";
import { isSharedIdentityHost } from "@/lib/leads/identity";

/* eslint-disable @typescript-eslint/no-explicit-any */

const SEARCH_RESULTS_PER_QUERY = 10;
const MAX_QUERIES_PER_TICK = 3;

function candidateProfileIdentity(url: string | null): { instagramUrl?: string; youtubeUrl?: string; telegramUrl?: string; xUrl?: string; linkedinUrl?: string; otherSocials?: { label: string; url: string }[] } {
  if (!url) return {};
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    if (host === "instagram.com") return { instagramUrl: url };
    if (host === "youtube.com" || host === "youtu.be") return { youtubeUrl: url };
    if (host === "t.me" || host === "telegram.me") return { telegramUrl: url };
    if (host === "x.com" || host === "twitter.com") return { xUrl: url };
    if (host === "linkedin.com") return { linkedinUrl: url };
    if (isSharedIdentityHost(url)) return { otherSocials: [{ label: host, url }] };
  } catch { /* malformed URLs are rejected by public-source validation later */ }
  return {};
}

/** Search URLs are discovery evidence until the host can be tied to the named business. */
function isPlausibleBusinessWebsite(url: string, businessName: string | null, siteName: string | null): boolean {
  let host: string;
  try {
    const hostname = domainFromUrl(url) ?? "";
    const labels = hostname.split(".");
    // Test-only reserved example domains intentionally put the business slug
    // in the first label. In ordinary domains, reject business-name matches
    // that occur only in a tenant subdomain and compare the registrable label.
    if (/\.example\.(com|test)$/i.test(hostname)) host = labels[0] ?? "";
    else if (["co.uk", "org.uk", "ac.uk", "com.au", "net.au", "co.nz", "com.br", "co.in"].some(suffix => hostname.endsWith(`.${suffix}`))) host = labels[labels.length - 3] ?? "";
    else host = labels.length > 2 ? (labels[labels.length - 2] ?? "") : (labels[0] ?? "");
  } catch {
    return false;
  }
  const hostParts = host.split(/[.-]/).filter((part) => part.length >= 4);
  if (!hostParts.length) return false;
  return [businessName, siteName].some((name) => {
    const nameParts = (name ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((part) => part.length >= 4);
    return nameParts.some((namePart) => hostParts.some((hostPart) =>
      namePart.includes(hostPart) || hostPart.includes(namePart)));
  });
}

export interface EngineOptions {
  /** Injected in tests; otherwise resolved from the Lead research task assignment. */
  provider?: ResearchProvider;
  workerId?: string;
  /** Caps verification work in one tick so a cron invocation stays bounded. */
  maxCandidatesPerTick?: number;
  searchQps?: number;
  fetchQps?: number;
}

/**
 * Runs one bounded unit of autonomous research for a single job.
 *
 * Everything the engine needs to continue lives in PostgreSQL: the job, its
 * candidates, its claims, the query plan offset and its spend. A tick that is
 * interrupted can therefore be repeated safely, and a restart never begins a
 * completed job from zero.
 */
export async function runResearchTick(
  jobId: string,
  options: EngineOptions = {},
): Promise<ResearchTickResult> {
  const workerId = options.workerId ?? DEEPSEEK_WORKER_ID;

  // One tick at a time per job. Two open tabs, or a tab racing the cron, would
  // otherwise each run a tick and spend the founder's budget twice over.
  const lease = await claimJobLease({ jobId, workerId }).catch(() => ({
    claimed: true,
    holder: null,
  }));
  if (!lease.claimed) {
    // The lease only covers runnable jobs. A paused, completed or cancelled job
    // must report its real state rather than an invented concurrency conflict,
    // so those are delegated to the normal path, which neither spends nor works.
    const job = await getResearchJob(jobId);
    if (!job || job.status !== "active") {
      return runLeasedTick(jobId, { ...options, workerId });
    }
    return {
      jobId,
      status: "busy",
      processed: 0,
      saved: 0,
      duplicates: 0,
      rejected: 0,
      failed: 0,
      searches: 0,
      fetches: 0,
      modelCalls: 0,
      spentUsd: 0,
      stopReason: "Another worker is already advancing this job.",
      notes: [],
    };
  }

  try {
    return await runLeasedTick(jobId, { ...options, workerId });
  } finally {
    await releaseJobLease({ jobId, workerId }).catch(() => undefined);
  }
}

async function runLeasedTick(
  jobId: string,
  options: EngineOptions = {},
): Promise<ResearchTickResult> {
  const workerId = options.workerId ?? DEEPSEEK_WORKER_ID;
  const notes: string[] = [];
  const result: ResearchTickResult = {
    jobId,
    status: "unknown",
    processed: 0,
    saved: 0,
    duplicates: 0,
    rejected: 0,
    failed: 0,
    searches: 0,
    fetches: 0,
    modelCalls: 0,
    spentUsd: 0,
    stopReason: null,
    notes,
  };

  const job = await getResearchJob(jobId);
  if (!job) {
    result.status = "missing";
    result.stopReason = "Research job not found.";
    return result;
  }
  if (job.engine !== "deepseek") {
    result.status = job.status;
    result.stopReason = "This job is not a DeepSeek engine job.";
    return result;
  }

  // Terminal states are never restarted from zero.
  if (job.status === "completed" || job.status === "cancelled") {
    result.status = job.status;
    result.stopReason =
      job.status === "completed"
        ? "Target already reached."
        : "Job was cancelled.";
    return result;
  }
  if (job.status !== "active") {
    result.status = job.status;
    result.stopReason = "Job is not active.";
    return result;
  }
  if (job.verifiedCount >= job.targetCount) {
    await refreshResearchJobStatus(jobId);
    result.status = "completed";
    result.stopReason = "Target reached.";
    return result;
  }

  // Recover work stranded by an interrupted worker before doing anything new.
  await markStaleRunsInterrupted().catch(() => 0);
  const requeued = await requeueExpiredCandidates(jobId).catch(() => 0);
  if (requeued) notes.push(`Requeued ${requeued} candidate(s) from an expired claim.`);
  await expireStaleClaims().catch(() => 0);

  const budget = await getJobBudget(jobId);
  if (!budget) {
    result.status = "failed";
    result.stopReason = "Research job not found.";
    return result;
  }
  if (budget.exhausted) {
    await pauseForBudget(jobId, budget.spentUsd, budget.budgetUsd, notes);
    result.status = "budget_paused";
    result.stopReason = `Budget exhausted ($${budget.spentUsd.toFixed(4)} of $${budget.budgetUsd.toFixed(2)}).`;
    return result;
  }

  const settings = await getWorkspaceSettings();
  let provider = options.provider ?? null;
  if (!provider) {
    const resolved = await resolveLeadResearch({
      jobId,
      searchQps: options.searchQps ?? settings.deepseekSearchQps,
      fetchQps: options.fetchQps ?? settings.deepseekFetchQps,
    });
    if (!resolved.provider) {
      const message =
        resolved.error ?? "Lead research is not configured. Check Settings → AI providers.";
      await pauseForProviderFailure(jobId, message, notes);
      result.status = "paused";
      result.stopReason = message;
      return result;
    }
    provider = resolved.provider;
  }

  const runId = await startResearchRun({ jobId, workerId });
  notes.push(`Worker run ${runId} started as ${workerId}.`);

  // Count the step here, where a job genuinely advanced, rather than in the
  // worker wrapper. A tick driven from the UI is just as real as a cron tick, and
  // the founder uses this counter to tell "working" from "stalled".
  await getDb()
    .then((db) =>
      db.query(
        `UPDATE research_jobs SET ticks = ticks + 1, last_worker_at = now(),
           next_run_at = now(), updated_at = now()
         WHERE id = $1`,
        [jobId],
      ),
    )
    .catch(() => undefined);

  try {
    const summary = await executeTick({
      job,
      provider,
      runId,
      workerId,
      budgetRemainingUsd: budget.remainingUsd,
      maxCandidates: Math.min(
        Math.max(options.maxCandidatesPerTick ?? job.concurrency, 1),
        8,
      ),
      result,
    });

    await finishResearchRun({
      runId,
      status: "completed",
      stopReason: summary.stopReason,
    });
    await refreshResearchJobStatus(jobId);
    const after = await getResearchJob(jobId);
    result.status = after?.status ?? job.status;
    result.stopReason = summary.stopReason ?? result.stopReason;
    result.spentUsd = after?.spentUsd ?? result.spentUsd;
    result.unknownCostCalls = after?.unknownCostCalls ?? 0;
    return result;
  } catch (error) {
    if (isResearchAccountingError(error)) {
      await pauseForProviderFailure(jobId, error.message, notes);
      await returnAccountingFailureClaims(jobId, workerId);
      await finishResearchRun({ runId, status: "failed", stopReason: error.message });
      result.status = "paused";
      result.stopReason = error.message;
      return result;
    }
    const message =
      error instanceof Error ? error.message : "Research tick failed.";
    result.status = "failed";
    result.stopReason = message;
    result.failed += 1;
    await finishResearchRun({ runId, status: "failed", stopReason: message });
    await getDb()
      .then((db) =>
        db.query(
          `UPDATE research_jobs
           SET last_error = $1, stopped_at = now(), status = 'failed',
             stop_reason = $2, updated_at = now()
           WHERE id = $3 AND status = 'active'`,
          [message.slice(0, 1000), message.slice(0, 500), jobId],
        ),
      )
      .catch(() => undefined);
    await recordResearchEvent(jobId, "job_failed", {
      detail: { error: message },
      actorType: "deepseek",
    }).catch(() => undefined);
    return result;
  }
}

async function pauseForBudget(
  jobId: string,
  spentUsd: number,
  budgetUsd: number,
  notes: string[],
): Promise<void> {
  const message = `Budget exhausted: $${spentUsd.toFixed(4)} of $${budgetUsd.toFixed(2)} spent. Progress preserved.`;
  const db = await getDb();
  await db.query(
    `UPDATE research_jobs
     SET status = 'budget_paused', stopped_at = now(), stop_reason = $1,
       updated_at = now()
     WHERE id = $2 AND status = 'active'`,
    [message, jobId],
  );
  await recordResearchEvent(jobId, "job_budget_paused", {
    detail: { spentUsd, budgetUsd },
    actorType: "deepseek",
  }).catch(() => undefined);
  notes.push(message);
}

async function pauseForProviderFailure(
  jobId: string,
  message: string,
  notes: string[],
): Promise<void> {
  const db = await getDb();
  await db.query(
    `UPDATE research_jobs
     SET status = 'paused', stopped_at = now(), stop_reason = $1, last_error = $1,
       updated_at = now()
     WHERE id = $2 AND status = 'active'`,
    [message.slice(0, 1000), jobId],
  );
  await recordResearchEvent(jobId, "job_paused", {
    detail: { reason: message },
    actorType: "deepseek",
  }).catch(() => undefined);
  notes.push(`Paused: ${message}`);
}

interface TickInput {
  job: ResearchJob;
  provider: ResearchProvider;
  runId: string;
  workerId: string;
  budgetRemainingUsd: number;
  maxCandidates: number;
  result: ResearchTickResult;
}

interface TickSummary {
  stopReason: string | null;
}

async function executeTick(input: TickInput): Promise<TickSummary> {
  const { job, provider, runId, result } = input;
  let stopReason: string | null = null;

  // 1) Top up discovery first when the pending queue is thin, so a single tick
  //    both finds and researches rather than needing two cron invocations.
  const pending = await countJobCandidates(job.id);
  const pendingCount = (pending.pending ?? 0) + (pending.researching ?? 0);
  if (pendingCount < input.maxCandidates) {
    const discovery = await discoverMore({ job, provider, result });
    if (discovery.stopReason) stopReason = discovery.stopReason;
  } else {
    result.notes.push(
      `Skipping discovery: ${pendingCount} candidate(s) already queued.`,
    );
  }

  // 2) Dispatch work already discovered but not yet researched.
  const claimed = await claimPendingCandidates({
    jobId: job.id,
    workerId: input.workerId,
    limit: input.maxCandidates,
  });

  if (!claimed.length) {
    if (!stopReason) {
      result.notes.push("No claimable candidates remained for this tick.");
    }
    return { stopReason };
  }

  result.notes.push(`Claimed ${claimed.length} candidate(s) to research.`);
  for (const candidate of claimed) {
    const spent = await getJobBudget(job.id);
    if (!spent || spent.exhausted) {
      // Hand the claim back so the work is not lost when budget is topped up.
      await releaseCandidateClaim({
        identityKey: candidate.identityKey,
        claimId: candidate.claimId ?? null,
      });
      await setCandidateResult({
        candidateId: candidate.id,
        identityKey: candidate.identityKey,
        jobId: job.id,
        status: "pending",
        releaseClaim: false,
      }).catch(() => undefined);
      stopReason = `Budget reached during this tick ($${spent?.spentUsd.toFixed(4) ?? "?"}).`;
      break;
    }
    const processed = await researchCandidate({
      job,
      provider,
      candidate,
      result,
    });
    await heartbeatResearchRun(runId, {
      processed: 1,
      saved: processed.saved ? 1 : 0,
      errors: processed.error ? 1 : 0,
    });
    if (processed.stop) {
      stopReason = processed.stop;
      break;
    }
  }

  return { stopReason };
}

async function discoverMore(input: {
  job: ResearchJob;
  provider: ResearchProvider;
  result: ResearchTickResult;
}): Promise<{ stopReason: string | null }> {
  const { job, provider, result } = input;
  const db = await getDb();

  // Continue deeper into the query plan each tick; only restart the plan once
  // the whole plan has been consumed, and never repeat an identical query
  // within the same cycle.
  const offset = job.searchQueriesUsed;
  const plan = planResearchQueries({
    categories: job.categories,
    regions: job.regions,
    offset,
    limit: MAX_QUERIES_PER_TICK,
  });

  if (!plan.length) {
    if (offset === 0) {
      result.notes.push("The query plan produced no usable queries.");
      return { stopReason: "No usable search queries could be generated." };
    }
    // Full cycle consumed. Reset so a still-unmet target can be retried with
    // refreshed results rather than stopping forever.
    await db.query(
      `UPDATE research_jobs SET search_queries_used = 0, updated_at = now()
       WHERE id = $1`,
      [job.id],
    );
    result.notes.push(
      `Query plan of ${offset} queries consumed without reaching the target.`,
    );
    const remaining = Math.max(0, job.targetCount - job.verifiedCount);
    return {
      stopReason:
        `Search plan exhausted with ${job.verifiedCount}/${job.targetCount} verified ` +
        `(${remaining} still needed). Sources did not yield more qualifying providers.`,
    };
  }

  let discoveredTotal = 0;
  for (const planned of plan) {
    const spent = await getJobBudget(job.id);
    if (!spent || spent.exhausted) {
      return {
        stopReason: `Budget exhausted during search ($${spent?.spentUsd.toFixed(4) ?? "?"}).`,
      };
    }

    // Record every attempt in the ledger, so assistants can check_search_query and so a
    // query's yield can be measured. The engine does not skip on the ledger: re-running the
    // plan after a full cycle is how a job retries toward an unmet target, and the repeat
    // window would stall it forever. Skipping is the agents' decision, via check_search_query.
    await recordQueryPlanned({ jobId: job.id, query: planned.query }).catch(() => undefined);
    await markQueryRunning({ jobId: job.id, query: planned.query }).catch(() => undefined);

    let search;
    try {
      search = await provider.search({
        query: planned.query,
        count: SEARCH_RESULTS_PER_QUERY,
      });
      result.searches += 1;
    } catch (error) {
      if (isResearchAccountingError(error)) throw error;
      const message =
        error instanceof Error ? error.message : "Search request failed.";
      result.notes.push(`Search failed for "${planned.query}": ${message}`);
      if (!provider.recordsUsage) await recordResearchUsage({
        jobId: job.id,
        provider: provider.lastUsedProviderFor?.search ?? provider.lastUsedProvider ?? "deepseek",
        operation: "search",
        model: provider.model,
        requestCount: 0,
        costUsd: 0,
        status: "error",
        metadata: { query: planned.query, error: message.slice(0, 300) },
      }).catch(() => undefined);
      await recordQueryOutcome({
        jobId: job.id,
        query: planned.query,
        status: "failed",
        error: message.slice(0, 300),
      }).catch(() => undefined);
      await db.query(
        `UPDATE research_jobs SET search_queries_used = search_queries_used + 1,
           updated_at = now() WHERE id = $1`,
        [job.id],
      );
      continue;
    }

    if (!provider.recordsUsage) await recordResearchUsage({
      jobId: job.id,
      provider: provider.lastUsedProviderFor?.search ?? provider.lastUsedProvider ?? "deepseek",
      operation: "search",
      model: provider.model,
      costUsd: search.costUsd,
      metadata: { query: planned.query, results: search.results.length },
    }).catch(() => undefined);

    await recordQueryOutcome({
      jobId: job.id,
      query: planned.query,
      status: "used",
      resultCount: search.results.length,
    }).catch(() => undefined);

    await db.query(
      `UPDATE research_jobs SET search_queries_used = search_queries_used + 1,
         last_worker_at = now(), updated_at = now() WHERE id = $1`,
      [job.id],
    );
    await recordResearchEvent(job.id, "search_completed", {
      detail: { query: planned.query, results: search.results.length },
      actorType: "deepseek",
    }).catch(() => undefined);

    const candidates = search.results
      .filter((entry) => entry.url && domainFromUrl(entry.url))
      // A search result can point anywhere. A non-public address is dropped
      // here, before it is ever queued, so the engine cannot later be asked to
      // read the server's own network — and the drop is reported, not silent.
      .filter((entry) => {
        const refusal = publicUrlRefusal(entry.url);
        if (!refusal) return true;
        result.notes.push(`Skipped ${entry.url} (${refusal}).`);
        return false;
      })
      .map((entry) => ({
        businessName: entry.title || null,
        // A fetched search result does not become a business website merely
        // because it is public. Known profile hosts are handled separately;
        // other domains need a business-name/domain match before they can be
        // used as first-party evidence.
        websiteUrl: isSharedIdentityHost(entry.url)
          || !isPlausibleBusinessWebsite(entry.url, entry.title || null, entry.siteName || null)
          ? null
          : entry.url,
        sourceUrl: entry.url,
        searchQuery: planned.query,
        evidence: {
          snippet: entry.snippet,
          summary: entry.summary,
          siteName: entry.siteName,
          authority: entry.authority,
          rerankScore: entry.rerankScore,
          market: planned.market,
          language: planned.language,
        },
      }));

    const discovery: DiscoveryResult = await recordDiscoveredCandidates(
      job.id,
      candidates,
    );
    discoveredTotal += discovery.created.length;
    result.notes.push(
      `"${planned.query}" → ${search.results.length} result(s), ` +
        `${discovery.created.length} new, ${discovery.existing} known, ${discovery.claimed} claimed elsewhere.`,
    );

    // Record what was actually queued for research, so the live transcript shows
    // the pipeline filling rather than jumping straight to a verified lead.
    if (discovery.created.length) {
      await recordResearchEvent(job.id, "candidate_found", {
        detail: {
          count: discovery.created.length,
          query: planned.query,
          names: discovery.created
            .map((entry) => entry.businessName)
            .filter((name): name is string => Boolean(name))
            .slice(0, 5),
        },
        actorType: "deepseek",
      }).catch(() => undefined);
    }
  }

  result.notes.push(`Discovered ${discoveredTotal} new candidate(s) this tick.`);
  if (!discoveredTotal) {
    return {
      stopReason: null,
    };
  }
  return { stopReason: null };
}

async function researchCandidate(input: {
  job: ResearchJob;
  provider: ResearchProvider;
  candidate: {
    id: string;
    identityKey: string;
    businessName: string | null;
    websiteUrl: string | null;
    sourceUrl: string | null;
    claimId?: string | null;
  };
  result: ResearchTickResult;
}): Promise<{ saved: boolean; error: boolean; stop: string | null }> {
  const { job, provider, candidate, result } = input;
  const discoveredUrl = candidate.websiteUrl ?? candidate.sourceUrl;
  const discoveredIdentity = candidateProfileIdentity(discoveredUrl);
  const candidateWebsite = Object.keys(discoveredIdentity).length ? null : candidate.websiteUrl;
  const label = candidateDisplayName({
    businessName: candidate.businessName,
    websiteUrl: candidateWebsite,
    domainKey: domainFromUrl(candidate.websiteUrl),
  });

  if (!candidateWebsite && !discoveredUrl) {
    await setCandidateResult({
      candidateId: candidate.id,
      identityKey: candidate.identityKey,
      jobId: job.id,
      status: "failed",
      lastError: "No attributable public business source was discovered for this candidate.",
      releaseClaim: true,
    });
    await recordResearchEvent(job.id, "candidate_failed", {
      detail: {
        businessName: label,
        error: "No attributable public business source was discovered for this candidate.",
      },
      actorType: "deepseek",
    }).catch(() => undefined);
    result.failed += 1;
    result.processed += 1;
    return { saved: false, error: true, stop: null };
  }

  // Cheap, live duplicate gate before spending any fetch/model budget.
  const pre = await checkDuplicate({
    businessName: candidate.businessName,
    websiteUrl: candidateWebsite,
    ...discoveredIdentity,
  });
  if (pre.length) {
    await setCandidateResult({
      candidateId: candidate.id,
      identityKey: candidate.identityKey,
      jobId: job.id,
      status: "duplicate",
      prospectId: pre[0].prospect.id,
      lastError: null,
      evidence: { duplicateOf: pre[0].prospect.id, reasons: pre[0].reasons },
      releaseClaim: true,
    });
    // Record the rejection so database-derived progress counts it. The race path
    // below relies on saveProspect, which records its own event.
    await recordResearchEvent(job.id, "duplicate_rejected", {
      prospectId: pre[0].prospect.id,
      detail: {
        attemptedName: candidate.businessName,
        existingName: pre[0].prospect.businessName,
        reasons: pre[0].reasons,
        stage: "pre_check",
      },
      actorType: "deepseek",
    }).catch(() => undefined);
    result.duplicates += 1;
    result.processed += 1;
    return { saved: false, error: false, stop: null };
  }

  let verified;
  try {
    verified = await verifyCandidate({
      provider,
      businessName: candidate.businessName,
      websiteUrl: candidateWebsite,
      entryUrl: candidate.sourceUrl ?? discoveredUrl ?? undefined,
      requirements: job.requirements,
      categories: job.categories as Category[],
    });
    result.fetches += verified.pages.length;
    result.modelCalls += verified.usage ? 1 : 0;
  } catch (error) {
    if (isResearchAccountingError(error)) throw error;
    const message =
      error instanceof Error ? error.message : "Verification failed.";
    await setCandidateResult({
      candidateId: candidate.id,
      identityKey: candidate.identityKey,
      jobId: job.id,
      status: "failed",
      lastError: message,
      releaseClaim: true,
    });
    // A failed verification is the single most confusing thing to see silently,
    // so it is recorded with the real provider message rather than hidden.
    await recordResearchEvent(job.id, "candidate_failed", {
      detail: { businessName: label, error: message },
      actorType: "deepseek",
    }).catch(() => undefined);
    result.failed += 1;
    result.processed += 1;
    return { saved: false, error: true, stop: null };
  }

  // Record the real Fetch and model spend for this candidate. Fetch is billed
  // per successful request, so only pages actually retrieved are charged.
  if (verified.pages.length) {
    await recordResearchEvent(job.id, "fetch_completed", {
      detail: {
        businessName: label,
        pages: verified.pages.length,
        urls: verified.pages.map((page) => page.url).slice(0, 3),
      },
      actorType: "deepseek",
    }).catch(() => undefined);
  }
  if (!provider.recordsUsage && (verified.fetchCostUsd === null || verified.fetchCostUsd > 0 || verified.usage)) {
    await recordResearchUsage({
      jobId: job.id,
      provider: provider.lastUsedProviderFor?.fetch ?? provider.lastUsedProvider ?? "deepseek",
      operation: "fetch",
      model: provider.model,
      requestCount: verified.pages.length,
      costUsd: verified.fetchCostUsd,
      metadata: {
        candidateId: candidate.id,
        pages: verified.pages.map((page) => page.url),
      },
    }).catch(() => undefined);
  }
  if (!provider.recordsUsage && verified.usage) {
    await recordResearchUsage({
      jobId: job.id,
      provider: provider.lastUsedProviderFor?.chat ?? provider.lastUsedProvider ?? "deepseek",
      operation: "chat",
      model: verified.usage.model,
      inputTokens: verified.usage.inputTokens,
      outputTokens: verified.usage.outputTokens,
      costUsd: verified.usage.costUsd,
      metadata: { candidateId: candidate.id, purpose: "signal_verification" },
    }).catch(() => undefined);
  }

  // Only the binary-qualified pair is saved as a prospect. Missing either fact
  // remains research history and never becomes an outreach candidate.
  const hasEmail = Boolean(verified.contactEmail && verified.emailSourceUrl);
  if (!verified.businessQualified || !hasEmail) {
    await setCandidateResult({
      candidateId: candidate.id,
      identityKey: candidate.identityKey,
      jobId: job.id,
      status: "rejected",
      lastError: verified.reason,
      evidence: {
        reason: verified.reason,
        businessQualified: verified.businessQualified,
        pages: verified.pages.map((page) => page.url),
        emailsFound: verified.extractedEmails.map((entry) => entry.email),
        robotsBlocked: verified.robotsBlocked,
        refusedUrls: verified.refusedUrls,
        contactRoutes: verified.contactRoutes.map((route) => `${route.platform}:${route.routeKind}`),
      },
      releaseClaim: true,
    });
    result.rejected += 1;
    result.processed += 1;
    await recordResearchEvent(job.id, "candidate_rejected", {
      detail: { businessName: label, reason: verified.reason },
      actorType: "deepseek",
    }).catch(() => undefined);
    return { saved: false, error: false, stop: null };
  }

  const sources = verified.pages.map((page, index) => ({
    url: page.url,
    label:
      index === 0
        ? verified.websiteUrl ? "Official website" : "Public business profile"
        : page.url.toLowerCase().includes("pric") ||
            page.url.toLowerCase().includes("plan")
          ? "Official pricing page"
          : "Official page",
    observedAt: new Date().toISOString(),
    notes: verified.evidenceSummary ?? undefined,
  }));

  // Findings are already filtered to official sources by `verifyCandidate`, and
  // the save path re-checks that against the freshly saved identities. Dates are
  // stamped here so a finding's observation time is when the engine read it.
  const observedAt = new Date().toISOString();
  const toFinding = (finding: NonNullable<VerifiedCandidate["verdict"]>["findings"][number]) => ({
    area: finding.area,
    summary: finding.summary,
    sourceUrl: finding.sourceUrl,
    observedAt,
    verdict: finding.verdict,
    ...(finding.activityAt ? { activityAt: finding.activityAt } : {}),
  });
  const assessmentFindings = (verified.verdict?.findings ?? []).map(finding => {
    const savedFinding = toFinding(finding);
    if (finding.area !== "email" || finding.verdict !== "present" || !verified.contactEmail || !verified.emailSourceUrl) return savedFinding;
    try {
      if (new URL(finding.sourceUrl).href === new URL(verified.emailSourceUrl).href) {
        const addressEvidence = ` Published address: ${verified.contactEmail}`;
        return { ...savedFinding, summary: `${savedFinding.summary.slice(0, Math.max(0, 4000 - addressEvidence.length))}${addressEvidence}` };
      }
    } catch { /* The source validator below rejects malformed evidence. */ }
    return savedFinding;
  });
  // Qualification evidence must be explicit in the verified model findings.
  // Do not synthesize either mandatory fact from a generic fetched page or a
  // separately extracted address; saveProspect validates source attribution.
  const assessmentGaps = (verified.verdict?.capabilityGaps ?? []).map(toFinding);

  let saved;
  try {
    // The engine saves a lead through one path only: `saveProspect` with a
    // lead-model intake. That path validates every finding against an official
    // source, decides the tier from evidence, and is the same writer the portal
    // uses — so the engine can never invent a tier or an email the portal would
    // refuse.
    saved = await saveProspect({
      businessName: verified.businessName ?? label,
      websiteUrl: verified.websiteUrl,
      country: verified.country,
      categories: verified.categories.length
        ? verified.categories
      : [],
      signalDescription: verified.signalDescription,
      pricingDetails: verified.pricingDetails,
      evidenceSummary: verified.evidenceSummary,
      researchNotes: [
        verified.observation,
        `Verified automatically by the DeepSeek research engine.`,
        `Source pages: ${verified.pages.map((page) => page.url).join(", ")}`,
        verified.robotsBlocked.length
          ? `Skipped by robots.txt: ${verified.robotsBlocked.join(", ")}`
          : null,
        verified.refusedUrls.length
          ? `Refused (not a public website): ${verified.refusedUrls
              .map((entry) => `${entry.url} (${entry.reason})`)
              .join(", ")}`
          : null,
      ]
        .filter(Boolean)
        .join("\n"),
      email: verified.contactEmail,
      emailSourceUrl: verified.emailSourceUrl,
      emailSourceType: verified.websiteUrl ? "official_website" : "public_profile",
      instagramUrl: verified.identity.instagramUrl ?? discoveredIdentity.instagramUrl ?? null,
      youtubeUrl: verified.identity.youtubeUrl ?? discoveredIdentity.youtubeUrl ?? null,
      telegramUrl: verified.identity.telegramUrl ?? discoveredIdentity.telegramUrl ?? null,
      xUrl: verified.identity.xUrl ?? discoveredIdentity.xUrl ?? null,
      linkedinUrl: verified.identity.linkedinUrl ?? discoveredIdentity.linkedinUrl ?? null,
      otherSocials: verified.identity.otherSocials.length ? verified.identity.otherSocials : discoveredIdentity.otherSocials ?? [],
      sources,
      researchJobId: job.id,
  // The backend derives qualification from the two mandatory evidence findings;
  // this legacy status field never grants qualification.
      qualificationStatus: "candidate",
      actorType: "deepseek",
      leadAssessment: verified.verdict
        ? {
            assessedAt: new Date().toISOString(),
            eligibility: verified.verdict.exclusionReason ? "excluded" : "eligible",
            exclusionReason: verified.verdict.exclusionReason,
            platformMaturity: verified.verdict.platformMaturity,
            mobileAppStatus: verified.verdict.mobileAppStatus,
            productFit: verified.verdict.productFit,
            fitReasoning: verified.verdict.fitReasoning,
            researchConfidence: verified.verdict.researchConfidence,
            missingInformation: verified.verdict.missingInformation,
            findings: assessmentFindings,
            capabilityGaps: assessmentGaps,
            sourcesChecked: verified.pages.map((page) => ({
              url: page.url,
              checkedAt: new Date().toISOString(),
            })),
          }
        : undefined,
      audiences: verified.audiences.map((audience) => ({
        platform: audience.platform,
        accountKey: audience.accountKey,
        handle: audience.handle,
        accountUrl: audience.accountUrl,
        countValue: audience.countValue,
        countState: audience.countState,
        checkedAt: new Date().toISOString(),
        sourceUrl: audience.sourceUrl,
        officialLinkSourceUrl: audience.officialLinkSourceUrl,
        displayedText: audience.displayedText,
      })),
      contactRoutes: verified.contactRoutes.map((route) => ({
        platform: route.platform,
        routeKind: route.routeKind,
        handle: route.handle,
        routeUrl: route.routeUrl,
        officialStatus: route.officialStatus,
        checkedAt: new Date().toISOString(),
        sourceUrl: route.sourceUrl,
        officialLinkSourceUrl: route.officialStatus === "verified" ? route.sourceUrl : null,
        notes: route.notes,
      })),
    }, { aiProvider: provider.lastUsedProviderFor?.chat ?? provider.lastUsedProvider ?? null,
      aiModel: verified.usage?.model ?? null });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Saving the lead failed.";
    await setCandidateResult({
      candidateId: candidate.id,
      identityKey: candidate.identityKey,
      jobId: job.id,
      status: "failed",
      lastError: message,
      releaseClaim: true,
    });
    result.failed += 1;
    result.processed += 1;
    return { saved: false, error: true, stop: null };
  }

  if (!saved.created || saved.duplicate) {
    // Lost a race with another agent between the pre-check and persistence.
    // That is a successful deduplication, not an error.
    await setCandidateResult({
      candidateId: candidate.id,
      identityKey: candidate.identityKey,
      jobId: job.id,
      status: "duplicate",
      prospectId: saved.prospect.id,
      evidence: { matchedOn: saved.matchedOn ?? [], race: true },
      releaseClaim: true,
    });
    result.duplicates += 1;
    result.processed += 1;
    return { saved: false, error: false, stop: null };
  }

  const prospectId = saved.prospect.id;
  const currentModel = await getLeadModel(prospectId);
  if (!isQualifiedTargetModel(currentModel)) {
    result.processed += 1;
    await setCandidateResult({ candidateId: candidate.id, identityKey: candidate.identityKey, jobId: job.id,
      status: "rejected", prospectId, draftId: null, releaseClaim: true,
      evidence: { reason: "Saved record lacks current-policy verified evidence for both mandatory facts." } });
    return { saved: false, error: false, stop: null };
  }
  result.saved += 1;
  result.processed += 1;

  // A pause during optional drafting must not requeue an already saved qualified lead.
  await setCandidateResult({ candidateId: candidate.id, identityKey: candidate.identityKey, jobId: job.id,
    status: "qualified", prospectId, draftId: null, releaseClaim: true,
    evidence: { businessName: verified.businessName, email: verified.contactEmail,
      pages: verified.pages.map(page => page.url), observation: verified.observation } });

  // Draft generation is best effort: a saved verified lead is still valuable
  // even if drafting fails, and the failure is recorded rather than hidden.
  let draftId: string | null = null;
  try {
    const draft = await generateDraftForProspect({
      prospectId,
      actorType: "deepseek",
      provider: "deepseek",
    });
    draftId = draft.id;
  } catch (error) {
    if (isResearchAccountingError(error)) throw error;
    const message =
      error instanceof Error ? error.message : "Draft generation failed.";
    input.result.notes.push(`Draft failed for ${label}: ${message}`);
    await recordResearchEvent(job.id, "note", {
      prospectId,
      detail: { step: "draft_failed", error: message },
      actorType: "deepseek",
    }).catch(() => undefined);
  }

  await setCandidateResult({
    candidateId: candidate.id,
    identityKey: candidate.identityKey,
    jobId: job.id,
    status: "qualified",
    prospectId,
    draftId,
    evidence: {
      businessName: verified.businessName,
      email: verified.contactEmail,
      pages: verified.pages.map((page) => page.url),
      observation: verified.observation,
    },
    releaseClaim: true,
  });

  const current = await getResearchJob(job.id);
  const stop =
    current && current.verifiedCount >= current.targetCount
      ? "Target reached."
      : null;
  return { saved: true, error: false, stop };
}

/* --------------------------------- helpers -------------------------------- */

export async function countJobCandidates(jobId: string) {
  const db = await getDb();
  const result = await db.query<any>(
    `SELECT status, count(*) AS count FROM research_candidates
     WHERE job_id = $1 GROUP BY status`,
    [jobId],
  );
  return Object.fromEntries(
    result.rows.map((row) => [row.status, Number(row.count)]),
  ) as Record<string, number>;
}

export async function listJobCandidatePage(
  jobId: string,
  limit = 25,
): Promise<{ label: string; status: string; updatedAt: string }[]> {
  const db = await getDb();
  const result = await db.query<any>(
    `SELECT business_name, website_url, domain_key, status, updated_at
     FROM research_candidates WHERE job_id = $1
     ORDER BY updated_at DESC LIMIT $2`,
    [jobId, Math.min(Math.max(limit, 1), 100)],
  );
  return result.rows.map((row) => ({
    label: candidateDisplayName({
      businessName: row.business_name,
      websiteUrl: row.website_url,
      domainKey: row.domain_key,
    }),
    status: row.status,
    updatedAt: new Date(row.updated_at).toISOString(),
  }));
}

/** Picks the job the worker should advance next: oldest active, due to run. */
export async function selectNextResearchJob(): Promise<string | null> {
  const db = await getDb();
  const result = await db.query<{ id: string }>(
    `SELECT id FROM research_jobs
     WHERE engine = 'deepseek' AND status = 'active'
       AND next_run_at <= now()
     ORDER BY coalesce(last_worker_at, created_at) ASC
     LIMIT 1`,
  );
  return result.rows[0]?.id ?? null;
}

export async function touchJobWorker(jobId: string): Promise<void> {
  const db = await getDb();
  await db.query(
    `UPDATE research_jobs SET last_worker_at = now(), next_run_at = now(),
       updated_at = now() WHERE id = $1`,
    [jobId],
  );
}

export { getProductTruth, getProspect };
