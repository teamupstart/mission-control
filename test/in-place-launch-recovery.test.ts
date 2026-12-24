// A failure before the new build is opened must always roll an in-place update back on its own.
//
// Observed on 2026-12-21 (2.7.0, ef345704 -> 0d82df61, in place), three attempts out of three:
//
//  1. Every bundle process had exited and the new bundle was swapped in, yet the pre-open check
//     waited 25s for LaunchServices to stop listing the app and gave up. macOS keeps a quit app's
//     Foreground row, with its dead pid, for as long as any process the app started is still
//     alive - an agent CLI or MCP server outside the bundle is enough - and `open` launches a
//     fresh instance regardless. A second attempt ended the same way, but the poll's last probe
//     was handed a near-zero budget and its time-limit error replaced the real reason.
//  2. The journal was left at `target-launching` with no launch record, and every later open ran
//     recovery that refused in `stopTarget` ("no recorded process identity yet ... reopen the
//     retained system app"): in place there is no other app, and the app quit with no window.
//  3. After a manual unblock the restore succeeded, but `launchSource` refused because the
//     restored app, opened again by hand, was listed in LaunchServices; recovery runs in the
//     helper, so only a registration with the helper's own pid was accepted. The outcome said
//     "Recovery failed ... Manual recovery is required" while the app was up and healthy.
//
// The journal, receipt, bundle swap and LaunchServices logic are the production code; only the
// macOS observations (`lsappinfo`, `ps`, `open`, the kernel argv read) are scripted.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import fs, { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { inspectBundle } from '../scripts/install-staged-app.mjs';
import { MIGRATION_ACK, MIGRATION_JOURNAL, MIGRATION_LAUNCH, atomicMigrationJson, claimInstallReceiptWriter, prepareInPlaceInstall, readMigrationJournal, readMigrationJson, recoverMigration, runMigration, type MigrationJournal, type MigrationPlan } from '../scripts/install-migration.mjs';
import { MIGRATION_RECOVERY_NOTICE, migrationRuntimePorts, migrationStartupGate, recordMigrationLaunch } from '../scripts/migration-runtime.mjs';
import { findMigrationLaunches, prepareAppLaunch, type MacAppOps } from '../scripts/mac-app-lifecycle.mjs';
import type { Launchd } from '../scripts/launchd-service.mjs';
import { processIdentity } from '../scripts/update-lock.mjs';
import { inPlaceFixture } from './helpers/in-place-migration.ts';

/** A pid no process on this machine has: the pid of a quit app whose row LaunchServices kept. */
const DEAD_PID = 2147483646;

const registration = (bundle: string, pid: number) =>
  `1) "Mission Control" ASN:0x0-0x123:\n    bundleID="com.mission-control.app"\n    bundle path="${bundle}"\n    pid = ${pid} type="Foreground"\n`;

/** The launchd domain is never this test's to touch; any use of it fails the test. */
const refusingLaunchd = new Proxy({}, {get: () => () => { throw new Error('this test must not reach launchd'); }}) as Launchd;

interface MacScript {
  /** `lsappinfo list`, read on every call. */
  apps: () => string;
  /** `ps -axww -o pid=,ppid=,stat=,comm=` rows, read on every call. */
  processes?: () => string;
  /** What `open` does: for the target, register its launch as the real app would. */
  open?: (args: string[]) => void;
  /** `open`'s exit status; non-zero is LaunchServices refusing to open the app. */
  openCode?: () => number;
  /** How long the process snapshot takes; a budget shorter than this is killed, as the real ops do. */
  psMs?: number;
  lsregisterCode?: number;
  /** How long `lsappinfo` takes; a budget shorter than this is killed, as the real ops do. */
  lsappinfoMs?: number | ((timeout: number | undefined) => number);
  /** `lsappinfo`'s exit status at a given (scripted) time; non-zero is an inspection failure, not a time limit. */
  lsappinfoCode?: (now: number) => number;
  /** The kernel's argv per pid: undefined once exited, null when unreadable. A function sees each read in order. */
  argv?: Map<number, string[] | null> | ((pid: number) => string[] | null | undefined);
  /** A pid's start identity; the real one unless a test scripts a pid changing owners. */
  identity?: (pid: number) => string | null;
  /** `ps -o uid= -p <pid>` per pid; a pid missing here is unreadable. */
  uids?: Map<number, number>;
  /** Start identities (`lstart` and command, as `processIdentity` reads them) for scripted pids. */
  identities?: Map<number, string>;
  /** What `ps -o uid=,lstart=,command= -p <pid>` prints, when a test scripts the owner read itself. */
  uidLookup?: (pid: number) => string | null;
  /** Runs after each process snapshot is taken: what happens to scripted processes once it was read. */
  afterSnapshot?: () => void;
}

/** The start `ps` prints for a process with this identity: the identity's leading `lstart`. */
const startOf = (identity: string | null) => (identity ?? 'Thu Jan 1 00:00:00 1970').split(' ').slice(0, 5).join(' ');

function scriptedMac(script: MacScript) {
  let now = 0;
  const identity = script.identity ?? ((pid: number) => script.identities?.get(pid) ?? processIdentity(pid));
  // A snapshot is read in one go, and only then do scripted processes move on.
  const snapshot = (rows: string) => { const text = rows; script.afterSnapshot?.(); return text; };
  const calls: string[] = [];
  const mac: MacAppOps = {
    uid: 501, now: () => now, sleep: async (ms) => { now += ms; },
    identity, readAck: () => null,
    kill: () => { throw new Error('LaunchServices inspection must not signal'); },
    processArguments: (pid) => {
      if (typeof script.argv === 'function') {
        const argv = script.argv(pid);
        return argv === undefined ? undefined : argv === null ? null : {argv, env: []};
      }
      if (!script.argv?.has(pid)) return undefined;
      const argv = script.argv.get(pid);
      return argv === null || argv === undefined ? null : {argv, env: []};
    },
    run: async (command, args, timeout) => {
      calls.push(`${command.split('/').at(-1)} ${args.join(' ')}`);
      if (command.endsWith('/lsappinfo')) {
        const cost = typeof script.lsappinfoMs === 'function' ? script.lsappinfoMs(timeout) : script.lsappinfoMs ?? 0;
        const code = script.lsappinfoCode?.(now) ?? 0;
        if (code !== 0) { now += cost; return {code, stdout: ''}; }
        if (timeout !== undefined && cost > timeout) {
          now += timeout;
          // As the real ops report a command they killed for running past its budget.
          throw Object.assign(new Error('Could not inspect macOS launch state within the time limit (lsappinfo).'), {timedOut: true, budget: timeout});
        }
        now += cost;
        return {code: 0, stdout: script.apps()};
      }
      if (command.endsWith('/lsregister')) return {code: script.lsregisterCode ?? 0, stdout: ''};
      if (command === '/bin/ps' && (args.includes('uid=,lstart=,command=') || args.includes('uid='))) {
        const pid = Number(args.at(-1));
        const uid = script.uids?.get(pid);
        const line = script.uidLookup?.(pid) ?? (uid === undefined || !identity(pid) ? null : `${uid} ${identity(pid)}`);
        if (line === null) return {code: 1, stdout: ''};
        return {code: 0, stdout: `${args.includes('uid=') ? line.split(' ')[0] : line}\n`};
      }
      if (command === '/bin/ps' && args.includes('args=')) return {code: 0, stdout: ''};
      if (command === '/bin/ps' && args.includes('pid=,stat=,lstart=,comm=')) {
        const rows = (script.processes?.() ?? '').split('\n').filter(Boolean).map((line) => {
          const [pid, , state, ...executable] = line.trim().split(/\s+/);
          return `${pid} ${state} ${startOf(identity(Number(pid)))} ${executable.join(' ')}`;
        });
        return {code: 0, stdout: snapshot(`1 Ss Mon Dec 21 07:01:29 2026 /sbin/launchd\n${rows.map((row) => `${row}\n`).join('')}`)};
      }
      if (command === '/bin/ps') {
        const cost = script.psMs ?? 0;
        if (timeout !== undefined && cost > timeout) {
          now += timeout;
          throw Object.assign(new Error('Could not inspect macOS launch state within the time limit (ps).'), {timedOut: true, budget: timeout});
        }
        now += cost;
        return {code: 0, stdout: snapshot(`1 0 S /sbin/launchd\n${script.processes?.() ?? ''}`)};
      }
      if (command === '/bin/launchctl' && args[0] === 'list') return {code: 0, stdout: 'PID\tStatus\tLabel\n'};
      if (command === '/bin/launchctl') return {code: 1, stdout: ''};
      if (command === '/usr/bin/open') { script.open?.(args); return {code: script.openCode?.() ?? 0, stdout: ''}; }
      throw new Error(`unexpected macOS command ${command}`);
    },
  };
  return {mac, calls, opens: () => calls.filter((call) => call.startsWith('open ')).length};
}

