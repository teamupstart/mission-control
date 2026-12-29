import { unexpectedActiveSdkDelivery } from "./helpers/pending-turn-sender.ts";
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { InjectResult } from "../src/server/actions.ts";
import type { BoundPane } from "../src/server/terminal/registry.ts";
import type { PasteResult } from "../src/server/terminal/types.ts";
import type { PaneDialog, Session, SessionState, TranscriptMessage } from "../src/shared/types.ts";
import type { TranscriptMessages } from "../src/server/harness/types.ts";
import type { SessionMessages } from "../src/server/harness/index.ts";
import type { AnnouncementJob } from "../src/server/voice/speech.ts";
import type { VoiceConversationCoordinator } from "../src/server/voice/conversation.ts";
import { activePaneDialog } from "../src/shared/session.ts";
import { WORKFLOW_PUBLISH_TURN_PREFIX } from "../src/shared/workflow-recovery-moves.ts";
import { mkMuxHandle, mkSession, mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-pending-turn-manager-");
process.env.MISSION_HOME = home;

const {
  closeDb,
  claimNextPendingTurn,
  createPendingTurn,
  listPendingTurns,
  clearPendingTurns,
  markPendingTurnUncertain,
} = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
// Every case here that turns spoken replies on has a session voice able to speak, the only time an
// operator turn carries its request line (`operatorRequestsMarked`). The case without one says so.
const { voiceStateStore } = await import("../src/server/voice/state.ts");
let spokenAnswersUnavailable: string | null = null;
voiceStateStore.spokenAnswersUnavailable = () => spokenAnswersUnavailable;
const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { reportBucket } = await import("../src/shared/session.ts");
const { claudeTranscript } = await import("../src/server/harness/claude/transcript.ts");
const { collapseSteerEchoes } = await import("../src/shared/message-delivery.ts");
const { resetSession } = await import("../src/server/reset.ts");
const { interruptSession } = await import("../src/server/sdk/control.ts");
const { clearScoutPromptContext, openScoutPromptContext, scoutPromptTurns } = await import(
  "../src/server/scouts/prompt-context.ts"
);
const {
  claimHumanEcho, HUMAN_ECHO_TTL_MS, injectionFingerprint, observeInjections, onPersonDelivery, originOf,
  onAutomatedDelivery, claimInjectionEcho,
} = await import("../src/server/injections.ts");
const { journalScoutPrompt } = await import("../src/server/scouts/prompt-journal.ts");
const { SNOOZE_INSTRUCTION_TURN_PREFIX, MESSAGE_ANSWER_TURN_PREFIX, insertReview, updateReviewStatus, markReviewWaitDetached } = await import("../src/server/db.ts");
const { noteKeyFor } = await import("../src/server/registry.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const tick = (ms = 8) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Wait for a condition to hold, for the cases whose timing is genuinely load-sensitive.
 *
 * `tick(n)` is a fixed sleep, and that is the right tool while it is only yielding to the
 * microtask queue - most cases here settle in one turn of the loop and a sleep reads more
 * plainly than a poll. It is the wrong tool when the thing being waited for is a TIMER plus
 * the async work that timer starts, because then the number has to be bigger than the
 * machine's worst moment rather than bigger than a tick. One case here waited 30ms for a
 * 10ms pickup timeout to fire AND its transition to land, which held on an idle machine and
 * failed under `npm test`, where six test files run concurrently and other suites are
 * spawning child processes.
 *
 * Deliberately does NOT assert on timeout. It returns and lets the caller's own assertion
 * do the judging, so a genuine failure still reports `'sending' !== 'uncertain'` rather than
 * a bare "condition did not hold" that says nothing about what the state actually was.
 *
 * The ceiling is generous rather than tuned: on a machine that is keeping up this returns as
 * soon as the condition holds, so a long ceiling costs nothing, while a short one buys
 * nothing and fails a case that was going to pass.
 */
async function settles(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await tick(2);
  }
}

/**
 * Poll instead of sleeping a fixed span, so a settle window costs its own length and no more.
 *
 * The deadline reads `performance.now()`, not `Date.now()`: a case that mocks `Date` to age a
 * ledger entry would otherwise freeze this clock too, and a delivery that never completed would
 * hang the file instead of failing it.
 */
async function until(predicate: () => boolean, what: string, timeoutMs = 2_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await tick(5);
  }
}

function sdkFixture(
  name: string,
  send: (text: string, sessionId: string) => Promise<"started" | null>,
  options: { idleSettleMs?: number; agent?: "claude" | "codex"; now?: () => number; unbound?: boolean;
    conversationDelivery?: () => VoiceConversationCoordinator | undefined;
    beforeBoundary?: (text: string) => Promise<void>; prefaceTurn?: (session: unknown, turnId: string) => string | null } = {},
) {
  const registry = new Registry();
  const id = `sdk:${name}`;
  const key = `conversation:${name}`;
  registry.registerSdkSession({
    id,
    agent: options.agent ?? "claude",
    name,
    cwd: `/repo/${name}`,
    agentSessionId: options.unbound ? null : key,
  });
  const calls: string[] = [];
  const manager = new PendingTurnManager(
    registry,
    {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async (sessionId, turn, beforeSend) => {
        calls.push(turn.text);
        if (options.beforeBoundary) await options.beforeBoundary(turn.text);
        const blocker = beforeSend?.();
        if (blocker) throw new Error(blocker);
        return send(turn.text, sessionId);
      },
    },
    { idleSettleMs: options.idleSettleMs ?? 0, pickupTimeoutMs: 15, conversationDelivery: options.conversationDelivery,
      ...(options.now && { now: options.now }), ...(options.prefaceTurn && { prefaceTurn: options.prefaceTurn }) },
  );
  manager.start();
  return { registry, manager, id, key, calls };
}

function idle(registry: InstanceType<typeof Registry>, id: string): void {
  registry.applyDriverEvent(id, { kind: "state", state: "idle", activity: null });
}

function working(registry: InstanceType<typeof Registry>, id: string): void {
  registry.applyDriverEvent(id, { kind: "state", state: "working", activity: null });
}

function discovered(name: string): DiscoveredSession {
  return {
    syntheticId: `terminal:${name}`,
    agent: "claude",
    name,
    nameSource: "process",
    cwd: `/repo/${name}`,
    gitBranch: "feature",
    pid: 10,
    tty: `tty-${name}`,
    terminals: [mkMuxHandle({ session: name, paneId: `%${name}` })],
    startedAt: Date.now() - 1_000,
  } as DiscoveredSession;
}

function stopHook(registry: InstanceType<typeof Registry>, name: string, sessionId = `agent:${name}`): void {
  registry.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId,
    cwd: `/repo/${name}`,
    transcriptPath: null,
    env: { tmuxPane: `%${name}` },
  });
}

function userPromptHook(registry: InstanceType<typeof Registry>, name: string, sessionId = `agent:${name}`): void {
  registry.applyHook({
    agent: "claude",
    event: "UserPromptSubmit",
    sessionId,
    cwd: `/repo/${name}`,
    transcriptPath: null,
    env: { tmuxPane: `%${name}` },
  });
}

function terminalFixture(
  name: string,
  inject: (text: string, beforeWrite: () => string | null, beforePaste?: (phase: "prepare" | "write") => void) => Promise<InjectResult>,
  pickupTimeoutMs = 15,
  beforeBoundary: (text: string) => Promise<void> = async () => {},
  conversationDelivery?: () => VoiceConversationCoordinator | undefined,
) {
  const registry = new Registry();
  registry.applyDiscovery([discovered(name)]);
  stopHook(registry, name);
  const injected: string[] = [];
  const sdkCalls: string[] = [];
  const manager = new PendingTurnManager(
    registry,
    {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async (_id, turn, beforeSend) => {
        assert.equal(beforeSend?.(), null);
        sdkCalls.push(turn.text);
        return "started";
      },
    },
    {
      idleSettleMs: 0,
      pickupTimeoutMs,
      conversationDelivery,
      inject: async (_session, text, _deps, beforeWrite, beforePaste) => {
        await beforeBoundary(text);
        const guard = beforeWrite ?? (() => null);
        const blocker = guard();
        if (blocker) {
          return { ok: false, error: blocker, pasted: false, submitVerified: false };
        }
        injected.push(text);
        return inject(text, guard, beforePaste);
      },
    },
  );
  manager.start();
  return {
    registry,
    manager,
    id: `terminal:${name}`,
    key: `agent:${name}`,
    injected,
    sdkCalls,
  };
}

test("live expiry during terminal buffer preparation keeps the unsent outbox row queued", async (t) => {
  const liveRun = await enableTerminalDrainHolds(t);
  let admitting = true;
  let pasted = false;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const f = terminalFixture("outbox-paste-drain", async (_text, _beforeWrite, beforePaste) => {
    beforePaste?.("prepare");
    assert.equal(f.manager.hasInFlightTerminalWork(), true, "the admitted attempt already holds drain");
    admitting = false;
    beforePaste?.("write");
    pasted = true;
    return { ok: true, pasted: true, submitVerified: true };
  });
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  const queued = f.manager.submit(f.id, "keep this buffered prompt").pendingTurn!;
  await until(() => f.injected.length === 1 && listPendingTurns(f.key)[0]?.state === "queued", "the refused claim to return to its queue");
  assert.equal(listPendingTurns(f.key)[0]?.id, queued.id);
  assert.match(listPendingTurns(f.key)[0]?.lastError ?? "", /draining/);
  assert.equal(pasted, false);
  assert.equal(f.manager.hasInFlightTerminalWork(), false);
});

async function enableTerminalDrainHolds(t: TestContext) {
  const { liveRun } = await import("../src/server/live-run.ts");
  const deadline = Object.getOwnPropertyDescriptor(liveRun, "deadline")!;
  Object.defineProperty(liveRun, "deadline", { value: Number.MAX_SAFE_INTEGER });
  t.after(() => { Object.defineProperty(liveRun, "deadline", deadline); });
  return liveRun;
}

test("an unconfirmed terminal display state does not hold drain without a work cycle", () => {
  const registry = new Registry();
  const name = "presumed-working-drain";
  registry.applyDiscovery([discovered(name)]);
  const session = registry.snapshot().sessions[0]!;
  assert.equal(session.stateConfirmed, false);
  assert.equal(session.state, "working");
  assert.equal(registry.hasInFlightTerminalWork(), false);
  userPromptHook(registry, name);
  assert.equal(registry.hasInFlightTerminalWork(), true);
  stopHook(registry, name);
  assert.equal(registry.hasInFlightTerminalWork(), false);
});

for (const outcome of ["pickup timeout", "unknown paste"] as const) test(`timed ownership survives an outbox ${outcome}`, async t => {
  await enableTerminalDrainHolds(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const name = `outbox-drain-${outcome}`;
  const f = terminalFixture(name, async (_text, beforeWrite) => {
    assert.equal(beforeWrite(), null, "the submission guard ignores only this delivery's own hold");
    return outcome === "pickup timeout"
      ? { ok: true, pasted: true, submitVerified: false }
      : { ok: false, pasted: true, submitVerified: false, error: "write outcome unknown" };
  }, 10_000);
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  f.manager.submit(f.id, "keep the submitted prompt owned");
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.injected.length, 1, "the pane write reached its scripted result");
  if (outcome === "pickup timeout") t.mock.timers.tick(10_000);
  assert.equal(listPendingTurns(f.key)[0]?.state, "uncertain", "uncertain without replay");
  assert.equal(f.manager.hasInFlightTerminalWork(), true);
  userPromptHook(f.registry, name);
  stopHook(f.registry, name);
  assert.equal(f.manager.hasInFlightTerminalWork(), false);
  assert.equal(listPendingTurns(f.key)[0]?.state, "uncertain");
  assert.equal(f.injected.length, 1);
});

for (const retryAccepted of [false, true]) test(`one completion cannot release both timed submissions after an uncertain retry (accepted=${retryAccepted})`, async t => {
  const liveRun = await enableTerminalDrainHolds(t);
  const { LiveRun, watchLiveRun } = await import("../src/server/live-run.ts");
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 100_000 });
  const run = new LiveRun(10, () => Date.now() - 100_000, 0);
  t.mock.method(liveRun, "allowsStart", () => run.allowsStart());
  const name = `two-submission-drain-${retryAccepted}`;
  let writes = 0;
  const f = terminalFixture(name, async () => ++writes === 2 && retryAccepted
    ? { ok: true, pasted: true, submitVerified: true }
    : { ok: false, pasted: true, submitVerified: false, error: "write outcome unknown" });
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  const shutdown = t.mock.fn();
  const stopWatching = watchLiveRun(run, () => f.manager.hasInFlightTerminalWork() || f.registry.hasInFlightTerminalWork(),
    shutdown, () => {});
  t.after(stopWatching);
  f.manager.submit(f.id, "same prompt, separate submission");
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  const first = listPendingTurns(f.key)[0]!;
  assert.equal(first.state, "uncertain");
  assert.equal(f.injected.length, 1);
  assert.ok(f.manager.retry(f.id, first.id, first.revision));
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.injected.length, 2, "both transport attempts reached the pane");
  assert.equal(listPendingTurns(f.key)[0]?.state, retryAccepted ? undefined : "uncertain",
    "a confirmed retry retires the row; an unknown retry cannot replay automatically");

  t.mock.timers.tick(1);
  userPromptHook(f.registry, name);
  t.mock.timers.tick(1);
  stopHook(f.registry, name);
  assert.equal(f.registry.getSession(f.id)?.workCycle?.generation, 1);
  assert.equal(f.manager.hasInFlightTerminalWork(), true, "the second submission still owes its own completion");
  t.mock.timers.tick(100);
  assert.equal(run.state, "draining");
  assert.equal(shutdown.mock.callCount(), 0, "timed shutdown cannot spend the first completion twice");
  stopHook(f.registry, name);
  assert.equal(f.manager.hasInFlightTerminalWork(), true, "duplicate Stop is not another work cycle");
  t.mock.timers.tick(100);
  assert.equal(shutdown.mock.callCount(), 0);

  t.mock.timers.tick(1);
  userPromptHook(f.registry, name);
  t.mock.timers.tick(1);
  stopHook(f.registry, name);
  assert.equal(f.registry.getSession(f.id)?.workCycle?.generation, 2);
  assert.equal(f.manager.hasInFlightTerminalWork(), false);
  assert.equal(f.injected.length, 2);
  t.mock.timers.tick(500);
  assert.equal(shutdown.mock.callCount(), 1, "the existing watcher completes shutdown once both turns settle");
});

for (const action of ["retry", "resolve"] as const) test(`explicit ${action} preserves drain ownership of the earlier uncertain terminal attempt`, async t => {
  await enableTerminalDrainHolds(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = terminalFixture(`uncertain-hold-${action}`, async () => ({
    ok: false, pasted: true, submitVerified: false, error: "write outcome unknown",
  }));
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  f.manager.submit(f.id, "uncertain prompt");
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  const row = listPendingTurns(f.key)[0]!;
  assert.equal(row.state, "uncertain");
  assert.equal(f.manager.hasInFlightTerminalWork(), true);
  const releaseOther = f.manager.retainTerminalSubmission(f.id, Date.now());
  assert.ok(releaseOther);
  assert.ok(f.manager[action](f.id, row.id, row.revision));
  assert.equal(f.manager.hasInFlightTerminalWork(), true, "the unrelated submission still holds drain");
  releaseOther();
  assert.equal(f.manager.hasInFlightTerminalWork(), true, "operator resolution is not completion evidence");
  assert.equal(listPendingTurns(f.key)[0]?.state, action === "retry" ? "queued" : undefined);
  if (action === "retry") {
    const scheduling = f.manager as unknown as { nextDelivery(session: Session): { turn: { id: string } } | null };
    const current = f.registry.getSession(f.id)!;
    const unrelated = { ...current.pendingTurns[0]!, id: "unrelated-older-row" };
    assert.equal(scheduling.nextDelivery({ ...current, pendingTurns: [unrelated, ...current.pendingTurns] })?.turn.id,
      row.id, "retry selects its authorized row without admitting the unrelated older row");
    assert.equal(scheduling.nextDelivery(current)?.turn.id, row.id);
    t.mock.timers.tick(1);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(f.injected.length, 2, "the explicit retry is not blocked by its earlier hold");
    assert.equal(listPendingTurns(f.key)[0]?.state, "uncertain");
    assert.equal(f.manager.hasInFlightTerminalWork(), true, "both possible submissions remain owned");
  }
  userPromptHook(f.registry, `uncertain-hold-${action}`);
  stopHook(f.registry, `uncertain-hold-${action}`);
  if (action === "retry") {
    assert.equal(f.manager.hasInFlightTerminalWork(), true, "the retry owes a second completion");
    userPromptHook(f.registry, `uncertain-hold-${action}`);
    stopHook(f.registry, `uncertain-hold-${action}`);
  }
  assert.equal(f.manager.hasInFlightTerminalWork(), false, "only observed completions release the submitted turns");
});

test("rekeying a terminal hold does not credit the destination's earlier completions", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const owner = "rekey-generation-owner";
  const sibling = "rekey-generation-sibling";
  const destination = "agent:rekey-generation-destination";
  const f = await directTimedTerminal(t, owner);
  assert.equal((await f.inject(submitDirectPaste)).ok, true);
  f.registry.applyDiscovery([discovered(owner), { ...discovered(sibling), agentSessionId: destination }]);
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(1);
    userPromptHook(f.registry, sibling, destination);
    t.mock.timers.tick(1);
    stopHook(f.registry, sibling, destination);
  }
  const rebound = f.registry.bindLaunchedAgentSession(f.id, "claude", destination);
  assert.equal(rebound?.agentSessionId, destination);
  assert.equal(f.manager.hasInFlightTerminalWork(), true, "the physical owner's hold gets no destination credit");
  t.mock.timers.tick(1);
  userPromptHook(f.registry, owner, destination);
  t.mock.timers.tick(1);
  stopHook(f.registry, owner, destination);
  assert.equal(f.manager.hasInFlightTerminalWork(), false, "a fresh owner completion settles the moved hold");
});

