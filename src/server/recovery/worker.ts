import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, realpathSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, closeSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import type { RecoveryCheckoutView, RecoveryRestoreView } from "@shared/types.ts";
import { RETENTION_DAY_MS } from "@shared/worktree-retention.ts";
import { CHECK_WORKTREES_DIR, STATE_DIR, WORKTREE_POOLS_DIR, WORKTREES_DIR } from "../config.ts";
import { inTransaction, openDb } from "../db.ts";
import { managedCleanupMode, managedCleanupPermits, REPORT_ONLY_RECOVERY_HOLD, type ManagedCleanupMode } from "../managed-cleanup-mode.ts";
import { endObligationShutdownVerified, ownedCheckoutCurrent } from "../managed-episodes.ts";
import { getWorktreesConfig } from "../worktrees/config.ts";
import {
  buildRecoveryItem, cleanAtBase, digestTree, proveReplay, readSourceState, RecoveryHold, recoveryFingerprint, replayedEntries, replayRecoveryItem,
  requirePublishedSubmodules, requireReproducibleBytes, treeOf, verifyPublishedBase, verifyReplay, type ReplayExpectation, type ReplayRecord,
} from "./git.ts";
import { sameRecoveryEvidence } from "./evidence-identity.ts";
import { openRecoveryReadAccess, type RecoveryReadAccess, type RecoveryReadGrantOk } from "./read-access.ts";
import { nativePlanFiles } from "../plans/native.ts";
import {
  contentManifest, createDirectoryAt, digestLines, directoryIdentityAt, emptyDirectoryAt, heldAt, heldIdentity, holdDirectory, holdDirectoryAt, linesUnder,
  linesWithout, manifestEntries, manifestLines, onlyRemovedFrom, recordsDirectory, removeEmptyDirectory, removeListed,
} from "./manifest.ts";

/**
 * Recovery diffs for ended managed episodes.
 *
 * Capture starts only from Phase 1's durable end obligation together with its verified
 * shutdown for the same session incarnation and a resolved launch receipt. Every attempt
 * commits its private staging path and promoted item path before creating anything, so a
 * restart can retire exactly that attempt's bytes. A verified item, its expiry and the
 * ownership of its bytes and base pin are published in one transaction. The lease stays held:
 * this phase never resets, removes or returns a checkout.
 */

/** Steps a test can count to prove that a held capture performed no side effects. */
export type RecoveryStep = "read" | "fetch" | "pin" | "payload" | "publish";

export interface RecoveryWorkerOptions {
  readAccess?: RecoveryReadAccess;
  mode?: () => ManagedCleanupMode;
  now?: () => number;
  root?: string;
  onStep?: (step: RecoveryStep, captureId: string | null) => void;
  /** Test seam: pause or fail between named phases of capture and restore. */
  checkpoint?: (name: string, id: string) => void | Promise<void>;
  /** Test seam: act synchronously between two filesystem steps, without changing the outcome. */
  hook?: (name: string, id: string, detail?: string) => void;
}

interface CaptureRow {
  id: string; episode_id: string; repo_root: string; path: string; generation: string; end_requested_at: number;
  state: string; writer: string; staging_path: string; item_path: string; base_oid: string | null;
  head_oid: string | null; head_tree: string | null; index_tree: string | null; work_tree: string | null; work_bytes: string | null;
  fingerprint: string | null; origin_url: string | null; branch: string | null; digest: string | null;
  created_at: number; published_at: number | null; expires_at: number | null; expired_at: number | null;
  cleanup_pending: number; reason: string | null;
}
interface RestoreRow {
  id: string; capture_id: string; destination: string; private_path: string; state: RecoveryRestoreView["state"];
  writer: string; reserved_identity: string | null; promoted_identity: string | null; promoted_manifest: string | null; workspace_identity: string | null; workspace_manifest: string | null; expires_at: number;
  created_at: number; completed_at: number | null; error: string | null;
}
interface CheckoutRow {
  episode_id: string; repo_root: string; path: string; generation: string; end_requested_at: number | null;
  end_session_id: string | null; shutdown_at: number | null; shutdown_session_id: string | null; recovery_hold: string | null;
  return_state?: string | null; return_hold?: string | null; released_path?: string | null;
}

const RESULT_STATES = "('capturing','published','empty','expired')";
const HOLD_RETRY_MS = 5 * 60_000;
/** The promoted checkout is no longer exactly what this attempt moved into place; its message says it was kept. */
class PromotedChanged extends RecoveryHold {}
const EXPIRED = "The recovery link expired before the restore was handed off.";
/**
 * The recovery link reached its deadline. Settlement branches on this type, never on message
 * text: other holds quote operator-chosen paths, which can contain any word.
 */
class RecoveryExpired extends RecoveryHold {
  constructor() { super(EXPIRED); }
}
const ADMITTED = Symbol("admitted");
const GENERATION_CHANGED = "The checkout generation changed after the end request. Recovery capture is held.";
const ADMISSION_CHANGED = "The end request or its verified shutdown changed during capture. Recovery capture is held.";

export function recoveryRoot(): string {
  return join(STATE_DIR, "recovery-diffs");
}

function identity(path: string): string | null {
  try { const s = lstatSync(path); return s.isDirectory() ? `${s.dev}:${s.ino}` : `file:${s.dev}:${s.ino}`; } catch { return null; }
}

function workspaceNotOwned(path: string): string {
  return `The restore workspace at ${path} is not the one this attempt created and was left untouched; review or remove it.`;
}

const DESTINATION_PATH_CHANGED = "The destination path changed during restore. Choose a separate location.";


function workspaceUnproven(path: string): string {
  return `The restore workspace at ${path} holds files this attempt cannot prove it created and was left in place; review or remove it.`;
}

function joinReasons(...reasons: (string | null)[]): string | null {
  return reasons.filter(Boolean).join(" ") || null;
}

/** Remove a path this attempt owns and prove it is gone. */
function removeOwned(path: string): boolean {
  try { rmSync(path, { recursive: true, force: true }); } catch { /* reported by the absence check */ }
  return !existsSync(path);
}

function syncTree(root: string): void {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) syncTree(path);
    else if (entry.isFile()) { const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }
  }
  const fd = openSync(root, "r");
  try { fsyncSync(fd); } catch { /* directories cannot be synced on every platform */ } finally { closeSync(fd); }
}

function expectation(row: CaptureRow, label: string): ReplayExpectation & { label: string } {
  return { baseOid: row.base_oid!, headOid: row.head_oid!, headTree: row.head_tree!, indexTree: row.index_tree!, workTree: row.work_tree!,
    workBytes: row.work_bytes ?? "", branch: row.branch, originUrl: row.origin_url, label };
}

export class RecoveryDiffWorker {
  /** This daemon incarnation. A row written by another one has no live writer. */
  readonly writer = randomUUID();
  private readonly readAccess: RecoveryReadAccess;
  private readonly mode: () => ManagedCleanupMode;
  private readonly now: () => number;
  private readonly root: string;
  private readonly onStep: NonNullable<RecoveryWorkerOptions["onStep"]>;
  private readonly checkpoint: NonNullable<RecoveryWorkerOptions["checkpoint"]>;
  private readonly hookFn: RecoveryWorkerOptions["hook"];
  private readonly readers = new Map<string, number>();
  private readonly restoring = new Map<string, Promise<unknown>>();
  private readonly heldUntil = new Map<string, number>();
  private running: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Set when shutdown begins: no new restore is admitted, so the drain covers every one started. */
  private stopping = false;

  constructor(options: RecoveryWorkerOptions = {}) {
    this.readAccess = options.readAccess ?? openRecoveryReadAccess;
    this.mode = options.mode ?? (() => managedCleanupMode());
    this.now = options.now ?? Date.now;
    this.root = options.root ?? recoveryRoot();
    this.onStep = options.onStep ?? (() => {});
    this.checkpoint = options.checkpoint ?? (() => {});
    this.hookFn = options.hook;
  }

