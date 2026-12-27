import { managedEndDisposition, type Task } from "@shared/types.ts";
import type { EndManagedEpisode } from "@shared/protocol.ts";
import { isSystemResident, residentRecoveryRequestId, type LaunchResident } from "@shared/residents.ts";
import { taskHasRepository } from "@shared/task.ts";
import { isActiveTask } from "@shared/task-status.ts";
import { claimEpisodeInPlaceReopen, episodeForTask, managedDeparture, managedEpisode, type ManagedEpisode } from "../managed-episodes.ts";
import { getResidentRun, listRecoverableResidentRuns, residentRunIdentityByRequest, type StoredResidentRun } from "./store.ts";
import type { ResidentLaunchOutcome } from "./manager.ts";

/**
 * How long a reopen waits for proof the old runtime has gone, from the first check that could not
 * confirm it, before it relaunches instead; and how often it checks again meanwhile. Measured in
 * time, not in scans, because a scan runs on every `session_remove` in the fleet.
 */
const DEFAULT_DEPARTURE_WAIT_MS = 60_000;
const DEFAULT_DEPARTURE_RETRY_MS = 15_000;
/**
 * A resident reopened this many times within the window that keeps going away again is not
 * reopened or relaunched any more: a relaunch would flap the same way, and each relaunch is a new
 * run with its own relaunch. It is ended, with the reason on its task.
 */
const DEFAULT_REOPEN_LIMIT = 3;
const DEFAULT_REOPEN_WINDOW_MS = 10 * 60_000;
/** The longest refusal kept on an ended resident's task outcome. */
const MAX_REFUSAL_CHARS = 300;

