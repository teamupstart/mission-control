// The opt-in background service and the install transaction.
//
// The service's two launchd jobs run the app's own runtime from inside the bundle, and launchd keeps them alive, so
// neither the wait for the bundle to empty nor the wait for the daemon port can succeed while they run. These tests
// pin the transaction's handling of them against the REAL journal, receipt and bundle swap: only launchd, the
// process table and the daemon's health answer are scripted.
import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareStagedInstall } from '../scripts/install-staged-app.mjs';
import {
  SERVICE_STOP_ADVICE, atomicMigrationJson, prepareInPlaceInstall, readMigrationJournal, recoverMigration, runMigration,
  MIGRATION_JOURNAL, type MigrationPorts,
} from '../scripts/install-migration.mjs';
import { daemonPortBlocked, serviceDaemonOwnsPort } from '../scripts/migration-runtime.mjs';
import { DAEMON_LABEL, FOREMAN_LABEL, launchd, plistExecutable, plistPathFor, realLaunchctl, renderPlist, resumeService, serviceJobs, stopServiceJobs, suspendService } from '../scripts/launchd-service.mjs';
import { realApplyOperations } from '../scripts/apply-update.mjs';
import { updateProgressRequestPath, waitForAppExit, waitForBundleExit, type MacAppOps } from '../scripts/mac-app-lifecycle.mjs';
import { loadMissingServiceJobs } from '../src/main/background-service.ts';
import { tempDir } from './temp-root.mjs';

