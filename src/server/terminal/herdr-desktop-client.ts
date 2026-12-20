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
/** `terminal.send` waits for ~3 s of quiet, and up to 60 s for a person's unsent draft. */
const SEND_TIMEOUT_MS = 75_000;
const ACTION_TIMEOUT_MS = 10_000;
const APP_TIMEOUT_MS = 10_000;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_TERMINALS = 2_000;
const MAX_LABELS = 256;

export const CORE_STOPPED = "mission_core_stopped";
export const WINDOW_CLOSED = "mission_window_closed";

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

const HelloSchema = z.object({
  generation: z.number().int().nonnegative(),
  version: z.string(),
  core: z.object({ id: Id }).passthrough(),
}).passthrough();

const CoreStatusSchema = z.object({
  version: z.string(),
  core: z.object({ id: Id }).passthrough(),
}).passthrough();
export type CoreStatus = z.infer<typeof CoreStatusSchema>;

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

export type CoreTerminal = z.infer<typeof CoreTerminalSchema>;
export type AppSpace = z.infer<typeof AppSpaceSchema>;
export type AppCreated = z.infer<typeof AppCreatedSchema>;

export type DesktopResult<T> =
  | { ok: true; value: T; outcomeUnknown: false }
  | { ok: false; error: string; outcomeUnknown: boolean; code?: string };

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

/** A top-level `socket = "..."` in herdr-core's config.toml, read the way the core reads it. */
function configuredSocket(text: string): string | null {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) return null;
    const match = /^socket\s*=\s*"([^"]+)"\s*(#.*)?$/.exec(line);
    if (match) return match[1]!;
  }
  return null;
}

/**
 * Where the core this daemon addresses listens: `HC_SOCKET`, then a `socket` in its
 * config.toml, then `<state>/herdr-core/<session>/<session>.sock`, the same order hc uses.
 * `HC_SESSION` and the XDG homes select the session; the per-terminal identity variables do not.
 */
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

const ErrorEnvelopeSchema = z.object({
  id: z.number(),
  error: z.object({
    message: z.string(),
    data: z.object({ kind: z.string() }).passthrough().nullable().optional(),
  }).passthrough(),
}).passthrough();

const ResultEnvelopeSchema = z.object({ id: z.number(), result: z.unknown() }).passthrough();

/**
 * One connection, `hello` then one request, two answers. The hello pins the generation on the
 * same connection the request uses, so a core that cannot speak it refuses before anything is
 * written to a terminal.
 */
function coreCall<T>(deps: DesktopClientDeps, socketPath: string, request: CoreRequest<T>): Promise<DesktopResult<T>> {
  return new Promise((resolve) => {
    // The admission guard runs before anything is sent; a throw rejects this call.
    request.beforeWrite?.();
    const socket = deps.connect(socketPath);
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let connected = false;
    let written = false;
    let settled = false;
    let hello: z.infer<typeof HelloSchema> | null = null;
    const finish = (result: DesktopResult<T>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };
    const lost = (why: string): void => {
      if (!connected) {
        finish(failure(`herdr-core is not running (${why})`, false, CORE_STOPPED));
        return;
      }
      finish(failure(`herdr-core ${request.operation} ${why}`, request.mutation && written));
    };
    const timer = setTimeout(() => lost("timed out"), request.timeoutMs);
    socket.once("error", (error: Error & { code?: string }) => lost(error.code ?? error.message));
    socket.once("connect", () => {
      connected = true;
      socket.removeAllListeners();
      socket.on("error", (error: Error) => lost(`failed: ${error.message}`));
      socket.on("end", () => lost("lost its connection"));
      socket.on("close", () => lost("lost its connection"));
      socket.on("data", (chunk: Buffer | string) => {
        buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
        if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
          finish(failure(`herdr-core ${request.operation} answered too much`, request.mutation && written));
          return;
        }
        let newline = buffer.indexOf("\n");
        while (newline >= 0 && !settled) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            finish(failure(`herdr-core ${request.operation} returned malformed JSON`, request.mutation && written));
            return;
          }
          const refusal = ErrorEnvelopeSchema.safeParse(parsed);
          if (refusal.success) {
            const message = refusal.data;
            const kind = message.error.data?.kind ?? "error";
            // Every refusal is a definite answer: the core validated and declined.
            finish(failure(
              message.id === 1
                ? `herdr-core refused protocol generation ${HERDR_CORE_GENERATION}: ${message.error.message}; update Herdr Desktop`
                : `herdr-core refused ${request.operation}: ${message.error.message}`,
              false,
              kind,
            ));
            return;
          }
          const answer = ResultEnvelopeSchema.safeParse(parsed);
          if (!answer.success) {
            finish(failure(`herdr-core ${request.operation} returned an invalid envelope`, request.mutation && written));
            return;
          }
          const message = answer.data;
          if (message.id === 1) {
            const greeted = HelloSchema.safeParse(message.result);
            if (!greeted.success || greeted.data.generation !== HERDR_CORE_GENERATION) {
              finish(failure(`herdr-core does not speak protocol generation ${HERDR_CORE_GENERATION}; update Herdr Desktop`));
              return;
            }
            hello = greeted.data;
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: request.method, params: request.params })}\n`);
            written = true;
            continue;
          }
          if (!hello) {
            finish(failure(`herdr-core answered ${request.operation} before its handshake`, request.mutation && written));
            return;
          }
          const value = request.schema.safeParse(message.result);
          finish(value.success
            ? { ok: true, value: value.data, outcomeUnknown: false }
            : failure(`herdr-core ${request.operation} returned an unexpected answer`, request.mutation && written));
          return;
        }
      });
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { generation: HERDR_CORE_GENERATION } })}\n`);
    });
  });
}

