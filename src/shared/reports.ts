// Agent reports: what an agent posts with `post_report` so the operator
// can read it, said once for the daemon, the MCP child and the dashboard.
//
// Browser-safe: no `node:` import may reach this module.
//
// A report is NOT a question. It never enters `reviews`, never raises `pendingReviews`, never
// holds a completion, never counts toward the open-question limit, and Foreman never reads it.
// It lives in its own table (`reports`) and outlives the session that posted it.

import { spokenNameLabel, type SpokenNameIdentity } from "./voice-names.ts";
import type { InboxWrittenDetail } from "./inbox/written-detail.ts";
import { canMessage, type Messageable } from "./pane.ts";
import { isShippingTaskKind } from "./task.ts";
import type { ResidentRunSummary } from "./residents.ts";
import type { Session, TaskKind } from "./types.ts";

/** Bounds on what one report may carry. */
export const REPORT_LIMITS = {
  /** One line: the inbox row's heading and, in a later phase, the notification text. */
  title: 200,
  /**
   * Markdown. The report contract's own number, not borrowed from the question limit: a change
   * to how much context a question may carry must not silently change what a report may say.
   */
  body: 4000,
  url: 2000,
  /** A checkout-relative path to the attached document. */
  path: 1024,
  /** The attached document, copied into the state home when the report is posted. */
  documentBytes: 2 * 1024 * 1024,
  /**
   * The files an HTML or Markdown document links to inside its own directory, stored with it so
   * Publish as scout can archive them beside the page. A file past either bound is not stored,
   * and the published page lists it as missing.
   */
  companionFiles: 128,
  companionBytes: 16 * 1024 * 1024,
  /**
   * How many linked paths posting looks up in the checkout, in sorted order. Each lookup walks
   * the path, so a page of thousands of links to files that do not exist would otherwise stall
   * the post without storing anything. A link past this bound is not stored either.
   */
  companionLookups: 512,
} as const;

/**
 * How long each line of a report's brief may be, counted as the operator reads it: a Markdown
 * link counts as its label. `raw` bounds what is stored, link addresses included.
 */
export const REPORT_BRIEF_LIMITS = { outcome: 280, needsYou: 200, watchOut: 200, raw: 1000 } as const;

/**
 * What the posting agent wrote for the operator to read first (`report-briefs`). Each line is one
 * paragraph that may carry inline http(s) links. The agent decides what is worth a warning:
 * nothing is ever extracted from the body to fill one of these in.
 */
export interface ReportBrief {
  /** What happened or was found. */
  outcome: string;
  /** What the operator has to do, or null when the agent said nothing is needed. */
  needsYou: string | null;
  /** The one thing that would change what the operator does next. Null when there is none. */
  watchOut: string | null;
}

/** How a report left to read. Null while it is unread. */
export const REPORT_READ_BY = ["mark-read", "reply", "follow-up", "mark-all"] as const;
export type ReportReadBy = (typeof REPORT_READ_BY)[number];

/**
 * How a report's originating operator request correlation was verified (`reports.request_link_source`).
 * Append-only: pre-upgrade candidate rows have NULL and are never treated as verified proof.
 */
export const REPORT_REQUEST_LINK_SOURCES = ["explicit", "unique-open", "inherited"] as const;
export type ReportRequestLinkSource = (typeof REPORT_REQUEST_LINK_SOURCES)[number];

/** The operator's Mark read action, also available for a sole unread report without a drawn card. */
export function markReportRead<T>(id: string, post: (path: string) => T): T {
  return post(`/api/reports/${encodeURIComponent(id)}/read`);
}

/** What kind of document a report may attach. */
export const REPORT_DOCUMENT_KINDS = ["html", "markdown"] as const;
export type ReportDocumentKind = (typeof REPORT_DOCUMENT_KINDS)[number];

/**
 * How a report was announced: `back` when its session stopped within the grace period after
 * posting, `working` when the grace period ended with it still going. Stamped once by the daemon.
 */
export const REPORT_ANNOUNCEMENTS = ["back", "working"] as const;
export type ReportAnnouncement = (typeof REPORT_ANNOUNCEMENTS)[number];

/**
 * How long after a post the daemon waits to see the session stop before announcing the report as
 * still working. A post always happens mid-turn, so "back" can trail the post by up to this.
 */
export const REPORT_ANNOUNCE_GRACE_MS = 20_000;

