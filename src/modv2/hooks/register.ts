import { atom, read, update } from "claude-code";
import type { EngineInterface, On, PluginOptions } from "claude-code";
import { fetchInbox, registerSession } from "../../mod/client.ts";
import { MOD_VERSION } from "../../mod/constants.ts";
import { answerButton, bannerModel, bannerTree, launcherButton, retrosButton, workflowsButton, type BannerActions, type CommandButton, type PaneToggle } from "./banner.ts";
import { createDaemonFetcher } from "./daemon.ts";
import type { InboxElements } from "./inbox-draw.ts";
import {
  INBOX_PANE_ID,
  answerClient,
  closeInbox,
  enterPaneScreen,
  inboxChord,
  inboxStepBack,
  onePressOn,
  paneScreen,
  screenCap,
  focusInbox,
  followInboxFocused,
  inboxAvailable,
  inboxJump,
  inboxToList,
  refreshInbox,
  boundScreenChords,
  refreshInboxChords,
  renderInbox,
  setInboxShortcuts,
  toggleInboxSheet,
  startInbox,
  stopInbox,
  syncInbox,
  type InboxSession,
} from "./inbox-pane.ts";
import { RUN_TASK_TOOL, runHint } from "@shared/headless-run-gate.ts";
import { resetRunGate, runGateBashRefusal, runGatePrompt, runGateTaskRefusal, runGateTaskResult, runGateTurnComplete } from "./run-gate.ts";
import { ALL_SHORTCUTS, SCREEN_COMMANDS, type Screen, type ShortcutTarget } from "@shared/headless-shortcuts.ts";
import { LAUNCHER_BACKLOG_KEY } from "@shared/launcher-wording.ts";
import { screenForKey, screenMove } from "./screens.ts";
import { escTarget, isPlainEscape, type EscTarget } from "./esc.ts";
import { hintLine } from "./hint-line.ts";
import { CONTROL_DISPATCH_COMMAND, parseLauncherCommand, registrationFailedLine } from "./launcher-command.ts";
import type { LauncherElements } from "./launcher-draw.ts";
import { isPersonReply } from "./launcher-tool.ts";
import { WORKFLOW_FIX_TOOL_ID, dropPendingWorkflowFix, startWorkflowFix, stopWorkflowFix, workflowFixPromptSubmitted, workflowFixRegistered, workflowFixTool } from "./workflow-fix.ts";
import {
  cycleChipSlot,
  launcherFiling,
  launcherKey,
  launcherRegistered,
  launcherSubmit,
  launcherKnownOff,
  launcherLive,
  launcherOpen,
  launcherMenuUp,
  launcherSessionId,
  launcherUp,
  closeLauncher,
  workerLaunchSections,
  renderLauncherBand,
  startLauncher,
  stopLauncher,
  headlessRefusal,
  summonLauncher,
  toggleLauncher,
} from "./launcher.ts";
import {
  RETRO_ALIAS_COMMAND,
  RETRO_BAND_COMMAND,
  closeRetroBand,
  openRetroBand,
  renderRetroBand,
  renderRetroReader,
  retroBandAvailable,
  retroBandCount,
  retroBandFocus,
  retroBandKey,
  retroBandOpen,
  retroBandPromptKey,
  retroBandRead,
  retroBandRegistered,
  retroReaderClosed,
  retroReaderStepBack,
  retroReaderUp,
  startRetroBand,
  stopRetroBand,
  toggleRetroBand,
} from "./retro-band.ts";
import type { RetroBandElements } from "./retro-band-draw.ts";
import { RETRO_READER_PANE, type RetroReaderElements } from "./retro-reader-draw.ts";
import { noticeText, type Notice } from "./notices.ts";
import { ADDED_COMMAND, resetBands, showDetails } from "./launch-band.ts";
import type { BandElements } from "./launch-band-draw.ts";
import { emptiedResult, launchContextRow, LAUNCH_CONTEXT_TOOL } from "./launch-context-row.ts";
import { trustToasts } from "./trust-notice.ts";
import { renderRepoSetupRow, repoSetupEnded, repoSetupRegistered, startRepoSetup } from "./repo-setup.ts";
import type { RepoSetupRowElements } from "./repo-setup-row-draw.ts";
import {
  WORKFLOW_BAND_COMMAND,
  closeWorkflowBand,
  renderWorkflowBand,
  startWorkflowBand,
  stopWorkflowBand,
  toggleWorkflowBand,
  workflowBandFocus,
  workflowBandAvailable,
  workflowBandKey,
  workflowBandOpen,
  workflowBandPromptKey,
  workflowBandRegistered,
} from "./workflow-band.ts";
import type { WorkflowBandElements } from "./workflow-band-draw.ts";
import { createPoller, type Poller } from "./poller.ts";
import {
  ANSWER_COMMAND,
  answerButtonState,
  answerCommand,
  answerDialogRead,
  answerDialogRegistered,
  startAnswerDialog,
  stopAnswerDialog,
} from "./answer-dialog.ts";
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
 * wiring is `inbox-pane.ts`, the answer dialog's `answer-dialog.ts`. The launcher and the keyboard shortcuts
 * each register here beside their own module (`launcher.ts`, `shortcuts.ts`).
 *
 * Everything that is handed `$` is a function declared at the top of the module: the engine follows
 * `$` through the source statically and refuses a closure it cannot see into.
 */

