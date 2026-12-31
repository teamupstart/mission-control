import { randomUUID } from "node:crypto";
import { approvesFinalBundle, PLAN_APPROVAL_DECISION, PLAN_APPROVAL_OPTION, type PlanIdentity, type PlanPublicationReceipt, type PlanReadiness } from "@shared/managed-plans.ts";
import { isFiledGate } from "@shared/async-input.ts";
import type { PlanDecision, PlanDecisionAnswer, ReviewItem, Task } from "@shared/types.ts";
import { decisionLead, formatResponse, STANDING_APPROVAL_NOTE } from "@shared/review-item.ts";
import type { PlanPublicationContext } from "@shared/plan-publication.ts";
import { workflowReviewsOnly, type WorkflowBinding, type WorkflowSubmission, type WorkflowVersion } from "@shared/workflow.ts";
import { openDb, loadHumanResolvedReviews } from "../db.ts";
import { isApprovingActor } from "@shared/review-item.ts";
import type { Registry } from "../registry.ts";
import type { TaskManager } from "../tasks.ts";
import {
  localPlanStoreForConversation,
  localPlanStoreForWorkflow,
  workflowEngineOfId,
  type LocalPlanDefinitions,
  type LocalPlanReview,
  type LocalPlanStoreTarget,
  type LocalPlanValidationStore,
  type PinnedLocalPlans,
  type WorkflowEngineRouter,
} from "../workflow-engines/index.ts";
import { run } from "../util/exec.ts";

export type PlanPublicationWorkflows =
  | Pick<WorkflowEngineRouter, "planOwner" | "localPlanStore">
  | null
  | undefined;

function planOwnerOf(workflows: PlanPublicationWorkflows, target: { sessionId: string } | { taskId: string }): PlanPublicationContext {
  return workflows ? workflows.planOwner(target) : { owner: "skill" };
}

function planStoreOf(workflows: PlanPublicationWorkflows, target: LocalPlanStoreTarget): LocalPlanValidationStore | null {
  return workflows ? workflows.localPlanStore(target) : null;
}
import { localPlansOf, planRecord, planRevisionRecord, readPlanRevision, readPlanFile, PlanStoreError, type PlanAuthority } from "./store.ts";
import { publicationReceipt } from "./inputs.ts";
import { planAuthority, taskPlanAuthority } from "./authority.ts";

interface ApprovalRow {
  review_id: string; plan_id: string; revision: number; session_id: string; task_id: string | null;
  episode_id: string | null; manifest_hash: string; binding_id: string | null; workflow_version_id: string | null;
}

export const finalBundleDecision: PlanDecision = {
  id: PLAN_APPROVAL_DECISION,
  question: "Approve this complete, exact plan bundle for publication?",
  options: [{ id: PLAN_APPROVAL_OPTION, label: "Approve final bundle" }, { id: "revise", label: "Needs revision" }],
  multiSelect: false, allowOther: false,
};

/** The task a final-bundle review belongs to, or a refusal when it cannot carry a standing approval. */
function standingApprovalTask(reviewId: string): string {
  const row = openDb().prepare("SELECT task_id FROM managed_plan_reviews WHERE review_id = ?").get(reviewId) as { task_id: string | null } | undefined;
  if (!row) throw new PlanStoreError("Only a managed plan's final-bundle approval can approve future bundles", 400);
  if (!row.task_id) throw new PlanStoreError("This plan session has no task to remember future approvals for", 400);
  return row.task_id;
}

/** Refuses before the review is resolved, so a grant that cannot be kept leaves the question open. */
export function assertStandingApprovalGrantable(reviewId: string): void {
  standingApprovalTask(reviewId);
}

/** "Approve all future bundles for this task": recorded from the human answer that ticked it. */
export function grantStandingBundleApproval(reviewId: string): void {
  openDb().prepare("INSERT OR IGNORE INTO managed_plan_standing_approvals VALUES (?, ?, ?)").run(standingApprovalTask(reviewId), reviewId, Date.now());
}

