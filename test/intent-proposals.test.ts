import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ReviewItem, Session } from "../src/shared/types.ts";
import type { ResolveReview } from "../src/shared/protocol.ts";
import { questionHoldsCompletion } from "../src/shared/async-input.ts";
import { deliversContinuation } from "../src/shared/review-item.ts";
import { GOAL_OPERATOR_HANDOFF_ONLY } from "../src/shared/goal.ts";
import {
  INTENT_KEPT_RATIONALE,
  INTENT_NOTICE_LEAD,
  INTENT_PROPOSAL_DECISION,
  isIntentProposalReview,
  type SessionIntentChange,
} from "../src/shared/intent.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Intent cards (docs/plans/editable-intent, phase 2): filing and joining, every answer's writes
// and log row, who may answer, stale and flag-off cards, the edit closing a card, the stop-asking
// grant with either answer, the holds, and a restart that keeps them.

const home = tempDir("mission-intent-proposals-");
process.env.MISSION_HOME = home;
process.env.MISSION_PI_EXTENSION = join(home, "missing-extension.js");

const db = await import("../src/server/db.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const proposals = await import("../src/server/intent/proposals.ts");
const { editIntent } = await import("../src/server/intent/edit.ts");
const { readSessionIntent } = await import("../src/server/intent/read.ts");
const { setIntentStopAsking } = await import("../src/server/intent/stop-asking.ts");
const { bindIntentNoticeOutbox } = await import("../src/server/intent/notice.ts");
const { classifyPending } = await import("../src/server/foreman/pending.ts");
const { reviewShapeOf } = await import("../src/server/home-dispatch/approval.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

db.openDb();

type RegistryT = InstanceType<typeof Registry>;
type Reviews = InstanceType<typeof ReviewManager>;

function setFlag(enabled: boolean): void {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "editable-intent", enabled }).ok, true);
}

let sent: Array<{ sessionId: string; text: string }> = [];
beforeEach(() => {
  setFlag(true);
  sent = [];
  bindIntentNoticeOutbox({ submitIntentNotice: (sessionId, text) => (sent.push({ sessionId, text }), { ok: true }) });
});
afterEach(() => bindIntentNoticeOutbox(null));

/** A judged session (an SDK session carries Foreman's implicit invite) with an opening intent. */
function opened(registry: RegistryT, name: string, objective = "Ship the parser"): Session {
  const s = registry.registerSdkSession({ id: `sdk:${name}`, agent: "claude", name, cwd: `/wt/${name}`, agentSessionId: `agent:${name}` });
  registry.captureAcceptedPrompt(s.id, objective, `agent:${name}`);
  registry.resolveGoal(s.id, {
    objective, text: objective, source: "model", relationship: "initial", rationale: "opening request",
    objectiveVersion: 1, resolvedPromptRevision: 1, pendingPrompts: [],
  }, objective);
  return s;
}

function withTask(registry: RegistryT, s: Session, id = `task-${s.name}`): string {
  registry.upsertTask(mkTask({ id, sessionId: s.id, status: "running", worktreePath: s.cwd }));
  return id;
}

/** The operator sends a message; the classifier reads it as `relationship` and files a card. */
function classifierCard(registry: RegistryT, reviews: Reviews, s: Session, message: string,
  relationship: "replace" | "unclear" = "replace", proposed = "Write the docs") {
  registry.captureAcceptedPrompt(s.id, message, s.agentSessionId!);
  const goal = registry.getGoal(s.id)!;
  const decision = proposals.refinerIntentHooks(registry, reviews).decide(s, {
    relationship, objective: relationship === "replace" ? proposed : null, rationale: "a new deliverable",
    instruction: message, revision: goal.promptRevision, objectiveVersion: goal.objectiveVersion,
  });
  return decision;
}

const card = (registry: RegistryT, s: Session): ReviewItem => {
  const open = registry.openIntentProposal(noteKeyFor(s));
  assert.ok(open, "an intent card is open");
  return registry.getReview(open.reviewId)!;
};

const history = (s: Session): SessionIntentChange[] => db.loadSessionIntentChanges(noteKeyFor(s));

function answer(choice: "accept" | "keep", extra: Partial<ResolveReview> = {}): ResolveReview {
  return {
    action: "answer", response: null, by: "human",
    selections: [{ decisionId: INTENT_PROPOSAL_DECISION, selected: [choice], other: null }],
    ...extra,
  } as ResolveReview;
}

const OPERATOR = { operator: true, surface: "browser" } as const;

