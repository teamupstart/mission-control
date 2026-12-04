import { homedir } from "node:os";
import type { PiApi, PiContext, PiEvent } from "../api.ts";
import {
  ALL_COMMAND,
  COMPONENTS,
  defaultsFromOptions,
  overridesForAll,
  parseAllCommand,
} from "../../modv2/hooks/visibility.ts";
import { dispatchIntentFor, type DispatchIntent } from "@shared/home-dispatch.ts";
import { intentNudge } from "../../mod/flows/tool.ts";
import { LAUNCHER_COMMAND, parseLauncherCommand } from "../../modv2/hooks/launcher-command.ts";
import { LAUNCHER_TOOL, LAUNCHER_TOOL_DESCRIPTION, LAUNCHER_TOOL_SCHEMA } from "../../modv2/hooks/launcher-tool.ts";
import { createDaemonFetcher } from "./daemon.ts";
import { PiLauncher, RECEIPT_ENTRY, TOOL_UNAVAILABLE } from "./launcher.ts";
import { HeadlessSession, homeSessionEligible, type HeadlessDeps, type PiStartReason } from "./session.ts";
import { fileOverridesStore, overridesPath } from "./store.ts";
import { truncate } from "./text.ts";
import { hasHeadlessApi, type PiHeadlessApi, type PiUiContext } from "./types.ts";

/**
 * Pi headless mode: the Mission Control surfaces a hand-run Pi session draws, behind the
 * `pi-headless` preview flag. The daemon is the gate: it refuses a Pi registration while the flag
 * (or Headless mode) is off, and the poller then reads `off` and draws nothing. See
 * `docs/headless-mode.md#pi-sessions` and `docs/plans/pi-headless-mode/plan.md`.
 */

export interface HeadlessOptions {
  env?: Readonly<Record<string, string | undefined>>;
  /** A test injects the daemon and the store; Pi gets the real ones. */
  deps?: Partial<HeadlessDeps>;
}

const START_REASONS: ReadonlySet<string> = new Set(["startup", "reload", "new", "resume", "fork"]);

function depsFor(options: HeadlessOptions): HeadlessDeps {
  const env = options.env ?? process.env;
  return {
    fetcher: options.deps?.fetcher ?? createDaemonFetcher({ ...env, HOME: env.HOME ?? homedir() }),
    store: options.deps?.store ?? fileOverridesStore(overridesPath(env)),
    defaults: options.deps?.defaults ?? defaultsFromOptions({}),
    ...(options.deps?.after ? { after: options.deps.after } : {}),
    ...(options.deps?.now ? { now: options.deps.now } : {}),
  };
}

/** What the rest of the extension asks headless mode. */
export interface HeadlessControl {
  /** Whether the launcher took exactly this prompt as a task's description, so no lifecycle report names it. */
  tookInput(text: string): boolean;
}

const NONE: HeadlessControl = { tookInput: () => false };

/** The custom message type the dispatch nudge travels in; Pi shows it to the model, not the person. */
export const NUDGE_MESSAGE = "mission-control-dispatch-nudge";

