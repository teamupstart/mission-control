import { createHash } from "node:crypto";
import { parseRequestLine, writtenReplyReceipt } from "@shared/voice-direct-answers.ts";
import { TURN_END_TAIL_BYTES, lastTurnEnd, turnFailureOf } from "../turn-end.ts";
import type { EmitReplyRecord, TranscriptSession, TranscriptSpec, TurnEnd } from "../types.ts";
import type { ToolCall, TranscriptMessage } from "@shared/types.ts";
import { jsonlMessages, jsonlReplyEvidence } from "../../transcript.ts";
import { readTailLines } from "../../util/file-tail.ts";
import { TOOL_INPUT_CAP } from "../claude/transcript.ts";
import {
  findRolloutForSession,
  readRolloutPassive,
  retainRolloutMeta,
  rolloutBelongsToSession,
} from "./rollout.ts";

// Codex's transcript capability: runtime metadata, AND messages.
//
// This file used to say `messages: null` was its whole point - that a rollout carried the
// model, the reasoning effort and a token count and nothing renderable as conversation.
// That was a claim about the format, and it was wrong: a rollout's `event_msg` records
// carry the conversation's prose verbatim - as `user_message` / `agent_message`, or as
// `item_completed` (see `itemProse`) - and its tool calls arrive as separate
// records that accumulate into a turn of their own. Hence `parseBatch` rather than `parse` -
// a run of calls is several records and one turn, so the grouping needs the whole window
// rather than a line at a time - and hence
// `GOAL_UNSUPPORTED.codex` (`@shared/goal.ts`) is null, which `harness-transcript.test.ts`
// pins against this capability.
//
// The reason the null mattered is still live for any harness that DOES lack a reader:
// answering a window read with `[]` says "this session has said nothing", which no caller
// can tell from the truth, so a capability with nothing to read declines instead.

/**
 * How long to wait before re-scanning the filesystem for a session that hasn't matched
 * a rollout yet. A rollout is found by walking a dated directory tree, so unlike
 * Claude's two `existsSync` calls it is not something to redo every tick.
 */
const RESCAN_MS = 30_000;

/** A cached lookup for one session (path null = looked, none yet). */
interface RolloutBinding {
  cwd: string;
  agentSessionId: string | null;
  path: string | null;
  triedAt: number;
}

/**
 * The cache lives HERE, not in the poller.
 *
 * It was born in `runtime-meta.ts`, which meant the generic loop over every live session
 * carried a `Map<string, CodexBinding>` and a Codex-specific rescan constant. That is the
 * shape this migration exists to remove: a third harness that also has to search for its
 * file would have added a second map beside it, and the poller would have become the
 * place every vendor keeps its state.
 */
const bindings = new Map<string, RolloutBinding>();

/**
 * The rollout path for a session, cached. A found path is reused until the session's cwd
 * or agent session changes; a miss is retried only every `RESCAN_MS`, so a rollout-less session doesn't
 * trigger a filesystem walk every tick.
 */
function locate(s: TranscriptSession): string | null {
  if (s.transcriptPath) {
    // Explicit SDK/hook paths own the same retained metadata as discovered paths.
    // Otherwise retain() drops their verified turn after every poll.
    if (rolloutBelongsToSession(s.transcriptPath, s)) {
      bindings.set(s.id, { cwd: s.cwd ?? "", agentSessionId: s.agentSessionId, path: s.transcriptPath, triedAt: Date.now() });
      return s.transcriptPath;
    }
    // Reject the stale binding, then discover a replacement. A hint that stays stale
    // across polls must not evict that replacement (or its cached discovery miss).
    if (bindings.get(s.id)?.path === s.transcriptPath) bindings.delete(s.id);
  }
  if (!s.cwd) return null;
  const now = Date.now();
  const hit = bindings.get(s.id);
  if (
    hit &&
    hit.cwd === s.cwd &&
    hit.agentSessionId === s.agentSessionId &&
    (hit.path !== null || now - hit.triedAt < RESCAN_MS)
  ) {
    return hit.path;
  }
  const path = findRolloutForSession(s);
  bindings.set(s.id, { cwd: s.cwd, agentSessionId: s.agentSessionId, path, triedAt: now });
  return path;
}