export function hasStandingBundleApproval(taskId: string | null): boolean {
  return Boolean(taskId && openDb().prepare("SELECT 1 FROM managed_plan_standing_approvals WHERE task_id = ?").get(taskId));
}

/**
 * The auto-approval to reuse when the agent asks again for the same exact bundle - a client
 * timeout retries the identical request. Reused only while it is still the latest settled
 * answer for that bundle identity, so a later human decision is never papered over. A withdrawn
 * form is nobody's decision and is skipped: a revision that withdraws an earlier bound form in the
 * same step as its approval is recorded must still find that approval on a retry.
 */
export function reusableStandingApproval(authority: PlanAuthority, input: PlanIdentity, workflows: PlanPublicationWorkflows): string | null {
  const context = planOwnerOf(workflows, { sessionId: authority.sessionId });
  if (context.owner === "unavailable") return null;
  const latest = openDb().prepare(`SELECT r.id, r.resolved_by FROM managed_plan_reviews m JOIN reviews r ON r.id = m.review_id
    WHERE m.plan_id = ? AND m.revision = ? AND m.session_id = ? AND m.task_id IS ? AND m.episode_id IS ?
      AND m.binding_id IS ? AND m.workflow_version_id IS ? AND m.manifest_hash = ? AND r.status NOT IN ('pending', 'withdrawn')
    ORDER BY r.resolved_at DESC, r.created_at DESC LIMIT 1`)
    .get(input.planId, input.revision, authority.sessionId, authority.taskId, authority.episodeId,
      context.owner === "workflow" ? context.bindingId : null, context.owner === "workflow" ? context.workflowVersionId : null,
      planRevisionRecord(input.planId, input.revision).manifest_hash) as { id: string; resolved_by: string | null } | undefined;
  return latest?.resolved_by === "standing-approval" ? latest.id : null;
}

/** The answer a standing approval gives to the final-bundle question. */
export function standingBundleAnswer(): { decisions: PlanDecision[]; selections: PlanDecisionAnswer[]; response: string } {
  const decisions = [finalBundleDecision];
  const selections = [{ decisionId: PLAN_APPROVAL_DECISION, selected: [PLAN_APPROVAL_OPTION], other: null }];
  return { decisions, selections, response: `${STANDING_APPROVAL_NOTE}\n\n${formatResponse(decisions, selections, decisionLead("plan-decisions"))}` };
}

/**
 * The bundle was approved automatically, but the agent asked other questions beside it; those
 * go to the operator as their own review. Recorded so the agent's answer says the bundle is
 * already approved, since that review no longer carries the approval question.
 */
export const STANDING_FOLLOW_UP_NOTE = "The final bundle was approved automatically: the operator chose to approve all future plan bundles for this task. Answers to the remaining decisions follow.";

export function recordStandingFollowUp(reviewId: string, approvalReviewId: string): void {
  openDb().prepare("INSERT OR IGNORE INTO managed_plan_standing_follow_ups VALUES (?, ?)").run(reviewId, approvalReviewId);
}

export function isStandingFollowUp(reviewId: string): boolean {
  return Boolean(openDb().prepare("SELECT 1 FROM managed_plan_standing_follow_ups WHERE review_id = ?").get(reviewId));
}

/** A managed plan revision as a filed form's answer names it. */
export interface FiledPlanBinding { planId: string; revision: number; slug: string | null }

/**
 * Which managed plan a filed form concerns: the revision it is bound to itself, or, for the
 * follow-up beside a standing approval, the revision that approval covered. The database half of
 * `filedPlanIdentityNote`; `describeFiledPlanIdentity` turns its result into words.
 */
export function loadFiledPlanBinding(reviewId: string): { own: FiledPlanBinding } | { followUpOf: FiledPlanBinding } | null {
  const db = openDb();
  const bound = (id: string): FiledPlanBinding | undefined => {
    const row = db.prepare(`SELECT m.plan_id, m.revision, p.slug FROM managed_plan_reviews m
      LEFT JOIN managed_plans p ON p.id = m.plan_id WHERE m.review_id = ?`).get(id) as { plan_id: string; revision: number; slug: string | null } | undefined;
    return row ? { planId: row.plan_id, revision: row.revision, slug: row.slug } : undefined;
  };
  const own = bound(reviewId);
  if (own) return { own };
  const followUp = db.prepare("SELECT approval_review_id FROM managed_plan_standing_follow_ups WHERE review_id = ?").get(reviewId) as { approval_review_id: string } | undefined;
  const approved = followUp ? bound(followUp.approval_review_id) : undefined;
  return approved ? { followUpOf: approved } : null;
}

