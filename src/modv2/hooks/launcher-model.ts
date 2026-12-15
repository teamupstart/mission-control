import type { ChipSlot } from "@shared/headless-shortcuts.ts";
import type { DispatchIntent } from "@shared/home-dispatch.ts";
import { LAUNCHER_AGENTS } from "@shared/launcher-choices.ts";
import { launcherMenuRows, type LauncherMenuRow } from "@shared/launcher-menu.ts";
import { LAUNCHER_BACKLOG_KEY, PROMPT_EMPTY_LINE, savingLine, startingLine } from "@shared/launcher-wording.ts";
import type { AgentType, TaskKind } from "@shared/types.ts";
import { DEFAULT_MODEL_VALUE, SLOT_ORDER, cycledValue, cyclableSlots, type SlotView } from "./launcher-slots.ts";
import { advance, landingStep, openFlow, repoChosen, type StepEvent, type StepFlow, type StepId } from "./launcher-steps.ts";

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
  /** The agent to run on; absent or `null` follows the kind's own, which the chip shows as the first choice. */
  agent?: AgentType | null;
  /** A model of that agent; absent or `null` is the agent's default. */
  model?: string | null;
  /** Claude's short title for the chip and the receipt (tool only). */
  title?: string;
  /** The person's words, unchanged (tool only; from the menu the prompt supplies them). */
  words?: string;
  /** What Claude added from the conversation, kept apart from the words (tool only). */
  context?: string;
  /**
   * Opened by `/mission-control-dispatch`, which is behind Headless mode alone: filing skips the
   * Headless mode check as opening did. Rides on the task through the menu, the chip, filing and a
   * refusal, so it lives and dies with this launcher and no entry point has to clear it.
   */
  skipsLauncherFlag?: boolean;
}

