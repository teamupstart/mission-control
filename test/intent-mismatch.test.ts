import assert from "node:assert/strict";
import { realpathSync, rmSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import type { Session } from "../src/shared/types.ts";
import { reportBucket } from "../src/shared/session.ts";
import { INTENT_MAX } from "../src/shared/protocol.ts";
import { INTENT_NOTICE_LEAD, INTENT_PROPOSAL_DECISION, type IntentMismatchRead } from "../src/shared/intent.ts";
import { tempDir } from "./temp-root.mjs";

// Foreman's mismatch card on the daemon side (docs/plans/editable-intent, phase 4): the two
// Foreman-only routes the worker reads and files through, and what the operator's answers do. The
// worker's own branches are covered in `prompted-wrapup-worker-e2e.test.ts` and the escalation gate
// in `foreman-ship-shepherd.test.ts`.

const home = realpathSync(tempDir("mission-intent-mismatch-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const db = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { bindIntentNoticeOutbox } = await import("../src/server/intent/notice.ts");
const { fileIntentProposal } = await import("../src/server/intent/proposals.ts");
const { setIntentStopAsking } = await import("../src/server/intent/stop-asking.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");

after(() => {
  bindIntentNoticeOutbox(null);
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
const registry = new Registry();
const reviews = new ReviewManager(registry);
const app = buildApp({
  registry, reviews, tasks: new TaskManager(registry), queues: new QueueManager(registry),
  workflowRouter: createTestWorkflowRouter(),
  authorizeSessionControl: async () => false,
});
const operator = { host: "127.0.0.1:7317", "content-type": "application/json" };
const foreman = { ...operator, "x-mission-operation-actor": "foreman", "x-mission-operation-surface": "automation" };
const agent = { ...operator, "x-harness-token": ensureToken() };
const sent: Array<{ sessionId: string; text: string }> = [];
bindIntentNoticeOutbox({ submitIntentNotice: (sessionId, text) => (sent.push({ sessionId, text }), { ok: true }) });

const setFlag = (enabled: boolean) =>
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "editable-intent", enabled }).ok, true);
beforeEach(() => {
  setFlag(true);
  sent.length = 0;
});

const INTENT = "Ship the parser";
const guard = (version = 1, revision = 1, objective = INTENT) =>
  ({ objective, objectiveVersion: version, promptRevision: revision, episodeKey: `intent:${version}:${revision}` });

/** A Foreman-invited SDK session (an SDK session's implicit invite) with intent "Ship the parser" and a task. */
function opened(name: string, intent = INTENT): { session: Session; taskId: string } {
  const session = registry.registerSdkSession({ id: `sdk:${name}`, agent: "claude", name, cwd: `/wt/${name}`, agentSessionId: `agent:${name}` });
  registry.captureAcceptedPrompt(session.id, intent, `agent:${name}`);
  registry.resolveGoal(session.id, {
    objective: intent, text: intent, source: "model", relationship: "initial",
    rationale: "opening request", objectiveVersion: 1, resolvedPromptRevision: 1, pendingPrompts: [],
  }, intent);
  const taskId = `task-${name}`;
  registry.upsertTask(mkTask({ id: taskId, sessionId: session.id, status: "running", worktreePath: session.cwd }));
  assert.notEqual(registry.getSession(session.id)?.foremanInvite, null, "an SDK session is Foreman-invited");
  return { session, taskId };
}

const filing = (over: Record<string, unknown> = {}) => ({
  expectedIntent: guard(),
  trigger: "stale",
  reason: "The operator asked for a lexer, not a parser.",
  gaps: ["src/lexer.ts: no lexer exists", "the tokenizer has no tests"],
  proposedIntent: "Ship the lexer",
  ...over,
});
const read = (id: string, headers: Record<string, string> = foreman) =>
  app.request(`/api/sessions/${encodeURIComponent(id)}/intent/mismatch`, { headers });
const file = (id: string, body: unknown = filing(), headers: Record<string, string> = foreman) =>
  app.request(`/api/sessions/${encodeURIComponent(id)}/intent/mismatch`, { method: "POST", headers, body: JSON.stringify(body) });
const state = async (id: string): Promise<IntentMismatchRead> => {
  const res = await read(id);
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()) as IntentMismatchRead;
};
const answer = (reviewId: string, action: "answer" | "dismiss", choice?: "accept" | "keep", extra: Record<string, unknown> = {}) =>
  app.request(`/api/reviews/${reviewId}/resolve`, {
    method: "POST", headers: { ...operator, "sec-fetch-site": "same-origin" },
    body: JSON.stringify({
      action, by: "human",
      ...(choice ? { selections: [{ decisionId: INTENT_PROPOSAL_DECISION, selected: [choice], other: null }] } : {}),
      ...extra,
    }),
  });

async function filed(session: Session, body: unknown = filing()): Promise<string> {
  const res = await file(session.id, body);
  assert.equal(res.status, 201, await res.clone().text());
  return ((await res.json()) as { reviewId: string }).reviewId;
}

test("the episode reads none, files one card, then reads open; a second card for the episode is refused", async () => {
  const { session } = opened("first");
  assert.deepEqual(await state(session.id), { episodeKey: "intent:1:1", state: "none", answeredAt: null });

  const reviewId = await filed(session);
  const review = registry.getReview(reviewId)!;
  assert.equal(review.title, "Foreman thinks this session's intent is out of date");
  assert.deepEqual(review.intentProposal?.gaps, ["src/lexer.ts: no lexer exists", "the tokenizer has no tests"]);
  assert.equal(review.intentProposal?.mismatchTrigger, "stale");
  assert.equal(review.intentProposal?.canStopAsking, false, "a Foreman card has no stop-asking checkbox");
  assert.match(review.body ?? "", /Gaps Foreman found\n1\. src\/lexer\.ts: no lexer exists/);
  assert.equal((await state(session.id)).state, "open");
  // The card holds the session for the operator, so the ship shepherd's recovery skips it
  // (`humanOwnsSession`): no held gaps reach the session before the answer sends them once.
  assert.equal(reportBucket(registry.getSession(session.id)!), "needs-you");

  const again = await file(session.id, filing({ trigger: "budget_spent" }));
  assert.equal(again.status, 409);
  assert.equal(((await again.json()) as { state: string }).state, "open");
});

test("a filing whose wording is the current intent's is refused with no card, and the episode is not used up", async () => {
  const { session } = opened("noop");
  for (const proposedIntent of [INTENT, "  Ship   the parser\r\n", `${INTENT}\n\n`]) {
    const refused = await file(session.id, filing({ proposedIntent }));
    assert.equal(refused.status, 409, proposedIntent);
    assert.match(((await refused.json()) as { error: string }).error, /already the intent/);
  }
  assert.deepEqual(await state(session.id), { episodeKey: "intent:1:1", state: "none", answeredAt: null });
  assert.equal(db.loadForemanIntentProposal(noteKeyFor(session), "intent:1:1"), null, "no Foreman card was written");
  assert.deepEqual(registry.reviewsFor(session.id), [], "and no review of any kind");
  assert.equal(registry.getSession(session.id)!.pendingReviews, 0);

  // The next draft that does change the wording is still Foreman's one card for the episode.
  const reviewId = await filed(session);
  assert.equal(registry.getReview(reviewId)?.intentProposal?.proposed, "Ship the lexer");
  assert.equal((await state(session.id)).state, "open");
});

test("the fallback for an over-long intent, which is the current intent cut to fit, files no card either", async () => {
  const long = `Ship the parser. ${"Keep every token's position. ".repeat(400)}`.trim();
  assert.ok(long.length > INTENT_MAX);
  const { session } = opened("noop-long", long);
  const refused = await file(session.id, filing({ expectedIntent: guard(1, 1, long), proposedIntent: long.slice(0, INTENT_MAX) }));
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.equal((await state(session.id)).state, "none");
});

test("an intent longer than the editor allows is still the guard Foreman files against", async () => {
  const long = `Ship the parser. ${"Keep every token's position. ".repeat(400)}`.trim();
  assert.ok(long.length > INTENT_MAX);
  const { session } = opened("long", long);
  const res = await file(session.id, filing({ expectedIntent: guard(1, 1, long) }));
  assert.equal(res.status, 201, await res.clone().text());
});

test("a filing against an intent that moved on is refused, and so is one while another source's card is open", async () => {
  const { session } = opened("guard");
  const stale = await file(session.id, filing({ expectedIntent: guard(1, 1, "Ship something else") }));
  assert.equal(stale.status, 409);
  assert.match(((await stale.json()) as { error: string }).error, /intent changed/);

  assert.equal(fileIntentProposal(registry, reviews, {
    sessionId: session.id, source: "session", proposed: "Write the docs", instruction: "docs first", objectiveVersion: 1,
  }).kind, "filed");
  assert.equal((await state(session.id)).state, "open", "an open card of any source reads as open");
  const refused = await file(session.id);
  assert.equal(refused.status, 409);
  assert.equal(((await refused.json()) as { state: string }).state, "open");
  assert.equal(db.loadForemanIntentProposal(noteKeyFor(session), "intent:1:1"), null, "no Foreman card was written");
});

test("only Foreman's own client reaches the routes, only for an invited session, and only with the preview on", async () => {
  const { session } = opened("callers");
  for (const headers of [operator, agent, { ...foreman, "x-harness-token": ensureToken() }]) {
    assert.equal((await read(session.id, headers)).status, 403);
    assert.equal((await file(session.id, filing(), headers)).status, 403);
  }
  const { session: uninvited } = opened("callers-uninvited");
  registry.withdrawForemanInvite(uninvited.id);
  assert.equal(registry.getSession(uninvited.id)?.foremanInvite, null);
  assert.equal((await read(uninvited.id)).status, 403);
  assert.equal((await file(uninvited.id, filing())).status, 403);

  setFlag(false);
  const off = await read(session.id);
  assert.equal(off.status, 404);
  assert.equal(((await off.json()) as { feature: string }).feature, "editable-intent");
  assert.equal((await file(session.id)).status, 404);
  assert.equal(db.loadForemanIntentProposal(noteKeyFor(session), "intent:1:1"), null);
});

test("Keep sets the operator-confirmed fields and sends the gaps once; Foreman then reads kept", async () => {
  const { session } = opened("keep");
  const reviewId = await filed(session);
  const res = await answer(reviewId, "answer", "keep");
  assert.equal(res.status, 200, await res.clone().text());

  const goal = registry.getGoal(session.id)!;
  assert.equal(goal.objective, INTENT, "Keep leaves the intent");
  assert.equal(goal.objectiveVersion, 1);
  assert.equal(goal.operatorConfirmedVersion, 1);
  assert.equal(typeof goal.operatorConfirmedAt, "number");

  assert.equal(sent.length, 1, "one notice for the answer");
  assert.equal(sent[0]!.sessionId, session.id);
  assert.ok(sent[0]!.text.startsWith(INTENT_NOTICE_LEAD));
  assert.match(sent[0]!.text, /operator kept the current intent \(version 1\)/);
  assert.match(sent[0]!.text, /1\. src\/lexer\.ts: no lexer exists\n2\. the tokenizer has no tests/);
  assert.doesNotMatch(sent[0]!.text, /Do not propose/, "no session wording joined this card");

  const after = await state(session.id);
  assert.equal(after.state, "kept");
  assert.equal(registry.getSession(session.id)!.pendingReviews, 0, "the answer releases the session");
  assert.equal(typeof after.answeredAt, "number");
  assert.equal((await file(session.id)).status, 409, "no second card for an answered episode");
  assert.equal(sent.length, 1, "the refused filing sends nothing");
});

test("a Keep whose gaps cannot reach the session settles the card and says so in the log", async (t) => {
  const { session } = opened("unreachable");
  const reviewId = await filed(session);
  bindIntentNoticeOutbox({ submitIntentNotice: () => ({ ok: false }) });
  const logged: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
  try {
    assert.equal((await answer(reviewId, "answer", "keep")).status, 200);
  } finally {
    bindIntentNoticeOutbox({ submitIntentNotice: (sessionId, text) => (sent.push({ sessionId, text }), { ok: true }) });
  }
  assert.equal((await state(session.id)).state, "kept", "the answer stands");
  assert.ok(logged.some((line) => line.includes(reviewId) && line.includes(`the gaps did not reach session ${session.id}`)), logged.join("\n"));
});

test("a dismissal is Keep: the gaps go to the session once, with the keep-ship-tasks-moving setting off", async () => {
  const { session } = opened("dismiss");
  const reviewId = await filed(session);
  const res = await answer(reviewId, "dismiss");
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(registry.getGoal(session.id)?.operatorConfirmedVersion, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /no lexer exists/);
  assert.equal((await state(session.id)).state, "kept");
});

test("a session wording that joined Foreman's card is told not to propose it again, in the same one notice", async () => {
  const { session } = opened("joined");
  const reviewId = await filed(session);
  assert.equal(fileIntentProposal(registry, reviews, {
    sessionId: session.id, source: "session", proposed: "Write the docs", instruction: "docs first", objectiveVersion: 1,
  }).kind, "joined");
  assert.equal((await answer(reviewId, "answer", "keep")).status, 200);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /Do not propose the change you suggested again/);
  assert.match(sent[0]!.text, /no lexer exists/);
});

