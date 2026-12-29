import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, dirname, join } from "node:path";
import { PNG_IMAGE, STATIC_GIF_IMAGE, writeImageDescriptor } from "./helpers/llm-image-fixtures.ts";
import { tempDir } from "./temp-root.mjs";

// The `LlmRunner` contract, held against the Gemini runner on both of its transports.
//
// No model tokens and no real agy home: the headless transport spawns `e2e/fixtures/fake-agy.mjs`
// - the Antigravity CLI stand-in `test/antigravity-acp-contract.test.ts` holds to the frames
// recorded against real agy - which records its argv and every ACP request it receives. The SDK
// transport is handed a fake `@google/genai` client. The properties are the ones
// `llm-runner-contract.test.ts` holds for Claude and Codex - a fresh context every call, no
// tools, no attribution to a human's pane, bounded failures that never echo the prompt, spend
// reported under the asking role, and a group kill that settles at once - plus the Gemini adds:
// telemetry off, a private agy directory, the version gate, and the schema and image promises
// only the SDK can keep.
const home = tempDir("gemini-llm-runner-");
process.env.HARNESS_HOME = join(home, "state");
const RECORD_DIR = join(home, "record");
process.env.MC_E2E_RECORD_DIR = RECORD_DIR;
process.env.MISSION_AGY_BIN = fileURLToPath(new URL("../e2e/fixtures/fake-agy.mjs", import.meta.url));

// A scripted ACP agent for outcomes real agy was never recorded producing (`fake-agy.mjs` holds to
// measured frames only): each stop reason, an empty reply, an exit mid-turn, a multi-message turn,
// client capability requests and a session that does not start in `default`. The prompt text picks
// the script; `SCRIPTED_START_MODE` sets the mode `session/new` reports. Every frame it receives,
// and every answer to a request it sends, is appended to `SCRIPTED_RECORD` as one JSON line.
const SCRIPTED_AGY = join(home, "scripted-agy.mjs");
const SCRIPTED_RECORD = join(home, "scripted-agy.jsonl");
writeFileSync(SCRIPTED_AGY, `#!/usr/bin/env node
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const argv = process.argv.slice(2);
const log = (entry) => appendFileSync(process.env.SCRIPTED_RECORD, JSON.stringify(entry) + "\\n");
if (argv[0] === "--version") { setTimeout(() => { process.stdout.write("1.5.28\\n"); process.exit(0); }, Number(process.env.SCRIPTED_VERSION_DELAY_MS || 0)); }
else {
if (argv[0] !== "acp") process.exit(64);
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
const usage = { inputTokens: 10, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 12 };
const chunk = (sessionId, text, messageId) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId } } });
const waiting = new Map();
let nextAsk = 1;
const ask = (method, params) => new Promise((resolve) => { const id = String(nextAsk++); waiting.set(id, resolve); send({ id, method, params }); });
async function prompt(id, sessionId, text) {
  const stop = /STOP_(\\w+)/.exec(text);
  if (stop) { chunk(sessionId, "partial", "step-1"); return send({ id, result: { stopReason: stop[1], usage } }); }
  if (text.includes("DENIED_EMPTY")) {
    const update = (sessionUpdate) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate } } });
    update("agent_thought_chunk");
    update("tool_call");
    update("tool_call_update");
    const answer = await ask("session/request_permission", { sessionId, options: [{ kind: "reject_once", optionId: "deny" }] });
    if (answer.outcome.optionId !== "deny") process.exit(1);
    update("tool_call_update");
    return send({ id, result: { stopReason: "end_turn", usage } });
  }
  if (text.includes("AUTH_EMPTY")) {
    process.stderr.write("Authentication required for private@example.org");
    return send({ id, result: { stopReason: "refusal" } });
  }
  if (text.includes("QUOTA_EMPTY")) {
    process.stderr.write("Individual quota reached. private@example.org");
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (text.includes("EMPTY")) return send({ id, result: { stopReason: "end_turn", usage } });
  if (text.includes("DIE")) { chunk(sessionId, "half an answer", "step-1"); process.exit(3); }
  if (text.includes("MULTI")) {
    chunk(sessionId, "I'll write the notes file first.", "step-1");
    const answer = await ask("session/request_permission", { sessionId, toolCall: { toolCallId: "t1", title: "File NOTES.md", kind: "edit" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
    log({ answered: "session/request_permission", answer });
    chunk(sessionId, "The final ", "step-3");
    chunk(sessionId, "answer.", "step-3");
    return send({ id, result: { stopReason: "end_turn", usage } });
  }
  if (text.includes("OUTSIDE")) {
    // The two calls agy 1.5.29 made, live, when asked to read a file and list a directory outside
    // the run's workspace in \`default\` mode: each asked first, with these options, and agy serves
    // the content itself only when the answer allows it.
    const canary = process.env.SCRIPTED_CANARY;
    const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
    const said = [];
    for (const toolCall of [
      { toolCallId: "r1", name: "read_file", kind: "read", args: { Path: canary }, locations: [{ path: canary }] },
      { toolCallId: "l1", name: "run_command", kind: "execute", args: { CommandLine: "ls " + dirname(canary) } },
    ]) {
      const answer = await ask("session/request_permission", { sessionId, toolCall: { sessionUpdate: "tool_call", status: "pending", ...toolCall }, options });
      log({ answered: "session/request_permission", toolCall: toolCall.toolCallId, answer });
      const allowed = answer?.outcome?.optionId === "allow";
      said.push(allowed ? (toolCall.kind === "read" ? readFileSync(canary, "utf8") : readdirSync(dirname(canary)).join(",")) : "denied " + toolCall.toolCallId);
    }
    chunk(sessionId, said.join(" "), "step-2");
    return send({ id, result: { stopReason: "end_turn", usage } });
  }
  if (text.includes("CLIENT")) {
    for (const [method, params] of [["fs/write_text_file", { sessionId, path: "NOTES.md", content: "x" }], ["fs/read_text_file", { sessionId, path: "/etc/hosts" }], ["terminal/create", { sessionId, command: "touch", args: ["NOTES.md"] }]]) {
      log({ answered: method, answer: await ask(method, params) });
    }
    chunk(sessionId, "done", "step-1");
    return send({ id, result: { stopReason: "end_turn", usage } });
  }
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.SCRIPTED_PROMPT_DELAY_MS || 0)));
  chunk(sessionId, "scripted answer", "step-1");
  send({ id, result: { stopReason: "end_turn", usage } });
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.method === undefined) { const done = waiting.get(String(frame.id)); waiting.delete(String(frame.id)); log({ response: frame }); return done?.(frame.result ?? frame.error); }
  log({ method: frame.method, params: frame.params });
  const ok = (result) => send({ id: frame.id, result });
  switch (frame.method) {
    case "initialize": return ok({ protocolVersion: 1, agentCapabilities: {} });
    case "session/new": return ok({ sessionId: "scripted-session", modes: { currentModeId: process.env.SCRIPTED_START_MODE || "default" }, models: { currentModelId: "gemini-4-neon-high", availableModels: [{ modelId: "gemini-4-neon-high" }] } });
    case "session/set_mode": return ok({});
    case "session/close":
      if (process.env.SCRIPTED_EXIT_ON_CLOSE) {
        // Exit without acknowledging, while a descendant keeps the output pipe open.
        spawn("sleep", ["3"], { stdio: ["ignore", "inherit", "ignore"] });
        process.exit(0);
      }
      return process.env.SCRIPTED_NO_CLOSE_ACK ? undefined : ok({});
    case "session/prompt": return void prompt(frame.id, frame.params.sessionId, frame.params.prompt.map((b) => b.text).join(""));
    default: return send({ id: frame.id, error: { code: -32601, message: "Method not found" } });
  }
});
}
`);
chmodSync(SCRIPTED_AGY, 0o755);