test("a repeated passive completion cannot settle a second retained terminal write", async t => {
  await enableTerminalDrainHolds(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const registry = new Registry();
  const name = "passive-two-submission-drain";
  const terminal = { ...discovered(name), agent: "codex" as const, agentSessionId: `agent:${name}` };
  registry.applyDiscovery([terminal]);
  const observe = (turnStartedAt: number, lastActivity: number) => {
    registry.applyPassiveActivity(registry.getSession(terminal.syntheticId)!, { state: "idle", turnStartedAt, lastActivity });
    registry.applyDiscovery([terminal]);
  };
  observe(99_000, 99_900);
  const manager = new PendingTurnManager(registry, {
    ...unexpectedActiveSdkDelivery, sendWhenIdle: async () => assert.fail("no SDK delivery"),
  }, { idleSettleMs: 0 });
  t.after(() => manager.stop());
  manager.start();
  assert.ok(manager.retainTerminalSubmission(terminal.syntheticId, 100_000));
  assert.ok(manager.retainTerminalSubmission(terminal.syntheticId, 100_001));
  observe(100_010, 100_020);
  assert.equal(manager.hasInFlightTerminalWork(), true);
  observe(100_010, 100_020);
  observe(100_010, 100_020);
  assert.equal(manager.hasInFlightTerminalWork(), true, "polling the same native turn supplies no second completion");
  observe(100_030, 100_040);
  assert.equal(manager.hasInFlightTerminalWork(), false);
});

test("a late hook does not spend a passive completion twice on retained writes", async t => {
  await enableTerminalDrainHolds(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const registry = new Registry();
  const name = "mixed-two-submission-drain";
  const key = `agent:${name}`;
  const terminal = { ...discovered(name), agent: "codex" as const, agentSessionId: key };
  registry.applyDiscovery([terminal]);
  const passive = (turnStartedAt: number, lastActivity: number) => {
    registry.applyPassiveActivity(registry.getSession(terminal.syntheticId)!, { state: "idle", turnStartedAt, lastActivity });
    registry.applyDiscovery([terminal]);
  };
  const hook = (event: "UserPromptSubmit" | "Stop") => registry.applyHook({
    agent: "codex", event, sessionId: key, cwd: `/repo/${name}`, transcriptPath: null, env: { tmuxPane: `%${name}` },
  });
  passive(99_000, 99_900);
  const manager = new PendingTurnManager(registry, {
    ...unexpectedActiveSdkDelivery, sendWhenIdle: async () => assert.fail("no SDK delivery"),
  }, { idleSettleMs: 0 });
  t.after(() => manager.stop());
  manager.start();
  assert.ok(manager.retainTerminalSubmission(terminal.syntheticId, 100_000));
  assert.ok(manager.retainTerminalSubmission(terminal.syntheticId, 100_001));
  passive(100_010, 100_020);
  assert.equal(manager.hasInFlightTerminalWork(), true);
  t.mock.timers.tick(50);
  hook("UserPromptSubmit");
  t.mock.timers.tick(1);
  hook("Stop");
  assert.equal(registry.getSession(terminal.syntheticId)?.workCycle?.generation, 1);
  assert.equal(manager.hasInFlightTerminalWork(), true, "the late hook describes the already-credited turn");
  t.mock.timers.tick(1);
  hook("UserPromptSubmit");
  t.mock.timers.tick(1);
  hook("Stop");
  assert.equal(registry.getSession(terminal.syntheticId)?.workCycle?.generation, 2);
  assert.equal(manager.hasInFlightTerminalWork(), true, "the old passive start cannot identify a second submitted turn");
  passive(100_052, 100_053);
  // The hook already published this idle timestamp. A later observation makes the
  // newly available native start visible without manufacturing another work cycle.
  t.mock.timers.tick(1);
  hook("Stop");
  assert.equal(registry.getSession(terminal.syntheticId)?.workCycle?.generation, 2);
  assert.equal(manager.hasInFlightTerminalWork(), false, "the second native start and completion supply fresh evidence");
});

for (const initialPassive of [false, true]) test(`a late transcript cannot reuse a hook completion (prior passive=${initialPassive})`, async t => {
  await enableTerminalDrainHolds(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const registry = new Registry();
  const name = `hook-then-passive-drain-${initialPassive}`;
  const key = `agent:${name}`;
  const terminal = { ...discovered(name), agent: "codex" as const, agentSessionId: key };
  registry.applyDiscovery([terminal]);
  const passive = (turnStartedAt: number, lastActivity: number) => {
    registry.applyPassiveActivity(registry.getSession(terminal.syntheticId)!, { state: "idle", turnStartedAt, lastActivity });
    registry.applyDiscovery([terminal]);
  };
  const hook = (event: "UserPromptSubmit" | "Stop") => registry.applyHook({
    agent: "codex", event, sessionId: key, cwd: `/repo/${name}`, transcriptPath: null, env: { tmuxPane: `%${name}` },
  });
  if (initialPassive) passive(99_000, 99_900);
  else hook("Stop");
  const manager = new PendingTurnManager(registry, {
    ...unexpectedActiveSdkDelivery, sendWhenIdle: async () => assert.fail("no SDK delivery"),
  }, { idleSettleMs: 0 });
  t.after(() => manager.stop());
  manager.start();
  assert.ok(manager.retainTerminalSubmission(terminal.syntheticId, 100_000));
  assert.ok(manager.retainTerminalSubmission(terminal.syntheticId, 100_001));
  t.mock.timers.tick(10);
  hook("UserPromptSubmit");
  t.mock.timers.tick(10);
  hook("Stop");
  assert.equal(manager.hasInFlightTerminalWork(), true);
  passive(100_010, 100_020);
  t.mock.timers.tick(1);
  hook("Stop");
  assert.equal(registry.getSession(terminal.syntheticId)?.workCycle?.generation, 1);
  assert.equal(manager.hasInFlightTerminalWork(), true, "the late transcript describes the already-credited completion");
  passive(100_030, 100_040);
  t.mock.timers.tick(30);
  hook("UserPromptSubmit");
  t.mock.timers.tick(1);
  hook("Stop");
  assert.equal(registry.getSession(terminal.syntheticId)?.workCycle?.generation, 2);
  assert.equal(manager.hasInFlightTerminalWork(), false);
});

test("a confirmed refusal leaves no phantom completion debt for the surviving write", async t => {
  const name = "refused-first-submission-drain";
  await enableTerminalDrainHolds(t);
  const f = terminalFixture(name, async () => assert.fail("no outbox delivery"));
  t.after(() => f.manager.stop());
  const releaseFirst = f.manager.retainTerminalSubmission(f.id, Date.now());
  assert.ok(releaseFirst);
  assert.ok(f.manager.retainTerminalSubmission(f.id, Date.now()));
  releaseFirst();
  userPromptHook(f.registry, name);
  stopHook(f.registry, name);
  assert.equal(f.manager.hasInFlightTerminalWork(), false);
});

test("a timed outbox hold settled during injection is not recreated at pickup", async t => {
  const name = "outbox-fast-completion-drain";
  await enableTerminalDrainHolds(t);
  const f = terminalFixture(name, async () => {
    userPromptHook(f.registry, name);
    stopHook(f.registry, name);
    return { ok: true, pasted: true, submitVerified: true };
  });
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  f.manager.submit(f.id, "finish during injection");
  await until(() => f.injected.length === 1 && listPendingTurns(f.key).length === 0, "fast submission to retire");
  assert.equal(f.manager.hasInFlightTerminalWork(), false);
});

async function directTimedTerminal(t: TestContext, name: string) {
  const liveRun = await enableTerminalDrainHolds(t);
  const { injectPromptForRuntime } = await import("../src/server/sdk/deliver.ts");
  const f = terminalFixture(name, async () => assert.fail("no outbox delivery"));
  t.after(() => f.manager.stop());
  const inject = (paste: (text: string, beforePaste?: () => void) => Promise<PasteResult>) => {
    const pane: BoundPane = {
      kind: "multiplexer", backend: "tmux", label: "tmux", token: "direct-submit", capture: null, mode: null,
      write: {
        text: async () => assert.fail("direct inject uses paste"),
        keys: async () => assert.fail("the paste already submitted"),
        paste,
      },
    };
    return injectPromptForRuntime(undefined, f.registry.getSession(f.id)!, "direct prompt", {
      pane: () => pane, capture: async () => null, sleep: async () => {},
    }, undefined, "human", (id, boundaryAt) => f.manager.retainTerminalSubmission(id, boundaryAt));
  };
  return { ...f, liveRun, inject };
}

const submitDirectPaste = async (_text: string, beforePaste?: () => void) => {
  beforePaste?.();
  return { ok: true, outcomeUnknown: false, submitted: true } as const;
};

test("a direct terminal submit holds timed drain open through pickup and completion", async (t) => {
  const f = await directTimedTerminal(t, "direct-inject-drain");
  assert.equal(f.registry.getSession(f.id)?.state, "idle");
  const result = await f.inject(submitDirectPaste);
  assert.equal(result.ok, true, result.error);
  assert.equal(f.liveRun.inFlight, 0, "the transport has returned");
  assert.equal(f.registry.getSession(f.id)?.state, "idle", "discovery has not observed pickup yet");
  assert.equal(f.manager.hasInFlightTerminalWork(), true);
  userPromptHook(f.registry, "direct-inject-drain");
  assert.equal(f.registry.getSession(f.id)?.state, "working");
  assert.equal(f.manager.hasInFlightTerminalWork(), true);
  stopHook(f.registry, "direct-inject-drain");
  assert.equal(f.manager.hasInFlightTerminalWork(), false);
});

test("a direct terminal turn can finish before paste returns", async (t) => {
  const name = "direct-inject-fast-completion";
  const f = await directTimedTerminal(t, name);
  const result = await f.inject(async (text, beforePaste) => {
    const submitted = await submitDirectPaste(text, beforePaste);
    userPromptHook(f.registry, name);
    assert.equal(f.registry.getSession(f.id)?.state, "working");
    stopHook(f.registry, name);
    assert.equal(f.registry.getSession(f.id)?.state, "idle");
    assert.equal(f.liveRun.inFlight, 1, "transport still owns the operation");
    return submitted;
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(f.liveRun.inFlight, 0);
  assert.equal(f.manager.hasInFlightTerminalWork(), false, "the already-completed turn cannot hold drain open");
});

test("a second terminal sharing the conversation cannot settle the submitting terminal's hold", async (t) => {
  const owner = "direct-inject-shared-owner";
  const other = "direct-inject-shared-other";
  const f = await directTimedTerminal(t, owner);
  assert.equal((await f.inject(submitDirectPaste)).ok, true);
  f.registry.applyDiscovery([
    { ...discovered(owner), agentSessionId: f.key },
    { ...discovered(other), agentSessionId: f.key },
  ]);
  const siblingId = `terminal:${other}`;
  assert.equal(f.registry.getSession(siblingId)?.agentSessionId, f.key);
  userPromptHook(f.registry, other, f.key);
  assert.equal(f.registry.getSession(siblingId)?.state, "working");
  assert.equal(f.manager.hasInFlightTerminalWork(), true);
  stopHook(f.registry, other, f.key);
  assert.equal(f.registry.getSession(siblingId)?.state, "idle");
  assert.equal(f.manager.hasInFlightTerminalWork(), true);
  userPromptHook(f.registry, owner);
  stopHook(f.registry, owner);
  assert.equal(f.manager.hasInFlightTerminalWork(), false);
});

test("pickup evidence still settles an outbox row with a retained terminal submission", async (t) => {
  await enableTerminalDrainHolds(t);
  const name = "pickup-with-retained-submit";
  const f = terminalFixture(name, async () => ({ ok: true, pasted: true, submitVerified: false }), 10_000);
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  f.manager.submit(f.id, "await terminal pickup");
  await until(() => f.injected.length === 1, "the unverified paste");
  assert.equal(listPendingTurns(f.key)[0]?.state, "sending");

  assert.ok(f.manager.retainTerminalSubmission(f.id, Date.now()));
  userPromptHook(f.registry, name);
  assert.equal(f.registry.getSession(f.id)?.state, "working");
  assert.equal(listPendingTurns(f.key).length, 0, "the retained submission did not hide pickup");
  assert.equal(f.manager.hasInFlightTerminalWork(), true, "the work is still active");
  stopHook(f.registry, name);
  assert.equal(f.manager.hasInFlightTerminalWork(), true, "the separately retained submission still owes a completion");
  userPromptHook(f.registry, name);
  stopHook(f.registry, name);
  assert.equal(f.manager.hasInFlightTerminalWork(), false);
});

test("a retained submission blocks dequeue onto a surviving terminal on the same key", async (t) => {
  await enableTerminalDrainHolds(t);
  const owner = "direct-inject-exited-owner";
  const sibling = "direct-inject-surviving-sibling";
  const f = terminalFixture(owner, async () => ({ ok: true, pasted: true, submitVerified: true }));
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  const release = f.manager.retainTerminalSubmission(f.id, Date.now());
  assert.ok(release);
  f.registry.applyDiscovery([{ ...discovered(sibling), agentSessionId: f.key }]);
  stopHook(f.registry, sibling, f.key);
  const siblingId = `terminal:${sibling}`;
  assert.equal(f.registry.getSession(f.id)?.state, "exited");
  assert.equal(f.registry.sessionForNoteKey(f.key)?.id, siblingId);
  assert.ok(f.manager.submit(siblingId, "wait for the retained submission").pendingTurn);
  await tick();
  assert.deepEqual(f.injected, []);
  release();
  await until(() => f.injected.length === 1, "delivery after the shared hold is released");
});

test("reset clears only the resetting terminal's hold on a shared conversation", async (t) => {
  const owner = "direct-inject-reset-owner";
  const other = "direct-inject-reset-other";
  const f = await directTimedTerminal(t, owner);
  assert.equal((await f.inject(submitDirectPaste)).ok, true);
  f.registry.applyDiscovery([
    { ...discovered(owner), agentSessionId: f.key },
    { ...discovered(other), agentSessionId: f.key },
  ]);
  const otherId = `terminal:${other}`;
  assert.ok(f.manager.retainTerminalSubmission(otherId, Date.now()));
  await f.manager.invalidateForReset(otherId);
  assert.equal(f.manager.hasInFlightTerminalWork(), true, "the submitting terminal still owns its hold");
  userPromptHook(f.registry, owner);
  stopHook(f.registry, owner);
  assert.equal(f.manager.hasInFlightTerminalWork(), false, "the reset terminal no longer owns a hold");
});

test("a failed queue rekey preserves the moving terminal's drain hold", async (t) => {
  const name = "rekey-busy-terminal";
  const f = await directTimedTerminal(t, name);
  const target = "agent:rekey-busy-target";
  assert.equal((await f.inject(submitDirectPaste)).ok, true);
  for (const key of [f.key, target]) {
    t.after(() => { clearPendingTurns(key); });
    createPendingTurn({ id: key, noteKey: key, text: "sending", now: 1 });
    assert.ok(claimNextPendingTurn(key, 2));
  }
  assert.equal(f.registry.bindLaunchedAgentSession(f.id, "claude", target)?.agentSessionId, target);
  assert.equal(listPendingTurns(f.key)[0]?.state, "sending");
  assert.equal(f.manager.hasInFlightTerminalWork(), true);
  f.registry.applyHook({
    agent: "claude", event: "UserPromptSubmit", sessionId: target, cwd: `/repo/${name}`,
    transcriptPath: null, env: { tmuxPane: `%${name}` },
  });
  assert.equal(f.manager.hasInFlightTerminalWork(), true);
  f.registry.applyHook({
    agent: "claude", event: "Stop", sessionId: target, cwd: `/repo/${name}`,
    transcriptPath: null, env: { tmuxPane: `%${name}` },
  });
  assert.equal(f.manager.hasInFlightTerminalWork(), false);
});

test("a rekeyed terminal can release its hold while another terminal owns pickup", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  const deadline = Object.getOwnPropertyDescriptor(liveRun, "deadline")!;
  Object.defineProperty(liveRun, "deadline", { value: Number.MAX_SAFE_INTEGER });
  const owner = "rekey-pickup-owner";
  const other = "rekey-pickup-other";
  let finishInjection!: () => void;
  const injectionMayFinish = new Promise<void>(resolve => { finishInjection = resolve; });
  let startInjection!: () => void;
  const started = new Promise<void>(resolve => { startInjection = resolve; });
  const f = terminalFixture(owner, async () => {
    startInjection();
    await injectionMayFinish;
    return { ok: true, pasted: true, submitVerified: true };
  });
  t.after(() => {
    finishInjection();
    f.manager.stop();
    clearPendingTurns(f.key);
    Object.defineProperty(liveRun, "deadline", deadline);
  });
  f.manager.submit(f.id, "outbox pickup");
  await started;
  f.registry.applyDiscovery([
    { ...discovered(owner), agentSessionId: f.key },
    { ...discovered(other), agentSessionId: f.key },
  ]);
  const otherId = `terminal:${other}`;
  assert.equal(f.registry.getSession(otherId)?.agentSessionId, f.key);
  const release = f.manager.retainTerminalSubmission(otherId, Date.now());
  assert.ok(release);
  const rebound = f.registry.bindLaunchedAgentSession(otherId, "claude", `agent:${other}`);
  assert.equal(rebound?.agentSessionId, `agent:${other}`);
  release();

  finishInjection();
  await until(() => listPendingTurns(f.key)[0]?.state === "uncertain", "the original pickup to settle");
  assert.equal(f.manager.hasInFlightTerminalWork(), true, "releasing the sibling cannot remove the original write boundary");
  userPromptHook(f.registry, owner);
  stopHook(f.registry, owner);
  assert.equal(f.manager.hasInFlightTerminalWork(), false);
});

test("a confirmed direct paste refusal removes only its own hold", async (t) => {
  const name = "direct-inject-refused";
  const f = await directTimedTerminal(t, name);
  const refuse = async (_text: string, beforePaste?: () => void): Promise<PasteResult> => {
    beforePaste?.();
    return { ok: false, outcomeUnknown: false, submitted: false, error: "pane refused the write" };
  };
  assert.equal((await f.inject(refuse)).pasted, false);
  assert.equal(f.manager.hasInFlightTerminalWork(), false);

  assert.equal((await f.inject(submitDirectPaste)).ok, true);
  assert.equal((await f.inject(refuse)).pasted, false);
  assert.equal(f.manager.hasInFlightTerminalWork(), true, "the first submission still awaits pickup");
  userPromptHook(f.registry, name);
  stopHook(f.registry, name);
  assert.equal(f.manager.hasInFlightTerminalWork(), false);
});
const { openDb } = await import("../src/server/db.ts");
const { parseReviewEnvelope } = await import("../src/shared/review-message-envelope.ts");

for (const runtime of ["sdk", "terminal"] as const) {
  for (const rotateAt of ["queue", "write"] as const) {
    test(`a queued conversation cannot reach a later ${runtime} episode at ${rotateAt} without a live grant`, async t => {
      applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
      t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false }));
      const name = "rotated-" + runtime + "-" + rotateAt;
      let identity = "first";
      let prepared = 0;
      const beforeBoundary = async () => { prepared++; identity = "second"; };
      const sent: string[] = [];
      const f = runtime === "sdk" ? sdkFixture(name, async text => {
        sent.push(text);
        return "started";
      }, { beforeBoundary }) : terminalFixture(name, async text => {
        sent.push(text);
        return { ok: true, pasted: true, submitVerified: true };
      }, 15, beforeBoundary);
      t.after(() => f.manager.stop());
      t.mock.method(f.registry, "operatorReplyIdentity", () => identity);
      if (runtime === "sdk") idle(f.registry, f.id);
      const row = f.manager.submitSpoken(f.id, "Check the build", name, undefined, "conversation").pendingTurn;
      assert.ok(row);
      if (rotateAt === "queue") identity = "second";
      await until(() => listPendingTurns(f.key).length === 0, "old episode row settled");
      assert.deepEqual(sent, []);
      assert.equal(prepared, rotateAt === "queue" ? 0 : 1);
      assert.equal(openDb().prepare("SELECT 1 FROM operator_request_deliveries WHERE request_id = ?").get(row.id), undefined);
    });
  }

  test(`Push-to-talk hangup after preparation blocks the stale ${runtime} write and delivers the original turn once`, async t => {
    const { conversationRequest } = await import("./helpers/conversation-request.ts");
    const { deferred } = await import("./helpers/deferred.ts");
    const { parseRequestLine } = await import("../src/shared/voice-direct-answers.ts");
    for (const id of ["voice", "voice-spoken-replies", "voice-conversation"] as const) {
      applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
      t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
    }
    const name = "prepared-hangup-" + runtime;
    const resume = deferred();
    const prepared: string[] = [];
    const accepted: string[] = [];
    const beforeBoundary = async (text: string) => {
      prepared.push(text);
      if (prepared.length === 1) await resume.promise;
    };
    let call: VoiceConversationCoordinator | undefined;
    const conversationDelivery = () => call;
    const f = runtime === "sdk" ? sdkFixture(name, async text => {
      accepted.push(text);
      return "started";
    }, { beforeBoundary, conversationDelivery }) : terminalFixture(name, async text => {
      accepted.push(text);
      return { ok: true, pasted: true, submitVerified: true };
    }, 15, beforeBoundary, conversationDelivery);
    t.after(() => { resume.resolve(); f.manager.stop(); });
    if (runtime === "sdk") idle(f.registry, f.id);
    const delivered: string[] = [];
    t.after(f.registry.onTurnDelivered(event => delivered.push(event.turnId)));
    const words = "Check the build.";
    call = conversationRequest(t, f.registry, f.id, name, words, (turn, queued) => {
      const result = f.manager.submitSpoken(f.id, turn.utterance.text, turn.utterance.id, queued, "conversation");
      return result.pendingTurn ? "accepted" : "failed";
    });
    await until(() => prepared.length === 1, "prepared conversation prompt");
    const requestId = parseRequestLine(prepared[0]!)!.requestId;
    assert.match(prepared[0]!, /Push-to-talk conversation\./);
    assert.ok(call.hasGrant(f.id, requestId));
    // Rebuilding guidance must not consume the last transcript verification attempt.
    assert.equal(openDb().prepare("UPDATE pending_turns SET spoken_proof_failures = 2 WHERE id = ? AND state = 'sending'")
      .run(requestId).changes, 1);
    call.retire();
    resume.resolve();
    await until(() => delivered.length > 0, "delivery after hangup", 5_000);
    assert.equal(prepared.length, 2);
    assert.deepEqual(accepted, [prepared[1]]);
    assert.doesNotMatch(accepted[0]!, /Push-to-talk conversation\./);
    const deliveredPrompt = parseRequestLine(accepted[0]!);
    assert.equal(deliveredPrompt?.words, words);
    assert.equal(deliveredPrompt?.requestId, requestId);
    assert.deepEqual(delivered, [requestId]);
    assert.deepEqual(listPendingTurns(f.key), []);
  });

  test(`conversation mode: ${runtime} receives the saved name on activation and refreshes it only after exit`, async t => {
    const { setUiConfig } = await import("../src/server/ui-config.ts");
    const { routeUtterance, VoiceUtteranceSchema } = await import("../src/shared/voice-routing.ts");
    const { parseRequestLine } = await import("../src/shared/voice-direct-answers.ts");
    for (const id of ["voice", "voice-spoken-replies"] as const) {
      applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
      t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
    }
    const name = "conversation-name-" + runtime;
    const f = runtime === "sdk" ? sdkFixture(name, async () => "started") :
      terminalFixture(name, async () => ({ ok: true, pasted: true, submitVerified: true }));
    t.after(() => f.manager.stop());
    if (runtime === "sdk") idle(f.registry, f.id);
    const prompts = "calls" in f ? f.calls : f.injected;
    const delivered = new Map<string, string | undefined>();
    t.after(f.registry.onTurnDelivered(event => delivered.set(event.turnId, event.humanText)));
    const send = async (words: string, typed = false) => {
      const id = name + "-" + prompts.length;
      const decision = routeUtterance(VoiceUtteranceSchema.parse({ id, capturedAt: 1, text: "Steve, " + words, backend: "fluidaudio" }),
        { roster: [{ name: "Steve", key: "resident:Steve", kind: "resident", taskId: null, sessionId: f.id,
          role: "Review builds", colorId: null, agent: "claude", state: "running" }] });
      assert.equal(decision.kind, "addressed");
      const turn = typed ? f.manager.submit(f.id, words, true) : f.manager.submitSpoken(decision.target.sessionId!, decision.text, id);
      assert.ok(turn.pendingTurn);
      const requestId = turn.pendingTurn.id;
      await until(() => delivered.has(requestId), "confirmed delivery of " + words);
      assert.equal(delivered.get(requestId), words, "human attribution excludes runtime instructions");
      const prompt = prompts.at(-1)!;
      assert.equal(parseRequestLine(prompt)?.requestId, requestId);
      if (!typed) assert.match(prompt, /mission-control:spoken-reply/);
      if (runtime === "terminal") {
        userPromptHook(f.registry, name);
        stopHook(f.registry, name);
      }
      return prompt;
    };
    setUiConfig({ operatorName: "Commander" });
    assert.doesNotMatch(await send("Can we start conversation mode later?"), /Commander/);
    const activation = await send("Start conversation mode.");
    assert.match(activation, /occasionally, not in every reply/);
    assert.match(activation, /"Commander"/);
    setUiConfig({ operatorName: 'Zoë "Z"' });
    const repeatedStart = await send("Start conversation mode.");
    assert.match(repeatedStart, /"Commander"/);
    assert.doesNotMatch(repeatedStart, /Zoë/);
    assert.doesNotMatch(await send("How are we doing?", true), /Commander|Zoë/);
    const followup = await send("Did the build pass?");
    assert.match(followup, /"Commander"/);
    assert.doesNotMatch(followup, /Zoë/);
    assert.doesNotMatch(await send("End conversation."), /Commander|Zoë/);
    assert.doesNotMatch(await send("Anything else?"), /Commander|Zoë/);
    const restarted = await send("start conversation mode");
    assert.ok(restarted.includes(JSON.stringify('Zoë "Z"')));
    assert.doesNotMatch(restarted, /Commander/);
  });
}

async function startTerminalSwitch(t: TestContext, f: ReturnType<typeof terminalFixture>) {
  const { setUiConfig } = await import("../src/server/ui-config.ts");
  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  t.after(() => f.manager.stop());
  const sdk = "sdk:" + f.key;
  f.registry.registerSdkSession({ id: sdk, name: "first", agent: "claude", cwd: home, agentSessionId: "first-" + f.key });
  idle(f.registry, sdk);
  const delivered = new Set<string>();
  t.after(f.registry.onTurnDelivered(event => delivered.add(event.turnId)));
  const sendSdk = async (words: string) => {
    const index = f.sdkCalls.length;
    const turn = f.manager.submitSpoken(sdk, words, sdk + "-" + index).pendingTurn!;
    await until(() => delivered.has(turn.id), "SDK delivery of " + words);
    assert.match(f.sdkCalls[index]!, /mission-control:spoken-reply/);
    return f.sdkCalls[index]!;
  };

  setUiConfig({ operatorName: "Avery" });
  assert.match(await sendSdk("Start conversation mode"), /"Avery"/);
  setUiConfig({ operatorName: "Sam" });
  const start = f.manager.submitSpoken(f.id, "Start conversation mode", f.id + "-start").pendingTurn!;
  await until(() => f.injected.length === 1, "terminal Start paste");
  assert.match(f.injected[0]!, /"Sam"/);
  return { start, delivered, sendSdk };
}

test("conversation mode: a pasted terminal Start switches guidance from the SDK only after pickup", async t => {
  const name = "name-terminal-pickup";
  const f = terminalFixture(name, async () => ({ ok: true, pasted: true, submitVerified: false }), 10_000);
  const { start, delivered, sendSdk } = await startTerminalSwitch(t, f);
  const pending = await sendSdk("Any updates?");
  assert.match(pending, /"Avery"/);
  assert.doesNotMatch(pending, /Sam/);
  assert.equal(delivered.has(start.id), false);
  assert.equal(listPendingTurns(f.key)[0]?.state, "sending");

  userPromptHook(f.registry, name);
  await until(() => delivered.has(start.id), "terminal Start pickup");
  stopHook(f.registry, name);
  const followup = f.manager.submitSpoken(f.id, "What changed?", "pickup-followup").pendingTurn!;
  await until(() => f.injected.length === 2, "terminal follow-up paste");
  assert.match(f.injected[1]!, /^What changed\?[\s\S]*"Sam"/);
  assert.doesNotMatch(f.injected[1]!, /Avery/);
  userPromptHook(f.registry, name);
  await until(() => delivered.has(followup.id), "terminal follow-up pickup");
  assert.doesNotMatch(await sendSdk("Anything else?"), /Conversation mode is on|Avery|Sam/);
});

test("conversation mode: a terminal Start pickup timeout leaves SDK guidance active and the terminal without guidance", async t => {
  const f = terminalFixture("name-terminal-timeout", async text => ({
    ok: true, pasted: true, submitVerified: text.startsWith("What changed?"),
  }), 10);
  const { start, delivered, sendSdk } = await startTerminalSwitch(t, f);
  const startRow = () => listPendingTurns(f.key).find(row => row.id === start.id);
  await until(() => startRow()?.state === "uncertain", "terminal Start pickup deadline");
  const expired = startRow()!;
  assert.match(expired.lastError ?? "", /could not confirm/);
  assert.equal(delivered.has(start.id), false);
  const continued = await sendSdk("Any updates?");
  assert.match(continued, /"Avery"/);
  assert.doesNotMatch(continued, /Sam/);

  // Resolve the uncertain row without replaying Start so the next terminal turn can drain.
  assert.ok(f.manager.resolve(f.id, expired.id, expired.revision));
  const followup = f.manager.submitSpoken(f.id, "What changed?", "timeout-followup").pendingTurn!;
  await until(() => delivered.has(followup.id), "ordinary terminal follow-up after timeout");
  assert.match(f.injected[1]!, /^What changed\?[\s\S]*mission-control:spoken-reply/);
  assert.doesNotMatch(f.injected[1]!, /Conversation mode is on|Avery|Sam/);
});

test("conversation mode: only a confirmed activation switches the name guidance to another session", async t => {
  const { setUiConfig } = await import("../src/server/ui-config.ts");
  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  let refuse = false;
  const f = sdkFixture("name-first", async () => refuse ? null : "started");
  t.after(() => f.manager.stop());
  const second = "sdk:name-second";
  f.registry.registerSdkSession({ id: second, name: "second", agent: "claude", cwd: home, agentSessionId: "second-native" });
  idle(f.registry, f.id);
  idle(f.registry, second);
  const send = async (sessionId: string, words: string) => {
    const count = f.calls.length;
    const queued = f.manager.submitSpoken(sessionId, words, "switch-" + count).pendingTurn!;
    await until(() => f.calls.length > count && !listPendingTurns(queued.noteKey).some(row => row.state === "sending"), words);
    const row = listPendingTurns(queued.noteKey).find(row => row.id === queued.id);
    if (refuse) {
      assert.equal(row?.state, "queued");
      assert.ok(f.manager.recall(sessionId, row.id, row.revision));
    } else assert.equal(row, undefined);
    return f.calls.at(-1)!;
  };
  setUiConfig({ operatorName: "Avery" });
  assert.match(await send(f.id, "Start conversation mode"), /"Avery"/);
  setUiConfig({ operatorName: "Sam" });
  refuse = true;
  await send(second, "Start conversation mode");
  refuse = false;
  assert.doesNotMatch(await send(second, "Any updates?"), /Avery|Sam/);
  assert.match(await send(f.id, "Any updates?"), /"Avery"/);
  assert.match(await send(second, "Start conversation mode"), /"Sam"/);
  assert.doesNotMatch(await send(f.id, "How about now?"), /Avery|Sam/);
});

test("conversation mode: a refused SDK end preserves the captured name until an end is confirmed", async t => {
  const { setUiConfig } = await import("../src/server/ui-config.ts");
  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  let refuseEnd = true;
  const { registry, manager, calls, id, key } = sdkFixture("name-refused-end", async text =>
    refuseEnd && text.startsWith("End conversation") ? null : "started");
  t.after(() => manager.stop());
  const delivered = new Set<string>();
  t.after(registry.onTurnDelivered(event => delivered.add(event.turnId)));
  idle(registry, id);
  const send = async (words: string) => {
    const index = calls.length;
    const turn = manager.submitSpoken(id, words, "end-confirmed-" + index).pendingTurn!;
    await until(() => delivered.has(turn.id), "confirmed delivery of " + words);
    assert.match(calls[index]!, /mission-control:spoken-reply/);
    return calls[index]!;
  };
  setUiConfig({ operatorName: "Avery" });
  assert.match(await send("Start conversation mode"), /"Avery"/);
  setUiConfig({ operatorName: "Sam" });
  const end = manager.submitSpoken(id, "End conversation", "end-refused").pendingTurn!;
  await until(() => calls.length === 2 && listPendingTurns(key)[0]?.state === "queued", "refused end returned to the queue");
  assert.equal(delivered.has(end.id), false);
  // Recall the refused row so it cannot retry ahead of the next ordinary message.
  assert.ok(manager.recall(id, end.id, listPendingTurns(key)[0]!.revision));
  const continued = await send("Any updates?");
  assert.match(continued, /"Avery"/);
  assert.doesNotMatch(continued, /Sam/);

  refuseEnd = false;
  await send("End conversation");
  assert.doesNotMatch(await send("Anything else?"), /Conversation mode is on|Avery|Sam/);
});

for (const event of ["voice-off", "voice", "voice-spoken-replies", "session-remove", "native-key-change"] as const) {
  const change = event === "voice" || event === "voice-spoken-replies" ? `disabling the ${event} flag` : event;
  test(`conversation mode: ${change} clears guidance until reactivation reads the new name`, async t => {
    const { setUiConfig } = await import("../src/server/ui-config.ts");
    const { voiceStateOff } = await import("../src/shared/voice.ts");
    const { onFeatureFlagsChanged } = await import("../src/server/feature-flags/index.ts");
    for (const id of ["voice", "voice-spoken-replies"] as const) {
      applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
      t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
    }
    const name = "name-cleanup-" + event;
    const { manager, registry, calls, id, key } = sdkFixture(name, async () => "started");
    t.after(() => manager.stop());
    idle(registry, id);
    const send = async (words: string) => {
      const index = calls.length;
      const queued = manager.submitSpoken(id, words, name + "-" + index).pendingTurn;
      assert.ok(queued);
      await until(() => calls.length > index && !listPendingTurns(queued.noteKey).some(row => row.id === queued.id), words);
      assert.match(calls[index]!, /mission-control:spoken-reply/);
      return calls[index]!;
    };
    setUiConfig({ operatorName: "Avery" });
    assert.match(await send("Start conversation mode"), /"Avery"/);
    setUiConfig({ operatorName: "Sam" });
    assert.match(await send("Any updates?"), /"Avery"/);

    if (event === "voice-off") {
      const listening = { ...voiceStateOff(), mode: "listening" as const };
      registry.emitVoiceState(listening);
      registry.emitVoiceState(voiceStateOff());
      registry.emitVoiceState(listening);
    } else if (event === "voice" || event === "voice-spoken-replies") {
      const unsubscribe = onFeatureFlagsChanged(config => registry.emitFeatureFlags(config));
      try {
        assert.ok(applyFeatureFlagIntent({ kind: "flag", id: event, enabled: false }).ok);
        assert.ok(applyFeatureFlagIntent({ kind: "flag", id: event, enabled: true }).ok);
      } finally {
        unsubscribe();
      }
    } else if (event === "session-remove") {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      registry.applyDriverEvent(id, { kind: "exited", reason: "closed", resumable: false });
      t.mock.timers.tick(9_000);
      t.mock.timers.reset();
      assert.equal(registry.getSession(id), undefined);
      // Reuse both identities so a stale conversation cannot hide behind a changed id.
      registry.registerSdkSession({ id, name, agent: "claude", cwd: "/repo/" + name, agentSessionId: key });
      idle(registry, id);
    } else {
      registry.applyDriverEvent(id, { kind: "bound", agentSessionId: key + "-new", transcriptPath: null, modelId: null, pid: null });
      assert.equal(registry.getSession(id)?.agentSessionId, key + "-new");
      idle(registry, id);
    }

    assert.doesNotMatch(await send("How about now?"), /Conversation mode is on|Avery|Sam/);
    const restarted = await send("Start conversation mode");
    assert.match(restarted, /"Sam"/);
    assert.doesNotMatch(restarted, /Avery/);
  });
}

test("conversation mode: the injected name reader runs only for a fresh activation", async () => {
  const { ConversationMode } = await import("../src/server/voice/conversation-guidance.ts");
  const names = ["Avery", "Sam"];
  const mode = new ConversationMode(() => names.shift() ?? assert.fail("unexpected name read"));
  const prepare = (words: string) => mode.prepare("session", words, words);
  assert.equal(prepare("Updates?").text, "Updates?");
  const first = prepare("Start conversation mode");
  assert.match(first.text, /"Avery"/);
  mode.delivered(first.transition!);
  const repeat = prepare("Start conversation mode");
  assert.match(repeat.text, /"Avery"/);
  assert.equal(repeat.transition, undefined);
  assert.match(prepare("Updates?").text, /"Avery"/);
  mode.delivered(prepare("End conversation").transition!);
  assert.match(prepare("Start conversation mode").text, /"Sam"/);
  assert.deepEqual(names, []);
});

test("conversation mode: copied confirmation handles apply only to their original delivery attempt", async () => {
  const { ConversationMode } = await import("../src/server/voice/conversation-guidance.ts");
  let name = "Avery";
  const mode = new ConversationMode(() => name);
  const prepare = (words: string) => mode.prepare("session", words, words);
  const stale = prepare("Start conversation mode").transition!;
  mode.clear("session");
  name = "Sam";
  const current = prepare("Start conversation mode").transition!;
  mode.delivered(structuredClone(stale));
  assert.equal(prepare("Updates?").text, "Updates?");
  mode.delivered(structuredClone(current));
  assert.match(prepare("Updates?").text, /"Sam"/);
  mode.delivered(structuredClone(prepare("End conversation").transition!));
  mode.delivered(structuredClone(current));
  assert.equal(prepare("Updates?").text, "Updates?");
});

function heldConversationSend(t: TestContext, name: string, command: string,
  options: { unbound?: boolean; refuseSession?: string; skipFirst?: boolean } = {}) {
  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let { refuseSession, skipFirst } = options;
  const { registry, manager, calls, id, key } = sdkFixture(name, async (text, sessionId) => {
    if (sessionId === refuseSession) {
      refuseSession = undefined;
      return null;
    }
    if (sessionId === id && text.startsWith(command)) {
      if (skipFirst) skipFirst = false;
      else await gate;
    }
    return "started";
  }, options);
  t.after(() => { release(); manager.stop(); });
  const delivered = new Set<string>();
  t.after(registry.onTurnDelivered(event => delivered.add(event.turnId)));
  idle(registry, id);
  return { registry, manager, calls, id, key, delivered, release };
}

for (const scenario of ["newer confirmed", "newer refused", "repeated Start"] as const) {
  const expected = scenario === "newer refused" ? "first session" : "newer session";
  test(`conversation mode: overlapping Starts (${scenario}) leave the ${expected} active`, async t => {
    const { setUiConfig } = await import("../src/server/ui-config.ts");
    const repeated = scenario === "repeated Start";
    const refused = scenario === "newer refused";
    const name = repeated ? "repeat" : refused ? "refusal" : "switch";
    const second = "sdk:overlap-second-" + name;
    const { registry, manager, calls, id, delivered, release } = heldConversationSend(
      t, "overlap-first-" + name, "Start conversation mode", { refuseSession: refused ? second : undefined, skipFirst: repeated });
    registry.registerSdkSession({ id: second, name: "second", agent: "claude", cwd: home, agentSessionId: "native-" + name });
    idle(registry, second);
    const submit = (target: string, words: string) =>
      manager.submitSpoken(target, words, "overlap-" + name + "-" + calls.length).pendingTurn!;
    const send = async (target: string, words: string) => {
      const turn = submit(target, words);
      await until(() => delivered.has(turn.id), "confirmed " + words);
      return calls.at(-1)!;
    };
    setUiConfig({ operatorName: "Avery" });
    if (repeated) {
      assert.match(await send(id, "Start conversation mode"), /"Avery"/);
      setUiConfig({ operatorName: "Jules" });
    }
    const index = calls.length;
    const first = submit(id, "Start conversation mode");
    await until(() => calls.length > index, "first Start at SDK boundary");
    assert.match(calls.at(-1)!, /"Avery"/);
    setUiConfig({ operatorName: "Sam" });
    if (refused) {
      const other = submit(second, "Start conversation mode");
      await until(() => calls.length === 2 && listPendingTurns(other.noteKey)[0]?.state === "queued", "refused newer Start");
      assert.ok(manager.recall(second, other.id, listPendingTurns(other.noteKey)[0]!.revision));
    } else {
      assert.match(await send(second, "Start conversation mode"), /"Sam"/);
      assert.match(await send(second, "Any updates?"), /"Sam"/);
    }
    assert.equal(delivered.has(first.id), false);
    release();
    await until(() => delivered.has(first.id), "older Start confirmed last");
    const active = await send(refused ? id : second, "What changed?");
    assert.match(active, refused ? /"Avery"/ : /"Sam"/);
    assert.doesNotMatch(active, refused ? /Sam|Jules/ : /Avery|Jules/);
    assert.doesNotMatch(await send(refused ? second : id, "Anything else?"), /Conversation mode is on|Avery|Sam|Jules/);
  });
}

test("conversation mode: a confirmed repeat in the active session cannot suppress a pending switch", async t => {
  const { setUiConfig } = await import("../src/server/ui-config.ts");
  const { registry, manager, calls, id: second, delivered, release } =
    heldConversationSend(t, "pending-switch", "Start conversation mode");
  const first = "sdk:active-during-switch";
  registry.registerSdkSession({ id: first, name: "first", agent: "claude", cwd: home, agentSessionId: "active-native" });
  idle(registry, first);
  const send = async (target: string, words: string) => {
    const index = calls.length;
    const turn = manager.submitSpoken(target, words, "during-switch-" + index).pendingTurn!;
    await until(() => delivered.has(turn.id), "confirmed " + words);
    return calls[index]!;
  };

  setUiConfig({ operatorName: "Avery" });
  assert.match(await send(first, "Start conversation mode"), /"Avery"/);
  setUiConfig({ operatorName: "Sam" });
  const pending = manager.submitSpoken(second, "Start conversation mode", "held-switch").pendingTurn!;
  await until(() => calls.length === 2, "second session Start at the SDK boundary");
  assert.match(calls[1]!, /"Sam"/);
  setUiConfig({ operatorName: "Jules" });
  assert.match(await send(first, "Start conversation mode"), /"Avery"/);
  assert.equal(delivered.has(pending.id), false);

  release();
  await until(() => delivered.has(pending.id), "switch confirmed after the repeat");
  const active = await send(second, "What changed?");
  assert.match(active, /"Sam"/);
  assert.doesNotMatch(active, /Avery|Jules/);
  assert.doesNotMatch(await send(first, "Anything else?"), /Conversation mode is on|Avery|Sam|Jules/);
});

for (const runtime of ["sdk", "terminal"] as const) {
  test(`conversation mode: ${runtime} speech queued behind a busy turn loses guidance when another session takes over`, async t => {
    const { setUiConfig } = await import("../src/server/ui-config.ts");
    for (const id of ["voice", "voice-spoken-replies"] as const) {
      applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
      t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
    }
    const registry = new Registry();
    const name = "voice-queued-" + runtime;
    const first = runtime + ":" + name;
    const second = "sdk:switch-" + name;
    if (runtime === "terminal") {
      registry.applyDiscovery([discovered(name)]);
      stopHook(registry, name);
    } else {
      registry.registerSdkSession({ id: first, agent: "claude", name, cwd: home, agentSessionId: name });
      idle(registry, first);
    }
    registry.registerSdkSession({ id: second, agent: "claude", name: "second", cwd: home, agentSessionId: "switch-" + name });
    idle(registry, second);
    const sent = new Map<string, string>();
    const manager = new PendingTurnManager(registry, {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async (id, turn, guard) => {
        assert.equal(guard?.(), null);
        sent.set(id, turn.text);
        return "started";
      },
    }, {
      idleSettleMs: 0,
      inject: async (session, text, _deps, guard) => {
        assert.equal(guard?.(), null);
        sent.set(session.id, text);
        return { ok: true, pasted: true, submitVerified: true };
      },
    });
    t.after(() => manager.stop());
    const delivered = new Set<string>();
    t.after(registry.onTurnDelivered(event => delivered.add(event.turnId)));
    manager.start();
    const send = async (target: string, words: string) => {
      const turn = manager.submitSpoken(target, words, name + "-" + delivered.size).pendingTurn!;
      await until(() => delivered.has(turn.id), "confirmed " + words);
      return sent.get(target)!;
    };
    setUiConfig({ operatorName: "Avery" });
    assert.match(await send(first, "Start conversation mode"), /"Avery"/);
    if (runtime === "terminal") userPromptHook(registry, name);
    else working(registry, first);

    const waiting = manager.submitSpoken(first, "Any updates?", name + "-waiting").pendingTurn!;
    setUiConfig({ operatorName: "Sam" });
    assert.match(await send(second, "Start conversation mode"), /"Sam"/);
    assert.equal(listPendingTurns(waiting.noteKey).find(row => row.id === waiting.id)?.state, "queued");
    assert.equal(delivered.has(waiting.id), false);
    if (runtime === "terminal") stopHook(registry, name);
    else idle(registry, first);
    await until(() => delivered.has(waiting.id), "first session delivery after returning to idle");
    assert.match(sent.get(first)!, /^Any updates\?[\s\S]*mission-control:spoken-reply/);
    assert.doesNotMatch(sent.get(first)!, /Conversation mode is on|Avery|Sam/);
    assert.match(await send(second, "What changed?"), /"Sam"/);
  });
}

test("conversation mode: turning Voice off invalidates an activation still awaiting SDK confirmation", async t => {
  const { setUiConfig } = await import("../src/server/ui-config.ts");
  const { voiceStateOff } = await import("../src/shared/voice.ts");
  const { registry, manager, calls, id, key, delivered, release } =
    heldConversationSend(t, "name-voice-off-pending", "Start conversation mode");
  const listening = { ...voiceStateOff(), mode: "listening" as const };
  registry.emitVoiceState(listening);
  setUiConfig({ operatorName: "Avery" });
  const activation = manager.submitSpoken(id, "Start conversation mode", "before-voice-off").pendingTurn!;
  await until(() => calls.length === 1, "activation at the SDK boundary");
  assert.match(calls[0]!, /"Avery"/);
  assert.equal(listPendingTurns(key)[0]?.state, "sending");

  registry.emitVoiceState(voiceStateOff());
  setUiConfig({ operatorName: "Sam" });
  registry.emitVoiceState(listening);
  assert.equal(delivered.has(activation.id), false);
  release();
  await until(() => delivered.has(activation.id), "late activation confirmation after Voice resumed");

  const ordinary = manager.submitSpoken(id, "Any updates?", "after-voice-off").pendingTurn!;
  await until(() => delivered.has(ordinary.id), "ordinary spoken turn after Voice resumed");
  assert.match(calls[1]!, /mission-control:spoken-reply/);
  assert.doesNotMatch(calls[1]!, /Conversation mode is on|Avery|Sam/);
  const restarted = manager.submitSpoken(id, "Start conversation mode", "restart-after-voice-off").pendingTurn!;
  await until(() => delivered.has(restarted.id), "fresh activation after Voice resumed");
  assert.match(calls[2]!, /"Sam"/);
  assert.doesNotMatch(calls[2]!, /Avery/);
});

test("conversation mode: activation survives the first native binding and keeps the name captured before confirmation", async t => {
  const { setUiConfig } = await import("../src/server/ui-config.ts");
  const { registry, manager, calls, id, key, delivered, release } =
    heldConversationSend(t, "name-first-binding", "Start conversation mode", { unbound: true });
  setUiConfig({ operatorName: "Avery" });
  const activation = manager.submitSpoken(id, "Start conversation mode", "before-first-bind").pendingTurn!;
  await until(() => calls.length === 1, "unbound activation at the SDK boundary");
  assert.equal(activation.noteKey, id);
  assert.equal(listPendingTurns(id)[0]?.state, "sending");
  assert.match(calls[0]!, /"Avery"/);

  setUiConfig({ operatorName: "Sam" });
  registry.applyDriverEvent(id, { kind: "bound", agentSessionId: key, transcriptPath: null, modelId: null, pid: null });
  assert.equal(registry.getSession(id)?.agentSessionId, key);
  assert.equal(delivered.has(activation.id), false);
  release();
  await until(() => delivered.has(activation.id), "activation confirmed after the first binding");
  idle(registry, id);
  const ordinary = manager.submitSpoken(id, "Any updates?", "after-first-bind").pendingTurn!;
  assert.equal(ordinary.noteKey, key);
  await until(() => delivered.has(ordinary.id), "ordinary message on the first native key");
  assert.match(calls[1]!, /mission-control:spoken-reply/);
  assert.match(calls[1]!, /"Avery"/);
  assert.doesNotMatch(calls[1]!, /Sam/);
});

test("conversation mode: a late end confirmation preserves the newer session's name guidance", async t => {
  const { setUiConfig } = await import("../src/server/ui-config.ts");
  const { registry, manager, calls, id, key, delivered, release } =
    heldConversationSend(t, "name-late-end", "End conversation");
  const second = "sdk:name-newer";
  registry.registerSdkSession({ id: second, name: "newer", agent: "claude", cwd: home, agentSessionId: "newer-native" });
  idle(registry, second);
  setUiConfig({ operatorName: "Avery" });
  const first = manager.submitSpoken(id, "Start conversation mode", "late-end-first").pendingTurn!;
  await until(() => delivered.has(first.id), "first session activation");
  assert.match(calls[0]!, /"Avery"/);
  const end = manager.submitSpoken(id, "End conversation", "late-end").pendingTurn!;
  await until(() => calls.length === 2, "end command at the SDK boundary");
  assert.equal(listPendingTurns(key)[0]?.state, "sending");
  assert.match(calls[1]!, /^End conversation/);

  setUiConfig({ operatorName: "Sam" });
  const activation = manager.submitSpoken(second, "Start conversation mode", "late-end-second").pendingTurn!;
  await until(() => delivered.has(activation.id), "second session activation while the first end is pending");
  assert.match(calls[2]!, /"Sam"/);
  assert.equal(delivered.has(end.id), false);
  release();
  await until(() => delivered.has(end.id), "late confirmation from the first session");
  setUiConfig({ operatorName: "Jules" });
  const ordinary = manager.submitSpoken(second, "Any updates?", "late-end-followup").pendingTurn!;
  await until(() => delivered.has(ordinary.id), "ordinary message in the newer session");
  assert.match(calls[3]!, /mission-control:spoken-reply/);
  assert.match(calls[3]!, /"Sam"/);
  assert.doesNotMatch(calls[3]!, /Avery|Jules/);
});

test("conversation mode: an activation confirmed after native rebinding cannot activate the replacement", async t => {
  const { setUiConfig } = await import("../src/server/ui-config.ts");
  const { registry, manager, calls, id, key, delivered, release } =
    heldConversationSend(t, "name-in-flight", "Start conversation mode");
  setUiConfig({ operatorName: "Avery" });
  const activation = manager.submitSpoken(id, "Start conversation mode", "before-rebind").pendingTurn!;
  await until(() => calls.length === 1, "activation at the SDK boundary");
  assert.match(calls[0]!, /"Avery"/);
  assert.equal(listPendingTurns(key)[0]?.state, "sending");
  assert.equal(delivered.has(activation.id), false);

  setUiConfig({ operatorName: "Sam" });
  registry.applyDriverEvent(id, { kind: "bound", agentSessionId: key + "-new", transcriptPath: null, modelId: null, pid: null });
  assert.equal(registry.getSession(id)?.agentSessionId, key + "-new");
  release();
  await until(() => delivered.has(activation.id), "confirmation of the original send after rebinding");
  idle(registry, id);
  const ordinary = manager.submitSpoken(id, "Any updates?", "after-rebind").pendingTurn!;
  await until(() => delivered.has(ordinary.id), "ordinary message in the replacement conversation");
  assert.match(calls[1]!, /mission-control:spoken-reply/);
  assert.doesNotMatch(calls[1]!, /Conversation mode is on|Avery|Sam/);
  const restarted = manager.submitSpoken(id, "Start conversation mode", "restart-rebound").pendingTurn!;
  await until(() => delivered.has(restarted.id), "explicit activation in the replacement conversation");
  assert.match(calls[2]!, /"Sam"/);
  assert.doesNotMatch(calls[2]!, /Avery/);
});

test("busy SDK sessions retain editable text until confirmed idle", async () => {
  const f = sdkFixture("busy", async () => "started");
  working(f.registry, f.id);
  const submitted = f.manager.submit(f.id, "follow up after the current turn");
  assert.equal(submitted.delivery, "pending");
  assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.text, "follow up after the current turn");
  assert.equal(f.registry.getGoal(f.id), null, "editable text has not been accepted");
  await tick();
  assert.deepEqual(f.calls, []);

  idle(f.registry, f.id);
  await tick();
  assert.deepEqual(f.calls, ["follow up after the current turn"]);
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns, []);
  assert.equal(f.registry.getGoal(f.id)?.prompt, "follow up after the current turn");
  f.manager.stop();
});

test("an embedded session's only idle transition still drains the queued row", async () => {
  // The settle window is the entire point of this case, and every other SDK test here sets
  // it to zero. A driver reports idle with `lastActivity` set to that same instant, so the
  // session is NEVER already settled when the transition arrives - and unlike a terminal
  // card, which the discovery poller sweeps every `DEFAULT_POLL_MS`, nothing asks an
  // embedded session again. The transition below is the only chance the outbox gets.
  const f = sdkFixture("settle", async () => "started", { idleSettleMs: 40, agent: "codex" });
  working(f.registry, f.id);
  assert.equal(f.manager.submit(f.id, "deliver me after the settle window").ok, true);
  await tick();
  assert.deepEqual(f.calls, []);

  idle(f.registry, f.id);
  await until(() => f.calls.length > 0, "the queued turn to be delivered");
  assert.deepEqual(f.calls, ["deliver me after the settle window"]);
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns, []);
  f.manager.stop();
});

test("a second queued row waits for the next idle transition rather than stalling", async () => {
  // The follow-on half: after the first row leaves, the session goes working and comes back
  // idle exactly once more. A drain that only ever armed on the submit path would deliver
  // row one and strand row two.
  const f = sdkFixture("settle-fifo", async () => "started", { idleSettleMs: 40 });
  working(f.registry, f.id);
  assert.equal(f.manager.submit(f.id, "first queued row").ok, true);
  assert.equal(f.manager.submit(f.id, "second queued row").ok, true);

  idle(f.registry, f.id);
  await until(() => f.calls.length > 0, "the first queued turn to be delivered");
  assert.deepEqual(f.calls, ["first queued row"]);

  working(f.registry, f.id);
  idle(f.registry, f.id);
  await until(() => f.calls.length > 1, "the second queued turn to be delivered");
  assert.deepEqual(f.calls, ["first queued row", "second queued row"]);
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns, []);
  f.manager.stop();
});

