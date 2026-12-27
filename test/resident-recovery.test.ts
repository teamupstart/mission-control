import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkTask } from "./helpers/session-fixture.ts";
import { seedResidentRun } from "./helpers/system-resident-run.ts";
import { openDb, upsertTask } from "../src/server/db.ts";
import { episodeHistory, managedEpisode } from "../src/server/managed-episodes.ts";
import { ResidentRecovery, residentReplacementRequest, type ResidentRecoveryDeps } from "../src/server/residents/recovery.ts";
import { endResidentRun, listRecoverableResidentRuns, type StoredResidentRun } from "../src/server/residents/store.ts";
import { residentRecoveryRequestId, residentRestartRequestId, type LaunchResident } from "../src/shared/residents.ts";
import type { EndManagedEpisode } from "../src/shared/protocol.ts";
import type { Task } from "../src/shared/types.ts";

// What is at stake: a resident ships nothing, so an unexpected exit must never leave it parked in
// Session history waiting for a person. Recovery reopens it in place when the old runtime is
// provably gone, relaunches it otherwise, and ends it with the reason when neither works. An end
// somebody asked for is never undone, and nothing is ended while recovery is still pending.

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
    sharedInstructions: "",
  };
}

const residentTask = (over: Partial<Task> = {}): Task =>
  mkTask({ id: "task-a", kind: "resident", status: "running", sessionId: SESSION, workspaceKind: "resident-workspace",
    repoRoot: "/state/residents/runs/run-a/workspace", ...over });

