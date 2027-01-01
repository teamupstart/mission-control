import { createHash, randomBytes } from "node:crypto";
import {
  ForceLoss, WORKTREE_CLEANUP_ISSUE_LIMIT, ordinaryCleanupBlocker, parseCleanupIssueId, type CleanupPreviewRequest, type CleanupExecutionRequest,
  type CleanupRetryControl, type CleanupReview, type CleanupTargetResult, type RecoveryIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import { ordinaryGitBlocker } from "./cleanup-preview-facts.ts";
import { pauseRetry, resumeRetry } from "./cleanup-retry-policy.ts";
import { inTransaction } from "../db.ts";
import { ArchiveCaptureStore } from "../archives/capture-store.ts";
import type { ArchiveManager } from "../archives/manager.ts";
import { taskOwner } from "./owners.ts";
import { failureDetail } from "./case-discard.ts";
import { hibernatedTaskOwningAny } from "../hibernation/worktree-guard.ts";
import type { pinEmptyLeftover } from "./empty-leftover.ts";
import type { WorktreeSweep } from "./automatic-cleanup.ts";
import {
  activeRetries, claimRetry, saveRetry, settleRetry, recordOrdinaryFailure, stopRetries, type RetryOwner,
  unresolvedCleanup, acceptCleanup, cleanupRequest, cleanupReceipt, finishCleanup, recordCleanupTarget,
} from "./cleanup-receipts.ts";
import { WorktreeOperationError, type WorktreeOperationsService } from "./operations.ts";
import { forceBlocker, forceOwners, removeReviewed, type ForceOwners, type ForcePin } from "./force-removal.ts";
import { cleanupRetryPaused, pauseCleanupRetries, reserveWorktreeCleanup, worktreeCleanupReserved, worktreeUseReserved } from "./use-reservation.ts";

interface Prepared {
  resources: DisposableStack;
  force: Map<string, { pin: ForcePin; fingerprint: string }>;
  pin: ReturnType<typeof pinEmptyLeftover>;
  timer: NodeJS.Timeout;
  review: CleanupReview;
  selection: CleanupPreviewRequest;
  revisions: string[];
  epoch: number;
  context: string;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function changed(): never {
  throw new WorktreeOperationError(409, "Cleanup review expired or changed. Refresh and check again.", "changed");
}

/** A read-only check can never be upgraded into authority to remove a directory. */
export class OrdinaryCleanup {
  private readonly prepared = new Map<string, Prepared>();

  constructor(
    private readonly sweep: WorktreeSweep,
    private readonly operations: WorktreeOperationsService,
    private readonly enabled: () => boolean,
    private readonly now = Date.now,
    private readonly owners: ForceOwners = forceOwners,
    private readonly archives?: ArchiveManager,
  ) {
    sweep.onCleanupInvalidated(() => {
      this.disableRetries();
      for (const id of this.prepared.keys()) this.release(id);
    });
  }

  private rearm?: () => void;
  // The operations queue admits one claim at a time. Settle an abandoned
  // claim before admitting another, without repeating the checkout check.
  private interrupted?: { requestId: string; id: string; dueAt: number };

  connectRetries(rearm: () => void) {
    this.rearm = rearm;
    if (!this.enabled() || !this.sweep.recoveryEnabled()) this.disableRetries();
    rearm();
  }

  private disableRetries() {
    if (inTransaction(() => stopRetries(() => true, "disabled"))) this.rearm?.();
  }

  nextRetry() {
    if (this.interrupted) return this.interrupted.dueAt;
    let next: number | null = null;
    for (const { retry } of activeRetries()) {
      if (!retry.paused && retry.dueAt !== null && (next === null || retry.dueAt < next)) next = retry.dueAt;
    }
    return next;
  }

  private changedRetries() {
    this.rearm?.();
    this.sweep.receiptsChanged();
  }

  private pauseScheduled(held: Prepared) {
    const includes = (review: Prepared, row: RetryOwner) => review.selection.action !== "ordinary" &&
      review.review.targets.some(t => t.generation === row.target.generation);
    const paused = activeRetries().filter(row => includes(held, row));
    if (!paused.length) return;
    const newlyPaused = inTransaction(() => {
      let changed = false;
      for (const row of paused) {
        const retry = pauseRetry(row.retry);
        if (retry === row.retry) continue;
        saveRetry(row, retry);
        changed = true;
      }
      return changed;
    });
    held.resources.defer(() => {
      const current = activeRetries().filter(row => row.retry.paused &&
        paused.some(p => p.requestId === row.requestId && p.target.id === row.target.id) &&
        ![...this.prepared.values()].some(other => includes(other, row)));
      if (!current.length) return;
      inTransaction(() => {
        for (const row of current) {
          const fresh = this.sweep.cleanupTarget(row.target.id);
          const sameCase = fresh?.recovery.generation === row.target.generation &&
            fresh.recovery.occurrence === row.occurrence;
          saveRetry(row, resumeRetry(row.retry, sameCase));
        }
      });
      this.changedRetries();
    });
    if (newlyPaused) this.changedRetries();
  }

  private reconcileInterrupted() {
    if (!this.interrupted) return;
    const { requestId, id } = this.interrupted;
    try {
      settleRetry(requestId, id, null, this.now());
    } catch (error) {
      this.deferReconciliation(requestId, id);
      throw error;
    }
    this.interrupted = undefined;
    this.changedRetries();
  }

  private deferReconciliation(requestId: string, id: string) {
    this.interrupted = { requestId, id, dueAt: this.now() + 5_000 };
    this.rearm?.();
  }

  async runDueRetries() {
    // A disabled gate stops new checks but must not strand a previous claim.
    if (this.interrupted) await this.operations.exclusive(async () => this.reconcileInterrupted());
    if (!this.enabled() || !this.sweep.recoveryEnabled()) return this.disableRetries();
    const now = this.now();
    for (const [id, item] of this.prepared) {
      if (item.review.expiresAt <= now) this.release(id);
    }
    for (const { requestId, target, retry } of activeRetries()) {
      if (retry.paused || retry.dueAt === null || retry.dueAt > now) continue;
      await this.control({ requestId, id: target.id, generation: target.generation, slot: retry.slot, action: "retry" });
    }
  }

  async control(request: CleanupRetryControl) {
    const matches = (row: RetryOwner) => row.requestId === request.requestId && row.target.id === request.id &&
      row.target.generation === request.generation && row.retry.slot === request.slot;
    if (request.action === "stop") {
      // Stops need not wait for an already claimed check. Settlement reads the
      // current receipt again so that a concurrent stop always wins.
      if (inTransaction(() => stopRetries(matches, "stopped"))) this.changedRetries();
    } else {
      const receipt = await this.operations.exclusive(async () => {
        this.reconcileInterrupted();
        if (!this.enabled() || !this.sweep.recoveryEnabled()) return this.disableRetries();
        const epoch = this.sweep.cleanupEpoch;
        const row = inTransaction(() => {
          const owner = activeRetries().find(matches);
          if (!owner || cleanupRetryPaused(owner.target.generation)) return null;
          return claimRetry(owner, this.now());
        });
        if (!row) return;
        let finished;
        try {
          const result = await this.checkClaim(row, epoch);
          finished = settleRetry(request.requestId, request.id, result, this.now());
        } catch (error) {
          this.deferReconciliation(request.requestId, request.id);
          throw error;
        }
        this.changedRetries();
        return finished;
      });
      if (receipt) return receipt;
    }
    return cleanupReceipt(request.requestId);
  }

  private async checkClaim(row: RetryOwner, epoch: number) {
    this.changedRetries();
    const { target, revision } = row;
    const live = () => this.sweep.cleanupEpoch === epoch && this.enabled() && this.sweep.recoveryEnabled();
    try {
      await this.sweep.revalidateAttention();
      const issue = this.sweep.cleanupTarget(target.id);
      if (!live() || !issue || issue.recovery.generation !== target.generation ||
          issue.recovery.physical !== row.physical || this.operations.cleanupRevision(issue) !== revision) {
        return { ...target, presence: "unknown", outcome: "skipped", reason: "changed" } as const;
      }
      return await this.checkOrdinary(target, issue, revision, live, row.requestId);
    } catch {
      // Only the read-only ordinary check is eligible. A failed proof ends the sequence.
      return { ...target, presence: "unknown", outcome: "failed", reason: "inspection" } as const;
    }
  }

  private release(id: string) {
    const item = this.prepared.get(id);
    if (!item) return;
    this.prepared.delete(id);
    clearTimeout(item.timer);
    item.resources.dispose();
  }

  private checkGate() {
    if (!this.enabled() || !this.sweep.recoveryEnabled()) {
      for (const id of this.prepared.keys()) this.release(id);
      throw new WorktreeOperationError(404, "Cleanup recovery is disabled.", "unavailable");
    }
  }

  private visible() {
    const state = this.sweep.attentionState();
    if (state.capability !== "inspect" || state.revision === undefined) changed();
    return new Map(state.issues.filter((issue): issue is RecoveryIssue => !!issue.recovery)
      .map(issue => [issue.id, issue]));
  }

  private selectionPage(request: CleanupPreviewRequest) {
    const page = this.visible();
    if (request.action === "repair" || request.action === "recover") {
      const issue = this.sweep.recoveryTarget(request.targets[0]!.id);
      if (issue) page.set(issue.id, issue);
    }
    return page;
  }

  forceChoices() {
    this.checkGate();
    return [...this.visible().values()].map(issue => ({
      id: issue.id, generation: issue.recovery.generation, blocker: forceBlocker(issue, this.owners),
    }));
  }

  cancel(request: CleanupExecutionRequest, context: string) {
    this.checkGate();
    const item = this.prepared.get(request.requestId);
    if (!item || item.context !== context || request.action === "ordinary" ||
        item.review.action !== request.action || item.review.token !== request.token) changed();
    this.release(request.requestId);
  }

  async prepare(request: CleanupPreviewRequest, context: string) {
    if (request.action === "ordinary") return this.preview(request, context);
    const epoch = this.sweep.cleanupEpoch;
    return this.operations.exclusive(async () => {
      this.checkGate();
      await this.sweep.revalidateAttention();
      if (this.sweep.cleanupEpoch !== epoch) changed();
      const review = this.freeze(request, context);
      if (request.action === "force") return review;
      const held = this.prepared.get(request.requestId)!;
      if (review.targets[0]!.outcome === "ready") return review;
      try {
        const issue = this.selectionPage(request).get(request.targets[0]!.id)!;
        const target = review.targets[0]!;
        const checkout = request.action === "save" || request.action === "delete";
        if (unresolvedCleanup(issue.path, "", request.action, issue.recovery)) changed();
        if (checkout) {
          if (request.targets.length !== 1 || !request.checkoutRevision ||
              issue.recovery.checkout?.revision !== request.checkoutRevision) changed();
          // Save copies what Git can list, through the checkout's own provider. Delete needs neither.
          if (request.action === "save" && (!issue.recovery.previewKnown || !issue.recovery.checkout?.provider ||
              !this.operations.cleanupTaskCheckout)) changed();
        } else if (issue.recovery.recoveryAction !== request.action) changed();
        const pause = pauseCleanupRetries(target.generation, () => this.prepared.get(request.requestId) === held, target.path);
        if (!pause) changed();
        held.resources.use(pause);
        this.pauseScheduled(held);
        const current = () => this.prepared.get(request.requestId) === held && this.now() < review.expiresAt &&
          this.enabled() && this.sweep.recoveryEnabled() && !this.operations.cleanupPending(issue.path) &&
          this.operations.cleanupRevision(issue) === held.revisions[0];
        let ready = false;
        if (request.action === "delete") {
          // Execution repeats every owner's use checks. An unfinished archive is discarded with the checkout.
          ready = true;
          target.reason = "verified";
        } else if (checkout) {
          ready = !this.archives?.hasUnfinishedCapture(issue.path, issue.ownership.kind === "task" ? issue.ownership.taskId : undefined);
          target.reason = "archive";
        } else if (request.action === "repair") {
          const key = parseCleanupIssueId(issue.recovery.sourceId)?.key;
          const slot = key && this.operations.manager.store.slot(key);
          const owner = slot && slot.activeOwnerKey && taskOwner(slot.activeOwnerKey);
          if (!slot || !owner || issue.ownership.kind !== "task" || issue.ownership.taskId !== owner.taskId) changed();
          target.record = `Slot ${slot.ordinal} · lease ${slot.activeLeaseId} · task ${owner.taskId} · position ${owner.position}`;
          target.archiveIds = new ArchiveCaptureStore().forTask(owner.taskId)
            .filter(j => j.status !== "published" && j.status !== "deleted").map(j => j.archiveId);
          ready = await this.operations.repairRecord(issue, false, current);
          target.reason = "inspection";
        } else {
          const job = this.captureJob(issue);
          target.archiveIds = [job.archiveId];
          ready = !!this.archives && !!request.copy && request.copy.fingerprint === issue.recovery.submission?.fingerprint &&
            await this.archives.canRecoverSubmission(job, request.copy);
          target.reason = "invalidCopy";
        }
        if (ready && current()) {
          target.outcome = "ready";
          target.reason = "verified";
        } else this.release(request.requestId);
        return review;
      } catch (error) {
        this.release(request.requestId);
        throw error;
      }
    });
  }

  private captureJob(issue: RecoveryIssue) {
    const owner = issue.ownership;
    const taskId = owner.kind === "task" ? owner.taskId : owner.kind === "deleted-task" ? owner.formerTaskId : null;
    const matches = taskId && new ArchiveCaptureStore().forTask(taskId).filter(job =>
      job.archiveId === issue.recovery.submission?.archiveId && job.sourceUnavailable);
    if (!matches || matches.length !== 1) changed();
    return matches[0]!;
  }

  preview(request: CleanupPreviewRequest, context: string) {
    if (request.action !== "ordinary") changed();
    return this.freeze(request, context);
  }

  private freeze(request: CleanupPreviewRequest, context: string): CleanupReview {
    this.checkGate();
    const now = this.now();
    const epoch = this.sweep.cleanupEpoch;
    for (const [id, item] of this.prepared) {
      if (now >= item.review.expiresAt || item.epoch !== epoch) this.release(id);
    }
    if (cleanupRequest(request.requestId)) changed();
    const prior = this.prepared.get(request.requestId);
    if (prior) {
      if (context !== prior.context || digest(prior.selection) !== digest(request)) changed();
      return prior.review;
    }
    if (request.copy && [...this.prepared.values()].filter(item => item.selection.copy).length >= 4) {
      throw new WorktreeOperationError(503, "Close another recovery review.", "unavailable");
    }
    if (this.prepared.size >= 64) throw new WorktreeOperationError(503, "Too many open reviews.", "unavailable");
    if (request.action === "force") {
      const pins = [...this.prepared.values()].reduce((count, item) => count + item.force.size, 0);
      if (pins + request.targets.length > WORKTREE_CLEANUP_ISSUE_LIMIT) {
        throw new WorktreeOperationError(503, "Too many pinned worktrees. Close another review.", "unavailable");
      }
    }
    const page = this.selectionPage(request);
    const seen = new Set<string>();
    const revisions: string[] = [];
    const targets = request.targets.map(({ id, generation }): CleanupTargetResult => {
      const issue = page.get(id);
      if (!issue || issue.recovery.generation !== generation) changed();
      const identity = issue.recovery.physical ?? issue.path;
      if (identity && seen.has(identity)) changed();
      seen.add(identity);
      revisions.push(this.operations.cleanupRevision(issue));
      return {
        id, generation, caseId: issue.recovery.caseId, path: issue.path, repository: issue.repoRoot,
        kind: issue.targetKind, presence: issue.recovery.presence, outcome: "blocked",
        reason: ordinaryCleanupBlocker(issue), freedBytes: null, updatedAt: now,
      };
    });
    using resources = new DisposableStack();
    const force: Prepared["force"] = new Map();
    if (request.action === "force") {
      // Keep each target in its own function scope. On Node 24 the transpiled
      // using declarations can otherwise rethrow a previous iteration's error.
      targets.forEach(target => {
        const issue = page.get(target.id)!;
        try {
          const blocker = forceBlocker(issue, this.owners);
          if (blocker) { target.reason = blocker; return; }
          const pause = pauseCleanupRetries(target.generation, () => this.now() < now + 120_000 &&
            this.sweep.cleanupEpoch === epoch && this.enabled() && this.sweep.recoveryEnabled(), target.path);
          if (!pause) { target.reason = "occupied"; return; }
          using pending = new DisposableStack();
          pending.use(pause);
          using reservation = reserveWorktreeCleanup([target.path]);
          if (!reservation || this.operations.cleanupPending(target.path)) { target.reason = "occupied"; return; }
          const pin = this.owners[target.kind]!.pin(issue);
          if (typeof pin === "string") { target.reason = pin; return; }
          pending.use(pin);
          target.loss = ForceLoss.parse(pin.loss);
          force.set(target.id, { pin, fingerprint: pin.fingerprint });
          resources.use(pending.move());
          target.outcome = "ready";
          target.reason = "verified";
        } catch {
          target.reason = "inspection";
        }
      });
    }
    const review = { requestId: request.requestId, action: request.action, targets,
      token: randomBytes(32).toString("hex"), expiresAt: now + 120_000 };
    const pin = request.removeEmpty && request.targets.length === 1
      ? this.operations.leftovers?.ordinaryInspection(page.get(request.targets[0]!.id)!)?.pin() ?? null : null;
    if (pin) {
      resources.use(pin);
      targets[0]!.reason = "capture";
    }
    if (request.action === "force" && force.size === 0) return review;
    const timer = setTimeout(() => this.release(request.requestId), Math.max(0, review.expiresAt - this.now())).unref();
    this.prepared.set(request.requestId, { context, epoch, selection: request, review, revisions, pin, timer, force, resources: resources.move() });
    if (request.action === "force") this.pauseScheduled(this.prepared.get(request.requestId)!);
    return review;
  }

  execute(request: CleanupExecutionRequest, context: string) {
    this.checkGate();
    return this.operations.exclusive(async () => {
      this.checkGate();
      const { requestId } = request;
      const consent = digest([context, request]);
      const accepted = cleanupRequest(requestId);
      if (accepted) {
        if (consent !== accepted.consent_digest) changed();
        return cleanupReceipt(requestId) ?? changed();
      }
      const held = this.prepared.get(requestId);
      const now = this.now();
      if (!held || held.context !== context || held.epoch !== this.sweep.cleanupEpoch ||
          held.review.token !== request.token || held.review.action !== request.action || held.review.expiresAt <= now) changed();

      if (request.action === "ordinary") {
        const scheduled = new Set(activeRetries().map(row => row.target.generation));
        if (held.review.targets.some(t => cleanupRetryPaused(t.generation) || scheduled.has(t.generation))) changed();
      }
      acceptCleanup(held.selection, digest([held.selection, held.revisions, held.review.targets,
        [...held.force.values()].map(item => item.fingerprint)]), consent, held.review.targets, now);
      this.prepared.delete(requestId);
      clearTimeout(held.timer);
      using _resources = held.resources;
      this.sweep.receiptsChanged();
      let page: Map<string, RecoveryIssue> | undefined;
      // A Delete that failed says why on its row, whichever step threw.
      const why = (error: unknown) => held.selection.action === "delete" ? { detail: failureDetail(error) } : undefined;
      let unread: ReturnType<typeof why>;
      try {
        await this.sweep.revalidateAttention();
        this.checkGate();
        if (this.sweep.cleanupEpoch === held.epoch) page = this.selectionPage(held.selection);
      } catch (error) {
        // An unavailable inspection proves neither absence nor a successful effect.
        unread = why(error);
      }
      for (const [position, target] of held.review.targets.entries()) {
        let result: CleanupTargetResult;
        try {
          result = await this.admit(target, held, position, page);
          if (!page && result.outcome === "failed") result = { ...result, ...unread };
        } catch (error) {
          result = { ...target, presence: "unknown", outcome: "failed", reason: "inspection", ...why(error) };
        }
        const final = { ...result, updatedAt: this.now() };
        const issue = page?.get(target.id);
        if (issue && request.action === "ordinary" && final.outcome === "failed" &&
            held.epoch === this.sweep.cleanupEpoch && this.enabled() && this.sweep.recoveryEnabled() &&
            !this.sweep.cleanupDismissed(issue)) {
          recordOrdinaryFailure(requestId, final, issue.recovery, held.revisions[position]!);
        } else recordCleanupTarget(requestId, final);
      }
      if (held.selection.action !== "ordinary") {
        try { await this.sweep.revalidateAttention(); } catch { /* Results remain readable independently. */ }
      }
      const receipt = finishCleanup(requestId, this.now());
      this.changedRetries();
      return receipt;
    });
  }

  private async admit(target: CleanupTargetResult, held: Prepared, position: number,
    page?: Map<string, RecoveryIssue>): Promise<CleanupTargetResult> {
    const failed = { ...target, presence: "unknown", outcome: "failed", reason: "inspection" } as const;
    const skipped = { ...target, presence: "unknown", outcome: "skipped", reason: "changed" } as const;
    const live = () => this.enabled() && this.sweep.recoveryEnabled() && this.sweep.cleanupEpoch === held.epoch &&
      this.now() < held.review.expiresAt && this.sweep.attentionState().capability === "inspect";
    if (held.selection.action === "force") {
      const reviewed = held.force.get(target.id);
      if (!reviewed || target.outcome !== "ready") return target;
      if (!page || !live()) return skipped;
      using reservation = reserveWorktreeCleanup([target.path]);
      if (!reservation) return { ...target, outcome: "blocked", reason: "occupied" };
      const current = () => {
        if (!live() || this.operations.cleanupPending(target.path)) return false;
        const fresh = this.visible().get(target.id);
        return !!fresh && this.operations.cleanupRevision(fresh) === held.revisions[position] &&
          !forceBlocker(fresh, this.owners, held.selection.requestId);
      };
      if (!current()) return skipped;
      // Keep the reservation until asynchronous inspection and removal finish.
      return await removeReviewed(target, reviewed.pin, reviewed.fingerprint, current, row => {
        recordCleanupTarget(held.selection.requestId, { ...row, updatedAt: this.now() });
        this.sweep.receiptsChanged();
      });
    }
    if (!page || !live()) return failed;
    const issue = page.get(target.id);
    if (!issue || this.operations.cleanupRevision(issue) !== held.revisions[position]) return skipped;
    if (held.selection.action === "delete") {
      const { requestId, checkoutRevision } = held.selection;
      const current = () => live() && !this.operations.cleanupPending(issue.path) &&
        !unresolvedCleanup(issue.path, requestId, "delete") &&
        this.visible().get(issue.id)?.recovery.checkout?.revision === checkoutRevision;
      if (target.outcome !== "ready" || issue.recovery.checkout?.revision !== checkoutRevision || !current()) return skipped;
      recordCleanupTarget(requestId, { ...target, outcome: "running", updatedAt: this.now() });
      try {
        return { ...target, ...await this.operations.discardCase(issue, requestId, this.sweep.holding, current) };
      } catch (error) {
        // Removal may have started, so the outcome stays uncertain. The row still says what failed.
        return { ...target, outcome: "uncertain", reason: "uncertain", detail: failureDetail(error) };
      }
    }
    if (held.selection.action === "save") {
      const { requestId, checkoutRevision } = held.selection;
      const cleanup = this.operations.cleanupTaskCheckout;
      const taskId = issue.ownership.kind === "task" ? issue.ownership.taskId : undefined;
      const current = () => live() && !this.operations.cleanupPending(issue.path) &&
        !hibernatedTaskOwningAny({ taskId: taskId ?? null, paths: [issue.path] }) &&
        !unresolvedCleanup(issue.path, requestId) && !this.archives?.hasUnfinishedCapture(issue.path, taskId) &&
        this.visible().get(issue.id)?.recovery.checkout?.revision === checkoutRevision;
      if (!cleanup || !checkoutRevision || issue.recovery.checkout?.revision !== checkoutRevision ||
          target.outcome !== "ready" || !current()) return skipped;
      recordCleanupTarget(requestId, { ...target, outcome: "running", updatedAt: this.now() });
      try {
        return await cleanup(issue, target, current);
      } catch {
        return { ...target, outcome: "uncertain", reason: "uncertain" };
      }
    }
    if (held.selection.action === "repair" || held.selection.action === "recover") {
      const { action, requestId, copy } = held.selection;
      const current = () => live() && !this.operations.cleanupPending(issue.path) &&
        !unresolvedCleanup(issue.path, requestId, action, issue.recovery) &&
        this.operations.cleanupRevision(issue) === held.revisions[position];
      if (target.outcome !== "ready" || action !== issue.recovery.recoveryAction || !current()) return skipped;
      recordCleanupTarget(requestId, { ...target, outcome: "running", updatedAt: this.now() });
      try {
        if (action === "repair") {
          return await this.operations.repairRecord(issue, true, current)
            ? { ...target, outcome: "repaired", reason: "repaired" } : skipped;
        }
        const job = this.captureJob(issue);
        const archives = this.archives;
        if (!job.taskId || !copy || !archives) return skipped;
        let attempted = false;
        const ok = await this.operations.withArchiveRecovery(job.taskId, issue.path, async () => {
          if (!current()) return false;
          attempted = true;
          return archives.recoverSubmission(job, copy, current);
        });
        if (!attempted) return { ...target, outcome: "blocked", reason: "occupied" };
        return ok ? { ...target, outcome: "recovered", reason: "recovered" }
          : { ...target, outcome: "failed", reason: "invalidCopy" };
      } catch {
        return { ...target, outcome: "uncertain", reason: "uncertain" };
      }
    }
    return this.checkOrdinary(target, issue, held.revisions[position]!, live, held.selection.requestId, held);
  }

  private async checkOrdinary(target: CleanupTargetResult, issue: RecoveryIssue, revision: string,
    live: () => boolean, requestId: string, held?: Prepared): Promise<CleanupTargetResult> {
    const failed = { ...target, presence: "unknown", outcome: "failed", reason: "inspection" } as const;
    const skipped = { ...failed, outcome: "skipped", reason: "changed" } as const;
    const reason = ordinaryCleanupBlocker(issue);
    const owner = this.operations.leftovers;
    const candidate = owner?.ordinaryInspection(issue);
    using check = !held?.selection.removeEmpty ? candidate?.pin() : null;
    const pin = candidate && (held?.pin ?? check);
    const blocked = { ...target, outcome: "blocked", reason } as const;
    const inspectable = reason === "reset" || reason === "deletion" || reason === "branch";
    if (!pin && !inspectable) return blocked;
    if (unresolvedCleanup(issue.path, requestId)) return { ...blocked, reason: "uncertain" };
    const paths = [issue.path];
    const competing = () => worktreeCleanupReserved(paths) || this.operations.cleanupPending(issue.path);
    if (worktreeUseReserved(paths)) return { ...blocked, reason: "occupied" };
    if (!held?.selection.removeEmpty && issue.recovery.physical && issue.recovery.previewKnown && inspectable) {
      if (this.archives?.hasUnfinishedCapture(issue.path)) return { ...blocked, reason: "archive" };
      const git = issue.recovery.presence === "registered" ? await ordinaryGitBlocker(issue.path) : null;
      if (git === "inspection") return failed;
      if (git || competing()) {
        if (await this.operations.cleanupOccupied(issue) || worktreeUseReserved(paths)) {
          return { ...blocked, reason: "occupied" };
        }
        const fresh = this.sweep.cleanupTarget(issue.id);
        if (!live() || !fresh || this.operations.cleanupRevision(fresh) !== revision) return skipped;
        if (this.archives?.hasUnfinishedCapture(issue.path)) return { ...blocked, reason: "archive" };
        if (git || competing()) return { ...target, outcome: "failed", reason: git ?? "contention" };
      }
    }
    using reservation = reserveWorktreeCleanup(paths);
    if (!reservation || this.operations.cleanupPending(issue.path)) return { ...blocked, reason: "occupied" };
    if (!pin || !owner) return blocked;
    const current = () => {
      if (!live() || this.operations.cleanupPending(issue.path)) return false;
      if (hibernatedTaskOwningAny({
        taskId: issue.ownership.kind === "task" ? issue.ownership.taskId : null,
        paths: [issue.path],
      })) return false;
      const fresh = this.sweep.cleanupTarget(target.id);
      return !!fresh && this.operations.cleanupRevision(fresh) === revision;
    };
    const blocker = await owner.ordinaryBlocker(issue.path);
    if (!live()) return failed;
    if (!current() || !pin.current() || blocker === "changed") return skipped;
    if (blocker) return { ...blocked, reason: blocker };
    return { ...blocked, presence: "unregistered", reason: "capture" };
  }
}
