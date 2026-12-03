import { workflowStages, type WorkflowStageState } from "@shared/home-dispatch-inbox.ts";
import type { HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import { span, type PaneRole, type PaneSpan } from "./roles.ts";

/** The stage rail's glyphs: done ✓, running ●, blocked ✗, pending ◌. The glyph carries the meaning, the role adds colour. */
const STAGE: Record<WorkflowStageState, { glyph: string; role: PaneRole }> = {
  done: { glyph: "✓", role: "ready" },
  running: { glyph: "●", role: "running" },
  blocked: { glyph: "✗", role: "blocked" },
  pending: { glyph: "◌", role: "meta" },
};

/** `start > work > review > pr > merge`, each stage with its glyph and role (spec 7.22). */
export function stageRail(item: Pick<HomeDispatchInboxItem, "state" | "run" | "pr">): PaneSpan[] {
  const stages = workflowStages(item);
  const out: PaneSpan[] = [];
  (Object.keys(stages) as (keyof typeof stages)[]).forEach((id, index) => {
    if (index > 0) out.push(span(" > ", "meta"));
    const s = STAGE[stages[id]];
    out.push(span(id, stages[id] === "pending" ? "meta" : "plain"), span(` ${s.glyph}`, s.role));
  });
  return out;
}
