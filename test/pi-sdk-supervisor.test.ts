import { mkTask } from "./helpers/session-fixture.ts";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// What is at stake: whether the Pi driver actually COMPOSES with the daemon that owns
// session lifecycle, rather than merely satisfying its interface.
//
// `pi-sdk-adapter.test.ts` drives the adapter alone; everything here goes through the real
// `SdkSupervisor`, the real registry and the real SQLite row - because that is where the
// facts a restart depends on are written, and none of them are visible from inside the
// handle. A driver id that never reaches `sdk_sessions.agent_session_id` looks perfect in
// isolation and comes back after a daemon restart as a session with nothing to continue.
//
// Pi's harness slot is pointed at `piSdkSpec` with a SCRIPTED Pi behind it, so this is the
// shipped adapter throughout. Nothing installs Pi, reads a credential or spends a token.

const home = tempDir("pi-sdk-supervisor-");
process.env.HARNESS_HOME = join(home, "state");
// Resolvable, so the terminal-handoff argv below is composed the way a real one is.
process.env.MISSION_PI_BIN = "/bin/echo";

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
const { getSdkSession, upsertSdkSession } = await import("../src/server/sdk/store.ts");
const { HARNESSES, resumeArgvFor } = await import("../src/server/harness/index.ts");
const { piSdkSpec } = await import("../src/server/harness/pi/sdk.ts");
const { FakePiSdk, FakePiSession, fakePiSdkDeps } = await import("./helpers/pi-sdk-fake.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { WorktreeManager } = await import("../src/server/worktrees/manager.ts");
const { applyQueueAction, InjectError } = await import("../src/server/foreman/queue-apply.ts");
const { decideQueueTick } = await import("../src/server/foreman/queue-machine.ts");
const { ForemanConfigSchema, SetWorkItemStateSchema } = await import("../src/shared/protocol.ts");
const { reportBucket } = await import("../src/shared/session.ts");

type LaunchOptions = import("../src/server/harness/types.ts").SdkLaunchOptions;

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  openDb().exec("DELETE FROM sdk_sessions; DELETE FROM tasks;");
});

/** Point Pi's harness slot at the REAL adapter over a scripted Pi, for one test. */
function withScriptedPi(sdk: InstanceType<typeof FakePiSdk>): {
  restore: () => void;
  calls: LaunchOptions[];
} {
  const calls: LaunchOptions[] = [];
  const real = HARNESSES.pi.sdk;
  const spec = piSdkSpec(fakePiSdkDeps(sdk));
  HARNESSES.pi.sdk = {
    // Read off the REAL spec rather than asserted here: this fake wraps the shipped driver
    // to record its launches, so a declaration of its own would be a second answer to a
    // question the driver already answers.
    answersRequests: spec.answersRequests,
    launch: (opts) => {
      calls.push(opts);
      return spec.launch(opts);
    },
  };
  return { restore: () => (HARNESSES.pi.sdk = real), calls };
}

const START = {
  agent: "pi" as const,
  name: "Try Bedrock",
  cwd: "/wt/pi",
  prompt: "summarize this repository",
  model: "amazon-bedrock/deepseek.v3.2",
  effort: null,
  permissionMode: null,
  mcp: null,
  taskId: null,
};

test("task-backed Pi launches require Mission tools while direct SDK launches keep them optional", async () => {
  for (const taskId of [null, "pi-task-tools"]) {
    const sdk = new FakePiSdk();
    const scripted = withScriptedPi(sdk);
    const supervisor = new SdkSupervisor(new Registry());
    try {
      await supervisor.start({ ...START, taskId });
      assert.equal(sdk.created[0]!.missionToolsRequired ?? false, taskId !== null);
    } finally {
      await supervisor.stopAll(50);
      scripted.restore();
    }
  }
});

