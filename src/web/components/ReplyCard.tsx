import { useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { FOCUSED_INBOX_FLAG_ID, REPLY_BRIEFS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { HintName } from "@shared/inbox.ts";
import {
  AUTOMATIC_SUMMARIES_DISCLOSURE,
  INBOX_SUMMARY_FALLBACK_LABELS,
  type InboxReplyGroupSummary,
  type InboxSummaryFallbackReason,
} from "@shared/inbox/automatic-summaries.ts";
import { replyIsShort, replyLine } from "@shared/inbox/reply-briefs.ts";
import {
  buildReplyGroupLocalSummary,
  replyBatchSnapshotToken,
  type ReplyGroupTimelineEntry,
} from "@shared/inbox/reply-groups.ts";
import type { InboxWrittenDetail } from "@shared/inbox/written-detail.ts";
import type { ReplyTarget } from "@shared/reports.ts";
import { plainLinkText } from "@shared/inbox-links.ts";
import { spokenNameLabel, type SpokenNameIdentity } from "@shared/voice-names.ts";
import { NO_SPOKEN_VERSION, REPLY_DELIVERY_REASON_LABELS, replyTitle, type VoiceReplyItem } from "@shared/voice-replies.ts";
import { relativeTime } from "../lib/format.ts";
import { useInboxAutomaticSummaries, useInboxWrittenDetail } from "../lib/inbox-categories.ts";
import { inboxSubjectText, useAuthorSubject } from "../lib/inbox-subject.ts";
import { canRetryRemainingReplies, replyBatchFailureText, type ReplyBatchOutcome } from "../lib/reply-batch.ts";
import { rememberReplyDraftSource } from "../lib/reportDrafts.ts";
import { useReportAuthorIdentity } from "../lib/sessionReports.ts";
import { readHistory } from "../lib/transcript-history.ts";
import { VoiceAnswersContext } from "../lib/voice-open-cards.ts";
import { VoiceRosterContext } from "../lib/voice-roster.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { InboxActionButton } from "./AgentName.tsx";
import { InboxAnswer } from "./InboxAnswer.tsx";
import { InboxHead } from "./InboxHead.tsx";
import { InboxVoiceFoot } from "./InboxVoiceFoot.tsx";
import { InboxWrittenPreview } from "./InboxWrittenPreview.tsx";
import { PlanView } from "./PlanView.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** Where a Reply card keeps what the operator is typing (`lib/reportDrafts.ts`), apart from every report's. */
export function replyDraftKey(reply: Pick<VoiceReplyItem, "id">): string {
  return "reply:" + reply.id;
}

export interface ReplySendOutcome {
  error: string | null;
  code?: string;
  currentTargetSessionId?: string;
  currentTargetName?: string;
}

/**
 * What the Replies section needs from the dashboard (`voice-inbox-replies`): what a card does,
 * where its reply can go, which Reply is playing now, and a value that changes whenever voice
 * state does, so a card asks again why Play is unavailable.
 */
export interface InboxReplyControls {
  /** Where a reply to this Reply can go now (`replyTarget`), from the live sessions and resident runs. */
  targetFor: (reply: VoiceReplyItem) => ReplyTarget;
  /** Send reply. Resolves to why it was refused, or null. */
  onReply: (reply: VoiceReplyItem, text: string) => Promise<string | null>;
  /**
   * Focused Inbox Phase 3: Send reply with optional deliberate handoff confirmation and structured
   * refusal metadata (`code: "target-changed"`). Falls back to `onReply` when absent.
   */
  onReplyWithHandoff?: (
    reply: VoiceReplyItem,
    text: string,
    confirmTargetSessionId?: string,
  ) => Promise<ReplySendOutcome>;
  /** Start, or retry, the follow-up task. Resolves to why it failed, or null. */
  onFollowUp: (reply: VoiceReplyItem, text: string) => Promise<string | null>;
  /** Mark one Reply read. Resolves to why the daemon refused, or null. */
  onMarkRead: (reply: VoiceReplyItem) => Promise<string | null>;
  /**
   * Focused Inbox Phase 3: Mark an explicit captured subset of Replies in one group read via
   * `POST /api/voice/replies/read-batch` (at most 1,000 per request).
   */
  onMarkGroupRead?: (
    groupKey: string,
    capturedReplies: readonly VoiceReplyItem[],
  ) => Promise<ReplyBatchOutcome>;
  /** Play it, or stop it while it plays. Resolves to why it could not, or null. */
  onPlay: (reply: VoiceReplyItem) => Promise<string | null>;
  /** Mute this speaker's Replies. Resolves to why the daemon refused, or null. */
  onMute: (reply: VoiceReplyItem) => Promise<string | null>;
  /** The playing Reply's speech job, when it is this one. */
  playing: (reply: VoiceReplyItem) => { state: string } | null;
  /** Changes with the daemon's voice state. */
  voiceRevision: unknown;
  /** Why Play cannot speak a Reply now, or null; refused reads resolve to null. */
  playUnavailable: (reply: VoiceReplyItem) => Promise<string | null>;
  /** User-directed navigation to the originating session conversation (never marks read). */
  onOpenSession?: (sessionId: string) => void;
  /** Currently live session IDs, to gate Open conversation and show missing-history state honestly. */
  liveSessionIds?: ReadonlySet<string>;
  /** Current display name for a live session ID (used when confirming replacement-target handoff). */
  sessionNameFor?: (sessionId: string) => string | null;
  /**
   * Focused Inbox Phase 5: return a validated automatic AI summary for this conversation group
   * iff it matches the current snapshot token and written detail revision, or null.
   */
  aiSummaryFor?: (groupKey: string, snapshotToken: string, detail: InboxWrittenDetail) => InboxReplyGroupSummary | null;
  /** Focused Inbox Phase 5: safe content-free fallback reason code when showing Local preview. */
  summaryReasonFor?: (groupKey: string) => InboxSummaryFallbackReason | null;
  /** Open Settings > Inbox while preserving Inbox selection, scroll, and drafts. */
  onOpenInboxSettings?: () => void;
}

export function ReplyTimestamp({ filedAt, now }: { filedAt: number; now?: number }): React.JSX.Element {
  const date = new Date(filedAt);
  const valid = Number.isFinite(filedAt) && !Number.isNaN(date.getTime());
  const time = (
    <time className="voice-reply-time" dateTime={valid ? date.toISOString() : undefined}>
      {relativeTime(filedAt, now)}
    </time>
  );
  return valid ? <Tooltip label={date.toLocaleString()}>{time}</Tooltip> : time;
}

/** The alert under the box when a send waits on the handoff confirmation shown above it. */
function handoffRefusedCopy(targetName: string): string {
  return `Not sent. Allow the send to ${targetName} first.`;
}

export function historyUnavailableCopy(reply: Pick<VoiceReplyItem, "truncated">): string {
  return reply.truncated
    ? "Conversation history is no longer available in this window. Showing the stored start of this reply (truncated at 64 KiB)."
    : "Conversation history is no longer available in this window. The full stored copy of this reply remains available here.";
}

/**
 * Shared state and guard logic for a single voice Reply surface (`ReplyCard` and `ReportCard`'s
 * `PairedReplySection`): playability probe, replacement-target / changed-conversation handoff
 * guard, live-session / cached-history availability, and guarded send.
 */
export function useReplyCardControls(
  reply: VoiceReplyItem,
  controls: InboxReplyControls | undefined,
  authorName: string,
  focusedInbox: boolean,
) {
  const [unavailable, setUnavailable] = useState<string | null>(reply.playable ? null : NO_SPOKEN_VERSION);
  const playUnavailable = controls?.playUnavailable;
  const voiceRevision = controls?.voiceRevision;
  useEffect(() => {
    if (!reply.playable || !playUnavailable) return;
    let current = true;
    void playUnavailable(reply).then((reason) => { if (current) setUnavailable(reason); });
    return () => { current = false; };
    // Asked again when voice state changes: a mute, a call, playback off or a voice download.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the Reply's identity is its id
  }, [reply.id, reply.playable, voiceRevision, playUnavailable]);

  // Replacement-target / changed-conversation protection (Focused Inbox Phase 3):
  // Never silently send an old draft to a replacement resident or a reset conversation.
  const target = controls ? controls.targetFor(reply) : null;
  const [confirmedTargetId, setConfirmedTargetId] = useState<string | null>(null);
  const [serverHandoff, setServerHandoff] = useState<{ sessionId: string; targetName: string; message: string } | null>(null);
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
    ?? authorName;
  const handoffMessage =
    serverHandoff?.message
    ?? `The originating conversation changed. ${authorName} is now running in "${currentTargetName}". Your draft was not sent automatically.`;

  const job = controls?.playing(reply) ?? null;
  const playReason = job ? null : unavailable;
  const sessionLive = Boolean(reply.sessionId) && Boolean(controls?.liveSessionIds?.has(reply.sessionId));
  const hasCachedHistory = Boolean(reply.sessionId) && readHistory(reply.sessionId) !== null;
  const showHistoryUnavailable = focusedInbox && controls?.liveSessionIds !== undefined && !sessionLive && !hasCachedHistory;

  const confirmHandoff = () => {
    if (liveTargetId) setConfirmedTargetId(liveTargetId);
  };

  const sendReply = async (text: string): Promise<string | null> => {
    if (!controls) return "Replies are unavailable.";
    if (needsHandoffConfirm) return handoffRefusedCopy(currentTargetName);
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
        // The handoff guard above the box carries the daemon's sentence; the alert only points at it.
        return handoffRefusedCopy(targetName);
      }
      return res.error;
    }
    return controls.onReply(reply, text);
  };

  return {
    target,
    liveTargetId,
    needsHandoffConfirm,
    currentTargetName,
    handoffMessage,
    confirmHandoff,
    sendReply,
    job,
    playReason,
    sessionLive,
    showHistoryUnavailable,
  };
}

