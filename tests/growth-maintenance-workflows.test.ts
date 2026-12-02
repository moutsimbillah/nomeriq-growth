import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { countUnconfirmedSentCopies } from "../scripts/maintenance-drain-query";
import {
  activateCaddyHold,
  canMarkDeployment,
  countEstablishedTcpEntries,
  DRAIN_QUIET_WINDOW_MS,
  isDrainQuiet,
  queuesMatch,
  restoreCaddyAndTimers,
  stopAppAndConfirm,
  stopTimersInOrder,
  waitForStableDrain,
  type DrainSnapshot,
  type WorkflowState,
} from "../scripts/growth-maintenance-workflows";

const quietSnapshot: DrainSnapshot = {
  activeTcpEntries: 0,
  activeServices: 0,
  activeOutboundSends: 0,
  uncertainOutboundSends: 0,
  unresolvedSentCopies: 0,
  activeCampaignItems: 0,
  activeCampaigns: 0,
  queuedOutboundCount: 2,
  queuedOutboundDigest: "outbound-queue-sha",
  queuedCampaignItemCount: 3,
  queuedCampaignItemDigest: "campaign-queue-sha",
};

function fakeClock() {
  let time = 0;
  return {
    now: () => time,
    sleep: async (ms: number) => { time += ms; },
  };
}

function state(): WorkflowState {
  return { phase: "draining", stoppedTimers: [] };
}

