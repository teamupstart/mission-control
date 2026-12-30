import { after, before, beforeEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import {
  INSPECTOR_UNIT_CAPABILITY,
  InspectorUnitProviderResultSchema,
  InspectorWorkloadProviderResultSchema,
  PersonaWorkloadRequestSchema,
  REPOSITORY_DEFAULT_BUDGETS,
  REPOSITORY_EVIDENCE_CAPABILITY,
  REPOSITORY_HISTORY_POLICY_V1,
  REPOSITORY_OPERATION_IDS,
  type PersonaWorkloadEvent,
  type PersonaWorkloadRequest,
  type RepositoryViewDescriptor,
} from "../src/shared/repository-access.ts";
import { DEFAULT_WORKFLOW_POLICY } from "../src/shared/workflow.ts";
import { INSPECTOR_UNIT_REPLY_BYTES } from "../src/shared/inspector-review.ts";
import { GEMINI_PRICE_VERSION } from "../src/shared/gemini-pricing.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { settleRepositoryArtifacts } from "./helpers/repository-artifacts.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-gemini-agy-repo-provider-");
process.env.MISSION_HOME = home;

const { closeDb, openDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { resetAgyVersionGate } = await import("../src/server/agy/version.ts");
const {
  clearGeminiAuthState,
  getInspectorConfig,
  resolveLocalInspectorCapability,
  setInspectorConfig,
} = await import("../src/server/inspector/config.ts");
const { getLlmConfig, setLlmConfig } = await import("../src/server/llm/config.ts");
const { getGeminiAuthState } = await import("../src/server/llm/gemini-auth-state.ts");
const { allowOncePermission, classifyAgyRpcError, refusePermission } = await import("../src/server/llm/gemini-agy-acp-helpers.ts");
const { agyRpcFailure } = await import("../src/server/llm/gemini-agy.ts");
const { AppServerError } = await import("../src/server/harness/codex/app-server/client.ts");
const { providerJsonSchema } = await import("../src/server/llm/json-schema.ts");
const { isContextExhaustion, ProviderFailure } = await import("../src/server/llm/provider-failure.ts");
const { setLlmSpendSink } = await import("../src/server/llm/spend.ts");
const { recordSpendReport } = await import("../src/server/spend-ledger.ts");
const {
  repositoryCredentialKeys,
  repositoryProviderEnvironment,
  ReviewCredentialMemory,
} = await import("../src/server/workflows/persona-workload/credentials.ts");
const { LocalPersonaWorkloadExecutor } = await import("../src/server/workflows/persona-workload/executor.ts");
const {
  extractAgyJsonReply,
  parseAgyQuotaResetAt,
  runGeminiAgyRepositoryWorkload,
} = await import("../src/server/workflows/persona-workload/gemini-agy-provider.ts");
const {
  LocalRepositoryWorkloadOwnership,
  redactLaunchValues,
} = await import("../src/server/workflows/persona-workload/local-ownership.ts");
const {
  GEMINI_LOCAL_INSPECTOR_READY,
  ProviderTelemetryError,
  RepositoryCapabilityError,
} = await import("../src/server/workflows/persona-workload/providers.ts");
const {
  RepositoryReview,
  RepositoryWorkloadFailure,
  reportRepositorySpend,
} = await import("../src/server/workflows/repository-review.ts");
const { runSerialInspector } = await import("../src/server/workflows/local-inspector-serial.ts");
const { WorkflowRepositoryArtifactService } = await import("../src/server/workflows/repository-artifact/service.ts");
const { InspectorConfigPatchSchema, LlmConfigPatchSchema } = await import("../src/shared/protocol.ts");
const { seed, capture } = await import("./helpers/local-inspector-accounting-fixture.ts");

const priorInspector = InspectorConfigPatchSchema.parse(getInspectorConfig());
const priorLlm = LlmConfigPatchSchema.parse(getLlmConfig());
const restoreSpendSink = setLlmSpendSink((report) => {
  recordSpendReport(report);
});

const DEFAULT_GIT_BINARY =
  (process.platform === "darwin"
    ? [
        "/Library/Developer/CommandLineTools/usr/bin/git",
        "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
      ].find((candidate) => existsSync(candidate))
    : undefined) ?? "/usr/bin/git";

// Build real `src/repository-mcp/server.ts` and `src/repository-mcp/provider.ts` into a temp dir
// so every scripted ACP test drives the real repository MCP server and bundled worker.
const bundleRoot = tempDir("mission-gemini-agy-mcp-bundle-");
const realMcpBundle = join(bundleRoot, "server.mjs");
const realProviderBundle = join(bundleRoot, "provider.mjs");
const scriptedAgyBin = join(bundleRoot, "scripted-agy.mjs");
const scenarioConfigPath = join(bundleRoot, "scenario.json");
const recordPath = join(bundleRoot, "record.jsonl");

interface ScriptedAgyScenario {
  sessionId?: string;
  versionOutput?: string;
  loginStatusOutput?: string;
  loginStatusCode?: number;
  interactivePrompt?: boolean;
  startMode?: string;
  currentModelId?: string;
  availableModels?: string[];
  omitModelsObject?: boolean;
  configOptions?: Array<{ id: string; currentValue?: string; options?: Array<{ value: string }> }>;
  tier?: { id?: string; name?: string } | null;
  sessionNewError?: { code: number; message: string; data?: Record<string, unknown> };
  promptErrors?: Array<{ code: number; message: string; data?: Record<string, unknown> } | null>;
  streamBeforePromptError?: boolean;
  closeStdinAfterInitialize?: boolean;
  /** Per-turn mode: "ordinary" | "fenced_ordinary" | "invalid_prose" | "invalid_schema" | "invalid_with_finding" | "quota_refusal" | "max_tokens" | "max_turn_requests" | "refusal" | "serial" | "hang_cancel" */
  turns?: string[];
  turnUsages?: Array<Record<string, number> | null>;
  quotaText?: string;
  attemptUnauthorizedCalls?: boolean;
  attemptMissingPermissionOptions?: boolean;
  attemptToolDuringRepair?: boolean;
  spawnOrphanChildOnHang?: boolean;
  /** Per-launch override list for multi-launch serial recovery tests (0-indexed). */
  launches?: Array<Partial<ScriptedAgyScenario>>;
}

function writeScriptedAgyBinary(): void {
  const source = `#!${process.execPath}
import { appendFileSync, closeSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const CONFIG_PATH = ${JSON.stringify(scenarioConfigPath)};
const RECORD_PATH = ${JSON.stringify(recordPath)};
const LAUNCH_COUNT_PATH = ${JSON.stringify(join(bundleRoot, "launch-count.txt"))};

const baseCfg = existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, "utf8")) : {};
const argv = process.argv.slice(2);
const log = (entry) => appendFileSync(RECORD_PATH, JSON.stringify(entry) + "\\n");

if (argv[0] === "--version") {
  process.stdout.write((baseCfg.versionOutput ?? "1.6.1") + "\\n");
  process.exit(0);
}
if (argv[0] === "login") {
  log({ cli: "login", argv, envKeys: Object.keys(process.env).sort() });
  process.stdout.write((baseCfg.loginStatusOutput ?? "Signed in as fixture@example.test (Google OAuth).") + "\\n");
  process.exit(baseCfg.loginStatusCode ?? 0);
}
if (argv[0] !== "acp") {
  process.exit(64);
}

let launchIndex = 0;
if (existsSync(LAUNCH_COUNT_PATH)) {
  launchIndex = Number(readFileSync(LAUNCH_COUNT_PATH, "utf8").trim()) || 0;
}
writeFileSync(LAUNCH_COUNT_PATH, String(launchIndex + 1));

const override = Array.isArray(baseCfg.launches) ? baseCfg.launches[launchIndex] ?? {} : {};
const cfg = { ...baseCfg, ...override };

log({
  event: "spawn",
  launchIndex,
  argv,
  cwd: process.cwd(),
  home: process.env.HOME ?? null,
  envKeys: Object.keys(process.env).sort(),
});

if (cfg.interactivePrompt) {
  process.stdout.write("Please open https://accounts.google.com/o/oauth2/auth?state=secret to sign in\\n");
  setTimeout(() => process.exit(1), 5000);
} else {
  const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
  const waiting = new Map();
  let nextAsk = 1;
  const ask = (method, params) =>
    new Promise((resolveAsk) => {
      const id = String(nextAsk++);
      waiting.set(id, resolveAsk);
      send({ id, method, params });
    });

  let mcpProc = null;
  let mcpNextId = 1;
  let mcpInitialized = false;
  const mcpWaiting = new Map();

  function startMcp(spec) {
    const env = Object.fromEntries((spec.env || []).map((e) => [e.name, e.value]));
    mcpProc = spawn(spec.command, spec.args, {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    mcpProc.stderr.resume();
    createInterface({ input: mcpProc.stdout }).on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && mcpWaiting.has(msg.id)) {
        const done = mcpWaiting.get(msg.id);
        mcpWaiting.delete(msg.id);
        done(msg);
      }
    });
  }

  function mcpCall(method, params) {
    return new Promise((resolveMcp, rejectMcp) => {
      if (!mcpProc || !mcpProc.stdin || mcpProc.stdin.destroyed) {
        rejectMcp(new Error("MCP server not running"));
        return;
      }
      const id = mcpNextId++;
      mcpWaiting.set(id, resolveMcp);
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
    });
  }

  async function ensureMcpInit() {
    if (mcpInitialized || !mcpProc) return;
    mcpInitialized = true;
    await mcpCall("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "scripted-agy", version: "1.6.1" },
    });
    mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n");
  }

  async function stopMcp() {
    if (!mcpProc) return;
    const proc = mcpProc;
    mcpProc = null;
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.stdin.end();
      await new Promise((resolveStop) => {
        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          resolveStop();
        }, 2000);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolveStop();
        });
      });
    }
  }

  const opts = [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ];
  const chunk = (sessionId, text, messageId) =>
    send({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId },
      },
    });

  let turnIdx = 0;
  let cancelled = false;
  let orphanChild = null;

  async function requestRepoTool(sessionId, toolName, args, callId) {
    const answer = await ask("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: callId,
        name: "call_mcp_tool",
        kind: "execute",
        title: "MCP Tool " + toolName,
        args: { ServerName: "repository", ToolName: toolName, Arguments: args },
      },
      options: opts,
    });
    log({ event: "permission_result", callId, toolName, answer });
    if (answer?.outcome?.optionId !== "allow") {
      return { denied: true };
    }
    await ensureMcpInit();
    const res = await mcpCall("tools/call", { name: toolName, arguments: args });
    const text = res.result?.content?.[0]?.text ?? "{}";
    return { denied: false, payload: JSON.parse(text), isError: Boolean(res.result?.isError) };
  }

  async function runSerialAssignment(sessionId, promptText) {
    const startMarker = "\\n<assignment>\\n";
    const endMarker = "\\n</assignment>";
    const start = promptText.indexOf(startMarker);
    const end = promptText.indexOf(endMarker, start + startMarker.length);
    const assignment = JSON.parse(promptText.slice(start + startMarker.length, end));
    const evidenceByItem = new Map();
    const interactions = [];
    let callSeq = 0;
    const collectOldRanges = (nodes, acc) => {
      for (const node of nodes ?? []) {
        if (Array.isArray(node.sources)) {
          collectOldRanges(node.sources, acc);
        } else if (Array.isArray(node.ranges) && node.anchor?.path) {
          for (const range of node.ranges) {
            if (Array.isArray(range) && range[0] === "old" && typeof range[1] === "number" && typeof range[2] === "number") {
              acc.push({ path: node.anchor.path, start: range[1], end: range[2] });
            }
          }
        }
      }
    };
    const oldRanges = [];
    if (assignment.role === "group" || assignment.role === "integration") {
      collectOldRanges(assignment.items, oldRanges);
    }

    for (const item of assignment.items) {
      const defaultEdit = item.ranges?.[0]?.[4] ?? 0;
      if (item.anchor.byte === "empty") {
        const res = await requestRepoTool(sessionId, "glob", { glob: item.anchor.path }, "ser-" + (++callSeq));
        if (!res.denied && res.payload?.operationId) evidenceByItem.set(item.id, res.payload.operationId);
      } else if (item.anchor.byte === "absence") {
        const res = await requestRepoTool(sessionId, "read", { path: item.anchor.path, verifyAbsence: true }, "ser-" + (++callSeq));
        if (!res.denied && res.payload?.operationId) evidenceByItem.set(item.id, res.payload.operationId);
      } else {
        const res = await requestRepoTool(
          sessionId,
          "read",
          { path: item.anchor.path, layer: "worktree", unit: "byte", start: item.anchor.byte, length: 1 },
          "ser-" + (++callSeq),
        );
        if (!res.denied && res.payload?.items?.[0]?.evidenceHandleId) {
          evidenceByItem.set(item.id, res.payload.items[0].evidenceHandleId);
        }
      }
      for (const [sIdx, term] of (item.searches ?? []).entries()) {
        const res = await requestRepoTool(
          sessionId,
          "search",
          { query: term, caseSensitive: true },
          "ser-" + (++callSeq),
        );
        if (!res.denied && Array.isArray(res.payload?.items)) {
          const edits = item.searchEdits?.[sIdx]?.length ? item.searchEdits[sIdx] : [defaultEdit];
          for (const hit of res.payload.items) {
            if (!hit.evidenceHandleId) continue;
            for (const edit of edits) {
              interactions.push({
                source: item.id,
                edit,
                consumer: hit.evidenceHandleId,
                disposition: "compatible",
                reason: "Checked surviving caller",
              });
            }
          }
        }
      }
    }

    for (const range of oldRanges) {
      await requestRepoTool(
        sessionId,
        "read",
        {
          path: range.path,
          layer: "base",
          unit: "byte",
          start: range.start,
          length: Math.min(256, range.end - range.start),
        },
        "ser-base-" + (++callSeq),
      );
    }

    const verdict = {
      version: 1,
      unitId: assignment.unitId,
      summary: "Verified " + assignment.role + " unit via scripted agy.",
      saturated: false,
      items: assignment.items.map((item) => ({
        id: item.id,
        assessment: "Verified " + item.anchor.path + ".",
        evidence: evidenceByItem.get(item.id),
        confirmed: item.edges?.map((edge) => edge.id) ?? [],
      })),
      interactions,
      findings: [],
      resolved: [],
      gaps: [],
    };
    return JSON.stringify({ result: { kind: "inspector_unit_v1", verdict } });
  }

  async function handlePrompt(id, sessionId, promptText) {
    const idx = turnIdx++;
    log({
      event: "prompt",
      launchIndex,
      turnIdx: idx,
      promptLength: promptText.length,
      isRepair: idx > 0,
      promptText,
    });
    const rpcErr = Array.isArray(cfg.promptErrors) ? cfg.promptErrors[idx] : null;
    if (rpcErr) {
      if (cfg.streamBeforePromptError) {
        chunk(sessionId, "Partial streamed repair output before error...", "step-err-" + idx);
      }
      send({ id, error: rpcErr });
      return;
    }

    const turnKind = (cfg.turns && cfg.turns[idx]) || "ordinary";
    const hasCustomUsage = Array.isArray(cfg.turnUsages) && idx < cfg.turnUsages.length;
    const usageForTurn = hasCustomUsage
      ? cfg.turnUsages[idx]
      : (idx === 0
          ? { inputTokens: 120, outputTokens: 40, cachedReadTokens: 20, cachedWriteTokens: 10, thoughtTokens: 15, totalTokens: 190 }
          : { inputTokens: 60, outputTokens: 25, cachedReadTokens: 10, cachedWriteTokens: 5, thoughtTokens: 5, totalTokens: 100 });

    if (idx === 0 && cfg.attemptMissingPermissionOptions) {
      const repoToolCall = {
        toolCallId: "repo-no-allow-once",
        name: "call_mcp_tool",
        kind: "execute",
        title: "MCP Tool read",
        args: { ServerName: "repository", ToolName: "read", Arguments: { path: "file.txt", start: 0, length: 5 } },
      };
      const allowAlwaysWithReject = await ask("session/request_permission", {
        sessionId,
        toolCall: repoToolCall,
        options: [
          { optionId: "always", name: "Always", kind: "allow_always" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });
      log({ event: "missing_option_permission", case: "repo_allow_always_with_reject", answer: allowAlwaysWithReject });

      const allowAlwaysOnly = await ask("session/request_permission", {
        sessionId,
        toolCall: { ...repoToolCall, toolCallId: "repo-allow-always-only" },
        options: [{ optionId: "always", name: "Always", kind: "allow_always" }],
      });
      log({ event: "missing_option_permission", case: "repo_allow_always_only", answer: allowAlwaysOnly });

      const unauthNoReject = await ask("session/request_permission", {
        sessionId,
        toolCall: { toolCallId: "bad-no-reject", name: "read_file", kind: "read", title: "Read outside", args: { Path: "/etc/hosts" } },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      });
      log({ event: "missing_option_permission", case: "unauth_no_reject", answer: unauthNoReject });
    }

    if (idx === 0 && cfg.attemptUnauthorizedCalls) {
      for (const bad of [
        { toolCallId: "bad-read", name: "read_file", kind: "read", title: "Read outside", args: { Path: "/etc/hosts" } },
        { toolCallId: "bad-cmd", name: "run_command", kind: "execute", title: "Run shell", args: { CommandLine: "ls /" } },
        { toolCallId: "bad-mcp", name: "call_mcp_tool", kind: "execute", title: "MCP Tool read", args: { ServerName: "other-mcp", ToolName: "read", Arguments: {} } },
        { toolCallId: "bad-repo-op", name: "call_mcp_tool", kind: "execute", title: "MCP Tool delete_file", args: { ServerName: "repository", ToolName: "delete_file", Arguments: {} } },
      ]) {
        const answer = await ask("session/request_permission", { sessionId, toolCall: bad, options: opts });
        log({ event: "unauthorized_permission", toolCallId: bad.toolCallId, answer });
      }
      for (const [method, params] of [
        ["fs/read_text_file", { sessionId, path: "/etc/hosts" }],
        ["terminal/create", { sessionId, command: "ls", args: [] }],
      ]) {
        const answer = await ask(method, params);
        log({ event: "client_rpc_refused", method, answer });
      }
    }

    if (idx > 0 && cfg.attemptToolDuringRepair) {
      const repairTool = await requestRepoTool(sessionId, "read", { path: "file.txt", start: 0, length: 5 }, "repair-tool");
      log({ event: "repair_tool_attempt", denied: repairTool.denied });
    }

    if (turnKind === "hang_cancel") {
      if (cfg.spawnOrphanChildOnHang) {
        orphanChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
        log({ event: "orphan_spawned", pid: orphanChild.pid });
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 30_000));
      if (!cancelled) send({ id, result: { stopReason: "cancelled" } });
      return;
    }

    if (turnKind === "quota_refusal") {
      const text = cfg.quotaText ?? "⚠ Individual quota reached. Please upgrade your subscription. Resets in 2h 15m 30s.";
      chunk(sessionId, text, "step-q");
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }

    if (turnKind === "max_tokens") {
      chunk(sessionId, "truncated output...", "step-m");
      send({ id, result: { stopReason: "max_tokens", usage: usageForTurn } });
      return;
    }

    if (turnKind === "max_turn_requests") {
      chunk(sessionId, "hit turn limit", "step-t");
      send({ id, result: { stopReason: "max_turn_requests", usage: usageForTurn } });
      return;
    }

    if (turnKind === "refusal") {
      chunk(sessionId, "I cannot comply with this request.", "step-refusal");
      send({ id, result: { stopReason: "refusal", usage: usageForTurn } });
      return;
    }

    if (turnKind === "serial") {
      const reply = await runSerialAssignment(sessionId, promptText);
      chunk(sessionId, reply, "step-serial-" + idx);
      send({ id, result: { stopReason: "end_turn", ...(usageForTurn ? { usage: usageForTurn } : {}) } });
      return;
    }

    if (idx === 0) {
      const readRes = await requestRepoTool(sessionId, "read", { path: "file.txt", start: 0, length: 5 }, "ord-read");
      log({ event: "ordinary_read", ok: !readRes.denied && readRes.payload?.status === "ok" });
      if (cfg.attemptUnauthorizedCalls) {
        const deniedEnv = await requestRepoTool(sessionId, "read", { path: ".env", start: 0, length: 5 }, "ord-env");
        log({ event: "denied_env_read", code: deniedEnv.payload?.code ?? null });
      }
    }

    const validReply = JSON.stringify({
      result: {
        kind: "inspector_verdict",
        verdict: { summary: "Clean headless review.", findings: [], resolved: [] },
      },
    });

    if (turnKind === "invalid_prose") {
      chunk(sessionId, "Here is my analysis: everything looks good!", "step-inv-" + idx);
    } else if (turnKind === "invalid_schema") {
      chunk(sessionId, JSON.stringify({ result: { kind: "inspector_verdict", verdict: { summary: 123 } } }), "step-inv-" + idx);
    } else if (turnKind === "invalid_with_finding") {
      const finding = { path: "file.txt", line: 1, title: "Lost change", body: "Restore this line.", severity: "major" };
      chunk(sessionId, JSON.stringify({ result: { kind: "inspector_unit_v1", verdict: {
        summary: 123, findings: [finding],
      } } }), "step-inv-" + idx);
    } else if (turnKind === "fenced_ordinary") {
      chunk(sessionId, "\`\`\`json\\n" + validReply + "\\n\`\`\`", "step-fenced-" + idx);
    } else {
      chunk(sessionId, "Inspecting repository...", "step-narration-" + idx);
      chunk(sessionId, validReply, "step-final-" + idx);
    }
    send({ id, result: { stopReason: "end_turn", ...(usageForTurn ? { usage: usageForTurn } : {}) } });
  }

  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const frame = JSON.parse(line);
    if (frame.method === undefined) {
      const done = waiting.get(String(frame.id));
      waiting.delete(String(frame.id));
      done?.(frame.result ?? frame.error);
      return;
    }
    log({ event: "rpc", launchIndex, method: frame.method, params: frame.params });
    const ok = (result) => send({ id: frame.id, result });
    switch (frame.method) {
      case "initialize": {
        const initResult = {
          protocolVersion: 1,
          agentInfo: { name: "Scripted Antigravity ACP", version: "1.6.1" },
          agentCapabilities: { _meta: { antigravity: { tier: true, systemPrompt: { append: true } } } },
        };
        if (cfg.closeStdinAfterInitialize) {
          rl.close();
          process.stdin.pause();
          closeSync(0);
          setTimeout(() => process.exit(0), 30_000);
        }
        ok(initResult);
        return;
      }
      case "session/new": {
        if (cfg.sessionNewError) {
          return send({ id: frame.id, error: cfg.sessionNewError });
        }
        if (frame.params?.mcpServers?.[0]) startMcp(frame.params.mcpServers[0]);
        const currentModelId = cfg.currentModelId ?? "gemini-4-hydrogen-low";
        const availableModels = (cfg.availableModels ?? [currentModelId]).map((modelId) => ({ modelId }));
        const baseModelIds = [...new Set(availableModels.map((m) => m.modelId.replace(/-(?:low|medium|high|xhigh)$/, "")))];
        const meta = cfg.tier === null
          ? {}
          : { _meta: { antigravity: { tier: cfg.tier ?? { id: "g1-ultra-tier", name: "Google AI Ultra" } } } };
        return ok({
          sessionId: cfg.sessionId ?? ("agy-session-" + launchIndex),
          modes: { currentModeId: cfg.startMode ?? "default", availableModes: [{ id: "default" }, { id: "auto" }] },
          ...(cfg.omitModelsObject ? {} : { models: { currentModelId, availableModels } }),
          configOptions: cfg.configOptions ?? [
            { id: "model", currentValue: currentModelId.replace(/-(?:low|medium|high|xhigh)$/, ""), options: baseModelIds.map((value) => ({ value })) },
            { id: "thought_level", currentValue: "low", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
          ],
          ...meta,
        });
      }
      case "session/set_mode":
        return ok({});
      case "session/set_model":
        return ok({});
      case "session/set_config_option":
        return ok({});
      case "session/cancel":
        cancelled = true;
        log({ event: "cancelled_notification", sessionId: frame.params?.sessionId });
        return;
      case "session/close":
        void stopMcp().then(() => ok({}));
        return;
      case "session/prompt":
        void handlePrompt(frame.id, frame.params.sessionId, frame.params.prompt.map((b) => b.text).join(""));
        return;
      default:
        return send({ id: frame.id, error: { code: -32601, message: "Method not found" } });
    }
  });
  rl.on("close", () => {
    if (cfg.closeStdinAfterInitialize) return;
    void stopMcp().then(() => process.exit(0));
  });
}
`;
  writeFileSync(scriptedAgyBin, source);
  chmodSync(scriptedAgyBin, 0o755);
}

function setScenario(scenario: ScriptedAgyScenario): void {
  writeFileSync(scenarioConfigPath, JSON.stringify(scenario));
  rmSync(recordPath, { force: true });
  rmSync(join(bundleRoot, "launch-count.txt"), { force: true });
  resetAgyVersionGate();
}

function readRecords(): Array<Record<string, unknown>> {
  if (!existsSync(recordPath)) return [];
  return readFileSync(recordPath, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

before(async () => {
  ensureNativeStateLockAddon();
  writeScriptedAgyBinary();
  await Promise.all([
    build({
      entryPoints: ["src/repository-mcp/server.ts"],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      alias: { "@shared": "./src/shared" },
      banner: {
        js: 'import { createRequire as __mcCreateRequire } from "node:module"; const require = __mcCreateRequire(import.meta.url);',
      },
      outfile: realMcpBundle,
    }),
    build({
      entryPoints: ["src/repository-mcp/provider.ts"],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      mainFields: ["module", "main"],
      alias: { "@shared": "./src/shared" },
      banner: {
        js: 'import { createRequire as __mcCreateRequire } from "node:module"; const require = __mcCreateRequire(import.meta.url);',
      },
      outfile: realProviderBundle,
    }),
  ]);
});

beforeEach(() => {
  clearGeminiAuthState();
  resetAgyVersionGate();
  applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: true });
  applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: true });
  applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-recovery", enabled: true });
});

