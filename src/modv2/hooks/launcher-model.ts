import type { DispatchIntent } from "@shared/home-dispatch.ts";
import type { LauncherMenuRow } from "@shared/launcher-menu.ts";
import type { TaskKind } from "@shared/types.ts";

/**
 * The launcher's state machine: the first menu, the task chip, and the picker card, as plain data.
 * Pure: no engine, no daemon, no clock. `step` takes a state and an event and returns the next state
 * with the effects the wiring (`launcher.ts`) must carry out, so every rule is tested here without
 * either. See docs/plans/modv2-launcher/plan.md.
 *
 * A menu row or `/mission-dispatch {kind}` opens the chip (`origin: "menu"`, the prompt is the
 * description). `/mission-dispatch` alone opens the menu at any point in the session. Claude's
 * `start_dispatch` never opens a chip: the person confirmed in the conversation before its second
 * call, so that call goes straight to filing (`origin: "tool"`), and the chip only shows the filing's
 * progress. Free text only ever becomes the description; every other field is picked.
 */

/** What the task will be, as far as the person or Claude has chosen. */
export interface TaskProposal {
  kind: TaskKind;
  /** A repository path or name; `null` lets the daemon resolve the session's own. */
  repo: string | null;
  /** An After work workflow id, `"none"`, or `null` for the kind's default. */
  afterWork: string | null;
  when: DispatchIntent;
  /** Claude's short title for the chip and the receipt (tool only). */
  title?: string;
  /** The person's words, unchanged (tool only; from the menu the prompt supplies them). */
  words?: string;
  /** What Claude added from the conversation, kept apart from the words (tool only). */
  context?: string;
  /**
   * Opened by `/mission-control-dispatch`, which is behind Headless mode alone: filing skips the
   * `modv2-launcher` check as opening did. Rides on the task through the menu, the chip, filing and a
   * refusal, so it lives and dies with this launcher and no entry point has to clear it.
   */
  skipsLauncherFlag?: boolean;
}

export type LauncherState =
  /** Nothing drawn: not a fresh start, the moment passed, or the work is done. */
  | { phase: "hidden" }
  /** A fresh start whose registration has not answered yet. */
  | { phase: "waiting" }
  /**
   * The first menu. `highlight` is the row Enter picks, from 0. `kept` is the task a chip held when
   * Esc came back here from it, so picking a kind again keeps the choices already made. `draft` is the
   * description the box still holds from that chip: it stays there, and the menu's keys work over it.
   */
  | { phase: "menu"; highlight: number; kept?: TaskProposal; draft?: string; skipsLauncherFlag?: boolean }
  /**
   * The task chip, with the picker card open or not. `error` is the last refusal, shown on the chip.
   * `from` is the menu row the chip was picked from: Esc goes back to it, as v1's Back does. `draftId`
   * is a draft the daemon kept after refusing it for its repository, so the retry updates it in place.
   */
  | { phase: "chip"; origin: "menu"; task: TaskProposal; picker: boolean; error?: string; from?: number; draftId?: string }
  /**
   * The draft is being created and confirmed; input waits. `words` is the description sent.
   * `progress` is the step under way once the daemon has the draft (`Starting ...`); absent while
   * the description is still on its way to it.
   */
  | { phase: "filing"; origin: Origin; task: TaskProposal; words: string; composer?: string; progress?: string; from?: number; draftId?: string };

export type Origin = "menu" | "tool";

