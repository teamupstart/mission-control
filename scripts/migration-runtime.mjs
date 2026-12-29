import { spawnBundledUpdateHelper } from "./update-helper-runtime.mjs";
// OS ports for the relocation protocol. All waits have deadlines; all signals require
// the recorded process identity, never just a PID that macOS may have reused.
import { APP_ID, assertSafeAppLaunch, COMMAND_TIMEOUT_MS, findMigrationLaunches, prepareAppLaunch, realMacAppOps, parseLaunchServices, parseAppProcesses, runningRegistrations, updateProgressRequestPath } from "./mac-app-lifecycle.mjs";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";
import { processIdentity, processIsAlive } from "./update-lock.mjs";
import { resolveOwnedRuntime } from "../src/shared/owned-runtime.mjs";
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

/** The new build's database step, relative to its app root (`src/server/prepare-database.ts`). */
const PREPARE_DATABASE_ENTRY = "dist/server/prepare-database.mjs";
/** Only for the read-only check. A backup has no deadline: see `runDatabasePreparation`. */
const DATABASE_CHECK_TIMEOUT_MS = 30_000;

/**
 * Ask `bundle`, the build about to be installed, about the database its migration will change:
 * `check` whether its backup would fit, or `prepare` that backup. Neither migrates anything.
 *
 * It runs that build's own code on that build's own runtime, because only it knows its schema.
 * Resolves `{result: "ready"}`, `{result: "refused", message}` with a sentence for the person, or
 * `{result: "unknown", message}` when there was no answer: a crash, or a check that ran out of
 * time. `{result: "unsupported"}` is a build from before this step existed.
 *
 * A backup is judged by whether its process is still running, never by a clock. Copying,
 * rewriting and validating a large database on a slow disk takes as long as it takes, and a
 * deadline would roll back an update that was working.
 */
export async function runDatabasePreparation({ bundle, stateDirectory, mode, timeout = DATABASE_CHECK_TIMEOUT_MS, runtime }) {
  const entry = join(bundle, "Contents", "Resources", "app", PREPARE_DATABASE_ENTRY);
  if (!existsSync(entry)) return { result: "unsupported" };
  const { command, env: runtimeEnv } = runtime ?? resolveOwnedRuntime({ executable: join(bundle, "Contents", "MacOS", "Mission Control"), kind: "electron" });
  const env = { ...process.env, ...runtimeEnv, MISSION_HOME: stateDirectory };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  return new Promise((resolve) => {
    const child = spawn(command, [entry, `--${mode}`], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let expired = false;
    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-64 * 1024); });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4 * 1024); });
    const timer = mode === "check" ? setTimeout(() => { expired = true; child.kill("SIGKILL"); }, timeout) : null;
    const settle = (value) => { if (timer) clearTimeout(timer); resolve(value); };
    child.once("error", (error) => settle({ result: "unknown", message: `The database step could not start: ${error.message}` }));
    child.once("close", (code, signal) => {
      for (const line of stdout.split("\n").reverse()) {
        let answer;
        try { answer = JSON.parse(line); } catch { continue; }
        if (answer?.missionDatabasePreparation !== 1) continue;
        if (answer.result === "ready") return settle({ result: "ready" });
        if (answer.result === "refused" && typeof answer.message === "string") return settle({ result: "refused", message: answer.message });
      }
      const detail = stderr.trim().split("\n").find((line) => /error/i.test(line)) ?? "";
      settle({ result: "unknown", message: expired ? "The database check did not finish in time."
        : `The database step stopped before it finished (${signal ?? `code ${code}`}). ${detail}`.trim() });
    });
  });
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
 * Every check before the migration app is opened, giving the launchd sweep the migration's own budget.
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
async function checkMigrationLaunch(bundle, mac) {
  await prepareAppLaunch(bundle, mac);
  await assertSafeAppLaunch(bundle, mac, MIGRATION_TIMEOUT_MS);
}

