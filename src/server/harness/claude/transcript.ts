import { writtenReplyReceipt } from "@shared/voice-direct-answers.ts";
import { RUN_TASK_TOOL } from "@shared/headless-run-gate.ts";
import { existsSync, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Session, ToolCall, TranscriptAdvisor, TranscriptMessage } from "@shared/types.ts";
import { type TurnStands, lastTurnEnd, turnEndOfFile, turnFailureOf } from "../turn-end.ts";
import type { EmitReplyRecord, TranscriptSpec } from "../types.ts";
import { jsonlMessages, jsonlReplyEvidence } from "../../transcript.ts";
import { readRange } from "../../util/file-tail.ts";
import { conversationText } from "./scaffolding.ts";
import { claudePassiveRead } from "./meta.ts";
import { CLAUDE_PROJECTS_DIR, claudeProjectDir } from "./project-dir.ts";

// Claude Code's session transcript: where it lives, and what one of its records means.
//
// Claude writes one JSON record per line to
// ~/.claude/projects/<encoded-cwd>/<session-id>.jsonl. The byte windowing over that file
// is format-agnostic and lives in `transcript.ts`; this module supplies the two things
// only Claude can answer - which file, and what a line says - and assembles them into the
// `transcript` capability.

const NL = 0x0a; // "\n"

/**
 * Resolve a session's transcript file.
 *
 * The authoritative source is `transcriptPath`, which Claude reports through its
 * hook - the exact file, no derivation, immune to how Claude encodes project
 * dirs and to compaction/resume/rename. As a fallback for a session whose hook
 * predates transcript reporting, we reconstruct Claude's documented layout:
 * the project dir is `claudeProjectDir(cwd)`, and the file is named by the session id.
 *
 * Returns null when neither locates a file (no hook yet, or a session with no id or cwd
 * to derive from). It no longer checks the agent: this function is only reachable
 * THROUGH `HARNESSES.claude`, so a non-Claude session cannot arrive here, and a guard
 * restating that would be the hardcode this migration removes.
 *
 * `projectsDir` is injectable for tests; production uses the default.
 */
export function resolveTranscriptPath(
  session: Pick<Session, "cwd" | "agentSessionId" | "transcriptPath">,
  projectsDir: string = CLAUDE_PROJECTS_DIR,
): string | null {
  if (session.transcriptPath && existsSync(session.transcriptPath)) return session.transcriptPath;
  if (!session.agentSessionId || !session.cwd) return null;
  // Current Claude escapes underscores and spaces too (`claudeProjectDir`). Retain the older
  // spelling for conversations written by older installations.
  for (const dir of new Set([claudeProjectDir(session.cwd, projectsDir), join(projectsDir, session.cwd.replace(/[/.]/g, "-"))])) {
    const derived = join(dir, `${session.agentSessionId}.jsonl`);
    if (existsSync(derived)) return derived;
  }
  return null;
}

/**
 * Per-tool-input cap, mirroring the reviewer's per-message `MSG_CAP` so one call can't
 * blow up a window any more than one long turn can.
 *
 * Sized from the real distribution across this machine's transcripts rather than picked
 * round: `Write` inputs run to a 3.8KB median (a whole file body - worth truncating and
 * no loss, the path leads), while `AskUserQuestion` runs to a 1.4KB median and IS the
 * pending decision. A tighter cap would clip the very asks this exists to surface; on a
 * real 48-turn window (the reviewer's default tail - the route adds a 12-turn head on top)
 * this one costs ~3k extra tokens against a ~1.5k baseline, which is
 * nothing next to the Opus call it lets Foreman answer instead of escalate.
 *
 * Truncation is lossy but safe by construction: it can only ever hide a *later* part of
 * an argument from the denylist, and an unscannable window routes UP (see `hasProse` and
 * backstop 3 in triage.ts), never through.
 */
export const TOOL_INPUT_CAP = 1800;

/**
 * Normalize one `tool_use` block into a `ToolCall`. Inputs that serialize to nothing
 * meaningful (absent, empty object) carry no `input` at all rather than a literal "{}",
 * so the reviewer's window and the card's chips stay clean.
 */
