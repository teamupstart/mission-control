import assert from "node:assert/strict";
import { readFileSync, realpathSync, rmSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { Hono } from "hono";
import { tempDir } from "./temp-root.mjs";

// Copilot's memory routes (Phase 4 of `docs/plans/copilot/`): only Copilot's own session reads and
// records its learner record and reads the person's progress; on a wake turn it may only rewrite
// the pending tip, and `spoken_reply` is refused (C10) while a human turn allows it; the operator's
// own routes refuse every agent.

const home = realpathSync(tempDir("mission-copilot-memory-routes-"));
process.env.MISSION_HOME = home;

const { ensureNativeStateLockAddon } = await import("./helpers/native-state-lock.ts");
ensureNativeStateLockAddon();
const { Registry } = await import("../src/server/registry.ts");
const { registerCopilotMemoryRoutes } = await import("../src/server/copilot/routes.ts");
const { CopilotMemory } = await import("../src/server/copilot/memory.ts");
const { copilotToolGate } = await import("../src/server/copilot/tool-gate.ts");
const { COPILOT_FLAG_ID, ACHIEVEMENTS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { COPILOT_WAKE_CANNOT_ACT } = await import("../src/shared/copilot-show.ts");
const { copilotSettings } = await import("../src/shared/copilot.ts");
const { COPILOT_MISSION_MCP_TOOLS, COPILOT_WAKE_REFUSED_TOOLS } = await import("../src/server/mission-mcp.ts");
const { MISSION_MCP_TOOL_HEADER } = await import("../src/shared/mission-mcp-calls.ts");
const db = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { setUiConfig } = await import("../src/server/ui-config.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");
const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
const { claimResidentWake, humanResidentTurn } = await import("../src/server/residents/loop-store.ts");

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
const app = new Hono();
app.use("*", copilotToolGate(registry));
registerCopilotMemoryRoutes(app, registry, memory);
app.post("/mcp/anything", (c) => c.json({ ok: true }));
const stopCredentials = maintainScoutSessionCredentials(registry);

after(() => {
  stopCredentials();
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const setFlag = (id: string, enabled: boolean) =>
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: id as never, enabled }).ok, true);
beforeEach(() => {
  setFlag(COPILOT_FLAG_ID, true);
  setFlag(ACHIEVEMENTS_FLAG_ID, true);
  setUiConfig({ achievementsEnabled: true });
});

/** A live SDK session on a running task, its run (Copilot's by default), and its MCP headers. */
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
const ordinary = liveCaller("ordinary", null);
const post = (path: string, tool: string, body: unknown, caller = copilot) =>
  app.request(path, { method: "POST", headers: caller.headers(tool), body: JSON.stringify(body) });
const human = () => humanResidentTurn(copilot.runId!);
function wake(): void {
  db.openDb().prepare("DELETE FROM resident_iterations WHERE run_id = ?").run(copilot.runId);
  assert.ok(claimResidentWake(copilot.runId!, "loop", null, Date.now()));
}

test("Copilot's list carries the memory tools, and spoken_reply is refused on a wake", () => {
  for (const tool of ["copilot_get_learner", "copilot_record_learning", "copilot_get_achievements", "spoken_reply"]) {
    assert.ok((COPILOT_MISSION_MCP_TOOLS as readonly string[]).includes(tool), tool);
  }
  assert.ok((COPILOT_WAKE_REFUSED_TOOLS as readonly string[]).includes("spoken_reply"));
  for (const tool of ["copilot_get_learner", "copilot_record_learning", "copilot_get_achievements"]) {
    assert.equal((COPILOT_WAKE_REFUSED_TOOLS as readonly string[]).includes(tool), false, `${tool} works on a wake`);
  }
});

test("spoken_reply: refused on a wake turn, allowed on a human one", async () => {
  wake();
  const refused = await post("/mcp/anything", "spoken_reply", {});
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as { code: string }).code, COPILOT_WAKE_CANNOT_ACT);
  human();
  assert.equal((await post("/mcp/anything", "spoken_reply", {})).status, 200);
  // Another session's spoken_reply is never the gate's business.
  assert.equal((await post("/mcp/anything", "spoken_reply", {}, ordinary)).status, 200);
});

