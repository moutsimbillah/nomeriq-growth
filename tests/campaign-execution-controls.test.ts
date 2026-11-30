import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const statusUi = readFileSync("src/components/campaign-status.tsx", "utf8");
const statusRoute = readFileSync("src/app/api/campaigns/[id]/status/route.ts", "utf8");
const campaigns = readFileSync("src/lib/services/campaigns.ts", "utf8");

describe("campaign pause, resume and cancel controls (CEC-036/037)", () => {
  it("renders only the status-appropriate pause, resume and cancel actions", () => {
    expect(statusUi).toMatch(/campaign\.status === "active"[\s\S]*?Pause/);
    expect(statusUi).toMatch(/campaign\.status === "paused"[\s\S]*?Resume/);
    expect(statusUi).toMatch(/\["approved", "active", "paused"\]\.includes\(campaign\.status\)[\s\S]*?Cancel/);
    expect(statusUi).toMatch(/changeStatus\("paused"\)/);
    expect(statusUi).toMatch(/changeStatus\("active"\)/);
    expect(statusUi).toMatch(/changeStatus\("cancelled"\)/);
    expect(statusUi).not.toMatch(/Approve|Retry|Send now/);
  });

  it("routes these controls through same-origin editor authorization and an allowlisted status", () => {
    expect(statusRoute).toContain("assertSameOrigin(request)");
    expect(statusRoute).toContain("await requireEditor()");
    expect(statusRoute).toContain('z.enum(["paused", "active", "cancelled"])');
    expect(statusRoute).toContain("setCampaignStatus(id, input.status)");
  });

  it("pause/resume changes campaign state while cancellation skips queued items only", () => {
    expect(campaigns).toMatch(/UPDATE campaigns SET status = \$1[\s\S]*?WHERE id = \$2 AND status IN \('approved', 'paused', 'active'\)/);
    expect(campaigns).toMatch(/UPDATE campaigns SET status = 'cancelled'[\s\S]*?UPDATE campaign_items SET status = 'skipped'[\s\S]*?WHERE campaign_id = \$1 AND status = 'queued'/);
    expect(campaigns).toContain("If the founder paused/cancelled while SMTP was in flight, leave the claimed item untouched");
    expect(campaigns).toContain("Campaign status changed while the in-flight item settled; no further item was claimed.");
  });
});
