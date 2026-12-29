import { workflowHasUnpublishedChanges, workflowPublicationTree } from "@shared/workflow-publication.ts";
import type { UnchangedRepositoryProof } from "./unchanged-repository.ts";
import type { ReviewedPullRequest } from "./pull-request-writing.ts";
import { realpathSync } from "node:fs";
import {
  SESSION_ACTION_COMPLETION_CAPABILITIES,
  SESSION_ACTION_COMPLETION_KINDS,
} from "@shared/workflow.ts";
import type {
  SessionActionCompletionCapability,
  SessionActionBlockCode,
  SessionActionCompletionDecision,
  SessionActionCompletionKind,
  SessionActionContinuationExpectation,
  SessionActionSnapshot,
  SessionActionWarning,
  WorkflowContextSnapshot,
} from "@shared/workflow.ts";
import type { Session } from "@shared/types.ts";

/**
 * What the generic observer has already PROVEN by the time an adapter is asked.
 *
 * Every field here is evidence, not a guess: the packet was confirmed sent, something newer
 * than the send anchor proved the session read it, and the session has since been settled
 * idle without a question outstanding. An adapter's job is to decide whether that is enough
 * for the proof its completion kind promises - never to re-derive the turn boundary.
 */
export interface SessionActionAdapterContext {
  snapshot: SessionActionSnapshot;
  session: Session;
  /** Transcript bytes at confirmed send, or null when this harness exposes no transcript. */
  anchorTranscriptBytes: number | null;
  deliveredAt: number;
  pickedUpAt: number;
  /** This pass's settled observation, shared by every adapter. */
  settledAt: number;
  /** Pull Request only: the first settled observation in its current no-change proof retry. */
  proofRetryStartedAt?: number;
  now: number;
  /**
   * The bound checkout's own facts, or null when they could not be read this pass.
   *
   * Supplied rather than fetched, so an adapter stays a pure decision over stated evidence
   * and every git call lives where the rest of them do. Null is "we could not look", which
   * adapters must treat as unavailable proof, never as proof that no work exists.
   */
  repository: SessionActionRepositoryFacts | null;
  /**
   * Every pull request Mission Control has ADOPTED, as the ledger currently records it.
   *
   * The adapter reads local state. The workflow manager can write a verified adoption
   * during discovery or recheck, and the Inspector records observations of adopted PRs.
   */
  adoptedPullRequests: readonly SessionActionAdoptedPullRequest[];
  /**
   * The head a continuation segment has ALREADY captured, or null when none has been.
   *
   * Present only on the re-check after a capture whose expectation was not met, and it is
   * what makes that re-check converge. The captured evidence is immutable, so re-deciding
   * against whatever the checkout has moved on to since would set an expectation the child
   * can never satisfy, and the action would wait forever while the head kept moving. Asked
   * this way, the question becomes "has the pull request caught up with what we captured",
   * which a push can answer.
   */
  capturedHeadOid: string | null;
  /** Fresh positive proof from the bound checkout, never an agent assertion. */
  unchangedRepository?: UnchangedRepositoryProof | null;
  /** Bounded daemon diagnostic when absence proof could not be read, rather than changed work. */
  unchangedRepositoryProblem?: string | null;
  /** Content identity captured on the parent submission that received the accepted verdict. */
  acceptedContentTreeOid?: string | null;
}

export type SessionActionCaptureValidation =
  | { kind: "waiting"; detail: string }
  | { kind: "blocked"; code: SessionActionBlockCode; detail: string }
  | { kind: "warning"; warning: SessionActionWarning }
  | null;

/** What the bound session's checkout says about itself, resolved before the adapter runs. */
export interface SessionActionRepositoryFacts {
  /**
   * Which REPOSITORY this checkout belongs to - git's common directory, not the working tree.
   *
   * Mission Control dispatches agents into linked worktrees, so a bound session's toplevel is a
   * per-session path while the pull request it opens is adopted against the repository that
   * worktree was cut from. Comparing toplevels made those look like different repositories for
   * every dispatched session, and a `pull_request` action could then never complete.
   */
  repositoryId: string;
  /** The working tree's own toplevel. Diagnostics only; never the identity being compared. */
  root: string;
  /** The checked-out branch, or null on a detached HEAD. */
  branch: string | null;
  /** HEAD as a FULL object id, or null on an unborn branch. Never an abbreviation. */
  headOid: string | null;
  /**
   * When HEAD was committed, in epoch milliseconds, or null when there is no commit.
   *
   * The only fact here that is about TIME rather than identity, and `repo_commit` is why: an
   * adapter asked "did a commit land during this turn" has an object id and no baseline to
   * compare it against, because nothing durable records the head at delivery. An instant does
   * not need one.
   */
  headCommittedAt: number | null;
}

