import { isOutstandingReview } from "@shared/async-input.ts";
import { EDITABLE_INTENT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { goalLine, hasOperatorHandoffHold } from "@shared/goal.ts";
import {
  INTENT_ACCEPTED_RATIONALE,
  INTENT_AUTO_APPROVED_RATIONALE,
  INTENT_KEPT_AUTOMATICALLY_RATIONALE,
  INTENT_KEPT_RATIONALE,
  INTENT_UNCHANGED_RATIONALE,
  INTENT_PROPOSAL_ACCEPT,
  INTENT_PROPOSAL_ALTERNATIVES_MAX,
  distinctIntentAlternatives,
  dropsOperatorHandoffHold,
  INTENT_PROPOSAL_DECISION,
  INTENT_PROPOSAL_KEEP,
  intentChangedNotice,
  intentKeptNotice,
  intentKeptWithGapsNotice,
  intentProposalTitle,
  isIntentProposalReview,
  sameIntentWording,
  type IntentActor,
  type IntentProposalSource,
  type IntentSurface,
  type SessionIntentChange,
} from "@shared/intent.ts";
import { INTENT_MAX, type ResolveReview } from "@shared/protocol.ts";
import type { ReviewActor, ReviewItem, Session, SessionGoal } from "@shared/types.ts";
import type { WorkflowSteeringNote } from "@shared/workflow.ts";
import {
  hasActiveWorkflowOwner,
  inSessionGoalTransaction,
  insertIntentProposal,
  insertIntentStopAsking,
  insertSessionIntentChange,
  joinIntentProposal,
  loadIntentProposal,
  loadIntentStopAsking,
  loadKeptSessionProposals,
  loadOpenIntentProposal,
  loadReview,
  setIntentProposalOutcome,
  updateReviewStatus,
  type IntentProposalRecord,
} from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { noteKeyFor, type PreparedIntentChange, type Registry } from "../registry.ts";
import type { RemoteAnswer, ReviewManager } from "../reviews.ts";
import { clampPrompt, clampPromptWithin } from "../util/prompt-text.ts";
import type { WorkflowEngineRouter } from "../workflow-engines/index.ts";
import { sendIntentNotice } from "./notice.ts";

/**
 * Intent cards (docs/plans/editable-intent, plan sections 4, 4a, 4b and 5; phase 2).
 *
 * A proposal is a change to a session's intent waiting for the operator. It rides the review system
 * as a call-mode `input` review with one fixed decision (`INTENT_PROPOSAL_DECISION`), and its data
 * lives in `intent_proposals`, keyed by the review. One card is open per conversation: a later
 * proposal joins it as an alternative wording. Only the operator or `mctl` answers one.
 *
 * A card is *active* while the flag is on, it is not stale and it is not a no-op. It is stale once the intent
 * version it was filed against is no longer the Goal's, or, for a classifier card, once its
 * instruction no longer heads the queue. An inactive card holds nothing and cannot be accepted; a
 * stale one is closed as superseded the next time it is read or answered. A card filed for a
 * judged session stays active if the session later stops being judged.
 *
 * A proposal whose wording is the current intent's changes nothing, so it never asks the operator:
 * `fileIntentProposal` refuses it, the classifier's hook resolves it as steering, and a card that
 * is one anyway (filed before the rule) is closed as superseded like a stale one. The single
 * exception is the classifier's `unclear` card, which is a question rather than a proposal: its
 * box holds the current intent so the operator can write what they meant (`isIntentQuestion`).
 *
 * Everything here reads and writes through the registry and the review manager. The refiner reaches
 * it through `refinerIntentHooks`, bound once at daemon start.
 */

export type JudgedWorkflowReader = Pick<WorkflowEngineRouter, "ownership">;

/** Whether something judges this session: Foreman is invited, or a workflow is bound (plan D19). */
export function isJudgedSession(session: Session, workflows?: JudgedWorkflowReader): boolean {
  if (session.foremanInvite !== null) return true;
  const noteKey = noteKeyFor(session);
  return workflows ? workflows.ownership(noteKey)?.state === "active" : hasActiveWorkflowOwner(noteKey);
}

/**
 * Whether a classifier card's instruction is still the one waiting: it heads the queue, or it is the
 * conversation's final `unclear` verdict that a reconsideration offered again.
 */
function classifierInstructionWaiting(goal: SessionGoal, revision: number): boolean {
  if (goal.resolvedPromptRevision < goal.promptRevision) return goal.pendingPrompts[0]?.revision === revision;
  return goal.pendingPrompts.length === 0 && goal.promptRevision === revision && goal.relationship === "unclear";
}

/**
 * Whether `proposed` leaves the intent `current` as it is: the same wording, or the stored,
 * shortened copy of an over-long `current` (what a card holds when its box was filled with the
 * current intent, and what Accept of that box already reads as a Keep).
 */
export function isUnchangedIntent(current: string, proposed: string): boolean {
  if (sameIntentWording(current, proposed)) return true;
  if (current.trim().length <= INTENT_MAX) return false;
  return sameIntentWording(clampPromptWithin(current.trim(), INTENT_MAX), proposed)
    || sameIntentWording(current.trim().slice(0, INTENT_MAX), proposed);
}

/**
 * Whether `proposed` leaves the intent `current` as it is and lifts nothing: `isUnchangedIntent`, and
 * not a shortened copy of an over-long `current` that lost the operator's handoff hold in the cut.
 * That copy is a proposal to lift the hold, so it still asks. What a filing, a session's proposal and
 * an open card read; Accept of an unedited box reads `isUnchangedIntent`, which keeps the intent.
 */
function changesNoIntent(current: string, proposed: string): boolean {
  return isUnchangedIntent(current, proposed) && !dropsOperatorHandoffHold(current, proposed);
}

/**
 * Whether a filing asks a question rather than proposes wording: the classifier's `unclear` verdict
 * files a card whose box holds the current intent so the operator can write what they meant.
 */
function isIntentQuestion(source: IntentProposalSource, relationship: string | null | undefined): boolean {
  return source === "classifier" && relationship === "unclear";
}

/**
 * Whether the card offers nothing to decide: its proposal and every alternative it shows leave the
 * intent as it is. False for a question (`isIntentQuestion`) and for a card with no current intent.
 */
export function intentProposalNoop(registry: Registry, p: IntentProposalRecord): boolean {
  if (isIntentQuestion(p.source, p.relationship)) return false;
  const current = registry.getGoal(p.sessionId)?.objective;
  if (!current?.trim()) return false;
  return changesNoIntent(current, p.proposed)
    && distinctIntentAlternatives(p.proposed, p.alternatives).every((a) => changesNoIntent(current, a.text));
}

/** Whether the card no longer describes its conversation (see the module comment). */
export function intentProposalStale(registry: Registry, p: IntentProposalRecord): boolean {
  const session = registry.getSession(p.sessionId);
  if (!session || noteKeyFor(session) !== p.noteKey) return true;
  const goal = registry.getGoal(session.id);
  if (!goal?.objective?.trim() || goal.objectiveVersion !== p.objectiveVersion) return true;
  return p.source === "classifier" && p.promptRevision !== null && !classifierInstructionWaiting(goal, p.promptRevision);
}

/**
 * Whether an intent card holds nothing: the flag is off, the card is stale or settled, or it has
 * lost its proposal. False for every other review. Mirrors `isInactiveGoalAmendment`, beside which
 * every hold and count reads it.
 */
export function isInactiveIntentProposal(registry: Registry, review: Pick<ReviewItem, "id" | "kind" | "decisions">): boolean {
  if (!isIntentProposalReview(review)) return false;
  const p = loadIntentProposal(review.id);
  if (!p) return false;
  if (p.outcome !== null) return true;
  return !featureEnabled(EDITABLE_INTENT_FLAG_ID) || intentProposalStale(registry, p) || intentProposalNoop(registry, p);
}

/** The conversation's active open card, or null. A plain read: a stale or no-op card is left for the next write to close. */
export function openIntentProposal(registry: Registry, noteKey: string): IntentProposalRecord | null {
  if (!featureEnabled(EDITABLE_INTENT_FLAG_ID)) return null;
  const p = loadOpenIntentProposal(noteKey);
  return p && !intentProposalStale(registry, p) && !intentProposalNoop(registry, p) ? p : null;
}

/** A card closed without an answer, in two halves so an edit can commit it with its own write. */
interface Supersession {
  persist(): void;
  publish(): void;
}

/**
 * Close a card as superseded: its proposal's outcome and its review's status, with no answer run and
 * nothing sent to its session. Daemon bookkeeping, so the review records no actor.
 */
export function intentProposalSupersession(registry: Registry, p: IntentProposalRecord): Supersession {
  const review = registry.getReview(p.reviewId);
  const open = !!review && isOutstandingReview(review);
  let at = 0;
  return {
    persist: () => {
      at = Date.now();
      setIntentProposalOutcome(p.reviewId, "superseded", at);
      if (open) updateReviewStatus(p.reviewId, "superseded", null, at, null, null);
    },
    publish: () => {
      if (open && review) {
        registry.upsertReview({ ...review, status: "superseded", response: null, resolvedAt: at, resolvedBy: null, selections: null });
      }
    },
  };
}

/** Close a card as superseded now. Returns the closed review, if it was still open. */
export function supersedeIntentProposal(registry: Registry, p: IntentProposalRecord): void {
  const closing = intentProposalSupersession(registry, p);
  inSessionGoalTransaction(closing.persist);
  closing.publish();
}

/**
 * The conversation's open card for a write that is about to act on it: a stale or no-op one is
 * closed and reads as none. With the flag off nothing is closed and nothing is returned.
 */
function currentOpenProposal(registry: Registry, noteKey: string): IntentProposalRecord | null {
  if (!featureEnabled(EDITABLE_INTENT_FLAG_ID)) return null;
  const p = loadOpenIntentProposal(noteKey);
  if (!p) return null;
  if (!intentProposalStale(registry, p) && !intentProposalNoop(registry, p)) return p;
  supersedeIntentProposal(registry, p);
  return null;
}

/**
 * Close every outstanding no-op card as superseded, with no answer run and nothing sent to its
 * session: a card filed before the no-op rule, or by a build without it. Nothing is closed with the
 * flag off. Run when sessions are observed after a restart, and when the flag turns on. Returns how
 * many it closed.
 */
export function withdrawNoopIntentProposals(registry: Registry): number {
  if (!featureEnabled(EDITABLE_INTENT_FLAG_ID)) return 0;
  let closed = 0;
  for (const review of registry.outstandingReviews()) {
    if (!isIntentProposalReview(review)) continue;
    const p = loadIntentProposal(review.id);
    if (!p || p.outcome !== null || intentProposalStale(registry, p) || !intentProposalNoop(registry, p)) continue;
    supersedeIntentProposal(registry, p);
    closed++;
  }
  return closed;
}

/** Close a stale or no-op open card when the Intent tab or a door reads the conversation. */
export function closeStaleIntentProposal(registry: Registry, noteKey: string): void {
  currentOpenProposal(registry, noteKey);
}

export interface IntentProposalInput {
  sessionId: string;
  source: IntentProposalSource;
  proposed: string;
  /** What caused it: the operator's message, or the session's reason. */
  instruction: string | null;
  /** The intent version it was judged against. A filing against an older one is refused. */
  objectiveVersion: number;
  /** A classifier card's instruction revision, and the verdict that filed it. */
  promptRevision?: number | null;
  relationship?: string | null;
  /** Foreman's (phase 4): the episode it judged, why it asked, and the blocking gaps it found. */
  episodeKey?: string | null;
  mismatchTrigger?: string | null;
  gaps?: string[] | null;
}

export type IntentProposalFiling =
  | { kind: "filed"; reviewId: string }
  | { kind: "joined"; reviewId: string }
  | { kind: "refused"; reason: string };

/** The Goal rationale prefix when a judged session's card could not be filed and the intent was kept. */
const INTENT_KEPT_UNFILED_RATIONALE = "Kept, as no intent card could be filed:";

export const INTENT_PROPOSAL_REFUSALS = {
  off: "Editable intent is off, so the intent was left unchanged.",
  noSession: "No such session.",
  noObjective: "This session has no intent yet.",
  stale: "The intent changed since this proposal was made. Read it again and propose against the new version.",
  full: `The open intent card already holds ${INTENT_PROPOSAL_ALTERNATIVES_MAX} alternative wordings.`,
  foremanWaits: "An intent card is already open for this conversation.",
  occupied: "An identical ordinary question is already pending, so no intent card was filed.",
  unchanged: "That wording is already the intent, so no intent card was filed.",
} as const;

function cardBody(input: IntentProposalInput, current: string): string {
  const trigger = input.source === "session" ? "The session's reason" : input.source === "foreman" ? "Foreman's reason" : "Your message";
  const gaps = input.source === "foreman" && input.gaps?.length
    ? `Gaps Foreman found\n${input.gaps.map((gap, i) => `${i + 1}. ${gap}`).join("\n")}`
    : null;
  return [
    input.instruction ? `${trigger}\n${input.instruction}` : null,
    gaps,
    `Current intent\n${current}`,
    `Proposed intent\n${input.proposed}`,
  ].filter((part): part is string => part !== null).join("\n\n");
}

/**
 * File a proposal: join the conversation's open card, or file a new one. A Foreman filing never
 * joins and is refused while a card is open; a card holds at most three alternatives. Nothing is
 * written with the flag off or against an intent version that has moved on, nor for wording that is
 * the current intent's: it changes nothing, so it asks nobody (the classifier's `unclear` question
 * excepted, `isIntentQuestion`).
 */
export function fileIntentProposal(registry: Registry, reviews: ReviewManager, input: IntentProposalInput, now = Date.now()): IntentProposalFiling {
  if (!featureEnabled(EDITABLE_INTENT_FLAG_ID)) return { kind: "refused", reason: INTENT_PROPOSAL_REFUSALS.off };
  const session = registry.getSession(input.sessionId);
  if (!session) return { kind: "refused", reason: INTENT_PROPOSAL_REFUSALS.noSession };
  const goal = registry.getGoal(session.id);
  if (!goal?.objective?.trim()) return { kind: "refused", reason: INTENT_PROPOSAL_REFUSALS.noObjective };
  if (goal.objectiveVersion !== input.objectiveVersion) return { kind: "refused", reason: INTENT_PROPOSAL_REFUSALS.stale };
  const noteKey = noteKeyFor(session);
  const proposed = input.proposed.trim();
  if (!isIntentQuestion(input.source, input.relationship) && changesNoIntent(goal.objective, proposed)) {
    return { kind: "refused", reason: INTENT_PROPOSAL_REFUSALS.unchanged };
  }
  const open = currentOpenProposal(registry, noteKey);
  if (open) {
    if (input.source === "foreman") return { kind: "refused", reason: INTENT_PROPOSAL_REFUSALS.foremanWaits };
    const reason = input.instruction?.trim() || null;
    // The same wording again adds no alternative; the card already offers it. A session that had
    // no part in the card is still recorded, hidden from the card, so Keep tells it not to
    // propose that again.
    if (open.proposed.trim() === proposed || open.alternatives.some((a) => a.text.trim() === proposed)) {
      const sessionJoined = open.source === "session" || open.alternatives.some((a) => a.source === "session");
      if (input.source === "session" && !sessionJoined
        && joinIntentProposal(open.reviewId, [...open.alternatives, { source: "session", text: proposed, instruction: reason }], open.instruction)) {
        publishCommitted(registry, open.reviewId);
      }
      return { kind: "joined", reviewId: open.reviewId };
    }
    if (distinctIntentAlternatives(open.proposed, open.alternatives).length >= INTENT_PROPOSAL_ALTERNATIVES_MAX) {
      return { kind: "refused", reason: INTENT_PROPOSAL_REFUSALS.full };
    }
    const instruction = [open.instruction, reason].filter((part): part is string => !!part).join("\n\n");
    const alternatives = [...open.alternatives, { source: input.source, text: proposed, instruction: reason }];
    if (joinIntentProposal(open.reviewId, alternatives, instruction || null)) publishCommitted(registry, open.reviewId);
    return { kind: "joined", reviewId: open.reviewId };
  }
  const review = reviews.create(session.id, "input", intentProposalTitle(input.source), cardBody({ ...input, proposed }, goal.objective), [{
    id: INTENT_PROPOSAL_DECISION,
    question: "Change the intent to the text in the box?",
    options: [
      { id: INTENT_PROPOSAL_ACCEPT, label: "Accept" },
      { id: INTENT_PROPOSAL_KEEP, label: "Keep current intent" },
    ],
  }], {
    now,
    persistWith(created) {
      insertIntentProposal({
        reviewId: created.id,
        noteKey,
        sessionId: session.id,
        taskId: registry.taskForSession(session.id, session.cwd)?.id ?? null,
        source: input.source,
        objectiveVersion: input.objectiveVersion,
        promptRevision: input.promptRevision ?? null,
        relationship: input.relationship ?? null,
        episodeKey: input.episodeKey ?? null,
        mismatchTrigger: input.mismatchTrigger ?? null,
        gaps: input.gaps ?? null,
        instruction: input.instruction?.trim() || null,
        proposed,
        alternatives: [],
        createdAt: now,
      });
    },
  });
  // `create` hands back an identical outstanding review instead of filing; only a stored proposal
  // makes it a card the operator can answer.
  if (!loadIntentProposal(review.id)) return { kind: "refused", reason: INTENT_PROPOSAL_REFUSALS.occupied };
  return { kind: "filed", reviewId: review.id };
}

/** Who answers a card, and from where (contract C7, C9). */
export interface IntentAnswerer {
  /** The `/api` door's operator test passed. `mctl` arrives through its own door. */
  operator: boolean;
  surface: IntentSurface;
  /** Committed with the answer: the `/dispatch` door's receipt. */
  alsoPersist?: () => void;
  /** A Remote Control turn's answer (`remote_inbox_answer`): its `via`, written with the answer. */
  remote?: RemoteAnswer;
}

export type IntentProposalResolution =
  | { kind: "committed"; review: ReviewItem }
  | { kind: "refused"; status: 400 | 403 | 409; error: string };

export const INTENT_ANSWER_ERRORS = {
  actor: "Only the operator can decide an intent change.",
  settled: "This intent card is already settled.",
  off: "Editable intent is off, so this card cannot be answered. Dismiss it to close it.",
  stale: "The intent or its instruction changed since this card was filed. The card was closed and the intent is unchanged.",
  choose: "Choose Accept or Keep current intent.",
  empty: "The intent cannot be empty.",
  tooLong: `The intent can be at most ${INTENT_MAX} characters.`,
} as const;

/** The stop-asking grant and its log row, written with the answer (plan section 5). */
/**
 * The stop-asking grant an answer carries. `goal` is the Goal the answer writes, not the registry's:
 * the grant persists inside the answer's transaction, before its publish, so the registry still holds
 * the version the answer replaces. Stamping from it would log an Accept's grant one version back.
 */
function grantWrite(registry: Registry, p: IntentProposalRecord, by: "human" | "mctl", surface: IntentSurface,
  goal: SessionGoal, now: number): (() => void) | null {
  if (!p.taskId || p.source === "foreman" || !registry.getTask(p.taskId)) return null;
  const taskId = p.taskId;
  return () => {
    if (!insertIntentStopAsking(taskId, by, surface, p.reviewId, now)) return;
    insertSessionIntentChange({
      noteKey: p.noteKey, sessionId: p.sessionId, taskId,
      objectiveVersion: goal.objectiveVersion, previousVersion: goal.objectiveVersion,
      objective: goal.objective ?? "", previousObjective: goal.objective,
      origin: "stop_asking_granted", source: p.source, actor: by, surface, clicked: true,
      instruction: null, reviewId: p.reviewId, revertedChangeId: null, createdAt: now,
    });
  };
}

/** Accept: the box's text becomes a new version, a clicked change with the operator-confirmed fields. */
function prepareAccept(registry: Registry, p: IntentProposalRecord, goal: SessionGoal, text: string, by: "human" | "mctl",
  surface: IntentSurface, now: number): PreparedIntentChange | null {
  const version = goal.objectiveVersion + 1;
  const classifier = p.source === "classifier" && p.promptRevision !== null;
  const head = classifier ? goal.pendingPrompts.find((q) => q.revision === p.promptRevision) : undefined;
  return registry.prepareIntentChange(p.sessionId, {
    patch: {
      objective: text,
      text: goalLine(text),
      source: "model",
      rationale: `${INTENT_ACCEPTED_RATIONALE} version ${version} replaces version ${goal.objectiveVersion}.`,
      objectiveVersion: version,
      // A classifier card's instruction is the replacement: it resolves with the answer, and the
      // instructions queued behind it resume against the new version.
      ...(classifier ? {
        relationship: "replace" as const,
        resolvedPromptRevision: Math.max(goal.resolvedPromptRevision, p.promptRevision!),
        pendingPrompts: goal.pendingPrompts.filter((q) => q.revision !== p.promptRevision),
        ...(head?.prompt ? { focus: goalLine(head.prompt) } : {}),
        contextPolicy: null,
        contextPending: null,
      } : {}),
    },
    origin: "proposal_accepted",
    source: p.source,
    actor: by,
    surface,
    clicked: true,
    operatorConfirmed: true,
    instruction: p.instruction,
    reviewId: p.reviewId,
  }, now);
}

/** The classifier instruction a Keep records as steering, with its rationale. */
function keptSteering(goal: SessionGoal, p: IntentProposalRecord, rationale: string, now: number): WorkflowSteeringNote | null {
  if (p.source !== "classifier" || p.promptRevision === null) return null;
  const head = goal.pendingPrompts.find((q) => q.revision === p.promptRevision);
  const instruction = head?.prompt ?? (goal.promptRevision === p.promptRevision ? goal.prompt : null) ?? p.instruction;
  return {
    revision: p.promptRevision,
    instruction: instruction?.trim() ? clampPrompt(instruction.trim()) : "(not captured)",
    relationship: "steer",
    rationale,
    timestamp: now,
  };
}

/**
 * Answer an intent card. Null for any other review, so the caller resolves it as before.
 *
 * Accept with changed text applies it (origin `proposal_accepted`). Keep, a dismissal, or Accept
 * with the current text keeps the intent (`Registry.prepareIntentKeep`). The stop-asking checkbox
 * is honoured with either answer, in the same transaction. After the commit, an Accept sends the
 * intent notice, and a Keep over a session's own wording tells it not to propose that again.
 */
export function resolveIntentProposal(registry: Registry, reviews: ReviewManager, id: string, resolution: ResolveReview,
  by: ReviewActor, answerer: IntentAnswerer, now = Date.now()): IntentProposalResolution | null {
  const review = registry.getReview(id);
  if (!review || !isIntentProposalReview(review)) return null;
  // Only a review Mission Control filed as a card has a stored proposal. Any other review carrying
  // the decision id (filed before the id was reserved) resolves the ordinary way.
  const p = loadIntentProposal(id);
  if (!p) return null;
  const refused = (status: 400 | 403 | 409, error: string): IntentProposalResolution => ({ kind: "refused", status, error });
  const actor = by === "mctl" ? "mctl" : by === "human" && answerer.operator ? "human" : null;
  if (!actor) return refused(403, INTENT_ANSWER_ERRORS.actor);
  if (p.outcome !== null || !isOutstandingReview(review)) return refused(409, INTENT_ANSWER_ERRORS.settled);
  const surface: IntentSurface = actor === "mctl" ? "mctl" : answerer.surface;
  const flagOn = featureEnabled(EDITABLE_INTENT_FLAG_ID);
  const stale = intentProposalStale(registry, p);
  if (!flagOn || stale) {
    // A dismissal closes an inactive card with no change to the intent; any other answer is refused.
    if (resolution.action === "dismiss" || stale) supersedeIntentProposal(registry, p);
    if (resolution.action === "dismiss") return { kind: "committed", review: registry.getReview(id) ?? review };
    return refused(409, stale ? INTENT_ANSWER_ERRORS.stale : INTENT_ANSWER_ERRORS.off);
  }

  let accepts = false;
  if (resolution.action !== "dismiss") {
    const answer = resolution.selections?.[0];
    if (resolution.action !== "answer" || resolution.selections?.length !== 1 || answer?.decisionId !== INTENT_PROPOSAL_DECISION
      || answer.selected.length !== 1 || answer.chat || answer.other) return refused(400, INTENT_ANSWER_ERRORS.choose);
    const choice = answer.selected[0];
    if (choice !== INTENT_PROPOSAL_ACCEPT && choice !== INTENT_PROPOSAL_KEEP) return refused(400, INTENT_ANSWER_ERRORS.choose);
    accepts = choice === INTENT_PROPOSAL_ACCEPT;
  }
  const goal = registry.getGoal(p.sessionId)!;
  const text = (resolution.intentText ?? p.proposed).trim();
  if (accepts && !text) return refused(400, INTENT_ANSWER_ERRORS.empty);
  if (accepts && text.length > INTENT_MAX) return refused(400, INTENT_ANSWER_ERRORS.tooLong);
  // Accept with the current text decides nothing new: it is a Keep. So is Accept of an unedited box
  // whose wording is the current intent's: the stored, shortened copy of an over-long current
  // intent, or a card filed before the no-op rule. An edit that only re-spaces the text is still an edit.
  const current = goal.objective?.trim() ?? "";
  const unchanged = text === current || (text === p.proposed.trim() && isUnchangedIntent(current, text));
  const applies = accepts && !unchanged;

  const prepared = applies
    ? prepareAccept(registry, p, goal, text, actor, surface, now)
    : registry.prepareIntentKeep(p.sessionId, {
        steering: keptSteering(goal, p, `${INTENT_KEPT_RATIONALE} the operator kept version ${goal.objectiveVersion} over this instruction.`, now),
        rationale: `${INTENT_KEPT_RATIONALE} version ${goal.objectiveVersion} stays the intent.`,
        operatorConfirmed: true,
      }, now);
  if (!prepared) return refused(409, INTENT_ANSWER_ERRORS.stale);
  const grant = resolution.stopAskingIntent === true ? grantWrite(registry, p, actor, surface, prepared.goal, now) : null;
  // A holder, not a `let`: TypeScript cannot see the callback assign it and would narrow it to null.
  const written: { change: SessionIntentChange | null } = { change: null };
  const response = applies ? `Accepted a new intent (version ${prepared.goal.objectiveVersion}).` : "Kept the current intent.";
  const updated = reviews.resolve(
    id,
    resolution.action === "dismiss" ? "dismiss" : "answer",
    response,
    by,
    resolution.action === "dismiss" ? null : resolution.selections,
    () => {
      written.change = prepared.persist();
      setIntentProposalOutcome(id, applies ? "accepted" : "kept", now);
      grant?.();
      answerer.alsoPersist?.();
    },
    false,
    prepared.publish,
    answerer.remote,
  );
  if (!updated) return refused(409, INTENT_ANSWER_ERRORS.settled);
  // Republished with its outcome, so the inbox and any open modal read the settled card.
  // The answer is committed: a throwing subscriber must not cost the grant refresh or the notice.
  const settled = publishCommitted(registry, id);
  if (grant && p.taskId) {
    const taskId = p.taskId;
    afterCommit(id, "publishing the stop-asking grant", () => registry.refreshIntentStopAsking(taskId));
  }
  // After the commit, like every daemon turn: the notice reports a decision already made.
  const sessionProposed = p.source === "session" || p.alternatives.some((a) => a.source === "session");
  if (applies) {
    sendIntentNotice(p.sessionId, intentChangedNotice(prepared.goal.objectiveVersion, text), written.change?.id);
  } else if (p.source === "foreman") {
    // Keep on Foreman's card: the gaps go to the session once, from the daemon, whatever the
    // keep-ship-tasks-moving setting says and without spending Foreman's recovery budget. The same
    // notice tells a session whose wording joined the card not to propose it again.
    // Not retried: the card is settled. A session that could not take the gaps is named in the log.
    if (sendIntentNotice(p.sessionId, intentKeptWithGapsNotice(goal.objectiveVersion, p.gaps ?? [], sessionProposed)) !== "sent") {
      console.error(`[intent] ${id}: the operator kept the intent, but the gaps did not reach session ${p.sessionId}`);
    }
  } else if (sessionProposed) {
    sendIntentNotice(p.sessionId, intentKeptNotice(goal.objectiveVersion));
  }
  return { kind: "committed", review: settled ?? updated };
}

/** Runs one publication after its write committed; a throwing subscriber is logged, never rethrown. */
function afterCommit(reviewId: string, what: string, publish: () => void): void {
  try {
    publish();
  } catch (error) {
    console.error(`[intent] ${reviewId}: ${what} failed:`, error instanceof Error ? error.message : String(error));
  }
}

/** Republishes a committed card from the database, guarded by `afterCommit`. */
function publishCommitted(registry: Registry, reviewId: string): ReviewItem | null {
  const review = loadReview(reviewId);
  if (review) afterCommit(reviewId, "publishing the card", () => registry.upsertReview(review));
  return review;
}

/** What a session's own proposal came to (plan section 4b, first matching row). */
export type SessionProposalResult =
  | { kind: "filed" | "joined"; reviewId: string }
  | { kind: "approved"; objectiveVersion: number }
  | { kind: "refused"; status: 403 | 404 | 409; reason: string };

export const SESSION_PROPOSAL_REFUSALS = {
  unjudged: "Nothing judges this session, so the intent was left unchanged.",
  unchanged: "That is already the intent.",
  kept: "The operator already kept the current intent over that change. Do not propose it again.",
} as const;

/** Whether the operator already kept this version over this exact text from this session. */
function alreadyKept(noteKey: string, version: number, text: string): boolean {
  return loadKeptSessionProposals(noteKey, version).some((p) =>
    (p.proposed.trim() === text || p.alternatives.some((a) => a.source === "session" && a.text.trim() === text)));
}

/**
 * `propose_intent_change`: a session proposes a new intent. A card already open is joined, with or
 * without a grant. Otherwise a judged session without a grant files a card, one with a grant has
 * the change applied at once (unclicked, origin `proposal_auto_approved`), and a session nothing
 * judges is refused.
 */
export function proposeSessionIntent(registry: Registry, reviews: ReviewManager, session: Session,
  proposedIntent: string, reason: string, now = Date.now()): SessionProposalResult {
  if (!featureEnabled(EDITABLE_INTENT_FLAG_ID)) return { kind: "refused", status: 404, reason: INTENT_PROPOSAL_REFUSALS.off };
  const goal = registry.getGoal(session.id);
  if (!goal?.objective?.trim()) return { kind: "refused", status: 409, reason: INTENT_PROPOSAL_REFUSALS.noObjective };
  const text = proposedIntent.trim();
  if (changesNoIntent(goal.objective, text)) return { kind: "refused", status: 409, reason: SESSION_PROPOSAL_REFUSALS.unchanged };
  const noteKey = noteKeyFor(session);
  if (alreadyKept(noteKey, goal.objectiveVersion, text)) return { kind: "refused", status: 409, reason: SESSION_PROPOSAL_REFUSALS.kept };
  const input: IntentProposalInput = {
    sessionId: session.id, source: "session", proposed: text, instruction: reason.trim(), objectiveVersion: goal.objectiveVersion,
  };
  if (currentOpenProposal(registry, noteKey)) return toSessionResult(fileIntentProposal(registry, reviews, input, now));
  if (!isJudgedSession(session)) return { kind: "refused", status: 409, reason: SESSION_PROPOSAL_REFUSALS.unjudged };
  const taskId = registry.taskForSession(session.id, session.cwd)?.id ?? null;
  if (!loadIntentStopAsking(taskId).enabled) return toSessionResult(fileIntentProposal(registry, reviews, input, now));
  // The grant covers the wording, not the operator's automatic handoff hold: dropping it is a card.
  if (hasOperatorHandoffHold(goal.objective) && !hasOperatorHandoffHold(text)) {
    return toSessionResult(fileIntentProposal(registry, reviews, input, now));
  }
  const version = goal.objectiveVersion + 1;
  const applied = registry.applyIntentChange(session.id, {
    patch: {
      objective: text,
      text: goalLine(text),
      source: "model",
      rationale: `${INTENT_AUTO_APPROVED_RATIONALE} the session's proposal became version ${version} under the task's stop-asking grant.`,
      objectiveVersion: version,
    },
    origin: "proposal_auto_approved",
    source: "session",
    actor: `session:${session.id}` as IntentActor,
    clicked: false,
    instruction: reason,
  }, now);
  return applied ? { kind: "approved", objectiveVersion: applied.objectiveVersion } : { kind: "refused", status: 404, reason: INTENT_PROPOSAL_REFUSALS.noSession };
}

function toSessionResult(filing: IntentProposalFiling): SessionProposalResult {
  return filing.kind === "refused" ? { kind: "refused", status: 409, reason: filing.reason } : filing;
}

/** `get_intent`: the calling session's intent, its version, and whether a card is open. */
export function sessionIntentView(registry: Registry, session: Session): {
  intent: string | null; objectiveVersion: number; proposalOpen: boolean; judged: boolean;
} {
  const goal = registry.getGoal(session.id);
  return {
    intent: goal?.objective ?? null,
    objectiveVersion: goal?.objectiveVersion ?? 0,
    proposalOpen: openIntentProposal(registry, noteKeyFor(session)) !== null,
    judged: isJudgedSession(session),
  };
}

// ---- the refiner's branch (plan section 4a) ----

/** What the refiner does with a verdict in a judged session. */
export type ClassifierIntentDecision =
  | { kind: "proceed" }
  /** A card was filed: write nothing, leave the instruction at the head of the queue. */
  | { kind: "filed" }
  /** An `unclear` verdict under a stop-asking grant: record the instruction as steering. */
  | { kind: "steer"; rationale: string };

export interface ClassifierVerdict {
  relationship: "replace" | "unclear";
  /** The refiner's text for a `replace`; ignored for `unclear`, whose box holds the current intent. */
  objective: string | null;
  rationale: string;
  instruction: string;
  revision: number;
  objectiveVersion: number;
}

/** The hooks the refiner takes (`startGoalRefiner`), bound to the daemon's registry and reviews. */
export interface RefinerIntentHooks {
  /** An active card of any source is open for the session's conversation: classify nothing. */
  cardOpen(session: Session): boolean;
  decide(session: Session, verdict: ClassifierVerdict): ClassifierIntentDecision;
}

export function refinerIntentHooks(registry: Registry, reviews: ReviewManager): RefinerIntentHooks {
  return {
    cardOpen: (session) => openIntentProposal(registry, noteKeyFor(session)) !== null,
    decide: (session, verdict) => {
      if (!featureEnabled(EDITABLE_INTENT_FLAG_ID) || !isJudgedSession(session)) return { kind: "proceed" };
      const goal = registry.getGoal(session.id);
      if (!goal?.objective?.trim()) return { kind: "proceed" };
      // A replace that leaves the wording as it is changes nothing, so it asks nobody, grant or not:
      // the instruction is recorded as steering and the version stands.
      if (verdict.relationship === "replace" && verdict.objective?.trim() && changesNoIntent(goal.objective, verdict.objective)) {
        return { kind: "steer", rationale: goalLine(`${INTENT_UNCHANGED_RATIONALE} ${verdict.rationale}`, 480) };
      }
      const taskId = registry.taskForSession(session.id, session.cwd)?.id ?? null;
      if (loadIntentStopAsking(taskId).enabled) {
        return verdict.relationship === "replace"
          ? { kind: "proceed" }
          : { kind: "steer", rationale: goalLine(`${INTENT_KEPT_AUTOMATICALLY_RATIONALE} ${verdict.rationale}`, 480) };
      }
      try {
        const filing = fileIntentProposal(registry, reviews, {
          sessionId: session.id,
          source: "classifier",
          proposed: verdict.relationship === "replace" && verdict.objective?.trim() ? verdict.objective : goal.objective,
          instruction: verdict.instruction,
          objectiveVersion: verdict.objectiveVersion,
          promptRevision: verdict.revision,
          relationship: verdict.relationship,
        });
        if (filing.kind !== "refused") return { kind: "filed" };
        console.error(`[intent] ${session.id}: card for revision ${verdict.revision} was not filed: ${filing.reason}`);
        return { kind: "steer", rationale: goalLine(`${INTENT_KEPT_UNFILED_RATIONALE} ${verdict.rationale}`, 480) };
      } catch (error) {
        console.error(`[intent] ${session.id}: card for revision ${verdict.revision} failed:`, error instanceof Error ? error.message : String(error));
        // Committed before a publication threw: the card stands, so the replacement waits for it.
        if (openIntentProposal(registry, noteKeyFor(session)) !== null) return { kind: "filed" };
      }
      // A card that could not be filed must not strand the instruction, nor move a judged session's
      // intent without the operator: the message is kept as steering.
      return { kind: "steer", rationale: goalLine(`${INTENT_KEPT_UNFILED_RATIONALE} ${verdict.rationale}`, 480) };
    },
  };
}
