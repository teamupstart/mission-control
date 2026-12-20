import { randomUUID } from "node:crypto";
import type { WorkflowPublishResult } from "@shared/workflow.ts";
import { WORKFLOW_PUBLISH_TURN_PREFIX } from "@shared/workflow-recovery-moves.ts";
import { createPendingTurn } from "../db.ts";
import type { PendingTurnManager } from "../pending-turns.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import type { WorkflowStore } from "./store.ts";

export type PublishOutbox = () => Pick<PendingTurnManager, "submitDaemonTurn"> | null;

// The initial submit and 19 maintenance retries give a live outbox nearly five minutes.
export const MAX_PUBLISH_ATTEMPTS = 20;

export interface PublishHandoff extends Pick<WorkflowPublishResult, "outcome" | "reason"> {
  requestId: string;
  runId: string;
  sessionId: string;
  noteKey: string;
  packet: string | null;
  attempts: number;
}

export function handoffResult({ runId, outcome, reason }: PublishHandoff): WorkflowPublishResult {
  return { runId, outcome, reason, published: outcome === "queued" };
}

/** Once archived, the handoff and the original conversation alone own delivery. */
export class PublishHandoffRetrier {
  constructor(
    private readonly store: WorkflowStore,
    private readonly registry: Pick<Registry, "getSession">,
    private readonly outbox: PublishOutbox,
  ) {}

  tick(): void {
    for (const row of this.store.pendingPublishHandoffs()) this.attempt(row);
  }

  attempt(row: PublishHandoff): void {
    const { sessionId, noteKey, requestId, packet } = row;
    if (!packet || row.outcome !== "pending") return;
    const session = this.registry.getSession(sessionId);
    if (!session || noteKeyFor(session) !== noteKey) {
      this.store.finishPublishAttempt(row, "abandoned", session ? "conversation_changed" : "session_removed");
      return;
    }
    let failure: string | undefined;
    try {
      const result = this.outbox()?.submitDaemonTurn(sessionId, (key, now) => {
        if (key !== noteKey) return null;
        // The queue receipt and the turn commit together, even across a crash before drain.
        return createPendingTurn({
          id: WORKFLOW_PUBLISH_TURN_PREFIX + randomUUID(), noteKey, text: packet, now,
          joinQueue: () => {
            if (!this.store.finishPublishAttempt(row, "queued", "queued", now)) {
              throw new Error("Publication handoff already settled");
            }
          },
        });
      });
      if (result && !result.ok) failure = result.error;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    // A refresh can throw after commit. Never retry or overwrite a queued receipt.
    if (this.store.publishHandoff(requestId)?.outcome !== "pending") return;
    const exhausted = row.attempts + 1 >= MAX_PUBLISH_ATTEMPTS;
    this.store.finishPublishAttempt(row, exhausted ? "abandoned" : "pending",
      exhausted ? "retry_exhausted" : failure === undefined ? "outbox_unavailable" : "outbox_error",
      Date.now(), failure);
  }
}
