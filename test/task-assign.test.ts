import { test, after } from "node:test";
import { mkMuxHandle, mkTask as baseTask } from "./helpers/session-fixture.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitIn, mkOriginAndClone } from "./helpers/git-fixture.ts";
import { writeMcpFixture } from "./helpers/mcp-fixture.ts";
import type { ResetResult, Task } from "../src/shared/types.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { muxHandle } from "../src/shared/pane.ts";
import { readyBacklog } from "../src/shared/backlog.ts";
import { tempDir } from "./temp-root.mjs";

// Throwaway state dir, set before anything reads config - see tasks-db.test.ts.
const home = tempDir("mission-assign-");
process.env.HARNESS_HOME = home;
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { MISSION_MCP_TOOLS } = await import("../src/server/mission-mcp.ts");
const { closeDb, openDb, getTask: getStoredTask, createPendingTurn, listPendingTurns } = await import("../src/server/db.ts");
const { resetSession } = await import("../src/server/reset.ts");
const { applySkillsConfig } = await import("../src/server/skills/config.ts");
const { SessionActionManager } = await import("../src/server/workflows/session-actions.ts");
const { GRILL_SESSION_ACTION_ID } = await import("../src/server/workflows/builtin-session-actions.ts");
const { GRILL_FIRST_HEADING } = await import("../src/server/grill-first.ts");
const shapingFlags = await import("../src/server/feature-flags/index.ts");
const { currentShaping, SHAPING_SECTION_PREAMBLE } = await import("../src/shared/shaping.ts");
const { getTaskShapingText } = await import("../src/server/db.ts");
const workUnitHandOver = await import("../src/server/terminal-launch-work-units.ts");
const { onAchievementSignal } = await import("../src/server/achievements/signals.ts");

/** Every git fixture this file built, removed together - they are whole checkouts. */
const roots: string[] = [];

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/**
 * Assigning a backlog task to an agent that is ALREADY running - what the board's
 * drag-onto-an-idle-agent gesture calls.
 *
 * The refusals are the point. Assign is the one path that types a prompt into a
 * session the harness did not launch, very often the operator's own, so every way it
 * can pick the wrong target has to be a refusal rather than a best effort.
 */

/** The shared task fixture with this file's defaults on top. */
const mkTask = (over: Partial<Task> = {}): Task =>
  baseTask({ ...over });

function mkDiscovered(over: Partial<DiscoveredSession> = {}): DiscoveredSession {
  return {
    syntheticId: "sid",
    agent: "claude",
    name: "agent",
    nameSource: "process",
    cwd: "/repo",
    gitBranch: null,
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: 1,
    tty: "ttys1",
    terminals: [],
    startedAt: 0,
    ...over,
  };
}

/**
 * A registry holding one IDLE agent in /repo, plus a TaskManager over it.
 *
 * Discovery alone leaves a session `working` (a bare `ps` sweep can't know better), so
 * the agent is driven idle through the same hook a real one fires when it finishes a
 * turn. Without this every case below would stop at the busy check and pass without
 * ever reaching the rule it means to test.
 */
let agentN = 0;

function setup(session: Partial<DiscoveredSession> = {}) {
  const r = new Registry();
  const disc = mkDiscovered(session);
  // A fresh agent session id per fixture, because the work queue is stored against it -
  // reusing one would hand the next fixture the previous test's queue, on real rows in
  // a real database, and a case about an agent holding nothing would silently be about
  // an agent holding two things.
  const agentSessionId = `agent-${++agentN}`;
  r.applyDiscovery([disc]);
  r.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: agentSessionId,
    cwd: disc.cwd,
    transcriptPath: null,
    env: {},
  });
  const live = r.snapshot().sessions[0]!;
  assert.equal(live.state, "idle", "fixture must actually be idle");
  return { r, tasks: new TaskManager(r), sessionId: live.id, agentSessionId };
}

test("a task that isn't in the backlog is refused", async () => {
  const { r, tasks, sessionId } = setup();
  r.upsertTask(mkTask({ status: "running" }));
  const res = await tasks.assign("t1", sessionId);
  assert.equal(res.ok, false);
  assert.match(res.error!, /not in the backlog/);
});

for (const retainedHome of [true, false]) {
  test(`assignment refuses a backlog task whose ${retainedHome ? "terminal" : "checkout"} survived drain`, async () => {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-retained-resources-");
    gitIn(clone, "checkout", "-q", "--detach");
    const task = mkTask({
      repoRoot: clone,
      homeName: retainedHome ? "retained-home" : null,
      terminalResourceId: retainedHome ? "multiplexer:tmux:retained-home" : null,
      worktreePath: retainedHome ? null : join(clone, "retained-checkout"),
    });
    r.upsertTask(task);
    let delivered = 0;
    const options = {
      paneReady,
      reset: cleanReset,
      inject: async () => {
        delivered += 1;
        return { ok: true, pasted: true, submitVerified: true };
      },
    };

    const result = await tasks.assign(task.id, sessionId, options);
    assert.equal(result.ok, false);
    assert.equal(result.scope, "task");
    assert.match(result.error ?? "", /reclaim the retained terminal or worktrees/);
    assert.equal(delivered, 0);
    assert.equal(r.getTask(task.id)?.sessionId, null);
    assert.equal(r.getTask(task.id)?.terminalResourceId, task.terminalResourceId);
    assert.equal(r.getTask(task.id)?.worktreePath, task.worktreePath);
    assert.equal((await tasks.dispatch(task.id)).ok, false);
    assert.deepEqual(readyBacklog([r.getTask(task.id)!], null), []);

    r.upsertTask({ ...r.getTask(task.id)!, homeName: null, terminalResourceId: null, worktreePath: null });
    assert.equal((await tasks.assign(task.id, sessionId, options)).ok, true);
    assert.equal(delivered, 1);
  });
}

test("a pipeline task cannot be typed into an existing harness session", async () => {
  const { r, tasks, sessionId } = setup();
  r.upsertTask(mkTask({ kind: "pipeline", title: "Run the release pipeline" }));
  const res = await tasks.assign("t1", sessionId);
  assert.equal(res.ok, false);
  assert.match(res.error!, /must be dispatched.*pipeline provider/);
  assert.equal(res.scope, "task");
  assert.equal(r.getTask("t1")?.status, "backlog");
});

test("an unknown task or session is refused rather than half-applied", async () => {
  const { r, tasks, sessionId } = setup();
  r.upsertTask(mkTask());
  assert.equal((await tasks.assign("nope", sessionId)).ok, false);
  const res = await tasks.assign("t1", "no-such-session");
  assert.equal(res.ok, false);
  assert.match(res.error!, /no such session/);
  // Neither attempt may have moved the task out of the backlog.
  assert.equal(r.getTask("t1")?.status, "backlog");
});

test("a reset task retaining resources blocks replacement work", async () => {
  const { r, tasks, sessionId } = setup();
  r.upsertTask(mkTask({
    id: "old-task",
    title: "Old task",
    status: "running",
    sessionId,
    repoRoot: "/repo",
    worktreePath: "/repo",
    branch: "harness/old-task",
    provider: "git",
    homeName: "agent",
  }));
  r.bindTaskToWorkEpisode("old-task", sessionId);
  r.resetWorkEpisode(sessionId);
  r.upsertTask(mkTask({ id: "replacement", repoRoot: "/repo" }));
  let resetCalled = false;
  let injected = false;

  const res = await tasks.assign("replacement", sessionId, {
    paneReady,
    reset: async () => {
      resetCalled = true;
      return cleanReset();
    },
    inject: async () => {
      injected = true;
      return { ok: true, pasted: true, submitVerified: true };
    },
  });

  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /clean up.*before reusing/);
  assert.equal(resetCalled, false);
  assert.equal(injected, false);
  assert.equal(r.getTask("replacement")?.status, "backlog");
  assert.equal(r.getTask("old-task")?.status, "cancelled");
  assert.equal(r.getTask("old-task")?.worktreePath, "/repo");
  assert.equal(r.getTask("old-task")?.homeName, "agent");
});

test("a busy agent is refused - the prompt would land mid-turn", async () => {
  const { r, tasks, agentSessionId } = setup();
  r.upsertTask(mkTask());
  // Back to working: the agent picked something up between the hover and the drop,
  // which is exactly the race the server-side re-check exists for.
  r.applyHook({
    agent: "claude",
    event: "UserPromptSubmit",
    sessionId: agentSessionId,
    cwd: "/repo",
    transcriptPath: null,
    env: {},
    prompt: "something else",
  });
  const live = r.snapshot().sessions[0]!;
  assert.equal(live.state, "working");
  const res = await tasks.assign("t1", live.id);
  assert.equal(res.ok, false);
  assert.match(res.error!, /drop onto an idle one/);
  assert.equal(r.getTask("t1")?.status, "backlog");
});


test("passively confirmed idle cannot bypass the live-hook handover gate", async () => {
  const r = new Registry();
  const disc = mkDiscovered({
    agent: "codex",
    terminals: [mkMuxHandle({ session: "codex", windowName: "agent", paneId: "%9" })],
  });
  r.applyDiscovery([disc]);
  r.applyPassiveActivity(r.getSession(disc.syntheticId)!, {
    state: "idle",
    lastActivity: Date.now(),
  });
  r.applyDiscovery([disc]);
  const live = r.getSession(disc.syntheticId)!;
  assert.equal(live.state, "idle");
  assert.equal(live.stateConfirmed, true);
  assert.equal(live.instrumented, false);

  r.upsertTask(mkTask());
  let probedPane = false;
  let reset = false;
  const res = await new TaskManager(r).assign("t1", live.id, {
    paneReady: async () => {
      probedPane = true;
      return { ok: true };
    },
    reset: async () => {
      reset = true;
      return cleanReset();
    },
  });

  assert.equal(res.ok, false);
  assert.match(res.error!, /live hook instrumentation/);
  assert.equal(probedPane, false);
  assert.equal(reset, false);
  assert.equal(r.getTask("t1")?.status, "backlog");
});

test("an agent in a different repo is refused - the one unrecoverable mistake", async () => {
  // Typing a task's intent at an agent sitting in someone else's checkout is not
  // something the operator can undo from the dashboard, so it is never best-efforted.
  const { r, tasks, sessionId } = setup({ repoRoot: "/other", gitRoot: "/other", cwd: "/other" });
  r.upsertTask(mkTask({ repoRoot: "/repo" }));
  const res = await tasks.assign("t1", sessionId);
  assert.equal(res.ok, false);
  assert.match(res.error!, /different repo/);
  assert.equal(r.getTask("t1")?.status, "backlog");
});

test("an agent with no repo at all is refused", async () => {
  const { r, tasks, sessionId } = setup({ repoRoot: null, gitRoot: null, cwd: "/tmp" });
  r.upsertTask(mkTask());
  assert.equal((await tasks.assign("t1", sessionId)).ok, false);
  assert.equal(r.getTask("t1")?.status, "backlog");
});

/**
 * The same fixture over a REAL checkout, which the reset in `assign` needs.
 *
 * `setup()`'s `/repo` is a path that does not exist, so every case above stops at the
 * reset guard - fine for those, since they are all asserting an EARLIER refusal. Any
 * test that means to reach the pane has to hand `assign` a directory git can answer
 * questions about, or it passes for the wrong reason.
 */
function setupInRepo(prefix: string, over: Partial<DiscoveredSession> = {}) {
  const { root, clone } = mkOriginAndClone(prefix);
  roots.push(root);
  return { clone, ...setup({ cwd: clone, gitRoot: clone, repoRoot: clone, ...over }) };
}

/** The same, hosted on a tmux session - the handle a rename actually moves. */
function setupOnTmux(prefix: string, session: string) {
  return setupInRepo(prefix, {
    name: session,
    nameSource: "tmux",
    terminals: [mkMuxHandle({ session, windowName: "agent" })],
  });
}

/**
 * A pane that says yes to the readiness probe. The fixture sessions hold no terminal
 * handle, so the real probe refuses them BEFORE the reset - which is the point of the
 * probe, and the reason every case that means to reach the reset has to stub it.
 */
const paneReady = async (): Promise<{ ok: boolean }> => ({ ok: true });

/**
 * A reset that landed AND was seen to clear the agent. Stubbed wherever the case is
 * about what happens after the handover: the real one sends `/clear` to a pane these
 * fixtures do not have, so it can never report the clear confirmed - which is itself
 * pinned, below.
 */
const cleanReset = async (): Promise<ResetResult> => ({
  ok: true,
  error: null,
  root: null,
  cleared: true,
  detached: true,
});

test("a parked task can still be assigned manually, when the caller says so", async () => {
  // The drag-onto-an-idle-agent gesture, which claims the override the same way the
  // launch button does. The hold is on the autopilot; a human dropping a card on a pane
  // has said everything that needs saying.
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-disabled-");
  r.upsertTask(mkTask({ repoRoot: clone, enabled: false }));

  const manual = await tasks.assign("t1", sessionId, {
    overrideDisabled: true,
    paneReady,
    reset: cleanReset,
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
  });
  assert.equal(manual.ok, true);
  assert.equal(r.getTask("t1")?.status, "running");
});

test("a parked task is NOT assigned to a caller that claims nothing", async () => {
  // The same call with the flag left off - which is what a Foreman worker predating the
  // toggle sends. It is refused before the session is even looked at, and critically
  // before `assignReserved` types anything into that agent's pane.
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-disabled-off-");
  r.upsertTask(mkTask({ repoRoot: clone, enabled: false }));

  let typed = false;
  const refused = await tasks.assign("t1", sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async () => {
      typed = true;
      return { ok: true, pasted: true, submitVerified: true };
    },
  });
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /disabled/);
  assert.equal(typed, false, "nothing may be typed into the agent");
  assert.equal(r.getTask("t1")?.status, "backlog");
});

