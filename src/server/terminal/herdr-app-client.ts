import { randomBytes } from "node:crypto";
import { z } from "zod";

import { binEnv, resolveBin } from "./bin.ts";
import type { TerminalExec } from "./exec.ts";
import type { BinSpec, TerminalResult } from "./types.ts";

/**
 * The Herdr app's two transports, and nothing else.
 *
 * The app is split in two and so is this client. **herdr-core** (`hc`) owns the terminals:
 * it starts them, types into them, reads them and ends them, and it keeps running when the
 * window is closed. **The app** (`herdr-app`) owns the layout drawn around them - spaces,
 * tabs, their names, what is focused and what is settled. A terminal is placed in that layout
 * by two labels alone (`herdr.space`, `herdr.tab`): the app adopts any core terminal carrying
 * them, creating the space or tab with exactly that id when it does not exist yet.
 *
 * That split decides which side each operation uses. Anything that must work with the window
 * closed - launching, writing, reading, ending a session - goes to the core. Only what is
 * meaningless without a window - naming, focusing, settling - goes to the app.
 *
 * The core is spoken to as JSON-RPC over `hc connect`, one request per subprocess. That is the
 * API the CLI itself is built on: the full `Terminal` record (labels, root pid) that `hc ls`
 * abbreviates, typed `{kind}` refusals rather than prose, and every payload on stdin instead
 * of argv, which is where the exec seam asks human-authored text to go.
 */

const READ_TIMEOUT_MS = 5_000;
const ACTION_TIMEOUT_MS = 15_000;
/**
 * `terminal.send` holds a delivery while the person is typing a draft into that terminal
 * (herdr-core's `draft_wait`, 60 seconds after their last key by default), so it is allowed
 * longer than that before the wait counts as an outcome nobody could see.
 */
const SEND_TIMEOUT_MS = 75_000;
const MAX_TERMINALS = 10_000;

/** `hc`. Its catalog entry drops the variables that would make a request act as one terminal. */
export const HERDR_CORE_BIN: BinSpec = { id: "herdr-core" };

export type HerdrAppResult<T> =
  | { ok: true; value: T; outcomeUnknown: false }
  | { ok: false; error: string; outcomeUnknown: boolean; kind?: string };

const Labels = z.record(z.string(), z.string());

export const CoreTerminalSchema = z.object({
  /** `t7`; a connected machine's terminal is `machine/t7`. */
  address: z.string().min(1),
  /** The terminal's root process: for an argv launch, the agent itself. */
  pid: z.number().int().nullable(),
  cwd: z.string(),
  /** `"live"` or `"finished"`. */
  state: z.string(),
  exit_code: z.number().int().nullable().optional(),
  labels: Labels.default({}),
  foreground: z.object({ pid: z.number().int(), cwd: z.string() }).nullable().optional(),
});

const TerminalListSchema = z.object({ terminals: z.array(CoreTerminalSchema).max(MAX_TERMINALS) });
const TerminalReadSchema = z.object({ text: z.string() });
const TurnSchema = z.object({ turn: z.number().int() });
const AnySchema = z.unknown();

const RpcReplySchema = z.union([
  z.object({ id: z.literal(1), result: z.unknown() }),
  z.object({
    id: z.literal(1).nullable(),
    error: z.object({
      message: z.string(),
      data: z.object({ kind: z.string().optional() }).passthrough().nullable().optional(),
    }),
  }),
]);

const AppTerminalSchema = z.object({ terminal: z.string().nullable().optional(), pane: z.string() });
const AppTabSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  settled: z.boolean().optional(),
  terminals: z.array(AppTerminalSchema),
});
const AppSpaceSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  /** Null for this computer; a space on another machine is not ours to address. */
  machine: z.string().nullable().optional(),
  tabs: z.array(AppTabSchema),
});
const AppLayoutSchema = z.object({ spaces: z.array(AppSpaceSchema) });
const AppStatusSchema = z.object({
  space: z.string().nullable().optional(),
  tab: z.string().nullable().optional(),
  focused_pane: z.string().nullable().optional(),
});
const AppOkSchema = z.object({ ok: z.literal(true) });
const AppErrorSchema = z.object({ error: z.string() });

