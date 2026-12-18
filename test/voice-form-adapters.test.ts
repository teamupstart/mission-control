import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { after, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { configureClaudeRunnerTransport } from "../src/server/llm/claude.ts";
import { configureCodexRunnerTransport } from "../src/server/llm/codex.ts";
import { configureGeminiRunnerTransport } from "../src/server/llm/gemini.ts";
import { llmRunner } from "../src/server/llm/index.ts";
import { renderJsonSchema } from "../src/server/llm/json-schema.ts";
import { setLlmSpendSink } from "../src/server/llm/spend.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { GEMINI_INTEGRATION_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import type { LlmSpendReport } from "../src/shared/llm-spend.ts";
import { voiceFormPatchSchema, type VoiceFormSnapshot } from "../src/shared/voice-form-fill.ts";
import { createVoiceFormService, type VoiceFormTurnResult } from "../src/server/voice/form-conversation.ts";
import { VoiceFormProviders } from "../src/server/voice/form-providers.ts";
import { tempDir } from "./temp-root.mjs";

const previousSink = setLlmSpendSink(() => {});
after(() => { setLlmSpendSink(previousSink); });

const root = tempDir("voice-form-adapters-");
const bin = join(root, "peer");
copyFileSync(fileURLToPath(new URL("./fixtures/voice-form-peer.mjs", import.meta.url)), bin);
chmodSync(bin, 0o700);
const AGY = fileURLToPath(new URL("../e2e/fixtures/fake-agy.mjs", import.meta.url));

const SECRET_ENVS = [
  "OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "GEMINI_API_KEY",
  "TYPESAFE_API_KEY", "MISSION_API_TOKEN", "MISSION_API_TOKEN_FILE", "NODE_OPTIONS",
];

const snapshot = (version = 0, value = "manual draft"): VoiceFormSnapshot => ({
  formId: "dispatch", version,
  fields: [{ id: "description", label: "Description", type: "text", required: true, value, version }],
});
const say = (sequence: number, text: string, revision = 0) => ({ sequence, text, revision });
const MODEL = { claude: "claude-haiku-4-5-20251001", codex: "gpt-6-luna" };
const REQUESTED_CLAUDE_MODEL = "claude-haiku-4-5";
const CODEX_FILE_PROBE = ["login", "status", "-c", 'cli_auth_credentials_store="file"'];
type Provider = keyof typeof MODEL;
type Fixture = {
  login: "subscription" | "api" | "out";
  probeExitCode?: number;
  probeOutputBytes?: number;
  apiProvider?: string;
  failure?: "auth" | "quota" | "hang" | "incomplete" | "failed-after-completion" | "unsuccessful-result" | "success-with-error";
  description?: string;
  resetAt?: number;
  terminalReason?: string;
  terminalDetail?: string;
  missingModel?: boolean;
  catalogExitCode?: number;
  replyBytes?: number;
  padReplyOnStderr?: boolean;
  exitCode?: number;
  reportedModels?: string[];
};
type Entry = { kind: "turn" | "probe" | "catalog"; pid: number; descendantPid?: number; argv: string[]; env: string[]; prompt?: string; session?: string; controls?: Array<{ jsonSchema?: unknown }>; catalog?: unknown };

function setup(t: TestContext, claude: "print" | "sdk", codex: "exec" | "sdk" = "exec") {
  const path = tempDir("voice-form-accounts-");
  const claudeHome = join(path, "claude");
  const codexHome = join(path, "codex");
  mkdirSync(claudeHome);
  mkdirSync(codexHome);
  const vars = {
    ...Object.fromEntries(SECRET_ENVS.map(name => [name, "conflicting-dummy-api-credential"])),
    CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome,
    MISSION_CLAUDE_BIN: bin, MISSION_CODEX_BIN: bin, MISSION_AGY_BIN: AGY,
    MC_E2E_RECORD_DIR: path,
  };
  const previous = new Map(Object.keys(vars).map(name => [name, process.env[name]]));
  Object.assign(process.env, vars);
  const restoreClaude = configureClaudeRunnerTransport(() => claude);
  const restoreCodex = configureCodexRunnerTransport(() => codex);
  t.after(() => {
    restoreClaude();
    restoreCodex();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const homes = { claude: claudeHome, codex: codexHome };
  const control = (provider: Provider, fixture: Fixture) => {
    writeFileSync(join(homes[provider], "fixture.json"), JSON.stringify(fixture));
  };
  const entries = (provider: Provider): Entry[] => {
    const file = join(homes[provider], "calls.jsonl");
    if (!existsSync(file)) return [];
    // Polling may read the file during an append. Only parse newline-terminated records.
    return readFileSync(file, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line));
  };
  control("claude", { login: "subscription" });
  control("codex", { login: "subscription" });
  let now = 100_000;
  const providers = new VoiceFormProviders({
    now: () => now,
    decisionSettings: () => ({ preference: "off", saved: {}, env: {} }),
  });
  const service = createVoiceFormService({ providers, now: () => now, lifetimeMs: 1_000_000 });
  const form = service.open({ formId: "dispatch", generation: 41 })!;
  t.after(() => form.dispose());
  return {
    form, entries, control, path, homes,
    turns: (provider: Provider) => entries(provider).filter(entry => entry.kind === "turn"),
    setTime: (time: number) => { now = time; },
  };
}

function reply(result: VoiceFormTurnResult, provider: Provider, model = MODEL[provider]) {
  assert.equal(result.kind, "patch");
  assert.deepEqual(result.source, { provider, model });
  return result;
}

function assertBoundary(entry: Entry, provider: Provider, transport?: "print" | "sdk", expectedKindChoices?: readonly string[]) {
  for (const name of SECRET_ENVS) assert.equal(entry.env.includes(name), false, name);
  assert.equal(entry.argv.includes("--resume"), false);
  assert.equal(entry.argv.includes("resume"), false);
  assert.equal(entry.argv.some(arg => arg.includes("fixture speech")), false);
  if (entry.kind !== "turn") return;
  const has = (value: string) => assert.ok(entry.argv.includes(value), value);
  if (provider === "claude") {
    for (const flag of ["--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands", "--no-chrome"]) has(flag);
    const value = (flag: string) => {
      const index = entry.argv.indexOf(flag);
      return index >= 0 ? entry.argv[index + 1] : entry.argv.find(arg => arg.startsWith(flag + "="))?.slice(flag.length + 1);
    };
    assert.equal(value("--setting-sources"), "");
    assert.equal(value("--tools"), "");
    assert.equal(value("--max-turns"), "3");
    assert.equal(value("--output-format"), transport === "sdk" ? "stream-json" : "json");
    assert.equal(value("--model"), REQUESTED_CLAUDE_MODEL);
    assert.deepEqual(JSON.parse(value("--settings")!), {
      disableClaudeAiConnectors: true, disableAllHooks: true, permissions: { deny: ["mcp__*"] },
    });
    const schemaArg = value("--json-schema");
    const schema = (transport === "sdk"
      ? entry.controls?.find(frame => frame.jsonSchema)?.jsonSchema
      : schemaArg && JSON.parse(schemaArg)) as { properties?: { set?: { properties?: { kind?: unknown } } } } | undefined;
    assert.ok(schema, "structured output schema reached the peer");
    if (expectedKindChoices) {
      assert.deepEqual(schema.properties?.set?.properties?.kind, {
        anyOf: [{ type: "string", enum: expectedKindChoices }, { type: "null" }],
      }, "the transmitted patch schema constrains Kind to the current choice IDs");
    }
    assert.equal(entry.argv.includes("--mcp-config"), false);
    return;
  }
  for (const flag of ["--ephemeral", "--ignore-user-config", "--ignore-rules",
    "read-only", 'approval_policy="never"', 'forced_login_method="chatgpt"', 'model_provider="openai"',
    "features.shell_tool=false", "features.unified_exec=false", "features.apps=false", "features.plugins=false",
    "features.browser_use=false", "features.hooks=false", "features.multi_agent=false", "mcp_servers={}", 'web_search="disabled"']) has(flag);
  assert.ok(entry.argv.some((arg, index) => arg === "-c" && entry.argv[index + 1] === 'history.persistence="none"'),
    "Codex must disable history persistence via its config override");
  assert.deepEqual(entry.catalog, { models: [{
    slug: "gpt-6-luna", shell_type: "disabled", apply_patch_tool_type: null, tool_mode: "direct",
    experimental_supported_tools: [], model_messages: null, base_instructions: "Return the form patch requested in the user message.",
  }] });
}

function context(entry: Entry) {
  return JSON.parse(entry.prompt!.slice(entry.prompt!.indexOf("{"))) as {
    form: VoiceFormSnapshot; speech: Array<{ sequence: number; status: string; text: string }>;
  };
}

function codexTurnDirectory(entry: Entry): string {
  const prefix = "model_catalog_json=";
  const argument = entry.argv.find(value => value.startsWith(prefix));
  assert.ok(argument);
  const directory = dirname(JSON.parse(argument.slice(prefix.length)));
  assert.ok(entry.argv.includes(`log_dir=${JSON.stringify(directory)}`));
  return directory;
}

for (const transport of ["print", "sdk"] as const) {
  test(`Claude ${transport} uses the saved sign-in and disables persistence, tools and connectors on two private turns`, async t => {
    const warmup = t.mock.method(VoiceFormProviders.prototype, "warm");
    const rig = setup(t, transport);
    const spend: LlmSpendReport[] = [];
    const previous = setLlmSpendSink(report => { spend.push(report); });
    t.after(() => { setLlmSpendSink(previous); });
    // Await the real warmup before checking for any provider launches.
    assert.equal(warmup.mock.callCount(), 1);
    await warmup.mock.calls[0]!.result;
    assert.equal(rig.entries("claude").length, 0);
    assert.equal(rig.entries("codex").length, 0);
    const firstDraft = snapshot();
    const kind = {
      type: "enum" as const, id: "kind", label: "Kind", required: false, version: 0, value: null,
      options: [{ id: "bug", label: "Bugfix" }, { id: "docs", label: "Documentation" }],
    };
    firstDraft.fields.push(kind);
    const first = reply(await rig.form.turn(firstDraft, [say(1, "fixture speech one")]), "claude");
    assert.deepEqual(rig.entries("claude").map(entry => entry.kind), ["probe", "turn"]);
    assert.ok(rig.form.accept(first.receipt));
    const revisedDraft = snapshot(1, "typed correction");
    revisedDraft.fields.push({
      ...kind, version: 1, options: [{ id: "bug", label: "Bugfix" }, { id: "other", label: "Other" }],
    });
    const second = reply(await rig.form.turn(revisedDraft, [say(2, "fixture speech two")]), "claude");
    assert.ok(rig.form.accept(second.receipt));
    const turns = rig.turns("claude");
    assert.equal(turns.length, 2);
    assert.notEqual(turns[0]?.session, turns[1]?.session);
    assert.deepEqual(context(turns[1]!), { form: revisedDraft, speech: [
      { sequence: 1, status: "accepted", text: "fixture speech one" },
      { sequence: 2, status: "new", text: "fixture speech two" },
    ] });
    for (const entry of rig.entries("claude")) {
      if (entry.kind !== "turn") assertBoundary(entry, "claude", transport);
    }
    assertBoundary(turns[0]!, "claude", transport, ["bug", "docs"]);
    assertBoundary(turns[1]!, "claude", transport, ["bug", "other"]);
    assert.equal(rig.entries("codex").length, 0);
    assert.deepEqual(spend.map(report => report.role), ["voice:form-fill", "voice:form-fill"]);
    assert.equal(JSON.stringify(spend).includes("fixture speech"), false);
  });

  test(`Claude ${transport} uses the reported model when identified and the requested model for missing or ambiguous usage`, async t => {
    const rig = setup(t, transport);
    const reportedModel = "claude-sonnet-4-5-20250929";
    const cases = [
      { reportedModels: [reportedModel], expected: reportedModel },
      { reportedModels: [], expected: REQUESTED_CLAUDE_MODEL },
      { reportedModels: [reportedModel, MODEL.claude], expected: REQUESTED_CLAUDE_MODEL },
    ];
    for (const [version, { reportedModels, expected }] of cases.entries()) {
      rig.control("claude", { login: "subscription", reportedModels });
      const result = reply(await rig.form.turn(snapshot(version), [say(version + 1, `fixture speech for turn ${version + 1}`)]),
        "claude", expected);
      assert.equal(rig.form.accept(result.receipt), true);
    }
    const turns = rig.turns("claude");
    assert.equal(turns.length, cases.length);
    for (const turn of turns) assertBoundary(turn, "claude", transport);
    assert.equal(rig.turns("codex").length, 0);
  });

  test(`Claude ${transport} switches to Codex on authentication and quota failure, then recovers`, async t => {
    const rig = setup(t, transport);
    const first = reply(await rig.form.turn(snapshot(), [say(1, "fixture speech with a typo")]), "claude");
    rig.form.accept(first.receipt);
    rig.control("claude", { login: "subscription", failure: "auth" });
    const corrected = snapshot(1, "typed value");
    const switched = reply(await rig.form.turn(corrected, [say(1, "fixture speech corrected", 1)]), "codex");
    assert.deepEqual(context(rig.turns("codex")[0]!), { form: corrected, speech: [
      { sequence: 1, status: "corrected", text: "fixture speech corrected" },
    ] });
    assertBoundary(rig.turns("codex")[0]!, "codex");
    rig.form.accept(switched.receipt);
    reply(await rig.form.turn(snapshot(2), [say(2, "followup")]), "codex");
    assert.equal(rig.turns("claude").length, 2);
    rig.control("claude", { login: "out" });
    reply(await rig.form.turn(snapshot(3), [say(3, "while signed out")]), "codex");
    rig.control("claude", { login: "subscription" });
    const afterLogin = reply(await rig.form.turn(snapshot(4), [say(4, "after sign in")]), "claude");
    rig.form.accept(afterLogin.receipt);
    rig.control("claude", { login: "subscription", failure: "quota", resetAt: 102_000 });
    reply(await rig.form.turn(snapshot(5), [say(5, "at quota")]), "codex");
    rig.control("claude", { login: "subscription" });
    rig.setTime(101_999);
    reply(await rig.form.turn(snapshot(6), [say(6, "before reset")]), "codex");
    assert.equal(rig.turns("claude").length, 4);
    rig.setTime(102_000);
    reply(await rig.form.turn(snapshot(7), [say(7, "after reset")]), "claude");
    assert.equal(rig.turns("claude").length, 5);
  });

  test(`Claude ${transport} distinguishes account exhaustion from a form context limit`, async t => {
    for (const [reason, detail, cooldown] of [
      ["blocking_limit", "", true],
      ["budget_exhausted", "", true],
      ["blocking_limit", "maximum context length exceeded", false],
      ["prompt_too_long", "", false],
    ] as const) {
      await t.test(detail ? `${reason} with a context diagnostic` : reason, async t => {
        const rig = setup(t, transport);
        rig.control("claude", { login: "subscription", terminalReason: reason, terminalDetail: detail });
        reply(await rig.form.turn(snapshot(), [say(1, "initial speech")]), "codex");
        rig.control("claude", { login: "subscription" });
        rig.setTime(999_999);
        reply(await rig.form.turn(snapshot(1), [say(2, "follow-up speech")]), cooldown ? "codex" : "claude");
        assert.equal(rig.turns("claude").length, cooldown ? 1 : 2);
        if (cooldown) {
          rig.setTime(1_000_000);
          reply(await rig.form.turn(snapshot(2), [say(3, "after the default reset")]), "claude");
          assert.equal(rig.turns("claude").length, 2);
        }
      });
    }
  });
}

test("Codex verifies and uses the same saved credential store without inheriting other user settings", async t => {
  const rig = setup(t, "print");
  rig.control("claude", { login: "out" });
  for (const [sequence, store] of ["keyring", "auto", "file"].entries()) {
    writeFileSync(join(rig.homes.codex, "config.toml"), [
      `cli_auth_credentials_store = "${store}"`,
      'developer_instructions = "Fixture instructions outside the form"',
    ].join("\n"));
    const draft = snapshot(sequence);
    const result = reply(await rig.form.turn(draft, [say(sequence, "fixture speech")]), "codex");
    assert.equal(rig.form.accept(result.receipt), true);
    const storeOverride = `cli_auth_credentials_store="${store}"`;
    const probe = rig.entries("codex").filter(entry => entry.kind === "probe").at(-1)!;
    const turn = rig.turns("codex").at(-1)!;
    assert.deepEqual(probe.argv, ["login", "status", "-c", storeOverride]);
    assert.ok(turn.argv.some((arg, index) => arg === "-c" && turn.argv[index + 1] === storeOverride));
    assert.equal(turn.argv.includes("--ignore-user-config"), true);
    assert.equal(turn.argv.some(arg => arg.includes("Fixture instructions")), false);
    assert.deepEqual(context(turn).form, draft);
  }
});

test("Codex exec qualifies ChatGPT-only auth, removes completed turn directories, and recovers after auth and quota failures", async t => {
  const rig = setup(t, "print");
  rig.control("claude", { login: "api" });
  const first = reply(await rig.form.turn(snapshot(), [say(1, "fixture speech one")]), "codex");
  const firstDirectory = codexTurnDirectory(rig.turns("codex")[0]!);
  assert.equal(existsSync(firstDirectory), false);
  rig.form.accept(first.receipt);
  const second = reply(await rig.form.turn(snapshot(1), [say(2, "fixture speech two")]), "codex");
  const secondDirectory = codexTurnDirectory(rig.turns("codex")[1]!);
  assert.notEqual(firstDirectory, secondDirectory);
  assert.equal(existsSync(secondDirectory), false);
  rig.form.accept(second.receipt);
  assert.notEqual(rig.turns("codex")[0]?.session, rig.turns("codex")[1]?.session);
  assert.deepEqual(context(rig.turns("codex")[1]!).speech, [
    { sequence: 1, status: "accepted", text: "fixture speech one" },
    { sequence: 2, status: "new", text: "fixture speech two" },
  ]);
  for (const entry of rig.entries("codex")) assertBoundary(entry, "codex");
  assert.equal(rig.turns("claude").length, 0);
  rig.control("codex", { login: "subscription", failure: "auth" });
  const outage = { kind: "manual", reason: "providers-unavailable" };
  assert.deepEqual(await rig.form.turn(snapshot(2), [say(2, "fixture speech revised", 1)]), outage);
  assert.deepEqual(await rig.form.turn(snapshot(3), []), outage);
  assert.equal(rig.turns("codex").length, 3);
  rig.control("claude", { login: "subscription" });
  const replacementSnapshot = snapshot(4, "edited during fallback");
  const replacement = reply(await rig.form.turn(replacementSnapshot, []), "claude");
  assert.deepEqual(context(rig.turns("claude")[0]!), { form: replacementSnapshot, speech: [
    { sequence: 1, status: "accepted", text: "fixture speech one" },
    { sequence: 2, status: "corrected", text: "fixture speech revised" },
  ] });
  rig.form.accept(replacement.receipt);
  rig.control("claude", { login: "api" });
  // Replacing the signed-in credential file also recovers without a signed-out probe.
  writeFileSync(join(rig.homes.codex, "auth.json"), '{"fixture":"new account"}');
  rig.control("codex", { login: "subscription", failure: "quota" });
  assert.deepEqual(await rig.form.turn(snapshot(5), [say(3, "new turn")]), outage);
  rig.control("codex", { login: "subscription" });
  rig.setTime(999_999);
  assert.deepEqual(await rig.form.turn(snapshot(6), []), outage);
  assert.equal(rig.turns("codex").length, 4);
  rig.setTime(1_000_000);
  reply(await rig.form.turn(snapshot(7), []), "codex");
});

test("key-only accounts, Codex SDK and both Gemini paths are excluded before sending form data", async t => {
  const rig = setup(t, "sdk", "sdk");
  rig.control("claude", { login: "api" });
  applyFeatureFlagIntent({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: false }); });
  for (const transport of ["headless", "sdk"] as const) {
    const restore = configureGeminiRunnerTransport(() => transport, {
      createClient() { assert.fail("Gemini GenAI must not construct a client"); },
    });
    try {
      assert.equal(llmRunner("gemini").prepareFormConversation, undefined);
      assert.deepEqual(await rig.form.turn(snapshot(), [say(1, transport, transport === "headless" ? 0 : 1)]),
        { kind: "manual", reason: "providers-unavailable" });
    } finally {
      restore();
    }
  }
  assert.equal(rig.turns("claude").length, 0);
  assert.equal(rig.entries("codex").length, 0);
  const restore = configureCodexRunnerTransport(() => "exec");
  try {
    rig.control("codex", { login: "api" });
    assert.deepEqual(await rig.form.turn(snapshot(1), [say(2, "still subscription only")]),
      { kind: "manual", reason: "providers-unavailable" });
    assert.equal(rig.turns("codex").length, 0);

    await t.test("a non-first-party Claude sign-in reaches only the auth probe and Codex supplies the patch", async () => {
      const claudeCalls = rig.entries("claude").length;
      rig.control("claude", { login: "subscription", apiProvider: "bedrock", description: "Claude edit" });
      rig.control("codex", { login: "subscription", description: "Codex replacement edit" });
      const draft = snapshot(2, "private qualification draft");
      const words = "private qualification speech";
      const result = reply(await rig.form.turn(draft, [say(3, words)]), "codex");
      assert.deepEqual(result.patch.set, { description: "Codex replacement edit" });

      const entries = rig.entries("claude").slice(claudeCalls);
      assert.deepEqual(entries.map(({ kind, argv, prompt }) => ({ kind, argv, prompt })), [
        { kind: "probe", argv: ["auth", "status", "--json"], prompt: undefined },
      ]);
      assert.equal(rig.turns("claude").length, 0);
      const replacement = rig.turns("codex");
      assert.equal(replacement.length, 1);
      const received = context(replacement[0]!);
      assert.deepEqual(received.form, draft);
      assert.deepEqual(received.speech.at(-1), { sequence: 3, status: "new", text: words });
    });
  } finally {
    restore();
  }
});

