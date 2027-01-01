import type { PluginConversationChange, PluginTurn } from "@shared/plugin-api/v1/data.ts";
import { PLUGIN_CONVERSATION_LIMIT } from "@shared/plugin-api/v1/messages.ts";
import { collapseSteerEchoes } from "@shared/message-delivery.ts";
import { toolChip, toolLineTarget } from "@shared/transcript-tools.ts";
import { operatorOrigin, type DeliveredTurnOrigin, type TranscriptMessage, type TranscriptStreamMsg } from "@shared/types.ts";
import { parseWrittenReply, withoutRequestLine } from "@shared/voice-direct-answers.ts";
import { fetchTranscriptBefore } from "../lib/api.ts";
import { projectLaunchPresentation } from "../lib/launch-presentation.ts";

/**
 * The conversations plugins' pages follow: a small reader of the stream the conversation panel
 * reads, which knows nothing of the panel. Each one followed is a connection of its own.
 */

const AUTHORS: Record<DeliveredTurnOrigin, PluginTurn["author"]> = {
  foreman: "foreman",
  workflow: "workflow",
  session: "session",
  resident: "resident",
  harness: "mission-control",
  intent: "mission-control",
};

function author(message: TranscriptMessage): PluginTurn["author"] {
  // A summary the agent wrote for itself arrives as if it had been sent to it.
  if (message.role === "assistant" || message.compactionSummary) return "agent";
  if (message.originUnresolved) return "unknown";
  return operatorOrigin(message.origin) ? "you" : AUTHORS[message.origin];
}

/** A message as the conversation panel shows it, without Mission Control's own lines. Null when it is not shown. */
function shown(native: TranscriptMessage): TranscriptMessage | null {
  const [message] = projectLaunchPresentation([native]);
  if (!message) return null;
  if (message.verifiedReplyReceipt) {
    const final = parseWrittenReply(message.text);
    if (final?.receipt === message.verifiedReplyReceipt) return { ...message, text: final.answer };
  }
  const requestId = message.verifiedRequestId ?? message.pendingRequestId;
  return requestId && !message.presentation ? { ...message, text: withoutRequestLine(message.text, requestId) } : message;
}

export function pluginTurn(message: TranscriptMessage, id: string = message.id): PluginTurn {
  return {
    id,
    author: author(message),
    text: message.text,
    tools: message.tools.map((tool) => ({
      name: toolChip(tool).name, target: toolLineTarget(tool), failed: tool.activity?.state === "failed",
    })),
    at: message.ts || null,
  };
}

/** What a reader needs of the browser. A test has its own. */
export interface ConversationSource {
  /** Open the stream at `path`. Returns a way to close it. */
  stream(path: string, on: { message(message: TranscriptStreamMsg): void; lost(): void }): () => void;
  before(sessionId: string, offset: number, signal: AbortSignal): ReturnType<typeof fetchTranscriptBefore>;
}

const browser: ConversationSource = {
  stream(path, on) {
    const source = new EventSource(path);
    source.onmessage = ({ data }) => {
      let message: TranscriptStreamMsg;
      try { message = JSON.parse(data) as TranscriptStreamMsg; } catch { return; }
      on.message(message);
    };
    // Closed here, because the browser would ask for the same address again, and it says where to go on from.
    source.onerror = () => { source.close(); on.lost(); };
    return () => source.close();
  },
  before: fetchTranscriptBefore,
};

const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 8_000;

/**
 * One conversation, from its last turns on. Every change is published as what the page lacks.
 *
 * The bytes from `start` to `end` of the agent's own record are held without a gap. The record
 * starting over, or more having been written than a reconnect can bridge, begins again from the end.
 */
class ConversationReader {
  private messages: TranscriptMessage[] = [];
  /** The held bytes, or null before the first copy. */
  private held: { start: number; end: number; atStart: boolean; spokenReceipt?: string | null; spokenCursor?: string } | null = null;
  private state: PluginConversationChange["state"] = "loading";
  private reason: string | null = null;
  private writing: PluginTurn | null = null;
  private sent: PluginTurn[] = [];
  private readonly projected = new WeakMap<TranscriptMessage, { message: TranscriptMessage | null }>();
  private readonly turns = new WeakMap<TranscriptMessage, PluginTurn>();
  /**
   * The ids in use, each with the number its next copy gets. Some agents' records name no turn, and
   * the names made up for them can repeat.
   */
  private readonly ids = new Map<string, number>();
  private readonly ended = new AbortController();
  private closeStream: (() => void) | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private delay = RETRY_MIN_MS;
  private loadingOlder: Promise<void> | null = null;

  constructor(
    private readonly sessionId: string,
    private readonly publish: (change: PluginConversationChange) => void,
    private readonly source: ConversationSource,
  ) {
    this.connect();
  }

  close(): void {
    this.ended.abort();
    clearTimeout(this.retry);
    this.closeStream?.();
  }

  loadOlder(): Promise<void> {
    return this.loadingOlder ??= this.readOlder().finally(() => { this.loadingOlder = null; });
  }

