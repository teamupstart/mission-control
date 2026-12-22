// Explicit opt-in executable feasibility gate. Claude/Codex probes, `--gemini-sdk --localhost-fixture`,
// and `--gemini-headless --scripted-fixture` use local fixtures; `--gemini-sdk` and `--gemini-headless`
// without fixture flags exercise live Gemini API / Antigravity CLI endpoints.
import { execFileSync, spawn } from "node:child_process";
import { providerJsonSchema } from "../src/server/llm/json-schema.ts";
import { assertStrictJsonSchema } from "../test/helpers/strict-json-schema.ts";
import { Codex } from "@openai/codex-sdk";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import {
  initializeExecutableEnvironment,
  locateExecutable,
} from "../src/server/executables/locator.ts";
import { processLifetime } from "../src/server/platform/process-lifetime.ts";
import { LocalPersonaWorkloadExecutor } from "../src/server/workflows/persona-workload/executor.ts";
import { repositoryProviderEnvironment } from "../src/server/workflows/persona-workload/credentials.ts";
import {
  REPOSITORY_PROVIDERS,
  REPOSITORY_TOOL_NAMES,
  runCodexRepositoryWorkload,
} from "../src/server/workflows/persona-workload/providers.ts";
import {
  INSPECTOR_UNIT_CAPABILITY,
  PersonaWorkloadProviderResultSchema,
  PersonaWorkloadResultSchema,
  REPOSITORY_HISTORY_POLICY_V1,
  REPOSITORY_DEFAULT_BUDGETS,
  REPOSITORY_OPERATION_IDS,
} from "../src/shared/repository-access.ts";

await initializeExecutableEnvironment();

function flagValue(flag) {
  const index = process.argv.indexOf(flag);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
  return value;
}

const BUNDLED_PROVIDER_WORKER = resolve("dist/repository-mcp/provider.mjs");
const BUNDLED_REPOSITORY_MCP = resolve("dist/repository-mcp/server.mjs");

