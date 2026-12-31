import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { managedResumeFixture } from "./helpers/managed-resume-fixture.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { step, stepsV2 } from "./helpers/workflow-v2-steps.ts";
import { boundV2, taskOfV2 } from "./helpers/workflow-v2-trouble.ts";
import { createV2Fixture, type V2Fixture } from "./helpers/workflow-v2.ts";
import { tempDir } from "./temp-root.mjs";

// A session with a V2 run goes on in a terminal, goes to sleep and wakes up, and its run, its open
// card and its waiting messages go with it.

const home = tempDir("mission-workflow-v2-move-");
process.env.MISSION_HOME = home;
process.env.MISSION_CLAUDE_BIN = process.execPath;
await managedResumeFixture(home);
const { closeDb } = await import("../src/server/db.ts");
const { WORKFLOWS_V2_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { upsertSdkSession } = await import("../src/server/sdk/store.ts");
const { handOffToTerminal } = await import("../src/server/sdk/handoff.ts");
const { HibernationManager } = await import("../src/server/hibernation/manager.ts");
const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
const { transferParts } = await import("./helpers/session-transfer-fixture.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const SECOND = 1_000;

/** Everything Continue in terminal needs around a session Mission Control runs itself. */
function movable(t: TestContext, f: V2Fixture) {
  const source = f.session();
  upsertSdkSession({
    id: source.id, agent: "claude", agentSessionId: source.agentSessionId, cwd: f.repo, taskId: null,
    model: null, effort: null, permissionMode: null, status: "running", turnInProgress: false,
  });
  const parts = transferParts(t, {
    registry: f.registry, reviews: f.reviews, tasks: new TaskManager(f.registry), source, suffix: f.id,
    workflows: createTestWorkflowRouter({ engine: "v2", move: f.v2.move }),
  });
  return {
    /** The old session has stopped and the terminal has opened, but nobody has seen the new session yet. */
    leave: async () => {
      const result = await handOffToTerminal(f.registry, parts.supervisor, f.session(), parts.deps);
      assert.ok(result.ok, JSON.stringify(result));
      return result.transfer.id;
    },
    arrive: async (transferId: string) => {
      const next = parts.discover();
      assert.equal((await parts.transfers.recheck(transferId)).state, "adopted");
      f.hook("Stop");
      await f.settled();
      assert.equal(f.session().id, next.id);
      assert.equal(f.v2.bindings()[0]!.sessionId, next.id);
      return next;
    },
  };
}

const embedded = (options: Parameters<typeof boundV2>[0] = {}) => boundV2({ embedded: true, ...options });

test("before its first round a session moves, and submits from the terminal", async (t) => {
  const f = await embedded();
  const move = movable(t, f);
  await move.arrive(await move.leave());
  await f.submit();
  assert.equal(f.run().state, "judging");
  f.judges.pass("Ann");
  await f.settled();
  assert.equal(f.run().result, "passed");
});

test("while judges read, the session moves and the round goes on without a second one", async (t) => {
  const f = await embedded();
  const move = movable(t, f);
  await f.submit();
  const id = await move.leave();
  assert.equal(f.run().state, "judging");
  // The judge answers while nobody knows the new session yet. Its findings wait for it.
  f.judges.fail("Ann");
  await f.pass(11 * SECOND);
  assert.equal(f.run().state, "working");
  assert.deepEqual(f.typed, [], "nothing is typed into a session that is on its way");
  assert.match(f.v2.run.details(f.run().id)!.sentence, /moving to a terminal/);
  const next = await move.arrive(id);
  await f.pass(11 * SECOND);
  assert.deepEqual(f.terminal.log.map((item) => item.sessionId), [next.id], "the waiting findings are typed in the terminal, once");
  assert.equal(f.store.roundsOf(f.run().id).length, 1);
  assert.deepEqual(f.store.eventsOf(f.run().id).filter((event) => event.kind === "session_moved").length, 1);
});

test("during the changes, the session moves with findings it already has and submits the next round", async (t) => {
  const f = await embedded();
  const move = movable(t, f);
  await f.submit();
  f.judges.fail("Ann");
  await f.pass(11 * SECOND);
  assert.equal(f.typed.length, 1);
  f.later(SECOND);
  f.hook("UserPromptSubmit");
  const next = await move.arrive(await move.leave());
  await f.pass(11 * SECOND);
  assert.equal(f.typed.filter((text) => /round 1/i.test(text) && /Fix Ann/.test(text)).length, 1, "the conversation still knows its findings");
  await f.submit("Fixed.");
  assert.equal(f.run().round, 2);
  assert.equal(f.store.messagesOf(f.run().id).filter((message) => message.kind === "findings")[0]!.sessionId, next.id);
});

test("an open card moves with its session, and its answer still counts", async (t) => {
  const f = await embedded({ repairRounds: 0 });
  const move = movable(t, f);
  await f.submit();
  f.judges.fail("Ann");
  await f.settled();
  const card = f.card()!;
  const id = await move.leave();
  assert.equal(f.registry.getReview(card.id)?.status, "pending", "it doesn't close with the old session");
  const next = await move.arrive(id);
  assert.equal(f.card()!.id, card.id);
  assert.equal(f.card()!.sessionId, next.id);
  await f.choose("accept");
  assert.deepEqual([f.run().state, f.run().result], ["finished", "accepted"]);
});

test("a step that was under way is asked for again in the terminal, and isn't taken for done", async (t) => {
  const f = await stepsV2([["Ann"], [step("Look", "session_turn")]], { embedded: true });
  const move = movable(t, f);
  await f.submit();
  f.judges.pass("Ann");
  await f.pass(11 * SECOND);
  assert.equal(f.news().length, 1);
  f.later(SECOND);
  f.hook("UserPromptSubmit");
  await move.arrive(await move.leave());
  await f.pass(11 * SECOND);
  assert.equal(f.run().state, "step");
  assert.equal(f.news().length, 1, "asked once more");
  await f.turn();
  assert.deepEqual([f.run().state, f.run().result], ["finished", "passed"]);
});

test("a session that has ended goes on in a terminal with submit_work, with the preview off too", async (t) => {
  const f = await boundV2();
  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled: false });
  const { resumeContext } = await import("../src/server/resume-context.ts");
  const source = f.session();
  assert.notEqual(source.runtime, "sdk");
  const context = resumeContext(source, null, false, false);
  assert.deepEqual([context.managed, context.requiredTools], [true, ["submit_work"]]);
  const stranger = resumeContext({ ...source, id: "stranger", agentSessionId: "native-stranger" }, null, false, false);
  assert.deepEqual([stranger.managed, stranger.requiredTools], [false, []], "one that never had a V2 workflow starts as before");
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled: true }));
});

