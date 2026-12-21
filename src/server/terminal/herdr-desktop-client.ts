import { spawn, type SpawnOptions } from "node:child_process";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { boundedRecord } from "@shared/zod-shapes.ts";

import { binEnv, resolveBin } from "./bin.ts";
import type { TerminalExec } from "./exec.ts";
import type { BinSpec, TerminalResult } from "./types.ts";

// The core is read on its socket directly: `hc connect` and `hc server status` start a stopped
// core, and passive discovery must never start one.

export const HERDR_CORE_GENERATION = 1;

const READ_TIMEOUT_MS = 2_000;
// `terminal.send` waits for ~3 s of quiet and up to 60 s for a person's unsent draft.
const SEND_TIMEOUT_MS = 75_000;
const ACTION_TIMEOUT_MS = 10_000;
const APP_TIMEOUT_MS = 10_000;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_TERMINALS = 2_000;
const MAX_LABELS = 256;

export const CORE_STOPPED = "mission_core_stopped";
export const WINDOW_CLOSED = "mission_window_closed";

const STOPPED_SOCKET_CODES = new Set(["ENOENT", "ECONNREFUSED", "ENOTDIR"]);

const Id = z.string().min(1);

const ForegroundSchema = z.object({
  pid: z.number().int(),
  name: z.string(),
  cwd: z.string(),
}).passthrough();

export const CoreTerminalSchema = z.object({
  address: Id,
  pid: z.number().int().nonnegative().nullable().optional(),
  state: z.string(),
  cwd: z.string().nullable().optional(),
  labels: boundedRecord(z.string(), z.string(), MAX_LABELS).default({}),
  foreground: ForegroundSchema.nullable().optional(),
}).passthrough();

const ListSchema = z.object({
  terminals: z.array(CoreTerminalSchema).max(MAX_TERMINALS),
}).passthrough();

const ReadSchema = z.object({ text: z.string() }).passthrough();
const TurnSchema = z.object({ turn: z.number().int().nonnegative() }).passthrough();
// `started`: whether the program went to work within a few seconds; null when it reports no status.
const SendSchema = TurnSchema.extend({ started: z.boolean().nullable().optional() });

const HelloSchema = z.object({
  generation: z.number().int().nonnegative(),
  version: z.string(),
  core: z.object({ id: Id }).passthrough(),
}).passthrough();

interface CoreStatus {
  version: string;
}

const AppTerminalSchema = z.object({ terminal: Id, pane: Id }).passthrough();
const AppTabSchema = z.object({
  id: Id,
  name: z.string().nullable(),
  terminals: z.array(AppTerminalSchema).max(MAX_TERMINALS),
}).passthrough();
const AppSpaceSchema = z.object({
  id: Id,
  name: z.string().nullable(),
  tabs: z.array(AppTabSchema).max(MAX_TERMINALS),
}).passthrough();
const AppListSchema = z.object({ spaces: z.array(AppSpaceSchema).max(MAX_TERMINALS) }).passthrough();
const AppCreatedSchema = z.object({ space: Id, tab: Id, terminal: Id }).passthrough();
const AppSplitSchema = z.object({ terminal: Id }).passthrough();
const AppOkSchema = z.object({ ok: z.literal(true) }).passthrough();
const AppErrorSchema = z.object({ error: z.string() });
const AppStatusSchema = z.object({}).passthrough();

export type CoreTerminal = z.infer<typeof CoreTerminalSchema>;
export type AppSpace = z.infer<typeof AppSpaceSchema>;
export type AppCreated = z.infer<typeof AppCreatedSchema>;

export type DesktopResult<T> =
  | { ok: true; value: T; outcomeUnknown: false }
  | { ok: false; error: string; outcomeUnknown: boolean; code?: string };

export function ok<T>(value: T): DesktopResult<T> {
  return { ok: true, value, outcomeUnknown: false };
}

export function asTerminal(result: DesktopResult<unknown>): TerminalResult {
  return result.ok
    ? { ok: true, outcomeUnknown: false }
    : { ok: false, error: result.error, outcomeUnknown: result.outcomeUnknown };
}