function cappedInput(value: unknown): string | undefined {
  let text: string | undefined;
  try { text = typeof value === "string" ? value : JSON.stringify(value); } catch { return undefined; }
  if (!text || text === "{}" || text === "null") return undefined;
  return text.length > TOOL_INPUT_CAP ? `${text.slice(0, TOOL_INPUT_CAP)}…` : text;
}

/**
 * The prose of an `event_msg/item_completed` item, or null when it carries none.
 *
 * Codex CLI 0.153.4 moved a conversation's prose out of `event_msg/user_message` and
 * `event_msg/agent_message` and into `event_msg/item_completed`, whose `item.type` is
 * `UserMessage` or `AgentMessage`. Its tool calls did NOT move - they are still
 * `response_item/custom_tool_call`, read further down unchanged - and that asymmetry is the
 * whole shape of the regression: a session rendered its folded run of commands and not one
 * word on either side of it, which reads like an agent that ran fourteen things in silence.
 *
 * Both spellings are read, and both stay read. This is NOT a rename to follow: 0.153.4
 * writes the older records for a subagent thread (`thread_source: guardian_review`), so
 * measured against `~/.codex/sessions` the two shapes sit side by side under one
 * `cli_version`, and a reader that accepted only the new names would be the same defect
 * facing the other way.
 *
 * The content element's `type` is `Text` on an agent item and `text` on a user one. The text
 * is therefore taken from the FIELD rather than gated on the element type - a reader that
 * trusted that casing would drop exactly half of every conversation. Parts concatenate and
 * trim, which is what Claude's reader already does with its own text blocks.
 *
 * The dashboard drops items with no prose. Native user items still mark an input boundary.
 * That covers `Reasoning`, `CommandExecution` and `FileChange`, which are the same work the
 * `response_item` records already describe, and it matters beyond tidiness: an empty
 * assistant turn would absorb the tool calls that follow it into a run whose id does not
 * start with `tool:`, which is the one thing `joinCodexBatches` cannot rejoin across a
 * window seam.
 */
function itemProse(
  item: Record<string, unknown>,
): { role: "user" | "assistant"; text: string; id: string | null } | null {
  const kind = item.type;
  if (kind !== "UserMessage" && kind !== "AgentMessage") return null;
  let text = "";
  for (const part of Array.isArray(item.content) ? item.content : []) {
    if (!part || typeof part !== "object") continue;
    const value = (part as Record<string, unknown>).text;
    if (typeof value === "string") text += value;
  }
  text = text.trim();
  return {
    role: kind === "UserMessage" ? "user" : "assistant",
    text,
    id: typeof item.id === "string" && item.id ? item.id : null,
  };
}

/**
 * The assistant prose an `event_msg` carries, in either of Codex's two shapes, or null.
 *
 * Exists so `latestCodexNarration` has ONE assignment rather than one per record shape.
 * Detection legitimately differs between the shapes; deciding what the running turn's most
 * recent word is does not, and a second copy of that decision is how the two drift apart.
 *
 * Null means "this record says nothing about narration", which the caller reads as "leave the
 * previous value alone" rather than "clear it". That distinction is load-bearing: a turn emits
 * many records between its prose, and treating any of them as empty narration would blank the
 * line a person is watching.
 */
function assistantNarration(p: Record<string, unknown>): string | null {
  if (p.type === "agent_message") return typeof p.message === "string" ? p.message : null;
  if (p.type !== "item_completed") return null;
  const prose = itemProse((p.item ?? {}) as Record<string, unknown>);
  return prose?.role === "assistant" && prose.text ? prose.text : null;
}

/** What the conversation draws in front of a failed turn's reason. */
const FAILURE_MARKER = "[Codex error]";

/**
 * The sentence inside a failed turn's `error`, or null when the turn did not fail.
 *
 * `message` may be a JSON envelope carrying the readable text under `error` or at the top
 * level; both are unwrapped. Anything that does not parse is returned as written.
 */