/**
 * Who posted a report, as it was known at post time, so the report can be named after its
 * session is gone. `key` is `resident:<profileId>` for a resident, so every run of one resident
 * is one author, and `session:<sessionId>` for anything else.
 */
export interface ReportAuthor {
  /** The raw voice-on and voice-off names at post time. Older rows have just name. */
  labels?: { spoken: string; fallback: string };
  /** Present when the spoken label is a reference name. True while that label is active. */
  referenceNameActive?: boolean;
  key: string;
  name: string;
  residentProfileId: string | null;
}

/**
 * The author of a notice Mission Control itself posts (`ReportManager.postNotice`), such as the
 * one-time "skills are no longer installed globally" notice. A reserved key that no session or
 * resident key can take (those are `session:` and `resident:` prefixed), on a reserved session
 * id that names no session, so the notice has no one to reply to and nothing to follow up.
 */
export const MISSION_CONTROL_REPORT_AUTHOR: ReportAuthor = {
  key: "mission-control",
  name: "Mission Control",
  residentProfileId: null,
};
export const MISSION_CONTROL_REPORT_SESSION_ID = "mission-control";

/** Whether Mission Control itself posted this report, rather than an agent. */
export function isMissionControlNotice(report: Pick<ReportItem, "author">): boolean {
  return report.author.key === MISSION_CONTROL_REPORT_AUTHOR.key;
}

export function reportAuthorName(author: ReportAuthor, voice: boolean): string {
  return author.labels ? (voice ? author.labels.spoken : author.labels.fallback) : author.name;
}

export function reportAuthorIdentity(author: ReportAuthor, voice?: boolean): SpokenNameIdentity {
  const name = voice === undefined ? author.name : reportAuthorName(author, voice);
  const reference = author.referenceNameActive !== undefined && (voice ?? author.referenceNameActive);
  return reference ? { name, isReferenceName: true } : { name };
}

export function reportAuthorLabel(author: ReportAuthor, voice?: boolean): string {
  return spokenNameLabel(reportAuthorIdentity(author, voice));
}

export interface ReportItem {
  /** `r-<n>`: short enough for an agent to repeat back in `replaces`. */
  id: string;
  sessionId: string;
  taskId: string | null;
  /** The posting session's repository root at post time, or null when it had none. */
  repository: string | null;
  author: ReportAuthor;
  title: string;
  /** Markdown. */
  body: string;
  /** The agent's own brief. Absent on a report posted without one, which is shown as written. */
  brief?: ReportBrief;
  url: string | null;
  /** The stored copy under `<state home>/reports/<id>/<name>`, or null when none was attached. */
  document: { name: string; kind: ReportDocumentKind } | null;
  /** The first report of this chain: its own id unless it replaced another. */
  rootId: string;
  /** 1 for a first report; each replacement adds one. */
  version: number;
  /** The report that replaced this one, or null while it is the latest of its chain. */
  supersededBy: string | null;
  createdAt: number;
  /** When the chain's first report was posted, which is the place in the queue a chain keeps. */
  rootCreatedAt: number;
  /** When the operator first opened it. Recorded, never shown as a count. */
  openedAt: number | null;
  readAt: number | null;
  readBy: ReportReadBy | null;
  /** The task a follow-up started from this report (a later phase writes it). */
  followUpTaskId: string | null;
  announcedAs: ReportAnnouncement | null;
  announcedAt: number | null;
  /**
   * When a return digest counted this report, or null. The digest already told the operator about
   * it, so it raises no notification in any window afterwards: not when a stamp still pending
   * lands, and not when a window that missed its stamp reconnects, reloads, or outlives a daemon
   * restart. Held by the daemon in memory until a dashboard claims the digest, and stored from
   * then on: a restart before the claim loses the digest, so it loses the mark too.
   */
  countedInDigestAt: number | null;
  /** The linked scout, from direct submission or Publish as scout. Cleared on archive deletion. */
  publishedArchiveKey: string | null;
  /**
   * Verified originating operator request id (`focused-inbox` Phase 4). Present only when
   * `focused-inbox` is active, correlation was verified (never pre-upgrade unverified candidates),
   * and this is not a Mission Control notice. Never exposes raw binding identity.
   */
  linkedRequestId?: string;
  /**
   * Opaque conversation key (`conv:<hash>` or `req:<hash>`) verified for `linkedRequestId`.
   * Present alongside `linkedRequestId` under `focused-inbox`; never exposes raw `caller_identity`.
   */
  linkedConversationKey?: string;
}

