import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { getAppConfig, openDb, setAppConfig } from "../db.ts";

/**
 * Content-free durable fences stored in `app_config['voice.replyFence']` and an atomic JSON
 * sidecar (`voice-reply-fence.json`) beside the active SQLite database.
 *
 * Used strictly as crash/restart safety nets when SQLite rejects writes or a played audio line
 * leaves `voice_call_holds` before its matching Reply clearance commits:
 * 1. Preview rollback (`proofEpoch`), so invalidated held-line proofs cannot reload after a
 *    write outage followed by a daemon restart.
 * 2. Complete immediate playback settlement (`completedImmediate`), so proven complete speech is
 *    not lost across a restart when both the diagnostic UPDATE and discard DELETE fail.
 * 3. Verified held-playback completion (`completedHeld`), so a proven held completion stays
 *    recoverable across both a new call (`callStarted`) and a daemon restart while manual
 *    Mark read retains zero clearance authority.
 * 4. Feature-toggle disable invalidation (`disabledRequestIds` / `disabledBeforeAt`), so unfiled
 *    Replies whose toggle-off DELETE failed cannot be filed after re-enable and restart.
 * 5. Delivery failure visibility (`pendingSaveFailures`), so a confirmed final whose initial
 *    INSERT or later filing-failure notice write failed still surfaces a content-free failure
 *    notice after a restart before retry.
 *
 * Never stores written reply text, spoken text, or any operator content.
 */

const FENCE_FILENAME = "voice-reply-fence.json";
const MAX_FENCE_ENTRIES = 512;

interface ImmediateCompletionEntry {
  requestId: string;
  finishedAt: number;
}

export interface HeldCompletionFenceEntry {
  heldLineId: string;
  requestId: string;
  conversationKey: string;
  finishedAt: number;
  proofEpoch: number;
}

export interface PendingSaveFailureEntry {
  requestId: string;
  sessionId: string;
  authorName: string;
  failedAt: number;
}

interface FenceFileState {
  proofEpoch: number;
  completedImmediate: ImmediateCompletionEntry[];
  completedHeld: HeldCompletionFenceEntry[];
  disabledRequestIds: string[];
  disabledBeforeAt: number | null;
  pendingSaveFailures: PendingSaveFailureEntry[];
}

export type ProofEpochReadResult =
  | { kind: "ok"; epoch: number }
  | { kind: "missing" }
  | { kind: "error" };

export interface ProofEpochFence {
  read(): number;
  readStrict?(): ProofEpochReadResult;
  write(epoch: number): boolean;
}

function emptyFenceState(): FenceFileState {
  return {
    proofEpoch: 0,
    completedImmediate: [],
    completedHeld: [],
    disabledRequestIds: [],
    disabledBeforeAt: null,
    pendingSaveFailures: [],
  };
}

function activeFencePath(): string | null {
  try {
    const rows = openDb().prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>;
    const main = rows.find(row => row.name === "main");
    if (!main?.file) return null;
    return join(dirname(main.file), FENCE_FILENAME);
  } catch {
    return null;
  }
}

type FenceReadResult =
  | { kind: "ok"; state: FenceFileState }
  | { kind: "missing" }
  | { kind: "error" };