function turnFailureText(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const raw = (error as { message?: unknown }).message;
  if (typeof raw !== "string") return null;
  const message = raw.trim();
  if (!message || !message.startsWith("{")) return message || null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return message;
  }
  if (!parsed || typeof parsed !== "object") return message;
  const nested = (parsed as { error?: { message?: unknown } }).error?.message;
  if (typeof nested === "string" && nested.trim()) return nested.trim();
  const flat = (parsed as { message?: unknown }).message;
  if (typeof flat === "string" && flat.trim()) return flat.trim();
  return message;
}

/**
 * Distinguishes one parse from the next in the ids synthesized below.
 *
 * A window read parses head and tail as two separate batches and then de-dupes the
 * merged result BY ID. Most rollout records carry no id of their own, so theirs is
 * synthesized - and a per-batch counter restarting at 0 made a tail record collide with
 * an unrelated head record that happened to share a timestamp, silently dropping a real
 * message from the transcript. Head and tail byte ranges cannot overlap (the split path
 * runs only when the file exceeds both windows), so nothing is lost by making synthesized
 * ids batch-unique: only records carrying their OWN id are de-dupable, which is the truth.
 */
let parseSeq = 0;

/** Decode a rollout record once for either reader. Only the dashboard groups tool runs
 * and synthesizes display IDs. Marked prose needs a stable ID across independent pages. */
function decodeCodexRecord(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  const p = (rec.payload ?? {}) as Record<string, unknown>;
  const turnId = typeof p.turn_id === "string" && p.turn_id ? p.turn_id : undefined;
  const threadId = typeof p.thread_id === "string" ? p.thread_id : undefined;
  const ts = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) || 0 : 0;
  const base = { turnId, threadId, ts, timestamp: rec.timestamp, id: p.id ?? p.call_id };
  if (rec.type === "session_meta" || rec.type === "turn_context") {
    const provider = typeof p.model_provider === "string" && p.model_provider.trim()
      ? p.model_provider.trim()
      : typeof p.provider === "string" && p.provider.trim()
        ? p.provider.trim()
        : null;
    const model = typeof p.model === "string" && p.model.trim() ? p.model.trim() : null;
    const endpoint = typeof p.base_url === "string" && p.base_url.trim() ? p.base_url.trim() : null;
    if (provider || model || endpoint) {
      return { ...base, kind: "context" as const, generation: { provider, model, ...(endpoint ? { endpoint } : {}) } };
    }
    return null;
  }
  if (rec.type === "event_msg") {
    if (p.type === "task_started" && turnId) return { ...base, kind: "start" as const, turnId };
    if (p.type === "turn_aborted" && p.reason === "interrupted") return { ...base, kind: "abort" as const };
    if (p.type === "task_complete") return { ...base, kind: "completion" as const,
      finalText: !p.error && typeof p.last_agent_message === "string" && p.last_agent_message.trim() ? p.last_agent_message : null,
      failure: turnFailureText(p.error) };
    const legacy = p.type === "agent_message" || p.type === "user_message";
    if (!legacy && p.type !== "item_completed") return null;
    const item = (p.item ?? {}) as Record<string, unknown>;
    const prose = legacy ? {
      role: p.type === "user_message" ? "user" as const : "assistant" as const,
      text: typeof p.message === "string" ? p.message : typeof p.text === "string" ? p.text : "", id: null,
    } : itemProse(item);
    if (!prose) return null;
    const { role, text } = prose;
    const awaitsCompletion = role === "assistant" && (legacy || (!!prose.id && item.phase == null));
    const final = !legacy && role === "assistant" && !!prose.id && item.phase === "final_answer" && !!text;
    const candidate = awaitsCompletion ? writtenReplyReceipt(text) : null;
    const stableId = prose.id ?? (candidate || (role === "user" && parseRequestLine(text))
      ? "legacy-prose:" + createHash("sha256").update(JSON.stringify(rec)).digest("hex") : null);
    const source = legacy ? p : item;
    return { ...base, kind: "message" as const, role, text, stableId, legacy, awaitsCompletion, final, candidate,
      clientId: source.client_id ?? source.clientId };
  }
  if (rec.type !== "custom_tool_call" && rec.type !== "function_call" &&
      !(rec.type === "response_item" && (p.type === "custom_tool_call" || p.type === "function_call"))) return null;
  const body = rec.type === "response_item" ? p : rec;
  const payload = (body.payload ?? body) as Record<string, unknown>;
  const tool: ToolCall = { name: String(payload.name ?? "tool") };
  const input = cappedInput(payload.arguments ?? payload.input);
  if (input) tool.input = input;
  return { ...base, kind: "tool" as const, tool };
}

