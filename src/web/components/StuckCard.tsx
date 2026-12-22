import { InboxVoiceFoot } from "./InboxVoiceFoot.tsx";
import { VoiceAnswersContext } from "../lib/voice-open-cards.ts";
import { VoiceRosterContext } from "../lib/voice-roster.ts";
import { useContext, useEffect, useId, useRef, useState } from "react";
import { canMessage } from "@shared/pane.ts";
import { canInterruptSession } from "@shared/session.ts";
import type { Stall, StallFacts } from "@shared/stall.ts";
import type { Session } from "@shared/types.ts";
import { api } from "../lib/api.ts";
import { parkedMissingStep, parkedStep, STUCK_RULE_LABELS, useStallActions } from "../lib/stall-actions.ts";
import { interruptReport, type InterruptOutcome } from "../lib/interrupting.ts";
import type { AgentNameView } from "../lib/agent-names.ts";
import { InboxActionButton } from "./AgentName.tsx";
import { InboxHead } from "./InboxHead.tsx";
import { relativeTime } from "../lib/format.ts";
import { AgentDot } from "./session-bits.tsx";
import { REVIEW_SNOOZE_DELAYS, type ReviewSnoozeDelayId } from "@shared/review-snooze.ts";
import { reminderClock } from "../lib/review-snooze.ts";
import type { HintName } from "@shared/inbox.ts";
import {
  UNSTARTED_HELD_TEXT,
  unstartedCountdownText,
  unstartedCountingDown,
  unstartedExpected,
  type UnstartedStallFacts,
} from "../lib/workflow-unstarted.ts";
import { useNow } from "../useNow.ts";

/**
 * One Stuck row: a session the daemon's stall rules flagged, with the rule that
 * fired, why, and the fix in place.
 *
 * Every control is drawn from its `INBOX_ACTIONS` entry through `InboxActionButton`, and only
 * when its target exists: Mark done only with an open task, Resubmit only on a run that a
 * resubmission can move, Tell it to push only with commits the remote has not seen, Continue on
 * a parked run only when neither of those applies and the session's next turn is the step,
 * Interrupt
 * only on a session that can be interrupted, and the message controls only on a session that
 * can receive messages. Only the Workflow runs card can cancel a run.
 *
 * Nothing here removes the row. It leaves when the daemon stops reporting the stall, which is
 * when the session has moved, or when the operator dismisses it.
 */

/**
 * What a completed Interrupt reports, in the words the session's own Interrupt uses
 * (`interruptReport`): a turn that had already ended stopped nothing and kept the queue, and a
 * stop that dropped queued messages says how many.
 */
export function interruptDone(result: InterruptOutcome): string {
  return interruptReport(result).flash ?? "Interrupted.";
}