function failure<T>(error: string, outcomeUnknown = false, code?: string): DesktopResult<T> {
  return code ? { ok: false, error, outcomeUnknown, code } : { ok: false, error, outcomeUnknown };
}

interface SocketLike {
  once(event: "connect" | "error", listener: (...args: any[]) => void): this;
  on(event: "data" | "end" | "close" | "error", listener: (...args: any[]) => void): this;
  removeAllListeners(): this;
  write(data: string): boolean;
  destroy(): this;
}

export interface DesktopClientDeps {
  connect: (socketPath: string) => SocketLike;
  spawnDetached: (bin: string, args: readonly string[], options: SpawnOptions) => {
    on?(event: "error", listener: (error: Error) => void): void;
    unref(): void;
  };
  readConfig: (path: string) => string | null;
  env: () => NodeJS.ProcessEnv;
  home: () => string;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  readTimeoutMs: number;
  actionTimeoutMs: number;
  sendTimeoutMs: number;
  appTimeoutMs: number;
}

export const defaultDesktopClientDeps: DesktopClientDeps = {
  connect: (socketPath) => createConnection(socketPath),
  spawnDetached: (executable, args, options) => spawn(executable, [...args], options),
  readConfig: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  },
  env: () => process.env,
  home: homedir,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
  readTimeoutMs: READ_TIMEOUT_MS,
  actionTimeoutMs: ACTION_TIMEOUT_MS,
  sendTimeoutMs: SEND_TIMEOUT_MS,
  appTimeoutMs: APP_TIMEOUT_MS,
};

function expandHome(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

function configuredSocket(text: string): string | null {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) return null;
    const match = /^socket\s*=\s*(?:"([^"]+)"|'([^']+)')\s*(#.*)?$/.exec(line);
    if (match) return match[1] ?? match[2] ?? null;
  }
  return null;
}

// hc's own order: HC_SOCKET, a top-level config.toml socket, then the XDG state dir.
// HC_SESSION and the XDG homes select the session; the per-terminal identity variables do not.
export function coreSocketPath(deps: Pick<DesktopClientDeps, "env" | "home" | "readConfig">): string {
  const env = deps.env();
  const home = deps.home();
  if (env.HC_SOCKET) return expandHome(env.HC_SOCKET, home);
  const configHome = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME : join(home, ".config");
  const config = deps.readConfig(join(configHome, "herdr-core", "config.toml"));
  const configured = config ? configuredSocket(config) : null;
  if (configured) return expandHome(configured, home);
  const stateHome = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME)
    ? env.XDG_STATE_HOME : join(home, ".local", "state");
  const session = env.HC_SESSION || "default";
  return join(stateHome, "herdr-core", session, `${session}.sock`);
}

interface CoreRequest<T> {
  method: string;
  params: Record<string, unknown>;
  schema: z.ZodType<T>;
  mutation: boolean;
  operation: string;
  timeoutMs: number;
  beforeWrite?: () => void;
}

interface PendingCoreRequest {
  id: number;
  request: CoreRequest<unknown>;
  written: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: DesktopResult<unknown>) => void;
}

const ErrorEnvelopeSchema = z.object({
  id: z.number(),
  error: z.object({
    message: z.string(),
    data: z.object({ kind: z.string() }).passthrough().nullable().optional(),
  }).passthrough(),
}).passthrough();

const ResultEnvelopeSchema = z.object({ id: z.number(), result: z.unknown() }).passthrough();

function connectFailure<T>(error: unknown): DesktopResult<T> {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
  const why = code ?? (error instanceof Error ? error.message : String(error));
  if (code && STOPPED_SOCKET_CODES.has(code)) {
    return failure(`herdr-core is not running (${why})`, false, CORE_STOPPED);
  }
  return failure(`herdr-core socket failed (${why})`, false);
}

// One handshaked socket for a sequence of calls, so identity check and action hit the same core.
class CoreSession {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private closed = false;
  private nextId = 0;
  private pending: PendingCoreRequest | null = null;
  status!: CoreStatus;

