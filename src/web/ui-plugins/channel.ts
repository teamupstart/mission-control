import { PLUGIN_COLLECTION_NAMES, type PluginCollection, type PluginConversationChange, type PluginData, type PluginView } from "@shared/plugin-api/v1/data.ts";
import {
  PLUGIN_CALLS, PLUGIN_CONNECT, PluginToHostSchema, isPluginCall,
  type HostToPlugin, type PluginCallInput, type PluginCallName, type PluginChanges, type PluginKey,
} from "@shared/plugin-api/v1/messages.ts";
import type { PluginRefusalCode } from "@shared/plugin-api/v1/operations.ts";
import type { PluginCollections } from "./data.ts";

/**
 * One frame's private line to the dashboard, for one loaded page.
 *
 * The page gets its end once, after it loads, and says `ready`. It then has everything once and
 * after that only what changed, at most four times a second. Every message is checked against its
 * schema first, and one that does not fit is dropped without a word: the page is somebody else's code.
 */

const CHANGES_EVERY_MS = 250;
/** Far past what a page needs. More is a mistake or an attempt to keep the dashboard busy. */
const MAX_MESSAGES_PER_SECOND = 500;

type Item = PluginData[PluginCollection][number];
interface Sent { item: Item; json: string }

/** What a page has, so the next message can hold only the difference. */
export class SentData {
  private readonly collections = new Map<PluginCollection, Map<string, Sent>>();
  private view = "";

  /** Everything, remembered as sent. */
  all(data: PluginCollections, view: PluginView): PluginData {
    this.collections.clear();
    this.view = "";
    this.changes(data, view);
    return { ...data, view };
  }

  /** What differs from the last call, or null when nothing does. */
  changes(data: PluginCollections, view: PluginView): PluginChanges | null {
    const changes: Record<string, unknown> = {};
    for (const name of PLUGIN_COLLECTION_NAMES) {
      const before = this.collections.get(name) ?? new Map<string, Sent>();
      const after = new Map<string, Sent>();
      const set: Item[] = [];
      for (const item of data[name]) {
        const known = before.get(item.id);
        // The mapper returns the same object for an item that did not change, which is most of them.
        const next = known?.item === item ? known : { item, json: JSON.stringify(item) };
        if (known?.json !== next.json) set.push(item);
        after.set(item.id, next);
      }
      const remove = [...before.keys()].filter((id) => !after.has(id));
      if (set.length > 0 || remove.length > 0) changes[name] = { set, remove };
      this.collections.set(name, after);
    }
    const nextView = JSON.stringify(view);
    if (nextView !== this.view) changes.view = view;
    this.view = nextView;
    return Object.keys(changes).length > 0 ? changes as PluginChanges : null;
  }
}

/** A change that did not happen, with the code the page is given beside the reason. */
export class PluginRefusal extends Error {
  constructor(readonly code: PluginRefusalCode, reason: string) {
    super(reason);
  }
}

export interface PluginChannelHandlers {
  read(): { data: PluginCollections; view: PluginView };
  onReady(): void;
  onPong(id: number): void;
  onKey(key: PluginKey): void;
  /** Answers one checked call. What it throws is told to the page as the reason. */
  onCall<Name extends PluginCallName>(name: Name, input: PluginCallInput<Name>): Promise<unknown>;
  /** The page sent more messages than any page needs. The channel is already closed. */
  onFlood(): void;
}

export class PluginChannel {
  private readonly port: MessagePort;
  private readonly sent = new SentData();
  private ready = false;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastSentAt = 0;
  private secondStartedAt = 0;
  private messages = 0;

  constructor(page: Window, private readonly handlers: PluginChannelHandlers) {
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.port.onmessage = (event) => this.receive(event.data);
    // A sealed frame has no origin to name, so any is allowed. The frame's own rules decide what
    // page can be in it, and the message holds nothing but the port.
    page.postMessage(PLUGIN_CONNECT, "*", [port2]);
  }

  /** The dashboard's data or the skin may have changed. */
  update(): void {
    if (!this.ready || this.closed || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const { data, view } = this.handlers.read();
      const changes = this.sent.changes(data, view);
      if (!changes) return;
      this.lastSentAt = Date.now();
      this.send({ type: "changes", changes });
    }, Math.max(0, this.lastSentAt + CHANGES_EVERY_MS - Date.now()));
  }

  /** Something changed in a conversation the page follows. */
  conversation(change: PluginConversationChange): void {
    this.send({ type: "conversation", change });
  }

  ping(id: number): void {
    this.send({ type: "ping", id });
  }

  close(): void {
    this.closed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.port.onmessage = null;
    this.port.close();
  }

  private send(message: HostToPlugin): void {
    if (!this.closed) this.port.postMessage(message);
  }

  private receive(raw: unknown): void {
    if (this.closed) return;
    if (this.flooded()) {
      this.close();
      return this.handlers.onFlood();
    }
    const parsed = PluginToHostSchema.safeParse(raw);
    if (!parsed.success) return;
    const message = parsed.data;
    switch (message.type) {
      case "ready": {
        if (this.ready) return;
        this.ready = true;
        const { data, view } = this.handlers.read();
        this.lastSentAt = Date.now();
        this.send({ type: "data", api: 1, data: this.sent.all(data, view) });
        return this.handlers.onReady();
      }
      case "pong":
        return this.handlers.onPong(message.id);
      case "key":
        return this.handlers.onKey(message.key);
      case "call":
        void this.answer(message.id, message.name, message.input);
    }
  }

  private async answer(id: number, name: string, input: unknown): Promise<void> {
    const refuse = (error: string, code?: PluginRefusalCode) => this.send({ type: "reply", id, ok: false, error, ...(code && { code }) });
    if (!isPluginCall(name)) return refuse(`Mission Control has nothing called "${name}".`);
    const checked = PLUGIN_CALLS[name].safeParse(input);
    if (!checked.success) return refuse(`"${name}" was called with something it does not accept.`);
    try {
      this.send({ type: "reply", id, ok: true, value: await this.handlers.onCall(name, checked.data) });
    } catch (error) {
      refuse(error instanceof Error ? error.message : "Mission Control could not do that.", error instanceof PluginRefusal ? error.code : undefined);
    }
  }

  private flooded(): boolean {
    const now = Date.now();
    if (now - this.secondStartedAt >= 1_000) {
      this.secondStartedAt = now;
      this.messages = 0;
    }
    return ++this.messages > MAX_MESSAGES_PER_SECOND;
  }
}
