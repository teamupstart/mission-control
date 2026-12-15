import { unexpectedActiveSdkDelivery } from "./helpers/pending-turn-sender.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";
import type { PlanDecision, Session } from "../src/shared/types.ts";

// "Remind me later" on a filed `request_plan_decisions` form: it moves
// when the operator is asked and nothing else. The plan stays unapproved, its agent is told
// nothing, every hold of an open filed form stays, and the form comes back on time, after a
// restart too, with its answer reaching the agent by the filed form's own message.

const home = tempDir("mission-plan-form-remind-later-");
process.env.HARNESS_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb, loadPendingReviews, loadHumanResolvedReviews, loadReview } = await import("../src/server/db.ts");
const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { ReviewManager, ReviewResolutionError, filedReviewReceipt } = await import("../src/server/reviews.ts");
const { reviewToolResult } = await import("../src/shared/review-item.ts");
const { canSnoozeReview, snoozeMeanwhileLabel, PLAN_SNOOZE_MEANWHILE, provisionalOptions } = await import("../src/shared/review-snooze.ts");
const { awaitsOperator, reportBucket } = await import("../src/shared/session.ts");
const { heldBySnoozedPlan } = await import("../src/shared/async-input.ts");
const { detectStall } = await import("../src/shared/stall.ts");
const { decideQueueTick } = await import("../src/server/foreman/queue-machine.ts");

const HOUR = 60 * 60_000;
const decisions: PlanDecision[] = [
  { id: "linter", question: "Which linter?", options: [{ id: "biome", label: "biome" }, { id: "eslint", label: "eslint", recommended: true }] },
  { id: "rollout", question: "How should it roll out?", options: [{ id: "warn", label: "Warn first" }, { id: "block", label: "Block CI at once" }] },
];

let sequence = 0;

function fixture(prefix: string, registry = new Registry()) {
  const suffix = `${prefix}-${++sequence}`;
  const id = `sdk:${suffix}`;
  registry.registerSdkSession({ id, agent: "claude", name: suffix, cwd: `/repo/${suffix}`, agentSessionId: `thread:${suffix}` });
  registry.applyDriverEvent(id, { kind: "state", state: "idle", activity: null });
  const pendingTurns = new PendingTurnManager(
    registry,
    { ...unexpectedActiveSdkDelivery, sendWhenIdle: async () => "started" },
    { idleSettleMs: 60_000 },
  );
  pendingTurns.start();
  const reviews = new ReviewManager(registry);
  reviews.startContinuationRecovery((review, text, kind) =>
    pendingTurns.submitReviewContinuation(review.id, review.sessionId, text, kind).ok);
  const file = (title = "Linter rollout plan") =>
    reviews.create(id, "plan-decisions", title, `# ${title}\n\nAdd one linter to CI.`, decisions, { waitMode: "message" });
  const session = () => registry.getSession(id)!;
  const turns = () => session().pendingTurns ?? [];
  return { id, registry, reviews, file, session, turns };
}

test("a filed plan form offers Remind me later, and a plan form waiting in its call never does", () => {
  const f = fixture("eligible");
  const filed = f.file();
  const call = f.reviews.create(f.id, "plan-decisions", "Call plan", "Call plan", decisions);
  assert.equal(filed.waitMode, "message");
  assert.equal(call.waitMode, undefined);

  assert.equal(canSnoozeReview(filed), true);
  assert.equal(canSnoozeReview(call), false);
  assert.throws(() => f.reviews.snooze(call.id, HOUR, { mode: "hold" }), ReviewResolutionError);
  assert.throws(() => f.reviews.snooze(call.id, HOUR, { mode: "hold" }), /waits for its answer inside a tool call/);
  assert.equal(f.registry.getReview(call.id)?.status, "pending", "refused, the call's form stays open");
});

