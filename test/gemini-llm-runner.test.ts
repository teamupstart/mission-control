import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { PNG_IMAGE, STATIC_GIF_IMAGE, writeImageDescriptor } from "./helpers/llm-image-fixtures.ts";
import { tempDir } from "./temp-root.mjs";

// The `LlmRunner` contract, held against the Gemini runner on both of its transports.
//
// No model tokens and no real `~/.gemini`: the headless transport spawns a fake `gemini`
// shell script that records what a provider would see (argv, cwd, stdin, the environment and
// the settings files it was pointed at), and the SDK transport is handed a fake
// `@google/genai` client. The properties are the ones `llm-runner-contract.test.ts` holds for
// Claude and Codex - a fresh context every call, no tools, no attribution to a human's pane,
// bounded failures that never echo the prompt, spend reported under the asking role, and a
// group kill that settles at once - plus the two Gemini adds: the schema and image promises
// only the SDK can keep.
const home = tempDir("gemini-llm-runner-");
process.env.HARNESS_HOME = join(home, "state");
// Never the host's: the litter path and anything else that derives from the Gemini home.
process.env.GEMINI_CLI_HOME = join(home, "gemini-home");

const RUN_ARGS = join(home, "args");
const RUN_CWD = join(home, "cwd");
const RUN_ENV = join(home, "env");
const RUN_STDIN = join(home, "stdin");
const RUN_SETTINGS = join(home, "settings");
const RUN_SYSTEM_MD = join(home, "system-md");
const RUN_ORPHAN_READY = join(home, "orphan-ready");
const RUN_HOLD_FIFO = join(home, "hold-fifo");
execFileSync("mkfifo", [RUN_HOLD_FIFO]);
Object.assign(process.env, {
  RUN_ARGS, RUN_CWD, RUN_ENV, RUN_STDIN, RUN_SETTINGS, RUN_SYSTEM_MD, RUN_ORPHAN_READY, RUN_HOLD_FIFO,
  RUN_NODE: process.execPath,
});

// An administrator's system settings, which the headless override must keep.
const ADMIN_SETTINGS = join(home, "admin-system-settings.json");
writeFileSync(ADMIN_SETTINGS, JSON.stringify({
  security: { auth: { enforcedType: "oauth-personal" } },
  tools: { sandbox: false, core: ["run_shell_command"] },
}));
process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = ADMIN_SETTINGS;

const SESSION_ID = "4b0d7c1e-9a51-4d63-8f2a-1c3e5b7d9f01";
const SUCCESS = JSON.stringify({
  session_id: SESSION_ID,
  response: "  the gemini text  ",
  stats: {
    models: {
      "gemini-2.5-flash": { tokens: { prompt: 1200, candidates: 40, total: 1300, cached: 200, thoughts: 60, tool: 0 } },
      "gemini-2.5-flash-lite": { tokens: { prompt: 300, candidates: 5, total: 305, cached: 0, thoughts: 0, tool: 0 } },
    },
  },
});
const fakeGemini = join(home, "fake-gemini.sh");
writeFileSync(fakeGemini, `#!/bin/sh
cat > "$RUN_STDIN"
: > "$RUN_ARGS"
for a in "$@"; do printf '%s\\n' "$a" >> "$RUN_ARGS"; done
pwd > "$RUN_CWD"
printf '%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n' "$TMUX_PANE" "$WEZTERM_PANE" "$ITERM_SESSION_ID" "$MISSION_HEADLESS" "\${GEMINI_SYSTEM_MD:-}" "\${GEMINI_CLI_SYSTEM_DEFAULTS_PATH:-}" > "$RUN_ENV"
cp "$GEMINI_CLI_SYSTEM_SETTINGS_PATH" "$RUN_SETTINGS"
if [ -n "$GEMINI_SYSTEM_MD" ]; then cp "$GEMINI_SYSTEM_MD" "$RUN_SYSTEM_MD"; fi
if [ -n "$RUN_GEMINI_ERROR" ]; then
  printf '%s\\n' 'STDERR OPERATOR BRIEF MUST NOT LEAK' >&2
  printf '%s' "$RUN_GEMINI_ERROR"
  exit "\${RUN_GEMINI_EXIT:-1}"
fi
if [ "$RUN_GEMINI_NO_ENVELOPE" = "1" ]; then
  printf '%s\\n' 'STDERR OPERATOR BRIEF MUST NOT LEAK' >&2
  printf '%s\\n' 'OPERATOR BRIEF MUST NOT LEAK'
  exit 0
fi
if [ "$RUN_GEMINI_ORPHAN" = "1" ]; then
  "$RUN_NODE" -e 'require("child_process").spawn(process.execPath,["-e","setTimeout(()=>{},6000)"],{detached:true,stdio:["ignore",1,2]}).unref()'
  : > "$RUN_ORPHAN_READY"
  read _ < "$RUN_HOLD_FIFO"
  exit 97
fi
if [ "$RUN_GEMINI_WAIT" = "1" ]; then
  : > "$RUN_ORPHAN_READY"
  read _ < "$RUN_HOLD_FIFO"
  exit 97
fi
printf 'Loaded cached credentials.\\n%s' '${SUCCESS}'
`);
chmodSync(fakeGemini, 0o755);
process.env.MISSION_GEMINI_BIN = fakeGemini;

