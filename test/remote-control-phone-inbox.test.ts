import assert from "node:assert/strict";
import { after, test } from "node:test";
import { rmSync } from "node:fs";

import type { ClaudeSdkDeps, ClaudeSdkMessage, ClaudeSdkPermissionResult } from "../src/server/harness/claude/sdk-types.ts";
import type { RemoteApprovalGate, SdkEvent, SdkLaunchOptions } from "../src/server/harness/types.ts";
import { decideWaitMode } from "../src/shared/async-input.ts";
import { REMOTE_CONTROL_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import {
  approvesRemoteCall, canonicalJson, REMOTE_APPROVAL_DECISION, REMOTE_GRANT_TTL_MS, REMOTE_INBOX_REFUSALS,
  remoteAnsweredLine, remoteApprovalRelay,
} from "../src/shared/remote-inbox.ts";
import type { ReviewKind } from "../src/shared/types.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// The phone inbox (Phase 5 of docs/plans/remote-control-sdk-sessions, source plan section 6): what a
// turn the operator typed through Remote Control may see and answer, and decline-and-relay with
// one-time grants. Registry events and scripted queries only: no `claude`, no claude.ai, no tokens.

const home = tempDir("mission-phone-inbox-");
process.env.MISSION_HOME = home;
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { RemoteInbox } = await import("../src/server/remote-inbox.ts");
const { createReviewResolver } = await import("../src/server/resolve-review.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { closeDb, loadHumanResolvedReviews, loadReview } = await import("../src/server/db.ts");
const { workflowReviewDecision } = await import("../src/server/workflows/context.ts");
const { claudeSdkSpec } = await import("../src/server/harness/claude/sdk.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { QueueManager } = await import("../src/server/queue.ts");

after(() => {
  applyFeatureFlagIntent({ kind: "flag", id: REMOTE_CONTROL_FLAG_ID, enabled: false });
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

let serial = 0;
const flag = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: REMOTE_CONTROL_FLAG_ID, enabled });

/** A registry with one task session (Remote Control on, in a phone turn) and the phone inbox over it. */
function fixture(options: { remote?: boolean } = {}) {
  flag(true);
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const delivered: Array<{ id: string; text: string }> = [];
  reviews.startContinuationRecovery((review, text) => { delivered.push({ id: review.id, text }); return true; });
  let clock = 1_000_000;
  const inbox = new RemoteInbox({ registry, reviews, resolve: createReviewResolver(registry, reviews, null, () => null), now: () => clock });
  const session = (name: string) => registry.registerSdkSession({ id: `sdk:phone-inbox-${++serial}`, name, agent: "claude", cwd: home, agentSessionId: `native-${serial}` });
  const phone = session("Phone task");
  const other = session("Other task");
  if (options.remote !== false) registry.applyDriverEvent(phone.id, { kind: "remote_control", state: "on", url: "https://claude.ai/code/session_x" });
  const startTurn = (id = phone.id, commandUuid = `cmd-${++serial}`, text: string | null = "use staging, and yes to the rest") => {
    registry.applyDriverEvent(id, { kind: "remote_turn", commandUuid, promptId: `p-${commandUuid}`, text, clientPlatform: null, startedAt: clock });
    return commandUuid;
  };
  const endTurn = (commandUuid: string, id = phone.id, clientPlatform = "android") => registry.applyDriverEvent(id, {
    kind: "remote_turn", commandUuid, promptId: `p-${commandUuid}`, text: "use staging, and yes to the rest", clientPlatform, startedAt: clock, endedAt: clock + 1,
  });
  const ask = (sessionId: string, kind: ReviewKind = "input") => kind === "input"
    ? reviews.create(sessionId, "input", "Which database?", "Which database?", [{ id: "q", question: "Which database?", options: [{ id: "0", label: "Staging" }, { id: "1", label: "Local" }] }])
    : reviews.create(sessionId, kind, `A ${kind}`, kind === "diff" ? "--- a\n+++ b\n" : "The plan",
      kind === "plan-decisions" ? [{ id: "path", question: "Path?", options: [{ id: "safe", label: "Safe" }, { id: "fast", label: "Fast" }] }] : null);
  const tick = (ms: number) => { clock += ms; };
  return { registry, reviews, inbox, phone: registry.getSession(phone.id)!, other: registry.getSession(other.id)!, startTurn, endTurn, ask, delivered, tick,
    live: (id: string) => registry.getSession(id)! };
}

const pick = (id: string, decisionId = "q", selected = ["0"]) => ({ id, action: "answer" as const, selections: [{ decisionId, selected, other: null }] });

// ---- shared rules -------------------------------------------------------------------------------

test("with Remote Control on, every kind a receipt-capable child asks waits as a message (D14)", () => {
  for (const kind of ["input", "plan-decisions", "diff", "plan"] as const) {
    assert.equal(decideWaitMode({ kind, snoozable: false, asyncCapable: true, messageable: true, remote: true }), "message", kind);
  }
  // Off: today's rule. A child that cannot take a receipt, or a session that cannot hear one, still waits in the call.
  assert.equal(decideWaitMode({ kind: "diff", snoozable: false, asyncCapable: true, messageable: true, remote: false }), "call");
  assert.equal(decideWaitMode({ kind: "diff", snoozable: false, asyncCapable: false, messageable: true, remote: true }), "call");
  assert.equal(decideWaitMode({ kind: "input", snoozable: true, asyncCapable: true, messageable: false, remote: true }), "call");
});

test("a grant key is the input's canonical JSON, whatever order its keys arrive in", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null } }), canonicalJson({ a: { c: null, d: [1, { y: 2, z: 1 }] }, b: 1 }));
  assert.notEqual(canonicalJson({ command: "npm test" }), canonicalJson({ command: "npm test " }));
  assert.equal(remoteAnsweredLine({ clientPlatform: "android" }), "Answered via Remote Control (Android)");
  assert.equal(remoteAnsweredLine({ clientPlatform: null }), "Answered via Remote Control");
  assert.match(remoteApprovalRelay("card-1"), /^Approval requested in Mission Control as card card-1\. .*remote_inbox_answer choosing allow, then make the same call again\. If they decline, answer it choosing deny and do not make the call\.$/);
  assert.equal(approvesRemoteCall({ status: "approved", selections: null }), true);
  assert.equal(approvesRemoteCall({ status: "answered", selections: [{ decisionId: REMOTE_APPROVAL_DECISION, selected: ["allow"], other: null }] }), true);
  assert.equal(approvesRemoteCall({ status: "answered", selections: [{ decisionId: REMOTE_APPROVAL_DECISION, selected: ["deny"], other: null }] }), false);
  assert.equal(approvesRemoteCall({ status: "answered", selections: [{ decisionId: REMOTE_APPROVAL_DECISION, selected: ["allow"], other: null, chat: true }] }), false);
  assert.equal(approvesRemoteCall({ status: "rejected", selections: null }), false);
});

