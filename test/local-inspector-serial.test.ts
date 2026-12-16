// A model response spends a call. Only audited receipts from the whole frozen
// comparison, including the last synthesis, can spend the workflow's pass edge.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import type { InspectorUnit, LocalInspectorFinding } from "../src/shared/inspector-review.ts";
import type { Assignment, ReviewCapacity } from "../src/server/workflows/local-inspector-assignment.ts";
import type { ProviderLaunch } from "./helpers/local-inspector-accounting-fixture.ts";
import { ProviderFailure } from "../src/server/llm/provider-failure.ts";
import { WorkflowCheckOutcomeSchema } from "../src/shared/protocol.ts";
import { DEFAULT_WORKFLOW_POLICY, emptyWorkflowCommandView } from "../src/shared/workflow.ts";
import { settleRepositoryArtifacts } from "./helpers/repository-artifacts.ts";

process.env.MISSION_HOME = tempDir("serial-review-");
const { seed, graph, capture, enableLocalInspector, localExecutor, repository } =
  await import("./helpers/local-inspector-accounting-fixture.ts");
const { openDb, closeDb } = await import("../src/server/db.ts");
const { fingerprint } = await import("../src/server/inspector/marker.ts");
const { workflowJson } = await import("../src/server/workflows/store.ts");
const { WorkflowEngine } = await import("../src/server/workflows/engine.ts");
const { WorkflowCommandArtifactService } = await import("../src/server/workflows/command-artifacts.ts");
const { createRepositoryReader } = await import("../src/server/workflows/persona-workload/reader.ts");
const { repositoryWorkerResult, repositoryOutputSchema } = await import("../src/server/workflows/persona-workload/providers.ts");
const { repositoryWorkerReplyIssue } = await import("../src/server/workflows/persona-workload/local-ownership.ts");
const { verifyInspectorUnit } = await import("../src/server/workflows/local-inspector-evidence.ts");
const { InspectorUnitSchema } = await import("../src/shared/inspector-review.ts");
const { renderAssignment } = await import("../src/server/workflows/local-inspector-assignment.ts");
const { INSPECTOR_UNIT_CAPABILITY, RepositoryOperationSchemas } = await import("../src/shared/repository-access.ts");
const { openInspectorLedger, digest } = await import("../src/server/workflows/local-inspector-ledger.ts");
enableLocalInspector();
after(async () => { await settleRepositoryArtifacts(); closeDb(); });

function submission(large: boolean, scenario: string) {
  const empty = scenario.startsWith("empty-");
  if (scenario === "additional-search" || scenario === "read-exhaustion") return repository({ "consumer.ts": "registerAlias();\n" });
  const crlf = scenario.startsWith("crlf-");
  if (!large && !empty && !crlf && !scenario.startsWith("shared-term") && !scenario.startsWith("cross-file-") &&
      !["capacity-raised", "mandatory-hits", "mandatory-overflow"].includes(scenario)) return repository();
  const repo = tempDir("serial-submission-");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Test",
    "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  function submit(base: string) {
    const tree = git("write-tree");
    const head = git("commit-tree", tree, "-p", base, "-m", "submission");
    git("update-ref", "HEAD", head);
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    return { repo, base, head, tree };
  }
  if (scenario.startsWith("cross-file-")) {
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    // The consumer sorts first and has no declaration of its own.
    writeFileSync(join(repo, "calls.ts"), "invoke();\n".repeat(scenario === "cross-file-49" ? 48 : 49));
    writeFileSync(join(repo, "service.ts"), "export function invoke() {}\n");
    git("add", ".");
    return submit(base);
  }
  if (scenario === "mandatory-hits" || scenario === "mandatory-overflow") {
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    if (scenario === "mandatory-overflow") {
      for (const dir of ["api", "web"]) {
        mkdirSync(join(repo, dir));
        writeFileSync(join(repo, dir, "repeated.ts"), "repeated();\n".repeat(25));
      }
    } else for (const prefix of ["A", "B"]) {
      const lines = Array.from({ length: 25 }, (_, i) => "const " + prefix + String(i).padStart(2, "0") + " = 1;\n");
      writeFileSync(join(repo, "module" + prefix + ".ts"), lines.join(""));
    }
    git("add", ".");
    return submit(base);
  }
  if (scenario === "directory-guidance") {
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    // Eight disjoint branches with eight directories each. Each group fits,
    // but probing every directory again at integration would take 128 reads.
    for (let i = 0; i < 8; i++) {
      const dir = join(repo, "branch" + i, "a/b/c/d/e/f/g");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "file" + i + ".ts"), "x".repeat(260) + "\n");
    }
    git("add", ".");
    return submit(base);
  }
  if (scenario === "denied-consumer") {
    writeFileSync(join(repo, "caller.ts"), "alpha();\naws_secret_access_key = fixture-value\n");
    git("add", ".");
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    for (const name of ["alpha", "beta"]) writeFileSync(join(repo, name + ".ts"), "x".repeat(260) + "\n");
    git("add", ".");
    return submit(base);
  }
  if (scenario.startsWith("shared-term")) {
    writeFileSync(join(repo, "caller.ts"), "client();\nclient();\n");
    git("add", ".");
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    for (const dir of ["api", "web"]) {
      mkdirSync(join(repo, dir));
      writeFileSync(join(repo, dir, "client.ts"), "new\n");
    }
    git("add", ".");
    return submit(base);
  }
  if (scenario === "capacity-raised") {
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    writeFileSync(join(repo, "long.txt"), "x".repeat(66_000));
    git("add", ".");
    return submit(base);
  }
  if (scenario === "integration-102" || scenario === "capacity-lowered") {
    writeFileSync(join(repo, "caller.ts"), "alpha beta gamma\n".repeat(34));
    git("add", ".");
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    for (const name of ["alpha", "beta", "gamma"]) writeFileSync(join(repo, name + ".ts"), "x".repeat(260) + "\n");
    git("add", ".");
    return submit(base);
  }
  if (crlf || scenario.startsWith("nested-")) {
    if (crlf) git("config", "core.autocrlf", "input");
    if (crlf) writeFileSync(join(repo, "later.txt"), "α\nbefore\n");
    else writeFileSync(join(repo, "survivor.ts"), scenario === "nested-conflict" ? "invokeAlias(); // edit01\n" : "invokeAlias();\n");
    git("add", ".");
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    if (crlf) writeFileSync(join(repo, "later.txt"), "α\r\nXfter\r\n");
    else {
      writeFileSync(join(repo, "edit00.txt"), "new\n");
      writeFileSync(join(repo, "edit01.txt"), "new\n");
      // Force a second synthesis level with both small edits in the first content unit.
      writeFileSync(join(repo, "tail.txt"), "filler\n".repeat(300));
    }
    git("add", ".");
    return submit(base);
  }
  if (scenario.startsWith("packed-")) {
    // The first unit fits addition A and the old side of replacement B.
    // The new side of B must spill into a second unit.
    const path = join(repo, "library.ts");
    writeFileSync(join(repo, "caller.ts"), 'import "./library";\n');
    writeFileSync(path, "unchanged();\n// " + "B".repeat(240) + "\n");
    git("add", ".");
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    writeFileSync(path, "// " + "A".repeat(80) + "\nunchanged();\n// " + "C".repeat(300) + "\n");
    git("add", ".");
    return submit(base);
  }
  if (scenario === "independent-edits" || scenario === "replacement-conflict") {
    // Each 300-byte change fits alone. Context separates independent additions.
    const path = join(repo, "library.ts");
    const separate = scenario === "independent-edits";
    const a = "// " + "A".repeat(300) + "\n", b = "// " + "B".repeat(300) + "\n";
    writeFileSync(join(repo, "caller.ts"), 'import "./library";\n');
    writeFileSync(path, separate ? "unchanged();\n" : a);
    git("add", ".");
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    writeFileSync(path, separate ? a + "unchanged();\n" + b : b);
    git("add", ".");
    return submit(base);
  }
  const oldSide = scenario.startsWith("old-side-");
  const clean = oldSide || ["clean-divided", "assessment-capacity", "resolution", "resolution-conflict"].includes(scenario);
  // Four partitions each search the module stem. Only the first also searches the declaration.
  const limit = scenario.startsWith("confirm-") ? Number(scenario.slice("confirm-".length)) : 0;
  const survivor = ["consumer-conflict", "consumer-links"].includes(scenario) ? 'import "./deleted";\n'
    : scenario.startsWith("consumer-") ? "prep\ncallSite();\nextra\nother\n"
    : limit ? "// deleted\n".repeat(12) + "removedHelper();\n".repeat(limit - 48)
    : oldSide ? "import { removedHelper } from './replacement';\nremovedHelper();\n"
    : clean ? "export const safe = true;\n" : "removedHelper();\n".repeat(scenario === "divided" ? 14 : 1);
  writeFileSync(join(repo, "survivor.ts"), scenario === "resolution" ? "unsafe();\nexport const fixed = true;\n" : survivor);
  let tail = empty ? "" : clean ? "SAFE_TAIL\n" : "LAST_DEFECT\n";
  if (scenario === "resolution-conflict") tail = "LAST_DEFECT\nexport const fixed = true;\n";
  if (scenario === "declaration-quota") tail = Array.from({ length: 33 }, (_, i) => `export interface Added${i} {}\n`).join("");
  writeFileSync(join(repo, "zz-last.ts"), tail);
  git("add", ".");
  const blob = (body: string) => execFileSync("git", ["-C", repo, "hash-object", "-w", "--stdin"],
    { input: body, encoding: "utf8" }).trim();
  const removed = blob("export function removedHelper() {}\n" + "// old material\n".repeat(scenario === "assessment-capacity" ? 300 : 160));
  const priorCaller = oldSide ? blob("import { removedHelper } from './deleted';\nremovedHelper();\n") : git("rev-parse", ":survivor.ts");
  const before = execFileSync("git", ["-C", repo, "mktree"], { encoding: "utf8", input:
    (empty ? "" : "100644 blob " + removed + "\tdeleted.ts\n") + "100644 blob " + priorCaller + "\tsurvivor.ts\n" }).trim();
  return submit(git("commit-tree", before, "-m", "base"));
}

const issue = (path: string, title: string) => ({ path, title, severity: "major" as const, line: null, body: "Fix the affected caller." });

const removalAssessment = "The removed helper has no live registration or schema consumer.";
const groupAssessment = "The registration and schema remain compatible across this partition.";

function assignmentFor(request: ProviderLaunch["request"]) {
  return JSON.parse(request.prompt.split("<assignment>\n").at(-1)!.split("\n")[0]!) as {
    unitId: string; role: string; items: Assignment[];
  };
}

