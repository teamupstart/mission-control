import { HOME_DISPATCH_DEFAULT_MODEL } from "@shared/home-dispatch.ts";
import { launcherKindLabel, type LauncherMenuRow } from "@shared/launcher-menu.ts";
import { AGENT_TYPES, type AgentType, type TaskKind } from "@shared/types.ts";
import type { LauncherState, TaskProposal } from "./launcher-model.ts";
import type { ChipFacts, PickOption } from "./launcher-routes.ts";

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
/** Tab's part of the chip's hint before the daemon offers an agent or model to choose. */
export const TAB_DETAILS = "⇥ details";
export const CHIP_KEYS_NOW = `⏎ start now · ${TAB_DETAILS} · esc cancel`;
export const CHIP_KEYS_BACKLOG = `⏎ save to backlog · ${TAB_DETAILS} · esc cancel`;
export const ESC_CANCEL = "esc cancel";
export const ESC_BACK = "esc back";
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
export const PICKER_FAILED = "The Task details pane could not open. Press Tab to try again.";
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

/** The option a field shows: the pinned one, else the daemon's first (its default). */
function shown(options: readonly PickOption[], pinned: string | undefined): PickOption | undefined {
  if (pinned === undefined) return options[0];
  return options.find((option) => option.value === pinned) ?? { value: pinned, label: pinned };
}

/** The value the Model field holds while no model is pinned: the daemon's Default option. */
export const MODEL_DEFAULT_VALUE = HOME_DISPATCH_DEFAULT_MODEL;

/**
 * The change a Model pick makes. A model id is one agent's, so a pick pins the agent the picker shows
 * with it: a later kind change, whose configured agent may differ, then cannot hand the model to an
 * agent that cannot run it. Default clears only the model.
 */
export function modelChange(task: TaskProposal, facts: ChipFacts, value: string): Pick<TaskProposal, "agent" | "model"> {
  if (value === MODEL_DEFAULT_VALUE) return { model: undefined };
  const agent = offeredAgent(facts, task.agent ?? facts.agents[0]?.value);
  return agent === undefined ? { model: value } : { agent, model: value };
}

/** `value` as an agent, if it is one the daemon offered here; the daemon refuses any other at filing. */
export function offeredAgent(facts: ChipFacts, value: string | undefined): AgentType | undefined {
  if (!facts.agents.some((option) => option.value === value)) return undefined;
  return AGENT_TYPES.find((agent) => agent === value);
}

/**
 * Tab's part of the chip's hint. The chip names the agent and model it will use, so the hint says
 * Tab is where they change: a default that reads as fixed is a choice nobody finds.
 */
export function tabHint(facts: ChipFacts): string {
  const changes = [...(facts.agents.length > 1 ? ["agent"] : []), ...(facts.models.length > 1 ? ["model"] : [])];
  return changes.length === 0 ? TAB_DETAILS : `⇥ ${changes.join(", ")} & more`;
}

/** The model as the chip names it: the daemon's `Default (Opus 5.5)` reads `default model (Opus 5.5)`. */
function chipModelLabel(option: PickOption): string {
  return option.value === MODEL_DEFAULT_VALUE ? option.label.replace(/^Default/, "default model") : option.label;
}

/**
 * The chip's first line: kind, repo, After work, then the agent and the model the task will run on,
 * each named only once the daemon has said what they are.
 */
export function chipSummary(task: TaskProposal, facts: ChipFacts, repoName: string | null): string {
  const repo = task.repo === null ? repoName : (facts.repos.find((option) => option.value === task.repo)?.label ?? task.repo);
  const then = afterWorkLabel(task, facts);
  const agent = shown(facts.agents, task.agent);
  const model = agent ? shown(facts.models, task.model) : undefined;
  return [
    launcherKindLabel(task.kind),
    repo ?? "choose a repo",
    ...(then ? [`then ${then}`] : []),
    ...(agent ? [agent.label] : []),
    ...(model ? [chipModelLabel(model)] : []),
  ].join(" · ");
}