/** The real runtime ports on the scripted Mac, with the fixture's stubs for everything that is not about the launch. */
/**
 * `timeout` is the transaction's wait deadline, 120s in production. It bounds every recovery scan
 * loop here, including the real `ps` reads that stop a target and the two clean looks after it, so
 * it is generous enough for a loaded machine; only a test that waits it out on purpose shortens it.
 */
function launchPorts(f: ReturnType<typeof inPlaceFixture>, mac: MacAppOps, {timeout = 10_000} = {}) {
  const real = migrationRuntimePorts({port: 1, timeout, mac, ld: refusingLaunchd, home: f.root});
  return {...real, waitForParent: f.ports.waitForParent, waitForDaemonExit: f.ports.waitForDaemonExit,
    waitForReady: f.ports.waitForReady, launchSource: f.ports.launchSource,
    suspendService: undefined, stopService: undefined, resumeService: undefined};
}

/** What the new build writes as its first act when `open` starts it with this attempt's nonce. */
function registerTargetLaunch(plan: MigrationPlan) {
  const identity = processIdentity(process.pid);
  assert.ok(identity);
  writeFileSync(join(plan.stateDirectory, MIGRATION_LAUNCH), JSON.stringify({nonce: plan.nonce, pid: process.pid, identity,
    bundle: plan.target, commit: plan.targetIdentity.commit, stateDirectory: plan.stateDirectory}), {flag: 'wx', mode: 0o600});
}

const outcome = (state: string) => JSON.parse(readFileSync(join(state, 'update-outcome.json'), 'utf8')) as {result: string; message: string};

function assertRestored(f: ReturnType<typeof inPlaceFixture>) {
  assert.equal(existsSync(join(f.stateDirectory, MIGRATION_JOURNAL)), false, 'the journal was not retired after the restore');
  assert.ok(f.plan.backup, 'an in-place plan names its recovery copy');
  assert.equal(readMigrationJson(join(dirname(f.plan.backup), 'restored-journal.json')).stage, 'restored');
  assert.equal(inspectBundle(f.plan.target).digest, f.plan.sourceDigest, 'the previous build is not back in place');
}

/** The state the shipped helper leaves when it dies, or its launch fails, after publishing the launch stage. */
async function interruptedAtLaunch(f: ReturnType<typeof inPlaceFixture>) {
  const ports = {...f.ports, launchTarget: async () => { throw Object.assign(new Error('helper died while opening the new build'), {migrationCrash: true}); }};
  await assert.rejects(runMigration(f.plan, ports), /helper died/);
  const journal = readMigrationJournal(f.stateDirectory);
  assert.equal(journal?.stage, 'target-launching');
  assert.equal(journal?.targetProcess, null);
  assert.equal(existsSync(join(f.stateDirectory, MIGRATION_LAUNCH)), false);
  assert.equal(inspectBundle(f.plan.target).digest, f.plan.descriptor!.digest, 'the new build is the one on disk');
  f.events.length = 0;
}

test('a quit app\'s LaunchServices row that outlived its pid does not stop the new build from opening', async (t) => {
  const f = inPlaceFixture(t);
  const {mac, opens} = scriptedMac({apps: () => registration(f.plan.target, DEAD_PID), open: () => registerTargetLaunch(f.plan)});
  const result = await runMigration(f.plan, launchPorts(f, mac));
  assert.equal(result.committed, true, result.error);
  assert.equal(opens(), 1);
});

test('a launch that fails before the new build is opened rolls back on its own and says why', async (t) => {
  const f = inPlaceFixture(t);
  const {mac, opens} = scriptedMac({apps: () => '', lsregisterCode: 1});
  const result = await runMigration(f.plan, launchPorts(f, mac));
  assert.equal(result.committed, false);
  assert.equal(opens(), 0, 'nothing was opened');
  assert.doesNotMatch(result.error ?? '', /Recovery failed|no recorded process identity/);
  assertRestored(f);
  const {message} = outcome(f.stateDirectory);
  assert.match(message, /^The update did not commit\. Could not inspect macOS launch state\b/);
  assert.doesNotMatch(message, /Recovery failed|Manual recovery|system app|both installations/);
  assert.deepEqual(f.events, ['launch-source']);
});

/** A real process that carries this attempt's launch argument and runs, as `ps` reports it, from the bundle. */
async function attemptProcess(t: test.TestContext, plan: MigrationPlan) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', '--mission-migration', plan.nonce], {stdio: 'ignore'});
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  await new Promise((resolve) => child.once('spawn', resolve));
  const exited = new Promise<NodeJS.Signals | null>((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
  const binary = `${plan.target}/Contents/MacOS/Mission Control`;
  const row = () => (child.exitCode === null && child.signalCode === null ? `${child.pid} 1 S ${binary}\n` : '');
  return {child, exited, row, argv: [binary, '--mission-migration', plan.nonce]};
}

const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, new Promise<'still running'>((resolve) => setTimeout(() => resolve('still running'), ms))]);

test('a refusal before the launch is recorded still proves no process of the attempt exists before it restores', async (t) => {
  const f = inPlaceFixture(t);
  // The transaction never opened the new build, yet something carries its launch argument.
  const stray = await attemptProcess(t, f.plan);
  const stages: string[] = [];
  const {mac, opens} = scriptedMac({apps: () => '', lsregisterCode: 1, processes: stray.row, argv: new Map([[stray.child.pid!, stray.argv]])});
  const result = await runMigration(f.plan, {...launchPorts(f, mac), checkpoint: (stage: string) => { stages.push(stage); }});
  assert.equal(result.committed, false);
  assert.ok(stages.includes('target-staged'));
  assert.ok(!stages.includes('target-launching'), 'a pre-open refusal recorded the launch as intended');
  assert.equal(opens(), 0);
  assert.equal(await within(stray.exited, 5_000), 'SIGTERM', 'recovery treated the launch as never started without the scan');
  assertRestored(f);
});

test('a refusal before the launch is recorded does not restore while a bundle process\'s arguments cannot be read', async (t) => {
  const f = inPlaceFixture(t);
  const binary = `${f.plan.target}/Contents/MacOS/Mission Control`;
  const {mac} = scriptedMac({apps: () => '', lsregisterCode: 1, processes: () => `${process.pid} 1 S ${binary}\n`, argv: new Map([[process.pid, null]])});
  const result = await runMigration(f.plan, launchPorts(f, mac));
  assert.equal(result.committed, false);
  assert.match(result.error ?? '', /arguments of Mission Control process \d+ could not be read.*No process was signalled/);
  assert.equal(readMigrationJournal(f.stateDirectory)?.stage, 'target-staged');
  assert.equal(inspectBundle(f.plan.target).digest, f.plan.descriptor!.digest, 'recovery replaced the bundle without proof');
  assert.deepEqual(f.events, []);
});

