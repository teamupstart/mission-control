import { z } from "zod";
import { decodeWorkflowRunLifecycle, withInspectorGate } from "@shared/workflow-lifecycle.ts";
import { disabledWorkflowMembers, type WorkflowNodeAttempt, type WorkflowPolicy } from "@shared/workflow.ts";
import { getInspectorConfig, inspectorRunner } from "../inspector/config.ts";
import { liveRun } from "../live-run.ts";
import { exhaustInspectorLogin } from "./local-inspector-ledger.ts";
import { liveInspectorGrants, localInspectorDenial } from "./local-inspector.ts";
import { KEYCHAIN_PROVIDER, ReviewCredentialMemory, tryClaudeRefresh, type ClaudeLoginSource } from "./persona-workload/credentials.ts";
import type { WorkflowStore } from "./store.ts";

const interval = 60_000;
const windowMs = 25 * interval;
const waiting = "Local Inspector is waiting for Claude Code to renew its login. Merge remains on hold. "
  + "Checking every minute for up to 25 minutes. Open Claude Code or use /login to sign in. Review resumes automatically.";
export const inspectorLoginExhausted = "Local Inspector could not verify the review (authentication). Merge remains on hold. "
  + "Refresh the configured provider login and submit again.";

const Wait = z.object({
  callId: z.string(), until: z.number().int(), refreshAt: z.number().nullable(),
  rejected: z.boolean(), automatic: z.boolean(), timeoutMs: z.number().int().positive(),
});
type Wait = z.infer<typeof Wait>;

function loginOutput(wait: Wait) {
  return { ...(wait.automatic && { inspectorCondition: "snapshot" }), inspectorLogin: wait };
}

/** Resume only the same settled preflight. No model slot, checkout or Command is held open while polling. */
export class InspectorLoginRecovery {
  private readonly memories = new Map<string, ReviewCredentialMemory>();
  private readonly checking = new Set<string>();

  constructor(
    private readonly store: WorkflowStore,
    private readonly source: () => ClaudeLoginSource | undefined,
    private readonly policy: () => WorkflowPolicy,
    private readonly now: () => number,
    private readonly unresolvedLease: (submissionId: string, nodeId: string) => boolean,
  ) {}

  credentials(attempt: WorkflowNodeAttempt) {
    const memory = this.memories.get(attempt.id);
    this.memories.delete(attempt.id);
    const output = attempt.output && typeof attempt.output === "object" && !Array.isArray(attempt.output) ? attempt.output : null;
    if (output?.inspectorLoginResumed !== true) return new ReviewCredentialMemory(this.source());
    // Shutdown may also happen after the wake but before the queue is claimed.
    if ((output.rejected && !memory?.keychainRejected) || inspectorRunner(getInspectorConfig()).id !== KEYCHAIN_PROVIDER) return null;
    const source = this.source();
    return source ? memory ?? new ReviewCredentialMemory(source, true) : null;
  }

  /** Called in the same transaction as failure settlement and the serial ledger's retry receipt. */
  park(runId: string, attempt: WorkflowNodeAttempt, callId: string, memory: ReviewCredentialMemory,
    timeoutMs: number, operationDeadline?: number) {
    const now = this.now();
    const until = Math.min(now + windowMs, operationDeadline ?? Infinity);
    const wait: Wait = { ...memory.loginWait!, callId, until, timeoutMs, automatic: operationDeadline !== undefined };
    const run = this.store.getRunMetadata(runId)!;
    const { gate } = decodeWorkflowRunLifecycle({ ...run, phase: run.currentPhase });
    this.store.finishAttempt(attempt.id, {
      state: "error", error: waiting, retryAt: Math.min(now + interval, until), output: loginOutput(wait),
    }, now);
    this.store.setSubmissionState(attempt.submissionId, "failed", now);
    this.store.setRunState(runId, "blocked", "command_action_required", withInspectorGate({
      nodeId: attempt.nodeId, failedAttemptId: attempt.id, attempts: attempt.attempt, error: waiting,
    }, gate), now);
    this.store.appendEvent(runId, "command_action_required", {
      nodeId: attempt.nodeId, attemptId: attempt.id, error: waiting,
    }, now);
    if (wait.rejected) this.memories.set(attempt.id, memory);
  }

  private current(runId: string, id: string) {
    const run = this.store.getRun(runId);
    if (!run) return;
    const { detail, gate } = decodeWorkflowRunLifecycle({ ...run, phase: run.currentPhase });
    if (run.status !== "blocked" || detail.kind !== "command_action_required" || detail.block.failedAttemptId !== id) return;
    const attempt = this.store.getAttempt(id);
    if (!attempt || attempt.state !== "error" || attempt.nodeId !== detail.block.nodeId || !this.store.hasInspectorReservation(id)) return;
    const parsed = z.object({ inspectorLogin: Wait }).safeParse(attempt.output);
    if (!parsed.success) return;
    const wait = parsed.data.inspectorLogin;
    const call = this.store.getLlmCall(wait.callId);
    if (call?.runId !== runId || call.nodeAttemptId !== id || call.purpose !== "inspector_review"
      || call.runner !== KEYCHAIN_PROVIDER || call.errorCode !== "provider_authentication_required" || call.state !== "failed") return;
    const submission = this.store.latestSubmissionMetadata(runId);
    if (submission?.id !== attempt.submissionId || submission.status !== "failed" ||
      this.store.latestAttemptForNode(submission.id, attempt.nodeId)?.id !== id) return;
    return { run, attempt, wait, gate };
  }

