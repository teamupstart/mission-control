import { useCallback, useEffect, useRef, useState } from "react";
import type { V2RunAction, WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";
import { v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import { WorkflowApiError, workflowRequest } from "../workflows/workflowApi.ts";

/** What a run waits for depends on its session as well, and that doesn't always change the run. */
const REFRESH_MS = 15_000;

const messageOf = (caught: unknown, otherwise: string): string =>
  caught instanceof Error && caught.message ? caught.message : otherwise;

/** One V2 run's details, kept current, and the actions on it. */
export function useWorkflowV2Run(runId: string, updatedAt: number, onSelectRun: (id: string) => void): {
  details: WorkflowV2RunDetails | null;
  error: string | null;
  busy: V2RunAction | null;
  act: (action: V2RunAction, body?: Record<string, unknown>) => void;
} {
  const [details, setDetails] = useState<WorkflowV2RunDetails | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actError, setActError] = useState<string | null>(null);
  const [busy, setBusy] = useState<V2RunAction | null>(null);
  // Every read and action takes the next number, so a slow older answer never replaces a newer one.
  const newest = useRef(0);
  const inFlight = useRef(false);
  const requestIds = useRef(new Map<string, string>());

  const load = useCallback((): void => {
    const mine = ++newest.current;
    workflowRequest<WorkflowV2RunDetails>(`/api/workflows-v2/runs/${encodeURIComponent(runId)}`)
      .then((next) => {
        if (mine !== newest.current) return;
        setDetails(next);
        setLoadError(null);
      })
      .catch((caught) => {
        if (mine === newest.current) setLoadError(messageOf(caught, "This run couldn't be loaded."));
      });
  }, [runId]);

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

  const act = (action: V2RunAction, body: Record<string, unknown> = {}): void => {
    if (!details || inFlight.current) return;
    inFlight.current = true;
    setBusy(action);
    setActError(null);
    // An answer that got lost is asked for again under the same id, so nothing happens twice.
    const key = JSON.stringify([action, body]);
    const requestId = requestIds.current.get(key) ?? crypto.randomUUID();
    requestIds.current.set(key, requestId);
    const path = action === "review-again"
      ? `/api/workflows-v2/bindings/${encodeURIComponent(details.binding.id)}/start`
      : `/api/workflows-v2/runs/${encodeURIComponent(runId)}/${action}`;
    workflowRequest<WorkflowV2RunDetails>(path, { method: "POST", body: JSON.stringify({ requestId, ...body }) })
      .then((next) => {
        requestIds.current.delete(key);
        if (next.summary.id !== runId) return onSelectRun(next.summary.id);
        newest.current++;
        setDetails(next);
      })
      .catch((caught) => {
        if (caught instanceof WorkflowApiError) requestIds.current.delete(key);
        setActError(messageOf(caught, "That didn't work. Try it again."));
        load();
      })
      .finally(() => {
        inFlight.current = false;
        setBusy(null);
      });
  };

  return { details, error: actError ?? loadError, busy, act };
}