/** Shared replacement-target confirmation banner used by `ReplyCard` and `PairedReplySection`. */
export function ReplyHandoffGuard({
  author,
  targetName,
  message,
  onConfirm,
  voiceEnabled = true,
}: {
  author: HintName;
  targetName: string;
  message: string;
  onConfirm: () => void;
  voiceEnabled?: boolean;
}): React.JSX.Element {
  return (
    <div className="voice-reply-handoff-guard" role="status">
      <p className="inbox-line">{message}</p>
      <InboxActionButton
        action="confirm-handoff"
        name={author}
        label={`Allow send to ${targetName}`}
        className="btn btn-ghost"
        voiceEnabled={voiceEnabled}
        tooltip={`Confirm sending your reply to ${targetName} instead of the original conversation`}
        onClick={onConfirm}
      />
    </div>
  );
}

/**
 * One filed voice Reply: the written reply to a voice request that was not fully spoken.
 *
 * Drawn open in the inbox pane under the inbox's head (`InboxHead`): its session's name, then its
 * call sign, its age and its kind, with the written reply rendered like a report body. Every control is drawn from its `INBOX_ACTIONS` entry through
 * `InboxActionButton`: Mark read (`mark-read`, the card's default for Cmd+Enter, and spoken as
 * "{name}, mark read"), Play (`play`, Stop while it plays, click-only because it starts audio),
 * and Mute (`mute-replies`). Play speaks the stored spoken version in the voice recorded on the
 * Reply and never clears it; a disabled Play says why.
 *
 * A Reply is answered the way a report is, by the same rule and the same box (`InboxAnswer`):
 * Send reply (`reply`, "reply, ..." or "{name}, ...") while its agent can take a message, which
 * takes the Reply out of the inbox at once; Start a follow-up task (`follow-up`, "{name}, follow
 * up, ...") once a standard session has ended and a repository was recorded, with Retry after a
 * dispatch that failed; or a line saying a resident is not running. `test/inbox-actions.test.ts`
 * scans this file for a control drawn any other way.
 */