test("a replace in a judged session files one card and moves nothing; it holds completion and the session keeps working", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "files-card");
  assert.deepEqual(classifierCard(registry, reviews, s, "actually just write the docs"), { kind: "filed" });

  const review = card(registry, s);
  assert.equal(isIntentProposalReview(review), true);
  assert.equal(review.intentProposal?.source, "classifier");
  assert.equal(review.intentProposal?.proposed, "Write the docs");
  assert.equal(review.intentProposal?.currentIntent, "Ship the parser");
  assert.equal(review.intentProposal?.instruction, "actually just write the docs");
  assert.equal(review.waitMode, undefined, "a call-mode card");
  // The intent and its revision stay where they were: the instruction still heads the queue.
  const goal = registry.getGoal(s.id)!;
  assert.equal(goal.objective, "Ship the parser");
  assert.equal(goal.objectiveVersion, 1);
  assert.equal(goal.resolvedPromptRevision, 1);
  assert.equal(goal.pendingPrompts[0]?.revision, 2);
  // Holds: like any open question, but no tool call waits on it, and Foreman never answers it.
  assert.equal(questionHoldsCompletion(review), true);
  assert.equal(registry.completionHeldByQuestion(registry.getSession(s.id)!), true);
  assert.equal(registry.hasPendingReviewCall(s.id), false);
  assert.equal(classifyPending(registry.getSession(s.id)!, [review]).situation === "input-review", false);
  assert.equal(reviewShapeOf(review).type, "dashboard-only");
  // An answer to it is never delivered as an answer message.
  assert.equal(deliversContinuation({ ...review, status: "answered", resolvedBy: "human" }), false);
  // The refiner's skip reads it.
  assert.equal(proposals.refinerIntentHooks(registry, reviews).cardOpen(s), true);
});

test("an unclear verdict files a card whose box holds the current intent", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "unclear-card");
  classifierCard(registry, reviews, s, "hmm, maybe the other thing", "unclear");
  assert.equal(card(registry, s).intentProposal?.proposed, "Ship the parser");
});

test("a later proposal joins the open card as an alternative, at most three; Foreman's never joins", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "joins");
  classifierCard(registry, reviews, s, "write the docs instead");
  const first = card(registry, s);
  const file = (text: string, source: "session" | "foreman" = "session") => proposals.fileIntentProposal(registry, reviews, {
    sessionId: s.id, source, proposed: text, instruction: `because ${text}`, objectiveVersion: 1,
  });
  assert.deepEqual(file("Alt one"), { kind: "joined", reviewId: first.id });
  assert.deepEqual(file("Alt one"), { kind: "joined", reviewId: first.id }, "the same wording joins nothing new");
  file("Alt two");
  file("Alt three");
  assert.equal(file("Alt four").kind, "refused");
  assert.equal(file("Foreman's", "foreman").kind, "refused");
  const joined = card(registry, s);
  assert.equal(joined.id, first.id, "still one card");
  assert.deepEqual(joined.intentProposal?.alternatives.map((a) => a.text), ["Alt one", "Alt two", "Alt three"]);
  assert.match(joined.intentProposal?.instruction ?? "", /write the docs instead[\s\S]*because Alt one/);
  assert.equal(registry.pendingReviews(s.id).filter(isIntentProposalReview).length, 1);
});

test("Accept with edited text applies it as a clicked change, resolves the instruction and tells the session", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "accept");
  classifierCard(registry, reviews, s, "write the docs instead");
  // A later message waits behind the card, unclassified.
  registry.captureAcceptedPrompt(s.id, "and keep them short", s.agentSessionId!);
  const review = card(registry, s);

  const result = proposals.resolveIntentProposal(registry, reviews, review.id,
    answer("accept", { intentText: "Write the user docs" }), "human", { operator: true, surface: "desktop" });
  assert.equal(result?.kind, "committed");
  const goal = registry.getGoal(s.id)!;
  assert.equal(goal.objective, "Write the user docs");
  assert.equal(goal.objectiveVersion, 2);
  assert.equal(goal.relationship, "replace");
  assert.equal(goal.resolvedPromptRevision, 2, "the card's instruction resolves with the answer");
  assert.deepEqual(goal.pendingPrompts.map((p) => p.revision), [3], "later instructions stay queued");
  assert.equal(goal.operatorConfirmedVersion, 2);
  const [row] = history(s);
  assert.deepEqual([row!.origin, row!.source, row!.actor, row!.surface, row!.clicked, row!.reviewId],
    ["proposal_accepted", "classifier", "human", "desktop", true, review.id]);
  assert.equal(registry.getReview(review.id)?.status, "answered");
  assert.equal(db.loadIntentProposal(review.id)?.outcome, "accepted");
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.startsWith(INTENT_NOTICE_LEAD));
  assert.match(sent[0]!.text, /Write the user docs/);
  // The hold is gone and the refiner may classify again.
  assert.equal(registry.completionHeldByQuestion(registry.getSession(s.id)!), false);
  assert.equal(registry.openIntentProposal(noteKeyFor(s)), null);
});

