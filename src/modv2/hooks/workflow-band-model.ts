import { plain } from "../../mod/pane/text.ts";
import { cellWidth, fitCells } from "../../mod/pane/workflow-block.ts";
import type { HOME_DISPATCH_STAGE_TONES } from "@shared/home-dispatch.ts";
import { WORKFLOW_BAND_HISTORY_DEFAULT, WORKFLOW_BAND_HISTORY_MAX } from "@shared/home-dispatch-workflow-band.ts";
import type {
  HomeDispatchWorkflowBandPullRequest,
  HomeDispatchWorkflowBandRun,
  HomeDispatchWorkflowBandRuns,
  HomeDispatchWorkflowBandSession,
  HomeDispatchWorkflowBandStage,
  HomeDispatchWorkflowBandView,
} from "@shared/home-dispatch-workflow-band.ts";

/**
 * The workflow band's view model (`/mission-control-workflows`): what to draw, decided without the
 * engine, so it is tested under node. The daemon walks the stages with the dashboard's own fold
 * (`src/server/home-dispatch/workflow-band.ts`); this file decides only which run, stage and round are
 * shown, and the glyphs and layout.
 */

type Tone = (typeof HOME_DISPATCH_STAGE_TONES)[number];

/** What the person has chosen in the band. `null` follows the run: its default round, its current stage. */
export interface WorkflowBandView {
  isOpen: boolean;
  tabId: string | null;
  /** The run the stage and round choices belong to. A session tab can move to another run. */
  runId: string | null;
  stageIndex: number | null;
  round: number | null;
  /** How many finished runs follow the live ones, for this open of the band (`history N`). */
  history: number;
}

export const CLOSED_VIEW: WorkflowBandView = { isOpen: false, tabId: null, runId: null, stageIndex: null, round: null, history: WORKFLOW_BAND_HISTORY_DEFAULT };

export interface BandTab {
  id: string;
  group: "session" | "open" | "gone" | "history";
  name: string;
  workflowName: string;
  repoRoot: string | null;
  session?: Pick<HomeDispatchWorkflowBandSession, "state" | "tone">;
  run: HomeDispatchWorkflowBandRun | null;
}

/** The session tab owns its newest run. Any other open runs still have their own tabs. */
export function bandTabs(list: HomeDispatchWorkflowBandRuns): BandTab[] {
  const sessions = list.liveSessions ?? [];
  const shown = new Set(sessions.flatMap(({ run }) => run ? [run.id] : []));
  const runTab = (run: HomeDispatchWorkflowBandRun, group: BandTab["group"]): BandTab => ({
    id: run.id,
    group,
    name: run.sessionName ?? run.workflowName,
    workflowName: run.workflowName,
    repoRoot: run.repoRoot,
    run,
  });
  return [
    ...sessions.map((session): BandTab => ({
      id: `session:${session.id}`,
      group: "session",
      name: session.sessionName,
      workflowName: session.workflowName,
      repoRoot: session.repoRoot,
      session,
      run: session.run,
    })),
    ...list.runs.filter((run) => !shown.has(run.id)).map((run) => runTab(run, "open")),
    ...(list.sessionGoneRuns ?? []).map((run) => runTab(run, "gone")),
    ...(list.deduplicatedHistory ?? list.history ?? []).map((run) => runTab(run, "history")),
  ];
}

export function selectedTab(tabs: readonly BandTab[], tabId: string | null, runId: string | null): BandTab | undefined {
  return tabs.find((tab) => tab.id === tabId) ?? tabs.find((tab) => tab.run?.id === runId) ?? tabs[0];
}

export const GLYPH: Record<Tone, string> = {
  passed: "✓",
  running: "●",
  waiting: "○",
  stopped: "–",
  failed: "✗",
  skipped: "–",
};

/** A tone as a theme colour; `undefined` draws in the default text colour. The glyph carries the meaning too. */
export type Role = "success" | "claude" | "inactive" | "error" | undefined;
export const ROLE: Record<Tone, Role> = {
  passed: "success",
  running: "claude",
  waiting: "inactive",
  stopped: "inactive",
  failed: "error",
  skipped: "inactive",
};

/** What each glyph means, for the band's legend. `stopped` shares the dash with `skipped`. */
export const LEGEND: ReadonlyArray<{ tone: Tone; words: string }> = [
  { tone: "passed", words: "passed" },
  { tone: "running", words: "running" },
  { tone: "waiting", words: "waiting / idle" },
  { tone: "skipped", words: "skipped" },
  { tone: "failed", words: "failed" },
];

