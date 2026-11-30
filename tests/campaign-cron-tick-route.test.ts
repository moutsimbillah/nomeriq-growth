import fs from "node:fs/promises";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const runnerMocks = vi.hoisted(() => ({
  processQueuedSends: vi.fn(),
  runDueCampaigns: vi.fn(),
}));

vi.mock("@/lib/services/email-sending", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/email-sending")>()),
  processQueuedSends: runnerMocks.processQueuedSends,
}));

vi.mock("@/lib/services/campaigns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/campaigns")>()),
  runDueCampaigns: runnerMocks.runDueCampaigns,
}));

import { closeDb, getDb } from "@/lib/db/client";
import { getLatestCampaignRunnerTick } from "@/lib/services/campaign-runner-tick";
import { GET } from "@/app/api/cron/sends/route";

function cronRequest(authorization?: string) {
  return new Request("http://localhost/api/cron/sends", {
    headers: authorization ? { authorization } : {},
  });
}

describe("cron sends runner tick instrumentation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runnerMocks.processQueuedSends.mockResolvedValue({
      due: 3,
      sent: 1,
      results: [
        { draftId: "queue-1", sent: true },
        { draftId: "queue-2", sent: false, blockedBy: "contact_suppressed" },
        { draftId: "queue-3", sent: false, retryAfterSeconds: 30 },
      ],
    });
    runnerMocks.runDueCampaigns.mockResolvedValue({
      ran: 2,
      results: [
        { campaignId: "campaign-1", status: "completed", sent: 1, failed: 0, skipped: 0 },
        { campaignId: "campaign-2", status: "error", sent: 0, failed: 0, skipped: 0 },
      ],
      autoStarted: [],
      heldOverdue: [],
    });
  });

  afterAll(async () => {
    await closeDb();
    const dir = process.env.PGLITE_DIR;
    if (dir?.startsWith(".data/test-vitest-")) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps cron authorization ahead of any work or tick record", async () => {
    const response = await GET(cronRequest("Bearer wrong"));
    expect(response.status).toBe(401);
    expect(runnerMocks.processQueuedSends).not.toHaveBeenCalled();
    expect(runnerMocks.runDueCampaigns).not.toHaveBeenCalled();
    expect(await getLatestCampaignRunnerTick()).toBeNull();
    const db = await getDb();
    const runs = await db.query(`SELECT id FROM campaign_execution_runs WHERE source = 'cron_route'`);
    expect(runs.rows).toHaveLength(0);
  });

  it("records truthful partial results without changing the cron response payload", async () => {
    const secret = process.env.CRON_SECRET;
    expect(secret).toBeTruthy();
    const response = await GET(cronRequest(`Bearer ${secret}`));
    const payload = await response.json();
    expect(response.status).toBe(200);
    expect(payload.data.campaigns.ran).toBe(2);
    expect(payload.data.sent).toBe(1);

    const tick = await getLatestCampaignRunnerTick();
    expect(tick).toMatchObject({
      outcome: "partial",
      queueDue: 3,
      queueSent: 1,
      queueBlocked: 1,
      queueDeferred: 1,
      campaignsRan: 2,
      campaignsFailed: 1,
      campaignItemsSent: 1,
      errorSummary: "One or more campaign runs returned an error.",
    });
    expect(tick?.finishedAt).not.toBeNull();
    expect(runnerMocks.runDueCampaigns).toHaveBeenCalledWith({ maxCampaigns: 3 }, expect.any(String));
    const db = await getDb();
    const execution = await db.query<{ source: string; status: string; error_summary: string | null }>(
      `SELECT source, status, error_summary FROM campaign_execution_runs ORDER BY started_at DESC LIMIT 1`,
    );
    expect(execution.rows[0]).toMatchObject({
      source: "cron_route",
      status: "partial",
      error_summary: "One or more campaign runs returned an error.",
    });
  });

  it("records a fixed failed outcome when the runner throws", async () => {
    runnerMocks.processQueuedSends.mockRejectedValue(new Error("private provider detail"));
    const secret = process.env.CRON_SECRET;
    expect(secret).toBeTruthy();
    const response = await GET(cronRequest(`Bearer ${secret}`));
    expect(response.status).toBe(500);
    expect(await getLatestCampaignRunnerTick()).toMatchObject({
      outcome: "failed",
      errorSummary: "The cron request failed before its full result was recorded; see application logs.",
    });
    expect(JSON.stringify(await getLatestCampaignRunnerTick())).not.toContain("private provider detail");
    const db = await getDb();
    const execution = await db.query<{ source: string; status: string; error_summary: string | null }>(
      `SELECT source, status, error_summary FROM campaign_execution_runs ORDER BY started_at DESC LIMIT 1`,
    );
    expect(execution.rows[0]).toMatchObject({
      source: "cron_route",
      status: "failed",
      error_summary: "The cron execution did not finish.",
    });
    expect(JSON.stringify(execution.rows[0])).not.toContain("private provider detail");
  });
});