// ---- the acceptance rule (source plan 6.2) ------------------------------------------------------

test("a listed card in scope is answered as the operator, via Remote Control, from the phone turn", () => {
  const f = fixture();
  const card = f.ask(f.phone.id);
  const commandUuid = f.startTurn();
  const listed = f.inbox.list(f.live(f.phone.id));
  assert.ok(!("refusal" in listed));
  assert.deepEqual(listed.cards.map((c) => [c.id, c.session, c.options.map((o) => o.label)]), [[card.id, "Phone task", ["Staging", "Local"]]]);
  const answered = f.inbox.answer(f.live(f.phone.id), pick(card.id));
  assert.ok(!("refusal" in answered), JSON.stringify(answered));
  const saved = loadReview(card.id)!;
  assert.equal(saved.status, "answered");
  assert.equal(saved.resolvedBy, "human");
  // The selection alone reaches the asker as the chosen option.
  assert.match(saved.response ?? "", /→ Staging/);
  assert.match(answered.text, /→ Staging/);
  assert.deepEqual(saved.via, { channel: "remote-control", sessionId: f.phone.id, commandUuid, promptText: "use staging, and yes to the rest", clientPlatform: null });
  assert.ok(loadHumanResolvedReviews(f.phone.id).some((r) => r.id === card.id), "read as the operator's own answer");
  // The turn's transcript row names the device afterwards.
  f.endTurn(commandUuid);
  assert.equal(f.registry.getReview(card.id)?.via?.clientPlatform, "android");
  assert.equal(loadReview(card.id)?.via?.clientPlatform, "android");
});

