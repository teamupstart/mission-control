import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, stat, unlink, utimes } from "node:fs/promises";
import path from "node:path";
import { GUIDANCE_DISPATCH } from "@shared/guidance-matching.ts";
import { STATE_DIR } from "../../config.ts";
import {
  bodiesVerify, GuidanceRetrySchema, GuidanceSnapshotSchema, type GuidanceRetry, type GuidanceSnapshot,
} from "./snapshot.ts";

/**
 * The per-user disk store behind cached dispatch: `<state home>/cache/guidance/`, one snapshot file
 * and at most one retry file per partition key. Owner-only (the folder 0700, every file 0600), each
 * write a finished temporary file renamed over the old one, every read checked for its owner, its
 * mode, its size, its schema, its own key and every body's digest. Anything that fails a check is a
 * miss and is removed: a corrupt or tampered snapshot is never used.
 *
 * Bounded: at most 64 snapshots and 16 MiB together, 1 MiB each. The least recently used snapshot is
 * evicted whole, with its retry file. A read marks a snapshot used; it never changes what it holds,
 * so it cannot extend its window.
 */

export function defaultGuidanceCacheDir(): string {
  return path.join(STATE_DIR, "cache", "guidance");
}

/** Which held snapshot a conditional write rests on. */
export interface HeldSnapshot {
  release: string;
  startedAt: string;
}

export interface GuidanceCacheStore {
  readonly dir: string;
  /** The snapshot, even an expired one: the dispatcher decides what an expired one is still good for. */
  readSnapshot(key: string): Promise<GuidanceSnapshot | null>;
  /**
   * `onlyIf`: written only while the partition still holds the snapshot with this release and start,
   * checked and written in one step of the partition's queue, so a removal (a confirmed loss) that
   * lands first is never undone. False when not written.
   *
   * `retry`: the snapshot's retry time, written in that same step (null removes it), and only when the
   * snapshot is written, so a removal never lands between the two and leaves a retry time behind. The
   * step orders the two writes only: a retry write that fails leaves the snapshot written.
   */
  writeSnapshot(snapshot: GuidanceSnapshot, options?: { onlyIf?: HeldSnapshot; retry?: GuidanceRetry | null }): Promise<boolean>;
  readRetry(key: string): Promise<GuidanceRetry | null>;
  /** `onlyIf` as in `writeSnapshot`: a retry time is never written for a snapshot that was removed. */
  writeRetry(retry: GuidanceRetry, options?: { onlyIf?: HeldSnapshot }): Promise<boolean>;
  /** Remove a partition's snapshot and retry file. */
  remove(key: string): Promise<void>;
  removeRetry(key: string): Promise<void>;
  /**
   * A sign-in connection's epoch (`./sign-in-epoch.ts`) and the sign-in generation it was written
   * under, or null when none is kept. A file from before generations existed reads as generation null.
   */
  readEpoch(connection: string): Promise<{ epoch: string; generation: string | null } | null>;
  writeEpoch(connection: string, epoch: string, generation?: string | null): Promise<boolean>;
  /** True once no epoch file is left for the connection: removed, or never there. */
  removeEpoch(connection: string): Promise<boolean>;
  /** The same as `removeEpoch`, named for the inactive path (`dropGuidanceSignInEpoch`). Never creates the folder. */
  dropEpoch(connection: string): Promise<boolean>;
}

const KEY = /^[0-9a-f]{64}$/;
const SNAPSHOT = (key: string) => `${key}.json`;
const RETRY = (key: string) => `${key}.retry.json`;
const CONNECTION = /^[0-9a-f]{32}$/;
const GENERATION = /^[0-9a-f]{32}$/;
const EPOCH = (connection: string) => `sign-in-${connection}.json`;