/**
 * One row of the adoption ledger, narrowed to what a completion proof may consider.
 *
 * Deliberately smaller than `InspectorPr`. Review rounds, backoff ladders, failure kinds and
 * merge blocks are the Inspector's business; an adapter that could read them would start
 * making decisions about a review it does not own.
 */
export interface SessionActionAdoptedPullRequest {
  /** `owner/repo#number`. */
  key: string;
  url: string;
  number: number;
  /**
   * Which REPOSITORY it was adopted against, in the same spelling as
   * `SessionActionRepositoryFacts.repositoryId` - git's common directory, resolved.
   *
   * The ledger stores the repository ROOT a session was reached by, and that is not comparable
   * to the bound checkout as written. Two things make them differ, and both are the ordinary
   * case rather than an edge one: a dispatched session works in a linked worktree whose
   * toplevel is its own path, and a checkout behind a symlink - every `/tmp` and
   * `/var/folders` path on macOS - is spelled differently by git than by the process that
   * recorded it. Normalising both sides to the resolved common directory is what makes a
   * correct pull request compare as belonging to this repository.
   *
   * Null is UNKNOWN and is neither a match nor a mismatch. Adoption still completes the action;
   * the missing comparison value is retained as a warning.
   */
  repositoryRoot: string | null;
  /** The branch the pull request is opened FROM, or null until the first poll. */
  branch: string | null;
  /** The remote head the last poll SAW, as a full object id, or null until the first poll. */
  observedHeadOid: string | null;
  /** Resolved tree of a historical merged head, supplied by the manager. */
  mergedContentTreeOid?: string | null;
  /** What that poll saw the pull request's state to be, or null until the first poll. */
  observedState: "OPEN" | "CLOSED" | "MERGED" | null;
  /** When that poll happened, or null until the first one. */
  observedAt: number | null;
  /**
   * The session that opened it, or null - a pull request outlives the session, deliberately.
   *
   * Read for ONE purpose: telling "this turn produced no pull request" apart from "this turn
   * produced one somewhere else". It is never part of the positive proof - see
   * `matchesActionWork` for why an earlier session's pull request on this branch is still
   * this branch's pull request.
   */
  sessionId: string | null;
  /** When Mission Control adopted it. Bounds a mismatch to THIS action's turn. */
  adoptedAt: number;
  /**
   * The checkout the creating session was working in when it was adopted, as recorded, or
   * null when the ledger holds none. Optional so a row built without it reads as "not
   * recorded". Only the earlier-adoption arm of the Pull Request completion reads it.
   */
  checkout?: string | null;
}

/**
 * What a capture has to be checked against, with the abbreviation already resolved.
 *
 * `context.evidence.headSha` is `git rev-parse --short HEAD` and a pull request's head is a
 * full object id, so the two are not comparable as written. Resolving the abbreviation is a
 * git question, and the answer is handed in here for the same reason `repository` is: the
 * adapter decides, and the manager is what talks to git.
 */
export interface SessionActionCaptureFacts {
  context: WorkflowContextSnapshot;
  /**
   * The captured head as a full object id, or null when the abbreviation could not be
   * resolved to exactly one commit in this repository.
   */
  capturedHeadOid: string | null;
  /** Tree of the captured commit, which is also the proven remote pull request head. */
  capturedCommitTreeOid?: string | null;
}

/**
 * One server-owned completion adapter.
 *
 * Server-owned and closed on purpose: a completion kind selects a PROOF, and a proof that an
 * operator could author would be a promise nothing keeps. The registry is keyed by the
 * append-only shared ids, so a published version always resolves to the adapter it named -
 * or to an explicit refusal, never to a substitute.
 */
export interface SessionActionAdapter extends SessionActionCompletionCapability {
  /**
   * Whether this snapshot is executable by this adapter at all, or one sentence saying why
   * not. Checked before a packet is prepared, so a version that cannot run refuses before
   * anything is typed rather than after.
   */
  validateSnapshot(snapshot: SessionActionSnapshot): string | null;
  /** The durable proof this adapter requires once the turn has settled. */
  decide(context: SessionActionAdapterContext): SessionActionCompletionDecision;
  /**
   * What the continuation capture must still be true of. Re-validated against the captured
   * context, which may happen after a daemon restart, so it is stated rather than implied.
   */
  validateCapture(
    expectation: SessionActionContinuationExpectation,
    capture: SessionActionCaptureFacts,
  ): SessionActionCaptureValidation;
}