export function drawChip(
  ui: LauncherElements,
  state: Extract<LauncherState, { phase: "chip" | "filing" }>,
  facts: ChipFacts,
  repoName: string | null,
  /** The description lifted out of the prompt box while Task details holds the keyboard. */
  kept: string | null = null,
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
  // The prompt box is empty while Task details is open, so the chip shows the words it is keeping.
  if (kept !== null) lines.push(ui.Text({ key: "chip:kept", dimColor: true, wrap: "truncate-end", children: `  "${kept}"` }));
  if (state.error) lines.push(ui.Text({ key: "chip:error", color: "warning", children: `  ${state.error}` }));
  const chosen = task.when === "backlog" ? CHIP_KEYS_BACKLOG : CHIP_KEYS_NOW;
  // A chip picked from the menu goes back to it on Esc, so its hint says back rather than cancel.
  const keys = (state.from === undefined ? chosen : chosen.replace(ESC_CANCEL, ESC_BACK)).replace(TAB_DETAILS, tabHint(facts));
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
  key: "kind" | "repo" | "afterWork" | "agent" | "model" | "when";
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

/** The picker's fields, each with at least one choice; a field with nothing to choose is left out. */
export function pickerFields(task: TaskProposal, facts: ChipFacts, kinds: readonly PickOption[]): PickerField[] {
  const fields: PickerField[] = [{ key: "kind", label: "Kind", options: [...kinds], value: task.kind }];
  if (facts.repos.length > 0) {
    // With no repository chosen, the field says so: showing the first one would read as chosen, and
    // choosing the option already shown raises no edit.
    const options = task.repo === null ? [REPO_UNCHOSEN, ...facts.repos] : facts.repos;
    fields.push({ key: "repo", label: "Repo", options, value: task.repo ?? REPO_UNCHOSEN.value });
  }
  if (facts.afterWork.length > 1) fields.push({ key: "afterWork", label: "After work", options: facts.afterWork, value: task.afterWork ?? facts.afterWork[0]!.value });
  if (facts.agents.length > 1) fields.push({ key: "agent", label: "Agent", options: facts.agents, value: task.agent ?? facts.agents[0]!.value });
  if (facts.models.length > 1) fields.push({ key: "model", label: "Model", options: facts.models, value: task.model ?? MODEL_DEFAULT_VALUE });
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

/** The rows Task details asked for before it sized itself, and still the least it asks for. */
export const PICKER_MIN_ROWS = 11;
/** How many options Claude Code draws under an open `Select` before it adds an `… n more` row. */
export const SELECT_OPEN_OPTIONS = 8;

/**
 * The rows Task details asks for when it opens: every field, the typed repo, the hint, and the longest
 * list drawn open beneath its field. The engine gives a Select no height limit, so a pane sized for its
 * closed fields cut the other fields off whenever a long list (Model) opened, with no sign they were
 * there. The engine grants at most what the layout spares, so this is a request, never a squeeze.
 */
export function pickerRows(fields: readonly PickerField[], repoEntry: RepoEntry | null): number {
  const longest = Math.max(0, ...fields.map((field) => field.options.length));
  const openList = Math.min(longest, SELECT_OPEN_OPTIONS) + (longest > SELECT_OPEN_OPTIONS ? 1 : 0);
  const closed = fields.length + (repoEntry ? 1 : 0) + 1;
  return Math.max(PICKER_MIN_ROWS, closed + openList);
}

export function drawPicker(
  ui: LauncherElements,
  fields: readonly PickerField[],
  onSelect: (field: PickerField["key"], value: string) => void,
  repoEntry: RepoEntry | null = null,
): unknown {
  const labels = [...fields.map((field) => field.label), ...(repoEntry ? [repoEntry.label] : [])];
  const width = Math.max(...labels.map((label) => label.length));
  const children: unknown[] = fields.map((field, i) => ui.Select({
    key: `picker:${field.key}`,
    label: `${field.label.padEnd(width)}  `,
    options: field.options,
    value: field.value,
    ...(i === 0 ? { autoFocus: true } : {}),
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
      submitLabel: "use",
      onInput: typed,
      onSubmit: typed,
    }));
  }
  children.push(ui.Text({ key: "picker:hint", dimColor: true, children: PICKER_HINT }));
  return ui.Box({ key: "picker", flexDirection: "column", paddingX: 1, children });
}