function owner(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/** Whether `info` is a private regular file of this user. */
function privateFile(info: { isFile(): boolean; uid: number; mode: number }): boolean {
  const uid = owner();
  return info.isFile() && (uid === null || info.uid === uid) && (info.mode & 0o077) === 0;
}

export function guidanceCacheStore(dir: string = defaultGuidanceCacheDir()): GuidanceCacheStore {
  const queues = new Map<string, Promise<unknown>>();
  // One operation at a time per file, so a read never meets a half-applied eviction or write.
  const serialized = <T>(name: string, operation: () => Promise<T>): Promise<T> => {
    const result = (queues.get(name) ?? Promise.resolve()).then(operation, operation);
    const settled = result.then(() => {}, () => {});
    queues.set(name, settled);
    void settled.then(() => { if (queues.get(name) === settled) queues.delete(name); });
    return result;
  };

  /** The folder, created owner-only, or null when it exists but is not a private folder of this user. */
  const ready = async (): Promise<string | null> => {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const info = await lstat(dir);
      const uid = owner();
      if (info.isSymbolicLink() || !info.isDirectory() || (uid !== null && info.uid !== uid) || (info.mode & 0o077) !== 0) {
        console.warn("[guidance-cache] the cache folder is not a private folder of this user, so it is not used.");
        return null;
      }
      return dir;
    } catch {
      return null;
    }
  };

  const readJson = async (name: string): Promise<unknown> => {
    const folder = await ready();
    if (!folder) return undefined;
    const file = path.join(folder, name);
    let handle;
    try {
      // Never followed, and never waited on: a FIFO in the folder must not stall the partition's queue.
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      return undefined;
    }
    try {
      const info = await handle.stat();
      if (!privateFile(info) || info.size > GUIDANCE_DISPATCH.snapshotBytes) return null;
      return JSON.parse(await handle.readFile("utf8"));
    } catch {
      return null;
    } finally {
      await handle.close();
    }
  };

  const discard = async (name: string) => { await unlink(path.join(dir, name)).catch(() => {}); };

  /** Whether the partition still holds the named snapshot. Asked only from inside its queue. */
  const holds = async (key: string, expected: HeldSnapshot): Promise<boolean> => {
    const held = GuidanceSnapshotSchema.safeParse(await readJson(SNAPSHOT(key)));
    return held.success && held.data.release === expected.release && held.data.startedAt === expected.startedAt;
  };

  const writeJson = async (name: string, value: unknown): Promise<boolean> => {
    const folder = await ready();
    if (!folder) return false;
    const text = `${JSON.stringify(value)}\n`;
    if (Buffer.byteLength(text, "utf8") > GUIDANCE_DISPATCH.snapshotBytes) return false;
    const temporary = path.join(folder, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(text, "utf8"); await handle.sync(); } finally { await handle.close(); }
      await rename(temporary, path.join(folder, name));
      return true;
    } catch {
      return false;
    } finally {
      await unlink(temporary).catch(() => {});
    }
  };

  /** Evict whole least recently used snapshots until the store is within its bounds. */
  const evict = async (keep: string): Promise<void> => {
    let names: string[];
    try { names = await readdir(dir); } catch { return; }
    const snapshots: Array<{ key: string; bytes: number; used: number }> = [];
    for (const name of names) {
      const match = /^([0-9a-f]{64})\.json$/.exec(name);
      if (!match) continue;
      try {
        const info = await stat(path.join(dir, name));
        snapshots.push({ key: match[1]!, bytes: info.size, used: info.mtimeMs });
      } catch { /* gone meanwhile */ }
    }
    snapshots.sort((a, b) => a.used - b.used);
    let bytes = snapshots.reduce((sum, entry) => sum + entry.bytes, 0);
    let count = snapshots.length;
    for (const entry of snapshots) {
      if (count <= GUIDANCE_DISPATCH.storeSnapshots && bytes <= GUIDANCE_DISPATCH.storeBytes) break;
      if (entry.key === keep) continue;
      await serialized(entry.key, async () => { await discard(SNAPSHOT(entry.key)); await discard(RETRY(entry.key)); });
      bytes -= entry.bytes;
      count--;
    }
  };

  /** True once no epoch file is left for the connection: removed, or never there. Never creates the folder. */
  const removeEpochFile = (connection: string): Promise<boolean> => !CONNECTION.test(connection) ? Promise.resolve(false) : serialized(EPOCH(connection), async () => {
    try {
      await unlink(path.join(dir, EPOCH(connection)));
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  });

  return {
    dir,
    readSnapshot: (key) => !KEY.test(key) ? Promise.resolve(null) : serialized(key, async () => {
      const value = await readJson(SNAPSHOT(key));
      if (value === undefined) return null;
      const parsed = GuidanceSnapshotSchema.safeParse(value);
      if (!parsed.success || parsed.data.key !== key || !bodiesVerify(parsed.data) || parsed.data.ids.length !== parsed.data.total) {
        await discard(SNAPSHOT(key));
        return null;
      }
      // Marks it recently used. Its content, and so its window, is untouched.
      const now = new Date();
      await utimes(path.join(dir, SNAPSHOT(key)), now, now).catch(() => {});
      return parsed.data;
    }),
    writeSnapshot: async (snapshot, options = {}) => {
      if (!KEY.test(snapshot.key)) return false;
      const { onlyIf, retry } = options;
      let value = snapshot;
      // Bodies are the one optional part: shed from the end until the snapshot fits its own bound.
      while (Buffer.byteLength(JSON.stringify(value), "utf8") + 1 > GUIDANCE_DISPATCH.snapshotBytes && value.bodies.length > 0) {
        value = { ...value, bodies: value.bodies.slice(0, Math.floor(value.bodies.length / 2)) };
      }
      const written = await serialized(snapshot.key, async () => {
        if (onlyIf && !(await holds(snapshot.key, onlyIf))) return false;
        if (!(await writeJson(SNAPSHOT(snapshot.key), value))) return false;
        if (retry) await writeJson(RETRY(snapshot.key), retry);
        else if (retry === null) await discard(RETRY(snapshot.key));
        return true;
      });
      if (written) await evict(snapshot.key);
      return written;
    },
    readRetry: (key) => !KEY.test(key) ? Promise.resolve(null) : serialized(key, async () => {
      const value = await readJson(RETRY(key));
      if (value === undefined) return null;
      const parsed = GuidanceRetrySchema.safeParse(value);
      if (!parsed.success || parsed.data.key !== key) {
        await discard(RETRY(key));
        return null;
      }
      return parsed.data;
    }),
    writeRetry: (retry, options = {}) => !KEY.test(retry.key) ? Promise.resolve(false) : serialized(retry.key, async () =>
      options.onlyIf && !(await holds(retry.key, options.onlyIf)) ? false : writeJson(RETRY(retry.key), retry)),
    remove: (key) => !KEY.test(key) ? Promise.resolve() : serialized(key, async () => { await discard(SNAPSHOT(key)); await discard(RETRY(key)); }),
    removeRetry: (key) => !KEY.test(key) ? Promise.resolve() : serialized(key, () => discard(RETRY(key))),
    readEpoch: (connection) => !CONNECTION.test(connection) ? Promise.resolve(null) : serialized(EPOCH(connection), async () => {
      const value = await readJson(EPOCH(connection));
      const epoch = value && typeof value === "object" ? (value as { connection?: unknown; epoch?: unknown; generation?: unknown }) : null;
      if (!epoch || epoch.connection !== connection || typeof epoch.epoch !== "string" || !KEY.test(epoch.epoch)) return null;
      const generation = epoch.generation === undefined || epoch.generation === null ? null
        : typeof epoch.generation === "string" && GENERATION.test(epoch.generation) ? epoch.generation : undefined;
      // A generation that is not one: the file cannot say whom it belongs to, so it names nobody.
      return generation === undefined ? null : { epoch: epoch.epoch, generation };
    }),
    writeEpoch: (connection, epoch, generation = null) => !CONNECTION.test(connection) || !KEY.test(epoch) || (generation !== null && !GENERATION.test(generation))
      ? Promise.resolve(false)
      : serialized(EPOCH(connection), () => writeJson(EPOCH(connection), { store: 1, connection, epoch, generation })),
    // One implementation for both names, so the fail-closed path for old epochs can never diverge.
    dropEpoch: removeEpochFile,
    removeEpoch: removeEpochFile,
  };
}