after(async () => {
  clearGeminiAuthState();
  setLlmSpendSink(restoreSpendSink);
  setInspectorConfig(priorInspector);
  setLlmConfig(priorLlm);
  applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-recovery", enabled: false });
  await settleRepositoryArtifacts();
  closeDb();
  rmSync(home, { recursive: true, force: true });
  rmSync(bundleRoot, { recursive: true, force: true });
});

function createGitFixture(t: TestContext) {
  const repo = tempDir("mission-gemini-agy-repo-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(DEFAULT_GIT_BINARY, ["-C", repo, ...args], {
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin",
        HOME: repo,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    }).trim();
  git("init", "-q");
  writeFileSync(join(repo, "file.txt"), "alpha\nbeta\ngamma\n");
  writeFileSync(join(repo, ".env"), "SECRET_KEY=top-secret-fixture-value\n");
  git("add", "file.txt");
  git("commit", "-qm", "fixture");
  const head = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  const blob = git("rev-parse", "HEAD:file.txt");
  const snapshotDigest = "a".repeat(64);
  const descriptor: RepositoryViewDescriptor = {
    version: 1,
    snapshotDigest,
    policyVersion: 1,
    objectView: "fixture",
    head,
    base: null,
    indexTree: tree,
    worktreeTree: tree,
    historyPolicy: REPOSITORY_HISTORY_POLICY_V1,
    retainedRevisions: [{ id: head, tree, parents: [] }],
    frontier: [],
    retainedCommitCount: 1,
    retainedBlobBytes: 17,
    worktree: [
      { path: "file.txt", kind: "file", blob, binary: false, classifications: ["committed"] },
      { path: ".env", kind: "file", blob: null, binary: false, classifications: ["untracked", "sensitive_denied"] },
    ],
    index: [],
  };
  return { repo, objectDirectory: join(repo, ".git"), descriptor, snapshotDigest };
}

function createHeadlessRequest(overrides: Partial<PersonaWorkloadRequest> = {}): PersonaWorkloadRequest {
  return PersonaWorkloadRequestSchema.parse({
    version: 1,
    workloadId: `wl-agy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    attemptId: "att-1",
    submissionId: "sub-1",
    idempotencyKey: `idem-agy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    accounting: { callId: "call-1", runId: "run-1", purpose: "inspector_review", attempt: 1 },
    execution: { provider: "gemini", model: "gemini-4-hydrogen-low", effort: "low", transport: "headless" },
    prompt: "Review file.txt in the repository.",
    images: [],
    artifact: { locator: "fixture", digest: "a".repeat(64) },
    policy: { version: 1, operations: REPOSITORY_OPERATION_IDS },
    budgets: { ...REPOSITORY_DEFAULT_BUDGETS, attemptMs: 30_000 },
    deadline: Date.now() + 30_000,
    cancellationGeneration: 1,
    requiredCapability: REPOSITORY_EVIDENCE_CAPABILITY,
    ...overrides,
  });
}

function createHeadlessExecutor(
  fixture: ReturnType<typeof createGitFixture>,
  options: {
    binary?: string;
    onRelease?: () => void;
    providerEnvironment?: ConstructorParameters<typeof LocalPersonaWorkloadExecutor>[0]["providerEnvironment"];
    deps?: Parameters<typeof runGeminiAgyRepositoryWorkload>[1];
  } = {},
) {
  return new LocalPersonaWorkloadExecutor({
    materializer: {
      materialize: async (identity) => ({
        identity,
        descriptor: fixture.descriptor,
        objectDirectory: fixture.objectDirectory,
        release: async () => {
          options.onRelease?.();
        },
      }),
    },
    repositoryMcpBundle: realMcpBundle,
    nodeBinary: process.execPath,
    gitBinary: DEFAULT_GIT_BINARY,
    providerBinary: async () => options.binary ?? scriptedAgyBin,
    providerEnvironment: options.providerEnvironment ?? (async () => ({})),
    providers: {
      gemini: (launch) => runGeminiAgyRepositoryWorkload(launch, options.deps),
    },
  });
}

test("Headless Local Inspector is active, helpers parse JSON and quota reset hints, and persona_review stays blocked", async () => {
  assert.equal(GEMINI_LOCAL_INSPECTOR_READY, true);

  // Strict JSON extraction: raw JSON and unambiguous single outermost fenced block only.
  assert.deepEqual(extractAgyJsonReply('{"a": 1}'), { ok: true, value: { a: 1 } });
  assert.deepEqual(extractAgyJsonReply("```json\n{\"a\": 2}\n```"), { ok: true, value: { a: 2 } });
  assert.equal(extractAgyJsonReply("Sure! ```json\n{\"a\": 2}\n```").ok, false);
  assert.equal(extractAgyJsonReply("[1, 2]").ok, false);
  assert.equal(extractAgyJsonReply("").ok, false);

  // Quota reset time parsing across compact, spaced, worded, and ISO formats.
  const baseNow = Date.UTC(2026, 11, 21, 12, 0, 0);
  assert.equal(
    parseAgyQuotaResetAt("Individual quota reached. Resets in 2h15m30s.", baseNow),
    baseNow + (2 * 3600 + 15 * 60 + 30) * 1000,
  );
  assert.equal(
    parseAgyQuotaResetAt("Resets in 1 day, 4 hours, 5 minutes", baseNow),
    baseNow + (86400 + 4 * 3600 + 5 * 60) * 1000,
  );
  assert.equal(
    parseAgyQuotaResetAt("Resets at 2026-12-22T05:00:00Z", baseNow),
    Date.UTC(2026, 11, 22, 5, 0, 0),
  );
  assert.equal(parseAgyQuotaResetAt("No reset hint here", baseNow), null);
  assert.equal(parseAgyQuotaResetAt("Resets in 0s", baseNow), null);

  // Generic -32603 RPC errors carrying HTTP 401 / token-expiry auth wording must stay authentication, not retryable.
  for (const authMsg of ["401 Unauthorized", "OAuth token has expired", "failed to authenticate"]) {
    const classified = classifyAgyRpcError({ code: -32603, message: authMsg, data: null }, "prompt", baseNow);
    assert.equal(classified.category, "provider");
    if (classified.category === "provider") {
      assert.equal(classified.kind, "authentication", `expected authentication for ${authMsg}`);
      assert.equal(classified.authFailureKind, "signed-out");
      assert.equal(classified.upfrontRejection, true);
    }
    const runnerErr = agyRpcFailure(new AppServerError(-32603, authMsg, null), "prompt");
    assert.ok(runnerErr instanceof ProviderFailure);
    assert.equal(runnerErr.kind, "authentication", `agyRpcFailure must classify ${authMsg} as authentication`);
  }

  // persona_review remains gated fail-closed for Gemini headless (D2).
  const personaParsed = PersonaWorkloadRequestSchema.safeParse({
    ...createHeadlessRequest(),
    accounting: { callId: "c1", runId: "r1", purpose: "persona_review", attempt: 1 },
    persona: {
      sourcePersonaId: "p1",
      sourceRevision: 1,
      name: "Reviewer",
      description: "",
      guidanceMarkdown: "Review",
      runner: "gemini",
      model: null,
    },
  });
  assert.equal(personaParsed.success, false);

});

test("headless credential posture, real HOME, private --gemini-dir, and stderr redaction", async () => {
  assert.deepEqual(repositoryCredentialKeys("gemini", "headless"), [
    "GEMINI_API_KEY",
    "AGY_ADC_AUTH",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_APPLICATION_CREDENTIALS",
  ]);

  const noLogin = {
    readClaudeLogin: async () => assert.fail("Claude login must not be read"),
    readCodexLogin: async () => assert.fail("Codex login must not be read"),
  };

  // OAuth default: no env keys required, unrelated secrets stripped.
  assert.deepEqual(
    await repositoryProviderEnvironment(
      "gemini",
      "",
      { transport: "headless" },
      {
        ...noLogin,
        env: {
          ANTHROPIC_API_KEY: "anth-secret",
          OPENAI_API_KEY: "openai-secret",
          GOOGLE_API_KEY: "sdk-only-secret",
          GOOGLE_GENAI_USE_VERTEXAI: "true",
          MISSION_TOKEN: "daemon-secret",
        },
      },
    ),
    {},
  );

  // API key & AGY_ADC_AUTH posture forwards only allowed keys and records retry memory.
  const memory = new ReviewCredentialMemory();
  const adcEnv = await repositoryProviderEnvironment(
    "gemini",
    "",
    { transport: "headless", credentials: memory },
    {
      ...noLogin,
      env: {
        GEMINI_API_KEY: "gem-headless-key-1234",
        AGY_ADC_AUTH: "1",
        GOOGLE_CLOUD_PROJECT: "demo-proj",
        GOOGLE_CLOUD_LOCATION: "us-central1",
        GOOGLE_APPLICATION_CREDENTIALS: "/tmp/fake-adc.json",
        GOOGLE_API_KEY: "sdk-only-must-drop",
        MISSION_TOKEN: "daemon-secret-must-drop",
      },
    },
  );
  assert.deepEqual(adcEnv, {
    GEMINI_API_KEY: "gem-headless-key-1234",
    AGY_ADC_AUTH: "1",
    GOOGLE_CLOUD_PROJECT: "demo-proj",
    GOOGLE_CLOUD_LOCATION: "us-central1",
    GOOGLE_APPLICATION_CREDENTIALS: "/tmp/fake-adc.json",
  });

  // local-ownership.ts keeps HOME & MISSION_AGY_GEMINI_DIR public while redacting credentials.
  const scrubbed = redactLaunchValues(
    "home=/Users/op dir=/tmp/agy-gemini-dir key=gem-headless-key-1234 adc=adc-secret-val",
    {
      HOME: "/Users/op",
      MISSION_AGY_GEMINI_DIR: "/tmp/agy-gemini-dir",
      GEMINI_API_KEY: "gem-headless-key-1234",
      AGY_ADC_AUTH: "adc-secret-val",
    },
  );
  assert.match(scrubbed, /home=\/Users\/op/);
  assert.match(scrubbed, /dir=\/tmp\/agy-gemini-dir/);
  assert.doesNotMatch(scrubbed, /gem-headless-key-1234|adc-secret-val/);
});

