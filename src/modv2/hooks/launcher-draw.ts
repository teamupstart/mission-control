import { HEADLESS_SHORTCUTS, keycap, type ChipSlot } from "@shared/headless-shortcuts.ts";
import { launcherKindLabel, type LauncherMenuRow } from "@shared/launcher-menu.ts";
import type { TaskKind } from "@shared/types.ts";
import type { ChipFocus, LauncherState, TaskProposal } from "./launcher-model.ts";
import type { ChipFacts, PickOption } from "./launcher-routes.ts";
import { SLOT_ORDER, slotViews, type SlotView } from "./launcher-slots.ts";

/**
 * The launcher's three trees: the first menu and the task chip (drawn in the band under the
 * banner) and the picker card (a small pane above the prompt, so it can take the keys). Pure: the
 * elements and the callbacks come in, so the markup is tested with a recorder. Every colour is a
 * theme key, and a glyph or a word carries each meaning too.
 */

type Element = (props: Record<string, unknown>) => unknown;
export interface LauncherElements {
  Box: Element;
  Text: Element;
  Button: Element;
  Select: Element;
  Input: Element;
  /** Absent on a surface without surface modules: the working glyph is then drawn still. */
  Client?: Element;
}

export const MENU_TITLE = "Mission Control · What's next?";
export const MENU_HINT = "↑↓ choose · ⏎ select · or just start typing";
/**
 * The chip's key hint. Esc goes back to the menu when the chip was picked from it, and cancels otherwise.
 * From the prompt it names Tab, which walks the slots; on a slot it names the arrows. `chords` is the
 * chord line (with Headless mode on), which the prompt's hint ends with.
 */
export function chipKeys(when: "now" | "backlog", fromMenu: boolean, focus?: ChipFocus, listOpen = false, chords: string | null = null): string {
  const enter = when === "backlog" ? "⏎ save to backlog" : "⏎ start now";
  const leave = fromMenu ? "esc back" : "esc cancel";
  if (listOpen) return ["↑↓ choose", "⏎ pick", "esc close"].join(" · ");
  if (focus === "more") return ["→ open details", "⇥ next", enter, "esc to prompt"].join(" · ");
  if (focus === "model") return ["←→ change", "⏎ list", "⇥ next", "esc to prompt"].join(" · ");
  if (focus !== undefined) return ["←→ change", "⇥ next", enter, "esc to prompt"].join(" · ");
  return [enter, "⇥ agent, model, after work", leave, ...(chords ? [chords] : [])].join(" · ");
}
export const CHIP_KEYS_NOW = chipKeys("now", false);
export const CHIP_KEYS_BACKLOG = chipKeys("backlog", false);
/** The chip's progress line while the description is on its way to the daemon. */
export const CHIP_FILING = "Sending to Mission Control…";
/**
 * The reason a menu chip gives when a submission reaches `prompt.submit` (a collapsed paste) and it
 * takes the text from there. The engine prints it after `Prompt dropped by a hook:`.
 */
export const CHIP_TAKEN = "taken as the Mission Control task's description.";
/** The reason a submission gets while the last task is still on its way to the daemon. */
export const CHIP_BUSY = "Mission Control is still taking the last task. Try again in a moment.";
/** Claude Code's working mark at rest, drawn where a surface cannot turn it (`working-glyph.ts`). */
export const WORKING_STILL = "✻";
export const PICKER_TITLE = "Task details";
/** Shown on the chip when the engine would not place the Task details pane; the cause goes to the debug log. */
/** Shown on the chip when Tab is pressed over a pasted block or an attached image, which Task details cannot lift out of the box. */
export const PICKER_BLOCKED = "Task details cannot open while the box holds a pasted block or an image. Press Enter to file it as it is, or clear the box and press Tab again.";
export const PICKER_FAILED = "The Task details pane could not open. Press Tab to reach More, then → to try again.";
export const REPO_ENTRY_PLACEHOLDER = "a repository name or path, then Enter";
export const PICKER_HINT = "↑↓ change · Tab next field · Esc done";

/**
 * What a menu chip asks the person to type in the prompt below it. On the chip, not the prompt's
 * placeholder: the engine asks for that once, for a new session, and never again.
 */
const DESCRIBE: Partial<Record<TaskKind, string>> = {
  ship: "Describe the change below",
  bugfix: "Describe the bug below",
  plan: "Describe what to plan below",
  scout: "Describe what to investigate below",
  document: "Describe the docs to update below",
};

export function describePrompt(kind: TaskKind): string {
  return DESCRIBE[kind] ?? "Describe the task below";
}

/** The band key of a menu row's button, stable across redraws. */
export const rowKey = (row: LauncherMenuRow): string => (row.id === "kind" ? `launcher:kind:${row.kind}` : `launcher:${row.id}`);