interface Recorded {
  reopened: string[];
  launched: Array<{ profileId: string; input: LaunchResident }>;
  completed: Array<{ id: string; expected: EndManagedEpisode; reason?: string }>;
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
    complete: async (id, expected, reason) => {
      recorded.completed.push({ id, expected, ...(reason ? { reason } : {}) });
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

test("a lost session whose episode was never marked as departed is still recovered; one that ended without a mark is left alone", async () => {
  seedEpisode("live");
  const quiet = recovery({ unexpected: false });
  await quiet.subject.recover();
  assert.equal(managedEpisode(EPISODE)?.state, "live");
  assert.deepEqual([quiet.recorded.reopened, quiet.recorded.completed], [[], []]);

  const { subject, recorded } = recovery();
  await subject.recover();
  assert.deepEqual(recorded.reopened, [SESSION]);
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

const ENDED = { expectedSessionId: SESSION, expectedTaskId: "task-a", expectedDisposition: "Ended without shipping" } as const;

test("a resident that keeps going away after its reopens is ended with the reason, not looped or relaunched", async () => {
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
  assert.deepEqual(recorded.completed, [{ id: EPISODE, expected: ENDED, reason: "it kept exiting after 3 reopens in 10 minutes" }]);
  assert.deepEqual(recorded.settled, [SESSION], "and its mark is cleared, so it is not retried");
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

test("recovery leaves a running session or an already-ended episode alone", async () => {
  seedEpisode("live");
  const live = recovery({ sessionActive: () => true });
  await live.subject.recover();
  assert.deepEqual([live.recorded.reopened, live.recorded.launched], [[], []]);

  openDb().exec("DELETE FROM managed_episodes;");
  seedEpisode();
  openDb().prepare("UPDATE managed_episodes SET state='ended', disposition='Ended without shipping' WHERE id=?").run(EPISODE);
  const ended = recovery();
  await ended.subject.recover();
  assert.deepEqual([ended.recorded.reopened, ended.recorded.launched, ended.recorded.completed], [[], [], []]);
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

test("an end somebody asked for is completed, never reopened or relaunched", async () => {
  seedEpisode();
  const { subject, recorded } = recovery({ unexpected: false });
  await subject.recover();
  assert.deepEqual([recorded.reopened, recorded.launched], [[], []]);
  assert.deepEqual(recorded.completed, [{ id: EPISODE, expected: ENDED, reason: "its session had already ended" }]);
});

test("a run already replaced on a new profile has its lost session completed, not relaunched beside the replacement", async () => {
  seedEpisode();
  const { subject, recorded } = recovery({ openRuns: () => [run({ endedAt: 5 })] });
  await subject.recover();
  assert.deepEqual([recorded.reopened, recorded.launched], [[], []]);
  assert.deepEqual(recorded.completed, [{ id: EPISODE, expected: ENDED, reason: "its run had already ended" }]);
});

test("a deferred resume is still owed: it reopens rather than being ended", async () => {
  seedEpisode();
  const { subject, recorded } = recovery({ unexpected: false, resumeDeferred: () => true });
  await subject.recover();
  assert.deepEqual(recorded.reopened, [SESSION]);
  assert.deepEqual(recorded.completed, []);
});

test("a deferred resume that fails to reopen is retried until it succeeds, never relaunched", async (t) => {
  seedEpisode();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const scans: string[][] = [];
  let blocker: string | null = "not proven";
  let held = true;
  let owed = true;
  let attempts = 0;
  const { subject, recorded } = recovery({
    unexpected: false, resumeDeferred: () => owed, departureWaitMs: 60_000, departureRetryMs: 15_000,
    departureBlocker: async () => blocker,
    afterScan: waiting => scans.push([...waiting]),
    reopen: async () => { attempts++; if (held) throw new Error("its MCP server could not be checked"); owed = false; },
  });
  t.after(() => subject.stop());
  await subject.recover();
  // Past the wait after which a crashed resident is relaunched without proof.
  for (let i = 0; i < 6; i++) { t.mock.timers.tick(15_000); await settled(); }
  assert.equal(attempts, 0);
  blocker = null;
  t.mock.timers.tick(15_000);
  await settled();
  assert.equal(attempts, 1);
  assert.equal(managedEpisode(EPISODE)?.state, "recoverable");
  held = false;
  t.mock.timers.tick(60_000);
  await settled();
  assert.equal(attempts, 2);
  assert.equal(managedEpisode(EPISODE)?.state, "live");
  assert.deepEqual([recorded.launched, recorded.completed, recorded.settled], [[], [], []]);
  assert.deepEqual(scans.at(-1), []);
  assert.ok(scans.slice(0, -1).every((waiting) => waiting[0] === "task-a"), "its pending questions are kept meanwhile");
});

test("a deferred resume that is refused after all is relaunched", async () => {
  seedEpisode();
  let owed = true;
  const { subject, recorded } = recovery({ unexpected: false, resumeDeferred: () => owed,
    reopen: async () => { owed = false; throw new Error("conversation gone"); } });
  await subject.recover();
  assert.equal(recorded.launched.length, 1);
  assert.deepEqual(recorded.completed, [{ id: EPISODE, expected: ENDED }]);
});

test("a terminal resident is ended only once its runtime is proven gone, however long that takes", async (t) => {
  seedEpisode();
  openDb().prepare("UPDATE managed_episodes SET source=json_set(source,'$.runtime','terminal') WHERE id=?").run(EPISODE);
  let now = 0;
  let blocker: string | null = "not proven";
  const { subject, recorded } = recovery({ unexpected: false, now: () => now, departureRetryMs: 60_000, departureBlocker: async () => blocker });
  t.after(() => subject.stop());
  await subject.recover();
  now += 24 * 60 * 60_000;
  await subject.recover();
  assert.deepEqual(recorded.completed, [], "a terminal discovery has not found yet may still be running");
  blocker = null;
  await subject.recover();
  assert.equal(recorded.completed.length, 1);
});

test("nothing is recovered or ended while the daemon is draining", async () => {
  seedEpisode();
  let canStart = false;
  const { subject, recorded } = recovery({ canStart: () => canStart });
  await subject.recover();
  assert.deepEqual([recorded.reopened, recorded.launched, recorded.completed, recorded.settled], [[], [], [], []]);
  canStart = true;
  await subject.recover();
  assert.deepEqual(recorded.reopened, [SESSION]);
});

test("a drain that starts during the relaunch leaves the resident for the next daemon", async () => {
  seedEpisode();
  let canStart = true;
  const { subject, recorded } = recovery({
    canStart: () => canStart,
    reopen: async () => { throw new Error("conversation gone"); },
    launch: async () => { canStart = false; return { ok: false, status: 409, code: "conflict", error: "draining" }; },
  });
  await subject.recover();
  assert.deepEqual([recorded.completed, recorded.settled], [[], []]);
  assert.equal(managedEpisode(EPISODE)?.state, "recoverable");
});

test("a completion refused for a resident keeps its mark and is tried again", async (t) => {
  seedEpisode();
  let refuse = true;
  const { subject, recorded } = recovery({ departureRetryMs: 60_000, reopenLimit: 0,
    complete: async (id, expected, reason) => {
      if (refuse) return { ok: false, error: "The task binding changed." };
      recorded.completed.push({ id, expected, ...(reason ? { reason } : {}) });
      openDb().prepare("UPDATE managed_episodes SET state='ending' WHERE id=?").run(id);
      return { ok: true };
    } });
  t.after(() => subject.stop());
  await subject.recover();
  assert.deepEqual(recorded.settled, []);
  refuse = false;
  await subject.recover();
  assert.equal(recorded.completed.length, 1);
  assert.deepEqual(recorded.settled, [SESSION]);
});

test("a relaunch refused before any run is reserved ends the resident with the refusal", async () => {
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
  assert.deepEqual(recorded.completed, [{ id: EPISODE, expected: ENDED, reason: "it could not be relaunched (No such resident profile)" }]);
  assert.deepEqual(recorded.settled, [SESSION], "not retried on every session that leaves");
});

test("Session history leaves a resident out unless it owns a checkout, and keeps an ordinary task's card", () => {
  const listed = () => episodeHistory().map(({ id, resident }) => ({ id, resident }));
  upsertTask(residentTask());
  seedEpisode();
  assert.deepEqual(listed(), [], "the daemon recovers or ends it");
  openDb().prepare("UPDATE managed_episodes SET attachments=? WHERE id=?")
    .run(JSON.stringify([{ position: 0, repoRoot: "/repos/a", worktreePath: "/wt/a", provider: "git" }]), EPISODE);
  assert.deepEqual(listed(), [{ id: EPISODE, resident: true }], "a held checkout stays in view");
  upsertTask(residentTask({ kind: "ship" }));
  openDb().prepare("UPDATE managed_episodes SET attachments='[]' WHERE id=?").run(EPISODE);
  assert.deepEqual(listed(), [{ id: EPISODE, resident: undefined }]);
});

test("an ended run is a recovery candidate only while its lost session still waits on a running task", () => {
  const runId = seedResidentRun("task-a", "builtin:copilot", 1_000_000);
  endResidentRun(runId, 5);
  upsertTask(residentTask());
  const candidates = () => listRecoverableResidentRuns().map((stored) => stored.run.id);
  assert.deepEqual(candidates(), []);
  seedEpisode();
  assert.deepEqual(candidates(), [runId]);
  upsertTask(residentTask({ status: "done" }));
  assert.deepEqual(candidates(), []);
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
  // As in the daemon, a reopened session is registered again.
  let running = false;
  const reopened: string[] = [];
  const { subject } = recovery({
    departureBlocker: async () => { await gate; return null; },
    sessionActive: () => running,
    reopen: async (id) => { running = true; reopened.push(id); },
  });
  const first = subject.recover();
  const second = subject.recover();
  release();
  await Promise.all([first, second]);
  assert.deepEqual(reopened, [SESSION]);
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

function systemRun(over: Partial<StoredResidentRun["run"]> = {}): StoredResidentRun {
  return run({
    id: "run-copilot",
    profileId: "builtin:copilot",
    settings: { identity: { system: true } } as StoredResidentRun["run"]["settings"],
    ...over,
  });
}

test("a system resident (Copilot) reopens in place after an unexpected exit", async () => {
  seedEpisode();
  const replaced: Array<{ profileId: string; runId: string }> = [];
  const { subject, recorded } = recovery({
    openRuns: () => [systemRun()],
    replaceSystemResident: async (profileId, runId) => { replaced.push({ profileId, runId }); return { ok: true }; },
  });
  await subject.recover();
  assert.deepEqual(recorded.reopened, [SESSION]);
  assert.deepEqual(recorded.launched, []);
  assert.deepEqual(replaced, []);
  assert.equal(managedEpisode(EPISODE)?.state, "live");
});

test("a system resident whose reopen fails delegates to replaceSystemResident instead of residents.launch", async () => {
  seedEpisode();
  const replaced: Array<{ profileId: string; runId: string }> = [];
  const { subject, recorded } = recovery({
    openRuns: () => [systemRun()],
    reopen: async () => { throw new Error("workspace missing"); },
    replaceSystemResident: async (profileId, runId) => { replaced.push({ profileId, runId }); return { ok: true }; },
  });
  await subject.recover();
  assert.deepEqual(recorded.launched, [], "never calls ordinary launch which refuses system residents");
  assert.deepEqual(replaced, [{ profileId: "builtin:copilot", runId: "run-copilot" }]);
  assert.deepEqual(recorded.settled, [SESSION]);
});

test("a system resident that hits the reopen limit completes its episode for supervisor backoff", async () => {
  let now = 1_000_000;
  const replaced: Array<{ profileId: string; runId: string }> = [];
  const { subject, recorded } = recovery({
    openRuns: () => [systemRun()],
    reopenLimit: 2,
    now: () => now,
    replaceSystemResident: async (profileId, runId) => { replaced.push({ profileId, runId }); return { ok: true }; },
  });
  for (let i = 0; i < 2; i += 1) {
    openDb().exec("DELETE FROM managed_episodes;");
    seedEpisode();
    await subject.recover();
    now += 10_000;
  }
  openDb().exec("DELETE FROM managed_episodes;");
  seedEpisode();
  await subject.recover();
  assert.equal(recorded.reopened.length, 2);
  assert.deepEqual(replaced, [], "does not reset supervisor failure count on a flapping run");
  assert.deepEqual(recorded.completed, [{
    id: EPISODE,
    expected: { expectedSessionId: SESSION, expectedTaskId: "task-a", expectedDisposition: "Ended without shipping" },
  }]);
  assert.deepEqual(recorded.settled, [SESSION]);
});

test("a refused system resident replacement keeps the recovery mark and retries automatically until resolved", async () => {
  seedEpisode();
  let attempt = 0;
  let resolveSettled!: () => void;
  const settledAfterRetry = new Promise<void>((resolve) => { resolveSettled = resolve; });
  const { subject, recorded } = recovery({
    openRuns: () => [systemRun()],
    reopen: async () => { throw new Error("workspace missing"); },
    departureRetryMs: 10,
    settleUnexpectedEnd: (id) => {
      recorded.settled.push(id);
      resolveSettled();
    },
    replaceSystemResident: async () => {
      attempt += 1;
      if (attempt === 1) return { ok: false, error: "Mission Control is shutting down." };
      return { ok: true };
    },
  });
  try {
    await subject.recover();
    assert.deepEqual(recorded.launched, [], "never falls back to ordinary residents.launch");
    assert.deepEqual(recorded.settled, [], "keeps the mark so the scheduled retry runs");
    assert.match(recorded.logs.join("\n"), /system resident run run-copilot could not be replaced: Mission Control is shutting down\./);

    // Wait for the scheduled retry timer to run without calling recover() manually.
    await settledAfterRetry;
    assert.equal(attempt, 2);
    assert.deepEqual(recorded.settled, [SESSION], "settles once the automatic retry succeeds");
  } finally {
    await subject.stop();
  }
});

test("without replaceSystemResident, a failed system resident reopen completes the episode and retries on unresolved refusal", async () => {
  seedEpisode();
  let allowComplete = false;
  let resolveSettled!: () => void;
  const settledAfterRetry = new Promise<void>((resolve) => { resolveSettled = resolve; });
  const { subject, recorded } = recovery({
    openRuns: () => [systemRun()],
    reopen: async () => { throw new Error("workspace missing"); },
    departureRetryMs: 10,
    settleUnexpectedEnd: (id) => {
      recorded.settled.push(id);
      resolveSettled();
    },
    complete: async (id, expected) => {
      recorded.completed.push({ id, expected });
      if (!allowComplete) return { ok: false, error: "episode temporarily locked" };
      return { ok: true };
    },
  });
  try {
    await subject.recover();
    assert.deepEqual(recorded.launched, [], "never falls back to ordinary residents.launch");
    assert.deepEqual(recorded.completed, [{
      id: EPISODE,
      expected: { expectedSessionId: SESSION, expectedTaskId: "task-a", expectedDisposition: "Ended without shipping" },
    }]);
    assert.deepEqual(recorded.settled, [], "unresolved refusal keeps the mark eligible for retry");
    assert.match(recorded.logs.join("\n"), /system resident run run-copilot: its episode was not completed: episode temporarily locked/);

    // Allow the scheduled retry to complete the episode and settle the mark.
    allowComplete = true;
    await settledAfterRetry;
    assert.equal(recorded.completed.length, 2);
    assert.deepEqual(recorded.settled, [SESSION], "success settles the mark");
  } finally {
    await subject.stop();
  }
});

test("a refused system resident replacement that already retired the old episode settles the recovery mark", async () => {
  seedEpisode();
  const { subject, recorded } = recovery({
    openRuns: () => [systemRun()],
    reopen: async () => { throw new Error("workspace missing"); },
    departureRetryMs: 60_000,
    replaceSystemResident: async () => {
      // Mirrors CopilotSupervisor.restartSystemResident ending the old run/episode before launchNow fails.
      openDb().prepare("UPDATE managed_episodes SET state='ending', disposition='Completed' WHERE id=?").run(EPISODE);
      return { ok: false, error: "Copilot cannot start: Claude Code not installed." };
    },
  });
  try {
    await subject.recover();
    assert.deepEqual(recorded.launched, [], "never calls ordinary residents.launch");
    assert.match(recorded.logs.join("\n"), /system resident run run-copilot could not be replaced: Copilot cannot start: Claude Code not installed\./);
    assert.deepEqual(recorded.settled, [SESSION], "settles because the old episode is already resolved");
  } finally {
    await subject.stop();
  }
});

test("a refused system resident replacement that already ended only the persisted run settles the recovery mark", async () => {
  seedEpisode();
  const persistedRunId = seedResidentRun("task-a", "builtin:copilot", 1_000_000);
  const { subject, recorded } = recovery({
    openRuns: () => [systemRun({ id: persistedRunId })],
    reopen: async () => { throw new Error("workspace missing"); },
    departureRetryMs: 60_000,
    replaceSystemResident: async () => {
      // End the persisted run while leaving the managed episode recoverable and unclaimed.
      endResidentRun(persistedRunId, 1_000_001);
      return { ok: false, error: "Copilot cannot start: launch refused." };
    },
  });
  try {
    await subject.recover();
    assert.deepEqual(recorded.launched, [], "never calls ordinary residents.launch");
    assert.equal(managedEpisode(EPISODE)?.state, "recoverable", "episode itself stayed recoverable and unclaimed");
    assert.equal(managedEpisode(EPISODE)?.disposition, null);
    assert.match(recorded.logs.join("\n"), new RegExp(`system resident run ${persistedRunId} could not be replaced: Copilot cannot start: launch refused\\.`));
    assert.deepEqual(recorded.settled, [SESSION], "settles once because the persisted run has ended");
  } finally {
    await subject.stop();
  }
});

test("a failed reopen-limit completion for a system resident retries automatically and settles once completed", async () => {
  let now = 1_000_000;
  let allowComplete = false;
  let resolveSettled!: () => void;
  const settledAfterRetry = new Promise<void>((resolve) => { resolveSettled = resolve; });
  const { subject, recorded } = recovery({
    openRuns: () => [systemRun()],
    reopenLimit: 1,
    now: () => now,
    departureRetryMs: 10,
    settleUnexpectedEnd: (id) => {
      recorded.settled.push(id);
      resolveSettled();
    },
    complete: async (id, expected) => {
      recorded.completed.push({ id, expected });
      if (!allowComplete) return { ok: false, error: "episode conflict" };
      return { ok: true };
    },
  });
  try {
    // Reach the reopen limit once.
    seedEpisode();
    await subject.recover();
    now += 10_000;

    // Next unexpected exit hits reopenLimit and completion fails without resolving the episode.
    openDb().exec("DELETE FROM managed_episodes;");
    seedEpisode();
    await subject.recover();
    assert.equal(recorded.completed.length, 1);
    assert.deepEqual(recorded.settled, [], "keeps the mark so the scheduled retry runs");
    assert.match(recorded.logs.join("\n"), /system resident run run-copilot: its episode was not completed: episode conflict/);

    // Let the scheduled retry timer run automatically without another manual recover() call.
    allowComplete = true;
    await settledAfterRetry;
    assert.equal(recorded.completed.length, 2);
    assert.deepEqual(recorded.settled, [SESSION]);
  } finally {
    await subject.stop();
  }
});
