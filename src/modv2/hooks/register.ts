import { atom, read, update } from "claude-code";
import type { EngineInterface, On, PluginOptions } from "claude-code";
import { fetchInbox, registerSession } from "../../mod/client.ts";
import { MOD_VERSION } from "../../mod/constants.ts";
import { bannerModel, bannerTree, type PaneToggle } from "./banner.ts";
import { createDaemonFetcher } from "./daemon.ts";
import { dispatchIntentFor } from "@shared/home-dispatch.ts";
import { intentNudge } from "../../mod/flows/tool.ts";
import { LAUNCHER_COMMAND, parseLauncherCommand, registrationFailedLine } from "./launcher-command.ts";
import { HEADLESS_SHORTCUTS, PANE_SHORTCUT_COMMAND, SHORTCUT_SLOTS, slotCommand, type ShortcutTarget } from "@shared/headless-shortcuts.ts";
import { readHint, type SummaryElements } from "./launch-summary.ts";
import type { LauncherElements } from "./launcher-draw.ts";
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
  renderLaunchToolResult,
  renderLauncherBand,
  renderLauncherPicker,
  startLauncher,
  summonLauncher,
  stopLauncher,
  toggleLauncher,
} from "./launcher.ts";
import type { InboxElements } from "./inbox-draw.ts";
import {
  INBOX_PANE_ID,
  closeInbox,
  focusInbox,
  followInboxFocused,
  inboxAvailable,
  inboxChord,
  inboxJump,
  inboxSessionSlot,
  inboxToList,
  refreshInboxChords,
  renderInbox,
  setInboxShortcuts,
  startInbox,
  stopInbox,
  syncInbox,
  toggleInboxSheet,
  type InboxSession,
} from "./inbox-pane.ts";
import { noticeText, type Notice } from "./notices.ts";
import { trustToasts } from "./trust-notice.ts";
import { createPoller, type Poller } from "./poller.ts";
import { INITIAL_STATUS } from "./status.ts";
import { guardRegistration } from "./version.ts";
import {
  ALL_COMMAND,
  COMPONENTS,
  FOCUS_COMMAND,
  COMPONENT_NAMES,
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
 * Wiring only: engine events in, the poller and the components out. What to fetch lives in
 * `poller.ts`, what to draw in `banner.ts`, what is shown in `visibility.ts`; the inbox pane's own
 * wiring is `inbox-pane.ts`.
 *
 * Everything that is handed `$` is a function declared at the top of the module: the engine follows
 * `$` through the source statically and refuses a closure it cannot see into.
 */

// Bump a `shape` tag when that value's shape changes, so a hot reload never reads an old shape.
const statusAtom = atom({ plugin: "mission-controller", key: "status" } as const, INITIAL_STATUS, { shape: "status-6" });
/** `null` until `session.start` has read the person's overrides, so nothing is drawn before then. */
const visibilityAtom = atom({ plugin: "mission-controller", key: "visibility" } as const, null, { shape: "visibility-3" });

/** A task waiting on the person stays up longer than the engine's default four seconds. */
const NEEDS_YOU_TOAST_MS = 8000;
/** A version line names a command to run, so it stays up as long. */
const VERSION_TOAST_MS = 8000;

/** The session's own wiring. Module variables start over on a hot reload, and `session.start` runs again. */
let defaults: Visibility = defaultsFromOptions({});
let poller: Poller | null = null;
let promptSeen = false;

/** What the process was started with, kept so a conversation swap can start the wiring again. */
interface ProcessInfo {
  cwd: string;
  isInteractive: boolean;
}
let launch: ProcessInfo | null = null;
/** Registers this session with the daemon, shared by the poller, the inbox and the launcher; a shortcut reads the flag through it. */
let registerNow: InboxSession["register"] | null = null;

/** The `session.end` reasons that swap the conversation while the process goes on. */
const SWAPS_CONVERSATION: ReadonlySet<string> = new Set(["clear", "resume"]);

function stopWiring(): void {
  poller?.stop();
  poller = null;
  registerNow = null;
  stopInbox();
}

/** Ends the session's wiring and the launcher with it. */
async function stopAll($: EngineInterface): Promise<void> {
  stopWiring();
  await stopLauncher($);
}

/**
 * (Re)starts the banner's poller, the inbox and the launcher for the session bound now, dropping any
 * earlier ones. `fresh` is a brand-new session: only then may the first menu show.
 */
async function startWiring($: EngineInterface, info: ProcessInfo, fresh: boolean): Promise<void> {
  await stopAll($);
  // A `-p` run or the SDK draws nothing, so it never polls.
  if (info.isInteractive) await startPolling($, info.cwd, info.isInteractive, fresh);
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
  // The poller feeds the banner alone; the inbox pane polls for itself while it is shown.
  poller?.setEnabled(visibility.banner);
  await syncInbox($, visibility.inbox);
  return visibility;
}

/**
 * The person closed the inbox pane themselves: remember it hidden, as `/mission-control-inbox` would,
 * so the command and the pane agree. The pane is already closing, so nothing is closed again.
 */
async function rememberInboxClosed($: EngineInterface): Promise<void> {
  const overrides: VisibilityOverrides = { ...(await readOverrides($)), inbox: false };
  await $.store.set(OVERRIDES_STORE_KEY, overrides);
  await update($, visibilityAtom, () => resolveVisibility(defaults, overrides));
}

async function currentVisibility($: EngineInterface): Promise<Visibility> {
  return (await read($, visibilityAtom)) ?? resolveVisibility(defaults, await readOverrides($));
}

/**
 * Starts the banner's poller and the inbox pane's controller. Both register this session the same
 * way, through one fetcher, because the daemon answers dispatch routes only for a registered session.
 */
async function startPolling($: EngineInterface, cwd: string, interactive: boolean, fresh: boolean): Promise<void> {
  const fetcher = await createDaemonFetcher($);
  const [sessionId, turns, entrypoint, now] = await Promise.all([
    $.session.id(),
    // A start with earlier turns is a resume or a reload; an unreadable count fails safe the same way.
    $.session.turns().catch(() => Number.POSITIVE_INFINITY),
    $.env.get("CLAUDE_CODE_ENTRYPOINT"),
    $.clock.now(),
  ]);
  promptSeen = turns > 0;
  const registerWithDaemon = () => registerSession(fetcher, {
    sessionId,
    harness: "claude",
    cwd,
    clientVersion: MOD_VERSION,
    source: turns > 0 ? "resume" : "startup",
    entrypoint: entrypoint ?? null,
    interactive,
    beforeFirstPrompt: !promptSeen,
    // modv2 draws its own launcher, the one menu, which the daemon offers only with its flag on.
    launcherDisabled: false,
    launcherMenu: true,
  });
  // A version disagreement is toasted once; a daemon that needs a newer mod is not called again.
  const registerOnce = guardRegistration(registerWithDaemon, (text) => toastVersion($, text));
  // The poller, the inbox and the launcher all register; concurrent calls share one request, so the
  // daemon's one offer of the menu reaches the launcher instead of a sibling's later, refused copy.
  let inFlight: ReturnType<typeof registerOnce> | null = null;
  const register = () => {
    inFlight ??= registerOnce().then(async (answer) => {
      if (answer.kind === "ok") {
        announceTrust($, answer.value);
        setInboxShortcuts(answer.value.keyboardShortcuts === true);
        await launcherRegistered($, answer.value);
      }
      return answer;
    }).finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
  registerNow = register;
  const session = { sessionId, cwd };
  await startLauncher($, { fetcher, session, register, readHint: launchReadHint }, fresh && turns === 0);
  // The menu needs the daemon's answer even when neither the banner nor the inbox polls.
  if (fresh && turns === 0) void register();
  startInbox($, { fetcher, sessionId, cwd, register });
  poller = createPoller({
    daemonUrl: fetcher.baseUrl,
    register,
    inbox: () => fetchInbox(fetcher, { repoRoot: null, sessionId }),
    publish: async (status) => {
      await update($, statusAtom, () => status);
    },
    notify: (notices) => toastNotices($, notices),
    newAsks: () => void openInboxForAsk($).catch((error: unknown) => $.ui.log(`mission-controller inbox: opening for a new ask failed: ${error instanceof Error ? error.message : String(error)}`, { to: "debug" })),
    after: (ms, fn) => $.clock.after(ms, fn),
    now: () => $.clock.now(),
    log: (line) => $.ui.log(line, { to: "debug" }),
  });
  poller.noteActivity(now);
}

/** Shows the inbox pane, remembering it shown, and puts the keyboard on it. */
async function openInboxFocused($: EngineInterface): Promise<void> {
  if (!(await currentVisibility($)).inbox) {
    const overrides: VisibilityOverrides = { ...(await readOverrides($)), inbox: true };
    await applyOverrides($, overrides, true);
  }
  await focusInbox($);
}

/**
 * Something newly needs the person: show the pane for this session, without focusing it and without
 * storing it shown, so the keyboard stays at the prompt and the `inbox` setting stands. The poller
 * calls this once per ask (`freshAsks`), so a pane the person closed stays closed for that ask.
 */
async function openInboxForAsk($: EngineInterface): Promise<void> {
  if (!inboxAvailable() || (await currentVisibility($)).inbox) return;
  await update($, visibilityAtom, (visibility) => (visibility ? { ...visibility, inbox: true } : visibility));
  await syncInbox($, true);
}

/** The banner's toggle: opens or closes the pane, as `/mission-control-inbox` does. */
function inboxToggle($: EngineInterface, open: boolean): PaneToggle | undefined {
  if (!inboxAvailable()) return undefined;
  const chord = inboxChord(PANE_SHORTCUT_COMMAND);
  return { open, onToggle: () => void toggleComponent($, "inbox"), ...(chord ? { chord } : {}) };
}

/** Shows or hides one component for this and every later session, as its own command does. */
async function toggleComponent($: EngineInterface, name: Component): Promise<{ text: string; exitCode?: number }> {
  if (name === "inbox" && !inboxAvailable()) return { text: "The Mission Control inbox needs an interactive session.", exitCode: 1 };
  const shown = (await currentVisibility($))[name];
  const overrides: VisibilityOverrides = { ...(await readOverrides($)), [name]: !shown };
  return saved(applyOverrides($, overrides, true), `Mission Control ${name} ${shown ? "hidden" : "shown"}.`);
}

/** Puts the keyboard on the inbox pane, opening it first when it is hidden. */
async function focusInboxCommand($: EngineInterface): Promise<{ text: string; exitCode?: number }> {
  if (!inboxAvailable()) return { text: "The Mission Control inbox needs an interactive session.", exitCode: 1 };
  return saved(openInboxFocused($), "Mission Control inbox focused. Esc returns to the prompt.");
}

/** `/mission-dispatch`: the launcher at any point in the session, or the inbox (`launcher-command.ts`). */
async function dispatchCommand($: EngineInterface, args: string): Promise<{ text?: string; exitCode?: number }> {
  const command = parseLauncherCommand(args);
  if (command.type === "inbox") return focusInboxCommand($);
  if (command.type === "pane") return toggleComponent($, "inbox");
  const refused = await summonLauncher($, command);
  // An opened launcher answers nothing: the menu or the chip above the prompt is the answer.
  return refused === null ? {} : { text: refused, exitCode: 1 };
}

/** The flag is off: said plainly, never bypassed, with where to turn it on. */
const SHORTCUTS_FLAG_OFF = "Mission Control keyboard shortcuts are a preview that is turned off. Turn on Claude Code keyboard shortcuts in Mission Control under Settings > Feature flags, or run `mctl setup`.";
const SHORTCUTS_UNAVAILABLE = "Mission Control keyboard shortcuts need an interactive session.";

/**
 * The shortcut commands this mod registers, the pane's included: hidden from the typeahead, because
 * a chord runs them, and immediate, so a chord works while Claude is mid-turn and writes nothing into
 * the conversation.
 */
const SHORTCUT_COMMANDS = HEADLESS_SHORTCUTS;

/**
 * One shortcut, run from its chord. The flag is read fresh from a registration, because flags apply
 * live. A shortcut that cannot go anywhere says why in a toast, which a chord pressed with the pane
 * hidden can still be seen by, and changes nothing.
 */
async function runShortcut($: EngineInterface, target: ShortcutTarget): Promise<{ text?: string; exitCode?: number }> {
  const register = registerNow;
  if (!register || !inboxAvailable()) return { text: SHORTCUTS_UNAVAILABLE, exitCode: 1 };
  const answer = await register();
  if (answer.kind !== "ok") return toastRefusal($, registrationFailedLine(answer));
  if (answer.value.keyboardShortcuts !== true) return toastRefusal($, SHORTCUTS_FLAG_OFF);
  switch (target.kind) {
    case "pane": {
      // A conversation or the sheet steps back to the list first; only the list closes. The banner's
      // toggle and `/mission-control-inbox` stay a plain show-and-hide, as their labels say.
      if (await inboxToList($)) return {};
      const toggled = await toggleComponent($, "inbox");
      return toggled.exitCode ? toastRefusal($, toggled.text) : {};
    }
    case "dispatch": {
      const refused = await toggleLauncher($);
      return refused === null ? {} : toastRefusal($, refused);
    }
    case "sheet": {
      await refreshInboxChords($);
      if (toggleInboxSheet()) await openInboxFocused($);
      return {};
    }
    case "session":
    case "resident":
    case "step": {
      const outcome = await inboxJump(target);
      if (!outcome) return { text: SHORTCUTS_UNAVAILABLE, exitCode: 1 };
      if (outcome.kind === "refused") return toastRefusal($, outcome.text);
      await showInbox($);
      await followInboxFocused($, outcome.target);
      return {};
    }
  }
}

function toastRefusal($: EngineInterface, text: string): Record<string, never> {
  $.ui.toast(text);
  return {};
}

/**
 * Where a chip's launch summary sends the person to read the sections: the task's own slot chord
 * while the shortcuts are on and the task holds a slot, else the pane's chord, else its command.
 */
async function launchReadHint(taskId: string): Promise<string> {
  const slot = await inboxSessionSlot(taskId);
  const slotChord = slot !== null && slot <= SHORTCUT_SLOTS ? inboxChord(slotCommand("session", slot)) ?? null : null;
  return readHint({ slot: slotChord, pane: inboxChord(PANE_SHORTCUT_COMMAND) ?? null });
}

/** Shows the inbox pane and remembers it shown, as `/mission-control-inbox` would, without moving the keyboard. */
async function showInbox($: EngineInterface): Promise<void> {
  if ((await currentVisibility($)).inbox) return;
  await applyOverrides($, { ...(await readOverrides($)), inbox: true }, true);
}

/** Whether this session already said Live delivery is off; every registration reports the same switch. */
let liveOffShown = false;

/** Toasts what the daemon's trust answer says: a repository it just trusted, or Live delivery off. */
function announceTrust($: EngineInterface, answer: Parameters<typeof trustToasts>[0]): void {
  const toasts = trustToasts(answer, liveOffShown);
  liveOffShown = toasts.liveOffShown;
  for (const text of toasts.texts) $.ui.toast(text);
}

/** The line that says the mod and the daemon disagree on version (`version.ts`). */
function toastVersion($: EngineInterface, text: string): void {
  $.ui.toast(text, { timeoutMs: VERSION_TOAST_MS });
}

/** One toast per kind of change, the one that wants the person first showing first. */
function toastNotices($: EngineInterface, notices: readonly Notice[]): void {
  for (const notice of notices) $.ui.toast(noticeText(notice), notice.kind === "needsYou" ? { timeoutMs: NEEDS_YOU_TOAST_MS } : undefined);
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

export function register(on: On, options: PluginOptions): void {
  defaults = defaultsFromOptions(options);

  on("session.start", async ($, e, next) => {
    await Promise.all(
      [
        ALL_COMMAND,
        FOCUS_COMMAND,
        LAUNCHER_COMMAND,
        ...COMPONENT_NAMES.map((name) => ({ name: COMPONENTS[name].command, description: COMPONENTS[name].description })),
        ...SHORTCUT_COMMANDS.map((shortcut) => ({ name: shortcut.command, description: shortcut.description, isHidden: true as const, immediate: true as const, isTerminalOnly: true as const })),
      ].map((command) => $.command.register(command)),
    );
    launch = { cwd: e.cwd, isInteractive: e.isInteractive };
    await startWiring($, launch, true);
    return next(e);
  });

  // A `/clear` or a resume ends the conversation but not the process, and raises no `session.start`
  // after it. Tearing down here would leave the banner and the inbox dead for the rest of the
  // process, so those two leave the wiring up and `session.load` below re-binds it to the new id.
  on("session.end", async ($, e, next) => {
    if (!SWAPS_CONVERSATION.has(e.reason)) await stopAll($);
    return next(e);
  });

  // Raised where `/clear`, `/resume`, `/branch` and a rewind swap the conversation. Once it is bound
  // the session id has changed, so the poller and the inbox register the new one with the daemon.
  on("session.load", async ($, e, next) => {
    const result = await next(e);
    if (launch && result.id !== undefined) await startWiring($, launch, false);
    return result;
  });

  // The prompt waits on this hook, so nothing slow is awaited: a clock that fails must not hold it.
  on("prompt.submit", async ($, e, next) => {
    promptSeen = true;
    $.clock.now().then((at) => poller?.noteActivity(at), () => undefined);
    // The person's own message after Claude proposed a task is their reply, which its confirm needs.
    launcherPromptSubmitted(e);
    // A task chip from the menu takes the prompt as the task's description; a slash command never is one.
    const taken = e.command ? null : await launcherSubmit($, e.text);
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

  // A confirmed call's row carries what the started task was given; ctrl+o shows every section.
  on("ui.render", { component: "ToolResult", props: { tool: LAUNCHER_TOOL_ID } }, async ($, e, next) =>
    renderLaunchToolResult($, $.ui.resolve(e) as unknown as SummaryElements, e.props.tool_use_id, e.props.isExpanded === true, () => next(e)));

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

  // Puts the keyboard on the inbox pane, opening it first when it is hidden. Bind it to a key with
  // Claude Code's own keybindings; the mod engine delivers no chords to a mod.
  on("command.run", { command: FOCUS_COMMAND.name }, async ($) => focusInboxCommand($));

  for (const name of COMPONENT_NAMES) {
    on("command.run", { command: COMPONENTS[name].command }, async ($) => toggleComponent($, name));
  }

  for (const shortcut of SHORTCUT_COMMANDS) {
    on("command.run", { command: shortcut.command }, async ($) => runShortcut($, shortcut.target));
  }

  // The launcher at any point in the session, behind the same `modv2-launcher` flag as the first menu.
  on("command.run", { command: LAUNCHER_COMMAND.name }, async ($, e) => dispatchCommand($, typeof e.args === "string" ? e.args : ""));

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e);
    const [visibility, status] = await Promise.all([read($, visibilityAtom), read($, statusAtom)]);
    const els = $.ui.resolve(e);
    const launcher = await renderLauncherBand($, els as unknown as LauncherElements);
    const model = visibility?.banner ? bannerModel(status, e.props.bodyColumns, e.props.maxRows) : null;
    const banner = model
      ? bannerTree(model, {
          Box: els.Box,
          Text: els.Text,
          Link: "Link" in els ? els.Link : undefined,
          Client: "Client" in els ? els.Client : undefined,
          Button: "Button" in els ? els.Button : undefined,
        }, inboxToggle($, visibility?.inbox ?? false))
      : null;
    if (!banner && !launcher) return next(e);
    if (!launcher) return banner!;
    if (!banner) return launcher;
    return els.Box({ key: "mission-control", flexDirection: "column", children: [banner, launcher] });
  });

  on("ui.render", { component: "Pane", requestId: INBOX_PANE_ID }, async ($, e, next) => {
    const drawn = renderInbox($, $.ui.resolve(e) as unknown as InboxElements, e.props.bodyColumns);
    return drawn ?? next(e);
  });

  // Esc while following a session goes back to the list and keeps the pane; any other close stands.
  on("ui.close", { id: INBOX_PANE_ID }, async ($, e, next) => {
    if (closeInbox($, e.origin.kind) === "back") return { value: undefined };
    if (e.origin.kind === "person") await rememberInboxClosed($).catch(() => undefined);
    return next(e);
  });
}
