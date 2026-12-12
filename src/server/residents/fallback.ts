// A resident's model fallback: the second harness, model and effort a run moves to when its
// primary is unavailable at launch or out of usage mid-run, and the return to the primary.
//
// Behind the `resident-model-fallback` preview. A move never changes a run: it ends the run and
// launches another through `ResidentManager.launch`, the one launch path, pinned to the same
// profile revision. A conversation cannot move between harnesses, so the new run always starts
// a new conversation. See `docs/residents.md#model-fallback-preview`.

import { setTimeout as delay } from "node:timers/promises";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import type { ExecutableId } from "@shared/executables.ts";
import { RESIDENT_MODEL_FALLBACK_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  RESIDENT_FALLBACK_PAUSE_REASON,
  RESIDENT_RETURN_PAUSE_REASON,
  isSystemResident,
  residentFallbackFor,
  residentFallbackRequestId,
  residentLoops,
  residentReturnRequestId,
  type LaunchResident,
  type ResidentAgent,
  type ResidentExecutionSlot,
  type ResidentProfileRevision,
  type ResidentRun,
} from "@shared/residents.ts";
import { taskHasRepository } from "@shared/task.ts";
import { isTerminalTask } from "@shared/task-status.ts";
import type { ServerEvent, Session, Task } from "@shared/types.ts";
import { reportBucket } from "@shared/session.ts";
import { COPILOT_RELAUNCH_DELAY_MS, COPILOT_RETRY_DELAYS_MS } from "../copilot/supervisor.ts";
import { locateExecutable } from "../executables/locator.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { harnessFor } from "../harness/index.ts";
import { harnessUsageBlockedUntil } from "../harness/usage-windows.ts";
import type { DriverTurnDone, TurnDelivered } from "../registry.ts";
import { residentGuardrail } from "./loop-store.ts";
import {
  getResidentRun,
  listOpenResidentRuns,
  liveSystemResidentRunId,
  residentProfileRevision,
  residentRunForTask,
  residentRunIdentityByRequest,
} from "./store.ts";
import type { ResidentLaunchOutcome } from "./manager.ts";

/** How often a fallback run with no wake and no stored reset asks whether its primary is back. */
export const RESIDENT_RETURN_CHECK_INTERVAL_MS = 3_600_000;
/** How long a relaunch waits for the new run's session before giving up on re-sending a message. */
const REQUEUE_SESSION_WAIT_MS = 120_000;
/** Time for a relaunch, once due, to reach its session. */
const SYSTEM_HANDOFF_LAUNCH_MARGIN_MS = 5 * 60_000;
/**
 * How long a system resident's unanswered message waits for its supervisor's next run after a
 * move that did not launch: past the supervisor's last scheduled attempt, the first relaunch's
 * delay plus every retry delay after it, with time for that attempt to launch.
 */
export const SYSTEM_HANDOFF_WAIT_MS = COPILOT_RELAUNCH_DELAY_MS
  + COPILOT_RETRY_DELAYS_MS.reduce((total, ms) => total + ms, 0)
  + SYSTEM_HANDOFF_LAUNCH_MARGIN_MS;

/** The executable Setup's presence row resolves for each resident harness. */
const RESIDENT_EXECUTABLE = {
  claude: "claude",
  codex: "codex",
  gemini: "gemini",
} as const satisfies Record<ResidentAgent, ExecutableId>;

/**
 * Whether a harness can run a resident right now, beyond what the profile says. The daemon passes
 * the real probes; a test passes its own, so it never runs `claude auth status` on the machine.
 */
export interface ResidentHarnessAvailability {
  /** Setup's presence check: the harness's binary resolves. */
  present(agent: ResidentAgent): Promise<boolean>;
  /** The harness's account problem (Claude Code signed out), or null. See `SdkSpec.accountProblem`. */
  accountProblem(agent: ResidentAgent): Promise<string | null>;
  /**
   * Until when its account is blocked, epoch ms, or null: its used-up stored windows, and a hold
   * after `exhaustedAt`, when it last reported its usage limit. See `harnessUsageBlockedUntil`.
   */
  usageBlockedUntil(agent: ResidentAgent, now: number, exhaustedAt: number | null): Promise<number | null>;
}

export const defaultResidentHarnessAvailability: ResidentHarnessAvailability = {
  present: async (agent) => (await locateExecutable(RESIDENT_EXECUTABLE[agent])) !== null,
  accountProblem: async (agent) => (await harnessFor(agent).sdk?.accountProblem?.()) ?? null,
  usageBlockedUntil: async (agent, now, exhaustedAt) => harnessUsageBlockedUntil(agent, now, exhaustedAt),
};

