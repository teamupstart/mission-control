import { liveRun as instanceRun, LiveRunDraining } from "../live-run.ts";
import { RESIDENT_NEEDS_YOU_PAUSE_REASON, RESIDENT_OPERATOR_PAUSE_REASON, ScheduleNextIterationSchema, residentCompactionFocus, residentRunSummary, type ResidentPacingRequest, type ResidentRun } from "@shared/residents.ts";
import { reportBucket } from "@shared/session.ts";
import type { Session } from "@shared/types.ts";
import { sessionMessages, type SessionMessages } from "../harness/index.ts";
import { recordInjection, reserveInjection, releaseInjection } from "../injections.ts";
import type { Registry } from "../registry.ts";
import { noteKeyFor } from "../registry.ts";
import type { SdkSupervisor } from "../sdk/supervisor.ts";
import { adoptResidentLaunch, getResidentRun, listOpenResidentRuns, residentRunForTask } from "./store.ts";
import { CompactionError } from "../harness/compaction.ts";
import { residentStandingRestatement } from "./launch.ts";
import { residentAwakeAt, residentSleepingUntil } from "@shared/resident-schedule.ts";
import { featureEnabled, onFeatureFlagsChanged } from "../feature-flags/index.ts";
import {
  ResidentLoopRefusal, beginResidentCompaction, claimResidentWake, claimedIteration, clearResidentRunRequest, completeResidentCompaction,
  completeResidentGeneration, humanResidentTurn, liveRun, markResidentCompacted, paceResident, pauseResident, pruneResidentLoop,
  recordResidentCompactionFailure, requestResidentRun, residentClaims, residentGuardrail, residentRestatementOwed, residentWakeTextFor,
  releaseResidentReviewPause, resumeResident, retryResidentCompaction, settleResidentClaim, type ResidentIteration,
} from "./loop-store.ts";

const BUSY_BLOCKER = "A human message or active turn has priority.";
/** Seconds before each retry of a failed compaction. One more failure pauses the resident. */
export const RESIDENT_COMPACTION_RETRY_DELAYS_S = [60, 300, 900] as const;

interface LoopDeps {
  registry: Pick<Registry, "subscribe" | "getTask" | "getSession" | "upsertResidentRun" | "onTurnDelivered" | "onCompacted">;
  sdk: Pick<SdkSupervisor, "sendWhenIdle" | "compact">;
  refreshSession: (session: Session) => void;
  now?: () => number;
  messages?: (session: Session) => SessionMessages | null;
  /** Whether active hours are honoured: the `resident-active-hours` gate, read per decision. */
  activeHours?: () => boolean;
  /** Called with a listener whenever that gate may have changed; returns an unsubscribe. */
  onActiveHoursChanged?: (listener: () => void) => () => void;
}

/** The feature that holds scheduled wakes outside a resident's active hours. */
export const RESIDENT_ACTIVE_HOURS_FLAG = "resident-active-hours";

