import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { taskRepoRefs, type TaskRepoRef } from "@shared/task-repos.ts";
import type { Task } from "@shared/types.ts";
import { getTask, inTransaction, openDb, upsertTask } from "../db.ts";
import { releasedTaskResources } from "../dispatcher.ts";
import { FIXED_OS_EXECUTABLES } from "../executables/catalog.ts";
import { locateExecutable } from "../executables/locator.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { managedCleanupMode, managedCleanupPermits, REPORT_ONLY_RETURN_HOLD, type ManagedCleanupMode } from "../managed-cleanup-mode.ts";
import { endObligationShutdownVerified, reservedCheckoutCurrent, taskCheckoutGeneration } from "../managed-episodes.ts";
import { storageUnitTouched, type StorageReason, type StorageUnitSink } from "../storage-unit-sink.ts";
import { run } from "../util/exec.ts";
import type { WorktreeManager } from "../worktrees/manager.ts";
import { inspectWorktreeOccupancy, describeWorktreeOccupants } from "../worktrees/occupancy.ts";
import type { WorktreeSlotRow } from "../worktrees/store.ts";
import { acquireManagedWriteExclusion, type AcquireWriteExclusion, type WriteExclusion } from "../worktrees/write-exclusion.ts";
import { readSourceState, RecoveryHold, SAFE_GIT_CONFIG } from "./git.ts";
import { intentBindsEvidence } from "./return-intents.ts";
import { recoveryRoot, type HeldRecoveryEvidence, type RecoveryDiffWorker, type RecoveryEvidence, type RecoveryEvidenceRefusal } from "./worker.ts";
import { processLifetime } from "../platform/process-lifetime.ts";

/**
 * Guarded return of an ended managed episode's owned checkouts (Phase 3).
 *
 * Each owned checkout generation of an explicitly ended episode carries one return obligation.
 * The coordinator settles it only when every guard holds at once: a permitting cleanup mode, the
 * same incarnation's verified shutdown, the episode still owning that exact generation, Phase 2's
 * verified recovery evidence (a published item held present, or an empty proof) whose fingerprint
 * the checkout still matches, and the provider's write exclusion (see `write-exclusion.ts`). It
 * then persists a write-ahead intent naming the exact lease or Git registration, the evidence and
 * the worker that may act on it, and only then lets the provider reset or remove anything.
 *
 * A native return publishes availability and an immutable release receipt in one transaction;
 * replay settles from that receipt, never from the slot's mutable fields, so a later tenant of
 * the same slot is never touched. A disposable removal binds its Git worker's process group to
 * the intent before Git can start, and a restart settles it only after positively confirming
 * that group has exited and classifying what Git and the filesystem now hold at that path.
 *
 * Anything missing is a visible hold with the precise reason, kept across restart. Holds retry
 * on a schedule and on the operator's Retry. On ordinary storage the provider refuses write
 * exclusion, so the delivered contract there is the hold itself: the checkout stays in place.
 */

export type ReturnStep = "exclusion" | "intent" | "release" | "remove" | "settle";

export interface ManagedReturnOptions {
  storageUnitSink?: StorageUnitSink;
  worktrees?: Pick<WorktreeManager, "lookupLease" | "release" | "returningLease">;
  evidence: Pick<RecoveryDiffWorker, "evidenceForReturn" | "revalidateEvidence">;
  exclusion?: AcquireWriteExclusion;
  mode?: () => ManagedCleanupMode;
  now?: () => number;
  /** The repository-serialized cleanup queue. Absent: run inline (tests). */
  enqueue?: (key: `episode:${string}`, repoRoots: readonly string[], run: () => Promise<void>) => boolean;
  /** Publish a task row this coordinator updated, after its transaction committed. */
  publishTask?: (task: Task, displaced: readonly string[]) => void;
  /** Occupancy of a disposable checkout. Defaults to the shared process inspection. */
  occupancy?: (path: string) => Promise<string | null>;
  onStep?: (step: ReturnStep, detail: string) => void;
  /** The fenced `git worktree remove`. Tests wrap the real one to observe its arguments. */
  removeWorktree?: typeof fencedGitRemove;
  /** Test seam: pause or fail between named phases. A throw stands in for a daemon crash. */
  checkpoint?: (name: string, id: string) => void | Promise<void>;
}

interface ObligationRow {
  episode_id: string; repo_root: string; path: string; generation: string; end_session_id: string | null;
  shutdown_at: number | null; shutdown_session_id: string | null; return_hold: string | null;
}

interface IntentRow {
  id: string; episode_id: string; repo_root: string; generation: string; provider: string; path: string;
  pool_id: string | null; slot_id: string | null; lease_id: string | null; owner_key: string | null; registration: string | null;
  fingerprint: string; evidence_id: string; evidence_kind: string; evidence_digest: string | null; evidence_expires_at: number | null;
  writer: string; worker_pid: number | null; worker_started_at: number | null; state: string; reason: string | null;
}

const HOLD_RETRY_MS = 5 * 60_000;
const GIT_TIMEOUT_MS = 2 * 60_000;

class ReturnInterrupted extends Error {}

export class ManagedReturnCoordinator {
  /** This daemon incarnation. An intent written by another one has no live in-process writer. */
  readonly writer = randomUUID();
  private readonly options: ManagedReturnOptions;
  private readonly exclusion: AcquireWriteExclusion;
  private readonly mode: () => ManagedCleanupMode;
  private readonly now: () => number;
  private readonly heldUntil = new Map<string, number>();
  private running: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(options: ManagedReturnOptions) {
    this.options = options;
    this.exclusion = options.exclusion ?? acquireManagedWriteExclusion;
    this.mode = options.mode ?? (() => managedCleanupMode());
    this.now = options.now ?? Date.now;
  }

