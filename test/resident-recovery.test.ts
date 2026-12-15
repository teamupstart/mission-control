import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkTask } from "./helpers/session-fixture.ts";
import { openDb } from "../src/server/db.ts";
import { managedEpisode } from "../src/server/managed-episodes.ts";
import { ResidentRecovery, residentReplacementRequest, type ResidentRecoveryDeps } from "../src/server/residents/recovery.ts";
import type { StoredResidentRun } from "../src/server/residents/store.ts";
import { residentRecoveryRequestId, residentRestartRequestId, type LaunchResident } from "../src/shared/residents.ts";
import type { EndManagedEpisode } from "../src/shared/protocol.ts";
import type { Task } from "../src/shared/types.ts";

// What is at stake: a resident ships nothing, so an unexpected exit must never leave it parked in
// Session history waiting for a person. Recovery reopens it in place when the old runtime is
// provably gone, relaunches it otherwise, and never touches an end somebody asked for.

beforeEach(() => {
  openDb().exec("DELETE FROM managed_episodes; DELETE FROM resident_runs;");
});

const SESSION = "sdk:resident-a";
const EPISODE = "episode-a";

function seedEpisode(state = "recoverable"): void {
  openDb().prepare(`INSERT INTO managed_episodes(id,session_id,task_id,source,name,grants,attachments,provenance,state)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(EPISODE, SESSION, "task-a",
    JSON.stringify({ id: SESSION, agent: "claude", agentSessionId: "conversation-a", cwd: "/wt/a", runtime: "sdk" }),
    "Sidekick", "[]", "[]", "task", state);
}

function run(over: Partial<StoredResidentRun["run"]> = {}): StoredResidentRun {
  return {
    run: { id: "run-a", profileId: "profile-a", taskId: "task-a", launchState: "launched", endedAt: null,
      runInstructions: "watch the queue", ...over } as StoredResidentRun["run"],
    launchInput: null,
  };
}

const residentTask = (over: Partial<Task> = {}): Task =>
  mkTask({ id: "task-a", kind: "resident", status: "running", sessionId: SESSION, workspaceKind: "resident-workspace",
    repoRoot: "/state/residents/runs/run-a/workspace", ...over });

interface Recorded {
  reopened: string[];
  launched: Array<{ profileId: string; input: LaunchResident }>;
  completed: Array<{ id: string; expected: EndManagedEpisode }>;
  settled: string[];
  logs: string[];
}

function recovery({ task: taskOverride, unexpected, ...over }: Partial<Omit<ResidentRecoveryDeps, "task">> & { task?: Task; unexpected?: boolean } = {}) {
  const recorded: Recorded = { reopened: [], launched: [], completed: [], settled: [], logs: [] };
  const task = taskOverride ?? residentTask();
  const subject = new ResidentRecovery({
    task: (id) => (id === task.id ? task : undefined),
    sessionActive: () => false,
    endedUnexpectedly: () => unexpected ?? true,
    settleUnexpectedEnd: (id) => { recorded.settled.push(id); },
    departureBlocker: async () => null,
    reopen: async (id) => { recorded.reopened.push(id); },
    complete: async (id, expected) => {
      recorded.completed.push({ id, expected });
      openDb().prepare("UPDATE managed_episodes SET state='ending', disposition=? WHERE id=?").run(expected.expectedDisposition, id);
      return { ok: true };
    },
    launch: async (profileId, input) => {
      recorded.launched.push({ profileId, input });
      return { ok: true, status: 202, result: { state: "pending" } } as never;
    },
    openRuns: () => [run()],
    episodeForTask: () => managedEpisode(EPISODE),
    log: (message) => { recorded.logs.push(message); },
    departureRetryMs: 1,
    ...over,
  });
  return { subject, recorded };
}

test("a recoverable resident whose old runtime is gone reopens in place and is not relaunched", async () => {
  seedEpisode();
  const { subject, recorded } = recovery();
  await subject.recover();
  assert.deepEqual(recorded.reopened, [SESSION]);
  assert.deepEqual(recorded.launched, []);
  assert.deepEqual(recorded.completed, []);
  assert.equal(managedEpisode(EPISODE)?.state, "live", "the reopen claimed the episode back to live");
});

test("a reopen that fails relaunches the profile once and completes the old episode without shipping", async () => {
  seedEpisode();
  const repoTask = residentTask({ workspaceKind: null, repoRoot: "/repos/a", provider: "git", worktreePath: "/wt/a",
    extraRepos: [{ repoRoot: "/repos/b", worktreePath: "/wt/b" }] as Task["extraRepos"] });
  const { subject, recorded } = recovery({
    task: repoTask,
    reopen: async () => { throw new Error("its MCP server mcp-gateway needs a login"); },
  });
  await subject.recover();
  assert.equal(recorded.launched.length, 1, recorded.logs.join("\n"));
  assert.equal(recorded.launched[0]!.profileId, "profile-a");
  assert.deepEqual(recorded.launched[0]!.input, {
    repoRoot: "/repos/a", additionalRepoRoots: ["/repos/b"], instructions: "watch the queue",
    requestId: residentRecoveryRequestId("run-a"),
  });
  assert.deepEqual(recorded.completed, [{ id: EPISODE, expected: {
    expectedSessionId: SESSION, expectedTaskId: "task-a", expectedDisposition: "Ended without shipping",
  } }]);
  assert.deepEqual(recorded.settled, [SESSION]);
  assert.match(recorded.logs.join("\n"), /could not be reopened: its MCP server mcp-gateway needs a login/);
});

/** Let every pending promise chain run, so a fired timer's scan finishes before asserting. */
async function settled(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

test("unconfirmed departure waits until a deadline from the first check, then relaunches instead of reopening", async () => {
  seedEpisode();
  const scans: string[][] = [];
  let checks = 0;
  let now = 1_000_000;
  const { subject, recorded } = recovery({
    now: () => now,
    departureWaitMs: 60_000,
    departureRetryMs: 3_600_000,
    afterScan: waiting => scans.push([...waiting]),
    departureBlocker: async () => { checks++; return "Original runtime departure is unconfirmed"; },
  });
  await subject.recover();
  now += 59_999;
  await subject.recover();
  assert.equal(checks, 2);
  assert.deepEqual(recorded.launched, [], "still inside the wait");
  now += 1;
  await subject.recover();
  subject.stop();
  assert.equal(checks, 3);
  assert.deepEqual(scans, [["task-a"], ["task-a"], []], "only scheduled departure retries keep startup reviews open");
  assert.deepEqual(recorded.reopened, [], "never reopened while the old runtime might still be there");
  assert.equal(recorded.launched.length, 1, "the deadline, not a number of scans, ends the wait");
  assert.equal(recorded.completed.length, 1);
});

test("a failed departure check keeps startup reviews through the next retry", async (t) => {
  seedEpisode();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const scans: string[][] = [];
  let checks = 0;
  const { subject, recorded } = recovery({
    departureRetryMs: 15_000,
    departureBlocker: async () => {
      checks++;
      if (checks === 1) return "departure unconfirmed";
      if (checks === 2) throw new Error("process record unavailable");
      return null;
    },
    afterScan: waiting => scans.push([...waiting]),
  });
  t.after(() => subject.stop());
  await subject.recover();
  t.mock.timers.tick(15_000);
  await settled();
  assert.deepEqual(scans, [["task-a"], ["task-a"]]);
  assert.deepEqual(recorded.reopened, []);
  t.mock.timers.tick(15_000);
  await settled();
  assert.deepEqual(recorded.reopened, [SESSION]);
  assert.deepEqual(scans, [["task-a"], ["task-a"], []]);
  assert.deepEqual(recorded.launched, []);
});

test("a failed recovery lookup protects only the affected task and retries it", async (t) => {
  seedEpisode();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scans: string[][] = [];
  let failing = true;
  const { subject, recorded } = recovery({
    openRuns: () => [run(), run({ id: "other-run", taskId: "other-task" })],
    episodeForTask: () => {
      if (failing) throw new Error("database unavailable");
      return managedEpisode(EPISODE);
    },
    departureRetryMs: 15_000,
    afterScan: waiting => scans.push([...waiting]),
  });
  t.after(() => subject.stop());
  await subject.recover();
  assert.deepEqual(scans, [["task-a"]]);
  failing = false;
  t.mock.timers.tick(15_000);
  await settled();
  assert.deepEqual(scans, [["task-a"], []]);
  assert.deepEqual(recorded.reopened, [SESSION]);
});

test("many scans while departure is unconfirmed neither spend the wait nor stack retry timers", async (t) => {
  seedEpisode();
  let checks = 0;
  let now = 1_000_000;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { subject, recorded } = recovery({
    now: () => now,
    departureWaitMs: 60_000,
    departureRetryMs: 15_000,
    departureBlocker: async () => { checks++; return "Original runtime departure is unconfirmed"; },
  });
  // A reboot, then every other session in the fleet leaving: each one is a scan.
  for (let i = 0; i < 10; i++) await subject.recover();
  assert.equal(checks, 10);
  assert.deepEqual(recorded.launched, [], "ten scans in the same instant are still inside the wait");
  // One timer for the run, however many scans armed it: one more check when it fires.
  now += 15_000;
  t.mock.timers.tick(15_000);
  await settled();
  assert.equal(checks, 11, "exactly one retry timer fired");
  assert.deepEqual(recorded.launched, []);
  // Departure is proven before the deadline: the resident is reopened, not relaunched.
  now += 15_000;
  const proven = recovery({ now: () => now, departureBlocker: async () => null });
  subject.stop();
  await proven.subject.recover();
  assert.deepEqual(proven.recorded.reopened, [SESSION]);
  assert.deepEqual(proven.recorded.launched, []);
  t.mock.timers.reset();
});

test("a resident that keeps going away after its reopens is left in Session history, not looped or relaunched", async () => {
  let now = 1_000_000;
  const { subject, recorded } = recovery({ now: () => now, reopenLimit: 3, reopenWindowMs: 600_000 });
  for (let reopen = 1; reopen <= 3; reopen++) {
    openDb().exec("DELETE FROM managed_episodes;");
    seedEpisode();
    await subject.recover();
    assert.equal(recorded.reopened.length, reopen);
    now += 60_000;
  }
  // Gone again a fourth time within ten minutes.
  openDb().exec("DELETE FROM managed_episodes;");
  seedEpisode();
  await subject.recover();
  assert.equal(recorded.reopened.length, 3, "not reopened again");
  assert.deepEqual(recorded.launched, [], "not relaunched either: a relaunch would flap the same way");
  assert.deepEqual(recorded.completed, []);
  assert.equal(managedEpisode(EPISODE)?.state, "recoverable", "the operator gets the Session history card");
  assert.deepEqual(recorded.settled, [SESSION], "and its mark is cleared, so it is not retried");
  assert.match(recorded.logs.join("\n"), /kept exiting after 3 reopens in 10 minutes; left in Session history/);
});

test("reopens older than the window no longer count toward the limit", async () => {
  let now = 1_000_000;
  const { subject, recorded } = recovery({ now: () => now, reopenLimit: 2, reopenWindowMs: 600_000 });
  for (let reopen = 0; reopen < 3; reopen++) {
    openDb().exec("DELETE FROM managed_episodes;");
    seedEpisode();
    await subject.recover();
    now += 400_000;
  }
  assert.equal(recorded.reopened.length, 3, "each reopen is more than ten minutes after the one before it");
  assert.deepEqual(recorded.settled, []);
});

for (const [why, over] of [
  ["an end somebody asked for", { unexpected: false }],
  ["a hibernated task", { task: residentTask({ status: "hibernated" }) }],
  ["a non-resident task", { task: residentTask({ kind: "ship" }) }],
  ["a session already running again", { sessionActive: () => true }],
] as const) {
  test(`recovery leaves ${why} alone`, async () => {
    seedEpisode();
    const { subject, recorded } = recovery(over);
    await subject.recover();
    assert.deepEqual(recorded.reopened, []);
    assert.deepEqual(recorded.launched, []);
    assert.deepEqual(recorded.completed, []);
    assert.equal(managedEpisode(EPISODE)?.state, "recoverable");
  });
}

test("recovery leaves a live or already-ended episode and an ended run alone", async () => {
  seedEpisode("live");
  const live = recovery();
  await live.subject.recover();
  assert.deepEqual([live.recorded.reopened, live.recorded.launched], [[], []]);

  openDb().exec("DELETE FROM managed_episodes;");
  seedEpisode();
  const ended = recovery({ openRuns: () => [run({ endedAt: 5 })] });
  await ended.subject.recover();
  assert.deepEqual([ended.recorded.reopened, ended.recorded.launched], [[], []]);
});

test("a replacement reserved before an interruption only completes the old episode", async () => {
  seedEpisode();
  openDb().prepare(`INSERT INTO resident_runs(id,profile_id,profile_revision,task_id,launch_request_id,launch_input,
    launch_state,persona_snapshot,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run("run-b", "profile-a", 1, "task-b", residentRecoveryRequestId("run-a"), "{}", "launched", "{}", Date.now());
  const { subject, recorded } = recovery();
  await subject.recover();
  assert.deepEqual(recorded.reopened, [], "never a second resident beside the replacement");
  assert.deepEqual(recorded.launched, []);
  assert.equal(recorded.completed.length, 1);
});

test("a relaunch refused before any run is reserved leaves the episode for the operator", async () => {
  seedEpisode();
  const { subject, recorded } = recovery({
    reopen: async () => { throw new Error("conversation gone"); },
    launch: async (profileId, input) => {
      recorded.launched.push({ profileId, input });
      return { ok: false, status: 404, code: "not_found", error: "No such resident profile." };
    },
  });
  await subject.recover();
  assert.equal(recorded.launched.length, 1);
  assert.deepEqual(recorded.completed, []);
  assert.equal(managedEpisode(EPISODE)?.state, "recoverable", "handed back for Session history");
  assert.deepEqual(recorded.settled, [SESSION], "not retried on every session that leaves");
  assert.match(recorded.logs.join("\n"), /could not be relaunched: No such resident profile/);
});

test("Restart on new profile and recovery build the same replacement request", () => {
  const task = residentTask({ workspaceKind: null, repoRoot: "/repos/a", provider: "git", worktreePath: "/wt/a" });
  const stored = run().run;
  assert.deepEqual(residentReplacementRequest(task, stored, residentRestartRequestId("run-a")), {
    repoRoot: "/repos/a", instructions: "watch the queue", requestId: "resident-restart:run-a",
  });
  assert.deepEqual(residentReplacementRequest(residentTask(), stored, "x"), { repoRoot: null, instructions: "watch the queue", requestId: "x" });
});

test("overlapping recovery calls never handle one run twice", async () => {
  seedEpisode();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { subject, recorded } = recovery({ departureBlocker: async () => { await gate; return null; } });
  const first = subject.recover();
  const second = subject.recover();
  release();
  await Promise.all([first, second]);
  assert.deepEqual(recorded.reopened, [SESSION]);
});


test("the session-control grant is rewatched only after a successful reopen, never on the relaunch path", async () => {
  seedEpisode();
  const order: string[] = [];
  const reopened = recovery({
    reopen: async (id) => { order.push(`reopen ${id}`); },
    afterReopen: (runId) => { order.push(`afterReopen ${runId}`); },
  });
  await reopened.subject.recover();
  assert.deepEqual(order, [`reopen ${SESSION}`, "afterReopen run-a"], "after the session is registered again, not before");

  openDb().exec("DELETE FROM managed_episodes;");
  seedEpisode();
  const relaunchOrder: string[] = [];
  const relaunched = recovery({
    reopen: async () => { relaunchOrder.push("reopen"); throw new Error("conversation gone"); },
    afterReopen: (runId) => { relaunchOrder.push(`afterReopen ${runId}`); },
  });
  await relaunched.subject.recover();
  assert.deepEqual(relaunchOrder, ["reopen"], "a relaunch never carries the old run's grant");
  assert.equal(relaunched.recorded.launched.length, 1);
});

test("a grant that cannot be restored does not undo a reopen or trigger a relaunch", async () => {
  seedEpisode();
  const { subject, recorded } = recovery({ afterReopen: () => { throw new Error("grant refused"); } });
  await subject.recover();
  assert.deepEqual(recorded.reopened, [SESSION]);
  assert.deepEqual(recorded.launched, []);
  assert.deepEqual(recorded.completed, []);
  assert.equal(managedEpisode(EPISODE)?.state, "live");
  assert.match(recorded.logs.join("\n"), /session control was not restored: grant refused/);
});

for (const [action, takeover] of [
  ["Complete", "UPDATE managed_episodes SET state='ending', disposition='Ended without shipping' WHERE id=?"],
  ["history Resume", "UPDATE managed_episodes SET receipt='resume-lease', claim_state='unsubmitted' WHERE id=?"],
] as const) {
  for (const departure of ["proven", "never proven"] as const) {
    test(`an operator's ${action} during the departure check is never followed by a relaunch (departure ${departure})`, async () => {
      seedEpisode();
      let now = 1_000_000;
      const { subject, recorded } = recovery({
        now: () => now,
        departureWaitMs: 0,
        departureBlocker: async () => {
          // The operator acts while recovery awaits the departure proof.
          openDb().prepare(takeover).run(EPISODE);
          now += 1;
          return departure === "proven" ? null : "Original runtime departure is unconfirmed";
        },
      });
      await subject.recover();
      assert.deepEqual(recorded.reopened, [], "the episode is the operator's now");
      assert.deepEqual(recorded.launched, [], "no replacement beside or after a deliberate end");
      assert.deepEqual(recorded.completed, []);
      assert.deepEqual(recorded.settled, [SESSION]);
    });
  }
}

test("stopping during an in-flight scan reopens and launches nothing, and waits for the scan", async () => {
  seedEpisode();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { subject, recorded } = recovery({ departureBlocker: async () => { await gate; return null; } });
  const scan = subject.recover();
  let stopped = false;
  const stopping = subject.stop().then(() => { stopped = true; });
  await settled();
  assert.equal(stopped, false, "stop waits for the scan already under way");
  release();
  await Promise.all([scan, stopping]);
  assert.equal(stopped, true);
  assert.deepEqual(recorded.reopened, []);
  assert.deepEqual(recorded.launched, []);
  assert.equal(managedEpisode(EPISODE)?.state, "recoverable", "left for the next start");
  assert.deepEqual(recorded.settled, [], "its mark is kept, so the next start recovers it");
});
