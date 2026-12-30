import { stripVTControlCharacters } from "node:util";
import type { V2CommandPart } from "@shared/workflow-v2/details.ts";
import type { LocalInspectorFinding } from "@shared/inspector-review.ts";
import { workflowCommandName, type WorkflowCheckSlot, type PublishedWorkflowGraph } from "@shared/workflow.ts";
import { scrubSecrets } from "../util/scrub-secrets.ts";
import type { V2Files } from "./files.ts";
import type { ResultRow } from "./store.ts";

// What a Command's row remembers beside its outcome (`parts_json`), and how runs are counted.

export interface CommandParts {
  /** It really ran, so it used one of the runs the Command is allowed. */
  ran?: true;
  /** You chose Try again on its card, which allows this one more. */
  again?: true;
  /** The command it ran, when this repository turned out not to have what that needs. */
  misfit?: string[];
  /** The session has since set another command, so that run doesn't count. */
  forgiven?: true;
  /** One entry for each repository it ran in. */
  repos?: V2CommandPart[];
  /** Local Inspector's open findings, for its next round. */
  open?: LocalInspectorFinding[];
}

export const partsOf = (row: Pick<ResultRow, "parts">): CommandParts => (row.parts as CommandParts | null) ?? {};

export function slotOfNode(graph: PublishedWorkflowGraph, nodeId: string): WorkflowCheckSlot | null {
  const node = graph.nodes.find((item) => item.id === nodeId);
  return node?.kind === "check" ? node.slot : null;
}

/** How often a slot's Command ran in this run, not counting `row` itself. All rounds share it. */
export function runsUsed(rows: readonly ResultRow[], graph: PublishedWorkflowGraph, slot: WorkflowCheckSlot, row: Pick<ResultRow, "id">): number {
  return rows.filter((other) => {
    const { ran, forgiven } = partsOf(other);
    return other.id !== row.id && ran && !forgiven && slotOfNode(graph, other.nodeId) === slot;
  }).length;
}

/** What a run calls a Command, on its page and in what the session reads. */
export function commandMemberName(slot: WorkflowCheckSlot): string {
  if (slot === "coderabbit") return "CodeRabbit";
  const name = workflowCommandName(slot);
  return slot === "inspector" ? name : `${name[0]!.toUpperCase()}${name.slice(1)} Command`;
}

export const times = (count: number): string => (count === 1 ? "once" : count === 2 ? "twice" : `${count} times`);

/** How much of a Command's output is kept, and how much of its end the session and the judges get. */
export const OUTPUT_BYTES = 64 * 1_024;
export const OUTPUT_TAIL = 4_000;

/** The end of a text, from the start of a line where there is one. */
export function tailOf(text: string, most = OUTPUT_TAIL): string {
  if (text.length <= most) return text;
  const cut = text.slice(-most);
  const line = cut.indexOf("\n");
  return line >= 0 && line < most / 4 ? cut.slice(line + 1) : cut.replace(/^[\udc00-\udfff]/, "");
}

/** The end of a text in at most so many bytes, from the start of a character. */
export function lastBytes(text: string, most: number): string {
  const data = Buffer.from(text);
  if (data.length <= most) return text;
  let start = data.length - Math.max(0, most);
  while ((data[start]! & 0xc0) === 0x80) start += 1;
  return data.subarray(start).toString("utf8");
}

/** Keep what a Command printed. When that fails, what it said and that it ran still count. */
export function keepOutput(files: V2Files, data: Buffer): { outputRef: string | null; lost: string[] } {
  if (data.length === 0) return { outputRef: null, lost: [] };
  try {
    return { outputRef: files.write(data), lost: [] };
  } catch (error) {
    console.error("workflows v2: a Command's output could not be stored", error);
    return { outputRef: null, lost: ["Its full output couldn't be saved on this computer."] };
  }
}

/** Keep a list of findings: its start, up to a whole character, and a note when some of it didn't fit. */
export function keepFindings(files: V2Files, text: string): { outputRef: string | null; lost: string[] } {
  const data = Buffer.from(text);
  if (data.length <= OUTPUT_BYTES) return keepOutput(files, data);
  let end = OUTPUT_BYTES;
  while ((data[end]! & 0xc0) === 0x80) end -= 1;
  const kept = keepOutput(files, data.subarray(0, end));
  return kept.outputRef ? { ...kept, lost: ["Its output was too long, so only the first 64 KB is kept."] } : kept;
}

/** Printed text without colours, other control characters and secrets, so it can be typed and shown. */
export function plainOutput(text: string): string {
  const plain = stripVTControlCharacters(text).replace(/\r\n?/g, "\n");
  // oxlint-disable-next-line no-control-regex
  return scrubSecrets(plain.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ""));
}

/** A reason from the shared Command code, ended once. On a Mac some already end in a full stop. */
export const sentence = (reason: string): string => (reason.endsWith(".") ? reason : `${reason}.`);

/** What a finished Command says about itself, for the judges and `get_workflow_run`. */
export function outputTail(files: V2Files, row: Pick<ResultRow, "outputRef">): string {
  return tailOf(files.read(row.outputRef)?.toString("utf8") ?? "").trim();
}