/**
 * The completion this build proves after a verified pickup and a settled turn, and nothing
 * more.
 *
 * "Nothing more" is the contract, not a shortcut: this adapter is what an operator selects
 * when the instruction's effect is the turn itself - a refactor, a cleanup, a note written
 * into the conversation. The generic observer has already done the hard part, so the honest
 * answer here is `complete` with no further expectation of the repository. An action may
 * legitimately change no local file at all, which is why continuation capture allows
 * unchanged evidence.
 */
const sessionTurn: SessionActionAdapter = {
  ...SESSION_ACTION_COMPLETION_CAPABILITIES.session_turn,
  validateSnapshot: () => null,
  decide: () => ({ kind: "complete", continuationExpectation: { kind: "none" } }),
  validateCapture: (expectation) =>
    expectation.kind === "none"
      ? null
      : {
          kind: "blocked",
          code: "capture_failed",
          detail: "A session turn action does not constrain the continuation capture",
        },
};

/**
 * Whether an adapter's decision can change without the session doing anything more.
 *
 * The observer sweeps every waiting attempt on a timer, but a `pull_request` action settles
 * long before its proof arrives - the poller looks every ninety seconds - so it also has to
 * be woken when the adoption ledger moves. This says which attempts that wakeup is for, so
 * an inspection update does not re-sweep every action in the fleet.
 */
export function completionWatchesPullRequests(kind: SessionActionCompletionKind): boolean {
  return kind === "pull_request";
}

export function acknowledgesUnchangedCheckout(kind: SessionActionCompletionKind | undefined, review?: ReviewedPullRequest): boolean {
  return kind === "pull_request" && review?.kind === "unchanged";
}

/**
 * Whether one adopted row is a pull request for THIS work.
 *
 * Three facts, and each one closes a way the wrong pull request could be adopted as proof:
 *
 *  - the same repository root, so a session that has several checkouts open cannot satisfy
 *    one repository's action with another repository's pull request;
 *  - the checkout's own branch, or this session as its opener, so a pull request somebody else
 *    has at this commit - a stacked branch, a release branch - is not mistaken for this work.
 *    The session's own pull request needs no branch match: it may have pushed a detached HEAD
 *    to a branch it named, or renamed its branch, and the commit still identifies the work;
 *  - the exact head object id, which is what makes the whole thing a proof rather than a
 *    guess. A commit id is not something a session can be mistaken about.
 *
 * On this branch the row's `sessionId` is deliberately NOT required to be the bound session. Adoption is
 * already Mission Control's own record of "we opened this", and the plan's already-open case
 * is exactly a pull request some earlier session opened for this branch: refusing it would
 * mean opening a second pull request for work that already has one.
 */
function matchesActionWork(
  pr: SessionActionAdoptedPullRequest,
  repository: SessionActionRepositoryFacts,
  sessionId: string,
  headOid: string,
): boolean {
  return pr.repositoryRoot === repository.repositoryId
    && pr.observedHeadOid === headOid
    && (pr.sessionId === sessionId || belongsToBranch(pr, repository.repositoryId, repository.branch));
}

/** Whether an adopted row is on this branch at all, whatever its head has reached. */
function belongsToBranch(
  pr: SessionActionAdoptedPullRequest,
  repositoryId: string,
  branch: string | null,
): boolean {
  return branch !== null && pr.repositoryRoot === repositoryId && pr.branch === branch;
}

/**
 * Whether this action's own turn is what produced a pull request.
 *
 * Both halves are load-bearing, and they are what make a mismatch a FACT rather than an
 * inference from absence. The bound session is the only one this action typed into, and the
 * delivery instant is what separates the pull request this turn opened from one the same
 * session opened for earlier work - which is still on the branch it belonged to and is not
 * evidence of anything going wrong here.
 *
 * A row whose session link is null fails it, and that is the right way round: an adoption
 * nobody can attribute must not be reported to an operator as their session's mistake.
 */
function openedByThisTurn(
  pr: SessionActionAdoptedPullRequest,
  sessionId: string,
  deliveredAt: number,
): boolean {
  return pr.sessionId === sessionId && pr.adoptedAt >= deliveredAt;
}

