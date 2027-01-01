import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writtenReplyReceipt } from "@shared/voice-direct-answers.ts";
import type { ToolCall, TranscriptMessage } from "@shared/types.ts";
import type { EmitReplyRecord, TranscriptMessages, TranscriptSession, TranscriptSpec } from "../types.ts";
import { inspectJsonlLineTopLevelFields, inspectJsonlLineTopLevelFieldsAsync, jsonlMessages, jsonlReplyEvidence } from "../../transcript.ts";
import type { TranscriptSource } from "../../util/file-tail.ts";
import { TOOL_INPUT_CAP } from "../claude/transcript.ts";
import { AGY_FULL_TRANSCRIPT, agyPassiveRead, agySiblingTranscript, agyStep, type AgyStep } from "./meta.ts";

// A Gemini session's history, read from the Antigravity CLI's full transcript file.
//
// THE one locator for an agy session (cross-phase contract: Phase 5 builds on it). Measured on
// 1.5.28 (spike answer 16): every conversation keeps both `transcript.jsonl` (compact: agy
// middle-truncates long fields at ~4 KiB with `<truncated N bytes>` and `truncated_fields`, and
// JSON-stringifies tool-call argument values) and `transcript_full.jsonl` (complete, untruncated
// steps with native JSON tool-call arguments) under
// `<gemini dir>/antigravity-cli/brain/<sessionId>/.system_generated/logs/`. Reading the compact
// file truncates dispatched launch prompts and long replies, which also breaks exact-fingerprint
// launch presentation and operator-request matching - so Mission Control reads
// `transcript_full.jsonl` and upgrades any stored `transcript.jsonl` path to its full sibling
// whenever that sibling exists. The gemini dir is `~/.gemini` unless agy is started with
// `--gemini-dir`, and a launch that does so (`agy-home.ts`) links `antigravity-cli` back to the
// operator's own, so the conversation always lands at the path below and a resume from any launch
// finds it.
//
// The live view comes from the ACP stream, through the driver; this file is history - the
// dashboard's conversation pane, a restart, a resume. Read-only, format-guarded (`agyStep`):
// a line of a shape this build does not know is skipped rather than rendered as a guess.

export { AGY_PASSIVE_TAIL_BYTES, agyContextWindowSize, agyPassiveRead } from "./meta.ts";

/** agy's default gemini dir, `~/.gemini`. Mission Control never writes in it. */
export function agyGeminiDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME?.trim() || homedir(), ".gemini");
}

/** The full, untruncated transcript file of one agy conversation. */
export function agyTranscriptPath(agentSessionId: string, geminiDir = agyGeminiDir()): string {
  return join(geminiDir, "antigravity-cli", "brain", agentSessionId, ".system_generated", "logs", AGY_FULL_TRANSCRIPT);
}

/** Upgrade a stored compact `transcript.jsonl` path to its untruncated sibling when present. */
function preferFullSibling(path: string): string {
  const full = agySiblingTranscript(path, "full");
  return full && existsSync(full) ? full : path;
}

/** The file when it exists, else null: a new conversation has none until its first turn. */
export function locateAgyTranscript(
  session: Pick<TranscriptSession, "agentSessionId" | "transcriptPath">,
  geminiDir = agyGeminiDir(),
): string | null {
  if (session.transcriptPath) {
    const preferred = preferFullSibling(session.transcriptPath);
    if (existsSync(preferred)) return preferred;
  }
  if (!session.agentSessionId || !/^[A-Za-z0-9._-]+$/.test(session.agentSessionId)) return null;
  const path = agyTranscriptPath(session.agentSessionId, geminiDir);
  return existsSync(path) ? path : null;
}

/**
 * The operator's words from a `USER_INPUT` step. agy wraps them in `<USER_REQUEST>` and appends
 * metadata blocks (local time, settings changes) that are agy's, not the operator's.
 */
export function agyUserText(content: string): string {
  const match = /<USER_REQUEST>\n?([\s\S]*)\n?<\/USER_REQUEST>/.exec(content);
  return (match ? match[1]! : content).trim();
}