test("SDK-to-terminal handoff waits for one live owner and wakes after eviction", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const registry = new Registry();
  const key = "agent:handoff-target";
  const sourceId = "sdk:handoff-source";
  const targetId = "terminal:handoff-target";
  registry.registerSdkSession({
    id: sourceId,
    agent: "claude",
    name: "handoff-source",
    cwd: "/repo/handoff-owner",
    agentSessionId: key,
  });
  const sends: string[] = [];
  const manager = new PendingTurnManager(
    registry,
    {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async () => {
        throw new Error("the exited SDK owner must not receive the pending turn");
      },
    },
    {
      idleSettleMs: 0,
      inject: async (session, _text, _deps, beforeWrite) => {
        const blocker = beforeWrite?.();
        if (blocker) {
          return { ok: false, error: blocker, pasted: false, submitVerified: false };
        }
        sends.push(session.id);
        return { ok: true, pasted: true, submitVerified: true };
      },
    },
  );
  manager.start();
  working(registry, sourceId);
  manager.submit(sourceId, "deliver through the surviving owner");

  registry.applyDiscovery([{ ...discovered("handoff-target"), agentSessionId: key }]);
  stopHook(registry, "handoff-target");
  assert.equal(registry.sessionForNoteKey(key), undefined);
  assert.deepEqual(sends, []);

  registry.applyDriverEvent(sourceId, {
    kind: "exited",
    reason: "continued in terminal",
    resumable: false,
  });
  assert.equal(registry.sessionForNoteKey(key)?.id, targetId);
  assert.deepEqual(sends, []);

  t.mock.timers.tick(9_000);
  for (let i = 0; i < 20; i++) await Promise.resolve();

  assert.deepEqual(sends, [targetId]);
  assert.deepEqual(registry.getSession(targetId)?.pendingTurns, []);
  manager.stop();
  clearPendingTurns(key);
});

test("manager startup projects an interrupted delivery as uncertain without sending", () => {
  const registry = new Registry();
  const id = "sdk:startup-recovery";
  const key = "agent:startup-recovery";
  registry.registerSdkSession({
    id,
    agent: "claude",
    name: "recovered",
    cwd: "/repo/recovered",
    agentSessionId: key,
  });
  createPendingTurn({ id: "startup-row", noteKey: key, text: "maybe sent", now: 1 });
  claimNextPendingTurn(key, 2);
  let sends = 0;
  const manager = new PendingTurnManager(registry, {
    ...unexpectedActiveSdkDelivery,
    sendWhenIdle: async () => {
      sends += 1;
      return "started";
    },
  });
  assert.equal(listPendingTurns(key)[0]?.state, "sending", "construction performs no DB recovery");
  assert.equal(sends, 0);
  manager.start();
  const recovered = registry.getSession(id)?.pendingTurns[0];
  assert.equal(recovered?.state, "uncertain");
  assert.match(recovered?.lastError ?? "", /restarted during delivery/);
  assert.equal(sends, 0);
  manager.stop();
  clearPendingTurns(key);
});

test("the manager sends one FIFO row per observed completion", async () => {
  const f = sdkFixture("fifo", async () => "started");
  working(f.registry, f.id);
  f.manager.submit(f.id, "first");
  f.manager.submit(f.id, "second");
  idle(f.registry, f.id);
  await tick();
  assert.deepEqual(f.calls, ["first"]);
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns.map((turn) => turn.text), ["second"]);

  working(f.registry, f.id);
  idle(f.registry, f.id);
  await tick();
  assert.deepEqual(f.calls, ["first", "second"]);
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns, []);
  f.manager.stop();
});

test("a session stopped on a filed question still receives the operator's message (async-input)", async () => {
  const f = sdkFixture("asked", async () => "started");
  idle(f.registry, f.id);
  const reviews = new ReviewManager(f.registry);
  reviews.create(f.id, "input", "Which linter?", "Which linter?", null, { snoozable: true, waitMode: "message" });
  // Amber on the board, yet an operator message is not one of the rows a question holds.
  assert.equal(reportBucket(f.registry.getSession(f.id)!), "needs-you");
  f.manager.submit(f.id, "use eslint, and carry on");
  await tick();
  assert.deepEqual(f.calls, ["use eslint, and carry on"]);
  f.manager.stop();
});

test("a driver busy result returns the claimed row to the editable queue", async () => {
  const f = sdkFixture("driver-race", async () => null);
  idle(f.registry, f.id);
  f.manager.submit(f.id, "do not steer this into active work");
  await tick();
  const turn = f.registry.getSession(f.id)?.pendingTurns[0];
  assert.equal(turn?.state, "queued");
  assert.equal(turn?.revision, 2);
  assert.match(turn?.lastError ?? "", /became busy/);
  assert.deepEqual(f.calls, ["do not steer this into active work"]);
  assert.equal(f.registry.getGoal(f.id), null, "a refused turn never enters Goal capture");
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("an SDK error after the acceptance boundary remains uncertain", async () => {
  const f = sdkFixture("driver-error", async () => {
    throw new Error("transport closed after turn/start");
  });
  idle(f.registry, f.id);
  f.manager.submit(f.id, "do not replay me automatically");
  await tick();
  const turn = f.registry.getSession(f.id)?.pendingTurns[0];
  assert.equal(turn?.state, "uncertain");
  assert.match(turn?.lastError ?? "", /acceptance boundary.*transport closed after turn\/start/);
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("a typed SDK drain refusal with the same owner keeps the message queued for next startup", async (t) => {
  const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const name = "sdk-definite-drain-refusal";
  const f = sdkFixture(name, async () => {
    admitting = false;
    throw new LiveRunDraining();
  });
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  idle(f.registry, f.id);
  const text = "send exactly once after restart";
  const queued = f.manager.submit(f.id, text).pendingTurn!;
  await until(() => f.calls.length === 1 && listPendingTurns(f.key)[0]?.state === "queued", "the drain refusal to be released");
  assert.equal(listPendingTurns(f.key)[0]?.id, queued.id);
  assert.match(listPendingTurns(f.key)[0]?.lastError ?? "", /draining/);
  assert.equal(f.registry.getGoal(f.id), null);

  f.manager.stop();
  admitting = true;
  const restarted = sdkFixture(name, async () => "started");
  t.after(() => restarted.manager.stop());
  idle(restarted.registry, restarted.id);
  await until(() => listPendingTurns(f.key).length === 0, "the restored conversation to accept the queued turn");
  assert.deepEqual(restarted.calls, [text]);
});

test("a typed prompt refusal raised after the acceptance callback releases the row with its reason", async (t) => {
  const { PromptRefusedBeforeSubmit } = await import("../src/server/prompt-refusal.ts");
  const f = sdkFixture("sdk-prompt-refused-before-submit", async () => {
    throw new PromptRefusedBeforeSubmit("this agy does not accept images in a prompt, so the screenshot was not sent.");
  });
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  idle(f.registry, f.id);
  f.manager.submit(f.id, "words with a refused screenshot");
  await until(() => f.calls.length === 1 && listPendingTurns(f.key)[0]?.state === "queued", "the refusal to release the row");
  assert.match(listPendingTurns(f.key)[0]?.lastError ?? "", /does not accept images/);
});

test("a queued message with screenshots is refused, not pasted as text, once its conversation is a terminal", async () => {
  const f = terminalFixture("terminal-refuses-screenshots", async () => ({ ok: true, pasted: true, submitVerified: true }));
  idle(f.registry, f.id);
  f.manager.submit(f.id, "words with a screenshot", false, undefined, undefined, [{ uploadId: "shot.png", name: "shot.png" }]);
  await until(() => f.registry.getSession(f.id)?.pendingTurns[0]?.lastError != null, "the terminal refusal");
  assert.deepEqual(f.injected, []);
  const turn = f.registry.getSession(f.id)?.pendingTurns[0];
  assert.equal(turn?.state, "queued");
  assert.match(turn?.lastError ?? "", /terminal, which cannot take screenshots/);
  assert.equal(turn?.images?.length, 1);
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("a typed SDK drain refusal after a conversation-owner change remains uncertain", async (t) => {
  const { LiveRunDraining } = await import("../src/server/live-run.ts");
  const f = sdkFixture("sdk-drain-owner-race", async () => {
    f.registry.registerSdkSession({
      id: "sdk:other-drain-owner",
      name: "Other owner",
      agent: "claude",
      cwd: "/repo/other-drain-owner",
      agentSessionId: f.key,
    });
    throw new LiveRunDraining();
  });
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  idle(f.registry, f.id);
  f.manager.submit(f.id, "this row's owner changed");
  await until(() => listPendingTurns(f.key)[0]?.state === "uncertain", "the ownership race to be recorded");
  assert.match(listPendingTurns(f.key)[0]?.lastError ?? "", /ownership changed/);
});

test("an SDK failure before the acceptance boundary remains safely retryable", async () => {
  const registry = new Registry();
  const id = "sdk:pre-boundary-error";
  const key = "conversation:pre-boundary-error";
  registry.registerSdkSession({
    id,
    agent: "claude",
    name: "pre-boundary-error",
    cwd: "/repo/pre-boundary-error",
    agentSessionId: key,
  });
  const manager = new PendingTurnManager(
    registry,
    {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async () => {
        throw new Error("supervisor refused before acceptance");
      },
    },
    { idleSettleMs: 0 },
  );
  manager.start();
  idle(registry, id);
  manager.submit(id, "keep me editable");
  await tick();

  const turn = registry.getSession(id)?.pendingTurns[0];
  assert.equal(turn?.state, "queued");
  assert.equal(turn?.lastError, "supervisor refused before acceptance");
  manager.stop();
  clearPendingTurns(key);
});

test("a publication follows the first native binding but cannot cross a rebind at SDK acceptance", async t => {
  const accepted: string[] = [];
  const nextKey = "conversation:replacement-publication";
  const { registry, manager, id, key } = sdkFixture("publish-before-acceptance", async text => {
    accepted.push(text);
    return "started";
  }, {
    unbound: true,
    beforeBoundary: async () => {
      registry.applyDriverEvent(id, { kind: "bound", agentSessionId: nextKey, transcriptPath: null, modelId: null, pid: null });
    },
  });
  t.after(() => manager.stop());
  working(registry, id);
  const packet = manager.submitDaemonTurn(id, (noteKey, now) => createPendingTurn({
    id: WORKFLOW_PUBLISH_TURN_PREFIX + "before-acceptance", noteKey, text: "publish", now,
  })).pendingTurn!;
  registry.applyDriverEvent(id, { kind: "bound", agentSessionId: key, transcriptPath: null, modelId: null, pid: null });
  assert.equal(listPendingTurns(key)[0]?.id, packet.id);
  idle(registry, id);
  await until(() => registry.getSession(id)?.agentSessionId === nextKey, "rebind before SDK acceptance");
  assert.deepEqual(accepted, []);
  assert.deepEqual(listPendingTurns(nextKey), []);
  assert.equal(listPendingTurns(key)[0]?.state, "uncertain");
});

test("SDK ownership changes before acceptance preserve uncertainty", async (t) => {
  // The person's words never reached the driver, so their announcement is withdrawn too.
  const heard: Array<{ id: string; released: boolean }> = [];
  t.after(onPersonDelivery((delivery) => { heard.push({ id: delivery.id, released: delivery.released }); }));
  const registry = new Registry();
  const id = "sdk:owner-before-acceptance";
  const key = "agent:owner-before-acceptance";
  registry.registerSdkSession({
    id,
    agent: "claude",
    name: "owner-before-acceptance",
    cwd: "/repo/owner-before-acceptance",
    agentSessionId: key,
  });
  let deliveryReached!: () => void;
  const deliveryReady = new Promise<void>((resolve) => (deliveryReached = resolve));
  let continueAcceptance!: () => void;
  const acceptanceMayContinue = new Promise<void>((resolve) => (continueAcceptance = resolve));
  let accepted = 0;
  const manager = new PendingTurnManager(
    registry,
    {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async (_sessionId, _turn, beforeSend) => {
        deliveryReached();
        await acceptanceMayContinue;
        const blocker = beforeSend?.();
        if (blocker) throw new Error(blocker);
        accepted += 1;
        return "started";
      },
    },
    { idleSettleMs: 0 },
  );
  manager.start();
  idle(registry, id);
  manager.submit(id, "do not accept through an ambiguous owner");
  await deliveryReady;

  registry.registerSdkSession({
    id: "sdk:owner-before-acceptance-other",
    agent: "claude",
    name: "owner-before-acceptance-other",
    cwd: "/repo/owner-before-acceptance",
    agentSessionId: key,
  });
  continueAcceptance();
  await tick();

  const turn = listPendingTurns(key)[0];
  assert.equal(accepted, 0);
  assert.equal(turn?.state, "uncertain");
  assert.match(turn?.lastError ?? "", /ownership changed/);
  assert.deepEqual(heard.map((h) => h.released), [false, true], "a send refused before acceptance still contests a delivery of its words");
  assert.equal(heard[1]!.id, heard[0]!.id);
  manager.stop();
  clearPendingTurns(key);
});

test("SDK ownership changes during acknowledgement preserve uncertainty", async (t) => {
  // Past the acceptance boundary the words may have reached the agent: the announcement stands.
  const heard: Array<{ released: boolean }> = [];
  t.after(onPersonDelivery((delivery) => { heard.push({ released: delivery.released }); }));
  const registry = new Registry();
  const id = "sdk:owner-during-ack";
  const key = "agent:owner-during-ack";
  registry.registerSdkSession({
    id,
    agent: "claude",
    name: "owner-during-ack",
    cwd: "/repo/owner-during-ack",
    agentSessionId: key,
  });
  let acceptanceReached!: () => void;
  const acceptanceBoundary = new Promise<void>((resolve) => (acceptanceReached = resolve));
  let acknowledge!: () => void;
  const acknowledgement = new Promise<void>((resolve) => (acknowledge = resolve));
  const manager = new PendingTurnManager(
    registry,
    {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async (_sessionId, _turn, beforeSend) => {
        const blocker = beforeSend?.();
        if (blocker) throw new Error(blocker);
        acceptanceReached();
        await acknowledgement;
        return "started";
      },
    },
    { idleSettleMs: 0 },
  );
  manager.start();
  idle(registry, id);
  manager.submit(id, "retain this accepted handoff when ownership overlaps");
  await acceptanceBoundary;

  registry.registerSdkSession({
    id: "sdk:owner-during-ack-other",
    agent: "claude",
    name: "owner-during-ack-other",
    cwd: "/repo/owner-during-ack",
    agentSessionId: key,
  });
  acknowledge();
  await tick();

  const turn = listPendingTurns(key)[0];
  assert.equal(turn?.state, "uncertain");
  assert.match(turn?.lastError ?? "", /ownership changed/);
  assert.equal(registry.getGoal(id), null, "an uncertain owner cannot receive the prompt");
  assert.deepEqual(heard.map((h) => h.released), [false], "a send that may have landed was taken back");
  manager.stop();
  clearPendingTurns(key);
});

test("an open driver dialog blocks delivery until the dialog resolves", async () => {
  const f = sdkFixture("dialog", async () => "started");
  idle(f.registry, f.id);
  f.registry.applyDriverEvent(f.id, {
    kind: "request",
    request: {
      id: "ask-1",
      kind: "permission",
      prompt: "Allow this?",
      options: [{ number: 1, label: "Yes" }],
    },
  });
  f.manager.submit(f.id, "wait for the answer");
  await tick();
  assert.deepEqual(f.calls, []);
  f.registry.applyDriverEvent(f.id, { kind: "request_resolved", requestId: "ask-1" });
  await tick();
  assert.deepEqual(f.calls, ["wait for the answer"]);
  f.manager.stop();
});

/**
 * The gate reads `activePaneDialog`, and the dashboard's held indicator reads it too. This
 * pins the property that makes those one rule rather than two expressions that happen to
 * agree today.
 *
 * `canDrain` is private, so this asserts the invariant the swap rests on directly: for every
 * state in the union, a session carrying a dialog is refused - either because the shared
 * helper still reports it, or because the state is not `idle` and the conjunct above it has
 * already refused. Written over `SessionState` exhaustively rather than over the two states
 * that differ today, so widening `activePaneDialog`'s cleared set to a state that CAN be
 * idle fails here instead of quietly loosening delivery.
 */
test("no session state lets a dialog-covered row past the drain gate", () => {
  const STATES: readonly SessionState[] = [
    "starting",
    "idle",
    "working",
    "awaiting_input",
    "awaiting_review",
    "stopping",
    "exited",
  ];
  const menu = {
    prompt: "Allow this?",
    options: [{ number: 1, label: "Yes" }],
    highlighted: 1,
  } as PaneDialog;

  for (const state of STATES) {
    const session = mkSession({ id: `s-${state}`, state, paneDialog: menu });
    const covered = activePaneDialog(session) !== null;
    const drainable = state === "idle";
    assert.equal(
      covered || !drainable,
      true,
      `state "${state}" is drainable AND reports no active dialog: the outbox would deliver into an open menu`,
    );
    // And the converse of the no-op claim: wherever the gate's own idle conjunct lets this
    // clause decide, the helper and the raw field must return the same answer.
    if (drainable) {
      assert.equal(
        activePaneDialog(session) === null,
        session.paneDialog === null,
        `state "${state}" makes the helper and the raw field disagree where the gate can act`,
      );
    }
  }
});

test("a dialog raised on a stopping session still refuses the queued row", async () => {
  // The window the two expressions used to differ over. Delivery must refuse it either way,
  // and this asserts the behaviour rather than the expression that produces it.
  const f = sdkFixture("stopping-dialog", async () => "started");
  idle(f.registry, f.id);
  f.registry.applyDriverEvent(f.id, {
    kind: "request",
    request: {
      id: "ask-stopping",
      kind: "permission",
      prompt: "Allow this?",
      options: [{ number: 1, label: "Yes" }],
    },
  });
  f.manager.submit(f.id, "never delivered while it is going away");
  await tick();
  assert.deepEqual(f.calls, []);
  f.registry.markSessionStopping(f.id);
  await tick();
  assert.deepEqual(f.calls, [], "a stopping session drained a row it should have held");
  f.manager.stop();
});

test("the operator's queued words are announced as a person's delivery on both runtimes", async (t) => {
  // A declared wait reads a person's turn as the wake even when its words repeat an automated
  // delivery still pending, and it can only do that if the outbox says the words are a person's.
  const heard: Array<{ sessionId: string; key: string }> = [];
  t.after(onPersonDelivery((delivery) => { heard.push({ sessionId: delivery.sessionId, key: delivery.key }); }));

  const sdk = sdkFixture("person-sdk", async () => "started");
  working(sdk.registry, sdk.id);
  sdk.manager.submit(sdk.id, "Please wrap up and open the pull request.");
  idle(sdk.registry, sdk.id);
  await tick();
  assert.deepEqual(sdk.calls, ["Please wrap up and open the pull request."]);
  sdk.manager.stop();

  const terminal = terminalFixture("person-terminal", async () => ({ ok: true, pasted: true, submitVerified: true }));
  terminal.manager.submit(terminal.id, "Please wrap up and open the pull request.");
  await tick();
  assert.deepEqual(terminal.injected, ["Please wrap up and open the pull request."]);
  terminal.manager.stop();

  const key = injectionFingerprint("Please wrap up and open the pull request.");
  assert.deepEqual(heard, [{ sessionId: sdk.id, key }, { sessionId: terminal.id, key }]);
});

test("an operator's queued words the driver refuses are taken back as a person's delivery", async (t) => {
  // A refusal is positive evidence nothing landed, so the announcement is withdrawn beside the
  // other-send record, and a waiting session's matching automated delivery stops being contested.
  const heard: Array<{ id: string; released: boolean }> = [];
  t.after(onPersonDelivery((delivery) => { heard.push({ id: delivery.id, released: delivery.released }); }));
  const sdk = sdkFixture("person-refused", async () => null);
  working(sdk.registry, sdk.id);
  sdk.manager.submit(sdk.id, "Please wrap up and open the pull request.");
  idle(sdk.registry, sdk.id);
  await tick();
  assert.deepEqual(sdk.calls, ["Please wrap up and open the pull request."]);
  sdk.manager.stop();
  assert.deepEqual(heard.map((h) => h.released), [false, true]);
  assert.equal(heard[1]!.id, heard[0]!.id);
});

test("terminal rows remain sending until a hook proves prompt pickup", async () => {
  const f = terminalFixture("pickup", async () => ({
    ok: true,
    pasted: true,
    submitVerified: false,
  }));
  f.manager.submit(f.id, "terminal follow up");
  await tick();
  assert.deepEqual(f.injected, ["terminal follow up"]);
  assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.state, "sending");
  assert.equal(f.manager.hasInFlightTerminalWork(), true);
  userPromptHook(f.registry, "pickup");
  await tick();
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns, []);
  assert.equal(f.manager.hasInFlightTerminalWork(), true);
  stopHook(f.registry, "pickup");
  assert.equal(f.manager.hasInFlightTerminalWork(), false);
  f.manager.stop();
});

test("a verified terminal submit completes without waiting for a second lifecycle signal", async () => {
  const f = terminalFixture("verified-pickup", async () => ({
    ok: true,
    pasted: true,
    submitVerified: true,
  }));
  f.manager.submit(f.id, "verified terminal follow up");
  await tick();
  assert.deepEqual(f.injected, ["verified terminal follow up"]);
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns, []);
  f.manager.stop();
});

test("a verified terminal submit waits for fresh activity and idle before draining the next row", async () => {
  const f = terminalFixture("verified-fifo-boundary", async () => ({
    ok: true,
    pasted: true,
    submitVerified: true,
  }));
  f.manager.submit(f.id, "first terminal turn");
  f.manager.submit(f.id, "second terminal turn");
  await tick();

  assert.deepEqual(f.injected, ["first terminal turn"]);
  assert.deepEqual(
    f.registry.getSession(f.id)?.pendingTurns.map((turn) => turn.text),
    ["second terminal turn"],
  );

  // Repeating the stale idle observation from before the paste is not completion evidence.
  stopHook(f.registry, "verified-fifo-boundary");
  await tick();
  assert.deepEqual(f.injected, ["first terminal turn"]);

  userPromptHook(f.registry, "verified-fifo-boundary");
  await tick();
  assert.deepEqual(f.injected, ["first terminal turn"]);

  stopHook(f.registry, "verified-fifo-boundary");
  await tick();
  assert.deepEqual(f.injected, ["first terminal turn", "second terminal turn"]);
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns, []);
  f.manager.stop();
});

test("a verified submission permits escalation only after its owner's pickup is observed", async t => {
  const name = "pickup-before-escalation";
  const f = terminalFixture(name, async () => ({ ok: true, pasted: true, submitVerified: true }));
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  f.manager.submit(f.id, "first terminal turn");
  await until(() => f.injected.length === 1 && listPendingTurns(f.key).length === 0, "the first paste to settle");
  const next = f.manager.submit(f.id, "interrupt the active terminal turn").pendingTurn!;
  assert.equal(f.manager.expedite(f.id, next.id, next.revision, "interrupt"), false);
  userPromptHook(f.registry, name);
  assert.ok(f.manager.expedite(f.id, next.id, next.revision, "interrupt"));
});

test("terminal work keeps timed shutdown draining through a provisional discovery exit", async (t) => {
  const name = "provisional-drain";
  const f = terminalFixture(name, async () => ({ ok: true, pasted: true, submitVerified: true }));
  t.after(() => f.manager.stop());
  f.manager.submit(f.id, "terminal turn submitted before expiry");
  await until(() => f.injected.length === 1 && listPendingTurns(f.key).length === 0, "the verified submission to settle");
  assert.equal(f.manager.hasInFlightTerminalWork(), true);

  f.registry.applyDiscovery([]);
  assert.equal(f.registry.getSession(f.id)?.state, "exited");
  assert.equal(f.manager.hasInFlightTerminalWork(), true, "the verified submission still awaits pickup");
  f.registry.applyDiscovery([discovered(name)]);
  userPromptHook(f.registry, name);

  f.registry.applyDiscovery([]);
  assert.equal(f.registry.getSession(f.id)?.state, "exited");
  assert.equal(f.registry.getSession(f.id)?.workCycle?.active, true);
  assert.equal(f.registry.hasInFlightTerminalWork(), true);
  assert.equal(f.manager.hasInFlightTerminalWork(), true);

  f.registry.applyDiscovery([discovered(name)]);
  stopHook(f.registry, name);
  assert.equal(f.registry.hasInFlightTerminalWork(), false);
  assert.equal(f.manager.hasInFlightTerminalWork(), false);
});

for (const runtime of ["sdk", "terminal"] as const) test(runtime + " refusal retries only the atomic spoken settlement after SQLite recovers", async t => {
  const db = await import("../src/server/db.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false }));
  const name = "refusal-settlement-" + runtime;
  let attempts = 0;
  const refuse = () => {
    attempts++;
    db.openDb().exec(`CREATE TRIGGER refuse_queue_write BEFORE UPDATE OF state ON pending_turns
      WHEN OLD.spoken_words IS NOT NULL AND NEW.state = 'queued' BEGIN SELECT RAISE(ABORT, 'queue write failed'); END`);
  };
  const f = runtime === "sdk" ? sdkFixture(name, async () => { refuse(); return null; }) :
    terminalFixture(name, async () => { refuse(); return { ok: false, pasted: false, submitVerified: false, error: "positive refusal" }; });
  t.after(() => { f.manager.stop(); db.openDb().exec("DROP TRIGGER IF EXISTS refuse_queue_write"); });
  if (runtime === "sdk") idle(f.registry, f.id);
  assert.ok(f.manager.submitSpoken(f.id, "inspect this refusal", name).ok);
  await until(() => attempts === 1, "transport refusal");
  assert.equal(listPendingTurns(f.key)[0]?.state, "sending");
  const receipts = db.loadSpokenTurns(f.key);
  assert.equal(receipts.length, 1, "the failed transition also rolled back reservation withdrawal");
  db.openDb().exec("DROP TRIGGER refuse_queue_write");
  await until(() => listPendingTurns(f.key)[0]?.state === "queued", "bookkeeping retry", 5000);
  assert.equal(db.loadSpokenTurns(f.key).length, 0);
  await tick(30); // Let a drain erroneously scheduled by the queue update run.
  assert.equal(attempts, 1, "the storage retry did not call the transport");
  db.recoverSendingPendingTurns(Date.now());
  assert.equal(listPendingTurns(f.key)[0]?.state, "queued");
});

test("a spoken refusal before the handoff retries only the requeue after SQLite recovers", async t => {
  const db = await import("../src/server/db.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
  let boundaries = 0;
  const f = terminalFixture("spoken-before-handoff", async () => ({ ok: true, pasted: true, submitVerified: true }), 15, async () => {
    if (++boundaries !== 1) return;
    db.openDb().exec(`CREATE TEMP TRIGGER block_unreserved_requeue BEFORE UPDATE OF state ON pending_turns
      WHEN OLD.spoken_words IS NOT NULL AND NEW.state = 'queued' BEGIN SELECT RAISE(ABORT, 'busy'); END`);
    applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false });
  });
  t.after(() => {
    f.manager.stop();
    db.openDb().exec("DROP TRIGGER IF EXISTS block_unreserved_requeue");
    applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false });
  });
  const spoken = f.manager.submitSpoken(f.id, "do not send", "before-guard").pendingTurn!;
  await until(() => boundaries === 1, "transport guard refusal");
  assert.equal(listPendingTurns(f.key)[0]?.state, "sending");
  assert.deepEqual(db.loadSpokenTurns(f.key), []);
  db.openDb().exec("DROP TRIGGER block_unreserved_requeue");
  await until(() => listPendingTurns(f.key)[0]?.state === "queued", "claim requeued without restart", 5000);
  assert.equal(boundaries, 1);
  assert.deepEqual(f.injected, []);
  const released = listPendingTurns(f.key)[0]!;
  assert.equal(released.id, spoken.id);
  assert.ok(f.manager.recall(f.id, released.id, released.revision));
  f.manager.submit(f.id, "next typed message");
  await until(() => f.injected.length > 0, "typed message following the recalled speech");
  assert.deepEqual(f.injected, ["next typed message"]);
});

test("a spoken paste retries a changed transcript boundary and sends once against the fresh file", async t => {
  const name = "spoken-boundary-retry";
  const path = join(home, name + ".jsonl");
  writeFileSync(path, "{}\n");
  t.mock.method(claudeTranscript, "locate", () => path);
  applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false }));
  let attempts = 0;
  const f = terminalFixture(name, async () => ({ ok: true, pasted: true, submitVerified: true }), 15, async () => {
    if (++attempts === 1) appendFileSync(path, "{}\n");
  });
  t.after(() => f.manager.stop());
  const receipt = f.manager.submitSpoken(f.id, "check the build", name);
  assert.equal(receipt.ok, true);
  await until(() => listPendingTurns(f.key)[0]?.lastError?.includes("transcript changed") === true, "safe retry");
  assert.deepEqual(f.injected, []);
  await until(() => listPendingTurns(f.key).length === 0, "confirmed spoken paste", 10_000);
  assert.equal(attempts, 2);
  assert.equal(f.injected.length, 1);
  const { loadSpokenTurns } = await import("../src/server/db.ts");
  const [row] = loadSpokenTurns(f.key);
  assert.equal(row?.transcriptBoundary, claudeTranscript.messages!.boundary!(path)?.proof);
});

test("failed spoken preparation retries SQLite settlement without sending and releases the following turn", async t => {
  const { openDb } = await import("../src/server/db.ts");
  const path = join(home, "spoken-preparation-settlement.jsonl");
  writeFileSync(path, "{}\n");
  t.mock.method(claudeTranscript, "locate", () => path);
  applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false }));
  const d = openDb();
  let attempts = 0;
  const read = claudeTranscript.messages as Required<Pick<TranscriptMessages, "prepareHandoffBoundaries">>;
  t.mock.method(read, "prepareHandoffBoundaries", async () => {
    attempts++;
    if (attempts === 1) d.exec(`CREATE TEMP TRIGGER block_prepare_settlement BEFORE UPDATE OF state ON pending_turns
      WHEN NEW.state = 'queued' BEGIN SELECT RAISE(ABORT, 'cannot requeue yet'); END`);
    if (attempts === 3) d.exec(`CREATE TEMP TRIGGER block_prepare_settlement BEFORE DELETE ON pending_turns
      WHEN OLD.spoken_words IS NOT NULL BEGIN SELECT RAISE(ABORT, 'cannot remove yet'); END`);
    throw new Error("proof worker unavailable");
  });
  const f = terminalFixture("spoken-preparation-settlement", async () => ({ ok: true, pasted: true, submitVerified: true }));
  t.after(() => { f.manager.stop(); d.exec("DROP TRIGGER IF EXISTS block_prepare_settlement"); });
  const spoken = f.manager.submitSpoken(f.id, "first spoken instruction", f.key).pendingTurn!;
  f.manager.submit(f.id, "next typed turn");
  for (const attempt of [1, 3]) {
    await until(() => attempts === attempt, "blocked preparation settlement " + attempt, 10_000);
    assert.equal(listPendingTurns(f.key)[0]?.state, "sending");
    assert.equal(d.prepare("SELECT spoken_proof_failures AS count FROM pending_turns WHERE id = ?").get(spoken.id)?.count, attempt - 1);
    assert.equal(f.registry.voiceHold(f.id), true);
    assert.deepEqual(f.injected, []);
    d.exec("DROP TRIGGER block_prepare_settlement");
  }
  await until(() => f.injected.length > 0, "following typed delivery", 5_000);
  assert.equal(attempts, 3, "bookkeeping retries did not consume proof attempts");
  assert.deepEqual(f.injected, ["next typed turn"]);
  assert.equal(f.registry.voiceHold(f.id), false);
  assert.equal(listPendingTurns(f.key).some(row => row.id === spoken.id), false);
});

test("a quiet spoken delivery bounds worker failures and changed transcript revisions across restart, then releases Foreman", async t => {
  const { VoiceRouter } = await import("../src/server/voice/router.ts");
  const { closeDb, loadSpokenTurns } = await import("../src/server/db.ts");
  const path = join(home, "spoken-worker-recovery.jsonl");
  writeFileSync(path, "{}\n");
  t.mock.method(claudeTranscript, "locate", () => path);
  applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false }));
  const read = claudeTranscript.messages as Required<Pick<TranscriptMessages, "prepareHandoffBoundaries">>;
  const prepare = read.prepareHandoffBoundaries.bind(read);
  let workerFailures = 0;
  let attempts = 0;
  t.mock.method(read, "prepareHandoffBoundaries", async (...args: Parameters<typeof prepare>) => {
    attempts++;
    if (attempts <= workerFailures) throw new Error("Transcript worker exited before returning proof");
    return prepare(...args);
  });
  for (const [errors, changes] of [[1, 0], [3, 0], [0, 3], [1, 2]] as const) {
    workerFailures = errors;
    attempts = 0;
    const fixture = () => terminalFixture(`spoken-proof-${errors}-${changes}`, async () => ({ ok: true, pasted: true, submitVerified: true }),
      15, async () => { if (attempts <= errors + changes) appendFileSync(path, "{}\n"); });
    let f = fixture();
    t.after(() => f.manager.stop());
    const target = { key: "task:steve", name: "Steve", kind: "session", sessionId: f.id, taskId: null,
      role: "", colorId: null, agent: "claude", state: "running" } as const;
    const cards: import("../src/shared/voice-routing.ts").VoiceCard[] = [];
    const router = new VoiceRouter(() => ({ mode: "listening", backend: "fluidaudio", roster: [target] }),
      () => ({ enabled: false, seconds: 1 }), { deliver: async (_target, words, id, _command, _active, queued) => {
        const turn = f.manager.submitSpoken(f.id, words, id, queued).pendingTurn!;
        return { outcome: "queued", turnId: turn.id };
      } }, card => cards.push(card));
    f.registry.voiceRouter = router;
    await router.accept({ id: f.key, text: "Steve, inspect the build", capturedAt: Date.now(), backend: "fluidaudio", words: [] });
    assert.equal(f.registry.voiceHold(f.id), true);
    if (changes === 2) {
      await until(() => listPendingTurns(f.key)[0]?.lastError?.includes("Retrying the spoken message") === true, "first proof retry");
      f.manager.stop();
      closeDb();
      f = fixture();
      f.registry.voiceRouter = router;
    }
    await until(() => listPendingTurns(f.key).length === 0, "worker-result settlement", 10_000);
    const failed = errors + changes === 3;
    assert.equal(attempts, failed ? 3 : 2);
    assert.equal(f.injected.length, failed ? 0 : 1);
    assert.equal(loadSpokenTurns(f.key).length, failed ? 0 : 1);
    assert.equal(cards.at(-1)?.state, failed ? "failed" : "sent");
    assert.equal(router.heard.list()[0]?.outcome, cards.at(-1)?.state);
    if (failed) {
      assert.match(cards.at(-1)?.detail ?? "", /Nothing was sent.*try again/);
      assert.equal(router.heard.list()[0]?.detail, cards.at(-1)?.detail);
      assert.equal(f.registry.voiceHold(f.id), false);
      await router.accept({ id: f.key + "-retry", text: "Steve, inspect the build", capturedAt: Date.now(), backend: "fluidaudio", words: [] });
      await until(() => cards.at(-1)?.state === "sent", "operator retry", 10_000);
      assert.equal(f.injected.length, 1);
    }
    f.manager.stop();
  }
});

