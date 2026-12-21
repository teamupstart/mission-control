import { useFeatureFlag } from "../useFeatureFlag.ts";
import { episodeDeliveryLabel, sessionEndActions } from "../lib/session-end-actions.ts";
import { useState } from "react";
import { X } from "lucide-react";
import { Icon } from "./Icon.tsx";
import { taskHasWorktrees } from "@shared/task-repos.ts";
import {
  COMPLETE_NO_TASK_TEXT,
  COMPLETE_TASK_TAIL,
  SCOUT_WARNING_NOTE,
  SCOUT_WARNING_TITLE,
  completeSatisfyWhy,
  completeWorktreeText,
} from "@shared/session-end-copy.ts";
import { managedEndDisposition, type Session, type Task } from "@shared/types.ts";
import { api } from "../lib/api.ts";
import { retroBackstopOffer, retroOutcome, type ResidentRetroContext } from "../lib/retro-offer.ts";
import { useTourTaskTargetRef } from "../tour/target-context.tsx";
import { AgentDot } from "./session-bits.tsx";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * Finish a session's task and close the session.
 *
 * The counterpart to Kill, and it exists because Kill was for a long time the only way
 * to end a session that had finished its work. That left the task settled as `failed`
 * or `cancelled` - both of which mean "this did not happen" to every task declared to
 * wait on it - so an operator who did the work and reached for the nearest button
 * silently deadlocked everything behind it.
 *
 * The checkbox is the interesting part, and it is a real decision rather than a
 * formality. A declared dependency is otherwise satisfied ONLY by a merged PR, because
 * a dependent task cuts a fresh worktree from the default branch and therefore does not
 * contain unmerged prerequisite work. So the box is pre-ticked exactly when there is no
 * unmerged PR to worry about - a scout, a session whose change landed by another route -
 * and left CLEAR when this session has an open one, where ticking it means consciously
 * starting the next task on a base that is missing this one's commits.
 */
