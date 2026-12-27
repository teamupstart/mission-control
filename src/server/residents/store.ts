import { z } from "zod";
import type { Session } from "@shared/types.ts";
import type { DatabaseSync } from "node:sqlite";
import { RESIDENT_LOOP_SETTINGS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { normalizePersonaName } from "@shared/workflow.ts";
import { residentLoopScheduleFields, withResidentLoopSchedule, type ResidentLoopScheduleFields } from "@shared/resident-loop-schedule.ts";
import {
  RESIDENT_EXECUTION_SLOTS,
  RESIDENT_LAUNCH_STATES,
  RESIDENT_LIMITS,
  residentFallbackSettings,
  residentFallbackRequestId,
  residentReturnRequestId,
  ResidentPersonaSnapshotSchema,
  residentProfileFlagFor,
  isSystemResident,
  BUILTIN_RESIDENT_PROFILE_ID_PREFIX,
  ResidentProfileRevisionSchema,
  canonicalResidentJson,
  isBuiltinResidentProfileId,
  type ResidentExecutionSlot,
  type ResidentLaunchInput,
  type ResidentLaunchState,
  type ResidentPersonaSnapshot,
  type ResidentProfile,
  type ResidentProfileRevision,
  type ResidentControlSurface,
  type ResidentRun,
  type StoredResidentSettings,
  preserveUnknownResidentSettings,
} from "@shared/residents.ts";
import {
  ResidentProfileOverridesSchema,
  compactProfileOverrides,
  residentOverridesFromDraft,
  resolveProfileOverrides,
  type ResidentProfileOverrides,
} from "@shared/resident-overrides.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { openDb, supersedeResidentHandoff } from "../db.ts";

/**
 * Durable storage for resident profiles and runs.
 *
 * Mechanism only, on the daemon's one connection. Nothing here emits a Registry event: an SSE
 * frame cannot be rolled back, so `ResidentManager` announces a change after these calls
 * return. Every multi-statement write is one `BEGIN IMMEDIATE` transaction, joined rather than
 * nested when a caller (a settings restore) already holds one.
 */

interface ProfileRow {
  id: string;
  name: string;
  normalized_name: string;
  revision: number;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  settings_json: string;
}

interface RunRow {
  workspace_dir: string | null;
  id: string;
  profile_id: string;
  profile_revision: number;
  task_id: string;
  launch_request_id: string;
  launch_input: string;
  launch_state: string;
  launch_error: string | null;
  persona_snapshot: string;
  run_instructions: string;
  shared_instructions: string;
  created_at: number;
  ended_at: number | null;
  control_authorized_at: number | null;
  control_surface: string | null;
  control_conversation_id: string | null;
  control_cwd: string | null;
  control_episode_id: string | null;
  settings_json: string | null;
  schedule_settings_json: string | null;
  loop_state: ResidentRun["loopState"];
  iteration: number;
  last_seq: number;
  next_wake_at: number | null;
  consumed_generation: number | null;
  pause_reason: string | null;
  wake_reason: string | null;
  run_requested_at: number | null;
  execution_slot: string;
  fallback_reason: string | null;
  usage_exhausted_at: number | null;
}

/** The same normalization Personas use, so two spellings of one name are one identity. */
export function normalizeResidentName(name: string): string {
  return normalizePersonaName(name);
}

/** A live profile already uses this name. */
export class ResidentNameConflictError extends Error {}

/** The machine already holds the maximum number of live profiles. */
export class ResidentProfileLimitError extends Error {}

/**
 * SQL that is true for a built-in profile's row. Exact rather than `LIKE`, whose `_` and `%`
 * are wildcards.
 */
function builtinRow(column = "id"): string {
  return `substr(${column}, 1, ${BUILTIN_RESIDENT_PROFILE_ID_PREFIX.length}) = '${BUILTIN_RESIDENT_PROFILE_ID_PREFIX}'`;
}

/**
 * A built-in's `normalized_name`. Never its real normalized name: an operator profile authored
 * under that name before it shipped keeps the name (and the live-name index slot) it already
 * holds, and shadows the built-in instead. A built-in's name is reserved by `builtinNameOwner`.
 */
function builtinNormalizedName(id: string): string {
  return `\u0000${id}`;
}

/** The built-in already installed under this name, or null. What create and rename refuse. */
function builtinNameOwner(d: DatabaseSync, normalizedName: string): string | null {
  const rows = d
    .prepare(`SELECT id, name FROM resident_profiles WHERE ${builtinRow()} AND archived_at IS NULL`)
    .all() as Array<{ id: string; name: string }>;
  return rows.find((row) => normalizeResidentName(row.name) === normalizedName)?.id ?? null;
}

/** Live operator profiles: what `RESIDENT_LIMITS.liveProfiles` bounds. Built-ins are extra. */
function liveOperatorProfileCount(d: DatabaseSync): number {
  const row = d
    .prepare(`SELECT COUNT(*) AS n FROM resident_profiles WHERE archived_at IS NULL AND NOT (${builtinRow()})`)
    .get() as { n: number };
  return row.n;
}

function inTransaction<T>(d: DatabaseSync, fn: () => T): T {
  const owns = !d.isTransaction;
  if (owns) d.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    if (owns) d.exec("COMMIT");
    return out;
  } catch (error) {
    if (owns && d.isTransaction) d.exec("ROLLBACK");
    throw error;
  }
}

function isSettingsObject(value: unknown): value is StoredResidentSettings {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A missing fallback can be inherited by an older client or snapshot. If the primary now uses
 * that same harness, clear the inherited fallback. Apply the same repair when reading revisions
 * an earlier build already wrote this way, so their primary and history remain accessible.
 */
function clearConflictingFallback(settings: StoredResidentSettings): StoredResidentSettings {
  const execution = settings.execution;
  if (!isSettingsObject(execution)) return settings;
  const fallback = execution.fallback;
  if (!isSettingsObject(fallback) || typeof execution.agent !== "string" || fallback.agent !== execution.agent) {
    return settings;
  }
  return { ...settings, execution: { ...execution, fallback: null } };
}

function readStoredSettings(raw: string): StoredResidentSettings | null {
  try {
    const settings: unknown = JSON.parse(raw);
    return isSettingsObject(settings) ? clearConflictingFallback(settings) : null;
  } catch {
    return null;
  }
}

/** A stored revision, or null when this build cannot read it. One bad row costs one profile. */
function parseSettings(raw: string): ResidentProfileRevision | null {
  const parsed = ResidentProfileRevisionSchema.safeParse(readStoredSettings(raw));
  return parsed.success ? parsed.data : null;
}

function rowToProfile(row: ProfileRow): ResidentProfile | null {
  const settings = parseSettings(row.settings_json);
  if (!settings) return null;
  return {
    id: row.id,
    name: row.name,
    revision: row.revision,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    settings,
    ...(isBuiltinResidentProfileId(row.id) ? { builtin: true as const } : {}),
  };
}

const PROFILE_SELECT = `
  SELECT p.id, p.name, p.normalized_name, p.revision, p.archived_at, p.created_at,
         p.updated_at, r.settings_json
    FROM resident_profiles p
    JOIN resident_profile_revisions r ON r.profile_id = p.id AND r.revision = p.revision`;

export function getResidentProfile(id: string): ResidentProfile | null {
  const row = openDb().prepare(`${PROFILE_SELECT} WHERE p.id = ?`).get(id) as ProfileRow | undefined;
  return row ? rowToProfile(row) : null;
}

/** Gate discovery and new launches while retaining revisions for existing runs and upgrades. */
function residentProfileAvailable(profile: ResidentProfile): boolean {
  const flag = residentProfileFlagFor(profile);
  return flag === null || featureEnabled(flag);
}

export function getAvailableResidentProfile(id: string): ResidentProfile | null {
  const profile = getResidentProfile(id);
  return profile && residentProfileAvailable(profile) ? profile : null;
}

/**
 * Live profiles by name: the operator's, bounded by `RESIDENT_LIMITS.liveProfiles`, then the
 * built-ins, which this build ships a handful of and which the bound does not count.
 */
export function listLiveResidentProfiles(): ResidentProfile[] {
  const d = openDb();
  const operator = d
    .prepare(`${PROFILE_SELECT} WHERE p.archived_at IS NULL AND NOT (${builtinRow("p.id")})
      ORDER BY p.normalized_name, p.id LIMIT ?`)
    .all(RESIDENT_LIMITS.liveProfiles) as unknown as ProfileRow[];
  const builtins = d
    .prepare(`${PROFILE_SELECT} WHERE p.archived_at IS NULL AND ${builtinRow("p.id")} ORDER BY p.id`)
    .all() as unknown as ProfileRow[];
  return [...operator, ...builtins]
    .flatMap((row) => rowToProfile(row) ?? [])
    .filter((profile) => !profile.builtin || residentProfileAvailable(profile));
}

/**
 * Every operator profile, archived included, for the settings restore preview. Built-ins are app
 * data: no snapshot carries them and no restore changes them.
 */
export function listAllResidentProfiles(): ResidentProfile[] {
  const rows = openDb()
    .prepare(`${PROFILE_SELECT} WHERE NOT (${builtinRow("p.id")}) ORDER BY p.id`)
    .all() as unknown as ProfileRow[];
  return rows.flatMap((row) => rowToProfile(row) ?? []);
}

/**
 * The profiles a settings snapshot carries: every live profile (bounded at
 * `RESIDENT_LIMITS.liveProfiles`), then at most `archivedLimit` of the most recently archived,
 * in id order. Archive never deletes rows, so carrying the whole history would eventually push a
 * snapshot past its catalog and file-size limits and stop automatic backups.
 *
 * On the same machine, leaving the oldest archived rows out changes no restore: restore only
 * archives LIVE profiles a snapshot omits, so an omitted archived profile stays archived. On a
 * fresh installation those older archived profiles are not recreated; nothing can reopen an
 * archived profile, and the full-database recovery points keep the whole history.
 */
export function listBackupResidentProfiles(archivedLimit: number): ResidentProfile[] {
  const d = openDb();
  const operator = `NOT (${builtinRow("p.id")})`;
  const live = d
    .prepare(`${PROFILE_SELECT} WHERE p.archived_at IS NULL AND ${operator} ORDER BY p.id`)
    .all() as unknown as ProfileRow[];
  const room = Math.max(0, archivedLimit);
  const archived = room === 0 ? [] : d
    .prepare(`${PROFILE_SELECT} WHERE p.archived_at IS NOT NULL AND ${operator} ORDER BY p.archived_at DESC, p.id LIMIT ?`)
    .all(room) as unknown as ProfileRow[];
  return [...live, ...archived]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .flatMap((row) => rowToProfile(row) ?? []);
}

/**
 * A revision with every section and field a newer build wrote and any conflicting fallback
 * repaired, or null. What the store merges into and what a backup carries.
 */
export function storedResidentSettings(profileId: string, revision: number): StoredResidentSettings | null {
  const row = openDb()
    .prepare(`SELECT settings_json FROM resident_profile_revisions WHERE profile_id = ? AND revision = ?`)
    .get(profileId, revision) as { settings_json: string } | undefined;
  return row ? readStoredSettings(row.settings_json) : null;
}

/**
 * Any pinned revision of a profile, or null. The daemon's one read of a live run's settings:
 * the profile's current revision is for new launches only.
 */
export function residentProfileRevision(
  profileId: string,
  revision: number,
): ResidentProfileRevision | null {
  const row = openDb()
    .prepare(`SELECT settings_json FROM resident_profile_revisions WHERE profile_id = ? AND revision = ?`)
    .get(profileId, revision) as { settings_json: string } | undefined;
  return row ? parseSettings(row.settings_json) : null;
}

function insertRevision(
  d: DatabaseSync,
  profileId: string,
  revision: number,
  settings: ResidentProfileRevision | StoredResidentSettings,
  at: number,
): void {
  d.prepare(
    `INSERT INTO resident_profile_revisions (profile_id, revision, settings_json, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(profileId, revision, canonicalResidentJson(settings), at);
}

function liveNameOwner(d: DatabaseSync, normalizedName: string): string | null {
  const row = d
    .prepare(`SELECT id FROM resident_profiles WHERE normalized_name = ? AND archived_at IS NULL`)
    .get(normalizedName) as { id: string } | undefined;
  return row?.id ?? null;
}

export function createResidentProfile(input: {
  id: string;
  settings: ResidentProfileRevision;
  at: number;
}): ResidentProfile {
  const d = openDb();
  return inTransaction(d, () => {
    const name = input.settings.identity.name;
    const normalized = normalizeResidentName(name);
    if (liveNameOwner(d, normalized)) {
      throw new ResidentNameConflictError(`a resident named ${name} already exists`);
    }
    if (builtinNameOwner(d, normalized)) {
      throw new ResidentNameConflictError(`${name} is a built-in resident's name; choose another`);
    }
    if (liveOperatorProfileCount(d) >= RESIDENT_LIMITS.liveProfiles) {
      throw new ResidentProfileLimitError(
        `at most ${RESIDENT_LIMITS.liveProfiles} live resident profiles are allowed; archive one first`,
      );
    }
    d.prepare(
      `INSERT INTO resident_profiles (id, name, normalized_name, revision, archived_at, created_at, updated_at)
       VALUES (?, ?, ?, 1, NULL, ?, ?)`,
    ).run(input.id, name, normalized, input.at, input.at);
    insertRevision(d, input.id, 1, input.settings, input.at);
    const created = getResidentProfile(input.id);
    if (!created) throw new Error(`resident profile ${input.id} vanished during create`);
    return created;
  });
}