/** Where the chip's keyboard focus is when it is not in the prompt: a choice slot, or the More button. */
export type ChipFocus = ChipSlot | "more";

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
  | { phase: "menu"; highlight: number; kept?: TaskProposal; keptFlow?: StepFlow; draft?: string; skipsLauncherFlag?: boolean }
  /**
   * The step launcher after a kind was picked: After work, Model and Effort, Repo, then the Prompt (the
   * prompt box itself). `flow` holds the choices, so Esc back keeps them. The menu's Task type is step 1.
   */
  | { phase: "steps"; flow: StepFlow }
  /**
   * The task is being created. `words` is the prompt sent; `progress` is the one line that updates in
   * place. A refusal returns to `steps` on the step it concerns, with the words back in the box.
   */
  | { phase: "running"; flow: StepFlow; words: string; when: DispatchIntent; composer?: string; progress: string }
  /**
   * The task chip, with the picker card open or not. `error` is the last refusal, shown on the chip.
   * `from` is the menu row the chip was picked from: Esc goes back to it, as v1's Back does. `draftId`
   * is a draft the daemon kept after refusing it for its repository, so the retry updates it in place.
   * `focus` is the slot the arrows change (absent: the keyboard is in the prompt). `modelList` is the
   * highlighted row of the Model slot's list while it is open. `pickerOn` is the field Task details
   * opens on: the repository, after the daemon refused for it.
   */
  | { phase: "chip"; origin: "menu"; task: TaskProposal; picker: boolean; error?: string; from?: number; draftId?: string; focus?: ChipFocus; modelList?: number; pickerOn?: "repo" }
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
  /** A field changed: in a chip slot, by an arrow or a chord, or in the Task details pane. */
  | { type: "edit"; change: Partial<Pick<TaskProposal, "kind" | "repo" | "afterWork" | "when" | "agent" | "model">> }
  /** The keyboard moves to a slot (or More), or back to the prompt. */
  | { type: "focus"; target: ChipFocus | "prompt" }
  /** The Model slot's list opens on `highlight`, moves by `delta` over `count` rows, or closes. */
  | { type: "modelList"; action: "open"; highlight: number }
  | { type: "modelList"; action: "move"; delta: 1 | -1; count: number }
  | { type: "modelList"; action: "close" }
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
  /**
   * The daemon refused; `line` is its sentence, shown as written. `draftId` is a draft it kept for the
   * retry. `repo` says the refusal is about the repository, which opens Task details on it.
   */
  | { type: "refused"; line: string; draftId?: string; repo?: true; step?: StepId }
  /** The Task details pane could not be placed; `line` says so on the chip. */
  | { type: "pickerFailed"; line: string }
  /** A key or a daemon answer for the step launcher; `draft` is the box's text, which Esc past the first step leaves in place. */
  | { type: "flow"; event: StepEvent; draft?: string }
  /**
   * Enter (now) or the backlog key (backlog) on the Prompt step. `words` is the box's text and `composer` what
   * the box held when it differs (a collapsed paste).
   */
  | { type: "submitSteps"; when: DispatchIntent; words: string; composer?: string }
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
  /** Create the task from the choices on screen (`runRequest`), and report `filed` or `refused`. */
  | { type: "run"; flow: StepFlow; words: string; when: DispatchIntent }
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
      return stay({ phase: "menu", highlight, ...(state.kept === undefined ? {} : { kept: state.kept }), ...(state.keptFlow === undefined ? {} : { keptFlow: state.keptFlow }), ...(state.draft === undefined ? {} : { draft: state.draft }), ...(state.skipsLauncherFlag ? { skipsLauncherFlag: true } : {}) });
    }

    case "pick": {
      if (state.phase !== "menu") return stay(state);
      const row = event.row;
      if (row.id === "chat") return stay(HIDDEN);
      return stay({ phase: "steps", flow: openFlow(row.kind, { ...(event.index === undefined ? {} : { from: event.index }), ...(state.skipsLauncherFlag ? { skipsLauncherFlag: true } : {}), ...(state.keptFlow === undefined ? {} : { kept: state.keptFlow }) }) });
    }

    case "toolFiling":
      // One task at a time: a chip or a filing in progress keeps the keyboard (the wiring refuses first).
      if (chipOwnsKeys(state)) return stay(state);
      return stay({ phase: "filing", origin: "tool", task: event.task, words: event.task.words ?? "" });

    case "summon": {
      // One task at a time: the wiring tells the person a chip or a filing already holds the keys.
      if (chipOwnsKeys(state)) return stay(state);
      if (event.kind === undefined) return stay({ phase: "menu", highlight: 0, ...(event.skipsLauncherFlag ? { skipsLauncherFlag: true } : {}) });
      // The kind is chosen: the launcher opens at After work, and Esc goes back to Task type on the kind's row.
      const row = launcherMenuRows().findIndex((r) => r.id === "kind" && r.kind === event.kind);
      const opened: LauncherState = { phase: "steps", flow: openFlow(event.kind, { ...(row < 0 ? {} : { from: row }), ...(event.skipsLauncherFlag ? { skipsLauncherFlag: true } : {}) }) };
      const words = event.words?.trim() ?? "";
      return { state: opened, effects: words === "" ? [] : [{ type: "fillPrompt", text: words }] };
    }

    case "edit": {
      if (state.phase !== "chip") return stay(state);
      const task = { ...state.task, ...event.change };
      // After work belongs to the kind: a different kind falls back to that kind's default.
      if (event.change.kind !== undefined && event.change.kind !== state.task.kind && event.change.afterWork === undefined) task.afterWork = null;
      // A model belongs to its agent: a different agent starts again from Default. A different kind keeps both.
      if (event.change.agent !== undefined && event.change.agent !== state.task.agent && event.change.model === undefined) task.model = null;
      const { modelList: _closed, ...rest } = state;
      return stay({ ...rest, task, error: undefined });
    }

    case "focus": {
      if (state.phase !== "chip" || state.picker) return stay(state);
      const { focus: _was, modelList: _list, ...rest } = state;
      return stay(event.target === "prompt" ? rest : { ...rest, focus: event.target });
    }

    case "modelList": {
      if (state.phase !== "chip" || state.picker) return stay(state);
      if (event.action === "close") {
        const { modelList: _closed, ...rest } = state;
        return stay(rest);
      }
      if (event.action === "open") return stay({ ...state, focus: "model", modelList: event.highlight });
      if (state.modelList === undefined || event.count <= 0) return stay(state);
      return stay({ ...state, modelList: (state.modelList + event.delta + event.count) % event.count });
    }

    case "openPicker": {
      if (state.phase !== "chip") return stay(state);
      // Focus leaves the Model list for More: a list left open would keep promising Enter picks from it.
      const { modelList: _closed, ...rest } = state;
      return stay({ ...rest, picker: true, focus: "more" });
    }

    case "cancel":
      if (state.phase === "chip" && state.picker) {
        const { pickerOn: _on, ...rest } = state;
        return stay({ ...rest, picker: false });
      }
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
      const progress = event.when === "now" ? startingLine(state.flow.kind, repo.name) : savingLine(state.flow.kind, repo.name);
      return {
        state: { phase: "running", flow: state.flow, words, when: event.when, progress, ...(event.composer === undefined ? {} : { composer: event.composer }) },
        // The words came from the prompt, which empties now; a refusal puts them back.
        effects: [{ type: "clearPrompt", text: event.composer ?? words }, { type: "run", flow: state.flow, words, when: event.when }],
      };
    }

    case "progress":
      if (state.phase === "running") return stay({ ...state, progress: event.line });
      return state.phase === "filing" ? stay({ ...state, progress: event.line }) : stay(state);

    case "filed":
      if (state.phase === "running") {
        return { state: HIDDEN, effects: [{ type: "clearPrompt", text: state.composer ?? state.words }, { type: "log", text: event.line }, { type: "toast", text: event.line }] };
      }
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
      if (state.phase === "running") {
        // The daemon's sentence, on the step it concerns, with the prompt text back in the box.
        const at = event.step === undefined ? "prompt" : landingStep(state.flow, event.step);
        return { state: { phase: "steps", flow: { ...state.flow, at, filter: "", error: event.line } }, effects: [{ type: "fillPrompt", text: state.words }] };
      }
      if (state.phase !== "filing") return stay(state);
      // Claude tells the person a tool filing's refusal, which the tool answers; a draft kept for a
      // retry on the chip has no chip to retry from, so it is dropped.
      if (state.origin === "tool") return { state: HIDDEN, effects: dropping(event.draftId) };
      // Back to the chip with the sentence. The words came from the prompt, which the submit
      // emptied, so they go back there.
      // A refusal about the repository goes straight to it: Task details opens on Repo.
      return {
        state: { phase: "chip", origin: "menu", task: state.task, picker: event.repo === true, error: event.line, ...(event.repo === true ? { pickerOn: "repo" as const, focus: "more" as const } : {}), ...carried(state.from, event.draftId) },
        effects: [{ type: "fillPrompt", text: state.words }],
      };
    }

    case "pickerFailed": {
      if (state.phase !== "chip") return stay(state);
      const { pickerOn: _on, ...rest } = state;
      return stay({ ...rest, picker: false, error: event.line });
    }

    case "ended":
      if (state.phase === "steps" || state.phase === "running") return stay(HIDDEN);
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