export function CompleteModal({
  session,
  tasks,
  tourOutcome,
  lead,
  resident,
  onCompleted,
  onClose,
}: {
  session: Session;
  /** Every task, to count what this completion would release. */
  tasks: Task[];
  /**
   * Read-only outcome shown by the See the work spike. Its presence keeps both terminal
   * actions inert; the tour controller owns the one fixed completion path.
   */
  tourOutcome?: string;
  /** Why the dialog opened on its own, when it did - Restart on new profile's offer. */
  lead?: string;
  /** What the dashboard knows about a resident session's profile, for its retro offer. */
  resident?: ResidentRetroContext;
  /** Fired once the task is closed and session shutdown is accepted, so App drops detail. */
  onCompleted?: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const actions = sessionEndActions(session, useFeatureFlag("managed-session-completion"));
  const task = actions.task ?? tasks.find(t => t.id === session.managedEpisode?.taskId);
  const taskDetails = tasks.find((candidate) => candidate.id === task?.id);
  const tourPreview = tourOutcome !== undefined;
  const [outcome, setOutcome] = useState(tourOutcome ?? "");
  const tourTargetRef = useTourTaskTargetRef<HTMLElement>("see-work:complete-modal", task?.id);
  // Never pre-ticked. Releasing dependents without a merge is a claim only a human can
  // make, so it is always an explicit act.
  //
  // A `prState === "merged"` preselect was tried and removed: that value is not reachable
  // here after the ordinary merge path, because `reconcileWorkEpisodeMerge` clears the
  // session's PR match as it retires the episode. It would have preselected nothing while
  // reading as though it sometimes did - and the other states are worse to trust. `null`
  // is "the poller has not answered yet", which is at its most likely in exactly the
  // window after an agent opens a pull request, when releasing dependents onto a base
  // without its commits does the most damage.
  const [satisfy, setSatisfy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Archive problems the daemon has verified and the operator may explicitly accept. */
  const [scoutWarning, setScoutWarning] = useState<{
    sessionId: string;
    taskId: string;
    problems: string[];
  } | null>(null);
  // A modal can stay mounted while its live session snapshot changes. Never let one
  // scout's warning authorize a later task or work episode that happens to reuse it.
  const episode = session.managedEpisode?.refusal ? null : session.managedEpisode;
  const activeScoutWarning =
    !episode && scoutWarning?.sessionId === session.id && scoutWarning.taskId === task?.id
      ? scoutWarning.problems
      : null;
  /** A success worth saying out loud - today, only the retro that became a backlog task. */
  const [notice, setNotice] = useState<string | null>(null);

  /**
   * The last place a retro can be offered, for the session that never opened a pull request.
   *
   * The card-level offer waits for the Inspector to have finished with a PR; a scout, a
   * spike, or anything whose change landed by another route never reaches that moment, and
   * this dialog is the last time anybody looks at it. So the timing condition is dropped
   * here and the worthiness condition is not - see `retroBackstopOffer`.
   *
   * It does NOT complete the task, and that is the whole point of the placement: the retro is
   * a turn this session has to take, so completing and killing it first would deliver the
   * instruction into a conversation that is being torn down. Complete is still one click away
   * once the retro has been through its approvals.
   *
   * A resident's retro is the other kind: it reviews the resident's conversation and proposes
   * changes to its standing instructions, which the operator selects from in a review before
   * coming back here to complete it.
   */
  const retro = retroBackstopOffer(session, resident);
  const retroLabel = retro?.label ?? (tourPreview ? "Run a retro first" : null);

  // Tasks held up by an operator-declared edge onto this one that no merge has closed.
  // Counted here rather than asked of the server: the dashboard already holds every
  // task, and a number that lagged the snapshot would be a promise about work the
  // confirm is not actually going to release.
  const confirmedTaskId = session.managedEpisode?.taskId ?? task?.id;
  const dependents = confirmedTaskId
    ? tasks.filter((candidate) =>
        candidate.dependencies.some(
          (dependency) =>
            dependency.type === "task" &&
            dependency.taskId === confirmedTaskId &&
            dependency.satisfiedAt === null,
        ),
      )
    : [];

  const canComplete = Boolean(task || episode) && !busy && !tourPreview;

  async function confirm(): Promise<void> {
    if (!canComplete) return;
    if (episode) {
      setBusy(true);
      const result = await api.endEpisode(episode);
      setBusy(false);
      if (!result.ok) { setError(result.error ?? "Could not end this episode"); return; }
      onCompleted?.();
      close();
      return;
    }
    if (!task) return;
    setBusy(true);
    setError(null);
    // The daemon owns the sequence and the outcome default: it records the task, then closes the
    // session unless completion already requested the stop.
    const completed = await api.completeAndClose(session.id, {
      outcome: outcome.trim(),
      satisfyDependents: satisfy,
      confirmIncompleteScout: activeScoutWarning !== null,
    });
    setBusy(false);
    if (!completed.ok) {
      if (completed.confirmIncompleteScout && completed.problems?.length) {
        setScoutWarning({ sessionId: session.id, taskId: task.id, problems: completed.problems });
        return;
      }
      setScoutWarning(null);
      setError(completed.error ?? "could not complete the task");
      return;
    }
    onCompleted?.();
    close();
  }

  function close(): void {
    setScoutWarning(null);
    onClose();
  }

  /**
   * Send the retro and step out of the way.
   *
   * Closes on success rather than reporting into a dialog nobody has a reason to keep
   * looking at - the answer is now in the session's own conversation, which is where the
   * operator has to go next anyway. A refusal keeps the dialog up with the daemon's own
   * sentence in the same place every other failure here is reported.
   */
  async function runRetro(): Promise<void> {
    if (busy || tourPreview) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await api.runRetro(session.id);
    setBusy(false);
    if (!result.ok) {
      setError(result.error ?? "could not start a retro for this session");
      return;
    }
    // Named rather than silent, and NOT through `error`: "filed as a backlog task because
    // this session cannot be typed into" is a different next move, not a failure, and it is
    // the one case where closing would leave the operator believing a turn is coming.
    if (result.kind === "dispatched" || result.kind === "queued") {
      setNotice(retroOutcome(result));
      return;
    }
    close();
  }

  return (
    <Overlay
      id={OVERLAY_IDS.complete}
      onClose={close}
      className="modal complete-modal"
      role="dialog"
      ariaLabel={episode && !confirmedTaskId ? "Complete session" : "Complete task and close session"}
      surfaceRef={tourTargetRef}
      closable={!busy}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void confirm();
        }}
      >
        <header className="modal-head">
          <h2>Complete {confirmedTaskId ? "task" : "session"}</h2>
          <Tooltip label="Close without completing (Escape)">
            <button
              type="button"
              className="icon-btn"
              aria-label="Close"
              onClick={close}
              disabled={busy}
            >
              <Icon icon={X} size="md" />
            </button>
          </Tooltip>
        </header>

        <div className="modal-bleed complete-body">
          {lead && <p className="complete-why" role="status">{lead}</p>}
          <p className="complete-lead">
            <AgentDot agent={session.agent} />
            <span className="complete-name">{session.name || "(unnamed)"}</span>
          </p>

          {episode ? (
            <p>{task?.title ?? episode.taskId ?? session.name} · {episodeDeliveryLabel(episode)}.
              {" "}{dependents.length} dependent tasks still waiting.
              {episode.checkouts.length > 0 && " Checkouts held for guarded recovery: " + episode.checkouts.join(", ")}</p>
          ) : task ? (
            <>
              <p className="complete-task">
                Marks <strong>{task.title}</strong> {COMPLETE_TASK_TAIL}{" "}
                {completeWorktreeText(Boolean(taskDetails && taskHasWorktrees(taskDetails)))}
              </p>

              <label className="complete-field">
                <span>Outcome (optional)</span>
                <input
                  className="complete-outcome"
                  autoFocus
                  value={outcome}
                  disabled={busy}
                  readOnly={tourPreview}
                  placeholder="Add a note, e.g. shipped in PR #193"
                  onChange={(e) => setOutcome(e.target.value)}
                />
                {tourPreview && (
                  <span className="complete-tour-note">
                    Prefilled for the tour. The guide owns completion and will not run a retro.
                  </span>
                )}
              </label>

              {dependents.length > 0 && (
                <label className="complete-satisfy">
                  <Tooltip
                    label={
                      session.prState === "merged"
                        ? "Satisfies their dependency on this task, which its merged pull request already evidences"
                        : "Satisfies their dependency on this task without a merged pull request - they will be cut from the default branch, which may not hold its commits"
                    }
                  >
                    <input
                      type="checkbox"
                      checked={satisfy}
                      disabled={busy}
                      onChange={(e) => setSatisfy(e.target.checked)}
                    />
                  </Tooltip>
                  <span>
                    Unblock the <strong>{dependents.length}</strong> task
                    {dependents.length === 1 ? "" : "s"} waiting on this
                  </span>
                </label>
              )}
              {dependents.length > 0 && (
                <p className="complete-satisfy-why">
                  {completeSatisfyWhy(satisfy, session.prState)}
                </p>
              )}
              {dependents.length > 0 && (
                <ul className="complete-dependents">
                  {dependents.slice(0, 5).map((d) => (
                    <li key={d.id}>{d.title}</li>
                  ))}
                  {dependents.length > 5 && (
                    <li className="complete-more">…and {dependents.length - 5} more</li>
                  )}
                </ul>
              )}
            </>
          ) : (
            <p className="complete-none">
              {COMPLETE_NO_TASK_TEXT}
            </p>
          )}

          {activeScoutWarning && (
            <div className="complete-warning" role="alert">
              <strong>{SCOUT_WARNING_TITLE}</strong>
              <p>{activeScoutWarning.join("; ")}</p>
              <p>{SCOUT_WARNING_NOTE}</p>
            </div>
          )}
          {error && <p className="complete-error">{error}</p>}
          {notice && <p className="complete-notice" role="status">{notice}</p>}
        </div>

        <footer className="modal-foot">
          {/* Before the spacer, so it sits on the dialog's own side of the row rather than
              lining up with Cancel and Complete. This is not a third way to answer the
              dialog's question - it is the one thing worth doing BEFORE answering it. */}
          {retroLabel && (
            <Tooltip
              label={
                tourPreview
                  ? "Shown for comparison. This tour will not start a retro."
                  : retro!.tooltip
              }
            >
              <button
                type="button"
                className="btn btn-ghost complete-retro"
                onClick={() => void runRetro()}
                disabled={busy || tourPreview}
              >
                {retroLabel}
              </button>
            </Tooltip>
          )}
          <span className="actions-spacer" />
          <Tooltip label="Leave the task and the agent alone">
            <button type="button" className="btn btn-ghost" onClick={close} disabled={busy}>
              Cancel
            </button>
          </Tooltip>
          <Tooltip
            label={
              tourPreview
                ? "Use Complete tour in the guide to record this fixed outcome"
                : activeScoutWarning
                  ? "Confirm that this task may close without an archived scout report"
                : task
                ? "Mark the task done, then terminate this agent"
                : "This session has no task to complete"
            }
          >
            <button
              type="submit"
              className={`btn ${activeScoutWarning ? "btn-danger" : "btn-primary"}`}
              disabled={!canComplete}
            >
              {busy
                ? "Completing…"
                : episode
                  ? (managedEndDisposition(episode) === "Completed" ? "Complete" : "End without shipping")
                  : activeScoutWarning ? "Close without report" : "Complete & close"}
            </button>
          </Tooltip>
        </footer>
      </form>
    </Overlay>
  );
}
