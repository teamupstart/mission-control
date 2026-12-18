import { spawnBundledUpdateHelper } from "./update-helper-runtime.mjs";
// OS ports for the relocation protocol. All waits have deadlines; all signals require
// the recorded process identity, never just a PID that macOS may have reused.
import { assertSafeAppLaunch, COMMAND_TIMEOUT_MS, prepareAppLaunch, realMacAppOps, parseLaunchServices, parseAppProcesses, updateProgressRequestPath } from "./mac-app-lifecycle.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";
import { processIdentity, processIsAlive } from "./update-lock.mjs";
import { DAEMON_LABEL, launchd, resumeService, stopServiceJobs, suspendService } from "./launchd-service.mjs";
import {
  MIGRATION_ACK, MIGRATION_LAUNCH, MIGRATION_JOURNAL, MIGRATION_TIMEOUT_MS, atomicMigrationJson,
  readMigrationJson, readMigrationJournal, migrationIsCommitted, migrationReceipt,
  validateMigrationTarget, recoverMigration,
} from "./install-migration.mjs";

export const migrationDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function boundedMigrationWait(predicate, message, { timeout = MIGRATION_TIMEOUT_MS, delay = migrationDelay } = {}) {
  const deadline = Date.now() + timeout;
  do {
    if (await predicate()) return;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error(message);
}

/** kill(0) also succeeds for an exited child until its parent reaps it. */
function migrationProcessIsAlive(pid) {
  if (!processIsAlive(pid)) return false;
  const state = spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: COMMAND_TIMEOUT_MS,
  });
  // Only a positive zombie observation proves exit. An unreadable state remains live.
  return state.status !== 0 || !state.stdout.trim().startsWith('Z');
}

export function sameMigrationProcess(record) {
  if (!record || !migrationProcessIsAlive(record.pid)) return false;
  const current = processIdentity(record.pid);
  return current === null || !record.identity || current === record.identity;
}

export function migrationPortOccupied(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.setTimeout(600);
    const finish = (occupied) => { socket.destroy(); resolve(occupied); };
    socket.once("connect", () => finish(true));
    socket.once("error", (error) => finish(error.code !== "ECONNREFUSED"));
    socket.once("timeout", () => finish(true));
  });
}

/**
 * Whether the one daemon on the port is the background service's, restarted from the new build by this attempt.
 *
 * All of these must hold, and nothing else is accepted: the journal records that this attempt restarted the jobs from
 * the new build; the pid answering `/api/health` is the pid launchd runs for the daemon job; and that process runs from
 * inside the new app. A daemon from any other app, one started by hand, or the previous build's service fails one.
 */
export async function serviceDaemonOwnsPort({ journal, port, mac = realMacAppOps(), ld = launchd(), probe = fetch }) {
  const service = journal?.service;
  if (service?.state !== "restarted-from-target" || !service.jobs.includes(DAEMON_LABEL)) return false;
  try {
    const response = await probe(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) });
    if (!response.ok) return false;
    const health = await response.json();
    if (health?.service !== "mission-control" || health.ok !== true || !Number.isInteger(health.pid)) return false;
    const job = await ld.print(DAEMON_LABEL);
    if (!job.loaded || job.pid !== health.pid) return false;
    const processes = await mac.run("/bin/ps", ["-axww", "-o", "pid=,ppid=,stat=,comm="]);
    if (processes.code !== 0) return false;
    const root = `${canonicalPath(journal.plan.target)}/Contents/`;
    return parseAppProcesses(processes.stdout).some((row) => row.pid === health.pid && !/[TZUX]/.test(row.state) && canonicalPath(row.executable).startsWith(root));
  } catch { return false; }
}

function canonicalPath(path) {
  try { return realpathSync(path); } catch { return path; }
}

/**
 * Whether anything else holds the daemon port. With a service restarted from the new build recorded, the port is also
 * not held while that daemon is still starting (free) or is the one `serviceDaemonOwnsPort` accepts.
 */