export type ResidentProfileWrite =
  | { status: "ok"; profile: ResidentProfile }
  | { status: "not_found" }
  | { status: "archived"; profile: ResidentProfile }
  | { status: "stale"; profile: ResidentProfile }
  /** A built-in ships with the app: no revision of it is the operator's to write. */
  | { status: "builtin"; profile: ResidentProfile };

/**
 * Write revision n+1, compare-and-set on the revision the editor read. The revision number is
 * read inside the transaction so two racing saves cannot both claim n+1.
 */
export function updateResidentProfile(input: {
  id: string;
  expectedRevision: number;
  settings: ResidentProfileRevision;
  at: number;
  /** An explicit schedule write can catch up a run after the preview was off. */
  applySavedSchedule?: boolean;
}): ResidentProfileWrite {
  const d = openDb();
  return inTransaction(d, () => {
    const current = getResidentProfile(input.id);
    if (!current) return { status: "not_found" };
    if (current.builtin) return { status: "builtin", profile: current };
    if (current.archivedAt !== null) return { status: "archived", profile: current };
    if (current.revision !== input.expectedRevision) return { status: "stale", profile: current };
    const name = input.settings.identity.name;
    const normalized = normalizeResidentName(name);
    const owner = liveNameOwner(d, normalized);
    if (owner && owner !== input.id) {
      throw new ResidentNameConflictError(`a resident named ${name} already exists`);
    }
    // Renaming INTO a built-in's name is refused; a profile that already held the name before
    // the built-in shipped keeps it, and shadows the built-in.
    if (normalized !== normalizeResidentName(current.name) && builtinNameOwner(d, normalized)) {
      throw new ResidentNameConflictError(`${name} is a built-in resident's name; choose another`);
    }
    const revision = current.revision + 1;
    // The request was validated against this build's schema; anything the stored revision holds
    // that this build does not know (a newer build's section or field) is carried forward.
    const settings = clearConflictingFallback(preserveUnknownResidentSettings(
      storedResidentSettings(input.id, current.revision),
      input.settings,
    ));
    // A carried field can invalidate the merged revision even when the request was valid.
    ResidentProfileRevisionSchema.parse(settings);
    insertRevision(d, input.id, revision, settings, input.at);
    d.prepare(
      `UPDATE resident_profiles SET name = ?, normalized_name = ?, revision = ?, updated_at = ?
        WHERE id = ?`,
    ).run(name, normalized, revision, input.at, input.id);
    const profile = getResidentProfile(input.id)!;
    if (input.applySavedSchedule || !sameLoopSchedule(current, profile)) applyLiveSchedule(d, profile);
    return { status: "ok", profile };
  });
}

/** Archive: hide from new launches, delete nothing. Idempotent on an archived row. */
export function archiveResidentProfile(input: {
  id: string;
  expectedRevision: number;
  at: number;
}): ResidentProfileWrite {
  const d = openDb();
  return inTransaction(d, () => {
    const current = getResidentProfile(input.id);
    if (!current) return { status: "not_found" };
    if (current.builtin) return { status: "builtin", profile: current };
    if (current.archivedAt !== null) return { status: "archived", profile: current };
    if (current.revision !== input.expectedRevision) return { status: "stale", profile: current };
    d.prepare(`UPDATE resident_profiles SET archived_at = ?, updated_at = ? WHERE id = ?`)
      .run(input.at, input.at, input.id);
    return { status: "ok", profile: getResidentProfile(input.id)! };
  });
}

/** One profile as a settings snapshot carries it. */
export interface RestoredResidentProfile {
  id: string;
  name: string;
  archivedAt: number | null;
  createdAt: number;
  /** As the snapshot stored it, unknown sections and fields included. */
  settings: StoredResidentSettings;
}

/**
 * Restore the resident catalog inside the settings restore's own transaction.
 *
 * - A profile this machine has never seen is inserted at revision 1.
 * - A profile whose settings changed gets a NEW revision rather than its stored number, so a
 *   run that pinned an existing revision keeps reading exactly what it launched with.
 * - A live profile the snapshot does not name is archived; nothing is deleted.
 *
 * Every live name is released first and re-applied per row, so a snapshot that swaps two
 * names does not collide with itself on the live-name index halfway through.
 */
export function restoreResidentProfilesInTransaction(
  rows: readonly RestoredResidentProfile[],
  at: number,
): void {
  const d = openDb();
  inTransaction(d, () => {
    // Built-ins are app data: a snapshot never carries them, so restore neither releases,
    // archives nor rewrites one.
    d.prepare(
      `UPDATE resident_profiles SET normalized_name = char(0) || 'restore:' || id
        WHERE archived_at IS NULL AND NOT (${builtinRow()})`,
    ).run();
    const keep = new Set(rows.map((row) => row.id));
    const live = d.prepare(`SELECT id, name, archived_at FROM resident_profiles`).all() as Array<{
      id: string;
      name: string;
      archived_at: number | null;
    }>;
    const archive = d.prepare(
      `UPDATE resident_profiles SET archived_at = ?, normalized_name = ?, updated_at = ? WHERE id = ?`,
    );
    for (const row of live) {
      if (keep.has(row.id) || row.archived_at !== null || isBuiltinResidentProfileId(row.id)) continue;
      archive.run(at, normalizeResidentName(row.name), at, row.id);
    }
    for (const row of rows) {
      // The preflight refuses a snapshot naming a built-in id; this is the write boundary's guard.
      if (isBuiltinResidentProfileId(row.id)) {
        throw new Error(`resident profile ${row.id} belongs to a built-in and cannot be restored`);
      }
      const current = getResidentProfile(row.id);
      const normalized = normalizeResidentName(row.name);
      if (!current) {
        d.prepare(
          `INSERT INTO resident_profiles (id, name, normalized_name, revision, archived_at, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?, ?)`,
        ).run(row.id, row.name, normalized, row.archivedAt, row.createdAt, at);
        insertRevision(d, row.id, 1, row.settings, at);
        continue;
      }
      // The snapshot's settings win; a key only the current revision holds (written by a build
      // newer than the snapshot) is carried forward rather than dropped.
      const currentStored = storedResidentSettings(row.id, current.revision);
      const settings = clearConflictingFallback(preserveUnknownResidentSettings(currentStored, row.settings));
      const sameSettings = canonicalResidentJson(currentStored) === canonicalResidentJson(settings);
      const unchanged = sameSettings && current.archivedAt === row.archivedAt && current.name === row.name;
      const revision = sameSettings ? current.revision : current.revision + 1;
      if (!sameSettings) insertRevision(d, row.id, revision, settings, at);
      d.prepare(
        `UPDATE resident_profiles
            SET name = ?, normalized_name = ?, revision = ?, archived_at = ?, updated_at = ?
          WHERE id = ?`,
      ).run(row.name, normalized, revision, row.archivedAt, unchanged ? current.updatedAt : at, row.id);
      if (!sameSettings && row.archivedAt === null) {
        const restored = getResidentProfile(row.id);
        if (restored && !sameLoopSchedule(current, restored)) applyLiveSchedule(d, restored);
      }
    }
    // The write boundary's own guard on the live bound, behind the restore preflight that
    // already refuses it: throwing here rolls back the whole restore transaction, every domain.
    const restoredLive = liveOperatorProfileCount(d);
    if (restoredLive > RESIDENT_LIMITS.liveProfiles) {
      throw new ResidentProfileLimitError(
        `restoring would leave ${restoredLive} live resident profiles; at most ${RESIDENT_LIMITS.liveProfiles} are allowed`,
      );
    }
  });
}