async function respond(launch: ProviderLaunch, scenario: string, resolve?: LocalInspectorFinding) {
  const { request, signal } = launch;
  const assignment = assignmentFor(request);
  const descriptor = launch.mcp.args.find(arg => arg.startsWith("REPOSITORY_MCP_DESCRIPTOR="))!.split("=")[1]!;
  const settings = JSON.parse(await readFile(descriptor, "utf8"));
  const rows: string[] = [];
  const options: Parameters<typeof createRepositoryReader>[0] = {
    ...settings, signal, audit: async a => { rows.push(JSON.stringify(a) + "\n"); },
  };
  assert.equal(digest(options.inspectorUnit), digest(request.inspectorUnit));
  if (scenario === "old-side-mismatch" && assignment.role === "integration") {
    options.inspectorUnit!.oldRanges![0]!.digest = "0".repeat(64);
  }
  const reader = createRepositoryReader(options);
  if (scenario === "directory-guidance") {
    const paths = ["personas/INSPECTOR.md", "INSPECTOR.md", "AGENTS.md", "CLAUDE.md"];
    if (assignment.role === "content") {
      const parts = assignment.items[0]!.anchor.path.split("/");
      while (parts.pop() && parts.length) paths.push(parts.join("/") + "/AGENTS.md", parts.join("/") + "/CLAUDE.md");
    }
    for (const path of paths) {
      const result = await reader.query("read", { path, verifyAbsence: true });
      assert.equal(result.status, "ok");
    }
  }
  const verdict: InspectorUnit = { version: 1, unitId: assignment.unitId, summary: "Reviewed",
    saturated: false, items: [], gaps: [], resolved: [], interactions: [], findings: [] };
  if (scenario === "search-exhaustion" || scenario === "read-exhaustion") {
    // Use call cancellations to fill slots without exhausting the independent
    // result byte allowance. The anchor and required search get the last two.
    for (let i = 0; i < request.budgets.attemptCalls - 2; i++) {
      const result = await reader.query("glob", {}, AbortSignal.abort());
      assert.equal(result.status, "cancelled");
    }
  }
  for (const { id, anchor: { path, byte }, searches, edges, ranges } of assignment.items) {
    if (scenario === "unit-without-query") {
      verdict.items.push({ id, evidence: randomUUID(), assessment: "Checked", confirmed: [] });
      continue;
    }
    const source = byte === "empty"
      ? await reader.query("glob", { glob: scenario === "empty-other" ? "survivor.ts" : path })
      : await reader.query("read", byte === "absence" ? { path, verifyAbsence: true }
        : { path, unit: "byte", start: scenario === "crlf-unconverted" ? Buffer.byteLength("α\n") : byte, length: 1 });
    assert.equal(source.status, "ok");
    if (byte === "empty") assert.equal(source.itemCount, 1);
    if (scenario.startsWith("crlf-")) {
      assert.notEqual(settings.view.worktreeTree, settings.view.worktreeDiffTree);
      assert.equal(Buffer.from(source.items[0]!.text!, "base64").toString(), scenario === "crlf-unconverted" ? "\n" : "X");
    }
    const evidence = typeof byte === "number" ? source.items[0]!.evidenceHandleId! : source.operationId;
    let assessment = "Checked";
    if (scenario === "clean-divided") {
      if (searches.includes("removedHelper")) assessment = removalAssessment;
      if (assignment.role === "group") assessment = groupAssessment + " " + id;
    }
    // Valid short replies can expand when escaped as untrusted prompt data.
    if (scenario === "assessment-capacity") assessment = "<".repeat(600);
    verdict.items.push({ id, evidence, assessment, confirmed: edges?.map(e => e.id) ?? [] });
    if (resolve && searches.includes("removedHelper")) {
      const read = await reader.query("read", { path: resolve.path, unit: "line", start: resolve.line! - 1, length: 1 });
      assert.equal(read.status, "ok");
      assert.equal(read.items[0]!.text, "export const fixed = true;");
      verdict.resolved.push({ fingerprint: resolve.fingerprint, evidence: read.items[0]!.evidenceHandleId! });
    }
    // The reader gives a separate handle per line. A context search gives one
    // multi-line handle for comparison with a fresh read in the next unit.
    const first = request.accounting.attempt === 1;
    const edit = ranges?.[scenario === "packed-conflict" && first ? 1 : 0]?.[4] ?? 0;
    if (path === "deleted.ts" && assignment.role === "content" && request.accounting.attempt <= 2 &&
        ["consumer-overlap", "consumer-adjacent", "consumer-bytes", "consumer-mixed"].includes(scenario)) {
      const consumer = "survivor.ts";
      let hit;
      if (first && scenario !== "consumer-bytes") {
        hit = await reader.query("search", { query: "callSite", caseSensitive: true, context: scenario === "consumer-mixed" ? 0 : 1 });
      } else if (scenario === "consumer-bytes" || scenario === "consumer-mixed") {
        hit = await reader.query("read", { path: consumer, unit: "byte", start: first ? 0 : 4, length: 6 });
      } else {
        hit = await reader.query("read", { path: consumer, unit: "line", start: scenario === "consumer-adjacent" ? 3 : 1, length: 1 });
      }
      assert.equal(hit.status, "ok");
      assert.equal(hit.items.length, 1);
      assert.equal(hit.items[0]!.path, consumer);
      verdict.interactions.push({ source: id, edit, consumer: hit.items[0]!.evidenceHandleId!,
        disposition: first ? "compatible" : "defect", reason: "Checked call site" });
      if (!first) verdict.findings.push(issue(path, "Surviving caller"));
    }
    const queries = scenario === "additional-search" ? [...searches, "registerAlias"] : searches;
    for (const query of queries) {
      if (scenario === "queued-search") {
        const controller = new AbortController();
        const ahead = reader.query("glob", { glob: path });
        const cancelled = reader.query("search", { query, caseSensitive: true, glob: "**", context: 0 }, controller.signal);
        controller.abort();
        assert.equal((await ahead).status, "ok");
        assert.equal((await cancelled).status, "cancelled");
      }
      const result = await reader.query("search", { query, caseSensitive: true });
      assert.equal(result.status, "ok");
      for (const hit of result.items) {
        // Both partitions see the same import through their required module search.
        // The second reviewer reports a defect where the first saw compatibility.
        const caller = (hit.path === "caller.ts" && ["independent-edits", "replacement-conflict", "packed-edits", "packed-conflict"].includes(scenario) && !first) ||
          !scenario.startsWith("old-side-") && hit.path === "survivor.ts" && (query === "removedHelper" ||
          (scenario === "consumer-conflict" && request.accounting.attempt === 2));
        if (scenario === "false-clean" && caller) continue;
        verdict.interactions.push({ source: id, edit, consumer: hit.evidenceHandleId!,
          disposition: caller ? "defect" : "compatible",
          reason: scenario === "divided" ? "Checked consumer. ".repeat(25).trim() : "Checked consumer" });
        if (caller && !verdict.findings.length) verdict.findings.push(issue(path, "Surviving caller"));
      }
    }
  }
  if (scenario === "denied-consumer" && assignment.role === "integration") {
    const window = { path: "caller.ts", start: 0, length: 1 };
    const denied = await reader.query("read", { ...window, unit: "byte" });
    assert.equal(denied.code, "denied_path");
    // A different successful query on the same path cannot clear the refused byte window.
    assert.equal((await reader.query("read", { ...window, unit: "line" })).status, "ok");
  }
  if (scenario.startsWith("old-side-") && assignment.role !== "content") {
    assert.match(request.prompt, /layer base, unit byte/);
    const ranges = request.inspectorUnit!.oldRanges!;
    assert.ok(ranges.length);
    for (const range of ranges) {
      const bad = assignment.role === "integration" && scenario !== "old-side-complete";
      const length = bad && scenario === "old-side-mismatch" ? 1
        : range.end - range.start + (bad && scenario === "old-side-outside" ? 1 : 0);
      const read = await reader.query("read", { path: range.path, layer: "base", unit: "byte", start: range.start, length });
      if (bad) {
        assert.equal(read.code, scenario === "old-side-outside" ? "denied_path" : "unavailable");
        assert.deepEqual(read.items, []);
        break; // Submit the otherwise clean reply even though reconciliation failed.
      }
      assert.equal(read.status, "ok");
      const body = Buffer.concat(read.items.map(i => Buffer.from(i.text!, "base64")));
      assert.equal(createHash("sha256").update(body).digest("hex"), range.digest);
      if (range.path === "deleted.ts" && range.start === 0) assert.match(body.toString(), /^export function removedHelper/);
      if (range.path === "survivor.ts") assert.equal(body.toString(), "import { removedHelper } from './deleted';\n");
    }
    if (assignment.role === "integration") {
      const caller = await reader.query("read", { path: "survivor.ts", start: 0, length: 1 });
      assert.equal(caller.items[0]!.text, "import { removedHelper } from './replacement';");
    }
  }
  if (scenario.startsWith("nested-")) {
    if (assignment.role === "content" && assignment.items.some(item => item.anchor.path === "edit00.txt"))
      verdict.findings.push(issue("edit00.txt", "Content issue"));
    if (assignment.role === "group" && assignment.items[0]!.anchor.path === "edit00.txt")
      verdict.findings.push(issue("edit01.txt", "Group issue"));
    if (assignment.role === "integration") {
      const group = assignment.items[0]!;
      const responsible = group.sources![0]!.sources![1]!;
      assert.equal(group.anchor.path, "edit00.txt");
      assert.equal(responsible.anchor.path, "edit01.txt");
      const found = await reader.query("search", { query: "invokeAlias", caseSensitive: true });
      assert.equal(found.status, "ok");
      assert.equal(found.items.length, 1);
      assert.equal(found.items[0]!.path, "survivor.ts");
      verdict.interactions.push({ source: responsible.id, edit: responsible.ranges![0]![4], consumer: found.items[0]!.evidenceHandleId!,
        disposition: "defect", reason: "The second edit breaks the unchanged caller" });
      if (scenario === "nested-defect") verdict.interactions.push({
        source: group.sources![0]!.sources![0]!.id, edit: group.sources![0]!.sources![0]!.ranges![0]![4],
        consumer: found.items[0]!.evidenceHandleId!,
        disposition: "compatible", reason: "The first edit preserves this caller's contract",
      });
      verdict.findings.push(issue(responsible.anchor.path, "Integration issue"));
    }
  }
  if (scenario === "shared-term-omitted") verdict.interactions.pop();
  if (scenario === "search-exhaustion" || scenario === "read-exhaustion") {
    assert.equal(rows.length, request.budgets.attemptCalls);
    const refused = scenario === "read-exhaustion"
      ? await reader.query("read", { path: "consumer.ts", start: 0, length: 1 })
      : await reader.query("search", { query: "extraCaller", caseSensitive: true });
    assert.equal(refused.code, "budget_exhausted");
    assert.equal(JSON.parse(rows.at(-1)!).operationId, refused.operationId);
    const later = await reader.query("search", { query: "anotherCaller", caseSensitive: true });
    assert.equal(later.code, "budget_exhausted");
    assert.equal(rows.length, request.budgets.attemptCalls + 1);
  }
  if (scenario.startsWith("failed-search-")) {
    const extra = { query: "otherConsumer", caseSensitive: true };
    options.gitBinary = join(descriptor, "unavailable");
    const failed = await reader.query("search", extra);
    assert.equal(failed.status, "failed");
    assert.equal(failed.code, "unavailable");
    options.gitBinary = settings.gitBinary;
    const query = scenario === "failed-search-retried" ? extra.query : "differentConsumer";
    const retry = await reader.query("search", { ...extra, query });
    assert.equal(retry.status, "ok");
    assert.equal(retry.itemCount, 0);
  }
  if (scenario === "clean-divided") verdict.items.reverse();
  if (request.prompt.includes("LAST_DEFECT")) verdict.findings.push(issue("zz-last.ts", "Tail issue"));
  if (scenario === "disagreement" && assignment.role === "integration") verdict.items[0]!.confirmed = [];
  if (scenario === "wrong-unit") verdict.unitId = digest([assignment.unitId, "other"]);
  if (scenario === "saturated") verdict.saturated = true;
  if (scenario === "missing") verdict.items = [];
  if (scenario === "gap") verdict.gaps.push({ item: verdict.items[0]!.id, missing: "handler", check: "routing" });
  if (scenario === "substitution") verdict.items[0]!.evidence = randomUUID();
  if (scenario === "secret") verdict.summary = "ghp_" + "a".repeat(40);
  if (scenario === "retention" || scenario === "publication-blocking") verdict.findings.push(issue("submitted.txt", "Retain this issue"));
  if (scenario === "closure") verdict.resolved.push({ fingerprint: "unowned", evidence: verdict.items[0]!.evidence });
  const journal = rows.join("");
  await writeFile(settings.auditPath, journal);
  if (scenario !== "unsealed") await writeFile(settings.auditPath + ".seal", JSON.stringify({
    workloadId: request.workloadId, attemptId: request.attemptId, count: rows.length,
    sha256: createHash("sha256").update(journal).digest("hex"),
  }));
  return { verdict: scenario === "malformed" ? { ...verdict, complete: true } : verdict,
    usage: { input_tokens: 36, output_tokens: 14, ...(scenario === "unknown" ? {} : { total_cost_usd: 0.12 }) } };
}