export interface DesktopClient {
  socketPath(): string;
  hello(): Promise<DesktopResult<CoreStatus>>;
  list(): Promise<DesktopResult<CoreTerminal[]>>;
  get(address: string): Promise<DesktopResult<CoreTerminal | null>>;
  read(address: string): Promise<DesktopResult<string>>;
  keys(address: string, keys: readonly string[], beforeWrite?: () => void): Promise<TerminalResult>;
  send(address: string, text: string, beforeWrite?: () => void): Promise<TerminalResult>;
  /** `herdr-app ls`, or a failure coded `WINDOW_CLOSED` when no window is open. */
  spaces(): Promise<DesktopResult<AppSpace[]>>;
  newSpace(spec: { name: string; folder: string; argv: readonly string[]; focus: boolean; beforeWrite?: () => void }): Promise<DesktopResult<AppCreated>>;
  splitRight(address: string): Promise<DesktopResult<string>>;
  focusTerminal(address: string): Promise<TerminalResult>;
  renameSpace(space: string, name: string): Promise<TerminalResult>;
  closeSpace(space: string): Promise<TerminalResult>;
  /** Bring the window forward, opening it when closed, and wait until it answers. */
  raiseWindow(): Promise<TerminalResult>;
}

export function createDesktopClient(
  exec: TerminalExec,
  coreBin: BinSpec,
  appBin: BinSpec,
  overrides: Partial<DesktopClientDeps> = {},
): DesktopClient {
  const deps: DesktopClientDeps = { ...defaultDesktopClientDeps, ...overrides };
  const socketPath = () => coreSocketPath(deps);
  const core = <T>(request: Omit<CoreRequest<T>, "timeoutMs"> & { timeoutMs?: number }) =>
    coreCall(deps, socketPath(), {
      ...request,
      timeoutMs: request.timeoutMs ?? (request.mutation ? deps.actionTimeoutMs : deps.readTimeoutMs),
    });
  const appEnv = () => binEnv(appBin, deps.env());

  /**
   * One `herdr-app` invocation. `do` takes its arguments as one JSON object, so no value is
   * ever parsed as a flag. A window that is not open is its own code: it is a state the
   * operator can fix, not a refusal of the request.
   */
  const app = async <T>(
    args: string[],
    schema: z.ZodType<T>,
    operation: string,
    mutation: boolean,
    beforeWrite?: () => void,
  ): Promise<DesktopResult<T>> => {
    const result = await exec(resolveBin(appBin), args, {
      timeoutMs: deps.appTimeoutMs,
      env: appEnv(),
      ...(beforeWrite ? { beforeSpawn: beforeWrite } : {}),
    });
    const stdout = result.stdout.trim();
    if (result.code !== 0) {
      if (/no Herdr window/i.test(result.stderr)) {
        return failure("Herdr Desktop is not open", false, WINDOW_CLOSED);
      }
      let refused: string | null = null;
      try {
        const parsed = AppErrorSchema.safeParse(JSON.parse(stdout));
        refused = parsed.success ? parsed.data.error : null;
      } catch {
        refused = null;
      }
      if (refused) return failure(`Herdr Desktop refused ${operation}: ${refused}`);
      const why = result.stderr.trim() || "no answer";
      return failure(`Herdr Desktop ${operation} failed: ${why}`, mutation && result.outcomeUnknown);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(stdout);
    } catch {
      return failure(`Herdr Desktop ${operation} returned malformed JSON`, mutation);
    }
    const parsed = schema.safeParse(raw);
    return parsed.success
      ? { ok: true, value: parsed.data, outcomeUnknown: false }
      : failure(`Herdr Desktop ${operation} returned an unexpected answer`, mutation);
  };
  const appDo = <T>(command: string, params: Record<string, unknown>, schema: z.ZodType<T>, beforeWrite?: () => void) =>
    app(["do", command, JSON.stringify(params)], schema, command, true, beforeWrite);

  const status = () => app(["status"], z.object({}).passthrough(), "status", false);

  return {
    socketPath,
    hello: () => coreHello(deps, socketPath()),
    list: async () => {
      const listed = await core({ method: "terminal.list", params: {}, schema: ListSchema, mutation: false, operation: "terminal list" });
      return listed.ok ? { ok: true, value: listed.value.terminals, outcomeUnknown: false } : listed;
    },
    get: async (address) => {
      const got = await core({ method: "terminal.get", params: { terminal: address }, schema: CoreTerminalSchema, mutation: false, operation: `terminal get for ${address}` });
      if (!got.ok) return got.code === "not_found" ? { ok: true, value: null, outcomeUnknown: false } : got;
      return got.value.address === address
        ? got
        : failure(`herdr-core answered about ${got.value.address} when asked about ${address}`);
    },
    read: async (address) => {
      const read = await core({ method: "terminal.read", params: { terminal: address, lines: 0 }, schema: ReadSchema, mutation: false, operation: `screen read for ${address}` });
      return read.ok ? { ok: true, value: read.value.text, outcomeUnknown: false } : read;
    },
    keys: async (address, keys, beforeWrite) => asTerminal(await core({
      method: "terminal.keys", params: { terminal: address, keys: [...keys] }, schema: TurnSchema,
      mutation: true, operation: `key write to ${address}`, ...(beforeWrite ? { beforeWrite } : {}),
    })),
    send: async (address, text, beforeWrite) => asTerminal(await core({
      method: "terminal.send", params: { terminal: address, text }, schema: TurnSchema,
      mutation: true, operation: `paste to ${address}`, timeoutMs: deps.sendTimeoutMs,
      ...(beforeWrite ? { beforeWrite } : {}),
    })),
    spaces: async () => {
      const listed = await app(["ls"], AppListSchema, "ls", false);
      return listed.ok ? { ok: true, value: listed.value.spaces, outcomeUnknown: false } : listed;
    },
    newSpace: (spec) => appDo("space.new", {
      name: spec.name, folder: spec.folder, argv: [...spec.argv], focus: spec.focus, machine: "",
    }, AppCreatedSchema, spec.beforeWrite),
    splitRight: async (address) => {
      const pane = await terminalPane(address);
      if (!pane.ok) return pane;
      const split = await appDo("pane.split", { direction: "right", pane: pane.value }, AppSplitSchema);
      return split.ok ? { ok: true, value: split.value.terminal, outcomeUnknown: false } : split;
    },
    focusTerminal: async (address) => asTerminal(await appDo("pane.focus", { terminal: address }, AppOkSchema)),
    renameSpace: async (space, name) => asTerminal(await appDo("space.rename", { id: space, name }, AppOkSchema)),
    closeSpace: async (space) => asTerminal(await appDo("space.close", { id: space, confirmed: true }, AppOkSchema)),
    raiseWindow: async () => {
      try {
        // A bare `herdr-app` raises an open window and returns, or becomes the window. Either
        // way it is detached: this call must not own the person's app.
        const child = deps.spawnDetached(resolveBin(appBin), [], { detached: true, stdio: "ignore", env: appEnv() });
        child.on?.("error", () => {});
        child.unref();
      } catch (error) {
        return { ok: false, outcomeUnknown: false, error: `Herdr Desktop could not be opened: ${String(error)}` };
      }
      const deadline = deps.now() + deps.appTimeoutMs;
      for (;;) {
        const shown = await status();
        if (shown.ok) return { ok: true, outcomeUnknown: false };
        if (shown.code !== WINDOW_CLOSED || deps.now() >= deadline) {
          return { ok: false, outcomeUnknown: true, error: shown.error };
        }
        await deps.sleep(200);
      }
    },
  };

  async function terminalPane(address: string): Promise<DesktopResult<string>> {
    const shown = await app(["ls"], AppListSchema, "ls", false);
    if (!shown.ok) return shown;
    for (const space of shown.value.spaces) {
      for (const tab of space.tabs) {
        const found = tab.terminals.find((terminal) => terminal.terminal === address);
        if (found) return { ok: true, value: found.pane, outcomeUnknown: false };
      }
    }
    return failure(`Herdr Desktop shows no pane for ${address}`);
  }
}

/**
 * The core's identity and version, under the handshake every call makes. The generation is
 * already checked by then, so a reachable answer here is a compatible core.
 */
function coreHello(deps: DesktopClientDeps, socketPath: string): Promise<DesktopResult<CoreStatus>> {
  return coreCall(deps, socketPath, {
    method: "server.status", params: {}, schema: CoreStatusSchema,
    mutation: false, operation: "status", timeoutMs: deps.readTimeoutMs,
  });
}
