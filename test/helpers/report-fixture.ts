import { ReportBriefSchema } from "../../src/shared/protocol.ts";
import { REPORT_BRIEF_LIMITS, REPORT_LIMITS, type ReplyTarget, type ReportItem, type ReportSession } from "../../src/shared/reports.ts";

/** A report waiting to be read, from a standard session, with every later-phase field unset. */
export function mkReport(over: Partial<ReportItem> & { id: string }): ReportItem {
  const sessionId = over.sessionId ?? "s1";
  return {
    sessionId,
    taskId: null,
    repository: null,
    author: { key: `session:${sessionId}`, name: "Fix the parser", residentProfileId: null },
    title: `Report ${over.id}`,
    body: "What I found.",
    url: null,
    document: null,
    rootId: over.id,
    version: 1,
    supersededBy: null,
    createdAt: 1,
    rootCreatedAt: over.createdAt ?? 1,
    openedAt: null,
    readAt: null,
    readBy: null,
    followUpTaskId: null,
    announcedAs: null,
    announcedAt: null,
    publishedArchiveKey: null,
    countedInDigestAt: null,
    ...over,
  };
}

/**
 * Report controls for a rendered inbox, recording each call. `AttentionInbox` requires real
 * controls, so a render test passes these rather than an inert default.
 */
export function mkReportControls(
  openReportId: string | null = null,
  target: ReplyTarget = { kind: "live", sessionId: "s1" },
  mutedAuthors: ReadonlySet<string> = new Set(),
) {
  const calls: {
    toggled: string[]; markedRead: string[]; replied: string[]; followedUp: string[];
    openedDocument: string[]; published: string[]; openedArchive: string[];
    muted: string[]; markedAllRead: string[][];
  } = {
    toggled: [], markedRead: [], replied: [], followedUp: [], openedDocument: [], published: [], openedArchive: [],
    muted: [], markedAllRead: [],
  };
  return {
    calls,
    controls: {
      openReportId,
      onToggle: (report: ReportItem) => { calls.toggled.push(report.id); },
      onMarkRead: async (report: ReportItem) => { calls.markedRead.push(report.id); return null; },
      targetFor: (_report: ReportItem): ReplyTarget => target,
      sessionFor: (_report: ReportItem): ReportSession => ({ kind: "none" }),
      onReply: async (report: ReportItem) => { calls.replied.push(report.id); return null; },
      onFollowUp: async (report: ReportItem) => { calls.followedUp.push(report.id); return null; },
      onOpenDocument: (report: ReportItem) => { calls.openedDocument.push(report.id); },
      onPublish: (report: ReportItem) => { calls.published.push(report.id); },
      publishStateFor: (_report: ReportItem) => ({ busy: false, refusal: null }),
      onOpenArchive: (report: ReportItem) => { calls.openedArchive.push(report.id); },
      mutedAuthors,
      onMute: async (report: ReportItem) => { calls.muted.push(report.author.key); return null; },
      onMarkAllRead: async (ids: readonly string[]) => { calls.markedAllRead.push([...ids]); return null; },
    },
  };
}

/** The props a rendered `ReportCard` needs beyond the report, with a live target by default. */
export function reportCardProps(target: ReplyTarget = { kind: "live", sessionId: "s1" }) {
  return {
    target,
    onToggle: () => undefined,
    onMarkRead: () => undefined,
    onReply: async () => null,
    onFollowUp: async () => null,
    onOpenDocument: () => undefined,
    onPublish: () => undefined,
    onOpenArchive: () => undefined,
  };
}

/** A report with every part at its own limit, link addresses included. */
export function mkLargestReport() {
  const line = (visible: number) => {
    const open = `${"w".repeat(visible - 1)}[l](https://example.com/`;
    return `${open}${"a".repeat(REPORT_BRIEF_LIMITS.raw - open.length - 1)})`;
  };
  return {
    title: "t".repeat(REPORT_LIMITS.title),
    body: "b".repeat(REPORT_LIMITS.body),
    brief: ReportBriefSchema.parse({
      outcome: line(REPORT_BRIEF_LIMITS.outcome),
      needsYou: line(REPORT_BRIEF_LIMITS.needsYou),
      watchOut: line(REPORT_BRIEF_LIMITS.watchOut),
    }),
  };
}
