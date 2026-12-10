import { atom, read, update } from "claude-code";
import type { EngineInterface, On, PluginOptions } from "claude-code";
import { fetchInbox, registerSession } from "../../mod/client.ts";
import { MOD_VERSION } from "../../mod/constants.ts";
import { bannerModel, bannerTree } from "./banner.ts";
import { createDaemonFetcher } from "./daemon.ts";
import { dispatchIntentFor } from "@shared/home-dispatch.ts";
import { intentNudge } from "../../mod/flows/tool.ts";
import { LAUNCHER_COMMAND, parseLauncherCommand } from "./launcher-command.ts";
import type { LauncherElements } from "./launcher-draw.ts";
import { isPersonReply } from "./launcher-tool.ts";
import {
  LAUNCHER_TOOL_ID,
  PICKER_PANE_ID,
  launcherKey,
  launcherPickerClosed,
  launcherPromptSubmitted,
  launcherRegistered,
  launcherSubmit,
  launcherTool,
  launcherToolReady,
  renderLauncherBand,
  renderLauncherPicker,
  startLauncher,
  stopLauncher,
  summonLauncher,
} from "./launcher.ts";
import { noticeText, type Notice } from "./notices.ts";
import { trustToasts } from "./trust-notice.ts";
import { createPoller, type Poller } from "./poller.ts";
import { INITIAL_STATUS } from "./status.ts";
import { guardRegistration } from "./version.ts";
import {
  ALL_COMMAND,
  COMPONENTS,
  OVERRIDES_STORE_KEY,
  defaultsFromOptions,
  overridesForAll,
  parseAllCommand,
  parseOverrides,
  resolveVisibility,
  type Component,
  type Visibility,
  type VisibilityOverrides,
} from "./visibility.ts";

/**
 * Wiring only: engine events in, the poller and the banner out. What to fetch lives in `poller.ts`,
 * what to draw in `banner.ts`, what is shown in `visibility.ts`.
 *
 * This is the foundation: the banner, the poller and the notices. The inbox pane, the launcher and
 * the keyboard shortcuts register here in later changes, each beside its own module.
 *
 * Everything that is handed `$` is a function declared at the top of the module: the engine follows
 * `$` through the source statically and refuses a closure it cannot see into.
 */

// Bump a `shape` tag when that value's shape changes, so a hot reload never reads an old shape.
const statusAtom = atom({ plugin: "mission-controller", key: "status" } as const, INITIAL_STATUS, { shape: "status-7" });
/** `null` until `session.start` has read the person's overrides, so nothing is drawn before then. */
const visibilityAtom = atom({ plugin: "mission-controller", key: "visibility" } as const, null, { shape: "visibility-4" });

/** A task waiting on the person stays up longer than the engine's default four seconds. */
const NEEDS_YOU_TOAST_MS = 8000;
/** A version line names a command to run, so it stays up as long. */
const VERSION_TOAST_MS = 8000;

/** The session's own wiring. Module variables start over on a hot reload, and `session.start` runs again. */
let defaults: Visibility = defaultsFromOptions({});
let poller: Poller | null = null;
/** Set by `session.start` for a brand-new process and read once by the launcher: only then may the first menu show. */
let freshStart = false;

/** What the process was started with, kept so a conversation swap can start the wiring again. */
interface ProcessInfo {
  cwd: string;
  isInteractive: boolean;
}
let launch: ProcessInfo | null = null;

/** The `session.end` reasons that swap the conversation while the process goes on. */
const SWAPS_CONVERSATION: ReadonlySet<string> = new Set(["clear", "resume"]);

function stopWiring(): void {
  poller?.stop();
  poller = null;
}

/**
 * (Re)starts the banner's poller for the session bound now, dropping any earlier one, then applies
 * the stored overrides, which is also what draws the banner again after a `/clear`.
 */