/** Which execution a launch takes, and why it is the fallback. */
export interface ResidentLaunchExecution {
  slot: ResidentExecutionSlot;
  /** Why it is on its fallback, in a few words for its chip; null on its primary. */
  reason: string | null;
  /**
   * The profile revision to pin. A move between executions keeps the revision the replaced run
   * pinned; only an operator's Restart picks up a newer one. Absent: the current revision.
   */
  revision?: number;
  /** When the primary reported its usage limit, for a move to the fallback because of it. */
  exhaustedAt?: number;
}

const PRIMARY: ResidentLaunchExecution = { slot: "primary", reason: null };

/** The few words a chip says for a primary harness out of usage. */
export function residentUsageLimitReason(agent: ResidentAgent): string {
  return `${AGENT_IDENTITY[agent].label} usage limit`;
}

/**
 * Why a harness cannot start a run right now, or null when it can: Setup's presence check, then
 * the account check (Claude Code's `claude auth status`). Asked of the primary at launch and
 * before a return, and of the target before any move ends the run it replaces. Never throws.
 */
export async function residentHarnessUnavailable(
  agent: ResidentAgent,
  availability: ResidentHarnessAvailability,
): Promise<string | null> {
  const label = AGENT_IDENTITY[agent].label;
  try {
    if (!(await availability.present(agent))) return `${label} not installed`;
  } catch {
    return null;
  }
  const problem = await availability.accountProblem(agent).catch(() => null);
  return problem ? `${label} not signed in` : null;
}

/**
 * Which execution a launch of these settings takes. The primary, unless the preview is on, the
 * profile's fallback answers `harness-unavailable`, and the primary harness is missing or
 * signed out.
 */
export async function residentLaunchExecution(
  settings: ResidentProfileRevision,
  availability: ResidentHarnessAvailability,
  enabled: boolean = featureEnabled(RESIDENT_MODEL_FALLBACK_FLAG_ID),
): Promise<ResidentLaunchExecution> {
  if (!enabled || !residentFallbackFor(settings.execution, "harness-unavailable")) return PRIMARY;
  const reason = await residentHarnessUnavailable(settings.execution.agent, availability);
  return reason ? { slot: "fallback", reason } : PRIMARY;
}

/** The launch-path surface this module drives. */
export interface ResidentFallbackLauncher {
  launch(profileId: string, input: LaunchResident, options?: { execution?: ResidentLaunchExecution; systemLaunch?: boolean }): Promise<ResidentLaunchOutcome>;
  /** Why the launch path would refuse this launch before reserving anything. See `ResidentManager.launchProblem`. */
  launchProblem(profileId: string, execution: ResidentLaunchExecution, additionalRepoCount: number): string | null;
  /** The launch's answer once it has settled. See `ResidentManager.settledLaunch`. */
  settledLaunch(runId: string): Promise<ResidentLaunchOutcome>;
  endRun(runId: string): void;
}

export interface ResidentFallbackDeps {
  registry: {
    getTask(id: string): Task | undefined;
    getSession(id: string): Session | undefined;
    subscribe(fn: (event: ServerEvent) => void): () => void;
    onDriverTurnDone(fn: (event: DriverTurnDone) => void): () => void;
    onTurnDelivered(fn: (event: TurnDelivered) => void): () => void;
  };
  residents: ResidentFallbackLauncher;
  /** Stop the replaced run's wakes with this reason, as Restart on new profile does. */
  pause(runId: string, reason: string): void;
  /** Resume a run whose move did not launch, as the operator's Resume does. May refuse by throwing. */
  resume(runId: string): void;
  /** Queue a message on a session, as the composer does. A refusal answers `ok: false`. */
  submit(sessionId: string, text: string): { ok: boolean; retryable?: boolean; error?: string };
  /** Complete the replaced run's task with an outcome. Best effort. */
  completeTask(taskId: string, outcome: string): Promise<unknown>;
  availability?: ResidentHarnessAvailability;
  enabled?: () => boolean;
  now?: () => number;
}

type RelaunchOutcome = ResidentLaunchOutcome | { ok: false; refused: string };

/**
 * The fallback's daemon half: it watches resident sessions' turns, moves a run whose primary ran
 * out of usage to its fallback, and moves a fallback run back once its primary is available again.
 */
/** How long after an exhausted turn its late-recorded message still counts as that turn's. */
const RESIDENT_LATE_DELIVERY_MS = 60_000;
/** How many times, and how far apart, a refused automatic re-send is tried while it may clear. */
const RESIDENT_RESEND_ATTEMPTS = 3;
const RESIDENT_RESEND_RETRY_MS = 1_000;

