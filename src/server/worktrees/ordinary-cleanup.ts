import { createHash, randomBytes } from "node:crypto";
import {
  ordinaryCleanupBlocker, type CleanupPreviewRequest, type CleanupExecutionRequest,
  type CleanupReview, type CleanupTargetResult, type RecoveryIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import type { pinEmptyLeftover } from "./empty-leftover.ts";
import type { WorktreeSweep } from "./automatic-cleanup.ts";
import {
  acceptCleanup, cleanupRequest, cleanupReceipt, finishCleanup, recordCleanupTarget,
} from "./cleanup-receipts.ts";
import { WorktreeOperationError, type WorktreeOperationsService } from "./operations.ts";
import { reserveWorktreeCleanup } from "./use-reservation.ts";

interface Prepared {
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
  ) {}

  private release(id: string) {
    const item = this.prepared.get(id);
    if (!item) return;
    this.prepared.delete(id);
    clearTimeout(item.timer);
    item.pin?.[Symbol.dispose]();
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

  preview(request: CleanupPreviewRequest, context: string): CleanupReview {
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
    const review = { requestId: request.requestId, action: request.action, targets,
      token: randomBytes(32).toString("hex"), expiresAt: now + 120_000 };
    const pin = request.removeEmpty && request.targets.length === 1
      ? this.operations.leftovers?.ordinaryInspection(page.get(request.targets[0]!.id)!)?.pin() ?? null : null;
    if (pin) targets[0]!.reason = "capture";
    const timer = setTimeout(() => this.release(request.requestId), 120_000).unref();
    this.prepared.set(request.requestId, { context, epoch, selection: request, review, revisions, pin, timer });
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

      acceptCleanup(held.selection, digest([held.selection, held.revisions]), consent, held.review.targets, now);
      this.prepared.delete(requestId);
      clearTimeout(held.timer);
      using _pin = held.pin;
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