/** A path as git and the filesystem would spell it, or the input when it cannot be resolved. */
function resolvedPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * An open pull request this same session adopted BEFORE the instruction was delivered, and
 * that nothing observed contradicts.
 *
 * Adoption proves the session opened it; the Inspector poller is what would later record its
 * branch and state, and it does not run while the Inspector is disabled. Without this arm a
 * session that correctly found its existing pull request and opened no duplicate would wait
 * forever. Every comparison here is "known and different disqualifies, unknown does not".
 *
 * `looseCheckout` is true when the ledger recorded no checkout to compare, which the warning
 * then says plainly.
 */
function earlierAdoption(
  pr: SessionActionAdoptedPullRequest,
  sessionId: string,
  repository: SessionActionRepositoryFacts,
  sessionCwd: string | null,
): { matches: boolean; looseCheckout: boolean } {
  const no = { matches: false, looseCheckout: false };
  if (pr.sessionId !== sessionId) return no;
  if (pr.repositoryRoot === null || pr.repositoryRoot !== repository.repositoryId) return no;
  if (pr.observedState !== null && pr.observedState !== "OPEN") return no;
  if (pr.branch !== null && pr.branch !== repository.branch) return no;
  if (!pr.checkout) return { matches: true, looseCheckout: true };
  const recorded = resolvedPath(pr.checkout);
  const candidates = [repository.root, sessionCwd].filter((p): p is string => !!p);
  return {
    matches: candidates.some((candidate) => resolvedPath(candidate) === recorded),
    looseCheckout: false,
  };
}

function pullRequestExpectation(
  pr: SessionActionAdoptedPullRequest,
  acceptedContentTreeOid: string | null | undefined,
): Extract<SessionActionContinuationExpectation, { kind: "pull_request" }> {
  return {
    kind: "pull_request",
    pullRequestKey: pr.key,
    pullRequestUrl: pr.url,
    pullRequestNumber: pr.number,
    repositoryRoot: pr.repositoryRoot,
    branch: pr.branch,
    expectedHeadOid: pr.observedHeadOid,
    acceptedContentTreeOid,
    observedAt: pr.observedAt ?? pr.adoptedAt,
  };
}

function pushedRefMismatch(pr: SessionActionAdoptedPullRequest, target: string): string {
  return `The pull request was opened, but its pushed ref ${pr.observedHeadOid?.slice(0, 12) ?? "is unknown"} `
    + `did not match the checked ref ${target.slice(0, 12)}. The workflow continued; run it `
    + "again to review the published ref.";
}

function pullRequestWarning(detail: string): SessionActionWarning {
  return { code: "pull_request_review_mismatch", detail };
}

function completePullRequest(
  pr: SessionActionAdoptedPullRequest,
  context: SessionActionAdapterContext,
  warning: string | null,
): SessionActionCompletionDecision {
  const continuationExpectation = pullRequestExpectation(
    pr,
    context.acceptedContentTreeOid,
  );
  const missing = [
    pr.repositoryRoot ? null : "repository",
    pr.branch ? null : "branch",
    pr.observedHeadOid ? null : "pushed ref",
    pr.observedState ? null : "pull-request state",
  ].filter((part): part is string => part !== null);
  const details = [
    warning,
    missing.length > 0
      ? `The pull request was opened and adopted, but its ${missing.join(", ")} ${
        missing.length === 1 ? "was" : "were"
      } not available for comparison. The workflow continued; run it again to review the published ref.`
      : null,
  ].filter((detail): detail is string => detail !== null);
  return {
    kind: "complete",
    continuationExpectation,
    ...(details.length > 0 ? { warnings: details.map(pullRequestWarning) } : {}),
  };
}

/** A settled turn must not hold sibling feedback indefinitely on unverifiable no-change proof. */
function unprovenPullRequest(context: SessionActionAdapterContext): SessionActionCompletionDecision {
  const missingAcceptedTree = context.unchangedRepository && !context.acceptedContentTreeOid
    ? "The accepted content tree is missing from the reviewed submission." : null;
  const readProblem = context.unchangedRepositoryProblem
    ?? (!context.repository ? "The bound repository could not be read." : null)
    ?? (!context.repository?.headOid ? "The checkout HEAD could not be verified." : null);
  const problem = missingAcceptedTree ?? readProblem
    ?? (context.unchangedRepository ? "The clean checkout does not match the accepted or captured content." : null);
  // Every failed no-change proof gets time for adoption to arrive after the agent settles,
  // including a checkout returned to main. The manager preserves the first such sweep.
  if (problem && context.now - (context.proofRetryStartedAt ?? context.now) < 60_000) {
    return { kind: "waiting", reason: "awaiting_proof" };
  }
  return problem
    ? { kind: "blocked", code: "expectation_unmet",
      detail: `${problem} No pull request was adopted. Restore the missing proof or publish the work, then resubmit with fresh evidence.` }
    : { kind: "waiting", reason: "awaiting_pull_request" };
}

