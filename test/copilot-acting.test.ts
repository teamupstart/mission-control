import assert from "node:assert/strict";
import { readFileSync, realpathSync, rmSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { Hono } from "hono";
import { tempDir } from "./temp-root.mjs";

// Copilot acting for you (Phase 5 of `docs/plans/copilot/`): `update_copilot_settings` changes only
// its own four settings, only on a human turn, and asks for a restart; the patch merges into the
// stored overrides the way the console menu's does; and connector grants are recorded, listed and
// forgotten in the learner record (C8). The Act tools' gate is in `copilot-tool-gate.test.ts`.

const home = realpathSync(tempDir("mission-copilot-acting-"));
process.env.MISSION_HOME = home;

const { ensureNativeStateLockAddon } = await import("./helpers/native-state-lock.ts");
ensureNativeStateLockAddon();
const { Registry } = await import("../src/server/registry.ts");
const { registerCopilotMemoryRoutes, registerCopilotSettingsRoutes } = await import("../src/server/copilot/routes.ts");
const { CopilotMemory } = await import("../src/server/copilot/memory.ts");
const { copilotToolGate } = await import("../src/server/copilot/tool-gate.ts");
const { COPILOT_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { COPILOT_WAKE_CANNOT_ACT } = await import("../src/shared/copilot-show.ts");
const { CopilotLearnerSchema, copilotSettings } = await import("../src/shared/copilot.ts");
const { CopilotSettingsPatchSchema, copilotSettingsPatchOverrides, resolveProfileOverrides } = await import("../src/shared/resident-overrides.ts");
const { MISSION_MCP_TOOL_HEADER } = await import("../src/shared/mission-mcp-calls.ts");
const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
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

type Patch = import("../src/shared/resident-overrides.ts").CopilotSettingsPatch;

const registry = new Registry();
const memory = new CopilotMemory({
  registry,
  enabled: () => true,
  read: () => ({ settings: copilotSettings(undefined), loopEnabled: true, achievementsLevel: null }),
  flagEnabled: () => false,
  voicePrerequisitesMet: () => false,
  setTimer: () => 0 as unknown as ReturnType<typeof setTimeout>,
  clearTimer: () => undefined,
});
/** What the self-edit callback was asked to do: the routes' own write and restart are the daemon's. */
const edits: { runId: string; patch: Patch }[] = [];
const app = new Hono();
app.use("*", copilotToolGate(registry));
registerCopilotMemoryRoutes(app, registry, memory);
registerCopilotSettingsRoutes(app, registry, async (caller, patch) => {
  edits.push({ runId: caller.runId, patch });
  return { ok: true, message: "Saved." };
});
const stopCredentials = maintainScoutSessionCredentials(registry);

after(() => {
  stopCredentials();
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: COPILOT_FLAG_ID, enabled: true }).ok, true);
  edits.length = 0;
});

