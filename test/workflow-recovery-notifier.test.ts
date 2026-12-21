import { recoveryReceipt } from "../src/server/workflows/recovery-receipt.ts";
/**
 * What is at stake: a session that owns a stopped run is told once per stop, never twice, and
 * only while the flag is on; and the question it raised is taken back when the run moves
 * on, so the dashboard and the session never both hold a live prompt for a decision already made.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import type { ReviewItem } from "../src/shared/types.ts";

const home = tempDir("mission-recovery-notes-");
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { WorkflowStore } = await import("../src/server/workflows/store.ts");
const { WorkflowRecoveryNotifier, staleRecoveryMarker } = await import("../src/server/workflows/recovery-notifier.ts");
const { recoveryChoicesFor, recoveryQuestionMarker } = await import("../src/shared/workflow-recovery-moves.ts");
const { withWorkflowRecovery } = await import("./helpers/workflow-recovery.ts");

const db = openDb();
// The claim table references runs; this file exercises the claim itself, not run storage.
db.exec("PRAGMA foreign_keys = OFF");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function detail(phase: string, round: number, status: "blocked" | "running" = "blocked") {
  return withWorkflowRecovery({
    summary: { id: "run-1", status, phase, round, maxRepairRounds: 5, workflowName: "Release review", workflowVersion: 2, gatePrNumber: null },
    binding: { id: "binding-1", workflowVersionId: "v", deliveryMode: "live", state: "active", sessionId: "session-1", sessionName: "S", noteKey: "note-1" },
    version: { completionPolicy: { kind: "none" } },
    run: { id: "run-1", bindingId: "binding-1", status, currentPhase: phase, workflowVersionId: "v", gateState: null },
    submissions: [{ id: "s1", round, segment: 0, mode: "full_workflow", status: "running", triggerSource: "manual", triggerKey: "k", createdAt: 1 }],
    attempts: [], deliveries: [], events: [], externalSource: null, inspectorGate: null, resumption: null,
  } as never);
}

function harness(options: { enabled?: boolean; state?: ReturnType<typeof detail>; sendOk?: boolean; outbox?: false } = {}) {
  const store = new WorkflowStore(db);
  const reads = { count: 0 };
  const world = { current: options.state ?? detail("round_limit", 6) };
  const sent: Array<{ sessionId: string; text: string }> = [];
  const questions: Array<{ id: string; body: string; waitMode: "message" | "call"; sessionId?: string }> = [];
  const withdrawnBy: string[] = [];
  const withdrawn: string[] = [];
  const notifier = new WorkflowRecoveryNotifier({
    registry: { getSession: (id: string) => (id === "session-1" ? { id, state: "idle", agentSessionId: "note-1" } : undefined) } as never,
    store: {
      getRunMetadata: () => world.current.run,
      getBinding: () => world.current.binding,
      claimRecoveryNote: (runId: string, phase: string, round: number) => store.claimRecoveryNote(runId, phase, round),
      recoveryNoteRecorded: (runId: string, phase: string, round: number) => store.recoveryNoteRecorded(runId, phase, round),
      currentRound: () => world.current.summary.round,
    } as never,
    run: () => { reads.count += 1; return { kind: "found", detail: world.current }; },
    outbox: () => options.outbox === false ? null : ({
      submitWorkflowRecoveryNote: (sessionId, text) => {
        if (options.sendOk === false) return { ok: false, error: "busy" };
        sent.push({ sessionId, text });
        return { ok: true };
      },
    }),
    reviews: () => ({
      openAsks: () => questions.map((q) => ({ sessionId: "session-1", ...q })).filter((q) => !withdrawn.includes(q.id)) as unknown as ReviewItem[],
      withdrawQuestion: (session: string, id: string) => { withdrawn.push(id); withdrawnBy.push(session); },
    }),
    enabled: () => options.enabled !== false,
  });
  return { notifier, world, sent, questions, withdrawn, withdrawnBy, store, reads };
}

test("a blocked run's owning session gets one note naming the run, however often it is re-evaluated", () => {
  const { notifier, sent } = harness();
  notifier.consider("run-1");
  notifier.consider("run-1");
  notifier.consider("run-1");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.sessionId, "session-1");
  assert.match(sent[0]!.text, /run-1/);
  assert.match(sent[0]!.text, /recoveryChoices/);
});

test("a daemon restart does not repeat the note, but a new phase or round does", () => {
  const first = harness({ state: detail("round_limit", 8) });
  first.notifier.consider("run-1");
  assert.equal(first.sent.length, 1);
  // A fresh notifier over the same database is a restarted daemon.
  const restarted = harness({ state: detail("round_limit", 8) });
  restarted.notifier.consider("run-1");
  assert.equal(restarted.sent.length, 0, "the same run, phase and round never produces a second note");
  restarted.world.current = detail("round_limit", 9);
  restarted.notifier.consider("run-1");
  assert.equal(restarted.sent.length, 1, "a new stop is announced");
});

test("a stop whose note is queued, or with no outbox, is not read again while no question is open", () => {
  // A blocked run is published on every sweep and state change, and its detail reads every
  // submission's payload, which can be megabytes. Only an evaluation that can act may read it.
  const { notifier, sent, reads } = harness({ state: detail("round_limit", 14) });
  notifier.consider("run-1");
  assert.equal(sent.length, 1);
  assert.equal(reads.count, 1, "the first evaluation reads the detail to build the note");
  notifier.consider("run-1");
  notifier.consider("run-1");
  assert.equal(reads.count, 1, "the queued stop is not read again");
  const offline = harness({ state: detail("round_limit", 15), outbox: false });
  offline.notifier.consider("run-1");
  assert.equal(offline.reads.count, 0, "with no outbox there is nothing to send, so nothing is read");
  assert.equal(offline.sent.length, 0);
});

test("with the flag off nothing is sent", () => {
  const { notifier, sent } = harness({ enabled: false, state: detail("round_limit", 10) });
  notifier.consider("run-1");
  assert.equal(sent.length, 0);
});

test("a note that could not be queued gives its claim back so the next evaluation retries", () => {
  const failing = harness({ state: detail("round_limit", 11), sendOk: false });
  failing.notifier.consider("run-1");
  assert.equal(failing.sent.length, 0);
  const retry = harness({ state: detail("round_limit", 11) });
  retry.notifier.consider("run-1");
  assert.equal(retry.sent.length, 1);
});

test("a run that is not stopped is not announced", () => {
  const { notifier, sent } = harness({ state: detail("persona_review", 12, "running") });
  notifier.consider("run-1");
  assert.equal(sent.length, 0);
});

test("the session's open question is withdrawn once the run has moved on, and kept while it is current", () => {
  const stopped = detail("round_limit", 13);
  const key = recoveryChoicesFor(stopped)!.key;
  const { notifier, world, questions, withdrawn } = harness({ state: stopped });
  questions.push({ id: "q1", body: `Pick one.\n\n${recoveryQuestionMarker(key)}`, waitMode: "message" });
  notifier.consider("run-1");
  assert.deepEqual(withdrawn, [], "a question for the current stop stays open");
  // The operator acted in the dashboard: the run is no longer stopped there.
  world.current = detail("persona_review", 14, "running");
  notifier.consider("run-1");
  assert.deepEqual(withdrawn, ["q1"]);
});

test("a question that waits in a call is never withdrawn out from under its call", () => {
  const stopped = detail("round_limit", 15);
  const key = recoveryChoicesFor(stopped)!.key;
  const { notifier, world, questions, withdrawn } = harness({ state: stopped });
  questions.push({ id: "q2", body: recoveryQuestionMarker(key), waitMode: "call" });
  world.current = detail("persona_review", 16, "running");
  notifier.consider("run-1");
  assert.deepEqual(withdrawn, []);
});

test("the store records a stop exactly once", () => {
  const store = new WorkflowStore(db);
  assert.equal(store.claimRecoveryNote("run-x", "round_limit", 3), true);
  assert.equal(store.claimRecoveryNote("run-x", "round_limit", 3), false);
  assert.equal(store.claimRecoveryNote("run-x", "round_limit", 4), true);
  assert.equal(store.recoveryNoteRecorded("run-x", "round_limit", 3), true);
  assert.equal(store.recoveryNoteRecorded("run-x", "round_limit", 5), false);
});

test("a question registered for an offer the run has overtaken is caught before any card opens", () => {
  const stopped = detail("round_limit", 20);
  const key = recoveryChoicesFor(stopped)!.key;
  const body = `Pick one.\n\n${recoveryQuestionMarker(key)}`;
  const manager = (current: ReturnType<typeof detail>) => ({ run: () => ({ kind: "found" as const, detail: current }) });
  assert.equal(staleRecoveryMarker(body, manager(stopped)), null, "the current offer is accepted");
  assert.equal(staleRecoveryMarker(body, manager(detail("persona_review", 21, "running"))), key, "the dashboard acted first");
  assert.equal(staleRecoveryMarker("no marker here", manager(stopped)), null, "other questions are untouched");
  assert.equal(staleRecoveryMarker(body, null), null);
  assert.equal(staleRecoveryMarker(body, { run: () => ({ kind: "missing" as const }) }), key, "a run whose record is gone offers nothing");
});

test("a marker quoted inside other text is not a recovery question", () => {
  const gone = { run: () => ({ kind: "missing" as const }) };
  assert.equal(staleRecoveryMarker("The diff adds `[workflow-recovery:run-9:p:1:retry]` to the docs.", gone), null);
  assert.equal(staleRecoveryMarker("Example:\n    code [workflow-recovery:run-9:p:1:retry] here", gone), null);
  assert.equal(staleRecoveryMarker("Pick one.\n\n[workflow-recovery:run-9:p:1:retry]", gone), "run-9:p:1:retry", "the marker on its own line still counts");
});

test("the store finds a recorded request id beyond any page of events", () => {
  const store = new WorkflowStore(db);
  const insert = db.prepare("INSERT INTO workflow_events (run_id, ts, event_kind, payload_json) VALUES (?, ?, ?, ?)");
  insert.run("run-long", 1, "repair_rounds_granted", JSON.stringify({ requestId: "recovery-old@x", rounds: 2 }));
  for (let i = 0; i < 250; i += 1) insert.run("run-long", 2 + i, "note", "{}");
  assert.equal(!!recoveryReceipt(store, "run-long", "recovery-old@x"), true);
  assert.equal(!!recoveryReceipt(store, "run-long", "recovery-other"), false);
  assert.equal(!!recoveryReceipt(store, "another-run", "recovery-old@x"), false);
  assert.equal(!!recoveryReceipt(store, "run-long", "recovery-old"), false, "a prefix of a recorded id is not that id");
});

test("a question another session filed for the run is withdrawn from that session's inbox", () => {
  const stopped = detail("round_limit", 15);
  const key = recoveryChoicesFor(stopped)!.key;
  const { notifier, world, questions, withdrawn, withdrawnBy } = harness({ state: stopped });
  // A session with Control other sessions asked about a run it does not own.
  questions.push({ id: "q-ctl", sessionId: "controller-1", body: `Pick one.\n\n${recoveryQuestionMarker(key)}`, waitMode: "message" });
  notifier.consider("run-1");
  assert.deepEqual(withdrawn, []);
  world.current = detail("persona_review", 16, "running");
  notifier.consider("run-1");
  assert.deepEqual(withdrawn, ["q-ctl"]);
  assert.deepEqual(withdrawnBy, ["controller-1"], "withdrawn as the session that filed it");
});

test("the note is queued before the stop is recorded, so a crash in between repeats it rather than losing it", () => {
  const stopped = detail("round_limit", 17);
  const h = harness({ state: stopped });
  let recordedAtSend: boolean | null = null;
  const send = h.notifier as unknown as { deps: { outbox: () => { submitWorkflowRecoveryNote: (s: string, t: string) => { ok: boolean } } } };
  const original = send.deps.outbox();
  send.deps.outbox = () => ({
    submitWorkflowRecoveryNote: (s, t) => {
      recordedAtSend = h.store.recoveryNoteRecorded("run-1", "round_limit", 17);
      return original.submitWorkflowRecoveryNote(s, t);
    },
  });
  h.notifier.consider("run-1");
  assert.equal(recordedAtSend, false, "nothing is recorded until the outbox has the note");
  assert.equal(h.store.recoveryNoteRecorded("run-1", "round_limit", 17), true);
});

for (const kind of ["capture", "mapping", "pr_draft"] as const) {
  test(`pending ${kind} repair owns the session until it stalls or exhausts its budget`, () => {
    const phase = kind === "capture"
      ? "image_evidence_capture"
      : kind === "pr_draft"
        ? "pull_request_draft_capture"
        : "evidence_reconciliation_error";
    const pending = detail(phase, 3);
    const preparationRecovery = { kind, submissionId: "s1", attempts: 0, limit: 2, state: "pending",
      retryAt: kind === "mapping" ? Date.now() + 30_000 : null };
    pending.run.gateState = { preparationRecovery };
    const h = harness({ state: pending });
    h.notifier.consider("run-1");
    assert.deepEqual(h.sent, []);
    assert.equal(recoveryChoicesFor(pending), null);
    assert.equal(h.reads.count, 0);
    h.questions.push({ id: "old", waitMode: "message", body: recoveryQuestionMarker("run-1:old:3:resubmit") });
    h.notifier.consider("run-1");
    assert.deepEqual(h.withdrawn, ["old"]);
    assert.deepEqual(h.sent, []);
    preparationRecovery.state = kind === "mapping" ? "exhausted" : "stalled";
    h.notifier.consider("run-1");
    assert.equal(h.sent.length, 1);
  });
}

test("Inbox takeover replaces marked message asks across runs, rejects late asks and keeps calls", async () => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { isRecoveryNoteText } = await import("../src/shared/workflow-recovery-moves.ts");
  const { notifier, questions, withdrawn, sent, world } = harness({ state: detail("round_limit", 50) });
  const key = recoveryChoicesFor(world.current)!.key;
  const body = recoveryQuestionMarker(key);
  questions.push({ id: "old", body, waitMode: "message" }, { id: "call", body, waitMode: "call" },
    { id: "unrelated", body: "Which build?", waitMode: "message" });
  applyFeatureFlagIntent({ kind: "flag", id: "workflow-inbox-cards", enabled: true });
  try {
    notifier.withdrawReplaced();
    assert.deepEqual(withdrawn, ["old"]);
    assert.equal(staleRecoveryMarker(body, null), key);
    assert.equal(recoveryChoicesFor(world.current, true)!.ask, null);
    questions.push({ id: "other", body: recoveryQuestionMarker("other:phase:2"), sessionId: "other", waitMode: "message" });
    notifier.consider("run-1");
    assert.deepEqual(withdrawn, ["old", "other"]);
    assert.match(sent[0]!.text, /Your operator has been asked in the Mission Control Inbox. Do not file a recovery question; carry on or wait./);
    assert.ok(isRecoveryNoteText(sent[0]!.text));
  } finally {
    applyFeatureFlagIntent({ kind: "flag", id: "workflow-inbox-cards", enabled: false });
  }
});