test("a terminal refusal before paste returns to queued", async () => {
  const f = terminalFixture("refusal", async () => ({
    ok: false,
    error: "pane was in copy mode",
    pasted: false,
    submitVerified: false,
  }));
  f.manager.submit(f.id, "safe to retry");
  await tick();
  const turn = f.registry.getSession(f.id)?.pendingTurns[0];
  assert.equal(turn?.state, "queued");
  assert.equal(turn?.lastError, "pane was in copy mode");
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("an unconfirmed terminal success becomes uncertain instead of duplicating", async () => {
  const f = terminalFixture(
    "timeout",
    async () => ({ ok: true, pasted: true, submitVerified: false }),
    10,
  );
  f.manager.submit(f.id, "possibly delivered");
  // The 10ms pickup timeout has to FIRE and its transition has to land. Polled rather than
  // slept through, so the case is bounded by the transition rather than by a guess at how
  // busy the machine is.
  await settles(() => f.registry.getSession(f.id)?.pendingTurns[0]?.state === "uncertain");
  const turn = f.registry.getSession(f.id)?.pendingTurns[0];
  assert.equal(turn?.state, "uncertain");
  assert.match(turn?.lastError ?? "", /could not confirm/);
  assert.equal(f.manager.hasInFlightTerminalWork(), false);
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("terminal delivery refuses when work starts before the write boundary", async () => {
  let reachedBoundary!: () => void;
  const boundaryReached = new Promise<void>((resolve) => (reachedBoundary = resolve));
  let continueDelivery!: () => void;
  const deliveryMayContinue = new Promise<void>((resolve) => (continueDelivery = resolve));
  const f = terminalFixture(
    "write-boundary-race",
    async () => ({ ok: true, pasted: true, submitVerified: false }),
    100,
    async () => {
      reachedBoundary();
      await deliveryMayContinue;
    },
  );

  f.manager.submit(f.id, "do not steer active work");
  await boundaryReached;
  userPromptHook(f.registry, "write-boundary-race");
  continueDelivery();
  await tick();

  assert.deepEqual(f.injected, []);
  const turn = f.registry.getSession(f.id)?.pendingTurns[0];
  assert.equal(turn?.state, "queued");
  assert.match(turn?.lastError ?? "", /became busy or opened a dialog/);
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("terminal pickup timeout starts only after injection settles", async () => {
  let finishInjection!: () => void;
  const injectionMayFinish = new Promise<void>((resolve) => (finishInjection = resolve));
  let injectionStarted!: () => void;
  const started = new Promise<void>((resolve) => (injectionStarted = resolve));
  const f = terminalFixture(
    "slow-injection",
    async () => {
      injectionStarted();
      await injectionMayFinish;
      return { ok: true, pasted: true, submitVerified: false };
    },
    10,
  );

  f.manager.submit(f.id, "wait for injection to settle");
  await started;
  await tick(30);
  assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.state, "sending");

  finishInjection();
  await tick(30);
  const turn = f.registry.getSession(f.id)?.pendingTurns[0];
  assert.equal(turn?.state, "uncertain");
  assert.match(turn?.lastError ?? "", /could not confirm/);
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("in-flight pickup evidence stays provisional until injection succeeds", async () => {
  for (const scenario of [
    { name: "paste-failure", pasted: false, state: "queued" },
    { name: "submit-refusal", pasted: true, state: "uncertain" },
  ] as const) {
    let f!: ReturnType<typeof terminalFixture>;
    let finishInjection!: () => void;
    const injectionMayFinish = new Promise<void>((resolve) => (finishInjection = resolve));
    let pickupObserved!: () => void;
    const observed = new Promise<void>((resolve) => (pickupObserved = resolve));
    f = terminalFixture(
      `provisional-${scenario.name}`,
      async (_text, beforeWrite) => {
        userPromptHook(f.registry, `provisional-${scenario.name}`);
        pickupObserved();
        await injectionMayFinish;
        const blocker = scenario.pasted ? beforeWrite() : "terminal paste failed";
        return {
          ok: false,
          error: blocker ?? "terminal submit failed",
          pasted: scenario.pasted,
          submitVerified: false,
        };
      },
      100,
    );

    f.manager.submit(f.id, `preserve ${scenario.name}`);
    await observed;
    assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.state, "sending");

    finishInjection();
    await tick();

    const turns = f.registry.getSession(f.id)?.pendingTurns ?? [];
    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.state, scenario.state);
    f.manager.stop();
    clearPendingTurns(f.key);
  }
});

test("cross-owner activity during injection preserves uncertainty", async () => {
  let finishInjection!: () => void;
  const injectionMayFinish = new Promise<void>((resolve) => (finishInjection = resolve));
  let injectionStarted!: () => void;
  const started = new Promise<void>((resolve) => (injectionStarted = resolve));
  const f = terminalFixture(
    "cross-owner-source",
    async () => {
      injectionStarted();
      await injectionMayFinish;
      return { ok: true, pasted: true, submitVerified: false };
    },
    100,
  );

  f.manager.submit(f.id, "keep this turn when another owner becomes active");
  await started;

  const other = "cross-owner-other";
  f.registry.applyDiscovery([
    { ...discovered("cross-owner-source"), agentSessionId: f.key },
    { ...discovered(other), agentSessionId: f.key },
  ]);
  f.registry.applyHook({
    agent: "claude",
    event: "UserPromptSubmit",
    sessionId: f.key,
    cwd: `/repo/${other}`,
    transcriptPath: null,
    env: { tmuxPane: `%${other}` },
  });
  assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.state, "sending");

  finishInjection();
  await tick();

  const turn = f.registry.getSession(f.id)?.pendingTurns[0];
  assert.equal(turn?.state, "uncertain");
  assert.match(turn?.lastError ?? "", /ownership changed/);
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("Codex terminal delivery follows passive rollout completion and pickup markers", async () => {
  const registry = new Registry();
  const name = "codex-passive";
  const key = `agent:${name}`;
  const terminal = {
    ...discovered(name),
    agent: "codex" as const,
    agentSessionId: key,
    transcriptPath: `/tmp/${name}.jsonl`,
  };
  registry.applyDiscovery([terminal]);
  registry.applyPassiveActivity(registry.getSession(terminal.syntheticId)!, {
    state: "working",
    lastActivity: Date.now() - 100,
  });
  registry.applyDiscovery([terminal]);

  const injected: string[] = [];
  const manager = new PendingTurnManager(
    registry,
    { ...unexpectedActiveSdkDelivery, sendWhenIdle: async () => "started" },
    {
      idleSettleMs: 0,
      pickupTimeoutMs: 100,
      inject: async (_session, text, _deps, beforeWrite) => {
        const blocker = beforeWrite?.();
        if (blocker) {
          return { ok: false, error: blocker, pasted: false, submitVerified: false };
        }
        injected.push(text);
        return { ok: true, pasted: true, submitVerified: false };
      },
    },
  );
  manager.start();
  manager.submit(terminal.syntheticId, "wait for task_complete");
  await tick();
  assert.deepEqual(injected, [], "a task_started rollout remains busy");

  registry.applyPassiveActivity(registry.getSession(terminal.syntheticId)!, {
    state: "idle",
    lastActivity: Date.now(),
  });
  registry.applyDiscovery([terminal]);
  await tick();
  assert.deepEqual(injected, ["wait for task_complete"]);
  assert.equal(registry.getSession(terminal.syntheticId)?.pendingTurns[0]?.state, "sending");

  registry.applyPassiveActivity(registry.getSession(terminal.syntheticId)!, {
    state: "working",
    lastActivity: Date.now() + 1,
  });
  registry.applyDiscovery([terminal]);
  await tick();
  assert.deepEqual(registry.getSession(terminal.syntheticId)?.pendingTurns, []);
  manager.stop();
});

test("an exception after an unknown terminal write fails closed", async () => {
  const f = terminalFixture("exception", async () => {
    throw new Error("terminal transport disconnected");
  });
  f.manager.submit(f.id, "do not duplicate me");
  await tick();
  const turn = f.registry.getSession(f.id)?.pendingTurns[0];
  assert.equal(turn?.state, "uncertain");
  assert.equal(turn?.lastError, "terminal transport disconnected");
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("recall removes only the newest queued row and returns its exact text", () => {
  const f = sdkFixture("recall", async () => "started");
  working(f.registry, f.id);
  const first = f.manager.submit(f.id, "first draft").pendingTurn!;
  const second = f.manager.submit(f.id, "second draft\nwith formatting").pendingTurn!;
  assert.equal(f.manager.recall(f.id, first.id, first.revision), null);
  assert.equal(
    f.manager.recall(f.id, second.id, second.revision)?.text,
    "second draft\nwith formatting",
  );
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns.map((turn) => turn.id), [first.id]);
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("recall and resend recalculate an edited command and retain only the separate checkbox choice", async t => {
  const { openDb } = await import("../src/server/db.ts");
  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  const f = sdkFixture("edit-aloud", async () => "started");
  t.after(() => f.manager.stop());
  for (const choice of [undefined, true, false]) {
    working(f.registry, f.id);
    const queued = f.manager.submit(f.id, "Answer aloud: fix CI.", true, choice).pendingTurn!;
    const recalled = f.manager.recall(f.id, queued.id, queued.revision)!;
    assert.equal(recalled.answerChoice, choice);
    const edited = f.manager.submit(f.id, "Fix CI.", true, recalled.answerChoice).pendingTurn!;
    idle(f.registry, f.id);
    const delivery = () => openDb().prepare("SELECT answer_policy FROM operator_request_deliveries WHERE request_id = ?").get(edited.id);
    await until(() => !!delivery(), "edited message accepted");
    assert.equal(delivery()!.answer_policy, choice ? "explicit" : null);
    assert.equal(openDb().prepare("SELECT 1 FROM operator_request_deliveries WHERE request_id = ?").get(queued.id), undefined);
  }
});

test("a recalled spoken message sent again, edited or not, is a voice request; other recalls stay typed", async t => {
  const { openDb } = await import("../src/server/db.ts");
  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  const f = sdkFixture("recall-spoken", async () => "started");
  const other = sdkFixture("recall-spoken-other", async () => "started");
  t.after(() => { f.manager.stop(); other.manager.stop(); clearPendingTurns(f.key); clearPendingTurns(other.key); });
  working(f.registry, f.id);
  working(other.registry, other.id);
  // What `retireDeliveredTurn` records as the channel and the answer policy.
  const queuedAs = (id: string) => openDb().prepare("SELECT spoken_words IS NOT NULL AS voice, answer_policy AS policy FROM pending_turns WHERE id = ?").get(id) as
    { voice: number; policy: string | null };
  const recallSpoken = (words: string, capture: string) => {
    const queued = f.manager.submitSpoken(f.id, words, capture).pendingTurn!;
    const spoken = { ...queuedAs(queued.id) };
    assert.equal(spoken.voice, 1);
    assert.notEqual(spoken.policy, null);
    assert.ok(f.manager.recall(f.id, queued.id, queued.revision));
    return { ...queued, spoken };
  };

  for (const [words, sent] of [["what failed in the last run?", "what failed in the last run?"],
    ["what changed in the build?", "what changed in the build? Include the logs."]] as const) {
    const queued = recallSpoken(words, "recall-" + sent.length);
    const again = f.manager.submitRecalled(f.id, sent, queued.id).pendingTurn!;
    assert.match(again.id, /^voice:/u);
    assert.notEqual(again.id, queued.id, "a capture id enters the outbox once");
    assert.equal(again.spokenWords, sent);
    // The same voice answer policy the operator's original capture carried.
    assert.deepEqual({ ...queuedAs(again.id) }, queued.spoken);
    assert.ok(f.manager.recall(f.id, again.id, again.revision), "back to the composer once more");
    // The first recall is spent: sending its draft a second time is typed.
    const spent = f.manager.submitRecalled(f.id, sent, queued.id).pendingTurn!;
    assert.doesNotMatch(spent.id, /^voice:/u);
    assert.deepEqual({ ...queuedAs(spent.id) }, { voice: 0, policy: null });
    assert.ok(f.manager.recall(f.id, spent.id, spent.revision));
  }

  // Another conversation cannot borrow the recall, and a typed recall stays typed.
  const elsewhere = recallSpoken("check the release", "recall-elsewhere");
  assert.doesNotMatch(other.manager.submitRecalled(other.id, "check the release", elsewhere.id).pendingTurn!.id, /^voice:/u);
  const typed = f.manager.submit(f.id, "typed words", true).pendingTurn!;
  assert.ok(f.manager.recall(f.id, typed.id, typed.revision));
  const resent = f.manager.submitRecalled(f.id, "typed words", typed.id).pendingTurn!;
  assert.doesNotMatch(resent.id, /^voice:/u);
  assert.equal(resent.spokenWords, undefined);
});

test("a recalled spoken message stays voice for 24 hours and for the newest 200 recalls, then is typed", async t => {
  const { RECALLED_SPOKEN_LIMIT, RECALLED_SPOKEN_TTL_MS } = await import("../src/server/pending-turns.ts");
  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  let clock = Date.parse("2026-12-09T17:14:00Z");
  const f = sdkFixture("recall-spoken-expiry", async () => "started", { now: () => clock });
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  working(f.registry, f.id);
  const recallSpoken = (capture: string) => {
    const queued = f.manager.submitSpoken(f.id, "what is the build status?", capture).pendingTurn!;
    assert.ok(f.manager.recall(f.id, queued.id, queued.revision));
    return queued.id;
  };
  const resend = (turnId: string) => {
    const sent = f.manager.submitRecalled(f.id, "what is the build status?", turnId).pendingTurn!;
    assert.ok(f.manager.recall(f.id, sent.id, sent.revision));
    return sent.id.startsWith("voice:") ? "voice" : "typed";
  };

  const atLimit = recallSpoken("expiry-at-limit");
  clock += RECALLED_SPOKEN_TTL_MS;
  assert.equal(resend(atLimit), "voice", "exactly 24 hours after the recall it is still voice");
  const pastLimit = recallSpoken("expiry-past-limit");
  // No later recall prunes it: the send itself judges the age.
  clock += RECALLED_SPOKEN_TTL_MS + 1;
  assert.equal(resend(pastLimit), "typed", "a millisecond past 24 hours it is typed");

  const recalls = Array.from({ length: RECALLED_SPOKEN_LIMIT + 1 }, (_, i) => recallSpoken("cap-" + i));
  assert.equal(resend(recalls[0]!), "typed", "the oldest recall past the cap is forgotten");
  assert.equal(resend(recalls[1]!), "voice", "the newest 200 are kept");
  assert.equal(resend(recalls.at(-1)!), "voice");
});

test("a recall made before the first native binding follows it, never a later conversation", async t => {
  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  const f = sdkFixture("recall-spoken-binding", async () => "started", { unbound: true });
  t.after(() => { f.manager.stop(); clearPendingTurns(f.id); clearPendingTurns(f.key); clearPendingTurns(f.key + "-reset"); });
  working(f.registry, f.id);
  const recallSpoken = (capture: string) => {
    const queued = f.manager.submitSpoken(f.id, "what is the build status?", capture).pendingTurn!;
    assert.ok(f.manager.recall(f.id, queued.id, queued.revision));
    return queued.id;
  };
  const resend = (turnId: string) => {
    const sent = f.manager.submitRecalled(f.id, "what is the build status?", turnId).pendingTurn!;
    assert.ok(f.manager.recall(f.id, sent.id, sent.revision));
    return sent.id.startsWith("voice:") ? "voice" : "typed";
  };
  const bind = (native: string) => f.registry.applyDriverEvent(f.id, { kind: "bound", agentSessionId: native, transcriptPath: null, modelId: null, pid: null });

  const beforeBinding = recallSpoken("binding-before");
  bind(f.key);
  assert.equal(f.registry.getSession(f.id)?.agentSessionId, f.key);
  working(f.registry, f.id);
  assert.equal(resend(beforeBinding), "voice", "the first binding is the same conversation");

  const beforeReset = recallSpoken("binding-before-reset");
  bind(f.key + "-reset");
  working(f.registry, f.id);
  assert.equal(resend(beforeReset), "typed", "a later key change is a new conversation");
});

test("a delivered intent notice owes exactly one echo, so the operator's next identical turn is theirs", async t => {
  const f = sdkFixture("intent-notice-echo", async () => "started");
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  idle(f.registry, f.id);
  const text = "Intent notice from Mission Control. This session's intent changed. Version 2 is now the intent.";
  assert.ok(f.manager.submitIntentNotice(f.id, text).ok);
  await until(() => f.calls.length === 1 && listPendingTurns(f.key).length === 0, "the notice to be delivered");
  assert.equal(claimInjectionEcho(f.id, text), "intent", "the notice's own echo is Mission Control's");
  assert.equal(claimInjectionEcho(f.id, text), undefined, "one delivery owes one echo, not two");
});

test("an intent notice whose row committed is accepted even when the refresh after it fails", async t => {
  const f = sdkFixture("intent-notice-refresh", async () => "started");
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  working(f.registry, f.id);
  const refresh = f.registry.refreshPendingTurns.bind(f.registry);
  let failOnce = true;
  f.registry.refreshPendingTurns = (key: string) => {
    if (failOnce) { failOnce = false; throw new Error("observer failed"); }
    return refresh(key);
  };
  const quiet = console.error;
  console.error = () => {};
  let result;
  try {
    result = f.manager.submitIntentNotice(f.id, "Intent notice from Mission Control. Version 3 is now the intent.");
  } finally {
    console.error = quiet;
  }
  assert.equal(result.ok, true, "the notice is queued, not skipped");
  assert.equal(listPendingTurns(f.key).filter((turn) => turn.id.startsWith("intent-notice:")).length, 1);
});

test("a recall is spent once its row commits, even when the refresh after it fails", async t => {
  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  const f = sdkFixture("recall-spoken-refresh", async () => "started");
  t.after(() => { f.manager.stop(); clearPendingTurns(f.key); });
  working(f.registry, f.id);
  const queued = f.manager.submitSpoken(f.id, "what is the build status?", "refresh-throws").pendingTurn!;
  assert.ok(f.manager.recall(f.id, queued.id, queued.revision));
  const refresh = f.registry.refreshPendingTurns.bind(f.registry);
  let failOnce = true;
  f.registry.refreshPendingTurns = (key: string) => {
    if (failOnce) { failOnce = false; throw new Error("observer failed"); }
    return refresh(key);
  };
  assert.throws(() => f.manager.submitRecalled(f.id, "what is the build status?", queued.id), /observer failed/);
  const committed = listPendingTurns(f.key).filter(turn => turn.id.startsWith("voice:") && turn.id !== queued.id);
  assert.equal(committed.length, 1, "the voice row committed before the refresh threw");
  // The composer kept its draft and retries: that is a typed send, not a second voice row.
  const retried = f.manager.submitRecalled(f.id, "what is the build status?", queued.id).pendingTurn!;
  assert.doesNotMatch(retried.id, /^voice:/u);
});

for (const bindFirst of [false, true]) {
  test(`a pre-binding SDK send keeps its receipt through PID restore (binding ${bindFirst ? "before" : "after"} confirmation)`, async t => {
    const { closeDb, openDb } = await import("../src/server/db.ts");
    const { stageWrittenReply, scanWrittenReplies } = await import("../src/server/voice/direct-answer-records.ts");
    // A spoken answer needs Voice addressing as well as spoken replies.
    for (const flag of ["voice", "voice-spoken-replies"] as const) {
      applyFeatureFlagIntent({ kind: "flag", id: flag, enabled: true });
      t.after(() => applyFeatureFlagIntent({ kind: "flag", id: flag, enabled: false }));
    }
    const registry = new Registry();
    const id = "sdk:pre-bind-" + bindFirst;
    const native = "conversation-" + bindFirst;
    const path = join(home, native + ".jsonl");
    const registration = { id, agent: "claude" as const, name: native, cwd: home };
    registry.registerSdkSession(registration);
    let accept!: (value: "started") => void;
    const accepted = new Promise<"started">(resolve => { accept = resolve; });
    const manager = new PendingTurnManager(registry, { ...unexpectedActiveSdkDelivery, sendWhenIdle: async (_id, turn, guard) => {
      assert.equal(guard?.(), null);
      writeFileSync(path, JSON.stringify({ uuid: "delivery", type: "user", message: { role: "user", content: turn.text } }) + "\n");
      return accepted;
    } }, { idleSettleMs: 0 });
    manager.start();
    t.after(() => manager.stop());
    idle(registry, id);
    const request = manager.submit(id, "Did CI pass?", true).pendingTurn!;
    await until(() => listPendingTurns(id)[0]?.state === "sending", "guarded SDK send");
    const bind = (r: typeof registry, pid: number) => r.applyDriverEvent(id, { kind: "bound", agentSessionId: native, transcriptPath: path, modelId: null, pid });
    if (bindFirst) bind(registry, 1100);
    accept("started");
    await until(() => !!openDb().prepare("SELECT 1 FROM operator_request_deliveries WHERE request_id = ?").get(request.id), "outbox acceptance");
    if (!bindFirst) bind(registry, 1100);
    const identity = registry.operatorReplyIdentity(id)!;
    assert.ok(identity);
    const live = registry.sessionControlIdentity(id);
    const input = { requestId: request.id, kind: "information" as const, final: true };
    const receipt = stageWrittenReply(id, identity, input)?.receipt;
    assert.ok(receipt, "either binding order authorizes the delivered request");
    manager.stop();
    closeDb();
    const restored = new Registry();
    restored.registerSdkSession({ ...registration, agentSessionId: native });
    bind(restored, 2100);
    assert.notEqual(restored.sessionControlIdentity(id), live, "the restored worker must authenticate again");
    assert.equal(restored.operatorReplyIdentity(id), identity);
    const text = "CI passed.\n\n[mission-control:final receipt=" + receipt + "]";
    appendFileSync(path, JSON.stringify({ uuid: native + "-final", type: "assistant", message: { role: "assistant", content: text, stop_reason: "end_turn" } }) + "\n");
    const finals: string[] = [];
    scanWrittenReplies(restored, (_, verified) => finals.push(verified));
    scanWrittenReplies(restored, (_, verified) => finals.push(verified));
    assert.deepEqual(finals, [request.id]);
  });
}

test("a late SDK binding carries and clears the claimed synthetic-key row", async () => {
  const registry = new Registry();
  const id = "sdk:late-binding";
  registry.registerSdkSession({ id, agent: "claude", name: "late", cwd: "/repo/late" });
  let accept!: (value: "started") => void;
  const accepted = new Promise<"started">((resolve) => (accept = resolve));
  const manager = new PendingTurnManager(
    registry,
    { ...unexpectedActiveSdkDelivery, sendWhenIdle: async () => accepted },
    { idleSettleMs: 0 },
  );
  manager.start();
  idle(registry, id);
  manager.submit(id, "written before bind");
  await tick();
  assert.equal(listPendingTurns(id)[0]?.state, "sending");
  registry.applyDriverEvent(id, {
    kind: "bound",
    agentSessionId: "agent:late-binding",
    transcriptPath: null,
    modelId: null,
    pid: null,
  });
  assert.deepEqual(listPendingTurns(id), []);
  assert.equal(listPendingTurns("agent:late-binding")[0]?.text, "written before bind");
  accept("started");
  await tick();
  assert.deepEqual(registry.getSession(id)?.pendingTurns, []);
  manager.stop();
});

test("a successful session reset clears pending turns authored for discarded work", async () => {
  const f = sdkFixture("reset", async () => "started");
  working(f.registry, f.id);
  f.manager.submit(f.id, "obsolete after reset");
  const session = f.registry.getSession(f.id)!;
  const result = await resetSession(
    f.registry,
    session,
    false,
    async () => ({
      ok: true,
      error: null,
      root: "/repo/reset",
      cleared: false,
      detached: false,
    }),
    undefined,
    f.manager,
  );
  assert.equal(result.ok, true);
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns, []);
  assert.deepEqual(listPendingTurns(f.key), []);
  f.manager.stop();
});

test("an SDK reset refuses a claimed turn at the runtime acceptance boundary", async () => {
  const registry = new Registry();
  const id = "sdk:reset-before-acceptance";
  const key = "agent:reset-before-acceptance";
  registry.registerSdkSession({
    id,
    agent: "claude",
    name: "reset-before-acceptance",
    cwd: "/repo/reset-before-acceptance",
    agentSessionId: key,
  });
  let deliveryReached!: () => void;
  const deliveryReady = new Promise<void>((resolve) => (deliveryReached = resolve));
  let continueDelivery!: () => void;
  const deliveryMayContinue = new Promise<void>((resolve) => (continueDelivery = resolve));
  let accepted = 0;
  const manager = new PendingTurnManager(
    registry,
    {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async (_sessionId, _turn, beforeSend) => {
        deliveryReached();
        await deliveryMayContinue;
        const blocker = beforeSend?.();
        if (blocker) throw new Error(blocker);
        accepted += 1;
        return "started";
      },
    },
    { idleSettleMs: 0 },
  );
  manager.start();
  idle(registry, id);
  manager.submit(id, "discard before runtime acceptance");
  await deliveryReady;

  let resetCalled = false;
  const reset = resetSession(
    registry,
    registry.getSession(id)!,
    false,
    async () => {
      resetCalled = true;
      return {
        ok: true,
        error: null,
        root: "/repo/reset-before-acceptance",
        cleared: false,
        detached: false,
      };
    },
    undefined,
    manager,
  );
  await tick();
  assert.equal(resetCalled, false, "reset waits for the claimed delivery to refuse");

  continueDelivery();
  assert.equal((await reset).ok, true);
  assert.equal(accepted, 0);
  assert.deepEqual(listPendingTurns(key), []);
  manager.stop();
});

test("an SDK reset preserves uncertainty after runtime acceptance may have begun", async () => {
  const registry = new Registry();
  const id = "sdk:reset-after-acceptance";
  const key = "agent:reset-after-acceptance";
  registry.registerSdkSession({
    id,
    agent: "claude",
    name: "reset-after-acceptance",
    cwd: "/repo/reset-after-acceptance",
    agentSessionId: key,
  });
  let acceptanceReached!: () => void;
  const acceptanceBoundary = new Promise<void>((resolve) => (acceptanceReached = resolve));
  let finishAcceptance!: () => void;
  const acceptanceMayFinish = new Promise<void>((resolve) => (finishAcceptance = resolve));
  const manager = new PendingTurnManager(
    registry,
    {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async (_sessionId, _turn, beforeSend) => {
        const blocker = beforeSend?.();
        if (blocker) throw new Error(blocker);
        acceptanceReached();
        await acceptanceMayFinish;
        return "started";
      },
    },
    { idleSettleMs: 0 },
  );
  manager.start();
  idle(registry, id);
  manager.submit(id, "possibly accepted before reset");
  await acceptanceBoundary;
  manager.submit(id, "definitely still queued");

  let resetCalled = false;
  const reset = resetSession(
    registry,
    registry.getSession(id)!,
    false,
    async () => {
      resetCalled = true;
      return {
        ok: true,
        error: null,
        root: "/repo/reset-after-acceptance",
        cleared: false,
        detached: false,
      };
    },
    undefined,
    manager,
  );
  await tick();
  assert.equal(resetCalled, false, "reset waits for the ambiguous SDK handoff to settle");

  finishAcceptance();
  assert.equal((await reset).ok, true);
  const retained = listPendingTurns(key);
  assert.equal(retained.length, 1, "reset clears only the safely queued row");
  assert.equal(retained[0]?.text, "possibly accepted before reset");
  assert.equal(retained[0]?.state, "uncertain");
  assert.match(retained[0]?.lastError ?? "", /reset began while the SDK was accepting/);
  manager.stop();
  clearPendingTurns(key);
});

test("an SDK ownership race during reset retains the accepted row", async () => {
  const registry = new Registry();
  const id = "sdk:reset-owner-race";
  const key = "agent:reset-owner-race";
  registry.registerSdkSession({
    id,
    agent: "claude",
    name: "reset-owner-race",
    cwd: "/repo/reset-owner-race",
    agentSessionId: key,
  });
  let acceptanceReached!: () => void;
  const acceptanceBoundary = new Promise<void>((resolve) => (acceptanceReached = resolve));
  let acknowledge!: () => void;
  const acknowledgement = new Promise<void>((resolve) => (acknowledge = resolve));
  const manager = new PendingTurnManager(
    registry,
    {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async (_sessionId, _turn, beforeSend) => {
        const blocker = beforeSend?.();
        if (blocker) throw new Error(blocker);
        acceptanceReached();
        await acknowledgement;
        return "started";
      },
    },
    { idleSettleMs: 0 },
  );
  manager.start();
  idle(registry, id);
  manager.submit(id, "possibly accepted during the SDK ownership race");
  await acceptanceBoundary;
  manager.submit(id, "safe queued row");

  registry.registerSdkSession({
    id: "sdk:reset-owner-race-other",
    agent: "claude",
    name: "reset-owner-race-other",
    cwd: "/repo/reset-owner-race",
    agentSessionId: key,
  });
  const reset = resetSession(
    registry,
    registry.getSession(id)!,
    false,
    async () => ({
      ok: true,
      error: null,
      root: "/repo/reset-owner-race",
      cleared: false,
      detached: false,
    }),
    undefined,
    manager,
  );
  acknowledge();
  assert.equal((await reset).ok, true);

  const retained = listPendingTurns(key);
  assert.equal(retained.length, 1);
  assert.equal(retained[0]?.text, "possibly accepted during the SDK ownership race");
  assert.equal(retained[0]?.state, "uncertain");
  assert.match(retained[0]?.lastError ?? "", /ownership changed/);
  manager.stop();
  clearPendingTurns(key);
});

test("an SDK error during reset stays uncertain after the acceptance boundary", async () => {
  let acceptanceReached!: () => void;
  const acceptanceBoundary = new Promise<void>((resolve) => (acceptanceReached = resolve));
  let finishAcceptance!: () => void;
  const acceptanceMayFinish = new Promise<void>((resolve) => (finishAcceptance = resolve));
  const f = sdkFixture("reset-acceptance-error", async () => {
    acceptanceReached();
    await acceptanceMayFinish;
    throw new Error("driver response was lost");
  });
  idle(f.registry, f.id);
  f.manager.submit(f.id, "possibly accepted before the SDK error");
  await acceptanceBoundary;

  const reset = resetSession(
    f.registry,
    f.registry.getSession(f.id)!,
    false,
    async () => ({
      ok: true,
      error: null,
      root: "/repo/reset-acceptance-error",
      cleared: false,
      detached: false,
    }),
    undefined,
    f.manager,
  );
  finishAcceptance();
  assert.equal((await reset).ok, true);

  const retained = listPendingTurns(f.key);
  assert.equal(retained.length, 1);
  assert.equal(retained[0]?.state, "uncertain");
  assert.match(retained[0]?.lastError ?? "", /acceptance boundary.*driver response was lost/);
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("a terminal reset refuses a claimed turn at the write boundary", async () => {
  let deliveryReached!: () => void;
  const deliveryReady = new Promise<void>((resolve) => (deliveryReached = resolve));
  let continueDelivery!: () => void;
  const deliveryMayContinue = new Promise<void>((resolve) => (continueDelivery = resolve));
  const f = terminalFixture(
    "reset-before-write",
    async () => ({ ok: true, pasted: true, submitVerified: false }),
    100,
    async () => {
      deliveryReached();
      await deliveryMayContinue;
    },
  );
  f.manager.submit(f.id, "discard before terminal write");
  await deliveryReady;

  let resetCalled = false;
  const reset = resetSession(
    f.registry,
    f.registry.getSession(f.id)!,
    false,
    async () => {
      resetCalled = true;
      return {
        ok: true,
        error: null,
        root: "/repo/reset-before-write",
        cleared: false,
        detached: false,
      };
    },
    undefined,
    f.manager,
  );
  await tick();
  assert.equal(resetCalled, false, "reset waits for the claimed terminal delivery to refuse");

  continueDelivery();
  assert.equal((await reset).ok, true);
  assert.deepEqual(f.injected, []);
  assert.deepEqual(listPendingTurns(f.key), []);
  f.manager.stop();
});

test("a terminal reset preserves uncertainty after the write boundary may have crossed", async () => {
  let injectionReached!: () => void;
  const injectionStarted = new Promise<void>((resolve) => (injectionReached = resolve));
  let finishInjection!: () => void;
  const injectionMayFinish = new Promise<void>((resolve) => (finishInjection = resolve));
  const f = terminalFixture(
    "reset-after-write",
    async () => {
      injectionReached();
      await injectionMayFinish;
      return { ok: true, pasted: true, submitVerified: false };
    },
    100,
  );
  f.manager.submit(f.id, "possibly written before reset");
  await injectionStarted;

  let resetCalled = false;
  const reset = resetSession(
    f.registry,
    f.registry.getSession(f.id)!,
    false,
    async () => {
      resetCalled = true;
      return {
        ok: true,
        error: null,
        root: "/repo/reset-after-write",
        cleared: false,
        detached: false,
      };
    },
    undefined,
    f.manager,
  );
  await tick();
  assert.equal(resetCalled, false, "reset waits for terminal injection to settle");

  finishInjection();
  assert.equal((await reset).ok, true);
  assert.deepEqual(f.injected, ["possibly written before reset"]);
  const retained = listPendingTurns(f.key);
  assert.equal(retained.length, 1);
  assert.equal(retained[0]?.state, "uncertain");
  assert.match(retained[0]?.lastError ?? "", /reset began after terminal delivery/);
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("a terminal ownership race during reset retains the injected row", async () => {
  let injectionReached!: () => void;
  const injectionStarted = new Promise<void>((resolve) => (injectionReached = resolve));
  let finishInjection!: () => void;
  const injectionMayFinish = new Promise<void>((resolve) => (finishInjection = resolve));
  const f = terminalFixture(
    "reset-owner-source",
    async () => {
      injectionReached();
      await injectionMayFinish;
      return { ok: true, pasted: true, submitVerified: false };
    },
    100,
  );
  f.manager.submit(f.id, "possibly injected during the terminal ownership race");
  await injectionStarted;
  f.manager.submit(f.id, "safe queued row");

  const other = "reset-owner-other";
  f.registry.applyDiscovery([
    { ...discovered("reset-owner-source"), agentSessionId: f.key },
    { ...discovered(other), agentSessionId: f.key },
  ]);
  const reset = resetSession(
    f.registry,
    f.registry.getSession(f.id)!,
    false,
    async () => ({
      ok: true,
      error: null,
      root: "/repo/reset-owner-source",
      cleared: false,
      detached: false,
    }),
    undefined,
    f.manager,
  );
  finishInjection();
  assert.equal((await reset).ok, true);

  const retained = listPendingTurns(f.key);
  assert.equal(retained.length, 1);
  assert.equal(retained[0]?.text, "possibly injected during the terminal ownership race");
  assert.equal(retained[0]?.state, "uncertain");
  assert.match(retained[0]?.lastError ?? "", /ownership changed/);
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("overlapping resets hold delivery until the final reset finishes", async () => {
  const f = sdkFixture("overlapping-resets", async () => "started");
  idle(f.registry, f.id);
  const retained = createPendingTurn({
    id: "possibly-delivered-before-overlapping-resets",
    noteKey: f.key,
    text: "possibly delivered before overlapping resets",
    now: 1,
  });
  const claimed = claimNextPendingTurn(f.key, 2);
  assert.equal(claimed?.id, retained.id);
  markPendingTurnUncertain(claimed!.id, claimed!.revision, "delivery was ambiguous", 3);
  f.registry.refreshPendingTurns(f.key);

  let firstResetEntered!: () => void;
  const firstResetStarted = new Promise<void>((resolve) => (firstResetEntered = resolve));
  let finishFirstReset!: () => void;
  const firstResetMayFinish = new Promise<void>((resolve) => (finishFirstReset = resolve));
  const firstReset = resetSession(
    f.registry,
    f.registry.getSession(f.id)!,
    false,
    async () => {
      firstResetEntered();
      await firstResetMayFinish;
      return {
        ok: true,
        error: null,
        root: "/repo/overlapping-resets",
        cleared: false,
        detached: false,
      };
    },
    undefined,
    f.manager,
  );
  await firstResetStarted;

  let secondResetEntered!: () => void;
  const secondResetStarted = new Promise<void>((resolve) => (secondResetEntered = resolve));
  let finishSecondReset!: () => void;
  const secondResetMayFinish = new Promise<void>((resolve) => (finishSecondReset = resolve));
  const secondReset = resetSession(
    f.registry,
    f.registry.getSession(f.id)!,
    false,
    async () => {
      secondResetEntered();
      await secondResetMayFinish;
      return {
        ok: false,
        error: "second reset failed",
        root: "/repo/overlapping-resets",
        cleared: false,
        detached: false,
      };
    },
    undefined,
    f.manager,
  );
  await secondResetStarted;

  finishFirstReset();
  assert.equal((await firstReset).ok, true);
  assert.equal(f.registry.sessionResetInProgress(f.id), true);
  assert.equal(listPendingTurns(f.key)[0]?.id, retained.id);

  f.manager.submit(f.id, "queued between reset completions");
  await tick();
  assert.deepEqual(f.calls, []);
  assert.deepEqual(
    listPendingTurns(f.key).map((turn) => [turn.text, turn.state]),
    [
      ["possibly delivered before overlapping resets", "uncertain"],
      ["queued between reset completions", "queued"],
    ],
  );

  finishSecondReset();
  assert.equal((await secondReset).ok, false);
  assert.equal(f.registry.sessionResetInProgress(f.id), false);
  await tick();
  assert.deepEqual(f.calls, []);
  const afterResets = listPendingTurns(f.key);
  assert.deepEqual(
    afterResets.map((turn) => [turn.text, turn.state]),
    [
      ["possibly delivered before overlapping resets", "uncertain"],
      ["queued between reset completions", "queued"],
    ],
  );
  assert.equal(f.manager.resolve(f.id, afterResets[0]!.id, afterResets[0]!.revision), true);
  await tick();
  assert.deepEqual(f.calls, ["queued between reset completions"]);
  assert.deepEqual(listPendingTurns(f.key), []);
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("an interrupt drops what is still editable and leaves what has left or is in doubt", async () => {
  // The queue half of the interrupt gesture, and the three states are the whole test.
  //
  // A `queued` row has not been delivered and nobody is waiting on it, so stopping the turn
  // has to take it too - leaving it armed would restart, seconds later, exactly the work the
  // operator just stopped. A `sending` row has already left for the harness, so deleting it
  // would erase Mission Control's only record of a message that may be mid-flight. An
  // `uncertain` row is a question waiting for a human ("did this land?"), and the person
  // pressing Ctrl+C is not answering it.
  const f = sdkFixture("interrupt-drops-queue", async () => "started");
  // Working, so the manager's own drain leaves these rows alone and the only thing that
  // moves them is the interrupt under test.
  working(f.registry, f.id);

  // Oldest first, because `claimNextPendingTurn` takes the head of the queue: the row that
  // has already left is the one that was next in line.
  const inFlight = createPendingTurn({
    id: "left-already",
    noteKey: f.key,
    text: "already sending",
    now: 1,
  });
  createPendingTurn({ id: "gone-1", noteKey: f.key, text: "first queued", now: 2 });
  createPendingTurn({ id: "gone-2", noteKey: f.key, text: "second queued", now: 3 });
  const claimed = claimNextPendingTurn(f.key, 4);
  assert.equal(claimed?.id, inFlight.id, "the oldest queued row is the one that leaves");
  f.registry.refreshPendingTurns(f.key);
  assert.deepEqual(
    listPendingTurns(f.key).map((turn) => [turn.text, turn.state]),
    [["already sending", "sending"], ["first queued", "queued"], ["second queued", "queued"]],
  );

  assert.equal(f.manager.dropQueued(f.id), 2);
  assert.deepEqual(
    listPendingTurns(f.key).map((turn) => [turn.text, turn.state]),
    [["already sending", "sending"]],
  );
  // And the card was told, or the drawer would keep drawing rows the database no longer has.
  assert.deepEqual(
    f.registry.getSession(f.id)?.pendingTurns.map((turn) => turn.text),
    ["already sending"],
  );

  // The uncertain row, from the same starting point: still there afterwards, because it
  // carries information the operator has not been given a chance to act on.
  markPendingTurnUncertain(claimed!.id, claimed!.revision, "delivery was ambiguous", 5);
  f.registry.refreshPendingTurns(f.key);
  createPendingTurn({ id: "gone-3", noteKey: f.key, text: "queued after the doubt", now: 6 });
  f.registry.refreshPendingTurns(f.key);

  assert.equal(f.manager.dropQueued(f.id), 1);
  assert.deepEqual(
    listPendingTurns(f.key).map((turn) => [turn.text, turn.state]),
    [["already sending", "uncertain"]],
  );

  // Idempotent, and honest about it: a second press has nothing left to take.
  assert.equal(f.manager.dropQueued(f.id), 0);
  // A session the registry has never heard of is a no-op rather than a throw - the route
  // above it has already answered 404 for that case, and this must not be a second way to
  // fail one request.
  assert.equal(f.manager.dropQueued("sdk:no-such-session"), 0);

  f.manager.stop();
  clearPendingTurns(f.key);
});

// ---------------------------------------------------------------------------
// The scout prompt journal
//
// A scout archive preserves the human prompts of its work episode, and the only honest
// definition of "delivered" it can use is this manager's: an accepted SDK turn or a proven
// terminal pickup. Everything short of that is text somebody typed into a box, which is a
// different thing from something the agent was told - and the gap between them is where a
// recalled prompt would otherwise be published as part of the conversation.
// ---------------------------------------------------------------------------

/** Give a fixture's session a running scout task with a frozen prompt boundary. */
function scoutEpisode(
  registry: InstanceType<typeof Registry>,
  sessionId: string,
): { taskId: string; episodeId: string } {
  const taskId = `task-${sessionId}`;
  registry.upsertTask(
    mkTask({ id: taskId, kind: "scout", status: "running", sessionId, title: "Scout something" }),
  );
  const episode = registry.workEpisodeForSession(sessionId);
  assert.ok(episode, "precondition: the session has a work episode to own the prompts");
  const frozen = openScoutPromptContext({
    taskId,
    episodeId: episode.episodeId,
    sessionId,
    sessionName: registry.getSession(sessionId)?.name ?? sessionId,
    transcriptPath: null,
    transcriptOffset: 0,
  });
  assert.ok(frozen, "precondition: the boundary was frozen at delivery");
  return { taskId, episodeId: episode.episodeId };
}

test("an accepted SDK turn becomes a durable scout prompt", async () => {
  const f = sdkFixture("journal-sdk", async () => "started");
  const episode = scoutEpisode(f.registry, f.id);
  f.manager.submit(f.id, "also check whether pi behaves the same way");
  idle(f.registry, f.id);
  await settles(() => scoutPromptTurns(episode.taskId, episode.episodeId).length === 1);

  const turns = scoutPromptTurns(episode.taskId, episode.episodeId);
  assert.equal(turns.length, 1, "the accepted turn, once");
  assert.equal(turns[0]?.text, "also check whether pi behaves the same way");
  assert.equal(turns[0]?.origin, "human");
  f.manager.stop();
  clearPendingTurns(f.key);
  clearScoutPromptContext(episode.taskId, episode.episodeId);
});

test("a queued turn is not a prompt until it is accepted, and a recalled one never is", async () => {
  // The exact failure this ordering prevents: `submit` creates an EDITABLE outbox row, so
  // journaling there would archive text the operator then thought better of.
  const f = sdkFixture("journal-recall", async () => "started");
  const episode = scoutEpisode(f.registry, f.id);
  working(f.registry, f.id);
  const queued = f.manager.submit(f.id, "ignore this, I typed it by mistake");
  await tick();
  assert.deepEqual(
    scoutPromptTurns(episode.taskId, episode.episodeId),
    [],
    "a row that is still editable has not been delivered to anything",
  );

  const pending = queued.pendingTurn!;
  assert.ok(f.manager.recall(f.id, pending.id, pending.revision), "the operator takes it back");
  idle(f.registry, f.id);
  await tick(20);
  assert.deepEqual(
    scoutPromptTurns(episode.taskId, episode.episodeId),
    [],
    "and it is archived as nothing, because the agent never saw it",
  );
  f.manager.stop();
  clearPendingTurns(f.key);
  clearScoutPromptContext(episode.taskId, episode.episodeId);
});

test("a refused SDK delivery journals nothing and stays re-sendable", async () => {
  // `sendWhenIdle` answering null is a clean refusal - the agent became busy first - so the
  // row goes back to the outbox. Nothing crossed, so nothing is archived.
  const f = sdkFixture("journal-refused", async () => null);
  const episode = scoutEpisode(f.registry, f.id);
  f.manager.submit(f.id, "a turn that never lands");
  idle(f.registry, f.id);
  await settles(() => f.registry.getSession(f.id)?.pendingTurns[0]?.state === "queued");
  assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.state, "queued");
  assert.deepEqual(scoutPromptTurns(episode.taskId, episode.episodeId), []);
  f.manager.stop();
  clearPendingTurns(f.key);
  clearScoutPromptContext(episode.taskId, episode.episodeId);
});

test("an unresolved uncertain delivery is not archived as a prompt", async () => {
  // Uncertain means the daemon cannot say whether the text crossed. Archiving it would
  // assert something nobody knows, and the operator's retry or resolution is what settles it.
  const f = sdkFixture("journal-uncertain", async () => {
    throw new Error("transport died after the acceptance guard");
  });
  const episode = scoutEpisode(f.registry, f.id);
  f.manager.submit(f.id, "a turn whose fate is unknown");
  idle(f.registry, f.id);
  await settles(() => f.registry.getSession(f.id)?.pendingTurns[0]?.state === "uncertain");
  assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.state, "uncertain");
  assert.deepEqual(scoutPromptTurns(episode.taskId, episode.episodeId), []);
  f.manager.stop();
  clearPendingTurns(f.key);
  clearScoutPromptContext(episode.taskId, episode.episodeId);
});

test("a terminal turn is journaled on proven pickup, not on a successful paste", async () => {
  // The terminal boundary is two facts, not one: the paste succeeded AND the session was
  // observed picking it up. `completePickup` is where both are in hand, which is why it is
  // the journal point rather than the injection returning ok.
  const f = terminalFixture("journal-terminal", async () => ({
    ok: true,
    pasted: true,
    submitVerified: true,
  }));
  const episode = scoutEpisode(f.registry, f.id);
  f.manager.submit(f.id, "read the failing spec first");
  await settles(() => scoutPromptTurns(episode.taskId, episode.episodeId).length === 1);
  const turns = scoutPromptTurns(episode.taskId, episode.episodeId);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.text, "read the failing spec first");
  assert.equal(turns[0]?.origin, "human");
  f.manager.stop();
  clearPendingTurns(f.key);
  clearScoutPromptContext(episode.taskId, episode.episodeId);
});

test("a session running no scout journals nothing at all", async () => {
  const f = sdkFixture("journal-not-a-scout", async () => "started");
  f.registry.upsertTask(
    mkTask({ id: "task-ship", kind: "ship", status: "running", sessionId: f.id }),
  );
  const episode = f.registry.workEpisodeForSession(f.id);
  f.manager.submit(f.id, "a perfectly ordinary follow-up");
  idle(f.registry, f.id);
  await tick(20);
  assert.deepEqual(scoutPromptTurns("task-ship", episode?.episodeId ?? ""), []);
  f.manager.stop();
  clearPendingTurns(f.key);
});

function steeringFixture(name: string, options: {
  conversationDelivery?: () => VoiceConversationCoordinator | undefined;
  steerResult?: "steered" | "queued";
  sendError?: boolean; interruptFails?: boolean; interruptTimeoutMs?: number;
  afterSteerGuard?: () => Promise<void>;
  beforeSteer?: () => Promise<void>; beforeInterrupt?: () => Promise<void>;
  messagesFor?: () => SessionMessages | null;
  steerReceiptPollMs?: number;
} = {}) {
  const registry = new Registry();
  const id = `sdk:steering:${name}`;
  registry.registerSdkSession({ id, agent: "claude", name, cwd: `/repo/${name}`, agentSessionId: `steering:${name}` });
  working(registry, id);
  const sends: string[] = [];
  let submissions = 0;
  let interrupts = 0;
  const manager = new PendingTurnManager(registry, {
    sendWhenIdle: async (_id, turn, guard) => {
      submissions++;
      const blocked = guard?.();
      if (blocked) throw new Error(blocked);
      if (registry.getSession(id)?.state !== "idle") return null;
      sends.push(turn.text);
      working(registry, id);
      return "started";
    },
    send: async (_id, turn, guard) => {
      submissions++;
      await options.beforeSteer?.();
      const blocked = guard?.();
      if (blocked) throw new Error(blocked);
      if (options.afterSteerGuard) await options.afterSteerGuard();
      if (options.sendError) throw new Error("receipt lost");
      sends.push(turn.text);
      return options.steerResult ?? "steered";
    },
    interruptForDelivery: async (_id, guard) => {
      await options.beforeInterrupt?.();
      const blocked = guard();
      if (blocked) throw new Error(blocked);
      interrupts++;
      if (!options.interruptFails) idle(registry, id);
    },
  }, {
    idleSettleMs: 0,
    conversationDelivery: options.conversationDelivery,
    interruptTimeoutMs: options.interruptTimeoutMs ?? 100,
    messagesFor: options.messagesFor ?? (() => null),
    steerReceiptPollMs: options.steerReceiptPollMs ?? 5,
  });
  manager.start();
  return { registry, id, manager, sends, submissions: () => submissions, interrupts: () => interrupts };
}

test("steering passes intentional next-turn work while preserving it and all input is claimed once", async () => {
  const f = steeringFixture("bypass");
  const later = f.manager.submit(f.id, "after the turn").pendingTurn!;
  const one = f.manager.submit(f.id, "correction one").pendingTurn!;
  const two = f.manager.submit(f.id, "correction two").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, one.id, one.revision, "steer"));
  assert.ok(f.manager.expedite(f.id, two.id, two.revision, "steer"));
  await until(() => f.sends.length === 2, "both steers");
  assert.deepEqual(f.sends, ["correction one", "correction two"]);
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns.map(t => t.id), [later.id]);
  idle(f.registry, f.id);
  await until(() => f.sends.length === 3, "the next turn");
  assert.equal(f.sends[2], "after the turn");
  f.manager.stop();
});

test("ambiguous steering is uncertain and never replayed by timers or idle", async () => {
  const f = steeringFixture("ambiguous", { sendError: true });
  const row = f.manager.submit(f.id, "only once").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, row.id, row.revision, "steer"));
  await until(() => f.registry.getSession(f.id)?.pendingTurns[0]?.state === "uncertain", "uncertainty");
  idle(f.registry, f.id);
  await tick();
  assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.state, "uncertain");
  assert.deepEqual(f.sends, []);
  f.manager.stop();
});

test("an accepted steer stays on the session until the turn that must read it ends", async () => {
  const f = steeringFixture("receipt");
  const row = f.manager.submit(f.id, "skip e2e for now").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, row.id, row.revision, "steer"));
  await until(() => f.sends.length === 1, "the steer");
  // The outbox row retired at acceptance; the steer is what keeps the message on screen.
  const session = f.registry.getSession(f.id)!;
  assert.deepEqual(session.pendingTurns, []);
  assert.deepEqual(session.steeredTurns?.map((t) => [t.id, t.text]), [[row.id, "skip e2e for now"]]);
  assert.equal(typeof session.steeredTurns?.[0]?.acceptedAt, "number");
  // More output from the same turn is not a reason to forget it.
  working(f.registry, f.id);
  assert.equal(f.registry.getSession(f.id)?.steeredTurns?.length, 1);
  // The turn ended: the agent has read it or begun a new turn with it.
  idle(f.registry, f.id);
  assert.equal(f.registry.getSession(f.id)?.steeredTurns, undefined);
  f.manager.stop();
});

/** A transcript whose byte offsets are record indexes: enough for the receipt scan. */
function fakeTranscript(records: TranscriptMessage[]): SessionMessages {
  const read = {
    size: () => records.length,
    appended: (_path: string, pos: number) => ({ messages: records.slice(pos), pos: records.length }),
  } as unknown as TranscriptMessages;
  return { read, path: "/fake/transcript.jsonl" };
}

test("a steer leaves the moment the transcript shows it, while its turn is still running", async () => {
  const records: TranscriptMessage[] = [
    // The same words, said before the steer: never its receipt.
    { id: "earlier", role: "user", text: "read me mid-turn", tools: [], ts: 1 },
  ];
  const f = steeringFixture("receipt-live", { messagesFor: () => fakeTranscript(records) });
  const row = f.manager.submit(f.id, "read me mid-turn").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, row.id, row.revision, "steer"));
  await until(() => f.registry.getSession(f.id)?.steeredTurns?.length === 1, "the steer");
  records.push({ id: "assistant-1", role: "assistant", text: "still working", tools: [], ts: Date.now() });
  await tick(30);
  assert.equal(f.registry.getSession(f.id)?.steeredTurns?.length, 1, "not read yet");
  // The agent reads it at its next step and writes it down; the turn keeps running.
  records.push({ id: "read", role: "user", text: "read me mid-turn", tools: [], ts: Date.now() });
  await until(() => f.registry.getSession(f.id)?.steeredTurns === undefined, "the receipt");
  assert.equal(f.registry.getSession(f.id)?.state, "working");
  f.manager.stop();
});

test("a Claude steer leaves when Claude records it as a queued command, mid-turn", async () => {
  // The real transcript reader over a real file, because the bug lived in the parse: Claude
  // Code usually records a mid-turn message only as a `queued_command` attachment, so a
  // steer it had read stayed pinned under the log until the turn ended.
  const dir = tempDir("mission-claude-steer-");
  const path = join(dir, "transcript.jsonl");
  const line = (record: Record<string, unknown>) => `${JSON.stringify(record)}\n`;
  writeFileSync(path, line({
    type: "assistant", uuid: "a1", timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [{ type: "text", text: "working on it" }] },
  }));
  const f = steeringFixture("receipt-claude-queued-command", {
    messagesFor: () => ({ read: claudeTranscript.messages!, path }),
  });
  const row = f.manager.submit(f.id, "use the staging database").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, row.id, row.revision, "steer"));
  await until(() => f.registry.getSession(f.id)?.steeredTurns?.length === 1, "the steer");
  appendFileSync(path, line({
    type: "attachment", uuid: "q1", isSidechain: false, timestamp: new Date().toISOString(),
    attachment: {
      type: "queued_command", commandMode: "prompt", origin: null,
      prompt: "use the staging database", timestamp: new Date().toISOString(),
    },
  }));
  await until(() => f.registry.getSession(f.id)?.steeredTurns === undefined, "the queued-command receipt");
  const session = f.registry.getSession(f.id)!;
  assert.equal(session.state, "working", "retired while the turn that read it is still running");
  assert.deepEqual(session.steerReceipts?.map((r) => [r.steerId, r.messageId]), [[row.id, "q1"]]);
  f.manager.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("a Claude steer recorded both as a queued command and as a user record is read once", async () => {
  // The attachment and a `user` record with the same words, nothing from the agent between
  // them: one message recorded twice. The attachment is the receipt, the user record must
  // never answer the steer a second time, and the conversation shows the message once.
  const dir = tempDir("mission-claude-steer-both-");
  const path = join(dir, "transcript.jsonl");
  const line = (record: Record<string, unknown>) => `${JSON.stringify(record)}\n`;
  writeFileSync(path, line({
    type: "assistant", uuid: "a1", timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [{ type: "text", text: "working on it" }] },
  }));
  const f = steeringFixture("receipt-claude-both-forms", {
    messagesFor: () => ({ read: claudeTranscript.messages!, path }),
  });
  const row = f.manager.submit(f.id, "use the staging database").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, row.id, row.revision, "steer"));
  await until(() => f.registry.getSession(f.id)?.steeredTurns?.length === 1, "the steer");
  appendFileSync(path, line({
    type: "attachment", uuid: "q1", isSidechain: false, timestamp: new Date().toISOString(),
    attachment: {
      type: "queued_command", commandMode: "prompt", origin: null,
      prompt: "use the staging database", timestamp: new Date().toISOString(),
    },
  }) + line({
    type: "user", uuid: "u1", timestamp: new Date().toISOString(),
    message: { role: "user", content: "use the staging database" },
  }));
  await until(() => f.registry.getSession(f.id)?.steeredTurns === undefined, "the receipt");
  await tick(30);
  const session = f.registry.getSession(f.id)!;
  assert.equal(session.state, "working", "retired while the turn that read it is still running");
  assert.deepEqual(session.pendingTurns, [], "nothing left waiting to send");
  assert.deepEqual(
    session.steerReceipts?.map((r) => [r.steerId, r.messageId]),
    [[row.id, "q1"]],
    "one receipt, on the attachment - the user record answers no second steer",
  );
  // The conversation draws one delivered operator turn: the mid-turn record the receipt names.
  const visible = collapseSteerEchoes(claudeTranscript.messages!.appended(path, 0).messages);
  assert.deepEqual(visible.filter((m) => m.role === "user").map((m) => [m.id, m.text]), [
    ["q1", "use the staging database"],
  ]);
  f.manager.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("a retired steer publishes the exact turn that is its receipt, and a reset forgets it", async () => {
  const records: TranscriptMessage[] = [
    // The same words, written just before the steer: never its receipt, never labelled.
    { id: "earlier", role: "user", text: "same words", tools: [], ts: Date.now() },
  ];
  const f = steeringFixture("receipt-published", { messagesFor: () => fakeTranscript(records) });
  const row = f.manager.submit(f.id, "same words").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, row.id, row.revision, "steer"));
  await until(() => f.registry.getSession(f.id)?.steeredTurns?.length === 1, "the steer");
  await tick(30);
  assert.equal(f.registry.getSession(f.id)?.steerReceipts, undefined, "the earlier turn is not a receipt");
  records.push({ id: "later", role: "user", text: "same words", tools: [], ts: Date.now() });
  await until(() => f.registry.getSession(f.id)?.steeredTurns === undefined, "the receipt");
  assert.deepEqual(
    f.registry.getSession(f.id)?.steerReceipts?.map((r) => [r.steerId, r.messageId]),
    [[row.id, "later"]],
  );
  // The turn ending keeps the receipt, so its label is still owed.
  idle(f.registry, f.id);
  assert.equal(f.registry.getSession(f.id)?.steerReceipts?.length, 1);
  f.registry.clearPendingTurns("steering:receipt-published");
  assert.equal(f.registry.getSession(f.id)?.steerReceipts, undefined);
  f.manager.stop();
});