test("a Pi SDK dispatch without standing instructions delivers both operator input rules exactly once", async () => {
  const repo = join(home, "pi-dispatch");
  seedGitRepo(repo, { branch: "main", files: { "file.txt": "base\n" } });
  const { Dispatcher } = await import("../src/server/dispatcher.ts");
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry);
  const sdk = new FakePiSdk();
  const scripted = withScriptedPi(sdk);
  const task = mkTask({ id: "pi-input-guidance", agent: "pi", repoRoot: repo, workflowId: null });
  registry.upsertTask(task);
  try {
    await new Dispatcher(registry, async () => {}, {
      supervisor,
      resolveRuntime: () => "sdk",
      piExtensionInstalled: async () => true,
      standingInstructions: async () => ({ text: "", mechanism: "none", sources: [] }),
    }).dispatch(task.id);
    const dispatched = registry.getTask(task.id)!;
    assert.equal(dispatched.status, "running", dispatched.error ?? undefined);
    assert.equal(scripted.calls[0]!.standingInstructions, "");
    const append = sdk.created[0]!.appendSystemPrompt;
    assert.equal(append.length, 1);
    assert.equal(append[0]!.match(/## Requesting operator input/g)?.length, 1);
    assert.match(append[0]!, /use Mission Control's `request_input` MCP tool/);
    assert.match(append[0]!, /approval of a plan, use `request_plan_decisions`/);
  } finally {
    await supervisor.stopAll(50);
    scripted.restore();
  }
});

test("a Pi startup answer during drain returns the unstarted task to the durable backlog", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  const { Dispatcher } = await import("../src/server/dispatcher.ts");
  const deadline = Object.getOwnPropertyDescriptor(liveRun, "deadline")!;
  Object.defineProperty(liveRun, "deadline", { value: 1 });
  t.after(() => { Object.defineProperty(liveRun, "deadline", deadline); });
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const repo = join(home, "pi-drain-startup");
  seedGitRepo(repo, { branch: "main", files: { "file.txt": "base\n" } });
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry);
  new TaskManager(registry, undefined, supervisor);
  const sdk = new FakePiSdk();
  sdk.trustRequiring = true;
  const scripted = withScriptedPi(sdk);
  const task = mkTask({ id: "pi-drain-startup", agent: "pi", repoRoot: repo, status: "dispatching" });
  registry.upsertTask(task);
  const returned: string[] = [];
  const dispatch = new Dispatcher(registry, async (target) => {
    assert.equal(sdk.runtime.disposals, 1, "checkout return follows runtime disposal");
    if (target.worktreePath) returned.push(target.worktreePath);
  }, {
    supervisor,
    resolveRuntime: () => "sdk",
    piExtensionInstalled: async () => true,
    standingInstructions: async () => ({ text: "", mechanism: "none", sources: [] }),
  }).dispatch(task.id);
  try {
    await waitFor(() => registry.sessionList().some(session => session.paneDialog?.kind === "trust"));
    const provisional = registry.sessionList().find(session => session.paneDialog?.kind === "trust")!;
    assert.equal(registry.sdkLaunchTaskId(provisional.id), task.id);
    assert.equal(registry.getTask(task.id)?.sessionId, null, "an unanswered startup question does not bind the task");
    admitting = false;
    assert.ok(liveRun.inFlight > 0, "drain keeps the outstanding launch alive for the reply");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await supervisor.answer(provisional.id, provisional.paneDialog!.requestId!, {
      kind: "option", number: 1, label: "Trust project",
    });
    await dispatch;
    assert.equal(sdk.trust, true);
    assert.equal(sdk.runtime.session.deliveries.length, 0);
    assert.equal(returned.length, 1);
    assert.equal(getSdkSession(provisional.id)?.status, "exited");
    t.mock.timers.tick(8_001);
    await drain();
    assert.equal(registry.getSession(provisional.id), undefined);
    const restored = new Registry().getTask(task.id);
    assert.equal(restored?.status, "backlog");
    assert.equal(restored?.intent, task.intent);
    assert.equal(restored?.sessionId, null);
    assert.equal(restored?.worktreePath, null);
    assert.equal(restored?.error, null);
    assert.equal(restored?.completedAt, null);
  } finally {
    await supervisor.stopAll(50);
    await dispatch;
    scripted.restore();
  }
});