function toolCall(block: Record<string, unknown>): ToolCall {
  const name = String(block.name ?? "tool");
  // The block's own id, which is how the Agent SDK names the call that launched a background
  // sub-agent. Kept only when it is a real string, so a fixture without ids reads as before.
  const id = typeof block.id === "string" && block.id.length > 0 ? { id: block.id } : {};
  let json: string | undefined;
  try {
    // A tool input is plain JSON off disk, but stringify still throws on a cycle and
    // returns undefined for an undefined input - a malformed record must not take the
    // whole window down with it.
    json = JSON.stringify(block.input);
  } catch {
    return { name, ...id };
  }
  if (!json || json === "{}" || json === "null") return { name, ...id };
  return { name, input: json.length > TOOL_INPUT_CAP ? `${json.slice(0, TOOL_INPUT_CAP)}…` : json, ...id };
}

/**
 * Read one `advisor_tool_result` block, or undefined for a shape Claude Code itself ignores.
 *
 * Shapes measured on Claude Code 2.1.317: the CLI writes each content block of an advisor
 * call as its own assistant record - a `server_tool_use` named `advisor` (the call marker,
 * which carries no input and which the CLI does not draw), then this result - and stamps
 * every record of that turn with a top-level `advisorModel`. The result's
 * `content.type` is `advisor_result` (with `text`), `advisor_redacted_result` (encrypted,
 * no text) or `advisor_tool_result_error` (with `error_code`). Either success shape with
 * `stop_reason: "refusal"` is the advisor declining, which the CLI reports instead of the
 * review. Any other content is dropped, as the CLI drops it.
 */
function advisorResult(
  block: Record<string, unknown>,
  rec: Record<string, unknown>,
): TranscriptAdvisor | undefined {
  const content = block.content as Record<string, unknown> | undefined;
  if (!content || typeof content !== "object") return undefined;
  const model = typeof rec.advisorModel === "string" && rec.advisorModel ? rec.advisorModel : null;
  if (content.type === "advisor_tool_result_error") {
    const code = content.error_code;
    return { model, outcome: "error", ...(typeof code === "string" && code ? { errorCode: code } : {}) };
  }
  if (content.type !== "advisor_result" && content.type !== "advisor_redacted_result") return undefined;
  const text = content.type === "advisor_result" && typeof content.text === "string" ? content.text.trim() : "";
  const outcome = content.stop_reason === "refusal"
    ? "declined"
    : content.type === "advisor_result" ? "advised" : "redacted";
  return { model, outcome, ...(text ? { text } : {}) };
}

/** Main-thread native fields shared by the transcript and reply readers. */
interface ClaudeRecord {
  id: string; ts: number; role: "user" | "assistant"; text: string; tools: ToolCall[];
  compactionSummary?: true;
  parentId?: string | null; final?: boolean; toolResult?: boolean; advisor?: TranscriptAdvisor; takenMidTurn?: boolean;
  generation?: { provider?: string | null; model?: string | null; endpoint?: string | null };
  /** Set on a prompt typed through Remote Control (`remoteControlPlatform`): the device it came from. */
  clientPlatform?: string;
}

/**
 * The device a Remote Control prompt was typed on, or null for any other record.
 *
 * Claude Code writes a prompt that reached it from claude.ai/code or the Claude app with
 * `origin: { kind: "human" }` and the device in `clientPlatform` (`"android"` on 2.1.353). A prompt
 * the SDK host wrote (Mission Control's own sends) carries `turnOrigin: "sdk"` and no `origin`. Both
 * carry a `turnAttributionKey`, so that field alone says nothing about who typed. The row is the
 * CLI's own durable record, so the tag survives a daemon restart without anything remembered here.
 */
function remoteControlPlatform(rec: Record<string, unknown>, nested?: Record<string, unknown>): string | null {
  const origin = (nested?.origin ?? rec.origin) as { kind?: unknown } | null | undefined;
  if (!origin || typeof origin !== "object" || origin.kind !== "human") return null;
  const platform = nested?.clientPlatform ?? rec.clientPlatform;
  return typeof platform === "string" && platform.trim() ? platform.trim() : null;
}

/** Locally typed prompts can lack origin metadata and start with a pasted continuation. */
function compactionSummary(rec: Record<string, unknown>): boolean {
  return rec.isCompactSummary === true && rec.turnOrigin !== "human"
    && (rec.origin as { kind?: unknown } | undefined)?.kind !== "human";
}