export async function daemonPortBlocked(options) {
  if (!(await migrationPortOccupied(options.port))) return false;
  return !(await serviceDaemonOwnsPort(options));
}

/**
 * Open the migration app, giving the launchd sweep the migration's own budget.
 *
 * The sweep (`assertSafeAppLaunch`) is the expensive step, and a step that runs out of time
 * rejects rather than retrying, so it gets the budget the migration actually has rather than a
 * fixed default; its cost is recorded on `inspectAppLaunches`.
 *
 * That budget is `MIGRATION_TIMEOUT_MS` and deliberately NOT the ports' `timeout`. That one
 * bounds how long to wait for a state change to appear and a caller is free to shorten it -
 * the tests set it to milliseconds - while how long one OS command may take is a different
 * question that must not shrink with it.
 */
async function openMigrationApp(bundle, args, mac, stateDirectory = process.env.MISSION_HOME) {
  await prepareAppLaunch(bundle, mac);
  await assertSafeAppLaunch(bundle, mac, MIGRATION_TIMEOUT_MS);
  const result = await mac.run("/usr/bin/open", [bundle, ...(stateDirectory ? ["--env", `MISSION_HOME=${stateDirectory}`] : []), ...(args.length ? ["--args", ...args] : [])], COMMAND_TIMEOUT_MS);
  if (result.code !== 0) throw new Error("LaunchServices could not open the migration app.");
}