function readFenceStateStrict(path: string): FenceReadResult {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "missing" };
    return { kind: "error" };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<FenceFileState> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "error" };
    if (
      parsed.proofEpoch !== undefined
      && (typeof parsed.proofEpoch !== "number" || !Number.isSafeInteger(parsed.proofEpoch) || parsed.proofEpoch < 0)
    ) {
      return { kind: "error" };
    }
    const proofEpoch = parsed.proofEpoch ?? 0;
    const completedImmediate: ImmediateCompletionEntry[] = [];
    if (Array.isArray(parsed?.completedImmediate)) {
      for (const entry of parsed.completedImmediate) {
        if (
          entry
          && typeof entry.requestId === "string"
          && entry.requestId.length > 0
          && typeof entry.finishedAt === "number"
          && Number.isFinite(entry.finishedAt)
        ) {
          completedImmediate.push({ requestId: entry.requestId, finishedAt: entry.finishedAt });
        }
      }
    }
    const completedHeld: HeldCompletionFenceEntry[] = [];
    if (Array.isArray(parsed?.completedHeld)) {
      for (const entry of parsed.completedHeld) {
        if (
          entry
          && typeof entry.heldLineId === "string"
          && entry.heldLineId.length > 0
          && typeof entry.requestId === "string"
          && entry.requestId.length > 0
          && typeof entry.conversationKey === "string"
          && entry.conversationKey.length > 0
          && typeof entry.finishedAt === "number"
          && Number.isFinite(entry.finishedAt)
          && typeof entry.proofEpoch === "number"
          && Number.isSafeInteger(entry.proofEpoch)
          && entry.proofEpoch >= 0
        ) {
          completedHeld.push({
            heldLineId: entry.heldLineId,
            requestId: entry.requestId,
            conversationKey: entry.conversationKey,
            finishedAt: entry.finishedAt,
            proofEpoch: entry.proofEpoch,
          });
        }
      }
    }
    const disabledRequestIds: string[] = [];
    if (Array.isArray(parsed?.disabledRequestIds)) {
      for (const id of parsed.disabledRequestIds) {
        if (typeof id === "string" && id.length > 0) disabledRequestIds.push(id);
      }
    }
    const disabledBeforeAt = typeof parsed?.disabledBeforeAt === "number" && Number.isFinite(parsed.disabledBeforeAt)
      ? parsed.disabledBeforeAt
      : null;
    const pendingSaveFailures: PendingSaveFailureEntry[] = [];
    if (Array.isArray(parsed?.pendingSaveFailures)) {
      for (const entry of parsed.pendingSaveFailures) {
        if (
          entry
          && typeof entry.requestId === "string"
          && entry.requestId.length > 0
          && typeof entry.sessionId === "string"
          && typeof entry.authorName === "string"
          && entry.authorName.length > 0
          && typeof entry.failedAt === "number"
          && Number.isFinite(entry.failedAt)
        ) {
          pendingSaveFailures.push({
            requestId: entry.requestId,
            sessionId: entry.sessionId,
            authorName: entry.authorName,
            failedAt: entry.failedAt,
          });
        }
      }
    }
    return {
      kind: "ok",
      state: { proofEpoch, completedImmediate, completedHeld, disabledRequestIds, disabledBeforeAt, pendingSaveFailures },
    };
  } catch {
    return { kind: "error" };
  }
}

function readFenceState(path: string): FenceFileState {
  const result = readFenceStateStrict(path);
  return result.kind === "ok" ? result.state : emptyFenceState();
}

function writeFenceStateAtomic(path: string, state: FenceFileState): boolean {
  const tmpPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(state) + "\n", { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, path);
    return true;
  } catch {
    try { unlinkSync(tmpPath); } catch { /* ignore cleanup errors */ }
    return false;
  }
}

function readAppConfigFence() {
  try {
    return getAppConfig(APP_CONFIG_ENTRIES.voiceReplyFence) ?? {
      proofEpoch: 0,
      disabledRequestIds: [],
      disabledBeforeAt: null,
      completedHeld: [],
    };
  } catch {
    return { proofEpoch: 0, disabledRequestIds: [], disabledBeforeAt: null, completedHeld: [] };
  }
}

type AppConfigFence = ReturnType<typeof readAppConfigFence>;

function updateAppConfigFence(mutate: (current: AppConfigFence) => AppConfigFence | null): boolean {
  try {
    // Use a strict read so a SELECT error never falls back to defaults and clobbers existing
    // invalidations, rollback epochs, or verified completions.
    const current = getAppConfig(APP_CONFIG_ENTRIES.voiceReplyFence) ?? {
      proofEpoch: 0,
      disabledRequestIds: [],
      disabledBeforeAt: null,
      completedHeld: [],
    };
    const next = mutate(current);
    if (next === null) return true;
    setAppConfig(APP_CONFIG_ENTRIES.voiceReplyFence, next);
    return true;
  } catch {
    return false;
  }
}

