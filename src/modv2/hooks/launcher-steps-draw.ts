import { launcherKindLabel } from "@shared/launcher-menu.ts";
import { CURRENT_MARK, LIVE_ASK, NEARBY_HEADING, NO_MATCH_LINE, NO_REPOS_LINE, NO_STREAM_MATCH_LINE, STEPS_LOADING, STEP_KEYS, STEP_TITLE, describePromptLine, type BacklogKey } from "@shared/launcher-wording.ts";
import { workStreamColorLabel } from "@shared/work-stream.ts";
import { drawProgress, type LauncherElements } from "./launcher-draw.ts";
import type { LauncherState } from "./launcher-model.ts";
import {
  afterWorkOptions,
  afterWorkSelected,
  effortSelected,
  groupsByAgent,
  modelEntries,
  modelSelected,
  repoChosen,
  repoEntries,
  repoSelected,
  workStreamChosen,
  workStreamEntries,
  workStreamSelected,
  type StepFlow,
} from "./launcher-steps.ts";

/**
 * The step launcher's tree, drawn in the band under the banner: a summary of the choices made, the
 * step showing, the daemon's sentence if one is waiting, and the keys. Pure: the elements and the
 * callbacks come in, so the markup is tested with a recorder. Nothing is cut: a value that does not
 * fit the row wraps onto the next line, and a long list shows a window of rows around the highlight
 * with a count of what is above and below. Every colour is a theme key and a glyph or a word carries
 * each meaning too.
 */

/** The most rows of a list drawn at once. */
export const LIST_WINDOW = 8;

/** The width from which a repository row also names its folder. Narrower, the name alone is drawn, whole. */
export const PATH_COLUMNS = 90;

export interface StepControls {
  /** The launcher's one-press combination as a keycap, shown over the steps; absent while the preview is off. */
  chord?: string;
  /** Null where the Prompt takes no backlog key, so its hint names none. */
  backlog?: BacklogKey;
  /** A row was pressed with the mouse: it becomes the choice. */
  onPick: (index: number) => void;
  /** The Prompt step's Save to backlog control was pressed: the same save as the backlog key. */
  onBacklog?: () => void;
}

/** The label of the Prompt step's Save to backlog control. */
export const BACKLOG_BUTTON = "Save to the backlog";

export const NO_STEP_CONTROLS: StepControls = { onPick: () => undefined };

/** The rows `start` to `end` (exclusive) of `count` that keep `selected` in view, at most `LIST_WINDOW`. */
export function windowOf(count: number, selected: number): { start: number; end: number } {
  if (count <= LIST_WINDOW) return { start: 0, end: count };
  const start = Math.min(Math.max(0, selected - Math.floor(LIST_WINDOW / 2)), count - LIST_WINDOW);
  return { start, end: start + LIST_WINDOW };
}

/** The first line: what has been chosen so far, as the request will carry it. */
export function stepSummary(flow: StepFlow): string {
  const parts = [launcherKindLabel(flow.kind)];
  const afterWork = afterWorkSelected(flow);
  if (afterWork !== null) parts.push(afterWork.label);
  const model = modelSelected(flow);
  if (model !== null) {
    const effort = effortSelected(flow);
    const named = groupsByAgent(flow.facts) ? `${model.agentLabel} ${model.label}` : model.label;
    parts.push(effort === null ? named : `${named} (${effort})`);
  }
  const repo = repoChosen(flow);
  if (repo !== null) parts.push(repo.name);
  const workStream = workStreamChosen(flow);
  if (workStream !== null && !workStream.isDefault) parts.push(workStream.name);
  return parts.join(" · ");
}

const rowKey = (step: string, i: number): string => `step:${step}:${i}`;