/**
 * Install this build's built-in residents, at daemon start and before the Registry loads its
 * catalog. A built-in not yet on this machine is inserted at revision 1. One whose current
 * revision differs from what this build ships gets the shipped settings as a NEW revision, so a
 * run that pinned the old one keeps reading exactly what it launched with. An unchanged one is
 * not touched. Returns the profiles it wrote.
 *
 * A row is never deleted: a built-in a later build stops shipping stays as it was, still
 * read-only, because runs and their history name its id.
 */
export function reconcileBuiltinResidentProfiles(
  builtins: readonly { id: string; settings: ResidentProfileRevision }[],
  at: number,
): ResidentProfile[] {
  const d = openDb();
  return inTransaction(d, () => {
    const written: ResidentProfile[] = [];
    for (const builtin of builtins) {
      if (!isBuiltinResidentProfileId(builtin.id)) {
        throw new Error(`built-in resident id ${builtin.id} must start with builtin:`);
      }
      const profile = writeBuiltinSettings(d, builtin.id, effectiveBuiltinSettings(builtin), at);
      if (profile) written.push(profile);
    }
    return written;
  });
}

/**
 * Merge saved overrides with shipped settings. Unusable overrides stay stored for repair.
 */
function effectiveBuiltinSettings(builtin: { id: string; settings: ResidentProfileRevision }): ResidentProfileRevision {
  const overrides = readResidentProfileOverrides(builtin.id);
  if (!overrides) return builtin.settings;
  const allowed = isSystemResident(builtin) ? overrides.overrides : residentLoopScheduleFields(overrides.overrides);
  const resolved = resolveStoredOverrides(builtin.settings, allowed, getResidentProfile(builtin.id));
  if (resolved.ok) return resolved.settings;
  console.error(`[residents] the overrides of ${builtin.id} no longer apply to this build's defaults (${resolved.error}); it runs its defaults until they are corrected or reset`);
  return builtin.settings;
}

// Older editors omitted the source mode when it matched the then-current default.
// Only a saved revision tells us whether a selection or inheritance edit was native
// or pinned. Preserve that context on upgrade and when an unrelated edit is saved.
function resolveStoredOverrides(
  defaults: ResidentProfileRevision,
  overrides: ResidentProfileOverrides,
  current: ResidentProfile | null,
) {
  const mcp = overrides.mcp;
  if (current && mcp && mcp.nativeSources === undefined && (mcp.selected !== undefined || mcp.inheritDefaults !== undefined)) {
    return resolveProfileOverrides(defaults, {
      ...overrides, mcp: { ...mcp, nativeSources: current.settings.mcp.nativeSources },
    });
  }
  return resolveProfileOverrides(defaults, overrides);
}

/**
 * Install or refresh one built-in's row with `settings`: revision 1 when new, a new revision when
 * they differ from the current one, nothing when they match. Returns the profile when it wrote.
 */
function writeBuiltinSettings(
  d: DatabaseSync,
  id: string,
  settings: ResidentProfileRevision,
  at: number,
): ResidentProfile | null {
  const name = settings.identity.name;
  const current = d
    .prepare(`SELECT revision, archived_at FROM resident_profiles WHERE id = ?`)
    .get(id) as { revision: number; archived_at: number | null } | undefined;
  if (!current) {
    d.prepare(
      `INSERT INTO resident_profiles (id, name, normalized_name, revision, archived_at, created_at, updated_at)
       VALUES (?, ?, ?, 1, NULL, ?, ?)`,
    ).run(id, name, builtinNormalizedName(id), at, at);
    insertRevision(d, id, 1, settings, at);
    return getResidentProfile(id)!;
  }
  const stored = storedResidentSettings(id, current.revision);
  // Same when the bytes match, or when they read back as exactly these settings: a field this
  // build added with a default the shipped copy states anyway (the loop's `enabled: true`) is
  // no change, so a running built-in is not told its profile changed.
  const shipped = canonicalResidentJson(settings);
  const parsed = stored === null ? null : ResidentProfileRevisionSchema.safeParse(stored);
  const same = canonicalResidentJson(stored) === shipped || (!!parsed?.success && canonicalResidentJson(parsed.data) === shipped);
  if (same && current.archived_at === null) return null;
  const revision = same ? current.revision : current.revision + 1;
  if (!same) insertRevision(d, id, revision, settings, at);
  d.prepare(
    `UPDATE resident_profiles
        SET name = ?, normalized_name = ?, revision = ?, archived_at = NULL, updated_at = ?
      WHERE id = ?`,
  ).run(name, builtinNormalizedName(id), revision, at, id);
  return getResidentProfile(id)!;
}

// ---- overrides on a system resident's shipped defaults (C5) ----

/** A built-in resident's stored overrides, or null when absent or unreadable. */
export interface StoredResidentProfileOverrides {
  overrides: ResidentProfileOverrides;
  revision: number;
  updatedAt: number;
}

export function readResidentProfileOverrides(profileId: string): StoredResidentProfileOverrides | null {
  const row = openDb()
    .prepare(`SELECT overrides_json, revision, updated_at FROM resident_profile_overrides WHERE profile_id = ?`)
    .get(profileId) as { overrides_json: string; revision: number; updated_at: number } | undefined;
  if (!row) return null;
  try {
    const parsed = ResidentProfileOverridesSchema.safeParse(JSON.parse(row.overrides_json));
    if (!parsed.success) return null;
    return { overrides: parsed.data, revision: row.revision, updatedAt: row.updated_at };
  } catch {
    return null;
  }
}

export type ResidentOverridesWrite =
  | { status: "ok"; profile: ResidentProfile; changed: boolean; appliedSchedule: boolean }
  | { status: "not_found" }
  | { status: "not_system"; profile: ResidentProfile }
  | { status: "stale"; profile: ResidentProfile }
  | { status: "invalid"; profile: ResidentProfile; error: string };

/** Save overrides and their effective profile revision in one compare-and-set transaction. */
export function writeResidentProfileOverrides(input: {
  id: string;
  expectedRevision: number;
  /** The stored overrides' revision the editor read (0 for none), compared when given. */
  expectedOverridesRevision?: number | undefined;
  defaults: ResidentProfileRevision;
  at: number;
  problem?: (settings: ResidentProfileRevision) => string | null;
} & ({ overrides: ResidentProfileOverrides | null; loopSchedule?: never }
   | { loopSchedule: ResidentLoopScheduleFields; overrides?: never })): ResidentOverridesWrite {
  const d = openDb();
  return inTransaction(d, () => {
    const current = getResidentProfile(input.id);
    if (!current || current.archivedAt !== null) return { status: "not_found" };
    const system = isSystemResident(current);
    if (!system && !(current.builtin && input.loopSchedule)) return { status: "not_system", profile: current };
    if (current.revision !== input.expectedRevision) return { status: "stale", profile: current };
    if (input.expectedOverridesRevision !== undefined) {
      const stored = d.prepare(`SELECT revision FROM resident_profile_overrides WHERE profile_id = ?`)
        .get(input.id) as { revision: number } | undefined;
      if ((stored?.revision ?? 0) !== input.expectedOverridesRevision) return { status: "stale", profile: current };
    }
    let overrides: ResidentProfileOverrides | null;
    let resolved: ReturnType<typeof resolveProfileOverrides>;
    if (input.loopSchedule) {
      resolved = resolveProfileOverrides(current.settings, residentLoopScheduleFields(input.loopSchedule));
      if (!resolved.ok) return { status: "invalid", profile: current, error: resolved.error };
      const stored = readResidentProfileOverrides(input.id)?.overrides ?? {};
      const edits = residentLoopScheduleFields(residentOverridesFromDraft(input.defaults, resolved.settings));
      overrides = compactProfileOverrides(system ? withResidentLoopSchedule(stored, edits) : edits);
    } else {
      overrides = input.overrides === null ? null : compactProfileOverrides(input.overrides);
      resolved = overrides === null ? { ok: true, settings: input.defaults } : resolveStoredOverrides(input.defaults, overrides, current);
    }
    if (!resolved.ok) return { status: "invalid", profile: current, error: resolved.error };
    const problem = overrides === null ? null : input.problem?.(resolved.settings) ?? null;
    if (problem) return { status: "invalid", profile: current, error: problem };
    if (overrides === null || Object.keys(overrides).length === 0) {
      d.prepare(`DELETE FROM resident_profile_overrides WHERE profile_id = ?`).run(input.id);
    } else {
      d.prepare(
        `INSERT INTO resident_profile_overrides (profile_id, overrides_json, revision, updated_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(profile_id) DO UPDATE SET overrides_json = excluded.overrides_json,
           revision = resident_profile_overrides.revision + 1, updated_at = excluded.updated_at`,
      ).run(input.id, canonicalResidentJson(overrides), input.at);
    }
    const written = writeBuiltinSettings(d, input.id, resolved.settings, input.at);
    const profile = written ?? current;
    const appliedSchedule = (input.loopSchedule !== undefined || !sameLoopSchedule(current, profile))
      && applyLiveSchedule(d, profile);
    return { status: "ok", profile, changed: written !== null, appliedSchedule };
  });
}