test("a pane that cannot take a prompt is refused BEFORE the agent is touched", async () => {
  // The fixture session has neither a tmux nor a wezterm handle, so the readiness probe
  // refuses it. The ordering is what is pinned here: this used to be discovered only
  // after the reset had detached the checkout, dropped the work queue and cleared the
  // agent's context - stripping an agent for a task that then went straight back to the
  // backlog. Nothing may be done to an agent we cannot type into.
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-pane-");
  gitIn(clone, "checkout", "-qb", "feature/mine");
  r.upsertTask(mkTask({ repoRoot: clone }));
  const res = await tasks.assign("t1", sessionId);
  assert.equal(res.ok, false);
  const after = r.getTask("t1")!;
  assert.equal(after.status, "backlog");
  assert.equal(after.sessionId, null);
  assert.equal(after.dispatchedAt, null);
  assert.equal(
    gitIn(clone, "rev-parse", "--abbrev-ref", "HEAD"),
    "feature/mine",
    "the checkout must be untouched - nothing was typed, so nothing was reset",
  );
});

test("a retriage made while the prompt is being typed survives the assignment", async () => {
  // Typing into a pane is a real round-trip - a bracketed paste, a settle, a pane read
  // back - and priority and labels stay editable in EVERY status, so a retriage can
  // land inside that window. Merging onto the task as it was read before the injection
  // would write the old priority back over the new one, on a gesture that was only
  // meant to hand the task to an agent, with nothing failing to say so.
  //
  // It runs over a REAL checkout because assign resets one before it types: moved back
  // onto `setup()`'s non-existent /repo, the reset guard refuses first and this stops
  // reaching the injection window it exists to pin, with nothing saying so.
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-retriage-");
  r.upsertTask(mkTask({ repoRoot: clone, priority: "low", labels: ["infra"] }));
  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async () => {
      await tasks.update("t1", { priority: "blocker", labels: ["infra", "urgent"] });
      return { ok: true, pasted: true, submitVerified: true };
    },
  });
  assert.equal(res.ok, true);
  const after = r.getTask("t1")!;
  assert.equal(after.status, "running", "the assignment still lands");
  assert.equal(after.sessionId, sessionId);
  assert.equal(after.priority, "blocker");
  assert.deepEqual(after.labels, ["infra", "urgent"]);
});

test("an unnamed task handed to a running agent takes a distinct call sign in the claim, and a named one keeps its own", async () => {
  // The assign claim is the second launch path that names a task (the dispatcher's is the
  // first). It must read the names already spoken for at the moment it commits, so a task
  // launching meanwhile under the very name this one would have taken keeps it, and the
  // name this one does take lands on the stored row.
  const { AUTO_CALL_SIGN_DICTIONARY, chooseAutoCallSign } = await import("../src/shared/voice-call-signs.ts");
  const { namesSoundAlike } = await import("../src/shared/voice-names.ts");
  const { allocateCallSign } = await import("../src/server/voice/call-sign-allocation.ts");
  for (const [id, own] of [["unnamed", undefined], ["named", "Captain"]] as const) {
    const { r, tasks, sessionId, clone } = setupInRepo(`mission-assign-call-sign-${id}-`);
    tasks.useCallSignAllocation((task) => allocateCallSign(task, [], r.listTasks()));
    r.upsertTask(mkTask({ id, repoRoot: clone, ...(own ? { callSign: own } : {}) }));
    const firstChoice = chooseAutoCallSign([], id)!;
    const res = await tasks.assign(id, sessionId, {
      paneReady,
      reset: cleanReset,
      inject: async () => {
        // Another launch claims a name while the prompt is being typed.
        r.upsertTask(mkTask({ id: `${id}-other`, status: "dispatching", callSign: firstChoice, repoRoot: clone }));
        return { ok: true, pasted: true, submitVerified: true };
      },
    });
    assert.equal(res.ok, true, res.ok ? undefined : res.error);
    const stored = getStoredTask(id)!;
    assert.equal(stored.status, "running");
    if (own) {
      assert.equal(stored.callSign, own, "an operator's own call sign is kept");
      continue;
    }
    const sign = stored.callSign!;
    assert.ok((AUTO_CALL_SIGN_DICTIONARY as readonly string[]).includes(sign), `took ${sign}`);
    assert.notEqual(sign, firstChoice, "the name claimed while typing was not taken");
    assert.equal(namesSoundAlike(sign, firstChoice), false, "never heard as a name claimed before the commit");
    assert.equal(r.getTask(id)!.callSign, sign, "the Registry holds the stored name");
  }
});

test("Shelved for later: a backlog task handed to a running agent is the moment; a refused hand-over and a tour's own task are not", async () => {
  const heard: unknown[] = [];
  const stop = onAchievementSignal((signal) => heard.push(signal));
  try {
    const refused = setupInRepo("mission-assign-shelved-refused-");
    refused.r.upsertTask(mkTask({ id: "refused", repoRoot: refused.clone }));
    const notTyped = await refused.tasks.assign("refused", refused.sessionId, {
      paneReady,
      reset: cleanReset,
      inject: async () => ({ ok: false, pasted: false, submitVerified: false, error: "the pane went away" }),
    });
    assert.equal(notTyped.ok, false);
    const tour = setupInRepo("mission-assign-shelved-tour-");
    tour.r.upsertTask(mkTask({ id: "tour", repoRoot: tour.clone, labels: ["tour-demo"] }));
    const tourAssign = await tour.tasks.assign("tour", tour.sessionId, {
      paneReady, reset: cleanReset, inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
    });
    assert.equal(tourAssign.ok, true, tourAssign.ok ? undefined : tourAssign.error);
    assert.deepEqual(heard, [], "a hand-over that never reached the agent, and a tour's own task");

    const shelved = setupInRepo("mission-assign-shelved-");
    shelved.r.upsertTask(mkTask({ id: "shelved", repoRoot: shelved.clone }));
    const handed = await shelved.tasks.assign("shelved", shelved.sessionId, {
      paneReady, reset: cleanReset, inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
    });
    assert.equal(handed.ok, true, handed.ok ? undefined : handed.error);
    assert.equal(shelved.r.getTask("shelved")?.status, "running");
    assert.deepEqual(heard, [{ type: "achieved", key: "shelved-for-later" }]);
  } finally {
    stop();
  }
});

test("dependency edits cannot enter while assignment owns the task", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-dependency-lock-");
  r.upsertTask(mkTask({ id: "lock-pre", repoRoot: clone, title: "Merge first" }));
  r.upsertTask(mkTask({ id: "lock-target", repoRoot: clone }));
  let releasePane!: () => void;
  let paneReached!: () => void;
  const atPane = new Promise<void>((resolve) => {
    paneReached = resolve;
  });
  const holdPane = new Promise<void>((resolve) => {
    releasePane = resolve;
  });
  const assigning = tasks.assign("lock-target", sessionId, {
    paneReady: async () => {
      paneReached();
      await holdPane;
      return { ok: true };
    },
    reset: cleanReset,
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
  });
  await atPane;

  const edit = await tasks.update("lock-target", {
    dependencies: [{ type: "task", taskId: "lock-pre" }],
  });
  assert.equal(edit.ok, false);
  assert.match(edit.error ?? "", /being assigned/);

  releasePane();
  assert.equal((await assigning).ok, true);
  assert.equal(r.getTask("lock-target")?.status, "running");
});

test("assignment revalidates dependencies at the prompt boundary", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-dependency-cas-");
  r.upsertTask(mkTask({ id: "cas-pre", repoRoot: clone, title: "Merge first" }));
  r.upsertTask(mkTask({ id: "cas-target", repoRoot: clone }));
  let injected = false;
  const result = await tasks.assign("cas-target", sessionId, {
    paneReady,
    reset: async () => {
      const target = r.getTask("cas-target")!;
      r.upsertTask({
        ...target,
        dependencies: [
          {
            type: "task",
            taskId: "cas-pre",
            title: "Merge first",
            sessionId: null,
            episodeId: null,
            agentSessionId: null,
            branch: null,
            prUrl: null,
            selectedAt: null,
            satisfiedAt: null,
          },
        ],
      });
      return cleanReset();
    },
    inject: async () => {
      injected = true;
      return { ok: true, pasted: true, submitVerified: true };
    },
  });

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Merge first/);
  assert.equal(injected, false);
  assert.equal(r.getTask("cas-target")?.status, "backlog");
});

test("a reused session attributes its merged PR only to the current task after restart", async () => {
  const { r, tasks, sessionId, clone, agentSessionId } = setupInRepo(
    "mission-assign-current-binding-",
  );
  r.upsertTask(
    mkTask({
      id: "binding-previous",
      repoRoot: clone,
      title: "Previous task",
      status: "done",
      sessionId,
      dispatchedAt: 1,
      completedAt: 2,
      updatedAt: 2,
    }),
  );
  r.upsertTask(mkTask({ id: "binding-current", repoRoot: clone, title: "Current task" }));
  r.upsertTask(
    mkTask({
      id: "wait-current",
      repoRoot: clone,
      dependencies: [
        {
          type: "task",
          taskId: "binding-current",
          title: "Current task",
          sessionId: null,
          episodeId: null,
          agentSessionId: null,
          branch: null,
          prUrl: null,
          selectedAt: null,
          satisfiedAt: null,
        },
      ],
    }),
  );
  r.upsertTask(
    mkTask({
      id: "wait-previous",
      repoRoot: clone,
      dependencies: [
        {
          type: "task",
          taskId: "binding-previous",
          title: "Previous task",
          sessionId: null,
          episodeId: null,
          agentSessionId: null,
          branch: null,
          prUrl: null,
          selectedAt: null,
          satisfiedAt: null,
        },
      ],
    }),
  );

  const assigned = await tasks.assign("binding-current", sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
  });
  assert.equal(assigned.ok, true);
  assert.equal(r.getTask("binding-previous")?.sessionId, null);
  const completed = (await tasks.complete("binding-current", "opened pull request"))!;
  for (let i = 0; i < 60; i++) {
    r.upsertTask(
      mkTask({
        id: `binding-newer-terminal-${i}`,
        repoRoot: clone,
        status: "done",
        completedAt: completed.updatedAt + i + 1,
        updatedAt: completed.updatedAt + i + 1,
      }),
    );
  }
  assert.equal(r.getTask("binding-current"), undefined);

  const restarted = new Registry();
  // The daemon restores both owners: TaskManager applies the completed task's merge
  // quorum before writing dependent edges, including for sources pruned from memory.
  const restartedTasks = new TaskManager(restarted);
  assert.equal(restarted.getTask("binding-current"), undefined);
  restarted.applyDiscovery([
    mkDiscovered({
      syntheticId: sessionId,
      cwd: clone,
      gitBranch: "feat/current-binding",
      gitRoot: clone,
      repoRoot: clone,
    }),
  ]);
  const currentEpisode = restarted.workEpisodeForSession(sessionId)!;
  restarted.reconcilePrs(
    new Map([
      [
        sessionId,
        {
          url: "https://github.com/example/repo/pull/99",
          number: 99,
          state: "merged" as const,
          checks: "passing" as const,
          branch: "feat/current-binding",
          agentSessionId,
          episodeId: currentEpisode.episodeId,
          createdAt: currentEpisode.startedAt,
          mergedAt: Date.now(),
          headSha: "current-head",
          worktreeHeadSha: "current-head",
        },
      ],
    ]),
    new Set(),
  );

  assert.ok(restarted.getTask("wait-current")?.dependencies[0]?.satisfiedAt);
  assert.equal(restarted.getTask("wait-previous")?.dependencies[0]?.satisfiedAt, null);
  assert.deepEqual(restartedTasks.dependencyBlockers(restarted.getTask("wait-current")!), []);
  restartedTasks.stopMissionSessionClosures();
  await restartedTasks.settleWorktreeReturns();
});

test("assignment binds only after reset identity is resolved", async () => {
  const { r, tasks, sessionId, clone, agentSessionId } = setupInRepo(
    "mission-assign-late-clear-",
    { gitBranch: "main" },
  );
  r.upsertTask(mkTask({ repoRoot: clone, title: "Assigned after clear" }));

  const assigned = await tasks.assign("t1", sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
  });
  assert.equal(assigned.ok, true, assigned.error);
  const assignedEpisode = r.workEpisodeForSession(sessionId)!;
  assert.equal(assignedEpisode.agentSessionId, agentSessionId);
  assert.equal(assignedEpisode.awaitingAgentRebind, false);
  assert.equal(r.getTask("t1")?.sessionId, sessionId);

  const reboundAgentSessionId = `${agentSessionId}-after-clear`;
  r.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: reboundAgentSessionId,
    cwd: clone,
    transcriptPath: null,
    env: {},
  });
  const reboundEpisode = r.workEpisodeForSession(sessionId)!;
  assert.notEqual(reboundEpisode.episodeId, assignedEpisode.episodeId);
  assert.equal(reboundEpisode.agentSessionId, reboundAgentSessionId);
  assert.equal(reboundEpisode.awaitingAgentRebind, false);
  assert.equal(r.getTask("t1")?.sessionId, null);
});

test("an agent that went busy between the checks and the reset is not reset anyway", async () => {
  // The idle check happens several git invocations before the reset, and the reset
  // itself spends up to 30s in a fetch. An agent a human woke up inside that window
  // must not have its checkout taken apart under them.
  const { r, tasks, sessionId, clone, agentSessionId } = setupInRepo("mission-assign-woke-");
  r.upsertTask(mkTask({ repoRoot: clone }));
  const res = await tasks.assign("t1", sessionId, {
    confirmReset: true,
    reset: cleanReset,
    paneReady: async () => {
      // The human types at their agent while we are still deciding.
      r.applyHook({
        agent: "claude",
        event: "UserPromptSubmit",
        sessionId: agentSessionId,
        cwd: clone,
        transcriptPath: null,
        env: {},
        prompt: "actually, do this instead",
      });
      return { ok: true };
    },
  });
  assert.equal(res.ok, false);
  assert.match(res.error!, /stopped being idle/);
  assert.equal(r.getTask("t1")?.status, "backlog");
});

