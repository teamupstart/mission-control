import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readdir, readFile, realpath, rmdir, unlink, utimes } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { IgnoredEvidenceDueEntry } from "@shared/worktree-automatic-cleanup.ts";
import { IGNORED_EVIDENCE_MANIFEST, IgnoredEvidenceManifestSchema, writeEvidenceManifest, type IgnoredEvidenceManifest } from "./disposable-ignored.ts";
import type { PurgeAllowed } from "./holding.ts";
import { mountWithin, systemMountPoints } from "./lease-output.ts";

/**
 * The end date of every copy `preserveDisposableIgnored` keeps under
 * `worktree-ignored-evidence/<checkout>/<batch>/`. It has no timer: `WorktreeSweep` asks it what
 * is due and tells it when it may purge.
 *
 * A copy is due once its age passes the sweep's hold, unless its worktree is still in the holding
 * area. One with a manifest then goes. A legacy one, kept before there were manifests under a
 * promise that only the operator removes it, also needs the operator's approval of the exact list
 * it is on, which `fingerprint` names.
 *
 * Crash safety. A purge writes `purging` into the manifest before it deletes anything and removes
 * the manifest last, so a copy that is part-way gone always says so and `reconcile` finishes it.
 *
 * Only real directories at those two levels are copies. A link, a file, a folder that cannot be
 * read or a manifest that does not parse is counted as unrecognized and never touched.
 */

/** A stamp outside this range is not when a batch was made, so the folder's own time is used. */
const EARLIEST_STAMP = Date.UTC(2020, 0, 1);
const CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;
const BATCH_STAMP = /^(\d{10,16})-[0-9a-f-]{8,}$/i;
/** Finder writes this wherever it is opened. It is nobody's copy, and not worth reporting. */
const FINDER_FILE = ".DS_Store";

/** The epoch milliseconds a batch folder is named by, or null when it names none. */
export function parseLegacyBatchTimestamp(batchName: string): number | null {
  const stamp = Number(BATCH_STAMP.exec(batchName)?.[1] ?? Number.NaN);
  return Number.isSafeInteger(stamp) && stamp >= EARLIEST_STAMP ? stamp : null;
}

export interface IgnoredEvidenceStoreDeps {
  root: string;
  now: () => number;
  /** The recursive delete. `removeTree` in the daemon; it never follows a link. */
  remove: (path: string) => Promise<void>;
  measure: (path: string) => Promise<number | null>;
  mountPoints?: () => Promise<string[]>;
}

export interface EvidenceScanInput {
  holdMs: number;
  /** Where everything in the holding area came from. Null when that is unknown: nothing is due. */
  origins: readonly string[] | null;
}

interface Batch extends IgnoredEvidenceDueEntry {
  path: string;
  info: Stats;
  manifest: IgnoredEvidenceManifest | null;
  protected: boolean;
}

export interface EvidenceScan {
  totalCount: number;
  totalBytes: number;
  nextPurgeAt: number | null;
  protectedCount: number;
  /** Every due copy, earliest end date first. */
  due: IgnoredEvidenceDueEntry[];
  legacyDue: IgnoredEvidenceDueEntry[];
  listingFingerprint: string | null;
  unrecognizedCount: number;
  /** Whether a copy has not been measured since the daemon started. */
  unmeasured: boolean;
}

export interface EvidencePurgeInput {
  holdMs: number;
  /** Read again before each copy: a worktree can enter the holding area while a purge runs. */
  origins: () => Promise<readonly string[]>;
  allowed: PurgeAllowed;
  /** The fingerprint the operator approved, or null. */
  approvedLegacy: () => string | null;
  /** A legacy copy is about to go. The approval must now name the ones still waiting. */
  legacyRemaining: (listingFingerprint: string | null) => void;
}

export interface EvidencePurgeResult {
  count: number;
  bytes: number;
  failed: number;
  /** Due legacy copies kept because the operator has not approved this list. */
  skippedLegacy: number;
  unrecognizedCount: number;
  /** The holding area could not be read, so what it protects is unknown and the purge stopped. */
  holdingUnread: boolean;
}

export class IgnoredEvidenceStore {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly sizes = new Map<string, { modified: number; bytes: number | null }>();
  private measuring: Promise<void> | null = null;

