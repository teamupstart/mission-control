import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { linuxSessionIdentity, type LinuxSessionIdentity } from "./util/process-birth.ts";
import { PORT, STATE_DIR } from "./config.ts";
import {
  loadNativeStateLockBinding,
  type NativeStateLockBinding,
} from "./state-ownership-native.ts";

export const STATE_OWNERSHIP_FILE = "daemon.lock";

type StateOwner = {
  generation: string;
  version: 1;
  pid: number;
  port: number;
  startedAt: string;
  ancestors?: number[];
  linuxSession?: LinuxSessionIdentity;
};

export type RetiredOwner = {
  pid: number;
  acquiredBy: number;
  lastWriteAt?: number;
  ancestors?: number[];
  linuxSession?: LinuxSessionIdentity;
};

export type StateOwnership = {
  generations: { current: string; previous: string | null };
  path: string;
  previousOwnerStartedAt: number | null;
  previousOwner?: RetiredOwner;
  lockCreatedAt: number | null;
  release(): void;
};

// Linux may reparent a retired daemon's children to an ancestor subreaper.
// Capture possible adopters while that daemon can still read its own lineage.
function linuxAncestors(): number[] | undefined {
  if (process.platform !== "linux") return undefined;
  const chain = () => {
    const entries = new Map<number, string>();
    let pid: number = process.pid;
    while (!entries.has(pid) && entries.size < 128) {
      const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const parent = Number(fields[1]);
      const birth = fields[19];
      if (!birth || !/^\d+$/.test(birth) || !Number.isSafeInteger(parent)) break;
      entries.set(pid, birth);
      if (pid === 1) return entries;
      if (parent <= 0) break;
      pid = parent;
    }
    return null;
  };
  try {
    const first = chain();
    const second = chain();
    if (first && second && first.size === second.size && [...first].every(([pid, birth]) => second.get(pid) === birth))
      return [...first.keys()].slice(1);
  } catch { /* Missing procfs lineage cannot exclude a potential adopter. */ }
  return undefined;
}

function parseOwner(bytes: string): Partial<StateOwner> | null {
  try {
    const parsed: unknown = JSON.parse(bytes);
    if (!parsed || typeof parsed !== "object") return null;
    const value = parsed as Record<string, unknown>;
    if (value.version !== 1) return null;
    const session = value.linuxSession as Partial<LinuxSessionIdentity> | null;
    return {
      ...(typeof value.generation === "string" ? {generation: value.generation} : {}),
      ...(session && typeof session.sid === "number" && Number.isSafeInteger(session.sid) && session.sid > 0 &&
        typeof session.namespace === "string" && typeof session.boot === "string"
        ? {linuxSession: {sid: session.sid, namespace: session.namespace, boot: session.boot}} : {}),
      ...(typeof value.pid === "number" && Number.isSafeInteger(value.pid) && value.pid > 0 ? { pid: value.pid } : {}),
      ...(Array.isArray(value.ancestors) && value.ancestors.at(-1) === 1 &&
        value.ancestors.every(pid => Number.isSafeInteger(pid) && pid > 0) ? {ancestors: value.ancestors} : {}),
      ...(typeof value.port === "number" ? { port: value.port } : {}),
      ...(typeof value.startedAt === "string" ? { startedAt: value.startedAt } : {}),
    };
  } catch { return null; }
}

function readOwner(path: string): Partial<StateOwner> | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const file = fstatSync(fd);
    if (!file.isFile() || file.size <= 0 || file.size > 4096) return null;
    const bytes = Buffer.alloc(file.size);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return null;
    return parseOwner(bytes.toString("utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function contentionError(stateDir: string, lockPath: string): Error {
  const owner = readOwner(lockPath);
  const details = [
    owner?.pid === undefined ? null : `PID ${owner.pid}`,
    owner?.port === undefined ? null : `API port ${owner.port}`,
    owner?.startedAt === undefined ? null : `started ${owner.startedAt}`,
  ].filter((detail): detail is string => detail !== null);
  const ownerText = details.length > 0 ? ` Current owner: ${details.join(", ")}.` : "";
  return new Error(
    `The state home is already owned by another Mission Control daemon: ${stateDir}.` +
      ownerText +
      " Stop that daemon, or start this one with a different MISSION_HOME, then retry.",
  );
}

export function acquireStateOwnership(
  input: {
    stateDir?: string;
    port?: number;
    pid?: number;
    startedAt?: string;
  } = {},
  binding: NativeStateLockBinding = loadNativeStateLockBinding(),
): StateOwnership {
  const stateDir = input.stateDir ?? STATE_DIR;
  const lockPath = join(stateDir, STATE_OWNERSHIP_FILE);
  const owner: StateOwner = {
    generation: randomUUID(),
    version: 1,
    pid: input.pid ?? process.pid,
    port: input.port ?? PORT,
    startedAt: input.startedAt ?? new Date().toISOString(),
    linuxSession: linuxSessionIdentity(input.pid ?? process.pid),
    ancestors: !input.pid || input.pid === process.pid ? linuxAncestors() : undefined,
  };

  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  let handle: unknown;
  try {
    handle = binding.acquire(lockPath, `${JSON.stringify(owner)}\n`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ELOCKED") {
      throw contentionError(stateDir, lockPath);
    }
    throw error;
  }

  // This inode is created before opening SQLite and retained on clean release.
  let lockCreatedAt: number | null = null;
  try { lockCreatedAt = statSync(lockPath).birthtimeMs || null; } catch { /* optional recovery evidence */ }
  const metadata = handle && typeof handle === "object" ? handle : {};
  const previous = "previousOwner" in metadata && typeof metadata.previousOwner === "string"
    ? parseOwner(metadata.previousOwner) : null;
  const previousStart = Date.parse(previous?.startedAt ?? "");
  const acquiredBy = "previousWrittenAt" in metadata ? Number(metadata.previousWrittenAt) : NaN;
  let active = true;
  return {
    generations: {current: owner.generation, previous: previous?.generation ?? null},
    path: lockPath,
    previousOwner: previous?.pid && acquiredBy >= previousStart && acquiredBy <= Date.now()
      ? {pid: previous.pid, acquiredBy, ancestors: previous.ancestors, linuxSession: previous.linuxSession} : undefined,
    previousOwnerStartedAt: Number.isFinite(previousStart) ? previousStart : null,
    lockCreatedAt,
    release() {
      if (!active) return;
      // Keep only the generation. A clean exit must carry no retired process metadata.
      binding.release(handle, JSON.stringify({version: 1, generation: owner.generation}));
      active = false;
    },
  };
}

/**
 * Hold the state lock for a step between two daemons, leaving what the last one recorded.
 *
 * The next daemon reads its predecessor's generation and, after a crash, its process from this
 * file. A step that is not a daemon must not become that predecessor.
 */
export function holdStateLock(binding: NativeStateLockBinding = loadNativeStateLockBinding()): () => void {
  const path = join(STATE_DIR, STATE_OWNERSHIP_FILE);
  let previous = "";
  try { previous = readFileSync(path, "utf8"); } catch { /* No daemon has run in this state home. */ }
  let handle: unknown;
  try {
    handle = binding.acquire(path, previous || `${JSON.stringify({ pid: process.pid, role: "database-preparation" })}\n`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ELOCKED") throw contentionError(STATE_DIR, path);
    throw error;
  }
  // Releasing empties the file unless it is given what to leave there.
  return () => previous ? binding.release(handle, previous) : binding.release(handle);
}