export const REPORT_ID_PATTERN = /^r-[1-9][0-9]*$/;

/** The public id of the `n`th report. */
export function reportId(n: number): string {
  return `r-${n}`;
}

/** The number in a report id, or null when it is not one. */
export function reportNumber(id: string): number | null {
  return REPORT_ID_PATTERN.test(id) ? Number(id.slice(2)) : null;
}

export function residentAuthorKey(profileId: string): string {
  return `resident:${profileId}`;
}

export function sessionAuthorKey(sessionId: string): string {
  return `session:${sessionId}`;
}

/**
 * Whether a report is waiting to be read: not read, and not replaced by a later one. The
 * inbox lists exactly these and the to read figure counts exactly these.
 */
export function reportToRead(report: Pick<ReportItem, "readAt" | "supersededBy">): boolean {
  return report.readAt === null && report.supersededBy === null;
}

/**
 * The kind of document a checkout path names, or null when a report cannot attach it. Exactly
 * `.html` and `.md`, in any case: the two extensions the tool promises, and the two a later
 * reader and Publish as scout are built for. `.htm` and `.markdown` are refused rather than
 * quietly widening that contract.
 */
export function reportDocumentKind(path: string): ReportDocumentKind | null {
  if (/\.html$/i.test(path)) return "html";
  if (/\.md$/i.test(path)) return "markdown";
  return null;
}

/** "updated 3 times", or null for a report that replaced nothing. */
export function reportUpdatedNote(version: number): string | null {
  const times = version - 1;
  return times > 0 ? `updated ${times} time${times === 1 ? "" : "s"}` : null;
}

/**
 * When to post a report, as shipped: the part of the tool's description the operator may edit in
 * Settings > Reports (`reports.guidance`), and what Reset to default puts back.
 */
export const DEFAULT_REPORT_GUIDANCE =
  "Post a report when your operator asked you for one, or when they ask for a status update or " +
  "an update of some sort. If they ask for a scout, the scout should be the report.";

/**
 * The fixed half of the when-to-report paragraph. Unsolicited progress goes to `report_status`,
 * and anything urgent or anything the operator must decide is a question.
 */
export const REPORT_GUIDANCE_RULES =
  "Use report_status for unsolicited progress updates. Anything urgent, or anything " +
  "that needs the operator's decision, is a question: use request_input instead.";

/**
 * The most report ids one `POST /api/reports/read-all` carries. Mark all read sends the ids the
 * Reports section lists in batches of this size, so a section of any length is cleared while
 * each request stays bounded.
 */
export const REPORT_READ_ALL_BATCH = 1000;

/** The longest report guidance the operator may save. */
export const REPORT_GUIDANCE_LIMIT = 2000;

/**
 * The guidance in force: the operator's own text, or the default while none is saved. Blank
 * text counts as none, so a cleared box never leaves the tool with nothing to say.
 */
export function effectiveReportGuidance(stored: string | null | undefined): string {
  const text = stored?.trim();
  return text ? text : DEFAULT_REPORT_GUIDANCE;
}

/**
 * Effective Report writing style guidance appended under the `focused-inbox` preview, separate
 * from the operator's editable when-to-post text (`DEFAULT_REPORT_GUIDANCE`) so the full
 * 2,000-character custom budget and fixed progress/decision rules stay intact.
 */
const REPORT_STYLE_PREAMBLE =
  "When posting a report under the guidance above (such as requested results or review-worthy findings), " +
  "update the same unread result with replaces instead of posting a second one.";

const REPORT_STYLE_PRECEDENCE =
  "The operator's posting instructions above and any explicit request for more or less detail take priority.";

const REPORT_STYLE_TARGETS: Record<InboxWrittenDetail, { label: string; target: string }> = {
  concise: {
    label: "Concise",
    target:
      "Lead with the outcome, consequence, and next action in up to two short sentences, plus only indispensable evidence such as links, paths, or caveats.",
  },
  detailed: {
    label: "Detailed",
    target:
      "Lead with the outcome, consequence, and next action, then add methods, key findings, limits, and verification in around five sentences plus supporting evidence.",
  },
};

function composeReportStyle(detail: InboxWrittenDetail): string {
  const { label, target } = REPORT_STYLE_TARGETS[detail];
  return `Writing style (${label}): ${REPORT_STYLE_PREAMBLE} ${target} ${REPORT_STYLE_PRECEDENCE}`;
}