for (const [provider, probeArgs] of [
  ["claude", ["auth", "status", "--json"]],
  ["codex", CODEX_FILE_PROBE],
] as const) {
  test(`${provider} receives no form data when a qualifying sign-in probe exits nonzero`, async t => {
    const rig = setup(t, "print");
    const account = { login: "subscription", description: `${provider} edit` } as const;
    rig.control(provider, { ...account, probeExitCode: 1 });
    if (provider === "claude") rig.control("codex", { login: "subscription", description: "Codex replacement edit" });
    else rig.control("claude", { login: "out" });
    const draft = snapshot(1, "private form draft");
    const words = "fixture speech for the sign-in check";
    const expectedContext = { form: draft, speech: [{ sequence: 1, status: "new", text: words }] };

    const first = await rig.form.turn(draft, [say(1, words)]);
    assert.deepEqual(rig.entries(provider).map(({ kind, argv, prompt }) => ({ kind, argv, prompt })), [
      { kind: "probe", argv: probeArgs, prompt: undefined },
    ]);
    if (provider === "claude") {
      assert.deepEqual(reply(first, "codex").patch.set, { description: "Codex replacement edit" });
      assert.equal(rig.turns("codex").length, 1);
      assert.deepEqual(context(rig.turns("codex")[0]!), expectedContext);
    } else {
      assert.deepEqual(first, { kind: "manual", reason: "providers-unavailable" });
      assert.equal(rig.turns("claude").length, 0);
    }

    rig.control(provider, { ...account, probeExitCode: 0 });
    const recovered = reply(await rig.form.turn(draft, []), provider);
    assert.deepEqual(recovered.patch.set, { description: account.description });
    assert.equal(rig.turns(provider).length, 1);
    assert.deepEqual(context(rig.turns(provider)[0]!), expectedContext);
  });
}

