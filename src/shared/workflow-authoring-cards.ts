// The daemon's workflow authoring cards (Phase 4 of docs/plans/mcp-workflow-authoring/): the
// review a session's carded `workflow_library` request raises, and what became of it.
//
// A card is an `input` review whose one decision has this module's id, so every reader that has
// only the review (the Inbox fold, the agent-ask predicates, the orphan sweep) can tell it from an
// agent's own question without reading the proposal store. A session cannot raise one through
// `request_input`, whose decision id is always `q`.
export const WORKFLOW_AUTHORING_DECISION = "workflow-authoring";
export const WORKFLOW_AUTHORING_APPLY = "apply";
export const WORKFLOW_AUTHORING_DECLINE = "decline";

/** The four carded writes. Append only: a stored proposal names its kind. */
export const WORKFLOW_AUTHORING_KINDS = ["publish", "round_limit", "persona_edit", "grill_edit"] as const;
export type WorkflowAuthoringKind = (typeof WORKFLOW_AUTHORING_KINDS)[number];

/** Whether a review is a workflow authoring card the daemon raised. */
export function isWorkflowAuthoringCard(
  review: { kind: string; decisions?: ReadonlyArray<{ id: string }> | null },
): boolean {
  return review.kind === "input" && review.decisions?.[0]?.id === WORKFLOW_AUTHORING_DECISION;
}

/**
 * Where a proposal stands. `pending` until a person answers, then one of the settled states,
 * written once in the transaction that settles its card.
 */
export const WORKFLOW_AUTHORING_STATUSES = ["pending", "applied", "declined", "stale", "superseded", "withdrawn"] as const;
export type WorkflowAuthoringStatus = (typeof WORKFLOW_AUTHORING_STATUSES)[number];

export interface WorkflowAuthoringOutcome {
  reviewId: string;
  kind: WorkflowAuthoringKind;
  targetId: string;
  status: WorkflowAuthoringStatus;
  /** One or two sentences for the requesting session, in the daemon's words. */
  message: string;
  /** The revision or version the applied write produced. */
  revisionAfter?: number | null;
  /** A publish card's version number, applied or not. */
  version?: number;
  /** A publish card that asked to move the requester's binding: whether it moved, and why not. */
  rebind?: { applied: boolean; reason?: string };
  /** Who settled it: the answering actor, or the requester for a withdrawal. */
  settledBy?: string | null;
  settledAt?: number | null;
}

/** The longest quoted passage a card shows, in lines and in characters. */
export const WORKFLOW_AUTHORING_QUOTE_LIMITS = { lines: 40, chars: 4_000 } as const;

/** A fence longer than any backtick run in `text`, so quoted text cannot close it. */
function fenceFor(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

/**
 * Session-written text as a card shows it: inside a fenced block it cannot close, clipped to
 * `WORKFLOW_AUTHORING_QUOTE_LIMITS`, with a note when something was left out. The fence is what
 * keeps a session from framing the operator's question: nothing it wrote renders as the card's own
 * Markdown.
 */
export function quotedForCard(text: string, language = ""): string {
  const { lines: maxLines, chars: maxChars } = WORKFLOW_AUTHORING_QUOTE_LIMITS;
  const all = text.split("\n");
  let shown = all.slice(0, maxLines).join("\n");
  let clipped = all.length > maxLines;
  if (shown.length > maxChars) {
    shown = shown.slice(0, maxChars);
    clipped = true;
  }
  const fence = fenceFor(shown);
  return `${fence}${language}\n${shown}\n${fence}${clipped ? "\n(Clipped: the full text is longer.)" : ""}`;
}

/**
 * A line diff of `before` against `after`, as `- ` and `+ ` lines around their unchanged ends,
 * for a card to quote. Bounded by `quotedForCard`.
 */
export function lineDiff(before: string, after: string): string {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const out: string[] = [];
  if (start > 0) out.push(`  … ${start} unchanged line${start === 1 ? "" : "s"}`);
  for (const line of a.slice(start, endA)) out.push(`- ${line}`);
  for (const line of b.slice(start, endB)) out.push(`+ ${line}`);
  const tail = a.length - endA;
  if (tail > 0) out.push(`  … ${tail} unchanged line${tail === 1 ? "" : "s"}`);
  if (out.length === 0) out.push("  (no change to the text)");
  return out.join("\n");
}

/** A name a session chose, as a card's own sentence shows it: one line, clipped, no Markdown. */
export function cardName(name: string, max = 80): string {
  const flat = name.replace(/\s+/g, " ").replace(/[`*_[\]<>#|\\]/g, "").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat || "(unnamed)";
}