test("a /clear the agent was never seen acting on fails the assign rather than claiming it", async () => {
  // `sendText` returns as soon as tmux takes the keystrokes, so a `/clear` processed
  // AFTER the prompt is pasted wipes that prompt off the composer - and the pane read
  // that follows the paste then finds nothing pending and calls it a success. That is a
  // task marked running with nothing running it. Unconfirmed means unassigned.
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-unclear-");
  let typed = false;
  r.upsertTask(mkTask({ repoRoot: clone }));
  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    reset: async () => ({ ok: true, error: null, root: clone, cleared: false, detached: true }),
    inject: async () => {
      typed = true;
      return { ok: true, pasted: true, submitVerified: true };
    },
  });
  assert.equal(res.ok, false);
  assert.match(res.error!, /clear/);
  assert.equal(typed, false, "the prompt must not be typed behind an unconfirmed /clear");
  assert.equal(r.getTask("t1")?.status, "backlog");
});

// ---- the reset that hands the agent over clean -----------------------------------------
//
// A reused agent keeps its own checkout, so without this it inherits the last task's
// branch and context: the new work stacks onto a change that may still be out for
// review, and a later shipping action seeing a non-default branch can push onto it,
// putting two unrelated tasks in one PR.
//
// The reset is destructive and unattended, which is why the guard in front of it refuses
// rather than proceeding. Nobody confirmed this one.

test("a checkout holding uncommitted work refuses the assign instead of resetting over it", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-dirty-");
  writeFileSync(join(clone, "keep.txt"), "base\nwork in progress\n");
  r.upsertTask(mkTask({ repoRoot: clone }));

  const res = await tasks.assign("t1", sessionId, { paneReady, confirmReset: true });
  assert.equal(res.ok, false);
  assert.match(res.error!, /cannot be reset/);
  assert.equal(res.scope, "session", "the checkout is the agent's problem, not the task's");
  // The refusal has to be the whole story: the task is still droppable, and - the part
  // that would be unrecoverable - the work is still on disk.
  assert.equal(r.getTask("t1")?.status, "backlog");
  assert.equal(readFileSync(join(clone, "keep.txt"), "utf8"), "base\nwork in progress\n");
});

test("a commit that never reached origin is work too, and refuses the same way", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-ahead-");
  writeFileSync(join(clone, "keep.txt"), "base\nshipped locally\n");
  gitIn(clone, "commit", "-qam", "work nobody pushed");
  r.upsertTask(mkTask({ repoRoot: clone }));

  const res = await tasks.assign("t1", sessionId, { paneReady, confirmReset: true });
  assert.equal(res.ok, false);
  assert.match(res.error!, /cannot be reset/);
  assert.equal(gitIn(clone, "log", "-1", "--format=%s"), "work nobody pushed");
});

test("a clean agent is reset onto origin's default branch and released from its own", async () => {
  // The state a recycled agent is actually in: it shipped, the branch is pushed, and it
  // went idle still standing on it. Assign must hand the next task a checkout that looks
  // like a freshly dispatched one - on origin's commit, holding no branch.
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-clean-");
  gitIn(clone, "checkout", "-qb", "feature/shipped");
  const originHead = gitIn(clone, "rev-parse", "origin/main");

  r.upsertTask(mkTask({ repoRoot: clone }));
  // Confirmed, because releasing that branch is a loss the drop has to be told about -
  // see the confirmation cases below. The REAL reset runs here, which is the point.
  const res = await tasks.assign("t1", sessionId, { paneReady, confirmReset: true });

  assert.equal(gitIn(clone, "rev-parse", "HEAD"), originHead);
  // `--abbrev-ref` answers the literal string "HEAD" on a detached checkout, which is
  // the state a pooled worktree is handed out in.
  assert.equal(
    gitIn(clone, "rev-parse", "--abbrev-ref", "HEAD"),
    "HEAD",
    "the finished branch must be released, or the next task commits onto its PR",
  );
  // These fixtures have no pane, so the `/clear` cannot be sent, let alone confirmed -
  // and an unconfirmed clear stops the assign rather than typing behind it.
  assert.equal(res.ok, false);
  assert.match(res.error!, /clear/);
  assert.equal(r.getTask("t1")?.status, "backlog");
});

test("a handed-over task starts on its own branch, and a main checkout stays on its default one", async () => {
  for (const detached of [true, false]) {
    const { r, tasks, sessionId, clone } = setupInRepo(`mission-assign-branch-${detached}-`);
    r.upsertTask(mkTask({ repoRoot: clone, title: "Fix the thing" }));
    let typedOn = "";
    const res = await tasks.assign("t1", sessionId, {
      paneReady,
      reset: async () => {
        if (detached) gitIn(clone, "checkout", "-q", "--detach");
        return { ...(await cleanReset()), root: clone, detached };
      },
      inject: async () => {
        typedOn = gitIn(clone, "rev-parse", "--abbrev-ref", "HEAD");
        return { ok: true, pasted: true, submitVerified: true };
      },
    });
    assert.equal(res.ok, true, res.ok ? "" : res.error);
    assert.equal(typedOn, detached ? "harness/fix-the-thing-t1" : "main", "the branch exists before the agent reads its prompt");
    assert.equal(gitIn(clone, "rev-parse", "HEAD"), gitIn(clone, "rev-parse", "origin/main"));
  }
});

test("assignment does not type before reset identity proof arrives", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-identity-proof-");
  r.upsertTask(mkTask({ repoRoot: clone }));
  let typed = false;

  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    reset: async () => ({
      ...(await cleanReset()),
      workIdentityReady: false,
    }),
    inject: async () => {
      typed = true;
      return { ok: true, pasted: true, submitVerified: true };
    },
  });

  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /work identity/);
  assert.equal(typed, false);
  assert.equal(r.getTask("t1")?.status, "backlog");
});

// ---- asking before spending what the reset cannot give back ------------------------------
//
// `resetWouldDestroyWork` only covers what git holds. The work queue, the agent's context
// and the branch name are losses origin cannot undo, and the drag gesture used to spend
// all three with no dialog at all - while the identical operation behind the card's reset
// control has a confirm and a loss preview. So the daemon refuses and says what it would
// cost; saying yes is the same POST with the flag set.

test("an agent holding a work queue refuses the drop, and changes nothing while it asks", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-queue-");
  const queues = new QueueManager(r);
  assert.ok(queues.add(sessionId, "finish the migration"), "the fixture must hold a queue");
  gitIn(clone, "checkout", "-qb", "feature/held");
  r.upsertTask(mkTask({ repoRoot: clone }));

  const res = await tasks.assign("t1", sessionId, { paneReady });
  assert.equal(res.ok, false);
  assert.equal(res.scope, "session");
  // The breakdown travels WITH the refusal, so the dialog and the action cannot disagree
  // about a queue that moved in between.
  assert.equal(res.resetConfirm?.queuedItems, 1);
  assert.equal(res.resetConfirm?.branch, "feature/held");
  assert.equal(res.resetConfirm?.clearsContext, false, "this fixture has no pane to clear");
  // Nothing may have happened while it was only asking.
  assert.equal(r.getSession(sessionId)?.queue?.openCount, 1, "the queue is intact");
  assert.equal(r.getTask("t1")?.status, "backlog");
  assert.equal(gitIn(clone, "rev-parse", "--abbrev-ref", "HEAD"), "feature/held");
});

test("the same drop with the confirmation goes through", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-queue-yes-");
  const queues = new QueueManager(r);
  assert.ok(queues.add(sessionId, "finish the migration"));
  r.upsertTask(mkTask({ repoRoot: clone }));

  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
    confirmReset: true,
  });
  assert.equal(res.ok, true);
  assert.equal(r.getTask("t1")?.status, "running");
});

for (const expires of ["before reset", "during reset"] as const) {
  test(`live expiry ${expires} respects the confirmed reset boundary`, async (t) => {
    const { liveRun } = await import("../src/server/live-run.ts");
    const { r, tasks, sessionId, agentSessionId, clone } = setupInRepo("mission-assign-confirmed-drain-");
    const queues = new QueueManager(r);
    const item = queues.add(sessionId, "finish the migration");
    assert.ok(item);
    const turn = createPendingTurn({ id: `${agentSessionId}-queued`, noteKey: agentSessionId, text: "old conversation follow-up", now: 1 });
    r.refreshPendingTurns(agentSessionId);
    r.upsertTask(mkTask({ repoRoot: clone }));
    const oldEpisode = r.workEpisodeForSession(sessionId)?.episodeId;
    const newAgentSessionId = `${agentSessionId}-after-clear`;
    const inFlight = liveRun.inFlight;
    let admitting = true;
    let resetStarted = false;
    let posted = false;
    t.mock.method(liveRun, "allowsStart", () => admitting);

    const result = await tasks.assign("t1", sessionId, {
      confirmReset: true,
      paneReady: async () => {
        if (expires === "before reset") admitting = false;
        return { ok: true };
      },
      reset: (session) => resetSession(r, session, true, async () => {
        resetStarted = true;
        assert.equal(liveRun.inFlight, inFlight + 1, "the admitted reset still has a drain owner");
        admitting = false;
        // The runtime clear has taken effect. Use real reset cleanup with a fake runtime.
        r.applyHook({ agent: "claude", event: "Stop", sessionId: newAgentSessionId, cwd: clone, transcriptPath: null, env: {} });
        return cleanReset();
      }),
      inject: async (_session, _text, _deps, beforeWrite) => {
        const refused = beforeWrite?.("preflight");
        if (refused) return { ok: false, error: refused, pasted: false, submitVerified: false };
        posted = true;
        return { ok: true, pasted: true, submitVerified: true };
      },
    });

    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /draining/);
    assert.equal(posted, false);
    assert.equal(r.getTask("t1")?.status, "backlog");
    assert.equal(r.getTask("t1")?.sessionId, null);
    assert.equal(liveRun.inFlight, inFlight);
    assert.equal(resetStarted, expires === "during reset");
    if (expires === "before reset") {
      assert.equal(r.workEpisodeForSession(sessionId)?.episodeId, oldEpisode);
      assert.equal(queues.getItem(item.id)?.state, "queued");
      assert.deepEqual(listPendingTurns(agentSessionId).map(({ id }) => id), [turn.id]);
    } else {
      assert.notEqual(r.workEpisodeForSession(sessionId)?.episodeId, oldEpisode);
      assert.equal(r.getSession(sessionId)?.agentSessionId, newAgentSessionId);
      assert.equal(queues.getItem(item.id), undefined);
      assert.deepEqual(listPendingTurns(agentSessionId), []);
      assert.deepEqual(listPendingTurns(newAgentSessionId), [], "old turns must not follow the new conversation");
    }
  });
}

test("a clean, queue-less agent takes the drop with no confirmation at all", async () => {
  // The gesture must stay one gesture where there is nothing to lose: a pooled worktree
  // is handed out detached with an empty queue, which is exactly this shape.
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-nothing-");
  gitIn(clone, "checkout", "-q", "--detach");
  r.upsertTask(mkTask({ repoRoot: clone }));

  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.resetConfirm, undefined);
  assert.equal(r.getTask("t1")?.status, "running");
});

test("an unused starting branch is nothing to lose, and one holding commits is asked about", async () => {
  for (const worked of [false, true]) {
    const { r, tasks, sessionId, clone } = setupInRepo(`mission-assign-starting-${worked}-`);
    gitIn(clone, "checkout", "-qb", "harness/earlier-task-abc123");
    if (worked) {
      gitIn(clone, "commit", "-q", "--allow-empty", "-m", "shipped");
      gitIn(clone, "push", "-q", "origin", "HEAD");
    }
    r.upsertTask(mkTask({ repoRoot: clone }));
    const res = await tasks.assign("t1", sessionId, {
      paneReady,
      reset: cleanReset,
      inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
    });
    assert.equal(res.ok, !worked, res.error ?? "");
    assert.equal(res.resetConfirm?.branch, worked ? "harness/earlier-task-abc123" : undefined);
  }
});

const PLAN_DECISIONS = [{ id: "q", question: "Which linter?", options: [{ id: "a", label: "biome" }, { id: "b", label: "eslint" }] }];

/**
 * File a plan form the way `request_plan_decisions` does and have the operator snooze it. Reviews
 * live in the shared test database by session id, so each case below names its own session.
 */
function snoozePlan(r: InstanceType<typeof Registry>, sessionId: string): void {
  const reviews = new ReviewManager(r);
  const plan = reviews.create(sessionId, "plan-decisions", "Linter rollout plan", "# Linter rollout", PLAN_DECISIONS, { waitMode: "message" });
  reviews.snooze(plan.id, 60 * 60_000, { mode: "hold" });
}

test("an agent holding on a plan form the operator snoozed is not handed a task; the same agent without one is", async () => {
  // Snoozed: in neither count, so the agent reads idle and not amber, but its plan is unapproved.
  const held = setupInRepo("mission-assign-snoozed-plan-", { syntheticId: "sid-snoozed-plan" });
  gitIn(held.clone, "checkout", "-q", "--detach");
  held.r.upsertTask(mkTask({ repoRoot: held.clone }));
  snoozePlan(held.r, held.sessionId);
  assert.equal(held.r.getSession(held.sessionId)?.pendingReviews, 0);
  assert.equal(held.r.getSession(held.sessionId)?.snoozedPlanForms, 1);
  const refused = await held.tasks.assign("t1", held.sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
  });
  assert.equal(refused.ok, false);
  assert.match(refused.error!, /review waiting on you/);
  assert.equal(held.r.getTask("t1")?.status, "backlog");

  // Control: the identical drop onto an agent with nothing snoozed goes through.
  const free = setupInRepo("mission-assign-unsnoozed-plan-", { syntheticId: "sid-unsnoozed-plan" });
  gitIn(free.clone, "checkout", "-q", "--detach");
  free.r.upsertTask(mkTask({ repoRoot: free.clone }));
  const taken = await free.tasks.assign("t1", free.sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
  });
  assert.equal(taken.ok, true, taken.error);
});

