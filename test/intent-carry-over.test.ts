import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Session, Task } from "../src/shared/types.ts";
import { INTENT_CARRIED_OVER_RATIONALE, type SessionIntentChange } from "../src/shared/intent.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Carry-over (docs/plans/editable-intent, phase 5, plan section 7): with the `editable-intent`
// preview on, a new conversation for a task starts from the task's last applied intent, unless
// the task's saved prompt was edited more recently. The seed is logged as `carry_over`, the
// session is sent an intent notice, the opening request is still recorded verbatim, and the
// task's own dispatched prompt is recorded as steering with no model call.

const home = tempDir("mission-intent-carry-over-");
process.env.MISSION_HOME = home;
process.env.MISSION_PI_EXTENSION = join(home, "missing-extension.js");

const db = await import("../src/server/db.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { editIntent } = await import("../src/server/intent/edit.ts");
const { bindIntentNoticeOutbox } = await import("../src/server/intent/notice.ts");
const flags = await import("../src/server/feature-flags/index.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});
afterEach(() => {
  bindIntentNoticeOutbox(null);
  setFlag(true);
});

db.openDb();

type RegistryT = InstanceType<typeof Registry>;
const OPERATOR = { actor: "human", surface: "browser" } as const;
const PROMPT = "Ship the parser";
const EDITED = "Ship the parser and the lexer";

function setFlag(enabled: boolean): void {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "editable-intent", enabled }).ok, true);
}
setFlag(true);

function sdkSession(registry: RegistryT, name: string): Session {
  return registry.registerSdkSession({
    id: `sdk:${name}`, agent: "claude", name, cwd: `/wt/${name}`, agentSessionId: `agent:${name}`,
  });
}

const history = (s: Session): SessionIntentChange[] => db.loadSessionIntentChanges(noteKeyFor(s));

function outbox(): Array<{ sessionId: string; text: string }> {
  const sent: Array<{ sessionId: string; text: string }> = [];
  bindIntentNoticeOutbox({ submitIntentNotice: (sessionId, text) => (sent.push({ sessionId, text }), { ok: true }) });
  return sent;
}

/**
 * A task whose first conversation opened at 2,000 and whose intent the operator edited at 3,000,
 * then moved to a second session, `<name>-b`, which has not captured anything yet.
 */
function secondConversation(registry: RegistryT, name: string, task: Partial<Task> = {}): { first: Session; second: Session; task: Task } {
  const base = mkTask({
    id: name, title: `Task ${name}`, status: "running", intent: PROMPT, sessionId: `sdk:${name}-a`,
    createdAt: 1_000, updatedAt: 1_000, ...task,
  });
  registry.upsertTask(base);
  const first = sdkSession(registry, `${name}-a`);
  registry.captureAcceptedPrompt(first.id, PROMPT, noteKeyFor(first), 2_000);
  const edited = editIntent(registry, first.id, { objective: EDITED, expectedObjectiveVersion: 1 }, OPERATOR, 3_000);
  assert.equal(edited.ok, true);
  const moved = { ...base, sessionId: `sdk:${name}-b` };
  registry.upsertTask(moved);
  return { first, second: sdkSession(registry, `${name}-b`), task: moved };
}

test("a new conversation starts from the task's edited intent when it is newer than the saved prompt", () => {
  const registry = new Registry();
  const { first, second } = secondConversation(registry, "carry-newer");
  assert.equal(history(first)[0]!.taskId, "carry-newer", "precondition: the edit names the task");
  const sent = outbox();

  const goal = registry.captureAcceptedPrompt(second.id, PROMPT, noteKeyFor(second), 4_000)!;
  assert.equal(goal.objective, EDITED);
  assert.equal(goal.objectiveVersion, 1, "a new conversation's first version");
  assert.equal(goal.openingPrompt, PROMPT, "the opening request is still recorded verbatim");

  const rows = history(second);
  assert.deepEqual(rows.map((c) => [c.origin, c.actor, c.clicked, c.surface, c.previousObjective]), [
    ["carry_over", "daemon", false, null, null],
  ]);
  assert.match(rows[0]!.instruction ?? "", /^Carried over from version 2 of an earlier conversation/);
  assert.equal(rows[0]!.taskId, "carry-newer");

  // The session is told, and the row records that it was.
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.sessionId, second.id);
  assert.match(sent[0]!.text, /^Intent notice from Mission Control\. .*Version 1 /);
  assert.ok(sent[0]!.text.endsWith(EDITED));
  assert.equal(db.getSessionIntentChange(rows[0]!.id)?.notice, "sent");

  // The task's saved prompt is never rewritten.
  assert.equal(registry.getTask("carry-newer")?.intent, PROMPT);
  assert.equal(registry.intentCarriedOver(second.id), true);
  assert.equal(registry.intentCarriedOver(first.id), false);
});

