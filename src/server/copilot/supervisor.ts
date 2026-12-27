import { createHash, randomUUID } from "node:crypto";
import {
  RESIDENT_FALLBACK_PAUSE_REASON,
  RESIDENT_RESTART_PAUSE_REASON,
  RESIDENT_RETURN_PAUSE_REASON,
  type ResidentRun,
} from "@shared/residents.ts";
import type { ServerEvent, Session, Task } from "@shared/types.ts";
import type { CopilotStatus } from "@shared/copilot.ts";
import {
  getTask as getDurableTask, sessionWorkEpisodeFor, taskIdForSession,
  taskSessionClosureForSession, workCyclesSettledBy,
} from "../db.ts";
import { activeWorkflowOwnsSession } from "../foreman/review-followup.ts";
import { managedRestoreState } from "../managed-episodes.ts";
import { getSdkSession } from "../sdk/store.ts";
import { transferForSource, transferRetiredSource } from "../session-transfers/store.ts";
import type { Registry } from "../registry.ts";
import type { ResidentLoop } from "../residents/loop.ts";
import type { ResidentManager } from "../residents/manager.ts";
import { builtinResidentProfileId } from "../residents/builtin-residents.ts";
import {
  getAvailableResidentProfile,
  getResidentRun,
  liveSystemResidentRunId,
  residentMoveAttempt,
  residentProfileTasks,
  residentRunForTask,
  residentRunIdentityByRequest,
  residentRunUsesProfileSettings,
} from "../residents/store.ts";
import { COPILOT_DIGEST_HASH } from "./knowledge.generated.ts";
import { SERVICE_VERSION } from "../version.ts";
import { BUILTIN_PERSONAS, builtinPersonaId } from "../workflows/builtin-personas.ts";
import { pendingResidentShutdown, readSystemResidentSupervision, writeSystemResidentSupervision } from "./supervision-store.ts";

/** Copilot's durable profile id (C1). Append-only, like every built-in id. */
export const COPILOT_PROFILE_ID = builtinResidentProfileId("copilot");
const FLAG_OFF_OUTCOME = "Copilot was turned off.";

// Older builds also paused flag-off runs with RESIDENT_RESTART_PAUSE_REASON.
// Only these task outcomes identify a conversation that was replaced.
export const COPILOT_RESTART_OUTCOMES = {
  manual: "Restarted by Mission Control.",
  startup: "Restarted with Mission Control.",
  changed: "Restarted on Copilot's new settings or knowledge.",
} as const;

/** How long after a run ends Copilot is launched again. */
export const COPILOT_RELAUNCH_DELAY_MS = 60_000;
/** The waits before the second and third attempts after consecutive failures. */
export const COPILOT_RETRY_DELAYS_MS = [5 * 60_000, 15 * 60_000] as const;
/** Consecutive failures after which relaunching stops until the next restart or daemon start. */
export const COPILOT_MAX_FAILURES = 3;
/**
 * A run that ends sooner than this after it was created counts as a failure, not an ordinary
 * end, so a resident that dies right after starting backs off instead of relaunching each minute.
 */
export const COPILOT_SHORT_RUN_MS = 5 * 60_000;
/** How often Copilot, paused because no harness can run it, checks again on its own. */
export const COPILOT_UNAVAILABLE_RECHECK_MS = 15 * 60_000;

/** Why a launch is attempted; the middle part of its request id. */
export type CopilotLaunchReason = "start" | "relaunch" | "restart" | "reset";

type Predecessor = { runId: string; sessionId: string | null };
/** Both flag states must retire the exact session selected for replacement. */
type IdleAction =
  | { kind: "complete"; target?: Predecessor }
  | { kind: "restart"; target: Predecessor; stale: boolean };