  private constructor(private readonly socket: SocketLike) {
    socket.on("error", (error: Error) => {
      const op = this.pending?.request.operation;
      this.fail(op ? `herdr-core ${op} failed: ${error.message}` : `herdr-core socket failed: ${error.message}`);
    });
    socket.on("end", () => this.onDisconnect());
    socket.on("close", () => this.onDisconnect());
    socket.on("data", (chunk: Buffer | string) => this.onData(chunk));
  }

  static async open(deps: DesktopClientDeps, socketPath: string): Promise<DesktopResult<CoreSession>> {
    const connected = await new Promise<DesktopResult<CoreSession>>((resolve) => {
      let socket: SocketLike;
      try {
        socket = deps.connect(socketPath);
      } catch (error) {
        resolve(connectFailure(error));
        return;
      }
      let settled = false;
      const finish = (result: DesktopResult<CoreSession>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        socket.removeAllListeners();
        socket.destroy();
        finish(failure("herdr-core socket connection timed out", false));
      }, deps.readTimeoutMs);
      socket.once("error", (error: Error & { code?: string }) => {
        socket.removeAllListeners();
        socket.destroy();
        finish(connectFailure(error));
      });
      socket.once("connect", () => {
        socket.removeAllListeners();
        finish(ok(new CoreSession(socket)));
      });
    });
    if (!connected.ok) return connected;

