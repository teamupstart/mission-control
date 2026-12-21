import type { z } from "zod";
import {
  PullRequestDraftSchema, PullRequestReviewBaseSchema,
  type PullRequestDraft, type PullRequestDraftContestation, type PullRequestDraftScope, type PullRequestReviewBase, type PullRequestWritingReadSchema,
  type PullRequestWritingReadResultSchema, type StagePullRequestDraft,
} from "@shared/pull-request-writing.ts";
import type { PrState, Session } from "@shared/types.ts";
import type { PullRequestEditTarget } from "@shared/pr-command.mjs";
import { WorkflowContextSnapshotSchema } from "@shared/protocol.ts";
import {
  PULL_REQUEST_DRAFT_MISSING_CODE,
  PULL_REQUEST_DRAFT_STALE_CHECKOUT_CODE,
  workflowInspectorGate,
} from "@shared/workflow-lifecycle.ts";
import { workflowHasUnpublishedChanges, workflowPublicationTree } from "@shared/workflow-publication.ts";
import { workflowHasPendingPullRequestAction } from "@shared/workflow.ts";
import { PULL_REQUEST_SKILL } from "@shared/skills.ts";
import { planAuthority } from "../plans/authority.ts";
import { PlanStoreError } from "../plans/store.ts";
import type { Registry } from "../registry.ts";
import { noteKeyFor } from "../registry.ts";
import {
  pullRequestRefreshProblem, pullRequestWritingEnabled, resolvePullRequestWriting,
} from "../skills/pull-request-policy.ts";
import { writingDigest } from "../pull-request-writing-digest.ts";
import { pullRequestWrapperProblem } from "../skills/invoke.ts";
import { checkoutGitHubOrigin } from "../github/repository.ts";
import { queryUniqueOpenPrUrl } from "../pr.ts";
import { captureWorktreeTree } from "../git/worktree-tree.ts";
import { getInspectorPrForTarget } from "../db.ts";
import { fetchPr, parsePrUrl } from "../inspector/github.ts";
import { adoptVerifiedPr } from "../inspector/worker.ts";
import { renderTaskPublicationInstruction, taskPublicationTarget, type PullRequestPublicationBase } from "../stacking/lineage.ts";
import { scoutRepoSlots } from "../scouts/repos.ts";
import { relative, sep } from "node:path";
import { canonicalWorktreePath } from "../worktrees/path.ts";
import { readWorkflowRepositoryHead, workflowCheckoutPath, type WorkflowRepositoryHead } from "./context.ts";
import { readUnchangedRepository, unchangedRepositoryMatchesEvidence, type UnchangedRepositoryProof } from "./unchanged-repository.ts";
import { capturedHead, FULL_SHA, resolveCapturedCommit, resolveCommitTree } from "./commit-id.ts";
import {
  publicationBaseMatches, publicationBranchMatches, publicationSourceMatches, publicationTreeMatches,
  readPullRequestPublication, type PullRequestReadbackResult,
} from "./pull-request-readback.ts";
import { isDeepStrictEqual } from "node:util";
import type { PullRequestCandidateCheckout, WorkflowStore } from "./store.ts";
import type { SessionActionSnapshot, WorkflowBinding, WorkflowContextSnapshot, WorkflowDelivery, WorkflowRun, WorkflowSubmission, WorkflowVersion } from "@shared/workflow.ts";

export class PullRequestDraftError extends Error {}

export class ReviewedPullRequestBaseChanged extends PullRequestDraftError {
  constructor() {
    super("The intended pull request base changed since review. Submit a fresh review before publishing.");
  }
}

export class PullRequestDraftPreflightUnavailable extends PullRequestDraftError {
  static readonly code = "pull_request_draft_preflight_unavailable";

  /**
   * `cause` names what actually failed - the provider, the model and its own bounded error - so
   * the dashboard's capture error says why, rather than only that Preflight could not run.
   */
  constructor(cause?: string | null) {
    const why = cause?.replace(/\s+/g, " ").trim().slice(0, PREFLIGHT_CAUSE_MAX);
    super(why
      ? `Pull request draft Preflight could not verify the reviewed content: ${/[.!?]$/.test(why) ? why : `${why}.`} Retry the review.`
      : "Pull request draft Preflight could not verify the reviewed content. Retry the review.");
  }
}

const PREFLIGHT_CAUSE_MAX = 600;

export type PullRequestDraftStagingCode =
  | typeof PULL_REQUEST_DRAFT_MISSING_CODE
  | typeof PULL_REQUEST_DRAFT_STALE_CHECKOUT_CODE;

export class PullRequestDraftStagingRequired extends PullRequestDraftError {
  readonly code: PullRequestDraftStagingCode;
  readonly repoSlot: string;
  readonly repoRoot: string;
  readonly checkout: string;
  readonly writingDigest: string | null;
  readonly priorStagedRevision: number;

  constructor(
    message: string,
    info: {
      code: PullRequestDraftStagingCode;
      repoSlot: string;
      repoRoot: string;
      checkout: string;
      writingDigest: string | null;
      priorStagedRevision: number;
    },
  ) {
    super(message);
    this.code = info.code;
    this.repoSlot = info.repoSlot;
    this.repoRoot = info.repoRoot;
    this.checkout = info.checkout;
    this.writingDigest = info.writingDigest;
    this.priorStagedRevision = info.priorStagedRevision;
  }
}

