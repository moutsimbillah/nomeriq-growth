import { describe, expect, it } from "vitest";
import {
  classifyCampaignExecutionOutcome,
  summarizeCampaignExecutionOutcomes,
} from "@/lib/campaigns/execution";

describe("campaign execution outcome classification", () => {
  it.each([
    ["queued", null, "queued"],
    ["sending", "sending", "processing"],
    ["sent", "accepted", "accepted"],
    ["sent", "sandbox", "sandbox"],
    ["sending", "uncertain", "uncertain"],
    ["sent", "bounced", "bounced"],
    ["failed", "failed", "failed"],
    ["skipped", "blocked", "skipped"],
    ["skipped", null, "skipped"],
    ["sent", null, "unclassified"],
  ] as const)("classifies item=%s, send=%s as %s", (itemStatus, sendStatus, expected) => {
    expect(classifyCampaignExecutionOutcome(itemStatus, sendStatus)).toBe(expected);
  });

  it("keeps uncertain delivery separate and reconciles disjoint buckets to total", () => {
    const summary = summarizeCampaignExecutionOutcomes([
      { itemStatus: "queued", sendStatus: null, count: "2" },
      { itemStatus: "sending", sendStatus: "sending", count: 1 },
      { itemStatus: "sent", sendStatus: "accepted", count: 3 },
      { itemStatus: "sent", sendStatus: "sandbox", count: 2 },
      { itemStatus: "failed", sendStatus: "uncertain", count: 1 },
      { itemStatus: "sent", sendStatus: "bounced", count: 1 },
      { itemStatus: "failed", sendStatus: "failed", count: 1 },
      { itemStatus: "skipped", sendStatus: "blocked", count: 1 },
      { itemStatus: "sent", sendStatus: null, count: 1 },
    ]);
    expect(summary).toEqual({
      total: 13,
      queued: 2,
      processing: 1,
      accepted: 3,
      sandbox: 2,
      uncertain: 1,
      bounced: 1,
      failed: 1,
      skipped: 1,
      unclassified: 1,
    });
    expect(summary.accepted + summary.sandbox).toBe(5);
    expect(summary.uncertain).toBe(1);
    expect(
      summary.queued + summary.processing + summary.accepted + summary.sandbox + summary.uncertain +
        summary.bounced + summary.failed + summary.skipped + summary.unclassified,
    ).toBe(summary.total);
  });
});
