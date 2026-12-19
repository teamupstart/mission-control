import { spokenNameLabel } from "@shared/voice-names.ts";
import { InboxVoiceFoot } from "./InboxVoiceFoot.tsx";
import { VoiceAnswersContext } from "../lib/voice-open-cards.ts";
import { VoiceRosterContext } from "../lib/voice-roster.ts";
import { useContext, useEffect, useId, useState, type ReactNode } from "react";
import { FOCUSED_INBOX_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { comparePairedReplyToReport } from "@shared/inbox/report-pairs.ts";
import { reportUpdatedNote, type ReplyTarget, type ReportItem } from "@shared/reports.ts";
import { hasInlineExternalLink, plainLinkText, safeExternalHref } from "@shared/inbox-links.ts";
import { NO_SPOKEN_VERSION, REPLY_DELIVERY_REASON_LABELS, replyTitle, type VoiceReplyItem } from "@shared/voice-replies.ts";
import { rememberReplyDraftSource, reportDraft } from "../lib/reportDrafts.ts";
import { useReportAuthorIdentity, type ReportPublishState } from "../lib/sessionReports.ts";
import { relativeTime } from "../lib/format.ts";
import { inboxSubjectText, useAuthorSubject } from "../lib/inbox-subject.ts";
import { readHistory } from "../lib/transcript-history.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { InboxHead } from "./InboxHead.tsx";
import { InboxActionButton } from "./AgentName.tsx";
import { InboxAnswer } from "./InboxAnswer.tsx";
import { InboxWrittenPreview } from "./InboxWrittenPreview.tsx";
import { InlineLinks } from "./InlineLinks.tsx";
import { replyDraftKey, type InboxReplyControls } from "./ReplyCard.tsx";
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
  pairedReply = null,
  replyControls,
  onMarkReadWithReply,
  deepLinkReplyId = null,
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
  /** Verified visible unread Reply paired with this Report (`focused-inbox` Phase 4). */
  pairedReply?: VoiceReplyItem | null;
  /** Independent controls for the paired Reply, when present. */
  replyControls?: InboxReplyControls;
  /** Explicitly labeled transactional joint read for this Report + paired Reply. */
  onMarkReadWithReply?: (report: ReportItem, reply: VoiceReplyItem) => Promise<string | null>;
  /** Optional deep-linked Reply id: expands the paired original if it matches. */
  deepLinkReplyId?: string | null;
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
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  useEffect(() => {
    setPairError(null);
  }, [report.id, report.version, pairedReply?.id]);
  const runJointRead = () => {
    if (!pairedReply || !onMarkReadWithReply || pairBusy) return;
    setPairBusy(true);
    setPairError(null);
    void onMarkReadWithReply(report, pairedReply).then((refused) => {
      setPairBusy(false);
      if (refused) setPairError(refused);
    });
  };
  // A report opened from its notification may already be read; there is nothing to mark.
  const markRead = (drafting: boolean) => report.readAt === null ? (
    <InboxActionButton
      action="mark-read"
      name={author}
      className={drafting ? "btn" : "btn btn-primary"}
      tooltip={pairedReply
        ? "Mark only this report read (Cmd+Enter). The linked reply stays unread in its reply group"
        : "Mark this report read (Cmd+Enter). It leaves the inbox and the to read figure, the next report opens, and it stays in its session"}
      cardOpen
      dialogDefault
      onClick={onMarkRead}
    />
  ) : (
    <span className="dim">Read</span>
  );
  const markPairRead = pairedReply && report.readAt === null && onMarkReadWithReply ? (
    <InboxActionButton
      action="mark-pair-read"
      name={author}
      className="btn"
      disabled={pairBusy}
      tooltip="Mark both this report and its linked reply read together in one step"
      onClick={runJointRead}
    />
  ) : null;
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
  // dialog's default for Cmd+Enter) leads, then the explicit joint read when paired, then the
  // answer's own button when it has one, and Mute and Dismiss sit at the far edge.
  const actionRow = (answer: ReactNode, drafting: boolean) => (
    <div className="agent-report-actions">
      {markRead(drafting)}
      {markPairRead}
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
          {pairedReply && (
            <PairedReplySection
              report={report}
              reply={pairedReply}
              controls={replyControls}
              deepLinked={deepLinkReplyId === pairedReply.id}
              now={now}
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
          {pairError && <p className="inbox-line inbox-error" role="alert">{pairError}</p>}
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

function PairedReplyTimestamp({ filedAt, now }: { filedAt: number; now?: number }): React.JSX.Element {
  const date = new Date(filedAt);
  const valid = Number.isFinite(filedAt) && !Number.isNaN(date.getTime());
  const time = (
    <time className="voice-reply-time" dateTime={valid ? date.toISOString() : undefined}>
      {relativeTime(filedAt, now)}
    </time>
  );
  return valid ? <Tooltip label={date.toLocaleString()}>{time}</Tooltip> : time;
}

/**
 * Focused Inbox Phase 4: the verified paired Reply surfaced alongside its Report under
 * "Additional details". Collapses ONLY an exact repeat behind "Show original"; keeps unique
 * details, caveats, truncated/uncertain content, independent Play/Mark reply read/Open
 * conversation/Mute, and an independent composer whose draft (`reply:<id>`) follows the original
 * across reparenting.
 */
function PairedReplySection({
  report,
  reply,
  controls,
  deepLinked,
  now,
}: {
  report: ReportItem;
  reply: VoiceReplyItem;
  controls?: InboxReplyControls;
  deepLinked: boolean;
  now?: number;
}): React.JSX.Element {
  const focusedInbox = useFeatureFlag(FOCUSED_INBOX_FLAG_ID);
  const author = useReportAuthorIdentity(reply.author);
  const name = spokenNameLabel(author);
  const originalId = `paired-reply-original-${useId()}`;
  const comparison = comparePairedReplyToReport(report, reply);
  const deliveryReason = reply.deliveryReason ? REPLY_DELIVERY_REASON_LABELS[reply.deliveryReason] : null;
  const draftKey = replyDraftKey(reply);
  const hasExistingDraft = reportDraft(draftKey).trim() !== "";

  const [showOriginal, setShowOriginal] = useState(
    () => deepLinked || hasExistingDraft || reply.followUpTaskId !== null || comparison.kind === "full-original",
  );
  const [composerOpen, setComposerOpen] = useState(
    () => hasExistingDraft || reply.followUpTaskId !== null,
  );
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(reply.playable ? null : NO_SPOKEN_VERSION);
  const [confirmedTargetId, setConfirmedTargetId] = useState<string | null>(null);
  const [serverHandoff, setServerHandoff] = useState<{ sessionId: string; targetName: string; message: string } | null>(null);

  useEffect(() => {
    rememberReplyDraftSource({ replyId: reply.id, sessionId: reply.sessionId, authorName: name, title: replyTitle(reply.text) });
  }, [reply.id, reply.sessionId, name, reply.text]);

  useEffect(() => {
    const activeDraft = reportDraft(draftKey).trim() !== "";
    if (deepLinked || activeDraft || reply.followUpTaskId !== null) {
      setShowOriginal(true);
    }
    if (activeDraft || reply.followUpTaskId !== null) {
      setComposerOpen(true);
    }
  }, [draftKey, reply.followUpTaskId, deepLinked]);

  const playUnavailable = controls?.playUnavailable;
  const voiceRevision = controls?.voiceRevision;
  useEffect(() => {
    if (!reply.playable || !playUnavailable) return;
    let current = true;
    void playUnavailable(reply).then((reason) => { if (current) setUnavailable(reason); });
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the Reply's identity is its id
  }, [reply.id, reply.playable, voiceRevision, playUnavailable]);

  const target = controls ? controls.targetFor(reply) : null;
  const liveTargetId = target?.kind === "live" ? target.sessionId : null;
  useEffect(() => {
    if (confirmedTargetId !== null && confirmedTargetId !== liveTargetId) setConfirmedTargetId(null);
    if (serverHandoff !== null && serverHandoff.sessionId !== liveTargetId) setServerHandoff(null);
  }, [reply.id, liveTargetId, confirmedTargetId, serverHandoff]);

  const isReplacementSession = focusedInbox && target?.kind === "live" && target.sessionId !== reply.sessionId;
  const targetChanged = focusedInbox && target?.kind === "live" && (isReplacementSession || serverHandoff?.sessionId === target.sessionId);
  const needsHandoffConfirm = targetChanged && confirmedTargetId !== target.sessionId;
  const currentTargetName =
    serverHandoff?.targetName
    ?? (liveTargetId ? controls?.sessionNameFor?.(liveTargetId) : null)
    ?? name;

  const job = controls?.playing(reply) ?? null;
  const playReason = job ? null : unavailable;
  const sessionLive = Boolean(reply.sessionId) && Boolean(controls?.liveSessionIds?.has(reply.sessionId));
  const hasCachedHistory = Boolean(reply.sessionId) && readHistory(reply.sessionId) !== null;
  const showHistoryUnavailable = focusedInbox && controls?.liveSessionIds !== undefined && !sessionLive && !hasCachedHistory;

  const act = (work: () => Promise<string | null>) => () => {
    setError(null);
    void work().then((refused) => { if (refused) setError(refused); });
  };

  const sendReply = async (text: string): Promise<string | null> => {
    if (!controls) return "Replies are unavailable.";
    if (needsHandoffConfirm) return `Not sent. Allow the send to ${currentTargetName} first.`;
    if (controls.onReplyWithHandoff) {
      const res = await controls.onReplyWithHandoff(
        reply,
        text,
        targetChanged && confirmedTargetId === liveTargetId ? confirmedTargetId ?? undefined : undefined,
      );
      if (res.error && res.code === "target-changed" && res.currentTargetSessionId) {
        setConfirmedTargetId(null);
        const targetName = res.currentTargetName ?? currentTargetName;
        setServerHandoff({ sessionId: res.currentTargetSessionId, targetName, message: res.error });
        return `Not sent. Allow the send to ${targetName} first.`;
      }
      return res.error;
    }
    return controls.onReply(reply, text);
  };

  return (
    <section
      className="agent-report-additional-details"
      aria-label="Additional details"
      data-paired-reply-id={reply.id}
    >
      <header className="agent-report-additional-head">
        <span className="inbox-written-preview-label">Additional details</span>
        <span className="dim"> · Matching reply · </span>
        <PairedReplyTimestamp filedAt={reply.filedAt} now={now} />
        {reply.followUpTaskId !== null && (
          <span className="voice-reply-original-tag"> · Follow-up retry pending</span>
        )}
      </header>

      {comparison.kind === "exact-repeat" && (
        <div className="agent-report-additional-content">
          {!showOriginal && (
            <p className="inbox-line dim">
              Matching reply repeats this report.
              {deliveryReason ? ` ${deliveryReason}` : ""}
            </p>
          )}
          {showOriginal && (
            <div id={originalId} className="agent-report-additional-original">
              <InboxWrittenPreview
                key={`paired-orig-${reply.id}`}
                id={`paired-orig-${reply.id}`}
                markdown={reply.text}
                author={author}
                reason={deliveryReason}
              />
            </div>
          )}
        </div>
      )}

      {comparison.kind === "unique-details" && (
        <div className="agent-report-additional-content">
          <InboxWrittenPreview
            key={`paired-unique-${reply.id}`}
            id={`paired-unique-${reply.id}`}
            markdown={comparison.uniqueText!}
            author={author}
            reason={deliveryReason}
          />
          {showOriginal && (
            <div id={originalId} className="agent-report-additional-original">
              <span className="inbox-written-preview-label">Original reply</span>
              <InboxWrittenPreview
                key={`paired-full-${reply.id}`}
                id={`paired-full-${reply.id}`}
                markdown={reply.text}
                author={author}
              />
            </div>
          )}
        </div>
      )}

      {comparison.kind === "full-original" && (
        <div className="agent-report-additional-content">
          <InboxWrittenPreview
            key={`paired-reply-${reply.id}`}
            id={`paired-reply-${reply.id}`}
            markdown={reply.text}
            author={author}
            reason={deliveryReason}
          />
        </div>
      )}

      {reply.truncated && !showHistoryUnavailable && (
        <p className="inbox-line dim">This reply is longer than the inbox keeps. The rest is in the conversation.</p>
      )}
      {showHistoryUnavailable && (
        <p className="inbox-line dim voice-reply-history-unavailable">
          {reply.truncated
            ? "Conversation history is no longer available in this window. Showing the stored start of this reply (truncated at 64 KiB)."
            : "Conversation history is no longer available in this window. The full stored copy of this reply remains available here."}
        </p>
      )}

      <div className="agent-report-actions agent-report-additional-actions">
        {(comparison.kind === "exact-repeat" || comparison.kind === "unique-details") && (
          <InboxActionButton
            action="toggle-paired-original"
            name={author}
            label={showOriginal ? "Hide original" : "Show original"}
            className="btn btn-ghost"
            ariaExpanded={showOriginal}
            ariaControls={showOriginal ? originalId : undefined}
            tooltip={showOriginal
              ? "Hide the full original reply"
              : "Show the exact original reply text without marking anything read"}
            onClick={() => setShowOriginal((current) => !current)}
          />
        )}
        {controls && (
          <>
            <InboxActionButton
              action="mark-read"
              name={author}
              label="Mark reply read"
              ariaLabel="Mark linked reply read"
              className="btn btn-ghost"
              tooltip="Mark only this linked reply read. The report stays unread"
              onClick={act(() => controls.onMarkRead(reply))}
            />
            <InboxActionButton
              action="play"
              name={author}
              label={job ? "Stop" : "Play"}
              ariaLabel={job ? "Stop playing linked reply" : "Play linked reply"}
              className="btn btn-ghost"
              disabled={job ? job.state === "stopping" : playReason !== null}
              tooltip={job ? "Stop playing this reply" : playReason ?? `Hear ${name}'s spoken version again, in its own voice. Playing never marks it read`}
              onClick={act(() => controls.onPlay(reply))}
            />
            <InboxActionButton
              action="select-original"
              name={author}
              label={composerOpen ? "Hide reply composer" : "Reply to original"}
              ariaLabel={composerOpen ? "Hide composer for linked reply" : "Reply or follow up on linked reply"}
              className="btn btn-ghost"
              ariaExpanded={composerOpen}
              tooltip="Reply to or follow up on this linked reply independently of the report"
              onClick={() => setComposerOpen((current) => !current)}
            />
            {sessionLive && controls.onOpenSession && (
              <InboxActionButton
                action="open-conversation"
                name={author}
                label="Open conversation"
                ariaLabel="Open conversation for linked reply"
                className="btn btn-ghost"
                tooltip="Open this reply's conversation without marking anything read"
                onClick={() => controls.onOpenSession!(reply.sessionId)}
              />
            )}
            <span className="inbox-spacer" />
            <InboxActionButton
              action="mute-replies"
              name={author}
              label={`Mute ${name}'s replies`}
              className="btn btn-ghost"
              tooltip={`Stop listing ${name}'s replies in the inbox. Nothing is marked read and replies are still filed`}
              onClick={act(() => controls.onMute(reply))}
            />
          </>
        )}
      </div>

      {playReason && controls && <p className="inbox-line dim voice-reply-play-reason">{playReason}</p>}
      {error && <p className="inbox-line inbox-error" role="alert">{error}</p>}

      {composerOpen && controls && target && (
        <div className="agent-report-additional-composer">
          {needsHandoffConfirm && liveTargetId && (
            <div className="voice-reply-handoff-guard" role="status">
              <p className="inbox-line">
                {serverHandoff?.message ?? `The originating conversation changed. ${name} is now running in "${currentTargetName}". Your draft was not sent automatically.`}
              </p>
              <InboxActionButton
                action="confirm-handoff"
                name={author}
                label={`Allow send to ${currentTargetName}`}
                className="btn btn-ghost"
                tooltip={`Confirm sending your reply to ${currentTargetName} instead of the original conversation`}
                onClick={() => setConfirmedTargetId(liveTargetId)}
              />
            </div>
          )}
          <InboxAnswer
            noun="reply"
            author={reply.author}
            draftKey={draftKey}
            pendingFollowUp={reply.followUpTaskId !== null}
            target={target}
            onReply={sendReply}
            onFollowUp={(text) => controls.onFollowUp(reply, text)}
            sendBlockedReason={needsHandoffConfirm ? `Confirm handoff to ${currentTargetName} before sending` : null}
            docked={false}
            enableDictation={false}
            inputAriaLabel={target.kind === "live"
              ? `Reply to original reply from ${name}`
              : "Instructions for the linked reply follow-up task"}
            actionRow={(answer) => (
              <div className="agent-report-actions">
                {answer}
              </div>
            )}
          />
        </div>
      )}
    </section>
  );
}