test("cancelling a timed Pi dispatch stops its unanswered startup question", { timeout: 30_000 }, async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  const { Dispatcher } = await import("../src/server/dispatcher.ts");
  const deadline = Object.getOwnPropertyDescriptor(liveRun, "deadline")!;
  Object.defineProperty(liveRun, "deadline", { value: Number.MAX_SAFE_INTEGER });
  t.after(() => { Object.defineProperty(liveRun, "deadline", deadline); });
  const origin = join(home, "pi-cancel-origin");
  const repo = join(home, "pi-cancel-startup");
  const seed = { branch: "main", files: { "file.txt": "base\n" } };
  seedGitRepo(origin, seed);
  seedGitRepo(repo, seed);
  gitIn(repo, "remote", "add", "origin", origin);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry);
  // Cancel returns the checkout, and a default pool manager proves it empty by scanning every
  // process on the host: several `ps` and `lsof` passes, over 25s of this test's 30s on a
  // loaded machine. The fixture's occupancy stub does not reach it, so both owners get this one.
  const worktrees = new WorktreeManager(undefined, {
    occupancy: async (paths) => new Map(paths.map((path) => [path, { status: "known" as const, occupants: [] }])),
  });
  const tasks = new TaskManager(registry, undefined, supervisor, undefined, undefined, undefined, worktrees);
  const sdk = new FakePiSdk();
  sdk.trustRequiring = true;
  const scripted = withScriptedPi(sdk);
  const task = mkTask({ id: "pi-cancel-startup", agent: "pi", repoRoot: repo, status: "dispatching" });
  registry.upsertTask(task);
  const dispatch = new Dispatcher(registry, async () => {}, {
    supervisor,
    worktrees,
    resolveRuntime: () => "sdk",
    piExtensionInstalled: async () => true,
    standingInstructions: async () => ({ text: "", mechanism: "none", sources: [] }),
  }).dispatch(task.id);
  try {
    await waitFor(() => registry.sessionList().some(session => session.paneDialog?.kind === "trust"));
    const provisional = registry.sessionList().find(session => session.paneDialog?.kind === "trust")!;
    assert.equal(registry.getTask(task.id)?.sessionId, null);
    assert.equal(registry.sdkLaunchTaskId(provisional.id), task.id);
    const cancelled = await tasks.cancel(task.id);
    assert.equal(cancelled.ok, true, cancelled.error);
    await dispatch;
    assert.equal(registry.getTask(task.id)?.status, "cancelled");
    assert.equal(supervisor.handleFor(provisional.id), null, "Cancel stopped the provisional launch");
    // Reclaim can take longer than the exited card's linger under load.
    assert.equal(getSdkSession(provisional.id)?.status, "exited");
    assert.equal(sdk.runtime.session.deliveries.length, 0);
    assert.equal(supervisor.hasInFlightWork(), false);
  } finally {
    await supervisor.stopAll(50);
    await dispatch;
    scripted.restore();
  }
});

/**
 * Let the detached pump run, without a clock.
 *
 * `setImmediate` rather than `setTimeout`, so this still works in the tests below that mock
 * timers to skip the eviction linger - which would otherwise cost eight real seconds each.
 */
async function drain(times = 40): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Poll until `check` holds. The cap is a hang guard, never a speed assertion: it returns the
 * moment the supervisor catches up. A launch through the fake SDK measured up to 912 ms on a
 * machine at load average 33, and the full suite's concurrency pushed three launches past the
 * old 2 s cap, so it is sized for a loaded runner rather than an idle one.
 */