test("each acceptance condition refuses on its own", () => {
  // The preview off.
  {
    const f = fixture();
    const card = f.ask(f.phone.id);
    f.startTurn();
    f.inbox.list(f.live(f.phone.id));
    flag(false);
    assert.deepEqual(f.inbox.answer(f.live(f.phone.id), pick(card.id)), { refusal: REMOTE_INBOX_REFUSALS.flagOff, status: 403 });
    assert.deepEqual(f.inbox.list(f.live(f.phone.id)), { refusal: REMOTE_INBOX_REFUSALS.flagOff, status: 403 });
  }
  // Remote Control off for the session.
  {
    const f = fixture({ remote: false });
    const card = f.ask(f.phone.id);
    f.startTurn();
    assert.deepEqual(f.inbox.list(f.live(f.phone.id)), { refusal: REMOTE_INBOX_REFUSALS.remoteOff, status: 403 });
    assert.deepEqual(f.inbox.answer(f.live(f.phone.id), pick(card.id)), { refusal: REMOTE_INBOX_REFUSALS.remoteOff, status: 403 });
  }
  // Not in a Remote Control turn: listed in one, answered after it ended.
  {
    const f = fixture();
    const card = f.ask(f.phone.id);
    const turn = f.startTurn();
    f.inbox.list(f.live(f.phone.id));
    f.endTurn(turn);
    assert.deepEqual(f.inbox.answer(f.live(f.phone.id), pick(card.id)), { refusal: REMOTE_INBOX_REFUSALS.notRemoteTurn, status: 409 });
  }
  // A Remote Control turn whose prompt text is not known yet (no prompt hook).
  {
    const f = fixture();
    const card = f.ask(f.phone.id);
    f.startTurn(f.phone.id, "cmd-shown");
    f.inbox.list(f.live(f.phone.id));
    f.endTurn("cmd-shown");
    f.startTurn(f.phone.id, "cmd-silent", null);
    assert.deepEqual(f.inbox.answer(f.live(f.phone.id), pick(card.id)), { refusal: REMOTE_INBOX_REFUSALS.promptUnknown, status: 409 });
  }
  // Never shown to a Remote Control turn of this session.
  {
    const f = fixture();
    const card = f.ask(f.phone.id);
    f.startTurn();
    assert.deepEqual(f.inbox.answer(f.live(f.phone.id), pick(card.id)), { refusal: REMOTE_INBOX_REFUSALS.notShown, status: 409 });
  }
  // Out of scope: a task session never sees or answers another session's card.
  {
    const f = fixture();
    const foreign = f.ask(f.other.id);
    f.startTurn();
    const listed = f.inbox.list(f.live(f.phone.id));
    assert.ok(!("refusal" in listed));
    assert.deepEqual(listed.cards, []);
    assert.deepEqual(f.inbox.answer(f.live(f.phone.id), pick(foreign.id)), { refusal: REMOTE_INBOX_REFUSALS.outOfScope, status: 403 });
  }
  // No longer pending: settled from the dashboard after the phone listed it.
  {
    const f = fixture();
    const card = f.ask(f.phone.id);
    f.startTurn();
    f.inbox.list(f.live(f.phone.id));
    f.reviews.resolve(card.id, "answer", "Local", "human");
    assert.deepEqual(f.inbox.answer(f.live(f.phone.id), pick(card.id)), { refusal: REMOTE_INBOX_REFUSALS.notPending, status: 409 });
  }
});

test("a resident sees and answers the whole inbox; the asking session hears the answer as a message", () => {
  const f = fixture();
  f.registry.upsertTask(mkTask({ id: `task-resident-${serial}`, kind: "resident", status: "running", sessionId: f.phone.id }));
  const foreign = f.ask(f.other.id);
  f.reviews.detachWait(foreign.id, f.other.id);
  const own = f.ask(f.phone.id);
  f.startTurn();
  const listed = f.inbox.list(f.live(f.phone.id));
  assert.ok(!("refusal" in listed));
  // The whole inbox: this fixture's two cards, beside any other session's still pending.
  const ids = new Set(listed.cards.map((c) => c.id));
  assert.ok(ids.has(foreign.id) && ids.has(own.id), "both the resident's own card and another session's");
  assert.equal(listed.cards.find((c) => c.id === foreign.id)?.session, "Other task");
  const answered = f.inbox.answer(f.live(f.phone.id), pick(foreign.id, "q", ["1"]));
  assert.ok(!("refusal" in answered));
  assert.equal(loadReview(foreign.id)?.resolvedBy, "human");
  assert.ok(f.delivered.some((d) => d.id === foreign.id && /→ Local/.test(d.text)), "the other session is told through its outbox");
});