test("oversized Codex sign-in output cannot authorize form disclosure even with a qualifying first line", async t => {
  const rig = setup(t, "print");
  rig.control("claude", { login: "out" });
  const account = { login: "subscription", description: "Codex edit", probeExitCode: 0 } as const;
  const draft = snapshot(1, "private form draft");
  const words = "fixture speech for the sign-in output limit";

  rig.control("codex", { ...account, probeOutputBytes: 16_385 });
  assert.deepEqual(await rig.form.turn(draft, [say(1, words)]), { kind: "manual", reason: "providers-unavailable" });
  assert.deepEqual(rig.entries("codex").map(({ kind, argv, prompt }) => ({ kind, argv, prompt })), [
    { kind: "probe", argv: CODEX_FILE_PROBE, prompt: undefined },
  ]);
  assert.equal(rig.turns("claude").length, 0);

  rig.control("codex", { ...account, probeOutputBytes: 16_384 });
  const recovered = reply(await rig.form.turn(draft, []), "codex");
  assert.deepEqual(recovered.patch.set, { description: account.description });
  assert.equal(rig.turns("codex").length, 1);
  assert.deepEqual(context(rig.turns("codex")[0]!), {
    form: draft, speech: [{ sequence: 1, status: "new", text: words }],
  });
});

