import { isWorkflowRunCard } from "@shared/workflow-v2/cards.ts";
import { blockedSessionItemId, type SnoozedReminder } from "@shared/inbox/fold.ts";
import { repoLeaf } from "./format.ts";
import { latestLaunchFailure } from "@shared/launch-failure.ts";
import { inboxListPreview, inboxListSnippet } from "@shared/inbox/preview.ts";
import { replyRow } from "@shared/inbox/reply-briefs.ts";
import {
  buildReplyGroupLocalSummary,
  byFilingOrder,
  replyBatchSnapshotToken,
  voiceReplyGroupCardKey,
  voiceReplyGroupKey,
  type ReplyGroupLocalSummary,
} from "@shared/inbox/reply-groups.ts";
import { DEFAULT_INBOX_WRITTEN_DETAIL, type InboxWrittenDetail } from "@shared/inbox/written-detail.ts";
import type { ReportItem } from "@shared/reports.ts";
import { replyTitle, type VoiceReplyItem } from "@shared/voice-replies.ts";
import type { AttentionFold, AttentionItem } from "./attention.ts";
import type { SnoozedQuestion } from "./review-snooze.ts";
import { STUCK_RULE_LABELS } from "./stall-actions.ts";

/**
 * The unified split inbox: every row the inbox holds as one entry in
 * one list, so a detail pane can show the one that is selected and move on to the next when it
 * leaves. Pure: the component owns selection; this module owns what the list is and in what order.
 *
 * A row of several questions becomes one entry per question, and an author's reports one entry per
 * report, so each can be selected, answered and left on its own. The entry carries the item
 * narrowed to that one question or report, which is what the pane draws: the same card the stacked
 * inbox draws, holding one thing. Narrowing a row of questions also narrows its Dismiss to that
 * question, because a row's dismissal keys are one per question (`attentionDismissalKeys`).
 */

export const INBOX_SPLIT_TABS = ["all", "answer", "read", "snoozed"] as const;
export type InboxSplitTab = (typeof INBOX_SPLIT_TABS)[number];

export const INBOX_SPLIT_TAB_LABELS: Record<InboxSplitTab, string> = {
  all: "All",
  answer: "To answer",
  read: "To read",
  snoozed: "Snoozed",
};

/**
 * Where an entry sits in the list. `answer` is settled from the pane; `elsewhere` is a row whose
 * answer lives on another page (a dossier, a run, the session itself), so the pane summarises it
 * and links there; `notice` is a dispatch that did not start, owed no answer and listed under All
 * only; `pinned` is a report a notification opened that the inbox does not list.
 */
export type InboxSplitGroup = "pinned" | "answer" | "elsewhere" | "notice" | "read" | "snoozed";

/** Rows the pane can only summarise: each is settled on the page its button opens. */
export const ELSEWHERE_KINDS: ReadonlySet<AttentionItem["kind"]> = new Set([
  "ensemble_decision",
  "pipeline_commission",
  "session_blocked",
  "parked_finalization",
]);

export const INBOX_SPLIT_KIND_LABELS: Record<AttentionItem["kind"] | "snoozed" | "snoozedReminder" | "pinned", string> = {
  session_reviews: "Question",
  session_control_request: "Permission",
  authoring_card: "Approval",
  workflow_run: "Workflow run",
  session_dialog: "Parked on a menu",
  ensemble_decision: "Decision",
  pipeline_commission: "Pipeline",
  pipeline_halt: "Pipeline halt",
  session_blocked: "Waiting on you",
  session_stuck: "Stuck",
  session_context: "Did not fit",
  parked_finalization: "Stuck finalization",
  worktree_cleanup: "Worktree cleanup",
  system_alert: "System alert",
  launch_failure: "Did not start",
  voice_replies: "Reply",
  agent_reports: "Report",
  snoozed: "Snoozed",
  snoozedReminder: "Snoozed",
  pinned: "Report",
};

export function inboxItemLabel(item: AttentionItem): string {
  return item.kind === "session_dialog" && item.policy === "permission"
    ? "Permission request"
    : item.kind === "authoring_card" && isWorkflowRunCard(item.review) ? INBOX_SPLIT_KIND_LABELS.session_reviews
    : INBOX_SPLIT_KIND_LABELS[item.kind];
}

export function inboxEntryLabel(entry: InboxSplitEntry): string {
  return entry.type === "item" ? inboxItemLabel(entry.item) : INBOX_SPLIT_KIND_LABELS[entry.type];
}

interface EntryBase {
  /** Stable across updates of the same thing, so the selection survives a re-fold. */
  key: string;
  group: InboxSplitGroup;
  title: string;
  /** Optional single-line preview under `focused-inbox` for Replies and Reports. */
  preview?: string | null;
  /** When it arrived, for the age column; null when the row carries no time. */
  at: number | null;
}