/** Only `open` itself: the checks before it run in `checkMigrationLaunch`, before the transaction records a launch. */
async function openMigrationApp(bundle, args, mac, stateDirectory = process.env.MISSION_HOME) {
  const result = await mac.run("/usr/bin/open", [bundle, ...(stateDirectory ? ["--env", `MISSION_HOME=${stateDirectory}`] : []), ...(args.length ? ["--args", ...args] : [])], COMMAND_TIMEOUT_MS);
  if (result.code !== 0) throw new Error("LaunchServices could not open the migration app.");
}

/**
 * What to do after an interrupted attempt. In place there is one app: opening it again starts
 * recovery, which restores the previous version. Every other transaction keeps its original
 * advice; this change is about the in-place update only.
 */
export function migrationRecoveryAdvice(plan) {
  return plan.kind === "in-place" ? "Quit Mission Control and open it again; it restores the previous version on its own."
    : "Close the personal app, then reopen the retained system app to recover.";
}

/** The same bound `readMigrationJson` holds every migration record to. */
const MAX_LAUNCH_RECORD_BYTES = 256 * 1024;

/** How often a launch-record publish is tried while the path keeps changing hands. */
const PUBLISH_TRIES = 4;

/** Stages at which the new build is in place and this attempt may have opened it. */
const LAUNCHABLE_STAGES = ["target-staged", "target-launching"];

/**
 * The attempt's launch record, a recovery's claim on it (`abandoned`), an `obsolete` record that
 * cannot be this attempt's, or null when there is none.
 *
 * A record is obsolete when it names another attempt, or cannot be parsed. The first is a late
 * startup of an earlier attempt that published after the next update cleared the path and died
 * before its journal check could withdraw it. The second is a build from before atomic
 * publication killed between creating the record and writing it. Neither can vouch for anything
 * in this attempt, and the argv scan still finds whatever process wrote it.
 */
function readLaunchRecord(plan) {
  const path = join(plan.stateDirectory, MIGRATION_LAUNCH);
  const stats = lstatSync(path, {throwIfNoEntry: false});
  if (!stats) return null;
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_LAUNCH_RECORD_BYTES) throw new Error("The migration record is not a bounded regular file.");
  // One read, kept with what it decided, so a removal can prove it removes exactly this record.
  let text;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    // Withdrawn between the stat and the read - an earlier attempt's startup removing its own
    // record. It is absent, as if the stat had not found it.
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let record;
  try { record = JSON.parse(text); }
  catch (error) {
    if (error instanceof SyntaxError) return {obsolete: true, text};
    throw error;
  }
  if (record?.nonce !== plan.nonce) return {obsolete: true, text};
  if (record.abandoned === true) return {abandoned: true};
  if (record.bundle !== plan.target || record.commit !== plan.targetIdentity.commit || record.stateDirectory !== plan.stateDirectory || !Number.isInteger(record.pid) || record.pid < 1 || typeof record.identity !== "string" || !record.identity) throw new Error("The personal app launch identity does not match this attempt.");
  return record;
}

/**
 * Publish the launch record whole and exclusively, or not at all.
 *
 * Both of its writers - recovery claiming it, the target recording itself - need the record to
 * appear complete, because the next reader parses it, and exclusive, because the first owner wins.
 * Writing the final path directly gives the second but not the first: a writer killed between
 * creating the file and writing it leaves an empty record. So the record is written whole to a
 * private sibling and hard-linked into place, which is atomic and fails with EEXIST when another
 * owner published first. An interrupted writer leaves at most its private sibling, which no reader
 * opens (`removeLaunchRecords` sweeps it).
 */
