import { spokenNameLabel } from "@shared/voice-names.ts";
import { InboxVoiceFoot } from "./InboxVoiceFoot.tsx";
import { VoiceAnswersContext } from "../lib/voice-open-cards.ts";
import { VoiceRosterContext } from "../lib/voice-roster.ts";
import { useContext, type ReactNode } from "react";
import { reportUpdatedNote, type ReplyTarget, type ReportItem } from "@shared/reports.ts";
import { hasInlineExternalLink, plainLinkText, safeExternalHref } from "@shared/inbox-links.ts";
import { useReportAuthorIdentity, type ReportPublishState } from "../lib/sessionReports.ts";
import { relativeTime } from "../lib/format.ts";
import { inboxSubjectText, useAuthorSubject } from "../lib/inbox-subject.ts";
import { InboxHead } from "./InboxHead.tsx";
import { InboxActionButton } from "./AgentName.tsx";
import { InboxAnswer } from "./InboxAnswer.tsx";
import { InboxWrittenPreview } from "./InboxWrittenPreview.tsx";
import { InlineLinks } from "./InlineLinks.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * One agent report in the inbox.
 *
 * Collapsed to its title, its author's name and its age, so a section of several reads as a
 * list of headings. Opening it shows the body, the link, the answer the report's agent can take
 * now, and Mark read. Every control is drawn from its `INBOX_ACTIONS` entry through
 * `InboxActionButton`: the title is the `toggle` action, which only discloses the body and is
 * never spoken; Mark read is `mark-read`; the reply box sends with `reply`; and a report whose
 * agent is gone offers `follow-up`, drawn as Start a follow-up task, or as Retry once a follow-up
 * task was created and its dispatch failed. A report with an attached document offers
 * `open-report`, which reads the copy stored when it was posted, and `publish-scout`, which saves
 * that document to the scout archive on this press and never otherwise; once published the card
 * says so and offers `open-archive`. `test/inbox-actions.test.ts` scans this file for a control
 * drawn any other way.
 *
 * What the card offers follows `target` (`replyTarget`): a reply box while the agent can take a
 * message; a line saying a resident is not running, with where to launch it, as text; a line
 * saying a running session cannot take a message; Start a follow-up task for a standard session
 * that has ended; or a line saying no follow-up can be
 * started when the report stored no repository. A completed session is never resumed.
 *
 * Mute is `mute`, drawn as "Mute <name>'s reports" while the author is not muted. A muted
 * author's reports leave the inbox, so the one place this card is drawn for one is the "Opened
 * from a notification" band; there it draws no Mute and says the author is muted and that Unmute
 * is in Settings > Reports.
 *
 * Mark read is the card's default: it leads the one row of controls, drawn as the primary
 * button, and Cmd+Enter in the inbox presses it, so the split view moves on to the next report.
 * The reply box owns Cmd+Enter while it has focus (see `InboxAnswer`, which a voice Reply's card
 * draws too).
 *
 * Which report is open is the dashboard's (`openReportId` in App), never this card's: a voice
 * command binds to the report that is open on screen, so there is one answer to "which one".
 * Opening a report does NOT mark it read; Mark read, a reply, or a dispatched follow-up does.
 * Neither Open report nor Publish as scout marks it read either.
 */
/** No request in flight and no refusal: what a card shows before its first press. */
const IDLE_PUBLISH: ReportPublishState = { busy: false, refusal: null };

