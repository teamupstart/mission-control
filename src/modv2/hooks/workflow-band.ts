import { atom, read, update } from "claude-code";
import type { EngineInterface, RenderElement, UiFocusOrigin } from "claude-code";
import { WORKFLOW_BAND_HISTORY_DEFAULT, type HomeDispatchWorkflowBandView } from "@shared/home-dispatch-workflow-band.ts";
import type { HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import { fetchWorkflowBandRuns, fetchWorkflowBandView, type DaemonResult } from "../../mod/client.ts";
import { exclusively } from "./band-lock.ts";
import type { DaemonFetcher } from "./daemon.ts";
import { registrationFailedLine } from "./launcher-command.ts";
import { BAND_COMMAND_USAGE, CLOSED_VIEW, NO_RUNS, allRuns, bandKeyChange, buildBand, parseBandCommand, type Band, type BandChange, type BandKey, type BandRuns } from "./workflow-band-model.ts";
import { WORKFLOW_BAND_KEY, WORKFLOW_BAND_STAGE_KEY, drawWorkflowBand, stageChosenByFocus, type WorkflowBandElements, type WorkflowBandFrame } from "./workflow-band-draw.ts";

/**
 * The workflow band (`/mission-control-workflows [history N]`): an on-demand band above the prompt that
 * cycles the open workflow runs of live sessions, then the newest finished runs (3 unless `history N`
 * says otherwise), and shows each stage of the chosen run, its rounds, and the commands and model calls
 * each stage ran. It is part of Headless mode, and it polls the daemon only while it is open.
 *
 * Its own row of keys: ←/→ run, ↑/↓ stage, `r`/`R` round, Esc close, on the band once the ring is on it
 * (Claude Code's `abovePrompt:focus` chord or a click), and the arrows and Tab at an empty prompt, where
 * the band takes a key only when it moves something.
 */

export const WORKFLOW_BAND_COMMAND = {
  name: "mission-control-workflows",
  description: "Show or hide Mission Control's workflow runs above the prompt",
  argumentHint: "[history N]",
} as const;

export const WORKFLOW_BAND_FLAG_OFF = "Mission Control's workflow band is part of Headless mode, a preview that is turned off. Turn on Headless mode in Mission Control under Settings > Feature flags, then try again.";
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
 * Binds the band to the session being registered, and nothing more: it calls the daemon only once that
 * session is registered (`workflowBandRegistered`), or the daemon would refuse it. A band left open by a
 * hot reload or a `/clear` resumes then.
 */
export function startWorkflowBand(next: BandSession): void {
  session = next;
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

/**
 * Every registration answer: Headless mode turned off while the band is open closes it at once; an
 * answer of ok with the band open and not polling (a reload or a `/clear` left it so) resumes it. The
 * resume does not wait for the daemon, so the session hook that registered is never held up by the band.
 */
export async function workflowBandRegistered($: EngineInterface, answer: DaemonResult<HomeSessionRegistrationAnswer>): Promise<void> {
  if (answer.kind === "off") {
    if ((await read($, viewAtom)).isOpen) await setOpen($, false);
    return;
  }
  if (answer.kind !== "ok" || poller || !session || !(await read($, viewAtom)).isOpen) return;
  startPolling($);
  void refresh($);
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
    if (session !== current || !isOpen) return;
    const listed = await fetchWorkflowBandRuns(current.fetcher, { repoRoot: null, sessionId: current.sessionId, history });
    // The band may have moved to another session while the daemon answered: that answer is not this band's.
    if (session !== current) return;
    if (listed.kind !== "ok") {
      problem = problemOf(listed);
      if (listed.kind === "off") await setOpen($, false);
      return;
    }
    runs = { live: listed.value.runs, history: listed.value.history ?? [] };
    const { isOpen: stillOpen, runId, round } = await read($, viewAtom);
    // Closed while the daemon answered, or the session ended while this read waited: nothing of the answer is kept.
    if (session !== current || !stillOpen) return;
    const tabs = allRuns(runs);
    const selected = tabs.find((run) => run.id === runId) ?? tabs[0];
    loaded = true;
    // The chosen run is gone and another stands in: the round and stage chosen were that run's, not this one's.
    if (selected && selected.id !== runId) await update($, viewAtom, (view) => ({ ...view, runId: selected.id, stageIndex: null, round: null }));
    if (!selected) {
      detail = null;
      problem = null;
      return;
    }
    const answer = await fetchWorkflowBandView(current.fetcher, { sessionId: current.sessionId, runId: selected.id, round: selected.id === runId ? round : null });
    // The same holds across this answer: a band closed meanwhile keeps no stages and says nothing of a problem.
    const { isOpen: openAfterView } = await read($, viewAtom);
    if (session !== current || !openAfterView) return;
    if (answer.kind === "ok") {
      detail = answer.value;
      problem = null;
      return;
    }
    // The list stands; the run's stages say why they are missing. What was drawn of this run stays, as stale.
    problem = problemOf(answer);
    if (detail?.runId !== selected.id) detail = null;
    if (answer.kind === "off") await setOpen($, false);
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
  startPolling($);
  await refresh($);
}

/** Polls every few seconds while the band is open. The caller fetches the first time. */
function startPolling($: EngineInterface): void {
  poller?.cancel();
  poller = $.clock.every(POLL_MS, () => void refresh($));
}

/** Whether the band can open in this session: Headless mode registered it, so the banner offers Workflows. */
export function workflowBandAvailable(): boolean {
  return session !== null;
}

/**
 * `/mission-control-workflows [history N]`: alone it shows or hides the band, with the default history;
 * with `history N` it opens the band, or keeps it open, listing that many finished runs for this open.
 * Headless mode is read fresh from a registration, because flags apply live; turned off, it says so
 * plainly and opens nothing.
 */
export function toggleWorkflowBand($: EngineInterface, args: string, beforeOpen: () => Promise<void> = async () => undefined): Promise<{ text: string; exitCode?: number }> {
  return exclusively(() => toggleWorkflowBandNow($, args, beforeOpen));
}

async function toggleWorkflowBandNow($: EngineInterface, args: string, beforeOpen: () => Promise<void>): Promise<{ text: string; exitCode?: number }> {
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
  // The retro band shares the space above the prompt, so it closes first: one band at a time.
  await beforeOpen();
  const history = command.kind === "history" ? command.count : WORKFLOW_BAND_HISTORY_DEFAULT;
  await setOpen($, true, history);
  return { text: workflowBandOpened(history) };
}

/** Closes the band, as `/mission-control-retros` does before it opens: one band is above the prompt at a time. */
export async function closeWorkflowBand($: EngineInterface): Promise<void> {
  if ((await read($, viewAtom)).isOpen) await setOpen($, false);
}

async function currentBand($: EngineInterface): Promise<Band | null> {
  return buildBand(runs, detail, await read($, viewAtom));
}

/** Applies what a key changed. A run or round the daemon has not walked yet is fetched at once. */
async function applyChange($: EngineInterface, change: BandChange): Promise<void> {
  switch (change.kind) {
    case "run":
      await update($, viewAtom, (view) => ({ ...view, runId: change.runId, stageIndex: null, round: null }));
      detail = null;
      void refresh($);
      return;
    case "stage":
      await update($, viewAtom, (view) => ({ ...view, stageIndex: change.index }));
      return;
    case "round": {
      // The run's id is pinned with the round, so the round is never read against another run's.
      const band = await currentBand($);
      await update($, viewAtom, (view) => ({ ...view, runId: band?.run.id ?? view.runId, round: change.round, stageIndex: null }));
      void refresh($);
      return;
    }
  }
}

/** Works out what `key` changes in the band now, and applies it. Null when it changes nothing. */
async function takeKey($: EngineInterface, key: BandKey): Promise<BandChange | null> {
  const change = bandKeyChange(await currentBand($), allRuns(runs), key);
  if (change) await applyChange($, change);
  return change;
}

/** A key pressed at the prompt, as `ui.key` carries it. */
interface PromptKey {
  key: string;
  ctrl?: true;
  shift?: true;
  meta?: true;
}

const PROMPT_KEYS: Readonly<Record<string, BandKey>> = { left: "left", right: "right", up: "up", down: "down", tab: "tab" };

/**
 * The band cannot take the keyboard by itself, so while it is open the prompt lends it the keys that do
 * nothing in an empty prompt box: the arrows and Tab. It takes one only when the key moves something (a
 * run, a stage, a round); otherwise the key stays the prompt's, so ↑ still recalls history. Letters and
 * Esc stay the prompt's: `r` would eat the first letter of a prompt, and Esc there interrupts a turn.
 * True when the band took the key.
 */
export async function workflowBandPromptKey($: EngineInterface, e: PromptKey): Promise<boolean> {
  const key = PROMPT_KEYS[e.key];
  if (!key || e.ctrl || e.meta || e.shift) return false;
  if (!(await read($, viewAtom)).isOpen) return false;
  if ((await $.prompt.read()).text !== "") return false;
  return (await takeKey($, key)) !== null;
}

/** The band's keys while its ring is on one of its rows. True when the band took the key. */
export async function workflowBandKey($: EngineInterface, e: { key: string; requestId: string }): Promise<boolean> {
  if (!ringOnBand || !(await read($, viewAtom)).isOpen) return false;
  if (e.key === "left" || e.key === "right" || e.key === "r" || e.key === "R") await takeKey($, e.key);
  else if (e.key === "up" || e.key === "down") {
    const change = await takeKey($, e.key);
    // The selected row is the focus ring: it follows the arrows.
    if (change?.kind === "stage") await $.ui.focus({ requestId: e.requestId, key: `${WORKFLOW_BAND_STAGE_KEY}${change.index}` }).catch(() => undefined);
  } else if (e.key === "escape") await setOpen($, false);
  else return false;
  return true;
}

/**
 * The ring landing on a stage row selects that stage, so a click or Tab and the arrows agree. Only the
 * person's move does: the lit stage takes the ring by itself (`autoFocus`) and the arrows already chose
 * theirs, both as a plugin's, and neither is a choice to pin, or the band would stop following the run.
 */
export async function workflowBandFocus($: EngineInterface, element: string | undefined, origin: UiFocusOrigin): Promise<void> {
  ringOnBand = element?.startsWith(`${WORKFLOW_BAND_KEY}:`) === true;
  const at = stageChosenByFocus(element, origin);
  if (at !== null) await update($, viewAtom, (view) => (view.stageIndex === at ? view : { ...view, stageIndex: at }));
}

/** The band, or null while it is closed. */
export async function renderWorkflowBand($: EngineInterface, ui: WorkflowBandElements, size: Omit<WorkflowBandFrame, "isFocused">): Promise<RenderElement | null> {
  const view = await read($, viewAtom);
  if (!view.isOpen || !session) return null;
  const band = buildBand(runs, detail, view);
  // The draw is pure and its elements are the engine's, so what it builds is the engine's element.
  return drawWorkflowBand(ui, { ...size, isFocused: ringOnBand }, { band, runs, problem, loaded }, (stage) => void update($, viewAtom, (v) => ({ ...v, stageIndex: stage }))) as RenderElement;
}

