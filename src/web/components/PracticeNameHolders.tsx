import { useState } from "react";
import { isTerminalTask } from "@shared/task-status.ts";
import type { Task } from "@shared/types.ts";
import { heldPracticeCallSign } from "@shared/voice-practice.ts";
import { api } from "../lib/api.ts";
import { Tooltip } from "./Tooltip.tsx";

/** One unfinished task that still holds a practice call sign, and the name it holds. */
export interface PracticeNameHolder {
  task: Task;
  name: string;
}

/**
 * Unfinished ordinary work that still holds a voice practice call sign from before the names were
 * reserved (`heldPracticeCallSign`). Finished work is left out: it answers to nothing either way.
 */
export function practiceNameHolders(tasks: readonly Task[]): PracticeNameHolder[] {
  return tasks.flatMap((task) => {
    const name = heldPracticeCallSign(task);
    return name && !isTerminalTask(task.status) ? [{ task, name }] : [];
  });
}

/**
 * What a failed **New call sign** says. Only an answer from the daemon (one with a status) is a
 * refusal the task certainly kept its name through; a request that timed out or lost its answer may
 * have renamed it anyway, so that says it could not be confirmed. The list itself reconciles: it
 * reads the live tasks, so a holder the rename did reach drops out of it.
 */
export function practiceNameRefusal(title: string, name: string, result: { error?: string; status?: number }): string {
  return result.status !== undefined
    ? `“${title}” kept ${name}. ${result.error ?? "The change was refused."}`
    : `Mission Control could not confirm whether “${title}” got a new call sign (${result.error ?? "no answer"}). It drops out of this list once it has one; if it is still here, try again.`;
}

/** A **New call sign** press that did not come back as a success: the task it was for, and the answer. */
export interface PracticeNameFailure {
  taskId: string;
  result: { error?: string; status?: number };
}

/**
 * What to say about a failed press, read against the task as it is now rather than as it was when
 * the button was pressed. A task that still holds a practice name gets the refusal (or, with no
 * answer, the unconfirmed message); one that no longer holds it, because a rename whose answer was
 * lost did land or another window renamed it, gets the name it answers to now. A task that is gone
 * or finished leaves nothing to say.
 */
export function practiceNameFailureNotice(
  tasks: readonly Task[],
  failure: PracticeNameFailure,
): { role: "alert" | "status"; text: string } | null {
  const task = tasks.find((candidate) => candidate.id === failure.taskId);
  if (!task || isTerminalTask(task.status)) return null;
  const held = heldPracticeCallSign(task);
  if (held) return { role: "alert", text: practiceNameRefusal(task.title, held, failure.result) };
  return {
    role: "status",
    text: task.callSign ? `“${task.title}” now answers to ${task.callSign}.` : `“${task.title}” has no call sign now. Set one in its editor.`,
  };
}

/**
 * Says which agents kept a practice name from before Echo and Nova were reserved: each keeps
 * working, but does not answer to it. Nothing renames one on its own, so the operator is never
 * surprised by an agent changing name mid-work; **New call sign** gives it a fresh automatic name
 * when they choose. Shown in Settings > Voice and on the practice page; absent when no task holds one.
 */
export function PracticeNameHolders({ tasks }: { tasks: readonly Task[] }): React.JSX.Element | null {
  const holders = practiceNameHolders(tasks);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<PracticeNameFailure | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  // Read on every render, so the message follows the live task once its update arrives.
  const failed = failure ? practiceNameFailureNotice(tasks, failure) : null;
  if (holders.length === 0 && !outcome && !failed) return null;

  const replace = async ({ task }: PracticeNameHolder): Promise<void> => {
    setBusy(task.id);
    setFailure(null);
    setOutcome(null);
    try {
      const result = await api.replacePracticeCallSign(task.id);
      if (!result.ok) {
        setFailure({ taskId: task.id, result: { ...(result.error !== undefined ? { error: result.error } : {}), ...(result.status !== undefined ? { status: result.status } : {}) } });
        return;
      }
      setOutcome(result.callSign
        ? `“${task.title}” now answers to ${result.callSign}.`
        : `No distinctive name was free, so “${task.title}” has no call sign now. Set one in its editor.`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="practice-name-holders" role="region" aria-label="Agents holding a practice name">
      {holders.length > 0 && (
        <ul>
          {holders.map((holder) => (
            <li key={holder.task.id}>
              <p>
                “{holder.task.title}” was named {holder.name} before {holder.name} was kept for voice practice.
                It keeps working, but it does not answer to {holder.name} until you give it a new call sign.
              </p>
              <Tooltip label={`Give “${holder.task.title}” a fresh automatic call sign`}>
                <button
                  type="button"
                  className="btn"
                  aria-label={`New call sign for “${holder.task.title}”`}
                  disabled={busy !== null}
                  onClick={() => void replace(holder)}
                >
                  New call sign
                </button>
              </Tooltip>
            </li>
          ))}
        </ul>
      )}
      {outcome && <p className="practice-name-holders-outcome" role="status">{outcome}</p>}
      {failed?.role === "alert" && <p className="settings-error" role="alert">{failed.text}</p>}
      {failed?.role === "status" && <p className="practice-name-holders-outcome" role="status">{failed.text}</p>}
    </div>
  );
}
