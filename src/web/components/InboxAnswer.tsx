import { useId, useState, type ReactNode } from "react";
import { spokenNameLabel } from "@shared/voice-names.ts";
import type { ReplyTarget, ReportAuthor } from "@shared/reports.ts";
import { useReportAuthorIdentity } from "../lib/sessionReports.ts";
import { useReportDraft } from "../lib/reportDrafts.ts";
import { InboxActionButton } from "./AgentName.tsx";

/** What one kind of answer contributes: the lines and box above the row, and its button in it. */
type AnswerParts = { body: ReactNode; button: ReactNode };

/**
 * How the operator answers an inbox item by where its agent is now: an agent report
 * (`ReportCard`) or a voice Reply (`ReplyCard`), by the same rule (`replyTarget`). A reply box
 * while the agent can take a message (`reply`); a line saying a resident is not running, with
 * where to launch it, as text; a line saying a running session cannot take a message; Start a
 * follow-up task (`follow-up`) for a standard session that has ended; or a line saying no
 * follow-up can be started when the item stored no repository. A follow-up task created by an
 * earlier press whose dispatch failed outranks everything else: its Retry dispatches that same
 * task, so the box that would file a second one is not offered.
 *
 * Every kind of answer is reduced to `AnswerParts` by one exhaustive switch, and the card's row
 * (`actionRow`, owned by the card) is drawn once below them, so no kind can leave out the card's
 * own controls. The whole answer is the card's composer, docked at the foot of the inbox pane so
 * it stays in reach under a long body. Mark read is the row's primary button until the box holds
 * words; then the box's own button (Send reply, or Start a follow-up task) is, and `actionRow`
 * is told so through `drafting`. The draft and the send state stay here, so a keystroke re-renders this part of the
 * card alone. Cmd+Enter typed in the box belongs to the box only while the box holds words: it
 * presses the box's own button (`data-dialog-default-button`), so a half-written reply is sent,
 * never marked read behind it. While the box is empty it names no button, so the shortcut presses
 * the card's default (Mark read) like anywhere else in the pane. While a send is in flight the box
 * is disabled and `actionRow` is told so (`busy`), so the card's own Mark read cannot answer a
 * second press of the shortcut for an item whose answer is still on its way.
 */