async function startWiring($: EngineInterface, info: ProcessInfo): Promise<void> {
  stopWiring();
  await stopLauncher($);
  // A `-p` run or the SDK draws nothing, so it never polls.
  if (info.isInteractive) await startPolling($, info.cwd, info.isInteractive);
  // Enabling the poller (when anything is visible) runs its first fetch.
  await applyOverrides($, await readOverrides($), false);
}

async function readOverrides($: EngineInterface): Promise<VisibilityOverrides> {
  return parseOverrides(await $.store.get(OVERRIDES_STORE_KEY).catch(() => undefined));
}

/** Shows `overrides` in this session, after storing them for every later one when `persist`. */
async function applyOverrides($: EngineInterface, overrides: VisibilityOverrides, persist: boolean): Promise<Visibility> {
  if (persist) {
    if (Object.keys(overrides).length === 0) await $.store.delete(OVERRIDES_STORE_KEY);
    else await $.store.set(OVERRIDES_STORE_KEY, overrides);
  }
  const visibility = resolveVisibility(defaults, overrides);
  await update($, visibilityAtom, () => visibility);
  poller?.setEnabled(visibility.banner);
  return visibility;
}

async function currentVisibility($: EngineInterface): Promise<Visibility> {
  return (await read($, visibilityAtom)) ?? resolveVisibility(defaults, await readOverrides($));
}

/**
 * Starts the banner's poller. It registers this session with the daemon, because the daemon answers
 * dispatch routes only for a registered session.
 */