    const session = connected.value;
    const greeted = await session.request({
      method: "hello",
      params: { generation: HERDR_CORE_GENERATION },
      schema: HelloSchema,
      mutation: false,
      operation: "handshake",
      timeoutMs: deps.readTimeoutMs,
    });
    if (!greeted.ok) {
      session.close();
      return greeted;
    }
    if (greeted.value.generation !== HERDR_CORE_GENERATION) {
      session.close();
      return failure(`herdr-core does not speak protocol generation ${HERDR_CORE_GENERATION}; update Herdr Desktop`);
    }
    session.status = { version: greeted.value.version };
    return ok(session);
  }

  request<T>(req: CoreRequest<T>): Promise<DesktopResult<T>> {
    if (this.closed) {
      return Promise.resolve(failure(`herdr-core ${req.operation} lost its connection`, false));
    }
    if (this.pending) {
      return Promise.resolve(failure(`herdr-core ${req.operation} overlapped an active request`, false));
    }
    const id = ++this.nextId;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method: req.method, params: req.params })}\n`;
    // Run admission after verification so a drain refusal writes nothing to the socket.
    req.beforeWrite?.();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.fail(`herdr-core ${req.operation} timed out`);
      }, req.timeoutMs);
      const pending: PendingCoreRequest = {
        id,
        request: req as CoreRequest<unknown>,
        written: true,
        timer,
        resolve: resolve as (result: DesktopResult<unknown>) => void,
      };
      this.pending = pending;
      try {
        this.socket.write(payload);
      } catch (error) {
        pending.written = false;
        this.fail(`herdr-core ${req.operation} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  close(): void {
    this.onDisconnect();
  }

  private onDisconnect(): void {
    const op = this.pending?.request.operation;
    this.fail(op ? `herdr-core ${op} lost its connection` : "herdr-core lost its connection");
  }

  private onData(chunk: Buffer | string): void {
    if (this.closed) return;
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    if (Buffer.byteLength(this.buffer) > MAX_LINE_BYTES) {
      const op = this.pending?.request.operation;
      this.fail(op ? `herdr-core ${op} answered too much` : "herdr-core answered too much");
      return;
    }
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0 && !this.closed) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf("\n");
      const pending = this.pending;
      if (!pending) {
        this.fail("herdr-core sent an unsolicited message");
        return;
      }
      this.handleLine(pending, line);
    }
  }

  private handleLine(pending: PendingCoreRequest, line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.fail(`herdr-core ${pending.request.operation} returned malformed JSON`);
      return;
    }
    const refusal = ErrorEnvelopeSchema.safeParse(parsed);
    if (refusal.success) {
      if (refusal.data.id !== pending.id) {
        this.fail(`herdr-core ${pending.request.operation} returned an unexpected response id`);
        return;
      }
      // Every refusal is a definite answer: the core validated and declined.
      const kind = refusal.data.error.data?.kind ?? "error";
      const message = pending.id === 1
        ? `herdr-core refused protocol generation ${HERDR_CORE_GENERATION}: ${refusal.data.error.message}; update Herdr Desktop`
        : `herdr-core refused ${pending.request.operation}: ${refusal.data.error.message}`;
      this.settlePending(pending, failure(message, false, kind));
      return;
    }
    const answer = ResultEnvelopeSchema.safeParse(parsed);
    if (!answer.success || answer.data.id !== pending.id) {
      this.fail(`herdr-core ${pending.request.operation} returned an invalid envelope`);
      return;
    }
    const value = pending.request.schema.safeParse(answer.data.result);
    if (!value.success) {
      const message = pending.id === 1
        ? `herdr-core does not speak protocol generation ${HERDR_CORE_GENERATION}; update Herdr Desktop`
        : `herdr-core ${pending.request.operation} returned an unexpected answer`;
      this.fail(message);
      return;
    }
    this.settlePending(pending, ok(value.data));
  }

  private settlePending(pending: PendingCoreRequest, result: DesktopResult<unknown>): void {
    if (this.pending !== pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  private fail(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    const pending = this.pending;
    this.pending = null;
    if (pending) clearTimeout(pending.timer);
    this.socket.removeAllListeners();
    this.socket.destroy();
    pending?.resolve(failure(reason, pending.request.mutation && pending.written));
  }
}

export interface CoreSessionOps {
  readonly status: CoreStatus;
  list(labels?: Record<string, string>): Promise<DesktopResult<CoreTerminal[]>>;
  get(address: string): Promise<DesktopResult<CoreTerminal | null>>;
  read(address: string): Promise<DesktopResult<string>>;
  keys(address: string, keys: readonly string[]): Promise<DesktopResult<true>>;
  send(address: string, text: string, beforeWrite?: () => void): Promise<DesktopResult<{ started: boolean }>>;
  /** `terminal.kill`: hangup, then terminate, then kill; fails if the program is still running. */
  kill(address: string): Promise<DesktopResult<true>>;
}

export interface DesktopClient {
  socketPath(): string;
  withCore<T>(work: (core: CoreSessionOps) => Promise<DesktopResult<T>>): Promise<DesktopResult<T>>;
  hello(): Promise<DesktopResult<CoreStatus>>;
  list(labels?: Record<string, string>): Promise<DesktopResult<CoreTerminal[]>>;
  /** `herdr-app ls`, or a failure coded `WINDOW_CLOSED` when no window is open. */
  spaces(): Promise<DesktopResult<AppSpace[]>>;
  newSpace(spec: { name: string; folder: string; argv: readonly string[]; focus: boolean; beforeWrite?: () => void }): Promise<DesktopResult<AppCreated>>;
  splitRight(space: string, address: string): Promise<DesktopResult<string>>;
  focusTerminal(address: string): Promise<DesktopResult<true>>;
  renameSpace(space: string, name: string): Promise<DesktopResult<true>>;
  closeSpace(space: string): Promise<DesktopResult<true>>;
  /** Bring the window forward, opening it when closed, and wait until `status` answers. */
  raiseWindow(): Promise<TerminalResult>;
  /** Bring the window forward, opening it when closed, and return the first `ls` snapshot. */
  raiseAndList(): Promise<DesktopResult<AppSpace[]>>;
}

export function createDesktopClient(
  exec: TerminalExec,
  appBin: BinSpec,
  overrides: Partial<DesktopClientDeps> = {},
): DesktopClient {
  const deps: DesktopClientDeps = { ...defaultDesktopClientDeps, ...overrides };
  const socketPath = () => coreSocketPath(deps);
  const appEnv = () => binEnv(appBin, deps.env());

  const sessionOps = (session: CoreSession): CoreSessionOps => ({
    status: session.status,
    list: async (labels) => {
      const listed = await session.request({
        method: "terminal.list", params: labels ? { labels } : {}, schema: ListSchema,
        mutation: false, operation: "terminal list", timeoutMs: deps.readTimeoutMs,
      });
      return listed.ok ? ok(listed.value.terminals) : listed;
    },
    get: async (address) => {
      const got = await session.request({
        method: "terminal.get", params: { terminal: address }, schema: CoreTerminalSchema,
        mutation: false, operation: `terminal get for ${address}`, timeoutMs: deps.readTimeoutMs,
      });
      if (!got.ok) return got.code === "not_found" ? ok(null) : got;
      return got.value.address === address
        ? got
        : failure(`herdr-core answered about ${got.value.address} when asked about ${address}`);
    },
    read: async (address) => {
      const read = await session.request({
        method: "terminal.read", params: { terminal: address, lines: 0 }, schema: ReadSchema,
        mutation: false, operation: `screen read for ${address}`, timeoutMs: deps.readTimeoutMs,
      });
      return read.ok ? ok(read.value.text) : read;
    },
    keys: async (address, keys) => {
      const sent = await session.request({
        method: "terminal.keys", params: { terminal: address, keys: [...keys] }, schema: TurnSchema,
        mutation: true, operation: `key write to ${address}`, timeoutMs: deps.actionTimeoutMs,
      });
      return sent.ok ? ok(true) : sent;
    },
    send: async (address, text, beforeWrite) => {
      const sent = await session.request({
        method: "terminal.send", params: { terminal: address, text }, schema: SendSchema,
        mutation: true, operation: `paste to ${address}`, timeoutMs: deps.sendTimeoutMs,
        ...(beforeWrite ? { beforeWrite } : {}),
      });
      return sent.ok ? ok({ started: sent.value.started === true }) : sent;
    },
    kill: async (address) => {
      const killed = await session.request({
        method: "terminal.kill", params: { terminal: address }, schema: CoreTerminalSchema,
        mutation: true, operation: `kill of ${address}`, timeoutMs: deps.actionTimeoutMs,
      });
      if (!killed.ok) return killed;
      return killed.value.state === "live" ? failure(`herdr-core reports ${address} still running after the kill`) : ok(true);
    },
  });

  const withCore = async <T>(work: (core: CoreSessionOps) => Promise<DesktopResult<T>>): Promise<DesktopResult<T>> => {
    const opened = await CoreSession.open(deps, socketPath());
    if (!opened.ok) return opened;
    const session = opened.value;
    try {
      return await work(sessionOps(session));
    } finally {
      session.close();
    }
  };

  // `do` takes arguments as one JSON object so no value is ever parsed as a flag.
  const app = async <T>(
    args: string[],
    schema: z.ZodType<T>,
    operation: string,
    mutation: boolean,
    beforeWrite?: () => void,
    timeoutMs = deps.appTimeoutMs,
  ): Promise<DesktopResult<T>> => {
    const result = await exec(resolveBin(appBin), args, {
      timeoutMs,
      env: appEnv(),
      ...(beforeWrite ? { beforeSpawn: beforeWrite } : {}),
    });
    const stdout = result.stdout.trim();
    if (result.outcomeUnknown || result.overflowed || result.code === null) {
      const why = result.stderr.trim() || (
        result.overflowed ? "output exceeded buffer"
          : result.outcomeUnknown ? "timed out"
          : "ended without an exit code"
      );
      return failure(`Herdr Desktop ${operation} failed: ${why}`, mutation);
    }
    if (result.code !== 0) {
      if (/no Herdr window/i.test(result.stderr)) {
        return failure("Herdr Desktop is not open", false, WINDOW_CLOSED);
      }
      try {
        const parsed = AppErrorSchema.safeParse(JSON.parse(stdout));
        if (parsed.success) return failure(`Herdr Desktop refused ${operation}: ${parsed.data.error}`);
      } catch {
        // Non-JSON stderr/stdout failure; fall through to the generic message below.
      }
      const why = result.stderr.trim() || stdout || "no answer";
      return failure(`Herdr Desktop ${operation} failed: ${why}`, false);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(stdout);
    } catch {
      return failure(`Herdr Desktop ${operation} returned malformed JSON`, mutation);
    }
    const parsed = schema.safeParse(raw);
    return parsed.success
      ? ok(parsed.data)
      : failure(`Herdr Desktop ${operation} returned an unexpected answer`, mutation);
  };

  const appDo = <T>(command: string, params: Record<string, unknown>, schema: z.ZodType<T>, beforeWrite?: () => void) =>
    app(["do", command, JSON.stringify(params)], schema, command, true, beforeWrite);

  const appDoOk = async (command: string, params: Record<string, unknown>): Promise<DesktopResult<true>> => {
    const done = await appDo(command, params, AppOkSchema);
    return done.ok ? ok(true) : done;
  };

  const readStatus = async (timeoutMs = deps.appTimeoutMs): Promise<DesktopResult<true>> => {
    const shown = await app(["status"], AppStatusSchema, "status", false, undefined, timeoutMs);
    return shown.ok ? ok(true) : shown;
  };

  const readSpaces = async (timeoutMs = deps.appTimeoutMs): Promise<DesktopResult<AppSpace[]>> => {
    const listed = await app(["ls"], AppListSchema, "ls", false, undefined, timeoutMs);
    return listed.ok ? ok(listed.value.spaces) : listed;
  };

  const waitForOpen = async <T>(
    probe: (timeoutMs: number) => Promise<DesktopResult<T>>,
  ): Promise<DesktopResult<T>> => {
    const spawnFailure: { error: Error | null } = { error: null };
    try {
      // Bare `herdr-app` raises an open window or becomes one, so it must outlive the daemon.
      const child = deps.spawnDetached(resolveBin(appBin), [], { detached: true, stdio: "ignore", env: appEnv() });
      child.on?.("error", (error) => { spawnFailure.error = error; });
      child.unref();
    } catch (error) {
      return failure(`Herdr Desktop could not be opened: ${String(error)}`);
    }
    const deadline = deps.now() + deps.appTimeoutMs;
    for (;;) {
      const shown = await probe(Math.max(1, deadline - deps.now()));
      if (shown.ok) return shown;
      if (spawnFailure.error) {
        return failure(`Herdr Desktop could not be opened: ${spawnFailure.error.message}`);
      }
      if (shown.code !== WINDOW_CLOSED || deps.now() >= deadline) {
        return failure(shown.error, true);
      }
      await deps.sleep(Math.min(200, deadline - deps.now()));
    }
  };

  return {
    socketPath,
    withCore,
    hello: () => withCore(async (core) => ok(core.status)),
    list: (labels) => withCore((core) => core.list(labels)),
    spaces: () => readSpaces(),
    newSpace: (spec) => appDo("space.new", {
      name: spec.name, folder: spec.folder, argv: [...spec.argv], focus: spec.focus, machine: "",
    }, AppCreatedSchema, spec.beforeWrite),
    splitRight: async (space, address) => {
      const pane = await terminalPane(space, address);
      if (!pane.ok) return pane;
      const split = await appDo("pane.split", { direction: "right", pane: pane.value }, AppSplitSchema);
      return split.ok ? ok(split.value.terminal) : split;
    },
    focusTerminal: (address) => appDoOk("pane.focus", { terminal: address }),
    renameSpace: (space, name) => appDoOk("space.rename", { id: space, name }),
    closeSpace: (space) => appDoOk("space.close", { id: space, confirmed: true }),
    raiseWindow: async () => asTerminal(await waitForOpen(readStatus)),
    raiseAndList: () => waitForOpen(readSpaces),
  };

  async function terminalPane(spaceId: string, address: string): Promise<DesktopResult<string>> {
    const shown = await readSpaces();
    if (!shown.ok) return shown;
    const space = shown.value.find((candidate) => candidate.id === spaceId);
    if (space) {
      for (const tab of space.tabs) {
        const found = tab.terminals.find((terminal) => terminal.terminal === address);
        if (found) return ok(found.pane);
      }
    }
    return failure(`Herdr Desktop shows no pane for ${address} in space ${spaceId}`);
  }
}
