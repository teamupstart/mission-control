// The inbox's configurable categories: which kinds of row the operator lets into Inbox.
//
// Browser-safe and React-free. Agents' questions (`session_reviews`) are deliberately not a
// category: routing them into Inbox is the feature's requirement, so no setting can leave them out.

/** Every inbox category, in the order a Settings list would draw them. */
export const INBOX_CATEGORIES = [
  "sessionControl",
  "parkedMenus",
  "ensembleGates",
  "pipelines",
  "stuck",
  "waitingOnYou",
  "worktreeCleanup",
  "systemAlerts",
  "replies",
  "reports",
  "workflowRuns",
] as const;

export type InboxCategory = (typeof INBOX_CATEGORIES)[number];

/**
 * Which categories are on. A missing key means on, so an absent record, or one written before a
 * category existed, leaves every row in.
 */
export type InboxCategories = Partial<Record<InboxCategory, boolean>>;

/** Whether `category` is on: only an explicit `false` turns it off. */
export function inboxCategoryOn(categories: InboxCategories | undefined, category: InboxCategory): boolean {
  return categories?.[category] !== false;
}