async function waitFor(check: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() > deadline) throw new Error("timed out waiting for the supervisor");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("Pi queue acceptance survives a fast turn, refusal retries, questions block, and wrap-up is acknowledged", async () => {
  const sdk = new FakePiSdk();
  const scripted = withScriptedPi(sdk);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry);
  const queues = new QueueManager(registry);
  const cfg = { maxFixAttempts: 3, maxFixRounds: 10, settleMs: 0, pickupTimeoutMs: 1,
    wrapupTriggers: ["drain"] as const, wrapup: "ask" as const,
    skipScoutWrapup: true, skipReviewArtifactWrapup: true };
  try {
    const started = await supervisor.start({ ...START, prompt: "" });
    await waitFor(() => registry.getSession(started.id)?.agentSessionId === "pi-session-1");
    const current = () => registry.getSession(started.id)!;
    const tick = () => decideQueueTick({ session: current(), bucket: reportBucket(current()),
      queue: queues.get(started.id)!, intent: null, cfg, mayActLive: true, now: Date.now() + 10, automaticBinding: false });
    let fast = false;
    const actions: import("../src/server/foreman/queue-apply.ts").QueueActions = {
      sessions: async () => [current()],
      queue: async () => queues.get(started.id),
      getConfig: async () => ForemanConfigSchema.parse({ enabled: true, mode: "live", repoAllowlist: [START.cwd] }),
      setItemState: async (_session, item, patch) => {
        const result = queues.setState(item, SetWorkItemStateSchema.parse(patch));
        assert.ok(result.ok);
      },
      inject: async (_session, text) => {
        try { await supervisor.send(started.id, { text }); }
        catch (error) { throw new InjectError(String(error), false); }
        if (fast) {
          sdk.runtime.session.finish();
          sdk.runtime.session.emit({ type: "agent_settled" });
          await drain();
        }
      },
      markSent: async (_session, item, sha, anchor) => {
        const result = queues.markSent(item, sha, anchor);
        assert.ok(result.ok);
      },
      recoverItem: async () => {},
      markWrapupAsked: async () => { queues.markWrapupAsked(queues.get(started.id)!.noteKey); },
      setWrapupAnswer: async (_session, answer) => { queues.setWrapupAnswer(queues.get(started.id)!.noteKey, answer); },
      captureScope: async () => ({ baseSha: null, transcriptAnchor: 0 }), holdsLease: () => true,
    };
    const item = queues.add(started.id, "first queue item")!;
    assert.ok(item);
    const question = sdk.runtime.session.ui!.input("Queue blocked");
    await waitFor(() => Boolean(current().paneDialog));
    assert.notEqual(tick().kind, "send");
    const dialog = current().paneDialog!;
    await supervisor.answer(started.id, dialog.requestId!, { kind: "form", answers: [{ question: "Queue blocked", labels: [], text: "continue" }] });
    await question; await drain();
    sdk.runtime.session.refusal = new Error("fake provider unavailable");
    await applyQueueAction(actions, current(), tick(), cfg, Date.now() + 10);
    assert.equal(queues.getItem(item.id)?.state, "queued", "positive non-delivery is retryable");
    fast = true;
    await applyQueueAction(actions, current(), tick(), cfg, Date.now() + 10);
    assert.equal(queues.getItem(item.id)?.state, "in_progress", "acceptance is pickup even after synchronous completion");
    assert.equal(tick().kind, "verify");
    assert.equal(queues.markSent(item.id, null, 0).ok, false, "duplicate acknowledgements are refused");
    assert.equal(queues.setState(item.id, { state: "verified" }).ok, true);
    assert.equal(tick().kind, "ask-wrapup");
    const command = (await import("../src/shared/harness-capabilities.ts")).skillCommand("pi", "pull-request")!;
    assert.equal(command, "/skill:pull-request");
    assert.equal(await supervisor.send(started.id, { text: command }), "started");
    assert.equal(sdk.runtime.session.deliveries.at(-1)?.text, command);
    await supervisor.interrupt(started.id);
    await supervisor.clearContext(started.id);
    await waitFor(() => current().agentSessionId === "replacement-1");
    assert.equal(current().agentSessionId, "replacement-1");
    const generation = current().workCycle?.generation;
    sdk.runtime.session.emit({ type: "agent_settled" });
    await drain();
    assert.equal(current().workCycle?.generation, generation, "an old completion cannot finish replacement work");
  } finally {
    await supervisor.stopAll(50);
    scripted.restore();
  }
});

test("a managed Pi launch persists Pi's own session id as the thing a restart resumes", async () => {
  const sdk = new FakePiSdk();
  const scripted = withScriptedPi(sdk);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry);
  try {
    const session = await supervisor.start(START);
    assert.equal(session.runtime, "sdk");
    // The exact provider-qualified id, stored without truncation or translation.
    assert.equal(scripted.calls[0]!.model, "amazon-bedrock/deepseek.v3.2");

    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "pi-session-1");
    const row = getSdkSession(session.id)!;
    assert.equal(row.agent, "pi");
    assert.equal(row.model, "amazon-bedrock/deepseek.v3.2");
    // The card learned the identity the whole file-based read path keys on - which for Pi
    // is also the id `pi --session <id>` reopens.
    assert.equal(registry.getSession(session.id)?.agentSessionId, "pi-session-1");
    assert.match(
      registry.getSession(session.id)?.meta?.modelId ?? "",
      /^amazon-bedrock\/deepseek\.v3\.2$/,
    );
  } finally {
    await supervisor.stopAll(50);
    scripted.restore();
  }
});

