import { FOCUSED_INBOX_FLAG_ID, INBOX_SETTINGS_HUB_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { resolveFeatureFlag, type FeatureFlagsConfig } from "@shared/feature-flags.ts";
import { INBOX_CATEGORIES, type InboxCategory } from "@shared/inbox/categories.ts";
import { INBOX_WRITTEN_DETAIL_LABELS, type InboxWrittenDetail } from "@shared/inbox/written-detail.ts";
import type { UiConfig } from "@shared/protocol.ts";
import { settingsControls } from "@shared/settings-controls.ts";
import type { ReplyFilingMode } from "@shared/voice-replies.ts";

// Settings > Inbox as an overview and four pages (the `inbox-settings-hub` preview): which page
// owns each `inbox/*` anchor, and what each card says is in effect right now.

/** The kinds of row on the Replies & reports page. */
export const INBOX_READ_CATEGORIES: readonly InboxCategory[] = ["replies", "reports"];

/** The page a category's checkbox is on. A new category lands on Rows to answer. */
export function inboxCategorySection(category: InboxCategory): "answer" | "read" | "workflows" {
  if (category === "workflowRuns") return "workflows";
  return INBOX_READ_CATEGORIES.includes(category) ? "read" : "answer";
}

const categoryAnchors = (section: "answer" | "read" | "workflows"): string[] =>
  INBOX_CATEGORIES.filter((category) => inboxCategorySection(category) === section).map((category) => `inbox/${category}`);

/** The pages in card and tab order. Every `inbox/*` anchor lives on exactly one of them. */
export const INBOX_SETTINGS_SECTIONS = [
  {
    id: "answer",
    label: "Rows to answer",
    description: "Which asks reach the Inbox: control requests, menus, ensembles, pipelines, stuck sessions and cleanup.",
    anchors: categoryAnchors("answer"),
  },
  {
    id: "read",
    label: "Replies & reports",
    description: "Whether Replies and Reports are listed, when a reply is filed, how long it is kept, and who is muted.",
    anchors: categoryAnchors("read"),
  },
  {
    id: "previews",
    label: "Previews & summaries",
    description: "How much of a Reply or Report the Inbox shows, and AI summaries of several unread replies.",
    anchors: ["inbox/written-detail", "inbox/automatic-summaries"],
  },
  {
    id: "workflows",
    label: "Workflow runs",
    description: "How waiting workflow runs reach you: the Inbox list, the stall threshold and desktop alerts.",
    anchors: [...categoryAnchors("workflows"), "inbox/workflow-stall", "inbox/workflow-alerts"],
  },
] as const satisfies readonly { id: string; label: string; description: string; anchors: readonly string[] }[];

export type InboxSettingsSectionId = (typeof INBOX_SETTINGS_SECTIONS)[number]["id"];

/**
 * The page a deep link must open before its control can be found. Null when no page owns the anchor,
 * or when these flags do not offer its control, by the same rule Settings search uses.
 */
export function inboxSectionForAnchor(anchor: string, flags: FeatureFlagsConfig): InboxSettingsSectionId | null {
  if (!settingsControls(flags).some((control) => control.anchor === anchor)) return null;
  return INBOX_SETTINGS_SECTIONS.find((section) => (section.anchors as readonly string[]).includes(anchor))?.id ?? null;
}

/**
 * Whether Settings > Inbox draws the hub. It arranges Focused Inbox's controls, so with
 * `focused-inbox` off the panel stays the short categories list it was.
 */
export function inboxSettingsHubDrawn(flags: FeatureFlagsConfig): boolean {
  return resolveFeatureFlag(INBOX_SETTINGS_HUB_FLAG_ID, flags) && resolveFeatureFlag(FOCUSED_INBOX_FLAG_ID, flags);
}

export interface InboxSummaryInput {
  /** The categories offered under the current flags. Empty while `inbox-title-bar` is off. */
  offered: readonly InboxCategory[];
  categories: Readonly<Record<InboxCategory, boolean>>;
  /** Whether Reports are listed, from whichever switch is in force. */
  reportsListed: boolean;
  /** `paused` while a voice prerequisite is off, `null` before the voice config has loaded. */
  filing: "paused" | null | { replyFiling: ReplyFilingMode; replyRetentionDays: number };
  muted: number;
  writtenDetail: InboxWrittenDetail;
  /** `unused` while `reply-briefs` is on, whichever way the setting is saved. */
  automaticSummaries: boolean | "unused";
  workflowRuns: Pick<UiConfig["inbox"]["workflowRuns"], "alerts" | "stallMinutes">;
}

const FILING_PILLS: Record<ReplyFilingMode, string> = {
  unspoken: "Files replies not fully spoken",
  always: "Files every reply",
};
const ALERT_PILLS: Record<UiConfig["inbox"]["workflowRuns"]["alerts"], string> = {
  off: "Desktop alerts off",
  hard: "Alerts for hard blocks",
  all: "Alerts for hard blocks and stalls",
};

function listedPill(repliesOffered: boolean, replies: boolean, reports: boolean): string {
  if (!repliesOffered) return reports ? "Reports listed" : "Reports hidden";
  if (replies === reports) return replies ? "Both listed" : "Both hidden";
  return replies ? "Reports hidden" : "Replies hidden";
}

/** What each card says is in effect right now. */
export function summarizeInboxSections({
  offered,
  categories,
  reportsListed,
  filing,
  muted,
  writtenDetail,
  automaticSummaries,
  workflowRuns,
}: InboxSummaryInput): Record<InboxSettingsSectionId, readonly { text: string }[]> {
  const pills = (...texts: (string | false)[]) => texts.filter((text) => text !== false).map((text) => ({ text }));
  const answer = offered.filter((category) => inboxCategorySection(category) === "answer");
  const runsOffered = offered.includes("workflowRuns");
  const days = filing !== null && filing !== "paused" ? filing.replyRetentionDays : 0;
  return {
    answer: pills(
      `${answer.filter((category) => categories[category]).length} of ${answer.length} shown`,
      "Questions always shown",
    ),
    read: pills(
      listedPill(offered.includes("replies"), categories.replies, reportsListed),
      filing === "paused" ? "Reply filing paused" : filing === null ? "Loading reply filing…" : FILING_PILLS[filing.replyFiling],
      days > 0 && `Kept ${days} ${days === 1 ? "day" : "days"}`,
      muted > 0 && `${muted} muted`,
    ),
    previews: pills(
      INBOX_WRITTEN_DETAIL_LABELS[writtenDetail],
      automaticSummaries === "unused" ? "AI summaries not used" : automaticSummaries ? "AI summaries on" : "AI summaries off",
    ),
    workflows: pills(
      runsOffered && (categories.workflowRuns ? "Listed" : "Hidden"),
      runsOffered && `Stalled after ${workflowRuns.stallMinutes} min`,
      ALERT_PILLS[workflowRuns.alerts],
    ),
  };
}
