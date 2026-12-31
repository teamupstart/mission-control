import { createHash } from "node:crypto";
import type { Session } from "@shared/types.ts";
import type { WorkflowBinding } from "@shared/workflow.ts";
import { sessionMessages } from "../harness/index.ts";
import type { Registry } from "../registry.ts";
import { boundedWorkflowTranscript, readWorkflowIntentSnapshot } from "./library.ts";
import type { MessageRow, RoundMessage } from "./store.ts";

// What was asked for, read once when a round starts. A change to the request counts from the next
// round on. Mission Control's own messages are never part of it.

export interface RoundRequest { text: string; version: string; messages: RoundMessage[] }

export type ReadRequest = (session: Session, noteKey: string, typed: readonly MessageRow[]) => RoundRequest;

export function createRequestReader(registry: Registry): ReadRequest {
  return (session, noteKey, typed) => {
    // The two fields it reads. V2 has no V1 binding to give it.
    const intent = readWorkflowIntentSnapshot(registry, { sessionId: session.id, noteKey } as WorkflowBinding);
    // What a task was launched with holds V2's instructions, and is still the request.
    const ours = typed.filter((message) => message.kind !== "instructions").map((message) => ownLine(message.text));
    const isOurs = (text: string) => ours.some((line) => text.includes(line));
    const goal = intent?.rawGoal.trim() ?? "";
    const parts: string[] = [goal && !isOurs(goal) ? goal : "(No request was recorded for this session.)"];
    const opening = intent?.openingAsk?.trim();
    if (opening && opening !== goal) parts.push(`The first message:\n${opening}`);
    if (intent?.refinedGoal && intent.refinedGoal !== goal && !isOurs(intent.refinedGoal)) {
      parts.push(`In short: ${intent.refinedGoal}`);
    }
    const later = [
      ...(intent?.steering ?? []).map((note) => note.instruction),
      ...(intent?.decisions ?? []).filter((item) => !isOurs(item.decision) && item.decision.trim() !== goal)
        .map((item) => (item.rationale ? `${item.decision}\n(${item.rationale})` : item.decision)),
      // Typed, but not yet read into the goal.
      ...(registry.getGoal(session.id)?.pendingPrompts ?? []).flatMap(({ prompt }) =>
        prompt && prompt.trim() !== goal && !isOurs(prompt) ? [prompt] : []),
    ];
    if (later.length > 0) parts.push(`Later messages and answers:\n${later.map((text) => `- ${text}`).join("\n")}`);
    const text = parts.join("\n\n");
    return { text, version: createHash("sha256").update(text).digest("hex").slice(0, 16), messages: recentMessages(session, isOurs) };
  };
}

function recentMessages(session: Session, isOurs: (text: string) => boolean): RoundMessage[] {
  const located = sessionMessages(session);
  if (!located) return [];
  try {
    const { messages } = located.read.window(located.path, 0, 40);
    return boundedWorkflowTranscript(messages.filter((message) => message.role === "assistant" || !isOurs(message.text)))
      .transcript.map((turn) => ({ role: turn.role, text: turn.content, at: turn.timestamp ?? null }));
  } catch {
    // A conversation that can't be read is a missing section, never a reason not to review.
    return [];
  }
}

/** The line that only this message has, so it stands for the whole. A step's skill comes before it. */
export const ownLine = (text: string): string => /^\[Mission Control [^\n]*$/m.exec(text)?.[0] ?? text.split("\n", 1)[0]!;