export function migrationRuntimePorts({ parent, port, inventory, checkpoint, timeout = MIGRATION_TIMEOUT_MS, mac = realMacAppOps(), ld = launchd(), home = process.env.HOME, log, probe }) {
  return {
    inventory, checkpoint, log,
    // The background service's jobs, as the transaction asks for them. The first stop is the only one that asks
    // launchd what is installed; a restore stops only what the journal recorded.
    suspendService: async (scope) => { const failures = []; return { jobs: await suspendService({ home, ld, failures, ...(scope?.bundle ? { bundle: scope.bundle } : {}) }), failures }; },
    stopService: (labels) => stopServiceJobs({ labels, ld }),
    resumeService: (labels, appPath, from) => resumeService({ home, labels, ld, appPath, ...(from ? { from } : {}) }),
    waitForParent: () => boundedMigrationWait(() => !sameMigrationProcess(parent), "The system app did not exit before migration. Close it and retry.", {timeout}),
    // Resolves true when the port is held by the service's own daemon, restarted from the new build, which the
    // caller must not treat as a daemon to wait out.
    waitForDaemonExit: async (journal) => {
      let accepted = false;
      await boundedMigrationWait(async () => {
        if (!(await migrationPortOccupied(port))) return true;
        accepted = await serviceDaemonOwnsPort({ journal, port, mac, ld, ...(probe ? { probe } : {}) });
        return accepted;
      }, "A background Mission Control daemon is still running. Stop it, then retry the update.", {timeout});
      return accepted;
    },
    launchTarget: async (plan) => {
      await openMigrationApp(plan.target, ["--mission-migration", plan.nonce], mac, plan.stateDirectory);
      let launched;
      await boundedMigrationWait(() => {
        const record = existsSync(join(plan.stateDirectory, MIGRATION_LAUNCH)) ? readMigrationJson(join(plan.stateDirectory, MIGRATION_LAUNCH)) : null;
        if (record?.nonce !== plan.nonce || record?.bundle !== plan.target || record?.stateDirectory !== plan.stateDirectory || record?.commit !== plan.targetIdentity.commit || !record?.identity || !sameMigrationProcess(record)) return false;
        launched = {pid: record.pid, identity: record.identity};
        return true;
      }, "The personal app did not register its launch. Check LaunchServices before recovery.", {timeout});
      return launched;
    },
    waitForReady: (journal) => boundedMigrationWait(async () => {
      if (!sameMigrationProcess(journal.targetProcess)) throw new Error("The personal app exited before confirming readiness.");
      if (processIdentity(journal.targetProcess.pid) !== journal.targetProcess.identity) return false;
      const path = join(journal.plan.stateDirectory, MIGRATION_ACK);
      if (!existsSync(path)) return false;
      const ack = readMigrationJson(path);
      const registration = await mac.run("/usr/bin/lsappinfo", ["list"]);
      const running = await mac.run("/bin/ps", ["-axww", "-o", "pid=,ppid=,stat=,comm="]);
      const foreground = registration.code === 0 && parseLaunchServices(registration.stdout).some((row) => row.id === "com.mission-control.app" && row.bundle === journal.plan.target && row.pid === ack.pid && row.type === "Foreground");
      const responsive = running.code === 0 && parseAppProcesses(running.stdout).some((row) => row.pid === ack.pid && !/[TZUX]/.test(row.state));
      return foreground && responsive && ack.nonce === journal.plan.nonce && ack.pid === journal.targetProcess.pid &&
        ack.identity === journal.targetProcess.identity && ack.commit === journal.plan.targetIdentity.commit &&
        ack.stateDirectory === journal.plan.stateDirectory && ack.bundle === journal.plan.target;
    }, "The personal app did not confirm readiness before the migration timeout.", {timeout}),
    stopTarget: async (journal) => {
      let record = journal.targetProcess;
      if (!record && journal.stage === "target-launching") {
        const path = join(journal.plan.stateDirectory, MIGRATION_LAUNCH);
        if (!existsSync(path)) throw new Error("The personal app launch has no recorded process identity yet. Close the personal app, then reopen the retained system app to recover.");
        record = readMigrationJson(path);
        if (record.nonce !== journal.plan.nonce || record.bundle !== journal.plan.target || record.commit !== journal.plan.targetIdentity.commit || record.stateDirectory !== journal.plan.stateDirectory || !Number.isInteger(record.pid) || record.pid < 1 || typeof record.identity !== "string" || !record.identity) throw new Error("The personal app launch identity does not match this attempt.");
      }
      if (!record || !migrationProcessIsAlive(record.pid)) return;
      const identity = processIdentity(record.pid);
      // The target may exit while ps reads its identity. Positive exit proof needs no
      // signal; an unreadable identity on a still-live process remains a refusal.
      if (!identity && !migrationProcessIsAlive(record.pid)) return;
      if (!identity || !record.identity) throw new Error("The personal app process identity could not be verified for recovery.");
      if (identity !== record.identity) return;
      if (record.pid === process.pid) throw new Error("Close the personal app, then reopen the retained system app to recover.");
      process.kill(record.pid, "SIGTERM");
      try {
        await boundedMigrationWait(() => !sameMigrationProcess(record), "The migration target did not stop.", { timeout: 5000 });
      } catch {
        if (processIdentity(record.pid) === record.identity && sameMigrationProcess(record)) process.kill(record.pid, "SIGKILL");
        await boundedMigrationWait(() => !sameMigrationProcess(record), "The migration target could not be stopped.", { timeout: 5000 });
      }
    },
    launchSource: async (source) => {
      // Startup recovery can be running inside the unchanged source itself. It must
      // continue startup, not wait for its own LaunchServices entry to disappear.
      const registrations = await mac.run("/usr/bin/lsappinfo", ["list"]);
      if (registrations.code !== 0) throw new Error("Could not inspect LaunchServices during migration recovery.");
      if (parseLaunchServices(registrations.stdout).some((row) => row.pid === process.pid && row.id === "com.mission-control.app" && row.bundle === source && row.type === "Foreground")) return;
      await openMigrationApp(source, [], mac);
    },
  };
}

/** The child records itself before asset checks, even if its helper just died.
 * Exclusive creation prevents another launch from replacing this attempt's owner. */
