import type { HomeDispatchTranscript } from "@shared/home-dispatch.ts";
import type { ToolCall, TranscriptMessage, TurnOrigin } from "@shared/types.ts";
// The dashboard's own rules for folding tool-only turns and naming a tool call's target, so the pane
// and the dashboard never disagree.
import { toolChip, toolLineTarget, transcriptRows } from "@shared/transcript-tools.ts";
import { plain } from "../../mod/pane/text.ts";

type Message = HomeDispatchTranscript["messages"][number];

/**
 * A followed conversation as the blocks the pane draws, oldest first. Pure data: the drawing decides
 * that a prompt sits on the person's accent rail, a reply on the agent's grey rail as markdown, and
 * a tool call in the tool colour beneath it.
 *
 * - `prompt`: a user turn. `author` is null for the person, else who the daemon says sent it.
 * - `reply`: an assistant turn's words, as markdown.
 * - `tool`: one tool call, its name and what it acted on.
 * - `more`: the rest of a long run of tool calls, as a count.
 * - `launch`: where "Added by Mission Control" goes, under the turn that started a dispatched task.
 *   The card's contents are read separately (`GET .../launch-context`), so this only places it.
 */
export type TranscriptBlock =
  | { kind: "prompt"; id: string; author: string | null; text: string }
  | { kind: "reply"; id: string; markdown: string }
  | { kind: "tool"; id: string; name: string; target: string | null }
  | { kind: "more"; id: string; count: number }
  | { kind: "launch"; id: string }
  /** Older turns left out to stay inside one drawing's budget. */
  | { kind: "earlier"; id: string; count: number };

/** Whether `message` is the turn Mission Control composed to start a dispatched task. */
export function isLaunchTurn(message: object): boolean {
  // Read structurally: the wire's turns are loose records, and `presentation` is advisory on them.
  const presentation = "presentation" in message ? message.presentation : undefined;
  return typeof presentation === "object" && presentation !== null && "kind" in presentation && presentation.kind === "launch";
}

/** A run of tool calls longer than this shows its first few and then one "N more" block. */
export const TOOLS_SHOWN_PER_RUN = 4;

/**
 * Characters of words the transcript draws at most. The engine draws at most 100,000 characters of
 * markdown in one drawing; this leaves room for the rest of the pane.
 */
export const TRANSCRIPT_CHAR_BUDGET = 60_000;

/**
 * Who wrote a user turn: null for the person. Every `TurnOrigin` is a non-human author the daemon
 * attributed, so the pane never credits the person with words they did not write.
 */
export function promptAuthor(origin: TurnOrigin | undefined): string | null {
  switch (origin) {
    case undefined:
      return null;
    case "foreman":
      return "Foreman";
    case "workflow":
      return "Workflow";
    case "resident":
      return "Resident";
    case "session":
      return "Another session";
    case "harness":
      return "Mission Control";
    default:
      // The wire schema is loose, so a newer daemon can send an origin this build has not met. It is
      // still not the person: say who, plainly.
      return plain(String(origin));
  }
}

/**
 * A tool's name as an agent TUI shows it: the tool's own name (`Read`, `Bash`), or `server:tool`
 * for an MCP tool, whose raw `mcp__server__tool` name says less.
 */
export function toolName(tool: ToolCall): string {
  return tool.name.startsWith("mcp__") ? toolChip(tool).name : plain(tool.name);
}

/** What the call acted on, uncapped (the drawing truncates it to the pane), or null when it says nothing. */
export function toolTarget(tool: ToolCall): string | null {
  const target = toolLineTarget(tool);
  return target ? plain(target) : null;
}

function toolBlocks(id: string, tools: readonly ToolCall[]): TranscriptBlock[] {
  const shown: TranscriptBlock[] = tools
    .slice(0, TOOLS_SHOWN_PER_RUN)
    .map((tool, i) => ({ kind: "tool", id: `${id}:tool:${i}`, name: toolName(tool), target: toolTarget(tool) }));
  const hidden = tools.length - TOOLS_SHOWN_PER_RUN;
  if (hidden > 0) shown.push({ kind: "more", id: `${id}:more`, count: hidden });
  return shown;
}

/** Strips what a terminal could interpret, keeping newlines and tabs, which markdown needs. */
function cleanText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]?|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").trim();
}

/**
 * The conversation as TUI blocks, the latest that fit `budget` characters of words. Consecutive
 * tool-only turns fold into one run (the dashboard's rule), and a long run is cut to its first few
 * calls plus a count, so a busy agent's work does not push its words off the pane.
 */
export function transcriptBlocks(messages: readonly Message[], budget: number = TRANSCRIPT_CHAR_BUDGET): TranscriptBlock[] {
  const turns: TranscriptBlock[][] = [];
  for (const row of transcriptRows([...messages])) {
    if (row.kind === "tools") {
      turns.push(toolBlocks(row.id, row.tools));
      continue;
    }
    const message: TranscriptMessage = row.message;
    const text = cleanText(message.text);
    const blocks: TranscriptBlock[] = [];
    if (message.role === "user" && isLaunchTurn(message)) {
      // The person's own request, as the dashboard draws it; the rest of the composed prompt is in the
      // card beneath. A launch with no request of the person's draws the card alone.
      const request = message.presentation?.kind === "launch" && message.presentation.displayText ? cleanText(message.presentation.displayText) : "";
      if (request) blocks.push({ kind: "prompt", id: message.id, author: null, text: request });
      blocks.push({ kind: "launch", id: `${message.id}:launch` });
    } else if (message.role === "user") {
      if (text) blocks.push({ kind: "prompt", id: message.id, author: promptAuthor(message.origin), text });
    } else if (text) {
      // One reply longer than the whole budget is cut, so the drawing stays under the engine's cap.
      const markdown = text.length > budget ? `${text.slice(0, budget)}\n\n… (cut here; the rest is in Mission Control)` : text;
      blocks.push({ kind: "reply", id: message.id, markdown });
    }
    blocks.push(...toolBlocks(message.id, message.tools));
    if (blocks.length > 0) turns.push(blocks);
  }

  // Keep the latest turns whose words fit the budget; a turn is never split.
  let spent = 0;
  let first = turns.length;
  while (first > 0) {
    const cost = turns[first - 1]!.reduce((sum, block) => sum + weight(block), 0);
    if (spent + cost > budget && first < turns.length) break;
    spent += cost;
    first -= 1;
  }
  const kept = turns.slice(first).flat();
  return first > 0 ? [{ kind: "earlier", id: "earlier", count: first }, ...kept] : kept;
}

function weight(block: TranscriptBlock): number {
  switch (block.kind) {
    case "prompt":
      return block.text.length;
    case "reply":
      return block.markdown.length;
    case "tool":
      return block.name.length + (block.target?.length ?? 0);
    case "more":
    case "earlier":
    case "launch":
      // An opened launch card's text has its own budget (`LAUNCH_SECTION_CHAR_BUDGET`).
      return 16;
  }
}