export class ResidentFallback {
  private readonly availability: ResidentHarnessAvailability;
  private readonly enabled: () => boolean;
  private readonly now: () => number;
  private subscriptions: Array<() => void> = [];
  private stopped = true;
  /**
   * The operator's last message to each resident session that no turn has answered yet. In
   * memory only. Kept for resident sessions alone, and dropped when the session leaves.
   */
  private readonly unanswered = new Map<string, string>();
  /**
   * Resident sessions whose exhausted turn ended before its message's delivery was recorded: a
   * quick turn can finish before the driver's send resolves. The delivery that follows is that
   * turn's message, re-sent to the run the move launched. By session id, with when it ended.
   */
  private readonly exhaustedBeforeDelivery = new Map<string, { runId: string; at: number }>();
  /**
   * Each resident session's deliveries and turn ends, counted. A message held back for a move is
   * restored to `unanswered` only while this has not moved: a newer message, or a turn that
   * answered, supersedes it.
   */
  private readonly turnSeq = new Map<string, number>();
  /** Settlements of moves whose launch answered pending, drained by `stop`. */
  private readonly settlements = new Set<Promise<void>>();
  /** Relaunches in flight, by request id, so a second trigger joins the first. */
  private readonly inFlight = new Map<string, Promise<RelaunchOutcome>>();
  /** Fallback runs whose re-sent message this daemon already queued. */
  private readonly requeued = new Set<string>();
  /** Return checks armed for fallback runs with no wake scheduled, by run id. */
  private readonly returnTimers = new Map<string, NodeJS.Timeout>();
  /** Fallback runs whose armed return check found them busy: checked again when next idle. */
  private readonly returnDue = new Set<string>();

  constructor(private readonly deps: ResidentFallbackDeps) {
    this.availability = deps.availability ?? defaultResidentHarnessAvailability;
    this.enabled = deps.enabled ?? (() => featureEnabled(RESIDENT_MODEL_FALLBACK_FLAG_ID));
    this.now = deps.now ?? Date.now;
  }