export function recordMigrationLaunch(plan) {
  const identity = processIdentity(process.pid);
  if (!identity) throw new Error("The personal app could not prove its process identity.");
  writeFileSync(join(plan.stateDirectory, MIGRATION_LAUNCH), JSON.stringify({
    nonce: plan.nonce, pid: process.pid, identity, bundle: plan.target,
    commit: plan.targetIdentity.commit, stateDirectory: plan.stateDirectory,
  }), {flag: "wx", mode: 0o600});
}

/** Read-only asset check, before a daemon, SQLite, session restore or an agent starts. */
export function verifyMigrationAssets(bundle) {
  const root = join(bundle, "Contents", "Resources", "app");
  for (const relative of ["dist/main/index.cjs", "dist/preload/index.cjs", "dist/server/index.mjs", "dist/server/foreman-worker.mjs", "dist/web/index.html", "dist/mcp/server.mjs", "dist/satellites/hook.mjs", "dist/native/state-lock.node", "scripts/apply-update.mjs"]) {
    if (readFileSync(join(root, relative)).length === 0) throw new Error(`The personal app is missing a required packaged asset: ${relative}`);
  }
  createRequire(join(root, "package.json"))(join(root, "dist/native/state-lock.node"));
  for (const relative of ["dist/server/index.mjs", "dist/server/foreman-worker.mjs", "dist/mcp/server.mjs"]) {
    const result = spawnSync(process.execPath, ["--check", join(root, relative)], {env: {...process.env, ELECTRON_RUN_AS_NODE: "1"}, stdio: "pipe", timeout: 10_000});
    if (result.error || result.status !== 0) throw new Error(`A packaged module could not be parsed: ${relative}`);
  }
}

/**
 * What an ordinary launch is told while an update helper still owns the transaction.
 *
 * It names no other app on purpose. In place, source and target are the same bundle, so the
 * former "Reopen the system app" advice pointed back at the app the person had just opened.
 * The helper relaunches the app itself when it finishes, committed or restored.
 */
export const MIGRATION_IN_PROGRESS_NOTICE = "Mission Control is installing an update. It will reopen on its own when the update finishes.";

