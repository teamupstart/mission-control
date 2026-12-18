import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { innermostPane, type PaneHandles } from "../src/shared/pane.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// The QueueManager's own writes - the ones the daemon owns rather than the pure
// machine. Everything here is about a clock or a guard that only the write boundary
// can enforce, so a machine-level test cannot reach any of it.

const home = tempDir("mission-queue-manager-");
process.env.MISSION_HOME = home;

const { closeDb, openDb, getQueueItem } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { liveRun } = await import("../src/server/live-run.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

openDb();

let paneN = 0;
function mkDiscovered(
  syntheticId: string,
  over: Partial<DiscoveredSession> = {},
): DiscoveredSession {
  return {
    syntheticId,
    agent: "claude",
    name: "work",
    nameSource: "process",
    cwd: "/repo",
    gitBranch: "feature",
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: 1,
    tty: `ttys${++paneN}`,
    terminals: [mkMuxHandle({ paneId: `%${paneN}` })],
    startedAt: 0,
    ...over,
  } as DiscoveredSession;
}

/** A hook-instrumented claude session, i.e. one that can actually hold a queue. */
function seedSession(
  registry: InstanceType<typeof Registry>,
  syntheticId: string,
  agentSessionId: string,
  over: Partial<DiscoveredSession> = {},
): void {
  const d = mkDiscovered(syntheticId, over);
  registry.applyDiscovery([d]);
  registry.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: agentSessionId,
    cwd: d.cwd,
    transcriptPath: null,
    env: { tmuxPane: paneOf(d) },
  });
}

/**
 * The pane id a hook would carry in its `TMUX_PANE`, off whichever handle the session's
 * writes address. The hook env is the one place a pane id is still spelled per vendor, so
 * this reads the handle the daemon would key on rather than naming a field.
 */
function paneOf(s: PaneHandles): string {
  const pane = innermostPane(s);
  assert.ok(pane, "fixture session must have a pane");
  return pane.paneId;
}

// ---- sentAt is the SEND's clock, on every round ----

test("an SDK delivery stays acknowledged when its session exits before markSent", () => {
  const registry = new Registry();
  const queues = new QueueManager(registry);
  const session = registry.registerSdkSession({
    id: "sdk:queue-ack-exit", agent: "pi", name: "queue acknowledgement",
    cwd: "/queue-ack-exit", gitBranch: "feature", now: 1_000,
  });
  const item = queues.add(session.id, "accepted SDK work", 1_000)!;
  assert.ok(item);
  assert.ok(queues.setState(item.id, { state: "sending" }, 1_001).ok);
  registry.applyDriverEvent(session.id, { kind: "exited", reason: "done", resumable: false });
  assert.equal(registry.sessionForNoteKey(item.noteKey), undefined);
  const sent = queues.markSent(item.id, "base", 0, 1_002);
  assert.ok(sent.ok);
  assert.equal(sent.item.state, "in_progress", "accepted work must never wait for a second pickup");
  assert.equal(getQueueItem(item.id)?.deliveryRuntime, "sdk", "the attempt survives a database reload");
  assert.equal(queues.markSent(item.id, "base", 0, 1_003).ok, false);
});

test("a terminal delivery retains pickup verification if its session runtime changes", (t) => {
  const registry = new Registry();
  const queues = new QueueManager(registry);
  seedSession(registry, "s-runtime-change", "agent-runtime-change");
  const item = queues.add("s-runtime-change", "terminal work", 1_000)!;
  assert.ok(queues.setState(item.id, { state: "sending" }, 1_001).ok);
  const original = registry.getSession("s-runtime-change")!;
  t.mock.method(registry, "sessionForNoteKey", () => ({ ...original, runtime: "sdk" }));
  const sent = queues.markSent(item.id, "base", 0, 1_002);
  assert.ok(sent.ok);
  assert.equal(sent.item.state, "awaiting_pickup");
  assert.equal(sent.item.firstDeliveredAt, undefined);
  assert.ok(queues.setState(item.id, { state: "in_progress" }, 1_003).ok);
  assert.ok(queues.setState(item.id, { state: "queued", round: 1 }, 1_003).ok);
  assert.ok(queues.setState(item.id, { state: "sending" }, 1_004).ok);
  const retried = queues.markSent(item.id, "base", 0, 1_005);
  assert.ok(retried.ok);
  assert.equal(retried.item.state, "in_progress", "a new attempt captures its own runtime");
  assert.equal(retried.item.sentAt, 1_005);
  assert.equal(getQueueItem(item.id)?.firstDeliveredAt, 1_002);
});

