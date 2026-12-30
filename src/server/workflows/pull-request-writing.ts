import type { z } from "zod";
import {
  PullRequestReviewBaseSchema, unreviewedPushNote, type OpeningChanges,
  type PullRequestPublicationScope, type PullRequestReviewBase, type PullRequestWritingReadSchema,
  type PullRequestWritingReadResultSchema,
} from "@shared/pull-request-writing.ts";
import type { PrState, Session } from "@shared/types.ts";
import type { PullRequestEditTarget } from "@shared/pr-command.mjs";
import { OpeningChangesSchema, SessionActionCompletedOutputSchema, WorkflowContextSnapshotSchema } from "@shared/protocol.ts";
import {
  workflowInspectorGate,
} from "@shared/workflow-lifecycle.ts";
import { workflowHasUnpublishedChanges, workflowPublicationTree } from "@shared/workflow-publication.ts";
import { sessionActionContinuationReachesOnlyEnd, workflowHasPendingPullRequestAction } from "@shared/workflow.ts";
import { PULL_REQUEST_SKILL } from "@shared/skills.ts";
import { planAuthority } from "../plans/authority.ts";
import { PlanStoreError } from "../plans/store.ts";
import type { Registry } from "../registry.ts";
import { noteKeyFor } from "../registry.ts";
import {
  pullRequestRefreshProblem, resolvePullRequestWriting,
} from "../skills/pull-request-policy.ts";
import { checkoutGitHubOrigin } from "../github/repository.ts";
import { queryUniqueOpenPrUrl } from "../pr.ts";
import { getInspectorPrForTarget } from "../db.ts";
import { fetchPr, parsePrUrl } from "../inspector/github.ts";
import { adoptVerifiedPr, publicationObservationConflict } from "../inspector/worker.ts";
import { renderTaskPublicationInstruction, taskPublicationTarget, type PullRequestPublicationBase } from "../stacking/lineage.ts";
import { scoutRepoSlots } from "../scouts/repos.ts";
import { relative, sep } from "node:path";
import { canonicalWorktreePath } from "../worktrees/path.ts";
import { readWorkflowRepositoryHead, workflowCheckoutPath, type WorkflowRepositoryHead } from "./context.ts";
import { readUnchangedRepository, unchangedRepositoryMatchesEvidence, type UnchangedRepositoryProof } from "./unchanged-repository.ts";
import { capturedHead, FULL_SHA, resolveCapturedCommit, resolveCommitTree } from "./commit-id.ts";
import { proveReviewedCommit } from "./opening-changes.ts";
import {
  publicationBaseMatches, publicationRepositoryMatches, publicationTreeMatches,
  readPullRequestPublication, type PullRequestReadbackResult,
} from "./pull-request-readback.ts";
import { readPostReviewRepairEvidence, verifyInitialPublication } from "./post-review-repair.ts";
import { isDeepStrictEqual } from "node:util";
import { REVIEW_REQUIRED } from "./recovery.ts";
import type { WorkflowStore } from "./store.ts";
import type { InspectorFindingsPolicy, SessionActionSnapshot, WorkflowBinding, WorkflowContextSnapshot, WorkflowDelivery, WorkflowRun, WorkflowSubmission, WorkflowVersion } from "@shared/workflow.ts";

export class PullRequestPublicationError extends Error {}

export class ReviewedPullRequestBaseChanged extends PullRequestPublicationError {
  constructor() {
    super(REVIEW_REQUIRED.baseChanged);
  }
}


export type ReviewedPullRequest =
  | { kind: "legacy" }
  | { kind: "unchanged" }
  | { kind: "reviewed"; scope: PullRequestPublicationScope };

type PublicationContinuation = Pick<WorkflowSubmission, "id" | "runId" | "parentSubmissionId" | "continuationNodeAttemptId">;

interface PublicationHandoff {
  scope: PullRequestPublicationScope;
  run: WorkflowRun;
  binding: WorkflowBinding;
  submission: WorkflowSubmission;
  deliveryId: string;
  finalPublication: boolean;
  inspector: InspectorFindingsPolicy | null;
  deliveredAt: number;
  completedOpening?: { headSha: string; openingChanges?: OpeningChanges };
}

type KnownPublicationTarget =
  | { kind: "gate"; key: string }
  | { kind: "poll"; key: string | null; repository: string | null; state: PrState; headSha: string | null; observedAt: number };
type PublicationAdoptionPolicy =
  | { kind: "session_request"; url: string }
  | { kind: "branch_lookup"; stillWaiting: () => boolean };

function matchesOpenTarget(known: KnownPublicationTarget, targetKey: string): boolean {
  return known.key === targetKey && (known.kind === "gate" || known.state === "open");
}

function permitsAdoption(
  known: KnownPublicationTarget | null, targetKey: string, policy: PublicationAdoptionPolicy,
  initial: KnownPublicationTarget | null,
): boolean {
  if (!known || matchesOpenTarget(known, targetKey)) return true;
  // A fresh branch lookup can supersede a hint for a different PR or a cached
  // closure of this candidate. A new closure of the candidate takes precedence.
  return policy.kind === "branch_lookup" && known.kind === "poll"
    && initial?.kind === "poll" && initial.key === known.key && initial.state === known.state
    && (known.key !== targetKey || (known.state === "closed" && initial.observedAt === known.observedAt));
}



interface PublicationCheckout {
  scope: PullRequestPublicationScope;
  target: ReturnType<typeof taskPublicationTarget>;
  selection: PullRequestReviewBase;
}

interface PublicationProof {
  publication: PublicationCheckout | null;
  proof: UnchangedRepositoryProof | null;
  problem: string | null;
}

function snapshotBase(submission: WorkflowSubmission): PullRequestReviewBase | undefined {
  const context = submission.context;
  if (!context || typeof context !== "object" || Array.isArray(context) || !Object.hasOwn(context, "pullRequestBase")) return undefined;
  const base = PullRequestReviewBaseSchema.safeParse(context.pullRequestBase);
  if (!base.success) throw new PullRequestPublicationError(REVIEW_REQUIRED.missingBase);
  return base.data;
}

/** Inspector runs after End. Only a downstream graph node needs a new workflow snapshot. */
export function publicationEndsWorkflow(version: WorkflowVersion, nodeId: string): boolean {
  return sessionActionContinuationReachesOnlyEnd(version.graph, nodeId);
}

export function workflowPreparesPullRequest(version: WorkflowVersion): boolean {
  return workflowHasPendingPullRequestAction(version.graph)
    || (version.completionPolicy.kind === "inspector" && version.completionPolicy.missingPrAction !== "wait");
}

export function usesPullRequestPolicy(action: SessionActionSnapshot | null | undefined): boolean {
  return !!action && (action.completion.kind === "pull_request" || action.requiredSkillId === PULL_REQUEST_SKILL);
}

