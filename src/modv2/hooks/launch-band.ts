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
  if (workerSessionId === "" || reading.has(workerSessionId)) return;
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

/**
 * Records a started task under the call that started it. `workerSessionId` is `""` when the daemon named
 * no session: the task still counts as the newest started one, with nothing to read. Display only: a
 * failure never reaches the call.
 */
export async function recordWorkerSession($: EngineInterface, toolUseId: string, workerSessionId: string): Promise<void> {
  if (toolUseId === "") return;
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
    // No worker: the call was not recorded, or the task started without the daemon naming a session.
    if (worker === undefined || worker === "") return row;
    const sections = stored.contexts[worker];
    if (sections === undefined) {
      void readOnce($, worker, readSections);
      return row;
    }
    if (sections === null || !hasSomethingToShow(sections)) return row;
    const open = stored.open.includes(view.toolUseId);
    const band = drawBand(ui, sections, open, () => void update($, bandAtom, (s) => withToggledBand(s, view.toolUseId)).catch(() => undefined), Object.keys(stored.workers).indexOf(view.toolUseId) + 1) as RenderElement;
    return ui.Box({ key: "mission-control-launch", flexDirection: "column", children: [row, band] }) as RenderElement;
  } catch {
    return row;
  }
}

export const NOTHING_ADDED = "No task started in this session has anything from Mission Control to show yet.";
export const STILL_READING = "Mission Control is still reading what it added to that task. Try again in a moment.";
export const UNAVAILABLE = "What Mission Control added to that task could not be read, so there is nothing to show for it.";
export const BAND_OPENED = "Showing what Mission Control added to that task, under its row.";
export const BAND_CLOSED = "Hid what Mission Control added to that task.";
export const usageLine = (count: number): string => `Usage: /${"mission-control-added"} [task number from 1 to ${count}]. With no number it acts on the newest task.`;

/**
 * `/mission-control-added [n]`: opens or closes the band of the nth started task (the number each band's
 * own line names), or of the newest when none is given. The keyboard path for a terminal that takes no
 * mouse clicks. A task still being read, or with nothing to show, is said so and no other band changes.
 */
export async function toggleBand($: EngineInterface, args: string): Promise<{ text: string }> {
  try {
    const stored = await read($, bandAtom);
    const tasks = Object.keys(stored.workers);
    if (tasks.length === 0) return { text: NOTHING_ADDED };
    const word = args.trim();
    if (word !== "" && !/^[1-9]\d*$/.test(word)) return { text: usageLine(tasks.length) };
    const picked = word === "" ? tasks.at(-1) : tasks[Number(word) - 1];
    if (picked === undefined) return { text: usageLine(tasks.length) };
    const worker = stored.workers[picked]!;
    const sections = worker === "" ? null : stored.contexts[worker];
    if (sections === undefined) return { text: STILL_READING };
    if (sections === null || !hasSomethingToShow(sections)) return { text: UNAVAILABLE };
    const wasOpen = stored.open.includes(picked);
    await update($, bandAtom, (s) => withToggledBand(s, picked));
    return { text: wasOpen ? BAND_CLOSED : BAND_OPENED };
  } catch {
    return { text: NOTHING_ADDED };
  }
}
