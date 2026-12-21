import type { HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import { span, type PaneSpan } from "./roles.ts";
import { RUNNING_STILL, workflowLines } from "./workflow-block.ts";

/**
 * The lines the pane draws for an item's workflow: exactly the inbox card's (`workflowLines`), so the
 * Workflows tab, the Tasks tab and the card show one run with the same stages, members and tones. The
 * pane is static text, so it hands the builders its still running glyph instead of the card's spinner.
 * An item with no run keeps the card's "waiting to start" line when a workflow is bound, else one dim
 * word for its state.
 */
export function stageLines(item: HomeDispatchInboxItem, bodyColumns: number): PaneSpan[][] {
  const lines = workflowLines(item, Math.max(16, bodyColumns - 2), bodyColumns, RUNNING_STILL);
  const drawn = lines.length > 0 ? lines : [[span(item.state, "meta")]];
  return drawn.map((line) => [span("  "), ...line]);
}