test("a prepared Codex form turn participates in live-run admission and drain", async t => {
  const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
  const rig = setup(t, "print");
  rig.control("codex", { login: "subscription", description: "Codex edit" });
  const abort = new AbortController();
  const signal = abort.signal;
  t.after(() => abort.abort());
  const prepared = await llmRunner("codex").prepareFormConversation?.(AbortSignal.timeout(15_000));
  assert.ok(prepared && prepared !== "signed-out");
  const run = () => prepared.run("fixture speech", {
    model: MODEL.codex, signal, timeoutMs: 8_000, systemPrompt: "",
    schema: renderJsonSchema(voiceFormPatchSchema(snapshot())),
  });
  let admitting = false;
  let trackedAtAdmission = false;
  t.mock.method(liveRun, "allowsStart", () => {
    if (admitting) trackedAtAdmission ||= liveRun.inFlight > 0;
    return admitting;
  });
  await assert.rejects(run(), LiveRunDraining);
  assert.deepEqual(rig.entries("codex").map(entry => entry.kind), ["probe"]);
  assert.equal(liveRun.inFlight, 0);
  admitting = true;
  assert.match((await run()).text, /Codex edit/);
  assert.ok(trackedAtAdmission, "the admitted spawn gate sees an in-flight form turn");
  assert.equal(liveRun.inFlight, 0);

  rig.control("codex", { login: "subscription", failure: "hang" });
  const pending = run().then(() => ({ success: true as const }), error => ({ success: false as const, error }));
  const deadline = performance.now() + 10_000;
  try {
    while (rig.turns("codex").length < 2) {
      assert.ok(performance.now() < deadline, "the fixture provider turn did not start");
      await delay(10);
    }
    assert.ok(liveRun.inFlight > 0, "drain still owns the turn while the provider is running");
  } finally {
    abort.abort();
    const outcome = await pending;
    if (outcome.success) assert.fail("the hanging fixture must not complete successfully");
    assert.ok(outcome.error instanceof Error);
    assert.match(outcome.error.message, /^codex exec aborted$/, "manual abort, not a provider timeout, settled the turn");
  }
  assert.equal(liveRun.inFlight, 0, "cancellation also releases form-turn ownership");
});