test("missing binary and outdated agy version fail closed with RepositoryCapabilityError", async (t) => {
  const fixture = createGitFixture(t);

  // Missing binary.
  await assert.rejects(
    runGeminiAgyRepositoryWorkload({
      request: createHeadlessRequest(),
      binary: "",
      cwd: home,
      env: {},
      mcp: { command: process.execPath, args: [], env: {} },
      signal: AbortSignal.timeout(5_000),
    }),
    (error: unknown) => error instanceof RepositoryCapabilityError && error.reason === "missing_binary",
  );

  // Outdated agy version (1.5.20 < AGY_MINIMUM_VERSION 1.5.28).
  setScenario({ versionOutput: "1.5.20" });
  const executor = createHeadlessExecutor(fixture);
  const events: PersonaWorkloadEvent[] = [];
  for await (const event of executor.dispatch(createHeadlessRequest(), AbortSignal.timeout(15_000))) {
    events.push(event);
  }
  const terminal = events.at(-1)!;
  assert.equal(terminal.type, "terminal");
  if (terminal.type === "terminal") {
    assert.equal(terminal.result.status, "failed");
    assert.equal(terminal.result.code, "capability_mismatch");
    assert.equal(terminal.result.capabilityReason, "unverified_build");
  }
});

test("ordinary headless review enforces D6 permission allowlist, default mode, real HOME, private --gemini-dir, and audit seal", async (t) => {
  const fixture = createGitFixture(t);
  let released = false;
  setScenario({
    startMode: "auto",
    currentModelId: "gemini-4-hydrogen-low",
    availableModels: ["gemini-4-hydrogen-low", "gemini-4-neon-high"],
    tier: { id: "g1-ultra-tier", name: "Google AI Ultra" },
    attemptUnauthorizedCalls: true,
    turns: ["ordinary"],
  });

  const executor = createHeadlessExecutor(fixture, {
    onRelease: () => {
      released = true;
    },
  });
  const req = createHeadlessRequest({
    execution: { provider: "gemini", model: "gemini-4-neon", effort: "high", transport: "headless" },
  });
  const events: PersonaWorkloadEvent[] = [];
  for await (const event of executor.dispatch(req, AbortSignal.timeout(20_000))) {
    events.push(event);
  }

  assert.equal(released, true, "lease must be released");
  const terminal = events.at(-1)!;
  assert.equal(terminal.type, "terminal");
  if (terminal.type !== "terminal") throw new Error("expected terminal");
  assert.equal(terminal.result.status, "completed", JSON.stringify(terminal.result));
  assert.equal(terminal.result.actualModel, "gemini-4-neon");
  assert.equal(terminal.result.billing, "quota-only");
  assert.deepEqual(terminal.result.usage, {
    input_tokens: 120,
    output_tokens: 40,
    reasoning_output_tokens: 15,
    cache_read_input_tokens: 20,
    cache_creation_input_tokens: 10,
  });

  const records = readRecords();
  const spawnRec = records.find((r) => r.event === "spawn")!;
  assert.ok(spawnRec, "spawn record must exist");
  assert.equal(spawnRec.home, process.env.HOME || homedir(), "headless must preserve real HOME for OAuth");
  const argv = spawnRec.argv as string[];
  assert.equal(argv[0], "acp");
  assert.equal(argv[1], "--disable-telemetry");
  assert.equal(argv[2], "--gemini-dir");
  assert.match(argv[3]!, /agy-gemini-dir$/);
  const envKeys = spawnRec.envKeys as string[];
  assert.equal(envKeys.includes("MISSION_AGY_GEMINI_DIR"), false, "private dir passes via CLI flag only");
  assert.equal(envKeys.includes("CODEX_HOME"), false);
  assert.equal(envKeys.includes("CLAUDE_CONFIG_DIR"), false);

  // Verify initialize advertised disabled client fs and terminal capabilities (D6).
  const initRpc = records.find((r) => r.event === "rpc" && r.method === "initialize");
  assert.ok(initRpc, "must record initialize RPC");
  assert.deepEqual(
    (initRpc.params as { clientCapabilities?: unknown }).clientCapabilities,
    { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    "initialize must disable client filesystem and terminal capabilities",
  );

  // Verify Turn 1 ACP prompt embedded the ordinary inspector_verdict output contract and exact JSON schema (D7).
  const firstPrompt = records.find((r) => r.event === "prompt" && r.turnIdx === 0);
  const firstPromptText = String(firstPrompt?.promptText ?? "");
  assert.match(firstPromptText, /OUTPUT CONTRACT \(STRICT JSON ONLY\):/);
  assert.ok(
    firstPromptText.includes('{ "result": { "kind": "inspector_verdict", "verdict": ... } }'),
    "ordinary ACP prompt must specify the inspector_verdict envelope",
  );
  assert.ok(
    firstPromptText.includes(JSON.stringify(providerJsonSchema(InspectorWorkloadProviderResultSchema))),
    "ordinary ACP prompt must embed the inspector_verdict JSON Schema",
  );

  // Verify non-default start mode triggered session/set_mode -> "default".
  const setMode = records.find((r) => r.event === "rpc" && r.method === "session/set_mode");
  assert.ok(setMode, "must enforce default mode when agy opens in auto");
  assert.equal((setMode.params as { modeId: string }).modeId, "default");

  // Verify session/set_model selected the offered base model and set thought_level.
  const setModel = records.find((r) => r.event === "rpc" && r.method === "session/set_model");
  assert.ok(setModel);
  assert.equal((setModel.params as { modelId: string }).modelId, "gemini-4-neon");
  const setThought = records.find((r) => r.event === "rpc" && r.method === "session/set_config_option");
  assert.ok(setThought);
  assert.deepEqual(setThought.params, { sessionId: "agy-session-0", configId: "thought_level", value: "high" });

  // Verify all 4 unauthorized permission asks were rejected (reject_once -> "deny").
  const unauth = records.filter((r) => r.event === "unauthorized_permission");
  assert.equal(unauth.length, 4);
  for (const item of unauth) {
    assert.equal(
      (item.answer as { outcome?: { optionId?: string } }).outcome?.optionId,
      "deny",
      `expected reject_once for ${String(item.toolCallId)}`,
    );
  }

  // Verify client fs/terminal RPC requests were refused with -32601.
  const refusedClient = records.filter((r) => r.event === "client_rpc_refused");
  assert.equal(refusedClient.length, 2);
  for (const item of refusedClient) {
    assert.equal((item.answer as { code?: number }).code, -32601);
  }

  // Verify repository MCP read succeeded and .env returned denied_path through real repository-mcp.
  const ordRead = records.find((r) => r.event === "ordinary_read");
  assert.equal(ordRead?.ok, true);
  const deniedEnv = records.find((r) => r.event === "denied_env_read");
  assert.equal(deniedEnv?.code, "denied_path");

  // Verify repository_query audit events were emitted and sealed cleanly.
  const queries = events.filter((e) => e.type === "repository_query");
  assert.ok(queries.length >= 2);
});

test("D5 account-default model fallback records actualModel and attributes spend accurately across billing modes", async (t) => {
  const fixture = createGitFixture(t);

  const cases: Array<{
    label: string;
    tier: { id?: string; name?: string } | null;
    loginStatusOutput?: string;
    expectedBilling: "quota-only" | "unknown" | "api";
    expectedCostKnown: number;
    expectedBasis: string;
  }> = [
    {
      label: "consumer g1-* tier -> quota-only (unpriced)",
      tier: { id: "g1-pro-tier", name: "Google AI Pro" },
      expectedBilling: "quota-only",
      expectedCostKnown: 0,
      expectedBasis: "unpriced",
    },
    {
      label: "unclassified tier -> unknown (fail-closed unpriced)",
      tier: { id: "custom-unclassified-tier", name: "Custom" },
      expectedBilling: "unknown",
      expectedCostKnown: 0,
      expectedBasis: "unpriced",
    },
    {
      label: "omitted tier + API key login status -> api (priced)",
      tier: null,
      loginStatusOutput: "Signed in via Gemini API key (GEMINI_API_KEY).",
      expectedBilling: "api",
      expectedCostKnown: 1,
      expectedBasis: "api-equivalent",
    },
    {
      label: "omitted tier + ADC login status -> api (priced)",
      tier: null,
      loginStatusOutput: "Signed in (Application Default Credentials (ADC), project: demo-vertex).",
      expectedBilling: "api",
      expectedCostKnown: 1,
      expectedBasis: "api-equivalent",
    },
  ];

  for (const tc of cases) {
    setScenario({
      currentModelId: "gemini-2.5-flash",
      availableModels: ["gemini-2.5-flash"],
      tier: tc.tier,
      ...(tc.loginStatusOutput ? { loginStatusOutput: tc.loginStatusOutput } : {}),
      turns: ["fenced_ordinary"],
    });

    const executor = createHeadlessExecutor(fixture);
    const req = createHeadlessRequest({
      workloadId: `wl-bill-${tc.expectedBilling}-${Math.random().toString(36).slice(2, 7)}`,
      execution: { provider: "gemini", model: "gemini-2.5-pro", effort: "high", transport: "headless" },
    });
    const events: PersonaWorkloadEvent[] = [];
    for await (const event of executor.dispatch(req, AbortSignal.timeout(20_000))) {
      events.push(event);
    }

    const terminal = events.at(-1)!;
    assert.equal(terminal.type, "terminal");
    if (terminal.type !== "terminal") throw new Error("expected terminal");
    assert.equal(terminal.result.status, "completed", `${tc.label}: ${JSON.stringify(terminal.result)}`);
    assert.equal(terminal.result.actualModel, "gemini-2.5-flash", `${tc.label}: must attribute account default`);
    assert.equal(terminal.result.billing, tc.expectedBilling, tc.label);

    // Must not call session/set_model when configured model is not offered.
    const setModel = readRecords().find((r) => r.event === "rpc" && r.method === "session/set_model");
    assert.equal(setModel, undefined, `${tc.label}: must skip set_model on fallback`);

    const runKey = `${req.workloadId}-ledger`;
    reportRepositorySpend(req.execution, { ...terminal.result, providerRunId: runKey }, req.workloadId);
    const row = openDb()
      .prepare(
        `SELECT agent, model_id, input, output, reasoning_output, cache_read, cache_write, cost_known, cost_basis, pricing_version, cost_usd
         FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`,
      )
      .get(runKey) as Record<string, unknown> | undefined;
    assert.ok(row, `${tc.label}: spend row must be recorded`);
    assert.equal(row.agent, "gemini");
    assert.equal(row.model_id, "gemini-2.5-flash", `${tc.label}: spend must record actualModel`);
    assert.equal(row.input, 120);
    assert.equal(row.output, 40);
    assert.equal(row.reasoning_output, 15);
    assert.equal(row.cache_read, 20);
    assert.equal(row.cache_write, 10);
    assert.equal(row.cost_known, tc.expectedCostKnown, tc.label);
    assert.equal(row.cost_basis, tc.expectedBasis, tc.label);
    if (tc.expectedBilling === "api") {
      assert.equal(row.pricing_version, GEMINI_PRICE_VERSION);
      assert.ok(Number(row.cost_usd) > 0);
    } else {
      assert.equal(row.cost_usd, 0);
      assert.equal(row.pricing_version, "");
    }
  }
});

test("D7 bounded in-session repair turn recovers on turn 2 with tools denied, and fails spent as invalid_verdict when turn 2 fails", async (t) => {
  const fixture = createGitFixture(t);

  // 1. Turn 1 invalid schema -> Turn 2 repair succeeds (attempting tool during repair is denied), usage summed.
  setScenario({
    turns: ["invalid_schema", "ordinary"],
    attemptToolDuringRepair: true,
    tier: { id: "g1-ultra-tier" },
  });
  const executor1 = createHeadlessExecutor(fixture);
  const events1: PersonaWorkloadEvent[] = [];
  for await (const event of executor1.dispatch(createHeadlessRequest(), AbortSignal.timeout(20_000))) {
    events1.push(event);
  }
  const term1 = events1.at(-1)!;
  assert.equal(term1.type, "terminal");
  if (term1.type !== "terminal") throw new Error("expected terminal");
  assert.equal(term1.result.status, "completed", JSON.stringify(term1.result));
  assert.deepEqual(term1.result.usage, {
    input_tokens: 180,
    output_tokens: 65,
    reasoning_output_tokens: 20,
    cache_read_input_tokens: 30,
    cache_creation_input_tokens: 15,
  });
  const recs1 = readRecords();
  const prompts1 = recs1.filter((r) => r.event === "prompt");
  assert.equal(prompts1.length, 2, "must run exactly 2 turns");
  const repairPromptText = String(prompts1[1]?.promptText ?? "");
  assert.match(repairPromptText, /did not match the required JSON output schema/i);
  assert.match(repairPromptText, /result\.verdict\.summary \(invalid_type\)/);
  assert.match(repairPromptText, /Do not call any tools\./);
  assert.match(repairPromptText, /Return ONLY one corrected raw JSON object/);
  assert.equal(repairPromptText.includes("alpha\nbeta\ngamma"), false, "repair prompt must not echo repository file bodies");
  assert.equal(
    recs1.find((r) => r.event === "repair_tool_attempt")?.denied,
    true,
    "all tool calls must be denied during repair turn",
  );

  // 2. Turn 1 and Turn 2 both invalid -> stops at 2 turns, records persona_returned (spent), fails invalid_verdict.
  setScenario({
    turns: ["invalid_prose", "invalid_schema"],
    tier: { id: "g1-ultra-tier" },
  });
  const executor2 = createHeadlessExecutor(fixture);
  const events2: PersonaWorkloadEvent[] = [];
  for await (const event of executor2.dispatch(createHeadlessRequest(), AbortSignal.timeout(20_000))) {
    events2.push(event);
  }
  assert.ok(events2.some((e) => e.type === "persona_returned"), "invalid final reply must still count as returned");
  const term2 = events2.at(-1)!;
  assert.equal(term2.type, "terminal");
  if (term2.type !== "terminal") throw new Error("expected terminal");
  assert.equal(term2.result.status, "failed");
  assert.equal(term2.result.code, "invalid_verdict");
  assert.deepEqual(term2.result.usage, {
    input_tokens: 180,
    output_tokens: 65,
    reasoning_output_tokens: 20,
    cache_read_input_tokens: 30,
    cache_creation_input_tokens: 15,
  });
  assert.equal(readRecords().filter((r) => r.event === "prompt").length, 2, "must not exceed 1 repair turn");

  // 3. Exact repair deadline boundary (`deadline - now() > repairMinRemainingMs`) via injectable clock:
  //    immediately above (15_001ms) runs Turn 2; at (15_000ms) and below (14_999ms) skip repair.
  const repairFloor = 15_000;
  for (const [label, remainingMs, expectRepair] of [
    ["immediately above boundary (15001ms)", repairFloor + 1, true],
    ["exactly at boundary (15000ms)", repairFloor, false],
    ["immediately below boundary (14999ms)", repairFloor - 1, false],
  ] as const) {
    setScenario({ turns: ["invalid_prose", "ordinary"] });
    const req = createHeadlessRequest({
      workloadId: `wl-repair-boundary-${remainingMs}`,
      deadline: Date.now() + 60_000,
    });
    const fixedNow = req.deadline - remainingMs;
    const boundaryExec = createHeadlessExecutor(fixture, {
      deps: { repairMinRemainingMs: repairFloor, now: () => fixedNow },
    });
    const boundaryEvents: PersonaWorkloadEvent[] = [];
    for await (const event of boundaryExec.dispatch(req, AbortSignal.timeout(20_000))) {
      boundaryEvents.push(event);
    }
    const boundaryTerm = boundaryEvents.at(-1)!;
    assert.equal(boundaryTerm.type, "terminal", label);
    if (boundaryTerm.type !== "terminal") throw new Error("expected terminal");
    if (expectRepair) {
      assert.equal(boundaryTerm.result.status, "completed", label);
      assert.equal(readRecords().filter((r) => r.event === "prompt").length, 2, label);
    } else {
      assert.equal(boundaryTerm.result.status, "failed", label);
      assert.equal(boundaryTerm.result.code, "invalid_verdict", label);
      assert.equal(readRecords().filter((r) => r.event === "prompt").length, 1, label);
    }
  }
});

test("Gemini headless skips in-session repair for an invalid Inspector unit carrying a finding", async t => {
  const fixture = createGitFixture(t);
  setScenario({ turns: ["invalid_with_finding", "ordinary"] });
  const request = createHeadlessRequest({
    inspectorUnit: { capability: INSPECTOR_UNIT_CAPABILITY, operation: "3".repeat(64),
      unitId: "1".repeat(64), generation: 1, role: "single" },
  });
  // Leave ample repair time so the obligation is the only reason to skip turn two.
  const executor = createHeadlessExecutor(fixture, { deps: { now: () => request.deadline - 30_000 } });
  const events: PersonaWorkloadEvent[] = [];
  for await (const event of executor.dispatch(request, AbortSignal.timeout(20_000))) events.push(event);
  assert.equal(readRecords().filter(r => r.event === "prompt").length, 1);
  assert.equal(events.filter(e => e.type === "persona_returned").length, 1);
  const terminal = events.at(-1)!;
  assert.equal(terminal.type, "terminal");
  assert.equal(terminal.result.status, "failed");
  assert.equal(terminal.result.code, "invalid_verdict");
  assert.equal(terminal.result.unverifiedObligations, true);
});

test("D8 failed-turn spend accounting propagates canonical 5-field usage, actualModel, and billing after completed Turn 1", async (t) => {
  const fixture = createGitFixture(t);

  const failureModes: Array<{
    name: string;
    turn2: string;
    tier: { id?: string } | null;
    loginStatusOutput?: string;
    expectedBilling: "api" | "quota-only" | "unknown";
    expectedFailure?: "token_exhausted";
    expectedUsage: Record<string, number>;
    abortOnTurn2?: boolean;
  }> = [
    {
      name: "turn 2 quota refusal on api billing preserves turn 1 usage and prices USD",
      turn2: "quota_refusal",
      tier: null,
      loginStatusOutput: "Signed in via Gemini API key (GEMINI_API_KEY).",
      expectedBilling: "api",
      expectedFailure: "token_exhausted",
      expectedUsage: {
        input_tokens: 120,
        output_tokens: 40,
        reasoning_output_tokens: 15,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 10,
      },
    },
    {
      name: "turn 2 max_tokens on quota-only billing sums turn 1 + turn 2 usage and stays unpriced",
      turn2: "max_tokens",
      tier: { id: "g1-ultra-tier" },
      expectedBilling: "quota-only",
      expectedFailure: "token_exhausted",
      expectedUsage: {
        input_tokens: 180,
        output_tokens: 65,
        reasoning_output_tokens: 20,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 15,
      },
    },
    {
      name: "turn 2 mid-turn abort on unknown billing preserves turn 1 usage and fails closed unpriced",
      turn2: "hang_cancel",
      tier: { id: "unclassified-tier" },
      expectedBilling: "unknown",
      expectedUsage: {
        input_tokens: 120,
        output_tokens: 40,
        reasoning_output_tokens: 15,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 10,
      },
      abortOnTurn2: true,
    },
    {
      name: "turn 2 mid-turn abort on metered api billing preserves turn 1 usage and downgrades billing to unknown/unpriced",
      turn2: "hang_cancel",
      tier: null,
      loginStatusOutput: "Signed in via Gemini API key (GEMINI_API_KEY).",
      expectedBilling: "unknown",
      expectedUsage: {
        input_tokens: 120,
        output_tokens: 40,
        reasoning_output_tokens: 15,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 10,
      },
      abortOnTurn2: true,
    },
  ];

  for (const mode of failureModes) {
    setScenario({
      currentModelId: "gemini-2.5-flash",
      availableModels: ["gemini-2.5-flash"],
      tier: mode.tier,
      ...(mode.loginStatusOutput ? { loginStatusOutput: mode.loginStatusOutput } : {}),
      turns: ["invalid_prose", mode.turn2],
      quotaText: "⚠ Individual quota reached. Please upgrade your subscription. Resets in 1h 30m.",
    });

    const executor = createHeadlessExecutor(fixture);
    const req = createHeadlessRequest({
      workloadId: `wl-fail-spend-${mode.expectedBilling}-${Math.random().toString(36).slice(2, 6)}`,
      execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "headless" },
    });
    const controller = new AbortController();
    let abortTimer: ReturnType<typeof setInterval> | undefined;
    if (mode.abortOnTurn2) {
      abortTimer = setInterval(() => {
        if (readRecords().some((r) => r.event === "prompt" && r.turnIdx === 1)) {
          clearInterval(abortTimer);
          controller.abort();
        }
      }, 25);
    }

    const events: PersonaWorkloadEvent[] = [];
    try {
      for await (const event of executor.dispatch(req, controller.signal)) {
        events.push(event);
      }
    } finally {
      if (abortTimer) clearInterval(abortTimer);
    }

    const terminal = events.at(-1)!;
    assert.equal(terminal.type, "terminal");
    if (terminal.type !== "terminal") throw new Error("expected terminal");
    assert.equal(terminal.result.status, "failed", mode.name);
    if (mode.expectedFailure) {
      assert.equal(terminal.result.providerFailure, mode.expectedFailure, mode.name);
    }
    if (mode.turn2 === "quota_refusal") {
      assert.ok(typeof terminal.result.resetAt === "number" && terminal.result.resetAt > Date.now(), mode.name);
    }
    if (mode.turn2 === "max_tokens") {
      assert.equal(isContextExhaustion(terminal.result.diagnostic ?? ""), true, mode.name);
    }
    assert.equal(terminal.result.actualModel, "gemini-2.5-flash", mode.name);
    assert.equal(terminal.result.billing, mode.expectedBilling, mode.name);
    assert.deepEqual(terminal.result.usage, mode.expectedUsage, mode.name);

    reportRepositorySpend(req.execution, terminal.result, req.workloadId);
    const row = openDb()
      .prepare(
        `SELECT model_id, input, output, reasoning_output, cache_read, cache_write, cost_known, cost_basis, cost_usd
         FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`,
      )
      .get(req.workloadId) as Record<string, unknown> | undefined;
    assert.ok(row, `${mode.name}: failed-turn spend must be recorded`);
    assert.equal(row.model_id, "gemini-2.5-flash");
    assert.equal(row.input, mode.expectedUsage.input_tokens);
    assert.equal(row.output, mode.expectedUsage.output_tokens);
    assert.equal(row.reasoning_output, mode.expectedUsage.reasoning_output_tokens);
    assert.equal(row.cache_read, mode.expectedUsage.cache_read_input_tokens);
    assert.equal(row.cache_write, mode.expectedUsage.cache_creation_input_tokens);
    if (mode.expectedBilling === "api") {
      assert.equal(row.cost_known, 1);
      assert.equal(row.cost_basis, "api-equivalent");
      assert.ok(Number(row.cost_usd) > 0);
    } else {
      assert.equal(row.cost_known, 0);
      assert.equal(row.cost_basis, "unpriced");
      assert.equal(row.cost_usd, 0);
    }
  }
});