export interface CopilotSupervisorDeps {
  registry: Pick<Registry, "subscribe" | "getTask" | "getSession" | "workflowRunSummaries">;
  residents: Pick<ResidentManager, "launch" | "resetState" | "endRun">;
  loop: Pick<ResidentLoop, "pause">;
  /** A replacement owes durable closure of its exact idle session alongside completion. */
  completeTask(
    taskId: string, outcome: string,
    closure?: { sessionId: string; persist(): void; publish(): void; onClosureCommitted(id: string): void },
  ): Promise<Task | null>;
  hasOutstandingTurn(sessionId: string): boolean;
  requestStop(sessionId: string): boolean;
  runtimeStopped(sessionId: string): Promise<boolean>;
  /** Whether the `copilot` flag is on right now. */
  enabled(): boolean;
  /**
   * Why no harness can start Copilot right now (its primary, and its fallback while that preview
   * is on), or null when one can. Asked before every launch: while it answers a reason, nothing is
   * launched and no failure is counted. Absent, every launch is attempted.
   */
  unavailable?: () => Promise<string | null>;
  onFlagsChanged(listener: () => void): () => void;
  /**
   * The launch inputs this build composes Copilot from (`copilotLaunchInputsHash`); a live run
   * launched with other ones is restarted.
   */
  digestHash?: string;
  profileId?: string;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  /** How long a restart or state reset waits for the ended run's runtime to stop. */
  shutdownWait?: { attempts: number; intervalMs: number };
  /**
   * Stop a session's runtime. A state reset is refused while any run's session is still open,
   * so a reset awaits stopping every ended run's session first rather than waiting for the
   * background closure sweep.
   */
  stopSession?: (sessionId: string) => Promise<void>;
}

/**
 * The hash of everything Copilot's standing instructions are composed from that its profile
 * revision does not record: the knowledge digest, the Mission Control version the digest names,
 * and the guidance of its built-in Persona. An upgrade that changes any of them restarts a live
 * run when it is next idle, as a new revision does. Stored per run as `run_digest_hash`.
 */
export function copilotLaunchInputsHash(
  inputs: { digestHash: string; version: string; personaGuidance: string } = {
    digestHash: COPILOT_DIGEST_HASH,
    version: SERVICE_VERSION,
    personaGuidance: BUILTIN_PERSONAS.find((persona) => persona.id === builtinPersonaId("copilot"))?.guidanceMarkdown ?? "",
  },
): string {
  return createHash("sha256")
    .update(JSON.stringify([inputs.digestHash, inputs.version, inputs.personaGuidance]))
    .digest("hex");
}

/** Whether a model-fallback move ended this run to launch its replacement (`src/server/residents/fallback.ts`). */
function movedRun(run: ResidentRun): boolean {
  return run.pauseReason === RESIDENT_FALLBACK_PAUSE_REASON || run.pauseReason === RESIDENT_RETURN_PAUSE_REASON;
}

/** Whether `run` is the replacement a model-fallback move launched for `replacedRunId`. */
function replacedBy(run: ResidentRun, replacedRunId: string): boolean {
  // Older moves identify the direction only in the request key.
  return run.launchRequestId === residentMoveAttempt(replacedRunId, "fallback")
    || run.launchRequestId === residentMoveAttempt(replacedRunId, "primary");
}

function sessionIdle(session: Session | undefined): boolean {
  // No session yet means nothing is mid-turn that an end could interrupt.
  if (!session) return true;
  return session.state === "idle" && !session.workCycle?.active && session.pendingTurns.length === 0 && !session.pause;
}

/**
 * Keeps the one system resident running (contract C6). The daemon starts it after the resident
 * loop, launches Copilot at once, relaunches it a minute after its run ends, backs off at five
 * and fifteen minutes after consecutive failures and stops after the third, recording why. A
 * restart completes the task and idle session together, ending the live run, and launches
 * at once. With the flag off it stops relaunching and completes the live run when it is next
 * idle; a run on an older revision, or launched with another digest, version or Persona, is restarted
 * when it is next idle.
 *
 * Every attempt runs one at a time, and SQLite holds one live run per system resident, so a
 * restart racing the relaunch timer still leaves one run.
 */
export class CopilotSupervisor {
  private readonly profileId: string;
  private readonly digestHash: string;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private nextAttemptAt: number | null = null;
  private queue: Promise<void> = Promise.resolve();
  private predecessor?: Predecessor;
  private closingSessionId?: string;
  private waitingForIdle: IdleAction | null = null;
  private acting = false;
  /** Set while the supervisor itself ends a run, so that end does not schedule a relaunch. */
  private endingOwnRun = false;
  private stopped = true;
  /** Why no harness can run Copilot, from the last check before a launch; null when one could. */
  private unavailableReason: string | null = null;
  private readonly unsubscribes: (() => void)[] = [];

