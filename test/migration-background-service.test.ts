// The install transaction and the opt-in background service. The service's two launchd jobs run Node
// from inside the bundle the transaction replaces, so the transaction stops them before it waits on
// that bundle and brings them back from whichever bundle ends up installed. Every launchd and OS port
// here is faked: no real job, plist, port or app is touched.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareStagedInstall } from "../scripts/install-staged-app.mjs";
import {
  MIGRATION_JOURNAL, atomicMigrationJson, migrationReceipt, prepareInPlaceInstall, readMigrationJournal,
  recoverMigration, runMigration, type MigrationJournal, type MigrationPorts,
} from "../scripts/install-migration.mjs";
import { transactionServiceHoldsPort } from "../scripts/migration-runtime.mjs";
import { DAEMON_LABEL, FOREMAN_LABEL, launchd } from "../scripts/launchd-service.mjs";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { tempDir } from "./temp-root.mjs";

ensureNativeStateLockAddon();

const LABELS = [FOREMAN_LABEL, DAEMON_LABEL];

/** An installed app, a signed candidate for it, and transaction ports that record what they were asked. */
function fixture(t: test.TestContext, {rename = false, serviceInstalled = true} = {}) {
  const root = realpathSync(tempDir("service-transaction-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const stateDirectory = join(root, "state"); mkdirSync(stateDirectory);
  const apps = join(root, "apps"); mkdirSync(apps);
  const app = join(apps, "Mission Control.app");
  const candidate = join(root, "candidate.app");
  for (const [path, commit] of [[app, "a".repeat(40)], [candidate, "b".repeat(40)]] as const) {
    mkdirSync(join(path, "Contents/Resources/app"), {recursive: true});
    writeFileSync(join(path, "Contents/Info.plist"), "<key>CFBundleShortVersionString</key><string>1.26.0</string>");
    writeFileSync(join(path, "Contents/Resources/app/package.json"), JSON.stringify({missionCommit: commit,
      missionInstallMigration: {protocol: 1, automatic: true}, missionInstallTransaction: {protocol: 1, appNaming: 1, receiptSchemas: [1, 2]}}));
  }
  const oldReceipt = {schema: 1, repo: "teamupstart/mission-control", releaseTag: "v1.26.0", installedVersion: "1.26.0",
    installedCommit: "a".repeat(40), sourceClone: "/source-that-must-not-be-executed", appPath: app, installedAt: "2026-10-14T00:00:00.000Z"};
  writeFileSync(join(stateDirectory, "install-receipt.json"), JSON.stringify(oldReceipt));
  const descriptor = prepareStagedInstall({bundle: candidate, receipt: {...oldReceipt,
    ...(rename ? {appPath: join(apps, "Agent Mission Control.app")} : {}), installedCommit: "b".repeat(40)}});
  const plan = prepareInPlaceInstall({descriptor, stateDirectory});
  const events: string[] = [];
  // Like `suspendService`: the labels of the jobs that were loaded, so a second stop returns none.
  let loaded = serviceInstalled ? [...LABELS] : [];
  const where = (path: string) => path === plan.source && path === plan.target ? "app" : path === plan.target ? "target" : "source";
  const ports: MigrationPorts = {
    waitForParent: async () => { events.push("parent-gone"); },
    suspendService: async () => { const stopped = loaded; loaded = []; events.push(`suspend:${stopped.length}`); return stopped; },
    waitForBundles: async () => { events.push("bundles-empty"); },
    waitForDaemonExit: async () => { events.push("daemon-gone"); },
    resumeService: async (labels, appPath) => { loaded = [...labels]; events.push(`resume:${where(appPath)}`); },
    launchTarget: async () => { events.push("launch-target"); return {pid: 987654, identity: "fixture"}; },
    waitForReady: async () => { events.push("ready"); },
    stopTarget: async () => { events.push("stop-target"); },
    launchSource: async () => { events.push("launch-source"); },
  };
  return {root, stateDirectory, app, plan, ports, events, oldReceipt, loaded: () => loaded};
}

test("an in-place update stops the service before any bundle wait and resumes it from the new bundle before the app launches", async (t) => {
  const f = fixture(t);
  const result = await runMigration(f.plan, f.ports);
  assert.equal(result.committed, true, result.error);
  assert.deepEqual(f.events, ["parent-gone", "suspend:2", "bundles-empty", "daemon-gone", "resume:app", "launch-target", "ready"]);
  assert.deepEqual(f.loaded(), LABELS);
  assert.deepEqual(readMigrationJournal(f.stateDirectory)?.service, {labels: LABELS, resumed: "target"});
  assert.equal(migrationReceipt(f.stateDirectory).installedCommit, "b".repeat(40));
});

test("a bundle wait that times out still brings the stopped service back before the previous app reopens", async (t) => {
  // The reported failure, on the path that now stops the service first: the wait fails anyway.
  const f = fixture(t);
  f.ports.waitForBundles = async () => { f.events.push("bundles-timeout"); throw new Error("Mission Control bundle processes did not exit"); };
  const result = await runMigration(f.plan, f.ports);
  assert.equal(result.committed, false);
  assert.match(result.error ?? "", /did not exit/);
  // The restore stops nothing new (the service is already stopped), and resumes what the first stop recorded.
  assert.deepEqual(f.events, ["parent-gone", "suspend:2", "bundles-timeout", "suspend:0", "stop-target", "resume:app", "launch-source"]);
  assert.deepEqual(f.loaded(), LABELS);
  assert.equal(JSON.parse(readFileSync(join(f.stateDirectory, "install-receipt.json"), "utf8")).installedCommit, "a".repeat(40));
});

test("a failed launch stops the service resumed from the new bundle, then resumes it from the restored app", async (t) => {
  const f = fixture(t, {rename: true});
  f.ports.waitForReady = async () => { throw new Error("the new app did not confirm readiness"); };
  const result = await runMigration(f.plan, f.ports);
  assert.equal(result.committed, false);
  // The second stop finds the jobs the target resume loaded; the restore can then wait for the target to exit.
  assert.deepEqual(f.events, ["parent-gone", "suspend:2", "bundles-empty", "daemon-gone", "resume:target", "launch-target", "suspend:2", "stop-target", "resume:source", "launch-source"]);
  assert.deepEqual(f.loaded(), LABELS);
});

test("an install with no background service never resumes one, and its restore asks launchd nothing", async (t) => {
  const f = fixture(t, {serviceInstalled: false});
  f.ports.waitForReady = async () => { throw new Error("readiness failed"); };
  const result = await runMigration(f.plan, f.ports);
  assert.equal(result.committed, false);
  assert.deepEqual(f.events, ["parent-gone", "suspend:0", "bundles-empty", "daemon-gone", "launch-target", "stop-target", "launch-source"]);
});

test("recovery after a helper crash restores the attempt and brings back the service it recorded", async (t) => {
  const f = fixture(t);
  await assert.rejects(runMigration(f.plan, {...f.ports, checkpoint: (stage) => {
    if (stage === "target-launched") throw Object.assign(new Error("crash"), {migrationCrash: true});
  }}), /crash/);
  assert.deepEqual(readMigrationJournal(f.stateDirectory)?.service, {labels: LABELS, resumed: "target"});
  f.events.length = 0;
  const recovered = await recoverMigration(f.stateDirectory, f.ports);
  assert.equal(recovered?.stage, "restored");
  assert.deepEqual(f.events, ["parent-gone", "suspend:2", "daemon-gone", "suspend:0", "stop-target", "resume:app", "launch-source"]);
  assert.deepEqual(f.loaded(), LABELS);
});

test("recovery of a committed attempt keeps the running service and restarts nothing", async (t) => {
  const f = fixture(t);
  await assert.rejects(runMigration(f.plan, {...f.ports, checkpoint: (stage) => {
    if (stage === "receipt-renamed") throw Object.assign(new Error("crash"), {migrationCrash: true});
  }}), /crash/);
  f.events.length = 0;
  const recovered = await recoverMigration(f.stateDirectory, f.ports);
  assert.equal(recovered?.stage, "complete");
  // The resume is the idempotent forward half: it loads only jobs that are missing.
  assert.deepEqual(f.events, ["parent-gone", "daemon-gone", "resume:app"]);
});

test("recovery never stops a service its attempt did not record", async (t) => {
  const f = fixture(t);
  await assert.rejects(runMigration(f.plan, {...f.ports, suspendService: undefined, checkpoint: (stage) => {
    if (stage === "target-launched") throw Object.assign(new Error("crash"), {migrationCrash: true});
  }}), /crash/);
  assert.equal(readMigrationJournal(f.stateDirectory)?.service, undefined);
  f.events.length = 0;
  await recoverMigration(f.stateDirectory, f.ports);
  assert.ok(!f.events.some((event) => event.startsWith("suspend") || event.startsWith("resume")), f.events.join(", "));
});

test("a journal whose service record names another job is refused", async (t) => {
  const f = fixture(t);
  await assert.rejects(runMigration(f.plan, {...f.ports, checkpoint: (stage) => {
    if (stage === "target-launched") throw Object.assign(new Error("crash"), {migrationCrash: true});
  }}), /crash/);
  const path = join(f.stateDirectory, MIGRATION_JOURNAL);
  const journal = JSON.parse(readFileSync(path, "utf8")) as MigrationJournal;
  for (const service of [{labels: ["com.example.other"], resumed: null}, {labels: LABELS, resumed: "elsewhere"}, {labels: "all"}]) {
    atomicMigrationJson(path, {...journal, service});
    assert.throws(() => readMigrationJournal(f.stateDirectory), /background service record/);
  }
});

/** Launchd reporting `pid` for the daemon job. */
const daemonAt = (pid: number | null) => launchd({uid: 501, run: async (args) => args[0] === "print" && args[1]?.endsWith(DAEMON_LABEL) && pid
  ? {code: 0, stdout: `pid = ${pid}\n`, stderr: ""} : {code: 113, stdout: "", stderr: ""}});

test("the port check accepts only the daemon this transaction resumed from its target bundle", async () => {
  const target = "/Applications/Mission Control.app";
  const journal = {plan: {target}, service: {labels: LABELS, resumed: "target"}} as unknown as MigrationJournal;
  const inTarget = () => `${target}/Contents/MacOS/Mission Control`;
  const holds = (j: MigrationJournal, deps: Parameters<typeof transactionServiceHoldsPort>[2]) => transactionServiceHoldsPort(j, 7777, deps);
  assert.equal(await holds(journal, {ld: daemonAt(4242), healthPid: async () => 4242, executableOf: inTarget}), true);
  // Not resumed from the target: an old daemon on the port is still refused.
  for (const resumed of [null, "source"]) {
    assert.equal(await holds({...journal, service: {labels: LABELS, resumed}} as MigrationJournal, {ld: daemonAt(4242), healthPid: async () => 4242, executableOf: inTarget}), false);
  }
  assert.equal(await holds({...journal, service: undefined} as MigrationJournal, {ld: daemonAt(4242), healthPid: async () => 4242, executableOf: inTarget}), false);
  assert.equal(await holds({...journal, service: {labels: [FOREMAN_LABEL], resumed: "target"}} as MigrationJournal, {ld: daemonAt(4242), healthPid: async () => 4242, executableOf: inTarget}), false);
  // Someone else answers on the port, launchd runs no daemon, or the daemon runs from another bundle.
  assert.equal(await holds(journal, {ld: daemonAt(4242), healthPid: async () => 5151, executableOf: inTarget}), false);
  assert.equal(await holds(journal, {ld: daemonAt(null), healthPid: async () => 4242, executableOf: inTarget}), false);
  assert.equal(await holds(journal, {ld: daemonAt(4242), healthPid: async () => 4242, executableOf: () => "/Applications/Mission Control Old.app/Contents/MacOS/Mission Control"}), false);
});
