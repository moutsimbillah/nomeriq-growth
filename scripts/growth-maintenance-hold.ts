import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fchownSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DRAIN_QUIET_WINDOW_MS,
  DRAIN_POLL_INTERVAL_MS,
  canMarkDeployment,
  countEstablishedTcpEntries,
  isDrainQuiet,
  queuesMatch,
  waitForStableDrain,
  activateCaddyHold,
  restoreCaddyAndTimers,
  stopAppAndConfirm,
  stopTimersInOrder,
  type DrainSnapshot,
} from "./growth-maintenance-workflows";

export const CADDY_MAINTENANCE_BLOCK = [
  "# CEC maintenance hold (temporary)",
  'respond "Nomeriq Growth is temporarily unavailable during maintenance." 503',
].join("\n");

const CADDYFILE = "/etc/caddy/Caddyfile";
const EXPECTED_CADDYFILE_SHA256 = "25574746174cc0dc0026cc5aaedc05ab847087dad412fad1de6316b87e37550b";
const RUNTIME_DIR = "/run/growth-cec-maintenance";
const BACKUP_FILE = join(RUNTIME_DIR, "original-Caddyfile");
const STATE_FILE = join(RUNTIME_DIR, "state.json");
const CADDY = "/usr/bin/caddy";
const SYSTEMCTL = "/usr/bin/systemctl";
const CURL = "/usr/bin/curl";
const HOST = "growth.nomeriq.info";

export const HOLD_TIMER_UNITS = [
  "growth-cron-sends.timer",
  "growth-cron-research.timer",
  "growth-cron-follow-ups.timer",
  "growth-mailbox-sync.timer",
] as const;

const SERVICE_UNITS = [
  "growth-cron-sends.service",
  "growth-cron-research.service",
  "growth-cron-follow-ups.service",
  "growth-mailbox-sync.service",
] as const;

type TimerState = {
  unit: (typeof HOLD_TIMER_UNITS)[number];
  active: "active";
  enabled: "enabled";
  persistent: "yes" | "no";
};

type HoldState = {
  version: 2;
  phase: "caddy_locked" | "activation_failed" | "activation_rollback_failed" | "stopping_timers" | "draining" | "drained" | "stopping_app" | "app_stop_failed" | "held" | "deployment_started" | "caddy_restored" | "timer_restore_failed" | "restore_rollback_failed" | "restored" | "aborted";
  deploymentStartedAt: string | null;
  releaseSha: string;
  preHoldCommit: string;
  sendMode: string;
  originalCaddySha256: string;
  patchedCaddySha256: string;
  caddyMode: number;
  caddyUid: number;
  caddyGid: number;
  caddyMainPid: string;
  appMainPid: string;
  timers: TimerState[];
  stoppedTimers: string[];
  queueBaseline: DrainSnapshot;
  createdAt: string;
};

