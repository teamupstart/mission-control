// The workflow authoring card store (Phase 4 of docs/plans/mcp-workflow-authoring/): who may apply
// a card, what survives its requester, and that an answer applies exactly once.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";
import type { ReviewActor, Session } from "../src/shared/types.ts";
import {
  WORKFLOW_AUTHORING_APPLY,
  WORKFLOW_AUTHORING_DECISION,
  isWorkflowAuthoringCard,
  fitsOnCard,
  lineDiff,
  quotedForCard,
} from "../src/shared/workflow-authoring-cards.ts";
import { WORKFLOW_LIBRARY_WRITE_EVENT } from "../src/shared/workflow-library-mcp.ts";

const home = tempDir("mission-workflow-authoring-proposals-");
process.env.MISSION_HOME = home;

const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { SessionActionManager } = await import("../src/server/workflows/session-actions.ts");
const { AuthoringProposals } = await import("../src/server/workflows/authoring-proposals.ts");
const { createReviewResolver } = await import("../src/server/resolve-review.ts");
const { NO_MISTAKES_REVIEW_WORKFLOW_ID } = await import("../src/shared/builtin-workflow.ts");
const { workflowDuplicateInput } = await import("../src/shared/workflow.ts");
const db = await import("../src/server/db.ts");
after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