function containsCheckout(checkout: string, path: string): boolean {
  const subpath = relative(canonicalWorktreePath(checkout), canonicalWorktreePath(path));
  return subpath !== ".." && !subpath.startsWith(".." + sep);
}

export type PostReviewRepairAdoptionVerifier = (input: {
  run: WorkflowRun;
  binding: WorkflowBinding;
  submission: WorkflowSubmission;
  deliveryId: string;
  prUrl: string;
  prKey: string;
  headSha: string;
  repository: string;
  base: PullRequestPublicationBase;
  baseRefName: string;
  baseSha: string | null;
  reviewedTreeOid: string;
}) => Promise<{ baseSha: string | null } | null>;

/** One conversation can own several sibling runs, each with its own repository pin. */
export class WorkflowPullRequestWriting {
  constructor(private readonly store: WorkflowStore, private readonly registry: Registry,
    private readonly readRepositoryHead = readWorkflowRepositoryHead,
    private readonly readUnchanged = readUnchangedRepository,
    private readonly verifyPostReviewRepair?: PostReviewRepairAdoptionVerifier,
    private readonly readPublicationEvidence = readPostReviewRepairEvidence) {}

  /** Receipts in publication order for this delivery. Older receipts only pinned the base. */
  *verifiedAdoptions(runId: string, deliveryId: string, requireHead = false) {
    for (const event of this.store.runEventsOfKind(runId, "pull_request_adoption_verified")) {
      const data = event.payload;
      if (!data || typeof data !== "object" || Array.isArray(data) || data.deliveryId !== deliveryId
        || typeof data.prKey !== "string") continue;
      const baseSha = typeof data.baseSha === "string" && FULL_SHA.test(data.baseSha) ? data.baseSha : null;
      const headSha = typeof data.headSha === "string" && FULL_SHA.test(data.headSha) ? data.headSha : null;
      const changes = data.openingChanges === undefined ? undefined : OpeningChangesSchema.parse(data.openingChanges);
      if (headSha || (!requireHead && baseSha)) yield { prKey: data.prKey, headSha, baseSha, observedAt: event.timestamp,
        ...(changes && { openingChanges: changes }) };
    }
  }

  verifiedAdoption(runId: string, deliveryId: string, prKey: string, requireHead = false) {
    for (const receipt of this.verifiedAdoptions(runId, deliveryId, requireHead)) {
      if (receipt.prKey.toLowerCase() === prKey.toLowerCase()) return receipt;
    }
    return null;
  }

  completedPullRequestAction(submission: PublicationContinuation) {
    const action = submission.continuationNodeAttemptId
      ? this.store.getAttempt(submission.continuationNodeAttemptId) : null;
    if (action?.state !== "completed" || action.sessionAction?.completion.kind !== "pull_request"
      || action.submissionId !== submission.parentSubmissionId) return null;
    const completed = SessionActionCompletedOutputSchema.safeParse(action.output);
    return completed.success && completed.data.continuationSubmissionId === submission.id
      ? completed.data.expectation : null;
  }

  /** Only a receipt for this delivery and PR proves a final action's original tree.
   * Old gated receipts recorded a base alone, sometimes after an attributed repair. */
  verifiedPublication(submission: PublicationContinuation, prKey: string) {
    const publication = this.completedPullRequestAction(submission);
    if (publication?.kind !== "pull_request" || publication.pullRequestKey !== prKey
      || !publication.expectedHeadOid || !publication.acceptedContentTreeOid
      || !submission.continuationNodeAttemptId) return null;
    const delivery = this.store.listDeliveriesForAttempt(submission.continuationNodeAttemptId)
      .find(item => item.state === "delivered" && item.deliveredAt !== null);
    if (!delivery || delivery.deliveredAt === null) return null;
    const receipt = this.verifiedAdoption(submission.runId, delivery.id, prKey, true);
    if (receipt?.headSha !== publication.expectedHeadOid) return null;
    return { publication, delivery, deliveredAt: delivery.deliveredAt,
      opening: { headSha: receipt.headSha, openingChanges: receipt.openingChanges } };
  }

  recordAdoption(runId: string, deliveryId: string, prKey: string, baseSha: string | null, headSha?: string, changes?: OpeningChanges) {
    this.store.appendEvent(runId, "pull_request_adoption_verified", {
      deliveryId, prKey, baseSha, ...(headSha ? { headSha } : {}), ...(changes && { openingChanges: changes }),
    });
  }

  /** Discovery may lag PR creation. Recover only the publication the workflow was responsible for. */
  private async verifyOpening(input: {
    checkout: string; prUrl: string; prKey: string; repository: string; headSha: string;
    base: PullRequestPublicationBase; baseRefName: string | null; reviewedTreeOid: string; deliveredAt: number;
    reviewedHead: string | null | undefined;
  }) {
    const evidence = await this.readPublicationEvidence({
      cwd: input.checkout, prUrl: input.prUrl, expectedHeadSha: input.headSha,
      actionDeliveredAt: input.deliveredAt, initialOnly: true,
    }).catch(() => null);
    if (!evidence || evidence.baseShaChangedDuringRead || !evidence.pr.baseSha || !FULL_SHA.test(evidence.pr.baseSha)) return null;
    // Publication is tied to the intended branch. Its tip can advance between discovery and this read.
    return verifyInitialPublication({
      ...evidence, expectedPrKey: input.prKey, expectedRepository: input.repository, expectedHeadSha: input.headSha,
      expectedBase: input.base, expectedBaseRefName: input.baseRefName,
      reviewedTreeOid: input.reviewedTreeOid, actionDeliveredAt: input.deliveredAt, minimumObservedAt: input.deliveredAt,
    }, input.reviewedHead !== undefined ? { checkout: input.checkout, head: input.reviewedHead } : undefined);
  }

  private scope(authority: Pick<ReturnType<typeof planAuthority>, "episodeId" | "sessionId" | "repoSlot" | "repoRoot" | "checkout">) {
    return {
      episode: authority.episodeId ?? authority.sessionId,
      repoSlot: authority.repoSlot,
      repoRoot: canonicalWorktreePath(authority.repoRoot),
      checkout: canonicalWorktreePath(authority.checkout),
    };
  }

  private requireScope(pin: PullRequestPublicationScope, scope: ReturnType<typeof this.scope>) {
    if (pin.episode !== scope.episode || pin.repoSlot !== scope.repoSlot
        || pin.repoRoot !== scope.repoRoot || pin.checkout !== scope.checkout) {
      throw new PullRequestPublicationError(REVIEW_REQUIRED.scopeChanged);
    }
  }