/** Run inside a transaction on the daemon's connection, joining one already open. */
export function inResidentTransaction<T>(fn: () => T): T {
  return inTransaction(openDb(), fn);
}

// ---- runs ----

const RUN_SELECT = `
  SELECT u.id, u.profile_id, u.profile_revision, u.task_id, u.launch_request_id, u.launch_input,
         u.launch_state, u.launch_error, u.persona_snapshot, u.run_instructions, u.shared_instructions, u.created_at,
         u.ended_at, u.workspace_dir, u.loop_state, u.iteration, u.last_seq, u.next_wake_at,
         u.consumed_generation, u.pause_reason, u.wake_reason, u.run_requested_at, u.control_authorized_at, u.control_surface,
         u.control_conversation_id, u.control_cwd, u.control_episode_id, u.execution_slot,
         u.fallback_reason, u.usage_exhausted_at, r.settings_json, s.settings_json AS schedule_settings_json
    FROM resident_runs u
    LEFT JOIN resident_profile_revisions r
      ON r.profile_id = u.profile_id AND r.revision = u.profile_revision
    LEFT JOIN resident_profile_revisions s
      ON s.profile_id = u.profile_id AND s.revision = u.schedule_revision`;

function sameLoopSchedule(before: ResidentProfile, after: ResidentProfile): boolean {
  return canonicalResidentJson(residentLoopScheduleFields(before.settings))
    === canonicalResidentJson(residentLoopScheduleFields(after.settings));
}

function applyLiveSchedule(d: DatabaseSync, profile: ResidentProfile): boolean {
  if (!featureEnabled(RESIDENT_LOOP_SETTINGS_FLAG_ID)) return false;
  const schedule = residentLoopScheduleFields(profile.settings);
  const comparable = canonicalResidentJson(schedule);
  const rows = d.prepare(`${RUN_SELECT} WHERE u.profile_id = ? AND u.ended_at IS NULL`)
    .all(profile.id) as unknown as RunRow[];
  const update = d.prepare("UPDATE resident_runs SET schedule_revision = ?, next_wake_at = ? WHERE id = ?");
  let applied = false;
  for (const row of rows) {
    const run = rowToRun(row)?.run;
    if (!run || canonicalResidentJson(residentLoopScheduleFields(run.settings)) === comparable) continue;
    update.run(profile.revision, residentWakeWithCadence(run, schedule.loop.delaySeconds), run.id);
    applied = true;
  }
  return applied;
}

/** Keep the same completion time for a default wake and the original deadline for explicit pacing. */
export function residentWakeWithCadence(run: ResidentRun, delaySeconds: number): number | null {
  return run.nextWakeAt !== null && run.wakeReason === null
    ? run.nextWakeAt + (delaySeconds - run.settings.loop.delaySeconds) * 1000
    : run.nextWakeAt;
}

/** Compare the pinned launch settings with the two scheduling fields applied to the live run. */
export function residentRunUsesProfileSettings(run: ResidentRun, profile: ResidentProfile): boolean {
  const pinned = residentProfileRevision(run.profileId, run.profileRevision);
  return !!pinned && canonicalResidentJson(withResidentLoopSchedule(pinned, residentLoopScheduleFields(run.settings)))
    === canonicalResidentJson(profile.settings);
}

export function residentRunsWithScheduleRevision(profileId: string, revision: number): string[] {
  const rows = openDb().prepare(`SELECT id FROM resident_runs
    WHERE profile_id = ? AND schedule_revision = ? AND ended_at IS NULL AND launch_state = 'launched'`)
    .all(profileId, revision) as Array<{ id: string }>;
  return rows.map(row => row.id);
}

/** A slot this build knows, or null: a run a newer build launched on a slot it added is unreadable. */
function readExecutionSlot(raw: string): ResidentExecutionSlot | null {
  return (RESIDENT_EXECUTION_SLOTS as readonly string[]).includes(raw) ? (raw as ResidentExecutionSlot) : null;
}

function readLaunchState(raw: string): ResidentLaunchState | null {
  return (RESIDENT_LAUNCH_STATES as readonly string[]).includes(raw)
    ? (raw as ResidentLaunchState)
    : null;
}

