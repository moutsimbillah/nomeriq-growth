import React from "react";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NO_PER_MINUTE_LABEL } from "@/lib/campaigns/pacing";
import { compileTsx } from "./helpers/tsx-loader";

/**
 * The campaign screens, rendered from the real shipped TSX. Next preserves JSX, so the presentational
 * module is compiled here; only the presentation children (`./ui`) are stubbed, because they import
 * server-side modules this test does not need. This proves the markup the founder actually sees — the
 * empty per-minute label, a named failing draft, an overdue sync, a named skip.
 */

const code = compileTsx("src/components/campaign-ui.tsx");
const executionCenter = readFileSync("src/components/campaign-execution-center.tsx", "utf8");
const nativeRequire = createRequire(import.meta.url);

function load(id: string) {
  if (id === "./ui") {
    return {
      Notice: ({ children, title }: { children?: React.ReactNode; title?: React.ReactNode }) =>
        React.createElement("div", { "data-notice": "1" }, title, children),
    };
  }
  return nativeRequire(id);
}

const components = (() => {
  const mod = { exports: {} as Record<string, React.ComponentType<any>> };
  new Function("require", "module", "exports", code)(load, mod, mod.exports);
  return mod.exports;
})();

const render = (name: string, props: object = {}) =>
  renderToStaticMarkup(React.createElement(components[name], props));

describe("the honest mailbox sync line renders its verdict loudly", () => {
  it("spells an overdue sync out and never invents a next-sync claim", () => {
    const html = render("MailboxSyncStatusLine", {
      status: { verdict: "overdue", at: "2026-11-22T10:00:00.000Z", ageMinutes: 55 },
      atLabel: "22 Nov 2026, 15:00",
    });
    expect(html).toContain("Last sync");
    expect(html).toContain("22 Nov 2026, 15:00");
    expect(html).toContain("overdue");
    expect(html).toContain('data-sync-verdict="overdue"');
    expect(html).toContain("text-rust"); // loud
    expect(html).toContain("Auto-sync every 15 minutes");
    expect(html).not.toContain("next sync");
  });

  it("renders succeeded and never honestly", () => {
    expect(
      render("MailboxSyncStatusLine", {
        status: { verdict: "succeeded", at: "2026-11-22T11:55:00.000Z", ageMinutes: 5 },
        atLabel: "22 Nov 2026, 16:55",
      }),
    ).toContain('data-sync-verdict="succeeded"');
    const never = render("MailboxSyncStatusLine", {
      status: { verdict: "never", at: null, ageMinutes: null },
      atLabel: null,
    });
    expect(never).toContain('data-sync-verdict="never"');
    expect(never).toContain("Last sync");
  });

  it("shows a failed run's own reason and never leaves a bare 'failed'", () => {
    const withReason = render("MailboxSyncStatusLine", {
      status: {
        verdict: "failed",
        at: "2026-11-22T10:00:00.000Z",
        ageMinutes: 120,
        reason: "IMAP login failed for moutsim@nomeriq.com.",
      },
      atLabel: "22 Nov 2026, 15:00",
    });
    expect(withReason).toContain('data-sync-verdict="failed"');
    expect(withReason).toContain('data-sync-reason');
    expect(withReason).toContain("IMAP login failed for moutsim@nomeriq.com.");

    // A failed run that recorded no reason says so rather than presenting "failed" as the explanation.
    const noReason = render("MailboxSyncStatusLine", {
      status: { verdict: "failed", at: "2026-11-22T10:00:00.000Z", ageMinutes: 120, reason: null },
      atLabel: "22 Nov 2026, 15:00",
    });
    expect(noReason).toContain("The newest run failed and recorded no reason.");
  });
});