  private context(session: Session, slot: string) {
    const authority = planAuthority(this.registry, session, slot);
    const scope = this.scope(authority);
    const noteKey = noteKeyFor(session);
    const anchor = this.store.activeBindingForNote(noteKey);
    if (!anchor || anchor.sessionId !== session.id) return { scope };
    const candidate = slot === "repo-01" ? anchor : this.store.activeBindingForNoteRepo(noteKey, authority.repoRoot);
    const checkout = candidate?.sessionId === session.id ? workflowCheckoutPath(candidate, session) : null;
    const binding = checkout && containsCheckout(scope.checkout, checkout) ? candidate : null;
    const run = binding && this.store.activeRunForBinding(binding.id);
    const version = this.store.getWorkflowVersionById(run?.workflowVersionId ?? anchor.workflowVersionId);
    return { scope, anchor, binding, run, version };
  }

  repositorySlotForCheckout(session: Session, cwd: string): string | null {
    const task = this.registry.taskForSession(session.id, session.cwd);
    if (!task) return session.gitRoot && containsCheckout(session.gitRoot, cwd) ? "repo-01" : null;
    const matches = scoutRepoSlots(task, session.cwd).filter(repo => repo.root && containsCheckout(repo.root, cwd));
    // A nested checkout belongs to its own slot, even when contained by the primary checkout.
    return matches.sort((a, b) => canonicalWorktreePath(b.root!).length - canonicalWorktreePath(a.root!).length)[0]?.slot ?? null;
  }

  repositorySlotForBinding(session: Session, binding: WorkflowBinding): string | null {
    if (!binding.repoRoot) return "repo-01";
    const checkout = workflowCheckoutPath(binding, session);
    return checkout ? this.repositorySlotForCheckout(session, checkout) : null;
  }

  private scopeForBinding(session: Session, binding: WorkflowBinding): PullRequestPublicationScope | null {
    const checkout = workflowCheckoutPath(binding, session);
    const slot = this.repositorySlotForBinding(session, binding);
    if (!checkout || !slot) return null;
    const scope = this.scope(planAuthority(this.registry, session, slot));
    return containsCheckout(scope.checkout, checkout) ? scope : null;
  }

  isPublicationDelivery(delivery: WorkflowDelivery): boolean {
    return delivery.kind === "pr_handoff" || (delivery.kind === "session_action" && !!delivery.nodeAttemptId
      && this.store.getAttempt(delivery.nodeAttemptId)?.sessionAction?.completion.kind === "pull_request");
  }

  private handoffForContext(session: Session, { scope, run, binding, version }: ReturnType<typeof this.context>): PublicationHandoff | null {
    if (!run || !binding) return null;
    const latest = this.store.latestSubmissionIdentity(run.id);
    if (!latest || latest.round < this.store.reviewStartRound(run.id)) return null;
    const delivery = this.store.listDeliveries(run.id).findLast(item => item.sessionId === session.id
      && item.submissionId === latest.id && item.state === "delivered" && this.isPublicationDelivery(item)
      && (item.kind !== "session_action" || (item.nodeAttemptId && this.store.getAttempt(item.nodeAttemptId)?.state === "waiting")));
    if (!delivery) return null;
    const submission = this.store.getSubmission(latest.id);
    const attempt = delivery.nodeAttemptId && this.store.getAttempt(delivery.nodeAttemptId);
    const finalPublication = !!version && !!attempt && publicationEndsWorkflow(version, attempt.nodeId);
    return submission ? { scope, run, binding, submission, deliveryId: delivery.id,
      deliveredAt: delivery.deliveredAt ?? submission.createdAt, finalPublication,
      inspector: version?.completionPolicy.kind === "inspector" ? version.completionPolicy.onFindings : null } : null;
  }

  /** Only a URL-scoped read can use a completed action. Never grant creation or edit exemptions here. */
  private publicationReadHandoff(session: Session, context: ReturnType<typeof this.context>, url?: string): PublicationHandoff {
    const waiting = this.handoffForContext(session, context);
    if (waiting) return waiting;
    const { binding, scope } = context;
    const missing = (detail: string) => new PullRequestPublicationError(
      `No current reviewed pull request handoff. ${detail}`);
    if (!binding) throw missing(`No active workflow binding for this session and ${scope.repoSlot}. Check the issued repository slot.`);
    const run = this.store.latestRunForBinding(binding.id);
    if (!run || (context.run && context.run.id !== run.id)) {
      throw missing(`No matching latest run for ${scope.repoSlot}. Check the session's workflow binding.`);
    }
    const gate = workflowInspectorGate({ status: run.status, phase: run.currentPhase, gateState: run.gateState });
    const inspecting = gate?.prKey && (run.status === "waiting_for_inspector" || run.status === "waiting_for_new_head"
      || run.status === "waiting_for_session");
    if (run.status !== "completed" && !inspecting) {
      throw missing(`The latest run for ${scope.repoSlot} is ${run.status}. Check its Pull Request action and delivery.`);
    }
    if (!url) throw missing("The action has ended. Supply pullRequestUrl to read the note for its verified PR.");
    const target = parsePrUrl(url);
    if (!target || !Number.isSafeInteger(target.number)) throw missing("Check the GitHub pull request URL.");
    const latest = this.store.latestSubmissionMetadata(run.id);
    const version = this.store.getWorkflowVersionById(run.workflowVersionId);
    if (run.evidencePrunedAt != null || !latest?.continuationNodeId || !latest.parentSubmissionId
      || latest.round < this.store.reviewStartRound(run.id) || !version || !publicationEndsWorkflow(version, latest.continuationNodeId)) {
      throw missing("The latest run has no retained final publication. Check the review round or submit a fresh review.");
    }
    const action = this.completedPullRequestAction(latest);
    if (action?.kind !== "pull_request") throw missing("The latest action did not publish a pull request.");
    if (action.pullRequestKey.toLowerCase() !== target.key.toLowerCase()) {
      throw missing("The latest action verified a different pull request. Check the repository and PR number.");
    }
    const verified = this.verifiedPublication(latest, action.pullRequestKey);
    if (!verified) throw missing("The delivery has no matching verified opening commit. Submit a fresh review.");
    const { delivery, deliveredAt, opening } = verified;
    const submission = this.store.getSubmission(latest.parentSubmissionId);
    if (!submission || submission.runId !== run.id || delivery.runId !== run.id || delivery.submissionId !== submission.id
      || delivery.sessionId !== session.id || !this.reviewScope(binding, submission)) {
      throw missing("The saved delivery does not match the current session, run or repository scope. Submit a fresh review.");
    }
    return { scope, binding, run, submission, deliveryId: delivery.id, deliveredAt,
      finalPublication: true, completedOpening: opening,
      inspector: version.completionPolicy.kind === "inspector" ? version.completionPolicy.onFindings : null };
  }