/** What each choice slot offers, so a key can skip a slot with one choice and cycle the others. */
export type ChipChoices = Record<ChipSlot, SlotView>;

/** The three slots with one choice each, which Tab skips: what a chip holds before the daemon has said. */
export const NO_CHOICES: ChipChoices = {
  agent: { slot: "agent", label: "Agent", choices: [], current: null, shown: "", position: null, cycles: false, reason: null },
  model: { slot: "model", label: "Model", choices: [], current: null, shown: "", position: null, cycles: false, reason: null },
  afterWork: { slot: "afterWork", label: "After work", choices: [], current: null, shown: "", position: null, cycles: false, reason: null },
};

/**
 * The edit for choosing `kind` in Task details. It keeps the Agent and Model on show: an untouched
 * Agent would otherwise follow the new kind's own agent once its options load, and Enter would file on
 * one nobody chose. Only an agent the chip offers is pinned; the kind's own (Pi) stays the kind's.
 */
export function kindEdit(task: TaskProposal, kind: TaskKind, shownAgent: AgentType | null | undefined): Extract<LauncherEvent, { type: "edit" }>["change"] {
  const keeps = kind !== task.kind && task.agent == null && shownAgent && (LAUNCHER_AGENTS as readonly string[]).includes(shownAgent);
  return keeps ? { kind, agent: shownAgent, model: task.model ?? null } : { kind };
}

