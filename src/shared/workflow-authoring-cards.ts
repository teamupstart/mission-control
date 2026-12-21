// The daemon's workflow authoring cards (Phase 4 of docs/plans/mcp-workflow-authoring/): the
// review a session's carded `workflow_library` request raises, and what became of it.
//
// A card is an `input` review whose one decision has this module's id, so every reader that has
// only the review (the Inbox fold, the agent-ask predicates, the orphan sweep) can tell it from an
// agent's own question without reading the proposal store. A session cannot raise one through
// `request_input`, whose decision id is always `q`.
import { lineDiff as sharedLineDiff, type LineDiffRow } from "./line-diff.ts";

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

/** Unchanged lines a card's diff keeps on each side of a change. */
const DIFF_CONTEXT = 2;
/** The largest changed span a card's diff walks line by line; anything bigger cannot fit anyway. */
const DIFF_MAX_CELLS = 4_000_000;

/**
 * A line diff of `before` against `after` for a card to quote: hunks of `- ` and `+ ` lines, each
 * with up to two unchanged lines around it, and every longer unchanged run folded to one
 * `… N unchanged lines` line. Distant edits each keep their own hunk, so padding at the top of a
 * text cannot push a later change out of view. A caller checks `fitsOnCard` before raising a card
 * with it, and refuses rather than let `quotedForCard` clip the change the operator approves.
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
  const middleA = a.slice(start, endA);
  const middleB = b.slice(start, endB);
  // The shared differ walks the changed span only; a span too large for a card is shown whole,
  // removed then added, which `fitsOnCard` then refuses.
  const middle: LineDiffRow[] = (middleA.length + 1) * (middleB.length + 1) <= DIFF_MAX_CELLS
    ? rowsOf(middleA, middleB)
    : [...middleA.map((text) => ({ kind: "removed" as const, text })), ...middleB.map((text) => ({ kind: "added" as const, text }))];
  const rows: LineDiffRow[] = [
    ...a.slice(0, start).map((text) => ({ kind: "kept" as const, text })),
    ...middle,
    ...a.slice(endA).map((text) => ({ kind: "kept" as const, text })),
  ];
  if (!rows.some((row) => row.kind !== "kept")) return "  (no change to the text)";
  const out: string[] = [];
  for (let i = 0; i < rows.length;) {
    const row = rows[i]!;
    if (row.kind !== "kept") {
      out.push(`${row.kind === "removed" ? "-" : "+"} ${row.text}`);
      i++;
      continue;
    }
    let j = i;
    while (j < rows.length && rows[j]!.kind === "kept") j++;
    const lead = i === 0 ? 0 : DIFF_CONTEXT;
    const trail = j === rows.length ? 0 : DIFF_CONTEXT;
    const run = j - i;
    if (run <= lead + trail + 1) {
      for (let k = i; k < j; k++) out.push(`  ${rows[k]!.text}`);
    } else {
      for (let k = i; k < i + lead; k++) out.push(`  ${rows[k]!.text}`);
      const folded = run - lead - trail;
      out.push(`  … ${folded} unchanged line${folded === 1 ? "" : "s"}`);
      for (let k = j - trail; k < j; k++) out.push(`  ${rows[k]!.text}`);
    }
    i = j;
  }
  return out.join("\n");
}

/** The shared differ's rows for two non-empty line lists, keeping the blank lines it would drop. */
function rowsOf(before: string[], after: string[]): LineDiffRow[] {
  if (before.length === 0) return after.map((text) => ({ kind: "added" as const, text }));
  if (after.length === 0) return before.map((text) => ({ kind: "removed" as const, text }));
  // `line-diff.ts` drops one trailing newline, which would lose a final blank line here, so both
  // sides end with one sentinel line that is always kept, and it is dropped again.
  const sentinel = "\u0000";
  const rows = sharedLineDiff([...before, sentinel].join("\n"), [...after, sentinel].join("\n"));
  if (rows[rows.length - 1]?.text === sentinel) rows.pop();
  return rows;
}

/** Whether `text` shows whole on a card, inside `quotedForCard`'s limits. */
export function fitsOnCard(text: string): boolean {
  const { lines, chars } = WORKFLOW_AUTHORING_QUOTE_LIMITS;
  return text.split("\n").length <= lines && text.length <= chars;
}

/** A name a session chose, as a card's own sentence shows it: one line, clipped, no Markdown. */
export function cardName(name: string, max = 80): string {
  const flat = name.replace(/\s+/g, " ").replace(/[`*_[\]<>#|\\]/g, "").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat || "(unnamed)";
}
