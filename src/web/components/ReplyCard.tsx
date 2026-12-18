import { useContext, useEffect, useState, type ReactNode } from "react";
import type { ReplyTarget } from "@shared/reports.ts";
import { spokenNameLabel } from "@shared/voice-names.ts";
import { NO_SPOKEN_VERSION, REPLY_DELIVERY_REASON_LABELS, replyTitle, type VoiceReplyItem } from "@shared/voice-replies.ts";
import { relativeTime } from "../lib/format.ts";
import { inboxSubjectText, useAuthorSubject } from "../lib/inbox-subject.ts";
import { rememberReplyDraftSource } from "../lib/reportDrafts.ts";
import { useReportAuthorIdentity } from "../lib/sessionReports.ts";
import { VoiceAnswersContext } from "../lib/voice-open-cards.ts";
import { VoiceRosterContext } from "../lib/voice-roster.ts";
import { InboxActionButton } from "./AgentName.tsx";
import { InboxAnswer } from "./InboxAnswer.tsx";
import { InboxHead } from "./InboxHead.tsx";
import { InboxVoiceFoot } from "./InboxVoiceFoot.tsx";
import { InboxWrittenPreview } from "./InboxWrittenPreview.tsx";

/** Where a Reply card keeps what the operator is typing (`lib/reportDrafts.ts`), apart from every report's. */
export function replyDraftKey(reply: Pick<VoiceReplyItem, "id">): string {
  return "reply:" + reply.id;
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
  /** Start, or retry, the follow-up task. Resolves to why it failed, or null. */
  onFollowUp: (reply: VoiceReplyItem, text: string) => Promise<string | null>;
  /** Mark it read. Resolves to why the daemon refused, or null. */
  onMarkRead: (reply: VoiceReplyItem) => Promise<string | null>;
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
export function ReplyCard({ reply, controls }: { reply: VoiceReplyItem; controls: InboxReplyControls }): React.JSX.Element {
  const author = useReportAuthorIdentity(reply.author);
  const name = spokenNameLabel(author);
  const subject = useAuthorSubject(reply);
  const voice = !!useContext(VoiceAnswersContext);
  // A task keeps its call sign across sessions, as on the report card.
  const speaker = useContext(VoiceRosterContext).find(r => r.key === reply.author.key || (r.taskId && r.taskId === reply.taskId) || r.sessionId === reply.sessionId);
  const title = replyTitle(reply.text);
  const deliveryReason = reply.deliveryReason ? REPLY_DELIVERY_REASON_LABELS[reply.deliveryReason] : null;
  useEffect(() => {
    rememberReplyDraftSource({ replyId: reply.id, sessionId: reply.sessionId, authorName: name, title });
  }, [reply.id, reply.sessionId, name, title]);
  const job = controls.playing(reply);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(reply.playable ? null : NO_SPOKEN_VERSION);
  const { playUnavailable, voiceRevision } = controls;
  useEffect(() => {
    if (!reply.playable) return;
    let current = true;
    void playUnavailable(reply).then(reason => { if (current) setUnavailable(reason); });
    return () => { current = false; };
    // Asked again when voice state changes: a mute, a call, playback off or a voice download.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the Reply's identity is its id
  }, [reply.id, reply.playable, voiceRevision, playUnavailable]);
  const act = (work: () => Promise<string | null>) => () => {
    setError(null);
    void work().then(refused => { if (refused) setError(refused); });
  };
  const playReason = job ? null : unavailable;
  // The card's one row of controls: Mark read (the dialog's default for Cmd+Enter) leads, then the
  // answer's own button, then Play, and Mute at the far edge. `InboxAnswer` hands over its button.
  const actionRow = (answer: ReactNode, drafting: boolean) => (
    <div className="agent-report-actions">
      <InboxActionButton
        action="mark-read"
        name={author}
        className={drafting ? "btn" : "btn btn-primary"}
        tooltip="Mark this reply read (Cmd+Enter). It leaves the inbox and the to read figure, and stays in its conversation"
        cardOpen
        dialogDefault
        onClick={act(() => controls.onMarkRead(reply))}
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
    <article data-voice-kind={voice ? "reply" : undefined} data-voice-id={reply.id} data-voice-session={reply.sessionId}
      data-voice-key={speaker?.key} className="agent-report-card is-open voice-reply-card" aria-label={`Reply: ${title}, from ${inboxSubjectText(subject)}`}>
      {/* The list row shows the first line as the title; the pane renders under its session's name. */}
      <InboxHead subject={subject} lead={<span className="inbox-glyph" aria-hidden>↩</span>} facts={[relativeTime(reply.filedAt), "Reply"]} />
      <div className="agent-report-body">
        <InboxWrittenPreview key={reply.id} id={`reply-${reply.id}`} markdown={reply.text} author={author} reason={deliveryReason} />
        {reply.truncated && <p className="inbox-line dim">This reply is longer than the inbox keeps. The rest is in the conversation.</p>}
        <InboxAnswer
          noun="reply"
          author={reply.author}
          draftKey={replyDraftKey(reply)}
          pendingFollowUp={reply.followUpTaskId !== null}
          target={controls.targetFor(reply)}
          onReply={text => controls.onReply(reply, text)}
          onFollowUp={text => controls.onFollowUp(reply, text)}
          actionRow={actionRow}
        />
        {playReason && <p className="inbox-line dim voice-reply-play-reason">{playReason}</p>}
      </div>
      {error && <p className="inbox-line inbox-error" role="alert">{error}</p>}
      {voice && <InboxVoiceFoot name={speaker} />}
    </article>
  );
}
