// The session detail's tab table.
//
// A pure function rather than a literal inside ConsoleDetail for the reason
// `conversationReveal` is one: three separate things read this order and none of them can
// see the others. The strip renders it left to right, Tab/Shift+Tab step through it, and
// each tab prints the keycap of the chord that also reveals it - so a tab added to the
// render but forgotten in the stepper is a tab the keyboard walks past, and a chord that
// no tab claims is a shortcut with nothing to reveal. Keeping the table in one exported
// value makes all three the same list, and makes the list itself testable without a DOM
// (this repo renders with `renderToStaticMarkup` and has no jsdom, so nothing in test/ can
// click a tab or dispatch a keydown).

import type { ActionId } from "./keybindings.ts";

export type DetailTabId =
  | "conversation"
  | "intent"
  | "queue"
  | "workflows"
  | "diff"
  | "files"
  | "scouts";

export interface DetailTab {
  id: DetailTabId;
  label: string;
  /** Attention count on the tab's face; 0 draws no pip. */
  pip: number;
  /**
   * The rebindable chord that also reveals this tab, printed on its face when keybinding
   * hints are on. Required, not optional: Gate used to be the one tab with no chord, so
   * the only way to it was the mouse or walking the whole strip. Workflows, which absorbed
   * it, carries one.
   */
  action: ActionId;
}

export interface DetailTabInputs {
  /** Open items in the session's work queue. */
  queueCount: number;
  /**
   * Agent replies to line comments that nobody has read yet.
   *
   * Deliberately not the review's queue depth: the comments still waiting to go out are the
   * human's own work, and a pip counting those would light up as they typed them. This counts
   * what arrived while they were on another tab, and expanding the thread clears it.
   */
  fileReplyCount: number;
  /**
   * Whether the `editable-intent` preview flag is on. Off, the Intent tab is not in the
   * list at all, so the strip, the stepper and the keycaps all leave it out together.
   */
  editableIntent: boolean;
  /**
   * An intent card is open for this session (phase 2), so the Intent tab's pip shows 1 and a
   * waiting card is visible without opening the inbox. Absent reads as none.
   */
  intentProposalOpen?: boolean;
}

/**
 * The tabs, in the order the strip draws them and the keyboard walks them.
 *
 * Intent sits second, right after Conversation: it is what the session is judged against,
 * so it is the next thing to read. It is behind the `editable-intent` preview flag and absent
 * while the flag is off. Workflows and Scouts follow Work queue, before the checkout's Diff
 * and Files.
 */
export function detailTabs({ queueCount, fileReplyCount, editableIntent, intentProposalOpen = false }: DetailTabInputs): DetailTab[] {
  return [
    { id: "conversation", label: "Conversation", pip: 0, action: "conversation" },
    ...(editableIntent ? [{ id: "intent", label: "Intent", pip: intentProposalOpen ? 1 : 0, action: "sessionIntent" } as const] : []),
    { id: "queue", label: "Work queue", pip: queueCount, action: "queue" },
    { id: "workflows", label: "Workflows", pip: 0, action: "sessionWorkflows" },
    { id: "scouts", label: "Scouts", pip: 0, action: "sessionScouts" },
    { id: "diff", label: "Diff", pip: 0, action: "diff" },
    { id: "files", label: "Files", pip: fileReplyCount, action: "files" },
  ];
}
