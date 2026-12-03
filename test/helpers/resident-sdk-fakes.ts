import type { AppServerTransport } from "../../src/server/harness/codex/app-server/client.ts";

export function idleQuery(configured: () => string[]) {
  let release: () => void = () => {};
  const closed = new Promise<void>((resolve) => { release = resolve; });
  return {
    [Symbol.asyncIterator]() {
      return { next: async () => { await closed; return { value: undefined, done: true as const }; } };
    },
    async return() { release(); return { value: undefined, done: true as const }; },
    async interrupt() { return undefined; },
    async setPermissionMode() {},
    async applyFlagSettings() {},
    async setModel() {},
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() { return {} as never; },
    async mcpServerStatus() { return configured().map((name) => ({ name, status: "connected" })); },
  };
}

/** A scripted app-server: replies by method; `config/read` answers from a function. */
export class ScriptedServer implements AppServerTransport {
  readonly sent: Array<Record<string, unknown>> = [];
  pid = 1;
  private queued: unknown[] = [];
  private waiting: ((value: IteratorResult<unknown>) => void) | null = null;
  private ended = false;
  constructor(private readonly replies: Record<string, (params: unknown) => unknown>) {}
  send(frame: unknown): void {
    const msg = frame as { id?: number; method?: string; params?: unknown };
    this.sent.push(msg as Record<string, unknown>);
    if (msg.id === undefined || !msg.method) return;
    const reply = this.replies[msg.method];
    this.push(reply ? { id: msg.id, result: reply(msg.params) } : { id: msg.id, error: { code: -32601, message: msg.method } });
  }
  push(frame: unknown): void {
    if (this.ended) return;
    const waiter = this.waiting;
    if (waiter) {
      this.waiting = null;
      waiter({ value: frame, done: false });
    } else this.queued.push(frame);
  }
  get frames(): AsyncIterable<unknown> {
    const next = async (): Promise<IteratorResult<unknown>> => {
      const queued = this.queued.shift();
      if (queued !== undefined) return { value: queued, done: false };
      if (this.ended) return { value: undefined, done: true };
      return new Promise<IteratorResult<unknown>>((resolve) => { this.waiting = resolve; });
    };
    return { [Symbol.asyncIterator]: () => ({ next }) };
  }
  async close(): Promise<void> {
    this.ended = true;
    this.waiting?.({ value: undefined, done: true });
  }
  calls(method: string) {
    return this.sent.filter((frame) => frame.method === method);
  }
}
