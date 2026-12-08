// The one writer of the achievements tables (schema 118, see `migrate()` in `db.ts`).
//
// An unlock row is never deleted or rewritten. Every unlock arrives in a batch, and one evaluation
// pass is one batch, so several unlocks earned together become one celebration. Ladder values are
// monotonic: a count derived from records that were since deleted or pruned never moves a ladder
// backwards, which is the same permanence the unlocks keep.

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  ALL_UNLOCK_KEYS,
  computeLevel,
  isKnownUnlockKey,
  ladderById,
  tierKeysReached,
  type AchievementBatchKind,
  type AchievementBatchStatus,
  type AchievementBatchView,
  type AchievementUnlockSource,
  type AchievementUnlockView,
  type AchievementsView,
} from "@shared/achievements.ts";
import { openDb } from "../db.ts";
import { getAwayConfig } from "../away/config.ts";
import { tourWindowOpen } from "./tour-window.ts";

const KEY_ORDER = new Map(ALL_UNLOCK_KEYS.map((key, index) => [key, index]));
const byCatalogueOrder = (a: string, b: string) => (KEY_ORDER.get(a) ?? Infinity) - (KEY_ORDER.get(b) ?? Infinity);

const META_BACKFILLED_SOURCES = "backfilled_sources";
const META_FIRST_ENABLED_AT = "first_enabled_at";

/** Run `fn` in one immediate transaction, or inside the caller's when one is already open. */
export function inAchievementsTransaction<T>(fn: (d: DatabaseSync) => T): T {
  const d = openDb();
  const owns = !d.isTransaction;
  if (owns) d.exec("BEGIN IMMEDIATE");
  try {
    const result = fn(d);
    if (owns) d.exec("COMMIT");
    return result;
  } catch (error) {
    if (owns && d.isTransaction) d.exec("ROLLBACK");
    throw error;
  }
}

export function unlockedKeys(d: DatabaseSync = openDb()): Set<string> {
  return new Set((d.prepare("SELECT key FROM achievement_unlocks").all() as Array<{ key: string }>).map((row) => row.key));
}

export function listUnlocks(d: DatabaseSync = openDb()): AchievementUnlockView[] {
  return (d.prepare("SELECT key, unlocked_at, source FROM achievement_unlocks").all() as Array<{
    key: string; unlocked_at: number; source: AchievementUnlockSource;
  }>)
    .map((row) => ({ key: row.key, unlockedAt: row.unlocked_at, source: row.source }))
    .sort((a, b) => a.unlockedAt - b.unlockedAt || byCatalogueOrder(a.key, b.key));
}

export function ladderValues(d: DatabaseSync = openDb()): Record<string, number> {
  const values: Record<string, number> = {};
  for (const row of d.prepare("SELECT key, value FROM achievement_progress").all() as Array<{ key: string; value: number }>) {
    values[row.key] = row.value;
  }
  return values;
}