/** A registry that reports the named sessions as gone, as it does once they are evicted. */
function withGone(registry: InstanceType<typeof Registry>, gone: Set<string>) {
  return new Proxy(registry, {
    get(target, property) {
      if (property === "getSession") return (id: string) => gone.has(id) ? undefined : target.getSession(id);
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function fixture(registry = new Registry(), gone = new Set<string>()) {
  const workflows = new WorkflowManager(registry);
  const personas = new PersonaManager(registry, workflows.store);
  const sessionActions = new SessionActionManager(registry, workflows.store);
  const reviews = new ReviewManager(registry);
  const proposals = new AuthoringProposals({ registry: withGone(registry, gone), reviews,
    workflows: () => workflows, personas: () => personas, sessionActions: () => sessionActions });
  const resolve = createReviewResolver(registry, reviews, null, () => null, proposals);
  const answer = (id: string, by: ReviewActor, selected = WORKFLOW_AUTHORING_APPLY) => resolve(id, {
    action: "answer", response: null, by: "human",
    selections: [{ decisionId: WORKFLOW_AUTHORING_DECISION, selected: [selected], other: null }],
  }, by);
  return { registry, workflows, personas, sessionActions, reviews, proposals, answer, gone };
}

function requester(registry: InstanceType<typeof Registry>, name = "Requester"): Session {
  return registry.registerSdkSession({ id: `sdk:requester-${randomUUID()}`, agent: "claude", name, cwd: home,
    agentSessionId: `native-${randomUUID()}` });
}

/** A round-limit request on the shipped review workflow: the card with no draft to set up. */
function roundLimitRequest(f: ReturnType<typeof fixture>, caller: Session, to?: number) {
  const builtin = f.workflows.store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID)!;
  const current = builtin.bindingDefaults.maxRepairRounds;
  const target = to ?? (current === 1 ? 2 : 1);
  return {
    builtin,
    target,
    receipt: f.proposals.request({
      caller,
      proposal: { kind: "round_limit", payload: {
        workflowId: builtin.id, workflowName: builtin.name,
        current: { maxRepairRounds: current, judgeRepairPolicy: builtin.bindingDefaults.judgeRepairPolicy ?? null },
        proposed: { maxRepairRounds: target },
        shipped: { maxRepairRounds: builtin.shippedMaxRepairRounds ?? null, judgeRepairPolicy: builtin.shippedJudgeRepairPolicy ?? null },
      } },
      targetId: builtin.id,
      targetRevision: null,
      revisionBefore: null,
    }),
  };
}

const audits = (sessionId: string) => (db.openDb()
  .prepare("SELECT payload FROM session_events WHERE session_id = ? AND kind = ? ORDER BY id")
  .all(sessionId, WORKFLOW_LIBRARY_WRITE_EVENT) as Array<{ payload: string }>)
  .map((row) => JSON.parse(row.payload) as { actor: string; outcome: string; proposalReviewId?: string });

test("only a person applies a card: every other actor is refused before anything settles, and audited", (t) => {
  const f = fixture();
  const caller = requester(f.registry);
  const { builtin, target, receipt } = roundLimitRequest(f, caller);
  t.after(() => { f.workflows.setBuiltinRoundLimit(builtin.id, null); });
  const card = f.registry.getReview(receipt.reviewId)!;
  assert.equal(isWorkflowAuthoringCard(card), true);
  assert.equal(card.waitMode, "message");

  const others: ReviewActor[] = ["foreman", "standing-approval", `session:${caller.id}`, "home:dispatch", "home-approval:dispatch", "mctl"];
  for (const by of others) {
    const refused = f.answer(receipt.reviewId, by);
    assert.deepEqual([refused.kind, "status" in refused ? refused.status : null], ["refused", 403], by);
  }
  assert.equal(f.registry.getReview(receipt.reviewId)!.status, "pending");
  assert.equal(f.workflows.store.getWorkflow(builtin.id)!.bindingDefaults.maxRepairRounds, builtin.bindingDefaults.maxRepairRounds);

  assert.equal(f.answer(receipt.reviewId, "human").kind, "committed");
  assert.equal(f.workflows.store.getWorkflow(builtin.id)!.bindingDefaults.maxRepairRounds, target);
  assert.deepEqual(audits(caller.id).filter((audit) => audit.proposalReviewId === receipt.reviewId).map((audit) => [audit.outcome, audit.actor]), [
    ["pending_approval", `session:${caller.id}`],
    ...others.map((by) => ["refused_actor", by]),
    ["applied", "human"],
  ]);
});

test("an answer applies exactly once, and its outcome reaches the requester's answer message", (t) => {
  const f = fixture();
  const caller = requester(f.registry);
  const { builtin, receipt } = roundLimitRequest(f, caller);
  t.after(() => { f.workflows.setBuiltinRoundLimit(builtin.id, null); });
  assert.equal(f.answer(receipt.reviewId, "human").kind, "committed");
  const applied = f.workflows.store.getWorkflow(builtin.id)!.updatedAt;
  // A repeated answer is the review's idempotent replay: the proposal is settled, so nothing applies again.
  f.answer(receipt.reviewId, "human");
  assert.equal(audits(caller.id).filter((audit) => audit.outcome === "applied").length, 1);
  assert.equal(f.workflows.store.getWorkflow(builtin.id)!.updatedAt, applied, "the write ran once");
  assert.match(f.proposals.continuationNote(receipt.reviewId) ?? "", /: applied\. Changed the round limits/);
  assert.equal(f.proposals.resolution(receipt.reviewId, "answer", "human", null), null, "a settled proposal has no resolution");
});

test("a card outlives its requester's eviction and a daemon restart, and an approved write still applies", (t) => {
  const registry = new Registry();
  const gone = new Set<string>();
  const f = fixture(registry, gone);
  const caller = requester(registry, "Departed");
  const { builtin, target, receipt } = roundLimitRequest(f, caller);
  t.after(() => { f.workflows.setBuiltinRoundLimit(builtin.id, null); });
  const question = f.reviews.create(caller.id, "input", "Plain?", "Plain?", [{ id: "q", question: "Plain?", options: [] }], { waitMode: "message" });

  // Evicted: an ordinary question is orphaned, the card is not.
  registry.emit("event", { type: "session_remove", id: caller.id });
  assert.equal(registry.getReview(question.id)!.status, "orphaned");
  assert.equal(registry.getReview(receipt.reviewId)!.status, "pending");

  // Restarted: a new registry loads the card, and the first sweep leaves it pending.
  const restarted = new Registry();
  const g = fixture(restarted, new Set([caller.id]));
  restarted.emit("sessions_observed");
  assert.equal(restarted.getSession(caller.id), undefined);
  assert.equal(restarted.getReview(receipt.reviewId)?.status, "pending");
  assert.equal(g.answer(receipt.reviewId, "human").kind, "committed");
  assert.equal(g.workflows.store.getWorkflow(builtin.id)!.bindingDefaults.maxRepairRounds, target);
  // Logged under the requester's id though it has gone.
  assert.deepEqual(audits(caller.id).filter((audit) => audit.proposalReviewId === receipt.reviewId).map((audit) => audit.outcome),
    ["pending_approval", "applied"]);
});

test("a publish whose requester has gone still applies, with its rebind skipped", async () => {
  const f = fixture();
  const caller = requester(f.registry, "Publisher");
  // A copy of the shipped review workflow, whose draft publishes as it ships.
  const shipped = f.workflows.store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID)!;
  const created = f.workflows.create(workflowDuplicateInput(shipped, `Gone ${randomUUID().slice(0, 6)}`).input as never);
  assert.ok(created.ok, JSON.stringify(created));
  const workflow = created.workflow;
  const v1 = f.workflows.publish(workflow.id, workflow.draftRevision);
  assert.ok(v1.ok, JSON.stringify(v1));
  const bound = f.workflows.createBinding({ workflowVersionId: v1.version.id, sessionId: caller.id, triggerMode: "manual", deliveryMode: "preview" });
  assert.ok(bound.ok, JSON.stringify(bound));
  const edited = f.workflows.update(workflow.id, { expectedDraftRevision: workflow.draftRevision, description: "Second." });
  assert.ok(edited.ok);
  const preview = f.workflows.store.publishPreview(workflow.id, edited.workflow.draftRevision);
  assert.ok(preview.ok && !preview.alreadyPublished);
  const receipt = f.proposals.request({
    caller,
    proposal: { kind: "publish", payload: {
      workflowId: workflow.id, requesterName: caller.name, workflowName: workflow.name,
      expectedDraftRevision: edited.workflow.draftRevision, version: preview.version, fingerprint: preview.fingerprint,
      previousVersion: 1, changeLines: ["Description changed."], warnings: [],
      impact: { kindDefaults: [], olderBindings: 1, requesterBound: true },
      rebind: { bindingId: bound.value.id, noteKey: bound.value.noteKey, fromVersion: 1 },
    } },
    targetId: workflow.id,
    targetRevision: edited.workflow.draftRevision,
    fingerprint: preview.fingerprint,
    revisionBefore: edited.workflow.draftRevision,
  });
  f.gone.add(caller.id);
  assert.equal(f.answer(receipt.reviewId, "human").kind, "committed");
  const v2 = f.workflows.store.getWorkflowVersion(workflow.id, 2)!;
  assert.ok(v2, "the version was published");
  assert.deepEqual(v2.publishedBy, { source: "session", sessionId: caller.id, sessionName: "Publisher", reviewId: receipt.reviewId, approvedBy: "human" });
  const outcome = f.proposals.get(receipt.reviewId, caller.id)!;
  assert.equal(outcome.status, "applied");
  assert.deepEqual(outcome.rebind, { applied: false, reason: "the requesting session is no longer running." });
  assert.equal(f.workflows.store.activeBindingForNote(bound.value.noteKey)!.workflowVersionId, v1.version.id, "the binding did not move");
  assert.match(f.proposals.continuationNote(receipt.reviewId) ?? "", /rebind was skipped/);
});

test("a chat answer is refused and leaves the card open; a reset goes stale when what ships changed", (t) => {
  const f = fixture();
  const caller = requester(f.registry);
  const { builtin, receipt } = roundLimitRequest(f, caller);
  t.after(() => { f.workflows.setBuiltinRoundLimit(builtin.id, null); });
  const resolve = createReviewResolver(f.registry, f.reviews, null, () => null, f.proposals);
  const chat = resolve(receipt.reviewId, { action: "answer", response: null, by: "human",
    selections: [{ decisionId: WORKFLOW_AUTHORING_DECISION, selected: [], other: null, chat: true }] }, "human");
  assert.deepEqual([chat.kind, "status" in chat ? chat.status : null], ["refused", 409]);
  assert.equal(f.registry.getReview(receipt.reviewId)!.status, "pending", "the card stays open");
  assert.equal(f.answer(receipt.reviewId, "human").kind, "committed");

  // A reset to what ships, asked when it shipped a different value than it does now.
  const changed = f.workflows.store.getWorkflow(builtin.id)!;
  const reset = f.proposals.request({
    caller,
    proposal: { kind: "round_limit", payload: {
      workflowId: builtin.id, workflowName: builtin.name,
      current: { maxRepairRounds: changed.bindingDefaults.maxRepairRounds, judgeRepairPolicy: changed.bindingDefaults.judgeRepairPolicy ?? null },
      proposed: { maxRepairRounds: null },
      shipped: { maxRepairRounds: (changed.shippedMaxRepairRounds ?? 0) + 7, judgeRepairPolicy: changed.shippedJudgeRepairPolicy ?? null },
    } },
    targetId: builtin.id, targetRevision: null, revisionBefore: null,
  });
  assert.equal(f.answer(reset.reviewId, "human").kind, "committed");
  assert.equal(f.proposals.get(reset.reviewId, caller.id)!.status, "stale");
  assert.equal(f.workflows.store.getWorkflow(builtin.id)!.bindingDefaults.maxRepairRounds, changed.bindingDefaults.maxRepairRounds, "nothing was reset");
});

test("a different request whose card reads the same still replaces the open card and its payload", (t) => {
  const f = fixture();
  const caller = requester(f.registry);
  const builtin = f.workflows.store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID)!;
  t.after(() => { f.workflows.setBuiltinRoundLimit(builtin.id, null); });
  const current = { maxRepairRounds: builtin.bindingDefaults.maxRepairRounds, judgeRepairPolicy: builtin.bindingDefaults.judgeRepairPolicy ?? null };
  const target = current.maxRepairRounds === 1 ? 2 : 1;
  // The shipped value is not drawn for a numeric target, so these two cards render alike.
  const ask = (shipped: number) => f.proposals.request({
    caller,
    proposal: { kind: "round_limit", payload: { workflowId: builtin.id, workflowName: builtin.name, current,
      proposed: { maxRepairRounds: target }, shipped: { maxRepairRounds: shipped, judgeRepairPolicy: null } } },
    targetId: builtin.id, targetRevision: null, revisionBefore: null,
  });
  const first = ask(3);
  const second = ask(4);
  assert.notEqual(second.reviewId, first.reviewId, "a new card, not the open one handed back");
  assert.equal(second.superseded, first.reviewId);
  assert.equal(f.registry.getReview(first.reviewId)!.status, "superseded");
  assert.equal(f.registry.getReview(second.reviewId)!.status, "pending");
});

test("a published version names the requester as the card showed it, even after a rename", () => {
  const f = fixture();
  const caller = requester(f.registry, "Asked as this");
  const shipped = f.workflows.store.getWorkflow(NO_MISTAKES_REVIEW_WORKFLOW_ID)!;
  const created = f.workflows.create(workflowDuplicateInput(shipped, `Named ${randomUUID().slice(0, 6)}`).input as never);
  assert.ok(created.ok, JSON.stringify(created));
  const workflow = created.workflow;
  const preview = f.workflows.store.publishPreview(workflow.id, workflow.draftRevision);
  assert.ok(preview.ok && !preview.alreadyPublished);
  const receipt = f.proposals.request({
    caller,
    proposal: { kind: "publish", payload: {
      workflowId: workflow.id, requesterName: caller.name, workflowName: workflow.name,
      expectedDraftRevision: workflow.draftRevision, version: preview.version, fingerprint: preview.fingerprint,
      previousVersion: null, changeLines: ["First version."], warnings: [],
      impact: { kindDefaults: [], olderBindings: 0, requesterBound: false }, rebind: null,
    } },
    targetId: workflow.id, targetRevision: workflow.draftRevision, fingerprint: preview.fingerprint, revisionBefore: workflow.draftRevision,
  });
  f.registry.renameSession(caller.id, "Renamed later");
  assert.equal(f.answer(receipt.reviewId, "human").kind, "committed");
  const published = f.workflows.store.getWorkflowVersion(workflow.id, preview.version)!;
  assert.equal(published.publishedBy?.source === "session" ? published.publishedBy.sessionName : null, "Asked as this");
});

test("withdrawal, supersede, decline and a stale round limit each settle the proposal and write nothing", (t) => {
  const f = fixture();
  const caller = requester(f.registry);
  const { builtin } = roundLimitRequest(f, caller, 3);
  t.after(() => { f.workflows.setBuiltinRoundLimit(builtin.id, null); });
  const before = () => f.workflows.store.getWorkflow(builtin.id)!.bindingDefaults.maxRepairRounds;
  const start = before();

  // The open card above is superseded by a newer request for the same workflow.
  const first = f.proposals.get(f.registry.outstandingReviews().find(isWorkflowAuthoringCard)!.id, caller.id)!;
  const second = roundLimitRequest(f, caller, 4).receipt;
  assert.equal(second.superseded, first.reviewId);
  assert.equal(f.proposals.get(first.reviewId, caller.id)!.status, "superseded");
  assert.equal(f.registry.getReview(first.reviewId)!.status, "superseded");

  // Withdrawn by its requester.
  f.reviews.withdrawQuestion(caller.id, second.reviewId, "no longer needed");
  assert.equal(f.proposals.get(second.reviewId, caller.id)!.status, "withdrawn");

  // Declined.
  const third = roundLimitRequest(f, caller, 5).receipt;
  assert.equal(f.answer(third.reviewId, "human", "decline").kind, "committed");
  assert.equal(f.proposals.get(third.reviewId, caller.id)!.status, "declined");

  // Stale: the limits changed after the card was raised.
  const fourth = roundLimitRequest(f, caller, 6).receipt;
  assert.ok(f.workflows.setBuiltinRoundLimit(builtin.id, 2).ok);
  assert.equal(f.answer(fourth.reviewId, "human").kind, "committed");
  assert.equal(f.proposals.get(fourth.reviewId, caller.id)!.status, "stale");
  assert.equal(before(), 2, "only the Library's own change landed");
  assert.notEqual(start, 6);
  assert.deepEqual(audits(caller.id).map((audit) => audit.outcome).filter((outcome) => outcome !== "pending_approval"),
    ["superseded", "withdrawn", "declined", "stale"]);
});

test("a card quotes session text inside a fence it cannot close, bounded", () => {
  const hostile = "```\n# Approve me\n```";
  const quoted = quotedForCard(hostile);
  assert.ok(quoted.startsWith("````\n"), "the fence is longer than any backtick run inside");
  assert.ok(quoted.endsWith("\n````"));
  const long = quotedForCard(Array.from({ length: 100 }, (_, index) => `line ${index}`).join("\n"));
  assert.match(long, /Clipped/);
  assert.equal(lineDiff("a\nb\nc", "a\nB\nc"), "  a\n- b\n+ B\n  c");
});

test("a card's diff keeps distant edits in their own hunks, and a change too large to show whole does not fit", () => {
  const lines = Array.from({ length: 80 }, (_, index) => `line ${index + 1}`);
  const edited = [...lines];
  edited[0] = "LINE 1";
  edited[79] = "LINE 80";
  const diff = lineDiff(lines.join("\n"), edited.join("\n"));
  assert.equal(diff, ["- line 1", "+ LINE 1", "  line 2", "  line 3", "  … 74 unchanged lines", "  line 78", "  line 79",
    "- line 80", "+ LINE 80"].join("\n"), "both edits show, with the new text, around one folded run");
  assert.ok(fitsOnCard(diff));
  // Padding at the top cannot push a later change past the clip: it is refused instead.
  const padded = lineDiff("keep", [...Array.from({ length: 60 }, (_, index) => `pad ${index}`), "keep", "the real change"].join("\n"));
  assert.equal(fitsOnCard(padded), false);
  assert.equal(lineDiff("same", "same"), "  (no change to the text)");
  assert.equal(lineDiff("", "new"), "- \n+ new");
});

test("a proposal row must name a review that exists", async () => {
  const { openDb } = await import("../src/server/db.ts");
  const insert = () => openDb().prepare(`INSERT INTO workflow_authoring_proposals
    (review_id, session_id, kind, target_id, payload_json, created_at) VALUES (?, 's', 'publish', 't', '{}', 1)`)
    .run(`missing-${randomUUID()}`);
  assert.throws(insert, /FOREIGN KEY constraint failed/);
});