/** One selectable row: a mark, its label and a dim note. The whole row is a button. */
function drawRow(ui: LauncherElements, step: string, i: number, lit: boolean, label: string, note: string | null, onPick: () => void): unknown {
  const key = rowKey(step, i);
  return ui.Button({
    key,
    label,
    plain: true,
    onPress: onPick,
    children: ui.Box({ key: `${key}:box`, flexDirection: "row", flexWrap: "wrap", children: [
      ui.Text({ key: `${key}:mark`, color: "claude", children: lit ? "› " : "  " }),
      ui.Text({ key: `${key}:label`, bold: lit, children: label }),
      ...(note === null ? [] : [ui.Text({ key: `${key}:note`, dimColor: true, children: ` ${note}` })]),
    ] }),
  });
}

const more = (ui: LauncherElements, key: string, arrow: "↑" | "↓", count: number): unknown =>
  ui.Text({ key, dimColor: true, children: `  ${arrow} ${count} more` });

function drawAfterWork(ui: LauncherElements, flow: StepFlow, controls: StepControls): unknown[] {
  const options = afterWorkOptions(flow.facts);
  const standing = afterWorkSelected(flow);
  const at = Math.max(0, options.findIndex((option) => option.value === standing?.value));
  const { start, end } = windowOf(options.length, at);
  return [
    ...(start > 0 ? [more(ui, "step:afterWork:above", "↑", start)] : []),
    ...options.slice(start, end).map((option, k) => drawRow(ui, "afterWork", start + k, start + k === at, option.label, option.default ? "default" : null, () => controls.onPick(start + k))),
    ...(end < options.length ? [more(ui, "step:afterWork:below", "↓", options.length - end)] : []),
  ];
}

function drawModel(ui: LauncherElements, flow: StepFlow, controls: StepControls): unknown[] {
  const entries = modelEntries(flow.facts);
  const standing = modelSelected(flow);
  const at = Math.max(0, entries.findIndex((entry) => entry.agent === standing?.agent && entry.id === standing?.id));
  const { start, end } = windowOf(entries.length, at);
  const grouped = groupsByAgent(flow.facts);
  const drawn: unknown[] = start > 0 ? [more(ui, "step:model:above", "↑", start)] : [];
  entries.slice(start, end).forEach((entry, k) => {
    const i = start + k;
    // A heading above the first row of each agent, or the first row of the window: a Codex model is drawn under Codex.
    if (grouped && (i === start || entries[i - 1]!.agent !== entry.agent)) drawn.push(ui.Text({ key: `step:model:group:${i}`, bold: true, dimColor: true, children: entry.agentLabel }));
    drawn.push(drawRow(ui, "model", i, i === at, entry.label, entry.isDefault ? "default" : null, () => controls.onPick(i)));
  });
  if (end < entries.length) drawn.push(more(ui, "step:model:below", "↓", entries.length - end));
  const effort = effortSelected(flow);
  const levels = standing?.efforts ?? [];
  if (levels.length > 0) {
    drawn.push(ui.Box({ key: "step:effort", flexDirection: "row", flexWrap: "wrap", marginTop: 1, children: [
      ui.Text({ key: "step:effort:label", bold: true, children: `${STEP_TITLE.effort} ` }),
      ui.Text({ key: "step:effort:left", dimColor: true, children: levels.length > 1 ? "< " : "" }),
      ui.Text({ key: "step:effort:value", bold: true, children: effort ?? levels[0]! }),
      ui.Text({ key: "step:effort:right", dimColor: true, children: levels.length > 1 ? ` >  (${levels.join(", ")})` : "" }),
    ] }));
  }
  return drawn;
}

