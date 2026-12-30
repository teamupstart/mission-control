import type { DispatchIntent } from "@shared/home-dispatch.ts";
import { launcherMenuRows, type LauncherMenuRow } from "@shared/launcher-menu.ts";
import { CHECKING_TRUST_LINE, LAUNCHER_BACKLOG_KEY, PROMPT_EMPTY_LINE, savingLine, startingLine, type BacklogKey } from "@shared/launcher-wording.ts";
import type { TaskKind } from "@shared/types.ts";
import { advance, landingStep, openFlow, repoChosen, type StepEvent, type StepFlow, type StepId } from "./launcher-steps.ts";

/**
 * The launcher's state machine: the first menu and the step launcher, as plain data. Pure: no engine,
 * no daemon, no clock. `step` takes a state and an event and returns the next state with the effects
 * the wiring (`launcher.ts`) must carry out, so every rule is tested here without either.
 *
 * A menu row or `/mission-control-dispatch {kind}` opens the steps, and the prompt is the description. `/mission-control-dispatch`
 * alone opens the menu at any point in the session. Free text only ever becomes the description; every
 * other field is picked.
 */

/**
 * The one question Enter may ask: After work needs Live delivery and it is off. `highlight` 0 turns it
 * on and continues, 1 goes back to After work; it opens on 1, so only a deliberate move and Enter turn it on.
 */
export interface LiveAsk {
  highlight: 0 | 1;
}

export type LauncherState =
  /** Nothing drawn: not a fresh start, the moment passed, or the work is done. */
  | { phase: "hidden" }
  /** A fresh start whose registration has not answered yet. */
  | { phase: "waiting" }
  /**
   * The first menu. `highlight` is the row Enter picks, from 0. `keptFlow` holds the choices the steps
   * had when Esc came back here from them, so picking a kind again keeps them. `draft` is the
   * description the box still holds: it stays there, and the menu's keys work over it.
   */
  | { phase: "menu"; highlight: number; keptFlow?: StepFlow; draft?: string; skipsLauncherFlag?: boolean }
  /**
   * The step launcher after a kind was picked: After work, Model and Effort, Repo, then the Prompt (the
   * prompt box itself). `flow` holds the choices, so Esc back keeps them. The menu's Task type is step 1.
   */
  | { phase: "steps"; flow: StepFlow }
  /**
   * The task is being created. `words` is the prompt sent; `progress` is the one line that updates in
   * place. A refusal returns to `steps` on the step it concerns, with the words back in the box.
   */
  | { phase: "running"; flow: StepFlow; words: string; when: DispatchIntent; composer?: string; progress: string; liveAsk?: LiveAsk };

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
   * `/mission-control-dispatch`, at any point in the session: the menu, or with `kind` that kind's steps.
   * `words` (with a kind) goes into the prompt as the description, for the person to send.
   */
  | { type: "summon"; kind?: TaskKind; words?: string; skipsLauncherFlag?: boolean }
  /** Esc on the menu: plain chat. */
  | { type: "cancel" }
  /** The daemon is working on the task; `line` says what it is doing now. */
  | { type: "progress"; line: string }
  /** The daemon created the task; `line` is the receipt shown to the person. */
  | { type: "filed"; line: string }
  /**
   * The daemon refused; `line` is its sentence, shown as written. `step` is the step it concerns.
   */
  | { type: "refused"; line: string; step?: StepId; /** Land on `step` even when it is skipped for a single choice: the line is about that choice (Live delivery that would not turn on). */ pinned?: true }
  /** A key or a daemon answer for the step launcher; `draft` is the box's text, which Esc past the first step leaves in place. */
  | { type: "flow"; event: StepEvent; draft?: string }
  /**
   * Enter (now) or the backlog key (backlog) on the Prompt step. `words` is the box's text and `composer` what
   * the box held when it differs (a collapsed paste).
   */
  | { type: "submitSteps"; when: DispatchIntent; words: string; composer?: string }
  /** The trust check passed and After work needs Live delivery, which is off: ask once. */
  | { type: "askLive" }
  /** Up or down on the Live delivery question. */
  | { type: "liveMove" }
  /** Enter (the highlighted answer) or Esc (no) on the Live delivery question. */
  | { type: "liveAnswer"; yes: boolean }
  /** The session ended or swapped under the launcher. */
  | { type: "ended" };

export type LauncherEffect =
  /** Put the words back in the prompt, after a refusal took them. */
  | { type: "fillPrompt"; text: string }
  /**
   * Empty the prompt of the description: at Enter, as a sent prompt empties, and again once the
   * filing settles, because a submission that reached `prompt.submit` (a collapsed paste) has its
   * text put back in the box after the hook answers. Only while the box still holds `text` (trimmed
   * alike), so nothing typed since is lost.
   */
  | { type: "clearPrompt"; text: string }
  /** Create the task from the choices on screen (`runRequest`), and report `filed` or `refused`. */
  | { type: "run"; flow: StepFlow; words: string; when: DispatchIntent; /** After a yes: the repository is already checked, so turn Live delivery on and go on. */ resume?: "live" }
  /** Leave the receipt in the conversation: a dim line of its own that the model never reads. */
  | { type: "log"; text: string }
  | { type: "toast"; text: string };