  /** Follow resident turns, and check every adopted fallback run once. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.subscriptions.push(this.deps.registry.onTurnDelivered((event) => {
      if (event.humanText === undefined) return;
      if (this.deps.registry.getSession(event.sessionId)?.task?.kind !== "resident") return;
      const seq = this.advance(event.sessionId);
      const late = this.exhaustedBeforeDelivery.get(event.sessionId);
      this.exhaustedBeforeDelivery.delete(event.sessionId);
      if (late && this.now() - late.at <= RESIDENT_LATE_DELIVERY_MS) {
        void this.resendLate(late.runId, event.sessionId, event.humanText, seq).catch((error: unknown) => {
          console.error(`[residents] could not re-send the message of run ${late.runId}'s exhausted turn:`, error);
        });
        return;
      }
      this.unanswered.set(event.sessionId, event.humanText);
    }));
    this.subscriptions.push(this.deps.registry.onDriverTurnDone((event) => this.turnDone(event)));
    this.subscriptions.push(this.deps.registry.subscribe((event) => {
      if (event.type === "resident_run_upsert") this.armReturnCheck(event.run.id);
      else if (event.type === "resident_run_remove") this.disarmReturnCheck(event.id);
      else if (event.type === "session_remove") {
        this.unanswered.delete(event.id);
        this.exhaustedBeforeDelivery.delete(event.id);
        this.turnSeq.delete(event.id);
      }
      else if (event.type === "session_upsert" && event.session.task?.kind === "resident") {
        const run = residentRunForTask(event.session.task.id)?.run;
        if (run && this.returnDue.has(run.id)) void this.returnCheck(run.id);
      }
    }));
    // The daemon-start check: every open fallback run asks once whether its primary is back,
    // whatever its wake says, then arms its timer if it has no wake.
    for (const { run } of listOpenResidentRuns()) {
      if (run.launchState !== "launched") continue;
      // A move the last daemon paused this run for and never finished: replay it, which ends
      // this run if its replacement launched and resumes it if that launch failed.
      if (run.pauseReason === RESIDENT_FALLBACK_PAUSE_REASON || run.pauseReason === RESIDENT_RETURN_PAUSE_REASON) {
        this.finishInterruptedMove(run);
        continue;
      }
      if (run.executionSlot === "fallback") void this.returnCheck(run.id);
    }
  }

  private finishInterruptedMove(run: ResidentRun): void {
    const toFallback = run.pauseReason === RESIDENT_FALLBACK_PAUSE_REASON;
    const identity = residentRunIdentityByRequest(toFallback ? residentFallbackRequestId(run.id) : residentReturnRequestId(run.id));
    // Paused before its launch reserved anything: nothing launched, so the run resumes.
    if (!identity) {
      try { this.deps.resume(run.id); } catch (error) {
        console.error(`[residents] could not resume run ${run.id} after an interrupted move:`, error);
      }
      return;
    }
    const reason = getResidentRun(identity.id)?.run.fallbackReason ?? residentUsageLimitReason(run.settings.execution.agent);
    const move = toFallback ? this.relaunchOnFallback(run.id, reason) : this.relaunchOnPrimary(run.id);
    void move.catch((error: unknown) => console.error(`[residents] could not finish the interrupted move of run ${run.id}:`, error));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
    for (const id of Array.from(this.returnTimers.keys())) this.disarmReturnCheck(id);
    this.returnDue.clear();
    await Promise.allSettled(this.inFlight.values());
    await Promise.allSettled(this.settlements.values());
  }

  // ---- the mid-run trigger ----

  private turnDone(event: DriverTurnDone): void {
    const unanswered = this.unanswered.get(event.sessionId);
    if (this.turnSeq.has(event.sessionId)) this.advance(event.sessionId);
    if (event.failure?.kind !== "exhausted") {
      // An ordinary end, or one no fallback answers: the last message had its turn.
      this.unanswered.delete(event.sessionId);
      return;
    }
    const session = this.deps.registry.getSession(event.sessionId);
    const run = session?.task?.kind === "resident" ? residentRunForTask(session.task.id)?.run : undefined;
    if (!run || run.endedAt !== null || run.launchState !== "launched") return;
    if (!this.enabled() || run.executionSlot !== "primary") return;
    if (!residentFallbackFor(run.settings.execution, "provider-exhausted")) return;
    this.unanswered.delete(event.sessionId);
    const seq = this.turnSeq.get(event.sessionId) ?? 0;
    if (unanswered === undefined) this.exhaustedBeforeDelivery.set(event.sessionId, { runId: run.id, at: this.now() });
    void this.relaunchOnFallback(run.id, residentUsageLimitReason(run.settings.execution.agent), unanswered, this.now())
      .then((outcome) => {
        // No move to hand a late message to: the next delivery is an ordinary one.
        if (!outcome.ok && this.exhaustedBeforeDelivery.get(event.sessionId)?.runId === run.id) {
          this.exhaustedBeforeDelivery.delete(event.sessionId);
        }
        // Refused or failed: the run stays here, and the message it held back is its own again.
        if (!outcome.ok && unanswered !== undefined) this.restoreUnanswered(event.sessionId, unanswered, seq);
        if (!outcome.ok) console.error(`[residents] could not move run ${run.id} to its fallback: ${"refused" in outcome ? outcome.refused : "error" in outcome ? outcome.error : outcome.result.error}`);
      })
      .catch((error: unknown) => console.error(`[residents] could not move run ${run.id} to its fallback:`, error));
  }

  /**
   * End a primary run and launch its pinned revision on the fallback, then send the operator's
   * unanswered message again on the new conversation. Idempotent on the run: a replay, a second
   * exhausted turn or a daemon restart mid-move answers with the same fallback run.
   *
   * `exhaustedAt` is when the primary reported its usage limit, when that is why it moves. The new
   * run keeps it, and its return waits until a usage reading newer than it says the window reset.
   */
  relaunchOnFallback(runId: string, reason: string, unansweredMessage?: string, exhaustedAt?: number): Promise<RelaunchOutcome> {
    // Where the held-back message goes back if this move does not launch, read now, before
    // anything awaits, so a newer delivery or answer in the meantime supersedes it.
    const stored = getResidentRun(runId)?.run;
    const sessionId = stored ? this.deps.registry.getTask(stored.taskId)?.sessionId ?? null : null;
    const seq = sessionId ? this.turnSeq.get(sessionId) ?? 0 : 0;
    return this.move(runId, residentFallbackRequestId(runId), {
      slot: "fallback",
      reason,
      exhaustedAt,
      ...(unansweredMessage !== undefined && sessionId
        ? { restore: () => this.restoreUnanswered(sessionId, unansweredMessage, seq) }
        : {}),
      pauseReason: RESIDENT_FALLBACK_PAUSE_REASON,
      message: unansweredMessage,
      eligible: (run) => run.executionSlot === "primary"
        ? (run.settings.execution.fallback ? null : "This resident's profile names no fallback.")
        : "A run on its fallback does not fall back again.",
      // The fallback's opening turn counts against the chain's caps, as a return's does.
      ready: () => {
        if (this.stopped) return "Mission Control is stopping.";
        const current = getResidentRun(runId)?.run;
        return current ? residentGuardrail(current, this.now()) : null;
      },
      outcome: () => `Moved to its fallback: ${reason}.`,
    });
  }

  /**
   * Re-send a message whose delivery was recorded only after its exhausted turn had ended, once
   * the move that turn started has launched. Once per new run, like the ordinary re-send.
   */
  private async resendLate(runId: string, sessionId: string, text: string, seq: number): Promise<void> {
    const requestId = residentFallbackRequestId(runId);
    await this.inFlight.get(requestId)?.catch(() => null);
    const identity = residentRunIdentityByRequest(requestId);
    const settled = identity ? await this.deps.residents.settledLaunch(identity.id) : null;
    const next = settled && "result" in settled ? settled.result.run : null;
    if (next?.launchState !== "launched") {
      // The move did not launch, so the run stays here: the message is its ordinary unanswered one.
      this.restoreUnanswered(sessionId, text, seq);
      return;
    }
    if (this.requeued.has(next.id)) return;
    this.requeued.add(next.id);
    await this.requeue(next.id, next.taskId, text);
  }