/** Wires headless mode into `pi`. Call once, from the extension's factory, for a hand-run session only. */
export function startHeadless(pi: PiApi, options: HeadlessOptions = {}): HeadlessControl {
  if (!hasHeadlessApi(pi)) return NONE;
  const api: PiHeadlessApi = pi;
  const env = options.env ?? process.env;
  const deps = depsFor(options);
  let session: HeadlessSession | null = null;
  let launcher: PiLauncher | null = null;
  let toolRegistered = false;
  let nudge: DispatchIntent | null = null;
  const after = deps.after ?? ((ms: number, fn: () => void) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  });

  const registerTool = () => {
    // Pi keeps a tool for the life of the process; registering it again would only replace it.
    if (toolRegistered) return;
    toolRegistered = true;
    api.registerTool({
      name: LAUNCHER_TOOL,
      label: "Start a Mission Control task",
      description: LAUNCHER_TOOL_DESCRIPTION,
      promptSnippet: "start_dispatch: propose a Mission Control task the person asked for; they confirm it above the prompt",
      parameters: LAUNCHER_TOOL_SCHEMA as unknown as Record<string, unknown>,
      execute: async (_id, args) => {
        const line = launcher ? await launcher.tool((args ?? {}) as Record<string, unknown>) : TOOL_UNAVAILABLE;
        return { content: [{ type: "text", text: line }], details: {} };
      },
    });
  };

  const stopSession = () => {
    launcher?.stop();
    launcher = null;
    session?.stop();
    session = null;
  };

  const safe = (fn: (event: PiEvent, ctx: PiUiContext) => unknown) => async (event: PiEvent, ctx: PiContext) => {
    try { return await fn(event, ctx as PiUiContext); } catch { return undefined; }
  };

  api.on("session_start", safe((event, ctx) => {
    stopSession();
    if (!homeSessionEligible(ctx, { managed: false, env })) return;
    const reason = START_REASONS.has(event.reason ?? "") ? (event.reason as PiStartReason) : "resume";
    const current = new HeadlessSession(ctx, deps, reason);
    session = current;
    const next = new PiLauncher({
      ui: ctx.ui,
      fetcher: deps.fetcher,
      session: { sessionId: current.sessionId, cwd: current.cwd, live: () => session === current },
      register: () => current.register(),
      appendEntry: (type, data) => api.appendEntry(type, data),
      registerTool,
      after,
    });
    launcher = next;
    current.onRegistered((answer) => next.registered(answer));
    current.start();
    next.start(current.fresh);
    // The menu needs the daemon's answer even when the banner is hidden and nothing polls.
    if (current.fresh) void current.register();
  }));
  api.on("session_shutdown", safe(() => stopSession()));
  api.on("input", safe((event) => {
    if (event.source !== "interactive") return undefined;
    session?.noteActivity(false);
    const text = event.text ?? "";
    if (launcher?.submit(text) === "handled") return { action: "handled" };
    nudge = launcher?.toolReady ? dispatchIntentFor(text) : null;
    return undefined;
  }));
  // Words that ask for Mission Control nudge Pi to its tool, as modv2 nudges Claude, for that one turn.
  api.on("before_agent_start", safe(() => {
    const intent = nudge;
    nudge = null;
    if (!intent) return undefined;
    return { message: { customType: NUDGE_MESSAGE, content: intentNudge(intent), display: false } };
  }));

  api.registerEntryRenderer(RECEIPT_ENTRY, (entry, _options, theme) => {
    const text = (entry.data as { text?: unknown } | undefined)?.text;
    const line = typeof text === "string" ? text : "";
    return { render: (width) => [truncate(theme.fg("dim", `◆ ${line}`), width)], invalidate: () => undefined };
  });

  api.registerCommand(LAUNCHER_COMMAND.name, {
    description: LAUNCHER_COMMAND.description,
    handler: async (args, ctx) => {
      if (!session || !launcher) return notAvailable(ctx);
      const command = parseLauncherCommand(args);
      if (command.type !== "launcher") return ctx.ui.notify("The Mission Control inbox arrives in a later phase of Pi headless mode.", "info");
      const refused = await launcher.summon({
        ...(command.kind ? { kind: command.kind } : {}),
        ...(command.words ? { words: command.words } : {}),
      });
      if (refused) ctx.ui.notify(refused, "warning");
    },
  });
  api.on("agent_settled", safe(() => {
    session?.noteActivity(true);
  }));

  function notAvailable(ctx: PiUiContext): void {
    ctx.ui.notify("Mission Control needs an interactive Pi session you started yourself.", "warning");
  }

  api.registerCommand(ALL_COMMAND.name, {
    description: ALL_COMMAND.description,
    handler: async (args, ctx) => {
      if (!session) return notAvailable(ctx);
      const parsed = parseAllCommand(args, session.visibility);
      if (parsed.kind === "invalid") return ctx.ui.notify(`Usage: /${ALL_COMMAND.name} ${ALL_COMMAND.argumentHint}`, "warning");
      if (parsed.kind === "reset") {
        session.applyOverrides({});
        return ctx.ui.notify("Mission Control components reset to their defaults.", "info");
      }
      session.applyOverrides(overridesForAll(parsed.show));
      ctx.ui.notify(`Mission Control components ${parsed.show ? "shown" : "hidden"}.`, "info");
    },
  });

  api.registerCommand(COMPONENTS.banner.command, {
    description: COMPONENTS.banner.description,
    handler: async (_args, ctx) => {
      if (!session) return notAvailable(ctx);
      const shown = session.visibility.banner;
      session.applyOverrides({ ...session.readOverrides(), banner: !shown });
      ctx.ui.notify(`Mission Control banner ${shown ? "hidden" : "shown"}.`, "info");
    },
  });
  return { tookInput: (text) => launcher?.tookInput(text) ?? false };
}