export function StuckCard({
  session,
  stall,
  context,
  subject,
  title = subject,
  onOpenSession,
  onOpenRun,
  onComplete,
  onDismiss,
  onReplyBox,
  dismissForRule = false,
  onRemindLater,
}: {
  session: Session;
  stall: Stall;
  context: string | null;
  /** The agent's name as its spoken hints say it: the call sign, where one names it. */
  subject: AgentNameView;
  /**
   * The name the row's header prints, when it differs from `subject`: the title with the call
   * sign beside it (`agentNamePairView`). Defaults to `subject`. The row's accessible names (its
   * label, Dismiss and message box) follow this visible title; only spoken hints use `subject`.
   */
  title?: AgentNameView;
  onOpenSession: (sessionId: string) => void;
  onOpenRun: (runId: string) => void;
  /** Absent where nothing can host the Complete dialog, and Mark done is not drawn. */
  onComplete?: (sessionId: string) => void;
  onDismiss: () => void;
  /**
   * Whether this row is drawing its message box (the escalation's reply box included), reported
   * as it appears and goes: the shared `onReplyBox` contract the transcript's reply box uses, so
   * the session keeps one compose box at a time.
   */
  onReplyBox?: (present: boolean) => void;
  /**
   * Under the `inbox-title-bar` flag, Dismiss sets aside this rule for this session for good,
   * rather than until the row reports something new, and its tooltip says so.
   */
  dismissForRule?: boolean;
  /**
   * Remind me later, under the `inbox-title-bar` flag: hide the row for this rule until the
   * chosen preset has passed. Resolves to why the daemon refused, or null. Absent draws nothing.
   */
  onRemindLater?: (delay: ReviewSnoozeDelayId) => Promise<string | null>;
}): React.JSX.Element {
  const { busy, error, done, run, fixed } = useStallActions(session.id, stall);
  const [laterOpen, setLaterOpen] = useState(false);
  const [laterError, setLaterError] = useState<string | null>(null);
  const remindLater = (delay: ReviewSnoozeDelayId) => {
    if (!onRemindLater) return;
    setLaterError(null);
    setLaterOpen(false);
    void onRemindLater(delay).then(setLaterError);
  };
  // The draft is kept across a change of stall: it is the operator's words, not a report about
  // an action.
  const [draft, setDraft] = useState("");
  // Counts every edit to the message box. A send remembers the count it started at, and its
  // success clears the box only if nothing was typed since: a draft written while the send was
  // pending stays, even when it repeats the words that were sent.
  const draftEdits = useRef(0);
  const facts = stall.facts ?? null;
  const name = title.name;
  const messageable = canMessage(session) && session.state !== "exited";
  // Reported without depending on the callback's identity, as `TranscriptPanel` does: present
  // while the box is drawn, retracted when it goes or the row unmounts.
  const notifyReplyBox = useRef(onReplyBox);
  notifyReplyBox.current = onReplyBox;
  useEffect(() => {
    if (!messageable) return;
    notifyReplyBox.current?.(true);
    return () => notifyReplyBox.current?.(false);
  }, [messageable]);

  const disabled = busy !== null;
  // The message box names its Send as the button its own Cmd+Enter presses, ahead of the card's
  // primary; an empty box does nothing rather than letting a stray chord press the primary.
  const messageSendId = `stuck-message-send-${useId()}`;
  const voice = !!useContext(VoiceAnswersContext);
  const speaker = useContext(VoiceRosterContext).find(r => r.sessionId === session.id);
  const sendMessage = (text: string) => {
    if (!text.trim()) return;
    const editsAtSend = draftEdits.current;
    run("message", () => api.sendText(session.id, text.trim(), true, false), () => {
      if (text === draft && draftEdits.current === editsAtSend) setDraft("");
    })();
  };

  return (
    <section data-voice-kind={voice ? "stuck" : undefined} data-voice-id={session.id} data-voice-session={session.id} data-voice-key={speaker?.key} className="inbox-item inbox-stuck" aria-label={`${name} is stuck`}>
      <InboxHead
        subject={title}
        lead={<AgentDot agent={session.agent} />}
        context={context}
        facts={[relativeTime(stall.since ?? null), "Stuck", STUCK_RULE_LABELS[stall.kind]]}
        actions={
          <>
        <InboxActionButton
          action="open-session"
          name={subject}
          tooltip="Focus this session on the fleet"
          onClick={() => onOpenSession(session.id)}
        />
        {onRemindLater && (
          <InboxActionButton
            action="remind-later"
            name={subject}
            label="Remind me later ▾"
            tooltip="Set this row aside for a while. It comes back at the time you pick, or at once if the session stalls under another rule"
            ariaExpanded={laterOpen}
            ariaControls={laterOpen ? `stuck-later-${session.id}` : undefined}
            onClick={() => setLaterOpen((open) => !open)}
          />
        )}
        <InboxActionButton
          action="dismiss"
          name={subject}
          tooltip={(dismissForRule
            ? `Remove this from the inbox without resolving it. It does not come back for this session under the ${STUCK_RULE_LABELS[stall.kind]} rule`
            : "Remove this from the inbox without resolving it. It stays dismissed until it reports something new")
            + (facts?.kind === "workflow-unstarted" && unstartedCountingDown(facts)
              ? ". Dismissing does not stop the automatic start: Hold does"
              : "")}
          ariaLabel={`Dismiss ${name} from the inbox`}
          onClick={onDismiss}
        />
          </>
        }
      />
      {onRemindLater && laterOpen && (
        <RemindLaterPicker id={`stuck-later-${session.id}`} name={subject} onPick={remindLater} />
      )}
      {laterError && <p className="inbox-line inbox-error" role="alert">{laterError}</p>}
      <p className="inbox-line inbox-stuck-reason">{stall.reason}</p>
      {facts && <p className="inbox-line">{stuckDetail(facts)}</p>}
      {facts?.kind === "workflow-unstarted" && <UnstartedLines facts={facts} />}
      <div className="inbox-actions">
        {facts?.kind === "silent-working" && messageable && (
          <InboxActionButton
            action="nudge"
            name={subject}
            className="btn btn-primary"
            tooltip="Ask it for a one-line status and what, if anything, is blocking it (Cmd+Enter)"
            dialogDefault
            keepsInboxOpen
            disabled={disabled}
            onClick={fixed("nudge")}
          />
        )}
        {facts?.kind === "silent-working" && canInterruptSession(session) && (
          <InboxActionButton
            action="stop"
            name={subject}
            tooltip="Stop the turn it is in. Messages queued behind it are dropped"
            disabled={disabled}
            onClick={run("stop", () => api.interrupt(session.id), undefined, interruptDone)}
          />
        )}
        {facts?.kind === "unfinished-work" && messageable && (
          <InboxActionButton
            action="continue"
            name={subject}
            className="btn btn-primary"
            tooltip="Ask it to pick the open work up where it stopped (Cmd+Enter)"
            dialogDefault
            keepsInboxOpen
            disabled={disabled}
            onClick={fixed("continue")}
          />
        )}
        {facts?.kind === "unfinished-work" && facts.task && onComplete && (
          <InboxActionButton
            action="mark-done"
            name={subject}
            tooltip="Open the Complete dialog: the work is finished and nothing more is owed. It marks the task done, closes the session, and offers a retro when one is worth running"
            disabled={disabled}
            onClick={() => onComplete(session.id)}
          />
        )}
        {facts?.kind === "workflow-parked" && facts.resubmittable && (
          <InboxActionButton
            action="resubmit"
            name={subject}
            className="btn btn-primary"
            tooltip="Open the run's next repair round from the session's current work (Cmd+Enter)"
            dialogDefault
            keepsInboxOpen
            disabled={disabled}
            onClick={run("resubmit", () => api.resubmitWorkflowRun(facts.runId, facts.expectedSubmissionId))}
          />
        )}
        {facts?.kind === "workflow-parked" && parkedStep(facts) === "push" && messageable && (
          <InboxActionButton
            action="push"
            name={subject}
            className="btn btn-primary"
            tooltip="Tell it to push: the review waits for a pushed head on this branch (Cmd+Enter)"
            dialogDefault
            keepsInboxOpen
            disabled={disabled}
            onClick={fixed("push")}
          />
        )}
        {facts?.kind === "workflow-parked" && parkedStep(facts) === "next-turn" && messageable && (
          // Nothing a click on the run can move, and nothing to push: the missing step is the
          // session's own next turn (a self-resuming round, or new work to commit), so the row
          // asks it to continue.
          <InboxActionButton
            action="continue"
            name={subject}
            className="btn btn-primary"
            tooltip="Ask it to take its next turn on the parked run (Cmd+Enter)"
            dialogDefault
            keepsInboxOpen
            disabled={disabled}
            onClick={fixed("continue")}
          />
        )}
        {facts?.kind === "workflow-parked" && (
          <InboxActionButton
            action="open-run"
            name={subject}
            tooltip="Open this workflow run on the Runs page"
            onClick={() => onOpenRun(facts.runId)}
          />
        )}
        {facts?.kind === "workflow-unstarted" && facts.cause !== "unresolved_intent" && (
          <InboxActionButton
            action="submit-unstarted"
            name={subject}
            className="btn btn-primary"
            tooltip={`Start ${facts.workflowName} v${facts.workflowVersion} now on this session's current objective. The workflow's reviewers judge whether the work meets it (Cmd+Enter)`}
            dialogDefault
            keepsInboxOpen
            disabled={disabled}
            onClick={run("submit-unstarted", () => api.submitUnstartedWorkflow(session.id, unstartedExpected(facts)))}
          />
        )}
        {facts?.kind === "workflow-unstarted" && unstartedCountingDown(facts) && (
          <InboxActionButton
            action="hold-unstarted"
            name={subject}
            className="btn"
            tooltip={`Stop Foreman from starting ${facts.workflowName} v${facts.workflowVersion} on its own for this instruction. Submit now stays, and a new instruction starts a new countdown`}
            disabled={disabled}
            onClick={run("hold-unstarted", () => api.holdUnstartedWorkflow(session.id, unstartedExpected(facts)))}
          />
        )}
        {facts?.kind === "workflow-unstarted" && facts.cause === "unresolved_intent" && (
          <InboxActionButton
            action="accept-and-start"
            name={subject}
            className="btn btn-primary"
            tooltip={`Accept the objective quoted above as this session's intent, then start ${facts.workflowName} v${facts.workflowVersion} on it (Cmd+Enter)`}
            dialogDefault
            keepsInboxOpen
            disabled={disabled}
            onClick={run("accept-and-start", () => api.acceptAndStartUnstartedWorkflow(session.id, unstartedExpected(facts)))}
          />
        )}
      </div>
      {messageable && (
        <div className="inbox-message">
          <textarea
            className="inbox-message-input"
            rows={2}
            value={draft}
            data-dialog-default-button={messageSendId}
            aria-label={facts?.kind === "escalated" ? `Reply to ${name}` : `Message ${name}`}
            placeholder={facts?.kind === "escalated" ? "Reply to what Foreman escalated" : `Message ${name}`}
            onChange={(event) => {
              draftEdits.current += 1;
              setDraft(event.target.value);
            }}
          />
          <InboxActionButton
            action="message"
            name={subject}
            label={facts?.kind === "escalated" ? "Reply" : undefined}
            id={messageSendId}
            keepsInboxOpen
            tooltip="Send this to the agent as your message (Cmd+Enter in the box)"
            disabled={disabled || draft.trim() === ""}
            onDictate={sendMessage}
            dictateDisabled={disabled}
            onClick={() => sendMessage(draft)}
          />
        </div>
      )}
      {error && (
        <p className="inbox-line inbox-error" role="alert">
          {error}
        </p>
      )}
      {done && !error && (
        <p className="inbox-line" role="status">
          {done}
        </p>
      )}
      {voice && <InboxVoiceFoot name={speaker} />}
    </section>
  );
}