function drawRepo(ui: LauncherElements, flow: StepFlow, columns: number, controls: StepControls): unknown[] {
  const shown = repoEntries(flow.facts, flow.filter);
  const standing = repoSelected(flow);
  const at = Math.max(0, shown.findIndex((repo) => repo.path === standing?.path));
  const { start, end } = windowOf(shown.length, at);
  const drawn: unknown[] = [
    ui.Box({ key: "step:filter", flexDirection: "row", flexWrap: "wrap", children: [
      ui.Text({ key: "step:filter:label", dimColor: true, children: "Filter " }),
      ui.Text({ key: "step:filter:text", bold: flow.filter !== "", dimColor: flow.filter === "", children: flow.filter === "" ? "type to filter" : `${flow.filter}▏` }),
    ] }),
  ];
  if (shown.length === 0) {
    drawn.push(ui.Text({ key: "step:repo:none", dimColor: true, children: `  ${flow.filter === "" ? NO_REPOS_LINE : NO_MATCH_LINE}` }));
    return drawn;
  }
  if (start > 0) drawn.push(more(ui, "step:repo:above", "↑", start));
  shown.slice(start, end).forEach((repo, k) => {
    const i = start + k;
    // "Nearby" heads the siblings, which follow the current repository.
    if (!repo.current && (i === start || shown[i - 1]!.current)) drawn.push(ui.Text({ key: `step:repo:group:${i}`, bold: true, dimColor: true, children: NEARBY_HEADING }));
    const note = [repo.current ? CURRENT_MARK : null, repo.refusal !== null ? "cannot be used" : null, columns >= PATH_COLUMNS ? repo.path : null].filter((part): part is string => part !== null).join(" · ");
    drawn.push(drawRow(ui, "repo", i, i === at, repo.name, note === "" ? null : note, () => controls.onPick(i)));
  });
  if (end < shown.length) drawn.push(more(ui, "step:repo:below", "↓", shown.length - end));
  return drawn;
}

function drawWorkStream(ui: LauncherElements, flow: StepFlow, controls: StepControls): unknown[] {
  const shown = workStreamEntries(flow.facts, flow.filter);
  const standing = workStreamSelected(flow);
  const at = Math.max(0, shown.findIndex((entry) => entry.id === standing?.id));
  const { start, end } = windowOf(shown.length, at);
  const drawn: unknown[] = [
    ui.Box({ key: "step:filter", flexDirection: "row", flexWrap: "wrap", children: [
      ui.Text({ key: "step:filter:label", dimColor: true, children: "Filter " }),
      ui.Text({ key: "step:filter:text", bold: flow.filter !== "", dimColor: flow.filter === "", children: flow.filter === "" ? "type to filter" : `${flow.filter}▏` }),
    ] }),
  ];
  if (shown.length === 0) {
    drawn.push(ui.Text({ key: "step:workStream:none", dimColor: true, children: `  ${NO_STREAM_MATCH_LINE}` }));
    return drawn;
  }
  if (start > 0) drawn.push(more(ui, "step:workStream:above", "↑", start));
  shown.slice(start, end).forEach((entry, k) => {
    const i = start + k;
    let note: string;
    if (entry.isDefault) {
      note = "(no work stream · default)";
    } else {
      const parts = [
        entry.color ? workStreamColorLabel(entry.color).toLowerCase() : null,
        `${entry.activeCount} active`,
        entry.needsYouCount > 0 ? `${entry.needsYouCount} need you` : null,
      ].filter((part): part is string => part !== null);
      note = parts.join(" · ");
    }
    drawn.push(drawRow(ui, "workStream", i, i === at, entry.name, note, () => controls.onPick(i)));
  });
  if (end < shown.length) drawn.push(more(ui, "step:workStream:below", "↓", shown.length - end));
  return drawn;
}

/**
 * The step launcher for a `steps` or `running` state. `columns` is the band's width, which decides only
 * how much a row says (the folder after a repository's name), never whether a value is cut.
 */