for (const taskId of [null, "pi-task-tools"]) {
  test(`a daemon restart reopens the EXACT Pi conversation with ${taskId ? "required" : "optional"} Mission tools`, async () => {
    // A previous restore can leave a managed episode under its session id.
    const sessionId = `sdk:pi-restore-${taskId ?? "optional"}`;
    const sdk = new FakePiSdk();
    sdk.sessions.set("pi-session-1", "/fake/.pi/agent/sessions/--wt-pi--/ts_pi-session-1.jsonl");
    const scripted = withScriptedPi(sdk);
    try {
      upsertSdkSession({
        id: sessionId,
        agent: "pi",
        agentSessionId: "pi-session-1",
        cwd: "/wt/pi",
        taskId,
        model: "amazon-bedrock/deepseek.v3.2",
        effort: "high",
        permissionMode: null,
        status: "running",
        turnInProgress: false,
      });
      const registry = new Registry();
      const supervisor = new SdkSupervisor(registry, { missionMcpDescriptor: async () => null });
      await supervisor.restore();

      assert.equal(scripted.calls.length, 1);
      assert.equal(scripted.calls[0]!.resume, "pi-session-1");
      assert.equal(scripted.calls[0]!.prompt, "");
      assert.equal(sdk.created[0]!.missionToolsRequired ?? false, taskId !== null);
      // Resolved through Pi's OWN session listing, to the exact file rather than a look-alike.
      assert.equal(
        sdk.created[0]!.sessionPath,
        "/fake/.pi/agent/sessions/--wt-pi--/ts_pi-session-1.jsonl",
      );
      assert.deepEqual(sdk.runtime.session.deliveries, [], "a resumed idle session gets no turn");
      assert.equal(registry.getSession(sessionId)?.agentSessionId, "pi-session-1");
      // The row keeps the id it is being picked up from rather than being blanked and relearned.
      assert.equal(getSdkSession(sessionId)?.agentSessionId, "pi-session-1");
      await supervisor.stopAll(50);
    } finally {
      scripted.restore();
    }
  });
}

test("a restart whose Pi conversation is gone shows a card and then takes it away", async (t) => {
  // The eviction is the point. `session_remove` is what settles a task, so a row that
  // simply never came back would leave its task running with nothing to look at.
  const sdk = new FakePiSdk();
  const scripted = withScriptedPi(sdk);
  try {
    upsertSdkSession({
      id: "sdk:pi-lost",
      agent: "pi",
      agentSessionId: "pi-session-gone",
      cwd: "/wt/pi",
      taskId: null,
      model: null,
      effort: null,
      permissionMode: null,
      status: "running",
      turnInProgress: false,
    });
    const registry = new Registry();
    const removals: string[] = [];
    registry.subscribe((event) => {
      if (event.type === "session_remove") removals.push(event.id);
    });
    const reported: string[] = [];
    t.mock.method(console, "error", (...parts: unknown[]) => {
      reported.push(parts.map(String).join(" "));
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const supervisor = new SdkSupervisor(registry, { missionMcpDescriptor: async () => null });
    await supervisor.restore();

    assert.equal(getSdkSession("sdk:pi-lost")?.status, "failed");
    // Registered, THEN evicted: a row that failed quietly in the database leaves the task it
    // was running `running` for ever, because `reconcileTasksBoundTo` fires on
    // `session_remove` and on nothing else.
    assert.equal(registry.getSession("sdk:pi-lost")?.state, "exited");
    assert.match(
      reported.join("\n"),
      /no longer holds the session pi-session-gone/,
      "the refusal names the conversation rather than reporting a generic failure",
    );
    t.mock.timers.tick(9_000);
    assert.deepEqual(removals, ["sdk:pi-lost"]);
  } finally {
    scripted.restore();
  }
});

test("clearing a managed Pi session moves the durable driver id to the replacement", async () => {
  const sdk = new FakePiSdk();
  const scripted = withScriptedPi(sdk);
  const registry = new Registry();
  // The scripted SDK runs in this process. Its binding test needs that lifetime,
  // not a system-wide process scan before each bound event. Process observation
  // and replacement invalidation are covered in sdk-supervisor.test.ts.
  const supervisor = new SdkSupervisor(registry, { processSnapshot: async () => ({
    processes: [{ pid: process.pid, ppid: process.ppid, tty: null, startRaw: "fixture", startMs: 1,
      command: "scripted Pi", agent: null, agentNative: false }],
    unknownReason: null, cwdScopePids: [], completedCollectorPids: [],
  }) });
  try {
    const session = await supervisor.start(START);
    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "pi-session-1");

    assert.equal(await supervisor.clearContext(session.id), true);
    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "replacement-1");
    // The Mission Control identity is preserved; only the Pi conversation behind it moved.
    assert.equal(registry.getSession(session.id)?.agentSessionId, "replacement-1");
    // And the replaced conversation's outstanding turn is retired, so the card is not left
    // working over a conversation nobody is looking at.
    assert.equal(getSdkSession(session.id)?.turnInProgress, false);
  } finally {
    await supervisor.stopAll(50);
    scripted.restore();
  }
});