test("a human edit can establish a new delivery time for the same item", () => {
  const registry = new Registry();
  const queues = new QueueManager(registry);
  seedSession(registry, "s-edit-delivery", "agent-edit-delivery");
  const item = queues.add("s-edit-delivery", "Implement heading counts", 1_000)!;
  assert.ok(queues.setState(item.id, { state: "sending" }, 1_001).ok);
  assert.ok(queues.markSent(item.id, "base", 0, 1_002).ok);
  assert.ok(queues.setState(item.id, { state: "in_progress" }, 1_003).ok);
  assert.equal(getQueueItem(item.id)?.firstDeliveredAt, 1_002);
  const queued = queues.setState(item.id, { state: "queued", round: 1 }, 1_004);
  assert.ok(queued.ok);
  assert.ok(queues.edit(item.id, "Output: mockups", queued.item.revision, 1_005).ok);
  assert.equal(getQueueItem(item.id)?.firstDeliveredAt, undefined);
  assert.ok(queues.setState(item.id, { state: "sending" }, 1_006).ok);
  assert.ok(queues.markSent(item.id, "base", 0, 1_007).ok);
  assert.ok(queues.setState(item.id, { state: "in_progress" }, 1_008).ok);
  assert.equal(getQueueItem(item.id)?.firstDeliveredAt, 1_007);
});

test("recover adopts a fix round's OWN send time, not the previous round's", () => {
  // The invariant this protects: a crash mid-`sending` never auto-retries and never
  // guesses - it escalates. That adjudication is `lastActivity > sentAt`, so a
  // `sentAt` left over from an EARLIER round makes every scrap of that round's work
  // look like a pickup of THIS round's prompt, and the escalation branch becomes
  // unreachable for every round >= 1.
  const registry = new Registry();
  const queues = new QueueManager(registry);
  seedSession(registry, "s-round", "agent-round");

  const T0 = 1_000_000;
  const item = queues.add("s-round", "add the retry", T0)!;
  assert.ok(item);

  // Round 0: delivered, and picked up.
  assert.ok(queues.setState(item.id, { state: "sending" }, T0).ok);
  assert.ok(queues.markSent(item.id, "abc1234", 0, T0).ok);

  // Verify raises a blocking gap, so the machine parks it back at `queued`. Nothing
  // clears `sentAt` - it is only ever set - so the round-0 stamp is still on the row.
  const T1 = T0 + 60_000;
  assert.ok(queues.setState(item.id, { state: "queued", round: 1 }, T1).ok);

  // Round 1's send is attempted... and the daemon dies before it can mark it sent.
  const T2 = T0 + 120_000;
  assert.ok(queues.setState(item.id, { state: "sending", round: 1 }, T2).ok);

  const T3 = T0 + 130_000;
  const r = queues.recover(item.id, T3);
  assert.ok(r.ok, "a sending item is adoptable");
  const adopted = (r as { ok: true; item: typeof item }).item;

  assert.equal(
    adopted.sentAt,
    T2,
    "the adopted send time must be THIS round's attempt, not round 0's delivery",
  );
  // The teeth: all of round 0's activity happened after T0. If `sentAt` were T0, the
  // pickup detector would read that stale activity as evidence this round's prompt
  // landed and skip the escalation entirely.
  assert.ok(
    (adopted.sentAt ?? 0) > T1,
    "round 0's activity must not be able to masquerade as a round-1 pickup",
  );
});

test("a round-0 send stamps sentAt at the `sending` write, before anything is typed", () => {
  // `updated_at` is not a proxy for "when this send was attempted": a reorder stamps
  // it on every row in the queue, in-flight ones included. Owning `sentAt` at the
  // write is what makes the crash window readable at all.
  const registry = new Registry();
  const queues = new QueueManager(registry);
  seedSession(registry, "s-zero", "agent-zero");

  const T0 = 2_000_000;
  const item = queues.add("s-zero", "do the thing", T0)!;
  assert.equal(item.sentAt, null, "a waiting item has never been sent");

  const T1 = T0 + 5_000;
  const sending = queues.setState(item.id, { state: "sending" }, T1);
  assert.ok(sending.ok);
  assert.equal(
    (sending as { ok: true; item: typeof item }).item.sentAt,
    T1,
    "the send attempt is stamped before the tmux write, which is what a crash leaves behind",
  );
});

