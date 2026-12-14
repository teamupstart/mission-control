import { atom, read, update } from "claude-code";
import type { EngineInterface, PluginState, RenderElement, ShapedValue } from "claude-code";
import type { HomeDispatchLaunchContextSection } from "@shared/home-dispatch.ts";
import { KEEP } from "./launcher-card.ts";
import { drawBand, hasSomethingToShow, type BandElements } from "./launch-band-draw.ts";

export { ADDED_COMMAND } from "./launch-band-draw.ts";

export type { BandElements } from "./launch-band-draw.ts";

/**
 * The "Added by Mission Control" band under a dispatched worker's task row in the home session. This
 * file holds the plugin state and the `ToolUse` hook's logic; `launch-band-draw.ts` is the pure
 * drawing. The worker's session id is learned in one place: the confirm result, recorded by the tool
 * run under its `tool_use_id` (`recordWorkerSession`). A row with no record (a task that did not
 * start, an older daemon, a resumed transcript) draws as Claude Code draws it, and so does a row
 * whose read failed.
 */

type Stored = ShapedValue<PluginState["mission-controller"]["launch-band"]>;

/** The worker per tool call, what was read for each worker (`null`: the read failed), and the bands that are open. */
export type BandState = Stored;
export const EMPTY_BAND_STATE: BandState = { workers: {}, contexts: {}, open: [] };

const bandAtom = atom({ plugin: "mission-controller", key: "launch-band" } as const, EMPTY_BAND_STATE, { shape: "launch-band-1" });

function capped<T>(record: Readonly<Record<string, T>>, key: string, value: T): Record<string, T> {
  const next = { ...record, [key]: value };
  for (const old of Object.keys(next).slice(0, Math.max(0, Object.keys(next).length - KEEP))) delete next[old];
  return next;
}

export const withWorker = (state: BandState, toolUseId: string, workerSessionId: string): BandState => ({ ...state, workers: capped(state.workers, toolUseId, workerSessionId) });
export const withContext = (state: BandState, workerSessionId: string, sections: readonly HomeDispatchLaunchContextSection[] | null): BandState => ({
  ...state,
  contexts: capped(state.contexts, workerSessionId, sections === null ? null : [...sections]),
});
export const withToggledBand = (state: BandState, toolUseId: string): BandState => ({
  ...state,
  open: state.open.includes(toolUseId) ? state.open.filter((id) => id !== toolUseId) : [...state.open, toolUseId].slice(-KEEP),
});

/** The parts of a `ToolUse` row the band reads. */
export interface BandRow {
  toolUseId: string;
  isExpanded: boolean;
  isRunning: boolean;
  isErrored: boolean;
  isInterrupted: boolean;
}

/** Reads one worker's sections, or `null` when it cannot be read. */
export type SectionReader = (workerSessionId: string) => Promise<readonly HomeDispatchLaunchContextSection[] | null>;

const reading = new Set<string>();

async function readOnce($: EngineInterface, workerSessionId: string, readSections: SectionReader): Promise<void> {
  if (reading.has(workerSessionId)) return;
  reading.add(workerSessionId);
  try {
    const sections = await readSections(workerSessionId).catch(() => null);
    await update($, bandAtom, (stored) => withContext(stored, workerSessionId, sections));
  } catch {
    // Display only: the row stays as it is.
  } finally {
    reading.delete(workerSessionId);
  }
}

/** Records the worker a started task got, keyed by the call that started it. Display only: a failure never reaches the call. */
export async function recordWorkerSession($: EngineInterface, toolUseId: string, workerSessionId: string): Promise<void> {
  if (toolUseId === "" || workerSessionId === "") return;
  await update($, bandAtom, (stored) => withWorker(stored, toolUseId, workerSessionId)).catch(() => undefined);
}

/**
 * `row` is what was drawn for the call; the band goes directly under it. Anything else returns `row`
 * untouched: Ctrl+O and `--verbose` draw the row in full, a call still running, failed or interrupted
 * has no worker to describe, no recorded worker means no source for the id, and a read that failed
 * (or has not finished: it starts here, once, and the row redraws when it lands) adds nothing.
 */
export async function withLaunchBand($: EngineInterface, ui: BandElements, row: RenderElement, view: BandRow, readSections: SectionReader): Promise<RenderElement> {
  try {
    if (view.isExpanded || view.isRunning || view.isErrored || view.isInterrupted) return row;
    const stored = await read($, bandAtom);
    const worker = stored.workers[view.toolUseId];
    if (worker === undefined) return row;
    const sections = stored.contexts[worker];
    if (sections === undefined) {
      void readOnce($, worker, readSections);
      return row;
    }
    if (sections === null || !hasSomethingToShow(sections)) return row;
    const open = stored.open.includes(view.toolUseId);
    const band = drawBand(ui, sections, open, () => void update($, bandAtom, (s) => withToggledBand(s, view.toolUseId)).catch(() => undefined)) as RenderElement;
    return ui.Box({ key: "mission-control-launch", flexDirection: "column", children: [row, band] }) as RenderElement;
  } catch {
    return row;
  }
}

export const NOTHING_ADDED = "No task started in this session has anything from Mission Control to show yet.";
export const BAND_OPENED = "Showing what Mission Control added to the latest task, under its row.";
export const BAND_CLOSED = "Hid what Mission Control added to the latest task.";

/**
 * `/mission-control-added`: opens or closes the band of the latest started task whose read has landed
 * and has something to show. The keyboard path for a terminal that takes no mouse clicks.
 */
export async function toggleLatestBand($: EngineInterface): Promise<{ text: string }> {
  try {
    const stored = await read($, bandAtom);
    const latest = Object.keys(stored.workers).reverse().find((toolUseId) => {
      const sections = stored.contexts[stored.workers[toolUseId]!];
      return sections !== undefined && sections !== null && hasSomethingToShow(sections);
    });
    if (latest === undefined) return { text: NOTHING_ADDED };
    const wasOpen = stored.open.includes(latest);
    await update($, bandAtom, (s) => withToggledBand(s, latest));
    return { text: wasOpen ? BAND_CLOSED : BAND_OPENED };
  } catch {
    return { text: NOTHING_ADDED };
  }
}
