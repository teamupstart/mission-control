import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { Session } from "../src/shared/types.ts";
import { GOAL_OPERATOR_HANDOFF_ONLY } from "../src/shared/goal.ts";
import { INTENT_LEDGER_LIMIT, type IntentChangesRead } from "../src/shared/intent.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// GET /api/intent-changes (docs/plans/editable-intent, phase 5): the fleet-wide list of intent
// changes applied without the operator's click, other than opening seeds, newest first and capped
// at 100, each with its live session and whether Revert is offered (contract C11). Behind the
// `editable-intent` preview flag.

const home = tempDir("mission-intent-changes-route-");
process.env.MISSION_HOME = home;

const db = await import("../src/server/db.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { bindIntentNoticeOutbox } = await import("../src/server/intent/notice.ts");
const { editIntent, INTENT_EDIT_ERRORS } = await import("../src/server/intent/edit.ts");

type ReviewManager = import("../src/server/reviews.ts").ReviewManager;
type TaskManager = import("../src/server/tasks.ts").TaskManager;
type QueueManager = import("../src/server/queue.ts").QueueManager;
type RegistryT = InstanceType<typeof Registry>;

after(() => {
  bindIntentNoticeOutbox(null);
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

db.openDb();
bindIntentNoticeOutbox({ submitIntentNotice: () => ({ ok: true }) });

const HEADERS = { host: "127.0.0.1:7317", "content-type": "application/json" };

function mkApp(registry: RegistryT): ReturnType<typeof buildApp> {
  return buildApp({
    registry,
    reviews: {} as ReviewManager,
    tasks: {} as TaskManager,
    queues: {} as QueueManager,
    authorizeSessionControl: async () => false,
  });
}

function setFlag(enabled: boolean): void {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "editable-intent", enabled }).ok, true);
}

/** A session whose classifier amended its opening objective twice: two unclicked rows. */
function amendedTwice(registry: RegistryT, name: string, now: number): Session {
  const s = registry.registerSdkSession({ id: `sdk:${name}`, agent: "claude", name, cwd: `/wt/${name}`, agentSessionId: `agent:${name}` });
  const key = noteKeyFor(s);
  registry.captureAcceptedPrompt(s.id, "Ship the parser", key, now);
  for (const [i, objective] of ["Ship the parser and the lexer", "Ship the parser, the lexer and the docs"].entries()) {
    const at = now + (i + 1) * 10;
    registry.captureAcceptedPrompt(s.id, `also ${i}`, key, at);
    registry.resolveGoal(s.id, {
      objective, text: objective, source: "model", relationship: "amend", rationale: "an addition",
      objectiveVersion: i + 2, resolvedPromptRevision: i + 2, pendingPrompts: [],
    }, `also ${i}`, at);
  }
  return s;
}

const read = async (app: ReturnType<typeof buildApp>): Promise<Response> => app.request("/api/intent-changes", { headers: HEADERS });

test("with the flag off the list answers the disabled-feature 404", async () => {
  setFlag(false);
  const res = await read(mkApp(new Registry()));
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: "editable-intent" });
});

test("the list holds unclicked changes other than opening seeds, newest first, with their sessions and the one revertable row", async () => {
  setFlag(true);
  const registry = new Registry();
  const app = mkApp(registry);
  registry.upsertTask(mkTask({ id: "ledger-task", title: "Ledger task", status: "running", sessionId: "sdk:ledger-live" }));
  const live = amendedTwice(registry, "ledger-live", 10_000);
  const clicked = amendedTwice(registry, "ledger-clicked", 20_000);
  // The operator's own edit is clicked, so it is not listed, and the newest text-changing row of
  // that conversation is now clicked: nothing there is offered for revert.
  assert.equal(editIntent(registry, clicked.id, {
    objective: "The operator's text", expectedObjectiveVersion: 3,
  }, { actor: "human", surface: "browser" }, 20_100).ok, true);

  const res = await read(app);
  assert.equal(res.status, 200);
  const { changes } = (await res.json()) as IntentChangesRead;
  assert.deepEqual(changes.map((c) => [c.sessionId, c.origin, c.objectiveVersion, c.revertable]), [
    [clicked.id, "amend_auto", 3, false],
    [clicked.id, "amend_auto", 2, false],
    [live.id, "amend_auto", 3, true],
    [live.id, "amend_auto", 2, false],
  ], "no opening rows, no clicked rows, and only a live conversation's newest row is revertable");
  const newest = changes.find((c) => c.sessionId === live.id)!;
  assert.equal(newest.sessionName, "ledger-live");
  assert.equal(newest.liveSessionId, live.id);
  assert.equal(newest.taskTitle, "Ledger task");
  assert.equal(newest.previousObjective, "Ship the parser and the lexer");
});