test("a confirmed drain refusal restores only the matching resend's prior pickup time", (t) => {
  let draining = false;
  t.mock.getter(liveRun, "state", () => draining ? "draining" : "live");
  const registry = new Registry();
  const queues = new QueueManager(registry);
  seedSession(registry, "s-resend-drain", "agent-resend-drain");
  const item = queues.add("s-resend-drain", "do the thing", 100)!;
  assert.ok(queues.setState(item.id, { state: "sending", sendAttempts: 1 }, 110).ok);
  const sent = queues.markSent(item.id, "sha", 0, 120);
  assert.ok(sent.ok);
  assert.equal(sent.item.state, "awaiting_pickup");
  const resend = queues.setState(item.id, { state: "sending", sendAttempts: 2 }, 200);
  assert.ok(resend.ok);
  assert.equal(resend.item.sentAt, 200);
  assert.equal(queues.setState(item.id, { refundDrainedResendAt: 200 }, 210).ok, false);
  draining = true;
  assert.equal(queues.setState(item.id, { refundDrainedResendAt: 120 }, 211).ok, false);
  const restored = queues.setState(item.id, { refundDrainedResendAt: 200 }, 212);
  assert.ok(restored.ok);
  assert.equal(restored.item.state, "awaiting_pickup");
  assert.equal(restored.item.sentAt, sent.item.sentAt);
  assert.equal(restored.item.sendAttempts, 1);
});

test("crash recovery carries a normal resend's latest prewrite timestamp", () => {
  const registry = new Registry();
  const queues = new QueueManager(registry);
  seedSession(registry, "s-resend-crash", "agent-resend-crash");
  const item = queues.add("s-resend-crash", "do the thing", 100)!;
  assert.ok(queues.setState(item.id, { state: "sending", sendAttempts: 1 }, 110).ok);
  assert.ok(queues.markSent(item.id, "sha", 0, 120).ok);
  assert.ok(queues.setState(item.id, { state: "sending", sendAttempts: 2 }, 200).ok);

  const recovered = new QueueManager(registry).recover(item.id, 210);
  assert.ok(recovered.ok);
  assert.equal(recovered.item.sentAt, 200);
  assert.equal(recovered.item.recoveredAt, 210);
  assert.equal(recovered.item.sendAttempts, 2);
});

test("a reorder cannot move an in-flight item's recorded send time", () => {
  // The reorder renumbers the whole queue and stamps `updated_at` on every row it
  // touches. That must not be able to rewrite when a send was attempted.
  const registry = new Registry();
  const queues = new QueueManager(registry);
  seedSession(registry, "s-reorder", "agent-reorder");

  const T0 = 3_000_000;
  const flight = queues.add("s-reorder", "in flight", T0)!;
  const waiting = queues.add("s-reorder", "still waiting", T0)!;

  const T1 = T0 + 5_000;
  assert.ok(queues.setState(flight.id, { state: "sending" }, T1).ok);

  // The human drags the waiting item while the send is in flight.
  const T2 = T0 + 90_000;
  assert.ok(queues.reorder("s-reorder", [waiting.id, flight.id], T2).ok);

  const r = queues.recover(flight.id, T2 + 1_000);
  assert.ok(r.ok);
  assert.equal(
    (r as { ok: true; item: typeof flight }).item.sentAt,
    T1,
    "the send time survives an unrelated reorder",
  );
});

// ---- every declaring harness can be given a queue ----

test("add accepts only a hook-authorized Codex session", () => {
  const registry = new Registry();
  const queues = new QueueManager(registry);
  const codex = mkDiscovered("s-codex", { agent: "codex" });
  registry.applyDiscovery([codex]);

  assert.equal(queues.add("s-codex", "too early"), null);
  registry.applyHook({
    agent: "codex",
    event: "Stop",
    sessionId: "codex-launched",
    cwd: codex.cwd,
    transcriptPath: null,
    env: { tmuxPane: paneOf(codex) },
  });

  const item = queues.add("s-codex", "do the thing");
  assert.ok(item, "the write boundary must agree with tickTargets");
  assert.equal(queues.get("s-codex")?.items[0]?.intent, "do the thing");
});

// ---- re-attach is guarded at the WRITE, not by a hint round-tripped through a browser ----