async function exercise(id: string, large = false, capacity?: ReviewCapacity) {
  process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES = large ? "480" : "400000";
  const source = submission(large, id);
  const single = { ...graph, nodes: graph.nodes.filter(n => n.id !== "inspect-again"),
    edges: graph.edges.filter(e => e.target !== "inspect-again" && e.id !== "repair-again")
      .map(e => e.id === "end" ? { ...e, source: "inspect" } : e) };
  const store = seed(id, source.repo, single);
  const artifacts = new WorkflowCommandArtifactService();
  const runId = "run-" + id;
  let submissionId = "submission-" + id;
  const prior = id === "resolution-conflict" ? {
    ...issue("zz-last.ts", "Tail issue"), line: 2, fingerprint: fingerprint("zz-last.ts", "Tail issue"),
  } : undefined;
  if (prior) {
    // Make the engine load the previous blocker from a retained first-round review.
    const attemptId = id + "-prior";
    store.insertAttempt({ id: attemptId, submissionId, nodeId: "inspect", state: "running",
      attempt: 1, persona: null, inputFingerprint: "prior", now: 4 });
    assert.ok(store.reserveCheckRun(runId, attemptId, "inspector", 2, null).granted);
    const retained = artifacts.retainFindings({ runId, submissionId, attemptId }, Buffer.from(JSON.stringify([prior])));
    store.finishAttempt(attemptId, { state: "completed", output: workflowJson({
      slot: "inspector", status: "failed", command: null, exitCode: null, output: "", truncatedBytes: 0,
      note: prior.title, artifacts: [retained], localInspector: { status: "failed", findingCount: 1,
        publicationTree: null, baseRef: null, mergeBase: null, blockingSeverity: "major" },
    }) }, 5);
    store.setSubmissionState(submissionId, "failed", 6);
    submissionId += "-repair";
    store.createRepairSubmission({ id: submissionId, runId, round: 2, triggerSource: "manual",
      triggerKey: "manual:" + submissionId, context: {}, evidence: {}, now: 7 });
  }
  await capture(store, submissionId, id === "base" ? { ...source, base: source.head } : source);
  if (id === "allowance-exhausted") {
    // A different gate spent this shared Command allowance. This node has no prior review.
    const earlier = store.insertAttempt({ id: "spent-claim", submissionId, nodeId: "earlier-inspector",
      state: "running", attempt: 1, persona: null, inputFingerprint: "prior", now: Date.now() });
    assert.ok(store.reserveCheckRun(runId, earlier.id, "inspector", 1, null).granted);
    store.finishAttempt(earlier.id, { state: "completed" }, Date.now());
  }
  const version = store.getWorkflowVersion("workflow-" + id, 1)!;
  const launches: ProviderLaunch["request"][] = [];
  const replies: InspectorUnit[] = [];
  let active = 0, scheduled = 0;
  const failures: unknown[] = [];
  let allowed = true;
  const engine = new WorkflowEngine(store, undefined, {
    serialInspector: { context: 0, capacity },
    workflowCommand: id.startsWith("allowance-") ? slot => ({
      ...emptyWorkflowCommandView(slot), maxRuns: 1, onBudgetExhausted: "skip",
    }) : undefined,
    workflowPolicy: () => {
      if (id.startsWith("publication-") && launches[0] && openDb().prepare(
        "SELECT 1 FROM workflow_inspector_operations WHERE attempt_id=? AND state='accepted'").get(launches[0].attemptId)) {
        if (id === "publication-revoked" || id === "publication-blocking") allowed = false;
        if (id === "publication-comparison")
          openDb().prepare("UPDATE workflow_submissions SET local_inspector_comparison_json=NULL WHERE id=?").run(submissionId);
      }
      return { ...DEFAULT_WORKFLOW_POLICY, checksEnabled: allowed, repoAllowlist: [source.repo] };
    },
    commandArtifacts: id === "retention" ? undefined : artifacts,
    schedule: async fn => {
      scheduled++;
      active++;
      try { return await fn(); } finally { active--; }
    },
    repositoryExecutor: id === "unconfirmed" ? {
      repositoryEvidenceCapability: "repository_evidence_v1", inspectorUnitCapability: INSPECTOR_UNIT_CAPABILITY,
      dispatch(request) { launches.push(request); throw new Error("Disconnected"); },
      async cancel() { throw new Error("Unconfirmed teardown"); },
      async reconcile() { throw new Error("Still disconnected"); },
    } : id === "unsupported" ? {
      repositoryEvidenceCapability: "repository_evidence_v1",
      dispatch() { throw new Error("Should not dispatch"); },
      async cancel() {}, async reconcile() { throw new Error("Should not reconcile"); },
    } : localExecutor(store, async launch => {
      try {
        assert.equal(active, 1);
        assert.equal(store.localReviewState(runId, version).kind, "pending");
        assert.equal(store.checkRunsSpent(runId, "inspector", null), prior ? 2 : 1);
        assert.equal(store.latestAttemptForNode(submissionId, "inspect")?.state, "running");
        launches.push(launch.request);
        if (id === "auth" && launches.length !== 2) throw new ProviderFailure("Login refused with private diagnostic", null, "authentication");
        const result = await respond(launch, id, prior);
        replies.push(result.verdict);
        if (id === "revoked") allowed = false;
        if (id === "audit-hole" && launch.request.inspectorUnit?.role === "integration") {
          openDb().prepare("UPDATE workflow_repository_queries SET audit_json=json_set(audit_json,'$.bytes',0) WHERE workload_id=?")
            .run(launches[0]!.workloadId);
        }
        return result;
      } catch (error) {
        if (!(id === "auth" && error instanceof ProviderFailure)) failures.push(error);
        throw error;
      }
    }, undefined, undefined, id === "auth" ? async (provider, _home, review) => {
      review!.credentials!.copy(launches.length === 0 ? "original" : "rotated", "login", provider);
      return {};
    } : undefined),
  });
  engine.start();
  try {
    engine.activateSubmission(submissionId);
    const start = performance.now();
    for (;;) {
      const attempt = store.latestAttemptForNode(submissionId, "inspect");
      if (attempt && ["completed", "error"].includes(attempt.state)) {
        if (failures.length) throw failures[0];
        assert.equal(scheduled, launches.length);
        const calls = openDb().prepare("SELECT * FROM workflow_llm_calls WHERE node_attempt_id=? ORDER BY attempt").all(attempt.id);
        const op = openDb().prepare("SELECT * FROM workflow_inspector_operations WHERE attempt_id=?").get(attempt.id);
        return { attempt, calls, op, launches, replies, store, runId, artifacts, match: store.localReviewState(runId, version) };
      }
      if (performance.now() - start > (id === "directory-guidance" ? 90000 : 30000)) throw Error("Timed out");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } finally { await engine.stop(); }
}

test("a fitting compact review uses one paid call, one aggregate and strict result helpers for both providers", async () => {
  const { attempt, op, calls, launches, match } = await exercise("compact");
  assert.equal(attempt.state, "completed", attempt.error ?? "");
  assert.equal(op?.state, "accepted");
  assert.equal(match.kind, "passed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.cost_usd, 0.12);
  assert.equal(launches[0]!.inspectorUnit?.role, "single");
  for (const provider of ["claude", "codex"] as const) {
    const req = { ...launches[0]!, execution: { ...launches[0]!.execution, provider } };
    assert.match(JSON.stringify(repositoryOutputSchema(req)), /inspector_unit_v1/);
    const saved = openDb().prepare("SELECT receipt_json FROM workflow_inspector_units WHERE call_id=?").get(calls[0]!.id!);
    const verdict = JSON.parse(String(saved!.receipt_json)).reply;
    const result = repositoryWorkerResult(req, { verdict, usage: {} });
    assert.equal(result.status, "completed");
    assert.equal(repositoryWorkerReplyIssue(JSON.stringify(result)), null);
    assert.equal(repositoryWorkerResult(req, { verdict: { ...verdict, unknown: true }, usage: {} }).status, "failed");
    assert.equal(repositoryWorkerResult(req, { verdict: { summary: "complete" }, usage: {} }).status, "failed");
  }
});

test("two synthesis levels preserve over 8,000 bytes of unchanged caller evidence and the last range in one review", async () => {
  const { attempt, calls, launches, match, store, op, runId, artifacts } = await exercise("divided", true);
  assert.equal(attempt.state, "completed", attempt.error ?? "");
  assert.equal(op?.state, "accepted");
  assert.equal(match.kind, "none");
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
  assert.equal(calls.length, launches.length);
  assert.ok(calls.every((c, i) => c.cost_usd === 0.12 && c.id === launches[i]!.workloadId && c.state === "succeeded"));
  assert.ok(launches.some(r => r.inspectorUnit?.role === "group" && r.prompt.includes("survivor.ts")));
  assert.equal(launches.at(-1)?.inspectorUnit?.role, "integration");
  const group = launches.find(r => r.inspectorUnit?.role === "group")!;
  const inherited = assignmentFor(group).items.flatMap(item => item.edges ?? []);
  assert.equal(inherited.length, 14);
  assert.ok(Buffer.byteLength(JSON.stringify(inherited)) > 8000);
  assert.deepEqual(assignmentFor(launches.at(-1)!).items.flatMap(item => item.edges ?? []), inherited);
  assert.match(launches.at(-1)!.prompt, /Surviving caller/);
  assert.match(launches.at(-1)!.prompt, /Tail issue/);
  assert.equal(new Set(launches.map(r => r.deadline)).size, 1);
  const retained = artifacts.listForAttempt(attempt.id);
  assert.equal(retained.length, 1);
  assert.deepEqual(artifacts.readLocalInspectorFindings(runId, attempt.id, retained[0]!.id).map(f => f.path).sort(),
    ["deleted.ts", "zz-last.ts"]);
});

test("clean divided review carries assessments by ID through integration before one Command pass and Shipping match", async () => {
  const { attempt, launches, store, runId, op, match } = await exercise("clean-divided", true);
  const version = store.getWorkflowVersion("workflow-clean-divided", 1)!;
  const passEdge = version.graph.edges.find(e => e.source === "inspect" && e.sourcePort === "pass");
  assert.ok(passEdge);
  assert.equal(store.listReceipts(attempt.submissionId).filter(r => r.edgeId === passEdge.id).length, 1);
  const roles = launches.map(r => r.inspectorUnit!.role);
  assert.ok(roles.filter(role => role === "content").length > 4);
  assert.ok(roles.includes("group"));
  assert.equal(roles.indexOf("integration"), roles.length - 1);
  const first = assignmentFor(launches[0]!).items.find(item => item.searches.includes("removedHelper"))!;
  const group = assignmentFor(launches.find(r => r.inspectorUnit!.role === "group")!);
  const child = group.items[0] as Assignment & { sources: unknown[] };
  assert.deepEqual(child.edges, []);
  assert.deepEqual(child.sources, [{ ...first, assessment: removalAssessment }]);
  const integration = assignmentFor(launches.at(-1)!);
  const parent = integration.items.find(item => item.id === group.unitId) as Omit<Assignment, "sources"> & {
    sources: { id: string; anchor: Assignment["anchor"]; assessment: string; sources: Assignment[] }[];
  };
  assert.deepEqual(parent.sources.map(s => [s.id, s.assessment]),
    group.items.map(item => [item.id, groupAssessment + " " + item.id]));
  assert.deepEqual(parent.sources[0]!.sources, child.sources);
  assert.equal(attempt.state, "completed", attempt.error ?? "");
  assert.equal(store.listAttempts(attempt.submissionId).filter(a => a.nodeId === "inspect").length, 1);
  const outcome = WorkflowCheckOutcomeSchema.parse(attempt.output);
  assert.equal(outcome.status, "passed");
  assert.equal(outcome.localInspector?.status, "passed");
  assert.equal(outcome.localInspector?.findingCount, 0);
  assert.equal(op?.state, "accepted");
  assert.equal(match.kind, "passed");
  assert.equal(match.match.attemptId, attempt.id);
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
});

test("assessments that cannot fit the rendered synthesis prompt leave an explicit gap", async () => {
  const { attempt, launches, op, match } = await exercise("assessment-capacity", true);
  assert.ok(launches.some(r => r.inspectorUnit?.role === "group"));
  assert.ok(launches.every(r => Buffer.byteLength(r.prompt) <= 64_000));
  assert.equal(attempt.state, "error");
  assert.equal(op?.state, "incomplete");
  assert.equal(JSON.parse(String(op?.gap_json)).code, "capacity");
  assert.equal(op?.aggregate_json, null);
  assert.equal(match.kind, "none");
});

test("64 distinct directories reach one integration without repeating child guidance probes", async () => {
  const { launches, match, op, attempt, store, runId } = await exercise("directory-guidance", true);
  assert.equal(op?.state, "accepted", attempt.error ?? "");
  assert.equal(launches.filter(r => r.inspectorUnit?.role === "content").length, 8);
  assert.equal(launches.filter(r => r.inspectorUnit?.role === "group").length, 2);
  assert.equal(launches.filter(r => r.inspectorUnit?.role === "integration").length, 1);
  for (const request of launches) {
    const probes = store.inspectorAudits(request.workloadId).filter(a => a.absentWorktreePath);
    assert.equal(probes.length, request.inspectorUnit?.role === "content" ? 20 : 4);
  }
  assert.equal(match.kind, "passed");
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
});

test("raised prompt capacity admits a single content assignment above the default", async () => {
  const { launches, match, op, attempt } = await exercise("capacity-raised", false, { window: 144_000 });
  assert.deepEqual(launches.map(r => r.inspectorUnit?.role), ["single"]);
  const bytes = Buffer.byteLength(launches[0]!.prompt);
  assert.ok(bytes > 64_000 && bytes <= 80_000);
  assert.equal(op?.state, "accepted");
  assert.equal(match.kind, "passed", attempt.error ?? "");
});

test("lowered prompt capacity also bounds synthesis before dispatch", async () => {
  // The same 102 interactions fit the default integration below. Even two
  // children exceed this smaller envelope.
  const { launches, match, op } = await exercise("capacity-lowered", true, { window: 80_000 });
  assert.deepEqual(launches.map(r => r.inspectorUnit?.role), ["content", "content", "content"]);
  assert.ok(launches.every(r => Buffer.byteLength(r.prompt) <= 16_000));
  assert.equal(JSON.parse(String(op?.gap_json)).code, "capacity");
  assert.equal(op?.aggregate_json, null);
  assert.equal(match.kind, "none");
});

test("one fitting integration confirms 34 interactions per child and publishes all 102 together", async () => {
  const { attempt, launches, replies, op, store, runId, match } = await exercise("integration-102", true);
  assert.deepEqual(launches.map(r => r.inspectorUnit?.role), ["content", "content", "content", "integration"]);
  const final = launches.at(-1)!;
  const { items } = assignmentFor(final);
  const reply = replies.at(-1)!;
  assert.ok(Buffer.byteLength(final.prompt) <= 64_000);
  assert.ok(Buffer.byteLength(JSON.stringify(reply)) < 16_000);
  assert.deepEqual(reply.items.map(i => i.confirmed.length), [34, 34, 34]);
  assert.deepEqual(reply.items.map(i => i.confirmed), items.map(i => i.edges!.map(e => e.id)));
  assert.equal(new Set(reply.items.flatMap(i => i.confirmed)).size, 102);
  assert.equal(attempt.state, "completed", attempt.error ?? "");
  assert.equal(op?.state, "accepted");
  assert.ok(op?.aggregate_json);
  assert.equal(match.kind, "passed");
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
});

for (const count of [49, 50, 51]) {
  test(`synthesis with ${count} confirmations ${count <= 50 ? "reaches integration intact" : "blocks at synthesis_capacity"}`, async () => {
    const { attempt, launches, store, runId, op, match } = await exercise("confirm-" + count, true);
    const group = assignmentFor(launches.find(r => r.inspectorUnit?.role === "group")!);
    const inherited = group.items.flatMap(item => item.edges ?? []);
    assert.equal(inherited.length, count);
    assert.ok(launches.every(r => Buffer.byteLength(r.prompt) <= 64_000));
    assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
    if (count <= 50) {
      const final = assignmentFor(launches.at(-1)!);
      assert.equal(final.role, "integration");
      assert.deepEqual(final.items.find(item => item.id === group.unitId)?.edges, inherited);
      assert.equal(attempt.state, "completed", attempt.error ?? "");
      assert.equal(op?.state, "accepted");
      assert.ok(op?.aggregate_json);
    } else {
      assert.equal(launches.at(-1)?.inspectorUnit?.unitId, group.unitId);
      assert.equal(attempt.state, "error");
      assert.equal(op?.state, "incomplete");
      assert.equal(JSON.parse(String(op?.gap_json)).code, "synthesis_capacity");
      assert.equal(op?.aggregate_json, null);
      assert.equal(match.kind, "none");
    }
  });
}

for (const scenario of ["complete", "mismatch", "outside"]) {
  test("old-side reconciliation through group and integration for deleted and replaced code: " + scenario, async () => {
    const { launches, attempt, op, match, store, runId } = await exercise("old-side-" + scenario, true);
    const groups = launches.filter(r => r.inspectorUnit?.role === "group");
    assert.ok(groups.length);
    assert.ok(launches.filter(r => r.inspectorUnit?.role === "content").every(r => !r.inspectorUnit!.oldRanges));
    const final = launches.at(-1)!;
    assert.equal(final.inspectorUnit?.role, "integration", attempt.error ?? "");
    const expected = launches.filter(r => r.inspectorUnit?.role === "content").flatMap(r =>
      assignmentFor(r).items.flatMap(item => {
        const ranges = item.ranges!;
        return ranges.filter(([side]) => side === "old").map(([, start, end, digest]) => ({ path: item.anchor.path, start, end, digest }));
      }));
    assert.ok(expected.some(r => r.path === "deleted.ts" && r.start > 0));
    assert.ok(expected.some(r => r.path === "survivor.ts"));
    assert.deepEqual(final.inspectorUnit!.oldRanges, expected);
    assert.ok(assignmentFor(final).items.some(item => item.edges?.length));
    const baseReads = store.inspectorAudits(final.workloadId).filter(a => a.readLayer === "base");
    assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
    if (scenario === "complete") {
      assert.equal(baseReads.length, expected.length);
      assert.ok(baseReads.every(a => a.status === "ok" && a.handles.length > 0));
      assert.equal(op?.state, "accepted", attempt.error ?? "");
      assert.equal(match.kind, "passed");
    } else {
      assert.equal(baseReads.length, 1);
      assert.equal(baseReads[0]!.code, scenario === "outside" ? "denied_path" : "unavailable");
      assert.equal(JSON.parse(String(op?.gap_json)).code, "old_evidence");
      assert.equal(op?.aggregate_json, null);
      assert.equal(match.kind, "none");
    }
  });
}

for (const scope of ["revoked", "comparison", "blocking"]) {
  test(`authorization lost after durable aggregate acceptance (${scope}) requires action before Command publication`, async () => {
    const { attempt, store, runId, op, match } = await exercise("publication-" + scope);
    assert.equal(op?.state, "accepted");
    assert.equal(JSON.parse(String(op?.aggregate_json)).aggregate.blocked, scope === "blocking");
    assert.equal(attempt.state, "error");
    assert.match(attempt.error!, /aggregate authorization expired before publication/);
    assert.equal(store.getRun(runId)?.currentPhase, "command_action_required");
    assert.equal(store.getRun(runId)?.status, "blocked");
    assert.equal(attempt.output, null);
    assert.equal(match.kind, "none");
    assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
  });
}

for (const scenario of ["crlf-translated", "crlf-unconverted"]) {
  test(`${scenario}: later-line edits require a raw worktree anchor bound to the normalized range`, async () => {
    const { attempt, launches, op, match, store } = await exercise(scenario);
    assert.equal(launches.length, 1, attempt.error ?? "");
    const request = launches[0]!;
    const item = assignmentFor(request).items[0]!;
    assert.equal(item.ranges!.find(([side]) => side === "new")![1], Buffer.byteLength("α\n"));
    assert.deepEqual(item.anchor, { path: "later.txt", byte: Buffer.byteLength("α\r\n") });
    const handle = store.inspectorAudits(request.workloadId).find(a => a.operation === "read")!.handles[0]!;
    assert.equal(handle.range.kind, "byte");
    if (scenario === "crlf-translated") {
      assert.equal(handle.range.startByte, item.anchor.byte);
      assert.equal(op?.state, "accepted");
      assert.equal(match.kind, "passed");
    } else {
      assert.equal(handle.range.startByte, Buffer.byteLength("α\n"));
      assert.equal(op?.state, "incomplete");
      assert.equal(JSON.parse(String(op?.gap_json)).code, "anchor");
      assert.equal(op?.aggregate_json, null);
      assert.equal(match.kind, "none");
    }
  });
}

test("one synthesis search hit supports two nested edits, attributes the defect and retains all levels of findings", async () => {
  const { launches, replies, store, attempt, runId, artifacts, op, match } = await exercise("nested-defect", true);
  assert.equal(op?.state, "accepted", attempt.error ?? "");
  const request = launches.at(-1)!;
  const { unitId, role, items } = assignmentFor(request);
  assert.equal(role, "integration");
  const reply = replies.at(-1)!;
  const link = reply.interactions[0]!;
  const first = items[0]!.sources![0]!;
  assert.equal(link.source, first.sources![1]!.id);
  const verifyLinks = (interactions: InspectorUnit["interactions"]) => verifyInspectorUnit({
    unit: unitId, items, call: request.workloadId, attempt: attempt.id, snapshot: request.artifact.digest,
    audits: store.inspectorAudits(request.workloadId), prior: [], changed: new Set(["edit00.txt", "edit01.txt"]),
    raw: JSON.stringify({ ...reply, interactions }),
  });
  const verify = (source: string) => verifyLinks([{ ...link, source }]);
  const hit = store.inspectorAudits(request.workloadId).filter(a => a.operation === "search").flatMap(a => a.handles);
  assert.equal(hit.length, 1);
  assert.deepEqual(reply.interactions.map(i => i.consumer), [hit[0]!.evidenceHandleId, hit[0]!.evidenceHandleId]);
  const edges = verifyLinks(reply.interactions).edges;
  assert.deepEqual(edges.map(e => e.source), ["edit01.txt", "edit00.txt"]);
  assert.notEqual(edges[0]!.id, edges[1]!.id);
  assert.throws(() => verifyLinks([link, link]), { code: "duplicate" });
  assert.throws(() => verifyLinks([]), { code: "missing_consumer", detail: [link.consumer] });
  const edge = edges[0]!;
  assert.equal(edge.assignmentId, link.source);
  assert.equal(edge.source, "edit01.txt");
  assert.equal(edge.path, "survivor.ts");
  for (const invalid of [items[0]!.id, first.id, "f".repeat(64)])
    assert.throws(() => verify(invalid), { code: "interaction" });
  assert.throws(() => verify(first.sources![0]!.id), { code: "unsupported_defect" });
  const [artifact] = artifacts.listForAttempt(attempt.id);
  const findings = artifacts.readLocalInspectorFindings(runId, attempt.id, artifact!.id);
  assert.deepEqual(findings.map(f => [f.path, f.title]), [
    ["edit00.txt", "Content issue"], ["edit01.txt", "Group issue"], ["edit01.txt", "Integration issue"],
  ]);
  assert.equal(WorkflowCheckOutcomeSchema.parse(attempt.output).status, "failed");
  assert.equal(match.kind, "none");
});

test("integration detects a conflict against a nested source's earlier consumer disposition", async () => {
  const { launches, op, match } = await exercise("nested-conflict", true);
  const last = launches.at(-1)!;
  assert.equal(last.inspectorUnit?.role, "integration");
  assert.equal(op?.state, "incomplete");
  const gap = JSON.parse(String(op?.gap_json));
  assert.equal(gap.code, "conflict");
  assert.equal(gap.item, last.inspectorUnit!.unitId);
  assert.equal(op?.aggregate_json, null);
  assert.equal(match.kind, "none");
});

test("an empty changed file requires the exact listing operation, even when another glob has one hit", async () => {
  const exact = await exercise("empty-exact");
  assert.equal(exact.match.kind, "passed", exact.attempt.error ?? "");
  const call = exact.launches[0]!.workloadId;
  const listing = exact.store.inspectorAudits(call).find(a => a.operation === "glob")!;
  assert.equal(listing.items, 1);
  const receipt = openDb().prepare("SELECT receipt_json FROM workflow_inspector_units WHERE call_id=?").get(call);
  assert.equal(JSON.parse(String(receipt!.receipt_json)).reply.items[0].evidence, listing.operationId);
  const wrong = await exercise("empty-other");
  assert.equal(wrong.op?.state, "incomplete");
  assert.match(String(wrong.op?.gap_json), /anchor/);
  assert.equal(wrong.match.kind, "none");
});

test("one credential retry requeues the same unit, then a later refusal blocks the paid review", async () => {
  const { launches, calls, op, store, runId, attempt, match } = await exercise("auth", true);
  const units = launches.map(r => r.inspectorUnit!.unitId);
  assert.equal(units.length, 3);
  assert.equal(units[0], units[1]);
  assert.notEqual(units[1], units[2]);
  assert.deepEqual(calls.map(c => c.id), launches.map(r => r.workloadId));
  assert.deepEqual(calls.map(c => [c.state, c.cost_usd]), [["failed", null], ["succeeded", 0.12], ["failed", null]]);
  const returns = openDb().prepare(`SELECT e.workload_id FROM workflow_repository_events e
    JOIN workflow_llm_calls l ON l.id=e.workload_id
    WHERE l.node_attempt_id=? AND e.kind='persona_returned'`).all(attempt.id);
  assert.deepEqual(returns.map(r => r.workload_id), [launches[1]!.workloadId]);
  assert.equal(op?.retries, 1);
  const gap = JSON.parse(String(op.gap_json));
  assert.equal(gap.code, "authentication");
  assert.ok(attempt.error?.includes(gap.id));
  assert.match(attempt.error!, /Sign in to (Claude|Codex)/);
  assert.doesNotMatch(JSON.stringify([attempt, op]), /private diagnostic/);
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
  assert.equal(attempt.state, "error");
  assert.equal(store.getRun(runId)?.status, "blocked");
  assert.equal(op?.state, "incomplete");
  assert.equal(op?.aggregate_json, null);
  assert.equal(match.kind, "none");
});

test("50 mandatory declaration hits split before dispatch and integrate once with 25 confirmations per child", async () => {
  const { attempt, launches, store, replies, op, match, runId } = await exercise("mandatory-hits");
  assert.deepEqual(launches.map(r => r.inspectorUnit!.role), ["content", "content", "integration"], attempt.error ?? "");
  assert.deepEqual(replies.map(reply => reply.interactions.length), [25, 25, 0]);
  assert.deepEqual(replies[2]!.items.map(item => item.confirmed.length), [25, 25]);
  assert.equal(op?.state, "accepted");
  assert.equal(match.kind, "passed");
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
});

for (const count of [49, 50]) {
  test(`cross-file declaration search with ${count} hits including references in a differently seeded file ${count === 49 ? "publishes one aggregate" : "refuses before dispatch"}`, async () => {
    const { attempt, launches, replies, op, calls, store, match, runId } = await exercise("cross-file-" + count);
    if (count === 50) {
      assert.match(attempt.error!, /unsplittable/);
      assert.equal(launches.length, 0);
      assert.equal(calls.length, 0);
      assert.equal(store.checkRunsSpent(runId, "inspector", null), 0);
      assert.equal(match.kind, "none");
      return;
    }
    assert.equal(launches.length, 1, attempt.error ?? "");
    const request = launches[0]!;
    const { items, role, unitId } = assignmentFor(request);
    assert.equal(role, "single");
    assert.deepEqual(items.map(i => [i.anchor.path, i.searches]), [["calls.ts", ["calls"]], ["service.ts", ["service", "invoke"]]]);
    const query = store.inspectorAudits(request.workloadId).find(a => a.operation === "search" &&
      a.inputHash === digest(RepositoryOperationSchemas.search.parse({ query: "invoke", caseSensitive: true })))!;
    assert.equal(query.handles.length, 49);
    assert.equal(query.handles.filter(h => h.path === "calls.ts").length, 48);
    assert.deepEqual(replies[0]!.interactions.map(i => [i.source, i.consumer]),
      query.handles.map(h => [items[1]!.id, h.evidenceHandleId]));
    assert.equal(op?.state, "accepted", attempt.error ?? "");
    assert.equal(JSON.parse(String(op.aggregate_json)).aggregate.root, unitId);
    assert.equal(match.kind, "passed");
    assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
  });
}

test("a shared module search with 50 mandatory hits across two files refuses before spending a call", async () => {
  const { attempt, launches, calls, store, match, runId } = await exercise("mandatory-overflow");
  assert.match(attempt.error!, /unsplittable/);
  assert.equal(launches.length, 0);
  assert.equal(calls.length, 0);
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 0);
  assert.equal(match.kind, "none");
});

test("a denied integration worktree read persists a gap despite a successful line read of the same caller", async () => {
  const { attempt, launches, store, replies, op, match, runId } = await exercise("denied-consumer", true);
  const request = launches.at(-1)!;
  assert.equal(request.inspectorUnit!.role, "integration", attempt.error ?? "");
  const { unitId, items } = assignmentFor(request);
  const audits = store.inspectorAudits(request.workloadId);
  const refused = audits.at(-2)!, line = audits.at(-1)!;
  assert.equal(refused.readLayer, "worktree");
  assert.equal(refused.code, "denied_path");
  assert.equal(refused.inputHash, digest(RepositoryOperationSchemas.read.parse({ path: "caller.ts", unit: "byte", start: 0, length: 1 })));
  assert.equal(line.handles[0]!.path, "caller.ts");
  assert.notEqual(line.inputHash, refused.inputHash);
  const reply = replies.at(-1)!;
  assert.equal(reply.items.flatMap(item => item.confirmed).length, 1);
  const verify = (rows: typeof audits) => verifyInspectorUnit({ unit: unitId, items, call: request.workloadId,
    attempt: attempt.id, snapshot: request.artifact.digest, audits: rows, raw: JSON.stringify(reply),
    changed: new Set(["alpha.ts", "beta.ts"]), prior: [] });
  assert.doesNotThrow(() => verify(audits.slice(0, -2)));
  // For a denial of the line query itself, only the later usable result suffices.
  const same = { ...refused, inputHash: line.inputHash };
  assert.doesNotThrow(() => verify([...audits.slice(0, -2), same, line]));
  assert.throws(() => verify([...audits.slice(0, -2), line, same]), /worktree_evidence/);
  assert.throws(() => verify([...audits, { ...refused, operationId: randomUUID(), status: "ok", code: null }]), /worktree_evidence/);
  assert.equal(op?.state, "incomplete");
  const gap = JSON.parse(String(op.gap_json));
  assert.equal(gap.code, "worktree_evidence");
  assert.equal(gap.item, unitId);
  assert.deepEqual(gap.detail, [{ hash: refused.inputHash, operations: [refused.operationId] }]);
  assert.equal(op.aggregate_json, null);
  assert.equal(match.kind, "none");
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
});

test("a queued cancelled search and its complete retry share an identity and publish one aggregate", async () => {
  const { attempt, launches, store, op, replies, match, runId } = await exercise("queued-search");
  assert.equal(launches.length, 1);
  const audits = store.inspectorAudits(launches[0]!.workloadId);
  const searches = audits.filter(a => a.operation === "search");
  assert.deepEqual(searches.map(a => a.status), ["cancelled", "ok"]);
  assert.equal(searches[0]!.cancellationScope, "call");
  assert.deepEqual(searches[0]!.handles, []);
  assert.equal(searches[0]!.inputHash, searches[1]!.inputHash);
  assert.equal(searches[1]!.items, 1);
  assert.deepEqual(replies[0]!.interactions.map(i => i.consumer), searches[1]!.handles.map(h => h.evidenceHandleId));
  assert.equal(op?.state, "accepted", attempt.error ?? "");
  assert.ok(op.aggregate_json);
  assert.equal(match.kind, "passed");
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
});

test("an extra worktree read after 128 queries leaves one refusal and blocks an otherwise clean review", async () => {
  const { attempt, launches, store, replies, op, match, runId, calls } = await exercise("read-exhaustion");
  assert.equal(launches.length, 1);
  const request = launches[0]!;
  const { unitId, items } = assignmentFor(request);
  const audits = store.inspectorAudits(request.workloadId);
  assert.equal(audits.length, 129);
  const refusal = audits.at(-1)!;
  assert.equal(refusal.operation, "read");
  assert.equal(refusal.readLayer, "worktree");
  assert.equal(refusal.inputHash, digest(RepositoryOperationSchemas.read.parse({ path: "consumer.ts", start: 0, length: 1 })));
  assert.equal(refusal.status, "failed");
  assert.equal(refusal.code, "budget_exhausted");
  assert.equal(refusal.bytes, 0);
  assert.deepEqual(refusal.handles, []);
  assert.doesNotThrow(() => verifyInspectorUnit({
    unit: unitId, items, call: request.workloadId, attempt: attempt.id, snapshot: request.artifact.digest,
    audits: audits.slice(0, -1), raw: JSON.stringify(replies[0]), changed: new Set(["submitted.txt"]), prior: [],
  }));
  assert.equal(attempt.state, "error");
  assert.equal(op?.state, "incomplete");
  assert.ok(op.gap_json);
  assert.equal(op.aggregate_json, null);
  assert.equal(match.kind, "none");
  assert.equal(calls[0]!.cost_usd, 0.12);
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
});

test("the first extra search after 128 queries is sealed and blocks aggregate publication", async () => {
  const { attempt, launches, store, replies, op, match, runId } = await exercise("search-exhaustion");
  const request = launches[0]!;
  const { unitId, items } = assignmentFor(request);
  const audits = store.inspectorAudits(request.workloadId);
  assert.equal(audits.length, 129);
  assert.equal(audits[127]!.operation, "search");
  assert.equal(audits[127]!.status, "ok");
  const refusal = audits[128]!;
  assert.equal(refusal.operation, "search");
  assert.equal(refusal.inputHash, digest(RepositoryOperationSchemas.search.parse({ query: "extraCaller", caseSensitive: true })));
  assert.equal(refusal.status, "failed");
  assert.equal(refusal.code, "budget_exhausted");
  assert.deepEqual(refusal.handles, []);
  const verify = (rows: typeof audits) => verifyInspectorUnit({
    unit: unitId, items, call: request.workloadId, attempt: attempt.id, snapshot: request.artifact.digest,
    audits: rows, raw: JSON.stringify(replies[0]), changed: new Set(["submitted.txt"]), prior: [],
  });
  assert.doesNotThrow(() => verify(audits.slice(0, 128)));
  assert.throws(() => verify(audits), { code: "query_budget" });
  assert.equal(JSON.parse(String(op?.gap_json)).code, "query_budget");
  assert.equal(op?.state, "incomplete");
  assert.equal(op.aggregate_json, null);
  assert.equal(match.kind, "none");
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
});

for (const omitted of [false, true]) {
  test("separate searches for the same term " + (omitted ? "block on an omitted hit" : "publish one aggregate for both assignments"), async () => {
    const { launches, store, replies, op, match, attempt, runId } = await exercise(omitted ? "shared-term-omitted" : "shared-term");
    assert.equal(launches.length, 1);
    const request = launches[0]!;
    const { items } = assignmentFor(request);
    assert.deepEqual(items.map(i => i.anchor.path), ["api/client.ts", "web/client.ts"]);
    assert.deepEqual(items.map(i => i.searches), [["client"], ["client"]]);
    const searches = store.inspectorAudits(request.workloadId).filter(a => a.operation === "search");
    assert.equal(searches.length, 2);
    assert.equal(searches[0]!.inputHash, searches[1]!.inputHash);
    assert.deepEqual(searches.map(a => a.items), [2, 2]);
    const expected = searches.flatMap((a, i) => a.handles.map(h => [items[i]!.id, h.evidenceHandleId]));
    assert.equal(new Set(expected.map(pair => pair[1])).size, 4);
    assert.deepEqual(replies[0]!.interactions.map(i => [i.source, i.consumer]), omitted ? expected.slice(0, -1) : expected);
    assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
    if (omitted) {
      const gap = JSON.parse(String(op?.gap_json));
      assert.equal(gap.code, "missing_consumer");
      assert.ok(gap.detail.includes(expected.at(-1)!.join("")));
      assert.equal(op?.aggregate_json, null);
      assert.equal(match.kind, "none");
    } else {
      assert.equal(op?.state, "accepted", attempt.error ?? "");
      assert.ok(op.aggregate_json);
      assert.equal(match.kind, "passed");
    }
  });
}

for (const retry of [false, true]) {
  test("failed additional search " + (retry ? "requires a later complete same-query retry" : "persists a search gap despite another successful query"), async () => {
    const { attempt, store, launches, replies, op, match, runId } = await exercise(retry ? "failed-search-retried" : "failed-search-other");
    assert.equal(launches.length, 1);
    const request = launches[0]!;
    const { unitId, items } = assignmentFor(request);
    const audits = store.inspectorAudits(request.workloadId);
    const failed = audits.at(-2)!, last = audits.at(-1)!;
    assert.deepEqual(audits.map(a => a.status), ["ok", "ok", "failed", "ok"]);
    assert.equal(failed.operation, "search");
    assert.equal(failed.code, "unavailable");
    assert.ok(!failed.truncated && !failed.hasNextPage && !failed.continued);
    assert.equal(last.inputHash === failed.inputHash, retry);
    const verify = (rows: typeof audits) => verifyInspectorUnit({
      unit: unitId, items, call: request.workloadId, attempt: attempt.id, snapshot: request.artifact.digest,
      audits: rows, raw: JSON.stringify(replies[0]), changed: new Set(["submitted.txt"]), prior: [],
    });
    assert.doesNotThrow(() => verify(audits.slice(0, -2)));
    const detail = [{ hash: failed.inputHash, operations: [failed.operationId] }];
    assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
    if (retry) {
      assert.doesNotThrow(() => verify(audits));
      assert.throws(() => verify([...audits.slice(0, -2), last, failed]), { code: "search", item: unitId, detail });
      assert.equal(op?.state, "accepted");
      assert.equal(match.kind, "passed", attempt.error ?? "");
    } else {
      assert.equal(op?.state, "incomplete");
      const gap = JSON.parse(String(op.gap_json));
      assert.equal(gap.code, "search");
      assert.equal(gap.item, unitId);
      assert.deepEqual(gap.detail, detail);
      assert.equal(op.aggregate_json, null);
      assert.equal(match.kind, "none");
    }
  });
}

test("omitting only a reviewer-initiated search hit yields missing_consumer with its sealed handle", async () => {
  const { attempt, store, launches, replies, match } = await exercise("additional-search");
  assert.equal(match.kind, "passed", attempt.error ?? "");
  const request = launches[0]!, reply = replies[0]!;
  const { unitId, items } = assignmentFor(request);
  assert.deepEqual(items.flatMap(item => item.searches), ["submitted"]);
  const audits = store.inspectorAudits(request.workloadId);
  const hash = digest(RepositoryOperationSchemas.search.parse({ query: "registerAlias", caseSensitive: true }));
  const additional = audits.find(a => a.operation === "search" && a.inputHash === hash)!;
  assert.equal(additional.status, "ok");
  assert.equal(additional.items, 1);
  const hit = additional.handles[0]!;
  assert.equal(hit.path, "consumer.ts");

  const verify = (interactions: InspectorUnit["interactions"]) => verifyInspectorUnit({
    unit: unitId, items, call: request.workloadId, attempt: attempt.id, snapshot: request.artifact.digest,
    audits, raw: JSON.stringify({ ...reply, interactions }), changed: new Set(["submitted.txt"]), prior: [],
  });
  assert.deepEqual(verify(reply.interactions).edges.map(edge => edge.path).sort(), ["consumer.ts", "submitted.txt"]);
  const requiredOnly = reply.interactions.filter(link => link.consumer !== hit.evidenceHandleId);
  assert.equal(requiredOnly.length, 1);
  assert.throws(() => verify(requiredOnly), { code: "missing_consumer", item: unitId, detail: [hit.evidenceHandleId] });
});

const lines = (startLine: number, endLineExclusive: number) => ({ kind: "line", startLine, endLineExclusive });
const bytes = (startByte: number, endByteExclusive: number) =>
  ({ kind: "byte", startByte, endByteExclusive, encoding: "raw", lines: lines(1, 3) });
for (const [scenario, ranges] of [
  ["consumer-conflict", [lines(1, 2), lines(1, 2)]],
  ["consumer-overlap", [lines(1, 4), lines(2, 3)]],
  ["consumer-bytes", [bytes(0, 6), bytes(4, 10)]],
  ["consumer-mixed", [lines(2, 3), bytes(4, 10)]],
] as const) {
  test(`${scenario}: conflicting dispositions on overlapping audited ranges persist a conflict and block publication`, async () => {
    const { attempt, op, calls, launches, replies, match, store, runId } = await exercise(scenario, true);
    assert.deepEqual(launches.map(r => r.inspectorUnit?.role), ["content", "content"]);
    // Each reply must pass independently against its own sealed audit, including
    // the supporting finding for the defect. Only the cross-call comparison fails.
    const dispositions = launches.map((request, i) => {
      const { unitId, items } = assignmentFor(request);
      const { edges } = verifyInspectorUnit({
        unit: unitId, items, call: request.workloadId, attempt: attempt.id, snapshot: request.artifact.digest,
        audits: store.inspectorAudits(request.workloadId), raw: JSON.stringify(replies[i]),
        changed: new Set(["deleted.ts", "zz-last.ts"]), prior: [],
      });
      assert.equal(edges.length, 1);
      const edge = edges[0]!;
      assert.equal(edge.source, "deleted.ts");
      assert.equal(edge.path, "survivor.ts");
      assert.deepEqual(edge.range, ranges[i]);
      return edge.disposition;
    });
    assert.notEqual(replies[0]!.interactions[0]!.consumer, replies[1]!.interactions[0]!.consumer);
    assert.deepEqual(dispositions, ["compatible", "defect"]);
    assert.equal(attempt.state, "error");
    assert.equal(store.getRun(runId)?.status, "blocked");
    assert.equal(op?.state, "incomplete");
    const gap = JSON.parse(String(op?.gap_json));
    assert.equal(gap.code, "conflict");
    assert.equal(gap.item, launches[1]!.inspectorUnit!.unitId);
    assert.equal(op?.aggregate_json, null);
    assert.equal(match.kind, "none");
    assert.deepEqual(calls.map(c => [c.state, c.cost_usd]), [["succeeded", 0.12], ["failed", 0.12]]);
    assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
  });
}

for (const scenario of ["independent-edits", "packed-edits"]) {
  test(`${scenario}: independent edits in one file can disagree about the same caller and publish the real finding`, async () => {
    const { attempt, op, launches, replies, store, runId, match, artifacts } = await exercise(scenario, true);
    assert.deepEqual(launches.map(r => r.inspectorUnit?.role), ["content", "content", "integration"], attempt.error ?? "");
    assert.deepEqual(replies.slice(0, 2).map(r => r.interactions.map(i => i.disposition)), [["compatible"], ["defect"]]);
    assert.deepEqual(launches.slice(0, 2).map(r => store.inspectorAudits(r.workloadId)
      .flatMap(a => a.handles).find(h => h.path === "caller.ts")?.range), [lines(1, 2), lines(1, 2)]);
    if (scenario === "packed-edits") {
      const [first, second] = launches.map(assignmentFor);
      const context = Buffer.byteLength("unchanged();\n");
      assert.deepEqual([first!, second!].map(unit => unit.items[0]!.ranges!.map(([side, , , , edit]) => [side, edit])),
        [[["new", 0], ["old", context]], [["new", context]]]);
      const integration = assignmentFor(launches[2]!);
      const edges = integration.items.flatMap(item => item.edges!) as { id: string; assignmentId: string; edit: number; disposition: string }[];
      assert.deepEqual(edges.map(e => [e.assignmentId, e.edit, e.disposition]), [
        [first!.items[0]!.id, 0, "compatible"], [second!.items[0]!.id, context, "defect"],
      ]);
      assert.deepEqual(integration.items.map(i => i.sources![0]!.ranges), [first!.items[0]!.ranges, second!.items[0]!.ranges]);

      const request = launches[0]!, reply = replies[0]!, link = reply.interactions[0]!;
      const verify = (interactions: InspectorUnit["interactions"]) => verifyInspectorUnit({
        unit: first!.unitId, items: first!.items, call: request.workloadId, attempt: attempt.id, snapshot: request.artifact.digest,
        audits: store.inspectorAudits(request.workloadId), prior: [], changed: new Set(["library.ts"]),
        raw: JSON.stringify({ ...reply, interactions }),
      });
      assert.throws(() => verify([{ ...link, edit: context + 1 }]), { code: "interaction" });
      const both = verify([link, { ...link, edit: context }]).edges;
      assert.notEqual(both[0]!.id, both[1]!.id);
    }
    assert.equal(op?.state, "accepted");
    assert.equal(op?.gap_json, null);
    assert.equal(attempt.state, "completed");
    assert.equal(WorkflowCheckOutcomeSchema.parse(attempt.output).status, "failed");
    const retained = artifacts.listForAttempt(attempt.id).find(a => a.kind === "findings")!;
    assert.deepEqual(artifacts.readLocalInspectorFindings(runId, attempt.id, retained.id).map(f => f.path), ["library.ts"]);
    assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
    assert.equal(match.kind, "none");
  });
}

test("packed edits still conflict when both dispositions concern the same replacement", async () => {
  const { op, launches, replies, match } = await exercise("packed-conflict", true);
  assert.equal(launches.length, 2);
  const context = Buffer.byteLength("unchanged();\n");
  assert.deepEqual(replies.map(r => r.interactions[0]!.edit), [context, context]);
  assert.equal(JSON.parse(String(op?.gap_json)).code, "conflict");
  assert.equal(op?.aggregate_json, null);
  assert.equal(match.kind, "none");
});

test("opposite sides of one replacement still conflict on a shared consumer", async () => {
  const { op, launches, match } = await exercise("replacement-conflict", true);
  assert.equal(launches.length, 2);
  assert.match(launches[0]!.prompt, /old line 1/);
  assert.match(launches[1]!.prompt, /new line 1/);
  assert.equal(JSON.parse(String(op?.gap_json)).code, "conflict");
  assert.equal(op?.aggregate_json, null);
  assert.equal(match.kind, "none");
});

test("opposing dispositions on adjacent consumer lines reach integration without a conflict", async () => {
  const { attempt, op, launches, store } = await exercise("consumer-adjacent", true);
  const ranges = launches.slice(0, 2).map(request => store.inspectorAudits(request.workloadId)
    .flatMap(a => a.handles).find(h => h.path === "survivor.ts")!.range);
  assert.deepEqual(ranges, [lines(1, 4), lines(4, 5)]);
  assert.equal(launches.at(-1)!.inspectorUnit!.role, "integration");
  assert.equal(attempt.state, "completed", attempt.error ?? "");
  assert.equal(op?.state, "accepted");
});

test("integration maps each inherited interaction to the exact nested assignment for a split source", async () => {
  const { launches, replies, op } = await exercise("consumer-links", true);
  assert.equal(op?.state, "accepted");
  const group = assignmentFor(launches.find(r => r.inspectorUnit!.role === "group")!);
  const final = assignmentFor(launches.at(-1)!);
  assert.equal(final.role, "integration");
  const parent = final.items.find(item => item.id === group.unitId) as Omit<Assignment, "edges" | "sources"> & {
    sources: { id: string; anchor: Assignment["anchor"]; sources: (Assignment & { assessment: string; ranges: unknown[] })[] }[];
    edges: { id: string; assignmentId: string; path: string; range: unknown }[];
  };
  assert.equal(parent.edges.length, 4);
  const sourceIds = new Set<string>();
  for (const child of parent.sources) {
    const index = launches.findIndex(r => r.inspectorUnit!.unitId === child.id);
    const request = launches[index]!;
    assert.equal(request.inspectorUnit!.role, "content");
    const link = replies[index]!.interactions[0]!;
    const edge = parent.edges.find(e => e.id === digest([child.id, link.source, link.edit, link.consumer]))!;
    assert.equal(edge.path, "survivor.ts");
    assert.deepEqual(edge.range, lines(1, 2));
    assert.equal(edge.assignmentId, link.source);
    const nested = child.sources.find(s => s.id === edge.assignmentId)!;
    const original = assignmentFor(request).items.find(item => item.id === link.source)!;
    assert.equal(original.anchor.path, "deleted.ts");
    assert.ok(nested.ranges.length);
    assert.deepEqual(nested, { ...original, assessment: replies[index]!.items.find(i => i.id === link.source)!.assessment });
    sourceIds.add(edge.assignmentId);
  }
  assert.equal(sourceIds.size, parent.edges.length);
});

for (const [scenario, reason] of [["wrong-unit", "assignment"], ["unit-without-query", "workload"]] as const) {
  test(`serial ${scenario} records a paid ${reason} gap without a unit receipt or Shipping match`, async () => {
    const { attempt, launches, replies, op, calls, store, runId, match } = await exercise(scenario);
    assert.equal(launches.length, 1);
    const request = launches[0]!;
    const { unitId, items } = assignmentFor(request);
    const reply = replies[0]!;
    const audits = store.inspectorAudits(request.workloadId);
    if (scenario === "wrong-unit") {
      assert.notEqual(reply.unitId, unitId);
      // Correcting only the ID must make the same evidence acceptable.
      verifyInspectorUnit({ unit: unitId, call: request.workloadId, attempt: attempt.id, snapshot: request.artifact.digest,
        items, raw: JSON.stringify({ ...reply, unitId }), audits, changed: new Set(["submitted.txt"]), prior: [] });
    } else {
      assert.equal(reply.unitId, unitId);
      assert.deepEqual(audits, []);
    }
    assert.equal(op?.state, "incomplete");
    const gap = JSON.parse(String(op.gap_json));
    assert.equal(gap.code, reason);
    assert.equal(gap.item, unitId);
    assert.equal(op.aggregate_json, null);
    assert.equal(openDb().prepare("SELECT 1 FROM workflow_inspector_units WHERE call_id=?").get(request.workloadId), undefined);
    assert.equal(calls[0]!.cost_usd, 0.12);
    assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
    assert.equal(match.kind, "none");
  });
}

for (const scenario of ["false-clean", "missing", "saturated", "substitution", "gap", "secret", "retention", "closure", "malformed", "unsealed", "revoked"]) {
  const label = scenario === "false-clean" ? "false-clean omits a sealed caller hit and records missing_consumer" : scenario;
  test("blocked with one paid return and no Shipping match: " + label, async () => {
    const { attempt, op, calls, launches, replies, match, store, runId } = await exercise(scenario, scenario === "false-clean");
    assert.equal(attempt.state, "error", attempt.error ?? "");
    assert.equal(store.getRun(runId)?.status, "blocked");
    assert.equal(match.kind, "none");
    assert.equal(op?.state, "incomplete");
    assert.ok(op?.gap_json);
    assert.equal(op?.aggregate_json, null);
    assert.equal(launches.length, 1);
    if (scenario === "false-clean") {
      const request = launches[0]!;
      const { unitId, items } = assignmentFor(request);
      const source = items.find(item => item.searches.includes("removedHelper"))!;
      const hash = digest(RepositoryOperationSchemas.search.parse({ query: "removedHelper", caseSensitive: true }));
      const search = store.inspectorAudits(request.workloadId).find(a => a.operation === "search" && a.inputHash === hash)!;
      assert.equal(search.status, "ok");
      assert.equal(search.truncated, false);
      assert.equal(search.items, 1);
      const caller = search.handles[0]!;
      assert.equal(caller.path, "survivor.ts");
      assert.deepEqual(caller.range, { kind: "line", startLine: 1, endLineExclusive: 2 });
      assert.deepEqual(replies[0]!.interactions, []);
      const gap = JSON.parse(String(op.gap_json));
      assert.equal(gap.code, "missing_consumer");
      assert.equal(gap.item, unitId);
      assert.ok(gap.detail.includes(source.id + caller.evidenceHandleId));
    }
    assert.equal(calls[0]?.cost_usd, 0.12);
    assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
    assert.doesNotMatch(JSON.stringify([attempt, op]), /ghp_/);
  });
}
for (const scenario of ["disagreement", "audit-hole"]) {
  test("a clean final reply cannot override " + scenario + " in a previous group", async () => {
    const { attempt, op, calls, launches, match, store, runId } = await exercise(scenario, true);
    assert.equal(attempt.state, "error");
    assert.equal(store.getRun(runId)?.status, "blocked");
    assert.equal(match.kind, "none");
    assert.equal(op?.state, "incomplete");
    assert.match(String(op?.gap_json), scenario === "audit-hole" ? /receipt/ : /disagreement/);
    assert.equal(launches.at(-1)?.inspectorUnit?.role, "integration");
    assert.ok(calls.length > 2 && calls.every(c => c.cost_usd === 0.12));
    assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
  });
}

test("an executor without the unit capability cannot spend or return a legacy verdict", async () => {
  const { attempt, calls, store, runId } = await exercise("unsupported");
  assert.match(attempt.error!, /capability/);
  assert.equal(calls.length, 0);
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 0);
});

