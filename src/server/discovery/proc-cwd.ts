import type { ReadOptions } from "../process-inspection/contract.ts";
import { processInspector } from "../process-inspection/index.ts";
import { createPosixProcessInspector, defaultCommandRunner } from "../process-inspection/posix.ts";
import { unansweredOutcome, type run } from "../util/exec.ts";

export interface ProcCwdSnapshot {
  cwds: Map<number, string>;
  /** Non-null when lsof failed without a usable, bounded process answer. */
  unknownReason: string | null;
  /**
   * lsof never reported its own exit: it was killed at its timeout or by a signal. Separate
   * from `unknownReason`, which a vanished PID's ordinary "exit 1" also sets.
   */
  unanswered?: boolean;
  /** The listing was too large to buffer, which asking again cannot change. */
  overflowed?: boolean;
}

/**
 * Resolve the real working directory of each pid via one batched `lsof`.
 *
 * This is authoritative for a session's cwd. Unlike a tmux/wezterm pane path
 * (which tracks where the pane's launcher was invoked) or a wrapper launcher's
 * own cwd, it reflects where the agent process itself runs - and therefore where
 * Claude writes its transcript (`~/.claude/projects/<encoded-cwd>/<id>.jsonl`).
 *
 * Never throws: lsof may exit non-zero when some pids vanish mid-call, but still prints the
 * survivors. The partial map remains available to discovery callers; destructive callers
 * independently recheck an omitted PID before treating it as gone.
 */
export async function readProcCwdsSnapshot(
  pids: number[],
  options?: ReadOptions,
  // A test's command runner: the POSIX inspector's reads, issued through it.
  runCommand?: typeof run,
): Promise<ProcCwdSnapshot> {
  const uniq = [...new Set(pids)].filter((p) => Number.isInteger(p) && p > 0);
  if (uniq.length === 0) return { cwds: new Map(), unknownReason: null };

  const inspector = runCommand
    ? createPosixProcessInspector({ ...defaultCommandRunner, run: runCommand })
    : processInspector();
  const { cwds: out, result: res } = await inspector.readCwds(uniq, options);
  // lsof exits 1 when one PID vanishes during a batched read, while still printing the
  // survivors. A partial answer is usable evidence, but omission is not proof of exit;
  // destructive callers compare unresolved PIDs against a fresh process snapshot.
  const unanswered = unansweredOutcome(res);
  const failure = res.overflowed
    ? "the cwd listing was too large to buffer"
    : unanswered
      ? `the cwd listing ${unanswered}`
      : res.outcomeUnknown
        ? "the cwd listing was killed before it answered (timed out, or stopped from outside)"
        : res.stderr.trim() || `exit ${res.code}`;
  const unknown =
    res.outcomeUnknown || res.overflowed || (res.code !== 0 && out.size === 0)
      ? `cwd listing failed: ${failure}`
      : null;
  return { cwds: out, unknownReason: unknown, unanswered: res.outcomeUnknown, overflowed: res.overflowed };
}

export async function readProcCwds(pids: number[]): Promise<Map<number, string>> {
  return (await readProcCwdsSnapshot(pids)).cwds;
}
