import { atom, read, update } from "claude-code";
import type { EngineInterface, On, PluginOptions } from "claude-code";
import { fetchInbox, registerSession } from "../../mod/client.ts";
import { MOD_VERSION } from "../../mod/constants.ts";
import { bannerModel, bannerTree, type PaneToggle } from "./banner.ts";
import { createDaemonFetcher } from "./daemon.ts";
import type { InboxElements } from "./inbox-draw.ts";
import {
  INBOX_PANE_ID,
  closeInbox,
  focusInbox,
  followInboxFocused,
  inboxAvailable,
  inboxJump,
  inboxToList,
  refreshInboxChords,
  renderInbox,
  setInboxShortcuts,
  toggleInboxSheet,
  startInbox,
  stopInbox,
  syncInbox,
  type InboxSession,
} from "./inbox-pane.ts";
import { boardReplacesInbox, dispatchIntentFor } from "@shared/home-dispatch.ts";
import { intentNudge } from "../../mod/flows/tool.ts";
import { HEADLESS_SHORTCUTS, type ShortcutTarget } from "@shared/headless-shortcuts.ts";
import { CONTROL_DISPATCH_COMMAND, LAUNCHER_COMMAND, parseLauncherCommand, registrationFailedLine } from "./launcher-command.ts";
import type { CardElements } from "./launcher-card.ts";
import type { LauncherElements } from "./launcher-draw.ts";
import { isPersonReply } from "./launcher-tool.ts";
import { WORKFLOW_FIX_TOOL_ID, startWorkflowFix, stopWorkflowFix, workflowFixPromptSubmitted, workflowFixRegistered, workflowFixTool } from "./workflow-fix.ts";
import {
  LAUNCHER_TOOL_ID,
  PICKER_PANE_ID,
  cycleChipSlot,
  launcherKey,
  launcherPickerClosed,
  launcherPromptSubmitted,
  launcherRegistered,
  launcherSubmit,
  launcherTool,
  launcherToolReady,
  renderToolCard,
  renderLauncherBand,
  renderLauncherPicker,
  startLauncher,
  stopLauncher,
  headlessRefusal,
  summonLauncher,
  toggleLauncher,
  workerLaunchSections,
} from "./launcher.ts";
import { noticeText, type Notice } from "./notices.ts";
import { ADDED_COMMAND, resetBands, showDetails, withLaunchBand, type BandElements } from "./launch-band.ts";
import { trustToasts } from "./trust-notice.ts";
import { createPoller, type Poller } from "./poller.ts";
import { INITIAL_STATUS } from "./status.ts";
import { guardRegistration } from "./version.ts";
import {
  ALL_COMMAND,
  COMPONENTS,
  COMPONENT_NAMES,
  FOCUS_COMMAND,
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
 * Wiring only: engine events in, the poller, the banner and the inbox pane out. What to fetch lives
 * in `poller.ts`, what to draw in `banner.ts`, what is shown in `visibility.ts`; the inbox pane's own
 * wiring is `inbox-pane.ts`. The launcher and the keyboard shortcuts each register here beside their own module
 * (`launcher.ts`, `shortcuts.ts`).
 *
 * Everything that is handed `$` is a function declared at the top of the module: the engine follows
 * `$` through the source statically and refuses a closure it cannot see into.
 */

// Bump a `shape` tag when that value's shape changes, so a hot reload never reads an old shape.
const statusAtom = atom({ plugin: "mission-controller", key: "status" } as const, INITIAL_STATUS, { shape: "status-7" });
/** `null` until `session.start` has read the person's overrides, so nothing is drawn before then. */
const visibilityAtom = atom({ plugin: "mission-controller", key: "visibility" } as const, null, { shape: "visibility-6" });

/** A task waiting on the person stays up longer than the engine's default four seconds. */
const NEEDS_YOU_TOAST_MS = 8000;
/** A version line names a command to run, so it stays up as long. */
const VERSION_TOAST_MS = 8000;

/** Said where the inbox pane would open in a terminal whose sessions the Herdr app's panels already list. */
const INBOX_ON_BOARD = "This session's inbox is the Mission Control board in the Herdr app.";
const INBOX_NEEDS_INTERACTIVE = "The Mission Control inbox needs an interactive session.";

/** Why the inbox pane cannot open now, or null when it can. */
const inboxRefusal = (): string | null => (inboxOnBoard ? INBOX_ON_BOARD : inboxAvailable() ? null : INBOX_NEEDS_INTERACTIVE);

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
/** Whether the person has notices (toasts, the pane opening for an ask) on; the poller reads it each poll. */
let noticesShown = false;
/** True while the Herdr app's Mission Control panels stand in for the inbox pane (`boardReplacesInbox`). */
let inboxOnBoard = false;
/** Registers this session with the daemon, shared by the poller, the inbox and the launcher; a shortcut reads the flag through it. */
let registerNow: InboxSession["register"] | null = null;

/** The `session.end` reasons that swap the conversation while the process goes on. */
const SWAPS_CONVERSATION: ReadonlySet<string> = new Set(["clear", "resume"]);

function stopWiring(): void {
  poller?.stop();
  poller = null;
  stopInbox();
  stopWorkflowFix();
}

/**
 * (Re)starts the banner's poller and the inbox for the session bound now, dropping any earlier ones,
 * then applies the stored overrides, which is also what draws them again after a `/clear`.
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
  noticesShown = visibility.notices;
  // Notices need the poll as much as the banner does: both read what the inbox changed.
  poller?.setEnabled(visibility.banner || visibility.notices);
  // The inbox pane polls for itself while it is shown; the Herdr app's panels replace it in their terminals.
  await syncInbox($, visibility.inbox && !inboxOnBoard);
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
async function startPolling($: EngineInterface, cwd: string, interactive: boolean): Promise<void> {
  const fetcher = await createDaemonFetcher($);
  const [sessionId, turns, entrypoint, now, terminalId] = await Promise.all([
    $.session.id(),
    // A start with earlier turns is a resume or a reload; an unreadable count fails safe the same way.
    $.session.turns().catch(() => Number.POSITIVE_INFINITY),
    $.env.get("CLAUDE_CODE_ENTRYPOINT"),
    $.clock.now(),
    // HERDR_APP_TERMINAL_ENV, spelled out: the engine lists the variables a module reads from literals.
    $.env.get("HC_TERMINAL_ID"),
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
  // The poller and the inbox both register; concurrent calls share one request.
  let inFlight: ReturnType<typeof registerOnce> | null = null;
  const register = () => {
    inFlight ??= registerOnce().then(async (answer) => {
      if (answer.kind === "ok") announceTrust($, answer.value);
      if (answer.kind === "ok") setInboxShortcuts(answer.value.keyboardShortcuts === true);
      if (answer.kind === "ok") await launcherRegistered($, answer.value);
      if (answer.kind === "ok") await workflowFixRegistered($, answer.value);
      if (answer.kind === "ok") await followBoard($, boardReplacesInbox(answer.value, terminalId));
      return answer;
    }).finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
  registerNow = register;
  await startLauncher($, { fetcher, session: { sessionId, cwd }, register }, freshStart && turns === 0);
  freshStart = false;
  startWorkflowFix({ fetcher, session: { sessionId, cwd }, register });
  startInbox($, { fetcher, sessionId, cwd, register });
  poller = createPoller({
    daemonUrl: fetcher.baseUrl,
    register,
    inbox: () => fetchInbox(fetcher, { repoRoot: null, sessionId }),
    publish: async (status) => {
      await update($, statusAtom, () => status);
    },
    noticesOn: () => noticesShown,
    notify: (notices) => toastNotices($, notices),
    newAsks: () => void openInboxForAsk($).catch((error: unknown) => $.ui.log(`mission-controller inbox: opening for a new ask failed: ${error instanceof Error ? error.message : String(error)}`, { to: "debug" })),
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

/**
 * The daemon says whether the Herdr app's panels list this session's sessions: then the inbox pane
 * is not drawn, and is drawn again if the panels go away. Redrawn only when the answer changes.
 */
async function followBoard($: EngineInterface, onBoard: boolean): Promise<void> {
  if (onBoard === inboxOnBoard) return;
  inboxOnBoard = onBoard;
  await syncInbox($, (await currentVisibility($)).inbox && !onBoard);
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
  if (inboxOnBoard || !inboxAvailable() || (await currentVisibility($)).inbox) return;
  await update($, visibilityAtom, (visibility) => (visibility ? { ...visibility, inbox: true } : visibility));
  await syncInbox($, true);
}

/** The banner's toggle: opens or closes the pane, as `/mission-control-inbox` does. */
function inboxToggle($: EngineInterface, open: boolean): PaneToggle | undefined {
  if (inboxOnBoard || !inboxAvailable()) return undefined;
  return { open, onToggle: () => void toggleComponent($, "inbox") };
}

/** Shows or hides one component for this and every later session, as its own command does. */
async function toggleComponent($: EngineInterface, name: Component): Promise<{ text: string; exitCode?: number }> {
  const refusal = name === "inbox" ? inboxRefusal() : null;
  if (refusal !== null) return { text: refusal, exitCode: 1 };
  const shown = (await currentVisibility($))[name];
  const overrides: VisibilityOverrides = { ...(await readOverrides($)), [name]: !shown };
  return saved(applyOverrides($, overrides, true), `Mission Control ${name} ${shown ? "hidden" : "shown"}.`);
}

/** Puts the keyboard on the inbox pane, opening it first when it is hidden. */
async function focusInboxCommand($: EngineInterface): Promise<{ text: string; exitCode?: number }> {
  const refusal = inboxRefusal();
  if (refusal !== null) return { text: refusal, exitCode: 1 };
  return saved(openInboxFocused($), "Mission Control inbox focused. Esc returns to the prompt.");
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
    case "chip": {
      const refused = await cycleChipSlot($, target.slot);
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
async function dispatchCommand($: EngineInterface, args: string, requireLauncherFlag = true): Promise<{ text?: string; exitCode?: number }> {
  const command = parseLauncherCommand(args);
  if (!requireLauncherFlag && command.type !== "launcher") {
    // Behind Headless mode alone: `inbox` and `pane` check it live too. The launcher arguments register
    // inside `summonLauncher`, so they are not asked twice.
    const refused = await headlessRefusal();
    if (refused !== null) return { text: refused, exitCode: 1 };
  }
  if (command.type === "inbox") return focusInboxCommand($);
  if (command.type === "pane") return toggleComponent($, "inbox");
  const refused = await summonLauncher($, command, { requireLauncherFlag });
  // An opened launcher answers nothing: the menu or the chip above the prompt is the answer.
  return refused === null ? {} : { text: refused, exitCode: 1 };
}

export function register(on: On, options: PluginOptions): void {
  defaults = defaultsFromOptions(options);

  on("session.start", async ($, e, next) => {
    await Promise.all(
      [
        ALL_COMMAND,
        FOCUS_COMMAND,
        ...COMPONENT_NAMES.map((name) => ({ name: COMPONENTS[name].command, description: COMPONENTS[name].description })),
        ...SHORTCUT_COMMANDS.map((shortcut) => ({ name: shortcut.command, description: shortcut.description, isHidden: true as const, immediate: true as const, isTerminalOnly: true as const })),
      ].map((command) => $.command.register(command)),
    );
    await $.command.register(LAUNCHER_COMMAND);
    await $.command.register(CONTROL_DISPATCH_COMMAND);
    await $.command.register(ADDED_COMMAND);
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
    // The tasks of the conversation that is gone are not in the one that loaded.
    await resetBands($);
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
    workflowFixPromptSubmitted(e);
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

  // The same two-call rule for a fix to a blocked workflow run: a first call proposes, a confirm runs it after the person's reply.
  on("tool.run", { tool: WORKFLOW_FIX_TOOL_ID }, async ($, e) => ({ result: await workflowFixTool($, e as unknown as Record<string, unknown>) }));

  // A display-only card for the call's row; anything it cannot read leaves the row as Claude Code draws it.
  on("ui.render", { component: "ToolUse" }, async ($, e, next) => {
    if (e.props.tool !== LAUNCHER_TOOL_ID) return next(e);
    const els = $.ui.resolve(e);
    const drawn = await renderToolCard($, els as unknown as CardElements, {
      toolUseId: e.props.tool_use_id,
      input: e.props.input,
      output: e.props.output,
      isRunning: e.props.isRunning,
      isErrored: e.props.isErrored,
      isExpanded: e.props.isExpanded === true,
      isInterrupted: e.props.isInterrupted === true,
    }).catch(() => null);
    // What Mission Control added to the started worker goes under the row, whichever way the row was drawn.
    // Only while Headless mode is live: once it is off, a band read earlier is no longer drawn.
    const base = drawn ?? (await next(e));
    if (!launcherToolReady()) return base;
    return withLaunchBand($, els as unknown as BandElements, base, {
      toolUseId: e.props.tool_use_id,
      isExpanded: e.props.isExpanded === true,
      isRunning: e.props.isRunning === true,
      isErrored: e.props.isErrored === true,
      isInterrupted: e.props.isInterrupted === true,
    }, (workerSessionId) => workerLaunchSections($, workerSessionId));
  });

  on("command.run", { command: LAUNCHER_COMMAND.name }, async ($, e) => dispatchCommand($, typeof e.args === "string" ? e.args : ""));
  on("command.run", { command: ADDED_COMMAND.name }, async ($, e) => (launcherToolReady() ? showDetails($, typeof e.args === "string" ? e.args : "", (workerSessionId) => workerLaunchSections($, workerSessionId)) : { text: "Mission Control's Headless mode is off, so there is nothing to show.", isTextDisplayOnly: true as const }));
  on("command.run", { command: CONTROL_DISPATCH_COMMAND.name }, async ($, e) => dispatchCommand($, typeof e.args === "string" ? e.args : "", false));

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
    }, inboxToggle($, visibility?.inbox ?? false));
    if (!banner) return launcher ?? next(e);
    if (!launcher) return banner;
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