/** The one line that says what is open or missing, from the rule's facts. */
export function stuckDetail(facts: StallFacts): string {
  switch (facts.kind) {
    case "silent-working":
      return facts.activity
        ? `Last activity: ${facts.activity}`
        : "It has reported no activity since it went quiet.";
    case "unfinished-work": {
      const queue = facts.queueOpen === 1 ? "1 open queue item" : `${facts.queueOpen} open queue items`;
      if (facts.task) {
        return facts.queueOpen > 0
          ? `Open: the task "${facts.task.title}" and ${queue}.`
          : `Open: the task "${facts.task.title}".`;
      }
      return `Open: ${queue}. A queue's items are handled in the session.`;
    }
    case "workflow-parked":
      return `Missing step: ${parkedMissingStep(facts)}`;
    case "escalated":
      return facts.text ? `Foreman escalated: ${facts.text}` : "Foreman escalated a decision to you.";
    case "workflow-unstarted":
      return `Missing step: starting ${facts.workflowName} v${facts.workflowVersion}, which waits on this session's finished work.`;
  }
}

/**
 * The unstarted-workflow row's own lines under its reason: the objective an Accept would freeze,
 * the last refusal, and whether anything else will start it. In notice mode nothing will: the
 * row says so, so a reader does not wait for Foreman.
 */