export function drawSteps(
  ui: LauncherElements,
  state: Extract<LauncherState, { phase: "steps" | "running" }>,
  columns: number,
  controls: StepControls = NO_STEP_CONTROLS,
): unknown {
  const flow = state.flow;
  const lines: unknown[] = [
    ui.Text({ key: "step:summary", children: [ui.Text({ key: "step:dot", color: "claude", children: "● " }), ui.Text({ key: "step:what", bold: true, children: stepSummary(flow) })] }),
  ];
  if (controls.chord) lines.unshift(ui.Text({ key: "step:screen", dimColor: true, children: `Launcher ${controls.chord}` }));
  const frame = (): unknown => ui.Box({ key: "launcher", flexDirection: "column", paddingX: 1, marginTop: 1, children: lines });
  if (state.phase === "running") {
    if (state.liveAsk !== undefined) {
      // The one question: two answers, opening on going back, so only a deliberate move turns Live delivery on.
      const { highlight } = state.liveAsk;
      lines.push(ui.Text({ key: "step:live:question", bold: true, children: `  ${LIVE_ASK.question}` }));
      lines.push(ui.Box({ key: "step:live:body", flexDirection: "column", paddingLeft: 2, children: [
        drawRow(ui, "live", 0, highlight === 0, LIVE_ASK.yes, null, () => controls.onPick(0)),
        drawRow(ui, "live", 1, highlight === 1, LIVE_ASK.back, null, () => controls.onPick(1)),
      ] }));
      lines.push(ui.Text({ key: "step:keys", dimColor: true, children: `  ${LIVE_ASK.keys}` }));
      return frame();
    }
    lines.push(drawProgress(ui, state.progress));
    return frame();
  }
  if (flow.at === "loading") {
    lines.push(ui.Text({ key: "step:loading", dimColor: flow.failed === undefined, ...(flow.failed === undefined ? {} : { color: "warning" }), children: `  ${flow.failed ?? STEPS_LOADING}` }));
    lines.push(ui.Text({ key: "step:keys", dimColor: true, children: `  ${STEP_KEYS.loading}` }));
    return frame();
  }
  if (flow.at !== "prompt") {
    lines.push(ui.Text({ key: "step:title", bold: true, children: `  ${STEP_TITLE[flow.at]}` }));
    const body = flow.at === "afterWork"
      ? drawAfterWork(ui, flow, controls)
      : flow.at === "model"
        ? drawModel(ui, flow, controls)
        : flow.at === "workStream"
          ? drawWorkStream(ui, flow, controls)
          : drawRepo(ui, flow, columns, controls);
    lines.push(ui.Box({ key: "step:body", flexDirection: "column", paddingLeft: 2, children: body }));
  }
  if (flow.error !== undefined) lines.push(ui.Text({ key: "step:error", color: "warning", children: `  ${flow.error}` }));
  const ask = flow.at === "prompt" ? `${describePromptLine(flow.kind)} · ` : "";
  lines.push(ui.Text({ key: "step:keys", dimColor: true, children: `  ${ask}${flow.at === "prompt" && controls.backlog === null ? STEP_KEYS.promptNoBacklogKey : STEP_KEYS[flow.at]}` }));
  // The backlog key's twin for a pointer: one pressable row, so saving never needs the chord.
  if (flow.at === "prompt" && controls.onBacklog) {
    lines.push(ui.Box({ key: "step:backlog:row", flexDirection: "row", paddingLeft: 2, children: ui.Button({ key: "step:backlog", label: BACKLOG_BUTTON, plain: true, dimColor: true, onPress: controls.onBacklog }) }));
  }
  return frame();
}

/** The word on the notice's keyboard path: a Button that Tab reaches, as every status notice carries one. */
export const NOTICE_DISMISS = "Dismiss";

/**
 * A status notice in the band (the session is running, or its launch failed): the whole line is one
 * Dismiss button, so a click anywhere on it takes it off and Tab reaches it once.
 */
/** `key` is the first notice's; a later one in the band is given its own so each keeps its own Dismiss. */
export function drawNotice(ui: LauncherElements, text: string, onDismiss: () => void, key = "launcher:notice"): unknown {
  // One Button holds the whole line: a press anywhere on it dismisses, and it is the notice's only tab stop.
  return ui.Box({ key, flexDirection: "row", flexWrap: "wrap", paddingX: 1, children: [
    ui.Button({ key: `${key}:dismiss`, label: NOTICE_DISMISS, plain: true, onPress: onDismiss, children: [
      ui.Text({ key: `${key}:line`, children: `● ${text}` }),
      ui.Text({ key: `${key}:dismiss:label`, dimColor: true, children: `  [${NOTICE_DISMISS}]` }),
    ] }),
  ] });
}
