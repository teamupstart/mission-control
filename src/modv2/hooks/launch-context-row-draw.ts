import type { RenderChildren, RenderElement } from "claude-code";
import {
  HomeDispatchLaunchContextCandidatesSchema,
  HomeDispatchTaskLaunchContextSchema,
  type HomeDispatchLaunchContextCandidates,
  type HomeDispatchTaskLaunchContext,
} from "@shared/home-dispatch.ts";
import { launchPartViews, renderCandidatesText, type LaunchPartView } from "@shared/launch-context-view.ts";
import { BRAND } from "./banner.ts";
import type { BandElements } from "./launch-band-draw.ts";

/**
 * The row for the `get_launch_context` tool call (`mcp__mission-control__get_launch_context`), as Claude Code
 * draws it for the person. Display only: the model is handed the tool result untouched and in full, and the
 * stored result is never rewritten. Every part of the answer is one collapsed header line ("▸ Shapers · 2 ran,
 * 1 skipped"); where the surface takes clicks (fullscreen) a part opens on press. Ctrl+O and `--verbose` set
 * `isExpanded`, which shows every part in full at once. That is the expand-all path in the classic renderer,
 * which takes no mouse clicks, so it is what most operators use.
 *
 * Nothing here words a part: the header and the lines come from `@shared/launch-context-view.ts`, the same text
 * `mctl describe` prints. A result that is not the daemon's answer draws as Claude Code draws it.
 */

export const LAUNCH_CONTEXT_TOOL = "mcp__mission-control__get_launch_context";

/** What a row's result held: the answer, or the candidates when no task was named or the name fit several. */
export type LaunchRowAnswer =
  | { kind: "read"; read: HomeDispatchTaskLaunchContext }
  | { kind: "candidates"; candidates: HomeDispatchLaunchContextCandidates };

/** The text of a tool result as the row event carries it: a string, content blocks, or `{ content: [...] }`. */
function textOf(output: unknown): string | null {
  if (typeof output === "string") return output;
  const blocks = Array.isArray(output)
    ? output
    : output !== null && typeof output === "object" && Array.isArray((output as { content?: unknown }).content)
      ? (output as { content: unknown[] }).content
      : null;
  if (blocks === null) return null;
  const texts = blocks.flatMap((block) => (block !== null && typeof block === "object" && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string" ? [(block as { text: string }).text] : []));
  return texts.length === 0 ? null : texts.join("\n");
}

/** The daemon's answer in a row's `output`, or null whenever it cannot be read: the row then draws as Claude Code draws it. */
export function answerFrom(output: unknown): LaunchRowAnswer | null {
  try {
    const text = textOf(output);
    if (text === null) return null;
    const json: unknown = JSON.parse(text);
    const read = HomeDispatchTaskLaunchContextSchema.safeParse(json);
    if (read.success) return { kind: "read", read: read.data };
    const candidates = HomeDispatchLaunchContextCandidatesSchema.safeParse(json);
    return candidates.success ? { kind: "candidates", candidates: candidates.data } : null;
  } catch {
    return null;
  }
}

/** The row's title line as plain text (what a test or a screen reader gets). */
export function titleLine(answer: LaunchRowAnswer): string {
  if (answer.kind === "candidates") return `Mission Control · launch context · ${answer.candidates.reason === "missing" ? "which task?" : "which of these tasks?"}`;
  const { task } = answer.read;
  return `Mission Control · launch context · ${task.callSign ?? task.title}`;
}

/** One part's header as plain text: the glyph, the label and its summary. */
export function headerLine(view: LaunchPartView, open: boolean): string {
  return `${open ? "▾" : "▸"} ${view.label}${view.summary === "" ? "" : ` · ${view.summary}`}`;
}

/** The key one part's open state is kept under. */
export const partKey = (toolUseId: string, view: Pick<LaunchPartView, "part">): string => `${toolUseId}:${view.part}`;

export interface RowDrawing {
  els: BandElements;
  answer: LaunchRowAnswer;
  /** Ctrl+O or `--verbose`: every part in full, with no header to press. */
  isExpanded: boolean;
  /** Part keys (`partKey`) the person opened. */
  open: ReadonlySet<string>;
  toolUseId: string;
  onToggle: (key: string) => void;
}

function partTree(d: RowDrawing, view: LaunchPartView): unknown {
  const { els } = d;
  const key = partKey(d.toolUseId, view);
  const shown = d.isExpanded || d.open.has(key);
  const header = headerLine(view, shown);
  const body = shown && view.lines.length > 0 ? [els.Text({ dimColor: true, children: view.lines.join("\n") })] : [];
  // A surface with no buttons keeps every part collapsed; Ctrl+O shows them all.
  const line = els.Button !== undefined && !d.isExpanded
    ? els.Button({ key: `${key}:toggle`, label: `${shown ? "Hide" : "Show"} ${view.label}`, onPress: () => d.onToggle(key), children: [els.Text({ dimColor: true, children: header })] })
    : els.Text({ dimColor: true, children: header });
  return els.Box({ key, flexDirection: "column", children: [line, ...body] as RenderChildren[] });
}

/** The whole row: a title, then each part as one line, opened or not. */
export function drawLaunchRow(d: RowDrawing): unknown {
  const { els, answer } = d;
  const title = els.Text({ bold: true, color: BRAND.amber, children: titleLine(answer) });
  if (answer.kind === "candidates") {
    return els.Box({ key: "launch-context-row", flexDirection: "column", children: [title, els.Text({ dimColor: true, children: renderCandidatesText(answer.candidates).join("\n") })] });
  }
  const notice = answer.read.notice === null ? [] : [els.Text({ dimColor: true, children: answer.read.notice })];
  return els.Box({ key: "launch-context-row", flexDirection: "column", children: [title, ...notice, ...launchPartViews(answer.read).map((view) => partTree(d, view))] as RenderChildren[] });
}

/** How many opened parts the row keeps. */
export const KEEP_OPEN = 60;

/** The parts of a `ToolResult` row the drawing reads. */
export interface LaunchResultView {
  tool: string;
  isErrored: boolean;
  output: unknown;
}

/** Adds or removes `key`, keeping the newest `KEEP_OPEN`. Pure, so a test covers it under node. */
export function toggled(open: readonly string[], key: string): string[] {
  return open.includes(key) ? open.filter((k) => k !== key) : [...open, key].slice(-KEEP_OPEN);
}

/**
 * The `ToolResult` row: empty when its answer is the one the row above drew, `null` (Claude Code's own
 * drawing) otherwise. An errored result keeps its error text.
 */
export function emptiedResult(ui: BandElements, view: LaunchResultView): RenderElement | null {
  try {
    if (view.tool !== LAUNCH_CONTEXT_TOOL || view.isErrored || answerFrom(view.output) === null) return null;
    return ui.Box({ key: "launch-context-result", children: [] }) as RenderElement;
  } catch {
    return null;
  }
}