test("re-attach refuses a source key a live session still holds", () => {
  // The hint is stale by construction: a sibling card's copy only re-resolves on the
  // next discovery sweep, and a browser tab holds whatever it last received over SSE
  // for longer still. So a click can arrive for a queue that has since come back to
  // life - and re-keying it would move an item Foreman just typed into a DIFFERENT
  // live session onto the wrong key, verifying it against the wrong transcript and
  // diff, and deleting the source row inside the transaction with no undo.
  const registry = new Registry();
  const queues = new QueueManager(registry);
  registry.applyDiscovery([
    mkDiscovered("s-live"),
    mkDiscovered("s-other", { cwd: "/repo" }),
  ]);
  registry.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: "agent-live",
    cwd: "/repo",
    transcriptPath: null,
    env: { tmuxPane: paneOf(registry.getSession("s-live")!) },
  });
  registry.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: "agent-other",
    cwd: "/repo",
    transcriptPath: null,
    env: { tmuxPane: paneOf(registry.getSession("s-other")!) },
  });

  const item = queues.add("s-live", "work on the live session")!;
  assert.equal(item.noteKey, "agent-live");

  // "agent-live" is held by a live session, so it is not orphaned and its queue is
  // not up for grabs - whatever a stale card believes.
  const r = queues.reattach("agent-live", "s-other");
  assert.equal(r.ok, false);
  assert.equal(
    queues.getByKey("agent-live")?.items.length,
    1,
    "the source queue is untouched by a refused re-attach",
  );
  assert.equal(queues.getByKey("agent-other"), null, "and nothing landed on the target");
});

test("re-attach still moves a genuinely orphaned queue, and heals BOTH cards", () => {
  // The guard must not break the affordance it protects: a `/clear` mints a new agent
  // session id, orphaning the queue keyed on the old one, and resuming it is the
  // entire point.
  const registry = new Registry();
  const queues = new QueueManager(registry);
  seedSession(registry, "s-cleared", "agent-old");

  const item = queues.add("s-cleared", "survive the clear")!;
  assert.equal(item.noteKey, "agent-old");

  // The `/clear`: same pane, new agent session id. The old key now belongs to nobody.
  registry.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: "agent-new",
    cwd: "/repo",
    transcriptPath: null,
    env: { tmuxPane: paneOf(registry.getSession("s-cleared")!) },
  });
  assert.equal(registry.getSession("s-cleared")?.agentSessionId, "agent-new");

  const r = queues.reattach("agent-old", "s-cleared");
  assert.ok(r.ok, "a genuinely orphaned queue re-attaches");
  assert.equal(queues.getByKey("agent-old"), null, "the source row is gone");
  assert.equal(queues.get("s-cleared")?.items[0]?.intent, "survive the clear");
  assert.equal(
    registry.getSession("s-cleared")?.queue?.openCount,
    1,
    "the target card sees the queue it just adopted",
  );
});

test("re-attach is refused before the sessions has ever been observed", () => {
  // "No live session holds this key" read off a map nobody has filled in is not a
  // finding. The daemon answers routes the instant it binds its port, so a tab that
  // survives a restart can land a click in exactly that window.
  const registry = new Registry();

  // A queue exists in the DB (it is durable), but no sweep has run in this registry.
  const fresh = new Registry();
  const freshQueues = new QueueManager(fresh);
  seedSession(fresh, "s-seed", "agent-seed");
  freshQueues.add("s-seed", "durable work");

  registry.applyDiscovery([mkDiscovered("s-target")]);
  registry.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: "agent-target",
    cwd: "/repo",
    transcriptPath: null,
    env: { tmuxPane: paneOf(registry.getSession("s-target")!) },
  });

  assert.ok(registry.sessionsObserved(), "applyDiscovery is what marks the sessions observed");

  // ...and a registry that has NOT swept refuses outright.
  const unswept = new Registry();
  const unsweptQueues = new QueueManager(unswept);
  unswept.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: "agent-seed-2",
    cwd: "/repo",
    transcriptPath: null,
    env: {},
  });
  assert.equal(unswept.sessionsObserved(), false);
  assert.equal(unsweptQueues.reattach("agent-seed", "s-target").ok, false);
});

// ---- clearQueue: the reset's "discard the whole batch" ----

test("clearQueue drops the whole queue and blanks the card's summary", () => {
  const registry = new Registry();
  const queues = new QueueManager(registry);
  seedSession(registry, "s-clear", "agent-clear");

  const a = queues.add("s-clear", "first task")!;
  queues.add("s-clear", "second task");
  // Drive one item in-flight - the state a per-item `remove` refuses, but a reset
  // takes anyway.
  assert.ok(queues.setState(a.id, { state: "sending" }, 1).ok);
  assert.equal(registry.getSession("s-clear")?.queue?.openCount, 2);

  assert.equal(registry.clearQueue(a.noteKey), true, "reports it cleared something");
  assert.equal(queues.get("s-clear"), null, "the queue is gone");
  assert.equal(registry.getSession("s-clear")?.queue, null, "and the card shows no queue");
  assert.equal(registry.clearQueue(a.noteKey), false, "a second clear finds nothing");
});