export function drawMenu(ui: LauncherElements, rows: readonly LauncherMenuRow[], highlight: number, onPick: (row: LauncherMenuRow, index: number) => void): unknown {
  const width = Math.max(...rows.map((row) => row.label.length));
  const drawn: unknown[] = [ui.Text({ key: "launcher:title", bold: true, children: MENU_TITLE })];
  rows.forEach((row, i) => {
    // Just chat is not a task: a rule sets it apart from the kinds above it.
    if (row.id === "chat") drawn.push(ui.Text({ key: "launcher:rule", dimColor: true, children: "─".repeat(width + 4) }));
    const lit = i === highlight;
    drawn.push(ui.Button({
      key: rowKey(row),
      label: row.label,
      plain: true,
      hotkey: String(i + 1),
      onPress: () => onPick(row, i),
      children: [
        ui.Text({ key: `${rowKey(row)}:mark`, color: "claude", children: lit ? "› " : "  " }),
        ui.Text({ key: `${rowKey(row)}:label`, bold: lit, children: row.label.padEnd(width + 2) }),
        ui.Text({ key: `${rowKey(row)}:about`, dimColor: true, children: row.description }),
      ],
    }));
  });
  drawn.push(ui.Text({ key: "launcher:hint", dimColor: true, children: MENU_HINT }));
  return ui.Box({ key: "launcher", flexDirection: "column", paddingX: 1, marginTop: 1, children: drawn });
}

/** The label the chip shows for the chosen After work, or `null` when it names none. */
export function afterWorkLabel(task: TaskProposal, facts: ChipFacts): string | null {
  const chosen = task.afterWork === null ? facts.afterWork[0] : facts.afterWork.find((option) => option.value === task.afterWork);
  return chosen && chosen.value !== "none" ? chosen.label : null;
}

/** The chip's first line: the kind and the repo. Agent, Model and After work are slots of their own below it. */
export function chipSummary(task: TaskProposal, facts: ChipFacts, repoName: string | null): string {
  const repo = task.repo === null ? repoName : (facts.repos.find((option) => option.value === task.repo)?.label ?? task.repo);
  return [launcherKindLabel(task.kind), repo ?? "choose a repo"].join(" · ");
}

/** The slot's key on the band, stable across redraws. */
const slotKey = (slot: ChipSlot | "more"): string => `chip:slot:${slot}`;

/**
 * One slot: `Agent < Claude Code >`, its label dim and its value bold when it holds the keyboard. A slot
 * with one choice is dim plain text without arrows, as is the reason it has no other. A leading `▸`
 * marks the focused slot, so it reads without colour. The Model slot adds its place (`3 of 6`).
 */
function drawSlot(ui: LauncherElements, view: SlotView, focused: boolean, onFocus: () => void): unknown {
  const key = slotKey(view.slot);
  const mark = ui.Text({ key: `${key}:mark`, color: "claude", children: focused ? "▸ " : "  " });
  const label = ui.Text({ key: `${key}:label`, dimColor: !focused, bold: focused, children: `${view.label} ` });
  const place = view.position === null ? "" : ` · ${view.position} of ${view.choices.length}`;
  const body = view.cycles
    ? [
        ui.Text({ key: `${key}:left`, dimColor: !focused, children: "< " }),
        ui.Text({ key: `${key}:value`, bold: focused, children: `${view.shown}${place}` }),
        ui.Text({ key: `${key}:right`, dimColor: !focused, children: " >" }),
      ]
    : [ui.Text({ key: `${key}:value`, dimColor: true, children: view.reason ? `${view.shown} (${view.reason})` : view.shown })];
  return ui.Button({
    key,
    label: view.label,
    plain: true,
    onPress: onFocus,
    children: ui.Box({ key: `${key}:box`, flexDirection: "row", flexShrink: 0, children: [mark, label, ...body] }),
  });
}

/** What the chip's slot row and its key hint need beyond the task: where the keyboard is, and what to press. */
export interface ChipControls {
  /** The chord line of the hint, or `null` when Headless mode is off. */
  chords: string | null;
  /** A slot was pressed with the mouse. */
  onFocus: (target: ChipSlot) => void;
  /** More was pressed with the mouse: the same opening the arrow key does. */
  onOpenMore: () => void;
  /** A row of the open Model list was pressed. */
  onPickModel: (value: string) => void;
}

const CHORD_WORD: Readonly<Record<ChipSlot, string>> = { agent: "agent", model: "model", afterWork: "after work" };

/**
 * The hint's chord line, from the chords the person has bound (`boundChords`): `⌃x a agent · ⌃x m model
 * · ⌃x w after work`. A chord bound nowhere is left out, so the hint never names a key that does nothing.
 * `null` when none is bound, and with Headless mode off the caller never asks.
 */