describe("the batch preview panel", () => {
  const preview = {
    matches: 12,
    selected: 12,
    draftIds: ["a", "b", "c"],
    sample: [
      { id: "a", prospectName: "Delta Signals", subject: "A quick question about Delta Signals" },
      { id: "b", prospectName: "Meridian FX", subject: "An idea for Meridian FX" },
    ],
    failing: [{ draftId: "c", rule: "empty_subject", message: "It has an empty subject line." }],
    failingPreviews: [
      { draftId: "c", prospectName: "Broken Draft Co", subject: "", message: "It has an empty subject line." },
    ],
    ready: false,
  };

  it("shows the live count and a few of the emails that will go", () => {
    const html = render("CampaignBatchPreviewPanel", { preview, loading: false, error: null });
    expect(html).toContain("12");
    expect(html).toContain("Delta Signals");
    expect(html).toContain("Meridian FX");
  });

  it("names the failing draft rather than hiding it behind the count", () => {
    const html = render("CampaignBatchPreviewPanel", { preview, loading: false, error: null });
    expect(html).toContain("Broken Draft Co");
    expect(html).toContain("It has an empty subject line.");
    expect(html).toContain("failed the check");
  });

  it("shows a loading state and an error verbatim", () => {
    expect(render("CampaignBatchPreviewPanel", { preview: null, loading: true, error: null })).toContain(
      "Counting matching drafts",
    );
    expect(
      render("CampaignBatchPreviewPanel", { preview: null, loading: false, error: "the backend said no" }),
    ).toContain("the backend said no");
  });
});

describe("the per-minute control never leaves an empty value looking unset", () => {
  it("labels the sanctioned empty value explicitly", () => {
    expect(NO_PER_MINUTE_LABEL).toBe("No per-minute limit — sends go back to back");
    const html = render("PerMinuteControl", {
      value: "",
      onChange: () => {},
      summary: NO_PER_MINUTE_LABEL,
      hint: "Leave it empty for no per-minute limit.",
    });
    expect(html).toContain("No per-minute limit — sends go back to back");
    expect(html).toContain('placeholder="Empty"');
  });
});

describe("campaign outcomes keep delivery states distinct", () => {
  it("labels SMTP acceptance, sandbox, uncertainty, bounce, and pending rows separately", () => {
    const html = render("CampaignOutcomeSummary", {
      compact: true,
      counts: {
        total: 9,
        accepted: 1,
        sandbox: 1,
        uncertain: 1,
        bounced: 1,
        failed: 1,
        skipped: 1,
        processing: 1,
        queued: 1,
        unclassified: 1,
      },
    });
    expect(html).toContain("SMTP accepted");
    expect(html).toContain("Sandbox");
    expect(html).toContain("Uncertain");
    expect(html).toContain("Bounced");
    expect(html).toContain("Marked sending");
    expect(html).toContain("No delivery record");
    expect(html).toContain("Persisted execution outcomes for 9 recipients");
    expect(html).not.toContain("Inbox delivered");
  });
});

describe("the run journal names every skip", () => {
  it("renders each skip with its reason", () => {
    const html = render("CampaignJournalList", {
      entries: [
        { id: "1", level: "item_skipped", reason: "The prospect opted out.", draftId: "d1", createdAt: "" },
        { id: "2", level: "auto_start_held", reason: "Missed by over 24 hours.", draftId: null, createdAt: "" },
      ],
    });
    expect(html).toContain("Skipped");
    expect(html).toContain("The prospect opted out.");
    expect(html).toContain("Not auto-started");
    expect(html).toContain("Missed by over 24 hours.");
  });

  it("renders nothing when there are no entries", () => {
    expect(render("CampaignJournalList", { entries: [] })).toBe("");
  });
});

describe("the approve button states exactly how many emails it queues", () => {
  it("pluralises the count", () => {
    expect(render("CampaignApproveButton", { count: 7, disabled: false, pending: false, onClick: () => {} })).toContain(
      "Approve and queue 7 emails",
    );
    expect(render("CampaignApproveButton", { count: 1, disabled: false, pending: false, onClick: () => {} })).toContain(
      "Approve and queue 1 email",
    );
  });
});