const { LLM_RUNNERS } = await import("../src/server/llm/index.ts");
const {
  configureGeminiRunnerTransport,
  geminiHeadlessCwd,
  geminiHeadlessSettings,
  geminiRunner,
  GEMINI_HEADLESS_NO_MCP,
  GEMINI_HEADLESS_TOOL_POSTURE,
  readGeminiEnvelope,
} = await import("../src/server/llm/gemini.ts");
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

function lines(path: string): string[] {
  return readFileSync(path, "utf8").split("\n").slice(0, -1);
}

function clearRecording(): void {
  for (const f of [RUN_ARGS, RUN_CWD, RUN_ENV, RUN_STDIN, RUN_SETTINGS, RUN_SYSTEM_MD, RUN_ORPHAN_READY]) {
    rmSync(f, { force: true });
  }
}

function captureSpend(): { reports: LlmSpendReport[]; restore: () => void } {
  const reports: LlmSpendReport[] = [];
  const previous = setLlmSpendSink((report) => void reports.push(report));
  return { reports, restore: () => void setLlmSpendSink(previous) };
}

async function assertSoon(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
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
  assert.ok(runner.litter, "headless runs leave chat files and must declare them");
  assert.deepEqual(runner.litter.ext, [".jsonl", ".json"]);
  const dirs = [runner.litter.dir()].flat();
  assert.ok(dirs.length > 0);
  for (const dir of dirs) {
    assert.ok(dir.startsWith(join(home, "gemini-home", ".gemini", "tmp")),
      "the litter lives under the Gemini home this test pointed at, never the host's");
    assert.ok(dir.endsWith("/chats"));
  }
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
  assert.equal(existsSync(RUN_ARGS), false);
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

test("a headless run starts fresh, with no tools, in its own empty directory", async () => {
  clearRecording();
  const text = await runner.run("summarise this session", { model: "gemini-2.5-flash", timeoutMs: 30_000 });
  assert.equal(text, "the gemini text", "the envelope must be unwrapped and the reply trimmed");
  const args = lines(RUN_ARGS);
  for (const forbidden of ["--resume", "-r", "--continue", "--session-id", "--yolo", "-y"]) {
    assert.equal(args.includes(forbidden), false, `a run passed ${forbidden}`);
  }
  assert.deepEqual(args, [
    "-p", "",
    "--output-format", "json",
    "--extensions", "none",
    "--allowed-mcp-server-names", GEMINI_HEADLESS_NO_MCP,
    "--model", "gemini-2.5-flash",
  ]);
  // The prompt travels on stdin, never argv where `ps` shows it.
  assert.equal(readFileSync(RUN_STDIN, "utf8"), "summarise this session");
  assert.equal(readFileSync(RUN_CWD, "utf8").trim(), realpathSync(geminiHeadlessCwd()));
  const settings = JSON.parse(readFileSync(RUN_SETTINGS, "utf8"));
  assert.deepEqual(settings.tools.core, [], "the built-in tool allowlist must be empty");
  assert.ok(settings.tools.exclude.includes("run_shell_command"));
  assert.ok(settings.tools.exclude.includes("web_fetch"));
  assert.equal(settings.tools.sandbox, false, "an administrator's other tool settings survive");
  assert.deepEqual(settings.security, { auth: { enforcedType: "oauth-personal" } },
    "an administrator's system policy must survive the override");
  assert.equal(settings.hooksConfig.enabled, false, "no user or project hook may run on the prompt");
  assert.equal(lines(RUN_ENV)[5], join(home, "system-defaults.json"),
    "the administrator's defaults are still read from beside the real system settings");
});

test("an operator's own system defaults path is kept", async () => {
  clearRecording();
  await withEnv({ GEMINI_CLI_SYSTEM_DEFAULTS_PATH: "/opt/policy/defaults.json" }, () =>
    runner.run("x", { model: "gemini-2.5-flash", timeoutMs: 30_000 }));
  assert.equal(lines(RUN_ENV)[5], "/opt/policy/defaults.json");
});

test("system settings are read as Gemini CLI reads them, and a bad file refuses the run", async () => {
  const commented = join(home, "commented-system-settings.json");
  writeFileSync(commented, `{
  // enforced by IT
  "security": { "auth": { "enforcedType": "vertex-ai" } }, /* keep */
  "hooksConfig": { "notifications": false }
}`);
  clearRecording();
  await withEnv({ GEMINI_CLI_SYSTEM_SETTINGS_PATH: commented }, () =>
    runner.run("x", { model: "gemini-2.5-flash", timeoutMs: 30_000 }));
  const settings = JSON.parse(readFileSync(RUN_SETTINGS, "utf8"));
  assert.deepEqual(settings.security, { auth: { enforcedType: "vertex-ai" } }, "a commented policy survives");
  assert.deepEqual(settings.hooksConfig, { notifications: false, enabled: false });

  const malformed = join(home, "malformed-system-settings.json");
  writeFileSync(malformed, `{ "security": { "auth": `);
  const unreadable = join(home, "settings-is-a-directory");
  mkdirSync(unreadable, { recursive: true });
  for (const path of [malformed, unreadable]) {
    clearRecording();
    await assert.rejects(
      withEnv({ GEMINI_CLI_SYSTEM_SETTINGS_PATH: path }, () => runner.run("x", { model: "gemini-2.5-flash", timeoutMs: 30_000 })),
      /Gemini CLI system settings/,
    );
    assert.equal(existsSync(RUN_ARGS), false, "the CLI never ran without the administrator's policy");
  }

  clearRecording();
  await withEnv({ GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(home, "no-such-settings.json") }, () =>
    runner.run("x", { model: "gemini-2.5-flash", timeoutMs: 30_000 }));
  assert.ok(existsSync(RUN_ARGS), "a machine with no system settings runs normally");
});

test("the headless settings override replaces the tool and hook posture and nothing else", () => {
  assert.deepEqual(geminiHeadlessSettings({}), { tools: { ...GEMINI_HEADLESS_TOOL_POSTURE }, hooksConfig: { enabled: false } });
  assert.deepEqual(geminiHeadlessSettings({ hooksConfig: { enabled: true, disabled: ["x"] } }).hooksConfig,
    { enabled: false, disabled: ["x"] }, "an administrator cannot re-enable hooks for these runs");
  const merged = geminiHeadlessSettings({ general: { vimMode: true }, tools: { core: ["read_file"], discoveryCommand: "x" } });
  assert.deepEqual(merged.general, { vimMode: true });
  assert.deepEqual((merged.tools as Record<string, unknown>).core, []);
  assert.equal((merged.tools as Record<string, unknown>).discoveryCommand, "x");
});

test("a headless run cannot be attributed to the card the daemon was launched from", async () => {
  clearRecording();
  await withEnv({ TMUX_PANE: "%42", WEZTERM_PANE: "7", ITERM_SESSION_ID: "w0t0p0:UUID", GEMINI_SYSTEM_MD: "/operator/own.md" }, () =>
    runner.run("summarise", { model: "gemini-2.5-flash", timeoutMs: 30_000 }));
  const [tmux, wez, iterm, marker, systemMd] = lines(RUN_ENV);
  assert.equal(tmux, "");
  assert.equal(wez, "");
  assert.equal(iterm, "");
  assert.equal(marker, "1", "the run is not marked headless for the hook bridge to see");
  assert.equal(systemMd, "", "the operator's own system prompt override must not reach a bookkeeping call");
});

test("a caller's system prompt replaces Gemini's own through GEMINI_SYSTEM_MD", async () => {
  clearRecording();
  await runner.run("route this", { model: "gemini-2.5-flash-lite", systemPrompt: "Answer only JSON.", timeoutMs: 30_000 });
  assert.equal(readFileSync(RUN_SYSTEM_MD, "utf8"), "Answer only JSON.");
  assert.equal(readFileSync(RUN_STDIN, "utf8"), "route this", "the system prompt is not folded into the prompt");
  // The file lived in the run's disposable state home, which is gone once the run settles.
  const recorded = lines(RUN_ENV)[4]!;
  assert.ok(recorded.endsWith("gemini-system.md"));
  assert.equal(existsSync(recorded), false, "the run's state home must be cleaned up");
});

test("a headless run reports every model it spent on, valued at the shared rates", async () => {
  clearRecording();
  const { reports, restore } = captureSpend();
  try {
    await runner.run("title", { model: "gemini-2.5-flash", role: "foreman:triage", timeoutMs: 30_000 });
  } finally {
    restore();
  }
  assert.equal(reports.length, 1);
  const [report] = reports;
  assert.equal(report!.runner, "gemini");
  assert.equal(report!.role, "foreman:triage");
  assert.equal(report!.runId, SESSION_ID);
  assert.deepEqual(report!.models, [
    // input excludes cached; output includes thinking.
    { modelId: "gemini-2.5-flash", reportedCostUsd: null, input: 1000, cacheRead: 200, cacheWrite: 0, output: 100, reasoningOutput: 60 },
    { modelId: "gemini-2.5-flash-lite", reportedCostUsd: null, input: 300, cacheRead: 0, cacheWrite: 0, output: 5, reasoningOutput: 0 },
  ]);
  const price = runner.price(report!.models[0]!);
  assert.ok(price);
  assert.equal(price.basis, "api-equivalent");
  assert.equal(price.pricingVersion, GEMINI_PRICE_VERSION);
  // 1000 * 0.30 + 200 * 0.03 + 100 * 2.50, per million.
  assert.ok(Math.abs(price.costUsd - (1000 * 0.3 + 200 * 0.03 + 100 * 2.5) / 1e6) < 1e-12);
  assert.equal(runner.price({ ...report!.models[0]!, modelId: "gemini-unknown-model" }), null,
    "an unverified model lands unpriced, never free");
});

test("a run with no role reports nothing", async () => {
  clearRecording();
  const { reports, restore } = captureSpend();
  try {
    await runner.run("title", { model: "gemini-2.5-flash", timeoutMs: 30_000 });
  } finally {
    restore();
  }
  assert.deepEqual(reports, []);
});

test("a failed headless run is a bounded provider diagnostic that never echoes the prompt", async () => {
  const cases = [
    { type: "FatalAuthenticationError", message: "Failed to authenticate: please run gemini to sign in", kind: "authentication" },
    { type: "ApiError", message: "429 RESOURCE_EXHAUSTED: Resource has been exhausted (e.g. check quota).", kind: "retryable" },
    { type: "ApiError", message: "You exceeded your current quota, please check your plan and billing details.", kind: "token_exhausted" },
    { type: "FatalTurnLimitedError", message: "Reached max session turns for this session.", kind: "turn_limit" },
  ] as const;
  for (const { type, message, kind } of cases) {
    clearRecording();
    const envelope = JSON.stringify({ response: "OPERATOR BRIEF MUST NOT LEAK", error: { type, message, code: 1 } });
    await withEnv({ RUN_GEMINI_ERROR: envelope }, async () => {
      const error = await runner.run("OPERATOR BRIEF MUST NOT LEAK", { model: "gemini-2.5-flash", timeoutMs: 30_000 })
        .then(() => assert.fail("a failed run resolved"), (e: unknown) => e);
      assert.ok(error instanceof ProviderFailure, `${type} must be a provider failure`);
      assert.equal(error.kind, kind, type);
      assert.doesNotMatch(error.message, /OPERATOR BRIEF/);
    });
  }
});

test("exit 41 'Please set an Auth method' (scout T2) and a refused personal account are unauthenticated", async () => {
  const captured = JSON.parse(readFileSync(new URL("./fixtures/gemini/sign-in-errors.json", import.meta.url), "utf8")) as {
    t2HeadlessNoAuth: { exitCode: number; envelope: { error: { type: string; message: string } } };
    t4AcpPersonalAccount: { error: { message: string } };
  };
  // The captured envelope names no auth in its type - `"type": "Error"` - which is why it was
  // filed as a retryable provider failure before.
  assert.equal(captured.t2HeadlessNoAuth.envelope.error.type, "Error");
  const refusals = [
    { envelope: captured.t2HeadlessNoAuth.envelope, exit: captured.t2HeadlessNoAuth.exitCode },
    { envelope: { error: { type: "Error", message: captured.t4AcpPersonalAccount.error.message, code: 1 } }, exit: 1 },
  ];
  for (const { envelope, exit } of refusals) {
    clearRecording();
    await withEnv({ RUN_GEMINI_ERROR: JSON.stringify(envelope), RUN_GEMINI_EXIT: String(exit) }, async () => {
      const error = await runner.run("OPERATOR BRIEF MUST NOT LEAK", { model: "gemini-2.5-flash", timeoutMs: 30_000 })
        .then(() => assert.fail("a failed run resolved"), (e: unknown) => e);
      assert.ok(error instanceof ProviderFailure);
      assert.equal(error.kind, "authentication", envelope.error.message);
      assert.doesNotMatch(error.message, /OPERATOR BRIEF/);
    });
  }
});

test("a local CLI error and a missing envelope stay local and never leak", async () => {
  clearRecording();
  const envelope = JSON.stringify({ error: { type: "FatalInputError", message: "No input provided via stdin.", code: 42 } });
  await withEnv({ RUN_GEMINI_ERROR: envelope }, async () => {
    const error = await runner.run("x", { timeoutMs: 30_000 }).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof Error);
    assert.equal(error instanceof ProviderFailure, false);
    assert.match(error.message, /FatalInputError/);
  });
  clearRecording();
  await withEnv({ RUN_GEMINI_NO_ENVELOPE: "1" }, async () => {
    const error = await runner.run("OPERATOR BRIEF MUST NOT LEAK", { timeoutMs: 30_000 }).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof Error);
    assert.match(error.message, /no JSON envelope/);
    assert.doesNotMatch(error.message, /OPERATOR BRIEF/);
  });
});

