import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Session } from "../src/shared/types.ts";
import { INTENT_HISTORY_LIMIT, INTENT_NOTICE_LEAD, revertableIntentChange, type SessionIntentChange } from "../src/shared/intent.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// The intent change log (docs/plans/editable-intent, phase 1): one writer for every change to a
// Goal's objective (contract C2), one row per change with who or what made it, the operator's
// edit and revert (`editIntent`), the intent notice (C4), and the log's retention.

const home = tempDir("mission-intent-change-log-");
process.env.MISSION_HOME = home;
process.env.MISSION_PI_EXTENSION = join(home, "missing-extension.js");

const db = await import("../src/server/db.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { editIntent, INTENT_EDIT_ERRORS } = await import("../src/server/intent/edit.ts");
const { bindIntentNoticeOutbox } = await import("../src/server/intent/notice.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});
afterEach(() => bindIntentNoticeOutbox(null));

db.openDb();

type RegistryT = InstanceType<typeof Registry>;
const OPERATOR = { actor: "human", surface: "browser" } as const;

function sdkSession(registry: RegistryT, name: string): Session {
  return registry.registerSdkSession({
    id: `sdk:${name}`,
    agent: "claude",
    name,
    cwd: `/wt/${name}`,
    agentSessionId: `agent:${name}`,
  });
}

/** A session whose Goal has its opening objective, through the real capture and refiner path. */
function opened(registry: RegistryT, name: string, objective = "Ship the parser"): Session {
  const s = sdkSession(registry, name);
  registry.captureAcceptedPrompt(s.id, objective, `agent:${name}`);
  registry.resolveGoal(s.id, {
    objective, text: objective, source: "model", relationship: "initial", rationale: "opening request",
    objectiveVersion: 1, resolvedPromptRevision: 1, pendingPrompts: [],
  }, objective);
  return s;
}

const history = (s: Session): SessionIntentChange[] => db.loadSessionIntentChanges(noteKeyFor(s));

/** Collects every notice the outbox is asked to queue. */
function outbox(ok = true): Array<{ sessionId: string; text: string }> {
  const sent: Array<{ sessionId: string; text: string }> = [];
  bindIntentNoticeOutbox({ submitIntentNotice: (sessionId, text) => (sent.push({ sessionId, text }), { ok }) });
  return sent;
}

test("each writer logs one row naming its origin and actor, and an unchanged objective logs none", () => {
  const registry = new Registry();
  const s = opened(registry, "writer-origins");
  const key = `agent:writer-origins`;
  // The seed and the refiner's `initial` verdict on the same text: one opening row, not two.
  assert.deepEqual(history(s).map((c) => [c.origin, c.actor, c.objectiveVersion, c.clicked]), [["opening", "daemon", 1, false]]);
  assert.equal(history(s)[0]!.previousObjective, null);
  assert.equal(history(s)[0]!.instruction, "Ship the parser");

  registry.captureAcceptedPrompt(s.id, "also cover the lexer", key);
  registry.resolveGoal(s.id, {
    objective: "Ship the parser and the lexer", text: "Ship the parser and the lexer", source: "model",
    relationship: "amend", rationale: "adds the lexer", objectiveVersion: 2, resolvedPromptRevision: 2, pendingPrompts: [],
  }, "also cover the lexer");
  registry.captureAcceptedPrompt(s.id, "actually just write the docs", key);
  registry.resolveGoal(s.id, {
    objective: "Write the docs", text: "Write the docs", source: "model",
    relationship: "replace", rationale: "a new deliverable", objectiveVersion: 3, resolvedPromptRevision: 3, pendingPrompts: [],
  }, "actually just write the docs");
  registry.captureAcceptedPrompt(s.id, "keep it tidy", key);
  registry.resolveGoal(s.id, {
    relationship: "steer", rationale: "steering", resolvedPromptRevision: 4, pendingPrompts: [],
  }, "keep it tidy");

  const rows = history(s);
  assert.deepEqual(rows.map((c) => [c.origin, c.actor, c.objectiveVersion]), [
    ["replace_auto", "classifier", 3],
    ["amend_auto", "classifier", 2],
    ["opening", "daemon", 1],
  ], "the steering verdict left the objective alone, so it logged nothing");
  assert.equal(rows[0]!.previousObjective, "Ship the parser and the lexer");
  assert.equal(rows[0]!.previousVersion, 2);
  assert.equal(rows[0]!.instruction, "actually just write the docs");
  assert.ok(rows.every((c) => !c.clicked && c.surface === null));
});

test("the refiner's rewrite of the raw opening is logged as the classifier's opening", () => {
  const registry = new Registry();
  const s = sdkSession(registry, "writer-refined-opening");
  registry.captureAcceptedPrompt(s.id, "pls fix the parser thx", "agent:writer-refined-opening");
  registry.resolveGoal(s.id, {
    objective: "Fix the parser", text: "Fix the parser", source: "model", relationship: "initial",
    rationale: "opening request", objectiveVersion: 1, resolvedPromptRevision: 1, pendingPrompts: [],
  }, "pls fix the parser thx");
  assert.deepEqual(history(s).map((c) => [c.origin, c.actor, c.previousObjective]), [
    ["opening", "classifier", "pls fix the parser thx"],
    ["opening", "daemon", null],
  ]);
});

test("only a handoff-line difference is logged as handoff_update", () => {
  const registry = new Registry();
  const s = opened(registry, "writer-handoff");
  registry.captureAcceptedPrompt(s.id, "do not hand off without me", "agent:writer-handoff");
  registry.resolveGoal(s.id, {
    objective: "Ship the parser\nAutomatic handoff: operator only", text: "Ship the parser", source: "model",
    relationship: "amend", rationale: "a handoff restriction", objectiveVersion: 2, resolvedPromptRevision: 2, pendingPrompts: [],
  }, "do not hand off without me");
  assert.equal(history(s)[0]!.origin, "handoff_update");
});

test("upsertGoal refuses an objective change, and persist joins an open transaction", () => {
  const registry = new Registry();
  const s = opened(registry, "writer-guard");
  assert.throws(() => registry.upsertGoal(s.id, { objective: "Something else" }), /applyIntentChange/);
  // The same objective is not a change.
  registry.upsertGoal(s.id, { objective: "Ship the parser", focus: "the parser" });
  assert.equal(history(s).length, 1);

  const prepared = registry.prepareIntentChange(s.id, {
    patch: { objective: "Rolled back", objectiveVersion: 2 }, origin: "operator_edit", actor: "human", clicked: true,
  })!;
  const d = db.openDb();
  d.exec("BEGIN IMMEDIATE");
  const row = prepared.persist();
  assert.ok(row);
  d.exec("ROLLBACK");
  // The caller's rollback took the Goal row and the log row with it: persist did not commit alone.
  assert.equal(history(s).length, 1);
  assert.equal(db.getSessionIntentChange(row.id), null);
});

test("a relayed amendment logs exactly one clicked row from the desktop", () => {
  const registry = new Registry();
  const s = opened(registry, "writer-relayed");
  const prepared = registry.prepareConfirmedAmendment(s.id, "also add tests", "Ship the parser with tests", "sdk:other", "review-1");
  prepared.persist();
  prepared.publish();
  const rows = history(s);
  assert.equal(rows.length, 2);
  assert.deepEqual(
    [rows[0]!.origin, rows[0]!.source, rows[0]!.actor, rows[0]!.surface, rows[0]!.clicked, rows[0]!.reviewId],
    ["relayed_amendment", "relayed", "human", "desktop", true, "review-1"],
  );
  const goal = registry.getGoal(s.id)!;
  assert.equal(goal.operatorConfirmedVersion, goal.objectiveVersion);
});

test("an operator edit replaces the intent, logs a clicked row, confirms it and sends the notice", () => {
  const registry = new Registry();
  const s = opened(registry, "edit-ok");
  const sent = outbox();
  const before = Date.now();
  const result = editIntent(registry, s.id, { objective: "  Ship the parser and its docs  ", expectedObjectiveVersion: 1 }, OPERATOR);
  assert.ok(result.ok);
  assert.equal(result.goal.objective, "Ship the parser and its docs");
  assert.equal(result.goal.objectiveVersion, 2);
  assert.equal(result.goal.relationship, "replace");
  assert.match(result.goal.rationale ?? "", /^Edited by you:/);
  assert.equal(result.goal.operatorConfirmedVersion, 2);
  assert.ok((result.goal.operatorConfirmedAt ?? 0) >= before);
  assert.equal(result.notice, "sent", "the caller learns the session was told");
  const stored = db.getSessionGoal(noteKeyFor(s))!;
  assert.deepEqual([stored.objective, stored.objectiveVersion, stored.relationship, stored.operatorConfirmedVersion],
    ["Ship the parser and its docs", 2, "replace", 2], "the edit is persisted, not only held in memory");
  const row = history(s)[0]!;
  assert.deepEqual([row.origin, row.actor, row.surface, row.clicked, row.notice], ["operator_edit", "human", "browser", true, "sent"]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.sessionId, s.id);
  assert.ok(sent[0]!.text.startsWith(INTENT_NOTICE_LEAD));
  assert.match(sent[0]!.text, /Version 2 is now the intent/);
  assert.match(sent[0]!.text, /Ship the parser and its docs/);
});

test("a session that cannot take the notice records it as skipped", () => {
  const registry = new Registry();
  const s = opened(registry, "edit-skipped");
  outbox(false);
  const result = editIntent(registry, s.id, { objective: "Ship it differently", expectedObjectiveVersion: 1 }, OPERATOR);
  assert.ok(result.ok);
  assert.equal(result.notice, "skipped", "the caller learns the session was not told, so the tab can say so");
  assert.equal(history(s)[0]!.notice, "skipped");
});

test("an edit refuses a stale version, an empty or unchanged text, and records waiting instructions as steering", () => {
  const registry = new Registry();
  const s = opened(registry, "edit-refusals");
  outbox();
  const stale = editIntent(registry, s.id, { objective: "Anything", expectedObjectiveVersion: 7 }, OPERATOR);
  assert.deepEqual(stale.ok ? null : [stale.status, stale.error], [409, INTENT_EDIT_ERRORS.stale]);
  const empty = editIntent(registry, s.id, { objective: "   ", expectedObjectiveVersion: 1 }, OPERATOR);
  assert.deepEqual(empty.ok ? null : empty.status, 400);
  const same = editIntent(registry, s.id, { objective: "Ship the parser", expectedObjectiveVersion: 1 }, OPERATOR);
  assert.deepEqual(same.ok ? null : [same.status, same.error], [400, INTENT_EDIT_ERRORS.unchanged]);
  assert.equal(history(s).length, 1, "a refused edit logs nothing");

  // An instruction still waiting for the refiner is superseded by the edit and kept as steering.
  registry.captureAcceptedPrompt(s.id, "and the formatter", "agent:edit-refusals");
  const result = editIntent(registry, s.id, { objective: "Ship the parser and the formatter", expectedObjectiveVersion: 1 }, OPERATOR);
  assert.ok(result.ok);
  assert.equal(result.goal.resolvedPromptRevision, result.goal.promptRevision);
  const steering = registry.getGoalSteering(s.id, result.goal.resolvedPromptRevision);
  assert.equal(steering.at(-1)?.instruction, "and the formatter");
  assert.match(steering.at(-1)?.rationale ?? "", /^Superseded by your edit:/);
});

for (const [kind, instruction] of [
  ["a standalone handoff release", "Resume automatic handoff"],
  ["a new handoff restriction", "Do not open a PR."],
] as const) test(`an edit is refused while ${kind} waits to be reconciled, and nothing is written`, () => {
  const registry = new Registry();
  const name = `edit-handoff-${kind.split(" ").at(-1)}`;
  const s = opened(registry, name);
  const sent = outbox();
  // The handoff instruction is captured but not yet resolved: an edit must not settle it as steering.
  registry.captureAcceptedPrompt(s.id, instruction, `agent:${name}`);
  const before = structuredClone(registry.getGoal(s.id)!);
  assert.ok(before.resolvedPromptRevision < before.promptRevision, "precondition: the instruction is waiting");
  const rowsBefore = history(s).length;

  const result = editIntent(registry, s.id, { objective: "Ship the parser and the docs", expectedObjectiveVersion: 1 }, OPERATOR);
  assert.equal(result.ok, false);
  assert.deepEqual(result.ok ? null : [result.status, result.error], [409, INTENT_EDIT_ERRORS.handoffPending]);
  assert.equal(result.ok ? null : result.goal?.objectiveVersion, 1, "the refusal carries the Goal it saw");

  assert.deepEqual(registry.getGoal(s.id), before, "the Goal is unchanged");
  assert.deepEqual(db.getSessionGoal(noteKeyFor(s)), before, "and so is its stored row");
  assert.equal(history(s).length, rowsBefore, "no change-log row");
  assert.deepEqual(registry.getGoalSteering(s.id, before.promptRevision), [], "no steering recorded");
  assert.deepEqual(sent, [], "no notice sent");
});

test("only the newest text change, made with no click, can be reverted (C11)", () => {
  const registry = new Registry();
  const s = opened(registry, "revert");
  const sent = outbox();
  // The opening has no earlier text to go back to.
  assert.equal(revertableIntentChange(history(s)), null);

  registry.captureAcceptedPrompt(s.id, "add the lexer", "agent:revert");
  registry.resolveGoal(s.id, {
    objective: "Ship the parser and the lexer", text: "Ship the parser and the lexer", source: "model",
    relationship: "amend", rationale: "adds the lexer", objectiveVersion: 2, resolvedPromptRevision: 2, pendingPrompts: [],
  }, "add the lexer");
  const amend = revertableIntentChange(history(s));
  assert.equal(amend?.origin, "amend_auto");

  const older = history(s).at(-1)!;
  const refused = editIntent(registry, s.id, { revertChangeId: older.id, expectedObjectiveVersion: 2 }, OPERATOR);
  assert.deepEqual(refused.ok ? null : [refused.status, refused.error], [409, INTENT_EDIT_ERRORS.notRevertable]);

  const result = editIntent(registry, s.id, { revertChangeId: amend!.id, expectedObjectiveVersion: 2 }, OPERATOR);
  assert.ok(result.ok);
  assert.equal(result.goal.objective, "Ship the parser");
  assert.equal(result.goal.objectiveVersion, 3, "a revert is a new version, never a rewind");
  assert.match(result.goal.rationale ?? "", /^Reverted by you:/);
  const row = history(s)[0]!;
  assert.deepEqual([row.origin, row.clicked, row.revertedChangeId], ["revert", true, amend!.id]);
  assert.equal(sent.length, 1);
  // The newest change is now the operator's own, so nothing is offered for revert.
  assert.equal(revertableIntentChange(history(s)), null);
});

test("a revert that would lift the operator's handoff hold is refused, and nothing is written", () => {
  const registry = new Registry();
  const s = opened(registry, "revert-hold");
  const sent = outbox();
  // The classifier adds the operator's hold: the newest unclicked text change, so C11 offers it.
  registry.captureAcceptedPrompt(s.id, "do not hand off without me", "agent:revert-hold");
  registry.resolveGoal(s.id, {
    objective: "Ship the parser\nAutomatic handoff: operator only", text: "Ship the parser", source: "model",
    relationship: "amend", rationale: "a handoff restriction", objectiveVersion: 2, resolvedPromptRevision: 2, pendingPrompts: [],
  }, "do not hand off without me");
  const held = revertableIntentChange(history(s));
  assert.equal(held?.origin, "handoff_update");
  const before = structuredClone(registry.getGoal(s.id)!);
  const rowsBefore = history(s).length;

  const result = editIntent(registry, s.id, { revertChangeId: held!.id, expectedObjectiveVersion: 2 }, OPERATOR);
  assert.deepEqual(result.ok ? null : [result.status, result.error], [409, INTENT_EDIT_ERRORS.revertLiftsHold]);
  assert.deepEqual(registry.getGoal(s.id), before, "the Goal keeps its hold");
  assert.deepEqual(db.getSessionGoal(noteKeyFor(s)), before, "and so does its stored row");
  assert.equal(history(s).length, rowsBefore, "no change-log row");
  assert.deepEqual(sent, [], "no notice sent");

  // An edit, which warns first, can still lift it.
  const edited = editIntent(registry, s.id, { objective: "Ship the parser", expectedObjectiveVersion: 2 }, OPERATOR);
  assert.ok(edited.ok);
  assert.equal(edited.goal.objective, "Ship the parser");
});

test("History is capped, task rows go with their task, and task-less rows go with their Goal", () => {
  const registry = new Registry();
  const s = sdkSession(registry, "retention");
  const key = noteKeyFor(s);
  registry.upsertTask(mkTask({ id: "retention-task" }));
  for (let i = 0; i < INTENT_HISTORY_LIMIT + 5; i++) {
    db.insertSessionIntentChange({
      noteKey: key, sessionId: s.id, taskId: i % 2 ? "retention-task" : null, objectiveVersion: i + 1, previousVersion: i,
      objective: `v${i + 1}`, previousObjective: i ? `v${i}` : null, origin: i ? "amend_auto" : "opening", source: null,
      actor: i ? "classifier" : "daemon", surface: null, clicked: false, instruction: null, reviewId: null,
      revertedChangeId: null, createdAt: 1_000 + i,
    });
  }
  const rows = db.loadSessionIntentChanges(key);
  assert.equal(rows.length, INTENT_HISTORY_LIMIT);
  assert.equal(rows[0]!.objective, `v${INTENT_HISTORY_LIMIT + 5}`, "newest first");

  db.deleteTask("retention-task");
  const count = (): number => (db.openDb().prepare("SELECT COUNT(*) AS n FROM session_intent_changes WHERE note_key = ?").get(key) as { n: number }).n;
  assert.equal(count(), Math.ceil((INTENT_HISTORY_LIMIT + 5) / 2), "the deleted task's rows are gone");

  // A session whose task was deleted while it ran still logs its change, as a task-less row,
  // never as a foreign-key failure inside the Goal write.
  const orphan = db.insertSessionIntentChange({
    noteKey: key, sessionId: s.id, taskId: "retention-task", objectiveVersion: 99, previousVersion: 98,
    objective: "after the task went", previousObjective: "before", origin: "amend_auto", source: null,
    actor: "classifier", surface: null, clicked: false, instruction: null, reviewId: null,
    revertedChangeId: null, createdAt: 9_000,
  });
  assert.equal(orphan.taskId, null, "a deleted task is stored as no task");

  seedGoalRow(registry, s.id);
  db.pruneSessionGoals(["some-other-live-key"], Date.now() + 60_000);
  assert.equal(count(), 0, "the pruned Goal's task-less rows went with it");
});

function seedGoalRow(registry: RegistryT, id: string): void {
  registry.upsertGoal(id, { text: "a goal row to prune", source: "heuristic" });
}

test("a prompt edit stamps intentEditedAt and other task edits leave it alone", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  registry.upsertTask(mkTask({ id: "stamp", status: "backlog", intent: "Fix the parser" }));
  await tasks.update("stamp", { priority: "high" });
  assert.equal(registry.getTask("stamp")?.intentEditedAt, undefined);
  const edited = await tasks.update("stamp", { intent: "Fix the parser and the lexer" });
  assert.ok(edited.ok, edited.ok ? "" : edited.error);
  const stamp = registry.getTask("stamp")?.intentEditedAt;
  assert.equal(typeof stamp, "number");
  await tasks.update("stamp", { labels: ["infra"] });
  assert.equal(registry.getTask("stamp")?.intentEditedAt, stamp);
  assert.equal(db.getTask("stamp")?.intentEditedAt, stamp, "and it persists");
});

test("an edit that drops a restriction still waiting to be reconciled is refused; one that keeps it goes through", () => {
  const registry = new Registry();
  const s = sdkSession(registry, "edit-keeps-restriction");
  const sent = outbox();
  // Capture copies the opening instruction, restriction included, into the provisional objective.
  registry.captureAcceptedPrompt(s.id, "Implement the fix. Do not open a PR.", "agent:edit-keeps-restriction");
  const before = structuredClone(registry.getGoal(s.id)!);
  assert.ok(before.resolvedPromptRevision < before.promptRevision, "precondition: the instruction is waiting");
  const rowsBefore = history(s).length;

  const dropped = editIntent(registry, s.id, { objective: "Implement the fix", expectedObjectiveVersion: before.objectiveVersion }, OPERATOR);
  assert.deepEqual(dropped.ok ? null : [dropped.status, dropped.error], [409, INTENT_EDIT_ERRORS.dropsWaitingRestriction]);
  assert.deepEqual(registry.getGoal(s.id), before, "the Goal is unchanged");
  assert.deepEqual(db.getSessionGoal(noteKeyFor(s)), before, "and so is its stored row");
  assert.equal(history(s).length, rowsBefore, "no change-log row");
  assert.deepEqual(sent, [], "no notice sent");

  const kept = editIntent(registry, s.id, {
    objective: "Implement the fix and its test. Do not open a PR.", expectedObjectiveVersion: before.objectiveVersion,
  }, OPERATOR);
  assert.ok(kept.ok, kept.ok ? "" : kept.error);
  assert.match(kept.goal.objective ?? "", /Do not open a PR/);
});

test("an edit naming an older change is stale even when the version still matches", () => {
  const registry = new Registry();
  const s = sdkSession(registry, "edit-change-token");
  outbox();
  registry.captureAcceptedPrompt(s.id, "ship the parser", "agent:edit-change-token");
  const opened = history(s)[0]!;
  // The classifier's first verdict rewrites the provisional text and keeps version 1.
  registry.resolveGoal(s.id, {
    objective: "Ship the parser with tests", text: "Ship the parser with tests", source: "model", relationship: "initial",
    rationale: "opening request", objectiveVersion: 1, resolvedPromptRevision: 1, pendingPrompts: [],
  }, "ship the parser");
  assert.equal(registry.getGoal(s.id)!.objectiveVersion, 1, "precondition: the version did not move");
  assert.notEqual(history(s)[0]!.id, opened.id, "precondition: the text change logged a row");

  const stale = editIntent(registry, s.id, {
    objective: "Ship the parser", expectedObjectiveVersion: 1, expectedChangeId: opened.id,
  }, OPERATOR);
  assert.deepEqual(stale.ok ? null : [stale.status, stale.error], [409, INTENT_EDIT_ERRORS.stale]);
  assert.equal(registry.getGoal(s.id)!.objective, "Ship the parser with tests", "the refined text survives");

  const fresh = editIntent(registry, s.id, {
    objective: "Ship the parser", expectedObjectiveVersion: 1, expectedChangeId: history(s)[0]!.id,
  }, OPERATOR);
  assert.ok(fresh.ok);
});

test("a subscriber that throws after the edit commits does not fail the edit or its notice", () => {
  const registry = new Registry();
  const s = opened(registry, "edit-publish-throws");
  const sent = outbox();
  const stop = registry.subscribe((event) => {
    if (event.type === "session_upsert") throw new Error("subscriber failed");
  });
  const quiet = console.error;
  console.error = () => {};
  try {
    const result = editIntent(registry, s.id, { objective: "Ship the parser and docs", expectedObjectiveVersion: 1 }, OPERATOR);
    assert.ok(result.ok);
    assert.equal(result.notice, "sent");
  } finally {
    console.error = quiet;
    stop();
  }
  assert.equal(db.getSessionGoal(noteKeyFor(s))!.objectiveVersion, 2);
  assert.equal(sent.length, 1, "the session is still told");
});

test("Revert restores the exact previous text, however long", () => {
  const registry = new Registry();
  const long = `Ship the parser. ${"Keep every requirement. ".repeat(400)}`.trim();
  assert.ok(long.length > 8_000, "precondition: longer than the edit route's limit");
  const s = opened(registry, "revert-long", long);
  const sent = outbox();
  registry.captureAcceptedPrompt(s.id, "Resume automatic handoff", "agent:revert-long");
  registry.resolveGoal(s.id, {
    objective: "Ship the parser", text: "Ship the parser", source: "model", relationship: "replace",
    rationale: "shortened", objectiveVersion: 2, resolvedPromptRevision: 2, pendingPrompts: [],
  }, "Resume automatic handoff");
  const change = revertableIntentChange(history(s))!;
  assert.equal(change.previousObjective, long, "the log keeps the previous text whole");
  const result = editIntent(registry, s.id, { revertChangeId: change.id, expectedObjectiveVersion: 2 }, OPERATOR);
  assert.ok(result.ok, result.ok ? "" : result.error);
  assert.equal(result.goal.objective, long);
  assert.equal(sent.length, 1);
});

test("History and the stale token follow insertion order when the clock steps back", () => {
  const registry = new Registry();
  const s = sdkSession(registry, "clock-back");
  const key = noteKeyFor(s);
  const row = (objective: string, createdAt: number) => db.insertSessionIntentChange({
    noteKey: key, sessionId: s.id, taskId: null, objectiveVersion: 1, previousVersion: 1,
    objective, previousObjective: null, origin: "opening", source: null, actor: "daemon", surface: null,
    clicked: false, instruction: null, reviewId: null, revertedChangeId: null, createdAt,
  });
  row("the raw opening", 5_000);
  // The classifier's rewrite keeps version 1 and lands after the clock stepped back.
  const rewrite = row("the refined opening", 4_000);
  assert.equal(db.loadSessionIntentChanges(key)[0]!.id, rewrite.id, "the later row is newest");
  assert.equal(db.latestSessionIntentChangeId(key), rewrite.id, "a draft opened on the raw opening is stale");
});