test("Keep records the instruction as steering and confirms the intent; a dismissal and an unchanged Accept act as Keep", () => {
  for (const [name, resolution] of [
    ["keep", answer("keep")],
    ["dismiss", { action: "dismiss", response: null, selections: null, by: "human" } as ResolveReview],
    ["accept-same", answer("accept", { intentText: "  Ship the parser  " })],
  ] as const) {
    const registry = new Registry();
    const reviews = new ReviewManager(registry);
    const s = opened(registry, `kept-${name}`);
    classifierCard(registry, reviews, s, "write the docs instead");
    const review = card(registry, s);
    const before = history(s).length;
    const result = proposals.resolveIntentProposal(registry, reviews, review.id, resolution, "human", OPERATOR);
    assert.equal(result?.kind, "committed", name);
    const goal = registry.getGoal(s.id)!;
    assert.equal(goal.objective, "Ship the parser", name);
    assert.equal(goal.objectiveVersion, 1, name);
    assert.equal(goal.relationship, "steer", name);
    assert.equal(goal.resolvedPromptRevision, 2, name);
    assert.equal(goal.operatorConfirmedVersion, 1, name);
    assert.equal(history(s).length, before, `${name}: a Keep changes no text and logs no row`);
    const steering = registry.getGoalSteering(s.id, goal.resolvedPromptRevision);
    assert.equal(steering.at(-1)?.instruction, "write the docs instead", name);
    assert.ok(steering.at(-1)?.rationale.startsWith(INTENT_KEPT_RATIONALE), name);
    assert.equal(db.loadIntentProposal(review.id)?.outcome, "kept", name);
    assert.equal(sent.length, 0, `${name}: a classifier card's Keep sends nothing`);
  }
});

test("Keep over a session's own wording tells it not to propose that again, and the tool refuses a repeat", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "session-kept");
  const filed = proposals.proposeSessionIntent(registry, reviews, s, "Parse and format", "the formatter is needed");
  assert.equal(filed.kind, "filed");
  const review = card(registry, s);
  assert.equal(review.intentProposal?.source, "session");
  proposals.resolveIntentProposal(registry, reviews, review.id, answer("keep"), "human", OPERATOR);
  assert.equal(registry.getGoal(s.id)?.objective, "Ship the parser");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /kept the current intent .*do not propose that change again/);
  const again = proposals.proposeSessionIntent(registry, reviews, s, "Parse and format", "still needed");
  assert.equal(again.kind, "refused");
});

test("only the operator or mctl answers a card; any other actor is refused and nothing moves", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "actors");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  for (const [by, operator] of [["foreman", true], ["session:other", true], ["human", false]] as const) {
    const result = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), by, { operator, surface: "browser" });
    assert.deepEqual(result && result.kind === "refused" ? result.status : null, 403, by);
  }
  assert.equal(registry.getReview(review.id)?.status, "pending");
  const viaMctl = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), "mctl", { operator: false, surface: "browser" });
  assert.equal(viaMctl?.kind, "committed");
  const [row] = history(s);
  assert.deepEqual([row!.actor, row!.surface, row!.clicked], ["mctl", "mctl", true]);
  // A settled card writes nothing again.
  const twice = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept", { intentText: "Other" }), "mctl", { operator: false, surface: "mctl" });
  assert.equal(twice?.kind, "refused");
  assert.equal(registry.getGoal(s.id)?.objective, "Write the docs");
});

test("the operator's edit closes the open card as superseded, in the same write", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "edit-closes");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  const edited = editIntent(registry, s.id, { objective: "Ship the parser and its docs", expectedObjectiveVersion: 1 },
    { actor: "human", surface: "browser" });
  assert.equal(edited.ok, true);
  assert.equal(registry.getReview(review.id)?.status, "superseded");
  assert.equal(db.loadIntentProposal(review.id)?.outcome, "superseded");
  assert.equal(registry.openIntentProposal(noteKeyFor(s)), null);
  assert.equal(registry.completionHeldByQuestion(registry.getSession(s.id)!), false);
});

