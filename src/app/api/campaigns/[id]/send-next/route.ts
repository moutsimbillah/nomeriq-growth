import { NextResponse } from "next/server";
import { requireEditor } from "@/lib/auth/session";
import { assertSameOrigin } from "@/lib/auth/request";
import { processNextCampaignItem } from "@/lib/services/campaigns";
import {
  finishCampaignExecutionRun,
  startCampaignExecutionRun,
} from "@/lib/services/campaign-execution-telemetry";
import { fail } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  let executionRunId: string | null = null;
  try {
    assertSameOrigin(request);
    const user = await requireEditor();
    const { id } = await context.params;
    executionRunId = await startCampaignExecutionRun("founder_step");
    const data = await processNextCampaignItem(id, user.id, executionRunId);
    const partial = ["failed", "skipped", "paused", "held"].includes(data.outcome);
    await finishCampaignExecutionRun(executionRunId, partial ? "partial" : "succeeded", {
      sent: data.sent ? 1 : 0,
      failed: data.outcome === "failed" ? 1 : 0,
      skipped: data.outcome === "skipped" ? 1 : 0,
    });
    return NextResponse.json({
      ok: true,
      data,
    });
  } catch (error) {
    if (executionRunId) {
      try {
        await finishCampaignExecutionRun(executionRunId, "failed", {
          errorCode: "founder_step_failed",
          errorSummary: "The manual campaign step did not finish.",
        });
      } catch {
        // Preserve the original failure for the editor response.
      }
    }
    return fail(error);
  }
}