export function InboxAnswer({
  noun,
  author: storedAuthor,
  draftKey,
  pendingFollowUp,
  target,
  onReply,
  onFollowUp,
  actionRow,
  sendBlockedReason = null,
  holdSends = false,
  docked = true,
  enableDictation = true,
  inputAriaLabel,
}: {
  /** What the card is, as its copy names it. */
  noun: "report" | "reply";
  author: ReportAuthor;
  /** Where the draft is kept (`lib/reportDrafts.ts`): a report's chain, so a replacement keeps the words. */
  draftKey: string;
  /** A follow-up task was created and its dispatch failed or is held: Retry dispatches it. */
  pendingFollowUp: boolean;
  target: ReplyTarget;
  onReply: (text: string) => Promise<string | null>;
  onFollowUp: (text: string) => Promise<string | null>;
  /** The card's row, given the answer's own button, whether the box holds words, and whether a send is in flight. */
  actionRow: (answer: ReactNode, drafting: boolean, busy: boolean) => ReactNode;
  /** When non-null, prevents sending a reply until an explicit handoff confirmation is granted. */
  sendBlockedReason?: string | null;
  /** The card's own Mark read is in flight: no send or follow-up starts until it settles. */
  holdSends?: boolean;
  /** Whether to dock at the foot of the inbox pane (false for inline nested composers). */
  docked?: boolean;
  /** Whether voice dictation binds to this composer's action button. */
  enableDictation?: boolean;
  /** Optional explicit aria-label override for the reply/follow-up textarea. */
  inputAriaLabel?: string;
}): React.JSX.Element {
  const author = useReportAuthorIdentity(storedAuthor);
  const name = spokenNameLabel(author);
  // Held outside React state (`lib/reportDrafts.ts`): a keystroke re-renders this part of the card alone.
  const [draft, onDraft] = useReportDraft(draftKey);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const sendId = `${noun}-send-${useId()}`;
  const drafting = draft.trim() !== "";
  const sendClass = drafting ? "btn btn-primary" : "btn";
  // The dashboard clears the draft once a send is accepted; a refusal leaves it in the box.
  const run = (send: (text: string) => Promise<string | null>, text: string) => {
    if (holdSends) return Promise.resolve();
    setBusy(true);
    setFailure(null);
    return send(text).then((error) => {
      setBusy(false);
      setFailure(error);
    });
  };

  const parts = ((): AnswerParts => {
    if (pendingFollowUp) {
      return {
        body: <p className="inbox-line">Follow-up task created but not started.</p>,
        button: (
          <InboxActionButton
            action="follow-up"
            name={author}
            label="Retry"
            className="btn"
            tooltip={`Dispatch the follow-up task this ${noun} already started. It is never filed twice; if that task was deleted, you are asked for instructions for a new one`}
            disabled={busy || holdSends}
            cardOpen={enableDictation}
            voiceEnabled={enableDictation}
            onClick={() => run(onFollowUp, "")}
          />
        ),
      };
    }
    switch (target.kind) {
      case "notice":
        return {
          body: <p className="inbox-line dim">Mission Control posted this notice. There is no one to reply to.</p>,
          button: null,
        };
      case "resident-not-running":
        return {
          body: (
            <>
              <p className="inbox-line"><strong>{name} isn't running.</strong></p>
              <p className="inbox-line dim">To reply, launch it again from the Residents drawer.</p>
            </>
          ),
          button: null,
        };
      case "unreachable":
        return {
          body: (
            <p className="inbox-line dim">
              {name}'s session is still running but cannot take a message from here. It is not ended,
              so no follow-up task is offered either.
            </p>
          ),
          button: null,
        };
      case "gone-no-repository":
        return {
          body: (
            <p className="inbox-line dim">
              This session has ended, and its {noun} recorded no repository, so a follow-up task
              cannot be started from here.
            </p>
          ),
          button: null,
        };
      case "live":
      case "gone": {
        const live = target.kind === "live";
        return {
          body: (
            <>
              {!live && (
                <p className="inbox-line dim">
                  This session has ended and is never resumed. A follow-up task starts a new session
                  with this {noun} as its context.
                </p>
              )}
              <textarea
                className="agent-report-reply"
                aria-label={inputAriaLabel ?? (live ? `Reply to ${name}` : "Instructions for the follow-up task")}
                placeholder={live ? `Reply to ${name}. The message names and restates this ${noun}` : "What the follow-up task should do"}
                rows={3}
                value={draft}
                disabled={busy}
                data-dialog-default-button={drafting && !holdSends ? sendId : undefined}
                onChange={(event) => onDraft(event.target.value)}
              />
            </>
          ),
          button: live ? (
            <InboxActionButton
              action="reply"
              id={sendId}
              name={author}
              className={sendClass}
              tooltip={sendBlockedReason ?? `Send this reply to the agent as your message (Cmd+Enter in the reply box). It marks the ${noun} read`}
              disabled={busy || holdSends || !draft.trim() || Boolean(sendBlockedReason)}
              cardOpen={enableDictation}
              voiceEnabled={enableDictation}
              onDictate={enableDictation ? text => run(onReply, text) : undefined}
              dictateDisabled={busy || holdSends || Boolean(sendBlockedReason)}
              onClick={() => run(onReply, draft)}
            />
          ) : (
            <InboxActionButton
              action="follow-up"
              id={sendId}
              name={author}
              className={sendClass}
              tooltip={`Dispatch a new task in this ${noun}'s repository with your words and the ${noun} as context (Cmd+Enter in the box). It marks the ${noun} read once the task is dispatched`}
              disabled={busy || holdSends || !draft.trim()}
              cardOpen={enableDictation}
              voiceEnabled={enableDictation}
              onDictate={enableDictation ? text => run(onFollowUp, text) : undefined}
              dictateDisabled={busy || holdSends}
              onClick={() => run(onFollowUp, draft)}
            />
          ),
        };
      }
    }
  })();

  return (
    <div className={docked ? "agent-report-answer inbox-composer" : "agent-report-answer agent-report-answer-inline"}>
      {parts.body}
      {failure && <p className="inbox-line inbox-error" role="alert">{failure}</p>}
      {actionRow(parts.button, drafting, busy)}
    </div>
  );
}
