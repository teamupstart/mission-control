import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createV2Fixture, type V2Fixture } from "./helpers/workflow-v2.ts";
import { tempDir } from "./temp-root.mjs";

// The daemon goes away in the middle of a Command, with real processes: nothing of the Command is
// left, it runs again, and the restart uses none of the runs it is allowed.

const home = tempDir("mission-workflow-v2-command-recovery-");
process.env.MISSION_HOME = home;
const { closeDb, openDb } = await import("../src/server/db.ts");
const { V2Processes } = await import("../src/server/workflows-v2/processes.ts");
const { ReviewCheckouts, V2_CHECKOUTS_DIR } = await import("../src/server/workflows-v2/review-checkouts.ts");

const daemons: ChildProcess[] = [];
after(async () => {
  for (const daemon of daemons) daemon.kill("SIGKILL");
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

/** The first time it waits for ever, with a server it started in the background. Then it passes. */
const HANGS_ONCE = ["sh", "-c", "echo ran >> ran.log; test -f pids && { echo fine; exit 0; }; sleep 300 & echo $$ $! > pids; wait"];

const until = async (what: string, ready: () => boolean): Promise<void> => {
  for (let tries = 0; tries < 800; tries += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`waited for ${what}`);
};
const pidsOf = async (repo: string): Promise<number[]> => {
  const file = join(repo, "pids");
  const read = (): number[] => (existsSync(file) ? readFileSync(file, "utf8").trim().split(" ").map(Number).filter((pid) => pid > 0) : []);
  await until("the Command", () => read().length === 2);
  return read();
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const ran = (repo: string): number => readFileSync(join(repo, "ran.log"), "utf8").split("\n").length - 1;
const command = (f: V2Fixture) => [f.row("test").outcome, f.row("test").exitCode, f.row("test").process, f.row("test").note, f.judges.open];

/** Another process is the daemon, and gets killed in the middle of the Command. */
async function killedDaemon(watcherToo: boolean) {
  const daemon = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./helpers/workflow-v2-daemon.ts", import.meta.url)), home, JSON.stringify(HANGS_ONCE)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  daemons.push(daemon);
  const resume = JSON.parse(await new Promise<string>((resolve) => createInterface({ input: daemon.stdout! }).once("line", resolve))) as { id: string; repo: string };
  const pids = await pidsOf(resume.repo);
  assert.deepEqual(pids.map(alive), [true, true]);
  if (watcherToo) {
    // Held first, so the daemon can't write down that the Command ended.
    daemon.kill("SIGSTOP");
    const { process: recorded } = openDb().prepare("SELECT process_json AS process FROM workflow2_results WHERE process_json IS NOT NULL").get() as { process: string };
    process.kill((JSON.parse(recorded) as { pid: number }).pid, "SIGKILL");
  }
  const gone = new Promise((resolve) => daemon.once("exit", resolve));
  daemon.kill("SIGKILL");
  await gone;
  return { resume, pids };
}

test("the daemon is killed: no process is left, the Command runs again, and that uses no allowed run", async () => {
  const { resume, pids } = await killedDaemon(false);
  const f = await createV2Fixture({ stages: [[{ id: "test", kind: "check", slot: "test" }], ["Ann"]], resume });
  await f.pass(0);
  await f.commandsDone();
  assert.deepEqual(command(f), ["passed", 0, null, null, ["Ann"]], "one run is allowed, and the restart left it");
  assert.equal(ran(resume.repo), 2);
  assert.deepEqual(pids.map(alive), [false, false]);
  assert.deepEqual([f.run().round, f.store.allRuns().length], [1, 1]);
  await f.stop();
});

test("what watches the Command is killed too: nobody can say whose the processes are, so it runs beside them after the tries", async () => {
  const { resume, pids } = await killedDaemon(true);
  process.env.MISSION_WORKFLOWS_V2_TIME_SCALE = "0.001";
  try {
    const f = await createV2Fixture({ stages: [[{ id: "test", kind: "check", slot: "test" }], ["Ann"]], resume });
    await f.pass(0);
    await f.commandsDone();
    assert.deepEqual(command(f).slice(0, 2), ["passed", 0]);
    assert.match(f.row("test").note!, /still running after two minutes of tries to end it, so this Command ran beside it/);
    assert.deepEqual(f.judges.open, ["Ann"]);
    await f.stop();
  } finally {
    delete process.env.MISSION_WORKFLOWS_V2_TIME_SCALE;
    for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
  }
});

test("a daemon that stops in order ends its Commands first, and the next one runs them again", async () => {
  const f = await createV2Fixture({ stages: [[{ id: "test", kind: "check", slot: "test" }], ["Ann"]] });
  f.setCommand("test", HANGS_ONCE, { maxRuns: 1 });
  writeFileSync(join(f.repo, "app.txt"), "two\n");
  f.bind();
  await f.submit();
  const pids = await pidsOf(f.repo);
  await f.v2.stop();
  assert.deepEqual(pids.map(alive), [false, false], "before the daemon is gone");
  assert.deepEqual([f.row("test").state, f.row("test").process], ["running", null], "nothing says that it ended");
  await f.restart(true);
  await f.pass(0);
  await f.commandsDone();
  assert.deepEqual(command(f), ["passed", 0, null, null, ["Ann"]]);
  assert.equal(ran(f.repo), 2);
});

test("what a finished run's Command left behind is ended when the daemon starts", async () => {
  const f = await createV2Fixture({ stages: [["Ann"]] });
  f.bind();
  writeFileSync(join(f.repo, "app.txt"), "two\n");
  await f.submit();
  f.judges.pass("Ann");
  const row = f.row("Ann");
  let asked = 0;
  const processes = new V2Processes(f.store, async () => (++asked < 3 ? "unknown" : "empty"));
  process.env.MISSION_WORKFLOWS_V2_TIME_SCALE = "0.001";
  try {
    f.store.results.update(row.id, { process: { pid: 1, startTimeTicks: "1" } });
    processes.endLeftovers();
    await until("the end of it", () => f.row("Ann").process === null);
    assert.equal(asked, 3, "it is tried until it is certain");

    const stuck = new V2Processes(f.store, async () => "unknown");
    f.store.results.update(row.id, { process: { pid: 1, startTimeTicks: "1" } });
    assert.equal(await stuck.gone(row.id), false, "it gives up in the end, so nothing waits for ever");
    f.store.results.update(row.id, { process: null });
  } finally {
    delete process.env.MISSION_WORKFLOWS_V2_TIME_SCALE;
  }
});

test("a review checkout that a daemon left is removed at the next start", async () => {
  const f = await createV2Fixture();
  const left = join(V2_CHECKOUTS_DIR, "row-nobody-has-repo-01");
  mkdirSync(left, { recursive: true });
  writeFileSync(join(left, "file.txt"), "left");
  await f.restart(true);
  await until("the sweep", () => readdirSync(dirname(left)).length === 0);
});

test("a review checkout stays while the process that used it may still run, and goes once that is over", async () => {
  const f = await createV2Fixture({ stages: [["Ann"]] });
  writeFileSync(join(f.repo, "app.txt"), "two\n");
  f.bind();
  await f.submit();
  f.judges.pass("Ann");
  const row = f.row("Ann");
  const folder = join(home, "review-checkouts");
  const left = join(folder, `${row.id}-repo-01`);
  mkdirSync(left, { recursive: true });
  f.store.results.update(row.id, { process: { pid: 1, startTimeTicks: "1" } });
  const checkouts = new ReviewCheckouts(folder);
  process.env.MISSION_WORKFLOWS_V2_TIME_SCALE = "0.001";
  try {
    await checkouts.sweep(f.store, new V2Processes(f.store, async () => "unknown"));
    assert.equal(existsSync(left), true, "nobody could say that its process is gone");

    const stopping = new V2Processes(f.store, async () => "unknown");
    const sweeping = checkouts.sweep(f.store, stopping);
    await stopping.stop();
    await sweeping;
    assert.equal(existsSync(left), true, "nor when Mission Control stops in the middle of asking");

    await checkouts.sweep(f.store, new V2Processes(f.store, async () => "empty"));
    assert.equal(existsSync(left), false);
  } finally {
    delete process.env.MISSION_WORKFLOWS_V2_TIME_SCALE;
    f.store.results.update(row.id, { process: null });
  }
});