test("a plan form snoozed between the first check and the reset stops the assign at the fresh check", async () => {
  // The first check passes on an agent with nothing outstanding; while the handover probes the
  // pane, its agent files a plan and the operator snoozes it. The fresh re-read must refuse.
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-snoozed-midway-", { syntheticId: "sid-snoozed-midway" });
  gitIn(clone, "checkout", "-q", "--detach");
  r.upsertTask(mkTask({ repoRoot: clone }));
  let probed = false;
  const res = await tasks.assign("t1", sessionId, {
    reset: cleanReset,
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
    paneReady: async () => {
      probed = true;
      snoozePlan(r, sessionId);
      return { ok: true };
    },
  });
  assert.equal(probed, true, "the first check passed and the handover reached the pane probe");
  assert.equal(res.ok, false);
  assert.match(res.error!, /stopped being idle/);
  assert.equal(r.getTask("t1")?.status, "backlog");
});

/**
 * The handover renames the terminal, so a reused agent is titled by its work the way a
 * freshly dispatched one is.
 *
 * The bug this pins: a backlog item scheduled onto an idle agent left the card reading
 * whatever the agent was called before - the pooled worktree it was handed out as, or the
 * task it finished ten minutes ago - while it ran something else entirely. Everything else
 * about an assign already says "fresh start" (branch back to origin's default, queue
 * dropped, context cleared); the name was the one thing left behind.
 */
/**
 * The board's drag, in the arguments the drop actually sends.
 *
 * `dropTaskOnSession` calls `api.assignTask(id, session.id, true)`, which posts
 * `{sessionId, overrideDisabled: true, confirmReset: false}`, and the route forwards those
 * two flags verbatim. `e2e/specs/backlog-reorder.spec.ts` proves in a browser that a card
 * dropped on an idle agent's tile produces exactly that request and no reorder; this is the
 * other half of the same claim - that this request HANDS THE TASK OVER.
 *
 * The browser proves that end to end, against a real tmux pane - so this is not standing in
 * for a claim nothing else can reach. It is here for what a unit test is good at and a
 * browser is not: naming the EXACT arguments the drop sends, and pinning each field of the
 * resulting state on its own, in milliseconds and without a terminal. `worktreePath: null`
 * is the one worth stating - an assignment reuses the agent's checkout rather than
 * provisioning one, which is what makes it a different operation from a dispatch.
 */
test("the drop's own arguments hand the task to the agent", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-drop-args-");
  gitIn(clone, "checkout", "-q", "--detach");
  r.upsertTask(mkTask({ repoRoot: clone, title: "Hand me over" }));

  let prompt = "";
  const res = await tasks.assign("t1", sessionId, {
    // Exactly what `POST /api/tasks/:id/assign` derives from the drop's body.
    overrideDisabled: true,
    confirmReset: false,
    paneReady,
    reset: cleanReset,
    inject: async (_session, text) => { prompt = text; return { ok: true, pasted: true, submitVerified: true }; },
  });

  assert.equal(res.ok, true, res.error);
  assert.match(prompt, /Plan inputs and discovery/);
  assert.ok(prompt.includes(`${clone}/docs/plans`));
  assert.match(prompt, /local plans .*plans/);
  assert.equal(res.resetConfirm, undefined, "a clean agent is handed the task with no question");
  // The outcome the gesture promises: the task is no longer in the backlog, and it is on
  // the agent that was dropped onto.
  const handed = r.getTask("t1");
  assert.equal(handed?.status, "running");
  assert.equal(handed?.sessionId, sessionId);
  // And it owns no checkout of its own - the agent kept the one it had, which is the
  // difference between a handover and a dispatch.
  assert.equal(handed?.worktreePath, null);
});

test("an assign hands over an older task with the work unit it stored first", async () => {
  // Its own id: an earlier case assigned `t1`, which gave that row an id that, rightly, stays.
  // A backlog row filed before work units existed: no id in memory or on disk. The assign gives
  // it one before anything else, so by the time the prompt is typed the row already holds it,
  // and the task the agent now runs carries that same stored value.
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-work-unit-");
  gitIn(clone, "checkout", "-q", "--detach");
  r.upsertTask(mkTask({ id: "older-work-unit", repoRoot: clone, workUnitId: null }));
  assert.equal(getStoredTask("older-work-unit")?.workUnitId, null);

  let storedAtPrompt: string | null | undefined;
  const res = await tasks.assign("older-work-unit", sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async () => {
      storedAtPrompt = getStoredTask("older-work-unit")?.workUnitId;
      return { ok: true, pasted: true, submitVerified: true };
    },
  });
  assert.equal(res.ok, true, res.error);
  const stored = getStoredTask("older-work-unit")?.workUnitId;
  assert.match(String(stored), /^wu_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(storedAtPrompt, stored, "saved before the assign typed the task");
  const handed = r.getTask("older-work-unit");
  assert.equal(handed?.status, "running");
  assert.equal(handed?.sessionId, sessionId);
  assert.equal(handed?.workUnitId, stored, "the assigned task carries the stored id");
});

test("a handover names the agent's terminal after the task it just took", async () => {
  const { r, tasks, sessionId, clone } = setupOnTmux("mission-assign-rename-", "pool-worktree-3");
  gitIn(clone, "checkout", "-q", "--detach");
  r.upsertTask(mkTask({ repoRoot: clone, title: "Fix flaky worktree cleanup" }));

  const renamed: Array<{ from: string; to: string }> = [];
  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
    rename: async (s, name) => {
      renamed.push({ from: muxHandle(s)!.session, to: name });
      return { ok: true };
    },
  });

  assert.equal(res.ok, true, res.error);
  assert.deepEqual(renamed, [{ from: "pool-worktree-3", to: "Fix flaky worktree cleanup" }]);
  // Applied to the live card too, not just to tmux - the whole point is the board.
  const s = r.getSession(sessionId)!;
  assert.equal(s.name, "Fix flaky worktree cleanup");
  assert.equal(muxHandle(s)?.session, "Fix flaky worktree cleanup");
});

test("a rename that fails does not un-run a task the agent is already working on", async () => {
  // The prompt has been typed by the time the rename is attempted. Failing the assign
  // here would send a task an agent is actively working on back to the backlog, to be
  // handed to a second agent - a far worse outcome than a stale name.
  const { r, tasks, sessionId, clone } = setupOnTmux("mission-assign-rename-fail-", "old-name");
  gitIn(clone, "checkout", "-q", "--detach");
  r.upsertTask(mkTask({ repoRoot: clone, title: "Add dark mode" }));

  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
    rename: async () => {
      throw new Error("tmux went away");
    },
  });

  assert.equal(res.ok, true, res.error);
  assert.equal(r.getTask("t1")?.status, "running");
  assert.equal(r.getSession(sessionId)?.name, "old-name", "the old name simply stands");
});

test("a name another task's teardown still aims at is not taken", async () => {
  // `Task.homeName` aims the home teardown (`killHome`). Renaming onto a name a task still
  // records - a multiplexer frees a dead session's name for immediate reuse, so this is
  // reachable without any collision among live sessions - would point that task's teardown at this
  // live agent. Answered the way `spawnUniquely` answers it: retry under a unique name.
  const { r, tasks, sessionId, clone } = setupOnTmux("mission-assign-rename-taken-", "old-name");
  gitIn(clone, "checkout", "-q", "--detach");
  r.upsertTask(mkTask({ repoRoot: clone, title: "Ship the thing" }));
  r.upsertTask(
    mkTask({
      id: "t2",
      status: "done",
      homeName: "Ship the thing",
      worktreePath: "/some/other/worktree",
    }),
  );

  const tried: string[] = [];
  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
    rename: async (_s, name) => {
      tried.push(name);
      return { ok: true };
    },
  });

  assert.equal(res.ok, true, res.error);
  assert.deepEqual(tried, ["Ship the thing-t1"], "the contested name was never attempted");
  assert.equal(r.getSession(sessionId)?.name, "Ship the thing-t1");
});

test("an agent with no terminal handle is left alone rather than failed", async () => {
  // Its card is named after its process, and there is nothing to rename. The task still
  // lands - a session we cannot title is not a session we refuse work to.
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-rename-none-");
  gitIn(clone, "checkout", "-q", "--detach");
  r.upsertTask(mkTask({ repoRoot: clone, title: "Name me" }));

  let called = false;
  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
    rename: async () => {
      called = true;
      return { ok: true };
    },
  });

  assert.equal(res.ok, true, res.error);
  assert.equal(called, false);
  assert.equal(r.getSession(sessionId)?.name, "agent");
});

test("a refusal says whether the TASK or the SESSION was the problem", async () => {
  // The autopilot parks a session for ten minutes after a session-scoped refusal. A
  // human dispatching a task between the machine's decision and its request must not
  // cost a perfectly free agent that parking - so a task-scoped refusal says so.
  const { r, tasks, sessionId } = setup();
  r.upsertTask(mkTask({ status: "running" }));
  assert.equal((await tasks.assign("t1", sessionId)).scope, "task");
  assert.equal((await tasks.assign("nope", sessionId)).scope, "task");
  // A backlog task, so the refusal below is about the session and nothing else.
  r.upsertTask(mkTask({ id: "t2" }));
  assert.equal((await tasks.assign("t2", "no-such-session")).scope, "session");
});

test("an assigned task never claims a worktree - cancel must not remove one", () => {
  // The invariant behind the whole feature: an assigned task borrows an agent that
  // already had a checkout, so it owns no worktree. If `worktreePath` were ever set
  // to the agent's own cwd, cancelling the task would run
  // `git worktree remove --force` over a directory the harness did not create - very
  // possibly the operator's real working copy.
  const r = new Registry();
  r.upsertTask(mkTask({ status: "running", sessionId: "sid", dispatchedAt: 2000 }));
  const t = r.getTask("t1")!;
  assert.equal(t.worktreePath, null);
  assert.equal(t.provider, null);
  // And no terminal home of ours, which is what stops `cancel` killing the agent.
  assert.equal(t.homeName, null);
});

test("a task assigned to a session decorates that session's card, with no worktree to match on", () => {
  // Dispatched tasks correlate to their agent by worktree path. An assigned one has
  // none, so it must correlate by session id instead - otherwise the board would
  // show an agent working with no sign of what it was given.
  const r = new Registry();
  r.applyDiscovery([mkDiscovered()]);
  const id = r.snapshot().sessions[0]!.id;
  r.upsertTask(mkTask({ status: "running", sessionId: id, title: "Wire it up" }));
  const s = r.snapshot().sessions.find((x) => x.id === id);
  assert.equal(s?.task?.id, "t1");
  assert.equal(s?.task?.title, "Wire it up");
});

// ---- a scout assigned to an agent that was already running -------------------------------
//
// Assignment types into a LIVE process, so it cannot change what that process's launch
// pre-approved. A scout finishes by calling `submit_scout_artifacts`, and the two things that
// can go wrong here are opposite: handing a scout to an agent that provably cannot submit
// (the bundle is not on this machine), and handing one the report requirement never reached.
// Both are checked before the destructive reset, because after it the agent's checkout, queue
// and context are already gone.

test("a scout is refused before the reset when the MCP bundle cannot be launched", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-scout-nomcp-");
  gitIn(clone, "checkout", "-qb", "feature/mine");
  r.upsertTask(mkTask({ repoRoot: clone, kind: "scout" }));
  let reset = false;

  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    confirmReset: true,
    // The one honest question an assignment can ask: is our MCP bundle on this machine at
    // all? Whether THAT process registered it is a property of a launch we did not make.
    missionMcpDescriptor: async () => null,
    reset: async () => {
      reset = true;
      return cleanReset();
    },
  });

  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /scout/);
  assert.match(res.error ?? "", /MCP server is not built/);
  assert.equal(reset, false, "nothing may be done to an agent that cannot finish the task");
  assert.equal(r.getTask("t1")?.status, "backlog");
  assert.equal(
    gitIn(clone, "rev-parse", "--abbrev-ref", "HEAD"),
    "feature/mine",
    "the checkout is untouched - the refusal happens before the reset",
  );
});

test("a scout is refused before the reset when the built bundle lacks its submission tool", async () => {
  // The sibling of the refusal above, for the case that reads as a HEALTHY install: the
  // bundle is on this machine, it starts, it answers - it just does not publish
  // `submit_scout_artifacts`, because `dist/mcp/server.mjs` is rebuilt only by
  // `npm run build` and ignored by git, so it sits behind the source that added the tool.
  //
  // Everything below this point strips the agent - detaches its checkout, drops its queue,
  // wipes its context - so admitting it here costs an operator their working tree for a task
  // that provably cannot finish. Existence was the honest question right up until a stale
  // bundle made "present" and "usable" different answers.
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-scout-stale-mcp-");
  gitIn(clone, "checkout", "-qb", "feature/mine");
  r.upsertTask(mkTask({ repoRoot: clone, kind: "scout" }));
  let reset = false;

  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    confirmReset: true,
    missionMcpDescriptor: async () => ({
      serverName: "mission-control",
      command: "node",
      args: ["server.mjs"],
      env: {},
    }),
    verifyMissionMcpToolsForRunningSession: async () => ({
      ok: false as const,
      reason:
        "Mission Control's MCP server at /dist/mcp/server.mjs does not publish " +
        "submit_scout_artifacts. Run: npm run build",
    }),
    reset: async () => {
      reset = true;
      return cleanReset();
    },
  });

  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /scout/);
  assert.match(res.error ?? "", /submit_scout_artifacts/, "name the tool that is missing");
  assert.match(res.error ?? "", /npm run build/, "name the fix");
  assert.equal(reset, false, "nothing may be done to an agent that cannot finish the task");
  assert.equal(r.getTask("t1")?.status, "backlog");
  assert.equal(
    gitIn(clone, "rev-parse", "--abbrev-ref", "HEAD"),
    "feature/mine",
    "the checkout is untouched - the refusal happens before the reset",
  );
});