function isProcessAlive(pid) {
  if (!pid || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function createProbeRepositoryFixture(gitBinary, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const git = (...args) =>
    execFileSync(gitBinary, args, {
      cwd: root,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.test",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.test",
      },
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  await writeFile(join(root, "file.txt"), "one\ntwo\n");
  await writeFile(join(root, ".env"), "SECRET=fixture-denied\n");
  git("add", "file.txt");
  git("commit", "-qm", "fixture");
  const head = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  const blob = git("rev-parse", "HEAD:file.txt");
  const snapshotDigest = "a".repeat(64);
  const descriptor = {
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
    retainedBlobBytes: 8,
    worktree: [
      { path: "file.txt", kind: "file", blob, binary: false, classifications: ["committed"] },
      { path: ".env", kind: "file", blob: null, binary: false, classifications: ["untracked", "sensitive_denied"] },
    ],
    index: [],
  };
  return { root, descriptor, snapshotDigest, objectDirectory: join(root, ".git") };
}

function createBundledProviderWorkerRunner({ extraEnv = () => ({}), onSpawn } = {}) {
  const useGroups = process.platform !== "win32";
  return (launch) =>
    new Promise((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [BUNDLED_PROVIDER_WORKER], {
        ...(useGroups ? processLifetime.treeRootOptions : {}),
        cwd: launch.cwd,
        env: {
          ...launch.env,
          ...extraEnv(launch),
          MISSION_GEMINI_LOCAL_INSPECTOR_TEST: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      onSpawn?.(child.pid ?? null);
      const stdoutChunks = [];
      const stderrChunks = [];
      let killTimer;
      const onAbort = () => {
        if (child.pid) {
          try {
            processLifetime.signalTree(child.pid, "SIGTERM");
          } catch {
            try {
              child.kill("SIGTERM");
            } catch {}
          }
          killTimer = setTimeout(() => {
            if (child.pid && isProcessAlive(child.pid)) {
              try {
                processLifetime.signalTree(child.pid, "SIGKILL");
              } catch {}
            }
          }, 2_000);
          killTimer.unref?.();
        }
      };
      launch.signal.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
      child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
      child.on("error", (err) => {
        if (killTimer) clearTimeout(killTimer);
        launch.signal.removeEventListener("abort", onAbort);
        rejectRun(err);
      });
      child.on("close", (code, sig) => {
        if (killTimer) clearTimeout(killTimer);
        launch.signal.removeEventListener("abort", onAbort);
        if (useGroups && child.pid && child.pid > 1) {
          try {
            processLifetime.signalTree(child.pid, launch.signal.aborted ? "SIGKILL" : "SIGTERM");
          } catch {}
        }
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        if (launch.signal.aborted) {
          rejectRun(new Error("aborted"));
          return;
        }
        if (code !== 0) {
          rejectRun(new Error(`Bundled provider worker exited with code=${code} signal=${sig}: ${stderr}`));
          return;
        }
        try {
          const parsed = PersonaWorkloadResultSchema.parse(JSON.parse(stdout));
          if (parsed.status !== "completed") {
            rejectRun(new Error(`Bundled provider worker failed: ${parsed.diagnostic ?? parsed.code}`));
            return;
          }
          resolveRun({
            verdict: parsed.result.verdict,
            usage: parsed.usage,
            ...(parsed.providerRunId ? { providerRunId: parsed.providerRunId } : {}),
            ...(parsed.actualModel ? { actualModel: parsed.actualModel } : {}),
            ...(parsed.billing ? { billing: parsed.billing } : {}),
          });
        } catch (err) {
          rejectRun(err);
        }
      });
      child.stdin.end(
        JSON.stringify({ request: launch.request, binary: launch.binary, mcp: launch.mcp }),
      );
    });
}

function buildProbeWorkloadRequest({
  workloadId,
  submissionId,
  runId,
  transport,
  model,
  prompt,
  snapshotDigest,
  inspectorUnit,
}) {
  return {
    version: 1,
    workloadId,
    attemptId: `${workloadId}-attempt`,
    submissionId,
    idempotencyKey: workloadId,
    accounting: { callId: workloadId, runId, purpose: "inspector_review", attempt: 1 },
    execution: { provider: "gemini", model, transport, effort: "low" },
    prompt,
    images: [],
    artifact: { locator: "fixture", digest: snapshotDigest },
    policy: { version: 1, operations: REPOSITORY_OPERATION_IDS },
    budgets: REPOSITORY_DEFAULT_BUDGETS,
    deadline: Date.now() + 120_000,
    cancellationGeneration: 1,
    requiredCapability: "repository_evidence_v1",
    ...(inspectorUnit ? { inspectorUnit } : {}),
  };
}

function createProbeExecutor({ fixture, gitBinary, providerBinary, providerEnvironment, workerRunner }) {
  let released = 0;
  const executor = new LocalPersonaWorkloadExecutor({
    materializer: {
      materialize: async (identity) => ({
        identity,
        descriptor: fixture.descriptor,
        objectDirectory: fixture.objectDirectory,
        release: async () => {
          released++;
        },
      }),
    },
    repositoryMcpBundle: BUNDLED_REPOSITORY_MCP,
    nodeBinary: process.execPath,
    gitBinary,
    providerBinary,
    providerEnvironment,
    providers: { gemini: workerRunner },
  });
  return { executor, leasesReleased: () => released };
}

async function runCompletedProbeWorkload(executor, request, assertResult) {
  const events = [];
  for await (const event of executor.dispatch(request, AbortSignal.timeout(120_000))) {
    events.push(event);
  }
  const terminal = events.at(-1);
  assert.equal(terminal?.type, "terminal");
  assert.equal(terminal.result.status, "completed", JSON.stringify(terminal));
  assertResult?.(terminal.result);
  return {
    queries: events.filter((e) => e.type === "repository_query").length,
    actualModel: terminal.result.actualModel,
    billing: terminal.result.billing,
    usage: terminal.result.usage,
    resultKind: terminal.result.result.kind,
  };
}

async function runGeminiSdkProbe() {
  const gitBinary = (await locateExecutable("git"))?.path;
  assert.ok(gitBinary, "git must be installed");
  const useLocalhostFixture = process.argv.includes("--localhost-fixture");
  const model = flagValue("--model") ?? process.env.MISSION_GEMINI_PROBE_MODEL ?? "gemini-2.5-pro";
  const priorGate = process.env.MISSION_GEMINI_LOCAL_INSPECTOR_TEST;
  process.env.MISSION_GEMINI_LOCAL_INSPECTOR_TEST = "1";

  const fixture = await createProbeRepositoryFixture(gitBinary, "repository-provider-gemini-sdk-");
  let server;
  try {
    let endpoint = null;
    if (useLocalhostFixture) {
      let step = 0;
      server = createServer(async (req, res) => {
        let raw = "";
        for await (const part of req) raw += part;
        const body = raw ? JSON.parse(raw) : {};
        step++;
        const isStage2 = Boolean(body?.generationConfig?.responseJsonSchema);
        const promptText = JSON.stringify(body?.contents ?? []);
        const isSerial = promptText.includes("INSPECTOR_UNIT_PROBE");
        let candidateParts;
        if (!isStage2 && Array.isArray(body?.contents) && body.contents.length === 1) {
          candidateParts = [
            {
              functionCall: {
                name: "read",
                args: isSerial
                  ? { path: "file.txt", unit: "byte", start: 0, length: 1 }
                  : { path: "file.txt", start: 0, length: 5 },
              },
            },
          ];
        } else if (!isStage2) {
          candidateParts = [{ text: "Inspection complete." }];
        } else if (isSerial) {
          const handleMatch = /"evidenceHandleId":"([0-9a-f-]{36})"/.exec(promptText);
          candidateParts = [
            {
              text: JSON.stringify({
                result: {
                  kind: "inspector_unit_v1",
                  verdict: {
                    version: 1,
                    unitId: "b".repeat(64),
                    summary: "Fixture serial review",
                    saturated: false,
                    items: [
                      {
                        id: "c".repeat(64),
                        assessment: "Verified file.txt byte anchor.",
                        evidence: handleMatch ? handleMatch[1] : "00000000-0000-4000-8000-000000000000",
                        confirmed: [],
                      },
                    ],
                    interactions: [],
                    findings: [],
                    resolved: [],
                    gaps: [],
                  },
                },
              }),
            },
          ];
        } else {
          candidateParts = [
            {
              text: JSON.stringify({
                result: {
                  kind: "inspector_verdict",
                  verdict: {
                    summary: "Fixture ordinary review",
                    findings: [],
                    resolved: [],
                  },
                },
              }),
            },
          ];
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            responseId: `fixture-gem-${step}`,
            // Exercise a valid returned modelVersion distinct from the requested model on the
            // ordinary probe while leaving the serial probe on the requested-model fallback.
            ...(isSerial ? {} : { modelVersion: "models/gemini-2.5-flash" }),
            candidates: [{ finishReason: "STOP", content: { role: "model", parts: candidateParts } }],
            usageMetadata: {
              promptTokenCount: 100,
              cachedContentTokenCount: 10,
              candidatesTokenCount: 25,
              thoughtsTokenCount: 5,
              totalTokenCount: 130,
            },
          }),
        );
      });
      await new Promise((yes, no) => {
        server.once("error", no);
        server.listen(0, "127.0.0.1", yes);
      });
      endpoint = `http://127.0.0.1:${server.address().port}`;
    }

    const workerRunner = createBundledProviderWorkerRunner({
      extraEnv: () => (useLocalhostFixture ? { GOOGLE_GEMINI_BASE_URL: endpoint } : {}),
    });
    const { executor, leasesReleased } = createProbeExecutor({
      fixture,
      gitBinary,
      providerBinary: async () => "",
      providerEnvironment: (provider, privateHome, review) =>
        useLocalhostFixture
          ? Promise.resolve({ GEMINI_API_KEY: "fixture-gemini-sdk-key" })
          : repositoryProviderEnvironment(provider, privateHome, review),
      workerRunner,
    });

    const assertSdkResult = (expectedActualModel) => (result) => {
      assert.equal(result.billing, "api");
      assert.equal(typeof result.actualModel, "string");
      assert.ok(result.actualModel.trim().length > 0, "actualModel must be a non-empty model id");
      assert.equal(result.actualModel.startsWith("models/"), false, "actualModel must be normalized");
      if (expectedActualModel !== undefined) {
        assert.equal(result.actualModel, expectedActualModel);
      }
    };

    const ordinary = await runCompletedProbeWorkload(
      executor,
      buildProbeWorkloadRequest({
        workloadId: "probe-gemini-sdk-ordinary",
        submissionId: "submission-gemini-probe",
        runId: "run-gemini-probe",
        transport: "sdk",
        model,
        prompt: "Use the read tool on file.txt, then return a clean inspector_verdict JSON with summary, empty findings, and empty resolved.",
        snapshotDigest: fixture.snapshotDigest,
      }),
      assertSdkResult(useLocalhostFixture ? "gemini-2.5-flash" : undefined),
    );
    assert.ok(ordinary.queries >= 1, "ordinary review must record at least one verified repository query");

    const unitId = "b".repeat(64);
    const itemId = "c".repeat(64);
    const serial = await runCompletedProbeWorkload(
      executor,
      buildProbeWorkloadRequest({
        workloadId: "probe-gemini-sdk-serial",
        submissionId: "submission-gemini-probe",
        runId: "run-gemini-probe",
        transport: "sdk",
        model,
        prompt: [
          "INSPECTOR_UNIT_PROBE",
          `Unit id: ${unitId}. Assignment item id: ${itemId}.`,
          "Call repository read on file.txt with unit=\"byte\", start=0, length=1, record its evidenceHandleId in items[0].evidence, and return an inspector_unit_v1 verdict with empty findings, interactions, resolved, and gaps.",
        ].join("\n"),
        snapshotDigest: fixture.snapshotDigest,
        inspectorUnit: {
          capability: INSPECTOR_UNIT_CAPABILITY,
          operation: "d".repeat(64),
          unitId,
          generation: 1,
          role: "single",
        },
      }),
      assertSdkResult(useLocalhostFixture ? model : undefined),
    );
    assert.ok(serial.queries >= 1, "serial review must record at least one verified repository query");
    assert.equal(leasesReleased(), 2);

    console.log(
      JSON.stringify({
        provider: "gemini",
        transport: "sdk",
        mode: useLocalhostFixture ? "localhost-fixture" : "live",
        workerBundle: "dist/repository-mcp/provider.mjs",
        model,
        ordinary,
        serial,
        leasesReleased: leasesReleased(),
      }),
    );
  } finally {
    if (priorGate === undefined) delete process.env.MISSION_GEMINI_LOCAL_INSPECTOR_TEST;
    else process.env.MISSION_GEMINI_LOCAL_INSPECTOR_TEST = priorGate;
    if (server) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
    await rm(fixture.root, { recursive: true, force: true });
  }
}

async function runGeminiHeadlessProbe() {
  const gitBinary = (await locateExecutable("git"))?.path;
  assert.ok(gitBinary, "git must be installed");
  const useScriptedFixture = process.argv.includes("--scripted-fixture");
  const agyBinary = useScriptedFixture ? null : (await locateExecutable("agy"))?.path;
  if (!useScriptedFixture) {
    assert.ok(agyBinary, "agy must be installed for live --gemini-headless probe");
  }
  const model = flagValue("--model") ?? process.env.MISSION_GEMINI_PROBE_MODEL ?? "gemini-4-hydrogen-low";
  const priorGate = process.env.MISSION_GEMINI_LOCAL_INSPECTOR_TEST;
  process.env.MISSION_GEMINI_LOCAL_INSPECTOR_TEST = "1";

  const fixture = await createProbeRepositoryFixture(gitBinary, "repository-provider-gemini-headless-");
  try {
    let binaryPath = agyBinary;
    if (useScriptedFixture) {
      binaryPath = join(fixture.root, "scripted-agy.mjs");
      await writeFile(
        binaryPath,
        `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const argv = process.argv.slice(2);
if (argv[0] === "--version") { process.stdout.write("1.6.1\\n"); process.exit(0); }
if (argv[0] === "login") { process.stdout.write("Signed in as fixture@example.test (Google OAuth).\\n"); process.exit(0); }
if (argv[0] !== "acp") process.exit(64);
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
const waiting = new Map();
let nextAsk = 1;
const ask = (method, params) => new Promise((res) => { const id = String(nextAsk++); waiting.set(id, res); send({ id, method, params }); });
let mcpProc = null;
let mcpNextId = 1;
const mcpWaiting = new Map();
function startMcp(spec) {
  const env = Object.fromEntries((spec.env || []).map((e) => [e.name, e.value]));
  mcpProc = spawn(spec.command, spec.args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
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
  return new Promise((res) => {
    const id = mcpNextId++;
    mcpWaiting.set(id, res);
    mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
  });
}
async function stopMcp() {
  if (!mcpProc) return;
  const proc = mcpProc;
  mcpProc = null;
  if (proc.exitCode === null && proc.signalCode === null) {
    proc.stdin.end();
    await new Promise((res) => {
      const timer = setTimeout(() => { proc.kill("SIGKILL"); res(); }, 2000);
      proc.once("exit", () => { clearTimeout(timer); res(); });
    });
  }
}
const usage = { inputTokens: 90, outputTokens: 25, cachedReadTokens: 10, cachedWriteTokens: 0, thoughtTokens: 5, totalTokens: 125 };
const chunk = (sessionId, text, messageId) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId } } });
const opts = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
let cancelled = false;
async function handlePrompt(id, sessionId, text) {
  await mcpCall("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "scripted-agy", version: "1.6.1" } });
  mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n");
  if (text.includes("CANCEL_PROBE")) {
    const allowed = await ask("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "cancel-read", name: "call_mcp_tool", kind: "execute", title: "MCP Tool read", args: { ServerName: "repository", ToolName: "read", Arguments: { path: "file.txt", start: 0, length: 5 } } },
      options: opts,
    });
    if (allowed?.outcome?.optionId !== "allow") throw new Error("expected repository read during cancel probe");
    await mcpCall("tools/call", { name: "read", arguments: { path: "file.txt", start: 0, length: 5 } });
    await new Promise((res) => setTimeout(res, 15_000));
    if (!cancelled) send({ id, result: { stopReason: "cancelled" } });
    return;
  }
  const isSerial = text.includes("INSPECTOR_UNIT_PROBE");
  // Verify non-repository ask is denied while repository read is allowed.
  const denied = await ask("session/request_permission", {
    sessionId,
    toolCall: { toolCallId: "deny-1", name: "read_file", kind: "read", title: "Read outside", args: { Path: "/etc/hosts" } },
    options: opts,
  });
  if (denied?.outcome?.optionId !== "deny") throw new Error("expected non-repository read to be denied");
  const readArgs = isSerial
    ? { path: "file.txt", unit: "byte", start: 0, length: 1 }
    : { path: "file.txt", start: 0, length: 5 };
  const allowed = await ask("session/request_permission", {
    sessionId,
    toolCall: { toolCallId: "repo-1", name: "call_mcp_tool", kind: "execute", title: "MCP Tool read", args: { ServerName: "repository", ToolName: "read", Arguments: readArgs } },
    options: opts,
  });
  if (allowed?.outcome?.optionId !== "allow") throw new Error("expected repository read to be allowed");
  const toolRes = await mcpCall("tools/call", { name: "read", arguments: readArgs });
  const payload = JSON.parse(toolRes.result.content[0].text);
  const handleId = payload.items?.[0]?.evidenceHandleId;
  const reply = isSerial
    ? {
        result: {
          kind: "inspector_unit_v1",
          verdict: {
            version: 1,
            unitId: "${"b".repeat(64)}",
            summary: "Scripted headless serial review",
            saturated: false,
            items: [{ id: "${"c".repeat(64)}", assessment: "Verified file.txt byte anchor.", evidence: handleId, confirmed: [] }],
            interactions: [],
            findings: [],
            resolved: [],
            gaps: [],
          },
        },
      }
    : {
        result: {
          kind: "inspector_verdict",
          verdict: { summary: "Scripted headless ordinary review", findings: [], resolved: [] },
        },
      };
  chunk(sessionId, JSON.stringify(reply), "step-1");
  send({ id, result: { stopReason: "end_turn", usage } });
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
  const ok = (result) => send({ id: frame.id, result });
  switch (frame.method) {
    case "initialize":
      return ok({ protocolVersion: 1, agentInfo: { name: "Scripted ACP", version: "1.6.1" }, agentCapabilities: { _meta: { antigravity: { tier: true } } } });
    case "session/new":
      if (frame.params?.mcpServers?.[0]) startMcp(frame.params.mcpServers[0]);
      return ok({
        sessionId: "scripted-headless-session",
        modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
        models: { currentModelId: "gemini-4-hydrogen-low", availableModels: [{ modelId: "gemini-4-hydrogen-low" }] },
        _meta: { antigravity: { tier: { id: "g1-ultra-tier", name: "Google AI Ultra" } } },
      });
    case "session/set_model": return ok({});
    case "session/set_mode": return ok({});
    case "session/set_config_option": return ok({});
    case "session/cancel":
      cancelled = true;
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
  void stopMcp().then(() => process.exit(0));
});
`,
      );
      await chmod(binaryPath, 0o755);
    }

    let lastWorkerPid = null;
    const workerRunner = createBundledProviderWorkerRunner({
      onSpawn: (pid) => {
        lastWorkerPid = pid;
      },
    });
    const { executor, leasesReleased } = createProbeExecutor({
      fixture,
      gitBinary,
      providerBinary: async () => binaryPath,
      providerEnvironment: (provider, privateHome, review) =>
        useScriptedFixture
          ? Promise.resolve({})
          : repositoryProviderEnvironment(provider, privateHome, review),
      workerRunner,
    });

    const assertHeadlessResult = (result) => {
      assert.ok(
        ["quota-only", "api", "unknown"].includes(result.billing),
        `unexpected billing: ${String(result.billing)}`,
      );
      assert.equal(typeof result.actualModel, "string");
      assert.ok(result.actualModel.trim().length > 0, "actualModel must be non-empty");
    };

    const ordinary = await runCompletedProbeWorkload(
      executor,
      buildProbeWorkloadRequest({
        workloadId: "probe-gemini-headless-ordinary",
        submissionId: "submission-gemini-headless-probe",
        runId: "run-gemini-headless-probe",
        transport: "headless",
        model,
        prompt: "You MUST first call the repository MCP read tool on file.txt and include its exact text in the summary field, then return a clean inspector_verdict JSON with empty findings and empty resolved.",
        snapshotDigest: fixture.snapshotDigest,
      }),
      assertHeadlessResult,
    );
    assert.ok(ordinary.queries >= 1, "ordinary review must record at least one verified repository query");

    const unitId = "b".repeat(64);
    const itemId = "c".repeat(64);
    const serial = await runCompletedProbeWorkload(
      executor,
      buildProbeWorkloadRequest({
        workloadId: "probe-gemini-headless-serial",
        submissionId: "submission-gemini-headless-probe",
        runId: "run-gemini-headless-probe",
        transport: "headless",
        model,
        prompt: [
          "INSPECTOR_UNIT_PROBE",
          `Unit id: ${unitId}. Assignment item id: ${itemId}.`,
          "Call repository MCP read on file.txt with unit=\"byte\", start=0, length=1, record its evidenceHandleId in items[0].evidence, and return an inspector_unit_v1 verdict with empty findings, interactions, resolved, and gaps.",
        ].join("\n"),
        snapshotDigest: fixture.snapshotDigest,
        inspectorUnit: {
          capability: INSPECTOR_UNIT_CAPABILITY,
          operation: "d".repeat(64),
          unitId,
          generation: 1,
          role: "single",
        },
      }),
      assertHeadlessResult,
    );
    assert.ok(serial.queries >= 1, "serial review must record at least one verified repository query");

    // Verify in-turn cancellation synchronized on observable repository_query activity during
    // an active ACP session/prompt, confirming process-tree cleanup and lease release.
    const cancelController = new AbortController();
    const cancelEvents = [];
    let queriesBeforeCancel = 0;
    const cancelSafetyTimer = setTimeout(() => cancelController.abort(), 45_000);
    cancelSafetyTimer.unref?.();
    try {
      for await (const event of executor.dispatch(
        buildProbeWorkloadRequest({
          workloadId: "probe-gemini-headless-cancel",
          submissionId: "submission-gemini-headless-probe",
          runId: "run-gemini-headless-probe",
          transport: "headless",
          model,
          prompt: [
            "CANCEL_PROBE",
            "Step 1: Call the repository MCP read tool on file.txt.",
            "Step 2: Call git_log and git_status on the repository.",
            "Step 3: Write a thorough multi-paragraph architectural analysis before returning an inspector_verdict JSON.",
          ].join("\n"),
          snapshotDigest: fixture.snapshotDigest,
        }),
        cancelController.signal,
      )) {
        cancelEvents.push(event);
        if (event.type === "repository_query" && !cancelController.signal.aborted) {
          queriesBeforeCancel++;
          cancelController.abort();
        }
      }
    } finally {
      clearTimeout(cancelSafetyTimer);
    }
    const cancelTerminal = cancelEvents.at(-1);
    assert.ok(
      queriesBeforeCancel >= 1,
      "cancellation probe must observe at least one active-prompt repository_query before aborting",
    );
    assert.equal(cancelTerminal?.type, "terminal");
    assert.equal(cancelTerminal.result.status, "failed");
    assert.equal(cancelTerminal.result.code, "cancelled");
    assert.equal(isProcessAlive(lastWorkerPid), false, "cancelled provider worker process must have exited");
    assert.equal(leasesReleased(), 3);

    console.log(
      JSON.stringify({
        provider: "gemini",
        transport: "headless",
        mode: useScriptedFixture ? "scripted-fixture" : "live",
        workerBundle: "dist/repository-mcp/provider.mjs",
        model,
        ordinary,
        serial,
        cancel: {
          status: cancelTerminal.result.status,
          code: cancelTerminal.result.code,
          queriesBeforeCancel,
          inTurnCancel: true,
          workerExited: !isProcessAlive(lastWorkerPid),
        },
        leasesReleased: leasesReleased(),
      }),
    );
  } finally {
    if (priorGate === undefined) delete process.env.MISSION_GEMINI_LOCAL_INSPECTOR_TEST;
    else process.env.MISSION_GEMINI_LOCAL_INSPECTOR_TEST = priorGate;
    await rm(fixture.root, { recursive: true, force: true });
  }
}

if (process.argv.includes("--gemini-sdk")) {
  await runGeminiSdkProbe();
  process.exit(0);
}

if (process.argv.includes("--gemini-headless")) {
  await runGeminiHeadlessProbe();
  process.exit(0);
}

const providers = process.argv.includes("--codex-only") ? ["codex"] : ["claude", "codex"];
const binaries = Object.fromEntries(
  await Promise.all(
    [...providers, "git"].map(async (name) => {
      const binary = await locateExecutable(name);
      assert.ok(binary, `${name} must be installed`);
      return [name, binary.path];
    }),
  ),
);
const verdict = {
  verdict: "pass",
  summary: "Fixture review",
  approvalDetails: { reason: "Fixture tools returned", evidence: [] },
  confidence: 1,
};
const modelResult = { result: { kind: "persona_verdict", verdict } };
const expectedSchema = providerJsonSchema(PersonaWorkloadProviderResultSchema);
assertStrictJsonSchema(expectedSchema, "repository provider result");
const view = {
  version: 1,
  snapshotDigest: "a".repeat(64),
  policyVersion: 1,
  objectView: "fixture",
  head: null,
  base: null,
  indexTree: "0".repeat(40),
  worktreeTree: "0".repeat(40),
  historyPolicy: REPOSITORY_HISTORY_POLICY_V1,
  retainedRevisions: [],
  frontier: [],
  retainedCommitCount: 0,
  retainedBlobBytes: 0,
  worktree: [],
  index: [],
};
function sse(res, events) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
  );
}
for (const provider of providers)
  for (const cancel of process.argv.includes("--cancel-only") ? [true] : [false, true]) {
    const root = await mkdtemp(join(tmpdir(), "repository-provider-proof-"));
    const data = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGP4z8DA8B+MgBgAHfAD/dPQfSYAAAAASUVORK5CYII=",
      "base64",
    );
    const image = join(root, "proof.png");
    await writeFile(image, data);
    const git = (...args) =>
      execFileSync(binaries.git, args, {
        cwd: root,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: root,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "Fixture",
          GIT_AUTHOR_EMAIL: "fixture@example.test",
          GIT_COMMITTER_NAME: "Fixture",
          GIT_COMMITTER_EMAIL: "fixture@example.test",
        },
        encoding: "utf8",
      }).trim();
    git("init", "-q");
    await writeFile(join(root, "file.txt"), "one\ntwo\n");
    git("add", "file.txt");
    git("commit", "-qm", "fixture");
    const head = git("rev-parse", "HEAD"),
      tree = git("rev-parse", "HEAD^{tree}"),
      blob = git("rev-parse", "HEAD:file.txt");
    const descriptor = {
      ...view,
      head,
      indexTree: tree,
      worktreeTree: tree,
      retainedRevisions: [{ id: head, tree, parents: [] }],
      retainedCommitCount: 1,
      retainedBlobBytes: 8,
      worktree: [
        {
          path: "file.txt",
          kind: "file",
          blob,
          binary: false,
          classifications: ["committed"],
        },
      ],
      index: [],
    };
    const queries = [
      { name: "read", input: { path: "file.txt", start: 1, length: 1 } },
      {
        name: "read",
        input: { path: "file.txt", unit: "byte", start: 1, length: 3 },
      },
      { name: "git_diff", input: { pair: "base_head" } },
      { name: "read", input: { path: ".env" } },
    ];
    let calls = 0,
      sawImage = false,
      released = false;
    const controller = new AbortController();
    let execution;
    const server = createServer(async (req, res) => {
      try {
        let raw = "";
        for await (const part of req) raw += part;
        if (!raw) {
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        const body = JSON.parse(raw);
        if (!req.url.includes("responses") && !req.url.includes("messages")) {
          res.end("{}");
          return;
        }
        sawImage ||= JSON.stringify(body).includes(
          provider === "codex" ? '"input_image"' : '"image"',
        );
        if (cancel) {
          controller.abort();
          res.destroy();
          return;
        }
        if (provider === "claude") {
          const resultTool = body.tools.find(
            (tool) => tool.name === "StructuredOutput",
          );
          if (resultTool)
            assertStrictJsonSchema(
              resultTool.input_schema,
              "Claude outgoing result schema",
            );
          const names = body.tools
            .map((t) => t.name)
            .filter(
              (n) =>
                n !== "StructuredOutput" && n !== "DeferredToolPlaceholder",
            );
          assert.deepEqual(
            [...new Set(names)].sort(),
            [...REPOSITORY_TOOL_NAMES].sort(),
          );
          const name = queries[calls]
            ? "mcp__repository__" + queries[calls].name
            : "StructuredOutput";
          const input = queries[calls]?.input ?? modelResult;
          calls++;
          sse(res, [
            {
              type: "message_start",
              message: {
                id: `m${calls}`,
                type: "message",
                role: "assistant",
                model: body.model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 1 },
              },
            },
            {
              type: "content_block_start",
              index: 0,
              content_block: {
                type: "tool_use",
                id: `t${calls}`,
                name,
                input: {},
              },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: {
                type: "input_json_delta",
                partial_json: JSON.stringify(input),
              },
            },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: "tool_use", stop_sequence: null },
              usage: { output_tokens: 1 },
            },
            { type: "message_stop" },
          ]);
        } else {
          assertStrictJsonSchema(
            body.text?.format?.schema,
            "Codex outgoing result schema",
          );
          const item =
            calls++ === 0
              ? {
                  type: "custom_tool_call",
                  id: "ct1",
                  call_id: "c1",
                  name: "exec",
                  namespace: "functions",
                  input: `if(typeof tools.apply_patch!=="undefined"||JSON.stringify(ALL_TOOLS.map(t=>t.name).sort())!==${JSON.stringify(JSON.stringify([...REPOSITORY_TOOL_NAMES].sort()))})throw Error("Unexpected callable inventory " + JSON.stringify(ALL_TOOLS.map(t=>t.name).sort()));text({native:typeof tools.apply_patch,inventory:ALL_TOOLS.map(t=>t.name)});${queries.map((q) => `text(await tools.mcp__repository__${q.name}(${JSON.stringify(q.input)}));`).join("")}`,
                }
              : {
                  type: "message",
                  id: "final",
                  role: "assistant",
                  status: "completed",
                  phase: "final_answer",
                  content: [
                    {
                      type: "output_text",
                      text: JSON.stringify(modelResult),
                      annotations: [],
                    },
                  ],
                };
          if (calls === 2) {
            const outputs = JSON.stringify(
              body.input.filter((i) => i.type === "custom_tool_call_output"),
            );
            assert.match(outputs, /undefined/);
            for (const name of REPOSITORY_TOOL_NAMES)
              assert.ok(outputs.includes(name), name);
            assert.match(outputs, /denied_path/);
          }
          sse(res, [
            { type: "response.output_item.added", output_index: 0, item },
            { type: "response.output_item.done", output_index: 0, item },
            {
              type: "response.completed",
              response: {
                id: `r${calls}`,
                status: "completed",
                output: [item],
                usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
              },
            },
          ]);
        }
      } catch (error) {
        console.error(error);
        controller.abort();
        res.destroy();
      }
    });
    try {
      await new Promise((yes, no) => {
        server.once("error", no);
        server.listen(0, "127.0.0.1", yes);
      });
      const endpoint = `http://127.0.0.1:${server.address().port}`;
      execution = new LocalPersonaWorkloadExecutor({
        materializer: {
          materialize: async (identity) => ({
            identity,
            descriptor,
            objectDirectory: join(root, ".git"),
            release: async () => {
              released = true;
            },
          }),
        },
        repositoryMcpBundle: resolve("dist/repository-mcp/server.mjs"),
        nodeBinary: process.execPath,
        gitBinary: binaries.git,
        providerBinary: async () => binaries[provider],
        providerEnvironment: async () => ({}),
        providers: {
          ...REPOSITORY_PROVIDERS,
          [provider]: (launch) =>
            provider === "codex"
              ? runCodexRepositoryWorkload(launch, {
                  createClient: (options) =>
                    new Codex({
                      ...options,
                      baseUrl: endpoint + "/v1",
                      apiKey: "fixture",
                    }),
                })
              : REPOSITORY_PROVIDERS.claude({
                  ...launch,
                  env: {
                    ...launch.env,
                    ANTHROPIC_BASE_URL: endpoint,
                    ANTHROPIC_API_KEY: "fixture",
                  },
                }),
        },
      });
      const request = {
        version: 1,
        workloadId: "proof",
        attemptId: "attempt",
        submissionId: "submission",
        idempotencyKey: "proof",
        accounting: {
          callId: "call",
          runId: "run",
          purpose: "persona_review",
          attempt: 1,
        },
        persona: {
          sourcePersonaId: "fixture",
          sourceRevision: 1,
          name: "Fixture",
          description: "",
          guidanceMarkdown: "Fixture",
          runner: provider,
          model: null,
        },
        execution: {
          provider,
          model: provider === "codex" ? "gpt-6-sol" : "claude-sonnet-4-6",
        },
        prompt:
          "Use repository glob and read, then give the structured verdict.",
        images: [
          {
            id: "proof",
            path: image,
            mimeType: "image/png",
            bytes: data.length,
            sha256: createHash("sha256").update(data).digest("hex"),
          },
        ],
        artifact: { locator: "fixture", digest: view.snapshotDigest },
        policy: { version: 1, operations: REPOSITORY_OPERATION_IDS },
        budgets: REPOSITORY_DEFAULT_BUDGETS,
        deadline: Date.now() + 45000,
        cancellationGeneration: 1,
        requiredCapability: "repository_evidence_v1",
      };
      const events = [];
      for await (const event of execution.dispatch(request, controller.signal))
        events.push(event);
      const terminal = events.at(-1);
      assert.equal(terminal.type, "terminal");
      assert.equal(
        terminal.result.status,
        cancel ? "failed" : "completed",
        JSON.stringify(terminal),
      );
      if (cancel) assert.equal(terminal.result.code, "cancelled");
      else {
        assert.equal(
          events.filter((e) => e.type === "repository_query").length,
          4,
        );
        assert.deepEqual(terminal.result.result.verdict, verdict);
      }
      if (!cancel) {
        const ranges = events
          .filter((e) => e.type === "repository_query")
          .flatMap((e) => e.audit.handles.map((h) => h.range));
        assert.deepEqual(ranges, [
          { kind: "line", startLine: 2, endLineExclusive: 3 },
          { kind: "byte", startByte: 1, endByteExclusive: 4, encoding: "raw" },
          {
            kind: "diff",
            oldStartLine: 1,
            oldEndLineExclusive: 1,
            newStartLine: 1,
            newEndLineExclusive: 3,
          },
        ]);
      }
      assert.ok(sawImage, "native image input reached the fixture provider");
      assert.ok(released);
      console.log(
        JSON.stringify({
          provider,
          version: execFileSync(binaries[provider], ["--version"], { encoding: "utf8" }).trim(),
          cancel,
          imagePreserved: sawImage,
          modelRequests: calls,
          auditQueries: events.filter((e) => e.type === "repository_query")
            .length,
          terminal: terminal.result.status,
          leaseReleased: released,
        }),
      );
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await rm(root, { recursive: true, force: true });
    }
  }
