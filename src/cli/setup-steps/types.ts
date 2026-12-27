/**
 * One step of `mctl setup` and `mctl doctor` (spec 7.14). Each step file exports `id`,
 * `implemented` and `run`; the ordered list is in `index.ts`.
 */
export { SETUP_STEP_IDS, type SetupStepId } from "../../shared/headless-setup.ts";
import type { SetupStepId } from "../../shared/headless-setup.ts";

/** What a step may ask a person, present only when `mctl setup` runs in a terminal. The daemon never has one, so a step asks nothing there. */
export interface SetupPrompt {
  /** Asks one line and answers it, or `null` when cancelled. */
  ask: (question: string) => Promise<string | null>;
  /** Writes progress and notes the person should read (stderr). */
  write: (text: string) => void;
  /** Writes the result lines of a flow a step runs (stdout). */
  writeOut: (text: string) => void;
  /** Redraw one progress line in place; true when stderr is a terminal. */
  progressInPlace: boolean;
  /** Ctrl-C while a flow waits. */
  onInterrupt?: (handler: () => void) => () => void;
  sleep?: (ms: number) => Promise<void>;
}

/** What a step is run with. `live` is `mctl doctor --live`, the only run that spends tokens. */
export interface SetupStepOptions {
  live: boolean;
  off?: boolean;
  /** The directory `mctl setup` ran from, which the trust step grants; absent when the daemon runs a step for the app. */
  cwd?: string;
  /** Present only for `mctl setup` in a terminal: a step that offers something asks through it. */
  prompt?: SetupPrompt;
  /** What the step touches outside itself; tests inject fakes, the commands use the real ones. */
  deps?: Partial<import("./context.ts").SetupDeps>;
}

/** One line of `mctl doctor`: what was checked, whether it holds, and the fix when it does not. */
export interface DoctorCheck {
  name: string;
  /** A warning due to an unavailable check, even for an optional component. */
  unverified?: boolean;
  /** `warn` is reported but never fails the run. */
  status: "ok" | "warn" | "fail";
  message: string;
  fix?: string;
}

export interface SetupStepResult {
  id: SetupStepId;
  /** `skipped` is a stub that changed nothing; the runner never counts it as a failure. */
  status: "ok" | "skipped" | "failed";
  message: string;
  /**
   * The step does not apply here and leaves no line in a full `mctl setup` run, as if it were not
   * in the list. Only a step behind a preview flag uses it, so the flag off changes nothing.
   */
  hidden?: true;
  /** The checks behind a `doctor` result, one per line. */
  checks?: DoctorCheck[];
}

/** The phase that replaces a step's stub; the skeleton test pins it so no step is left unowned. */
export type SetupStepOwner = "P7" | "P14" | "P15";

export interface SetupStep {
  id: SetupStepId;
  owner: SetupStepOwner;
  /** False while the file is a stub; the owning phase sets it true by replacing the file. */
  implemented: boolean;
  run: (options: SetupStepOptions) => Promise<SetupStepResult>;
}

/** The result every stub returns: it changes nothing and says so. */
export function stubResult(id: SetupStepId, message: string): SetupStepResult {
  return { id, status: "skipped", message };
}
