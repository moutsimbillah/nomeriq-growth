import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "@/lib/db/client";
import {
  failCampaignRunnerTick,
  finishCampaignRunnerTick,
  getLatestCampaignRunnerTick,
  startCampaignRunnerTick,
} from "@/lib/services/campaign-runner-tick";

describe("latest campaign runner tick", () => {
  beforeAll(async () => {
    const db = await getDb();
    const migration = readFileSync("src/db/migrations/042_campaign_runner_tick.sql", "utf8");
    await db.exec(migration);
    await db.exec(migration);
  });

  afterAll(async () => {
    await closeDb();
    const dir = process.env.PGLITE_DIR;
    if (dir?.startsWith(".data/test-vitest-")) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("applies migration 042 twice without duplicating schema", async () => {
    const db = await getDb();
    const table = await db.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'campaign_runner_tick'`,
    );
    const ledger = await db.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM _migrations WHERE id = '042_campaign_runner_tick.sql'`,
    );
    expect(table.rows[0].count).toBe("1");
    expect(ledger.rows[0].count).toBe("1");
  });

  it("only lets the latest overlapping request finalize the singleton row", async () => {
    const olderRun = await startCampaignRunnerTick();
    const latestRun = await startCampaignRunnerTick();

    expect(await finishCampaignRunnerTick(olderRun, "succeeded", { queueSent: 99 })).toBe(false);
    expect(await getLatestCampaignRunnerTick()).toMatchObject({
      runId: latestRun,
      outcome: "running",
      finishedAt: null,
      queueSent: 0,
    });

    expect(
      await finishCampaignRunnerTick(latestRun, "partial", {
        queueDue: 4,
        queueSent: 3,
        queueBlocked: 1,
        campaignsRan: 2,
        campaignsFailed: 1,
        campaignsAutoStarted: 1,
        campaignsHeldOverdue: 0,
        campaignItemsSent: 5,
        campaignItemsFailed: 1,
        campaignItemsSkipped: 2,
        errorSummary: "One or more campaign runs returned an error.",
      }),
    ).toBe(true);
    expect(await getLatestCampaignRunnerTick()).toMatchObject({
      runId: latestRun,
      outcome: "partial",
      queueDue: 4,
      queueSent: 3,
      queueBlocked: 1,
      campaignsRan: 2,
      campaignsFailed: 1,
      campaignItemsSent: 5,
      errorSummary: "One or more campaign runs returned an error.",
    });
    expect((await getLatestCampaignRunnerTick())?.finishedAt).not.toBeNull();
  });

  it("records a failed tick with a fixed summary, not raw exception text", async () => {
    const runId = await startCampaignRunnerTick();
    expect(await failCampaignRunnerTick(runId)).toBe(true);
    const tick = await getLatestCampaignRunnerTick();
    expect(tick).toMatchObject({ outcome: "failed", runId });
    expect(tick?.errorSummary).toBe(
      "The cron request failed before its full result was recorded; see application logs.",
    );
    expect(tick?.finishedAt).not.toBeNull();
  });
});
