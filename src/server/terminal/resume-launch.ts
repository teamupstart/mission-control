import { reserveWorktreeUse } from "../worktrees/use-reservation.ts";
import { openTerminalEnvironmentHandoff } from "./environment-handoff.ts";
import type { PreparedResume } from "../harness/resume.ts";
import { TerminalLaunchError } from "./launch-error.ts";
import { RESUME_START_MS, resumeLeaseStatus, writeResumeEnvironmentSocket } from "./resume-lease.ts";
import {
  expectTerminalLaunchWorkUnit,
  settleTerminalLaunchWorkUnit,
  type TerminalLaunchWorkUnit,
} from "../terminal-launch-work-units.ts";

// The daemon owns preparation. A second caller must not revoke the first caller's lease
// while it is still resolving its environment and has not yet published launch intent.
const startingLeases = new Set<string>();

/** A managed launch has no second argv, cwd or state-home input to disagree with preparation. */
export type ManagedResumeLaunch = {
  name: string;
  prepared: PreparedResume;
} & (
  | { mode: "guarded-episode"; authorizeSubmission: () => boolean }
  | { mode?: "session"; authorizeSubmission?: never }
);

export interface ResumeLaunchResult<T> {
  outcome: "launched" | "refused" | "unknown";
  value: T;
}

/**
 * Both managed terminal paths transfer preparation ownership here. Record intent before
 * backend I/O; revoke only a definite non-launch, and retain every uncertain/claimed home.
 * Callers dispose only when abandoning preparation before invoking a managed launcher.
 * Backend adapters receive the exact command being executed, never a second plain argv.
 */
export async function launchPreparedResume<T>(
  input: ManagedResumeLaunch,
  launch: (command: { name: string; cwd: string; argv: string[]; stateHome: string }) => Promise<ResumeLaunchResult<T>>,
): Promise<ResumeLaunchResult<T>> {
  const { prepared } = input;
  // A repeated call does not own an earlier attempt's pending or claimed environment.
  if (startingLeases.has(prepared.lease.home) || resumeLeaseStatus(prepared.lease).state !== "preparing") {
    throw new TerminalLaunchError("Managed resume launch was already attempted; recheck its status", true);
  }
  let handoff: Awaited<ReturnType<typeof openTerminalEnvironmentHandoff>> | undefined;
  let attempted = false;
  // The resume's work unit decision, handed over before the pane exists so the registry can
  // install it as the resumed session's launch record when it first sees the agent beneath this
  // lease's guard - keyed by the lease's own home, which no other pane runs from. A terminal
  // that opened confirms it; a definite non-launch started nothing, so it is withdrawn. An
  // uncertain outcome leaves it waiting: only the agent this launch started can take it.
  let expected: TerminalLaunchWorkUnit | null = null;
  startingLeases.add(prepared.lease.home);
  try {
    const named = prepared.resolveNamedEnvironment ? await prepared.resolveNamedEnvironment(prepared.stateHome) : undefined;
    const startedAt = Date.now();
    prepared.beginLaunch(startedAt);
    if (named) {
      handoff = await openTerminalEnvironmentHandoff(prepared, named, startedAt + RESUME_START_MS);
      writeResumeEnvironmentSocket(prepared.lease, handoff.path);
    }
    // The backend now reserves only its disposable cwd. Keep the agent's actual
    // checkout and grants reserved across submission as well.
    const guarded = input.mode === "guarded-episode";
    using checkout = guarded
      ? reserveWorktreeUse([prepared.cwd, ...(prepared.extraDirs ?? [])]) : null;
    if (guarded && !checkout) throw new Error("Automatic cleanup currently owns this checkout");
    if (guarded && !input.authorizeSubmission()) throw new Error("Episode launch was cancelled");
    attempted = true;
    expected = expectTerminalLaunchWorkUnit(
      prepared.stateHome, prepared.workUnitId, prepared.conversationKey, named?.missing, named?.unread, prepared.extraDirs,
    );
    // Episode launch helpers receive only the disposable home and guarded command.
    // A delayed backend cannot open a returned checkout after this lease is fenced.
    // The guard opens the recorded agent cwd only after winning the lease.
    const cwd = guarded ? prepared.lease.home : prepared.cwd;
    const result = await launch({ name: input.name, cwd,
      argv: handoff ? handoff.authorize(prepared.wrappedArgv) : prepared.wrappedArgv, stateHome: prepared.stateHome });
    if (result.outcome === "launched") settleTerminalLaunchWorkUnit(expected, "succeeded");
    if (result.outcome === "refused") {
      await handoff?.dispose();
      settleTerminalLaunchWorkUnit(expected, "not-started");
    }
    if (result.outcome === "refused" && !prepared.dispose()) return { ...result, outcome: "unknown" };
    return result;
  } catch (error) {
    const definite = !attempted || (error instanceof TerminalLaunchError && !error.outcomeUnknown);
    if (definite) {
      await handoff?.dispose();
      settleTerminalLaunchWorkUnit(expected, "not-started");
    }
    let revoked = false;
    if (definite) {
      try { revoked = prepared.dispose(); } catch { /* Failed cleanup cannot establish a safe retry. */ }
    }
    const message = !attempted ? "Managed resume could not record its launch intent"
      : error instanceof Error ? error.message : "Managed terminal launch failed";
    throw new TerminalLaunchError(message, !revoked);
  } finally {
    startingLeases.delete(prepared.lease.home);
  }
}
