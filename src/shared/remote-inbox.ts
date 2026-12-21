/**
 * The phone inbox: Mission Control inbox cards answered, and tool calls approved, from a turn the
 * operator typed through Remote Control (Phase 5 of docs/plans/remote-control-sdk-sessions, source
 * plan section 6).
 *
 * Browser-safe: the daemon's acceptance rule and grants (`src/server/remote-inbox.ts`), the MCP
 * child's two tools and the dashboard's answered-card line read the same words from here.
 */
import { clientPlatformWord } from "./remote-control.ts";
import type { PlanDecision, ReviewItem, ReviewKind, ReviewVia } from "./types.ts";

/** The two Mission tools a phone turn works the inbox with. Pre-approved on a Claude SDK launch made with the preview on. */
export const REMOTE_INBOX_LIST_TOOL = "remote_inbox_list";
export const REMOTE_INBOX_ANSWER_TOOL = "remote_inbox_answer";
export const REMOTE_INBOX_TOOLS = [REMOTE_INBOX_LIST_TOOL, REMOTE_INBOX_ANSWER_TOOL] as const;

/** How long a phone "yes" to a declined tool call stays usable (D28): 10 minutes or first use. */
export const REMOTE_GRANT_TTL_MS = 10 * 60_000;

/** The one decision on a relayed approval card, and its two options. */
export const REMOTE_APPROVAL_DECISION = "remote-approval";
export const REMOTE_APPROVAL_ALLOW = "allow";
export const REMOTE_APPROVAL_DENY = "deny";

/** The refusals the tools and the route return, each one sentence the agent can relay to the phone. */
export const REMOTE_INBOX_REFUSALS = {
  flagOff: "The phone inbox is not available: the Remote Control preview is off in Mission Control.",
  remoteOff: "The phone inbox is available only while Remote Control is on for this session.",
  notRemoteTurn: "Inbox cards can be answered only in a turn the operator typed through Remote Control.",
  promptUnknown: "Mission Control has not received this Remote Control prompt's text yet, so it cannot record the answer as the operator's. Ask the operator to send the answer again.",
  notShown: "This card was not shown in a Remote Control turn of this session. Call remote_inbox_list first, show the card to the operator, then answer it.",
  sameTurn: "This card was first shown in this turn, so the operator has not answered it yet. Show it to them and record their answer when they reply in their next message.",
  outOfScope: "This session cannot answer that card: a task session answers only the cards it filed.",
  notPending: "That card is no longer waiting for an answer.",
  unknown: "There is no inbox card with that id.",
  invalidAnswer: (reason: string | undefined) =>
    `That answer is not one this card can take${reason ? `: ${reason}` : ""}. Correct it and answer again.`,
} as const;

/** One card as `remote_inbox_list` returns it to the agent. */
export interface RemoteInboxCard {
  id: string;
  kind: ReviewKind;
  title: string;
  /** The question or the review's body, as the operator would read it on the card. */
  question: string;
  options: Array<{ decisionId: string; decisionQuestion: string; id: string; label: string; detail?: string }>;
  /** The filing session's name, so a resident can say whose card it is. */
  session: string;
  createdAt: number;
}

/**
 * The relay message a declined tool call returns in a Remote Control turn (source plan 6.4). The
 * agent says it to the phone; the phone's "yes" answers the card, and the agent makes the call again.
 */
export function remoteApprovalRelay(cardId: string): string {
  return `${REMOTE_APPROVAL_RELAY_LEAD} ${cardId}. ${remoteApprovalSteps(REMOTE_INBOX_ANSWER_TOOL)}`;
}

/** The words a relayed call's message starts with, so the system prompt can name what to look for. */
export const REMOTE_APPROVAL_RELAY_LEAD = "Approval requested in Mission Control as card";

/** What the agent does with a relayed call, naming the answer tool as the reader addresses it. */
export function remoteApprovalSteps(answerTool: string): string {
  return "Tell the user what you want to run and why. "
    + `If they agree in their next message, answer the card with ${answerTool} choosing allow, then make the same call again. `
    + "If they decline, answer it choosing deny and do not make the call.";
}

/** The relayed approval card's single decision: Allow once, or Deny. */
export function remoteApprovalDecision(question: string): PlanDecision {
  return {
    id: REMOTE_APPROVAL_DECISION,
    question,
    options: [
      { id: REMOTE_APPROVAL_ALLOW, label: "Allow once", detail: "Run this exact call one time within 10 minutes" },
      { id: REMOTE_APPROVAL_DENY, label: "Deny", detail: "Do not run it" },
    ],
  };
}

/** Whether a relayed approval card's answer allows the call: Approve, or Allow once picked alone. */
export function approvesRemoteCall(review: Pick<ReviewItem, "status" | "selections">): boolean {
  if (review.status === "approved") return true;
  if (review.status !== "answered") return false;
  const answer = review.selections?.find((selection) => selection.decisionId === REMOTE_APPROVAL_DECISION);
  return !!answer && !answer.chat && answer.selected.length === 1 && answer.selected[0] === REMOTE_APPROVAL_ALLOW;
}

export const REMOTE_APPROVAL_NO_GRANT = "No active grant for this card. Request the same call again to get a fresh approval.";

/** The instruction appended to an approval answer delivered as a message. */
export function remoteApprovalAnswerNote(review: ReviewItem, grantActive: boolean): string | null {
  if (review.decisions?.[0]?.id !== REMOTE_APPROVAL_DECISION) return null;
  // Only the operator's answer stores the grant, so any other approval allows nothing.
  if (review.resolvedBy !== "human") return "The declined call stays declined: only the operator's answer allows it.";
  if (!approvesRemoteCall(review)) return "The declined call stays declined: do not make it.";
  return grantActive
    ? "This allows the declined call once, within 10 minutes: make exactly the same call again."
    : REMOTE_APPROVAL_NO_GRANT;
}

/**
 * JSON with every object's keys sorted, at every depth: the canonical form a one-time grant is
 * keyed by, so the retried call matches whatever order its input's keys arrive in.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map((key) => [key, sortKeys(record[key])]));
}

/**
 * The answered card's line (picked mock-up view 6): "Answered via Remote Control (Android)", or
 * without the platform until the turn's transcript row names it.
 */
export function remoteAnsweredLine(via: Pick<ReviewVia, "clientPlatform">): string {
  const word = clientPlatformWord(via.clientPlatform);
  return word ? `Answered via Remote Control (${word})` : "Answered via Remote Control";
}