export type LauncherEvent =
  /** The daemon answered registration; `offered` is its `offerLauncher`. */
  | { type: "registered"; offered: boolean }
  /** The menu's wait for the daemon ran out. */
  | { type: "timedOut" }
  /** The person typed into the prompt or submitted it while the menu was up or awaited: Just chat. */
  | { type: "typed" }
  /** An arrow key on the empty prompt; `rowCount` is how many rows the menu draws now. */
  | { type: "arrow"; delta: 1 | -1; rowCount: number }
  /** A row was picked: by its digit, a click, or Enter on the highlight. `index` is its place in the menu. */
  | { type: "pick"; row: LauncherMenuRow; index?: number }
  /**
   * Claude's confirmed `start_dispatch` call: the person approved it in the conversation, so it files
   * at once. The wiring carries out the filing itself, inside the tool call, and reports `filed` or
   * `refused`; a chip or a filing already under way refuses it before this is raised.
   */
  | { type: "toolFiling"; task: TaskProposal }
  /**
   * `/mission-dispatch`, at any point in the session: the menu, or with `kind` that kind's menu chip.
   * `words` (with a kind) goes into the prompt as the description, for the person to send.
   */
  | { type: "summon"; kind?: TaskKind; words?: string; skipsLauncherFlag?: boolean }
  /** A field changed in the picker card. */
  | { type: "edit"; change: Partial<Pick<TaskProposal, "kind" | "repo" | "afterWork" | "when">> }
  | { type: "openPicker" }
  /** Esc: the picker closes first, then the chip (back to the menu, for a chip picked there). */
  | { type: "cancel"; draft?: string }
  /**
   * Enter on the chip. `words` is the description. `composer` is what the box held when it was sent, when
   * that differs from `words` (a collapsed paste is only expanded on submission): cleanup compares to it.
   */
  | { type: "submit"; words: string; composer?: string }
  /** The daemon has the draft and is confirming it; `line` says what it is doing now. */
  | { type: "progress"; line: string }
  /** The daemon filed the task; `line` is the receipt the person (and, for a tool filing, Claude) is told. */
  | { type: "filed"; line: string }
  /** The daemon refused; `line` is its sentence, shown as written. `draftId` is a draft it kept for the retry. */
  | { type: "refused"; line: string; draftId?: string }
  /** The Task details pane could not be placed; `line` says so on the chip. */
  | { type: "pickerFailed"; line: string }
  /** The session ended or swapped under the launcher. */
  | { type: "ended" };

export type LauncherEffect =
  /** Create (or, with `draftId`, update) and confirm the draft. */
  | { type: "file"; task: TaskProposal; words: string; draftId?: string }
  /** Drop a draft the daemon kept for a retry that will not come. Best effort; it expires anyway. */
  | { type: "dropDraft"; draftId: string }
  /** Put the words back in the prompt, after a refusal took them. */
  | { type: "fillPrompt"; text: string }
  /**
   * Empty the prompt of the description: at Enter, as a sent prompt empties, and again once the
   * filing settles, because a submission that reached `prompt.submit` (a collapsed paste) has its
   * text put back in the box after the hook answers. Only while the box still holds `text` (trimmed
   * alike), so nothing typed since is lost.
   */
  | { type: "clearPrompt"; text: string }
  /** Leave the receipt in the conversation: a dim line of its own that the model never reads. */
  | { type: "log"; text: string }
  | { type: "toast"; text: string };

export interface Step {
  state: LauncherState;
  effects: LauncherEffect[];
}

export const HIDDEN: LauncherState = { phase: "hidden" };
/** Said to Claude when a confirmed call arrives while the person is already shaping or filing a task. */
export const TOOL_BUSY = "The person is already choosing a Mission Control task above the prompt. Nothing was created. Tell them to finish or press Esc on it, then confirm again.";
export const EMPTY_DESCRIPTION_HINT = "Type what the task should do, then press Enter.";

/** The state a session starts in: the menu is awaited only on a fresh start. */
export function initialState(freshStart: boolean): LauncherState {
  return freshStart ? { phase: "waiting" } : HIDDEN;
}

const stay = (state: LauncherState): Step => ({ state, effects: [] });

const dropping = (draftId: string | undefined): LauncherEffect[] => (draftId === undefined ? [] : [{ type: "dropDraft", draftId }]);

/** What a chip and a filing carry over between them: the menu row to go back to and a kept draft. */
const carried = (from: number | undefined, draftId: string | undefined) => ({
  ...(from === undefined ? {} : { from }),
  ...(draftId === undefined ? {} : { draftId }),
});

