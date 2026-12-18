import { managedEndDisposition, type Task } from "@shared/types.ts";
import type { EndManagedEpisode } from "@shared/protocol.ts";
import { isSystemResident, residentRecoveryRequestId, type LaunchResident } from "@shared/residents.ts";
import { taskHasRepository } from "@shared/task.ts";
import { isActiveTask } from "@shared/task-status.ts";
import { claimEpisodeInPlaceReopen, episodeForTask, managedDeparture, managedEpisode, type ManagedEpisode } from "../managed-episodes.ts";
import { getResidentRun, listOpenResidentRuns, residentRunIdentityByRequest, type StoredResidentRun } from "./store.ts";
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
 * run with its own relaunch. It is left in Session history for the operator.
 */
const DEFAULT_REOPEN_LIMIT = 3;
const DEFAULT_REOPEN_WINDOW_MS = 10 * 60_000;

export interface ResidentRecoveryDeps {
  task(id: string): Task | undefined;
  /** A card, a driver, a reopen or a handoff already holds this session. */
  sessionActive(sessionId: string): boolean;
  /** Nobody asked this session to end (`SdkSupervisor.endedUnexpectedly`). */
  endedUnexpectedly(sessionId: string): boolean;
  settleUnexpectedEnd(sessionId: string): void;
  /** Null once the episode's previous runtime is verifiably gone, else why it is not. */
  departureBlocker(episode: ManagedEpisode): Promise<string | null>;
  /** `SdkSupervisor.reopenAfterExit`. */
  reopen(sessionId: string): Promise<unknown>;
  /**
   * Called once the reopened session is registered, so a recorded session-control grant is
   * decided again on its identity. Never before the reopen: with the session absent, the grant
   * check reads it as gone and forgets the record.
   */
  afterReopen?(runId: string): void;
  /** Task ids whose recovery is still pending, even if reading the session failed. */
  afterScan?(waitingTasks: ReadonlySet<string>): void;
  /** `TaskManager.completeManagedEpisode`. */
  complete(episodeId: string, expected: EndManagedEpisode): Promise<{ ok: true } | { ok: false; error: string }>;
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

/**
 * Bring a resident back after its session went away unexpectedly: a daemon that died, a reboot,
 * or the OS killing its runtime while the daemon ran.
 *
 * A resident ships nothing, so the Session history card such an exit leaves - Resume in a
 * terminal, or Complete - has nothing to offer the operator. Instead, for every open resident
 * run whose managed episode is `recoverable` after an unexpected end:
 *
 * 1. **Reopen in place.** Once the previous runtime is verifiably gone, the same session and
 *    conversation are relaunched in the Agent SDK, as a daemon restart does, and the run carries
 *    on. Proof may lag a daemon's death, so the reopen waits for it up to a deadline measured
 *    from the first unconfirmed check, with at most one retry timer per run.
 * 2. **Otherwise relaunch.** A fresh run of the same profile with the same repositories and run
 *    instructions, under a request id derived from the old run so it happens at most once, and
 *    the old episode is completed as Ended without shipping.
 *
 * A deliberate end - Kill, Complete, hibernation, handoff, Restart on new profile, shutdown -
 * is never touched: only a session the supervisor saw end unexpectedly is. A resident that keeps
 * going away right after its reopens is left in Session history rather than looped.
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
    this.openRuns = deps.openRuns ?? listOpenResidentRuns;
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
    if (this.stopped) return Promise.resolve();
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

  /** Stop scanning, and wait for a scan already under way so nothing it starts outlives shutdown. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    await this.scanning?.catch(() => {});
  }

  private async recoverRun({ run }: StoredResidentRun): Promise<"waiting" | undefined> {
    if (run.launchState !== "launched" || run.endedAt !== null) return;
    const task = this.deps.task(run.taskId);
    // Only a task still running on the session: a hibernated or settled one was ended on purpose.
    if (!task || task.kind !== "resident" || !isActiveTask(task.status) || !task.sessionId) return;
    const episode = this.episodeForTask(task);
    if (!episode || episode.state !== "recoverable" || episode.receipt || episode.disposition) return;
    if (!this.deps.endedUnexpectedly(episode.sessionId) || this.deps.sessionActive(episode.sessionId)) return;

    const systemResident = isSystemResident(run);
    const requestId = residentRecoveryRequestId(run.id);
    if (!residentRunIdentityByRequest(requestId)) {
      const recent = this.recentReopens(run.id);
      if (recent.length >= this.reopenLimit) {
        if (systemResident) {
          // A system resident has no Session history card: complete the flapping episode so
          // its supervisor ends the run and applies its own retry/stop policy.
          this.log(`system resident run ${run.id} kept exiting after ${recent.length} reopens in ${Math.round(this.reopenWindowMs / 60_000)} minutes; completing its episode for supervisor backoff`);
          const result = await this.deps.complete(episode.id, {
            expectedSessionId: episode.sessionId,
            expectedTaskId: episode.taskId,
            expectedDisposition: managedEndDisposition(episode),
          });
          if (!result.ok) {
            this.log(`system resident run ${run.id}: could not complete its flapping episode: ${result.error}`);
            if (!this.systemEpisodeResolved(run.id, episode.id)) {
              this.retryLater(run.id, this.departureRetryMs);
              return "waiting";
            }
          }
        } else {
          // Reopened again and again, and gone again each time. Neither another reopen nor a
          // relaunch would end that, so the operator gets the Session history card instead.
          this.log(`resident run ${run.id} kept exiting after ${recent.length} reopens in ${Math.round(this.reopenWindowMs / 60_000)} minutes; left in Session history`);
        }
        this.settle(run.id, episode.sessionId);
        return;
      }
      let blocker: string | null;
      try {
        blocker = await this.deps.departureBlocker(episode);
      } catch (error) {
        // A failed probe leaves departure unconfirmed. Keep the same deadline and
        // protect the session's pending reviews while the retry is outstanding.
        blocker = "Original runtime departure could not be checked";
        this.log(`resident run ${run.id}: ${blocker}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (this.stopped) return;
      if (blocker) {
        const now = this.now();
        const since = this.blockedSince.get(run.id) ?? now;
        this.blockedSince.set(run.id, since);
        if (now - since < this.departureWaitMs) {
          this.retryLater(run.id, Math.min(this.departureRetryMs, since + this.departureWaitMs - now));
          return "waiting";
        }
        this.log(`resident run ${run.id}: ${blocker}; relaunching instead of reopening`);
      } else {
        const reopened = await this.reopen(run.id, episode);
        if (reopened !== "failed") {
          // Running again, or the operator took the episode (history Resume or Complete) while
          // departure was being checked. Either way there is nothing to replace.
          if (reopened === "claim-refused") this.settle(run.id, episode.sessionId);
          return;
        }
      }
      if (this.stopped) return;
      // The wait and the reopen both awaited: only a relaunch of an episode still left untouched.
      const latest = managedEpisode(episode.id);
      if (!latest || latest.state !== "recoverable" || latest.receipt || latest.disposition || latest.refusal) {
        this.settle(run.id, episode.sessionId);
        return;
      }
      if (systemResident) {
        if (this.deps.replaceSystemResident) {
          const replaced = await this.deps.replaceSystemResident(run.profileId, run.id);
          if (!replaced.ok) {
            this.log(`system resident run ${run.id} could not be replaced: ${replaced.error}`);
            if (!this.systemEpisodeResolved(run.id, latest.id)) {
              this.retryLater(run.id, this.departureRetryMs);
              return "waiting";
            }
          }
        } else {
          const result = await this.deps.complete(latest.id, {
            expectedSessionId: latest.sessionId,
            expectedTaskId: latest.taskId,
            expectedDisposition: managedEndDisposition(latest),
          });
          if (!result.ok) {
            this.log(`system resident run ${run.id}: the unrecoverable episode was not completed: ${result.error}`);
            if (!this.systemEpisodeResolved(run.id, latest.id)) {
              this.retryLater(run.id, this.departureRetryMs);
              return "waiting";
            }
          }
        }
        this.settle(run.id, episode.sessionId);
        return;
      }
      const outcome = await this.deps.launch(run.profileId, residentReplacementRequest(task, run, requestId));
      if (!outcome.ok && !("result" in outcome)) {
        // Refused before a run was reserved, so there is nothing for the operator to see but the
        // Session history card. Leave it there rather than retry the same refusal.
        this.log(`resident run ${run.id} could not be relaunched: ${outcome.error}`);
        this.settle(run.id, episode.sessionId);
        return;
      }
    }
    // A replacement is reserved - started, still starting, or failed with its own launch tile -
    // so the old episode has nothing left to wait for.
    const current = managedEpisode(episode.id);
    if (current && current.state === "recoverable" && !current.receipt && !current.disposition) {
      const result = await this.deps.complete(current.id, {
        expectedSessionId: current.sessionId,
        expectedTaskId: current.taskId,
        expectedDisposition: managedEndDisposition(current),
      });
      if (!result.ok) this.log(`resident run ${run.id}: the replaced episode was not completed: ${result.error}`);
    }
    this.settle(run.id, episode.sessionId);
  }

  /** Whether the old system-resident run or its managed episode was already retired by another step. */
  private systemEpisodeResolved(runId: string, episodeId: string): boolean {
    const stored = getResidentRun(runId);
    if (stored && stored.run.endedAt !== null) return true;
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
  private async reopen(runId: string, episode: ManagedEpisode): Promise<"reopened" | "claim-refused" | "failed"> {
    if (!claimEpisodeInPlaceReopen(episode.id)) return "claim-refused";
    try {
      await this.deps.reopen(episode.sessionId);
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