test("a plan form can only be held: no best judgment and no option stands as a provisional answer", () => {
  const f = fixture("hold-only");
  const filed = f.file();
  assert.deepEqual(provisionalOptions(filed), [], "its first decision speaks for none of the others");
  assert.throws(() => f.reviews.snooze(filed.id, HOUR, { mode: "judgment" }), /can only be held/);
  assert.throws(() => f.reviews.snooze(filed.id, HOUR, { mode: "option", optionId: "eslint" }), /can only be held/);
  assert.equal(f.registry.getReview(filed.id)?.status, "pending");
});

test("snoozing a filed plan sends its agent the not-approved receipt at once, takes it off amber, and keeps it held", () => {
  const f = fixture("snooze");
  const filed = f.file();
  assert.equal(f.session().pendingReviews, 1);
  assert.equal(reportBucket(f.session()), "needs-you");

  const at = Date.now();
  const snoozed = f.reviews.snooze(filed.id, 2 * HOUR, { mode: "hold" }, at)!;
  assert.equal(snoozed.status, "snoozed");
  assert.deepEqual(snoozed.snooze, { at, until: at + 2 * HOUR, mode: "hold", optionId: null, remindedAt: null });
  // Its call returned when the form was filed, so the receipt goes at once as a message, through
  // the same remind-later outbox a detached question's instruction uses.
  assert.deepEqual(f.turns().map((t) => t.id), [`review-continuation:snooze:${filed.id}`]);
  const receipt = f.turns()[0]!.text;
  const [marker, lead, ...rest] = receipt.split("\n\n");
  assert.equal(marker, `[mission-control:remind-later review=${filed.id}]`);
  assert.match(lead!, /^Your filed plan "Linter rollout plan" \(Mission Control review [^)]+\) is not answered yet: the operator chose "Remind me later" on it/);
  const body = rest.join("\n\n");
  assert.match(body, /^Not approved: the operator chose "Remind me later" for this plan/);
  assert.match(body, /ask them again in (about )?2 hours/);
  assert.match(body, /a snooze is never approval/);
  assert.match(body, /Meanwhile, the operator chose: do only read-only preparation and hold everything that depends on the plan\./);
  assert.match(body, /Do not file this plan again and do not poll for it/);
  assert.match(body, /The answer arrives as a message in this conversation/);
  assert.doesNotMatch(receipt, /request_input|Continue your original task|provisional/);
  assert.equal(snoozeMeanwhileLabel(snoozed, snoozed.snooze!), PLAN_SNOOZE_MEANWHILE);

  // Not amber, not counted, but still a gate the operator owns.
  const session = f.session();
  assert.equal(session.pendingReviews, 0);
  assert.equal(session.openQuestions, 0);
  assert.equal(session.snoozedPlanForms, 1);
  assert.equal(reportBucket(session), "idle");
  assert.equal(heldBySnoozedPlan(session), true);
  assert.equal(awaitsOperator(session), true);
});