export function chordHint(bound: ReadonlyMap<string, string>): string | null {
  const parts = HEADLESS_SHORTCUTS.flatMap((shortcut) => {
    if (shortcut.target.kind !== "chip") return [];
    const chord = bound.get(shortcut.command);
    return chord ? [`${keycap(chord)} ${CHORD_WORD[shortcut.target.slot]}`] : [];
  });
  return parts.length === 0 ? null : parts.join(" · ");
}

export const NO_CONTROLS: ChipControls = { chords: null, onFocus: () => undefined, onOpenMore: () => undefined, onPickModel: () => undefined };

/**
 * The slot row: Agent, Model, After work and More, filling the banner's width. A slot is never cut: on a
 * narrower screen the row wraps onto the next line instead.
 */
function drawSlots(ui: LauncherElements, task: TaskProposal, facts: ChipFacts, focus: ChipFocus | undefined, controls: ChipControls): unknown {
  const views = slotViews(task, facts);
  const slots = SLOT_ORDER.map((slot) => drawSlot(ui, views[slot], focus === slot, () => controls.onFocus(slot)));
  const more = ui.Button({
    key: slotKey("more"),
    label: "More",
    plain: true,
    onPress: () => controls.onOpenMore(),
    children: ui.Box({ key: `${slotKey("more")}:box`, flexDirection: "row", flexShrink: 0, children: [
      ui.Text({ key: `${slotKey("more")}:mark`, color: "claude", children: focus === "more" ? "▸ " : "  " }),
      ui.Text({ key: `${slotKey("more")}:label`, dimColor: focus !== "more", bold: focus === "more", children: "More >" }),
    ] }),
  });
  return ui.Box({ key: "chip:slots", flexDirection: "row", flexWrap: "wrap", columnGap: 1, width: "100%", children: [...slots, more] });
}

/** The Model slot's list: every choice under the slot row, the highlighted one marked. */
function drawModelList(ui: LauncherElements, view: SlotView, highlight: number, controls: ChipControls): unknown {
  const rows = view.choices.map((choice, i) => ui.Button({
    key: `chip:model:${i}`,
    label: choice.label,
    plain: true,
    onPress: () => controls.onPickModel(choice.value),
    children: [
      ui.Text({ key: `chip:model:${i}:mark`, color: "claude", children: i === highlight ? "  › " : "    " }),
      ui.Text({ key: `chip:model:${i}:label`, bold: i === highlight, children: choice.label }),
      ...(choice.value === view.current ? [ui.Text({ key: `chip:model:${i}:now`, dimColor: true, children: " (now)" })] : []),
    ],
  }));
  return ui.Box({ key: "chip:modellist", flexDirection: "column", children: rows });
}

export function drawChip(
  ui: LauncherElements,
  state: Extract<LauncherState, { phase: "chip" | "filing" }>,
  facts: ChipFacts,
  repoName: string | null,
  /** The description lifted out of the prompt box while Task details holds the keyboard. */
  kept: string | null = null,
  controls: ChipControls = NO_CONTROLS,
): unknown {
  const task = state.task;
  const lines: unknown[] = [
    ui.Text({ key: "chip:summary", children: [ui.Text({ key: "chip:dot", color: "claude", children: "● " }), ui.Text({ key: "chip:what", bold: true, children: chipSummary(task, facts, repoName) })] }),
  ];
  if (state.phase === "filing") {
    // Claude's confirmed task carries its title; either way the chip shows the words sent, as the
    // conversation shows a prompt (a menu chip's prompt emptied at Enter).
    if (state.origin === "tool" && task.title) lines.push(ui.Text({ key: "chip:title", bold: true, children: `  ${task.title}` }));
    if (state.words !== "") lines.push(ui.Text({ key: "chip:words", dimColor: true, wrap: "truncate-end", children: `  "${state.words}"` }));
    lines.push(drawProgress(ui, state.progress ?? CHIP_FILING));
    return ui.Box({ key: "launcher", flexDirection: "column", paddingX: 1, marginTop: 1, children: lines });
  }
  lines.push(drawSlots(ui, task, facts, state.focus, controls));
  if (state.modelList !== undefined) lines.push(drawModelList(ui, slotViews(task, facts).model, state.modelList, controls));
  // The prompt box is empty while Task details is open, so the chip shows the words it is keeping.
  if (kept !== null) lines.push(ui.Text({ key: "chip:kept", dimColor: true, wrap: "truncate-end", children: `  "${kept}"` }));
  if (state.error) lines.push(ui.Text({ key: "chip:error", color: "warning", children: `  ${state.error}` }));
  // A chip picked from the menu goes back to it on Esc, so its hint says back rather than cancel.
  const keys = chipKeys(task.when === "backlog" ? "backlog" : "now", state.from !== undefined, state.focus, state.modelList !== undefined, controls.chords);
  const ask = `${describePrompt(task.kind)} · `;
  lines.push(ui.Text({ key: "chip:keys", dimColor: true, children: `  ${ask}${keys}` }));
  return ui.Box({ key: "launcher", flexDirection: "column", paddingX: 1, marginTop: 1, children: lines });
}