test("a stale card holds nothing, is refused, and is closed when answered or read", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "stale");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  // The intent moves under it by another path (a seed from a fixture, standing in for any writer).
  registry.applyIntentChange(s.id, { patch: { objective: "Something else", objectiveVersion: 2 }, origin: "amend_auto", actor: "classifier" });
  assert.equal(proposals.isInactiveIntentProposal(registry, review), true);
  assert.equal(registry.completionHeldByQuestion(registry.getSession(s.id)!), false);
  assert.equal(registry.openIntentProposal(noteKeyFor(s)), null);
  const result = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), "human", OPERATOR);
  assert.deepEqual(result?.kind === "refused" ? result.status : null, 409);
  assert.equal(registry.getReview(review.id)?.status, "superseded");
  assert.equal(registry.getGoal(s.id)?.objective, "Something else");

  // Reading the Intent tab closes another stale card too.
  const s2 = opened(registry, "stale-read");
  classifierCard(registry, reviews, s2, "write the docs instead");
  const review2 = card(registry, s2);
  registry.applyIntentChange(s2.id, { patch: { objective: "Moved on", objectiveVersion: 2 }, origin: "amend_auto", actor: "classifier" });
  assert.equal(readSessionIntent(registry, s2.id)?.proposal, null);
  assert.equal(registry.getReview(review2.id)?.status, "superseded");
});

test("with the flag off a card holds nothing and cannot be answered; it holds again when the flag returns; a dismissal closes it", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "flag-flip");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  setFlag(false);
  assert.equal(registry.completionHeldByQuestion(registry.getSession(s.id)!), false);
  assert.equal(registry.openIntentProposal(noteKeyFor(s)), null);
  assert.equal(proposals.refinerIntentHooks(registry, reviews).cardOpen(s), false, "the refiner classifies as today");
  const refused = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), "human", OPERATOR);
  assert.deepEqual(refused?.kind === "refused" ? refused.status : null, 409);
  assert.equal(registry.getReview(review.id)?.status, "pending", "the card stays for reference");
  setFlag(true);
  assert.equal(registry.completionHeldByQuestion(registry.getSession(s.id)!), true, "active again");
  setFlag(false);
  const dismissed = proposals.resolveIntentProposal(registry, reviews, review.id,
    { action: "dismiss", response: null, selections: null, by: "human" } as ResolveReview, "human", OPERATOR);
  assert.equal(dismissed?.kind, "committed");
  assert.equal(registry.getReview(review.id)?.status, "superseded");
  assert.equal(registry.getGoal(s.id)?.objective, "Ship the parser");
  assert.equal(registry.getGoal(s.id)?.resolvedPromptRevision, 1, "no Goal write");
});

test("a card filed for a judged session stays answerable after the session stops being judged", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "unjudged-later");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  registry.withdrawForemanInvite(s.id);
  assert.equal(proposals.isJudgedSession(registry.getSession(s.id)!), false);
  assert.equal(registry.completionHeldByQuestion(registry.getSession(s.id)!), true);
  assert.equal(proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), "human", OPERATOR)?.kind, "committed");
  assert.equal(registry.getGoal(s.id)?.objective, "Write the docs");
});

test("the stop-asking checkbox is granted with either answer, logged once, and ignored without a task", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "grant-keep");
  const taskId = withTask(registry, s);
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  assert.equal(review.intentProposal?.canStopAsking, true);
  proposals.resolveIntentProposal(registry, reviews, review.id, answer("keep", { stopAskingIntent: true }), "human", OPERATOR);
  assert.equal(db.loadIntentStopAsking(taskId).enabled, true);
  const [row] = history(s);
  assert.deepEqual([row!.origin, row!.objectiveVersion, row!.previousVersion, row!.clicked], ["stop_asking_granted", 1, 1, true]);

  const t = opened(registry, "grant-no-task");
  classifierCard(registry, reviews, t, "write the docs instead");
  const noTask = card(registry, t);
  assert.equal(noTask.intentProposal?.canStopAsking, false);
  proposals.resolveIntentProposal(registry, reviews, noTask.id, answer("accept", { stopAskingIntent: true }), "human", OPERATOR);
  assert.equal(history(t).some((c) => c.origin === "stop_asking_granted"), false);
});

