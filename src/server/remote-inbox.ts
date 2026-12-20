import { REMOTE_CONTROL_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { ResolveReviewSchema, type RemoteInboxAnswerInput } from "@shared/protocol.ts";
import { remoteControlOn } from "@shared/remote-control.ts";
import {
  approvesRemoteCall,
  canonicalJson,
  REMOTE_APPROVAL_DECISION,
  REMOTE_APPROVAL_NO_GRANT,
  REMOTE_GRANT_TTL_MS,
  REMOTE_INBOX_REFUSALS,
  remoteApprovalAnswerNote,
  remoteApprovalDecision,
  type RemoteInboxCard,
} from "@shared/remote-inbox.ts";
import { inputReviewFullBody } from "@shared/request-input.ts";
import { reviewToolResult } from "@shared/review-item.ts";
import { TASK_KIND_BEHAVIOR } from "@shared/task.ts";
import type { ReviewItem, ReviewVia, Session } from "@shared/types.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import type { RemoteApprovalDecision, RemoteApprovalGate, SdkRemoteTurn } from "./harness/types.ts";
import type { Registry, RemoteTurnEnded } from "./registry.ts";
import type { createReviewResolver } from "./resolve-review.ts";
import { withAnswerText } from "./review-answer-text.ts";
import type { ReviewManager } from "./reviews.ts";

/** How much of a card's question or body `remote_inbox_list` hands the agent. */
const CARD_TEXT_MAX = 4000;

/** How much of a declined call's input its approval card shows. */
const APPROVAL_INPUT_MAX = 2000;

export type RemoteInboxRefusal = { refusal: string; status: 403 | 404 | 409 };

interface ApprovalGrant {
  reviewId: string;
  expiresAt: number;
}

/**
 * The phone inbox (Phase 5 of docs/plans/remote-control-sdk-sessions, source plan section 6): the
 * one owner of what a Remote Control turn may see and answer, and of the one-time grants a phone
 * "yes" leaves for a declined tool call.
 *
 * - Scope (D11): a session whose task launches as a resident sees every pending card; any other
 *   session sees only the cards it filed.
 * - Acceptance (D12, source plan 6.2): an answer is taken only in a Remote Control turn of this
 *   session whose prompt text is known, for a card in scope, still pending, and shown to a Remote
 *   Control turn of this session, by `remote_inbox_list` or by being filed there. Every kind is
 *   answerable (D13). The answer is the operator's (`human`), recorded `via` Remote Control.
 * - Grants (D22, D28): an approving answer to a relayed approval card, from the phone or the
 *   dashboard, leaves one allow for that session, tool and exact input, for 10 minutes or one use.
 *
 * Everything here is in memory. A daemon restart drops the shown records and the grants, which
 * fails closed: the card is listed again, and the call asks again.
 *
 * `control_session` `resolve_review` is a different path and is not governed here: a session
 * holding Control other sessions answers as `session:<id>`, in any turn
 * (docs/plans/resident-inbox-answers/plan.md).
 */
export class RemoteInbox {
  /** Per answering session: the cards shown to one of its Remote Control turns, and that turn. */
  private readonly shown = new Map<string, Map<string, string>>();
  /** Per session: the one-time allows waiting, by grant key, with their source card and expiry. */
  private readonly grants = new Map<string, Map<string, ApprovalGrant>>();
  /** Relayed approval cards still open, by review id: whose call, and its grant key. */
  private readonly approvalCards = new Map<string, { sessionId: string; key: string }>();
  /** Reviews each Remote Control turn answered, so its ending can name the device on them. */
  private readonly answeredByTurn = new Map<string, Set<string>>();
  private readonly now: () => number;

  constructor(private readonly deps: {
    registry: Registry;
    reviews: ReviewManager;
    resolve: ReturnType<typeof createReviewResolver>;
    now?: () => number;
  }) {
    this.now = deps.now ?? Date.now;
    // Optional calls: route tests build the app around bare stub services.
    deps.reviews.onSettled?.((review) => this.settled(review));
    deps.reviews.addContinuationAddendum?.((review) => remoteApprovalAnswerNote(review, this.hasActiveGrant(review)));
    deps.registry.on?.("remote_turn_ended", (event: RemoteTurnEnded) => this.turnEnded(event));
    deps.registry.subscribe?.((event) => {
      if (event.type === "session_remove") this.forgetSession(event.id);
    });
  }

  /** The refusal for a session the phone inbox is not open to now, or null. */
  private unavailable(session: Session): RemoteInboxRefusal | null {
    if (!featureEnabled(REMOTE_CONTROL_FLAG_ID)) return { refusal: REMOTE_INBOX_REFUSALS.flagOff, status: 403 };
    if (!remoteControlOn(session)) return { refusal: REMOTE_INBOX_REFUSALS.remoteOff, status: 403 };
    return null;
  }

  /** D11: whether this session sees the whole inbox (a resident) or only its own cards. */
  private seesWholeInbox(session: Session): boolean {
    const task = this.deps.registry.taskForSession(session.id, session.cwd);
    return !!task && TASK_KIND_BEHAVIOR[task.kind].launch === "resident";
  }

  private inScope(session: Session, review: ReviewItem): boolean {
    return review.sessionId === session.id || this.seesWholeInbox(session);
  }

  /** The current Remote Control turn of a session, or the refusal that says why there is none. */
  private remoteTurn(session: Session): SdkRemoteTurn | RemoteInboxRefusal {
    const turn = this.deps.registry.currentRemoteTurn(session.id);
    if (!turn) return { refusal: REMOTE_INBOX_REFUSALS.notRemoteTurn, status: 409 };
    if (!turn.text?.trim()) return { refusal: REMOTE_INBOX_REFUSALS.promptUnknown, status: 409 };
    return turn;
  }

  /** Record the first Remote Control turn that showed a card; a later showing keeps it. */
  private markShown(sessionId: string, reviewId: string, commandUuid: string): void {
    const cards = this.shown.get(sessionId) ?? new Map<string, string>();
    if (!cards.has(reviewId)) cards.set(reviewId, commandUuid);
    this.shown.set(sessionId, cards);
  }

  /**
   * `remote_inbox_list`: the pending cards in scope, each recorded as shown to this turn. Listing
   * needs a Remote Control turn like answering does, so "shown" always means the phone saw it.
   */
  list(session: Session): { cards: RemoteInboxCard[] } | RemoteInboxRefusal {
    const closed = this.unavailable(session);
    if (closed) return closed;
    const turn = this.remoteTurn(session);
    if ("refusal" in turn) return turn;
    const cards = this.deps.registry.actionablePendingReviews()
      .filter((review) => this.inScope(session, review))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((review) => {
        this.markShown(session.id, review.id, turn.commandUuid);
        return this.card(review);
      });
    return { cards };
  }

  private card(review: ReviewItem): RemoteInboxCard {
    const text = review.kind === "input" ? inputReviewFullBody(review) : review.body;
    return {
      id: review.id,
      kind: review.kind,
      title: review.title,
      question: text.length > CARD_TEXT_MAX ? `${text.slice(0, CARD_TEXT_MAX - 1)}…` : text,
      options: (review.decisions ?? []).flatMap((decision) => decision.options.map((option) => ({
        decisionId: decision.id,
        decisionQuestion: decision.question,
        id: option.id,
        label: option.label,
        ...(option.detail ? { detail: option.detail } : {}),
      }))),
      session: this.deps.registry.getSession(review.sessionId)?.name ?? review.sessionId,
      createdAt: review.createdAt,
    };
  }

  /** `remote_inbox_answer`: one card, under the acceptance rule. The text is what the agent reads. */
  answer(session: Session, input: Pick<RemoteInboxAnswerInput, "id" | "action" | "response" | "selections">): { text: string; review: ReviewItem } | RemoteInboxRefusal {
    const closed = this.unavailable(session);
    if (closed) return closed;
    const turn = this.remoteTurn(session);
    if ("refusal" in turn) return turn;
    const review = this.deps.registry.getReview(input.id);
    if (!review) return { refusal: REMOTE_INBOX_REFUSALS.unknown, status: 404 };
    if (!this.inScope(session, review)) return { refusal: REMOTE_INBOX_REFUSALS.outOfScope, status: 403 };
    if (review.status !== "pending") return { refusal: REMOTE_INBOX_REFUSALS.notPending, status: 409 };
    const shownIn = this.shown.get(session.id)?.get(review.id);
    if (!shownIn) return { refusal: REMOTE_INBOX_REFUSALS.notShown, status: 409 };
    // The operator answers in a later turn than the one that showed the card: in the same turn the
    // agent itself could pick the answer (an approval it was just declined, steered by text it read).
    if (shownIn === turn.commandUuid) return { refusal: REMOTE_INBOX_REFUSALS.sameTurn, status: 409 };

    const parsed = ResolveReviewSchema.safeParse({
      action: input.action,
      response: input.response ?? null,
      selections: input.selections ?? null,
    });
    if (!parsed.success) return { refusal: REMOTE_INBOX_REFUSALS.invalidAnswer(parsed.error.issues[0]?.message), status: 409 };
    // An answer sent as selections alone reaches the asker as the chosen options.
    const resolution = withAnswerText(review, parsed.data);
    const via: ReviewVia = {
      channel: "remote-control",
      sessionId: session.id,
      commandUuid: turn.commandUuid,
      promptText: turn.text!,
      clientPlatform: turn.clientPlatform,
    };
    const own = review.sessionId === session.id;
    // The acceptance rule is the proof this is the operator: a workflow decision and an intent card
    // answered here count as answered by them. Confirming a Goal amendment stays a desktop click
    // (its own rule), so the phone can keep the current Goal but not confirm the new one.
    const workflowDecision = review.kind === "input" && (review.workflowDecisionEligible ?? review.snoozable === true)
      && resolution.action === "answer" && !!resolution.response?.trim();
    const result = this.deps.resolve(review.id, resolution, "human", {
      desktopConfirmed: false,
      workflowDecisionVerified: workflowDecision,
      intent: { operator: true, surface: "remote" },
      // The asking agent is the one reading this tool result, so nothing is queued to it again.
      remote: { via, deliveredInCall: own },
    });
    if (result.kind !== "committed") return { refusal: result.error, status: result.status === 404 ? 404 : 409 };
    const key = `${session.id}\u0000${turn.commandUuid}`;
    const answered = this.answeredByTurn.get(key) ?? new Set<string>();
    answered.add(review.id);
    this.answeredByTurn.set(key, answered);
    return { text: this.answeredText(result.review, own), review: result.review };
  }

  private answeredText(review: ReviewItem, own: boolean): string {
    const head = `Card ${review.id} ("${review.title}") is ${review.status}, recorded as the operator's answer via Remote Control.`;
    if (review.decisions?.[0]?.id === REMOTE_APPROVAL_DECISION) {
      if (!approvesRemoteCall(review)) {
        return own
          ? `${head} The call stays declined: do not make it.`
          : `${head} Its session is told the call stays declined.`;
      }
      if (!this.hasActiveGrant(review)) {
        return own
          ? `${head} ${REMOTE_APPROVAL_NO_GRANT}`
          : `${head} No active grant for this card. Its session is told to request a fresh approval.`;
      }
      return own
        ? `${head} The call is allowed once, for the next 10 minutes: make exactly the same call again now.`
        : `${head} The allow is for its session's call, not yours: that session is told to make the call again.`;
    }
    if (!own) return `${head} Its session hears the answer as a message.`;
    return `${head}\n\n${reviewToolResult(review).text}`;
  }

  /**
   * The driver's permission callback (D22). A waiting grant for this exact call is spent and
   * allows it, in any turn. In a Remote Control turn, anything else files an approval card, shown
   * to that turn, and is declined. Outside one, the call is held for the operator as before.
   */
  gateFor(sessionId: string): RemoteApprovalGate {
    return { decide: (ask) => this.decide(sessionId, ask) };
  }

  private decide(
    sessionId: string,
    ask: { toolName: string; input: Record<string, unknown>; prompt: string; remoteTurn: SdkRemoteTurn | null },
  ): RemoteApprovalDecision {
    if (!featureEnabled(REMOTE_CONTROL_FLAG_ID)) return null;
    const key = grantKey(ask.toolName, ask.input);
    if (this.consumeGrant(sessionId, key)) return { kind: "allow" };
    if (!ask.remoteTurn) return null;
    const session = this.deps.registry.getSession(sessionId);
    if (!session || !remoteControlOn(session)) return null;
    // The same call declined again before its card was answered: point at that card rather than
    // file another, so retries never pile cards up in the inbox.
    const open = this.openApprovalCard(sessionId, key);
    if (open) {
      this.markShown(sessionId, open, ask.remoteTurn.commandUuid);
      return { kind: "relayed", cardId: open };
    }
    let review: ReviewItem;
    try {
      const inputText = canonicalJson(ask.input);
      const shownInput = inputText.length > APPROVAL_INPUT_MAX ? `${inputText.slice(0, APPROVAL_INPUT_MAX - 1)}…` : inputText;
      review = this.deps.reviews.create(
        sessionId,
        "input",
        `Allow ${ask.toolName}?`,
        `${ask.prompt}\n\nAsked in a Remote Control turn. The call was declined and relayed to the phone; an approving answer allows this exact call once, within 10 minutes.\n\n\`\`\`json\n${shownInput}\n\`\`\``,
        [remoteApprovalDecision(ask.prompt)],
        {
          waitMode: "message",
          remote: true,
          meanwhile: "Declined the call and relayed it to the Remote Control user; it is retried only if allowed.",
        },
      );
    } catch (error) {
      // Not filed: hold it for the operator as before rather than decline with no card to answer.
      console.error(`[remote-inbox] could not file an approval card for ${sessionId}:`, error);
      return null;
    }
    this.approvalCards.set(review.id, { sessionId, key });
    this.markShown(sessionId, review.id, ask.remoteTurn.commandUuid);
    return { kind: "relayed", cardId: review.id };
  }

  /** A pending approval card this session already has for exactly this call, or null. */
  private openApprovalCard(sessionId: string, key: string): string | null {
    for (const [id, card] of this.approvalCards) {
      if (card.sessionId === sessionId && card.key === key && this.deps.registry.getReview(id)?.status === "pending") return id;
    }
    return null;
  }

  private consumeGrant(sessionId: string, key: string): boolean {
    const waiting = this.grants.get(sessionId);
    const grant = waiting?.get(key);
    if (!waiting || !grant) return false;
    waiting.delete(key);
    if (waiting.size === 0) this.grants.delete(sessionId);
    return grant.expiresAt > this.now();
  }

  private hasActiveGrant(review: ReviewItem): boolean {
    const now = this.now();
    for (const grant of this.grants.get(review.sessionId)?.values() ?? []) {
      if (grant.reviewId === review.id) return grant.expiresAt > now;
    }
    return false;
  }

  /** Every settled review: an approving answer to an approval card leaves its one-time grant. */
  private settled(review: ReviewItem): void {
    for (const cards of this.shown.values()) cards.delete(review.id);
    const card = this.approvalCards.get(review.id);
    if (!card) return;
    this.approvalCards.delete(review.id);
    // Only the operator grants: the phone (recorded as `human`) or the dashboard. Foreman and a
    // delegating session (`session:<id>`) may settle the card, but their approval stores nothing.
    if (review.resolvedBy !== "human" || !approvesRemoteCall(review)) return;
    const waiting = this.grants.get(card.sessionId) ?? new Map<string, ApprovalGrant>();
    waiting.set(card.key, { reviewId: review.id, expiresAt: this.now() + REMOTE_GRANT_TTL_MS });
    this.grants.set(card.sessionId, waiting);
  }

  /** A Remote Control turn ended: its answers gain the device its transcript row named. */
  private turnEnded({ sessionId, turn }: RemoteTurnEnded): void {
    const key = `${sessionId}\u0000${turn.commandUuid}`;
    const answered = this.answeredByTurn.get(key);
    this.answeredByTurn.delete(key);
    if (!answered || !turn.clientPlatform) return;
    for (const id of answered) {
      const via = this.deps.registry.getReview(id)?.via;
      if (via && via.commandUuid === turn.commandUuid && via.clientPlatform !== turn.clientPlatform) {
        this.deps.reviews.recordVia(id, { ...via, clientPlatform: turn.clientPlatform });
      }
    }
  }

  private forgetSession(sessionId: string): void {
    this.shown.delete(sessionId);
    this.grants.delete(sessionId);
    for (const [id, card] of this.approvalCards) if (card.sessionId === sessionId) this.approvalCards.delete(id);
    for (const key of this.answeredByTurn.keys()) if (key.startsWith(`${sessionId}\u0000`)) this.answeredByTurn.delete(key);
  }
}

/** What a one-time grant is keyed by within its session: the tool, and its input's canonical JSON. */
export function grantKey(toolName: string, input: Record<string, unknown>): string {
  return `${toolName}\u0000${canonicalJson(input)}`;
}
