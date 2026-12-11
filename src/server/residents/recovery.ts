import { managedEndDisposition, type Task } from "@shared/types.ts";
import type { EndManagedEpisode } from "@shared/protocol.ts";
import { residentRecoveryRequestId, type LaunchResident } from "@shared/residents.ts";
import { taskHasRepository } from "@shared/task.ts";
import { isActiveTask } from "@shared/task-status.ts";
import { claimEpisodeInPlaceReopen, episodeForTask, managedDeparture, managedEpisode, type ManagedEpisode } from "../managed-episodes.ts";
import { listOpenResidentRuns, residentRunIdentityByRequest, type StoredResidentRun } from "./store.ts";
import type { ResidentLaunchOutcome } from "./manager.ts";

/** How often a reopen waits for proof the old runtime has gone before it relaunches instead. */
const DEFAULT_DEPARTURE_ATTEMPTS = 4;
const DEFAULT_DEPARTURE_RETRY_MS = 15_000;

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
  /** `TaskManager.completeManagedEpisode`. */
  complete(episodeId: string, expected: EndManagedEpisode): Promise<{ ok: true } | { ok: false; error: string }>;
  /** `ResidentManager.launch`. */
  launch(profileId: string, input: LaunchResident): Promise<ResidentLaunchOutcome>;
  openRuns?: () => StoredResidentRun[];
  episodeForTask?: (task: Task) => ManagedEpisode | null;
  departureAttempts?: number;
  departureRetryMs?: number;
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
 *    on. Proof may lag a daemon's death, so the reopen waits a bounded number of checks for it.
 * 2. **Otherwise relaunch.** A fresh run of the same profile with the same repositories and run
 *    instructions, under a request id derived from the old run so it happens at most once, and
 *    the old episode is completed as Ended without shipping.
 *
 * A deliberate end - Kill, Complete, hibernation, handoff, Restart on new profile, shutdown -
 * is never touched: only a session the supervisor saw end unexpectedly is.
 */
export class ResidentRecovery {
  private readonly attempts = new Map<string, number>();
  private readonly retries = new Set<ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<string>();
  private scanning: Promise<void> | null = null;
  private rescan = false;
  private stopped = false;
  private readonly openRuns: () => StoredResidentRun[];
  private readonly episodeForTask: (task: Task) => ManagedEpisode | null;
  private readonly departureAttempts: number;
  private readonly departureRetryMs: number;
  private readonly log: (message: string) => void;

  constructor(private readonly deps: ResidentRecoveryDeps) {
    this.openRuns = deps.openRuns ?? listOpenResidentRuns;
    this.episodeForTask = deps.episodeForTask ?? episodeForTask;
    this.departureAttempts = deps.departureAttempts ?? DEFAULT_DEPARTURE_ATTEMPTS;
    this.departureRetryMs = deps.departureRetryMs ?? DEFAULT_DEPARTURE_RETRY_MS;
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
        for (const stored of this.openRuns()) {
          if (this.stopped) return;
          const runId = stored.run.id;
          if (this.inFlight.has(runId)) continue;
          this.inFlight.add(runId);
          try {
            await this.recoverRun(stored);
          } catch (error) {
            this.log(`could not recover resident run ${runId}: ${error instanceof Error ? error.message : String(error)}`);
          } finally {
            this.inFlight.delete(runId);
          }
        }
      } while (this.rescan && !this.stopped);
    })().finally(() => { this.scanning = null; });
    this.scanning = scan;
    return scan;
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.retries) clearTimeout(timer);
    this.retries.clear();
  }

  private async recoverRun({ run }: StoredResidentRun): Promise<void> {
    if (run.launchState !== "launched" || run.endedAt !== null) return;
    const task = this.deps.task(run.taskId);
    // Only a task still running on the session: a hibernated or settled one was ended on purpose.
    if (!task || task.kind !== "resident" || !isActiveTask(task.status) || !task.sessionId) return;
    const episode = this.episodeForTask(task);
    if (!episode || episode.state !== "recoverable" || episode.receipt || episode.disposition) return;
    if (!this.deps.endedUnexpectedly(episode.sessionId) || this.deps.sessionActive(episode.sessionId)) return;

    const requestId = residentRecoveryRequestId(run.id);
    if (!residentRunIdentityByRequest(requestId)) {
      const blocker = await this.deps.departureBlocker(episode);
      if (blocker) {
        const attempt = (this.attempts.get(run.id) ?? 0) + 1;
        this.attempts.set(run.id, attempt);
        if (attempt < this.departureAttempts) {
          this.retryLater();
          return;
        }
        this.log(`resident run ${run.id}: ${blocker}; relaunching instead of reopening`);
      } else if (await this.reopen(run.id, episode)) {
        return;
      }
      const outcome = await this.deps.launch(run.profileId, residentReplacementRequest(task, run, requestId));
      if (!outcome.ok && !("result" in outcome)) {
        // Refused before a run was reserved, so there is nothing for the operator to see but the
        // Session history card. Leave it there rather than retry the same refusal.
        this.log(`resident run ${run.id} could not be relaunched: ${outcome.error}`);
        this.deps.settleUnexpectedEnd(episode.sessionId);
        this.attempts.delete(run.id);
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
    this.deps.settleUnexpectedEnd(episode.sessionId);
    this.attempts.delete(run.id);
  }

  /** True when the session is running again; false hands the episode back for a relaunch. */
  private async reopen(runId: string, episode: ManagedEpisode): Promise<boolean> {
    if (!claimEpisodeInPlaceReopen(episode.id)) return false;
    try {
      await this.deps.reopen(episode.sessionId);
    } catch (error) {
      managedDeparture(episode.sessionId);
      this.log(`resident run ${runId} could not be reopened: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    this.attempts.delete(runId);
    console.log(`[residents] reopened resident run ${runId} in ${episode.sessionId} after an unexpected exit`);
    // The session is running again whatever this does; a grant it cannot restore is its own failure.
    try {
      this.deps.afterReopen?.(runId);
    } catch (error) {
      this.log(`resident run ${runId}: session control was not restored: ${error instanceof Error ? error.message : String(error)}`);
    }
    return true;
  }

  private retryLater(): void {
    if (this.stopped) return;
    const timer = setTimeout(() => {
      this.retries.delete(timer);
      void this.recover();
    }, this.departureRetryMs);
    timer.unref?.();
    this.retries.add(timer);
  }
}