test("a plan task cannot complete, close its session, or have its phase tasks released while its plan is snoozed and unapproved", () => {
  const f = fixture("holds");
  const filed = f.file();
  f.reviews.snooze(filed.id, HOUR, { mode: "hold" });
  const session = f.session();

  // Prompted completion, workflow resumption, automatic evidence preparation and hibernation all
  // read this one hold; the phase tasks wait on the plan task completing.
  assert.equal(f.registry.completionHeldByQuestion(session), true);
  // Prompted completion is refused at the hold itself: the session is idle, not amber, and the
  // logical key is its own, so nothing before the hold refuses it first.
  assert.equal(f.registry.consumePromptedGeneration(f.id, {
    logicalKey: noteKeyFor(session)!, generation: 1, expectedIntent: null, ask: false, directHandoff: null, decision: null,
  } as unknown as Parameters<typeof f.registry.consumePromptedGeneration>[1]), false);
  // A snooze records no resolution, so publication's approval check (`loadHumanResolvedReviews`
  // feeds `approval`) has no approval to find: `publish_plan` cannot release the phases either.
  assert.equal(loadHumanResolvedReviews(f.id).some((r) => r.id === filed.id), false);
  assert.equal(f.registry.getReview(filed.id)?.selections, null);

  // Nothing automatic types into the session: the Foreman queue holds, and the stall rule that
  // would put it back in the inbox as Stuck does not fire.
  const task = { id: "task-holds", kind: "ship", status: "running", title: "Roll out a linter" } as unknown as Session["task"];
  const idle: Session = { ...session, task, instrumented: true, stateConfirmed: true, state: "idle", lastActivity: 0 };
  const now = 24 * HOUR;
  assert.equal(detectStall({ ...idle, snoozedPlanForms: 0 }, [], [], new Map(), now)?.kind, "unfinished-work", "the rule fires without the snooze");
  assert.equal(detectStall(idle, [], [], new Map(), now), null);
  const queue = { items: [{ id: "q1", status: "queued" }] } as unknown as Parameters<typeof decideQueueTick>[0]["queue"];
  assert.equal(decideQueueTick({
    session: { ...idle, hooksSeen: true }, bucket: reportBucket(idle), queue, intent: null,
    cfg: {} as Parameters<typeof decideQueueTick>[0]["cfg"], mayActLive: true, now,
  }).kind, "none");

  // A merge is the operator's own conclusion and still closes it.
  const [closed] = f.reviews.closeQuestionsForMerge(f.id);
  assert.equal(closed?.id, filed.id);
  assert.equal(closed?.status, "orphaned");
  assert.equal(closed?.closedReason, "merged");
  assert.equal(f.session().snoozedPlanForms, 0);
  assert.equal(f.registry.completionHeldByQuestion(f.session()), false, "and the hold goes with it");
});

test("re-filing a snoozed plan hands back the parked form with a receipt that says it is not approved", () => {
  const f = fixture("refile");
  const filed = f.file();
  f.reviews.snooze(filed.id, HOUR, { mode: "hold" });
  const twin = f.file();
  assert.equal(twin.id, filed.id, "the same parked form, not a second card");
  assert.equal(twin.status, "snoozed");

  for (const text of [filedReviewReceipt(twin), reviewToolResult(twin).text]) {
    const [lead] = text.split("\n\n");
    assert.match(lead!, /^Not approved: the operator chose "Remind me later" for this plan/);
    assert.match(lead!, /ask them again in (about )?1 hour/);
    assert.match(lead!, /a snooze is never approval/);
    assert.match(text, /This is still a gate\. Do only read-only preparation/);
    assert.match(text, /Make no edits, commits, pushes, task creation or other outward action/);
    assert.match(text, /Do not file this plan again and do not poll for it/);
    assert.match(text, /The answer arrives as a message in this conversation/);
    assert.doesNotMatch(text, /Continue your original task/);
  }
  assert.equal(reviewToolResult(twin).isError, false);
});

test("Answer now brings it back as a reminder, a second snooze applies its new delay, and the answer arrives as the filed form's message", () => {
  const f = fixture("return");
  const filed = f.file();
  f.reviews.snooze(filed.id, HOUR, { mode: "hold" }, 0);
  const back = f.reviews.wake(filed.id, 10 * 60_000)!;
  assert.equal(back.status, "pending");
  assert.equal(back.snooze?.remindedAt, 10 * 60_000);
  assert.equal(f.session().pendingReviews, 1, "amber and counted again");
  assert.equal(f.session().snoozedPlanForms, 0);
  assert.equal(canSnoozeReview(back), true, "it can be snoozed again");

  const again = f.reviews.snooze(filed.id, 4 * HOUR, { mode: "hold" }, HOUR)!;
  assert.equal(again.snooze?.at, HOUR);
  assert.equal(again.snooze?.until, 5 * HOUR);
  // The agent is told once, on the first snooze: a second one moves only the time.
  assert.deepEqual(f.turns().map((t) => t.id), [`review-continuation:snooze:${filed.id}`], "no second receipt");

  // Answered while snoozed, through the same continuation path as any filed form's answer.
  f.reviews.resolve(filed.id, "answer", "→ eslint\n→ Warn first", "human", [
    { decisionId: "linter", selected: ["eslint"], other: null },
    { decisionId: "rollout", selected: ["warn"], other: null },
  ]);
  const turn = f.turns().find((t) => t.id === `review-continuation:answer:${filed.id}`);
  assert.match(turn!.text, new RegExp(`answer to your filed plan ${filed.id}`));
  assert.match(turn!.text, /The gate is lifted for what was decided/);
});