test("a scout is refused before the reset when the agent predates the current bundle", async () => {
  // The bug a disk-only content check hides. This agent is ALREADY RUNNING: its MCP server is a
  // child it spawned at launch, holding whatever `dist/mcp/server.mjs` contained then. Rebuild
  // the bundle afterwards - which is exactly what an operator does on being told to - and a
  // probe of the file on disk answers perfectly for a process this agent is not using. The
  // assignment would proceed, reset the agent's checkout, and hand it a task it still cannot
  // submit, which is the failure the whole guard exists to prevent.
  //
  // Driven through the REAL check with a real bundle rather than an injected verdict: the claim
  // under test is the ordering of two timestamps, and stubbing it would assert nothing.
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-scout-rebuilt-", {
    startedAt: Date.now() - 3_600_000,
  });
  gitIn(clone, "checkout", "-qb", "feature/mine");
  r.upsertTask(mkTask({ repoRoot: clone, kind: "scout" }));
  let reset = false;

  // A complete, healthy bundle - written NOW, so it postdates the agent by an hour. Nothing is
  // wrong with this file; it is simply not the one that agent loaded.
  const prior = process.env.MISSION_MCP_SERVER;
  process.env.MISSION_MCP_SERVER = writeMcpFixture(join(home, "rebuilt-bundle.mjs"), [
    ...MISSION_MCP_TOOLS,
  ]);
  let res;
  try {
    res = await tasks.assign("t1", sessionId, {
      paneReady,
      confirmReset: true,
      reset: async () => {
        reset = true;
        return cleanReset();
      },
    });
  } finally {
    if (prior === undefined) delete process.env.MISSION_MCP_SERVER;
    else process.env.MISSION_MCP_SERVER = prior;
  }

  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /rebuilt after this agent started/);
  assert.match(res.error ?? "", /Restart the session/, "the fix is a restart, not another build");
  assert.equal(reset, false, "nothing may be done to an agent that cannot finish the task");
  assert.equal(r.getTask("t1")?.status, "backlog");
  assert.equal(
    gitIn(clone, "rev-parse", "--abbrev-ref", "HEAD"),
    "feature/mine",
    "the checkout is untouched - the refusal happens before the reset",
  );
});

test("a scout is refused before reset when its scoped submission credential cannot be provisioned", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-scout-no-credential-");
  r.upsertTask(mkTask({ repoRoot: clone, kind: "scout" }));
  let reset = false;

  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    confirmReset: true,
    missionMcpDescriptor: async () => ({
      serverName: "mission-control",
      command: "node",
      args: ["server.mjs"],
      env: {},
    }),
    // That descriptor names no real bundle, because this test is about the step AFTER the
    // MCP checks. The content guard beside them would refuse to handshake with it - rightly -
    // so it is answered here. `mission-mcp.test.ts` runs the real handshake, and
    // `dispatcher-runtime.test.ts` drives a real stale bundle through a real launch.
    verifyMissionMcpToolsForRunningSession: async () => ({ ok: true as const }),
    provisionScoutCredential: () => {
      throw new Error("credential state is read-only");
    },
    reset: async () => {
      reset = true;
      return cleanReset();
    },
  });

  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /could not authorize this scout's submission channel/);
  assert.equal(reset, false);
  assert.equal(r.getTask("t1")?.status, "backlog");
});

/**
 * An assignment asks about EVERY tool it needs, not just its kind's.
 *
 * The two requirements are independent: a scout needs its report tool, and a task with a
 * Persona workflow armed needs the evidence tool. A scout carrying such a workflow needs both,
 * and asking only about the first would admit a bundle that publishes only the older of the
 * two - the same stale `dist/` the sibling case above exists for, one tool later.
 */
test("an assignment verifies every submission tool the task needs", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-scout-workflow-mcp-");
  gitIn(clone, "checkout", "-qb", "feature/mine");
  r.upsertTask(mkTask({ repoRoot: clone, kind: "scout", workflowId: "w-evidence" }));
  tasks.registerWorkflowEvidenceEligibility((task) => Boolean(task.workflowId));
  let asked: readonly string[] = [];
  let reset = false;

  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    confirmReset: true,
    missionMcpDescriptor: async () => ({
      serverName: "mission-control",
      command: "node",
      args: ["server.mjs"],
      env: {},
    }),
    verifyMissionMcpToolsForRunningSession: async (required) => {
      asked = required;
      return {
        ok: false as const,
        reason:
          "Mission Control's MCP server at /dist/mcp/server.mjs does not publish "
          + "submit_workflow_evidence. Run: npm run build",
      };
    },
    reset: async () => {
      reset = true;
      return cleanReset();
    },
  });

  assert.deepEqual(
    [...asked],
    ["submit_scout_artifacts", "submit_workflow_evidence"],
    "both requirements are asked about in one question",
  );
  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /with a workflow that accepts evidence/);
  assert.match(res.error ?? "", /submit_workflow_evidence/, "name the tool that is missing");
  assert.equal(reset, false, "nothing may be done to an agent that cannot finish the task");
  assert.equal(r.getTask("t1")?.status, "backlog");
});

test("a task whose session submits its own work needs submit_work, and is told about it", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-submit-work-");
  gitIn(clone, "checkout", "-qb", "feature/mine");
  r.upsertTask(mkTask({ repoRoot: clone, kind: "ship", workflowId: "w-v2" }));
  tasks.registerSubmitWorkText((task) => (task.workflowId === "w-v2" ? "Hand it in with submit_work." : null));
  let publishes = false;
  let asked: readonly string[] = [];
  let typed = "";
  const assign = () => tasks.assign("t1", sessionId, {
    paneReady,
    confirmReset: true,
    missionMcpDescriptor: async () => ({ serverName: "mission-control", command: "node", args: ["server.mjs"], env: {} }),
    verifyMissionMcpToolsForRunningSession: async (required) => {
      asked = required;
      return publishes ? { ok: true as const } : { ok: false as const, reason: "it does not publish submit_work" };
    },
    reset: async () => cleanReset(),
    inject: async (_session, text) => {
      typed = text;
      return { ok: true, pasted: true, submitVerified: true };
    },
  });

  const refused = await assign();
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /takes the work through submit_work/);
  assert.deepEqual([...asked], ["submit_work"]);
  assert.equal(typed, "");

  publishes = true;
  assert.equal((await assign()).ok, true);
  assert.match(typed, /Hand it in with submit_work\./);
  assert.doesNotMatch(typed, /submit_workflow_evidence/);
});

test("a grill-first task is refused before the reset when the MCP bundle cannot be launched", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-grill-nomcp-");
  gitIn(clone, "checkout", "-qb", "feature/mine");
  r.upsertTask(mkTask({ repoRoot: clone, kind: "ship", grillFirst: true }));
  let reset = false;

  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    confirmReset: true,
    missionMcpDescriptor: async () => null,
    reset: async () => {
      reset = true;
      return cleanReset();
    },
  });

  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /Grill me first/);
  assert.match(res.error ?? "", /MCP server is not built/);
  assert.equal(reset, false, "nothing may be done to an agent that cannot run the interview");
  assert.equal(r.getTask("t1")?.status, "backlog");
  assert.equal(gitIn(clone, "rev-parse", "--abbrev-ref", "HEAD"), "feature/mine");
});

test("a grill-first task is refused before the reset when the bundle lacks request_plan_decisions", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-grill-stale-mcp-");
  gitIn(clone, "checkout", "-qb", "feature/mine");
  r.upsertTask(mkTask({ repoRoot: clone, kind: "ship", grillFirst: true }));
  let asked: readonly string[] = [];
  let reset = false;

  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    confirmReset: true,
    missionMcpDescriptor: async () => ({
      serverName: "mission-control",
      command: "node",
      args: ["server.mjs"],
      env: {},
    }),
    verifyMissionMcpToolsForRunningSession: async (required) => {
      asked = required;
      return {
        ok: false as const,
        reason:
          "Mission Control's MCP server at /dist/mcp/server.mjs does not publish "
          + "request_plan_decisions. Run: npm run build",
      };
    },
    reset: async () => {
      reset = true;
      return cleanReset();
    },
  });

  assert.deepEqual([...asked], ["request_plan_decisions"]);
  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /starts with Grill me first, and .*request_plan_decisions/);
  assert.equal(reset, false, "nothing may be done to an agent that cannot run the interview");
  assert.equal(r.getTask("t1")?.status, "backlog");
});

test("a grill-first task is refused before the reset when this session cannot load the grill skill", async () => {
  // The skill rung of the assignment seam, after the MCP checks have passed: Grill me first
  // opens with an action that invokes the grill skill, so a session that cannot load it - the
  // skill switched off, or a conversation still holding the skill set from before the last
  // change - would be reset and then told to run an interview it cannot start.
  const cases = [
    {
      name: "the grill skill is off",
      config: { enabled: true, skills: { grill: false } },
      startedAt: Date.now() + 1_000,
      error: /Enable Skills and the grill skill/,
    },
    {
      name: "the session predates the current skills",
      config: { enabled: true, skills: { grill: true } },
      // Started long before the generation moved, and never acknowledged the reload.
      startedAt: 0,
      error: /Wait for Claude Code to reload its skills/,
    },
  ] as const;
  for (const scenario of cases) {
    // Off first, so turning skills on (or the grill skill off) moves the generation now.
    applySkillsConfig({ enabled: false });
    // These existing sessions were discovered from outside Mission Control and rely on global links.
    assert.deepEqual(applySkillsConfig({ ...scenario.config, globalInstall: true }).refused, [], scenario.name);
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-grill-noskill-", { startedAt: scenario.startedAt });
    gitIn(clone, "checkout", "-qb", "feature/mine");
    r.upsertTask(mkTask({ repoRoot: clone, kind: "ship", grillFirst: true }));
    let reset = false;
    let typed = false;

    let res: Awaited<ReturnType<typeof tasks.assign>>;
    try {
      res = await tasks.assign("t1", sessionId, {
        paneReady,
        confirmReset: true,
        missionMcpDescriptor: async () => ({
          serverName: "mission-control",
          command: "node",
          args: ["server.mjs"],
          env: {},
        }),
        verifyMissionMcpToolsForRunningSession: async () => ({ ok: true as const }),
        reset: async () => {
          reset = true;
          return cleanReset();
        },
        inject: async () => {
          typed = true;
          return { ok: true, pasted: true, submitVerified: true };
        },
      });
    } finally {
      applySkillsConfig({ enabled: false, globalInstall: false });
    }

    assert.equal(res.ok, false, scenario.name);
    assert.match(res.error ?? "", scenario.error, scenario.name);
    assert.match(res.error ?? "", /A Grill me first task opens with the Grill session action/, scenario.name);
    assert.equal(res.scope, "task", scenario.name);
    assert.equal(reset, false, `${scenario.name}: nothing may be done to an agent that cannot run the interview`);
    assert.equal(typed, false, `${scenario.name}: and nothing is typed at it`);
    assert.equal(r.getTask("t1")?.status, "backlog", scenario.name);
    assert.equal(gitIn(clone, "rev-parse", "--abbrev-ref", "HEAD"), "feature/mine", `${scenario.name}: the checkout is untouched`);
  }
});

test("an assigned grill-first task is typed the resolved Grill action ahead of its contract, with request_plan_decisions verified", async () => {
  // The success path through the live-session seam. The two refusals above prove the tool
  // check runs; this proves a passing one ends in a prompt that actually opens with the
  // interview - the operator's edited Grill instruction, resolved against THIS session's
  // skills, ahead of the ship contract - rather than a ship prompt with nothing to grill.
  assert.deepEqual(applySkillsConfig({ enabled: true, globalInstall: true, skills: { grill: true } }).refused, []);
  // Started after the skills generation moved, so the watermark rung admits it the way it
  // admits any session launched on the current set.
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-grill-ok-", { startedAt: Date.now() + 1_000 });
  const actions = new SessionActionManager(r);
  const shipped = actions.get(GRILL_SESSION_ACTION_ID)!;
  const edited = `${shipped.promptMarkdown}\nAsk about rollout risk in the first round.\n`;
  assert.equal(actions.update(GRILL_SESSION_ACTION_ID, { expectedRevision: shipped.revision, promptMarkdown: edited }).ok, true);
  r.upsertTask(mkTask({ repoRoot: clone, kind: "ship", grillFirst: true, intent: "add archive exports" }));
  let asked: readonly string[] = [];
  let typed: string | null = null;

  let res: Awaited<ReturnType<typeof tasks.assign>>;
  try {
    res = await tasks.assign("t1", sessionId, {
      paneReady,
      confirmReset: true,
      missionMcpDescriptor: async () => ({
        serverName: "mission-control",
        command: "node",
        args: ["server.mjs"],
        env: {},
      }),
      verifyMissionMcpToolsForRunningSession: async (required) => {
        asked = required;
        return { ok: true as const };
      },
      reset: cleanReset,
      inject: async (_session, prompt) => {
        typed = prompt;
        return { ok: true, pasted: true, submitVerified: true };
      },
    });
  } finally {
    actions.reset(GRILL_SESSION_ACTION_ID, actions.get(GRILL_SESSION_ACTION_ID)!.revision);
    applySkillsConfig({ enabled: false, globalInstall: false });
  }

  assert.equal(res.ok, true, res.error);
  assert.deepEqual([...asked], ["request_plan_decisions"], "the decisions tool is required of this session");
  assert.ok(typed !== null, "the task was typed");
  const prompt: string = typed;
  assert.match(prompt, /^add archive exports/, "the operator's words stay first");
  const grill = prompt.indexOf(`${GRILL_FIRST_HEADING}\n`);
  assert.ok(grill > 0, "the Grill block was delivered");
  assert.ok(prompt.includes(`\n/grill\n\n${edited}`), "this session's skill line, then the EDITED instruction verbatim");
  assert.ok(prompt.indexOf("## Ship task completion handoff") > grill, "the ship contract still follows it");
});

