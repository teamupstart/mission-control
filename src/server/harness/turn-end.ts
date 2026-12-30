import { statSync } from "node:fs";
import { providerOverflowFigures, turnOverflowMessage } from "@shared/context-fit.ts";
import { readTailLines } from "../util/file-tail.ts";
import { isPromptOverflow, isProviderCapacityMessage, isUsageExhaustion } from "../llm/provider-failure.ts";
import type { SdkTurnFailure, TurnEnd } from "./types.ts";

// How a session's last turn ended, for a session that only has its own record on disk to say so.
// Each harness finds the record. What its error text means is decided here once, in the words the
// embedded drivers use (`SdkTurnFailure`).

/**
 * How much of a transcript's end is read: the record that ends a turn is one of its last. A record
 * can be longer than the first of these, so more is read until one says how the turn stands.
 */
const TAIL_BYTES = [256 * 1024, 1024 * 1024, 4 * 1024 * 1024, 16 * 1024 * 1024];

/** How a turn stands: ended, still open, or null when nothing read says so. */
export type TurnStands = TurnEnd | "open" | null;

/** What an error in a transcript says about its turn. `code` is the provider's own, if it gave one. */
export function turnFailureOf(message: string, code: string | null = null): SdkTurnFailure {
  const said = message.trim() || "The turn ended in an error.";
  const kind = isPromptOverflow(said, code) ? "context_overflow"
    : isUsageExhaustion(said, code) ? "exhausted"
    : isProviderCapacityMessage(said) ? "capacity"
    : "failed";
  if (kind !== "context_overflow") return { kind, message: said };
  return { kind, message: turnOverflowMessage({ fit: null, figures: providerOverflowFigures(said), model: null }) };
}

/** How the newest turn of a transcript on disk ended. Null while it is open, or when nothing says. */
export function turnEndOfFile(path: string, stands: (lines: readonly string[]) => TurnStands): TurnEnd | null {
  const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  for (const bytes of TAIL_BYTES) {
    const found = stands(readTailLines(path, bytes));
    if (found) return found === "open" ? null : found;
    if (bytes >= size) break;
  }
  return null;
}

/** Read lines from the last one back until one says how the turn stands. */
export function lastTurnEnd(
  lines: readonly string[],
  read: (record: Record<string, unknown>, at: number) => TurnStands,
): TurnStands {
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
    if (found) return found;
  }
  return null;
}