// Bump a `shape` tag when that value's shape changes, so a hot reload never reads an old shape.
const statusAtom = atom({ plugin: "mission-controller", key: "status" } as const, INITIAL_STATUS, { shape: "status-8" });
/** `null` until `session.start` has read the person's overrides, so nothing is drawn before then. */
const visibilityAtom = atom({ plugin: "mission-controller", key: "visibility" } as const, null, { shape: "visibility-6" });

/** A task waiting on the person stays up longer than the engine's default four seconds. */
const NEEDS_YOU_TOAST_MS = 8000;
/** A version line names a command to run, so it stays up as long. */
const VERSION_TOAST_MS = 8000;

/** The session's own wiring. Module variables start over on a hot reload, and `session.start` runs again. */
let defaults: Visibility = defaultsFromOptions({});
let poller: Poller | null = null;
/** Whether the banner and the line of screen keys are shown now, which is what the poller follows. */
let bannerShown = false;
let hintsShown = false;
/** Whether the last registration was answered with Headless mode on: the launcher and Answer buttons show only then. */
let headlessOn = false;
/** The commands registered only once the preview's state is known, so each is offered once. */
let answerOffered = false;
let sessionsOffered = false;
let hintsOffered = false;
/** Whether this session draws in a terminal, the one surface with the line of screen keys. */
let inTerminal = true;
/** One screen press at a time, so two quick ones never open over each other. */
let screenTurn: Promise<unknown> = Promise.resolve();
/**
 * Counts the wirings `stopWiring` ended, so a registration a replaced wiring sent, answered after a
 * `/clear`, a resume or a restart, writes nothing into the wiring that replaced it.
 */
let wiring = 0;
/** Set by `session.start` for a brand-new process and read once by the launcher: only then may the first menu show. */
let freshStart = false;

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
  wiring += 1;
  poller?.stop();
  poller = null;
  headlessOn = false;
  stopAnswerDialog();
  stopInbox();
  stopWorkflowFix();
  stopWorkflowBand();
  stopRetroBand();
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
  // The poller feeds the banner and the line of screen keys; the inbox pane polls for itself while it is shown, and the answer command reads when it runs.
  bannerShown = visibility.banner;
  hintsShown = visibility.hints;
  syncPolling();
  await syncInbox($, visibility.inbox);
  return visibility;
}

