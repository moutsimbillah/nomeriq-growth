import { describe, expect, it, vi } from "vitest";
import { addMaintenanceResponse, canAbortMaintenance, hasNextManualSigOverride, HOLD_TIMER_UNITS, isCleanAppStop, normalizeServingSha, readHealth, removeMaintenanceResponse } from "../scripts/growth-maintenance-hold";

describe("maintenance restore health probe", () => {
  it("closes its loopback connection before the active-request drain check", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      database: "reachable",
      commit: "981885d",
      sendMode: "live",
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(readHealth("981885d", "live")).resolves.toEqual({ commit: "981885d", sendMode: "live" });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:3100/api/health",
        expect.objectContaining({ headers: { connection: "close" } }),
      );
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });
});

const original = [
  "growth.nomeriq.info {",
  "    encode zstd gzip",
  "    reverse_proxy 127.0.0.1:3100",
  "}",
  "",
  ":80 {",
  "    respond 404",
  "}",
  "",
].join("\n");

describe("CEC maintenance hold Caddy patch", () => {
  it("targets only the four reviewed Growth write timers", () => {
    expect(HOLD_TIMER_UNITS).toEqual([
      "growth-cron-sends.timer",
      "growth-cron-research.timer",
      "growth-cron-follow-ups.timer",
      "growth-mailbox-sync.timer",
    ]);
    expect(HOLD_TIMER_UNITS).not.toContain("growth-backup.timer");
  });

  it("inserts a site-scoped terminal 503 before the existing proxy and restores exact text", () => {
    const held = addMaintenanceResponse(original);
    expect(held).toContain(
      'growth.nomeriq.info {\n    # CEC maintenance hold (temporary)\n    respond "Nomeriq Growth is temporarily unavailable during maintenance." 503\n    encode zstd gzip\n',
    );
    expect(held).toContain("reverse_proxy 127.0.0.1:3100");
    expect(removeMaintenanceResponse(held)).toBe(original);
  });

  it("preserves CRLF line endings and restores the exact original bytes", () => {
    const crlf = original.replace(/\n/g, "\r\n");
    const held = addMaintenanceResponse(crlf);
    expect(held).toContain("# CEC maintenance hold (temporary)\r\n");
    expect(held).not.toContain("temporary)\n");
    expect(removeMaintenanceResponse(held)).toBe(crlf);
  });

  it("refuses an ambiguous host block, missing host block, and duplicate hold", () => {
    expect(() => addMaintenanceResponse(`${original}growth.nomeriq.info {\n}\n`)).toThrow("CADDY_HOST_BLOCK_MISMATCH");
    expect(() => addMaintenanceResponse(original.replace("growth.nomeriq.info", "example.com"))).toThrow("CADDY_HOST_BLOCK_MISMATCH");
    expect(() => addMaintenanceResponse(addMaintenanceResponse(original))).toThrow("CADDY_HOLD_ALREADY_PRESENT");
    expect(() => removeMaintenanceResponse(original)).toThrow("CADDY_HOLD_BLOCK_MISMATCH");
  });
});

describe("maintenance restore build identity", () => {
  const holdSha = "a".repeat(40);
  const rollbackSha = "b".repeat(40);

  it("defaults to the held release and permits an explicitly reviewed rollback SHA", () => {
    expect(normalizeServingSha(holdSha)).toBe(holdSha);
    expect(normalizeServingSha(holdSha, rollbackSha)).toBe(rollbackSha);
  });

  it("rejects malformed hold or serving SHAs", () => {
    expect(() => normalizeServingSha("bad")).toThrow("RELEASE_SHA_INVALID");
    expect(() => normalizeServingSha(holdSha, "bad")).toThrow("SERVING_SHA_INVALID");
  });

  it("allows abort only before the deployment-started transition", () => {
    expect(canAbortMaintenance("draining")).toBe(true);
    expect(canAbortMaintenance("stopping_app")).toBe(true);
    expect(canAbortMaintenance("app_stop_failed")).toBe(true);
    expect(canAbortMaintenance("held")).toBe(true);
    expect(canAbortMaintenance("stopping_timers")).toBe(true);
    expect(canAbortMaintenance("deployment_started")).toBe(false);
    expect(canAbortMaintenance("held", "2026-12-01T00:00:00.000Z")).toBe(false);
    expect(canAbortMaintenance("timer_restore_failed", "2026-12-01T00:00:00.000Z")).toBe(false);
    expect(canAbortMaintenance("restored")).toBe(false);
    expect(canAbortMaintenance("aborted")).toBe(false);
  });

  it("accepts only an inactive app with PID 0 and a successful clean systemd exit", () => {
    expect(isCleanAppStop("inactive", "0", "success", "0")).toBe(true);
    expect(isCleanAppStop("active", "123", "success", "0")).toBe(false);
    expect(isCleanAppStop("inactive", "0", "timeout", "9")).toBe(false);
    expect(isCleanAppStop("inactive", "0", "signal", "15")).toBe(false);
    expect(isCleanAppStop("inactive", "123", "success", "0")).toBe(false);
  });

  it("refuses the Next.js signal-handler override without exposing environment values", () => {
    expect(hasNextManualSigOverride("NODE_ENV=production\0")).toBe(false);
    expect(hasNextManualSigOverride("NEXT_MANUAL_SIG_HANDLE=\0")).toBe(false);
    expect(hasNextManualSigOverride("NEXT_MANUAL_SIG_HANDLE=1\0OTHER=value\0")).toBe(true);
  });
});