test("dismissing a returned plan tells the agent nothing was approved", () => {
  const f = fixture("dismiss");
  const filed = f.file();
  f.reviews.snooze(filed.id, HOUR, { mode: "hold" });
  f.reviews.wake(filed.id);
  f.reviews.resolve(filed.id, "dismiss", null, "human");
  const turn = f.turns().find((t) => t.id === `review-continuation:answer:${filed.id}`);
  assert.match(turn!.text, /nothing was selected and nothing was approved/);
});

test("a snoozed plan survives a restart and comes back when due, still held until then", () => {
  const f = fixture("restart");
  const filed = f.file();
  const snoozedAt = Date.now() - 2 * HOUR;
  f.reviews.snooze(filed.id, HOUR, { mode: "hold" }, snoozedAt);
  const later = f.file("A plan due tomorrow");
  f.reviews.snooze(later.id, 24 * HOUR, { mode: "hold" });

  assert.equal(loadPendingReviews(f.id).find((r) => r.id === filed.id)?.status, "snoozed");
  // A restart: a fresh registry restores both parked forms, and the session's hold with them.
  const registry = new Registry();
  registry.registerSdkSession({ id: f.id, agent: "claude", name: "restart", cwd: "/repo/restart", agentSessionId: "thread:restart" });
  assert.equal(registry.getReview(filed.id)?.status, "snoozed");
  assert.equal(registry.getSession(f.id)?.snoozedPlanForms, 2);
  const reviews = new ReviewManager(registry);
  const stop = reviews.startSnoozeClock(24 * HOUR);
  try {
    const back = registry.getReview(filed.id);
    assert.equal(back?.status, "pending", "the overdue one is back at once");
    assert.ok(back!.snooze!.remindedAt! >= snoozedAt + HOUR);
    assert.equal(registry.getReview(later.id)?.status, "snoozed", "the other one waits for its time");
    assert.equal(registry.getSession(f.id)?.pendingReviews, 1);
    assert.equal(registry.getSession(f.id)?.snoozedPlanForms, 1);
  } finally {
    stop();
  }
});

test("a snoozed plan can still be revised: the revision withdraws it in the same step", () => {
  const f = fixture("revise");
  const filed = f.file();
  f.reviews.snooze(filed.id, HOUR, { mode: "hold" });
  const revised = f.reviews.create(f.id, "plan-decisions", "Linter rollout plan, revised", "# Revised", decisions, { waitMode: "message", revises: filed.id });
  assert.equal(revised.revision?.number, 2);
  assert.equal(loadReview(filed.id)?.status, "withdrawn", "withdrawn in the database, not merely gone");
  assert.equal(f.session().snoozedPlanForms, 0);
  assert.equal(f.session().pendingReviews, 1);
});

test("its agent can still take back a snoozed plan with withdraw_question", () => {
  const f = fixture("withdraw");
  const filed = f.file();
  f.reviews.snooze(filed.id, HOUR, { mode: "hold" });
  assert.deepEqual(f.turns().map((t) => t.id), [`review-continuation:snooze:${filed.id}`], "its receipt is queued");
  const withdrawn = f.reviews.withdrawQuestion(f.id, filed.id, "The scope changed.");
  assert.equal(withdrawn.status, "withdrawn");
  assert.equal(loadReview(filed.id)?.status, "withdrawn");
  assert.equal(f.session().snoozedPlanForms, 0);
  assert.equal(f.registry.completionHeldByQuestion(f.session()), false);
  // A withdrawal sends no answer, and cancels the receipt the agent had not been handed yet.
  assert.deepEqual(f.turns(), [], "no answer, and no stale receipt");
});
