// What is at stake: every stall is drawn in exactly one place. An idle stall is a card in Idle's
// Stalled section and is not an inbox row; every other stall is still a Stuck row. A helper that
// let an idle stall through to both, or to neither, would show one problem twice or lose it, and a
// dismissal keyed differently on the two surfaces would bring a dismissed stall back when the stall
// moves from one to the other.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isIdleStall, legacyStallFingerprint, stallFingerprint, type Stall, type StallFacts } from "../src/shared/stall.ts";
import { inboxStalls, NO_STALLED_DRAWN, NO_STALLED_SESSIONS, stalledSessions } from "../src/web/lib/stalled.ts";
import { captureStalls, currentStalls, stallsPollSignature } from "../src/web/lib/stalls.ts";
import { unstartedConfirmationText } from "../src/web/lib/workflow-unstarted.ts";
import { orderSessions, stalledInOrder } from "../src/web/lib/fleet-order.ts";
import { attentionDismissalKeys, foldAttention, stallDismissalKey } from "../src/web/lib/attention.ts";
import type { Session } from "../src/shared/types.ts";
import { mkSession, mkTaskSummary } from "./helpers/session-fixture.ts";
import { LADDER_SUMMARY } from "./helpers/workflow-ladder.ts";

function stall(sessionId: string, kind: Stall["kind"], fingerprint = `${kind}-${sessionId}`): Stall {
  return { sessionId, kind, forMs: 30 * 60_000, reason: `stall ${kind}`, fingerprint };
}

const IDLE_WORK = stall("s-idle", "unfinished-work");
const PARKED = stall("s-parked", "workflow-parked");
const SILENT = stall("s-silent", "silent-working");
const ESCALATED = stall("s-escalated", "escalated");
const ALL = [IDLE_WORK, PARKED, SILENT, ESCALATED];

test("only the two idle rules are idle stalls", () => {
  assert.deepEqual(ALL.filter(isIdleStall), [IDLE_WORK, PARKED]);
});

/** What App does: order the fleet with the stalls, then drop from the inbox only what Idle drew. */
function drawnBy(
  sessions: Session[],
  stalls: readonly Stall[],
  pinned: ReadonlySet<string> = new Set(),
  awaiting: ReadonlySet<string> = new Set(),
) {
  const order = orderSessions(
    sessions, new Set(), false, undefined, undefined, pinned, undefined, awaiting,
    stalledSessions(stalls, new Map()),
  );
  return stalledInOrder(order.groups);
}

const idleSession = (id: string) => mkSession({ id, name: id, state: "idle", activity: null });

test("Idle draws the idle stalls and the inbox keeps only the others", () => {
  assert.deepEqual([...stalledSessions(ALL, new Map()).keys()], ["s-idle", "s-parked"]);
  const sessions = ["s-idle", "s-parked", "s-silent", "s-escalated"].map(idleSession);
  const drawn = drawnBy(sessions, ALL);
  assert.deepEqual([...drawn].sort(), ["s-idle", "s-parked"]);
  assert.deepEqual(inboxStalls(ALL, drawn), [SILENT, ESCALATED]);
});

test("a pinned resident's idle stall is a Stalled card and leaves the inbox", () => {
  // The stall outranks the pin, so the pinned session is drawn under the Stalled rule and its
  // Stuck row goes, like any other idle stall.
  const sessions = [idleSession("s-idle"), idleSession("s-parked")];
  const drawn = drawnBy(sessions, ALL, new Set(["s-idle"]));
  assert.deepEqual([...drawn].sort(), ["s-idle", "s-parked"]);
  assert.deepEqual(inboxStalls(ALL, drawn), [SILENT, ESCALATED]);
});

test("an idle stall on a session the fleet does not hold keeps its Stuck row", () => {
  // A resident in the residents drawer is not on the fleet, so Idle cannot draw it: its stall stays
  // an inbox row rather than being shown nowhere.
  const onlyParked = drawnBy([idleSession("s-parked")], ALL);
  assert.deepEqual(inboxStalls(ALL, onlyParked), [IDLE_WORK, SILENT, ESCALATED]);
});

