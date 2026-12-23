import { createHash, randomBytes } from "node:crypto";
import {
  ForceLoss, WORKTREE_CLEANUP_ISSUE_LIMIT, ordinaryCleanupBlocker, parseCleanupIssueId, type CleanupPreviewRequest, type CleanupExecutionRequest,
  type CleanupReview, type CleanupTargetResult, type RecoveryIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import { ArchiveCaptureStore } from "../archives/capture-store.ts";
import type { ArchiveManager } from "../archives/manager.ts";
import { taskOwner } from "./owners.ts";
import type { pinEmptyLeftover } from "./empty-leftover.ts";
import type { WorktreeSweep } from "./automatic-cleanup.ts";
import {
  unresolvedCleanup, acceptCleanup, cleanupRequest, cleanupReceipt, finishCleanup, recordCleanupTarget,
} from "./cleanup-receipts.ts";
import { WorktreeOperationError, type WorktreeOperationsService } from "./operations.ts";
import { forceBlocker, forceOwners, removeReviewed, type ForceOwners, type ForcePin } from "./force-removal.ts";
import { pauseCleanupRetries, reserveWorktreeCleanup } from "./use-reservation.ts";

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
      for (const id of this.prepared.keys()) this.release(id);
    });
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
        if (issue.recovery.recoveryAction !== request.action ||
            unresolvedCleanup(issue.path, "", request.action, issue.recovery)) changed();
        const pause = pauseCleanupRetries(target.generation, () => this.prepared.get(request.requestId) === held);
        if (!pause) changed();
        held.resources.use(pause);
        const current = () => this.prepared.get(request.requestId) === held && this.now() < review.expiresAt &&
          this.enabled() && this.sweep.recoveryEnabled() && !this.operations.cleanupPending(issue.path) &&
          this.operations.cleanupRevision(issue) === held.revisions[0];
        let ready = false;
        if (request.action === "repair") {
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
            this.sweep.cleanupEpoch === epoch && this.enabled() && this.sweep.recoveryEnabled());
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

      acceptCleanup(held.selection, digest([held.selection, held.revisions, held.review.targets,
        [...held.force.values()].map(item => item.fingerprint)]), consent, held.review.targets, now);
      this.prepared.delete(requestId);
      clearTimeout(held.timer);
      using _resources = held.resources;
      this.sweep.receiptsChanged();
      let page: Map<string, RecoveryIssue> | undefined;
      try {
        await this.sweep.revalidateAttention();
        this.checkGate();
        if (this.sweep.cleanupEpoch === held.epoch) page = this.selectionPage(held.selection);
      } catch {
        // An unavailable inspection proves neither absence nor a successful effect.
      }
      for (const [position, target] of held.review.targets.entries()) {
        let result: CleanupTargetResult;
        try {
          result = await this.admit(target, held, position, page);
        } catch {
          result = { ...target, presence: "unknown", outcome: "failed", reason: "inspection" };
        }
        recordCleanupTarget(requestId, { ...result, updatedAt: this.now() });
      }
      if (held.selection.action !== "ordinary") {
        try { await this.sweep.revalidateAttention(); } catch { /* Results remain readable independently. */ }
      }
      const receipt = finishCleanup(requestId, this.now());
      this.sweep.receiptsChanged();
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
    const reason = ordinaryCleanupBlocker(issue);
    const owner = this.operations.leftovers;
    const candidate = owner?.ordinaryInspection(issue);
    using check = !held.selection.removeEmpty ? candidate?.pin() : null;
    const pin = candidate && (held.pin ?? check);
    const blocked = { ...target, outcome: "blocked", reason } as const;
    if (!pin && reason !== "reset" && reason !== "deletion") return blocked;
    using reservation = reserveWorktreeCleanup([issue.path]);
    if (!reservation || this.operations.cleanupPending(issue.path)) return { ...blocked, reason: "occupied" };
    if (!pin || !owner) return blocked;
    const current = () => {
      if (!live() || this.operations.cleanupPending(issue.path)) return false;
      const fresh = this.visible().get(target.id);
      return !!fresh && this.operations.cleanupRevision(fresh) === held.revisions[position];
    };
    const blocker = await owner.ordinaryBlocker(issue.path);
    if (!live()) return failed;
    if (!current() || !pin.current() || blocker === "changed") return skipped;
    if (blocker) return { ...blocked, reason: blocker };
    return { ...blocked, presence: "unregistered", reason: "capture" };
  }
}
