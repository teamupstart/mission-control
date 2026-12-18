import { atom, read, update } from "claude-code";
import type { EngineInterface, RenderElement } from "claude-code";
import { WORKFLOW_BAND_HISTORY_DEFAULT, type HomeDispatchWorkflowBandView } from "@shared/home-dispatch-workflow-band.ts";
import type { HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import { fetchWorkflowBandRuns, fetchWorkflowBandView, type DaemonResult } from "../../mod/client.ts";
import type { DaemonFetcher } from "./daemon.ts";
import { registrationFailedLine } from "./launcher-command.ts";
import { BAND_COMMAND_USAGE, CLOSED_VIEW, NO_RUNS, allRuns, buildBand, cycleRound, parseBandCommand, type Band, type BandRuns } from "./workflow-band-model.ts";
import { WORKFLOW_BAND_KEY, WORKFLOW_BAND_STAGE_KEY, drawWorkflowBand, type WorkflowBandElements, type WorkflowBandFrame } from "./workflow-band-draw.ts";

/**
 * The workflow band (`/mission-control-workflows [history N]`): an on-demand band above the prompt that
 * cycles the open workflow runs of live sessions, then the newest finished runs (3 unless `history N`
 * says otherwise), and shows each stage of the chosen run, its rounds, and the commands and model calls
 * each stage ran. It polls the daemon only while it is open, and only while
 * the `headless-workflow-band` preview is on, as the registration answer says.
 *
 * Its own row of keys: ←/→ run, ↑/↓ stage, `r`/`R` round, Esc close, on the band once the ring is on it
 * (Claude Code's `abovePrompt:focus` chord or a click), and the arrows and Tab at an empty prompt.
 */

export const WORKFLOW_BAND_COMMAND = {
  name: "mission-control-workflows",
  description: "Show or hide Mission Control's workflow runs above the prompt",
  argumentHint: "[history N]",
} as const;

export const WORKFLOW_BAND_FLAG_OFF = "Mission Control's workflow band is a preview that is turned off. Turn on Workflow band in Claude Code in Mission Control under Settings > Feature flags.";
export const WORKFLOW_BAND_UNAVAILABLE = "Mission Control's workflow band needs an interactive session.";
export const workflowBandOpened = (history: number): string =>
  `Workflow band open${history === WORKFLOW_BAND_HISTORY_DEFAULT ? "" : `, with the last ${history} finished run${history === 1 ? "" : "s"}`}. ←/→ run · ↑/↓ stage · tab round at an empty prompt.`;
export const WORKFLOW_BAND_CLOSED = "Workflow band closed.";

const POLL_MS = 3_000;

/** What the person chose: the run, stage, round and history. The fetched runs and detail live in the module: a reload fetches them again. */
const viewAtom = atom({ plugin: "mission-controller", key: "workflow-band" } as const, CLOSED_VIEW, { shape: "workflow-band-2" });

interface BandSession {
  fetcher: DaemonFetcher;
  sessionId: string;
  register: () => Promise<DaemonResult<HomeSessionRegistrationAnswer>>;
}

let session: BandSession | null = null;
let runs: BandRuns = NO_RUNS;
/** The chosen run's stages at the chosen round, as the daemon walked them. */
let detail: HomeDispatchWorkflowBandView | null = null;
/** Why the last poll failed, said in the band instead of its runs; null after one that answered. */
let problem: string | null = null;
/** True once a poll has answered, so an empty rotation reads as empty, not as loading. */
let loaded = false;
let poller: { cancel(): void } | null = null;
let inFlight = false;
/** A choice changed while a poll was out: one more poll follows it, so the choice is not drawn stale until the next tick. */
let again = false;
/** Whether the band's ring is on one of the band's own rows, which `ui.focus` reports and a key on the band reads. */
let ringOnBand = false;

/**
 * Binds the band to the session registered now. A band left open by a hot reload or a `/clear` polls
 * again; the registration that follows closes it if the preview has been turned off meanwhile.
 */
export async function startWorkflowBand($: EngineInterface, next: BandSession): Promise<void> {
  session = next;
  if ((await read($, viewAtom)).isOpen) await setOpen($, true);
}

export function stopWorkflowBand(): void {
  poller?.cancel();
  poller = null;
  session = null;
  runs = NO_RUNS;
  detail = null;
  problem = null;
  loaded = false;
  ringOnBand = false;
  again = false;
}

/** Every registration answer reports the preview; turned off while open, the band closes at once. */
export async function workflowBandRegistered($: EngineInterface, answer: HomeSessionRegistrationAnswer): Promise<void> {
  if (answer.workflowBand !== true && (await read($, viewAtom)).isOpen) await setOpen($, false);
}

function problemOf(result: Exclude<DaemonResult<unknown>, { kind: "ok" }>): string {
  switch (result.kind) {
    case "off": return WORKFLOW_BAND_FLAG_OFF;
    case "down": return "Mission Control is not answering.";
    case "unauthorized": return "Mission Control refused this session's token.";
    case "error": return result.message ?? `Mission Control answered ${result.status}.`;
  }
}

async function refresh($: EngineInterface): Promise<void> {
  const current = session;
  if (!current) return;
  if (inFlight) {
    again = true;
    return;
  }
  inFlight = true;
  try {
    const { isOpen, history } = await read($, viewAtom);
    if (!isOpen) return;
    const listed = await fetchWorkflowBandRuns(current.fetcher, { repoRoot: null, sessionId: current.sessionId, history });
    if (listed.kind !== "ok") {
      problem = problemOf(listed);
      if (listed.kind === "off") await setOpen($, false);
      return;
    }
    runs = { live: listed.value.runs, history: listed.value.history ?? [] };
    const { runId, round } = await read($, viewAtom);
    const tabs = allRuns(runs);
    const selected = tabs.find((run) => run.id === runId) ?? tabs[0];
    const answer = selected ? await fetchWorkflowBandView(current.fetcher, selected.id, selected.id === runId ? round : null) : null;
    // A run that ended between the two reads leaves the tab with no detail until the next poll drops it.
    detail = answer?.kind === "ok" ? answer.value : null;
    problem = null;
    loaded = true;
  } finally {
    inFlight = false;
    $.ui.invalidate("ui.render");
    if (again) {
      again = false;
      void refresh($);
    }
  }
}

async function setOpen($: EngineInterface, isOpen: boolean, history?: number): Promise<void> {
  await update($, viewAtom, (view) => (isOpen ? { ...view, isOpen, history: history ?? view.history } : CLOSED_VIEW));
  poller?.cancel();
  poller = null;
  ringOnBand = false;
  if (!isOpen) return;
  poller = $.clock.every(POLL_MS, () => void refresh($));
  await refresh($);
}

/**
 * `/mission-control-workflows [history N]`: alone it shows or hides the band, with the default history;
 * with `history N` it opens the band, or keeps it open, listing that many finished runs for this open.
 * The preview is read fresh from a registration, because flags apply live; turned off, it says so
 * plainly and opens nothing.
 */
export async function toggleWorkflowBand($: EngineInterface, args: string): Promise<{ text: string; exitCode?: number }> {
  const command = parseBandCommand(args);
  if (command.kind === "invalid") return { text: BAND_COMMAND_USAGE, exitCode: 2 };
  const current = session;
  if (!current) return { text: WORKFLOW_BAND_UNAVAILABLE, exitCode: 1 };
  if (command.kind === "toggle" && (await read($, viewAtom)).isOpen) {
    await setOpen($, false);
    return { text: WORKFLOW_BAND_CLOSED };
  }
  const answer = await current.register();
  if (answer.kind !== "ok") return { text: answer.kind === "off" ? WORKFLOW_BAND_FLAG_OFF : registrationFailedLine(answer), exitCode: 1 };
  if (answer.value.workflowBand !== true) return { text: WORKFLOW_BAND_FLAG_OFF, exitCode: 1 };
  const history = command.kind === "history" ? command.count : WORKFLOW_BAND_HISTORY_DEFAULT;
  await setOpen($, true, history);
  return { text: workflowBandOpened(history) };
}

async function currentBand($: EngineInterface): Promise<Band | null> {
  return buildBand(runs, detail, await read($, viewAtom));
}

async function moveRun($: EngineInterface, delta: number): Promise<void> {
  const band = await currentBand($);
  const tabs = allRuns(runs);
  if (!band || tabs.length < 2) return;
  const next = tabs[(band.index + delta + tabs.length) % tabs.length]!;
  await update($, viewAtom, (view) => ({ ...view, runId: next.id, stageIndex: null, round: null }));
  detail = null;
  void refresh($);
}

async function moveStage($: EngineInterface, delta: number): Promise<number | null> {
  const band = await currentBand($);
  if (!band?.stages || band.stage === null) return null;
  const at = Math.min(band.stages.length - 1, Math.max(0, band.stage + delta));
  await update($, viewAtom, (view) => ({ ...view, stageIndex: at }));
  return at;
}

async function cycleRounds($: EngineInterface, delta: number): Promise<void> {
  const band = await currentBand($);
  if (!band?.round) return;
  const round = cycleRound(band.rounds, band.round.number, delta);
  if (round === undefined || round === band.round.number) return;
  // The run's id is pinned with the round, so the round is never read against another run's.
  await update($, viewAtom, (view) => ({ ...view, runId: band.run.id, round, stageIndex: null }));
  void refresh($);
}

/** A key pressed at the prompt, as `ui.key` carries it. */
interface PromptKey {
  key: string;
  ctrl?: true;
  shift?: true;
  meta?: true;
}

/**
 * The band cannot take the keyboard by itself, so while it is open the prompt lends it the keys that do
 * nothing in an empty prompt box: the arrows and Tab. Letters and Esc stay the prompt's: `r` would eat
 * the first letter of a prompt, and Esc there interrupts a turn. True when the band took the key.
 */
export async function workflowBandPromptKey($: EngineInterface, e: PromptKey): Promise<boolean> {
  if (!["left", "right", "up", "down", "tab"].includes(e.key) || e.ctrl || e.meta || e.shift) return false;
  if (!(await read($, viewAtom)).isOpen) return false;
  if ((await $.prompt.read()).text !== "") return false;
  if (e.key === "left" || e.key === "right") await moveRun($, e.key === "left" ? -1 : 1);
  else if (e.key === "up" || e.key === "down") await moveStage($, e.key === "up" ? -1 : 1);
  else await cycleRounds($, 1);
  return true;
}

/** The band's keys while its ring is on one of its rows. True when the band took the key. */
export async function workflowBandKey($: EngineInterface, e: { key: string; requestId: string }): Promise<boolean> {
  if (!ringOnBand || !(await read($, viewAtom)).isOpen) return false;
  if (e.key === "left" || e.key === "right") await moveRun($, e.key === "left" ? -1 : 1);
  else if (e.key === "r" || e.key === "R") await cycleRounds($, e.key === "r" ? 1 : -1);
  else if (e.key === "up" || e.key === "down") {
    const at = await moveStage($, e.key === "up" ? -1 : 1);
    // The selected row is the focus ring: it follows the arrows.
    if (at !== null) await $.ui.focus({ requestId: e.requestId, key: `${WORKFLOW_BAND_STAGE_KEY}${at}` }).catch(() => undefined);
  } else if (e.key === "escape") await setOpen($, false);
  else return false;
  return true;
}

/** The ring landing on a stage row selects that stage, so a click or Tab and the arrows agree. */
export async function workflowBandFocus($: EngineInterface, element: string | undefined): Promise<void> {
  ringOnBand = element?.startsWith(`${WORKFLOW_BAND_KEY}:`) === true;
  const at = element?.startsWith(WORKFLOW_BAND_STAGE_KEY) ? Number(element.slice(WORKFLOW_BAND_STAGE_KEY.length)) : Number.NaN;
  if (Number.isInteger(at)) await update($, viewAtom, (view) => (view.stageIndex === at ? view : { ...view, stageIndex: at }));
}

/** The band, or null while it is closed. */
export async function renderWorkflowBand($: EngineInterface, ui: WorkflowBandElements, size: Omit<WorkflowBandFrame, "isFocused">): Promise<RenderElement | null> {
  const view = await read($, viewAtom);
  if (!view.isOpen || !session) return null;
  const band = buildBand(runs, detail, view);
  // The draw is pure and its elements are the engine's, so what it builds is the engine's element.
  return drawWorkflowBand(ui, { ...size, isFocused: ringOnBand }, { band, runs, problem, loaded }, (stage) => void update($, viewAtom, (v) => ({ ...v, stageIndex: stage }))) as RenderElement;
}

