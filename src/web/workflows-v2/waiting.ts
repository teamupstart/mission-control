import type { V2Wait } from "@shared/workflow-v2/lists.ts";
import { untilTime } from "../lib/format.ts";

/** What happens at the time a wait names. The rest try something again then. */
const AT_ITS_END: Partial<Record<V2Wait, string>> = {
  session_work: "That is",
  session_wait: "That wait ends",
  failed_turn: "That is",
  no_session: "It stops",
};

/** A wait in words, with when it ends by itself if it does. */
export function waitingSentence(sentence: string, waiting: { for: V2Wait; until: number | null } | null | undefined, now = Date.now()): string {
  if (!waiting?.until) return sentence;
  if (waiting.until <= now) return `${sentence} That is due now.`;
  return `${sentence} ${AT_ITS_END[waiting.for] ?? "The next try is"} ${untilTime(waiting.until, now)}.`;
}