/** The main entry calls this before its ordinary single-instance/redirect decision. */
/** `verifyAssets` and `portCheck` (launchd, process table, health probe) are seams for tests; production uses the defaults. */
export async function migrationStartupGate({ stateDirectory, runningBundle, nonce, port, policy, timeout = MIGRATION_TIMEOUT_MS, verifyAssets = verifyMigrationAssets, portCheck = {} }) {
  if (!existsSync(join(stateDirectory, MIGRATION_JOURNAL))) {
    if (nonce) throw new Error("The migration launch has no matching transaction.");
    return { proceed: true, committed: false, fresh: false };
  }
  let journal = readMigrationJournal(stateDirectory, policy);
  if (journal.stage === "restored" && nonce) throw new Error("This migration attempt was restored. Open the retained system app.");
  if (journal.stage === "complete" || journal.stage === "restored") return { proceed: true, committed: journal.stage === "complete", fresh: false };
  const { plan } = journal;
  const ports = migrationRuntimePorts({ port });
  const target = runningBundle === plan.target;
  if (nonce && (nonce !== plan.nonce || !target)) throw new Error("This launch does not belong to the pending migration.");
  if (journal.ownerRole === "recovery" && sameMigrationProcess(journal.owner) && migrationIsCommitted(journal, migrationReceipt(stateDirectory))) {
    validateMigrationTarget(plan);
    // The personal main process may stay alive with unresolved repairs. A second
    // launch can now use the ordinary redirect/single-instance path immediately.
    return {proceed: true, committed: true, fresh: false};
  }
  // A Finder/Dock launch must leave the bundle before the helper can replace it.
  // Waiting inside this process would itself hold the old executable open.
  if (!nonce && plan.kind === "in-place" && journal.ownerRole === "helper" && sameMigrationProcess(journal.owner)) {
    // Ask the existing helper to reveal its progress, including after Hide. Do not wait
    // here or touch the transaction's journal/deadline: this launch must leave the bundle.
    atomicMigrationJson(updateProgressRequestPath(stateDirectory, plan.nonce), {pid: process.pid, at: Date.now()});
    return {proceed: false, committed: false, fresh: false};
  }
  if (!nonce && sameMigrationProcess(journal.owner)) {
    return {proceed: false, committed: false, fresh: false, notice: MIGRATION_IN_PROGRESS_NOTICE};
  }
  if (target && plan.kind && !nonce && !sameMigrationProcess(journal.owner) && !migrationIsCommitted(journal, migrationReceipt(stateDirectory))) {
    // Recovery must outlive this launch too. Copy a complete runtime before asking
    // this process to leave; never restore over the executable doing the recovery.
    await spawnBundledUpdateHelper({runtimeBundle: runningBundle,
      helperSource: join(runningBundle, "Contents/Resources/app/scripts/apply-update.mjs"), stateDirectory,
      parentPid: process.pid, logPath: join(stateDirectory, "update.log"), recovery: true, handoff: {plan, port}, argv: [
        ...(plan.oldReceipt.sourceClone ? ["--source-clone", plan.oldReceipt.sourceClone] : []),
        "--target-tag", plan.intendedReceipt.releaseTag ?? plan.targetIdentity.commit, "--app-path", plan.source,
        "--parent-pid", String(process.pid), "--state-dir", stateDirectory, "--log-path", join(stateDirectory, "update.log"),
        "--staged-bundle", plan.stagedBundle, "--staged-revision", plan.stagedRevision, "--recovery", "1",
      ]});
    return {proceed: false, committed: false, fresh: false};
  }
  if (target && !migrationIsCommitted(journal, migrationReceipt(stateDirectory))) {
    if (!nonce) throw new Error("An uncommitted personal app cannot start. Reopen the system app to recover the interrupted update.");
    validateMigrationTarget(plan);
    if (realpathSync(runningBundle) !== join(realpathSync(dirname(plan.target)), basename(plan.target))) throw new Error("The migration target resolves to another app.");
    recordMigrationLaunch(plan);
    if (!sameMigrationProcess(journal.owner)) throw new Error("The migration helper exited. Reopen the system app to recover the interrupted update.");
    verifyAssets(plan.target);
    // With the service restarted from this build the daemon may still be binding the port; any other daemon on it is
    // refused, so wait out only the service's own startup.
    if (journal.service?.state === "restarted-from-target") {
      await boundedMigrationWait(async () => !(await daemonPortBlocked({ journal, port, ...portCheck })), "A previous daemon still owns the runtime port. Migration readiness was refused.", { timeout });
    } else if (await migrationPortOccupied(port)) throw new Error("A previous daemon still owns the runtime port. Migration readiness was refused.");
    const identity = processIdentity(process.pid);
    if (!identity) throw new Error("The personal app could not prove its process identity.");
    atomicMigrationJson(join(stateDirectory, MIGRATION_ACK), {
      nonce, pid: process.pid, identity, bundle: runningBundle,
      commit: plan.targetIdentity.commit, stateDirectory: plan.stateDirectory,
    });
  }
  await boundedMigrationWait(() => !sameMigrationProcess(journal.owner), "An update helper is still running. Reopen Mission Control after it finishes.", { timeout });
  if (target && !migrationIsCommitted(journal, migrationReceipt(stateDirectory))) throw new Error("The migration did not commit. Close the personal app and reopen the retained system app to recover.");
  journal = await recoverMigration(stateDirectory, ports, { policy });
  if (journal?.stage === "restored") return { proceed: runningBundle === plan.source, committed: false, fresh: false };
  // A committed target starts only after forward recovery published its marker. The
  // retained source continues to the ordinary validated redirect, never a daemon.
  return { proceed: true, committed: true, fresh: plan.kind !== "in-place" };
}