export const REPORT_STYLE_GUIDANCE: Record<InboxWrittenDetail, string> = {
  concise: composeReportStyle("concise"),
  detailed: composeReportStyle("detailed"),
};

/** The Report writing style paragraph in force for a written detail preference. */
export function effectiveReportStyle(detail: InboxWrittenDetail): string {
  return REPORT_STYLE_GUIDANCE[detail];
}

/** The when-to-report paragraph `post_report`'s description carries, with optional style guidance. */
export function postReportGuidance(stored: string | null | undefined, style?: string | null): string {
  const base = `${effectiveReportGuidance(stored)} ${REPORT_GUIDANCE_RULES}`;
  const trimmedStyle = style?.trim();
  return trimmedStyle ? `${base} ${trimmedStyle}` : base;
}

/**
 * What `post_report` says about its `brief` while `report-briefs` is on, and what
 * Settings > Reports shows the operator is added.
 */
export const REPORT_BRIEF_GUIDANCE =
  "Every report carries a brief, which is what your operator reads first; the body opens on request. " +
  "Say what happened, then what they need to do. Add watchOut only for something that would change " +
  "what they do next; background, extra findings and what you left alone belong in the body. " +
  "Put a Markdown link in the line it belongs to. The body must still make sense without the brief.";

/** What `spoken_reply` says about its `brief` while `reply-briefs` is on. */
export const REPLY_BRIEF_GUIDANCE =
  "Send a brief with every final reply: it is what your operator reads first when the reply is long, " +
  "with the full reply one press away. Give the answer, then what they need to do. Add watchOut only for " +
  "something that would change what they do next; everything else belongs in the reply. Put a Markdown " +
  "link in the line it belongs to. The reply must still make sense without the brief.";

/** The brief as plain lines, for a message or task that restates a report or reply. Empty without one. */
export function briefLines(brief: ReportBrief | undefined): string[] {
  if (!brief) return [];
  return [
    brief.outcome,
    ...(brief.needsYou ? [`For the operator: ${brief.needsYou}`] : []),
    ...(brief.watchOut ? [`Watch out: ${brief.watchOut}`] : []),
    "",
  ];
}

/** The paragraph with the default guidance: what the tool says when the daemon does not answer. */
export const REPORT_GUIDANCE = postReportGuidance(null);

/**
 * One muted author (`report_mutes`). A muted agent can still post; from the moment of the mute
 * its reports raise no notification, are left out of the inbox list, the to read figure and the
 * Away digest, and stay in its conversation. A mute never marks a report read, so unmuting brings
 * back every report still waiting.
 */
export interface ReportMute {
  /** The author key the reports carry: `resident:<profileId>` or `session:<sessionId>`. */
  authorKey: string;
  /** The author's display name when it was muted, so Settings can name it after it is gone. */
  authorName: string;
  isReferenceName?: true;
  mutedAt: number;
}

/** The muted author keys, for the fold, the notifier and the Away watcher to test against. */
export function mutedAuthorKeys(mutes: readonly Pick<ReportMute, "authorKey">[] | undefined): ReadonlySet<string> {
  return new Set((mutes ?? []).map((mute) => mute.authorKey));
}

/** The tool result: the report's id, and that nothing waits on a reply. */
export function reportReceipt(report: Pick<ReportItem, "id" | "version">): string {
  const replaced = report.version > 1 ? " It replaces your earlier report in the operator's inbox." : "";
  return (
    `Report ${report.id} posted to your operator's inbox.${replaced} Do not wait for a reply: ` +
    "carry on with your work, or end your turn if you are done. If you need to correct or update " +
    `it, post again with replaces: "${report.id}".`
  );
}

// ---- replying to a report, and following one up (Phase 3) ----

/** How long ago a report was posted, as the reply names it: "just now", "12 minutes ago". */
export function reportAgeText(createdAt: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - createdAt) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

/**
 * The message a reply delivers: a line naming the report it answers, the report restated, then
 * the operator's words. Self-contained, as an async answer is, so the agent needs no memory of
 * the report to act on the reply.
 */
export function reportReplyText(
  report: Pick<ReportItem, "id" | "title" | "body" | "brief" | "createdAt">,
  words: string,
  now: number,
): string {
  return [
    `Reply to your report '${report.title}' (${report.id}), posted ${reportAgeText(report.createdAt, now)}.`,
    "",
    "Your report:",
    report.title,
    "",
    ...briefLines(report.brief),
    report.body.trim(),
    "",
    "Your operator's reply:",
    words.trim(),
  ].join("\n");
}