  /** Count a delivery or turn end on a resident session; the new count. */
  private advance(sessionId: string): number {
    const next = (this.turnSeq.get(sessionId) ?? 0) + 1;
    this.turnSeq.set(sessionId, next);
    return next;
  }

  /**
   * Put back a message a move held back, when the run stays where it was. Only while nothing
   * newer happened on the session (`turnSeq` unchanged since `seq`) and the session remains.
   */
  private restoreUnanswered(sessionId: string, text: string, seq: number): void {
    if ((this.turnSeq.get(sessionId) ?? 0) !== seq || !this.deps.registry.getSession(sessionId)) return;
    this.unanswered.set(sessionId, text);
  }

  /**
   * End a fallback run and launch its pinned revision on the primary again. Idempotent on the run.
   * A return only leaves an idle run: `stillIdle` and the run's own session are asked again after
   * the availability probe, just before the run is paused.
   */
  relaunchOnPrimary(runId: string, stillIdle: () => boolean = () => true): Promise<RelaunchOutcome> {
    return this.move(runId, residentReturnRequestId(runId), {
      slot: "primary",
      reason: null,
      ready: () => {
        const current = getResidentRun(runId)?.run;
        if (this.stopped) return "Mission Control is stopping.";
        if (current?.loopState === "paused") return "The run was paused while its return was checked.";
        const session = current && this.sessionOf(current);
        return stillIdle() && !!session && idle(session) ? null : "The run took a turn while its return was checked.";
      },
      pauseReason: RESIDENT_RETURN_PAUSE_REASON,
      eligible: (run) => run.executionSlot === "fallback" ? null : "This run is already on its primary.",
      outcome: () => "Returned to its primary harness.",
    });
  }

  private move(runId: string, requestId: string, plan: {
    slot: ResidentExecutionSlot;
    reason: string | null;
    exhaustedAt?: number;
    /** Asked after the availability probe, just before the pause: why the move must not go ahead. */
    ready?: () => string | null;
    /** Put the held-back message back when the move does not launch. */
    restore?: () => void;
    pauseReason: string;
    message?: string;
    eligible(run: ResidentRun): string | null;
    outcome(run: ResidentRun): string;
  }): Promise<RelaunchOutcome> {
    const active = this.inFlight.get(requestId);
    if (active) return active;
    const operation = this.moveUnguarded(runId, requestId, plan).finally(() => this.inFlight.delete(requestId));
    this.inFlight.set(requestId, operation);
    return operation;
  }