test("a turn that ends before the next scan still records the steer it read", async () => {
  const records: TranscriptMessage[] = [];
  // A poll far longer than the test: only the read at turn end can find this receipt.
  const f = steeringFixture("receipt-at-idle", {
    messagesFor: () => fakeTranscript(records),
    steerReceiptPollMs: 60_000,
  });
  const row = f.manager.submit(f.id, "read then finish").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, row.id, row.revision, "steer"));
  await until(() => f.registry.getSession(f.id)?.steeredTurns?.length === 1, "the steer");
  records.push({ id: "read-then-idle", role: "user", text: "read then finish", tools: [], ts: Date.now() });
  idle(f.registry, f.id);
  const session = f.registry.getSession(f.id)!;
  assert.equal(session.steeredTurns, undefined);
  assert.deepEqual(session.steerReceipts?.map((r) => [r.steerId, r.messageId]), [[row.id, "read-then-idle"]]);
  f.manager.stop();
});

test("only the steer the transcript shows is retired; the other keeps waiting", async () => {
  const records: TranscriptMessage[] = [];
  const f = steeringFixture("receipt-partial", { messagesFor: () => fakeTranscript(records) });
  const first = f.manager.submit(f.id, "first steer").pendingTurn!;
  const second = f.manager.submit(f.id, "second steer").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, first.id, first.revision, "steer"));
  assert.ok(f.manager.expedite(f.id, second.id, second.revision, "steer"));
  await until(() => f.registry.getSession(f.id)?.steeredTurns?.length === 2, "both steers");
  records.push({ id: "read-second", role: "user", text: "second steer", tools: [], ts: Date.now() });
  await until(() => f.registry.getSession(f.id)?.steeredTurns?.length === 1, "one receipt");
  assert.deepEqual(f.registry.getSession(f.id)?.steeredTurns?.map((t) => t.text), ["first steer"]);
  f.manager.stop();
});

test("two steers with the same words are not both retired by one transcript turn", async () => {
  const records: TranscriptMessage[] = [];
  const f = steeringFixture("receipt-twins", { messagesFor: () => fakeTranscript(records) });
  const first = f.manager.submit(f.id, "check again").pendingTurn!;
  const second = f.manager.submit(f.id, "check again").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, first.id, first.revision, "steer"));
  assert.ok(f.manager.expedite(f.id, second.id, second.revision, "steer"));
  await until(() => f.registry.getSession(f.id)?.steeredTurns?.length === 2, "both steers");
  records.push({ id: "read-1", role: "user", text: "check again", tools: [], ts: Date.now() });
  await until(() => f.registry.getSession(f.id)?.steeredTurns?.length === 1, "one receipt");
  await tick(30);
  assert.deepEqual(f.registry.getSession(f.id)?.steeredTurns?.map((t) => t.id), [second.id]);
  records.push({ id: "read-2", role: "user", text: "check again", tools: [], ts: Date.now() });
  await until(() => f.registry.getSession(f.id)?.steeredTurns === undefined, "the second receipt");
  f.manager.stop();
});

test("a steer read while its send is in flight is found behind an advanced scan", async () => {
  const records: TranscriptMessage[] = [];
  let steers = 0;
  const f = steeringFixture("receipt-rewind", {
    messagesFor: () => fakeTranscript(records),
    beforeSteer: async () => {
      steers += 1;
      if (steers !== 2) return;
      // The agent reads the second steer before the driver acknowledges it, and the scan
      // still running for the first steer reads past that line meanwhile.
      records.push({ id: "read-second", role: "user", text: "second, read early", tools: [], ts: Date.now() });
      records.push({ id: "assistant-2", role: "assistant", text: "on it", tools: [], ts: Date.now() });
      await tick(40);
    },
  });
  const recorded = new Set<string>();
  f.registry.subscribe((event) => {
    if (event.type !== "session_upsert") return;
    for (const turn of event.session.steeredTurns ?? []) recorded.add(turn.text);
  });
  const first = f.manager.submit(f.id, "first, never read").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, first.id, first.revision, "steer"));
  await until(() => f.registry.getSession(f.id)?.steeredTurns?.length === 1, "the first steer");
  const second = f.manager.submit(f.id, "second, read early").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, second.id, second.revision, "steer"));
  await until(() => f.sends.length === 2, "the second steer's acceptance");
  // Recorded once the driver acknowledged it, then retired off the line written before that.
  await until(
    () => recorded.has("second, read early") &&
      f.registry.getSession(f.id)?.steeredTurns?.map((t) => t.text).join() === "first, never read",
    "the early receipt",
  );
  assert.equal(f.registry.getSession(f.id)?.state, "working");
  f.manager.stop();
});

test("a steer waiting to be read never holds the outbox", async () => {
  const f = steeringFixture("non-blocking");
  const first = f.manager.submit(f.id, "first correction").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, first.id, first.revision, "steer"));
  await until(() => f.registry.getSession(f.id)?.steeredTurns?.length === 1, "the first steer");
  // A later message can still be steered, and the one after it still waits for the next
  // turn: the unread steer is not an outbox row, so no drain gate can see it.
  const second = f.manager.submit(f.id, "second correction").pendingTurn!;
  const later = f.manager.submit(f.id, "after the turn").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, second.id, second.revision, "steer"));
  await until(() => f.sends.length === 2, "the second steer");
  assert.deepEqual(
    f.registry.getSession(f.id)?.steeredTurns?.map((t) => t.text),
    ["first correction", "second correction"],
  );
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns.map((t) => t.id), [later.id]);
  idle(f.registry, f.id);
  await until(() => f.sends.length === 3, "the next turn");
  assert.equal(f.sends[2], "after the turn");
  f.manager.stop();
});

test("a session that exits forgets the steers it never read", async () => {
  const f = steeringFixture("exit-steer");
  const row = f.manager.submit(f.id, "never read").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, row.id, row.revision, "steer"));
  await until(() => f.registry.getSession(f.id)?.steeredTurns?.length === 1, "the steer");
  f.registry.applyDriverEvent(f.id, { kind: "exited", reason: "done", resumable: false });
  assert.equal(f.registry.getSession(f.id)?.steeredTurns, undefined);
  f.manager.stop();
});

test("a message delivered as a new turn is never tracked as steered", async () => {
  const f = steeringFixture("started");
  idle(f.registry, f.id);
  f.manager.submit(f.id, "fresh turn");
  await until(() => f.sends.length === 1, "the new turn");
  assert.equal(f.registry.getSession(f.id)?.steeredTurns, undefined);
  f.manager.stop();
});

test("a reset forgets steers the discarded conversation accepted", async () => {
  const f = steeringFixture("reset-steer");
  const row = f.manager.submit(f.id, "forget me").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, row.id, row.revision, "steer"));
  await until(() => f.registry.getSession(f.id)?.steeredTurns?.length === 1, "the steer");
  f.registry.clearPendingTurns(`steering:reset-steer`);
  assert.equal(f.registry.getSession(f.id)?.steeredTurns, undefined);
  f.manager.stop();
});

test("interrupt and deliver preserves the other queued messages and stale actions cannot replay it", async () => {
  const f = steeringFixture("interrupt");
  const other = f.manager.submit(f.id, "later").pendingTurn!;
  const urgent = f.manager.submit(f.id, "change course").pendingTurn!;
  assert.equal(f.manager.expedite(f.id, urgent.id, urgent.revision + 1, "interrupt"), false);
  assert.equal(f.manager.expedite(f.id, urgent.id, urgent.revision, "interrupt"), true);
  await until(() => f.sends.length === 1, "interruption delivery");
  assert.equal(f.interrupts(), 1);
  assert.deepEqual(f.sends, ["change course"]);
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns.map(t => t.id), [other.id]);
  assert.equal(f.manager.expedite(f.id, urgent.id, urgent.revision, "interrupt"), false);
  f.manager.stop();
});

test("an unconfirmed interrupt times out without sending and is not attempted again", async () => {
  const f = steeringFixture("timeout", { interruptFails: true, interruptTimeoutMs: 10 });
  const row = f.manager.submit(f.id, "do not lose me").pendingTurn!;
  assert.equal(f.manager.expedite(f.id, row.id, row.revision, "interrupt"), true);
  await until(() => !!f.registry.getSession(f.id)?.pendingTurns[0]?.lastError, "watchdog");
  working(f.registry, f.id);
  await tick(20);
  assert.equal(f.interrupts(), 1);
  assert.deepEqual(f.sends, []);
  assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.state, "queued");
  f.manager.stop();
});

test("every message steers at one minute despite continued output, and survives manager restart", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  const f = steeringFixture("deadline-restart");
  const row = f.manager.submit(f.id, "timed correction").pendingTurn!;
  // Nothing about the escalation is chosen or written: it is derived from the enqueue time,
  // which is what lets a restarted daemon arrive at the same instant.
  assert.equal(row.deliveryMode, "after-turn");
  assert.equal(row.deadlineAt, null);
  assert.equal(row.createdAt, 100000);
  t.mock.timers.tick(59000);
  working(f.registry, f.id);
  assert.deepEqual(f.sends, []);
  f.manager.stop();
  const resumed = new PendingTurnManager(f.registry, {
    ...unexpectedActiveSdkDelivery,
    sendWhenIdle: async () => "started",
    send: async (_id, turn, guard) => {
      assert.equal(guard?.(), null);
      f.sends.push(turn.text);
      return "steered";
    },
  }, { idleSettleMs: 0 });
  resumed.start();
  t.mock.timers.tick(1000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.sends, ["timed correction"]);
  t.mock.timers.tick(120000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.sends.length, 1);
  resumed.stop();
});

test("a deadline never answers a blocking review and resumes when the review is resolved", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 200000 });
  const f = steeringFixture("deadline-review");
  f.manager.submit(f.id, "do not answer the menu");
  f.registry.applyDriverEvent(f.id, { kind: "request", request: {
    id: "deadline-ask", kind: "permission", prompt: "Allow this?", options: [{ number: 1, label: "Yes" }],
  } });
  t.mock.timers.tick(65000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.sends, []);
  f.registry.applyDriverEvent(f.id, { kind: "request_resolved", requestId: "deadline-ask" });
  working(f.registry, f.id);
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.sends, ["do not answer the menu"]);
  f.manager.stop();
});

test("a message a steer could not deliver interrupts at three minutes and keeps the other rows", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 300000 });
  // Steering is refused for as long as the gate is held, which is what a driver that has
  // stopped answering looks like from here. The second stage is the whole point of the
  // policy: the one-minute steer is not a guarantee that the message arrived.
  let allowSteer = false;
  const f = steeringFixture("deadline-interrupt", { beforeSteer: async () => {
    if (!allowSteer) throw new Error("the driver refused this steer");
  } });
  f.manager.submit(f.id, "interrupt if still unsent");
  f.manager.submit(f.id, "queued behind it");
  t.mock.timers.tick(60000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.sends, [], "the steer did not reach the agent");
  assert.equal(f.interrupts(), 0);
  t.mock.timers.tick(119999);
  assert.equal(f.interrupts(), 0, "three minutes from the enqueue, not from the failed steer");
  allowSteer = true;
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.interrupts(), 1);
  assert.deepEqual(f.sends, ["interrupt if still unsent"]);
  assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.text, "queued behind it");
  f.manager.stop();
});

test("an immediate steer does not wait behind a future deadline", async () => {
  const f = steeringFixture("future-before-now");
  f.manager.submit(f.id, "wait one minute");
  const now = f.manager.submit(f.id, "correct this now").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, now.id, now.revision, "steer"));
  await until(() => f.sends.length === 1, "immediate correction");
  assert.deepEqual(f.sends, ["correct this now"]);
  assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.text, "wait one minute");
  f.manager.stop();
});

test("an explicit correction still wins if the active turn ends before its timer fires", async () => {
  const f = steeringFixture("idle-before-steer");
  f.manager.submit(f.id, "intentional next-turn work");
  const urgent = f.manager.submit(f.id, "urgent correction").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, urgent.id, urgent.revision, "steer"));
  idle(f.registry, f.id);
  await until(() => f.sends.length === 1, "correction as a new turn");
  assert.deepEqual(f.sends, ["urgent correction"]);
  assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.text, "intentional next-turn work");
  f.manager.stop();
});

test("a steer queued beside a newly started turn does not depend on another driver event", async () => {
  const f = steeringFixture("follow-idle-start");
  idle(f.registry, f.id);
  const start = f.manager.submit(f.id, "start work").pendingTurn!;
  const also = f.manager.submit(f.id, "also consider this").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, start.id, start.revision, "steer"));
  assert.ok(f.manager.expedite(f.id, also.id, also.revision, "steer"));
  await until(() => f.sends.length === 2, "both corrections");
  assert.deepEqual(f.sends, ["start work", "also consider this"]);
  f.manager.stop();
});

test("a review opening before steering acceptance leaves the message unsent", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = steeringFixture("review-before-acceptance", { beforeSteer: () => gate });
  const row = f.manager.submit(f.id, "do not answer the review").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, row.id, row.revision, "steer"));
  await until(() => f.registry.getSession(f.id)?.pendingTurns[0]?.state === "sending", "claim");
  f.registry.applyDriverEvent(f.id, { kind: "request", request: {
    id: "new-review", kind: "permission", prompt: "Allow this?", options: [{ number: 1, label: "Yes" }],
  } });
  release();
  await until(() => f.registry.getSession(f.id)?.pendingTurns[0]?.state === "queued", "refusal");
  assert.deepEqual(f.sends, []);
  f.manager.stop();
});

test("a timed steer refused by a newly opened review resumes automatically after resolution", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 400000 });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = steeringFixture("timed-review-before-acceptance", { beforeSteer: () => gate });
  t.after(() => f.manager.stop());
  f.manager.submit(f.id, "deliver after the review");
  t.mock.timers.tick(60000);
  assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.state, "sending");
  f.registry.applyDriverEvent(f.id, { kind: "request", request: {
    id: "timed-review", kind: "permission", prompt: "Allow this?", options: [{ number: 1, label: "Yes" }],
  } });
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  const refused = f.registry.getSession(f.id)?.pendingTurns[0];
  assert.equal(refused?.state, "queued");
  assert.match(refused?.lastError ?? "", /opened a dialog/);
  assert.deepEqual(f.sends, []);
  t.mock.timers.tick(30000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.sends, [], "the unresolved review still blocks expired steering");

  f.registry.applyDriverEvent(f.id, { kind: "request_resolved", requestId: "timed-review" });
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.sends, ["deliver after the review"]);
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns, []);
  working(f.registry, f.id);
  t.mock.timers.tick(120000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.sends.length, 1, "accepted steering is never replayed");
});

test("a serialized interruption refused at live expiry leaves the replacement queued", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const f = steeringFixture("draining-interrupt", { beforeInterrupt: async () => { admitting = false; } });
  t.after(() => f.manager.stop());
  const row = f.manager.submit(f.id, "replacement").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, row.id, row.revision, "interrupt"));
  await until(() => !admitting && f.registry.getSession(f.id)?.pendingTurns[0]?.state === "queued", "the replacement to be released");
  assert.equal(f.interrupts(), 0);
  assert.deepEqual(f.sends, []);
  assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.id, row.id);
  assert.equal(listPendingTurns(row.noteKey)[0]?.interruptAttemptedAt, null, "no interrupt was sent");
});

test("a serialized interruption that outlives its watchdog cannot stop a later turn", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = steeringFixture("expired-guard", { beforeInterrupt: () => gate, interruptTimeoutMs: 10 });
  const row = f.manager.submit(f.id, "replacement").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, row.id, row.revision, "interrupt"));
  await until(() => !!f.registry.getSession(f.id)?.pendingTurns[0]?.lastError, "watchdog");
  release();
  await tick();
  assert.equal(f.interrupts(), 0);
  assert.deepEqual(f.sends, []);
  f.manager.stop();
});

test("a terminal, which cannot steer, interrupts its turn three minutes after the message was queued", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 600000 });
  const registry = new Registry();
  const name = "terminal-timed-interrupt";
  registry.applyDiscovery([discovered(name)]);
  stopHook(registry, name);
  userPromptHook(registry, name);
  const session = registry.snapshot().sessions[0]!;
  const injected: string[] = [];
  let interrupted = false;
  const manager = new PendingTurnManager(registry, { ...unexpectedActiveSdkDelivery, sendWhenIdle: async () => "started" }, {
    idleSettleMs: 0, interruptTimeoutMs: 1000,
    interruptPane: async () => { interrupted = true; return { ok: true }; },
    inject: async (_session, text) => {
      injected.push(text);
      userPromptHook(registry, name);
      return { ok: true, pasted: true, submitVerified: true };
    },
  });
  manager.start();
  manager.submit(session.id, "a terminal correction");
  // The one-minute stage belongs to harnesses with a native mid-turn input path. A terminal
  // has none, so its message waits out the full three minutes rather than being typed into a
  // running TUI, and nothing here needed an event from the silent pane to notice.
  t.mock.timers.tick(179999);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(interrupted, false);
  assert.deepEqual(injected, []);
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(interrupted, true);
  assert.deepEqual(injected, [], "a successful keypress is not an idle acknowledgement");
  stopHook(registry, name);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(injected, ["a terminal correction"]);
  manager.stop();
});