export function ReplyCard({
  reply,
  controls,
  memberOrdinal,
  memberTotal,
}: {
  reply: VoiceReplyItem;
  controls: InboxReplyControls;
  /** Set when rendered as the explicitly selected original inside an expanded conversation group. */
  memberOrdinal?: number;
  memberTotal?: number;
}): React.JSX.Element {
  const focusedInbox = useFeatureFlag(FOCUSED_INBOX_FLAG_ID);
  const author = useReportAuthorIdentity(reply.author);
  const name = spokenNameLabel(author);
  const subject = useAuthorSubject(reply);
  const voice = !!useContext(VoiceAnswersContext);
  // A task keeps its call sign across sessions, as on the report card.
  const speaker = useContext(VoiceRosterContext).find(
    r => r.key === reply.author.key || (r.taskId && r.taskId === reply.taskId) || r.sessionId === reply.sessionId,
  );
  const title = replyTitle(reply.text);
  const deliveryReason = reply.deliveryReason ? REPLY_DELIVERY_REASON_LABELS[reply.deliveryReason] : null;
  useEffect(() => {
    rememberReplyDraftSource({ replyId: reply.id, sessionId: reply.sessionId, authorName: name, title });
  }, [reply.id, reply.sessionId, name, title]);

  const [error, setError] = useState<string | null>(null);
  const {
    target,
    liveTargetId,
    needsHandoffConfirm,
    currentTargetName,
    handoffMessage,
    confirmHandoff,
    sendReply,
    job,
    playReason,
    sessionLive,
    showHistoryUnavailable,
  } = useReplyCardControls(reply, controls, name, focusedInbox);

  const act = (work: () => Promise<string | null>) => () => {
    setError(null);
    void work().then(refused => { if (refused) setError(refused); });
  };
  // One Mark read at a time per Reply: a second press of Cmd+Enter (or a second click) while the
  // first is on its way meets the disabled button instead of filing a duplicate request.
  const [markingId, setMarkingId] = useState<string | null>(null);
  const marking = markingId === reply.id;
  const markRead = () => {
    if (marking) return;
    setError(null);
    setMarkingId(reply.id);
    void controls.onMarkRead(reply)
      .then(refused => { if (refused) setError(refused); })
      .finally(() => setMarkingId(current => (current === reply.id ? null : current)));
  };
  const inGroup = memberOrdinal !== undefined && memberTotal !== undefined;
  const cardFacts: ReactNode[] = [
    <ReplyTimestamp key="time" filedAt={reply.filedAt} />,
    inGroup ? `Reply ${memberOrdinal} of ${memberTotal}` : "Reply",
  ];
  // The card's one row of controls: Mark read (the dialog's default for Cmd+Enter) leads, then the
  // answer's own button, then Play, Open conversation (when live under Focused Inbox), and Mute at
  // the far edge. `InboxAnswer` hands over its button.
  const actionRow = (answer: ReactNode, drafting: boolean, answering: boolean) => (
    <div className="agent-report-actions">
      <InboxActionButton
        action="mark-read"
        name={author}
        className={drafting ? "btn" : "btn btn-primary"}
        tooltip="Mark this reply read (Cmd+Enter). It leaves the inbox and the to read figure, and stays in its conversation"
        cardOpen
        dialogDefault
        disabled={marking || answering}
        onClick={markRead}
      />
      {answer}
      <InboxActionButton
        action="play"
        name={author}
        label={job ? "Stop" : "Play"}
        ariaLabel={job ? "Stop playing this reply" : "Play this reply"}
        disabled={job ? job.state === "stopping" : playReason !== null}
        tooltip={job ? "Stop playing this reply" : playReason ?? `Hear ${name}'s spoken version again, in its own voice. Playing never marks it read`}
        onClick={act(() => controls.onPlay(reply))}
      />
      {focusedInbox && sessionLive && controls.onOpenSession && (
        <InboxActionButton
          action="open-conversation"
          name={author}
          label="Open conversation"
          className="btn btn-ghost"
          tooltip="Open this session's conversation without marking this reply read"
          onClick={() => controls.onOpenSession!(reply.sessionId)}
        />
      )}
      <span className="inbox-spacer" />
      <InboxActionButton
        action="mute-replies"
        name={author}
        label={`Mute ${name}'s replies`}
        tooltip={`Stop listing ${name}'s replies in the inbox. Nothing is marked read and replies are still filed. Unmute in Settings > Voice > Spoken replies`}
        onClick={act(() => controls.onMute(reply))}
      />
    </div>
  );
  return (
    <article
      data-voice-kind={voice ? "reply" : undefined}
      data-voice-id={reply.id}
      data-voice-session={reply.sessionId}
      data-voice-key={speaker?.key}
      className={`agent-report-card is-open voice-reply-card${inGroup ? " voice-reply-selected-original" : ""}`}
      aria-label={`Reply: ${title}, from ${inboxSubjectText(subject)}`}
    >
      {/* The list row shows the first line as the title; the pane renders under its session's name. */}
      <InboxHead subject={subject} lead={<span className="inbox-glyph" aria-hidden>↩</span>} facts={cardFacts} />
      <div className="agent-report-body">
        <InboxWrittenPreview
          key={reply.id}
          id={`reply-${reply.id}`}
          noun="reply"
          markdown={reply.text}
          // A short reply is quicker to read than its brief, and inside a group it is the original.
          brief={inGroup || replyIsShort(reply.text) ? undefined : reply.brief}
          author={author}
          reason={deliveryReason}
        />
        {reply.truncated && !showHistoryUnavailable && (
          <p className="inbox-line dim">This reply is longer than the inbox keeps. The rest is in the conversation.</p>
        )}
        {showHistoryUnavailable && (
          <p className="inbox-line dim voice-reply-history-unavailable">{historyUnavailableCopy(reply)}</p>
        )}
        {needsHandoffConfirm && liveTargetId && (
          <ReplyHandoffGuard
            author={author}
            targetName={currentTargetName}
            message={handoffMessage}
            onConfirm={confirmHandoff}
          />
        )}
        <InboxAnswer
          noun="reply"
          author={reply.author}
          draftKey={replyDraftKey(reply)}
          pendingFollowUp={reply.followUpTaskId !== null}
          target={target!}
          onReply={sendReply}
          onFollowUp={text => controls.onFollowUp(reply, text)}
          sendBlockedReason={needsHandoffConfirm ? `Confirm handoff to ${currentTargetName} before sending` : null}
          holdSends={marking}
          actionRow={actionRow}
        />
        {playReason && <p className="inbox-line dim voice-reply-play-reason">{playReason}</p>}
      </div>
      {error && <p className="inbox-line inbox-error" role="alert">{error}</p>}
      {voice && <InboxVoiceFoot name={speaker} />}
    </article>
  );
}