test('startup recovery restores an attempt left at target-launching once no process of that attempt exists', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  const {mac} = scriptedMac({apps: () => ''});
  const journal = await recoverMigration(f.stateDirectory, launchPorts(f, mac));
  assert.equal(journal?.stage, 'restored');
  assertRestored(f);
  assert.deepEqual(f.events, ['launch-source']);
});

test('recovery stops a spawned target that had not recorded itself yet instead of treating it as never launched', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  // A real process, so only its own argv and start identity can authorize the signal.
  const target = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', '--mission-migration', f.plan.nonce], {stdio: 'ignore'});
  await new Promise((resolve) => target.once('spawn', resolve));
  t.after(() => { if (target.exitCode === null && target.signalCode === null) target.kill('SIGKILL'); });
  const exited = new Promise((resolve) => target.once('exit', (_code, signal) => resolve(signal)));
  const binary = `${f.plan.target}/Contents/MacOS/Mission Control`;
  const {mac} = scriptedMac({apps: () => '', processes: () => (target.exitCode === null && target.signalCode === null ? `${target.pid} 1 S ${binary}\n` : ''),
    argv: new Map([[target.pid!, [binary, '--mission-migration', f.plan.nonce]]])});
  const journal = await recoverMigration(f.stateDirectory, launchPorts(f, mac));
  assert.equal(await exited, 'SIGTERM', 'the unrecorded target was not stopped by its identity');
  assert.equal(journal?.stage, 'restored');
  assertRestored(f);
});

test('recovery refuses, and changes nothing, while a bundle process\'s arguments cannot be read', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  const binary = `${f.plan.target}/Contents/MacOS/Mission Control`;
  const {mac} = scriptedMac({apps: () => '', processes: () => `${process.pid} 1 S ${binary}\n`, argv: new Map([[process.pid, null]])});
  await assert.rejects(recoverMigration(f.stateDirectory, launchPorts(f, mac)), /arguments of Mission Control process \d+ could not be read.*No process was signalled/);
  assert.equal(readMigrationJournal(f.stateDirectory)?.stage, 'target-launching');
  assert.equal(inspectBundle(f.plan.target).digest, f.plan.descriptor!.digest, 'recovery replaced the bundle without proof');
  assert.deepEqual(f.events, []);
});

test('the LaunchServices wait reports the open instance, not the time limit of its last probe', async () => {
  const bundle = '/Users/test/Applications/Mission Control.app';
  // A live instance that never quits, and an lsappinfo that takes 140ms, as measured on the reporting Mac.
  const {mac} = scriptedMac({apps: () => registration(bundle, 42), processes: () => `42 1 S ${bundle}/Contents/MacOS/Mission Control\n`, lsappinfoMs: 140});
  await assert.rejects(prepareAppLaunch(bundle, mac), (error: Error) => {
    assert.doesNotMatch(error.message, /time limit/);
    assert.match(error.message, /still (lists an old instance|open)/);
    return true;
  });
});

test('the restored app that is already open counts as relaunched, whoever opened it', async (t) => {
  const f = inPlaceFixture(t);
  // The open app is another live process: recovery runs in the update helper, never inside the
  // app it relaunches, so the registration never carries the helper's own pid.
  const app = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  t.after(() => { app.kill('SIGKILL'); });
  await new Promise((resolve) => app.once('spawn', resolve));
  assert.notEqual(app.pid, process.pid);
  const {mac, calls} = scriptedMac({apps: () => registration(f.plan.source, app.pid!),
    processes: () => `${app.pid} 1 S ${f.plan.source}/Contents/MacOS/Mission Control\n`});
  const ports = migrationRuntimePorts({port: 1, timeout: 2_000, mac, ld: refusingLaunchd, home: f.root});
  await ports.launchSource(f.plan.source, {inPlace: true});
  assert.ok(!calls.some((call) => call.startsWith('open ') || call.startsWith('lsregister ')), calls.join('\n'));
});

test('a relaunch that fails after a verified restore is reported as a restore, not as failed recovery', async (t) => {
  const f = inPlaceFixture(t);
  f.ports.waitForReady = async () => { throw new Error('The personal app did not confirm readiness before the migration timeout.'); };
  f.ports.launchSource = async () => { throw new Error('LaunchServices could not open the migration app.'); };
  const result = await runMigration(f.plan, f.ports);
  assert.equal(result.committed, false);
  assertRestored(f);
  const {result: kind, message} = outcome(f.stateDirectory);
  assert.equal(kind, 'failure');
  assert.match(message, /^The update did not commit\. The personal app did not confirm readiness/);
  assert.match(message, / Mission Control could not reopen it automatically \(LaunchServices could not open the migration app\)\. Open Mission Control to continue\.$/);
  assert.doesNotMatch(message, /Recovery failed|Manual recovery|both installations|system app/);
});

test('in-place recovery advice never sends the operator to a retained system app', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  // The new build was opened by the helper, which then died before it confirmed readiness.
  const journal = readMigrationJournal(f.stateDirectory) as MigrationJournal;
  atomicMigrationJson(join(f.stateDirectory, MIGRATION_JOURNAL), {...journal, owner: {pid: DEAD_PID, identity: 'exited helper'}});
  await assert.rejects(migrationStartupGate({stateDirectory: f.stateDirectory, runningBundle: f.plan.target, nonce: f.plan.nonce,
    port: 1, verifyAssets: () => {}}), (error: Error) => {
    assert.doesNotMatch(error.message, /system app|personal app/);
    assert.match(error.message, /open (it|Mission Control) again/i);
    return true;
  });
  // The recovery port's own refusal for a target that is this very process.
  const identity = processIdentity(process.pid)!;
  const ports = migrationRuntimePorts({port: 1, mac: scriptedMac({apps: () => ''}).mac, ld: refusingLaunchd, home: f.root});
  await assert.rejects(ports.stopTarget({...journal, stage: 'target-staged', targetProcess: {pid: process.pid, identity}}), (error: Error) => {
    assert.doesNotMatch(error.message, /system app/);
    return true;
  });
});

test('an open that finds an interrupted in-place update hands it to recovery and says so instead of quitting silently', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  const journal = readMigrationJournal(f.stateDirectory) as MigrationJournal;
  atomicMigrationJson(join(f.stateDirectory, MIGRATION_JOURNAL), {...journal, owner: {pid: DEAD_PID, identity: 'exited helper'}});
  const handoffs: Array<{recovery?: boolean; parentPid: number}> = [];
  const gate = await migrationStartupGate({stateDirectory: f.stateDirectory, runningBundle: f.plan.target, port: 1,
    spawnRecovery: async (options) => { handoffs.push(options); return join(f.stateDirectory, 'update-runtimes', 'fixture'); }});
  // This launch must leave the bundle so the helper can restore it: it cannot open a window,
  // so it posts the notice, and the helper reopens the restored app.
  assert.deepEqual(gate, {proceed: false, committed: false, fresh: false, notice: MIGRATION_RECOVERY_NOTICE});
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0]?.recovery, true);
  assert.equal(handoffs[0]?.parentPid, process.pid);
  assert.match(MIGRATION_RECOVERY_NOTICE, /restoring the previous version/);
  assert.match(MIGRATION_RECOVERY_NOTICE, /reopen on its own/);
  assert.doesNotMatch(MIGRATION_RECOVERY_NOTICE, /system app|personal app/);
});