export type CoreTerminal = z.infer<typeof CoreTerminalSchema>;
export type AppLayout = z.infer<typeof AppLayoutSchema>;
export type AppStatus = z.infer<typeof AppStatusSchema>;

export interface CoreRunSpec {
  argv: readonly string[] | null;
  cwd: string;
  labels: Record<string, string>;
}

export interface HerdrAppClientDeps {
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** A fresh layout id: `sp…` for a space, `tb…` for a tab, as the app spells its own. */
  newId: (prefix: "sp" | "tb") => string;
}

export const defaultHerdrAppClientDeps: HerdrAppClientDeps = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
  newId: (prefix) => `${prefix}${randomBytes(16).toString("hex")}`,
};

function failure<T>(error: string, outcomeUnknown: boolean, kind?: string): HerdrAppResult<T> {
  return kind ? { ok: false, error, outcomeUnknown, kind } : { ok: false, error, outcomeUnknown };
}

export function asTerminal(result: HerdrAppResult<unknown>): TerminalResult {
  return result.ok
    ? { ok: true, outcomeUnknown: false }
    : { ok: false, error: result.error, outcomeUnknown: result.outcomeUnknown };
}

export interface HerdrAppClient {
  /** Live terminals on this computer's core, optionally only those carrying every label. */
  list(labels?: Record<string, string>): Promise<HerdrAppResult<CoreTerminal[]>>;
  get(address: string): Promise<HerdrAppResult<CoreTerminal>>;
  run(spec: CoreRunSpec): Promise<HerdrAppResult<CoreTerminal>>;
  /** Paste `text` and press Enter, once the person is not mid-draft in that terminal. */
  send(address: string, text: string): Promise<HerdrAppResult<unknown>>;
  keys(address: string, keys: readonly string[]): Promise<HerdrAppResult<unknown>>;
  read(address: string): Promise<HerdrAppResult<string>>;
  kill(address: string): Promise<HerdrAppResult<unknown>>;
  /** Whether the core answers at all. */
  coreStatus(): Promise<HerdrAppResult<unknown>>;
  /** The app's layout, or a failure when the app is not running. */
  layout(): Promise<HerdrAppResult<AppLayout>>;
  status(): Promise<HerdrAppResult<AppStatus>>;
  /** Run one app command (`space.rename`, `agent.focus`, ...) with string arguments. */
  command(name: string, args: Record<string, string>): Promise<HerdrAppResult<true>>;
}