test("a missing sealed old side blocks before dispatch and releases the claim", async () => {
  const { attempt, launches, match, store, runId } = await exercise("base");
  assert.equal(attempt.state, "error");
  assert.match(attempt.error!, /incompatible/);
  assert.equal(launches.length, 0);
  assert.equal(match.kind, "none");
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 0);
});

test("33 distinct new declarations in the last file trigger quota refusal before any provider dispatch", async () => {
  const { launches, calls, attempt, match, store, runId } = await exercise("declaration-quota", true);
  assert.equal(attempt.state, "error");
  assert.match(attempt.error!, /review incomplete \(quota\)/);
  assert.equal(launches.length, 0);
  assert.equal(calls.length, 0);
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 0);
  assert.equal(match.kind, "none");
});

test("serial Inspector blocks an exhausted skip allowance and dispatches with one execution left", async () => {
  const spent = await exercise("allowance-exhausted");
  assert.equal(spent.attempt.state, "error");
  assert.match(spent.attempt.error!, /execution allowance is exhausted \(1\/1\)/);
  assert.doesNotMatch(spent.attempt.error!, /Earlier blocking findings|earlier review could not/);
  assert.equal(spent.store.getRun(spent.runId)?.currentPhase, "command_action_required");
  assert.equal(spent.launches.length, 0);
  assert.equal(spent.calls.length, 0);
  assert.equal(spent.match.kind, "none");
  assert.equal(spent.store.checkRunsSpent(spent.runId, "inspector", null), 1);

  const available = await exercise("allowance-available");
  assert.equal(available.launches.length, 1);
  assert.equal(available.match.kind, "passed");
  assert.equal(available.store.checkRunsSpent(available.runId, "inspector", null), 1);
});

