import type { HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import { RUNNING_GLYPH, RUNNING_STILL, workflowLines } from "../../modv2/hooks/inbox-card.ts";
import { span, type PaneSpan } from "./roles.ts";

/**
 * The lines the pane draws for an item's workflow: exactly the inbox card's (`workflowLines`), so the
 * Workflows tab, the Tasks tab and the card show one run with the same stages, members and tones.
 * An item with no run keeps the card's "waiting to start" line when a workflow is bound, else one
 * dim word for its state. The pane is static text, so the spinner becomes its still glyph.
 */
export function stageLines(item: HomeDispatchInboxItem, bodyColumns: number): PaneSpan[][] {
  const lines = workflowLines(item, Math.max(16, bodyColumns - 2), bodyColumns);
  const drawn = lines.length > 0 ? lines : [[span(item.state, "meta")]];
  return drawn.map((line) => [
    span("  "),
    ...line.map((part) => (part.text.includes(RUNNING_GLYPH) ? span(part.text.replaceAll(RUNNING_GLYPH, RUNNING_STILL), part.role) : part)),
  ]);
}
