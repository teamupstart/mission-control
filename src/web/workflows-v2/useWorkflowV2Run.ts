import { useEffect, useRef, useState } from "react";
import type { V2RunAction, WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";
import { messageOf, WorkflowApiError, workflowRequest } from "../workflows/workflowApi.ts";
import { downloadRun } from "./download.ts";
import type { V2Act } from "./section.ts";
import { useV2Details } from "./useV2Details.ts";

/** One V2 run's details, kept current, and the actions on it. `RunPage` is keyed by the run's id. */
export function useWorkflowV2Run(runId: string, updatedAt: number, onSelectRun: (id: string) => void): {
  details: WorkflowV2RunDetails | null;
  error: string | null;
  /** Why the last action didn't work. */
  refused: string | null;
  clearRefused: () => void;
  busy: V2RunAction | null;
  act: V2Act;
} {
  const { details, error, load, take } = useV2Details(runId, updatedAt);
  const [refused, setRefused] = useState<string | null>(null);
  const [busy, setBusy] = useState<V2RunAction | null>(null);
  const inFlight = useRef(false);
  const requestIds = useRef(new Map<string, string>());
  const onPage = useRef(false);
  useEffect(() => {
    onPage.current = true;
    return () => { onPage.current = false; };
  }, []);

  const act: V2Act = async (action, body = {}) => {
    if (!details || inFlight.current) return false;
    setRefused(null);
    if (action === "download") {
      downloadRun(details);
      return true;
    }
    inFlight.current = true;
    setBusy(action);
    // An answer that got lost is asked for again under the same id, so nothing happens twice.
    const key = JSON.stringify([action, body]);
    const requestId = requestIds.current.get(key) ?? crypto.randomUUID();
    requestIds.current.set(key, requestId);
    const path = action === "review-again"
      ? `/api/workflows-v2/bindings/${encodeURIComponent(details.binding.id)}/start`
      : `/api/workflows-v2/runs/${encodeURIComponent(runId)}/${action}`;
    try {
      const next = await workflowRequest<WorkflowV2RunDetails>(path, { method: "POST", body: JSON.stringify({ requestId, ...body }) });
      requestIds.current.delete(key);
      if (next.summary.id === runId) take(next);
      // The new run opens by itself only while you are still looking at the one it follows.
      else if (onPage.current) onSelectRun(next.summary.id);
      return true;
    } catch (caught) {
      if (caught instanceof WorkflowApiError) requestIds.current.delete(key);
      setRefused(messageOf(caught, "That didn't work. Try it again."));
      load();
      return false;
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  };

  return { details, error, refused, clearRefused: () => setRefused(null), busy, act };
}