describe("the builder and list share one pacing sentence and one schedule conversion", () => {
  const builder = readFileSync("src/components/campaign-builder.tsx", "utf8");
  const status = readFileSync("src/components/campaign-status.tsx", "utf8");

  it("both use the shared per-minute copy", () => {
    expect(builder).toMatch(/NO_PER_MINUTE_LABEL/);
    expect(builder).toMatch(/perMinuteSummary/);
    expect(status).toMatch(/NO_PER_MINUTE_LABEL|perMinuteSummary/);
  });

  it("the builder converts the entered start through the workspace zone and sends the founder's authorisation", () => {
    expect(builder).toMatch(/zonedWallClockToUtc/);
    expect(builder).toMatch(/\/api\/campaigns\/preview/);
    expect(builder).toMatch(/\/api\/campaigns"/);
    expect(builder).toMatch(/approveBatch: true/);
    expect(builder).toMatch(/authorize: true/);
  });

  it("the list can pause, resume, cancel, start a manual campaign and save pacing while running", () => {
    expect(status).toMatch(/\/status/);
    expect(status).toMatch(/\/start/);
    expect(status).toMatch(/\/pacing/);
  });
});

describe("campaign execution telemetry presentation", () => {
  it("includes status, stage, wait reason, attempts and stale/API error labels", () => {
    expect(executionCenter).toContain("data-runtime-status={runtimeStatus(data)}");
    expect(executionCenter).toContain("Persisted stage:");
    expect(executionCenter).toContain("Persisted action:");
    expect(executionCenter).toContain("Elapsed campaign time:");
    expect(executionCenter).toContain("Configured sending limits:");
    expect(executionCenter).toContain("Waiting reason:");
    expect(executionCenter).toContain("attempt.attemptNumber");
    expect(executionCenter).toContain("attempt.senderEmail");
    expect(executionCenter).toContain("showing the last saved snapshot, which may be stale");
    expect(executionCenter).toContain("API disconnected");
    expect(executionCenter).toContain('params.set("sender", sender)');
    expect(executionCenter).toContain('params.set("prospect", prospect)');
    expect(executionCenter).toContain('params.set("activityQuery", activityQuery)');
    expect(executionCenter).toContain("data.senderCounts.map");
    expect(executionCenter).toContain("data.completionSummary.completedRuns");
    expect(executionCenter).toContain("Completion (latest 100 persisted runs):");
    expect(executionCenter).toContain("formatMaybeDate(data.completionSummary.latestFinishedAt, timezone)");
    expect(executionCenter).toContain("cec-overview");
    expect(executionCenter).toContain("cec-recipients");
    expect(executionCenter).toContain("Next permitted time");
    expect(executionCenter).toContain("Persisted attempts ({item.attemptCount})");
    expect(executionCenter).toContain("attempt.retryReason");
    expect(executionCenter).toContain("No source-backed reason is recorded for this outcome.");
    expect(executionCenter).toContain("attempt.errorCode || attempt.errorSummary || attempt.retryReason");
    expect(executionCenter).toContain('fetch("/api/health", { cache: "no-store" })');
    expect(executionCenter).toContain("API / database health:");
    expect(executionCenter).toContain("does not prove campaign worker health or scheduler cadence");
    expect(executionCenter).toContain("Export current page");
    expect(executionCenter).toContain("Export includes only the currently loaded filtered page");
    expect(executionCenter).toContain("journalPageCsv(data.activity.rows)");
    expect(executionCenter).toContain("const safe = /^\\s*[=+\\-@]/.test(value)");
    expect(executionCenter).toContain("event.nextExpectedAt");
    expect(executionCenter).toContain("Next permitted: {formatMaybeDate(event.nextExpectedAt, timezone)}");
  });
  it("distinguishes each documented runtime state", () => {
    for (const status of ["scheduled", "waiting", "processing", "stalled", "paused", "cancelled", "completed", "failed", "partial", "interrupted", "unknown"])
      expect(executionCenter).toContain(`"${status}"`);
    expect(executionCenter).toContain("leaseExpiresAt");
  });
  it("paginates runs, events and attempts and polls persisted data only while visible", () => {
    expect(executionCenter).toContain("Execution run history");
    expect(executionCenter).toContain('runLimit: "25"');
    expect(executionCenter).toContain("Next runs");
    expect(executionCenter).toContain('eventLimit: "25"');
    expect(executionCenter).toContain('attemptLimit: "25"');
    expect(executionCenter).toContain("Next events");
    expect(executionCenter).toContain("Next attempts");
    expect(executionCenter).toContain('document.visibilityState === "visible"');
    expect(executionCenter).toContain("5_000");
    expect(executionCenter).toContain("does not prove campaign worker health or scheduler cadence");
  });
});
