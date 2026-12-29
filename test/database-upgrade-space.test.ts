// The 2026-12-28 incident: an update installed a build whose pre-migration backup did not fit. The
// update had already committed, so nothing rolled back and the app waited on a daemon that could
// never start. The backup now happens before the commit; these tests hold that order, the figures a
// person reads, and that a slow backup is never taken for a failed one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MIGRATION_ACK, readMigrationJournal, runMigration } from "../scripts/install-migration.mjs";
import { migrationRuntimePorts, migrationStartupGate, runDatabasePreparation } from "../scripts/migration-runtime.mjs";
import { readDatabaseStartupProblem } from "../src/main/database-startup-problem.ts";
import { startupPage } from "../src/main/startup-page.ts";
import { databaseSpaceSentence } from "../src/shared/database-space.ts";
import { DatabaseBackupService } from "../src/server/database-backups/service.ts";
import { backupMargin, backupSpaceShortage, backupWorkspaceBytes, InsufficientBackupSpaceError } from "../src/server/database-backups/space.ts";
import { CURRENT_DATABASE_SCHEMA_VERSION } from "../src/server/database-schema-version.ts";
import { inPlaceFixture } from "./helpers/in-place-migration.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { HUGE_PAGES, installDatabaseStep, installScriptedStep, OLD_SCHEMA, writeOldDatabase, writeUnbackupableDatabase } from "./helpers/upgrade-database.ts";
import { tempDir } from "./temp-root.mjs";

ensureNativeStateLockAddon();

const GIB = 1024n ** 3n;
const MIB = 1024n ** 2n;
const NODE = { command: process.execPath, env: {} };
const SHORTAGE = /There is not enough free disk space\. Mission Control needs [\d.]+ GiB to back up its database before upgrading, but only [\d.]+ [GM]iB is available\. Free up at least [\d.]+ GiB\./;

function home(t: test.TestContext, prefix = "upgrade-space-") {
  const path = realpathSync(tempDir(prefix));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

/** The production step, on the test's own Node instead of a packaged Electron. */
const onNode: typeof runDatabasePreparation = (options) => runDatabasePreparation({ ...options, runtime: NODE });

/** `openDb` in a process of its own, as the daemon of the installed build runs it. */
function openInDaemon(stateDirectory: string) {
  return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    `import { openDb } from ${JSON.stringify(new URL("../src/server/db.ts", import.meta.url).href)}; openDb().close();`],
  { encoding: "utf8", env: { ...process.env, MISSION_HOME: stateDirectory } });
}

function schemaOf(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return Number(db.prepare("PRAGMA user_version").get()!.user_version); } finally { db.close(); }
}

const backupsIn = (stateDirectory: string) => {
  const root = join(stateDirectory, "backups", "database");
  return existsSync(root) ? readdirSync(root).filter((name) => name.startsWith("pre-migration-")) : [];
};

test("a backup needs two copies and a tenth, with a floor for a small database", () => {
  assert.equal(backupMargin(100n * GIB), 10n * GIB);
  assert.equal(backupMargin(1n * MIB), 64n * MIB);
  assert.equal(backupWorkspaceBytes(10n * GIB), 21n * GIB);
  // The incident: 5.79 GB of database and 15.6 GB free was refused at three copies and fits now.
  const incident = 17_360_662_528n / 3n;
  assert.ok(backupWorkspaceBytes(incident) < 15_599_570_944n);
});

test("the sentence rounds the need up and the space down, so following it is always enough", () => {
  assert.equal(databaseSpaceSentence({ neededBytes: Number(12n * GIB + 1n), availableBytes: Number(11n * GIB + 1023n * MIB) }),
    "There is not enough free disk space. Mission Control needs 12.1 GiB to back up its database before upgrading, but only 11.9 GiB is available. Free up at least 1.1 MiB.");
  assert.match(databaseSpaceSentence({ neededBytes: Number(GIB), availableBytes: Number(2n * GIB) }),
    /^The disk filled up while .* It needs 1\.0 GiB of free disk space; 2\.0 GiB is available now\.$/);
});

test("the shortage is found behind the errors that name the failing step", () => {
  const shortage = new InsufficientBackupSpaceError(5n, 9n, "snapshot");
  assert.deepEqual(backupSpaceShortage(new Error("outer", { cause: new Error("middle", { cause: shortage }) })), { neededBytes: 9, availableBytes: 5 });
  assert.equal(backupSpaceShortage(new Error("disk is slow")), null);
});