/**
 * The words of `filedPlanIdentityNote`, from a review and its loaded binding, with no I/O: which
 * exact plan and revision the answer approved, did not approve, or followed up on.
 */
export function describeFiledPlanIdentity(
  review: Pick<ReviewItem, "status" | "resolvedBy" | "selections">,
  binding: ReturnType<typeof loadFiledPlanBinding>,
): string | null {
  if (!binding) return null;
  const name = (plan: FiledPlanBinding) => `${plan.slug ?? "managed plan"} (plan ${plan.planId}, revision ${plan.revision})`;
  if ("followUpOf" in binding) {
    return `Managed plan: ${name(binding.followUpOf)}. Its final bundle was already approved by standing approval; this answer covers only the remaining decisions.`;
  }
  const approved = review.status === "answered" && isApprovingActor(review.resolvedBy) && approvesFinalBundle(review.selections);
  return approved
    ? `Managed plan: ${name(binding.own)}. This answer approved that exact final bundle.`
    : `Managed plan: ${name(binding.own)}. This answer did not approve that final bundle.`;
}

/**
 * The managed plan a filed plan form's answer concerns, for the message that delivers it
 *. The agent ended its turn on the form, so the answer says which exact
 * plan and revision it approved or did not, rather than leaving the agent to work it out from a
 * body that may have been cut. A form that is not filed, or not bound to a managed plan, adds
 * nothing: a call-mode form's tool result is unchanged.
 */
export function filedPlanIdentityNote(review: ReviewItem): string | null {
  if (!isFiledGate(review)) return null;
  return describeFiledPlanIdentity(review, loadFiledPlanBinding(review.id));
}

/** Both selection and pinned bindings require review-only completion. */
function localWorkflowCompatible(version: WorkflowVersion): boolean {
  return workflowReviewsOnly(version, workflowEngineOfId(version.workflowId) ?? "v1");
}

/** Selection stays explicit. A PR action or Inspector gate cannot be skipped in local mode. */
export function localWorkflowProblem(
  workflowId: string | null,
  store?: LocalPlanDefinitions | null,
): string | null {
  if (!workflowId) return null;
  const resolvedStore = store === undefined ? localPlanStoreForWorkflow(workflowId) : store;
  const workflow = resolvedStore?.getWorkflow(workflowId) ?? null;
  const version = workflow?.currentVersionId ? resolvedStore?.getWorkflowVersionById(workflow.currentVersionId) ?? null : null;
  return !version ? "The selected local plan workflow is unavailable. Select Local Plan Validation, a review-only workflow, or None."
    : !localWorkflowCompatible(version)
      ? "Local plan-only publication requires a review-only workflow without session actions or a PR/Inspector gate. Select Local Plan Validation or use a ship task for code and plans."
      : null;
}

export function localPlanAuthorityContext(workflows: PlanPublicationWorkflows, sessionId: string) {
  return compatibleContext(planStoreOf(workflows, { sessionId }), planOwnerOf(workflows, { sessionId }));
}

function compatibleContext(store: Pick<LocalPlanDefinitions, "getWorkflowVersionById"> | null, context: PlanPublicationContext) {
  if (context.owner === "unavailable") throw new PlanStoreError(context.reason);
  if (context.owner === "workflow") {
    const version = store?.getWorkflowVersionById(context.workflowVersionId) ?? null;
    if (!version || !localWorkflowCompatible(version)) throw new PlanStoreError("The bound workflow requires publication actions incompatible with a local-only plan. Bind Local Plan Validation or another review-only workflow explicitly.");
  }
  return context;
}