function decodeClaudeRecord(o: unknown): ClaudeRecord | null {
  if (!o || typeof o !== "object") return null;
  const rec = o as Record<string, unknown>;
  if (rec.isSidechain) return null;
  // Records the CLI injects on its own behalf, marked as such by the CLI. Read here for
  // the same reason `computeSessionActivity` reads it (see `meta.ts`): they are not
  // conversation. They carry no `origin` - the daemon never delivered them, so
  // `injections.ts` has nothing to attribute - which meant they reached the log wearing
  // the human's byline. Across the transcripts on one machine that was 282 image notes,
  // 103 skill payload attachments and 62 copies of "Continue from where you left off.",
  // every one of them rendered as something the operator had said.
  if (rec.isMeta === true) return null;
  if (rec.type === "attachment") {
    return queuedPrompt(rec);
  }
  if (rec.type !== "user" && rec.type !== "assistant") return null;
  const m = rec.message as Record<string, unknown> | undefined;
  if (!m || typeof m !== "object") return null;
  const role = m.role;
  if (role !== "user" && role !== "assistant") return null;

  let text = "";
  const tools: ToolCall[] = [];
  let hasToolResult = false;
  let advisor: TranscriptAdvisor | undefined;
  const content = m.content;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    for (const b of content) {
      if (typeof b === "string") text += b;
      else if (b && typeof b === "object") {
        const block = b as Record<string, unknown>;
        if (block.type === "text") text += String(block.text ?? "");
        else if (block.type === "tool_use") tools.push(toolCall(block));
        else if (block.type === "tool_result") hasToolResult = true;
        else if (block.type === "advisor_tool_result") advisor = advisorResult(block, rec) ?? advisor;
      }
    }
  }
  text = text.trim();
  const parentId = typeof rec.uuid === "string" && rec.uuid && !rec.parent_tool_use_id
    && (typeof rec.parentUuid === "string" || rec.parentUuid === null) ? rec.parentUuid : undefined;
  const final = rec.type === "assistant" && role === "assistant" && typeof rec.uuid === "string" && !!rec.uuid
    && !rec.parent_tool_use_id && m.stop_reason === "end_turn" && !!text && !tools.length && !advisor;
  const model = role === "assistant" && typeof m.model === "string" && m.model.trim() ? m.model.trim() : null;
  const provider = role === "assistant" && typeof rec.provider === "string" && rec.provider.trim()
    ? rec.provider.trim()
    : role === "assistant" && typeof m.provider === "string" && m.provider.trim()
      ? m.provider.trim()
      : null;
  const endpoint = role === "assistant" && typeof rec.apiBaseUrl === "string" && rec.apiBaseUrl.trim()
    ? rec.apiBaseUrl.trim()
    : null;
  const generation = role === "assistant" && (model || provider || endpoint)
    ? { model, provider, ...(endpoint ? { endpoint } : {}) }
    : undefined;
  const clientPlatform = rec.type === "user" && role === "user" && !hasToolResult ? remoteControlPlatform(rec) : null;
  return { ...claudeIdentity(rec, role, text), role, text, tools, parentId, final, advisor,
    ...(role === "user" && compactionSummary(rec) && { compactionSummary: true as const }),
    ...(generation ? { generation } : {}),
    toolResult: role === "user" && hasToolResult && !conversationText(text), ...(clientPlatform ? { clientPlatform } : {}) };
}

function claudeIdentity(rec: Record<string, unknown>, role: string, text: string) {
  const ts = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : 0;
  const id = typeof rec.uuid === "string" ? rec.uuid : `${role}-${ts}-${text.length}`;
  return { id, ts: Number.isNaN(ts) ? 0 : ts };
}

/**
 * A record the CLI writes into the parent chain on its own behalf: a hook result, a reminder,
 * an environment or tool-listing attachment, a meta record, a system note. None is anyone's
 * input, but the next record names it as its parent, so dropping it would cut the chain that
 * attributes a written final to its request. A `queued_command` attachment is the one
 * attachment that can carry someone's words; it is decoded as a message or left out.
 */