test('the launch scan finds an open still delivering this attempt and only this attempt', async () => {
  const bundle = '/Users/test/Applications/Mission Control.app';
  const binary = `${bundle}/Contents/MacOS/Mission Control`;
  const nonce = 'c'.repeat(64);
  const {mac} = scriptedMac({apps: () => '', processes: () => [
    `101 1 S /usr/bin/open`, // this attempt's open, still delivering the launch
    `102 1 S /usr/bin/open`, // another account's open: its arguments are withheld
    `103 1 S ${binary}`, // another attempt's target
    `104 1 S ${binary}`, // an operator's MCP server on the bundled Node
    `105 1 Z ${binary}`, // exited
  ].join('\n') + '\n', argv: new Map<number, string[] | null>([
    [101, ['/usr/bin/open', bundle, '--args', '--mission-migration', nonce]],
    [102, null],
    [103, [binary, '--mission-migration', 'd'.repeat(64)]],
    [104, [binary, `${bundle}/Contents/Resources/app/dist/mcp/server.mjs`, nonce]],
    [105, null],
  ]), uids: new Map([[102, 0]]), identities: new Map([101, 102, 103, 104].map((pid) => [pid, `Mon Dec 21 10:00:${pid - 100} 2026 process ${pid}`]))});
  const scan = await findMigrationLaunches(bundle, nonce, mac);
  assert.deepEqual(scan.launches.map((launch) => [launch.pid, launch.kind]), [[101, 'open']]);
});


test('recovery looks again after an open it saw exits, and stops the target that open delivered', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  const target = await attemptProcess(t, f.plan);
  // The first snapshot catches only the `open`, which delivers the target and exits before its
  // arguments are read; only a later snapshot can see the target it started.
  const openPid = 2147483645;
  let snapshots = 0;
  const {mac} = scriptedMac({apps: () => '', processes: () => (++snapshots === 1 ? `${openPid} 1 S /usr/bin/open\n` : target.row()),
    argv: new Map([[target.child.pid!, target.argv]])});
  const journal = await recoverMigration(f.stateDirectory, launchPorts(f, mac));
  assert.equal(await within(target.exited, 5_000), 'SIGTERM', 'the target the open delivered was left running');
  assert.ok(snapshots >= 2, 'recovery restored on a single snapshot');
  assert.equal(journal?.stage, 'restored');
  assertRestored(f);
});

test('the launch scan never pairs a nonce with a pid that changed owners while it was read', async () => {
  const bundle = '/Users/test/Applications/Mission Control.app';
  const binary = `${bundle}/Contents/MacOS/Mission Control`;
  const nonce = 'c'.repeat(64);
  // The launch exits as its arguments are read, and its pid goes to another process at once.
  let reused = false;
  const {mac} = scriptedMac({apps: () => '', processes: () => `301 1 S ${binary}\n`,
    identity: () => (reused ? `Mon Dec 21 10:00:06 2026 ${binary}` : `Mon Dec 21 10:00:05 2026 ${binary} --mission-migration ${nonce}`),
    argv: () => { if (reused) return [binary]; reused = true; return [binary, '--mission-migration', nonce]; }});
  const scan = await findMigrationLaunches(bundle, nonce, mac);
  assert.deepEqual(scan.launches, [], 'the launch\'s nonce was paired with the new owner\'s identity');
  assert.equal(scan.unsettled, true, 'a changed owner must make recovery look again');
  const again = await findMigrationLaunches(bundle, nonce, mac);
  assert.deepEqual(again, {launches: [], unsettled: false});
});

test('recovery never signals a process whose pid changed owners while its arguments were read', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  // The new owner of a pid that a launch of this attempt held a moment ago.
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  t.after(() => { owner.kill('SIGKILL'); });
  await new Promise((resolve) => owner.once('spawn', resolve));
  const ended = new Promise<NodeJS.Signals | number | null>((resolve) => owner.once('exit', (code, signal) => resolve(signal ?? code)));
  const binary = `${f.plan.target}/Contents/MacOS/Mission Control`;
  let reused = false;
  const {mac} = scriptedMac({apps: () => '', processes: () => `${owner.pid} 1 S ${binary}\n`,
    identity: (pid) => (pid === owner.pid && !reused ? `Mon Dec 21 10:00:05 2026 ${binary} --mission-migration ${f.plan.nonce}` : processIdentity(pid)),
    argv: (pid) => {
      if (pid !== owner.pid) return undefined;
      if (reused) return [binary];
      reused = true;
      return [binary, '--mission-migration', f.plan.nonce];
    }});
  const journal = await recoverMigration(f.stateDirectory, launchPorts(f, mac));
  assert.equal(journal?.stage, 'restored');
  // Recovery waits only until a stopped process is a zombie, so give its exit a moment to arrive.
  assert.equal(await within(ended, 1_000), 'still running', 'the new owner of the pid was signalled');
});

test('an inspection failure near the deadline is reported as itself, not as the instance an earlier probe saw', async () => {
  const bundle = '/Users/test/Applications/Mission Control.app';
  // A live instance holds the wait; then, inside the last poll interval, lsappinfo fails outright.
  const {mac} = scriptedMac({apps: () => registration(bundle, 42), processes: () => `42 1 S ${bundle}/Contents/MacOS/Mission Control\n`,
    lsappinfoMs: 140, lsappinfoCode: (now) => (now > 25_000 - 250 ? 1 : 0)});
  await assert.rejects(prepareAppLaunch(bundle, mac), {message: 'Could not inspect macOS launch state. Check launchctl and lsappinfo before retrying.'});
});

test('an interrupted launch-record write leaves no partial record, and recovery retried afterwards finishes', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  const {mac} = scriptedMac({apps: () => ''});
  const record = join(f.stateDirectory, MIGRATION_LAUNCH);
  // Recovery is killed while it writes its claim: the file it was writing holds nothing yet.
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
    if (!String(args[0]).includes(MIGRATION_LAUNCH)) return write(...args);
    write(args[0], '', args[2]);
    throw new Error('recovery was killed mid-write');
  });
  syncBuiltinESMExports();
  try { await assert.rejects(recoverMigration(f.stateDirectory, launchPorts(f, mac)), /killed mid-write/); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.ok(!existsSync(record) || JSON.parse(readFileSync(record, 'utf8')), 'an interrupted write published a partial launch record');
  // A writer killed outright never reaches its cleanup and leaves its private sibling behind.
  writeFileSync(`${record}.${'e'.repeat(32)}.tmp`, '', {mode: 0o600});
  const journal = await recoverMigration(f.stateDirectory, launchPorts(f, mac));
  assert.equal(journal?.stage, 'restored');
  assertRestored(f);
  assert.deepEqual(fs.readdirSync(f.stateDirectory).filter((name) => name.startsWith(MIGRATION_LAUNCH)), [], 'the restore left launch-record material behind');
});

test('a partial launch record left by an older non-atomic writer does not stop recovery or its scan', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  // The shipped builds create the record before writing it; one killed in between leaves this.
  writeFileSync(join(f.stateDirectory, MIGRATION_LAUNCH), '{"nonce":"', {mode: 0o600});
  const target = await attemptProcess(t, f.plan);
  const {mac} = scriptedMac({apps: () => '', processes: target.row, argv: new Map([[target.child.pid!, target.argv]])});
  const journal = await recoverMigration(f.stateDirectory, launchPorts(f, mac));
  assert.equal(await within(target.exited, 5_000), 'SIGTERM', 'the target that was writing the record was left running');
  assert.equal(journal?.stage, 'restored');
  assertRestored(f);
});