  /** Resolve the latest delivered writing contract for this issued repository only. */
  currentPublicationHandoff(session: Session, repoSlot: string) {
    try {
      return this.handoffForContext(session, this.context(session, repoSlot));
    } catch (error) {
      if (error instanceof PlanStoreError) return null;
      throw error;
    }
  }

  private knownPublicationTarget(session: Session, { scope, run }: PublicationHandoff, branch: string | null | undefined): KnownPublicationTarget | null {
    const gate = workflowInspectorGate({ status: run.status, phase: run.currentPhase, gateState: run.gateState });
    if (gate?.prKey) return { kind: "gate", key: gate.prKey.toLowerCase() };
    // A hint about another branch says nothing about the pull request on this one.
    return branch && this.registry.prObservationFor(session.id)?.branch === branch
      ? this.polledPublicationTarget(session.id, scope) : null;
  }

  private polledPublicationTarget(sessionId: string | null, scope: PullRequestPublicationScope):
    Extract<KnownPublicationTarget, { kind: "poll" }> | null {
    const observation = sessionId && scope.repoSlot === "repo-01" ? this.registry.prObservationFor(sessionId) : null;
    if (!observation || observation.episodeId !== scope.episode) return null;
    const identity = parsePrUrl(observation.url);
    return {
      kind: "poll", key: identity?.key.toLowerCase() ?? null,
      repository: identity ? `${identity.owner}/${identity.repo}`.toLowerCase() : null,
      state: observation.state, headSha: observation.headSha, observedAt: observation.observedAt,
    };
  }

  private publicationForScope(binding: WorkflowBinding, scope: PullRequestPublicationScope, reviewedBase?: PullRequestReviewBase): PublicationCheckout {
    const sessionId = binding.sessionId ?? "";
    const session = this.registry.getSession(sessionId);
    const task = this.registry.taskForSession(sessionId, session?.cwd ?? scope.checkout);
    const target = taskPublicationTarget(task, scope.episode, scope.repoRoot);
    const selection: PullRequestReviewBase = target.stackParentTaskId
      ? { kind: "stacked", parentTaskId: target.stackParentTaskId } : target.base;
    if (reviewedBase && !isDeepStrictEqual(reviewedBase, selection)) {
      throw new ReviewedPullRequestBaseChanged();
    }
    return { scope, target, selection };
  }

  /**
   * The checkout a publication belongs to. A reviewed submission pins it, and every check after
   * review uses that pin without asking the live session again: a daemon restart, a session reset
   * or a completed task leaves the session briefly unable to name its checkout although the work
   * has not moved. GitHub read-back still proves the published branch, head, tree and base.
   * Without a pin (first capture, a legacy review, a no-change proof) the live session supplies it.
   */
  private publicationCheckout(binding: WorkflowBinding, reviewedBase?: PullRequestReviewBase, pinnedScope?: PullRequestPublicationScope) {
    if (pinnedScope) return this.publicationForScope(binding, pinnedScope, reviewedBase);
    const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
    let scope;
    try {
      scope = session ? this.scopeForBinding(session, binding) : null;
    } catch (error) {
      if (!(error instanceof PlanStoreError) && !(error instanceof PullRequestPublicationError)) throw error;
      scope = null;
    }
    if (!scope && reviewedBase) throw new PullRequestPublicationError(REVIEW_REQUIRED.missingCheckout);
    return scope ? this.publicationForScope(binding, scope, reviewedBase) : null;
  }

  reviewedPublicationCheckout(binding: WorkflowBinding, submission: WorkflowSubmission) {
    const base = snapshotBase(submission);
    return base ? this.publicationCheckout(binding, base, this.reviewScope(binding, submission) ?? undefined) : null;
  }

  needsFreshBaseReview(binding: WorkflowBinding, submission: WorkflowSubmission): boolean {
    try { this.reviewedPublicationCheckout(binding, submission); }
    catch (error) { return error instanceof ReviewedPullRequestBaseChanged; }
    return false;
  }

  /** A detached run publishes from the current checkout under standalone policy. */
  detachedPublication(binding: WorkflowBinding) {
    const target = this.publicationCheckout(binding)?.target;
    return { stackInstruction: target ? renderTaskPublicationInstruction(target) : null };
  }

  publicationInstruction(binding: WorkflowBinding, submission: WorkflowSubmission): string | null {
    const publication = this.publicationCheckout(binding, snapshotBase(submission), this.reviewScope(binding, submission) ?? undefined);
    return publication ? renderTaskPublicationInstruction(publication.target) : null;
  }

  publicationBaseProblem(handoff: PublicationHandoff): string | null {
    try {
      const review = this.reviewed(handoff.run, handoff.binding, handoff.submission);
      if (review.kind === "unchanged") return "The reviewed checkout had no changes to publish.";
      if (review.kind === "reviewed") this.requireScope(review.scope, handoff.scope);
      return this.publicationForScope(handoff.binding, handoff.scope, snapshotBase(handoff.submission)).target.base.kind === "unknown"
        ? "Confirm the intended pull request base before publishing." : null;
    } catch (error) {
      if (error instanceof PullRequestPublicationError) return error.message;
      throw error;
    }
  }

  private async probeUnchangedRepository(binding: WorkflowBinding, reviewedBase?: PullRequestReviewBase,
    repository?: WorkflowRepositoryHead | null, verify = true): Promise<PublicationProof> {
    const publication = this.publicationCheckout(binding, reviewedBase);
    if (!verify) return { publication, proof: null, problem: null };
    const base = publication?.target.base;
    if (!publication || !base || base.kind === "unknown") {
      return { publication, proof: null, problem: "The issued pull request checkout or intended base could not be resolved." };
    }
    try {
      const checkout = publication.scope.checkout;
      const head = repository && canonicalWorktreePath(repository.root) === checkout ? repository : await this.readRepositoryHead(checkout);
      const proof = head?.headOid ? await this.readUnchanged(checkout, head.headOid, base.kind === "branch" ? base.name : undefined) : null;
      if (proof && !isDeepStrictEqual(publication, this.publicationCheckout(binding, reviewedBase))) {
        throw new Error("The intended pull request base changed while checking for unpublished changes.");
      }
      return { publication, proof, problem: null };
    } catch (error) {
      return { publication, proof: null, problem: error instanceof Error ? error.message : "Repository publication proof could not be read." };
    }
  }

  reviewedUnchangedRepository(binding: WorkflowBinding, submission: WorkflowSubmission, repository?: WorkflowRepositoryHead | null) {
    return this.probeUnchangedRepository(binding, snapshotBase(submission), repository);
  }

