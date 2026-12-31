import type { DatabaseSync } from "node:sqlite";
import { BUILTIN_WORKFLOW_ID_PREFIX } from "@shared/builtin-workflow.ts";

/** Whether a V1 run of a workflow the operator made completed, outside the sessions `exceptSql` selects. */
export function authoredV1RunCompleted(db: DatabaseSync, exceptSql: string): boolean {
  return db.prepare(`SELECT 1 FROM workflow_definitions w
    JOIN workflow_versions v ON v.workflow_id = w.id
    JOIN workflow_runs r ON r.workflow_version_id = v.id
    LEFT JOIN workflow_bindings b ON b.id = r.binding_id
    WHERE substr(w.id, 1, ?) != ? AND r.status = 'completed'
      AND (b.session_id IS NULL OR b.session_id NOT IN (${exceptSql}))
    LIMIT 1`).get(BUILTIN_WORKFLOW_ID_PREFIX.length, BUILTIN_WORKFLOW_ID_PREFIX) !== undefined;
}
