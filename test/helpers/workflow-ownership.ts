import type { WorkflowStore } from "../../src/server/workflows/store.ts";

/** Give an existing fixture and its replacement launches one recorded work unit. */
export function shareWorkflowUnit(store: WorkflowStore, bindingId: string, ...notes: string[]): void {
  const unit = "wu_01J00000000000000000000001";
  store.transact(db => {
    db.prepare("UPDATE workflow_bindings SET owner_work_unit_id=? WHERE id=?").run(unit, bindingId);
    const seed = db.prepare("INSERT OR REPLACE INTO session_launch_work_units VALUES (?, ?, 1)");
    for (const note of notes) seed.run(note, unit);
  });
}

/** Fault injection for delivery and capture tests. Move only the address, without
 * legitimately reattaching the run (which would retire its pending work). */
export function replaceFixtureAddress(store: WorkflowStore, id: string,
  input: Parameters<WorkflowStore["reattachBinding"]>[1], now = Date.now()): void {
  store.transact(db => {
    db.prepare(`UPDATE workflow_bindings SET note_key=?, session_id=?, session_agent=?, session_name=?,
      session_cwd=?, session_repo_root=?, state='active', updated_at=? WHERE id=?`)
      .run(input.noteKey, input.sessionId, input.sessionAgent, input.sessionName, input.sessionCwd,
        input.sessionRepoRoot, now, id);
  });
}