test("assigned scout and ship prompts keep intent first and receive the shared authorization", async () => {
  for (const kind of ["scout", "ship"] as const) {
    const { r, tasks, sessionId, clone } = setupInRepo(`mission-assign-${kind}-contract-`);
    r.upsertTask(mkTask({ repoRoot: clone, kind, intent: "look into the resume path" }));
    let typed: string | null = null;
    let credentialScope: { taskId: string; cwd: string } | null = null;

    const res = await tasks.assign("t1", sessionId, {
      paneReady,
      confirmReset: true,
      missionMcpDescriptor: async () => ({
        serverName: "mission-control",
        command: "node",
        args: ["server.mjs"],
        env: {},
      }),
      // As above: a fake bundle, so the content guard is answered rather than pointed at it.
      verifyMissionMcpToolsForRunningSession: async () => ({ ok: true as const }),
      provisionScoutCredential: (taskId, cwd) => {
        credentialScope = { taskId, cwd };
        return "test-credential";
      },
      reset: cleanReset,
      inject: async (_session, prompt) => {
        typed = prompt;
        return { ok: true, pasted: true, submitVerified: true };
      },
    });

    assert.equal(res.ok, true, res.error);
    assert.ok(typed !== null, "the task was typed");
    assert.match(typed!, /^look into the resume path/, "the operator's own words stay first");
    assert.match(typed!, /Mission Control execution authorization/);
    assert.match(typed!, /already authorized you to commit the scoped work/);
    if (kind === "scout") {
      assert.deepEqual(credentialScope, { taskId: "t1", cwd: clone });
      assert.match(typed!, /docs\/reports\/<slug>\/report\.html/);
      assert.match(typed!, /submit_scout_artifacts/);
      assert.match(typed!, /Do NOT commit the report or other scout output/);
      assert.match(typed!, /unless the operator's task explicitly requests\s+a commit/);
      assert.match(typed!, /repoSlot: "repo-01"/, "the slot is issued for the session's own checkout");
    } else {
      assert.equal(credentialScope, null);
      assert.doesNotMatch(typed!, /docs\/reports\/<slug>\/report\.html/);
      assert.match(typed!, /Ship task completion handoff/);
      assert.match(typed!, /report that the work is complete and end this turn/);
      assert.match(typed!, /do not commit, push, create or update a pull request/);
    }
  }
});

// A plan's contract POINTS AT the two planning skills rather than restating them, so the
// question this seam has to answer is not "is a bundle on this machine" but "could THIS
// conversation load them". Both are asked before the destructive reset, for the same reason.

test("a plan is refused before the reset when its planning skills cannot be invoked", async () => {
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-plan-noskill-");
  gitIn(clone, "checkout", "-qb", "feature/mine");
  r.upsertTask(mkTask({ repoRoot: clone, kind: "plan" }));
  let reset = false;
  let typed = false;

  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    confirmReset: true,
    requirePlanSkills: () => ({
      ok: false,
      message:
        "Enable Skills and the html-plans skill before sending this instruction. "
        + "Switch them on under Settings → Skills, then dispatch again.",
    }),
    reset: async () => {
      reset = true;
      return cleanReset();
    },
    inject: async () => {
      typed = true;
      return { ok: true, pasted: true, submitVerified: true };
    },
  });

  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /Enable Skills and the html-plans skill/, "name the toggle");
  assert.match(res.error ?? "", /Settings → Skills/, "and where to find it");
  assert.equal(reset, false, "nothing may be done to an agent that cannot follow the contract");
  assert.equal(typed, false, "and nothing pointing at a skill it cannot load is pasted at it");
  assert.equal(r.getTask("t1")?.status, "backlog");
  assert.equal(
    gitIn(clone, "rev-parse", "--abbrev-ref", "HEAD"),
    "feature/mine",
    "the checkout is untouched - the refusal happens before the reset",
  );
});

test("an assigned plan is typed the invocations THAT SESSION could actually run", async () => {
  // The resolver is the session-scoped one, so what lands in the pane is what this
  // conversation can load - not what a freshly launched agent of the same harness could.
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-plan-contract-");
  const taskId = "assigned-plan-reservation";
  r.upsertTask(mkTask({ id: taskId, repoRoot: clone, kind: "plan", intent: "plan the archives reading UI" }));
  let typed: string | null = null;
  let askedAbout: string | null = null;
  let reservation: unknown;

  const res = await tasks.assign(taskId, sessionId, {
    paneReady,
    confirmReset: true,
    requirePlanSkills: (session) => {
      askedAbout = session.id;
      return { ok: true, commands: { htmlPlans: "/html-plans", phasedPlan: "/phased-plan" } };
    },
    reset: () => {
      reservation = openDb().prepare("SELECT plan_id, policy FROM managed_plan_reservations WHERE task_id = ?").get(taskId);
      assert.ok(reservation, "assignment reserves the plan before resetting the receiving session");
      return cleanReset();
    },
    inject: async (_session, prompt) => {
      typed = prompt;
      return { ok: true, pasted: true, submitVerified: true };
    },
  });

  assert.equal(res.ok, true, res.error);
  assert.deepEqual(openDb().prepare("SELECT plan_id, policy FROM managed_plan_reservations WHERE task_id = ?").get(taskId), reservation);
  assert.equal(askedAbout, sessionId, "resolved against the session being typed into");
  assert.ok(typed !== null, "the task was typed");
  assert.match(typed!, /^plan the archives reading UI/, "the operator's words come first, intact");
  assert.match(typed!, /--- Mission Control plan ---/);
  assert.match(typed!, /\/html-plans/, "the resolved invocation, verbatim");
  assert.match(typed!, /\/phased-plan/);
  assert.match(typed!, /request_plan_decisions/);
  assert.doesNotMatch(typed!, /submit_scout_artifacts/, "a plan is not handed a scout's contract");
});

// ---- task shaping on the handover ----

type ShapeTask = typeof import("../src/server/shaping/engine.ts").shapeTask;

const HANDOVER_SECTION = `${SHAPING_SECTION_PREAMBLE}\n\n### Acme guidance: Idempotent charges\nCharge once per key.`;

function setShaping(enabled: boolean): void {
  assert.equal(shapingFlags.applyFeatureFlagIntent({ kind: "flag", id: "task-shaping", enabled }).ok, true);
}

/** A shaper run answering with `section`, recording each input and whether the mark was up. */
function handoverStandIn(section: string, r: InstanceType<typeof Registry>) {
  const calls: Array<{ input: Parameters<ShapeTask>[0]; marked: boolean }> = [];
  const shapeTask: ShapeTask = async (input) => {
    calls.push({ input, marked: Boolean(r.getTask(input.context.taskId!)?.shapingContext) });
    return {
      section,
      entries: [],
      recheck: () => null,
      summary: {
        state: "ok", at: Date.now(), durationMs: 2, entries: 1, bytes: Buffer.byteLength(section), truncated: false,
        shapers: [{
          id: "acme", label: "Acme guidance", stage: "select", origin: "registered", sha256: null, outcome: "ok",
          reason: null, durationMs: 2, entries: 1, bytes: Buffer.byteLength(section), truncated: false, redacted: false, version: null,
        }],
      },
    };
  };
  return { shapeTask, calls };
}

test("a handover is shaped like a launch: the section follows the contract and the record names the session", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-");
    r.upsertTask(mkTask({ repoRoot: clone, intent: "THE-HANDED-OVER-TASK" }));
    const probe = handoverStandIn(HANDOVER_SECTION, r);
    let typed: string | null = null;
    const res = await tasks.assign("t1", sessionId, {
      paneReady, reset: cleanReset, shapeTask: probe.shapeTask,
      inject: async (_session, text) => { typed = text; return { ok: true, pasted: true, submitVerified: true }; },
    });
    assert.equal(res.ok, true);
    assert.ok(typed!.endsWith(`\n\n${HANDOVER_SECTION}`), "the section ends the turn");
    assert.ok(typed!.indexOf("THE-HANDED-OVER-TASK") < typed!.indexOf("## Task context"));
    const call = probe.calls[0]!;
    assert.equal(call.marked, true, "Shaping context shows while the step runs");
    assert.equal(call.input.task, "THE-HANDED-OVER-TASK");
    assert.equal(call.input.context.runtime, "terminal");
    assert.equal(call.input.context.repositories.length, 1);
    assert.equal(call.input.context.repositories[0]!.path, clone, "the session's own checkout");
    assert.equal(call.input.trace, null, "a pane session was launched with no trace context");
    const task = r.getTask("t1")!;
    assert.equal(task.shapingContext, undefined, "and the mark is gone after");
    assert.equal(currentShaping(task)?.sessionId, sessionId);
    assert.equal(getTaskShapingText("t1")?.text, HANDOVER_SECTION);
  } finally {
    setShaping(false);
  }
});

/** Hand `t1` to the session, back to the backlog, and over to the same session again with `second`. */
async function handBackToSameSession(prefix: string, second: (r: InstanceType<typeof Registry>) => Promise<unknown>) {
  const { r, tasks, sessionId, clone } = setupInRepo(prefix);
  r.upsertTask(mkTask({ repoRoot: clone, intent: "THE-HANDED-OVER-TASK" }));
  const verified = async () => ({ ok: true, pasted: true, submitVerified: true });
  const first = await tasks.assign("t1", sessionId, {
    paneReady, reset: cleanReset, shapeTask: handoverStandIn(HANDOVER_SECTION, r).shapeTask, inject: verified,
  });
  assert.equal(first.ok, true);
  const earlier = currentShaping(r.getTask("t1")!)!;
  assert.equal(earlier.sessionId, sessionId, "the first handover's record shows");
  r.upsertTask({ ...r.getTask("t1")!, status: "backlog", sessionId: null });
  await second(r);
  const handBack = () => tasks.assign("t1", sessionId, {
    paneReady, reset: cleanReset, shapeTask: handoverStandIn(HANDOVER_SECTION, r).shapeTask, inject: verified,
  });
  return { r, sessionId, earlier, handBack };
}

test("a handover back to the same session whose record cannot be written never shows the earlier record, even after a restart", async () => {
  setShaping(true);
  const warn = console.warn;
  console.warn = () => {};
  try {
    let assigned: unknown;
    const { r, sessionId, earlier, handBack } = await handBackToSameSession("mission-assign-shaping-failed-commit-", async (registry) => {
      // SQLite refuses the record's write every time; nothing tries, or needs, to clear the earlier one.
      registry.shapingCommitter = () => { throw new Error("disk full"); };
    });
    assigned = await handBack();
    r.shapingCommitter = null;
    assert.deepEqual(assigned, { ok: true }, "the handover itself goes ahead");
    const stored = getStoredTask("t1")!;
    assert.equal(stored.status, "running");
    assert.equal(stored.sessionId, sessionId, "bound to the receiving session on disk");
    assert.deepEqual(stored.shaping, earlier, "the earlier delivery's record is still on disk, naming that session");
    assert.equal(currentShaping(r.getTask("t1")!), null, "no live reader shows it");
    assert.equal(currentShaping(stored), null, "no durable reader shows it");
    const restarted = new Registry();
    assert.equal(restarted.getTask("t1")?.sessionId, sessionId);
    assert.equal(currentShaping(restarted.getTask("t1")!), null, "and a restarted daemon shows nothing either");
  } finally {
    console.warn = warn;
    setShaping(false);
  }
});

test("a handover stopped between its record and its binding leaves neither written", async () => {
  setShaping(true);
  const warn = console.warn;
  console.warn = () => {};
  const d = openDb();
  try {
    const { r, sessionId, earlier, handBack } = await handBackToSameSession("mission-assign-shaping-torn-", async () => {
      // The process stops at the second write: the row naming the receiving session.
      d.exec(`CREATE TRIGGER stop_at_handover_binding BEFORE UPDATE OF status ON tasks WHEN NEW.id = 't1' AND NEW.status = 'running'
              BEGIN SELECT RAISE(ABORT, 'process stopped'); END;`);
    });
    await assert.rejects(handBack(), /process stopped/);
    d.exec("DROP TRIGGER stop_at_handover_binding");
    const stored = getStoredTask("t1")!;
    assert.equal(stored.status, "backlog", "the binding was not written");
    assert.deepEqual(stored.shaping, earlier, "and neither was this handover's record");
    assert.equal(getTaskShapingText("t1")?.text, HANDOVER_SECTION);
    // The live registry did not move ahead of the row either.
    const live = r.getTask("t1")!;
    assert.equal(live.status, "backlog");
    assert.equal(live.shapingDelivery, stored.shapingDelivery, "live and durable carry the same delivery id");
    assert.deepEqual(live.shaping, stored.shaping);
    const restarted = new Registry();
    assert.equal(currentShaping(restarted.getTask("t1")!), null, "a restart reads no record for a handover that did not bind");
    assert.equal(restarted.getTask("t1")?.shaping?.deliveryId, earlier.deliveryId, "the only record on disk is the first handover's");
    assert.notEqual(restarted.getTask("t1")?.sessionId, sessionId);
  } finally {
    d.exec("DROP TRIGGER IF EXISTS stop_at_handover_binding");
    console.warn = warn;
    setShaping(false);
  }
});

