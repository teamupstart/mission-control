import { sha1Hex } from "./session.ts";
import type { PromptedRecoveryReason, PromptedRecoveryState } from "./types.ts";

/** Deterministic idempotency key shared by the worker, daemon and persisted reader. */
export function shipRecoveryMarker(input: {
  taskId: string;
  logicalKey: string;
  generation: number;
  reason: PromptedRecoveryReason;
  attempt: number;
  postPr?: PromptedRecoveryState["postPr"];
}): string {
  return `ship-recovery:${sha1Hex(JSON.stringify([
    input.taskId,
    input.logicalKey,
    input.generation,
    input.reason,
    input.attempt,
    ...(input.postPr ? [input.postPr.url, input.postPr.fingerprint] : []),
  ]))}`;
}