/**
 * Decode one `tool_calls[].args` map. `transcript_full.jsonl` stores native JSON values, while
 * compact `transcript.jsonl` JSON-encodes every argument value as a string. A record carries no
 * mark of which file it came from, so decode only when every entry is a JSON-encoded string and at
 * least one of them decodes to a string. Compact `JSON.stringify`s a string-typed argument into a
 * quoted string, so a compact call with any such argument always qualifies. A native map whose
 * strings merely look like JSON (`"true"`, `"123"`, a JSON file body) never does, and stays as written.
 */
function decodeAgyToolArgs(args: Record<string, unknown>): Record<string, unknown> {
  const entries = Object.entries(args);
  if (entries.length === 0) return {};
  const decoded: Record<string, unknown> = {};
  let encodedString = false;
  for (const [key, value] of entries) {
    if (typeof value !== "string") return args;
    try {
      decoded[key] = JSON.parse(value);
    } catch {
      return args;
    }
    if (typeof decoded[key] === "string") encodedString = true;
  }
  return encodedString ? decoded : args;
}

/** One `tool_calls` entry, accepting both `transcript_full.jsonl` native args and compact JSON-encoded args. */
function agyToolCall(raw: unknown): ToolCall | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const call = raw as Record<string, unknown>;
  const name = typeof call.name === "string" && call.name.trim() ? call.name.trim() : "tool";
  const args = call.args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return { name };
  const decoded = decodeAgyToolArgs(args as Record<string, unknown>);
  // An MCP call is agy's `call_mcp_tool` naming its server and tool (as the ACP stream does,
  // spike answer 5). It renders under the shared `mcp__<server>__<tool>` name with the tool's
  // own arguments, so the chip and the activity rail read `mission-control:request_input`.
  const server = decoded.ServerName;
  const tool = decoded.ToolName;
  if (name === "call_mcp_tool" && typeof server === "string" && server && typeof tool === "string" && tool) {
    const inner = decoded.Arguments;
    return toolCall(`mcp__${server}__${tool}`, inner && typeof inner === "object" && !Array.isArray(inner) ? inner as Record<string, unknown> : {});
  }
  return toolCall(name, decoded);
}

function toolCall(name: string, input: Record<string, unknown>): ToolCall {
  if (Object.keys(input).length === 0) return { name };
  const json = JSON.stringify(input);
  return { name, input: json.length > TOOL_INPUT_CAP ? `${json.slice(0, TOOL_INPUT_CAP)}…` : json };
}

interface DecodedStep {
  id: string;
  role: "user" | "assistant";
  text: string;
  tools: ToolCall[];
  ts: number;
  final: boolean;
  interrupted: boolean;
}

function decode(step: AgyStep): DecodedStep | null {
  const id = `step-${step.stepIndex}`;
  const content = typeof step.record.content === "string" ? step.record.content : "";
  if (step.type === "USER_INPUT") {
    const text = agyUserText(content);
    return text ? { id, role: "user", text, tools: [], ts: step.ts, final: false, interrupted: false } : null;
  }
  if (step.type !== "PLANNER_RESPONSE") return null;
  const tools = Array.isArray(step.record.tool_calls)
    ? step.record.tool_calls.map(agyToolCall).filter((call): call is ToolCall => call !== null)
    : [];
  const text = content.trim();
  const interrupted = step.status.startsWith("CANCEL") || step.status === "ABORTED";
  if (!text && tools.length === 0 && !interrupted) return null;
  return { id, role: "assistant", text, tools, ts: step.ts, final: !!text && tools.length === 0 && !interrupted, interrupted };
}

/** One transcript line as the messages it renders. */
export function parseAgyRecord(raw: unknown): TranscriptMessage[] {
  const step = agyStep(raw);
  const decoded = step ? decode(step) : null;
  if (!decoded) return [];
  const out: TranscriptMessage[] = [];
  if (decoded.text || decoded.tools.length > 0) {
    const receipt = decoded.final ? writtenReplyReceipt(decoded.text) : null;
    out.push({
      id: decoded.id,
      role: decoded.role,
      text: decoded.text,
      tools: decoded.tools,
      ts: decoded.ts,
      ...(receipt ? { writtenReplyReceipt: receipt } : {}),
    });
  }
  if (decoded.interrupted) {
    out.push({ id: `interrupt:${decoded.id}`, role: "user", text: "[Request interrupted by user]", tools: [], ts: decoded.ts });
  }
  return out;
}