function publishLaunchRecord(plan, value) {
  const path = join(plan.stateDirectory, MIGRATION_LAUNCH);
  const temporary = `${path}.${randomBytes(16).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), {flag: "wx", mode: 0o600});
    linkSync(temporary, path);
  } finally {
    rmSync(temporary, {force: true});
  }
}

/**
 * Close the launch record to this attempt's target, so a target that `open` starts from now on
 * cannot record itself and refuses to start (`recordMigrationLaunch`). Returns the record the
 * target wrote first, when it won that race.
 */
function claimLaunchRecord(plan) {
  // `{claimed: true}` when this recovery's claim is on the path; otherwise whatever holds it.
  return publishOverObsolete(plan, {nonce: plan.nonce, abandoned: true, pid: process.pid}) ?? {claimed: true};
}

/**
 * Publish `value` as this attempt's launch record. When the path already holds an obsolete record
 * (`readLaunchRecord`), that one is cleared, once, and the path decides again. Returns null when
 * `value` was published, or the record that holds the path instead.
 *
 * Only a writer of the attempt the journal names may call this: to a late startup of an earlier
 * attempt the current attempt's own record reads as obsolete (`recordMigrationLaunch` checks
 * first). And the clearing removes only the exact record that was read: another writer of this
 * attempt may have cleared it and published in between (`removeIfUnchanged`).
 */
function publishOverObsolete(plan, value) {
  let cleared = false;
  for (let tries = 0; tries < PUBLISH_TRIES; tries++) {
    try {
      publishLaunchRecord(plan, value);
      return null;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const current = readLaunchRecord(plan);
      // Whatever held the path left it between the failed publish and this read - an earlier
      // attempt's startup withdrawing its record. Nothing holds it now, so publish again; a
      // null here must never read as "published".
      if (current === null) continue;
      if (!current.obsolete || cleared) return current;
      // An attempt's startup can pass its journal check and resume only after a rollback retired
      // that attempt and the next one recorded itself; to it, the next attempt's record reads as
      // obsolete. Ownership is therefore checked at the removal itself, not only before publishing.
      if (!launchStillPending(plan)) return current;
      removeIfUnchanged(plan, current.text);
      cleared = true;
    }
  }
  // The path kept changing hands: this record was not published.
  return {contended: true};
}

/**
 * Remove the launch record only while it is still exactly `text`. The record is first renamed to a
 * private sibling, which takes whatever holds the path at that instant in one step; if that is not
 * the record judged obsolete, it is linked straight back. A record a writer published in the
 * moment between is then the one left on the path, and its loser is found by the argv scan like
 * any other launch of this attempt. The sibling has the name `removeLaunchRecords` sweeps.
 */
function removeIfUnchanged(plan, text) {
  const path = join(plan.stateDirectory, MIGRATION_LAUNCH);
  const aside = `${path}.${randomBytes(16).toString("hex")}.tmp`;
  try { renameSync(path, aside); }
  catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  try {
    if (readFileSync(aside, "utf8") === text) return;
    try { linkSync(aside, path); }
    catch (error) { if (error?.code !== "EEXIST") throw error; }
  } finally {
    rmSync(aside, {force: true});
  }
}

/**
 * Stop one process of this attempt, authorized only by its pid AND the start identity recorded or
 * read for it, never by a pid that macOS may since have reused.
 */
async function stopMigrationProcess(record, plan) {
  if (!migrationProcessIsAlive(record.pid)) return;
  const identity = processIdentity(record.pid);
  // The target may exit while ps reads its identity. Positive exit proof needs no
  // signal; an unreadable identity on a still-live process remains a refusal.
  if (!identity && !migrationProcessIsAlive(record.pid)) return;
  if (!identity || !record.identity) throw new Error("The personal app process identity could not be verified for recovery.");
  if (identity !== record.identity) return;
  if (record.pid === process.pid) throw new Error(migrationRecoveryAdvice(plan));
  process.kill(record.pid, "SIGTERM");
  try {
    await boundedMigrationWait(() => !sameMigrationProcess(record), "The migration target did not stop.", { timeout: 5000 });
  } catch {
    if (processIdentity(record.pid) === record.identity && sameMigrationProcess(record)) process.kill(record.pid, "SIGKILL");
    await boundedMigrationWait(() => !sameMigrationProcess(record), "The migration target could not be stopped.", { timeout: 5000 });
  }
}

export function migrationRuntimePorts({ parent, port, inventory, checkpoint, timeout = MIGRATION_TIMEOUT_MS, mac = realMacAppOps(), ld = launchd(), home = process.env.HOME, log, probe, prepareDatabase = runDatabasePreparation }) {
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
    // The new build's database backup, taken before that build is installed. No answer is as
    // good as a refusal here: committing would leave a daemon that has to back up on its own.
    prepareDatabase: async (plan) => {
      const answer = await prepareDatabase({ bundle: plan.stagedBundle, stateDirectory: plan.stateDirectory, mode: "prepare" });
      if (answer.result === "unsupported") log?.("this build has no database step; its daemon will back up the database when it starts");
      else if (answer.result !== "ready") throw new Error(answer.message);
    },
    // Everything that can refuse a launch, before the transaction records one: a refusal here leaves
    // the attempt at `target-staged` with nothing spawned, which recovery then proves by its scan.
    prepareTargetLaunch: (plan) => checkMigrationLaunch(plan.target, mac),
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
      const {plan} = journal;
      if (journal.targetProcess) return stopMigrationProcess(journal.targetProcess, plan);
      // Outside the in-place update - a protocol-1 relocation, an app-name migration - the original
      // safeguard stands: a launch recorded as intended with no process identity preserves both
      // bundles, and recovery refuses to relaunch until the target's launch record appears.
      if (plan.kind !== "in-place") {
        if (journal.stage !== "target-launching") return;
        const path = join(plan.stateDirectory, MIGRATION_LAUNCH);
        if (!existsSync(path)) throw new Error("The personal app launch has no recorded process identity yet. Close the personal app, then reopen the retained system app to recover.");
        const record = readMigrationJson(path);
        if (record.nonce !== plan.nonce || record.bundle !== plan.target || record.commit !== plan.targetIdentity.commit || record.stateDirectory !== plan.stateDirectory || !Number.isInteger(record.pid) || record.pid < 1 || typeof record.identity !== "string" || !record.identity) throw new Error("The personal app launch identity does not match this attempt.");
        return stopMigrationProcess(record, plan);
      }
      // Before the new build is in place there is nothing of this attempt to launch.
      if (!LAUNCHABLE_STAGES.includes(journal.stage)) return;
      // The new build is in place and no target process is recorded. At `target-launching`
      // `open` may have started the target before its identity was recorded: the helper died,
      // or `open` failed, between the two. At `target-staged` a check before `open` refused, or
      // the attempt was interrupted before it. Neither is taken as "did not launch" on trust.
      // First close the record, so a target started from here on refuses to run; then any
      // process that carries this attempt's launch argument is that launch, and is stopped by
      // its own identity. Only when none exists is there nothing to stop.
      const found = readLaunchRecord(plan);
      const holder = found && !found.obsolete ? found : claimLaunchRecord(plan);
      // The scan may stand in for a launch record only behind a claim that refuses a late startup:
      // this recovery's own, or one an earlier recovery of this attempt left. A target's own record
      // names the launch to stop. A path still held by another attempt's record, or that kept
      // changing hands, confirms no claim, and without one nothing is restored.
      if (!holder.claimed && !holder.abandoned) {
        if (!holder.obsolete && !holder.contended) return stopMigrationProcess(holder, plan);
        throw new Error(`Recovery could not claim this update's launch record, so it cannot prove that the new build never started. Nothing was restored. ${migrationRecoveryAdvice(plan)}`);
      }
      // One look is not enough: an `open` it sees may deliver the target and exit before its
      // arguments are read, and a pid may change owners mid-read. So look again until one look
      // finds nothing of this attempt and nothing in flight, stopping each target it finds by its
      // identity and waiting out each `open` still delivering one. Nothing new can start meanwhile:
      // the claimed record refuses a target that `open` delivers from now on.
      //
      // And one clean look is not proof either. Its snapshot can predate the target: an `open` it
      // caught can deliver the target and exit, and hand its pid to another process, before the
      // pid is read - within the same second, which is all the start time `ps` prints can tell
      // apart. Only an `open` started before the helper died carries this nonce, and it exits
      // only after its target exists, so any target it delivered before one look ended is in the
      // next look's snapshot. Two clean looks in a row are therefore the proof.
      let clean = 0;
      await boundedMigrationWait(async () => {
        const {launches, unsettled} = await findMigrationLaunches(plan.target, plan.nonce, mac);
        for (const launch of launches) {
          if (launch.kind !== "target") continue;
          await stopMigrationProcess(launch, plan);
        }
        clean = !launches.length && !unsettled ? clean + 1 : 0;
        return clean >= 2;
      }, `Recovery could not confirm that this update's launch of the new build ended. Nothing was restored. ${migrationRecoveryAdvice(plan)}`, {timeout});
    },
    launchSource: async (source, {inPlace = false} = {}) => {
      if (!inPlace) {
        // A protocol-1 relocation's relaunch of the retained system app, unchanged: startup
        // recovery inside that unchanged app continues rather than opening a second instance;
        // otherwise the app is checked and opened.
        const registrations = await mac.run("/usr/bin/lsappinfo", ["list"]);
        if (registrations.code !== 0) throw new Error("Could not inspect LaunchServices during migration recovery.");
        if (parseLaunchServices(registrations.stdout).some((row) => row.pid === process.pid && row.id === APP_ID && row.bundle === source && row.type === "Foreground")) return;
        await checkMigrationLaunch(source, mac);
        return openMigrationApp(source, [], mac);
      }
      // After an in-place restore. The restored app may already be open, or open while the checks below run: startup
      // recovery inside the unchanged source itself, or an instance someone opened while the
      // helper restored it. Either is the relaunch this step exists for, at whichever look it
      // appears; waiting for that registration to disappear would refuse a healthy app. Only the
      // bundle's own app executable, registered and running, counts: not a stopped instance, a
      // row whose process exited, or a helper or tool inside the bundle.
      const reopened = (row) => row.id === APP_ID && row.type === "Foreground" && row.main && !/[TZUX]/.test(row.state);
      const isOpen = async () => (await runningRegistrations(source, mac)).some(reopened);
      // Any step can fail because the restored app is starting at that moment: a LaunchServices
      // read or `lsregister` fails while it registers, the sweep sees its main process before
      // LaunchServices lists it and refuses it as unregistered, or `open` reports a failure as
      // the person's own open wins. A failed step is therefore forgiven when the app has
      // registered by then; otherwise the step's own error stands.
      const settled = async (check) => {
        try { return await check(); }
        catch (error) {
          if (await isOpen().catch(() => false)) return true;
          throw error;
        }
      };
      if (await settled(isOpen)) return;
      if (await settled(() => prepareAppLaunch(source, mac, undefined, {accept: reopened}))) return;
      if (await settled(async () => { await assertSafeAppLaunch(source, mac, MIGRATION_TIMEOUT_MS); return isOpen(); })) return;
      await settled(async () => { await openMigrationApp(source, [], mac); return true; });
    },
  };
}