  start(intervalMs: number): void {
    const tick = () => { void this.tick().catch(error => console.error("[managed return] pass failed:", error)); };
    tick();
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  /** One serialized pass over every pending return obligation. */
  tick(): Promise<void> {
    this.running ??= this.pass().finally(() => { this.running = null; });
    return this.running;
  }

  /**
   * The operator's Retry: once any active pass has finished (so a hold it records cannot
   * reinstate the backoff afterwards), forget this episode's backoff and run a pass over this
   * episode alone, resolving when its own checkouts have been attempted.
   */
  async retry(episodeId: string): Promise<void> {
    while (this.running) await this.running;
    // No await from here until the pass is installed, so no scheduled pass can start in between.
    for (const key of this.heldUntil.keys()) if (key.startsWith(`${episodeId}\0`)) this.heldUntil.delete(key);
    const pass = this.pass(episodeId).finally(() => { if (this.running === pass) this.running = null; });
    this.running = pass;
    await pass;
  }

  private db(): DatabaseSync { return openDb(); }

  private async pass(episodeId?: string): Promise<void> {
    const rows = this.db().prepare(`SELECT c.episode_id, c.repo_root, c.path, c.generation, c.end_session_id, c.shutdown_at,
        c.shutdown_session_id, c.return_hold
      FROM managed_episode_checkouts c JOIN managed_episodes e ON e.id=c.episode_id
      WHERE c.end_requested_at IS NOT NULL AND c.return_state IS NULL AND e.refusal IS NULL AND e.disposition IS NOT NULL
        AND (? IS NULL OR c.episode_id=?)
      ORDER BY c.end_requested_at`).all(episodeId ?? null, episodeId ?? null) as unknown as ObligationRow[];
    const jobs: Promise<void>[] = [];
    for (const row of rows) {
      if (this.stopped) break;
      const key = `${row.episode_id}\0${row.repo_root}`;
      if ((this.heldUntil.get(key) ?? 0) > this.now()) continue;
      let settle!: () => void;
      const done = new Promise<void>(r => { settle = r; });
      const job = async () => {
        try { await this.returnOne(row, key); } catch (error) {
          if (!(error instanceof ReturnInterrupted)) {
            this.hold(row, `Checkout return failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`, key);
          }
        } finally { settle(); }
      };
      const enqueue = this.options.enqueue;
      if (!enqueue) { await job(); continue; }
      if (enqueue(`episode:${row.episode_id}:${row.repo_root}`, [row.repo_root], job)) jobs.push(done);
    }
    await Promise.all(jobs);
  }

  private async crashPoint(name: string, id: string): Promise<void> {
    try { await this.options.checkpoint?.(name, id); } catch (error) { throw new ReturnInterrupted(String(error)); }
  }

  private step(step: ReturnStep, detail: string): void { this.options.onStep?.(step, detail); }

  private hold(row: Pick<ObligationRow, "episode_id" | "repo_root" | "generation">, reason: string | null, backoff?: string): void {
    this.db().prepare(`UPDATE managed_episode_checkouts SET return_hold=? WHERE episode_id=? AND repo_root=? AND generation=?
      AND return_state IS NULL AND return_hold IS NOT ?`).run(reason, row.episode_id, row.repo_root, row.generation, reason);
    if (backoff && reason) this.heldUntil.set(backoff, this.now() + HOLD_RETRY_MS);
  }

  private openIntent(row: ObligationRow): IntentRow | undefined {
    return this.db().prepare("SELECT * FROM managed_return_intents WHERE episode_id=? AND repo_root=? AND generation=? AND state='authorized'")
      .get(row.episode_id, row.repo_root, row.generation) as unknown as IntentRow | undefined;
  }

  private async returnOne(row: ObligationRow, key: string): Promise<void> {
    // A release receipt committed with availability settles its own obligation, even after the
    // slot has gone to another tenant. Accounting still waits for a permitting mode.
    const receipt = this.db().prepare(`SELECT intent_id FROM managed_release_receipts WHERE episode_id=? AND repo_root=?
      AND generation=? AND settled_at IS NULL`).get(row.episode_id, row.repo_root, row.generation);
    if (!managedCleanupPermits(this.mode())) { this.hold(row, REPORT_ONLY_RETURN_HOLD); return; }
    if (receipt) { this.settle(row, String(receipt.intent_id)); return; }
    if (!endObligationShutdownVerified(row)) { this.hold(row, null); return; }
    const intent = this.openIntent(row);
    if (intent?.provider === "git") { await this.replayRemoval(row, intent, key); return; }
    if (!reservedCheckoutCurrent(row.episode_id, row.repo_root, row.path, row.generation)) {
      this.hold(row, "The checkout's owner or generation changed after the end request. It is kept in place for inspection.", key);
      return;
    }
    const held = this.options.evidence.evidenceForReturn(row.episode_id, row.repo_root, row.generation);
    if (!held.ok) {
      // Capture still pending is not a hold; an expired or unusable item is, and stays one.
      const reason = EVIDENCE_REFUSAL_HOLDS[held.refusal];
      this.hold(row, reason, reason ? key : undefined);
      return;
    }
    try {
      const ref = this.taskRef(row);
      if (!ref?.provider || (ref.provider !== "mission" && ref.provider !== "git")) {
        this.hold(row, `Guarded return is not available for the ${ref?.provider ?? "unknown"} provider. The checkout is kept.`, key);
        return;
      }
      this.step("exclusion", row.path);
      const acquired = await this.exclusion({ provider: ref.provider, repoRoot: row.repo_root, path: row.path,
        episodeId: row.episode_id, generation: row.generation });
      if (!acquired.ok) { this.hold(row, exclusionRefusedHold(acquired.reason, held.evidence), key); return; }
      try {
        if (ref.provider === "mission") await this.returnNative(row, ref, held.evidence, acquired.exclusion, intent, key);
        else await this.removeDisposable(row, ref, held.evidence, acquired.exclusion, key);
      } finally { await acquired.exclusion.release(); }
    } finally { held.release(); }
  }

  private taskRef(row: Pick<ObligationRow, "episode_id" | "repo_root" | "path">): (TaskRepoRef & { taskId: string }) | null {
    const episode = this.db().prepare("SELECT task_id FROM managed_episodes WHERE id=?").get(row.episode_id);
    const task = episode?.task_id ? getTask(String(episode.task_id)) : null;
    const ref = task ? taskRepoRefs(task).find(r => r.repoRoot === row.repo_root && r.worktreePath === row.path) : undefined;
    return task && ref ? { ...ref, taskId: task.id } : null;
  }

  /** Every guard, rechecked at each provider boundary: before reset, before publication, before Git starts. */
  private guard(row: ObligationRow, evidence: HeldRecoveryEvidence, exclusion: WriteExclusion, intentId: string | null): string | null {
    if (!managedCleanupPermits(this.mode())) return REPORT_ONLY_RETURN_HOLD;
    if (!exclusion.valid()) return "The provider no longer guarantees exclusive maintenance access to this checkout. It is kept in place.";
    if (!reservedCheckoutCurrent(row.episode_id, row.repo_root, row.path, row.generation))
      return "The checkout's owner or generation changed during return. It is kept in place for inspection.";
    // The recovery worker owns evidence identity: eligibility, capture, fingerprint and digest.
    if (!this.options.evidence.revalidateEvidence(evidence, this.now()))
      return "The recovery evidence expired or changed before the checkout could be returned. It is kept.";
    if (intentId && !this.db().prepare("SELECT 1 FROM managed_return_intents WHERE id=? AND state='authorized' AND writer=?").get(intentId, this.writer))
      return "This return attempt was superseded.";
    return null;
  }

  /**
   * Read the checkout's fingerprint into private scratch; null when it matches the evidence. This
   * is the first read of the checkout on every return path, native and disposable, so it refuses
   * first any checkout whose Git would run an external filter, its own or a submodule's: the reads
   * and the removal after it must not execute repository-configured programs that could write
   * bytes the recovery item never captured.
   */
  private async fingerprintChange(path: string, evidence: RecoveryEvidence, expected = evidence.fingerprint): Promise<string | null> {
    const preflight = await gitInspectionHold(path);
    if (preflight) return preflight;
    const scratch = join(recoveryRoot(), "return-scratch", randomUUID());
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    try {
      const state = await readSourceState(path, scratch, "return");
      return state.fingerprint === expected ? null
        : "The checkout changed after its recovery diff was saved. It is kept in place; review it and retry.";
    } catch (error) {
      return error instanceof RecoveryHold ? error.message : `The checkout could not be read before return: ${String(error)}`;
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  }

  private authorize(row: ObligationRow, provider: "mission" | "git", evidence: HeldRecoveryEvidence,
    fields: { pool_id?: string; slot_id?: string; lease_id?: string; owner_key?: string; registration?: string }): string {
    const id = randomUUID();
    this.db().prepare(`INSERT INTO managed_return_intents(id,episode_id,repo_root,generation,provider,path,pool_id,slot_id,lease_id,owner_key,
        registration,fingerprint,evidence_id,evidence_kind,evidence_digest,evidence_expires_at,writer,state,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'authorized',?)`).run(id, row.episode_id, row.repo_root, row.generation, provider, row.path,
      fields.pool_id ?? null, fields.slot_id ?? null, fields.lease_id ?? null, fields.owner_key ?? null, fields.registration ?? null,
      evidence.fingerprint, evidence.captureId, evidence.kind, evidence.digest, evidence.expiresAt,
      this.writer, this.now());
    this.step("intent", id);
    return id;
  }

  // ---- native pool slots ----------------------------------------------------------------

  private async returnNative(row: ObligationRow, ref: TaskRepoRef & { taskId: string }, evidence: HeldRecoveryEvidence,
    exclusion: WriteExclusion, prior: IntentRow | undefined, key: string): Promise<void> {
    const worktrees = this.options.worktrees;
    if (!worktrees) { this.hold(row, "The native worktree allocator is unavailable. The checkout is kept.", key); return; }
    if (!ref.worktreeLeaseId) { this.hold(row, "The native checkout has no recorded lease. It is kept in place.", key); return; }
    const owner = { kind: "task" as const, key: `${ref.taskId}:${ref.position}` };
    const lookup = worktrees.lookupLease({ leaseId: ref.worktreeLeaseId, path: row.path, owner });
    if (lookup.state !== "active") {
      // Without the receipt (checked first) a released or re-leased slot is not this obligation's
      // to settle; leave the current tenant untouched.
      this.hold(row, "The slot no longer holds this checkout's lease and no release receipt names it. It is held for inspection.", key);
      return;
    }
    const resuming = worktrees.returningLease(lookup.lease);
    if (prior && (prior.lease_id !== lookup.lease.leaseId || prior.slot_id !== lookup.lease.slotId)) {
      this.hold(row, "An earlier return attempt names a different lease. The slot is held for inspection.", key);
      return;
    }
    // Any reused intent, whether or not the pool already marked the slot returning, must name the
    // evidence held now: its receipt is written from that authorization.
    if ((resuming || prior) && (!prior || !intentBindsEvidence(prior, evidence))) {
      this.hold(row, "An interrupted return cannot be matched to its original recovery evidence. The slot stays quarantined.", key);
      return;
    }
    if (resuming) {
      // The slot was authorized and may be partly reset. Its current files are no longer the
      // evidence's, and exclusion lapsed when the earlier attempt ended, so nothing establishes
      // what was written since. Continue only toward the recorded target under the original
      // evidence, and only as accounting: the release below refuses any cleanup still to run.
      // That release still inspects the slot with Git, so the shared preflight runs first.
      const preflight = await gitInspectionHold(row.path);
      if (preflight) { this.hold(row, preflight, key); return; }
    } else {
      const changed = await this.fingerprintChange(row.path, evidence);
      if (changed) { this.hold(row, changed, key); return; }
    }
    const blocked = this.guard(row, evidence, exclusion, null);
    if (blocked) { this.hold(row, blocked, key); return; }
    let intentId: string;
    if (prior) {
      this.db().prepare("UPDATE managed_return_intents SET writer=? WHERE id=? AND state='authorized'").run(this.writer, prior.id);
      intentId = prior.id;
    } else {
      intentId = this.authorize(row, "mission", evidence, { pool_id: lookup.lease.poolId, slot_id: lookup.lease.slotId,
        lease_id: lookup.lease.leaseId, owner_key: owner.key });
    }
    await this.crashPoint("native:authorized", intentId);
    const guard = async () => this.guard(row, evidence, exclusion, intentId);
    this.step("release", intentId);
    const released = await worktrees.release(lookup.lease, {
      ownerAuthorized: true,
      beforeReset: guard,
      // Exclusion, ownership, evidence and supersession hold for the reset tree too, so the guard
      // also stands between the reset and Lease-owned slot state's deletion of the lease output.
      beforeLeaseCleanup: guard,
      beforePublish: async () => { await this.crashPoint("native:verified", intentId); return guard(); },
      releaseReceipt: (slot, db) => this.writeReceipt(db, slot, row, intentId),
      accountingOnly: resuming,
    });
    await this.crashPoint("native:published", intentId);
    if (released.outcome === "released") { this.settle(row, intentId); return; }
    if (released.outcome === "alreadyReleased") {
      // Only this obligation's own receipt may settle it.
      const own = this.db().prepare("SELECT 1 FROM managed_release_receipts WHERE intent_id=?").get(intentId);
      if (own) this.settle(row, intentId);
      else this.hold(row, "The slot reports this lease released but no receipt names this return. It is held for inspection.", key);
      return;
    }
    this.hold(row, `The pool kept this checkout: ${released.reason}`, key);
  }

  private writeReceipt(db: DatabaseSync, slot: WorktreeSlotRow, row: ObligationRow, intentId: string): void {
    db.prepare(`INSERT INTO managed_release_receipts(pool_id,slot_id,lease_id,owner_key,generation,episode_id,repo_root,intent_id,released_at)
      SELECT pool_id,slot_id,lease_id,owner_key,?,?,?,id,? FROM managed_return_intents
      WHERE id=? AND state='authorized' AND slot_id=? AND lease_id=? AND owner_key=?`)
      .run(row.generation, row.episode_id, row.repo_root, this.now(), intentId, slot.id, slot.lastReleasedLeaseId, slot.lastReleasedOwnerKey);
    if (!db.prepare("SELECT 1 FROM managed_release_receipts WHERE intent_id=?").get(intentId))
      throw new Error("the release receipt does not match the authorized return");
  }

  // ---- disposable Git worktrees -----------------------------------------------------------

  /** The worktree's administrative registration directory and its identity: this generation's marker. */
  private registration(path: string): string | null {
    try {
      const pointer = readFileSync(join(path, ".git"), "utf8").match(/^gitdir: (.+)$/m)?.[1]?.trim();
      if (!pointer) return null;
      const admin = isAbsolute(pointer) ? pointer : resolve(path, pointer);
      return `${admin}\0${registrationIdentity(admin)}`;
    } catch { return null; }
  }

  /** Registered worktrees of the repository, keyed by path, with their locked flag. */
  private async registered(repoRoot: string): Promise<Map<string, { locked: boolean }> | null> {
    const listed = await run("git", [...SAFE_GIT_CONFIG, "-C", repoRoot, "worktree", "list", "--porcelain"], { env: isolatedGitEnvironment(), timeoutMs: GIT_TIMEOUT_MS });
    if (listed.code !== 0 || listed.outcomeUnknown) return null;
    const out = new Map<string, { locked: boolean }>();
    let current: string | null = null;
    for (const line of listed.stdout.split("\n")) {
      if (line.startsWith("worktree ")) { current = canonical(line.slice(9)); out.set(current, { locked: false }); }
      else if (current && (line === "locked" || line.startsWith("locked "))) out.get(current)!.locked = true;
    }
    return out;
  }

  /** Git-state preconditions for removing this exact registered generation. Null when all hold. */
  private async disposableBlocker(row: ObligationRow, evidence: HeldRecoveryEvidence): Promise<string | null> {
    const registered = await this.registered(row.repo_root);
    if (!registered) return "The repository's worktree registrations could not be read. The checkout is kept.";
    const entry = registered.get(canonical(row.path));
    if (!entry) return "Git no longer registers this checkout at its recorded path. It is kept in place for inspection.";
    if (entry.locked) return "The worktree is locked. Unlock it or remove it yourself.";
    const admin = this.registration(row.path)?.split("\0")[0];
    if (!admin) return "The checkout's Git registration could not be identified. It is kept in place.";
    for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"]) {
      if (existsSync(join(admin, name))) return "A Git operation is in progress in this checkout. It is kept in place.";
    }
    // The checkout was verified before this read; the repository's own fsmonitor, hooks and
    // automatic maintenance must not run (and possibly write) under maintenance access.
    const status = await run("git", [...SAFE_GIT_CONFIG, "-C", row.path, "status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=all"],
      { env: isolatedGitEnvironment({ GIT_OPTIONAL_LOCKS: "0" }), timeoutMs: GIT_TIMEOUT_MS });
    if (status.code !== 0 || status.outcomeUnknown) return "The checkout's Git status could not be read. It is kept.";
    const records = status.stdout.split("\0").filter(Boolean);
    if (records.some(r => r.startsWith("!! "))) return "The checkout holds ignored files, which a recovery diff does not save. It is kept in place.";
    if (evidence.kind === "empty" && records.length) return "The checkout is no longer clean. It is kept in place for fresh observation.";
    const occupied = await (this.options.occupancy ?? defaultOccupancy)(row.path);
    if (occupied) return occupied;
    return null;
  }

  private async removeDisposable(row: ObligationRow, ref: TaskRepoRef, evidence: HeldRecoveryEvidence, exclusion: WriteExclusion, key: string): Promise<void> {
    const changed = await this.fingerprintChange(row.path, evidence);
    if (changed) { this.hold(row, changed, key); return; }
    const blocker = await this.disposableBlocker(row, evidence) ?? this.guard(row, evidence, exclusion, null);
    if (blocker) { this.hold(row, blocker, key); return; }
    const registration = this.registration(row.path)!;
    const intentId = this.authorize(row, "git", evidence, { registration });
    await this.runRemoval(row, ref, evidence, exclusion, intentId, key);
  }

  /**
   * Remove the registered generation. An empty proof uses ordinary non-forced removal; a saved
   * item may force, because the provider's exclusion and the evidence guard hold continuously.
   * The branch is never deleted. A refusal is never escalated to force.
   */
  private async runRemoval(row: ObligationRow, _ref: TaskRepoRef, evidence: HeldRecoveryEvidence, exclusion: WriteExclusion, intentId: string, key: string): Promise<void> {
    const blocked = this.guard(row, evidence, exclusion, intentId);
    if (blocked) { this.hold(row, blocked, key); return; }
    await this.crashPoint("git:authorized", intentId);
    this.step("remove", intentId);
    const result = await (this.options.removeWorktree ?? fencedGitRemove)(row.repo_root, row.path, evidence.kind === "published", (pid) => {
      // The worker's process group is durable before it may start Git.
      this.db().prepare("UPDATE managed_return_intents SET worker_pid=?,worker_started_at=? WHERE id=? AND state='authorized' AND writer=?")
        .run(pid, this.now(), intentId, this.writer);
      return this.guard(row, evidence, exclusion, intentId) === null;
    }, async () => {
      await this.crashPoint("git:started", intentId);
      // Evidence can expire while the checkpoint waits: check once more before the gate opens.
      // A check that throws closes the gate too, so the live daemon never leaves its own worker
      // waiting (replay would hold on that group until a restart).
      try { return this.guard(row, evidence, exclusion, intentId) === null; } catch (error) {
        console.error(`[managed-return] the final removal check failed for ${intentId}:`, error);
        return false;
      }
    });
    await this.crashPoint("git:removed", intentId);
    // Only `lstat` proves the path vacant: a dangling symlink left at the path is still an entry.
    const vacancy = result.ok ? pathVacancy(row.path) : "present";
    if (vacancy === "unknown") {
      this.hold(row, "Git reported removal, but whether anything remains at the checkout's path could not be determined. The removal stays pending.", key);
      return;
    }
    if (result.ok && vacancy === "vacant") {
      const registered = await this.registered(row.repo_root);
      if (!registered) {
        this.hold(row, "Git reported removal, but the repository's worktree registrations could not be read to confirm it. The removal stays pending.", key);
        return;
      }
      const intent = this.db().prepare("SELECT registration FROM managed_return_intents WHERE id=?").get(intentId);
      const unproven = this.vacatedUnproven(row, intent?.registration == null ? null : String(intent.registration), registered);
      if (unproven) { this.hold(row, unproven, key); return; }
      this.settle(row, intentId, "removed");
      return;
    }
    this.hold(row, result.ok ? "Git reported removal but the checkout is still present. It is held for inspection."
      : `Git kept the checkout: ${result.reason}`, key);
  }

  /**
   * The one proof that a removal vacated its checkout, used both right after Git exits and on
   * replay: the path is gone (checked by the caller), Git no longer lists it, and the original
   * administrative registration is gone too, so the checkout was removed rather than moved.
   * Null when proven; otherwise the hold reason.
   */
  private vacatedUnproven(row: ObligationRow, registration: string | null, registered: Map<string, { locked: boolean }>): string | null {
    // Checked again after the listing: an entry that appeared while Git listed is in neither it
    // nor the registration check, and settling would give its path away.
    if (pathVacancy(row.path) !== "vacant")
      return "An entry appeared at the checkout's path after removal, or the path could not be read. The path stays reserved for inspection.";
    if (registered.has(canonical(row.path)))
      return "Git reported removal and the checkout's files are gone, but Git still registers it. The path stays reserved for inspection.";
    if (registration && !originalRegistrationGone(registration))
      return "The checkout was moved away from its recorded path and Git still registers it elsewhere. It is kept, and the removal stays pending.";
    return null;
  }

  /**
   * An authorized disposable removal from an earlier attempt. Settle, resume or hold only after
   * positively confirming its worker's process group has exited, and only from what Git and the
   * filesystem now hold at the path.
   */
  private async replayRemoval(row: ObligationRow, intent: IntentRow, key: string): Promise<void> {
    if (intent.worker_pid && processGroupAlive(intent.worker_pid)) {
      this.hold(row, "An earlier removal worker may still be running. The path stays reserved until it exits.", key);
      return;
    }
    const registered = await this.registered(row.repo_root);
    if (!registered) { this.hold(row, "The repository's worktree registrations could not be read. The removal stays pending.", key); return; }
    const vacancy = pathVacancy(row.path);
    if (vacancy === "unknown") {
      this.hold(row, "Whether anything remains at the checkout's path could not be determined. It stays reserved and the removal stays pending.", key);
      return;
    }
    if (vacancy === "vacant") {
      const unproven = this.vacatedUnproven(row, intent.registration, registered);
      if (unproven) { this.hold(row, unproven, key); return; }
      this.settle(row, intent.id, "removed");
      return;
    }
    const current = this.registration(row.path);
    if (!registered.has(canonical(row.path))) {
      this.hold(row, "Git no longer registers this checkout but files remain at its path. They are kept, and the path stays reserved until they are identified.", key);
      return;
    }
    if (!current || !intent.registration) {
      this.hold(row, "The checkout registered at this path cannot be identified. It is kept, and the removal stays pending.", key);
      return;
    }
    if (current === intent.registration && !registrationBirthKnown(current)) {
      // Without a birth time, a replacement whose registration reused the original's freed inode
      // (as ext4 does at once) has the same marker, so the original cannot be proven still there.
      this.hold(row, "A checkout at this path cannot be told apart from the original. It is kept, and the removal stays pending.", key);
      return;
    }
    if (current !== intent.registration) {
      // A different registration is at the path. Settle only when the original administrative
      // registration is provably gone (absent, or replaced by a different inode); the
      // replacement is never touched.
      if (originalRegistrationGone(intent.registration)) { this.settle(row, intent.id, "created"); return; }
      this.hold(row, "A different checkout now occupies this path and cannot be told apart from the original. It is kept.", key);
      return;
    }
    // The original generation is still registered. Resume it only under the original evidence.
    if (!reservedCheckoutCurrent(row.episode_id, row.repo_root, row.path, row.generation)) {
      this.hold(row, "The checkout's owner or generation changed during removal. It is kept in place.", key);
      return;
    }
    const held = this.options.evidence.evidenceForReturn(row.episode_id, row.repo_root, row.generation);
    if (!held.ok || !intentBindsEvidence(intent, held.evidence)) {
      if (held.ok) held.release();
      this.hold(row, "An interrupted removal can no longer be matched to its original, unexpired recovery evidence. The checkout and path stay held.", key);
      return;
    }
    try {
      const ref = this.taskRef(row);
      if (!ref) { this.hold(row, "The checkout's task binding changed during removal. It is kept.", key); return; }
      this.step("exclusion", row.path);
      const acquired = await this.exclusion({ provider: "git", repoRoot: row.repo_root, path: row.path, episodeId: row.episode_id,
        generation: row.generation });
      if (!acquired.ok) { this.hold(row, exclusionRefusedHold(acquired.reason, held.evidence), key); return; }
      try {
        // Any change since authorization holds: the original evidence only covers what the
        // checkout held then, so a resumed removal could delete contents nothing preserved. The
        // remaining files stay in place; a saved item keeps restoring the original state until it
        // expires, and nothing is recaptured from a partly removed checkout.
        const changed = await this.fingerprintChange(row.path, held.evidence, intent.fingerprint);
        if (changed) {
          this.hold(row, held.evidence.kind === "published"
            ? "The checkout changed after its removal was authorized, and its recovery diff only covers what it held before. Every remaining file is kept in place; the original recovery link still restores the earlier state until it expires."
            : changed, key);
          return;
        }
        const blocker = await this.disposableBlocker(row, held.evidence);
        if (blocker) { this.hold(row, blocker, key); return; }
        this.db().prepare("UPDATE managed_return_intents SET writer=?,worker_pid=NULL,worker_started_at=NULL WHERE id=? AND state='authorized'")
          .run(this.writer, intent.id);
        await this.runRemoval(row, ref, held.evidence, acquired.exclusion, intent.id, key);
      } finally { await acquired.exclusion.release(); }
    } finally { held.release(); }
  }

  // ---- settlement ------------------------------------------------------------------------

  /**
   * Settle the obligation exactly once: mark it returned, retire its intent and receipt, give up
   * the reserved path, and clear the task's record of that checkout, in one transaction.
   */
  private settle(row: Pick<ObligationRow, "episode_id" | "repo_root" | "generation">, intentId: string, checkoutChange?: StorageReason): void {
    if (!managedCleanupPermits(this.mode())) { this.hold(row, REPORT_ONLY_RETURN_HOLD); return; }
    const changes: { updated: Task; displaced: string[] }[] = [];
    const settledPath = inTransaction(() => {
      const now = this.now();
      const obligation = this.db().prepare(`SELECT path FROM managed_episode_checkouts WHERE episode_id=? AND repo_root=? AND generation=?
        AND return_state IS NULL`).get(row.episode_id, row.repo_root, row.generation);
      if (!obligation) return;
      const path = String(obligation.path);
      this.db().prepare(`UPDATE managed_episode_checkouts SET return_state='returned',returned_at=?,return_hold=NULL,released_path=path,
          path=? WHERE episode_id=? AND repo_root=? AND generation=? AND return_state IS NULL`)
        .run(now, `returned:${row.episode_id}:${row.repo_root}`, row.episode_id, row.repo_root, row.generation);
      this.db().prepare("UPDATE managed_return_intents SET state='settled',settled_at=? WHERE id=? AND state='authorized'").run(now, intentId);
      this.db().prepare(`UPDATE managed_release_receipts SET settled_at=? WHERE episode_id=? AND repo_root=? AND generation=?
        AND settled_at IS NULL`).run(now, row.episode_id, row.repo_root, row.generation);
      const episode = this.db().prepare("SELECT task_id FROM managed_episodes WHERE id=?").get(row.episode_id);
      const task = episode?.task_id ? getTask(String(episode.task_id)) : null;
      // Release only the task's reference to this returned generation. A replacement the task now
      // binds at the same path is a different generation and keeps its reference.
      if (task && taskCheckoutGeneration(task, row.repo_root, path) === row.generation) {
        const updated: Task = { ...task, ...releasedTaskResources(task, [path]), updatedAt: now };
        changes.push({ updated, displaced: upsertTask(updated) });
      }
      return path;
    });
    if (settledPath && checkoutChange) storageUnitTouched(settledPath, checkoutChange, this.options.storageUnitSink);
    this.step("settle", intentId);
    for (const change of changes) this.options.publishTask?.(change.updated, change.displaced);
  }
}

/** Guarded return's hold text for each reason the recovery owner gives for having no usable evidence. */
const EVIDENCE_REFUSAL_HOLDS: Record<RecoveryEvidenceRefusal, string | null> = {
  pending: null,
  expired: "The recovery diff expired before the checkout could be returned. The checkout is kept; fresh verified evidence is required before any return.",
  "unpublished-commits": "The checkout has commits that are not on its published branch. It is kept in place.",
  integrity: "The saved recovery diff failed its integrity check. The checkout is kept in place.",
};

/**
 * What an operator can safely do with a checkout no provider could fence. A writer with an open
 * handle may have changed it after capture, so the recovery evidence describes only that earlier
 * moment: later changes exist only in the checkout and must be kept before anyone removes it.
 */
export function heldCheckoutNextSteps(evidence: Pick<RecoveryEvidence, "kind">): string {
  return evidence.kind === "published"
    ? "Its recovery diff is a snapshot from when the session ended; anything written since then exists only in this checkout. " +
      "Stop anything still writing to it, then inspect the checkout and keep any later changes before you remove it yourself. " +
      "Restore the snapshot if you need that earlier state."
    : "It had no unsaved work when the session ended, so there is no recovery diff; anything written since then exists only in this checkout. " +
      "Stop anything still writing to it, then inspect the checkout and keep any later changes before you remove it yourself.";
}

/** A provider's refusal of write exclusion, followed by next steps that match this checkout's evidence. */
function exclusionRefusedHold(reason: string, evidence: RecoveryEvidence): string {
  return `${reason} ${heldCheckoutNextSteps(evidence)}`;
}

/**
 * `<dev>:<ino>:<birth ns>` of a registration directory. The inode alone is not a generation: a
 * filesystem may hand a removed directory's inode to the next one created (ext4 does at once), so
 * a replacement registered at the same path would carry the original's marker. The birth time
 * tells them apart. Where the filesystem keeps none, Node reports 0 or the change time instead,
 * and the change time moves with every metadata update; so a birth time equal to the change time
 * is not trusted either, and the marker records 0. A real registration's change time moves past
 * its birth as soon as Git writes its files into it.
 */
export function registrationIdentity(admin: string): string {
  const s = lstatSync(admin, { bigint: true });
  const birth = s.birthtimeNs > 0n && s.birthtimeNs !== s.ctimeNs ? s.birthtimeNs : 0n;
  return `${s.dev}:${s.ino}:${birth}`;
}

/** Whether a recorded registration carries a trusted birth time, so an equal marker proves the same directory. */
export function registrationBirthKnown(registration: string): boolean {
  const birth = registration.split("\0")[1]?.split(":")[2];
  return !!birth && birth !== "0";
}

/**
 * Whether an intent's recorded administrative registration (`<admin dir>\0<identity>`) is provably
 * gone: absent, or replaced by a directory on a different device or inode, or on the same inode
 * with a different birth time when both birth times are trusted. Any other read failure, and a
 * same-inode directory whose birth time either side lacks, is not proof.
 */
export function originalRegistrationGone(registration: string): boolean {
  const [admin, recorded] = registration.split("\0");
  let current: string;
  try { current = registrationIdentity(admin!); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (current === recorded) return false;
  const [dev, ino, birth] = recorded!.split(":");
  const [currentDev, currentIno, currentBirth] = current.split(":");
  if (dev !== currentDev || ino !== currentIno) return true;
  return birth !== "0" && currentBirth !== "0";
}

/**
 * The symlink-resolved spelling of a path, also for a path that no longer exists: its nearest
 * existing ancestor is resolved and the missing tail kept. Git lists a registration whose
 * directory is gone under the spelling it resolved when the worktree was added, so a raw
 * fallback would miss it and treat the checkout as unregistered.
 */
function canonical(path: string): string {
  try { return realpathSync(path); } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonical(parent), basename(path));
  }
}