/**
 * One non-selected original inside an expanded conversation group. Shows full retained Markdown,
 * timestamp, delivery reason, truncation/history state, per-original Play/Stop and Mark read,
 * plus an explicit Select to reply control that promotes it to the single active `ReplyCard`.
 */
function OriginalReplyRow({
  entry,
  total,
  controls,
  onSelect,
}: {
  entry: ReplyGroupTimelineEntry;
  total: number;
  controls: InboxReplyControls;
  onSelect: () => void;
}): React.JSX.Element {
  const { reply, ordinal, headline, deliveryReasonLabel } = entry;
  const author = useReportAuthorIdentity(reply.author);
  const name = spokenNameLabel(author);
  const job = controls.playing(reply);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(reply.playable ? null : NO_SPOKEN_VERSION);
  const { playUnavailable, voiceRevision } = controls;
  useEffect(() => {
    rememberReplyDraftSource({ replyId: reply.id, sessionId: reply.sessionId, authorName: name, title: headline });
  }, [reply.id, reply.sessionId, name, headline]);
  useEffect(() => {
    if (!reply.playable) return;
    let current = true;
    void playUnavailable(reply).then(reason => { if (current) setUnavailable(reason); });
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the Reply's identity is its id
  }, [reply.id, reply.playable, voiceRevision, playUnavailable]);

  const sessionLive = Boolean(reply.sessionId) && Boolean(controls.liveSessionIds?.has(reply.sessionId));
  const hasCachedHistory = Boolean(reply.sessionId) && readHistory(reply.sessionId) !== null;
  const showHistoryUnavailable = controls.liveSessionIds !== undefined && !sessionLive && !hasCachedHistory;
  const playReason = job ? null : unavailable;

  const act = (work: () => Promise<string | null>) => () => {
    setError(null);
    void work().then(refused => { if (refused) setError(refused); });
  };

  return (
    <section
      className="voice-reply-original"
      aria-label={`Original reply ${ordinal} of ${total}: ${headline}`}
    >
      <header className="voice-reply-original-head">
        <span className="voice-reply-original-index">
          Reply {ordinal} of {total}
        </span>
        <span className="dim"> · </span>
        <ReplyTimestamp filedAt={reply.filedAt} />
        {reply.followUpTaskId !== null && (
          <span className="voice-reply-original-tag"> · Follow-up retry pending</span>
        )}
      </header>
      <div className="voice-reply-original-body">
        <InboxWrittenPreview noun="reply" key={reply.id} id={`reply-orig-${reply.id}`} markdown={reply.text} author={author} reason={deliveryReasonLabel} />
        {reply.truncated && !showHistoryUnavailable && (
          <p className="inbox-line dim">This reply is longer than the inbox keeps. The rest is in the conversation.</p>
        )}
        {showHistoryUnavailable && (
          <p className="inbox-line dim voice-reply-history-unavailable">{historyUnavailableCopy(reply)}</p>
        )}
      </div>
      <div className="agent-report-actions voice-reply-original-actions">
        <InboxActionButton
          action="select-original"
          name={author}
          label="Reply or follow up"
          ariaLabel={`Select reply ${ordinal} of ${total} to reply or follow up`}
          className="btn btn-ghost"
          tooltip="Open the reply composer and keyboard default for this original reply"
          onClick={onSelect}
        />
        <InboxActionButton
          action="mark-read"
          name={author}
          label="Mark read"
          ariaLabel={`Mark reply ${ordinal} of ${total} read`}
          className="btn btn-ghost"
          tooltip="Mark only this original reply read without affecting other replies in the group"
          onClick={act(() => controls.onMarkRead(reply))}
        />
        <InboxActionButton
          action="play"
          name={author}
          label={job ? "Stop" : "Play"}
          ariaLabel={job ? `Stop playing reply ${ordinal} of ${total}` : `Play reply ${ordinal} of ${total}`}
          disabled={job ? job.state === "stopping" : playReason !== null}
          tooltip={job ? "Stop playing this reply" : playReason ?? `Hear ${name}'s spoken version for reply ${ordinal}. Playing never marks it read`}
          onClick={act(() => controls.onPlay(reply))}
        />
        {sessionLive && controls.onOpenSession && (
          <InboxActionButton
            action="open-conversation"
            name={author}
            label="Open conversation"
            ariaLabel={`Open conversation for reply ${ordinal} of ${total}`}
            className="btn btn-ghost"
            tooltip="Open this reply's conversation without marking it read"
            onClick={() => controls.onOpenSession!(reply.sessionId)}
          />
        )}
      </div>
      {playReason && <p className="inbox-line dim voice-reply-play-reason">{playReason}</p>}
      {error && <p className="inbox-line inbox-error" role="alert">{error}</p>}
    </section>
  );
}

