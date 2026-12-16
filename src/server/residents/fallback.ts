// A resident's model fallback: the second harness, model and effort a run moves to when its
// primary is unavailable at launch or out of usage mid-run, and the return to the primary.
//
// Behind the `resident-model-fallback` flag, on by default. A move never changes a run: it ends the run and
// launches another through `ResidentManager.launch`, the one launch path, pinned to the same
// profile revision. A conversation cannot move between harnesses, so the new run always starts
// a new conversation. See `docs/residents.md#model-fallback`.

import { setTimeout as delay } from "node:timers/promises";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import type { ExecutableId } from "@shared/executables.ts";
import { RESIDENT_MODEL_FALLBACK_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  RESIDENT_FALLBACK_PAUSE_REASON,
  RESIDENT_RETURN_PAUSE_REASON,
  isSystemResident,
  residentFallbackFor,
  residentLoops,
  type LaunchResident,
  type ResidentAgent,
  type ResidentExecutionSlot,
  type ResidentProfileRevision,
  type ResidentRun,
} from "@shared/residents.ts";
import { taskHasRepository } from "@shared/task.ts";
import { daemonAuthorOf } from "../pending-turns.ts";
import { listPendingTurns, loadPendingReviews } from "../db.ts";
import { dispatchPermissionMode } from "../dispatcher.ts";
import type { PermissionMode, ServerEvent, Session, Task } from "@shared/types.ts";
import { awaitsOperator } from "@shared/session.ts";
import { locateExecutable } from "../executables/locator.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import type { SdkSpec } from "../harness/types.ts";
import { harnessFor } from "../harness/index.ts";
import { harnessUsageBlockedUntil } from "../harness/usage-windows.ts";
import type { DriverTurnDone, TurnDelivered } from "../registry.ts";
import { residentGuardrail, residentTurnOrigin } from "./loop-store.ts";
import {
  getResidentRun,
  listOpenResidentRuns,
  residentMove,
  reconcileMoveMessage,
  consumeMoveMessage,
  returnedResidentMessage,
  retainedResidentTurn,
  recoverEndedMoveMessages,
  retireResidentMessage,
  bindExhaustedTurn,
  holdLateMoveMessage,
  holdResidentMessage,
  type ResidentMove,
  residentProfileRevision,
  residentRunForTask,
  residentMoveAttempt,
  residentRunIdentityByRequest,
} from "./store.ts";
import type { ResidentLaunchOutcome, ResidentManager } from "./manager.ts";

/** How often a fallback run with no wake and no stored reset asks whether its primary is back. */
export const RESIDENT_RETURN_CHECK_INTERVAL_MS = 3_600_000;
/** How long a relaunch waits for the new run's session before giving up on re-sending a message. */
const REQUEUE_SESSION_WAIT_MS = 120_000;
/** The executable Setup's presence row resolves for each resident harness. */
const RESIDENT_EXECUTABLE = {
  claude: "claude",
  codex: "codex",
  gemini: "agy",
} as const satisfies Record<ResidentAgent, ExecutableId>;

/**
 * Whether a harness can run a resident right now, beyond what the profile says. The daemon passes
 * the real probes; a test passes its own, so it never runs `claude auth status` on the machine.
 */
export interface ResidentHarnessAvailability {
  verifyResidentWorkspace?(agent: ResidentAgent, input: Parameters<NonNullable<SdkSpec["verifyResidentWorkspace"]>>[0]): Promise<boolean>;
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
  verifyResidentWorkspace: async (agent, input) => (await harnessFor(agent).sdk?.verifyResidentWorkspace?.(input)) === true,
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
  move?: ResidentMove;
}

/** Both SDKs must enforce the same workspace and review boundary. A harness's
 * auto-dispatch preference by itself promises neither a sandbox nor review. */