test("a session with a finished run moves too, and later work starts a new run there", async (t) => {
  const f = await embedded();
  const move = movable(t, f);
  await f.submit();
  f.judges.pass("Ann");
  await f.settled();
  await move.arrive(await move.leave());
  f.v2.run.startRound(f.store.activeBindings()[0]!, "operator", "More.");
  await f.settled();
  assert.deepEqual(f.store.allRuns().map((run) => run.state), ["judging", "finished"]);
});

test("a message that is being typed holds the move up", async (t) => {
  const f = await embedded();
  const move = movable(t, f);
  await f.submit();
  f.judges.fail("Ann");
  f.terminal.hangs = true;
  await f.settled();
  f.later(11 * SECOND);
  f.v2.run.sweep();
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(move.leave(), /A message is being delivered/);
  (f.v2.run.messages as unknown as { typing: Map<string, unknown> }).typing.clear();
});

test("a V2 task goes to sleep after its run and wakes with its workflow, but not in the middle of a run", async () => {
  const f = await boundV2();
  const cwd = f.repo;
  f.registry.applyDiscovery([f.discovered({ terminals: [mkMuxHandle({ session: "old", paneId: "%1" })] })]);
  f.hook("Stop");
  const { id: sleeper } = f.session();
  f.registry.upsertTask({ ...taskOfV2(f, sleeper), id: "sleepy" });
  let disposed: (() => unknown) | null = null;
  const hibernation = new HibernationManager(f.registry, null, {
    workflows: createTestWorkflowRouter({ engine: "v2", move: f.v2.move, runs: (filter) => f.v2.runs(filter) }),
    terminal: {
      stop: async () => { f.registry.applyDiscovery([]); return { ok: true }; },
      exited: async () => true,
      spawn: async ({ name, prepared }) => {
        disposed = () => prepared.dispose();
        setImmediate(() => {
          f.registry.applyDiscovery([f.discovered({ syntheticId: "awake", tty: "ttys-awake", pid: 77, startedAt: 77, terminals: [mkMuxHandle({ session: "new", paneId: "%2" })] })]);
          f.registry.applyHook({ agent: "claude", event: "SessionStart", sessionId: `native-${f.id}`, cwd, transcriptPath: null, env: { tmuxPane: "%2" } } as never);
          f.hook("Stop");
        });
        return { homeName: name, homeBackend: "tmux", terminalResourceId: "multiplexer:tmux:$4" };
      },
      provesLaunch: async (session) => session.id === "awake",
      closeHome: async () => ({ ok: true }), launchLive: () => false, backendFor: () => "tmux", appearMs: 2_000,
    },
  });
  await f.submit();
  const refused = await hibernation.hibernate(sleeper);
  assert.equal(refused.ok, false);
  assert.match((refused as { error: string }).error, /workflow/i);
  f.judges.pass("Ann");
  await f.settled();

  assert.deepEqual((await hibernation.hibernate(sleeper)).ok, true);
  // Asleep for longer than a run waits for a session that is gone.
  await f.pass(2 * 24 * 60 * 60 * SECOND);
  assert.equal(f.v2.bindings().length, 1);
  try {
    const woken = await hibernation.resume("sleepy");
    assert.equal(woken.ok, true, JSON.stringify(woken));
    assert.equal(f.v2.bindings()[0]!.sessionId, "awake");
    assert.equal(f.v2.bindings()[0]!.noteKey, f.noteKey);
    writeFileSync(join(f.repo, "app.txt"), "three\n");
    f.v2.run.startRound(f.store.activeBindings()[0]!, "operator", "After its sleep.");
    await f.settled();
    assert.deepEqual(f.store.allRuns().map((run) => run.state), ["judging", "finished"]);
  } finally {
    (disposed as (() => unknown) | null)?.();
  }
});