export function ReportCard({
  report,
  open,
  target,
  onToggle,
  onMarkRead,
  onReply,
  onFollowUp,
  muted = false,
  onMute,
  onOpenDocument,
  onPublish,
  publishState = IDLE_PUBLISH,
  onOpenArchive,
  error = null,
  now,
  onDismiss,
  mutesNotifyOnly = false,
}: {
  report: ReportItem;
  open: boolean;
  /** Where a reply can go now. */
  target: ReplyTarget;
  onToggle: () => void;
  onMarkRead: () => void;
  /** Send the operator's reply. Resolves to why it was refused, or null. */
  onReply: (text: string) => Promise<string | null>;
  /** Start, or retry, the follow-up task. Resolves to why it failed, or null. */
  onFollowUp: (text: string) => Promise<string | null>;
  /** Whether the report's author is muted. A muted author's card offers no Mute. */
  muted?: boolean;
  /** Mute the report's author. Absent draws no Mute control. */
  onMute?: () => void;
  /** Open the attached document's stored copy in the reader. */
  onOpenDocument: () => void;
  /** Publish the attached document as a scout archive. Its outcome comes back in `publishState`. */
  onPublish: () => void;
  /**
   * Publish as scout's state for this report, kept by the dashboard so a refusal or an in-flight
   * request survives the card being collapsed or the inbox being closed.
   */
  publishState?: ReportPublishState;
  /** Go to the published archive on the Scouts page. */
  onOpenArchive: () => void;
  /** Why the last Mark read was refused, drawn beneath the card until it is tried again. */
  error?: string | null;
  /** Injectable so a render test can own the clock. */
  now?: number;
  /**
   * Dismiss, under the `inbox-title-bar` flag: remove this report, and every later version that
   * replaces it, from the inbox without marking it read. Absent draws no Dismiss.
   */
  onDismiss?: () => void;
  /**
   * Under the `inbox-title-bar` flag a mute silences notifications only, and a muted author's
   * reports stay listed, so the Mute copy says that instead.
   */
  mutesNotifyOnly?: boolean;
}): React.JSX.Element {
  const author = useReportAuthorIdentity(report.author);
  const name = spokenNameLabel(author);
  const subject = useAuthorSubject(report);
  const voice = !!useContext(VoiceAnswersContext);
  const speaker = useContext(VoiceRosterContext).find(r => r.key === report.author.key || r.taskId && r.taskId === report.taskId || r.sessionId === report.sessionId);
  const updated = reportUpdatedNote(report.version);
  const bodyId = `report-body-${report.id}`;
  const reportHref = safeExternalHref(report.url);
  const displayTitle = plainLinkText(report.title);
  // A report opened from its notification may already be read; there is nothing to mark.
  const markRead = (drafting: boolean) => report.readAt === null ? (
    <InboxActionButton
      action="mark-read"
      name={author}
      className={drafting ? "btn" : "btn btn-primary"}
      tooltip="Mark this report read (Cmd+Enter). It leaves the inbox and the to read figure, the next report opens, and it stays in its session"
      cardOpen
      dialogDefault
      onClick={onMarkRead}
    />
  ) : (
    <span className="dim">Read</span>
  );
  const noiseControls = (
    <>
      {!muted && onMute && (
        <InboxActionButton
          action="mute"
          name={author}
          label={`Mute ${name}'s reports`}
          className="btn btn-ghost"
          tooltip={mutesNotifyOnly
            ? `Stop notifying you about ${name}'s reports. They stay listed in the inbox, nothing is marked read, and they stay in its conversation. Unmute in Settings > Reports`
            : `Stop notifying you about ${name}'s reports and stop listing them in the inbox. Nothing is marked read, and they stay in its conversation. Unmute in Settings > Reports`}
          cardOpen
          onClick={onMute}
        />
      )}
      {onDismiss && (
        <InboxActionButton
          action="dismiss"
          name={author}
          ariaLabel={`Dismiss the report ${report.title} from the inbox`}
          className="btn btn-ghost"
          tooltip="Remove this report from the inbox for good, with every later version that replaces it. It is not marked read, and it stays in its conversation"
          onClick={onDismiss}
        />
      )}
    </>
  );
  // The card's one row of controls, drawn here once for every kind of answer: Mark read (the
  // dialog's default for Cmd+Enter) leads, then the answer's own button when it has one, and Mute
  // and Dismiss sit at the far edge. `InboxAnswer` hands over only its button.
  const actionRow = (answer: ReactNode, drafting: boolean) => (
    <div className="agent-report-actions">
      {markRead(drafting)}
      {answer}
      <span className="inbox-spacer" />
      {noiseControls}
    </div>
  );
  return (
    <article data-voice-kind={voice && open ? "report" : undefined} data-voice-id={report.id} data-voice-session={report.sessionId} data-voice-key={speaker?.key} className={`agent-report-card${open ? " is-open" : ""}`} aria-label={`Report: ${displayTitle}, from ${inboxSubjectText(subject)}`}>
      <InboxHead
        subject={subject}
        lead={<span className="inbox-glyph" aria-hidden>✉</span>}
        facts={[relativeTime(report.createdAt, now), "Report", updated]}
      />
      <div className="agent-report-head">
        <InboxActionButton
          action="toggle"
          name={author}
          label={displayTitle}
          className="agent-report-toggle"
          tooltip={open ? "Hide this report" : "Show this report. Opening it does not mark it read"}
          ariaExpanded={open}
          ariaControls={open ? bodyId : undefined}
          onClick={onToggle}
        />
      </div>
      {open && (
        <div className="agent-report-body" id={bodyId}>
          {hasInlineExternalLink(report.title) && (
            <p className="agent-report-title-links">
              <InlineLinks text={report.title} />
            </p>
          )}
          <InboxWrittenPreview key={report.id} id={`report-${report.id}`} markdown={report.body} author={author} />
          {reportHref && (
            <p className="agent-report-link">
              <Tooltip label="Open the link the agent attached, in your browser">
                <a href={reportHref} target="_blank" rel="noreferrer noopener">{reportHref}</a>
              </Tooltip>
            </p>
          )}
          {report.document && (
            <ReportDocumentControls
              report={report}
              onOpenDocument={onOpenDocument}
              onPublish={onPublish}
              publishState={publishState}
              onOpenArchive={onOpenArchive}
            />
          )}
          {/* Held by chain, so a replacement report keeps the words. */}
          <InboxAnswer
            noun="report"
            author={report.author}
            draftKey={report.rootId}
            pendingFollowUp={report.followUpTaskId !== null && report.readAt === null}
            target={target}
            onReply={onReply}
            onFollowUp={onFollowUp}
            actionRow={actionRow}
          />
          {muted && (
            <p className="inbox-line dim agent-report-muted">
              {mutesNotifyOnly
                ? `${name}'s reports are muted, so they raise no notification. Unmute in Settings > Reports.`
                : <>{name}'s reports are muted, so they raise no notification and are not listed in the
              inbox. Unmute in Settings &gt; Reports.</>}
            </p>
          )}
        </div>
      )}
      {error && <p className="inbox-line inbox-error" role="alert">{error}</p>}
      {voice && open && <InboxVoiceFoot name={speaker} />}
    </article>
  );
}