async function defaultOccupancy(path: string): Promise<string | null> {
  const observed = (await inspectWorktreeOccupancy([path])).get(path);
  if (!observed || observed.status === "unknown") return "Processes using the checkout could not be ruled out. It is kept in place.";
  const occupants = describeWorktreeOccupants(observed.occupants);
  return occupants ? `Processes are still using the checkout (${occupants}). It is kept in place.` : null;
}

/** True unless the process group led by `pgid` has positively exited. */
export function processGroupAlive(pgid: number): boolean {
  try { processLifetime.signalTree(pgid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/**
 * The one preflight before Mission Control's Git inspects a checkout it may return: no
 * repository-configured filter (which Git would run, and which could write), and no gitlink
 * (inspecting it runs Git inside an initialized submodule, under that submodule's own
 * configuration, which the filter check does not cover). Both read configuration or the index only.
 * Every path that inspects a checkout calls it first: fingerprinting, and native replay before the
 * pool's accounting-only inspection.
 */
export async function gitInspectionHold(path: string): Promise<string | null> {
  const filters = await executableFilterHold(path);
  if (filters) return filters;
  const files = await run("git", [...SAFE_GIT_CONFIG, "-C", path, "ls-files", "-s", "-z"], { env: isolatedGitEnvironment(), timeoutMs: GIT_TIMEOUT_MS });
  if (files.code !== 0 || files.outcomeUnknown) return "The checkout's Git index could not be read. It is kept.";
  if (files.stdout.split("\0").some(line => line.startsWith("160000 ")))
    return "The checkout holds a submodule or nested repository. It is kept in place.";
  return null;
}

/**
 * Whether nothing at all occupies `path`, proven with `lstat` so a dangling symlink or any other
 * entry counts as present. A lookup that fails for any reason other than ENOENT is unknown.
 */
export function pathVacancy(path: string): "vacant" | "present" | "unknown" {
  try { lstatSync(path); return "present"; } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "vacant" : "unknown";
  }
}

export const FILTER_DRIVER_HOLD = "A Git filter driver applies to files in this checkout, and Git would run it, and it could write to the checkout, while the checkout is read or removed. It is kept in place.";
const CONFIG_UNREADABLE = "The checkout's Git configuration could not be read. It is kept.";

/**
 * Whether Git, as maintenance reads run it, would execute an external filter program in this
 * checkout: a `filter.<driver>.clean`, `.smudge` or `.process` command in the configuration that
 * applies to it, for a driver that an attribute selects for at least one path Git would hash.
 * Reading configuration, listing paths and resolving attributes run nothing. A driver configured
 * but selected by no path (such as a globally installed Git LFS in a repository that does not use
 * it) never runs. SAFE_GIT_CONFIG cannot switch filters off by name, and neutralizing them would
 * change how Git hashes the files, so a checkout that does use one is held.
 */
export async function executableFilterHold(path: string): Promise<string | null> {
  const env = isolatedGitEnvironment({ GIT_OPTIONAL_LOCKS: "0" });
  const listed = await run("git", [...SAFE_GIT_CONFIG, "-C", path, "config", "-z", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"],
    { env, timeoutMs: GIT_TIMEOUT_MS });
  if (listed.outcomeUnknown) return CONFIG_UNREADABLE;
  // `git config --get-regexp` exits 1 when nothing matches.
  if (listed.code === 1 && !listed.stdout) return null;
  if (listed.code !== 0) return CONFIG_UNREADABLE;
  // With -z each record is `key LF value NUL`, so a value spanning lines stays one record. Hold on
  // anything that is not a complete record (a bare key included).
  const records = listed.stdout.split("\0");
  if (records.pop() !== "") return FILTER_DRIVER_HOLD;
  const drivers = new Set<string>();
  for (const record of records) {
    const newline = record.indexOf("\n");
    const key = newline < 0 ? null : /^filter\.(.+)\.(clean|smudge|process)$/i.exec(record.slice(0, newline));
    if (!key) return FILTER_DRIVER_HOLD;
    if (record.slice(newline + 1).trim()) drivers.add(key[1]!);
  }
  if (!drivers.size) return null;
  // Every path Git would hash here: tracked, and untracked but not ignored.
  const paths = await run("git", [...SAFE_GIT_CONFIG, "-C", path, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { env, timeoutMs: GIT_TIMEOUT_MS });
  if (paths.code !== 0 || paths.outcomeUnknown) return "The checkout's files could not be listed. It is kept.";
  if (!paths.stdout) return null;
  const attrs = await run("git", [...SAFE_GIT_CONFIG, "-C", path, "check-attr", "-z", "--stdin", "filter"],
    { env, timeoutMs: GIT_TIMEOUT_MS, input: paths.stdout });
  if (attrs.code !== 0 || attrs.outcomeUnknown) return "The checkout's Git attributes could not be read. It is kept.";
  // -z output is `path NUL attribute NUL value NUL` per path.
  const fields = attrs.stdout.split("\0");
  if (fields.pop() !== "" || fields.length % 3 !== 0) return FILTER_DRIVER_HOLD;
  for (let i = 2; i < fields.length; i += 3) if (drivers.has(fields[i]!)) return FILTER_DRIVER_HOLD;
  return null;
}

/**
 * Run `git worktree remove` as the leader of its own process group, gated on a durable record of
 * that group. The shell waits for `go` on stdin and exits without starting Git on anything else,
 * including end of input when this daemon dies first, so Git can only start after `record`
 * persisted the group and returned true, and after `started`, when given, did not return false.
 */
export async function fencedGitRemove(repoRoot: string, path: string, force: boolean,
  record: (pgid: number) => boolean, started?: () => Promise<boolean | void>,
  /** Tests only: a wrapper that records the exact argv Git receives, then execs Git. */
  gitPath?: string,
  /** Tests only: how long the started worker may run before its whole process group is killed. */
  timeoutMs = GIT_TIMEOUT_MS): Promise<{ ok: true } | { ok: false; reason: string }> {
  const git = gitPath ?? (await locateExecutable("git"))?.path;
  if (!git) return { ok: false, reason: "Git could not be located" };
  // The same overrides as the preflight: a non-forced removal runs its own cleanliness check, and a
  // repository-configured fsmonitor or hook must not run (and write) after verification.
  const args = [git, ...SAFE_GIT_CONFIG, "-C", repoRoot, "worktree", "remove", ...(force ? ["--force"] : []), "--", path];
  // The fixed OS shell is only the gate; it execs the locator-selected Git once `go` arrives.
  const command = FIXED_OS_EXECUTABLES.sh;
  const child = spawn(command, ["-c", 'IFS= read -r go || exit 97; [ "$go" = go ] || exit 97; exec "$@"', "managed-return", ...args],
    { ...processLifetime.treeRootOptions, stdio: ["pipe", "ignore", "pipe"], env: isolatedGitEnvironment() as NodeJS.ProcessEnv });
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString(); });
  const exited = new Promise<number | null>(resolveExit => {
    child.once("error", () => resolveExit(null));
    child.once("close", code => resolveExit(code));
  });
  // A worker that exits before the gate is written to closes its pipe; the write then fails with
  // EPIPE. That must fail this return, never reach the daemon as an unhandled error.
  let pipeFailed = false;
  child.stdin!.on("error", () => { pipeFailed = true; });
  let allowed: boolean;
  try { allowed = !!child.pid && record(child.pid); } catch (error) {
    // The durable record failed: close the gate so the worker exits without starting Git, and
    // wait for it before the failure propagates.
    child.stdin!.end();
    await exited;
    throw error;
  }
  if (!allowed) {
    child.stdin!.end();
    await exited;
    return { ok: false, reason: "the removal was not authorized to start" };
  }
  // A throw here leaves the worker paused on its gate, as a daemon that stopped at this point
  // would; replay finds its recorded group and waits for it.
  if (await started?.() === false) {
    child.stdin!.end();
    await exited;
    return { ok: false, reason: "the removal was not authorized to start" };
  }
  const authorized = await new Promise<boolean>(resolveWrite => {
    if (pipeFailed || child.stdin!.destroyed || !child.stdin!.writable) { resolveWrite(false); return; }
    child.stdin!.end("go\n", (error?: Error | null) => resolveWrite(!error && !pipeFailed));
    child.stdin!.once("error", () => resolveWrite(false));
  });
  if (!authorized) {
    try { processLifetime.signalTree(child.pid!, "SIGKILL"); } catch { /* exited */ }
    await exited;
    return { ok: false, reason: "The removal worker closed its gate before Git could start. The removal stays pending." };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { processLifetime.signalTree(child.pid!, "SIGKILL"); } catch { /* exited */ }
  }, timeoutMs);
  const code = await exited.finally(() => clearTimeout(timer));
  if (timedOut) return { ok: false, reason: `Git did not finish within ${Math.round(timeoutMs / 1000)} seconds and its process group was stopped. The removal stays pending.` };
  return code === 0 ? { ok: true } : { ok: false, reason: stderr.trim().split("\n").slice(-2).join(" ") || `exit ${code}` };
}