  constructor(private readonly deps: IgnoredEvidenceStoreDeps) {}

  /** Run after every purge already started, and before any later one. */
  serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = this.chain.then(work);
    this.chain = result.catch(() => {});
    return result;
  }

  /** What is kept and what is due. Reads only, and is not queued behind a purge in progress. */
  async scan(input: EvidenceScanInput): Promise<EvidenceScan> {
    const { batches, unrecognizedCount } = await this.batches(input);
    const due = batches.filter((batch) => this.isDue(batch));
    const legacyDue = due.filter((batch) => batch.legacy);
    const waiting = batches.filter((batch) => !batch.protected && !this.isDue(batch));
    return {
      totalCount: batches.length,
      totalBytes: sumBytes(batches),
      nextPurgeAt: waiting.length ? Math.min(...waiting.map((batch) => batch.purgeAt)) : null,
      protectedCount: batches.filter((batch) => batch.protected).length,
      due: due.map(entryOf),
      legacyDue: legacyDue.map(entryOf),
      listingFingerprint: fingerprint(legacyDue),
      unrecognizedCount,
      unmeasured: batches.some((batch) => this.sizes.get(batch.id)?.modified !== batch.info.mtimeMs),
    };
  }

  /** Size every copy not yet sized, one at a time. A call during another joins it. */
  measureMissing(): Promise<void> {
    this.measuring ??= (async () => {
      const { batches } = await this.batches({ holdMs: 0, origins: [] });
      for (const batch of batches) if (batch.bytes === null) await this.measured(batch);
      const present = new Set(batches.map((batch) => batch.id));
      for (const id of this.sizes.keys()) if (!present.has(id)) this.sizes.delete(id);
    })().finally(() => { this.measuring = null; });
    return this.measuring;
  }

  /**
   * Finish purges that stopped part-way, while `allowed`. Otherwise count them, untouched. One
   * whose worktree is in the holding area, or may be, waits uncounted: nobody has to act on it.
   */
  reconcile(allowed: PurgeAllowed, origins: EvidencePurgeInput["origins"]): Promise<{ count: number; bytes: number; unpurged: number }> {
    return this.serialized(async () => {
      const result = { count: 0, bytes: 0, unpurged: 0 };
      const { batches } = await this.batches({ holdMs: 0, origins: [] });
      for (const batch of batches) {
        if (!batch.interruptedPurge) continue;
        const bytes = allowed() ? await this.measured(batch) : null;
        const inside = allowed() && await this.assertInside(batch).then(() => true, () => false);
        const current = await origins().catch((error: unknown) => {
          console.error("[worktrees] an interrupted purge of kept ignored files waits: the holding area could not be read:", error);
          return null;
        });
        if (!current || protects(current)(batch)) continue;
        // Asked last: the checks above can take a while, and the operator may have switched to Dry run.
        if (inside && allowed() && await this.remove(batch).then(() => true, () => false)) {
          result.count += 1;
          result.bytes += bytes ?? 0;
        } else result.unpurged += 1;
      }
      return result;
    });
  }

  /** Purge what is due, asking `allowed` and `origins` before each copy and again once its intent is written. */
  purgeDue(input: EvidencePurgeInput): Promise<EvidencePurgeResult> {
    return this.serialized(async () => {
      const readOrigins = () => input.origins().catch(() => null);
      const origins = await readOrigins();
      const { batches, empty, unrecognizedCount } = await this.batches({ holdMs: input.holdMs, origins });
      const due = batches.filter((batch) => this.isDue(batch) && !batch.interruptedPurge);
      let legacy = due.filter((batch) => batch.legacy);
      const listed = fingerprint(legacy);
      const approved = listed !== null && input.approvedLegacy() === listed;
      const result: EvidencePurgeResult = {
        count: 0, bytes: 0, failed: 0, skippedLegacy: approved ? 0 : legacy.length, unrecognizedCount, holdingUnread: origins === null,
      };
      for (const batch of due) {
        if (batch.legacy && !approved) continue;
        if (!input.allowed()) break;
        const current = await readOrigins();
        if (!current) {
          result.holdingUnread = true;
          break;
        }
        if (protects(current)(batch)) continue;
        const bytes = await this.measured(batch);
        try {
          await this.assertInside(batch);
          await writeEvidenceManifest(batch.path, { ...manifestOf(batch), state: "purging" });
          // The worktree may have been held while the copy was measured and checked.
          const latest = await readOrigins();
          if (!latest || !input.allowed()) {
            result.holdingUnread = !latest;
            await this.putBack(batch);
            break;
          }
          if (protects(latest)(batch)) {
            await this.putBack(batch);
            continue;
          }
          if (batch.legacy) {
            legacy = legacy.filter((other) => other !== batch);
            input.legacyRemaining(fingerprint(legacy));
          }
          await this.remove(batch);
          result.count += 1;
          result.bytes += bytes ?? 0;
        } catch (error) {
          console.error("[worktrees] a copy of ignored files could not be purged:", error);
          result.failed += 1;
        }
      }
      // `rmdir` takes only an empty folder, so there is nothing to journal or approve.
      for (const path of empty) {
        if (!input.allowed()) break;
        await rmdir(path).catch(() => {});
      }
      return result;
    });
  }

  private isDue(batch: Batch): boolean {
    return !batch.protected && (batch.interruptedPurge === true || batch.purgeAt <= this.deps.now());
  }

  /** Every copy, earliest end date first, and the empty folders old enough to tidy away. */
  private async batches({ holdMs, origins }: EvidenceScanInput): Promise<{ batches: Batch[]; empty: string[]; unrecognizedCount: number }> {
    const now = this.deps.now();
    const isProtected = origins ? protects(origins) : () => true;
    const batches: Batch[] = [];
    const empty: string[] = [];
    let unrecognizedCount = 0;
    const root = await this.root();
    if (!root) return { batches, empty, unrecognizedCount };
    /** The real directories in `parent`. Everything else in it is counted, and one that vanished is not. */
    const directories = async (parent: string): Promise<Array<{ name: string; path: string; info: Stats; names: string[] }>> => {
      const found = [];
      for (const name of (await readdir(parent)).sort()) {
        const path = join(parent, name);
        try {
          const info = await lstat(path);
          if (info.isDirectory()) found.push({ name, path, info, names: await readdir(path) });
          else if (name !== FINDER_FILE) unrecognizedCount += 1;
        } catch (error) {
          if (!isAbsence(error)) unrecognizedCount += 1;
        }
      }
      return found;
    };
    for (const checkout of await directories(root)) {
      if (!checkout.names.length) {
        if (checkout.info.mtimeMs + holdMs <= now) empty.push(checkout.path);
        continue;
      }
      const found = await directories(checkout.path).catch((error) => {
        if (!isAbsence(error)) unrecognizedCount += 1;
        return [];
      });
      for (const { name, path, info, names } of found) {
        const manifest = names.includes(IGNORED_EVIDENCE_MANIFEST) ? await readManifest(path) : null;
        if (manifest === "gone") continue;
        if (manifest === "unreadable") {
          unrecognizedCount += 1;
          continue;
        }
        const stamp = manifest?.createdAt ?? parseLegacyBatchTimestamp(name);
        const createdAt = stamp !== null && stamp <= now + CLOCK_SKEW_MS ? stamp : Math.round(info.mtimeMs);
        const purgeAt = createdAt + holdMs;
        if (!names.length) {
          if (purgeAt <= now) empty.push(path, checkout.path);
          continue;
        }
        const id = `${checkout.name}/${name}`;
        const interrupted = manifest?.state === "purging";
        const size = this.sizes.get(id);
        const batch: Batch = {
          id, checkoutName: checkout.name, batchName: name, createdAt, purgeAt, legacy: manifest === null,
          bytes: size?.modified === info.mtimeMs ? size.bytes : null,
          ...(interrupted && { interruptedPurge: true }),
          path, info, manifest, protected: false,
        };
        batches.push({ ...batch, protected: isProtected(batch) });
      }
    }
    batches.sort((a, b) => a.purgeAt - b.purgeAt || compare(a.id, b.id));
    return { batches, empty, unrecognizedCount };
  }

  /** The folder every copy is in, or null when there is none. A link in its place is refused. */
  private async root(): Promise<string | null> {
    try {
      const path = join(await realpath(dirname(this.deps.root)), basename(this.deps.root));
      if ((await lstat(path)).isDirectory()) return path;
    } catch (error) {
      if (isAbsence(error)) return null;
      throw error;
    }
    throw new Error("the ignored evidence folder is not a plain folder");
  }

  private async measured(batch: Batch): Promise<number | null> {
    if (batch.bytes !== null) return batch.bytes;
    const bytes = await this.deps.measure(batch.path).catch(() => null);
    this.sizes.set(batch.id, { modified: batch.info.mtimeMs, bytes });
    return bytes;
  }

  /** Refuse, right before a deletion, a copy that is no longer the plain folder that was listed. */
  private async assertInside(batch: Batch): Promise<void> {
    const root = await this.root();
    const [info, parent] = await Promise.all([lstat(batch.path), root && lstat(root)]);
    if (!parent || await realpath(batch.path) !== join(root!, batch.checkoutName, batch.batchName) ||
      !info.isDirectory() || info.ino !== batch.info.ino || info.dev !== parent.dev ||
      await mountWithin(batch.path, this.deps.mountPoints ?? systemMountPoints) !== null) {
      throw new Error("the copy changed, or another volume is mounted in it");
    }
  }

  /** Delete a journaled copy: its files, then its manifest, then the folders left empty. */
  private async remove(batch: Batch): Promise<void> {
    for (const name of await readdir(batch.path)) {
      if (name === IGNORED_EVIDENCE_MANIFEST) continue;
      const path = join(batch.path, name);
      // `unlink` takes a link itself. What it points at, such as the main checkout's install, stays.
      await ((await lstat(path)).isDirectory() ? this.deps.remove(path) : unlink(path));
    }
    await unlink(join(batch.path, IGNORED_EVIDENCE_MANIFEST));
    await rmdir(batch.path);
    this.sizes.delete(batch.id);
    // Another copy of the same checkout keeps the folder.
    await rmdir(dirname(batch.path)).catch(() => {});
  }

  /** Undo a journaled intent nothing was deleted under. A legacy copy must not gain a manifest. */
  private async putBack(batch: Batch): Promise<void> {
    if (batch.manifest) return writeEvidenceManifest(batch.path, batch.manifest);
    await unlink(join(batch.path, IGNORED_EVIDENCE_MANIFEST));
    // A copy whose name carries no date is aged, and approved, by this time.
    await utimes(batch.path, batch.info.atime, batch.info.mtime);
  }
}

