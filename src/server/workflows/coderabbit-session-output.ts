/**
 * What a session or a Persona may read of a CodeRabbit review's stdout: the CLI's structured records
 * projected onto approved fields of the two record types a repair needs. Everything else is dropped by
 * construction rather than filtered by name: unknown events, unknown properties, nested objects,
 * `message` and every other free-text field, stderr and any line that is not a JSON record. A finding
 * keeps the text a repair is written from (title, comment, instructions); an unverified finding and the
 * unverified count never appear (a JSON-escaped type decodes to the same record and is dropped too).
 *
 * A pure leaf module, because two readers must apply exactly one policy: the repair output tail and the
 * retained-stdout read a session makes. The operator's retained copy and findings stream are untouched.
 */
const word = (value: unknown): string | undefined => typeof value === "string" && /^[a-z_]{1,40}$/.test(value) ? value : undefined;
const text = (value: unknown, max: number): string | undefined => typeof value === "string" && value ? value.slice(0, max) : undefined;
const line = (value: unknown): number | undefined => Number.isInteger(value) && (value as number) > 0 ? value as number : undefined;
const count = (value: unknown): number | undefined => Number.isInteger(value) && (value as number) >= 0 ? value as number : undefined;

export function codeRabbitSessionOutput(output: string): string {
  const kept: string[] = [];
  for (const raw of output.split("\n")) {
    if (!raw.trim()) continue;
    let record: Record<string, unknown>;
    try { record = JSON.parse(raw) as Record<string, unknown>; } catch { continue; }
    if (typeof record !== "object" || record === null || Array.isArray(record)) continue;
    const gate = typeof record.gate === "object" && record.gate !== null ? record.gate as Record<string, unknown> : null;
    const projected = record.type === "finding"
      ? { type: "finding", severity: word(record.severity), fileName: text(record.fileName, 500), title: text(record.title, 500),
        comment: text(record.comment, 20_000), codegenInstructions: text(record.codegenInstructions, 20_000),
        startLine: line(record.startLine), endLine: line(record.endLine) }
      : record.type === "complete"
        ? { type: "complete", status: word(record.status), outcome: word(record.outcome), findings: count(record.findings),
          reused: typeof record.reused === "boolean" ? record.reused : undefined, unreviewedFileCount: count(record.unreviewedFileCount),
          gate: gate ? { threshold: word(gate.threshold), status: word(gate.status), blockingFindings: count(gate.blockingFindings) } : undefined }
        : null;
    if (projected) kept.push(JSON.stringify(projected));
  }
  return kept.join("\n");
}

/**
 * Where the rows a session may read end in a CodeRabbit findings body: the offset of the first line that is
 * not a verified `finding` record, or the body's length when every line is one. Parsed the way the parser
 * reads records, and failing closed: an unverified row, a row of an unknown shape, a line that is not JSON,
 * or a verified row that follows any of those all end the readable part, whatever order the rows are in or
 * however a future change spells them. The retained body itself is never changed.
 */
export function codeRabbitVerifiedFindingsEnd(body: Buffer): number {
  let start = 0;
  while (start < body.length) {
    const newline = body.indexOf(0x0a, start);
    const stop = newline === -1 ? body.length : newline;
    const text = body.subarray(start, stop).toString("utf8");
    if (text.trim()) {
      let record: unknown;
      try { record = JSON.parse(text); } catch { return start; }
      if (typeof record !== "object" || record === null || Array.isArray(record) || (record as { type?: unknown }).type !== "finding") return start;
    }
    start = newline === -1 ? body.length : newline + 1;
  }
  return body.length;
}

/**
 * Whether a CodeRabbit stdout stream may hold anything a session must not read about unverified findings.
 * Fails closed: it is safe only when EVERY line is a JSON object record and none is an unverified finding or
 * carries the completion's count of them. A JSON-escaped type decodes to the same record, so a byte search
 * would miss it; a line that is not a record, or a stream that cannot be read at all, is not shown.
 */
export function codeRabbitStdoutMayCarryUnverified(text: string): boolean {
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let record: unknown;
    try { record = JSON.parse(line); } catch { return true; }
    if (typeof record !== "object" || record === null || Array.isArray(record)) return true;
    if ((record as { type?: unknown }).type === "unverified_finding" || "unverifiedFindings" in record) return true;
  }
  return false;
}
