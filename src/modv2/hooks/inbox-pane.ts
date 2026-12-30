import type { EngineInterface, RenderElement } from "claude-code";
import { SCOPED_STAGE_FIX_CONTRACT, type HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import { SCREEN_COMMANDS, keycap, type Screen } from "@shared/headless-shortcuts.ts";
import { fetchInbox, fetchLaunchContext, fetchResidents, fetchTranscript, postAnswer, postResidentAction, postSend, postWorkflowFix, type DaemonResult } from "../../mod/client.ts";
import type { DaemonFetcher } from "./daemon.ts";
import { createInboxController, POLL, type InboxController, type InboxControllerDeps, type JumpOutcome } from "./inbox-controller.ts";
import { drawInbox, type InboxElements } from "./inbox-draw.ts";
import { composerKey, inboxNodes, landingKey, type FollowTarget, type InboxActions } from "./inbox-view.ts";
import { RETRO_READER_PANE } from "./retro-reader-draw.ts";
import { readBoundChords } from "./shortcuts.ts";

/**
 * The inbox pane's wiring: the engine's pane in, the controller and the drawing out. What to fetch
 * lives in `inbox-controller.ts`, what to draw in `inbox-view.ts`, what a card says in
 * `inbox-card.ts`. `register.ts` owns when it is shown, through the mod's visibility.
 *
 * The list docks beside the chat. Following a session takes the whole window, so a conversation has
 * room to read, and Esc or Back returns to the docked list with the draft kept.
 *
 * Everything handed `$` is a function declared at the top of the module: the engine follows `$`
 * through the source statically.
 */

export const INBOX_PANE_ID = "mission-control-inbox";
/** The pane's tab title: Sessions under one-press shortcuts, whose Inbox is a tab of it. */
const paneTitle = (): string => (controller?.snapshot().shortcuts?.onePress ? "Sessions" : "Inbox");
/** The dock's opening width. A width the person dragged or keyed it to wins, and the engine keeps it. */
const DOCK_COLUMNS = 48;

/** The session's wiring. Module variables start over on a hot reload, and `session.start` runs again. */
let controller: InboxController | null = null;
let chordWatch: { cancel: () => void } | null = null;

export interface InboxSession {
  fetcher: DaemonFetcher;
  sessionId: string;
  /** The session's working directory, sent with an answer or a resident action as v1's pane sends them. */
  cwd: string;
  /** Registers this session with the daemon, which answers `/dispatch/*` only for a registered one. */
  register: () => Promise<DaemonResult<HomeSessionRegistrationAnswer>>;
  /** The one-press preview turned on or off. */
  modeChanged: () => void;
}

/**
 * `POST /dispatch/answers` for this session: the one answer client, which the pane and the answer
 * dialog (`answer-dialog.ts`) both send through, adding the calling session as v1's pane does.
 */
export function answerClient(session: Pick<InboxSession, "fetcher" | "sessionId" | "cwd">): InboxControllerDeps["answer"] {
  const { fetcher, sessionId, cwd } = session;
  return (request) => postAnswer(fetcher, { ...request, sessionId, cwd });
}

export function startInbox($: EngineInterface, session: InboxSession): void {
  controller?.stop();
  const { fetcher, sessionId, cwd } = session;
  controller = createInboxController({
    register: session.register,
    inbox: () => fetchInbox(fetcher, { repoRoot: null, sessionId, fixContract: SCOPED_STAGE_FIX_CONTRACT }),
    residents: () => fetchResidents(fetcher, { repoRoot: null, sessionId }),
    transcript: (taskId, since) => fetchTranscript(fetcher, { taskId, sessionId, since }),
    launchContext: (taskId) => fetchLaunchContext(fetcher, { taskId, sessionId }),
    send: (taskId, text) => postSend(fetcher, taskId, { sessionId, text }),
    answer: answerClient(session),
    residentAction: (runId, action) => postResidentAction(fetcher, runId, action, { sessionId, cwd }),
    fix: (request) => postWorkflowFix(fetcher, { ...request, sessionId, cwd }),
    after: (ms, fn) => $.clock.after(ms, fn),
    now: () => $.clock.now(),
    redraw: () => $.ui.invalidate("ui.render"),
    modeChanged: () => {
      session.modeChanged();
      if (controller?.following()) seat($, true).catch(logFailure($, "updating what Esc does"));
    },
    log: (line) => $.ui.log(line, { to: "debug" }),
  });
  void refreshInboxChords($);
  chordWatch?.cancel();
  chordWatch = $.clock.every(POLL.listMs, () => void refreshDockedChords($).catch(logFailure($, "reading the shortcuts")));
}

/** Reads the person's keybindings again, so the keycaps and the sheet show the chords bound now. */
export async function refreshInboxChords($: EngineInterface): Promise<void> {
  const chords = await readBoundChords($);
  controller?.setChords(chords);
}

/**
 * A pane holding the keyboard matches keys against the chords read last, and a save in Settings or a
 * hand edit raises no event here. So they are read again while such a pane is up.
 */
async function refreshDockedChords($: EngineInterface): Promise<void> {
  const panes = await $.ui.panes();
  if (panes.some((pane) => pane.isShown && (pane.id === INBOX_PANE_ID || pane.id === RETRO_READER_PANE))) await refreshInboxChords($);
}

/** Reads the inbox list now, as after a pane action; nothing when the pane is not polling. */
export function refreshInbox(): void {
  controller?.refresh();
}

export function stopInbox(): void {
  chordWatch?.cancel();
  chordWatch = null;
  controller?.stop();
  controller = null;
}

/** Whether this session draws the inbox at all: a `-p` run or the SDK never starts it. */
export function inboxAvailable(): boolean {
  return controller !== null;
}

async function inboxShown($: EngineInterface): Promise<boolean> {
  const panes = await $.ui.panes();
  return panes.some((pane) => pane.id === INBOX_PANE_ID && pane.isShown);
}

/**
 * Seats the pane: docked for the list, the whole window while following. Each open sets every
 * option anew, so the dock width is always passed. The pane hears Esc only when opened with
 * `closeOnEscape`, so it is asked for only while following, where the `ui.close` hook turns Esc into
 * Back; on the list Esc stays the chat's.
 */
async function seat($: EngineInterface, following: boolean): Promise<void> {
  const opened = await $.ui.open({
    id: INBOX_PANE_ID,
    title: paneTitle(),
    columns: DOCK_COLUMNS,
    ...(following ? { placement: "full" as const, closeOnEscape: true as const } : {}),
  });
  if (!opened.isPlaced) $.ui.log(`mission-controller inbox: the pane is waiting to be placed (${opened.reason})`, { to: "debug" });
}

/** Gives the keyboard to the docked pane, which a pane open already is not retitled or moved by. Following keeps its full seat. */
export async function focusInbox($: EngineInterface): Promise<void> {
  const following = controller?.following() ?? false;
  const opened = await $.ui.open({
    id: INBOX_PANE_ID,
    title: paneTitle(),
    columns: DOCK_COLUMNS,
    focus: true,
    ...(following ? { placement: "full" as const, closeOnEscape: true as const } : {}),
  });
  if (!opened.isPlaced) $.ui.log(`mission-controller inbox: the pane is waiting to be placed (${opened.reason})`, { to: "debug" });
}

/**
 * A keyboard shortcut's jump: follow `target` full width with the keyboard in its composer, so what
 * the person types next goes to that session and never to the prompt. Under one-press shortcuts it
 * opens with `closeOnEscape`, so Esc goes back to the list as from a card pressed there. Without them
 * it does not: Esc hands the keys back to the prompt and the pane returns to its dock still showing
 * that conversation.
 * The pane must already be shown (`register.ts` shows it first), or showing it would go back.
 *
 * While the composer holds the keyboard Claude Code runs no chord (see `SHORTCUT_CONTEXT`): Esc, or
 * Shift+Tab off the field, frees them.
 */
export async function followInboxFocused($: EngineInterface, target: FollowTarget): Promise<void> {
  const ctl = controller;
  if (!ctl) return;
  ctl.follow(target);
  const opened = await $.ui.open({ id: INBOX_PANE_ID, title: paneTitle(), columns: DOCK_COLUMNS, placement: "full", focus: true, ...(onePressOn() ? { closeOnEscape: true as const } : {}) });
  if (!opened.isPlaced) {
    $.ui.log(`mission-controller inbox: the pane is waiting to be placed (${opened.reason})`, { to: "debug" });
    return;
  }
  // Opening with `focus` starts the ring on nothing, so the first key typed would fall through to the
  // prompt. A session that takes no messages draws no composer, and the ring stays where it is. The
  // jump has already happened, so a host that cannot move the ring (none drawn, as under `claude
  // plugin test`) leaves the pane open rather than failing the chord.
  const why = await $.ui
    .focus({ requestId: INBOX_PANE_ID, key: composerKey(target.taskId) })
    .then((focused) => focused.deny, (error: unknown) => (error instanceof Error ? error.message : String(error)));
  if (why) $.ui.log(`mission-controller inbox: the composer did not take the keyboard (${why})`, { to: "debug" });
}

/**
 * The `ctrl+x i` shortcut while the pane shows a conversation or the sheet: back to the docked list
 * with the keyboard on it, so the chord steps back before it closes. False when there was nothing to
 * step back from, and the chord shows or hides the pane instead.
 */
export async function inboxToList($: EngineInterface): Promise<boolean> {
  const ctl = controller;
  if (!ctl || !(await inboxShown($)) || !ctl.toList()) return false;
  const opened = await $.ui.open({ id: INBOX_PANE_ID, title: paneTitle(), columns: DOCK_COLUMNS, focus: true });
  if (!opened.isPlaced) $.ui.log(`mission-controller inbox: the pane is waiting to be placed (${opened.reason})`, { to: "debug" });
  return true;
}

/**
 * Esc under one-press shortcuts: back one level, with the draft kept; a conversation left goes back to
 * its dock. False on the list, which the caller then closes.
 */
export function inboxStepBack($: EngineInterface): boolean {
  const ctl = controller;
  if (!ctl) return false;
  const following = ctl.following();
  if (!ctl.stepBack()) return false;
  if (following && !ctl.following()) seat($, false).catch(logFailure($, "going back to the list"));
  return true;
}

/** The session or resident a shortcut opens, from the controller (`slot`, `step`). */
export async function inboxJump(target: { kind: "session" | "resident"; slot: number } | { kind: "step"; delta: 1 | -1 }): Promise<JumpOutcome | null> {
  const ctl = controller;
  if (!ctl) return null;
  return target.kind === "step" ? ctl.step(target.delta) : ctl.slot(target.kind, target.slot);
}

/** Shows or hides the shortcut sheet; whether it now shows, or null with no inbox in this session. */
export function toggleInboxSheet(): boolean | null {
  return controller?.toggleSheet() ?? null;
}

/** Tells the pane the Headless mode flag as a registration just answered it. */
export function setInboxShortcuts(on: boolean, onePress = false): void {
  controller?.setShortcuts(on, onePress);
}

/** Whether the one-press preview is on: the controller's answer, and false before the mod is wired. */
export function onePressOn(): boolean {
  return controller?.onePress() ?? false;
}

/** Every bound chord by command, while the shortcuts are on; empty before they are known. */
export function boundScreenChords(): ReadonlyMap<string, string> {
  return controller?.snapshot().shortcuts?.chords ?? new Map();
}

/** A screen's bound one-press combination as a keycap, for its header; undefined while the preview is off. */
export function screenCap(screen: Screen): string | undefined {
  const shortcuts = controller?.snapshot().shortcuts;
  const chord = shortcuts?.onePress ? shortcuts.chords.get(SCREEN_COMMANDS[screen]) : undefined;
  return chord ? keycap(chord) : undefined;
}

/** Which screen the shown pane is: its Inbox tab, or Sessions for everything else it draws. */
export async function paneScreen($: EngineInterface): Promise<"sessions" | "inbox" | null> {
  const ctl = controller;
  if (!ctl || !(await inboxShown($))) return null;
  const snapshot = ctl.snapshot();
  return snapshot.tab === "needs-you" && !snapshot.chat && !snapshot.shortcuts?.sheet ? "inbox" : "sessions";
}

/**
 * A screen combination's way into the pane, which the caller has shown: the list on that screen, with
 * the keyboard, and for the Inbox the ring on the oldest waiting card.
 */
export async function enterPaneScreen($: EngineInterface, screen: "sessions" | "inbox"): Promise<void> {
  const ctl = controller;
  if (!ctl) return;
  const sections = await ctl.openScreen(screen);
  await focusInbox($);
  if (screen !== "inbox") return;
  const key = landingKey(sections, DOCK_COLUMNS);
  if (!key) return;
  // A pane opened over a draft gets no keyboard, so there is no ring to move; the card is still first on screen.
  const why = await $.ui
    .focus({ requestId: INBOX_PANE_ID, key })
    .then((focused) => focused.deny, (error: unknown) => (error instanceof Error ? error.message : String(error)));
  if (why) $.ui.log(`mission-controller inbox: the waiting card did not take the ring (${why})`, { to: "debug" });
}

/** The chord bound to `command`, while the shortcuts are on; the banner's toggle names it. */
export function inboxChord(command: string): string | undefined {
  return controller?.snapshot().shortcuts?.chords.get(command);
}

function logFailure($: EngineInterface, what: string): (error: unknown) => void {
  return (error) => $.ui.log(`mission-controller inbox: ${what} failed: ${error instanceof Error ? error.message : String(error)}`, { to: "debug" });
}

/** Opens or closes the pane to match `show`. After a restart the pane always opens on the list. */
export async function syncInbox($: EngineInterface, show: boolean): Promise<void> {
  const ctl = controller;
  if (!ctl) return;
  const shown = await inboxShown($);
  if (show && !shown) {
    ctl.back();
    await seat($, false);
    ctl.setShown(true);
  } else if (!show && shown) {
    await $.ui.close({ id: INBOX_PANE_ID });
    ctl.setShown(false);
  }
}

function actionsFor($: EngineInterface, ctl: InboxController): InboxActions {
  return {
    selectTab: (tab) => ctl.selectTab(tab),
    follow: (target) => {
      ctl.follow(target);
      seat($, true).catch(logFailure($, "following a session"));
    },
    back: () => {
      ctl.back();
      seat($, false).catch(logFailure($, "going back to the list"));
    },
    setDraft: (text) => ctl.setDraft(text),
    send: (text) => ctl.send(text),
    setAnswerDraft: (reviewId, text) => ctl.setAnswerDraft(reviewId, text),
    answer: (ask, what) => ctl.answer(ask, what),
    togglePick: (reviewId, option) => ctl.togglePick(reviewId, option),
    approve: (plan) => ctl.approve(plan),
    toggleChanges: (plan) => ctl.toggleChanges(plan),
    setChangesDraft: (plan, text) => ctl.setChangesDraft(plan, text),
    requestChanges: (plan, text) => ctl.requestChanges(plan, text),
    residentAction: (run, action) => ctl.residentAction(run, action),
    formChoose: (form, decisionId, option) => ctl.formChoose(form, decisionId, option),
    formRewrite: (form, decisionId, text) => ctl.formRewrite(form, decisionId, text),
    formWriting: (form, open) => ctl.formWriting(form, open),
    setFormDraft: (form, decisionId, text) => ctl.setFormDraft(form, decisionId, text),
    formStep: (form, delta) => ctl.formStep(form, delta),
    formSubmit: (form) => ctl.formSubmit(form),
    formDismiss: (form) => ctl.formDismiss(form),
    fixCount: (fix, delta) => ctl.fixCount(fix, delta),
    fixAsk: (fix) => ctl.fixAsk(fix),
    fixCancel: () => ctl.fixCancel(),
    setFixPhrase: (text) => ctl.setFixPhrase(text),
    fixRun: (fix, phrase) => ctl.fixRun(fix, phrase),
    dismissNotice: () => ctl.dismissNotice(),
    toggleSheet: () => void ctl.toggleSheet(),
    toggleLaunch: (taskId) => ctl.toggleLaunch(taskId),
    toggleLaunchSection: (taskId, sectionId) => ctl.toggleLaunchSection(taskId, sectionId),
  };
}

/**
 * The pane's drawing in the elements `$.ui.resolve` gave, or null when this session has no inbox
 * (the engine's own then draws).
 */
export function renderInbox($: EngineInterface, ui: InboxElements, bodyColumns: number, full = false): RenderElement | null {
  const ctl = controller;
  if (!ctl) return null;
  // The engine reopens a pane the person had open in an earlier session; drawing it means it is shown.
  ctl.setShown(true);
  const nodes = inboxNodes(ctl.snapshot(), bodyColumns, actionsFor($, ctl), { full });
  // v1's drawing takes the elements loosely typed (`PaneElements`), so the tree comes back as the
  // engine's element type at this one boundary.
  return ui.Box({ flexDirection: "column", children: drawInbox(ui, nodes) }) as RenderElement;
}

/**
 * The pane is closing. A person's Esc while following goes back a level (under one-press shortcuts,
 * one level at a time) and keeps the pane (`"back"`, answered without `next`); any other close
 * stands (`"closed"`), and the poll stops. A full-width conversation raises no `ui.key`, so this is
 * the only way Esc reaches the mod there.
 */
export function closeInbox($: EngineInterface, by: "plugin" | "person" | "unload"): "back" | "closed" {
  if (by === "person" && onePressOn() && controller?.following() && inboxStepBack($)) return "back";
  if (by === "person" && !onePressOn() && controller?.following()) {
    controller.back();
    seat($, false).catch(logFailure($, "going back to the list"));
    return "back";
  }
  controller?.setShown(false);
  return "closed";
}