export type InboxSplitEntry =
  | (EntryBase & {
      type: "item";
      group: "answer" | "elsewhere" | "notice" | "read";
      /** The fold's row narrowed to this one question or report. */
      item: AttentionItem;
      /** "1 of 2" for a session's questions, null otherwise. */
      position: string | null;
      unread: boolean;
      /**
       * Other report ids this row stands for: an earlier version of its chain that a notification
       * opened, which the row (holding the latest) shows in its place.
       */
      aliases: readonly string[];
    })
  | (EntryBase & { type: "snoozed"; group: "snoozed"; snoozed: SnoozedQuestion })
  | (EntryBase & { type: "snoozedReminder"; group: "snoozed"; reminder: SnoozedReminder })
  | (EntryBase & { type: "pinned"; group: "pinned"; report: ReportItem });

/**
 * The session a row is about, for the list's follow-on rule: a row from the same session as the
 * row above it in its group draws the session name muted. Null for a row about no session.
 */
export function entrySubjectKey(entry: InboxSplitEntry): string | null {
  switch (entry.type) {
    case "pinned":
      return entry.report.sessionId;
    case "snoozed":
      return entry.snoozed.session.id;
    case "snoozedReminder":
      return "session" in entry.reminder ? entry.reminder.session.id : null;
    case "item": {
      const { item } = entry;
      if ("session" in item) return item.session.id;
      if (item.kind === "authoring_card") return item.review.sessionId;
      if (item.kind === "agent_reports") return item.reports[0]?.sessionId ?? null;
      if (item.kind === "voice_replies") return item.replies.at(-1)?.sessionId ?? item.replies[0]?.sessionId ?? null;
      return null;
    }
  }
}

/** Whether each entry repeats the session of the entry above it, as the list groups them. */
export function followOnEntries(entries: readonly InboxSplitEntry[], headingFor: (entry: InboxSplitEntry) => string): ReadonlySet<string> {
  const keys = new Set<string>();
  entries.forEach((entry, index) => {
    const above = entries[index - 1];
    if (!above || headingFor(above) !== headingFor(entry)) return;
    const subject = entrySubjectKey(entry);
    if (subject !== null && subject === entrySubjectKey(above)) keys.add(entry.key);
  });
  return keys;
}

export function itemTitle(item: AttentionItem): string {
  switch (item.kind) {
    case "ensemble_decision":
      return "Every candidate has settled";
    case "workflow_run":
      // The cause leads: a row cut short keeps why the run stopped and gives up the workflow's name.
      return [
        item.attention.cause.charAt(0).toUpperCase() + item.attention.cause.slice(1),
        item.run.repoRoot && repoLeaf(item.run.repoRoot),
        item.run.workflowName,
      ].filter(Boolean).join(" · ");
    case "session_reviews":
      return item.reviews[0]?.title ?? "Question";
    case "authoring_card":
      return item.review.title;
    case "session_control_request":
      return "Asks to control your other sessions";
    case "session_dialog":
      return item.prompt ?? "Parked on a menu in its terminal";
    case "pipeline_commission":
      return item.attention.title;
    case "pipeline_halt":
      return item.reason;
    case "session_blocked":
      return item.activity ?? "Reported that it is waiting on you";
    case "session_stuck":
      return STUCK_RULE_LABELS[item.stall.kind];
    case "session_context":
      return "Its last turn did not fit the model's context window";
    case "parked_finalization":
      return item.error;
    case "worktree_cleanup": {
      const count = item.state.issues.length;
      return `${count} ${count === 1 ? "worktree needs" : "worktrees need"} your decision`;
    }
    case "system_alert":
      return item.notification.title;
    case "launch_failure":
      return latestLaunchFailure(item.group).error ?? "The dispatch failed without a reason.";
    case "voice_replies":
      return item.replies.at(-1) ? replyTitle(item.replies.at(-1)!.text) : "Reply";
    case "agent_reports":
      return item.reports[0]?.title ?? "Report";
  }
}

export function itemAt(item: AttentionItem): number | null {
  if (item.kind === "workflow_run") return item.attention.since;
  if (item.kind === "session_stuck") return item.stall.since ?? null;
  if (item.kind === "session_context") return item.notice.at;
  if (item.kind === "system_alert") return item.notification.lastSeenAt;
  if (item.kind === "worktree_cleanup") {
    const earliestDetected = item.state.issues.reduce<number | null>(
      (min, issue) => (min === null || issue.detectedAt < min ? issue.detectedAt : min),
      null,
    );
    return item.state.qaHistory.at(-1)?.answeredAt ?? earliestDetected ?? item.state.lastSweepAt ?? null;
  }
  if (item.kind === "authoring_card") return item.review.createdAt;
  if (item.kind === "launch_failure") return latestLaunchFailure(item.group).launchFailure?.at ?? null;
  return null;
}

/** A snoozed row's own line: what it is, and when it last had something to say. */
function reminderLine(reminder: SnoozedReminder): Pick<EntryBase, "title" | "at"> {
  switch (reminder.kind) {
    case "workflow_run":
      return { title: reminder.run.workflowName, at: reminder.attention.since };
    case "session_stuck":
      return { title: STUCK_RULE_LABELS[reminder.stall.kind], at: reminder.stall.since ?? null };
    case "system_alert":
      return { title: reminder.notification.title, at: reminder.notification.lastSeenAt };
  }
}