function updateFileFence(mutate: (current: FenceFileState) => FenceFileState | null): boolean {
  const path = activeFencePath();
  if (!path) return false;
  const loaded = readFenceStateStrict(path);
  // Refuse to overwrite an existing file we could not read or parse so a transient read error
  // never clobbers previously persisted rollback epochs, held completions, or failure notices.
  if (loaded.kind === "error") return false;
  const current = loaded.kind === "ok" ? loaded.state : emptyFenceState();
  const next = mutate(current);
  if (next === null) return true;
  return writeFenceStateAtomic(path, next);
}

function mergeHeldCompletions(
  existing: readonly HeldCompletionFenceEntry[],
  incoming: readonly HeldCompletionFenceEntry[],
): HeldCompletionFenceEntry[] {
  const keys = new Set(incoming.map(entry => `${entry.heldLineId}\0${entry.requestId}`));
  const merged = existing.filter(item => !keys.has(`${item.heldLineId}\0${item.requestId}`));
  merged.push(...incoming);
  return merged.length > MAX_FENCE_ENTRIES ? merged.slice(merged.length - MAX_FENCE_ENTRIES) : merged;
}

export function readAppConfigProofEpoch(): number {
  return readAppConfigFence().proofEpoch;
}

export function writeAppConfigProofEpoch(epoch: number): boolean {
  if (!Number.isSafeInteger(epoch) || epoch < 0) return false;
  return updateAppConfigFence(current => ({
    ...current,
    proofEpoch: Math.max(current.proofEpoch, epoch),
  }));
}

export function readProofEpochFenceStrict(): ProofEpochReadResult {
  const path = activeFencePath();
  if (!path) return { kind: "missing" };
  const loaded = readFenceStateStrict(path);
  if (loaded.kind === "missing") return { kind: "missing" };
  if (loaded.kind === "error") return { kind: "error" };
  return { kind: "ok", epoch: loaded.state.proofEpoch };
}

export function readProofEpochFence(): number {
  const result = readProofEpochFenceStrict();
  return result.kind === "ok" ? result.epoch : 0;
}

export function writeProofEpochFence(epoch: number): boolean {
  if (!Number.isSafeInteger(epoch) || epoch < 0) return false;
  return updateFileFence(current => ({
    ...current,
    proofEpoch: Math.max(current.proofEpoch, epoch),
  }));
}

export function databaseProofEpochFence(): ProofEpochFence {
  return {
    read: readProofEpochFence,
    readStrict: readProofEpochFenceStrict,
    write: writeProofEpochFence,
  };
}

export function recordImmediateCompletionFence(requestId: string, finishedAt: number): boolean {
  return updateFileFence(current => {
    const filtered = current.completedImmediate.filter(entry => entry.requestId !== requestId);
    filtered.push({ requestId, finishedAt });
    const bounded = filtered.length > MAX_FENCE_ENTRIES
      ? filtered.slice(filtered.length - MAX_FENCE_ENTRIES)
      : filtered;
    return { ...current, completedImmediate: bounded };
  });
}

export function immediateCompletionFenceTime(requestId: string): number | null {
  const path = activeFencePath();
  if (!path) return null;
  const match = readFenceState(path).completedImmediate.find(entry => entry.requestId === requestId);
  return match ? match.finishedAt : null;
}

export function clearImmediateCompletionFence(requestId: string): void {
  updateFileFence(current => {
    const next = current.completedImmediate.filter(entry => entry.requestId !== requestId);
    return next.length === current.completedImmediate.length ? null : { ...current, completedImmediate: next };
  });
}

export function recordAppConfigHeldCompletions(entries: readonly HeldCompletionFenceEntry[]): boolean {
  if (!entries.length) return true;
  return updateAppConfigFence(current => ({
    ...current,
    completedHeld: mergeHeldCompletions(current.completedHeld, entries),
  }));
}

