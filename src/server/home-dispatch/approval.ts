import { INBOX_DIRECT_ANSWERS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { restoreRequestInputText } from "@shared/request-input.ts";
import { isGoalAmendmentReview } from "@shared/goal.ts";
import { isDaemonWorkflowCard } from "@shared/workflow-v2/cards.ts";
import { createHash } from "node:crypto";
import { managedPlanPreview, PLAN_APPROVAL_DECISION, PLAN_APPROVAL_OPTION } from "@shared/managed-plans.ts";
import type { HomeDispatchDecisionForm, HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import { isActiveTask } from "@shared/task-status.ts";
import type { PlanDecision, ReviewItem, Task } from "@shared/types.ts";
import { isStoredIntentCard, openDb } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import type { HomeDispatchDeps } from "./stub.ts";

// Owner: P4. What a pending review looks like to a home session (spec 7.7), and the revision hash
// every approval must name (7.8, 7.9). Pure reads: nothing here changes a review.

/** The pending request an inbox item carries (`HomeDispatchInboxItem["pending"]`). */
export type InboxPending = NonNullable<HomeDispatchInboxItem["pending"]>;

/** The id of the one decision a managed plan's final-bundle review asks; "Needs revision" is its other option. */
export const NEEDS_REVISION_OPTION = "revise";

interface ManagedPlanReviewRow {
  plan_id: string;
  revision: number;
  manifest_hash: string;
}

/** The managed plan a review is the final-bundle approval of, or null for every other review. */
export function managedPlanFor(reviewId: string): { planId: string; revision: number; manifestHash: string } | null {
  const row = openDb()
    .prepare(`SELECT plan_id, revision, manifest_hash FROM managed_plan_reviews WHERE review_id = ?`)
    .get(reviewId) as ManagedPlanReviewRow | undefined;
  return row ? { planId: row.plan_id, revision: row.revision, manifestHash: row.manifest_hash } : null;
}

/** A resident's proposed instruction changes can only be applied by the operator (the dashboard). */
function isInstructionProposal(reviewId: string): boolean {
  return Boolean(
    openDb()
      .prepare(`SELECT 1 FROM resident_instruction_proposals WHERE review_id = ? AND outcome IS NULL`)
      .get(reviewId),
  );
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** How a home session answers a review: which actions fit it, and what it is called in the inbox. */
export type ReviewShape =
  | { type: "question"; decision: PlanDecision | null }
  | { type: "plan"; planId: string; revision: number; manifestHash: string }
  | { type: "plan-review" }
  | { type: "diff" }
  | { type: "dashboard-only"; decisions: number };

/**
 * Sorts a review into the one shape the answers route and the inbox both read, so the two cannot
 * disagree about what a review accepts. A form that asks more than a home session can show, an
 * unmanaged plan-decisions form, a managed plan that asks more than its final bundle, a
 * resident's instruction proposal and a workflow authoring card are `dashboard-only` (`{n} decisions; answer this in the
 * dashboard`).
 */
export function reviewShapeOf(review: ReviewItem): ReviewShape {
  const decisions = restoreRequestInputText(
    review.kind,
    review.decisions ?? null,
    featureEnabled(INBOX_DIRECT_ANSWERS_FLAG_ID),
  ) ?? [];
  if (review.kind === "diff") return { type: "diff" };
  if (review.kind === "plan") return { type: "plan-review" };
  if (review.kind === "plan-decisions") {
    const managed = managedPlanFor(review.id);
    const onlyBundle = decisions.length === 1 && decisions[0]!.id === PLAN_APPROVAL_DECISION;
    return managed && onlyBundle
      ? { type: "plan", ...managed }
      : { type: "dashboard-only", decisions: decisions.length };
  }
  // An `input` review: a free-text question, or one with a single set of discrete options.
  // An intent card is answered with text in a box: the dashboard's, or `mctl`'s own path in `answers.ts`.
  // A V2 run's card and a workflow authoring card apply their answer only through the review resolver's hook, which
  // a home answer (`answers.ts`) does not run: the operator settles it in the dashboard.
  if (
    isGoalAmendmentReview(review) ||
    isInstructionProposal(review.id) ||
    isStoredIntentCard(review) ||
    isDaemonWorkflowCard(review)
  ) {
    return { type: "dashboard-only", decisions: Math.max(decisions.length, 1) };
  }
  // One decision, single or multiple choice, is a question. A multi-select one is answered with
  // `options` (`questionSettlement`), and its inbox item keeps `dashboardOnly` for an older mod.
  if (decisions.length > 1) {
    return { type: "dashboard-only", decisions: decisions.length };
  }
  return { type: "question", decision: decisions[0] ?? null };
}

/**
 * A form's text is shown whole in the pane, never cut, so one too long to draw is the dashboard's.
 * A retro's three memories with their evidence are a few thousand characters.
 */
export const DECISION_FORM_BODY_LIMIT = 60_000;

/**
 * The decisions form the pane can answer in place: an unmanaged `plan-decisions` review of two or
 * more decisions, every one single-choice, with a body short enough to show whole. A retro's memory
 * review is one. A single decision, a multi-select decision, a managed plan and anything a home
 * session cannot read stay the dashboard's. The hash names this version of what the person is
 * shown (title, body and decisions), so a form revised or edited since it was read is refused.
 */
export function decisionFormOf(review: ReviewItem): HomeDispatchDecisionForm | null {
  const decisions = restoreRequestInputText(
    review.kind,
    review.decisions ?? null,
    featureEnabled(INBOX_DIRECT_ANSWERS_FLAG_ID),
  ) ?? [];
  if (review.kind !== "plan-decisions" || decisions.length < 2) return null;
  if (decisions.some((d) => d.multiSelect || d.id === PLAN_APPROVAL_DECISION)) return null;
  // Two decisions with one id could not be told apart in an answer, so one reply would settle both.
  if (new Set(decisions.map((d) => d.id)).size !== decisions.length) return null;
  if (review.body.length > DECISION_FORM_BODY_LIMIT || managedPlanFor(review.id)) return null;
  return {
    revisionHash: sha256(["decisions", review.title, review.body, JSON.stringify(decisions)].join("\u0000")),
    body: review.body,
    decisions: decisions.map((d) => ({
      id: d.id,
      question: d.question,
      options: d.options.map((o) => ({ id: o.id, label: o.label, ...(o.detail ? { detail: o.detail } : {}) })),
      allowsText: d.allowOther === true,
    })),
  };
}

/**
 * The revision a review is approved at (7.8). A managed plan's is its manifest hash. A diff review's
 * and a plain plan review's are computed from exactly what the person is shown: the title and the
 * body, which for a diff is the diff itself with its head commit. Any change to either changes the
 * hash, so an approval always names what was on screen. Undefined for a question, which is never
 * approved.
 */
export function revisionHashFor(review: ReviewItem, shape: ReviewShape = reviewShapeOf(review)): string | undefined {
  switch (shape.type) {
    case "plan":
      return shape.manifestHash;
    case "diff":
    case "plan-review":
      return sha256([shape.type, review.title, review.body].join("\u0000"));
    default:
      return undefined;
  }
}

/** The first characters of a plan or diff, cut at a line end, for the pane's summary line. */
function summaryOf(body: string): string | undefined {
  const text = body.trim();
  if (!text) return undefined;
  if (text.length <= 280) return text;
  const cut = text.slice(0, 280);
  const lineEnd = cut.lastIndexOf("\n");
  return `${(lineEnd > 120 ? cut.slice(0, lineEnd) : cut).trimEnd()}...`;
}

/**
 * The `pending` block of an inbox item (7.7). `resident` marks a request raised by a resident run,
 * which is answered like a question but shown as its own kind. Worker text is passed through as
 * written; the mod renders it in person mode (7.18).
 */
export function pendingFor(review: ReviewItem, resident: boolean): InboxPending {
  const shape = reviewShapeOf(review);
  const base = { reviewId: review.id };
  switch (shape.type) {
    case "question": {
      const decision = shape.decision;
      const question = decision?.question ?? (review.body.trim() || review.title);
      const recommended = decision?.options.find((o) => o.recommended)?.label;
      const multiSelect = decision?.multiSelect === true;
      return {
        ...base,
        kind: resident ? "resident-request" : "question",
        question,
        ...(decision ? { options: decision.options.map((o) => o.label) } : {}),
        ...(recommended !== undefined ? { recommended } : {}),
        ...(multiSelect ? { multiSelect: true as const } : {}),
        // A question with options and no free-text field refuses text alone; one with no options is text.
        allowsText: decision ? decision.allowOther === true : true,
        // A mod that predates `multiSelect` would offer one pick of several, so it keeps the dashboard's link.
        dashboardOnly: multiSelect,
      };
    }
    case "plan":
      return {
        ...base,
        kind: "plan",
        allowsText: true,
        revisionHash: shape.manifestHash,
        ...(summaryOf(review.body) ? { summary: summaryOf(review.body) } : {}),
        link: managedPlanPreview(shape.planId, shape.revision),
        dashboardOnly: false,
      };
    case "plan-review":
    case "diff":
      return {
        ...base,
        kind: shape.type === "diff" ? "diff" : "plan-review",
        allowsText: true,
        revisionHash: revisionHashFor(review, shape),
        ...(summaryOf(review.body) ? { summary: summaryOf(review.body) } : {}),
        dashboardOnly: false,
      };
    case "dashboard-only": {
      const form = decisionFormOf(review);
      return {
        ...base,
        kind: review.kind === "plan-decisions" ? "plan-decisions" : resident ? "resident-request" : "question",
        question: review.title,
        allowsText: false,
        // Still true beside a form: a mod that predates `form` keeps showing the link.
        dashboardOnly: true,
        decisions: shape.decisions,
        ...(form ? { form } : {}),
      };
    }
  }
}

/**
 * The one task a session's review belongs to. A review names only its session, so the association
 * is the registry's own rule for a card (`taskForSession`): the session's active task, else its
 * newest bound one. A session with two ACTIVE tasks has no single owner for its question, so it is
 * reported as ambiguous instead of guessed, and nothing is answered or listed against either task.
 * Every reader of "which task is this review for" (the inbox, the answers route) calls this.
 */
export function taskOwningSession(
  deps: Pick<HomeDispatchDeps, "registry">,
  sessionId: string,
  /** When the review was created. A task that started after it cannot be the one that asked. */
  reviewCreatedAt?: number,
): { task: Task } | { ambiguous: true; tasks: Task[] } | { unestablished: true; task: Task } | undefined {
  const active = deps.registry.listTasks().filter((t) => t.sessionId === sessionId && isActiveTask(t.status));
  if (active.length > 1) return { ambiguous: true, tasks: active };
  // The registry's card rule skips a cancelled task, but a cancelled task can still hold a pending
  // question, so the newest task ever bound to the session is the last resort.
  const task = active[0]
    ?? deps.registry.taskForSession(sessionId, null)
    ?? deps.registry.listTasks()
      .filter((t) => t.sessionId === sessionId && t.status !== "backlog")
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (!task) return undefined;
  // A review records only its session, not its task. When another task took the session over after
  // the review was created, the review was asked by the task that held the session then, which is
  // no longer knowable, so it is refused rather than attributed to the new holder.
  if (reviewCreatedAt !== undefined && !reviewBelongsTo(task, reviewCreatedAt)) return { unestablished: true, task };
  return { task };
}

/** Whether a review created at `createdAt` could have been asked by `task`: it was running by then. */
export function reviewBelongsTo(task: Pick<Task, "dispatchedAt" | "createdAt">, createdAt: number): boolean {
  return createdAt >= (task.dispatchedAt ?? task.createdAt);
}

/** The text a refused action on a `dashboard-only` item carries (7.8). */
export const ANSWER_IN_DASHBOARD = "answer this in the dashboard";

/** The selection a managed plan's final-bundle review takes for "Approve final bundle". */
export const APPROVE_BUNDLE_SELECTION = {
  decisionId: PLAN_APPROVAL_DECISION,
  selected: [PLAN_APPROVAL_OPTION],
  other: null,
} as const;