describe("maintenance drain gate", () => {
  it("counts only established TCP sockets touching the Growth listener port", () => {
    const proc = [
      "sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode",
      "0: 0100007F:0C1C 0100007F:C350 01 00000000:00000000 00:00000000 00000000 1000 0 1",
      "1: 0100007F:C350 0100007F:0C1C 01 00000000:00000000 00:00000000 00000000 1000 0 2",
      "2: 00000000:0C1C 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 3",
      "3: 0100007F:0C1C 0100007F:C351 06 00000000:00000000 00:00000000 00000000 1000 0 4",
      "4: 0100007F:C350 0100007F:0BB8 01 00000000:00000000 00:00000000 00000000 1000 0 5",
    ].join("\n");
    expect(countEstablishedTcpEntries(proc, "0C1C")).toBe(2);
  });

  it("does not treat an active campaign as a drained workload", () => {
    expect(isDrainQuiet({ ...quietSnapshot, activeCampaigns: 1 })).toBe(false);
  });

  it("does not treat an uncertain SMTP result as a drained workload", () => {
    expect(isDrainQuiet({ ...quietSnapshot, uncertainOutboundSends: 1 })).toBe(false);
  });

  it("does not treat an accepted message without a confirmed Sent copy as drained", () => {
    expect(isDrainQuiet({ ...quietSnapshot, unresolvedSentCopies: 1 })).toBe(false);
  });

  it("waits for SMTP and active requests to finish, then requires a full quiet window", async () => {
    const clock = fakeClock();
    let samples = 0;
    const result = await waitForStableDrain({
      baseline: quietSnapshot,
      clock,
      quietWindowMs: 20,
      pollIntervalMs: 10,
      maxWaitMs: 100,
      sample: async () => {
        samples += 1;
        if (samples === 1) return { ...quietSnapshot, activeOutboundSends: 1 };
        if (samples === 2) return { ...quietSnapshot, activeTcpEntries: 1 };
        return quietSnapshot;
      },
    });
    expect(samples).toBe(5);
    expect(clock.now()).toBe(40);
    expect(isDrainQuiet(result)).toBe(true);
  });

  it("refuses to drain if the identity of queued work changes", async () => {
    await expect(waitForStableDrain({
      baseline: quietSnapshot,
      clock: fakeClock(),
      quietWindowMs: 10,
      pollIntervalMs: 5,
      sample: async () => ({ ...quietSnapshot, queuedOutboundDigest: "changed" }),
    })).rejects.toThrow("QUEUE_CHANGED_DURING_DRAIN");
    expect(queuesMatch(quietSnapshot, { ...quietSnapshot, queuedOutboundCount: 1 })).toBe(false);
    expect(canMarkDeployment("draining")).toBe(false);
  });

  it("fails closed when requests or sends do not drain before the deadline", async () => {
    await expect(waitForStableDrain({
      baseline: quietSnapshot,
      clock: fakeClock(),
      quietWindowMs: 10,
      pollIntervalMs: 5,
      maxWaitMs: 15,
      sample: async () => ({ ...quietSnapshot, activeCampaignItems: 1 }),
    })).rejects.toThrow("DRAIN_NOT_ESTABLISHED");
    expect(canMarkDeployment("draining")).toBe(false);
  });

  it("resets the quiet window while a timer-backed service is still active", async () => {
    const clock = fakeClock();
    let samples = 0;
    await waitForStableDrain({
      baseline: quietSnapshot,
      clock,
      quietWindowMs: 20,
      pollIntervalMs: 10,
      maxWaitMs: 100,
      sample: async () => {
        samples += 1;
        return samples === 1 ? { ...quietSnapshot, activeServices: 1 } : quietSnapshot;
      },
    });
    expect(samples).toBe(4);
    expect(clock.now()).toBe(30);
  });

  it("waits through the SMTP and Sent-copy timeout budget plus the quiet window before app stop", async () => {
    const clock = fakeClock();
    let stopAt = -1;
    const result = await waitForStableDrain({
      baseline: quietSnapshot,
      clock,
      quietWindowMs: DRAIN_QUIET_WINDOW_MS,
      pollIntervalMs: 10_000,
      maxWaitMs: 600_000,
      sample: async () => clock.now() < 170_000
        ? { ...quietSnapshot, activeTcpEntries: 1, activeOutboundSends: 1 }
        : quietSnapshot,
    });
    stopAppAndConfirm(state(), {
      save: () => {},
      stop: () => { stopAt = clock.now(); },
      readback: () => ({ activeState: "inactive", mainPid: "0", result: "success", exitStatus: "0" }),
      isClean: (r) => r.activeState === "inactive" && r.mainPid === "0" && r.result === "success" && r.exitStatus === "0",
    });
    expect(isDrainQuiet(result)).toBe(true);
    expect(stopAt).toBe(470_000);
  });

  it("keeps an accepted send older than five minutes blocking app stop until its Sent copy is confirmed", async () => {
    const raw = new PGlite();
    await raw.waitReady;
    try {
      await raw.exec(`CREATE TABLE messages (
        id uuid PRIMARY KEY, draft_id uuid, direction text, is_sandbox boolean,
        sent_copy_saved_at timestamptz, sent_at timestamptz
      );
      CREATE TABLE outbound_sends (draft_id uuid, status text);`);
      const messageId = "00000000-0000-4000-8000-000000000001";
      const draftId = "00000000-0000-4000-8000-000000000002";
      await raw.query(
        `INSERT INTO messages (id, draft_id, direction, is_sandbox, sent_copy_saved_at, sent_at)
         VALUES ($1, $2, 'outbound', false, NULL, now() - interval '6 minutes')`,
        [messageId, draftId],
      );
      await raw.query("INSERT INTO outbound_sends (draft_id, status) VALUES ($1, 'accepted')", [draftId]);
      const queryClient = {
        query: async <T>(text: string) => {
          const result = await raw.query<T>(text);
          return { rows: result.rows as T[], rowCount: result.affectedRows ?? result.rows.length };
        },
      };
      const sample = async (): Promise<DrainSnapshot> => ({
        ...quietSnapshot,
        unresolvedSentCopies: await countUnconfirmedSentCopies(queryClient),
      });
      let stopCalls = 0;
      const drainAndStop = async () => {
        await waitForStableDrain({
          baseline: quietSnapshot,
          clock: fakeClock(),
          quietWindowMs: 20,
          pollIntervalMs: 10,
          maxWaitMs: 20,
          sample,
        });
        stopAppAndConfirm(state(), {
          save: () => {},
          stop: () => { stopCalls += 1; },
          readback: () => ({ activeState: "inactive", mainPid: "0", result: "success", exitStatus: "0" }),
          isClean: (r) => r.activeState === "inactive" && r.mainPid === "0" && r.result === "success" && r.exitStatus === "0",
        });
      };

      expect(await countUnconfirmedSentCopies(queryClient)).toBe(1);
      await expect(drainAndStop()).rejects.toThrow("DRAIN_NOT_ESTABLISHED");
      expect(stopCalls).toBe(0);

      await raw.query("UPDATE messages SET sent_copy_saved_at = now() WHERE id = $1", [messageId]);
      expect(await countUnconfirmedSentCopies(queryClient)).toBe(0);
      await drainAndStop();
      expect(stopCalls).toBe(1);
    } finally {
      await raw.close();
    }
  });
});