test("a volume that fills during the copy is reported as a shortage; any other failure keeps its own reason", (t) => {
  const root = home(t);
  const db = new DatabaseSync(writeOldDatabase(root));
  t.after(() => db.close());
  const failWith = (message: string, errcode?: number) => Object.assign(new Error(message), errcode === undefined ? {} : { errcode });
  const capture = (free: bigint, failure: Error) => {
    let failed = false;
    // Enough at admission; then what is left once the copy has failed.
    return () => new DatabaseBackupService(db, { root: join(root, "backups"),
      availableBytes: () => failed ? free : 2n ** 40n,
      validate: () => { failed = true; throw failure; } }).capturePreMigration();
  };
  const io = failWith("disk I/O error", 10 | (3 << 8)); // SQLITE_IOERR_WRITE
  assert.throws(capture(0n, io), (error) => backupSpaceShortage(error) !== null);
  assert.throws(capture(2n ** 40n, io), (error: Error) => backupSpaceShortage(error) === null && /disk I\/O error/.test(error.message));
  // The space can be back by the time anyone looks, but SQLite and the system name a full disk.
  assert.throws(capture(2n ** 40n, failWith("database or disk is full", 13)), (error) => backupSpaceShortage(error) !== null);
  assert.throws(capture(2n ** 40n, Object.assign(new Error("no space"), { code: "ENOSPC" })), (error) => backupSpaceShortage(error) !== null);
  for (const other of [failWith("database disk image is malformed", 11), failWith("EACCES: permission denied")]) {
    assert.throws(capture(0n, other), (error: Error) => backupSpaceShortage(error) === null && error.message.includes(other.message),
      "a nearly full volume does not turn another failure into a shortage");
  }
  // A probe that fails while gathering the figures must not hide why the backup failed.
  const full = failWith("database or disk is full", 13);
  let failed = false;
  const unreadable = new DatabaseBackupService(db, { root: join(root, "backups"),
    availableBytes: () => { if (failed) throw new Error("statfs failed"); return 2n ** 40n; },
    validate: () => { failed = true; throw full; } });
  assert.throws(() => unreadable.capturePreMigration(), (error: Error) =>
    (error.cause as Error).cause === full && /^Pre-migration database backup failed: .*database or disk is full$/.test(error.message));
  assert.deepEqual(readdirSync(join(root, "backups")), [], "a failed capture leaves nothing behind");
});

test("the check refuses with both figures, writes nothing, and works while a daemon has the database open", async (t) => {
  const state = home(t);
  const bundle = join(home(t), "New.app");
  installDatabaseStep(bundle);
  const path = writeUnbackupableDatabase(state);
  const before = statSync(path, { bigint: true }).mtimeNs;
  const daemon = new DatabaseSync(path);
  t.after(() => daemon.close());
  assert.equal(daemon.prepare("PRAGMA page_count").get()!.page_count, HUGE_PAGES, "the fixture claims its size");
  const files = readdirSync(state).sort();
  const answer = await onNode({ bundle, stateDirectory: state, mode: "check" });
  assert.equal(answer.result, "refused");
  assert.match(answer.message!, SHORTAGE);
  assert.deepEqual(readdirSync(state).sort(), files);
  assert.equal(statSync(path, { bigint: true }).mtimeNs, before);
});

test("the step backs up without migrating, keeps the last daemon's lock record, and the daemon reuses that copy", async (t) => {
  const state = home(t);
  const bundle = join(home(t), "New.app");
  installDatabaseStep(bundle);
  const path = writeOldDatabase(state);
  const lock = JSON.stringify({ version: 1, generation: "the-previous-daemon" });
  writeFileSync(join(state, "daemon.lock"), lock, { mode: 0o600 });
  assert.deepEqual(await onNode({ bundle, stateDirectory: state, mode: "prepare" }), { result: "ready" });
  assert.equal(schemaOf(path), OLD_SCHEMA, "the previous build must still be able to open it");
  assert.equal(readFileSync(join(state, "daemon.lock"), "utf8").trim(), lock);
  const [copy, ...rest] = backupsIn(state);
  assert.ok(copy); assert.deepEqual(rest, []);

  const opened = openInDaemon(state);
  assert.equal(opened.status, 0, opened.stderr);
  assert.equal(schemaOf(path), CURRENT_DATABASE_SCHEMA_VERSION);
  assert.deepEqual(backupsIn(state), [copy], "no second copy was taken");
  assert.equal(existsSync(join(state, "database-prepared.json")), false);
});

test("a write after the step makes the daemon take its own backup", async (t) => {
  const state = home(t);
  const bundle = join(home(t), "New.app");
  installDatabaseStep(bundle);
  const path = writeOldDatabase(state);
  await onNode({ bundle, stateDirectory: state, mode: "prepare" });
  const [copy] = backupsIn(state);
  const previousBuild = new DatabaseSync(path);
  previousBuild.exec("INSERT INTO kept VALUES ('written after the copy')");
  previousBuild.close();
  const opened = openInDaemon(state);
  assert.equal(opened.status, 0, opened.stderr);
  const fresh = backupsIn(state).find((name) => name !== copy);
  assert.ok(fresh, "the stale copy was not trusted");
  const recovery = new DatabaseSync(join(state, "backups", "database", fresh), { readOnly: true });
  t.after(() => recovery.close());
  assert.equal(recovery.prepare("SELECT COUNT(*) AS n FROM kept").get()!.n, 2);
});