export interface Step {
  state: LauncherState;
  effects: LauncherEffect[];
}

export const HIDDEN: LauncherState = { phase: "hidden" };
export const EMPTY_DESCRIPTION_HINT = "Type what the task should do, then press Enter.";

/** The state a session starts in: the menu is awaited only on a fresh start. */
export function initialState(freshStart: boolean): LauncherState {
  return freshStart ? { phase: "waiting" } : HIDDEN;
}

const stay = (state: LauncherState): Step => ({ state, effects: [] });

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
      // Only the highlight moves: the choices the steps left on the menu stay.
      return stay({ phase: "menu", highlight, ...(state.keptFlow === undefined ? {} : { keptFlow: state.keptFlow }), ...(state.draft === undefined ? {} : { draft: state.draft }), ...(state.skipsLauncherFlag ? { skipsLauncherFlag: true } : {}) });
    }

    case "pick": {
      if (state.phase !== "menu") return stay(state);
      const row = event.row;
      if (row.id === "chat") return stay(HIDDEN);
      return stay({ phase: "steps", flow: openFlow(row.kind, { ...(event.index === undefined ? {} : { from: event.index }), ...(state.skipsLauncherFlag ? { skipsLauncherFlag: true } : {}), ...(state.keptFlow === undefined ? {} : { kept: state.keptFlow }) }) });
    }

    case "summon": {
      // One task at a time: the wiring tells the person the steps or a start already hold the keys.
      if (chipOwnsKeys(state)) return stay(state);
      if (event.kind === undefined) return stay({ phase: "menu", highlight: 0, ...(event.skipsLauncherFlag ? { skipsLauncherFlag: true } : {}) });
      // The kind is chosen: the launcher opens at After work, and Esc goes back to Task type on the kind's row.
      const row = launcherMenuRows().findIndex((r) => r.id === "kind" && r.kind === event.kind);
      const opened: LauncherState = { phase: "steps", flow: openFlow(event.kind, { ...(row < 0 ? {} : { from: row }), ...(event.skipsLauncherFlag ? { skipsLauncherFlag: true } : {}) }) };
      const words = event.words?.trim() ?? "";
      return { state: opened, effects: words === "" ? [] : [{ type: "fillPrompt", text: words }] };
    }

    case "cancel":
      return state.phase === "menu" ? stay(HIDDEN) : stay(state);

    case "flow": {
      if (state.phase !== "steps") return stay(state);
      const next = advance(state.flow, event.event);
      if (next.exit === "menu") {
        // Back to Task type on the row it was picked from, the choices kept; the box keeps its text.
        const row = state.flow.from ?? Math.max(0, launcherMenuRows().findIndex((r) => r.id === "kind" && r.kind === state.flow.kind));
        return stay({ phase: "menu", highlight: row, keptFlow: next.flow, ...(event.draft ? { draft: event.draft } : {}), ...(state.flow.skipsLauncherFlag ? { skipsLauncherFlag: true } : {}) });
      }
      return stay({ phase: "steps", flow: next.flow });
    }

    case "submitSteps": {
      if (state.phase !== "steps" || state.flow.at !== "prompt") return stay(state);
      const words = event.words.trim();
      if (words === "") return stay({ phase: "steps", flow: { ...state.flow, error: PROMPT_EMPTY_LINE } });
      const repo = repoChosen(state.flow);
      if (repo === null) return stay(state);
      return {
        state: { phase: "running", flow: state.flow, words, when: event.when, progress: CHECKING_TRUST_LINE, ...(event.composer === undefined ? {} : { composer: event.composer }) },
        // The words came from the prompt, which empties now; a refusal puts them back.
        effects: [{ type: "clearPrompt", text: event.composer ?? words }, { type: "run", flow: state.flow, words, when: event.when }],
      };
    }

    case "askLive":
      if (state.phase !== "running") return stay(state);
      return stay({ ...state, liveAsk: { highlight: 1 } });

    case "liveMove":
      if (state.phase !== "running" || state.liveAsk === undefined) return stay(state);
      return stay({ ...state, liveAsk: { highlight: state.liveAsk.highlight === 0 ? 1 : 0 } });

    case "liveAnswer": {
      if (state.phase !== "running" || state.liveAsk === undefined) return stay(state);
      const { liveAsk: _asked, ...rest } = state;
      if (!event.yes) {
        // Going back never turns it on: the person is on After work, the words back in the box.
        // After work shows even when it has one choice, so the control goes where its label says.
        return { state: { phase: "steps", flow: { ...state.flow, at: "afterWork", filter: "" } }, effects: [{ type: "fillPrompt", text: state.words }] };
      }
      const repo = repoChosen(state.flow);
      const progress = state.when === "now" ? startingLine(state.flow.kind, repo?.name ?? "") : savingLine(state.flow.kind, repo?.name ?? "");
      return {
        state: { ...rest, progress },
        effects: [{ type: "run", flow: state.flow, words: state.words, when: state.when, resume: "live" }],
      };
    }

    case "progress":
      return state.phase === "running" ? stay({ ...state, progress: event.line }) : stay(state);

    case "filed":
      if (state.phase === "running") {
        return { state: HIDDEN, effects: [{ type: "clearPrompt", text: state.composer ?? state.words }, { type: "log", text: event.line }, { type: "toast", text: event.line }] };
      }
      return stay(state);

    case "refused": {
      if (state.phase === "running") {
        // The daemon's sentence, on the step it concerns, with the prompt text back in the box.
        const at = event.step === undefined ? "prompt" : event.pinned ? event.step : landingStep(state.flow, event.step);
        return { state: { phase: "steps", flow: { ...state.flow, at, filter: "", error: event.line } }, effects: [{ type: "fillPrompt", text: state.words }] };
      }
      return stay(state);
    }

    case "ended":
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
 * Whether Enter on the menu may take the box's text as the description. A collapsed paste is only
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