/** A legacy copy never recorded its checkout's path, so its manifest says only the name. */
function manifestOf(batch: Batch): IgnoredEvidenceManifest {
  return batch.manifest ?? {
    version: 1, createdAt: batch.createdAt, checkoutName: batch.checkoutName, originalCheckoutPath: batch.checkoutName, state: "held",
  };
}

function entryOf({ path: _path, info: _info, manifest: _manifest, protected: _protected, ...entry }: Batch): IgnoredEvidenceDueEntry {
  return entry;
}

/** Whether a copy belongs to a worktree at one of `origins`, by its folder's name or its recorded path. */
function protects(origins: readonly string[]): (batch: Batch) => boolean {
  const paths = new Set(origins);
  const names = new Set(origins.map((path) => basename(path)));
  return ({ checkoutName, manifest }) => names.has(checkoutName) ||
    (manifest !== null && (names.has(manifest.checkoutName) || paths.has(manifest.originalCheckoutPath)));
}

/** Names an exact set of copies. Null for none. */
function fingerprint(entries: readonly IgnoredEvidenceDueEntry[]): string | null {
  if (!entries.length) return null;
  const listed = entries.map(({ id, checkoutName, batchName, createdAt }) => ({ id, row: [checkoutName, batchName, createdAt] }))
    .sort((a, b) => compare(a.id, b.id)).map(({ row }) => row);
  return createHash("sha256").update(JSON.stringify(listed)).digest("hex");
}

async function readManifest(batch: string): Promise<IgnoredEvidenceManifest | "unreadable" | "gone"> {
  try {
    const path = join(batch, IGNORED_EVIDENCE_MANIFEST);
    if (!(await lstat(path)).isFile()) return "unreadable";
    const parsed = IgnoredEvidenceManifestSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
    return parsed.success ? parsed.data : "unreadable";
  } catch (error) {
    return isAbsence(error) ? "gone" : "unreadable";
  }
}

export function sumBytes(entries: readonly { bytes: number | null }[]): number {
  return entries.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0);
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isAbsence(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}
