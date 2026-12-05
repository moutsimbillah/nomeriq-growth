import { describe, expect, it, vi } from "vitest";

const { getDb } = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock("@/lib/db/client", () => ({ getDb }));

import { listProspectIdentities } from "@/lib/agent/prospect-identities";

describe("identity cursor validation before database access", () => {
  it("rejects a safe-integer full cursor timestamp outside the JavaScript Date range", async () => {
    const timestamp = (8_640_000_000_000_001).toString(36);
    const cursor = `p2.f0000000-0000-4000-8000-000000000001.0.${timestamp}`;
    await expect(listProspectIdentities({ cursor })).rejects.toMatchObject({
      code: "invalid_cursor",
    });
    expect(getDb).not.toHaveBeenCalled();
  });

  it("rejects a malformed incremental cursor before opening the database", async () => {
    await expect(listProspectIdentities({ cursor: "i1.not-a-cursor", checkpoint: "0" })).rejects.toMatchObject({
      code: "unsupported_cursor_version",
    });
    expect(getDb).not.toHaveBeenCalled();
  });
});