test("stopping a managed Pi session disposes Pi once and evicts the card once", async (t) => {
  const sdk = new FakePiSdk();
  const scripted = withScriptedPi(sdk);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry);
  const removals: string[] = [];
  registry.subscribe((event) => {
    if (event.type === "session_remove") removals.push(event.id);
  });
  try {
    const session = await supervisor.start(START);
    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "pi-session-1");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    assert.equal(supervisor.requestStop(session.id), true);
    await drain();
    t.mock.timers.tick(9_000);
    await drain();

    assert.deepEqual(removals, [session.id], "one eviction, through Registry.beginEviction");
    assert.equal(sdk.runtime.disposals, 1, "Pi's runtime is disposed exactly once");
    assert.equal(getSdkSession(session.id)?.status, "exited");
  } finally {
    scripted.restore();
  }
});

test("a shutdown suspends a managed Pi session rather than exiting it", async () => {
  // The distinction is the whole of resume-on-restart: a clean restart must not look like
  // an agent that finished, or startup reconciliation reclaims the worktree.
  const sdk = new FakePiSdk();
  const scripted = withScriptedPi(sdk);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry);
  try {
    const session = await supervisor.start(START);
    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "pi-session-1");
    await supervisor.stopAll(2_000);
    assert.equal(getSdkSession(session.id)?.status, "suspended");
  } finally {
    scripted.restore();
  }
});

test("the terminal handoff reopens the same Pi conversation the driver created", async () => {
  // The one thing a managed session genuinely takes away is a place to type. Pi keeps ONE
  // session store behind its SDK and its CLI, so `pi --session <id>` reopens the exact
  // conversation this driver has been writing - which is what stops the managed runtime
  // from being a trap.
  const sdk = new FakePiSdk(new FakePiSession("pi-session-handoff"));
  const scripted = withScriptedPi(sdk);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry);
  try {
    const session = await supervisor.start(START);
    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "pi-session-handoff");
    const driverId = registry.getSession(session.id)!.agentSessionId!;
    assert.deepEqual(await resumeArgvFor("pi", driverId, null), [
      "/bin/echo",
      "--session",
      "pi-session-handoff",
    ]);
  } finally {
    await supervisor.stopAll(50);
    scripted.restore();
  }
});

test("live model and effort controls reach Pi and persist what a restart will reuse", async () => {
  const sdk = new FakePiSdk();
  const scripted = withScriptedPi(sdk);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry);
  try {
    const session = await supervisor.start(START);
    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "pi-session-1");
    await supervisor.setEffort(session.id, "xhigh");
    await supervisor.setModel(session.id, "amazon-bedrock/anthropic.claude-3-5-sonnet");
    assert.deepEqual(sdk.runtime.session.thinkingLevels, ["xhigh"]);
    assert.deepEqual(sdk.runtime.session.modelChanges, [
      { provider: "amazon-bedrock", id: "anthropic.claude-3-5-sonnet" },
    ]);
    const row = getSdkSession(session.id)!;
    assert.equal(row.effort, "xhigh");
    assert.equal(row.model, "amazon-bedrock/anthropic.claude-3-5-sonnet");
  } finally {
    await supervisor.stopAll(50);
    scripted.restore();
  }
});

test("the supervisor refuses a permission-mode change Pi has no way to make", async () => {
  const sdk = new FakePiSdk();
  const scripted = withScriptedPi(sdk);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry);
  try {
    const session = await supervisor.start(START);
    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "pi-session-1");
    await assert.rejects(
      () => supervisor.setPermissionMode(session.id, "auto"),
      /cannot change permission mode/,
    );
  } finally {
    await supervisor.stopAll(50);
    scripted.restore();
  }
});

test("shutdown drains a driver without lifting its pause; stopping the session lifts it", async () => {
  // `PauseManager.stop()` has already continued the driver and kept the pause record for the
  // next daemon. Lifting it in the drain would forget the operator's pause on every restart.
  const sdk = new FakePiSdk();
  const scripted = withScriptedPi(sdk);
  const released: string[] = [];
  const pause = { releaseNow: (id: string): string | null => (released.push(id), null), frozenRefusal: () => null };
  try {
    const shutdown = new SdkSupervisor(new Registry(), { pause });
    await shutdown.start(START);
    await shutdown.stopAll(50);
    assert.deepEqual(released, [], "the daemon going down is not the session's pause ending");

    const ending = new SdkSupervisor(new Registry(), { pause });
    const started = await ending.start(START);
    await ending.stop(started.id);
    assert.deepEqual(released, [started.id], "a stop of the session itself still thaws and lifts it first");
    await ending.stopAll(50);
  } finally {
    scripted.restore();
  }
});
