import { operatorTurn, type TranscriptMessage } from "@shared/types.ts";
import { WORKFLOW_EXECUTION_LIMITS, type WorkflowContextSnapshot } from "@shared/workflow.ts";

import { clipUtf8Bytes } from "../util/utf8.ts";

export const WORKFLOW_TRANSCRIPT_LIMITS = {
  maxTurns: WORKFLOW_EXECUTION_LIMITS.transcriptTurns,
  perTurnBytes: 8_000,
  aggregateBytes: 180_000,
  /** Headroom under the shared 240,000-character prompt-section ceiling for JSON framing. */
  jsonCharacters: 230_000,
} as const;

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value);
}

export function tailUtf8Bytes(value: string, maxBytes: number): string {
  if (utf8Bytes(value) <= maxBytes) return value;
  const scalars = [...value];
  let bytes = 0;
  let index = scalars.length;
  while (index > 0) {
    const size = utf8Bytes(scalars[index - 1]!);
    if (bytes + size > maxBytes) break;
    bytes += size;
    index -= 1;
  }
  return scalars.slice(index).join("");
}

export function boundedTranscriptTurn(message: TranscriptMessage): WorkflowContextSnapshot["evidence"]["transcript"][number] {
  const total = utf8Bytes(message.text);
  const base = {
    role: message.role,
    ...(message.ts > 0 ? { timestamp: message.ts } : {}),
    ...(message.role === "user" && !operatorTurn(message)
      ? { nonOperator: true as const }
      : {}),
  };
  if (total <= WORKFLOW_TRANSCRIPT_LIMITS.perTurnBytes) {
    return { ...base, content: message.text };
  }
  let omitted = total;
  let head = "";
  let tail = "";
  let marker = "";
  // The omitted count affects the marker width. Start with the longest possible count and
  // converge until the displayed count and retained byte arithmetic agree. The count can only
  // decrease; once its decimal width stops shrinking, the next calculation is identical.
  while (true) {
    const displayedOmitted = omitted;
    marker = `\n[transcript turn head retained; ${omitted} UTF-8 bytes omitted]\n`
      + "[transcript turn tail retained]\n";
    const available = Math.max(0, WORKFLOW_TRANSCRIPT_LIMITS.perTurnBytes - utf8Bytes(marker));
    const headBudget = Math.min(2_000, Math.floor(available / 2));
    const tailBudget = Math.max(0, available - headBudget);
    head = clipUtf8Bytes(message.text, headBudget);
    tail = tailUtf8Bytes(message.text, tailBudget);
    omitted = Math.max(0, total - utf8Bytes(head) - utf8Bytes(tail));
    if (omitted === displayedOmitted) break;
  }
  return { ...base, content: `${head}${marker}${tail}`, omittedMiddleBytes: omitted };
}

/** Workflow transcript evidence omits tool call objects, so tool-only turns carry no content. */
export function hasWorkflowTranscriptContent(message: Pick<TranscriptMessage, "text">): boolean {
  return message.text.trim().length > 0;
}

/**
 * Bound transcript evidence independently from the harness window.
 *
 * Tool-only turns with no text are dropped first so blank entries cannot crowd out real prose.
 * Remaining turns are clipped with visible head/tail markers, then the aggregate selects from
 * newest to oldest within turn-count, byte, and JSON-character limits. That ordering is
 * deliberate: the opening goal already has its own immutable field, while the end of the
 * transcript contains the verification output a Persona otherwise loses.
 */
export function boundedWorkflowTranscript(
  messages: TranscriptMessage[],
): {
  transcript: WorkflowContextSnapshot["evidence"]["transcript"];
  omittedHeadBytes: number;
  truncated: boolean;
} {
  const substantive = messages.filter(hasWorkflowTranscriptContent);
  const bounded = substantive.map(boundedTranscriptTurn);
  const selected: typeof bounded = [];
  let retainedBytes = 0;
  let firstRetained = bounded.length;
  for (let index = bounded.length - 1; index >= 0; index -= 1) {
    const candidate = bounded[index]!;
    const candidateBytes = utf8Bytes(candidate.content);
    const next = [candidate, ...selected];
    if (
      selected.length >= WORKFLOW_TRANSCRIPT_LIMITS.maxTurns
      || retainedBytes + candidateBytes > WORKFLOW_TRANSCRIPT_LIMITS.aggregateBytes
      || JSON.stringify(next).length > WORKFLOW_TRANSCRIPT_LIMITS.jsonCharacters
    ) break;
    selected.unshift(candidate);
    retainedBytes += candidateBytes;
    firstRetained = index;
  }
  const omittedHeadBytes = substantive
    .slice(0, firstRetained)
    .reduce((sum, message) => sum + utf8Bytes(message.text), 0);
  return {
    transcript: selected,
    omittedHeadBytes,
    truncated: firstRetained > 0 || selected.some((message) => (message.omittedMiddleBytes ?? 0) > 0),
  };
}