/** A kind's chip from the menu: choices Esc brought back are kept, After work only for the same kind. */
function chipTask(kind: TaskKind, kept: TaskProposal | undefined): TaskProposal {
  if (!kept) return { kind, repo: null, afterWork: null, when: "now" };
  return kept.kind === kind ? kept : { ...kept, kind, afterWork: null };
}

export function step(state: LauncherState, event: LauncherEvent): Step {
  switch (event.type) {
    case "registered":
      if (state.phase !== "waiting") return stay(state);
      return stay(event.offered ? { phase: "menu", highlight: 0 } : HIDDEN);

    case "timedOut":
      // The wait is only for the daemon's answer: a menu already showing stays.
      return state.phase === "waiting" ? stay(HIDDEN) : stay(state);

    case "typed":
      return state.phase === "waiting" || state.phase === "menu" ? stay(HIDDEN) : stay(state);

    case "arrow": {
      if (state.phase !== "menu" || event.rowCount <= 0) return stay(state);
      const highlight = (state.highlight + event.delta + event.rowCount) % event.rowCount;
      // Only the highlight moves: the choices a chip left on the menu stay.
      return stay({ phase: "menu", highlight, ...(state.kept === undefined ? {} : { kept: state.kept }), ...(state.draft === undefined ? {} : { draft: state.draft }), ...(state.skipsLauncherFlag ? { skipsLauncherFlag: true } : {}) });
    }

    case "pick": {
      if (state.phase !== "menu") return stay(state);
      const row = event.row;
      if (row.id === "chat") return stay(HIDDEN);
      const task = chipTask(row.kind, state.kept);
      if (state.skipsLauncherFlag) task.skipsLauncherFlag = true;
      return stay({ phase: "chip", origin: "menu", task, picker: false, ...carried(event.index, undefined) });
    }

    case "toolFiling":
      // One task at a time: a chip or a filing in progress keeps the keyboard (the wiring refuses first).
      if (chipOwnsKeys(state)) return stay(state);
      return stay({ phase: "filing", origin: "tool", task: event.task, words: event.task.words ?? "" });

    case "summon": {
      // One task at a time: the wiring tells the person a chip or a filing already holds the keys.
      if (chipOwnsKeys(state)) return stay(state);
      if (event.kind === undefined) return stay({ phase: "menu", highlight: 0, ...(event.skipsLauncherFlag ? { skipsLauncherFlag: true } : {}) });
      const chip: LauncherState = { phase: "chip", origin: "menu", task: { kind: event.kind, repo: null, afterWork: null, when: "now", ...(event.skipsLauncherFlag ? { skipsLauncherFlag: true } : {}) }, picker: false };
      const words = event.words?.trim() ?? "";
      return { state: chip, effects: words === "" ? [] : [{ type: "fillPrompt", text: words }] };
    }

    case "edit": {
      if (state.phase !== "chip") return stay(state);
      const task = { ...state.task, ...event.change };
      // After work belongs to the kind: a different kind falls back to that kind's default.
      if (event.change.kind !== undefined && event.change.kind !== state.task.kind && event.change.afterWork === undefined) task.afterWork = null;
      return stay({ ...state, task, error: undefined });
    }

    case "openPicker":
      return state.phase === "chip" ? stay({ ...state, picker: true }) : stay(state);

    case "cancel":
      if (state.phase === "chip" && state.picker) return stay({ ...state, picker: false });
      // Back: a chip picked from the menu returns to it, on its row, with its choices kept.
      if (state.phase === "chip" && state.from !== undefined) return { state: { phase: "menu", highlight: state.from, kept: state.task, ...(event.draft ? { draft: event.draft } : {}), ...(state.task.skipsLauncherFlag ? { skipsLauncherFlag: true } : {}) }, effects: dropping(state.draftId) };
      if (state.phase === "chip") return { state: HIDDEN, effects: dropping(state.draftId) };
      if (state.phase === "menu") return stay(HIDDEN);
      return stay(state);

    case "submit": {
      if (state.phase !== "chip" || state.picker) return stay(state);
      const words = event.words.trim();
      if (words === "") return stay({ ...state, error: EMPTY_DESCRIPTION_HINT });
      const file: LauncherEffect = { type: "file", task: state.task, words, ...carried(undefined, state.draftId) };
      return {
        state: { phase: "filing", origin: state.origin, task: state.task, words, ...(event.composer === undefined ? {} : { composer: event.composer }), ...carried(state.from, state.draftId) },
        // The words came from the prompt, which empties now; a refusal puts them back.
        effects: [{ type: "clearPrompt", text: event.composer ?? words }, file],
      };
    }

    case "progress":
      return state.phase === "filing" ? stay({ ...state, progress: event.line }) : stay(state);

    case "filed":
      if (state.phase !== "filing") return stay(state);
      // Claude says a tool filing's receipt; a menu chip's stays in the conversation as a line.
      return {
        state: HIDDEN,
        effects: [
          ...(state.origin === "menu" ? [{ type: "clearPrompt" as const, text: state.composer ?? state.words }, { type: "log" as const, text: event.line }] : []),
          { type: "toast", text: event.line },
        ],
      };

    case "refused": {
      if (state.phase !== "filing") return stay(state);
      // Claude tells the person a tool filing's refusal, which the tool answers; a draft kept for a
      // retry on the chip has no chip to retry from, so it is dropped.
      if (state.origin === "tool") return { state: HIDDEN, effects: dropping(event.draftId) };
      // Back to the chip with the sentence. The words came from the prompt, which the submit
      // emptied, so they go back there.
      return {
        state: { phase: "chip", origin: "menu", task: state.task, picker: false, error: event.line, ...carried(state.from, event.draftId) },
        effects: [{ type: "fillPrompt", text: state.words }],
      };
    }

    case "pickerFailed":
      return state.phase === "chip" ? stay({ ...state, picker: false, error: event.line }) : stay(state);

    case "ended":
      if (state.phase === "chip") return { state: HIDDEN, effects: dropping(state.draftId) };
      return stay(HIDDEN);
  }
}

