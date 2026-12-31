import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { LOCAL_PLAN_VALIDATION_WORKFLOW_ID, NO_MISTAKES_REVIEW_WORKFLOW_ID, PLAN_VALIDATION_WORKFLOW_ID } from "../src/shared/builtin-workflow.ts";
import type { SettingsErrorCode, SettingsRequest, SettingsResult, SettingsValue } from "../src/shared/settings-mcp.ts";
import { settingsFailure } from "../src/shared/settings-mcp.ts";
import { SHAPING_LIMIT_RANGES } from "../src/shared/shaping.ts";
import { missionSkillDirName } from "../src/shared/skills.ts";
import { SKINS } from "../src/shared/skins.ts";
import { FEATURE_FLAGS } from "../src/shared/feature-flag-registry.ts";
import { VOICE_CONFIG_DEFAULTS } from "../src/shared/voice.ts";
import { JiraConfigSchema, TaskSourcesConfigSchema } from "../src/shared/task-source.ts";
import {
  TRANSCRIPT_WORD_LIMIT, VOICE_INPUT_DEVICE_BUILT_IN, VOICE_LISTENER_ID_HEADER, VOICE_LISTENER_PROTOCOL_VERSION, type VoiceConfig,
} from "../src/shared/voice.ts";
import type { PiApi, PiContext, PiTool } from "../src/pi/api.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-mcp-settings-");
process.env.MISSION_HOME = home;
const claudeSkills = join(home, "claude-skills");
const claudeSettings = join(home, "claude-settings.json");
process.env.CLAUDE_SKILLS_DIR = claudeSkills;
process.env.CLAUDE_SETTINGS_PATH = claudeSettings;
process.env.CODEX_SKILLS_DIR = join(home, "codex-skills");
process.env.PI_SKILLS_DIR = join(home, "pi-skills");
process.env.GEMINI_SKILLS_DIR = join(home, "gemini-skills");
let handleRequest: (request: Request) => Response | Promise<Response> = () => new Response(null, { status: 503 });
const server = serve({ hostname: "127.0.0.1", port: 0, fetch: request => handleRequest(request) });
await new Promise<void>(resolve => server.listening ? resolve() : server.once("listening", resolve));
const address = server.address();
assert.ok(address && typeof address !== "string");
process.env.MISSION_PORT = String(address.port);
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { sessionScoutCredentialDirectory, sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
after(() => {
  rmSync(sessionScoutCredentialDirectory(), { force: true, recursive: true });
  server.close();
});
after(() => {
  closeDb();
  rmSync(home, { force: true, recursive: true });
});
const { managedMissionExtension } = await import("../src/pi/extension.ts");
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { closeDb, getAppConfig, openDb, setAppConfig } = await import("../src/server/db.ts");
const { DatabaseBackupService } = await import("../src/server/database-backups/service.ts");
const { getDatabaseBackupsConfig } = await import("../src/server/database-backups/config.ts");
const { getWorktreesConfig, setWorktreesConfig, resolveWorktreePolicy } = await import("../src/server/worktrees/config.ts");
const { WorktreeManager } = await import("../src/server/worktrees/manager.ts");
const { WorktreeOperationsService } = await import("../src/server/worktrees/operations.ts");
const { CheckLeaseManager } = await import("../src/server/workflows/check-lease.ts");
const { getHarnessesConfig, setHarnessesConfig } = await import("../src/server/harnesses.ts");
const { getForemanConfig, setForemanConfig } = await import("../src/server/foreman/config.ts");
const { getInspectorConfig } = await import("../src/server/inspector/config.ts");
const { getLlmConfig } = await import("../src/server/llm/config.ts");
const { getShippingConfig, setShippingConfig } = await import("../src/server/shipping/config.ts");
const { getCostConfig, setCostConfig } = await import("../src/server/cost.ts");
const { launcherPromptSetting, shouldOfferLauncher } = await import("../src/server/home-dispatch/launcher.ts");
const { getSkillsConfig, setSkillsConfig } = await import("../src/server/skills/config.ts");
const { applyFeatureFlagIntent, getFeatureFlagsConfig, onFeatureFlagsChanged, reloadFeatureFlags } = await import("../src/server/feature-flags/index.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { onUiSkinChanged, getUiConfig, setUiConfig } = await import("../src/server/ui-config.ts");
const {
  SETTINGS_CONFIG_BACKUP_ENTRIES, captureSettingsConfig, restoreSettingsConfigInTransaction, stageSettingsConfigRestore,
} = await import("../src/server/settings-backups/config-registry.ts");
const { bindTypedSettings, field, choices } = await import("../src/server/typed-settings.ts");
const { scalarIntent, settingTargetId } = await import("../src/server/session-settings-specialized.ts");
const { registerSessionSettingsRoutes } = await import("../src/server/session-settings.ts");
const { getAwayConfig, setAwayConfig } = await import("../src/server/away/config.ts");
const { getShapingConfig } = await import("../src/server/shaping/index.ts");
const { overrideConductorIntegrationForTests } = await import("../src/server/pipelines/availability.ts");
const { getPipelinesConfig, setPipelinesConfig } = await import("../src/server/pipelines/config.ts");
const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
const { voiceStateStore } = await import("../src/server/voice/state.ts");
const { getTaskSourcesConfig } = await import("../src/server/task-sources/config.ts");
const { getWorkflowPolicy, patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { WORKFLOWS_V2_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { dispatchSetting } = await import("../src/server/settings-dispatcher.ts");
const { MISSION_MCP_TOOLS } = await import("../src/server/mission-mcp.ts");
type SettingDescriptor = import("../src/server/settings-dispatcher.ts").SettingDescriptor;
type ReviewManager = import("../src/server/reviews.ts").ReviewManager;
type QueueManager = import("../src/server/queue.ts").QueueManager;

const find = { operation: "find", query: "theme" } as const;
const get = { operation: "get", key: "ui.skin" } as const;
const set = { operation: "set", key: "ui.skin", value: "daylight" } as const;

async function spokenReplyCaller(t: TestContext, handler: typeof handleRequest) {
  const previous = handleRequest;
  handleRequest = handler;
  t.after(() => { handleRequest = previous; });
  const client = new Client({ name: "spoken-reply-test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
    env: { ...process.env, MISSION_HOME: home, MISSION_API_TOKEN: "fixture" } as Record<string, string>,
    stderr: "pipe",
  }));
  return (requestId: string, fields: Record<string, unknown> = { kind: "information", final: true }) =>
    client.callTool({ name: "spoken_reply", arguments: { requestId, ...fields } });
}

test("spoken_reply validates standalone work updates before sending them to the daemon", async t => {
  const seen: unknown[] = [];
  const propose = await spokenReplyCaller(t, async request => {
    if (!request.url.endsWith("/mcp/spoken-reply")) return Response.json({});
    seen.push(await request.json());
    return Response.json({ instruction: "work-update", receipt: null });
  });
  const update = { event: "progress", milestone: "compiled", spoken: "<spoken>The build compiled.</spoken>" };
  const valid = { kind: "work", final: false, update };
  for (const invalid of [{ kind: "work", update }, { ...valid, final: true }, { ...valid, kind: "information" },
    { ...valid, writtenAnswer: "Done." }, { ...valid, spokenAnswer: "Done." }, { ...valid, takeaway: "Done." },
    { ...valid, covers: false }, { ...valid, afterAdditionalInput: true }]) {
    assert.equal((await propose("q", invalid)).isError, true);
  }
  assert.deepEqual(seen, []);
  assert.ok(!(await propose("q", valid)).isError);
  assert.deepEqual(seen, [{ requestId: "q", ...valid }]);
});

test("one spoken_reply tool call waits for matching delivery confirmation and a foreign refusal is final", async t => {
  const seen: string[] = [];
  const receipt = randomUUID();
  const propose = await spokenReplyCaller(t, async request => {
    if (!request.url.endsWith("/mcp/spoken-reply")) return Response.json({});
    const { requestId } = await request.json() as { requestId: string };
    seen.push(requestId);
    if (requestId === "foreign") return Response.json({ error: "No matching delivered request." }, { status: 409 });
    return seen.length < 3 ? Response.json({ error: "Confirming pickup" }, { status: 425 }) : Response.json({ instruction: "append-receipt", receipt });
  });
  const accepted = await propose("my-delivery");
  assert.ok(!accepted.isError);
  assert.ok(JSON.stringify(accepted.content).includes(receipt));
  assert.equal((await propose("foreign")).isError, true);
  assert.deepEqual(seen, ["my-delivery", "my-delivery", "my-delivery", "foreign"]);
});

test("spoken_reply renders the daemon's ordinary, exact-prose and receipt decisions", async t => {
  const receipt = randomUUID();
  const propose = await spokenReplyCaller(t, async request => {
    if (!request.url.endsWith("/mcp/spoken-reply")) return Response.json({});
    const { requestId } = await request.json() as { requestId: string };
    return Response.json({ instruction: requestId, receipt: requestId === "append-receipt" ? receipt : null });
  });
  const ordinary = await propose("ordinary");
  assert.deepEqual(ordinary.content, [{ type: "text", text: "Write your full final answer as usual." }]);
  const exact = (await propose("exact-prose")).content as { text: string }[];
  assert.match(exact[0]!.text, /using the exact prose you proposed/);
  assert.match(exact[0]!.text, /"requestId":"exact-prose".*"afterAdditionalInput":true/);
  const signed = (await propose("append-receipt")).content as { text: string }[];
  assert.ok(signed[0]!.text.endsWith("[mission-control:final receipt=" + receipt + "]"));
  assert.equal((await propose("unknown-instruction")).isError, true);
});

test("spoken_reply stops retrying without a receipt when delivery stays unconfirmed through its deadline", { timeout: 35_000 }, async t => {
  const seen: string[] = [];
  const propose = await spokenReplyCaller(t, async request => {
    if (!request.url.endsWith("/mcp/spoken-reply")) return Response.json({});
    seen.push((await request.json() as { requestId: string }).requestId);
    return Response.json({ error: "Confirming pickup" }, { status: 425 });
  });
  const start = performance.now();
  const result = await propose("unconfirmed");
  assert.ok(performance.now() - start >= 16_000, "the call waited for its delivery deadline");
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /abort|timed? ?out/i);
  assert.doesNotMatch(JSON.stringify(result), /\[mission-control:final receipt=/);
  assert.ok(seen.length > 1);
  assert.deepEqual([...new Set(seen)], ["unconfirmed"]);
  const attempts = seen.length;
  await delay(1_100); // Observe past the longest retry interval while the MCP client is still connected.
  assert.equal(seen.length, attempts);
});

test("registered SDK and terminal callers use one real stdio tool and lose live access immediately", async (t) => {
  const registry = new Registry();
  t.after(maintainScoutSessionCredentials(registry));
  let changes = 0;
  t.after(onUiSkinChanged(() => changes++));
  const clicks = new Map<string, boolean>();
  const testDb = openDb();
  const tasks = new TaskManager(registry);
  const worktrees = new WorktreeManager(testDb);
  const worktreeOperations = new WorktreeOperationsService(worktrees, {
    tasks: { get: () => null, reclaim: id => tasks.reclaim(id) },
    checks: new CheckLeaseManager(testDb, { manager: worktrees }),
    checkRecovery: async () => "unknown",
    notifyChanged: () => registry.emitWorktreesChanged(),
  });
  const databaseBackups = new DatabaseBackupService(testDb, { root: join(home, "database-backups") });
  const app = buildApp({
    registry, tasks, reviews: {} as ReviewManager, queues: {} as QueueManager,
    workflows: new WorkflowManager(registry),
    databaseBackups,
    worktreeOperations,
    authorizeSessionSettings: async ({ requestId, enabled }) => {
      const armed = clicks.get(requestId);
      clicks.delete(requestId);
      return armed === enabled;
    },
  });
  const accessChanges: boolean[] = [];
  t.after(registry.subscribe(event => {
    if (event.type === "session_settings_access_changed") {
      accessChanges.push(getAppConfig(APP_CONFIG_ENTRIES.sessionSettingsAccess) === true);
    }
  }));
  handleRequest = app.fetch;
  const sdk = registry.registerSdkSession({
    id: "sdk:settings", agent: "claude", name: "Theme", cwd: home, agentSessionId: "claude-settings",
  });
  const terminal = {
    syntheticId: "proc:settings", agent: "codex", pid: process.pid, tty: "ttys650", name: "Theme", nameSource: "process",
    cwd: home, gitBranch: null, gitRoot: null, repoRoot: null, startedAt: 1,
    terminals: [mkMuxHandle({ session: "settings", windowName: "settings", windowIndex: 0, paneId: "%650" })],
  } as const;
  registry.applyDiscovery([{ ...terminal, terminals: [...terminal.terminals] }]);
  registry.applyHook({
    agent: "codex", event: "UserPromptSubmit", sessionId: "codex-settings",
    cwd: home, transcriptPath: null, prompt: "What theme is in use?", env: { tmuxPane: "%650" },
  });
  const pi = registry.registerSdkSession({
    id: "sdk:settings-pi", agent: "pi", name: "Theme", cwd: home, agentSessionId: "pi-settings",
  });
  const credential = (id: string) => readFileSync(
    sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(id)}`), "utf8",
  ).trim();
  const headers = { host: "127.0.0.1", "content-type": "application/json" };
  const mcp = (body: unknown, auth: Record<string, string> = {}) =>
    app.request("/mcp/settings", { method: "POST", headers: { ...headers, ...auth }, body: JSON.stringify(body) });
  const setAccess = (enabled: boolean, requestId?: string, auth: Record<string, string> = {}) => app.request("/api/session-settings-access", {
    method: "PUT", headers: { ...headers, ...auth }, body: JSON.stringify({ enabled, requestId }),
  });
  function operatorClick(enabled: boolean) {
    const requestId = randomUUID();
    clicks.set(requestId, enabled);
    return requestId;
  }
  const token = ensureToken();
  const valid = { "x-harness-token": token, "x-mission-scout-credential": credential(sdk.id) };

  assert.equal((await mcp(get)).status, 401);
  assert.equal((await mcp(get, { "x-harness-token": token, "x-mission-scout-credential": "forged" })).status, 403);
  assert.equal((await mcp({ ...get, sessionId: sdk.id }, { "x-harness-token": token })).status, 403);
  const inactive = await mcp(get, valid);
  assert.equal(inactive.status, 403, "access starts off on a fresh profile");
  assert.deepEqual(await inactive.json(), settingsFailure("access_disabled"));
  setAppConfig(APP_CONFIG_ENTRIES.ui, { layout: "console" } as never);
  setAppConfig(APP_CONFIG_ENTRIES.featureFlags, { enableAll: true, overrides: {} });
  reloadFeatureFlags();
  assert.equal(getAppConfig(APP_CONFIG_ENTRIES.sessionSettingsAccess), undefined, "the old profile has no Trust choice");
  for (const request of [find, get, set]) {
    const denied = await mcp(request, valid);
    assert.equal(denied.status, 403, "the feature flag master switch cannot grant access on upgrade");
    assert.deepEqual(await denied.json(), settingsFailure("access_disabled"));
  }
  assert.deepEqual(await (await app.request("/api/session-settings-access", { headers })).json(), { enabled: false });
  assert.equal((await setAccess(true, operatorClick(true))).status, 200);
  assert.equal(getAppConfig(APP_CONFIG_ENTRIES.sessionSettingsAccess), true);
  assert.deepEqual(accessChanges, [true]);
  assert.equal((await mcp({ ...get, sessionId: "sdk:other" }, valid)).status, 400);
  assert.equal((await mcp(get, valid)).status, 200, "the authorized Trust choice opens access");

  const tsx = fileURLToPath(import.meta.resolve("tsx"));
  const source = fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url));
  const childEnv = {
    ...process.env, MISSION_HOME: home, MISSION_PORT: String(address.port), MISSION_API_TOKEN: token,
    TSX_TSCONFIG_PATH: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
  } as Record<string, string>;
  const open = async (id: string, embedded: boolean) => {
    const client = new Client({ name: "session-settings-test", version: "1" });
    t.after(() => client.close());
    const env = { ...childEnv };
    delete env.MISSION_SCOUT_SESSION_LOCATOR;
    delete env.MISSION_SESSION_ID;
    if (embedded) {
      env.MISSION_SCOUT_SESSION_LOCATOR = sessionScoutCredentialLocator(id);
      env.MISSION_SESSION_ID = id;
    }
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ["--import", tsx, source], cwd: home, env, stderr: "pipe",
    }));
    return client;
  };
  const claude = await open(sdk.id, true);
  const codex = await open(terminal.syntheticId, false);
  const oldBridge = process.env.MISSION_MCP_SERVER;
  process.env.MISSION_MCP_SERVER = source;
  t.after(() => {
    if (oldBridge === undefined) delete process.env.MISSION_MCP_SERVER;
    else process.env.MISSION_MCP_SERVER = oldBridge;
  });
  const handlers = new Map<string, Parameters<PiApi["on"]>[1]>();
  const piTools = new Map<string, PiTool>();
  managedMissionExtension({ sessionId: pi.id, locator: sessionScoutCredentialLocator(pi.id) }, {
    ...childEnv, NODE_OPTIONS: `--import ${tsx}`,
  })({
    on: (name, handler) => handlers.set(name, handler),
    registerTool: tool => piTools.set(tool.name, tool),
  });
  const piContext: PiContext = {
    cwd: home, sessionManager: { getSessionId: () => "pi-settings", getSessionFile: () => undefined },
    getContextUsage: () => undefined,
  };
  await handlers.get("session_start")!({ type: "session_start" }, piContext);
  t.after(async () => { await handlers.get("session_shutdown")!({ type: "session_shutdown" }, piContext); });
  const piTool = piTools.get("mission_settings");
  assert.ok(piTool);

  const definitions = (await claude.listTools()).tools;
  // An ordinary session's server lists every declared tool but Copilot's restricted-only ones.
  const { MISSION_MCP_RESTRICTED_ONLY_TOOLS } = await import("../src/shared/mission-mcp-calls.ts");
  assert.deepEqual(definitions.map(tool => tool.name).sort(),
    MISSION_MCP_TOOLS.filter(tool => !(MISSION_MCP_RESTRICTED_ONLY_TOOLS as readonly string[]).includes(tool)).sort());
  const definition = definitions.find(tool => tool.name === "mission_settings")!;
  assert.deepEqual(definition.inputSchema, piTool.parameters);
  assert.deepEqual(Object.keys(definition.inputSchema.properties ?? {}).sort(),
    ["choiceCursor", "cursor", "expectedVersion", "key", "operation", "query", "value"]);
  assert.doesNotMatch(JSON.stringify(definition), /ui\.skin|Daylight/);

  async function call(client: Client, args: Record<string, unknown>, error?: SettingsErrorCode, hint?: string): Promise<SettingsResult> {
    const response = await client.callTool({ name: "mission_settings", arguments: args });
    assert.equal(Boolean(response.isError), Boolean(error), JSON.stringify(response.content));
    const [part] = response.content as Array<{ text: string }>;
    const body = JSON.parse(part!.text);
    if (error) assert.deepEqual(body, settingsFailure(error, hint));
    return body;
  }

  async function setPreference(key: string, value: SettingsValue): Promise<void> {
    assert.deepEqual(await call(claude, { ...set, key, value }), { ok: true, operation: "set", key, value });
  }

  async function assertPreference(key: string, value: SettingsValue): Promise<void> {
    const read = await call(claude, { ...get, key });
    assert.ok(read.ok && read.operation === "get");
    assert.deepEqual(read.value, value);
  }

  await t.test("new typed fields and specialized intents use the fixed stdio definition", async () => {
    const schema = z.object({ synthetic: z.enum(["off", "on"]).optional() }).strict();
    let config = { synthetic: "off" as "on" | "off" };
    const fields = bindTypedSettings({
      schema, read: () => config,
      apply: patch => config = { synthetic: patch.synthetic ?? config.synthetic },
    }, [field("fixture", "synthetic", "layout", { label: "Synthetic preference", choices: choices(["off", "on"]) })]);
    const fixture = new Hono();
    let extra: SettingDescriptor[] = [];
    registerSessionSettingsRoutes(fixture, registry, undefined, () => [...fields, ...extra]);
    try {
      handleRequest = request => new URL(request.url).pathname === "/mcp/settings" ? fixture.fetch(request) : app.fetch(request);
      const small = (await claude.listTools()).tools;
      const names = small.map(tool => tool.name);
      // Preserve the original stdio surface alongside the settings and spoken reply operations.
      const existing = names.filter(name => name !== "mission_settings" && name !== "spoken_reply").sort();
      // Update the fingerprint when the stdio tool inventory changes.
      assert.equal(createHash("sha256").update(existing.join("\n")).digest("hex"),
        "12a41652b77771684b85d95813908852c0be4e0948752b147a5847a7927b050b");
      assert.equal(names.length, existing.length + 2);
      assert.deepEqual(await call(claude, { operation: "find", query: "synthetic preference" }), {
        ok: true, operation: "find", matches: [{ key: "fixture.synthetic", access: "read-write", label: "Synthetic preference" }],
      });
      assert.equal((await call(claude, { operation: "get", key: "fixture.synthetic" }) as { value: string }).value, "off");
      await call(claude, { operation: "set", key: "fixture.synthetic", value: "on" });
      assert.equal(config.synthetic, "on");
      let enabled = false;
      const intentKey = "fixture.intent";
      const intent = scalarIntent(intentKey, "layout", z.boolean(), {
        label: "Synthetic specialized intent",
        read: () => enabled,
        apply: value => { enabled = value; return enabled; },
      });
      extra = [intent];
      assert.deepEqual(await call(claude, { operation: "find", query: "synthetic specialized intent" }), {
        ok: true, operation: "find", matches: [{ key: intentKey, access: "read-write", label: "Synthetic specialized intent" }],
      });
      assert.deepEqual(await call(claude, { ...get, key: intentKey }), {
        ok: true, operation: "get", key: intentKey, value: false, type: "boolean",
      });
      await call(claude, { ...set, key: intentKey, value: true });
      assert.equal(enabled, true);
      extra = Array.from({ length: 256 }, (_, n) => ({
        key: `fixture.extra${n}`, label: `Synthetic preference ${n}`, keywords: [],
        access: "read-only", read: () => n,
      }));
      assert.equal(JSON.stringify((await claude.listTools()).tools), JSON.stringify(small));
      const first = await call(claude, { operation: "find", query: "synthetic preference" });
      assert.ok(first.ok && first.operation === "find" && first.nextCursor);
      assert.equal(first.matches.length, 8);
      const next = await call(claude, { operation: "find", query: "synthetic preference", cursor: first.nextCursor });
      assert.ok(next.ok && next.operation === "find");
      assert.equal(next.matches[0]?.key, "fixture.extra7");
    } finally {
      handleRequest = app.fetch;
    }
  });

  await t.test("an individual flag choice matching Enable all survives turning Enable all off", async (st) => {
    // A session writes the value Enable all already gives, which must be stored as its own
    // choice. That needs a preview a session may write; take the first the registry ships rather
    // than naming one, so a preview's graduation never quietly turns this into a default-on case.
    const preview = (FEATURE_FLAGS as readonly { id: string; stage: string; optIn?: boolean; sessionSetting: string }[])
      .find((flag) => flag.stage === "preview" && flag.optIn !== true && flag.sessionSetting === "read-write");
    if (!preview) {
      st.skip("no session-writable preview is shipped");
      return;
    }
    const id = preview.id;
    const key = `featureFlags.${id}`;
    const before = getFeatureFlagsConfig();
    const read = { ok: true, operation: "get", key, value: true, type: "boolean" };
    try {
      assert.equal(before.enableAll, true);
      assert.equal(Object.hasOwn(before.overrides, id), false);
      assert.deepEqual(await call(claude, { ...get, key }), read);
      assert.deepEqual(await call(claude, { ...set, key, value: true }), {
        ok: true, operation: "set", key, value: true,
      });
      const dashboard = await app.request("/api/feature-flags", {
        method: "PUT", headers, body: JSON.stringify({ kind: "master", enabled: false }),
      });
      assert.equal(dashboard.status, 200);
      assert.equal(getFeatureFlagsConfig().enableAll, false);
      assert.deepEqual(await call(claude, { ...get, key }), read);
      assert.equal(getFeatureFlagsConfig().overrides[id], true);
    } finally {
      setAppConfig(APP_CONFIG_ENTRIES.featureFlags, before);
      reloadFeatureFlags();
    }
  });

  await t.test("an individual flag choice a session stores survives turning Enable all off", async () => {
    // `resident-card-names` is default-on: with no stored choice it reads on, so the session's
    // explicit off is what the master switch must leave alone.
    const id = "resident-card-names";
    const key = `featureFlags.${id}`;
    const before = getFeatureFlagsConfig();
    const read = { ok: true, operation: "get", key, value: false, type: "boolean" };
    try {
      assert.equal(before.enableAll, true);
      assert.equal(Object.hasOwn(before.overrides, id), false);
      assert.deepEqual(await call(claude, { ...get, key }), { ...read, value: true });
      assert.deepEqual(await call(claude, { ...set, key, value: false }), {
        ok: true, operation: "set", key, value: false,
      });
      const dashboard = await app.request("/api/feature-flags", {
        method: "PUT", headers, body: JSON.stringify({ kind: "master", enabled: false }),
      });
      assert.equal(dashboard.status, 200);
      assert.equal(getFeatureFlagsConfig().enableAll, false);
      assert.deepEqual(await call(claude, { ...get, key }), read);
      assert.equal(getFeatureFlagsConfig().overrides[id], false);
    } finally {
      setAppConfig(APP_CONFIG_ENTRIES.featureFlags, before);
      reloadFeatureFlags();
    }
  });

  await t.test("individual flags share live intent and retry behavior while bulk and consent flags stay protected", async () => {
    const key = "featureFlags.resident-card-names";
    const config = getFeatureFlagsConfig();
    let publishes = 0;
    const stop = onFeatureFlagsChanged(() => publishes++);
    try {
      assert.deepEqual(await call(codex, { ...set, key, value: false }), {
        ok: true, operation: "set", key, value: false,
      });
      await call(claude, { ...set, key, value: false });
      assert.equal(publishes, 1);
      assert.deepEqual(getFeatureFlagsConfig(), {
        ...config, overrides: { ...config.overrides, "resident-card-names": false },
      });
      for (const key of ["featureFlags.enableAll", "featureFlags.overrides", "featureFlags.voice",
        "featureFlags.persona-repository-access", "featureFlags.shaper-sign-in", "featureFlags.editable-intent"]) {
        await call(claude, { ...set, key, value: true }, "protected", "Manage this setting in Settings > Feature flags.");
      }
      assert.equal(publishes, 1);
      const dashboard = await app.request("/api/feature-flags", {
        method: "PUT", headers, body: JSON.stringify({ kind: "flag", id: "resident-card-names", enabled: true }),
      });
      assert.equal(dashboard.status, 200);
      assert.deepEqual(await call(claude, { ...get, key }), { ok: true, operation: "get", key, value: true, type: "boolean" });
      const piRead = await piTool.execute("flag", { ...get, key });
      assert.deepEqual(JSON.parse(piRead.content[0]!.text), {
        ok: true, operation: "get", key, value: true, type: "boolean",
      });
    } finally {
      stop();
    }
  });

  await t.test("gated shaping and voice edits validate and keep neighboring preferences and authority", async () => {
    const shapingKey = "shaping.limits.timeoutMs";
    const voiceKey = "voice.cancelWindow.seconds";
    const read = getShapingConfig().limits;
    applyFeatureFlagIntent({ kind: "flag", id: "task-shaping", enabled: false });
    await call(claude, { ...get, key: shapingKey }, "unknown_key");
    applyFeatureFlagIntent({ kind: "flag", id: "task-shaping", enabled: true });
    await call(claude, { ...set, key: shapingKey, value: "fixture-secret-invalid-timeout" }, "invalid_value");
    assert.deepEqual(getShapingConfig().limits, read);
    await call(claude, { ...set, key: shapingKey, value: read.timeoutMs + 1 });
    assert.deepEqual(getShapingConfig().limits, { ...read, timeoutMs: read.timeoutMs + 1 });
    await call(claude, { ...set, key: "shaping.caller", value: { name: "fixture-secret" } }, "protected",
      "Manage this setting in Settings > Task shaping.");
    const before = getVoiceConfig();
    await call(claude, { ...set, key: "voice.autoMuteDuringCalls", value: false }, "protected",
      "Manage this setting in Settings > Voice.");
    assert.equal(getVoiceConfig().autoMuteDuringCalls, true);
    await call(claude, { ...set, key: voiceKey, value: 0.5 });
    assert.deepEqual(getVoiceConfig(), { ...before, cancelWindow: { ...before.cancelWindow, seconds: 0.5 } });
    await call(claude, { ...set, key: voiceKey, value: 1 });
    assert.deepEqual(getVoiceConfig(), { ...before, cancelWindow: { ...before.cancelWindow, seconds: 1 } });
    await call(claude, { ...set, key: voiceKey, value: 0.25 }, "invalid_value");
    await call(claude, { ...set, key: voiceKey, value: 30.5 }, "invalid_value");
    assert.equal(getVoiceConfig().cancelWindow.seconds, 1);
    await call(claude, { ...set, key: voiceKey, value: before.cancelWindow.seconds + 1 });
    assert.deepEqual(getVoiceConfig(), { ...before, cancelWindow: { ...before.cancelWindow, seconds: before.cancelWindow.seconds + 1 } });
    await call(claude, { ...set, key: "voice.conversationRouting", value: true }, "protected", "Manage this setting in Settings > Voice.");
    assert.equal(getVoiceConfig().conversationRouting, false);
    for (const key of ["voice.conversationRouting", "voice.decisionProvider", "voice.decisionKey", "voice.hotkey", "voice.listeningMode",
      "voice.muted", "voice.heard", "voice.showTranscript"]) {
      await call(claude, { ...get, key }, "protected", "Manage this setting in Settings > Voice.");
    }
    await call(claude, { ...set, key: "voice.inputDevice", value: "fixture-unavailable-device" }, "invalid_value");
    await call(claude, { ...set, key: "voice.transcriptStyle", value: "card" });
    assert.equal(getVoiceConfig().transcriptStyle, "card");
    assert.equal(getVoiceConfig().showTranscript, before.showTranscript);
    await call(claude, { ...set, key: "ui.voice", value: { confirmation: "pill" } }, "unknown_key");
    await call(claude, { ...set, key: "ui.voice.confirmation", value: "pill" });
    await call(claude, { ...set, key: "ui.voice.indicators.edge", value: false });
    assert.equal(getUiConfig().voice.confirmation, "pill");
    assert.equal(getUiConfig().voice.indicators.includes("edge"), false);
    await call(claude, { ...get, key: "pipelines.launchRuntime" }, "unknown_key");
  });

  await t.test("the Replies settings are offered with their preview; sessions can find and read them but never write them", async () => {
    const keys = ["voice.spokenReplies.replyFiling", "voice.spokenReplies.replyScope", "voice.spokenReplies.replyRetentionDays"] as const;
    const writes = { "voice.spokenReplies.replyFiling": "always", "voice.spokenReplies.replyScope": "all", "voice.spokenReplies.replyRetentionDays": 30 } as const;
    applyFeatureFlagIntent({ kind: "flag", id: "voice-spoken-replies", enabled: true });
    applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: false });
    try {
      for (const key of keys) await call(claude, { ...get, key }, "unknown_key");
      applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: true });
      const found = await call(claude, { operation: "find", query: "replies in the inbox" }) as { matches: Array<{ key: string }> };
      for (const key of keys) assert.ok(found.matches.some(match => match.key === key), key);
      const before = getVoiceConfig().spokenReplies;
      // Nothing in this suite chooses a scope, so the read is the default: spoken requests only.
      assert.equal((await call(claude, { ...get, key: "voice.spokenReplies.replyScope" }) as { value: unknown }).value, "voice");
      for (const key of keys) {
        const read = await call(claude, { ...get, key }) as { value: unknown };
        assert.equal(read.value, before[key.slice("voice.spokenReplies.".length) as keyof typeof before], key);
        // What reply text is stored, and for how long, is the operator's: refused and nothing written.
        await call(claude, { ...set, key, value: writes[key] }, "protected", "Manage this setting in Settings > Voice.");
      }
      assert.deepEqual(getVoiceConfig().spokenReplies, before);
    } finally {
      applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: false });
      applyFeatureFlagIntent({ kind: "flag", id: "voice-spoken-replies", enabled: false });
    }
  });

  await t.test("spoken inbox switches are offered with their preview, and only the operator can make titles audible again", async () => {
    const keys = ["voice.spokenReplies.workStarted", "voice.spokenReplies.completionAcknowledgment", "voice.spokenReplies.directAnswers", "voice.spokenReplies.scope", "voice.spokenReplies.intent", "voice.spokenReplies.inboxQuestions", "voice.spokenReplies.reports", "voice.spokenReplies.privateAnnouncements", "voice.spokenReplies.sayCallSign", "voice.spokenReplies.holdDuringCalls"];
    applyFeatureFlagIntent({ kind: "flag", id: "voice-spoken-replies", enabled: false });
    for (const key of keys) await call(claude, { ...get, key }, "unknown_key");
    // Muting gates every spoken line, preview or not, so it is always readable, and a session can still only turn it on.
    await call(claude, { ...get, key: "voice.spokenReplies.muteDuringCalls" });
    await call(claude, { ...set, key: "voice.spokenReplies.muteDuringCalls", value: false }, "protected", "Manage this setting in Settings > Voice.");
    applyFeatureFlagIntent({ kind: "flag", id: "voice-spoken-replies", enabled: true });
    try {
      const before = getVoiceConfig().spokenReplies;
      assert.equal(before.privateAnnouncements, false);
      await call(claude, { ...set, key: "voice.spokenReplies.reports", value: false });
      await call(claude, { ...set, key: "voice.spokenReplies.privateAnnouncements", value: true });
      assert.deepEqual(getVoiceConfig().spokenReplies, { ...before, reports: false, privateAnnouncements: true });
      // Turning private mode off lets titles be heard nearby: refused for a session, nothing written.
      await call(claude, { ...set, key: "voice.spokenReplies.privateAnnouncements", value: false }, "protected",
        "Manage this setting in Settings > Voice.");
      assert.deepEqual(getVoiceConfig().spokenReplies, { ...before, reports: false, privateAnnouncements: true });
      // A call sign names the speaker, never an item's contents, so a session may turn it either way.
      await call(claude, { ...set, key: "voice.spokenReplies.sayCallSign", value: true });
      assert.equal(getVoiceConfig().spokenReplies.sayCallSign, true);
      await call(claude, { ...set, key: "voice.spokenReplies.sayCallSign", value: false });
      // Holding lines during calls stores their words: a session may turn it off, never back on.
      await call(claude, { ...set, key: "voice.spokenReplies.holdDuringCalls", value: false });
      assert.equal(getVoiceConfig().spokenReplies.holdDuringCalls, false);
      await call(claude, { ...set, key: "voice.spokenReplies.holdDuringCalls", value: true }, "protected",
        "Manage this setting in Settings > Voice.");
      assert.equal(getVoiceConfig().spokenReplies.holdDuringCalls, false, "the refused write changed nothing");
      setVoiceConfig({ spokenReplies: { holdDuringCalls: true } });
      // Playing during a call lets the call hear every reply: a session may mute, never switch muting off.
      await call(claude, { ...set, key: "voice.spokenReplies.muteDuringCalls", value: false }, "protected",
        "Manage this setting in Settings > Voice.");
      assert.equal(getVoiceConfig().spokenReplies.muteDuringCalls, true, "the refused write changed nothing");
      await call(claude, { ...set, key: "voice.spokenReplies.muteDuringCalls", value: true });
      // The operator turns muting off. Holding is the operator's alone to turn on, so a session cannot set up play plus queue.
      setVoiceConfig({ spokenReplies: { muteDuringCalls: false, holdDuringCalls: false } });
      assert.deepEqual([getVoiceConfig().spokenReplies.muteDuringCalls, getVoiceConfig().spokenReplies.holdDuringCalls], [false, false]);
      await call(claude, { ...set, key: "voice.spokenReplies.holdDuringCalls", value: true }, "protected",
        "Manage this setting in Settings > Voice.");
      setVoiceConfig({ spokenReplies: { muteDuringCalls: true, holdDuringCalls: true } });
      // The operator's own write (the dashboard's config owner) can.
      setVoiceConfig({ spokenReplies: { privateAnnouncements: false } });
      await setPreference("voice.spokenReplies.reports", true);
      assert.deepEqual(getVoiceConfig().spokenReplies, before);
    } finally {
      applyFeatureFlagIntent({ kind: "flag", id: "voice-spoken-replies", enabled: false });
    }
  });

  await t.test("speaker overlay settings follow both previews and only the operator can expose spoken words", async () => {
    const flags = ["voice-spoken-replies", "voice-speaker-overlay"] as const;
    const saved = getVoiceConfig().spokenReplies;
    try {
      for (const id of flags) applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
      for (const setting of ["speakerOverlay", "liveCaptions"] as const) {
        const key = "voice.spokenReplies." + setting;
        for (const id of flags) {
          applyFeatureFlagIntent({ kind: "flag", id, enabled: false });
          await call(claude, { ...get, key }, "unknown_key");
          applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
        }
        setVoiceConfig({ spokenReplies: { [setting]: true } });
        await call(claude, { ...get, key });
        await call(claude, { ...set, key, value: false });
        await call(claude, { ...set, key, value: true }, "protected", "Manage this setting in Settings > Voice.");
        assert.equal(getVoiceConfig().spokenReplies[setting], false);
      }
    } finally {
      setVoiceConfig({ spokenReplies: saved });
      for (const id of flags) applyFeatureFlagIntent({ kind: "flag", id, enabled: false });
    }
  });

  await t.test("a session can turn the heard log off, and only the operator can turn it back on", async () => {
    const before = getVoiceConfig();
    assert.equal(before.heardLog, true);
    try {
      const read = await call(claude, { ...get, key: "voice.heardLog" });
      assert.ok(read.ok && read.operation === "get");
      await call(claude, { ...set, key: "voice.heardLog", value: false });
      assert.equal(getVoiceConfig().heardLog, false);
      // Keeping ambient speech is the operator's choice: refused for a session, nothing written.
      await call(claude, { ...set, key: "voice.heardLog", value: true }, "protected", "Manage this setting in Settings > Voice.");
      assert.deepEqual(getVoiceConfig(), { ...before, heardLog: false });
    } finally {
      setVoiceConfig({ heardLog: true });
    }
  });

  await t.test("custom words are offered with their preview as one versioned list replacement", async () => {
    const key = "voice.customWords";
    applyFeatureFlagIntent({ kind: "flag", id: "voice-custom-words", enabled: false });
    await call(claude, { ...get, key }, "unknown_key");
    applyFeatureFlagIntent({ kind: "flag", id: "voice-custom-words", enabled: true });
    try {
      const found = await call(claude, { operation: "find", query: "custom words" }) as { matches: Array<{ key: string }> };
      assert.ok(found.matches.some(match => match.key === key));
      const read = await call(claude, { ...get, key });
      assert.ok(read.ok && read.operation === "get" && read.version);
      assert.deepEqual(read.value, [{ word: "Sidekick", heardAs: ["Side Kick"], boost: "strong" }]);
      const next = [{ word: "MySQL", heardAs: ["my sequel"], boost: "strong" }];
      await call(claude, { ...set, key, expectedVersion: read.version, value: [{ word: "Kansas", heardAs: ["cancel"], boost: "normal" }] },
        "invalid_value");
      assert.deepEqual(await call(claude, { ...set, key, expectedVersion: read.version, value: next }), { ok: true, operation: "set", key, value: next });
      assert.deepEqual(getVoiceConfig().customWords, next);
      // A dashboard edit to another voice setting moves the revision: a version read just before
      // it, and current until then, is refused afterwards.
      const fresh = await call(claude, { ...get, key });
      assert.ok(fresh.ok && fresh.operation === "get" && fresh.version);
      setVoiceConfig({ endOfSpeechMs: 1000 });
      await call(claude, { ...set, key, expectedVersion: fresh.version, value: [] }, "stale_version");
      assert.deepEqual(getVoiceConfig().customWords, next);
    } finally {
      setVoiceConfig({ customWords: [...VOICE_CONFIG_DEFAULTS.customWords], endOfSpeechMs: VOICE_CONFIG_DEFAULTS.endOfSpeechMs });
      applyFeatureFlagIntent({ kind: "flag", id: "voice-custom-words", enabled: false });
    }
  });

  await t.test("Conductor runtime writes preserve observation consent and reject invalid runtimes", async t => {
    const before = getPipelinesConfig();
    t.after(() => {
      overrideConductorIntegrationForTests(null);
      setPipelinesConfig(before);
    });
    overrideConductorIntegrationForTests(true);
    const original = setPipelinesConfig({
      enabled: true, launchRuntime: "agent-sdk", foremanMechanicalTriage: true,
      repos: [{ provider: "ai-conductor", repoRoot: home, enabled: true }],
    });
    const key = "pipelines.launchRuntime";

    await assertPreference(key, "agent-sdk");
    await setPreference(key, "terminal");
    const expected = { ...original, launchRuntime: "terminal" };
    assert.deepEqual(getPipelinesConfig(), expected);
    await assertPreference(key, "terminal");

    await call(claude, { ...set, key, value: "fixture-invalid-runtime" }, "invalid_value");
    assert.deepEqual(getPipelinesConfig(), expected);
    await assertPreference(key, "terminal");
  });

  await t.test("Voice saves advertised speech and input choices, a backend, and call auto-mute", async t => {
    const backendOverride = process.env.MISSION_VOICE_BACKEND;
    delete process.env.MISSION_VOICE_BACKEND;
    t.after(() => {
      voiceStateStore.reset();
      if (backendOverride === undefined) delete process.env.MISSION_VOICE_BACKEND;
      else process.env.MISSION_VOICE_BACKEND = backendOverride;
    });
    const before = setVoiceConfig({
      backend: "auto", inputDevice: VOICE_INPUT_DEVICE_BUILT_IN,
      autoMuteDuringCalls: false, listeningMode: "push-to-talk", speech: { voice: null },
    });
    const inputDevice = "fixture-headset";
    const hello = await app.request("/voice/listener/hello", {
      method: "POST",
      headers: { ...headers, "x-harness-token": token, [VOICE_LISTENER_ID_HEADER]: randomUUID() },
      body: JSON.stringify({
        version: VOICE_LISTENER_PROTOCOL_VERSION, backend: "sherpa-onnx", modelLoaded: true, microphone: "granted",
        devices: [{ id: inputDevice, name: "Fixture headset", builtIn: false }],
        speech: { audio: false, systemVoices: [{ id: "fixture-voice", name: "Fixture voice", language: "en", quality: "default" }] },
      }),
    });
    assert.equal(hello.status, 200, await hello.text());

    const speechKey = "voice.speech.voice";
    const speechVoice = { engine: "system", id: "fixture-voice" } as const;
    await setPreference(speechKey, "system:fixture-voice");
    assert.deepEqual(getVoiceConfig().speech.voice, speechVoice);
    await setPreference("voice.inputDevice", inputDevice);
    assert.equal(getVoiceConfig().inputDevice, inputDevice);
    await setPreference("voice.backend", "sherpa-onnx");
    assert.equal(getAppConfig(APP_CONFIG_ENTRIES.voice)?.backend, "sherpa-onnx");
    await setPreference("voice.autoMuteDuringCalls", true);
    const expected = {
      ...before, speech: { ...before.speech, voice: speechVoice }, inputDevice,
      backend: "sherpa-onnx", autoMuteDuringCalls: true,
    };
    assert.deepEqual(getVoiceConfig(), expected);
    await call(claude, { ...set, key: "voice.autoMuteDuringCalls", value: false }, "protected",
      "Manage this setting in Settings > Voice.");
    const automatic = { ...expected, speech: { ...expected.speech, voice: null } };
    await t.test("Voice speech rejects an unadvertised voice and clears the saved choice with null", async () => {
      const read = await call(claude, { ...get, key: speechKey });
      assert.ok(read.ok && read.operation === "get");
      assert.deepEqual(read.choices, [
        { value: null, label: "Automatic" },
        { value: "system:fixture-voice", label: "Fixture voice" },
      ]);
      await call(claude, { ...set, key: speechKey, value: "system:fixture-unadvertised" }, "invalid_value");
      assert.deepEqual(getVoiceConfig(), expected);
      await setPreference(speechKey, null);
      await assertPreference(speechKey, null);
      assert.deepEqual(getVoiceConfig(), automatic);
    });
    process.env.MISSION_VOICE_BACKEND = "fluidaudio";
    await call(claude, { ...set, key: "voice.backend", value: "auto" }, "unknown_key");
    assert.deepEqual(getAppConfig(APP_CONFIG_ENTRIES.voice), automatic);
  });

  await t.test("Voice preferences persist valid edits and reject invalid values", async t => {
    const initial = getVoiceConfig();
    const cases = [
      { field: "cancelWindow.enabled", value: false, invalid: "false", read: (config: VoiceConfig) => config.cancelWindow.enabled },
      { field: "whenUnsure", value: "ask", invalid: "guess", read: (config: VoiceConfig) => config.whenUnsure },
      { field: "planFormsByVoice", value: false, invalid: "false", read: (config: VoiceConfig) => config.planFormsByVoice },
      { field: "transcriptCorner", value: "bottom-left", invalid: "top-left", read: (config: VoiceConfig) => config.transcriptCorner },
      { field: "transcriptWords", value: 35, invalid: TRANSCRIPT_WORD_LIMIT + 1, read: (config: VoiceConfig) => config.transcriptWords },
    ] as const;
    for (const { field, value, invalid, read } of cases) {
      const key = `voice.${field}`;
      await t.test(key, async () => {
        assert.notEqual(read(getVoiceConfig()), value);
        await setPreference(key, value);
        await assertPreference(key, value);
        const saved = getVoiceConfig();
        assert.equal(read(saved), value);
        await call(claude, { ...set, key, value: invalid }, "invalid_value");
        assert.deepEqual(getVoiceConfig(), saved);
      });
    }
    const saved = getVoiceConfig();
    assert.equal(saved.cancelWindow.seconds, initial.cancelWindow.seconds);
    assert.equal(saved.showTranscript, initial.showTranscript);
  });

  await t.test("the session settings tool reads Speech speed and saves 1% and 99% without changing neighboring Voice preferences", async t => {
    const key = "voice.speech.speedIncrease";
    const before = getVoiceConfig();
    t.after(() => setVoiceConfig({ speech: { speedIncrease: before.speech.speedIncrease } }));
    await assertPreference(key, 25);
    for (const speedIncrease of [1, 99]) {
      await setPreference(key, speedIncrease);
      await assertPreference(key, speedIncrease);
      assert.deepEqual(getVoiceConfig(), { ...before, speech: { ...before.speech, speedIncrease } });
    }
  });

  await t.test("Away and shaping limits validate each leaf and preserve neighboring settings", async t => {
    setAwayConfig({ away: true }, 1_800_000_000_000);
    const awayCases = [
      { field: "detectStalls", value: false, invalid: "false" },
      { field: "stallWorkingMinutes", value: 12, invalid: 0 },
      { field: "stallUnfinishedMinutes", value: 25, invalid: 241 },
      { field: "stallEscalationMinutes", value: 8, invalid: 8.5 },
    ] as const;
    for (const { field, value, invalid } of awayCases) {
      const key = `away.${field}`;
      await t.test(key, async () => {
        const before = getAwayConfig();
        assert.notEqual(before[field], value);
        await setPreference(key, value);
        await assertPreference(key, value);
        const expected = { ...before, [field]: value };
        assert.deepEqual(getAwayConfig(), expected);
        await call(claude, { ...set, key, value: invalid }, "invalid_value");
        assert.deepEqual(getAwayConfig(), expected);
      });
    }

    const shapingLimits = { timeoutMs: 6_500, deadlineMs: 12_500, maxBytes: 20 * 1024, totalBytes: 40 * 1024 };
    for (const field of ["timeoutMs", "deadlineMs", "maxBytes", "totalBytes"] as const) {
      const key = `shaping.limits.${field}`;
      await t.test(key, async () => {
        const before = getShapingConfig();
        const value = shapingLimits[field];
        assert.notEqual(before.limits[field], value);
        await setPreference(key, value);
        await assertPreference(key, value);
        const expected = { ...before, limits: { ...before.limits, [field]: value } };
        assert.deepEqual(getShapingConfig(), expected);
        await call(claude, { ...set, key, value: SHAPING_LIMIT_RANGES[field].max + 1 }, "invalid_value");
        assert.deepEqual(getShapingConfig(), expected);
      });
    }
  });

  await t.test("Inspector enablement is writable in dry-run and protected in live mode", async t => {
    const signals: boolean[] = [];
    t.after(registry.onInspectorConfigChanged(() => signals.push(getInspectorConfig().enabled)));
    const operatorSave = async (mode: "dry-run" | "live") => {
      const response = await app.request("/api/inspector/config", {
        method: "PUT", headers, body: JSON.stringify({ mode, enabled: false, repoAllowlist: [join(home, "inspected-repo")] }),
      });
      assert.equal(response.status, 200);
      return getInspectorConfig();
    };
    const key = "inspector.enabled";
    const dryRun = await operatorSave("dry-run");
    await setPreference(key, true);
    const hint = "Manage this setting in Settings > GitHub Inspector.";
    await call(claude, { ...set, key: "inspector.mode", value: "live" }, "protected", hint);
    assert.deepEqual(getInspectorConfig(), { ...dryRun, enabled: true });
    const live = await operatorSave("live");
    await call(claude, { ...set, key, value: true }, "protected", hint);
    assert.deepEqual(getInspectorConfig(), live);
    assert.deepEqual(signals, [false, true, false], "dashboard and MCP saves wake once, refusals stay silent");
  });

  await t.test("repository index replacements share dashboard invalidation and reject stale or private invalid input", async () => {
    const key = "repoIndex.directories";
    const read = await call(claude, { ...get, key });
    assert.ok(read.ok && read.operation === "get" && read.version);
    const identities: string[] = [];
    const stop = registry.subscribe(event => {
      if (event.type === "repo_index_changed") identities.push(event.identity);
    });
    try {
      const { revision } = await (await app.request("/api/repo-index", { headers })).json();
      const replace = (revision: string) => app.request("/api/repo-index", {
        method: "PUT", headers, body: JSON.stringify({ directories: [], revision }),
      });
      const saved = await replace(revision);
      assert.equal(saved.status, 200);
      const dashboard = await saved.json();
      await call(claude, { ...set, key, expectedVersion: read.version, value: [{ path: home }] }, "stale_version");
      const current = await call(claude, { ...get, key });
      assert.ok(current.ok && current.operation === "get" && current.version);
      assert.deepEqual(current.value, []);
      await call(claude, { ...set, key, expectedVersion: current.version,
        value: [{ path: "private-relative-directory" }] }, "invalid_value");
      assert.equal(identities.length, 1);
      const next = [{ path: home }];
      assert.deepEqual(await call(claude, { ...set, key, expectedVersion: current.version, value: next }), {
        ok: true, operation: "set", key, value: next,
      });
      assert.equal(identities.length, 2);
      assert.notEqual(identities[0], identities[1]);
      assert.equal((await replace(dashboard.revision)).status, 409);
      const index = await call(claude, { ...get, key });
      assert.ok(index.ok && index.operation === "get");
      assert.deepEqual(index.value, next);
    } finally {
      stop();
    }
  });

  await t.test("workflow history can be kept longer while destructive edits and report muting retain operator authority", async t => {
    const { workflowHistoryMode } = await import("../src/server/workflows/config.ts");
    const before = getWorkflowPolicy().retention;
    for (const field of ["maxCompletedRuns", "rawEvidenceDays", "completedRunDays"] as const) {
      const key = `workflows.retention.${field}`;
      await t.test(`${key} accepts an extension and refuses a reduction`, async () => {
        const current = getWorkflowPolicy().retention;
        const value = current[field] + 1;
        await setPreference(key, value);
        await assertPreference(key, value);
        const extended = { ...current, [field]: value };
        assert.deepEqual(getWorkflowPolicy().retention, extended);

        await call(claude, { ...set, key, value: current[field] }, "invalid_value");
        assert.deepEqual(getWorkflowPolicy().retention, extended);
        await assertPreference(key, value);
      });
    }
    const latest = getWorkflowPolicy().retention;
    const patch = { retention: before, skipPassedJudges: false };
    const write = (body: object, method = "PATCH") => app.request("/api/workflows/config", {
      method, headers, body: JSON.stringify(body),
    });
    for (const confirmation of [undefined, { current: before, proposed: before }, { current: latest, proposed: latest }]) {
      assert.equal((await write({ ...patch, retentionConfirmation: confirmation })).status, 409);
      assert.deepEqual(getWorkflowPolicy().retention, latest);
      assert.equal(getWorkflowPolicy().skipPassedJudges, true);
    }
    assert.equal((await write(patch, "PUT")).status, 409);
    assert.equal((await write({ ...patch, retentionConfirmation: { mode: workflowHistoryMode(), current: latest, proposed: before } })).status, 200);
    assert.deepEqual(getWorkflowPolicy().retention, before);
    for (const [key, destination] of [
      ["workflows.liveEnabled", "Workflows"], ["workflows.checksEnabled", "Workflows"], ["workflows.autoTrustRepos", "Workflows"],
      ["reports.muted", "Reports"], ["settings.restore", "Restore"], ["telemetry.user", "Telemetry"],
      ["skills.pullRequestSkillMarkdown", "Skills"],
    ]) {
      await call(claude, { ...get, key }, "protected", `Manage this setting in Settings > ${destination}.`);
      await call(claude, { ...set, key, value: { credential: "private" } }, "protected",
        `Manage this setting in Settings > ${destination}.`);
    }
  });

  await t.test("workflow defaults distinguish an explicit published choice, None, and inheritance", async () => {
    const key = "workflows.kindWorkflowDefaults.ship";
    assert.equal(getWorkflowPolicy().kindWorkflowDefaults.ship, undefined);
    await assertPreference(key, NO_MISTAKES_REVIEW_WORKFLOW_ID);
    await setPreference(key, NO_MISTAKES_REVIEW_WORKFLOW_ID);
    assert.equal(getWorkflowPolicy().kindWorkflowDefaults.ship, NO_MISTAKES_REVIEW_WORKFLOW_ID);
    await setPreference(key, null);
    assert.equal(getWorkflowPolicy().kindWorkflowDefaults.ship, null);
    await assertPreference(key, null);
    await call(claude, { ...set, key, value: "$inherit" });
    assert.equal(getWorkflowPolicy().kindWorkflowDefaults.ship, undefined);
    await assertPreference(key, NO_MISTAKES_REVIEW_WORKFLOW_ID);
  });

  await t.test("V2 becomes the default only while its preview is on, and a refusal stores nothing", async t => {
    const key = "workflows.useV2ByDefault";
    const preview = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled });
    t.after(() => { patchWorkflowPolicy({ useV2ByDefault: false }); preview(false); });
    preview(false);
    await call(claude, { ...set, key, value: true }, "invalid_value");
    assert.equal(getWorkflowPolicy().useV2ByDefault, undefined);
    // Turning the preview on afterwards finds no choice waiting: the second step is still to take.
    preview(true);
    await assertPreference(key, false);
    await setPreference(key, true);
    assert.equal(getWorkflowPolicy().useV2ByDefault, true);
  });

  await t.test("plan workflow defaults report the validator for local plan storage", async t => {
    const planStorage = getSkillsConfig().planStorage;
    t.after(() => setSkillsConfig({ planStorage }));
    setSkillsConfig({ planStorage: "local" });
    const key = "workflows.kindWorkflowDefaults.plan";
    await assertPreference(key, LOCAL_PLAN_VALIDATION_WORKFLOW_ID);
    assert.deepEqual(await call(claude, { ...set, key, value: PLAN_VALIDATION_WORKFLOW_ID }), {
      ok: true, operation: "set", key, value: LOCAL_PLAN_VALIDATION_WORKFLOW_ID,
    });
    assert.equal(getWorkflowPolicy().kindWorkflowDefaults.plan, PLAN_VALIDATION_WORKFLOW_ID);
    await call(claude, { ...set, key, value: "$inherit" });
    setSkillsConfig({ planStorage: "repository" });
    await assertPreference(key, PLAN_VALIDATION_WORKFLOW_ID);
  });

  await t.test("task-source leaf edits preserve provider authority and reject stale list replacements", async () => {
    const entry = APP_CONFIG_ENTRIES.taskSources;
    setAppConfig(entry, TaskSourcesConfigSchema.parse({ sources: [{
      id: "fixture-source", kind: "github-issues", repoRoot: home, config: { repo: "operator/private-repo", assignedToMe: true },
    }] }));
    const prefix = `taskSources.${createHash("sha256").update("fixture-source").digest("base64url")}`;
    const key = `${prefix}.config.labelsAny`;
    const original = getTaskSourcesConfig();
    const dashboard = await (await app.request("/api/task-sources/config", { headers })).json();
    await call(claude, { ...set, key: `${prefix}.config.unassignedOnly`, value: true }, "invalid_value");
    assert.deepEqual(getTaskSourcesConfig(), original);
    await call(claude, { ...get, key: `${prefix}.authority` }, "protected", "Manage this setting in Settings > Task sources.");
    await call(claude, { ...get, key: `${prefix}.config.repo` }, "unknown_key");
    const read = await call(claude, { ...get, key });
    assert.ok(read.ok && read.operation === "get" && read.version);
    const stale = { ...set, key, expectedVersion: read.version, value: ["bug"] };
    await call(codex, { ...set, key: `${prefix}.maxPerSweep`, value: 12 });
    const oldSave = await app.request("/api/task-sources/config", {
      method: "PUT", headers, body: JSON.stringify({ revision: dashboard.revision, sources: dashboard.sources }),
    });
    assert.equal(oldSave.status, 409);
    await call(claude, stale, "stale_version");
    const latest = await call(claude, { ...get, key });
    assert.ok(latest.ok && latest.operation === "get" && latest.version);
    assert.deepEqual(await call(claude, { ...stale, expectedVersion: latest.version }), {
      ok: true, operation: "set", key, value: ["bug"],
    });
    const saved = getTaskSourcesConfig().sources[0]!;
    assert.deepEqual(saved, { ...original.sources[0], maxPerSweep: 12,
      config: { ...(original.sources[0]!.config as object), labelsAny: ["bug"] } });
  });

  await t.test("GitHub scope filters require the operator while upstream write-back is configured", async () => {
    const original = TaskSourcesConfigSchema.parse({ sources: [{
      id: "fixture-github", kind: "github-issues", enabled: false, repoRoot: home,
      config: { repo: "fixture/issues", labelsAny: ["triage"], milestone: "Next" },
      writeback: { onCompleted: true, resolve: true },
    }] });
    const entry = APP_CONFIG_ENTRIES.taskSources;
    setAppConfig(entry, original);
    const source = original.sources[0]!;
    const prefix = `taskSources.${settingTargetId(source.id)}.config`;
    const key = `${prefix}.labelsAny`;
    const read = await call(claude, { ...get, key });
    assert.ok(read.ok && read.operation === "get" && read.version);
    const writeLabels = { ...set, key, expectedVersion: read.version };
    assert.deepEqual(await call(claude, { ...writeLabels, value: ["triage"] }), {
      ok: true, operation: "set", key, value: ["triage"],
    });

    const destination = "Manage this setting in Settings > Task sources.";
    await call(claude, { ...writeLabels, value: ["triage", "bug"] }, "protected", destination);
    await call(claude, { ...set, key: `${prefix}.assignedToMe`, value: true }, "protected", destination);
    await call(claude, { ...set, key: `${prefix}.unassignedOnly`, value: true }, "protected", destination);
    await call(claude, { ...set, key: `${prefix}.milestone`, value: null }, "protected", destination);
    assert.deepEqual(getTaskSourcesConfig(), original);

    await setPreference(`${prefix}.copyLabels`, false);
    assert.deepEqual(getTaskSourcesConfig().sources, [
      { ...source, config: { ...(source.config as object), copyLabels: false } },
    ]);
  });

  await t.test("Jira query edits require the operator while an upstream write-back trigger is configured", async () => {
    const source = {
      id: "fixture-jira", kind: "jira", enabled: true, repoRoot: home,
      config: { jql: "project = ONE" }, writeback: { onPrOpened: true },
    };
    const entry = APP_CONFIG_ENTRIES.taskSources;
    setAppConfig(entry, { sources: [source] } as never);
    const key = `taskSources.${createHash("sha256").update(source.id).digest("base64url")}.config.jql`;
    await call(claude, { ...set, key, value: source.config.jql });
    const before = getTaskSourcesConfig();
    const broader = "project in (ONE, TWO)";
    await call(claude, { ...set, key, value: broader }, "protected", "Manage this setting in Settings > Task sources.");
    assert.deepEqual(getTaskSourcesConfig(), before);
    setAppConfig(entry, { sources: [{ ...source, writeback: {} }] } as never);
    assert.deepEqual(await call(claude, { ...set, key, value: broader }), {
      ok: true, operation: "set", key, value: broader,
    });
  });

  await t.test("common task defaults and Jira mapping edits preserve both providers' authority", async () => {
    const entry = APP_CONFIG_ENTRIES.taskSources;
    const original = TaskSourcesConfigSchema.parse({ sources: [
      {
        id: "fixture-github", kind: "github-issues", repoRoot: home, enabled: true,
        config: { repo: "fixture/issues", assignedToMe: true }, defaults: { enabled: true, labels: ["triage"] },
        writeback: { onCompleted: true },
      },
      {
        id: "fixture-jira", kind: "jira", repoRoot: home, enabled: true,
        config: { site: "fixture.atlassian.net", jql: "project = FIXTURE", queryVia: "acli", resolveTransition: "Done" },
        writeback: { onPrOpened: true, onCompleted: true, resolve: true },
      },
    ] });
    setAppConfig(entry, original);
    const [github, jira] = original.sources;
    assert.ok(github && jira);
    await setPreference(`taskSources.${settingTargetId(github.id)}.defaults.priority`, "high");
    await setPreference(`taskSources.${settingTargetId(jira.id)}.config.priorityFromJira`, false);
    assert.deepEqual(getTaskSourcesConfig().sources, [
      { ...github, defaults: { ...github.defaults, priority: "high" } },
      { ...jira, config: { ...JiraConfigSchema.parse(jira.config), priorityFromJira: false } },
    ]);
  });

  await t.test("Harnesses validation and notification are shared by MCP and dashboard edits", async () => {
    let notifications = 0;
    const stop = registry.subscribe(event => {
      if (event.type === "harnesses_config_changed") notifications++;
    });
    const put = (body: unknown) => app.request("/api/harnesses/config", {
      method: "PUT", headers, body: JSON.stringify(body),
    });
    try {
      setAppConfig(APP_CONFIG_ENTRIES.harnesses, {
        defaultModel: { claude: "future-model-id", codex: null },
        sessionRuntime: { claude: "future-runtime" }, futureField: { futureOption: true },
      } as never);
      const key = "harnesses.kindDefaults.ship.model";
      await call(claude, { operation: "set", key, value: "claude-opus-4-8" }, "invalid_value");
      assert.equal(notifications, 0);
      const [mcpEdit, dashboardEdit] = await Promise.all([
        call(claude, { operation: "set", key: "harnesses.defaultEffort.claude", value: "high" }),
        put({ defaultModel: { codex: "gpt-5.5" } }),
      ]);
      assert.ok(mcpEdit.ok);
      assert.equal(dashboardEdit.status, 200);
      assert.equal(notifications, 2);
      await call(claude, { operation: "set", key: "harnesses.defaultEffort.claude", value: "high" });
      assert.equal(notifications, 2);
      const stored = getAppConfig(APP_CONFIG_ENTRIES.harnesses);
      assert.equal(stored?.defaultModel?.claude, "future-model-id");
      assert.equal(stored?.defaultModel?.codex, "gpt-5.5");
      assert.equal(stored?.sessionRuntime?.claude, "future-runtime");
      assert.deepEqual((stored as Record<string, unknown>).futureField, { futureOption: true });
      await call(claude, { operation: "set", key: "harnesses.defaultModel", value: { claude: null } }, "unknown_key");
      await call(claude, { operation: "set", key: "harnesses.kindDefaults.__proto__.model", value: "x" }, "unknown_key");
    } finally {
      stop();
    }
  });

  await t.test("mission_settings refuses a backup limit that would delete a copy", async () => {
    const before = { ...getDatabaseBackupsConfig(), scheduledCount: 2 };
    setAppConfig(APP_CONFIG_ENTRIES.backups, before);
    const first = await databaseBackups.captureScheduled();
    const second = await databaseBackups.captureScheduled();
    const kept = readdirSync(databaseBackups.root).sort();
    assert.deepEqual(kept, [first.filename, second.filename].sort());
    const copies = [first.path, second.path].map(path => readFileSync(path));

    const planned = databaseBackups.plannedRemovals({ ...before, scheduledCount: 1 });
    assert.equal(planned.length, 1, "the proposed edit would delete an existing copy");
    assert.ok(kept.includes(planned[0]!));

    await call(claude, { operation: "set", key: "backups.scheduledCount", value: 1 }, "invalid_value");
    assert.deepEqual(getAppConfig(APP_CONFIG_ENTRIES.backups), before);
    assert.deepEqual(readdirSync(databaseBackups.root).sort(), kept);
    assert.deepEqual([first.path, second.path].map(path => readFileSync(path)), copies);
  });

  await t.test("the Foreman automatic wrap-up exclusions stay under operator control", async () => {
    const config = { wrapup: "pr", skipScoutWrapup: true, skipReviewArtifactWrapup: true } as const;
    setAppConfig(APP_CONFIG_ENTRIES.foreman, config);
    for (const key of ["foreman.skipScoutWrapup", "foreman.skipReviewArtifactWrapup"]) {
      await call(claude, { ...set, key, value: false }, "protected", "Manage this setting in Settings > Foreman.");
    }
    assert.deepEqual(getAppConfig(APP_CONFIG_ENTRIES.foreman), config);
  });

  await t.test("Foreman triage and shipping close-after-merge persist and invalidate their dashboard settings", async t => {
    const inspections = t.mock.method(registry, "refreshInspections");
    const readiness = t.mock.method(tasks, "reconcileStackReadiness");
    const foreman = setForemanConfig({ triage: "on", enabled: false, skipScoutWrapup: true });
    const shipping = setShippingConfig({ closeSessionAfterMerge: false, autoMerge: false, repoAllowlist: [home] });
    const invalidations: string[] = [];
    t.after(registry.subscribe(event => {
      if (event.type === "settings_config_changed") invalidations.push(event.domain);
    }));

    await setPreference("foreman.triage", "shadow");
    await assertPreference("foreman.triage", "shadow");
    assert.deepEqual(getForemanConfig(), { ...foreman, triage: "shadow" });

    await setPreference("shipping.closeSessionAfterMerge", true);
    await assertPreference("shipping.closeSessionAfterMerge", true);
    assert.deepEqual(getShippingConfig(), { ...shipping, closeSessionAfterMerge: true });
    assert.deepEqual(invalidations, ["foreman", "shipping"]);
    assert.equal(inspections.mock.callCount(), 0);
    assert.equal(readiness.mock.callCount(), 0);
  });

  await t.test("cost export interval reconciles the enabled Claude exporter without changing consent", async () => {
    writeFileSync(claudeSettings, JSON.stringify({ env: { FIXTURE_USER_SETTING: "keep" } }));
    const before = setCostConfig({ enabled: true, exportIntervalMs: 15_000, view: "plan" });
    const enabledAt = getAppConfig(APP_CONFIG_ENTRIES.costTelemetryEnabledAt);
    const readEnv = () => (JSON.parse(readFileSync(claudeSettings, "utf8")) as { env: Record<string, string> }).env;
    assert.equal(readEnv().OTEL_METRIC_EXPORT_INTERVAL, "15000");

    await setPreference("cost.exportIntervalMs", 30_000);
    await assertPreference("cost.exportIntervalMs", 30_000);
    await call(claude, { ...set, key: "cost.enabled", value: false }, "protected", "Manage this setting in Settings > Cost.");
    assert.deepEqual(getCostConfig(), { ...before, exportIntervalMs: 30_000 });
    assert.equal(getAppConfig(APP_CONFIG_ENTRIES.costTelemetryEnabledAt), enabledAt);
    const env = readEnv();
    assert.equal(env.OTEL_METRIC_EXPORT_INTERVAL, "30000");
    assert.equal(env.CLAUDE_CODE_ENABLE_TELEMETRY, "1");
    assert.equal(env.FIXTURE_USER_SETTING, "keep");
  });

  await t.test("launcher prompt and startup tours persist through their owners", async t => {
    const offer = () => shouldOfferLauncher({
      registration: { source: "startup", entrypoint: "cli", interactive: true, beforeFirstPrompt: true, launcherDisabled: false },
      alreadyOffered: false, promptSetting: launcherPromptSetting(), registeredHomeSession: true, menuEnabled: false,
    });
    assert.equal(offer(), true);
    await setPreference("dispatch.launcher.prompt", false);
    await assertPreference("dispatch.launcher.prompt", false);
    assert.equal(getAppConfig(APP_CONFIG_ENTRIES.dispatchLauncherPrompt), false);
    assert.equal(offer(), false);

    const ui = setUiConfig({ showToursOnStartup: true });
    const invalidations: string[] = [];
    t.after(registry.subscribe(event => {
      if (event.type === "settings_config_changed") invalidations.push(event.domain);
    }));
    await setPreference("ui.showToursOnStartup", false);
    await assertPreference("ui.showToursOnStartup", false);
    assert.deepEqual(getUiConfig(), { ...ui, showToursOnStartup: false });
    assert.deepEqual(invalidations, ["ui"]);
  });

  await t.test("free-form report guidance stays under operator control", async () => {
    const config = { guidance: "Operator guidance for future sessions." };
    setAppConfig(APP_CONFIG_ENTRIES.reports, config);
    await call(claude, { ...get, key: "reports.guidance" }, "protected", "Manage this setting in Settings > Reports.");
    await call(claude, { ...set, key: "reports.guidance", value: "Session-supplied text." },
      "protected", "Manage this setting in Settings > Reports.");
    assert.deepEqual(getAppConfig(APP_CONFIG_ENTRIES.reports), config);
  });

  await t.test("sessions cannot change the operator's preserved dependency paths", async () => {
    const repo = join(home, "prepared-layer-policy", ".git");
    const configured = setWorktreesConfig({ repositories: { [repo]: { preservePaths: ["cache/*/deps"] } } });
    await call(claude, { ...set, key: "worktrees.preservePaths", value: ["bypass"] },
      "protected", "Manage this setting in Settings > Worktrees.");
    assert.deepEqual(getWorktreesConfig(), configured);
    assert.deepEqual(resolveWorktreePolicy(repo).preservePaths, ["cache/*/deps"]);
  });

  await t.test("an explicit repository override persists even when it equals the inherited value", async () => {
    const repo = join(home, "repository", ".git");
    setWorktreesConfig({ enabled: true, repositories: { [repo]: { maxSlots: 2 } } });
    const key = `worktrees.repositories.${createHash("sha256").update(repo).digest("base64url")}.enabled`;
    assert.deepEqual(await call(claude, { ...get, key }), { ok: true, operation: "get", key, value: true, type: "boolean" });
    assert.deepEqual(await call(claude, { ...set, key, value: true }), { ok: true, operation: "set", key, value: true });
    assert.deepEqual(getWorktreesConfig().repositories[repo], { maxSlots: 2, enabled: true });
    setWorktreesConfig({ enabled: false });
    assert.equal(resolveWorktreePolicy(repo).enabled, true);
    assert.deepEqual(await call(claude, { ...get, key }), { ok: true, operation: "get", key, value: true, type: "boolean" });
  });

  await t.test("recovery diff retention shares validation, persistence and restart with the dashboard", async () => {
    const key = "worktrees.recoveryDiffRetentionDays";
    const put = (body: unknown) => app.request("/api/worktrees/config", { method: "PUT", headers, body: JSON.stringify(body) });
    const before = setWorktreesConfig({ recoveryDiffRetentionDays: 14 });
    for (const value of [0, -1, 1.5, 366]) {
      await call(claude, { ...set, key, value }, "invalid_value");
      assert.equal((await put({ recoveryDiffRetentionDays: value })).status, 400);
    }
    await call(claude, { ...set, key, value: "7" }, "invalid_value");
    assert.deepEqual(getWorktreesConfig(), before, "rejected values never mutate");
    await setPreference(key, 21);
    const dashboard = await put({ taskRetentionDays: before.taskRetentionDays });
    assert.equal((await dashboard.json()).config.recoveryDiffRetentionDays, 21, "the dashboard reads the session write");
    assert.equal((await put({ recoveryDiffRetentionDays: 30 })).status, 200);
    await assertPreference(key, 30);
    // The stored record, which a restarted daemon reads, holds the same value.
    assert.equal(getAppConfig(APP_CONFIG_ENTRIES.worktrees)?.recoveryDiffRetentionDays, 30);
    assert.deepEqual(getWorktreesConfig(), { ...before, recoveryDiffRetentionDays: 30 });
    // Both inclusive limits save through either entry point and read back through the other.
    await setPreference(key, 1);
    assert.equal((await (await put({ taskRetentionDays: before.taskRetentionDays })).json()).config.recoveryDiffRetentionDays, 1);
    assert.equal(getAppConfig(APP_CONFIG_ENTRIES.worktrees)?.recoveryDiffRetentionDays, 1);
    assert.equal((await put({ recoveryDiffRetentionDays: 365 })).status, 200);
    await assertPreference(key, 365);
    assert.equal(getWorktreesConfig().recoveryDiffRetentionDays, 365);
    setWorktreesConfig({ recoveryDiffRetentionDays: 14 });
  });

  await t.test("automatic worktree cleanup's mode, holding period and daily summary follow its preview", async () => {
    const before = getWorktreesConfig().automaticCleanup;
    const keys = ["worktrees.automaticCleanup.mode", "worktrees.automaticCleanup.holdDays",
      "worktrees.automaticCleanup.pauseRetention", "worktrees.automaticCleanup.summary"];
    try {
      applyFeatureFlagIntent({ kind: "flag", id: "automatic-worktree-cleanup", enabled: false });
      for (const key of keys) await call(claude, { ...get, key }, "unknown_key");
      applyFeatureFlagIntent({ kind: "flag", id: "automatic-worktree-cleanup", enabled: true });
      await call(claude, { ...set, key: "worktrees.automaticCleanup.mode", value: "sometimes" }, "invalid_value");
      await call(claude, { ...set, key: "worktrees.automaticCleanup.holdDays", value: 31 }, "invalid_value");
      setWorktreesConfig({ automaticCleanup: { mode: "on", pauseRetention: null } });
      const put = (body: unknown) => app.request("/api/worktrees/config", { method: "PUT", headers, body: JSON.stringify(body) });
      await setPreference("worktrees.automaticCleanup.mode", "dry-run");
      assert.equal((await put({ automaticCleanup: { mode: "off" } })).status, 200);
      await assertPreference("worktrees.automaticCleanup.mode", "off");
      await assertPreference("worktrees.automaticCleanup.pauseRetention", null);
      await setPreference("worktrees.automaticCleanup.holdDays", 5);
      await setPreference("worktrees.automaticCleanup.pauseRetention", true);
      await setPreference("worktrees.automaticCleanup.mode", "dry-run");
      assert.deepEqual(getWorktreesConfig().automaticCleanup, { mode: "dry-run", holdDays: 5, pauseRetention: true },
        "changing sweep mode preserves the independent retention switch");
      const summary = await call(claude, { ...get, key: "worktrees.automaticCleanup.summary" }) as { value: Record<string, unknown> };
      assert.equal(summary.value.mode, "dry-run");
      assert.equal(summary.value.holdDays, 5);
      assert.deepEqual(summary.value.last24Hours, { sweeps: 0, reclaimed: { count: 0, bytes: 0 }, purged: { count: 0, bytes: 0 } });
      await call(claude, { ...set, key: "worktrees.automaticCleanup.summary", value: {} }, "read_only");

      // One real sweep in On, built as the daemon builds it, over a fixture leftover. The summary
      // the settings MCP returns then carries its count and bytes.
      await setPreference("worktrees.automaticCleanup.mode", "on");
      const { createDaemonWorktreeSweep } = await import("../src/server/worktrees/automatic-cleanup-daemon.ts");
      const leftover = join(home, "worktrees", "mcp-summary-leftover");
      mkdirSync(leftover, { recursive: true });
      writeFileSync(join(leftover, "notes.txt"), "x".repeat(64 * 1024));
      const sweep = createDaemonWorktreeSweep({
        registry: {
          listTasks: () => [], sessionList: () => [], emitWorktreesChanged: () => {}, getSession: () => undefined,
          emitWorktreeCleanupChanged: () => {},
        },
        worktrees: { store: { slots: () => [], pools: () => [] } } as never,
        tasks: { departedSessionBlocker: () => "none", settleDepartedTask: () => "none" },
        holdingRoot: join(home, "worktree-holding"),
        operations: {
          exclusive: (work) => work(),
          leftoverInventoryForSweep: async () => ({
            roots: { task: "complete", check: "complete" }, owned: 0, bytes: 0, unmeasured: 0, registrations: [], emptyOrdinals: [],
            entries: [{ id: "task/mcp-summary-leftover", root: "task", name: "mcp-summary-leftover", path: leftover, kind: "residue",
              repository: null, diskBytes: 64 * 1024, removable: true, note: null }],
          }),
          automaticLeftover: async (_request, disposal) => {
            if (!disposal) return { kind: "would-act", targets: [{ id: "task/mcp-summary-leftover", path: leftover }] };
            await disposal(leftover, leftover, "folder");
            return { kind: "acted", targets: [{ id: "task/mcp-summary-leftover", path: leftover }] };
          },
        },
      });
      const ran = await sweep.run("manual");
      assert.equal(ran?.reclaimed.leftover.count, 1);
      const populated = await call(claude, { ...get, key: "worktrees.automaticCleanup.summary" }) as unknown as { value: {
        mode: string; lastSweep: { trigger: string; mode: string; reclaimed: Record<string, { count: number; bytes: number }> } | null;
        last24Hours: { sweeps: number; reclaimed: { count: number; bytes: number }; purged: { count: number; bytes: number } };
      } };
      console.log(`MCP worktrees.automaticCleanup.summary -> ${JSON.stringify(populated.value)}`);
      assert.equal(populated.value.mode, "on");
      assert.equal(populated.value.last24Hours.sweeps, 1);
      assert.equal(populated.value.last24Hours.reclaimed.count, 1);
      assert.ok(populated.value.last24Hours.reclaimed.bytes >= 64 * 1024, "the held size is the leftover's size on disk");
      assert.equal(populated.value.lastSweep?.trigger, "manual");
      assert.equal(populated.value.lastSweep?.mode, "on");
      assert.equal(populated.value.lastSweep?.reclaimed.leftover?.count, 1);
      assert.equal(JSON.stringify(populated.value).includes(leftover), false, "the summary is path-free");
    } finally {
      setWorktreesConfig({ automaticCleanup: before });
      applyFeatureFlagIntent({ kind: "flag", id: "automatic-worktree-cleanup", enabled: false });
    }
  });

  await t.test("a damaged stored recovery diff retention reads back as the 14-day default", async () => {
    const key = "worktrees.recoveryDiffRetentionDays";
    const stored = getAppConfig(APP_CONFIG_ENTRIES.worktrees)!;
    try {
      for (const damaged of [0, 366, -3, 2.5, "30", null]) {
        // Written straight to the store, past both entry points' validation, as an old or hand-edited record would be.
        setAppConfig(APP_CONFIG_ENTRIES.worktrees, { ...stored, recoveryDiffRetentionDays: damaged } as never);
        assert.equal(getWorktreesConfig().recoveryDiffRetentionDays, 14, String(damaged));
        await assertPreference(key, 14);
      }
    } finally { setAppConfig(APP_CONFIG_ENTRIES.worktrees, stored); }
  });

  await t.test("a registered worktree pool exposes its slot limit and preserves operator setup", async t => {
    const mainCheckoutRoot = join(home, "pooled-repository");
    const repo = join(mainCheckoutRoot, ".git");
    const pool = worktrees.store.ensurePool({
      id: randomUUID(), gitCommonDirectory: repo, mainCheckoutRoot, poolPath: join(home, "fixture-pool"), now: 1,
    });
    const key = `worktrees.repositories.${settingTargetId(repo)}.maxSlots`;
    const defaults = getWorktreesConfig();
    assert.equal(defaults.repositories[repo], undefined);
    assert.deepEqual(await call(claude, { ...get, key }), {
      ok: true, operation: "get", key, value: defaults.maxSlots, type: "number",
    });
    const before = setWorktreesConfig({ repositories: {
      [repo]: { enabled: true, maxSlots: 2, setupArgv: ["fixture-setup"] },
    } });
    let invalidations = 0;
    t.after(registry.subscribe(event => { if (event.type === "worktrees_changed") invalidations++; }));
    await setPreference(key, 3);
    assert.deepEqual(getWorktreesConfig(), {
      ...before, repositories: { ...before.repositories, [repo]: { ...before.repositories[repo], maxSlots: 3 } },
    });
    assert.deepEqual(worktrees.store.pool(pool.id), pool);
    assert.equal(invalidations, 1);
  });

  await t.test("voice routing model is offered while voice is on and can be saved and cleared", async () => {
    const key = "llm.models.voice-routing";
    applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false });
    try {
      await call(claude, { ...get, key }, "unknown_key");
      applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
      assert.deepEqual(await call(claude, { ...get, key }), { ok: true, operation: "get", key, value: null, type: "null" });
      assert.deepEqual(await call(claude, { ...set, key, value: "claude-sonnet-5" }), {
        ok: true, operation: "set", key, value: "claude-sonnet-5",
      });
      assert.equal(getLlmConfig().models["voice-routing"], "claude-sonnet-5");
      assert.deepEqual(await call(claude, { ...set, key, value: "" }), {
        ok: true, operation: "set", key, value: "",
      });
      assert.equal(getLlmConfig().models["voice-routing"], "");
    } finally {
      applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
    }
  });

  await t.test("an advisor model override can be saved and cleared without changing its neighbors", async () => {
    const model = "claude-haiku-4-5";
    const key = `harnesses.advisor.claude.overrides.${settingTargetId(model)}`;
    const before = setHarnessesConfig({
      advisor: { claude: { default: "sonnet", overrides: { [model]: null, "claude-sonnet-5": "off" } } },
    });
    const existing = before.advisor.claude;
    assert.equal(existing.overrides[model], undefined);
    await setPreference(key, "opus");
    assert.deepEqual(getHarnessesConfig().advisor.claude, {
      ...existing, overrides: { ...existing.overrides, [model]: "opus" },
    });
    await setPreference(key, null);
    assert.deepEqual(getHarnessesConfig().advisor.claude, existing);
  });

  await t.test("hidden-item booleans agree with both persisted visibility lists", async () => {
    for (const [owner, id] of [
      ["hiddenDisplayItems", "model"],
      ["hiddenDisplayItems", "mode"],
      ["hiddenDisplayItems", "detailMode"],
      ["hiddenTopbarItems", "sessions"],
    ] as const) {
      const key = `ui.${owner}.${id}`;
      for (const hidden of [true, false]) {
        assert.deepEqual(await call(claude, { ...set, key, value: hidden }), { ok: true, operation: "set", key, value: hidden });
        assert.equal(getUiConfig()[owner].includes(id), hidden);
        assert.deepEqual(await call(claude, { ...get, key }), { ok: true, operation: "get", key, value: hidden, type: "boolean" });
      }
    }
  });

  await t.test("keyboard writes reject noncanonical chords before storing them", async () => {
    const key = "ui.keybindings.fleet";
    for (const value of ["meta+k", "Ctrl+M", "ctrl+M", "alt+ctrl+m", "shift+?", "ctrl+Nonsense"]) {
      await call(claude, { ...set, key, value }, "invalid_value");
    }
    assert.equal(getUiConfig().keybindings.fleet, undefined);
    assert.deepEqual(await call(claude, { ...set, key, value: "ctrl+m" }), { ok: true, operation: "set", key, value: "ctrl+m" });
    assert.equal(getUiConfig().keybindings.fleet, "ctrl+m");
  });

  await t.test("shipping discovery lists every valid merge method", async () => {
    const key = "shipping.method";
    assert.deepEqual(await call(claude, { ...get, key }), {
      ok: true, operation: "get", key, value: "squash", type: "string", constraints: { choicesOnly: true },
      choices: ["squash", "merge", "rebase"].map(value => ({ value, label: value })),
    });
    assert.deepEqual(await call(claude, { ...set, key, value: "merge" }), { ok: true, operation: "set", key, value: "merge" });
  });

  await t.test("the global skills switch is offered with the session-scoped-skills preview and only the operator changes it", async () => {
    const key = "skills.globalInstall";
    applyFeatureFlagIntent({ kind: "flag", id: "session-scoped-skills", enabled: false });
    try {
      await call(claude, { ...get, key }, "unknown_key");
    } finally {
      applyFeatureFlagIntent({ kind: "flag", id: "session-scoped-skills", enabled: true });
    }
    const found = await call(claude, { operation: "find", query: "Also install for sessions Mission Control didn't start" }) as {
      matches: Array<{ key: string; access: string }>;
    };
    assert.ok(found.matches.some(match => match.key === key && match.access === "protected"), "find lists the switch as protected");
    await call(claude, { ...get, key }, "protected", "Manage this setting in Settings > Skills.");
    await call(claude, { ...set, key, value: true }, "protected", "Manage this setting in Settings > Skills.");
    assert.equal(getSkillsConfig().globalInstall, false);
  });

  await t.test("Skills enablement and catalog choices reconcile links and retain other preferences", async t => {
    const catalog = join(home, "fixture-skills-catalog");
    const previousCatalog = process.env.MISSION_SKILLS_DIR;
    process.env.MISSION_SKILLS_DIR = catalog;
    // The machine-wide links this asserts are written only while the session-scoped-skills
    // preview is off (or its global switch is on); `skills-global-cleanup.test.ts` covers it on.
    applyFeatureFlagIntent({ kind: "flag", id: "session-scoped-skills", enabled: false });
    t.after(() => {
      applyFeatureFlagIntent({ kind: "flag", id: "session-scoped-skills", enabled: true });
      if (previousCatalog === undefined) delete process.env.MISSION_SKILLS_DIR;
      else process.env.MISSION_SKILLS_DIR = previousCatalog;
    });
    const selected = "fixture-selected";
    const neighbor = "fixture-neighbor";
    const selectedKey = `skills.skills.${selected}`;
    for (const id of [selected, neighbor]) {
      const path = join(catalog, id);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "SKILL.md"),
        `---\nname: ${id}\ndescription: Fixture skill\nmetadata:\n  mission:\n    category: test\n    enforcement: triggered\n---\nFixture body\n`);
    }
    const before = setSkillsConfig({
      enabled: false, skills: { [neighbor]: true, [selected]: false }, planStorage: "repository", alwaysDraftPr: true,
    });
    await setPreference("skills.enabled", true);
    assert.equal(getSkillsConfig().enabled, true);
    assert.deepEqual(readdirSync(claudeSkills), [missionSkillDirName(neighbor)]);
    await setPreference(selectedKey, true);
    assert.deepEqual(getSkillsConfig().skills, { [neighbor]: true, [selected]: true });
    assert.equal(readlinkSync(join(claudeSkills, missionSkillDirName(selected))), join(catalog, selected));
    assert.equal(readlinkSync(join(claudeSkills, missionSkillDirName(neighbor))), join(catalog, neighbor));
    await setPreference("skills.planStorage", "local");
    const saved = getSkillsConfig();
    assert.equal(saved.planStorage, "local");
    assert.equal(saved.alwaysDraftPr, before.alwaysDraftPr);

    await t.test("disabling a catalog skill removes its link and keeps its neighbor enabled", async () => {
      await setPreference(selectedKey, false);
      await assertPreference(selectedKey, false);
      assert.deepEqual(readdirSync(claudeSkills), [missionSkillDirName(neighbor)]);
      const config = getSkillsConfig();
      assert.equal(config.enabled, true);
      assert.deepEqual(config.skills, { ...saved.skills, [selected]: false });
      assert.equal(config.planStorage, saved.planStorage);
      assert.equal(config.alwaysDraftPr, saved.alwaysDraftPr);
    });

    await t.test("disabling the Skills master removes active links and preserves catalog choices", async () => {
      const beforeDisable = getSkillsConfig();
      await setPreference("skills.enabled", false);
      await assertPreference("skills.enabled", false);
      assert.deepEqual(readdirSync(claudeSkills), []);
      const config = getSkillsConfig();
      assert.equal(config.enabled, false);
      assert.deepEqual(config.skills, beforeDisable.skills);
      assert.equal(config.planStorage, beforeDisable.planStorage);
      assert.equal(config.alwaysDraftPr, beforeDisable.alwaysDraftPr);
    });
  });

  await t.test("a structured Skills edit requires a fresh version after a dashboard save", async () => {
    const key = "skills.grillFirstKinds";
    const request = { operation: "get", key };
    const before = await call(claude, request);
    assert.ok(before.ok && before.operation === "get" && before.version);
    const edit = { operation: "set", key, value: ["ship"] };
    await call(claude, edit, "version_required");
    const saved = await app.request("/api/skills/config", {
      method: "PUT", headers, body: JSON.stringify({ alwaysDraftPr: true, grillFirstKinds: ["plan"] }),
    });
    assert.equal(saved.status, 200);
    await call(claude, { ...edit, expectedVersion: before.version }, "stale_version");
    const current = await call(claude, request);
    assert.ok(current.ok && current.operation === "get" && current.version);
    assert.deepEqual(current.value, ["plan"]);
    await call(claude, { ...edit, value: ["not-a-kind"], expectedVersion: current.version }, "invalid_value");
    await call(claude, { ...edit, value: { constructor: "secret" }, expectedVersion: current.version }, "invalid_value");
    const done = await call(claude, { ...edit, expectedVersion: current.version });
    assert.ok(done.ok && done.operation === "set");
    assert.deepEqual(done.value, ["ship"]);
    assert.equal(getAppConfig(APP_CONFIG_ENTRIES.skills)?.alwaysDraftPr, true);
    await call(claude, { ...edit, expectedVersion: current.version }, "stale_version");
  });

  await t.test("a settings restore invalidates a previously read Skills version", async () => {
    const entry = APP_CONFIG_ENTRIES.skills;
    setAppConfig(entry, { ...getAppConfig(entry), grillFirstKinds: ["plan"] });
    const snapshot = new Map(captureSettingsConfig().map(item => [item.domain, item.payload]));
    setAppConfig(entry, { ...getAppConfig(entry), grillFirstKinds: ["ship"] });
    const key = "skills.grillFirstKinds";
    const before = await call(claude, { ...get, key });
    assert.ok(before.ok && before.operation === "get" && before.version);
    assert.deepEqual(before.value, ["ship"]);

    const db = openDb();
    db.exec("BEGIN");
    try {
      restoreSettingsConfigInTransaction(db, stageSettingsConfigRestore(snapshot));
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    await call(claude, { ...set, key, value: ["ship"], expectedVersion: before.version }, "stale_version");
    const restored = await call(claude, { ...get, key });
    assert.ok(restored.ok && restored.operation === "get");
    assert.deepEqual(restored.value, ["plan"]);
  });

  assert.deepEqual(await call(claude, find), {
    ok: true, operation: "find", matches: [{ key: "ui.skin", label: "Skin", access: "read-write" }],
  });
  assert.deepEqual(await call(codex, get), {
    ok: true, operation: "get", key: "ui.skin", value: "default", type: "string",
    constraints: { choicesOnly: true }, choices: SKINS.map(({ id, label }) => ({ value: id, label })),
  });
  assert.deepEqual(await call(claude, set), { ok: true, operation: "set", key: "ui.skin", value: "daylight" });
  assert.deepEqual(await call(claude, set), { ok: true, operation: "set", key: "ui.skin", value: "daylight" });
  assert.equal(changes, 1, "the same scalar selection does not announce another change");
  assert.equal(getUiConfig().layout, "console");
  assert.equal(JSON.parse(readFileSync(join(home, "window-background.json"), "utf8")).color, "#f5f7fa");
  const piResult = await piTool.execute("theme", get);
  assert.match(JSON.stringify(piResult.content), /daylight/);

  await call(claude, { ...get, key: "ui.hiddenDisplayItems" }, "unknown_key");
  await call(claude, { ...set, value: "invalid-private-value" }, "invalid_value");
  await call(claude, { ...set, key: "sessionSettings.access", value: true }, "protected",
    "Manage this setting in Settings > Trust.");
  await call(claude, { ...get, value: false }, "invalid_request");
  await call(claude, { ...set, value: "x".repeat(20_000) }, "value_too_large");

  const stale = credential(terminal.syntheticId);
  registry.applyDiscovery([]);
  await call(codex, get, "unauthorized");
  assert.equal((await mcp(get, { ...valid, "x-mission-scout-credential": stale })).status, 403);

  const revoke = operatorClick(false);
  assert.equal((await setAccess(false, revoke)).status, 200);
  assert.equal(getAppConfig(APP_CONFIG_ENTRIES.sessionSettingsAccess), false);
  assert.deepEqual(accessChanges, [true, false]);
  for (const response of [
    await setAccess(true),
    await setAccess(true, randomUUID(), { origin: `http://127.0.0.1:${address.port}`, "x-mission-operation-actor": "human" }),
    await setAccess(true, operatorClick(true), valid),
    await setAccess(true, revoke),
  ]) assert.equal(response.status, 403);
  assert.equal(getAppConfig(APP_CONFIG_ENTRIES.sessionSettingsAccess), false);
  assert.deepEqual(accessChanges, [true, false], "refusals publish no access update");
  assert.ok(!SETTINGS_CONFIG_BACKUP_ENTRIES.some(entry => entry.key === APP_CONFIG_ENTRIES.sessionSettingsAccess.key));
  for (const request of [find, get, { ...set, value: "paper" }]) await call(claude, request, "access_disabled");
  await assert.rejects(piTool.execute("revoked", get), /access_disabled/);
  assert.equal(getUiConfig().skin, "daylight");
  await call(claude, get, "access_disabled");
  assert.equal((await setAccess(true, operatorClick(true))).status, 200);
  assert.equal((await setAccess(true, operatorClick(true))).status, 200);
  assert.deepEqual(accessChanges, [true, false, true], "a repeated save does not emit a duplicate update");
  assert.equal((await call(claude, get)).ok, true);

  // Simulate access being withdrawn after the request passed the gate and began reading its body.
  const pending = app.request("/mcp/settings", {
    method: "POST",
    headers: { ...headers, ...valid },
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        setAppConfig(APP_CONFIG_ENTRIES.sessionSettingsAccess, false);
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ ...set, value: "paper" })));
        controller.close();
      },
    }),
    duplex: "half",
  } as RequestInit);
  const refused = await pending;
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), settingsFailure("access_disabled"));
  assert.equal(getUiConfig().skin, "daylight");
});