interface CachedListPreview {
  text: string;
  title: string;
  detail: InboxWrittenDetail;
  briefs: boolean;
  preview: string | null;
}

// Reuse list-row previews across unrelated Inbox renders while keeping cache lifetimes bound to
// the underlying Reply/Report objects.
const listPreviewCache = new WeakMap<object, CachedListPreview>();

function cachedReportPreview(report: ReportItem, detail: InboxWrittenDetail, briefs: boolean): string | null {
  const { body: text, title } = report;
  const hit = listPreviewCache.get(report);
  if (hit && hit.text === text && hit.title === title && hit.detail === detail && hit.briefs === briefs) return hit.preview;
  const preview = briefs ? inboxListSnippet(text, detail, title, report.brief) : inboxListPreview(text, detail, title);
  listPreviewCache.set(report, { text, title, detail, briefs, preview });
  return preview;
}

const MAX_GROUP_SUMMARY_CACHE = 256;
const groupSummaryCache = new Map<string, ReplyGroupLocalSummary>();

/**
 * Bounded cache for local conversation summaries, keyed strictly by opaque groupKey + snapshot
 * token + writtenDetail + asWritten so ANY membership change (arrival, removal during composition,
 * follow-up stamp, truncation, or a detail or `report-briefs` toggle) invalidates immediately.
 */
export function cachedReplyGroupSummary(
  groupKey: string,
  snapshotToken: string,
  replies: readonly VoiceReplyItem[],
  detail: InboxWrittenDetail,
  asWritten: boolean,
): ReplyGroupLocalSummary {
  const cacheKey = `${groupKey}|${snapshotToken}|${detail}|${asWritten}`;
  const hit = groupSummaryCache.get(cacheKey);
  if (hit) return hit;
  const summary = buildReplyGroupLocalSummary(replies, detail, asWritten);
  if (groupSummaryCache.size >= MAX_GROUP_SUMMARY_CACHE) {
    const oldest = groupSummaryCache.keys().next().value;
    if (oldest !== undefined) groupSummaryCache.delete(oldest);
  }
  groupSummaryCache.set(cacheKey, summary);
  return summary;
}

const replyRowCache = new Map<string, ReturnType<typeof replyRow>>();

/** `replyRow`, cached as the summaries are. A filed reply's brief never changes, so the token covers it. */
function cachedReplyRow(groupKey: string, snapshotToken: string, replies: readonly VoiceReplyItem[], detail: InboxWrittenDetail) {
  const cacheKey = `${groupKey}|${snapshotToken}|${detail}`;
  const hit = replyRowCache.get(cacheKey);
  if (hit) return hit;
  const row = replyRow(replies, detail);
  if (replyRowCache.size >= MAX_GROUP_SUMMARY_CACHE) replyRowCache.delete(replyRowCache.keys().next().value!);
  replyRowCache.set(cacheKey, row);
  return row;
}

/** Clear cached group summaries (e.g. on preview shutdown or reconnect). */
export function clearReplyGroupSummaryCache(): void {
  replyRowCache.clear();
  groupSummaryCache.clear();
}

/**
 * Every entry, in list order: a notification's report first, then what can be settled from the
 * pane in the fold's own section order, then what opens elsewhere, then reports, then snoozed.
 */