/** A key pressed at the prompt, as `ui.key` carries it. */
export interface PromptKey {
  key: string;
  ctrl?: true;
  shift?: true;
  meta?: true;
  /** What the key alone is bound to here (`chat:submit` for Enter). */
  action?: string;
}

/**
 * What the launcher does with a prompt key: the event to run (if any), and whether the key is taken
 * from the prompt. `whenPromptEmpty` keys belong to the menu only while the box is empty, which the
 * wiring checks before acting. `withPromptText`: the event is a `submit` whose words are the box's
 * text, which the wiring reads in, letting the key go on when `takesPromptText` refuses that text.
 * `null`: the launcher has no use for the key and it goes on.
 */
export interface KeyDecision {
  event: LauncherEvent | null;
  take: boolean;
  whenPromptEmpty?: true;
  withPromptText?: true;
}

/** How the prompt box shows a long paste: a reference it holds in place of the pasted text. */
const COLLAPSED_PASTE = /\[Pasted text #\d+/u;

/**
 * Whether Enter on a menu chip may take the box's text as the description. A collapsed paste is only
 * expanded on the way to `prompt.submit`, so that submission goes on to the hook there instead.
 */
export function takesPromptText(text: string): boolean {
  return !COLLAPSED_PASTE.test(text) && !isSlashCommand(text);
}

/** A line the engine runs as a slash command, which is never a task's description. */
export function isSlashCommand(text: string): boolean {
  return /^\s*\/\S/u.test(text);
}

/** How the prompt box shows an attached image: a reference only the engine can turn back into it. */
const IMAGE_CHIP = /\[Image #\d+\]/u;

/** Whether the box holds an attached image, which a task description (text only) cannot carry. */
export function hasImageChip(text: string): boolean {
  return IMAGE_CHIP.test(text);
}

/**
 * Whether the draft can be lifted out of the prompt box while Task details is open and written back
 * unchanged afterwards. Only plain text can: a collapsed paste or an attached image is a reference
 * the box holds, and writing the draft back would leave the reference's words without what it stood for.
 */
export function canParkPrompt(text: string): boolean {
  return text !== "" && takesPromptText(text) && !IMAGE_CHIP.test(text);
}

/**
 * Whether the box holds something Task details cannot take the keyboard over: the engine focuses a pane
 * only above an empty box, and a collapsed paste or an attached image cannot be lifted out and put back.
 */
export function pickerBlockedByDraft(text: string): boolean {
  return text !== "" && !canParkPrompt(text);
}

/** One character typed: a letter, a digit, a mark or a space. */
const PRINTABLE = /^.$/u;

export function decideKey(state: LauncherState, e: PromptKey, rows: readonly LauncherMenuRow[]): KeyDecision | null {
  const plain = !e.ctrl && !e.meta;
  if (!plain) return null;
  if (state.phase === "menu") {
    if (e.key === "up" || e.key === "down") return { event: { type: "arrow", delta: e.key === "down" ? 1 : -1, rowCount: rows.length }, take: true, whenPromptEmpty: true };
    if (e.key === "return") {
      const index = Math.min(state.highlight, rows.length - 1);
      const row = rows[index];
      return row ? { event: { type: "pick", row, index }, take: true, whenPromptEmpty: true } : null;
    }
    if (e.key === "escape") return { event: { type: "cancel" }, take: true };
    // The first character typed is Just chat; the key itself goes on into the box.
    if (PRINTABLE.test(e.key)) return { event: { type: "typed" }, take: false };
    return null;
  }
  if (state.phase === "waiting") return PRINTABLE.test(e.key) ? { event: { type: "typed" }, take: false } : null;
  if (state.phase === "filing") return e.key === "return" || e.key === "tab" ? { event: null, take: true } : null;
  if (state.phase !== "chip") return null;
  if (e.key === "tab" && !e.shift) return { event: { type: "openPicker" }, take: true };
  if (e.key === "escape") return { event: { type: "cancel" }, take: true };
  if (e.key !== "return" || e.shift || e.action !== "chat:submit") return null;
  // The chip's Enter takes the box's text before the engine submits it, so no prompt enters and
  // none is dropped (a dropped prompt reads as an error in the conversation).
  return { event: { type: "submit", words: "" }, take: true, withPromptText: true };
}

/** Whether the chip takes Enter, Tab and Esc from the prompt. */
export function chipOwnsKeys(state: LauncherState): state is Extract<LauncherState, { phase: "chip" | "filing" }> {
  return state.phase === "chip" || state.phase === "filing";
}

/** What `openPickerPane` does around the engine's pane, so the order is tested without the engine. */
export interface PickerPaneActions {
  /** Lifts the typed description out of the prompt box, so the pane can take the keyboard. */
  park: () => Promise<void>;
  /** Asks the engine to place the pane; a rejection is a refusal. */
  open: () => Promise<{ isPlaced: boolean }>;
  /** Puts the lifted description back. */
  unpark: () => Promise<void>;
  /** Tells the chip the pane could not open. */
  fail: () => Promise<void>;
  /** The cause of a rejection, for the debug log. */
  log: (cause: string) => void;
}

/**
 * Opens Task details. A pane the engine rejects or will not place is a failure, not a dismissal: the
 * description goes back in the prompt first, then the chip says so. Returns whether the pane is open.
 */
export async function openPickerPane(actions: PickerPaneActions): Promise<boolean> {
  await actions.park();
  const opened = await actions.open().catch((error: unknown) => {
    actions.log(error instanceof Error ? error.message : String(error));
    return { isPlaced: false };
  });
  if (opened.isPlaced) return true;
  await actions.unpark();
  await actions.fail();
  return false;
}