function claudeScaffoldLink(o: unknown): { id: string; parentId: string | null } | null {
  if (!o || typeof o !== "object") return null;
  const rec = o as Record<string, unknown>;
  if (rec.isSidechain || rec.parent_tool_use_id || typeof rec.uuid !== "string" || !rec.uuid) return null;
  if (typeof rec.parentUuid !== "string" && rec.parentUuid !== null) return null;
  const attachment = rec.type === "attachment" && (rec.attachment as { type?: unknown } | undefined)?.type !== "queued_command";
  const meta = rec.isMeta === true && (rec.type === "user" || rec.type === "assistant");
  return attachment || meta || rec.type === "system" ? { id: rec.uuid, parentId: rec.parentUuid } : null;
}

function claudeReplyEvidence(o: unknown, emit: EmitReplyRecord) {
  const scaffold = claudeScaffoldLink(o);
  if (scaffold) {
    emit({ kind: "link", ...scaffold });
    return;
  }
  const record = decodeClaudeRecord(o);
  if (!record) return;
  const { id, role, text, parentId, final, takenMidTurn, generation } = record;
  if (record.toolResult) {
    if (parentId !== undefined) emit({ kind: "link", id, parentId });
  } else if (role === "user" && /^\[Request interrupted by user(?: for tool use)?\]$/u.test(text)) {
    emit({ kind: "abort" });
  } else {
    emit({ kind: "message", id, role, text, parentId, final, confirmsUptake: takenMidTurn, ...(generation ? { generation } : {}) });
  }
}

/**
 * The words a person typed (at the terminal or through Remote Control) in this record, or null for
 * everything else: tool results, injected and meta records, notifications, peer messages and summaries.
 */
export function assistantTurnOf(o: unknown): { text: string | null; ended: boolean; calls: string[]; previews: string[] } | null {
  const record = decodeClaudeRecord(o);
  if (record?.role !== "assistant") return null;
  return { text: record.text || null, ended: record.final === true, calls: record.tools.flatMap((tool) => (tool.id && TASK_FILING_TOOL.test(tool.name) ? [tool.id] : [])), previews: dryRunsOf(o) };
}

/** The ids of the calls in a record that only preview. */
function dryRunsOf(o: unknown): string[] {
  const content = (o as { message?: { content?: unknown } } | null)?.message?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: { type?: unknown; id?: unknown; name?: unknown; input?: { dryRun?: unknown } } | null) =>
    block?.type === "tool_use" && block.name === RUN_TASK_TOOL && block.input?.dryRun === true && typeof block.id === "string" ? [block.id] : []);
}

const TASK_FILING_TOOL = /^mcp__mission-control__(?:run_task|dispatch_task)$/;

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: { type?: unknown; text?: unknown } | null) => (part?.type === "text" ? String(part.text ?? "") : "")).join("");
}

/** The tool calls a record answers without an error, each with the text it answered. */
export function succeededCallsOf(o: unknown): Array<{ id: string; text: string }> {
  const content = (o as { type?: unknown; message?: { content?: unknown } } | null)?.message?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: { type?: unknown; tool_use_id?: unknown; is_error?: unknown; content?: unknown } | null) =>
    block?.type === "tool_result" && block.is_error !== true && typeof block.tool_use_id === "string" ? [{ id: block.tool_use_id, text: resultText(block.content) }] : []);
}

export function typedPromptOf(o: unknown): string | null {
  const record = decodeClaudeRecord(o);
  if (!record || record.role !== "user" || record.toolResult || record.compactionSummary) return null;
  const origin = (o as { origin?: { kind?: unknown } | null }).origin;
  if (origin && origin.kind !== "human") return null;
  return conversationText(record.text) || null;
}

export function toMessage(o: unknown): TranscriptMessage | null {
  const record = decodeClaudeRecord(o);
  if (!record || record.toolResult) return null;
  const { role, tools, ts, id, advisor, takenMidTurn, clientPlatform } = record;
  // Claude emits local-command scaffolding as user prose. Hide it in the conversation.
  const text = role === "user" ? conversationText(record.text) : record.text;
  if (!text && !tools.length && !advisor) return null;
  const receipt = record.final && writtenReplyReceipt(text);
  return { id, role, text, tools, ts, ...(advisor && { advisor }), ...(takenMidTurn && { takenMidTurn }),
    ...(record.compactionSummary && { compactionSummary: true as const }),
    ...(receipt && { writtenReplyReceipt: receipt }),
    ...(clientPlatform && { origin: "remote" as const, clientPlatform }) };
}

