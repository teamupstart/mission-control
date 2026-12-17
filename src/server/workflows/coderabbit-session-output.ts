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
