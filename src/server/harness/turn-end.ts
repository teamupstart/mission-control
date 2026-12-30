import { isPromptOverflow, isProviderCapacityMessage, isUsageExhaustion } from "../llm/provider-failure.ts";
import type { SdkTurnFailure, TurnEnd } from "./types.ts";

// How a session's last turn ended, for a session that only has its own record on disk to say so.
// Each harness finds the record. What its error text means is decided here once, in the words the
// embedded drivers use (`SdkTurnFailure`).

/** How much of a transcript's end is read. The record that ends a turn is one of its last. */
export const TURN_END_TAIL_BYTES = 256 * 1024;

/** What an error in a transcript says about its turn. `code` is the provider's own, if it gave one. */
export function turnFailureOf(message: string, code: string | null = null): SdkTurnFailure {
  const said = message.trim() || "The turn ended in an error.";
  const kind = isPromptOverflow(said, code) ? "context_overflow"
    : isUsageExhaustion(said, code) ? "exhausted"
    : isProviderCapacityMessage(said) ? "capacity"
    : "failed";
  return { kind, message: said };
}

/** Read lines from the last one back until one says how the turn stands. */
export function lastTurnEnd(
  lines: readonly string[],
  read: (record: Record<string, unknown>, at: number) => TurnEnd | "open" | null,
): TurnEnd | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (!line.startsWith("{")) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
    if (Number.isNaN(at)) continue;
    const found = read(record, at);
    if (found) return found === "open" ? null : found;
  }
  return null;
}