/**
 * A session tab's mark follows session activity. Run tabs use the run's own status or mark that its
 * session is gone.
 */
export const SESSION_GONE_GLYPH = "⊘";
export function runMark(tab: BandTab): { glyph: string; role: Role } {
  if (tab.session) return { glyph: GLYPH[tab.session.tone], role: ROLE[tab.session.tone] };
  if (tab.group === "gone") return { glyph: SESSION_GONE_GLYPH, role: "inactive" };
  const status = tab.run?.status;
  if (status === "completed") return { glyph: GLYPH.passed, role: ROLE.passed };
  if (status === "cancelled") return { glyph: GLYPH.stopped, role: ROLE.stopped };
  if (status === "blocked" || status === "failed") return { glyph: GLYPH.failed, role: ROLE.failed };
  if (status === "running" || status === "capturing") return { glyph: GLYPH.running, role: ROLE.running };
  return { glyph: GLYPH.waiting, role: ROLE.waiting };
}

/** `text` cut to `columns`, ending in `…` when cut. */
export function clip(text: string, columns: number): string {
  return text.length <= columns ? text : columns <= 1 ? "…" : `${text.slice(0, columns - 1)}…`;
}

/**
 * A stage member as its row names it: a check arrives as `Command · test`, and the stage row shows
 * `test`. The daemon's text can hold anything, so escapes and control characters are removed first.
 */
export function memberLabel(member: { name: string }): string {
  const name = plain(member.name);
  const at = name.lastIndexOf(" · ");
  return at < 0 ? name : name.slice(at + 3);
}

/** The widest a tab's name is drawn. */
export const TAB_NAME_COLUMNS = 30;

/** What stands between the live tabs and the finished ones. */
export const HISTORY_DIVIDER = "│ history";

/**
 * The runs the tab strip shows: a window around the selected one that fits `columns`, as the question
 * picker's tabs do. A tab is a space, its glyph, a space, its clipped name and a space, then a gap; the
 * first tab in a labeled group also carries the divider before it if the label fits.
 */
export function tabWindow(names: readonly string[], selected: number, columns: number, dividers: readonly (string | null)[] = []) {
  const chipPadding = 5;
  const dividerWidth = (i: number) => dividers[i] ? cellWidth(dividers[i]!) + 1 : 0;
  const width = (i: number) => Math.min(TAB_NAME_COLUMNS, cellWidth(names[i]!)) + chipPadding + dividerWidth(i);
  const arrowWidth = (hidden: number) => hidden > 0 ? 3 + String(hidden).length : 1;
  // When the counts crowd out the name, reserve only two arrow cells and one gap.
  const withCounts = columns - arrowWidth(selected) - arrowWidth(names.length - selected - 1) - 1;
  const showCounts = withCounts > chipPadding;
  const available = showCounts ? withCounts : columns - 3;
  const selectedName = fitCells(names[selected]!, Math.min(TAB_NAME_COLUMNS, available - chipPadding));
  let room = available - cellWidth(selectedName) - chipPadding;
  const showSelectedDivider = dividerWidth(selected) <= room;
  if (showSelectedDivider) room -= dividerWidth(selected);
  let start = selected;
  let end = selected + 1;
  for (let grew = true; grew;) {
    grew = false;
    if (end < names.length && width(end) <= room) { room -= width(end); end++; grew = true; }
    if (start > 0 && width(start - 1) <= room) { room -= width(start - 1); start--; grew = true; }
  }
  return {
    start, end, selectedName, showSelectedDivider,
    before: showCounts && start > 0 ? `← +${start}` : "←",
    after: showCounts && end < names.length ? `+${names.length - end} →` : "→",
  };
}

/** The round `delta` steps from `round`, wrapping, as `r` and `R` cycle them. */
export function cycleRound(rounds: readonly number[], round: number, delta: number): number | undefined {
  if (rounds.length === 0) return undefined;
  const at = Math.max(0, rounds.indexOf(round));
  return rounds[(((at + delta) % rounds.length) + rounds.length) % rounds.length];
}

/** What a key does to the band: the one thing it moved. */
export type BandChange =
  | { kind: "tab"; tab: BandTab }
  | { kind: "stage"; index: number }
  | { kind: "round"; round: number };

/** The keys the band answers, at the prompt (arrows, Tab) and on its own rows (`r`/`R` too). */
export type BandKey = "left" | "right" | "up" | "down" | "tab" | "r" | "R";