export function inboxSplitEntries(
  fold: AttentionFold,
  snoozed: readonly SnoozedQuestion[],
  pinned: ReportItem | null,
  options?: { focusedInbox?: boolean; writtenDetail?: InboxWrittenDetail; reportBriefs?: boolean; replyBriefs?: boolean },
): InboxSplitEntry[] {
  const focusedInbox = options?.focusedInbox === true;
  const writtenDetail = options?.writtenDetail ?? DEFAULT_INBOX_WRITTEN_DETAIL;
  const reportBriefs = focusedInbox && options?.reportBriefs === true;
  const replyBriefs = focusedInbox && options?.replyBriefs === true;
  const answer: InboxSplitEntry[] = [];
  const elsewhere: InboxSplitEntry[] = [];
  const notices: InboxSplitEntry[] = [];
  const read: InboxSplitEntry[] = [];
  for (const item of fold.items) {
    if (item.kind === "session_reviews") {
      item.reviews.forEach((review, index) => {
        const narrowed: AttentionItem = { ...item, reviews: [review] };
        answer.push({
          type: "item",
          key: `review:${review.id}`,
          group: "answer",
          item: narrowed,
          title: review.title,
          at: review.createdAt,
          position: item.reviews.length > 1 ? `${index + 1} of ${item.reviews.length}` : null,
          unread: false,
          aliases: [],
        });
      });
      continue;
    }
    if (item.kind === "voice_replies") {
      if (focusedInbox || item.conversationGrouped) {
        if (item.replies.length === 0) continue;
        const groupKey = item.groupKey ?? voiceReplyGroupKey(item.replies[0]!);
        const cardKey = item.conversationGrouped ? item.id : voiceReplyGroupCardKey(groupKey);
        const snapshotToken = item.snapshotToken ?? replyBatchSnapshotToken(groupKey, item.replies);
        const ordered = [...item.replies].sort(byFilingOrder);
        let row: ReturnType<typeof replyRow>;
        if (replyBriefs) {
          row = cachedReplyRow(groupKey, snapshotToken, ordered, writtenDetail);
        } else {
          const { listTitle, listPreview } = cachedReplyGroupSummary(groupKey, snapshotToken, item.replies, writtenDetail, reportBriefs);
          row = { title: listTitle, preview: listPreview };
        }
        read.push({
          type: "item",
          key: cardKey,
          group: "read",
          item: { ...item, groupKey, conversationGrouped: true, snapshotToken },
          title: row.title,
          ...(row.preview ? { preview: row.preview } : {}),
          at: ordered.at(-1)!.filedAt,
          position: item.replies.length > 1 ? `${item.replies.length} unread replies` : null,
          unread: true,
          aliases: item.replies.map((reply) => "voice-reply:" + reply.id),
        });
        continue;
      }
      // Legacy mode (`focused-inbox` off): one entry per Reply, ahead of Reports.
      for (const reply of item.replies) {
        const title = replyTitle(reply.text);
        read.push({
          type: "item",
          key: "voice-reply:" + reply.id,
          group: "read",
          item: { ...item, replies: [reply] },
          title,
          at: reply.filedAt,
          position: null,
          unread: true,
          aliases: [],
        });
      }
      continue;
    }
    if (item.kind === "agent_reports") {
      for (const report of item.reports) {
        const preview = focusedInbox ? cachedReportPreview(report, writtenDetail, reportBriefs) : undefined;
        const pairedReply = focusedInbox ? item.pairedReplies?.[report.id] ?? null : null;
        // Keyed by chain, so a report replaced under the operator keeps its place and selection.
        read.push({
          type: "item",
          key: `report:${report.rootId}`,
          group: "read",
          item: {
            ...item,
            reports: [report],
            pairedReplies: pairedReply ? { [report.id]: pairedReply } : undefined,
          },
          title: report.title,
          ...(preview ? { preview } : {}),
          at: report.createdAt,
          position: pairedReply ? "+ reply" : null,
          unread: report.readAt === null,
          aliases: pairedReply ? ["voice-reply:" + pairedReply.id] : [],
        });
      }
      continue;
    }
    const group = item.kind === "launch_failure" ? "notice" : ELSEWHERE_KINDS.has(item.kind) ? "elsewhere" : "answer";
    (group === "notice" ? notices : group === "elsewhere" ? elsewhere : answer).push({
      type: "item",
      key: item.id,
      group,
      item,
      title: itemTitle(item),
      at: itemAt(item),
      position: null,
      unread: false,
      aliases: [],
    });
  }
  const later: InboxSplitEntry[] = snoozed.map((entry) => ({
    type: "snoozed",
    key: `snoozed:${entry.review.id}`,
    group: "snoozed",
    snoozed: entry,
    title: entry.review.title,
    at: entry.review.createdAt,
  }));
  const reminders = [...fold.snoozedStuck ?? [], ...fold.snoozedWorkflowRuns ?? [], ...fold.snoozedSystemAlerts ?? []];
  for (const reminder of reminders.sort((a, b) => a.until - b.until)) {
    later.push({
      type: "snoozedReminder",
      key: `snoozed:${reminder.id}`,
      group: "snoozed",
      reminder,
      ...reminderLine(reminder),
    });
  }
  // One row per report: a notification's report the Reports rows already hold (its chain is
  // listed) is that row, never a second one above it. The row answers to the notification's
  // report id too, so opening an earlier version selects the row holding the latest.
  const chainRow = pinned
    ? read.findIndex((entry) => entry.type === "item" && entry.item.kind === "agent_reports" && entry.item.reports[0]?.rootId === pinned.rootId)
    : -1;
  if (pinned && chainRow >= 0) {
    const row = read[chainRow]!;
    if (row.type === "item" && entryReport(row)?.id !== pinned.id) read[chainRow] = { ...row, aliases: [...row.aliases, pinned.id] };
  }
  const pinnedPreview = pinned && focusedInbox ? cachedReportPreview(pinned, writtenDetail, reportBriefs) : undefined;
  const top: InboxSplitEntry[] = pinned && chainRow < 0
    ? [{ type: "pinned", key: `pinned:${pinned.id}`, group: "pinned", report: pinned, title: pinned.title, ...(pinnedPreview ? { preview: pinnedPreview } : {}), at: pinned.createdAt }]
    : [];
  return [...top, ...answer, ...elsewhere, ...notices, ...read, ...later];
}