function fail(code: string): never {
  throw new Error(code);
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function findGrowthSite(contents: string): { index: number; length: number; indent: string; newline: string } {
  const pattern = /^([ \t]*growth\.nomeriq\.info[ \t]*\{)(\r?\n)/gm;
  const matches = [...contents.matchAll(pattern)];
  if (matches.length !== 1 || matches[0].index === undefined) fail("CADDY_HOST_BLOCK_MISMATCH");
  const match = matches[0];
  const indent = match[1].match(/^[ \t]*/)?.[0] ?? "";
  return { index: match.index, length: match[0].length, indent, newline: match[2] };
}

export function addMaintenanceResponse(contents: string): string {
  if (contents.includes("CEC maintenance hold (temporary)")) fail("CADDY_HOLD_ALREADY_PRESENT");
  const site = findGrowthSite(contents);
  const newline = site.newline;
  const indent = `${site.indent}    `;
  const block = `${CADDY_MAINTENANCE_BLOCK.split("\n").map((line) => `${indent}${line}`).join(newline)}${newline}`;
  const insertAt = site.index + site.length;
  return contents.slice(0, insertAt) + block + contents.slice(insertAt);
}

export function removeMaintenanceResponse(contents: string): string {
  const site = findGrowthSite(contents);
  const indent = `${site.indent}    `;
  const block = `${CADDY_MAINTENANCE_BLOCK.split("\n").map((line) => `${indent}${line}`).join(site.newline)}${site.newline}`;
  if (contents.split(block).length - 1 !== 1) fail("CADDY_HOLD_BLOCK_MISMATCH");
  return contents.replace(block, "");
}

function capture(command: string, args: string[], code: string, timeout = 30_000): string {
  const result = spawnSync(command, args, { encoding: "utf8", timeout, windowsHide: true, maxBuffer: 16_384 });
  if (result.error || result.status !== 0) fail(code);
  return result.stdout.trim();
}

function stateOf(unit: string): string {
  return capture(SYSTEMCTL, ["show", "--property=ActiveState", "--value", unit], "SYSTEMD_STATE_READ_FAILED");
}

function enabledStateOf(unit: string): string {
  return capture(SYSTEMCTL, ["is-enabled", unit], "SYSTEMD_ENABLED_STATE_READ_FAILED");
}

function persistentStateOf(unit: string): string {
  return capture(SYSTEMCTL, ["show", "--property=Persistent", "--value", unit], "SYSTEMD_TIMER_PROPERTY_READ_FAILED");
}

function mainPidOf(unit: string): string {
  const pid = capture(SYSTEMCTL, ["show", "--property=MainPID", "--value", unit], "SYSTEMD_MAINPID_READ_FAILED");
  if (!/^[1-9][0-9]*$/.test(pid)) fail("SYSTEMD_MAINPID_INVALID");
  return pid;
}

function requireRoot(): void {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) fail("ROOT_REQUIRED");
}

function verifyInstalledScript(): void {
  const scriptPath = fileURLToPath(import.meta.url);
  const scriptDir = dirname(scriptPath);
  const bundleDir = dirname(scriptDir);
  const scriptStat = lstatSync(scriptPath);
  const dirStat = lstatSync(scriptDir);
  const bundleStat = lstatSync(bundleDir);
  const sourceLink = join(bundleDir, "src");
  const sourceLinkStat = lstatSync(sourceLink);
  const manifestPath = join(scriptDir, "SHA256SUMS");
  const manifestStat = lstatSync(manifestPath);
  const expectedFiles = [
    "growth-maintenance-hold.ts",
    "growth-maintenance-workflows.ts",
    "check-maintenance-drain.ts",
    "maintenance-drain-query.ts",
    "database-target.ts",
  ];
  if (
    !scriptStat.isFile() || scriptStat.isSymbolicLink() || scriptStat.uid !== 0 || scriptStat.gid !== 0 ||
    (scriptStat.mode & 0o777) !== 0o600 || scriptStat.nlink !== 1 ||
    !dirStat.isDirectory() || dirStat.isSymbolicLink() || dirStat.uid !== 0 || dirStat.gid !== 0 ||
    (dirStat.mode & 0o777) !== 0o755 ||
    !bundleStat.isDirectory() || bundleStat.isSymbolicLink() || bundleStat.uid !== 0 || bundleStat.gid !== 0 ||
    (bundleStat.mode & 0o777) !== 0o755 ||
    !sourceLinkStat.isSymbolicLink() || sourceLinkStat.uid !== 0 || sourceLinkStat.gid !== 0 ||
    readlinkSync(sourceLink) !== "/home/growth/app/src" || !existsSync(join(sourceLink, "lib/db/client.ts")) ||
    !manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.uid !== 0 || manifestStat.gid !== 0 ||
    (manifestStat.mode & 0o777) !== 0o644 || manifestStat.nlink !== 1
  ) fail("INSTALLED_UTILITY_METADATA_INVALID");

  const manifest = readFileSync(manifestPath, "utf8").trim().split(/\r?\n/);
  if (readdirSync(scriptDir).sort().join("\0") !== [...expectedFiles, "SHA256SUMS"].sort().join("\0")) {
    fail("UTILITY_MANIFEST_INVALID");
  }
  const digests = new Map<string, string>();
  for (const line of manifest) {
    const match = line.match(/^([a-f0-9]{64})\s+([A-Za-z0-9._-]+)$/);
    if (!match || !expectedFiles.includes(match[2]) || digests.has(match[2])) fail("UTILITY_MANIFEST_INVALID");
    digests.set(match[2], match[1]);
  }
  if (digests.size !== expectedFiles.length) fail("UTILITY_MANIFEST_INVALID");
  for (const name of expectedFiles) {
    const path = join(scriptDir, name);
    const stat = lstatSync(path);
    const expectedMode = name === "growth-maintenance-hold.ts" ? 0o600 : 0o644;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== 0 || stat.gid !== 0 ||
      (stat.mode & 0o777) !== expectedMode || stat.nlink !== 1 || sha256(readFileSync(path)) !== digests.get(name)) {
      fail("UTILITY_HASH_MISMATCH");
    }
  }
  const digest = digests.get("growth-maintenance-hold.ts");
  if (!digest || basename(bundleDir) !== digest) fail("UTILITY_HASH_MISMATCH");
}

function requireSafeCaddyfile(): { contents: string; mode: number; uid: number; gid: number; sha: string } {
  const stat = lstatSync(CADDYFILE);
  if (
    !stat.isFile() || stat.isSymbolicLink() || stat.uid !== 0 || stat.gid !== 0 ||
    (stat.mode & 0o777) !== 0o644 || stat.nlink !== 1
  ) fail("CADDYFILE_METADATA_INVALID");
  const bytes = readFileSync(CADDYFILE);
  const digest = sha256(bytes);
  if (digest !== EXPECTED_CADDYFILE_SHA256) fail("CADDYFILE_BASELINE_MISMATCH");
  const contents = bytes.toString("utf8");
  findGrowthSite(contents);
  if (contents.includes("CEC maintenance hold (temporary)")) fail("CADDY_HOLD_ALREADY_PRESENT");
  return { contents, mode: stat.mode & 0o777, uid: stat.uid, gid: stat.gid, sha: digest };
}

function writeAtomic(path: string, contents: string, mode: number, uid = 0, gid = 0): void {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeFileSync(fd, contents, "utf8");
    fchownSync(fd, uid, gid);
    fchmodSync(fd, mode);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, path);
    const dirFd = openSync(dirname(path), "r");
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } catch {
    if (fd !== undefined) closeSync(fd);
    fail("ATOMIC_FILE_WRITE_FAILED");
  }
}

function createPrivateRuntimeDir(): void {
  const runStat = lstatSync("/run");
  if (!runStat.isDirectory() || runStat.isSymbolicLink() || runStat.uid !== 0 || runStat.gid !== 0 || (runStat.mode & 0o777) !== 0o755) {
    fail("RUNTIME_PARENT_INVALID");
  }
  if (existsSync(RUNTIME_DIR)) fail("RUNTIME_STATE_ALREADY_EXISTS");
  mkdirSync(RUNTIME_DIR, { mode: 0o700 });
  const dirStat = lstatSync(RUNTIME_DIR);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || dirStat.uid !== 0 || dirStat.gid !== 0 || (dirStat.mode & 0o777) !== 0o700) {
    fail("RUNTIME_DIRECTORY_UNSAFE");
  }
}