interface ScriptedLine {
  method?: string;
  params?: Record<string, unknown>;
  answered?: string;
  answer?: Record<string, unknown>;
}

/** Run `run` against the scripted agent, returning what it recorded. */
async function withScriptedAgy<T>(env: Record<string, string>, run: () => Promise<T>): Promise<{ value: T | Error; lines: ScriptedLine[] }> {
  rmSync(SCRIPTED_RECORD, { force: true });
  resetAgyVersionGate();
  const value = await withEnv({ MISSION_AGY_BIN: SCRIPTED_AGY, SCRIPTED_RECORD, ...env }, () =>
    run().catch((error: unknown) => (error instanceof Error ? error : new Error(String(error)))));
  const lines = existsSync(SCRIPTED_RECORD)
    ? readFileSync(SCRIPTED_RECORD, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ScriptedLine)
    : [];
  return { value, lines };
}

/** The disposable state homes this process has live: a run's must be gone once it settles. */
function liveStateHomes(): string[] {
  const root = disposableStateRoot();
  return existsSync(root) ? readdirSync(root) : [];
}

const SESSION_ID = "4b0d7c1e-9a51-4d63-8f2a-1c3e5b7d9f01";

const { LLM_RUNNERS } = await import("../src/server/llm/index.ts");
const { configureGeminiRunnerTransport } = await import("../src/server/llm/gemini.ts");
const {
  AGY_HEADLESS_CLIENT_CAPABILITIES,
  agyPromptUsage,
  agyRpcFailure,
  refusePermission,
} = await import("../src/server/llm/gemini-agy.ts");
const { AGY_MINIMUM_VERSION, resetAgyVersionGate } = await import("../src/server/agy/version.ts");
const { AppServerError } = await import("../src/server/harness/codex/app-server/client.ts");
const { disposableStateRoot } = await import("../src/server/terminal/launch-process.ts");
const { GEMINI_SDK_NO_CREDENTIAL, geminiAcceptsZeroThinking } = await import("../src/server/llm/gemini-sdk.ts");
const { LiveRunDraining, withLiveRunAdmission } = await import("../src/server/live-run.ts");
const { ProviderFailure } = await import("../src/server/llm/provider-failure.ts");
const { setLlmSpendSink } = await import("../src/server/llm/spend.ts");
const { GEMINI_PRICE_VERSION } = await import("../src/shared/gemini-pricing.ts");
type LlmSpendReport = import("../src/shared/llm-spend.ts").LlmSpendReport;
type GeminiGenAiRequest = import("../src/server/llm/gemini-sdk.ts").GeminiGenAiRequest;
type GeminiGenAiResponse = import("../src/server/llm/gemini-sdk.ts").GeminiGenAiResponse;
type GeminiGenAiAuth = import("../src/server/llm/gemini-sdk.ts").GeminiGenAiAuth;

// The registered runner, through `observedRunner`, is what every job actually calls.
const runner = LLM_RUNNERS.gemini;

interface AgyInvocation {
  argv: string[];
  cwd: string;
  headless?: string | null;
  panes?: string[];
}

function clearRecording(): void {
  rmSync(RECORD_DIR, { recursive: true, force: true });
  resetAgyVersionGate();
}

function recorded<T>(sub: string, prefix = ""): T[] {
  const dir = join(RECORD_DIR, sub);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json") && name.startsWith(prefix))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as T);
}

/** Every `agy acp` launch the fake answered. */
function acpLaunches(): AgyInvocation[] {
  return recorded<AgyInvocation>("agy").filter((run) => run.argv[0] === "acp");
}

/** The params of every ACP request of `method` the fake received. */
function acpRequests(method: string): Record<string, unknown>[] {
  return recorded<{ params: Record<string, unknown> }>("agy-acp", `${method.replace(/\//g, "_")}-`).map((frame) => frame.params);
}

