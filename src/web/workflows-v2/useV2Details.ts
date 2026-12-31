import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";
import { v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import { messageOf, workflowRequest } from "../workflows/workflowApi.ts";

/** What a run waits for depends on its session as well, and that doesn't always change the run. */
const REFRESH_MS = 15_000;

/**
 * One V2 run's details, kept current. The run page, the session's ladder and the Board all read it,
 * each keyed by the run's id, so one run's details or error never show on another.
 */
export function useV2Details(runId: string, updatedAt: number): {
  details: WorkflowV2RunDetails | null;
  error: string | null;
  /** Ask again now. */
  load: () => void;
  /** Take the answer an action gave. It is newer than any read still on its way. */
  take: (details: WorkflowV2RunDetails) => void;
} {
  const [details, setDetails] = useState<WorkflowV2RunDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Every read and action takes the next number, so a slow older answer never replaces a newer one.
  const newest = useRef(0);

  const load = useCallback((): void => {
    const mine = ++newest.current;
    workflowRequest<WorkflowV2RunDetails>(`/api/workflows-v2/runs/${encodeURIComponent(runId)}`)
      .then((next) => {
        if (mine !== newest.current) return;
        setDetails(next);
        setError(null);
      })
      .catch((caught) => {
        if (mine === newest.current) setError(messageOf(caught, "This run couldn't be loaded."));
      });
  }, [runId]);
  const take = useCallback((next: WorkflowV2RunDetails): void => {
    newest.current++;
    setDetails(next);
    setError(null);
  }, []);

  const retire = useCallback((): void => { newest.current++; }, []);
  useEffect(() => {
    load();
    return retire;
  }, [load, retire, updatedAt]);

  const open = details ? v2RunIsOpen(details.state) : false;
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(load, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load, open]);

  return { details, error, load, take };
}