/** The daemon's only resident-turn owner. All decisions re-read the durable pinned run. */
export class ResidentLoop {
  private readonly now: () => number;
  private readonly messages: (session: Session) => SessionMessages | null;
  private readonly activeHours: () => boolean;
  private stopped = true;
  private subscriptions: Array<() => void> = [];
  private timers = new Map<string, NodeJS.Timeout>();
  private pruneTimer: NodeJS.Timeout | null = null;
  private sending = new Map<string, Promise<void>>();
  private queued = new Set<string>();
  constructor(private readonly deps: LoopDeps) {
    this.now = deps.now ?? Date.now;
    this.messages = deps.messages ?? sessionMessages;
    this.activeHours = deps.activeHours ?? (() => featureEnabled(RESIDENT_ACTIVE_HOURS_FLAG));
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
    }));
    this.subscriptions.push(this.deps.registry.onTurnDelivered(({ sessionId, turnId }) => {
      const session = this.deps.registry.getSession(sessionId);
      const run = session?.task && residentRunForTask(session.task.id)?.run;
      if (run && run.endedAt === null) {
        humanResidentTurn(run.id, turnId.startsWith("review-continuation:"));
        this.cancelTimer(run.id);
        this.publish(run.id);
        this.enqueue(run.id);
      }
    }));
    // The one path that records a compaction: every one the driver observes, this loop's own
    // maintenance `/compact` included, as well as the harness's auto-compact, Codex's native
    // backstop, or a `/compact` the operator typed. Completion only settles loop state.
    this.subscriptions.push(this.deps.registry.onCompacted(({ sessionId }) => {
      const session = this.deps.registry.getSession(sessionId);
      const run = session?.task?.kind === "resident" ? residentRunForTask(session.task.id)?.run : undefined;
      if (run && run.endedAt === null && markResidentCompacted(run.id)) this.publish(run.id);
    }));
    // Turning active hours on or off re-times every waiting resident at once: a held wake that
    // is now allowed fires, and one that is now outside its window is held.
    this.subscriptions.push((this.deps.onActiveHoursChanged ?? ((listener) => onFeatureFlagsChanged(() => listener())))(() => {
      for (const { run } of listOpenResidentRuns()) {
        if (run.launchState !== "launched") continue;
        this.cancelTimer(run.id);
        this.enqueue(run.id);
      }
    }));
    for (const { run } of listOpenResidentRuns()) {
      if (run.launchState !== "launched") continue;
      adoptResidentLaunch(run.id, this.now());
      // A compaction interrupted by daemon shutdown is never blindly repeated.
      if (run.loopState === "compacting") pauseResident(run.id, "Compaction interrupted by daemon restart.");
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
    if (!instanceRun.allowsStart()) { this.cancelTimer(id); return; }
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
    if (reportBucket(session) === "needs-you") { this.cancelTimer(id); return; }
    if (session.pendingTurns.length > 0) {
      if (run.nextWakeAt !== null) { humanResidentTurn(id, session.pendingTurns.every(turn => turn.id.startsWith("review-continuation:"))); this.publish(id); }
      this.cancelTimer(id);
      return;
    }
    if (this.sending.has(id) || run.loopState === "compacting") return;
    const cycle = session.workCycle;
    if (cycle?.active || session.state !== "idle") {
      if (run.nextWakeAt !== null) { humanResidentTurn(id); this.cancelTimer(id); this.publish(id); }
      return;
    }
    if (cycle?.completedAt !== null && cycle?.completedAt !== undefined &&
        completeResidentGeneration(id, cycle.generation, cycle.completedAt)) this.publish(id);
    const current = getResidentRun(id)!.run;
    // Run now pressed while busy: human turns and the turn in progress went first; now it runs.
    if (current.runRequestedAt !== null) { this.cancelTimer(id); void this.wake(id, "run_now"); return; }
    if (current.nextWakeAt === null || this.timers.has(id)) return;
    // Outside its active hours the resident sleeps: the wake stays due, and fires when the next
    // window opens. Nothing durable changes, so turning the feature off sends it on time.
    const now = this.now();
    const fireAt = residentSleepingUntil(current.settings.schedule, current.nextWakeAt, now, this.activeHours()) ?? current.nextWakeAt;
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.wake(id, "loop");
    }, Math.max(0, Math.min(2_147_483_647, fireAt - now)));
    timer.unref();
    this.timers.set(id, timer);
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
    if (reportBucket(session) === "needs-you") throw new ResidentLoopRefusal("Resolve the resident's request for you before resuming.");
    this.cancelTimer(id);
    const working = session.workCycle?.active || session.state !== "idle";
    resumeResident(id, working, session.workCycle?.generation ?? null, this.now());
    this.publish(id);
    this.enqueue(id);
  }
  schedule(session: Session, request: ResidentPacingRequest) {
    const run = session.task && residentRunForTask(session.task.id)?.run;
    if (!run) throw new ResidentLoopRefusal("Only a resident can schedule its next iteration.");
    const parsed = ScheduleNextIterationSchema.safeParse(request);
    if (!parsed.success) throw new ResidentLoopRefusal(parsed.error.message);
    if (run.loopState === "paused" && run.pauseReason === RESIDENT_NEEDS_YOU_PAUSE_REASON) releaseResidentReviewPause(run.id);
    const receipt = paceResident(run.id, parsed.data, session.workCycle?.generation ?? 0, this.now(), reportBucket(session) === "needs-you");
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
    if (this.stopped) throw new ResidentLoopRefusal("The resident loop is restoring or shutting down.");
    const session = this.session(run);
    if (!session) throw new ResidentLoopRefusal("The resident session is unavailable.");
    const busy = session.state !== "idle" || !!session.workCycle?.active || session.pendingTurns.length > 0 ||
      reportBucket(session) === "needs-you" || this.sending.has(id) || run.loopState === "compacting";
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
    if (target.pause || target.pendingTurns.length || reportBucket(target) === "needs-you" || target.state !== "idle" || target.workCycle?.active) return BUSY_BLOCKER;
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
    if (!instanceRun.allowsStart()) return;
    using _operation = instanceRun.track();
    let run = liveRun(id);
    if (run.loopState === "paused" || claimedIteration(id)) return;
    // A scheduled wake never goes out while the resident sleeps, compaction included: the
    // observation that follows re-arms it for the next window. Run now is the operator's own.
    if (trigger === "loop" && !residentAwakeAt(run.settings.schedule, this.now(), this.activeHours())) return;
    let session = this.session(run);
    if (!session || this.held(run, session, trigger)) return;
    // A restored overdue wake or Run now can precede the next passive poll.
    // Reuse that reader before checking context and spend, then re-read its registry result.
    this.deps.refreshSession(session);
    session = this.session(run);
    if (!session || this.held(run, session, trigger)) return;
    // This delivery is the queued Run now. Spend it before anything that awaits, so a failed
    // compaction's backoff is not overtaken by the same request on the next observation.
    // A human turn that takes over during an await below gets priority, not the request: it
    // is put back, so the run still follows that turn. Pausing paths drop it, as a pause does.
    const queuedAt = getResidentRun(id)?.run.runRequestedAt ?? null;
    const restore = () => { if (queuedAt !== null) { requestResidentRun(id, queuedAt); this.publish(id); } };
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
          restore();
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
    if (!instanceRun.allowsStart()) { restore(); this.publish(id); return; }
    const blockedAfterCompaction = this.blocker(run, session);
    if (blockedAfterCompaction) { if (blockedAfterCompaction === BUSY_BLOCKER) restore(); return; }
    // The window can close while a compaction runs: recheck before the wake is claimed, so the
    // loop prompt never goes out after it. The next observation re-arms for the next opening.
    // Publish too: compaction published `compacting`, and nothing else would until the window opens.
    if (trigger === "loop" && !residentAwakeAt(run.settings.schedule, this.now(), this.activeHours())) { restore(); this.publish(id); return; }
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
    try {
      // Inside the try: a reservation refused because its attribution could not be stored
      // (`AutomatedAttributionError`) typed nothing, so the catch releases the wake's claim.
      reserveInjection(session.id, text, "resident");
      reserved = true;
      const accepted = await this.deps.sdk.sendWhenIdle(session.id, { text }, () => {
        const blocked = this.blocker(run, session);
        if (!blocked) crossed = true;
        return blocked;
      });
      settleResidentClaim(claim, accepted === null ? "released" : "sent", this.now());
      if (accepted) recordInjection(session.id, text, "resident");
      else releaseInjection(session.id, text);
    } catch {
      settleResidentClaim(claim, crossed ? "unconfirmed" : "released", this.now());
      if (reserved && !crossed) releaseInjection(session.id, text);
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
    try { return residentStandingRestatement(run, this.deps.registry.getTask(run.taskId)); }
    catch (error) { console.error(`[residents] could not restate the standing task for run ${run.id}:`, error); return null; }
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