export function recordAppConfigHeldCompletion(entry: HeldCompletionFenceEntry): boolean {
  return recordAppConfigHeldCompletions([entry]);
}

export function recordFileHeldCompletions(entries: readonly HeldCompletionFenceEntry[]): boolean {
  if (!entries.length) return true;
  return updateFileFence(current => ({
    ...current,
    completedHeld: mergeHeldCompletions(current.completedHeld, entries),
  }));
}

export function recordHeldCompletionFence(
  heldLineId: string,
  requestId: string,
  conversationKey: string,
  finishedAt: number,
  proofEpoch: number,
): boolean {
  const entry: HeldCompletionFenceEntry = { heldLineId, requestId, conversationKey, finishedAt, proofEpoch };
  const appSaved = recordAppConfigHeldCompletion(entry);
  const fileSaved = recordFileHeldCompletions([entry]);
  return appSaved || fileSaved;
}

export function readHeldCompletionFences(proofEpoch: number): HeldCompletionFenceEntry[] {
  const merged = new Map<string, HeldCompletionFenceEntry>();
  for (const entry of readAppConfigFence().completedHeld) {
    if (entry.proofEpoch === proofEpoch) merged.set(`${entry.heldLineId}\0${entry.requestId}`, entry);
  }
  const path = activeFencePath();
  if (path) {
    for (const entry of readFenceState(path).completedHeld) {
      if (entry.proofEpoch === proofEpoch) merged.set(`${entry.heldLineId}\0${entry.requestId}`, entry);
    }
  }
  return [...merged.values()];
}

export function clearHeldCompletionFenceForRequests(requestIds: readonly string[]): void {
  if (!requestIds.length) return;
  const removeSet = new Set(requestIds);
  updateAppConfigFence(current => {
    const next = current.completedHeld.filter(entry => !removeSet.has(entry.requestId));
    return next.length === current.completedHeld.length ? null : { ...current, completedHeld: next };
  });
  updateFileFence(current => {
    const next = current.completedHeld.filter(entry => !removeSet.has(entry.requestId));
    return next.length === current.completedHeld.length ? null : { ...current, completedHeld: next };
  });
}

export function clearHeldCompletionFenceBeforeEpoch(beforeEpoch?: number): void {
  const keep = (entries: readonly HeldCompletionFenceEntry[]) =>
    beforeEpoch === undefined ? [] : entries.filter(entry => entry.proofEpoch >= beforeEpoch);
  updateAppConfigFence(current => {
    const next = keep(current.completedHeld);
    return next.length === current.completedHeld.length ? null : { ...current, completedHeld: next };
  });
  updateFileFence(current => {
    const next = keep(current.completedHeld);
    return next.length === current.completedHeld.length ? null : { ...current, completedHeld: next };
  });
}

export function recordPendingSaveFailureFence(entry: PendingSaveFailureEntry): boolean {
  return updateFileFence(current => {
    const filtered = current.pendingSaveFailures.filter(item => item.requestId !== entry.requestId);
    filtered.push(entry);
    const bounded = filtered.length > MAX_FENCE_ENTRIES
      ? filtered.slice(filtered.length - MAX_FENCE_ENTRIES)
      : filtered;
    return { ...current, pendingSaveFailures: bounded };
  });
}

export function readPendingSaveFailureFences(cutoff: number): PendingSaveFailureEntry[] {
  const path = activeFencePath();
  if (!path) return [];
  return readFenceState(path).pendingSaveFailures.filter(entry => entry.failedAt > cutoff);
}

export function clearPendingSaveFailureFence(requestId: string): "removed" | "absent" | "failed" {
  const path = activeFencePath();
  if (!path) return "absent";
  const loaded = readFenceStateStrict(path);
  if (loaded.kind === "missing") return "absent";
  if (loaded.kind === "error") return "failed";
  const current = loaded.state;
  const next = current.pendingSaveFailures.filter(entry => entry.requestId !== requestId);
  if (next.length === current.pendingSaveFailures.length) return "absent";
  return writeFenceStateAtomic(path, { ...current, pendingSaveFailures: next }) ? "removed" : "failed";
}

