import { NextResponse } from "next/server";
import { getDb } from "@/lib/db/client";
import { processQueuedSends } from "@/lib/services/email-sending";
import { runDueCampaigns } from "@/lib/services/campaigns";
import {
  failCampaignRunnerTick,
  finishCampaignRunnerTick,
  startCampaignRunnerTick,
} from "@/lib/services/campaign-runner-tick";
import {
  finishCampaignExecutionRun,
  heartbeatCampaignExecutionRun,
  startCampaignExecutionRun,
} from "@/lib/services/campaign-execution-telemetry";
import { fail } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * The send queue.
 *
 * A send held back by the account's own minimum interval is queued rather than refused, and this is
 * what sends it once the gap has passed. It also picks up a queued campaign item, since a campaign
 * send goes through the same ledger.
 *
 * A scheduler calls this on a short cadence (a timer of its own — this is deliberately not folded into
 * the research worker, which never sends email by design). Each invocation takes a bounded batch,
 * oldest first, and every candidate still passes the full send gate: a queued draft whose prospect has
 * since opted out is refused here exactly as it would be from the interface.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ ok: false, error: "CRON_SECRET is not configured." }, { status: 503 });
  }
  if (request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  // Fail closed if the database is unreachable, rather than reporting a fabricated result.
  const db = await getDb();
  await db.query("SELECT 1");

  const runId = await startCampaignRunnerTick();
  let executionRunId: string | null = null;
  try {
    executionRunId = await startCampaignExecutionRun("cron_route");
    await heartbeatCampaignExecutionRun(executionRunId, 150_000);
    const result = await processQueuedSends({
      max: Number(process.env.QUEUED_SEND_MAX ?? 5),
    });
    // Campaigns run through their whole selection, one item after each success, on the same cadence. A
    // paused or held campaign stops for this tick and is picked up again on the next one. This same pass
    // first auto-starts any scheduled campaign whose time has arrived, so a founder who set a start time
    // never has to be at the screen to click Start.
    const campaigns = await runDueCampaigns({
      maxCampaigns: Number(process.env.CAMPAIGN_RUN_MAX ?? 3),
    }, executionRunId);
    const campaignsFailed = campaigns.results.filter((item) => item.status === "error").length;
    const queueBlocked = result.results.filter((item) => !!item.blockedBy).length;
    await finishCampaignExecutionRun(executionRunId, campaignsFailed > 0 ? "partial" : "succeeded", {
      queueDue: result.due,
      queueSent: result.sent,
      queueBlocked,
      campaignsRan: campaigns.ran,
      campaignsFailed,
      campaignItemsSent: campaigns.results.reduce((count, item) => count + item.sent, 0),
      campaignItemsFailed: campaigns.results.reduce((count, item) => count + item.failed, 0),
      campaignItemsSkipped: campaigns.results.reduce((count, item) => count + item.skipped, 0),
      errorCode: campaignsFailed > 0 ? "campaign_run_failed" : null,
      errorSummary: campaignsFailed > 0 ? "One or more campaign runs returned an error." : null,
    });
    await finishCampaignRunnerTick(runId, campaignsFailed > 0 ? "partial" : "succeeded", {
      queueDue: result.due,
      queueSent: result.sent,
      queueBlocked,
      queueDeferred: result.results.filter((item) => !item.sent && !item.blockedBy).length,
      campaignsRan: campaigns.ran,
      campaignsFailed,
      campaignsAutoStarted: campaigns.autoStarted.length,
      campaignsHeldOverdue: campaigns.heldOverdue.length,
      campaignItemsSent: campaigns.results.reduce((count, item) => count + item.sent, 0),
      campaignItemsFailed: campaigns.results.reduce((count, item) => count + item.failed, 0),
      campaignItemsSkipped: campaigns.results.reduce((count, item) => count + item.skipped, 0),
      errorSummary:
        campaignsFailed > 0 ? "One or more campaign runs returned an error." : null,
    });
    return NextResponse.json({ ok: true, data: { ...result, campaigns } });
  } catch (error) {
    if (executionRunId) {
      try {
        await finishCampaignExecutionRun(executionRunId, "failed", {
          errorCode: "cron_execution_failed",
          errorSummary: "The cron execution did not finish.",
        });
      } catch {
        // Preserve the original execution error; the runner-tick failure is still recorded below.
      }
    }
    await failCampaignRunnerTick(runId);
    return fail(error);
  }
}