/**
 * What `key` changes in the band, or null when it changes nothing: one run, the first or last stage, a
 * run with a single round. The prompt lends the band its arrows only for a key that returns a change, so
 * an arrow the band has no use for stays the prompt's (history recall).
 */
export function bandKeyChange(band: Band | null, tabs: readonly BandTab[], key: BandKey): BandChange | null {
  if (!band) return null;
  switch (key) {
    case "left":
    case "right": {
      if (tabs.length < 2) return null;
      const next = tabs[(band.index + (key === "left" ? -1 : 1) + tabs.length) % tabs.length]!;
      return { kind: "tab", tab: next };
    }
    case "up":
    case "down": {
      if (!band.stages || band.stage === null) return null;
      const index = Math.min(band.stages.length - 1, Math.max(0, band.stage + (key === "up" ? -1 : 1)));
      return index === band.stage ? null : { kind: "stage", index };
    }
    case "tab":
    case "r":
    case "R": {
      if (!band.round) return null;
      const round = cycleRound(band.rounds, band.round.number, key === "R" ? -1 : 1);
      return round === undefined || round === band.round.number ? null : { kind: "round", round };
    }
  }
}

export interface BandRound {
  /** The round shown, as the dashboard numbers it. */
  number: number;
  /** The most rounds the run may take: its repair rounds plus the first, as the dashboard says. */
  total: number;
  /** The round the run is on now. */
  current: number;
  inspectorOnly: boolean;
}

export interface Band {
  tab: BandTab;
  /** The chosen tab's place among every tab. */
  index: number;
  /** A detail for the run and round this tab currently shows has arrived. */
  detailLoaded: boolean;
  /** Null while the run's stages load, or before its first round. */
  round: BandRound | null;
  /** The run's round numbers, oldest first, which `r` cycles. */
  rounds: number[];
  /** Null for a round that runs no stages. */
  stages: HomeDispatchWorkflowBandStage[] | null;
  stage: number | null;
  pullRequest: HomeDispatchWorkflowBandPullRequest | null;
  /** The stage whose session action opens the pull request, or null when the workflow has none. */
  pullRequestStage: number | null;
}

/**
 * The selected tab and any run detail it can show. Choices of stage and round follow their run id.
 */
export function buildBand(tabs: readonly BandTab[], view: HomeDispatchWorkflowBandView | null, choice: WorkflowBandView): Band | null {
  const tab = selectedTab(tabs, choice.tabId, choice.runId);
  if (!tab) return null;
  const { run } = tab;
  const loading: Band = { tab, index: tabs.indexOf(tab), detailLoaded: false, round: null, rounds: [], stages: null, stage: null, pullRequest: null, pullRequestStage: null };
  if (!run || !view || view.runId !== run.id) return loading;
  const picked = choice.runId === run.id ? choice : CLOSED_VIEW;
  if (picked.round !== null && view.round && view.round.number !== picked.round) return loading;
  const base = { ...loading, detailLoaded: true, rounds: view.rounds, pullRequest: view.pullRequest };
  if (!view.round) return base;
  const round: BandRound = { number: view.round.number, total: run.maxRepairRounds + 1, current: run.round, inspectorOnly: view.round.inspectorOnly };
  const stages = view.stages;
  if (!stages || stages.length === 0) return { ...base, round };
  const stage = picked.stageIndex !== null && picked.stageIndex < stages.length ? picked.stageIndex : view.current ?? stages.length - 1;
  const pullRequestStage = stages.findIndex((s) => s.opensPullRequest);
  return { ...base, round, stages, stage, pullRequestStage: pullRequestStage >= 0 ? pullRequestStage : null };
}

/** What `/mission-control-workflows` was asked: show or hide the band, or open it with `history N` finished runs. */
export type BandCommand = { kind: "toggle" } | { kind: "history"; count: number } | { kind: "invalid" };

export const BAND_COMMAND_USAGE = `Usage: /mission-control-workflows [history N], N from 0 to ${WORKFLOW_BAND_HISTORY_MAX}`;

export function parseBandCommand(args: string): BandCommand {
  const words = args.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { kind: "toggle" };
  if (words.length !== 2 || words[0]!.toLowerCase() !== "history" || !/^\d+$/.test(words[1]!)) return { kind: "invalid" };
  const count = Number(words[1]);
  return count <= WORKFLOW_BAND_HISTORY_MAX ? { kind: "history", count } : { kind: "invalid" };
}