/** The child records itself before asset checks, even if its helper just died.
 * Exclusive publication prevents another launch from replacing this attempt's owner, and a
 * recovery that already closed the record (`claimLaunchRecord`) refuses this launch.
 *
 * The record counts only while its attempt is still the pending transaction. A launch can pass
 * the journal check and be descheduled before it publishes, and by the time it resumes a
 * rollback may have archived the journal and removed its own claim, leaving the path free. So
 * after publishing, the journal is read again: if it is gone, names another attempt or is
 * finished, this record is withdrawn and the launch refused. The rollback archives the journal
 * before it removes the claim, so a record published into the freed path always sees that. */
export function recordMigrationLaunch(plan) {
  const identity = processIdentity(process.pid);
  if (!identity) throw new Error("The personal app could not prove its process identity.");
  const refused = () => new Error(`This launch arrived after the update was already being rolled back, so it will not start. ${migrationRecoveryAdvice(plan)}`);
  const record = {nonce: plan.nonce, pid: process.pid, identity, bundle: plan.target,
    commit: plan.targetIdentity.commit, stateDirectory: plan.stateDirectory};
  // Outside the in-place update the target records itself exactly as before.
  if (plan.kind !== "in-place") {
    writeFileSync(join(plan.stateDirectory, MIGRATION_LAUNCH), JSON.stringify(record), {flag: "wx", mode: 0o600});
    return;
  }
  // A launch of an attempt that is no longer the pending one touches nothing: to it, the current
  // attempt's own record reads as obsolete, and clearing it would remove that attempt's claim.
  if (!launchStillPending(plan)) throw refused();
  // A recovery's claim, or another launch of this attempt, holds the path: refused. A record an
  // earlier attempt left behind does not stop this one (`publishOverObsolete`).
  if (publishOverObsolete(plan, record)) throw refused();
  if (!launchStillPending(plan)) {
    withdrawLaunchRecord(plan, record);
    throw refused();
  }
}