/** The entries a tab lists. A notification's report is listed on every tab but Snoozed. */
export function entriesForTab(entries: readonly InboxSplitEntry[], tab: InboxSplitTab): InboxSplitEntry[] {
  switch (tab) {
    case "all":
      return [...entries];
    case "answer":
      return entries.filter((entry) => entry.group === "pinned" || entry.group === "answer" || entry.group === "elsewhere");
    case "read":
      return entries.filter((entry) => entry.group === "pinned" || entry.group === "read");
    case "snoozed":
      return entries.filter((entry) => entry.group === "snoozed");
  }
}

/** How many entries each tab lists, not counting a notification's report. */
export function inboxSplitTabCounts(entries: readonly InboxSplitEntry[]): Record<InboxSplitTab, number> {
  const listed = entries.filter((entry) => entry.group !== "pinned");
  return {
    all: listed.length,
    answer: listed.filter((entry) => entry.group === "answer" || entry.group === "elsewhere").length,
    read: listed.filter((entry) => entry.group === "read").length,
    snoozed: listed.filter((entry) => entry.group === "snoozed").length,
  };
}

/**
 * The entry to select once `gone` has left the list: the one that followed it, or, when it was
 * the last, the top of the list, or null when nothing is left. `previous` is the list as it was
 * before `gone` left, and `present` the list now, both in the order the operator sees. Followers
 * are tried in their old order, so answering several things that leave together still lands on
 * the first one still there.
 */
export function successorKey(previous: readonly string[], gone: string, present: readonly string[]): string | null {
  const still = new Set(present);
  const at = previous.indexOf(gone);
  if (at >= 0) for (let i = at + 1; i < previous.length; i += 1) if (still.has(previous[i]!)) return previous[i]!;
  return present[0] ?? null;
}

/** The key `delta` places from `current` in `order`, held at either end; the first when none is selected. */
export function stepKey(order: readonly string[], current: string | null, delta: number): string | null {
  if (order.length === 0) return null;
  const at = current === null ? -1 : order.indexOf(current);
  if (at < 0) return order[0]!;
  return order[Math.min(order.length - 1, Math.max(0, at + delta))]!;
}

/** The slice of a `KeyboardEvent` that decides whether it steps the inbox list. */
export interface InboxStepKeyEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented: boolean;
  target: { closest(selector: string): unknown } | null;
}

/** Fields that take typed text, so no navigation key may be read as a command there. */
const TEXT_ENTRY = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";
/** Composite widgets that own the arrow keys themselves (a nested listbox, a menu, a radio group). */
const ARROW_WIDGETS = [
  "[role='listbox']", "[role='menu']", "[role='menubar']", "[role='radiogroup']", "[role='combobox']",
  "[role='slider']", "[role='spinbutton']", "[role='tree']", "[role='treegrid']", "[role='grid']",
  "[role='textbox']", "[role='searchbox']",
].join(", ");

/**
 * Which way a key steps the inbox list: `1` down, `-1` up, `0` when it is not a step.
 *
 * J and K step from anywhere in the split view but a text field. ArrowDown and ArrowUp step the
 * same way, so the list answers to the arrows wherever focus is (a tab, a row, the pane), with
 * four exceptions that keep a control's own keys working: a modifier held (Shift too, which
 * extends a selection), a key a control already handled (`defaultPrevented`), a widget that uses
 * the arrows itself (`ownList` is the one inbox listbox, which does not count), and a keyboard
 * focused scroll region such as a code block (`inScrollRegion`), which the arrows scroll. Left and
 * Right are never read, so the tablist keeps them.
 */
export function inboxStepDelta(
  event: InboxStepKeyEvent,
  scope: { ownList: unknown; inScrollRegion: (target: InboxStepKeyEvent["target"]) => boolean },
): -1 | 0 | 1 {
  if (event.metaKey || event.ctrlKey || event.altKey) return 0;
  const target = event.target;
  if (target?.closest(TEXT_ENTRY)) return 0;
  if (event.key === "j" || event.key === "J") return 1;
  if (event.key === "k" || event.key === "K") return -1;
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return 0;
  if (event.shiftKey || event.defaultPrevented) return 0;
  const widget = target?.closest(ARROW_WIDGETS) ?? null;
  if (widget !== null && widget !== scope.ownList) return 0;
  if (scope.inScrollRegion(target)) return 0;
  return event.key === "ArrowDown" ? 1 : -1;
}

/** Snapshot of the split Inbox view so navigating to Inbox settings and returning preserves state. */
export interface InboxViewBookmark {
  tab: InboxSplitTab;
  selected: string | null;
  /** Preserve an expired request's empty pane without replaying the notification. */
  missedDialog?: boolean;
  detail: boolean;
  listScrollTop: number;
  paneScrollTop: number;
  /** The invoking control to re-focus when returning from Settings > Inbox, if still available. */
  focusTarget?: "inbox-settings" | "selected-row";
}

/**
 * How the Inbox was asked to open: App's inbox state.
 *
 * `sessionTargeted` marks an open that stands for one session (under the `inbox-title-bar`
 * preview: `i` in a conversation, the conversation's question badge and Answer, the Residents
 * drawer's ask row). `focusItemId` is the review id an Answer stands for. Every other open - a
 * notification, the title-bar mark, `i` with no conversation, `e`, and every open with the
 * preview off - leaves both unset.
 */