test("the envelope reader takes the reply, the session and per-model usage, and tolerates a stray line", () => {
  const read = readGeminiEnvelope(`Loaded cached credentials.\n${SUCCESS}`);
  assert.ok(read);
  assert.equal(read.response, "  the gemini text  ");
  assert.equal(read.sessionId, SESSION_ID);
  assert.equal(read.models.length, 2);
  assert.equal(read.error, null);
  assert.equal(readGeminiEnvelope("not json at all"), null);
  // Cached tokens above the prompt are inconsistent, and are dropped rather than guessed at.
  const bad = readGeminiEnvelope(JSON.stringify({ response: "x", stats: { models: { m: { tokens: { prompt: 1, cached: 5 } } } } }));
  assert.deepEqual(bad?.models, []);
});

test("a grant, an image and a resume are refused before anything is spawned", async () => {
  clearRecording();
  await assert.rejects(
    runner.run("review", { grant: { tools: ["Read"], cwd: "/tmp/checkout", denyPaths: ["**/.env"] } }),
    /refused the tool grant: this runner cannot sandbox a tool grant/,
  );
  const dir = tempDir("gemini-headless-image-");
  const image = writeImageDescriptor(dir, "proof.png", PNG_IMAGE, "image/png", "proof");
  await assert.rejects(runner.run("look", { images: [image] }), /headless transport cannot attach images.*sdk/);
  await assert.rejects(
    runner.run("correct", { reviewConversation: { resume: "4b0d7c1e-9a51-4d63-8f2a-1c3e5b7d9f01" } }),
    /cannot resume a review conversation/,
  );
  assert.equal(existsSync(RUN_ARGS), false, "a refused run must not reach the provider");
});