/**
 * The completion that proves publication or a clean repository with nothing to publish.
 * Comparisons after a real adoption remain advisory.
 *
 * The generic observer has already proven the turn ran and settled. That is the easy half and
 * it is emphatically not the guarantee: an agent can finish a turn having said it opened a pull
 * request and not. Work requiring publication still needs durable adoption. Once an observed adoption
 * exists, repository, branch, head, state, and reviewed-tree disagreements are warnings rather
 * than reasons to stop the graph. The PR exists, downstream stages can inspect it, and a person
 * can choose to rerun the workflow against the published ref.
 *
 * What it never does:
 *
 *  - read `Session.prUrl`. It is a live convenience that disappears across an SDK restart and
 *    proves nothing about what is on the remote;
 *  - talk to GitHub. The manager can verify a branch-poll result and adopt it, and the
 *    Inspector updates adopted rows. The adapter reads the resulting ledger;
 *  - infer success from the agent's own account of what it did.
 */
const pullRequest: SessionActionAdapter = {
  ...SESSION_ACTION_COMPLETION_CAPABILITIES.pull_request,
  // Any snapshot is executable. The required skill is checked by the generic delivery path,
  // twice, and demanding a particular skill id here would be a second source of truth about
  // what the action needs - one that a duplicated-and-customized action would fail for a
  // reason that has nothing to do with whether its pull request can be proven.
  validateSnapshot: () => null,

  decide: (context) => {
    // An old merge is proof only when it covers the reviewed content. Do not let it
    // enter the ordinary adoption fallback, which intentionally treats freshness as advisory.
    const historicalMerges = context.adoptedPullRequests.filter(pr =>
      pr.observedState === "MERGED" && pr.adoptedAt < context.deliveredAt
      && (pr.observedAt === null || pr.observedAt < context.deliveredAt));
    const repository = context.repository;
    if (repository && context.acceptedContentTreeOid) {
      const published = historicalMerges.filter(pr =>
        belongsToBranch(pr, repository.repositoryId, repository.branch)
        && pr.mergedContentTreeOid === context.acceptedContentTreeOid);
      const chosen = published.sort((a, b) => a.number - b.number)[0];
      if (chosen) return {
        kind: "complete",
        continuationExpectation: {
          ...pullRequestExpectation(chosen, context.acceptedContentTreeOid),
          mergedContentTreeOid: chosen.mergedContentTreeOid,
        },
        warnings: [pullRequestWarning(`Already published through merged pull request ${chosen.url}. Its published tree matches the reviewed content; no new pull request is needed.`)],
      };
    }
    context = { ...context, adoptedPullRequests: context.adoptedPullRequests.filter(pr => !historicalMerges.includes(pr)) };
    const unchanged = context.unchangedRepository;
    if (repository && unchanged && unchanged.headOid === repository.headOid
      && (!context.capturedHeadOid || context.capturedHeadOid === unchanged.headOid)
      && context.acceptedContentTreeOid === unchanged.treeOid
      && !context.adoptedPullRequests.some(pr =>
        belongsToBranch(pr, repository.repositoryId, repository.branch)
        || earlierAdoption(pr, context.session.id, repository, context.session.cwd ?? null).matches
        || (openedByThisTurn(pr, context.session.id, context.deliveredAt)
          && (pr.repositoryRoot === null || pr.repositoryRoot === repository.repositoryId)))) {
      return { kind: "complete", continuationExpectation: { kind: "no_change", ...unchanged } };
    }
    const openedThisTurn = context.adoptedPullRequests.filter(
      (pr) => openedByThisTurn(pr, context.session.id, context.deliveredAt),
    );
    const adoptedThisTurn = openedThisTurn.length > 0
      ? openedThisTurn.reduce((best, pr) => (pr.number < best.number ? pr : best))
      : null;
    // Adoption, not checkout comparison data, is the completion boundary. If the checkout is
    // unavailable after this turn opened a PR, preserve that diagnostic and continue.
    if (!repository) {
      if (adoptedThisTurn) {
        return completePullRequest(
          adoptedThisTurn,
          context,
          "The pull request was opened, but the checked repository could not be read for comparison. The workflow continued; run it again to review the published ref.",
        );
      }
      return unprovenPullRequest(context);
    }
    // The head a capture already fixed wins over whatever the checkout has moved on to. See
    // `capturedHeadOid`: re-deciding against a moving HEAD never converges.
    const target = context.capturedHeadOid ?? repository.headOid;
    if (!target) {
      if (adoptedThisTurn) {
        return completePullRequest(
          adoptedThisTurn,
          context,
          "The pull request was opened, but the checked ref could not be read for comparison. The workflow continued; run it again to review the published ref.",
        );
      }
      return unprovenPullRequest(context);
    }

    const onBranch = context.adoptedPullRequests.filter(
      (pr) => belongsToBranch(pr, repository.repositoryId, repository.branch),
    );
    const matching = context.adoptedPullRequests.filter(
      (pr) => matchesActionWork(pr, repository, context.session.id, target),
    );
    const open = matching.filter((pr) => pr.observedState === "OPEN");
    if (open.length > 0) {
      // Deterministic when a branch somehow carries two matching open pull requests: the
      // lowest number is the one that was opened first, and the one an operator would call
      // "the" pull request for this branch.
      const chosen = open.reduce((best, pr) => (pr.number < best.number ? pr : best));
      return completePullRequest(chosen, context, null);
    }
    // The PR was opened successfully. A later close or merge changes what Inspector can do,
    // but it does not rewrite that completed publication action into a failure.
    if (matching.length > 0) {
      const chosen = matching.reduce((best, pr) => (pr.number < best.number ? pr : best));
      return completePullRequest(
        chosen,
        context,
        chosen.observedState === null
          ? `${chosen.url} was opened for the reviewed ref, but its current state has not been observed. The workflow continued; run it again if the published state needs a fresh review.`
          : `${chosen.url} was opened for the reviewed ref, but it is now ${
            chosen.observedState === "MERGED" ? "merged" : "closed"
          }. The workflow continued; run it again if the published state needs a fresh review.`,
      );
    }
    // The PR exists on the intended branch, but the pushed ref differs from the one the action
    // observed locally. Preserve the disagreement and advance so Inspector and later stages get
    // their turn.
    const openOnBranch = onBranch.filter((pr) => pr.observedState === "OPEN");
    if (openOnBranch.length > 0) {
      const chosen = openOnBranch.reduce((best, pr) => (pr.number < best.number ? pr : best));
      return completePullRequest(
        chosen,
        context,
        pushedRefMismatch(chosen, target),
      );
    }
    // Nothing on this branch. Before reporting that as "no pull request yet", ask whether this
    // turn opened one SOMEWHERE ELSE, because those two states look identical from here and
    // are opposite problems: one is waiting for work that has not finished, the other is work
    // that finished and landed off target. Reported as a wait rather than a block because a
    // later adoption can still put the right pull request on this branch - a block would end
    // the run for a turn that opened a stray pull request first and the right one second.
    const strays = openedThisTurn;
    // Repository first: a pull request in another repository is the larger mistake, and a
    // commit comparison across two repositories would be meaningless anyway.
    //
    // Both mismatch tests demand a KNOWN value that DIFFERS, never merely one that fails to
    // match. A row the poller has not reached yet carries null comparison values; the final
    // adoption arm completes it with an availability warning rather than inventing a mismatch.
    const wrongRepository = strays.find(
      (pr) => pr.repositoryRoot !== null && pr.repositoryRoot !== repository.repositoryId,
    );
    if (wrongRepository) {
      return completePullRequest(
        wrongRepository,
        context,
        `The pull request was opened, but it belongs to a different repository than the one `
          + "this workflow checked. The workflow continued; run it again against the published ref.",
      );
    }
    const otherRef = strays.find((pr) => pr.observedHeadOid !== null && pr.observedHeadOid !== target);
    if (otherRef) return completePullRequest(otherRef, context, pushedRefMismatch(otherRef, target));
    // A freshly adopted row may not have any comparison metadata yet. The adoption itself is
    // still durable proof that this turn opened a PR, so complete with the generated metadata
    // warning rather than waiting for an optional provider poll.
    if (adoptedThisTurn) return completePullRequest(adoptedThisTurn, context, null);
    // An open pull request this session adopted earlier, which the Inspector has not
    // observed (it is disabled, or has not polled yet). Same session, same repository, and
    // nothing known contradicts it, so adopt it rather than wait for a second one.
    const earlier = context.adoptedPullRequests
      .map((pr) => ({ pr, verdict: earlierAdoption(pr, context.session.id, repository, context.session.cwd ?? null) }))
      .filter((entry) => entry.verdict.matches);
    if (earlier.length > 0) {
      const { pr: chosen, verdict } = earlier.reduce(
        (best, entry) => (entry.pr.number < best.pr.number ? entry : best),
      );
      return completePullRequest(
        chosen,
        context,
        `${chosen.url} was opened by this session before this action, and its branch and state `
          + "were not available for comparison"
          + (verdict.looseCheckout ? ", and no checkout was recorded to match against this one" : "")
          + ". The workflow continued; run it again to review the published ref.",
      );
    }
    // No pull request was adopted for this turn or identified on the checked branch.
    return unprovenPullRequest(context);
  },

  validateCapture: (expectation, capture) => {
    if (expectation.kind === "no_change") {
      const capturedTree = workflowPublicationTree(capture.context.evidence);
      if (!capturedTree) {
        return { kind: "blocked", code: "capture_failed",
          detail: "The continuation's publication tree could not be read to verify the unchanged repository. Capture fresh evidence and resubmit the workflow." };
      }
      if (!capture.capturedHeadOid) {
        return { kind: "blocked", code: "capture_failed",
          detail: "The continuation's HEAD could not be read to verify the unchanged repository. Capture fresh evidence and resubmit the workflow." };
      }
      if (capture.capturedHeadOid !== expectation.headOid
        || capturedTree !== expectation.treeOid
        || capture.context.evidence.workingTreeDirty) {
        return { kind: "blocked", code: "expectation_unmet",
          detail: "The repository changed after the no-change proof. Capture fresh evidence and resubmit the workflow." };
      }
      return null;
    }
    if (expectation.kind !== "pull_request") {
      return {
        kind: "blocked",
        code: "capture_failed",
        detail: "A pull request action requires a pull request continuation expectation",
      };
    }
    if (expectation.mergedContentTreeOid) {
      const capturedTree = workflowPublicationTree(capture.context.evidence);
      if (!capturedTree) {
        return { kind: "blocked", code: "capture_failed",
          detail: `The continuation's publication tree could not be read to verify merged pull request ${expectation.pullRequestUrl}. Capture fresh evidence and resubmit the workflow.` };
      }
      if (expectation.mergedContentTreeOid !== expectation.acceptedContentTreeOid
        || capturedTree !== expectation.mergedContentTreeOid
        || workflowHasUnpublishedChanges(capture.context.evidence)) {
        return { kind: "blocked", code: "published_content_changed",
          detail: `The merged pull request ${expectation.pullRequestUrl} does not cover the continuation's content. Publish the remaining work and resubmit the workflow.` };
      }
      return null;
    }
    if (!capture.capturedHeadOid) {
      return {
        kind: "warning",
        warning: pullRequestWarning(
          "The pull request was opened, but the checked ref could not be identified for comparison. "
            + "The workflow continued; run it again to review the published ref.",
        ),
      };
    }
    // The PR action owns publication, not review freshness. A ref disagreement remains visible
    // but cannot prevent the continuation from reaching Inspector or later stages.
    if (!expectation.expectedHeadOid) {
      // The completion decision already recorded that provider metadata was unavailable.
      // There is no second comparison result to add at capture time.
      return null;
    }
    if (capture.capturedHeadOid !== expectation.expectedHeadOid) {
      return {
        kind: "warning",
        warning: pullRequestWarning(
          `The pull request was opened, but its pushed ref ${expectation.expectedHeadOid.slice(0, 12)} `
            + `did not match the checked ref ${capture.capturedHeadOid.slice(0, 12)}. The workflow `
            + "continued; run it again to review the published ref.",
        ),
      };
    }
    if (!expectation.acceptedContentTreeOid) {
      return {
        kind: "warning",
        warning: pullRequestWarning(
          "The pull request was opened, but the prior review has no content-tree proof to compare. "
            + "The workflow continued; run it again to review the published ref.",
        ),
      };
    }
    if (!capture.capturedCommitTreeOid) {
      return {
        kind: "warning",
        warning: pullRequestWarning(
          `The pull request was opened, but the content tree published at ${expectation.pullRequestUrl} `
            + "could not be compared with the prior review. The workflow continued; run it again "
            + "to review the published ref.",
        ),
      };
    }
    if (capture.capturedCommitTreeOid !== (expectation.openingChanges?.openingTreeOid ?? expectation.acceptedContentTreeOid)) {
      return {
        kind: "warning",
        warning: pullRequestWarning(
          `The pull request was opened, but its published content ${capture.capturedCommitTreeOid.slice(0, 12)} `
            + `did not match the checked content ${expectation.acceptedContentTreeOid.slice(0, 12)}. `
            + "The workflow continued; run it again to review the published ref.",
        ),
      };
    }
    return null;
  },
};

