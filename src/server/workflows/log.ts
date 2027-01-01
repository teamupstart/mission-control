const FIELD_VALUE_LIMIT = 200;

export type WorkflowLogLevel = "info" | "warn" | "error";
const WORKFLOW_LOG_FIELDS = [
  "run",
  "submission",
  "event",
  "at",
  "compacted",
  "deleted",
  "failed",
  "error",
  "message",
  "call",
  "purpose",
  "runner",
  "model",
  "attempt",
  "input_bytes",
  "output_bytes",
  "duration_ms",
  "state",
  "effort",
  "role",
  "check",
  "gapId",
  "synthetic",
  "headMoved",
  "parsed",
  "assignment",
  "expected",
  "received",
  "findings",
  "resolutions",
  "gaps",
  "interactions",
  "reused",
  "retried",
] as const;
type WorkflowLogField = (typeof WORKFLOW_LOG_FIELDS)[number];
export type WorkflowLogFields = Partial<
  Record<WorkflowLogField, string | number | boolean | null>
>;
const WORKFLOW_LOG_FIELD_SET = new Set<string>(WORKFLOW_LOG_FIELDS);

/** Select a diagnostic code or class without reading a potentially sensitive message. */
export function workflowErrorCode(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  if ("code" in error && (typeof error.code === "string" || typeof error.code === "number")) {
    return String(error.code);
  }
  return error.name;
}

function bounded(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .slice(0, FIELD_VALUE_LIMIT);
}

function fieldValue(key: string, value: string | number | boolean | null): string {
  if (value === null) return "null";
  const rendered = bounded(String(value));
  if (key === "error" && !/^[a-zA-Z0-9_.:-]{1,100}$/.test(rendered)) {
    return "classified_error";
  }
  // The one free-text field, quoted so its spaces cannot be read as further `key=value`
  // pairs, and bounded and stripped of control bytes like every other value.
  if (key === "message") return JSON.stringify(rendered);
  return rendered;
}

/**
 * Structured workflow logging with an intentionally small scalar vocabulary.
 *
 * Callers pass ids, event names, counts, states and classified error codes. `error` stays a
 * classified code: free text there is replaced with `classified_error`. `message` is the single
 * exception, for a failure whose class names nothing - a generic `Error` is every failure at
 * once - and it is opt-in per call site, quoted, stripped of control bytes and bounded to 200
 * characters. Pass only an error's own message there. Raw prompts, diffs, transcripts, Persona
 * guidance, delivery packets and model output do not fit this type and must never be
 * interpolated into a workflow log line.
 */
export function workflowLog(
  level: WorkflowLogLevel,
  fields: WorkflowLogFields,
): void {
  const line = Object.entries(fields)
    .filter((entry): entry is [string, string | number | boolean | null] =>
      WORKFLOW_LOG_FIELD_SET.has(entry[0]) && entry[1] !== undefined)
    .map(([key, value]) => `${bounded(key)}=${fieldValue(key, value)}`)
    .join(" ");
  const message = `[workflow] ${line}`;
  if (level === "error") console.error(message);
  else if (level === "warn") console.warn(message);
  else console.info(message);
}
