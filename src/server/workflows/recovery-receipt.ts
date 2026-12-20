import type { HomeDispatchFixResult } from "@shared/home-dispatch.ts";
import type { WorkflowEvent } from "@shared/workflow.ts";
import type { WorkflowStore } from "./store.ts";

export const HEADLESS_FIX_EVENT = "headless_fix_run";

/** What the first headless request for this id recorded: the fix, the task and the result it answered with. */
interface RecordedFix { fixId: string; taskId: string; rounds?: number; status: HomeDispatchFixResult["status"]; phase: string | null }

function headlessResult(events: WorkflowEvent[]): RecordedFix | null {
  for (const kind of ["recovery_move", HEADLESS_FIX_EVENT]) {
    for (const event of events) {
      if (event.kind !== kind) continue;
      const body = event.payload;
      if (typeof body !== "object" || body === null || Array.isArray(body)) continue;
      if (body.surface !== "headless" || typeof body.fixId !== "string" || typeof body.taskId !== "string") continue;
      const result = kind === HEADLESS_FIX_EVENT ? body : body.result;
      if (!result || typeof result !== "object" || Array.isArray(result) || typeof result.status !== "string") continue;
      return {
        fixId: body.fixId, taskId: body.taskId, status: result.status as RecordedFix["status"],
        phase: typeof result.phase === "string" ? result.phase : null,
        ...(typeof body.rounds === "number" ? { rounds: body.rounds } : {}),
      };
    }
  }
  return null;
}

/** A receipt outlives the offer. Only the originating headless fix may replay its saved answer.
 * Publication has a dedicated receipt, so unrelated events cannot authorize a stale handoff. */
export function recoveryReceipt(
  store: WorkflowStore, runId: string, requestId: string, source: "history" | "handoff" = "history",
): { headless: RecordedFix | null } | null {
  if (source === "handoff") return store.publishHandoff(requestId)?.runId === runId ? { headless: null } : null;
  const events = store.requestHistory(runId, requestId);
  return events && { headless: headlessResult(events) };
}