/**
 * The completion that requires a COMMIT in the bound checkout, made during this turn.
 *
 * The proof an instruction whose whole product is a commit needs, and the retro is the first
 * of them: a retrospective that proposes three memories, is approved, and then fails to write
 * the files has settled a turn and produced nothing. `session_turn` would call that finished.
 *
 * What "during this turn" rests on, and why it is a time rather than an id: an object id can
 * only prove a commit landed by being compared against the head at delivery, and nothing
 * durable records that. The delivery ledger stores a transcript offset, not a head, so a
 * restart between delivery and settle would leave the comparison with no baseline - and a
 * null baseline reads as "the head advanced" for every action, which is not a proof, it is
 * `session_turn` wearing a different label. HEAD's committer time needs no baseline, survives
 * a restart because it is a fact about the repository rather than about this process, and is
 * exactly the question being asked.
 *
 * Anchored on PICKUP rather than delivery. Pickup is the moment the generic observer PROVED
 * the session read the packet; the window between send and pickup can be minutes if the
 * session was mid-turn on something else, and a commit made in that window belongs to that
 * other work.
 *
 * What it never does:
 *
 *  - inspect WHICH paths the commit touched. Whether the right files changed is a review
 *    question, and the commit is on a branch a human reads. An adapter that judged content
 *    would be a second, weaker reviewer whose verdict nobody sees;
 *  - complete on a dirty working tree, an added file, or a staged change. Uncommitted work
 *    disappears with the worktree, and every consumer downstream reads commits;
 *  - block. A commit that has not happened yet is indistinguishable from one that never
 *    will, and the session is still there to make it. (The generic observer blocks the
 *    attempt on its own when the session goes away, before this is ever asked.)
 */
