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

/**
 * Says which agents kept a practice name from before Echo and Nova were reserved: each keeps
 * working, but does not answer to it. Nothing renames one on its own, so the operator is never
 * surprised by an agent changing name mid-work; **New call sign** gives it a fresh automatic name
 * when they choose. Shown in Settings > Voice and on the practice page; absent when no task holds one.
 */
export function PracticeNameHolders({ tasks }: { tasks: readonly Task[] }): React.JSX.Element | null {
  const holders = practiceNameHolders(tasks);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  if (holders.length === 0 && !outcome && !error) return null;

  const replace = async ({ task, name }: PracticeNameHolder): Promise<void> => {
    setBusy(task.id);
    setError(null);
    setOutcome(null);
    try {
      const result = await api.replacePracticeCallSign(task.id);
      if (!result.ok) {
        setError(practiceNameRefusal(task.title, name, result));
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
      {error && <p className="settings-error" role="alert">{error}</p>}
    </div>
  );
}