async function startPolling($: EngineInterface, cwd: string, interactive: boolean): Promise<void> {
  const fetcher = await createDaemonFetcher($);
  const [sessionId, turns, entrypoint, now] = await Promise.all([
    $.session.id(),
    // A start with earlier turns is a resume or a reload; an unreadable count fails safe the same way.
    $.session.turns().catch(() => Number.POSITIVE_INFINITY),
    $.env.get("CLAUDE_CODE_ENTRYPOINT"),
    $.clock.now(),
  ]);
  const registerWithDaemon = () => registerSession(fetcher, {
    sessionId,
    harness: "claude",
    cwd,
    clientVersion: MOD_VERSION,
    source: turns > 0 ? "resume" : "startup",
    entrypoint: entrypoint ?? null,
    interactive,
    beforeFirstPrompt: turns === 0,
    // modv2 draws its own launcher, which the daemon offers only with its flag on.
    launcherDisabled: false,
    launcherMenu: true,
  });
  // A version disagreement is toasted once; a daemon that needs a newer mod is not called again.
  const registerOnce = guardRegistration(registerWithDaemon, (text) => toastVersion($, text));
  // Concurrent calls share one request.
  let inFlight: ReturnType<typeof registerOnce> | null = null;
  const register = () => {
    inFlight ??= registerOnce().then(async (answer) => {
      if (answer.kind === "ok") announceTrust($, answer.value);
      if (answer.kind === "ok") await launcherRegistered($, answer.value);
      return answer;
    }).finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
  await startLauncher($, { fetcher, session: { sessionId, cwd }, register }, freshStart && turns === 0);
  freshStart = false;
  poller = createPoller({
    daemonUrl: fetcher.baseUrl,
    register,
    inbox: () => fetchInbox(fetcher, { repoRoot: null, sessionId }),
    publish: async (status) => {
      await update($, statusAtom, () => status);
    },
    notify: (notices) => toastNotices($, notices),
    after: (ms, fn) => $.clock.after(ms, fn),
    now: () => $.clock.now(),
    log: (line) => $.ui.log(line, { to: "debug" }),
  });
  poller.noteActivity(now);
  // Registering is not a banner matter: it tells the daemon this session exists, which is what its
  // repository trust answer and the version check hang on. Only the recurring inbox poll follows the
  // banner's visibility (`applyOverrides`), so a hidden banner still registers.
  void register();
}

/** Shows or hides one component for this and every later session, as its own command does. */
async function toggleComponent($: EngineInterface, name: Component): Promise<{ text: string; exitCode?: number }> {
  const shown = (await currentVisibility($))[name];
  const overrides: VisibilityOverrides = { ...(await readOverrides($)), [name]: !shown };
  return saved(applyOverrides($, overrides, true), `Mission Control ${name} ${shown ? "hidden" : "shown"}.`);
}

/** Whether this session already said Live delivery is off; every registration reports the same switch. */
let liveOffShown = false;

/** Toasts what the daemon's trust answer says: a repository it just trusted, or Live delivery off. */
function announceTrust($: EngineInterface, answer: Parameters<typeof trustToasts>[0]): void {
  const toasts = trustToasts(answer, liveOffShown);
  liveOffShown = toasts.liveOffShown;
  // One toast per registration: the classic renderer can replace one toast with the next before it shows,
  // and the daemon reports a newly trusted repository only on the registration that trusts it.
  if (toasts.texts.length > 0) $.ui.toast(toasts.texts.join(" · "));
}

/** The line that says the mod and the daemon disagree on version (`version.ts`). */
function toastVersion($: EngineInterface, text: string): void {
  $.ui.toast(text, { timeoutMs: VERSION_TOAST_MS });
}

/**
 * One toast per poll, because Claude Code's classic renderer can replace a toast before it shows when
 * another follows at once. The kinds are joined in the order that wants the person first, so a task
 * waiting on an answer leads the line, and it keeps the longer timeout.
 */
function toastNotices($: EngineInterface, notices: readonly Notice[]): void {
  if (notices.length === 0) return;
  const text = notices.map(noticeText).join(" · ");
  $.ui.toast(text, notices.some((notice) => notice.kind === "needsYou") ? { timeoutMs: NEEDS_YOU_TOAST_MS } : undefined);
}

/**
 * A command's answer once its write settles. The store rejects a write it cannot lock in time, and
 * the person is told so instead of the command failing silently.
 */
async function saved(write: Promise<unknown>, text: string): Promise<{ text: string; exitCode?: number }> {
  try {
    await write;
    return { text };
  } catch (error) {
    return { text: `Mission Control could not save that: ${error instanceof Error ? error.message : String(error)}`, exitCode: 1 };
  }
}

/** `/mission-dispatch`: the launcher at any point in the session (`launcher-command.ts`). */
async function dispatchCommand($: EngineInterface, args: string): Promise<{ text?: string; exitCode?: number }> {
  const command = parseLauncherCommand(args);
  // The inbox pane registers in its own change; until then its words say so instead of opening nothing.
  if (command.type !== "launcher") return { text: "The Mission Control inbox pane is not available in this build.", exitCode: 1 };
  const refused = await summonLauncher($, command);
  // An opened launcher answers nothing: the menu or the chip above the prompt is the answer.
  return refused === null ? {} : { text: refused, exitCode: 1 };
}

export function register(on: On, options: PluginOptions): void {
  defaults = defaultsFromOptions(options);

  on("session.start", async ($, e, next) => {
    await Promise.all(
      [ALL_COMMAND, { name: COMPONENTS.banner.command, description: COMPONENTS.banner.description }].map((command) => $.command.register(command)),
    );
    await $.command.register(LAUNCHER_COMMAND);
    // A brand-new process: the launcher's first menu may show once, read by `startPolling`.
    freshStart = true;
    launch = { cwd: e.cwd, isInteractive: e.isInteractive };
    await startWiring($, launch);
    return next(e);
  });

  // A `/clear` or a resume ends the conversation but not the process, and raises no `session.start`
  // after it. Tearing down here would leave the banner dead for the rest of the process, so those
  // leave the wiring up and `session.load` below re-binds it to the new id.
  on("session.end", async ($, e, next) => {
    if (!SWAPS_CONVERSATION.has(e.reason)) stopWiring();
    if (!SWAPS_CONVERSATION.has(e.reason)) await stopLauncher($);
    return next(e);
  });

  // Raised where `/clear`, `/resume`, `/branch` and a rewind swap the conversation. Once it is bound
  // the session id has changed, so the poller registers the new one with the daemon.
  on("session.load", async ($, e, next) => {
    const result = await next(e);
    if (launch && result.id !== undefined) {
      // The directory may have changed since the process started, so the new session registers the
      // one it is bound to now, not the one captured at start-up.
      launch = { ...launch, cwd: await $.session.cwd().catch(() => launch!.cwd) };
      await startWiring($, launch);
    }
    return result;
  });

  // The prompt waits on this hook, so nothing slow is awaited: a clock that fails must not hold it.
  on("prompt.submit", async ($, e, next) => {
    $.clock.now().then((at) => poller?.noteActivity(at), () => undefined);
    // The person's own message after Claude proposed a task is their reply, which its confirm needs.
    launcherPromptSubmitted(e);
    // A task chip from the menu takes the prompt as the task's description; a slash command never is one.
    // Only the person's own message can become a task's description: a prompt from a notification, a
    // peer or a plugin is not them describing the task.
    const taken = isPersonReply(e) ? await launcherSubmit($, e.text) : null;
    if (taken) return taken;
    // Words that ask for Mission Control nudge Claude to its tool, once it is registered.
    const intent = dispatchIntentFor(e.text);
    if (intent && launcherToolReady()) return next({ ...e, context: [...(e.context ?? []), intentNudge(intent)] });
    return next(e);
  });

  // Arrows and Enter on the empty prompt move through the menu; Tab and Esc work the task chip.
  on("ui.key", { component: "Prompt" }, async ($, e, next) => {
    const taken = await launcherKey($, e);
    return taken ? {} : next(e);
  });

  on("ui.render", { component: "Pane", requestId: PICKER_PANE_ID }, async ($, e, next) => {
    const drawn = await renderLauncherPicker($, $.ui.resolve(e) as unknown as LauncherElements);
    return drawn ?? next(e);
  });

  on("ui.close", { id: PICKER_PANE_ID }, async ($, e, next) => {
    await launcherPickerClosed($);
    return next(e);
  });

  // The run comes after the person's permission: a first call proposes, a confirm files.
  on("tool.run", { tool: LAUNCHER_TOOL_ID }, async ($, e) => ({ result: await launcherTool($, e as unknown as Record<string, unknown>) }));

  on("command.run", { command: LAUNCHER_COMMAND.name }, async ($, e) => dispatchCommand($, typeof e.args === "string" ? e.args : ""));

  on("turn.complete", async ($, e, next) => {
    poller?.noteActivity(await $.clock.now());
    poller?.refresh();
    return next(e);
  });

  on("command.run", { command: ALL_COMMAND.name }, async ($, e) => {
    const parsed = parseAllCommand(e.args, await currentVisibility($));
    switch (parsed.kind) {
      case "invalid":
        return { text: `Usage: /${ALL_COMMAND.name} ${ALL_COMMAND.argumentHint}`, exitCode: 2 };
      case "reset":
        return saved(applyOverrides($, {}, true), "Mission Control components reset to their defaults.");
      case "set":
        return saved(applyOverrides($, overridesForAll(parsed.show), true), `Mission Control components ${parsed.show ? "shown" : "hidden"}.`);
    }
  });

  on("command.run", { command: COMPONENTS.banner.command }, async ($) => toggleComponent($, "banner"));

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e);
    const [visibility, status] = await Promise.all([read($, visibilityAtom), read($, statusAtom)]);
    const els = $.ui.resolve(e);
    const launcher = await renderLauncherBand($, els as unknown as LauncherElements);
    const model = visibility?.banner ? bannerModel(status, e.props.bodyColumns, e.props.maxRows) : null;
    const banner = model && bannerTree(model, {
      Box: els.Box,
      Text: els.Text,
      Link: "Link" in els ? els.Link : undefined,
      Client: "Client" in els ? els.Client : undefined,
      Button: "Button" in els ? els.Button : undefined,
      opensLinks: e.surface === "terminal",
    });
    if (!banner) return launcher ?? next(e);
    if (!launcher) return banner;
    return els.Box({ key: "mission-control", flexDirection: "column", children: [banner, launcher] });
  });
}