function writeState(state: HoldState, create = false): void {
  const serialized = `${JSON.stringify(state, null, 2)}\n`;
  if (create) {
    const fd = openSync(STATE_FILE, "wx", 0o600);
    try {
      writeFileSync(fd, serialized, "utf8");
      fchownSync(fd, 0, 0);
      fchmodSync(fd, 0o600);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    return;
  }
  const stat = lstatSync(STATE_FILE);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== 0 || stat.gid !== 0 || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1) {
    fail("STATE_FILE_UNSAFE");
  }
  writeAtomic(STATE_FILE, serialized, 0o600, 0, 0);
}

function readState(): HoldState {
  const stat = lstatSync(STATE_FILE);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== 0 || stat.gid !== 0 || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1) {
    fail("STATE_FILE_UNSAFE");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { fail("STATE_FILE_INVALID"); }
  const state = parsed as HoldState;
  if (
    state?.version !== 2 || !/^[a-f0-9]{40}$/.test(state.releaseSha) ||
    !(state.deploymentStartedAt === null || (typeof state.deploymentStartedAt === "string" && Number.isFinite(Date.parse(state.deploymentStartedAt)))) ||
    !/^[a-f0-9]{7,40}$/.test(state.preHoldCommit) || !/^[1-9][0-9]*$/.test(state.caddyMainPid) ||
    !/^[1-9][0-9]*$/.test(state.appMainPid) ||
    !["caddy_locked", "activation_failed", "activation_rollback_failed", "stopping_timers", "draining", "drained", "stopping_app", "app_stop_failed", "held", "deployment_started", "caddy_restored", "timer_restore_failed", "restore_rollback_failed", "restored", "aborted"].includes(state.phase) ||
    !Array.isArray(state.timers) ||
    state.timers.length !== HOLD_TIMER_UNITS.length || state.timers.some((timer, index) =>
      timer.unit !== HOLD_TIMER_UNITS[index] || timer.active !== "active" || timer.enabled !== "enabled" ||
      !["yes", "no"].includes(timer.persistent)
    ) || !Array.isArray(state.stoppedTimers) || state.stoppedTimers.some((unit) => !HOLD_TIMER_UNITS.includes(unit as (typeof HOLD_TIMER_UNITS)[number]))
  ) fail("STATE_FILE_INVALID");
  if (!state.queueBaseline || !["activeTcpEntries", "activeServices", "activeOutboundSends", "uncertainOutboundSends", "unresolvedSentCopies", "activeCampaignItems", "activeCampaigns", "queuedOutboundCount", "queuedCampaignItemCount"].every((key) =>
    Number.isSafeInteger(state.queueBaseline[key as keyof DrainSnapshot]) && Number(state.queueBaseline[key as keyof DrainSnapshot]) >= 0
  ) || !/^[a-f0-9]{64}$/.test(state.queueBaseline.queuedOutboundDigest) || !/^[a-f0-9]{64}$/.test(state.queueBaseline.queuedCampaignItemDigest)) {
    fail("STATE_FILE_INVALID");
  }
  if (state.deploymentStartedAt !== null && ["caddy_locked", "activation_failed", "activation_rollback_failed", "stopping_timers", "draining", "drained", "stopping_app", "app_stop_failed", "held"].includes(state.phase)) {
    fail("STATE_FILE_INVALID");
  }
  if (state.phase === "deployment_started" && state.deploymentStartedAt === null) fail("STATE_FILE_INVALID");
  return state;
}

export function readHealth(expectedCommit?: string, expectedSendMode?: string): Promise<{ commit: string; sendMode: string }> {
  return fetch("http://127.0.0.1:3100/api/health", {
    // Keep the health-only probe out of the active-request count before the drain snapshot.
    headers: { connection: "close" },
    signal: AbortSignal.timeout(5_000),
  })
    .then(async (response) => {
      if (!response.ok) fail("LOOPBACK_HEALTH_FAILED");
      const body = await response.json() as Record<string, unknown>;
      if (body.ok !== true || body.database !== "reachable" || typeof body.commit !== "string" || typeof body.sendMode !== "string") {
        fail("LOOPBACK_HEALTH_PAYLOAD_INVALID");
      }
      if (expectedCommit && body.commit !== expectedCommit.slice(0, 7)) fail("DEPLOYED_COMMIT_MISMATCH");
      if (expectedSendMode && body.sendMode !== expectedSendMode) fail("SEND_MODE_CHANGED");
      return { commit: body.commit, sendMode: body.sendMode };
    })
    .catch((error: unknown) => {
      if (error instanceof Error && error.message.startsWith("REFUSING:")) throw error;
      if (error instanceof Error && /^[A-Z_]+$/.test(error.message)) throw error;
      fail("LOOPBACK_HEALTH_FAILED");
    });
}

function caddyCommand(action: "validate" | "reload"): void {
  capture(CADDY, [action, "--config", CADDYFILE, "--adapter", "caddyfile"], `CADDY_${action.toUpperCase()}_FAILED`, 30_000);
}

function caddyHttpStatus(path: string): string {
  return capture(CURL, [
    "--silent", "--show-error", "--output", "/dev/null", "--write-out", "%{http_code}",
    "--max-time", "10", "--resolve", `${HOST}:443:127.0.0.1`, `https://${HOST}${path}`,
  ], "CADDY_HTTP_CHECK_FAILED", 15_000);
}

function requireNoSystemdJobs(): void {
  const jobs = capture(SYSTEMCTL, ["list-jobs", "--no-legend", "--no-pager"], "SYSTEMD_JOBS_READ_FAILED");
  if (jobs !== "") fail("SYSTEMD_JOBS_PRESENT");
}

