import { LiveRunDraining } from "../live-run.ts";
import type { SpawnedHome } from "./home.ts";

/** Only a positive backend refusal establishes that no terminal command was delivered. */
export class TerminalLaunchError extends Error {
  constructor(message: string, readonly outcomeUnknown: boolean) { super(message); }
}

/** Admission was refused before the command write, and its workspace could not be closed. */
export class TerminalLaunchDrainCleanupError extends LiveRunDraining {
  readonly cleanupError: string;

  constructor(readonly home: SpawnedHome, detail: string) {
    super();
    this.cleanupError = `Terminal cleanup failed: ${detail}`;
    this.message += ` ${this.cleanupError}`;
  }
}
