import assert from "node:assert/strict";

/** Reconstruct the rejected set using only the instruction and data sent on the retry. */
export function readRejectedPathTable(request: string, kind: "image" | "artifact"): string[] {
  const instruction = `Rejected ${kind} paths (prefix + each final character): `;
  const line = request.split("\n").find(line => line.startsWith(instruction));
  assert.ok(line, `Missing ${kind} path table`);
  const table: Record<string, string> = JSON.parse(line.slice(instruction.length));
  return Object.entries(table).flatMap(([prefix, endings]) => Array.from(endings, ending => prefix + ending)).sort();
}