function UnstartedLines({ facts }: { facts: UnstartedStallFacts }): React.JSX.Element {
  const countingDown = unstartedCountingDown(facts);
  // Minutes are all the line shows, so a slow tick keeps it current without re-rendering the row.
  const now = useNow(countingDown, 15_000);
  return (
    <>
      {facts.cause === "unresolved_intent" && (
        <p className="inbox-line inbox-unstarted-objective">
          {facts.objective
            ? <>Accepting freezes this objective for the run: <q>{facts.objective}</q></>
            : "This session has no objective to accept yet. Give it one from its Intent tab first."}
        </p>
      )}
      {facts.refusal && (
        <p className="inbox-line inbox-error">
          The last start was refused: {facts.refusal}
          {facts.refusalCode === "intent_proposal_open" ? " Answer the intent card in the inbox, then try again." : ""}
        </p>
      )}
      <p className="inbox-line inbox-unstarted-auto">
        {!facts.foremanRunning
          ? "Foreman is not running; submit manually."
          : facts.heldAt !== null
            ? `${UNSTARTED_HELD_TEXT}. Submit now still starts it.`
            : countingDown && facts.dueAt !== null
              ? `${unstartedCountdownText(facts.dueAt, now)}. Dismiss hides this row without stopping it; Hold stops it for this instruction.`
              : "Nothing starts it automatically. Start it here when the work is ready for review."}
      </p>
    </>
  );
}

/**
 * The presets a Stuck row's Remind me later offers: the shared `REVIEW_SNOOZE_DELAYS`, each
 * saying when the row would come back. The daemon sets the actual return time from its own clock.
 */
export function RemindLaterPicker({
  id,
  name,
  onPick,
}: {
  id: string;
  name: HintName;
  onPick: (delay: ReviewSnoozeDelayId) => void;
}): React.JSX.Element {
  const now = Date.now();
  return (
    <div className="inbox-actions stuck-remind-later" id={id} role="group" aria-label="Remind me later">
      {REVIEW_SNOOZE_DELAYS.map((delay) => (
        <InboxActionButton
          key={delay.id}
          action="remind-later"
          name={name}
          label={delay.label}
          tooltip={`Bring this row back in ${delay.label}, at ${reminderClock(now + delay.ms, now)}`}
          onClick={() => onPick(delay.id)}
        />
      ))}
    </div>
  );
}