test("the task's own dispatched prompt is recorded as steering at once, with no classification due", () => {
  const registry = new Registry();
  const { second } = secondConversation(registry, "carry-dispatched");
  outbox();
  const goal = registry.captureAcceptedPrompt(second.id, PROMPT, noteKeyFor(second), 4_000)!;
  assert.equal(goal.promptRevision, 1);
  assert.equal(goal.resolvedPromptRevision, 1, "nothing is left for the refiner to classify");
  assert.deepEqual(goal.pendingPrompts, []);
  assert.equal(goal.relationship, "steer");
  assert.ok(goal.rationale?.startsWith(INTENT_CARRIED_OVER_RATIONALE));
  const steering = registry.getGoalSteering(second.id, goal.resolvedPromptRevision);
  assert.deepEqual(steering.map((n) => [n.revision, n.instruction, n.relationship]), [[1, PROMPT, "steer"]]);
  assert.ok(steering[0]!.rationale.startsWith(INTENT_CARRIED_OVER_RATIONALE));
});

test("a first message that is not the dispatched prompt stays queued, to be classified against the carried intent", () => {
  const registry = new Registry();
  const { second } = secondConversation(registry, "carry-other-message");
  outbox();
  const message = "Now also cover error recovery";
  const goal = registry.captureAcceptedPrompt(second.id, message, noteKeyFor(second), 4_000)!;
  assert.equal(goal.objective, EDITED, "the first message does not overwrite the carried intent");
  assert.equal(goal.openingPrompt, message);
  assert.equal(goal.resolvedPromptRevision, 0);
  assert.deepEqual(goal.pendingPrompts.map((p) => [p.revision, p.prompt]), [[1, message]]);
  assert.equal(goal.relationship, null);
  assert.equal(registry.intentCarriedOver(second.id), true, "the refiner reads this to skip forcing `initial`");
});

test("a saved prompt edited after the intent's last change wins, and the first instruction seeds as before", () => {
  const registry = new Registry();
  const { second } = secondConversation(registry, "carry-prompt-newer", { intentEditedAt: 3_500 });
  const sent = outbox();
  const goal = registry.captureAcceptedPrompt(second.id, "Ship the tokenizer", noteKeyFor(second), 4_000)!;
  assert.equal(goal.objective, "Ship the tokenizer");
  assert.deepEqual(history(second).map((c) => c.origin), ["opening"]);
  assert.equal(sent.length, 0, "an opening seed sends no notice");
  assert.equal(registry.intentCarriedOver(second.id), false);
});

test("a task created after the intent's last change uses its creation as the saved prompt's time", () => {
  const registry = new Registry();
  // The first conversation's rows are stamped 2,000 and 3,000; this task claims to be newer.
  const { second } = secondConversation(registry, "carry-created-later", { createdAt: 3_200 });
  outbox();
  const goal = registry.captureAcceptedPrompt(second.id, PROMPT, noteKeyFor(second), 4_000)!;
  assert.equal(goal.objective, PROMPT);
  assert.deepEqual(history(second).map((c) => c.origin), ["opening"]);
});

test("a task with no earlier conversation, a session with no task, and the preview off all seed as before", () => {
  const registry = new Registry();
  outbox();
  // No earlier conversation.
  registry.upsertTask(mkTask({ id: "carry-first", status: "running", intent: PROMPT, sessionId: "sdk:carry-first", createdAt: 1_000 }));
  const lone = sdkSession(registry, "carry-first");
  registry.captureAcceptedPrompt(lone.id, PROMPT, noteKeyFor(lone), 2_000);
  assert.deepEqual(history(lone).map((c) => [c.origin, c.objective]), [["opening", PROMPT]]);

  // No task behind the session.
  const taskless = sdkSession(registry, "carry-no-task");
  registry.captureAcceptedPrompt(taskless.id, PROMPT, noteKeyFor(taskless), 2_000);
  assert.deepEqual(history(taskless).map((c) => [c.origin, c.taskId]), [["opening", null]]);

  // The preview off: today's behaviour, even with a newer intent on record for the task.
  const { second } = secondConversation(registry, "carry-flag-off");
  setFlag(false);
  const sent = outbox();
  const goal = registry.captureAcceptedPrompt(second.id, "Ship the tokenizer", noteKeyFor(second), 4_000)!;
  assert.equal(goal.objective, "Ship the tokenizer");
  assert.deepEqual(history(second).map((c) => c.origin), ["opening"]);
  assert.equal(sent.length, 0);
});