test("unreported cost stays unknown", async () => {
  const { calls } = await exercise("unknown");
  assert.equal(calls[0]!.cost_usd, null);
});

async function directReview(id: string, source: ReturnType<typeof repository>, previous: LocalInspectorFinding[], scenario = id) {
  const runId = "run-" + id, submissionId = "submission-" + id, attemptId = id + "-1";
  const store = seed(id, source.repo);
  await capture(store, submissionId, source);
  store.setRunState(runId, "running", "persona_review", null);
  store.insertAttempt({ id: attemptId, submissionId, nodeId: "inspect", state: "running", attempt: 1,
    persona: null, inputFingerprint: "review", now: Date.now() });
  assert.ok(store.reserveCheckRun(runId, attemptId, "inspector", 1, null).granted);
  const comparison = store.freezeLocalInspectorComparison(submissionId, {
    baseRef: "refs/remotes/origin/main", baseTip: source.base, mergeBase: source.base, head: source.head, empty: false, error: null,
  });
  const { runSerialInspector } = await import("../src/server/workflows/local-inspector-serial.ts");
  const { RepositoryReview } = await import("../src/server/workflows/repository-review.ts");
  const { liveInspectorExecution } = await import("../src/server/inspector/config.ts");
  const artifacts = new WorkflowCommandArtifactService();
  const policy = () => ({ ...DEFAULT_WORKFLOW_POLICY, checksEnabled: true, repoAllowlist: [source.repo] });
  const requests: ProviderLaunch["request"][] = [];
  const replay = () => runSerialInspector({
    runId, submissionId, attemptId, nodeId: "inspect", repoRoot: source.repo, round: 1, segment: 0, context: 0, store,
    commandArtifacts: artifacts, resolve: () => liveInspectorExecution(), schedule: fn => fn(), signal: new AbortController().signal, authorized: () => true,
    review: new RepositoryReview(store, localExecutor(store, launch => {
      requests.push(launch.request);
      return respond(launch, scenario, previous[0]);
    }), policy),
  }, {
    comparison, publicationTree: source.tree, threshold: "major", goal: "Check across receipts", previous,
    timeoutMs: 60000,
  });
  return { runId, attemptId, store, artifacts, requests, replay };
}

