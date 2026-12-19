import type { WorkflowManager } from "./manager.ts";
import type { PersonaManager } from "./personas.ts";
import type { SessionActionManager } from "./session-actions.ts";

/**
 * Point both catalogs' post-write effects at the workflow summary refresh (C6 in
 * `docs/plans/mcp-workflow-authoring/phased-plan.md`). A Persona or Session Action write can add
 * or clear a draft's diagnostics and change Version history's staleness, so every write, whoever
 * makes it, is followed by one `workflow_upsert` per workflow. Routes, the library tool and
 * approval cards therefore never call `refreshSummaries()` themselves.
 *
 * Wired by the daemon once the workflow manager exists, which is after both catalogs are built.
 */
export function connectCatalogEffects(
  workflows: Pick<WorkflowManager, "refreshSummaries">,
  personas: Pick<PersonaManager, "setCatalogChangeListener"> | null,
  sessionActions: Pick<SessionActionManager, "setCatalogChangeListener"> | null,
): void {
  const refresh = (): void => workflows.refreshSummaries();
  personas?.setCatalogChangeListener(refresh);
  sessionActions?.setCatalogChangeListener(refresh);
}