function codexReplyEvidence(value: unknown, emit: EmitReplyRecord) {
  const r = decodeCodexRecord(value);
  if (!r) return;
  const { threadId, turnId } = r;
  switch (r.kind) {
    case "context": emit({ kind: "context", turnId, threadId, generation: r.generation }); break;
    case "start": emit({ kind: "start", turnId: r.turnId, threadId }); break;
    case "abort": emit({ kind: "abort", turnId, threadId }); break;
    case "completion":
      if (turnId) emit(r.finalText ? { kind: "complete", turnId, threadId, text: r.finalText } : { kind: "end", turnId, threadId });
      break;
    case "message":
      emit({ kind: "message", id: r.stableId ?? String(r.id ?? ""), role: r.role, text: r.text,
        turnId, threadId, confirmsUptake: r.role === "user", final: r.final, awaitsCompletion: r.awaitsCompletion });
      break;
  }
}

/** Project prose and group consecutive commands into one dashboard tool run. */
export function parseCodexMessages(records: unknown[]): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  const batch = parseSeq++;
  let seq = 0;
  let currentAssistant: TranscriptMessage | null = null;
  for (const value of records) {
    const r = decodeCodexRecord(value);
    if (!r) continue;
    const ts = r.ts;
    const id = String(r.id ?? `${r.timestamp ?? "codex"}:b${batch}:${seq++}`);
    let msg: TranscriptMessage;
    switch (r.kind) {
      case "context":
      case "start": continue;
      case "abort":
        msg = { id: "interrupt:" + (r.turnId ?? id), ts, role: "user", text: "[Request interrupted by user]", tools: [] };
        break;
      case "completion":
        if (!r.failure) continue;
        msg = { id: "error:" + (r.turnId ?? id), ts, role: "assistant", text: FAILURE_MARKER + " " + r.failure, tools: [] };
        break;
      case "message": {
        if (!r.legacy && !r.text) continue;
        const receipt = r.final && writtenReplyReceipt(r.text);
        msg = { id: r.stableId ?? id, role: r.role, text: r.text, ts, tools: [],
          ...(r.role === "user" && typeof r.clientId === "string" && r.clientId && { clientMessageId: r.clientId }),
          ...(receipt && { writtenReplyReceipt: receipt }), ...(r.candidate && { writtenReplyReceiptCandidate: r.candidate }) };
        break;
      }
      case "tool":
        if (!currentAssistant || currentAssistant.text) {
          currentAssistant = { id: "tool:" + id, role: "assistant", text: "", tools: [], ts };
          out.push(currentAssistant);
        }
        currentAssistant.tools.push(r.tool);
        continue;
    }
    out.push(msg);
    currentAssistant = msg.role === "assistant" ? msg : null;
  }
  return out;
}

/**
 * Repair a window that opens part-way through an assistant turn.
 *
 * Two different jobs, and only one of them is a merge. A window whose first message is a
 * synthesized tool-only run began mid-turn either way, so the answer is always "keep scanning
 * back" - but what to DO with the two halves depends on what sits above the seam:
 *
 *   - Another tool-only run: the seam fell inside ONE run of commands, and the halves are
 *     joined. The scroll-back contract requires a windowed walk to reconstruct the whole-file
 *     parse exactly (`test/transcript-scrollback.test.ts`), so this cannot be left to the
 *     browser-side fold even though that fold would draw the same thing.
 *   - A prose turn: a different turn, and joining them is precisely the bug above. The join is
 *     still ACCEPTED, so the window keeps widening far enough back to include the prose the run
 *     followed; the two are simply returned unchanged. `repairLeadingBatch` re-tests the newly
 *     prepended leading message on the next pass, so this terminates.
 */