function getServiceStates(): Record<string, string> {
  return Object.fromEntries(SERVICE_UNITS.map((unit) => [unit, stateOf(unit)]));
}

function getTimerState(unit: (typeof HOLD_TIMER_UNITS)[number]): TimerState {
  const active = stateOf(unit);
  const enabled = enabledStateOf(unit);
  const persistent = persistentStateOf(unit);
  if (active !== "active" || enabled !== "enabled" || !["yes", "no"].includes(persistent)) {
    fail("TIMER_BASELINE_MISMATCH");
  }
  return { unit, active: "active", enabled: "enabled", persistent: persistent as "yes" | "no" };
}

function writeCaddy(contents: string, mode: number, uid: number, gid: number): void {
  const stat = lstatSync(CADDYFILE);
  if (
    !stat.isFile() || stat.isSymbolicLink() || stat.uid !== uid || stat.gid !== gid ||
    (stat.mode & 0o777) !== mode || stat.nlink !== 1
  ) fail("CADDYFILE_METADATA_INVALID");
  writeAtomic(CADDYFILE, contents, mode, uid, gid);
}

function readBackup(): string {
  const stat = lstatSync(BACKUP_FILE);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== 0 || stat.gid !== 0 || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1) {
    fail("CADDY_BACKUP_UNSAFE");
  }
  const contents = readFileSync(BACKUP_FILE, "utf8");
  if (sha256(contents) !== EXPECTED_CADDYFILE_SHA256) fail("CADDY_BACKUP_MISMATCH");
  return contents;
}

function activeTcpEntriesToApp(): number {
  const targetPort = "0C1C";
  let entries = 0;
  for (const procFile of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let contents: string;
    try { contents = readFileSync(procFile, "utf8"); } catch { fail("ACTIVE_REQUEST_READ_FAILED"); }
    entries += countEstablishedTcpEntries(contents, targetPort);
  }
  return entries;
}

function readDrainSnapshot(): DrainSnapshot {
  const snapshotScript = join(dirname(fileURLToPath(import.meta.url)), "check-maintenance-drain.ts");
  const command = `set -a; . /home/growth/.growth.env; set +a; cd /home/growth/app && /usr/bin/node /home/growth/app/node_modules/tsx/dist/cli.mjs --tsconfig /home/growth/app/tsconfig.json ${snapshotScript}`;
  const output = capture(
    "/usr/bin/sudo",
    ["-n", "-u", "growth", "/usr/bin/bash", "-c", command],
    "DRAIN_DATABASE_READ_FAILED",
    30_000,
  );
  let parsed: unknown;
  try { parsed = JSON.parse(output); } catch { fail("DRAIN_DATABASE_OUTPUT_INVALID"); }
  const drainServiceStates = { ...getServiceStates(), "growth-backup.service": stateOf("growth-backup.service") };
  const activeServices = Object.values(drainServiceStates).filter((status) => status !== "inactive").length;
  const snapshot = { ...(parsed as Omit<DrainSnapshot, "activeTcpEntries" | "activeServices">), activeTcpEntries: activeTcpEntriesToApp(), activeServices };
  const counts: number[] = [
    snapshot.activeTcpEntries,
    snapshot.activeServices,
    snapshot.activeOutboundSends,
    snapshot.uncertainOutboundSends,
    snapshot.unresolvedSentCopies,
    snapshot.activeCampaignItems,
    snapshot.activeCampaigns,
    snapshot.queuedOutboundCount,
    snapshot.queuedCampaignItemCount,
  ];
  if (counts.some((count) => !Number.isSafeInteger(count) || count < 0) ||
    !/^[a-f0-9]{64}$/.test(snapshot.queuedOutboundDigest) ||
    !/^[a-f0-9]{64}$/.test(snapshot.queuedCampaignItemDigest)) {
    fail("DRAIN_DATABASE_OUTPUT_INVALID");
  }
  return snapshot;
}

function restoreCaddyFromBackup(state: HoldState): void {
  const backup = readBackup();
  const current = readFileSync(CADDYFILE, "utf8");
  const currentHash = sha256(current);
  if (currentHash !== state.patchedCaddySha256 && currentHash !== state.originalCaddySha256) fail("CADDYFILE_DRIFT_DURING_HOLD");
  writeCaddy(backup, state.caddyMode, state.caddyUid, state.caddyGid);
  if (sha256(readFileSync(CADDYFILE)) !== state.originalCaddySha256) fail("CADDY_RESTORE_HASH_MISMATCH");
  caddyCommand("validate");
  caddyCommand("reload");
  if (mainPidOf("caddy.service") !== state.caddyMainPid) fail("CADDY_PROCESS_CHANGED");
  if (caddyHttpStatus("/api/health") === "503") fail("CADDY_RESTORE_STILL_BLOCKED");
}

function reinstateCaddyHold(state: HoldState): void {
  const current = readFileSync(CADDYFILE, "utf8");
  const currentHash = sha256(current);
  if (currentHash === state.originalCaddySha256) {
    const held = addMaintenanceResponse(current);
    if (sha256(held) !== state.patchedCaddySha256) fail("CADDY_HOLD_REBUILD_MISMATCH");
    writeCaddy(held, state.caddyMode, state.caddyUid, state.caddyGid);
  } else if (currentHash !== state.patchedCaddySha256) {
    fail("CADDYFILE_DRIFT_DURING_HOLD");
  }
  caddyCommand("validate");
  caddyCommand("reload");
  if (mainPidOf("caddy.service") !== state.caddyMainPid || caddyHttpStatus("/api/health") !== "503") {
    fail("CADDY_HOLD_REINSTATEMENT_FAILED");
  }
  state.phase = state.deploymentStartedAt === null ? "held" : "deployment_started";
  writeState(state);
}