export function readMeta(key: string, d: DatabaseSync = openDb()): string | null {
  const row = d.prepare("SELECT value FROM achievement_meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function writeMeta(key: string, value: string, d: DatabaseSync = openDb()): void {
  d.prepare("INSERT INTO achievement_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, value);
}

/** The source ids whose backfill has run on this database. */
export function backfilledSources(d: DatabaseSync = openDb()): Set<string> {
  const raw = readMeta(META_BACKFILLED_SOURCES, d);
  if (!raw) return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

export function markSourcesBackfilled(ids: readonly string[], d: DatabaseSync = openDb()): void {
  if (ids.length === 0) return;
  const next = backfilledSources(d);
  for (const id of ids) next.add(id);
  writeMeta(META_BACKFILLED_SOURCES, JSON.stringify([...next].sort()), d);
}

export function firstEnabledAt(d: DatabaseSync = openDb()): number | null {
  const raw = readMeta(META_FIRST_ENABLED_AT, d);
  const value = raw === null ? Number.NaN : Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/** Record the day achievements were first turned on, once. */
export function stampFirstEnabled(now: number, d: DatabaseSync = openDb()): void {
  d.prepare("INSERT OR IGNORE INTO achievement_meta (key, value) VALUES (?, ?)").run(META_FIRST_ENABLED_AT, String(now));
}

export interface CommitUnlocksInput {
  kind: Extract<AchievementBatchKind, "live" | "backfill">;
  source: AchievementUnlockSource;
  /** One-off keys and tier keys a source reported. Unknown and already-unlocked keys are ignored. */
  keys: Iterable<string>;
  /** Ladder values a source reported, by ladder id. Every tier at or below a value unlocks. */
  ladders: Readonly<Record<string, number>>;
  /** True while the off switch is off: the batch is held `quiet` rather than `pending`. */
  quiet: boolean;
  /**
   * True while Away mode is on: the batch is `digest` rather than `pending`, so its lines wait for
   * the "While you were away" card and no celebration follows. `quiet` wins over it.
   */
  away?: boolean;
  now: number;
}

/** The status a new batch is born with: the off switch wins, then Away mode. */
export function newBatchStatus(quiet: boolean, away: boolean): AchievementBatchStatus {
  if (quiet) return "quiet";
  return away ? "digest" : "pending";
}

export interface CommitUnlocksResult {
  /** The new batch, or null when nothing new unlocked. */
  batch: AchievementBatchView | null;
  /** Whether anything was written: a batch or a ladder value. */
  changed: boolean;
}

/**
 * Write one evaluation pass: raise ladder values, then insert every key not yet unlocked as one
 * batch. A pass that finds no new key records no batch. Idempotent: replaying the same reading
 * writes nothing.
 */
export function commitUnlocks(input: CommitUnlocksInput, d: DatabaseSync = openDb()): CommitUnlocksResult {
  return inAchievementsTransaction(() => {
    const unlocked = unlockedKeys(d);
    const stored = ladderValues(d);
    const candidates = new Set<string>();
    let changed = false;
    for (const [ladderId, reported] of Object.entries(input.ladders)) {
      if (!ladderById(ladderId) || !Number.isFinite(reported) || reported < 0) continue;
      const previous = stored[ladderId] ?? 0;
      const value = Math.max(Math.floor(reported), previous);
      if (value > previous) {
        d.prepare(`INSERT INTO achievement_progress (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(ladderId, value, input.now);
        changed = true;
      }
      for (const key of tierKeysReached(ladderId, value)) candidates.add(key);
    }
    for (const key of input.keys) {
      if (isKnownUnlockKey(key)) candidates.add(key);
      else console.warn(`[achievements] ignoring an unlock key the catalogue does not define: ${key}`);
    }
    const fresh = [...candidates].filter((key) => !unlocked.has(key)).sort(byCatalogueOrder);
    if (fresh.length === 0) return { batch: null, changed };

    const levelBefore = computeLevel(unlocked);
    const levelAfter = computeLevel([...unlocked, ...fresh]);
    const batch: AchievementBatchView = {
      id: randomUUID(),
      kind: input.kind,
      createdAt: input.now,
      keys: fresh,
      levelBefore,
      levelReached: levelAfter > levelBefore ? levelAfter : null,
    };
    const status = newBatchStatus(input.quiet, input.away ?? false);
    d.prepare(`INSERT INTO achievement_batches (id, kind, status, created_at, level_before, level_reached, merged_into)
      VALUES (?, ?, ?, ?, ?, ?, NULL)`).run(batch.id, batch.kind, status, batch.createdAt, batch.levelBefore, batch.levelReached);
    const insert = d.prepare(`INSERT OR IGNORE INTO achievement_unlocks (key, unlocked_at, source, batch_id) VALUES (?, ?, ?, ?)`);
    for (const key of fresh) insert.run(key, input.now, input.source, batch.id);
    return { batch, changed: true };
  });
}

/**
 * The off switch was turned back on: fold every `quiet` batch into one `back-on` batch, so what
 * unlocked meanwhile arrives as one summary. Its `level_before` is the earliest quiet batch's, so
 * its `level_reached` covers the whole time the switch was off. With no quiet batch, none is made.
 * Turned back on during Away mode, the batch is `digest`: its summary becomes digest lines.
 */
export function createBackOnBatch(now: number, d: DatabaseSync = openDb(), away = false): AchievementBatchView | null {
  return inAchievementsTransaction(() => {
    const quiet = d.prepare(`SELECT id, level_before FROM achievement_batches WHERE status = 'quiet'
      ORDER BY created_at, rowid`).all() as Array<{ id: string; level_before: number }>;
    if (quiet.length === 0) return null;
    const levelBefore = quiet[0]!.level_before;
    const level = computeLevel(unlockedKeys(d));
    const id = randomUUID();
    const levelReached = level > levelBefore ? level : null;
    d.prepare(`INSERT INTO achievement_batches (id, kind, status, created_at, level_before, level_reached, merged_into)
      VALUES (?, 'back-on', ?, ?, ?, ?, NULL)`).run(id, newBatchStatus(false, away), now, levelBefore, levelReached);
    const merge = d.prepare(`UPDATE achievement_batches SET status = 'merged', merged_into = ? WHERE id = ? AND status = 'quiet'`);
    for (const batch of quiet) merge.run(id, batch.id);
    return batchView(d, { id, kind: "back-on", created_at: now, level_before: levelBefore, level_reached: levelReached });
  });
}

/** Move a batch to another status. Statuses are append-only spellings; see `ACHIEVEMENT_BATCH_STATUSES`. */
export function setBatchStatus(id: string, status: AchievementBatchStatus, d: DatabaseSync = openDb()): boolean {
  return Number(d.prepare("UPDATE achievement_batches SET status = ? WHERE id = ?").run(status, id).changes) > 0;
}

interface BatchRow {
  id: string;
  kind: AchievementBatchKind;
  created_at: number;
  level_before: number;
  level_reached: number | null;
}

function batchView(d: DatabaseSync, row: BatchRow): AchievementBatchView {
  const keys = row.kind === "back-on"
    ? d.prepare(`SELECT u.key FROM achievement_unlocks u JOIN achievement_batches b ON b.id = u.batch_id
        WHERE b.merged_into = ?`).all(row.id) as Array<{ key: string }>
    : d.prepare("SELECT key FROM achievement_unlocks WHERE batch_id = ?").all(row.id) as Array<{ key: string }>;
  return {
    id: row.id,
    kind: row.kind,
    createdAt: row.created_at,
    keys: keys.map((key) => key.key).sort(byCatalogueOrder),
    levelBefore: row.level_before,
    levelReached: row.level_reached,
  };
}

function batchesWithStatus(status: AchievementBatchStatus, d: DatabaseSync): AchievementBatchView[] {
  return (d.prepare(`SELECT id, kind, created_at, level_before, level_reached FROM achievement_batches
    WHERE status = ? ORDER BY created_at, rowid`).all(status) as unknown as BatchRow[]).map((row) => batchView(d, row));
}

/** Batches still waiting to be delivered (`pending`), oldest first, each with its keys. */
export function undeliveredBatches(d: DatabaseSync = openDb()): AchievementBatchView[] {
  return batchesWithStatus("pending", d);
}

/**
 * A dashboard showed this batch's celebration: `pending` becomes `celebrated`. A batch in any
 * other status, or one that does not exist, is left alone. Returns whether it changed.
 */
export function acknowledgeBatch(id: string, d: DatabaseSync = openDb()): boolean {
  return Number(d.prepare("UPDATE achievement_batches SET status = 'celebrated' WHERE id = ? AND status = 'pending'")
    .run(id).changes) > 0;
}

/**
 * Batches created during Away mode whose lines no dashboard has shown yet (`digest`), oldest
 * first. Every digest read rebuilds its achievement lines from these, and reading changes nothing.
 */
export function digestBatches(d: DatabaseSync = openDb()): AchievementBatchView[] {
  return batchesWithStatus("digest", d);
}

/**
 * A dashboard rendered a digest card holding these batches' lines: each named batch still
 * `digest` becomes `digest-claimed`. Nothing else sets `digest-claimed`. Ids in any other status
 * change nothing, so a repeated receipt is harmless. Returns how many changed.
 */
export function claimDigestBatches(ids: readonly string[], d: DatabaseSync = openDb()): number {
  return inAchievementsTransaction(() => {
    const claim = d.prepare("UPDATE achievement_batches SET status = 'digest-claimed' WHERE id = ? AND status = 'digest'");
    let changed = 0;
    for (const id of new Set(ids)) changed += Number(claim.run(id).changes);
    return changed;
  });
}

function anyDigestBatch(d: DatabaseSync): boolean {
  return d.prepare("SELECT 1 FROM achievement_batches WHERE status = 'digest' LIMIT 1").get() !== undefined;
}

/**
 * Whether a batch's digest lines are waiting for a card: Away mode is off, the off switch is on
 * (while it is off the digest carries no achievement lines), and a batch is still `digest`.
 */
export function awayDigestWaiting(enabled: boolean, d: DatabaseSync = openDb()): boolean {
  return enabled && !getAwayConfig().away && anyDigestBatch(d);
}

/** The whole achievements view, as `GET /api/achievements` and the `achievements` event carry it. */
export function achievementsView(enabled: boolean, d: DatabaseSync = openDb()): AchievementsView {
  const unlocks = listUnlocks(d);
  return {
    enabled,
    level: computeLevel(unlocks.map((unlock) => unlock.key)),
    unlocks,
    ladders: ladderValues(d),
    batches: undeliveredBatches(d),
    firstEnabledAt: firstEnabledAt(d),
    tourActive: tourWindowOpen(),
    awayDigestWaiting: awayDigestWaiting(enabled, d),
  };
}