test('a launch that resumes after the rollback archived its journal cannot register or proceed', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  const journal = readMigrationJournal(f.stateDirectory) as MigrationJournal;
  atomicMigrationJson(join(f.stateDirectory, MIGRATION_JOURNAL), {...journal, owner: {pid: DEAD_PID, identity: 'exited helper'}});
  // The new build starts with this attempt's nonce, passes the journal check, and is descheduled
  // just before it records itself.
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => { resume = resolve; });
  let reached!: () => void;
  const atRecord = new Promise<void>((resolve) => { reached = resolve; });
  const gate = migrationStartupGate({stateDirectory: f.stateDirectory, runningBundle: f.plan.target, nonce: f.plan.nonce, port: 1,
    timeout: 2_000, verifyAssets: () => {}, beforeLaunchRecord: async () => { reached(); await paused; }}).then(() => null, (error: Error) => error);
  await within(atRecord, 5_000);
  // Meanwhile recovery restores the previous build, archives the journal and removes its claim.
  const {mac} = scriptedMac({apps: () => ''});
  assert.equal((await recoverMigration(f.stateDirectory, launchPorts(f, mac)))?.stage, 'restored');
  assert.equal(existsSync(join(f.stateDirectory, MIGRATION_LAUNCH)), false);
  resume();
  const error = await gate;
  assert.match(String(error?.message), /rolled back/);
  assert.equal(existsSync(join(f.stateDirectory, MIGRATION_LAUNCH)), false, 'the late launch registered itself');
  assert.equal(existsSync(join(f.stateDirectory, MIGRATION_ACK)), false, 'the late launch acknowledged readiness');
  // The same holds for a record written straight from the plan that startup had cached.
  assert.throws(() => recordMigrationLaunch(f.plan), /rolled back/);
  assert.equal(existsSync(join(f.stateDirectory, MIGRATION_LAUNCH)), false);
  assertRestored(f);

  // A late startup can also die between publishing its record and checking the journal, after the
  // next update cleared the path. Its record must not keep that next attempt from launching.
  const next = prepareInPlaceInstall({descriptor: f.plan.descriptor!, stateDirectory: f.stateDirectory});
  const record = join(f.stateDirectory, MIGRATION_LAUNCH);
  const {mac: nextMac, opens} = scriptedMac({apps: () => '', open: () => recordMigrationLaunch(next)});
  const result = await runMigration(next, {...launchPorts(f, nextMac), checkpoint: (stage: string) => {
    if (stage === 'target-staged' && !existsSync(record)) writeFileSync(record, JSON.stringify(obsoleteRecord(f.plan)), {mode: 0o600});
  }});
  assert.equal(result.committed, true, result.error);
  assert.equal(opens(), 1);
  assert.equal(readMigrationJson(record).nonce, next.nonce, 'the next attempt did not record its own launch');
});

/** A complete launch record an earlier attempt's startup published and then never withdrew. */
function obsoleteRecord(plan: MigrationPlan) {
  return {nonce: 'f'.repeat(64), pid: DEAD_PID, identity: 'Mon Dec 21 09:00:00 2026 an exited launch', bundle: plan.target,
    commit: plan.targetIdentity.commit, stateDirectory: plan.stateDirectory};
}

test('a launch record an earlier attempt left behind does not stop the next attempt from rolling back', async (t) => {
  const f = inPlaceFixture(t);
  const record = join(f.stateDirectory, MIGRATION_LAUNCH);
  const {mac} = scriptedMac({apps: () => '', lsregisterCode: 1});
  const result = await runMigration(f.plan, {...launchPorts(f, mac), checkpoint: (stage: string) => {
    if (stage === 'target-staged') writeFileSync(record, JSON.stringify(obsoleteRecord(f.plan)), {mode: 0o600});
  }});
  assert.equal(result.committed, false);
  assert.doesNotMatch(result.error ?? '', /Recovery failed|does not match this attempt/);
  assertRestored(f);
});

const OPEN_401 = new Map([[401, 'Mon Dec 21 10:00:41 2026 /usr/bin/open']]);

test('an open whose arguments cannot be read stays in the decision unless it belongs to another account', async () => {
  const bundle = '/Users/test/Applications/Mission Control.app';
  const nonce = 'c'.repeat(64);
  const look = (uids: Map<number, number>) => findMigrationLaunches(bundle, nonce,
    scriptedMac({apps: () => '', processes: () => '401 1 S /usr/bin/open\n', argv: new Map([[401, null]]), uids, identities: OPEN_401}).mac);
  assert.deepEqual(await look(new Map([[401, 501]])), {launches: [], unsettled: true}, 'this account\'s open was skipped unread');
  assert.deepEqual(await look(new Map()), {launches: [], unsettled: true}, 'an open of unknown ownership was skipped unread');
  assert.deepEqual(await look(new Map([[401, 0]])), {launches: [], unsettled: false});
});

test('recovery does not restore while an open of this account whose arguments cannot be read keeps running', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  const {mac} = scriptedMac({apps: () => '', processes: () => '401 1 S /usr/bin/open\n', argv: new Map([[401, null]]), uids: new Map([[401, 501]]), identities: OPEN_401});
  await assert.rejects(recoverMigration(f.stateDirectory, launchPorts(f, mac, {timeout: 2_000})), /could not confirm that this update's launch of the new build ended/);
  assert.equal(readMigrationJournal(f.stateDirectory)?.stage, 'target-launching');
  assert.equal(inspectBundle(f.plan.target).digest, f.plan.descriptor!.digest, 'recovery replaced the bundle without proof');
  assert.deepEqual(f.events, []);
});


test('a restored app that registers while the relaunch checks run counts as reopened, without a second open', async (t) => {
  const f = inPlaceFixture(t);
  const app = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  t.after(() => { app.kill('SIGKILL'); });
  await new Promise((resolve) => app.once('spawn', resolve));
  // Nothing is open at the first look; the person opens the restored app while the checks wait.
  let probes = 0;
  const {mac, calls} = scriptedMac({apps: () => (++probes === 1 ? '' : registration(f.plan.source, app.pid!)),
    processes: () => `${app.pid} 1 S ${f.plan.source}/Contents/MacOS/Mission Control\n`});
  const ports = migrationRuntimePorts({port: 1, timeout: 2_000, mac, ld: refusingLaunchd, home: f.root});
  await ports.launchSource(f.plan.source, {inPlace: true});
  assert.ok(probes >= 2, 'the app was open before the checks ran');
  assert.ok(!calls.some((call) => call.startsWith('open ')), calls.join('\n'));
});

test('a registration whose process is another executable inside the bundle does not count as the reopened app', async (t) => {
  const f = inPlaceFixture(t);
  const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  t.after(() => { helper.kill('SIGKILL'); });
  await new Promise((resolve) => helper.once('spawn', resolve));
  const {mac, calls} = scriptedMac({apps: () => registration(f.plan.source, helper.pid!),
    processes: () => `${helper.pid} 1 S ${f.plan.source}/Contents/Frameworks/Mission Control Helper.app/Contents/MacOS/Mission Control Helper\n`});
  const ports = migrationRuntimePorts({port: 1, timeout: 2_000, mac, ld: refusingLaunchd, home: f.root});
  await assert.rejects(ports.launchSource(f.plan.source, {inPlace: true}), /still running/);
  assert.ok(!calls.some((call) => call.startsWith('open ')), 'a helper registration was taken for the reopened app');
});

/**
 * An `open` of this attempt that the first snapshot catches, and the pid it hands on once that
 * snapshot is read. `sameSecond` gives the replacement the open's own start second, which is all
 * the resolution `ps` prints, so the start time alone cannot tell the two apart.
 */
