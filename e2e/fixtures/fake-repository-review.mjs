// Used only by the fixture provider binaries inside the executor's disposable provider cwd.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { once } from "node:events";

const emit = value => process.stdout.write(JSON.stringify(value) + "\n");
const tools = ["read", "search", "glob", "git_status", "git_diff", "git_show", "git_log", "git_blame"];
export async function review(mcp, prompt) {
  // The browser changes the live checkout after the capture event, then releases this fixture.
  let release = new URL("../repository-review-ready", import.meta.url);
  if (prompt.includes("E2E_LOCAL_CLEANUP_RESTART") || prompt.includes("E2E_LOCAL_INSPECTOR_RESTART")) {
    release = new URL(`../repository-review-ready-${process.pid}`, import.meta.url);
    writeFileSync(new URL("../repository-provider-started", import.meta.url), String(process.pid));
  }
  const expires = Date.now() + 30_000;
  while (!existsSync(release)) {
    if (Date.now() >= expires) throw Error("Timed out waiting for the fixture checkout change");
    await delay(25);
  }
  const inspector = prompt.includes("inspector_verdict");
  const inspectorResult = (summary, findings = [], resolved = []) =>
    ({ result: { kind: "inspector_verdict", verdict: { summary, findings, resolved } } });
  const args = prompt.includes("E2E_REPOSITORY_MCP_FAILURE")
    ? mcp.args.map(arg => arg.startsWith("REPOSITORY_MCP_DESCRIPTOR=") ? "REPOSITORY_MCP_DESCRIPTOR=/missing-fixture-descriptor" : arg)
    : mcp.args;
  const child = spawn(mcp.command, args, { env: mcp.env, stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(child, "close");
  void closed.catch(() => {}); // Observe launch errors while stdout is still draining.
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function request(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    for (;;) {
      const line = await lines.next();
      if (line.done) throw Error("Repository MCP closed before answering");
      const reply = JSON.parse(line.value);
      if (reply.id === id) {
        if (reply.error) throw Error("Repository MCP refused fixture request");
        return reply.result;
      }
    }
  }
  try {
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const call = async (name, args) => JSON.parse((await request("tools/call", { name, arguments: args })).content[0].text);
    if (prompt.includes("Return result.kind inspector_unit_v1")) {
      const { unitId, items } = JSON.parse(prompt.split("<assignment>\n").at(-1).split("\n")[0]);
      const verdict = { version: 1, unitId, summary: "Verified", saturated: false, items: [], gaps: [],
        findings: [], resolved: [], interactions: [] };
      for (const { id, anchor, searches, searchEdits, edges, ranges } of items) {
        const input = { path: anchor.path, start: anchor.byte, unit: "byte", length: 1 };
        let read = await call("read", input);
        // The serial verifier can discharge a timed-out query with a complete read
        // of the same range. Keep both real audit records for it to reconcile.
        if (read.code === "timeout") read = await call("read", input);
        const evidence = read.items[0]?.evidenceHandleId;
        if (read.status !== "ok" || !evidence) throw Error(`Repository MCP could not read ${anchor.path}: ${read.code ?? "no evidence"}`);
        verdict.items.push({ id, evidence, assessment: "Checked the source",
          confirmed: (edges ?? []).map(edge => edge.id) });
        if (prompt.includes("E2E_RECOVERY")) {
          if (searches.length) throw Error("Reviewer received mandatory searches");
          const callers = await call("search", { query: "callerAlias", caseSensitive: true });
          if (callers.status !== "ok") throw Error("Could not check callers");
          if (prompt.includes("E2E_RECOVERY_GAP"))
            verdict.gaps.push({ item: id, missing: "callerAlias", check: "Show the compatibility test for dynamic callers" });
          if (prompt.includes("E2E_RECOVERY_RESOLUTION")) {
            const prior = /"fingerprint":"([a-f0-9]+)"/.exec(prompt)?.[1];
            // A byte anchor is valid for the assignment but cannot close a finding.
            if (prior) verdict.resolved.push({ fingerprint: prior, evidence: read.items[0].evidenceHandleId });
            else verdict.findings.push({ path: anchor.path, line: 1, severity: "major",
              title: "Missing caller", body: "Restore the caller." });
          }
        }
        for (const [index, query] of searches.entries()) {
          const hits = await call("search", { query, caseSensitive: true });
          const required = searchEdits?.[index];
          for (const hit of hits.items) for (const edit of required?.length ? required : [ranges[0]?.[4] ?? 0]) {
            verdict.interactions.push({ source: id, edit, consumer: hit.evidenceHandleId,
              disposition: "compatible", reason: "Verified consumer" });
          }
        }
      }
      return { result: { kind: "inspector_unit_v1", verdict } };
    }
    if (inspector) {
      if (prompt.includes("E2E_LOCAL_INSPECTOR_NO_QUERY")) return inspectorResult("Prompt only");
      if (prompt.includes("E2E_LOCAL_INSPECTOR_OPTIONAL_GUIDANCE")) {
        const verifyAbsence = prompt.includes("verifyAbsence: true for optional guidance");
        for (const path of ["personas/INSPECTOR.md", "INSPECTOR.md", "AGENTS.md", "CLAUDE.md"]) {
          const guidance = await call("read", verifyAbsence ? { path, verifyAbsence } : { path });
          if (guidance.items[0]?.path !== path || guidance.items[0].metadata?.absent !== true) {
            throw Error("The optional guidance path was not verified absent");
          }
        }
      }
      const outsideDiff = await call("read", { path: "README.md" });
      const changed = await call("read", { path: "submitted.txt" });
      const file = changed.items[0];
      const absent = file?.path === "submitted.txt" && file.metadata?.absent === true;
      if (!outsideDiff.items[0]?.text.startsWith("# ") || (!absent && !file?.text)) throw Error("Submitted checkout is unavailable");
      // A clean first review: the stage passes and releases the Pull Request action.
      if (prompt.includes("E2E_LOCAL_INSPECTOR_CLEAN")) return inspectorResult("No unresolved issues in the submitted checkout");
      if (absent || file.text.startsWith("fixed")) {
        if (absent && prompt.includes("- submitted.txt\n")) throw Error("Removed file should be outside the diff");
        const fingerprint = /- ([a-f0-9]+) - submitted\.txt:/.exec(prompt)?.[1];
        if (!fingerprint) throw Error("An earlier unresolved finding was not carried");
        return inspectorResult("Repair verified", [], [fingerprint]);
      }
      if (prompt.includes("E2E_LOCAL_INSPECTOR_CARRY_OFF_DIFF") && prompt.includes("- unrelated.txt")) {
        return inspectorResult("The unrelated change raises no new findings");
      }
      return inspectorResult("The placeholder is still in use", [{
        path: "submitted.txt", line: 1, severity: "major",
        title: "Replace the local placeholder", body: "The submitted worktree still contains the placeholder.",
      }]);
    }
    if (prompt.includes("E2E_QUERY_SNAPSHOTS")) {
      const read = await call("read", { path: "submitted.txt", length: 2 });
      const evidence = [{ kind: "repository", operationId: read.operationId, evidenceHandleId: read.items[0].evidenceHandleId }];
      if (read.items[0].text === "submitted working line") return { result: { kind: "persona_verdict", verdict: {
        verdict: "fail", summary: "Replace the placeholder", confidence: 1, requestedChanges: [{
          basis: "substantive", path: "submitted.txt", line: 1, category: null, title: "Replace the placeholder",
          rationale: "The submitted file still contains the placeholder.", evidence,
        }],
      } } };
      if (read.items[0].text !== "later checkout") throw Error("Unexpected resubmitted checkout");
      return { result: { kind: "persona_verdict", verdict: { verdict: "pass", summary: "Placeholder replaced",
        confidence: 1, approvalDetails: { reason: "Verified the replacement line.", evidence } } } };
    }
    await call("read", { path: ".env" });
    const read = await call("read", { path: "submitted.txt" });
    const bytes = await call("read", { path: "submitted.txt", unit: "byte", length: 3 });
    const diff = await call("git_diff", { paths: ["submitted.txt"], pair: "index_worktree" });
    const staged = await call("read", { path: "submitted.txt", layer: "index" });
    const untracked = await call("read", { path: "untracked.txt" });
    const head = await call("git_diff", { paths: ["submitted.txt"], pair: "head_index" });
    await call("git_log", { revision: "a".repeat(40) });
    if (read.items[0]?.text !== "submitted working line" || staged.items[0]?.text !== "staged line"
      || untracked.items[0]?.text !== "untracked line" || !head.items[0]?.text.includes("-committed line")) {
      throw Error("Repository MCP did not return the submitted layers");
    }
    if (prompt.includes("E2E_HISTORY_LIMIT")) {
      const boundary = await call("git_show", { revision: /FRONTIER=([a-f0-9]{40})/.exec(prompt)[1], patch: true });
      const omitted = await call("git_show", { revision: /OMITTED=([a-f0-9]{40})/.exec(prompt)[1] });
      if (boundary.code !== "history_boundary" || omitted.code !== "revision_out_of_range" || omitted.items.length) {
        throw Error("Repository history boundary was not enforced");
      }
    }
    const evidence = [read, bytes, diff].map(result => ({
      kind: "repository", operationId: result.operationId, evidenceHandleId: result.items[0].evidenceHandleId,
    }));
    if (prompt.includes("E2E_INVALID_REPOSITORY_CITATION")) evidence[0].evidenceHandleId = "6f550ec8-0964-4adb-88fd-218790637fd3";
    if (prompt.includes("E2E_REVIEW_CORRECTION") && !prompt.includes("Correction required:")) {
      return { result: { kind: "persona_verdict", verdict: { verdict: "fail", summary: "Coverage registration objection",
        confidence: 1, requestedChanges: [{ basis: "coverage_registration", path: null, line: null, category: null, title: "Register evidence",
          rationale: "Fixture registration objection", evidence }] } } };
    }
    return { result: { kind: "persona_verdict", verdict: {
      verdict: "pass", summary: "Reviewed the submitted checkout", confidence: 1,
      approvalDetails: { reason: "The reviewer inspected the working file and its staged difference.", evidence },
    } } };
  } finally {
    child.stdin.end();
    await closed;
  }
}
function inspectorRejection(prompt, provider) {
  if (prompt.includes("E2E_INSPECTOR_BACKOFF")) {
    const refused = new URL("../repository-retry-refused", import.meta.url);
    if (existsSync(refused)) return null;
    writeFileSync(refused, "first call");
    return "Service temporarily unavailable, retry-after: 30s";
  }
  if (!prompt.includes("E2E_INSPECTOR_REJECT_LOGIN")) return null;
  // writeFakeAgents installs this module in the test daemon’s fake-bin directory.
  if (existsSync(new URL("../repository-login-repaired", import.meta.url))) return "Service temporarily unavailable";
  return provider === "codex" ? "Unexpected status 401 Unauthorized" : "Not logged in · Please run /login";
}

/**
 * The copied Codex login is stale: another process rotated the daemon's login after the copy.
 * Rotate the daemon's own login file, as that process would have, then refuse the stale copy.
 */
function rotatedLoginRejection(prompt) {
  if (!prompt.includes("E2E_INSPECTOR_ROTATED_LOGIN")) return null;
  const copied = JSON.parse(readFileSync(`${process.env.CODEX_HOME}/auth.json`, "utf8")).tokens.access_token;
  if (copied !== "fixture-stale-login") return null;
  const login = new URL("../.codex/auth.json", import.meta.url);
  const stored = JSON.parse(readFileSync(login, "utf8"));
  writeFileSync(login, JSON.stringify({ ...stored, tokens: { ...stored.tokens, access_token: "fixture-fresh-login" } }));
  return "unexpected status 401 Unauthorized: OAuth token has been revoked";
}

export async function runFakeRepositoryReview(provider, argv) {
  writeFileSync(new URL("../repository-provider-invoked", import.meta.url), provider);
  // Optional browser evidence uses the installed CLI for startup only. Model turns
  // always continue through the offline fixture below.
  const inventoryCli = new URL("../codex-inventory-cli", import.meta.url);
  if (provider === "codex" && existsSync(inventoryCli)
    && (argv.join(" ") === "--version" || argv.slice(0, 3).join(" ") === "mcp list --json")) {
    execFileSync(fileURLToPath(inventoryCli), argv, { stdio: "inherit" });
    return;
  }
  if (argv.includes("--version")) {
    process.stdout.write(provider === "codex" ? "codex-cli 0.166.0\n" : "2.1.319 (Claude Code)\n");
    return;
  }
  if (provider === "codex") {
    if (argv.includes("list")) { emit([{ name: "repository", enabled: true }]); return; }
    const config = argv.find(arg => arg.startsWith("mcp_servers.repository.args="));
    if (!config) throw Error("Missing Codex repository arguments");
    const args = JSON.parse(config.slice(config.indexOf("=") + 1));
    let prompt = "";
    for await (const chunk of process.stdin) prompt += chunk;
    const rejection = inspectorRejection(prompt, provider) ?? rotatedLoginRejection(prompt);
    if (rejection) {
      emit({ type: "error", message: rejection });
      return;
    }
    const answer = await review({ command: "/usr/bin/env", args, env: {} }, prompt);
    emit({ type: "thread.started", thread_id: "fixture" });
    emit({ type: "item.completed", item: { id: "reply", type: "agent_message", text: JSON.stringify(answer) } });
    emit({ type: "turn.completed", usage: { input_tokens: 12, output_tokens: 5, cached_input_tokens: 0 } });
    return;
  }
  const config = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]);
  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line);
    if (frame.type === "control_request") {
      emit({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: {} } });
    } else if (frame.type === "user") {
      emit({ type: "system", subtype: "init", session_id: "fixture", tools: tools.map(t => "mcp__repository__" + t),
        mcp_servers: [{ name: "repository", status: "connected" }] });
      const rejection = inspectorRejection(JSON.stringify(frame), provider);
      if (rejection) {
        emit({ type: "result", subtype: "success", session_id: "fixture", is_error: true,
          terminal_reason: "api_error", errors: null, result: rejection });
        return;
      }
      if (JSON.stringify(frame).includes("E2E_REPOSITORY_QUOTA")) {
        emit({ type: "result", subtype: "error_during_execution", session_id: "fixture", is_error: true,
          terminal_reason: "budget_exhausted", errors: ["usage limit reached"] });
        return;
      }
      // The serial assignment is a JSON line in the prompt. Serializing the
      // surrounding SDK frame again escapes both its quotes and line breaks.
      const content = frame.message?.content;
      const prompt = Array.isArray(content)
        ? content.filter(block => block?.type === "text").map(block => block.text).join("\n")
        : content;
      const answer = await review(config.mcpServers.repository, prompt);
      emit({ type: "result", subtype: "success", session_id: "fixture", is_error: false, result: JSON.stringify(answer),
        structured_output: answer, usage: { input_tokens: 12, output_tokens: 5 }, total_cost_usd: 0 });
      return;
    }
  }
}
