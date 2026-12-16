import type { RetroResponse } from "./protocol.ts";

/**
 * What the Kill and Complete dialogs tell the operator, as text. The dashboard modals and
 * `mctl kill` / `mctl complete` both read these, so the warning a terminal prints is the warning
 * the dialog shows for the same session. Browser safe, no `node:` imports.
 */

const POOL_SLOTS = "After verified departure, clean quarantined pool slots that pass the safety checks can be removed or returned to the pool. Slots with local work stay in place.";

/** The first sentence of the Kill dialog. */
export function killTerminatesText(killsTerminalHome: boolean): string {
  return "Terminates the agent process"
    + (killsTerminalHome
      ? " and closes its terminal session only if this is its sole pane and that can be verified. Other panes and windows are preserved"
      : "")
    + ".";
}

/** What happens to the worktrees when a session is killed. */
export function killWorktreeText(hasTask: boolean): string {
  return `${hasTask ? `${POOL_SLOTS} Other task-owned worktrees` : "Task-owned worktrees"} return automatically once the session stops, if all are clean, published to origin, and unused. Otherwise they are kept for Clean up or Worktree Settings and removed automatically after the configured retention window without a Git-visible change. Set the window in Settings > Worktrees.`;
}

/** What follows the task's title in the Kill dialog's warning. */
export const KILL_TASK_WARNING_TAIL = "will settle as failed, which blocks any task waiting on it. If the work is finished, use Complete instead.";

/** What follows the task's title in the Complete dialog's lead, up to the worktree sentences. */
export const COMPLETE_TASK_TAIL = "done, then closes this session.";

/** The Complete dialog's note on pool slots and, when the task has worktrees, their retention. */
export function completeWorktreeText(hasWorktrees: boolean): string {
  return hasWorktrees
    ? `${POOL_SLOTS} Other task-owned worktrees follow retention. The retention window starts when the last tracked session using the worktrees leaves. Automatic cleanup requires clean worktrees with commits published to origin.`
    : POOL_SLOTS;
}

/** Why a session with no task has nothing to complete. */
export const COMPLETE_NO_TASK_REASON = "has no Mission Control task, so there is nothing to mark done";
export const COMPLETE_NO_TASK_TEXT = `This session ${COMPLETE_NO_TASK_REASON}. Use Kill to close it.`;

/** What completing does to the session's pull request, which it never merges or closes. */
export function completePullRequestText(prState: string | null | undefined): string {
  return prState
    ? `Completing leaves its pull request (${prState}) as it is. It does not merge or close it.`
    : "No pull request is observed for this work. Completing does not open, merge or close one.";
}

/** The Complete dialog's line under the dependents it can unblock, for the current choice. */
export function completeSatisfyWhy(satisfy: boolean, prState: string | null | undefined): string {
  if (!satisfy) return "They stay blocked until a pull request from this work is merged.";
  return prState === "open"
    ? "This session has an open pull request. Those tasks will be cut from the default branch, which does not contain its unmerged commits."
    : "Mission Control has not seen a merge for this work, so those tasks may be cut from a branch without its commits.";
}

/** The warning a scout's completion raises when no verified report can be archived. */
export const SCOUT_WARNING_TITLE = "No submitted scout report is ready to archive.";
export const SCOUT_WARNING_NOTE = "Close only if you do not need a verified report. Cleanup may still preserve report files already in the checkout.";

/** What a memory retro asks of a session, said by the dashboard's retro offers and by `mctl complete`. */
export const WHAT_RETRO_DOES =
  "Ask this session to review its own transcript and propose up to 3 repository memories."
  + " You approve or reject each one, and nothing is written or committed until you do.";

/** What a resident's retro asks of it: changes to its standing instructions, not repository memory. */
export const WHAT_RESIDENT_RETRO_DOES =
  "Ask this resident to review its conversation and propose changes to its standing instructions"
  + " or its Persona. You choose which changes to apply, and nothing changes until you do.";

/** What the Complete dialog's retro offer says about the task and the session while it runs. */
export const RETRO_STAYS_OPEN = "The task stays open and this session stays alive so it can answer.";
export const RESIDENT_RETRO_STAYS_OPEN = "The task stays open and this resident stays alive so it can answer.";

/** What each daemon success arm means to the person who clicked, in one line. */
export function retroOutcome(result: RetroResponse): string {
  switch (result.kind) {
    case "delivered":
      return "Retro sent - the session will propose memories for you to approve.";
    case "dispatched":
      return "This session can no longer be typed into, so a retro task was filed in the backlog.";
    case "started":
      return `Retro started in a new task: ${result.task.title}. The original task remains complete.`;
    case "queued":
      return `Retro follow-up queued as ${result.task.title}. The original task remains complete. ${result.reason}`;
  }
}