test("find and choice continuations bind to their operation, query, key and ordered catalog", () => {
  let choices = Array.from({ length: 20 }, (_, i) => ({ label: `Choice ${i}`, value: i }));
  const catalog: SettingDescriptor[] = Array.from({ length: 9 }, (_, i) => ({
    key: `fixture.setting${i}`, label: `Theme ${i}`, keywords: [], access: "read-only", read: () => 0,
    choices: () => choices,
  }));
  let enabled = true;
  const call = (request: SettingsRequest) => dispatchSetting(request, catalog, () => enabled ? null : settingsFailure("access_disabled"));
  const first = call(find);
  assert.ok(first.ok && first.operation === "find" && first.nextCursor);
  assert.equal(first.matches.length, 8);
  assert.deepEqual(call({ ...find, cursor: first.nextCursor }), {
    ok: true, operation: "find", matches: [{ key: "fixture.setting8", label: "Theme 8", access: "read-only" }],
  });
  assert.deepEqual(call({ ...find, query: "them", cursor: first.nextCursor }), settingsFailure("invalid_cursor"));

  const request = { operation: "get", key: "fixture.setting0" } as const;
  assert.deepEqual(call({ ...request, choiceCursor: first.nextCursor }), settingsFailure("invalid_cursor"));
  const firstChoices = call(request);
  assert.ok(firstChoices.ok && firstChoices.operation === "get" && firstChoices.choices && firstChoices.nextChoiceCursor);
  assert.equal(firstChoices.value, 0);
  assert.equal(firstChoices.choices.length, 8);
  assert.deepEqual(call({ ...find, cursor: firstChoices.nextChoiceCursor }), settingsFailure("invalid_cursor"));
  assert.deepEqual(call({ ...request, key: "fixture.setting1", choiceCursor: firstChoices.nextChoiceCursor }), settingsFailure("invalid_cursor"));
  const second = call({ ...request, choiceCursor: firstChoices.nextChoiceCursor });
  assert.ok(second.ok && second.operation === "get" && second.choices && second.nextChoiceCursor);
  assert.equal(second.choices.length, 8);
  const last = call({ ...request, choiceCursor: second.nextChoiceCursor });
  assert.ok(last.ok && last.operation === "get" && last.choices);
  assert.ok(!("nextChoiceCursor" in last));
  assert.deepEqual([...firstChoices.choices, ...second.choices, ...last.choices], choices);

  enabled = false;
  assert.deepEqual(call({ ...request, choiceCursor: second.nextChoiceCursor }), settingsFailure("access_disabled"));
  enabled = true;
  choices = [...choices].reverse();
  assert.deepEqual(call({ ...request, choiceCursor: firstChoices.nextChoiceCursor }), settingsFailure("invalid_cursor"));
  catalog.reverse();
  assert.deepEqual(call({ ...find, cursor: first.nextCursor }), settingsFailure("invalid_cursor"));
});