test("a grant answered with Accept is logged at the accepted version, never one behind it", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "grant-accept");
  const taskId = withTask(registry, s);
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  proposals.resolveIntentProposal(registry, reviews, review.id,
    answer("accept", { intentText: "Write the user docs", stopAskingIntent: true }), "human", OPERATOR);
  assert.equal(db.loadIntentStopAsking(taskId).enabled, true);
  const rows = history(s);
  const accepted = rows.find((c) => c.origin === "proposal_accepted")!;
  const granted = rows.find((c) => c.origin === "stop_asking_granted")!;
  assert.deepEqual([accepted.objectiveVersion, accepted.objective], [2, "Write the user docs"]);
  assert.deepEqual(
    [granted.objectiveVersion, granted.previousVersion, granted.objective, granted.previousObjective],
    [2, 2, "Write the user docs", "Write the user docs"],
  );
  assert.ok(rows.every((c) => c.objectiveVersion <= 2), "History never runs backwards");
});

test("under a grant a replace proceeds, an unclear is kept as steering, and a session's proposal applies unclicked", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "granted");
  const taskId = withTask(registry, s);
  assert.equal(setIntentStopAsking(registry, taskId, s.id, true, { actor: "human", surface: "browser" }).ok, true);
  const hooks = proposals.refinerIntentHooks(registry, reviews);
  const verdict = { objective: "Write the docs", rationale: "why", instruction: "x", revision: 2, objectiveVersion: 1 };
  assert.deepEqual(hooks.decide(s, { ...verdict, relationship: "replace" }), { kind: "proceed" });
  const unclear = hooks.decide(s, { ...verdict, relationship: "unclear" });
  assert.equal(unclear.kind, "steer");
  assert.match(unclear.kind === "steer" ? unclear.rationale : "", /^Kept automatically:/);
  assert.equal(registry.openIntentProposal(noteKeyFor(s)), null, "no card under a grant");

  const auto = proposals.proposeSessionIntent(registry, reviews, s, "Parse, then format", "formatting is required");
  assert.deepEqual(auto, { kind: "approved", objectiveVersion: 2 });
  const [row] = history(s);
  assert.deepEqual([row!.origin, row!.actor, row!.clicked, row!.surface], ["proposal_auto_approved", `session:${s.id}`, false, null]);
  assert.equal(sent.length, 0, "the session made the change itself");

  // Revoking stops it: the next proposal files a card.
  setIntentStopAsking(registry, taskId, s.id, false, { actor: "human", surface: "browser" });
  assert.equal(history(s)[0]!.origin, "stop_asking_revoked");
  assert.equal(proposals.proposeSessionIntent(registry, reviews, s, "Only format", "scope cut").kind, "filed");
});

test("a session nothing judges cannot propose, with the preview on or off", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "unjudged");
  registry.withdrawForemanInvite(s.id);
  const fresh = registry.getSession(s.id)!;
  assert.equal(proposals.proposeSessionIntent(registry, reviews, fresh, "Other", "why").kind, "refused");
  assert.equal(registry.getGoal(s.id)?.objective, "Ship the parser");
  setFlag(false);
  assert.equal(proposals.proposeSessionIntent(registry, reviews, fresh, "Other", "why").kind, "refused");
});

test("an unjudged session's verdicts proceed as today, with or without a grant", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "unjudged-refiner");
  registry.withdrawForemanInvite(s.id);
  const fresh = registry.getSession(s.id)!;
  const hooks = proposals.refinerIntentHooks(registry, reviews);
  const verdict = { objective: "Write the docs", rationale: "why", instruction: "x", revision: 2, objectiveVersion: 1 };
  assert.deepEqual(hooks.decide(fresh, { ...verdict, relationship: "replace" }), { kind: "proceed" });
  assert.deepEqual(hooks.decide(fresh, { ...verdict, relationship: "unclear" }), { kind: "proceed" });
  const taskId = withTask(registry, fresh);
  setIntentStopAsking(registry, taskId, fresh.id, true, { actor: "human", surface: "browser" });
  assert.deepEqual(hooks.decide(fresh, { ...verdict, relationship: "unclear" }), { kind: "proceed" });
});

test("after a restart the open card still holds completion and the refiner still skips", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "restart");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);

  // A fresh daemon: the registry reloads pending reviews and Goals from the database.
  const reborn = new Registry();
  const again = reborn.registerSdkSession({ id: s.id, agent: "claude", name: s.name ?? "restart", cwd: s.cwd ?? "/wt/restart", agentSessionId: s.agentSessionId! });
  assert.equal(reborn.getReview(review.id)?.status, "pending");
  assert.equal(reborn.openIntentProposal(noteKeyFor(again))?.reviewId, review.id);
  assert.equal(reborn.completionHeldByQuestion(reborn.getSession(again.id)!), true);
  assert.equal(proposals.refinerIntentHooks(reborn, new ReviewManager(reborn)).cardOpen(again), true);
  // And the daemon never queues a generic answer message for it.
  db.openDb().prepare("UPDATE reviews SET mcp_wait_detached_at = 1 WHERE id = ?").run(review.id);
  proposals.resolveIntentProposal(reborn, new ReviewManager(reborn), review.id, answer("keep"), "human", OPERATOR);
  assert.deepEqual(db.loadReviewContinuationCandidates(review.id), []);
});