/**
 * A note naming an agent's reports its operator has not read yet, or null when there are none.
 * Only reports still waiting to be read count: a read or replaced one has been dealt with.
 */
export function unseenReportsNote(
  reports: readonly Pick<ReportItem, "id" | "title" | "readAt" | "supersededBy">[],
): string | null {
  const unseen = reports.filter(reportToRead);
  if (unseen.length === 0) return null;
  const listed = unseen.map((report) => `${report.id} '${report.title}'`).join(", ");
  return unseen.length === 1
    ? `Your operator has not read your report ${listed} yet.`
    : `Your operator has not read ${unseen.length} of your reports yet: ${listed}.`;
}

/**
 * Which report "{name}, mark read" means: the report open on screen when it is that author's,
 * else the author's only report waiting to be read, else none (two or more, and none open).
 */
export function resolveMarkReadTarget<R extends Pick<ReportItem, "id" | "author" | "readAt" | "supersededBy">>(
  authorKey: string,
  reports: readonly R[],
  openReportId: string | null,
): R | null {
  const mine = reports.filter((report) => report.author.key === authorKey && reportToRead(report));
  const open = openReportId === null ? undefined : mine.find((report) => report.id === openReportId);
  if (open) return open;
  return mine.length === 1 ? mine[0]! : null;
}

/**
 * Where a reply to a report can go, which decides what its card offers:
 *
 * - `live`: a session that can take a message, the poster itself or, for a resident, the run
 *   of that resident that is running now. The card draws a reply box.
 * - `unreachable`: a standard session that has not ended but cannot take a message now (no pane
 *   to write to, or driven by a pipeline engine). It is still running, so a follow-up would start a
 *   second session beside it: the card says so and offers neither a reply nor a follow-up.
 * - `resident-not-running`: a resident with no session that can take a message. The card says so
 *   and says to launch it from the Residents drawer, as text: there is no control for it here.
 * - `gone`: a standard session that has ended (exited, or no longer present). The card offers
 *   Start a follow-up task, which
 *   dispatches a new session in the report's repository. A completed session is never resumed.
 * - `gone-no-repository`: the same, for a report that stored no repository, so no follow-up can
 *   be started from the card.
 * - `notice`: Mission Control itself posted it (`isMissionControlNotice`). There is no agent to
 *   reply to and nothing to follow up; the card offers Mark read alone.
 */
export type ReplyTarget =
  | { kind: "notice" }
  | { kind: "live"; sessionId: string }
  | { kind: "unreachable"; sessionId: string }
  | { kind: "resident-not-running" }
  | { kind: "gone" }
  | { kind: "gone-no-repository" };

/** The session fields `replyTarget` reads. */
export type ReplyTargetSession = Messageable & Pick<Session, "id" | "state"> & { task?: { id: string } | null };

/** Whether a session can take a reply now: present, not exited, and able to receive a message. */
function takesReply(session: ReplyTargetSession): boolean {
  return session.state !== "exited" && canMessage(session);
}

export function replyTarget(
  report: Pick<ReportItem, "sessionId" | "repository" | "author">,
  sessions: readonly ReplyTargetSession[],
  residentRuns: readonly Pick<ResidentRunSummary, "profileId" | "taskId">[],
): ReplyTarget {
  if (report.author.key === MISSION_CONTROL_REPORT_AUTHOR.key) return { kind: "notice" };
  const own = sessions.find((session) => session.id === report.sessionId);
  if (own && takesReply(own)) return { kind: "live", sessionId: own.id };
  const profileId = report.author.residentProfileId;
  if (profileId !== null) {
    // A resident is one author across its runs, so a reply reaches whichever run is up now.
    for (const run of residentRuns) {
      if (run.profileId !== profileId) continue;
      const current = sessions.find((session) => session.task?.id === run.taskId);
      if (current && takesReply(current)) return { kind: "live", sessionId: current.id };
    }
    return { kind: "resident-not-running" };
  }
  // Ended means exited or gone from the fleet, never merely unable to take a message: a session
  // that is still running is not replaced by a follow-up.
  if (own && own.state !== "exited") return { kind: "unreachable", sessionId: own.id };
  return report.repository ? { kind: "gone" } : { kind: "gone-no-repository" };
}

/** What a report's header offers for the session behind it. */
export type ReportSession =
  | { kind: "none" }
  | { kind: "open"; sessionId: string }
  | { kind: "ended" }
  | { kind: "resident-not-running" };

