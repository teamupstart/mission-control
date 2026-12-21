import { liveRun as instanceRun, LiveRunDraining } from "../live-run.ts";
import { RESIDENT_CONTEXT_OVERFLOW_PAUSE_REASON, RESIDENT_LOOP_OFF_REFUSAL, RESIDENT_NEEDS_YOU_PAUSE_REASON, RESIDENT_OPERATOR_PAUSE_REASON, ScheduleNextIterationSchema, isSystemResident, residentLoops, residentCompactionFocus, residentRunSummary, type ResidentPacingRequest, type ResidentRun } from "@shared/residents.ts";
import { awaitsOperator } from "@shared/session.ts";
import type { Session } from "@shared/types.ts";
import { sessionMessages, type SessionMessages } from "../harness/index.ts";
import { recordInjection, reserveInjection, releaseInjection } from "../injections.ts";
import type { Registry } from "../registry.ts";
import { noteKeyFor } from "../registry.ts";
import type { SdkSupervisor } from "../sdk/supervisor.ts";
import { residentOpeningHeld, RESIDENT_OPENING_PREFIX, adoptResidentLaunch, getResidentRun, listOpenResidentRuns, residentRunForTask, residentRunsWithScheduleRevision, residentWakeWithCadence } from "./store.ts";
import { CompactionError } from "../harness/compaction.ts";
import { residentStandingRestatement } from "./launch.ts";
import { residentAwakeAt, residentSleepingUntil } from "@shared/resident-schedule.ts";
import {
  ResidentLoopRefusal, beginResidentCompaction, claimResidentWake, claimedIteration, clearResidentRunRequest, completeResidentCompaction,
  completeResidentGeneration, humanResidentTurn, liveRun, markResidentCompacted, paceResident, pauseResident, pruneResidentLoop,
  recordResidentCompactionFailure, requestResidentRun, residentCompactionRetryPending, residentClaims, residentGuardrail, residentRestatementOwed, residentWakeTextFor,
  releaseResidentReviewPause, residentOwedRestatementEpoch, resumeResident, retryResidentCompaction, settleIdleResidentCompaction,
  settleResidentClaim, settleResidentRestatement, type ResidentIteration,
} from "./loop-store.ts";

const BUSY_BLOCKER = "A human message or active turn has priority.";
/** Seconds before each retry of a failed compaction. One more failure pauses the resident. */
export const RESIDENT_COMPACTION_RETRY_DELAYS_S = [60, 300, 900] as const;

interface LoopDeps {
  registry: Pick<Registry, "subscribe" | "getTask" | "getSession" | "upsertResidentRun" | "onTurnDelivered" | "onCompacted">
    & Partial<Pick<Registry, "onDriverTurnDone">>;
  sdk: Pick<SdkSupervisor, "sendWhenIdle" | "compact">;
  refreshSession: (session: Session) => void;
  now?: () => number;
  messages?: (session: Session) => SessionMessages | null;
  /**
   * When a run's due wake actually fires, before its active hours apply: a system resident's daily
   * wake time (`copilotDailyWakeAt`). Absent, or undefined for a run, the wake fires when due.
   */
  wakeAt?: (run: ResidentRun, dueAt: number, now: number) => number | undefined;
  /**
   * At a scheduled wake of a run on its model fallback, move it back to its primary instead of
   * waking it, when the primary is available again (`ResidentFallback.returnAtWake`). True when
   * it moved: the new run takes the wake. `stillIdle` re-checks the idle moment after any await.
   */
  returnToPrimary?: (run: ResidentRun, stillIdle: () => boolean) => Promise<boolean>;
}