test("ledger guards reject stale dispatch before insertion and expired aggregate publication", async t => {
  process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES = "400000";
  const { attemptId, store, replay, requests } = await directReview("ledger-guards", repository(), []);
  const start = store.startRepositoryWorkload.bind(store);
  t.mock.method(store, "startRepositoryWorkload", (request: ProviderLaunch["request"], local: boolean) => {
    const unit = request.inspectorUnit!;
    for (const stale of [
      { ...request, inspectorUnit: { ...unit, generation: unit.generation + 1 } },
      { ...request, inspectorUnit: { ...unit, operation: "a".repeat(64) } },
      { ...request, inspectorUnit: { ...unit, unitId: "b".repeat(64) } },
      { ...request, workloadId: randomUUID() },
      { ...request, artifact: { ...request.artifact, digest: "c".repeat(64) } },
      { ...request, deadline: request.deadline + 1 },
    ]) assert.throws(() => start(stale, local), /Stale Inspector unit/);
    assert.equal(openDb().prepare("SELECT count(*) AS n FROM workflow_repository_workloads WHERE attempt_id=?").get(attemptId)?.n, 0);
    assert.equal(openDb().prepare("SELECT state FROM workflow_inspector_operations WHERE attempt_id=?").get(attemptId)?.state, "running");
    start(request, local);
  });
  const result = await replay();
  assert.equal(result.kind, "accepted");
  assert.equal(requests.length, 1);
  assert.equal(result.canPublish(), true);
  assert.throws(() => start(requests[0]!, false), /Stale Inspector unit/);
  openDb().prepare("UPDATE workflow_inspector_operations SET deadline=? WHERE attempt_id=?").run(Date.now(), attemptId);
  assert.equal(result.canPublish(), false);
});