function requireTimerStates(state: HoldState, expected: "active" | "inactive"): void {
  for (const timer of state.timers) {
    if (stateOf(timer.unit) !== expected || enabledStateOf(timer.unit) !== timer.enabled) fail("TIMER_STATE_MISMATCH");
  }
}

async function hold(releaseSha: string): Promise<void> {
  if (!/^[a-f0-9]{40}$/.test(releaseSha)) fail("RELEASE_SHA_INVALID");
  if (existsSync(RUNTIME_DIR)) fail("RUNTIME_STATE_ALREADY_EXISTS");
  const caddy = requireSafeCaddyfile();
  if (stateOf("caddy.service") !== "active" || stateOf("growth.service") !== "active") fail("APPLICATION_OR_PROXY_NOT_ACTIVE");
  requireNoSystemdJobs();
  const health = await readHealth();
  const queueBaseline = readDrainSnapshot();
  if (queueBaseline.activeCampaigns !== 0) fail("ACTIVE_CAMPAIGN_PRESENT");
  if (queueBaseline.uncertainOutboundSends !== 0) fail("UNCERTAIN_SEND_PRESENT");
  const timers = HOLD_TIMER_UNITS.map(getTimerState);
  const caddyMainPid = mainPidOf("caddy.service");
  const appMainPid = mainPidOf("growth.service");
  const originalCaddy = caddy.contents;
  const patchedCaddy = addMaintenanceResponse(originalCaddy);

  createPrivateRuntimeDir();
  const backupFd = openSync(BACKUP_FILE, "wx", 0o600);
  try {
    writeFileSync(backupFd, originalCaddy, "utf8");
    fchownSync(backupFd, 0, 0);
    fchmodSync(backupFd, 0o600);
    fsyncSync(backupFd);
  } finally { closeSync(backupFd); }
  if (sha256(readFileSync(BACKUP_FILE)) !== caddy.sha) fail("CADDY_BACKUP_MISMATCH");

  const state: HoldState = {
    version: 2,
    phase: "caddy_locked",
    deploymentStartedAt: null,
    releaseSha,
    preHoldCommit: health.commit,
    sendMode: health.sendMode,
    originalCaddySha256: caddy.sha,
    patchedCaddySha256: sha256(patchedCaddy),
    caddyMode: caddy.mode,
    caddyUid: caddy.uid,
    caddyGid: caddy.gid,
    caddyMainPid,
    appMainPid,
    timers,
    stoppedTimers: [],
    queueBaseline,
    createdAt: new Date().toISOString(),
  };
  writeState(state, true);
  activateCaddyHold(state, {
    save: () => writeState(state),
    writeHold: () => writeCaddy(patchedCaddy, caddy.mode, caddy.uid, caddy.gid),
    validate: () => caddyCommand("validate"),
    reload: () => caddyCommand("reload"),
    verify503: () => {
      if (mainPidOf("caddy.service") !== state.caddyMainPid || caddyHttpStatus("/api/health") !== "503") fail("CADDY_HOLD_NOT_ACTIVE");
    },
    restoreOriginal: () => writeCaddy(originalCaddy, caddy.mode, caddy.uid, caddy.gid),
    verifyHealthy: () => {
      if (mainPidOf("caddy.service") !== state.caddyMainPid || caddyHttpStatus("/api/health") !== "200") fail("CADDY_ROLLBACK_NOT_HEALTHY");
    },
  });
  stopTimersInOrder(state, state.timers.map((timer) => timer.unit), {
    save: () => writeState(state),
    stop: (unit) => { capture(SYSTEMCTL, ["stop", unit], "TIMER_STOP_FAILED", 30_000); },
    isInactive: (unit) => stateOf(unit) === "inactive",
  });
  if (mainPidOf("growth.service") !== state.appMainPid) fail("APPLICATION_PROCESS_CHANGED_DURING_HOLD");
  state.phase = "draining";
  writeState(state);
  const services = getServiceStates();
  const draining = Object.values(services).some((status) => status !== "inactive");
  console.log(`HOLD_ARMED release=${releaseSha} caddy=503 timers=inactive app=active services=${draining ? "draining" : "inactive"}`);
  for (const [unit, status] of Object.entries(services)) console.log(`${unit}=${status}`);
  console.log("Run drain only after all timer-backed services finish; deployment is forbidden until its full quiet window passes.");
}

export function normalizeServingSha(releaseSha: string, servingSha?: string): string {
  if (!/^[a-f0-9]{40}$/.test(releaseSha)) fail("RELEASE_SHA_INVALID");
  const expected = servingSha ?? releaseSha;
  if (!/^[a-f0-9]{40}$/.test(expected)) fail("SERVING_SHA_INVALID");
  return expected;
}

export function canAbortMaintenance(phase: HoldState["phase"], deploymentStartedAt: string | null = null): boolean {
  return deploymentStartedAt === null && phase !== "deployment_started" && phase !== "restored" && phase !== "aborted";
}

export function isCleanAppStop(activeState: string, mainPid: string, result: string, exitStatus: string): boolean {
  return activeState === "inactive" && mainPid === "0" && result === "success" && exitStatus === "0";
}

export function hasNextManualSigOverride(environment: string): boolean {
  return environment.split("\0").some((entry) =>
    entry.startsWith("NEXT_MANUAL_SIG_HANDLE=") && entry.slice("NEXT_MANUAL_SIG_HANDLE=".length).length > 0,
  );
}