test("a stop-asking row is never carried over, and a later conversation carries the newest text", () => {
  const registry = new Registry();
  const { first, second } = secondConversation(registry, "carry-skip-stop-asking");
  // A stop-asking grant, written straight to the log the way phase 2 does: newer, but no text.
  db.insertSessionIntentChange({
    noteKey: noteKeyFor(first), sessionId: first.id, taskId: "carry-skip-stop-asking",
    objectiveVersion: 2, previousVersion: 2, objective: EDITED, previousObjective: EDITED,
    origin: "stop_asking_granted", source: null, actor: "human", surface: "browser", clicked: true,
    instruction: null, reviewId: null, revertedChangeId: null, createdAt: 3_800,
  });
  const change = db.newestTaskIntentChange("carry-skip-stop-asking", noteKeyFor(second));
  assert.equal(change?.origin, "operator_edit");
  outbox();
  assert.equal(registry.captureAcceptedPrompt(second.id, PROMPT, noteKeyFor(second), 4_000)?.objective, EDITED);
});

test("a clock that steps back neither carries a superseded text nor hides a carried-over seed", () => {
  const registry = new Registry();
  const { first, second } = secondConversation(registry, "carry-clock-back");
  // A later change written while the clock read earlier than the operator's edit at 3,000, but
  // still after the saved prompt: insertion order, not the clock, says it is the newest.
  const LATER = "Ship the parser, the lexer and the docs";
  db.insertSessionIntentChange({
    noteKey: noteKeyFor(first), sessionId: first.id, taskId: "carry-clock-back",
    objectiveVersion: 3, previousVersion: 2, objective: LATER, previousObjective: EDITED,
    origin: "amend_auto", source: "classifier", actor: "classifier", surface: null, clicked: false,
    instruction: "and the docs", reviewId: null, revertedChangeId: null, createdAt: 2_500,
  });
  assert.equal(db.newestTaskIntentChange("carry-clock-back", noteKeyFor(second))?.objective, LATER);
  outbox();
  assert.equal(registry.captureAcceptedPrompt(second.id, PROMPT, noteKeyFor(second), 4_000)?.objective, LATER);

  // A row inserted after the seed with an earlier clock reading does not displace it as the
  // conversation's first row, so the refiner still treats the conversation as carried over.
  db.insertSessionIntentChange({
    noteKey: noteKeyFor(second), sessionId: second.id, taskId: "carry-clock-back",
    objectiveVersion: 2, previousVersion: 1, objective: `${LATER}\nand tests`, previousObjective: LATER,
    origin: "amend_auto", source: "classifier", actor: "classifier", surface: null, clicked: false,
    instruction: "and tests", reviewId: null, revertedChangeId: null, createdAt: 1_500,
  });
  assert.equal(db.firstSessionIntentChange(noteKeyFor(second))?.origin, "carry_over");
  assert.equal(registry.intentCarriedOver(second.id), true);
});

test("a subscriber that throws after the seed commits does not stop the intent notice", () => {
  const registry = new Registry();
  const { second } = secondConversation(registry, "carry-publish-throws");
  const sent = outbox();
  const stop = registry.subscribe((event) => {
    if (event.type === "session_upsert") throw new Error("subscriber failed");
  });
  const quiet = console.error;
  console.error = () => {};
  let goal;
  try {
    goal = registry.captureAcceptedPrompt(second.id, PROMPT, noteKeyFor(second), 4_000);
  } finally {
    console.error = quiet;
    stop();
  }
  assert.equal(goal?.objective, EDITED, "the carry-over committed");
  assert.equal(history(second)[0]!.origin, "carry_over");
  assert.equal(sent.length, 1, "the session is still told");
  assert.equal(db.getSessionIntentChange(history(second)[0]!.id)?.notice, "sent");
});

test("a terminal launch's composed prompt is recognised by its launch marker as the dispatched prompt", () => {
  const registry = new Registry();
  const { second } = secondConversation(registry, "carry-launch-marker");
  // What the hook reports for a terminal launch: the composed prompt, flattened to one line.
  const composed = `${PROMPT}\n\n## Repository\n/repo\n\n## Execution authorization\nCommit the scoped work.`;
  registry.recordLaunchTurn(second.id, composed, PROMPT);
  outbox();
  const goal = registry.captureAcceptedPrompt(second.id, composed.replace(/\s+/g, " "), noteKeyFor(second), 4_000)!;
  assert.equal(goal.objective, EDITED);
  assert.equal(goal.resolvedPromptRevision, 1);
  assert.ok(goal.rationale?.startsWith(INTENT_CARRIED_OVER_RATIONALE));
});
