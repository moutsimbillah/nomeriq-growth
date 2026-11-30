import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/lib/utils";

const mocks = vi.hoisted(() => ({
  assertSameOrigin: vi.fn(),
  requireEditor: vi.fn(),
  processNextCampaignItem: vi.fn(),
  startCampaignExecutionRun: vi.fn(),
  finishCampaignExecutionRun: vi.fn(),
}));

vi.mock("@/lib/auth/request", () => ({ assertSameOrigin: mocks.assertSameOrigin }));
vi.mock("@/lib/auth/session", () => ({ requireEditor: mocks.requireEditor }));
vi.mock("@/lib/services/campaigns", () => ({ processNextCampaignItem: mocks.processNextCampaignItem }));
vi.mock("@/lib/services/campaign-execution-telemetry", () => ({
  startCampaignExecutionRun: mocks.startCampaignExecutionRun,
  finishCampaignExecutionRun: mocks.finishCampaignExecutionRun,
}));

import { POST } from "@/app/api/campaigns/[id]/send-next/route";

const request = () => new Request("http://localhost/api/campaigns/campaign-1/send-next", { method: "POST" });
const context = { params: Promise.resolve({ id: "campaign-1" }) };

describe("manual campaign step route telemetry", () => {
  afterEach(() => vi.resetAllMocks());

  it("records a held founder_step as partial rather than completed", async () => {
    mocks.requireEditor.mockResolvedValue({ id: "editor-1" });
    mocks.startCampaignExecutionRun.mockResolvedValue("run-1");
    mocks.processNextCampaignItem.mockResolvedValue({ outcome: "held", sent: false, done: false });

    const response = await POST(request(), context);

    expect(response.status).toBe(200);
    expect(mocks.startCampaignExecutionRun).toHaveBeenCalledWith("founder_step");
    expect(mocks.processNextCampaignItem).toHaveBeenCalledWith("campaign-1", "editor-1", "run-1");
    expect(mocks.finishCampaignExecutionRun).toHaveBeenCalledWith("run-1", "partial", {
      sent: 0,
      failed: 0,
      skipped: 0,
    });
  });

  it("does not start telemetry before same-origin/editor authorization", async () => {
    mocks.assertSameOrigin.mockImplementation(() => { throw new AppError("Forbidden", 403); });

    const response = await POST(request(), context);

    expect(response.status).toBe(403);
    expect(mocks.requireEditor).not.toHaveBeenCalled();
    expect(mocks.startCampaignExecutionRun).not.toHaveBeenCalled();
    expect(mocks.finishCampaignExecutionRun).not.toHaveBeenCalled();
  });

  it("records only a fixed failure summary when a step throws", async () => {
    mocks.requireEditor.mockResolvedValue({ id: "editor-1" });
    mocks.startCampaignExecutionRun.mockResolvedValue("run-2");
    mocks.processNextCampaignItem.mockRejectedValue(new Error("private provider detail"));

    const response = await POST(request(), context);

    expect(response.status).toBe(500);
    expect(mocks.finishCampaignExecutionRun).toHaveBeenCalledWith("run-2", "failed", {
      errorCode: "founder_step_failed",
      errorSummary: "The manual campaign step did not finish.",
    });
    expect(await response.text()).not.toContain("private provider detail");
  });
});