test("terminal interruption waits for observed idle and then for verified pickup", async () => {
  const registry = new Registry();
  const name = "terminal-interrupt-delivery";
  registry.applyDiscovery([discovered(name)]);
  stopHook(registry, name);
  userPromptHook(registry, name);
  const session = registry.snapshot().sessions[0]!;
  const injected: string[] = [];
  let interrupted = false;
  const manager = new PendingTurnManager(registry, { ...unexpectedActiveSdkDelivery, sendWhenIdle: async () => "started" }, {
    idleSettleMs: 0, interruptTimeoutMs: 1000,
    interruptPane: async () => { interrupted = true; return { ok: true }; },
    inject: async (_session, text, _deps, beforeWrite) => {
      assert.equal(beforeWrite?.(), null);
      injected.push(text);
      userPromptHook(registry, name);
      return { ok: true, pasted: true, submitVerified: true };
    },
  });
  manager.start();
  const other = manager.submit(session.id, "for later").pendingTurn!;
  const urgent = manager.submit(session.id, "terminal replacement").pendingTurn!;
  assert.ok(manager.expedite(session.id, urgent.id, urgent.revision, "interrupt"));
  await until(() => interrupted, "terminal Escape");
  assert.deepEqual(injected, [], "a successful keypress is not an idle acknowledgement");
  stopHook(registry, name);
  await until(() => injected.length === 1, "replacement pickup");
  assert.deepEqual(injected, ["terminal replacement"]);
  assert.deepEqual(registry.getSession(session.id)?.pendingTurns.map(turn => turn.id), [other.id]);
  manager.stop();
});

test("ordinary Stop cancels an unsent interrupt-and-deliver replacement", async () => {
  const f = steeringFixture("stop-replacement", { interruptFails: true });
  f.manager.submit(f.id, "later");
  const replacement = f.manager.submit(f.id, "do not restart stopped work").pendingTurn!;
  assert.ok(f.manager.expedite(f.id, replacement.id, replacement.revision, "interrupt"));
  await until(() => f.interrupts() === 1, "interrupt request");
  const supervisor = {
    interrupt: async () => {
      idle(f.registry, f.id);
      await tick(20);
      return "interrupted" as const;
    },
  } as unknown as import("../src/server/sdk/supervisor.ts").SdkSupervisor;
  const stopped = await interruptSession(f.registry.getSession(f.id)!, supervisor, f.manager);
  assert.equal(stopped.droppedQueued, 2);
  await tick(20);
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.registry.getSession(f.id)?.pendingTurns, []);
  f.manager.stop();
});

test("a refused normal Stop releases its hold so an unsent steer can still arrive", async () => {
  const f = steeringFixture("refused-normal-stop");
  let queued!: import("../src/shared/types.ts").PendingTurn;
  const supervisor = {
    interrupt: async () => {
      queued = f.manager.submit(f.id, "keep this correction").pendingTurn!;
      assert.equal(f.manager.expedite(f.id, queued.id, queued.revision, "steer"), false,
        "the pending stop holds every delivery, the explicit ones included");
      await tick(20);
      assert.deepEqual(f.sends, [], "no timed delivery can race the stop request");
      throw new Error("interruption refused");
    },
  } as unknown as import("../src/server/sdk/supervisor.ts").SdkSupervisor;
  const stopped = await interruptSession(f.registry.getSession(f.id)!, supervisor, f.manager);
  assert.equal(stopped.ok, false);
  assert.ok(f.manager.expedite(f.id, queued.id, queued.revision, "steer"), "the hold is gone");
  await until(() => f.sends.length === 1, "resumed steering");
  assert.deepEqual(f.sends, ["keep this correction"]);
  f.manager.stop();
});
for (const { state, startOffset } of [
  { state: "working", startOffset: 300 },
  { state: "idle", startOffset: 300 },
  { state: "during-injection", startOffset: 300 },
  // Idle prevents the working-state fallback from masking an exclusive passive comparison.
  { state: "idle", startOffset: 0 },
] as const) {
  const timing = startOffset === 0 ? "exactly at the write boundary" : "after the write within the same second";
  test(`Codex passive ${state} confirms a turn that started ${timing}`, async (t) => {
    const { parseRolloutActivity } = await import("../src/server/harness/codex/rollout.ts");
    const registry = new Registry();
    const name = `codex-fast-${state}-${startOffset}`;
    const key = `agent:${name}`;
    const terminal = {
      ...discovered(name), agent: "codex" as const, agentSessionId: key,
      transcriptPath: `/tmp/${name}.jsonl`,
    };
    // Deliberately fractional: Codex's payload timestamps round this turn's start
    // BELOW the delivery boundary. The record timestamp retains its true ordering.
    const second = Math.floor(Date.now() / 1000) * 1000;
    const boundary = second + 200;
    let now = boundary;
    const observe = (lines: string[]) => {
      registry.applyPassiveActivity(registry.getSession(terminal.syntheticId)!, parseRolloutActivity(lines));
      registry.applyDiscovery([terminal]);
    };
    const marker = (type: string, at: number, turn: string) => JSON.stringify({
      type: "event_msg", timestamp: new Date(at).toISOString(),
      payload: { type, turn_id: turn, started_at: second / 1000,
        ...(type === "task_complete" ? { completed_at: Math.floor(at / 1000) } : {}) },
    });
    registry.applyDiscovery([terminal]);
    observe([marker("task_complete", second - 1000, "old")]);
    const started = marker("task_started", boundary + startOffset, "new");
    const completed = marker("task_complete", second + 800, "new");
    const injected: string[] = [];
    const manager = new PendingTurnManager(registry, { ...unexpectedActiveSdkDelivery, sendWhenIdle: async () => "started" }, {
      now: () => now, idleSettleMs: 0, pickupTimeoutMs: 100,
      inject: async (_session, text, _deps, beforeWrite) => {
        assert.equal(beforeWrite?.(), null);
        injected.push(text);
        if (state === "during-injection" && injected.length === 1) {
          now = second + 900;
          observe([started, completed]);
        }
        return { ok: true, pasted: true, submitVerified: false };
      },
    });
    t.after(() => manager.stop());
    manager.start();
    manager.submit(terminal.syntheticId, "first fast turn");
    manager.submit(terminal.syntheticId, "second queued turn");
    await until(() => injected.length >= 1, "first injection");
    if (state === "during-injection") {
      await until(() => injected.length === 2, "FIFO after completion during injection");
      assert.deepEqual(injected, ["first fast turn", "second queued turn"]);
      return;
    }
    assert.equal(listPendingTurns(key)[0]?.state, "sending");

    // Even one millisecond before the write is too old, despite a newer completion.
    observe([marker("task_started", boundary - 1, "old"), marker("task_complete", second + 300, "old")]);
    assert.equal(listPendingTurns(key)[0]?.state, "sending", "a pre-boundary start is not pickup");

    now = second + 900;
    observe(state === "idle" ? [started, completed] : [started]);
    assert.deepEqual(listPendingTurns(key).map(row => row.text), ["second queued turn"],
      "pickup survives a whole fast turn between reads as well as same-second working evidence");
    if (state === "working") {
      await tick();
      assert.deepEqual(injected, ["first fast turn"], "FIFO stays closed while the turn runs");
      observe([started, completed]);
    }
    await until(() => injected.length === 2, "FIFO delivery after fast completion");
    assert.deepEqual(injected, ["first fast turn", "second queued turn"]);
  });
}

// ---- one Goal revision per human SDK follow-up ----
//
// A follow-up reaches the Goal by two doors: the outbox's acknowledgement and the agent's
// prompt-hook echo of the same text. Exactly one of them may open a revision, whichever order
// they arrive in and whichever of them fails.

type HookEvent = Parameters<InstanceType<typeof Registry>["applyHook"]>[0];

function sdkEcho(registry: InstanceType<typeof Registry>, key: string, name: string, prompt: string): void {
  registry.applyHook({
    agent: "claude",
    event: "UserPromptSubmit",
    sessionId: key,
    cwd: `/repo/${name}`,
    transcriptPath: null,
    env: {},
    prompt,
  } as HookEvent);
}

function turnDone(registry: InstanceType<typeof Registry>, id: string): void {
  registry.applyDriverEvent(id, { kind: "turn_done", usage: null });
}

/** An idle SDK session whose driver runs `onSend` at its acceptance boundary. */
function echoFixture(
  name: string,
  onSend: (f: { registry: InstanceType<typeof Registry>; key: string; text: string }) => "started" | null,
) {
  const registry = new Registry();
  const id = `sdk:${name}`;
  const key = `conversation:${name}`;
  registry.registerSdkSession({ id, agent: "claude", name, cwd: `/repo/${name}`, agentSessionId: key });
  const calls: string[] = [];
  const manager = new PendingTurnManager(
    registry,
    {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async (_id, turn, beforeSend) => {
        calls.push(turn.text);
        const blocker = beforeSend?.();
        if (blocker) throw new Error(blocker);
        return onSend({ registry, key, text: turn.text });
      },
    },
    { idleSettleMs: 0, pickupTimeoutMs: 15 },
  );
  manager.start();
  working(registry, id);
  turnDone(registry, id);
  return { registry, manager, id, key, calls };
}

for (const order of ["before", "after"] as const) {
  test(`a delivered SDK follow-up echoed ${order} its acknowledgement opens one revision`, async () => {
    const text = `follow up echoed ${order}`;
    const f = echoFixture(`echo-${order}`, ({ registry, key }) => {
      if (order === "before") sdkEcho(registry, key, `echo-${order}`, text);
      return "started";
    });
    f.manager.submit(f.id, text);
    await until(() => f.registry.getSession(f.id)?.pendingTurns.length === 0, "delivery");
    if (order === "after") sdkEcho(f.registry, f.key, `echo-${order}`, text);
    assert.equal(f.registry.getGoal(f.id)?.promptRevision, 1);
    assert.equal(f.registry.getGoal(f.id)?.prompt, text);
    f.manager.stop();
  });
}

test("an early echo whose turn completes before the SDK acknowledgement opens one revision", async () => {
  const name = "echo-turn-ends-first";
  const text = "a quick follow-up the agent finishes before the ack";
  const f = echoFixture(name, ({ registry, key }) => {
    sdkEcho(registry, key, name, text);
    working(registry, `sdk:${name}`);
    turnDone(registry, `sdk:${name}`);
    return "started";
  });
  f.manager.submit(f.id, text);
  await until(() => f.registry.getSession(f.id)?.pendingTurns.length === 0, "delivery");
  assert.equal(f.registry.getGoal(f.id)?.promptRevision, 1);
  f.manager.stop();
});

test("an early echo followed by a refused SDK acknowledgement opens one revision", async () => {
  const text = "early echo then refusal";
  let echoed = false;
  const f = echoFixture("echo-refused", ({ registry, key }) => {
    if (!echoed) sdkEcho(registry, key, "echo-refused", text);
    echoed = true;
    return null;
  });
  f.manager.submit(f.id, text);
  await until(() => f.registry.getSession(f.id)?.pendingTurns[0]?.state === "queued"
    && f.calls.length > 0, "the refusal");
  assert.equal(f.registry.getGoal(f.id)?.promptRevision, 1);
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("an early echo followed by an uncertain SDK acknowledgement opens one revision", async () => {
  const text = "early echo then uncertainty";
  const f = echoFixture("echo-uncertain", ({ registry, key }) => {
    sdkEcho(registry, key, "echo-uncertain", text);
    throw new Error("receipt lost after the boundary");
  });
  f.manager.submit(f.id, text);
  await until(() => f.registry.getSession(f.id)?.pendingTurns[0]?.state === "uncertain", "uncertainty");
  assert.equal(f.registry.getGoal(f.id)?.promptRevision, 1);
  f.manager.stop();
  clearPendingTurns(f.key);
});

for (const failure of ["throws", "returns null"] as const) {
  test(`an early echo whose capture ${failure} is recorded by the acknowledgement, once`, async (t) => {
    const text = `early echo whose capture ${failure}`;
    const name = `echo-capture-${failure === "throws" ? "throws" : "null"}`;
    let hookFailed = false;
    const f = echoFixture(name, ({ registry, key }) => {
      const original = Registry.prototype.captureAcceptedPrompt;
      const mock = t.mock.method(registry, "captureAcceptedPrompt", function (
        this: InstanceType<typeof Registry>,
        ...args: Parameters<typeof original>
      ) {
        if (!hookFailed) {
          hookFailed = true;
          if (failure === "throws") throw new Error("goal write failed");
          return null;
        }
        return original.apply(this, args);
      });
      try {
        sdkEcho(registry, key, name, text);
      } catch {
        /* the hook's own capture threw; the acknowledgement records the turn */
      }
      assert.equal(mock.mock.callCount(), 1);
      return "started";
    });
    f.manager.submit(f.id, text);
    await until(() => f.registry.getSession(f.id)?.pendingTurns.length === 0, "delivery");
    assert.ok(hookFailed);
    assert.equal(f.registry.getGoal(f.id)?.promptRevision, 1);
    assert.equal(f.registry.getGoal(f.id)?.prompt, text);
    f.manager.stop();
  });
}

for (const failure of ["throws", "returns null"] as const) {
  test(`an acknowledgement whose capture ${failure} leaves the turn for its echo, once`, async (t) => {
    const text = `acknowledged capture ${failure}`;
    const name = `echo-ack-${failure === "throws" ? "throws" : "null"}`;
    const f = echoFixture(name, () => "started");
    const original = Registry.prototype.captureAcceptedPrompt;
    let ackFailed = false;
    t.mock.method(f.registry, "captureAcceptedPrompt", function (
      this: InstanceType<typeof Registry>,
      ...args: Parameters<typeof original>
    ) {
      if (!ackFailed) {
        ackFailed = true;
        if (failure === "throws") throw new Error("goal write failed");
        return null;
      }
      return original.apply(this, args);
    });
    f.manager.submit(f.id, text);
    await until(() => f.registry.getSession(f.id)?.pendingTurns.length === 0, "delivery");
    assert.ok(ackFailed, "the acknowledgement's capture was the one that failed");
    assert.equal(f.registry.getGoal(f.id), null, "nothing recorded yet");
    sdkEcho(f.registry, f.key, name, text);
    assert.equal(f.registry.getGoal(f.id)?.promptRevision, 1);
    assert.equal(f.registry.getGoal(f.id)?.prompt, text);
    f.manager.stop();
  });
}

test("a refused SDK send with no echo captures nothing and leaves no expectation", async () => {
  const text = "refused and never echoed";
  const f = echoFixture("echo-none-refused", () => null);
  f.manager.submit(f.id, text);
  await until(() => f.calls.length > 0
    && f.registry.getSession(f.id)?.pendingTurns[0]?.state === "queued", "the refusal");
  assert.equal(f.registry.getGoal(f.id), null);
  assert.equal(claimHumanEcho(f.id, f.key, text).kind, "none");
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("an identical retype after an unechoed SDK follow-up is its own revision", async () => {
  const text = "say it again";
  const f = echoFixture("echo-retype", () => "started");
  f.manager.submit(f.id, text);
  await until(() => f.registry.getSession(f.id)?.pendingTurns.length === 0, "the first send");
  assert.equal(f.registry.getGoal(f.id)?.promptRevision, 1);
  working(f.registry, f.id);
  turnDone(f.registry, f.id);
  f.manager.submit(f.id, text);
  await until(() => f.calls.length === 2
    && f.registry.getSession(f.id)?.pendingTurns.length === 0, "the retype");
  assert.equal(f.registry.getGoal(f.id)?.promptRevision, 2, "one revision per send");
  f.manager.stop();
});

test("a steered SDK follow-up echoed after the running turn ends opens one revision", async (t) => {
  const name = "echo-steered";
  const text = "fold this into the next turn";
  const f = steeringFixture(name);
  const key = `steering:${name}`;
  const row = f.manager.submit(f.id, text).pendingTurn!;
  assert.ok(f.manager.expedite(f.id, row.id, row.revision, "steer"));
  await until(() => f.sends.length === 1, "the steer");
  assert.equal(f.registry.getGoal(f.id)?.promptRevision, 1, "the acknowledgement captured it");
  const capture = t.mock.method(f.registry, "captureAcceptedPrompt");

  // The running turn ends, and only then does Claude dequeue the follow-up and echo it.
  turnDone(f.registry, f.id);
  assert.equal(claimHumanEcho(f.id, key, "not this text").kind, "none");
  sdkEcho(f.registry, key, name, text);
  assert.equal(capture.mock.callCount(), 0, "the echo answered skip");
  assert.equal(f.registry.getGoal(f.id)?.promptRevision, 1);

  // The follow-up's own turn completes; a later hook-only arrival of the text is new input.
  working(f.registry, f.id);
  turnDone(f.registry, f.id);
  sdkEcho(f.registry, key, name, text);
  assert.equal(f.registry.getGoal(f.id)?.promptRevision, 2);
  f.manager.stop();
});

test("a steered follow-up's entry survives the turn it waited behind and expires with its own", async () => {
  const name = "echo-steered-expiry";
  const text = "queued behind the running turn";
  const f = steeringFixture(name);
  const key = `steering:${name}`;
  const row = f.manager.submit(f.id, text).pendingTurn!;
  assert.ok(f.manager.expedite(f.id, row.id, row.revision, "steer"));
  await until(() => f.sends.length === 1, "the steer");
  turnDone(f.registry, f.id);
  working(f.registry, f.id);
  turnDone(f.registry, f.id);
  assert.equal(claimHumanEcho(f.id, key, text).kind, "none", "its own turn completed");
  f.manager.stop();
});

test("with no turn end, a captured SDK follow-up stops absorbing echoes once it ages out", async (t) => {
  const name = "echo-aged";
  const text = "an echo that never came";
  // Only Date is mocked: the manager's default clock and the registry's hook clock both read
  // it, while the polling below still runs on real timers.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = echoFixture(name, () => "started");
  f.manager.submit(f.id, text);
  await until(() => f.registry.getSession(f.id)?.pendingTurns.length === 0, "delivery");
  assert.equal(f.registry.getGoal(f.id)?.promptRevision, 1);
  t.mock.timers.tick(HUMAN_ECHO_TTL_MS + 1);
  sdkEcho(f.registry, f.key, name, text);
  assert.equal(f.registry.getGoal(f.id)?.promptRevision, 2, "a hook-only arrival is captured");
  f.manager.stop();
});

test("a woken session's queued message waits until its task is bound, then is delivered once", async () => {
  // A hibernated task's woken driver has not yet shown it reopened the task's conversation
  // (`SdkSupervisor.holdsDelivery`): rows stay queued without a single attempt, so nothing is
  // retried in a loop, and the binding's `session_upsert` releases them.
  let held = true;
  const registry = new Registry();
  const id = "sdk:held-wake";
  registry.registerSdkSession({ id, agent: "claude", name: "held-wake", cwd: "/repo/held-wake", agentSessionId: "conversation:held-wake" });
  const calls: string[] = [];
  const manager = new PendingTurnManager(
    registry,
    {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async (_id, turn, beforeSend) => {
        calls.push(turn.text);
        const blocker = beforeSend?.();
        if (blocker) throw new Error(blocker);
        return "started";
      },
      holdsDelivery: () => held,
    },
    { idleSettleMs: 0, pickupTimeoutMs: 15 },
  );
  manager.start();
  idle(registry, id);
  manager.submit(id, "while it wakes");
  await tick(60);
  assert.deepEqual(calls, [], "nothing reaches a driver that has not reopened its conversation");
  assert.equal(registry.getSession(id)?.pendingTurns.length, 1, "the row stays queued");

  held = false;
  registry.emit("event", { type: "session_upsert", session: registry.getSession(id)! });
  await until(() => calls.length === 1, "delivery once the task is bound");
  await tick(60);
  assert.deepEqual(calls, ["while it wakes"], "delivered exactly once");
  manager.stop();
});

/** The operator's pause, as `PauseManager` publishes it onto the session. */
function pauseSession(registry: InstanceType<typeof Registry>, id: string, since: number): void {
  registry.setSessionPause(id, { reason: "operator", phase: "frozen", since, interrupted: null, stopped: true });
}

/** A resume, as `PauseManager.lift` writes it: the resume time first, then the cleared pause. */
function resumeSession(registry: InstanceType<typeof Registry>, id: string): void {
  registry.setSessionResumedAt(id, Date.now());
  registry.setSessionPause(id, null);
}

test("a message queued before a long pause waits through it, then steers one minute after the resume", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 700000 });
  const f = steeringFixture("pause-rebase-steer");
  const row = f.manager.submit(f.id, "queued before the pause").pendingTurn!;
  assert.equal(row.createdAt, 700000);
  pauseSession(f.registry, f.id, 700000);

  // Ten minutes paused: far past both the one-minute steer and the three-minute interrupt,
  // and nothing is attempted while the session is held.
  t.mock.timers.tick(600000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.sends, [], "nothing is steered into a paused session");
  assert.equal(f.interrupts(), 0, "nothing interrupts a paused session");
  assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.state, "queued");

  // Resumed mid-turn. Counted from its enqueue the row is nine minutes overdue for a steer and
  // seven for an interrupt; counted from the resume it gets the same quiet minute as a new one.
  resumeSession(f.registry, f.id);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.sends, [], "the resume does not steer the overdue message at once");
  assert.equal(f.interrupts(), 0, "the resume does not interrupt the turn it just thawed");
  t.mock.timers.tick(59999);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.sends, [], "still inside the minute after the resume");
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.sends, ["queued before the pause"], "steered exactly one minute after the resume");
  assert.equal(f.interrupts(), 0);
  f.manager.stop();
});

test("a message queued before a long pause interrupts three minutes after the resume, not at once", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 800000 });
  // Steering is refused throughout, so the second stage is the one under test.
  const f = steeringFixture("pause-rebase-interrupt", { beforeSteer: async () => {
    throw new Error("the driver refused this steer");
  } });
  f.manager.submit(f.id, "interrupt only after the resume's three minutes");
  pauseSession(f.registry, f.id, 800000);
  t.mock.timers.tick(600000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.interrupts(), 0);

  resumeSession(f.registry, f.id);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.interrupts(), 0, "the resume does not interrupt at once");
  t.mock.timers.tick(179999);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.interrupts(), 0, "three minutes from the resume, not from the enqueue");
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.interrupts(), 1, "interrupted exactly three minutes after the resume");
  f.manager.stop();
});

test("a daemon restart just after a resume keeps the held message's deadlines counted from the resume", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 900000 });
  const f = steeringFixture("pause-rebase-restart");
  f.manager.submit(f.id, "queued before the pause, delivered after a restart");
  pauseSession(f.registry, f.id, 900000);
  t.mock.timers.tick(600000);
  resumeSession(f.registry, f.id);
  // The daemon stops ten seconds after the resume. The registry the next manager reads holds the
  // resume time because `PauseManager` persisted it and hands it back on start.
  t.mock.timers.tick(10000);
  f.manager.stop();
  const restarted = new PendingTurnManager(f.registry, {
    ...unexpectedActiveSdkDelivery,
    sendWhenIdle: async () => null,
    send: async (_id, turn, guard) => {
      const blocked = guard?.();
      if (blocked) throw new Error(blocked);
      f.sends.push(turn.text);
      return "steered";
    },
  }, { idleSettleMs: 0 });
  restarted.start();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.sends, [], "the restart does not treat the held message as ten minutes overdue");
  t.mock.timers.tick(49999);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.sends, [], "still inside the minute after the resume");
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.sends, ["queued before the pause, delivered after a restart"], "steered one minute after the resume");
  restarted.stop();
});

test("a snoozed question's carry-on instruction is delivered as the daemon's words, not the operator's", async (t) => {
  const f = sdkFixture("snooze-instruction", async () => "started");
  const episode = scoutEpisode(f.registry, f.id);
  // Production wiring: daemon-typed text reaches the scout journal through this observer.
  observeInjections((sessionId, text, origin) => journalScoutPrompt(f.registry, sessionId, text, origin));
  t.after(() => observeInjections(null));
  const text = 'Your earlier request_input question "Which linter?" ended before the operator chose.';
  createPendingTurn({ id: `${SNOOZE_INSTRUCTION_TURN_PREFIX}review-1`, noteKey: f.key, text, now: 1 });
  f.registry.refreshPendingTurns(f.key);

  idle(f.registry, f.id);
  await settles(() => (f.registry.getSession(f.id)?.pendingTurns.length ?? 1) === 0);

  assert.deepEqual(f.calls, [text], "delivered once");
  assert.equal(f.registry.getGoal(f.id), null, "never captured as the operator's Goal");
  assert.equal(originOf(f.id, text), "harness", "attributed to the daemon in the conversation");
  const journaled = scoutPromptTurns(episode.taskId, episode.episodeId);
  assert.deepEqual(journaled.map((turn) => turn.origin), ["harness"], "journaled once, never as human");
  f.manager.stop();
  clearPendingTurns(f.key);
  clearScoutPromptContext(episode.taskId, episode.episodeId);
});

test("a daemon-written row whose attribution cannot be stored is refused before the driver sees it, and goes back to the queue", async (t) => {
  const f = sdkFixture("attribution-refused", async () => "started");
  // A declared wait that cannot record the delivery as Mission Control's (its store failed).
  t.after(onAutomatedDelivery(() => { throw new Error("store down"); }));
  const text = 'Your earlier request_input question "Which build?" ended before the operator chose.';
  createPendingTurn({ id: `${SNOOZE_INSTRUCTION_TURN_PREFIX}review-refused`, noteKey: f.key, text, now: 1 });
  f.registry.refreshPendingTurns(f.key);

  idle(f.registry, f.id);
  await settles(() => f.registry.getSession(f.id)?.pendingTurns[0]?.state === "queued"
    && f.registry.getSession(f.id)?.pendingTurns[0]?.lastError != null);

  assert.deepEqual(f.calls, [], "the driver was handed a delivery whose attribution was not stored");
  const row = f.registry.getSession(f.id)?.pendingTurns[0];
  assert.match(row?.lastError ?? "", /could not record this delivery/);
  assert.equal(originOf(f.id, text), undefined, "a refused delivery still claimed authorship");
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("an operator's row whose attribution cannot be stored is refused before the driver sees it, and goes back to the queue", async (t) => {
  const f = sdkFixture("person-attribution-refused", async () => "started");
  // A declared wait that cannot record these words as the operator's (its store failed).
  t.after(onPersonDelivery(() => { throw new Error("store down"); }));
  const text = "Check the release notes before you merge.";
  createPendingTurn({ id: "operator-refused", noteKey: f.key, text, now: 1 });
  f.registry.refreshPendingTurns(f.key);

  idle(f.registry, f.id);
  await settles(() => f.registry.getSession(f.id)?.pendingTurns[0]?.state === "queued"
    && f.registry.getSession(f.id)?.pendingTurns[0]?.lastError != null);

  assert.deepEqual(f.calls, [], "the driver was handed words whose attribution was not stored");
  assert.match(f.registry.getSession(f.id)?.pendingTurns[0]?.lastError ?? "", /could not record these words as a person's/);
  f.manager.stop();
  clearPendingTurns(f.key);
});

// ---- async-input: answers to filed questions are the daemon's words ----------------------

/** A settled `request_input` question, as the review manager leaves it before handing it on. */
function settledQuestion(id: string, sessionId: string, actor: "human" | "foreman" | "standing-approval", waitMode?: "message") {
  insertReview({
    id, sessionId, kind: "input", title: "Which linter?", body: "Which linter?", status: "pending",
    response: null, snoozable: true, ...(waitMode ? { waitMode } : {}), createdAt: 1, resolvedAt: null,
  });
  // A call-mode answer reaches the outbox only once its call has ended.
  if (!waitMode) markReviewWaitDetached(id, 1);
  updateReviewStatus(id, "answered", "Answered: eslint", 2, null, actor);
}

for (const actor of ["human", "foreman", "standing-approval"] as const) {
  test(`an answer to a filed question from ${actor} is delivered as the daemon's words: no Goal, no human echo (async-input)`, async (t) => {
    const f = sdkFixture(`filed-answer-${actor}`, async () => "started");
    const episode = scoutEpisode(f.registry, f.id);
    observeInjections((sessionId, text, origin) => journalScoutPrompt(f.registry, sessionId, text, origin));
    t.after(() => observeInjections(null));
    const reviewId = `filed-${actor}`;
    settledQuestion(reviewId, f.id, actor, "message");
    const text = `Mission Control review ${reviewId} was answered after its MCP wait ended. Answered: eslint (${actor})`;
    const queued = f.manager.submitReviewContinuation(reviewId, f.id, text);
    assert.equal(queued.ok, true);
    assert.equal(queued.ok && queued.pendingTurn?.id, `${MESSAGE_ANSWER_TURN_PREFIX}${reviewId}`);
    assert.ok(`${MESSAGE_ANSWER_TURN_PREFIX}${reviewId}`.startsWith("review-continuation:"), "resident pacing still reads it as review news");

    idle(f.registry, f.id);
    await settles(() => (f.registry.getSession(f.id)?.pendingTurns.length ?? 1) === 0);
    assert.deepEqual(f.calls, [text], "delivered once");
    assert.equal(f.registry.getGoal(f.id), null, "never captured as a Goal revision");
    assert.equal(originOf(f.id, text), "harness", "attributed to the daemon, not drawn as an operator turn");
    assert.equal(claimHumanEcho(f.id, f.key, text).kind, "none", "no human echo was expected");
    assert.deepEqual(scoutPromptTurns(episode.taskId, episode.episodeId).map((turn) => turn.origin), ["harness"]);
    f.manager.stop();
    clearPendingTurns(f.key);
    clearScoutPromptContext(episode.taskId, episode.episodeId);
  });
}

test("a call-mode answer that lost its call keeps operator authorship, as today (async-input)", async () => {
  const f = sdkFixture("call-answer", async () => "started");
  settledQuestion("call-human", f.id, "human");
  const text = "Mission Control review call-human was answered after its MCP wait ended. Answered: biome";
  const queued = f.manager.submitReviewContinuation("call-human", f.id, text);
  assert.equal(queued.ok && queued.pendingTurn?.id, "review-continuation:call-human");
  idle(f.registry, f.id);
  await settles(() => (f.registry.getSession(f.id)?.pendingTurns.length ?? 1) === 0);
  assert.deepEqual(f.calls, [text]);
  assert.notEqual(originOf(f.id, text), "harness", "the operator's answer stays theirs");
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("daemon authorship does not exempt a filed question's answer from the steer at 60 s (async-input)", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 900000 });
  const f = steeringFixture("filed-answer-steer");
  settledQuestion("filed-steer", f.id, "foreman", "message");
  const text = "Mission Control review filed-steer was answered. Answered: eslint";
  assert.equal(f.manager.submitReviewContinuation("filed-steer", f.id, text).ok, true);
  t.mock.timers.tick(59999);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(f.sends, [], "inside the quiet minute an operator message gets too");
  t.mock.timers.tick(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(f.sends, [text], "steered into the working turn at 60 s");
  assert.equal(f.registry.getGoal(f.id), null, "a steered answer is not a Goal revision either");
  assert.equal(originOf(f.id, text), "harness");
  f.manager.stop();
  clearPendingTurns(noteKeyFor(f.registry.getSession(f.id)!));
});

test("daemon authorship does not exempt a filed question's answer from the interrupt at 180 s (async-input)", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const f = steeringFixture("filed-answer-interrupt", { beforeSteer: async () => {
    throw new Error("the driver refused this steer");
  } });
  settledQuestion("filed-interrupt", f.id, "human", "message");
  assert.equal(f.manager.submitReviewContinuation("filed-interrupt", f.id, "Answered: eslint, interrupt").ok, true);
  t.mock.timers.tick(179999);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f.interrupts(), 0);
  t.mock.timers.tick(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f.interrupts(), 1, "interrupted at 180 s, like an operator message");
  f.manager.stop();
  clearPendingTurns(noteKeyFor(f.registry.getSession(f.id)!));
});

// Phase 2 exercises the same delivery owner with the new text and durable coalescing.
for (const count of [1, 5]) {
  test(`${count} self-contained answers wake once with daemon authorship and no Goal or human echo`, async (t) => {
    const { asyncInputAnswer } = await import("../src/shared/async-input.ts");
    const { wrapReviewEnvelope } = await import("../src/shared/review-message-envelope.ts");
    const f = sdkFixture(`self-contained-${count}`, async () => "started");
    const episode = scoutEpisode(f.registry, f.id);
    observeInjections((sessionId, text, origin) => journalScoutPrompt(f.registry, sessionId, text, origin));
    t.after(() => observeInjections(null));
    const ids: string[] = [];
    const texts: string[] = [];
    for (let i = 0; i < count; i++) {
      // Real review ids, so each answer carries the marker that lets the next one fold in.
      const id = crypto.randomUUID();
      ids.push(id);
      settledQuestion(id, f.id, "foreman", "message");
      const text = asyncInputAnswer({ id, sessionId: f.id, kind: "input", title: "Which?", body: `Question ${i}?`,
        status: "answered", response: "eslint", meanwhile: "Prepare the tests", createdAt: 1, resolvedAt: 2 });
      texts.push(text);
      assert.equal(f.manager.submitReviewContinuation(id, f.id, text).ok, true);
    }
    const combined = wrapReviewEnvelope("answer", ids, texts.join("\n\n---\n\n"));
    idle(f.registry, f.id);
    await settles(() => (f.registry.getSession(f.id)?.pendingTurns.length ?? 1) === 0);
    assert.deepEqual(f.calls, [combined]);
    assert.equal(f.registry.getGoal(f.id), null);
    assert.equal(originOf(f.id, combined), "harness");
    assert.equal(claimHumanEcho(f.id, f.key, combined).kind, "none");
    assert.deepEqual(scoutPromptTurns(episode.taskId, episode.episodeId).map((turn) => turn.origin), ["harness"]);
    f.manager.stop(); clearPendingTurns(f.key); clearScoutPromptContext(episode.taskId, episode.episodeId);
  });
}

for (const mode of ["steer", "interrupt"] as const) test(`coalescing preserves the first answer's ${mode} deadline`, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 2000000 });
  const { wrapReviewEnvelope } = await import("../src/shared/review-message-envelope.ts");
  const f = steeringFixture(`coalesced-${mode}`, mode === "interrupt" ? { beforeSteer: async () => { throw new Error("steer refused"); } } : {});
  // Real review ids, so the first answer carries the marker the second one folds into.
  const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
  settledQuestion(first, f.id, "human", "message");
  f.manager.submitReviewContinuation(first, f.id, "First answer");
  t.mock.timers.tick(30000);
  settledQuestion(second, f.id, "foreman", "message");
  f.manager.submitReviewContinuation(second, f.id, "Second answer");
  const deadline = mode === "steer" ? 60000 : 180000;
  t.mock.timers.tick(deadline - 30001);
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (mode === "steer") assert.deepEqual(f.sends, []);
  else assert.equal(f.interrupts(), 0);
  t.mock.timers.tick(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (mode === "steer") {
    assert.deepEqual(f.sends, [wrapReviewEnvelope("answer", [first, second], "First answer\n\n---\n\nSecond answer")]);
    assert.equal(f.registry.getGoal(f.id), null);
    assert.equal(originOf(f.id, f.sends[0]!), "harness");
  } else assert.equal(f.interrupts(), 1);
  f.manager.stop(); clearPendingTurns(noteKeyFor(f.registry.getSession(f.id)!));
});

test("answers to reviews whose ids the marker grammar refuses still fold into one plain message", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 2000000 });
  const f = steeringFixture("coalesced-synthetic");
  // Synthetic ids carry no marker (`formatReviewEnvelope` accepts only review-shaped ids), so
  // the second answer folds into the first as plain text rather than being queued apart.
  const [first, second] = ["first-steer", "second-steer"];
  settledQuestion(first, f.id, "human", "message");
  f.manager.submitReviewContinuation(first, f.id, "First answer");
  t.mock.timers.tick(30000);
  settledQuestion(second, f.id, "foreman", "message");
  f.manager.submitReviewContinuation(second, f.id, "Second answer");
  t.mock.timers.tick(30000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(f.sends, ["First answer\n\n---\n\nSecond answer"], "one plain message carries both answers");
  f.manager.stop(); clearPendingTurns(noteKeyFor(f.registry.getSession(f.id)!));
});

// ---- async-input answer cards: a marked row records its own delivery -----------------------

const deliveriesFor = (key: string) => openDb().prepare(
  "SELECT id, review_ids AS reviewIds, confirmed_at AS confirmedAt FROM session_review_deliveries WHERE note_key = ?",
).all(key) as Array<{ id: string; reviewIds: string; confirmedAt: number | null }>;

test("a marked answer reserves exactly one delivery before the send and confirms it on acceptance", async () => {
  let atSend: Array<{ confirmedAt: number | null }> | null = null;
  const f = sdkFixture("marked-answer", async () => {
    atSend = deliveriesFor(f.key);
    return "started";
  });
  const reviewId = crypto.randomUUID();
  settledQuestion(reviewId, f.id, "human", "message");
  const text = "Mission Control answer to question: Answered: eslint";
  assert.equal(f.manager.submitReviewContinuation(reviewId, f.id, text).ok, true);
  idle(f.registry, f.id);
  await settles(() => (f.registry.getSession(f.id)?.pendingTurns.length ?? 1) === 0);
  assert.equal(f.calls.length, 1);
  const envelope = parseReviewEnvelope(f.calls[0]!);
  assert.deepEqual(envelope && { ids: envelope.reviewIds, rest: envelope.rest }, { ids: [reviewId], rest: text },
    "the agent reads exactly the old text below one marker line");
  assert.equal(atSend!.length, 1, "reserved before the runtime was handed the text");
  assert.equal(atSend![0]!.confirmedAt, null);
  const [row] = deliveriesFor(f.key);
  assert.deepEqual(JSON.parse(row!.reviewIds), [reviewId]);
  assert.notEqual(row!.confirmedAt, null, "confirmed once the driver accepted it");
  assert.equal(deliveriesFor(f.key).length, 1);
  assert.equal(f.registry.getGoal(f.id), null);
  assert.equal(originOf(f.id, f.calls[0]!), "harness", "still daemon-authored");
  f.manager.stop(); clearPendingTurns(f.key);
});

