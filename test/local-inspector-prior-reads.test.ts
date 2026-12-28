// A daemon lookup can close a prior finding only with proof the reviewer actually received.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { LocalInspectorFinding } from "../src/shared/inspector-review.ts";
import {
  INSPECTOR_UNIT_LONG_CONTEXT_QUERY_BYTES, INSPECTOR_UNIT_QUERY_BYTES, REPOSITORY_DEFAULT_BUDGETS,
  RepositoryQueryAuditMetadataSchema,
} from "../src/shared/repository-access.ts";
import { readPriorLocations, verifyInspectorUnit } from "../src/server/workflows/local-inspector-evidence.ts";
import { fixture, signal } from "./helpers/repository-artifact-fixture.ts";

function finding(fingerprint: string, line: number | null, path = "prior.ts"): LocalInspectorFinding {
  return { fingerprint, line, path, severity: "major", title: fingerprint, body: "Check the repair." };
}

async function priorReview(t: TestContext, text: string) {
  const f = fixture(t);
  f.write("prior.ts", text);
  f.git("add", ".");
  f.git("commit", "-qm", "prior locations");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  return async (prior: LocalInspectorFinding[], queryBytes = INSPECTOR_UNIT_LONG_CONTEXT_QUERY_BYTES,
    deadline = Date.now() + 30_000) => {
    const call = randomUUID();
    const lease = await f.service.materialize(f.request(snapshot), signal);
    const reads = await readPriorLocations(lease, call, prior, queryBytes, deadline, signal).finally(() => lease.release());
    const rows = JSON.parse(reads.text.split("\n")[2]!) as {
      fingerprint: string; line: number; text?: string; evidenceHandleId?: string; operationId?: string;
    }[];
    const unit = "1".repeat(64);
    function resolve(fingerprint: string, evidence: string) {
      // Keep the assignment citation valid even when the proposed closure is forged.
      const reply = { version: 1, unitId: unit, summary: "Checked", saturated: false,
        items: [{ id: unit, assessment: "Reviewed", evidence: reads.audits[0]!.operationId, confirmed: [] }],
        findings: [], interactions: [], gaps: [], resolved: [{ fingerprint, evidence }] };
      return verifyInspectorUnit({ unit, call, attempt: lease.identity.attemptId, snapshot: snapshot.digest,
        prior, audits: reads.audits, reviewer: true, queryBytes, changed: new Set(["submitted.ts"]),
        items: [{ id: unit, anchor: { path: "submitted.ts", byte: 0 }, searches: [] }], raw: JSON.stringify(reply) });
    }
    return { ...reads, rows, resolve };
  };
}

test("prior reads reserve half the MCP calls and never prove an overflow location", async t => {
  const review = await priorReview(t, "fixed();\n");
  const limit = REPOSITORY_DEFAULT_BUDGETS.attemptCalls / 2;
  const prior = Array.from({ length: limit }, (_, i) => finding("deleted-" + i, 1, "removed-" + i + ".ts"));
  prior.push(finding("overflow", 1));
  const { rows, audits, resolve } = await review(prior);
  assert.equal(audits.length, limit);
  assert.equal(rows.length, limit);
  assert.ok(audits.every(a => a.absentWorktreePath && !a.handles.length));
  assert.ok(!rows.some(row => row.fingerprint === "overflow"));
  const last = rows.at(-1)!;
  assert.equal(resolve(last.fingerprint, last.operationId!).resolutions[0]!.range, "absence");
  assert.throws(() => resolve("overflow", last.operationId!), { code: "resolution" });
  assert.equal((await review(prior, 8192, Date.now() - 1)).audits.length, 0);
});

test("prior reads leave at least half the normal query bytes for reviewer lookups", async t => {
  const review = await priorReview(t, ("x".repeat(1500) + "\n").repeat(15));
  const prior = Array.from({ length: 15 }, (_, i) => finding("row-" + i, i + 1));
  const { remaining, rows, audits } = await review(prior, INSPECTOR_UNIT_QUERY_BYTES);
  assert.ok(rows.length > 0 && rows.length < prior.length);
  assert.ok(remaining >= INSPECTOR_UNIT_QUERY_BYTES / 2);
  assert.ok(audits.reduce((sum, read) => sum + read.bytes, 0) <= INSPECTOR_UNIT_QUERY_BYTES / 2);
});

test("prior reads stop at the byte reserve without granting proof for later lines", async t => {
  const review = await priorReview(t, "x".repeat(1850) + "\nnext();\n");
  const { rows, audits, remaining, resolve } = await review([finding("first", 1), finding("later", 2)], 8192);
  assert.equal(audits.length, 1);
  assert.ok(remaining >= 4096 && remaining < 6144);
  assert.deepEqual(rows.map(r => r.fingerprint), ["first"]);
  assert.throws(() => resolve("later", rows[0]!.evidenceHandleId!), { code: "resolution" });
});

test("prior reads deduplicate a file-level finding and line one, with valid proof for both", async t => {
  const review = await priorReview(t, "fixed();\nother();\n");
  const { rows, audits, resolve } = await review([finding("file", null), finding("line", 1)]);
  assert.equal(audits.length, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.text, "fixed();");
  assert.equal(rows[0]!.line, 1);
  for (const fingerprint of ["file", "line"]) {
    const proof = resolve(fingerprint, rows[0]!.evidenceHandleId!).resolutions[0]!;
    assert.deepEqual(proof.range, { kind: "line", startLine: 1, endLineExclusive: 2 });
  }
});

for (const [reason, line, code, charged] of [
  ["a secret-shaped line", "ghp_" + "z".repeat(32), "denied_path", false],
  ["a line too large after prompt escaping", "<".repeat(800), "budget_exhausted", true],
  ["a line too large for the reader", "x".repeat(3000), "budget_exhausted", false],
  ["a line past end of file", "", null, true],
] as const) test("prior reads withhold both text and closure proof for " + reason, async t => {
  const review = await priorReview(t, "safe();\n" + line);
  const { text, rows, audits, remaining, resolve } = await review([finding("safe", 1), finding("hidden", 2)], 8192);
  assert.equal(audits.length, 2);
  const hidden = RepositoryQueryAuditMetadataSchema.parse(audits[1]);
  if (line) assert.ok(!text.includes(line));
  assert.throws(() => resolve("hidden", hidden.handles[0]?.evidenceHandleId ?? hidden.operationId), { code: "resolution" });
  assert.deepEqual(rows.map(row => row.fingerprint), ["safe"]);
  assert.equal(hidden.code, code);
  assert.equal(hidden.handles.length, 0);
  assert.equal(hidden.absentWorktreePath, undefined);
  assert.equal(hidden.bytes > 0, charged);
  assert.equal(remaining, 8192 - audits[0]!.bytes - hidden.bytes);
});