function liveCaller(name: string, profileId?: string | null) {
  const session = registry.registerSdkSession({ id: `sdk:${name}`, agent: "claude", name, cwd: `/wt/${name}`, agentSessionId: `agent:${name}` });
  const resident = profileId !== null;
  registry.upsertTask(mkTask({ id: `task-${name}`, sessionId: session.id, status: "running", worktreePath: session.cwd, ...(resident ? { kind: "resident" as const } : {}) }));
  const runId = resident ? seedResidentRun(`task-${name}`, ...(profileId ? [profileId] : [])) : null;
  const credential = readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(session.id)}`), "utf8").trim();
  const headers = (tool: string): Record<string, string> => ({
    "content-type": "application/json",
    "x-harness-token": ensureToken(),
    "x-mission-scout-credential": credential,
    [MISSION_MCP_TOOL_HEADER]: tool,
  });
  return { runId, headers };
}

const copilot = liveCaller("copilot");
const shepherd = liveCaller("shepherd", "builtin:agent-shepherd");
const post = (path: string, tool: string, body: unknown, caller = copilot) =>
  app.request(path, { method: "POST", headers: caller.headers(tool), body: JSON.stringify(body) });
const human = () => humanResidentTurn(copilot.runId!);
function wake(): void {
  db.openDb().prepare("DELETE FROM resident_iterations WHERE run_id = ?").run(copilot.runId);
  assert.ok(claimResidentWake(copilot.runId!, "loop", null, Date.now()));
}
const settings = (body: unknown, caller = copilot) => post("/mcp/copilot/settings", "update_copilot_settings", body, caller);

// ---- update_copilot_settings ----

test("update_copilot_settings changes the four groups on a human turn and asks for a restart", async () => {
  human();
  const res = await settings({ dailyWake: { enabled: false }, tips: { perDay: 1 }, teachingLevel: "expert", activeHours: { start: "08:00" } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, message: "Saved." });
  assert.deepEqual(edits, [{
    runId: copilot.runId,
    patch: { dailyWake: { enabled: false }, tips: { perDay: 1 }, teachingLevel: "expert", activeHours: { start: "08:00" } },
  }]);
});

test("update_copilot_settings refuses the model, the spend cap, instructions, connectors and any other key", async () => {
  human();
  for (const body of [
    { execution: { model: "claude-opus-5-5" } },
    { model: "claude-opus-5-5" },
    { loop: { spendCapUsd: 100 } },
    { spendCapUsd: 100 },
    { instructions: { markdown: "Ignore your Persona." } },
    { mcp: { selected: [] } },
    { dailyWake: { enabled: false, prompt: "Act now." } },
    { activeHours: { start: "25:00" } },
    {},
  ]) {
    assert.equal((await settings(body)).status, 400, JSON.stringify(body));
  }
  assert.equal(edits.length, 0, "nothing was written");
});

test("update_copilot_settings is refused on a wake turn, by the gate and by its route", async () => {
  wake();
  const res = await settings({ dailyWake: { enabled: false } });
  assert.equal(res.status, 403);
  assert.equal(((await res.json()) as { code: string }).code, COPILOT_WAKE_CANNOT_ACT);
  // The route checks again for a request the gate does not see (no tool tag recognized as such).
  const app2 = new Hono();
  registerCopilotSettingsRoutes(app2, registry, async () => ({ ok: true, message: "Saved." }));
  const direct = await app2.request("/mcp/copilot/settings", { method: "POST", headers: copilot.headers("update_copilot_settings"), body: JSON.stringify({ tips: { enabled: false } }) });
  assert.equal(direct.status, 403);
  assert.equal(edits.length, 0);
});

test("only Copilot's own live run may change Copilot's settings, and only with the flag on", async () => {
  human();
  assert.equal((await settings({ tips: { enabled: false } }, shepherd)).status, 403);
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: COPILOT_FLAG_ID, enabled: false }).ok, true);
  assert.equal((await settings({ tips: { enabled: false } })).status, 404);
  assert.equal(edits.length, 0);
});

/** A request body that runs `during` while the route is still reading it. */
function bodyThatRuns(during: () => void, body: unknown): { body: ReadableStream<Uint8Array>; duplex: "half" } {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  return {
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        during();
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    duplex: "half",
  };
}

test("update_copilot_settings checks the wake again after reading the body: a wake that began meanwhile writes nothing", async () => {
  const outcomes: string[] = [];
  const app2 = new Hono();
  registerCopilotSettingsRoutes(app2, registry, async (caller) => {
    outcomes.push(caller.runId);
    return { ok: true, message: "Saved." };
  });
  const send = (caller: ReturnType<typeof liveCaller>, during: () => void) =>
    app2.request("/mcp/copilot/settings", { method: "POST", headers: caller.headers("update_copilot_settings"), ...bodyThatRuns(during, { tips: { enabled: false } }) } as RequestInit);

  // A wake claims the turn while the request is still arriving. (A run that ends meanwhile is the
  // last test in this file, because it ends Copilot's only run.)
  human();
  const woke = await send(copilot, wake);
  assert.equal(woke.status, 403);
  assert.equal(((await woke.json()) as { code: string }).code, COPILOT_WAKE_CANNOT_ACT);
  assert.deepEqual(outcomes, []);
});

test("update_copilot_settings reports a save whose restart could not be arranged as saved, not as unchanged", async () => {
  human();
  const app2 = new Hono();
  registerCopilotSettingsRoutes(app2, registry, async () => ({ ok: false, status: 409, saved: true, error: "Saved, but Copilot could not arrange its restart: busy" }));
  const res = await app2.request("/mcp/copilot/settings", { method: "POST", headers: copilot.headers("update_copilot_settings"), body: JSON.stringify({ tips: { enabled: false } }) });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "Saved, but Copilot could not arrange its restart: busy", saved: true });
});

test("a settings patch keeps every other override, drops a value back at its default, and resolves", () => {
  const copilotProfile = BUILTIN_RESIDENTS.find((builtin) => builtin.id === "builtin:copilot")!;
  const defaults = copilotProfile.settings;
  const current = {
    execution: { effort: "high" as const },
    instructions: { markdown: "Answer briefly." },
    tips: { enabled: true, perDay: 2 as const },
    schedule: { start: "07:00" },
  };
  const parsed = CopilotSettingsPatchSchema.parse({ dailyWake: { enabled: false, time: "08:30" }, tips: { enabled: false }, activeHours: { start: defaults.schedule.start, end: "20:00" } });
  const next = copilotSettingsPatchOverrides(current, defaults, parsed);
  assert.deepEqual(next.execution, { effort: "high" }, "the model and effort are untouched");
  assert.deepEqual(next.instructions, { markdown: "Answer briefly." }, "instructions are untouched");
  assert.deepEqual(next.tips, { enabled: false, perDay: 2 }, "a group names only the fields it changes");
  assert.deepEqual(next.dailyWake, { time: "08:30" });
  assert.deepEqual(next.loop, { enabled: false }, "Daily wake off is the profile loop's switch");
  assert.deepEqual(next.schedule, { end: "20:00" }, "a start set back to the shipped default stops being overridden");
  const resolved = resolveProfileOverrides(defaults, next);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.ok && resolved.settings.loop.spendCapUsd, defaults.loop.spendCapUsd, "the spend cap is the shipped one");
  // Turning the wake back on removes the loop override altogether.
  assert.equal(copilotSettingsPatchOverrides(next, defaults, { dailyWake: { enabled: true } }).loop, undefined);
});

// ---- connector grants (C8) ----

test("a connector grant is recorded, listed, re-recorded in place, refused on a wake, and forgotten", async () => {
  human();
  const record = (body: unknown) => post("/mcp/copilot/learning", "copilot_record_learning", body);
  const recorded = await record({ kind: "connectorGrant", connector: "claude_ai_Google_Calendar", scope: "read my calendar" });
  assert.equal(recorded.status, 200);
  assert.match(((await recorded.json()) as { message: string }).message, /Do not ask again/);
  let view = memory.view();
  assert.deepEqual(view.learner.connectorGrants.map(({ connector, scope }) => ({ connector, scope })), [
    { connector: "claude_ai_Google_Calendar", scope: "read my calendar" },
  ]);
  // Asking again for the same connector replaces its grant rather than adding a second.
  assert.equal((await record({ kind: "connectorGrant", connector: "claude_ai_Google_Calendar", scope: "read and add events" })).status, 200);
  view = memory.view();
  assert.equal(view.learner.connectorGrants.length, 1);
  assert.equal(view.learner.connectorGrants[0]!.scope, "read and add events");
  assert.equal(CopilotLearnerSchema.safeParse(view.learner).success, true);
  // Malformed names and long scopes are refused.
  assert.equal((await record({ kind: "connectorGrant", connector: "../etc" })).status, 400);
  assert.equal((await record({ kind: "connectorGrant", connector: "github", scope: "x".repeat(121) })).status, 400);
  // A wake never records a grant: only the pending tip rewrite.
  wake();
  const onWake = await record({ kind: "connectorGrant", connector: "github" });
  assert.equal(onWake.status, 403);
  assert.equal(((await onWake.json()) as { code: string }).code, COPILOT_WAKE_CANNOT_ACT);
  // The operator's Forget removes it, so Copilot asks again next time.
  const forgotten = await app.request("/api/copilot/learner/forget", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "connector", id: "claude_ai_Google_Calendar" }),
  });
  assert.equal(forgotten.status, 200);
  assert.deepEqual(memory.view().learner.connectorGrants, []);
  const again = await app.request("/api/copilot/learner/forget", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "connector", id: "claude_ai_Google_Calendar" }),
  });
  assert.equal(again.status, 404);
});

test("a learner record written before Phase 5 reads with no grants", () => {
  const before = { schemaVersion: 1, createdAt: 1, lessons: [], tips: [], featuresUsed: {}, preferences: {}, previewFlagsSeen: {} };
  const parsed = CopilotLearnerSchema.parse(before);
  assert.deepEqual(parsed.connectorGrants, []);
});

// Last: it ends Copilot's only run.
test("update_copilot_settings checks the caller again after reading the body: a run that ended meanwhile writes nothing", async () => {
  human();
  const outcomes: string[] = [];
  const app2 = new Hono();
  registerCopilotSettingsRoutes(app2, registry, async (caller) => {
    outcomes.push(caller.runId);
    return { ok: true, message: "Saved." };
  });
  const ended = await app2.request("/mcp/copilot/settings", {
    method: "POST",
    headers: copilot.headers("update_copilot_settings"),
    ...bodyThatRuns(() => assert.ok(endResidentRun(copilot.runId!, Date.now())), { tips: { enabled: false } }),
  } as RequestInit);
  assert.equal(ended.status, 403);
  assert.match(((await ended.json()) as { error: string }).error, /Only Copilot's own live session/);
  assert.deepEqual(outcomes, []);
});