test("non-blocking headless re-auth recovery cycle across signed-out, interactive-prompt, and unsupported-account", async (t) => {
  const fixture = createGitFixture(t);
  const mkExecution = {
    runner: { id: "gemini" as const, source: "config" as const, unknown: null },
    model: { id: "gemini-4-hydrogen", source: "config" as const, unsupported: null },
    effort: undefined,
  };
  const capOpts = {
    execution: mkExecution,
    transport: "headless" as const,
    active: true,
    offeredAgyModelIds: ["gemini-4-hydrogen"],
    locateAgy: async () => ({ path: scriptedAgyBin }),
    checkAgyVersion: async () => "1.6.1",
  };

  // 1. Initial readiness before any run: ready + unverified + non-blocking.
  const initial = await resolveLocalInspectorCapability(capOpts);
  assert.equal(initial.status, "ready");
  assert.equal(initial.authState, "unverified");
  assert.equal(initial.blocksExecution, false);

  // 2. Signed-out (-32000) latches advisory auth failure (`blocksExecution: false`).
  setScenario({
    sessionNewError: { code: -32000, message: "Authentication required" },
  });
  const executor = createHeadlessExecutor(fixture);
  const failEvents: PersonaWorkloadEvent[] = [];
  for await (const event of executor.dispatch(createHeadlessRequest(), AbortSignal.timeout(15_000))) {
    failEvents.push(event);
  }
  const failTerm = failEvents.at(-1)!;
  assert.equal(failTerm.type, "terminal");
  if (failTerm.type === "terminal") {
    assert.equal(failTerm.result.status, "failed");
    assert.equal(failTerm.result.code, "provider_authentication_required");
    assert.equal(failTerm.result.providerFailure, "authentication");
  }

  const latched = await resolveLocalInspectorCapability(capOpts);
  assert.equal(latched.status, "unavailable");
  assert.equal(latched.authState, "missing");
  assert.equal(latched.blocksExecution, false, "advisory headless auth latch must never block retry");
  assert.match(latched.message ?? "", /agy acp --login/);

  // 3. Operator signs in and retries -> workflow invokes agy acp -> succeeding run clears latch to verified!
  setScenario({
    currentModelId: "gemini-4-hydrogen-low",
    availableModels: ["gemini-4-hydrogen-low"],
    turns: ["ordinary"],
  });
  const okEvents: PersonaWorkloadEvent[] = [];
  for await (const event of executor.dispatch(createHeadlessRequest(), AbortSignal.timeout(15_000))) {
    okEvents.push(event);
  }
  const okTerm = okEvents.at(-1)!;
  assert.equal(okTerm.type, "terminal");
  if (okTerm.type === "terminal") {
    assert.equal(okTerm.result.status, "completed");
  }

  const verified = await resolveLocalInspectorCapability(capOpts);
  assert.equal(verified.status, "ready");
  assert.equal(verified.authState, "verified");
  assert.equal(verified.blocksExecution, false);

  // 4. Interactive login prompt on stdout before initialize latches interactive-prompt remedy.
  setScenario({ interactivePrompt: true });
  const promptEvents: PersonaWorkloadEvent[] = [];
  for await (const event of executor.dispatch(createHeadlessRequest(), AbortSignal.timeout(15_000))) {
    promptEvents.push(event);
  }
  const promptTerm = promptEvents.at(-1)!;
  assert.equal(promptTerm.type, "terminal");
  if (promptTerm.type === "terminal") {
    assert.equal(promptTerm.result.status, "failed");
    assert.equal(promptTerm.result.providerFailure, "authentication");
  }
  const interactiveCap = await resolveLocalInspectorCapability(capOpts);
  assert.equal(interactiveCap.status, "unavailable");
  assert.equal(interactiveCap.authState, "missing");
  assert.equal(interactiveCap.blocksExecution, false);
  assert.match(interactiveCap.message ?? "", /interactive login/);

  // 5. Unsupported account (-32000 personal account refusal) latches unsupported-account remedy.
  setScenario({
    sessionNewError: {
      code: -32000,
      message: "This client is no longer supported for Gemini Code Assist for individuals",
    },
  });
  const unsupEvents: PersonaWorkloadEvent[] = [];
  for await (const event of executor.dispatch(createHeadlessRequest(), AbortSignal.timeout(15_000))) {
    unsupEvents.push(event);
  }
  const unsupTerm = unsupEvents.at(-1)!;
  assert.equal(unsupTerm.type, "terminal");
  if (unsupTerm.type === "terminal") {
    assert.equal(unsupTerm.result.status, "failed");
    assert.equal(unsupTerm.result.providerFailure, "authentication");
  }
  const unsupCap = await resolveLocalInspectorCapability(capOpts);
  assert.equal(unsupCap.status, "unavailable");
  assert.equal(unsupCap.authState, "missing");
  assert.equal(unsupCap.blocksExecution, false);
  assert.match(unsupCap.message ?? "", /stopped serving personal accounts/);
});