export function pruneCompletionFences(cutoff: number): void {
  updateAppConfigFence(current => {
    const nextHeld = current.completedHeld.filter(entry => entry.finishedAt > cutoff);
    return nextHeld.length === current.completedHeld.length ? null : { ...current, completedHeld: nextHeld };
  });
  updateFileFence(current => {
    const nextImmediate = current.completedImmediate.filter(entry => entry.finishedAt > cutoff);
    const nextHeld = current.completedHeld.filter(entry => entry.finishedAt > cutoff);
    const nextPendingFailures = current.pendingSaveFailures.filter(entry => entry.failedAt > cutoff);
    if (
      nextImmediate.length === current.completedImmediate.length
      && nextHeld.length === current.completedHeld.length
      && nextPendingFailures.length === current.pendingSaveFailures.length
    ) {
      return null;
    }
    return {
      ...current,
      completedImmediate: nextImmediate,
      completedHeld: nextHeld,
      pendingSaveFailures: nextPendingFailures,
    };
  });
}

export function readDisabledReplyFence(): { requestIds: Set<string>; beforeAt: number | null } {
  const appCfg = readAppConfigFence();
  const path = activeFencePath();
  const fileState = path ? readFenceState(path) : emptyFenceState();
  const requestIds = new Set<string>([...appCfg.disabledRequestIds, ...fileState.disabledRequestIds]);
  const beforeCandidates = [appCfg.disabledBeforeAt, fileState.disabledBeforeAt]
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const beforeAt = beforeCandidates.length ? Math.max(...beforeCandidates) : null;
  return { requestIds, beforeAt };
}

export function recordDisabledReplyFence(requestIds: readonly string[], beforeAt: number | null = null): boolean {
  if (!requestIds.length && beforeAt === null) return true;
  const mergeIds = (existing: readonly string[]) => {
    const merged = [...new Set([...existing, ...requestIds])];
    return merged.length > MAX_FENCE_ENTRIES ? merged.slice(merged.length - MAX_FENCE_ENTRIES) : merged;
  };
  const mergeBefore = (existing: number | null) =>
    beforeAt !== null ? Math.max(existing ?? 0, beforeAt) : existing;
  const appSaved = updateAppConfigFence(current => ({
    ...current,
    disabledRequestIds: mergeIds(current.disabledRequestIds),
    disabledBeforeAt: mergeBefore(current.disabledBeforeAt),
  }));
  const fileSaved = updateFileFence(current => ({
    ...current,
    disabledRequestIds: mergeIds(current.disabledRequestIds),
    disabledBeforeAt: mergeBefore(current.disabledBeforeAt),
  }));
  return appSaved || fileSaved;
}

export function clearDisabledReplyFence(requestIds?: readonly string[]): boolean {
  const removeSet = requestIds ? new Set(requestIds) : null;
  const filterIds = (existing: readonly string[]) =>
    removeSet ? existing.filter(id => !removeSet.has(id)) : [];
  const nextBeforeFor = (existing: number | null) => (removeSet ? existing : null);
  const appSaved = updateAppConfigFence(current => {
    const nextIds = filterIds(current.disabledRequestIds);
    const nextBefore = nextBeforeFor(current.disabledBeforeAt);
    return nextIds.length === current.disabledRequestIds.length && nextBefore === current.disabledBeforeAt
      ? null
      : { ...current, disabledRequestIds: nextIds, disabledBeforeAt: nextBefore };
  });
  const path = activeFencePath();
  const fileSaved = path
    ? updateFileFence(current => {
        const nextIds = filterIds(current.disabledRequestIds);
        const nextBefore = nextBeforeFor(current.disabledBeforeAt);
        return nextIds.length === current.disabledRequestIds.length && nextBefore === current.disabledBeforeAt
          ? null
          : { ...current, disabledRequestIds: nextIds, disabledBeforeAt: nextBefore };
      })
    : true;
  return appSaved && fileSaved;
}
