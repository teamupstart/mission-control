import { createHash, randomBytes } from "node:crypto";
import {
  ForceLoss, WORKTREE_CLEANUP_ISSUE_LIMIT, ordinaryCleanupBlocker, type CleanupPreviewRequest, type CleanupExecutionRequest,
  type CleanupReview, type CleanupTargetResult, type RecoveryIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import type { pinEmptyLeftover } from "./empty-leftover.ts";
import type { WorktreeSweep } from "./automatic-cleanup.ts";
import {
  acceptCleanup, cleanupRequest, cleanupReceipt, finishCleanup, recordCleanupTarget,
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

  forceChoices() {
    this.checkGate();
    return [...this.visible().values()].map(issue => ({
      id: issue.id, generation: issue.recovery.generation, blocker: forceBlocker(issue, this.owners),
    }));
  }

  cancel(request: CleanupExecutionRequest, context: string) {
    this.checkGate();
    const item = this.prepared.get(request.requestId);
    if (!item || item.context !== context || request.action !== "force" ||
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
      return this.freeze(request, context);
    });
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
    if (this.prepared.size >= 64) throw new WorktreeOperationError(503, "Too many open reviews.", "unavailable");
    if (request.action === "force") {
      const pins = [...this.prepared.values()].reduce((count, item) => count + item.force.size, 0);
      if (pins + request.targets.length > WORKTREE_CLEANUP_ISSUE_LIMIT) {
        throw new WorktreeOperationError(503, "Too many pinned worktrees. Close another review.", "unavailable");
      }
    }
    const page = this.visible();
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
        if (this.sweep.cleanupEpoch === held.epoch) page = this.visible();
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
      if (held.force.size) {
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