/**
 * The filing's progress line, as Claude Code shows its own work after a prompt: its working glyph,
 * turning where the surface runs a module (still `✻` where it cannot), then what is under way. The
 * engine reads `module` off this source as a literal, relative to the bundled hooks module.
 */
function drawProgress(ui: LauncherElements, text: string): unknown {
  const glyph = ui.Client
    ? ui.Client({ key: "chip:working", module: "./working-glyph.js", props: {} })
    : ui.Text({ key: "chip:working", color: "claude", children: WORKING_STILL });
  return ui.Box({
    key: "chip:progress",
    flexDirection: "row",
    children: [ui.Text({ key: "chip:progress:pad", children: "  " }), glyph, ui.Text({ key: "chip:progress:text", children: ` ${text}` })],
  });
}

/** A field of the picker: what it is called, its choices, and which one stands. */
export interface PickerField {
  key: "kind" | "repo" | "when";
  label: string;
  options: PickOption[];
  value: string;
}

/** The Repo field's value while the chip has no repository; `launcherEdit` reads `""` as none. */
export const REPO_UNCHOSEN: PickOption = { value: "", label: "Choose a repo" };

export const WHEN_OPTIONS: PickOption[] = [
  { value: "now", label: "Start now" },
  { value: "backlog", label: "Save to backlog" },
];

/** Task details' fields: the kind, the repository (outside one) and When. Agent, Model and After work are on the chip. */
export function pickerFields(task: TaskProposal, facts: ChipFacts, kinds: readonly PickOption[]): PickerField[] {
  const fields: PickerField[] = [{ key: "kind", label: "Kind", options: [...kinds], value: task.kind }];
  if (facts.repos.length > 0) {
    // With no repository chosen, the field says so: showing the first one would read as chosen, and
    // choosing the option already shown raises no edit.
    const options = task.repo === null ? [REPO_UNCHOSEN, ...facts.repos] : facts.repos;
    fields.push({ key: "repo", label: "Repo", options, value: task.repo ?? REPO_UNCHOSEN.value });
  }
  fields.push({ key: "when", label: "When", options: WHEN_OPTIONS, value: task.when });
  return fields;
}

/**
 * The typed repository field, drawn only when the session is outside a repository (v1's Other):
 * labelled `Repo` when there is no list to choose from, `Other repo` beside one. Its text is the
 * chip's repository when that is not one of the listed choices.
 */
export interface RepoEntry {
  label: string;
  value: string;
}

export function repoEntryFor(task: TaskProposal, facts: ChipFacts, outsideRepo: boolean): RepoEntry | null {
  if (!outsideRepo) return null;
  const listed = task.repo !== null && facts.repos.some((option) => option.value === task.repo);
  return { label: facts.repos.length === 0 ? "Repo" : "Other repo", value: task.repo === null || listed ? "" : task.repo };
}

export function drawPicker(
  ui: LauncherElements,
  fields: readonly PickerField[],
  onSelect: (field: PickerField["key"], value: string) => void,
  repoEntry: RepoEntry | null = null,
  /** The field the pane opens on: the repository after a refusal about it, else the first field. */
  opensOn: "repo" | null = null,
): unknown {
  const labels = [...fields.map((field) => field.label), ...(repoEntry ? [repoEntry.label] : [])];
  const width = Math.max(...labels.map((label) => label.length));
  const children: unknown[] = fields.map((field, i) => ui.Select({
    key: `picker:${field.key}`,
    label: `${field.label.padEnd(width)}  `,
    options: field.options,
    value: field.value,
    ...((opensOn === "repo" ? field.key === "repo" : i === 0) ? { autoFocus: true } : {}),
    onSelect: (value: string) => onSelect(field.key, value),
  }));
  if (repoEntry) {
    // After the repository list (or the kind, when there is none), so Tab reaches it in order.
    const at = fields.findIndex((field) => field.key === "repo") + 1 || 1;
    const typed = (value: string) => onSelect("repo", value.trim());
    children.splice(at, 0, ui.Input({
      key: "picker:repo-text",
      label: `${repoEntry.label.padEnd(width)}  `,
      placeholder: REPO_ENTRY_PLACEHOLDER,
      value: repoEntry.value,
      ...(opensOn === "repo" && !fields.some((field) => field.key === "repo") ? { autoFocus: true } : {}),
      submitLabel: "use",
      onInput: typed,
      onSubmit: typed,
    }));
  }
  children.push(ui.Text({ key: "picker:hint", dimColor: true, children: PICKER_HINT }));
  return ui.Box({ key: "picker", flexDirection: "column", paddingX: 1, children });
}