export interface InboxOpen {
  focusSessionId: string | null;
  focusItemId?: string;
  sessionTargeted?: boolean;
  /** The entry to select when it is listed: the `did not start` figure opens on its newest row. */
  focusEntryKey?: string;
  /** Each notification click is a new selection. A null key means it already expired. */
  dialogTarget?: { key: string | null };
  /** Restored split-view state when returning from Settings > Inbox. */
  restoreView?: InboxViewBookmark;
}

/** Which order `initialSplitKey` picks by, and the review an Answer asked for. */
export interface InitialSplitOptions {
  /** A permission notification can only open its own row, even if it vanished after the click. */
  dialogTarget?: InboxOpen["dialogTarget"];
  /** The review id a session-targeted open asked for: the row keyed `review:<id>`. */
  focusReviewId?: string | null;
  /** A session-targeted open: the asked-for review, the session's first pending item, the top. */
  sessionTargeted?: boolean;
  /** An entry asked for by key (`InboxOpen.focusEntryKey`), selected first when it is listed. */
  focusEntryKey?: string | null;
}

/** The kinds of row that hold an action for one session (`item.session`). */
const SESSION_ACTION_KINDS: ReadonlySet<AttentionItem["kind"]> = new Set([
  "session_reviews",
  "session_control_request",
  "workflow_run",
  "session_dialog",
  "session_blocked",
  "session_stuck",
  "session_context",
]);

/** Whether an entry is a listed row holding an action for `sessionId`. A report or a snoozed row never is. */
function holdsActionFor(entry: InboxSplitEntry, sessionId: string): boolean {
  if (entry.type !== "item" || entry.group === "read" || !SESSION_ACTION_KINDS.has(entry.item.kind)) return false;
  return "session" in entry.item && entry.item.session.id === sessionId;
}

/**
 * A missing notification target leaves the pane empty. For other opens, an entry asked for
 * by key (`focusEntryKey`) wins when it is listed;
 * otherwise every open uses exactly one of two orders.
 *
 * Session-targeted (`options.sessionTargeted`): the row keyed `review:<focusReviewId>` when one
 * is asked for and listed; then the focused session's first pending item, its first listed row
 * holding an action of any kind; then the top row. An open report gets no rung of its own, so it
 * is selected only when it is the top row.
 *
 * Report-driven or untargeted (today's order, unchanged): a notification's report, then the
 * focused session's first question, then the report already open on screen, then the top of the
 * list.
 */
export function initialSplitKey(
  entries: readonly InboxSplitEntry[],
  focusSessionId: string | null,
  openReportId: string | null,
  options: InitialSplitOptions = {},
): string | null {
  if (options.dialogTarget) {
    const { key } = options.dialogTarget;
    return entries.some(entry => entry.key === key) ? key : null;
  }
  if (options.focusEntryKey) {
    const exact = entries.find((entry) =>
      entry.key === options.focusEntryKey
      || (entry.type === "item" && entry.aliases.includes(options.focusEntryKey!)));
    if (exact) return exact.key;
  }
  if (options.sessionTargeted) {
    const asked = options.focusReviewId ? `review:${options.focusReviewId}` : null;
    if (asked && entries.some((entry) => entry.key === asked)) return asked;
    const pending = focusSessionId ? entries.find((entry) => holdsActionFor(entry, focusSessionId)) : undefined;
    if (pending) return pending.key;
    return entries[0]?.key ?? null;
  }
  const pinned = entries.find((entry) => entry.type === "pinned");
  if (pinned) return pinned.key;
  if (focusSessionId) {
    const question = entries.find((entry) =>
      entry.type === "item" && entry.item.kind === "session_reviews" && entry.item.session.id === focusSessionId);
    if (question) return question.key;
  }
  if (openReportId) {
    const report = entries.find((entry) => entryHoldsReport(entry, openReportId));
    if (report) return report.key;
  }
  return entries[0]?.key ?? null;
}

/**
 * The question whose heading takes focus when the Inbox opens: the focused session's first
 * question, as the Inbox has always done, only with the `inbox-title-bar` flag off. Under the
 * preview no heading takes focus; `InboxSplitView` focuses the selected row or the pane instead.
 */
export function initialQuestionFocusId(
  fold: AttentionFold,
  focusSessionId: string | null,
  titleBar: boolean,
): string | undefined {
  if (titleBar || !focusSessionId) return undefined;
  for (const item of fold.items) {
    if (item.kind === "session_reviews" && item.session.id === focusSessionId) return item.reviews[0]?.id;
  }
  return undefined;
}

/** The paired Reply attached to a Report entry, if any (`focused-inbox` Phase 4). */
export function entryPairedReply(entry: InboxSplitEntry | undefined): VoiceReplyItem | null {
  if (!entry || entry.type !== "item" || entry.item.kind !== "agent_reports") return null;
  const report = entry.item.reports[0];
  if (!report) return null;
  return entry.item.pairedReplies?.[report.id] ?? null;
}