describe("hold activation and partial timer-stop failures", () => {
  it("restores the original Caddy config when validation fails", () => {
    const s = state();
    const calls: string[] = [];
    let validations = 0;
    expect(() => activateCaddyHold(s, {
      save: () => calls.push("save"),
      writeHold: () => calls.push("write-hold"),
      validate: () => { calls.push("validate"); if (validations++ === 0) throw new Error("invalid"); },
      reload: () => calls.push("reload"),
      verify503: () => calls.push("verify-503"),
      restoreOriginal: () => calls.push("restore-original"),
      verifyHealthy: () => calls.push("verify-healthy"),
    })).toThrow("CADDY_HOLD_ACTIVATION_FAILED_ORIGINAL_RESTORED");
    expect(calls).toContain("restore-original");
    expect(calls).toContain("verify-healthy");
    expect(s.phase).toBe("activation_failed");
  });

  it.each(["write", "reload"] as const)("restores the original Caddy config when the hold %s fails", (failedStep) => {
    const s = state();
    const calls: string[] = [];
    let writes = 0;
    let reloads = 0;
    expect(() => activateCaddyHold(s, {
      save: () => {},
      writeHold: () => { calls.push("write"); if (failedStep === "write" && writes++ === 0) throw new Error("write failed"); },
      validate: () => calls.push("validate"),
      reload: () => { calls.push("reload"); if (failedStep === "reload" && reloads++ === 0) throw new Error("reload failed"); },
      verify503: () => calls.push("verify-503"),
      restoreOriginal: () => calls.push("restore-original"),
      verifyHealthy: () => calls.push("verify-healthy"),
    })).toThrow("CADDY_HOLD_ACTIVATION_FAILED_ORIGINAL_RESTORED");
    expect(calls).toContain("restore-original");
    expect(s.phase).toBe("activation_failed");
  });

  it("reports Caddy rollback failure without claiming either configuration is safe", () => {
    const s = state();
    expect(() => activateCaddyHold(s, {
      save: () => {},
      writeHold: () => {},
      validate: () => {},
      reload: () => { throw new Error("reload failed"); },
      verify503: () => {},
      restoreOriginal: () => { throw new Error("restore failed"); },
      verifyHealthy: () => {},
    })).toThrow("CADDY_HOLD_ACTIVATION_AND_ROLLBACK_FAILED");
    expect(s.phase).toBe("activation_rollback_failed");
    expect(canMarkDeployment(s.phase)).toBe(false);
  });

  it("records exactly the timers stopped before a later timer-stop failure", () => {
    const s = state();
    const actual = new Set<string>();
    expect(() => stopTimersInOrder(s, ["sends.timer", "research.timer", "followups.timer"], {
      save: () => {},
      stop: (unit) => {
        if (unit === "research.timer") throw new Error("stop failed");
        actual.add(unit);
      },
      isInactive: (unit) => actual.has(unit),
    })).toThrow("TIMER_STOP_FAILED_HOLD_REMAINS");
    expect(s.phase).toBe("stopping_timers");
    expect(s.stoppedTimers).toEqual(["sends.timer"]);
    expect(canMarkDeployment(s.phase)).toBe(false);
  });
});

