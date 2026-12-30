import { writtenReplyReceipt } from "@shared/voice-direct-answers.ts";
import { readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Session, ToolCall, TranscriptMessage } from "@shared/types.ts";
import { TURN_END_TAIL_BYTES, lastTurnEnd, turnFailureOf } from "../turn-end.ts";
import type { EmitReplyRecord, TranscriptSpec, TurnEnd } from "../types.ts";
import { jsonlMessages, jsonlReplyEvidence } from "../../transcript.ts";
import { TOOL_INPUT_CAP } from "../claude/transcript.ts";
import { piTurnFailure } from "./sdk-errors.ts";
import { piPassiveRead } from "./meta.ts";
import { readRange, readTailLines } from "../../util/file-tail.ts";

// Pi's session transcript: where it lives, and what one of its records means.
//
// pi writes one JSON record per line to
// ~/.pi/agent/sessions/--<cwd>--/<filename-safe-ISO-ts>_<uuid>.jsonl - project-keyed like
// Claude. One aborted record can produce partial content and a separate interrupt marker. The byte
// windowing over the file is format-agnostic and lives in `transcript.ts`; this module
// supplies the two things only pi can answer - which file, and what a line says - and
// assembles them into the `transcript` capability. Because that capability is non-null with
// `messages`, `GOAL_UNSUPPORTED.pi` is null (paired, `harness-transcript.test.ts`).

/**
 * Root of pi's per-project session store, resolved the way pi resolves it.
 *
 * A FUNCTION rather than a module-load constant, and it reads `PI_CODING_AGENT_DIR` -
 * pi's own `getAgentDir()` honours that variable before falling back to `~/.pi/agent`, so a
 * constant computed from `homedir()` alone reports the wrong directory for every operator
 * who has set it, on both runtimes. The managed driver made that visible: it reports the
 * exact file pi is writing, and the search below was looking somewhere else entirely.
 */
function piSessionsDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR;
  return configured
    ? join(configured.replace(/^~(?=$|[/\\])/, homedir()), "sessions")
    : join(homedir(), ".pi", "agent", "sessions");
}

/**
 * pi's cwd -> project-dir encoding, taken verbatim from its `session-manager.js`:
 * strip a leading slash, replace `/ \ :` with `-`, wrap in `--`. Note dots are NOT replaced,
 * unlike Claude, which replaces every non-alphanumeric - a `.treehouse` worktree keeps its dot.
 */
export function piProjectDir(cwd: string, sessionsDir = piSessionsDir()): string {
  const safe = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(sessionsDir, safe);
}

interface SessionFile {
  path: string;
  id: string;
  createdAt: number;
}

function sessionFileTimestamp(value: string): number {
  const sanitized =
    /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3}Z)$/.exec(value);
  return Date.parse(
    sanitized
      ? `${sanitized[1]}:${sanitized[2]}:${sanitized[3]}.${sanitized[4]}`
      : value,
  );
}

