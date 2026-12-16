import { RESIDENT_RESTART_PAUSE_REASON } from "@shared/residents.ts";
import { openDb, openTaskSessionClosure, workCyclesSettledBy } from "../db.ts";
import { endManagedEpisode, managedRestoreState, ownsDeliveredEpisode, runtimeDeparted } from "../managed-episodes.ts";
import type { SdkSupervisor } from "../sdk/supervisor.ts";
import type { Registry } from "../registry.ts";
import { transferForSource, transferRetiredSource } from "../session-transfers/store.ts";
import { MISSION_SESSION_CLOSURE_DEADLINE_MS } from "../tasks.ts";
import { COPILOT_PROFILE_ID, COPILOT_RESTART_OUTCOMES } from "./supervisor.ts";

/**
 * Older supervisors left the delivered episode live. Before SDK restore, repair
 * only the missing close, even when the task has aged out of the Registry.
 * A different binding, later prompt, interrupted turn or queued work wins.
 * The normal restore and closure sweeps own driver retirement and eviction.
 * Returns the number of closure requests issued.
 */
export function reconcileReplacedCopilotSessions(registry: Pick<Registry, "sessionPause">): number {
  return closeSessions(candidates(registry, "suspended"));
}

/**
 * Under exclusive state-home ownership, before SDK restore, a crash can leave
 * "running" on disk. An earlier boot may already have marked it exited and
 * the episode recoverable. Both cases require positive proof of departure.
 */
export async function reconcileCrashedCopilotSessions(
  registry: Pick<Registry, "sessionPause" | "getSession">,
  sdk: Pick<SdkSupervisor, "handleFor" | "reopening">,
  departedRuntime = runtimeDeparted,
): Promise<number> {
  const owned = (id: string) => registry.getSession(id) || sdk.handleFor(id) || sdk.reopening(id);
  const departed = new Map<string, Candidate>();
  for (const row of candidates(registry, "crash")) {
    if (owned(row.sessionId)) continue;
    try {
      if (await departedRuntime({ sessionId: row.sessionId, source: { runtime: "sdk" } })) {
        departed.set(row.sessionId, row);
      }
    } catch (error) {
      console.warn("[copilot] could not verify previous SDK runtime departure:", error);
    }
  }
  if (!departed.size) return 0;
  // Process inspection yielded. Recheck work, ownership and the exact driver
  // and conversation before requesting closure without another await.
  return closeSessions(candidates(registry, "crash").filter(row => {
    const old = departed.get(row.sessionId);
    return old && !owned(row.sessionId) && old.status === row.status && old.driver === row.driver && old.runId === row.runId
      && old.taskId === row.taskId && old.nativeId === row.nativeId && old.episodeId === row.episodeId
      && old.managedId === row.managedId;
  }));
}

interface Candidate {
  status: "suspended" | "running" | "exited";
  completedAt: number;
  runId: string;
  taskId: string;
  sessionId: string;
  nativeId: string;
  driver: string | null;
  episodeId: string;
  managedId: string | null;
}

function candidates(registry: Pick<Registry, "sessionPause">, phase: "crash" | "suspended"): Candidate[] {
  const rows = openDb().prepare(`
    SELECT r.id AS runId, t.id AS taskId, s.id AS sessionId, s.driver_instance AS driver,
      s.status, t.completed_at AS completedAt,
      w.episode_id AS episodeId, m.id AS managedId, w.agent_session_id AS nativeId
    FROM resident_runs r
    JOIN tasks t ON t.id = r.task_id AND t.kind = 'resident' AND t.status = 'done'
    JOIN sdk_sessions s ON s.id = t.session_id AND s.task_id = t.id
    JOIN session_work_episodes w ON w.session_id = s.id AND w.agent_session_id = s.agent_session_id
    JOIN task_work_episode_bindings b ON b.task_id = t.id AND b.session_id = s.id AND b.episode_id = w.episode_id
    LEFT JOIN managed_episodes m ON m.id = w.episode_id
    WHERE r.profile_id = ? AND r.ended_at IS NOT NULL AND r.pause_reason = ?
      AND r.launch_state = 'launched' AND b.agent_session_id = w.agent_session_id
      AND t.outcome IN (?, ?, ?)
      AND (s.status = ? OR (? = 'crash' AND s.status = 'exited' AND m.state = 'recoverable'))
      AND s.turn_in_progress = 0
      AND w.awaiting_agent_rebind = 0 AND w.started_at < t.completed_at
      AND (w.prompted_at IS NULL OR w.prompted_at <= t.completed_at)
      AND NOT EXISTS (SELECT 1 FROM pending_turns WHERE note_key IN (s.id, s.agent_session_id))
      AND NOT EXISTS (SELECT 1 FROM task_session_closures WHERE task_id = t.id OR session_id = s.id)
  `).all(COPILOT_PROFILE_ID, RESIDENT_RESTART_PAUSE_REASON, ...Object.values(COPILOT_RESTART_OUTCOMES),
    phase === "crash" ? "running" : "suspended", phase) as unknown as Candidate[];

  return rows.filter(({ taskId, sessionId, managedId, nativeId, status, completedAt }) => {
    if (registry.sessionPause(sessionId) || transferForSource(sessionId) || transferRetiredSource(sessionId)) return false;
    if (!workCyclesSettledBy(sessionId, nativeId, completedAt)) return false;
    if (managedId === null) return !managedRestoreState(sessionId);
    return ownsDeliveredEpisode(sessionId, taskId, managedId, status === "exited" ? "recoverable" : "live");
  });
}

function closeSessions(rows: Candidate[]): number {
  for (const { taskId, sessionId, managedId } of rows) {
    if (managedId === null) {
      const now = Date.now();
      openTaskSessionClosure(taskId, sessionId, now, now + MISSION_SESSION_CLOSURE_DEADLINE_MS);
    } else {
      endManagedEpisode(managedId);
    }
  }
  return rows.length;
}