  start(intervalMs: number): void {
    const run = () => { void this.tick().catch(error => console.error("[recovery] tick failed:", error)); };
    run();
    this.timer = setInterval(run, intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
    await Promise.allSettled(this.restoring.values());
  }

  /** One serialized pass: startup reconciliation, cleanup debt, expiry, then admission. */
  tick(): Promise<void> {
    this.running ??= this.pass().finally(() => { this.running = null; });
    return this.running;
  }

  private async pass(): Promise<void> {
    await this.reconcileAbandoned();
    this.retireCleanupDebt();
    await this.sweepExpired();
    // A hold deadline that has passed is never read again: drop it so the map tracks only live holds.
    for (const [key, until] of this.heldUntil) if (until <= this.now()) this.heldUntil.delete(key);
    for (const checkout of this.endedCheckouts()) await this.capture(checkout);
  }

  /** Take one reader off an item, forgetting it once none remain. */
  private release(captureId: string): void {
    const left = (this.readers.get(captureId) ?? 1) - 1;
    if (left > 0) this.readers.set(captureId, left);
    else this.readers.delete(captureId);
  }

  private db() { return openDb(); }

  /** A synchronous test hook between two filesystem steps. It never changes the outcome. */
  private hook(name: string, id: string, detail?: string): void {
    try { this.hookFn?.(name, id, detail); } catch { /* ignored */ }
  }

  /** A throwing test checkpoint stands in for a daemon crash: nothing is cleaned up. */
  private async crashPoint(name: string, id: string): Promise<void> {
    try { await this.checkpoint(name, id); } catch (error) { throw new RecoveryInterrupted(String(error)); }
  }

  private hold(row: Pick<CheckoutRow, "episode_id" | "repo_root">, reason: string | null): void {
    this.db().prepare("UPDATE managed_episode_checkouts SET recovery_hold=? WHERE episode_id=? AND repo_root=? AND recovery_hold IS NOT ?")
      .run(reason, row.episode_id, row.repo_root, reason);
  }

  /** Owned checkouts with an end obligation and no capture result yet. */
  private endedCheckouts(): CheckoutRow[] {
    return this.db().prepare(`SELECT c.episode_id, c.repo_root, c.path, c.generation, c.end_requested_at, c.end_session_id,
        c.shutdown_at, c.shutdown_session_id, c.recovery_hold
      FROM managed_episode_checkouts c JOIN managed_episodes e ON e.id=c.episode_id
      WHERE c.end_requested_at IS NOT NULL AND e.refusal IS NULL AND e.disposition IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM managed_recovery_captures r WHERE r.episode_id=c.episode_id
          AND r.repo_root=c.repo_root AND r.generation=c.generation AND r.state IN ${RESULT_STATES})
      ORDER BY c.end_requested_at`).all() as unknown as CheckoutRow[];
  }

  /**
   * Capture admission. An end request alone authorizes nothing: the same incarnation's
   * verified shutdown, a resolved launch receipt, the unchanged owned generation, a
   * permitting cleanup mode and a matching provider read grant must all hold first.
   */
  private async capture(checkout: CheckoutRow): Promise<void> {
    const key = `${checkout.episode_id}\0${checkout.repo_root}`;
    if ((this.heldUntil.get(key) ?? 0) > this.now()) return;
    const admission = this.admission(checkout);
    if (admission !== ADMITTED) { this.hold(checkout, admission); return; }
    if (!managedCleanupPermits(this.mode())) { this.hold(checkout, REPORT_ONLY_RECOVERY_HOLD); return; }
    this.onStep("read", null);
    const grant = await this.readAccess({ repoRoot: checkout.repo_root, episodeId: checkout.episode_id,
      volume: checkout.path, generation: checkout.generation });
    if (!grant.ok) { this.hold(checkout, grant.reason); this.heldUntil.set(key, this.now() + HOLD_RETRY_MS); return; }
    try {
      if (grant.volume !== checkout.path || grant.generation !== checkout.generation || !grant.valid()) {
        this.hold(checkout, "The provider's read access does not match this checkout generation.");
        this.heldUntil.set(key, this.now() + HOLD_RETRY_MS);
        return;
      }
      // The grant can arrive long after admission: cleanup mode, the end obligation, its verified
      // shutdown and the owned generation must all still permit capture before anything is created
      // or read through it.
      const blocker = this.captureBlocker(checkout, grant);
      if (blocker !== undefined) { this.hold(checkout, blocker ?? ADMISSION_CHANGED); return; }
      await this.captureWithGrant(checkout, grant, key);
    } finally { await grant.release(); }
  }

  /**
   * Undefined while capture may read through `grant`: cleanup mode permits it, the grant is still
   * valid, and the end obligation, matching shutdown and owned generation are unchanged. Otherwise
   * the hold reason (null while the end request simply has no matching shutdown yet).
   */
  private captureBlocker(checkout: CheckoutRow, grant: RecoveryReadGrantOk): string | null | undefined {
    if (!managedCleanupPermits(this.mode())) return REPORT_ONLY_RECOVERY_HOLD;
    if (!grant.valid()) return "The provider revoked read access during capture.";
    const admission = this.admission(checkout);
    return admission === ADMITTED ? undefined : admission;
  }

  private async captureWithGrant(checkout: CheckoutRow, grant: RecoveryReadGrantOk, key: string): Promise<void> {
    const id = randomUUID();
    const staging = join(this.root, "attempts", id);
    const item = join(this.root, "items", `${id}.git`);
    // Commit the attempt's exact private paths before any resource exists.
    const inserted = this.db().prepare(`INSERT OR IGNORE INTO managed_recovery_captures(id,episode_id,repo_root,path,generation,
        end_requested_at,state,writer,staging_path,item_path,created_at) VALUES (?,?,?,?,?,?,'capturing',?,?,?,?)`)
      .run(id, checkout.episode_id, checkout.repo_root, checkout.path, checkout.generation, checkout.end_requested_at,
        this.writer, staging, item, this.now());
    if (!inserted.changes) return;
    // Every read of the source, and publication, runs only after this passes.
    const stillPermitted = () => {
      const blocker = this.captureBlocker(checkout, grant);
      if (blocker !== undefined) throw new RecoveryHold(blocker ?? ADMISSION_CHANGED);
    };
    try {
      mkdirSync(staging, { recursive: true, mode: 0o700 });
      mkdirSync(dirname(item), { recursive: true, mode: 0o700 });
      chmodSync(this.root, 0o700);
      stillPermitted();
      const state = await readSourceState(grant.path, staging, "source", stillPermitted);
      await this.crashPoint("capture:read", id);
      stillPermitted();
      const base = await verifyPublishedBase(grant.path, staging, state, () => this.onStep("fetch", id), stillPermitted);
      const baseTree = await treeOf(join(staging, "fetch.git"), base.baseOid, stillPermitted);
      await requirePublishedSubmodules(grant.path, staging, state, base.baseOid, baseTree, stillPermitted);
      const columns = {
        base_oid: base.baseOid, head_oid: state.headOid, head_tree: state.headTree, index_tree: state.indexTree,
        work_tree: state.workTree, work_bytes: state.workBytes, fingerprint: state.fingerprint, origin_url: base.originUrl, branch: state.branch,
      };
      if (cleanAtBase(state, baseTree, base.baseOid)) {
        stillPermitted();
        await requireReproducibleBytes(staging, state, stillPermitted);
        await this.recheckFingerprint(grant, staging, state.fingerprint, stillPermitted);
        this.finish(id, checkout, "empty", columns, null, null, stillPermitted);
        return;
      }
      stillPermitted();
      this.onStep("pin", id);
      const built = join(staging, "item.git");
      await buildRecoveryItem(grant.path, staging, built, state, base.baseOid, stillPermitted);
      await this.crashPoint("capture:built", id);
      this.onStep("payload", id);
      mkdirSync(join(staging, "verify"));
      await replayRecoveryItem(built, join(staging, "verify"), join(staging, "verify-tmp"), {
        baseOid: base.baseOid, headOid: state.headOid, headTree: state.headTree, indexTree: state.indexTree, workTree: state.workTree,
        workBytes: state.workBytes, branch: state.branch, originUrl: base.originUrl,
      }, "verify");
      await this.recheckFingerprint(grant, staging, state.fingerprint, stillPermitted);
      syncTree(built);
      renameSync(built, item);
      await this.crashPoint("capture:promoted", id);
      // The checkpoint above can be a long pause: the source must still be the state the item saves.
      await this.recheckFingerprint(grant, staging, state.fingerprint, stillPermitted);
      const digest = digestTree(item);
      this.onStep("publish", id);
      this.finish(id, checkout, "published", columns, digest,
        this.now() + getWorktreesConfig().recoveryDiffRetentionDays * RETENTION_DAY_MS, stillPermitted);
    } catch (error) {
      if (error instanceof RecoveryInterrupted) throw error;
      const reason = error instanceof RecoveryHold ? error.message : `Recovery capture failed: ${String(error)}`;
      const clean = removeOwned(staging) && removeOwned(item);
      this.db().prepare("UPDATE managed_recovery_captures SET state='failed',reason=?,cleanup_pending=? WHERE id=? AND state='capturing'")
        .run(reason, clean ? 0 : 1, id);
      // A persistent hold retries on a schedule; keep only the latest settled failure.
      this.db().prepare(`DELETE FROM managed_recovery_captures WHERE episode_id=? AND repo_root=? AND generation=?
        AND state IN ('failed','abandoned') AND cleanup_pending=0 AND id<>?`).run(checkout.episode_id, checkout.repo_root, checkout.generation, id);
      this.hold(checkout, reason);
      this.heldUntil.set(key, this.now() + HOLD_RETRY_MS);
    } finally {
      this.retireCleanupDebt();
    }
  }

  /** Read the source once more, only while capture is still permitted, and again after. */
  private async recheckFingerprint(grant: RecoveryReadGrantOk, staging: string, expected: string, permitted: () => void): Promise<void> {
    permitted();
    const fresh = await readSourceState(grant.path, staging, "recheck", permitted);
    if (fresh.fingerprint !== expected) throw new RecoveryHold("The checkout changed during capture. Capture will retry.");
    permitted();
  }

  /**
   * Whether `checkout` may be captured now, read fresh: ADMITTED, null while the end request has
   * no matching verified shutdown (or a launch receipt is unresolved), or the hold reason.
   */
  private admission(checkout: CheckoutRow): typeof ADMITTED | string | null {
    const row = this.db().prepare(`SELECT path, generation, end_requested_at, end_session_id, shutdown_at, shutdown_session_id
      FROM managed_episode_checkouts WHERE episode_id=? AND repo_root=?`).get(checkout.episode_id, checkout.repo_root);
    if (!row || row.path !== checkout.path || row.generation !== checkout.generation) return GENERATION_CHANGED;
    // Verified shutdown has one owner, shared with guarded return; it is asked of the row as it is now.
    if (!row.end_requested_at || row.end_session_id !== checkout.end_session_id || !endObligationShutdownVerified({
      episode_id: checkout.episode_id, shutdown_at: row.shutdown_at as number | null,
      shutdown_session_id: row.shutdown_session_id as string | null, end_session_id: row.end_session_id as string | null,
    })) return null;
    if (!ownedCheckoutCurrent(checkout.episode_id, checkout.repo_root, checkout.path, checkout.generation)) return GENERATION_CHANGED;
    return ADMITTED;
  }

  /** Publish the result, its expiry and ownership of its bytes and pin in one transaction. */
  private finish(id: string, checkout: CheckoutRow, state: "published" | "empty", columns: Record<string, string | null>,
    digest: string | null, expiresAt: number | null, permitted: () => void): void {
    inTransaction(() => {
      // The publication boundary: nothing is published once cleanup mode, the grant, the end
      // obligation or the owned generation no longer permits it.
      permitted();
      const changed = this.db().prepare(`UPDATE managed_recovery_captures SET state=?,base_oid=?,head_oid=?,head_tree=?,
          index_tree=?,work_tree=?,work_bytes=?,fingerprint=?,origin_url=?,branch=?,digest=?,published_at=?,expires_at=?,cleanup_pending=1
        WHERE id=? AND state='capturing' AND writer=?`).run(state, columns.base_oid ?? null, columns.head_oid ?? null,
        columns.head_tree ?? null, columns.index_tree ?? null, columns.work_tree ?? null, columns.work_bytes ?? null, columns.fingerprint ?? null,
        columns.origin_url ?? null, columns.branch ?? null, digest, this.now(), expiresAt, id, this.writer);
      if (!changed.changes) throw new RecoveryHold("The capture attempt was retired before publication.");
      this.hold(checkout, null);
    });
  }

  /** Retire scratch left by a published or empty result, or by a failed attempt. */
  private retireCleanupDebt(): void {
    const rows = this.db().prepare(`SELECT * FROM managed_recovery_captures WHERE cleanup_pending=1 AND state<>'capturing'`).all() as unknown as CaptureRow[];
    for (const row of rows) {
      const owned = row.state === "published" ? [row.staging_path] : [row.staging_path, row.item_path];
      if (owned.every(removeOwned)) this.db().prepare("UPDATE managed_recovery_captures SET cleanup_pending=0 WHERE id=?").run(row.id);
    }
  }

  /**
   * An attempt whose writer was a previous daemon cannot still be running: one daemon owns
   * the state home. Discard only that attempt's staged or promoted payload and pin.
   */
  private async reconcileAbandoned(): Promise<void> {
    const captures = this.db().prepare("SELECT * FROM managed_recovery_captures WHERE state='capturing' AND writer<>?")
      .all(this.writer) as unknown as CaptureRow[];
    for (const row of captures) {
      const clean = removeOwned(row.staging_path) && removeOwned(row.item_path);
      this.db().prepare("UPDATE managed_recovery_captures SET state='abandoned',cleanup_pending=?,reason=? WHERE id=? AND state='capturing'")
        .run(clean ? 0 : 1, "Interrupted before publication", row.id);
    }
    const restores = this.db().prepare("SELECT * FROM managed_recovery_restores WHERE state IN ('restoring','promoting') AND writer<>?")
      .all(this.writer) as unknown as RestoreRow[];
    for (const row of restores) {
      const run = this.resumeRestore(row);
      this.restoring.set(row.id, run);
      // One attempt's failure must not keep the others, or this tick's captures, from settling.
      await run.catch(error => console.error("[recovery] restore resume failed:", error)).finally(() => this.restoring.delete(row.id));
    }
  }

  private capture_(id: string): CaptureRow | undefined {
    return this.db().prepare("SELECT * FROM managed_recovery_captures WHERE id=?").get(id) as unknown as CaptureRow | undefined;
  }

  private valid(row: CaptureRow | undefined): row is CaptureRow {
    return !!row && row.state === "published" && row.expires_at !== null && row.expires_at > this.now();
  }

  /**
   * At expiry deny new starts and unpublished handoffs, fence and join any restore writer,
   * remove only proven attempt-owned files, then remove the item bytes and base pin once no
   * reader remains. A completed restore is independent and is never touched.
   */
  async sweepExpired(): Promise<void> {
    const due = this.db().prepare("SELECT * FROM managed_recovery_captures WHERE state='published' AND expires_at<=?")
      .all(this.now()) as unknown as CaptureRow[];
    for (const row of due) {
      const active = this.db().prepare("SELECT * FROM managed_recovery_restores WHERE capture_id=? AND state IN ('restoring','promoting')")
        .all(row.id) as unknown as RestoreRow[];
      for (const restore of active) {
        await this.restoring.get(restore.id);
        const current = this.restore_(restore.id);
        if (current && (current.state === "restoring" || current.state === "promoting")) this.abortRestore(current);
      }
      // An attempt whose destination could not be removed stays open; keep the item published
      // (it is already past expiry, so nothing new can start) so the next sweep retries it.
      if (this.db().prepare("SELECT 1 FROM managed_recovery_restores WHERE capture_id=? AND state IN ('restoring','promoting')").get(row.id)) continue;
      if ((this.readers.get(row.id) ?? 0) > 0) continue;
      if (!removeOwned(row.item_path)) continue;
      this.db().prepare("UPDATE managed_recovery_captures SET state='expired',expired_at=? WHERE id=? AND state='published'").run(this.now(), row.id);
    }
  }

  private restore_(id: string): RestoreRow | undefined {
    return this.db().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(id) as unknown as RestoreRow | undefined;
  }

  /**
   * Create the attempt's private workspace exclusively through its parent held open and journal
   * the identity that creation proved, empty, or confirm the one already journaled is still there.
   * Nothing read back by path is adopted: a directory that took the path, or a file put in the new
   * workspace, is never journaled as the attempt's. Anything else at the path is not this attempt's.
   */
  private ensureWorkspace(row: RestoreRow): void {
    const current = identity(row.private_path);
    if (current) {
      const owned = this.workspaceOwnership(row);
      if (owned) throw new RecoveryHold(owned);
      return;
    }
    const parent = dirname(row.private_path);
    const internal = parent === join(this.root, "restores");
    if (internal) mkdirSync(parent, { recursive: true, mode: 0o700 });
    // A cross-filesystem workspace is a sibling of the destination. Its parent was resolved when
    // the restore was requested; one swapped for a symlink since (while the daemon was down, or
    // during an await) would redirect replay writes, possibly into a managed checkout. The parent
    // is held open and checked while held, and the workspace is created through it.
    const resolves = () => {
      if (internal) return true;
      let resolved: string | null = null;
      try { resolved = realpathSync(parent); } catch { /* reported below */ }
      const capture = this.capture_(row.capture_id);
      return resolved === parent && parent === dirname(row.destination) && !!capture && !this.insideManagedPath(parent, capture.path);
    };
    const changed = () => new RecoveryHold("The destination path changed during restore. Choose a separate location.");
    if (!resolves()) throw changed();
    const held = holdDirectory(parent);
    if (held === null) throw changed();
    try {
      if (!resolves() || !heldAt(held, parent)) throw changed();
      const created = createDirectoryAt(held, basename(row.private_path));
      if (!created) throw new RecoveryHold(workspaceNotOwned(row.private_path));
      this.hook("restore:workspace-created", row.id);
      this.db().prepare("UPDATE managed_recovery_restores SET workspace_identity=?,workspace_manifest=? WHERE id=? AND writer=?")
        .run(created, digestLines([]), row.id, this.writer);
    } finally { closeSync(held); }
  }

  /**
   * Record what the workspace holds at the end of one of this writer's own write phases. Each
   * accepted state is one line: promotion accepts the workspace with or without `checkout`, so a
   * crash on either side of the rename still proves ownership.
   */
  private journalWorkspace(row: RestoreRow, manifests: (string | null)[]): void {
    this.db().prepare("UPDATE managed_recovery_restores SET workspace_manifest=? WHERE id=? AND writer=?")
      .run(manifests.every(Boolean) ? manifests.join("\n") : null, row.id, this.writer);
  }

  /**
   * Null when the workspace is provably this attempt's: the journaled directory, holding exactly
   * the entries its writer last recorded, in `checkout` and `tmp` alike. Otherwise the blocker.
   * Anything written while no writer was active (across a crash, restart or expiry) fails this.
   */
  private workspaceOwnership(row: RestoreRow): string | null {
    const owned = this.ownedWorkspace(row);
    return typeof owned === "string" ? owned : null;
  }

  /** The workspace's entries as read once and proven against the journal, or the blocker. */
  private ownedWorkspace(row: RestoreRow): string[] | string {
    const journaled = this.restore_(row.id) ?? row;
    if (identity(row.private_path) !== journaled.workspace_identity) return workspaceNotOwned(row.private_path);
    const lines = manifestLines(row.private_path);
    if (lines === null) return workspaceUnproven(row.private_path);
    const digests = journaled.workspace_manifest?.split("\n") ?? [];
    if (digests.includes(digestLines(lines))) return lines;
    // A crash just after the promotion exchange, before its journal, leaves the attempt's own empty
    // reservation where the checkout was, beside a workspace that is otherwise as journaled.
    if (recordsDirectory(lines, "checkout", journaled.reserved_identity, { empty: true })
      && digests.includes(digestLines(linesWithout(lines, "checkout")))) return lines;
    return workspaceUnproven(row.private_path);
  }

  /**
   * Remove the attempt's private workspace only while it is provably the attempt's (see
   * `workspaceOwnership`). Returns the blocker to record when ownership cannot be verified; the
   * workspace and everything in it are then left in place.
   */
  private releaseWorkspace(row: RestoreRow): string | null {
    if (!identity(row.private_path)) return null;
    const owned = this.ownedWorkspace(row);
    if (typeof owned === "string") return owned;
    // Only the proven entries of the proven directory are removed: one added since the proof stops
    // removal and stays, and a directory that took the workspace's path is never removed.
    this.hook("restore:releasing", row.id);
    const proven = (this.restore_(row.id) ?? row).workspace_identity;
    return proven && removeListed(row.private_path, owned, proven) ? null : workspaceUnproven(row.private_path);
  }


  /**
   * Replay into a checkout created exclusively in the workspace held open: the directory is made
   * under a random private name and renamed to `checkout` without replacing anything, so replay
   * never writes into a directory it did not create. Every Git command in it runs only while the
   * workspace path still names the journaled workspace and `checkout` still names that directory.
   * The configuration probes go to the daemon's scratch when it shares the workspace's filesystem.
   */
  private async replayInto(row: RestoreRow, scratch: string, capture: CaptureRow, label: string): Promise<ReplayRecord> {
    const checkout = join(row.private_path, "checkout");
    const workspace = holdDirectory(row.private_path);
    let held: number | null = null;
    let probeFd: number | null = null;
    try {
      if (workspace === null || heldIdentity(workspace) !== (this.restore_(row.id) ?? row).workspace_identity)
        throw new RecoveryHold(workspaceNotOwned(row.private_path));
      const created = createDirectoryAt(workspace, "checkout");
      if (!created) throw new RecoveryHold(workspaceUnproven(row.private_path));
      held = holdDirectoryAt(workspace, "checkout");
      if (held === null || heldIdentity(held) !== created) throw new RecoveryHold(workspaceUnproven(row.private_path));
      const checkoutFd = held;
      const guard = () => {
        this.hook("restore:replaying", row.id);
        if (!heldAt(workspace, row.private_path) || !heldAt(checkoutFd, checkout)) throw new RecoveryHold(workspaceUnproven(row.private_path));
      };
      // The probes are created through a directory held open, and their Git commands run only while
      // it is still at its path: the daemon's scratch when it shares the workspace's filesystem,
      // otherwise the verified workspace itself.
      const sameDevice = statSync(scratch).dev === fstatSync(workspace).dev;
      if (sameDevice) {
        probeFd = holdDirectory(scratch);
        if (probeFd === null) throw new RecoveryHold(workspaceUnproven(row.private_path));
      }
      const probe = sameDevice ? { probeRoot: scratch, probeRootFd: probeFd! } : { probeRoot: row.private_path, probeRootFd: workspace };
      return await replayRecoveryItem(capture.item_path, checkout, join(scratch, "replay"), expectation(capture, label), label, { ...probe, guard });
    } finally {
      if (probeFd !== null) closeSync(probeFd);
      if (held !== null) closeSync(held);
      if (workspace !== null) closeSync(workspace);
    }
  }

  /** Remove the reservation the exchange put at the workspace's `checkout`, only while it is that empty directory. */
  private removeDisplaced(row: RestoreRow, reserved: string): boolean {
    const workspace = holdDirectory(row.private_path);
    if (workspace === null) return false;
    try {
      return heldIdentity(workspace) === (this.restore_(row.id) ?? row).workspace_identity
        && removeEmptyDirectory(workspace, "checkout", reserved);
    } finally { closeSync(workspace); }
  }

  /**
   * Reserve the destination exclusively and return the reservation's identity. The directory is
   * made under a random private name in the destination's parent, held open, and then renamed to
   * the destination without replacing anything there, so the attempt knows exactly which directory
   * it created. When the parent is no longer the one the destination path names, only that
   * directory is removed again, through the held parent, while it is still that empty directory.
   */
  private reserve(row: RestoreRow, capture: CaptureRow): string {
    if (!this.destinationResolves(row, capture.path, false)) throw new RecoveryHold(DESTINATION_PATH_CHANGED);
    const native = nativePlanFiles();
    const name = basename(row.destination);
    const parent = holdDirectory(dirname(row.destination));
    if (parent === null) throw new RecoveryHold(DESTINATION_PATH_CHANGED);
    try {
      const making = `.mission-control-reserving-${randomUUID()}`;
      let reserved: string | null = null;
      try { native.makePlanDirectory(parent, making); reserved = directoryIdentityAt(parent, making); } catch { /* reported below */ }
      if (!reserved || !emptyDirectoryAt(parent, making)) throw new RecoveryHold(DESTINATION_PATH_CHANGED);
      try { native.renamePlanEntry(parent, making, name, false); } catch {
        removeEmptyDirectory(parent, making, reserved);
        throw new RecoveryHold("The destination is occupied.");
      }
      this.hook("restore:reserved-unchecked", row.id);
      if (!heldAt(parent, dirname(row.destination)) || !this.destinationResolves(row, capture.path, true) || identity(row.destination) !== reserved) {
        removeEmptyDirectory(parent, name, reserved);
        throw new RecoveryHold(DESTINATION_PATH_CHANGED);
      }
      return reserved;
    } finally { closeSync(parent); }
  }

  /**
   * Remove the journaled empty reservation through the destination's parent held open, only while
   * that parent is the one the path names and the entry is the directory this attempt created.
   * Null once it is gone; otherwise why it was kept, without a final period.
   */
  private removeReservation(row: RestoreRow): string | null {
    const replaced = "The reserved destination is no longer the empty directory this attempt created";
    const parent = row.reserved_identity ? holdDirectory(dirname(row.destination)) : null;
    if (parent === null) return replaced;
    try {
      if (removeEmptyDirectory(parent, basename(row.destination), row.reserved_identity!, () => this.hook("restore:unreserving", row.id))) return null;
      return directoryIdentityAt(parent, basename(row.destination)) === row.reserved_identity ? "The reserved destination is no longer empty" : replaced;
    } finally { closeSync(parent); }
  }

  /**
   * Promotion: one atomic exchange of the replayed checkout with the empty reservation, made
   * between the workspace and the destination's parent, both held open and proven to be the
   * journaled workspace and the resolved parent. Nothing at the destination is ever replaced or
   * unlinked. The exchange must hand back the empty reservation and leave the checkout in the
   * parent, which must still be the resolved one. Otherwise it is undone through the same two held
   * directories, so a parent swapped meanwhile is never reached; when what the exchange swapped
   * cannot be proven to still be there, both entries are kept where they are.
   */
  private promote(row: RestoreRow, capture: CaptureRow, reserved: string, promoted: string): void {
    const native = nativePlanFiles();
    const name = basename(row.destination);
    const workspace = holdDirectory(row.private_path);
    const parent = holdDirectory(dirname(row.destination));
    try {
      if (workspace === null || heldIdentity(workspace) !== (this.restore_(row.id) ?? row).workspace_identity
        || directoryIdentityAt(workspace, "checkout") !== promoted) throw new RecoveryHold(workspaceUnproven(row.private_path));
      // The destination is checked last, with no walk between it and the exchange.
      if (parent === null || !this.destinationResolves(row, capture.path, true)) throw new RecoveryHold(DESTINATION_PATH_CHANGED);
      if (directoryIdentityAt(parent, name) !== reserved || !emptyDirectoryAt(parent, name)) throw new RecoveryHold("The destination is occupied.");
      this.hook("restore:renaming", row.id);
      try { native.renamePlanEntry(workspace, "checkout", name, true, parent); } catch (error) {
        throw new RecoveryHold(/cross-device/i.test(String(error))
          ? "The destination moved to a different filesystem during restore. Choose the location again." : DESTINATION_PATH_CHANGED);
      }
      this.hook("restore:exchange-check", row.id);
      const back = directoryIdentityAt(workspace, "checkout");
      const there = directoryIdentityAt(parent, name);
      const problem = back !== reserved || !emptyDirectoryAt(workspace, "checkout") ? "The destination is occupied."
        : there !== promoted || !heldAt(parent, dirname(row.destination)) || !this.destinationResolves(row, capture.path, true)
          || identity(row.destination) !== promoted ? DESTINATION_PATH_CHANGED : null;
      if (!problem) return;
      const kept = `The destination changed during promotion. The replayed checkout and what was at ${row.destination} were left where they are; review them.`;
      if (back === null || there !== promoted || directoryIdentityAt(workspace, "checkout") !== back || directoryIdentityAt(parent, name) !== promoted)
        throw new RecoveryHold(kept);
      try { native.renamePlanEntry(workspace, "checkout", name, true, parent); } catch { throw new RecoveryHold(kept); }
      throw new RecoveryHold(problem);
    } finally {
      if (workspace !== null) closeSync(workspace);
      if (parent !== null) closeSync(parent);
    }
  }

  /**
   * The destination's parent still resolves to itself (and so does the destination once it
   * exists), and the destination is outside managed checkouts: no ancestor became a link since
   * the request resolved it.
   */
  private destinationResolves(row: RestoreRow, capturePath: string, exists: boolean): boolean {
    try {
      if (realpathSync(dirname(row.destination)) !== dirname(row.destination)) return false;
      if (exists && realpathSync(row.destination) !== row.destination) return false;
    } catch { return false; }
    return !this.insideManagedPath(row.destination, capturePath);
  }

  /** Abort an unpublished restore: remove its private files and any reservation proven to be ours. */
  private abortRestore(row: RestoreRow, reason = EXPIRED): void {
    const workspace = this.releaseWorkspace(row);
    const current = identity(row.destination);
    const capture = this.capture_(row.capture_id);
    let blocked: string | null = null;
    // Removal follows the path as it resolves now: never through an ancestor that became a link.
    if (current && (!capture || !this.destinationResolves(row, capture.path, true))) blocked = "The destination path changed during restore and was left untouched.";
    else if (current && current === row.promoted_identity) {
      // The same directory is not proof of the same contents: the operator may have written into
      // it while the daemon was down. Remove it only when every entry is still what was promoted.
      const before = manifestLines(row.destination);
      if (before !== null && digestLines(before) === row.promoted_manifest) {
        // Removal is bound to the proven entries: each goes only while it is the same inode, and a
        // directory that gained an entry is not removed. The path is checked again just before.
        this.hook("restore:removing", row.id);
        if (!capture || !this.destinationResolves(row, capture.path, true)) blocked = "The destination path changed during restore and was left untouched.";
        else if (!removeListed(row.destination, before, row.promoted_identity!, path => this.hook("restore:removing-entry", row.id, path))) {
          this.hook("restore:removal-failed", row.id);
          // Never record an abort over files still at the destination. The remains are journaled as
          // the attempt's only when the failed removal explains them: each one was among the proven
          // entries, unchanged. Anything else appeared meanwhile and is left with a blocker. The
          // retry manifest is that same validated read, so nothing arriving after it is adopted.
          const remains = onlyRemovedFrom(row.destination, before);
          if (remains) {
            this.hook("restore:removal-checked", row.id);
            this.db().prepare(`UPDATE managed_recovery_restores SET promoted_manifest=?,error=?
              WHERE id=? AND state IN ('restoring','promoting')`)
              .run(digestLines(remains), joinReasons(
                `The restored checkout at ${row.destination} could not be removed after the recovery link expired; removal will be retried.`,
                workspace), row.id);
            return;
          }
          blocked = `The restored checkout at ${row.destination} changed while it was being removed and was left untouched; review or remove it.`;
        }
      } else blocked = `The restored checkout at ${row.destination} changed after it was moved into place and was left untouched; review or remove it.`;
    } else if (current && current === row.reserved_identity) {
      const kept = this.removeReservation(row);
      if (kept) blocked = `${kept}.`;
    }
    else if (current && row.state === "promoting") blocked = "The destination changed during restore and was left untouched.";
    const blocker = joinReasons(blocked, workspace);
    this.db().prepare("UPDATE managed_recovery_restores SET state=?,error=? WHERE id=? AND state IN ('restoring','promoting')")
      .run(blocker ? "blocked" : "aborted", blocker ?? reason, row.id);
  }

  /** Startup: resume the same fenced attempt while the item is valid, otherwise abort and clean. */
  private async resumeRestore(row: RestoreRow): Promise<void> {
    const capture = this.capture_(row.capture_id);
    if (!this.valid(capture)) { this.abortRestore(row); return; }
    const claimed = this.db().prepare("UPDATE managed_recovery_restores SET writer=? WHERE id=? AND writer=?").run(this.writer, row.id, row.writer);
    if (!claimed.changes) return;
    const current = identity(row.destination);
    if (row.state === "promoting" && current && current === row.promoted_identity) {
      // The rename happened. Verify the same generation before the durable handoff.
      try { await this.handoff({ ...row, writer: this.writer }, capture); } catch (error) { this.settleUnverifiedResume(row, error); }
      return;
    }
    if (current && row.state === "promoting" && row.reserved_identity === null) {
      // The rename already happened and something else now holds the path: keep it and block.
      this.db().prepare("UPDATE managed_recovery_restores SET state='blocked',error=? WHERE id=?")
        .run(joinReasons("The destination changed during restore and was left untouched.", this.releaseWorkspace(row)), row.id);
      return;
    }
    if (current && current !== row.reserved_identity) {
      const workspace = this.releaseWorkspace(row);
      this.db().prepare("UPDATE managed_recovery_restores SET state=?,error=? WHERE id=?")
        .run(workspace ? "blocked" : "failed", joinReasons("The destination is occupied.", workspace), row.id);
      return;
    }
    if (current && !this.destinationResolves(row, capture.path, true)) {
      // The reservation keeps its inode when its parent is moved and linked back: never remove through that.
      this.db().prepare("UPDATE managed_recovery_restores SET state='blocked',error=? WHERE id=?")
        .run(joinReasons("The destination path changed during restore and was left untouched.", this.releaseWorkspace(row)), row.id);
      return;
    }
    const kept = current ? this.removeReservation(row) : null;
    if (kept) {
      this.db().prepare("UPDATE managed_recovery_restores SET state='blocked',error=? WHERE id=?")
        .run(joinReasons(`${kept} and was left untouched.`, this.releaseWorkspace(row)), row.id);
      return;
    }
    // Retry from a fresh workspace, but never by discarding one this attempt cannot prove it owns.
    const workspace = this.releaseWorkspace(row);
    if (workspace) {
      this.db().prepare("UPDATE managed_recovery_restores SET state='blocked',error=? WHERE id=?").run(workspace, row.id);
      return;
    }
    this.db().prepare(`UPDATE managed_recovery_restores SET state='restoring',reserved_identity=NULL,promoted_identity=NULL,
      promoted_manifest=NULL,workspace_identity=NULL,workspace_manifest=NULL WHERE id=?`).run(row.id);
    await this.runRestore({ ...row, state: "restoring", writer: this.writer, reserved_identity: null, promoted_identity: null,
      promoted_manifest: null, workspace_identity: null, workspace_manifest: null }, capture);
  }

  /**
   * A promoted checkout that fails verification after a restart is never handed off. Its bytes
   * sat at the operator-visible path while the daemon was down, so ownership of the contents is
   * ambiguous: keep the directory and record a visible blocker instead of deleting it.
   */
  private settleUnverifiedResume(row: RestoreRow, error: unknown): void {
    if (error instanceof RecoveryInterrupted) return;
    const latest = this.restore_(row.id);
    if (!latest || latest.state !== "promoting" || latest.writer !== this.writer) return;
    if (error instanceof RecoveryExpired) { this.abortRestore(latest); return; }
    const workspace = this.releaseWorkspace(latest);
    const reason = error instanceof Error ? error.message : String(error);
    // A changed or replaced destination already says it was left untouched.
    const kept = error instanceof PromotedChanged ? reason
      : `${reason} The checkout at ${row.destination} was left in place; review or remove it, then restore to another location.`;
    this.db().prepare("UPDATE managed_recovery_restores SET state='blocked',error=? WHERE id=? AND state='promoting'")
      .run(joinReasons(kept, workspace === reason ? null : workspace), row.id);
  }

  /**
   * Restore a recovery item to a separate checkout. A retry for the same destination after
   * handoff returns the completed receipt without replaying or altering it.
   */
  async restore(captureId: string, requested: string): Promise<{ ok: true; restore: RecoveryRestoreView; baseOid: string } | { ok: false; status: 404 | 409 | 410 | 422 | 503; error: string }> {
    if (this.stopping) return { ok: false, status: 503, error: "Recovery diffs are stopping; retry after the daemon restarts." };
    const capture = this.capture_(captureId);
    if (!capture || (capture.state !== "published" && capture.state !== "expired")) return { ok: false, status: 404, error: "Unknown recovery item" };
    if (!isAbsolute(requested)) return { ok: false, status: 422, error: "Choose an absolute destination path." };
    const normalized = normalize(resolve(requested));
    // Resolve every symlink in the parent: directory creation follows them, so a separation
    // check on the spelled path could be bypassed by an alias into a managed checkout.
    let destination: string;
    try {
      if (!statSync(dirname(normalized)).isDirectory()) throw new Error();
      destination = join(realpathSync(dirname(normalized)), basename(normalized));
    } catch {
      return { ok: false, status: 422, error: "The destination's parent directory does not exist." };
    }
    const completed = this.db().prepare("SELECT * FROM managed_recovery_restores WHERE capture_id=? AND destination=? AND state='completed'")
      .get(captureId, destination) as unknown as RestoreRow | undefined;
    if (completed) return { ok: true, restore: restoreView(completed), baseOid: capture.base_oid! };
    if (!this.valid(capture)) return { ok: false, status: 410, error: "This recovery link has expired." };
    if (this.insideManagedPath(destination, capture.path))
      return { ok: false, status: 422, error: "Restore to a separate location, not into a managed checkout." };
    if (identity(destination)) return { ok: false, status: 409, error: "The destination is occupied." };
    if (this.db().prepare("SELECT 1 FROM managed_recovery_restores WHERE destination=? AND state IN ('restoring','promoting')").get(destination))
      return { ok: false, status: 409, error: "A restore to this destination is already running." };
    const id = randomUUID();
    const row: RestoreRow = { id, capture_id: captureId, destination, private_path: this.restoreWorkspace(id, destination), state: "restoring",
      writer: this.writer, reserved_identity: null, promoted_identity: null, promoted_manifest: null, workspace_identity: null, workspace_manifest: null, expires_at: capture.expires_at!, created_at: this.now(),
      completed_at: null, error: null };
    // Record the attempt, its source, expiry, destination and private paths before creating anything.
    this.db().prepare(`INSERT INTO managed_recovery_restores(id,capture_id,destination,private_path,state,writer,expires_at,created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(id, captureId, destination, row.private_path, "restoring", this.writer, row.expires_at, row.created_at);
    const run = this.runRestore(row, capture);
    this.restoring.set(id, run);
    await run.finally(() => this.restoring.delete(id));
    const done = this.restore_(id)!;
    return done.state === "completed" ? { ok: true, restore: restoreView(done), baseOid: capture.base_oid! }
      : { ok: false, status: 409, error: done.error ?? "Restore failed." };
  }

  /**
   * The attempt's private workspace. Promotion is a rename, which cannot cross filesystems, so
   * when the destination's parent is on another device the workspace is a private (0700)
   * sibling of the destination instead of a directory under the state home. Either path is
   * journaled before anything is created, so restart and expiry clean it the same way.
   */
  private restoreWorkspace(id: string, destination: string): string {
    const restores = join(this.root, "restores");
    mkdirSync(restores, { recursive: true, mode: 0o700 });
    return statSync(restores).dev === statSync(dirname(destination)).dev
      ? join(restores, id) : join(dirname(destination), `.mission-control-restore-${id}`);
  }

  /** True when `destination` (already symlink-resolved) is in a checkout, pool or recovery storage. */
  private insideManagedPath(destination: string, original: string): boolean {
    const owned = this.db().prepare("SELECT path FROM managed_episode_checkouts").all().map(row => String(row.path));
    const managed = [original, this.root, WORKTREES_DIR, WORKTREE_POOLS_DIR, CHECK_WORKTREES_DIR, ...owned];
    if (managed.flatMap(path => { try { return [path, realpathSync(path)]; } catch { return [path]; } })
      .some(path => destination === path || destination.startsWith(path + "/"))) return true;
    // By identity too: on a case-insensitive volume a differently capitalized spelling names the
    // same directory, and realpath keeps the spelling it was given.
    const statId = (path: string) => { try { const s = statSync(path); return `${s.dev}:${s.ino}`; } catch { return null; } };
    const ids = new Set(managed.map(statId).filter(id => id !== null));
    for (let at = destination; ; at = dirname(at)) {
      const id = statId(at);
      if (id && ids.has(id)) return true;
      if (dirname(at) === at) return false;
    }
  }

  private fenced(row: RestoreRow, capture: CaptureRow): void {
    const current = this.restore_(row.id);
    if (!current || current.writer !== this.writer || (current.state !== "restoring" && current.state !== "promoting"))
      throw new RecoveryInterrupted();
    if (!this.valid(this.capture_(capture.id))) throw new RecoveryExpired();
  }

  private async runRestore(row: RestoreRow, capture: CaptureRow): Promise<void> {
    this.readers.set(capture.id, (this.readers.get(capture.id) ?? 0) + 1);
    const checkout = join(row.private_path, "checkout");
    const scratch = join(this.root, "verify", row.id);
    try {
      if (digestTree(capture.item_path) !== capture.digest) throw new RecoveryHold("The recovery item failed its integrity check.");
      this.ensureWorkspace(row);
      this.hook("restore:workspace-ready", row.id);
      const label = row.id.slice(0, 8);
      // Replay's private indexes go to the daemon's own scratch, never into the workspace, so the
      // workspace holds the replayed checkout and nothing else.
      rmSync(scratch, { recursive: true, force: true });
      mkdirSync(scratch, { recursive: true, mode: 0o700 });
      const record = await this.replayInto(row, scratch, capture, label);
      this.hook("restore:replay-written", row.id);
      // The workspace becomes the attempt's only when one read of it is provably the replay's own
      // work, by path, by identity and by content. Every entry is one replay writes (the captured
      // files and their directories, and its Git metadata) and is exactly the entry replay recorded
      // when it finished (same inode, mode, size and times, so nothing was added, swapped or
      // rewritten since); then, read-only, every file is proven to hold what replay wrote, and the
      // object store to hold exactly the item's objects; then a second read must equal the first,
      // so nothing changed while it was proven. That read is what gets journaled. Otherwise nothing
      // is journaled, so cleanup keeps the workspace and reports it.
      const isReplayed = await replayedEntries(capture.item_path, expectation(capture, label), label);
      const written = manifestLines(row.private_path);
      if (!written || !manifestEntries(written).every(({ path, kind }) => path === "checkout" ? kind === "d"
          : path.startsWith("checkout/") && isReplayed(path.slice("checkout/".length), kind))
        || digestLines(linesUnder(written, "checkout")) !== digestLines(record.entries)) throw new RecoveryHold(workspaceUnproven(row.private_path));
      try {
        this.hook("restore:proving", row.id);
        await proveReplay(capture.item_path, checkout, join(scratch, "prove"), expectation(capture, label), label, record);
      } catch (error) {
        throw new RecoveryHold(error instanceof RecoveryHold ? workspaceUnproven(row.private_path) : String(error));
      } finally { rmSync(scratch, { recursive: true, force: true }); }
      const reread = manifestLines(row.private_path);
      if (!reread || digestLines(reread) !== digestLines(written)) throw new RecoveryHold(workspaceUnproven(row.private_path));
      this.journalWorkspace(row, [digestLines(written)]);
      await this.crashPoint("restore:replayed", row.id);
      this.fenced(row, capture);
      // Anything written into the workspace during the pause is not adopted: the promotion journal
      // below is derived from this one proven read, never from a later one.
      const proven = this.ownedWorkspace(row);
      if (typeof proven === "string") throw new RecoveryHold(proven);
      const promoted = identity(checkout);
      if (!recordsDirectory(proven, "checkout", promoted)) throw new RecoveryHold(workspaceUnproven(row.private_path));
      const manifest = digestLines(linesUnder(proven, "checkout"));
      const reserved = this.reserve(row, capture);
      this.db().prepare("UPDATE managed_recovery_restores SET state='promoting',reserved_identity=?,promoted_identity=?,promoted_manifest=? WHERE id=? AND writer=?")
        .run(reserved, promoted, manifest, row.id, this.writer);
      this.journalWorkspace(row, [digestLines(proven), digestLines(linesWithout(proven, "checkout"))]);
      await this.crashPoint("restore:reserved", row.id);
      const journaled = { ...row, state: "promoting" as const, reserved_identity: reserved, promoted_identity: promoted, promoted_manifest: manifest };
      this.fenced(journaled, capture);
      // The source must still be the journaled workspace and replayed checkout, read once.
      const source = this.ownedWorkspace(journaled);
      if (typeof source === "string") throw new RecoveryHold(source);
      if (identity(checkout) !== promoted || digestLines(linesUnder(source, "checkout")) !== manifest) throw new RecoveryHold(workspaceUnproven(row.private_path));
      this.promote(row, capture, reserved, promoted!);
      await this.crashPoint("restore:exchanged", row.id);
      // The reservation now sits in the workspace. That state is journaled, and the reservation
      // stops being named, before it is removed: its inode is never freed while the journal names it.
      // The read journaled is adopted only while it shows the same reservation, still empty, beside
      // a workspace that is otherwise as journaled: a file the operator put in it during the pause
      // keeps the whole workspace unrecorded and blocks the restore.
      const swapped = manifestLines(row.private_path);
      const kept = digestLines(linesWithout(source, "checkout"));
      if (!swapped || digestLines(linesWithout(swapped, "checkout")) !== kept
        || !recordsDirectory(swapped, "checkout", reserved, { empty: true })) throw new RecoveryHold(workspaceUnproven(row.private_path));
      // One transaction: a crash between clearing the reservation and journaling the swapped
      // workspace would leave a state no restart could prove.
      this.db().prepare("UPDATE managed_recovery_restores SET reserved_identity=NULL,workspace_manifest=? WHERE id=? AND writer=?")
        .run([kept, digestLines(swapped)].join("\n"), row.id, this.writer);
      await this.crashPoint("restore:exchange-journaled", row.id);
      // The displaced reservation is removed through the workspace held open, only while it is the
      // reservation this attempt made, still empty. Anything else is kept and nothing is handed off.
      this.hook("restore:releasing-reservation", row.id);
      if (!this.removeDisplaced(row, reserved)) throw new RecoveryHold(workspaceUnproven(row.private_path));
      const moved = { ...journaled, reserved_identity: null };
      await this.crashPoint("restore:promoted", row.id);
      await this.handoff(moved, capture);
    } catch (error) {
      // A fenced writer or a simulated crash leaves the journal for its owner or the next daemon.
      if (error instanceof RecoveryInterrupted) return;
      const current = this.restore_(row.id);
      if (current && (current.state === "restoring" || current.state === "promoting"))
        this.abortRestore(current, error instanceof Error ? error.message : String(error));
      const after = this.restore_(row.id);
      if (after?.state === "aborted" && !(error instanceof RecoveryExpired))
        this.db().prepare("UPDATE managed_recovery_restores SET state='failed' WHERE id=?").run(row.id);
    } finally {
      // The reader is released even when scratch cannot be removed, so the item can still expire.
      try { rmSync(scratch, { recursive: true, force: true }); } finally { this.release(capture.id); }
    }
  }

  /**
   * The promoted checkout is still the attempt's own: the same directory at the same resolved
   * location, holding exactly what was journaled at promotion. Verification is read-only, so that
   * journal stays the ownership proof an expiry abort compares against; anything the operator
   * adds, even a file Git ignores, fails this and the checkout is kept, never handed off.
   */
  private promotedStillOwned(row: RestoreRow): void {
    let resolved: string | null = null;
    try { resolved = realpathSync(row.destination); } catch { /* reported below */ }
    if (resolved !== row.destination || identity(row.destination) !== row.promoted_identity)
      throw new PromotedChanged("The destination changed during restore and was left untouched.");
    const manifest = contentManifest(row.destination);
    if (manifest === null || manifest !== row.promoted_manifest)
      throw new PromotedChanged(`The restored checkout at ${row.destination} changed after it was moved into place and was left untouched; review or remove it.`);
  }

  /** Only a durable verified handoff before expiry transfers the checkout and exposes its path. */
  private async handoff(row: RestoreRow, capture: CaptureRow): Promise<void> {
    this.fenced(row, capture);
    this.promotedStillOwned(row);
    // The workspace is only checked here, never written: its journal stays the proof cleanup uses.
    if (identity(row.private_path)) {
      const owned = this.workspaceOwnership(row);
      if (owned) throw new RecoveryHold(owned);
    }
    // Verification scratch lives in the daemon's private state, outside the workspace and the
    // destination, and is always this attempt's own to replace and remove.
    const scratch = join(this.root, "verify", row.id);
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    try { await verifyReplay(row.destination, scratch, expectation(capture, "")); }
    finally { rmSync(scratch, { recursive: true, force: true }); }
    this.promotedStillOwned(row);
    await this.crashPoint("restore:verified", row.id);
    // The receipt names the directory that was verified: check it once more just before writing it.
    this.promotedStillOwned(row);
    const done = this.db().prepare(`UPDATE managed_recovery_restores SET state='completed',completed_at=?,error=NULL
      WHERE id=? AND writer=? AND state='promoting' AND expires_at>?`).run(this.now(), row.id, this.writer, this.now());
    if (!done.changes) throw new RecoveryExpired();
    // The handoff stands; a workspace that cannot be released is recorded on the receipt.
    const workspace = this.releaseWorkspace(row);
    if (workspace) this.db().prepare("UPDATE managed_recovery_restores SET error=? WHERE id=?").run(workspace, row.id);
  }

  /**
   * Phase 3's guard: the evidence for this exact generation, with the item's bytes held present
   * (the expiry sweep skips it) until `release`. Expired or missing evidence returns null; the
   * caller still compares the source fingerprint with `recoveryEvidenceMatches` before mutation.
   */
  holdEvidence(episodeId: string, repoRoot: string, generation: string): { evidence: HeldRecoveryEvidence; release(): void } | null {
    const held = this.evidenceForReturn(episodeId, repoRoot, generation);
    return held.ok ? { evidence: held.evidence, release: held.release } : null;
  }

  /**
   * The one eligibility decision for return: the held evidence, or why there is none. Guarded
   * return maps the refusal to its own hold text and decides nothing about eligibility itself.
   */
  evidenceForReturn(episodeId: string, repoRoot: string, generation: string):
    { ok: true; evidence: HeldRecoveryEvidence; release(): void } | { ok: false; refusal: RecoveryEvidenceRefusal } {
    const found = lookupRecoveryEvidence(episodeId, repoRoot, generation, this.now());
    if (!found.ok) return found;
    const evidence = this.verifiedEvidence(found.evidence);
    if (!evidence) return { ok: false, refusal: "integrity" };
    this.readers.set(evidence.captureId, (this.readers.get(evidence.captureId) ?? 0) + 1);
    let released = false;
    return { ok: true, evidence, release: () => {
      if (released) return;
      released = true;
      this.release(evidence.captureId);
    } };
  }

  /**
   * Revalidate evidence this worker handed out for a return, synchronously, at each provider
   * boundary (before reset, before publication, at the Git start gate): it must still be eligible
   * and the same evidence, and a saved item's bytes on disk must still match the held digest. The
   * reader count only keeps the expiry sweep away; it proves nothing about the bytes, so they are
   * hashed again here, immediately before anything destructive. The coordinator owns what happens
   * when this is false.
   */
  revalidateEvidence(evidence: HeldRecoveryEvidence, now = this.now()): boolean {
    const found = lookupRecoveryEvidence(evidence.episodeId, evidence.repoRoot, evidence.generation, now);
    if (!found.ok) return false;
    const current = this.verifiedEvidence(found.evidence);
    return current !== null && sameRecoveryEvidence(current, evidence);
  }

  /**
   * The one saved-item verification, shared by admission and revalidation: a clean proof binds no
   * digest; a saved item binds its recorded digest only when that digest exists and the item's
   * bytes on disk hash to it now. Null when the item is missing, unreadable, unrecorded or corrupt,
   * because such an item cannot recover the work and so cannot authorize return.
   */
  private verifiedEvidence(evidence: RecoveryEvidence): HeldRecoveryEvidence | null {
    if (evidence.kind !== "published") return { ...evidence, digest: null };
    const row = this.capture_(evidence.captureId);
    if (!row || row.digest == null) return null;
    try {
      return digestTree(row.item_path) === row.digest ? { ...evidence, digest: row.digest } : null;
    } catch { return null; }
  }

  /** Per-checkout recovery state for one episode, for Session history. */
  views(episodeId: string): RecoveryCheckoutView[] {
    return recoveryViews(episodeId, this.now());
  }

  /** `recoveryViewsFor` on this worker's clock. */
  viewsFor(episodeIds: string[]): Map<string, RecoveryCheckoutView[]> {
    return recoveryViewsFor(episodeIds, this.now());
  }
}

class RecoveryInterrupted extends Error {}

function restoreView(row: RestoreRow): RecoveryRestoreView {
  return { id: row.id, destination: row.destination, state: row.state, error: row.error, completedAt: row.completed_at };
}

export function recoveryViews(episodeId: string, now = Date.now()): RecoveryCheckoutView[] {
  return recoveryViewsFor([episodeId], now).get(episodeId) ?? [];
}

/**
 * Recovery views for many episodes at once, keyed by episode id: one query each for their
 * checkouts, their latest results and those results' restores, however many episodes are listed.
 */
export function recoveryViewsFor(episodeIds: string[], now = Date.now()): Map<string, RecoveryCheckoutView[]> {
  const views = new Map<string, RecoveryCheckoutView[]>(episodeIds.map(id => [id, []]));
  if (!episodeIds.length) return views;
  const db = openDb();
  const ids = JSON.stringify(episodeIds);
  const checkouts = db.prepare(`SELECT c.*, e.state AS episode_state FROM managed_episode_checkouts c
    JOIN managed_episodes e ON e.id=c.episode_id WHERE c.episode_id IN (SELECT value FROM json_each(?)) ORDER BY c.rowid`)
    .all(ids) as unknown as (CheckoutRow & { episode_state: string })[];
  // The latest result for each checkout generation: the first row per key in newest-first order.
  const key = (episodeId: string, repoRoot: string, generation: string) => `${episodeId}\0${repoRoot}\0${generation}`;
  const latest = new Map<string, CaptureRow>();
  for (const capture of db.prepare(`SELECT * FROM managed_recovery_captures WHERE episode_id IN (SELECT value FROM json_each(?))
      AND state IN ${RESULT_STATES} ORDER BY created_at DESC`).all(ids) as unknown as CaptureRow[]) {
    const k = key(capture.episode_id, capture.repo_root, capture.generation);
    if (!latest.has(k)) latest.set(k, capture);
  }
  const restores = new Map<string, RecoveryRestoreView[]>();
  for (const row of db.prepare(`SELECT * FROM managed_recovery_restores WHERE capture_id IN (SELECT value FROM json_each(?))
      ORDER BY created_at`).all(JSON.stringify([...latest.values()].map(capture => capture.id))) as unknown as RestoreRow[]) {
    restores.set(row.capture_id, [...(restores.get(row.capture_id) ?? []), restoreView(row)]);
  }
  for (const checkout of checkouts) {
    if (!checkout.end_requested_at) continue;
    const capture = latest.get(key(checkout.episode_id, checkout.repo_root, checkout.generation));
    const returned = checkout.return_state === "returned";
    const base: RecoveryCheckoutView = { repoRoot: checkout.repo_root, path: checkout.released_path ?? checkout.path, state: "pending", reason: null,
      itemId: null, baseOid: null, expiresAt: null, expiresInMs: null, restores: capture ? restores.get(capture.id) ?? [] : [],
      returnState: returned ? "returned" : checkout.return_hold ? "held" : "pending", returnReason: returned ? null : checkout.return_hold ?? null };
    const expired = capture?.state === "expired" || (capture?.expires_at ?? 0) <= now;
    views.get(checkout.episode_id)!.push(!capture
      ? checkout.episode_state !== "ended" || !checkout.shutdown_at ? { ...base, state: "waiting-shutdown" } : { ...base, state: "pending", reason: checkout.recovery_hold }
      : capture.state === "capturing" ? { ...base, state: "saving" }
      : capture.state === "empty" ? { ...base, state: "no-changes", baseOid: capture.base_oid }
      : { ...base, state: expired ? "expired" : "saved", itemId: capture.id, baseOid: capture.base_oid, expiresAt: capture.expires_at,
        expiresInMs: expired ? null : capture.expires_at! - now });
  }
  return views;
}

/**
 * Phase 3's evidence guard: the published or empty result for this exact generation, bound to
 * its fingerprint. Holding it keeps the item bytes present until `release`; an expired item or a
 * changed fingerprint is rejected.
 */
export interface RecoveryEvidence {
  captureId: string;
  kind: "published" | "empty";
  episodeId: string;
  repoRoot: string;
  generation: string;
  fingerprint: string;
  baseOid: string;
  expiresAt: number | null;
}

/**
 * Evidence this worker verified and holds for a return: the complete binding the return intent
 * records, including the digest the saved item's bytes were checked against (null for a clean
 * proof, which has no item). Guarded return persists it as given and never rereads the capture.
 */
export interface HeldRecoveryEvidence extends RecoveryEvidence {
  digest: string | null;
}

/**
 * Why no usable evidence exists for a generation: capture has not produced a result yet, the
 * saved item expired, a clean proof does not cover commits beyond the published base, or the
 * recorded result or its saved bytes fail their integrity check.
 */
export type RecoveryEvidenceRefusal = "pending" | "expired" | "unpublished-commits" | "integrity";

/** The evidence eligibility rules, in one place: usable evidence, or the typed reason there is none. */
export function lookupRecoveryEvidence(episodeId: string, repoRoot: string, generation: string, now = Date.now()):
  { ok: true; evidence: RecoveryEvidence } | { ok: false; refusal: RecoveryEvidenceRefusal } {
  const db = openDb();
  const row = db.prepare(`SELECT * FROM managed_recovery_captures WHERE episode_id=? AND repo_root=? AND generation=?
    AND state IN ('published','empty')`).get(episodeId, repoRoot, generation) as unknown as CaptureRow | undefined;
  if (!row) {
    const expired = db.prepare(`SELECT 1 FROM managed_recovery_captures WHERE episode_id=? AND repo_root=? AND generation=?
      AND state='expired'`).get(episodeId, repoRoot, generation);
    return { ok: false, refusal: expired ? "expired" : "pending" };
  }
  if (row.state === "published" && (row.expires_at ?? 0) <= now) return { ok: false, refusal: "expired" };
  // A clean proof covers only a checkout whose HEAD is the verified published base.
  if (row.state === "empty" && row.head_oid !== row.base_oid) return { ok: false, refusal: "unpublished-commits" };
  if (!row.fingerprint || !row.base_oid) return { ok: false, refusal: "integrity" };
  return { ok: true, evidence: { captureId: row.id, kind: row.state as RecoveryEvidence["kind"], episodeId, repoRoot, generation,
    fingerprint: row.fingerprint, baseOid: row.base_oid, expiresAt: row.expires_at } };
}

export function recoveryEvidence(episodeId: string, repoRoot: string, generation: string, now = Date.now()): RecoveryEvidence | null {
  const found = lookupRecoveryEvidence(episodeId, repoRoot, generation, now);
  return found.ok ? found.evidence : null;
}

/** True only when the source still matches the evidence's fingerprint. */
export function recoveryEvidenceMatches(evidence: RecoveryEvidence, current: { headOid: string; indexTree: string; workTree: string; workBytes: string }): boolean {
  return recoveryFingerprint(current) === evidence.fingerprint;
}

export { RecoveryHold };