// ---- review follow-ups (PR #2138) ---------------------------------------------------------

test("a card for an over-long intent stays within INTENT_MAX, so Accept as is still answers", async () => {
  const { INTENT_MAX } = await import("../src/shared/protocol.ts");
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "long-card");
  const long = `${"x".repeat(INTENT_MAX)}\n\nrestriction`;
  const filed = proposals.fileIntentProposal(registry, reviews, {
    sessionId: s.id, source: "session", proposed: long, instruction: "keep the restriction", objectiveVersion: 1,
  });
  assert.equal(filed.kind, "filed");
  const review = card(registry, s);
  const proposed = review.intentProposal!.proposed;
  assert.ok(proposed.length <= INTENT_MAX, `stored ${proposed.length} characters, over ${INTENT_MAX}`);
  assert.match(proposed, /restriction$/, "the tail is kept");
  const result = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept", { intentText: proposed }), "human", OPERATOR);
  assert.equal(result?.kind, "committed");
  assert.equal(registry.getGoal(s.id)?.objective, proposed);
});

test("an edit whose Goal publication throws still takes the superseded card out of the Registry", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "edit-publish-throws");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  const unsubscribe = registry.subscribe((event) => {
    if (event.type === "session_upsert" && event.session.id === s.id) throw new Error("subscriber failed");
  });
  try {
    const edited = editIntent(registry, s.id, { objective: "Ship the parser and its docs", expectedObjectiveVersion: 1 },
      { actor: "human", surface: "browser" });
    assert.equal(edited.ok, true);
  } finally {
    unsubscribe();
  }
  assert.equal(db.loadIntentProposal(review.id)?.outcome, "superseded");
  assert.equal(registry.getReview(review.id)?.status, "superseded", "the card was left pending in the Registry");
});

test("a session joining a classifier card with the same wording is still told when the operator keeps", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "same-wording");
  classifierCard(registry, reviews, s, "write the docs instead", "replace", "Write the docs");
  const joined = proposals.proposeSessionIntent(registry, reviews, s, "Write the docs", "the docs matter more");
  assert.equal(joined.kind, "joined");
  const review = card(registry, s);
  assert.deepEqual(review.intentProposal?.alternatives, [], "the repeated wording is not shown twice");
  proposals.resolveIntentProposal(registry, reviews, review.id, answer("keep"), "human", OPERATOR);
  assert.equal(sent.length, 1, "Keep told the session nothing");
  assert.match(sent[0]!.text, /do not propose that change again/);
  assert.equal(proposals.proposeSessionIntent(registry, reviews, s, "Write the docs", "again").kind, "refused");
});

test("a wording kept long ago is still refused after many later ones were kept at the same version", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "kept-many");
  for (let i = 0; i < 22; i++) {
    assert.equal(proposals.proposeSessionIntent(registry, reviews, s, `Wording ${i}`, "why").kind, "filed");
    proposals.resolveIntentProposal(registry, reviews, card(registry, s).id, answer("keep"), "human", OPERATOR);
  }
  const again = proposals.proposeSessionIntent(registry, reviews, s, "Wording 0", "why");
  assert.equal(again.kind, "refused");
  assert.equal(registry.openIntentProposal(noteKeyFor(s)), null);
});

test("a grant set elsewhere marks the session's task summary, so an open Intent tab rereads", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "grant-summary");
  const taskId = withTask(registry, s);
  assert.equal(registry.getSession(s.id)?.task?.intentStopAsking, undefined);
  assert.equal(setIntentStopAsking(registry, taskId, null, true, { actor: "mctl", surface: "mctl" }).ok, true);
  assert.equal(registry.getSession(s.id)?.task?.intentStopAsking, true);
  assert.equal(setIntentStopAsking(registry, taskId, null, false, { actor: "mctl", surface: "mctl" }).ok, true);
  assert.equal(registry.getSession(s.id)?.task?.intentStopAsking, undefined);

  // A card's checkbox marks it too.
  classifierCard(registry, reviews, s, "write the docs instead");
  proposals.resolveIntentProposal(registry, reviews, card(registry, s).id, answer("keep", { stopAskingIntent: true }), "human", OPERATOR);
  assert.equal(registry.getSession(s.id)?.task?.intentStopAsking, true);
});