  private async moveUnguarded(runId: string, requestId: string, plan: Parameters<ResidentFallback["move"]>[2]): Promise<RelaunchOutcome> {
    const stored = getResidentRun(runId);
    if (!stored) return { ok: false, refused: "No such resident run." };
    const { run } = stored;
    const system = isSystemResident(run);
    const task = this.deps.registry.getTask(run.taskId);
    // The new run keeps the replaced run's whole repository set and its run instructions, as
    // Restart on new profile does, so a replay compares equal to the request that reserved it.
    const repository = !!task && taskHasRepository(task);
    const request: LaunchResident = {
      repoRoot: repository ? task.repoRoot : null,
      ...(repository && task.extraRepos.length > 0 ? { additionalRepoRoots: task.extraRepos.map((entry) => entry.repoRoot) } : {}),
      instructions: run.runInstructions,
      requestId,
    };
    const execution: ResidentLaunchExecution = {
      slot: plan.slot,
      reason: plan.reason,
      revision: run.profileRevision,
      ...(plan.exhaustedAt !== undefined && { exhaustedAt: plan.exhaustedAt }),
    };
    if (!residentRunIdentityByRequest(requestId)) {
      if (run.endedAt !== null || run.launchState !== "launched") return { ok: false, refused: "The run has already ended." };
      if (!task) return { ok: false, refused: "The run's task is unavailable." };
      const ineligible = plan.eligible(run);
      if (ineligible) return { ok: false, refused: ineligible };
      // Nothing is ended until the target can start: the launch path's own checks, then whether
      // its harness is installed and signed in. A refused move leaves the run as it was, still
      // the resident's, with the operator's message in its conversation.
      const target = plan.slot === "fallback" ? run.settings.execution.fallback?.agent ?? null : this.primaryAgent(run);
      const problem = this.deps.residents.launchProblem(run.profileId, execution, request.additionalRepoRoots?.length ?? 0)
        ?? (target ? await residentHarnessUnavailable(target, this.availability) : "its profile revision cannot be read");
      if (problem) return { ok: false, refused: `It cannot start on its ${plan.slot}: ${problem}` };
      // The probe awaited: re-read, so a run that ended or moved meanwhile is not ended twice.
      const current = getResidentRun(runId)?.run;
      if (!current || current.endedAt !== null) return { ok: false, refused: "The run has already ended." };
      const unready = plan.ready?.();
      if (unready) return { ok: false, refused: unready };
      // The replaced run stops waking at once, before the launch awaits. It ends only once its
      // replacement has launched; a launch that fails resumes it (`settleMove`).
      if (!residentRunIdentityByRequest(requestId)) {
        this.deps.pause(run.id, plan.pauseReason);
        // A system resident (Copilot) holds one live slot, so its run ends before the replacement
        // can reserve it, and a move that then does not launch cannot resume it: its supervisor
        // relaunches instead (`src/server/copilot/supervisor.ts`).
        if (system) this.deps.residents.endRun(run.id);
      }
    }
    let outcome: ResidentLaunchOutcome;
    try {
      // A system resident launches only through the supervisor's path; a move is that path's.
      outcome = await this.deps.residents.launch(run.profileId, request, { execution, ...(system ? { systemLaunch: true } : {}) });
    } catch (error) {
      // A launch that threw settles like one that answered: by its reservation, if it made one,
      // so the replaced run never resumes beside a replacement that is launching or launched.
      console.error(`[residents] the launch moving run ${run.id} threw:`, error);
      const reserved = residentRunIdentityByRequest(requestId);
      outcome = reserved
        ? await this.deps.residents.settledLaunch(reserved.id)
        : { ok: false, status: 409, code: "conflict", error: error instanceof Error ? error.message : String(error) };
    }
    const next = "result" in outcome ? outcome.result.run : null;
    if (next?.launchState === "pending") {
      // Settled in the background, so a wake that asked for a return is not held by it.
      const settlement = this.deps.residents.settledLaunch(next.id)
        .then((settled) => this.settleMove(run, settled, plan))
        .catch((error: unknown) => console.error(`[residents] could not settle the move of run ${run.id}:`, error))
        .finally(() => this.settlements.delete(settlement));
      this.settlements.add(settlement);
    } else {
      await this.settleMove(run, outcome, plan);
    }
    return outcome;
  }

  /**
   * Finish a move once its launch has an answer. Launched: end the replaced run, re-send the
   * unanswered message and complete the replaced task. Failed, or refused before it reserved:
   * resume the replaced run this move paused, so the resident keeps running where it was rather
   * than stopping until someone relaunches it. Idempotent: a replay settles the same way.
   */
  private async settleMove(run: ResidentRun, outcome: ResidentLaunchOutcome, plan: Parameters<ResidentFallback["move"]>[2]): Promise<void> {
    const next = "result" in outcome ? outcome.result.run : null;
    if (next?.launchState === "pending") return;
    if (next?.launchState !== "launched") {
      const replaced = getResidentRun(run.id)?.run;
      if (replaced && replaced.endedAt !== null && isSystemResident(replaced)) {
        // A system resident's run ended before its move launched: close its task, and its
        // supervisor launches it again. The message the move was carrying goes to that next run,
        // so the operator's question is not dropped with the task.
        if (plan.message) void this.handOnToNextRun(replaced, plan.message);
        const task = this.deps.registry.getTask(replaced.taskId);
        if (task && !isTerminalTask(task.status)) {
          await this.deps.completeTask(task.id, `Could not move to its ${plan.slot}; Mission Control starts it again.`).catch((error: unknown) => {
            console.error(`[residents] could not complete the replaced task ${task.id}:`, error);
          });
        }
        return;
      }
      if (!replaced || replaced.endedAt !== null) return;
      plan.restore?.();
      if (replaced.pauseReason !== plan.pauseReason) return;
      try {
        this.deps.resume(run.id);
      } catch (error) {
        // Resume refused it - its caps, most often. The run takes the pause a wake would have
        // given it for that reason, not the move's, which nothing would ever lift.
        const reason = error instanceof Error ? error.message : String(error);
        console.error(`[residents] could not resume run ${run.id} after its move did not launch: ${reason}`);
        try { this.deps.pause(run.id, reason); } catch {}
      }
      return;
    }
    this.deps.residents.endRun(run.id);
    if (plan.message && !this.requeued.has(next.id)) {
      this.requeued.add(next.id);
      void this.requeue(next.id, next.taskId, plan.message);
    }
    // The replaced session is done: its provider refused it, or the primary took over. Its
    // task closes so the board does not keep two cards for one resident.
    const task = this.deps.registry.getTask(run.taskId);
    if (task && !isTerminalTask(task.status)) {
      await this.deps.completeTask(task.id, plan.outcome(run)).catch((error: unknown) => {
        console.error(`[residents] could not complete the replaced task ${task.id}:`, error);
      });
    }
  }