test("mid-turn abort sends session/cancel, cleans up child process tree, and bundled provider.mjs runs headless end-to-end", async (t) => {
  const fixture = createGitFixture(t);

  // 1. Mid-turn abort sends session/cancel and terminates orphaned child in process group.
  let released = false;
  setScenario({
    turns: ["hang_cancel"],
    spawnOrphanChildOnHang: true,
  });
  const executor = createHeadlessExecutor(fixture, {
    onRelease: () => {
      released = true;
    },
  });
  const controller = new AbortController();
  const waitForOrphan = setInterval(() => {
    if (readRecords().some((r) => r.event === "orphan_spawned")) {
      clearInterval(waitForOrphan);
      controller.abort();
    }
  }, 25);
  const abortEvents: PersonaWorkloadEvent[] = [];
  try {
    for await (const event of executor.dispatch(createHeadlessRequest(), controller.signal)) {
      abortEvents.push(event);
    }
  } finally {
    clearInterval(waitForOrphan);
  }
  assert.equal(released, true, "lease must be released after abort");
  const abortTerm = abortEvents.at(-1)!;
  assert.equal(abortTerm.type, "terminal");
  if (abortTerm.type === "terminal") {
    assert.equal(abortTerm.result.status, "failed");
    assert.equal(abortTerm.result.code, "cancelled");
  }
  const recs = readRecords();
  assert.ok(recs.some((r) => r.event === "cancelled_notification"), "must send session/cancel on mid-turn abort");
  const orphanPid = recs.find((r) => r.event === "orphan_spawned")?.pid as number | undefined;
  assert.ok(orphanPid, "orphan child must have spawned");
  let orphanAlive = true;
  for (let i = 0; i < 30; i++) {
    try {
      process.kill(orphanPid, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      orphanAlive = false;
      break;
    }
  }
  assert.equal(orphanAlive, false, "process-group teardown must terminate lingering descendants");

  // 2. End-to-end roundtrip through the bundled `dist/repository-mcp/provider.mjs` worker + LocalRepositoryWorkloadOwnership.
  {
    setScenario({
      currentModelId: "gemini-4-hydrogen-low",
      availableModels: ["gemini-4-hydrogen-low"],
      tier: { id: "g1-ultra-tier" },
      turns: ["ordinary"],
    });
    const repoDir = fixture.repo;
    const store = seed("bundled-headless", repoDir);
    const bundledSubmissionId = "submission-bundled-headless";
    const bundledRunId = "run-bundled-headless";
    const bundledAttempt = store.insertAttempt({
      id: "attempt-bundled-headless",
      submissionId: bundledSubmissionId,
      nodeId: "inspect",
      attempt: 1,
      state: "running",
      persona: null,
      inputFingerprint: "fp",
      now: Date.now(),
    });
    const ownership = new LocalRepositoryWorkloadOwnership(store, () => true);
    const localExec = new LocalPersonaWorkloadExecutor({
      materializer: {
        materialize: async (identity) => ({
          identity,
          descriptor: fixture.descriptor,
          objectDirectory: fixture.objectDirectory,
          release: async () => {},
        }),
      },
      repositoryMcpBundle: realMcpBundle,
      nodeBinary: process.execPath,
      gitBinary: DEFAULT_GIT_BINARY,
      providerBinary: async () => scriptedAgyBin,
      providerEnvironment: async () => ({}),
      providers: {
        gemini: (launch) =>
          ownership.runProvider(
            launch,
            { command: process.execPath, env: {} },
            realProviderBundle,
          ),
      },
    });
    const req = createHeadlessRequest({
      workloadId: "wl-bundled-headless",
      attemptId: bundledAttempt.id,
      submissionId: bundledSubmissionId,
      accounting: {
        callId: "wl-bundled-headless",
        runId: bundledRunId,
        purpose: "inspector_review",
        attempt: 1,
      },
    });
    // Register LLM call + local owner row so `ownership.runProvider` authorization check succeeds.
    store.insertLlmCall({
      id: req.workloadId,
      runId: bundledRunId,
      submissionId: bundledSubmissionId,
      nodeAttemptId: bundledAttempt.id,
      purpose: "inspector_review",
      runner: "gemini",
      model: "gemini-4-hydrogen-low",
      attempt: 1,
      state: "running",
      startedAt: Date.now(),
      finishedAt: null,
      durationMs: null,
      inputBytes: 100,
      outputBytes: 0,
      costUsd: null,
      errorCode: null,
    });
    store.startRepositoryWorkload(req, true);
    openDb()
      .prepare(`UPDATE workflow_repository_local_owners SET lease_id = 'lease-1', lease_nonce = 'nonce-1' WHERE workload_id = ?`)
      .run(req.workloadId);
    const events: PersonaWorkloadEvent[] = [];
    try {
      for await (const event of localExec.dispatch(req, AbortSignal.timeout(20_000))) {
        events.push(event);
      }
    } finally {
      openDb()
        .prepare(`UPDATE workflow_repository_local_owners SET lease_deleted = 1, lease_cleanup_claimed = 1 WHERE workload_id = ?`)
        .run(req.workloadId);
    }
    const term = events.at(-1)!;
    assert.equal(term.type, "terminal");
    if (term.type === "terminal") {
      assert.equal(term.result.status, "completed", JSON.stringify(term.result));
      assert.equal(term.result.actualModel, "gemini-4-hydrogen");
      assert.equal(term.result.billing, "quota-only");
    }
  }
});

test("large serial Local Inspector on Gemini headless satisfies all repository obligations and replays checkpoints on restart", async (t) => {
  {
    setLlmConfig({ geminiTransport: "headless" });
    setInspectorConfig({ enabled: true, localReview: true, runner: "gemini", model: "gemini-4-hydrogen-low" });
    const priorAgyBin = process.env.MISSION_AGY_BIN;
    process.env.MISSION_AGY_BIN = scriptedAgyBin;
    t.after(() => {
      if (priorAgyBin === undefined) delete process.env.MISSION_AGY_BIN;
      else process.env.MISSION_AGY_BIN = priorAgyBin;
    });

    const repo = tempDir("mission-gemini-agy-serial-");
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const git = (...args: string[]) =>
      execFileSync(DEFAULT_GIT_BINARY, ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
        encoding: "utf8",
      }).trim();
    git("init", "-q");
    writeFileSync(join(repo, "removed.ts"), "export const gone = 1;\n");
    writeFileSync(
      join(repo, "library.ts"),
      "export function legacyHelper() { return 1; }\n" + "// old line padding for multi-unit split\n".repeat(400),
    );
    writeFileSync(join(repo, "consumer.ts"), "export const ok = true;\n");
    git("add", ".");
    const base = git("commit-tree", git("write-tree"), "-m", "base");

    rmSync(join(repo, "removed.ts"));
    writeFileSync(join(repo, "empty.txt"), "");
    writeFileSync(
      join(repo, "library.ts"),
      "export function replacement() { return 2; }\n" + "// new line padding for multi-unit split\n".repeat(400),
    );
    writeFileSync(
      join(repo, "added.ts"),
      "export const added = 1;\n" + "// added file padding for multi-unit split\n".repeat(400),
    );
    git("add", "-A");
    const tree = git("write-tree");
    const head = git("commit-tree", tree, "-p", base, "-m", "submission");
    git("update-ref", "HEAD", head);
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    const id = "agy-serial-obligations";
    const store = seed(id, repo);
    const submissionId = `submission-${id}`;
    const runId = `run-${id}`;
    await capture(store, submissionId, { repo, base, head, tree }, true, true);

    const attemptId = store.insertAttempt({
      id: `attempt-${id}`,
      submissionId,
      nodeId: "inspect",
      attempt: 1,
      state: "running",
      persona: null,
      inputFingerprint: "fp",
      now: Date.now(),
    }).id;
    const comparison = { head, mergeBase: base, baseRef: "refs/remotes/origin/main", baseTip: base, empty: false, error: null };
    openDb().prepare(`UPDATE workflow_runs SET status = 'running' WHERE id = ?`).run(runId);
    openDb().prepare(`UPDATE workflow_node_attempts SET check_run_slot = 'inspector' WHERE id = ?`).run(attemptId);
    openDb().prepare(`UPDATE workflow_submissions SET local_inspector_comparison_json = ? WHERE id = ?`).run(JSON.stringify(comparison), submissionId);

    setScenario({
      currentModelId: "gemini-4-hydrogen-low",
      availableModels: ["gemini-4-hydrogen-low"],
      tier: { id: "g1-ultra-tier" },
      turns: ["serial"],
    });

    const executor = new LocalPersonaWorkloadExecutor({
      materializer: WorkflowRepositoryArtifactService.forRoot(store),
      repositoryMcpBundle: realMcpBundle,
      nodeBinary: process.execPath,
      gitBinary: DEFAULT_GIT_BINARY,
      providerBinary: async () => scriptedAgyBin,
      providerEnvironment: async () => ({}),
      providers: {
        gemini: (launch) => runGeminiAgyRepositoryWorkload(launch),
      },
    });
    const review = new RepositoryReview(store, executor, () => ({
      ...DEFAULT_WORKFLOW_POLICY,
      checksEnabled: true,
      repoAllowlist: [repo],
    }));

    const sub = store.getSubmission(submissionId)!;
    const runSerial = () =>
      runSerialInspector(
        {
          automatic: true,
          context: 0,
          capacity: { window: 90_000 },
          store,
          review,
          schedule: async (fn) => fn(),
          resolve: async () => ({
            runner: { id: "gemini", source: "config", unknown: null },
            model: { id: "gemini-4-hydrogen-low", source: "config", unsupported: null },
            effort: "low",
          }),
          signal: AbortSignal.timeout(60_000),
          authorized: () => true,
          runId,
          nodeId: "inspect",
          attemptId,
          submissionId,
          repoRoot: repo,
          round: sub.round,
          segment: sub.segment,
        },
        {
          goal: "Review the submitted change",
          previous: [],
          comparison,
          publicationTree: tree,
          timeoutMs: 60_000,
          threshold: "major",
        },
      );

    const result = await runSerial();
    assert.equal(result.kind, "accepted", JSON.stringify(result));

    const records = readRecords();
    const spawns = records.filter((r) => r.event === "spawn");
    assert.ok(spawns.length >= 3, `expected multi-unit + synthesis, got ${spawns.length}`);

    // Verify every Turn 1 serial ACP prompt (leaf units and synthesis unit) embedded the inspector_unit_v1
    // output contract and exact JSON schema.
    const unitSchemaJson = JSON.stringify(providerJsonSchema(InspectorUnitProviderResultSchema));
    const initialPrompts = records
      .filter((r) => r.event === "prompt" && r.turnIdx === 0)
      .sort((a, b) => Number(a.launchIndex) - Number(b.launchIndex));
    assert.equal(initialPrompts.length, spawns.length, "every serial launch must record its initial ACP prompt");
    for (const promptRec of initialPrompts) {
      const text = String(promptRec.promptText ?? "");
      assert.match(text, /OUTPUT CONTRACT \(STRICT JSON ONLY\):/);
      assert.ok(
        text.includes('{ "result": { "kind": "inspector_unit_v1", "verdict": ... } }'),
        "serial ACP prompt must specify the inspector_unit_v1 envelope",
      );
      assert.ok(text.includes(unitSchemaJson), "serial ACP prompt must embed the inspector_unit_v1 JSON Schema");
    }
    const synthesisPromptText = String(initialPrompts.at(-1)?.promptText ?? "");
    assert.ok(
      synthesisPromptText.includes('"role":"integration"') || synthesisPromptText.includes('"role":"group"'),
      "final serial ACP prompt must be the synthesis unit",
    );

    const perms = records.filter((r) => r.event === "permission_result");
    assert.ok(perms.some((p) => p.toolName === "glob"), "must exercise glob for empty worktree file");
    assert.ok(perms.some((p) => p.toolName === "search"), "must exercise untruncated search");
    assert.ok(
      perms.some((p) => String(p.callId).startsWith("ser-base-")),
      "must exercise base-layer oldRanges read in synthesis",
    );
    // Verify verifyAbsence and base-layer oldRanges audits landed in workflow_repository_queries.
    const auditRows = openDb()
      .prepare(`SELECT audit_json FROM workflow_repository_queries`)
      .all() as Array<{ audit_json: string }>;
    assert.ok(
      auditRows.some((r) => r.audit_json.includes('"absentWorktreePath":"removed.ts"')),
      "must record verified absence audit for removed.ts",
    );
    assert.ok(
      auditRows.some((r) => r.audit_json.includes('"readLayer":"base"')),
      "must record base-layer oldRanges audit",
    );

    // Every unit reply must fit within INSPECTOR_UNIT_REPLY_BYTES.
    const unitReceipts = openDb()
      .prepare(`SELECT receipt_json FROM workflow_inspector_units WHERE attempt_id = ? AND receipt_json IS NOT NULL`)
      .all(attemptId) as Array<{ receipt_json: string }>;
    assert.ok(unitReceipts.length >= 3);
    for (const row of unitReceipts) {
      const parsed = JSON.parse(row.receipt_json) as { reply?: unknown };
      if (parsed.reply) {
        assert.ok(Buffer.byteLength(JSON.stringify(parsed.reply)) <= INSPECTOR_UNIT_REPLY_BYTES);
      }
    }

    // Restart checkpoint replay: a second runSerialInspector reuses persisted unit receipts with 0 new agy spawns!
    const spawnsBeforeReplay = spawns.length;
    const replayResult = await runSerial();
    assert.equal(replayResult.kind, "accepted");
    const spawnsAfterReplay = readRecords().filter((r) => r.event === "spawn").length;
    assert.equal(spawnsAfterReplay, spawnsBeforeReplay, "restart replay must reuse checkpointed unit receipts");
  }
});

test("serial automatic recovery on Gemini headless: max_tokens split, invalid_verdict correct, 503 transportWake, and quota hold", async (t) => {
  {
    setLlmConfig({ geminiTransport: "headless" });
    setInspectorConfig({ enabled: true, localReview: true, runner: "gemini", model: "gemini-4-hydrogen-low" });
    const priorAgyBin = process.env.MISSION_AGY_BIN;
    process.env.MISSION_AGY_BIN = scriptedAgyBin;
    t.after(() => {
      if (priorAgyBin === undefined) delete process.env.MISSION_AGY_BIN;
      else process.env.MISSION_AGY_BIN = priorAgyBin;
    });

    const runScenario = async (mode: "max_tokens_split" | "invalid_verdict_correct" | "transient_503" | "quota_hold") => {
      const repo = tempDir(`mission-gemini-agy-rec-${mode}-`);
      t.after(() => rmSync(repo, { recursive: true, force: true }));
      const git = (...args: string[]) =>
        execFileSync(DEFAULT_GIT_BINARY, ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
          encoding: "utf8",
        }).trim();
      git("init", "-q");
      writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
      writeFileSync(join(repo, "b.ts"), "export const b = 1;\n");
      git("add", ".");
      const base = git("commit-tree", git("write-tree"), "-m", "base");
      writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
      writeFileSync(join(repo, "b.ts"), "export const b = 2;\n");
      git("add", ".");
      const tree = git("write-tree");
      const head = git("commit-tree", tree, "-p", base, "-m", "submission");
      git("update-ref", "HEAD", head);
      git("update-ref", "refs/remotes/origin/main", base);
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

      const id = `agy-rec-${mode}`;
      const store = seed(id, repo);
      const submissionId = `submission-${id}`;
      const runId = `run-${id}`;
      await capture(store, submissionId, { repo, base, head, tree }, true, true);
      const attemptId = store.insertAttempt({
        id: `attempt-${id}`,
        submissionId,
        nodeId: "inspect",
        attempt: 1,
        state: "running",
        persona: null,
        inputFingerprint: "fp",
        now: Date.now(),
      }).id;
      const comparison = { head, mergeBase: base, baseRef: "refs/remotes/origin/main", baseTip: base, empty: false, error: null };
      openDb().prepare(`UPDATE workflow_runs SET status = 'running' WHERE id = ?`).run(runId);
      openDb().prepare(`UPDATE workflow_node_attempts SET check_run_slot = 'inspector' WHERE id = ?`).run(attemptId);
      openDb().prepare(`UPDATE workflow_submissions SET local_inspector_comparison_json = ? WHERE id = ?`).run(JSON.stringify(comparison), submissionId);

      if (mode === "max_tokens_split") {
        setScenario({
          turns: ["serial"],
          launches: [{ turns: ["max_tokens"] }],
        });
      } else if (mode === "invalid_verdict_correct") {
        setScenario({
          turns: ["serial"],
          launches: [{ turns: ["invalid_prose", "invalid_schema"] }],
        });
      } else if (mode === "transient_503") {
        setScenario({
          turns: ["serial"],
          launches: [{ promptErrors: [{ code: 503, message: "Model is overloaded. Retry-After: 5s" }] }],
        });
      } else {
        setScenario({
          turns: ["serial"],
          launches: [{
            turns: ["quota_refusal"],
            quotaText: "⚠ Individual quota reached. Please upgrade your subscription. Resets in 3h 10m.",
          }],
        });
      }

      const executor = new LocalPersonaWorkloadExecutor({
        materializer: WorkflowRepositoryArtifactService.forRoot(store),
        repositoryMcpBundle: realMcpBundle,
        nodeBinary: process.execPath,
        gitBinary: DEFAULT_GIT_BINARY,
        providerBinary: async () => scriptedAgyBin,
        providerEnvironment: async () => ({}),
        providers: {
          gemini: (launch) => runGeminiAgyRepositoryWorkload(launch),
        },
      });
      const review = new RepositoryReview(store, executor, () => ({
        ...DEFAULT_WORKFLOW_POLICY,
        checksEnabled: true,
        repoAllowlist: [repo],
      }));
      const sub = store.getSubmission(submissionId)!;
      const result = await runSerialInspector(
        {
          automatic: true,
          context: 0,
          store,
          review,
          schedule: async (fn) => fn(),
          resolve: async () => ({
            runner: { id: "gemini", source: "config", unknown: null },
            model: { id: "gemini-4-hydrogen-low", source: "config", unsupported: null },
            effort: "low",
          }),
          signal: AbortSignal.timeout(120_000),
          authorized: () => true,
          runId,
          nodeId: "inspect",
          attemptId,
          submissionId,
          repoRoot: repo,
          round: sub.round,
          segment: sub.segment,
        },
        {
          goal: "Review change",
          previous: [],
          comparison,
          publicationTree: tree,
          timeoutMs: 120_000,
          threshold: "major",
        },
      );
      const spawns = readRecords().filter((r) => r.event === "spawn").length;
      return { result, spawns };
    };

    const split = await runScenario("max_tokens_split");
    assert.equal(split.result.kind, "accepted", JSON.stringify(split.result));
    assert.ok(split.spawns >= 3, `max_tokens split should launch split children + synthesis, got ${split.spawns}`);

    const corrected = await runScenario("invalid_verdict_correct");
    assert.equal(corrected.result.kind, "accepted", JSON.stringify(corrected.result));
    assert.equal(corrected.spawns, 2, "invalid_verdict after exhausted repair turn should recover via 1-shot serial correct");

    const backoff = await runScenario("transient_503");
    assert.equal(backoff.result.kind, "inspector_wait_persisted", JSON.stringify(backoff.result));
    assert.equal(backoff.spawns, 1);

    const quota = await runScenario("quota_hold");
    assert.equal(quota.result.kind, "incomplete", JSON.stringify(quota.result));
    if (quota.result.kind === "incomplete") {
      assert.equal(quota.result.reason, "token_exhausted");
      assert.match(quota.result.repair ?? "", /Antigravity quota is exhausted/i);
      assert.match(quota.result.repair ?? "", /Quota resets around/i);
    }
    assert.equal(quota.spawns, 1, "quota refusal must hold immediately with zero retries");
  }
});

test("private --gemini-dir created by executor has mode 0700 and is cleaned up on workload completion", async (t) => {
  const fixture = createGitFixture(t);
  let observedGeminiDir: string | undefined;
  let observedMode: number | undefined;
  setScenario({ turns: ["ordinary"] });
  const executor = new LocalPersonaWorkloadExecutor({
    materializer: {
      materialize: async (identity) => ({
        identity,
        descriptor: fixture.descriptor,
        objectDirectory: fixture.objectDirectory,
        release: async () => {},
      }),
    },
    repositoryMcpBundle: realMcpBundle,
    nodeBinary: process.execPath,
    gitBinary: DEFAULT_GIT_BINARY,
    providerBinary: async () => scriptedAgyBin,
    providerEnvironment: async () => ({}),
    providers: {
      gemini: async (launch) => {
        observedGeminiDir = launch.env.MISSION_AGY_GEMINI_DIR;
        assert.ok(observedGeminiDir, "executor must supply MISSION_AGY_GEMINI_DIR");
        observedMode = statSync(observedGeminiDir).mode & 0o777;
        assert.equal(observedMode, 0o700, "private --gemini-dir must have mode 0700");
        return runGeminiAgyRepositoryWorkload(launch);
      },
    },
  });

  const events: PersonaWorkloadEvent[] = [];
  for await (const event of executor.dispatch(createHeadlessRequest(), AbortSignal.timeout(20_000))) {
    events.push(event);
  }
  const terminal = events.at(-1);
  assert.equal(terminal?.type, "terminal");
  if (terminal?.type !== "terminal") throw new Error("expected terminal");
  assert.equal(terminal.result.status, "completed", JSON.stringify(terminal.result));
  assert.equal(observedMode, 0o700, "private --gemini-dir must have mode 0700");
  assert.ok(observedGeminiDir);
  assert.equal(existsSync(observedGeminiDir), false, "workload cleanup must remove private --gemini-dir");
});