test("a session answering its own message-mode card is not sent the answer a second time", () => {
  const f = fixture();
  const own = f.reviews.create(f.phone.id, "input", "Which database?", "Which database?",
    [{ id: "q", question: "Which database?", options: [{ id: "0", label: "Staging" }, { id: "1", label: "Local" }] }],
    { snoozable: true, workflowDecisionEligible: true, waitMode: "message" });
  f.startTurn();
  f.inbox.list(f.live(f.phone.id));
  const answered = f.inbox.answer(f.live(f.phone.id), pick(own.id));
  assert.ok(!("refusal" in answered));
  assert.match(answered.text, /→ Staging/, "the tool result carries the answer");
  assert.equal(f.delivered.some((d) => d.id === own.id), false, "no continuation turn repeats it");
  // A workflow decision answered here counts as the operator's verified decision.
  const decision = workflowReviewDecision(loadReview(own.id)!);
  assert.equal(decision.verified, true);
});

test("a Goal amendment answered from the phone is confirmed as a desktop click, and records the turn", async (t) => {
  const { RELAYED_GOAL_FLAG } = await import("../src/shared/feature-flag-registry.ts");
  const { GOAL_AMENDMENT_DECISION } = await import("../src/shared/goal.ts");
  const { proposeGoalAmendment, fileAmendment } = await import("../src/server/goal/relayed-amendment.ts");
  const { seedGoal } = await import("./helpers/goal-seed.ts");
  applyFeatureFlagIntent({ kind: "flag", id: RELAYED_GOAL_FLAG, enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: RELAYED_GOAL_FLAG, enabled: false }));
  const f = fixture();
  f.registry.upsertTask(mkTask({ id: `task-${f.phone.id}`, kind: "ship", status: "running", sessionId: f.phone.id, repoRoot: home }));
  seedGoal(f.registry, f.phone.id, {
    objective: "Limit voice to two minutes.", prompt: "Limit voice to two minutes.", promptRevision: 1, objectiveVersion: 1,
    resolvedPromptRevision: 1, relationship: "initial",
  });
  const delivery = proposeGoalAmendment(f.registry, f.live(f.phone.id), f.other.id, "Use five instead.", { replaces: "two", replacement: "five" });
  assert.ok(typeof delivery !== "string", String(delivery));
  const id = fileAmendment(f.reviews, delivery.proposal, "delivery-phone");

  const command = f.startTurn(f.phone.id, undefined, "confirm the goal change");
  const listed = f.inbox.list(f.live(f.phone.id));
  assert.ok(!("refusal" in listed) && listed.cards.some((card) => card.id === id), "the amendment is listed to the phone turn");
  const answered = f.inbox.answer(f.live(f.phone.id), pick(id, GOAL_AMENDMENT_DECISION, ["confirm"]));
  assert.ok(!("refusal" in answered), JSON.stringify(answered));
  const review = f.registry.getReview(id)!;
  assert.equal(review.status, "answered");
  assert.equal(review.resolvedBy, "human");
  assert.equal(f.registry.getGoal(f.phone.id)?.objective, "Limit voice to five minutes.", "confirmed without a desktop click");
  assert.deepEqual(loadReview(id)?.via, {
    channel: "remote-control", sessionId: f.phone.id, commandUuid: command, promptText: "confirm the goal change", clientPlatform: null,
  });
  f.endTurn(command);
  assert.equal(loadReview(id)?.via?.clientPlatform, "android", "the device is filled in when the turn ends");
});