function exactWriter(authority: PlanAuthority, input: PlanIdentity): void {
  authority.assertCurrent?.();
  const plan = planRecord(input.planId);
  const saved = planRevisionRecord(input.planId, input.revision);
  readPlanRevision(input.planId, input.revision);
  if (plan.repo_key !== input.repoKey || plan.current_revision !== input.revision) throw new PlanStoreError("The reviewed plan revision is stale; save and approve the current final bundle");
  if (openDb().prepare("SELECT 1 FROM managed_plan_revisions WHERE plan_id = ? AND status != 'ready'").get(input.planId)) throw new PlanStoreError("A newer plan save is incomplete");
  if (saved.session_id !== authority.sessionId || saved.task_id !== authority.taskId || saved.episode_id !== authority.episodeId) throw new PlanStoreError("Plan revision belongs to a different work episode");
  if (plan.repo_root !== authority.repoRoot || saved.repo_slot !== authority.repoSlot || saved.checkout_root !== authority.checkout) throw new PlanStoreError("Plan revision belongs to a different repository scope");
}

export function validatePlanReview(authority: PlanAuthority, input: PlanIdentity, workflows: PlanPublicationWorkflows): void {
  exactWriter(authority, input);
  if (readPlanRevision(input.planId, input.revision).manifest.policy.storage === "local") localPlanAuthorityContext(workflows, authority.sessionId);
}

export function bindPlanReview(authority: PlanAuthority, input: PlanIdentity, reviewId: string, workflows: PlanPublicationWorkflows): void {
  validatePlanReview(authority, input, workflows);
  const context = planOwnerOf(workflows, { sessionId: authority.sessionId });
  if (context.owner === "unavailable") throw new PlanStoreError(context.reason);
  const saved = planRevisionRecord(input.planId, input.revision);
  openDb().prepare("INSERT OR IGNORE INTO managed_plan_reviews VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(reviewId, input.planId, input.revision, authority.sessionId, authority.taskId, authority.episodeId, saved.manifest_hash,
      context.owner === "workflow" ? context.bindingId : null, context.owner === "workflow" ? context.workflowVersionId : null);
}

/**
 * Undo `bindPlanReview` for a review that was never written: the route binds the id before the
 * review itself is recorded, and the two cannot share a transaction, so a failed record must not
 * leave a binding that names no review.
 */
export function unbindPlanReview(reviewId: string): void {
  openDb().prepare("DELETE FROM managed_plan_reviews WHERE review_id = ?").run(reviewId);
}

function approval(authority: PlanAuthority, input: PlanIdentity, context: ReturnType<typeof compatibleContext>): ApprovalRow {
  exactWriter(authority, input);
  const candidates = openDb().prepare(`SELECT * FROM managed_plan_reviews WHERE plan_id = ? AND revision = ?
    AND session_id = ? AND task_id IS ? AND episode_id IS ? AND binding_id IS ? AND workflow_version_id IS ?`)
    .all(input.planId, input.revision, authority.sessionId, authority.taskId, authority.episodeId,
      context.owner === "workflow" ? context.bindingId : null, context.owner === "workflow" ? context.workflowVersionId : null) as unknown as ApprovalRow[];
  // Human resolutions are ordered oldest first. Answers given from a home session or `mctl` are in
  // the list too, but only a `home-approval:` one can approve (`isApprovingActor`): a later plain
  // `home:` or `mctl` answer, or a request for changes, therefore beats an earlier approval (7.9).
  // Choose the latest matching resolution
  // before checking its answer, so an earlier approval cannot survive a later refusal.
  const reviews = loadHumanResolvedReviews(authority.sessionId).filter((review) => candidates.some((candidate) => candidate.review_id === review.id));
  const latest = reviews.at(-1);
  // Millisecond timestamps cannot order simultaneous conflicting answers. Fail closed.
  if (!latest || !reviews.filter((review) => review.resolvedAt === latest.resolvedAt).every((review) =>
    review.status === "answered" && isApprovingActor(review.resolvedBy) && review.selections?.some((answer) => answer.decisionId === PLAN_APPROVAL_DECISION && answer.selected.length === 1 && answer.selected[0] === PLAN_APPROVAL_OPTION && !answer.other))) {
    throw new PlanStoreError("Waiting for explicit human approval of this complete final bundle and current workflow binding; dismissal or ordinary decisions are not approval");
  }
  const approved = candidates.find((candidate) => candidate.review_id === latest.id)!;
  if (approved.manifest_hash !== planRevisionRecord(input.planId, input.revision).manifest_hash) throw new PlanStoreError("Approved plan manifest changed");
  return approved;
}