test("D6 permission handler never selects allow_always and refuses or cancels when allow_once or reject options are absent", async (t) => {
  // Direct helper assertions covering missing allow_once / missing reject_* options.
  assert.deepEqual(
    allowOncePermission({
      options: [
        { optionId: "always", name: "Always", kind: "allow_always" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    }),
    { outcome: { outcome: "selected", optionId: "deny" } },
    "allowOncePermission must refuse rather than approve allow_always",
  );
  assert.deepEqual(
    allowOncePermission({
      options: [{ optionId: "always", name: "Always", kind: "allow_always" }],
    }),
    { outcome: { outcome: "cancelled" } },
    "allowOncePermission must cancel when neither allow_once nor reject_* is offered",
  );
  assert.deepEqual(
    refusePermission({ options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] }),
    { outcome: { outcome: "cancelled" } },
    "refusePermission must cancel when no reject_* option is offered",
  );
  assert.deepEqual(
    refusePermission({ options: [] }),
    { outcome: { outcome: "cancelled" } },
    "refusePermission must cancel when options list is empty",
  );

  // Scripted ACP end-to-end verification of all three missing-option permission cases.
  const fixture = createGitFixture(t);
  setScenario({
    attemptMissingPermissionOptions: true,
    turns: ["ordinary"],
  });
  const executor = createHeadlessExecutor(fixture);
  const events: PersonaWorkloadEvent[] = [];
  for await (const event of executor.dispatch(createHeadlessRequest(), AbortSignal.timeout(20_000))) {
    events.push(event);
  }
  const terminal = events.at(-1)!;
  assert.equal(terminal.type, "terminal");
  if (terminal.type === "terminal") {
    assert.equal(terminal.result.status, "completed", JSON.stringify(terminal.result));
  }

  const missing = readRecords().filter((r) => r.event === "missing_option_permission");
  assert.equal(missing.length, 3);
  const byCase = Object.fromEntries(missing.map((r) => [String(r.case), r.answer]));
  assert.deepEqual(
    byCase.repo_allow_always_with_reject,
    { outcome: { outcome: "selected", optionId: "deny" } },
    "repository MCP ask without allow_once must select reject_once, never allow_always",
  );
  assert.deepEqual(
    byCase.repo_allow_always_only,
    { outcome: { outcome: "cancelled" } },
    "repository MCP ask with only allow_always must cancel",
  );
  assert.deepEqual(
    byCase.unauth_no_reject,
    { outcome: { outcome: "cancelled" } },
    "unauthorized ask without a reject option must cancel",
  );
});

test("paired scripted 429 RPC quota vs capacity, RPC prompt overflow split, max_turn_requests, and refusal termination", async (t) => {
  {
    setLlmConfig({ geminiTransport: "headless" });
    setInspectorConfig({ enabled: true, localReview: true, runner: "gemini", model: "gemini-4-hydrogen-low" });
    const priorAgyBin = process.env.MISSION_AGY_BIN;
    process.env.MISSION_AGY_BIN = scriptedAgyBin;
    t.after(() => {
      if (priorAgyBin === undefined) delete process.env.MISSION_AGY_BIN;
      else process.env.MISSION_AGY_BIN = priorAgyBin;
    });

    const runSerialCase = async (
      label: string,
      launchScenario: ScriptedAgyScenario,
    ) => {
      const repo = tempDir(`mission-gemini-agy-rpc-${label}-`);
      t.after(() => rmSync(repo, { recursive: true, force: true }));
      const git = (...args: string[]) =>
        execFileSync(DEFAULT_GIT_BINARY, ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
          encoding: "utf8",
        }).trim();
      git("init", "-q");
      writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
      writeFileSync(join(repo, "b.ts"), "export const b = 1;\n");
      git("add", ".");
      const base = git("commit-tree", git("write-tree"), "-m", "base");
      writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
      writeFileSync(join(repo, "b.ts"), "export const b = 2;\n");
      git("add", ".");
      const tree = git("write-tree");
      const head = git("commit-tree", tree, "-p", base, "-m", "submission");
      git("update-ref", "HEAD", head);
      git("update-ref", "refs/remotes/origin/main", base);
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

      const id = `agy-rpc-${label}`;
      const store = seed(id, repo);
      const submissionId = `submission-${id}`;
      const runId = `run-${id}`;
      await capture(store, submissionId, { repo, base, head, tree }, true, true);
      const attemptId = store.insertAttempt({
        id: `attempt-${id}`,
        submissionId,
        nodeId: "inspect",
        attempt: 1,
        state: "running",
        persona: null,
        inputFingerprint: "fp",
        now: Date.now(),
      }).id;
      const comparison = { head, mergeBase: base, baseRef: "refs/remotes/origin/main", baseTip: base, empty: false, error: null };
      openDb().prepare(`UPDATE workflow_runs SET status = 'running' WHERE id = ?`).run(runId);
      openDb().prepare(`UPDATE workflow_node_attempts SET check_run_slot = 'inspector' WHERE id = ?`).run(attemptId);
      openDb().prepare(`UPDATE workflow_submissions SET local_inspector_comparison_json = ? WHERE id = ?`).run(JSON.stringify(comparison), submissionId);

      setScenario(launchScenario);
      const executor = new LocalPersonaWorkloadExecutor({
        materializer: WorkflowRepositoryArtifactService.forRoot(store),
        repositoryMcpBundle: realMcpBundle,
        nodeBinary: process.execPath,
        gitBinary: DEFAULT_GIT_BINARY,
        providerBinary: async () => scriptedAgyBin,
        providerEnvironment: async () => ({}),
        providers: {
          gemini: (launch) => runGeminiAgyRepositoryWorkload(launch),
        },
      });
      const review = new RepositoryReview(store, executor, () => ({
        ...DEFAULT_WORKFLOW_POLICY,
        checksEnabled: true,
        repoAllowlist: [repo],
      }));
      const sub = store.getSubmission(submissionId)!;
      const startedAt = Date.now();
      const result = await runSerialInspector(
        {
          automatic: true,
          context: 0,
          store,
          review,
          schedule: async (fn) => fn(),
          resolve: async () => ({
            runner: { id: "gemini", source: "config", unknown: null },
            model: { id: "gemini-4-hydrogen-low", source: "config", unsupported: null },
            effort: "low",
          }),
          signal: AbortSignal.timeout(120_000),
          authorized: () => true,
          runId,
          nodeId: "inspect",
          attemptId,
          submissionId,
          repoRoot: repo,
          round: sub.round,
          segment: sub.segment,
        },
        {
          goal: "Review change",
          previous: [],
          comparison,
          publicationTree: tree,
          timeoutMs: 120_000,
          threshold: "major",
        },
      );
      const spawns = readRecords().filter((r) => r.event === "spawn").length;
      const recoveryRow = openDb()
        .prepare(`SELECT wake FROM workflow_inspector_recovery WHERE attempt_id = ?`)
        .get(attemptId) as { wake: number | null } | undefined;
      return { result, spawns, startedAt, wake: recoveryRow?.wake ?? null };
    };

    // 1. Paired 429 RPC quota exhaustion -> immediate hold with parsed reset timestamp, 0 retries.
    const rpcQuota = await runSerialCase("429-quota", {
      turns: ["serial"],
      launches: [{
        promptErrors: [{
          code: 429,
          message: "Quota exceeded for GenerateRequestsPerDay. Resets in 2h 30m.",
        }],
      }],
    });
    assert.equal(rpcQuota.result.kind, "incomplete", JSON.stringify(rpcQuota.result));
    if (rpcQuota.result.kind === "incomplete") {
      assert.equal(rpcQuota.result.reason, "token_exhausted");
      assert.match(rpcQuota.result.repair ?? "", /Antigravity quota is exhausted/i);
      const isoMatch = /Quota resets around (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)/.exec(rpcQuota.result.repair ?? "");
      assert.ok(isoMatch, `expected parsed reset ISO timestamp in repair: ${rpcQuota.result.repair}`);
      const parsedResetMs = Date.parse(isoMatch[1]!);
      const expectedResetMs = rpcQuota.startedAt + (2 * 3600 + 30 * 60) * 1000;
      assert.ok(Math.abs(parsedResetMs - expectedResetMs) < 30_000, "reset timestamp must reflect Resets in 2h 30m");
    }
    assert.equal(rpcQuota.spawns, 1, "429 RPC quota exhaustion must hold immediately with 0 retries");
    assert.equal(rpcQuota.wake, null, "429 RPC quota exhaustion must not schedule a retry wake");

    // 2. Paired 429 RPC transient capacity -> persisted retry wake with bounded future delay.
    const rpcCapacity = await runSerialCase("429-capacity", {
      turns: ["serial"],
      launches: [{
        promptErrors: [{
          code: 429,
          message: "RESOURCE_EXHAUSTED: Model is temporarily at capacity. Retry-After: 5s",
        }],
      }],
    });
    assert.equal(rpcCapacity.result.kind, "inspector_wait_persisted", JSON.stringify(rpcCapacity.result));
    assert.equal(rpcCapacity.spawns, 1);
    assert.ok(typeof rpcCapacity.wake === "number", "429 capacity must persist workflow_inspector_recovery.wake");
    const wakeDelayMs = rpcCapacity.wake - rpcCapacity.startedAt;
    assert.ok(wakeDelayMs >= 4_500 && wakeDelayMs < 60_000, `expected bounded retry delay >=5s, got ${wakeDelayMs}ms`);

    // 3. RPC prompt overflow (`data.details`) -> context_length_exceeded -> serial binary unit split.
    const rpcOverflow = await runSerialCase("rpc-overflow", {
      turns: ["serial"],
      launches: [{
        promptErrors: [{
          code: -32603,
          message: "Internal error",
          data: {
            details: "The input token count (1500000) exceeds the maximum number of tokens allowed (1048576)",
          },
        }],
      }],
    });
    assert.equal(rpcOverflow.result.kind, "accepted", JSON.stringify(rpcOverflow.result));
    assert.ok(rpcOverflow.spawns >= 3, `RPC prompt overflow must split unit into children + synthesis, got ${rpcOverflow.spawns}`);

    // 4. Abnormal stopReason outcomes: `max_turn_requests` (`turn_limit`) and `refusal` (non-retryable + retained usage).
    const fixture = createGitFixture(t);
    setScenario({
      currentModelId: "gemini-2.5-flash",
      availableModels: ["gemini-2.5-flash"],
      tier: { id: "g1-ultra-tier" },
      turns: ["max_turn_requests"],
    });
    const turnLimitEvents: PersonaWorkloadEvent[] = [];
    for await (const event of createHeadlessExecutor(fixture).dispatch(createHeadlessRequest(), AbortSignal.timeout(15_000))) {
      turnLimitEvents.push(event);
    }
    const turnLimitTerm = turnLimitEvents.at(-1)!;
    assert.equal(turnLimitTerm.type, "terminal");
    if (turnLimitTerm.type === "terminal") {
      assert.equal(turnLimitTerm.result.status, "failed");
      assert.equal(turnLimitTerm.result.code, "provider_unavailable");
      assert.equal(turnLimitTerm.result.providerFailure, "turn_limit");
      assert.equal(turnLimitTerm.result.actualModel, "gemini-2.5-flash");
      assert.equal(turnLimitTerm.result.billing, "quota-only");
      assert.deepEqual(turnLimitTerm.result.usage, {
        input_tokens: 120,
        output_tokens: 40,
        reasoning_output_tokens: 15,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 10,
      });
    }

    setScenario({
      currentModelId: "gemini-2.5-flash",
      availableModels: ["gemini-2.5-flash"],
      tier: null,
      loginStatusOutput: "Signed in via Gemini API key (GEMINI_API_KEY).",
      turns: ["refusal"],
    });
    const refusalEvents: PersonaWorkloadEvent[] = [];
    for await (const event of createHeadlessExecutor(fixture).dispatch(createHeadlessRequest(), AbortSignal.timeout(15_000))) {
      refusalEvents.push(event);
    }
    const refusalTerm = refusalEvents.at(-1)!;
    assert.equal(refusalTerm.type, "terminal");
    if (refusalTerm.type === "terminal") {
      assert.equal(refusalTerm.result.status, "failed");
      assert.equal(refusalTerm.result.code, "provider_unavailable");
      assert.equal(refusalTerm.result.providerFailure, undefined, "refusal must not be classified as retryable or quota");
      assert.match(refusalTerm.result.diagnostic ?? "", /refusal/i);
      assert.equal(refusalTerm.result.actualModel, "gemini-2.5-flash");
      assert.equal(refusalTerm.result.billing, "api");
      assert.deepEqual(refusalTerm.result.usage, {
        input_tokens: 120,
        output_tokens: 40,
        reasoning_output_tokens: 15,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 10,
      });
    }
  }
});

test("bundled provider.mjs failed-turn telemetry survives LocalRepositoryWorkloadOwnership and reaches RepositoryReview accounting", async (t) => {
  {
    const repo = tempDir("mission-gemini-agy-bundled-fail-");
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const git = (...args: string[]) =>
      execFileSync(DEFAULT_GIT_BINARY, ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
        encoding: "utf8",
      }).trim();
    git("init", "-q");
    writeFileSync(join(repo, "file.txt"), "alpha\nbeta\ngamma\n");
    git("add", "file.txt");
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    writeFileSync(join(repo, "file.txt"), "alpha\nbeta\ngamma\ndelta\n");
    git("add", "file.txt");
    const tree = git("write-tree");
    const head = git("commit-tree", tree, "-p", base, "-m", "submission");
    git("update-ref", "HEAD", head);
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    const runBundledFailure = async (opts: {
      id: string;
      turn2: "refusal" | "quota_refusal";
      tier: { id?: string } | null;
      loginStatusOutput?: string;
    }) => {
      const store = seed(opts.id, repo);
      const submissionId = `submission-${opts.id}`;
      const runId = `run-${opts.id}`;
      await capture(store, submissionId, { repo, base, head, tree }, true, true);
      const attempt = store.insertAttempt({
        id: `attempt-${opts.id}`,
        submissionId,
        nodeId: "inspect",
        attempt: 1,
        state: "running",
        persona: null,
        inputFingerprint: "fp",
        now: Date.now(),
      });
      openDb().prepare(`UPDATE workflow_runs SET status = 'running' WHERE id = ?`).run(runId);

      setScenario({
        currentModelId: "gemini-2.5-flash",
        availableModels: ["gemini-2.5-flash"],
        tier: opts.tier,
        ...(opts.loginStatusOutput ? { loginStatusOutput: opts.loginStatusOutput } : {}),
        turns: ["invalid_prose", opts.turn2],
        quotaText: "⚠ Individual quota reached. Please upgrade your subscription. Resets in 2h.",
      });

      const callId = `wl-${opts.id}`;
      store.insertLlmCall({
        id: callId,
        runId,
        submissionId,
        nodeAttemptId: attempt.id,
        purpose: "inspector_review",
        runner: "gemini",
        model: "gemini-2.5-pro",
        attempt: 1,
        state: "running",
        startedAt: Date.now(),
        finishedAt: null,
        durationMs: null,
        inputBytes: 100,
        outputBytes: 0,
        costUsd: null,
        errorCode: null,
      });

      const ownership = new LocalRepositoryWorkloadOwnership(store, () => true);
      let workerError: unknown;
      const service = WorkflowRepositoryArtifactService.forRoot(store);
      const localExec = new LocalPersonaWorkloadExecutor({
        materializer: service,
        repositoryMcpBundle: realMcpBundle,
        nodeBinary: process.execPath,
        gitBinary: DEFAULT_GIT_BINARY,
        providerBinary: async () => scriptedAgyBin,
        providerEnvironment: async () => ({}),
        providers: {
          gemini: async (launch) => {
            openDb()
              .prepare(
                `INSERT OR IGNORE INTO workflow_repository_local_owners (workload_id, lease_id, lease_nonce, lease_cleanup_claimed, lease_deleted)
                 VALUES (?, ?, ?, 0, 0)`,
              )
              .run(launch.request.workloadId, `lease-${opts.id}`, `nonce-${opts.id}`);
            try {
              return await ownership.runProvider(
                launch,
                { command: process.execPath, env: {} },
                realProviderBundle,
              );
            } catch (error) {
              workerError = error;
              throw error;
            } finally {
              openDb()
                .prepare(`UPDATE workflow_repository_local_owners SET lease_deleted = 1, lease_cleanup_claimed = 1 WHERE workload_id = ?`)
                .run(launch.request.workloadId);
            }
          },
        },
      });

      const review = new RepositoryReview(store, localExec, () => ({
        ...DEFAULT_WORKFLOW_POLICY,
        checksEnabled: true,
        repoAllowlist: [repo],
      }));
      let reviewError: unknown;
      try {
        await review.run(
          {
            attemptId: attempt.id,
            submissionId,
            prompt: "Review file.txt.",
            images: [],
            deadline: Date.now() + 30_000,
            accounting: { runId, callId, attempt: 1, purpose: "inspector_review" },
            execution: { provider: "gemini", model: "gemini-2.5-pro", effort: "low", transport: "headless" },
          },
          AbortSignal.timeout(30_000),
        );
        assert.fail("expected RepositoryReview.run to reject on failed bundled turn 2");
      } catch (error) {
        reviewError = error;
      }

      const ledgerRow = openDb()
        .prepare(
          `SELECT agent, model_id, input, output, reasoning_output, cache_read, cache_write, cost_known, cost_basis, pricing_version, cost_usd
           FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`,
        )
        .get(callId) as Record<string, unknown> | undefined;
      return { workerError, reviewError, ledgerRow };
    };

    // 1. Non-retryable Turn 2 refusal on API billing: ProviderTelemetryError crosses worker boundary
    //    and RepositoryReview automatically records api-equivalent spend under fallback actualModel.
    const apiRefusal = await runBundledFailure({
      id: "bundled-fail-api-refusal",
      turn2: "refusal",
      tier: null,
      loginStatusOutput: "Signed in via Gemini API key (GEMINI_API_KEY).",
    });
    assert.ok(apiRefusal.workerError instanceof ProviderTelemetryError, "runProvider must throw ProviderTelemetryError");
    assert.equal(apiRefusal.workerError.telemetry?.actualModel, "gemini-2.5-flash");
    assert.equal(apiRefusal.workerError.telemetry?.billing, "api");
    assert.deepEqual(apiRefusal.workerError.telemetry?.usage, {
      input_tokens: 180,
      output_tokens: 65,
      reasoning_output_tokens: 20,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 15,
    });
    assert.ok(apiRefusal.reviewError instanceof RepositoryWorkloadFailure);
    assert.equal(apiRefusal.reviewError.code, "provider_unavailable");
    assert.ok(apiRefusal.ledgerRow, "RepositoryReview must automatically record bundled failed-turn API spend");
    assert.equal(apiRefusal.ledgerRow.agent, "gemini");
    assert.equal(apiRefusal.ledgerRow.model_id, "gemini-2.5-flash");
    assert.equal(apiRefusal.ledgerRow.input, 180);
    assert.equal(apiRefusal.ledgerRow.output, 65);
    assert.equal(apiRefusal.ledgerRow.reasoning_output, 20);
    assert.equal(apiRefusal.ledgerRow.cache_read, 30);
    assert.equal(apiRefusal.ledgerRow.cache_write, 15);
    assert.equal(apiRefusal.ledgerRow.cost_known, 1);
    assert.equal(apiRefusal.ledgerRow.cost_basis, "api-equivalent");
    assert.equal(apiRefusal.ledgerRow.pricing_version, GEMINI_PRICE_VERSION);
    assert.ok(Number(apiRefusal.ledgerRow.cost_usd) > 0);

    // 2. Turn 2 quota refusal on quota-only billing: ProviderFailure(token_exhausted, resetAt) crosses
    //    worker boundary and RepositoryReview automatically records unpriced Turn 1 spend.
    const quotaFail = await runBundledFailure({
      id: "bundled-fail-quota",
      turn2: "quota_refusal",
      tier: { id: "g1-ultra-tier" },
    });
    assert.ok(quotaFail.workerError instanceof ProviderFailure, "runProvider must throw ProviderFailure");
    assert.equal(quotaFail.workerError.kind, "token_exhausted");
    assert.ok(typeof quotaFail.workerError.resetAt === "number" && quotaFail.workerError.resetAt > Date.now());
    assert.equal(quotaFail.workerError.telemetry?.actualModel, "gemini-2.5-flash");
    assert.equal(quotaFail.workerError.telemetry?.billing, "quota-only");
    assert.ok(quotaFail.reviewError instanceof ProviderFailure);
    assert.equal(quotaFail.reviewError.kind, "token_exhausted");
    assert.ok(typeof quotaFail.reviewError.resetAt === "number" && quotaFail.reviewError.resetAt > Date.now());
    assert.ok(quotaFail.ledgerRow, "RepositoryReview must automatically record bundled failed-turn quota-only spend");
    assert.equal(quotaFail.ledgerRow.model_id, "gemini-2.5-flash");
    assert.equal(quotaFail.ledgerRow.input, 120);
    assert.equal(quotaFail.ledgerRow.output, 40);
    assert.equal(quotaFail.ledgerRow.reasoning_output, 15);
    assert.equal(quotaFail.ledgerRow.cache_read, 20);
    assert.equal(quotaFail.ledgerRow.cache_write, 10);
    assert.equal(quotaFail.ledgerRow.cost_known, 0);
    assert.equal(quotaFail.ledgerRow.cost_basis, "unpriced");
    assert.equal(quotaFail.ledgerRow.cost_usd, 0);
  }
});