test("an intent card answered from the phone records the remote surface and the turn", async (t) => {
  const { INTENT_PROPOSAL_DECISION } = await import("../src/shared/intent.ts");
  const proposals = await import("../src/server/intent/proposals.ts");
  const { loadSessionIntentChanges } = await import("../src/server/db.ts");
  const { noteKeyFor } = await import("../src/server/registry.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "editable-intent", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "editable-intent", enabled: false }));
  const f = fixture();
  const phone = f.live(f.phone.id);
  f.registry.captureAcceptedPrompt(phone.id, "Ship the parser", phone.agentSessionId!);
  f.registry.resolveGoal(phone.id, {
    objective: "Ship the parser", text: "Ship the parser", source: "model", relationship: "initial", rationale: "opening request",
    objectiveVersion: 1, resolvedPromptRevision: 1, pendingPrompts: [],
  }, "Ship the parser");
  f.registry.captureAcceptedPrompt(phone.id, "actually just write the docs", phone.agentSessionId!);
  const goal = f.registry.getGoal(phone.id)!;
  assert.deepEqual(proposals.refinerIntentHooks(f.registry, f.reviews).decide(f.live(phone.id), {
    relationship: "replace", objective: "Write the docs", rationale: "a new deliverable", instruction: "actually just write the docs",
    revision: goal.promptRevision, objectiveVersion: goal.objectiveVersion,
  }), { kind: "filed" });
  const id = f.registry.openIntentProposal(noteKeyFor(f.live(phone.id)))!.reviewId;

  const command = f.startTurn(phone.id, undefined, "yes, switch to the docs");
  const listed = f.inbox.list(f.live(phone.id));
  assert.ok(!("refusal" in listed) && listed.cards.some((card) => card.id === id), "the intent card is listed to the phone turn");
  const answered = f.inbox.answer(f.live(phone.id), pick(id, INTENT_PROPOSAL_DECISION, ["accept"]));
  assert.ok(!("refusal" in answered), JSON.stringify(answered));
  assert.equal(f.registry.getGoal(phone.id)?.objective, "Write the docs");
  const [change] = loadSessionIntentChanges(noteKeyFor(f.live(phone.id)));
  assert.deepEqual([change?.origin, change?.actor, change?.surface, change?.reviewId], ["proposal_accepted", "human", "remote", id]);
  assert.equal(loadReview(id)?.via?.commandUuid, command);
  assert.equal(loadReview(id)?.via?.promptText, "yes, switch to the docs");
});

test("every card kind can be answered from the phone (D13)", () => {
  const f = fixture();
  const plan = f.ask(f.phone.id, "plan");
  const diff = f.ask(f.phone.id, "diff");
  const form = f.ask(f.phone.id, "plan-decisions");
  const free = f.reviews.create(f.phone.id, "input", "Anything else?", "Anything else?");
  f.startTurn();
  f.inbox.list(f.live(f.phone.id));
  assert.ok(!("refusal" in f.inbox.answer(f.live(f.phone.id), { id: plan.id, action: "approve" })));
  assert.ok(!("refusal" in f.inbox.answer(f.live(f.phone.id), { id: diff.id, action: "reject", response: "Not yet" })));
  assert.ok(!("refusal" in f.inbox.answer(f.live(f.phone.id), pick(form.id, "path", ["fast"]))));
  assert.ok(!("refusal" in f.inbox.answer(f.live(f.phone.id), { id: free.id, action: "answer", response: "No, ship it" })));
  assert.deepEqual([plan, diff, form, free].map((r) => [loadReview(r.id)?.status, loadReview(r.id)?.resolvedBy, loadReview(r.id)?.via?.channel]), [
    ["approved", "human", "remote-control"], ["rejected", "human", "remote-control"],
    ["answered", "human", "remote-control"], ["answered", "human", "remote-control"],
  ]);
  assert.match(loadReview(form.id)?.response ?? "", /→ Fast/);
});

// ---- decline-and-relay and one-time grants (source plan 6.4) ------------------------------------

test("a call in a phone turn is relayed as a card shown to that turn; an approving answer allows that exact call once", () => {
  const f = fixture();
  const gate = f.inbox.gateFor(f.phone.id);
  const input = { command: "npm run migrate", description: "Run the migration" };
  f.startTurn();
  const turn = f.registry.currentRemoteTurn(f.phone.id)!;
  const relayed = gate.decide({ toolName: "Bash", input, prompt: "Claude wants to run npm run migrate", remoteTurn: turn });
  assert.equal(relayed?.kind, "relayed");
  const cardId = relayed?.kind === "relayed" ? relayed.cardId : "";
  const card = f.registry.getReview(cardId)!;
  assert.equal(card.title, "Allow Bash?");
  assert.equal(card.waitMode, "message", "the agent was not held, so the card does not read as a stopped session");
  assert.equal(f.live(f.phone.id).pendingReviews, 0);
  // Filed in the phone turn, so it counts as shown: the first answer is accepted without a list.
  const answered = f.inbox.answer(f.live(f.phone.id), pick(cardId, REMOTE_APPROVAL_DECISION, ["allow"]));
  assert.ok(!("refusal" in answered), JSON.stringify(answered));
  assert.match(answered.text, /make exactly the same call again/);
  // Keys in any order match; the grant is spent by the first matching call.
  assert.deepEqual(gate.decide({ toolName: "Bash", input: { description: "Run the migration", command: "npm run migrate" }, prompt: "", remoteTurn: turn }), { kind: "allow" });
  assert.equal(gate.decide({ toolName: "Bash", input, prompt: "Claude wants to run npm run migrate", remoteTurn: turn })?.kind, "relayed", "single use");
});

test("a denying answer stores nothing; a different input or another session is not allowed; a grant expires after 10 minutes", () => {
  const f = fixture();
  f.startTurn();
  const turn = f.registry.currentRemoteTurn(f.phone.id)!;
  const gate = f.inbox.gateFor(f.phone.id);
  const input = { command: "rm -rf build" };
  const denied = gate.decide({ toolName: "Bash", input, prompt: "Claude wants to run rm -rf build", remoteTurn: turn });
  assert.equal(denied?.kind, "relayed");
  f.inbox.answer(f.live(f.phone.id), pick(denied?.kind === "relayed" ? denied.cardId : "", REMOTE_APPROVAL_DECISION, ["deny"]));
  assert.equal(gate.decide({ toolName: "Bash", input, prompt: "p", remoteTurn: null }), null, "nothing stored: outside a phone turn it is held as before");

  const allowed = gate.decide({ toolName: "Bash", input, prompt: "Claude wants to run rm -rf build", remoteTurn: turn });
  f.inbox.answer(f.live(f.phone.id), pick(allowed?.kind === "relayed" ? allowed.cardId : "", REMOTE_APPROVAL_DECISION, ["allow"]));
  assert.equal(gate.decide({ toolName: "Bash", input: { command: "rm -rf /" }, prompt: "p", remoteTurn: null }), null, "a different input is not the allowed call");
  assert.equal(gate.decide({ toolName: "Write", input, prompt: "p", remoteTurn: null }), null, "a different tool is not the allowed call");
  assert.equal(f.inbox.gateFor(f.other.id).decide({ toolName: "Bash", input, prompt: "p", remoteTurn: null }), null, "another session's call is not allowed");
  f.tick(REMOTE_GRANT_TTL_MS + 1);
  assert.equal(gate.decide({ toolName: "Bash", input, prompt: "p", remoteTurn: null }), null, "expired");
});

test("an approval from the dashboard leaves the grant too, and its agent is told to make the call again", () => {
  const f = fixture();
  f.startTurn();
  const gate = f.inbox.gateFor(f.phone.id);
  const input = { command: "npm test" };
  const relayed = gate.decide({ toolName: "Bash", input, prompt: "Claude wants to run npm test", remoteTurn: f.registry.currentRemoteTurn(f.phone.id) });
  const cardId = relayed?.kind === "relayed" ? relayed.cardId : "";
  f.reviews.addContinuationAddendum((review) => review.decisions?.[0]?.id === REMOTE_APPROVAL_DECISION ? "ADDENDUM" : null);
  f.reviews.resolve(cardId, "answer", "Allow once", "human", [{ decisionId: REMOTE_APPROVAL_DECISION, selected: ["allow"], other: null }]);
  assert.ok(f.delivered.some((d) => d.id === cardId && d.text.includes("ADDENDUM")), "the dashboard answer reaches the agent as a message");
  assert.deepEqual(gate.decide({ toolName: "Bash", input, prompt: "", remoteTurn: null }), { kind: "allow" });
});

test("only the operator grants: Foreman's or a delegating session's approval stores nothing", () => {
  const f = fixture();
  f.startTurn();
  const turn = f.registry.currentRemoteTurn(f.phone.id)!;
  const gate = f.inbox.gateFor(f.phone.id);
  for (const [by, input] of [["foreman", { command: "deploy a" }], [`session:${f.other.id}`, { command: "deploy b" }]] as const) {
    const relayed = gate.decide({ toolName: "Bash", input, prompt: "Claude wants to deploy", remoteTurn: turn });
    const cardId = relayed?.kind === "relayed" ? relayed.cardId : "";
    f.reviews.resolve(cardId, "answer", "Allow once", by, [{ decisionId: REMOTE_APPROVAL_DECISION, selected: ["allow"], other: null }]);
    assert.equal(f.registry.getReview(cardId)?.resolvedBy, by);
    assert.equal(gate.decide({ toolName: "Bash", input, prompt: "p", remoteTurn: null }), null, `${by} approved, so nothing is allowed`);
  }
});

test("the same call declined again before its card is answered points at that card instead of filing another", () => {
  const f = fixture();
  const gate = f.inbox.gateFor(f.phone.id);
  const input = { command: "npm run migrate" };
  f.startTurn();
  const first = gate.decide({ toolName: "Bash", input, prompt: "Claude wants to run npm run migrate", remoteTurn: f.registry.currentRemoteTurn(f.phone.id) });
  const cardId = first?.kind === "relayed" ? first.cardId : "";
  const before = f.registry.actionablePendingReviews().length;
  // A later phone turn retries before anyone answered: same card, shown to this turn too.
  f.startTurn();
  assert.deepEqual(gate.decide({ toolName: "Bash", input: { command: "npm run migrate" }, prompt: "again", remoteTurn: f.registry.currentRemoteTurn(f.phone.id) }),
    { kind: "relayed", cardId });
  assert.equal(f.registry.actionablePendingReviews().length, before, "no second card");
  assert.ok(!("refusal" in f.inbox.answer(f.live(f.phone.id), pick(cardId, REMOTE_APPROVAL_DECISION, ["allow"]))), "answerable from the later turn");
  // A different call still gets its own card.
  const other = gate.decide({ toolName: "Bash", input: { command: "npm test" }, prompt: "p", remoteTurn: f.registry.currentRemoteTurn(f.phone.id) });
  assert.ok(other?.kind === "relayed" && other.cardId !== cardId);
});

test("outside a phone turn, or with the preview off, a call is held for the operator as before", () => {
  const f = fixture();
  const gate = f.inbox.gateFor(f.phone.id);
  assert.equal(gate.decide({ toolName: "Bash", input: { command: "ls" }, prompt: "p", remoteTurn: null }), null);
  f.startTurn();
  flag(false);
  assert.equal(gate.decide({ toolName: "Bash", input: { command: "ls" }, prompt: "p", remoteTurn: f.registry.currentRemoteTurn(f.phone.id) }), null);
});

// ---- the driver ---------------------------------------------------------------------------------

class ScriptedQuery {
  private waiting: ((value: IteratorResult<ClaudeSdkMessage>) => void) | null = null;
  emit(message: ClaudeSdkMessage): void { this.waiting?.({ value: message, done: false }); this.waiting = null; }
  [Symbol.asyncIterator](): AsyncIterator<ClaudeSdkMessage> {
    return { next: () => new Promise((resolve) => { this.waiting = resolve; }) };
  }
  async return(): Promise<IteratorResult<ClaudeSdkMessage, void>> { return { value: undefined, done: true }; }
  async interrupt() { return undefined; }
  async setPermissionMode() {}
  async applyFlagSettings() {}
  async setModel() {}
  async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() { return { rate_limits_available: false, rate_limits: null }; }
}

async function launch(remoteApprovals?: RemoteApprovalGate) {
  let options: Record<string, unknown> = {};
  const query = new ScriptedQuery();
  const deps: ClaudeSdkDeps = {
    executable: async () => "/fake/bin/claude",
    env: () => ({ PATH: "/usr/bin" }),
    query: async ({ options: given }) => { options = given as unknown as Record<string, unknown>; return query as never; },
  };
  const handle = await claudeSdkSpec(deps).launch({
    cwd: "/wt/phone", stateHome: "/tmp/mission-sdk-state", prompt: "do the thing", model: null, effort: null,
    permissionMode: null, mcp: { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} },
    extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "", resume: null,
    ...(remoteApprovals ? { remoteApprovals } : {}),
  } as SdkLaunchOptions);
  const events: SdkEvent[] = [];
  void (async () => { for await (const event of handle.events) events.push(event); })();
  const canUseTool = options.canUseTool as (tool: string, input: Record<string, unknown>, o: { requestId: string; signal: AbortSignal }) => Promise<ClaudeSdkPermissionResult>;
  return { handle, options, events, canUseTool };
}