test("Codex skips the form turn when the requested model is absent from its bundled catalog", async t => {
  const rig = setup(t, "print");
  rig.control("claude", { login: "out" });
  rig.control("codex", { login: "subscription", missingModel: true });
  assert.deepEqual(await rig.form.turn(snapshot(), [say(1, "fixture speech")]),
    { kind: "manual", reason: "providers-unavailable" });
  assert.deepEqual(rig.entries("codex").map(entry => entry.kind), ["probe", "catalog"]);
  assert.equal(rig.turns("claude").length, 0);
});

test("a failed Codex catalog command cannot authorize disclosure even with a valid model profile", async t => {
  const rig = setup(t, "print");
  rig.control("claude", { login: "out" });
  const account = { login: "subscription", description: "Codex edit" } as const;
  const draft = snapshot(1, "private form draft");
  const words = "fixture speech for the catalog check";

  rig.control("codex", { ...account, catalogExitCode: 1 });
  assert.deepEqual(await rig.form.turn(draft, [say(1, words)]), { kind: "manual", reason: "providers-unavailable" });
  assert.deepEqual(rig.entries("codex").map(({ kind, argv, prompt }) => ({ kind, argv, prompt })), [
    { kind: "probe", argv: CODEX_FILE_PROBE, prompt: undefined },
    { kind: "catalog", argv: ["debug", "models", "--bundled"], prompt: undefined },
  ]);
  assert.equal(rig.turns("claude").length, 0);

  rig.control("codex", { ...account, catalogExitCode: 0 });
  const recovered = reply(await rig.form.turn(draft, []), "codex");
  assert.deepEqual(recovered.patch.set, { description: account.description });
  const turns = rig.turns("codex");
  assert.equal(turns.length, 1);
  assert.deepEqual(context(turns[0]!), {
    form: draft, speech: [{ sequence: 1, status: "new", text: words }],
  });
});

