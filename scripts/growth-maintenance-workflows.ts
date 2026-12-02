export interface DrainSnapshot {
  activeTcpEntries: number;
  activeServices: number;
  activeOutboundSends: number;
  uncertainOutboundSends: number;
  unresolvedSentCopies: number;
  activeCampaignItems: number;
  activeCampaigns: number;
  queuedOutboundCount: number;
  queuedOutboundDigest: string;
  queuedCampaignItemCount: number;
  queuedCampaignItemDigest: string;
}

export interface DrainClock {
  now(): number;
  sleep(milliseconds: number): Promise<void>;
}

export const DRAIN_QUIET_WINDOW_MS = 300_000;
export const DRAIN_POLL_INTERVAL_MS = 5_000;
export const DRAIN_MAX_WAIT_MS = 15 * 60_000;

export function isDrainQuiet(snapshot: DrainSnapshot): boolean {
  return snapshot.activeTcpEntries === 0 &&
    snapshot.activeServices === 0 &&
    snapshot.activeOutboundSends === 0 &&
    snapshot.uncertainOutboundSends === 0 &&
    snapshot.unresolvedSentCopies === 0 &&
    snapshot.activeCampaignItems === 0 &&
    snapshot.activeCampaigns === 0;
}

export function queuesMatch(before: DrainSnapshot, after: DrainSnapshot): boolean {
  return before.queuedOutboundCount === after.queuedOutboundCount &&
    before.queuedOutboundDigest === after.queuedOutboundDigest &&
    before.queuedCampaignItemCount === after.queuedCampaignItemCount &&
    before.queuedCampaignItemDigest === after.queuedCampaignItemDigest;
}

export function countEstablishedTcpEntries(contents: string, portHex: string): number {
  let entries = 0;
  for (const line of contents.split(/\r?\n/).slice(1)) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 4 || columns[3] !== "01") continue;
    if ([columns[1], columns[2]].some((endpoint) =>
      endpoint.slice(endpoint.lastIndexOf(":") + 1).toUpperCase() === portHex.toUpperCase(),
    )) entries += 1;
  }
  return entries;
}

export async function waitForStableDrain(input: {
  sample(): Promise<DrainSnapshot>;
  baseline: DrainSnapshot;
  clock: DrainClock;
  quietWindowMs?: number;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  onSample?(snapshot: DrainSnapshot, quietForMs: number): void;
}): Promise<DrainSnapshot> {
  const quietWindowMs = input.quietWindowMs ?? DRAIN_QUIET_WINDOW_MS;
  const pollIntervalMs = input.pollIntervalMs ?? DRAIN_POLL_INTERVAL_MS;
  const maxWaitMs = input.maxWaitMs ?? DRAIN_MAX_WAIT_MS;
  const startedAt = input.clock.now();
  let quietSince: number | null = null;

  while (input.clock.now() - startedAt <= maxWaitMs) {
    const snapshot = await input.sample();
    if (!queuesMatch(input.baseline, snapshot)) {
      throw new Error("QUEUE_CHANGED_DURING_DRAIN");
    }
    if (isDrainQuiet(snapshot)) {
      quietSince ??= input.clock.now();
      const quietForMs = input.clock.now() - quietSince;
      input.onSample?.(snapshot, quietForMs);
      if (quietForMs >= quietWindowMs) return snapshot;
    } else {
      quietSince = null;
      input.onSample?.(snapshot, 0);
    }
    await input.clock.sleep(pollIntervalMs);
  }
  throw new Error("DRAIN_NOT_ESTABLISHED");
}

export interface WorkflowState {
  phase: string;
  stoppedTimers: string[];
  deploymentStartedAt?: string | null;
}

export function canMarkDeployment(phase: string): boolean {
  return phase === "held";
}

export function activateCaddyHold(
  state: WorkflowState,
  ops: {
    save(): void;
    writeHold(): void;
    validate(): void;
    reload(): void;
    verify503(): void;
    restoreOriginal(): void;
    verifyHealthy(): void;
  },
): void {
  state.phase = "caddy_locked";
  ops.save();
  try {
    ops.writeHold();
    ops.validate();
    ops.reload();
    ops.verify503();
  } catch {
    try {
      ops.restoreOriginal();
      ops.validate();
      ops.reload();
      ops.verifyHealthy();
      state.phase = "activation_failed";
      ops.save();
      throw new Error("CADDY_HOLD_ACTIVATION_FAILED_ORIGINAL_RESTORED");
    } catch (rollbackError) {
      if (rollbackError instanceof Error && rollbackError.message === "CADDY_HOLD_ACTIVATION_FAILED_ORIGINAL_RESTORED") {
        throw rollbackError;
      }
      state.phase = "activation_rollback_failed";
      ops.save();
      throw new Error("CADDY_HOLD_ACTIVATION_AND_ROLLBACK_FAILED");
    }
  }
}

