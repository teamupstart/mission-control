import { INSPECTOR_UNIT_REPLY_BYTES } from "@shared/inspector-review.ts";
import { parseContextWindowSize } from "@shared/model.ts";
import {
  INSPECTOR_UNIT_LONG_CONTEXT_QUERY_BYTES,
  INSPECTOR_UNIT_QUERY_BYTES,
  INSPECTOR_UNIT_TOOL_BYTES,
  INSPECTOR_UNIT_TOOL_FRAMING_BYTES,
  PERSONA_WORKLOAD_PROMPT_CHARS,
  REPOSITORY_DEFAULT_BUDGETS,
} from "@shared/repository-access.ts";
import { guidanceReadsForPaths } from "../inspector/brief.ts";
import type { Core, Entry } from "./local-inspector-inventory.ts";
import { requiredSearches } from "./local-inspector-edits.ts";
import { digest, ReviewGap, type Role } from "./local-inspector-ledger.ts";

export interface ReviewCapacity { window: number }

export const DEFAULT_SERIAL_WINDOW = 128_000;
export const LONG_CONTEXT_SERIAL_WINDOW = 512_000;

export function serialCapacity(override?: ReviewCapacity, model?: string | null) {
  if (override?.window !== undefined) {
    return {
      window: override.window,
      tools: INSPECTOR_UNIT_TOOL_BYTES,
      reasoning: 16_000,
      reply: INSPECTOR_UNIT_REPLY_BYTES,
      queryBytes: INSPECTOR_UNIT_QUERY_BYTES,
    };
  }
  const longContext = Boolean(model) && parseContextWindowSize(model).longContext;
  const queryBytes = longContext ? INSPECTOR_UNIT_LONG_CONTEXT_QUERY_BYTES : INSPECTOR_UNIT_QUERY_BYTES;
  return {
    window: longContext ? LONG_CONTEXT_SERIAL_WINDOW : DEFAULT_SERIAL_WINDOW,
    tools: queryBytes + INSPECTOR_UNIT_TOOL_FRAMING_BYTES,
    reasoning: 16_000,
    reply: INSPECTOR_UNIT_REPLY_BYTES,
    queryBytes,
  };
}

// The root and unit hashes depend on the completed plan. Their hex encodings
// have the same length and escaping as this placeholder during packing.
export const sizingDigest = "0".repeat(64);

interface ContentUnit {
  root: string;
  n: number;
  ranges: Core[];
  worktreeAnchors?: Record<string, number>;
}

export interface Anchor {
  path: string;
  byte: number | "absence" | "empty";
}
export interface Source {
  id: string;
  anchor: Anchor;
  ranges?: readonly (readonly [side: Core["side"], start: number, end: number, digest: string, edit: number])[];
  sources?: readonly Source[];
}

export interface Assignment extends Source {
  searches: string[];
  searchEdits?: number[][];
  advisorySearches?: string[];
  omittedDeclarations?: number;
  edges?: { id: string }[];
}

export function contentItem(unit: ContentUnit, entry: Entry, reviewer = false) {
  if (!entry.path || entry.gap) throw new ReviewGap(entry.gap ?? "policy", entry.id);
  const ranges = unit.ranges.filter(r => r.entryId === entry.id);
  const byte = unit.worktreeAnchors?.[entry.id] ?? ranges.find(r => r.side === "new")?.start ?? 0;
  const anchor: Anchor = { path: entry.path, byte: entry.status === "D" ? "absence" : entry.newBytes ? byte : "empty" };
  return {
    id: digest([unit.root, unit.n, entry.id, ranges]), anchor, ...(reviewer ? { searches: [] as string[] } : requiredSearches(entry.path, entry, ranges)),
    group: entry.group, checks: entry.checks, modes: [entry.oldMode, entry.newMode],
    ranges: ranges.map(r => {
      if (r.edit === undefined) throw new ReviewGap("assignment", entry.id);
      return [r.side, r.start, r.end, r.digest, r.edit] as const;
    }),
  };
}

// Only project the provider copy. The unit digest and replay use the full
// child records, including the call IDs nested in inherited resolutions.
export function inspectorPromptJson(value: unknown) {
  return JSON.stringify(value, (key, field) => key === "call" || key === "receipt" ? undefined : field)
    .replaceAll("<", "\\u003c");
}

// Optional paths still cost one query when verifyAbsence reports them missing.
// Child receipts carry the directory assessments. Only content assignments
// need to walk their directory chains. All calls still probe the root.
function guidanceReads(items: Assignment[]) {
  return guidanceReadsForPaths(items.filter(item => !item.sources).map(item => item.anchor.path));
}

export function renderAssignment(promptBytes: number, reviewer: boolean, frame: string, role: Role, items: Assignment[], unitId = sizingDigest,
  toolOutput = "") {
  const prompt = frame + toolOutput + "\n<assignment>\n" + inspectorPromptJson({ unitId, role, items }) + "\n</assignment>";
  const sizing = { promptChars: prompt.length, transportBytes: Buffer.byteLength(JSON.stringify({ prompt })),
    tokenBound: Buffer.byteLength(prompt) };
  const calls = reviewer ? 1 : items.reduce((n, item) => n + item.searches.length + 1, guidanceReads(items));
  const transportLimit = Math.max(256 * 1024, Math.min(PERSONA_WORKLOAD_PROMPT_CHARS, promptBytes * 2));
  // Already delivered tool output is debited from the remaining MCP allowance.
  const gap = calls > REPOSITORY_DEFAULT_BUDGETS.attemptCalls ? "query_budget"
    : sizing.tokenBound > promptBytes + Buffer.byteLength(toolOutput) || sizing.promptChars > PERSONA_WORKLOAD_PROMPT_CHARS ||
      sizing.transportBytes > transportLimit ? "capacity" : null;
  return { prompt, sizing, gap };
}