test("the driver declines a relayed call at once, runs a granted one, and holds anything else as before", async () => {
  const decisions: Array<ReturnType<RemoteApprovalGate["decide"]>> = [{ kind: "relayed", cardId: "card-7" }, { kind: "allow" }, null];
  const asks: unknown[] = [];
  const { handle, canUseTool, events, options } = await launch({ decide: (ask) => { asks.push(ask); return decisions.shift() ?? null; } });
  const signal = new AbortController().signal;
  const input = { command: "npm test" };
  assert.deepEqual(await canUseTool("Bash", input, { requestId: "r1", signal }), { behavior: "deny", message: remoteApprovalRelay("card-7") });
  assert.deepEqual(await canUseTool("Bash", input, { requestId: "r2", signal }), { behavior: "allow", updatedInput: input });
  let settled = false;
  void canUseTool("Bash", input, { requestId: "r3", signal }).then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "held for the operator");
  assert.ok(events.some((event) => event.kind === "request" && event.request.id === "r3"));
  assert.equal(events.some((event) => event.kind === "request" && event.request.id !== "r3"), false, "a relayed or granted call never shows a held prompt");
  assert.match(String((asks[0] as { prompt: string }).prompt), /npm test/);
  // The two tools are pre-approved and the Remote Control section is appended on such a launch.
  assert.ok((options.allowedTools as string[]).includes("mcp__mission-control__remote_inbox_answer"));
  assert.ok((options.allowedTools as string[]).includes("mcp__mission-control__remote_inbox_list"));
  assert.match((options.systemPrompt as { append: string }).append, /## Remote Control\n/);
  await handle.stop();
});