export function stopTimersInOrder(
  state: WorkflowState,
  units: readonly string[],
  ops: { save(): void; stop(unit: string): void; isInactive(unit: string): boolean },
): void {
  state.phase = "stopping_timers";
  ops.save();
  for (const unit of units) {
    try {
      ops.stop(unit);
      if (!ops.isInactive(unit)) throw new Error("TIMER_STOP_READBACK_FAILED");
    } catch {
      ops.save();
      throw new Error("TIMER_STOP_FAILED_HOLD_REMAINS");
    }
    state.stoppedTimers.push(unit);
    ops.save();
  }
}

export function stopAppAndConfirm(
  state: WorkflowState,
  ops: {
    save(): void;
    stop(): void;
    readback(): { activeState: string; mainPid: string; result: string; exitStatus: string };
    isClean(readback: { activeState: string; mainPid: string; result: string; exitStatus: string }): boolean;
  },
): void {
  state.phase = "stopping_app";
  ops.save();
  try {
    ops.stop();
    if (!ops.isClean(ops.readback())) throw new Error("APPLICATION_GRACEFUL_STOP_NOT_CONFIRMED");
  } catch {
    state.phase = "app_stop_failed";
    ops.save();
    throw new Error("APPLICATION_GRACEFUL_STOP_FAILED_HOLD_REMAINS");
  }
  state.phase = "held";
  ops.save();
}

export function restoreCaddyAndTimers(
  state: WorkflowState,
  units: readonly string[],
  ops: {
    save(): void;
    restoreCaddy(): void;
    validateCaddy(): void;
    reloadCaddy(): void;
    verifyHealthy(): void;
    reinstateHold(): void;
    startTimers(units: readonly string[]): void;
    stopTimer(unit: string): void;
    timerActive(unit: string): boolean;
    timerEnabled(unit: string): boolean;
    finalPhase?: string;
  },
): void {
  const stopRestoredTimers = (): boolean => {
    let rollbackOk = true;
    for (const unit of units) {
      try {
        if (!ops.timerActive(unit)) continue;
        ops.stopTimer(unit);
        if (ops.timerActive(unit)) rollbackOk = false;
      } catch {
        rollbackOk = false;
      }
    }
    return rollbackOk;
  };

  // Keep the public/manual dispatch gate in place until every previously active timer is restored.
  try {
    ops.startTimers(units);
    if (units.some((unit) => !ops.timerActive(unit) || !ops.timerEnabled(unit))) throw new Error("TIMER_RESTORE_READBACK_FAILED");
  } catch {
    const timersStopped = stopRestoredTimers();
    let holdReinstated = true;
    try {
      ops.reinstateHold();
    } catch {
      holdReinstated = false;
    }
    const rollbackOk = timersStopped && holdReinstated;
    state.phase = rollbackOk ? "timer_restore_failed" : "restore_rollback_failed";
    ops.save();
    throw new Error(rollbackOk ? "TIMER_RESTORE_FAILED_HOLD_REESTABLISHED" : "TIMER_RESTORE_ROLLBACK_INCOMPLETE");
  }

  try {
    ops.restoreCaddy();
    ops.validateCaddy();
    ops.reloadCaddy();
    ops.verifyHealthy();
    state.phase = "caddy_restored";
    ops.save();
  } catch {
    let holdReinstated = true;
    try {
      ops.reinstateHold();
    } catch {
      holdReinstated = false;
    }
    // Re-close public/manual dispatch before stopping timers if Caddy may have opened.
    const timersStopped = stopRestoredTimers();
    const rollbackOk = timersStopped && holdReinstated;
    state.phase = rollbackOk
      ? (state.deploymentStartedAt ? "deployment_started" : "held")
      : "restore_rollback_failed";
    ops.save();
    throw new Error(rollbackOk ? "CADDY_RESTORE_FAILED_HOLD_REESTABLISHED" : "CADDY_RESTORE_ROLLBACK_INCOMPLETE");
  }

  state.phase = ops.finalPhase ?? "restored";
  ops.save();
}