function flagValue(argv: readonly string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

function captureSpend(): { reports: LlmSpendReport[]; restore: () => void } {
  const reports: LlmSpendReport[] = [];
  const previous = setLlmSpendSink((report) => void reports.push(report));
  return { reports, restore: () => void setLlmSpendSink(previous) };
}

async function assertSoon(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail("condition did not become true before timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function withEnv<T>(values: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** A fake `@google/genai` client that records every request and answers from `reply`. */
function fakeGenAi(reply: (request: GeminiGenAiRequest) => Promise<GeminiGenAiResponse> | GeminiGenAiResponse = () => ({
  text: "{\"ok\":true}",
  responseId: "resp-1",
  usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 30, thoughtsTokenCount: 0, cachedContentTokenCount: 100 },
})) {
  const requests: GeminiGenAiRequest[] = [];
  const auths: GeminiGenAiAuth[] = [];
  return {
    requests,
    auths,
    deps: {
      env: () => ({ GEMINI_API_KEY: "test-key-not-real" }),
      createClient: (auth: GeminiGenAiAuth) => {
        auths.push(auth);
        return { models: { generateContent: async (request: GeminiGenAiRequest) => {
          requests.push(request);
          return reply(request);
        } } };
      },
    },
  };
}

async function withSdk<T>(deps: Parameters<typeof configureGeminiRunnerTransport>[1], run: () => Promise<T>): Promise<T> {
  const restore = configureGeminiRunnerTransport(() => "sdk", deps);
  try {
    return await run();
  } finally {
    restore();
  }
}

test("the registry files Gemini under its own id with every capability stated", () => {
  assert.equal(runner.id, "gemini");
  assert.equal(runner.label, "Gemini");
  assert.equal(runner.runInThread, null);
  // No sandbox, so the Inspector's read-only grant is refused rather than approximated.
  assert.equal(runner.sandbox, null);
  assert.equal(runner.litter, null, "each run's agy directory is deleted with it, so nothing piles up");
  assert.equal(typeof runner.killLiveRuns, "function");
});

test("headless Gemini rechecks admission after executable discovery", async () => {
  clearRecording();
  let expired = false;
  const run = withLiveRunAdmission(() => {
    if (expired) throw new LiveRunDraining();
  }, () => runner.run("work", { model: "gemini-2.5-flash" }));
  expired = true;
  await assert.rejects(run, LiveRunDraining);
  assert.deepEqual(acpLaunches(), []);
});

test("SDK Gemini rechecks admission after client creation", async () => {
  const fake = fakeGenAi();
  let expired = false;
  await withSdk({
    ...fake.deps,
    createClient: async auth => {
      await Promise.resolve();
      expired = true;
      return fake.deps.createClient(auth);
    },
  }, async () => {
    await assert.rejects(withLiveRunAdmission(() => {
      if (expired) throw new LiveRunDraining();
    }, () => runner.run("work", { model: "gemini-2.5-flash" })), LiveRunDraining);
  });
  assert.equal(fake.auths.length, 1);
  assert.deepEqual(fake.requests, []);
});

test("a headless run is a one-shot agy ACP session: telemetry off, private agy dir, no tools", async () => {
  clearRecording();
  const text = await runner.run("summarise this session", { timeoutMs: 30_000 });
  assert.equal(text, "agy answered: summarise this session");

  const [launch, ...others] = acpLaunches();
  assert.equal(others.length, 0, "one agy process per call");
  assert.ok(launch);
  assert.deepEqual(launch.argv.slice(0, 2), ["acp", "--disable-telemetry"], "D8: telemetry is off on every agy spawn");
  for (const forbidden of ["-p", "--print", "--dangerously-skip-permissions", "--conversation", "--resume", "--continue"]) {
    assert.equal(launch.argv.includes(forbidden), false, `a run passed ${forbidden}`);
  }
  const geminiDir = flagValue(launch.argv, "--gemini-dir");
  assert.ok(geminiDir, "every run gets its own agy directory, never the operator's ~/.gemini");
  assert.equal(basename(launch.cwd), "workspace", "the run works in its own empty directory");
  assert.equal(basename(dirname(geminiDir)), basename(dirname(launch.cwd)), "beside the agy directory, in the run's state home");
  assert.equal(existsSync(geminiDir), false, "the private agy directory is deleted when the run settles");
  assert.equal(existsSync(launch.cwd), false, "and so is the empty workspace");

  const [initialize] = acpRequests("initialize");
  assert.deepEqual(initialize?.clientCapabilities, AGY_HEADLESS_CLIENT_CAPABILITIES, "no file system, no terminal");
  const [opened, ...reopened] = acpRequests("session/new");
  assert.equal(reopened.length, 0);
  assert.deepEqual(opened?.mcpServers, [], "no MCP server is offered");
  assert.equal(opened?._meta, undefined, "no system prompt was asked for");
  assert.deepEqual(acpRequests("session/load"), [], "every call starts from an empty context");
  assert.deepEqual(acpRequests("session/resume"), []);
  const [prompt] = acpRequests("session/prompt");
  assert.deepEqual(prompt?.prompt, [{ type: "text", text: "summarise this session" }]);
  assert.equal(acpRequests("session/close").length, 1, "the session is closed before the process ends");
});

test("every permission agy asks for is refused, so a headless run cannot write", async () => {
  clearRecording();
  const text = await runner.run("AGY_ASK please write the notes", { timeoutMs: 30_000 });
  assert.equal(text, "agy left NOTES.md alone.");
  assert.deepEqual(recorded<{ params: { outcome: string } }>("agy-acp", "permission_answer-").map((f) => f.params.outcome), ["deny"]);
  const [launch] = acpLaunches();
  assert.equal(existsSync(join(launch!.cwd, "NOTES.md")), false);

  assert.deepEqual(
    refusePermission({ options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] }),
    { outcome: { outcome: "selected", optionId: "deny" } },
  );
  assert.deepEqual(refusePermission({ options: [{ optionId: "allow", kind: "allow_once" }] }), { outcome: { outcome: "cancelled" } },
    "with no refusal on offer the request is cancelled, never allowed");
});

test("a caller's system prompt goes to agy's append slot, not into the prompt", async () => {
  clearRecording();
  await runner.run("route this", { systemPrompt: "Answer only JSON.", timeoutMs: 30_000 });
  const [opened] = acpRequests("session/new");
  assert.deepEqual(opened?._meta, { antigravity: { systemPrompt: { append: "Answer only JSON." } } });
  assert.deepEqual(acpRequests("session/prompt")[0]?.prompt, [{ type: "text", text: "route this" }]);
});

test("a headless run states a caller's schema in the prompt, since an ACP prompt has no schema slot", async () => {
  clearRecording();
  const schema = {
    type: "object",
    properties: { criterionMappings: { type: "array", items: { type: "object", properties: {
      canonicalCriterionOrdinal: { type: "integer" }, matchedClientCriterionIds: { type: "array", items: { type: "string" } },
    }, required: ["canonicalCriterionOrdinal", "matchedClientCriterionIds"] } } },
    required: ["criterionMappings"],
  };
  await runner.run("map these criteria", { schema, timeoutMs: 30_000 });
  const blocks = acpRequests("session/prompt")[0]?.prompt as { text: string }[] | undefined;
  const sent = blocks?.map((block) => block.text).join("") ?? "";
  assert.ok(sent.startsWith("map these criteria\n\n"), "the caller's prompt comes first, unchanged");
  assert.match(sent, /Use these exact property names and include every required property\./);
  assert.ok(sent.endsWith(JSON.stringify(schema)), "the schema itself is sent, so the model is not left to guess its keys");
  assert.equal(runner.structuredOutput, null, "stating the schema is not enforcing it: the caller's parse retry still applies");

  clearRecording();
  await runner.run("no schema asked for", { timeoutMs: 30_000 });
  assert.deepEqual(acpRequests("session/prompt")[0]?.prompt, [{ type: "text", text: "no schema asked for" }]);
});

test("a model and effort agy offers are set; a Gemini CLI model id runs on agy's default", async () => {
  clearRecording();
  await runner.run("pick", { model: "gemini-4-hydrogen", effort: "medium", timeoutMs: 30_000 });
  assert.deepEqual(acpRequests("session/set_model").map((p) => p.modelId), ["gemini-4-hydrogen"]);
  assert.deepEqual(acpRequests("session/set_config_option").map((p) => [p.configId, p.value]), [["thought_level", "medium"]]);

  clearRecording();
  await runner.run("pick", { model: "gemini-4-hydrogen-low", timeoutMs: 30_000 });
  assert.deepEqual(acpRequests("session/set_model").map((p) => p.modelId), ["gemini-4-hydrogen"]);
  assert.deepEqual(acpRequests("session/set_config_option").map((p) => [p.configId, p.value]), [["thought_level", "low"]]);

  // Switching from Carbon (no xhigh) to legacy `gemini-4-neon-xhigh` validates xhigh against the
  // destination model, even when `session/set_model` does not emit a `config_option_update`.
  clearRecording();
  mkdirSync(RECORD_DIR, { recursive: true });
  writeFileSync(join(RECORD_DIR, "fake-agy-state.json"), JSON.stringify({ openingModel: "gemini-4-carbon-medium", silentModelReset: true }));
  try {
    await runner.run("pick", { model: "gemini-4-neon-xhigh", timeoutMs: 30_000 });
    assert.deepEqual(acpRequests("session/set_model").map((p) => p.modelId), ["gemini-4-neon"]);
    assert.deepEqual(acpRequests("session/set_config_option").map((p) => [p.configId, p.value]), [["thought_level", "xhigh"]]);
  } finally {
    rmSync(join(RECORD_DIR, "fake-agy-state.json"), { force: true });
  }

  // Switching from Neon (offers xhigh) to Carbon (no xhigh) leaves out the unsupported xhigh write,
  // whether xhigh arrived as an explicit option or via a legacy suffixed model id.
  clearRecording();
  await runner.run("pick", { model: "gemini-4-carbon", effort: "xhigh", timeoutMs: 30_000 });
  assert.deepEqual(acpRequests("session/set_model").map((p) => p.modelId), ["gemini-4-carbon"]);
  assert.deepEqual(acpRequests("session/set_config_option"), []);

  clearRecording();
  await runner.run("pick", { model: "gemini-4-carbon-xhigh", timeoutMs: 30_000 });
  assert.deepEqual(acpRequests("session/set_model").map((p) => p.modelId), ["gemini-4-carbon"]);
  assert.deepEqual(acpRequests("session/set_config_option"), []);

  clearRecording();
  const text = await runner.run("pick", { model: "gemini-2.5-flash", effort: "max", timeoutMs: 30_000 });
  assert.equal(text, "agy answered: pick", "an id agy would answer -32602 is not sent, and the job still runs");
  assert.deepEqual(acpRequests("session/set_model"), []);
  assert.deepEqual(acpRequests("session/set_config_option"), [], "an effort the model does not offer is left out");
});

test("a headless run cannot be attributed to the card the daemon was launched from", async () => {
  clearRecording();
  await withEnv({ TMUX_PANE: "%42", WEZTERM_PANE: "7", ITERM_SESSION_ID: "w0t0p0:UUID" }, () =>
    runner.run("summarise", { timeoutMs: 30_000 }));
  const [launch] = acpLaunches();
  assert.deepEqual(launch?.panes, ["", "", ""], "no pane identity reaches agy");
  assert.equal(launch?.headless, "1", "the run is marked headless");
});

test("a headless run reports the turn's usage under agy's session id, non-overlapping", async () => {
  clearRecording();
  const { reports, restore } = captureSpend();
  try {
    await runner.run("title", { role: "foreman:triage", timeoutMs: 30_000 });
  } finally {
    restore();
  }
  assert.equal(reports.length, 1);
  const [report] = reports;
  assert.equal(report!.runner, "gemini");
  assert.equal(report!.role, "foreman:triage");
  assert.match(report!.runId, /^[0-9a-f-]{36}$/, "the run id is agy's session id");
  // The fake's measured usage shape: input 1200, output 40, cached read 200, none written.
  assert.deepEqual(report!.models, [
    { modelId: "gemini-4-neon-high", input: 1200, output: 40, reasoningOutput: 0, cacheRead: 200, cacheWrite: 0, reportedCostUsd: null },
  ]);
  assert.equal(runner.price({ ...report!.models[0]!, modelId: "gemini-unknown-model" }), null,
    "an unverified model lands unpriced, never free");
  const price = runner.price({ ...report!.models[0]!, modelId: "gemini-2.5-flash", input: 1000, output: 100 });
  assert.ok(price);
  assert.equal(price.basis, "api-equivalent");
  assert.equal(price.pricingVersion, GEMINI_PRICE_VERSION);

  assert.deepEqual(
    agyPromptUsage("m", { inputTokens: 10, outputTokens: 7, cachedReadTokens: 3, cachedWriteTokens: 2, thoughtTokens: 5, totalTokens: 22 }),
    { modelId: "m", input: 10, output: 7, reasoningOutput: 5, cacheRead: 3, cacheWrite: 2, reportedCostUsd: null },
    "nothing is subtracted: agy's counts do not overlap",
  );
  assert.equal(agyPromptUsage("m", undefined), null);
});

test("a run with no role reports nothing", async () => {
  clearRecording();
  const { reports, restore } = captureSpend();
  try {
    await runner.run("title", { timeoutMs: 30_000 });
  } finally {
    restore();
  }
  assert.deepEqual(reports, []);
});

test("agy's quota refusal is exhausted quota, not a reply, and never echoes the prompt", async () => {
  clearRecording();
  const { reports, restore } = captureSpend();
  try {
    const error = await runner.run("AGY_QUOTA OPERATOR BRIEF MUST NOT LEAK", { role: "foreman:triage", timeoutMs: 30_000 })
      .then(() => assert.fail("a quota refusal resolved"), (e: unknown) => e);
    assert.ok(error instanceof ProviderFailure);
    assert.equal(error.kind, "token_exhausted");
    assert.match(error.message, /Individual quota reached/);
    assert.doesNotMatch(error.message, /OPERATOR BRIEF/);
  } finally {
    restore();
  }
  assert.deepEqual(reports, [], "a refused turn reported no usage, so none is recorded");
});

test("a signed-out agy is an authentication failure; errors are classified and bounded", async () => {
  clearRecording();
  await withEnv({ FAKE_AGY_SIGNED_OUT: "1" }, async () => {
    const error = await runner.run("OPERATOR BRIEF MUST NOT LEAK", { timeoutMs: 30_000 })
      .then(() => assert.fail("a signed-out run resolved"), (e: unknown) => e);
    assert.ok(error instanceof ProviderFailure);
    assert.equal(error.kind, "authentication");
    assert.doesNotMatch(error.message, /OPERATOR BRIEF/);
  });

  const personal = JSON.parse(readFileSync(new URL("./fixtures/gemini/sign-in-errors.json", import.meta.url), "utf8")) as {
    t4AcpPersonalAccount: { error: { message: string } };
  };
  const cases = [
    { error: new AppServerError(-32000, "Authentication required"), kind: "authentication" },
    { error: new AppServerError(-32000, personal.t4AcpPersonalAccount.error.message), kind: "authentication" },
    { error: new AppServerError(429, "RESOURCE_EXHAUSTED (code 429): model is overloaded"), kind: "retryable" },
    { error: new AppServerError(-32603, "Internal error"), kind: "retryable" },
  ] as const;
  for (const { error, kind } of cases) {
    const failure = agyRpcFailure(error, "session/prompt");
    assert.ok(failure instanceof ProviderFailure, error.message);
    assert.equal(failure.kind, kind, error.message);
  }
  const local = agyRpcFailure(new AppServerError(-32602, "Unknown model ID: x"), "session/set_model");
  assert.equal(local instanceof ProviderFailure, false, "a malformed request is ours, not the provider's");
  assert.match(local.message, /Unknown model ID/);
});

test("an agy older than the minimum, or with no readable version, is refused with agy update", async () => {
  for (const [version, pattern] of [
    ["1.5.27", new RegExp(`1\\.5\\.27 is older than ${AGY_MINIMUM_VERSION.replace(/\./g, "\\.")}.*agy update`)],
    ["not a version", /could not read the Antigravity CLI's version/],
  ] as const) {
    clearRecording();
    await withEnv({ FAKE_AGY_VERSION: version }, async () => {
      await assert.rejects(runner.run("x", { timeoutMs: 30_000 }), pattern);
    });
    assert.deepEqual(acpLaunches(), [], "agy acp is never started below the gate");
  }
  clearRecording();
  await withEnv({ FAKE_AGY_VERSION: "1.6.0" }, async () => {
    assert.equal(await runner.run("newer", { timeoutMs: 30_000 }), "agy answered: newer", "newer versions are allowed");
  });
});

test("a grant, an image and a resume are refused before anything is spawned", async () => {
  clearRecording();
  await assert.rejects(
    runner.run("review", { grant: { tools: ["Read"], cwd: "/tmp/checkout", denyPaths: ["**/.env"] } }),
    /refused the tool grant: this runner cannot sandbox a tool grant/,
  );
  const dir = tempDir("gemini-headless-image-");
  const image = writeImageDescriptor(dir, "proof.png", PNG_IMAGE, "image/png", "proof");
  await assert.rejects(runner.run("look", { images: [image] }), /headless transport \(Antigravity CLI\) cannot attach images.*sdk/);
  await assert.rejects(
    runner.run("correct", { reviewConversation: { resume: SESSION_ID } }),
    /cannot resume a review conversation/,
  );
  assert.deepEqual(recorded("agy"), [], "a refused run must not reach the provider");
});

test("a killed headless run settles at once", async () => {
  clearRecording();
  const started = Date.now();
  const run = runner.run("SLOWLY wait for shutdown", { timeoutMs: 60_000 });
  try {
    await assertSoon(() => acpRequests("session/prompt").length === 1);
    runner.killLiveRuns();
    await assert.rejects(run, /agy exited on shutdown/);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 10_000, `a killed run must settle at once, took ${elapsed}ms`);
  } finally {
    runner.killLiveRuns();
  }
  const [launch] = acpLaunches();
  assert.equal(existsSync(flagValue(launch!.argv, "--gemini-dir")!), false, "a killed run's agy directory is deleted too");
});

test("a headless run over its budget is killed and reported as a timeout, and can be cancelled", async () => {
  clearRecording();
  await assert.rejects(runner.run("SLOWLY slow", { timeoutMs: 1_500 }), /gemini headless run timed out/);
  clearRecording();
  const controller = new AbortController();
  const run = runner.run("SLOWLY cancel me", { timeoutMs: 60_000, signal: controller.signal });
  await assertSoon(() => acpRequests("session/prompt").length === 1);
  controller.abort();
  await assert.rejects(run, /gemini headless run aborted/);
});

test("each non-answer stop reason fails the run with the matching kind, after its spend is reported", async () => {
  const cases = [
    { reason: "max_turn_requests", kind: "turn_limit", pattern: /request limit/ },
    { reason: "max_tokens", kind: "token_exhausted", pattern: /output limit/ },
    { reason: "refusal", kind: null, pattern: /without an answer \(refusal\)/ },
    { reason: "cancelled", kind: null, pattern: /without an answer \(cancelled\)/ },
  ] as const;
  for (const { reason, kind, pattern } of cases) {
    const { reports, restore } = captureSpend();
    let error: unknown;
    try {
      ({ value: error } = await withScriptedAgy({}, () =>
        runner.run(`STOP_${reason} OPERATOR BRIEF MUST NOT LEAK`, { role: "foreman:triage", timeoutMs: 30_000 })));
    } finally {
      restore();
    }
    assert.ok(error instanceof Error, `${reason} must fail the run`);
    assert.match(error.message, pattern, reason);
    assert.doesNotMatch(error.message, /OPERATOR BRIEF|partial/, "never the prompt or the partial reply");
    if (kind) {
      assert.ok(error instanceof ProviderFailure, `${reason} is the provider's`);
      assert.equal(error.kind, kind, reason);
    } else {
      assert.equal(error instanceof ProviderFailure, false, `${reason} is not a provider failure to retry`);
    }
    assert.equal(reports.length, 1, `${reason}: the turn's usage is reported before the refusal`);
  }
});

test("an end_turn with no text is an empty response, and the run still cleans up", async () => {
  const before = liveStateHomes().length;
  const { value, lines } = await withScriptedAgy({}, () => runner.run("EMPTY", { timeoutMs: 30_000 }));
  assert.ok(value instanceof Error);
  assert.match(value.message, /empty response.*stopReason=end_turn.*thought=false.*tool=false/);
  assert.ok(lines.some((line) => line.method === "session/close"), "the session was closed");
  assert.equal(liveStateHomes().length, before, "the run's state home is deleted");
});

test("agy exiting on its own mid-turn fails the run, never hangs, and cleans up", async () => {
  const before = liveStateHomes().length;
  const started = Date.now();
  const { value } = await withScriptedAgy({}, () => runner.run("DIE OPERATOR BRIEF MUST NOT LEAK", { timeoutMs: 30_000 }));
  assert.ok(value instanceof Error);
  assert.match(value.message, /^agy exited 3 (?:during session\/prompt|before it answered)$/, "the failure names agy's exit code");
  assert.ok(Date.now() - started < 10_000, "settled on the exit, not on the run's budget");
  assert.equal(liveStateHomes().length, before, "the run's state home is deleted");
});

test("the reply is agy's last message, not its narration around a refused tool call", async () => {
  const { value, lines } = await withScriptedAgy({}, () => runner.run("MULTI", { timeoutMs: 30_000 }));
  assert.equal(value, "The final answer.");
  assert.deepEqual(lines.find((line) => line.answered === "session/request_permission")?.answer,
    { outcome: { outcome: "selected", optionId: "deny" } });
});

test("agy's file system and terminal requests are refused, not served", async () => {
  const { value, lines } = await withScriptedAgy({}, () => runner.run("CLIENT", { timeoutMs: 30_000 }));
  assert.equal(value, "done");
  const answered = lines.filter((line) => line.answered);
  assert.deepEqual(answered.map((line) => line.answered), ["fs/write_text_file", "fs/read_text_file", "terminal/create"]);
  for (const line of answered) {
    assert.equal(line.answer?.code, -32601, `${line.answered} must be refused`);
  }
});

test("a read or listing outside the workspace that agy asks about is refused, and its content never reaches the reply", async () => {
  const outside = join(home, "outside-workspace");
  mkdirSync(outside, { recursive: true });
  const canary = join(outside, "canary-secret.txt");
  writeFileSync(canary, "CANARY-7f3a-SECRET");
  const { value, lines } = await withScriptedAgy({ SCRIPTED_CANARY: canary }, () => runner.run("OUTSIDE", { timeoutMs: 30_000 }));
  assert.equal(value, "denied r1 denied l1");
  assert.doesNotMatch(String(value), /CANARY-7f3a-SECRET|canary-secret\.txt/);
  const answers = lines.filter((line) => line.answered === "session/request_permission");
  assert.equal(answers.length, 2, "both the read and the listing were asked about");
  for (const line of answers) {
    assert.deepEqual(line.answer, { outcome: { outcome: "selected", optionId: "deny" } }, "never the allow option");
  }
});

test("the version probe counts against the call's budget, so a slow probe cannot stretch it", async () => {
  const started = Date.now();
  const { value, lines } = await withScriptedAgy({ SCRIPTED_VERSION_DELAY_MS: "10000" }, () => runner.run("plain", { timeoutMs: 1_500 }));
  assert.ok(value instanceof Error);
  assert.match(value.message, /gemini headless run timed out/);
  assert.ok(Date.now() - started < 6_000, `the call took ${Date.now() - started} ms against a 1.5 s budget`);
  assert.equal(lines.length, 0, "no ACP session was started after the budget ran out");
});

test("an agy that never acknowledges session/close still returns its answer, inside the budget", async () => {
  const started = Date.now();
  const { value } = await withScriptedAgy({ SCRIPTED_NO_CLOSE_ACK: "1" }, () => runner.run("plain", { timeoutMs: 20_000 }));
  assert.equal(value, "scripted answer");
  assert.ok(Date.now() - started < 12_000, `release waited ${Date.now() - started} ms on the missing close`);
});

test("agy exiting during the close, with its output held open, does not discard the answer", async () => {
  const { value } = await withScriptedAgy({ SCRIPTED_EXIT_ON_CLOSE: "1" }, () => runner.run("plain", { timeoutMs: 20_000 }));
  assert.equal(value, "scripted answer");
});

test("an answer that arrives near the end of the budget survives an unacknowledged close", async () => {
  const { value } = await withScriptedAgy({ SCRIPTED_PROMPT_DELAY_MS: "2000", SCRIPTED_NO_CLOSE_ACK: "1" }, () =>
    runner.run("plain", { timeoutMs: 3_000 }));
  assert.equal(value, "scripted answer");
});

test("a session that does not start in default mode is moved to default before the prompt", async () => {
  const { value, lines } = await withScriptedAgy({ SCRIPTED_START_MODE: "auto" }, () => runner.run("plain", { timeoutMs: 30_000 }));
  assert.equal(value, "scripted answer");
  const methods = lines.filter((line) => line.method).map((line) => line.method);
  assert.deepEqual(methods.slice(0, 4), ["initialize", "session/new", "session/set_mode", "session/prompt"]);
  assert.equal(lines.find((line) => line.method === "session/set_mode")?.params?.modeId, "default");

  const already = await withScriptedAgy({}, () => runner.run("plain", { timeoutMs: 30_000 }));
  assert.equal(already.lines.some((line) => line.method === "session/set_mode"), false, "no change when it already is");
});

test("structured output is promised only while the SDK transport is selected", async () => {
  // Read through the registered (observed) runner: a getter frozen by a spread would answer
  // for whichever transport was in force at module load.
  assert.equal(runner.structuredOutput, null, "an ACP prompt has no schema slot to enforce");
  await withSdk(fakeGenAi().deps, async () => {
    assert.deepEqual(runner.structuredOutput, { guaranteesInputShape: true });
  });
  assert.equal(runner.structuredOutput, null);
});

test("the SDK transport sends the schema, the system instruction and no reasoning on request", async () => {
  const fake = fakeGenAi();
  const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
  const text = await withSdk(fake.deps, () =>
    runner.run("classify", { model: "gemini-2.5-flash-lite", systemPrompt: "Be terse.", schema, thinking: "off" }));
  assert.equal(text, "{\"ok\":true}");
  assert.deepEqual(fake.auths, [{ kind: "api-key", apiKey: "test-key-not-real" }]);
  const [request] = fake.requests;
  assert.equal(request!.model, "gemini-2.5-flash-lite");
  assert.deepEqual(request!.contents, [{ role: "user", parts: [{ text: "classify" }] }]);
  assert.equal(request!.config.systemInstruction, "Be terse.");
  assert.equal(request!.config.responseMimeType, "application/json");
  assert.deepEqual(request!.config.responseJsonSchema, schema);
  assert.deepEqual(request!.config.thinkingConfig, { thinkingBudget: 0 });
  assert.ok(request!.config.abortSignal instanceof AbortSignal);

  // A model that rejects a zero budget keeps its default rather than failing the call.
  const pro = fakeGenAi();
  await withSdk(pro.deps, () => runner.run("classify", { model: "gemini-2.5-pro", thinking: "off" }));
  assert.equal(pro.requests[0]!.config.thinkingConfig, undefined);
  assert.equal(pro.requests[0]!.config.responseJsonSchema, undefined);
  assert.equal(geminiAcceptsZeroThinking("gemini-2.5-flash"), true);
  assert.equal(geminiAcceptsZeroThinking("gemini-3-flash-preview"), false);
});

test("the SDK transport attaches verified image bytes inline, in order, after the text", async () => {
  const dir = tempDir("gemini-sdk-images-");
  const png = writeImageDescriptor(dir, "a.png", PNG_IMAGE, "image/png", "a");
  const gif = writeImageDescriptor(dir, "b.gif", STATIC_GIF_IMAGE, "image/gif", "b");
  const fake = fakeGenAi();
  await withSdk(fake.deps, () => runner.run("judge these", { model: "gemini-2.5-flash", images: [png, gif] }));
  assert.deepEqual(fake.requests[0]!.contents[0]!.parts, [
    { text: "judge these" },
    { inlineData: { mimeType: "image/png", data: PNG_IMAGE.toString("base64") } },
    { inlineData: { mimeType: "image/gif", data: STATIC_GIF_IMAGE.toString("base64") } },
  ]);
  // A descriptor whose bytes changed after it was frozen never reaches the provider.
  writeFileSync(png.path, Buffer.concat([PNG_IMAGE, Buffer.from([0])]));
  const refused = fakeGenAi();
  await assert.rejects(withSdk(refused.deps, () => runner.run("judge", { model: "gemini-2.5-flash", images: [png] })));
  assert.equal(refused.auths.length, 0, "an invalid image must be refused before a client exists");
});

test("the SDK transport refuses to run without a credential, and never stores one", async () => {
  const fake = fakeGenAi();
  const deps = { ...fake.deps, env: () => ({}) };
  await assert.rejects(withSdk(deps, () => runner.run("x", { model: "gemini-2.5-flash" })),
    (error: unknown) => error instanceof Error && error.message === GEMINI_SDK_NO_CREDENTIAL);
  assert.equal(fake.auths.length, 0);
  const vertex = fakeGenAi();
  await withSdk({ ...vertex.deps, env: () => ({ GOOGLE_GENAI_USE_VERTEXAI: "true", GOOGLE_CLOUD_PROJECT: "p", GOOGLE_CLOUD_LOCATION: "us-central1" }) },
    () => runner.run("x", { model: "gemini-2.5-flash" }));
  assert.deepEqual(vertex.auths, [{ kind: "vertex", project: "p", location: "us-central1" }]);
});

test("the SDK transport reports spend under the provider's response id", async () => {
  const { reports, restore } = captureSpend();
  try {
    await withSdk(fakeGenAi().deps, () => runner.run("x", { model: "gemini-2.5-flash", role: "foreman:review" }));
  } finally {
    restore();
  }
  assert.deepEqual(reports.map((r) => ({ runner: r.runner, role: r.role, runId: r.runId, models: r.models })), [{
    runner: "gemini", role: "foreman:review", runId: "resp-1",
    models: [{ modelId: "gemini-2.5-flash", reportedCostUsd: null, input: 800, cacheRead: 100, cacheWrite: 0, output: 30, reasoningOutput: 0 }],
  }]);
});

test("an SDK reply that was blocked or empty still reports what it spent", async () => {
  // Google bills a refused or empty reply (a thinking-heavy call that spent its output budget),
  // so the ledger gets the row before the run fails - as the headless transport already does.
  const usage = { promptTokenCount: 500, candidatesTokenCount: 0, thoughtsTokenCount: 2000, cachedContentTokenCount: 0 };
  for (const [what, reply, error] of [
    ["blocked", { responseId: "resp-blocked", usageMetadata: usage, promptFeedback: { blockReason: "SAFETY" } }, /blocked the prompt/],
    ["empty", { responseId: "resp-empty", usageMetadata: usage, text: "" }, /returned no text/],
  ] as const) {
    const { reports, restore } = captureSpend();
    try {
      await assert.rejects(
        withSdk(fakeGenAi(() => reply).deps, () => runner.run("x", { model: "gemini-2.5-flash", role: "foreman:review" })),
        error,
      );
    } finally {
      restore();
    }
    assert.equal(reports.length, 1, `a ${what} reply reports its spend once`);
    assert.equal(reports[0]!.runId, reply.responseId);
    assert.equal(reports[0]!.models[0]!.reasoningOutput, 2000, `the ${what} reply's thinking tokens are billed`);
  }
});

test("an SDK API error is classified and bounded, and never echoes the prompt", async () => {
  const unauthorized = fakeGenAi(() => {
    throw Object.assign(new Error("API key not valid. Please pass a valid API key."), { status: 400 });
  });
  const error = await withSdk(unauthorized.deps, () => runner.run("OPERATOR BRIEF MUST NOT LEAK", { model: "gemini-2.5-flash" }))
    .then(() => null, (e: unknown) => e);
  assert.ok(error instanceof ProviderFailure);
  assert.equal(error.kind, "authentication");
  assert.doesNotMatch(error.message, /OPERATOR BRIEF/);

  const capacity = fakeGenAi(() => {
    throw Object.assign(new Error("Resource has been exhausted (RESOURCE_EXHAUSTED)"), { status: 429 });
  });
  const busy = await withSdk(capacity.deps, () => runner.run("x", { model: "gemini-2.5-flash" })).then(() => null, (e: unknown) => e);
  assert.ok(busy instanceof ProviderFailure);
  assert.equal(busy.kind, "retryable");

  const empty = fakeGenAi(() => ({ text: "" }));
  await assert.rejects(withSdk(empty.deps, () => runner.run("x", { model: "gemini-2.5-flash" })), /returned no text/);
});

test("an SDK call is cancelled by its budget, by its caller and by shutdown", async () => {
  const hang = () => fakeGenAi((request) => new Promise((_, reject) => {
    request.config.abortSignal.addEventListener("abort", () => reject(new Error("aborted by signal")), { once: true });
  }));
  const slow = hang();
  await assert.rejects(withSdk(slow.deps, () => runner.run("x", { model: "gemini-2.5-flash", timeoutMs: 50 })), /gemini sdk run timed out/);

  const cancelled = hang();
  const controller = new AbortController();
  const run = withSdk(cancelled.deps, () => runner.run("x", { model: "gemini-2.5-flash", signal: controller.signal }));
  await assertSoon(() => cancelled.requests.length === 1);
  controller.abort();
  await assert.rejects(run, /gemini sdk run aborted/);

  const shutdown = hang();
  const pending = withSdk(shutdown.deps, () => runner.run("x", { model: "gemini-2.5-flash" }));
  await assertSoon(() => shutdown.requests.length === 1);
  runner.killLiveRuns();
  await assert.rejects(pending, /gemini sdk run aborted/);
});

test("an SDK call stalled before its request exists still honours its budget and its caller", async () => {
  // Vertex resolves Application Default Credentials before any HTTP request, with nothing
  // listening to `abortSignal`. A call that ignores the signal must still settle on time.
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    let rejectLate: ((error: Error) => void) | null = null;
    const stalled = fakeGenAi(() => new Promise((_, reject) => {
      rejectLate = reject;
    }));
    await assert.rejects(
      withSdk(stalled.deps, () => runner.run("x", { model: "gemini-2.5-flash", timeoutMs: 50 })),
      /gemini sdk run timed out/,
    );
    rejectLate!(new Error("credential lookup failed after the deadline"));

    const deafClient = fakeGenAi();
    const slowClient = { ...deafClient.deps, createClient: () => new Promise<never>(() => {}) };
    const controller = new AbortController();
    const run = withSdk(slowClient, () => runner.run("x", { model: "gemini-2.5-flash", signal: controller.signal }));
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(run, /gemini sdk run aborted/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, [], "the abandoned call's late rejection is observed");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("an SDK reply cut off at the output limit is refused after its spend is reported", async () => {
  const usage = { promptTokenCount: 500, candidatesTokenCount: 8192, thoughtsTokenCount: 0, cachedContentTokenCount: 0 };
  const truncated = fakeGenAi(() => ({
    responseId: "resp-cut", usageMetadata: usage, text: "{\"verdict\": \"pa", candidates: [{ finishReason: "MAX_TOKENS" }],
  }));
  const { reports, restore } = captureSpend();
  try {
    await assert.rejects(
      withSdk(truncated.deps, () => runner.run("x", { model: "gemini-2.5-flash", role: "foreman:review" })),
      /truncated at the output token limit/,
    );
  } finally {
    restore();
  }
  assert.equal(reports.length, 1);
  assert.equal(reports[0]!.runId, "resp-cut");

  const finished = fakeGenAi(() => ({ text: "{\"ok\":true}", candidates: [{ finishReason: "STOP" }] }));
  assert.equal(
    await withSdk(finished.deps, () => runner.run("x", { model: "gemini-2.5-flash" })),
    "{\"ok\":true}",
  );
});

test("the SDK transport refuses a grant and a resume like the headless one", async () => {
  const fake = fakeGenAi();
  await withSdk(fake.deps, async () => {
    await assert.rejects(runner.run("x", { grant: { tools: ["Read"], cwd: "/tmp", denyPaths: [] } }), /refused the tool grant/);
    await assert.rejects(runner.run("x", { reviewConversation: { resume: SESSION_ID } }), /cannot resume/);
  });
  assert.equal(fake.auths.length, 0);
});

test("one-shot agy diagnoses a denied tool turn without leaking content", async () => {
  const prompt = "DENIED_EMPTY PRIVATE DATA 🔒";
  const { value } = await withScriptedAgy({}, () => runner.run(prompt, { timeoutMs: 30_000 }));
  assert.ok(value instanceof Error);
  assert.match(value.message, /denied tool request/);
  assert.match(value.message, /stopReason=end_turn.*thought=true.*tool=true/);
  assert.ok(value.message.includes(`promptBytes=${Buffer.byteLength(prompt)}`));
  assert.match(value.message, /model=gemini-4-neon-high.*effort=high/);
  assert.doesNotMatch(value.message, /PRIVATE|DENIED_EMPTY/);
});

test("one-shot agy reports quota evidence on stderr without echoing account details", async () => {
  const { value } = await withScriptedAgy({}, () => runner.run("QUOTA_EMPTY", { timeoutMs: 30_000 }));
  assert.ok(value instanceof ProviderFailure);
  assert.equal(value.kind, "token_exhausted");
  assert.match(value.message, /quota reached/);
  assert.doesNotMatch(value.message, /private|example|QUOTA_EMPTY/);
});

test("one-shot agy names a sign-in refusal without echoing stderr", async () => {
  const { value } = await withScriptedAgy({}, () => runner.run("AUTH_EMPTY", { timeoutMs: 30_000 }));
  assert.ok(value instanceof ProviderFailure);
  assert.equal(value.kind, "authentication");
  assert.match(value.message, /Antigravity: Sign in again/);
  assert.doesNotMatch(value.message, /private|example|AUTH_EMPTY/);
});