/**
 * A message the operator sent while a turn was running, or null for any other attachment.
 *
 * Claude Code usually records it only as a `queued_command` attachment on the running turn,
 * with no `user` record. A matching `user` record can follow; `collapseSteerEchoes` draws
 * the pair once. Dropping the attachment hid the operator's words from the log and left the
 * daemon's steer-receipt scan with nothing to match, so a steer Claude was already
 * answering stayed pinned under the log until the turn ended.
 *
 * `commandMode: "prompt"` with no `origin` is what a person typed. The same attachment also
 * carries background-task completions (`task-notification`) and messages from a peer agent
 * (an `origin` naming it); neither is the operator speaking. A Remote Control prompt taken into a
 * running turn may carry `origin: { kind: "human" }` with its device; that is the operator too,
 * typed on their phone, so it is kept and tagged rather than dropped as a peer's.
 */
function queuedPrompt(rec: Record<string, unknown>): ClaudeRecord | null {
  const a = rec.attachment as Record<string, unknown> | undefined;
  if (!a || typeof a !== "object" || a.type !== "queued_command") return null;
  const clientPlatform = remoteControlPlatform(rec, a);
  if (a.commandMode !== "prompt" || (a.origin != null && !clientPlatform)) return null;
  let text = "";
  if (typeof a.prompt === "string") text = a.prompt;
  else if (Array.isArray(a.prompt)) {
    for (const b of a.prompt) {
      if (b && typeof b === "object" && (b as Record<string, unknown>).type === "text") {
        text += String((b as Record<string, unknown>).text ?? "");
      }
    }
  }
  text = text.trim();
  return { ...claudeIdentity(rec, "user", text), role: "user", text, tools: [], takenMidTurn: true,
    ...(clientPlatform ? { clientPlatform } : {}) };
}

// ---- the current TodoWrite narration -------------------------------------

/** Bytes to scan from the tail when extracting the current TodoWrite narration. */
const TODO_TAIL_BYTES = 256 * 1024;

/**
 * Pull the todos array from a JSONL record iff it's a main-thread `TodoWrite`
 * tool call. Returns null for anything else (sidechain records, other tools,
 * non-messages), so callers can tell "not a TodoWrite" from "an empty one".
 */
function todoWriteItems(o: unknown): Array<Record<string, unknown>> | null {
  if (!o || typeof o !== "object") return null;
  const rec = o as Record<string, unknown>;
  if (rec.isSidechain) return null;
  const m = rec.message as Record<string, unknown> | undefined;
  const content = m?.content;
  if (!Array.isArray(content)) return null;
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    const block = b as Record<string, unknown>;
    if (block.type !== "tool_use" || block.name !== "TodoWrite") continue;
    const input = block.input as Record<string, unknown> | undefined;
    if (Array.isArray(input?.todos)) return input.todos as Array<Record<string, unknown>>;
  }
  return null;
}

/**
 * The current TodoWrite narration: the present-
 * tense `activeForm` (falling back to `content`) of the in-progress item in the
 * most recent main-thread TodoWrite. The newest TodoWrite is authoritative, so
 * we stop at the first one found scanning newest-first - if it has nothing in
 * progress, the answer is null (not a stale earlier item). Pure, for testing.
 */
export function latestTodoNarration(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    // Cheap pre-filter: skip lines that can't be a TodoWrite before JSON.parse.
    if (!line || !line.includes("TodoWrite")) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const todos = todoWriteItems(o);
    if (!todos) continue;
    const active = todos.find(
      (t) => t && typeof t === "object" && t.status === "in_progress",
    );
    const form = active?.activeForm ?? active?.content;
    return typeof form === "string" && form.trim() ? form.trim() : null;
  }
  return null;
}

/**
 * Read the tail of a session's transcript and return the current TodoWrite
 * narration (see `latestTodoNarration`), or null when the file is missing/
 * unreadable or has no in-progress todo. Bounded tail read - never parses the
 * whole (potentially multi-MB) transcript.
 */
