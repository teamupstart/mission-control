import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, beforeEach, test } from "node:test";
import { Hono } from "hono";
import {
  COPILOT_ALLOWED_OVERRIDE_ENV_NAMES,
  CopilotDaemonEnvironmentSchema,
} from "../src/shared/copilot-environment.ts";
import { COPILOT_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { COPILOT_WAKE_CANNOT_ACT } from "../src/shared/copilot-show.ts";
import {
  MISSION_MCP_CALLER_HEADER,
  MISSION_MCP_TOOL_HEADER,
} from "../src/shared/mission-mcp-calls.ts";
import { tempDir } from "./temp-root.mjs";

const home = realpathSync(tempDir("mission-copilot-environment-"));
process.env.MISSION_HOME = home;

const { ensureNativeStateLockAddon } = await import("./helpers/native-state-lock.ts");
ensureNativeStateLockAddon();
const { Registry } = await import("../src/server/registry.ts");
const { registerCopilotEnvironmentRoutes } = await import("../src/server/copilot/routes.ts");
const { readCopilotDaemonEnvironment } = await import("../src/server/copilot/environment.ts");
const { copilotToolGate } = await import("../src/server/copilot/tool-gate.ts");
const db = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");
const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
const { claimResidentWake, humanResidentTurn } = await import("../src/server/residents/loop-store.ts");
const { endResidentRun } = await import("../src/server/residents/store.ts");
const { COPILOT_PROFILE_ID } = await import("../src/server/copilot/supervisor.ts");

const registry = new Registry();
const stopCredentials = maintainScoutSessionCredentials(registry);

const fixtureRoot = realpathSync(tempDir("mission-copilot-env-fixtures-"));
const app = new Hono();
app.use("*", copilotToolGate(registry));
registerCopilotEnvironmentRoutes(app, registry);

const directApp = new Hono();
registerCopilotEnvironmentRoutes(directApp, registry);

after(() => {
  stopCredentials();
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
  rmSync(fixtureRoot, { recursive: true, force: true });
});

beforeEach(() => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: COPILOT_FLAG_ID, enabled: true }).ok, true);
});