export function joinCodexBatches(
  earlier: TranscriptMessage[],
  later: TranscriptMessage[],
): { earlier: TranscriptMessage[]; later: TranscriptMessage[] } | null {
  const left = earlier.at(-1);
  const right = later[0];
  if (
    !left ||
    left.role !== "assistant" ||
    !right ||
    right.role !== "assistant" ||
    right.text !== "" ||
    right.tools.length === 0 ||
    !right.id.startsWith("tool:")
  ) {
    return null;
  }
  if (left.text !== "") return { earlier, later };
  return {
    earlier: [
      ...earlier.slice(0, -1),
      { ...left, tools: [...left.tools, ...right.tools] },
    ],
    later: later.slice(1),
  };
}

export function latestCodexNarration(lines: string[]): string | null {
  let active = false;
  let narration: string | null = null;
  for (const value of lines) {
    let rec: Record<string, unknown>;
    try { rec = JSON.parse(value) as Record<string, unknown>; } catch { continue; }
    const p = (rec.payload ?? {}) as Record<string, unknown>;
    if (rec.type !== "event_msg") continue;
    if (p.type === "task_started") { active = true; narration = null; }
    else if (p.type === "task_complete" || p.type === "turn_aborted") { active = false; narration = null; }
    // ONE assignment for both record shapes - see `assistantNarration`. Both `AgentMessage`
    // phases narrate: a `commentary` preamble is the running turn's most recent word about
    // itself just as much as a `final_answer` is, and the older `agent_message` record it
    // replaced carried both undifferentiated.
    else if (active) narration = assistantNarration(p) ?? narration;
  }
  return active ? narration : null;
}

/**
 * How the newest turn ended. A rollout says `task_complete`, with an `error` only when the turn
 * failed, or `turn_aborted` when it was stopped. A completion without a last message is normal.
 */
export function codexTurnEnd(lines: readonly string[]): TurnEnd | null {
  return lastTurnEnd(lines, (record, at) => {
    if (record.type !== "event_msg") return null;
    const event = (record.payload ?? {}) as { type?: unknown; error?: unknown };
    if (event.type === "task_started" || event.type === "turn_started") return "open";
    if (event.type === "turn_aborted") return { failure: null, stopped: true, at };
    if (event.type !== "task_complete" && event.type !== "turn_complete") return null;
    if (!event.error) return { failure: null, stopped: false, at };
    const info = (event.error as { codex_error_info?: unknown }).codex_error_info;
    const code = typeof info === "string" ? CODEX_ERROR_CODES[info] ?? info : null;
    return { failure: turnFailureOf(turnFailureText(event.error) ?? "", code), stopped: false, at };
  });
}

/** Codex's own names for the errors the shared classifier knows by another code. */
const CODEX_ERROR_CODES: Record<string, string> = {
  usage_limit_exceeded: "usage_limit_reached",
  session_budget_exceeded: "budget_exhausted",
  context_window_exceeded: "context_length_exceeded",
};

export const codexTranscript: TranscriptSpec = {
  metaSource: "codex-rollout",
  locate,
  locateByConversation: (session) => findRolloutForSession(session),
  // Codex lifecycle markers report task start/completion directly; `readRolloutPassive`
  // reads them from the same bounded tail as runtime metadata.
  passiveRead: readRolloutPassive,
  turnEnd: (path) => codexTurnEnd(readTailLines(path, TURN_END_TAIL_BYTES)),
  messages: { ...jsonlMessages({
    parseBatch: parseCodexMessages,
    joinBatches: joinCodexBatches,
    narration: (path) => latestCodexNarration(readTailLines(path, 128 * 1024)),
  }), replyEvidenceAfter: jsonlReplyEvidence(codexReplyEvidence) },
  retain: (live) => {
    for (const id of bindings.keys()) if (!live.has(id)) bindings.delete(id);
    // The path-keyed half of the same cache. Dropping only the session bindings would
    // leave `rolloutTurnMeta` growing one entry per rollout for the life of the daemon.
    const held = new Set<string>();
    for (const b of bindings.values()) if (b.path) held.add(b.path);
    retainRolloutMeta(held);
  },
  // Codex's sub-agent launches are joined to their agents by the app-server stream (Phase 5),
  // not by anything this file records.
  subagentLaunch: null,
};