test("a killed headless run settles when the process dies, not when its stdio does", async () => {
  clearRecording();
  const started = Date.now();
  await withEnv({ RUN_GEMINI_ORPHAN: "1" }, async () => {
    const run = runner.run("wait for shutdown", { timeoutMs: 60_000 });
    try {
      await assertSoon(() => existsSync(RUN_ORPHAN_READY));
      runner.killLiveRuns();
      await assert.rejects(run, /gemini exited SIGKILL|gemini exited on shutdown/);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 4_000, `a killed run must settle at once, took ${elapsed}ms`);
    } finally {
      runner.killLiveRuns();
    }
  });
});

test("a headless run over its budget is killed and reported as a timeout", async () => {
  clearRecording();
  await withEnv({ RUN_GEMINI_WAIT: "1" }, async () => {
    await assert.rejects(runner.run("slow", { timeoutMs: 300 }), /gemini headless run timed out/);
  });
  clearRecording();
  await withEnv({ RUN_GEMINI_WAIT: "1" }, async () => {
    const controller = new AbortController();
    const run = runner.run("cancel me", { timeoutMs: 60_000, signal: controller.signal });
    await assertSoon(() => existsSync(RUN_ORPHAN_READY));
    controller.abort();
    await assert.rejects(run, /gemini headless run aborted/);
  });
});