test("Revert is withheld from a newest row whose revert would lift the operator's handoff hold, as the edit route refuses it", async () => {
  setFlag(true);
  const registry = new Registry();
  const app = mkApp(registry);
  // The classifier's unclicked amend added the hold line, so reverting it would restore the
  // text without the hold. Revert has no confirmation step, so neither the route nor the list
  // offers it.
  const held = registry.registerSdkSession({ id: "sdk:ledger-held", agent: "claude", name: "ledger-held", cwd: "/wt/ledger-held", agentSessionId: "agent:ledger-held" });
  const key = noteKeyFor(held);
  registry.captureAcceptedPrompt(held.id, "Ship the parser", key, 40_000);
  const withHold = `Ship the parser\n${GOAL_OPERATOR_HANDOFF_ONLY}`;
  registry.captureAcceptedPrompt(held.id, "and leave the handoff to me", key, 40_010);
  registry.resolveGoal(held.id, {
    objective: withHold, text: withHold, source: "model", relationship: "amend", rationale: "a restriction",
    objectiveVersion: 2, resolvedPromptRevision: 2, pendingPrompts: [],
  }, "and leave the handoff to me", 40_010);
  // The control: an ordinary amend in another live conversation stays revertable.
  const control = amendedTwice(registry, "ledger-control", 41_000);

  const { changes } = (await (await read(app)).json()) as IntentChangesRead;
  const heldRow = changes.find((c) => c.sessionId === held.id)!;
  assert.equal(heldRow.objective, withHold);
  assert.equal(heldRow.previousObjective, "Ship the parser");
  assert.equal(heldRow.liveSessionId, held.id, "the row's conversation is live, so only the hold withholds Revert");
  assert.equal(heldRow.revertable, false);
  const controlRow = changes.find((c) => c.sessionId === control.id && c.objectiveVersion === 3)!;
  assert.equal(controlRow.revertable, true);

  const refused = editIntent(registry, held.id, {
    revertChangeId: heldRow.id, expectedObjectiveVersion: 2,
  }, { actor: "human", surface: "browser" }, 41_100);
  assert.equal(refused.ok, false, "the list withholds exactly the revert the edit route refuses");
  assert.equal(!refused.ok && refused.error, INTENT_EDIT_ERRORS.revertLiftsHold);
  assert.equal(registry.getGoal(held.id)?.objective, withHold);
});

test("a row whose conversation no live session holds is listed without a session to open or a revert", async () => {
  setFlag(true);
  const registry = new Registry();
  const s = amendedTwice(registry, "ledger-gone", 30_000);
  // The same rows, read by a daemon that no longer has the session.
  const { changes } = (await (await read(mkApp(new Registry()))).json()) as IntentChangesRead;
  const gone = changes.filter((c) => c.noteKey === noteKeyFor(s));
  assert.equal(gone.length, 2);
  assert.ok(gone.every((c) => c.liveSessionId === null && c.sessionName === null && !c.revertable));
});

test("the list is capped at the newest 100 rows", async () => {
  setFlag(true);
  for (let i = 0; i < INTENT_LEDGER_LIMIT + 5; i++) {
    db.insertSessionIntentChange({
      noteKey: "ledger-cap", sessionId: null, taskId: null, objectiveVersion: i + 2, previousVersion: i + 1,
      objective: `text ${i + 1}`, previousObjective: `text ${i}`, origin: "amend_auto", source: null,
      actor: "classifier", surface: null, clicked: false, instruction: `also ${i}`, reviewId: null,
      revertedChangeId: null, createdAt: 1_000_000 + i,
    });
  }
  const { changes } = (await (await read(mkApp(new Registry()))).json()) as IntentChangesRead;
  assert.equal(changes.length, INTENT_LEDGER_LIMIT);
  assert.equal(changes[0]!.objective, `text ${INTENT_LEDGER_LIMIT + 5}`);
  assert.ok(changes.every((c, i) => i === 0 || c.createdAt <= changes[i - 1]!.createdAt));
});
