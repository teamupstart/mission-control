// The parent supplied its private test home and captured the submission.
// Exit during planning, at the first durable rejection or during synthesis.
// No graceful engine stop can park the attempt for the restarted daemon.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { RepositoryReview } from "../../src/server/workflows/repository-review.ts";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { Assignment } from "../../src/server/workflows/local-inspector-assignment.ts";
import { openDb } from "../../src/server/db.ts";
import { WorkflowEngine } from "../../src/server/workflows/engine.ts";
import { WorkflowStore } from "../../src/server/workflows/store.ts";
import { createRepositoryReader } from "../../src/server/workflows/persona-workload/reader.ts";
import { DEFAULT_WORKFLOW_POLICY, emptyWorkflowCommandView } from "../../src/shared/workflow.ts";
import { localExecutor, usage } from "./local-inspector-accounting-fixture.ts";

const [submissionId, repo] = process.argv.slice(2) as [string, string];
const store = new WorkflowStore();
if (process.argv[4] === "planning") {
  const lease = RepositoryReview.prototype.inspectorLease;
  mock.method(RepositoryReview.prototype, "inspectorLease", async function (this: RepositoryReview, ...args: Parameters<typeof lease>) {
    const view = await lease.apply(this, args);
    // openInventory reads the directory only after the planning lease is live.
    return { ...view, get objectDirectory(): string { return process.exit(77); } };
  });
}
const rejection = process.argv[4];
if (rejection === "malformed" || rejection === "assignment") {
  const db = openDb();
  const transact = store.transact.bind(store);
  mock.method(store, "transact", (fn: Parameters<typeof transact>[0]) => {
    const result = transact(fn);
    // Stop immediately after the first commit that exposes the failure.
    if (!db.isTransaction && db.prepare(`SELECT 1 FROM workflow_repository_workloads w
        JOIN workflow_node_attempts a ON a.id=w.attempt_id WHERE a.submission_id=?
        AND w.state='failed' AND w.error_code='invalid_verdict'`).get(submissionId)) process.exit(78);
    return result;
  });
}
const executor = localExecutor(store, async ({ request, mcp, signal }) => {
  if (request.inspectorUnit!.role === "integration") {
    assert.equal(request.accounting.attempt, 4);
    process.exit(0);
  }
  const { unitId, items } = JSON.parse(request.prompt.split("<assignment>\n").at(-1)!.split("\n")[0]!) as {
    unitId: string; items: Assignment[];
  };
  assert.equal(items.length, 1);
  const { id, anchor, searches } = items[0]!;
  const descriptor = mcp.args.find(arg => arg.startsWith("REPOSITORY_MCP_DESCRIPTOR="))!.split("=")[1]!;
  const settings = JSON.parse(await readFile(descriptor, "utf8"));
  const rows: string[] = [];
  const reader = createRepositoryReader({ ...settings, signal, audit: async a => { rows.push(JSON.stringify(a) + "\n"); } });
  const read = await reader.query("read", { path: anchor.path, unit: "byte", start: anchor.byte, length: 1 });
  const evidence = read.items[0]!.evidenceHandleId!;
  for (const query of searches) {
    const result = await reader.query("search", { query, caseSensitive: true });
    assert.equal(result.itemCount, 0);
  }
  const journal = rows.join("");
  await writeFile(settings.auditPath, journal);
  await writeFile(settings.auditPath + ".seal", JSON.stringify({
    workloadId: request.workloadId, attemptId: request.attemptId, count: rows.length,
    sha256: createHash("sha256").update(journal).digest("hex"),
  }));
  return { verdict: { version: 1, unitId: rejection === "assignment" ? "0".repeat(64) : unitId,
    ...(rejection === "malformed" && { extra: true }), summary: "Reviewed", saturated: false,
    items: [{ id, evidence, assessment: "Checked", confirmed: [] }], gaps: [], resolved: [], interactions: [], findings: [] }, usage };
});
const engine = new WorkflowEngine(store, undefined, {
  workflowPolicy: () => ({ ...DEFAULT_WORKFLOW_POLICY, checksEnabled: true, repoAllowlist: [repo] }),
  workflowCommand: slot => ({ ...emptyWorkflowCommandView(slot), maxRuns: 1 }),
  repositoryExecutor: executor,
});
engine.start();
engine.activateSubmission(submissionId);
setTimeout(() => process.exit(82), 30_000);