export function residentPermissionProblem(
  agent: ResidentAgent,
  mode: PermissionMode | null = dispatchPermissionMode(agent),
): string | null {
  const supported = harnessFor(agent).permissionModes?.residentWorkspaceMode;
  const label = AGENT_IDENTITY[agent].label;
  if (!supported) return `${label} cannot enforce automatic review and a workspace command sandbox together. Choose a fallback with both capabilities.`;
  if (mode !== supported || dispatchPermissionMode(agent) !== supported) {
    return `Cannot move with ${label} permission mode ${mode ?? "unknown"}. Enable auto mode on dispatch and restore ${supported} before moving.`;
  }
  return null;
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
 * Why no harness can start a run of these settings right now, or null when one can. It reads the
 * launch's own choice (`launchChoice`, behind `residentLaunchExecution`) and checks the harness of
 * the execution a launch would take, so the answer never drifts from what a launch would do: the
 * primary, or while `fallbackEnabled` its `harness-unavailable` fallback when the primary cannot
 * start. Asked before anything is reserved, so a resident that cannot run is not launched only to
 * fail. Never throws.
 */
export async function residentHarnessesUnavailable(
  settings: Pick<ResidentProfileRevision, "execution">,
  availability: ResidentHarnessAvailability,
  fallbackEnabled: boolean,
): Promise<string | null> {
  const { execution, primaryProblem } = await launchChoice(settings, availability, fallbackEnabled);
  const fallback = execution.slot === "fallback" ? settings.execution.fallback : undefined;
  if (fallback) {
    const problem = await residentHarnessUnavailable(fallback.agent, availability);
    return problem ? `${execution.reason}, and its fallback ${problem}` : null;
  }
  // The choice already found the primary ready when it weighed the fallback.
  if (primaryProblem !== undefined) return null;
  return residentHarnessUnavailable(settings.execution.agent, availability);
}

/**
 * Which execution a launch of these settings takes. The primary, unless the flag is on, the
 * profile's fallback answers `harness-unavailable`, and the primary harness is missing or
 * signed out.
 */
export async function residentLaunchExecution(
  settings: Pick<ResidentProfileRevision, "execution">,
  availability: ResidentHarnessAvailability,
  enabled: boolean = featureEnabled(RESIDENT_MODEL_FALLBACK_FLAG_ID),
): Promise<ResidentLaunchExecution> {
  return (await launchChoice(settings, availability, enabled)).execution;
}

/**
 * The one rule for which execution a launch takes, with the primary's check when the rule had to
 * ask it (`undefined` when it did not), so a caller that also needs the primary's state does not
 * ask twice.
 */
async function launchChoice(
  settings: Pick<ResidentProfileRevision, "execution">,
  availability: ResidentHarnessAvailability,
  enabled: boolean,
): Promise<{ execution: ResidentLaunchExecution; primaryProblem: string | null | undefined }> {
  if (!enabled || !residentFallbackFor(settings.execution, "harness-unavailable")) {
    return { execution: PRIMARY, primaryProblem: undefined };
  }
  const reason = await residentHarnessUnavailable(settings.execution.agent, availability);
  return { execution: reason ? { slot: "fallback", reason } : PRIMARY, primaryProblem: reason };
}

/** The launch-path surface this module drives. */
export interface ResidentFallbackLauncher {
  launch(profileId: string, input: LaunchResident, options?: { execution?: ResidentLaunchExecution; systemLaunch?: boolean }): Promise<ResidentLaunchOutcome>;
  /** Why the launch path would refuse this launch before reserving anything. See `ResidentManager.launchProblem`. */
  launchProblem(profileId: string, execution: ResidentLaunchExecution, additionalRepoCount: number): string | null;
  /** The launch's answer once it has settled. See `ResidentManager.settledLaunch`. */
  settledLaunch(runId: string): Promise<ResidentLaunchOutcome>;
  reportFallbackProblem: ResidentManager["reportFallbackProblem"];
  refreshMovePermissions: ResidentManager["refreshMovePermissions"];
  movePermissionProblem: ResidentManager["movePermissionProblem"];
  moveAuthority: ResidentManager["moveAuthority"];
  moveGrant: ResidentManager["moveGrant"];
  endRun: ResidentManager["endRun"];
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
  submit(sessionId: string, text: string, joinQueue: () => void, runId: string): { ok: boolean; retryable?: boolean; error?: string };
  completeTask(taskId: string, outcome: string, sessionId: string, join: Exclude<ReturnType<ResidentManager["moveGrant"]>, string | null>): Promise<unknown>;
  availability?: ResidentHarnessAvailability;
  enabled?: () => boolean;
  now?: () => number;
}

const REPLACEMENT_FAILED = "The replacement could not start. Check the failed launch and daemon log before retrying.";

type RelaunchOutcome = ResidentLaunchOutcome | { ok: false; refused: string };

function moveFailureReason(outcome: Extract<RelaunchOutcome, { ok: false }>): string {
  return "refused" in outcome ? outcome.refused : "error" in outcome ? outcome.error : outcome.result.error;
}

/**
 * The fallback's daemon half: it watches resident sessions' turns, moves a run whose primary ran
 * out of usage to its fallback, and moves a fallback run back once its primary is available again.
 */
/** How long after an exhausted turn its late-recorded message still counts as that turn's. */
const RESIDENT_LATE_DELIVERY_MS = 60_000;
/** How many times, and how far apart, a refused automatic re-send is tried while it may clear. */
const RESIDENT_RESEND_ATTEMPTS = 3;
const RESIDENT_RESEND_RETRY_MS = 1_000;
/** The outbox may recover without a session event or a daemon restart. */
const OUTBOX_RECOVERY_MS = 60_000;

export class ResidentFallback {
  private readonly availability: ResidentHarnessAvailability;
  private readonly enabled: () => boolean;
  private readonly now: () => number;
  private subscriptions: Array<() => void> = [];
  private stopped = true;
  /**
   * The operator's last unanswered message. A move saves it on the source
   * before the first asynchronous check, then on the replacement reservation.
   */
  private readonly unanswered = new Map<string, string>();
  // A quick turn can end before send resolves. Only the row already being
  // sent in this work episode can supply that turn's missing text.
  private readonly exhaustedBeforeDelivery = new Map<string, {
    runId: string; turnId: string; at: number;
    source: Pick<ResidentMove, "sessionId" | "conversation" | "cwd" | "sourceEpisode">;
  }>();
  /**
   * Each resident session's deliveries and turn ends, counted. A message held back for a move is
   * restored to `unanswered` only while this has not moved: a newer message, or a turn that
   * answered, supersedes it.
   */
  private readonly turnSeq = new Map<string, number>();
  /** Settlements of moves whose launch answered pending, drained by `stop`. */
  private readonly settlements = new Set<Promise<void>>();
  /** Relaunches in flight, by source run, so a second trigger joins the first. */
  private readonly inFlight = new Map<string, Promise<RelaunchOutcome>>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  /** A live retry and its timer never compete for the same durable handoff. */
  private readonly requeueing = new Set<string>();
  private readonly outboxTimers = new Map<string, NodeJS.Timeout>();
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
      const task = this.deps.registry.getSession(event.sessionId)?.task;
      if (task?.kind !== "resident") return;
      const owner = residentRunForTask(task.id)?.run;
      const confirmed = owner && returnedResidentMessage(owner.id);
      if (owner && retainedResidentTurn(owner.id, event.turnId)) return;
      if (owner && confirmed?.turnId === event.turnId) {
        if (!this.matchesSource(owner, confirmed)) return;
        this.exhaustedBeforeDelivery.delete(event.sessionId);
        this.advance(event.sessionId);
        this.restoreReturnedMessage(owner);
        return;
      }
      this.retireMessage(event.sessionId, "human");
      const seq = this.advance(event.sessionId);
      const late = this.exhaustedBeforeDelivery.get(event.sessionId);
      this.exhaustedBeforeDelivery.delete(event.sessionId);
      const run = late && getResidentRun(late.runId)?.run;
      if (late && run && late.turnId === event.turnId && this.now() - late.at <= RESIDENT_LATE_DELIVERY_MS
        && this.matchesSource(run, late.source)) {
        this.holdForMove(late.runId, event.sessionId, event.humanText, seq);
        return;
      }
      this.unanswered.set(event.sessionId, event.humanText);
    }));
    this.subscriptions.push(this.deps.registry.onDriverTurnDone((event) => this.turnDone(event)));
    this.subscriptions.push(this.deps.registry.subscribe((event) => {
      if (event.type === "resident_run_upsert") this.armReturnCheck(event.run.id);
      else if (event.type === "resident_run_remove") {
        this.disarmReturnCheck(event.id);
        this.cancelOutboxRetry(event.id);
      }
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
    recoverEndedMoveMessages();
    for (const { run } of listOpenResidentRuns()) {
      if (run.launchState !== "launched") continue;
      this.restoreReturnedMessage(run);
      const move = reconcileMoveMessage(run.id, this.sessionOf(run));
      if (move && !move.settled) {
        this.retireInterruptedMove(run, move);
        continue;
      }
      if (move?.message && !move.retained) {
        void this.requeue(run.id, run.taskId, move.message);
        continue;
      }
      // A move the last daemon paused this run for and never finished: replay it, which ends
      // this run if its replacement launched and resumes it if that launch failed.
      if (run.pauseReason === RESIDENT_FALLBACK_PAUSE_REASON || run.pauseReason === RESIDENT_RETURN_PAUSE_REASON) {
        this.finishInterruptedMove(run);
        continue;
      }
      if (run.executionSlot === "fallback") void this.returnCheck(run.id);
    }
  }

  private retireMessage(sessionId: string, reason: "human" | "answer"): void {
    const session = this.deps.registry.getSession(sessionId);
    if (session?.task?.kind !== "resident") return;
    const run = residentRunForTask(session.task.id)?.run;
    if (!run || run.endedAt !== null) return;
    // A scheduled wake can finish while the primary is unavailable. It did
    // not answer the operator's exhausted turn, which still belongs on return.
    if (reason === "answer" && residentTurnOrigin(run.id) === "wake") return;
    if (reason === "answer" && run.fallbackProblem) this.deps.residents.reportFallbackProblem(run.id, null);
    retireResidentMessage(run.id, reason, {
      sessionId, conversation: session.agentSessionId, cwd: session.cwd,
      sourceEpisode: this.deps.residents.moveAuthority(sessionId).sourceEpisode,
    });
  }

  private matchesSource(run: ResidentRun, held: Pick<ResidentMove, "sessionId" | "conversation" | "cwd" | "sourceEpisode">): boolean {
    const session = this.sessionOf(run);
    return session?.id === held.sessionId && session.task?.id === run.taskId
      && session.agentSessionId === held.conversation && session.cwd === held.cwd
      && this.deps.residents.moveAuthority(session.id).sourceEpisode === held.sourceEpisode;
  }

  private restoreReturnedMessage(run: ResidentRun): void {
    const held = returnedResidentMessage(run.id);
    if (!held || !this.matchesSource(run, held)) return;
    // Already in this conversation. Never enqueue a second copy on restart.
    this.unanswered.set(held.sessionId, held.message);
  }

  private finishInterruptedMove(run: ResidentRun): void {
    const toFallback = run.pauseReason === RESIDENT_FALLBACK_PAUSE_REASON;
    const identity = residentRunIdentityByRequest(residentMoveAttempt(run.id, toFallback ? "fallback" : "primary"));
    const saved = identity && residentMove(identity.id);
    // A pre-upgrade reservation has a request key but no verified handoff.
    // Release only our pause, just as for a crash before reservation.
    if (!identity || saved?.sourceId !== run.id) {
      this.resumeAfterMove(run);
      return;
    }
    const reason = getResidentRun(identity.id)?.run.fallbackReason ?? residentUsageLimitReason(run.settings.execution.agent);
    const move = toFallback ? this.relaunchOnFallback(run.id, reason, saved.message) : this.relaunchOnPrimary(run.id);
    void move.catch((error: unknown) => console.error(`[residents] could not finish the interrupted move of run ${run.id}:`, error));
  }

  private resumeAfterMove(run: ResidentRun): void {
    const stillPaused = () => {
      const current = getResidentRun(run.id)?.run;
      return current?.endedAt === null && current.loopState === "paused" && current.pauseReason === run.pauseReason;
    };
    if (!stillPaused()) return;
    try {
      this.deps.resume(run.id);
    } catch (error) {
      // Keep the actual guardrail or operator-input reason visible after the move ends.
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[residents] could not resume run ${run.id} after an unsuccessful move: ${reason}`);
      if (stillPaused()) this.deps.pause(run.id, reason);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    for (const id of this.outboxTimers.keys()) this.cancelOutboxRetry(id);
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
    for (const id of Array.from(this.returnTimers.keys())) this.disarmReturnCheck(id);
    this.returnDue.clear();
    await Promise.allSettled(this.inFlight.values());
    await Promise.allSettled(this.settlements.values());
  }

  // ---- the mid-run trigger ----

  private turnDone(event: DriverTurnDone): void {
    // A turn that failed for no reason the fallback acts on ends like any other here.
    if (!event.failure || event.failure.kind === "failed") {
      if (this.turnSeq.has(event.sessionId)) this.advance(event.sessionId);
      this.exhaustedBeforeDelivery.delete(event.sessionId);
      this.retireMessage(event.sessionId, "answer");
      this.unanswered.delete(event.sessionId);
      return;
    }
    // Capacity retries continue the unanswered turn on the same session.
    if (event.failure.kind !== "exhausted") return;
    const session = this.deps.registry.getSession(event.sessionId);
    const run = session?.task?.kind === "resident" ? residentRunForTask(session.task.id)?.run : undefined;
    if (!session || !run || run.endedAt !== null || run.launchState !== "launched") return;
    if (run.executionSlot === "primary" && (!this.enabled() || !residentFallbackFor(run.settings.execution, "provider-exhausted"))) return;
    const moving = this.inFlight.has(run.id) || run.pauseReason === RESIDENT_FALLBACK_PAUSE_REASON;
    const sending = session.pendingTurns.find(turn => turn.state === "sending");
    // Ignore duplicate exhaustion, but a new send may still await delivery confirmation.
    if (run.executionSlot === "primary" && moving && !this.unanswered.has(event.sessionId) && !sending) return;
    const seq = this.turnSeq.has(event.sessionId) ? this.advance(event.sessionId) : 0;
    // A retry must not relabel a previous episode's saved text as current.
    const held = returnedResidentMessage(run.id);
    if (held && !this.matchesSource(run, held)) this.unanswered.delete(event.sessionId);
    const unanswered = this.unanswered.get(event.sessionId);
    const source = {
      sessionId: session.id, conversation: session.agentSessionId, cwd: session.cwd,
      sourceEpisode: this.deps.residents.moveAuthority(session.id).sourceEpisode,
    };
    this.exhaustedBeforeDelivery.delete(event.sessionId);
    if (unanswered === undefined && sending && !daemonAuthorOf(sending) && source.sourceEpisode && source.conversation) {
      // Persisted claims are resolved only by the outbox transaction. A
      // re-claim can reuse the same turn id without inheriting exhaustion.
      if (!bindExhaustedTurn(run.id, source, sending)) {
        this.exhaustedBeforeDelivery.set(event.sessionId, { runId: run.id, turnId: sending.id, at: this.now(), source });
      }
    }
    if (run.executionSlot === "fallback" || moving) {
      // Joining an existing launch skips reservation. Give the new turn to
      // its verified handoff, or keep it on the source until one exists.
      if (unanswered !== undefined) {
        this.holdForMove(run.id, event.sessionId, unanswered, seq);
        if (run.executionSlot === "primary") this.unanswered.delete(event.sessionId);
      }
      return;
    }
    const requestId = residentMoveAttempt(run.id, "fallback", run.loopState !== "paused");
    const launch = this.fallbackAttempt(run.id, requestId, residentUsageLimitReason(run.settings.execution.agent), unanswered, this.now());
    this.unanswered.delete(event.sessionId);
    const refused = (problem: string) => {
      if (this.exhaustedBeforeDelivery.get(event.sessionId)?.runId === run.id) {
        this.exhaustedBeforeDelivery.delete(event.sessionId);
      }
      if (!this.matchesSource(run, source)) return;
      if (unanswered !== undefined) this.restoreUnanswered(event.sessionId, unanswered, seq);
      this.reportCurrentRefusal(run.id, event.sessionId, seq, problem);
    };
    const message = `[residents] could not move ${JSON.stringify(run.settings.identity.name)} (run ${run.id}) to its fallback:`;
    void launch.then((outcome) => {
      if (outcome.ok) return;
      console.error(`${message} ${moveFailureReason(outcome)}`);
      // Dispatch errors can include subprocess output. Only forward our
      // own refusal messages to the live summary.
      refused("refused" in outcome ? outcome.refused : REPLACEMENT_FAILED);
    }, (error: unknown) => {
      console.error(message, error);
      refused("The handoff failed. Check the daemon log before retrying.");
    }).catch(error => console.error("[residents] could not record the fallback refusal:", error));
  }

  // A later answer retires the request even while a replacement starts or
  // checks permissions. A newer exhausted request can still be returned to us.
  private reportCurrentRefusal(runId: string, sessionId: string, seq: number, problem: string): void {
    if ((this.turnSeq.get(sessionId) ?? 0) === seq || returnedResidentMessage(runId)) {
      this.deps.residents.reportFallbackProblem(runId, problem);
    }
  }

  /**
   * End a primary run and launch its pinned revision on the fallback, then send the operator's
   * unanswered message again on the new conversation. Replay and recovery always
   * use the current attempt. Only a later exhaustion can advance past a failure.
   *
   * `exhaustedAt` is when the primary reported its usage limit, when that is why it moves. The new
   * run keeps it, and its return waits until a usage reading newer than it says the window reset.
   */
  relaunchOnFallback(runId: string, reason: string, unansweredMessage?: string, exhaustedAt?: number): Promise<RelaunchOutcome> {
    return this.fallbackAttempt(runId, residentMoveAttempt(runId, "fallback"), reason, unansweredMessage, exhaustedAt);
  }

  private fallbackAttempt(runId: string, requestId: string, reason: string, unansweredMessage?: string, exhaustedAt?: number): Promise<RelaunchOutcome> {
    // Where the held-back message goes back if this move does not launch, read now, before
    // anything awaits, so a newer delivery or answer in the meantime supersedes it.
    const stored = getResidentRun(runId)?.run;
    const sessionId = stored ? this.deps.registry.getTask(stored.taskId)?.sessionId ?? null : null;
    const seq = sessionId ? this.turnSeq.get(sessionId) ?? 0 : 0;
    return this.move(runId, requestId, {
      slot: "fallback",
      reason,
      exhaustedAt,
      reportRefusal: (primary, problem) => {
        if (sessionId) this.reportCurrentRefusal(primary.id, sessionId, seq, problem);
      },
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
        if (sessionId && unansweredMessage !== undefined && (this.turnSeq.get(sessionId) ?? 0) !== seq) {
          return "The original conversation advanced while checking the fallback.";
        }
        const current = getResidentRun(runId)?.run;
        return current ? residentGuardrail(current, this.now()) : null;
      },
      outcome: () => `Moved to its fallback: ${reason}.`,
    });
  }

  /** The exhausted text can arrive before, during or after either launch. */
  private holdForMove(runId: string, sessionId: string, text: string, seq: number): void {
    void this.saveOrRequeue(runId, sessionId, text, seq).catch((error: unknown) => {
      console.error(`[residents] could not preserve the message of run ${runId}'s exhausted turn:`, error);
    });
  }

  private async saveOrRequeue(runId: string, sessionId: string, text: string, seq: number): Promise<void> {
    const source = getResidentRun(runId)?.run;
    if (!source) return;
    const requestId = residentMoveAttempt(runId, source.executionSlot === "fallback" ? "primary" : "fallback");
    const reserved = residentRunIdentityByRequest(requestId);
    const move = reserved && residentMove(reserved.id);
    if (reserved && move?.sourceId === runId && move.sessionId === sessionId && this.matchesSource(source, move)
      && holdLateMoveMessage(reserved.id, text)) {
      if (move.settled) {
        await this.requeue(reserved.id, reserved.taskId, text);
      }
      return;
    }
    const session = this.sessionOf(source);
    if (!session || session.id !== sessionId || source.endedAt !== null) return;
    holdResidentMessage(runId, {
      sessionId, conversation: session.agentSessionId, cwd: session.cwd, message: text,
      sourceEpisode: this.deps.residents.moveAuthority(sessionId).sourceEpisode,
    });
    await this.inFlight.get(runId)?.catch(() => null);
    // A successful reservation took the saved message and settlement owns delivery.
    const held = returnedResidentMessage(runId);
    if (held?.message === text && this.matchesSource(source, held)) this.restoreUnanswered(sessionId, text, seq);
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
   * Start or replay the current return. Only an eligible wake or check advances past failure.
   * A return only leaves an idle run: `stillIdle` and the run's own session are asked again after
   * the availability probe, just before the run is paused.
   */
  relaunchOnPrimary(runId: string, stillIdle: () => boolean = () => true): Promise<RelaunchOutcome> {
    return this.returnAttempt(runId, residentMoveAttempt(runId, "primary"), stillIdle);
  }

  private returnAttempt(runId: string, requestId: string, stillIdle: () => boolean,
    authority?: ReturnType<ResidentManager["moveAuthority"]>): Promise<RelaunchOutcome> {
    return this.move(runId, requestId, {
      slot: "primary",
      authority,
      reason: null,
      ready: () => {
        const current = getResidentRun(runId)?.run;
        if (this.stopped) return "Mission Control is stopping.";
        if (current?.loopState === "paused") return "The run was paused while its return was checked.";
        const capped = current && residentGuardrail(current, this.now());
        if (capped) return capped;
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
    authority?: ReturnType<ResidentManager["moveAuthority"]>;
    reason: string | null;
    exhaustedAt?: number;
    /** Asked after the availability probe, just before the pause: why the move must not go ahead. */
    ready?: () => string | null;
    /** Put the held-back message back when the move does not launch. */
    restore?: () => void;
    /** Only a move away from an exhausted primary publishes a blocked notice. */
    reportRefusal?: (primary: ResidentRun, problem: string) => void;
    pauseReason: string;
    message?: string;
    eligible(run: ResidentRun): string | null;
    outcome(run: ResidentRun): string;
  }): Promise<RelaunchOutcome> {
    const active = this.inFlight.get(runId);
    if (active) return active;
    const operation = this.moveUnguarded(runId, requestId, plan).finally(() => this.inFlight.delete(runId));
    this.inFlight.set(runId, operation);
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
    const origin = this.sessionOf(run);
    const execution: ResidentLaunchExecution = {
      ...(origin && { move: {
        sourceId: run.id, sessionId: origin.id, conversation: origin.agentSessionId, cwd: origin.cwd,
        message: plan.message, ...(plan.authority ?? this.deps.residents.moveAuthority(origin.id)),
      } }),
      slot: plan.slot,
      reason: plan.reason,
      revision: run.profileRevision,
      ...(plan.exhaustedAt !== undefined && { exhaustedAt: plan.exhaustedAt }),
    };
    const known = residentRunIdentityByRequest(requestId);
    if (known && residentMove(known.id)?.sourceId !== run.id) {
      return { ok: false, refused: "Unverified replacement request. Relaunch the resident from its profile." };
    }
    // A delayed probe can replay a failed attempt while a newer move owns
    // the pause. Only startup recovery of the current reservation may resume it.
    if (known?.launchState === "failed"
      && (run.pauseReason !== plan.pauseReason || requestId !== residentMoveAttempt(runId, plan.slot))) {
      return this.deps.residents.settledLaunch(known.id);
    }
    if (!known) {
      if (run.endedAt !== null || run.launchState !== "launched") return { ok: false, refused: "The run has already ended." };
      if (!task) return { ok: false, refused: "The run's task is unavailable." };
      const prior = reconcileMoveMessage(run.id, origin);
      if (prior && (!prior.settled || (prior.message && !prior.retained))) {
        // Recover first. Even successful acceptance creates pending work on
        // this session, so only a later idle check may replace it.
        if (prior.settled && prior.message) await this.requeue(run.id, run.taskId, prior.message);
        return { ok: false, refused: "The previous handoff is still pending." };
      }
      if (!origin || origin.task?.id !== task.id || task.status !== "running") return { ok: false, refused: "The original session is unavailable." };
      if (execution.move && plan.message !== undefined && plan.slot === "fallback" && run.executionSlot === "primary") {
        holdResidentMessage(run.id, { ...execution.move, message: plan.message });
      }
      const refresh = !system && this.deps.residents.refreshMovePermissions(origin.id);
      const permissions = (refresh ? await refresh : null) ?? this.deps.residents.movePermissionProblem(run, origin);
      if (permissions) return { ok: false, refused: permissions };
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
      const live = this.sessionOf(current);
      if (!live || !execution.move || !this.matchesSource(current, execution.move)
        || live.permissionMode !== origin.permissionMode || current.pauseReason !== run.pauseReason) {
        return { ok: false, refused: "The resident changed while checking the replacement." };
      }
      const changed = this.deps.residents.movePermissionProblem(current, live);
      if (changed) return { ok: false, refused: changed };
      const unready = plan.ready?.();
      if (unready) return { ok: false, refused: unready };
      // The replaced run stops waking at once, before the launch awaits. It ends only once its
      // replacement has launched; a launch that fails resumes it (`settleMove`).
      if (!residentRunIdentityByRequest(requestId)) {
        this.deps.pause(run.id, plan.pauseReason);
      }
    }
    let outcome: ResidentLaunchOutcome;
    try {
      // A system resident launches only through the supervisor's path; a move is that path's.
      outcome = known ? await this.deps.residents.settledLaunch(known.id)
        : await this.deps.residents.launch(run.profileId, request, { execution, ...(system ? { systemLaunch: true } : {}) });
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
        .then(async (settled) => { await this.settleMove(run, settled, plan); })
        .catch((error: unknown) => console.error(`[residents] could not settle the move of run ${run.id}:`, error))
        .finally(() => this.settlements.delete(settlement));
      this.settlements.add(settlement);
    } else {
      const refusal = await this.settleMove(run, outcome, plan);
      if (refusal) return { ok: false, refused: refusal };
      if (next?.launchState === "launched" && !residentMove(next.id)?.settled && getResidentRun(next.id)?.run.endedAt != null) {
        return { ok: false, refused: "The replacement could no longer take over. The original resident kept its conversation." };
      }
    }
    return outcome;
  }

  /**
   * Finish a move once its launch has an answer. Launched: end the replaced run, re-send the
   * unanswered message and complete the replaced task. Failed, or refused before it reserved:
   * resume the replaced run this move paused, so the resident keeps running where it was rather
   * than stopping until someone relaunches it. Idempotent: a replay settles the same way.
   */
  private async settleMove(run: ResidentRun, outcome: ResidentLaunchOutcome, plan: Parameters<ResidentFallback["move"]>[2]): Promise<string | void> {
    const next = "result" in outcome ? outcome.result.run : null;
    if (next?.launchState === "pending") return;
    if (next?.launchState !== "launched") {
      const replaced = getResidentRun(run.id)?.run;
      if (!replaced || replaced.endedAt !== null) return;
      if (next) {
        if (next.launchRequestId !== residentMoveAttempt(run.id, plan.slot)
          || residentMove(next.id)?.sourceId !== replaced.id) return;
        // Failure already returned the bound text, independently of pause ownership.
        this.restoreReturnedMessage(replaced);
      } else {
        plan.restore?.();
      }
      if (replaced.pauseReason === plan.pauseReason) this.resumeAfterMove(replaced);
      plan.reportRefusal?.(replaced, REPLACEMENT_FAILED);
      return;
    }
    // An operator decision during startup may have changed tool rules.
    // Refresh before re-reading both identities, pending input and the grant.
    const pending = residentMove(next.id);
    let policyError: string | null | undefined;
    if (!isSystemResident(run) && pending?.sourceId === run.id && !pending.settled && pending.targetSession) {
      const checks = [pending.sessionId, pending.targetSession].map(id => this.deps.residents.refreshMovePermissions(id));
      if (checks.some(Boolean)) policyError = (await Promise.all(checks)).find(Boolean);
    }
    const source = getResidentRun(run.id)?.run;
    const target = getResidentRun(next.id)?.run;
    const move = residentMove(next.id);
    if (target && move?.sourceId === run.id) {
      const interrupted = this.retireInterruptedMove(target, move);
      if (interrupted) return interrupted;
    }
    if (!source || source.endedAt !== null || source.pauseReason !== plan.pauseReason || !target
      || !move || move.sourceId !== source.id || move.settled || target.profileId !== source.profileId
      || target.profileRevision !== source.profileRevision || target.executionSlot !== plan.slot) return;
    // A stale settlement must not cancel the retry that now owns the pause.
    if (target.launchRequestId !== residentMoveAttempt(source.id, plan.slot)) return;
    const replacement = this.deps.registry.getTask(target.taskId);
    const to = this.sessionOf(target);
    const from = this.sessionOf(source);
    const sameSource = this.matchesSource(source, move);
    // A changed conversation is no longer ours to close. End only the attempted
    // residency. The durable end precedes resume so startup can finish a crash here.
    const abandon = (reason: string) => {
      clearTimeout(this.retries.get(source.id));
      this.retries.delete(source.id);
      this.deps.residents.endRun(target.id);
      if (sameSource) this.restoreReturnedMessage(source);
      console.error(`[residents] cancelled handoff of ${source.id}: ${reason}`);
      this.resumeAfterMove(source);
      if (sameSource) plan.reportRefusal?.(source, reason);
      return reason;
    };
    if (target.endedAt !== null || replacement?.status !== "running" || to?.state === "exited" || to?.state === "stopping") {
      return abandon("The replacement stopped before taking over.");
    }
    if ((from && !sameSource) || (to && (to.id !== move.targetSession || to.task?.id !== target.taskId || to.id === move.sessionId))) {
      return abandon("A session changed identity during launch.");
    }
    // Wait out a late turn, operator review or SDK identity bind. The paused source is
    // durable until completion commits, so startup can retry the very same reservation.
    const retry = () => {
      if (this.stopped || this.retries.has(source.id)) return;
      const timer = setTimeout(() => {
        this.retries.delete(source.id);
        void this.settleMove(source, outcome, plan).catch(error => console.error("[residents] handoff retry failed", error));
      }, 1000);
      timer.unref();
      this.retries.set(source.id, timer);
    };
    if (!from || !to || !idle(from) || from.pendingReviews || from.openQuestions || from.sessionControlRequest || loadPendingReviews(from.id).length) return retry();
    // Startup can replay the reservation before the session view refreshes.
    if (listPendingTurns(move.conversation ?? from.id).length) return retry();
    const problem = policyError ?? this.deps.residents.movePermissionProblem(source, from)
      ?? this.deps.residents.movePermissionProblem(target, to);
    if (problem) return abandon(problem);
    const join = this.deps.residents.moveGrant(source, target, from.id, to.id);
    if (join === "identity-changed") return abandon("The bound work episode changed.");
    if (!join) return retry();
    try {
      await this.deps.completeTask(source.taskId, plan.outcome(source), from.id, join);
    } catch (error) {
      console.error(`[residents] could not complete the replaced task ${source.taskId}:`, error);
    }
    const committed = residentMove(target.id);
    if (!committed?.settled) return retry();
    if (committed.message) await this.requeue(target.id, target.taskId, committed.message);
  }

  // A move owns only its own pause. Reconcile from the replacement too:
  // after an operator pause or resume the source has no move to replay.
  private retireInterruptedMove(target: ResidentRun, move: ResidentMove): string | undefined {
    if (move.settled || target.launchState !== "launched") return;
    const source = getResidentRun(move.sourceId)?.run;
    if (!source || source.profileId !== target.profileId || source.profileRevision !== target.profileRevision
      || source.executionSlot === target.executionSlot) return;
    const expected = target.executionSlot === "fallback" ? RESIDENT_FALLBACK_PAUSE_REASON : RESIDENT_RETURN_PAUSE_REASON;
    if (source.endedAt === null && source.loopState === "paused" && source.pauseReason === expected) return;
    if (target.launchRequestId !== residentMoveAttempt(source.id, target.executionSlot)) return;
    clearTimeout(this.retries.get(source.id));
    this.retries.delete(source.id);
    // Preserve the original binding even before the SDK session is restored.
    // Only restoreReturnedMessage may expose it to a matching live session.
    const open = source.endedAt === null;
    if (target.endedAt === null) this.deps.residents.endRun(target.id);
    if (open) this.restoreReturnedMessage(source);
    return open ? "The original resident's pause changed before takeover." : "The original resident ended before takeover.";
  }

  private cancelOutboxRetry(runId: string): void {
    clearTimeout(this.outboxTimers.get(runId));
    this.outboxTimers.delete(runId);
  }

  private async requeue(runId: string, taskId: string, text: string): Promise<void> {
    if (this.stopped || this.requeueing.has(runId)) return;
    this.cancelOutboxRetry(runId);
    this.requeueing.add(runId);
    try {
      await this.tryOutbox(runId, taskId, text);
    } finally {
      this.requeueing.delete(runId);
    }
    if (this.stopped) return;
    const run = getResidentRun(runId)?.run;
    if (!run || run.endedAt !== null || run.taskId !== taskId) return;
    const move = residentMove(runId);
    if (move?.settled && move.message && !move.retained) {
      const timer = setTimeout(() => {
        this.outboxTimers.delete(runId);
        const current = residentMove(runId);
        if (current?.settled && current.message && !current.retained) {
          void this.requeue(runId, taskId, current.message);
        } else this.armReturnCheck(runId);
      }, OUTBOX_RECOVERY_MS);
      timer.unref();
      this.outboxTimers.set(runId, timer);
    } else if (run.executionSlot === "fallback") {
      // Startup deferred the normal return check while recovering input.
      this.armReturnCheck(runId);
    }
  }

  /** Send the message again once the new run's session exists. */
  private async tryOutbox(runId: string, taskId: string, text: string): Promise<void> {
    const sessionId = await this.sessionFor(taskId);
    if (!sessionId) {
      console.error(`[residents] the fallback run's session never appeared; the unanswered message was not sent again`);
      return;
    }
    let refusal = "";
    for (let attempt = 0; attempt < RESIDENT_RESEND_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await delay(RESIDENT_RESEND_RETRY_MS);
      if (this.stopped || getResidentRun(runId)?.run.endedAt !== null) return;
      let retryable = false;
      try {
        const session = this.deps.registry.getSession(sessionId);
        const move = reconcileMoveMessage(runId, session);
        if (!move?.settled || move.retained || move.message !== text) {
          // The session may only have appeared after startup skipped its
          // ordinary return check to recover this message.
          if (move?.retained) void this.returnCheck(runId);
          return;
        }
        if (!move.identity || move.targetSession !== sessionId || session?.task?.id !== taskId
          || session.agentSessionId !== move.identity.conversationId || session.cwd !== move.identity.cwd
          || this.deps.residents.moveAuthority(sessionId).sourceEpisode !== move.identity.episodeId) {
          console.error(`[residents] retained run ${runId}'s handoff message because its original work episode could not be verified`);
          return;
        }
        const sent = this.deps.submit(sessionId, text, () => consumeMoveMessage(runId, text), runId);
        if (sent.ok) return;
        refusal = sent.error ?? "the session refused it";
        retryable = sent.retryable === true;
      } catch (error) {
        refusal = error instanceof Error ? error.message : String(error);
      }
      if (!retryable || this.stopped) break;
    }
    // The handoff remains the sole owner until the outbox commits. An
    // undelivered message must not be attributed to another exhausted turn.
    if (reconcileMoveMessage(runId, this.deps.registry.getSession(sessionId))?.retained) void this.returnCheck(runId);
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

  // Return probes precede move construction. Never substitute a grant
  // obtained while the availability check was awaiting a response.
  private returnAuthority(run: ResidentRun) {
    const session = this.sessionOf(run);
    return session ? this.deps.residents.moveAuthority(session.id)
      : { scope: null, grantId: null, sourceEpisode: null };
  }

  /**
   * At a scheduled wake of a fallback run, return it to its primary instead of waking it, when
   * the primary is available again. True when the run moved: the new run takes the wake. The
   * caller has already established an idle moment.
   */
  async returnAtWake(run: ResidentRun, stillIdle: () => boolean = () => true): Promise<boolean> {
    if (run.executionSlot !== "fallback" || this.stopped) return false;
    // Pin before probing. A slower check must not advance past a failure
    // that happened while both checks were considering the same wake.
    const requestId = residentMoveAttempt(run.id, "primary", true);
    const authority = this.returnAuthority(run);
    if (!(await this.primaryAvailableAgain(run)) || this.stopped) return false;
    // The availability probe awaited: a message or turn that arrived meanwhile has priority.
    if (!stillIdle()) return false;
    // Handled only when the return launched or is launching: a failed return resumed this run,
    // so the wake goes ahead on the fallback.
    return this.automaticReturn(run, requestId, stillIdle, authority);
  }

  // Automatic callers only consume a boolean. A preflight refusal has no
  // replacement task on which the operator could otherwise find the reason.
  private async automaticReturn(run: ResidentRun, requestId: string, stillIdle: () => boolean,
    authority: ReturnType<ResidentManager["moveAuthority"]>): Promise<boolean> {
    const outcome = await this.returnAttempt(run.id, requestId, stillIdle, authority);
    if (!outcome.ok) {
      console.error(`[residents] could not return ${JSON.stringify(run.settings.identity.name)} (run ${run.id}) to its primary: ${moveFailureReason(outcome)}`);
    }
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
      const requestId = residentMoveAttempt(runId, "primary", true);
      const authority = this.returnAuthority(run);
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
        if (!capped && await this.automaticReturn(run, requestId, () => true, authority)) return;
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
    && !session.pause && !awaitsOperator(session);
}