test("with nothing drawn in Idle the inbox keeps every stall, the same array", () => {
  assert.equal(inboxStalls(ALL, NO_STALLED_DRAWN), ALL);
  // Nothing drawn among these: the inbox's input is handed back untouched.
  const others = [SILENT, ESCALATED];
  assert.equal(inboxStalls(others, new Set(["s-idle"])), others);
});

test("a dismissed stall leaves the section until its facts change", () => {
  const key = stallDismissalKey(IDLE_WORK.sessionId, IDLE_WORK);
  const dismissed = new Map([[key.itemId, key.occurrence]]);
  assert.deepEqual([...stalledSessions(ALL, dismissed).keys()], ["s-parked"]);
  // New facts on the same session are a new stall, drawn again.
  const moved = { ...IDLE_WORK, fingerprint: "a different open task" };
  assert.deepEqual([...stalledSessions([moved], dismissed).keys()], ["s-idle"]);
  // Dismissals not read yet hide nothing.
  assert.deepEqual([...stalledSessions(ALL, null).keys()], ["s-idle", "s-parked"]);
  assert.equal(stalledSessions(undefined, null), NO_STALLED_SESSIONS);
});

test("a card and an inbox row dismiss a stall under one key", () => {
  // Folded as a Stuck row (as it is for a session the fleet does not hold), the row's dismissal key
  // is the card's.
  const session = mkSession({ id: IDLE_WORK.sessionId, name: "amber-lynx", state: "idle" });
  const fold = foldAttention({ sessions: [session], reviews: [], ensembles: [], stalls: [IDLE_WORK] });
  const row = fold.items.find((item) => item.kind === "session_stuck");
  assert.ok(row, "the idle stall is a Stuck row when Idle does not draw it");
  assert.deepEqual(attentionDismissalKeys(row), [stallDismissalKey(session.id, IDLE_WORK)]);
});

test("an unanswered idle escalation stays a Stuck row while working sessions stay out of the inbox", () => {
  // The inbox fold as App builds it: the stalls minus the ones Idle drew. Idle stalls are cards in
  // Idle, a working session's stall is never surfaced in the Inbox, and a non-working escalation
  // stays an inbox Stuck row.
  const sessions = [
    idleSession("s-idle"),
    idleSession("s-parked"),
    mkSession({ id: "s-silent", name: "s-silent", state: "working" }),
    idleSession("s-escalated"),
  ];
  const drawn = drawnBy(sessions, ALL);
  const fold = foldAttention({ sessions, reviews: [], ensembles: [], stalls: inboxStalls(ALL, drawn) });
  const stuck = fold.items.filter((item) => item.kind === "session_stuck");
  assert.deepEqual(
    stuck.map((item) => (item.kind === "session_stuck" ? `${item.session.id}:${item.stall.kind}` : "")).sort(),
    ["s-escalated:escalated"],
  );
});

test("an idle stall on a session inside a declared wait is a Stalled card and leaves the inbox", () => {
  // The stall outranks the wait, so the section draws it and the inbox fold has no row for it;
  // a waiting session with no stall stays under Awaiting and owes nothing.
  const sessions = [idleSession("s-idle"), idleSession("s-parked"), idleSession("s-calm")];
  const waiting = new Set(["s-idle", "s-calm"]);
  const drawn = drawnBy(sessions, ALL, new Set(), waiting);
  assert.deepEqual([...drawn].sort(), ["s-idle", "s-parked"]);
  const kept = inboxStalls(ALL, drawn);
  assert.deepEqual(kept, [SILENT, ESCALATED]);
  const fold = foldAttention({ sessions, reviews: [], ensembles: [], stalls: kept });
  assert.equal(fold.items.some((item) => item.kind === "session_stuck" && item.session.id === "s-idle"), false);
});