  unchangedProofMatches(binding: WorkflowBinding, probe: PublicationProof | null, evidence: WorkflowContextSnapshot["evidence"]): boolean {
    return !!probe?.proof && this.publicationProofStillCurrent(binding, probe)
      && unchangedRepositoryMatchesEvidence(probe.proof, evidence);
  }

  publicationProofStillCurrent(binding: WorkflowBinding, probe: PublicationProof): boolean {
    return isDeepStrictEqual(probe.publication, this.publicationCheckout(binding));
  }

  async capturePublication(binding: WorkflowBinding, version: WorkflowVersion | null, submission: WorkflowSubmission, verify: boolean) {
    if (submission.refinementReason === "session_action" && submission.parentSubmissionId) {
      const parent = this.store.getSubmission(submission.parentSubmissionId);
      if (!parent) throw new PullRequestPublicationError("The action's reviewed pull request base could not be recovered.");
      const base = snapshotBase(parent);
      const attempt = submission.continuationNodeAttemptId ? this.store.getAttempt(submission.continuationNodeAttemptId) : null;
      const scope = this.reviewScope(binding, parent);
      if (base && attempt?.sessionAction?.completion.kind === "pull_request") this.publicationCheckout(binding, base, scope ?? undefined);
      return { base, probe: null, scope };
    }
    const checkpoint = snapshotBase(submission);
    if (submission.refinementReason === "evidence_recovery" || !submission.evidenceFingerprint.startsWith("capturing:")) {
      return { base: checkpoint, probe: null, scope: this.reviewScope(binding, submission) };
    }
    if (!verify && !checkpoint && (!version || (version.completionPolicy.kind !== "inspector"
      && !workflowPreparesPullRequest(version)
      && !version.graph.nodes.some(node => node.kind === "session_action" && node.action.requiredSkillId === PULL_REQUEST_SKILL)))) {
      return { base: undefined, probe: null };
    }
    const probe = await this.probeUnchangedRepository(binding, checkpoint, undefined, verify);
    const scope = probe.publication?.scope;
    if (verify && !scope) throw new PullRequestPublicationError("The workflow has no issued publication checkout.");
    if (scope && checkpoint) {
      const previous = this.reviewScope(binding, submission);
      if (previous) this.requireScope(previous, scope);
    }
    return { base: probe.publication?.selection, probe, scope: verify ? (probe.proof ? null : scope) : undefined };
  }

  async readback(binding: WorkflowBinding, submission: WorkflowSubmission, pinnedScope: PullRequestPublicationScope,
    url: string, head: string | null, reviewedTree?: string | null,
    finalDelivery?: Pick<PublicationHandoff, "deliveredAt" | "inspector">): Promise<PullRequestReadbackResult> {
    const reviewedBase = snapshotBase(submission);
    const publication = this.publicationCheckout(binding, reviewedBase, pinnedScope);
    if (!publication) return { kind: "failed", detail: "The issued pull request checkout could not be recovered for this review." };
    const repository = await checkoutGitHubOrigin(publication.scope.checkout);
    // A just-created adoption may precede the first poll. With no observed
    // head the GitHub read must prove the full reviewed tree.
    if (!repository || (!head && !reviewedTree)) {
      return { kind: "failed", detail: "The reviewed repository or pushed head could not be recovered." };
    }
    const readStartedAt = Date.now();
    const result = await readPullRequestPublication(publication.scope.checkout, url, { repository, head }, publication.target.base, reviewedTree);
    // A poll can name a commit before GitHub provides its tree. The poll alone
    // cannot grant Inspector permission to follow later pushes.
    if (finalDelivery?.inspector && reviewedTree && result.kind === "verified" && !result.headTreeOid) {
      const tree = await resolveCommitTree(publication.scope.checkout, result.headOid).catch(() => null);
      if (tree !== reviewedTree) {
        return { kind: "unavailable", detail: "The reviewed pull request tree could not yet be verified." };
      }
      result.headTreeOid = tree;
    }
    if (result.kind === "unavailable") return result;
    const observation = result.kind === "verified" ? result : result.observation;
    if (!observation) return result;
    const target = parsePrUrl(url);
    let opening: PullRequestReadbackResult | undefined;
    const reviewedHead = finalDelivery?.inspector === "inspector_only"
      ? await resolveReviewedHead(publication.scope.checkout, WorkflowContextSnapshotSchema.parse(submission.context).evidence) : undefined;
    if (finalDelivery && target && reviewedTree && observation.state === "OPEN"
      && (result.kind === "failed" ? result.contentMismatch
        : !await isReviewedTip(publication.scope.checkout, reviewedHead, reviewedTree, observation.headOid))) {
      const proof = await this.verifyOpening({
        checkout: publication.scope.checkout, prUrl: url, prKey: target.key, repository,
        headSha: observation.headOid, base: publication.target.base, baseRefName: observation.baseRefName ?? null,
        reviewedTreeOid: reviewedTree, deliveredAt: finalDelivery.deliveredAt,
        reviewedHead,
      });
      if (proof?.kind === "published") {
        opening = { kind: "verified", state: "OPEN", headOid: proof.initialHeadSha, headTreeOid: proof.initialTreeOid, observedAt: proof.observedAt,
          ...(proof.openingChanges && { openingChanges: proof.openingChanges }),
          ...(proof.initialHeadSha !== observation.headOid && { unreviewedHeadOid: observation.headOid }),
          ...(proof.baseSha ? { baseSha: proof.baseSha } : {}) };
      } else if (!proof || proof.reason === "stale_or_missing_proof" || proof.reason === "head_changed") {
        opening = { kind: "unavailable", detail: "The original pull request publication could not yet be verified." };
      } else {
        opening = { kind: "failed", detail: proof.detail };
      }
    }
    if (!isDeepStrictEqual(publication, this.publicationCheckout(binding, reviewedBase, pinnedScope))) {
      return { kind: "failed", detail: "The pull request checkout or intended base changed during verification. Verify the publication again." };
    }
    // A newer PR state or head can supersede either conclusion about the earlier read.
    const contradicts = (state: string | null, headOid: string | null) =>
      (state !== null && state !== observation.state) || (headOid !== null && headOid !== observation.headOid);
    const poll = this.polledPublicationTarget(binding.sessionId, publication.scope);
    const adopted = target && getInspectorPrForTarget(repository, target.number);
    if ((poll && poll.key === target?.key.toLowerCase() && poll.observedAt >= readStartedAt
        && contradicts(poll.state.toUpperCase(), poll.headSha))
      || (adopted?.observedAt != null && adopted.observedAt >= readStartedAt
        && contradicts(adopted.observedState ?? (adopted.state === "closed" ? "CLOSED" : null), adopted.observedHeadSha))) {
      return { kind: "unavailable", detail: "The pull request changed during verification." };
    }
    return opening ?? result;
  }