/** The snapshot, `null` for a run launched without a Persona, or undefined when unreadable. */
function parsePersona(raw: string): ResidentPersonaSnapshot | null | undefined {
  try {
    const parsed = ResidentPersonaSnapshotSchema.nullable().safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The run as this build can read it, plus its stored launch input, or null when unreadable. */
export interface StoredResidentRun {
  run: ResidentRun;
  /** The normalized input as stored. Compared only through `launchInputsMatch`. */
  launchInput: unknown;
  sharedInstructions: string;
}

function rowToRun(row: RunRow): StoredResidentRun | null {
  const launchState = readLaunchState(row.launch_state);
  const persona = parsePersona(row.persona_snapshot);
  const pinned = row.settings_json ? parseSettings(row.settings_json) : null;
  const executionSlot = readExecutionSlot(row.execution_slot);
  if (!launchState || persona === undefined || !pinned || !executionSlot) return null;
  // A fallback run reads its pinned revision as its fallback runs it, so every reader of
  // `settings.execution` - the launch, its MCP set, compaction, the summary - sees one harness.
  // A fallback run whose revision no longer names a fallback cannot be read as one.
  if (executionSlot === "fallback" && !pinned.execution.fallback) return null;
  const executionSettings = executionSlot === "fallback" ? residentFallbackSettings(pinned) : pinned;
  const liveSchedule = row.schedule_settings_json && parseSettings(row.schedule_settings_json);
  const settings = liveSchedule
    ? withResidentLoopSchedule(executionSettings, residentLoopScheduleFields(liveSchedule))
    : executionSettings;
  let launchInput: unknown = null;
  try {
    launchInput = JSON.parse(row.launch_input);
  } catch {
    launchInput = null;
  }
  return {
    run: {
      id: row.id,
      profileId: row.profile_id,
      profileRevision: row.profile_revision,
      taskId: row.task_id,
      launchRequestId: row.launch_request_id,
      workspaceDir: row.workspace_dir,
      launchState,
      launchError: row.launch_error,
      persona,
      runInstructions: row.run_instructions,
      settings,
      control: {
        authorizedAt: row.control_authorized_at,
        conversationId: row.control_conversation_id,
        cwd: row.control_cwd,
        episodeId: row.control_episode_id,
      },
      ...(row.control_authorized_at !== null ? { controlSurface: row.control_surface === "cli" ? ("cli" as const) : ("desktop" as const) } : {}),
      executionSlot,
      fallbackReason: executionSlot === "fallback" ? row.fallback_reason : null,
      ...(executionSlot === "primary" && row.fallback_reason ? { fallbackProblem: row.fallback_reason } : {}),
      usageExhaustedAt: row.usage_exhausted_at,
      createdAt: row.created_at,
      endedAt: row.ended_at,
      loopState: row.loop_state, iteration: row.iteration, lastSeq: row.last_seq,
      nextWakeAt: row.next_wake_at, consumedGeneration: row.consumed_generation,
      pauseReason: row.pause_reason, wakeReason: row.wake_reason, runRequestedAt: row.run_requested_at,
    },
    launchInput,
    sharedInstructions: row.shared_instructions,
  };
}

/**
 * The raw identity a replay compares against, read even when the rest of the row is not
 * readable by this build. A replay must be answerable from the row alone.
 */
export interface ResidentRunIdentity {
  id: string;
  profileId: string;
  taskId: string;
  launchState: string;
  launchError: string | null;
  launchInput: unknown;
  /** The repository exactly as the original request spelled it. */
  repoSpelling: string;
  /** The attached repositories exactly as the original request spelled them, in order. */
  extraRepoSpellings: string[];
}

/** A stored spelling list, or none when the column holds anything but an array of strings. */
function parseSpellings(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : [];
  } catch {
    return [];
  }
}

/** Replay and recovery follow the latest reservation. Only a new exhaustion
 * or availability check can advance past a legacy, failed or cancelled attempt, using its immutable id
 * so concurrent checks choose the same request. The original row stays intact. */
export function residentMoveAttempt(sourceId: string, target: ResidentExecutionSlot, allowRetry = false): string {
  const request = target === "fallback" ? residentFallbackRequestId : residentReturnRequestId;
  const base = request(sourceId);
  const last = openDb().prepare(`SELECT id, launch_request_id, launch_state, ended_at,
      json_extract(handoff, '$.settled') AS settled FROM resident_runs
    WHERE (launch_request_id = ? OR launch_request_id GLOB ?)
      AND json_extract(handoff, '$.sourceId') = ?
    ORDER BY rowid DESC LIMIT 1`).get(base, request(sourceId, "*"), sourceId);
  if (!last) {
    // Replay must still refuse the unverified base request. A new trigger
    // uses the legacy row only to choose a stable, distinct reservation key.
    if (!allowRetry) return base;
    const legacy = openDb().prepare("SELECT id FROM resident_runs WHERE launch_request_id = ? AND handoff IS NULL").get(base);
    return legacy ? request(sourceId, String(legacy.id)) : base;
  }
  // Ending a launched replacement before commit cancels that attempt. A
  // committed replacement can itself end later and must never be retried here.
  const cancelled = last.launch_state === "launched" && last.ended_at !== null && last.settled === null;
  if (allowRetry && (last.launch_state === "failed" || cancelled)) return request(sourceId, String(last.id));
  return String(last.launch_request_id);
}

export function residentRunIdentityByRequest(requestId: string): ResidentRunIdentity | null {
  const row = openDb()
    .prepare(
      `SELECT id, profile_id, task_id, launch_state, launch_error, launch_input, launch_repo_spelling,
              launch_extra_repo_spellings
         FROM resident_runs WHERE launch_request_id = ?`,
    )
    .get(requestId) as
    | {
        id: string;
        profile_id: string;
        task_id: string;
        launch_state: string;
        launch_error: string | null;
        launch_input: string;
        launch_repo_spelling: string;
        launch_extra_repo_spellings: string;
      }
    | undefined;
  if (!row) return null;
  let launchInput: unknown = null;
  try {
    launchInput = JSON.parse(row.launch_input);
  } catch {
    launchInput = null;
  }
  return {
    id: row.id,
    profileId: row.profile_id,
    taskId: row.task_id,
    launchState: row.launch_state,
    launchError: row.launch_error,
    launchInput,
    repoSpelling: row.launch_repo_spelling,
    extraRepoSpellings: parseSpellings(row.launch_extra_repo_spellings),
  };
}

export function getResidentRun(id: string): StoredResidentRun | null {
  const row = openDb().prepare(`${RUN_SELECT} WHERE u.id = ?`).get(id) as RunRow | undefined;
  return row ? rowToRun(row) : null;
}

export function residentRunForTask(taskId: string): StoredResidentRun | null {
  const row = openDb()
    .prepare(`${RUN_SELECT} WHERE u.task_id = ? ORDER BY u.created_at DESC LIMIT 1`)
    .get(taskId) as RunRow | undefined;
  return row ? rowToRun(row) : null;
}

/** Whether a task is a system resident's run (C1): what replaces its launch requirement with Copilot's tools. */
export function isSystemResidentTask(taskId: string): boolean {
  const run = residentRunForTask(taskId)?.run;
  return !!run && isSystemResident(run);
}

/** Runs still owed a launch outcome. */
export function listPendingResidentRuns(): StoredResidentRun[] {
  const rows = openDb()
    .prepare(`${RUN_SELECT} WHERE u.launch_state = 'pending' ORDER BY u.created_at`)
    .all() as unknown as RunRow[];
  return rows.flatMap((row) => rowToRun(row) ?? []);
}

/** Runs that have not ended, whatever their launch state. */
export function listOpenResidentRuns(): StoredResidentRun[] {
  const rows = openDb()
    .prepare(`${RUN_SELECT} WHERE u.ended_at IS NULL ORDER BY u.created_at`)
    .all() as unknown as RunRow[];
  return rows.flatMap((row) => rowToRun(row) ?? []);
}

/**
 * Every run `ResidentRecovery` may have to act on: the open ones, and an ended one whose old
 * session went away before anybody completed it (Restart on new profile, then a crash).
 */
export function listRecoverableResidentRuns(): StoredResidentRun[] {
  const rows = openDb()
    .prepare(`${RUN_SELECT} WHERE u.ended_at IS NULL OR (u.launch_state = 'launched' AND u.task_id IN (
      SELECT e.task_id FROM managed_episodes e JOIN tasks t ON t.id = e.task_id
       WHERE e.state = 'recoverable' AND e.refusal IS NULL AND e.disposition IS NULL
         AND t.kind = 'resident' AND t.status IN ('dispatching', 'running'))) ORDER BY u.created_at`)
    .all() as unknown as RunRow[];
  return rows.flatMap((row) => rowToRun(row) ?? []);
}

export interface ReserveResidentRunInput {
  workspaceDir?: string | null;
  id: string;
  profileId: string;
  profileRevision: number;
  taskId: string;
  launchRequestId: string;
  launchInput: ResidentLaunchInput;
  /** The repository exactly as the request spelled it, trimmed. */
  repoSpelling: string;
  /** The attached repositories exactly as the request spelled them, trimmed, in order. */
  extraRepoSpellings?: readonly string[];
  persona: ResidentPersonaSnapshot | null;
  runInstructions: string;
  sharedInstructions?: string;
  /** Which of the revision's executions it launches on; `primary` unless the fallback took over. */
  executionSlot?: ResidentExecutionSlot;
  /** Why it launches on its fallback; null on its primary. */
  fallbackReason?: string | null;
  /** When its primary reported its usage limit, for a fallback launched because of it. */
  usageExhaustedAt?: number | null;
  at: number;
  /**
   * A system resident's profile id, written to `system_live_slot` in the same insert, so SQLite
   * refuses a second open run of it. Null or absent for every other profile.
   */
  systemLiveSlot?: string | null;
  move?: ResidentMove;
}

/**
 * Reserve a run in one write, or report that another reservation already holds the request id.
 *
 * `ON CONFLICT DO NOTHING` against the unique request index: two concurrent launches with one
 * id both reach this line, exactly one inserts, and the other reads `reserved: false` instead
 * of a raw SQLite constraint error. The caller re-reads the winner and compares.
 */
export function reserveResidentRun(input: ReserveResidentRunInput):
  | { reserved: true }
  | { reserved: false; systemLive?: string; messageConflict?: string } {
  const move = input.move;
  if (!move) return insertResidentRun(input);
  // One owner across a crash. Read again after launch preparation so that a
  // late delivery is included and a superseded message cannot be resurrected.
  return inResidentTransaction(() => {
    if (residentRunIdentityByRequest(input.launchRequestId)) return { reserved: false };
    let held = returnedResidentMessage(move.sourceId);
    const changed = held && !sameMessageSource(held, move);
    const history = openDb().prepare("SELECT 1 FROM resident_runs WHERE id = ? AND retained_messages IS NOT NULL").get(move.sourceId);
    if (changed || history) {
      // An intervening delivery may already have moved the previous request
      // to history. That protects its text but does not verify the new source.
      if (!verifiedMessageSource(move.sourceId, move)) {
        return { reserved: false, messageConflict: "Verify the source conversation, directory and work episode before moving this resident." };
      }
      if (changed) {
        archiveResidentMessage(move.sourceId);
        held = null;
      }
    }
    if (move.message !== undefined && held?.message !== move.message) {
      return { reserved: false, messageConflict: "The resident message changed before replacement reservation." };
    }
    const result = insertResidentRun({ ...input, move: { ...move, message: held?.message } });
    if (result.reserved && held) {
      openDb().prepare("UPDATE resident_runs SET returned_message = NULL WHERE id = ?").run(move.sourceId);
    }
    return result;
  });
}

function insertResidentRun(input: ReserveResidentRunInput): { reserved: true } | { reserved: false; systemLive?: string } {
  let info;
  try {
    info = openDb()
    .prepare(
      `INSERT INTO resident_runs (
         id, profile_id, profile_revision, task_id, launch_request_id, launch_input,
         launch_repo_spelling, launch_extra_repo_spellings, launch_state, launch_error,
         persona_snapshot, run_instructions, shared_instructions, created_at, ended_at, workspace_dir, execution_slot, fallback_reason,
         usage_exhausted_at, system_live_slot, handoff, schedule_revision
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?,
         (SELECT schedule_revision FROM resident_runs WHERE id = ?))
       ON CONFLICT(launch_request_id) DO NOTHING`,
    )
    .run(
      input.id,
      input.profileId,
      input.profileRevision,
      input.taskId,
      input.launchRequestId,
      canonicalResidentJson(input.launchInput),
      input.repoSpelling,
      JSON.stringify(input.extraRepoSpellings ?? []),
      canonicalResidentJson(input.persona),
      input.runInstructions,
      input.sharedInstructions ?? "",
      input.at,
      input.workspaceDir ?? null,
      input.executionSlot ?? "primary",
      input.executionSlot === "fallback" ? input.fallbackReason ?? null : null,
      input.executionSlot === "fallback" ? input.usageExhaustedAt ?? null : null,
      input.systemLiveSlot ?? null,
      input.move ? JSON.stringify(input.move) : null,
      input.move?.sourceId ?? null,
    );
  } catch (error) {
    // The partial unique index on the slot: another run of this system resident is still open.
    // `ON CONFLICT(launch_request_id)` names only the request index, so this one throws.
    if (input.systemLiveSlot && error instanceof Error && /UNIQUE constraint failed: resident_runs\.system_live_slot/.test(error.message)) {
      return { reserved: false, systemLive: liveSystemResidentRunId(input.systemLiveSlot) ?? "" };
    }
    throw error;
  }
  return info.changes > 0 ? { reserved: true } : { reserved: false };
}

/** The open run holding a system resident's live slot, or null. */
export function liveSystemResidentRunId(profileId: string): string | null {
  const row = openDb()
    .prepare(`SELECT id FROM resident_runs WHERE system_live_slot = ?`)
    .get(profileId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** Pending -> launched, once. False when the run already settled. */
export function markResidentRunLaunched(id: string, endedAt: number | null, at = Date.now()): boolean {
  return inResidentTransaction(() => {
    const info = openDb().prepare(`UPDATE resident_runs SET launch_state = 'launched', launch_error = NULL,
      ended_at = ?, loop_state = CASE WHEN ? IS NULL THEN 'working' ELSE 'ended' END,
      system_live_slot = CASE WHEN ? IS NULL THEN system_live_slot ELSE NULL END
      WHERE id = ? AND launch_state = 'pending'`).run(endedAt, endedAt, endedAt, id);
    if (info.changes > 0) {
      adoptResidentLaunch(id, at, true);
      // Reconciliation can discover the launch and the task's end together.
      if (endedAt !== null) recoverEndedMoveMessages(id);
    }
    return info.changes > 0;
  });
}

/** Adoption never backfills a pending, failed or historical ended run. */
export function adoptResidentLaunch(id: string, at: number, justLaunched = false): void {
  inResidentTransaction(() => {
    const d = openDb();
    const changed = d.prepare(`UPDATE resident_runs SET iteration = 1, last_seq = 1
      WHERE id = ? AND launch_state = 'launched' AND iteration = 0 AND last_seq = 0
      AND (ended_at IS NULL OR ? = 1)`).run(id, Number(justLaunched));
    if (changed.changes) d.prepare(`INSERT INTO resident_iterations
      (run_id, seq, trigger, delivery, claimed_at, sent_at) VALUES (?, 1, 'launch', 'sent', ?, ?)`).run(id, at, at);
  });
}

/** Record failure and return the bound message before a crash or retry can
 * observe a failed reservation without the source's unanswered request. */
export function markResidentRunFailed(id: string, error: string, at: number): boolean {
  return inResidentTransaction(() => {
    const info = openDb().prepare(
      `UPDATE resident_runs SET launch_state = 'failed', launch_error = ?, ended_at = ?, loop_state = 'ended',
          handoff = json_remove(handoff, '$.opening'),
          system_live_slot = NULL
        WHERE id = ? AND launch_state = 'pending'`,
    ).run(error, at, id);
    if (info.changes) recoverEndedMoveMessages(id);
    return info.changes > 0;
  });
}

/** Return the latest unsettled attempt's bound text in the same transaction
 * as its end, regardless of who ended it or who owns the source pause.
 * Startup repairs older rows. A committed or superseded attempt cannot replay. */
export function recoverEndedMoveMessages(endedId?: string): void {
  inResidentTransaction(() => {
    const rows = openDb().prepare(`SELECT f.id, f.launch_request_id, f.execution_slot, s.id AS source_id
      FROM resident_runs f JOIN resident_runs s ON s.id = json_extract(f.handoff, '$.sourceId')
      WHERE f.launch_state IN ('failed', 'launched') AND f.ended_at IS NOT NULL
        AND json_extract(f.handoff, '$.message') IS NOT NULL AND json_extract(f.handoff, '$.settled') IS NULL
        AND s.launch_state = 'launched' AND s.ended_at IS NULL AND s.execution_slot <> f.execution_slot
        AND s.profile_id = f.profile_id AND s.profile_revision = f.profile_revision
        ${endedId === undefined ? "" : "AND f.id = ?"}`).all(...(endedId === undefined ? [] : [endedId]));
    for (const row of rows) {
      const slot = readExecutionSlot(String(row.execution_slot));
      const sourceId = String(row.source_id);
      if (slot && row.launch_request_id === residentMoveAttempt(sourceId, slot)) {
        returnMoveMessage(String(row.id), sourceId);
      }
    }
  });
}

/** Join the failure or cancellation transaction. Replay finds no message on the reservation. */
function returnMoveMessage(id: string, sourceId: string): void {
  inResidentTransaction(() => {
    const move = residentMove(id);
    if (move?.sourceId !== sourceId || move.settled || move.message === undefined) return;
    const d = openDb();
    // A newer request supersedes the reservation only in the same identity.
    // Otherwise archive the older binding without displacing the current
    // request or changing the operator's pause. The reservation is consumed
    // in this transaction so replay cannot append the same history twice.
    const held = ReturnedMessage.parse(move);
    const newer = returnedResidentMessage(sourceId);
    const saved = newer && !sameMessageSource(newer, held)
      ? d.prepare(`UPDATE resident_runs SET retained_messages = json_insert(
          COALESCE(retained_messages, '[]'), '$[#]', json(?))
          WHERE id = ? AND ended_at IS NULL AND launch_state = 'launched'`).run(JSON.stringify(held), sourceId)
      : d.prepare(`UPDATE resident_runs SET returned_message = COALESCE(returned_message, ?)
          WHERE id = ? AND ended_at IS NULL AND launch_state = 'launched'`).run(JSON.stringify(held), sourceId);
    if (!saved.changes) throw new Error("Resident no longer waiting for its message");
    d.prepare("UPDATE resident_runs SET handoff = json_remove(handoff, '$.message') WHERE id = ?").run(id);
  });
}

/** Stamp a launched run's end, once. */
export function endResidentRun(id: string, at: number): boolean {
  return inResidentTransaction(() => {
    const d = openDb();
    const info = d.prepare(`UPDATE resident_runs SET returned_message = NULL, ended_at = ?, loop_state = 'ended', next_wake_at = NULL,
      handoff = json_remove(handoff, '$.opening'),
      wake_request_delay_s = NULL, wake_request_reason = NULL, wake_request_generation = NULL, system_live_slot = NULL
      WHERE id = ? AND ended_at IS NULL AND launch_state = 'launched'`).run(at, id);
    if (info.changes) {
      recoverEndedMoveMessages(id);
      recoverEndedResidentTurns(id);
      d.prepare("DELETE FROM resident_pacing_calls WHERE run_id = ?").run(id);
      d.prepare("DELETE FROM resident_iterations WHERE run_id = ? AND delivery = 'unconfirmed'").run(id);
    }
    return info.changes > 0;
  });
}

// Only the daemon writes this link. A client-chosen request id never proves succession.
export const RESIDENT_OPENING_PREFIX = "resident-opening:";
export const RESIDENT_REQUEST_PREFIX = "resident-request:";

export function residentTurnBinding(turnId: string) {
  if (turnId.startsWith(RESIDENT_OPENING_PREFIX)) return { id: turnId.slice(RESIDENT_OPENING_PREFIX.length), request: false };
  if (turnId.startsWith(RESIDENT_REQUEST_PREFIX)) return { id: turnId.slice(RESIDENT_REQUEST_PREFIX.length), request: true };
  return null;
}

const MoveSchema = z.object({
  opening: z.string().optional(),
  retainedOpening: z.string().optional(),
  sourceId: z.string(),
  sessionId: z.string(),
  sourceEpisode: z.string().nullable(),
  scope: z.enum(["read", "control"]).nullable(),
  grantId: z.string().nullable().optional(),
  conversation: z.string().nullable(),
  cwd: z.string().nullable(),
  message: z.string().optional(),
  revoked: z.boolean().optional(),
  settled: z.boolean().optional(),
  queued: z.boolean().optional(),
  retained: z.boolean().optional(),
  superseded: z.boolean().optional(),
  targetSession: z.string().optional(),
  identity: z.object({ conversationId: z.string(), cwd: z.string(), episodeId: z.string() }).optional(),
});
export type ResidentMove = z.infer<typeof MoveSchema>;

const ReturnedMessage = MoveSchema.pick({ sessionId: true, sourceEpisode: true, conversation: true, cwd: true, message: true }).required().extend({ turnId: z.string().optional() });

/** The claim owns this association until confirmed, discarded or claimed again. */
export function bindExhaustedTurn(sourceId: string, source: Omit<z.infer<typeof ReturnedMessage>, "message">,
  turn: { id: string; revision: number }): boolean {
  return !!openDb().prepare(`UPDATE pending_turns SET resident_exhaustion = ?
    WHERE id = ? AND revision = ? AND state = 'sending' AND note_key = ?
      AND (operator_session_id IS NULL OR operator_session_id = ?)
      AND (operator_run_id IS NULL OR operator_run_id = ?) AND resident_exhaustion IS NULL`)
    .run(JSON.stringify({ ...source, sourceId, turnId: turn.id }), turn.id, turn.revision,
      source.conversation, source.sessionId, sourceId).changes;
}

/** The slot disambiguates fallback_reason. Never overwrite why a replacement
 * launched, or publish a late refusal against an already superseded run. */
export function setResidentFallbackProblem(id: string, problem: string | null): boolean {
  return !!openDb().prepare(`UPDATE resident_runs SET fallback_reason = ?
    WHERE id = ? AND execution_slot = 'primary' AND launch_state = 'launched'
      AND ended_at IS NULL AND fallback_reason IS NOT ?`).run(problem, id, problem).changes;
}

/** Keep the exhausted turn on its original run until a reservation takes ownership. */
export function holdResidentMessage(id: string, held: z.infer<typeof ReturnedMessage>): void {
  openDb().prepare(`UPDATE resident_runs SET returned_message = ?
    WHERE id = ? AND launch_state = 'launched' AND ended_at IS NULL`)
    .run(JSON.stringify(ReturnedMessage.parse(held)), id);
}

export function returnedResidentMessage(id: string) {
  const raw = openDb().prepare("SELECT returned_message FROM resident_runs WHERE id = ?").get(id)?.returned_message;
  return typeof raw === "string" ? ReturnedMessage.parse(JSON.parse(raw)) : null;
}

/** An archived confirmation must not count as new input on the current episode. */
export function retainedResidentTurn(id: string, turnId: string): boolean {
  return !!openDb().prepare(`SELECT 1 FROM resident_runs r, json_each(r.retained_messages) m
    WHERE r.id = ? AND json_extract(m.value, '$.turnId') = ? LIMIT 1`).get(id, turnId);
}

type MessageSource = Pick<ResidentMove, "sessionId" | "sourceEpisode" | "conversation" | "cwd">;

function sameMessageSource(a: MessageSource, b: MessageSource): boolean {
  return a.sessionId === b.sessionId && a.sourceEpisode === b.sourceEpisode
    && a.conversation === b.conversation && a.cwd === b.cwd;
}

function verifiedMessageSource(id: string, source: MessageSource): boolean {
  if (!source.sourceEpisode || !source.conversation || !source.cwd) return false;
  return !!openDb().prepare(`SELECT 1 FROM resident_runs r JOIN tasks t ON t.id = r.task_id
    JOIN session_work_episodes e ON e.session_id = t.session_id
    JOIN sdk_sessions s ON s.id = e.session_id AND s.task_id = t.id
    WHERE r.id = ? AND r.ended_at IS NULL AND e.session_id = ? AND e.awaiting_agent_rebind = 0
      AND e.episode_id = ? AND e.agent_session_id = s.agent_session_id AND s.agent_session_id = ? AND s.cwd = ?`)
    .get(id, source.sessionId, source.sourceEpisode, source.conversation, source.cwd);
}

/** Preserve the complete original binding without making it deliverable. */
function archiveResidentMessage(id: string): void {
  openDb().prepare(`UPDATE resident_runs SET
      retained_messages = json_insert(COALESCE(retained_messages, '[]'), '$[#]', json(returned_message)),
      returned_message = NULL
    WHERE id = ? AND ended_at IS NULL AND returned_message IS NOT NULL`).run(id);
}

/** Only an answer or newer input in the same identity supersedes the held request. */
export function retireResidentMessage(id: string, reason: "human" | "answer", source: MessageSource): void {
  inResidentTransaction(() => {
    const d = openDb();
    const { sessionId } = source;
    const held = returnedResidentMessage(id);
    if (held) {
      if (sameMessageSource(held, source) && verifiedMessageSource(id, source)) {
        d.prepare("UPDATE resident_runs SET returned_message = NULL WHERE id = ?").run(id);
      } else {
        archiveResidentMessage(id);
      }
    }
    if (reason === "human") supersedeResidentHandoff(d, id, sessionId);
    d.prepare(`UPDATE resident_runs SET handoff = json_remove(handoff, '$.message')
      WHERE launch_request_id IN (?, ?) AND json_extract(handoff, '$.sourceId') = ?
        AND json_extract(handoff, '$.settled') IS NULL AND json_extract(handoff, '$.message') IS NOT NULL
        AND json_extract(handoff, '$.sessionId') = ? AND json_extract(handoff, '$.sourceEpisode') IS ?
        AND json_extract(handoff, '$.conversation') IS ? AND json_extract(handoff, '$.cwd') IS ?`)
      .run(residentMoveAttempt(id, "fallback"), residentMoveAttempt(id, "primary"), id,
        sessionId, source.sourceEpisode, source.conversation, source.cwd);
  });
}

export function residentMove(id: string): ResidentMove | null {
  const raw = openDb().prepare("SELECT handoff FROM resident_runs WHERE id = ?").get(id)?.handoff;
  return typeof raw === "string" ? MoveSchema.parse(JSON.parse(raw)) : null;
}

/** Reconcile a settled message before recovery, retry or return. A confirmed
 * identity change makes the text historical. A missing binding is still pending. */
export function reconcileMoveMessage(id: string, session: Session | undefined): ResidentMove | null {
  const move = residentMove(id);
  if (!move?.settled || !move.message || move.retained || !move.identity || !move.targetSession) return move;
  const d = openDb();
  const bound = d.prepare(`SELECT t.session_id, t.id AS task_id, e.episode_id, s.agent_session_id, s.cwd
    FROM resident_runs r JOIN tasks t ON t.id = r.task_id
    LEFT JOIN session_work_episodes e ON e.session_id = t.session_id AND e.awaiting_agent_rebind = 0
    LEFT JOIN sdk_sessions s ON s.id = t.session_id AND s.task_id = t.id
    WHERE r.id = ? AND r.ended_at IS NULL`).get(id);
  if (!bound?.session_id) return move;
  const rebound = bound.session_id !== move.targetSession;
  if (!rebound && !bound.episode_id) return move;
  const live = session?.id === move.targetSession && session.task?.id === bound.task_id ? session : undefined;
  const { episodeId, conversationId, cwd } = move.identity;
  if (rebound || bound.episode_id !== episodeId
    || [live?.agentSessionId, bound.agent_session_id].some(value => value && value !== conversationId)
    || [live?.cwd, bound.cwd].some(value => value && value !== cwd)) {
    d.prepare("UPDATE resident_runs SET handoff = json_set(handoff, '$.retained', json('true')) WHERE id = ?").run(id);
    console.error(`[residents] retained run ${id}'s unanswered message because its destination identity changed`);
    return { ...move, retained: true };
  }
  // Recover a queue acceptance that preceded binding on an earlier daemon.
  if (d.prepare("SELECT 1 FROM pending_turns WHERE operator_run_id = ? AND operator_session_id = ? LIMIT 1")
    .get(id, move.targetSession)) {
    supersedeResidentHandoff(d, id, move.targetSession);
    return residentMove(id);
  }
  return move;
}

/** Only an actual captured grant delays turn one. Never infer it from profile settings. */
export function residentOpeningForTask(taskId: string | null, sessionId: string, restoring = false) {
  if (!taskId) return undefined;
  const row = openDb().prepare(`SELECT id FROM resident_runs WHERE task_id = ? AND ended_at IS NULL
    AND json_extract(handoff, '$.scope') IS NOT NULL AND (
      json_extract(handoff, '$.settled') IS NULL OR EXISTS (
        SELECT 1 FROM pending_turns WHERE id = ? || resident_runs.id))`).get(taskId, RESIDENT_OPENING_PREFIX);
  const runId = row?.id;
  if (typeof runId !== "string") return undefined;
  // A restore already has the original rendered prompt. Never replace it with
  // a resume-time standing instruction or routing fallback.
  if (restoring) return () => {};
  return (prompt: string) => {
    if (!prompt.trim() || !openDb().prepare(`UPDATE resident_runs SET handoff =
        json_set(handoff, '$.opening', ?, '$.targetSession', ?)
      WHERE id = ? AND launch_state = 'pending' AND ended_at IS NULL
        AND json_extract(handoff, '$.opening') IS NULL AND json_extract(handoff, '$.settled') IS NULL`)
      .run(prompt, sessionId, runId).changes) throw new Error("Cannot reserve the resident opening turn for takeover.");
  };
}

/** A restart can miss the conversation-key change. Find the run's queued
 * turns even when no live session owns the old outbox. Never deliver them
 * from this lookup. */
export function detachedResidentTurn(taskId: string, conversation: string) {
  const row = openDb().prepare(`SELECT p.id, p.note_key, p.revision
    FROM resident_runs r JOIN pending_turns p ON p.id IN (? || r.id, ? || r.id)
    WHERE r.task_id = ? AND r.ended_at IS NULL AND p.state = 'queued'
      AND p.note_key <> ? AND json_extract(r.handoff, '$.settled') = 1
      AND json_extract(r.handoff, '$.identity.conversationId') <> ?
    LIMIT 1`).get(RESIDENT_OPENING_PREFIX, RESIDENT_REQUEST_PREFIX, taskId, conversation, conversation);
  return row && { id: String(row.id), noteKey: String(row.note_key), revision: Number(row.revision) };
}

/** End both queued handoff turns with the residency. On startup, also
 * reconcile rows left by older daemons, even without a live session. */
export function recoverEndedResidentTurns(runId?: string): void {
  inResidentTransaction(() => {
    const rows = openDb().prepare(`SELECT id, revision, note_key FROM pending_turns
      WHERE state = 'queued' AND ${runId === undefined ? "(id GLOB ? OR id GLOB ?)" : "id IN (?, ?)"}`)
      .all(RESIDENT_OPENING_PREFIX + (runId ?? "*"), RESIDENT_REQUEST_PREFIX + (runId ?? "*"));
    for (const row of rows) {
      retainStaleResidentTurn(String(row.id), Number(row.revision), String(row.note_key));
    }
  });
}

/** Keep a stale handoff turn with its original identity, never in the new workspace's
 * delivery path. An in-flight or uncertain row still belongs to the outbox. */
export function retainStaleResidentTurn(turnId: string, revision: number, key: string, live?: Pick<Session, "id" | "agentSessionId" | "cwd">): boolean {
  const binding = residentTurnBinding(turnId);
  if (!binding) return false;
  const { id, request } = binding;
  return inResidentTransaction(() => {
    const d = openDb();
    const row = d.prepare(`DELETE FROM pending_turns
      WHERE id = ? AND revision = ? AND note_key = ? AND state = 'queued'
        AND EXISTS (SELECT 1 FROM resident_runs r LEFT JOIN tasks t ON t.id = r.task_id
          LEFT JOIN session_work_episodes e ON e.session_id = t.session_id
          LEFT JOIN sdk_sessions s ON s.id = e.session_id AND s.task_id = t.id AND s.agent_session_id = e.agent_session_id
          WHERE r.id = ? AND json_extract(r.handoff, '$.settled') = 1
            AND (? = 0 OR (json_extract(r.handoff, '$.queued') = 1 AND json_extract(r.handoff, '$.message') IS NULL))
            AND json_extract(r.handoff, '$.targetSession') <> ''
            AND (r.ended_at IS NOT NULL OR (
              t.session_id = ? AND e.agent_session_id = ? AND e.awaiting_agent_rebind = 0
              AND CASE WHEN e.agent_session_id <> json_extract(r.handoff, '$.identity.conversationId')
                THEN s.id IS NOT NULL
                ELSE e.agent_session_id = pending_turns.note_key AND (
                  t.session_id <> json_extract(r.handoff, '$.targetSession')
                  OR e.episode_id <> json_extract(r.handoff, '$.identity.episodeId')
                  OR (s.cwd = ? AND s.cwd <> '' AND s.cwd <> json_extract(r.handoff, '$.identity.cwd')))
              END)))
      RETURNING text`).get(turnId, revision, key, id, Number(request), live?.id ?? null, live?.agentSessionId || null, live?.cwd ?? null);
    if (!row) return false;
    if (request) {
      d.prepare(`UPDATE resident_runs SET handoff = json_set(json_remove(handoff, '$.queued'),
        '$.message', ?, '$.retained', json('true')) WHERE id = ?`).run(String(row.text), id);
    } else {
      d.prepare("UPDATE resident_runs SET handoff = json_set(handoff, '$.retainedOpening', ?) WHERE id = ?")
        .run(String(row.text), id);
    }
    return true;
  });
}

export function residentOpeningHeld(taskId: string): boolean {
  return !!openDb().prepare(`SELECT 1 FROM resident_runs WHERE task_id = ? AND ended_at IS NULL
    AND json_extract(handoff, '$.opening') IS NOT NULL AND json_extract(handoff, '$.settled') IS NULL`).get(taskId);
}

export function bindMoveSession(id: string, sessionId: string): void {
  openDb().prepare(`UPDATE resident_runs SET handoff = json_set(handoff, '$.targetSession', ?)
    WHERE id = ? AND launch_state = 'pending' AND handoff IS NOT NULL
      AND json_extract(handoff, '$.targetSession') IS NULL`).run(sessionId, id);
}

export function bindMoveIdentity(id: string, identity: ResidentRunControlIdentity): void {
  openDb().prepare(`UPDATE resident_runs SET handoff = json_set(handoff, '$.identity', json(?))
    WHERE id = ? AND handoff IS NOT NULL AND json_extract(handoff,'$.identity') IS NULL`).run(JSON.stringify(identity), id);
}

export function revokeMove(id: string): void {
  openDb().prepare(`UPDATE resident_runs SET handoff = json_set(handoff, '$.revoked', json('true'))
    WHERE handoff IS NOT NULL AND (id = ? OR json_extract(handoff, '$.sourceId') = ?)`).run(id, id);
}

export function holdLateMoveMessage(id: string, message: string): boolean {
  return !!openDb().prepare(`UPDATE resident_runs SET handoff = json_set(handoff, '$.message', ?)
    WHERE id = ? AND ended_at IS NULL AND handoff IS NOT NULL AND json_extract(handoff, '$.message') IS NULL
      AND json_extract(handoff, '$.queued') IS NULL AND json_extract(handoff, '$.superseded') IS NULL`).run(message, id).changes;
}

/** Join the durable outbox insert. A rollback leaves the message available for startup. */
export function consumeMoveMessage(id: string, message: string): void {
  const result = openDb().prepare(`UPDATE resident_runs SET handoff = json_set(json_remove(handoff, '$.message'), '$.queued', json('true'))
    WHERE id = ? AND ended_at IS NULL AND json_extract(handoff, '$.message') = ?
      AND json_extract(handoff, '$.settled') = 1 AND json_extract(handoff, '$.superseded') IS NULL
      AND json_extract(handoff, '$.retained') IS NULL
      AND EXISTS (SELECT 1 FROM session_work_episodes e JOIN sdk_sessions s ON s.id = e.session_id
        JOIN tasks t ON t.id = s.task_id AND t.session_id = s.id
        WHERE s.id = json_extract(resident_runs.handoff, '$.targetSession') AND s.task_id = resident_runs.task_id
          AND s.agent_session_id = json_extract(resident_runs.handoff, '$.identity.conversationId')
          AND s.cwd = json_extract(resident_runs.handoff, '$.identity.cwd')
          AND e.awaiting_agent_rebind = 0 AND e.episode_id = json_extract(resident_runs.handoff, '$.identity.episodeId'))`).run(id, message);
  if (!result.changes) throw new Error("Resident handoff message or destination episode changed");
}

/** Runs in the same SQLite transaction as completion and the session closure obligation. */
export function commitResidentMove(source: ResidentRun, target: ResidentRun, identity: ResidentRunControlIdentity | null): void {
  const d = openDb();
  // Reservation atomically clears the source's saved request. Anything
  // saved there since is newer, including a turn delivered before it
  // exhausted (only an outstanding outbox claim supplies a turnId).
  const late = returnedResidentMessage(source.id);
  if (late) {
    const move = residentMove(target.id);
    if (!move || move.sourceId !== source.id || !sameMessageSource(late, move)) {
      throw new Error("Exhausted turn belongs to a different source identity");
    }
    // Input on the destination still takes precedence at settlement below.
    d.prepare("UPDATE resident_runs SET handoff = json_set(handoff, '$.message', ?) WHERE id = ?")
      .run(late.message, target.id);
    d.prepare("UPDATE resident_runs SET returned_message = NULL WHERE id = ?").run(source.id);
  }
  const result = d.prepare(`UPDATE resident_runs SET handoff = json_set(
      CASE WHEN json_extract(handoff, '$.superseded') = 1 THEN json_remove(handoff, '$.message') ELSE handoff END,
      '$.settled', json('true'))
    WHERE id = ? AND launch_state = 'launched' AND ended_at IS NULL AND json_extract(handoff, '$.sourceId') = ?
    AND json_extract(handoff, '$.settled') IS NULL`).run(target.id, source.id);
  if (!result.changes) throw new Error("The resident move is no longer pending");
  if (identity) {
    const copied = d.prepare(`UPDATE resident_runs SET control_authorized_at = ?, control_surface = ?
      WHERE id = ? AND control_authorized_at IS NULL AND json_extract(handoff, '$.revoked') IS NULL`)
      .run(source.control.authorizedAt, source.controlSurface ?? "desktop", target.id);
    if (!copied.changes || !recordResidentRunControlGrant(target.id, identity)) throw new Error("Resident grant changed during handoff");
  }
  if (isSystemResident(source)) {
    if (!d.prepare("UPDATE resident_runs SET system_live_slot = NULL WHERE id = ? AND system_live_slot = ?")
      .run(source.id, source.profileId).changes) throw new Error("System resident changed during handoff");
    d.prepare("UPDATE resident_runs SET system_live_slot = ? WHERE id = ?").run(source.profileId, target.id);
  }
  // Queue the opener exactly once in the completion transaction, ahead of any
  // operator input waiting on this new conversation. Publication wakes the
  // outbox after the verified live grant is installed.
  const held = residentMove(target.id);
  if (held?.opening) {
    if (!held.identity || !held.targetSession) throw new Error("Missing opening turn destination");
    const key = held.identity.conversationId;
    const now = Date.now();
    d.prepare(`INSERT INTO pending_turns (id, note_key, seq, text, state, revision, created_at, updated_at, delivery_mode)
      SELECT ?, ?, COALESCE(MIN(seq), 1) - 1, ?, 'queued', 0, ?, ?, 'after-turn' FROM pending_turns WHERE note_key = ?`)
      .run(RESIDENT_OPENING_PREFIX + target.id, key, held.opening, now, now, key);
    d.prepare("UPDATE resident_runs SET handoff = json_remove(handoff, '$.opening') WHERE id = ?").run(target.id);
  }
  clearResidentRunControl(source.id);
}

// ---- the session-control grant a Launch click gave a run ----

/**
 * Record that the daemon consumed this run's desktop Launch click. Once per run, and only while it
 * is still pending: the click is consumed between the reservation and the task.
 */
export function recordResidentRunControlAuthorized(id: string, at: number, surface: ResidentControlSurface = "desktop"): boolean {
  const info = openDb()
    .prepare(
      `UPDATE resident_runs SET control_authorized_at = ?, control_surface = ?
        WHERE id = ? AND launch_state = 'pending' AND control_authorized_at IS NULL`,
    )
    .run(at, surface, id);
  return info.changes > 0;
}

/** The grant's identity as the Registry applied it, minus the process id a restart changes. */
export interface ResidentRunControlIdentity {
  conversationId: string;
  cwd: string;
  episodeId: string;
}

/**
 * Record the identity the grant was applied to. Only on a run whose click was consumed: nothing
 * else can turn a run into one that is regranted after a restart.
 */
export function recordResidentRunControlGrant(id: string, identity: ResidentRunControlIdentity): boolean {
  const info = openDb()
    .prepare(
      `UPDATE resident_runs
          SET control_conversation_id = ?, control_cwd = ?, control_episode_id = ?
        WHERE id = ? AND control_authorized_at IS NOT NULL`,
    )
    .run(identity.conversationId, identity.cwd, identity.episodeId, id);
  return info.changes > 0;
}

/** Forget a run's grant: it is never applied again, by this process or after a restart. */
export function clearResidentRunControl(id: string): boolean {
  const info = openDb()
    .prepare(
      `UPDATE resident_runs
          SET control_authorized_at = NULL, control_conversation_id = NULL, control_cwd = NULL,
              control_episode_id = NULL, control_surface = NULL
        WHERE id = ? AND (control_authorized_at IS NOT NULL OR control_conversation_id IS NOT NULL
          OR control_cwd IS NOT NULL OR control_episode_id IS NOT NULL)`,
    )
    .run(id);
  return info.changes > 0;
}

/**
 * The store's read surface later phases rely on. `ResidentStore.revision` is THE read of a
 * live run's settings: a run reads only the revision it pinned, never the profile's current
 * one, which is for new launches and for flagging "profile changed since launch".
 */
export const ResidentStore = {
  revision: residentProfileRevision,
  profile: getResidentProfile,
  run: getResidentRun,
  runForTask: residentRunForTask,
} as const;

/** Durable cleanup obligations, independent of whether the task is still on the board. */
export function endedResidentWorkspaces(): Array<{ id: string; taskId: string; workspaceDir: string }> {
  return openDb().prepare(`SELECT id, task_id AS taskId, workspace_dir AS workspaceDir
    FROM resident_runs WHERE ended_at IS NOT NULL AND workspace_dir IS NOT NULL`).all() as unknown as Array<{ id: string; taskId: string; workspaceDir: string }>;
}

export function clearResidentWorkspace(id: string): void {
  openDb().prepare("UPDATE resident_runs SET workspace_dir = NULL WHERE id = ? AND ended_at IS NOT NULL").run(id);
}

export function residentProfileTasks(profileId: string): Array<{ taskId: string; open: boolean }> {
  return (openDb().prepare("SELECT task_id, ended_at FROM resident_runs WHERE profile_id = ?").all(profileId) as Array<{ task_id: string; ended_at: number | null }>)
    .map((row) => ({ taskId: row.task_id, open: row.ended_at === null }));
}