function handedOnOpen(plan: MigrationPlan, {sameSecond = false} = {}) {
  const pid = 2147483644;
  let replaced = false;
  return {pid, row: `${pid} 1 S /usr/bin/open\n`, replace: () => { replaced = true; },
    identity: () => (replaced ? `Mon Dec 21 10:00:0${sameSecond ? 1 : 2} 2026 /bin/sleep 60` : `Mon Dec 21 10:00:01 2026 /usr/bin/open ${plan.target} --args --mission-migration ${plan.nonce}`)};
}

for (const sameSecond of [false, true]) test(`recovery looks again when an open it saw gave its pid to another process${sameSecond ? ' started in the same second' : ''} before the pid was read`, async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  const target = await attemptProcess(t, f.plan);
  const open = handedOnOpen(f.plan, {sameSecond});
  let snapshots = 0;
  // The open delivers the target and exits right after the first snapshot, and its pid goes to a
  // process whose arguments are readable and carry no nonce.
  const {mac} = scriptedMac({apps: () => '', processes: () => (++snapshots === 1 ? open.row : target.row()),
    afterSnapshot: () => { if (snapshots === 1) open.replace(); },
    identity: (pid) => (pid === open.pid ? open.identity() : processIdentity(pid)),
    argv: (pid) => (pid === open.pid ? ['/bin/sleep', '60'] : pid === target.child.pid ? target.argv : undefined)});
  const journal = await recoverMigration(f.stateDirectory, launchPorts(f, mac));
  assert.equal(await within(target.exited, 5_000), 'SIGTERM', 'a snapshot older than the target was taken as clean');
  assert.ok(snapshots >= 2);
  assert.equal(journal?.stage, 'restored');
  assertRestored(f);
});

test('recovery looks again when an unreadable open gave its pid to another account before its owner was read', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  const target = await attemptProcess(t, f.plan);
  const open = handedOnOpen(f.plan);
  let snapshots = 0;
  // The open is still there for both identity reads, its arguments are withheld, and by the time
  // its owner is read its pid belongs to another account's process.
  const {mac} = scriptedMac({apps: () => '', processes: () => (++snapshots === 1 ? open.row : target.row()),
    identity: (pid) => (pid === open.pid ? open.identity() : processIdentity(pid)),
    argv: (pid) => (pid === open.pid ? null : pid === target.child.pid ? target.argv : undefined),
    uidLookup: (pid) => (pid === open.pid ? '0 Mon Dec 21 10:00:02 2026 /usr/libexec/another-account' : null)});
  const journal = await recoverMigration(f.stateDirectory, launchPorts(f, mac));
  assert.equal(await within(target.exited, 5_000), 'SIGTERM', 'another account\'s process vouched for this attempt\'s open');
  assert.ok(snapshots >= 2);
  assert.equal(journal?.stage, 'restored');
  assertRestored(f);
});


test('a restored app the launch-conflict sweep saw before it registered counts as reopened once it has', async (t) => {
  const f = inPlaceFixture(t);
  const app = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  t.after(() => { app.kill('SIGKILL'); });
  await new Promise((resolve) => app.once('spawn', resolve));
  const binary = `${f.plan.source}/Contents/MacOS/Mission Control`;
  // The person opens the restored app just after the LaunchServices wait clears: the sweep sees
  // its main process before LaunchServices lists it, and refuses; by then it has registered.
  let probes = 0;
  const {mac, calls} = scriptedMac({apps: () => (++probes <= 3 ? '' : registration(f.plan.source, app.pid!)),
    processes: () => `${app.pid} 1 S ${binary}\n`, argv: new Map([[app.pid!, [binary]]])});
  const ports = migrationRuntimePorts({port: 1, timeout: 2_000, mac, ld: refusingLaunchd, home: f.root});
  await ports.launchSource(f.plan.source, {inPlace: true});
  assert.ok(probes >= 4, 'the app was registered before the sweep ran');
  assert.ok(!calls.some((call) => call.startsWith('open ')), calls.join('\n'));
});

test('the launch-conflict sweep still refuses the reopen when no restored app ever registers', async (t) => {
  const f = inPlaceFixture(t);
  const stray = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  t.after(() => { stray.kill('SIGKILL'); });
  await new Promise((resolve) => stray.once('spawn', resolve));
  const binary = `${f.plan.source}/Contents/MacOS/Mission Control`;
  const {mac, calls} = scriptedMac({apps: () => '', processes: () => `${stray.pid} 1 S ${binary}\n`, argv: new Map([[stray.pid!, [binary]]])});
  const ports = migrationRuntimePorts({port: 1, timeout: 2_000, mac, ld: refusingLaunchd, home: f.root});
  await assert.rejects(ports.launchSource(f.plan.source, {inPlace: true}), new RegExp(`Mission Control process ${stray.pid} is not registered as a Foreground app`));
  assert.ok(!calls.some((call) => call.startsWith('open ')));
});


test('a restored app that registers while launch preparation fails counts as reopened', async (t) => {
  const f = inPlaceFixture(t);
  const app = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  t.after(() => { app.kill('SIGKILL'); });
  await new Promise((resolve) => app.once('spawn', resolve));
  // Nothing is open at the first look; the app registers while `lsregister` fails.
  let probes = 0;
  const {mac, calls} = scriptedMac({apps: () => (++probes === 1 ? '' : registration(f.plan.source, app.pid!)), lsregisterCode: 1,
    processes: () => `${app.pid} 1 S ${f.plan.source}/Contents/MacOS/Mission Control\n`});
  const ports = migrationRuntimePorts({port: 1, timeout: 2_000, mac, ld: refusingLaunchd, home: f.root});
  await ports.launchSource(f.plan.source, {inPlace: true});
  assert.ok(probes >= 2);
  assert.ok(!calls.some((call) => call.startsWith('open ')), calls.join('\n'));
});

test('a failed launch preparation still fails the reopen when no restored app registers', async (t) => {
  const f = inPlaceFixture(t);
  const {mac, calls} = scriptedMac({apps: () => '', lsregisterCode: 1});
  const ports = migrationRuntimePorts({port: 1, timeout: 2_000, mac, ld: refusingLaunchd, home: f.root});
  await assert.rejects(ports.launchSource(f.plan.source, {inPlace: true}), {message: 'Could not inspect macOS launch state. Check launchctl and lsappinfo before retrying.'});
  assert.ok(!calls.some((call) => call.startsWith('open ')));
});

test('a probe that ran out of a full budget is reported as the time limit it hit, not as the instance an earlier probe saw', async () => {
  const bundle = '/Users/test/Applications/Mission Control.app';
  // The first look finds a running instance; the next lsappinfo hangs for the rest of the deadline,
  // so nothing says whether that instance is still running.
  let probes = 0;
  const {mac} = scriptedMac({apps: () => registration(bundle, 42), processes: () => `42 1 S ${bundle}/Contents/MacOS/Mission Control\n`,
    lsappinfoMs: () => (++probes === 1 ? 0 : Number.POSITIVE_INFINITY)});
  await assert.rejects(prepareAppLaunch(bundle, mac), {message: 'Could not inspect macOS launch state within the time limit (lsappinfo).'});
});

test('a late startup of an earlier attempt never removes the current attempt\'s launch record', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  // Recovery of the current attempt has claimed the record.
  const record = join(f.stateDirectory, MIGRATION_LAUNCH);
  const claim = JSON.stringify({nonce: f.plan.nonce, abandoned: true, pid: process.pid});
  writeFileSync(record, claim, {mode: 0o600});
  // To the earlier attempt's startup that record names another attempt, so it reads as obsolete.
  const earlier = {...f.plan, nonce: 'e'.repeat(64)};
  assert.throws(() => recordMigrationLaunch(earlier), /rolled back/);
  assert.equal(readFileSync(record, 'utf8'), claim, 'an earlier attempt removed this attempt\'s claim');
});