/** Polls while something that shows the counts is up. The line of screen keys is drawn only under one-press shortcuts. */
function syncPolling(): void {
  poller?.setEnabled(bannerShown || (hintsShown && onePressOn() && inTerminal));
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
  // The poller and the inbox both register; concurrent calls share one request.
  let inFlight: ReturnType<typeof registerOnce> | null = null;
  const wiredAs = wiring;
  const register = () => {
    inFlight ??= registerOnce().then(async (answer) => {
      // Answered for a wiring that is gone: what it says belongs to that one, not to this session's new one.
      if (wiredAs !== wiring) return answer;
      if (answer.kind === "ok" || answer.kind === "off") {
        headlessOn = answer.kind === "ok";
        // Before anything below reads it, and `off` clears it with the rest.
        setInboxShortcuts(answer.kind === "ok" && answer.value.keyboardShortcuts === true, answer.kind === "ok" && answer.value.onePressShortcuts === true);
      }
      await offerCommands($);
      if (answer.kind === "ok") answerDialogRegistered(answer.value);
      if (answer.kind === "ok") announceTrust($, answer.value);
      if (onePressOn()) await announceSessionsRename($);
      if (answer.kind === "ok") await launcherRegistered($, answer.value);
      if (answer.kind === "ok") await repoSetupRegistered($, answer.value);
      if (answer.kind === "ok") await workflowFixRegistered($, answer.value);
      await workflowBandRegistered($, answer);
      await retroBandRegistered($, answer);
      return answer;
    }).finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
  registerNow = register;
  // First: it holds what each registration says about the shortcuts, and the launcher registers at once.
  const modeChanged = () => {
    void offerCommands($).catch((error: unknown) => $.ui.log(`mission-controller: offering the commands failed: ${error instanceof Error ? error.message : String(error)}`, { to: "debug" }));
    // The list the person sees is cached until it is invalidated.
    $.ui.invalidate("command.describe");
  };
  startInbox($, { fetcher, sessionId, cwd, register, modeChanged });
  startRepoSetup({ fetcher, sessionId });
  await startLauncher($, { fetcher, session: { sessionId, cwd }, register }, freshStart && turns === 0);
  freshStart = false;
  startWorkflowFix({ fetcher, session: { sessionId, cwd }, register });
  startWorkflowBand({ fetcher, sessionId, register });
  startRetroBand({ fetcher, sessionId, register, answer: answerClient({ fetcher, sessionId, cwd }) });
  startAnswerDialog($, {
    inbox: () => fetchInbox(fetcher, { repoRoot: null, sessionId }),
    answer: answerClient({ fetcher, sessionId, cwd }),
    answered: () => {
      poller?.refresh();
      refreshInbox();
    },
    headless: async () => {
      const answer = await register();
      return answer.kind === "ok" ? null : registrationFailedLine(answer);
    },
  });
  poller = createPoller({
    daemonUrl: fetcher.baseUrl,
    register,
    inbox: () => fetchInbox(fetcher, { repoRoot: null, sessionId }),
    publish: async (status) => {
      await update($, statusAtom, () => status);
    },
    notify: (notices) => toastNotices($, notices),
    read: (inbox) => {
      answerDialogRead(inbox);
      const retros = retroBandCount();
      retroBandRead(inbox);
      if (!onePressOn()) return;
      // The count on the line of screen keys is not part of the status, so its change draws here.
      if (retroBandCount() !== retros) $.ui.invalidate("ui.render");
      // `mctl setup` may run while the session is open: the line names the keys bound now.
      void refreshInboxChords($).catch(() => undefined);
    },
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

/** `/mission-control-sessions`: registered only while the one-press preview is on. */
const SESSIONS_COMMAND = { name: "mission-control-sessions", description: "Show or hide the Mission Control Sessions pane", isTerminalOnly: true, immediate: true } as const;

/**
 * The commands that depend on the preview, once a registration says where it stands:
 * `/mission-control-sessions` with it on, `/mission-control-answer` with it off, where the Inbox has
 * not replaced it. A daemon that does not answer offers what it always did.
 */
async function offerCommands($: EngineInterface): Promise<void> {
  syncPolling();
  if (onePressOn() && !hintsOffered) {
    hintsOffered = true;
    await $.command.register({ name: COMPONENTS.hints.command, description: COMPONENTS.hints.description });
  }
  if (onePressOn() && !sessionsOffered) {
    sessionsOffered = true;
    await $.command.register(SESSIONS_COMMAND);
  } else if (!onePressOn() && !answerOffered) {
    answerOffered = true;
    await $.command.register(ANSWER_COMMAND);
  }
}

/** The `$.store` key that records the rename notice was shown, so it is shown once. */
const SESSIONS_NOTICE_KEY = "sessions-rename-notice";
export const SESSIONS_NOTICE = "Mission Control's right pane is now /mission-control-sessions. /mission-control-inbox opens its Inbox tab.";

async function announceSessionsRename($: EngineInterface): Promise<void> {
  if ((await $.store.get(SESSIONS_NOTICE_KEY).catch(() => true)) !== undefined) return;
  await $.store.set(SESSIONS_NOTICE_KEY, true).catch(() => undefined);
  $.ui.toast(SESSIONS_NOTICE, { timeoutMs: VERSION_TOAST_MS });
}

/** The flag is off, and a combination is still bound: say how to give the key back. */
const ONE_PRESS_OFF = "Mission Control one-press shortcuts are turned off. Turn them on under Settings > Feature flags. `mctl setup` gives this key back to Claude Code.";

/** The screens showing now. */
async function openScreens($: EngineInterface): Promise<Set<Screen>> {
  const [pane, workflows, retro] = await Promise.all([paneScreen($), workflowBandOpen($), retroBandOpen($)]);
  const open = new Set<Screen>();
  if (pane) open.add(pane);
  if (launcherUp()) open.add("launcher");
  if (workflows) open.add("workflows");
  if (retro) open.add("retro");
  return open;
}

async function closeScreen($: EngineInterface, screen: Screen): Promise<void> {
  switch (screen) {
    case "sessions":
    case "inbox":
      await applyOverrides($, { ...(await readOverrides($)), inbox: false }, true);
      return;
    case "launcher":
      return closeLauncher($);
    case "workflows":
      return closeWorkflowBand($);
    case "retro":
      return closeRetroBand($);
  }
}

/** Opens `screen`, and answers the line that says why it could not, or null. */
async function openScreen($: EngineInterface, screen: Screen): Promise<string | null> {
  switch (screen) {
    case "sessions":
    case "inbox":
      await showInbox($);
      await enterPaneScreen($, screen);
      return null;
    case "launcher":
      // As `/mission-control-dispatch` does: it rides on Headless mode, not on the launcher's own flag.
      return summonLauncher($, {}, { requireLauncherFlag: false });
    case "workflows": {
      const { text, exitCode } = await toggleWorkflowBand($, "", () => closeRetroBand($));
      return exitCode ? text : null;
    }
    case "retro": {
      const { text, exitCode } = await openRetroBand($, () => closeWorkflowBand($));
      return exitCode ? text : null;
    }
  }
}

/** Runs one screen move after the one before it, so quick presses never cross; a failure is logged, not lost. */
function inTurn<T>($: EngineInterface, move: () => Promise<T>): Promise<T> {
  const run = screenTurn.then(move);
  screenTurn = run.catch((error: unknown) => $.ui.log(`mission-controller shortcuts: ${error instanceof Error ? error.message : String(error)}`, { to: "debug" }));
  return run;
}

/** Back one level in the pane, or closed from its list, as Esc goes. */
async function stepBackPane($: EngineInterface): Promise<void> {
  if (!inboxStepBack($)) await closeScreen($, "inbox");
}

async function applyEscape($: EngineInterface, target: EscTarget): Promise<void> {
  switch (target) {
    case "filing":
      return;
    case "reader":
      return retroReaderStepBack($);
    case "retro":
    case "workflows":
      return closeScreen($, target);
    case "pane":
      return stepBackPane($);
  }
}

/**
 * Esc at the prompt or on the band under one-press shortcuts (`esc.ts`). True takes the key, which
 * leaves a running turn alone; false lets it go on to Claude Code. A key hook answers within 50 ms or
 * the key goes on, so this only reads what is up and the move runs after it.
 */
async function takeEscape($: EngineInterface): Promise<boolean> {
  if ((await currentEscTarget($)) === null) return false;
  // Read again when its turn comes: a move still running ahead of this one may change what is up.
  void inTurn($, async () => {
    const target = await currentEscTarget($);
    if (target !== null) await applyEscape($, target);
  }).catch(() => undefined);
  return true;
}

/** What Esc would act on right now. */
async function currentEscTarget($: EngineInterface): Promise<EscTarget | null> {
  const [pane, workflows, retro, reader] = await Promise.all([paneScreen($), workflowBandOpen($), retroBandOpen($), retroReaderUp($)]);
  return escTarget({ filing: launcherFiling(), reader, retro, workflows, pane: pane !== null });
}

/** A screen's combination, from its command or from a key in the mod's own pane (`screens.ts`). */
function pressScreen($: EngineInterface, screen: Screen): Promise<Record<string, never>> {
  return inTurn($, () => pressScreenNow($, screen));
}

async function pressScreenNow($: EngineInterface, screen: Screen): Promise<Record<string, never>> {
  const register = registerNow;
  if (!register || !inboxAvailable()) return toastRefusal($, SHORTCUTS_UNAVAILABLE);
  const pressedIn = wiring;
  const answer = await register();
  // A `/clear` or resume while the daemon answered: the press belonged to the conversation that is gone.
  if (pressedIn !== wiring) return {};
  if (answer.kind !== "ok") return toastRefusal($, registrationFailedLine(answer));
  if (answer.value.onePressShortcuts !== true) return toastRefusal($, ONE_PRESS_OFF);
  const move = screenMove(await openScreens($), screen);
  for (const other of move.close) await closeScreen($, other);
  const refused = move.open ? await openScreen($, move.open) : null;
  return refused === null ? {} : toastRefusal($, refused);
}

/**
 * Null where the launcher's Prompt may not take `ctrl+q`: the preview is on, or the key is still bound
 * to the Inbox command until setup removes it, and that command is what says the preview is off.
 * Otherwise undefined, the launcher's own default.
 */
function launcherBacklogKey(): null | undefined {
  return onePressOn() || inboxChord(SCREEN_COMMANDS.inbox) === LAUNCHER_BACKLOG_KEY.label ? null : undefined;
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
  return { open, onToggle: () => void toggleComponent($, "inbox"), ...(onePressOn() ? { sessions: true as const } : {}) };
}

/**
 * The Health row's buttons: the inbox toggle, then, while Headless mode answers, the launcher toggle
 * (the menu `/mission-control-dispatch` opens, closed again while it is up untouched), Answer
 * (what `/mission-control-answer` opens), Workflows (what `/mission-control-workflows` shows or hides) and
 * Retros (what `/mission-control-retros` shows or hides, with the reviews waiting plus the retros worth running).
 */
function bannerActions($: EngineInterface, inboxOpen: boolean, terminal: boolean): BannerActions {
  // In the terminal the line of screen keys replaces the buttons, whose letters worked only with the banner focused.
  if (onePressOn() && terminal) return {};
  const pane = inboxToggle($, inboxOpen);
  // The Inbox answers everything the question dialog did, so the button goes with its command.
  const answer = onePressOn() ? null : answerButtonState();
  const commands: CommandButton[] = [];
  // `/mission-control-dispatch` rides on Headless mode alone, so the button does too, not on the launcher's own flag.
  if (headlessOn && launcherSessionId() !== null) commands.push(launcherButton({ open: launcherMenuUp(), onToggle: () => void pressLauncher($) }));
  if (headlessOn && answer) commands.push(answerButton({ waiting: answer.waiting, onPress: () => void pressAnswer($) }));
  if (headlessOn && workflowBandAvailable()) commands.push(workflowsButton({ onPress: () => void pressWorkflows($) }));
  if (headlessOn && retroBandAvailable()) commands.push(retrosButton({ count: retroBandCount(), onPress: () => void pressRetros($) }));
  return { ...(pane ? { pane } : {}), commands };
}

/** The banner's launcher toggle, through `/mission-control-dispatch`'s path: it opens without the launcher's own flag. */
async function pressLauncher($: EngineInterface): Promise<void> {
  const refused = await toggleLauncher($, { requireLauncherFlag: false });
  if (refused !== null) toastRefusal($, refused);
}

/** The banner's Answer button: `/mission-control-answer`, its line shown as a toast, the dialogs after it. */
async function pressAnswer($: EngineInterface): Promise<void> {
  const { text } = await answerCommand();
  $.ui.toast(text);
}

/** The banner's Workflows button: `/mission-control-workflows` alone, its line shown only when it refuses. */
async function pressWorkflows($: EngineInterface): Promise<void> {
  const { text, exitCode } = await toggleWorkflowBand($, "", () => closeRetroBand($));
  if (exitCode) toastRefusal($, text);
}

/** The banner's Retros button: `/mission-control-retros` alone, its line shown only when it refuses. */
async function pressRetros($: EngineInterface): Promise<void> {
  const { text, exitCode } = await toggleRetroBand($, "", () => closeWorkflowBand($));
  if (exitCode) toastRefusal($, text);
}

/** Shows or hides one component for this and every later session, as its own command does. */
async function toggleComponent($: EngineInterface, name: Component): Promise<{ text: string; exitCode?: number }> {
  if (name === "inbox" && !inboxAvailable()) return { text: "The Mission Control inbox needs an interactive session.", exitCode: 1 };
  const shown = (await currentVisibility($))[name];
  const overrides: VisibilityOverrides = { ...(await readOverrides($)), [name]: !shown };
  const label = name === "inbox" && onePressOn() ? "Sessions pane" : name;
  return saved(applyOverrides($, overrides, true), `Mission Control ${label} ${shown ? "hidden" : "shown"}.`);
}

/** Puts the keyboard on the inbox pane, opening it first when it is hidden. */
async function focusInboxCommand($: EngineInterface): Promise<{ text: string; exitCode?: number }> {
  if (!inboxAvailable()) return { text: "The Mission Control inbox needs an interactive session.", exitCode: 1 };
  return saved(openInboxFocused($), onePressOn() ? "Mission Control Sessions focused. Esc goes back, and closes it from the list." : "Mission Control inbox focused. Esc returns to the prompt.");
}

/** The flag is off: said plainly, never bypassed, with where to turn it on. */
const SHORTCUTS_FLAG_OFF = "Mission Control keyboard shortcuts are a preview that is turned off. Turn on Claude Code keyboard shortcuts in Mission Control under Settings > Feature flags, or run `mctl setup`.";
const SHORTCUTS_UNAVAILABLE = "Mission Control keyboard shortcuts need an interactive session.";

/**
 * The shortcut commands this mod registers, the pane's included: hidden from the typeahead, because
 * a chord runs them, and immediate, so a chord works while Claude is mid-turn and writes nothing into
 * the conversation.
 */
const SHORTCUT_COMMANDS = ALL_SHORTCUTS;

/**
 * One shortcut, run from its chord. The flag is read fresh from a registration, because flags apply
 * live. A shortcut that cannot go anywhere says why in a toast, which a chord pressed with the pane
 * hidden can still be seen by, and changes nothing.
 */
async function runShortcut($: EngineInterface, target: ShortcutTarget): Promise<{ text?: string; exitCode?: number }> {
  const register = registerNow;
  if (!register || !inboxAvailable()) return { text: SHORTCUTS_UNAVAILABLE, exitCode: 1 };
  if (target.kind === "screen") return pressScreen($, target.screen);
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
      const refused = await cycleChipSlot($, target.slot, onePressOn() ? (inboxChord(SCREEN_COMMANDS.launcher) ?? "/mission-control-dispatch") : undefined);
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

/** `/mission-control-dispatch`: the launcher at any point in the session (`launcher-command.ts`). It rides on Headless mode alone, not on the launcher's own flag. */
async function dispatchCommand($: EngineInterface, args: string): Promise<{ text?: string; exitCode?: number }> {
  const command = parseLauncherCommand(args);
  if (command.type !== "launcher") {
    // `inbox` and `pane` check Headless mode live too. The launcher arguments register
    // inside `summonLauncher`, so they are not asked twice.
    const refused = await headlessRefusal();
    if (refused !== null) return { text: refused, exitCode: 1 };
  }
  if (command.type === "inbox") return focusInboxCommand($);
  if (command.type === "pane") return toggleComponent($, "inbox");
  const refused = await summonLauncher($, command, { requireLauncherFlag: false });
  // An opened launcher answers nothing: the menu or the steps above the prompt are the answer.
  return refused === null ? {} : { text: refused, exitCode: 1 };
}

export function register(on: On, options: PluginOptions): void {
  defaults = defaultsFromOptions(options);

  on("session.start", async ($, e, next) => {
    await Promise.all(
      [
        ALL_COMMAND,
        FOCUS_COMMAND,
        // The line of screen keys is the one-press preview's, so its command is offered once that is known (`offerCommands`).
        ...COMPONENT_NAMES.filter((name) => name !== "hints").map((name) => ({ name: COMPONENTS[name].command, description: COMPONENTS[name].description })),
        ...SHORTCUT_COMMANDS.map((shortcut) => ({ name: shortcut.command, description: shortcut.description, isHidden: true as const, immediate: true as const, isTerminalOnly: true as const })),
      ].map((command) => $.command.register(command)),
    );
    await $.command.register(CONTROL_DISPATCH_COMMAND);
    // An interactive session offers it once a registration says the preview is off (`offerCommands`).
    answerOffered = false;
    sessionsOffered = false;
    hintsOffered = false;
    if (!e.isInteractive) {
      answerOffered = true;
      await $.command.register(ANSWER_COMMAND);
    }
    await $.command.register(ADDED_COMMAND);
    await $.command.register(RETRO_ALIAS_COMMAND);
    await $.command.register(RETRO_BAND_COMMAND);
    await $.command.register(WORKFLOW_BAND_COMMAND);
    // A brand-new process: the launcher's first menu may show once, read by `startPolling`.
    freshStart = true;
    resetRunGate();
    inTerminal = e.surface === "terminal";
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
    resetRunGate();
    // The agent setup row has one life per process: a new conversation never draws it again. A swap
    // another hook vetoed leaves the conversation, and the row, as they were.
    if (result.id !== undefined) await repoSetupEnded($);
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
    // The person's first prompt ends the agent setup row's life, by the launcher's own test: a slash
    // command, a notice the engine queued, or a peer's or a plugin's prompt is not them starting work.
    if (isPersonReply(e)) void repoSetupEnded($).catch(() => undefined);
    // The person's own message after Claude proposed a task is their reply, which its confirm needs.
    workflowFixPromptSubmitted(e);
    // The steps take the prompt as the task's description; a slash command never is one.
    // Only the person's own message can become a task's description: a prompt from a notification, a
    // peer or a plugin is not them describing the task.
    const taken = isPersonReply(e) ? await launcherSubmit($, e.text) : null;
    if (taken) return taken;
    // The gate opens only for a prompt the operator typed that asks for Mission Control work; that prompt
    // also carries the hint that tells Claude to preview with `run_task` and wait for the reply.
    // With Headless mode known to be off none of this applies: the gate stays closed and Claude's tools behave as before.
    const intent = launcherKnownOff() ? null : runGatePrompt(e);
    // A new dispatch request moves the conversation on: a fix the operator declined must not be approved by the reply to it.
    if (intent) dropPendingWorkflowFix();
    if (intent && launcherLive()) return next({ ...e, context: [...(e.context ?? []), runHint(intent)] });
    return next(e);
  });

  // Arrows and Enter on the empty prompt move through the menu; Tab and Esc work the steps. The launcher
  // answers first: with the workflow band open too, the arrows lent to the band are what the menu leaves.
  on("ui.key", { component: "Prompt" }, async ($, e, next) => {
    // Read again on the press: setup may have taken the binding away since the session started.
    if (!onePressOn() && e.ctrl && e.key === LAUNCHER_BACKLOG_KEY.key) await refreshInboxChords($);
    const taken = (await launcherKey($, e, launcherBacklogKey())) || (await retroBandPromptKey($, e)) || (await workflowBandPromptKey($, e))
      || (onePressOn() && isPlainEscape(e) && (await takeEscape($)));
    return taken ? {} : next(e);
  });

  // The workflow band's and the retro band's own keys, once the ring is on one of their rows.
  on("ui.key", { component: "AbovePrompt" }, async ($, e, next) => {
    if ((await workflowBandKey($, e)) || (await retroBandKey($, e))) return {};
    // With the ring elsewhere on the band, Esc keeps the one rule.
    return onePressOn() && isPlainEscape(e) && ((await launcherKey($, e)) || (await takeEscape($))) ? {} : next(e);
  });
  on("ui.focus", { component: "AbovePrompt" }, async ($, e, next) => {
    await workflowBandFocus($, e.element, e.origin);
    retroBandFocus(e.element, e.origin);
    return next(e);
  });

  // Claude starts a task with `run_task`: a preview in a turn the operator opened, then one real call after their typed
  // reply, with the previewed values. The gate reads the result, so only a call that filed a task spends the request.
  on("tool.call", { tool: RUN_TASK_TOOL }, async ($, e, next) => {
    if (launcherKnownOff()) return next(e);
    const call = e as unknown as Record<string, unknown>;
    const refusal = runGateTaskRefusal(call);
    if (refusal !== null) return { deny: refusal };
    const answered = await next(e);
    // A veto by another hook, or a call the operator declined at a permission prompt, answers with no result.
    runGateTaskResult(call, "deny" in answered && answered.deny !== undefined ? null : (answered.text ?? null), answered.isError === true);
    return answered;
  });

  // Claude no longer starts a task from the shell: every `mctl run` it attempts, dry run or not, is refused.
  on("tool.call", { tool: "Bash" }, async ($, e, next) => {
    // Not behind the Headless flag: `mctl setup`'s Bash pre-approval still applies with it off, so the shell stays refused.
    const refusal = runGateBashRefusal(e.command);
    return refusal !== null ? { deny: refusal } : next(e);
  });

  // The same two-call rule for a fix to a blocked workflow run: a first call proposes, a confirm runs it after the person's reply.
  on("tool.run", { tool: WORKFLOW_FIX_TOOL_ID }, async ($, e) => ({ result: await workflowFixTool($, e as unknown as Record<string, unknown>) }));

  on("command.run", { command: ADDED_COMMAND.name }, async ($, e) => (launcherLive() ? showDetails($, typeof e.args === "string" ? e.args : "", (workerSessionId) => workerLaunchSections($, workerSessionId)) : { text: "Mission Control's Headless mode is off, so there is nothing to show.", isTextDisplayOnly: true as const }));
  on("command.run", { command: RETRO_ALIAS_COMMAND.name }, async ($) => openRetroBand($, () => closeWorkflowBand($)));
  on("command.run", { command: RETRO_BAND_COMMAND.name }, async ($, e) => toggleRetroBand($, typeof e.args === "string" ? e.args : "", () => closeWorkflowBand($)));
  on("command.run", { command: WORKFLOW_BAND_COMMAND.name }, async ($, e) => toggleWorkflowBand($, typeof e.args === "string" ? e.args : "", () => closeRetroBand($)));
  on("command.run", { command: CONTROL_DISPATCH_COMMAND.name }, async ($, e) => dispatchCommand($, typeof e.args === "string" ? e.args : ""));
  // Part of Headless mode, read live when it runs (`answer-dialog.ts`); the only way the dialog opens, with the banner's Answer button.
  // Retired under one-press shortcuts: a session that registered it before the preview went on passes it on.
  on("command.run", { command: ANSWER_COMMAND.name }, async ($, e, next) => (onePressOn() ? next(e) : answerCommand()));
  on("command.run", { command: SESSIONS_COMMAND.name }, async ($) => pressScreen($, "sessions"));
  // A registered command cannot be taken back, so the other mode's is left out of the typeahead and `/help`.
  on("command.describe", { command: ANSWER_COMMAND.name }, async ($, e, next) => next(onePressOn() ? { ...e, isHidden: true } : e));
  on("command.describe", { command: SESSIONS_COMMAND.name }, async ($, e, next) => next(onePressOn() ? e : { ...e, isHidden: true }));

  on("turn.complete", async ($, e, next) => {
    // A turn that ends on a question keeps the run gate waiting for the operator's typed reply.
    runGateTurnComplete(e.answer, e.agentId);
    poller?.noteActivity(await $.clock.now());
    poller?.refresh();
    return next(e);
  });

  on("command.run", { command: ALL_COMMAND.name }, async ($, e) => {
    const shown = await currentVisibility($);
    // The line of screen keys is drawn only under one-press shortcuts in a terminal; elsewhere it does not count as showing.
    const parsed = parseAllCommand(e.args, { ...shown, hints: shown.hints && onePressOn() && inTerminal });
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

  // Registered for a preview since turned off: it is left out of the typeahead and `/help`.
  on("command.describe", { command: COMPONENTS.hints.command }, async ($, e, next) => next(onePressOn() ? e : { ...e, isHidden: true }));

  for (const name of COMPONENT_NAMES) {
    on("command.run", { command: COMPONENTS[name].command }, async ($) => (name === "inbox" && onePressOn() ? pressScreen($, "inbox") : toggleComponent($, name)));
  }

  for (const shortcut of SHORTCUT_COMMANDS) {
    on("command.run", { command: shortcut.command }, async ($) => runShortcut($, shortcut.target));
  }

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e);
    const [visibility, status] = await Promise.all([read($, visibilityAtom), read($, statusAtom)]);
    const els = $.ui.resolve(e);
    const launcher = await renderLauncherBand($, els as unknown as LauncherElements, e.props.bodyColumns, screenCap("launcher"), launcherBacklogKey());
    const model = visibility?.banner ? bannerModel(status, e.props.bodyColumns, e.props.maxRows) : null;
    const banner = model && bannerTree(model, {
      Box: els.Box,
      Text: els.Text,
      Link: "Link" in els ? els.Link : undefined,
      Client: "Client" in els ? els.Client : undefined,
      Button: "Button" in els ? els.Button : undefined,
      opensLinks: e.surface === "terminal",
    }, bannerActions($, visibility?.inbox ?? false, e.surface === "terminal"));
    const workflows = await renderWorkflowBand($, els as unknown as WorkflowBandElements, { columns: e.props.bodyColumns, maxRows: e.props.maxRows, ...(screenCap("workflows") ? { chord: screenCap("workflows")! } : {}) });
    const retros = await renderRetroBand($, els as unknown as RetroBandElements, e.props.bodyColumns, e.surface === "terminal", screenCap("retro"));
    // The agent setup row, last: under the banner and the bands, and never while the start dialog is open.
    const repoSetup = "Button" in els ? await renderRepoSetupRow($, els as unknown as RepoSetupRowElements, { dialogOpen: launcherOpen(), columns: e.props.bodyColumns }) : null;
    const keys = e.surface === "terminal" && onePressOn() && visibility?.hints
      ? hintLine({
        chords: boundScreenChords(),
        counts: { inbox: status.health === "healthy" ? status.counts.needsYou : 0, retro: retroBandCount() },
        columns: e.props.bodyColumns - 1,
      })
      : "";
    const hints = keys ? els.Box({ key: "hints", paddingLeft: 1, children: [els.Text({ dimColor: true, wrap: "truncate-end", children: keys })] }) : null;
    const drawn = [banner, launcher, workflows, retros, repoSetup, hints].filter((tree) => tree !== null && tree !== undefined);
    if (drawn.length === 0) return next(e);
    if (drawn.length === 1) return drawn[0]!;
    return els.Box({ key: "mission-control", flexDirection: "column", children: drawn });
  });

  // The `get_launch_context` tool's row: one collapsed line per part (display only; the model reads the
  // whole result). Anything unreadable falls through to Claude Code's own drawing.
  on("ui.render", { component: "ToolUse" }, async ($, e, next) => {
    if (e.props.tool !== LAUNCH_CONTEXT_TOOL) return next(e);
    const p = e.props;
    const row = await launchContextRow($, $.ui.resolve(e) as unknown as BandElements, {
      tool: p.tool, toolUseId: p.tool_use_id, isRunning: p.isRunning, isErrored: p.isErrored,
      isInterrupted: p.isInterrupted, isExpanded: p.isExpanded === true, output: p.output,
    });
    return row ?? next(e);
  });

  on("ui.render", { component: "ToolResult" }, async ($, e, next) => {
    if (e.props.tool !== LAUNCH_CONTEXT_TOOL) return next(e);
    const empty = emptiedResult($.ui.resolve(e) as unknown as BandElements, { tool: e.props.tool, isErrored: e.props.isErrored, output: e.props.output });
    return empty ?? next(e);
  });

  on("ui.render", { component: "Pane", requestId: INBOX_PANE_ID }, async ($, e, next) => {
    const drawn = renderInbox($, $.ui.resolve(e) as unknown as InboxElements, e.props.bodyColumns, e.props.placement === "full");
    return drawn ?? next(e);
  });

  // Claude Code runs no command binding while a pane holds the keyboard, so in the mod's own panes a
  // screen's combination arrives as a key. A full-width pane never raises it (`docs/headless-mode.md`).
  on("ui.key", { component: "Pane" }, async ($, e, next) => {
    // Taken, a docked pane keeps the keyboard, so the next Esc is heard here too.
    if (onePressOn() && isPlainEscape(e) && (e.requestId === INBOX_PANE_ID || e.requestId === RETRO_READER_PANE)) {
      return (await takeEscape($)) ? {} : next(e);
    }
    const screen = onePressOn() && (e.requestId === INBOX_PANE_ID || e.requestId === RETRO_READER_PANE) ? screenForKey(e, inboxChord) : null;
    if (!screen) return next(e);
    // A key hook answers within 50 ms or the key goes on, so the move runs after it.
    void pressScreen($, screen).catch(() => undefined);
    return {};
  });

  // The retro band's reader, docked beside the chat: one memory, decided here, then closed.
  on("ui.render", { component: "Pane", requestId: RETRO_READER_PANE }, async ($, e) =>
    renderRetroReader($, $.ui.resolve(e) as unknown as RetroReaderElements, e.viewport?.rows ?? 40));

  // Esc or the pane's own close empties the reader, so the band stops marking its row.
  on("ui.close", { id: RETRO_READER_PANE }, async ($, e, next) => {
    await retroReaderClosed($);
    return next(e);
  });

  // Esc while following a session (under one-press shortcuts, on any level below the list) goes back and keeps the pane; any other close stands.
  on("ui.close", { id: INBOX_PANE_ID }, async ($, e, next) => {
    if (closeInbox($, e.origin.kind) === "back") return { value: undefined };
    if (e.origin.kind === "person") await rememberInboxClosed($).catch(() => undefined);
    return next(e);
  });
}
