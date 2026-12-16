import type { PluginState, ShapedValue } from "claude-code";
import type { HomeDispatchLaunchContextSection } from "@shared/home-dispatch.ts";

/**
 * The band's plugin state as pure functions (no engine import), so the retention rules are tested under
 * node. `numbers` gives each recorded task the number it was started under (`issued` counts them), which
 * never changes while the task is kept. `workers` is the capped record; `contexts` holds only what the recorded workers need, so a
 * worker still recorded never loses its read (a failed one included, which would otherwise be retried
 * on every redraw), and a late read for a worker that has been dropped is ignored.
 */

/** How many started tasks the band keeps. */
export const KEEP = 40;

type Stored = ShapedValue<PluginState["mission-controller"]["launch-band"]>;

/** The worker per tool call, what was read for each worker (`null`: the read failed), and the bands that are open. */
export type BandState = Stored;
export const EMPTY_BAND_STATE: BandState = { workers: {}, contexts: {}, open: [], numbers: {}, issued: 0 };

function capped<T>(record: Readonly<Record<string, T>>, key: string, value: T): Record<string, T> {
  const next = { ...record, [key]: value };
  for (const old of Object.keys(next).slice(0, Math.max(0, Object.keys(next).length - KEEP))) delete next[old];
  return next;
}

/** Records the worker for a call. A worker no recorded call names any longer takes its read with it, and its open flag. */
export function withWorker(state: BandState, toolUseId: string, workerSessionId: string): BandState {
  const workers = capped(state.workers, toolUseId, workerSessionId);
  // A task keeps the number it was given when it started, however many are dropped after it: the command
  // printed in the terminal's history names that number for as long as the task is kept.
  const issued = toolUseId in state.numbers ? state.issued : state.issued + 1;
  const numbers = Object.fromEntries(Object.keys(workers).map((id) => [id, state.numbers[id] ?? issued]));
  const kept = new Set(Object.values(workers));
  const contexts = Object.fromEntries(Object.entries(state.contexts).filter(([worker]) => kept.has(worker)));
  return { ...state, workers, contexts, numbers, issued, open: state.open.filter((id) => id in workers) };
}

/** Stores a worker's read. Ignored for a worker no recorded call names: its row is gone, so the late answer has no home. */
export function withContext(state: BandState, workerSessionId: string, sections: readonly HomeDispatchLaunchContextSection[] | null): BandState {
  if (!Object.values(state.workers).includes(workerSessionId)) return state;
  return { ...state, contexts: { ...state.contexts, [workerSessionId]: sections === null ? null : [...sections] } };
}

export const withToggledBand = (state: BandState, toolUseId: string): BandState => ({
  ...state,
  open: state.open.includes(toolUseId) ? state.open.filter((id) => id !== toolUseId) : [...state.open, toolUseId].slice(-KEEP),
});