test("Accept applies the edited box as a clicked change with source foreman; the new version is a new episode", async () => {
  const { session } = opened("accept");
  const reviewId = await filed(session);
  const res = await answer(reviewId, "answer", "accept", { intentText: "Ship the lexer and its tests" });
  assert.equal(res.status, 200, await res.clone().text());
  const goal = registry.getGoal(session.id)!;
  assert.equal(goal.objective, "Ship the lexer and its tests");
  assert.equal(goal.objectiveVersion, 2);
  const [row] = db.loadSessionIntentChanges(noteKeyFor(session));
  assert.deepEqual([row!.origin, row!.source, row!.actor, row!.clicked], ["proposal_accepted", "foreman", "human", true]);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /Version 2 is now the intent/);
  // The episode moved on: Foreman may ask about the new one.
  assert.deepEqual(await state(session.id), { episodeKey: "intent:2:1", state: "none", answeredAt: null });
});

test("a task's stop-asking grant never suppresses Foreman's card, and its checkbox is ignored", async () => {
  const { session, taskId } = opened("grant");
  assert.equal(setIntentStopAsking(registry, taskId, session.id, true, { actor: "human", surface: "browser" }).ok, true);
  const reviewId = await filed(session);
  assert.equal(registry.getReview(reviewId)?.status, "pending", "the card is filed and waits for the operator");
  assert.equal(registry.getGoal(session.id)?.objective, INTENT, "nothing applied on its own");
  assert.equal((await answer(reviewId, "answer", "keep", { stopAskingIntent: true })).status, 200);
  assert.equal(sent.length, 1);
});

test("the episode's state is the stored card row, so a daemon or worker restart reads the same answer", async () => {
  const { session } = opened("restart");
  const reviewId = await filed(session);
  assert.equal((await answer(reviewId, "answer", "keep")).status, 200);
  const before = await state(session.id);
  // The route derives the state from this row and its review; nothing is held in either process.
  const record = db.loadForemanIntentProposal(noteKeyFor(session), "intent:1:1");
  assert.equal(record?.outcome, "kept");
  assert.equal(record?.answeredAt, before.answeredAt);
  assert.equal(record?.reviewStatus, "answered");
});