export function parseAgyMessages(records: readonly unknown[]): TranscriptMessage[] {
  return records.flatMap((record) => parseAgyRecord(record));
}

function agyReplyEvidence(raw: unknown, emit: EmitReplyRecord): void {
  const step = agyStep(raw);
  const decoded = step ? decode(step) : null;
  if (!decoded) return;
  if (decoded.text || decoded.tools.length > 0) {
    const rawModel = step && typeof step.record.model === "string" && step.record.model.trim()
      ? step.record.model.trim()
      : null;
    const generation = decoded.role === "assistant" && rawModel
      ? { provider: "google", model: rawModel }
      : undefined;
    emit({
      kind: "message",
      id: decoded.id,
      role: decoded.role,
      text: decoded.text,
      final: decoded.final,
      ...(generation ? { generation } : {}),
    });
  }
  if (decoded.interrupted) emit({ kind: "abort" });
}

const AGY_OVERSIZED_RECORD_FIELDS = new Set(["type", "status"]);

function classifyAgyNonUserFields(inspected: { end: number; fields: Record<string, string | null> } | null): number | null {
  if (!inspected) return null;
  const type = inspected.fields.type;
  if (type === "GENERIC") return inspected.end;
  if (type === "PLANNER_RESPONSE") {
    const status = inspected.fields.status;
    if (status === undefined) return inspected.end;
    if (typeof status === "string") {
      const upper = status.toUpperCase();
      if (!upper.startsWith("CANCEL") && upper !== "ABORTED") return inspected.end;
    }
  }
  return null;
}

/**
 * Verify streamingly that an oversized Gemini transcript line (>16 MiB) is provably incapable
 * of producing a `role: "user"` message, returning the byte offset past its newline. Any
 * `USER_INPUT`, cancelled/aborted `PLANNER_RESPONSE`, unknown type, or malformed line fails closed.
 */
function skipAgyNonUserOversizedRecord(path: TranscriptSource, start: number, size: number): number | null {
  return classifyAgyNonUserFields(inspectJsonlLineTopLevelFields(path, start, size, AGY_OVERSIZED_RECORD_FIELDS, true));
}

async function skipAgyNonUserOversizedRecordAsync(
  path: TranscriptSource,
  start: number,
  size: number,
  shouldAbort?: () => boolean,
): Promise<number | null> {
  const inspected = await inspectJsonlLineTopLevelFieldsAsync(
    path,
    start,
    size,
    AGY_OVERSIZED_RECORD_FIELDS,
    shouldAbort,
    true,
  );
  return classifyAgyNonUserFields(inspected);
}

export const agyMessages: TranscriptMessages = {
  ...jsonlMessages({ parseBatch: (records) => parseAgyMessages(records), narration: () => null }),
  skipNonUserOversizedRecord: skipAgyNonUserOversizedRecord,
  skipNonUserOversizedRecordAsync: skipAgyNonUserOversizedRecordAsync,
  replyEvidenceAfter: jsonlReplyEvidence(agyReplyEvidence),
};

export const geminiTranscript: TranscriptSpec = {
  metaSource: "transcript",
  locate: (session) => locateAgyTranscript(session),
  locateByConversation: (session) => locateAgyTranscript({ agentSessionId: session.agentSessionId, transcriptPath: null }),
  passiveRead: agyPassiveRead,
  // An `ERROR_MESSAGE` step appears in the middle of a turn that then goes on, so it says nothing
  // about how the turn ended.
  turnEnd: null,
  messages: agyMessages,
  // The path is computed from the conversation id, so there is no cache to keep.
  retain: null,
  subagentLaunch: null,
};
