import { atom, read, update } from "claude-code";
import type { EngineInterface, RenderElement } from "claude-code";
import type { HomeDispatchLaunchContextSection } from "@shared/home-dispatch.ts";
import { EMPTY_BAND_STATE, withContext, withToggledBand, withWorker } from "./launch-band-state.ts";
import { drawBand, hasSomethingToShow, type BandElements } from "./launch-band-draw.ts";

export { ADDED_COMMAND } from "./launch-band-draw.ts";

export type { BandElements } from "./launch-band-draw.ts";
export { EMPTY_BAND_STATE, withContext, withToggledBand, withWorker, type BandState } from "./launch-band-state.ts";

/**
 * The "Added by Mission Control" band under a dispatched worker's task row in the home session. This
 * file holds the plugin state and the `ToolUse` hook's logic; `launch-band-draw.ts` is the pure
 * drawing. The worker's session id is learned in one place: the confirm result, recorded by the tool
 * run under its `tool_use_id` (`recordWorkerSession`). A row with no record (a task that did not
 * start, an older daemon, a resumed transcript) draws as Claude Code draws it, and so does a row
 * whose read failed.
 */

const bandAtom = atom({ plugin: "mission-controller", key: "launch-band" } as const, EMPTY_BAND_STATE, { shape: "launch-band-1" });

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
export const STILL_READING = "Mission Control is still reading what it added to the latest task. Try again in a moment.";
export const LATEST_UNAVAILABLE = "What Mission Control added to the latest task could not be read, so there is nothing to show for it.";
export const BAND_OPENED = "Showing what Mission Control added to the latest task, under its row.";
export const BAND_CLOSED = "Hid what Mission Control added to the latest task.";

/**
 * `/mission-control-added`: opens or closes the band of the newest started task. The keyboard path for
 * a terminal that takes no mouse clicks. When the newest task has nothing to show yet (still being
 * read, failed, or empty) it says so and leaves every older task's band as it was.
 */
export async function toggleLatestBand($: EngineInterface): Promise<{ text: string }> {
  try {
    const stored = await read($, bandAtom);
    const latest = Object.keys(stored.workers).at(-1);
    if (latest === undefined) return { text: NOTHING_ADDED };
    const sections = stored.contexts[stored.workers[latest]!];
    if (sections === undefined) return { text: STILL_READING };
    if (sections === null || !hasSomethingToShow(sections)) return { text: LATEST_UNAVAILABLE };
    const wasOpen = stored.open.includes(latest);
    await update($, bandAtom, (s) => withToggledBand(s, latest));
    return { text: wasOpen ? BAND_CLOSED : BAND_OPENED };
  } catch {
    return { text: NOTHING_ADDED };
  }
}