for (const [failure, metadata, message] of [
  ["unsuccessful-result", "an unsuccessful subtype and is_error false", "Form subscription returned no successful result"],
  ["success-with-error", "a success subtype and is_error true", "Form subscription attempt failed"],
] as const) {
  test(`Claude print rejects a valid patch in a zero-exit result with ${metadata} and uses the replacement patch`, async t => {
    const rig = setup(t, "print");
    rig.control("claude", { login: "subscription", failure, description: "discarded edit" });
    rig.control("codex", { login: "subscription", description: "replacement edit" });
    const draft = snapshot();
    const result = reply(await rig.form.turn(draft, [say(1, "fixture speech for replacement")]), "codex");
    assert.deepEqual(result.patch.set, { description: "replacement edit" });
    assert.equal(rig.turns("claude").length, 1);
    assert.equal(rig.turns("codex").length, 1);
    assert.deepEqual(context(rig.turns("codex")[0]!), context(rig.turns("claude")[0]!));

    const signal = AbortSignal.timeout(8_000);
    const prepared = await llmRunner("claude").prepareFormConversation?.(signal);
    assert.ok(prepared && prepared !== "signed-out");
    await assert.rejects(prepared.run("fixture speech for the envelope check", {
      model: MODEL.claude, signal, timeoutMs: 8_000, systemPrompt: "",
      schema: renderJsonSchema(voiceFormPatchSchema(draft)),
    }), { message });
  });
}

