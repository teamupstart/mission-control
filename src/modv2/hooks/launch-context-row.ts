import { atom, read, update } from "claude-code";
import type { EngineInterface, RenderElement } from "claude-code";
import type { BandElements } from "./launch-band-draw.ts";
import { answerFrom, drawLaunchRow, LAUNCH_CONTEXT_TOOL, toggled } from "./launch-context-row-draw.ts";

export { emptiedResult, KEEP_OPEN, LAUNCH_CONTEXT_TOOL, toggled } from "./launch-context-row-draw.ts";

/**
 * The `get_launch_context` tool call's row (`ui.render` on `ToolUse` and `ToolResult`). The `ToolUse` row
 * is redrawn as one collapsed line per part, from the `output` its event carries; the `ToolResult` row
 * under it, which would print the same answer as raw JSON, is drawn empty once the row above has drawn
 * the answer. Both read one parse of the same result, so one never draws without the other. Display
 * only: the model received the stored result in full, and it is never rewritten.
 *
 * A call still running, one that errored or was interrupted, a result that is not the daemon's answer
 * and any failure here all return the row untouched, so Claude Code draws it as it always does.
 */

const rowAtom = atom({ plugin: "mission-controller", key: "launch-context-row" } as const, { open: [] as string[] }, { shape: "launch-context-row-1" });

/** The parts of a `ToolUse` row the drawing reads. */
export interface LaunchRowView {
  tool: string;
  toolUseId: string;
  isRunning: boolean;
  isErrored: boolean;
  isInterrupted: boolean;
  isExpanded: boolean;
  output: unknown;
}

/** Whether the row's call has an answer to draw. */
const settled = (view: Pick<LaunchRowView, "isRunning" | "isErrored" | "isInterrupted">): boolean => !view.isRunning && !view.isErrored && !view.isInterrupted;

/**
 * The redrawn `ToolUse` row, or `null` when it is not this tool's, has no answer yet, or the answer cannot
 * be read: the caller then lets Claude Code draw the row.
 */
export async function launchContextRow($: EngineInterface, ui: BandElements, view: LaunchRowView): Promise<RenderElement | null> {
  try {
    if (view.tool !== LAUNCH_CONTEXT_TOOL || !settled(view)) return null;
    const answer = answerFrom(view.output);
    if (answer === null) return null;
    const stored = await read($, rowAtom);
    return drawLaunchRow({
      els: ui,
      answer,
      isExpanded: view.isExpanded,
      open: new Set(stored.open),
      toolUseId: view.toolUseId,
      onToggle: (key) => void update($, rowAtom, (s) => ({ open: toggled(s.open, key) })).catch(() => undefined),
    }) as RenderElement;
  } catch {
    return null;
  }
}
