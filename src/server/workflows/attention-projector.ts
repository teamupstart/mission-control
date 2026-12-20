import { envVar } from "@shared/harness-runtime.mjs";
import { WORKFLOW_INBOX_CARDS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { workflowRunAttention, type WorkflowAttention } from "@shared/workflow-attention.ts";
import { WORKFLOW_CHECK_CLEANUP_UNRESOLVED_PHASE } from "@shared/workflow-lifecycle.ts";
import { workflowRunIsOpen, type WorkflowRunDetail, type WorkflowRunSummary } from "@shared/workflow.ts";
import { recoveryChoicesFor } from "@shared/workflow-recovery-moves.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import { getUiConfig } from "../ui-config.ts";
import type { WorkflowStore } from "./store.ts";

function thresholdMs(): number {
  const override = Number(envVar("WORKFLOW_STALL_MS"));
  return Number.isSafeInteger(override) && override > 0
    ? override : getUiConfig(false).inbox.workflowRuns.stallMinutes * 60_000;
}

function sameFacts(a: WorkflowRunSummary["attention"], b: WorkflowRunSummary["attention"]): boolean {
  return a === b || (!!a && !!b && a.need === b.need && a.stopKey === b.stopKey
    && a.since === b.since && a.cause === b.cause);
}

function candidate(run: WorkflowRunSummary): boolean {
  return workflowRunIsOpen(run.status) || run.status === "failed";
}

/**
 * Retain only the open and failed summaries shared with the registry. A normal run
 * publication always carries fresh state.
 * Session changes and the maintenance sweep publish only a change to those facts, without
 * running the manager's delivery, cleanup or notification work again.
 */
export class WorkflowAttentionProjector {
  private readonly candidates = new Map<string, WorkflowRunSummary>();
  private readonly working = new Set<string>();
  private readonly stoppedAt = new Map<string, number>();
  private threshold = 0;

  constructor(
    private readonly registry: Pick<Registry, "getSession" | "workflowRunSummaries" | "upsertWorkflowRun">,
    private readonly store: Pick<WorkflowStore, "getRunMetadata" | "runSummary">,
    private readonly detail: (id: string) => WorkflowRunDetail | null,
    private readonly enabled = () => featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID),
    private readonly now = Date.now,
  ) {}

  /** Called before the manager publishes a fresh summary, including the boot snapshot. */
  stamp(run: WorkflowRunSummary): WorkflowRunSummary {
    if (!this.enabled()) return run;
    if (!candidate(run)) {
      this.forget(run.id);
      return run;
    }
    this.threshold ||= thresholdMs();
    const stamped = { ...run, attention: this.verdict(run) };
    this.candidates.set(run.id, stamped);
    return stamped;
  }

  /** Pages and details reuse the published verdict, including between threshold ticks. */
  present(run: WorkflowRunSummary): WorkflowRunSummary {
    if (!this.enabled() || !candidate(run)) return run;
    const current = this.candidates.get(run.id);
    // A reattachment can change the owner during a page read without updating the run.
    const sameStop = current && current.bindingId === run.bindingId && current.bindingState === run.bindingState
      && current.sessionId === run.sessionId && current.noteKey === run.noteKey
      && current.status === run.status && current.phase === run.phase
      && current.round === run.round && current.updatedAt === run.updatedAt;
    return { ...run, attention: sameStop ? current.attention : null };
  }

  forget(runId: string): void {
    this.candidates.delete(runId);
    this.stoppedAt.delete(runId);
    this.working.delete(runId);
  }

  evaluate(runId: string): void {
    const previous = this.candidates.get(runId);
    if (!previous || !this.enabled()) return;
    const attention = this.verdict(previous, previous.attention);
    if (sameFacts(previous.attention, attention)) return;
    const next = { ...previous, attention };
    this.candidates.set(runId, next);
    this.registry.upsertWorkflowRun(next);
  }

  sessionChanged(sessionId: string): void {
    for (const run of this.candidates.values()) {
      if (run.sessionId === sessionId) this.evaluate(run.id);
    }
  }

  bindingChanged(bindingId: string): void {
    for (const run of this.candidates.values()) {
      if (run.bindingId !== bindingId) continue;
      const fresh = this.store.runSummary(run.id);
      if (!fresh) continue;
      const next = this.stamp(fresh);
      if (!sameFacts(run.attention, next.attention)) this.registry.upsertWorkflowRun(next);
    }
  }

  tick(): void {
    if (!this.enabled()) return;
    this.threshold = thresholdMs();
    for (const id of this.candidates.keys()) this.evaluate(id);
  }

  flagsChanged(): void {
    if (!this.enabled()) {
      for (const { attention: _, ...run } of this.candidates.values()) {
        this.forget(run.id);
        this.registry.upsertWorkflowRun(run);
      }
      return;
    }
    this.threshold = thresholdMs();
    for (const run of this.registry.workflowRunSummaries()) {
      if (!candidate(run)) continue;
      const next = this.stamp(run);
      if (!sameFacts(run.attention, next.attention)) this.registry.upsertWorkflowRun(next);
    }
  }

  private verdict(run: WorkflowRunSummary, previous?: WorkflowAttention | null): WorkflowAttention | null {
    const owner = run.sessionId ? this.registry.getSession(run.sessionId) : null;
    const now = this.now();
    // Some drivers can finish a long turn without another activity sample.
    if (owner?.state === "working") this.working.add(run.id);
    else if (this.working.delete(run.id)) this.stoppedAt.set(run.id, now);
    const session = owner && {
      id: owner.id, noteKey: noteKeyFor(owner), state: owner.state,
      lastActivity: Math.max(owner.lastActivity ?? 0, this.stoppedAt.get(run.id) ?? 0),
    };
    const ctx = { now, session: session ?? null, thresholdMs: this.threshold };
    if (!session || run.bindingState !== "active" || run.status !== "blocked") return workflowRunAttention(run, ctx);
    // Reuse a hard stop's offer between publications. Cleanup still needs its gate to
    // distinguish automatic retries from explicit requests when the threshold changes.
    const offerKey = previous?.need === "hard" ? previous.stopKey : undefined;
    if (offerKey && run.phase !== WORKFLOW_CHECK_CLEANUP_UNRESOLVED_PHASE) {
      return workflowRunAttention(run, { ...ctx, offerKey });
    }
    const metadata = this.store.getRunMetadata(run.id);
    if (!metadata) return null;
    const verdict = workflowRunAttention(run, { ...ctx, gateState: metadata.gateState, offerKey });
    if (!verdict || offerKey) return verdict;
    const detail = this.detail(run.id);
    const choices = detail && recoveryChoicesFor(detail);
    return choices ? { ...verdict, stopKey: choices.key } : verdict;
  }
}