function fixture(t: test.TestContext) {
  const root = realpathSync(tempDir('service-transaction-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const stateDirectory = join(root, 'state'); mkdirSync(stateDirectory);
  const apps = join(root, 'apps'); mkdirSync(apps);
  const app = join(apps, 'Mission Control.app');
  const candidate = join(root, 'candidate.app');
  for (const [path, commit] of [[app, 'a'.repeat(40)], [candidate, 'b'.repeat(40)]] as const) {
    mkdirSync(join(path, 'Contents/Resources/app'), {recursive: true});
    mkdirSync(join(path, 'Contents/MacOS'), {recursive: true});
    writeFileSync(join(path, 'Contents/MacOS/Mission Control'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(path, 'Contents/MacOS/Mission Control'), 0o755);
    writeFileSync(join(path, 'Contents/Info.plist'), '<key>CFBundleShortVersionString</key><string>1.26.0</string>');
    writeFileSync(join(path, 'Contents/Resources/app/package.json'), JSON.stringify({missionCommit: commit,
      missionInstallMigration: {protocol: 1, automatic: true}, missionInstallTransaction: {protocol: 1, appNaming: 1, receiptSchemas: [1, 2]}}));
  }
  const oldReceipt = {schema: 1, repo: 'teamupstart/mission-control', releaseTag: 'v1.26.0', installedVersion: '1.26.0',
    installedCommit: 'a'.repeat(40), sourceClone: '/source-that-must-not-be-executed', appPath: app, installedAt: '2026-10-14T00:00:00.000Z'};
  writeFileSync(join(stateDirectory, 'install-receipt.json'), `${JSON.stringify(oldReceipt, null, 2)}\n`);
  const descriptor = prepareStagedInstall({bundle: candidate, receipt: {...oldReceipt, installedCommit: 'b'.repeat(40)}});
  const plan = prepareInPlaceInstall({descriptor, stateDirectory});
  return {root, stateDirectory, app, plan};
}

/** Ports that record what the transaction asks of the service, in order, beside everything else it does. */
function recordingPorts(f: ReturnType<typeof fixture>, {jobs = [FOREMAN_LABEL, DAEMON_LABEL], failStop = false, failReady = false} = {}) {
  const events: string[] = [];
  const journalAt = (label: string) => {
    const path = join(f.stateDirectory, MIGRATION_JOURNAL);
    events.push(`${label}${existsSync(path) ? `[${JSON.stringify(readMigrationJournal(f.stateDirectory)?.service ?? null)}]` : ''}`);
  };
  const ports = {
    waitForParent: async () => { events.push('parent-gone'); },
    suspendService: async () => { events.push('service-stop'); return {jobs, failures: failStop ? [{label: DAEMON_LABEL, message: 'still loaded'}] : []}; },
    stopService: async (labels: readonly string[]) => { events.push(`service-stop-recorded:${labels.join(',')}`); return {ok: true, failures: []}; },
    // In place, the previous and the new app share a path, so which one the jobs start from is read from the journal.
    resumeService: async (labels: readonly string[], _appPath: string) => {
      const from = readMigrationJournal(f.stateDirectory)?.service?.state === 'restarted-from-source' ? 'old' : 'new';
      journalAt(`service-start:${from}:${labels.join(',')}`);
      return {ok: true, failures: []};
    },
    waitForBundle: async () => { journalAt('bundle-empty'); },
    waitForDaemonExit: async () => { events.push('port-free'); },
    launchTarget: async () => { events.push('launch-target'); return {pid: 987654, identity: 'fixture'}; },
    waitForReady: async () => { events.push('ready'); if (failReady) throw new Error('the new app never confirmed readiness'); },
    stopTarget: async () => { events.push('stop-target'); },
    launchSource: async () => { events.push('launch-source'); },
  } satisfies Partial<MigrationPorts>;
  return {ports: ports as unknown as MigrationPorts, events};
}

test('the service is stopped and recorded after the app exits and before any bundle or port wait, then restarted from the new build before it launches', async (t) => {
  const f = fixture(t);
  const {ports, events} = recordingPorts(f);
  const result = await runMigration(f.plan, ports);
  assert.equal(result.committed, true, result.error);
  const recorded = '{"state":"stopped","jobs":["com.mission-control.foreman","com.mission-control.daemon"]}';
  assert.deepEqual(events, [
    'parent-gone', 'service-stop',
    `bundle-empty[${recorded}]`, 'port-free',
    `service-start:new:${FOREMAN_LABEL},${DAEMON_LABEL}[{"state":"restarted-from-target","jobs":["com.mission-control.foreman","com.mission-control.daemon"]}]`,
    'launch-target', 'ready',
  ]);
  assert.equal(readMigrationJournal(f.stateDirectory)?.service?.state, 'restarted-from-target');
});

test('a service job that will not stop fails the attempt naming it and how to clear it, and the rollback starts it again from the previous app', async (t) => {
  const f = fixture(t);
  const {ports, events} = recordingPorts(f, {failStop: true});
  const result = await runMigration(f.plan, ports);
  assert.equal(result.committed, false);
  assert.match(result.error ?? '', /the background service daemon did not stop/);
  assert.ok((result.error ?? '').includes(SERVICE_STOP_ADVICE.slice(0, 40)));
  assert.match(readFileSync(join(f.stateDirectory, 'update-outcome.json'), 'utf8'), /turn it back on/);
  assert.ok(!events.includes('port-free') && !events.includes('launch-target'));
  const started = events.findIndex((event) => event.startsWith('service-start:old'));
  assert.ok(started > 0 && started < events.indexOf('launch-source'), events.join('\n'));
});

test('a launch that never confirms readiness stops the service before the rollback waits on the bundle, then starts it from the restored app before it reopens', async (t) => {
  const f = fixture(t);
  const {ports, events} = recordingPorts(f, {failReady: true});
  ports.stopTarget = async () => { events.push('stop-target'); };
  const result = await runMigration(f.plan, ports);
  assert.equal(result.committed, false);
  const after = events.slice(events.indexOf('ready') + 1);
  assert.deepEqual(after.map((event) => event.replace(/\[.*\]$/, '')), [
    `service-stop-recorded:${FOREMAN_LABEL},${DAEMON_LABEL}`, 'stop-target',
    `service-start:old:${FOREMAN_LABEL},${DAEMON_LABEL}`, 'launch-source',
  ]);
  assert.equal(readFileSync(join(f.app, 'Contents/Info.plist'), 'utf8').includes('1.26.0'), true);
});

test('a bundle that never empties still gets its service back before the previous app reopens', async (t) => {
  const f = fixture(t);
  const {ports, events} = recordingPorts(f);
  ports.waitForBundle = async () => { events.push('bundle-wait'); throw new Error('Mission Control bundle processes did not exit.'); };
  const result = await runMigration(f.plan, ports);
  assert.equal(result.committed, false);
  assert.match(result.error ?? '', /did not exit/);
  const started = events.findIndex((event) => event.startsWith('service-start:old'));
  assert.ok(started > 0 && started < events.indexOf('launch-source'), events.join('\n'));
});

test('with no service installed nothing is stopped or restarted and the restore asks launchd nothing', async (t) => {
  const f = fixture(t);
  const {ports, events} = recordingPorts(f, {jobs: [], failReady: true});
  const result = await runMigration(f.plan, ports);
  assert.equal(result.committed, false);
  assert.deepEqual(events.filter((event) => event.startsWith('service-')), ['service-stop']);
  assert.deepEqual(readMigrationJournal(f.stateDirectory) ?? readRestoredJournalService(f), {state: 'stopped', jobs: []});
});

/** An in-place rollback archives the journal; its service record is read from there. */
function readRestoredJournalService(f: ReturnType<typeof fixture>) {
  const attempts = join(f.stateDirectory, 'install-attempts', f.plan.nonce, 'restored-journal.json');
  return JSON.parse(readFileSync(attempts, 'utf8')).service;
}

test('a restore never stops a service its own attempt did not record', async (t) => {
  const f = fixture(t);
  const {ports, events} = recordingPorts(f, {failReady: true});
  delete (ports as Partial<MigrationPorts>).suspendService; // an attempt that never touched the service
  const result = await runMigration(f.plan, ports);
  assert.equal(result.committed, false);
  assert.deepEqual(events.filter((event) => event.startsWith('service-')), []);
});

test('crash recovery of an attempt that did not commit stops the recorded jobs, restores the previous app and starts them from it', async (t) => {
  const f = fixture(t);
  const first = recordingPorts(f);
  (first.ports as {checkpoint?: (stage: string) => void}).checkpoint = (stage) => {
    if (stage === 'target-launched') throw Object.assign(new Error('crash'), {migrationCrash: true});
  };
  await assert.rejects(runMigration(f.plan, first.ports), /crash/);
  assert.equal(readMigrationJournal(f.stateDirectory)?.service?.state, 'restarted-from-target');
  const recovery = recordingPorts(f);
  const journal = await recoverMigration(f.stateDirectory, recovery.ports);
  assert.equal(journal?.stage, 'restored');
  assert.deepEqual(recovery.events.filter((event) => event.startsWith('service-') || event === 'launch-source').map((event) => event.replace(/\[.*\]$/, '')), [
    `service-stop-recorded:${FOREMAN_LABEL},${DAEMON_LABEL}`, `service-start:old:${FOREMAN_LABEL},${DAEMON_LABEL}`, 'launch-source',
  ]);
  assert.ok(!recovery.events.includes('service-stop'), 'recovery never asks launchd what is installed');
});

test('crash recovery of a committed attempt leaves a running service alone and only loads what is missing', async (t) => {
  const f = fixture(t);
  const first = recordingPorts(f);
  (first.ports as {checkpoint?: (stage: string) => void}).checkpoint = (stage) => {
    if (stage === 'receipt-renamed') throw Object.assign(new Error('crash'), {migrationCrash: true});
  };
  await assert.rejects(runMigration(f.plan, first.ports), /crash/);
  const recovery = recordingPorts(f);
  const journal = await recoverMigration(f.stateDirectory, recovery.ports);
  assert.equal(journal?.stage, 'complete');
  assert.deepEqual(recovery.events.filter((event) => event.startsWith('service-')).map((event) => event.replace(/\[.*\]$/, '')),
    [`service-start:new:${FOREMAN_LABEL},${DAEMON_LABEL}`], 'loads from the new app; the real resume skips a job that is already loaded');
  assert.ok(!recovery.events.some((event) => event.startsWith('service-stop')), 'a committed attempt never stops the service');
});

test('a journal whose service record names an unknown job or an invalid state is refused', async (t) => {
  const f = fixture(t);
  const first = recordingPorts(f);
  (first.ports as {checkpoint?: (stage: string) => void}).checkpoint = (stage) => {
    if (stage === 'target-launched') throw Object.assign(new Error('crash'), {migrationCrash: true});
  };
  await assert.rejects(runMigration(f.plan, first.ports), /crash/);
  const path = join(f.stateDirectory, MIGRATION_JOURNAL);
  const journal = JSON.parse(readFileSync(path, 'utf8'));
  for (const service of [
    {state: 'stopped', jobs: ['com.apple.something']}, {state: 'running', jobs: [DAEMON_LABEL]},
    {state: 'stopped', jobs: [DAEMON_LABEL, DAEMON_LABEL]}, {state: 'stopped'}, 'stopped', null,
  ]) {
    atomicMigrationJson(path, {...journal, service});
    assert.throws(() => readMigrationJournal(f.stateDirectory), /service record/, JSON.stringify(service));
  }
  atomicMigrationJson(path, {...journal, service: {state: 'stopped', jobs: [DAEMON_LABEL]}});
  assert.equal(readMigrationJournal(f.stateDirectory)?.service?.jobs[0], DAEMON_LABEL);
});

// ---------------------------------------------------------------------------------------------------------------
// The port check

function portFixture(t: test.TestContext, overrides: {healthPid?: number; launchdPid?: number; executable?: string; state?: string; jobs?: string[]} = {}) {
  const f = fixture(t);
  const journal = {service: {state: overrides.state ?? 'restarted-from-target', jobs: overrides.jobs ?? [FOREMAN_LABEL, DAEMON_LABEL]}, plan: {target: f.plan.target}};
  const probe = async () => new Response(JSON.stringify({service: 'mission-control', ok: true, pid: overrides.healthPid ?? 4242}), {status: 200});
  const ld = launchd({uid: 501, run: async (args) => args[0] === 'print' ? {code: 0, stdout: `pid = ${overrides.launchdPid ?? 4242}\n`, stderr: ''} : {code: 0, stdout: '', stderr: ''}});
  const mac = {
    uid: 501, now: Date.now, sleep: async () => {},
    run: async () => ({code: 0, stdout: `4242 1 S ${overrides.executable ?? join(f.plan.target, 'Contents/MacOS/Mission Control')}\n`}),
    identity: () => 'x', kill: () => {}, readAck: () => null,
  } as MacAppOps;
  return {f, journal, probe: probe as typeof fetch, ld, mac};
}

test('the port check accepts the daemon only when the journal, launchd and the process location all agree', async (t) => {
  const ok = portFixture(t);
  assert.equal(await serviceDaemonOwnsPort({...ok, port: 1}), true);
  assert.equal(await serviceDaemonOwnsPort({...portFixture(t, {state: 'stopped'}), port: 1}), false, 'no restart from the new build recorded');
  assert.equal(await serviceDaemonOwnsPort({...portFixture(t, {state: 'restarted-from-source'}), port: 1}), false);
  assert.equal(await serviceDaemonOwnsPort({...portFixture(t, {jobs: [FOREMAN_LABEL]}), port: 1}), false, 'the daemon job was not recorded');
  assert.equal(await serviceDaemonOwnsPort({...portFixture(t, {launchdPid: 9999}), port: 1}), false, 'the answering pid is not the one launchd runs');
  assert.equal(await serviceDaemonOwnsPort({...portFixture(t, {executable: '/Applications/Other.app/Contents/MacOS/Mission Control'}), port: 1}), false, 'it runs from another app');
  assert.equal(await serviceDaemonOwnsPort({...ok, journal: null, port: 1}), false);
});

test('a free port is never blocked, and a daemon that is not the service stays blocked', async (t) => {
  const { createServer } = await import('node:net');
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as {port: number}).port;
  try {
    assert.equal(await daemonPortBlocked({...portFixture(t, {state: 'stopped'}), port}), true);
    assert.equal(await daemonPortBlocked({...portFixture(t), port}), false, 'the one accepted service daemon');
  } finally { await new Promise((resolve) => server.close(resolve)); }
  assert.equal(await daemonPortBlocked({...portFixture(t, {state: 'stopped'}), port}), false);
});

// ---------------------------------------------------------------------------------------------------------------
// launchd

function serviceHome(t: test.TestContext, {port = '4999'} = {}) {
  const home = realpathSync(tempDir('service-home-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const mkApp = (name: string) => {
    const app = join(home, 'Applications', name);
    mkdirSync(join(app, 'Contents/MacOS'), {recursive: true});
    writeFileSync(join(app, 'Contents/MacOS/Mission Control'), 'x');
    return app;
  };
  const oldApp = mkApp('Mission Control.app');
  const stateDir = join(home, 'custom-state');
  mkdirSync(join(home, 'Library/LaunchAgents'), {recursive: true});
  for (const job of serviceJobs({executable: join(oldApp, 'Contents/MacOS/Mission Control'), appRoot: join(oldApp, 'Contents/Resources/app'), stateDir, env: {MISSION_PORT: port}})) {
    writeFileSync(plistPathFor(home, job.label), renderPlist(job));
  }
  const calls: string[] = [];
  const loaded = new Set<string>();
  const ld = launchd({uid: 501, run: async (args) => {
    calls.push(args.join(' '));
    const label = args[0] === 'bootstrap' ? /([^/]+)\.plist$/.exec(args[2]!)![1]! : args[1]!.split('/').pop()!;
    if (args[0] === 'print') return loaded.has(label) ? {code: 0, stdout: 'pid = 7\n', stderr: ''} : {code: 113, stdout: '', stderr: ''};
    if (args[0] === 'bootstrap') loaded.add(label);
    if (args[0] === 'bootout') loaded.delete(label);
    return {code: 0, stdout: '', stderr: ''};
  }});
  return {home, oldApp, mkApp, stateDir, ld, calls, loaded};
}

test('restarting the service from an app at a new path keeps the port and state home it already had', async (t) => {
  const s = serviceHome(t);
  const renamed = s.mkApp('Agent Mission Control.app');
  const resumed = await resumeService({home: s.home, ld: s.ld, appPath: renamed});
  assert.equal(resumed.ok, true);
  const daemon = readFileSync(plistPathFor(s.home, DAEMON_LABEL), 'utf8');
  assert.equal(plistExecutable(daemon), join(renamed, 'Contents/MacOS/Mission Control'));
  assert.match(daemon, /<key>MISSION_PORT<\/key>\s*<string>4999<\/string>/);
  assert.match(daemon, new RegExp(`<key>MISSION_HOME</key>\\s*<string>${s.stateDir}</string>`));
  assert.match(readFileSync(plistPathFor(s.home, FOREMAN_LABEL), 'utf8'), /<string>4999<\/string>/);
});

test('a target with no matching binary leaves the installed configuration untouched', async (t) => {
  const s = serviceHome(t);
  const before = readFileSync(plistPathFor(s.home, DAEMON_LABEL), 'utf8');
  const empty = join(s.home, 'Applications', 'Empty.app'); mkdirSync(empty, {recursive: true});
  await resumeService({home: s.home, ld: s.ld, appPath: empty});
  assert.equal(readFileSync(plistPathFor(s.home, DAEMON_LABEL), 'utf8'), before);
});

test('suspending for one installation leaves another installation\'s jobs alone', async (t) => {
  const s = serviceHome(t);
  s.loaded.add(DAEMON_LABEL); s.loaded.add(FOREMAN_LABEL);
  const other = s.mkApp('Other Mission Control.app');
  const stopped = await suspendService({home: s.home, ld: s.ld, sleep: async () => {}, bundle: other});
  assert.deepEqual(stopped, []);
  assert.equal(s.loaded.size, 2, 'jobs that run from a different app keep running');
  const own = await suspendService({home: s.home, ld: s.ld, sleep: async () => {}, bundle: s.oldApp});
  assert.equal(own.length, 2);
});

test('a plist that cannot be rewritten is reported as that job\'s failure, never thrown', async (t) => {
  const s = serviceHome(t);
  const renamed = s.mkApp('Agent Mission Control.app');
  chmodSync(plistPathFor(s.home, DAEMON_LABEL), 0o444);
  chmodSync(join(s.home, 'Library/LaunchAgents'), 0o555);
  const resumed = await resumeService({home: s.home, ld: s.ld, appPath: renamed}).finally(() => chmodSync(join(s.home, 'Library/LaunchAgents'), 0o755));
  assert.equal(resumed.ok, false);
  assert.ok(resumed.failures.some((f) => f.label === DAEMON_LABEL && /could not update/.test(f.message)), JSON.stringify(resumed.failures));
  assert.ok(!s.calls.some((c) => c.startsWith('bootstrap') && c.endsWith(`${DAEMON_LABEL}.plist`)), 'a job whose plist failed is not started');
});

test('a job that is registered but unrecorded is still retargeted when the app is renamed', async (t) => {
  const s = serviceHome(t);
  const renamed = s.mkApp('Agent Mission Control.app');
  const resumed = await resumeService({home: s.home, labels: [DAEMON_LABEL], ld: s.ld, appPath: renamed, from: s.oldApp});
  assert.equal(resumed.ok, true);
  assert.equal(plistExecutable(readFileSync(plistPathFor(s.home, FOREMAN_LABEL), 'utf8')), join(renamed, 'Contents/MacOS/Mission Control'));
  assert.equal(s.loaded.has(FOREMAN_LABEL), false, 'an unrecorded job is retargeted but not started');
});

test('a plist that runs from another app is not retargeted by this installation\'s update', async (t) => {
  const s = serviceHome(t);
  const renamed = s.mkApp('Agent Mission Control.app');
  const elsewhere = s.mkApp('Elsewhere.app');
  const before = readFileSync(plistPathFor(s.home, DAEMON_LABEL), 'utf8');
  await resumeService({home: s.home, ld: s.ld, appPath: renamed, from: elsewhere});
  assert.equal(readFileSync(plistPathFor(s.home, DAEMON_LABEL), 'utf8'), before);
});

test('a loaded job whose plist was rewritten is reloaded, and one already running from the right app is left alone', async (t) => {
  const s = serviceHome(t);
  const renamed = s.mkApp('Agent Mission Control.app');
  s.loaded.add(DAEMON_LABEL);
  await resumeService({home: s.home, ld: s.ld, appPath: renamed, from: s.oldApp, sleep: async () => {}});
  assert.ok(s.calls.some((c) => c.startsWith('bootout') && c.endsWith(DAEMON_LABEL)), s.calls.join('\n'));
  assert.equal(s.loaded.has(DAEMON_LABEL), true);
  s.calls.length = 0;
  await resumeService({home: s.home, ld: s.ld, appPath: renamed, from: s.oldApp, sleep: async () => {}});
  assert.ok(!s.calls.some((c) => c.startsWith('bootout') || c.startsWith('bootstrap')), 'nothing to change, nothing restarted');
});

test('a bootout that fails leaves the old plist in place so a retry still reloads the job', async (t) => {
  const s = serviceHome(t);
  const renamed = s.mkApp('Agent Mission Control.app');
  const before = readFileSync(plistPathFor(s.home, DAEMON_LABEL), 'utf8');
  s.loaded.add(DAEMON_LABEL);
  const stubborn = launchd({uid: 501, run: async (args) => {
    if (args[0] === 'print') return {code: 0, stdout: 'pid = 7\n', stderr: ''};
    return {code: args[0] === 'bootout' ? 5 : 0, stdout: '', stderr: ''};
  }});
  const first = await resumeService({home: s.home, ld: stubborn, appPath: renamed, from: s.oldApp, sleep: async () => {}});
  assert.equal(first.ok, false);
  assert.equal(readFileSync(plistPathFor(s.home, DAEMON_LABEL), 'utf8'), before, 'the rewrite stays pending');
  await resumeService({home: s.home, ld: s.ld, appPath: renamed, from: s.oldApp, sleep: async () => {}});
  assert.ok(s.calls.some((c) => c.startsWith('bootout')), 'the retry boots the stale job out');
});

test('the CLI installer waits for the app itself to quit, and not for the service jobs, before it stops the service', async () => {
  const bundle = '/Apps/Mission Control.app';
  const main = `${bundle}/Contents/MacOS/Mission Control`;
  let now = 0;
  let appOpen = true;
  const gui = [main];
  const ops = {
    uid: 501, now: () => now, sleep: async (ms: number) => { now += ms; if (now >= 3_000) appOpen = false; },
    processArguments: (pid: number) => pid === 6001
      ? {argv: gui, env: []}
      : {argv: [main, `${bundle}/Contents/Resources/app/dist/server/index.mjs`], env: ['ELECTRON_RUN_AS_NODE=1', 'MISSION_BACKGROUND_SERVICE=1']},
    run: async (command: string) => command === '/bin/ps'
      ? {code: 0, stdout: `1 0 S /sbin/launchd\n5001 1 S ${main}\n${appOpen ? `6001 1 S ${main}\n` : ''}`}
      : {code: 0, stdout: ''},
    identity: () => 'start', kill: () => {}, readAck: () => null,
  } as unknown as MacAppOps;
  await waitForAppExit(bundle, ops, 20_000);
  assert.equal(appOpen, false, 'it returned only after the windowed app was gone, with the service job still running');
});

test('waitForAppExit times out with the quit-the-app message while a windowed process stays alive', async () => {
  const bundle = '/Apps/Mission Control.app';
  const main = `${bundle}/Contents/MacOS/Mission Control`;
  let now = 0;
  const ops = {
    uid: 501, now: () => now, sleep: async (ms: number) => { now += ms; },
    processArguments: () => ({argv: [main], env: []}),
    run: async (command: string) => command === '/bin/ps' ? {code: 0, stdout: `1 0 S /sbin/launchd\n6001 1 S ${main}\n`} : {code: 0, stdout: ''},
    identity: () => 'start', kill: () => {}, readAck: () => null,
  } as unknown as MacAppOps;
  await assert.rejects(waitForAppExit(bundle, ops, 5_000), /The Mission Control app is still open\. Quit it, then run the installer again\./);
});

test('stopping recorded jobs asks launchd about those jobs only, and nothing at all when none were recorded', async (t) => {
  const s = serviceHome(t);
  s.loaded.add(DAEMON_LABEL); s.loaded.add(FOREMAN_LABEL);
  await stopServiceJobs({labels: [], ld: s.ld, sleep: async () => {}});
  assert.equal(s.calls.length, 0);
  const stopped = await stopServiceJobs({labels: [DAEMON_LABEL], ld: s.ld, sleep: async () => {}});
  assert.equal(stopped.ok, true);
  assert.ok(s.calls.every((call) => call.endsWith(DAEMON_LABEL)), s.calls.join('\n'));
  assert.equal(s.loaded.has(FOREMAN_LABEL), true, 'a job the attempt did not record keeps running');
});

test('the real launchctl is unreachable from a test unless the test names its own fake', async () => {
  const saved = process.env.MISSION_LAUNCHCTL_BIN;
  try {
    delete process.env.MISSION_LAUNCHCTL_BIN;
    const refused = await realLaunchctl(['print', 'gui/501/com.mission-control.daemon']);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /disabled under the test runner/);
    process.env.MISSION_LAUNCHCTL_BIN = '/usr/bin/true';
    assert.equal((await realLaunchctl(['anything'])).code, 0, 'a scripted fake still works');
  } finally {
    if (saved === undefined) delete process.env.MISSION_LAUNCHCTL_BIN; else process.env.MISSION_LAUNCHCTL_BIN = saved;
  }
});

test('the preload points launchctl at a harmless stand-in by default', () => {
  assert.ok(process.env.MISSION_LAUNCHCTL_BIN, 'the test preload sets a launchctl stand-in');
});

// ---------------------------------------------------------------------------------------------------------------
// Diagnosis

/** `ps` with the service's own jobs, and one other script, all held by launchd (pid 1). */
function serviceHolders(bundle: string, {marker = true} = {}) {
  let now = 0;
  const main = `${bundle}/Contents/MacOS/Mission Control`;
  const records = new Map([
    [5001, {argv: [main, `${bundle}/Contents/Resources/app/dist/server/index.mjs`], env: ['ELECTRON_RUN_AS_NODE=1', ...(marker ? ['MISSION_BACKGROUND_SERVICE=1'] : []), 'MISSION_TOKEN=secret-bearer']}],
    [5002, {argv: [main, `${bundle}/Contents/Resources/app/dist/server/foreman-worker.mjs`], env: ['ELECTRON_RUN_AS_NODE=1', 'MISSION_BACKGROUND_SERVICE=1']}],
    [5003, {argv: [main, '/Users/operator/tools/sync-notes.mjs'], env: ['ELECTRON_RUN_AS_NODE=1']}],
  ]);
  const states = ['S', 'R', 'U'];
  let polls = 0;
  const messages: string[] = [];
  const ops = {
    uid: 501, now: () => now, sleep: async (ms: number) => { now += ms; },
    processArguments: (pid: number) => records.get(pid),
    run: async (command: string) => {
      if (command === '/bin/ps') { polls += 1; const s = states[polls % states.length]; return {code: 0, stdout: `1 0 S /sbin/launchd\n5001 1 ${s} ${main}\n5002 1 ${s} ${main}\n5003 1 ${s} ${main}\n`}; }
      return {code: 0, stdout: ''};
    },
    identity: () => 'start', kill: () => { throw new Error('diagnosis must not signal'); }, readAck: () => null,
  } as MacAppOps;
  return {ops, messages};
}

test('a bundle wait held by the service names the daemon and Foreman worker under launchd and says what to do, never "ownership could not be verified"', async () => {
  const bundle = '/Applications/Mission Control.app';
  const {ops, messages} = serviceHolders(bundle);
  const error = await waitForBundleExit(bundle, ops, 3_000, (message) => messages.push(message)).then(() => null, (reason: Error) => reason);
  assert.ok(error);
  assert.match(error.message, /pid 5001 \(the background service daemon running under launchd is still running; turn the service off, retry the update, then turn it back on\)/);
  assert.match(error.message, /pid 5002 \(the background service Foreman worker running under launchd/);
  assert.match(error.message, /pid 5003 \(a script on Mission Control's bundled Node whose parent is launchd is still running\)/);
  assert.doesNotMatch(error.message, /whose parent already exited/);
  // The third holder is another script, so ownership of it still cannot be verified; the service ones are named by marker.
  assert.match(error.message, /work ownership could not be verified/);
  assert.doesNotMatch(error.message, /secret-bearer|MISSION_BACKGROUND_SERVICE/);
  assert.ok(messages.every((message) => !/state [A-Z]/.test(message)), 'the waiting text carries no scheduler state');
  assert.equal(new Set(messages).size, 1, 'the waiting text is steady between polls');
});

test('with only the service holding the bundle, ownership is not reported as unverified', async () => {
  const bundle = '/Applications/Mission Control.app';
  const {ops} = serviceHolders(bundle);
  const only = ops.processArguments!;
  const trimmed = {...ops, run: async (command: string) => command === '/bin/ps'
    ? {code: 0, stdout: `1 0 S /sbin/launchd\n5001 1 S ${bundle}/Contents/MacOS/Mission Control\n5002 1 S ${bundle}/Contents/MacOS/Mission Control\n`} : {code: 0, stdout: ''}, processArguments: only};
  const error = await waitForBundleExit(bundle, trimmed as MacAppOps, 3_000).then(() => null, (reason: Error) => reason);
  assert.ok(error);
  assert.doesNotMatch(error.message, /ownership could not be verified/);
});

test('without the ownership marker a daemon script is not mistaken for the service', async () => {
  const bundle = '/Applications/Mission Control.app';
  const {ops} = serviceHolders(bundle, {marker: false});
  const error = await waitForBundleExit(bundle, ops, 3_000).then(() => null, (reason: Error) => reason);
  assert.ok(error);
  assert.match(error.message, /pid 5001 \(a script on Mission Control's bundled Node whose parent is launchd is still running\)/);
});

// ---------------------------------------------------------------------------------------------------------------
// The progress dialog

function dialogFixture(t: test.TestContext) {
  const root = realpathSync(tempDir('service-progress-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const opened: string[] = [];
  let open = 0;
  const display = (message: string) => { opened.push(message); open += 1; return () => { open -= 1; }; };
  let now = 1_000_000;
  const timers: Array<{at: number; run: () => void; cancelled: boolean}> = [];
  const clock = {
    now: () => now,
    setTimeout: (run: () => void, ms: number) => { const timer = {at: now + ms, run, cancelled: false, unref: () => {}}; timers.push(timer); return timer; },
    clearTimeout: (timer: unknown) => { (timer as {cancelled: boolean}).cancelled = true; },
  };
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const next = timers.filter((timer) => !timer.cancelled && timer.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      now = next.at; next.cancelled = true; next.run();
    }
    now = until;
  };
  const ops = realApplyOperations(join(root, 'update.log'), undefined, display as never, clock as never);
  return {root, ops, opened, advance, isOpen: () => open > 0};
}

test('the dialog redraws at most once every two seconds, always ends on the latest text, and a redraw pending at close never reopens it', async (t) => {
  const d = dialogFixture(t);
  const close = d.ops.showProgress!('first');
  for (const text of ['second', 'third', 'fourth']) d.ops.showProgress!(text);
  assert.deepEqual(d.opened, ['first'], 'later changes inside the window do not redraw');
  d.advance(1_999);
  assert.deepEqual(d.opened, ['first']);
  d.advance(1);
  assert.deepEqual(d.opened, ['first', 'fourth'], 'the one pending redraw carries the latest text');
  d.ops.showProgress!('fifth');
  d.advance(500);
  d.ops.showProgress!('sixth');
  close!();
  d.advance(10_000);
  assert.deepEqual(d.opened, ['first', 'fourth'], 'a redraw pending when progress closed never reopens it');
  assert.equal(d.isOpen(), false);
});

test('a person who asks to see progress is never made to wait for the redraw interval', async (t) => {
  const d = dialogFixture(t);
  d.ops.showProgress!('first', 'a'.repeat(64));
  d.ops.showProgress!('second', 'a'.repeat(64));
  assert.deepEqual(d.opened, ['first']);
  writeFileSync(updateProgressRequestPath(join(d.root), 'a'.repeat(64)), '{}');
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.deepEqual(d.opened, ['first', 'second'], 'the request shows the latest text at once');
  d.ops.showProgress!('third', 'a'.repeat(64))!();
});

// ---------------------------------------------------------------------------------------------------------------
// The service heals itself when the installed app opens

test('an installed app whose service was left pointing at an app that is gone loads it from itself, keeping its port and state home', async (t) => {
  const s = serviceHome(t);
  const renamed = s.mkApp('Agent Mission Control.app');
  rmSync(s.oldApp, {recursive: true, force: true});
  const loaded = await loadMissingServiceJobs({env: {HOME: s.home}, home: s.home, ld: s.ld, appPath: renamed});
  assert.equal(loaded.ok, true);
  assert.equal(plistExecutable(readFileSync(plistPathFor(s.home, DAEMON_LABEL), 'utf8')), join(renamed, 'Contents/MacOS/Mission Control'));
  assert.match(readFileSync(plistPathFor(s.home, DAEMON_LABEL), 'utf8'), /<string>4999<\/string>/);
  assert.equal(s.loaded.has(DAEMON_LABEL) && s.loaded.has(FOREMAN_LABEL), true);
});

test('an app whose service still has its own app never takes the service over, and a loaded service is not touched', async (t) => {
  const s = serviceHome(t);
  const other = s.mkApp('Other Copy.app');
  s.loaded.add(DAEMON_LABEL);
  const before = readFileSync(plistPathFor(s.home, DAEMON_LABEL), 'utf8');
  await loadMissingServiceJobs({env: {HOME: s.home}, home: s.home, ld: s.ld, appPath: other});
  assert.equal(readFileSync(plistPathFor(s.home, DAEMON_LABEL), 'utf8'), before);
  assert.ok(!s.calls.some((call) => call.startsWith('bootstrap') && call.includes(DAEMON_LABEL)), 'a running daemon is never restarted');
  assert.ok(s.calls.some((call) => call.startsWith('bootstrap') && call.includes(FOREMAN_LABEL)), 'the missing Foreman job is loaded');
});

// ---------------------------------------------------------------------------------------------------------------
// The startup readiness gate and the runtime port wait

import { createServer, type Server } from 'node:net';
import { migrationRuntimePorts, migrationStartupGate } from '../scripts/migration-runtime.mjs';

async function listen(): Promise<{server: Server; port: number}> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {server, port: (server.address() as {port: number}).port};
}

/** An attempt that crashed right after the service was restarted from the new build: what the new app's gate reads. */
async function restartedAttempt(t: test.TestContext) {
  const f = fixture(t);
  const first = recordingPorts(f);
  (first.ports as {checkpoint?: (stage: string) => void}).checkpoint = (stage) => {
    if (stage === 'target-launched') throw Object.assign(new Error('crash'), {migrationCrash: true});
  };
  await assert.rejects(runMigration(f.plan, first.ports), /crash/);
  return f;
}

test('the readiness gate proceeds to acknowledge when the one daemon on the port is the restarted service, and refuses any other daemon', async (t) => {
  const {server, port} = await listen();
  t.after(() => server.close());
  const ok = portFixture(t);
  const f = await restartedAttempt(t);
  const gate = (check: object) => migrationStartupGate({stateDirectory: f.stateDirectory, runningBundle: f.plan.target, nonce: f.plan.nonce, port, timeout: 300,
    verifyAssets: () => {}, portCheck: check});
  const ack = join(f.stateDirectory, 'install-migration-ready.json');

  // A foreign daemon: the probe answers with a pid launchd does not run for the daemon job.
  await assert.rejects(gate({probe: ok.probe, mac: ok.mac, ld: launchd({uid: 501, run: async () => ({code: 0, stdout: 'pid = 9999\n', stderr: ''})})}),
    /A previous daemon still owns the runtime port/);
  assert.equal(existsSync(ack), false, 'a refused readiness never acknowledges');
  rmSync(join(f.stateDirectory, 'install-migration-launch.json'), {force: true});

  // The service's daemon: all three facts agree. The gate gets past the port check and acknowledges; it then waits for the
  // helper (this process) to exit, which is the next, unrelated step.
  const macInTarget = {...ok.mac, run: async () => ({code: 0, stdout: '4242 1 S ' + join(f.plan.target, 'Contents/MacOS/Mission Control') + '\n'})};
  await assert.rejects(gate({probe: ok.probe, mac: macInTarget, ld: ok.ld}), /update helper is still running/);
  assert.equal(existsSync(ack), true, 'the accepted service daemon passes the readiness check');
});

test('the runtime port wait returns true for the accepted service daemon, false for a free port, and refuses a daemon the journal does not name', async (t) => {
  const {server, port} = await listen();
  const ok = portFixture(t);
  const journal = (state: string) => ({...ok.journal, service: {...ok.journal.service, state}}) as never;
  const ports = migrationRuntimePorts({port, mac: ok.mac, ld: ok.ld, probe: ok.probe, timeout: 300});
  assert.equal(await ports.waitForDaemonExit(journal('restarted-from-target')), true);
  await assert.rejects(ports.waitForDaemonExit(journal('stopped')), /background Mission Control daemon is still running/);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await ports.waitForDaemonExit(journal('stopped')), false, 'a free port needs no acceptance');
});

// ---------------------------------------------------------------------------------------------------------------
// A service that will not stop during a restore or a recovery

test('a service that will not stop during a failed-launch rollback is named with how to clear it, the previous app is not reopened, and the journal keeps the restart on record', async (t) => {
  const f = fixture(t);
  const {ports, events} = recordingPorts(f, {failReady: true});
  (ports as unknown as {stopService: unknown}).stopService = async () => ({ok: false, failures: [{label: DAEMON_LABEL, message: 'still loaded'}]});
  const result = await runMigration(f.plan, ports);
  assert.equal(result.committed, false);
  assert.match(result.error ?? '', /the background service daemon did not stop/);
  assert.ok((result.error ?? '').includes(SERVICE_STOP_ADVICE));
  assert.match(result.error ?? '', /Manual recovery is required/);
  assert.ok(!events.includes('launch-source'), 'the previous app is not reopened over a running service');
  assert.equal(readMigrationJournal(f.stateDirectory)?.service?.state, 'restarted-from-target');
  assert.match(readFileSync(join(f.stateDirectory, 'update-outcome.json'), 'utf8'), /did not stop/);
});

test('a service that will not stop during crash recovery fails the recovery with the job named, and nothing is restored', async (t) => {
  const f = await restartedAttempt(t);
  const recovery = recordingPorts(f);
  (recovery.ports as unknown as {stopService: unknown}).stopService = async () => ({ok: false, failures: [{label: FOREMAN_LABEL, message: 'still loaded'}]});
  await assert.rejects(recoverMigration(f.stateDirectory, recovery.ports), (error: Error) =>
    /Recovery failed: the background service Foreman did not stop/.test(error.message) && error.message.includes(SERVICE_STOP_ADVICE) && /Manual recovery is required/.test(error.message));
  assert.ok(!recovery.events.includes('launch-source'));
  assert.equal(readMigrationJournal(f.stateDirectory)?.service?.state, 'restarted-from-target');
  assert.equal(readMigrationJournal(f.stateDirectory)?.stage !== 'restored', true);
});