test("composite replacements compare owner revisions at mutation and preserve intervening dashboard edits", () => {
  let value = { muted: false, count: 0, other: null };
  let revision = 0;
  let enabled = true;
  const schema = z.strictObject({ muted: z.boolean(), count: z.number(), other: z.null() });
  const ownerWrite = (next: z.infer<typeof schema>) => {
    revision++;
    return value = next;
  };
  const descriptor: SettingDescriptor = {
    key: "fixture.display", label: "Display", keywords: [], access: "read-write", replacement: "composite",
    read: () => ({ value, revision: String(revision) }),
    schema,
    write: next => ownerWrite(schema.parse(next)),
  };
  const call = (request: SettingsRequest) => dispatchSetting(request, [descriptor], () => enabled ? null : settingsFailure("access_disabled"));
  const current = () => {
    const current = call({ operation: "get", key: descriptor.key });
    assert.ok(current.ok && current.operation === "get" && current.version);
    return current;
  };
  const first = current();
  assert.deepEqual(first.value, { muted: false, count: 0, other: null });
  const replace = { operation: "set", key: descriptor.key, value: { ...value, muted: true } } as const;
  assert.deepEqual(call(replace), settingsFailure("version_required"));
  assert.deepEqual(value, first.value);
  const dashboardEdit = ownerWrite({ ...value, count: 12 });
  assert.deepEqual(call({ ...replace, expectedVersion: first.version }), settingsFailure("stale_version"));
  assert.deepEqual(value, dashboardEdit);
  const latest = current();
  assert.deepEqual(call({ ...replace, value: { ...dashboardEdit, muted: true }, expectedVersion: latest.version }),
    { ok: true, operation: "set", key: descriptor.key, value: { muted: true, count: 12, other: null } });

  const revoked = dispatchSetting({ ...replace, expectedVersion: current().version }, [{
    ...descriptor, schema: schema.transform(next => { enabled = false; return next; }),
  }], () => enabled ? null : settingsFailure("access_disabled"));
  assert.deepEqual(revoked, settingsFailure("access_disabled"));
  assert.equal(value.count, 12);
});

test("the dispatcher refuses duplicate keys, unbounded reads and owner errors without echoing details", () => {
  const descriptor: SettingDescriptor = {
    key: get.key, label: "Theme", keywords: [], access: "read-only", read: () => "x".repeat(20_000),
  };
  assert.deepEqual(dispatchSetting(get, [descriptor, descriptor], () => null), settingsFailure("ambiguous_key"));
  assert.deepEqual(dispatchSetting(get, [descriptor], () => null), settingsFailure("value_too_large"));
  assert.deepEqual(dispatchSetting(get, [{ ...descriptor, read: () => { throw new Error("private setting value"); } }], () => null),
    settingsFailure("unavailable"));
});
