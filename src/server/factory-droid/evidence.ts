import { createHash } from "node:crypto";
import { z } from "zod";
import type { ToolActivity, ToolCall, TranscriptMessage } from "@shared/types.ts";
import {
  containsCredential,
  createStreamingRedactor,
  CREDENTIAL_ASSIGNMENT_PREFIX,
  type StreamingRedactor,
  type StreamRedactionPolicy,
} from "../util/scrub-secrets.ts";

const MAX_MESSAGES = 16;
const MAX_BLOCKS = 8;
const MAX_BLOCK_CHARS = 4096;
export const MAX_FACTORY_TOOLS = 32;
export const MAX_FACTORY_PROSE = 64 * 1024;
const TRUNCATED = "\n[Factory output truncated]";

const id = z.string().min(1).max(256);
const slot = z.int().nonnegative().lt(MAX_BLOCKS);
const textDelta = z.object({ messageId: id, blockIndex: slot, textDelta: z.string() });
const textComplete = z.object({ messageId: id, blockIndex: slot });
const message = z.object({ id, role: z.enum(["assistant", "tool"]), content: z.unknown() }).loose();
const toolUse = z.object({ type: z.literal("tool_use"), id, name: z.string().min(1).max(128) }).loose();
const nativeResult = z.object({ type: z.literal("tool_result"), toolUseId: id, isError: z.boolean().optional() }).loose();
const progress = z.object({ toolUseId: id, toolName: z.string().max(128), update: z.object({
  type: z.enum(["tool_call", "tool_result", "error", "status", "message"]),
  exitCode: z.int().min(-2147483648).max(2147483647).nullish(), signal: z.string().min(1).max(64).nullish(),
}).loose() });
const phase = z.object({ toolUseId: id, toolName: z.string().max(128), phase: z.string() });
const object = z.object({}).loose();

// Only fixed family names are copied; a custom tool name can itself contain private data.
const BUILTIN_NAMES = new Set(["Execute", "Read", "LS", "Glob", "Grep", "Edit", "Create", "ApplyPatch", "WebSearch", "FetchUrl", "Task", "TaskOutput", "TodoWrite"]);
const FACTORY_REDACTED = "[Factory output redacted]";

function visible(value: Record<string, unknown>): boolean {
  return !value.hidden && !value.private && !value.hiddenFromUserViews && !value.modelOnly &&
    (value.visibility === undefined || value.visibility === "both" || value.visibility === "user_only");
}

function stripControlChars(text: string): string {
  return Array.from(text, (char) => {
    const code = char.codePointAt(0)!;
    return (code < 32 && char !== "\n" && char !== "\t") || (code >= 127 && code <= 159) ||
      (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) ? "" : char;
  }).join("");
}

function echoesFactoryKey(line: string, key: string): boolean {
  // Also mask an echoed prefix if Droid disconnects or we hit the display limit mid-key.
  return Boolean(key && (line.includes(key) || (key.length > 8 && line.includes(key.slice(0, 8)))));
}

// Mid-stream, holdback can strip the token after `Bearer ` / `Basic `, leaving the open scheme
// at the tail; mask the line early so a partial line never turns from visible to redacted later.
const PARTIAL_SCHEME_TAIL = /\b(?:Bearer|Basic)\s+$/i;

function isFactorySensitiveLine(line: string, key: string, partial: boolean): boolean {
  return (
    echoesFactoryKey(line, key) ||
    CREDENTIAL_ASSIGNMENT_PREFIX.test(line) ||
    (partial && PARTIAL_SCHEME_TAIL.test(line)) ||
    containsCredential(line)
  );
}

/**
 * Factory's per-line streaming policy injected into the shared `createStreamingRedactor`:
 * strips control/bidi bytes, drops any line echoing the live key or matching shared credential
 * detection, and chooses whole-snapshot suppression when the shared PEM detector triggers.
 */
function factoryStreamPolicy(key: string): StreamRedactionPolicy {
  return {
    prepareChunk: stripControlChars,
    privateKey: { suppressWith: FACTORY_REDACTED },
    redactLine(line, { partial }) {
      return isFactorySensitiveLine(line, key, partial) ? FACTORY_REDACTED : line;
    },
  };
}

/** Discard recognizable credential lines, not just the last token in a split stream. */
export function factoryProse(text: string, key: string, partial = false): string {
  const redactor = createStreamingRedactor(factoryStreamPolicy(key));
  redactor.push(text);
  return redactor.snapshot(!partial);
}

interface Block { length: number; redactor: StreamingRedactor; complete: boolean; clipped: boolean }
interface NativeMessage { blocks: Map<number, Block>; toolIds?: Set<string>; sealed?: true; hidden?: true }
interface NativeTool { name: string; display: ToolCall; exitCode?: number; signalled?: true; terminal?: true; hidden?: true }

/** A session-local opaque identity, shared by progress and its terminal record, never a raw peer ID. */
function toolKey(sessionId: string, nativeId: string): string {
  return createHash("sha256").update(JSON.stringify([sessionId, nativeId])).digest("hex");
}