/** One character typed: a letter, a digit, a mark or a space. */
const PRINTABLE = /^.$/u;

/**
 * The step launcher's keys. Up and down move the highlighted row, left and right the Effort level, Enter
 * accepts the step, Tab jumps to the Prompt and Esc goes back one step. On Repo a typed character filters
 * the list. On the Prompt Enter starts the task and the backlog key saves it; every other key goes on
 * into the prompt box, which is the input. The box is never touched by these keys: Esc keeps what was typed.
 */
function decideStepKey(flow: StepFlow, e: PromptKey, backlog: BacklogKey): KeyDecision | null {
  const back: KeyDecision = { event: { type: "flow", event: { type: "back" } }, take: true };
  if (flow.at === "prompt") {
    if (e.ctrl && !e.meta && !e.shift && e.key === backlog?.key) return { event: { type: "submitSteps", when: "backlog", words: "" }, take: true, withPromptText: true };
    if (e.ctrl || e.meta) return null;
    if (e.key === "escape") return back;
    if (e.key === "return" && !e.shift && e.action === "chat:submit") return { event: { type: "submitSteps", when: "now", words: "" }, take: true, withPromptText: true };
    return null;
  }
  if (e.ctrl || e.meta) return null;
  const step = (event: StepEvent): KeyDecision => ({ event: { type: "flow", event }, take: true });
  if (e.key === "escape") return back;
  if (flow.at === "loading") return e.key === "return" || e.key === "tab" ? { event: null, take: true } : null;
  if (e.key === "tab" && !e.shift) return step({ type: "jump" });
  if (e.key === "return" && !e.shift) return step({ type: "accept" });
  if (e.key === "up" || e.key === "down") return step({ type: "move", delta: e.key === "down" ? 1 : -1 });
  if (flow.at === "model" && (e.key === "left" || e.key === "right")) return step({ type: "effort", delta: e.key === "right" ? 1 : -1 });
  if (flow.at === "repo" || flow.at === "workStream") {
    if (e.key === "backspace" || e.key === "delete") return step({ type: "backspace" });
    if (e.key === "space") return step({ type: "type", text: " " });
    if (PRINTABLE.test(e.key)) return step({ type: "type", text: e.key });
  }
  // Characters typed on a list step are not the prompt's yet: the Prompt step takes the typing.
  return PRINTABLE.test(e.key) ? { event: null, take: true } : null;
}

export function decideKey(state: LauncherState, e: PromptKey, rows: readonly LauncherMenuRow[], backlog: BacklogKey = LAUNCHER_BACKLOG_KEY): KeyDecision | null {
  if (state.phase === "steps") return decideStepKey(state.flow, e, backlog);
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
  if (state.phase === "running" && state.liveAsk !== undefined) {
    if (e.key === "up" || e.key === "down") return { event: { type: "liveMove" }, take: true };
    if (e.key === "escape") return { event: { type: "liveAnswer", yes: false }, take: true };
    if (e.key === "return" || e.key === "tab") return e.key === "return" ? { event: { type: "liveAnswer", yes: state.liveAsk.highlight === 0 }, take: true } : { event: null, take: true };
    return null;
  }
  if (state.phase === "running") return e.key === "return" || e.key === "tab" ? { event: null, take: true } : null;
  return null;
}

/** Whether a task being shaped or created holds the keys: the step launcher, or the start under way. */
export function chipOwnsKeys(state: LauncherState): boolean {
  return state.phase === "steps" || state.phase === "running";
}