test("with the flag off a handover calls nothing and types no task context", async () => {
  setShaping(false);
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-off-");
  r.upsertTask(mkTask({ repoRoot: clone }));
  const probe = handoverStandIn(HANDOVER_SECTION, r);
  let typed: string | null = null;
  const res = await tasks.assign("t1", sessionId, {
    paneReady, reset: cleanReset, shapeTask: probe.shapeTask,
    inject: async (_session, text) => { typed = text; return { ok: true, pasted: true, submitVerified: true }; },
  });
  assert.equal(res.ok, true);
  assert.equal(probe.calls.length, 0);
  assert.doesNotMatch(typed!, /## Task context/);
  assert.equal(r.getTask("t1")?.shaping, undefined);
  assert.equal(getTaskShapingText("t1"), null);
});

/**
 * An idle agent in a real checkout, started beneath a launch wrapper that was handed
 * `workUnitId` as its decision, so the registry installs that launch record when it first sees
 * the agent. Null starts it with none, as an agent launched without a work unit was.
 */
function setupLaunchedWith(prefix: string, workUnitId: string | null) {
  const launchHome = mkdtempSync(join(home, "launch-"));
  const decision = workUnitHandOver.expectTerminalLaunchWorkUnit(launchHome, workUnitId);
  const fixture = setupInRepo(prefix, { missionLaunched: true, missionLaunchHome: launchHome });
  workUnitHandOver.settleTerminalLaunchWorkUnit(decision, "succeeded");
  assert.equal(fixture.r.getSession(fixture.sessionId)?.launchWorkUnitId ?? null, workUnitId, "the fixture's launch record");
  return fixture;
}

test("a handover's shapers carry the work unit the agent was started with", async (t) => {
  setShaping(true);
  t.after(() => { setShaping(false); });
  const WU = "wu_01JD00000000000000000000AA";
  // Started with a work unit, and handed a task of its own work unit.
  const started = setupLaunchedWith("mission-assign-work-unit-shaping-", WU);
  started.r.upsertTask(mkTask({ id: "wu-own", repoRoot: started.clone, workUnitId: WU }));
  const own = handoverStandIn(HANDOVER_SECTION, started.r);
  const handed = await started.tasks.assign("wu-own", started.sessionId, {
    paneReady, reset: cleanReset, shapeTask: own.shapeTask, inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
  });
  assert.equal(handed.ok, true, handed.error);
  assert.equal(own.calls[0]!.input.workUnitId, WU, "its launch record");
  // Started with none, and handed a task of another work unit: still none.
  const bare = setupLaunchedWith("mission-assign-work-unit-shaping-none-", null);
  bare.r.upsertTask(mkTask({ id: "wu-bare", repoRoot: bare.clone, workUnitId: "wu_01JD00000000000000000000BB" }));
  const none = handoverStandIn(HANDOVER_SECTION, bare.r);
  const plain = await bare.tasks.assign("wu-bare", bare.sessionId, {
    paneReady, reset: cleanReset, shapeTask: none.shapeTask, inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
  });
  assert.equal(plain.ok, true, plain.error);
  assert.equal(none.calls[0]!.input.workUnitId, null, "an agent started without the variable gives its shapers none");
});

test("a handover whose inject fails commits no shaping record", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-refused-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    const probe = handoverStandIn(HANDOVER_SECTION, r);
    const res = await tasks.assign("t1", sessionId, {
      paneReady, reset: cleanReset, shapeTask: probe.shapeTask,
      inject: async () => ({ ok: false, pasted: false, submitVerified: false, error: "pane busy" }),
    });
    assert.equal(res.ok, false);
    assert.equal(probe.calls.length, 1, "the handover was shaped");
    assert.equal(r.getTask("t1")?.status, "backlog");
    assert.equal(r.getTask("t1")?.shaping, undefined, "and nothing was recorded for a turn nobody received");
    assert.equal(getTaskShapingText("t1"), null);
  } finally {
    setShaping(false);
  }
});

test("a handover is told the commit the reset left the checkout on", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-base-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    const probe = handoverStandIn(HANDOVER_SECTION, r);
    const res = await tasks.assign("t1", sessionId, {
      paneReady, reset: cleanReset, shapeTask: probe.shapeTask,
      inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
    });
    assert.equal(res.ok, true);
    const head = gitIn(clone, "rev-parse", "HEAD");
    assert.equal(probe.calls[0]!.input.context.repositories[0]!.baseSha, head);
  } finally {
    setShaping(false);
  }
});

test("a task changed while its handover was being shaped is not typed, and stays in the backlog", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-edited-");
    r.upsertTask(mkTask({ repoRoot: clone, intent: "the original request" }));
    const recordBefore = r.getTask("t1")?.shaping;
    let typed = false;
    const shapeTask: ShapeTask = async (input) => {
      // An operator's edit is already refused while the task is being assigned.
      assert.deepEqual(await tasks.update("t1", { intent: "an operator's edit" }), { ok: false, error: "task is being assigned" });
      // A writer outside TaskManager does not take that lock; the handover must still notice.
      r.upsertTask({ ...r.getTask("t1")!, intent: "the rewritten request" });
      return handoverStandIn(HANDOVER_SECTION, r).shapeTask(input);
    };
    const res = await tasks.assign("t1", sessionId, {
      paneReady, reset: cleanReset, shapeTask,
      inject: async () => { typed = true; return { ok: true, pasted: true, submitVerified: true }; },
    });
    assert.equal(res.ok, false);
    assert.match(res.ok ? "" : res.error ?? "", /edited while its context was being shaped/);
    assert.equal(typed, false, "the older text and its context were not handed over");
    assert.equal(r.getTask("t1")?.status, "backlog");
    assert.equal(r.getTask("t1")?.intent, "the rewritten request");
    assert.deepEqual(r.getTask("t1")?.shaping, recordBefore, "and nothing was recorded for a turn nobody received");
  } finally {
    setShaping(false);
  }
});

test("a session that started a turn while its handover was being shaped is not typed into, and the task stays in the backlog", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, agentSessionId, clone } = setupInRepo("mission-assign-shaping-busy-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    let typed = false;
    const shapeTask: ShapeTask = async (input) => {
      // The operator types into the session while shapers are still answering.
      r.applyHook({ agent: "claude", event: "UserPromptSubmit", sessionId: agentSessionId, cwd: clone, transcriptPath: null, env: {}, prompt: "something else" });
      return handoverStandIn(HANDOVER_SECTION, r).shapeTask(input);
    };
    const res = await tasks.assign("t1", sessionId, {
      paneReady, reset: cleanReset, shapeTask,
      inject: async () => { typed = true; return { ok: true, pasted: true, submitVerified: true }; },
    });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /became working while the task's context was being shaped/);
    assert.equal(typed, false, "nothing was typed into the now-active conversation");
    assert.equal(r.getTask("t1")?.status, "backlog");
  } finally {
    setShaping(false);
  }
});

test("a turn that starts during the handover's last pane probe is caught by the guard at delivery", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, agentSessionId, clone } = setupInRepo("mission-assign-shaping-probe-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    let probes = 0;
    let typed = false;
    const res = await tasks.assign("t1", sessionId, {
      reset: cleanReset,
      shapeTask: handoverStandIn(HANDOVER_SECTION, r).shapeTask,
      // The second probe is the one after shaping; the operator starts a turn while it runs.
      paneReady: async () => {
        if (++probes === 2) {
          r.applyHook({ agent: "claude", event: "UserPromptSubmit", sessionId: agentSessionId, cwd: clone, transcriptPath: null, env: {}, prompt: "something else" });
        }
        return { ok: true };
      },
      // As `injectPrompt` does: the guard runs immediately before anything is written.
      inject: async (_session, _text, _deps, beforeWrite) => {
        const refused = beforeWrite?.() ?? null;
        if (refused) return { ok: false, pasted: false, submitVerified: false, error: refused };
        typed = true;
        return { ok: true, pasted: true, submitVerified: true };
      },
    });
    assert.equal(probes, 2, "the pane was probed before the reset and again after shaping");
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /became working while the task's context was being shaped/);
    assert.equal(typed, false, "nothing was typed into the now-active conversation");
    assert.equal(r.getTask("t1")?.status, "backlog");
  } finally {
    setShaping(false);
  }
});

test("live expiry during task prompt paste preparation refuses the pane write", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-draining-paste-");
  r.upsertTask(mkTask({ repoRoot: clone }));
  let admitting = true;
  let pasted = false;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async (_session, _text, _deps, beforeWrite, beforePaste) => {
      assert.equal(beforeWrite?.("preflight"), null);
      beforePaste?.("prepare");
      // tmux can cross the deadline while loading its buffer, before writing to the pane.
      admitting = false;
      beforePaste?.("write");
      pasted = true;
      return { ok: true, pasted: true, submitVerified: true };
    },
  });
  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /draining/);
  assert.equal(pasted, false);
  assert.equal(r.getTask("t1")?.status, "backlog");
});

test("live expiry after a task prompt paste does not refuse its Enter", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-draining-submit-");
  r.upsertTask(mkTask({ repoRoot: clone }));
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const res = await tasks.assign("t1", sessionId, {
    paneReady,
    reset: cleanReset,
    inject: async (_session, _text, _deps, beforeWrite, beforePaste) => {
      assert.equal(beforeWrite?.("preflight"), null);
      beforePaste?.("write");
      admitting = false;
      const refused = beforeWrite?.("submit");
      return refused ? { ok: false, pasted: true, submitVerified: false, error: refused }
        : { ok: true, pasted: true, submitVerified: true };
    },
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(r.getTask("t1")?.status, "running");
});

for (const [outcome, released] of [
  ["verified submit", false],
  ["refused paste", true],
  ["refused first Enter", true],
  ["unknown Enter outcome", false],
  ["later Enter refused", false],
  ["throw after write", false],
] as const) {
  test(`terminal assignment drain ownership: ${outcome}`, async () => {
    const { r, sessionId, clone } = setupInRepo("mission-assign-retain-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    const retained: Array<{ sessionId: string; released: boolean }> = [];
    const pendingTurns = {
      invalidateForReset: async () => [],
      finishReset: () => {},
      retainTerminalSubmission: (id: string) => {
        const entry = { sessionId: id, released: false };
        retained.push(entry);
        return () => { entry.released = true; };
      },
    };
    const tasks = new TaskManager(r, undefined, undefined, pendingTurns);
    const assignment = tasks.assign("t1", sessionId, {
      paneReady,
      reset: cleanReset,
      inject: async (_session, _text, _deps, beforeWrite, beforePaste) => {
        assert.equal(beforeWrite?.("preflight"), null);
        beforePaste?.("prepare");
        assert.deepEqual(retained, [], "nothing is retained before the pane write");
        beforePaste?.("write");
        assert.deepEqual(retained, [{ sessionId, released: false }], "the pane write already has a drain owner");
        if (outcome === "throw after write") throw new Error("post-paste capture failed");
        if (outcome === "verified submit") return { ok: true, pasted: true, submitVerified: true };
        return {
          ok: false,
          pasted: outcome !== "refused paste",
          submitVerified: false,
          error: outcome,
          // The pane action omits this proof if any earlier or unknown Enter could have landed.
          ...(outcome === "refused first Enter" ? { submitRefused: true as const } : {}),
        };
      },
    });
    if (outcome === "throw after write") {
      await assert.rejects(assignment, /post-paste capture failed/);
    } else {
      const res = await assignment;
      assert.equal(res.ok, outcome === "verified submit", res.error);
    }
    assert.equal(r.getTask("t1")?.status, outcome === "verified submit" ? "running" : "backlog");
    assert.deepEqual(retained, [{ sessionId, released }]);
  });
}

test("an edit that lands during the handover's last pane probe is caught by the guard at delivery", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-probe-edit-");
    r.upsertTask(mkTask({ repoRoot: clone, intent: "the original request" }));
    let probes = 0;
    let typed = false;
    const res = await tasks.assign("t1", sessionId, {
      reset: cleanReset,
      shapeTask: handoverStandIn(HANDOVER_SECTION, r).shapeTask,
      // A writer that bypasses the assign lock rewrites the card during the second probe.
      paneReady: async () => {
        if (++probes === 2) r.upsertTask({ ...r.getTask("t1")!, intent: "the rewritten request" });
        return { ok: true };
      },
      inject: async (_session, _text, _deps, beforeWrite) => {
        const refused = beforeWrite?.() ?? null;
        if (refused) return { ok: false, pasted: false, submitVerified: false, error: refused };
        typed = true;
        return { ok: true, pasted: true, submitVerified: true };
      },
    });
    assert.equal(probes, 2);
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /edited while its context was being shaped/);
    assert.equal(typed, false, "the older text and its context were not handed over");
    assert.equal(r.getTask("t1")?.status, "backlog");
    assert.equal(r.getTask("t1")?.intent, "the rewritten request");
  } finally {
    setShaping(false);
  }
});

test("a turn the operator starts and finishes while shapers run stops the handover, though the session is idle again", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, agentSessionId, clone } = setupInRepo("mission-assign-shaping-turn-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    let typed = false;
    const listeners = r.listenerCount("event");
    const shapeTask: ShapeTask = async (input) => {
      // A whole turn while shapers answer: submitted, then finished.
      r.applyHook({ agent: "claude", event: "UserPromptSubmit", sessionId: agentSessionId, cwd: clone, transcriptPath: null, env: {}, prompt: "something else" });
      r.applyHook({ agent: "claude", event: "Stop", sessionId: agentSessionId, cwd: clone, transcriptPath: null, env: {} });
      assert.equal(r.getSession(sessionId)?.state, "idle", "the session is idle again");
      return handoverStandIn(HANDOVER_SECTION, r).shapeTask(input);
    };
    const res = await tasks.assign("t1", sessionId, {
      paneReady, reset: cleanReset, shapeTask,
      inject: async () => { typed = true; return { ok: true, pasted: true, submitVerified: true }; },
    });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /took a turn while the task's context was being shaped/);
    assert.equal(typed, false, "nothing was typed into a conversation used since the reset");
    assert.equal(r.getTask("t1")?.status, "backlog");
    assert.equal(r.listenerCount("event"), listeners, "the turn watch was removed");
  } finally {
    setShaping(false);
  }
});

test("a pane probe that throws after shaping sends the original prompt, and releases the handover's turn watch", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-probe-throws-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    const listeners = r.listenerCount("event");
    let probes = 0;
    let typed = "";
    const res = await tasks.assign("t1", sessionId, {
      reset: cleanReset,
      shapeTask: handoverStandIn(HANDOVER_SECTION, r).shapeTask,
      // The probe after shaping is inconclusive: it throws rather than answering.
      paneReady: async () => {
        if (++probes === 2) throw new Error("the pane probe failed");
        return { ok: true };
      },
      inject: async (_session, text) => { typed = text; return { ok: true, pasted: true, submitVerified: true }; },
    });
    assert.equal(probes, 2);
    assert.equal(res.ok, true, res.ok ? "" : res.error);
    assert.doesNotMatch(typed, /## Task context/, "the already-reset session gets its original prompt");
    assert.equal(r.getTask("t1")?.status, "running");
    const record = currentShaping(r.getTask("t1")!);
    assert.equal(record?.state, "degraded");
    assert.match(record?.limit?.reason ?? "", /pane could not be probed again before delivery/);
    assert.equal(r.listenerCount("event"), listeners, "no listener outlives the handover");
  } finally {
    setShaping(false);
  }
});

