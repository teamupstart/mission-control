import { SETUP_STEPS } from "./index.ts";
import type { DoctorCheck, SetupStep, SetupStepId, SetupStepOptions } from "./types.ts";

/** The steps `--off` runs: the daemon check, the flags turned off, the keyboard shortcuts unbound, and the `mctl run` permission rule removed. */
const OFF_STEPS: ReadonlySet<SetupStepId> = new Set(["daemon", "flag", "keys", "permission"]);

/** What a step prints when its owning phase has not replaced the stub in this build. */
export const STEP_UNAVAILABLE_TEXT = "step not available in this build";

/** One step's outcome as `mctl setup` reports it. `unavailable` is a stub the runner skipped. */
export interface SetupStepLine {
  id: SetupStepId;
  status: "ok" | "failed" | "unavailable";
  message: string;
  /** The step does not apply (its preview flag is off): a full run leaves its line out. */
  hidden?: true;
  /** The doctor checks behind the closing `doctor` step. */
  checks?: DoctorCheck[];
}

/**
 * Runs one step the way `mctl setup` does. The single place that decides a stub is skipped, so the
 * command, a single-step request and a full run cannot disagree.
 */
export async function runSetupStepLine(step: SetupStep, options: SetupStepOptions): Promise<SetupStepLine> {
  if (!step.implemented) return { id: step.id, status: "unavailable", message: STEP_UNAVAILABLE_TEXT };
  const result = await step.run(options);
  return {
    id: step.id,
    status: result.status === "failed" ? "failed" : "ok",
    message: result.message,
    ...(result.hidden ? { hidden: true as const } : {}),
    ...(step.id === "doctor" && result.checks ? { checks: result.checks } : {}),
  };
}

/**
 * The whole of `mctl setup`: every step in list order, a failed step not stopping the rest, and
 * `--off` running only the steps that undo something (`OFF_STEPS`). `onLine` sees each line as it finishes so the
 * command can print progressively. The mod step's retry-once-then-recovery-commands behavior lives
 * in the step itself, so every caller gets it.
 */
export async function runSetup(
  options: SetupStepOptions,
  onLine?: (line: SetupStepLine) => void,
  steps: readonly SetupStep[] = SETUP_STEPS,
): Promise<{ lines: SetupStepLine[]; failed: number }> {
  const lines: SetupStepLine[] = [];
  for (const step of steps) {
    if (options.off && !OFF_STEPS.has(step.id)) continue;
    const line = await runSetupStepLine(step, options);
    if (line.hidden) continue;
    lines.push(line);
    onLine?.(line);
  }
  return { lines, failed: lines.filter((line) => line.status === "failed").length };
}

/** Runs the one step named `id`, or `null` when no step has that id. */
export async function runSetupStepById(
  id: string,
  options: SetupStepOptions,
  steps: readonly SetupStep[] = SETUP_STEPS,
): Promise<SetupStepLine | null> {
  const step = steps.find((candidate) => candidate.id === id);
  return step ? runSetupStepLine(step, options) : null;
}