function sessionFiles(dir: string): SessionFile[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const files: SessionFile[] = [];
  for (const name of entries) {
    const match =
      /^(.+)_([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i.exec(name);
    if (!match) continue;
    const createdAt = sessionFileTimestamp(match[1]!);
    if (Number.isNaN(createdAt)) continue;
    files.push({ path: join(dir, name), id: match[2]!, createdAt });
  }
  return files;
}

function exactSessionFile(files: SessionFile[], agentSessionId: string): SessionFile | null {
  const matches = files.filter((file) => file.id === agentSessionId);
  return matches.length === 1 ? matches[0]! : null;
}

export function piSessionFileForIdentity(
  cwd: string,
  agentSessionId: string,
  sessionsDir = piSessionsDir(),
): string | null {
  return exactSessionFile(sessionFiles(piProjectDir(cwd, sessionsDir)), agentSessionId)?.path ?? null;
}

export function locatePiTranscript(s: Pick<Session, "transcriptPath" | "agentSessionId" | "cwd">, sessionsDir = piSessionsDir()): string | null {
  if (!s.cwd || !s.agentSessionId) return null;

  // An extension reports the exact path, including custom Pi homes. Validate its header
  // before accepting it; a stale/mismatched hint must not attribute another session's cost.
  if (s.transcriptPath) {
    try {
      const head = readRange(s.transcriptPath, 0, 16 * 1024).toString("utf8");
      const newline = head.indexOf("\n");
      if (newline < 0) return null;
      const header = JSON.parse(head.slice(0, newline));
      return header.type === "session" && header.id === s.agentSessionId &&
        typeof header.cwd === "string" && realpathSync(header.cwd) === realpathSync(s.cwd)
        ? s.transcriptPath : null;
    } catch { return null; }
  }
  const files = sessionFiles(piProjectDir(s.cwd, sessionsDir));
  const match = exactSessionFile(files, s.agentSessionId);
  return match && !files.some((file) => file.createdAt > match.createdAt) ? match.path : null;
}

/**
 * Normalize one pi `toolCall` content part into a `ToolCall`, mirroring Claude's `toolCall`:
 * an input that serializes to nothing meaningful carries no `input` at all.
 *
 * `toolCall` and its `name`/`arguments` fields are pi-ai's own `ToolCall` content part
 * (`@earendil-works/pi-ai`, `types.d.ts`), captured verbatim in `PI_TOOL_SESSION_LINES`.
 * Getting the discriminator wrong is not a dropped chip but a dropped TURN: an assistant
 * turn that only calls a tool has no text, so an unrecognized part leaves nothing to render
 * and the whole invocation disappears from the conversation and the activity rail. `tool_call`
 * - the snake_case name pi uses for its EXTENSION EVENT, not for this part - was read here
 * until it was measured against a session that had actually driven a tool.
 */
function piToolCall(block: Record<string, unknown>): ToolCall {
  const name = String(block.name ?? "tool");
  let json: string | undefined;
  try {
    json = JSON.stringify(block.arguments);
  } catch {
    return { name };
  }
  if (!json || json === "{}" || json === "null") return { name };
  return { name, input: json.length > TOOL_INPUT_CAP ? `${json.slice(0, TOOL_INPUT_CAP)}…` : json };
}

/** Decode native messages and tool-result ancestry before either reader filters them. */
function decodePiRecord(o: unknown) {
  if (!o || typeof o !== "object") return null;
  const rec = o as Record<string, unknown>;
  if (rec.type !== "message") return null;
  const m = rec.message as Record<string, unknown> | undefined;
  if (!m || typeof m !== "object") return null;
  const role = m.role;
  const parentId = typeof rec.id === "string" && rec.id && (typeof rec.parentId === "string" || rec.parentId === null)
    ? rec.parentId : undefined;
  if (role === "toolResult" && parentId !== undefined) return { kind: "link" as const, id: String(rec.id), parentId };
  if (role !== "user" && role !== "assistant") return null;

  let text = "";
  const tools: ToolCall[] = [];
  const content = m.content;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    for (const b of content) {
      if (typeof b === "string") {
        text += b;
      } else if (b && typeof b === "object") {
        const block = b as Record<string, unknown>;
        if (block.type === "text") text += String(block.text ?? "");
        else if (block.type === "toolCall") tools.push(piToolCall(block));
      }
    }
  }
  text = text.trim();
  const ts = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) || 0 : 0;
  const id = typeof rec.id === "string" ? rec.id : `${role}-${ts}-${text.length}`;
  const final = role === "assistant" && typeof rec.id === "string" && !!rec.id && m.stopReason === "stop" && !!text && !tools.length;
  return { kind: "message" as const, role: role as "user" | "assistant", id, ts, text, tools, parentId, final,
    stopReason: m.stopReason, errorMessage: m.errorMessage, provider: m.provider, model: m.model, apiBaseUrl: m.baseUrl };
}