test("a handover whose submit was not verified still runs, and records its context as unconfirmed", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-unverified-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    const res = await tasks.assign("t1", sessionId, {
      paneReady, reset: cleanReset, shapeTask: handoverStandIn(HANDOVER_SECTION, r).shapeTask,
      // Typed, but the submit was not seen: the text may still be sitting in the composer.
      inject: async () => ({ ok: true, pasted: true, submitVerified: false }),
    });
    assert.equal(res.ok, true, "the assignment proceeds as it always has");
    assert.equal(r.getTask("t1")?.status, "running");
    const record = currentShaping(r.getTask("t1")!);
    assert.equal(record?.state, "degraded");
    assert.equal(record?.entries, 0, "nothing is counted as delivered");
    assert.match(record?.limit?.reason ?? "", /could not confirm/);
  } finally {
    setShaping(false);
  }
});

test("with the flag on and no shaper that applies, a handover skips the shaping-only checks", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-none-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    let probes = 0;
    const res = await tasks.assign("t1", sessionId, {
      reset: cleanReset,
      // No shaper applied: the engine answers with no record and no section.
      shapeTask: async () => ({ summary: null, section: "", entries: [], recheck: () => null }),
      // A second probe would fail; with nothing shaped there must not be one.
      paneReady: async () => (++probes === 1 ? { ok: true } : { ok: false, error: "the pane timed out" }),
      inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
    });
    assert.equal(res.ok, true, res.ok ? "" : res.error);
    assert.equal(probes, 1, "only the probe every handover makes");
    assert.equal(r.getTask("t1")?.status, "running");
  } finally {
    setShaping(false);
  }
});

test("a handover tells shapers the branch and commit the checkout is on, not the registry's cached branch", async () => {
  setShaping(true);
  try {
    for (const detach of [true, false]) {
      // The registry still holds the branch from before the reset.
      const { r, tasks, sessionId, clone } = setupInRepo(`mission-assign-shaping-branch-${detach}-`, { gitBranch: "feature/before-reset" });
      r.upsertTask(mkTask({ repoRoot: clone }));
      const probe = handoverStandIn(HANDOVER_SECTION, r);
      // The reset leaves the checkout detached, or on a branch the registry has not seen yet.
      const reset = async () => {
        if (detach) gitIn(clone, "checkout", "--detach");
        else gitIn(clone, "checkout", "-b", "feature/after-reset");
        return cleanReset();
      };
      const res = await tasks.assign("t1", sessionId, {
        paneReady, reset, shapeTask: probe.shapeTask,
        inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
      });
      assert.equal(res.ok, true, res.ok ? "" : res.error);
      const repository = probe.calls[0]!.input.context.repositories[0]!;
      assert.equal(repository.baseSha, gitIn(clone, "rev-parse", "HEAD"));
      assert.equal(repository.branch, detach ? null : "feature/after-reset", detach ? "a detached HEAD has no branch" : "the branch the checkout is on");
    }
  } finally {
    setShaping(false);
  }
});

test("with nothing shaped, a turn taken while the handover prepared still stops it", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, agentSessionId, clone } = setupInRepo("mission-assign-shaping-empty-turn-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    let typed = false;
    const res = await tasks.assign("t1", sessionId, {
      paneReady, reset: cleanReset,
      // No shaper applies, but a whole turn happens while the handover prepared.
      shapeTask: async () => {
        r.applyHook({ agent: "claude", event: "UserPromptSubmit", sessionId: agentSessionId, cwd: clone, transcriptPath: null, env: {}, prompt: "something else" });
        r.applyHook({ agent: "claude", event: "Stop", sessionId: agentSessionId, cwd: clone, transcriptPath: null, env: {} });
        return { summary: null, section: "", entries: [], recheck: () => null };
      },
      inject: async () => { typed = true; return { ok: true, pasted: true, submitVerified: true }; },
    });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /took a turn while the task's context was being shaped/);
    assert.equal(typed, false);
    assert.equal(r.getTask("t1")?.status, "backlog");
  } finally {
    setShaping(false);
  }
});

test("an unverified handover that carried no section keeps the shapers' own outcome", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-unverified-empty-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    // A shaper answered with nothing to add: a record, but no section.
    const empty = handoverStandIn("", r);
    const res = await tasks.assign("t1", sessionId, {
      paneReady, reset: cleanReset,
      shapeTask: async (input) => {
        const answer = await empty.shapeTask(input);
        return { ...answer, summary: { ...answer.summary!, entries: 0, bytes: 0, shapers: answer.summary!.shapers.map((s) => ({ ...s, entries: 0, bytes: 0 })) } };
      },
      inject: async () => ({ ok: true, pasted: true, submitVerified: false }),
    });
    assert.equal(res.ok, true);
    const record = currentShaping(r.getTask("t1")!);
    assert.equal(record?.state, "ok", "nothing was sent, so there is nothing unconfirmed");
    assert.equal(record?.truncated, false);
    assert.equal(record?.limit, undefined);
  } finally {
    setShaping(false);
  }
});

test("a checkout that moved while the handover's shapers ran is not handed guidance chosen for the old one", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-moved-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    let typed = false;
    const shapeTask: ShapeTask = async (input) => {
      // Another terminal in the same checkout switches branch while shapers answer.
      gitIn(clone, "checkout", "-b", "someone-else");
      return handoverStandIn(HANDOVER_SECTION, r).shapeTask(input);
    };
    const res = await tasks.assign("t1", sessionId, {
      paneReady, reset: cleanReset, shapeTask,
      inject: async () => { typed = true; return { ok: true, pasted: true, submitVerified: true }; },
    });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /checkout changed while the task's context was being shaped/);
    assert.equal(typed, false);
    assert.equal(r.getTask("t1")?.status, "backlog");
  } finally {
    setShaping(false);
  }
});

test("a checkout that moves during the handover's last pane probe is still caught before delivery", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-moved-probe-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    let probes = 0;
    let typed = false;
    const res = await tasks.assign("t1", sessionId, {
      reset: cleanReset,
      shapeTask: handoverStandIn(HANDOVER_SECTION, r).shapeTask,
      // Another terminal switches branch while the post-shaping pane probe runs.
      paneReady: async () => {
        if (++probes === 2) gitIn(clone, "checkout", "-b", "someone-else-during-probe");
        return { ok: true };
      },
      inject: async () => { typed = true; return { ok: true, pasted: true, submitVerified: true }; },
    });
    assert.equal(probes, 2);
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /checkout changed while the task's context was being shaped/);
    assert.equal(typed, false);
    assert.equal(r.getTask("t1")?.status, "backlog");
  } finally {
    setShaping(false);
  }
});

test("a handover whose shaper failed falls back to the original prompt, past the context-only checks", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-failed-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    let probes = 0;
    let typed = "";
    const res = await tasks.assign("t1", sessionId, {
      reset: cleanReset,
      // The step ran and failed: a degraded record, and no section.
      shapeTask: async () => { throw new Error("the guidance server is down"); },
      // A second probe would fail; with no context to protect there must not be one.
      paneReady: async () => (++probes === 1 ? { ok: true } : { ok: false, error: "the pane timed out" }),
      inject: async (_session, text) => { typed = text; return { ok: true, pasted: true, submitVerified: true }; },
    });
    assert.equal(res.ok, true, res.ok ? "" : res.error);
    assert.equal(probes, 1, "no context-only probe");
    assert.doesNotMatch(typed, /## Task context/, "the original prompt was delivered");
    assert.equal(r.getTask("t1")?.status, "running");
    assert.equal(currentShaping(r.getTask("t1")!)?.state, "degraded", "and the failure is recorded");
  } finally {
    setShaping(false);
  }
});

test("a checkout that cannot be read again before delivery sends the original prompt without context", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-unreadable-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    let probes = 0;
    let typed = "";
    const hidden = `${clone}-git-hidden`;
    try {
      const res = await tasks.assign("t1", sessionId, {
        reset: cleanReset,
        shapeTask: handoverStandIn(HANDOVER_SECTION, r).shapeTask,
        // The checkout becomes unreadable after shaping: the post-shaping read cannot confirm it.
        paneReady: async () => {
          if (++probes === 2) renameSync(join(clone, ".git"), hidden);
          return { ok: true };
        },
        inject: async (_session, text) => { typed = text; return { ok: true, pasted: true, submitVerified: true }; },
      });
      assert.equal(res.ok, true, res.ok ? "" : res.error);
      assert.doesNotMatch(typed, /## Task context/, "the original prompt, without context it could not verify");
      assert.equal(r.getTask("t1")?.status, "running");
      const record = currentShaping(r.getTask("t1")!);
      assert.equal(record?.state, "degraded");
      assert.equal(record?.entries, 0);
      assert.match(record?.limit?.reason ?? "", /checkout could not be read before or after shaping/);
    } finally {
      if (existsSync(hidden)) renameSync(hidden, join(clone, ".git"));
    }
  } finally {
    setShaping(false);
  }
});

test("a checkout unreadable before shaping but readable after it sends the original prompt, not a refusal", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-unreadable-first-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    let typed = "";
    const hidden = `${clone}-git-hidden-first`;
    try {
      const res = await tasks.assign("t1", sessionId, {
        // The checkout is unreadable when the baseline is read, after the reset, and readable again
        // once shapers run.
        reset: async () => { renameSync(join(clone, ".git"), hidden); return cleanReset(); },
        shapeTask: async (input) => {
          renameSync(hidden, join(clone, ".git"));
          return handoverStandIn(HANDOVER_SECTION, r).shapeTask(input);
        },
        paneReady,
        inject: async (_session, text) => { typed = text; return { ok: true, pasted: true, submitVerified: true }; },
      });
      assert.equal(res.ok, true, res.ok ? "" : res.error);
      assert.doesNotMatch(typed, /## Task context/);
      assert.equal(r.getTask("t1")?.status, "running");
      assert.match(currentShaping(r.getTask("t1")!)?.limit?.reason ?? "", /checkout could not be read before or after shaping/);
    } finally {
      if (existsSync(hidden)) renameSync(hidden, join(clone, ".git"));
    }
  } finally {
    setShaping(false);
  }
});

test("the branch probe tells a detached checkout from one it could not read", async () => {
  const { headBranch } = await import("../src/server/dispatcher.ts");
  const { clone } = setupInRepo("mission-assign-branch-probe-");
  gitIn(clone, "checkout", "-b", "feature/probe");
  assert.equal(await headBranch(clone), "feature/probe");
  gitIn(clone, "checkout", "--detach");
  assert.equal(await headBranch(clone), null, "detached HEAD has no branch");
  const notARepo = tempDir("mission-not-a-repo-");
  try {
    assert.equal(await headBranch(notARepo), undefined, "an unreadable checkout is unknown, not detached");
  } finally {
    rmSync(notARepo, { recursive: true, force: true });
  }
});

test("a session that reports another checkout while the handover is shaped is not handed context chosen for the first", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-cwd-");
    r.upsertTask(mkTask({ repoRoot: clone }));
    let typed = false;
    // From the moment shapers run, the same session reports a different working directory.
    let moved = false;
    const read = r.getSession.bind(r);
    r.getSession = (id: string) => {
      const session = read(id);
      return session && moved && id === sessionId ? { ...session, cwd: `${clone}/elsewhere` } : session;
    };
    const shapeTask: ShapeTask = async (input) => {
      moved = true;
      return handoverStandIn(HANDOVER_SECTION, r).shapeTask(input);
    };
    const res = await tasks.assign("t1", sessionId, {
      paneReady, reset: cleanReset, shapeTask,
      inject: async () => { typed = true; return { ok: true, pasted: true, submitVerified: true }; },
    });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /moved to another checkout while the task's context was being shaped/);
    assert.equal(typed, false);
    assert.equal(r.getTask("t1")?.status, "backlog");
  } finally {
    setShaping(false);
  }
});

test("a session whose pane changes while the handover is shaped is not pasted a section sized for the first", async () => {
  setShaping(true);
  try {
    const { r, tasks, sessionId, clone } = setupInRepo("mission-assign-shaping-pane-", {
      terminals: [mkMuxHandle({ session: "before", windowName: "agent" })],
    });
    r.upsertTask(mkTask({ repoRoot: clone }));
    let typed = false;
    // From the moment shapers run, the same session reports a different pane.
    let moved = false;
    const read = r.getSession.bind(r);
    r.getSession = (id: string) => {
      const session = read(id);
      return session && moved && id === sessionId
        ? { ...session, terminals: [mkMuxHandle({ session: "after", windowName: "agent", paneId: "%77" })] }
        : session;
    };
    const res = await tasks.assign("t1", sessionId, {
      paneReady, reset: cleanReset,
      shapeTask: async (input) => { moved = true; return handoverStandIn(HANDOVER_SECTION, r).shapeTask(input); },
      inject: async () => { typed = true; return { ok: true, pasted: true, submitVerified: true }; },
    });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /moved to another pane while the task's context was being shaped/);
    assert.equal(typed, false);
    assert.equal(r.getTask("t1")?.status, "backlog");
  } finally {
    setShaping(false);
  }
});

test("draining refuses backlog assignment even with pause and disabled overrides", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  t.mock.method(liveRun, "allowsStart", () => false);
  const registry = new Registry();
  const task = mkTask({ id: "duration-assignment", status: "backlog", enabled: false });
  registry.upsertTask(task);
  const before = registry.getTask(task.id);
  const manager = new TaskManager(registry, {}, undefined, undefined, undefined, {}, undefined, undefined, {
    launchHoldReason: () => "Launches are held",
    releaseNow: () => null,
  });
  t.after(() => manager.stop());
  const result = await manager.assign(task.id, "idle-session", { overridePauseHold: true, overrideDisabled: true });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error ?? "", /draining/);
  assert.deepEqual(registry.getTask(task.id), before);
});
