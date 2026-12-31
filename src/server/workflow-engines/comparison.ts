import type { DatabaseSync } from "node:sqlite";
import type { WorkflowVersion } from "@shared/workflow.ts";
import type { EngineComparison, EngineHistory } from "@shared/workflow-v2/history.ts";
import { openDb } from "../db.ts";

// V2 next to V1, for Settings > Workflows. Both engines are read the same way, from what they keep
// anyway. Runs that retention has removed are gone from both.

/** One run, in the terms the two engines share. */
interface HistoryRun {
  finished: boolean;
  neededYou: boolean;
  rounds: number;
  /** From the first submission to the pull request, or null when it opened none. */
  msToPullRequest: number | null;
  /** Its judges by node, and whether each was left out at least once. */
  judges: Map<string, boolean>;
}

/** What V1 writes when it blocks a run. A granted round is one of them: only a blocked run gets one. */
const BLOCKED_EVENTS = [
  "binding_orphaned", "binding_paused", "capture_error", "capture_interrupted", "capture_stale", "check_cleanup_unresolved",
  "command_action_required", "delivery_prepare_error", "delivery_recovery_error", "delivery_refused", "delivery_uncertain",
  "evidence_capture_repair_stalled", "evidence_preparation_failed", "external_artifact_mismatch", "image_evidence_capture",
  "inspector_pr_closed", "inspector_round_limit", "persona_infrastructure_exhausted", "persona_token_exhausted",
  "pr_handoff_prepare_error", "repair_rounds_granted", "resumption_blocked", "run_intent_unreadable", "session_action_blocked",
  "workflow_advancement_failed",
];

type VersionOf = (versionId: string) => Pick<WorkflowVersion, "graph"> | null;

/** Both engines' history. `versionOf` says which members of a run's workflow are judges. */
export function compareEngines(versionOf: VersionOf, db: DatabaseSync = openDb()): EngineComparison {
  const members = new Map<string, { judges: Set<string>; pullRequests: Set<string> }>();
  const membersOf = (versionId: string) => {
    let found = members.get(versionId);
    if (!found) {
      const nodes = versionOf(versionId)?.graph.nodes ?? [];
      members.set(versionId, found = {
        judges: new Set(nodes.filter((node) => node.kind === "persona").map((node) => node.id)),
        pullRequests: new Set(nodes.filter((node) => node.kind === "session_action" && node.action.completion.kind === "pull_request").map((node) => node.id)),
      });
    }
    return found;
  };
  return { v1: summed(v1Runs(db, membersOf)), v2: summed(v2Runs(db, membersOf)) };
}

type MembersOf = (versionId: string) => { judges: Set<string>; pullRequests: Set<string> };

/** What one run has to say about one of its nodes. */
interface NodeRow { run: string; node: string; leftOut: number | null; ran: number | null; passedAt: number | null }
const grouped = (rows: NodeRow[]): Map<string, NodeRow[]> => {
  const byRun = new Map<string, NodeRow[]>();
  for (const row of rows) byRun.set(row.run, [...byRun.get(row.run) ?? [], row]);
  return byRun;
};

function historyRun(run: Omit<HistoryRun, "judges" | "msToPullRequest"> & { startedAt: number }, rows: NodeRow[], of: ReturnType<MembersOf>): HistoryRun {
  const { startedAt, ...rest } = run;
  const opened = rows.filter((row) => of.pullRequests.has(row.node) && row.passedAt !== null).map((row) => row.passedAt!);
  return {
    ...rest,
    msToPullRequest: opened.length > 0 ? Math.max(0, Math.min(...opened) - startedAt) : null,
    judges: new Map(rows.filter((row) => of.judges.has(row.node) && (row.ran || row.leftOut)).map((row) => [row.node, Boolean(row.leftOut)])),
  };
}