test("a later content finding contradicting an audited resolution blocks publication with resolution_conflict", async () => {
  const { attempt, store, runId, launches, op, match, artifacts } = await exercise("resolution-conflict", true);
  const content = launches.filter(r => r.inspectorUnit?.role === "content");
  assert.ok(content.length > 1);
  const first = content[0]!, last = content.at(-1)!;
  const receipt = (call: string): InspectorUnit => {
    const row = openDb().prepare("SELECT receipt_json FROM workflow_inspector_units WHERE call_id=?").get(call);
    return InspectorUnitSchema.parse(JSON.parse(String(row!.receipt_json)).reply);
  };
  const resolution = receipt(first.workloadId).resolved[0]!;
  const finding = receipt(last.workloadId).findings[0]!;
  assert.equal(finding.path, "zz-last.ts");
  assert.equal(finding.title, "Tail issue");
  assert.equal(resolution.fingerprint, fingerprint(finding.path, finding.title));
  const audit = store.inspectorAudits(first.workloadId).find(a => a.handles.some(h => h.evidenceHandleId === resolution.evidence))!;
  assert.equal(audit.readLayer, "worktree");
  assert.equal(audit.handles[0]!.path, finding.path);
  assert.deepEqual(audit.handles[0]!.range, { kind: "line", startLine: 2, endLineExclusive: 3 });
  assert.equal(launches.at(-1)?.inspectorUnit?.role, "integration");
  assert.equal(attempt.state, "error");
  assert.equal(store.getRun(runId)?.status, "blocked");
  assert.equal(op?.state, "incomplete");
  assert.equal(JSON.parse(String(op?.gap_json)).code, "resolution_conflict");
  assert.equal(op?.aggregate_json, null);
  assert.deepEqual(artifacts.listForAttempt(attempt.id), []);
  assert.equal(match.kind, "none");
});

test("an audited prior resolution survives group and integration and closes only its fingerprint", async () => {
  process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES = "480";
  const prior = (title: string, line: number) => ({
    ...issue("survivor.ts", title), line, fingerprint: fingerprint("survivor.ts", title),
  });
  const fixed = prior("Broken export", 2), open = prior("Unsafe call", 1);
  const { replay, requests, store, artifacts, runId, attemptId } =
    await directReview("resolution", submission(true, "resolution"), [fixed, open]);
  const result = await replay();
  assert.equal(result.kind, "accepted", JSON.stringify(result));
  const first = requests[0]!;
  assert.equal(first.inspectorUnit?.role, "content");
  const read = store.inspectorAudits(first.workloadId).find(a => a.handles.some(h => h.path === fixed.path))!;
  assert.equal(read.readLayer, "worktree");
  const handle = read.handles[0]!;
  assert.deepEqual(handle.range, { kind: "line", startLine: 2, endLineExclusive: 3 });
  const proof = { fingerprint: fixed.fingerprint, path: fixed.path, range: handle.range, evidence: handle.evidenceHandleId,
    unit: first.inspectorUnit!.unitId, call: first.workloadId, operationId: read.operationId };
  const group = requests.find(r => r.inspectorUnit?.role === "group")!;
  const final = requests.at(-1)!;
  assert.equal(final.inspectorUnit?.role, "integration");
  for (const request of [group, final]) {
    const children = assignmentFor(request).items as (Assignment & { resolved: unknown[] })[];
    assert.deepEqual(children.flatMap(item => item.resolved), [proof]);
  }
  assert.deepEqual(result.plan.findings, [open]);
  assert.equal(result.plan.blocked, true);
  assert.equal(result.artifacts.length, 1);
  assert.deepEqual(artifacts.readLocalInspectorFindings(runId, attemptId, result.artifacts[0]!.id), [open]);
  const count = requests.length;
  const again = await replay();
  assert.equal(again.kind, "accepted");
  assert.deepEqual(again.plan, result.plan);
  assert.deepEqual(again.artifacts, result.artifacts);
  assert.equal(result.canPublish(), false);
  assert.equal(again.canPublish(), true);
  assert.equal(requests.length, count);
});

for (const mode of ["compact", "wrong-body", "wrong-digest"]) {
  test("aggregate uses only the verified retained findings identity and digest: " + mode, async () => {
    process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES = "400000";
    const id = "retained-" + mode;
    const { runId, attemptId, artifacts, requests, replay } = await directReview(id, repository(), [], "retention");
    const finding = issue("submitted.txt", "Retain this issue");
    const original = { ...finding, fingerprint: fingerprint(finding.path, finding.title) };
    const bytes = Buffer.from(JSON.stringify([mode === "wrong-body" ? { ...original, body: "Other issue" } : original]));
    const prior = artifacts.retainFindings({ runId, submissionId: "submission-" + id, attemptId }, bytes);
    if (mode === "wrong-digest")
      openDb().prepare("UPDATE workflow_command_artifacts SET sha256=? WHERE id=?").run("0".repeat(64), prior.id);
    const result = await replay();
    assert.equal(requests.length, 1);
    const op = openDb().prepare("SELECT * FROM workflow_inspector_operations WHERE attempt_id=?").get(attemptId)!;
    if (mode === "compact") {
      assert.equal(result.kind, "accepted");
      assert.deepEqual(result.artifacts, [prior]);
      assert.deepEqual(result.plan.findings, [original]);
      const { aggregate } = JSON.parse(String(op.aggregate_json));
      assert.equal(aggregate.artifact, prior.id);
      assert.equal(aggregate.body, createHash("sha256").update(bytes).digest("hex"));
    } else {
      assert.equal(result.kind, "incomplete");
      assert.equal(result.reason, "retention");
      assert.equal(op.aggregate_json, null);
      assert.equal(JSON.parse(String(op.gap_json)).code, "retention");
    }
  });
}