async function drain(releaseSha: string): Promise<void> {
  const state = readState();
  if (state.releaseSha !== releaseSha) fail("RELEASE_SHA_MISMATCH");
  if (state.phase !== "draining") fail("HOLD_NOT_READY_TO_DRAIN");
  if (stateOf("growth.service") !== "active" || mainPidOf("growth.service") !== state.appMainPid) {
    fail("APPLICATION_PROCESS_CHANGED_DURING_HOLD");
  }
  if (mainPidOf("caddy.service") !== state.caddyMainPid || caddyHttpStatus("/api/health") !== "503") {
    fail("CADDY_HOLD_NOT_ACTIVE");
  }
  requireTimerStates(state, "inactive");
  requireNoSystemdJobs();
  const finalSnapshot = await waitForStableDrain({
    baseline: state.queueBaseline,
    sample: async () => {
      if (stateOf("growth.service") !== "active" || mainPidOf("growth.service") !== state.appMainPid) {
        fail("APPLICATION_PROCESS_CHANGED_DURING_HOLD");
      }
      if (mainPidOf("caddy.service") !== state.caddyMainPid || caddyHttpStatus("/api/health") !== "503") {
        fail("CADDY_HOLD_NOT_ACTIVE");
      }
      requireTimerStates(state, "inactive");
      requireNoSystemdJobs();
      const snapshot = readDrainSnapshot();
      if (snapshot.uncertainOutboundSends !== 0) fail("UNCERTAIN_SEND_PRESENT");
      return snapshot;
    },
    clock: {
      now: () => Date.now(),
      sleep: (milliseconds) => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds)),
    },
    pollIntervalMs: DRAIN_POLL_INTERVAL_MS,
    onSample: (snapshot, quietForMs) => {
      if (quietForMs === 0 || quietForMs % 30_000 === 0) {
        console.log(`DRAIN_SAMPLE tcp_entries=${snapshot.activeTcpEntries} services=${snapshot.activeServices} outbound_sending=${snapshot.activeOutboundSends} outbound_uncertain=${snapshot.uncertainOutboundSends} unresolved_sent_copies=${snapshot.unresolvedSentCopies} campaign_sending=${snapshot.activeCampaignItems} active_campaigns=${snapshot.activeCampaigns} quiet_seconds=${Math.floor(quietForMs / 1000)}`);
      }
    },
  });
  state.phase = "drained";
  writeState(state);
  console.log(`DRAIN_COMPLETE release=${releaseSha} quiet_seconds=${Math.floor(DRAIN_QUIET_WINDOW_MS / 1000)} tcp_entries=${finalSnapshot.activeTcpEntries} services=${finalSnapshot.activeServices} outbound_sending=${finalSnapshot.activeOutboundSends} outbound_uncertain=${finalSnapshot.uncertainOutboundSends} unresolved_sent_copies=${finalSnapshot.unresolvedSentCopies} campaign_sending=${finalSnapshot.activeCampaignItems} active_campaigns=${finalSnapshot.activeCampaigns} queued_outbound=${finalSnapshot.queuedOutboundCount}:${finalSnapshot.queuedOutboundDigest} queued_campaign_items=${finalSnapshot.queuedCampaignItemCount}:${finalSnapshot.queuedCampaignItemDigest}`);
}