test("a launch without the gate (preview off) pre-approves no phone tools and appends no Remote Control section", async () => {
  const { handle, options } = await launch();
  assert.equal((options.allowedTools as string[]).some((tool) => tool.includes("remote_inbox")), false);
  assert.doesNotMatch((options.systemPrompt as { append: string }).append, /## Remote Control\n/);
  await handle.stop();
});

// ---- the routes -----------------------------------------------------------------------------------

test("the MCP routes are token-guarded and answer from the calling session; request_review is filed while Remote Control is on", async () => {
  flag(true);
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  reviews.startContinuationRecovery(() => true);
  const sdk = { registerRemoteApprovals: () => {} } as unknown as import("../src/server/sdk/supervisor.ts").SdkSupervisor;
  const app = buildApp({ registry, reviews, queues: new QueueManager(registry), tasks: {} as import("../src/server/tasks.ts").TaskManager, sdkSessions: sdk });
  const phone = registry.registerSdkSession({ id: `sdk:phone-route-${++serial}`, name: "Route task", agent: "claude", cwd: home, agentSessionId: `native-${serial}` });
  registry.applyDriverEvent(phone.id, { kind: "remote_control", state: "on", url: "https://claude.ai/code/session_y" });
  const headers = { host: "localhost", "content-type": "application/json" };
  const agent = { ...headers, "x-harness-token": ensureToken() };
  const post = (path: string, body: unknown, h: Record<string, string> = agent) => app.request(path, { method: "POST", headers: h, body: JSON.stringify(body) });

  assert.equal((await post("/mcp/remote-inbox/list", { env: {}, sessionId: phone.id }, headers)).status, 401);
  const notTurn = await post("/mcp/remote-inbox/list", { env: {}, sessionId: phone.id });
  assert.equal(notTurn.status, 409);
  assert.deepEqual(await notTurn.json(), { error: REMOTE_INBOX_REFUSALS.notRemoteTurn });

  const filed = await post("/mcp/reviews", { env: {}, sessionId: phone.id, kind: "diff", title: "Rename", body: "--- a\n+++ b\n", asyncCapable: true });
  const created = await filed.json() as { id: string; wait: string; receipt?: string };
  assert.equal(created.wait, "message");
  assert.match(created.receipt ?? "", /your diff is in the operator's Mission Control inbox/);

  registry.applyDriverEvent(phone.id, { kind: "remote_turn", commandUuid: "cmd-route", promptId: "p", text: "approve the rename", clientPlatform: null, startedAt: 1 });
  const listed = await post("/mcp/remote-inbox/list", { env: {}, sessionId: phone.id });
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json() as { cards: Array<{ id: string }> }).cards.map((c) => c.id), [created.id]);
  const answered = await post("/mcp/remote-inbox/answer", { env: {}, sessionId: phone.id, id: created.id, action: "approve" });
  assert.equal(answered.status, 200);
  assert.equal((await answered.json() as { status: string }).status, "approved");
  assert.equal(registry.getReview(created.id)?.via?.promptText, "approve the rename");
});
