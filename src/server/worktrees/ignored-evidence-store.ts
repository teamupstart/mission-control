import { createHash } from "node:crypto";
import { lstat as fsLstat, readdir, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { IgnoredEvidenceDueEntry } from "@shared/worktree-automatic-cleanup.ts";
import { removeTree } from "../util/remove-tree.ts";
import {
  IGNORED_EVIDENCE_MANIFEST,
  IgnoredEvidenceManifestSchema,
  writeEvidenceManifest,
  type IgnoredEvidenceManifest,
} from "./disposable-ignored.ts";

/**
 * Retained ignored-evidence store (`MISSION_HOME/worktree-ignored-evidence/<checkout>/<batch>/`).
 *
 * Manages both manifested batches written by Phase 2+ (containing `.manifest.json`) and pre-existing
 * legacy batches (no `.manifest.json`). Every scan, reconcile, and purge runs on a single serialized
 * promise chain so concurrent sweeps, paginated reads, and legacy-drain approvals never interleave.
 *
 * Safety invariants:
 * - Never follows symlinks at the root, checkout-slot, batch, manifest, or payload level.
 * - Never crosses a device boundary (`lstat.dev !== rootStat.dev`).
 * - Protects any batch whose checkout matches a restorable or stuck entry in `worktree-holding`.
 * - Enforces an explicit caller gate (`allowLegacy` + optional `expectedLegacyFingerprint`) so
 *   legacy copies never purge without review and approval.
 * - Journals `state: "purging"` atomically into `.manifest.json` before deleting payload files,
 *   rechecks `allowed()` immediately after journaling (reverting cleanly if disabled), and keeps
 *   `.manifest.json` until every payload entry is removed so a crash mid-purge is recoverable.
 */

const LEGACY_BATCH_NAME = /^(\d{10,16})-[0-9a-f-]{8,}$/i;
const MEASURE_CONCURRENCY = 4;

/** Parse `<epochMs>-<uuid>` from a legacy ignored-evidence batch directory name, or null. */
export function parseLegacyBatchTimestamp(batchName: string): number | null {
  const match = LEGACY_BATCH_NAME.exec(batchName);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Asked before each destructive step: returning false stops purging immediately. */
export type EvidencePurgeAllowed = () => boolean;

export interface IgnoredEvidenceStoreDeps {
  root: string;
  now: () => number;
  /** Recursive directory remover (`removeTree` in the daemon; never follows symlinks). */
  remove?: (path: string) => Promise<void>;
  /** Measure disk bytes of one batch directory (`measureLeftoverBytes` in the daemon). */
  measure?: (path: string) => Promise<number | null>;
  lstat?: typeof fsLstat;
  /** Optional TTL (ms) for caching per-batch byte measurements; 0 disables caching. */
  cacheTtlMs?: number;
}

export interface IgnoredEvidenceScanInput {
  holdMs: number;
  protectedCheckouts: ReadonlySet<string>;
  protectedPaths: ReadonlySet<string>;
  measureBytes?: boolean;
}

export interface IgnoredEvidenceScanResult {
  totalCount: number;
  totalBytes: number;
  nextPurgeAt: number | null;
  /** The earliest `purgeAt` still ahead: what goes next once everything due now is dealt with. */
  nextUndueAt: number | null;
  protectedCount: number;
  dueCount: number;
  dueBytes: number;
  legacyTotalCount: number;
  legacyDueCount: number;
  listingFingerprint: string | null;
  dueEntries: IgnoredEvidenceDueEntry[];
}

export interface IgnoredEvidenceReconcileResult {
  purged: number;
  bytes: number;
  unpurged: number;
  failed: number;
}

export interface IgnoredEvidencePurgeInput {
  holdMs: number;
  protectedCheckouts: ReadonlySet<string>;
  protectedPaths: ReadonlySet<string>;
  allowLegacy: boolean;
  /** When provided with `allowLegacy: true`, legacy copies drain only if the live fingerprint still matches. */
  expectedLegacyFingerprint?: string | null;
  allowed: EvidencePurgeAllowed;
}

export interface IgnoredEvidencePurgeResult {
  count: number;
  bytes: number;
  failed: number;
  skippedLegacy: number;
}

interface ScannedBatch {
  id: string;
  checkoutName: string;
  batchName: string;
  slotDir: string;
  batchDir: string;
  createdAt: number;
  purgeAt: number;
  legacy: boolean;
  state: "held" | "purging";
  originalCheckoutPath: string | null;
  protectedByHolding: boolean;
  mtimeMs: number;
  ctimeMs: number;
  rootDev: number;
}

type ManifestReadResult =
  | { kind: "absent" }
  | { kind: "valid"; manifest: IgnoredEvidenceManifest }
  | { kind: "invalid" };

interface CachedSize {
  bytes: number | null;
  mtimeMs: number;
  ctimeMs: number;
  measuredAt: number;
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isAbsence(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isManifestFileName(name: string): boolean {
  return name === IGNORED_EVIDENCE_MANIFEST || name.startsWith(`${IGNORED_EVIDENCE_MANIFEST}.`);
}

function computeListingFingerprint(dueLegacyBatches: readonly ScannedBatch[]): string | null {
  if (dueLegacyBatches.length === 0) return null;
  const tuples = [...dueLegacyBatches]
    .sort((a, b) =>
      compareLex(a.checkoutName, b.checkoutName) ||
      compareLex(a.batchName, b.batchName) ||
      a.createdAt - b.createdAt,
    )
    .map((batch) => [batch.checkoutName, batch.batchName, batch.createdAt] as const);
  return createHash("sha256").update(JSON.stringify(tuples)).digest("hex");
}

async function mapBounded<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export class IgnoredEvidenceStore {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly sizeCache = new Map<string, CachedSize>();

  constructor(private readonly deps: IgnoredEvidenceStoreDeps) {}

  get root(): string {
    return this.deps.root;
  }

  private get statPath(): typeof fsLstat {
    return this.deps.lstat ?? fsLstat;
  }

  private get removeDir(): (path: string) => Promise<void> {
    return this.deps.remove ?? ((target: string) => removeTree(target));
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = this.chain.then(work);
    this.chain = result.catch(() => {});
    return result;
  }

  /** Scan all batches without truncation, returning counts, bytes, fingerprint, and ordered due entries. */
  scan(input: IgnoredEvidenceScanInput): Promise<IgnoredEvidenceScanResult> {
    return this.serialized(() => this.scanUnlocked(input));
  }

  /** Run a callback against a live scan while holding the store's serialized chain. */
  withLiveScan<T>(
    input: IgnoredEvidenceScanInput,
    fn: (scan: IgnoredEvidenceScanResult) => T | Promise<T>,
  ): Promise<T> {
    return this.serialized(async () => {
      const scan = await this.scanUnlocked(input);
      return await fn(scan);
    });
  }

  /**
   * Resume batches whose `.manifest.json` is in `state: "purging"` (crash mid-purge).
   * Only deletes when `allowed()` is true; in Dry run or Off leaves every file untouched and
   * reports `unpurged`.
   */
  reconcile(allowed: EvidencePurgeAllowed): Promise<IgnoredEvidenceReconcileResult> {
    return this.serialized(() => this.reconcileUnlocked(allowed));
  }

  /**
   * Purge unprotected due batches whose `purgeAt <= now`.
   * Manifested batches purge whenever `allowed()` is true. Legacy batches (no `.manifest.json`)
   * are skipped unless `allowLegacy` is true (and, when supplied, `expectedLegacyFingerprint`
   * matches the live scan inside this lock).
   */
  purgeDue(input: IgnoredEvidencePurgeInput): Promise<IgnoredEvidencePurgeResult> {
    return this.serialized(() => this.purgeDueUnlocked(input));
  }

  private async readBatchManifest(batchDir: string): Promise<ManifestReadResult> {
    const manifestPath = join(batchDir, IGNORED_EVIDENCE_MANIFEST);
    let info: Awaited<ReturnType<typeof fsLstat>>;
    try {
      info = await this.statPath(manifestPath);
    } catch (error) {
      if (isAbsence(error)) return { kind: "absent" };
      return { kind: "invalid" };
    }
    if (info.isSymbolicLink() || !info.isFile()) return { kind: "invalid" };
    try {
      const raw = await readFile(manifestPath, "utf8");
      const parsed = IgnoredEvidenceManifestSchema.safeParse(JSON.parse(raw));
      return parsed.success ? { kind: "valid", manifest: parsed.data } : { kind: "invalid" };
    } catch {
      return { kind: "invalid" };
    }
  }

  private async enumerateBatches(input: {
    holdMs: number;
    protectedCheckouts: ReadonlySet<string>;
    protectedPaths: ReadonlySet<string>;
  }): Promise<ScannedBatch[]> {
    let rootStat: Awaited<ReturnType<typeof fsLstat>>;
    try {
      rootStat = await this.statPath(this.deps.root);
    } catch (error) {
      if (isAbsence(error)) return [];
      throw error;
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];

    let canonicalRoot: string;
    try {
      canonicalRoot = await realpath(this.deps.root);
    } catch (error) {
      if (isAbsence(error)) return [];
      throw error;
    }
    const rootDev = Number(rootStat.dev);

    let slotNames: string[];
    try {
      slotNames = (await readdir(canonicalRoot)).sort(compareLex);
    } catch (error) {
      if (isAbsence(error)) return [];
      throw error;
    }

    const batches: ScannedBatch[] = [];
    for (const checkoutName of slotNames) {
      const slotDir = join(canonicalRoot, checkoutName);
      let slotStat: Awaited<ReturnType<typeof fsLstat>>;
      try {
        slotStat = await this.statPath(slotDir);
      } catch {
        continue;
      }
      if (slotStat.isSymbolicLink() || !slotStat.isDirectory() || Number(slotStat.dev) !== rootDev) continue;
      if (await realpath(slotDir).catch(() => null) !== slotDir) continue;

      let batchNames: string[];
      try {
        batchNames = (await readdir(slotDir)).sort(compareLex);
      } catch {
        continue;
      }

      for (const batchName of batchNames) {
        const batchDir = join(slotDir, batchName);
        let batchStat: Awaited<ReturnType<typeof fsLstat>>;
        try {
          batchStat = await this.statPath(batchDir);
        } catch {
          continue;
        }
        if (batchStat.isSymbolicLink() || !batchStat.isDirectory() || Number(batchStat.dev) !== rootDev) continue;
        if (await realpath(batchDir).catch(() => null) !== batchDir) continue;

        const manifestRead = await this.readBatchManifest(batchDir);
        if (manifestRead.kind === "invalid") continue;

        let legacy: boolean;
        let createdAt: number;
        let state: "held" | "purging";
        let originalCheckoutPath: string | null;
        if (manifestRead.kind === "valid") {
          legacy = false;
          createdAt = manifestRead.manifest.createdAt;
          state = manifestRead.manifest.state;
          originalCheckoutPath = manifestRead.manifest.originalCheckoutPath;
        } else {
          legacy = true;
          createdAt = parseLegacyBatchTimestamp(batchName) ?? Math.max(0, Math.floor(batchStat.mtimeMs));
          state = "held";
          originalCheckoutPath = null;
        }

        const protectedByHolding = state === "held" && (
          input.protectedCheckouts.has(checkoutName) ||
          (manifestRead.kind === "valid" && input.protectedCheckouts.has(manifestRead.manifest.checkoutName)) ||
          (originalCheckoutPath !== null && input.protectedPaths.has(resolve(originalCheckoutPath)))
        );

        batches.push({
          id: `${checkoutName}/${batchName}`,
          checkoutName,
          batchName,
          slotDir,
          batchDir,
          createdAt,
          purgeAt: createdAt + input.holdMs,
          legacy,
          state,
          originalCheckoutPath,
          protectedByHolding,
          mtimeMs: batchStat.mtimeMs,
          ctimeMs: batchStat.ctimeMs,
          rootDev,
        });
      }
    }
    return batches;
  }

  private async measureBatch(batch: ScannedBatch): Promise<number | null> {
    if (!this.deps.measure) return null;
    const ttl = this.deps.cacheTtlMs ?? 0;
    const now = this.deps.now();
    if (ttl > 0) {
      const cached = this.sizeCache.get(batch.batchDir);
      if (
        cached &&
        cached.mtimeMs === batch.mtimeMs &&
        cached.ctimeMs === batch.ctimeMs &&
        now - cached.measuredAt < ttl
      ) {
        return cached.bytes;
      }
    }
    const bytes = await this.deps.measure(batch.batchDir).catch(() => null);
    if (ttl > 0) {
      this.sizeCache.set(batch.batchDir, {
        bytes,
        mtimeMs: batch.mtimeMs,
        ctimeMs: batch.ctimeMs,
        measuredAt: now,
      });
    }
    return bytes;
  }

  private async scanUnlocked(input: IgnoredEvidenceScanInput): Promise<IgnoredEvidenceScanResult> {
    const now = this.deps.now();
    const batches = await this.enumerateBatches(input);
    const measureBytes = input.measureBytes ?? true;

    // Prune cache entries for batches that no longer exist on disk.
    if (this.sizeCache.size > 0) {
      const active = new Set(batches.map((b) => b.batchDir));
      for (const key of this.sizeCache.keys()) {
        if (!active.has(key)) this.sizeCache.delete(key);
      }
    }

    const sizes = measureBytes
      ? await mapBounded(batches, MEASURE_CONCURRENCY, (batch) => this.measureBatch(batch))
      : batches.map(() => null);

    let totalBytes = 0;
    let nextPurgeAt: number | null = null;
    let nextUndueAt: number | null = null;
    let protectedCount = 0;
    let dueBytes = 0;
    let legacyTotalCount = 0;
    const dueLegacyBatches: ScannedBatch[] = [];
    const dueEntries: IgnoredEvidenceDueEntry[] = [];

    for (let i = 0; i < batches.length; i += 1) {
      const batch = batches[i]!;
      const bytes = sizes[i] ?? null;
      if (bytes !== null) totalBytes += bytes;
      if (batch.legacy) legacyTotalCount += 1;

      if (batch.protectedByHolding) {
        protectedCount += 1;
        continue;
      }

      if (batch.state === "held") {
        if (nextPurgeAt === null || batch.purgeAt < nextPurgeAt) {
          nextPurgeAt = batch.purgeAt;
        }
        if (batch.purgeAt <= now) {
          if (bytes !== null) dueBytes += bytes;
          if (batch.legacy) dueLegacyBatches.push(batch);
          dueEntries.push({
            id: batch.id,
            checkoutName: batch.checkoutName,
            batchName: batch.batchName,
            createdAt: batch.createdAt,
            purgeAt: batch.purgeAt,
            bytes,
            legacy: batch.legacy,
          });
        } else if (nextUndueAt === null || batch.purgeAt < nextUndueAt) {
          nextUndueAt = batch.purgeAt;
        }
      } else {
        // Interrupted purge waiting for On mode.
        if (bytes !== null) dueBytes += bytes;
        dueEntries.push({
          id: batch.id,
          checkoutName: batch.checkoutName,
          batchName: batch.batchName,
          createdAt: batch.createdAt,
          purgeAt: batch.purgeAt,
          bytes,
          legacy: false,
          interruptedPurge: true,
        });
      }
    }

    dueEntries.sort(
      (a, b) =>
        a.purgeAt - b.purgeAt ||
        compareLex(a.checkoutName, b.checkoutName) ||
        compareLex(a.batchName, b.batchName),
    );

    return {
      totalCount: batches.length,
      totalBytes,
      nextPurgeAt,
      nextUndueAt,
      protectedCount,
      dueCount: dueEntries.length,
      dueBytes,
      legacyTotalCount,
      legacyDueCount: dueLegacyBatches.length,
      listingFingerprint: computeListingFingerprint(dueLegacyBatches),
      dueEntries,
    };
  }

  private async reconcileUnlocked(allowed: EvidencePurgeAllowed): Promise<IgnoredEvidenceReconcileResult> {
    const result: IgnoredEvidenceReconcileResult = { purged: 0, bytes: 0, unpurged: 0, failed: 0 };
    const batches = await this.enumerateBatches({
      holdMs: 0,
      protectedCheckouts: new Set(),
      protectedPaths: new Set(),
    });
    for (const batch of batches) {
      if (batch.state !== "purging") continue;
      if (!allowed()) {
        result.unpurged += 1;
        continue;
      }
      const bytes = (await this.measureBatch(batch)) ?? 0;
      if (await this.finishPurgingBatch(batch.batchDir, batch.slotDir, batch.rootDev)) {
        result.purged += 1;
        result.bytes += bytes;
      } else {
        result.failed += 1;
        result.unpurged += 1;
      }
    }
    return result;
  }

  private async purgeDueUnlocked(input: IgnoredEvidencePurgeInput): Promise<IgnoredEvidencePurgeResult> {
    const now = this.deps.now();
    const result: IgnoredEvidencePurgeResult = { count: 0, bytes: 0, failed: 0, skippedLegacy: 0 };
    const batches = await this.enumerateBatches(input);

    // Order deterministically, oldest purgeAt first.
    const candidates = batches
      .filter((batch) => batch.state === "held" && !batch.protectedByHolding && batch.purgeAt <= now)
      .sort(
        (a, b) =>
          a.purgeAt - b.purgeAt ||
          compareLex(a.checkoutName, b.checkoutName) ||
          compareLex(a.batchName, b.batchName),
      );

    const dueLegacy = candidates.filter((batch) => batch.legacy);
    const liveFingerprint = computeListingFingerprint(dueLegacy);
    const legacyPermitted = input.allowLegacy && (
      input.expectedLegacyFingerprint === undefined ||
      (liveFingerprint !== null && liveFingerprint === input.expectedLegacyFingerprint)
    );

    for (const batch of candidates) {
      if (batch.legacy && !legacyPermitted) {
        result.skippedLegacy += 1;
        continue;
      }
      if (!input.allowed()) break;

      // Re-verify batch directory and manifest state right before journaling.
      const batchStat = await this.statPath(batch.batchDir).catch(() => null);
      if (
        !batchStat ||
        batchStat.isSymbolicLink() ||
        !batchStat.isDirectory() ||
        Number(batchStat.dev) !== batch.rootDev ||
        await realpath(batch.batchDir).catch(() => null) !== batch.batchDir
      ) {
        continue;
      }
      const currentManifest = await this.readBatchManifest(batch.batchDir);
      if (batch.legacy) {
        if (currentManifest.kind !== "absent") continue;
      } else if (currentManifest.kind !== "valid" || currentManifest.manifest.state !== "held") {
        continue;
      }

      const bytes = (await this.measureBatch(batch)) ?? 0;
      const purgingManifest: IgnoredEvidenceManifest = {
        version: 1,
        createdAt: batch.createdAt,
        checkoutName: batch.checkoutName,
        originalCheckoutPath: batch.originalCheckoutPath ?? batch.checkoutName,
        state: "purging",
      };

      try {
        await writeEvidenceManifest(batch.batchDir, purgingManifest);
      } catch {
        result.failed += 1;
        continue;
      }

      // Recheck right after journaling: if mode or flag changed meanwhile, undo the journal
      // cleanly (restoring "held" for manifested batches or removing the new manifest for legacy
      // batches) and stop without deleting any payload file.
      if (!input.allowed()) {
        if (batch.legacy) {
          await unlink(join(batch.batchDir, IGNORED_EVIDENCE_MANIFEST)).catch(() => {});
        } else {
          await writeEvidenceManifest(batch.batchDir, { ...purgingManifest, state: "held" }).catch(() => {});
        }
        break;
      }

      if (await this.finishPurgingBatch(batch.batchDir, batch.slotDir, batch.rootDev)) {
        result.count += 1;
        result.bytes += bytes;
      } else {
        result.failed += 1;
      }
    }

    return result;
  }

  /**
   * Delete every payload child inside a batch already journaled as `state: "purging"`, then drop
   * `.manifest.json`, the batch directory, and the parent checkout directory if now empty.
   */
  private async finishPurgingBatch(batchDir: string, slotDir: string, rootDev: number): Promise<boolean> {
    try {
      const batchStat = await this.statPath(batchDir).catch((error: unknown) => {
        if (isAbsence(error)) return null;
        throw error;
      });
      if (!batchStat) {
        this.sizeCache.delete(batchDir);
        await rmdir(slotDir).catch(() => {});
        return true;
      }
      if (
        batchStat.isSymbolicLink() ||
        !batchStat.isDirectory() ||
        Number(batchStat.dev) !== rootDev ||
        await realpath(batchDir).catch(() => null) !== batchDir
      ) {
        return false;
      }

      const entries = await readdir(batchDir);
      // Remove payload entries first while keeping `.manifest.json` intact until the directory is
      // otherwise empty, so a crash mid-purge always leaves the `purging` journal behind.
      for (const name of entries) {
        if (isManifestFileName(name)) continue;
        const child = join(batchDir, name);
        const childStat = await this.statPath(child).catch((error: unknown) => {
          if (isAbsence(error)) return null;
          throw error;
        });
        if (!childStat) continue;
        if (childStat.isSymbolicLink() || !childStat.isDirectory()) {
          await unlink(child);
        } else {
          if (Number(childStat.dev) !== rootDev) {
            return false;
          }
          await this.removeDir(child);
        }
      }

      // Drop manifest and any leftover manifest staging files.
      const remaining = await readdir(batchDir).catch(() => [] as string[]);
      for (const name of remaining) {
        if (isManifestFileName(name)) {
          await unlink(join(batchDir, name)).catch((error: unknown) => {
            if (!isAbsence(error)) throw error;
          });
        }
      }

      await rmdir(batchDir);
      this.sizeCache.delete(batchDir);
      // Best-effort cleanup of empty `<checkout-name>` parent directory.
      await rmdir(slotDir).catch(() => {});
      return true;
    } catch {
      return false;
    }
  }
}