async function stopApplicationForHold(releaseSha: string): Promise<void> {
  const state = readState();
  if (state.releaseSha !== releaseSha) fail("RELEASE_SHA_MISMATCH");
  if (state.phase !== "drained") fail("HOLD_NOT_READY_TO_STOP_APPLICATION");
  if (stateOf("growth.service") !== "active" || mainPidOf("growth.service") !== state.appMainPid) {
    fail("APPLICATION_PROCESS_CHANGED_DURING_HOLD");
  }
  const appExecStart = capture(SYSTEMCTL, ["show", "--property=ExecStart", "--value", "growth.service"], "APP_STOP_POLICY_READ_FAILED");
  if (
    !appExecStart.includes("argv[]=/home/growth/app/node_modules/.bin/next start --hostname 127.0.0.1 --port 3100") ||
    capture(SYSTEMCTL, ["show", "--property=Restart", "--value", "growth.service"], "APP_STOP_POLICY_READ_FAILED") !== "on-failure" ||
    capture(SYSTEMCTL, ["show", "--property=KillMode", "--value", "growth.service"], "APP_STOP_POLICY_READ_FAILED") !== "mixed" ||
    capture(SYSTEMCTL, ["show", "--property=TimeoutStopUSec", "--value", "growth.service"], "APP_STOP_POLICY_READ_FAILED") !== "20s" ||
    capture(SYSTEMCTL, ["show", "--property=KillSignal", "--value", "growth.service"], "APP_STOP_POLICY_READ_FAILED") !== "15" ||
    capture(SYSTEMCTL, ["show", "--property=SendSIGKILL", "--value", "growth.service"], "APP_STOP_POLICY_READ_FAILED") !== "yes"
  ) fail("APP_STOP_POLICY_MISMATCH");
  let appEnvironment: string;
  try {
    appEnvironment = readFileSync(`/proc/${state.appMainPid}/environ`).toString("utf8");
  } catch {
    fail("APP_SIGNAL_ENV_READ_FAILED");
  }
  if (hasNextManualSigOverride(appEnvironment)) fail("APP_GRACEFUL_SIGNAL_HANDLER_DISABLED");
  if (mainPidOf("caddy.service") !== state.caddyMainPid || caddyHttpStatus("/api/health") !== "503") {
    fail("CADDY_HOLD_NOT_ACTIVE");
  }
  requireTimerStates(state, "inactive");
  requireNoSystemdJobs();
  if (Object.values(getServiceStates()).some((status) => status !== "inactive")) {
    fail("INFLIGHT_SERVICE_NOT_DRAINED");
  }
  if (stateOf("growth-backup.service") !== "inactive") fail("BACKUP_SERVICE_ACTIVE");
  const finalDrain = readDrainSnapshot();
  if (!isDrainQuiet(finalDrain) || !queuesMatch(state.queueBaseline, finalDrain)) fail("DRAIN_NOT_QUIET_OR_QUEUE_CHANGED");
  stopAppAndConfirm(state, {
    save: () => writeState(state),
    stop: () => {
      if (mainPidOf("caddy.service") !== state.caddyMainPid || caddyHttpStatus("/api/health") !== "503") fail("CADDY_HOLD_NOT_ACTIVE");
      requireTimerStates(state, "inactive");
      requireNoSystemdJobs();
      if (Object.values(getServiceStates()).some((status) => status !== "inactive") || stateOf("growth-backup.service") !== "inactive") {
        fail("INFLIGHT_SERVICE_NOT_DRAINED");
      }
      const latest = readDrainSnapshot();
      if (!isDrainQuiet(latest) || !queuesMatch(state.queueBaseline, latest)) fail("DRAIN_NOT_QUIET_OR_QUEUE_CHANGED");
      capture(SYSTEMCTL, ["stop", "growth.service"], "APPLICATION_STOP_FAILED", 30_000);
    },
    readback: () => {
      requireNoSystemdJobs();
      if (Object.values(getServiceStates()).some((status) => status !== "inactive")) fail("INFLIGHT_SERVICE_NOT_DRAINED");
      if (stateOf("growth-backup.service") !== "inactive") fail("BACKUP_SERVICE_ACTIVE");
      if (mainPidOf("caddy.service") !== state.caddyMainPid || caddyHttpStatus("/api/health") !== "503") fail("CADDY_HOLD_NOT_ACTIVE");
      const latest = readDrainSnapshot();
      if (!isDrainQuiet(latest) || !queuesMatch(state.queueBaseline, latest)) fail("QUEUE_CHANGED_DURING_APP_STOP");
      return {
        activeState: stateOf("growth.service"),
        mainPid: capture(SYSTEMCTL, ["show", "--property=MainPID", "--value", "growth.service"], "APPLICATION_STOP_READBACK_FAILED"),
        result: capture(SYSTEMCTL, ["show", "--property=Result", "--value", "growth.service"], "APPLICATION_STOP_READBACK_FAILED"),
        exitStatus: capture(SYSTEMCTL, ["show", "--property=ExecMainStatus", "--value", "growth.service"], "APPLICATION_STOP_READBACK_FAILED"),
      };
    },
    isClean: (readback) => isCleanAppStop(readback.activeState, readback.mainPid, readback.result, readback.exitStatus),
  });
  console.log(`HOLD_ACTIVE release=${releaseSha} caddy=503 timers=inactive app=inactive stop_result=success`);
}

async function markDeploymentStarted(releaseSha: string): Promise<void> {
  const state = readState();
  if (state.releaseSha !== releaseSha) fail("RELEASE_SHA_MISMATCH");
  if (!canMarkDeployment(state.phase)) fail("HOLD_NOT_READY_FOR_DEPLOYMENT");
  if (
    stateOf("growth.service") !== "inactive" ||
    capture(SYSTEMCTL, ["show", "--property=MainPID", "--value", "growth.service"], "APPLICATION_STATE_READ_FAILED") !== "0"
  ) fail("APPLICATION_NOT_STOPPED_FOR_DEPLOYMENT");
  if (mainPidOf("caddy.service") !== state.caddyMainPid || caddyHttpStatus("/api/health") !== "503") {
    fail("CADDY_HOLD_NOT_ACTIVE");
  }
  requireTimerStates(state, "inactive");
  requireNoSystemdJobs();
  if (Object.values(getServiceStates()).some((status) => status !== "inactive")) {
    fail("INFLIGHT_SERVICE_NOT_DRAINED");
  }
  if (stateOf("growth-backup.service") !== "inactive") fail("BACKUP_SERVICE_ACTIVE");
  const deploymentSnapshot = readDrainSnapshot();
  if (!isDrainQuiet(deploymentSnapshot) || !queuesMatch(state.queueBaseline, deploymentSnapshot)) fail("DRAIN_NOT_QUIET_OR_QUEUE_CHANGED");
  state.phase = "deployment_started";
  state.deploymentStartedAt = new Date().toISOString();
  writeState(state);
  console.log(`DEPLOYMENT_STARTED release=${releaseSha} caddy=503 timers=inactive services=inactive`);
}