export function readCurrentTodo(path: string): string | null {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return null;
  }
  const start = Math.max(0, size - TODO_TAIL_BYTES);
  const buf = readRange(path, start, size);
  // Drop a partial first line if we began mid-file, so JSON.parse doesn't choke.
  let from = 0;
  if (start > 0) {
    const nl = buf.indexOf(NL);
    from = nl >= 0 ? nl + 1 : buf.length;
  }
  const text = buf.subarray(from).toString("utf8");
  return latestTodoNarration(text ? text.split("\n") : []);
}

/** `agentId: <id>` as the CLI writes it into an async launch's tool result text. */
const AGENT_ID_LINE = /^agentId: ([^\s(]+)/m;
/**
 * The sentence that opens that result. Required beside the id line, so a result that only
 * mentions an agent - continuing one, say - is never read as launching it.
 */
const ASYNC_LAUNCHED = "Async agent launched successfully.";

/**
 * The background agents a record's tool results report launched, as `[tool_use_id, agentId]`.
 *
 * Claude Code answers an `Agent` call that went to the background with a tool result naming
 * the agent: `toolUseResult` carries `{ status: "async_launched", agentId }` beside the
 * record, and the result text opens "Async agent launched successfully." and carries an
 * `agentId: <id>` line. That agent id is the key of the
 * CLI's task registry - the `task_id` its SDK stream reports - so it joins a launching call to
 * the agent it started by identity. Read from both places, the structured field first; a
 * record naming none yields nothing.
 */
function launchedAgents(o: unknown): Array<[string, string]> {
  if (!o || typeof o !== "object") return [];
  const rec = o as Record<string, unknown>;
  if (rec.type !== "user") return [];
  const content = (rec.message as Record<string, unknown> | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const results = content.filter(
    (b): b is Record<string, unknown> =>
      !!b && typeof b === "object" && (b as Record<string, unknown>).type === "tool_result" &&
      typeof (b as Record<string, unknown>).tool_use_id === "string",
  );
  const structured = rec.toolUseResult as Record<string, unknown> | undefined;
  const out: Array<[string, string]> = [];
  for (const block of results) {
    let agentId: string | null = null;
    // The structured result describes the record's one tool result, never one of several.
    if (results.length === 1 && structured?.status === "async_launched" && typeof structured.agentId === "string") {
      agentId = structured.agentId;
    } else {
      const text = typeof block.content === "string"
        ? block.content
        : Array.isArray(block.content)
          ? block.content.map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : "")).join("\n")
          : "";
      agentId = text.includes(ASYNC_LAUNCHED) ? (AGENT_ID_LINE.exec(text)?.[1] ?? null) : null;
    }
    if (agentId) out.push([block.tool_use_id as string, agentId]);
  }
  return out;
}

/**
 * What one transcript file records about background launches, as far as it has been read.
 *
 * `size` is the byte offset just past the last COMPLETE line indexed; a line still being
 * written is left for the next read to finish. `launches` maps each agent id a launch result
 * named to the call that launched it.
 */
interface LaunchIndex {
  size: number;
  launches: Map<string, string>;
  /** The index's identity: a file replaced under the same path starts a new one. */
  ino: number;
  /** The file's modification time when last read, so an untouched file costs no check. */
  mtimeMs: number;
  /**
   * The last bytes indexed (up to `LAUNCH_TAIL_BYTES`, ending at `size`). A file truncated and
   * rewritten in place keeps its inode and can come back as long as before, so neither tells
   * a rewrite from an append; these bytes do, since an append leaves them where they were.
   */
  tail: Buffer;
}

/** Bytes kept from the end of what was indexed, to recognise the same file on the next read. */
const LAUNCH_TAIL_BYTES = 512;

/** Files whose launch index is kept. Past this the least recently used is dropped. */
const LAUNCH_INDEX_FILES = 32;
/** Bytes read per step. Each step is one awaited read, so the daemon serves others between. */
const LAUNCH_SCAN_CHUNK = 1 << 20;

const launchIndexes = new Map<string, LaunchIndex>();
const launchScans = new Map<string, Promise<LaunchIndex | null>>();
/**
 * What the index has cost since the last reset: scans started (one per `indexLaunches` run
 * that found anything new to read) and bytes read. Kept so the efficiency the lookup claims -
 * appended bytes only, one scan per file at a time - is something a test can measure.
 */