export type ReviewedPullRequest = { kind: "legacy" } | { kind: "unchanged" } | { kind: "reviewed"; draft: PullRequestDraft };
export interface PullRequestDraftCapture {
  value: PullRequestDraft | null | undefined;
  checkout?: PullRequestCandidateCheckout;
  replacesCheckoutCheckpoint?: boolean;
  contestations?: PullRequestDraftContestation[];
  stagedRevision?: number;
}

function requireCandidateRestaging() {
  return new PullRequestDraftError("The pull request draft was not staged for this checkout state. Restage or reaffirm it using the same writing instructions before review.");
}

interface PublicationHandoff {
  scope: IssuedPullRequestScope;
  run: WorkflowRun;
  binding: WorkflowBinding;
  submission: WorkflowSubmission;
  deliveryId: string;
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

type IssuedPullRequestScope = PullRequestDraftScope & { episode: string };

interface PublicationCheckout {
  scope: IssuedPullRequestScope;
  target: ReturnType<typeof taskPublicationTarget>;
  selection: PullRequestReviewBase;
}

interface PublicationProof {
  publication: PublicationCheckout | null;
  proof: UnchangedRepositoryProof | null;
  problem: string | null;
}

function snapshotDraft(submission: WorkflowSubmission): unknown {
  const context = submission.context;
  return context && typeof context === "object" && !Array.isArray(context) ? context.pullRequestDraft : undefined;
}

function snapshotBase(submission: WorkflowSubmission): PullRequestReviewBase | undefined {
  const context = submission.context;
  if (!context || typeof context !== "object" || Array.isArray(context) || !Object.hasOwn(context, "pullRequestBase")) return undefined;
  const base = PullRequestReviewBaseSchema.safeParse(context.pullRequestBase);
  if (!base.success) throw new PullRequestDraftError("The reviewed pull request base could not be recovered. Submit a fresh review.");
  return base.data;
}

function draftForSnapshot(review: ReviewedPullRequest): PullRequestDraft | null | undefined {
  if (review.kind === "reviewed") return review.draft;
  return review.kind === "unchanged" ? null : undefined;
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
  branch: string;
  repository: string;
  base: PullRequestPublicationBase;
  baseRefName: string;
  baseSha: string | null;
  reviewedTreeOid: string;
}) => Promise<{ baseSha: string | null } | null>;

/** One conversation can own several sibling runs, each with its own repository draft. */
export class WorkflowPullRequestWriting {
  constructor(private readonly store: WorkflowStore, private readonly registry: Registry,
    private readonly captureCandidateCheckout: (checkout: string) => Promise<PullRequestCandidateCheckout> = captureWorktreeTree,
    private readonly readRepositoryHead = readWorkflowRepositoryHead,
    private readonly readUnchanged = readUnchangedRepository,
    private readonly verifyPostReviewRepair?: PostReviewRepairAdoptionVerifier) {}

  private scope(authority: ReturnType<typeof planAuthority>) {
    return {
      episode: authority.episodeId ?? authority.sessionId,
      repoSlot: authority.repoSlot,
      repoRoot: canonicalWorktreePath(authority.repoRoot),
      checkout: canonicalWorktreePath(authority.checkout),
    };
  }

  private requireScope(draft: PullRequestDraftScope & { episode: string }, scope: ReturnType<typeof this.scope>) {
    if (draft.episode !== scope.episode || draft.repoSlot !== scope.repoSlot
        || draft.repoRoot !== scope.repoRoot || draft.checkout !== scope.checkout) {
      throw new PullRequestDraftError("The pull request draft belongs to a different work episode or checkout. Start a fresh review.");
    }
  }