test('clearing an obsolete record never removes a record another writer of this attempt just published', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  const record = join(f.stateDirectory, MIGRATION_LAUNCH);
  writeFileSync(record, JSON.stringify(obsoleteRecord(f.plan)), {mode: 0o600});
  const claim = JSON.stringify({nonce: f.plan.nonce, abandoned: true, pid: process.pid});
  // The moment this launch has read the obsolete record, recovery clears it and publishes its claim.
  const read = fs.readFileSync;
  let raced = false;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    const result = read(...args);
    if (!raced && String(args[0]) === record) {
      raced = true;
      fs.rmSync(record);
      writeFileSync(record, claim, {mode: 0o600});
    }
    return result;
  });
  syncBuiltinESMExports();
  try { assert.throws(() => recordMigrationLaunch(f.plan), /rolled back/); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.ok(raced, 'the launch never read the obsolete record');
  assert.equal(readFileSync(record, 'utf8'), claim, 'the claim recovery published was removed as obsolete');
});

test('a launch whose conflicting record vanishes before it is read still publishes its own identity', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  const record = join(f.stateDirectory, MIGRATION_LAUNCH);
  writeFileSync(record, JSON.stringify(obsoleteRecord(f.plan)), {mode: 0o600});
  // The earlier startup that left this record withdraws it just after this launch's exclusive
  // publish failed against it, and before this launch reads what held the path.
  const lstat = fs.lstatSync;
  let withdrawn = false;
  t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof fs.lstatSync>) => {
    if (!withdrawn && String(args[0]) === record) {
      withdrawn = true;
      fs.rmSync(record);
    }
    return lstat(...args);
  });
  syncBuiltinESMExports();
  try { recordMigrationLaunch(f.plan); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.ok(withdrawn, 'the launch never read the record that held the path');
  const published = readMigrationJson(record);
  assert.equal(published.nonce, f.plan.nonce, 'the launch went on without publishing its identity');
  assert.equal(published.pid, process.pid);
  assert.equal(published.identity, processIdentity(process.pid));
});


for (const reader of ['the launch publishing its record', 'recovery\'s first look']) test(`a record that vanishes between its stat and its read is absent to ${reader}`, async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  const record = join(f.stateDirectory, MIGRATION_LAUNCH);
  writeFileSync(record, JSON.stringify(obsoleteRecord(f.plan)), {mode: 0o600});
  // The earlier startup that left the record withdraws it after the reader saw it on disk and
  // before the reader opened it.
  const read = fs.readFileSync;
  let withdrawn = false;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    if (!withdrawn && String(args[0]) === record) {
      withdrawn = true;
      fs.rmSync(record);
    }
    return read(...args);
  });
  syncBuiltinESMExports();
  try {
    if (reader.startsWith('the launch')) {
      recordMigrationLaunch(f.plan);
    } else {
      const {mac} = scriptedMac({apps: () => ''});
      assert.equal((await recoverMigration(f.stateDirectory, launchPorts(f, mac)))?.stage, 'restored');
    }
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.ok(withdrawn, 'the record was never read');
  if (reader.startsWith('the launch')) {
    const published = readMigrationJson(record);
    assert.equal(published.nonce, f.plan.nonce, 'the launch went on without publishing its identity');
    assert.equal(published.identity, processIdentity(process.pid));
  } else {
    assertRestored(f);
  }
});

test('a ps the deadline starved inside a probe that began with time to spare does not hide the running instance', async () => {
  const bundle = '/Users/test/Applications/Mission Control.app';
  // One probe starts with 1.3s left, lsappinfo uses all but 10ms of it, and the process snapshot
  // that follows is killed for that sliver.
  const {mac} = scriptedMac({apps: () => registration(bundle, 42), processes: () => `42 1 S ${bundle}/Contents/MacOS/Mission Control\n`,
    lsappinfoMs: (timeout) => (timeout !== undefined && timeout >= 1_000 && timeout < 1_500 ? timeout - 10 : 0), psMs: 50});
  await assert.rejects(prepareAppLaunch(bundle, mac), /still running \(pid 42\)/);
});

test('a restored app that registers while the first relaunch lookup fails counts as reopened', async (t) => {
  const f = inPlaceFixture(t);
  const app = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  t.after(() => { app.kill('SIGKILL'); });
  await new Promise((resolve) => app.once('spawn', resolve));
  let lookups = 0;
  const {mac, calls} = scriptedMac({apps: () => registration(f.plan.source, app.pid!), lsappinfoCode: () => (++lookups === 1 ? 1 : 0),
    processes: () => `${app.pid} 1 S ${f.plan.source}/Contents/MacOS/Mission Control\n`});
  const ports = migrationRuntimePorts({port: 1, timeout: 2_000, mac, ld: refusingLaunchd, home: f.root});
  await ports.launchSource(f.plan.source, {inPlace: true});
  assert.ok(lookups >= 2);
  assert.ok(!calls.some((call) => call.startsWith('open ')), calls.join('\n'));
});

test('a restored app that registers while open fails counts as reopened, and an open that fails alone still fails', async (t) => {
  const f = inPlaceFixture(t);
  const app = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  t.after(() => { app.kill('SIGKILL'); });
  await new Promise((resolve) => app.once('spawn', resolve));
  // The person opens the app as the helper's own `open` reports a failure.
  let opened = false;
  const {mac} = scriptedMac({apps: () => (opened ? registration(f.plan.source, app.pid!) : ''), open: () => { opened = true; }, openCode: () => 1,
    processes: () => (opened ? `${app.pid} 1 S ${f.plan.source}/Contents/MacOS/Mission Control\n` : '')});
  await migrationRuntimePorts({port: 1, timeout: 2_000, mac, ld: refusingLaunchd, home: f.root}).launchSource(f.plan.source, {inPlace: true});
  assert.ok(opened);
  const alone = scriptedMac({apps: () => '', openCode: () => 1});
  await assert.rejects(migrationRuntimePorts({port: 1, timeout: 2_000, mac: alone.mac, ld: refusingLaunchd, home: f.root}).launchSource(f.plan.source, {inPlace: true}),
    {message: 'LaunchServices could not open the migration app.'});
});


test('recovery that cannot confirm its claim on the launch record leaves the new build in place', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  const record = join(f.stateDirectory, MIGRATION_LAUNCH);
  // Every publish of the claim meets a holder that has gone again by the time it is read, so the
  // claim that would refuse a late startup is never confirmed.
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (...args: Parameters<typeof fs.linkSync>) => {
    if (String(args[1]) === record) throw Object.assign(new Error('EEXIST: file already exists'), {code: 'EEXIST'});
    return link(...args);
  });
  syncBuiltinESMExports();
  const {mac} = scriptedMac({apps: () => ''});
  try { await assert.rejects(recoverMigration(f.stateDirectory, launchPorts(f, mac)), /could not claim this update's launch record/); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(readMigrationJournal(f.stateDirectory)?.stage, 'target-launching');
  assert.equal(inspectBundle(f.plan.target).digest, f.plan.descriptor!.digest, 'recovery restored without a confirmed claim');
  assert.deepEqual(f.events, []);
});

