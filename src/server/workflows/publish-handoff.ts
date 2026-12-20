import { randomUUID } from "node:crypto";
import { WORKFLOW_RECOVERY_NOTE_TURN_PREFIX } from "@shared/workflow-recovery-moves.ts";
import { createPendingTurn } from "../db.ts";
import type { PendingTurnManager } from "../pending-turns.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import type { WorkflowStore } from "./store.ts";

export type PublishOutbox = () => Pick<PendingTurnManager, "submitDaemonTurn"> | null;

export interface PublishHandoff {
  requestId: string;
  runId: string;
  sessionId: string;
  noteKey: string;
  packet: string | null;
  outcome: "none" | "pending" | "queued" | "abandoned";
  reason: string;
  attempts: number;
}

export function handoffResult({ runId, outcome, reason }: PublishHandoff) {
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
    try {
      this.outbox()?.submitDaemonTurn(sessionId, (key, now) => {
        if (key !== noteKey) return null;
        // The queue receipt and the turn commit together, even across a crash before drain.
        return createPendingTurn({
          id: WORKFLOW_RECOVERY_NOTE_TURN_PREFIX + randomUUID(), noteKey, text: packet, now,
          joinQueue: () => {
            if (!this.store.finishPublishAttempt(row, "queued", "queued", now)) {
              throw new Error("Publication handoff already settled");
            }
          },
        });
      });
    } catch {
      // A refresh can also throw *after* commit. The pending-only update below never rewinds it.
    }
    if (this.store.publishHandoff(requestId)?.outcome === "pending") {
      this.store.finishPublishAttempt(row, "pending", "outbox_unavailable");
    }
  }
}
