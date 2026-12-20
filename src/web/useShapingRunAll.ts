import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./lib/api.ts";
import {
  runAllTargets,
  shapingList,
  shapingRunKey,
  type ShapingRunAllResult,
  type ShapingRunTarget,
} from "./lib/shaping-settings.ts";

/**
 * Settings > Task shaping's Run all, held once per window above the Settings panel, so its
 * results survive a switch to another category and back. Nothing is stored: a reload starts
 * again with no results.
 */
export interface ShapingRunAll {
  /** The repository every run in the next Run all is pointed at. */
  repository: string;
  setRepository: (repository: string) => void;
  running: boolean;
  /** The id of the shaper running now, or null. */
  current: string | null;
  /** The latest result for each shaper, by id. Each names the definition it ran (`shapingRunKey`). */
  results: Readonly<Record<string, ShapingRunAllResult>>;
  /** Why the last Run all could not start, such as the shaper list not being read, or null. */
  problem: string | null;
  /** Dry-runs every switched-on shaper that can run, one at a time, against `repository`. */
  start: () => void;
  /** Stops the run in progress. The shaper running now is aborted, and no later one starts. */
  stop: () => void;
}

/** Run all as a window without its provider holds it: nothing to run, nothing run. */
export const RUN_ALL_IDLE: ShapingRunAll = {
  repository: "", setRepository: () => {}, running: false, current: null, results: {}, problem: null, start: () => {}, stop: () => {},
};

/**
 * The switched-on shapers as the daemon holds them now, read afresh: the panel that drew the
 * list may be gone by the time a later row's turn comes, and a row's revision or manifest is
 * read as its own run starts, never when Run all was clicked.
 */
async function currentTargets(signal?: AbortSignal): Promise<ShapingRunTarget[] | null> {
  // Stop aborts a read still in flight, so a slow daemon never holds Run all open after Stop.
  const reply = await api.getShaping(signal);
  if (!reply.ok || !reply.config) return null;
  // A folder shaper only against a daemon that says it binds the dry run to the manifest.
  return runAllTargets(shapingList(reply.config, Array.isArray(reply.discovered) ? reply.discovered : []), new Set(), reply.dryRunManifest === true).targets;
}

/** What one Run all reads and calls, so the sequence can run without a window. */
export interface RunAllSteps {
  /** The switched-on shapers that can run now, or null when they cannot be read. Aborted by Stop. */
  readTargets: (signal: AbortSignal) => Promise<ShapingRunTarget[] | null>;
  /** One dry run, as `api.testShaper` answers it. */
  test: (request: { id: string; repository: string; prompt: string } & ShapingRunTarget["binding"], signal: AbortSignal) =>
    ReturnType<typeof api.testShaper>;
  /** Records a shaper's latest result. */
  put: (id: string, result: ShapingRunAllResult) => void;
  /** Says which shaper is running now. */
  setCurrent: (id: string | null) => void;
  /** Says why the run could not start at all. */
  fail: (problem: string) => void;
}

/** What Run all says when it cannot read the shaper list to start from. */
export const RUN_ALL_LIST_UNREAD = "The shapers could not be read from Mission Control, so nothing was run. Try Run all again.";

/** What a shaper's line says when its own definition could not be read as its turn came. */
export const RUN_ALL_SHAPER_UNREAD = "Its definition could not be read from Mission Control as its turn came, so it was not run.";

/**
 * Runs every switched-on shaper once, one after another, against `repository`. The order is
 * read once; each shaper's own definition is read again as its run starts, and one no longer
 * switched on is skipped. A refusal is recorded on its shaper and the next one runs. Aborting
 * `signal` stops the shaper running now, records it as stopped, and starts no later one.
 *
 * A list that cannot be read is never taken for an empty one: the first read failing says why
 * nothing ran, and a later read failing records that shaper as not run, then moves on. Only a
 * list that was read and no longer names a shaper skips it, as one switched off meanwhile.
 */
export async function runAllSequence(repository: string, signal: AbortSignal, steps: RunAllSteps): Promise<void> {
  try {
    const order = await steps.readTargets(signal);
    if (!order) { if (!signal.aborted) steps.fail(RUN_ALL_LIST_UNREAD); return; }
    for (const { id } of order) {
      if (signal.aborted) return;
      const now = await steps.readTargets(signal);
      if (signal.aborted) return;
      if (!now) {
        // Bound to nothing read: the key names the definition the order read, so the line shows
        // against that row while it is unchanged.
        const shown = order.find((entry) => entry.id === id)!;
        steps.put(id, { key: shapingRunKey(shown), at: Date.now(), repository, state: "refused", reason: RUN_ALL_SHAPER_UNREAD });
        continue;
      }
      const fresh = now.find((entry) => entry.id === id);
      if (!fresh) continue;
      const key = shapingRunKey(fresh);
      steps.setCurrent(id);
      steps.put(id, { key, at: Date.now(), repository, state: "running" });
      const answer = await steps.test({ id, repository, prompt: "", ...fresh.binding }, signal);
      if (signal.aborted) { steps.put(id, { key, at: Date.now(), repository, state: "stopped" }); return; }
      // A refusal, a changed definition included, is shown on its row and the run carries on.
      steps.put(id, answer.ok
        ? { key, at: Date.now(), repository, state: "ran", summary: answer.run.summary?.shapers.find((entry) => entry.id === id) ?? null, entries: answer.run.entries.length }
        : { key, at: Date.now(), repository, state: "refused", reason: answer.reason });
    }
  } finally {
    steps.setCurrent(null);
  }
}

export function useShapingRunAllState(): ShapingRunAll {
  const [repository, setRepository] = useState("");
  const [running, setRunning] = useState(false);
  const [current, setCurrent] = useState<string | null>(null);
  const [results, setResults] = useState<Readonly<Record<string, ShapingRunAllResult>>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const repositoryNow = useRef(repository);
  repositoryNow.current = repository;
  // The window closing stops the run, as Stop does.
  useEffect(() => () => controller.current?.abort(), []);
  const put = useCallback((id: string, result: ShapingRunAllResult): void => {
    setResults((now) => ({ ...now, [id]: result }));
  }, []);
  const start = useCallback((): void => {
    const target = repositoryNow.current.trim();
    if (controller.current || target === "") return;
    const abort = new AbortController();
    controller.current = abort;
    setRunning(true);
    setResults({});
    setProblem(null);
    void runAllSequence(target, abort.signal, {
      readTargets: currentTargets, test: (request, signal) => api.testShaper(request, signal), put, setCurrent, fail: setProblem,
    }).finally(() => {
      if (controller.current === abort) controller.current = null;
      setRunning(false);
    });
  }, [put]);
  const stop = useCallback((): void => { controller.current?.abort(); }, []);
  return useMemo(() => ({ repository, setRepository, running, current, results, problem, start, stop }),
    [repository, running, current, results, problem, start, stop]);
}

const ShapingRunAllContext = createContext<ShapingRunAll>(RUN_ALL_IDLE);

/** Holds this window's one Run all, beside the window's sign-in state. */
export function ShapingRunAllProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  const value = useShapingRunAllState();
  return createElement(ShapingRunAllContext.Provider, { value }, children);
}

/** The window's Run all, or one that does nothing outside a provider. */
export function useShapingRunAll(): ShapingRunAll {
  return useContext(ShapingRunAllContext);
}