  async currentEditPublicationHandoff(session: Session, checkout: string, target: PullRequestEditTarget) {
    const slot = this.repositorySlotForCheckout(session, checkout);
    const handoff = slot && this.currentPublicationHandoff(session, slot);
    if (!slot || !handoff) return null;
    const { checkout: issuedCheckout } = handoff.scope;
    const reviewed = WorkflowContextSnapshotSchema.safeParse(handoff.submission.context);
    if (!reviewed.success) return null;
    const adoptedHead = this.editTargetHead(session, handoff, target);
    if (!adoptedHead) return null;
    const [origin, checkoutHead] = await Promise.all([
      checkoutGitHubOrigin(issuedCheckout), readWorkflowRepositoryHead(issuedCheckout),
    ]);
    if (origin !== target.repository || checkoutHead?.headOid !== adoptedHead
      || !await checkoutMatchesReviewedHead(issuedCheckout, reviewed.data.evidence, checkoutHead.headOid)) return null;
    // The tree proof belongs to an immutable commit. Re-read checkout identity after
    // proving that commit and keep the exemption only while the checkout still names it.
    const [latestOrigin, latestHead] = await Promise.all([
      checkoutGitHubOrigin(issuedCheckout), readWorkflowRepositoryHead(issuedCheckout),
    ]);
    if (latestOrigin !== origin || latestHead?.branch !== checkoutHead.branch || latestHead.headOid !== checkoutHead.headOid) return null;
    const liveSession = this.registry.getSession(session.id);
    const current = liveSession && this.currentPublicationHandoff(liveSession, slot);
    if (!liveSession || current?.deliveryId !== handoff.deliveryId || current.scope.checkout !== handoff.scope.checkout
      || current.scope.episode !== handoff.scope.episode) return null;

    return this.editTargetHead(liveSession, current, target) === latestHead.headOid ? current : null;
  }

  /** Reject ledger mismatches before Git I/O on the hook deadline, then recheck after it. */
  private editTargetHead(session: Session, handoff: PublicationHandoff, target: PullRequestEditTarget) {
    const adopted = getInspectorPrForTarget(target.repository, target.number);
    if (!adopted || adopted.state !== "open" || adopted.observedState !== "OPEN"
      || adopted.mergedAt !== null) return null;
    const { run, binding, submission, scope } = handoff;
    if (!adopted.observedHeadSha
      || !publicationRepositoryMatches(target.repository, { headRepository: adopted.observedHeadRepository })) return null;
    try {
      if (this.reviewed(run, binding, submission).kind === "unchanged") return null;
    } catch { return null; }
    const targetKey = `${target.repository}#${target.number}`;
    const known = this.knownPublicationTarget(session, handoff, adopted.headRefName);
    const sameRepository = adopted.repoRoot && canonicalWorktreePath(adopted.repoRoot) === scope.repoRoot;
    const sameCheckout = adopted.cwd && canonicalWorktreePath(adopted.cwd) === scope.checkout;
    if (known ? !matchesOpenTarget(known, targetKey) : !sameRepository && !sameCheckout) return null;
    const { target: { base } } = this.publicationForScope(binding, scope, snapshotBase(submission));
    return publicationBaseMatches(base, adopted.baseRefName, adopted.observedDefaultBranch) ? adopted.observedHeadSha : null;
  }