test("a legacy stall keeps its identity as it ages and renews after session activity", () => {
  const session = idleSession("s-idle");
  const legacy = { ...IDLE_WORK, fingerprint: undefined, reason: "idle 21m" };
  const older = { ...legacy, reason: "idle 22m", forMs: legacy.forMs + 60_000 };
  assert.deepEqual(stallDismissalKey(session.id, older), stallDismissalKey(session.id, legacy));
  assert.equal(legacyStallFingerprint(older, session), legacyStallFingerprint(legacy, session));
  assert.notEqual(legacyStallFingerprint(older, { ...session, lastActivity: 123 }), legacyStallFingerprint(legacy, session));
});

test("new session activity retires a cached legacy occurrence until a fresh poll confirms the stall", () => {
  const session = idleSession("s-idle");
  const legacy = { ...IDLE_WORK, fingerprint: undefined };
  const cached = captureStalls([legacy], [session]);
  const advanced = { ...session, lastActivity: 123 };
  assert.deepEqual(currentStalls(cached, [session]), cached);
  assert.deepEqual(currentStalls(cached, [advanced]), []);
  const fresh = captureStalls([legacy], [advanced]);
  assert.deepEqual(currentStalls(fresh, [advanced]), fresh);
  assert.notEqual(fresh[0]!.fingerprint, cached[0]!.fingerprint);
});

test("a cached open-task stall expires when the session changes or closes its task", () => {
  const task = mkTaskSummary();
  const session = { ...idleSession("s-idle"), task };
  const cached: Stall[] = [{ ...IDLE_WORK, facts: { kind: "unfinished-work", task, queueOpen: 0 } }];
  assert.equal(currentStalls(cached, [session]), cached);
  for (const changed of [mkTaskSummary({ id: "new-task" }), mkTaskSummary({ status: "done" }), null]) {
    assert.deepEqual(currentStalls(cached, [{ ...session, task: changed }]), []);
  }
});

test("a parked card expires when its run leaves that session, waiting state or round", () => {
  const session = idleSession(PARKED.sessionId);
  const run = { ...LADDER_SUMMARY, sessionId: session.id, status: "waiting_for_session" as const };
  const cached: Stall[] = [{ ...PARKED, workflowRunId: run.id, facts: {
    kind: "workflow-parked", runId: run.id, workflowName: run.workflowName, round: run.round, status: run.status,
    resubmittable: true, externalSource: null, unpushedCommits: 0,
  } }];
  assert.equal(currentStalls(cached, [session], [run]), cached);
  for (const runs of [[], [{ ...run, status: "running" as const }], [{ ...run, round: run.round + 1 }], [{ ...run, sessionId: null }]]) {
    assert.deepEqual(currentStalls(cached, [session], runs), []);
  }
});

test("a live workflow hold hides a cached stall before the next poll", () => {
  const task = mkTaskSummary();
  const session = { ...idleSession("s-idle"), task };
  const cached: Stall[] = [{ ...IDLE_WORK, facts: { kind: "unfinished-work", task, queueOpen: 0 } }];
  const run = { ...LADDER_SUMMARY, sessionId: session.id, status: "running" as const };
  assert.deepEqual(currentStalls(cached, [session], [run]), []);
  assert.equal(currentStalls(cached, [session], [{ ...run, status: "completed" }]), cached);
  assert.equal(currentStalls(cached, [session], [{ ...run, sessionId: "other" }]), cached);
});

test("a queue-only stall expires when the last open item leaves the session", () => {
  const cached: Stall[] = [{ ...IDLE_WORK, facts: { kind: "unfinished-work", task: null, queueOpen: 1 } }];
  assert.deepEqual(currentStalls(cached, [idleSession("s-idle")]), []);
});

