import { randomUUID } from "node:crypto";
import { ADVISOR_CHOICES, AGENT_TYPES, THINKING_LEVELS, PERMISSION_MODES } from "@shared/types.ts";
import type { AdvisorChoice, AgentType, PermissionMode, ThinkingLevel } from "@shared/types.ts";
// The same helper the schedule store narrows its five persisted enums with, and for the
// same doctrine: a stored value this build has never heard of reads as `null`, never as the
// nearest thing we do know.
import { readPersistedEnum } from "@shared/schedules.ts";
import type { StateOwnership } from "../state-ownership.ts";
import type { processBirth } from "../util/process-birth.ts";
import { inTransaction, openDb } from "../db.ts";
import { z } from "zod";

const ProcessLifetime = z.object({
  pid: z.number().int().positive(), startMs: z.number().positive().finite(),
  // Legacy rows remain usable for recovery, but cannot authorize updater signals.
  darwinIdentity: z.string().min(1).optional(),
});
export type SdkProcessLifetime = z.infer<typeof ProcessLifetime>;

/** Captured while the owned driver is observable, never inferred from its final status. */
export function getSdkSessionProcess(id: string): SdkProcessLifetime | null {
  const row = openDb().prepare("SELECT recovery_process_json FROM sdk_sessions WHERE id = ?").get(id);
  try {
    const parsed = ProcessLifetime.safeParse(JSON.parse(String(row?.recovery_process_json)));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export function recordSdkSessionProcess(id: string, lifetime: SdkProcessLifetime | null): void {
  openDb().prepare("UPDATE sdk_sessions SET recovery_process_json = ? WHERE id = ?")
    .run(lifetime ? JSON.stringify(ProcessLifetime.parse(lifetime)) : null, id);
}

/**
 * Durable rows for embedded (SDK-runtime) sessions.
 *
 * Mechanism only - no policy, no Registry emit, no launching. The split is the one
 * `schedules/store.ts` documents: an SSE emission cannot be rolled back, so the thing that
 * can still fail must not be the thing that announced itself. `SdkSupervisor` sequences
 * these calls and announces afterwards.
 *
 * Runs on the connection `openDb()` already owns. It opens no second handle: the daemon is
 * the only writer of this database and one file with two handles is how that stops being
 * true.
 */

/**
 * What has become of an embedded session.
 *
 * APPEND-ONLY. These strings are persisted in `sdk_sessions.status`, so renaming one does
 * not migrate the rows written under the old spelling - it makes them unreadable, and an
 * unreadable status is a session the restore sweep cannot reason about (see
 * `readSdkStatus`).
 *
 *  - `starting`: launched, no `bound` event yet.
 *  - `running`: bound and driving.
 *  - `exited`: the driver ended, for any reason it reported.
 *  - `failed`: we could not keep it - a launch that threw, or a resume nothing could honour.
 *  - `suspended`: WE ended it, because the daemon was going down. The distinction from
 *    `exited` is the whole of resume-on-restart: an embedded session's subprocess is our
 *    child, so a restart necessarily stops it, and a shutdown that recorded that as
 *    `exited` would make every clean restart indistinguishable from an agent that finished
 *    - reclaiming worktrees out from under work that was merely interrupted.
 *  - `hibernated`: the operator stopped it to free its memory and will resume it by hand.
 */
export const SDK_SESSION_STATUSES = [
  "starting",
  "running",
  "exited",
  "failed",
  "suspended",
  // The operator hibernated its task: stopped on purpose, its conversation kept, and resumed
  // only by the operator's Resume (`SdkSupervisor.wake`). Deliberately NOT live, so neither a
  // restart nor a sweep relaunches it on its own.
  "hibernated",
] as const;
export type SdkSessionStatus = (typeof SDK_SESSION_STATUSES)[number];

/**
 * The statuses a restart has to deal with: a session that was alive when we last looked.
 *
 * `suspended` is here for the reason it exists at all - we stopped it on the way down and
 * promised to pick it back up. `starting` and `running` are the crash cases, where nobody
 * got to write anything and the row is the last thing that was true.
 */
const LIVE_STATUSES: readonly SdkSessionStatus[] = ["starting", "running", "suspended"];

/**
 * One persisted embedded session.
 *
 * Every field that could carry a value written by a NEWER build is `T | null`, so a caller
 * cannot reach a policy without saying what it does when there isn't one - the shape the
 * schedule store argues for at length. A row whose `status` is unreadable still LOADS
 * (a session nobody can see is one nobody can clean up) and reports `status: null`.
 */
export interface SdkSessionRow {
  residentCompactionTokenLimit?: number;
  /** What its last start measured or estimated as sent before any conversation (`recordSdkSessionContextFixed`). */
  contextFixedTokens?: number;
  /**
   * A turn of this conversation was answered, so the harness's transcript records a request
   * (`recordSdkSessionContextFixed`). Absent for a conversation that never had one, and for rows
   * from before this was kept.
   */
  contextRequestRecorded?: true;
  id: string;
  agent: AgentType | null;
  agentSessionId: string | null;
  cwd: string;
  /** Undefined for legacy rows; null when a saved grant is unreadable. */
  extraDirs: string[] | null | undefined;
  taskId: string | null;
  model: string | null;
  effort: ThinkingLevel | null;
  /** The task's advisor pin at launch, or null to inherit the operator's Claude settings. */
  advisorModel: AdvisorChoice | null;
  permissionMode: PermissionMode | null;
  status: SdkSessionStatus | null;
  /**
   * The driver accepted work that has not produced `turn_done`.
   *
   * Separate from `status`: a clean shutdown writes `suspended` while deliberately
   * preserving this bit, so startup knows whether merely reattaching the conversation is
   * enough or whether the interrupted work needs a continuation turn.
   */
  turnInProgress: boolean;
  /**
   * The name a person gave this session, or null when nobody has renamed it.
   *
   * Null is load-bearing and must not be collapsed to the derived name: it is what makes a
   * card keep following its task's title (which a dispatch refines asynchronously) until an
   * operator overrides it, and what makes that override outrank the title forever after. See
   * `restoredName`, the one reader that resolves the two.
   */
  displayName: string | null;
  /** The raw status as stored, so a refusal can say what it could not read. */
  statusRaw: string;
  createdAt: number;
  updatedAt: number;
}

/** What the supervisor writes when it launches (or relaunches) a session. */
export interface SdkSessionWrite {
  driverInstance?: string;
  trackedChildDaemon?: string | null;
  residentCompactionTokenLimit?: number;
  id: string;
  agent: AgentType;
  agentSessionId: string | null;
  cwd: string;
  extraDirs?: readonly string[];
  taskId: string | null;
  model: string | null;
  effort: ThinkingLevel | null;
  /** Omitted writes NULL: inherit. */
  advisorModel?: AdvisorChoice | null;
  permissionMode: PermissionMode | null;
  status: SdkSessionStatus;
  turnInProgress: boolean;
}

interface Row {
  resident_compaction_token_limit: number | null;
  context_fixed_tokens: number | null;
  context_request_recorded: number | null;
  id: string;
  agent: string;
  agent_session_id: string | null;
  cwd: string;
  extra_dirs_json: string | null;
  task_id: string | null;
  model: string | null;
  effort: string | null;
  advisor_model: string | null;
  permission_mode: string | null;
  status: string;
  turn_in_progress: number;
  display_name: string | null;
  created_at: number;
  updated_at: number;
}

const ExtraDirs = z.array(z.string().min(1));

function readExtraDirs(value: string | null): SdkSessionRow["extraDirs"] {
  if (value === null) return undefined;
  try {
    const parsed = ExtraDirs.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function mapRow(r: Row): SdkSessionRow {
  return {
    ...(r.resident_compaction_token_limit !== null && Number.isSafeInteger(r.resident_compaction_token_limit) && r.resident_compaction_token_limit > 0
      ? { residentCompactionTokenLimit: r.resident_compaction_token_limit } : {}),
    ...(r.context_fixed_tokens !== null && Number.isSafeInteger(r.context_fixed_tokens) && r.context_fixed_tokens >= 0
      ? { contextFixedTokens: r.context_fixed_tokens } : {}),
    ...(r.context_request_recorded === 1 ? { contextRequestRecorded: true as const } : {}),
    id: r.id,
    agent: readPersistedEnum(AGENT_TYPES, r.agent),
    agentSessionId: r.agent_session_id,
    cwd: r.cwd,
    extraDirs: readExtraDirs(r.extra_dirs_json),
    taskId: r.task_id,
    model: r.model,
    effort: readPersistedEnum(THINKING_LEVELS, r.effort),
    advisorModel: readPersistedEnum(ADVISOR_CHOICES, r.advisor_model),
    permissionMode: readPersistedEnum(PERMISSION_MODES, r.permission_mode),
    status: readPersistedEnum(SDK_SESSION_STATUSES, r.status),
    turnInProgress: r.turn_in_progress === 1,
    // Trimmed to null, not passed through: a row whose name is blank (or whitespace an older
    // build let through) has nothing to display, and the derived name is a better answer than
    // an empty heading. `setSdkSessionDisplayName` refuses to write one, so this only ever
    // catches a row this build did not author.
    displayName: r.display_name?.trim() || null,
    statusRaw: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * Whether this row believed it was alive.
 *
 * An UNREADABLE status is not live, deliberately: it was written by a build that knows
 * something this one does not, and the conservative act is to leave it alone rather than
 * fail a session a newer daemon may be able to resume. The restore sweep reports what it
 * skipped instead of silently coercing it.
 */
export function sdkSessionIsLive(row: SdkSessionRow): boolean {
  return row.status !== null && LIVE_STATUSES.includes(row.status);
}

/** Persisted embedded sessions, oldest first. Receipt cleanup needs only one native conversation. */
export function listSdkSessions(conversationId?: string): SdkSessionRow[] {
  return openDb()
    .prepare(
      `SELECT id, agent, agent_session_id, cwd, extra_dirs_json, task_id, model, effort, advisor_model, permission_mode,
              status, turn_in_progress, display_name, resident_compaction_token_limit, context_fixed_tokens, context_request_recorded, created_at, updated_at
         FROM sdk_sessions ${conversationId === undefined ? "" : "WHERE agent_session_id = ?"} ORDER BY created_at ASC`,
    )
    .all(...(conversationId === undefined ? [] : [conversationId]))
    .map((r) => mapRow(r as unknown as Row));
}

/**
 * Every embedded session row that names this task, oldest first.
 *
 * The durable evidence that a task's session STARTED: `SdkSupervisor.start` writes the row
 * only after the driver accepted turn one, so a row carrying the task id means the agent
 * received its first turn, whatever became of the task afterwards.
 */
export function sdkSessionIdsForTask(taskId: string): string[] {
  return (openDb()
    .prepare(`SELECT id FROM sdk_sessions WHERE task_id = ? ORDER BY created_at ASC`)
    .all(taskId) as Array<{ id: string }>).map((row) => row.id);
}

export function getSdkSession(id: string): SdkSessionRow | null {
  const row = openDb()
    .prepare(
      `SELECT id, agent, agent_session_id, cwd, extra_dirs_json, task_id, model, effort, advisor_model, permission_mode,
              status, turn_in_progress, display_name, resident_compaction_token_limit, context_fixed_tokens, context_request_recorded, created_at, updated_at
         FROM sdk_sessions WHERE id = ?`,
    )
    .get(id) as unknown as Row | undefined;
  return row ? mapRow(row) : null;
}

export function recordSdkRuntimeClosed(id: string, instance: string): void {
  openDb().prepare("UPDATE sdk_sessions SET runtime_closed_at=? WHERE id=? AND driver_instance=? AND runtime_closed_at IS NULL")
    .run(Date.now(), id, instance);
}

/** A later authentication launch may be the first tracked child after adoption. */
export function noteTrackedSdkDriver(id: string, instance: string, daemon: string): void {
  openDb().prepare(`UPDATE sdk_sessions SET tracked_child_daemon=?
    WHERE id=? AND driver_instance=? AND tracked_child_daemon IS NULL`).run(daemon, id, instance);
}

/** Replace the retired daemon's observed lifetimes with one driver receipt. A launch
 * during the process sample, even one still awaiting adoption, fences this write. */
export function confirmRetiredTrackedDriverClosed(id: string, instance: string, currentDaemon: string): boolean {
  const db = openDb();
  return inTransaction(() => {
    if (!db.prepare(`UPDATE sdk_sessions SET runtime_closed_at=COALESCE(runtime_closed_at,?)
      WHERE id=? AND driver_instance=? AND NOT EXISTS (
        SELECT 1 FROM sdk_child_lifetimes WHERE session_id=? AND daemon_instance=?
      )`).run(Date.now(), id, instance, id, currentDaemon).changes) return false;
    db.prepare("DELETE FROM sdk_child_lifetimes WHERE session_id=?").run(id);
    return true;
  });
}

// SDK creation and update times are written by the exclusive daemon. This also
// recovers a liveness witness for fences saved before lastWriteAt was recorded.
export function lastSdkWriteDuringOwnership(acquiredBy: number, takeover: number): number | undefined {
  const row = openDb().prepare(`SELECT MAX(at) AS at FROM (
    SELECT MAX(created_at) AS at FROM sdk_sessions WHERE created_at > ? AND created_at < ?
    UNION ALL SELECT MAX(updated_at) FROM sdk_sessions WHERE updated_at > ? AND updated_at < ?)`)
    .get(acquiredBy, takeover, acquiredBy, takeover);
  return typeof row?.at === "number" ? row.at : undefined;
}

/** Called under exclusive state-home ownership, before this daemon starts any driver. */
export function recoverRetiredSdkDrivers(sessionIds: readonly string[], inProcessAgents: readonly string[],
  readBirth: typeof processBirth, owner?: Pick<StateOwnership, "previousOwnerStartedAt" | "previousOwner" | "lockCreatedAt">): void {
  if (!sessionIds.length) return;
  const ids = JSON.stringify(sessionIds);
  const selected = "id IN (SELECT value FROM json_each(?))";
  const db = openDb();
  const now = Date.now();
  const previous = owner?.previousOwner;
  const lastWriteAt = previous && lastSdkWriteDuringOwnership(previous.acquiredBy, now);
  let boot: string | undefined;
  try { boot = readBirth(process.pid).split("/")[0]; } catch { /* Host boot is unknown. */ }
  inTransaction(() => {
    db.prepare(`UPDATE sdk_sessions SET runtime_closed_at=? WHERE ${selected} AND runtime_closed_at IS NULL
      AND agent IN (SELECT value FROM json_each(?))`).run(now, ids, JSON.stringify(inProcessAgents));
    // The exclusive writer fixes the first takeover window. A later restart cannot widen it.
    db.prepare(`UPDATE sdk_sessions SET retired_child_latest=?, retired_owner_json=?, retired_child_earliest=CASE
      WHEN ? BETWEEN 1 AND created_at - 1 THEN ? WHEN ? BETWEEN 1 AND created_at - 1 THEN ? ELSE 0 END
      WHERE ${selected} AND runtime_closed_at IS NULL AND retired_child_latest IS NULL AND recovery_process_json IS NULL AND tracked_child_daemon IS NULL
      AND NOT EXISTS (SELECT 1 FROM sdk_child_lifetimes c WHERE c.session_id=sdk_sessions.id)`)
      .run(now, previous ? JSON.stringify({...previous, lastWriteAt}) : null,
        owner?.previousOwnerStartedAt ?? null, owner?.previousOwnerStartedAt ?? null,
        owner?.lockCreatedAt ?? null, owner?.lockCreatedAt ?? null, ids);
    if (!boot) return;
    // A reboot proves even a birthless child is gone. Retire its record in the same
    // transaction as its driver's receipt, before recovery consults current PID occupancy.
    db.prepare(`DELETE FROM sdk_child_lifetimes WHERE session_id IN
      (SELECT id FROM sdk_sessions WHERE ${selected} AND observed_boot <> ?)`).run(ids, boot);
    db.prepare(`UPDATE sdk_sessions SET runtime_closed_at=? WHERE ${selected}
      AND runtime_closed_at IS NULL AND observed_boot <> ?`).run(now, ids, boot);
    db.prepare(`UPDATE sdk_sessions SET observed_boot=? WHERE ${selected}
      AND runtime_closed_at IS NULL AND observed_boot IS NULL`).run(boot, ids);
  });
}

export function confirmFencedSdkDriverClosed(sessionId: string, driverInstance: string | null, retiredAt: number): boolean {
  // A new adoption clears the fence. An inventory sampled for its predecessor
  // must never acknowledge the new driver, even if it has the same session ID.
  return !!openDb().prepare(`UPDATE sdk_sessions SET runtime_closed_at=COALESCE(runtime_closed_at,?)
    WHERE id=? AND driver_instance IS ? AND retired_child_latest=? AND recovery_process_json IS NULL
    AND NOT EXISTS (SELECT 1 FROM sdk_child_lifetimes c WHERE c.session_id=sdk_sessions.id)`)
    .run(Date.now(), sessionId, driverInstance, retiredAt).changes;
}

export function sdkRuntimeClosed(id: string): boolean {
  return !!openDb().prepare("SELECT 1 FROM sdk_sessions WHERE id=? AND runtime_closed_at IS NOT NULL").get(id);
}

/**
 * Record what a session's start measured or estimated as sent before any conversation, once a
 * request sent with it has ended: the next resume's preflight takes it off the transcript's last
 * request. Marks the conversation as having a recorded request too (`contextRequestRecorded`).
 * Kept by `upsertSdkSession`, which never names either.
 */
export function recordSdkSessionContextFixed(id: string, tokens: number): void {
  if (!Number.isSafeInteger(tokens) || tokens < 0) return;
  openDb().prepare("UPDATE sdk_sessions SET context_fixed_tokens = ?, context_request_recorded = 1 WHERE id = ?").run(tokens, id);
}

/**
 * Lower the recorded fixed part to a start's own figure, never raise it: called before a start
 * sends anything. Until one of its turns ends, the transcript's last request may have been sent
 * with either the earlier start's fixed part or this one's, so the row keeps the smaller. A resume
 * that takes the smaller off counts more conversation, never less, so it cannot admit a request
 * past the window on a stale figure.
 *
 * An unknown figure (NULL, as on a session from before it was kept, or one never answered) stays
 * unknown: the transcript's last request may have been sent with a smaller fixed part than this
 * start's, and a resume with no figure takes nothing off it. Only an answered turn sets one
 * (`recordSdkSessionContextFixed`).
 */
export function lowerSdkSessionContextFixed(id: string, tokens: number): void {
  if (!Number.isSafeInteger(tokens) || tokens < 0) return;
  openDb().prepare("UPDATE sdk_sessions SET context_fixed_tokens = MIN(context_fixed_tokens, ?) WHERE id = ? AND context_fixed_tokens IS NOT NULL").run(tokens, id);
}

/**
 * Put the recorded fixed part back to what it was before a start lowered it
 * (`lowerSdkSessionContextFixed`), for a start that failed before it could send anything: the
 * transcript's last request is then still the one the earlier figure was recorded for.
 */
export function restoreSdkSessionContextFixed(id: string, tokens: number | null): void {
  if (tokens !== null && (!Number.isSafeInteger(tokens) || tokens < 0)) return;
  openDb().prepare("UPDATE sdk_sessions SET context_fixed_tokens = ? WHERE id = ?").run(tokens, id);
}

/**
 * Write (or rewrite) a session's row.
 *
 * Upsert on the id rather than insert, because the id outlives the process: a resume after a
 * restart is the SAME session continuing, so it must land on the same row - two rows for one
 * conversation would give a second restart two things to resume.
 */
export function upsertSdkSession(write: SdkSessionWrite, now = Date.now()): string {
  const instance = write.driverInstance ?? randomUUID();
  openDb()
    .prepare(
      `INSERT INTO sdk_sessions (id, agent, agent_session_id, cwd, extra_dirs_json, task_id, model, effort, advisor_model,
                                 permission_mode, status, turn_in_progress, resident_compaction_token_limit, created_at, updated_at, driver_instance, tracked_child_daemon)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         agent = excluded.agent,
         agent_session_id = excluded.agent_session_id,
         cwd = excluded.cwd,
         extra_dirs_json = COALESCE(excluded.extra_dirs_json, sdk_sessions.extra_dirs_json),
         task_id = excluded.task_id,
         model = excluded.model,
         effort = excluded.effort,
         advisor_model = excluded.advisor_model,
         permission_mode = excluded.permission_mode,
         status = excluded.status,
         turn_in_progress = excluded.turn_in_progress,
         resident_compaction_token_limit = COALESCE(excluded.resident_compaction_token_limit, sdk_sessions.resident_compaction_token_limit),
         recovery_process_json = NULL, driver_instance = excluded.driver_instance, tracked_child_daemon = excluded.tracked_child_daemon, runtime_closed_at = NULL, observed_boot = NULL,
         retired_child_earliest = NULL, retired_child_latest = NULL, retired_owner_json = NULL,
         ended_unexpectedly_at = NULL,
         updated_at = excluded.updated_at`,
    )
    .run(
      write.id,
      write.agent,
      write.agentSessionId,
      write.cwd,
      write.extraDirs === undefined ? null : JSON.stringify(write.extraDirs),
      write.taskId,
      write.model,
      write.effort,
      write.advisorModel ?? null,
      write.permissionMode,
      write.status,
      write.turnInProgress ? 1 : 0,
      write.residentCompactionTokenLimit ?? null,
      now,
      now,
      instance,
      write.trackedChildDaemon ?? null,
    );
  return instance;
}

/** Record the resume identity; reported models only fill an unset restart choice. */
export function recordSdkSessionBinding(
  id: string,
  agentSessionId: string,
  modelId: string | null,
  now = Date.now(),
): void {
  openDb()
    .prepare(
      `UPDATE sdk_sessions
          SET agent_session_id = ?, model = COALESCE(model, ?), status = ?, updated_at = ?
        WHERE id = ?`,
    )
    .run(agentSessionId, modelId, "running" satisfies SdkSessionStatus, now, id);
}

/**
 * Put back the conversation a hibernated row reopens. A woken driver that reported another one
 * wrote it here through `recordSdkSessionBinding`; the task's saved conversation is the one Resume
 * owes it, so a refused Resume restores it rather than leave the next one to reopen the wrong one.
 */
export function setSdkSessionConversation(id: string, agentSessionId: string, now = Date.now()): void {
  openDb()
    .prepare(`UPDATE sdk_sessions SET agent_session_id = ?, updated_at = ? WHERE id = ?`)
    .run(agentSessionId, now, id);
}

/**
 * Record that this session's runtime went away without anybody asking: a driver that ended
 * with no stop, hibernation, handoff or shutdown in progress, a live row a dead daemon left, or a
 * restore that was refused.
 * Durable, so a resident a previous daemon run left recoverable is still recognised. The first
 * mark is kept. Adoption clears it (`upsertSdkSession`), and so does `clearSdkSessionUnexpectedEnd`.
 */
export function markSdkSessionEndedUnexpectedly(id: string, now = Date.now()): void {
  openDb().prepare("UPDATE sdk_sessions SET ended_unexpectedly_at = COALESCE(ended_unexpectedly_at, ?) WHERE id = ?").run(now, id);
}

export function clearSdkSessionUnexpectedEnd(id: string): void {
  openDb().prepare("UPDATE sdk_sessions SET ended_unexpectedly_at = NULL WHERE id = ? AND ended_unexpectedly_at IS NOT NULL").run(id);
}

export function sdkSessionEndedUnexpectedly(id: string): boolean {
  return !!openDb().prepare("SELECT 1 FROM sdk_sessions WHERE id = ? AND ended_unexpectedly_at IS NOT NULL").get(id);
}

export function setSdkSessionStatus(
  id: string,
  status: SdkSessionStatus,
  now = Date.now(),
): void {
  openDb()
    .prepare(`UPDATE sdk_sessions SET status = ?, updated_at = ? WHERE id = ?`)
    .run(status, now, id);
}

/**
 * Count one more restore that deferred this row, and return the new count.
 *
 * Kept apart from `upsertSdkSession` for the same reason the display name is: that write is
 * the launch statement, and a relaunch must not reset or carry a count it knows nothing about.
 */
export function noteSdkSessionResumeDeferred(id: string, now = Date.now()): number {
  const row = openDb()
    .prepare(`UPDATE sdk_sessions SET resume_deferrals = resume_deferrals + 1, updated_at = ? WHERE id = ? RETURNING resume_deferrals`)
    .get(now, id) as { resume_deferrals: number } | undefined;
  return row?.resume_deferrals ?? 0;
}

/** A resume went through, so the count of deferrals before it starts over. */
export function clearSdkSessionResumeDeferrals(id: string): void {
  openDb().prepare(`UPDATE sdk_sessions SET resume_deferrals = 0 WHERE id = ? AND resume_deferrals <> 0`).run(id);
}

/**
 * Record the name a person gave this session, so a restart brings the card back under it.
 *
 * Deliberately NOT part of `upsertSdkSession`: that write is the launch/relaunch statement,
 * and an adopt on startup runs it again. Carrying the name through it would mean every
 * restore had to remember to re-supply a value it does not own, and forgetting once is a
 * rename silently reverting to the task title. A separate one-column UPDATE cannot make that
 * mistake, which is the same reason `status` and `turn_in_progress` have their own writers.
 *
 * Returns whether a row was actually updated, so a caller can tell "renamed" from "there is
 * no such embedded session" rather than reporting success for a write that hit nothing.
 */
export function setSdkSessionDisplayName(
  id: string,
  name: string,
  now = Date.now(),
): boolean {
  // The trim is the store's own, not the caller's, because this is the value that outlives
  // the process: a name that only LOOKS right because some route trimmed it on the way past
  // is one a different route can persist untrimmed.
  const display = name.trim();
  if (!display) return false;
  const r = openDb()
    .prepare(`UPDATE sdk_sessions SET display_name = ?, updated_at = ? WHERE id = ?`)
    .run(display, now, id);
  return r.changes > 0;
}

/** Record whether startup owes this conversation an automatic continuation turn. */
export function setSdkSessionTurnInProgress(
  id: string,
  turnInProgress: boolean,
  now = Date.now(),
): void {
  openDb()
    .prepare(`UPDATE sdk_sessions SET turn_in_progress = ?, updated_at = ? WHERE id = ?`)
    .run(turnInProgress ? 1 : 0, now, id);
}

export function clearSdkSessionTask(id: string, now = Date.now()): void {
  openDb()
    .prepare(`UPDATE sdk_sessions SET task_id = NULL, updated_at = ? WHERE id = ?`)
    .run(now, id);
}

/**
 * Put a task association back on a row.
 *
 * The undo of `clearSdkSessionTask`, and it exists for one caller: a terminal handoff
 * unbinds BOTH the task and this row before it stops the driver, so that an ordinary
 * transfer does not settle a task that is merely moving. When the stop then fails and the
 * driver is still alive, that unbinding has to be taken back or a live embedded session is
 * left with no task pointing at it - which is `taskLiveness` answering `null` for a task
 * whose agent is right there, and a restart reclaiming its worktree on that answer.
 */
export function restoreSdkSessionTask(id: string, taskId: string, now = Date.now()): void {
  openDb()
    .prepare(`UPDATE sdk_sessions SET task_id = ?, updated_at = ? WHERE id = ?`)
    .run(taskId, now, id);
}

export function setSdkSessionPermissionMode(
  id: string,
  permissionMode: PermissionMode,
  now = Date.now(),
): void {
  openDb()
    .prepare(`UPDATE sdk_sessions SET permission_mode = ?, updated_at = ? WHERE id = ?`)
    .run(permissionMode, now, id);
}

export function setSdkSessionEffort(
  id: string,
  effort: ThinkingLevel,
  now = Date.now(),
): void {
  openDb()
    .prepare(`UPDATE sdk_sessions SET effort = ?, updated_at = ? WHERE id = ?`)
    .run(effort, now, id);
}

/** What a session's operator asked of Remote Control (`remote-control` preview), as stored. */
export interface SdkSessionRemoteControl {
  wanted: boolean;
  /** The remote session (`cse_...`) the next relaunch reattaches, or null for a new one. */
  bridgeId: string | null;
  /** The operator's private link. Never logged. */
  url: string | null;
  /** ISO time of the last change, or null when it was never turned on. */
  changedAt: string | null;
}

export function getSdkSessionRemoteControl(id: string): SdkSessionRemoteControl | null {
  const row = openDb()
    .prepare(`SELECT remote_control_wanted, remote_control_bridge_id, remote_control_url, remote_control_changed_at
                FROM sdk_sessions WHERE id = ?`)
    .get(id) as { remote_control_wanted: number; remote_control_bridge_id: string | null; remote_control_url: string | null; remote_control_changed_at: string | null } | undefined;
  if (!row) return null;
  return {
    wanted: row.remote_control_wanted === 1,
    bridgeId: row.remote_control_bridge_id,
    url: row.remote_control_url,
    changedAt: row.remote_control_changed_at,
  };
}

/**
 * Record what the driver accepted: on with its remote session and link, or off, which forgets both
 * so the next enable makes a new link. Written only after the driver answered, like the other
 * live controls, so a restart never promises a state the session refused.
 */
export function setSdkSessionRemoteControl(
  id: string,
  value: { wanted: boolean; bridgeId: string | null; url: string | null },
  now = new Date(),
): void {
  openDb()
    .prepare(`UPDATE sdk_sessions SET remote_control_wanted = ?, remote_control_bridge_id = ?, remote_control_url = ?,
                remote_control_changed_at = ?, updated_at = ? WHERE id = ?`)
    .run(value.wanted ? 1 : 0, value.wanted ? value.bridgeId : null, value.wanted ? value.url : null, now.toISOString(), now.getTime(), id);
}

/**
 * The session ended but its remote session was not confirmed closed: nothing may re-enable it
 * (`wanted` off, the link gone), and the remote session id stays as the record of a remote
 * session that may still be open. A later driver's off does not reach it, so it never clears it.
 */
export function markSdkSessionRemoteControlUnclosed(id: string, now = new Date()): void {
  openDb()
    .prepare(`UPDATE sdk_sessions SET remote_control_wanted = 0, remote_control_url = NULL, remote_control_changed_at = ?,
                updated_at = ? WHERE id = ?`)
    .run(now.toISOString(), now.getTime(), id);
}

/**
 * Keep the remote session an automatic re-enable reported (a reattach, or the new one a refused
 * reattach started), without touching whether it is wanted: a late answer must not turn back on a
 * session the operator has since turned off.
 */
export function noteSdkSessionRemoteBridge(id: string, bridgeId: string | null, url: string | null, now = new Date()): void {
  openDb()
    .prepare(`UPDATE sdk_sessions SET remote_control_bridge_id = ?, remote_control_url = ?, remote_control_changed_at = ?
               WHERE id = ? AND remote_control_wanted = 1`)
    .run(bridgeId, url, now.toISOString(), id);
}

/**
 * The third of the three, and the one that was missing.
 *
 * `SdkSessionHandle.setModel` has existed since the driver interface did, and `resume`
 * has always relaunched from `row.model` - but nothing wrote that column after the
 * launch, so a model change would have been the one control of the three that did not
 * survive a restart. It had no caller, which is why nothing had lost anything through it
 * yet; an interface slot whose persistence is missing is a trap for whoever adds the
 * first one, so the three are made consistent here rather than left to be remembered.
 */
export function setSdkSessionModel(id: string, model: string, now = Date.now()): void {
  openDb()
    .prepare(`UPDATE sdk_sessions SET model = ?, updated_at = ? WHERE id = ?`)
    .run(model, now, id);
}
