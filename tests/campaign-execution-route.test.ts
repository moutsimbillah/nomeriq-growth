import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/lib/utils";

const routeMocks = vi.hoisted(() => ({
  requireEditor: vi.fn(),
  getCampaignExecutionData: vi.fn(),
}));

vi.mock("@/lib/auth/session", () => ({ requireEditor: routeMocks.requireEditor }));
vi.mock("@/lib/services/campaign-execution", () => ({
  getCampaignExecutionData: routeMocks.getCampaignExecutionData,
}));

import { GET } from "@/app/api/campaigns/[id]/execution/route";

const campaignId = "ab2d5720-9fcf-4fd3-8bd4-58484832ef15";

function request(query = "") {
  return new Request(`http://localhost/api/campaigns/${campaignId}/execution${query}`);
}

describe("campaign execution read route", () => {
  afterEach(() => vi.clearAllMocks());

  it("requires an editor and passes bounded filters to the read service", async () => {
    routeMocks.requireEditor.mockResolvedValue({ id: "editor-id" });
    routeMocks.getCampaignExecutionData.mockResolvedValue({ campaign: { id: campaignId } });
    const response = await GET(request("?limit=50&offset=25&status=uncertain&query=Alpha&sender=from%40example.test&prospect=Acme&type=first_contact&reason=timeout&sort=sender&direction=desc&activityQuery=held&eventLimit=11&eventOffset=12&attemptLimit=13&attemptOffset=14&runLimit=15&runOffset=16"), {
      params: Promise.resolve({ id: campaignId }),
    });
    expect(response.status).toBe(200);
    expect(routeMocks.requireEditor).toHaveBeenCalledOnce();
    expect(routeMocks.getCampaignExecutionData).toHaveBeenCalledWith(campaignId, {
      limit: 50,
      offset: 25,
      status: "uncertain",
      query: "Alpha",
      activityLimit: 25,
      activityOffset: 0,
      eventLimit: 11,
      eventOffset: 12,
      attemptLimit: 13,
      attemptOffset: 14,
      runLimit: 15,
      runOffset: 16,
      sender: "from@example.test",
      prospect: "Acme",
      type: "first_contact",
      reason: "timeout",
      sort: "sender",
      direction: "desc",
      activityQuery: "held",
    });
  });

  it("rejects invalid status, excess page size and unknown query keys", async () => {
    routeMocks.requireEditor.mockResolvedValue({ id: "editor-id" });
    for (const query of ["?status=sent", "?limit=101", "?send=true"]) {
      const response = await GET(request(query), { params: Promise.resolve({ id: campaignId }) });
      expect(response.status).toBe(400);
    }
    expect(routeMocks.getCampaignExecutionData).not.toHaveBeenCalled();
  });

  it("returns the authorization failure before reading campaign data", async () => {
    routeMocks.requireEditor.mockRejectedValue(new AppError("Forbidden", 403));
    const response = await GET(request(), { params: Promise.resolve({ id: campaignId }) });
    expect(response.status).toBe(403);
    expect(routeMocks.getCampaignExecutionData).not.toHaveBeenCalled();
  });
});
