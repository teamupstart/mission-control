import { useCallback, useEffect, useRef, useState } from "react";
import type { CostDashboardConfig, CostDashboardConfigPatch } from "@shared/cost-dashboard.ts";
import type { CostBreakdown, CostInsights, CostOverview, CostPrs, CostSpending, CostStatus } from "@shared/cost-query.ts";
import { api, fetchCostRead } from "./lib/api.ts";
import { costRequests, type CostView } from "./lib/cost-view.ts";
import { useSettingsConfigRevision } from "./lib/settings-config-refresh.ts";

/** One answer, and whether a newer one is on its way. */
export interface CostRead<T> {
  /** The last answer, which stays on screen while the next one loads. */
  data: T | null;
  /** The charges that answer covers, and as of when. Two answers with the same value belong together. */
  covers: string | null;
  /** Why the newest read failed, or null. */
  error: string | null;
  loading: boolean;
  retry: () => void;
}

/** Read `path` now, and again whenever it or `revision` changes. Null waits. */
function useCostRead<T>(path: string | null, revision: string | number, covers: string | null = path): CostRead<T> {
  const [state, setState] = useState<{ data: T | null; covers: string | null; error: string | null; answered: string }>({ data: null, covers: null, error: null, answered: "" });
  const [attempt, setAttempt] = useState(0);
  const request = `${path} ${revision} ${attempt}`;
  useEffect(() => {
    if (path === null) return;
    const abort = new AbortController();
    void fetchCostRead<T>(path, abort.signal).then((result) => {
      if (abort.signal.aborted) return;
      setState((before) => result.ok
        ? { data: result.value, covers, error: null, answered: request }
        : { ...before, error: result.error, answered: request });
    });
    return () => abort.abort();
  }, [path, request, covers]);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);
  const answered = state.answered === request;
  return { data: state.data, covers: state.covers, error: answered ? state.error : null, loading: !answered, retry };
}

const POLL_MS = 60_000;
/** While past charges are read, or a change is worked in. */
const BUSY_POLL_MS = 5_000;

/** Ask again every so often while somebody can see the page. Null waits: an answer is still on its way. */
function usePoll(ask: () => void, ms: number | null): void {
  useEffect(() => {
    if (ms === null) return;
    const check = () => { if (document.visibilityState === "visible") ask(); };
    const timer = setInterval(check, ms);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [ask, ms]);
}

export interface CostDashboardReads {
  status: CostRead<CostStatus>;
  overview: CostRead<CostOverview>;
  spending: CostRead<CostSpending>;
  breakdown: CostRead<CostBreakdown>;
  prs: CostRead<CostPrs>;
  insights: CostRead<CostInsights>;
}

/** The dashboard's answers. The summary's generation decides when to ask again, so a quiet hour asks for nothing.
 *  A new name or a new day changes an answer without a new generation, so either one asks again too.
 *  `settings` is the settings' own revision, because new sizes change the figures at once. */
export function useCostDashboard(view: CostView, settings: string): CostDashboardReads {
  const status = useCostRead<CostStatus>("/api/cost/status", settings);
  const busy = status.data !== null && !status.error && (status.data.waiting > 0 || !status.data.history.done);
  // Asking again gives up on the last question, so a daemon that never answers would never be reported.
  usePoll(status.retry, status.loading ? null : busy ? BUSY_POLL_MS : POLL_MS);
  // The day is the daemon's, whose midnight need not be the browser's.
  const revision = `${status.data?.generation ?? ""} ${settings} ${status.data?.range.to ?? ""} ${JSON.stringify(status.data?.names)}`;
  const requests = costRequests(view);
  // The generation comes first, so that the figures are not asked for twice.
  const path = (route: keyof typeof requests) => status.data || status.error ? requests[route] : null;
  // The headline's cost depends on the chosen parts too, but its period and filters are the spending's.
  const covers = `${requests.spending} ${revision}`;
  return {
    status,
    overview: useCostRead(path("overview"), revision, covers),
    spending: useCostRead(path("spending"), revision, covers),
    breakdown: useCostRead(path("breakdown"), revision),
    prs: useCostRead(path("prs"), revision),
    insights: useCostRead(path("insights"), revision),
  };
}

export interface CostDashboardSettings {
  config: CostDashboardConfig | null;
  /** Changes with every save, here or in a session. */
  revision: string;
  loadError: string | null;
  retry: () => void;
  /** Null when it was saved, else why not. */
  save: (patch: CostDashboardConfigPatch) => Promise<string | null>;
}

export function useCostDashboardSettings(): CostDashboardSettings {
  const changes = useSettingsConfigRevision("costDashboard");
  const [saves, setSaves] = useState(0);
  const revision = `${changes} ${saves}`;
  const read = useCostRead<CostDashboardConfig>("/api/cost/dashboard", revision);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const save = useCallback(async (patch: CostDashboardConfigPatch): Promise<string | null> => {
    const result = await api.setCostDashboardConfig(patch);
    // Read it back even after a failure: a save that timed out may still have worked.
    if (alive.current) setSaves((count) => count + 1);
    return result.ok ? null : result.error ?? "The daemon refused the change.";
  }, []);
  return { config: read.data, revision, loadError: read.error, retry: read.retry, save };
}