const launchScanCost = { scans: 0, bytes: 0, checked: 0 };

/** The agent-id needle a launch line always carries, checked before any JSON is parsed. */
const AGENT_ID_KEY = Buffer.from("agentId");

/**
 * Bring `path`'s launch index up to the end of the file, reading only what was appended since
 * it was last read - the whole file once, then a few bytes per lookup.
 *
 * Asynchronous by construction: the file is read in `chunkBytes` steps, each one awaited, so
 * a first lookup on a long resident's transcript never holds the daemon's event loop for the
 * whole file, and two lookups on one file share one scan. A file that shrank, was replaced
 * (a new inode), or was rewritten in place (its last indexed bytes changed) is indexed again
 * from its start. That last check reads `LAUNCH_TAIL_BYTES` at most, and only when the file
 * changed since it was indexed.
 */
async function indexLaunches(path: string, chunkBytes: number): Promise<LaunchIndex | null> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(path);
  } catch {
    return null;
  }
  const known = launchIndexes.get(path);
  const untouched = known && known.ino === info.ino && known.size === info.size && known.mtimeMs === info.mtimeMs;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  let index: LaunchIndex | undefined = untouched ? known : undefined;
  if (!index) {
    try {
      handle = await open(path, "r");
    } catch {
      return null;
    }
    // The same file, unless its last indexed bytes now say otherwise.
    if (known && known.ino === info.ino && known.size <= info.size && known.tail.length > 0) {
      const now = Buffer.alloc(known.tail.length);
      const { bytesRead } = await handle.read(now, 0, now.length, known.size - known.tail.length);
      launchScanCost.checked += bytesRead;
      if (bytesRead === now.length && now.equals(known.tail)) index = known;
    } else if (known && known.ino === info.ino && known.size === 0) {
      index = known;
    }
    index ??= { size: 0, launches: new Map(), ino: info.ino, mtimeMs: 0, tail: Buffer.alloc(0) };
  }
  if (index.size < info.size) {
    launchScanCost.scans += 1;
    if (!handle) {
      try {
        handle = await open(path, "r");
      } catch {
        return null;
      }
    }
    try {
      let pos = index.size;
      let carry = Buffer.alloc(0);
      while (pos < info.size) {
        const length = Math.min(chunkBytes, info.size - pos);
        const chunk = Buffer.alloc(length);
        const { bytesRead } = await handle.read(chunk, 0, length, pos);
        if (bytesRead <= 0) break;
        launchScanCost.bytes += bytesRead;
        pos += bytesRead;
        const joined = Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
        let lineStart = 0;
        for (let nl = joined.indexOf(0x0a); nl >= 0; nl = joined.indexOf(0x0a, lineStart)) {
          const line = joined.subarray(lineStart, nl);
          lineStart = nl + 1;
          if (!line.includes(AGENT_ID_KEY)) continue;
          let record: unknown;
          try {
            record = JSON.parse(line.toString("utf8"));
          } catch {
            continue;
          }
          for (const [toolUseId, agentId] of launchedAgents(record)) index.launches.set(agentId, toolUseId);
        }
        carry = joined.subarray(lineStart);
        // Only complete lines are indexed; the next read resumes at the unfinished one.
        const indexedEnd = pos - carry.length;
        if (indexedEnd > index.size) {
          const done = joined.subarray(0, lineStart);
          index.tail = Buffer.concat([index.tail, done]).subarray(-LAUNCH_TAIL_BYTES);
          index.tail = Buffer.from(index.tail);
        }
        index.size = indexedEnd;
      }
    } finally {
      await handle.close();
      handle = null;
    }
  }
  if (handle) await handle.close();
  index.mtimeMs = info.mtimeMs;
  launchIndexes.delete(path);
  launchIndexes.set(path, index);
  while (launchIndexes.size > LAUNCH_INDEX_FILES) {
    const oldest = launchIndexes.keys().next().value;
    if (oldest === undefined) break;
    launchIndexes.delete(oldest);
  }
  return index;
}