test("a backup that cannot be handed to the daemon is refused while the update can still roll back", async (t) => {
  const state = home(t);
  const bundle = join(home(t), "New.app");
  installDatabaseStep(bundle);
  const path = writeOldDatabase(state);
  const other = new DatabaseSync(path);
  t.after(() => other.close());
  other.exec("PRAGMA journal_mode=WAL; INSERT INTO kept VALUES ('not checkpointed'); BEGIN; SELECT * FROM kept;");
  other.prepare("SELECT COUNT(*) FROM kept").get(); // Holds a read of the write-ahead log.
  const answer = await onNode({ bundle, stateDirectory: state, mode: "prepare" });
  assert.equal(answer.result, "refused");
  assert.match(answer.message!, /Another program is still using the database\. Quit it, then install the update again\./);
  assert.equal(existsSync(join(state, "database-prepared.json")), false);
});

test("only the migration a prepared backup was taken for uses up its record", (t) => {
  const state = home(t);
  writeOldDatabase(state);
  const record = join(state, "database-prepared.json");
  writeFileSync(record, "{}");
  assert.equal(openInDaemon(state).status, 0);
  assert.equal(existsSync(record), false, "a migrating open clears it");
  writeFileSync(record, "{}");
  assert.equal(openInDaemon(state).status, 0);
  assert.equal(existsSync(record), true, "an open with nothing to migrate leaves it for the build it belongs to");
});

test("an update without room for the backup rolls back before the new build is installed", async (t) => {
  const f = inPlaceFixture(t, { prepareCandidate: installDatabaseStep });
  const path = writeUnbackupableDatabase(f.stateDirectory);
  const receipt = readFileSync(join(f.stateDirectory, "install-receipt.json"), "utf8");
  const stages: string[] = [];
  Object.assign(f.ports, {
    checkpoint: (stage: string) => { stages.push(stage); },
    prepareDatabase: migrationRuntimePorts({ port: 1, prepareDatabase: onNode } as never).prepareDatabase,
    launchTarget: async () => { throw new Error("the new build must never start"); },
  });
  const result = await runMigration(f.plan, f.ports);
  assert.equal(result.committed, false);
  assert.match(result.error ?? "", SHORTAGE);
  const outcome = JSON.parse(readFileSync(join(f.stateDirectory, "update-outcome.json"), "utf8"));
  assert.equal(outcome.result, "failure");
  assert.match(outcome.message, SHORTAGE);
  assert.match(outcome.message, /^The update did not commit\. .* The previous app and exact installation receipt were preserved\.$/);
  assert.ok(!stages.includes("target-staged"), stages.join(", "));
  assert.equal(readFileSync(join(f.stateDirectory, "install-receipt.json"), "utf8"), receipt);
  assert.match(readFileSync(join(f.app, "Contents/Resources/app/package.json"), "utf8"), /a{40}/, "the installed app is the previous one");
  assert.equal(schemaOf(path), OLD_SCHEMA);
  assert.deepEqual(backupsIn(f.stateDirectory), []);
  assert.equal(f.events.at(-1), "launch-source", "the previous app reopens");
});

test("a database step that dies without an answer also rolls back", async (t) => {
  const f = inPlaceFixture(t, { prepareCandidate: (bundle) => installScriptedStep(bundle, "console.error('Error: fixture crash'); process.exit(3);") });
  Object.assign(f.ports, { prepareDatabase: migrationRuntimePorts({ port: 1, prepareDatabase: onNode } as never).prepareDatabase });
  const result = await runMigration(f.plan, f.ports);
  assert.equal(result.committed, false);
  assert.match(result.error ?? "", /stopped before it finished \(code 3\)\. Error: fixture crash/);
});