test("a refused marked delivery releases its reservation", async () => {
  const f = sdkFixture("marked-refused", async () => null);
  const reviewId = crypto.randomUUID();
  settledQuestion(reviewId, f.id, "human", "message");
  assert.equal(f.manager.submitReviewContinuation(reviewId, f.id, "Answered: eslint").ok, true);
  idle(f.registry, f.id);
  await until(() => f.calls.length >= 1, "the refused attempt");
  await until(() => deliveriesFor(f.key).length === 0, "the refused delivery's reservation to be released");
  f.manager.stop(); clearPendingTurns(f.key);
});

test("a marked call-mode late answer is never captured as a Goal revision at the send door", async () => {
  const f = sdkFixture("marked-call-answer", async () => "started");
  const reviewId = crypto.randomUUID();
  settledQuestion(reviewId, f.id, "human");
  const text = `Mission Control review ${reviewId} was answered after its MCP wait ended. Answered: biome`;
  const queued = f.manager.submitReviewContinuation(reviewId, f.id, text);
  assert.equal(queued.ok && queued.pendingTurn?.id, `review-continuation:${reviewId}`, "the turn id is unchanged");
  idle(f.registry, f.id);
  await settles(() => (f.registry.getSession(f.id)?.pendingTurns.length ?? 1) === 0);
  assert.equal(parseReviewEnvelope(f.calls[0]!)?.rest, text);
  assert.equal(f.registry.getGoal(f.id), null, "a delivery is nobody's ask");
  assert.equal(claimHumanEcho(f.id, f.key, f.calls[0]!).kind, "none");
  assert.equal(deliveriesFor(f.key).length, 1);
  f.manager.stop(); clearPendingTurns(f.key);
});

for (const mode of ["steer", "interrupt"] as const) test(`a marked answer keeps the ${mode} at ${mode === "steer" ? 60 : 180} s`, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 3000000 });
  const f = steeringFixture(`marked-${mode}`, mode === "interrupt" ? { beforeSteer: async () => { throw new Error("steer refused"); } } : {});
  const reviewId = crypto.randomUUID();
  settledQuestion(reviewId, f.id, "foreman", "message");
  assert.equal(f.manager.submitReviewContinuation(reviewId, f.id, "Answered: eslint").ok, true);
  const deadline = mode === "steer" ? 60000 : 180000;
  t.mock.timers.tick(deadline - 1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (mode === "steer") assert.deepEqual(f.sends, []);
  else assert.equal(f.interrupts(), 0);
  t.mock.timers.tick(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (mode === "steer") {
    assert.equal(f.sends.length, 1);
    assert.deepEqual(parseReviewEnvelope(f.sends[0]!)?.reviewIds, [reviewId]);
    assert.equal(originOf(f.id, f.sends[0]!), "harness");
    assert.equal(f.registry.getGoal(f.id), null);
  } else assert.equal(f.interrupts(), 1);
  f.manager.stop(); clearPendingTurns(noteKeyFor(f.registry.getSession(f.id)!));
});

/** Make every write of a delivery's confirmation fail, as a full disk or a locked file would. */
function failConfirmationWrites(t: { after: (fn: () => void) => void }): void {
  openDb().exec(`CREATE TEMP TRIGGER fail_review_confirmation BEFORE UPDATE OF confirmed_at ON session_review_deliveries
    BEGIN SELECT RAISE(ABORT, 'confirmation write failed'); END;`);
  t.after(() => openDb().exec("DROP TRIGGER IF EXISTS temp.fail_review_confirmation"));
}

test("an SDK answer the runtime accepted is retired even when recording its confirmation fails", async (t) => {
  failConfirmationWrites(t);
  const f = sdkFixture("marked-confirm-fails", async () => "started");
  const reviewId = crypto.randomUUID();
  settledQuestion(reviewId, f.id, "human", "message");
  assert.equal(f.manager.submitReviewContinuation(reviewId, f.id, "Answered: eslint").ok, true);
  idle(f.registry, f.id);
  await until(() => (f.registry.getSession(f.id)?.pendingTurns.length ?? 1) === 0, "the accepted answer to leave the outbox");
  assert.equal(f.calls.length, 1, "accepted once, and never made retryable");
  assert.equal(deliveriesFor(f.key)[0]?.confirmedAt, null, "the confirmation write did fail");
  f.manager.stop(); clearPendingTurns(f.key);
});

test("a pasted terminal answer still completes pickup when recording its confirmation fails", async (t) => {
  failConfirmationWrites(t);
  let key = "";
  const f = terminalFixture("marked-terminal-confirm-fails", async () => ({ ok: true, pasted: true, submitVerified: true }));
  key = noteKeyFor(f.registry.getSession(f.id)!);
  const reviewId = crypto.randomUUID();
  settledQuestion(reviewId, f.id, "human", "message");
  assert.equal(f.manager.submitReviewContinuation(reviewId, f.id, "Answered: eslint").ok, true);
  await until(() => (f.registry.getSession(f.id)?.pendingTurns.length ?? 1) === 0, "the verified paste to complete pickup");
  assert.equal(f.injected.length, 1, "pasted once");
  assert.equal(deliveriesFor(key)[0]?.confirmedAt, null, "the confirmation write did fail");
  f.manager.stop(); clearPendingTurns(key);
});

test("an operator message that begins with a review marker is the operator's: no delivery is reserved for it", async () => {
  const f = sdkFixture("operator-marker", async () => "started");
  const reviewId = crypto.randomUUID();
  settledQuestion(reviewId, f.id, "human", "message");
  const pasted = `[mission-control:answer review=${reviewId}]\n\nI pasted this marker myself.`;
  assert.equal(f.manager.submit(f.id, pasted).ok, true);
  idle(f.registry, f.id);
  await settles(() => (f.registry.getSession(f.id)?.pendingTurns.length ?? 1) === 0);
  assert.deepEqual(f.calls, [pasted]);
  assert.equal(deliveriesFor(f.key).length, 0, "the marker proves nothing; only the daemon's own rows are recorded");
  assert.notEqual(f.registry.getGoal(f.id), null, "and it reaches the Goal like any operator message");
  f.manager.stop(); clearPendingTurns(f.key);
});

for (const refused of [false, true]) test(`a marked answer pasted into a terminal ${refused ? "releases its reservation when the pane refuses it" : "reserves before the paste and confirms on success"}`, async () => {
  let atPaste = -1;
  let key = "";
  const f = terminalFixture(`marked-terminal-${refused}`, async () => {
    atPaste = deliveriesFor(key).length;
    return refused ? { ok: false, pasted: false, submitVerified: false, error: "pane refused" } : { ok: true, pasted: true, submitVerified: true };
  });
  key = noteKeyFor(f.registry.getSession(f.id)!);
  const reviewId = crypto.randomUUID();
  settledQuestion(reviewId, f.id, "human", "message");
  assert.equal(f.manager.submitReviewContinuation(reviewId, f.id, "Answered: eslint").ok, true);
  await until(() => f.injected.length >= 1, "the paste");
  assert.equal(atPaste, 1, "reserved before the text reached the pane");
  assert.equal(parseReviewEnvelope(f.injected[0]!)?.rest, "Answered: eslint");
  if (refused) await until(() => deliveriesFor(key).length === 0, "the refused paste's reservation to be released");
  else await until(() => deliveriesFor(key)[0]?.confirmedAt != null, "the pasted delivery to be confirmed");
  f.manager.stop(); clearPendingTurns(key);
});

test("a queued after-work prompt is dropped, never sent, when task shaping is off at delivery", async () => {
  const { queueTaskSkillPromptTurn, getTaskSkillPrompt } = await import("../src/server/db.ts");
  const { AFTER_WORK_SKILLS_TURN_PREFIX } = await import("../src/shared/message-delivery.ts");
  const { AFTER_WORK_FLAG_OFF } = await import("../src/server/pending-turns.ts");
  const run = (name: string, enabled: boolean) => {
    const registry = new Registry();
    const id = `sdk:${name}`;
    registry.registerSdkSession({ id, agent: "claude", name, cwd: `/repo/${name}`, agentSessionId: `conversation:${name}` });
    const sent: string[] = [];
    let shaping = true;
    const manager = new PendingTurnManager(registry, {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async (_id, turn) => { sent.push(turn.text); return "started"; },
    }, { idleSettleMs: 0, pickupTimeoutMs: 15, afterWorkEnabled: () => shaping });
    manager.start();
    working(registry, id);
    const turnId = `${AFTER_WORK_SKILLS_TURN_PREFIX}task-${name}:${id}:1`;
    // Queued while task shaping was on, as the after-work prompter queues it.
    const queued = manager.submitDaemonTurn(id, (noteKey, now) => queueTaskSkillPromptTurn({
      taskId: `task-${name}`, sessionId: id, noteKey, turnId, text: "/wrap-notes\n\nThe work is complete.", skills: ["wrap-notes"], from: null, now,
    }));
    assert.equal(queued.pendingTurn?.id, turnId);
    shaping = enabled;
    return { registry, manager, id, sent, row: () => getTaskSkillPrompt(`task-${name}`, id) };
  };

  const off = run("after-work-off", false);
  idle(off.registry, off.id);
  await settles(() => (off.registry.getSession(off.id)?.pendingTurns.length ?? 1) === 0);
  await tick(20);
  assert.deepEqual(off.sent, [], "nothing is sent once the flag is off");
  assert.deepEqual(off.registry.getSession(off.id)?.pendingTurns, [], "the queued turn is gone from the outbox");
  assert.equal(off.row()?.state, "not_delivered");
  assert.equal(off.row()?.reason, AFTER_WORK_FLAG_OFF);
  off.manager.stop();

  // The same turn with the flag still on is delivered at idle.
  const on = run("after-work-on", true);
  idle(on.registry, on.id);
  await until(() => on.sent.length > 0, "the after-work turn to be delivered");
  assert.equal(on.sent[0]!.split("\n")[0], "/wrap-notes");
  on.manager.stop();
});

test("an after-work turn a later launch supersedes while its delivery holds it never reaches the agent", async () => {
  const { queueTaskSkillPromptTurn, upsertTask, commitTaskShaping } = await import("../src/server/db.ts");
  const { AFTER_WORK_SKILLS_TURN_PREFIX } = await import("../src/shared/message-delivery.ts");
  const registry = new Registry();
  const id = "sdk:after-work-superseded";
  registry.registerSdkSession({ id, agent: "claude", name: "superseded", cwd: "/repo/superseded", agentSessionId: "conversation:superseded" });
  const taskId = "task-superseded";
  upsertTask(mkTask({ id: taskId, status: "running", sessionId: id }));
  const sent: string[] = [];
  let handoffs = 0;
  const manager = new PendingTurnManager(registry, {
    ...unexpectedActiveSdkDelivery,
    sendWhenIdle: async (_id, turn, beforeSend) => {
      handoffs += 1;
      // The task is handed back to this session while the delivery holds the turn: the new
      // launch's shaping commit removes the earlier launch's prompt row, but not the claimed turn.
      commitTaskShaping(taskId, null, "", Date.now(), id);
      if (beforeSend?.()) return null;
      sent.push(turn.text);
      return "started";
    },
  }, { idleSettleMs: 0, pickupTimeoutMs: 15, afterWorkEnabled: () => true });
  manager.start();
  working(registry, id);
  manager.submitDaemonTurn(id, (noteKey, now) => queueTaskSkillPromptTurn({
    taskId, sessionId: id, noteKey, turnId: `${AFTER_WORK_SKILLS_TURN_PREFIX}${taskId}:${id}:1`,
    text: "/wrap-notes\n\nThe work is complete.", skills: ["wrap-notes"], from: null, now,
  }));
  idle(registry, id);
  await settles(() => handoffs > 0 && (registry.getSession(id)?.pendingTurns.length ?? 1) === 0);
  assert.deepEqual(sent, [], "the superseded launch's prompt is refused at the acceptance guard");
  assert.deepEqual(registry.getSession(id)?.pendingTurns, [], "and dropped, not claimed again");
  manager.stop();
});

test("an after-work turn task shaping is turned off for while its delivery holds it never reaches the agent", async () => {
  const { queueTaskSkillPromptTurn, getTaskSkillPrompt } = await import("../src/server/db.ts");
  const { AFTER_WORK_SKILLS_TURN_PREFIX } = await import("../src/shared/message-delivery.ts");
  const { AFTER_WORK_FLAG_OFF } = await import("../src/server/pending-turns.ts");
  const queue = (manager: InstanceType<typeof PendingTurnManager>, id: string, taskId: string) => manager.submitDaemonTurn(id, (noteKey, now) => queueTaskSkillPromptTurn({
    taskId, sessionId: id, noteKey, turnId: `${AFTER_WORK_SKILLS_TURN_PREFIX}${taskId}:${id}:1`,
    text: "/wrap-notes\n\nThe work is complete.", skills: ["wrap-notes"], from: null, now,
  }));

  // SDK: the flag is turned off after the outbox claimed the turn, while the driver waits to send it.
  {
    const registry = new Registry();
    const id = "sdk:after-work-flag-held";
    registry.registerSdkSession({ id, agent: "claude", name: "flag-held", cwd: "/repo/flag-held", agentSessionId: "conversation:flag-held" });
    let shaping = true;
    let handoffs = 0;
    const sent: string[] = [];
    const manager = new PendingTurnManager(registry, {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async (_id, turn, beforeSend) => {
        handoffs += 1;
        shaping = false;
        if (beforeSend?.()) return null;
        sent.push(turn.text);
        return "started";
      },
    }, { idleSettleMs: 0, pickupTimeoutMs: 15, afterWorkEnabled: () => shaping, afterWorkTurnOwed: () => true });
    manager.start();
    working(registry, id);
    queue(manager, id, "task-flag-held-sdk");
    idle(registry, id);
    await settles(() => handoffs > 0 && (registry.getSession(id)?.pendingTurns.length ?? 1) === 0);
    assert.deepEqual(sent, [], "refused at the acceptance guard once the flag is off");
    assert.deepEqual(registry.getSession(id)?.pendingTurns, [], "and dropped, not claimed again");
    assert.equal(getTaskSkillPrompt("task-flag-held-sdk", id)?.state, "not_delivered");
    assert.equal(getTaskSkillPrompt("task-flag-held-sdk", id)?.reason, AFTER_WORK_FLAG_OFF);
    manager.stop();
  }

  // Terminal: the flag is turned off after the outbox claimed the turn, before the paste.
  {
    const name = "after-work-flag-pane";
    const registry = new Registry();
    registry.applyDiscovery([discovered(name)]);
    let shaping = true;
    let handoffs = 0;
    const pasted: string[] = [];
    const manager = new PendingTurnManager(
      registry,
      { ...unexpectedActiveSdkDelivery, sendWhenIdle: async () => "started" },
      {
        idleSettleMs: 0,
        pickupTimeoutMs: 15,
        afterWorkEnabled: () => shaping,
        afterWorkTurnOwed: () => true,
        inject: async (_session, text, _deps, beforeWrite) => {
          handoffs += 1;
          shaping = false;
          const blocker = beforeWrite?.() ?? null;
          if (blocker) return { ok: false, error: blocker, pasted: false, submitVerified: false };
          pasted.push(text);
          return { ok: true, pasted: true, submitVerified: true };
        },
      },
    );
    manager.start();
    const id = `terminal:${name}`;
    working(registry, id);
    queue(manager, id, "task-flag-held-pane");
    stopHook(registry, name);
    await settles(() => handoffs > 0 && (registry.getSession(id)?.pendingTurns.length ?? 1) === 0);
    assert.deepEqual(pasted, [], "refused at the paste guard once the flag is off");
    assert.deepEqual(registry.getSession(id)?.pendingTurns, [], "and dropped, not claimed again");
    assert.equal(getTaskSkillPrompt("task-flag-held-pane", id)?.state, "not_delivered");
    assert.equal(getTaskSkillPrompt("task-flag-held-pane", id)?.reason, AFTER_WORK_FLAG_OFF);
    manager.stop();
  }
});

test("an after-work turn whose launch cannot be checked is held back, never delivered and never dropped, until it can", async () => {
  const { queueTaskSkillPromptTurn, getTaskSkillPrompt } = await import("../src/server/db.ts");
  const { AFTER_WORK_SKILLS_TURN_PREFIX } = await import("../src/shared/message-delivery.ts");
  const registry = new Registry();
  const id = "sdk:after-work-unverified";
  registry.registerSdkSession({ id, agent: "claude", name: "unverified", cwd: "/repo/unverified", agentSessionId: "conversation:unverified" });
  const taskId = "task-unverified";
  let readable = true;
  let checksWhileUnreadable = 0;
  let handoffs = 0;
  const sent: string[] = [];
  const manager = new PendingTurnManager(registry, {
    ...unexpectedActiveSdkDelivery,
    sendWhenIdle: async (_id, turn, beforeSend) => {
      handoffs += 1;
      // The ownership read starts failing while the driver holds the claimed turn.
      if (handoffs === 1) readable = false;
      if (beforeSend?.()) return null;
      sent.push(turn.text);
      return "started";
    },
  }, {
    idleSettleMs: 0, pickupTimeoutMs: 15, afterWorkEnabled: () => true, afterWorkRecheckMs: 5,
    afterWorkTurnOwed: () => {
      if (readable) return true;
      checksWhileUnreadable += 1;
      throw new Error("database is locked");
    },
  });
  manager.start();
  working(registry, id);
  manager.submitDaemonTurn(id, (noteKey, now) => queueTaskSkillPromptTurn({
    taskId, sessionId: id, noteKey, turnId: `${AFTER_WORK_SKILLS_TURN_PREFIX}${taskId}:${id}:1`,
    text: "/wrap-notes\n\nThe work is complete.", skills: ["wrap-notes"], from: null, now,
  }));
  idle(registry, id);
  // Refused at the acceptance guard, then checked again on the drain's recheck timer, never claimed.
  await until(() => checksWhileUnreadable >= 3, "the drain to recheck the unreadable launch");
  assert.deepEqual(sent, [], "an unreadable ownership check never delivers the turn");
  assert.equal(handoffs, 1, "and the turn is not claimed again while it cannot be checked");
  assert.equal(registry.getSession(id)?.pendingTurns.length, 1, "it stays queued: nothing was dropped");
  assert.equal(getTaskSkillPrompt(taskId, id)?.state, "queued", "and its prompt row is not settled");
  // The read recovers: the turn is delivered, once.
  readable = true;
  await until(() => sent.length === 1, "the held-back turn to be delivered");
  await tick(20);
  assert.equal(sent.length, 1);
  manager.stop();
});

test("an ownership read that fails only at the delivery guard still gets the turn rechecked and delivered on a quiet session", async () => {
  const { queueTaskSkillPromptTurn } = await import("../src/server/db.ts");
  const { AFTER_WORK_SKILLS_TURN_PREFIX } = await import("../src/shared/message-delivery.ts");
  const queue = (manager: InstanceType<typeof PendingTurnManager>, id: string, taskId: string) => manager.submitDaemonTurn(id, (noteKey, now) => queueTaskSkillPromptTurn({
    taskId, sessionId: id, noteKey, turnId: `${AFTER_WORK_SKILLS_TURN_PREFIX}${taskId}:${id}:1`,
    text: "/wrap-notes\n\nThe work is complete.", skills: ["wrap-notes"], from: null, now,
  }));
  // Reads: 1 at the drain (owed), 2 at the guard (throws), 3 after the release (owed again).
  // Nothing else happens to the session, so only the drain's own recheck can deliver it.
  const intermittent = () => {
    let reads = 0;
    return () => {
      reads += 1;
      if (reads === 2) throw new Error("database is locked");
      return true;
    };
  };

  // SDK: the acceptance guard.
  {
    const registry = new Registry();
    const id = "sdk:after-work-intermittent";
    registry.registerSdkSession({ id, agent: "claude", name: "intermittent", cwd: "/repo/intermittent", agentSessionId: "conversation:intermittent" });
    let handoffs = 0;
    const sent: string[] = [];
    const manager = new PendingTurnManager(registry, {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async (_id, turn, beforeSend) => {
        handoffs += 1;
        if (beforeSend?.()) return null;
        sent.push(turn.text);
        return "started";
      },
    }, { idleSettleMs: 0, pickupTimeoutMs: 15, afterWorkEnabled: () => true, afterWorkRecheckMs: 5, afterWorkTurnOwed: intermittent() });
    manager.start();
    working(registry, id);
    queue(manager, id, "task-intermittent-sdk");
    idle(registry, id);
    await until(() => sent.length === 1, "the turn the guard held back to be rechecked and delivered");
    assert.equal(handoffs, 2, "refused once at the guard, then delivered by the recheck");
    await tick(20);
    assert.equal(sent.length, 1);
    manager.stop();
  }

  // Terminal: the paste guard.
  {
    const name = "after-work-intermittent-pane";
    const registry = new Registry();
    registry.applyDiscovery([discovered(name)]);
    let handoffs = 0;
    const pasted: string[] = [];
    const manager = new PendingTurnManager(
      registry,
      { ...unexpectedActiveSdkDelivery, sendWhenIdle: async () => "started" },
      {
        idleSettleMs: 0,
        pickupTimeoutMs: 15,
        afterWorkEnabled: () => true,
        afterWorkRecheckMs: 5,
        afterWorkTurnOwed: intermittent(),
        inject: async (_session, text, _deps, beforeWrite) => {
          handoffs += 1;
          const blocker = beforeWrite?.() ?? null;
          if (blocker) return { ok: false, error: blocker, pasted: false, submitVerified: false };
          pasted.push(text);
          return { ok: true, pasted: true, submitVerified: true };
        },
      },
    );
    manager.start();
    const id = `terminal:${name}`;
    working(registry, id);
    queue(manager, id, "task-intermittent-pane");
    stopHook(registry, name);
    await until(() => pasted.length === 1, "the pane's held-back turn to be rechecked and pasted");
    assert.equal(handoffs, 2, "refused once at the paste guard, then pasted by the recheck");
    manager.stop();
  }
});

test("the outbox records an after-work prompt delivered when it retires the turn, with no listener involved", async () => {
  const { queueTaskSkillPromptTurn, getTaskSkillPrompt } = await import("../src/server/db.ts");
  const { AFTER_WORK_SKILLS_TURN_PREFIX } = await import("../src/shared/message-delivery.ts");
  const registry = new Registry();
  const id = "sdk:after-work-retired";
  registry.registerSdkSession({ id, agent: "claude", name: "retired", cwd: "/repo/retired", agentSessionId: "conversation:retired" });
  const taskId = "task-retired";
  const sent: string[] = [];
  // No after-work prompter is wired here: only the outbox's own retire can settle the row.
  const manager = new PendingTurnManager(registry, {
    ...unexpectedActiveSdkDelivery,
    sendWhenIdle: async (_id, turn, beforeSend) => {
      if (beforeSend?.()) return null;
      sent.push(turn.text);
      return "started";
    },
  }, { idleSettleMs: 0, pickupTimeoutMs: 15, afterWorkEnabled: () => true, afterWorkTurnOwed: () => true });
  manager.start();
  working(registry, id);
  manager.submitDaemonTurn(id, (noteKey, now) => queueTaskSkillPromptTurn({
    taskId, sessionId: id, noteKey, turnId: `${AFTER_WORK_SKILLS_TURN_PREFIX}${taskId}:${id}:1`,
    text: "/wrap-notes\n\nThe work is complete.", skills: ["wrap-notes"], from: null, now,
  }));
  idle(registry, id);
  await until(() => sent.length === 1, "the after-work turn to be delivered");
  assert.equal(getTaskSkillPrompt(taskId, id)?.state, "delivered");
  assert.ok(getTaskSkillPrompt(taskId, id)?.deliveredAt);
  manager.stop();
});

test("a delivered turn whose retire fails is retired again, and its after-work row settled, without sending it again", async () => {
  const db = await import("../src/server/db.ts");
  const { AFTER_WORK_SKILLS_TURN_PREFIX } = await import("../src/shared/message-delivery.ts");
  const registry = new Registry();
  const id = "sdk:after-work-retire-retry";
  registry.registerSdkSession({ id, agent: "claude", name: "retire-retry", cwd: "/repo/retire-retry", agentSessionId: "conversation:retire-retry" });
  const taskId = "task-retire-retry";
  const sent: string[] = [];
  let retires = 0;
  const manager = new PendingTurnManager(registry, {
    ...unexpectedActiveSdkDelivery,
    sendWhenIdle: async (_id, turn, beforeSend) => {
      if (beforeSend?.()) return null;
      sent.push(turn.text);
      return "started";
    },
  }, {
    idleSettleMs: 0, pickupTimeoutMs: 15, afterWorkEnabled: () => true, afterWorkTurnOwed: () => true,
    retireDelivered: (turnId, revision, at) => {
      retires += 1;
      if (retires === 1) throw new Error("disk I/O error");
      return db.retireDeliveredPendingTurnKey(turnId, revision, at);
    },
  });
  manager.start();
  working(registry, id);
  manager.submitDaemonTurn(id, (noteKey, now) => db.queueTaskSkillPromptTurn({
    taskId, sessionId: id, noteKey, turnId: `${AFTER_WORK_SKILLS_TURN_PREFIX}${taskId}:${id}:1`,
    text: "/wrap-notes\n\nThe work is complete.", skills: ["wrap-notes"], from: null, now,
  }));
  idle(registry, id);
  await until(() => sent.length === 1, "the after-work turn to be delivered");
  assert.equal(retires, 1);
  assert.equal(db.getTaskSkillPrompt(taskId, id)?.state, "queued", "the failed retire changed nothing yet");
  await until(() => retires === 2, "the retire to be tried again", 3_000);
  assert.equal(db.getTaskSkillPrompt(taskId, id)?.state, "delivered");
  assert.deepEqual(registry.getSession(id)?.pendingTurns, []);
  await tick(20);
  assert.equal(sent.length, 1, "the prompt is never sent twice");
  manager.stop();
});

test("marking an uncertain after-work turn sent settles its prompt row delivered in the same transaction", async () => {
  const db = await import("../src/server/db.ts");
  const { AFTER_WORK_SKILLS_TURN_PREFIX } = await import("../src/shared/message-delivery.ts");
  const d = db.openDb();
  const taskId = "task-uncertain-sent";
  const turnId = `${AFTER_WORK_SKILLS_TURN_PREFIX}${taskId}:s-uncertain:1`;
  db.queueTaskSkillPromptTurn({ taskId, sessionId: "s-uncertain", noteKey: "note:s-uncertain", turnId, text: "/wrap-notes", skills: ["wrap-notes"], from: null, now: 1 });
  // The daemon stopped after the agent took the turn and before its retire committed.
  d.prepare(`UPDATE pending_turns SET state = 'sending', claimed_at = 2 WHERE id = ?`).run(turnId);
  db.recoverSendingPendingTurns(3);
  const row = d.prepare(`SELECT state, revision FROM pending_turns WHERE id = ?`).get(turnId) as { state: string; revision: number };
  assert.equal(row.state, "uncertain", "never resent on its own");
  assert.equal(db.getTaskSkillPrompt(taskId, "s-uncertain")?.state, "queued");
  assert.equal(db.resolveUncertainPendingTurn(turnId, row.revision, 40), true);
  assert.equal(db.getTaskSkillPrompt(taskId, "s-uncertain")?.state, "delivered");
  assert.equal(db.getTaskSkillPrompt(taskId, "s-uncertain")?.deliveredAt, 40);
});

for (const agent of ["claude", "codex", "pi"] as const) {
  for (const runtime of ["terminal", "sdk"] as const) {
    test(`attribution probe: ${agent} ${runtime} joins reversed written finals to guarded deliveries`, async t => {
      const { scanWrittenReplies, stageWrittenReply, operatorRequestDisclosure } = await import("../src/server/voice/direct-answer-records.ts");
      const { sessionMessages } = await import("../src/server/harness/index.ts");
      const { parseRequestLine } = await import("../src/shared/voice-direct-answers.ts");
      const registry = new Registry();
      const name = `probe-${agent}-${runtime}`;
      const native = name + "-conversation";
      const path = join(home, name + ".jsonl");
      const append = (record: unknown) => appendFileSync(path, JSON.stringify(record) + "\n");
      const header = agent === "codex" ? { type: "session_meta", payload: { id: native, cwd: home } }
        : { type: "session", id: native, cwd: home };
      append(header);
      const id = runtime + ":" + name;
      const hook = (event: "Stop" | "UserPromptSubmit") => registry.applyHook({
        agent, event, sessionId: native, cwd: home, transcriptPath: path, env: { tmuxPane: "%" + name },
      });
      if (runtime === "sdk") {
        registry.registerSdkSession({ id, agent, name, cwd: home, agentSessionId: native });
        registry.applyDriverEvent(id, { kind: "bound", agentSessionId: native, transcriptPath: path, modelId: null, pid: null });
        idle(registry, id);
      } else {
        registry.applyDiscovery([{ ...discovered(name), agent, cwd: home }]);
        hook("Stop");
      }
      const delivered: string[] = [];
      const receive = (text: string) => {
        const request = parseRequestLine(text);
        assert.ok(request);
        delivered.push(request.requestId);
        append(agent === "codex" ? { type: "event_msg", payload: { type: "user_message", message: text } }
          : agent === "pi" ? { type: "message", id: request.requestId, message: { role: "user", content: text } }
            : { type: "user", uuid: request.requestId, message: { role: "user", content: text } });
      };
      const manager = new PendingTurnManager(registry, {
        ...unexpectedActiveSdkDelivery,
        sendWhenIdle: async (_id, turn, guard) => {
          assert.equal(guard?.(), null);
          receive(turn.text);
          return "started";
        },
      }, { idleSettleMs: 0, inject: async (_s, text, _opts, guard) => {
        assert.equal(guard?.(), null);
        receive(text);
        return { ok: true, pasted: true, submitVerified: true };
      } });
      applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
      t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false }));
      applyFeatureFlagIntent({ kind: "flag", id: "voice-spoken-replies", enabled: true });
      t.after(() => { manager.stop(); applyFeatureFlagIntent({ kind: "flag", id: "voice-spoken-replies", enabled: false }); });
      manager.start();
      const identity = registry.operatorReplyIdentity(id);
      assert.ok(identity);
      const receipts: string[] = [];
      if (agent === "codex") append({ type: "event_msg", payload: { type: "task_started", turn_id: "old" } });
      for (const [i, words] of ["Fix CI", "Did CI pass?"].entries()) {
        const turn = i === 0 ? manager.submit(id, words, true) : manager.submitSpoken(id, words, name + "-question");
        assert.ok(turn.pendingTurn);
        const requestId = turn.pendingTurn.id;
        await until(() => delivered.includes(requestId), "runtime accepted " + words);
        if (runtime === "terminal") { hook("UserPromptSubmit"); hook("Stop"); }
        await until(() => !listPendingTurns(native).some(row => row.id === requestId), "confirmed handoff");
        const input = { requestId, kind: i ? "information" as const : "work" as const, final: true };
        const transcript = sessionMessages(registry.getSession(id)!);
        assert.ok(transcript);
        scanWrittenReplies(registry, () => assert.fail("no reply has been staged yet"));
        const user = transcript.read.initial(path).messages.find(m => m.role === "user" && parseRequestLine(m.text)?.requestId === requestId)!;
        assert.deepEqual(operatorRequestDisclosure(id, user), { requestId });
        assert.equal(operatorRequestDisclosure(id, { ...user, id: "copied-user-record" }), null);
        assert.equal(operatorRequestDisclosure(id, { ...user, text: "Quoted from the terminal: " + user.text }), null);
        assert.equal(stageWrittenReply(id, "another episode", input, transcript), null);
        const receipt: string | null | undefined = stageWrittenReply(id, identity, input, transcript)?.receipt;
        assert.ok(receipt);
        assert.equal(stageWrittenReply(id, identity, input, transcript)?.receipt, receipt);
        receipts.push(receipt);
      }
      const observed: string[] = [];
      const scan = () => scanWrittenReplies(registry, (_session, request) => observed.push(request));
      scan();
      assert.equal(observed.length, 0);
      for (const i of [1, 0]) {
        const text = "CI passed.\n\n[mission-control:final receipt=" + receipts[i] + "]";
        const recordId = name + "-final-" + i;
        const write = (final: boolean) => append(agent === "claude"
          ? { uuid: recordId, type: "assistant", message: { role: "assistant", content: text, stop_reason: final ? "end_turn" : "tool_use" } }
          : agent === "pi" ? { id: recordId, type: "message", message: { role: "assistant", content: text, stopReason: final ? "stop" : "error" } }
            : { type: "event_msg", payload: { type: "item_completed", item: { id: recordId, type: "AgentMessage",
              phase: final ? "final_answer" : "commentary", content: [{ text }] } } });
        write(false);
        scan();
        assert.ok(!observed.includes(delivered[i]!));
        if (agent === "codex" && i === 0) {
          const event = (type: string, fields: Record<string, string>) => append({
            type: "event_msg", payload: { type, turn_id: "old", ...fields },
          });
          const padded = "  " + text + "\n";
          if (runtime === "terminal") event("agent_message", { message: padded });
          else append({ type: "event_msg", payload: { type: "item_completed", turn_id: "old",
            item: { type: "AgentMessage", id: "unphased-final", content: [{ text: padded }] } } });
          scan();
          (await import("../src/server/db.ts")).closeDb();
          event("task_complete", {});
          event("task_complete", { last_agent_message: "Unrelated. " + text });
          event("task_complete", { last_agent_message: text, thread_id: "another-thread" });
          event("task_complete", { last_agent_message: text, turn_id: "another-turn" });
          scan();
          assert.ok(!observed.includes(delivered[i]!), "only matching native prose and completion can bind");
          event("task_complete", { last_agent_message: padded });
          scan();
          assert.equal(observed.at(-1), delivered[i]);
          const { writtenReplyDisclosure } = await import("../src/server/voice/direct-answer-records.ts");
          const transcript = sessionMessages(registry.getSession(id)!)!;
          const prose = transcript.read.initial(transcript.path).messages.filter(message => message.text.trim() === text);
          assert.deepEqual(prose.map(message => writtenReplyDisclosure(id, message)), [null, receipts[i]]);
        }
        write(true);
        scan();
        write(true);
        scan();
      }
      assert.deepEqual(observed, delivered.slice().reverse());
      const interrupted = manager.submit(id, "Answer aloud: fix CI again.", true).pendingTurn!;
      await until(() => delivered.includes(interrupted.id), "interrupted request accepted");
      if (runtime === "terminal") { hook("UserPromptSubmit"); hook("Stop"); }
      await until(() => !listPendingTurns(native).some(row => row.id === interrupted.id), "interrupted handoff");
      const input = { requestId: interrupted.id, kind: "work" as const, final: true };
      const receipt = stageWrittenReply(id, identity, input, sessionMessages(registry.getSession(id)!))?.receipt;
      assert.ok(receipt);
      scan();
      append(agent === "codex" ? { type: "event_msg", payload: { type: "turn_aborted", reason: "interrupted", turn_id: "old" } }
        : agent === "pi" ? { type: "message", id: "aborted", message: { role: "assistant", content: "", stopReason: "aborted" } }
          : { type: "user", uuid: "interrupt", message: { role: "user", content: "[Request interrupted by user]" } });
      const text = "Stale answer.\n\n[mission-control:final receipt=" + receipt + "]";
      append(agent === "codex" ? { type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage",
        id: "later", phase: "final_answer", content: [{ text }] } } }
        : agent === "pi" ? { type: "message", id: "later", message: { role: "assistant", content: text, stopReason: "stop" } }
          : { type: "assistant", uuid: "later", message: { role: "assistant", content: text, stop_reason: "end_turn" } });
      const { closeDb } = await import("../src/server/db.ts");
      closeDb();
      scan();
      assert.equal(stageWrittenReply(id, identity, input), null);
      assert.equal(observed.includes(interrupted.id), false);
    });
  }
}

test("a call-mode review answer is never prefaced; the owed restatement waits for the operator's next message", async () => {
  const asked: string[] = [];
  const f = sdkFixture("preface-review", async () => "started", {
    prefaceTurn: (_session, turnId) => { asked.push(turnId); return "## Your standing task, restated"; },
  });
  settledQuestion("call-preface", f.id, "human");
  const text = "Mission Control review call-preface was answered after its MCP wait ended. Answered: biome";
  const queued = f.manager.submitReviewContinuation("call-preface", f.id, text);
  assert.equal(queued.ok && queued.pendingTurn?.id, "review-continuation:call-preface");
  idle(f.registry, f.id);
  await settles(() => (f.registry.getSession(f.id)?.pendingTurns.length ?? 1) === 0);
  assert.deepEqual(f.calls, [text], "the review answer goes out exactly as written, its envelope first");
  assert.deepEqual(asked, [], "no preface is even asked for a review turn");
  f.manager.stop();
  clearPendingTurns(f.key);
});