  constructor(private readonly deps: CopilotSupervisorDeps) {
    this.profileId = deps.profileId ?? COPILOT_PROFILE_ID;
    this.digestHash = deps.digestHash ?? copilotLaunchInputsHash();
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  /** Start supervising. A daemon start is a fresh start: earlier failures are forgotten. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const stored = writeSystemResidentSupervision(this.profileId, { failures: 0, stoppedReason: null, stoppedAt: null }, this.now());
    this.unsubscribes.push(this.deps.registry.subscribe((event) => this.observe(event)));
    // Keep the original binding across flag changes. Turning Copilot off can
    // temporarily replace the pending restart with a completion while busy.
    const live = liveSystemResidentRunId(this.profileId);
    this.predecessor = undefined;
    if (live) this.bindPredecessor(live);
    else {
      this.closingSessionId ??= stored.closingSessionId ?? pendingResidentShutdown(this.profileId);
      // Carry a pre-upgrade closure through another reboot even if the sweep drops it.
      if (this.closingSessionId && !stored.closingSessionId) {
        writeSystemResidentSupervision(this.profileId, { closingSessionId: this.closingSessionId }, this.now());
      }
    }
    const reconcile = () => { void this.reconcile("start"); };
    this.unsubscribes.push(this.deps.onFlagsChanged(reconcile));
    reconcile();
  }

  /** Leave the live run for the next daemon to replace when idle. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.cancelTimer();
    for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe();
    await this.queue.catch(() => {});
  }

  /**
   * The profile gained a revision (an override saved or reset). A live run on the older one is
   * restarted when it is next idle; with none live, an attempt that had stopped starts again.
   */
  profileChanged(): void {
    if (this.stopped) return;
    writeSystemResidentSupervision(this.profileId, { failures: 0, stoppedReason: null, stoppedAt: null }, this.now());
    void this.reconcile("restart");
  }

  /**
   * Setup checked the machine again (a Re-check, or Setup opening). A Copilot paused because no
   * harness could run it checks again now rather than at its next 15-minute check.
   */
  harnessesChecked(): void {
    if (this.stopped || this.unavailableReason === null) return;
    void this.reconcile("start");
  }

  status(): CopilotStatus {
    const stored = readSystemResidentSupervision(this.profileId);
    return {
      profileId: this.profileId,
      enabled: this.deps.enabled(),
      runId: liveSystemResidentRunId(this.profileId),
      failures: stored?.failures ?? 0,
      stoppedReason: stored?.stoppedReason ?? null,
      stoppedAt: stored?.stoppedAt ?? null,
      nextAttemptAt: this.nextAttemptAt,
      waitingForIdle: this.waitingForIdle?.kind ?? null,
      unavailableReason: this.deps.enabled() ? this.unavailableReason : null,
    };
  }

  /**
   * End the live run, complete its task, optionally reset the resident's state, and launch at
   * once (C6). Clears a stop after three failures: an operator's restart is a fresh start.
   * `runId` names the run the operator asked to restart: once another run has replaced it, the
   * restart already happened, so a second request for the same run leaves the replacement alone.
   * `expectedRevision`, when given, must still be the profile's revision, checked before anything
   * ends. A replacement the manager refuses is answered as a refusal; its retries stay scheduled.
   *
   * `self-edit` is Copilot changing its own settings (`update_copilot_settings`, Phase 5) from inside
   * a turn: ending the run then would cut that turn off mid-call, so the restart waits until the
   * live run is idle, at the end of the current turn, then completes it and launches as any restart
   * does. It answers once the restart is arranged, not once it happened.
   */
  restartSystemResident(
    profileId: string,
    reason: "restart" | "reset" | "self-edit",
    options: { resetState?: boolean; runId?: string; expectedRevision?: number; sessionDeparted?: boolean } = {},
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (profileId !== this.profileId) return Promise.resolve({ ok: false, error: "not a supervised system resident" });
    if (!this.deps.enabled()) return Promise.resolve({ ok: false, error: "Copilot is turned off" });
    if (reason === "self-edit") {
      return this.serial(async () => {
        if (this.stopped) return { ok: false as const, error: "Mission Control is shutting down." };
        const live = liveSystemResidentRunId(this.profileId);
        if (!live || (options.runId && live !== options.runId)) return { ok: true as const };
        this.waitingForIdle = this.restartAction(live, true);
        this.tryIdleAction();
        return { ok: true as const };
      });
    }
    return this.serial(async () => {
      // Shutdown leaves the live run alone, even for a restart that was already queued.
      if (this.stopped) return { ok: false as const, error: "Mission Control is shutting down." };
      const live = liveSystemResidentRunId(this.profileId);
      if (options.runId && live !== null && live !== options.runId) return { ok: true as const };
      const revision = getAvailableResidentProfile(this.profileId)?.revision;
      if (options.expectedRevision !== undefined && revision !== options.expectedRevision) {
        return { ok: false as const, error: `The profile is now at revision ${revision ?? "unknown"}, not the revision ${options.expectedRevision} this restart was for.` };
      }
      // A temporarily rebound session can be idle while the original turn
      // is still working. Keep its queued replacement or retry on refusal.
      const pending = this.predecessor?.runId === live ? this.predecessor : undefined;
      if (live && !options.resetState && !this.liveRunIdle(live, pending, options.sessionDeparted)) {
        return { ok: false as const, error: "Wait for Copilot to finish its current turn before restarting." };
      }
      writeSystemResidentSupervision(this.profileId, { failures: 0, stoppedReason: null, stoppedAt: null }, this.now());
      const ending = live ? getResidentRun(live)?.run : undefined;
      const endingSession = ending ? this.deps.registry.getTask(ending.taskId)?.sessionId ?? null : null;
      if (live) {
        const target = options.resetState ? undefined : this.bindPredecessor(live);
        const outcome = reason === "reset" ? "Restarted with its state reset." : COPILOT_RESTART_OUTCOMES.manual;
        if (await this.endLiveRun(outcome, target, options.sessionDeparted) !== "ended") {
          return { ok: false as const, error: "Copilot could not safely finish the previous conversation." };
        }
      }
      // An operator request only supersedes a queued startup replacement
      // once it has actually retired the run. A failed reset keeps its retry.
      this.cancelTimer();
      this.waitingForIdle = null;
      let resetError: string | null = null;
      if (options.resetState) {
        // The reset is refused while any run of the profile still has a live runtime, and the
        // closure sweep settles asynchronously: await stopping every ended run's session here
        // before resetting state.
        for (const sessionId of this.endedRunSessions(endingSession)) {
          try {
            await this.deps.stopSession!(sessionId);
          } catch (error) {
            console.error("[copilot] could not stop an ended run's session before the state reset:", error);
          }
        }
        resetError = await this.resetState();
      }
      const refused = await this.launchNow(reason);
      const error = resetError ?? refused;
      return error ? { ok: false as const, error } : { ok: true as const };
    });
  }

  // ---- events ----

  private observe(event: ServerEvent): void {
    if (this.stopped) return;
    switch (event.type) {
      case "resident_run_remove":
        this.onRunRemoved(event.id);
        return;
      case "session_upsert":
      case "task_upsert":
        if (this.waitingForIdle) this.tryIdleAction();
        return;
      default:
        return;
    }
  }

  private onRunRemoved(runId: string): void {
    const run = getResidentRun(runId)?.run;
    if (!run || run.profileId !== this.profileId || this.endingOwnRun) return;
    this.waitingForIdle = null;
    if (!this.deps.enabled()) return;
    // A model-fallback move (to the fallback, or back to the primary) ended this run to launch its
    // replacement: not a failure and not an ordinary end. The relaunch timer is only the safety net
    // for a replacement that did not launch; when it fires with the replacement live, the
    // reconcile adopts it (`stale`) and launches nothing.
    if (movedRun(run)) {
      this.schedule(COPILOT_RELAUNCH_DELAY_MS);
      return;
    }
    if (run.launchState === "failed") {
      this.recordFailure(run.launchError ?? "the launch failed", run.id);
      return;
    }
    const lasted = (run.endedAt ?? this.now()) - run.createdAt;
    if (lasted < COPILOT_SHORT_RUN_MS) {
      this.recordFailure(`its run ended ${Math.round(lasted / 1000)} seconds after it started`, run.id);
      return;
    }
    writeSystemResidentSupervision(this.profileId, { failures: 0 }, this.now());
    this.schedule(COPILOT_RELAUNCH_DELAY_MS);
  }

  // ---- decisions ----

  /** Bring the world in line with the flag, the profile and the live run. Never rejects. */
  private reconcile(reason: CopilotLaunchReason): Promise<void> {
    return this.serial(async () => {
      if (this.stopped) return;
      const live = liveSystemResidentRunId(this.profileId);
      const predecessor = this.predecessor?.runId === live ? this.predecessor : undefined;
      if (!this.deps.enabled()) {
        this.cancelTimer();
        this.waitingForIdle = live ? { kind: "complete", target: predecessor } : null;
        if (live) this.tryIdleAction();
        return;
      }
      if (this.waitingForIdle?.kind === "complete") this.waitingForIdle = null;
      if (live) {
        const stale = this.stale(live);
        // Stale inputs change the outcome, never the identity of a pending replacement.
        if (!predecessor && !stale) return;
        this.waitingForIdle = this.restartAction(live, stale);
        this.tryIdleAction();
        return;
      }
      if (!getAvailableResidentProfile(this.profileId)) return;
      const stored = readSystemResidentSupervision(this.profileId);
      if (stored?.stoppedReason) return;
      // A probe in flight when the settings changed can arm its old pause after the
      // notification. Drop that pause inside the queue, leaving failure backoff alone.
      if (reason !== "relaunch" && this.unavailableReason !== null) this.cancelTimer();
      if (this.timer) return; // A relaunch or retry is already due.
      await this.launchNow(reason);
    }).catch(() => {}); // `serial` logged it; callers fire and forget, so nothing may reject.
  }

  /** A live run on a revision behind the profile's, or launched with other inputs (digest, version, Persona). */
  private stale(runId: string): boolean {
    const run = getResidentRun(runId)?.run;
    const profile = getAvailableResidentProfile(this.profileId);
    if (!run || !profile) return false;
    if (run.profileRevision < profile.revision && !residentRunUsesProfileSettings(run, profile)) return true;
    const stored = readSystemResidentSupervision(this.profileId);
    // A run a model-fallback move launched to replace the supervisor's own is adopted with the
    // launch inputs of the run it replaced: the move keeps the revision and composes the same
    // knowledge, so it is no more stale than that run was.
    if (stored?.runId && stored.runId !== runId && replacedBy(run, stored.runId)) {
      writeSystemResidentSupervision(this.profileId, { runId }, this.now());
      return stored.runDigestHash !== this.digestHash;
    }
    // A run this supervisor did not record launching has an unknown digest: treat it as stale.
    return stored?.runId !== runId || stored.runDigestHash !== this.digestHash;
  }

  private tryIdleAction(): void {
    const action = this.waitingForIdle;
    if (this.stopped || !action || this.acting) return;
    const live = liveSystemResidentRunId(this.profileId);
    const { target } = action;
    if (!live || (target && target.runId !== live)) {
      this.waitingForIdle = null;
      return;
    }
    // The task binding can precede SDK registration. Pin the first binding
    // even if its session is not visible yet, then wait for that exact SDK.
    if (target && !target.sessionId) target.sessionId = this.runBinding(live).task?.sessionId ?? null;
    if (!this.liveRunIdle(live, target)) {
      // A driver refusal releases its reservation without a Registry event.
      const { session } = this.runBinding(live);
      if (!this.timer && session && sessionIdle(session) && this.deps.hasOutstandingTurn(session.id)) {
        this.schedule(COPILOT_RELAUNCH_DELAY_MS);
      }
      return;
    }
    this.acting = true;
    this.waitingForIdle = null;
    const work = this.serial(async () => {
      // Checked again once it is this action's turn: work queued ahead of it may have let the
      // session start a turn, the flag change back, or another run replace this one. A daemon
      // that stopped supervising meanwhile leaves the run as it is.
      if (this.stopped) return;
      const completing = action.kind === "complete";
      if (completing ? this.deps.enabled() : !this.deps.enabled()) return;
      if (liveSystemResidentRunId(this.profileId) !== live) return;
      if (!this.liveRunIdle(live, target)) {
        this.waitingForIdle = action;
        return;
      }
      const restartOutcome = !completing && !action.stale
        ? COPILOT_RESTART_OUTCOMES.startup
        : COPILOT_RESTART_OUTCOMES.changed;
      const result = await this.endLiveRun(completing ? FLAG_OFF_OUTCOME : restartOutcome, target);
      if (result === "waiting") this.waitingForIdle = action;
      if (result === "ended" && !completing) await this.launchNow("restart");
    });
    // An action that arrived while this one was queued (the flag turned off behind a restart)
    // waited on `acting`: take it up now rather than at the next session or task update.
    // `serial` logged a failed step; handled here so it never becomes an unhandled rejection.
    void work.catch(() => {}).finally(() => {
      this.acting = false;
      if (this.waitingForIdle) this.tryIdleAction();
    });
  }

  private runBinding(runId: string) {
    const run = getResidentRun(runId)?.run;
    const task = run && this.deps.registry.getTask(run.taskId);
    const session = task?.sessionId ? this.deps.registry.getSession(task.sessionId) : undefined;
    return { task, session };
  }

  private bindPredecessor(runId: string): Predecessor {
    if (this.predecessor?.runId === runId) return this.predecessor;
    const { task } = this.runBinding(runId);
    this.predecessor = { runId, sessionId: task?.sessionId ?? null };
    return this.predecessor;
  }

  private restartAction(runId: string, stale: boolean): IdleAction {
    return { target: this.bindPredecessor(runId), kind: "restart", stale };
  }

  private liveRunIdle(runId: string, target?: Predecessor, allowDeparted = false): boolean {
    const { task, session } = this.runBinding(runId);
    if (allowDeparted && !session && task?.status === "running" && task.sessionId) {
      if (target && (target.runId !== runId || (target.sessionId && target.sessionId !== task.sessionId))) return false;
      const ended = getSdkSession(task.sessionId)?.status;
      return !this.deps.hasOutstandingTurn(task.sessionId) && (ended === "exited" || ended === "failed");
    }
    if (target && (!target.sessionId || target.runId !== runId || session?.id !== target.sessionId
      || task?.status !== "running" || session.runtime !== "sdk" || session.task?.id !== task.id)) return false;
    return sessionIdle(session) && (!session || !this.deps.hasOutstandingTurn(session.id));
  }

  // ---- actions ----

  private async endLiveRun(outcome: string, target?: Predecessor, allowDeparted = false): Promise<"ended" | "waiting" | "failed"> {
    const live = liveSystemResidentRunId(this.profileId);
    const run = live ? getResidentRun(live)?.run : undefined;
    if (!run || (target && target.runId !== run.id)) return "failed";
    if (target && !this.liveRunIdle(run.id, target, allowDeparted)) return "waiting";
    let closureCommitted = false;
    this.endingOwnRun = true;
    try {
      this.deps.loop.pause(run.id, RESIDENT_RESTART_PAUSE_REASON);
      // Pause publishes synchronously. A listener can start work or rebind
      // the task. Wait for the same session again, never follow a new run.
      if (liveSystemResidentRunId(this.profileId) !== run.id) return "failed";
      let closeSessionId: string | undefined;
      if (target) {
        if (!target.sessionId || !this.liveRunIdle(run.id, target, allowDeparted)) return "waiting";
        closeSessionId = target.sessionId;
      }
      // ResidentManager ends the run on the terminal task_upsert. By then the
      // task and the exact session's closure have committed together, so even
      // a synchronous run-removal listener cannot redirect the closure.
      const completed = await this.deps.completeTask(run.taskId, outcome, closeSessionId ? {
        sessionId: closeSessionId,
        // A rebind can make the legacy sweep discard its stop request. Commit
        // the supervisor's departure check with the closure, before publication.
        persist: () => {
          writeSystemResidentSupervision(this.profileId, { closingSessionId: closeSessionId }, this.now());
        },
        publish: () => {},
        onClosureCommitted: id => {
          closureCommitted = true;
          this.closingSessionId = id;
        },
      } : undefined);
      if (!completed || completed.status !== "done" || liveSystemResidentRunId(this.profileId) === run.id) {
        throw new Error("Copilot's previous run did not complete.");
      }
      return "ended";
    } catch (error) {
      // A failed transaction leaves the live slot occupied. Reconcile after
      // backoff even for an ordinary flag-off completion with no predecessor.
      console.error("[copilot] could not complete the previous run:", error);
      if (target || !this.deps.enabled()) this.schedule(COPILOT_RELAUNCH_DELAY_MS);
      // Flag-off and Reset State both complete without a closure callback.
      // A listener can throw after commit but before ResidentManager sees the task.
      const task = target ? undefined : getDurableTask(run.taskId);
      const taskCommitted = task?.status === "done" && task.outcome === outcome;
      if ((closureCommitted || taskCommitted) && liveSystemResidentRunId(this.profileId) === run.id) {
        this.deps.residents.endRun(run.id);
      }
      if (taskCommitted && !liveSystemResidentRunId(this.profileId)) {
        // Resume the caller's normal path. Reset State still has to stop the
        // ended sessions before clearing state. Flag-off leaves them open.
        this.cancelTimer();
        return "ended";
      }
      return "failed";
    } finally {
      this.endingOwnRun = false;
    }
  }

  /**
   * The sessions of the profile's ended runs, `ending`'s first; none without a way to stop them.
   * `stopSession` skips one whose runtime is already gone.
   */
  private endedRunSessions(ending: string | null): string[] {
    if (!this.deps.stopSession) return [];
    const sessions = new Set<string>(ending ? [ending] : []);
    for (const run of residentProfileTasks(this.profileId)) {
      if (run.open) continue;
      const sessionId = this.deps.registry.getTask(run.taskId)?.sessionId;
      if (sessionId) sessions.add(sessionId);
    }
    return [...sessions];
  }

  /** Reset the resident's state once the ended run's runtime has stopped; the refusal, or null. */
  private async resetState(): Promise<string | null> {
    const { attempts, intervalMs } = this.deps.shutdownWait ?? { attempts: 20, intervalMs: 500 };
    let last = "";
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        await this.deps.residents.resetState(this.profileId);
        return null;
      } catch (error) {
        last = error instanceof Error ? error.message : String(error);
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
    return last || "the state could not be reset";
  }

  /**
   * The legacy sweep drops a stop when its task moves. Only retry that stop for the
   * original, now unassigned SDK runtime. Its launch task alone cannot prove ownership.
   */
  private retryDetachedStop(id: string): void {
    const session = this.deps.registry.getSession(id);
    if (session?.runtime !== "sdk" || !sessionIdle(session) || this.deps.hasOutstandingTurn(id)) return;
    if (taskSessionClosureForSession(id) || managedRestoreState(id)) return;
    if (transferForSource(id) || transferRetiredSource(id)
      || activeWorkflowOwnsSession(this.deps.registry.workflowRunSummaries().filter(run => run.sessionId === id))) return;
    const sdk = getSdkSession(id);
    if (!sdk?.taskId || sdk.turnInProgress || sdk.agentSessionId !== session.agentSessionId) return;
    if (session.task && session.task.id !== sdk.taskId) return;
    const task = getDurableTask(sdk.taskId);
    if (task?.kind !== "resident" || !task.sessionId || task.sessionId === id) return;
    const run = residentRunForTask(task.id)?.run;
    if (!run || run.profileId !== this.profileId || run.endedAt === null
      || readSystemResidentSupervision(this.profileId)?.closingSessionId !== id) return;
    const episode = sessionWorkEpisodeFor(id);
    if (episode && (episode.awaitingAgentRebind || episode.agentSessionId !== sdk.agentSessionId || episode.startedAt > run.endedAt
      || (episode.promptedAt ?? 0) > run.endedAt)) return;
    if (!workCyclesSettledBy(id, sdk.agentSessionId ?? id, run.endedAt)) return;
    this.deps.requestStop(id);
  }

  /** The SDK row names the launch task. The exclusive tasks.session_id binding names the current owner. */
  private shutdownOwnership(sessionId: string): "unassigned" | "reassigned" | "held" {
    const ownerId = taskIdForSession(sessionId);
    if (!ownerId) return "unassigned";
    const launchTaskId = getSdkSession(sessionId)?.taskId;
    if (!launchTaskId || launchTaskId === ownerId) return "held";
    const run = residentRunForTask(launchTaskId)?.run;
    return run?.profileId === this.profileId && run.endedAt !== null ? "reassigned" : "held";
  }

  /** A stop request alone never proves departure. A new owner keeps its driver. */
  private async awaitShutdown(sessionId: string): Promise<"departed" | "reassigned" | "waiting"> {
    const { attempts, intervalMs } = this.deps.shutdownWait ?? { attempts: 20, intervalMs: 500 };
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (this.stopped || !this.deps.enabled()) return "waiting";
      try {
        const ownership = this.shutdownOwnership(sessionId);
        if (ownership === "reassigned") return "reassigned";
        if (ownership === "unassigned") this.retryDetachedStop(sessionId);
        if (await this.deps.runtimeStopped(sessionId)) return "departed";
      } catch (error) {
        console.warn("[copilot] could not verify SDK runtime departure:", error);
        return "waiting";
      }
      if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    return "waiting";
  }

  /**
   * One launch attempt. Its request id is stored before the launch, so a daemon that dies
   * mid-launch replays the same id and finds the run it already reserved. Answers why the
   * launch was refused, or null when it was accepted (or another live run already holds the slot).
   */
  private async launchNow(reason: CopilotLaunchReason): Promise<string | null> {
    if (this.stopped) return "Mission Control is shutting down.";
    if (!this.deps.enabled()) return "Copilot is turned off";
    this.cancelTimer();
    if (this.closingSessionId) {
      const result = await this.awaitShutdown(this.closingSessionId);
      if (result === "waiting") {
        if (this.deps.enabled()) this.schedule(COPILOT_RELAUNCH_DELAY_MS);
        return "Copilot is waiting for the previous session to stop.";
      }
      if (result === "departed") this.closingSessionId = undefined;
    }
    const unavailable = await this.harnessProblem();
    // The check can take seconds: shutdown or a flag change may have landed while it ran.
    if (this.stopped) return "Mission Control is shutting down.";
    if (!this.deps.enabled()) return "Copilot is turned off";
    if (unavailable) {
      if (unavailable !== this.unavailableReason) console.info(`[copilot] paused, not launched: ${unavailable}`);
      this.unavailableReason = unavailable;
      this.schedule(COPILOT_UNAVAILABLE_RECHECK_MS);
      return `Copilot cannot start: ${unavailable}.`;
    }
    if (this.unavailableReason !== null) console.info("[copilot] a harness can run Copilot again; launching");
    this.unavailableReason = null;
    // The readiness check yielded. A temporary reassignment may have reverted.
    if (this.closingSessionId) {
      if (this.shutdownOwnership(this.closingSessionId) !== "reassigned") {
        this.schedule(COPILOT_RELAUNCH_DELAY_MS);
        return "Copilot is waiting for the previous session to stop.";
      }
      this.closingSessionId = undefined;
    }
    const stored = readSystemResidentSupervision(this.profileId);
    let requestId = stored?.requestId ?? null;
    if (requestId) {
      // A stored id whose run already ended or failed is spent: a replay would name that run.
      const known = residentRunIdentityByRequest(requestId);
      const run = known ? getResidentRun(known.id)?.run : undefined;
      if (known && (!run || run.endedAt !== null || run.launchState === "failed")) requestId = null;
    }
    requestId ??= `copilot:${reason}:${randomUUID()}`;
    writeSystemResidentSupervision(this.profileId, { requestId, requestReason: reason, closingSessionId: null }, this.now());
    let outcome: Awaited<ReturnType<ResidentManager["launch"]>>;
    try {
      outcome = await this.deps.residents.launch(
        this.profileId,
        { repoRoot: null, requestId, answerWhen: "accepted" },
        { systemLaunch: true },
      );
    } catch (error) {
      writeSystemResidentSupervision(this.profileId, { requestId: null, requestReason: null }, this.now());
      const why = error instanceof Error ? error.message : String(error);
      this.recordFailure(why);
      return why;
    }
    if (outcome.ok) {
      writeSystemResidentSupervision(this.profileId, {
        requestId: null,
        requestReason: null,
        runId: outcome.result.run.id,
        runDigestHash: this.digestHash,
      }, this.now());
      return null;
    }
    if ("code" in outcome && outcome.code === "system_resident_live") {
      writeSystemResidentSupervision(this.profileId, { requestId: null, requestReason: null }, this.now());
      return null;
    }
    writeSystemResidentSupervision(this.profileId, { requestId: null, requestReason: null }, this.now());
    if ("code" in outcome && outcome.code === "not_found") return outcome.error; // Turned off or unavailable.
    const why = "result" in outcome ? outcome.result.error : outcome.error;
    if ("result" in outcome) this.recordFailure(why, outcome.result.run.id);
    else this.recordFailure(why);
    return why;
  }

  /** Why no harness can run Copilot now; a check that throws is not a reason to skip the launch. */
  private async harnessProblem(): Promise<string | null> {
    if (!this.deps.unavailable) return null;
    try {
      return await this.deps.unavailable();
    } catch {
      return null;
    }
  }

  /** Runs whose failure is already counted: a failed launch is reported by its outcome and its run event. */
  private readonly countedFailures = new Set<string>();

  private recordFailure(why: string, runId?: string): void {
    if (runId !== undefined) {
      if (this.countedFailures.has(runId)) return;
      this.countedFailures.add(runId);
    }
    const failures = (readSystemResidentSupervision(this.profileId)?.failures ?? 0) + 1;
    if (failures >= COPILOT_MAX_FAILURES) {
      const stoppedReason = `Copilot stopped relaunching after ${failures} failed attempts in a row. The last: ${why}`;
      console.error(`[copilot] ${stoppedReason}`);
      writeSystemResidentSupervision(this.profileId, { failures, stoppedReason, stoppedAt: this.now() }, this.now());
      this.cancelTimer();
      return;
    }
    console.warn(`[copilot] launch attempt ${failures} failed: ${why}`);
    writeSystemResidentSupervision(this.profileId, { failures }, this.now());
    this.schedule(COPILOT_RETRY_DELAYS_MS[failures - 1] ?? COPILOT_RETRY_DELAYS_MS.at(-1)!);
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.cancelTimer();
    this.nextAttemptAt = this.now() + ms;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.nextAttemptAt = null;
      void this.reconcile("relaunch");
    }, ms);
  }

  private cancelTimer(): void {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    this.nextAttemptAt = null;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(() => {}, (error: unknown) => { console.error("[copilot] supervisor step failed:", error); });
    return next;
  }
}