test("a task-backed stall keeps the task and its current dismissal key when the queue drains", () => {
  const task = mkTaskSummary();
  const session = { ...idleSession("s-idle"), task };
  const facts: StallFacts = { kind: "unfinished-work", task: { id: task.id, title: task.title }, queueOpen: 2 };
  const remaining = { ...facts, queueOpen: 0 };
  const since = session.firstSeen;
  const cached = [{ ...IDLE_WORK, facts, since, fingerprint: stallFingerprint(facts, since) }];
  const current = currentStalls(cached, [session]);
  assert.deepEqual(current?.[0]?.facts, remaining);
  assert.equal(current?.[0]?.fingerprint, stallFingerprint(remaining, since));
});

test("a new activity episode retires an idle stall even if the session returns to the same task", () => {
  const session = { ...idleSession("s-idle"), lastActivity: 100 };
  const moved = { ...session, lastActivity: 200 };
  for (const kind of ["unfinished-work", "workflow-parked"] as const) {
    const raw = stall(session.id, kind);
    const earlier = captureStalls([raw], [session]);
    assert.deepEqual(currentStalls(earlier, [moved]), []);
    const late = captureStalls([{ ...raw, since: 100 }], [moved]);
    assert.deepEqual(currentStalls(late, [moved]), []);
    const fresh = captureStalls([{ ...raw, since: 200, fingerprint: "new-episode" }], [moved]);
    assert.equal(currentStalls(fresh, [moved]), fresh);
  }
});

test("entering working or starting immediately retires cached stalls of every kind before the next poll", () => {
  for (const state of ["working", "starting"] as const) {
    const activeIdle = mkSession({ id: "s-idle", name: "s-idle", state, lastActivity: 0 });
    const activeParked = mkSession({ id: "s-parked", name: "s-parked", state, lastActivity: 0 });
    const activeSilent = mkSession({ id: "s-silent", name: "s-silent", state, lastActivity: 0 });
    const activeEsc = mkSession({ id: "s-escalated", name: "s-escalated", state, lastActivity: 0 });
    assert.deepEqual(currentStalls(ALL, [activeIdle, activeParked, activeSilent, activeEsc]), []);
  }

  // An escalated stall stays valid while idle with `lastActivity: null` even if `firstSeen > since`,
  // matching the watcher and `detectStall`, and retires immediately once activity advances or the
  // note leaves `escalated`.
  const escalatedAt100 = { ...ESCALATED, since: 100 };
  const idleNullActivity = mkSession({ id: "s-escalated", name: "s-escalated", state: "idle", firstSeen: 500, lastActivity: null });
  assert.deepEqual(currentStalls([escalatedAt100], [idleNullActivity]), [escalatedAt100]);
  const idleAfterWork = mkSession({ id: "s-escalated", name: "s-escalated", state: "idle", lastActivity: 200 });
  assert.deepEqual(currentStalls([escalatedAt100], [idleAfterWork]), []);
  const idleNoteRetired = mkSession({
    id: "s-escalated", name: "s-escalated", state: "idle", lastActivity: 50,
    note: { purpose: null, brief: null, recommendation: null, disposition: "skipped", lastAction: null, handledMarker: null, updatedAt: 100 },
  });
  assert.deepEqual(currentStalls([escalatedAt100], [idleNoteRetired]), []);
});

test("board and inbox honor the old reason hash only for a fingerprintless daemon response", () => {
  const session = idleSession("s-parked");
  const legacy = { ...PARKED, fingerprint: undefined, reason: "Previous review" };
  const current = { ...legacy, fingerprint: "daemon-episode" };
  const dismissed = new Map([["stuck:s-parked", "f782ee25"]]);
  for (const [raw, visible] of [[legacy, false], [current, true]] as const) {
    const stalls = captureStalls([raw], [session]);
    assert.equal(stalledSessions(stalls, dismissed).has(session.id), visible);
    const fold = foldAttention({ sessions: [session], reviews: [], ensembles: [], stalls, dismissed });
    assert.equal(fold.items.some(item => item.kind === "session_stuck"), visible);
    assert.notEqual(stallDismissalKey(session.id, stalls[0]!).occurrence, "f782ee25");
  }
});