/** The daemon's only resident-turn owner. All decisions re-read the durable pinned run. */
export class ResidentLoop {
  private readonly now: () => number;
  private readonly messages: (session: Session) => SessionMessages | null;
  private stopped = true;
  private subscriptions: Array<() => void> = [];
  private timers = new Map<string, NodeJS.Timeout>();
  private pruneTimer: NodeJS.Timeout | null = null;
  private sending = new Map<string, Promise<void>>();
  private queued = new Set<string>();
  /**
   * Loop-off runs that already had their one idle compaction check since the operator last
   * spoke. A compaction that leaves context above the threshold is not retried until the next
   * human turn, so it can never chain compactions on its own.
   */
  private idleCompactionChecked = new Set<string>();
  /** Human turns that carried a restatement as their preface, and the compaction each settles. */
  private prefaced = new Map<string, { runId: string; epoch: number }>();
  constructor(private readonly deps: LoopDeps) {
    this.now = deps.now ?? Date.now;
    this.messages = deps.messages ?? sessionMessages;
  }
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    // Resolve even ended runs' claims before retention can touch any of their evidence.
    for (const claim of residentClaims()) {
      const run = getResidentRun(claim.run_id)?.run;
      const session = run && this.session(run);
      const landedAt = session && run ? this.findMarker(session, claim, run) : null;
      settleResidentClaim(claim, landedAt === null ? "unconfirmed" : "sent", landedAt ?? this.now());
      this.publish(claim.run_id);
    }
    pruneResidentLoop(this.now());
    this.pruneTimer = setInterval(() => {
      try { pruneResidentLoop(this.now()); }
      catch (error) { console.error("[residents] delivery retention failed:", error); }
    }, 3_600_000);
    this.pruneTimer.unref();
    this.subscriptions.push(this.deps.registry.subscribe((event) => {
      if (event.type === "session_upsert" && event.session.task?.kind === "resident") {
        const run = residentRunForTask(event.session.task.id)?.run;
        if (run) this.enqueue(run.id);
      } else if (event.type === "resident_run_upsert") this.enqueue(event.run.id);
      else if (event.type === "resident_run_remove") this.cancelTimer(event.id);
      else if (event.type === "resident_profile_upsert") {
        for (const id of residentRunsWithScheduleRevision(event.profile.id, event.profile.revision)) {
          this.publish(id);
          this.rearm(id);
        }
      }
    }));
    this.subscriptions.push(this.deps.registry.onTurnDelivered(({ sessionId, turnId }) => {
      const session = this.deps.registry.getSession(sessionId);
      const run = session?.task && residentRunForTask(session.task.id)?.run;
      if (turnId.startsWith(RESIDENT_OPENING_PREFIX)) return;
      const prefaced = this.prefaced.get(turnId);
      if (prefaced) { this.prefaced.delete(turnId); settleResidentRestatement(prefaced.runId, prefaced.epoch); }
      if (run && run.endedAt === null) {
        this.idleCompactionChecked.delete(run.id);
        humanResidentTurn(run.id, turnId.startsWith("review-continuation:"));
        this.cancelTimer(run.id);
        this.publish(run.id);
        this.enqueue(run.id);
      }
    }));
    // A turn the provider refused as too long would be refused again on the next wake, since what
    // is sent before the conversation is the same: pause the loop with the reason rather than wake
    // it into the same refusal. A person's message still reaches it, and Resume wakes it again.
    // The pause is its own: a later turn that fits (the operator's, once the cause is fixed)
    // resumes the loop, so a resident that works again is not left paused on a stale reason.
    const unsubscribeTurns = this.deps.registry.onDriverTurnDone?.(({ sessionId, failure }) => {
      const session = this.deps.registry.getSession(sessionId);
      const run = session?.task?.kind === "resident" ? residentRunForTask(session.task.id)?.run : undefined;
      if (!run || run.endedAt !== null || !residentLoops(run.settings.loop)) return;
      const pausedForIt = run.loopState === "paused" && run.pauseReason === RESIDENT_CONTEXT_OVERFLOW_PAUSE_REASON;
      if (failure?.kind === "context_overflow") {
        if (run.loopState !== "paused") this.pause(run.id, RESIDENT_CONTEXT_OVERFLOW_PAUSE_REASON);
        return;
      }
      if (!failure && pausedForIt) {
        try {
          this.resume(run.id);
        } catch (error) {
          // A guardrail or an open request keeps it paused, with Resume for later.
          console.warn(`[residents] run ${run.id} fits again but stays paused:`, error instanceof Error ? error.message : error);
        }
      }
    });
    if (unsubscribeTurns) this.subscriptions.push(unsubscribeTurns);
    // The one path that records a compaction: every one the driver observes, this loop's own
    // maintenance `/compact` included, as well as the harness's auto-compact, Codex's native
    // backstop, or a `/compact` the operator typed. Completion only settles loop state.
    this.subscriptions.push(this.deps.registry.onCompacted(({ sessionId }) => {
      const session = this.deps.registry.getSession(sessionId);
      const run = session?.task?.kind === "resident" ? residentRunForTask(session.task.id)?.run : undefined;
      if (run && run.endedAt === null && markResidentCompacted(run.id)) this.publish(run.id);
    }));
    for (const { run } of listOpenResidentRuns()) {
      if (run.launchState !== "launched") continue;
      adoptResidentLaunch(run.id, this.now());
      // A compaction interrupted by daemon shutdown is never blindly repeated. A resident with
      // no loop has no Resume to give: it stands by, and its next turn may compact again.
      if (run.loopState === "compacting") {
        if (residentLoops(run.settings.loop)) pauseResident(run.id, "Compaction interrupted by daemon restart.");
        else settleIdleResidentCompaction(run.id, "Compaction interrupted by daemon restart.");
      }
      // A restart restores an on-call resident idle and sends nothing, a compaction included: the
      // turn that ended before the restart already had its one try. The next human turn earns another.
      if (!residentLoops(run.settings.loop)) this.idleCompactionChecked.add(run.id);
      this.publish(run.id);
      this.enqueue(run.id);
    }
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.pruneTimer = null;
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
    for (const id of this.timers.keys()) this.cancelTimer(id);
    await Promise.allSettled(this.sending.values());
  }
  private session(run: ResidentRun): Session | undefined {
    const id = this.deps.registry.getTask(run.taskId)?.sessionId;
    return id ? this.deps.registry.getSession(id) : undefined;
  }
  private publish(id: string): void {
    const run = getResidentRun(id)?.run;
    const summary = run && residentRunSummary(run);
    if (summary) this.deps.registry.upsertResidentRun(summary);
  }
  private cancelTimer(id: string): void {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }
  private enqueue(id: string): void {
    if (this.stopped || this.queued.has(id)) return;
    this.queued.add(id);
    queueMicrotask(() => {
      this.queued.delete(id);
      if (this.stopped) return;
      try { this.observe(id); }
      catch (error) { console.error(`[residents] could not observe resident run ${id}:`, error); }
    });
  }
  private observe(id: string): void {
    let run = getResidentRun(id)?.run;
    if (!run || run.endedAt !== null || run.launchState !== "launched") { this.cancelTimer(id); return; }
    const session = this.session(run);
    if (!session || session.runtime !== "sdk") return;
    if (run.loopState === "paused" && run.pauseReason === RESIDENT_NEEDS_YOU_PAUSE_REASON && releaseResidentReviewPause(id)) {
      run = liveRun(id);
      this.publish(id);
    }
    if (run.loopState === "paused") { this.cancelTimer(id); return; }
    // The operator paused this session: hold every wake, keeping a queued Run now and the pacing
    // intent, until the `session_upsert` that lifts the pause observes it again. Without this a
    // Run now held by the pause re-woke itself here, through microtasks, without ever yielding.
    if (session.pause) { this.cancelTimer(id); return; }
    // A request holds delivery without discarding the durable wake or pacing intent.
    if (awaitsOperator(session)) { this.cancelTimer(id); return; }
    if (residentOpeningHeld(run.taskId) || session.pendingTurns.some(turn => turn.id.startsWith(RESIDENT_OPENING_PREFIX))) { this.cancelTimer(id); return; }
    if (session.pendingTurns.length > 0) {
      if (run.nextWakeAt !== null) { humanResidentTurn(id, session.pendingTurns.every(turn => turn.id.startsWith("review-continuation:"))); this.publish(id); }
      this.cancelTimer(id);
      return;
    }
    if (this.sending.has(id) || run.loopState === "compacting") return;
    const cycle = session.workCycle;
    if (cycle?.active || session.state !== "idle") {
      if (run.nextWakeAt !== null) { humanResidentTurn(id); this.cancelTimer(id); this.publish(id); }
      // A turn Mission Control did not deliver, on a resident standing by on call, is a phone
      // message over Remote Control: the operator's, handled like a dashboard message (D21). A
      // system resident's unclassified turn is left alone, so its origin still fails closed.
      else if (run.loopState === "waiting" && !residentLoops(run.settings.loop) && !isSystemResident(run)) {
        this.idleCompactionChecked.delete(id);
        humanResidentTurn(id);
        this.publish(id);
      }
      return;
    }
    if (cycle?.completedAt !== null && cycle?.completedAt !== undefined &&
        completeResidentGeneration(id, cycle.generation, cycle.completedAt)) this.publish(id);
    if (!instanceRun.allowsStart()) { this.cancelTimer(id); return; }
    const current = getResidentRun(id)!.run;
    // Loop off: never armed. The one thing done while it stands by is compacting a conversation
    // that ended a turn above the threshold, so the operator's next message lands in it compacted.
    if (!residentLoops(current.settings.loop)) {
      this.cancelTimer(id);
      if (current.loopState === "waiting" && !this.idleCompactionChecked.has(id)) {
        this.idleCompactionChecked.add(id);
        this.compactIdle(id);
      }
      return;
    }
    // Run now pressed while busy: human turns and the turn in progress went first; now it runs.
    if (current.runRequestedAt !== null) { this.cancelTimer(id); void this.wake(id, "run_now"); return; }
    if (current.nextWakeAt === null || this.timers.has(id)) return;
    // Outside its active hours the resident sleeps: the wake stays due, and fires when the next
    // window opens. Nothing durable changes, so turning the feature off sends it on time.
    const now = this.now();
    // A compaction retry keeps its own backoff.
    const due = (residentCompactionRetryPending(id) ? undefined : this.deps.wakeAt?.(current, current.nextWakeAt, now)) ?? current.nextWakeAt;
    const fireAt = residentSleepingUntil(current.settings.schedule, due, now) ?? due;
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.wake(id, "loop");
    }, Math.max(0, Math.min(2_147_483_647, fireAt - now)));
    timer.unref();
    this.timers.set(id, timer);
  }
  /** Arm a run's wake again from what is stored now: its wake time changed. */
  rearm(id: string): void {
    if (this.stopped) return;
    this.cancelTimer(id);
    this.enqueue(id);
  }
  pause(id: string, reason = RESIDENT_OPERATOR_PAUSE_REASON): void {
    liveRun(id);
    pauseResident(id, reason);
    this.cancelTimer(id);
    this.publish(id);
  }
  resume(id: string): void {
    const run = liveRun(id);
    const block = residentGuardrail(run, this.now());
    if (block) throw new ResidentLoopRefusal(block);
    const session = this.session(run);
    if (!session) throw new ResidentLoopRefusal("The resident session is unavailable.");
    if (awaitsOperator(session)) throw new ResidentLoopRefusal("Resolve the resident's request for you before resuming.");
    this.cancelTimer(id);
    const working = session.workCycle?.active || session.state !== "idle";
    resumeResident(id, working, session.workCycle?.generation ?? null, this.now());
    this.publish(id);
    this.enqueue(id);
  }
  schedule(session: Session, request: ResidentPacingRequest) {
    const run = session.task && residentRunForTask(session.task.id)?.run;
    if (!run) throw new ResidentLoopRefusal("Only a resident can schedule its next iteration.");
    if (!residentLoops(run.settings.loop)) throw new ResidentLoopRefusal(RESIDENT_LOOP_OFF_REFUSAL);
    const parsed = ScheduleNextIterationSchema.safeParse(request);
    if (!parsed.success) throw new ResidentLoopRefusal(parsed.error.message);
    if (run.loopState === "paused" && run.pauseReason === RESIDENT_NEEDS_YOU_PAUSE_REASON) releaseResidentReviewPause(run.id);
    const receipt = paceResident(run.id, parsed.data, session.workCycle?.generation ?? 0, this.now(), awaitsOperator(session));
    this.cancelTimer(run.id);
    this.publish(run.id);
    this.enqueue(run.id);
    return receipt;
  }
  /**
   * Wake now, or queue the wake behind whatever has priority. A human message, an open
   * request and the turn in progress all go first; the queued run fires on the next idle
   * observation, once, and a pause drops it.
   */
  async runNow(id: string): Promise<"started" | "queued"> {
    const run = liveRun(id);
    if (!residentLoops(run.settings.loop)) throw new ResidentLoopRefusal("This resident's loop is off. Message it to have it act.");
    if (this.stopped) throw new ResidentLoopRefusal("The resident loop is restoring or shutting down.");
    if (!instanceRun.allowsStart()) throw new ResidentLoopRefusal(new LiveRunDraining().message);
    const session = this.session(run);
    if (!session) throw new ResidentLoopRefusal("The resident session is unavailable.");
    const busy = session.state !== "idle" || !!session.workCycle?.active || session.pendingTurns.length > 0 ||
      awaitsOperator(session) || this.sending.has(id) || run.loopState === "compacting";
    if (run.loopState === "paused") this.resume(id);
    if (busy) {
      requestResidentRun(id, this.now());
      this.publish(id);
      this.enqueue(id);
      return "queued";
    }
    this.cancelTimer(id);
    await this.wake(id, "run_now");
    // The session can turn busy between the check above and the wake's own; the wake then
    // keeps the request rather than dropping it, and this answer says so.
    return getResidentRun(id)?.run.runRequestedAt != null ? "queued" : "started";
  }
  /** Drop a queued Run now. Refuses when nothing is queued, so a stale click is visible. */
  cancelRunNow(id: string): void {
    liveRun(id);
    if (!clearResidentRunRequest(id)) throw new ResidentLoopRefusal("No queued run to cancel.");
    this.publish(id);
  }
  private wake(id: string, trigger: "loop" | "run_now"): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const active = this.sending.get(id);
    if (active) return active;
    const operation = this.deliver(id, trigger).catch((error: unknown) => {
      const run = getResidentRun(id)?.run;
      if (run && run.endedAt === null) this.pause(id, error instanceof Error ? error.message : String(error));
    }).finally(() => { this.sending.delete(id); this.enqueue(id); });
    this.sending.set(id, operation);
    return operation;
  }
  private blocker(run: ResidentRun, session: Session): string | null {
    const current = getResidentRun(run.id)?.run;
    const target = current && this.session(current);
    if (this.stopped || !current || current.endedAt !== null || current.loopState === "paused") return "Resident paused or ended.";
    if (!target || target.id !== session.id || target.agentSessionId !== session.agentSessionId) return "Resident conversation changed.";
    // A session the operator paused is busy in exactly this sense: the wake waits, and the
    // `session_upsert` that lifts the pause is what lets observation send it.
    if (target.pause || target.pendingTurns.length || awaitsOperator(target) || target.state !== "idle" || target.workCycle?.active) return BUSY_BLOCKER;
    return null;
  }
  /**
   * The blocker, if any. A Run now that meets a busy session is queued behind it instead of
   * being dropped. Only busy blockers queue: observation sees the same busy session and waits,
   * so the request cannot spin, and a paused, ended or replaced run keeps nothing.
   */
  private held(run: ResidentRun, session: Session, trigger: "loop" | "run_now"): string | null {
    const blocked = this.blocker(run, session);
    if (blocked === BUSY_BLOCKER && trigger === "run_now") {
      requestResidentRun(run.id, this.now());
      this.publish(run.id);
    }
    return blocked;
  }
  private async deliver(id: string, trigger: "loop" | "run_now"): Promise<void> {
    if (!instanceRun.allowsStart()) {
      const run = getResidentRun(id)?.run;
      if (trigger === "run_now" && run?.endedAt === null && run.loopState !== "paused" && run.runRequestedAt === null) {
        requestResidentRun(id, this.now());
        this.publish(id);
      }
      return;
    }
    using _operation = instanceRun.track();
    let run = liveRun(id);
    if (run.loopState === "paused" || claimedIteration(id)) return;
    // A scheduled wake never goes out while the resident sleeps, compaction included: the
    // observation that follows re-arms it for the next window. Run now is the operator's own.
    if (trigger === "loop" && !residentAwakeAt(run.settings.schedule, this.now())) return;
    const originalDue = run.nextWakeAt;
    const scheduleHolds = (current: ResidentRun) => {
      const now = this.now();
      return !residentAwakeAt(current.settings.schedule, now)
        || (current.nextWakeAt !== originalDue && current.nextWakeAt !== null && current.nextWakeAt > now);
    };
    let session = this.session(run);
    if (!session || this.held(run, session, trigger)) return;
    // A restored overdue wake or Run now can precede the next passive poll.
    // Reuse that reader before checking context and spend, then re-read its registry result.
    this.deps.refreshSession(session);
    session = this.session(run);
    if (!session || this.held(run, session, trigger)) return;
    // A run on its fallback returns to its primary at a scheduled wake, at this idle moment, when
    // the primary can take it back; the new run's opening turn is the wake. Never on Run now.
    if (trigger === "loop" && run.executionSlot === "fallback" && this.deps.returnToPrimary) {
      // The caps first, as for any wake: a return's opening turn is this wake, and a capped chain
      // pauses here rather than launching it.
      const capped = residentGuardrail(run, this.now());
      if (capped) { this.pause(id, capped); return; }
      const current = session;
      if (await this.deps.returnToPrimary(run, () => this.blocker(run, current) === null && !scheduleHolds(liveRun(id)))) return;
      run = liveRun(id);
      session = this.session(run);
      if (!session || scheduleHolds(run) || this.held(run, session, trigger)) return;
    }
    // This delivery is the queued Run now. Spend it before anything that awaits, so a failed
    // compaction's backoff is not overtaken by the same request on the next observation.
    // A human turn that takes over during an await below gets priority, not the request: it
    // is put back, so the run still follows that turn. Pausing paths drop it, as a pause does.
    const queuedAt = getResidentRun(id)?.run.runRequestedAt ?? null;
    const restore = (forDrain = false) => {
      const requestedAt = queuedAt ?? (forDrain && trigger === "run_now" ? this.now() : null);
      const current = getResidentRun(id)?.run;
      if (requestedAt === null || current?.endedAt !== null || current.loopState === "paused") return;
      requestResidentRun(id, requestedAt);
      this.publish(id);
    };
    if (clearResidentRunRequest(id)) this.publish(id);
    const cap = residentGuardrail(run, this.now());
    if (cap) { this.pause(id, cap); return; }
    const contextPct = session.meta?.contextPct;
    if (contextPct == null || !Number.isFinite(contextPct) || contextPct < 0) {
      this.pause(id, "Context cannot be measured. Resume after the context reading is available."); return;
    }
    if (contextPct >= run.settings.loop.contextThreshold) {
      beginResidentCompaction(id);
      this.publish(id);
      let compactedPct: number;
      try {
        compactedPct = await this.deps.sdk.compact(session.id, residentCompactionFocus(run.settings.loop.compactionFocus), () => this.blocker(run, session));
      } catch (error) {
        if (error instanceof LiveRunDraining) {
          // The driver took nothing. Keep the wake owed without spending a failure or
          // leaving a compacting row that restart would have to pause as interrupted.
          retryResidentCompaction(id, {
            delaySeconds: 0, at: this.now(), reason: error.message,
            generation: session.workCycle?.generation ?? null,
            idle: session.state === "idle" && !session.workCycle?.active,
          });
          restore(true);
          this.publish(id);
          return;
        }
        run = liveRun(id);
        // A delivered human turn moved the loop to working; its completion schedules the next wake.
        if (run.loopState !== "compacting") { if (run.loopState === "working") restore(); return; }
        // `blocker` cannot classify a driver failure: the interrupted `/compact` is itself an
        // active turn until it unwinds. Only a refusal before sending is a human preemption.
        const preempted = !(error instanceof CompactionError) && this.blocker(run, session) !== null;
        const current = this.session(run);
        if (preempted || this.stopped || !current || current.id !== session.id || current.agentSessionId !== session.agentSessionId) {
          this.pause(id, "Compaction interrupted by a human message or a conversation change.");
          return;
        }
        this.compactionFailed(id, error);
        return;
      }
      run = liveRun(id);
      if (this.blocker(run, session)) {
        if (run.loopState === "compacting") this.pause(id, "Compaction interrupted by a human message or a conversation change.");
        else if (run.loopState === "working") restore();
        return;
      }
      const current = this.session(run)!;
      if (!Number.isFinite(compactedPct) || compactedPct >= run.settings.loop.contextThreshold) {
        this.pause(id, "Compaction did not establish context below the profile threshold."); return;
      }
      completeResidentCompaction(id, current.workCycle?.generation ?? null);
    }
    if (!instanceRun.allowsStart()) { restore(true); this.publish(id); return; }
    const blockedAfterCompaction = this.blocker(run, session);
    if (blockedAfterCompaction) { if (blockedAfterCompaction === BUSY_BLOCKER) restore(); return; }
    // The window can close while a compaction runs: recheck before the wake is claimed, so the
    // loop prompt never goes out after it. The next observation re-arms for the next opening.
    // Publish too: compaction published `compacting`, and nothing else would until the window opens.
    if (trigger === "loop" && scheduleHolds(run)) { restore(); this.publish(id); return; }
    // Compaction spends tokens too. Recheck the window after every awaited operation.
    const afterCompaction = residentGuardrail(liveRun(id), this.now());
    if (afterCompaction) { this.pause(id, afterCompaction); return; }
    let offset: number | null = null;
    try { const transcript = this.messages(session); offset = transcript?.read.size(transcript.path) ?? null; } catch { /* unknown evidence is explicit */ }
    const claim = claimResidentWake(id, trigger, offset, this.now(), noteKeyFor(session), this.restatement(run));
    if (!claim) return;
    const text = residentWakeTextFor(claim, run);
    let crossed = false;
    // Released below only when this call's own reservation was made: a refused one recorded
    // nothing, and releasing would give back an earlier reservation of the same text.
    let reserved = false;
    const deferredWake = (current: ResidentRun, now: number) => {
      if (trigger !== "loop" || current.settings.loop.delaySeconds === run.settings.loop.delaySeconds) return undefined;
      const due = residentWakeWithCadence(run, current.settings.loop.delaySeconds);
      return due !== null && due > now ? due : undefined;
    };
    const retryAt = (now: number) => {
      const current = getResidentRun(id)?.run;
      return current && deferredWake(current, now);
    };
    try {
      // Inside the try: a reservation refused because its attribution could not be stored
      // (`AutomatedAttributionError`) typed nothing, so the catch releases the wake's claim.
      reserveInjection(session.id, text, "resident");
      reserved = true;
      const accepted = await this.deps.sdk.sendWhenIdle(session.id, { text }, () => {
        // The window can close while this send waits its turn on the session chain. A refusal
        // releases the claim, and the next arming holds the wake until the window opens.
        const blocked = this.blocker(run, session);
        if (blocked) return blocked;
        if (trigger === "loop") {
          const current = liveRun(id);
          const now = this.now();
          if (deferredWake(current, now) !== undefined) return "The resident's wake was rescheduled.";
          if (!residentAwakeAt(current.settings.schedule, now)) return "Resident is outside its active hours.";
        }
        crossed = true;
        return null;
      });
      const at = this.now();
      settleResidentClaim(claim, accepted === null ? "released" : "sent", at, accepted === null ? retryAt(at) : undefined);
      if (accepted) recordInjection(session.id, text, "resident");
      else releaseInjection(session.id, text);
    } catch (error) {
      const draining = error instanceof LiveRunDraining;
      const unconfirmed = crossed && !draining;
      const at = this.now();
      settleResidentClaim(claim, unconfirmed ? "unconfirmed" : "released", at, unconfirmed ? undefined : retryAt(at));
      if (reserved && !unconfirmed) releaseInjection(session.id, text);
      if (draining) restore(true);
    }
    this.publish(id);
  }
  /**
   * The restatement a human message to a loop-off resident carries ahead of its own words, when
   * a compaction owes one. A looping resident restates on its next wake instead, so it gets none.
   * Settled only when the turn is delivered (`onTurnDelivered`); a turn that never lands leaves
   * it owed for the next one.
   */
  prefaceHumanTurn(session: Session, turnId: string): string | null {
    if (session.task?.kind !== "resident") return null;
    const run = residentRunForTask(session.task.id)?.run;
    if (!run || run.endedAt !== null || run.launchState !== "launched" || residentLoops(run.settings.loop)) return null;
    const epoch = residentOwedRestatementEpoch(run.id);
    if (epoch === null) return null;
    let restatement: string;
    try { restatement = this.composeRestatement(run); }
    catch (error) { console.error(`[residents] could not restate the standing task for run ${run.id}:`, error); return null; }
    this.prefaced.set(turnId, { runId: run.id, epoch });
    return `${restatement}\n\nThe operator's message follows.`;
  }
  private compactIdle(id: string): void {
    if (this.stopped || this.sending.has(id)) return;
    const operation = this.idleCompaction(id)
      .catch((error: unknown) => console.error(`[residents] idle compaction of run ${id} failed:`, error))
      .finally(() => { this.sending.delete(id); this.enqueue(id); });
    this.sending.set(id, operation);
  }
  /** Compact a loop-off resident that stands by above its threshold. No guardrail applies. */
  private async idleCompaction(id: string): Promise<void> {
    let run = liveRun(id);
    let session = this.session(run);
    if (run.loopState !== "waiting" || !session || this.blocker(run, session)) return;
    this.deps.refreshSession(session);
    session = this.session(run);
    if (!session || this.blocker(run, session)) return;
    const contextPct = session.meta?.contextPct;
    const threshold = run.settings.loop.contextThreshold;
    if (contextPct == null || !Number.isFinite(contextPct) || contextPct < threshold) return;
    beginResidentCompaction(id);
    this.publish(id);
    let compactedPct: number;
    try {
      compactedPct = await this.deps.sdk.compact(session.id, residentCompactionFocus(run.settings.loop.compactionFocus), () => this.blocker(run, session!));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      settleIdleResidentCompaction(id, `Compaction failed: ${message} It is tried again after your next message.`);
      this.publish(id);
      return;
    }
    run = liveRun(id);
    // A human message that took over is the turn now; its completion is observed as usual.
    if (run.loopState !== "compacting") return;
    if (!Number.isFinite(compactedPct) || compactedPct >= threshold) {
      settleIdleResidentCompaction(id, "Compaction did not bring context below the profile threshold. It is tried again after your next message.");
    } else {
      completeResidentCompaction(id, this.session(run)?.workCycle?.generation ?? null);
    }
    this.publish(id);
  }
  /** Retry a failed compaction on a backoff; pause once the retries are spent. */
  private compactionFailed(id: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const retryable = !(error instanceof CompactionError) || error.retryable;
    const failures = recordResidentCompactionFailure(id);
    const delaySeconds = RESIDENT_COMPACTION_RETRY_DELAYS_S[failures - 1];
    if (!retryable || delaySeconds === undefined) {
      const attempts = failures > 1 ? ` Paused after ${failures} compaction attempts.` : "";
      this.pause(id, `${message}${attempts} Resume to try again.`);
      return;
    }
    const session = this.session(liveRun(id));
    const idle = !!session && session.state === "idle" && !session.workCycle?.active;
    const wait = delaySeconds < 60 ? `${delaySeconds}s` : `${Math.round(delaySeconds / 60)}m`;
    retryResidentCompaction(id, {
      delaySeconds, at: this.now(), idle, generation: session?.workCycle?.generation ?? null,
      reason: `${message} Retrying in ${wait} (retry ${failures} of ${RESIDENT_COMPACTION_RETRY_DELAYS_S.length}).`,
    });
    this.publish(id);
  }
  /**
   * The standing task to restate on this wake, when a compaction owes one. A restatement that
   * cannot be composed is skipped rather than holding the wake: the role still rides on the
   * harness's own channel, and the debt stays owed for the next wake to try again.
   */
  private restatement(run: ResidentRun): string | null {
    if (!residentRestatementOwed(run.id)) return null;
    try { return this.composeRestatement(run); }
    catch (error) { console.error(`[residents] could not restate the standing task for run ${run.id}:`, error); return null; }
  }
  private composeRestatement(run: ResidentRun): string {
    return residentStandingRestatement(run, this.deps.registry.getTask(run.taskId), getResidentRun(run.id)?.sharedInstructions);
  }
  private findMarker(session: Session, claim: ResidentIteration, run: ResidentRun): number | null {
    if (claim.transcript_offset === null) return null;
    try {
      const transcript = this.messages(session);
      if (!transcript) return null;
      const expected = residentWakeTextFor(claim, run);
      let offset = claim.transcript_offset;
      for (;;) {
        const page = transcript.read.after(transcript.path, offset, 50);
        const turn = page.messages.find((m) => m.role === "user" && m.text === expected);
        if (turn) return turn.ts || claim.claimed_at;
        if (page.atEnd || page.end <= offset) return null;
        offset = page.end;
      }
    } catch { return null; }
  }
}