/**
 * A report's attached document: Open report, then Publish as scout, which becomes "Published"
 * and Open archive once the archive holds it. A page the archive's checker refused lists every
 * problem it named, and nothing was published.
 */
function ReportDocumentControls({
  report,
  onOpenDocument,
  onPublish,
  publishState,
  onOpenArchive,
}: {
  report: ReportItem;
  onOpenDocument: () => void;
  onPublish: () => void;
  publishState: ReportPublishState;
  onOpenArchive: () => void;
}): React.JSX.Element {
  const author = useReportAuthorIdentity(report.author);
  const { busy, refusal } = publishState;
  const published = report.publishedArchiveKey !== null;
  return (
    <div className="agent-report-document">
      <p className="inbox-line">Attached: {report.document!.name}</p>
      <div className="agent-report-actions">
        <InboxActionButton
          action="open-report"
          name={author}
          className="btn"
          tooltip="Read the attached document from the copy stored when this report was posted. It does not mark the report read"
          cardOpen
          onClick={onOpenDocument}
        />
        {published ? (
          <>
            <span className="agent-report-published" role="status">Published</span>
            <InboxActionButton
              action="open-archive"
              name={author}
              className="btn btn-ghost"
              tooltip="Open this report's archive on the Scouts page"
              onClick={onOpenArchive}
            />
          </>
        ) : (
          <InboxActionButton
            action="publish-scout"
            name={author}
            className="btn btn-ghost"
            tooltip="Save the attached document to the scout archive. Nothing is archived until you press this, and it does not mark the report read"
            disabled={busy}
            cardOpen
            onClick={onPublish}
          />
        )}
      </div>
      {refusal && !published && (
        <div className="inbox-line inbox-error" role="alert">
          <p>{refusal.failed
            // Mission Control's own failure, whose cause only the server knows: a write, a read of
            // the stored copy or the library, or a restart. Its own words lead, never a guess.
            ? refusal.problems.length > 1
              ? "Not published, and nothing is wrong with the document:"
              : `Not published, and nothing is wrong with the document: ${refusal.error}`
            : refusal.problems.length > 1 ? "Not published. The archive refused this document:" : `Not published. ${refusal.error}`}</p>
          {refusal.problems.length > 1 && (
            <ul>
              {refusal.problems.map((problem) => <li key={problem}>{problem}</li>)}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
