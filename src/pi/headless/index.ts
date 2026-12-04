import { homedir } from "node:os";
import type { PiApi, PiContext, PiEvent } from "../api.ts";
import {
  ALL_COMMAND,
  COMPONENTS,
  defaultsFromOptions,
  overridesForAll,
  parseAllCommand,
} from "../../modv2/hooks/visibility.ts";
import { createDaemonFetcher } from "./daemon.ts";
import { HeadlessSession, homeSessionEligible, type HeadlessDeps, type PiStartReason } from "./session.ts";
import { fileOverridesStore, overridesPath } from "./store.ts";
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

/** Wires headless mode into `pi`. Call once, from the extension's factory, for a hand-run session only. */
export function startHeadless(pi: PiApi, options: HeadlessOptions = {}): void {
  if (!hasHeadlessApi(pi)) return;
  const api: PiHeadlessApi = pi;
  const env = options.env ?? process.env;
  const deps = depsFor(options);
  let session: HeadlessSession | null = null;

  const safe = (fn: (event: PiEvent, ctx: PiUiContext) => unknown) => async (event: PiEvent, ctx: PiContext) => {
    try { return await fn(event, ctx as PiUiContext); } catch { return undefined; }
  };

  api.on("session_start", safe((event, ctx) => {
    session?.stop();
    session = null;
    if (!homeSessionEligible(ctx, { managed: false, env })) return;
    const reason = START_REASONS.has(event.reason ?? "") ? (event.reason as PiStartReason) : "resume";
    session = new HeadlessSession(ctx, deps, reason);
    session.start();
  }));
  api.on("session_shutdown", safe(() => {
    session?.stop();
    session = null;
  }));
  api.on("input", safe((event) => {
    if (event.source === "interactive") session?.noteActivity(false);
  }));
  api.on("agent_settled", safe(() => {
    session?.noteActivity(true);
  }));

  const notAvailable = (ctx: PiUiContext) => ctx.ui.notify("Mission Control needs an interactive Pi session you started yourself.", "warning");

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
}