/** The edit that makes `value` the standing choice of a slot; `shownAgent` is the agent the chip shows now. */
export function slotEdit(slot: ChipSlot, value: string, shownAgent: AgentType | null = null): LauncherEvent {
  switch (slot) {
    case "agent":
      return { type: "edit", change: { agent: value as AgentType } };
    case "model":
      // A model belongs to the agent whose catalog it was picked from: that agent is pinned with it, so a
      // later kind change cannot move the model onto a different agent than the chip showed.
      return { type: "edit", change: { model: value === DEFAULT_MODEL_VALUE ? null : value, ...(value !== DEFAULT_MODEL_VALUE && shownAgent ? { agent: shownAgent } : {}) } };
    case "afterWork":
      return { type: "edit", change: { afterWork: value } };
  }
}

/** The stop Tab goes to from `from` (absent: the prompt): the next slot with a choice, then More, then the prompt. */
function tabStop(from: ChipFocus | undefined, choices: ChipChoices): ChipFocus | "prompt" {
  const stops: Array<ChipFocus | "prompt"> = ["prompt", ...cyclableSlots(choices), "more"];
  const at = stops.indexOf(from ?? "prompt");
  // A slot that stopped cycling under the focus (the daemon answered meanwhile) goes on from its place in the order.
  if (at === -1) return stops.find((stop) => stop !== "prompt" && SLOT_ORDER.indexOf(stop as ChipSlot) > SLOT_ORDER.indexOf(from as ChipSlot)) ?? "more";
  return stops[(at + 1) % stops.length]!;
}

/** Keys that hand the keyboard back to the prompt and go on into it: a character, or the edits to one. */
const returnsToPrompt = (key: string): boolean => PRINTABLE.test(key) || key === "backspace" || key === "delete";

/**
 * The step launcher's keys. Up and down move the highlighted row, left and right the Effort level, Enter
 * accepts the step, Tab jumps to the Prompt and Esc goes back one step. On Repo a typed character filters
 * the list. On the Prompt Enter starts the task and the backlog key saves it; every other key goes on
 * into the prompt box, which is the input. The box is never touched by these keys: Esc keeps what was typed.
 */