  private async readOlder(): Promise<void> {
    const { held } = this;
    if (!held || held.atStart) return;
    const from = held.start;
    const page = await this.source.before(this.sessionId, from, this.ended.signal);
    if (this.ended.signal.aborted) throw new Error("This conversation is no longer followed.");
    if (!page.ok) throw new Error(page.error);
    // It began again meanwhile, so this page no longer ends where the held turns start.
    if (this.held !== held || page.end !== from) return;
    held.start = page.start;
    held.atStart = page.atStart;
    this.messages = [...page.messages, ...this.messages];
    this.tell();
  }

  private connect(): void {
    const query = new URLSearchParams();
    if (this.held) {
      query.set("from", String(this.held.end));
      if (this.held.spokenReceipt) query.set("spokenReceipt", this.held.spokenReceipt);
      if (this.held.spokenCursor) query.set("spokenCursor", this.held.spokenCursor);
    }
    const path = `/api/sessions/${encodeURIComponent(this.sessionId)}/transcript/stream`;
    this.closeStream = this.source.stream(query.size > 0 ? `${path}?${query}` : path, {
      message: (message) => this.receive(message),
      lost: () => this.reconnect(),
    });
  }

  private reconnect(): void {
    if (this.ended.signal.aborted) return;
    // An agent that has no record to read says so and hangs up, and may have one later.
    if (this.state === "live") {
      this.state = "reconnecting";
      this.writing = null;
      this.tell();
    }
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.connect(), this.delay);
    this.delay = Math.min(this.delay * 2, RETRY_MAX_MS);
  }

  private receive(message: TranscriptStreamMsg): void {
    if (this.ended.signal.aborted) return;
    if (message.type === "unavailable") {
      this.state = "unavailable";
      this.reason = message.reason;
      this.writing = null;
      return this.tell();
    }
    this.delay = RETRY_MIN_MS;
    this.state = "live";
    this.reason = null;
    if (message.type === "init") {
      const { start, pos, atStart, spokenReceipt, spokenCursor } = message;
      this.held = { start, end: pos, atStart, spokenReceipt, spokenCursor };
      this.startOver(message.messages);
    } else if (this.held && message.pos >= this.held.end) {
      this.held.end = message.pos;
      // Without one there is none any more: an old one would make the next reconnect start over.
      this.held.spokenCursor = message.spokenCursor;
      if (message.messages.length > 0) this.messages = [...this.messages, ...message.messages];
    } else {
      // The record is shorter than what was read of it: it was cleared, and these are its first turns.
      this.held = { start: 0, end: message.pos, atStart: true, spokenCursor: message.spokenCursor };
      this.startOver(message.messages);
    }
    if (message.type !== "append" || message.live !== undefined) {
      const writing = message.live ? shown(message.live) : null;
      this.writing = writing && pluginTurn(writing);
    }
    this.tell();
  }

  private startOver(messages: TranscriptMessage[]): void {
    this.messages = messages;
    this.ids.clear();
  }

  /** Publish what changed. A turn keeps its object, so the same turn is found by looking for it. */
  private tell(): void {
    const turns = collapseSteerEchoes(this.messages.flatMap((native) => {
      let projected = this.projected.get(native);
      if (!projected) this.projected.set(native, projected = { message: shown(native) });
      return projected.message ?? [];
    })).map((message) => {
      let turn = this.turns.get(message);
      if (!turn) this.turns.set(message, turn = pluginTurn(message, this.newId(message.id)));
      return turn;
    });
    const { sent } = this;
    const at = sent.length > 0 ? turns.indexOf(sent[0]!) : 0;
    const reset = at < 0 || sent.some((turn, index) => turns[at + index] !== turn);
    this.sent = turns;
    this.publish({
      sessionId: this.sessionId,
      state: this.state,
      reason: this.reason,
      writing: this.writing,
      older: this.held !== null && !this.held.atStart,
      reset,
      before: reset ? turns : turns.slice(0, at),
      after: reset ? [] : turns.slice(at + sent.length),
    });
  }

  private newId(id: string): string {
    let unique = id;
    let copy = this.ids.get(id) ?? 2;
    while (this.ids.has(unique)) unique = `${id}-${copy++}`;
    this.ids.set(id, copy);
    if (unique !== id) this.ids.set(unique, 2);
    return unique;
  }
}

/** Conversations followed by every plugin page in this window. */
let following = 0;

/** What one loaded page follows. Closed with the page, whatever the page still had open. */
export class FollowedConversations {
  private readonly readers = new Map<string, ConversationReader>();

  constructor(
    private readonly publish: (change: PluginConversationChange) => void,
    private readonly source: ConversationSource = browser,
  ) {}

  /** Following one twice is following it once. */
  follow(sessionId: string): void {
    if (this.readers.has(sessionId)) return;
    if (following >= PLUGIN_CONVERSATION_LIMIT) {
      throw new Error(`Plugins can follow ${PLUGIN_CONVERSATION_LIMIT} conversations at once, and that many are open already.`);
    }
    following += 1;
    this.readers.set(sessionId, new ConversationReader(sessionId, this.publish, this.source));
  }

  stop(sessionId: string): void {
    const reader = this.readers.get(sessionId);
    if (!reader) return;
    this.readers.delete(sessionId);
    following -= 1;
    reader.close();
  }

  async loadOlder(sessionId: string): Promise<void> {
    const reader = this.readers.get(sessionId);
    if (!reader) throw new Error("This page does not follow that conversation.");
    await reader.loadOlder();
  }

  close(): void {
    for (const sessionId of this.readers.keys()) this.stop(sessionId);
  }
}