export interface ResidentRecoveryDeps {
  task(id: string): Task | undefined;
  /** False while the daemon drains: nothing may start, so nothing is recovered or given up on. */
  canStart?(): boolean;
  /** A card, a driver, a reopen or a handoff already holds this session. */
  sessionActive(sessionId: string): boolean;
  /** Nobody asked this session to end (`SdkSupervisor.endedUnexpectedly`). */
  endedUnexpectedly(sessionId: string): boolean;
  /** Its last restore was deferred, so a resume is still owed (`SdkSupervisor.resumeDeferred`). */
  resumeDeferred?(sessionId: string): boolean;
  settleUnexpectedEnd(sessionId: string): void;
  /** Null once the episode's previous runtime is verifiably gone, else why it is not. */
  departureBlocker(episode: ManagedEpisode): Promise<string | null>;
  /** `SdkSupervisor.reopenAfterExit`. With `keepDeferred`, a reopen that is only deferred stays owed. */
  reopen(sessionId: string, keepDeferred: boolean): Promise<unknown>;
  /**
   * Called once the reopened session is registered, so a recorded session-control grant is
   * decided again on its identity. Never before the reopen: with the session absent, the grant
   * check reads it as gone and forgets the record.
   */
  afterReopen?(runId: string): void;
  /** Task ids whose recovery is still pending, even if reading the session failed. */
  afterScan?(waitingTasks: ReadonlySet<string>): void;
  /** `TaskManager.completeManagedEpisode`; `reason` is kept on the task's outcome. */
  complete(episodeId: string, expected: EndManagedEpisode, reason?: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** `ResidentManager.launch`. */
  launch(profileId: string, input: LaunchResident): Promise<ResidentLaunchOutcome>;
  /** Replace a system resident run whose session could not be reopened in place (`CopilotSupervisor`). */
  replaceSystemResident?: (profileId: string, runId: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  openRuns?: () => StoredResidentRun[];
  episodeForTask?: (task: Task) => ManagedEpisode | null;
  departureWaitMs?: number;
  departureRetryMs?: number;
  reopenLimit?: number;
  reopenWindowMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * The launch request that replaces a run with the same repositories and run instructions:
 * its primary, every repository attached beside it, and what the operator typed for it.
 * Shared by Restart on new profile and recovery, so the two cannot disagree on what a
 * replacement keeps.
 */
export function residentReplacementRequest(task: Task, run: StoredResidentRun["run"], requestId: string): LaunchResident {
  const repository = taskHasRepository(task);
  return {
    repoRoot: repository ? task.repoRoot : null,
    ...(repository && task.extraRepos.length > 0 ? { additionalRepoRoots: task.extraRepos.map((entry) => entry.repoRoot) } : {}),
    instructions: run.runInstructions,
    requestId,
  };
}

/** A launch refusal as one clause of a task's outcome. */
function refusalClause(error: string): string {
  const line = error.replace(/\s+/g, " ").trim().replace(/\.$/, "");
  return line.length > MAX_REFUSAL_CHARS ? `${line.slice(0, MAX_REFUSAL_CHARS - 1)}…` : line;
}

/**
 * Bring a resident back after its session went away, or end it, without asking anybody.
 *
 * A resident ships nothing, so a Session history card - Resume in a terminal, or Complete - has
 * nothing to offer the operator. This is the one path for every resident whose managed episode is
 * `recoverable`, whether a daemon crashed, a reboot or the OS took its runtime, or a clean restart
 * could not resume it:
 *
 * 1. **Reopen in place.** Once the previous runtime is verifiably gone, the same session and
 *    conversation are relaunched in the Agent SDK, as a daemon restart does, and the run carries
 *    on. Proof may lag a daemon's death, so the reopen waits for it up to a deadline measured
 *    from the first unconfirmed check, with at most one retry timer per run. A resume that is only
 *    deferred is retried, not replaced, while the supervisor still owes it.
 * 2. **Otherwise relaunch.** A fresh run of the same profile with the same repositories and run
 *    instructions, under a request id derived from the old run so it happens at most once, and
 *    the old episode is completed as Ended without shipping.
 * 3. **Otherwise end it.** A resident that keeps going away right after its reopens, or whose
 *    relaunch is refused, is completed with that reason on its task.
 *
 * An end somebody asked for - Kill, Restart on new profile - is never undone: such a resident
 * goes straight to step 3. Hibernation, a handoff and shutdown leave no episode to act on here.
 * Nothing is completed while a reopen or relaunch is still pending.
 */
export class ResidentRecovery {
  /** When each run's departure first could not be confirmed, for the wait's deadline. */
  private readonly blockedSince = new Map<string, number>();
  /** The one retry timer per run waiting on departure proof. */
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  /** When each run was last reopened, within the window, for the reopen limit. */
  private readonly reopens = new Map<string, number[]>();
  private readonly inFlight = new Set<string>();
  private scanning: Promise<void> | null = null;
  private rescan = false;
  private stopped = false;
  private readonly openRuns: () => StoredResidentRun[];
  private readonly episodeForTask: (task: Task) => ManagedEpisode | null;
  private readonly departureWaitMs: number;
  private readonly departureRetryMs: number;
  private readonly reopenLimit: number;
  private readonly reopenWindowMs: number;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly deps: ResidentRecoveryDeps) {
    this.openRuns = deps.openRuns ?? listRecoverableResidentRuns;
    this.episodeForTask = deps.episodeForTask ?? episodeForTask;
    this.departureWaitMs = deps.departureWaitMs ?? DEFAULT_DEPARTURE_WAIT_MS;
    this.departureRetryMs = deps.departureRetryMs ?? DEFAULT_DEPARTURE_RETRY_MS;
    this.reopenLimit = deps.reopenLimit ?? DEFAULT_REOPEN_LIMIT;
    this.reopenWindowMs = deps.reopenWindowMs ?? DEFAULT_REOPEN_WINDOW_MS;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((message) => console.warn(`[residents] ${message}`));
  }

  /** Recover every run that needs it. Calls that overlap a scan coalesce into one more scan. */
  recover(): Promise<void> {
    if (this.halted()) return Promise.resolve();
    if (this.scanning) {
      this.rescan = true;
      return this.scanning;
    }
    const scan = (async () => {
      do {
        this.rescan = false;
        const waitingTasks = new Set<string>();
        for (const stored of this.openRuns()) {
          if (this.stopped) return;
          const runId = stored.run.id;
          if (this.inFlight.has(runId)) continue;
          this.inFlight.add(runId);
          try {
            if (await this.recoverRun(stored) === "waiting") waitingTasks.add(stored.run.taskId);
          } catch (error) {
            // The run already names its task even when the lookup that would identify
            // the session failed. A failed scan cannot prove its reviews are orphaned.
            waitingTasks.add(stored.run.taskId);
            this.retryLater(runId, this.departureRetryMs);
            this.log(`could not recover resident run ${runId}: ${error instanceof Error ? error.message : String(error)}`);
          } finally {
            this.inFlight.delete(runId);
          }
        }
        if (!this.stopped) this.deps.afterScan?.(waitingTasks);
      } while (this.rescan && !this.stopped);
    })().finally(() => { this.scanning = null; });
    this.scanning = scan;
    return scan;
  }

  /** Shutting down or draining: whatever is unfinished stays marked for the next daemon. */
  private halted(): boolean {
    return this.stopped || this.deps.canStart?.() === false;
  }

  /** Stop scanning, and wait for a scan already under way so nothing it starts outlives shutdown. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    await this.scanning?.catch(() => {});
  }

  private async recoverRun({ run }: StoredResidentRun): Promise<"waiting" | undefined> {
    if (run.launchState !== "launched") return;
    const task = this.deps.task(run.taskId);
    // Only a task still running on the session: a hibernated or settled one was ended on purpose.
    if (!task || task.kind !== "resident" || !isActiveTask(task.status) || !task.sessionId) return;
    let episode = this.episodeForTask(task);
    if (!episode || episode.receipt || episode.disposition) return;
    if (this.deps.sessionActive(episode.sessionId)) return;

    const systemResident = isSystemResident(run);
    const unexpected = this.deps.endedUnexpectedly(episode.sessionId);
    if (episode.state === "live" && unexpected) {
      // The card a refused resume leaves for a few seconds is not joined to its episode, so its
      // removal does not record the departure (`Registry.remove`). Without this the resident would
      // stay down, its task running, until the next restart.
      managedDeparture(episode.sessionId);
      episode = managedEpisode(episode.id);
    }
    if (episode?.state !== "recoverable") return;
    // A system resident's own supervisor owns every end but an unexpected one.
    if (systemResident && (!unexpected || run.endedAt !== null)) return;
    if (run.endedAt !== null) return await this.end(run, episode, "its run had already ended");
    if (!unexpected && !this.deps.resumeDeferred?.(episode.sessionId)) {
      // Somebody ended the session. Never undo that, but leave nothing for a person to complete.
      return await this.end(run, episode, "its session had already ended");
    }

    const requestId = residentRecoveryRequestId(run.id);
    if (!residentRunIdentityByRequest(requestId)) {
      const recent = this.recentReopens(run.id);
      if (recent.length >= this.reopenLimit) {
        // Reopened again and again, and gone again each time. Neither another reopen nor a
        // relaunch would end that. A system resident's supervisor sees its run end and applies
        // its own retry and stop policy.
        return await this.end(run, episode, `it kept exiting after ${recent.length} reopens in ${Math.round(this.reopenWindowMs / 60_000)} minutes`);
      }
      // A deferred resume is still owed its conversation, so no wait is long enough to replace it.
      const deferred = this.deps.resumeDeferred?.(episode.sessionId) === true;
      const departure = await this.departure(run.id, episode, deferred ? Infinity : this.departureWaitMs);
      if (this.halted()) return "waiting";
      if (departure === "waiting") return "waiting";
      if (departure === "departed") {
        const reopened = await this.reopen(run.id, episode, !systemResident);
        if (reopened !== "failed") {
          // Running again, or the operator took the episode (history Resume or Complete) while
          // departure was being checked. Either way there is nothing to replace.
          if (reopened === "claim-refused") this.settle(run.id, episode.sessionId);
          return;
        }
      }
      if (this.halted()) return "waiting";
      if (this.deps.resumeDeferred?.(episode.sessionId)) {
        // Held up by something temporary. The supervisor decides when that has gone on too long.
        this.retryLater(run.id, this.departureWaitMs);
        return "waiting";
      }
      // The wait and the reopen both awaited: only a relaunch of an episode still left untouched.
      if (this.resolved(run.id, episode.id)) {
        this.settle(run.id, episode.sessionId);
        return;
      }
      if (systemResident) {
        if (!this.deps.replaceSystemResident) return await this.end(run, episode);
        const replaced = await this.deps.replaceSystemResident(run.profileId, run.id);
        return this.finished(run, episode, replaced.ok ? null : ` could not be replaced: ${replaced.error}`);
      }
      const outcome = await this.deps.launch(run.profileId, residentReplacementRequest(task, run, requestId));
      if (this.halted()) return "waiting";
      if (!outcome.ok && !("result" in outcome)) {
        // Refused before a run was reserved, and the same request would be refused again.
        return await this.end(run, episode, `it could not be relaunched (${refusalClause(outcome.error)})`);
      }
    }
    // A replacement is reserved - started, still starting, or failed with its own launch tile -
    // so the old episode has nothing left to wait for.
    return await this.end(run, episode);
  }

  /**
   * End a resident nothing will bring back, or whose replacement is already reserved. The one place
   * recovery completes an episode, and only while nobody else has taken it.
   */
  private async end(run: StoredResidentRun["run"], episode: ManagedEpisode, reason?: string): Promise<"waiting" | undefined> {
    // A terminal is only observed, never owned: a sweep that has not found it yet looks the same as
    // one that ended. The supervisor already vouches for an SDK session, and ending it re-verifies.
    if (episode.source.runtime === "terminal" && await this.departure(run.id, episode, Infinity) !== "departed") return "waiting";
    const current = managedEpisode(episode.id);
    if (this.halted()) return "waiting";
    if (!current || this.resolved(run.id, episode.id)) {
      this.settle(run.id, episode.sessionId);
      return;
    }
    const systemResident = isSystemResident(run);
    if (reason) this.log(`ending ${systemResident ? "system " : ""}resident run ${run.id}: ${reason}`);
    const result = await this.deps.complete(current.id, {
      expectedSessionId: current.sessionId,
      expectedTaskId: current.taskId,
      expectedDisposition: managedEndDisposition(current),
    // Copilot's supervisor records its own reasons.
    }, systemResident ? undefined : reason);
    return this.finished(run, episode, result.ok ? null : `: its episode was not completed: ${result.error}`);
  }

  /** Settle a run whose episode is dealt with; keep its mark and try again when it is not. */
  private finished(run: StoredResidentRun["run"], episode: ManagedEpisode, error: string | null): "waiting" | undefined {
    if (error) {
      this.log(`${isSystemResident(run) ? "system " : ""}resident run ${run.id}${error}`);
      if (!this.resolved(run.id, episode.id)) {
        this.retryLater(run.id, this.departureRetryMs);
        return "waiting";
      }
    }
    this.settle(run.id, episode.sessionId);
    return;
  }

  /** Whether the old runtime is verifiably gone; `unverified` once `waitMs` has passed without proof. */
  private async departure(runId: string, episode: ManagedEpisode, waitMs: number): Promise<"departed" | "waiting" | "unverified"> {
    let blocker: string | null;
    try {
      blocker = await this.deps.departureBlocker(episode);
    } catch (error) {
      // A failed probe leaves departure unconfirmed. Keep the same deadline and
      // protect the session's pending reviews while the retry is outstanding.
      blocker = "Original runtime departure could not be checked";
      this.log(`resident run ${runId}: ${blocker}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!blocker) return "departed";
    if (this.stopped) return "waiting";
    const now = this.now();
    const since = this.blockedSince.get(runId) ?? now;
    this.blockedSince.set(runId, since);
    if (now - since < waitMs) {
      this.retryLater(runId, Math.min(this.departureRetryMs, since + waitMs - now));
      return "waiting";
    }
    this.log(`resident run ${runId}: ${blocker}; relaunching instead of reopening`);
    return "unverified";
  }

  /** Whether the episode was already retired, or taken by an operator, by another step. */
  private resolved(runId: string, episodeId: string): boolean {
    const stored = getResidentRun(runId);
    // Copilot's supervisor ends the run first and lets its episode follow.
    if (stored && isSystemResident(stored.run) && stored.run.endedAt !== null) return true;
    const current = managedEpisode(episodeId);
    return !current || current.state !== "recoverable" || !!current.receipt || !!current.disposition || !!current.refusal;
  }

  /** This run's unexpected end has been dealt with: forget its wait and its mark. */
  private settle(runId: string, sessionId: string): void {
    this.deps.settleUnexpectedEnd(sessionId);
    this.clearWait(runId);
  }

  private clearWait(runId: string): void {
    this.blockedSince.delete(runId);
    const timer = this.retries.get(runId);
    if (timer) clearTimeout(timer);
    this.retries.delete(runId);
  }

  /** This run's reopens inside the window, oldest first; older ones are forgotten. */
  private recentReopens(runId: string): number[] {
    const cutoff = this.now() - this.reopenWindowMs;
    const recent = (this.reopens.get(runId) ?? []).filter((at) => at > cutoff);
    if (recent.length) this.reopens.set(runId, recent);
    else this.reopens.delete(runId);
    return recent;
  }

  /**
   * `reopened` when the session is running again. `claim-refused` when an operator action already
   * owns the episode, so recovery must not replace it. `failed` when the claimed reopen did not
   * adopt, which hands the episode back for a relaunch.
   */
  private async reopen(runId: string, episode: ManagedEpisode, keepDeferred: boolean): Promise<"reopened" | "claim-refused" | "failed"> {
    if (!claimEpisodeInPlaceReopen(episode.id)) return "claim-refused";
    try {
      await this.deps.reopen(episode.sessionId, keepDeferred);
    } catch (error) {
      managedDeparture(episode.sessionId);
      this.log(`resident run ${runId} could not be reopened: ${error instanceof Error ? error.message : String(error)}`);
      return "failed";
    }
    this.clearWait(runId);
    this.reopens.set(runId, [...this.recentReopens(runId), this.now()]);
    console.log(`[residents] reopened resident run ${runId} in ${episode.sessionId} after an unexpected exit`);
    // The session is running again whatever this does; a grant it cannot restore is its own failure.
    try {
      this.deps.afterReopen?.(runId);
    } catch (error) {
      this.log(`resident run ${runId}: session control was not restored: ${error instanceof Error ? error.message : String(error)}`);
    }
    return "reopened";
  }

  /** One timer per run: a scan that finds the run still blocked leaves the armed one alone. */
  private retryLater(runId: string, delayMs: number): void {
    if (this.stopped || this.retries.has(runId)) return;
    const timer = setTimeout(() => {
      this.retries.delete(runId);
      void this.recover();
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.retries.set(runId, timer);
  }
}