/** One single-flight accepted turn. Untrusted wire payloads are never persisted or copied verbatim. */
export class FactoryEvidence {
  private readonly messages = new Map<string, NativeMessage>();
  private readonly tools = new Map<string, NativeTool>();
  private readonly ts = Date.now();
  private dirty = true;
  private snapshot: TranscriptMessage | null = null;

  constructor(private readonly sessionId: string, private readonly key: string,
    private readonly seenTool: (key: string) => boolean) {}

  observe(event: Record<string, unknown>): void {
    switch (event.type) {
      case "assistant_text_delta": {
        const parsed = textDelta.safeParse(event);
        if (!parsed.success) return;
        const { messageId, blockIndex, textDelta: delta } = parsed.data;
        if (!visible(event)) return this.hideMessage(messageId);
        const entry = this.entry(messageId);
        if (!entry || entry.sealed || entry.hidden) return;
        const block = entry.blocks.get(blockIndex);
        if (block?.complete || block?.clipped || !delta) return;
        const target = block ?? this.newBlock(false);
        this.appendDelta(target, delta);
        entry.blocks.set(blockIndex, target);
        this.dirty = true;
        return;
      }
      case "assistant_text_complete": {
        const parsed = textComplete.safeParse(event);
        if (!parsed.success) return;
        const { messageId, blockIndex } = parsed.data;
        if (!visible(event)) return this.hideMessage(messageId);
        const entry = this.entry(messageId);
        if (!entry || entry.sealed || entry.hidden) return;
        const block = entry.blocks.get(blockIndex);
        if (!block?.complete) {
          const target = block ?? this.newBlock(true);
          target.complete = true;
          entry.blocks.set(blockIndex, target);
          this.dirty = true;
        }
        return;
      }
      case "assistant_message_retracted": {
        const parsed = id.safeParse(event.messageId);
        if (parsed.success) this.hideMessage(parsed.data);
        return;
      }
      case "create_message": {
        const parsed = message.safeParse(event.message);
        if (!parsed.success) return;
        const msg = parsed.data;
        const content = Array.isArray(msg.content) ? msg.content.slice(0, 128) : [];
        if (!visible(event) || !visible(msg)) {
          if (msg.role === "assistant") this.hideMessage(msg.id);
          for (const raw of content) this.hideTool(raw);
          return;
        }
        if (!Array.isArray(msg.content)) return;
        if (msg.role === "tool") {
          for (const raw of content) this.result(raw);
          return;
        }
        const entry = this.entry(msg.id);
        if (!entry || entry.hidden || entry.sealed) return;
        entry.sealed = true;
        entry.blocks.clear();
        // The final native message replaces streamed blocks; it is never appended beside them.
        for (const [index, raw] of content.entries()) {
          const parsed = object.safeParse(raw);
          if (!parsed.success) continue;
          const block = parsed.data;
          if (!visible(block)) this.hideTool(block);
          else if (block.type === "text" && typeof block.text === "string" && index < MAX_BLOCKS) {
            const target = this.newBlock(true);
            this.appendDelta(target, block.text);
            entry.blocks.set(index, target);
          } else if (block.type === "tool_use") {
            const parsedTool = toolUse.safeParse(block);
            if (!parsedTool.success) continue;
            this.invoke(parsedTool.data);
            if (this.tools.has(parsedTool.data.id)) (entry.toolIds ??= new Set()).add(parsedTool.data.id);
          }
        }
        this.dirty = true;
        return;
      }
      case "tool_call":
        if (visible(event)) this.invoke(event.toolUse);
        else this.hideTool(event.toolUse);
        return;
      case "tool_result":
        if (id.safeParse(event.messageId).success) this.result(event);
        return;
      case "tool_execution_phase_changed": {
        const parsed = phase.safeParse(event);
        if (!parsed.success || !visible(event)) return;
        const { toolUseId, toolName, phase: value } = parsed.data;
        const tool = this.lookup(toolUseId, toolName);
        if (!tool || tool.terminal) return;
        if (value === "executing" && tool.display.activity?.state === "invoked") this.update(tool, { state: "running" });
        if (value === "settled_without_execution") {
          tool.terminal = true;
          this.update(tool, { state: "not_run" });
        }
        return;
      }
      case "tool_progress_update": {
        const parsed = progress.safeParse(event);
        if (!parsed.success || !visible(event) || !visible(parsed.data.update)) return;
        const { toolUseId, toolName, update } = parsed.data;
        const tool = this.lookup(toolUseId, toolName);
        if (!tool || tool.terminal || update.type === "tool_call") return;
        // A progress record is not a tool result. Remember typed Execute exit metadata
        // for the eventual result, but never copy the chunk or repeated fullOutput.
        if (toolName === "Execute" && update.type === "tool_result") {
          if (typeof update.exitCode === "number") tool.exitCode = update.exitCode;
          if (update.signal) tool.signalled = true;
        }
        const hasOutput = [update.fullOutput, update.text].some((value) => typeof value === "string" && value.length > 0);
        if (hasOutput || tool.display.activity?.state === "output") this.update(tool, { state: "output" });
        else this.update(tool, { state: "progress" });
        return;
      }
    }
  }