test("structured output is promised only while the SDK transport is selected", async () => {
  // Read through the registered (observed) runner: a getter frozen by a spread would answer
  // for whichever transport was in force at module load.
  assert.equal(runner.structuredOutput, null, "the headless CLI has no schema flag to enforce");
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

test("the headless litter directory is the one the runs actually write under", async () => {
  // Gemini CLI keys a project's chats by the SHA-256 of its resolved root. The sweep must
  // derive the same directory from the same cwd the runs spawn in.
  mkdirSync(geminiHeadlessCwd(), { recursive: true });
  const { geminiProjectHash } = await import("../src/server/harness/gemini/transcript.ts");
  const tmp = join(home, "gemini-home", ".gemini", "tmp");
  const hashed = join(tmp, geminiProjectHash(realpathSync(geminiHeadlessCwd())), "chats");
  assert.deepEqual(geminiRunner.litter!.dir(), [hashed]);

  // A CLI upgrade files new chats under a named directory and leaves the hashed one's behind.
  // Both are ours, so both are swept.
  const named = join(tmp, "mission-control-gemini-headless");
  mkdirSync(join(named, "chats"), { recursive: true });
  writeFileSync(join(named, ".project_root"), geminiHeadlessCwd());
  mkdirSync(hashed, { recursive: true });
  assert.deepEqual([...(geminiRunner.litter!.dir() as string[])].sort(), [hashed, join(named, "chats")].sort());
});
