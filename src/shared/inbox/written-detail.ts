import type { UiConfig } from "../protocol.ts";

// Inbox written detail preference: how much written detail Inbox previews and future agent
// Report guidance target. Browser-safe and React-free.

/** Operator-selected written detail level for Inbox previews and new-session Report guidance. */
export const INBOX_WRITTEN_DETAILS = ["concise", "detailed"] as const;
export type InboxWrittenDetail = (typeof INBOX_WRITTEN_DETAILS)[number];

/** Concise is the default for fresh and upgraded installations when `focused-inbox` is on. */
export const DEFAULT_INBOX_WRITTEN_DETAIL: InboxWrittenDetail = "concise";

export const INBOX_WRITTEN_DETAIL_LABELS: Record<InboxWrittenDetail, string> = {
  concise: "Concise",
  detailed: "Detailed",
};

export function isInboxWrittenDetail(value: unknown): value is InboxWrittenDetail {
  return typeof value === "string" && (INBOX_WRITTEN_DETAILS as readonly string[]).includes(value);
}

/**
 * Pure merge of a partial Inbox preference patch (`writtenDetail`, `automaticSummaries`, and/or
 * individual category overrides) onto an existing Inbox config, preserving untouched sibling
 * fields and categories. Shared by both the daemon (`src/server/ui-config.ts`) and dashboard
 * (`src/web/lib/uiConfig.ts`).
 */
export function mergeInboxConfig<
  TCategories extends Record<string, boolean>,
  TInbox extends {
    writtenDetail: InboxWrittenDetail;
    automaticSummaries: boolean;
    categories: TCategories;
    workflowRuns?: UiConfig["inbox"]["workflowRuns"];
  },
>(
  base: TInbox,
  patch: {
    workflowRuns?: Partial<UiConfig["inbox"]["workflowRuns"]>;
    writtenDetail?: InboxWrittenDetail;
    automaticSummaries?: boolean;
    categories?: Partial<TCategories>;
  } | undefined,
): TInbox {
  if (!patch) return base;
  return {
    ...base,
    ...(patch.workflowRuns && { workflowRuns: { ...base.workflowRuns, ...patch.workflowRuns } }),
    ...(patch.writtenDetail !== undefined ? { writtenDetail: patch.writtenDetail } : {}),
    ...(patch.automaticSummaries !== undefined ? { automaticSummaries: patch.automaticSummaries } : {}),
    categories: patch.categories ? { ...base.categories, ...patch.categories } : base.categories,
  };
}