test("the first commit releasing a paid rejection records its gap and prevents replay dispatch", async t => {
  process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES = "400000";
  const { runId, attemptId, store, requests, replay } = await directReview("paid-rejection", repository(), [], "saturated");
  const db = openDb();
  const released = () => db.prepare(`SELECT o.state,o.gap_json,o.aggregate_json,o.calls,o.work_limit,
      l.state AS call_state,l.cost_usd FROM workflow_inspector_operations o
      JOIN workflow_llm_calls l ON l.node_attempt_id=o.attempt_id
      WHERE o.attempt_id=? AND o.active_call IS NULL`).get(attemptId);
  let firstRelease: ReturnType<typeof released>;
  const transact = store.transact.bind(store);
  const hook = t.mock.method(store, "transact", (fn: Parameters<typeof transact>[0]) => {
    const result = transact(fn);
    // Observe durable state before the coordinator's outer catch can run.
    if (!db.isTransaction && requests.length && !firstRelease) firstRelease = released();
    return result;
  });
  const rejected = await replay();
  hook.mock.restore();
  assert.equal(rejected.kind, "incomplete");
  assert.ok(firstRelease);
  assert.equal(firstRelease.call_state, "failed");
  assert.equal(firstRelease.cost_usd, 0.12);
  assert.ok(Number(firstRelease.calls) < Number(firstRelease.work_limit));
  assert.equal(firstRelease.state, "incomplete");
  assert.equal(firstRelease.aggregate_json, null);
  const gap = JSON.parse(String(firstRelease.gap_json));
  assert.equal(gap.code, "saturation");
  assert.equal(gap.item, requests[0]!.inspectorUnit!.unitId);
  assert.deepEqual(rejected.gapIds, [gap.id]);
  const again = await replay();
  assert.equal(again.kind, "incomplete");
  assert.equal(again.reason, "unreconciled");
  assert.equal(requests.length, 1);
  assert.deepEqual(released(), firstRelease);
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
});

test("interruption after a child commit or aggregate commit replays the same attempt without another paid call", async t => {
  process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES = "400000";
  const { runId, attemptId, store, artifacts, requests, replay } = await directReview("replay", repository(), [], "retention");
  const byCall = t.mock.method(store, "inspectorAudits");
  const byUnit = t.mock.method(store, "inspectorAuditsByUnit");
  const result = await replay();
  assert.equal(result.kind, "accepted", JSON.stringify(result));
  // Recreate the durable boundary just before publication. Retention already succeeded.
  openDb().prepare("UPDATE workflow_inspector_operations SET state='running', aggregate_json=NULL WHERE attempt_id=?").run(attemptId);
  for (let i = 0; i < 2; i++) {
    const again = await replay();
    assert.equal(again.kind, "accepted");
    assert.deepEqual(again.plan, result.plan);
    assert.deepEqual(again.artifacts, result.artifacts);
    assert.equal(result.canPublish(), false);
    assert.equal(again.canPublish(), true);
  }
  assert.equal(requests.length, 1);
  // Each pass checks one receipt at acceptance and streams the journal once for publication.
  assert.equal(byCall.mock.callCount(), 3);
  assert.equal(byUnit.mock.callCount(), 3);
  assert.equal(artifacts.listForAttempt(attemptId).length, 1);
  assert.equal(store.checkRunsSpent(runId, "inspector", null), 1);
  assert.equal(store.releaseCheckRun(attemptId, "inspector"), false);
  assert.equal(store.localReviewState(runId, store.getWorkflowVersion("workflow-replay", 1)!).kind, "pending");
  openDb().prepare("UPDATE workflow_inspector_units SET receipt_json='{}' WHERE attempt_id=? AND role='single'").run(attemptId);
  assert.equal((await replay()).kind, "incomplete");
  assert.equal(requests.length, 1);
});

function ledgerFixture(id: string) {
  const store = seed(id, tempDir("ledger-"));
  const attempt = id + "-1";
  store.insertAttempt({ id: attempt, submissionId: "submission-" + id, nodeId: "inspect", state: "running",
    attempt: 1, persona: null, inputFingerprint: "review", now: Date.now() });
  const owner = { attempt, identity: "one", snapshot: "snap", root: "root", workLimit: 2,
    deadline: Date.now() + 5000, authorize: () => true };
  return { store, owner };
}

test("unconfirmed executor cancellation preserves the outstanding serial call and blocks publication", async () => {
  const { attempt, op, launches, match } = await exercise("unconfirmed");
  assert.equal(launches.length, 1);
  const request = launches[0]!;
  assert.equal(openDb().prepare("SELECT state FROM workflow_repository_workloads WHERE id=?")
    .get(request.workloadId)?.state, "cancellation_pending");
  assert.equal(attempt.state, "error");
  assert.equal(op?.state, "incomplete");
  assert.equal(op?.active_call, request.workloadId);
  assert.equal(op?.active_unit, request.inspectorUnit!.unitId);
  assert.equal(op?.retries, 0);
  assert.ok(op?.gap_json);
  assert.equal(op?.aggregate_json, null);
  assert.equal(match.kind, "none");
});

test("serial ledger grants the last dispatch and rejects the next with work_limit without inserting or counting it", () => {
  const { store, owner } = ledgerFixture("dispatch-limit");
  const ledger = openInspectorLedger(store, owner);
  const inserted: number[] = [];
  const insert = (_id: string, number: number) => { inserted.push(number); };
  for (let n = 1; n <= owner.workLimit; n++) {
    const unit = "unit-" + n;
    const call = ledger.claim(unit, insert);
    assert.equal(call.number, n);
    ledger.save(unit, "content", digest(unit), call.id, JSON.stringify({ unit }));
  }
  const settled = ledger.current();
  assert.equal(settled.state, "running");
  assert.equal(settled.active_call, null);
  assert.equal(settled.calls, owner.workLimit);
  assert.equal(settled.accepted, owner.workLimit);
  assert.throws(() => ledger.claim("extra", insert), { code: "work_limit", item: "extra" });
  assert.deepEqual(inserted, [1, 2]);
  assert.deepEqual(ledger.current(), settled);
});

test("generation fences old writers and an outstanding call cannot be reclaimed or published", () => {
  const { store, owner } = ledgerFixture("generation");
  const first = openInspectorLedger(store, owner);
  const second = openInspectorLedger(store, { ...owner, deadline: owner.deadline + 5000 });
  assert.equal(second.deadline, first.deadline);
  assert.throws(() => first.claim("item", () => {}), /ownership/);
  assert.throws(() => openInspectorLedger(store, { ...owner, identity: "another" }), /unreconciled/);
  second.claim("item", () => {});
  assert.throws(() => second.claim("again", () => {}), /work_limit/);
  assert.throws(() => second.publish({ root: "item", blocked: false, count: 0, body: "", artifact: null }), /aggregate/);
  assert.throws(() => openInspectorLedger(store, owner), /unreconciled/);
});

function deletionEvidence() {
  const id = "1".repeat(64), call = "call", attempt = "a", snapshot = "2".repeat(64);
  const audit = { operationId: randomUUID(), operation: "read" as const, readLayer: "worktree" as const,
    workloadId: call, attemptId: attempt, snapshotDigest: snapshot, inputHash: "3".repeat(64),
    status: "ok" as const, code: null, items: 1, handles: [], truncated: false, durationMs: 1, bytes: 10 };
  const reply: InspectorUnit = { version: 1, unitId: id, summary: "review", items: [
    { id, evidence: audit.operationId, assessment: "gone", confirmed: [] }], gaps: [], interactions: [], saturated: false,
    findings: [], resolved: [] };
  const args = { unit: id, call, attempt, snapshot, changed: new Set(["deleted.ts"]),
    items: [{ id, anchor: { path: "deleted.ts", byte: "absence" as const }, searches: [] }] };
  const deleted = { ...audit, absentWorktreePath: "deleted.ts" };
  const verify = () => verifyInspectorUnit({ ...args, audits: [deleted], prior: [], raw: JSON.stringify(reply) });
  return { args, reply, audit, deleted, verify };
}

test("escaped credentials in the decoded summary or assessment cannot enter a receipt", () => {
  for (const field of ["summary", "assessment"]) {
    const { args, reply, deleted } = deletionEvidence();
    if (field === "summary") reply.summary = "placeholder";
    else reply.items[0]!.assessment = "placeholder";
    const raw = JSON.stringify(reply).replace("placeholder", "\\u0067hp_" + "a".repeat(40));
    assert.ok(!raw.includes("ghp_"));
    assert.throws(() => verifyInspectorUnit({ ...args, audits: [deleted], prior: [], raw }), { code: "redaction" });
  }
});

test("serial query budget includes both brief candidates and guidance once per distinct directory", () => {
  const { items } = deletionEvidence().args;
  const item = items[0]!;
  function gap(count: number, path: string) {
    return renderAssignment(64000, "", "content", [{ ...item, searches: Array(count).fill("x") },
      { ...item, id: "2".repeat(64), anchor: { path, byte: 0 } }]).gap;
  }
  assert.equal(gap(122, "b.ts"), null);
  assert.equal(gap(123, "b.ts"), "query_budget");
  assert.equal(gap(118, "src/lib/b.ts"), null);
  assert.equal(gap(119, "src/lib/b.ts"), "query_budget");
});

test("with saturation false, 49 findings pass, 50 saturate and 51 exceed the schema", () => {
  const { reply, verify } = deletionEvidence();
  reply.findings = Array.from({ length: 49 }, (_, i) => issue("deleted.ts", "Issue " + i));
  assert.equal(verify().reply.findings.length, 49);
  reply.findings.push(issue("deleted.ts", "Issue 49"));
  assert.ok(InspectorUnitSchema.safeParse(reply).success);
  assert.throws(verify, /saturation/);
  reply.findings.push(issue("deleted.ts", "Issue 50"));
  assert.ok(Buffer.byteLength(JSON.stringify(reply)) < 16_000);
  const result = InspectorUnitSchema.safeParse(reply);
  assert.equal(result.success, false);
  assert.equal(result.error.issues[0]?.code, "too_big");
  assert.deepEqual(result.error.issues[0]?.path, ["findings"]);
});

test("the serial schema accepts 15,999 UTF-8 bytes and rejects 16,000 and 16,001", () => {
  for (const size of [15_999, 16_000, 16_001]) {
    const { reply, verify } = deletionEvidence();
    const tail = { ...issue("deleted.ts", "Second"), body: "" };
    reply.findings = [{ ...issue("deleted.ts", "First"), body: "界".repeat(3000) }, tail];
    const remaining = size - Buffer.byteLength(JSON.stringify(reply));
    tail.body = "界".repeat(Math.floor(remaining / 3)) + "x".repeat(remaining % 3);
    assert.equal(Buffer.byteLength(JSON.stringify(reply)), size);
    if (size < 16_000) assert.deepEqual(verify().reply, reply);
    else assert.throws(verify, /Local Inspector reply exceeded its budget/);
  }
});

test("off-diff resolution requires the exact prior line or audited absence, never a substituted handle", () => {
  const { args: base, reply, audit, deleted } = deletionEvidence();
  const evidence = randomUUID();
  const prior = [{ ...issue("prior.ts", "Old blocker"), line: 13, fingerprint: "prior" }];
  reply.resolved.push({ fingerprint: "prior", evidence });
  const args = { ...base, prior, raw: JSON.stringify(reply) };
  const read = (path: string, line: number) => {
    const operationId = randomUUID();
    return { ...audit, operationId, handles: [{ ...audit, operationId, itemOrdinal: 0, path, evidenceHandleId: evidence,
      policyVersion: 1 as const, range: { kind: "line" as const, startLine: line, endLineExclusive: line + 1 } }] };
  };
  for (const other of [read("other.ts", 13), read("prior.ts", 2)]) {
    assert.throws(() => verifyInspectorUnit({ ...args, audits: [deleted, other] }), /resolution/);
  }
  verifyInspectorUnit({ ...args, audits: [deleted, read("prior.ts", 13)] });
  const absence = { ...audit, operationId: evidence, absentWorktreePath: "prior.ts" };
  assert.deepEqual(verifyInspectorUnit({ ...args, audits: [deleted, absence] }).resolutions, [{
    fingerprint: "prior", evidence, operationId: evidence, path: "prior.ts", range: "absence", unit: args.unit, call: args.call,
  }]);
});