  /** An externally opened PR can join the adoption ledger only after the handoff proves its target. */
  private async verifyExistingPullRequest(session: Session, handoff: PublicationHandoff,
    policy: PublicationAdoptionPolicy): Promise<PublicationHandoff & { adoptedPullRequestKey: string; verifiedBaseSha: string | null; reviewNote?: string }> {
    const refuse = (detail: string) => new PullRequestPublicationError(detail);
    const conflict = (target: KnownPublicationTarget | null) => refuse(target?.kind === "gate"
      ? "The Inspector gate is bound to a different PR. Check the run and PR URL."
      : "The branch observation points to a different or non-open PR. Recheck the PR for this branch.");
    const { run, binding, submission, scope } = handoff;
    const repoSlot = scope.repoSlot;
    if (this.reviewed(run, binding, submission).kind === "unchanged") throw refuse("The reviewed checkout had no changes to publish.");
    const context = WorkflowContextSnapshotSchema.safeParse(submission.context);
    if (!context.success) throw refuse("The saved review context is invalid. Submit a fresh review.");

    // Only a lookup needs a branch, and it is the one the work sits on now. The agent can create
    // or rename it after the review, so the branch the review recorded is not evidence here.
    const checkoutHead = await readWorkflowRepositoryHead(scope.checkout);
    if (!checkoutHead?.headOid) throw refuse("Cannot read HEAD in the issued checkout. Check the repository slot and checkout.");
    const { branch } = checkoutHead;
    const lookupStartedAt = Date.now();
    const initialTarget = this.knownPublicationTarget(session, handoff, branch);
    const reviewedBase = snapshotBase(submission);
    const intendedBase = this.publicationForScope(binding, scope, reviewedBase).target.base;
    if (intendedBase.kind === "unknown") throw refuse("Confirm the intended base branch before publishing.");
    const repository = await checkoutGitHubOrigin(scope.checkout);
    if (!repository) throw refuse("Cannot determine the GitHub repository from the issued checkout's origin. Check its remote URL.");
    // Both adoption paths use origin. The general poller may be following a different remote.
    const scopedTarget = (target: KnownPublicationTarget | null) =>
      target?.kind === "poll" && target.repository !== repository ? null : target;
    const known = scopedTarget(initialTarget);
    const url = policy.kind === "session_request" ? policy.url
      : branch && await queryUniqueOpenPrUrl(scope.checkout, branch, repository, intendedBase.kind === "branch" ? intendedBase.name : undefined);
    const target = url ? parsePrUrl(url) : null;
    if (!target || !Number.isSafeInteger(target.number)
      || `${target.owner}/${target.repo}`.toLowerCase() !== repository) throw refuse("The PR URL does not identify a pull request in the issued checkout's origin repository.");
    const targetKey = `${repository}#${target.number}`;
    const prUrl = `https://github.com/${repository}/pull/${target.number}`;
    if (!permitsAdoption(known, targetKey, policy, known)) throw conflict(known);

    const observationStartedAt = Date.now();
    const match = await fetchPr(scope.checkout, target.owner, target.repo, target.number);
    const pr = match.value;
    if (!match.ok || !pr) throw refuse("GitHub could not read this PR. Check the URL and access, then retry.");
    if (pr.state !== "OPEN") throw refuse(`The PR is ${pr.state.toLowerCase()}. Publication requires an open PR.`);
    if (!publicationRepositoryMatches(repository, pr)) throw refuse("The PR head repository is missing or differs from origin. Check the source repository.");
    if (!FULL_SHA.test(pr.headSha)) throw refuse("GitHub did not return a full PR head commit. Retry verification.");
    if (!publicationBaseMatches(intendedBase, pr.baseRefName, pr.defaultBranch)) {
      throw refuse("The PR target branch could not be confirmed against the intended base. Check the base branch on GitHub.");
    }
    const reviewedTreeOid = workflowPublicationTree(context.data.evidence);
    const receipt = handoff.completedOpening ?? (handoff.finalPublication
      && this.verifiedAdoption(run.id, handoff.deliveryId, target.key, !!handoff.inspector));
    const reviewedHead = !receipt && handoff.finalPublication && handoff.inspector === "inspector_only"
      ? await resolveReviewedHead(scope.checkout, context.data.evidence) : undefined;
    const checkoutAtPrHead = pr.headSha === checkoutHead.headOid;
    let publishedHead = pr.headSha;
    let changes = receipt ? receipt.openingChanges : undefined;
    let verified = !!receipt || (checkoutAtPrHead
      ? await checkoutMatchesReviewedHead(scope.checkout, context.data.evidence, checkoutHead.headOid)
      : publicationTreeMatches(pr, reviewedTreeOid));
    if (verified && !receipt && reviewedTreeOid) {
      verified = await isReviewedTip(scope.checkout, reviewedHead, reviewedTreeOid, pr.headSha);
    }
    let verifiedBaseSha: string | null = typeof pr.baseSha === "string" && FULL_SHA.test(pr.baseSha) ? pr.baseSha : null;
    if (!verified && reviewedTreeOid && handoff.finalPublication) {
      const opening = await this.verifyOpening({
        checkout: scope.checkout, prUrl, prKey: target.key, repository, headSha: pr.headSha,
        base: intendedBase, baseRefName: pr.baseRefName ?? null, reviewedTreeOid, deliveredAt: handoff.deliveredAt,
        reviewedHead,
      });
      if (opening?.kind === "published") {
        verified = true;
        publishedHead = opening.initialHeadSha;
        changes = opening.openingChanges;
        verifiedBaseSha = opening.baseSha;
      }
    } else if (!verified && reviewedTreeOid && this.verifyPostReviewRepair
      && (checkoutAtPrHead || await checkoutMatchesReviewedHead(scope.checkout, context.data.evidence, checkoutHead.headOid))) {
      const repair = await this.verifyPostReviewRepair({
        run,
        binding,
        submission,
        deliveryId: handoff.deliveryId,
        prUrl,
        prKey: target.key,
        headSha: pr.headSha,
        repository,
        base: intendedBase,
        baseRefName: pr.baseRefName ?? "",
        baseSha: verifiedBaseSha,
        reviewedTreeOid,
      }).catch(() => null);
      if (repair && (!verifiedBaseSha || repair.baseSha === verifiedBaseSha)) {
        verified = true;
        verifiedBaseSha ??= repair.baseSha;
      }
    }
    if (!verified) throw refuse("The PR head could not be traced to the reviewed content. Check the opening commit and pushed history or submit a fresh review.");

    const [latestHead, latestOrigin] = await Promise.all([
      readWorkflowRepositoryHead(scope.checkout), checkoutGitHubOrigin(scope.checkout),
    ]);
    const liveSession = this.registry.getSession(session.id);
    if (!liveSession) throw refuse("The publishing session ended. Check the workflow binding.");
    const current = policy.kind === "session_request"
      ? this.publicationReadHandoff(liveSession, this.context(liveSession, repoSlot), policy.url)
      : this.currentPublicationHandoff(liveSession, repoSlot);
    if (current?.deliveryId !== handoff.deliveryId || current.run.id !== run.id || current.submission.id !== submission.id
      || (handoff.completedOpening && !current.completedOpening)) {
      throw refuse("The workflow run or delivery changed during verification. Read the current handoff again.");
    }
    this.requireScope(scope, current.scope);
    if (latestHead?.headOid !== checkoutHead.headOid || latestHead.branch !== branch) {
      throw refuse("The checkout branch or HEAD changed during verification. Retry from the publishing checkout.");
    }
    if (latestOrigin !== repository) throw refuse("The checkout origin repository changed during verification. Check the remote.");
    const publication = this.publicationForScope(current.binding, current.scope, reviewedBase);
    if (!isDeepStrictEqual(publication.target.base, intendedBase)) throw new ReviewedPullRequestBaseChanged();
    const latestTarget = scopedTarget(this.knownPublicationTarget(liveSession, current, branch));
    if (!permitsAdoption(latestTarget, targetKey, policy, known)) throw conflict(latestTarget);
    // A poll read while the lookup was in flight can invalidate the verified head.
    if (latestTarget?.kind === "poll" && latestTarget.key === targetKey && latestTarget.observedAt >= lookupStartedAt
      && latestTarget.headSha && latestTarget.headSha !== pr.headSha) throw refuse("A newer branch observation has a different PR head. Retry verification.");

    const task = this.registry.taskForSession(liveSession.id, liveSession.cwd);
    const lineage = task?.stackPrUrl && publication.target.stackParentTaskId
      ? { task, episodeId: scope.episode } : null;
    if (policy.kind === "branch_lookup" && !policy.stillWaiting()) throw refuse("The action is no longer waiting for PR discovery.");
    const adopted = getInspectorPrForTarget(repository, target.number);
    const problem = adopted && publicationObservationConflict(adopted, pr, observationStartedAt, lineage);
    if (problem) throw refuse(problem);
    // Completion can race this GitHub read. Use the durable opening in that case too,
    // without writing a new observation, adopting another PR or reopening the action.
    if (current.completedOpening) {
      if (!adopted) throw refuse("The verified PR is missing from the adoption ledger. Check the run binding.");
    } else {
      if (!adoptVerifiedPr(prUrl, {
        sessionId: session.id, noteKey: binding.noteKey,
        cwd: binding.sessionCwd ?? scope.checkout, repoRoot: binding.sessionRepoRoot ?? scope.repoRoot,
      }, pr, observationStartedAt, lineage)) throw refuse("Inspector could not record this PR adoption. Check the task lineage and retry.");
      if (!receipt && (handoff.finalPublication || verifiedBaseSha)) {
        this.recordAdoption(run.id, handoff.deliveryId, target.key, verifiedBaseSha,
          handoff.finalPublication ? publishedHead : undefined, changes);
      }
    }
    const proof = current.completedOpening ?? receipt;
    const opening = proof ? proof.headSha : publishedHead;
    if (proof) changes = proof.openingChanges;
    const reviewNote = handoff.finalPublication && opening
      ? unreviewedPushNote(opening, pr.headSha, changes) : undefined;
    return { ...current, adoptedPullRequestKey: target.key, verifiedBaseSha, reviewNote };
  }