function decideStepKey(flow: StepFlow, e: PromptKey): KeyDecision | null {
  const back: KeyDecision = { event: { type: "flow", event: { type: "back" } }, take: true };
  if (flow.at === "prompt") {
    if (e.ctrl && !e.meta && !e.shift && e.key === LAUNCHER_BACKLOG_KEY.key) return { event: { type: "submitSteps", when: "backlog", words: "" }, take: true, withPromptText: true };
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
  if (flow.at === "repo") {
    if (e.key === "backspace" || e.key === "delete") return step({ type: "backspace" });
    if (e.key === "space") return step({ type: "type", text: " " });
    if (PRINTABLE.test(e.key)) return step({ type: "type", text: e.key });
  }
  // Characters typed on a list step are not the prompt's yet: the Prompt step takes the typing.
  return PRINTABLE.test(e.key) ? { event: null, take: true } : null;
}

export function decideKey(state: LauncherState, e: PromptKey, rows: readonly LauncherMenuRow[], choices: ChipChoices = NO_CHOICES): KeyDecision | null {
  if (state.phase === "steps") return decideStepKey(state.flow, e);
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
  if (state.phase === "filing" || state.phase === "running") return e.key === "return" || e.key === "tab" ? { event: null, take: true } : null;
  if (state.phase !== "chip") return null;
  const submit: KeyDecision = { event: { type: "submit", words: "" }, take: true, withPromptText: true };
  const focus = state.focus;
  if (focus === undefined) {
    if (e.key === "tab" && !e.shift) return { event: { type: "focus", target: tabStop(undefined, choices) }, take: true };
    if (e.key === "escape") return { event: { type: "cancel" }, take: true };
    if (e.key !== "return" || e.shift || e.action !== "chat:submit") return null;
    // The chip's Enter takes the box's text before the engine submits it, so no prompt enters and
    // none is dropped (a dropped prompt reads as an error in the conversation).
    return submit;
  }
  // The keyboard is on a slot: the prompt keeps its text and its cursor, and gets them back on Esc or a keystroke.
  if (e.key === "escape") return state.modelList !== undefined ? { event: { type: "modelList", action: "close" }, take: true } : { event: { type: "focus", target: "prompt" }, take: true };
  if (e.key === "tab" && !e.shift) return { event: { type: "focus", target: tabStop(focus, choices) }, take: true };
  if (focus === "model" && state.modelList !== undefined) {
    const count = choices.model.choices.length;
    if (e.key === "up" || e.key === "down") return { event: { type: "modelList", action: "move", delta: e.key === "down" ? 1 : -1, count }, take: true };
    // Shift+Enter is the prompt's newline: it goes on into the box, as a typed character does, and picks nothing.
    if (e.key === "return" && e.shift) return { event: { type: "focus", target: "prompt" }, take: false };
    if (e.key === "return") {
      const picked = choices.model.choices[state.modelList];
      return picked ? { event: slotEdit("model", picked.value, choices.agent.current as AgentType | null), take: true } : { event: { type: "modelList", action: "close" }, take: true };
    }
    if (returnsToPrompt(e.key)) return { event: { type: "focus", target: "prompt" }, take: false };
    return { event: null, take: true };
  }
  if (focus === "more") {
    if (e.key === "right" || e.key === "down") return { event: { type: "openPicker" }, take: true };
  } else {
    const view = choices[focus];
    if ((e.key === "left" || e.key === "right") && view.cycles) {
      const next = cycledValue(view, e.key === "right" ? 1 : -1);
      return next === null ? { event: null, take: true } : { event: slotEdit(focus, next, choices.agent.current as AgentType | null), take: true };
    }
    // Enter or Down on the Model slot opens its list, at the standing choice.
    if (focus === "model" && view.cycles && (e.key === "return" || e.key === "down") && !e.shift) {
      const at = Math.max(0, view.choices.findIndex((choice) => choice.value === view.current));
      return { event: { type: "modelList", action: "open", highlight: at }, take: true };
    }
  }
  // A Model slot with no list to open (its choices are still loading) takes Enter and does nothing: letting
  // it through would file the task from a slot that promised a list.
  if (focus === "model" && !choices.model.cycles && e.key === "return" && !e.shift) return { event: null, take: true };
  if (returnsToPrompt(e.key)) return { event: { type: "focus", target: "prompt" }, take: false };
  // Enter files the task from any focus: the slot's own keys above are the only ones that take it.
  if (e.key === "return" && !e.shift && e.action === "chat:submit") return submit;
  return null;
}

/** Whether a task being shaped or created holds the keys: the step launcher, or the chip's filing. */
export function chipOwnsKeys(state: LauncherState): boolean {
  return state.phase === "chip" || state.phase === "filing" || state.phase === "steps" || state.phase === "running";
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