function matchingValidation(input: PlanIdentity, approved: ApprovalRow, submissionId: string): boolean {
  return Boolean(openDb().prepare(`SELECT 1 FROM managed_plan_validations WHERE submission_id = ? AND plan_id = ?
    AND revision = ? AND review_id = ? AND binding_id IS ? AND workflow_version_id IS ? AND manifest_hash = ?`)
    .get(submissionId, input.planId, input.revision, approved.review_id, approved.binding_id, approved.workflow_version_id, approved.manifest_hash));
}

function episodeReceipt(authority: PlanAuthority, input: PlanIdentity): PlanPublicationReceipt | null {
  const receipt = publicationReceipt(input);
  if (receipt && (receipt.taskId !== authority.taskId || receipt.sessionId !== authority.sessionId || receipt.episodeId !== authority.episodeId)) throw new PlanStoreError("Publication receipt belongs to a different work episode");
  return receipt;
}

/** Freezes plan/approval identity before capture. A repair gets a new submission, never a new meaning for an old one. */
export function freezeLocalPlanSubmission(registry: Registry, workflows: PlanPublicationWorkflows, binding: WorkflowBinding, submission: WorkflowSubmission): void {
  if (!binding.sessionId) return;
  const session = registry.getSession(binding.sessionId);
  const task = registry.taskForSession(binding.sessionId, session?.cwd ?? null);
  if (!session || task?.kind !== "plan" || task.planPolicy?.storage !== "local") return;
  const plans = localPlansOf(planAuthority(registry, session, "repo-01"));
  if (!plans.length) throw new PlanStoreError("Save and approve the complete local plan before submitting validation");
  for (const { repoSlot, ...input } of plans) {
    const authority = planAuthority(registry, session, repoSlot);
    const approved = approval(authority, input, localPlanAuthorityContext(workflows, authority.sessionId));
    if (approved.binding_id !== binding.id || approved.workflow_version_id !== binding.workflowVersionId) throw new PlanStoreError("Plan approval does not match this exact workflow binding/version");
    const existing = openDb().prepare("SELECT revision, review_id, manifest_hash FROM managed_plan_validations WHERE submission_id = ? AND plan_id = ?").get(submission.id, input.planId) as { revision: number; review_id: string; manifest_hash: string } | undefined;
    if (existing && (existing.revision !== input.revision || existing.review_id !== approved.review_id || existing.manifest_hash !== approved.manifest_hash)) throw new PlanStoreError("This workflow submission pins an older plan revision; submit the newly approved bundle as a new round");
    openDb().prepare("INSERT OR IGNORE INTO managed_plan_validations VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(submission.id, input.planId, input.revision, approved.review_id, binding.id, binding.workflowVersionId, approved.manifest_hash);
  }
}

/** Tool-less reviewers must receive the exact Markdown they are validating, not just paths. */
export function verifyLocalPlanEvidence(store: Pick<PinnedLocalPlans, "listSubmissionTextArtifacts">, submissionId: string): void {
  const plans = openDb().prepare("SELECT plan_id, revision FROM managed_plan_validations WHERE submission_id = ?").all(submissionId) as unknown as { plan_id: string; revision: number }[];
  if (!plans.length) return;
  const artifacts = store.listSubmissionTextArtifacts(submissionId).filter((item) => item.availability === "retained");
  for (const plan of plans) {
    const { manifest } = readPlanRevision(plan.plan_id, plan.revision);
    for (const file of manifest.files.filter((f) => f.name.endsWith(".md"))) {
      const text = readPlanFile(plan.plan_id, plan.revision, file.name).toString("utf8");
      if (!artifacts.some((artifact) => artifact.content.includes(file.name) && artifact.content.includes(text))) throw new PlanStoreError(`Workflow evidence is missing the exact complete Markdown for ${manifest.slug} revision ${plan.revision}: ${file.name}. Register the final bundle text with submit_workflow_evidence; the workflow owns the next submission.`);
    }
  }
}

/** The completed submission that pinned this approval and carries the exact Markdown. */
function pinnedSubmission(store: PinnedLocalPlans | null, bindingId: string, input: PlanIdentity, approved: ApprovalRow): string {
  const run = store ? store.latestRunForBinding(bindingId) : null;
  const submission = run && store ? store.latestSubmission(run.id) : null;
  if (!store || !run || run.status !== "completed" || !submission || submission.status !== "completed" || !submission.evidenceFingerprint || !matchingValidation(input, approved, submission.id)) throw new PlanStoreError("Waiting for successful validation of this exact approved revision, binding and submission");
  verifyLocalPlanEvidence(store, submission.id);
  return submission.id;
}

function reviewedRound(review: LocalPlanReview): string {
  if ("waiting" in review) throw new PlanStoreError(review.waiting);
  if (!review.passed) throw new PlanStoreError("This revision is still being reviewed. It is published when its run finishes.");
  return review.submissionId;
}

async function assertPlanOnly(task: Task): Promise<void> {
  if (task.kind !== "plan" || task.planPolicy?.storage !== "local") throw new PlanStoreError("A mixed code-and-plan or repository-policy task retains its ordinary merge prerequisite; local publication requires a task created for local plans");
  for (const repo of [{ checkout: task.worktreePath, base: task.baseSha }, ...task.extraRepos.map((r) => ({ checkout: r.worktreePath, base: r.baseSha }))]) {
    if (!repo.checkout || !repo.base) throw new PlanStoreError("Cannot verify the local plan-only task's checkout and base commit");
    const status = await run("git", ["-C", repo.checkout, "status", "--porcelain"]);
    const diff = await run("git", ["-C", repo.checkout, "diff", "--name-only", repo.base, "HEAD"]);
    if (status.code !== 0 || diff.code !== 0 || status.outcomeUnknown || diff.outcomeUnknown || status.overflowed || diff.overflowed || status.stdout.trim() || diff.stdout.trim()) throw new PlanStoreError("Local plan-only publication found repository changes or could not verify them. Ship code through its normal PR and merge workflow.");
  }
}

/** A recorded outcome or frozen review, not session liveness, owns this task's remaining work. */
export function localPlanRecoveryPending(
  registry: Registry,
  task: Task,
  store?: LocalPlanValidationStore | null,
  bindingId?: string,
): boolean {
  if (task.kind !== "plan" || task.planPolicy?.storage !== "local" || task.status !== "running") return false;
  try {
    const authority = taskPlanAuthority(registry, task.id, "repo-01");
    const episode = registry.workEpisodeForTask(task.id)!;
    const noteKey = episode.agentSessionId || episode.sessionId;
    const resolvedStore = store === undefined ? localPlanStoreForConversation(noteKey) : store;
    const binding = resolvedStore ? resolvedStore.activeBindingForNote(noteKey) : null;
    if (bindingId && binding?.id !== bindingId) return false;
    return localPlansOf(authority).some(({ repoSlot, ...input }) => {
      const scoped = taskPlanAuthority(registry, task.id, repoSlot);
      exactWriter(scoped, input);
      if (episodeReceipt(scoped, input)) return true;
      if (!binding || !resolvedStore) return false;
      const context = compatibleContext(resolvedStore, { owner: "workflow", bindingId: binding.id, workflowVersionId: binding.workflowVersionId, triggerMode: binding.triggerMode });
      const approved = approval(scoped, input, context);
      if (resolvedStore.review) return !("waiting" in resolvedStore.review(binding.id, input));
      const run = resolvedStore.latestRunForBinding(binding.id);
      const submission = run ? resolvedStore.latestSubmission(run.id) : null;
      if (!run || !["running", "completed"].includes(run.status) || !submission
        || !["running", "completed"].includes(submission.status) || !submission.evidenceFingerprint) return false;
      return matchingValidation(input, approved, submission.id);
    });
  } catch { return false; }
}

/** Existing Workflow notifications and startup observation drive recovery. No polling owner. */
export class LocalPlanPublication {
  private readonly router: PlanPublicationWorkflows;
  private inFlight = new Map<string, Promise<void>>();
  private unsubscribe: () => void;
  private unobserve: () => void;
  private stopped = false;
  constructor(private registry: Registry, workflows: PlanPublicationWorkflows, private tasks: TaskManager) {
    this.router = workflows;
    this.unsubscribe = registry.subscribe((event) => {
      if (event.type === "workflow_run_upsert" || event.type === "workflow_binding_upsert") this.reconcile();
      // Where reviews don't pin an approval, the final bundle can be approved after its review has passed.
      if (event.type === "review_upsert" && event.review.status === "answered" && approvesFinalBundle(event.review.selections)
        && this.router?.localPlanStore({ sessionId: event.review.sessionId })?.review) this.reconcile();
    });
    this.unobserve = registry.onSessionsObserved(() => this.reconcile());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe();
    this.unobserve();
    await Promise.allSettled(this.inFlight.values());
  }

  readiness(input: PlanIdentity): PlanReadiness {
    try {
      const receipt = publicationReceipt(input);
      readPlanRevision(input.planId, input.revision);
      if (receipt) return { version: 2, state: "published", reason: "Published locally; exact artifact prerequisites are released. Code merge prerequisites are unchanged.", receipt };
      const saved = planRevisionRecord(input.planId, input.revision);
      const session = this.registry.getSession(saved.session_id);
      if (!session) return { version: 2, state: "saved", reason: "Saved locally. Publication needs the originating work episode, final approval and applicable validation.", receipt: null };
      const approved = approval(planAuthority(this.registry, session, saved.repo_slot), input, localPlanAuthorityContext(this.router, session.id));
      const store = this.router?.localPlanStore({ sessionId: session.id }) ?? null;
      if (approved.binding_id && store?.review) {
        const review = store.review(approved.binding_id, input);
        return { version: 2, state: "waiting-workflow", receipt: null, reason: `Final bundle approved. ${"waiting" in review ? review.waiting
          : review.passed ? "This revision has passed its review and is about to be published." : "This revision is being reviewed. It is published when its run finishes."}` };
      }
      const run = approved.binding_id && store && !store.review ? store.latestRunForBinding(approved.binding_id) : null;
      return { version: 2, state: approved.binding_id ? "waiting-workflow" : "approved", reason: approved.binding_id
        ? `Final bundle approved; waiting for the exact workflow submission to pass${run ? ` (current run: ${run.status})` : ""}.`
        : "Final bundle approved; ready for publish_plan.", receipt: null };
    } catch (error) { return { version: 2, state: "blocked", reason: error instanceof Error ? error.message : String(error), receipt: null }; }
  }

  async publish(authority: PlanAuthority, input: PlanIdentity): Promise<PlanPublicationReceipt> {
    return this.publishRevision(authority, input, () => localPlanAuthorityContext(this.router, authority.sessionId), { sessionId: authority.sessionId });
  }

  private async publishRevision(
    authority: PlanAuthority,
    input: PlanIdentity,
    resolveContext: () => ReturnType<typeof compatibleContext>,
    storeTarget: LocalPlanStoreTarget,
  ): Promise<PlanPublicationReceipt> {
    const task = authority.taskId ? this.registry.getTask(authority.taskId) : null;
    if (!task) throw new PlanStoreError("Local-only publication requires a managed plan task; mixed or taskless work keeps its merge publication boundary");
    await assertPlanOnly(task);
    const context = resolveContext();
    const approved = approval(authority, input, context);
    if (readPlanRevision(input.planId, input.revision).manifest.policy.storage !== "local") throw new PlanStoreError("Repository plans publish through their normal merge boundary");
    let submissionId: string | null = null;
    if (context.owner === "workflow") {
      const store = this.router?.localPlanStore(storeTarget) ?? null;
      if (store?.review) submissionId = reviewedRound(store.review(context.bindingId, input));
      else submissionId = pinnedSubmission(store, context.bindingId, input, approved);
    }
    authority.assertCurrent?.();
    const existing = episodeReceipt(authority, input);
    if (existing) return existing;
    const receipt: PlanPublicationReceipt = { ...input, version: 2, storage: "local", id: randomUUID(), reviewId: approved.review_id,
      sessionId: authority.sessionId, taskId: task.id, episodeId: authority.episodeId,
      bindingId: approved.binding_id, workflowVersionId: approved.workflow_version_id, submissionId,
      manifestHash: approved.manifest_hash, publishedAt: Date.now() };
    openDb().prepare("INSERT INTO managed_plan_publications VALUES (?, ?, ?) ON CONFLICT(plan_id, revision) DO NOTHING")
      .run(input.planId, input.revision, JSON.stringify(receipt));
    // The durable winner owns both the response and edge timestamp, including a contended insert.
    const published = episodeReceipt(authority, input);
    if (!published) throw new PlanStoreError("Publication receipt was not retained");
    this.release(published);
    return published;
  }

  private release(receipt: PlanPublicationReceipt): void {
    for (const task of this.registry.listTasks()) {
      let changed = false;
      const dependencies = task.dependencies.map((edge) => {
        if (edge.type !== "plan" || edge.planId !== receipt.planId || edge.revision !== receipt.revision || edge.repoKey !== receipt.repoKey || edge.satisfiedAt !== null) return edge;
        changed = true;
        return { ...edge, satisfiedAt: receipt.publishedAt };
      });
      if (changed) this.registry.upsertTask({ ...task, dependencies, updatedAt: Date.now() });
    }
  }

  reconcile(): void {
    if (this.stopped) return;
    const waiting = new Map<string, PlanIdentity>();
    for (const task of this.registry.listTasks()) {
      for (const edge of task.dependencies) {
        if (edge.type === "plan" && edge.satisfiedAt === null) waiting.set(`${edge.planId}:${edge.revision}`, edge);
      }
    }
    for (const input of waiting.values()) {
      try {
        const receipt = publicationReceipt(input);
        if (receipt) this.release(receipt);
      } catch { /* Corrupt receipts remain blocked at dispatch and in the reader. */ }
    }
    for (const task of this.registry.listTasks()) {
      if (task.kind !== "plan" || task.planPolicy?.storage !== "local" || task.status !== "running" || this.inFlight.has(task.id)) continue;
      const pending = (async () => {
        const authority = taskPlanAuthority(this.registry, task.id, "repo-01");
        const plans = localPlansOf(authority);
        if (!plans.length) return;
        const resolveContext = () => compatibleContext(
          this.router?.localPlanStore({ taskId: task.id }) ?? null,
          this.router ? this.router.planOwner({ taskId: task.id }) : { owner: "skill" },
        );
        // Decide before any I/O: an unbound draft has no automatic publication obligation.
        if (plans.some((input) => !publicationReceipt(input)) && resolveContext().owner !== "workflow") return;
        await assertPlanOnly(task);
        for (const { repoSlot, ...input } of plans) {
          const scoped = taskPlanAuthority(this.registry, task.id, repoSlot);
          exactWriter(scoped, input);
          const receipt = episodeReceipt(scoped, input);
          if (receipt) {
            this.release(receipt);
            continue;
          }
          // Unbound plans still require explicit publication; approval alone never completes one.
          if (resolveContext().owner !== "workflow") return;
          await this.publishRevision(scoped, input, resolveContext, { taskId: task.id });
        }
        authority.assertCurrent?.();
        await this.tasks.complete(task.id, "Published approved local plan bundle", undefined, false);
      })().catch(() => { /* Readiness exposes the exact refusal; retry on the next owner notification. */ }).finally(() => this.inFlight.delete(task.id));
      this.inFlight.set(task.id, pending);
    }
  }
}