test("on a wake Copilot reads the record but records only pendingTip", async () => {
  wake();
  const read = await post("/mcp/copilot/learning/read", "copilot_get_learner", {});
  assert.equal(read.status, 200);
  assert.equal(((await read.json()) as { teachingLevel: string }).teachingLevel, "beginner");

  const lesson = await post("/mcp/copilot/learning", "copilot_record_learning", { kind: "lesson", state: "taught", topic: "Dispatch" });
  assert.equal(lesson.status, 403);
  assert.equal(((await lesson.json()) as { code: string }).code, COPILOT_WAKE_CANNOT_ACT);
  // pendingTip passes the wake check; with no tip pending it is refused for that reason alone.
  const none = await post("/mcp/copilot/learning", "copilot_record_learning", { kind: "pendingTip", ruleId: "first-dispatch", text: "Try it." });
  assert.equal(none.status, 409);
  memory.evaluate();
  // The fixture's tasks already show a dispatch, so whichever rule fires next is the pending one.
  const pending = memory.view().pendingTip;
  assert.ok(pending, "the engine raised a tip");
  const rewritten = await post("/mcp/copilot/learning", "copilot_record_learning", { kind: "pendingTip", ruleId: pending.ruleId, text: "Try a scout on the flaky test." });
  assert.equal(rewritten.status, 200);
  assert.equal(memory.view().pendingTip?.text, "Try a scout on the flaky test.");
  const tooLong = await post("/mcp/copilot/learning", "copilot_record_learning", { kind: "pendingTip", ruleId: pending.ruleId, text: "x".repeat(281) });
  assert.equal(tooLong.status, 400);

  human();
  assert.equal((await post("/mcp/copilot/learning", "copilot_record_learning", { kind: "lesson", state: "taught", topic: "Dispatch" })).status, 200);
});

test("only Copilot's own session reads its memory or the person's progress", async () => {
  human();
  const progress = await post("/mcp/copilot/progress", "copilot_get_achievements", {});
  assert.equal(progress.status, 200);
  const body = (await progress.json()) as { level: number; levelName: string; unlocks: unknown[] };
  assert.equal(typeof body.level, "number");
  assert.ok(Array.isArray(body.unlocks));

  const shepherd = liveCaller("shepherd", "builtin:agent-shepherd");
  for (const caller of [ordinary, shepherd]) {
    assert.equal((await post("/mcp/copilot/progress", "copilot_get_achievements", {}, caller)).status, 403);
    assert.equal((await post("/mcp/copilot/learning/read", "copilot_get_learner", {}, caller)).status, 403);
    assert.equal((await post("/mcp/copilot/learning", "copilot_record_learning", { kind: "lesson", state: "taught", topic: "X" }, caller)).status, 403);
  }
  const noToken = await app.request("/mcp/copilot/progress", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(noToken.status, 401);
});

test("the person's off switch and the achievements flag each hide their progress from Copilot", async () => {
  human();
  setUiConfig({ achievementsEnabled: false });
  assert.equal((await post("/mcp/copilot/progress", "copilot_get_achievements", {})).status, 404);
  setUiConfig({ achievementsEnabled: true });
  setFlag(ACHIEVEMENTS_FLAG_ID, false);
  assert.equal((await post("/mcp/copilot/progress", "copilot_get_achievements", {})).status, 404);
});

test("the operator's memory routes refuse every agent, and serve the dashboard", async () => {
  for (const [path, body] of [
    ["/api/copilot/learner/forget", { kind: "lesson", id: "dispatch" }],
    ["/api/copilot/tips/first-dispatch", { action: "hide" }],
    ["/api/copilot/feature-use", { feature: "palette-opened" }],
  ] as const) {
    assert.equal((await post(path, "anything", body)).status, 403, `${path} refuses Copilot`);
    assert.equal((await post(path, "anything", body, ordinary)).status, 403, `${path} refuses another agent`);
  }
  assert.equal((await app.request("/api/copilot/learner", { headers: { "x-harness-token": ensureToken() } })).status, 403);

  const dashboard = { "content-type": "application/json" };
  // This test's own lesson to forget, recorded by Copilot on a person's turn.
  human();
  assert.equal((await post("/mcp/copilot/learning", "copilot_record_learning", { kind: "lesson", state: "taught", topic: "Dispatch" })).status, 200);
  const view = await app.request("/api/copilot/learner");
  assert.equal(view.status, 200);
  assert.equal(((await view.json()) as { status: string }).status, "ok");
  assert.equal((await app.request("/api/copilot/feature-use", { method: "POST", headers: dashboard, body: JSON.stringify({ feature: "palette-opened" }) })).status, 204);
  assert.equal((await app.request("/api/copilot/feature-use", { method: "POST", headers: dashboard, body: JSON.stringify({ feature: "task-dispatched" }) })).status, 400, "only dashboard-seen uses are reported");
  assert.equal((await app.request("/api/copilot/learner/forget", { method: "POST", headers: dashboard, body: JSON.stringify({ kind: "lesson", id: "dispatch" }) })).status, 200);
  assert.equal((await app.request("/api/copilot/learner/forget", { method: "POST", headers: dashboard, body: JSON.stringify({ kind: "lesson", id: "dispatch" }) })).status, 404);
});

test("with the copilot flag off every memory route is gone", async () => {
  setFlag(COPILOT_FLAG_ID, false);
  assert.equal((await app.request("/api/copilot/learner")).status, 404);
  assert.equal((await post("/mcp/copilot/learning/read", "copilot_get_learner", {})).status, 404);
});
