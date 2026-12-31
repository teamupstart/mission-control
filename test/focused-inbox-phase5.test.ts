import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test, { after, type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  FOCUSED_INBOX_FLAG_ID,
  INBOX_SETTINGS_HUB_FLAG_ID,
  REPLY_BRIEFS_FLAG_ID,
  GEMINI_INTEGRATION_FLAG_ID,
  INBOX_TITLE_BAR_FLAG_ID,
} from "../src/shared/feature-flag-registry.ts";
import { FEATURE_FLAGS_DEFAULTS, type FeatureFlagsConfig } from "../src/shared/feature-flags.ts";
import {
  AUTOMATIC_SUMMARIES_DISCLOSURE,
  buildInboxSummaryPrompts,
  DEFAULT_INBOX_AUTOMATIC_SUMMARIES,
  INBOX_SUMMARY_FALLBACK_LABELS,
  INBOX_SUMMARY_MAX_RESULT_BYTES,
  prepareSummaryInvocation,
  requiredEligibleOrdinals,
  validateExtractiveSummary,
  type InboxReplyGroupSummary,
} from "../src/shared/inbox/automatic-summaries.ts";
import { replyBatchSnapshotToken } from "../src/shared/inbox/reply-groups.ts";
import { LLM_JOB_IDS, LLM_JOB_SPECS } from "../src/shared/llm-jobs.ts";
import { HarnessesConfigSchema, UI_CONFIG_DEFAULTS, UiConfigPatchSchema, UiConfigSchema } from "../src/shared/protocol.ts";
import type { VoiceReplyItem } from "../src/shared/voice-replies.ts";
import {
  SETTINGS_BACKUP_FORMAT,
  SETTINGS_BACKUP_FORMAT_VERSION,
} from "../src/shared/settings-backups.ts";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { InboxSettingsPanel } from "../src/web/components/InboxSettingsPanel.tsx";
import { LlmSettingsPanel } from "../src/web/components/LlmSettingsPanel.tsx";
import {
  ReplyGroupCard,
  resetSummaryDisclosureForTests,
  type InboxReplyControls,
} from "../src/web/components/ReplyCard.tsx";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import { settingsControls } from "../src/web/lib/settings-search.ts";
import { mkReport } from "./helpers/report-fixture.ts";
import { mkSession } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-focused-inbox-phase5-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb, openDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { getUiConfig, setUiConfig } = await import("../src/server/ui-config.ts");
const { Registry, invalidatesReportCounts } = await import("../src/server/registry.ts");
const {
  ReplyManager,
  readSummaryActivationState,
  syncSummaryActivationState,
} = await import("../src/server/voice-replies.ts");
const { InboxSummaryScheduler } = await import("../src/server/inbox-summary-scheduler.ts");
const {
  claudeReplyProvider,
  codexReplyProvider,
  currentRunnerProvenance,
  geminiReplyProvider,
  piReplyProvider,
} = await import("../src/server/harness/reply-provider.ts");
const { harnessFor } = await import("../src/server/harness/index.ts");
const { runJobStructured } = await import("../src/server/llm/jobs.ts");
const { runClaudeSdkOneShot } = await import("../src/server/llm/claude-sdk.ts");
const { codexRunner, configureCodexRunnerTransport } = await import("../src/server/llm/codex.ts");
const { geminiRunner, configureGeminiRunnerTransport } = await import("../src/server/llm/gemini.ts");
const { claudeRunner } = await import("../src/server/llm/claude.ts");
const {
  captureSettingsConfig,
  mergeSettingPayload,
  restoreSettingsConfigInTransaction,
  settingPayloadForEntry,
  stageSettingsConfigRestore,
} = await import("../src/server/settings-backups/config-registry.ts");
const { captureSettingsCatalogs, settingsCatalogCounts } = await import("../src/server/settings-backups/catalogs.ts");
const { createSettingsBackupEnvelope } = await import("../src/server/settings-backups/format.ts");
const { migrateSettingsBackupSnapshot, stageSettingsBackupSnapshot } = await import("../src/server/settings-backups/restore.ts");
const { WorkflowStore } = await import("../src/server/workflows/store.ts");
const { dispatchSetting } = await import("../src/server/settings-dispatcher.ts");
const { baseSessionSettings } = await import("../src/server/session-settings.ts");
const { typedSettings } = await import("../src/server/session-settings-owners.ts");
const { specializedSettings } = await import("../src/server/session-settings-specialized.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { buildApp } = await import("../src/server/routes.ts");

const T0 = 1_800_000_000_000;
const CONV_A = "conv:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const LOOPBACK = { host: "127.0.0.1:7317", origin: "http://127.0.0.1:7317" };

function buildTestApp() {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const tasks = new TaskManager(registry);
  const queues = new QueueManager(registry);
  return buildApp({ registry, reviews, tasks, queues });
}

class FakeClock {
  nowMs = T0;
  private nextId = 1;
  private readonly tasks = new Map<number, { due: number; fn: () => void }>();

  readonly now = () => this.nowMs;
  readonly timers = {
    set: (fn: () => void, ms: number) => {
      const id = this.nextId++;
      this.tasks.set(id, { due: this.nowMs + Math.max(0, ms), fn });
      return id;
    },
    clear: (handle: unknown) => {
      this.tasks.delete(handle as number);
    },
  };

  async advance(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    while (true) {
      let next: { id: number; due: number; fn: () => void } | null = null;
      for (const [id, entry] of this.tasks.entries()) {
        if (entry.due <= target && (next === null || entry.due < next.due)) {
          next = { id, due: entry.due, fn: entry.fn };
        }
      }
      if (!next) break;
      this.tasks.delete(next.id);
      this.nowMs = next.due;
      next.fn();
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.nowMs = target;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function mkReply(over: Partial<VoiceReplyItem> & { id: string }): VoiceReplyItem {
  return {
    sessionId: "sdk:finch",
    taskId: null,
    repository: "/repo",
    author: { key: "session:sdk:finch", name: "Finch", residentProfileId: null },
    voiceId: "supertonic-3/F1",
    channel: "voice",
    text: "Default reply text.",
    truncated: false,
    playable: true,
    filedAt: T0,
    followUpTaskId: null,
    conversationKey: CONV_A,
    deliveryReason: "not-admitted",
    ...over,
  };
}

function withFlags(t: TestContext, flags: Record<string, boolean>) {
  for (const [id, enabled] of Object.entries(flags)) {
    const res = applyFeatureFlagIntent({ kind: "flag", id: id as never, enabled });
    assert.ok(res.ok, `set flag ${id}=${enabled}`);
  }
  t.after(() => {
    for (const id of Object.keys(flags).reverse()) {
      applyFeatureFlagIntent({ kind: "flag", id: id as never, enabled: false });
    }
    setUiConfig({ inbox: UI_CONFIG_DEFAULTS.inbox });
    openDb().exec(
      "DELETE FROM voice_replies; DELETE FROM reply_mutes; DELETE FROM reports; DELETE FROM operator_request_deliveries; DELETE FROM inbox_summary_state;",
    );
  });
}

function seedFiledReplyRow(
  reply: VoiceReplyItem,
  opts: {
    summaryEpoch?: number | null;
    providerProvenance?: string | null;
    providerRunner?: string | null;
  } = {},
): void {
  openDb().prepare(`INSERT OR REPLACE INTO voice_replies (
    request_id, session_id, speaker_key, voice_id, author_name, author_spoken_name,
    task_id, repository, channel, written_text, truncated, takeaway, covers, state,
    staged_at, confirmed_at, filed_at, conversation_key, delivery_reason,
    summary_epoch, provider_provenance, provider_runner
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'filed', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      reply.id,
      reply.sessionId,
      reply.author.key,
      reply.voiceId,
      reply.author.name,
      reply.author.labels?.spoken ?? null,
      reply.taskId,
      reply.repository,
      reply.channel,
      reply.text,
      Number(reply.truncated),
      reply.playable ? "Spoken takeaway." : null,
      reply.filedAt,
      reply.filedAt,
      reply.filedAt,
      reply.conversationKey ?? null,
      reply.deliveryReason ?? null,
      opts.summaryEpoch ?? null,
      opts.providerProvenance ?? null,
      opts.providerRunner ?? null,
    );
}

// ---- 1. Settings, partial restore opt-out preservation, access control, and job registry (A5) ----

test("inbox.automaticSummaries defaults on, preserves sibling fields, keeps explicit false on partial restore, and enforces operator-only access", async (t) => {
  assert.equal(DEFAULT_INBOX_AUTOMATIC_SUMMARIES, true);
  assert.equal(getUiConfig().inbox.automaticSummaries, true);
  assert.equal(UiConfigSchema.parse({ inbox: { automaticSummaries: false } }).inbox.automaticSummaries, false);
  assert.equal(UiConfigPatchSchema.safeParse({ inbox: { automaticSummaries: "yes" } }).success, false);

  // Partial update preserves writtenDetail and categories.
  setUiConfig({ inbox: { writtenDetail: "detailed", categories: { stuck: false } } });
  setUiConfig({ inbox: { automaticSummaries: false } });
  assert.equal(getUiConfig().inbox.automaticSummaries, false);
  assert.equal(getUiConfig().inbox.writtenDetail, "detailed");
  assert.equal(getUiConfig().inbox.categories.stuck, false);

  // Partial or older backup snapshot omitting `inbox.automaticSummaries` preserves explicit local `false`.
  const currentUi = getUiConfig();
  const captured = captureSettingsConfig().find((e) => e.domain === "ui");
  assert.ok(captured);
  assert.equal((captured.payload as { inbox: { automaticSummaries: boolean } }).inbox.automaticSummaries, false);

  const olderPayload = settingPayloadForEntry(APP_CONFIG_ENTRIES.ui, currentUi) as Record<string, unknown>;
  const { automaticSummaries: _omitted, ...legacyInbox } = olderPayload.inbox as Record<string, unknown>;
  const merged = mergeSettingPayload(APP_CONFIG_ENTRIES.ui, currentUi, {
    ...olderPayload,
    inbox: { ...legacyInbox, writtenDetail: "concise" },
  }) as { inbox: { automaticSummaries: boolean; writtenDetail: string } };
  assert.equal(merged.inbox.automaticSummaries, false, "explicit opt-out must survive partial restore");
  assert.equal(merged.inbox.writtenDetail, "concise");

  // Full snapshot with explicit false restores false over a true installation.
  setUiConfig({ inbox: { automaticSummaries: true } });
  const restoredFalse = mergeSettingPayload(APP_CONFIG_ENTRIES.ui, getUiConfig(), {
    ...olderPayload,
    inbox: { ...legacyInbox, automaticSummaries: false },
  }) as { inbox: { automaticSummaries: boolean } };
  assert.equal(restoredFalse.inbox.automaticSummaries, false);

  // HTTP route gating and operator-only access.
  const app = buildTestApp();
  t.after(() => {
    setUiConfig({ inbox: UI_CONFIG_DEFAULTS.inbox });
    applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  });

  // Flag off -> 404.
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  const offRes = await app.request("/api/ui/config", {
    method: "PUT",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({ inbox: { automaticSummaries: false } }),
  });
  assert.equal(offRes.status, 404);

  // Flag on -> agent/foreman refused (403), operator allowed (200).
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  for (const actor of ["agent", "foreman"]) {
    const blocked = await app.request("/api/ui/config", {
      method: "PUT",
      headers: { ...LOOPBACK, "content-type": "application/json", "x-mission-operation-actor": actor },
      body: JSON.stringify({ inbox: { automaticSummaries: false } }),
    });
    assert.equal(blocked.status, 403, `${actor} must not mutate inbox.automaticSummaries`);
  }
  const okRes = await app.request("/api/ui/config", {
    method: "PUT",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({ inbox: { automaticSummaries: false } }),
  });
  assert.equal(okRes.status, 200);
  assert.equal(getUiConfig().inbox.automaticSummaries, false);

  // Session settings: find and get work while focused-inbox is on, set is protected.
  const neverWrite = (): never => assert.fail("protected setting must never write");
  const catalog = () => [
    ...baseSessionSettings,
    ...typedSettings({
      harnesses: neverWrite, foreman: neverWrite, inspector: neverWrite, llm: neverWrite, shipping: neverWrite,
      skills: neverWrite, cost: neverWrite, costDashboard: neverWrite, worktrees: neverWrite, storageLimits: neverWrite, backups: neverWrite,
      workflows: neverWrite,
    })(),
    ...specializedSettings({ away: neverWrite, repoIndex: neverWrite }),
  ];
  const found = dispatchSetting({ operation: "find", query: "automatic summaries" }, catalog(), () => null);
  assert.ok(found.ok && found.operation === "find");
  assert.ok(found.matches.some((m) => m.key === "ui.inbox.automaticSummaries"));
  const read = dispatchSetting({ operation: "get", key: "ui.inbox.automaticSummaries" }, catalog(), () => null);
  assert.ok(read.ok && read.operation === "get" && read.value === false);
  const denied = dispatchSetting({ operation: "set", key: "ui.inbox.automaticSummaries", value: true }, catalog(), () => null);
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.error, "protected");

  // Searchable control exists under focused-inbox.
  const controls = settingsControls({ enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: true } });
  assert.ok(controls.some((c) => c.id === "inbox-automatic-summaries"));
});

test("inbox-summary job is gated on focused-inbox, refuses provider overrides, and rejects calls without explicit verified runner", async (t) => {
  assert.ok(LLM_JOB_IDS.includes("inbox-summary"));
  assert.equal(LLM_JOB_SPECS["inbox-summary"].previewFlag, FOCUSED_INBOX_FLAG_ID);
  assert.equal(LLM_JOB_SPECS["inbox-summary"].originalProviderOnly, true);
  assert.equal(LLM_JOB_SPECS["inbox-summary"].envVar, "MISSION_INBOX_SUMMARY_MODEL");

  await assert.rejects(
    () => runJobStructured("inbox-summary", "hi", () => null, "test"),
    /requires an explicit verified runner/,
  );

  const app = buildTestApp();
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false }));

  // Flag off -> 404.
  const offRes = await app.request("/api/llm/config", {
    method: "PUT",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({ models: { "inbox-summary": "claude-haiku-4-5" } }),
  });
  assert.equal(offRes.status, 404);

  // Flag on -> provider override refused (400), model override allowed (200).
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  const badRunner = await app.request("/api/llm/config", {
    method: "PUT",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({ runners: { "inbox-summary": "codex" } }),
  });
  assert.equal(badRunner.status, 400);

  const okModel = await app.request("/api/llm/config", {
    method: "PUT",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({ models: { "inbox-summary": "claude-haiku-4-5" } }),
  });
  assert.equal(okModel.status, 200);
});

// ---- 2. Harness provider provenance & durable activation boundary ----

test("harness replyProvider verifies original provider/account provenance, rejects proxies/mixed turns/unknown Pi routes, and stores no raw secrets", () => {
  const secretKey = "sk-ant-super-secret-value-1234567890";
  const customUrl = "https://proxy.internal.example/v1";
  const env = { ANTHROPIC_API_KEY: secretKey, ANTHROPIC_BASE_URL: customUrl };

  const claudeSession = mkSession({ id: "sdk:c1", agent: "claude", runtime: "sdk" });
  const verified = claudeReplyProvider.resolve({
    session: claudeSession,
    generation: { provider: "anthropic", model: "claude-sonnet-4-6", endpoint: customUrl },
    mixedProviders: false,
    env,
  });
  assert.ok(verified);
  assert.equal(verified.runner, "claude");
  assert.match(verified.provenanceKey, /^prov:v1:[0-9a-f]{32}$/);
  assert.ok(!verified.provenanceKey.includes(secretKey), "provenance key must never leak credentials");
  assert.ok(!verified.provenanceKey.includes("proxy.internal.example"), "provenance key must never leak endpoint URL");

  // Terminal sessions and conflicting saved agentEnvironment overrides fail closed.
  const claudeTerm = mkSession({ id: "proc:ttys001:999:1", agent: "claude", runtime: "terminal" });
  assert.equal(claudeReplyProvider.resolve({
    session: claudeTerm,
    generation: { provider: "anthropic", model: "claude-sonnet-4-6" },
    mixedProviders: false,
    env,
  }), null);
  assert.equal(claudeReplyProvider.resolve({
    session: claudeSession,
    generation: { provider: "anthropic", model: "claude-sonnet-4-6", endpoint: customUrl },
    mixedProviders: false,
    env,
    agentEnvNames: ["CLAUDE_CONFIG_DIR"],
  }), null);
  assert.ok(claudeReplyProvider.resolve({
    session: claudeSession,
    generation: { provider: "anthropic", model: "claude-sonnet-4-6", endpoint: customUrl },
    mixedProviders: false,
    env,
    agentEnvNames: ["NODE_EXTRA_CA_CERTS"],
  }));

  // Endpoint mismatch, mixed providers, or non-Claude model fails closed.
  assert.equal(claudeReplyProvider.resolve({
    session: claudeSession,
    generation: { provider: "anthropic", model: "claude-sonnet-4-6", endpoint: "https://other.proxy/v1" },
    mixedProviders: false,
    env,
  }), null);
  assert.equal(claudeReplyProvider.resolve({
    session: claudeSession,
    generation: { provider: "anthropic", model: "claude-sonnet-4-6" },
    mixedProviders: true,
    env,
  }), null);
  assert.equal(claudeReplyProvider.resolve({
    session: claudeSession,
    generation: { provider: "openrouter", model: "gpt-5" },
    mixedProviders: false,
    env,
  }), null);

  // Codex rejects custom third-party providers, terminal sessions, and CODEX_HOME overrides.
  const codexSession = mkSession({ id: "sdk:x1", agent: "codex", runtime: "sdk" });
  assert.equal(codexReplyProvider.resolve({
    session: codexSession,
    generation: { provider: "openrouter", model: "gpt-5" },
    mixedProviders: false,
    env: {},
  }), null);
  assert.equal(codexReplyProvider.resolve({
    session: mkSession({ id: "proc:ttys002:999:1", agent: "codex", runtime: "terminal" }),
    generation: { provider: "openai", model: "gpt-5.4" },
    mixedProviders: false,
    env: {},
  }), null);
  assert.equal(codexReplyProvider.resolve({
    session: codexSession,
    generation: { provider: "openai", model: "gpt-5.4" },
    mixedProviders: false,
    env: {},
    agentEnvNames: ["CODEX_HOME"],
  }), null);
  const codexOk = codexReplyProvider.resolve({
    session: codexSession,
    generation: { provider: "openai", model: "gpt-5.4" },
    mixedProviders: false,
    env: {},
  });
  assert.equal(codexOk?.runner, "codex");

  // Pi manages its own auth store and always fails closed, even when daemon API keys are set.
  const piSession = mkSession({ id: "sdk:p1", agent: "pi", runtime: "sdk" });
  assert.equal(piReplyProvider.resolve({
    session: piSession,
    generation: { provider: "openrouter", model: "anthropic/claude-sonnet-4" },
    mixedProviders: false,
    env: { ANTHROPIC_API_KEY: secretKey },
  }), null);
  assert.equal(piReplyProvider.resolve({
    session: piSession,
    generation: { provider: "anthropic", model: "claude-sonnet-4-6" },
    mixedProviders: false,
    env: { ANTHROPIC_API_KEY: secretKey },
  }), null);

  // Gemini & Factory capabilities.
  const geminiSession = mkSession({ id: "sdk:g1", agent: "gemini", runtime: "sdk" });
  assert.equal(geminiReplyProvider.resolve({
    session: geminiSession,
    generation: { provider: "google", model: "gemini-2.5-flash" },
    mixedProviders: false,
    env: {},
  })?.runner, "gemini");
  assert.equal(geminiReplyProvider.resolve({
    session: geminiSession,
    generation: { provider: "google", model: "gemini-2.5-flash" },
    mixedProviders: false,
    env: {},
    agentEnvNames: ["GEMINI_API_KEY"],
  }), null);
  assert.equal(harnessFor("factory").replyProvider, null);
});

test("durable activation epoch increments on re-enable so pre-opt-out rows never join a later epoch", (t) => {
  withFlags(t, { [FOCUSED_INBOX_FLAG_ID]: true, [REPLY_BRIEFS_FLAG_ID]: false });
  openDb().exec("DELETE FROM inbox_summary_state;");

  const s1 = syncSummaryActivationState(T0);
  assert.equal(s1.recordingActive, true);
  assert.equal(s1.activeEpoch, 1);

  // Steady restart keeps epoch 1.
  const s1Again = syncSummaryActivationState(T0 + 1000);
  assert.equal(s1Again.activeEpoch, 1);
  assert.equal(s1Again.recordingActive, true);

  // Opt-out pauses recording.
  setUiConfig({ inbox: { automaticSummaries: false } });
  const paused = syncSummaryActivationState(T0 + 2000);
  assert.equal(paused.recordingActive, false);
  assert.equal(paused.activeEpoch, 1);

  setUiConfig({ inbox: { automaticSummaries: true } });
  const resumed = syncSummaryActivationState(T0 + 3000);
  assert.equal(resumed.recordingActive, true);
  assert.equal(resumed.activeEpoch, 2);
  assert.deepEqual(readSummaryActivationState(), { activeEpoch: 2, recordingActive: true });
});

// ---- 3. Real adapter isolation proof with fixture transports ----

test("real Claude SDK adapter enforces strict isolation flags, no persistence, and content-free errors when isolated=true", async () => {
  assert.equal(claudeRunner.isolatedCallSupported, true);

  let capturedOptions: Record<string, unknown> | null = null;
  const fixtureResult = await runClaudeSdkOneShot(
    "UNTRUSTED_SECRET_REPLY_BODY",
    {
      model: "claude-haiku-4-5",
      systemPrompt: "Select verbatim paragraphs.",
      schema: { type: "object" },
      isolated: true,
    },
    {
      executable: async () => "/fake/claude",
      env: () => ({ PATH: "/usr/bin" }),
      query: async (args) => {
        capturedOptions = args.options as unknown as Record<string, unknown>;
        return (async function* () {
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: "sess-iso-1",
            structured_output: { selections: [] },
          };
        })() as never;
      },
    },
  );
  assert.equal(fixtureResult.text, JSON.stringify({ selections: [] }));
  assert.ok(capturedOptions);
  const opts = capturedOptions as Record<string, unknown>;
  assert.deepEqual(opts.tools, []);
  assert.equal(opts.persistSession, false);
  assert.deepEqual(opts.settingSources, []);
  assert.equal(opts.strictMcpConfig, true);
  assert.deepEqual(opts.extraArgs, { "disable-slash-commands": null, "no-chrome": null });
  const settings = JSON.parse(String(opts.settings)) as {
    disableClaudeAiConnectors: boolean;
    disableAllHooks: boolean;
    permissions: { deny: string[] };
  };
  assert.equal(settings.disableClaudeAiConnectors, true);
  assert.equal(settings.disableAllHooks, true);
  assert.ok(settings.permissions.deny.includes("mcp__*"));
  const env = opts.env as Record<string, string>;
  assert.equal(env.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
  assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
  assert.equal(env.ENABLE_TOOL_SEARCH, "false");

  // Error on isolated path must never leak prompt or raw stderr.
  await assert.rejects(
    () =>
      runClaudeSdkOneShot(
        "TOP_SECRET_USER_TEXT",
        { model: "claude-haiku-4-5", isolated: true },
        {
          executable: async () => "/fake/claude",
          env: () => ({ PATH: "/usr/bin" }),
          query: async (args) => {
            (args.options as { stderr?: (d: string) => void }).stderr?.("LEAKED_STDERR_TOP_SECRET_USER_TEXT");
            throw new Error("LEAKED_ERROR_TOP_SECRET_USER_TEXT");
          },
        },
      ),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(!msg.includes("TOP_SECRET_USER_TEXT"), `isolated error leaked prompt/stderr: ${msg}`);
      return true;
    },
  );

  // Codex SDK and Gemini headless fail closed for isolated calls.
  const restoreCodex = configureCodexRunnerTransport(() => "sdk");
  try {
    assert.equal(codexRunner.isolatedCallSupported, false);
    await assert.rejects(() => codexRunner.run("hello", { isolated: true }), /cannot guarantee an isolated/);
  } finally {
    restoreCodex();
  }
  const restoreCodexExec = configureCodexRunnerTransport(() => "exec");
  try {
    assert.equal(codexRunner.isolatedCallSupported, true);
  } finally {
    restoreCodexExec();
  }

  const restoreGeminiHeadless = configureGeminiRunnerTransport(() => "headless");
  try {
    assert.equal(geminiRunner.isolatedCallSupported, false);
    await assert.rejects(() => geminiRunner.run("hello", { isolated: true }), /cannot guarantee an isolated/);
  } finally {
    restoreGeminiHeadless();
  }
  const restoreGeminiSdk = configureGeminiRunnerTransport(() => "sdk", {
    env: () => ({ GEMINI_API_KEY: "test-key" }),
    createClient: () => ({
      models: {
        generateContent: async () => ({ text: JSON.stringify({ selections: [] }), responseId: "g-1" }),
      },
    }),
  });
  try {
    assert.equal(geminiRunner.isolatedCallSupported, true);
    const out = await geminiRunner.run("test", { model: "gemini-2.5-flash", isolated: true });
    assert.equal(out, JSON.stringify({ selections: [] }));
  } finally {
    restoreGeminiSdk();
  }
});

// ---- 4. Extractive validator: Fixture 1, Fixture 2, repeat rules, privacy, and bounds (A6) ----

test("extractive validator enforces exact verbatim match (Fixture 1), full coverage & corrections (Fixture 2), consecutive repeats, and 4 KiB cap", () => {
  // Fixture 1: Reply 1 = "CI is still running.", Reply 2 = "Review requested."
  const f1r1 = mkReply({ id: "f1-1", filedAt: T0 + 1000, text: "CI is still running." });
  const f1r2 = mkReply({ id: "f1-2", filedAt: T0 + 2000, text: "Review requested." });
  const f1Token = replyBatchSnapshotToken(CONV_A, [f1r1, f1r2]);
  const prep1 = prepareSummaryInvocation({
    groupKey: CONV_A,
    snapshotToken: f1Token,
    detail: "concise",
    providerLabel: "Claude Code",
    fullGroupReplies: [f1r1, f1r2],
    eligibleReplyIds: new Set([f1r1.id, f1r2.id]),
  });
  assert.ok(prep1.ok);

  // Fixture 1: altered quote ("CI passed.") citing Reply 1 paragraph 1.
  const rejectedHallucination = validateExtractiveSummary({
    invocation: prep1.invocation,
    currentEligibleReplies: [f1r1, f1r2],
    currentSnapshotToken: f1Token,
    currentDetail: "concise",
    candidate: {
      selections: [
        { replyOrdinal: 1, paragraphOrdinal: 1, quote: "CI passed." },
        { replyOrdinal: 2, paragraphOrdinal: 1, quote: "Review requested." },
      ],
    },
    generation: 1,
    now: T0 + 20_000,
  });
  assert.equal(rejectedHallucination.ok, false);

  // Extra field rejected.
  const rejectedExtra = validateExtractiveSummary({
    invocation: prep1.invocation,
    currentEligibleReplies: [f1r1, f1r2],
    currentSnapshotToken: f1Token,
    currentDetail: "concise",
    candidate: {
      selections: [
        { replyOrdinal: 1, paragraphOrdinal: 1, quote: "CI is still running.", extra: true },
        { replyOrdinal: 2, paragraphOrdinal: 1, quote: "Review requested." },
      ],
    },
    generation: 1,
    now: T0 + 20_000,
  });
  assert.equal(rejectedExtra.ok, false);

  const f1Ok = validateExtractiveSummary({
    invocation: prep1.invocation,
    currentEligibleReplies: [f1r1, f1r2],
    currentSnapshotToken: f1Token,
    currentDetail: "concise",
    candidate: {
      selections: [
        { replyOrdinal: 2, paragraphOrdinal: 1, quote: "Review requested." },
        { replyOrdinal: 1, paragraphOrdinal: 1, quote: "CI is still running." },
      ],
    },
    generation: 1,
    now: T0 + 20_000,
  });
  assert.equal(f1Ok.ok, true);
  if (f1Ok.ok) {
    assert.deepEqual(
      f1Ok.summary.selections.map((s) => ({ replyId: s.replyId, role: s.role, filedAt: s.filedAt, text: s.text })),
      [
        { replyId: "f1-1", role: "earlier", filedAt: T0 + 1000, text: "CI is still running." },
        { replyId: "f1-2", role: "latest", filedAt: T0 + 2000, text: "Review requested." },
      ],
    );
  }

  // Dropped negation rejected.
  const neg1 = mkReply({ id: "neg-1", filedAt: T0 + 1000, text: "Tests did not pass on macOS." });
  const neg2 = mkReply({ id: "neg-2", filedAt: T0 + 2000, text: "Logs saved for inspection." });
  const negToken = replyBatchSnapshotToken(CONV_A, [neg1, neg2]);
  const prepNeg = prepareSummaryInvocation({
    groupKey: CONV_A,
    snapshotToken: negToken,
    detail: "concise",
    providerLabel: "Claude Code",
    fullGroupReplies: [neg1, neg2],
    eligibleReplyIds: new Set([neg1.id, neg2.id]),
  });
  assert.ok(prepNeg.ok);
  assert.equal(
    validateExtractiveSummary({
      invocation: prepNeg.invocation,
      currentEligibleReplies: [neg1, neg2],
      currentSnapshotToken: negToken,
      currentDetail: "concise",
      candidate: {
        selections: [
          { replyOrdinal: 1, paragraphOrdinal: 1, quote: "Tests pass on macOS." },
          { replyOrdinal: 2, paragraphOrdinal: 1, quote: "Logs saved for inspection." },
        ],
      },
      generation: 1,
      now: T0 + 20_000,
    }).ok,
    false,
  );

  // Fixture 2: Reply 3 corrects Reply 1; omitting Reply 3 must be rejected.
  const f2r1 = mkReply({ id: "f2-1", filedAt: T0 + 1000, text: "CI passed." });
  const f2r2 = mkReply({ id: "f2-2", filedAt: T0 + 2000, text: "Review requested." });
  const f2r3 = mkReply({ id: "f2-3", filedAt: T0 + 3000, text: "Correction. CI failed on the release branch." });
  const f2Token = replyBatchSnapshotToken(CONV_A, [f2r1, f2r2, f2r3]);
  const prep2 = prepareSummaryInvocation({
    groupKey: CONV_A,
    snapshotToken: f2Token,
    detail: "concise",
    providerLabel: "Claude Code",
    fullGroupReplies: [f2r1, f2r2, f2r3],
    eligibleReplyIds: new Set([f2r1.id, f2r2.id, f2r3.id]),
  });
  assert.ok(prep2.ok);
  assert.deepEqual([...requiredEligibleOrdinals(prep2.invocation.sources)], [1, 2, 3]);

  const f2MissingCorrection = validateExtractiveSummary({
    invocation: prep2.invocation,
    currentEligibleReplies: [f2r1, f2r2, f2r3],
    currentSnapshotToken: f2Token,
    currentDetail: "concise",
    candidate: {
      selections: [
        { replyOrdinal: 1, paragraphOrdinal: 1, quote: "CI passed." },
        { replyOrdinal: 2, paragraphOrdinal: 1, quote: "Review requested." },
      ],
    },
    generation: 1,
    now: T0 + 20_000,
  });
  assert.equal(f2MissingCorrection.ok, false);

  // Missing distinct middle Reply rejected.
  const mid1 = mkReply({ id: "mid-1", filedAt: T0 + 1000, text: "Step one started." });
  const mid2 = mkReply({ id: "mid-2", filedAt: T0 + 2000, text: "Step two updated parser." });
  const mid3 = mkReply({ id: "mid-3", filedAt: T0 + 3000, text: "Review requested." });
  const midToken = replyBatchSnapshotToken(CONV_A, [mid1, mid2, mid3]);
  const prepMid = prepareSummaryInvocation({
    groupKey: CONV_A,
    snapshotToken: midToken,
    detail: "concise",
    providerLabel: "Claude Code",
    fullGroupReplies: [mid1, mid2, mid3],
    eligibleReplyIds: new Set([mid1.id, mid2.id, mid3.id]),
  });
  assert.ok(prepMid.ok);
  assert.equal(
    validateExtractiveSummary({
      invocation: prepMid.invocation,
      currentEligibleReplies: [mid1, mid2, mid3],
      currentSnapshotToken: midToken,
      currentDetail: "concise",
      candidate: {
        selections: [
          { replyOrdinal: 1, paragraphOrdinal: 1, quote: "Step one started." },
          { replyOrdinal: 3, paragraphOrdinal: 1, quote: "Review requested." },
        ],
      },
      generation: 1,
      now: T0 + 20_000,
    }).ok,
    false,
  );

  // Nonconsecutive repeat [A, B, A] keeps both occurrences of A.
  const nc1 = mkReply({ id: "nc-1", filedAt: T0 + 1000, text: "Build running." });
  const nc2 = mkReply({ id: "nc-2", filedAt: T0 + 2000, text: "Parser updated." });
  const nc3 = mkReply({ id: "nc-3", filedAt: T0 + 3000, text: "Build running." });
  const prepNc = prepareSummaryInvocation({
    groupKey: CONV_A,
    snapshotToken: replyBatchSnapshotToken(CONV_A, [nc1, nc2, nc3]),
    detail: "concise",
    providerLabel: "Claude Code",
    fullGroupReplies: [nc1, nc2, nc3],
    eligibleReplyIds: new Set([nc1.id, nc2.id, nc3.id]),
  });
  assert.ok(prepNc.ok);
  assert.deepEqual([...requiredEligibleOrdinals(prepNc.invocation.sources)], [1, 2, 3]);

  // Consecutive identical progress updates followed by a distinct compatible update.
  const rep1 = mkReply({ id: "rep-1", filedAt: T0 + 1000, text: "Build running." });
  const rep2 = mkReply({ id: "rep-2", filedAt: T0 + 2000, text: "Build running." });
  const rep3 = mkReply({ id: "rep-3", filedAt: T0 + 3000, text: "Review requested at https://github.com/org/repo/pull/99." });
  const repToken = replyBatchSnapshotToken(CONV_A, [rep1, rep2, rep3]);
  const prepRep = prepareSummaryInvocation({
    groupKey: CONV_A,
    snapshotToken: repToken,
    detail: "concise",
    providerLabel: "Claude Code",
    fullGroupReplies: [rep1, rep2, rep3],
    eligibleReplyIds: new Set([rep1.id, rep2.id, rep3.id]),
  });
  assert.ok(prepRep.ok);
  assert.deepEqual([...requiredEligibleOrdinals(prepRep.invocation.sources)], [2, 3]);
  const repOk = validateExtractiveSummary({
    invocation: prepRep.invocation,
    currentEligibleReplies: [rep1, rep2, rep3],
    currentSnapshotToken: repToken,
    currentDetail: "concise",
    candidate: {
      selections: [
        { replyOrdinal: 2, paragraphOrdinal: 1, quote: "Build running." },
        { replyOrdinal: 3, paragraphOrdinal: 1, quote: "Review requested at https://github.com/org/repo/pull/99." },
      ],
    },
    generation: 1,
    now: T0 + 20_000,
  });
  assert.equal(repOk.ok, true);
  if (repOk.ok) {
    assert.equal(repOk.summary.selections.length, 2);
    assert.equal(repOk.summary.selections[1]!.references[0]?.kind, "url");
    assert.ok(new TextEncoder().encode(JSON.stringify(repOk.summary)).byteLength <= INBOX_SUMMARY_MAX_RESULT_BYTES);
  }

  // Differing metadata (deliveryReason) disqualifies consecutive repeat collapsing.
  const repDiffMeta = mkReply({ id: "rep-2b", filedAt: T0 + 2000, text: "Build running.", deliveryReason: "held-during-call" });
  const prepDiffMeta = prepareSummaryInvocation({
    groupKey: CONV_A,
    snapshotToken: replyBatchSnapshotToken(CONV_A, [rep1, repDiffMeta, rep3]),
    detail: "concise",
    providerLabel: "Claude Code",
    fullGroupReplies: [rep1, repDiffMeta, rep3],
    eligibleReplyIds: new Set([rep1.id, repDiffMeta.id, rep3.id]),
  });
  assert.ok(prepDiffMeta.ok);
  assert.deepEqual([...requiredEligibleOrdinals(prepDiffMeta.invocation.sources)], [1, 2, 3]);

  // Non-plain-text replies report `non-plain-text`, distinct from `sensitive-payload`.
  const codeReply = mkReply({ id: "code-1", filedAt: T0 + 1000, text: "Patch applied:\n\n```ts\nexport const ok = true;\n```" });
  const prepCode = prepareSummaryInvocation({
    groupKey: CONV_A,
    snapshotToken: replyBatchSnapshotToken(CONV_A, [codeReply, f1r2]),
    detail: "concise",
    providerLabel: "Claude Code",
    fullGroupReplies: [codeReply, f1r2],
    eligibleReplyIds: new Set([codeReply.id, f1r2.id]),
  });
  assert.equal(prepCode.ok, false);
  if (!prepCode.ok) {
    assert.equal(prepCode.reason, "non-plain-text");
    assert.ok(!INBOX_SUMMARY_FALLBACK_LABELS[prepCode.reason].includes("privacy check"));
  }

  // Sensitive payload rejected locally before invocation.
  const secretReply = mkReply({ id: "sec-1", filedAt: T0 + 1000, text: "Token is sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234" });
  const prepSecret = prepareSummaryInvocation({
    groupKey: CONV_A,
    snapshotToken: replyBatchSnapshotToken(CONV_A, [secretReply, f1r2]),
    detail: "concise",
    providerLabel: "Claude Code",
    fullGroupReplies: [secretReply, f1r2],
    eligibleReplyIds: new Set([secretReply.id, f1r2.id]),
  });
  assert.equal(prepSecret.ok, false);
  if (!prepSecret.ok) assert.equal(prepSecret.reason, "sensitive-payload");

  // Prompts wrap untrusted text cleanly and exclude markers/spoken blocks.
  const spokenReply = mkReply({ id: "sp-1", filedAt: T0 + 1000, text: "<spoken>Done now.</spoken>\n\n[mission-control:request id=abc]\nBuild finished." });
  const prepSpoken = prepareSummaryInvocation({
    groupKey: CONV_A,
    snapshotToken: replyBatchSnapshotToken(CONV_A, [spokenReply, f1r2]),
    detail: "concise",
    providerLabel: "Claude Code",
    fullGroupReplies: [spokenReply, f1r2],
    eligibleReplyIds: new Set([spokenReply.id, f1r2.id]),
  });
  assert.ok(prepSpoken.ok);
  const built = buildInboxSummaryPrompts(prepSpoken.invocation);
  assert.ok(!built.prompt.includes("<spoken>"));
  assert.ok(!built.prompt.includes("[mission-control:request"));
  assert.ok(built.prompt.includes("<<<UNTRUSTED_REPLY ordinal=1>>>"));
  assert.ok(built.prompt.includes("Build finished."));
});

// ---- 5. Scheduler A6: fake clock, payload capture, call counter, races, invalidation, and diagnostics ----

test("scheduler emits no inbox_reply_summaries_clear events while feature is off or opted out", (t) => {
  withFlags(t, { [FOCUSED_INBOX_FLAG_ID]: false });

  const clock = new FakeClock();
  const registry = new Registry();
  const replyPort = {
    onReplyFiled: () => () => {},
    replySummaryMetadata: () => new Map(),
  };
  const clears: unknown[] = [];
  const scheduler = new InboxSummaryScheduler(registry, replyPort, {
    now: clock.now,
    timers: clock.timers,
    env: () => ({}),
    agentEnvNames: () => [],
    runnerAvailable: () => true,
    runnerIsolated: () => true,
  });
  t.after(() => scheduler.stop());

  registry.on("event", (ev) => {
    if (ev.type === "inbox_reply_summaries_clear") clears.push(ev);
  });

  const r1 = mkReply({ id: "off-1", filedAt: clock.now() + 10, text: "Flag off reply." });
  registry.upsertVoiceReply(r1);
  registry.removeVoiceReply(r1.id);
  registry.upsertReport(mkReport({ id: "off-rep-1", rootId: "off-rep-1", sessionId: r1.sessionId, author: r1.author }));
  registry.setReportMutes([{ authorKey: r1.author.key, authorName: r1.author.name, mutedAt: clock.now() }]);
  registry.setReplyMutes([{ sourceKey: r1.author.key, authorName: r1.author.name, mutedAt: clock.now() }]);
  registry.emitAttentionDismissalsChanged();
  assert.equal(clears.length, 0, "disabled scheduler must not broadcast inbox_reply_summaries_clear on unrelated events");
});

test("while Reply briefs is on, new replies in one conversation make no summary call", async (t) => {
  withFlags(t, {
    voice: true, "voice-spoken-replies": true, "voice-inbox-replies": true,
    [FOCUSED_INBOX_FLAG_ID]: true, [REPLY_BRIEFS_FLAG_ID]: true,
  });
  setUiConfig({ inbox: { automaticSummaries: true } });
  const clock = new FakeClock();
  const registry = new Registry();
  const replies = new ReplyManager(registry, { now: clock.now, timers: clock.timers });
  const listeners = new Set<(reply: VoiceReplyItem) => void>();
  let calls = 0;
  const scheduler = new InboxSummaryScheduler(registry, {
    onReplyFiled: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    replySummaryMetadata: (ids) => replies.replySummaryMetadata(ids),
  }, {
    now: clock.now, timers: clock.timers, env: () => ({}), runnerAvailable: () => true, runnerIsolated: () => true,
    executeModel: async () => { calls++; return { ok: false, cause: "transport" }; },
  });
  t.after(() => { scheduler.stop(); replies.stop(); });
  const fileThree = async (conversationKey: string, summaryEpoch: number) => {
    for (const n of [1, 2, 3]) {
      const reply = mkReply({ id: `${conversationKey.slice(5, 7)}-${n}`, conversationKey, filedAt: clock.now() + n, text: `Update ${n}.` });
      seedFiledReplyRow(reply, { summaryEpoch, providerProvenance: currentRunnerProvenance("claude", {}).provenanceKey, providerRunner: "claude" });
      registry.upsertVoiceReply(reply);
      for (const listener of listeners) listener(reply);
    }
    await clock.advance(120_000);
  };

  await fileThree(CONV_A, 1);
  assert.equal(calls, 0, "Reply briefs on");

  // The same replies in another conversation are summarized once the preview is off.
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: REPLY_BRIEFS_FLAG_ID, enabled: false }).ok);
  await fileThree("conv:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", syncSummaryActivationState(clock.now()).activeEpoch);
  assert.ok(calls > 0, "Reply briefs off");
});

test("scheduler full A6 matrix through clean ReplyManager event seam with fake clock, payload capture, and call counter", async (t) => {
  withFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [INBOX_TITLE_BAR_FLAG_ID]: true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });

  const clock = new FakeClock();
  const registry = new Registry();
  const realReplies = new ReplyManager(registry, { now: clock.now, timers: clock.timers });
  const filedListeners = new Set<(reply: VoiceReplyItem) => void>();
  const replyPort = {
    onReplyFiled(listener: (reply: VoiceReplyItem) => void) {
      filedListeners.add(listener);
      return () => { filedListeners.delete(listener); };
    },
    replySummaryMetadata: (ids: readonly string[]) => realReplies.replySummaryMetadata(ids),
  };

  const claudeScope = currentRunnerProvenance("claude", {});
  const codexScope = currentRunnerProvenance("codex", {});
  let isolatedAllowed = true;
  let providerAvailable = true;

  const calls: Array<{ runner: string; prompt: string; systemPrompt: string }> = [];
  let modelHandler: (input: { runner: string; prompt: string; signal: AbortSignal }) => Promise<{ ok: true; value: unknown } | { ok: false; cause: "transport" | "parse" | "cancelled" }> =
    async () => ({ ok: false, cause: "transport" });

  const emittedEvents: Array<{ type: string; payload: unknown }> = [];
  registry.on("event", (ev) => {
    if (ev.type.startsWith("inbox_reply_summary")) {
      emittedEvents.push({ type: ev.type, payload: ev });
    }
  });

  const scheduler = new InboxSummaryScheduler(registry, replyPort, {
    now: clock.now,
    timers: clock.timers,
    env: () => ({}),
    runnerAvailable: () => providerAvailable,
    runnerIsolated: () => isolatedAllowed,
    executeModel: async (input) => {
      calls.push({ runner: input.runner, prompt: input.prompt, systemPrompt: input.systemPrompt });
      return modelHandler({ runner: input.runner, prompt: input.prompt, signal: input.signal });
    },
  });
  t.after(() => {
    scheduler.stop();
    realReplies.stop();
  });

  const activeEpoch = syncSummaryActivationState(clock.now()).activeEpoch;
  const emitFiled = (
    reply: VoiceReplyItem,
    meta: { summaryEpoch?: number | null; providerProvenance?: string | null; providerRunner?: string | null } = {
      summaryEpoch: activeEpoch,
      providerProvenance: claudeScope.provenanceKey,
      providerRunner: "claude",
    },
  ) => {
    seedFiledReplyRow(reply, meta);
    registry.upsertVoiceReply(reply);
    for (const listener of filedListeners) listener(reply);
  };

  // --- Negative Case 1: Single Reply -> 0 calls ---
  const r1 = mkReply({ id: "a6-1", filedAt: clock.now() + 100, text: "CI is still running." });
  emitFiled(r1);
  await clock.advance(30_000);
  assert.equal(calls.length, 0, "single reply must make zero model calls");

  // --- Negative Case 2: Old pre-activation only -> 0 calls ---
  const convOld = "conv:22222222222222222222222222222222";
  emitFiled(mkReply({ id: "old-1", conversationKey: convOld, filedAt: clock.now() + 100, text: "Old update 1." }), { summaryEpoch: null });
  emitFiled(mkReply({ id: "old-2", conversationKey: convOld, filedAt: clock.now() + 200, text: "Old update 2." }), { summaryEpoch: null });
  await clock.advance(30_000);
  assert.equal(calls.length, 0, "pre-activation replies must make zero model calls");

  // --- Negative Case 3: Mixed providers -> 0 calls ---
  const convMix = "conv:33333333333333333333333333333333";
  emitFiled(mkReply({ id: "mix-1", conversationKey: convMix, filedAt: clock.now() + 100, text: "From Claude." }), {
    summaryEpoch: activeEpoch, providerProvenance: claudeScope.provenanceKey, providerRunner: "claude",
  });
  emitFiled(mkReply({ id: "mix-2", conversationKey: convMix, filedAt: clock.now() + 200, text: "From Codex." }), {
    summaryEpoch: activeEpoch, providerProvenance: codexScope.provenanceKey, providerRunner: "codex",
  });
  await clock.advance(30_000);
  assert.equal(calls.length, 0, "mixed providers must make zero model calls");

  // --- Negative Case 4: Failed isolation -> 0 calls ---
  isolatedAllowed = false;
  const convIso = "conv:44444444444444444444444444444444";
  emitFiled(mkReply({ id: "iso-1", conversationKey: convIso, filedAt: clock.now() + 100, text: "Iso 1." }));
  emitFiled(mkReply({ id: "iso-2", conversationKey: convIso, filedAt: clock.now() + 200, text: "Iso 2." }));
  await clock.advance(30_000);
  assert.equal(calls.length, 0, "unproven isolation must make zero model calls");
  isolatedAllowed = true;

  // --- Negative Case 5: Disabled provider -> 0 calls ---
  providerAvailable = false;
  emitFiled(mkReply({ id: "iso-3", conversationKey: convIso, filedAt: clock.now() + 300, text: "Iso 3." }));
  await clock.advance(30_000);
  assert.equal(calls.length, 0, "disabled provider must make zero model calls");
  providerAvailable = true;

  // --- Negative Case 6: Fixture 1 hallucination ("CI passed.") -> rejected, zero cache write, zero AI event ---
  const r2 = mkReply({ id: "a6-2", filedAt: clock.now() + 400, text: "Review requested." });
  modelHandler = async () => ({
    ok: true,
    value: {
      selections: [
        { replyOrdinal: 1, paragraphOrdinal: 1, quote: "CI passed." },
        { replyOrdinal: 2, paragraphOrdinal: 1, quote: "Review requested." },
      ],
    },
  });
  emittedEvents.length = 0;
  emitFiled(r2);
  await clock.advance(16_000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.runner, "claude");
  assert.equal(scheduler.cachedSummary(CONV_A), null, "rejected candidate must write zero cache entries");
  assert.equal(registry.inboxReplySummarySnapshot().summaries.length, 0, "rejected candidate must emit no AI text in snapshots");
  assert.ok(!emittedEvents.some((e) => e.type === "inbox_reply_summary_upsert"), "rejected candidate must emit no AI upsert");
  assert.equal(registry.inboxReplySummarySnapshot().reasons[CONV_A], "validation-rejected");

  await clock.advance(65_000);
  const r3 = mkReply({ id: "a6-3", filedAt: clock.now() + 100, text: "Artifacts ready at https://github.com/org/repo/pull/77." });
  modelHandler = async () => ({
    ok: true,
    value: {
      selections: [
        { replyOrdinal: 1, paragraphOrdinal: 1, quote: "CI is still running." },
        { replyOrdinal: 2, paragraphOrdinal: 1, quote: "Review requested." },
        { replyOrdinal: 3, paragraphOrdinal: 1, quote: "Artifacts ready at https://github.com/org/repo/pull/77." },
      ],
    },
  });
  emitFiled(r3);
  await clock.advance(16_000);
  assert.equal(calls.length, 2);
  const accepted = scheduler.cachedSummary(CONV_A);
  assert.ok(accepted);
  assert.equal(accepted.providerLabel, "Claude Code");
  assert.equal(accepted.selections.length, 3);
  assert.equal(accepted.selections[2]!.role, "latest");
  assert.equal(accepted.selections[0]!.role, "earlier");
  assert.equal(registry.inboxReplySummarySnapshot().summaries.length, 1);

  // Mixed group: pre-activation Reply stays outside prompts and in localOnlyReplyIds.
  const convMixed = "conv:55555555555555555555555555555555";
  const preActReply = mkReply({ id: "mx-old", conversationKey: convMixed, filedAt: clock.now() + 10, text: "SECRET_PRE_ACTIVATION_TEXT" });
  const newA = mkReply({ id: "mx-new-1", conversationKey: convMixed, filedAt: clock.now() + 20, text: "Started deploy." });
  const newB = mkReply({ id: "mx-new-2", conversationKey: convMixed, filedAt: clock.now() + 30, text: "Deploy ready for review." });
  emitFiled(preActReply, { summaryEpoch: null });
  modelHandler = async () => ({
    ok: true,
    value: {
      selections: [
        { replyOrdinal: 1, paragraphOrdinal: 1, quote: "Started deploy." },
        { replyOrdinal: 2, paragraphOrdinal: 1, quote: "Deploy ready for review." },
      ],
    },
  });
  emitFiled(newA);
  emitFiled(newB);
  await clock.advance(16_000);
  assert.equal(calls.length, 3);
  assert.ok(!calls[2]!.prompt.includes("SECRET_PRE_ACTIVATION_TEXT"), "pre-activation text must never enter model prompt");
  const mixedSummary = scheduler.cachedSummary(convMixed);
  assert.ok(mixedSummary);
  assert.deepEqual(mixedSummary.localOnlyReplyIds, ["mx-old"]);
  assert.deepEqual(mixedSummary.eligibleReplyIds, ["mx-new-1", "mx-new-2"]);
  assert.equal(mixedSummary.selections[0]!.replyOrdinal, 2, "ordinals reflect full visible group");
  assert.equal(mixedSummary.selections[1]!.replyOrdinal, 3);

  // --- Fixture 2: 3 Replies with correction omitted -> zero cache writes, zero AI events ---
  const convF2 = "conv:66666666666666666666666666666666";
  modelHandler = async () => ({
    ok: true,
    value: {
      selections: [
        { replyOrdinal: 1, paragraphOrdinal: 1, quote: "CI passed." },
        { replyOrdinal: 2, paragraphOrdinal: 1, quote: "Review requested." },
      ],
    },
  });
  emitFiled(mkReply({ id: "f2s-1", conversationKey: convF2, filedAt: clock.now() + 10, text: "CI passed." }));
  emitFiled(mkReply({ id: "f2s-2", conversationKey: convF2, filedAt: clock.now() + 20, text: "Review requested." }));
  emitFiled(mkReply({ id: "f2s-3", conversationKey: convF2, filedAt: clock.now() + 30, text: "Correction. CI failed on the release branch." }));
  await clock.advance(16_000);
  assert.equal(calls.length, 4, "all three filings in quiet window must coalesce into 1 call");
  assert.equal(scheduler.cachedSummary(convF2), null);
  assert.ok(!registry.inboxReplySummarySnapshot().summaries.some((s) => s.groupKey === convF2));

  // Report attachment while a summary call is in flight aborts and discards the result.
  const convRace = "conv:77777777777777777777777777777777";
  let resolveDelayed!: (v: { ok: true; value: unknown }) => void;
  let raceAborted = false;
  modelHandler = ({ signal }) =>
    new Promise((resolve) => {
      signal.addEventListener("abort", () => { raceAborted = true; });
      resolveDelayed = resolve;
    });
  const race1 = mkReply({ id: "race-1", conversationKey: convRace, filedAt: clock.now() + 10, text: "First race update." });
  const race2 = mkReply({ id: "race-2", conversationKey: convRace, filedAt: clock.now() + 20, text: "Second race update." });
  emitFiled(race1);
  emitFiled(race2);
  await clock.advance(16_000);
  assert.equal(calls.length, 5);
  registry.upsertReport(mkReport({
    id: "rep-race-1",
    rootId: "rep-race-1",
    sessionId: race2.sessionId,
    author: race2.author,
    linkedRequestId: race2.id,
    linkedConversationKey: convRace,
  }));
  assert.equal(raceAborted, true, "pairing a member with a Report must abort in-flight summary immediately");
  resolveDelayed({
    ok: true,
    value: {
      selections: [
        { replyOrdinal: 1, paragraphOrdinal: 1, quote: "First race update." },
        { replyOrdinal: 2, paragraphOrdinal: 1, quote: "Second race update." },
      ],
    },
  });
  await clock.advance(10);
  assert.equal(scheduler.cachedSummary(convRace), null);

  // --- Opt-out purges all cached summaries and bumps generation fence ---
  const genBeforeOptOut = registry.inboxReplySummarySnapshot().generation;
  setUiConfig({ inbox: { automaticSummaries: false } });
  assert.equal(registry.inboxReplySummarySnapshot().summaries.length, 0);
  assert.ok(registry.inboxReplySummarySnapshot().generation > genBeforeOptOut);
  assert.equal(registry.upsertInboxReplySummary({ ...accepted, generation: genBeforeOptOut }), false);

  // --- Cosmetic summary events excluded from invalidatesReportCounts ---
  assert.equal(invalidatesReportCounts({ type: "inbox_reply_summary_upsert", summary: accepted }), false);
  assert.equal(invalidatesReportCounts({ type: "inbox_reply_summary_remove", groupKey: CONV_A, generation: 99 }), false);
  assert.equal(invalidatesReportCounts({ type: "inbox_reply_summaries_clear", generation: 99 }), false);

  // --- Diagnostics are strictly content-free ---
  const diagJson = JSON.stringify(scheduler.getDiagnostics());
  assert.ok(!diagJson.includes("CI is still running"));
  assert.ok(!diagJson.includes("SECRET_PRE_ACTIVATION_TEXT"));
  assert.ok(!diagJson.includes("Correction. CI failed"));
});

test("scheduler enforces concurrency (2), waiting queue cap (32), cache cap (100), budget/truncation/mute/category guards, and reset/expiry invalidation", async (t) => {
  withFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [INBOX_TITLE_BAR_FLAG_ID]: true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });

  const clock = new FakeClock();
  const registry = new Registry();
  const realReplies = new ReplyManager(registry, { now: clock.now, timers: clock.timers });
  const filedListeners = new Set<(reply: VoiceReplyItem) => void>();
  const replyPort = {
    onReplyFiled(listener: (reply: VoiceReplyItem) => void) {
      filedListeners.add(listener);
      return () => { filedListeners.delete(listener); };
    },
    replySummaryMetadata: (ids: readonly string[]) => realReplies.replySummaryMetadata(ids),
  };
  const claudeScope = currentRunnerProvenance("claude", {});
  let activeCalls = 0;
  let peakConcurrency = 0;
  let totalCalls = 0;
  const pendingResolvers: Array<() => void> = [];
  let holdJobs = false;

  const scheduler = new InboxSummaryScheduler(registry, replyPort, {
    now: clock.now,
    timers: clock.timers,
    env: () => ({}),
    runnerAvailable: () => true,
    runnerIsolated: () => true,
    maxConcurrency: 2,
    maxWaitingGroups: 3,
    maxCachedGroups: 2,
    executeModel: async ({ prompt }) => {
      totalCalls += 1;
      activeCalls += 1;
      peakConcurrency = Math.max(peakConcurrency, activeCalls);
      if (holdJobs) {
        await new Promise<void>((resolve) => pendingResolvers.push(resolve));
      }
      activeCalls -= 1;
      // Echo back exact paragraphs parsed from prompt.
      const selections: Array<{ replyOrdinal: number; paragraphOrdinal: number; quote: string }> = [];
      const re = /<<<PARAGRAPH replyOrdinal=(\d+) paragraphOrdinal=(\d+)>>>\n([\s\S]*?)\n<<<END_PARAGRAPH>>>/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(prompt)) !== null) {
        selections.push({
          replyOrdinal: Number(match[1]),
          paragraphOrdinal: Number(match[2]),
          quote: match[3]!,
        });
      }
      return { ok: true, value: { selections } };
    },
  });
  t.after(() => {
    scheduler.stop();
    realReplies.stop();
  });

  const activeEpoch = syncSummaryActivationState(clock.now()).activeEpoch;
  const emitGroup = (tag: string, texts: string[], extra: Partial<VoiceReplyItem> = {}) => {
    const conv = `conv:${tag.padEnd(32, "0").slice(0, 32)}`;
    const replies: VoiceReplyItem[] = [];
    for (let i = 0; i < texts.length; i++) {
      const r = mkReply({
        id: `${tag}-${i + 1}`,
        conversationKey: conv,
        filedAt: clock.now() + (i + 1) * 10,
        text: texts[i]!,
        ...extra,
      });
      seedFiledReplyRow(r, {
        summaryEpoch: activeEpoch,
        providerProvenance: claudeScope.provenanceKey,
        providerRunner: "claude",
      });
      registry.upsertVoiceReply(r);
      for (const l of filedListeners) l(r);
      replies.push(r);
    }
    return { conv, replies };
  };

  // Truncated reply -> 0 calls.
  emitGroup("trunc", ["First part.", "Second part."], { truncated: true });
  await clock.advance(20_000);
  assert.equal(totalCalls, 0);

  // >12 replies -> 0 calls.
  emitGroup("over12", Array.from({ length: 13 }, (_, i) => `Update number ${i + 1}.`));
  await clock.advance(20_000);
  assert.equal(totalCalls, 0);

  // Muted speaker -> 0 calls.
  registry.setReplyMutes([{ sourceKey: "session:sdk:muted", authorName: "Muted", mutedAt: clock.now() }]);
  emitGroup("muted", ["Muted 1.", "Muted 2."], { author: { key: "session:sdk:muted", name: "Muted", residentProfileId: null } });
  await clock.advance(20_000);
  assert.equal(totalCalls, 0);

  // Hidden Replies category -> 0 calls.
  setUiConfig({ inbox: { categories: { replies: false } } });
  emitGroup("hidden", ["Hidden 1.", "Hidden 2."]);
  await clock.advance(20_000);
  assert.equal(totalCalls, 0);
  setUiConfig({ inbox: { categories: { replies: true } } });

  holdJobs = true;
  const g1 = emitGroup("cap1", ["Cap1 A.", "Cap1 B."]);
  const g2 = emitGroup("cap2", ["Cap2 A.", "Cap2 B."]);
  const g3 = emitGroup("cap3", ["Cap3 A.", "Cap3 B."]);
  const g4 = emitGroup("cap4", ["Cap4 A.", "Cap4 B."]);
  await clock.advance(20_000);
  assert.equal(peakConcurrency, 2, "concurrency must never exceed maxConcurrency");
  assert.equal(scheduler.cachedSummary(g1.conv), null, "oldest waiting group dropped when queue exceeds cap");
  while (pendingResolvers.length > 0) {
    const fn = pendingResolvers.shift()!;
    fn();
    await clock.advance(10);
  }
  holdJobs = false;
  await clock.advance(10);

  // Cache cap (2): at most 2 groups retained in memory.
  assert.ok(scheduler.getDiagnostics().cachedGroups <= 2, "cache must be bounded to maxCachedGroups");

  // Expiry (`voice_reply_remove`) invalidates cached summary for the group.
  const surviving = [g2, g3, g4].find((g) => scheduler.cachedSummary(g.conv) !== null);
  assert.ok(surviving, "expected at least one surviving cached summary");
  registry.removeVoiceReply(surviving.replies[0]!.id);
  assert.equal(scheduler.cachedSummary(surviving.conv), null, "reply expiry must invalidate cached summary");

  // Session reset invalidates cached summary for that session.
  const gReset = emitGroup("rst1", ["Reset A.", "Reset B."], { sessionId: "sdk:reset-target" });
  await clock.advance(20_000);
  assert.ok(scheduler.cachedSummary(gReset.conv));
  registry.noteSessionReset("sdk:reset-target");
  assert.equal(scheduler.cachedSummary(gReset.conv), null, "session reset must invalidate cached summary");
});

// ---- 6. Static UI rendering checks (A5 + A7 + Models panel) ----

test("ReplyGroupCard, InboxSettingsPanel, and LlmSettingsPanel render AI summary, mixed local-only outline, disclosure, opt-out, and Original provider readout", () => {
  resetSummaryDisclosureForTests();
  const flags: FeatureFlagsConfig = {
    ...FEATURE_FLAGS_DEFAULTS,
    overrides: {
      [FOCUSED_INBOX_FLAG_ID]: true,
      [INBOX_TITLE_BAR_FLAG_ID]: true,
      [INBOX_SETTINGS_HUB_FLAG_ID]: false,
      [REPLY_BRIEFS_FLAG_ID]: false,
      [GEMINI_INTEGRATION_FLAG_ID]: false,
    },
  };

  // InboxSettingsPanel shows Automatic summaries switch + disclosure.
  const settingsHtml = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: flags }, createElement(InboxSettingsPanel, {})),
  );
  assert.ok(settingsHtml.includes("Automatic Inbox summaries"));
  assert.ok(settingsHtml.includes(AUTOMATIC_SUMMARIES_DISCLOSURE.slice(0, 60)));

  // ReplyGroupCard renders AI summary + provider label + separate mixed-group local-only outline + disclosure.
  const rOld = mkReply({ id: "ui-1", filedAt: T0 + 1000, text: "Older local-only note." });
  const rNew1 = mkReply({ id: "ui-2", filedAt: T0 + 2000, text: "Build finished." });
  const rNew2 = mkReply({ id: "ui-3", filedAt: T0 + 3000, text: "Review requested." });
  const groupReplies = [rOld, rNew1, rNew2];
  const token = replyBatchSnapshotToken(CONV_A, groupReplies);
  const aiSummary: InboxReplyGroupSummary = {
    groupKey: CONV_A,
    snapshotToken: token,
    generation: 2,
    detail: "concise",
    providerLabel: "Claude Code",
    eligibleReplyIds: ["ui-2", "ui-3"],
    localOnlyReplyIds: ["ui-1"],
    selections: [
      { replyId: "ui-2", replyOrdinal: 2, paragraphOrdinal: 1, text: "Build finished.", role: "earlier", filedAt: T0 + 2000, references: [] },
      { replyId: "ui-3", replyOrdinal: 3, paragraphOrdinal: 1, text: "Review requested.", role: "latest", filedAt: T0 + 3000, references: [] },
    ],
    createdAt: T0 + 20_000,
  };
  const noop = async () => null;
  const controls: InboxReplyControls = {
    targetFor: () => ({ kind: "gone" }),
    onReply: noop,
    onFollowUp: noop,
    onMarkRead: noop,
    onPlay: noop,
    onMute: noop,
    playing: () => null,
    voiceRevision: 1,
    playUnavailable: noop,
    aiSummaryFor: () => aiSummary,
    summaryReasonFor: () => null,
  };
  const aiHtml = renderToStaticMarkup(
    createElement(
      FeatureFlagsContext.Provider,
      { value: flags },
      createElement(ReplyGroupCard, { groupKey: CONV_A, replies: groupReplies, controls }),
    ),
  );
  assert.ok(aiHtml.includes("AI summary · Claude Code"));
  assert.ok(aiHtml.includes("Earlier (local only)"));
  assert.ok(aiHtml.includes("Older local-only note."));
  assert.ok(aiHtml.includes("Turn off automatic summaries"));
  assert.ok(aiHtml.includes("Show 3 originals"));

  // Local fallback card renders Local preview + on-demand "Why local preview?" with safe explanation.
  const localHtml = renderToStaticMarkup(
    createElement(
      FeatureFlagsContext.Provider,
      { value: flags },
      createElement(ReplyGroupCard, {
        groupKey: CONV_A,
        replies: [rNew1, rNew2],
        controls: { ...controls, aiSummaryFor: () => null, summaryReasonFor: () => "validation-rejected" as const },
      }),
    ),
  );
  assert.ok(localHtml.includes("Local preview"));
  assert.ok(localHtml.includes("Why local preview?"));
  assert.ok(localHtml.includes(INBOX_SUMMARY_FALLBACK_LABELS["validation-rejected"]));

  const modelsHtml = renderToStaticMarkup(
    createElement(
      FeatureFlagsContext.Provider,
      { value: flags },
      createElement(LlmSettingsPanel, {
        state: {
          config: { runner: "", claudeTransport: "", codexTransport: "", geminiTransport: "", models: {}, runners: {} },
          status: {
            runner: { id: "claude", source: "default", unknown: null },
            claudeTransport: "sdk",
            codexTransport: "exec",
            geminiTransport: "headless",
            models: Object.fromEntries(LLM_JOB_IDS.map((j) => [j, { job: j, id: LLM_JOB_SPECS[j].fallback, source: "default" as const, unsupported: null }])) as never,
            jobRunners: Object.fromEntries(LLM_JOB_IDS.map((j) => [j, { id: "claude" as const, source: "default" as const, unknown: null }])) as never,
            runners: [{ id: "claude", label: "Claude Code" }, { id: "codex", label: "Codex" }],
          },
          personaDefaults: null,
          error: null,
          update: async () => {},
        },
        harnesses: {
          config: HarnessesConfigSchema.parse({}),
          update: async () => {},
          error: null,
        } as never,
        foreman: { config: null, status: null, error: null, update: async () => {}, refresh: async () => {} } as never,
        inspector: { config: null, model: null, runner: null, error: null, update: async () => {}, refresh: async () => {} } as never,
      }),
    ),
  );
  assert.ok(modelsHtml.includes("Inbox summaries"));
  assert.ok(modelsHtml.includes("Original provider (verified)"));
  assert.ok(!modelsHtml.includes('aria-label="Inbox summaries provider"'), "must not render a misleading provider override select");
});

test("review regressions: pairwise conflict, waiting/ready session invalidation, bounded history, atomic opt-out, and full backup restore opt-out preservation", async (t) => {
  withFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [INBOX_TITLE_BAR_FLAG_ID]: true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });

  // 1. Pairwise conflict rejection even when the latest Reply is neutral.
  const rPass = mkReply({ id: "cf-1", filedAt: T0 + 1000, text: "CI passed." });
  const rFail = mkReply({ id: "cf-2", filedAt: T0 + 2000, text: "CI failed." });
  const rNeutral = mkReply({ id: "cf-3", filedAt: T0 + 3000, text: "Review requested." });
  const conflictPrep = prepareSummaryInvocation({
    groupKey: CONV_A,
    snapshotToken: replyBatchSnapshotToken(CONV_A, [rPass, rFail, rNeutral]),
    detail: "concise",
    providerLabel: "Claude Code",
    fullGroupReplies: [rPass, rFail, rNeutral],
    eligibleReplyIds: new Set([rPass.id, rFail.id, rNeutral.id]),
  });
  assert.equal(conflictPrep.ok, true);
  if (conflictPrep.ok) {
    const validated = validateExtractiveSummary({
      invocation: conflictPrep.invocation,
      currentEligibleReplies: [rPass, rFail, rNeutral],
      currentSnapshotToken: conflictPrep.invocation.snapshotToken,
      currentDetail: "concise",
      candidate: {
        selections: [
          { replyOrdinal: 1, paragraphOrdinal: 1, quote: "CI passed." },
          { replyOrdinal: 2, paragraphOrdinal: 1, quote: "CI failed." },
          { replyOrdinal: 3, paragraphOrdinal: 1, quote: "Review requested." },
        ],
      },
      generation: 1,
      now: T0 + 4000,
    });
    assert.deepEqual(validated, { ok: false, reason: "conflicting-evidence", detail: "conflicting-outcomes" });
  }

  // 2. Full stageSettingsBackupSnapshot and migrate->stage pipelines preserve local false when backup omits automaticSummaries.
  setUiConfig({ inbox: { automaticSummaries: false } });
  const catalogs = captureSettingsCatalogs(new WorkflowStore(openDb()));
  const baseBody = {
    format: SETTINGS_BACKUP_FORMAT,
    formatVersion: SETTINGS_BACKUP_FORMAT_VERSION,
    id: "daily-2026-08-24",
    kind: "daily" as const,
    createdAt: "2026-08-24T12:00:00.000Z",
    localDate: "2026-08-24",
    appVersion: "phase5-test",
    domains: [...captureSettingsConfig(), ...catalogs]
      .sort((left, right) => left.domain.localeCompare(right.domain)),
    counts: settingsCatalogCounts(catalogs),
  };
  const partialBody = structuredClone(baseBody);
  const uiDomain = partialBody.domains.find((entry) => entry.domain === "ui")!;
  delete ((uiDomain.payload as Record<string, unknown>).inbox as Record<string, unknown>).automaticSummaries;
  const partialBackup = createSettingsBackupEnvelope(partialBody);
  const stagedPartial = stageSettingsBackupSnapshot(partialBackup);
  const stagedUi = stagedPartial.config.find((c) => c.domain === "ui")!;
  assert.equal((stagedUi.mergedValue as { inbox: { automaticSummaries: boolean } }).inbox.automaticSummaries, false);
  const stagedViaMigrated = stageSettingsConfigRestore(migrateSettingsBackupSnapshot(partialBackup).settings);
  assert.equal(
    (stagedViaMigrated.find((c) => c.domain === "ui")!.mergedValue as { inbox: { automaticSummaries: boolean } }).inbox.automaticSummaries,
    false,
  );
  restoreSettingsConfigInTransaction(openDb(), stagedPartial.config);
  assert.equal(getUiConfig(false).inbox.automaticSummaries, false);

  // Explicit true in backup still restores true.
  const explicitTrueBody = structuredClone(baseBody);
  ((explicitTrueBody.domains.find((entry) => entry.domain === "ui")!.payload as Record<string, unknown>).inbox as Record<string, unknown>).automaticSummaries = true;
  const stagedTrue = stageSettingsBackupSnapshot(createSettingsBackupEnvelope(explicitTrueBody));
  restoreSettingsConfigInTransaction(openDb(), stagedTrue.config);
  assert.equal(getUiConfig(false).inbox.automaticSummaries, true);

  // 3. Atomic opt-out rolls back preference when inbox_summary_state write fails, and re-enable mints a new epoch even if recording_active was stale.
  const epochBefore = syncSummaryActivationState(T0 + 5000).activeEpoch;
  const d = openDb();
  d.exec("CREATE TEMP TRIGGER fail_inbox_summary_state_update BEFORE UPDATE ON inbox_summary_state BEGIN SELECT RAISE(ABORT, 'simulated-write-failure'); END;");
  try {
    assert.throws(() => setUiConfig({ inbox: { automaticSummaries: false } }), /simulated-write-failure/);
    assert.equal(getUiConfig(false).inbox.automaticSummaries, true);
  } finally {
    d.exec("DROP TRIGGER IF EXISTS temp.fail_inbox_summary_state_update;");
  }

  setUiConfig({ inbox: { automaticSummaries: false } });
  // Simulate a stale open recording_active before re-enable.
  d.prepare("UPDATE inbox_summary_state SET recording_active = 1 WHERE id = 1").run();
  setUiConfig({ inbox: { automaticSummaries: true } });
  const epochAfter = syncSummaryActivationState(T0 + 6000).activeEpoch;
  assert.ok(epochAfter > epochBefore);

  // 4. Session invalidation cancels groups sitting in waiting and readyQueue before model invocation.
  const clock = new FakeClock();
  const registry = new Registry();
  const realReplies = new ReplyManager(registry, { now: clock.now, timers: clock.timers });
  const filedListeners = new Set<(reply: VoiceReplyItem) => void>();
  const replyPort = {
    onReplyFiled(listener: (reply: VoiceReplyItem) => void) {
      filedListeners.add(listener);
      return () => { filedListeners.delete(listener); };
    },
    replySummaryMetadata: (ids: readonly string[]) => realReplies.replySummaryMetadata(ids),
  };
  const claudeScope = currentRunnerProvenance("claude", {});
  const invokedGroups: string[] = [];
  const pendingResolvers: Array<() => void> = [];
  const scheduler = new InboxSummaryScheduler(registry, replyPort, {
    now: clock.now,
    timers: clock.timers,
    quietMs: 15_000,
    rateLimitMs: 60_000,
    maxConcurrency: 1,
    env: () => ({}),
    agentEnvNames: () => [],
    runnerAvailable: () => true,
    runnerIsolated: () => true,
    runnerProvenance: () => claudeScope,
    executeModel: ({ prompt }) => {
      invokedGroups.push(prompt);
      return new Promise((resolve) => {
        pendingResolvers.push(() => resolve({ ok: false, cause: "transport" }));
      });
    },
  });
  t.after(() => scheduler.stop());

  const activeEpoch = syncSummaryActivationState(clock.now()).activeEpoch;
  const seedReply = (reply: VoiceReplyItem) => {
    d.prepare(`INSERT OR REPLACE INTO voice_replies (
      request_id, session_id, caller_identity, speaker_key, voice_id, author_name, channel,
      written_text, truncated, state, confirmed_at, filed_at, conversation_key, filing_policy,
      summary_epoch, provider_provenance, provider_runner
    ) VALUES (?, ?, ?, ?, 'v1', 'Nova', 'voice', ?, 0, 'filed', ?, ?, ?, 'all', ?, ?, 'claude')`)
      .run(reply.id, reply.sessionId, `["id","${reply.sessionId}","cwd","ep",null]`, reply.author.key,
        reply.text, reply.filedAt, reply.filedAt, reply.conversationKey ?? null, activeEpoch, claudeScope.provenanceKey);
    registry.upsertVoiceReply(reply);
    for (const listener of filedListeners) listener(reply);
  };

  // Group in waiting quiet period gets invalidated when its session leaves.
  const convWait = "conv:99999999999999999999999999999991";
  seedReply(mkReply({ id: "w-1", sessionId: "sess-wait", conversationKey: convWait, filedAt: clock.now() + 10, text: "WAIT_SESSION_ONE" }));
  seedReply(mkReply({ id: "w-2", sessionId: "sess-wait", conversationKey: convWait, filedAt: clock.now() + 20, text: "WAIT_SESSION_TWO" }));
  scheduler.invalidateSession("sess-wait");
  await clock.advance(16_000);
  assert.equal(invokedGroups.length, 0);

  // Group in readyQueue (blocked behind maxConcurrency: 1) gets invalidated when its session leaves.
  const convHold = "conv:99999999999999999999999999999992";
  const convReady = "conv:99999999999999999999999999999993";
  seedReply(mkReply({ id: "h-1", sessionId: "sess-hold", conversationKey: convHold, filedAt: clock.now() + 10, text: "HOLD_ONE" }));
  seedReply(mkReply({ id: "h-2", sessionId: "sess-hold", conversationKey: convHold, filedAt: clock.now() + 20, text: "HOLD_TWO" }));
  seedReply(mkReply({ id: "q-1", sessionId: "sess-ready", conversationKey: convReady, filedAt: clock.now() + 30, text: "READY_SESSION_ONE" }));
  seedReply(mkReply({ id: "q-2", sessionId: "sess-ready", conversationKey: convReady, filedAt: clock.now() + 40, text: "READY_SESSION_TWO" }));
  await clock.advance(16_000);
  assert.equal(invokedGroups.length, 1);
  assert.equal(scheduler.getDiagnostics().waitingGroups, 1);
  scheduler.invalidateSession("sess-ready");
  assert.equal(scheduler.getDiagnostics().waitingGroups, 0);
  pendingResolvers.shift()!();
  await clock.advance(10);
  assert.equal(invokedGroups.length, 1);
  assert.ok(!invokedGroups.some((p) => p.includes("READY_SESSION_ONE")));

  // 5. Expired rate-limit records and non-visible dedupe history are pruned.
  const internals = scheduler as unknown as {
    lastInvokedAt: Map<string, number>;
    lastDedupeAttempt: Map<string, string>;
  };
  assert.equal(internals.lastInvokedAt.has(convHold), true);
  registry.removeVoiceReply("h-1");
  registry.removeVoiceReply("h-2");
  await clock.advance(61_000);
  scheduler.onLlmConfigChanged();
  assert.equal(internals.lastInvokedAt.has(convHold), false);
  assert.equal(internals.lastDedupeAttempt.has(convHold), false);

  // 6. Groups whose minimal valid extractive summary exceeds 4 KiB fail closed before model invocation.
  const big1 = mkReply({ id: "big-1", filedAt: T0 + 1000, text: `First update: ${"a".repeat(1500)}.` });
  const big2 = mkReply({ id: "big-2", filedAt: T0 + 2000, text: `Second update: ${"b".repeat(1500)}.` });
  const big3 = mkReply({ id: "big-3", filedAt: T0 + 3000, text: `Third update: ${"c".repeat(1500)}.` });
  const bigPrep = prepareSummaryInvocation({
    groupKey: CONV_A,
    snapshotToken: replyBatchSnapshotToken(CONV_A, [big1, big2, big3]),
    detail: "concise",
    providerLabel: "Claude Code",
    fullGroupReplies: [big1, big2, big3],
    eligibleReplyIds: new Set([big1.id, big2.id, big3.id]),
  });
  assert.deepEqual(bigPrep, { ok: false, reason: "budget-exceeded" });
  assert.ok(INBOX_SUMMARY_FALLBACK_LABELS["budget-exceeded"].includes("4 KiB"));
});