let copilotRunId = "";
function liveCaller(name: string, profileId: string | null) {
  const session = registry.registerSdkSession({
    id: `sdk:${name}`,
    agent: "claude",
    name,
    cwd: `/wt/${name}`,
    agentSessionId: `agent:${name}`,
  });
  const resident = profileId !== null;
  registry.upsertTask(mkTask({
    id: `task-${name}`,
    sessionId: session.id,
    status: "running",
    worktreePath: session.cwd,
    ...(resident ? { kind: "resident" as const } : {}),
  }));
  let runId: string | null = null;
  if (profileId === COPILOT_PROFILE_ID) {
    if (copilotRunId) {
      db.openDb().prepare("UPDATE resident_runs SET ended_at = ?, system_live_slot = NULL WHERE id = ?").run(Date.now(), copilotRunId);
    }
    copilotRunId = seedResidentRun(`task-${name}`, profileId);
    runId = copilotRunId;
  } else if (profileId) {
    runId = seedResidentRun(`task-${name}`, profileId);
  }
  const credential = readFileSync(
    sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(session.id)}`),
    "utf8",
  ).trim();
  const headers = (tool = "copilot_get_daemon_environment"): Record<string, string> => ({
    "content-type": "application/json",
    "x-harness-token": ensureToken(),
    [MISSION_MCP_CALLER_HEADER]: credential,
    [MISSION_MCP_TOOL_HEADER]: tool,
  });
  return { runId, credential, headers };
}

function makeDeps(overrides: Parameters<typeof readCopilotDaemonEnvironment>[0] = {}) {
  const userHome = join(fixtureRoot, "default-user");
  const defaultState = join(userHome, ".mission-control");
  mkdirSync(defaultState, { recursive: true });
  return {
    stateDir: () => defaultState,
    env: () => ({}),
    homeDir: () => userHome,
    platform: () => "linux",
    arch: () => "x64",
    hostname: () => "devbox-04.corp.internal",
    username: () => "ubuntu",
    runtimeOrigin: () => "standalone" as const,
    serviceVersion: () => "2.8.0",
    listenHost: () => "127.0.0.1",
    listenPort: () => 7317,
    ...overrides,
  };
}

// ---- collector unit tests ------------------------------------------------------------

test("default ~/.mission-control reports configuredBy default and isDefaultLocation true", () => {
  const userHome = join(fixtureRoot, "case-default");
  const state = join(userHome, ".mission-control");
  mkdirSync(state, { recursive: true });
  const result = readCopilotDaemonEnvironment(makeDeps({
    homeDir: () => userHome,
    stateDir: () => state,
    env: () => ({}),
  }));
  assert.deepEqual(result.stateDir, {
    path: state,
    canonicalPath: state,
    configuredBy: "default",
    isDefaultLocation: true,
  });
  assert.deepEqual(result.configOverrides, { active: [] });
  assert.deepEqual(result.visibility, {
    browserHostVisible: false,
    rawEnvironmentExposed: false,
    secretContentsReadable: false,
  });
});

test("legacy unmigrated ~/.fleet-control and ~/.ai-harness report legacy-default and isDefaultLocation true", () => {
  for (const legacyDir of [".fleet-control", ".ai-harness"] as const) {
    const userHome = join(fixtureRoot, `case-${legacyDir.slice(1)}`);
    const state = join(userHome, legacyDir);
    mkdirSync(state, { recursive: true });
    const result = readCopilotDaemonEnvironment(makeDeps({
      homeDir: () => userHome,
      stateDir: () => state,
      env: () => ({}),
    }));
    assert.deepEqual(result.stateDir, {
      path: state,
      canonicalPath: state,
      configuredBy: "legacy-default",
      isDefaultLocation: true,
    });
  }
});

test("custom MISSION_HOME, FLEET_HOME, HARNESS_HOME precedence, empty-string fallthrough, and relative resolution", () => {
  const userHome = join(fixtureRoot, "case-overrides");
  mkdirSync(join(userHome, ".mission-control"), { recursive: true });
  const custom = join(fixtureRoot, "custom-state");
  mkdirSync(custom, { recursive: true });

  const byMission = readCopilotDaemonEnvironment(makeDeps({
    homeDir: () => userHome,
    stateDir: () => custom,
    env: () => ({ MISSION_HOME: custom, FLEET_HOME: "/ignored-fleet", HARNESS_HOME: "/ignored-harness" }),
  }));
  assert.equal(byMission.stateDir.configuredBy, "MISSION_HOME");
  assert.equal(byMission.stateDir.isDefaultLocation, false);
  assert.deepEqual(byMission.configOverrides.active, ["MISSION_HOME", "FLEET_HOME", "HARNESS_HOME"]);

  const byFleet = readCopilotDaemonEnvironment(makeDeps({
    homeDir: () => userHome,
    stateDir: () => custom,
    env: () => ({ FLEET_HOME: custom, HARNESS_HOME: "/ignored-harness" }),
  }));
  assert.equal(byFleet.stateDir.configuredBy, "FLEET_HOME");
  assert.equal(byFleet.stateDir.isDefaultLocation, false);

  const byHarness = readCopilotDaemonEnvironment(makeDeps({
    homeDir: () => userHome,
    stateDir: () => custom,
    env: () => ({ HARNESS_HOME: custom }),
  }));
  assert.equal(byHarness.stateDir.configuredBy, "HARNESS_HOME");
  assert.equal(byHarness.stateDir.isDefaultLocation, false);

  // Empty MISSION_HOME matches envVar("HOME") ?? precedence and falls through to default.
  const emptyMission = readCopilotDaemonEnvironment(makeDeps({
    homeDir: () => userHome,
    stateDir: () => join(userHome, ".mission-control"),
    env: () => ({ MISSION_HOME: "", FLEET_HOME: custom }),
  }));
  assert.equal(emptyMission.stateDir.configuredBy, "default");
  assert.equal(emptyMission.stateDir.isDefaultLocation, true);

  // Relative override resolves to an absolute path and falls back cleanly if uncreated.
  const relativeTarget = "./relative-uncreated-state-dir";
  const resolvedRelative = resolve(relativeTarget);
  const byRelative = readCopilotDaemonEnvironment(makeDeps({
    homeDir: () => userHome,
    stateDir: () => relativeTarget,
    env: () => ({ MISSION_HOME: relativeTarget }),
  }));
  assert.equal(byRelative.stateDir.path, resolvedRelative);
  assert.equal(byRelative.stateDir.canonicalPath, resolvedRelative);
  assert.equal(byRelative.stateDir.configuredBy, "MISSION_HOME");
  assert.equal(byRelative.stateDir.isDefaultLocation, false);
});

test("packaged Electron MISSION_HOME pointing at ~/.mission-control reports isDefaultLocation true", () => {
  const userHome = join(fixtureRoot, "case-packaged");
  const defaultState = join(userHome, ".mission-control");
  mkdirSync(defaultState, { recursive: true });

  const packaged = readCopilotDaemonEnvironment(makeDeps({
    homeDir: () => userHome,
    stateDir: () => defaultState,
    env: () => ({ MISSION_HOME: defaultState }),
    runtimeOrigin: () => "bundled",
  }));
  assert.equal(packaged.daemon.runtimeOrigin, "bundled");
  assert.equal(packaged.stateDir.configuredBy, "MISSION_HOME");
  assert.equal(packaged.stateDir.isDefaultLocation, true);
  assert.deepEqual(packaged.configOverrides.active, ["MISSION_HOME"]);
});

test("symlinked STATE_DIR reports distinct path and canonicalPath", () => {
  const userHome = join(fixtureRoot, "case-symlink");
  const realTarget = join(fixtureRoot, "real-state-target");
  const linkPath = join(fixtureRoot, "linked-state");
  mkdirSync(join(userHome, ".mission-control"), { recursive: true });
  mkdirSync(realTarget, { recursive: true });
  symlinkSync(realTarget, linkPath, "dir");

  const result = readCopilotDaemonEnvironment(makeDeps({
    homeDir: () => userHome,
    stateDir: () => linkPath,
    env: () => ({ MISSION_HOME: linkPath }),
  }));
  assert.equal(result.stateDir.path, linkPath);
  assert.equal(result.stateDir.canonicalPath, realTarget);
  assert.notEqual(result.stateDir.path, result.stateDir.canonicalPath);
  assert.equal(result.stateDir.isDefaultLocation, false);
});

test("host formatting sanitizes hostname and user, supports all runtime origins, and handles missing userInfo", () => {
  for (const origin of ["bundled", "electron-development", "standalone"] as const) {
    const result = readCopilotDaemonEnvironment(makeDeps({
      runtimeOrigin: () => origin,
      listenHost: () => "127.0.0.1",
      listenPort: () => 8317,
      platform: () => "darwin",
      arch: () => "arm64",
    }));
    assert.equal(result.daemon.runtimeOrigin, origin);
    assert.deepEqual(result.daemon.listen, { host: "127.0.0.1", port: 8317 });
    assert.equal(result.host.platform, "darwin");
    assert.equal(result.host.arch, "arm64");
  }

  // Domain suffix stripped, VT sequences and control chars removed.
  const sanitized = readCopilotDaemonEnvironment(makeDeps({
    hostname: () => "  \u001b[31mdevbox-04\u0007\u0000.corp.example.com  ",
    username: () => " \u001b[32mubuntu\u001f\u007f ",
  }));
  assert.equal(sanitized.host.hostname, "devbox-04");
  assert.equal(sanitized.host.user, "ubuntu");

  // Long labels cap at 64 chars.
  const longHost = readCopilotDaemonEnvironment(makeDeps({
    hostname: () => `${"a".repeat(80)}.corp.internal`,
    username: () => "u".repeat(80),
  }));
  assert.equal(longHost.host.hostname, "a".repeat(64));
  assert.equal(longHost.host.user, "u".repeat(64));

  // Dots-only, leading-dot, control-only, or throwing hostname/user return null.
  for (const badHost of ["...", ".corp.internal", "\u0007\u001b[0m   ", ""]) {
    const res = readCopilotDaemonEnvironment(makeDeps({ hostname: () => badHost }));
    assert.equal(res.host.hostname, null, JSON.stringify(badHost));
  }
  const throwing = readCopilotDaemonEnvironment(makeDeps({
    hostname: () => { throw new Error("hostname unavailable"); },
    username: () => { throw new Error("no /etc/passwd entry"); },
  }));
  assert.equal(throwing.host.hostname, null);
  assert.equal(throwing.host.user, null);
});

test("configOverrides.active returns allowlisted names in deterministic order without raw values", () => {
  const env: Record<string, string> = {
    PI_SKILLS_DIR: "/secret-pi-skills-value",
    MISSION_DROID_BIN: "/opt/custom/droid-binary-value",
    MISSION_HOME: "/srv/mission-home-value",
    MISSION_PORT: "7317",
    MISSION_GH_BIN: "   ",
    CLAUDE_SKILLS_DIR: "",
    UNLISTED_PATH_OVERRIDE: "/should-not-appear",
    PATH: "/usr/bin:/bin",
  };
  const result = readCopilotDaemonEnvironment(makeDeps({ env: () => env }));
  assert.deepEqual(result.configOverrides.active, [
    "MISSION_HOME",
    "MISSION_PORT",
    "MISSION_DROID_BIN",
    "PI_SKILLS_DIR",
  ]);
  const serialized = JSON.stringify(result);
  for (const forbidden of [
    "/secret-pi-skills-value",
    "/opt/custom/droid-binary-value",
    "UNLISTED_PATH_OVERRIDE",
    "/should-not-appear",
    "/usr/bin:/bin",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `must not expose ${forbidden}`);
  }

  // Every allowlisted variable is recognized in exact declaration order when populated.
  const allEnv = Object.fromEntries(COPILOT_ALLOWED_OVERRIDE_ENV_NAMES.map((name) => [name, `/val/${name}`]));
  const allResult = readCopilotDaemonEnvironment(makeDeps({ env: () => allEnv }));
  assert.deepEqual(allResult.configOverrides.active, [...COPILOT_ALLOWED_OVERRIDE_ENV_NAMES]);
});

test("canary secret non-leakage: no env secrets or secret file contents ever appear in the response", () => {
  const secretState = join(fixtureRoot, "secret-canary-state");
  mkdirSync(secretState, { recursive: true });
  const canaries = {
    FACTORY_API_KEY: "CANARY_FACTORY_KEY_9f3c7a21",
    OPENAI_API_KEY: "CANARY_OPENAI_KEY_4b8e1d02",
    ANTHROPIC_API_KEY: "CANARY_ANTHROPIC_KEY_7c2a9f03",
    GH_TOKEN: "CANARY_GH_TOKEN_5e1d6b04",
    GITHUB_TOKEN: "CANARY_GITHUB_TOKEN_8a4f2c05",
    JIRA_API_TOKEN: "CANARY_JIRA_TOKEN_2d7b9e06",
    MISSION_API_TOKEN: "CANARY_MISSION_TOKEN_6f3a1c07",
    MISSION_SCOUT_SESSION_LOCATOR: "CANARY_SCOUT_LOCATOR_1e5c8d08",
    CUSTOM_SECRET: "CANARY_CUSTOM_SECRET_3b9f4a09",
    FILE_FACTORY_KEY: "CANARY_FILE_FACTORY_KEY_0a7e3c10",
    FILE_DAEMON_TOKEN: "CANARY_FILE_DAEMON_TOKEN_4c1d8b11",
  };
  writeFileSync(join(secretState, "FACTORY_API_KEY"), `${canaries.FILE_FACTORY_KEY}\n`, { mode: 0o600 });
  writeFileSync(join(secretState, "token"), `${canaries.FILE_DAEMON_TOKEN}\n`, { mode: 0o600 });

  const result = readCopilotDaemonEnvironment(makeDeps({
    stateDir: () => secretState,
    env: () => ({
      MISSION_HOME: secretState,
      FACTORY_API_KEY: canaries.FACTORY_API_KEY,
      OPENAI_API_KEY: canaries.OPENAI_API_KEY,
      ANTHROPIC_API_KEY: canaries.ANTHROPIC_API_KEY,
      GH_TOKEN: canaries.GH_TOKEN,
      GITHUB_TOKEN: canaries.GITHUB_TOKEN,
      JIRA_API_TOKEN: canaries.JIRA_API_TOKEN,
      MISSION_API_TOKEN: canaries.MISSION_API_TOKEN,
      MISSION_SCOUT_SESSION_LOCATOR: canaries.MISSION_SCOUT_SESSION_LOCATOR,
      CUSTOM_SECRET: canaries.CUSTOM_SECRET,
    }),
  }));

  const serialized = JSON.stringify(result);
  for (const [label, value] of Object.entries(canaries)) {
    assert.equal(serialized.includes(value), false, `secret canary ${label} leaked`);
  }
  for (const secretVarName of [
    "FACTORY_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "JIRA_API_TOKEN",
    "MISSION_API_TOKEN",
    "MISSION_SCOUT_SESSION_LOCATOR",
    "CUSTOM_SECRET",
  ]) {
    assert.equal(serialized.includes(secretVarName), false, `secret env var name ${secretVarName} leaked`);
  }
});

// ---- route and authorization matrix tests --------------------------------------------

test("POST /mcp/copilot/environment enforces token, Copilot-only caller, flag, strict body, and non-wake gates", async (t) => {
  const copilot = liveCaller("env-copilot", COPILOT_PROFILE_ID);
  const ordinary = liveCaller("env-ordinary", null);
  const sidekick = liveCaller("env-sidekick", "builtin:sidekick");
  const shepherd = liveCaller("env-shepherd", "builtin:agent-shepherd");
  const inspector = liveCaller("env-inspector", "builtin:bug-fix-inspector");
  humanResidentTurn(copilot.runId!);

  // 401 without daemon token
  const noToken = await app.request("/mcp/copilot/environment", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(noToken.status, 401);

  // 403 with machine token only
  const tokenOnly = await app.request("/mcp/copilot/environment", {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": ensureToken() },
    body: "{}",
  });
  assert.equal(tokenOnly.status, 403);

  // 403 with forged caller credential
  const forged = await app.request("/mcp/copilot/environment", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-harness-token": ensureToken(),
      [MISSION_MCP_CALLER_HEADER]: "forged-credential-value",
      [MISSION_MCP_TOOL_HEADER]: "copilot_get_daemon_environment",
    },
    body: "{}",
  });
  assert.equal(forged.status, 403);

  // 403 for ordinary session and every non-system built-in resident
  for (const [label, caller] of [
    ["ordinary", ordinary],
    ["sidekick", sidekick],
    ["shepherd", shepherd],
    ["bug-fix-inspector", inspector],
  ] as const) {
    const res = await app.request("/mcp/copilot/environment", {
      method: "POST",
      headers: caller.headers(),
      body: "{}",
    });
    assert.equal(res.status, 403, `${label} must be refused`);
  }

  // 200 on Copilot human turn with valid strict schema payload
  const ok = await app.request("/mcp/copilot/environment", {
    method: "POST",
    headers: copilot.headers(),
    body: "{}",
  });
  assert.equal(ok.status, 200);
  const parsed = CopilotDaemonEnvironmentSchema.parse(await ok.json());
  assert.equal(parsed.stateDir.path, home);
  assert.equal(parsed.visibility.browserHostVisible, false);
  assert.equal(parsed.visibility.rawEnvironmentExposed, false);
  assert.equal(parsed.visibility.secretContentsReadable, false);

  // 400 on unexpected request body keys
  const extraKey = await app.request("/mcp/copilot/environment", {
    method: "POST",
    headers: copilot.headers(),
    body: JSON.stringify({ extra: true }),
  });
  assert.equal(extraKey.status, 400);

  // 404 when the copilot feature flag is off
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: COPILOT_FLAG_ID, enabled: false }).ok, true);
  const flagOff = await app.request("/mcp/copilot/environment", {
    method: "POST",
    headers: copilot.headers(),
    body: "{}",
  });
  assert.equal(flagOff.status, 404);
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: COPILOT_FLAG_ID, enabled: true }).ok, true);

  // 403 copilot_wake_cannot_act on a wake turn (both gated and direct route)
  db.openDb().prepare("DELETE FROM resident_iterations WHERE run_id = ?").run(copilot.runId);
  assert.ok(claimResidentWake(copilot.runId!, "loop", null, Date.now()));
  for (const [label, target] of [["gated", app], ["direct", directApp]] as const) {
    const wakeRes = await target.request("/mcp/copilot/environment", {
      method: "POST",
      headers: copilot.headers(),
      body: "{}",
    });
    assert.equal(wakeRes.status, 403, `${label} wake turn must be refused`);
    assert.equal(((await wakeRes.json()) as { code: string }).code, COPILOT_WAKE_CANNOT_ACT, label);
  }

  // 403 copilot_wake_cannot_act if the turn becomes a wake while the body is being read
  humanResidentTurn(copilot.runId!);
  const wakeMidRead = new Request("http://127.0.0.1:7317/mcp/copilot/environment", {
    method: "POST",
    headers: copilot.headers(),
    body: "{}",
  });
  const readWakeText = wakeMidRead.text.bind(wakeMidRead);
  const wakeSpy = t.mock.method(wakeMidRead, "text", () => {
    db.openDb().prepare("DELETE FROM resident_iterations WHERE run_id = ?").run(copilot.runId);
    assert.ok(claimResidentWake(copilot.runId!, "loop", null, Date.now()));
    return readWakeText();
  });
  const midWakeRes = await directApp.request(wakeMidRead);
  assert.equal(wakeSpy.mock.callCount(), 1);
  assert.equal(midWakeRes.status, 403);
  assert.equal(((await midWakeRes.json()) as { code: string }).code, COPILOT_WAKE_CANNOT_ACT);

  // 403 if Copilot's run ends while the body is being read
  humanResidentTurn(copilot.runId!);
  const endedMidRead = new Request("http://127.0.0.1:7317/mcp/copilot/environment", {
    method: "POST",
    headers: copilot.headers(),
    body: "{}",
  });
  const readEndedText = endedMidRead.text.bind(endedMidRead);
  const endedSpy = t.mock.method(endedMidRead, "text", () => {
    assert.equal(endResidentRun(copilot.runId!, Date.now()), true);
    return readEndedText();
  });
  const midEndRes = await directApp.request(endedMidRead);
  assert.equal(endedSpy.mock.callCount(), 1);
  assert.equal(midEndRes.status, 403);
});