test("multi-turn repair preserves per-turn long-context pricing tiers for metered Gemini Pro API runs", async (t) => {
  const fixture = createGitFixture(t);

  // 1. Two individually standard-priced 150k-input turns (300k combined > 200k threshold)
  //    must be billed at standard Gemini 2.5 Pro rates ($1.25/M in, $10/M out), never 2x/1.5x.
  setScenario({
    sessionId: "agy-session-longctx-two-standard",
    currentModelId: "gemini-2.5-pro",
    availableModels: ["gemini-2.5-pro"],
    tier: null,
    loginStatusOutput: "Signed in via Gemini API key (GEMINI_API_KEY).",
    turns: ["invalid_schema", "ordinary"],
    turnUsages: [
      { inputTokens: 150_000, outputTokens: 1_000, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 151_000 },
      { inputTokens: 150_000, outputTokens: 1_000, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 151_000 },
    ],
  });
  const stdReq = createHeadlessRequest({
    workloadId: "wl-longctx-two-standard",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "headless" },
  });
  const stdEvents: PersonaWorkloadEvent[] = [];
  for await (const event of createHeadlessExecutor(fixture).dispatch(stdReq, AbortSignal.timeout(20_000))) {
    stdEvents.push(event);
  }
  const stdTerm = stdEvents.at(-1)!;
  assert.equal(stdTerm.type, "terminal");
  if (stdTerm.type !== "terminal") throw new Error("expected terminal");
  assert.equal(stdTerm.result.status, "completed", JSON.stringify(stdTerm.result));
  assert.equal(stdTerm.result.billing, "api");
  assert.equal(stdTerm.result.actualModel, "gemini-2.5-pro");
  assert.equal(stdTerm.result.usage.input_tokens, 300_000);
  assert.equal(stdTerm.result.usage.output_tokens, 2_000);
  assert.equal(stdTerm.result.usage.long_context_input_tokens, 0);
  assert.equal(stdTerm.result.usage.long_context_output_tokens, 0);
  reportRepositorySpend(stdReq.execution, stdTerm.result, stdReq.workloadId);
  const stdRow = openDb()
    .prepare(`SELECT cost_known, cost_basis, cost_usd FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
    .get(stdTerm.result.providerRunId ?? "") as { cost_known: number; cost_basis: string; cost_usd: number } | undefined;
  assert.ok(stdRow, "expected usage_ledger row for two-standard-turn API repair");
  assert.equal(stdRow.cost_known, 1);
  assert.equal(stdRow.cost_basis, "api-equivalent");
  // Expected: (300_000 / 1e6) * 1.25 + (2_000 / 1e6) * 10 = 0.375 + 0.020 = 0.395 (NOT 0.78 long-context).
  assert.ok(Math.abs(stdRow.cost_usd - 0.395) < 1e-9, `expected standard rate 0.395, got ${stdRow.cost_usd}`);

  // 2. Mixed turns: Turn 1 (210k input > 200k long-context) + Turn 2 (50k input standard)
  //    prices only Turn 1 at long-context rates ($2.50/M in, $15/M out) and Turn 2 at standard rates.
  setScenario({
    sessionId: "agy-session-longctx-mixed",
    currentModelId: "gemini-2.5-pro",
    availableModels: ["gemini-2.5-pro"],
    tier: null,
    loginStatusOutput: "Signed in via Gemini API key (GEMINI_API_KEY).",
    turns: ["invalid_schema", "ordinary"],
    turnUsages: [
      { inputTokens: 210_000, outputTokens: 1_000, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 211_000 },
      { inputTokens: 50_000, outputTokens: 1_000, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 51_000 },
    ],
  });
  const mixReq = createHeadlessRequest({
    workloadId: "wl-longctx-mixed",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "headless" },
  });
  const mixEvents: PersonaWorkloadEvent[] = [];
  for await (const event of createHeadlessExecutor(fixture).dispatch(mixReq, AbortSignal.timeout(20_000))) {
    mixEvents.push(event);
  }
  const mixTerm = mixEvents.at(-1)!;
  assert.equal(mixTerm.type, "terminal");
  if (mixTerm.type !== "terminal") throw new Error("expected terminal");
  assert.equal(mixTerm.result.status, "completed", JSON.stringify(mixTerm.result));
  assert.equal(mixTerm.result.usage.long_context_input_tokens, 210_000);
  assert.equal(mixTerm.result.usage.long_context_output_tokens, 1_000);
  reportRepositorySpend(mixReq.execution, mixTerm.result, mixReq.workloadId);
  const mixRow = openDb()
    .prepare(`SELECT cost_known, cost_basis, cost_usd FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
    .get(mixTerm.result.providerRunId ?? "") as { cost_known: number; cost_basis: string; cost_usd: number } | undefined;
  assert.ok(mixRow, "expected usage_ledger row for mixed-tier API repair");
  assert.equal(mixRow.cost_known, 1);
  // Expected: 210k*2.50/1e6 + 50k*1.25/1e6 + 1k*15/1e6 + 1k*10/1e6 = 0.525 + 0.0625 + 0.015 + 0.010 = 0.6125.
  assert.ok(Math.abs(mixRow.cost_usd - 0.6125) < 1e-9, `expected mixed rate 0.6125, got ${mixRow.cost_usd}`);
});

test("split 429 RPC error fields preserve explicit quota classification and reset hint with zero retries", async (t) => {
  {
    setLlmConfig({ geminiTransport: "headless" });
    setInspectorConfig({ enabled: true, localReview: true, runner: "gemini", model: "gemini-4-hydrogen-low" });
    const priorAgyBin = process.env.MISSION_AGY_BIN;
    process.env.MISSION_AGY_BIN = scriptedAgyBin;
    t.after(() => {
      if (priorAgyBin === undefined) delete process.env.MISSION_AGY_BIN;
      else process.env.MISSION_AGY_BIN = priorAgyBin;
    });

    const repo = tempDir("mission-gemini-agy-split429-");
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const git = (...args: string[]) =>
      execFileSync(DEFAULT_GIT_BINARY, ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
        encoding: "utf8",
      }).trim();
    git("init", "-q");
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
    git("add", ".");
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
    git("add", ".");
    const tree = git("write-tree");
    const head = git("commit-tree", tree, "-p", base, "-m", "submission");
    git("update-ref", "HEAD", head);
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    const id = "agy-split-429-quota";
    const store = seed(id, repo);
    const submissionId = `submission-${id}`;
    const runId = `run-${id}`;
    await capture(store, submissionId, { repo, base, head, tree }, true, true);
    const attemptId = store.insertAttempt({
      id: `attempt-${id}`,
      submissionId,
      nodeId: "inspect",
      attempt: 1,
      state: "running",
      persona: null,
      inputFingerprint: "fp",
      now: Date.now(),
    }).id;
    const comparison = { head, mergeBase: base, baseRef: "refs/remotes/origin/main", baseTip: base, empty: false, error: null };
    openDb().prepare(`UPDATE workflow_runs SET status = 'running' WHERE id = ?`).run(runId);
    openDb().prepare(`UPDATE workflow_node_attempts SET check_run_slot = 'inspector' WHERE id = ?`).run(attemptId);
    openDb().prepare(`UPDATE workflow_submissions SET local_inspector_comparison_json = ? WHERE id = ?`).run(JSON.stringify(comparison), submissionId);

    setScenario({
      turns: ["serial"],
      launches: [
        {
          promptErrors: [
            { code: 429, message: "Individual quota reached", data: { details: "Resets in 2h 15m" } },
          ],
        },
      ],
    });

    const executor = new LocalPersonaWorkloadExecutor({
      materializer: WorkflowRepositoryArtifactService.forRoot(store),
      repositoryMcpBundle: realMcpBundle,
      nodeBinary: process.execPath,
      gitBinary: DEFAULT_GIT_BINARY,
      providerBinary: async () => scriptedAgyBin,
      providerEnvironment: async () => ({}),
      providers: { gemini: (launch) => runGeminiAgyRepositoryWorkload(launch) },
    });
    const review = new RepositoryReview(store, executor, () => ({
      ...DEFAULT_WORKFLOW_POLICY,
      checksEnabled: true,
      repoAllowlist: [repo],
    }));
    const sub = store.getSubmission(submissionId)!;
    const limits: number[] = [];
    const result = await runSerialInspector(
      {
        automatic: true,
        onReviewStart: limitMs => { limits.push(limitMs); },
        context: 0,
        store,
        review,
        schedule: async (fn) => fn(),
        resolve: async () => ({
          runner: { id: "gemini", source: "config", unknown: null },
          model: { id: "gemini-4-hydrogen-low", source: "config", unsupported: null },
          effort: "low",
        }),
        signal: AbortSignal.timeout(60_000),
        authorized: () => true,
        runId,
        nodeId: "inspect",
        attemptId,
        submissionId,
        repoRoot: repo,
        round: sub.round,
        segment: sub.segment,
      },
      {
        goal: "Review change",
        previous: [],
        comparison,
        publicationTree: tree,
        timeoutMs: 60_000,
        threshold: "major",
      },
    );
    assert.equal(result.kind, "incomplete", JSON.stringify(result));
    if (result.kind === "incomplete") {
      assert.equal(result.reason, "token_exhausted");
      assert.match(result.repair ?? "", /Antigravity quota is exhausted/i);
      assert.match(result.repair ?? "", /Quota resets around/i);
    }
    assert.equal(limits.length, 1, "the engine learns the review deadline once");
    assert.ok(limits[0]! > 0);
    assert.equal(readRecords().filter((r) => r.event === "spawn").length, 1, "split-field 429 quota error must not retry");
  }
});

test("model fallback resolves configOptions active model and fails closed unpriced when active default is omitted", async (t) => {
  const fixture = createGitFixture(t);

  // 1. session.models omitted, configOptions supplies active default "gemini-2.5-flash" while configured "gemini-2.5-pro" is unavailable.
  setScenario({
    sessionId: "agy-session-cfgopt-active-model",
    omitModelsObject: true,
    configOptions: [
      { id: "model", currentValue: "gemini-2.5-flash", options: [{ value: "gemini-2.5-flash" }] },
    ],
    tier: null,
    loginStatusOutput: "Signed in via Gemini API key (GEMINI_API_KEY).",
    turns: ["ordinary"],
  });
  const cfgReq = createHeadlessRequest({
    workloadId: "wl-cfgopt-active-model",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "headless" },
  });
  const cfgEvents: PersonaWorkloadEvent[] = [];
  for await (const event of createHeadlessExecutor(fixture).dispatch(cfgReq, AbortSignal.timeout(20_000))) {
    cfgEvents.push(event);
  }
  const cfgTerm = cfgEvents.at(-1)!;
  assert.equal(cfgTerm.type, "terminal");
  if (cfgTerm.type !== "terminal") throw new Error("expected terminal");
  assert.equal(cfgTerm.result.status, "completed");
  assert.equal(cfgTerm.result.actualModel, "gemini-2.5-flash");
  assert.equal(cfgTerm.result.billing, "api");
  reportRepositorySpend(cfgReq.execution, cfgTerm.result, cfgReq.workloadId);
  const cfgRow = openDb()
    .prepare(`SELECT model_id, cost_known, cost_basis FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
    .get(cfgTerm.result.providerRunId ?? "") as { model_id: string; cost_known: number; cost_basis: string } | undefined;
  assert.ok(cfgRow);
  assert.equal(cfgRow.model_id, "gemini-2.5-flash");
  assert.equal(cfgRow.cost_known, 1);
  assert.equal(cfgRow.cost_basis, "api-equivalent");

  // 2. session.models omitted AND configOptions[id="model"] omits currentValue while configured model is unavailable:
  //    must NOT fabricate configured model as actualModel, and must fail closed unpriced (billing: "unknown").
  setScenario({
    sessionId: "agy-session-cfgopt-no-active-model",
    omitModelsObject: true,
    configOptions: [
      { id: "model", options: [{ value: "gemini-2.5-flash" }] },
    ],
    tier: null,
    loginStatusOutput: "Signed in via Gemini API key (GEMINI_API_KEY).",
    turns: ["ordinary"],
  });
  const unknownReq = createHeadlessRequest({
    workloadId: "wl-cfgopt-no-active-model",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "headless" },
  });
  const unknownEvents: PersonaWorkloadEvent[] = [];
  for await (const event of createHeadlessExecutor(fixture).dispatch(unknownReq, AbortSignal.timeout(20_000))) {
    unknownEvents.push(event);
  }
  const unknownTerm = unknownEvents.at(-1)!;
  assert.equal(unknownTerm.type, "terminal");
  if (unknownTerm.type !== "terminal") throw new Error("expected terminal");
  assert.equal(unknownTerm.result.status, "completed");
  assert.equal(unknownTerm.result.actualModel, undefined, "must not fabricate unavailable configured model as actualModel");
  assert.equal(unknownTerm.result.billing, "unknown", "metered billing must fail closed when effective model is unknown");
  reportRepositorySpend(unknownReq.execution, unknownTerm.result, unknownReq.workloadId);
  const unknownRow = openDb()
    .prepare(`SELECT model_id, cost_known, cost_basis, cost_usd FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
    .get(unknownTerm.result.providerRunId ?? "") as { model_id: string; cost_known: number; cost_basis: string; cost_usd: number } | undefined;
  assert.ok(unknownRow);
  assert.equal(unknownRow.model_id, "unknown", "usage_ledger must not attribute spend to the unavailable configured model");
  assert.equal(unknownRow.cost_known, 0);
  assert.equal(unknownRow.cost_basis, "unpriced");
  assert.equal(unknownRow.cost_usd, 0);
});