test("an ordinary review carrying the card's decision id with no stored proposal resolves the ordinary way", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "not-a-card");
  const review = reviews.create(s.id, "input", "A question", "body", [{
    id: INTENT_PROPOSAL_DECISION, question: "Which?", options: [{ id: "accept", label: "Accept" }],
  }]);
  assert.equal(proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), "human", OPERATOR), null);
  setFlag(false);
  assert.equal(proposals.resolveIntentProposal(registry, reviews, review.id, { action: "dismiss", by: "human" } as ResolveReview, "human", OPERATOR), null);
});

test("an ordinary review with the card's decision id and no stored proposal is not shown as dashboard-only", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "not-a-card-shape");
  const review = reviews.create(s.id, "input", "A question", "body", [{
    id: INTENT_PROPOSAL_DECISION, question: "Which?", options: [{ id: "accept", label: "Accept" }],
  }]);
  assert.equal(reviewShapeOf(review).type, "question");
  classifierCard(registry, reviews, s, "write the docs instead");
  assert.equal(reviewShapeOf(card(registry, s)).type, "dashboard-only");
});

test("under a grant a session's proposal that drops the operator's handoff hold files a card instead", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "handoff-hold", `Ship the parser\n${GOAL_OPERATOR_HANDOFF_ONLY}`);
  const taskId = withTask(registry, s);
  assert.equal(setIntentStopAsking(registry, taskId, s.id, true, { actor: "human", surface: "browser" }).ok, true);
  const dropped = proposals.proposeSessionIntent(registry, reviews, s, "Ship the parser and its docs", "docs too");
  assert.equal(dropped.kind, "filed");
  assert.equal(registry.getGoal(s.id)?.objectiveVersion, 1, "nothing applied without the operator");
  proposals.resolveIntentProposal(registry, reviews, card(registry, s).id, answer("keep"), "human", OPERATOR);
  const kept = proposals.proposeSessionIntent(registry, reviews, s, `Ship the parser and its tests\n${GOAL_OPERATOR_HANDOFF_ONLY}`, "tests too");
  assert.deepEqual(kept, { kind: "approved", objectiveVersion: 2 });
});

test("an answer whose settled publication throws still refreshes the grant and tells the session", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "settled-publish-throws");
  withTask(registry, s);
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  let publications = 0;
  const unsubscribe = registry.subscribe((event) => {
    if (event.type === "review_upsert" && event.review.id === review.id && event.review.status !== "pending") {
      publications++;
      throw new Error("subscriber failed");
    }
  });
  try {
    const result = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept", { stopAskingIntent: true }), "human", OPERATOR);
    assert.equal(result?.kind, "committed");
  } finally {
    unsubscribe();
  }
  assert.ok(publications >= 1);
  assert.equal(registry.getSession(s.id)?.task?.intentStopAsking, true, "the grant refresh was skipped");
  assert.equal(sent.length, 1, "the session was not told");
});

test("a card committed before its publication threw holds the replacement instead of letting it apply", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "filing-publish-throws");
  const unsubscribe = registry.subscribe((event) => {
    if (event.type === "review_upsert") throw new Error("subscriber failed");
  });
  let decision;
  try {
    decision = classifierCard(registry, reviews, s, "write the docs instead");
  } finally {
    unsubscribe();
  }
  assert.deepEqual(decision, { kind: "filed" });
  assert.ok(registry.openIntentProposal(noteKeyFor(s)), "the committed card stands");
});

test("an open intent card does not read as an agent blocked inside a request_input call", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "not-blocked");
  classifierCard(registry, reviews, s, "write the docs instead");
  assert.equal(questionHoldsCompletion(card(registry, s)), true, "the card still holds completion");
  assert.equal(reviews.blockedInRequestInputCall(s.id), false);
});

test("a card's proposal moves with its review when another runtime adopts the conversation", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "adopted");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  const before = db.loadIntentProposal(review.id)!;
  db.inTransaction(() => reviews.persistRuntimeTransfer(s.id, "term:adopted"));
  const after = db.loadIntentProposal(review.id)!;
  assert.equal(after.sessionId, "term:adopted");
  assert.deepEqual([after.noteKey, after.objectiveVersion], [before.noteKey, before.objectiveVersion]);
});