/** Whether an entry holds the voice Reply `replyId` (standalone, in a group, or paired with a Report). */
export function entryHoldsReply(entry: InboxSplitEntry, replyId: string): boolean {
  if (entry.type !== "item") return false;
  if (entry.item.kind === "voice_replies") {
    return entry.item.replies.some((reply) => reply.id === replyId);
  }
  if (entry.item.kind === "agent_reports") {
    return entryPairedReply(entry)?.id === replyId;
  }
  return false;
}

/** Extract the original Reply ID from a deep-link entry key (`voice-reply:<id>`), or null. */
export function extractReplyDeepLinkId(focusEntryKey: string | null | undefined): string | null {
  if (!focusEntryKey?.startsWith("voice-reply:")) return null;
  const id = focusEntryKey.slice("voice-reply:".length);
  return id || null;
}

/** The Reply ids the selected card has held, kept for as long as that card stays selected. */
export interface RetainedReplyIds {
  readonly key: string | null;
  readonly ids: readonly string[];
}

/**
 * Remember every Reply a selected card has held while it stays selected, so a Reply that left the
 * card (a peer window cleared it) still counts when the Inbox decides whether to close over its
 * saved draft. Selecting another card starts over.
 */
export function retainSelectedReplyIds(
  previous: RetainedReplyIds,
  key: string,
  current: readonly string[],
): RetainedReplyIds {
  if (previous.key !== key) return { key, ids: current };
  const merged = new Set([...previous.ids, ...current]);
  return merged.size === previous.ids.length ? previous : { key, ids: [...merged] };
}

/**
 * Whether to tell the operator that a linked Reply is unavailable. Only a link that never resolved
 * in this open: a Reply that was listed and then left (the operator cleared it, or it expired) is
 * not an unavailable link, and saying so right after their own Mark read would be wrong.
 *
 * @param seen The Reply id this open has already seen listed, if any.
 */
export function deepLinkReplyUnavailable(input: {
  deepLinkReplyId: string | null;
  listed: boolean;
  seen: string | null;
}): boolean {
  return input.deepLinkReplyId !== null && !input.listed && input.seen !== input.deepLinkReplyId;
}

/** What the Inbox decides when the selected entry settles away and leaves it with nothing to list. */
export interface EmptyCloseStart {
  /** Close now: nothing is left to read and no saved draft depends on this view. */
  closeNow: boolean;
  /** Hold the close until these Replies' saved drafts are cleared; null when not holding. */
  hold: readonly string[] | null;
}

/**
 * The decision made on the render where a Send reply or Follow-up settled the selected entry and
 * emptied the Inbox. A vanished Reply (or group member) with a saved draft must never close the
 * Inbox over that draft: when every matching draft is a send or follow-up that is still being
 * cleared, hold the close until they clear. Any other saved draft keeps the Inbox open for good.
 * Nothing happens unless the operator's own submit emptied a live (not held) fold.
 */
export function startEmptyCloseHold(input: {
  /** The settle emptied the whole inbox. */
  emptied: boolean;
  /** The fold is held (dismissals unreadable), so an empty list is not a real empty. */
  held: boolean;
  /** The operator's last submit was on the entry that just left. */
  submittedIsSelected: boolean;
  /** Any saved draft exists for a Reply of the vanished entry, matched live or by id. */
  preservedDraft: boolean;
  /** The live saved drafts for the vanished entry's Replies, with why each was saved. */
  matchedPreserved: readonly { replyId: string; reason: string | null }[];
}): EmptyCloseStart {
  if (!input.emptied || input.held || !input.submittedIsSelected) return { closeNow: false, hold: null };
  if (!input.preservedDraft) return { closeNow: true, hold: null };
  const matched = input.matchedPreserved;
  if (matched.length > 0 && matched.every((draft) => draft.reason === "reply" || draft.reason === "follow-up")) {
    return { closeNow: false, hold: matched.map((draft) => draft.replyId) };
  }
  return { closeNow: false, hold: null };
}

/**
 * Re-checked on every render while a close is held. The hold is dropped without closing as soon
 * as the list is no longer empty or the fold is held again, and the Inbox closes once every held
 * Reply's saved draft is gone while the list is still empty.
 */
export function settleEmptyCloseHold(
  hold: readonly string[] | null,
  input: { entryCount: number; held: boolean; hasDraft: (replyId: string) => boolean },
): { hold: readonly string[] | null; closeNow: boolean } {
  if (hold === null) return { hold: null, closeNow: false };
  if (input.entryCount > 0 || input.held) return { hold: null, closeNow: false };
  if (hold.every((replyId) => !input.hasDraft(replyId))) return { hold: null, closeNow: true };
  return { hold, closeNow: false };
}

/** Whether an entry shows the report `id`: the one it holds, or an earlier version it stands for. */
export function entryHoldsReport(entry: InboxSplitEntry, id: string): boolean {
  return entryReport(entry)?.id === id || (entry.type === "item" && entry.aliases.includes(id));
}