describe("application stop and restoration rollback", () => {
  it("does not mark the hold active after a timed-out or unclean app stop", () => {
    const s = state();
    expect(() => stopAppAndConfirm(s, {
      save: () => {},
      stop: () => { throw new Error("systemd timeout"); },
      readback: () => ({ activeState: "failed", mainPid: "0", result: "timeout", exitStatus: "9" }),
      isClean: (r) => r.activeState === "inactive" && r.mainPid === "0" && r.result === "success" && r.exitStatus === "0",
    })).toThrow("APPLICATION_GRACEFUL_STOP_FAILED_HOLD_REMAINS");
    expect(s.phase).toBe("app_stop_failed");
    expect(canMarkDeployment(s.phase)).toBe(false);
  });

  it("restores timers under the 503 hold before exposing public access", () => {
    const s = state();
    s.phase = "deployment_started";
    s.deploymentStartedAt = "2026-12-01T00:00:00.000Z";
    const calls: string[] = [];
    const active = new Set<string>();
    expect(() => restoreCaddyAndTimers(s, ["sends.timer"], {
      save: () => calls.push("save"),
      restoreCaddy: () => calls.push("restore-caddy"),
      validateCaddy: () => calls.push("validate-original"),
      reloadCaddy: () => calls.push("reload-original"),
      verifyHealthy: () => { calls.push("verify-public-health"); throw new Error("public health failed"); },
      reinstateHold: () => calls.push("reinstate-hold"),
      startTimers: (units) => { calls.push("start-timers"); units.forEach((unit) => active.add(unit)); },
      stopTimer: (unit) => { calls.push(`stop:${unit}`); active.delete(unit); },
      timerActive: (unit) => active.has(unit),
      timerEnabled: () => true,
    })).toThrow("CADDY_RESTORE_FAILED_HOLD_REESTABLISHED");
    expect(calls.indexOf("start-timers")).toBeLessThan(calls.indexOf("restore-caddy"));
    expect(calls).toContain("verify-public-health");
    expect(calls).toContain("stop:sends.timer");
    expect(calls).toContain("reinstate-hold");
    expect(calls.indexOf("reinstate-hold")).toBeLessThan(calls.indexOf("stop:sends.timer"));
    expect(active.size).toBe(0);
    expect(s.phase).toBe("deployment_started");
  });

  it("stops timers already restarted and reinstates the hold after partial restoration failure", () => {
    const s = state();
    s.phase = "caddy_restored";
    const active = new Set<string>();
    const calls: string[] = [];
    expect(() => restoreCaddyAndTimers(s, ["sends.timer", "research.timer"], {
      save: () => {},
      restoreCaddy: () => {},
      validateCaddy: () => {},
      reloadCaddy: () => {},
      verifyHealthy: () => {},
      reinstateHold: () => calls.push("reinstate-hold"),
      startTimers: (units) => {
        active.add(units[0]);
        throw new Error("partial start failed");
      },
      stopTimer: (unit) => { active.delete(unit); calls.push(`stop:${unit}`); },
      timerActive: (unit) => active.has(unit),
      timerEnabled: () => true,
    })).toThrow("TIMER_RESTORE_FAILED_HOLD_REESTABLISHED");
    expect(calls).toContain("stop:sends.timer");
    expect(calls).toContain("reinstate-hold");
    expect(active.size).toBe(0);
    expect(s.phase).toBe("timer_restore_failed");
  });

  it("reports rollback failure without claiming restoration", () => {
    const s = state();
    s.phase = "caddy_restored";
    const active = new Set<string>();
    expect(() => restoreCaddyAndTimers(s, ["sends.timer"], {
      save: () => {},
      restoreCaddy: () => { throw new Error("restore failed"); },
      validateCaddy: () => {},
      reloadCaddy: () => {},
      verifyHealthy: () => {},
      reinstateHold: () => { throw new Error("rollback failed"); },
      startTimers: (units) => units.forEach((unit) => active.add(unit)),
      stopTimer: (unit) => active.delete(unit),
      timerActive: (unit) => active.has(unit),
      timerEnabled: () => true,
    })).toThrow("CADDY_RESTORE_ROLLBACK_INCOMPLETE");
    expect(s.phase).toBe("restore_rollback_failed");
    expect(s.phase).not.toBe("restored");
  });
});