  /**
   * Send a system resident's unanswered message to the next run its supervisor launches, once
   * that run has launched. Waits `SYSTEM_HANDOFF_WAIT_MS`; logs, and drops it, past that or at stop.
   */
  private async handOnToNextRun(ended: ResidentRun, text: string): Promise<void> {
    const next = await this.nextSystemRun(ended);
    if (!next) {
      console.error(`[residents] no run of ${ended.profileId} launched after its move did not; the unanswered message was not sent again`);
      return;
    }
    if (this.requeued.has(next.id)) return;
    this.requeued.add(next.id);
    await this.requeue(next.id, next.taskId, text);
  }

  private nextSystemRun(ended: ResidentRun): Promise<ResidentRun | null> {
    const live = (): ResidentRun | null => {
      const id = liveSystemResidentRunId(ended.profileId);
      if (!id || id === ended.id) return null;
      const run = getResidentRun(id)?.run;
      return run && run.endedAt === null && run.launchState === "launched" ? run : null;
    };
    const now = live();
    if (now) return Promise.resolve(now);
    if (this.stopped) return Promise.resolve(null);
    return new Promise((resolve) => {
      let unsubscribe = (): void => {};
      const finish = (run: ResidentRun | null): void => {
        clearTimeout(timer);
        unsubscribe();
        this.subscriptions = this.subscriptions.filter((entry) => entry !== cancel);
        resolve(run);
      };
      const cancel = (): void => finish(null);
      const timer = setTimeout(cancel, SYSTEM_HANDOFF_WAIT_MS);
      timer.unref?.();
      unsubscribe = this.deps.registry.subscribe((event) => {
        if (event.type !== "session_upsert" && event.type !== "task_upsert" && event.type !== "resident_run_upsert") return;
        const run = live();
        if (run) finish(run);
      });
      this.subscriptions.push(cancel);
    });
  }

  /** Send the message again once the new run's session exists. */
  private async requeue(runId: string, taskId: string, text: string): Promise<void> {
    const sessionId = await this.sessionFor(taskId);
    if (!sessionId) {
      this.requeued.delete(runId);
      console.error(`[residents] the fallback run's session never appeared; the unanswered message was not sent again`);
      return;
    }
    let refusal = "";
    for (let attempt = 0; attempt < RESIDENT_RESEND_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await delay(RESIDENT_RESEND_RETRY_MS);
      let retryable = false;
      try {
        const sent = this.deps.submit(sessionId, text);
        if (sent.ok) return;
        refusal = sent.error ?? "the session refused it";
        retryable = sent.retryable === true;
      } catch (error) {
        refusal = error instanceof Error ? error.message : String(error);
      }
      if (!retryable || this.stopped) break;
    }
    // Not delivered: not recorded as re-sent, and held as this run's unanswered message, so a
    // replay or the run's own exhausted turn can send it again.
    this.requeued.delete(runId);
    if (this.deps.registry.getSession(sessionId)) this.unanswered.set(sessionId, text);
    console.error(`[residents] could not send run ${runId}'s unanswered message again: ${refusal}`);
  }

  private sessionFor(taskId: string): Promise<string | null> {
    const bound = (): string | null => {
      const id = this.deps.registry.getTask(taskId)?.sessionId ?? null;
      return id && this.deps.registry.getSession(id) ? id : null;
    };
    const now = bound();
    if (now) return Promise.resolve(now);
    return new Promise((resolve) => {
      let unsubscribe = (): void => {};
      const timer = setTimeout(() => { unsubscribe(); resolve(null); }, REQUEUE_SESSION_WAIT_MS);
      timer.unref?.();
      unsubscribe = this.deps.registry.subscribe((event) => {
        if (event.type !== "session_upsert" && event.type !== "task_upsert") return;
        const id = bound();
        if (!id) return;
        clearTimeout(timer);
        unsubscribe();
        resolve(id);
      });
    });
  }

  // ---- the return ----

  /**
   * Whether a fallback run's primary can take it back: its harness is present and signed in, and
   * no stored usage window it used up is still to reset.
   */
  async primaryAvailableAgain(run: ResidentRun): Promise<boolean> {
    const agent = this.primaryAgent(run);
    if (!agent) return false;
    if ((await this.availability.usageBlockedUntil(agent, this.now(), run.usageExhaustedAt).catch(() => null)) !== null) return false;
    return (await residentHarnessUnavailable(agent, this.availability)) === null;
  }