/** Whether `plan` is still the transaction its journal names and that has not finished. */
function launchStillPending(plan) {
  const path = join(plan.stateDirectory, MIGRATION_JOURNAL);
  try {
    const journal = existsSync(path) ? readMigrationJson(path) : null;
    return journal?.plan?.nonce === plan.nonce && !["restored", "complete"].includes(journal.stage);
  } catch { return false; }
}

/** Remove the launch record only while it is still the one this process published. */
function withdrawLaunchRecord(plan, record) {
  const path = join(plan.stateDirectory, MIGRATION_LAUNCH);
  try {
    const current = readMigrationJson(path);
    if (current.nonce === record.nonce && current.pid === record.pid && current.identity === record.identity) rmSync(path, {force: true});
  } catch { /* Gone, or another owner's: either way not this launch's to remove. */ }
}

/** Read-only asset check, before a daemon, SQLite, session restore or an agent starts. */
export function verifyMigrationAssets(bundle) {
  const root = join(bundle, "Contents", "Resources", "app");
  for (const relative of ["dist/main/index.cjs", "dist/preload/index.cjs", "dist/server/index.mjs", "dist/server/foreman-worker.mjs", PREPARE_DATABASE_ENTRY, "dist/web/index.html", "dist/mcp/server.mjs", "dist/satellites/hook.mjs", "dist/native/state-lock.node", "scripts/apply-update.mjs"]) {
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

/**
 * What an ordinary launch is told when it finds an interrupted update and hands its rollback to
 * a recovery helper. That launch must leave the bundle before the helper can restore it, so it
 * cannot open a window; without this notice it quit with no sign of what was happening. The
 * helper reopens the restored app itself, and a reopen that fails leaves an outcome saying so.
 */
export const MIGRATION_RECOVERY_NOTICE = "Mission Control is restoring the previous version after an interrupted update. It will reopen on its own.";

/** The main entry calls this before its ordinary single-instance/redirect decision. */
/** `verifyAssets`, `portCheck` (launchd, process table, health probe), `spawnRecovery` (the detached recovery helper) `checkDatabase` (the space check) and `beforeLaunchRecord` (where a test deschedules a launch just before it records itself) are seams for tests; production uses the defaults. */
export async function migrationStartupGate({ stateDirectory, runningBundle, nonce, port, policy, timeout = MIGRATION_TIMEOUT_MS, verifyAssets = verifyMigrationAssets, portCheck = {}, spawnRecovery = spawnBundledUpdateHelper, beforeLaunchRecord, checkDatabase = runDatabasePreparation }) {
  if (!existsSync(join(stateDirectory, MIGRATION_JOURNAL))) {
    if (nonce) throw new Error("The migration launch has no matching transaction.");
    return { proceed: true, committed: false, fresh: false };
  }
  let journal = readMigrationJournal(stateDirectory, policy);
  if (journal.stage === "restored" && nonce) throw new Error(journal.plan.kind === "in-place" ? "This update attempt was rolled back. Open Mission Control again to use the previous version." : "This migration attempt was restored. Open the retained system app.");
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
    await spawnRecovery({runtimeBundle: runningBundle,
      helperSource: join(runningBundle, "Contents/Resources/app/scripts/apply-update.mjs"), stateDirectory,
      parentPid: process.pid, logPath: join(stateDirectory, "update.log"), recovery: true, handoff: {plan, port}, argv: [
        ...(plan.oldReceipt.sourceClone ? ["--source-clone", plan.oldReceipt.sourceClone] : []),
        "--target-tag", plan.intendedReceipt.releaseTag ?? plan.targetIdentity.commit, "--app-path", plan.source,
        "--parent-pid", String(process.pid), "--state-dir", stateDirectory, "--log-path", join(stateDirectory, "update.log"),
        "--staged-bundle", plan.stagedBundle, "--staged-revision", plan.stagedRevision, "--recovery", "1",
      ]});
    return {proceed: false, committed: false, fresh: false, ...(plan.kind === "in-place" ? {notice: MIGRATION_RECOVERY_NOTICE} : {})};
  }
  if (target && !migrationIsCommitted(journal, migrationReceipt(stateDirectory))) {
    if (!nonce) throw new Error("An uncommitted personal app cannot start. Reopen the system app to recover the interrupted update.");
    validateMigrationTarget(plan);
    if (realpathSync(runningBundle) !== join(realpathSync(dirname(plan.target)), basename(plan.target))) throw new Error("The migration target resolves to another app.");
    await beforeLaunchRecord?.();
    recordMigrationLaunch(plan);
    if (!sameMigrationProcess(journal.owner)) throw new Error(plan.kind === "in-place" ? `The update helper exited before this build was confirmed. ${migrationRecoveryAdvice(plan)}` : "The migration helper exited. Reopen the system app to recover the interrupted update.");
    verifyAssets(plan.target);
    // With the service restarted from this build the daemon may still be binding the port; any other daemon on it is
    // refused, so wait out only the service's own startup.
    if (journal.service?.state === "restarted-from-target") {
      await boundedMigrationWait(async () => !(await daemonPortBlocked({ journal, port, ...portCheck })), "A previous daemon still owns the runtime port. Migration readiness was refused.", { timeout });
    } else if (await migrationPortOccupied(port)) throw new Error("A previous daemon still owns the runtime port. Migration readiness was refused.");
    // A helper from before the database step installs this build without a backup, so this is the
    // last point where a shortage can still roll the update back. Copied by a current helper, the
    // backup already exists and the check says so. Skipped when that older helper has already
    // started this build's service: its daemon may be writing the very backup this would measure.
    if (journal.service?.state !== "restarted-from-target") {
      const database = await checkDatabase({ bundle: plan.target, stateDirectory: plan.stateDirectory, mode: "check" });
      if (database.result === "refused") throw new Error(`${database.message} The update was not installed.`);
    }
    const identity = processIdentity(process.pid);
    if (!identity) throw new Error("The personal app could not prove its process identity.");
    atomicMigrationJson(join(stateDirectory, MIGRATION_ACK), {
      nonce, pid: process.pid, identity, bundle: runningBundle,
      commit: plan.targetIdentity.commit, stateDirectory: plan.stateDirectory,
    });
  }
  await boundedMigrationWait(() => !sameMigrationProcess(journal.owner), "An update helper is still running. Reopen Mission Control after it finishes.", { timeout });
  if (target && !migrationIsCommitted(journal, migrationReceipt(stateDirectory))) throw new Error(plan.kind === "in-place" ? `The update did not commit. ${migrationRecoveryAdvice(plan)}` : "The migration did not commit. Close the personal app and reopen the retained system app to recover.");
  journal = await recoverMigration(stateDirectory, ports, { policy });
  if (journal?.stage === "restored") return { proceed: runningBundle === plan.source, committed: false, fresh: false };
  // A committed target starts only after forward recovery published its marker. The
  // retained source continues to the ordinary validated redirect, never a daemon.
  return { proceed: true, committed: true, fresh: plan.kind !== "in-place" };
}