const repoCommit: SessionActionAdapter = {
  ...SESSION_ACTION_COMPLETION_CAPABILITIES.repo_commit,
  // Any snapshot is deliverable: this proof is about the checkout, not about the instruction.
  validateSnapshot: () => null,

  decide: (context) => {
    const repository = context.repository;
    // Cannot look is not an answer, exactly as for `pull_request`. A reaped worktree or a
    // failed git call is evidence about our reach, not about the session's commit.
    if (!repository) return { kind: "waiting", reason: "awaiting_proof" };
    // No commit at all (unborn branch), or a head whose commit time could not be read. Both
    // are "we have not been shown a commit", which is a wait.
    if (!repository.headOid || repository.headCommittedAt === null) {
      return { kind: "waiting", reason: "awaiting_proof" };
    }
    // Second resolution, so a commit made in the same second as pickup satisfies this. That
    // rounding is in the session's favour by at most a second, and it cannot manufacture a
    // pass: pickup is already proven to be after the packet was read.
    if (repository.headCommittedAt < context.pickedUpAt - 1000) {
      return { kind: "waiting", reason: "awaiting_proof" };
    }
    // Nothing further is expected of the repository. The commit IS the product, so a
    // continuation captures whatever the checkout says, the same way `session_turn` does.
    return { kind: "complete", continuationExpectation: { kind: "none" } };
  },

  validateCapture: (expectation) =>
    expectation.kind === "none"
      ? null
      : {
          kind: "blocked",
          code: "capture_failed",
          detail: "A repository commit action does not constrain the continuation capture",
        },
};

export const SESSION_ACTION_ADAPTERS: Record<SessionActionCompletionKind, SessionActionAdapter> = {
  session_turn: sessionTurn,
  pull_request: pullRequest,
  repo_commit: repoCommit,
};

export function sessionActionAdapter(kind: SessionActionCompletionKind): SessionActionAdapter {
  return SESSION_ACTION_ADAPTERS[kind];
}

/**
 * The build's answer for every adapter, in the append-only tuple's order.
 *
 * The one source the capability route serves and the graph validator reads, so the browser
 * never invents support: an adapter offered by a surface that the daemon then refuses is a
 * workflow an operator can publish and never run.
 */
export function sessionActionCapabilities(): SessionActionCompletionCapability[] {
  return SESSION_ACTION_COMPLETION_KINDS.map((kind) => {
    const adapter = SESSION_ACTION_ADAPTERS[kind];
    return {
      kind: adapter.kind,
      available: adapter.available,
      label: adapter.label,
      unavailableReason: adapter.unavailableReason,
    };
  });
}