test("a preface the daemon owes is put ahead of the operator's words at claim, and only the words are theirs", async () => {
  const prefaced: string[] = [];
  const f = sdkFixture("preface", async () => "started", {
    prefaceTurn: (_session, turnId) => { prefaced.push(turnId); return prefaced.length === 1 ? "## Your standing task, restated" : null; },
  });
  working(f.registry, f.id);
  f.manager.submit(f.id, "What is blocking the release?");
  f.manager.submit(f.id, "And the docs?");
  idle(f.registry, f.id);
  await tick();
  assert.deepEqual(f.calls, ["## Your standing task, restated\n\nWhat is blocking the release?"]);
  working(f.registry, f.id);
  idle(f.registry, f.id);
  await tick();
  assert.equal(f.calls[1], "And the docs?", "a turn with nothing owed goes out as written");
  assert.equal(prefaced.length, 2, "asked once per claimed turn");
  f.manager.stop();
});

test("with spoken replies on but no voice able to speak, an operator turn is delivered with the operator's words alone", async t => {
  const { parseRequestLine } = await import("../src/shared/voice-direct-answers.ts");
  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  spokenAnswersUnavailable = "Mission Control voices are not downloaded.";
  t.after(() => { spokenAnswersUnavailable = null; });
  const f = sdkFixture("no-voice-to-speak", async () => "started");
  t.after(() => f.manager.stop());
  idle(f.registry, f.id);
  const turn = f.manager.submit(f.id, "check the build", true);
  assert.ok(turn.pendingTurn);
  await until(() => f.calls.length > 0, "delivery of the typed turn");
  assert.equal(f.calls.at(-1), "check the build", "no request line and no spoken_reply ask");
  assert.equal(parseRequestLine(f.calls.at(-1)!), null);
});

async function attachCall(t: TestContext, name: string, f: Pick<ReturnType<typeof steeringFixture>, "id" | "manager" | "registry">,
  holdQueue?: (job: AnnouncementJob) => boolean) {
  const { VoiceConversationCoordinator } = await import("../src/server/voice/conversation.ts");
  const { voiceStateOff } = await import("../src/shared/voice.ts");
  const { VoiceUtteranceSchema } = await import("../src/shared/voice-routing.ts");
  for (const id of ["voice", "voice-spoken-replies", "voice-conversation"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  const lines: string[] = [];
  const ids: string[] = [];
  const call: VoiceConversationCoordinator = new VoiceConversationCoordinator({
    registry: f.registry, listener: () => "fixture", hostNowUs: () => 1, unavailable: () => null, operatorName: () => "",
    state: () => ({ ...voiceStateOff(), mode: "waiting-for-key", conversation: call.projection(null) }),
    speech: () => ({ open: (_purpose, _text, _card, job?: AnnouncementJob) => {
      if (!job || !job.valid() || job.checkHandoff?.() !== true) return null;
      const text = job.render();
      if (holdQueue && (text === "Your message is queued." || text === "Message queued. Check your inbox.")) {
        return holdQueue(job) ? { id: job.eventKey, purpose: "announcement", state: "preparing", voice: job.voice,
          text, cardId: null, durationMs: null, holder: null } : null;
      }
      lines.push(text);
      job.handedOff?.();
      return { id: job.eventKey, purpose: "announcement", state: "ready", voice: job.voice,
        text, cardId: null, durationMs: 1, holder: "fixture" };
    }, stopAll() {} }),
    publish() {}, retract() {},
    submit(turn, queued) {
      const row = f.manager.submitSpoken(f.id, turn.utterance.text, turn.utterance.id, id => {
        queued(id);
        f.registry.voiceRouter?.trackConversation(f.registry.getSession(f.id)!, turn.utterance, id);
      }, "conversation").pendingTurn!;
      ids.push(row.id);
      return "accepted";
    },
  });
  t.after(() => { call.dispose(); f.manager.stop(); });
  assert.equal(call.change({ action: "start", sessionId: f.id, generation: call.epoch }), null);
  const say = (text: string) => {
    const utterance = VoiceUtteranceSchema.parse({ id: name + ids.length, text, capturedAt: Date.now(), backend: "fluidaudio" });
    const turn = call.input.complete(2 + ids.length, 2 + ids.length, utterance, "fixture", call.epoch, call.current);
    assert.ok(turn && call.accept(turn, null));
    return ids.at(-1)!;
  };
  return { call, lines, say };
}

async function workingConversation(t: TestContext, name: string, options: Parameters<typeof steeringFixture>[1] = {},
  holdQueue?: (job: AnnouncementJob) => boolean) {
  let current: VoiceConversationCoordinator | undefined;
  const f = steeringFixture(name, { ...options, conversationDelivery: () => current });
  const live = await attachCall(t, name, f, holdQueue);
  current = live.call;
  return { ...f, ...live, key: "steering:" + name };
}

test("conversation steers two rapid spoken turns once in order and waits for native read evidence", async t => {
  const messages: TranscriptMessage[] = [];
  const f = await workingConversation(t, "spoken-live", { messagesFor: () => fakeTranscript(messages) });
  const delivered: string[] = [];
  t.after(f.registry.onTurnDelivered(event => {
    assert.equal(event.spoken?.awaitingRead, true);
    delivered.push(event.turnId);
  }));
  const first = f.say("Compile first");
  const second = f.say("Check the tests");
  assert.equal(f.manager.expedite(f.id, first, 0, "steer"), false);
  assert.equal(f.manager.expedite(f.id, second, 0, "interrupt"), false);
  await until(() => delivered.length === 2, "two steering acknowledgments");
  assert.deepEqual(delivered, [first, second]);
  assert.deepEqual(f.sends.map(text => text.split("\n")[0]), ["Compile first", "Check the tests"]);
  assert.ok(f.sends.every(text => text.includes("Push-to-talk conversation.")));
  assert.equal(f.registry.steeredTurns(f.key).length, 2);
  messages.push(...f.sends.map((text, i) => ({ text, role: "user" as const, id: "read-" + i, tools: [], ts: Date.now() })));
  await until(() => !f.registry.hasSteeredTurns(f.key), "native steering receipts");
  assert.deepEqual(f.registry.getSession(f.id)?.steerReceipts?.map(r => r.steerId), [first, second]);
  assert.deepEqual(listPendingTurns(f.key), []);
  assert.equal(f.interrupts(), 0);
});

test("conversation transcript preparation speaks one failure only after exhausting retries and never submits to the SDK", async t => {
  const f = await workingConversation(t, "spoken-proof-exhaustion");
  const path = join(home, "spoken-proof-exhaustion.jsonl");
  writeFileSync(path, "{}\n");
  t.mock.method(claudeTranscript, "locate", () => path);
  // Steering needs boundary proof. After the claim is released, idle SDK delivery uses a snapshot.
  const read = claudeTranscript.messages as Required<Pick<TranscriptMessages, "prepareHandoffBoundaries" | "snapshot">>;
  let attempts = 0;
  const unavailable = () => {
    attempts++;
    throw new Error("Transcript proof unavailable");
  };
  t.mock.method(read, "prepareHandoffBoundaries", async () => unavailable());
  t.mock.method(read, "snapshot", unavailable);
  const id = f.say("Check the build");
  const failures = openDb().prepare("SELECT spoken_proof_failures AS count FROM pending_turns WHERE id = ?");
  const failure = "I couldn’t send that message.";
  for (const attempt of [1, 2]) {
    await until(() => failures.get(id)?.count === attempt, "transcript preparation failure " + attempt, 5_000);
    assert.ok(f.call.hasGrant(f.id, id));
    assert.equal(f.lines.includes(failure), false);
    assert.equal(f.submissions(), 0);
    if (attempt === 1) idle(f.registry, f.id);
  }
  await until(() => listPendingTurns(f.key).length === 0, "transcript preparation exhaustion", 5_000);
  assert.equal(attempts, 3);
  assert.equal(f.call.current?.sessionId, f.id);
  assert.equal(f.call.hasGrant(f.id, id), false);
  f.registry.refreshPendingTurns(f.key);
  await tick();
  assert.deepEqual(f.lines.filter(line => line === failure), [failure]);
  assert.equal(f.submissions(), 0);
});

async function trackSpokenReceipt(f: Awaited<ReturnType<typeof workingConversation>>) {
  const { VoiceRouter } = await import("../src/server/voice/router.ts");
  const cards: import("../src/shared/voice-routing.ts").VoiceCard[] = [];
  const router = new VoiceRouter(() => ({ mode: "listening", backend: "fluidaudio", roster: [] }),
    () => ({ enabled: false, seconds: 1 }), { deliver: async () => assert.fail("Unexpected second delivery") },
    card => cards.push(card));
  f.registry.voiceRouter = router;
  return { router, cards };
}

async function queuedFollowUp(t: TestContext, timing: "before" | "after" | "start" | "milestone" | "final") {
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { admitWorkStart, admitWorkUpdate, admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
  const { stageWrittenReply, scanWrittenReplies, recordWorkStart } = await import("../src/server/voice/direct-answer-records.ts");
  const path = join(home, "spoken-sdk-queued-" + timing + ".jsonl");
  writeFileSync(path, "");
  t.mock.method(claudeTranscript, "locate", () => path);
  const transcript = { path, read: claudeTranscript.messages! };
  const scan = t.mock.method(transcript.read, "appended");
  const beforePoll = timing !== "before" && timing !== "after";
  const f = await workingConversation(t, "spoken-sdk-queued-" + timing, {
    steerResult: "queued", messagesFor: () => transcript, steerReceiptPollMs: beforePoll ? 60_000 : 5,
  });
  const previous = voiceStateStore.conversation;
  voiceStateStore.conversation = f.call;
  t.after(() => { voiceStateStore.conversation = previous; });
  const { router } = await trackSpokenReceipt(f);
  const delivered: string[] = [];
  t.after(f.registry.onTurnDelivered(event => delivered.push(event.turnId)));
  const cycle = () => f.registry.getSession(f.id)!.workCycle!.generation;
  const first = cycle();
  const id = f.say("Check the next build");
  assert.deepEqual(f.lines.slice(1), [], "no queue notice before the SDK responds");
  await until(() => delivered.length === 1, "SDK queue acceptance");
  assert.deepEqual(f.lines.slice(1), ["Your message is queued."]);
  assert.deepEqual(listPendingTurns(f.key), []);
  assert.equal(f.registry.hasSteeredTurns(f.key), false);
  assert.equal(router.heard.list()[0]?.outcome, "queued");
  assert.deepEqual(f.call.replyEligibility(f.id, id), { status: "pending" });
  const append = (record: object) => appendFileSync(path, JSON.stringify(record) + "\n");
  const read = () => append({ type: "user", uuid: "next-input", parentUuid: null, message: { role: "user", content: f.sends[0] } });
  if (timing === "before") {
    read();
    await until(() => scan.mock.calls.some(c => c.result?.messages.some(m => m.id === "next-input")), "early native read");
    assert.deepEqual(f.call.replyEligibility(f.id, id), { status: "pending" });
    assert.equal(router.heard.list()[0]?.outcome, "queued");
  }
  f.registry.applyDriverEvent(f.id, { kind: "turn_done", usage: null });
  await until(() => f.lines.includes("My turn has ended."), "previous turn outcome", 5_000);
  assert.equal(router.heard.list()[0]?.outcome, "queued");
  working(f.registry, f.id);
  const next = cycle();
  assert.notEqual(next, first);
  if (timing === "after") {
    assert.deepEqual(f.call.replyEligibility(f.id, id), { status: "pending" });
    assert.equal(router.heard.list()[0]?.outcome, "queued");
    read();
  }
  const identity = f.registry.operatorReplyIdentity(f.id)!;
  const writtenAnswer = "<spoken>The build passed.</spoken>";
  const propose = () => stageWrittenReply(f.id, identity, { requestId: id, kind: "work", final: true,
    takeaway: "The build passed.", writtenAnswer }, transcript, f.key, f.call);
  const progress = () => admitWorkUpdate(f.registry, f.id, identity, id, {
    event: "progress", milestone: "compiled", spoken: "<spoken>The compiler checks passed.</spoken>",
  });
  if (beforePoll) {
    if (timing === "start") assert.equal(admitWorkStart(f.registry, f.id, identity, id), "pending");
    else if (timing === "milestone") assert.equal(progress(), "pending");
    else assert.deepEqual(propose(), { pending: true });
    read();
    assert.equal(router.heard.list()[0]?.outcome, "queued");
    if (timing === "start") {
      assert.equal(admitWorkStart(f.registry, f.id, identity, id), true);
      assert.deepEqual(f.call.replyEligibility(f.id, id), { status: "eligible", generation: next });
      assert.equal(progress(), true);
    } else if (timing === "milestone") {
      // The native work receipt is already recorded, but the outbox has not polled.
      assert.ok(recordWorkStart(f.registry.getSession(f.id)!, identity, id));
      assert.equal(progress(), true);
    }
  } else {
    await until(() => router.heard.list()[0]?.outcome === "sent", "native read receipt");
    assert.equal(admitWorkStart(f.registry, f.id, identity, id), true);
    assert.equal(progress(), true);
  }
  const proposal = propose();
  assert.ok(proposal && !("pending" in proposal));
  assert.equal(router.heard.list()[0]?.outcome, "sent");
  assert.deepEqual(f.call.replyEligibility(f.id, id), { status: "eligible", generation: next });
  append({ type: "assistant", uuid: "next-answer", parentUuid: "next-input",
    message: { role: "assistant", stop_reason: "end_turn", content: writtenAnswer } });
  scanWrittenReplies(f.registry, (owner, requestId, evidence, final) => {
    assert.equal(evidence, "exact-prose");
    admitWrittenAnswer(f.registry, owner, requestId, evidence, final, undefined, () => f.call);
  });
  f.registry.applyDriverEvent(f.id, { kind: "turn_done", usage: null });
  if (beforePoll) await tick(1300);
  assert.deepEqual(f.lines.slice(1), ["Your message is queued.", "My turn has ended.",
    ...(!beforePoll || timing === "start" ? ["I’m on it."] : []),
    ...(timing !== "final" ? ["The compiler checks passed."] : []), "The build passed."]);
  assert.deepEqual(delivered, [id]);
  assert.equal(f.submissions(), 1);
  assert.ok(f.sends[0]!.includes(id));
  assert.equal(f.interrupts(), 0);
}

for (const timing of ["before", "after"] as const) {
  test(`a follow-up queued by the SDK and read ${timing} the cycle update speaks progress and a final for the consuming cycle`,
    t => queuedFollowUp(t, timing));
}

for (const reply of ["start", "milestone", "final"] as const) {
  test(`an SDK-queued ${reply} before the receipt poll binds the consuming turn and speaks one outcome`,
    t => queuedFollowUp(t, reply));
}

for (const retry of [false, true]) {
  test(`an SDK queue notice admitted on ${retry ? "retry" : "first offer"} checks the native read at handoff before any poll or session event`, async t => {
    const records: TranscriptMessage[] = [];
    const jobs: AnnouncementJob[] = [];
    const f = await workingConversation(t, "native-handoff-" + retry, {
      steerResult: "queued", messagesFor: () => fakeTranscript(records), steerReceiptPollMs: 60_000,
    }, job => {
      jobs.push(job);
      return !retry || jobs.length > 1;
    });
    const { router } = await trackSpokenReceipt(f);
    const id = f.say("Check the build");
    await until(() => jobs.length === (retry ? 2 : 1), "queue notice admission");
    const job = jobs.at(-1)!;
    assert.equal(job.checkHandoff?.(), true);
    records.push({ text: f.sends[0]!, id: "read-between-polls", role: "user", tools: [], ts: Date.now() });
    assert.equal(job.checkHandoff?.(), false);
    assert.equal(job.checkHandoff?.(), false);
    assert.equal(router.heard.list()[0]?.outcome, "queued", "cycle attribution still awaits the next turn");
    assert.deepEqual(f.call.replyEligibility(f.id, id), { status: "pending" });
    f.registry.applyDriverEvent(f.id, { kind: "turn_done", usage: null });
    working(f.registry, f.id);
    assert.equal(router.heard.list()[0]?.outcome, "sent");
    assert.deepEqual(f.call.replyEligibility(f.id, id), { status: "eligible", generation: f.registry.getSession(f.id)!.workCycle!.generation });
    assert.equal(f.submissions(), 1);
    assert.equal(jobs.length, retry ? 2 : 1);
  });
}

for (const end of ["delivery", "removal", "native read"]) {
  for (const retry of [false, true]) {
    test(`a queue notice admitted on ${retry ? "retry" : "first offer"} expires at handoff after ${end}`, async t => {
      const messages: TranscriptMessage[] = [];
      const offers: AnnouncementJob[] = [];
      const sdk = end === "native read";
      const f = await workingConversation(t, "queue-handoff-" + end.replace(" ", "-") + retry, {
        messagesFor: () => fakeTranscript(messages),
        steerResult: sdk ? "queued" : "steered",
        beforeSteer: async () => { if (!sdk) throw new Error("declined"); },
      }, job => {
        offers.push(job);
        return !retry || offers.length > 1;
      });
      const id = f.say("Check the build");
      await until(() => offers.length === (retry ? 2 : 1), "waiting speech admission");
      const job = offers.at(-1)!;
      assert.equal(job.checkHandoff?.(), true);
      if (sdk) {
        assert.equal(listPendingTurns(f.key).length, 0);
        messages.push({ text: f.sends[0]!, id: "receipt", role: "user", tools: [], ts: Date.now() });
        f.registry.applyDriverEvent(f.id, { kind: "turn_done", usage: null });
        assert.equal(job.checkHandoff?.(), false, "the read alone expires the notice even while attribution waits");
        working(f.registry, f.id);
        assert.deepEqual(f.call.replyEligibility(f.id, id), { status: "eligible", generation: f.registry.getSession(f.id)!.workCycle!.generation });
      } else if (end === "delivery") {
        idle(f.registry, f.id);
        await until(() => f.sends.length === 1, "delivery");
      } else {
        clearPendingTurns(f.key);
        f.registry.refreshPendingTurns(f.key);
      }
      assert.ok(f.call.hasGrant(f.id, id), "the same call remains live");
      assert.equal(job.checkHandoff?.(), false);
      assert.equal(offers.length, retry ? 2 : 1);
    });
  }
}

for (const result of ["steered", "queued"] as const) {
  test(`a native ${result} read waits for durable retirement without a second submission`, async t => {
    const messages: TranscriptMessage[] = [];
    const f = await workingConversation(t, "retiring-" + result, { steerResult: result, messagesFor: () => fakeTranscript(messages) });
    const { router } = await trackSpokenReceipt(f);
    const db = openDb();
    db.exec(`CREATE TEMP TRIGGER block_spoken_retirement BEFORE DELETE ON pending_turns
      WHEN OLD.spoken_words IS NOT NULL BEGIN SELECT RAISE(ABORT, 'busy'); END`);
    t.after(() => { db.exec("DROP TRIGGER IF EXISTS block_spoken_retirement"); });
    const id = f.say("Check the build");
    await until(() => f.sends.length === 1, "SDK acceptance");
    if (result === "queued") {
      f.registry.applyDriverEvent(f.id, { kind: "turn_done", usage: null }, { deferIdle: true });
      working(f.registry, f.id);
    }
    messages.push({ id: "read", role: "user", text: f.sends[0]!, tools: [], ts: Date.now() });
    await until(() => result === "queued" ? f.call.replyEligibility(f.id, id)?.status === "eligible" :
      !!f.registry.getSession(f.id)?.steerReceipts?.some(r => r.steerId === id), "native evidence");
    assert.equal(listPendingTurns(f.key)[0]?.state, "sending");
    assert.equal(router.heard.list()[0]?.outcome, "queued");
    db.exec("DROP TRIGGER block_spoken_retirement");
    await until(() => router.heard.list()[0]?.outcome === "sent", "retirement retry", 5000);
    assert.deepEqual(listPendingTurns(f.key), []);
    assert.equal(f.submissions(), 1);
  });
}

for (const seenAtCompletion of [true, false]) {
  test(`a queued native read ${seenAtCompletion ? "at deferred completion binds the ended turn" : "after a later start cannot claim that turn"}`, async t => {
    const messages: TranscriptMessage[] = [];
    const f = await workingConversation(t, "deferred-read-" + seenAtCompletion, {
      steerResult: "queued", messagesFor: () => fakeTranscript(messages), steerReceiptPollMs: 60_000,
    });
    const { router } = await trackSpokenReceipt(f);
    const id = f.say("Check the logs");
    await until(() => f.sends.length === 1, "SDK acceptance");
    const complete = () => f.registry.applyDriverEvent(f.id, { kind: "turn_done", usage: null }, { deferIdle: true });
    complete();
    working(f.registry, f.id);
    const generation = f.registry.getSession(f.id)!.workCycle!.generation;
    const append = () => messages.push({ id: "read", role: "user" as const, text: f.sends[0]!, tools: [], ts: Date.now() });
    if (seenAtCompletion) append();
    complete();
    if (!seenAtCompletion) append();
    working(f.registry, f.id);
    assert.equal(f.registry.getSession(f.id)!.workCycle!.generation, generation + 1);
    assert.deepEqual(f.call.replyEligibility(f.id, id), seenAtCompletion ? { status: "eligible", generation } : { status: "unconfirmed" });
    assert.equal(router.heard.list()[0]?.outcome, seenAtCompletion ? "sent" : "failed");
    assert.equal(f.submissions(), 1);
  });
}

test("two SDK-queued inputs read in the same observed cycle share that cycle regardless of queue position", async t => {
  const messages: TranscriptMessage[] = [];
  const f = await workingConversation(t, "queued-shared-cycle", { steerResult: "queued", messagesFor: () => fakeTranscript(messages) });
  const { router } = await trackSpokenReceipt(f);
  const ids = [f.say("Check the build"), f.say("Include the logs")];
  await until(() => f.sends.length === 2, "two SDK acceptances");
  f.registry.applyDriverEvent(f.id, { kind: "turn_done", usage: null }, { deferIdle: true });
  working(f.registry, f.id);
  const cycle = f.registry.getSession(f.id)!.workCycle!;
  assert.ok(cycle.active);
  messages.push(...f.sends.map((text, i) => ({ text, role: "user" as const, id: "input-" + i, tools: [], ts: Date.now() })));
  await until(() => router.heard.list().filter(entry => entry.outcome === "sent").length === 2, "native reads in the same turn");
  for (const id of ids) assert.deepEqual(f.call.replyEligibility(f.id, id), { status: "eligible", generation: cycle.generation });
  assert.equal(f.submissions(), 2);
});

for (const boundary of ["completion", "reset"]) {
  test(`an SDK-queued spoken turn still unread at ${boundary} fails once without resubmission`, async t => {
    const f = await workingConversation(t, "spoken-queued-" + boundary, { steerResult: "queued", messagesFor: () => fakeTranscript([]) });
    const { router } = await trackSpokenReceipt(f);
    f.say("Check the logs");
    await until(() => f.sends.length === 1, "queued by SDK");
    f.registry.applyDriverEvent(f.id, { kind: "turn_done", usage: null }, { deferIdle: true });
    assert.equal(router.heard.list()[0]?.outcome, "queued");
    working(f.registry, f.id);
    if (boundary === "reset") await f.manager.invalidateForReset(f.id);
    else f.registry.applyDriverEvent(f.id, { kind: "turn_done", usage: null });
    idle(f.registry, f.id);
    assert.equal(router.heard.list()[0]?.outcome, "failed");
    assert.deepEqual(f.lines.slice(1), ["Your message is queued.", "I couldn’t confirm delivery. Check the session before sending again."]);
    assert.equal(f.submissions(), 1);
  });
}

test("conversation accepted steer without a native read never reports sent, speaks uncertainty once and never resends", async t => {
  const f = await workingConversation(t, "spoken-unread", { messagesFor: () => fakeTranscript([]) });
  const { router, cards } = await trackSpokenReceipt(f);
  const id = f.say("Check the logs");
  await until(() => f.registry.hasSteeredTurns(f.key), "transport acceptance");
  assert.equal(router.heard.list()[0]?.outcome, "queued");
  assert.deepEqual(listPendingTurns(f.key), []);
  f.registry.applyDriverEvent(f.id, { kind: "turn_done", usage: null });
  assert.equal(f.registry.hasSteeredTurns(f.key), false);
  working(f.registry, f.id);
  idle(f.registry, f.id);
  await tick(25);
  assert.equal(f.registry.getSession(f.id)?.steerReceipts?.some(r => r.steerId === id) ?? false, false);
  assert.deepEqual(cards.map(card => card.state), ["failed"]);
  assert.equal(router.heard.list()[0]?.outcome, "failed");
  assert.match(router.heard.list()[0]?.detail ?? "", /reading it could not be confirmed/);
  assert.deepEqual(f.lines.slice(1), ["I couldn’t confirm delivery. Check the session before sending again."]);
  assert.equal(f.sends.length, 1);
  assert.equal(f.interrupts(), 0);
});

test("conversation pre-acceptance refusal announces one wait, then the same row drains at idle", async t => {
  let attempts = 0;
  const f = await workingConversation(t, "spoken-declined", { beforeSteer: async () => { attempts++; throw new Error("refused"); } });
  const id = f.say("Use staging");
  await until(() => listPendingTurns(f.key)[0]?.revision === 2, "released spoken claim");
  working(f.registry, f.id);
  await tick(25);
  assert.equal(attempts, 1);
  assert.deepEqual(f.lines.slice(1), ["Your message is queued."]);
  idle(f.registry, f.id);
  await until(() => f.sends.length === 1, "idle redelivery");
  assert.ok(f.sends[0]!.includes(id));
  assert.equal(f.interrupts(), 0);
});

test("a delayed spoken steer release drains at idle without another session event", async t => {
  const db = openDb();
  const f = await workingConversation(t, "spoken-delayed-release", { beforeSteer: async () => {
    db.exec(`CREATE TEMP TRIGGER block_steer_release BEFORE UPDATE OF state ON pending_turns
      WHEN OLD.spoken_words IS NOT NULL AND NEW.state = 'queued' BEGIN SELECT RAISE(ABORT, 'busy'); END`);
    idle(f.registry, f.id);
  } });
  t.after(() => { db.exec("DROP TRIGGER IF EXISTS block_steer_release"); });
  const id = f.say("Check this");
  await until(() => f.submissions() === 1, "guard refusal");
  assert.equal(listPendingTurns(f.key)[0]?.state, "sending");
  db.exec("DROP TRIGGER block_steer_release");
  await until(() => f.sends.length === 1, "idle drain after delayed release", 5000);
  assert.ok(f.sends[0]!.includes(id));
  assert.equal(f.submissions(), 2);
  assert.deepEqual(listPendingTurns(f.key), []);
});

test("conversation busy-to-idle inside the steer guard wakes ordinary delivery without a false wait", async t => {
  const f = await workingConversation(t, "spoken-race", { beforeSteer: async () => idle(f.registry, f.id) });
  f.say("Check this");
  await until(() => f.sends.length === 1, "idle drain after guard");
  assert.equal(f.registry.hasSteeredTurns(f.key), false);
  assert.deepEqual(f.lines.slice(1), []);
});

test("conversation indeterminate steer keeps its reservation through idle and restart recovery", async t => {
  const f = await workingConversation(t, "spoken-ambiguous", { sendError: true });
  const id = f.say("Keep going");
  await until(() => listPendingTurns(f.key)[0]?.state === "uncertain", "ambiguous handoff");
  const reservation = () => openDb().prepare("SELECT spoken_reservation_id AS id FROM pending_turns WHERE id = ?").get(id);
  const before = reservation();
  assert.ok(before?.id);
  assert.deepEqual(f.lines.slice(1), ["I couldn’t confirm delivery. Check the session before sending again."]);
  idle(f.registry, f.id);
  f.manager.stop();
  const { recoverSendingPendingTurns } = await import("../src/server/db.ts");
  recoverSendingPendingTurns(Date.now());
  assert.deepEqual(reservation(), before);
  assert.equal(listPendingTurns(f.key)[0]!.state, "uncertain");
  assert.deepEqual(f.sends, []);
});

test("conversation pending review holds the same row, speaks once and never interrupts", async t => {
  const f = await workingConversation(t, "spoken-review");
  const held = t.mock.method(f.registry, "hasPendingReviewCall", () => true);
  const id = f.say("Run the tests");
  working(f.registry, f.id);
  await tick(30);
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.lines.slice(1), ["Message queued. Check your inbox."]);
  assert.equal(listPendingTurns(f.key)[0]!.id, id);
  held.mock.restore();
  idle(f.registry, f.id);
  await until(() => f.sends.length === 1, "held delivery");
  assert.equal(f.interrupts(), 0);
});

for (const busy of [false, true]) {
  test(`post-commit refresh failure recovers the durable row for a ${busy ? "busy" : "ready"} terminal`, async t => {
    const name = "refresh-recovery-" + busy;
    let current: VoiceConversationCoordinator | undefined;
    const f = terminalFixture(name, async () => ({ ok: true, pasted: true, submitVerified: true }), 15, undefined, () => current);
    if (busy) userPromptHook(f.registry, name);
    const { call, say, lines } = await attachCall(t, name, f);
    current = call;
    t.mock.method(f.registry, "refreshPendingTurns").mock.mockImplementationOnce(() => { throw new Error("Projection failed"); });
    say("Check the release");
    const [row] = listPendingTurns(f.key);
    assert.ok(row && call.hasGrant(f.id, row.id));
    assert.equal(f.registry.getSession(f.id)?.pendingTurns[0]?.id, row.id);
    assert.deepEqual(lines.slice(1), busy ? ["Your message is queued."] : []);
  });
}

for (const blocked of [false, true]) {
  test(`post-commit observer failure uses the outbox's current ${blocked ? "blocked" : "queued"} notice`, async t => {
    const name = "terminal-recovery-" + blocked;
    let current: VoiceConversationCoordinator | undefined;
    const f = terminalFixture(name, async () => ({ ok: true, pasted: true, submitVerified: true }), 15, undefined, () => current);
    userPromptHook(f.registry, name);
    if (blocked) f.registry.upsertReview({ id: name, sessionId: f.id, kind: "input", title: "Check?", body: "Check?",
      status: "pending", response: null, createdAt: 1, resolvedAt: null });
    const { call, say, lines } = await attachCall(t, name, f);
    current = call;
    const notice = t.mock.method(call, "queueNotice");
    notice.mock.mockImplementationOnce(() => { throw new Error("Observer failed after commit"); });
    say("Check the release");
    const rows = listPendingTurns(f.key);
    assert.equal(rows.length, 1);
    assert.ok(call.hasGrant(f.id, rows[0]!.id));
    assert.deepEqual(lines.slice(1), [blocked ? "Message queued. Check your inbox." : "Your message is queued."]);
    assert.equal(f.injected.length, 0);
  });
}

for (const initiallyBlocked of [false, true]) {
  test(`a busy terminal replaces an unplayed ${initiallyBlocked ? "blocked" : "queued"} notice once when the review hold changes`, async t => {
    const name = "terminal-hold-" + initiallyBlocked;
    let current: VoiceConversationCoordinator | undefined;
    const f = terminalFixture(name, async () => ({ ok: true, pasted: true, submitVerified: true }), 15, undefined, () => current);
    userPromptHook(f.registry, name);
    let blocked = initiallyBlocked;
    const publishReview = () => f.registry.upsertReview({
      id: "review-" + name, sessionId: f.id, kind: "input", title: "Continue?", body: "Continue?",
      status: blocked ? "pending" : "answered", response: blocked ? null : "Yes",
      createdAt: 1, resolvedAt: blocked ? null : 2,
    });
    if (blocked) publishReview();
    const notices: AnnouncementJob[] = [];
    const { call, say } = await attachCall(t, name, f, job => !!notices.push(job));
    current = call;
    const id = say("Check the release");
    const expected = () => blocked ? "Message queued. Check your inbox." : "Your message is queued.";
    assert.deepEqual(notices.map(job => job.render()), [expected()]);
    assert.equal(notices[0]!.checkHandoff?.(), true);
    blocked = !blocked;
    publishReview();
    publishReview();
    assert.equal(notices[0]!.checkHandoff?.(), false);
    assert.equal(notices.length, 2);
    assert.equal(notices[1]!.render(), expected());
    assert.notEqual(notices[0]!.eventKey, notices[1]!.eventKey);
    assert.equal(notices[1]!.checkHandoff?.(), true);
    notices[1]!.handedOff?.();
    blocked = initiallyBlocked;
    publishReview();
    assert.equal(notices[0]!.checkHandoff?.(), false, "an obsolete offer cannot revive");
    assert.equal(notices.length, 2, "no further notice after handoff");
    assert.deepEqual(listPendingTurns(f.key).map(row => row.id), [id]);
    assert.equal(f.injected.length, 0);
  });
}

test("recalling one of two identical spoken follow-ups invalidates only its own queue notice at handoff", async t => {
  const name = "terminal-identical-follow-ups";
  let current: VoiceConversationCoordinator | undefined;
  const f = terminalFixture(name, async () => ({ ok: true, pasted: true, submitVerified: true }), 15, undefined, () => current);
  userPromptHook(f.registry, name);
  const notices: AnnouncementJob[] = [];
  const { call, say } = await attachCall(t, name, f, job => !!notices.push(job));
  current = call;
  const text = "Check the build.";
  const first = say(text);
  const second = say(text);
  const rows = listPendingTurns(f.key);
  assert.deepEqual(rows.map(row => [row.id, row.spokenWords]), [[first, text], [second, text]]);
  assert.deepEqual(notices.map(job => job.checkHandoff?.()), [true, true]);

  assert.ok(f.manager.recall(f.id, second, rows[1]!.revision));
  assert.deepEqual(listPendingTurns(f.key).map(row => row.id), [first]);
  assert.deepEqual(notices.map(job => job.checkHandoff?.()), [true, false]);
  assert.equal(f.injected.length, 0);
});

test("conversation unsupported busy terminal announces one wait and hands off once when idle", async t => {
  const name = "conversation-terminal";
  let current: VoiceConversationCoordinator | undefined;
  const f = terminalFixture(name, async () => ({ ok: true, pasted: true, submitVerified: true }), 15, undefined, () => current);
  userPromptHook(f.registry, name);
  const { call, say, lines } = await attachCall(t, name, f);
  current = call;
  say("Check the release");
  f.registry.refreshPendingTurns(f.key);
  assert.deepEqual(lines.slice(1), ["Your message is queued."]);
  assert.equal(f.injected.length, 0);
  assert.equal(listPendingTurns(f.key).length, 1);
  stopHook(f.registry, name);
  await until(() => f.injected.length === 1, "terminal drain");
  assert.match(f.injected[0]!, /^Check the release.*Push-to-talk conversation\./s);
  assert.deepEqual(listPendingTurns(f.key), []);
  assert.deepEqual(f.sdkCalls, []);
});

test("conversation crash after steer reservation recovers uncertain and cannot replay on late acceptance", async t => {
  const { deferred } = await import("./helpers/deferred.ts");
  const { recoverSendingPendingTurns } = await import("../src/server/db.ts");
  const release = deferred();
  const f = await workingConversation(t, "spoken-crash", { afterSteerGuard: () => release.promise });
  t.after(() => release.resolve());
  const id = f.say("Hold deployment");
  const reservation = () => openDb().prepare("SELECT spoken_reservation_id AS id FROM pending_turns WHERE id = ?").get(id)?.id;
  await until(() => !!reservation(), "guarded reservation");
  const reserved = reservation();
  f.manager.stop();
  assert.equal(listPendingTurns(f.key)[0]?.state, "sending");
  recoverSendingPendingTurns(Date.now());
  assert.equal(listPendingTurns(f.key)[0]?.state, "uncertain");
  assert.equal(reservation(), reserved);
  release.resolve();
  await until(() => f.sends.length === 1, "late steer acknowledgment");
  assert.equal(listPendingTurns(f.key)[0]?.state, "uncertain");
  assert.equal(reservation(), reserved);
});

test("conversation steer cannot cross a work cycle change at the serialized SDK guard", async t => {
  const f = await workingConversation(t, "spoken-cycle", { beforeSteer: async () => {
    f.registry.applyDriverEvent(f.id, { kind: "turn_done", usage: null });
    working(f.registry, f.id);
  } });
  const id = f.say("Do this next");
  await until(() => listPendingTurns(f.key)[0]?.revision === 2, "stale steer released");
  assert.equal(f.sends.length, 0);
  assert.deepEqual(f.lines.slice(1), ["Your message is queued."]);
  idle(f.registry, f.id);
  await until(() => f.sends.length === 1, "delivery after the new cycle");
  assert.ok(f.sends[0]!.includes(id));
  assert.equal(f.interrupts(), 0);
});