export function entryReport(entry: InboxSplitEntry | undefined): ReportItem | null {
  if (!entry) return null;
  if (entry.type === "pinned") return entry.report;
  if (entry.type === "item" && entry.item.kind === "agent_reports") return entry.item.reports[0] ?? null;
  return null;
}

/**
 * What the split view's selection follows from one render to the next: the row selected, and the
 * report the dashboard had open (App's `openReportId`) when the view last looked.
 */
export interface SplitSelection {
  selected: string | null;
  seenOpenReportId: string | null;
}

export interface SplitSelectionChange {
  selection: SplitSelection;
  /** True when the selection moved on from a settled row; false when it moved for another reason. */
  movedOn: boolean;
  /** The row now selected is not on the current tab, so the view should show All. */
  showAll: boolean;
  /** The selected row left and nothing at all is left in the inbox, on any tab. */
  emptied: boolean;
}

/**
 * The selection after the list or the open report changed, or null when it stands.
 *
 * The dashboard opening a report the list holds, by a notification click or because a
 * notification's report has just loaded, selects that report's row, so the pane shows what was
 * asked for. Then a selected row that has left (settled) hands over to its successor in `drawn`,
 * the list as last drawn (`successorKey`); when it was the last row its tab listed and other rows
 * remain, the top row of All, so the inbox moves on rather than showing an empty tab; and an empty
 * selection takes the first row unless the caller is holding it empty for a missing notification.
 */
export function nextSplitSelection(
  current: SplitSelection,
  visible: readonly InboxSplitEntry[],
  all: readonly InboxSplitEntry[],
  drawn: readonly string[],
  openReportId: string | null,
  /** The chain of the open report, when known; an earlier version of a listed chain finds its row. */
  openRootId: string | null = null,
  autoSelectFirst = true,
): SplitSelectionChange | null {
  let { selected } = current;
  let changed = false;
  let movedOn = false;
  let showAll = false;
  let listed = visible;
  if (openReportId !== current.seenOpenReportId) {
    changed = true;
    const target = openReportId === null
      ? undefined
      : all.find((entry) => entryHoldsReport(entry, openReportId))
        ?? (openRootId === null ? undefined : all.find((entry) => entryReport(entry)?.rootId === openRootId));
    if (target && target.key !== selected) {
      selected = target.key;
      if (!visible.some((entry) => entry.key === target.key)) {
        showAll = true;
        listed = all;
      }
    }
  }
  const keys = listed.map((entry) => entry.key);
  let emptied = false;
  if (selected !== null && !keys.includes(selected)) {
    // The hook can precede the menu. Keep the operator on the same wait when its
    // verified choices arrive, even if there are other rows below it.
    const dialog = listed.find(entry => entry.type === "item" && entry.item.kind === "session_dialog" &&
      blockedSessionItemId(entry.item.session.id) === selected);
    if (dialog) return { selection: { selected: dialog.key, seenOpenReportId: openReportId }, movedOn: false, showAll, emptied };
    selected = successorKey(drawn, selected, keys);
    if (selected === null && all.length > 0) {
      selected = all[0]!.key;
      showAll = true;
    }
    movedOn = selected !== null;
    emptied = all.length === 0;
    changed = true;
  } else if (selected === null && autoSelectFirst && keys.length > 0) {
    selected = keys[0]!;
    changed = true;
  }
  return changed ? { selection: { selected, seenOpenReportId: openReportId }, movedOn, showAll, emptied } : null;
}

/**
 * What the dashboard's open report is kept in step with: the selected row, the report it holds now,
 * and any other report the dashboard has opened instead.
 *
 * A report replaced under the operator keeps its row's key but not its id, so the key changes and
 * the replacement is opened in its place. A notification that opens an earlier version while the
 * row holding its replacement is selected changes only the open report, and that is part of the key
 * too, so the replacement is opened then as well. Closing the card on purpose leaves no report open,
 * which is not part of the key, so a collapsed card stays collapsed.
 */
export function reportSyncKey(selected: string | null, report: ReportItem | null, openReportId: string | null = null): string {
  const elsewhere = openReportId !== null && openReportId !== report?.id ? openReportId : "";
  return `${selected ?? ""}|${report?.id ?? ""}|${elsewhere}`;
}

/**
 * The report to toggle so the dashboard's open report matches the selection: the selected row's
 * report when it is not the one open, or the open report when the selected row holds none (so it
 * closes), or null when they already agree.
 *
 * The open report is looked up in the list, or failing that in `lastOpen`, the report the view last
 * saw open while it was listed. A row settled by a mute or a Mark read has already left the list
 * by the time the selection moves on, and it is still closed.
 */
export function reportToToggle(
  current: ReportItem | null,
  openReportId: string | null,
  all: readonly InboxSplitEntry[],
  lastOpen: ReportItem | null = null,
): ReportItem | null {
  if (current) return openReportId === current.id ? null : current;
  if (openReportId === null) return null;
  const listed = all.map(entryReport).find((report) => report?.id === openReportId);
  if (listed) return listed;
  return lastOpen?.id === openReportId ? lastOpen : null;
}