function v1Runs(db: DatabaseSync, membersOf: MembersOf): HistoryRun[] {
  const runs = db.prepare(`
    SELECT r.id, r.workflow_version_id AS version, r.started_at AS startedAt, r.status,
           (SELECT MAX(round) FROM workflow_submissions s WHERE s.run_id = r.id) AS rounds,
           (r.status = 'blocked' OR r.current_phase = 'cancelled:history_retention' OR EXISTS (
             SELECT 1 FROM workflow_events e WHERE e.run_id = r.id AND (e.event_kind IN (${BLOCKED_EVENTS.map(() => "?").join(",")})
               OR (e.event_kind = 'workflow_completion_blocked' AND json_extract(e.payload_json, '$.runStatus') = 'blocked')))) AS blocked
      FROM workflow_runs r`).all(...BLOCKED_EVENTS) as unknown as {
    id: string; version: string; startedAt: number; status: string; rounds: number | null; blocked: number;
  }[];
  // A judge at its limit keeps its place in the round with a pass that says it was skipped.
  const nodes = grouped(db.prepare(`
    SELECT s.run_id AS run, a.node_id AS node,
           MAX(json_extract(a.output_json, '$.disabled') = 1 OR json_extract(a.output_json, '$.judgeRepairSkip') IS NOT NULL) AS leftOut,
           MAX(a.state = 'completed') AS ran,
           MIN(CASE WHEN a.state = 'completed' AND json_extract(a.output_json, '$.disabled') IS NULL THEN a.finished_at END) AS passedAt
      FROM workflow_node_attempts a JOIN workflow_submissions s ON s.id = a.submission_id
     WHERE a.output_json IS NULL OR json_valid(a.output_json)
     GROUP BY s.run_id, a.node_id`).all() as unknown as NodeRow[]);
  return runs.map((run) => historyRun({
    finished: run.status === "completed", neededYou: Boolean(run.blocked), rounds: run.rounds ?? 1, startedAt: run.startedAt,
  }, nodes.get(run.id) ?? [], membersOf(run.version)));
}

function v2Runs(db: DatabaseSync, membersOf: MembersOf): HistoryRun[] {
  const runs = db.prepare(`
    SELECT r.id, r.workflow_version_id AS version, r.created_at AS startedAt, r.state, r.round AS rounds,
           EXISTS (SELECT 1 FROM workflow2_events e WHERE e.run_id = r.id AND e.kind = 'card_opened') AS asked
      FROM workflow2_runs r`).all() as unknown as {
    id: string; version: string; startedAt: number; state: string; rounds: number; asked: number;
  }[];
  // A member the run ended without asking is closed as skipped too, but never gets a finish time.
  const nodes = grouped(db.prepare(`
    SELECT run_id AS run, node_id AS node,
           MAX(outcome = 'skipped' AND finished_at IS NOT NULL) AS leftOut,
           MAX(outcome IN ('passed', 'failed')) AS ran,
           MIN(CASE WHEN outcome = 'passed' THEN finished_at END) AS passedAt
      FROM workflow2_results GROUP BY run_id, node_id`).all() as unknown as NodeRow[]);
  return runs.map((run) => historyRun({
    finished: run.state === "finished", neededYou: Boolean(run.asked), rounds: run.rounds, startedAt: run.startedAt,
  }, nodes.get(run.id) ?? [], membersOf(run.version)));
}

function summed(runs: HistoryRun[]): EngineHistory {
  const finished = runs.filter((run) => run.finished);
  const times = runs.flatMap((run) => run.msToPullRequest ?? []).sort((a, b) => a - b);
  const judges = runs.flatMap((run) => [...run.judges.values()]);
  const middle = Math.floor(times.length / 2);
  return {
    runs: runs.length,
    finished: finished.length,
    neededYou: runs.filter((run) => run.neededYou).length,
    pullRequests: times.length,
    msToPullRequest: times.length === 0 ? null : times.length % 2 ? times[middle]! : Math.round((times[middle - 1]! + times[middle]!) / 2),
    roundsPerRun: finished.length === 0 ? null : finished.reduce((sum, run) => sum + run.rounds, 0) / finished.length,
    judges: judges.length,
    judgesLeftOut: judges.filter(Boolean).length,
  };
}