export function createHerdrAppClient(
  exec: TerminalExec,
  appBin: BinSpec,
  coreBin: BinSpec = HERDR_CORE_BIN,
): HerdrAppClient {
  /**
   * One request to the core. A reply line - a result or a typed refusal - is a known outcome.
   * No reply is not: for a MUTATION the request may already have been carried out when `hc`
   * died or timed out, so it is reported as unknown, which keeps callers from rolling back a
   * terminal that may be holding a live agent.
   */
  const rpc = async <T>(
    method: string,
    params: Record<string, unknown>,
    schema: z.ZodType<T>,
    { mutation, timeoutMs }: { mutation: boolean; timeoutMs: number },
  ): Promise<HerdrAppResult<T>> => {
    const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    const r = await exec(resolveBin(coreBin), ["connect"], {
      input: `${request}\n`,
      timeoutMs,
      env: binEnv(coreBin),
    });
    const line = r.stdout.split("\n").find((text) => text.trim().length > 0);
    if (!line) {
      const why = r.stderr.trim() || (r.outcomeUnknown ? "did not answer in time" : "did not answer");
      return failure(`Herdr's terminal core (${method}): ${why}`, mutation || r.outcomeUnknown);
    }
    let reply: z.infer<typeof RpcReplySchema>;
    try {
      reply = RpcReplySchema.parse(JSON.parse(line));
    } catch {
      return failure(`Herdr's terminal core sent an unreadable reply to ${method}`, mutation);
    }
    if ("error" in reply) {
      return failure(reply.error.message, false, reply.error.data?.kind);
    }
    const parsed = schema.safeParse(reply.result);
    return parsed.success
      ? { ok: true, value: parsed.data, outcomeUnknown: false }
      // The request was answered, so a mutation was carried out even if its echo is unfamiliar.
      : failure(`Herdr's terminal core sent an unexpected ${method} result`, false);
  };

  /** One app CLI call. The app answers JSON on stdout, `{"error"}` with exit 1 on a refusal. */
  const app = async <T>(
    args: readonly string[],
    schema: z.ZodType<T>,
    mutation: boolean,
  ): Promise<HerdrAppResult<T>> => {
    const r = await exec(resolveBin(appBin), [...args], {
      timeoutMs: mutation ? ACTION_TIMEOUT_MS : READ_TIMEOUT_MS,
      env: binEnv(appBin),
    });
    let body: unknown = null;
    try {
      body = JSON.parse(r.stdout);
    } catch {
      body = null;
    }
    const refused = AppErrorSchema.safeParse(body);
    if (refused.success) return failure(refused.data.error, false);
    if (r.code !== 0) {
      const why = r.stderr.trim() || "the Herdr app did not answer";
      return failure(why, mutation && r.outcomeUnknown);
    }
    const parsed = schema.safeParse(body);
    return parsed.success
      ? { ok: true, value: parsed.data, outcomeUnknown: false }
      : failure(`The Herdr app sent an unexpected answer to ${args[0] ?? "a command"}`, false);
  };

  const read = { mutation: false, timeoutMs: READ_TIMEOUT_MS };
  const act = { mutation: true, timeoutMs: ACTION_TIMEOUT_MS };

  return {
    async list(labels = {}) {
      const listed = await rpc("terminal.list", { labels }, TerminalListSchema, read);
      return listed.ok ? { ...listed, value: listed.value.terminals } : listed;
    },
    get: (address) => rpc("terminal.get", { terminal: address }, CoreTerminalSchema, read),
    run: (spec) =>
      rpc(
        "terminal.run",
        {
          ...(spec.argv ? { argv: [...spec.argv] } : {}),
          cwd: spec.cwd,
          labels: spec.labels,
          // As the app starts its own: a lost terminal (core crash, reboot) comes back as a
          // shell in its last folder at the same address, so a card never points at nothing.
          keep: true,
          // Not a child of whatever terminal the daemon was launched from, which would end it
          // with that terminal and type notes about it there.
          no_parent: true,
          no_notify: true,
        },
        CoreTerminalSchema,
        act,
      ),
    send: (address, text) =>
      rpc("terminal.send", { terminal: address, text }, AnySchema, { mutation: true, timeoutMs: SEND_TIMEOUT_MS }),
    keys: (address, keys) => rpc("terminal.keys", { terminal: address, keys: [...keys] }, TurnSchema, act),
    async read(address) {
      const r = await rpc("terminal.read", { terminal: address, lines: 0 }, TerminalReadSchema, read);
      return r.ok ? { ...r, value: r.value.text } : r;
    },
    kill: (address) => rpc("terminal.kill", { terminal: address }, AnySchema, act),
    coreStatus: () => rpc("server.status", {}, AnySchema, read),
    layout: () => app(["ls"], AppLayoutSchema, false),
    status: () => app(["status"], AppStatusSchema, false),
    async command(name, args) {
      const argv = ["do", name, ...Object.entries(args).flatMap(([key, value]) => [`--${key}`, value])];
      const r = await app(argv, AppOkSchema, true);
      return r.ok ? { ok: true, value: true, outcomeUnknown: false } : r;
    },
  };
}
