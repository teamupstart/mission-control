import { openDb } from "../db.ts";

/**
 * A replacement commits its shutdown request with the task before releasing the live slot.
 * Only the last launched run can still be awaiting its successor. Read the session from
 * that completion's shutdown record, since the task's session binding can change later.
 */
export function pendingResidentShutdown(profileId: string): string | undefined {
  const row = openDb().prepare(`
    SELECT COALESCE(c.session_id, m.end_session_id) AS session_id
    FROM (
      SELECT task_id, ended_at FROM resident_runs
      WHERE profile_id = ? AND launch_state = 'launched'
      ORDER BY rowid DESC LIMIT 1
    ) r
    JOIN tasks t ON t.id = r.task_id AND t.kind = 'resident' AND t.status = 'done'
    LEFT JOIN task_session_closures c ON c.task_id = t.id AND c.requested_at = t.completed_at
    LEFT JOIN managed_episodes m ON m.task_id = t.id AND m.delivery_at = t.completed_at
      AND m.state = 'ending' AND m.end_session_id = m.session_id
    WHERE r.ended_at IS NOT NULL
  `).get(profileId);
  return typeof row?.session_id === "string" ? row.session_id : undefined;
}

/**
 * The supervisor's durable state per system resident (`system_resident_supervision`, schema 135).
 * Mechanism only: `CopilotSupervisor` is the one writer and decides what each field means.
 */
export interface SystemResidentSupervision {
  profileId: string;
  /** The launch attempt in flight: stored before `launch` is called, cleared once it settles. */
  requestId: string | null;
  requestReason: string | null;
  /** Consecutive failed launch attempts since the last one that launched. */
  failures: number;
  /** Why relaunching stopped after the third consecutive failure, or null while it continues. */
  stoppedReason: string | null;
  stoppedAt: number | null;
  /** The run the supervisor last launched or adopted, and the knowledge digest it launched with. */
  runId: string | null;
  runDigestHash: string | null;
  updatedAt: number;
}

interface Row {
  profile_id: string;
  request_id: string | null;
  request_reason: string | null;
  failures: number;
  stopped_reason: string | null;
  stopped_at: number | null;
  run_id: string | null;
  run_digest_hash: string | null;
  updated_at: number;
}

export function readSystemResidentSupervision(profileId: string): SystemResidentSupervision | null {
  const row = openDb()
    .prepare(`SELECT * FROM system_resident_supervision WHERE profile_id = ?`)
    .get(profileId) as Row | undefined;
  if (!row) return null;
  return {
    profileId: row.profile_id,
    requestId: row.request_id,
    requestReason: row.request_reason,
    failures: row.failures,
    stoppedReason: row.stopped_reason,
    stoppedAt: row.stopped_at,
    runId: row.run_id,
    runDigestHash: row.run_digest_hash,
    updatedAt: row.updated_at,
  };
}

/** Write the fields given, creating the row on first use. Fields left out keep their value. */
export function writeSystemResidentSupervision(
  profileId: string,
  patch: Partial<Omit<SystemResidentSupervision, "profileId" | "updatedAt">>,
  at: number,
): SystemResidentSupervision {
  const current = readSystemResidentSupervision(profileId);
  const next: SystemResidentSupervision = {
    profileId,
    requestId: null,
    requestReason: null,
    failures: 0,
    stoppedReason: null,
    stoppedAt: null,
    runId: null,
    runDigestHash: null,
    ...current,
    ...patch,
    updatedAt: at,
  };
  openDb().prepare(
    `INSERT INTO system_resident_supervision
       (profile_id, request_id, request_reason, failures, stopped_reason, stopped_at, run_id, run_digest_hash, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(profile_id) DO UPDATE SET request_id = excluded.request_id, request_reason = excluded.request_reason,
       failures = excluded.failures, stopped_reason = excluded.stopped_reason, stopped_at = excluded.stopped_at,
       run_id = excluded.run_id, run_digest_hash = excluded.run_digest_hash, updated_at = excluded.updated_at`,
  ).run(
    profileId, next.requestId, next.requestReason, next.failures, next.stoppedReason, next.stoppedAt,
    next.runId, next.runDigestHash, at,
  );
  return next;
}
