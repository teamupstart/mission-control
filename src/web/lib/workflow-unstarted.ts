import { createContext, useContext } from "react";
import type { Stall, StallFacts } from "@shared/stall.ts";
import type { WorkflowUnstartedExpected } from "@shared/workflow-unstarted.ts";

/**
 * The unstarted-workflow safety net's facts as the dashboard reads them: the daemon's
 * `workflow-unstarted` stall, by session. The inbox's Stuck row, the console bind chip and the
 * bind dialog all draw from these facts, so the three never disagree about which workflow is
 * waiting or why. The dashboard never decides eligibility itself.
 */
export type UnstartedStallFacts = Extract<StallFacts, { kind: "workflow-unstarted" }>;

const NONE: ReadonlyMap<string, UnstartedStallFacts> = new Map();

/**
 * Every current `workflow-unstarted` stall by session, whether or not its inbox row was dismissed
 * or snoozed: dismissing the row hides it from the inbox, not the state of the bind chip.
 */
export function unstartedBySession(stalls: readonly Stall[] | undefined): ReadonlyMap<string, UnstartedStallFacts> {
  if (!stalls?.length) return NONE;
  const out = new Map<string, UnstartedStallFacts>();
  for (const stall of stalls) {
    if (stall.facts?.kind === "workflow-unstarted") out.set(stall.sessionId, stall.facts);
  }
  return out.size ? out : NONE;
}

/** The map App provides, so the chip and the dialog read it without every view threading it. */
export const UnstartedWorkflowsContext = createContext<ReadonlyMap<string, UnstartedStallFacts>>(NONE);

/** One session's unstarted workflow, or null when its bound workflow is not waiting. */
export function useUnstartedWorkflow(sessionId: string | null | undefined): UnstartedStallFacts | null {
  const map = useContext(UnstartedWorkflowsContext);
  return sessionId ? map.get(sessionId) ?? null : null;
}

/** What a submit names, so a click on a row drawn for one episode cannot start another's run. */
export function unstartedExpected(facts: UnstartedStallFacts): WorkflowUnstartedExpected {
  return {
    bindingId: facts.bindingId,
    workflowVersionId: facts.workflowVersionId,
    episodeKey: facts.episodeKey,
    generation: facts.generation,
  };
}

/**
 * A confirmation the stall notice drew after one of its actions. `episodeKey` names the
 * instruction it describes, or is null when it holds whatever the session does next.
 */
export interface UnstartedConfirmation {
  text: string;
  episodeKey: string | null;
}

/**
 * The confirmation to draw now: one scoped to an instruction shows only while the notice is
 * still about that instruction, so "Held auto-submit for this instruction" never describes a
 * newer one that Hold is offered for again.
 */
export function unstartedConfirmationText(
  confirmation: UnstartedConfirmation | null,
  unstarted: Pick<UnstartedStallFacts, "episodeKey"> | null,
): string | null {
  if (!confirmation) return null;
  if (confirmation.episodeKey !== null && confirmation.episodeKey !== unstarted?.episodeKey) return null;
  return confirmation.text;
}

/** Whether the row counts down to Foreman's own start: armed, in auto mode, and not held. */
export function unstartedCountingDown(facts: Pick<UnstartedStallFacts, "mode" | "dueAt" | "heldAt">): boolean {
  return facts.mode === "auto" && facts.dueAt !== null && facts.heldAt === null;
}

/**
 * The countdown sentence the row and the chip share, in whole minutes rounded up, so it never
 * reads zero while time remains. Past its due time it says the start is imminent: the worker
 * claims it on its next pass.
 */
export function unstartedCountdownText(dueAt: number, now: number): string {
  const minutes = Math.ceil((dueAt - now) / 60_000);
  return minutes > 0
    ? `Starts automatically in ${minutes} min`
    : "Starts automatically any moment now";
}

/** The held row's sentence, shared by the row and the chip. */
export const UNSTARTED_HELD_TEXT = "Auto-submit held for this instruction";