  private forRun(run: WorkflowRun, binding: WorkflowBinding) {
    const draft = this.store.readRunPullRequestDraft(binding.id, run.id);
    if (!draft && this.store.pullRequestReviewHistory(run.id) === "pinned") {
      throw new PullRequestDraftError("The reviewed pull request writing pin is missing. Start a fresh review.");
    }
    return draft;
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

  private scopeForBinding(session: Session, binding: WorkflowBinding): IssuedPullRequestScope | null {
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

  private handoffForContext(session: Session, { scope, run, binding }: ReturnType<typeof this.context>): PublicationHandoff | null {
    if (!run || !binding) return null;
    const latest = this.store.latestSubmissionIdentity(run.id);
    if (!latest) return null;
    const delivery = this.store.listDeliveries(run.id).findLast(item => item.sessionId === session.id
      && item.submissionId === latest.id && item.state === "delivered" && this.isPublicationDelivery(item)
      && (item.kind !== "session_action" || (item.nodeAttemptId && this.store.getAttempt(item.nodeAttemptId)?.state === "waiting")));
    if (!delivery) return null;
    const submission = this.store.getSubmission(latest.id);
    return submission ? { scope, run, binding, submission, deliveryId: delivery.id } : null;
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
    return this.polledPublicationTarget(session.id, scope, branch);
  }

  private polledPublicationTarget(sessionId: string | null, scope: IssuedPullRequestScope, branch: string | null | undefined):
    Extract<KnownPublicationTarget, { kind: "poll" }> | null {
    const observation = sessionId && scope.repoSlot === "repo-01" ? this.registry.prObservationFor(sessionId) : null;
    if (!branch || observation?.branch !== branch || observation.episodeId !== scope.episode) return null;
    const identity = parsePrUrl(observation.url);
    return {
      kind: "poll", key: identity?.key.toLowerCase() ?? null,
      repository: identity ? `${identity.owner}/${identity.repo}`.toLowerCase() : null,
      state: observation.state, headSha: observation.headSha, observedAt: observation.observedAt,
    };
  }

  private publicationForScope(binding: WorkflowBinding, scope: IssuedPullRequestScope, reviewedBase?: PullRequestReviewBase): PublicationCheckout {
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

  private publicationCheckout(binding: WorkflowBinding, reviewedBase?: PullRequestReviewBase, pinnedScope?: IssuedPullRequestScope) {
    const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
    let scope;
    try {
      scope = session ? this.scopeForBinding(session, binding) : pinnedScope;
      if (scope && pinnedScope) this.requireScope(pinnedScope, scope);
    } catch (error) {
      if (!(error instanceof PlanStoreError) && !(error instanceof PullRequestDraftError)) throw error;
      scope = null;
    }
    if (!scope && reviewedBase) throw new PullRequestDraftError("The reviewed pull request checkout could not be recovered. Submit a fresh review.");
    return scope ? this.publicationForScope(binding, scope, reviewedBase) : null;
  }

  reviewedPublicationCheckout(binding: WorkflowBinding, submission: WorkflowSubmission) {
    const base = snapshotBase(submission);
    return base ? this.publicationCheckout(binding, base) : null;
  }

  needsFreshBaseReview(binding: WorkflowBinding, submission: WorkflowSubmission): boolean {
    try { this.reviewedPublicationCheckout(binding, submission); }
    catch (error) { return error instanceof ReviewedPullRequestBaseChanged; }
    return false;
  }

  /** A detached run can precede capture, or have a draft for an older checkout. */
  detachedPublication(run: WorkflowRun, binding: WorkflowBinding, submission: WorkflowSubmission | null) {
    const target = this.publicationCheckout(binding)?.target;
    const reviewedPullRequest = submission && snapshotDraft(submission)
      ? this.reviewed(run, binding, submission) : undefined;
    return { reviewedPullRequest, stackInstruction: target ? renderTaskPublicationInstruction(target) : null };
  }

  publicationInstruction(binding: WorkflowBinding, submission: WorkflowSubmission): string | null {
    const publication = this.publicationCheckout(binding, snapshotBase(submission));
    return publication ? renderTaskPublicationInstruction(publication.target) : null;
  }

  publicationBaseProblem(handoff: PublicationHandoff): string | null {
    try {
      return this.publicationForScope(handoff.binding, handoff.scope, snapshotBase(handoff.submission)).target.base.kind === "unknown"
        ? "Confirm the intended pull request base before publishing." : null;
    } catch (error) {
      if (error instanceof PullRequestDraftError) return error.message;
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
      if (!parent) throw new PullRequestDraftError("The action's reviewed pull request base could not be recovered.");
      const base = snapshotBase(parent);
      const attempt = submission.continuationNodeAttemptId ? this.store.getAttempt(submission.continuationNodeAttemptId) : null;
      if (base && attempt?.sessionAction?.completion.kind === "pull_request") this.publicationCheckout(binding, base);
      return { base, probe: null };
    }
    const checkpoint = snapshotBase(submission);
    if (submission.refinementReason === "evidence_recovery" || !submission.evidenceFingerprint.startsWith("capturing:")) {
      return { base: checkpoint, probe: null };
    }
    if (!verify && !checkpoint && (!version || (version.completionPolicy.kind !== "inspector"
      && !workflowPreparesPullRequest(version)
      && !version.graph.nodes.some(node => node.kind === "session_action" && node.action.requiredSkillId === PULL_REQUEST_SKILL)))) {
      return { base: undefined, probe: null };
    }
    const probe = await this.probeUnchangedRepository(binding, checkpoint, undefined, verify);
    return { base: probe.publication?.selection, probe };
  }

  async readback(run: WorkflowRun, binding: WorkflowBinding, submission: WorkflowSubmission, draft: PullRequestDraft,
    url: string, head: string | null, reviewedTree?: string | null): Promise<PullRequestReadbackResult> {
    const branch = WorkflowContextSnapshotSchema.safeParse(submission.context).data?.session.branch;
    const pin = this.forRun(run, binding);
    if (!pin) return { kind: "failed", detail: "The issued pull request checkout could not be recovered for this review." };
    const pinnedScope = { ...draft, episode: pin.episode };
    const reviewedBase = snapshotBase(submission);
    const publication = this.publicationCheckout(binding, reviewedBase, pinnedScope);
    if (!publication) return { kind: "failed", detail: "The issued pull request checkout could not be recovered for this review." };
    const repository = await checkoutGitHubOrigin(publication.scope.checkout);
    if (!branch || !repository || !head) {
      return { kind: "failed", detail: "The reviewed repository, source branch, or pushed head could not be recovered." };
    }
    const readStartedAt = Date.now();
    const result = await readPullRequestPublication(draft, url, { branch, repository, head }, publication.target.base, reviewedTree);
    if (!isDeepStrictEqual(publication, this.publicationCheckout(binding, reviewedBase, pinnedScope))) {
      return { kind: "failed", detail: "The pull request checkout or intended base changed during verification. Verify the publication again." };
    }
    if (result.kind === "unavailable") return result;
    const observation = result.kind === "verified" ? result : result.observation;
    if (!observation) return result;
    // A newer PR state or head can supersede either conclusion about the earlier read.
    const contradicts = (state: string | null, headOid: string | null) =>
      (state !== null && state !== observation.state) || (headOid !== null && headOid !== observation.headOid);
    const target = parsePrUrl(url);
    const poll = this.polledPublicationTarget(binding.sessionId, publication.scope, branch);
    const adopted = target && getInspectorPrForTarget(repository, target.number);
    if ((poll && poll.key === target?.key.toLowerCase() && poll.observedAt >= readStartedAt
        && contradicts(poll.state.toUpperCase(), poll.headSha))
      || (adopted?.observedAt != null && adopted.observedAt >= readStartedAt
        && contradicts(adopted.observedState ?? (adopted.state === "closed" ? "CLOSED" : null), adopted.observedHeadSha))) {
      return { kind: "unavailable", detail: "The pull request changed during verification." };
    }
    return result;
  }

  async currentEditPublicationHandoff(session: Session, checkout: string, target: PullRequestEditTarget) {
    const slot = this.repositorySlotForCheckout(session, checkout);
    const handoff = slot && this.currentPublicationHandoff(session, slot);
    if (!slot || !handoff) return null;
    const { checkout: issuedCheckout } = handoff.scope;
    const reviewed = WorkflowContextSnapshotSchema.safeParse(handoff.submission.context);
    const branch = reviewed.data?.session.branch;
    if (!branch || !reviewed.success) return null;
    const [origin, checkoutHead] = await Promise.all([
      checkoutGitHubOrigin(issuedCheckout), readWorkflowRepositoryHead(issuedCheckout),
    ]);
    if (origin !== target.repository || checkoutHead?.branch !== branch || !checkoutHead.headOid
      || !await checkoutMatchesReviewedHead(issuedCheckout, reviewed.data.evidence, checkoutHead.headOid)) return null;
    // The tree proof belongs to an immutable commit. Re-read checkout identity after
    // proving that commit and keep the exemption only while the checkout still names it.
    const [latestOrigin, latestHead] = await Promise.all([
      checkoutGitHubOrigin(issuedCheckout), readWorkflowRepositoryHead(issuedCheckout),
    ]);
    if (latestOrigin !== origin || latestHead?.branch !== branch || latestHead.headOid !== checkoutHead.headOid) return null;
    const liveSession = this.registry.getSession(session.id);
    const current = liveSession && this.currentPublicationHandoff(liveSession, slot);
    if (!liveSession || current?.deliveryId !== handoff.deliveryId || current.scope.checkout !== handoff.scope.checkout
      || current.scope.episode !== handoff.scope.episode) return null;

    const adopted = getInspectorPrForTarget(target.repository, target.number);
    if (!adopted || adopted.state !== "open" || adopted.observedState !== "OPEN"
      || adopted.mergedAt !== null) return null;
    const { run, binding, submission, scope } = current;
    if (!publicationSourceMatches({ branch, repository: origin, head: checkoutHead.headOid }, {
      headRefName: adopted.headRefName, headSha: adopted.observedHeadSha, headRepository: adopted.observedHeadRepository,
    })) return null;
    try {
      if (this.reviewed(run, binding, submission).kind === "unchanged") return null;
    } catch { return null; }
    const targetKey = `${target.repository}#${target.number}`;
    const known = this.knownPublicationTarget(liveSession, current, branch);
    const sameRepository = adopted.repoRoot && canonicalWorktreePath(adopted.repoRoot) === scope.repoRoot;
    const sameCheckout = adopted.cwd && canonicalWorktreePath(adopted.cwd) === scope.checkout;
    if (known ? !matchesOpenTarget(known, targetKey) : !sameRepository && !sameCheckout) return null;
    const { target: { base } } = this.publicationForScope(binding, scope, snapshotBase(submission));
    return publicationBaseMatches(base, adopted.baseRefName, adopted.observedDefaultBranch) ? current : null;
  }

  /** An externally opened PR can join the adoption ledger only after the handoff proves its target. */
  private async verifyExistingPullRequest(session: Session, handoff: PublicationHandoff,
    policy: PublicationAdoptionPolicy): Promise<PublicationHandoff & { adoptedPullRequestKey: string; verifiedRepairBaseSha: string | null }> {
    const refuse = () => new PullRequestDraftError("The existing pull request could not be verified on this handoff's reviewed branch, head, and intended base.");
    const { run, binding, submission, scope } = handoff;
    const repoSlot = scope.repoSlot;
    const pinned = this.forRun(run, binding);
    if (pinned) this.requireScope(pinned, scope);
    if (this.reviewed(run, binding, submission).kind === "unchanged") throw refuse();
    const context = WorkflowContextSnapshotSchema.safeParse(submission.context);
    if (!context.success || !context.data.session.branch) throw refuse();

    const branch = context.data.session.branch;
    const lookupStartedAt = Date.now();
    const initialTarget = this.knownPublicationTarget(session, handoff, branch);
    const reviewedBase = snapshotBase(submission);
    const intendedBase = this.publicationForScope(binding, scope, reviewedBase).target.base;
    if (intendedBase.kind === "unknown") throw refuse();
    const repository = await checkoutGitHubOrigin(scope.checkout);
    if (!repository) throw refuse();
    // Both adoption paths use origin. The general poller may be following a different remote.
    const scopedTarget = (target: KnownPublicationTarget | null) =>
      target?.kind === "poll" && target.repository !== repository ? null : target;
    const known = scopedTarget(initialTarget);
    const url = policy.kind === "session_request" ? policy.url
      : await queryUniqueOpenPrUrl(scope.checkout, branch, repository, intendedBase.kind === "branch" ? intendedBase.name : undefined);
    const target = url ? parsePrUrl(url) : null;
    if (!target || !Number.isSafeInteger(target.number)
      || `${target.owner}/${target.repo}`.toLowerCase() !== repository) throw refuse();
    const targetKey = `${repository}#${target.number}`;
    if (!permitsAdoption(known, targetKey, policy, known)) throw refuse();

    const checkoutHead = await readWorkflowRepositoryHead(scope.checkout);
    if (checkoutHead?.branch !== branch || !checkoutHead.headOid) throw refuse();
    const observationStartedAt = Date.now();
    const match = await fetchPr(scope.checkout, target.owner, target.repo, target.number);
    const pr = match.value;
    if (!match.ok || !pr || pr.state !== "OPEN"
      || !publicationBranchMatches({ branch, repository }, pr)
      || !publicationBaseMatches(intendedBase, pr.baseRefName, pr.defaultBranch)) throw refuse();
    const reviewedTreeOid = workflowPublicationTree(context.data.evidence);
    const checkoutAtPrHead = pr.headSha === checkoutHead.headOid;
    let matchesReviewedContent = checkoutAtPrHead
      ? await checkoutMatchesReviewedHead(scope.checkout, context.data.evidence, checkoutHead.headOid)
      : publicationTreeMatches(pr, reviewedTreeOid);
    let verifiedRepairBaseSha: string | null = typeof pr.baseSha === "string" && FULL_SHA.test(pr.baseSha) ? pr.baseSha : null;
    const canVerifyPostReviewRepair = !matchesReviewedContent
      && reviewedTreeOid
      && this.verifyPostReviewRepair
      && (checkoutAtPrHead || await checkoutMatchesReviewedHead(scope.checkout, context.data.evidence, checkoutHead.headOid));
    if (canVerifyPostReviewRepair) {
      const verified = await this.verifyPostReviewRepair({
        run,
        binding,
        submission,
        deliveryId: handoff.deliveryId,
        prUrl: `https://github.com/${repository}/pull/${target.number}`,
        prKey: target.key,
        headSha: pr.headSha,
        branch,
        repository,
        base: intendedBase,
        baseRefName: pr.baseRefName ?? "",
        baseSha: verifiedRepairBaseSha,
        reviewedTreeOid,
      }).catch(() => null);
      if (verified && (!verifiedRepairBaseSha || (verified.baseSha && verified.baseSha === verifiedRepairBaseSha))) {
        matchesReviewedContent = true;
        verifiedRepairBaseSha = verifiedRepairBaseSha ?? verified.baseSha;
      }
    }
    if (!matchesReviewedContent) throw refuse();

    const [latestHead, latestOrigin] = await Promise.all([
      readWorkflowRepositoryHead(scope.checkout), checkoutGitHubOrigin(scope.checkout),
    ]);
    const liveSession = this.registry.getSession(session.id);
    const current = liveSession && this.currentPublicationHandoff(liveSession, repoSlot);
    if (latestHead?.headOid !== checkoutHead.headOid || latestHead.branch !== branch
      || latestOrigin !== repository || !liveSession || current?.deliveryId !== handoff.deliveryId || current.scope.episode !== scope.episode
      || current.scope.checkout !== scope.checkout) throw refuse();
    const publication = this.publicationForScope(current.binding, current.scope, reviewedBase);
    if (!isDeepStrictEqual(publication.target.base, intendedBase)) throw refuse();
    const latestTarget = scopedTarget(this.knownPublicationTarget(liveSession, current, branch));
    if (!permitsAdoption(latestTarget, targetKey, policy, known)) throw refuse();
    // A poll read while the lookup was in flight can invalidate the verified head.
    if (latestTarget?.kind === "poll" && latestTarget.key === targetKey && latestTarget.observedAt >= lookupStartedAt
      && latestTarget.headSha && latestTarget.headSha !== pr.headSha) throw refuse();

    const task = this.registry.taskForSession(liveSession.id, liveSession.cwd);
    const lineage = task?.stackPrUrl && publication.target.stackParentTaskId
      ? { task, episodeId: scope.episode } : null;
    if (policy.kind === "branch_lookup" && !policy.stillWaiting()) throw refuse();
    if (!adoptVerifiedPr(`https://github.com/${repository}/pull/${target.number}`, {
      sessionId: session.id, noteKey: binding.noteKey,
      cwd: binding.sessionCwd ?? scope.checkout, repoRoot: binding.sessionRepoRoot ?? scope.repoRoot,
    }, pr, observationStartedAt, lineage)) throw refuse();
    if (verifiedRepairBaseSha) {
      this.store.appendEvent(run.id, "pull_request_adoption_verified", {
        deliveryId: handoff.deliveryId,
        prKey: target.key,
        baseSha: verifiedRepairBaseSha,
      });
    }
    return { ...current, adoptedPullRequestKey: target.key, verifiedRepairBaseSha };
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
        verifiedBaseSha: verified.verifiedRepairBaseSha,
      };
    } catch (error) {
      if (error instanceof PullRequestDraftError) return null;
      throw error;
    }
  }

  async read(session: Session, input: z.infer<typeof PullRequestWritingReadSchema>): Promise<z.infer<typeof PullRequestWritingReadResultSchema>> {
    const context = this.context(session, input.repoSlot);
    const { scope, anchor, binding, run, version } = context;
    const result = (writing: ReturnType<typeof resolvePullRequestWriting>, workflow = false) => ({
      repoSlot: scope.repoSlot, workflow, writing,
    });
    if (input.operation === "publish") {
      let handoff = this.handoffForContext(session, context);
      if (!handoff) throw new PullRequestDraftError("No current reviewed pull request handoff was delivered for this repository.");
      const baseProblem = this.publicationBaseProblem(handoff);
      if (baseProblem) throw new PullRequestDraftError(baseProblem);
      if (input.pullRequestUrl) {
        handoff = await this.verifyExistingPullRequest(session, handoff, { kind: "session_request", url: input.pullRequestUrl });
      }
      const { run, binding, submission, scope } = handoff;
      const pinned = this.forRun(run, binding);
      if (pinned) this.requireScope(pinned, scope);
      const reviewed = this.reviewed(run, binding, submission);
      if (reviewed.kind === "unchanged") {
        throw new PullRequestDraftError("The reviewed checkout had no changes to publish.");
      }
      if (reviewed.kind === "reviewed") return { ...result(reviewed.draft.writing, true), candidate: reviewed.draft.candidate };
      return result(resolvePullRequestWriting(false));
    }
    if (input.pullRequestUrl) throw new PullRequestDraftError("An existing pull request can only be verified during publication.");
    const pinned = run && binding ? this.forRun(run, binding) : null;
    if (pinned) this.requireScope(pinned, scope);
    const problem = pinned && pullRequestWritingEnabled() ? pullRequestWrapperProblem(session)
      : pullRequestRefreshProblem(session, null, { kind: "writing" });
    if (problem) throw new PullRequestDraftError(problem);
    if (pinned) return result(pinned.writing, true);
    const legacy = run && version && workflowPreparesPullRequest(version) && this.store.pullRequestReviewHistory(run.id) === "legacy";
    if (legacy || !pullRequestWritingEnabled()) return result(resolvePullRequestWriting(false));
    if (!anchor || !version || !workflowPreparesPullRequest(version)) return result(resolvePullRequestWriting());
    const existing = this.store.readStagedPullRequestDraft(anchor.id, scope.repoSlot);
    if (existing?.episode === scope.episode && existing.checkout === scope.checkout && existing.repoRoot === scope.repoRoot) {
      return result(existing.writing, true);
    }
    const writing = resolvePullRequestWriting();
    this.store.writeStagedPullRequestDraft(anchor.id, { ...scope, writing });
    return result(writing, true);
  }

  private stagingTarget(session: Session, input: StagePullRequestDraft) {
    const { scope, anchor, binding, run, version } = this.context(session, input.repoSlot);
    const pinned = run && binding ? this.forRun(run, binding) : null;
    const pending = anchor && pullRequestWritingEnabled() && version && workflowPreparesPullRequest(version)
      && (!run || this.store.pullRequestReviewHistory(run.id) !== "legacy")
      ? this.store.readStagedPullRequestDraft(anchor.id, scope.repoSlot) : null;
    const draft = pinned ?? pending;
    if (!draft || !anchor || input.digest !== draft.writing.digest) {
      throw new PullRequestDraftError("Read the active pull request writing instructions for this repository before staging a draft.");
    }
    this.requireScope(draft, scope);
    return { scope, anchor, binding, run, draft };
  }

  async stage(session: Session, input: StagePullRequestDraft): Promise<void> {
    const started = this.stagingTarget(session, input);
    const { headOid, treeOid } = await this.captureCandidateCheckout(started.scope.checkout);
    const liveSession = this.registry.getSession(session.id);
    if (!liveSession) throw requireCandidateRestaging();
    const { scope, anchor, binding, run, draft } = this.stagingTarget(liveSession, input);
    if (anchor.id !== started.anchor.id || run?.id !== started.run?.id
      || scope.episode !== started.scope.episode || scope.checkout !== started.scope.checkout
      || scope.repoRoot !== started.scope.repoRoot) throw requireCandidateRestaging();
    const staged = {
      candidate: input.candidate,
      candidateCheckout: { headOid, treeOid },
      stagedRevision: (draft.stagedRevision ?? 0) + 1,
      ...(input.contestations?.length ? { contestations: input.contestations } : {}),
    };
    if (run && binding && this.forRun(run, binding)) {
      this.store.updateRunPullRequestCandidate(binding.id, run.id, staged);
    } else {
      const next = { ...draft, ...staged };
      if (!input.contestations?.length) {
        delete next.contestations;
      }
      this.store.writeStagedPullRequestDraft(anchor.id, next);
    }
  }

  /** Whether the run's live staged candidate or contestations differ from a frozen submission. */
  draftChangedSince(run: WorkflowRun, binding: WorkflowBinding, submission: WorkflowSubmission): boolean {
    const parsed = WorkflowContextSnapshotSchema.safeParse(submission.context);
    if (!parsed.success || !parsed.data.pullRequestDraft) return false;
    let current = null;
    try {
      current = this.forRun(run, binding);
    } catch {
      return false;
    }
    if (!current?.candidate) return false;
    if (!isDeepStrictEqual(current.candidate, parsed.data.pullRequestDraft.candidate)) return true;
    const liveContestations = current.contestations?.length ? current.contestations : undefined;
    const frozenContestations = parsed.data.pullRequestDraftContestations?.length
      ? parsed.data.pullRequestDraftContestations
      : undefined;
    return !isDeepStrictEqual(liveContestations, frozenContestations);
  }

  /** Whether the run's live staged candidate checkout proof matches a live repository probe. */
  stagedCandidateMatchesProbe(
    run: WorkflowRun,
    binding: WorkflowBinding,
    probe: { headOid?: string | null; headSha?: string | null; contentTreeOid?: string | null },
  ): boolean {
    if (probe.contentTreeOid === undefined) return true;
    let current = null;
    try {
      current = this.forRun(run, binding);
    } catch {
      return true;
    }
    if (!current?.candidateCheckout) return true;
    const head = probe.headOid ?? probe.headSha ?? null;
    const { headOid, treeOid } = current.candidateCheckout;
    const matchesHead = head === headOid || (probe.headOid === undefined && !!head && !!headOid
      && (headOid.startsWith(head) || head.startsWith(headOid)));
    return matchesHead && treeOid === probe.contentTreeOid;
  }

  needsDraftCheckout(run: WorkflowRun, binding: WorkflowBinding, version: WorkflowVersion | null, submission: WorkflowSubmission): boolean {
    if (submission.refinementReason === "evidence_recovery" || submission.refinementReason === "session_action"
      || !submission.evidenceFingerprint.startsWith("capturing:")) return false;
    if (this.forRun(run, binding) || snapshotDraft(submission) !== undefined) return true;
    return submission.mode === "full_workflow" && pullRequestWritingEnabled() && !!version && workflowPreparesPullRequest(version)
      && this.store.pullRequestReviewHistory(run.id) !== "legacy";
  }

  /** Snapshot title, body and instruction bytes before a Persona can start. */
  capture(run: WorkflowRun, binding: WorkflowBinding, version: WorkflowVersion | null,
    session: Session | null, submission: WorkflowSubmission, unchanged = false): PullRequestDraftCapture {
    if (submission.refinementReason === "evidence_recovery") {
      return { value: draftForSnapshot(this.reviewed(run, binding, submission)) };
    }
    if (submission.refinementReason === "session_action" && submission.parentSubmissionId) {
      const parent = this.store.getSubmission(submission.parentSubmissionId);
      if (!parent) throw new PullRequestDraftError("The action's reviewed pull request draft could not be recovered.");
      return { value: draftForSnapshot(this.reviewed(run, binding, parent)) };
    }
    if (!this.needsDraftCheckout(run, binding, version, submission)) {
      return { value: snapshotDraft(submission) === undefined ? undefined : draftForSnapshot(this.reviewed(run, binding, submission)) };
    }
    if (unchanged) return { value: null };
    const pinned = this.forRun(run, binding);
    const scope = session && this.scopeForBinding(session, binding);
    const anchor = this.store.activeBindingForNote(binding.noteKey);
    if (!session || !scope || !anchor || anchor.sessionId !== session.id) {
      throw new PullRequestDraftError("The workflow pull request draft has no issued repository slot.");
    }
    const draft = pinned ?? this.store.readStagedPullRequestDraft(anchor.id, scope.repoSlot);
    if (!draft?.candidate) {
      throw new PullRequestDraftStagingRequired(
        `Prepare and stage the pull request draft for ${scope.repoSlot} before review using get_pull_request_writing and stage_pull_request_draft.`,
        {
          code: PULL_REQUEST_DRAFT_MISSING_CODE,
          repoSlot: scope.repoSlot,
          repoRoot: scope.repoRoot,
          checkout: scope.checkout,
          writingDigest: draft?.writing.digest ?? null,
          priorStagedRevision: 0,
        },
      );
    }
    this.requireScope(draft, scope);
    if (!pinned) this.store.claimPullRequestDraft(anchor.id, binding.id, run.id, scope.repoSlot);
    // The raw checkpoint precedes review. A new staging proof can replace it on the same
    // reservation, but the manager must still match that proof against the new capture.
    const prior = snapshotDraft(submission) === undefined ? undefined : WorkflowContextSnapshotSchema.safeParse(submission.context).data?.evidence;
    const replacesCheckoutCheckpoint = !!prior && !candidateMatchesCheckout(draft.candidateCheckout, prior);
    return { checkout: draft.candidateCheckout, replacesCheckoutCheckpoint,
      stagedRevision: draft.stagedRevision ?? 0,
      ...(draft.contestations?.length ? { contestations: draft.contestations } : {}),
      value: { repoSlot: scope.repoSlot, repoRoot: scope.repoRoot, checkout: scope.checkout,
      writing: draft.writing, candidate: draft.candidate } };
  }

  /** Whether the owning session staged or restaged a matching draft after a capture refusal. */
  async draftRepairReady(
    run: Pick<WorkflowRun, "id">,
    binding: WorkflowBinding,
    session: Session,
    failure: { code?: unknown; repoSlot?: unknown; priorStagedRevision?: unknown },
  ): Promise<{ revision: number } | null> {
    try {
      const scope = this.scopeForBinding(session, binding);
      const anchor = this.store.activeBindingForNote(binding.noteKey);
      if (!scope || !anchor || anchor.sessionId !== session.id) return null;
      if (typeof failure.repoSlot === "string" && failure.repoSlot !== scope.repoSlot) return null;
      const pinned = this.store.readRunPullRequestDraft(binding.id, run.id);
      const draft = pinned ?? this.store.readStagedPullRequestDraft(anchor.id, scope.repoSlot);
      if (!draft?.candidate || !draft.candidateCheckout) return null;
      if (draft.episode !== scope.episode || draft.repoSlot !== scope.repoSlot
        || draft.repoRoot !== scope.repoRoot || draft.checkout !== scope.checkout) {
        return null;
      }
      const revision = draft.stagedRevision ?? 1;
      if (failure.code === PULL_REQUEST_DRAFT_STALE_CHECKOUT_CODE) {
        const prior = typeof failure.priorStagedRevision === "number" ? failure.priorStagedRevision : 0;
        if ((draft.stagedRevision ?? 0) <= prior) return null;
      }
      const liveCheckout = await this.captureCandidateCheckout(scope.checkout);
      if (liveCheckout.headOid !== draft.candidateCheckout.headOid
        || liveCheckout.treeOid !== draft.candidateCheckout.treeOid) {
        return null;
      }
      return { revision };
    } catch {
      return null;
    }
  }

  /** Read any already-pinned or staged writing digest for a repair packet without mutating state. */
  draftWritingDigestForRepair(
    run: Pick<WorkflowRun, "id">,
    binding: WorkflowBinding,
    session: Session | null,
    repoSlot: string,
  ): string | null {
    try {
      const pinned = this.store.readRunPullRequestDraft(binding.id, run.id);
      if (pinned) return pinned.writing.digest;
      if (!session) return null;
      const anchor = this.store.activeBindingForNote(binding.noteKey);
      if (!anchor || anchor.sessionId !== session.id) return null;
      const scope = this.scopeForBinding(session, binding);
      if (!scope || scope.repoSlot !== repoSlot) return null;
      const staged = this.store.readStagedPullRequestDraft(anchor.id, scope.repoSlot);
      if (!staged || staged.episode !== scope.episode || staged.repoRoot !== scope.repoRoot
        || staged.checkout !== scope.checkout) return null;
      return staged.writing.digest;
    } catch {
      return null;
    }
  }

  /** The mutable staging row establishes the source identity. Only the submission supplies the candidate. */
  reviewed(run: WorkflowRun, binding: WorkflowBinding, submission: WorkflowSubmission): ReviewedPullRequest {
    const value = snapshotDraft(submission);
    if (value === undefined && !WorkflowContextSnapshotSchema.safeParse(submission.context).success) {
      throw new PullRequestDraftError("The legacy pull request review could not be recovered. Start a fresh review.");
    }
    return this.reviewedState(run, binding, value);
  }

  validateCaptureDraft(run: WorkflowRun, binding: WorkflowBinding, { value, checkout, stagedRevision }: PullRequestDraftCapture,
    evidence: WorkflowContextSnapshot["evidence"]): PullRequestDraft | null | undefined {
    if (value === undefined) return undefined;
    if (checkout && !candidateMatchesCheckout(checkout, evidence)) {
      if (value && typeof value === "object") {
        throw new PullRequestDraftStagingRequired(
          "The pull request draft was not staged for this checkout state. Restage or reaffirm it using the same writing instructions before review.",
          {
            code: PULL_REQUEST_DRAFT_STALE_CHECKOUT_CODE,
            repoSlot: value.repoSlot,
            repoRoot: value.repoRoot,
            checkout: value.checkout,
            writingDigest: value.writing.digest,
            priorStagedRevision: stagedRevision ?? 0,
          },
        );
      }
      throw requireCandidateRestaging();
    }
    return draftForSnapshot(this.reviewedState(run, binding, value)) ?? null;
  }

  private reviewedState(run: WorkflowRun, binding: WorkflowBinding, value: unknown): ReviewedPullRequest {
    const pinned = this.forRun(run, binding);
    if (!pinned && value === undefined) return { kind: "legacy" };
    if (value === null) return { kind: "unchanged" };
    const parsed = PullRequestDraftSchema.safeParse(value);
    if (!pinned || !parsed.success) {
      throw new PullRequestDraftError("The reviewed pull request draft is missing or unreadable. Capture a fresh review.");
    }
    const draft = parsed.data;
    if (draft.writing.digest !== writingDigest(draft.writing.markdown)
      || JSON.stringify(draft.writing) !== JSON.stringify(pinned.writing)
      || draft.repoRoot !== pinned.repoRoot || draft.checkout !== pinned.checkout || draft.repoSlot !== pinned.repoSlot) {
      throw new PullRequestDraftError("The reviewed draft does not match this run's writing pin. Capture a fresh review.");
    }
    return { kind: "reviewed", draft };
  }
}

async function checkoutMatchesReviewedHead(checkout: string, evidence: WorkflowContextSnapshot["evidence"], head: string): Promise<boolean> {
  const tree = workflowPublicationTree(evidence);
  if (tree) return await resolveCommitTree(checkout, head).catch(() => null) === tree;
  const reviewedHead = capturedHead(evidence);
  return !!reviewedHead && !workflowHasUnpublishedChanges(evidence)
    && await resolveCapturedCommit(checkout, reviewedHead).catch(() => null) === head;
}

function candidateMatchesCheckout({ headOid, treeOid }: PullRequestCandidateCheckout, evidence: WorkflowContextSnapshot["evidence"]): boolean {
  const head = capturedHead(evidence);
  const matchesHead = head === headOid || (evidence.headOid === undefined && !!head && !!headOid
    && (headOid.startsWith(head) || head.startsWith(headOid)));
  return matchesHead && treeOid === evidence.contentTreeOid;
}