  /** The live and durable forms share one ID; a final write supersedes the transient snapshot. */
  project(turnId: string, final = false): TranscriptMessage | null {
    if (!final && !this.dirty) return this.snapshot;
    const chunks: string[] = [];
    let clipped = false;
    let sawPrivateKey = false;
    for (const entry of this.messages.values()) {
      if (entry.hidden) continue;
      for (const [, block] of [...entry.blocks].sort(([a], [b]) => a - b)) {
        const settled = (final || block.complete) && !block.clipped;
        const text = block.redactor.snapshot(settled);
        clipped ||= block.clipped;
        if (block.redactor.suppressed) {
          sawPrivateKey = true;
          break;
        }
        if (text) chunks.push(text);
      }
      if (sawPrivateKey) break;
    }
    const prose = sawPrivateKey ? FACTORY_REDACTED : chunks.join("\n\n");
    const text = clipped || prose.length > MAX_FACTORY_PROSE ? prose.slice(0, MAX_FACTORY_PROSE - TRUNCATED.length) + TRUNCATED : prose;
    const tools = [...this.tools.values()].filter((tool) => !tool.hidden).map((tool) => final && !tool.terminal
      ? { ...tool.display, activity: { state: "unconfirmed" as const } } : tool.display);
    const projected = text.trim() || tools.length > 0 ? { id: turnId, role: "assistant" as const, text, tools, ts: this.ts } : null;
    if (!final) {
      this.dirty = false;
      this.snapshot = projected;
    }
    return projected;
  }

  private newBlock(complete: boolean): Block {
    return {
      length: 0,
      complete,
      clipped: false,
      redactor: createStreamingRedactor(factoryStreamPolicy(this.key)),
    };
  }

  private appendDelta(block: Block, delta: string): void {
    if (!delta || block.clipped) return;
    const remaining = MAX_BLOCK_CHARS - block.length;
    if (delta.length <= remaining) {
      block.redactor.push(delta);
      block.length += delta.length;
      return;
    }
    // Copy the head so a string slice cannot retain a large wire frame.
    const head = Buffer.from(delta.slice(0, remaining)).toString("utf8");
    block.redactor.push(head);
    block.length = MAX_BLOCK_CHARS;
    block.clipped = true;
  }

  private entry(messageId: string): NativeMessage | undefined {
    let value = this.messages.get(messageId);
    if (!value && this.messages.size < MAX_MESSAGES) {
      value = { blocks: new Map() };
      this.messages.set(messageId, value);
    }
    return value;
  }

  private hideMessage(messageId: string): void {
    const entry = this.entry(messageId);
    if (!entry || entry.hidden) return;
    entry.hidden = true;
    entry.blocks.clear();
    for (const id of entry.toolIds ?? []) {
      const tool = this.tools.get(id);
      if (tool) tool.hidden = true;
    }
    this.dirty = true;
  }

  private hideTool(raw: unknown): void {
    const parsed = toolUse.safeParse(raw);
    if (!parsed.success) return;
    const { id: nativeId, name } = parsed.data;
    const existing = this.tools.get(nativeId) ?? this.invoke(raw);
    if (existing && existing.name === name && !existing.hidden) {
      existing.hidden = true;
      this.dirty = true;
    }
  }

  private invoke(raw: unknown): NativeTool | undefined {
    const parsed = toolUse.safeParse(raw);
    if (!parsed.success) return;
    const { id: nativeId, name } = parsed.data;
    // Attention, not the conversation, owns questions and permission controls.
    if (name === "AskUser" || name === "RequestPermission") return;
    if (this.tools.has(nativeId) || this.tools.size >= MAX_FACTORY_TOOLS) return;
    const id = toolKey(this.sessionId, nativeId);
    if (this.seenTool(id)) return;
    const tool: NativeTool = { name, hidden: !visible(parsed.data) || undefined,
      display: { id, name: BUILTIN_NAMES.has(name) ? name : "Droid tool", activity: { state: "invoked" } } };
    this.tools.set(nativeId, tool);
    this.dirty = true;
    return tool;
  }

  private lookup(id: string, name?: string): NativeTool | undefined {
    const tool = this.tools.get(id);
    return tool && !tool.hidden && (name === undefined || name === tool.name) ? tool : undefined;
  }

  private result(raw: unknown): void {
    const parsed = nativeResult.safeParse(raw);
    if (!parsed.success || !visible(parsed.data)) return;
    const tool = this.lookup(parsed.data.toolUseId);
    if (!tool || tool.terminal) return;
    const failed = parsed.data.isError || tool.signalled || (tool.exitCode != null && tool.exitCode !== 0);
    tool.terminal = true;
    this.update(tool, { state: failed ? "failed" : "result", exitCode: tool.exitCode });
  }

  private update(tool: NativeTool, activity: ToolActivity): void {
    if (tool.display.activity?.state === activity.state && tool.display.activity.exitCode === activity.exitCode) return;
    tool.display = { ...tool.display, activity };
    this.dirty = true;
  }
}


