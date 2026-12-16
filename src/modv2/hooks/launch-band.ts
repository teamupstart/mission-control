import { atom, read, update } from "claude-code";
import type { EngineInterface, RenderElement } from "claude-code";
import type { HomeDispatchLaunchContextSection } from "@shared/home-dispatch.ts";
import { EMPTY_BAND_STATE, withContext, withToggledBand, withWorker } from "./launch-band-state.ts";
import { detailsText, drawBand, hasSomethingToShow, type BandElements } from "./launch-band-draw.ts";

export { ADDED_COMMAND } from "./launch-band-draw.ts";

export type { BandElements } from "./launch-band-draw.ts";
export { EMPTY_BAND_STATE, withContext, withToggledBand, withWorker, type BandState } from "./launch-band-state.ts";

/**
 * The "Added by Mission Control" band under a dispatched worker's task row in the home session. This
 * file holds the plugin state and the `ToolUse` hook's logic; `launch-band-draw.ts` is the pure
 * drawing. The worker's session id is recorded under the call's `tool_use_id` by `recordWorkerSession`;
 * nothing calls it since `start_dispatch` was retired, so a task started with `mctl run` has no record yet. A row with no record (a task that did not
 * start, an older daemon, a resumed transcript) draws as Claude Code draws it, and so does a row
 * whose read failed.
 */

const bandAtom = atom({ plugin: "mission-controller", key: "launch-band" } as const, EMPTY_BAND_STATE, { shape: "launch-band-2" });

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

/** The reads under way, by worker, so a second asker waits for the one already running instead of starting another. */
const reading = new Map<string, Promise<void>>();

function readOnce($: EngineInterface, workerSessionId: string, readSections: SectionReader): Promise<void> {
  if (workerSessionId === "") return Promise.resolve();
  const running = reading.get(workerSessionId);
  if (running !== undefined) return running;
  const started = (async () => {
    try {
      const sections = await readSections(workerSessionId).catch(() => null);
      await update($, bandAtom, (stored) => withContext(stored, workerSessionId, sections));
    } catch {
      // Display only: the row stays as it is.
    } finally {
      reading.delete(workerSessionId);
    }
  })();
  reading.set(workerSessionId, started);
  return started;
}

/**
 * How long the tool run waits for a started task's read before it answers. A classic terminal prints a
 * finished row to its own history, where a band that arrives later cannot be added, so the read is
 * done while the call is still running, and the row's first completed draw already has its band. Past
 * this the call answers anyway (the read goes on, and a fullscreen or a later redraw gains the band).
 */
export const FIRST_DRAW_WAIT_MS = 2_000;

async function settleWithin($: EngineInterface, work: Promise<void>, ms: number): Promise<void> {
  let timer: { cancel: () => void } | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = $.clock.after(ms, () => resolve());
  });
  try {
    await Promise.race([work, deadline]);
  } finally {
    timer?.cancel();
  }
}

/** Reads a started task's launch context now, within `FIRST_DRAW_WAIT_MS`, so its row is drawn with the band the first time. */
export async function readLaunchContextNow($: EngineInterface, workerSessionId: string, readSections: SectionReader): Promise<void> {
  if (workerSessionId === "") return;
  await settleWithin($, readOnce($, workerSessionId, readSections), FIRST_DRAW_WAIT_MS).catch(() => undefined);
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
      // Normally read already, when the tool ran (`readLaunchContextNow`). A row that missed it asks now.
      void readOnce($, worker, readSections);
      return row;
    }
    if (sections === null || !hasSomethingToShow(sections)) return row;
    const open = stored.open.includes(view.toolUseId);
    const band = drawBand(ui, sections, open, () => void update($, bandAtom, (s) => withToggledBand(s, view.toolUseId)).catch(() => undefined), stored.numbers[view.toolUseId] ?? 0) as RenderElement;
    return ui.Box({ key: "mission-control-launch", flexDirection: "column", children: [row, band] }) as RenderElement;
  } catch {
    return row;
  }
}

export const NOTHING_ADDED = "No task started in this session has anything from Mission Control to show yet.";
export const STILL_READING = "Mission Control is still reading what it added to that task. Try again in a moment.";
export const UNAVAILABLE = "What Mission Control added to that task could not be read, so there is nothing to show for it.";
export const usageLine = (first: number, last: number): string => `Usage: /mission-control-added [task number${first === last ? ` ${last}` : ` from ${first} to ${last}`}]. With no number it acts on the newest task.`;
export const expiredLine = (n: number, first: number): string => `Task ${n} is no longer kept: only the most recent started tasks are, and the oldest now is task ${first}.`;

/** What the command answers: text for the person alone. */
export interface DetailsOutput {
  text: string;
  isTextDisplayOnly: true;
}

/**
 * `/mission-control-added [n]`: prints what Mission Control added to the nth started task (the number its
 * band's line names), or the newest when none is given. The keyboard path for a terminal that takes no
 * mouse clicks. It prints, rather than opening the band, because a row already printed to the terminal's
 * history cannot be redrawn. A task whose read has not started (its row was drawn expanded, so the band
 * never asked) is read now. A task still being read, or with nothing to show, is said so.
 */
export async function showDetails($: EngineInterface, args: string, readSections: SectionReader): Promise<DetailsOutput> {
  // The details are the worker's own instructions and context, which the home model never received.
  // `isTextDisplayOnly` keeps the printed row out of every request, so a later turn cannot send it to the home session's provider.
  const text = await detailsFor($, args, readSections);
  return { text, isTextDisplayOnly: true };
}

async function detailsFor($: EngineInterface, args: string, readSections: SectionReader): Promise<string> {
  try {
    const stored = await read($, bandAtom);
    const tasks = Object.entries(stored.numbers).sort((x, y) => x[1] - y[1]);
    if (tasks.length === 0) return NOTHING_ADDED;
    const first = tasks[0]![1];
    const last = tasks.at(-1)![1];
    const word = args.trim();
    if (word !== "" && !/^[1-9]\d*$/.test(word)) return usageLine(first, last);
    const wanted = word === "" ? last : Number(word);
    const picked = tasks.find(([, n]) => n === wanted)?.[0];
    if (picked === undefined) return wanted < first ? expiredLine(wanted, first) : usageLine(first, last);
    const worker = stored.workers[picked]!;
    if (worker === "") return UNAVAILABLE;
    let sections = stored.contexts[worker];
    if (sections === undefined) {
      // No read in flight is the common case here: start it and wait for it. One already running is left to finish.
      await readOnce($, worker, readSections);
      sections = (await read($, bandAtom)).contexts[worker];
    }
    if (sections === undefined) return STILL_READING;
    if (sections === null || !hasSomethingToShow(sections)) return UNAVAILABLE;
    return detailsText(sections);
  } catch {
    return NOTHING_ADDED;
  }
}

/** A conversation swap (`/clear`, `/resume`, a rewind): no earlier conversation's task is addressable by the command. */
export async function resetBands($: EngineInterface): Promise<void> {
  await update($, bandAtom, () => EMPTY_BAND_STATE).catch(() => undefined);
}