test('a startup whose attempt is retired before it publishes never removes the next attempt\'s record', async (t) => {
  const f = inPlaceFixture(t);
  await interruptedAtLaunch(f);
  const record = join(f.stateDirectory, MIGRATION_LAUNCH);
  const journalPath = join(f.stateDirectory, MIGRATION_JOURNAL);
  const journal = readMigrationJson(journalPath);
  const nextNonce = 'b'.repeat(64);
  const nextRecord = JSON.stringify({nonce: nextNonce, pid: DEAD_PID, identity: 'Mon Dec 21 10:30:00 2026 the next launch', bundle: f.plan.target,
    commit: f.plan.targetIdentity.commit, stateDirectory: f.plan.stateDirectory});
  // This attempt's startup passes its journal check. Before it publishes, a rollback retires this
  // attempt, the next update begins, and the next target records itself.
  const link = fs.linkSync;
  let advanced = false;
  t.mock.method(fs, 'linkSync', (...args: Parameters<typeof fs.linkSync>) => {
    if (!advanced && String(args[1]) === record) {
      advanced = true;
      atomicMigrationJson(journalPath, {...journal, plan: {...journal.plan, nonce: nextNonce}});
      writeFileSync(record, nextRecord, {mode: 0o600});
    }
    return link(...args);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => recordMigrationLaunch(f.plan), /rolled back/); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.ok(advanced, 'the startup never published');
  assert.equal(existsSync(record) ? readFileSync(record, 'utf8') : null, nextRecord, 'this startup removed the next attempt\'s record');
});

// The app-name (rename) migration is outside this in-place fix: it keeps its original behavior.

test('an app-name migration keeps its original launch handling: checks after the launch is recorded, refusal without a record', async (t) => {
  const f = inPlaceFixture(t, {rename: true});
  assert.equal(f.plan.kind, 'rename');
  const stages: string[] = [];
  const {mac} = scriptedMac({apps: () => '', lsregisterCode: 1});
  const result = await runMigration(f.plan, {...launchPorts(f, mac), checkpoint: (stage: string) => { stages.push(stage); }});
  assert.equal(result.committed, false);
  assert.ok(stages.includes('target-launching'), 'the rename ran its pre-open checks before recording the launch');
  assert.match(result.error ?? '', /Recovery failed: The personal app launch has no recorded process identity yet\. Close the personal app, then reopen the retained system app to recover\./);
});

test('an app-name migration whose relaunch fails after its restore still reports the failed recovery', async (t) => {
  const f = inPlaceFixture(t, {rename: true});
  f.ports.waitForReady = async () => { throw new Error('renamed app never confirmed readiness'); };
  f.ports.launchSource = async () => { throw new Error('LaunchServices could not open the migration app.'); };
  const result = await runMigration(f.plan, f.ports);
  assert.equal(result.committed, false);
  assert.match(result.error ?? '', /Recovery failed: LaunchServices could not open the migration app\./);
  assert.match(outcome(f.stateDirectory).message, /Manual recovery is required; inspect both installations before retrying\./);
});

test('an app-name migration handed to recovery at startup gets no in-place restoring notice', async (t) => {
  const f = inPlaceFixture(t, {rename: true});
  await interruptedAtLaunch(f);
  const journal = readMigrationJournal(f.stateDirectory) as MigrationJournal;
  atomicMigrationJson(join(f.stateDirectory, MIGRATION_JOURNAL), {...journal, owner: {pid: DEAD_PID, identity: 'exited helper'}});
  const handoffs: unknown[] = [];
  const gate = await migrationStartupGate({stateDirectory: f.stateDirectory, runningBundle: f.plan.target, port: 1,
    spawnRecovery: async (options) => { handoffs.push(options); return join(f.stateDirectory, 'update-runtimes', 'fixture'); }});
  assert.deepEqual(gate, {proceed: false, committed: false, fresh: false});
  assert.equal(handoffs.length, 1, 'the rename was not handed to recovery as before');
});

test('an app-name migration steps past the LaunchServices row of an app whose process exited, like every launch', async (t) => {
  const f = inPlaceFixture(t, {rename: true});
  // The quit app's Foreground row outlives its pid for as long as anything the app started runs.
  const {mac, opens} = scriptedMac({apps: () => registration(f.plan.target, DEAD_PID)});
  const result = await runMigration(f.plan, launchPorts(f, mac, {timeout: 100}));
  assert.equal(opens(), 1, 'the rename stalled on the stale row instead of opening its target');
  assert.doesNotMatch(result.error ?? '', /LaunchServices still lists an old instance/);
});

test('an app-name migration still waits out a registered instance that is running, like every launch', async (t) => {
  const f = inPlaceFixture(t, {rename: true});
  const bundle = f.plan.target;
  const {mac, opens} = scriptedMac({apps: () => registration(bundle, 42), processes: () => `42 1 S ${bundle}/Contents/MacOS/Mission Control\n`});
  const result = await runMigration(f.plan, launchPorts(f, mac));
  assert.equal(result.committed, false);
  assert.equal(opens(), 0, 'the rename opened its target while an instance still ran');
  assert.match(result.error ?? '', /^LaunchServices still lists an old instance that is still running \(pid 42\)/);
});

test('an app-name migration clears only its launch record, as before; the in-place update also clears what a killed writer left beside it', async (t) => {
  const sweep = async (f: ReturnType<typeof inPlaceFixture>) => {
    const sibling = join(f.stateDirectory, `${MIGRATION_LAUNCH}.${'e'.repeat(32)}.tmp`);
    writeFileSync(sibling, '', {mode: 0o600});
    const result = await runMigration(f.plan, f.ports);
    assert.equal(result.committed, true, result.error);
    const afterStart = existsSync(sibling);
    writeFileSync(sibling, '', {mode: 0o600});
    // The installer's cleanup of the journal once the transaction has finished.
    const journal = readMigrationJournal(f.stateDirectory) as MigrationJournal;
    atomicMigrationJson(join(f.stateDirectory, MIGRATION_JOURNAL), {...journal, stage: 'complete'});
    claimInstallReceiptWriter(f.stateDirectory)();
    assert.equal(existsSync(join(f.stateDirectory, MIGRATION_JOURNAL)), false, 'the finished journal was not cleared');
    return {afterStart, afterInstaller: existsSync(sibling)};
  };
  assert.deepEqual(await sweep(inPlaceFixture(t, {rename: true})), {afterStart: true, afterInstaller: true}, 'the rename cleared more than its launch record');
  assert.deepEqual(await sweep(inPlaceFixture(t)), {afterStart: false, afterInstaller: false}, 'the in-place update left a killed writer\'s file behind');
});

test('an app-name migration whose launch record cannot be parsed fails recovery on that parse error, as before', async (t) => {
  const f = inPlaceFixture(t, {rename: true});
  await interruptedAtLaunch(f);
  const record = join(f.stateDirectory, MIGRATION_LAUNCH);
  writeFileSync(record, '{"nonce":"', {mode: 0o600});
  let parse: unknown;
  try { readMigrationJson(record); } catch (error) { parse = error; }
  assert.ok(parse instanceof SyntaxError);
  const {mac} = scriptedMac({apps: () => ''});
  // Recovery reports the parse failure itself, not a launch identity that does not match.
  await assert.rejects(recoverMigration(f.stateDirectory, launchPorts(f, mac)),
    (error: Error) => error.message.startsWith(`Recovery failed: ${parse.message}`) || assert.fail(error.message));
  assert.ok(existsSync(join(f.stateDirectory, MIGRATION_JOURNAL)), 'the rename was restored past a launch record it could not read');
});

test('a deadline-starved last probe reports what still held for an app-name migration too', async (t) => {
  const f = inPlaceFixture(t, {rename: true});
  const bundle = f.plan.target;
  // A live instance holds the wait, and the last probe is handed less than lsappinfo's 140ms.
  const {mac} = scriptedMac({apps: () => registration(bundle, 42), processes: () => `42 1 S ${bundle}/Contents/MacOS/Mission Control\n`, lsappinfoMs: 140});
  const result = await runMigration(f.plan, launchPorts(f, mac));
  assert.equal(result.committed, false);
  assert.match(result.error ?? '', /^LaunchServices still lists an old instance that is still running \(pid 42\)/);
});