  /**
   * At a scheduled wake of a fallback run, return it to its primary instead of waking it, when
   * the primary is available again. True when the run moved: the new run takes the wake. The
   * caller has already established an idle moment.
   */
  async returnAtWake(run: ResidentRun, stillIdle: () => boolean = () => true): Promise<boolean> {
    if (run.executionSlot !== "fallback" || this.stopped) return false;
    if (!(await this.primaryAvailableAgain(run)) || this.stopped) return false;
    // The availability probe awaited: a message or turn that arrived meanwhile has priority.
    if (!stillIdle()) return false;
    // Handled only when the return launched or is launching: a failed return resumed this run,
    // so the wake goes ahead on the fallback.
    const outcome = await this.relaunchOnPrimary(run.id, stillIdle);
    return outcome.ok;
  }

  /** The primary harness a fallback run's pinned revision names. */
  private primaryAgent(run: ResidentRun): ResidentAgent | null {
    return residentProfileRevision(run.profileId, run.profileRevision)?.execution.agent ?? null;
  }

  /**
   * Arm a return check for a fallback run that has no wake to return at: its loop is off, or no
   * wake is scheduled. A run with a wake returns at that wake (`returnAtWake`); an operator's
   * pause holds the return until Resume brings its wakes back.
   */
  private armReturnCheck(runId: string): void {
    void this.armReturnCheckAsync(runId).catch((error: unknown) => {
      console.error(`[residents] could not arm the return check for run ${runId}:`, error);
    });
  }

  private async armReturnCheckAsync(runId: string): Promise<void> {
    if (this.stopped) return;
    const run = getResidentRun(runId)?.run;
    if (!run || run.executionSlot !== "fallback" || run.endedAt !== null || run.launchState !== "launched") {
      this.disarmReturnCheck(runId);
      return;
    }
    if (!this.needsArmedReturn(run)) { this.disarmReturnCheck(runId); return; }
    if (this.returnTimers.has(runId)) return;
    const agent = this.primaryAgent(run);
    const blocked = agent ? await this.availability.usageBlockedUntil(agent, this.now(), run.usageExhaustedAt).catch(() => null) : null;
    // Armed after the await: another arming may have won, or the manager stopped.
    if (this.stopped || this.returnTimers.has(runId)) return;
    const now = this.now();
    const at = blocked ?? now + RESIDENT_RETURN_CHECK_INTERVAL_MS;
    const timer = setTimeout(() => {
      this.returnTimers.delete(runId);
      void this.returnCheck(runId);
    }, Math.max(0, Math.min(2_147_483_647, at - now)));
    timer.unref?.();
    this.returnTimers.set(runId, timer);
  }

  private needsArmedReturn(run: ResidentRun): boolean {
    if (run.loopState === "paused") return false;
    return !residentLoops(run.settings.loop) || run.nextWakeAt === null;
  }

  private disarmReturnCheck(runId: string): void {
    clearTimeout(this.returnTimers.get(runId));
    this.returnTimers.delete(runId);
    this.returnDue.delete(runId);
  }

  /**
   * One armed return check: relaunch on the primary at an idle moment when it is back, wait for
   * the next idle observation when the run is busy, and otherwise re-arm.
   */
  async returnCheck(runId: string): Promise<void> {
    if (this.stopped) return;
    const run = getResidentRun(runId)?.run;
    if (!run || run.executionSlot !== "fallback" || run.endedAt !== null || run.launchState !== "launched") {
      this.disarmReturnCheck(runId);
      return;
    }
    if (run.loopState === "paused") { this.disarmReturnCheck(runId); return; }
    try {
      if (await this.primaryAvailableAgain(run)) {
        // The probe awaited: a stop that began meanwhile launches nothing.
        if (this.stopped) return;
        const session = this.sessionOf(run);
        if (!session || !idle(session)) {
          this.returnDue.add(runId);
          return;
        }
        this.returnDue.delete(runId);
        // A return's opening turn counts against the caps, as a wake's does: a capped chain stays
        // put. A capped, refused or failed return emits nothing that would arm the next check:
        // it is armed below.
        const capped = residentGuardrail(run, this.now());
        if (!capped && (await this.relaunchOnPrimary(runId)).ok) return;
      }
    } catch (error) {
      console.error(`[residents] the return check for run ${runId} failed:`, error);
    }
    this.returnDue.delete(runId);
    this.armReturnCheck(runId);
  }

  private sessionOf(run: ResidentRun): Session | undefined {
    const id = this.deps.registry.getTask(run.taskId)?.sessionId;
    return id ? this.deps.registry.getSession(id) : undefined;
  }
}

/** No turn in progress, no queued human message and nothing waiting on the operator. */
function idle(session: Session): boolean {
  return session.state === "idle" && !session.workCycle?.active && session.pendingTurns.length === 0
    && !session.pause && reportBucket(session) !== "needs-you";
}