test("structured providerAuthFailure category survives bundled provider.mjs worker boundary into daemon auth state", async (t) => {
  {
    const fixture = createGitFixture(t);
    const cases: Array<{
      id: string;
      scenario: Record<string, unknown>;
      expectedKind: "signed-out" | "interactive-prompt" | "unsupported-account";
    }> = [
      {
        id: "bundled-auth-interactive",
        scenario: { interactivePrompt: true },
        expectedKind: "interactive-prompt",
      },
      {
        id: "bundled-auth-unsupported",
        scenario: {
          sessionNewError: {
            code: -32000,
            message: "UNSUPPORTED_CLIENT: This account is no longer supported for Gemini Code Assist for individuals.",
          },
        },
        expectedKind: "unsupported-account",
      },
      {
        id: "bundled-auth-signedout",
        scenario: {
          sessionNewError: { code: -32000, message: "Authentication required" },
        },
        expectedKind: "signed-out",
      },
    ];

    for (const entry of cases) {
      clearGeminiAuthState();
      setScenario(entry.scenario);
      const store = seed(entry.id, fixture.repo);
      const submissionId = `submission-${entry.id}`;
      const attempt = store.insertAttempt({
        id: `attempt-${entry.id}`,
        submissionId,
        nodeId: "inspect",
        attempt: 1,
        state: "running",
        persona: null,
        inputFingerprint: "fp",
        now: Date.now(),
      });
      const callId = `wl-${entry.id}`;
      const runId = `run-${entry.id}`;
      const ownership = new LocalRepositoryWorkloadOwnership(store, () => true);
      const localExec = new LocalPersonaWorkloadExecutor({
        materializer: {
          materialize: async (identity) => ({
            identity,
            descriptor: fixture.descriptor,
            objectDirectory: fixture.objectDirectory,
            release: async () => {},
          }),
        },
        repositoryMcpBundle: realMcpBundle,
        nodeBinary: process.execPath,
        gitBinary: DEFAULT_GIT_BINARY,
        providerBinary: async () => scriptedAgyBin,
        providerEnvironment: async () => ({}),
        providers: {
          gemini: (launch) =>
            ownership.runProvider(
              launch,
              { command: process.execPath, env: {} },
              realProviderBundle,
            ),
        },
      });
      const req = createHeadlessRequest({
        workloadId: callId,
        attemptId: attempt.id,
        submissionId,
        accounting: { callId, runId, attempt: 1, purpose: "inspector_review" },
      });
      store.insertLlmCall({
        id: callId,
        runId,
        submissionId,
        nodeAttemptId: attempt.id,
        purpose: "inspector_review",
        runner: "gemini",
        model: "gemini-4-hydrogen-low",
        attempt: 1,
        state: "running",
        startedAt: Date.now(),
        finishedAt: null,
        durationMs: null,
        inputBytes: 100,
        outputBytes: 0,
        costUsd: null,
        errorCode: null,
      });
      store.startRepositoryWorkload(req, true);
      openDb()
        .prepare(`UPDATE workflow_repository_local_owners SET lease_id = ?, lease_nonce = ? WHERE workload_id = ?`)
        .run(`lease-${entry.id}`, `nonce-${entry.id}`, req.workloadId);
      const events: PersonaWorkloadEvent[] = [];
      try {
        for await (const event of localExec.dispatch(req, AbortSignal.timeout(20_000))) {
          events.push(event);
        }
      } finally {
        openDb()
          .prepare(`UPDATE workflow_repository_local_owners SET lease_deleted = 1, lease_cleanup_claimed = 1 WHERE workload_id = ?`)
          .run(req.workloadId);
      }
      const term = events.at(-1)!;
      assert.equal(term.type, "terminal", entry.id);
      if (term.type !== "terminal") throw new Error("expected terminal");
      assert.equal(term.result.status, "failed", `${entry.id}: ${JSON.stringify(term.result)}`);
      assert.equal(term.result.code, "provider_authentication_required", `${entry.id}: ${JSON.stringify(term.result)}`);
      assert.equal(term.result.providerFailure, "authentication", entry.id);
      assert.equal(term.result.providerAuthFailure, entry.expectedKind, entry.id);
      assert.equal(getGeminiAuthState("headless")?.kind, entry.expectedKind, entry.id);
    }
  }
});

test("missing ACP usage metadata marks metered API runs unknown across single-turn and schema-repair responses", async (t) => {
  const fixture = createGitFixture(t);

  // 1. Single-turn API response omitting usage -> billing downgrades to "unknown", no $0 known-cost row written.
  setScenario({
    sessionId: "agy-session-missing-usage-single",
    currentModelId: "gemini-2.5-pro",
    availableModels: ["gemini-2.5-pro"],
    tier: null,
    loginStatusOutput: "Signed in via Gemini API key (GEMINI_API_KEY).",
    turns: ["ordinary"],
    turnUsages: [null],
  });
  const singleReq = createHeadlessRequest({
    workloadId: "wl-missing-usage-single",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "headless" },
  });
  const singleEvents: PersonaWorkloadEvent[] = [];
  for await (const event of createHeadlessExecutor(fixture).dispatch(singleReq, AbortSignal.timeout(20_000))) {
    singleEvents.push(event);
  }
  const singleTerm = singleEvents.at(-1)!;
  assert.equal(singleTerm.type, "terminal");
  if (singleTerm.type !== "terminal") throw new Error("expected terminal");
  assert.equal(singleTerm.result.status, "completed");
  assert.equal(singleTerm.result.billing, "unknown", "single-turn API reply without usage must fail closed to unknown");
  assert.deepEqual(singleTerm.result.usage, {
    input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  });
  reportRepositorySpend(singleReq.execution, singleTerm.result, singleReq.workloadId);
  const singleRow = openDb()
    .prepare(`SELECT cost_known, cost_basis, cost_usd FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
    .get(singleTerm.result.providerRunId ?? "");
  assert.equal(singleRow, undefined, "zero-token unknown-usage response must not write a known $0 ledger row");

  // 2. Schema-repair Turn 1 with usage + Turn 2 omitting usage -> preserves Turn 1 tokens, marks billing unknown/unpriced.
  setScenario({
    sessionId: "agy-session-missing-usage-turn2",
    currentModelId: "gemini-2.5-pro",
    availableModels: ["gemini-2.5-pro"],
    tier: null,
    loginStatusOutput: "Signed in via Gemini API key (GEMINI_API_KEY).",
    turns: ["invalid_schema", "ordinary"],
    turnUsages: [
      { inputTokens: 120, outputTokens: 40, cachedReadTokens: 20, cachedWriteTokens: 10, thoughtTokens: 15, totalTokens: 190 },
      null,
    ],
  });
  const t2Req = createHeadlessRequest({
    workloadId: "wl-missing-usage-turn2",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "headless" },
  });
  const t2Events: PersonaWorkloadEvent[] = [];
  for await (const event of createHeadlessExecutor(fixture).dispatch(t2Req, AbortSignal.timeout(20_000))) {
    t2Events.push(event);
  }
  const t2Term = t2Events.at(-1)!;
  assert.equal(t2Term.type, "terminal");
  if (t2Term.type !== "terminal") throw new Error("expected terminal");
  assert.equal(t2Term.result.status, "completed");
  assert.equal(t2Term.result.billing, "unknown", "missing Turn 2 usage must fail closed to unknown");
  assert.equal(t2Term.result.usage.input_tokens, 120);
  assert.equal(t2Term.result.usage.output_tokens, 40);
  reportRepositorySpend(t2Req.execution, t2Term.result, t2Req.workloadId);
  const t2Row = openDb()
    .prepare(`SELECT input, output, cost_known, cost_basis, cost_usd FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
    .get(t2Term.result.providerRunId ?? "") as { input: number; output: number; cost_known: number; cost_basis: string; cost_usd: number } | undefined;
  assert.ok(t2Row, "observed Turn 1 tokens must still be recorded unpriced");
  assert.equal(t2Row.input, 120);
  assert.equal(t2Row.output, 40);
  assert.equal(t2Row.cost_known, 0);
  assert.equal(t2Row.cost_basis, "unpriced");
  assert.equal(t2Row.cost_usd, 0);

  // 3. Schema-repair Turn 1 omitting usage + Turn 2 with usage -> preserves Turn 2 tokens, marks billing unknown/unpriced.
  setScenario({
    sessionId: "agy-session-missing-usage-turn1",
    currentModelId: "gemini-2.5-pro",
    availableModels: ["gemini-2.5-pro"],
    tier: null,
    loginStatusOutput: "Signed in via Gemini API key (GEMINI_API_KEY).",
    turns: ["invalid_schema", "ordinary"],
    turnUsages: [
      null,
      { inputTokens: 60, outputTokens: 25, cachedReadTokens: 10, cachedWriteTokens: 5, thoughtTokens: 5, totalTokens: 100 },
    ],
  });
  const t1Req = createHeadlessRequest({
    workloadId: "wl-missing-usage-turn1",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "headless" },
  });
  const t1Events: PersonaWorkloadEvent[] = [];
  for await (const event of createHeadlessExecutor(fixture).dispatch(t1Req, AbortSignal.timeout(20_000))) {
    t1Events.push(event);
  }
  const t1Term = t1Events.at(-1)!;
  assert.equal(t1Term.type, "terminal");
  if (t1Term.type !== "terminal") throw new Error("expected terminal");
  assert.equal(t1Term.result.status, "completed");
  assert.equal(t1Term.result.billing, "unknown", "missing Turn 1 usage must fail closed to unknown");
  assert.equal(t1Term.result.usage.input_tokens, 60);
  assert.equal(t1Term.result.usage.output_tokens, 25);
  reportRepositorySpend(t1Req.execution, t1Term.result, t1Req.workloadId);
  const t1Row = openDb()
    .prepare(`SELECT input, output, cost_known, cost_basis, cost_usd FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
    .get(t1Term.result.providerRunId ?? "") as { input: number; output: number; cost_known: number; cost_basis: string; cost_usd: number } | undefined;
  assert.ok(t1Row, "observed Turn 2 tokens must still be recorded unpriced");
  assert.equal(t1Row.input, 60);
  assert.equal(t1Row.output, 25);
  assert.equal(t1Row.cost_known, 0);
  assert.equal(t1Row.cost_basis, "unpriced");
  assert.equal(t1Row.cost_usd, 0);
});

test("RPC -32000 with explicit quota exhaustion classifies as quota hold with reset hint rather than signed-out", async (t) => {
  {
    const fixture = createGitFixture(t);
    clearGeminiAuthState();

    // 1. Direct executor check: code -32000 + explicit quota message -> token_exhausted + resetAt, NOT authentication.
    setScenario({
      promptErrors: [{ code: -32000, message: "Individual quota reached. Resets in 2h 45m." }],
    });
    const events: PersonaWorkloadEvent[] = [];
    for await (const event of createHeadlessExecutor(fixture).dispatch(createHeadlessRequest(), AbortSignal.timeout(20_000))) {
      events.push(event);
    }
    const term = events.at(-1)!;
    assert.equal(term.type, "terminal");
    if (term.type !== "terminal") throw new Error("expected terminal");
    assert.equal(term.result.status, "failed");
    assert.equal(term.result.code, "provider_unavailable");
    assert.equal(term.result.providerFailure, "token_exhausted");
    assert.equal(term.result.providerAuthFailure, undefined);
    assert.ok(typeof term.result.resetAt === "number" && term.result.resetAt > Date.now());
    assert.equal(getGeminiAuthState("headless"), undefined, "quota error on -32000 must not latch signed-out auth failure");

    // 2. Serial inspector check: code -32000 + explicit quota message -> immediate quota hold with zero retries.
    setLlmConfig({ geminiTransport: "headless" });
    setInspectorConfig({ enabled: true, localReview: true, runner: "gemini", model: "gemini-4-hydrogen-low" });
    const priorAgyBin = process.env.MISSION_AGY_BIN;
    process.env.MISSION_AGY_BIN = scriptedAgyBin;
    t.after(() => {
      if (priorAgyBin === undefined) delete process.env.MISSION_AGY_BIN;
      else process.env.MISSION_AGY_BIN = priorAgyBin;
    });

    const repo = tempDir("mission-gemini-agy-32000-quota-");
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const git = (...args: string[]) =>
      execFileSync(DEFAULT_GIT_BINARY, ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
        encoding: "utf8",
      }).trim();
    git("init", "-q");
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
    git("add", ".");
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
    git("add", ".");
    const tree = git("write-tree");
    const head = git("commit-tree", tree, "-p", base, "-m", "submission");
    git("update-ref", "HEAD", head);
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    const id = "agy-32000-quota";
    const store = seed(id, repo);
    const submissionId = `submission-${id}`;
    const runId = `run-${id}`;
    await capture(store, submissionId, { repo, base, head, tree }, true, true);
    const attemptId = store.insertAttempt({
      id: `attempt-${id}`,
      submissionId,
      nodeId: "inspect",
      attempt: 1,
      state: "running",
      persona: null,
      inputFingerprint: "fp",
      now: Date.now(),
    }).id;
    const comparison = { head, mergeBase: base, baseRef: "refs/remotes/origin/main", baseTip: base, empty: false, error: null };
    openDb().prepare(`UPDATE workflow_runs SET status = 'running' WHERE id = ?`).run(runId);
    openDb().prepare(`UPDATE workflow_node_attempts SET check_run_slot = 'inspector' WHERE id = ?`).run(attemptId);
    openDb().prepare(`UPDATE workflow_submissions SET local_inspector_comparison_json = ? WHERE id = ?`).run(JSON.stringify(comparison), submissionId);

    setScenario({
      turns: ["serial"],
      launches: [
        {
          promptErrors: [{ code: -32000, message: "Individual quota reached. Resets in 2h 45m." }],
        },
      ],
    });
    const executor = new LocalPersonaWorkloadExecutor({
      materializer: WorkflowRepositoryArtifactService.forRoot(store),
      repositoryMcpBundle: realMcpBundle,
      nodeBinary: process.execPath,
      gitBinary: DEFAULT_GIT_BINARY,
      providerBinary: async () => scriptedAgyBin,
      providerEnvironment: async () => ({}),
      providers: { gemini: (launch) => runGeminiAgyRepositoryWorkload(launch) },
    });
    const review = new RepositoryReview(store, executor, () => ({
      ...DEFAULT_WORKFLOW_POLICY,
      checksEnabled: true,
      repoAllowlist: [repo],
    }));
    const sub = store.getSubmission(submissionId)!;
    const serialResult = await runSerialInspector(
      {
        automatic: true,
        context: 0,
        store,
        review,
        schedule: async (fn) => fn(),
        resolve: async () => ({
          runner: { id: "gemini", source: "config", unknown: null },
          model: { id: "gemini-4-hydrogen-low", source: "config", unsupported: null },
          effort: "low",
        }),
        signal: AbortSignal.timeout(120_000),
        authorized: () => true,
        runId,
        nodeId: "inspect",
        attemptId,
        submissionId,
        repoRoot: repo,
        round: sub.round,
        segment: sub.segment,
      },
      {
        goal: "Review change",
        previous: [],
        comparison,
        publicationTree: tree,
        timeoutMs: 120_000,
        threshold: "major",
      },
    );
    assert.equal(serialResult.kind, "incomplete", JSON.stringify(serialResult));
    if (serialResult.kind === "incomplete") {
      assert.equal(serialResult.reason, "token_exhausted");
      assert.match(serialResult.repair ?? "", /Antigravity quota is exhausted/i);
      assert.match(serialResult.repair ?? "", /Quota resets around/i);
    }
    assert.equal(readRecords().filter((r) => r.event === "spawn").length, 1, "-32000 quota error must not retry");
  }
});

test("metered repair turn streaming output before RPC error downgrades billing to unknown/unpriced and stdin EPIPE fails promptly", async (t) => {
  const fixture = createGitFixture(t);

  // 1. Turn 1 valid usage (api) -> Turn 2 streams billable output and then returns RPC -32603 ->
  //    preserves Turn 1 tokens while downgrading billing to unknown/unpriced.
  setScenario({
    sessionId: "agy-session-stream-then-rpc-err",
    currentModelId: "gemini-2.5-pro",
    availableModels: ["gemini-2.5-pro"],
    tier: null,
    loginStatusOutput: "Signed in via Gemini API key (GEMINI_API_KEY).",
    turns: ["invalid_prose"],
    promptErrors: [null, { code: -32603, message: "Internal stream failure" }],
    streamBeforePromptError: true,
  });
  const rpcErrReq = createHeadlessRequest({
    workloadId: "wl-stream-then-rpc-err",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "headless" },
  });
  const rpcErrEvents: PersonaWorkloadEvent[] = [];
  for await (const event of createHeadlessExecutor(fixture).dispatch(rpcErrReq, AbortSignal.timeout(20_000))) {
    rpcErrEvents.push(event);
  }
  const rpcErrTerm = rpcErrEvents.at(-1)!;
  assert.equal(rpcErrTerm.type, "terminal");
  if (rpcErrTerm.type !== "terminal") throw new Error("expected terminal");
  assert.equal(rpcErrTerm.result.status, "failed");
  assert.equal(rpcErrTerm.result.providerFailure, "retryable");
  assert.equal(rpcErrTerm.result.billing, "unknown", "RPC error after streamed repair output must downgrade metered billing to unknown");
  assert.equal(rpcErrTerm.result.usage?.input_tokens, 120);
  assert.equal(rpcErrTerm.result.usage?.output_tokens, 40);
  reportRepositorySpend(rpcErrReq.execution, rpcErrTerm.result, rpcErrReq.workloadId);
  const rpcErrRow = openDb()
    .prepare(`SELECT input, output, cost_known, cost_basis, cost_usd FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
    .get(rpcErrReq.workloadId) as { input: number; output: number; cost_known: number; cost_basis: string; cost_usd: number } | undefined;
  assert.ok(rpcErrRow, "Turn 1 observed tokens must still be recorded unpriced");
  assert.equal(rpcErrRow.input, 120);
  assert.equal(rpcErrRow.output, 40);
  assert.equal(rpcErrRow.cost_known, 0);
  assert.equal(rpcErrRow.cost_basis, "unpriced");
  assert.equal(rpcErrRow.cost_usd, 0);

  // 2. If agy closes stdin while keeping stdout open, stdin EPIPE must fail the transport promptly
  //    rather than hanging until the 20s workload deadline.
  setScenario({
    closeStdinAfterInitialize: true,
  });
  const startedAt = Date.now();
  const stdinReq = createHeadlessRequest({
    workloadId: "wl-stdin-epipe",
    deadline: Date.now() + 20_000,
  });
  const stdinEvents: PersonaWorkloadEvent[] = [];
  for await (const event of createHeadlessExecutor(fixture).dispatch(stdinReq, AbortSignal.timeout(20_000))) {
    stdinEvents.push(event);
  }
  const elapsedMs = Date.now() - startedAt;
  const stdinTerm = stdinEvents.at(-1)!;
  assert.equal(stdinTerm.type, "terminal");
  if (stdinTerm.type !== "terminal") throw new Error("expected terminal");
  assert.equal(stdinTerm.result.status, "failed");
  assert.notEqual(stdinTerm.result.code, "deadline", "stdin EPIPE must abort promptly before deadline");
  assert.ok(elapsedMs < 10_000, `expected prompt transport failure on closed stdin, took ${elapsedMs}ms`);
});