/**
 * The session **Open session** shows for a report: the one a reply would reach, else one that is
 * still running but cannot take a message, since opening it needs no composer. Mission Control's
 * own notices have no session.
 */
export function reportSession(
  report: Pick<ReportItem, "sessionId" | "repository" | "author">,
  sessions: readonly ReplyTargetSession[],
  residentRuns: readonly Pick<ResidentRunSummary, "profileId" | "taskId">[],
): ReportSession {
  const target = replyTarget(report, sessions, residentRuns);
  switch (target.kind) {
    case "notice":
      return { kind: "none" };
    case "live":
    case "unreachable":
      return { kind: "open", sessionId: target.sessionId };
    case "gone":
    case "gone-no-repository":
      return { kind: "ended" };
    case "resident-not-running": {
      // `replyTarget` reads a resident whose run cannot take a message the same as one with no run.
      const taskIds = new Set(residentRuns
        .filter((run) => run.profileId === report.author.residentProfileId)
        .map((run) => run.taskId));
      const up = sessions.filter((session) => session.state !== "exited");
      // The session that filed it first, whatever order the two are listed in.
      const running = up.find((session) => session.id === report.sessionId)
        ?? up.find((session) => session.task && taskIds.has(session.task.id));
      return running ? { kind: "open", sessionId: running.id } : { kind: "resident-not-running" };
    }
  }
}

/** Why a reply cannot be delivered, for a target that is not live. */
export function replyRefusal(target: Exclude<ReplyTarget, { kind: "live" }>, name: string): string {
  switch (target.kind) {
    case "notice":
      return "Mission Control posted this notice, so there is no one to reply to and nothing to follow up.";
    case "unreachable":
      return `${name}'s session is still running but cannot take a message from here, so it can neither be replied to nor followed up.`;
    case "resident-not-running":
      return `${name} isn't running. Launch it again from the Residents drawer to reply.`;
    case "gone":
      return "That session has ended and is never resumed. Start a follow-up task instead.";
    case "gone-no-repository":
      return "That session has ended, and the report recorded no repository to start a follow-up task in.";
  }
}

/**
 * The kind a follow-up task is filed as: the report's own task's kind when it is a shipping kind
 * (`isShippingTaskKind`), otherwise ship. A plan or pipeline task needs inputs a report does not
 * carry, a chat cannot be filed to the backlog to be dispatched as a second step, and a resident
 * is launched only from its profile.
 */
export function followUpKind(kind: TaskKind | undefined): TaskKind {
  return kind && isShippingTaskKind(kind) ? kind : "ship";
}

/** The title of a follow-up task. */
export function followUpTitle(report: Pick<ReportItem, "title">): string {
  const title = `Follow up: ${report.title}`;
  return title.length > REPORT_LIMITS.title ? `${title.slice(0, REPORT_LIMITS.title - 1)}…` : title;
}

/**
 * A follow-up task's intent: the operator's words, then the report as context. The session that
 * posted the report has ended, so the new session reads everything it needs here. The words are
 * never empty: a follow-up task is only filed with the operator's instructions.
 */
export function followUpIntent(
  report: Pick<ReportItem, "id" | "title" | "body" | "brief" | "url" | "document" | "author">,
  words: string,
): string {
  const lines = [
    words.trim(),
    "",
    `This follows up a report (${report.id}) that ${report.author.name} posted before its session ended. ` +
      "That session is not resumed; this is a new task, and the report below is its context.",
    "",
    `Report: ${report.title}`,
    "",
    ...briefLines(report.brief),
    report.body.trim(),
  ];
  if (report.url) lines.push("", `Link: ${report.url}`);
  if (report.document) lines.push("", `Attached document: ${report.document.name}`);
  return lines.join("\n");
}

/**
 * Where a report stands, as its conversation entry says it: waiting to be read, replaced by a
 * later version, or how the operator cleared it.
 */
export function reportEntryStatus(report: Pick<ReportItem, "readBy" | "readAt" | "supersededBy">): string {
  if (report.readAt !== null) {
    switch (report.readBy) {
      case "reply":
        return "Replied to";
      case "follow-up":
        return "Followed up in a new task";
      case "mark-all":
        return "Read, with Mark all read";
      case "mark-read":
      case null:
        return "Read";
    }
  }
  if (report.supersededBy !== null) return "Replaced by a later version";
  return "Waiting to be read";
}