test("the poll re-renders when an unstarted-workflow row arms or is held under the same dismissal key", () => {
  // The row keeps its episode's dismissal key and its sentence while its countdown arms and is
  // held, so only its facts say what changed. A poll that ignored them drew the stale notice.
  const facts: Extract<StallFacts, { kind: "workflow-unstarted" }> = {
    kind: "workflow-unstarted", bindingId: "b1", workflowVersionId: "v1", workflowName: "Review", workflowVersion: 1,
    episodeKey: "intent:1:1", generation: 1, cause: "artifact_only", mode: "notice", dueAt: null, heldAt: null,
    refusal: null, refusalCode: null, objective: "Ship it", foremanRunning: true,
  };
  const row: Stall = {
    sessionId: "s", kind: "workflow-unstarted", forMs: 60_000, since: 1, reason: "Review v1 has not started",
    fingerprint: "episode-key", facts,
  };
  const notice = stallsPollSignature([row]);
  assert.equal(stallsPollSignature([{ ...row, forMs: 120_000 }]), notice, "a row that only ages is unchanged");
  const armed = stallsPollSignature([{ ...row, facts: { ...facts, mode: "auto", dueAt: 61_000 } }]);
  assert.notEqual(armed, notice, "arming the countdown is a change");
  // Only `heldAt` moves, so a signature that ignored it would read the held row as the armed one.
  assert.notEqual(stallsPollSignature([{ ...row, facts: { ...facts, mode: "auto", dueAt: 61_000, heldAt: 70_000 } }]), armed,
    "Hold is a change");
});

test("the bind dialog's Hold confirmation describes only the instruction it held", () => {
  const held = { text: "Held auto-submit for this instruction.", episodeKey: "intent:1:1" };
  assert.equal(unstartedConfirmationText(held, { episodeKey: "intent:1:1" }), held.text);
  assert.equal(unstartedConfirmationText(held, { episodeKey: "intent:2:2" }), null, "the Hold line outlived its instruction");
  assert.equal(unstartedConfirmationText(held, null), null);
  const started = { text: "Accepted the intent and started Review v1.", episodeKey: null };
  assert.equal(unstartedConfirmationText(started, null), started.text, "an unscoped confirmation hid once the row left");
  assert.equal(unstartedConfirmationText(null, { episodeKey: "intent:1:1" }), null);
});

test("acting on one of two stuck sessions clears only that session and keeps the other listed with accurate counts", () => {
  const s1 = mkSession({ id: "s-esc-1", name: "Esc One", state: "idle", lastActivity: 100 });
  const s2 = mkSession({ id: "s-esc-2", name: "Esc Two", state: "idle", lastActivity: 100 });
  const stuck1: Stall = { ...stall("s-esc-1", "escalated"), since: 100 };
  const stuck2: Stall = { ...stall("s-esc-2", "escalated"), since: 100 };
  const all = [stuck1, stuck2];

  const before = foldAttention({
    sessions: [s1, s2],
    reviews: [],
    ensembles: [],
    stalls: currentStalls(all, [s1, s2]),
    inboxRules: true,
    now: 200,
  });
  assert.deepEqual(before.items.map((item) => item.id).sort(), ["stuck:s-esc-1", "stuck:s-esc-2"]);
  assert.equal(before.total, 2);

  // Prompting s1 transitions it to working; s2 remains idle and stuck.
  const afterSessions = [{ ...s1, state: "working" as const, lastActivity: 200 }, s2];
  const live = currentStalls(all, afterSessions);
  assert.deepEqual(live?.map((entry) => entry.sessionId), ["s-esc-2"]);
  const after = foldAttention({
    sessions: afterSessions,
    reviews: [],
    ensembles: [],
    stalls: live,
    inboxRules: true,
    now: 200,
  });
  assert.deepEqual(after.items.map((item) => item.id), ["stuck:s-esc-2"]);
  assert.equal(after.total, 1);
});