test("a join whose publication throws still hands back its receipt", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "join-publish-throws");
  classifierCard(registry, reviews, s, "write the docs instead");
  const unsubscribe = registry.subscribe((event) => {
    if (event.type === "review_upsert") throw new Error("subscriber failed");
  });
  try {
    assert.equal(proposals.proposeSessionIntent(registry, reviews, s, "Write the docs and examples", "examples too").kind, "joined");
  } finally {
    unsubscribe();
  }
  assert.equal(db.loadIntentProposal(card(registry, s).id)?.alternatives.length, 1);
});

test("an identical ordinary question already pending is not reported as a filed card", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "occupied");
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  // The same question with no stored proposal: an ordinary review, as one from before schema 131.
  db.openDb().prepare("DELETE FROM intent_proposals WHERE review_id = ?").run(review.id);
  const filing = proposals.fileIntentProposal(registry, reviews, {
    sessionId: s.id, source: "classifier", proposed: "Write the docs", instruction: "write the docs instead",
    objectiveVersion: 1, promptRevision: registry.getGoal(s.id)!.promptRevision, relationship: "replace",
  });
  assert.equal(filing.kind, "refused");
});

test("a grant refresh whose publication throws still tells the session and commits the answer", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "grant-publish-throws");
  withTask(registry, s);
  classifierCard(registry, reviews, s, "write the docs instead");
  const review = card(registry, s);
  let armed = false;
  const unsubscribe = registry.subscribe((event) => {
    if (armed && event.type === "session_upsert") throw new Error("subscriber failed");
    if (event.type === "review_upsert" && event.review.id === review.id && event.review.status !== "pending") armed = true;
  });
  try {
    const result = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept", { stopAskingIntent: true }), "human", OPERATOR);
    assert.equal(result?.kind, "committed");
  } finally {
    unsubscribe();
  }
  assert.equal(sent.length, 1, "the session was not told");
});

test("an ordinary question carrying the card's decision id still reads as a blocked call", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "legacy-blocked");
  reviews.create(s.id, "input", "A question", "body", [{
    id: INTENT_PROPOSAL_DECISION, question: "Which?", options: [{ id: "accept", label: "Accept" }, { id: "keep", label: "Keep" }],
  }]);
  assert.equal(reviews.blockedInRequestInputCall(s.id), true);
});

test("an unedited Accept of an over-long intent's shortened copy keeps the intent", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const long = `Ship the parser ${"and keep every requirement ".repeat(400)}`.trim();
  const s = opened(registry, "long-unclear", long);
  classifierCard(registry, reviews, s, "something unclear", "unclear");
  const review = card(registry, s);
  assert.ok(review.intentProposal!.proposed.length < long.length, "precondition: the box holds a shortened copy");
  const result = proposals.resolveIntentProposal(registry, reviews, review.id, answer("accept"), "human", OPERATOR);
  assert.equal(result?.kind, "committed", "Accept was refused rather than read as Keep");
  assert.equal(db.loadIntentProposal(review.id)?.outcome, "kept");
  assert.notEqual(registry.getReview(review.id)?.status, "pending", "the card is settled");
  assert.equal(registry.getGoal(s.id)?.objectiveVersion, 1);
  assert.equal(registry.getGoal(s.id)?.objective, long);
});

test("a review with the card's decision id but no stored proposal still holds completion", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "legacy-holds");
  const review = reviews.create(s.id, "input", "A question", "body", [{
    id: INTENT_PROPOSAL_DECISION, question: "Which?", options: [{ id: "accept", label: "Accept" }],
  }]);
  assert.equal(proposals.isInactiveIntentProposal(registry, review), false);
});

test("a judged session whose card cannot be filed keeps its intent instead of replacing it", () => {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const s = opened(registry, "unfiled");
  classifierCard(registry, reviews, s, "write the docs instead");
  db.openDb().prepare("DELETE FROM intent_proposals WHERE review_id = ?").run(card(registry, s).id);
  const decision = classifierCard(registry, reviews, s, "write the docs instead");
  assert.equal(decision.kind, "steer");
  assert.match(decision.kind === "steer" ? decision.rationale : "", /^Kept, as no intent card could be filed:/);
});

test("an intent proposal row cannot be stored without its review id", () => {
  assert.throws(() => db.openDb().prepare(`INSERT INTO intent_proposals
    (review_id, note_key, session_id, source, objective_version, proposed, created_at) VALUES (NULL, 'k', 's', 'session', 1, 'x', 1)`).run());
});