function piReplyEvidence(o: unknown, emit: EmitReplyRecord) {
  const record = decodePiRecord(o);
  if (!record) return;
  if (record.kind === "link") { emit(record); return; }
  const { id, role, text, parentId, final } = record;
  const provider = role === "assistant" && typeof record.provider === "string" && record.provider.trim() ? record.provider.trim() : null;
  const model = role === "assistant" && typeof record.model === "string" && record.model.trim() ? record.model.trim() : null;
  const endpoint = role === "assistant" && typeof record.apiBaseUrl === "string" && record.apiBaseUrl.trim() ? record.apiBaseUrl.trim() : null;
  const generation = role === "assistant" && (provider || model || endpoint)
    ? { provider, model, ...(endpoint ? { endpoint } : {}) }
    : undefined;
  emit({ kind: "message", id, role, text, parentId, final, ...(generation ? { generation } : {}) });
  if (role === "assistant" && record.stopReason === "aborted") emit({ kind: "abort" });
}

export function piToMessages(o: unknown): TranscriptMessage[] {
  const m = decodePiRecord(o);
  if (!m || m.kind !== "message") return [];
  const { role, id, ts, text, tools } = m;
  const receipt = m.final && writtenReplyReceipt(text);
  const messages: TranscriptMessage[] = text || tools.length ? [
    { id, role, text, tools, ts, ...(receipt && { writtenReplyReceipt: receipt }) },
  ] : [];
  // Pi renders "Operation aborted" from metadata, even when content is empty. Project the
  // same separate user marker as Claude and Codex, after any partial output. Reading the
  // recorded outcome covers both runtimes and direct terminal interrupts on every backend;
  // a successful Escape write alone is not proof that the agent stopped a turn.
  if (role === "assistant" && m.stopReason === "aborted") {
    messages.push({ id: `interrupt:${id}`, role: "user", text: "[Request interrupted by user]", tools: [], ts });
  }
  if (role === "assistant" && m.stopReason === "error") {
    messages.push({ id: `failure:${id}`, role: "assistant", tools: [], ts,
      text: piTurnFailure(typeof m.errorMessage === "string" ? m.errorMessage : null,
        typeof m.provider === "string" ? m.provider : null) });
  }
  return messages;
}

/** Pi's transcript capability: a located JSONL file, read as messages and as runtime meta. */
export const piMessages = jsonlMessages({
  parseBatch: (records) => records.flatMap(record => piToMessages(record)),
  narration: () => null,
});

/** How the newest turn ended. pi writes it as the last assistant message's stop reason. */
export function piTurnEnd(lines: readonly string[]): TurnEnd | null {
  return lastTurnEnd(lines, (record, at) => {
    const message = record.type === "message" ? record.message as { role?: unknown; stopReason?: unknown; errorMessage?: unknown } | undefined : null;
    if (message?.role === "user") return "open";
    if (message?.role !== "assistant") return null;
    switch (message.stopReason) {
      case "error":
        return { failure: turnFailureOf(typeof message.errorMessage === "string" ? message.errorMessage : ""), stopped: false, at };
      case "aborted":
        return { failure: null, stopped: true, at };
      case "stop":
      case "length":
        return { failure: null, stopped: false, at };
      default:
        return "open";
    }
  });
}

export const piTranscript: TranscriptSpec = {
  metaSource: "transcript",
  locate: locatePiTranscript,
  locateByConversation: (session) => piSessionFileForIdentity(session.cwd, session.agentSessionId),
  passiveRead: piPassiveRead,
  turnEnd: (path) => piTurnEnd(readTailLines(path, TURN_END_TAIL_BYTES)),
  // pi has no TodoWrite-style progress tool, so there is no "what's happening now" one-liner
  // to surface - null degrades to showing nothing, which is the right answer for a harness
  // with no such notion.
  messages: { ...piMessages, replyEvidenceAfter: jsonlReplyEvidence(piReplyEvidence) },
  retain: null,
  // pi launches no sub-agents Mission Control can see.
  subagentLaunch: null,
};