/**
 * The tool call that launched background agent `agentId`, as the transcript file records it.
 *
 * The launch's tool result names the agent (`launchedAgents`), and its `tool_use_id` is the
 * call. Read from the file rather than from any batch of turns: the call and its result are
 * written apart, so a live conversation receives them in separate appends and paging can
 * split them, but the file always holds both. The file is indexed incrementally and without
 * blocking (`indexLaunches`), so a lookup for an agent no record names - which must read to
 * the end to say so - costs the bytes appended since the last lookup, not the whole file.
 */
export async function claudeSubagentLaunch(
  path: string,
  agentId: string,
  chunkBytes = LAUNCH_SCAN_CHUNK,
): Promise<string | null> {
  if (!agentId) return null;
  let scan = launchScans.get(path);
  if (!scan) {
    scan = indexLaunches(path, chunkBytes).finally(() => launchScans.delete(path));
    launchScans.set(path, scan);
  }
  const index = await scan;
  return index?.launches.get(agentId) ?? null;
}

/** Forget every launch index and zero its cost. For tests. */
export function resetLaunchIndexes(): void {
  launchIndexes.clear();
  launchScans.clear();
  launchScanCost.scans = 0;
  launchScanCost.bytes = 0;
  launchScanCost.checked = 0;
}

/**
 * Scans started and bytes read by the launch index since the last reset, and separately the
 * bytes read to check that a changed file is still the one indexed. For tests.
 */
export function launchScanCostSoFar(): { scans: number; bytes: number; checked: number } {
  return { ...launchScanCost };
}

/** Claude Code's transcript capability: a located JSONL file, read as messages and as meta. */
const CLAUDE_INTERRUPTED = "[Request interrupted by user";

/**
 * How the newest turn ended. Claude Code writes an error it gave up on as an assistant message
 * marked `isApiErrorMessage`, and a turn you stopped as a user message in brackets.
 */
export function claudeTurnEnd(lines: readonly string[]): TurnStands {
  return lastTurnEnd(lines, (record, at) => {
    if (record.isSidechain || record.isMeta === true || (record.type !== "user" && record.type !== "assistant")) return null;
    const message = record.message as { stop_reason?: unknown; content?: unknown } | undefined;
    if (!message || typeof message !== "object") return null;
    const text = typeof message.content === "string" ? message.content
      : Array.isArray(message.content) ? message.content.map((block: { text?: unknown } | null) =>
        typeof block?.text === "string" ? block.text : "").join("\n") : "";
    if (record.type === "user") {
      // A command Claude Code answered itself starts no turn.
      if (/^\s*<(?:local-command|command-name)/.test(text)) return null;
      return text.trimStart().startsWith(CLAUDE_INTERRUPTED) ? { failure: null, stopped: true, at } : "open";
    }
    if (record.isApiErrorMessage === true) {
      return { failure: turnFailureOf(text, typeof record.error === "string" ? record.error : null), stopped: false, at };
    }
    // Anything else it can stop for ends the turn too: the longest reply, or a refusal.
    const done = typeof message.stop_reason === "string" && message.stop_reason !== "tool_use" && message.stop_reason !== "pause_turn";
    return done ? { failure: null, stopped: false, at } : "open";
  });
}

export const claudeTranscript: TranscriptSpec = {
  metaSource: "transcript",
  locate: (session) => resolveTranscriptPath(session),
  locateByConversation: (session) => resolveTranscriptPath({ ...session, transcriptPath: null }),
  passiveRead: claudePassiveRead,
  turnEnd: (path) => turnEndOfFile(path, claudeTurnEnd),
  messages: { ...jsonlMessages({ parse: toMessage, narration: readCurrentTodo }),
    replyEvidenceAfter: jsonlReplyEvidence(claudeReplyEvidence) },
  matchesUserMessage(sent, recorded) {
    const rendered = conversationText(sent);
    if (recorded === rendered) return true;
    // Unwrapping command-name and command-args leaves the indentation of the XML
    // between them. Only the separator may vary. Preserve every byte of the arguments.
    const command = /^(\/\S+)\n\n/.exec(rendered)?.[1];
    if (!command || !recorded.startsWith(command)) return false;
    const args = recorded.slice(command.length);
    return /^\s/.test(args) && args.trimStart() === rendered.slice(command.length + 2);
  },
  // Locating is two `existsSync` calls off fields the session already carries, so there
  // is nothing worth caching and nothing to prune.
  retain: null,
  subagentLaunch: claudeSubagentLaunch,
};