test("a slow backup and a slow migration are waited for, and the service starts only after the commit", async (t) => {
  // Longer than every bound given to the runtime, so any clock on the backup would fail this.
  const f = inPlaceFixture(t, { prepareCandidate: (bundle) =>
    installScriptedStep(bundle, `setTimeout(() => console.log(JSON.stringify({missionDatabasePreparation: 1, result: "ready"})), 1500);`) });
  const events: string[] = [];
  const committed = () => JSON.parse(readFileSync(join(f.stateDirectory, "install-receipt.json"), "utf8")).installedCommit === "b".repeat(40);
  const runtime = migrationRuntimePorts({ port: 1, timeout: 50, prepareDatabase: (options: Parameters<typeof runDatabasePreparation>[0]) => onNode({ ...options, timeout: 50 }) } as never);
  Object.assign(f.ports, {
    prepareDatabase: async (plan: typeof f.plan) => { const began = Date.now(); await runtime.prepareDatabase!(plan); events.push(Date.now() - began >= 1400 ? "slow-backup" : "too-fast"); },
    suspendService: async () => ({ jobs: ["com.mission-control.daemon"], failures: [] }),
    stopService: async () => { throw new Error("nothing to stop"); },
    // The new daemon migrates as it starts, and may take longer than any launch check.
    resumeService: async () => { events.push(`service:${committed() ? "committed" : "uncommitted"}`); await new Promise((r) => setTimeout(r, 300)); return { ok: true, failures: [] }; },
  });
  const result = await runMigration(f.plan, f.ports);
  assert.equal(result.committed, true, result.error);
  assert.equal(result.error, undefined);
  assert.deepEqual(events, ["slow-backup", "service:committed"]);
  assert.deepEqual(f.events, [], "nothing was stopped or reopened");
});

test("a service that cannot start after the commit does not turn the update into a failure", async (t) => {
  const f = inPlaceFixture(t);
  const log: string[] = [];
  Object.assign(f.ports, { log: (line: string) => { log.push(line); },
    suspendService: async () => ({ jobs: ["com.mission-control.daemon"], failures: [] }),
    resumeService: async () => { throw new Error("launchctl failed"); } });
  const result = await runMigration(f.plan, f.ports);
  assert.equal(result.committed, true);
  assert.equal(result.error, undefined);
  assert.match(log.join("\n"), /could not start the background service: launchctl failed/);
});

test("a check that runs out of time is no answer, and a build without the step is said to be one", async (t) => {
  const bundle = join(home(t), "New.app");
  assert.deepEqual(await onNode({ bundle, stateDirectory: home(t), mode: "check" }), { result: "unsupported" });
  installScriptedStep(bundle, "setTimeout(() => {}, 60_000);");
  const answer = await onNode({ bundle, stateDirectory: home(t), mode: "check", timeout: 200 });
  assert.deepEqual(answer, { result: "unknown", message: "The database check did not finish in time." });
});

test("launched by an older helper, the new build refuses a shortage before it confirms readiness", async (t) => {
  const f = inPlaceFixture(t, { prepareCandidate: installDatabaseStep });
  f.ports.waitForReady = async () => { throw Object.assign(new Error("crash"), { migrationCrash: true }); };
  await assert.rejects(runMigration(f.plan, f.ports), /crash/);
  assert.equal(readMigrationJournal(f.stateDirectory)?.stage, "target-staged");
  writeUnbackupableDatabase(f.stateDirectory);
  await assert.rejects(migrationStartupGate({ stateDirectory: f.stateDirectory, runningBundle: f.plan.target, nonce: f.plan.nonce, port: 1, timeout: 300,
    verifyAssets: () => {}, checkDatabase: onNode }), (error: Error) => SHORTAGE.test(error.message));
  assert.equal(existsSync(join(f.stateDirectory, MIGRATION_ACK)), false, "without the confirmation that helper rolls back");
});

test("a daemon that cannot back up says so on the startup page, and withdraws it once it can", (t) => {
  const state = home(t);
  const path = writeUnbackupableDatabase(state);
  const began = Date.now();
  const refused = openInDaemon(state);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Insufficient backup workspace for snapshot/);
  assert.equal(schemaOf(path), OLD_SCHEMA);
  const problem = readDatabaseStartupProblem(state, began);
  assert.equal(problem?.title, "Not enough disk space to finish upgrading");
  assert.match(problem!.description, SHORTAGE);
  assert.equal(readDatabaseStartupProblem(state, Date.now() + 1), null, "an earlier run's report is not this one's");
  const page = startupPage(problem!);
  assert.match(page, /role="alert"><h1>Not enough disk space to finish upgrading<\/h1><p>There is not enough free disk space\./);
  assert.match(page, /Retry now/);
  assert.match(startupPage({ title: "<b>", description: "<script>" }), /<h1>&lt;b&gt;<\/h1><p>&lt;script&gt;<\/p>/);

  rmSync(path);
  writeOldDatabase(state);
  const opened = openInDaemon(state);
  assert.equal(opened.status, 0, opened.stderr);
  assert.equal(readDatabaseStartupProblem(state, began), null);
});

test("an unreadable startup report is ignored", (t) => {
  const state = home(t);
  assert.equal(readDatabaseStartupProblem(state, 0), null);
  writeFileSync(join(state, "database-startup-failure.json"), "{");
  assert.equal(readDatabaseStartupProblem(state, 0), null);
  rmSync(join(state, "database-startup-failure.json"));
  mkdirSync(join(state, "database-startup-failure.json"));
  assert.equal(readDatabaseStartupProblem(state, 0), null);
});