test("Claude print discards a successful result envelope on nonzero exit and uses the replacement patch", async t => {
  const rig = setup(t, "print");
  const draft = snapshot();
  const claude = { login: "subscription", description: "Claude's completed edit" } as const;
  rig.control("claude", { ...claude, exitCode: 0 });
  rig.control("codex", { login: "subscription", description: "Codex replacement edit" });
  const first = reply(await rig.form.turn(draft, [say(1, "fixture speech for the completed result")]), "claude");
  assert.deepEqual(first.patch.set, { description: claude.description });
  assert.equal(rig.turns("claude").length, 1);
  assert.equal(rig.turns("codex").length, 0);

  rig.control("claude", { ...claude, exitCode: 1 });
  const replacement = reply(await rig.form.turn(draft, []), "codex");
  assert.deepEqual(replacement.patch.set, { description: "Codex replacement edit" });
  const claudeTurns = rig.turns("claude");
  const codexTurns = rig.turns("codex");
  assert.equal(claudeTurns.length, 2);
  assert.equal(codexTurns.length, 1);
  assert.deepEqual(context(claudeTurns[1]!), context(claudeTurns[0]!));
  assert.deepEqual(context(codexTurns[0]!), context(claudeTurns[1]!));
});

for (const [failure, metadata] of [
  ["unsuccessful-result", "an unsuccessful subtype and is_error false"],
  ["success-with-error", "a success subtype and is_error true"],
] as const) {
  test(`Claude SDK rejects a valid structured patch with ${metadata} and uses the replacement patch`, async t => {
    const rig = setup(t, "sdk");
    rig.control("claude", { login: "subscription", failure, description: "discarded SDK edit" });
    rig.control("codex", { login: "subscription", description: "replacement edit" });
    const draft = snapshot();
    const result = reply(await rig.form.turn(draft, [say(1, "fixture speech for SDK replacement")]), "codex");
    assert.deepEqual(result.patch.set, { description: "replacement edit" });
    assert.equal(rig.turns("claude").length, 1);
    assert.equal(rig.turns("codex").length, 1);
    assert.deepEqual(context(rig.turns("codex")[0]!), context(rig.turns("claude")[0]!));

    const signal = AbortSignal.timeout(8_000);
    const prepared = await llmRunner("claude").prepareFormConversation?.(signal);
    assert.ok(prepared && prepared !== "signed-out");
    await assert.rejects(prepared.run("fixture speech for the SDK result check", {
      model: MODEL.claude, signal, timeoutMs: 8_000, systemPrompt: "",
      schema: renderJsonSchema(voiceFormPatchSchema(draft)),
    }), { message: "Form subscription attempt failed" });
  });
}

test("a zero-exit Codex stream with turn.failed after turn.completed discards its valid-looking patch", async t => {
  const rig = setup(t, "print");
  rig.control("claude", { login: "out" });
  rig.control("codex", { login: "subscription", failure: "failed-after-completion" });
  assert.deepEqual(await rig.form.turn(snapshot(), [say(1, "fixture speech from a failed turn")]),
    { kind: "manual", reason: "providers-unavailable" });
  assert.equal(rig.turns("codex").length, 1);
  assert.equal(rig.turns("claude").length, 0);
});

test("a nonzero Codex exit discards a complete patch even without a turn.failed event", async t => {
  const rig = setup(t, "print");
  rig.control("claude", { login: "out" });
  const draft = snapshot();
  const description = "completed edit";
  rig.control("codex", { login: "subscription", description, exitCode: 1 });
  assert.deepEqual(await rig.form.turn(draft, [say(1, "fixture speech from a complete turn")]),
    { kind: "manual", reason: "providers-unavailable" });
  const failedTurns = rig.turns("codex");
  assert.equal(failedTurns.length, 1);
  assert.equal(existsSync(codexTurnDirectory(failedTurns[0]!)), false,
    "the failed inference's private directory is gone when manual completion returns");
  assert.equal(rig.turns("claude").length, 0);

  rig.control("codex", { login: "subscription", description, exitCode: 0 });
  const result = reply(await rig.form.turn(draft, []), "codex");
  assert.deepEqual(result.patch.set, { description });
  const turns = rig.turns("codex");
  assert.equal(turns.length, 2);
  assert.deepEqual(context(turns[1]!), context(turns[0]!));
  assert.equal(rig.turns("claude").length, 0);
});

test("a zero-exit Codex stream without turn.completed leaves its valid-looking patch unapplied", async t => {
  const rig = setup(t, "print");
  rig.control("claude", { login: "out" });
  rig.control("codex", { login: "subscription", failure: "incomplete" });
  const draft = snapshot();
  assert.deepEqual(await rig.form.turn(draft, [say(1, "fixture speech from interrupted turn")]),
    { kind: "manual", reason: "providers-unavailable" });
  assert.equal(rig.turns("codex").length, 1);
  assert.equal(rig.turns("claude").length, 0);

  rig.control("claude", { login: "subscription" });
  reply(await rig.form.turn(draft, []), "claude");
  assert.equal(rig.turns("claude").length, 1);
  assert.equal(rig.turns("codex").length, 1);
  assert.deepEqual(context(rig.turns("claude")[0]!), context(rig.turns("codex")[0]!));
});