  /** Resolve a sole branch candidate, then verify the delivered publication contract. */
  async adoptBranchPullRequest(session: Session, binding: WorkflowBinding, deliveryId: string,
    stillWaiting: () => boolean): Promise<{ adopted: true; pullRequestKey: string; verifiedBaseSha: string | null } | null> {
    try {
      const slot = this.repositorySlotForBinding(session, binding);
      const handoff = slot && this.currentPublicationHandoff(session, slot);
      if (!handoff || handoff.binding.id !== binding.id || handoff.deliveryId !== deliveryId) return null;
      const verified = await this.verifyExistingPullRequest(session, handoff, { kind: "branch_lookup", stillWaiting });
      return {
        adopted: true,
        pullRequestKey: verified.adoptedPullRequestKey,
        verifiedBaseSha: verified.verifiedBaseSha,
      };
    } catch (error) {
      if (error instanceof PullRequestPublicationError) return null;
      throw error;
    }
  }

  async read(session: Session, input: z.infer<typeof PullRequestWritingReadSchema>): Promise<z.infer<typeof PullRequestWritingReadResultSchema>> {
    const context = this.context(session, input.repoSlot);
    const { scope } = context;
    const result = (writing: ReturnType<typeof resolvePullRequestWriting>, workflow = false) => ({
      repoSlot: scope.repoSlot, workflow, writing,
    });
    if (input.operation === "publish") {
      let handoff = this.publicationReadHandoff(session, context, input.pullRequestUrl);
      const baseProblem = this.publicationBaseProblem(handoff);
      if (baseProblem) throw new PullRequestPublicationError(baseProblem);
      let reviewNote: string | undefined;
      if (input.pullRequestUrl) {
        const verified = await this.verifyExistingPullRequest(session, handoff, { kind: "session_request", url: input.pullRequestUrl });
        handoff = verified;
        reviewNote = verified.reviewNote;
      }
      const id = handoff.submission.id;
      const evidence = [
        ...this.store.listSubmissionImages(id), ...this.store.listSubmissionTextArtifacts(id),
      ].filter(item => item.repositoryScope === "all" || item.repositoryScope === scope.repoSlot)
        .map(({ mimeType, displayName, caption, sha256, inheritedFrom, availability }) => ({
          kind: mimeType === "text/plain" ? "text" as const : "image" as const,
          displayName, caption, sha256, inheritedFromRound: inheritedFrom?.round ?? null, availability,
        }));
      const publicationRequirements = handoff.submission.readiness?.criteria
        .filter(item => item.deferredToAction === "pull_request").map(item => item.criterion) ?? [];
      if (handoff.finalPublication) {
        const note = reviewNote ? "Include this note on the pull request. " + reviewNote
          : "In the PR note, name the commit that published the reviewed content. Label later changes unreviewed by Personas, including changes in the opening push.";
        publicationRequirements.push(note + " After each push, update the latest commit in the note and verify it on GitHub."
          + (handoff.inspector === "inspector_only" && !input.pullRequestUrl
            ? " After creation, repeat this publish read with pullRequestUrl and include the returned review note." : ""));
      }
      return { ...result(resolvePullRequestWriting(), true), evidence,
        ...(publicationRequirements?.length ? { publicationRequirements } : {}) };
    }
    if (input.pullRequestUrl) throw new PullRequestPublicationError("An existing pull request can only be verified during publication.");
    const problem = pullRequestRefreshProblem(session, null, { kind: "writing" });
    if (problem) throw new PullRequestPublicationError(problem);
    return result(resolvePullRequestWriting());
  }

  private reviewScope(binding: WorkflowBinding, submission: WorkflowSubmission) {
    const context = WorkflowContextSnapshotSchema.parse(submission.context);
    if (context.pullRequestScope !== undefined) return context.pullRequestScope;
    // Older reviews stored checkout identity alongside the text. Only recover identity.
    const draft = context.pullRequestDraft;
    if (!draft) return draft;
    const scope = this.store.legacyPublicationScope(binding.id, submission.runId);
    if (!scope || draft.checkout !== scope.checkout || draft.repoSlot !== scope.repoSlot || draft.repoRoot !== scope.repoRoot) {
      throw new PullRequestPublicationError(REVIEW_REQUIRED.missingScope);
    }
    return scope;
  }

  reviewed(run: WorkflowRun, binding: WorkflowBinding, submission: WorkflowSubmission): ReviewedPullRequest {
    if (submission.runId !== run.id || run.bindingId !== binding.id) throw new PullRequestPublicationError("The review belongs to a different run.");
    const scope = this.reviewScope(binding, submission);
    if (scope === undefined) {
      // Older versions could review without saving a writing pin. A PR action still
      // needs an issued checkout and the same remote verification as a new review.
      const version = this.store.getWorkflowVersionById(run.workflowVersionId);
      if (!version || !workflowPreparesPullRequest(version)) return { kind: "legacy" };
      const recovered = this.publicationCheckout(binding, snapshotBase(submission));
      if (!recovered) throw new PullRequestPublicationError(REVIEW_REQUIRED.missingLegacyCheckout);
      return { kind: "reviewed", scope: recovered.scope };
    }
    if (scope === null) return { kind: "unchanged" };
    return { kind: "reviewed", scope };
  }
}

// Legacy snapshots have only a display SHA. A failed lookup must stay null:
// undefined would skip the reviewed-commit check for an inspector_only delivery.
async function resolveReviewedHead(checkout: string, evidence: WorkflowContextSnapshot["evidence"]): Promise<string | null> {
  if (evidence.headOid !== undefined) return evidence.headOid;
  return evidence.headSha ? resolveCapturedCommit(checkout, evidence.headSha).catch(() => null) : null;
}

// A later revert can reproduce the reviewed files. For inspector_only, only the reviewed
// commit itself (or its snapshot equivalent) can skip looking up the original push.
async function isReviewedTip(checkout: string, reviewedHead: string | null | undefined, tree: string, tip: string) {
  return reviewedHead === undefined || await proveReviewedCommit(checkout, reviewedHead, tree, tip, tree) === tip;
}

async function checkoutMatchesReviewedHead(checkout: string, evidence: WorkflowContextSnapshot["evidence"], head: string): Promise<boolean> {
  const tree = workflowPublicationTree(evidence);
  if (tree) return await resolveCommitTree(checkout, head).catch(() => null) === tree;
  const reviewedHead = capturedHead(evidence);
  return !!reviewedHead && !workflowHasUnpublishedChanges(evidence)
    && await resolveCapturedCommit(checkout, reviewedHead).catch(() => null) === head;
}
