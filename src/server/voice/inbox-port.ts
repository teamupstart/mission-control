import type { ReportItem } from "@shared/reports.ts";
import type { ReviewItem } from "@shared/types.ts";

// How the inbox's write owners tell spoken announcements that something was filed, without
// either of them depending on the voice subsystem. Each `ReviewManager` and `ReportManager` is
// handed its announcer when it is constructed; without one, both calls do nothing. A failure is
// logged by kind only and never fails the filing: text and inbox items survive every audio
// failure.

export interface InboxAnnouncements {
  /** A new question or decision form committed. `replaced` are the retries it superseded. */
  questionFiled(review: ReviewItem, replaced: readonly ReviewItem[]): void;
  /** A report committed: a new chain, or a replacement of a report still waiting to be read. */
  reportPosted(report: ReportItem): void;
}

export const NO_INBOX_ANNOUNCEMENTS: InboxAnnouncements = { questionFiled() {}, reportPosted() {} };

function guarded(run: () => void): void {
  try { run(); }
  catch (error) { console.warn("[voice] inbox announcement skipped:", error instanceof Error ? error.name : "error"); }
}

/** The announcer a write owner keeps: every call contained, so a filing never fails for speech. */
export function guardedInboxAnnouncements(announcer: InboxAnnouncements = NO_INBOX_ANNOUNCEMENTS): InboxAnnouncements {
  return {
    questionFiled(review, replaced) { guarded(() => announcer.questionFiled(review, replaced)); },
    reportPosted(report) { guarded(() => announcer.reportPosted(report)); },
  };
}