  private allowed(state: ReturnType<InspectorLoginRecovery["current"]>) {
    if (!state || !liveRun.allowsStart()) return false;
    const { run, attempt, wait } = state;
    const binding = this.store.getBinding(run.bindingId);
    const config = getInspectorConfig();
    return binding?.state === "active" && !disabledWorkflowMembers(run).includes(attempt.nodeId)
      && !this.unresolvedLease(attempt.submissionId, attempt.nodeId)
      && this.store.hasActiveRepositoryClaim(attempt.submissionId)
      && inspectorRunner(config).id === KEYCHAIN_PROVIDER
      && !localInspectorDenial(liveInspectorGrants(wait.automatic, config), this.policy(), binding.sessionCwd, binding.sessionRepoRoot);
  }

  async sweep(now: number, signal: AbortSignal, busy: (id: string) => boolean, changed: (runId: string) => void) {
    const waits = this.store.inspectorLoginWaits();
    const held = new Set(waits.map(wait => wait.id));
    for (const id of this.memories.keys()) if (!held.has(id) && this.store.getAttempt(id)?.state !== "queued")
      this.memories.delete(id);
    for (const { id, runId, retryAt } of waits) {
      if (retryAt > now || signal.aborted || busy(id) || this.checking.has(id)) continue;
      const state = this.current(runId, id);
      if (!state || state.attempt.retryAt !== retryAt) continue;
      this.checking.add(id);
      try {
        if (await this.check(state, Math.max(now, this.now()), signal)) changed(runId);
      } finally {
        this.checking.delete(id);
      }
    }
  }

  private async check(state: NonNullable<ReturnType<InspectorLoginRecovery["current"]>>, now: number, signal: AbortSignal) {
    const { run: { id: runId }, attempt: { id }, wait } = state;
    const source = this.source();
    const memory = this.memories.get(id) ?? new ReviewCredentialMemory(source, true);
    let usable = false;
    // A restart loses the rejected digest. Never persist it or guess that the copy changed.
    const canCheck = source && (!wait.rejected || this.memories.has(id));
    if (canCheck && now < wait.until && this.allowed(state)) {
      const probe = await memory.probeLogin(now + wait.timeoutMs);
      usable = probe === "ready";
      const at = Math.max(now, this.now());
      if (wait.refreshAt !== null && at >= wait.refreshAt && typeof probe === "number" && probe <= at
          && !signal.aborted && at < wait.until && this.allowed(this.current(runId, id))) {
        // Spend the single CLI invocation before starting it, including across restart.
        wait.refreshAt = null;
        this.store.rescheduleInspectorLogin(id, loginOutput(wait), Math.min(at + interval, wait.until), at);
        await tryClaudeRefresh(source, signal, wait.until - at);
        if (signal.aborted || !this.current(runId, id)) return false;
        usable = await memory.probeLogin(Math.max(at, this.now()) + wait.timeoutMs) === "ready";
      }
    }
    if (signal.aborted) return false;
    return this.store.transact(db => {
      const state = this.current(runId, id);
      if (!state) return false;
      const { attempt, gate } = state;
      const at = Math.max(now, this.now());
      if (at >= wait.until || !canCheck) {
        const exhausted = inspectorLoginExhausted;
        this.memories.delete(id);
        if (wait.automatic) exhaustInspectorLogin(db, id, wait.callId, exhausted);
        this.store.finishAttempt(id, { state: "error", error: exhausted,
          output: wait.automatic ? { inspectorCondition: "snapshot" } : null }, at);
        this.store.setRunState(runId, "blocked", "command_action_required", withInspectorGate({
          nodeId: attempt.nodeId, failedAttemptId: id, attempts: attempt.attempt, error: exhausted,
        }, gate), at);
        this.store.appendEvent(runId, "local_inspector_login_wait_ended", { attemptId: id, error: exhausted }, at);
        return true;
      }
      if (!usable || !this.allowed(state)) {
        this.store.rescheduleInspectorLogin(id, loginOutput(wait), Math.min(at + interval, wait.until), at);
        return true;
      }
      if (!this.store.reviveFailedSubmission(attempt.submissionId, runId, "command_action_required", at)) return false;
      memory.resume();
      this.memories.set(id, memory);
      this.store.finishAttempt(id, { state: "queued", output: { inspectorLoginResumed: true, rejected: wait.rejected } }, at);
      this.store.setRunState(runId, "running", "persona_review", gate ? withInspectorGate({}, gate) : null, at);
      this.store.appendEvent(runId, "local_inspector_login_resumed", { attemptId: id, nodeId: attempt.nodeId }, at);
      return true;
    });
  }
}