async function restore(releaseSha: string, abort: boolean, servingSha?: string): Promise<void> {
  const state = readState();
  if (state.releaseSha !== releaseSha) fail("RELEASE_SHA_MISMATCH");
  if (state.phase === "restored" || state.phase === "aborted") fail("HOLD_ALREADY_CLOSED");
  if (abort && !canAbortMaintenance(state.phase, state.deploymentStartedAt)) fail("DEPLOYMENT_ALREADY_STARTED");
  const expectedServingSha = abort ? state.preHoldCommit : normalizeServingSha(releaseSha, servingSha);
  if (abort) {
    if (stateOf("growth.service") !== "active") {
      requireNoSystemdJobs();
      capture(SYSTEMCTL, ["start", "growth.service"], "APPLICATION_RESTORE_START_FAILED", 30_000);
    }
    if (stateOf("growth.service") !== "active") fail("APPLICATION_NOT_ACTIVE");
    const health = await readHealth(state.preHoldCommit, state.sendMode);
    if (!health.commit) fail("PRE_HOLD_BUILD_NOT_SERVING");
  } else {
    if (state.deploymentStartedAt === null || !["deployment_started", "caddy_restored", "timer_restore_failed", "restore_rollback_failed"].includes(state.phase)) fail("DEPLOYMENT_NOT_MARKED");
    if (mainPidOf("caddy.service") !== state.caddyMainPid || caddyHttpStatus("/api/health") !== "503") fail("CADDY_HOLD_NOT_ACTIVE");
    if (stateOf("growth.service") !== "active") fail("APPLICATION_NOT_ACTIVE");
    const health = await readHealth(expectedServingSha, state.sendMode);
    if (!health.commit) fail("RELEASE_NOT_SERVING");
  }
  requireNoSystemdJobs();
  if (abort) {
    for (const timer of state.timers) {
      if (!["active", "inactive"].includes(stateOf(timer.unit)) || enabledStateOf(timer.unit) !== timer.enabled) {
        fail("TIMER_STATE_MISMATCH");
      }
    }
  } else {
    requireTimerStates(state, "inactive");
  }
  for (const service of SERVICE_UNITS) {
    if (stateOf(service) !== "inactive") fail("INFLIGHT_SERVICE_NOT_DRAINED");
  }
  if (stateOf("growth-backup.service") !== "inactive") fail("BACKUP_SERVICE_ACTIVE");
  const restoreSnapshot = readDrainSnapshot();
  if (!isDrainQuiet(restoreSnapshot) || !queuesMatch(state.queueBaseline, restoreSnapshot)) fail("QUEUE_OR_WORK_CHANGED_DURING_HOLD");
  const timersToStart = abort
    ? state.timers.filter((timer) => stateOf(timer.unit) === "inactive").map((timer) => timer.unit)
    : state.timers.map((timer) => timer.unit);
  restoreCaddyAndTimers(state, timersToStart, {
    save: () => writeState(state),
    restoreCaddy: () => restoreCaddyFromBackup(state),
    validateCaddy: () => {},
    reloadCaddy: () => {},
    verifyHealthy: () => {
      if (caddyHttpStatus("/api/health") !== "200" || caddyHttpStatus("/login") !== "200") fail("PUBLIC_APP_CHECK_FAILED");
    },
    reinstateHold: () => reinstateCaddyHold(state),
    startTimers: (units) => {
      if (units.length > 0) capture(SYSTEMCTL, ["start", ...units], "TIMER_RESTORE_FAILED", 30_000);
    },
    stopTimer: (unit) => { capture(SYSTEMCTL, ["stop", unit], "TIMER_RESTORE_ROLLBACK_FAILED", 30_000); },
    timerActive: (unit) => stateOf(unit) === "active",
    timerEnabled: (unit) => enabledStateOf(unit) === "enabled",
    finalPhase: abort ? "aborted" : "restored",
  });
  console.log(`${abort ? "HOLD_ABORTED" : "NORMAL_OPERATIONS_RESTORED"} release=${releaseSha} serving=${expectedServingSha} caddy=original timers=restored`);
  if (state.timers.some((timer) => timer.persistent === "yes")) {
    console.log("Persistent timer catch-up may run immediately; the sends timer may process only existing authorized work under its normal send gates.");
  }
}

function status(): void {
  const state = readState();
  console.log(`phase=${state.phase} release=${state.releaseSha} caddy_sha=${sha256(readFileSync(CADDYFILE))}`);
  console.log(`queue_baseline outbound=${state.queueBaseline.queuedOutboundCount}:${state.queueBaseline.queuedOutboundDigest} campaign_items=${state.queueBaseline.queuedCampaignItemCount}:${state.queueBaseline.queuedCampaignItemDigest}`);
  console.log(`caddy_http=${caddyHttpStatus("/api/health")}`);
  console.log(`growth.service=${stateOf("growth.service")}`);
  for (const timer of state.timers) console.log(`${timer.unit}=${stateOf(timer.unit)}/${enabledStateOf(timer.unit)}`);
  for (const [unit, active] of Object.entries(getServiceStates())) console.log(`${unit}=${active}`);
}

async function main(args: string[]): Promise<void> {
  requireRoot();
  verifyInstalledScript();
  const [action, releaseSha, servingSha] = args;
  if (action === "hold" && releaseSha && args.length === 2) return hold(releaseSha);
  if (action === "drain" && releaseSha && args.length === 2) return drain(releaseSha);
  if (action === "stop-app" && releaseSha && args.length === 2) return stopApplicationForHold(releaseSha);
  if (action === "mark-deploying" && releaseSha && args.length === 2) return markDeploymentStarted(releaseSha);
  if (action === "restore" && releaseSha && (args.length === 2 || args.length === 3)) return restore(releaseSha, false, servingSha);
  if (action === "abort" && releaseSha && args.length === 2) return restore(releaseSha, true);
  if (action === "status" && args.length === 1) return status();
  fail("USAGE: hold <release-sha> | drain <release-sha> | stop-app <release-sha> | mark-deploying <release-sha> | restore <hold-release-sha> [serving-sha] | abort <release-sha> | status");
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  void main(process.argv.slice(2)).catch((error: unknown) => {
    const code = error instanceof Error && /^[A-Z0-9_: -]+$/.test(error.message) ? error.message : "UNEXPECTED_FAILURE";
    console.error(`REFUSING: ${code}`);
    process.exitCode = 1;
  });
}