/** Under a stored start of a longer reply: where the rest is, or that its conversation is gone. */
function CutOffNotice({ reply, liveSessionIds }: {
  reply: VoiceReplyItem;
  liveSessionIds: InboxReplyControls["liveSessionIds"];
}): React.JSX.Element | null {
  if (!reply.truncated) return null;
  const gone = liveSessionIds !== undefined && !liveSessionIds.has(reply.sessionId) && readHistory(reply.sessionId) === null;
  return (
    <p className="inbox-line dim">
      {gone ? historyUnavailableCopy(reply) : "This reply is longer than the inbox keeps. The rest is in the conversation."}
    </p>
  );
}

/**
 * What a conversation's unread replies say, under `reply-briefs`: the newest reply opens on its
 * brief, or as written without one, and each earlier reply is one line that opens to its full text.
 * A short newest reply opens on its brief too, unlike a lone one (`replyIsShort`): here the card sums
 * up several replies, so what is needed now leads and no reply's length changes how the card reads.
 * An earlier reply's own "For you" stays on its line: nothing here decides that it was settled.
 */
function ReplyConversation({ entries, author, liveSessionIds }: {
  /** In filing order, the newest last. */
  entries: readonly ReplyGroupTimelineEntry[];
  author: SpokenNameIdentity;
  liveSessionIds: InboxReplyControls["liveSessionIds"];
}): React.JSX.Element {
  const newest = entries.at(-1)!;
  const earlier = entries.slice(0, -1).reverse();
  return (
    <>
      <InboxWrittenPreview
        key={newest.reply.id}
        id={`reply-newest-${newest.reply.id}`}
        noun="reply"
        markdown={newest.reply.text}
        brief={newest.reply.brief}
        author={author}
        reason={newest.deliveryReasonLabel}
      />
      <CutOffNotice reply={newest.reply} liveSessionIds={liveSessionIds} />
      <section className="reply-earlier" aria-label="Earlier replies">
        <h4>Earlier</h4>
        <ul>
          {earlier.map(({ reply, deliveryReasonLabel }) => (
            <li key={reply.id}>
              <details>
                <Tooltip label="Show or hide this reply's full text. Does not mark it read">
                  <summary>
                    <span className="reply-earlier-line">{replyLine(reply)}</span>
                    <ReplyTimestamp filedAt={reply.filedAt} />
                    {reply.brief?.needsYou && (
                      <span className="reply-earlier-needs">For you: {plainLinkText(reply.brief.needsYou)}</span>
                    )}
                  </summary>
                </Tooltip>
                {deliveryReasonLabel && <p className="inbox-written-preview-reason dim">{deliveryReasonLabel}</p>}
                <PlanView markdown={reply.text} />
                <CutOffNotice reply={reply} liveSessionIds={liveSessionIds} />
              </details>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

/**
 * Focused Inbox Phase 3 conversation summary card.
 *
 * For a single unread Reply, renders the compact Phase 1 `ReplyCard` directly.
 * For two or more unread Replies in one verified conversation, renders an immediate deterministic
 * local summary (Latest, chronological Earlier sequence, source-linked caveats and references,
 * conflict notice when outcomes disagree), an explicit `Show N originals` disclosure, an explicit
 * snapshot-validated `Mark N read` action (the card's Cmd+Enter default until one original is
 * selected, and never bound to singular voice commands),
 * and a polite live region announcing newly arrived replies without stealing focus or reading
 * private text.
 *
 * Under `reply-briefs` the summary is `ReplyConversation` instead: no extracted caveats, references
 * or conflict note, and no automatic summary. Everything else on the card is the same.
 */
/** Ephemeral in-memory dismissal for the first-exposure automatic summary disclosure (never persisted). */
let summaryDisclosureDismissedInTab = false;

export function resetSummaryDisclosureForTests(): void {
  summaryDisclosureDismissedInTab = false;
}

export function ReplyGroupCard({
  groupKey,
  replies,
  controls,
  initialReplyId = null,
}: {
  groupKey: string;
  replies: readonly VoiceReplyItem[];
  controls: InboxReplyControls;
  /** Optional deep-linked original reply ID: expands originals and selects that member if present. */
  initialReplyId?: string | null;
}): React.JSX.Element {
  const replyBriefs = useFeatureFlag(REPLY_BRIEFS_FLAG_ID);
  const [writtenDetail] = useInboxWrittenDetail();
  const [automaticSummaries, setAutomaticSummaries] = useInboxAutomaticSummaries();
  const [disclosureDismissed, setDisclosureDismissed] = useState(summaryDisclosureDismissedInTab);
  const [optOutBusy, setOptOutBusy] = useState(false);
  const [optOutError, setOptOutError] = useState<string | null>(null);
  const originalsId = `reply-originals-${useId()}`;
  const latestReply = replies[replies.length - 1]!;
  const author = useReportAuthorIdentity(latestReply.author);
  const name = spokenNameLabel(author);
  const subject = useAuthorSubject(latestReply);

  const deepLinkMatch = initialReplyId && replies.some(r => r.id === initialReplyId) ? initialReplyId : null;
  const [expanded, setExpanded] = useState(Boolean(deepLinkMatch));
  const [selectedOriginalId, setSelectedOriginalId] = useState<string | null>(deepLinkMatch);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchOutcome, setBatchOutcome] = useState<ReplyBatchOutcome | null>(null);
  const [muteError, setMuteError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");

  // Track previously seen reply IDs in this mounted group to announce fresh arrivals politely
  // without reading private text aloud or moving focus.
  const seenIdsRef = useRef<ReadonlySet<string>>(new Set(replies.map(r => r.id)));
  const prevGroupKeyRef = useRef(groupKey);
  useEffect(() => {
    if (prevGroupKeyRef.current !== groupKey) {
      prevGroupKeyRef.current = groupKey;
      seenIdsRef.current = new Set(replies.map(r => r.id));
      setExpanded(Boolean(deepLinkMatch));
      setSelectedOriginalId(deepLinkMatch);
      setBatchOutcome(null);
      setMuteError(null);
      setAnnouncement("");
      return;
    }
    const previous = seenIdsRef.current;
    let added = 0;
    for (const r of replies) {
      if (!previous.has(r.id)) added += 1;
    }
    seenIdsRef.current = new Set(replies.map(r => r.id));
    if (added > 0) {
      setAnnouncement(
        `${added} new unread ${added === 1 ? "reply" : "replies"} from ${name}. ${replies.length} unread ${replies.length === 1 ? "reply" : "replies"} total.`,
      );
    }
    // If the selected original vanished from this group, clear selection rather than retargeting another original.
    if (selectedOriginalId !== null && !replies.some(r => r.id === selectedOriginalId)) {
      setSelectedOriginalId(null);
    }
  }, [groupKey, replies, name, deepLinkMatch, selectedOriginalId]);

  useEffect(() => {
    if (deepLinkMatch) {
      setExpanded(true);
      setSelectedOriginalId(deepLinkMatch);
    }
  }, [deepLinkMatch]);

  // Keep draft metadata fresh for all originals in the group so a vanishing member preserves any draft.
  useEffect(() => {
    for (const r of replies) {
      rememberReplyDraftSource({ replyId: r.id, sessionId: r.sessionId, authorName: name, title: replyTitle(r.text) });
    }
  }, [replies, name]);

  if (replies.length === 1) {
    // A group that shrank to this Reply after a failed batch still says why. The lone card's own
    // Mark read is the retry, so the batch's Retry remaining is not offered.
    return (
      <>
        {batchOutcome && !batchOutcome.ok && (
          <p className="inbox-line inbox-error" role="alert">{replyBatchFailureText(batchOutcome)}</p>
        )}
        <ReplyCard reply={latestReply} controls={controls} />
      </>
    );
  }

  // Two or more replies here, and only a lone reply's list row depends on `asWritten`.
  const summary = buildReplyGroupLocalSummary(replies, writtenDetail, false);
  const snapshotToken = replyBatchSnapshotToken(groupKey, replies);
  const aiSummary = automaticSummaries
    ? (controls.aiSummaryFor?.(groupKey, snapshotToken, writtenDetail) ?? null)
    : null;
  const localReason: InboxSummaryFallbackReason = !automaticSummaries
    ? "disabled"
    : (controls.summaryReasonFor?.(groupKey) ?? "unverified-provider");
  const sessionLive = Boolean(latestReply.sessionId) && Boolean(controls.liveSessionIds?.has(latestReply.sessionId));
  const allOriginals = [...summary.earlier, summary.latest];
  const localOnlyIdSet = new Set(aiSummary?.localOnlyReplyIds ?? []);
  const localOnlyEntries = aiSummary
    ? allOriginals.filter((entry) => localOnlyIdSet.has(entry.reply.id))
    : [];
  const aiLatestSelections = aiSummary ? aiSummary.selections.filter((sel) => sel.role === "latest") : [];
  const aiEarlierSelections = aiSummary ? aiSummary.selections.filter((sel) => sel.role === "earlier") : [];

  const runBatchMarkRead = async (captured: readonly VoiceReplyItem[]) => {
    if (!controls.onMarkGroupRead || batchBusy || captured.length === 0) return;
    setBatchBusy(true);
    setBatchOutcome(null);
    setMuteError(null);
    try {
      const outcome = await controls.onMarkGroupRead(groupKey, captured);
      setBatchOutcome(outcome.ok ? null : outcome);
    } finally {
      setBatchBusy(false);
    }
  };

  const canRetryRemaining = canRetryRemainingReplies(batchOutcome);

  const handleTurnOffAutomatic = () => {
    if (optOutBusy) return;
    setOptOutBusy(true);
    setOptOutError(null);
    void setAutomaticSummaries(false).then((ok) => {
      setOptOutBusy(false);
      if (!ok) setOptOutError("Could not turn off automatic summaries. Reverted to the active value.");
    });
  };

  return (
    <article
      className="agent-report-card is-open voice-reply-card voice-reply-group-card"
      aria-label={`Replies from ${inboxSubjectText(subject)}: ${replies.length} unread replies`}
    >
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </p>
      <InboxHead
        subject={subject}
        lead={<span className="inbox-glyph" aria-hidden>↩</span>}
        facts={[
          <ReplyTimestamp key="time" filedAt={summary.latest.reply.filedAt} />,
          `${replies.length} unread replies`,
          !replyBriefs && (aiSummary ? `AI summary · ${aiSummary.providerLabel}` : "Local preview"),
        ]}
      />
      <div className="agent-report-body voice-reply-group-body">
        {replyBriefs ? (
          <ReplyConversation entries={allOriginals} author={author} liveSessionIds={controls.liveSessionIds} />
        ) : (
          <>
            {automaticSummaries && !disclosureDismissed && (
              <div className="inbox-written-preview-band voice-reply-summary-disclosure" role="region" aria-label="About automatic summaries">
                <span className="inbox-written-preview-label">Automatic summaries are on</span>
                <p className="inbox-line">{AUTOMATIC_SUMMARIES_DISCLOSURE}</p>
                <div className="voice-reply-summary-disclosure-actions">
                  <InboxActionButton
                    action="disable-automatic-summaries"
                    name={author}
                    label="Turn off automatic summaries"
                    className="btn btn-ghost"
                    disabled={optOutBusy}
                    tooltip="Stop automatic summaries immediately and keep only the local preview"
                    onClick={handleTurnOffAutomatic}
                  />
                  {controls.onOpenInboxSettings && (
                    <InboxActionButton
                      action="open-inbox-settings"
                      name={author}
                      label="Inbox settings"
                      className="btn btn-ghost"
                      tooltip="Open Settings > Inbox to review automatic summaries and written detail"
                      onClick={() => controls.onOpenInboxSettings!()}
                    />
                  )}
                  <InboxActionButton
                    action="dismiss-summary-notice"
                    name={author}
                    label="Got it"
                    className="btn btn-ghost"
                    tooltip="Hide this explanation for now; it stays available in Settings > Inbox"
                    onClick={() => {
                      summaryDisclosureDismissedInTab = true;
                      setDisclosureDismissed(true);
                    }}
                  />
                </div>
                {optOutError && <p className="inbox-line inbox-error" role="alert">{optOutError}</p>}
              </div>
            )}

            {aiSummary ? (
              <>
                <div className="voice-reply-summary-latest voice-reply-ai-summary" role="region" aria-label={`AI summary from ${aiSummary.providerLabel}`}>
                  <div className="voice-reply-summary-kicker">
                    <span className="inbox-written-preview-label">Latest</span>
                    <ReplyTimestamp filedAt={aiLatestSelections[0]?.filedAt ?? summary.latest.reply.filedAt} />
                    <span className="voice-reply-summary-source dim">AI summary · {aiSummary.providerLabel}</span>
                  </div>
                  {aiLatestSelections.map((sel) => (
                    <p key={`${sel.replyId}:${sel.paragraphOrdinal}`} className="inbox-written-preview-lead">
                      <span className="voice-reply-summary-source dim">#{sel.replyOrdinal} · </span>
                      {sel.text}
                    </p>
                  ))}
                  {summary.latest.deliveryReasonLabel && (
                    <p className="inbox-written-preview-reason dim">{summary.latest.deliveryReasonLabel}</p>
                  )}
                </div>

                {aiEarlierSelections.length > 0 && (
                  <div className="inbox-written-preview-band voice-reply-summary-earlier" role="region" aria-label="Earlier updates">
                    <span className="inbox-written-preview-label">Earlier</span>
                    <ol className="voice-reply-summary-timeline">
                      {aiEarlierSelections.map((sel) => (
                        <li key={`${sel.replyId}:${sel.paragraphOrdinal}`} className="voice-reply-summary-timeline-item">
                          <span className="voice-reply-summary-source dim">
                            #{sel.replyOrdinal} · <ReplyTimestamp filedAt={sel.filedAt} />
                          </span>
                          <span className="voice-reply-summary-text">{sel.text}</span>
                        </li>
                      ))}
                    </ol>
                  </div>
                )}

                {localOnlyEntries.length > 0 && (
                  <div className="inbox-written-preview-band voice-reply-summary-local-only" role="region" aria-label="Earlier local-only updates">
                    <span className="inbox-written-preview-label">Earlier (local only)</span>
                    <ol className="voice-reply-summary-timeline">
                      {localOnlyEntries.map((entry) => (
                        <li key={entry.reply.id} className="voice-reply-summary-timeline-item">
                          <span className="voice-reply-summary-source dim">
                            #{entry.ordinal} · <ReplyTimestamp filedAt={entry.reply.filedAt} />
                          </span>
                          <span className="voice-reply-summary-text">
                            {writtenDetail === "detailed" ? entry.lead : entry.headline}
                          </span>
                        </li>
                      ))}
                    </ol>
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="voice-reply-summary-latest">
                  <div className="voice-reply-summary-kicker">
                    <span className="inbox-written-preview-label">Latest</span>
                    <ReplyTimestamp filedAt={summary.latest.reply.filedAt} />
                  </div>
                  <p className="inbox-written-preview-lead">{summary.latest.lead}</p>
                  {summary.latest.deliveryReasonLabel && (
                    <p className="inbox-written-preview-reason dim">{summary.latest.deliveryReasonLabel}</p>
                  )}
                </div>

                {summary.hasConflictingStatements && summary.conflictNote && (
                  <div className="inbox-written-preview-band voice-reply-summary-conflict" role="note">
                    <span className="inbox-written-preview-label">Conflicting updates</span>
                    <p className="inbox-line">{summary.conflictNote}</p>
                  </div>
                )}

                {summary.earlier.length > 0 && (
                  <div className="inbox-written-preview-band voice-reply-summary-earlier" role="region" aria-label="Earlier updates">
                    <span className="inbox-written-preview-label">Earlier</span>
                    <ol className="voice-reply-summary-timeline">
                      {summary.earlier.map((entry) => (
                        <li key={entry.reply.id} className="voice-reply-summary-timeline-item">
                          <span className="voice-reply-summary-source dim">
                            #{entry.ordinal} · <ReplyTimestamp filedAt={entry.reply.filedAt} />
                          </span>
                          <span className="voice-reply-summary-text">
                            {writtenDetail === "detailed" ? entry.lead : entry.headline}
                          </span>
                        </li>
                      ))}
                    </ol>
                  </div>
                )}

                <details className="voice-reply-local-why">
                  <Tooltip label="Show why the local preview is shown instead of an AI summary">
                    <summary className="dim">Why local preview?</summary>
                  </Tooltip>
                  <p className="inbox-line dim">{INBOX_SUMMARY_FALLBACK_LABELS[localReason]}</p>
                </details>
              </>
            )}

            {summary.caveats.length > 0 && (
              <div className="inbox-written-preview-band inbox-written-preview-exceptions" role="region" aria-label="Exceptions and caveats">
                <span className="inbox-written-preview-label">Caveats and notes</span>
                <ul className="inbox-written-preview-list">
                  {summary.caveats.map((caveat, index) => (
                    <li key={`${caveat.replyId}:${caveat.kind}:${index}`}>
                      <span className="voice-reply-summary-source dim">
                        #{caveat.ordinal} (<ReplyTimestamp filedAt={caveat.filedAt} />):{" "}
                      </span>
                      {caveat.text}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {summary.references.length > 0 && (
              <div className="inbox-written-preview-band inbox-written-preview-refs" role="region" aria-label="References">
                <span className="inbox-written-preview-label">References</span>
                <ul className="inbox-written-preview-ref-list">
                  {summary.references.map((ref) => (
                    <li key={`${ref.kind}:${ref.kind === "url" ? ref.href : ref.label}`}>
                      <span className="voice-reply-summary-source dim">#{ref.sourceOrdinal} · </span>
                      {ref.kind === "url" ? (
                        <Tooltip label={`Open ${ref.href} in your browser`}>
                          <a href={ref.href} target="_blank" rel="noreferrer noopener">{ref.label}</a>
                        </Tooltip>
                      ) : (
                        <code>{ref.label}</code>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}

        <div className="agent-report-actions voice-reply-group-actions">
          <InboxActionButton
            action="toggle-originals"
            name={author}
            label={expanded ? `Hide ${replies.length} originals` : `Show ${replies.length} originals`}
            className="btn"
            ariaExpanded={expanded}
            ariaControls={originalsId}
            tooltip={expanded ? "Collapse the individual original replies" : `Show all ${replies.length} original replies with timestamps and individual actions. Does not mark anything read`}
            onClick={() => setExpanded(current => !current)}
          />
          {controls.onMarkGroupRead && (
            <InboxActionButton
              action="mark-group-read"
              name={author}
              label={`Mark ${replies.length} read`}
              className="btn btn-primary"
              disabled={batchBusy}
              // The card's default for Cmd+Enter until one original is selected: that original's own
              // card then leads with its Mark read, which must be the one the shortcut presses.
              // Its mouse behavior is what it was before it became a default: clearing the last
              // group leaves the inbox open on its all-clear line instead of closing it ("keep-open").
              dialogDefault={selectedOriginalId === null ? "keep-open" : false}
              // While one original owns Cmd+Enter this is not the default, but its click is still a
              // press that keeps the inbox open.
              dialogPress={selectedOriginalId === null ? undefined : "keep-open"}
              tooltip={`Mark the ${replies.length} listed unread replies in this conversation read${selectedOriginalId === null ? " (Cmd+Enter)" : ""}. Replies arriving after this click stay unread`}
              onClick={() => { void runBatchMarkRead(replies); }}
            />
          )}
          {sessionLive && controls.onOpenSession && (
            <InboxActionButton
              action="open-conversation"
              name={author}
              label="Open conversation"
              className="btn btn-ghost"
              tooltip="Open this conversation without marking any replies read"
              onClick={() => controls.onOpenSession!(latestReply.sessionId)}
            />
          )}
          <span className="inbox-spacer" />
          <InboxActionButton
            action="mute-replies"
            name={author}
            label={`Mute ${name}'s replies`}
            tooltip={`Stop listing ${name}'s replies in the inbox. Nothing is marked read and replies are still filed. Unmute in Settings > Voice > Spoken replies`}
            onClick={() => {
              setMuteError(null);
              void controls.onMute(latestReply).then(refused => { if (refused) setMuteError(refused); });
            }}
          />
        </div>

        {batchOutcome && !batchOutcome.ok && (
          <div className="voice-reply-batch-error" role="alert">
            <p className="inbox-line inbox-error">{replyBatchFailureText(batchOutcome)}</p>
            {canRetryRemaining && (
              <InboxActionButton
                action="mark-group-read"
                name={author}
                label={`Retry remaining (${batchOutcome.remaining.length})`}
                className="btn btn-ghost"
                disabled={batchBusy}
                tooltip="Retry marking only the remaining captured replies read. Newly arrived replies are untouched"
                onClick={() => { void runBatchMarkRead(batchOutcome.remaining); }}
              />
            )}
          </div>
        )}

        {muteError && <p className="inbox-line inbox-error" role="alert">{muteError}</p>}

        {expanded && (
          <div
            id={originalsId}
            className="voice-reply-originals"
            role="region"
            aria-label={`Original replies (${replies.length})`}
          >
            {allOriginals.map((entry) =>
              selectedOriginalId === entry.reply.id ? (
                <ReplyCard
                  key={entry.reply.id}
                  reply={entry.reply}
                  controls={controls}
                  memberOrdinal={entry.ordinal}
                  memberTotal={replies.length}
                />
              ) : (
                <OriginalReplyRow
                  key={entry.reply.id}
                  entry={entry}
                  total={replies.length}
                  controls={controls}
                  onSelect={() => setSelectedOriginalId(entry.reply.id)}
                />
              ),
            )}
          </div>
        )}
      </div>
    </article>
  );
}