for (const [provider, claude] of [["claude", "print"], ["claude", "sdk"], ["codex", "print"]] as const) {
  const transport = provider === "claude" ? `Claude ${claude}` : "Codex exec";
  test(`${transport} accepts its exact reply byte cap and rejects a one-byte overflow before returning a patch`, async t => {
    const cap = 256 * 1024;
    const rig = setup(t, claude);
    if (provider === "codex") rig.control("claude", { login: "out" });
    const draft = snapshot();
    if (claude === "sdk") {
      for (let i = 0; i < 11; i++) {
        draft.fields.push({ id: `detail-${i}`, label: `Detail ${i}`, type: "text", required: false, value: null, version: 0 });
      }
    }
    rig.control(provider, { login: "subscription", replyBytes: cap });
    const atCap = reply(await rig.form.turn(draft, [say(1, "fixture speech at the limit")]), provider);
    assert.equal(atCap.patch.set.description, "fixture edit");
    if (claude === "sdk") assert.equal(Buffer.byteLength(JSON.stringify(atCap.patch)), cap);
    assert.equal(rig.form.accept(atCap.receipt), true);

    rig.control(provider, { login: "subscription", replyBytes: cap + 1 });
    const overflow = await rig.form.turn(draft, [say(2, "fixture speech above the limit")]);
    assert.equal(rig.turns(provider).length, 2);
    if (provider === "claude") {
      reply(overflow, "codex");
      assert.equal(rig.turns("codex").length, 1);
      assert.deepEqual(context(rig.turns("codex")[0]!), context(rig.turns("claude")[1]!));
    } else {
      assert.deepEqual(overflow, { kind: "manual", reason: "providers-unavailable" });
      assert.equal(rig.turns("claude").length, 0);
    }

    // Check the adapter itself so the service's independent size check cannot mask a regression.
    const signal = AbortSignal.timeout(8_000);
    const prepared = await llmRunner(provider).prepareFormConversation?.(signal);
    assert.ok(prepared && prepared !== "signed-out");
    const run = () => prepared.run("fixture speech for the direct adapter check", {
      model: MODEL[provider], signal, timeoutMs: 8_000, systemPrompt: "",
      schema: renderJsonSchema(voiceFormPatchSchema(draft)),
    });
    await assert.rejects(run(), claude === "sdk" ? /Form subscription attempt failed/ : /Form subscription reply exceeds the limit/);
    assert.equal(rig.turns(provider).length, 3);

    if (claude !== "sdk") {
      await t.test(`${transport} counts stderr with stdout at and above the reply byte cap`, async () => {
        rig.control(provider, { login: "subscription", replyBytes: cap, padReplyOnStderr: true });
        const atCombinedCap = await run();
        assert.deepEqual(JSON.parse(atCombinedCap.text), {
          set: { description: "fixture edit" }, unsure: [], submitIntent: { wants: false, confidence: 0.99 },
        });

        rig.control(provider, { login: "subscription", replyBytes: cap + 1, padReplyOnStderr: true });
        await assert.rejects(run(), { message: "Form subscription reply exceeds the limit" });
        assert.equal(rig.turns(provider).length, 5);
      });
    }
  });
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

for (const [provider, claude, outcome] of [
  ["claude", "print", "Claude print subprocess"],
  ["claude", "sdk", "Claude SDK subprocess and its same-group descendant"],
  ["codex", "print", "Codex exec subprocess and removes its private turn directory"],
] as const) {
  test(`disposal aborts the actual ${outcome}`, async t => {
    const rig = setup(t, claude);
    if (provider === "codex") rig.control("claude", { login: "out" });
    rig.control(provider, { login: "subscription", failure: "hang" });
    const pending = rig.form.turn(snapshot(), [say(1, "fixture speech for disposal")]);
    for (let index = 0; index < 100 && !rig.turns(provider).length; index++) await delay(15);
    const turn = rig.turns(provider)[0];
    assert.ok(turn);
    const pids = [turn.pid];
    if (claude === "sdk") {
      const descendantPid = turn.descendantPid;
      assert.ok(descendantPid && descendantPid > 0);
      assert.notEqual(descendantPid, turn.pid);
      t.after(() => {
        if (pidExists(descendantPid)) process.kill(descendantPid, "SIGKILL");
      });
      pids.push(descendantPid);
    }
    for (const pid of pids) assert.equal(pidExists(pid), true, `fixture PID ${pid} started`);
    const turnDirectory = provider === "codex" ? codexTurnDirectory(turn) : null;
    if (turnDirectory) assert.equal(existsSync(turnDirectory), true);
    rig.form.dispose();
    assert.deepEqual(await pending, { kind: "disposed" });
    for (let index = 0; index < 100 && (pids.some(pidExists) || (turnDirectory && existsSync(turnDirectory))); index++) await delay(15);
    for (const pid of pids) assert.equal(pidExists(pid), false, `fixture PID ${pid} exited after disposal`);
    if (turnDirectory) assert.equal(existsSync(turnDirectory), false);
  });
}
