// The `skills` step of `mctl setup` and doctor's `retro-skill` check: both go through the daemon's skills
// routes, the ones the dashboard toggle uses. The daemon is an in-memory fetch holding the same merge rule
// the real route applies (`enabled` replaces, `skills` merges per id). No model tokens.
import assert from "node:assert/strict";
import test from "node:test";
import { resolveDeps } from "../src/cli/setup-steps/context.ts";
import { runChecks } from "../src/cli/setup-steps/checks.ts";
import { runSetup } from "../src/cli/setup-steps/run.ts";
import * as skillsStep from "../src/cli/setup-steps/skills.ts";
import { tempDir } from "./temp-root.mjs";

const TOKEN = "retro-skill-test-token";

function fakeDaemon(initial: { enabled: boolean; rows: Record<string, boolean> }, options: { status?: number; omitRetro?: boolean } = {}) {
  const state = { enabled: initial.enabled, rows: { ...initial.rows } };
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const view = () => ({
    enabled: state.enabled,
    skills: Object.entries(state.rows).filter(([id]) => !(options.omitRetro && id === "retro")).map(([id, enabled]) => ({ id, enabled })),
  });
  const fetchFake = async (url: string, init: { method?: string; body?: string } = {}) => {
    const path = new URL(url).pathname;
    const method = init.method ?? "GET";
    calls.push({ method, path, body: init.body ? JSON.parse(init.body) : undefined });
    if (options.status) return { ok: false, status: options.status, json: async () => ({ error: "refused" }) };
    if (method === "PUT" && path === "/api/skills/config") {
      const patch = JSON.parse(init.body ?? "{}") as { enabled?: boolean; skills?: Record<string, boolean> };
      if (typeof patch.enabled === "boolean") state.enabled = patch.enabled;
      Object.assign(state.rows, patch.skills);
    } else if (!(method === "GET" && path === "/api/skills")) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => view() };
  };
  return { state, calls, fetch: fetchFake };
}

function depsFor(daemon: ReturnType<typeof fakeDaemon>) {
  const home = tempDir("mission-retro-skill-");
  return resolveDeps({ fetch: daemon.fetch, env: { MISSION_API_TOKEN: TOKEN, MISSION_PORT: "4999" }, stateDir: home, home });
}

test("setup turns on Skills and the retro skill and names the other skills Skills switched on with it", async () => {
  const daemon = fakeDaemon({ enabled: false, rows: { retro: false, grill: true, mockups: true, html: false } });
  const result = await skillsStep.run({ live: false, deps: depsFor(daemon) });
  assert.equal(result.status, "ok");
  assert.match(result.message, /turned on Skills and the retro skill/);
  assert.match(result.message, /delivers grill, mockups too, which were already marked on/);
  assert.doesNotMatch(result.message, /html/);
  assert.equal(daemon.state.enabled, true);
  assert.equal(daemon.state.rows.retro, true);
  // Only the retro row is written; every other skill keeps its own setting.
  const put = daemon.calls.find((call) => call.method === "PUT")!;
  assert.deepEqual(put.body, { enabled: true, skills: { retro: true } });
  assert.deepEqual({ grill: daemon.state.rows.grill, mockups: daemon.state.rows.mockups, html: daemon.state.rows.html }, { grill: true, mockups: true, html: false });
});

test("a second run changes nothing and says the skill is already on", async () => {
  const daemon = fakeDaemon({ enabled: false, rows: { retro: false, grill: true } });
  const deps = depsFor(daemon);
  await skillsStep.run({ live: false, deps });
  daemon.calls.length = 0;
  const again = await skillsStep.run({ live: false, deps });
  assert.equal(again.status, "ok");
  assert.match(again.message, /already on/);
  assert.deepEqual(daemon.calls.map((call) => call.method), ["GET"]);
});

test("with Skills already on, only the retro row is written and no other skill is named", async () => {
  const daemon = fakeDaemon({ enabled: true, rows: { retro: false, grill: true } });
  const result = await skillsStep.run({ live: false, deps: depsFor(daemon) });
  assert.equal(result.status, "ok");
  assert.doesNotMatch(result.message, /master switch now delivers/);
  assert.deepEqual(daemon.calls.find((call) => call.method === "PUT")!.body, { skills: { retro: true } });
});

test("the step fails when the daemon refuses or the catalog has no retro skill", async () => {
  const refused = await skillsStep.run({ live: false, deps: depsFor(fakeDaemon({ enabled: false, rows: { retro: false } }, { status: 500 })) });
  assert.equal(refused.status, "failed");
  const missing = fakeDaemon({ enabled: false, rows: { retro: false } }, { omitRetro: true });
  const noRetro = await skillsStep.run({ live: false, deps: depsFor(missing) });
  assert.equal(noRetro.status, "failed");
  assert.deepEqual(missing.calls.map((call) => call.method), ["GET"]);
});

test("setup --off leaves Skills and the retro skill as they were", async () => {
  const daemon = fakeDaemon({ enabled: true, rows: { retro: true } });
  const deps = depsFor(daemon);
  const result = await runSetup({ live: false, off: true, deps }, undefined, [skillsStep]);
  assert.deepEqual(result.lines, []);
  assert.deepEqual(daemon.calls, []);
  assert.equal(daemon.state.enabled, true);
  assert.equal(daemon.state.rows.retro, true);
});

test("doctor fails the retro-skill check while the skill is off, names mctl setup, writes nothing, and passes once setup ran", async () => {
  for (const initial of [{ enabled: false, rows: { retro: true } }, { enabled: true, rows: { retro: false } }]) {
    const daemon = fakeDaemon(initial);
    const deps = depsFor(daemon);
    const off = await skillsStep.checkRetroSkill(deps);
    assert.equal(off.status, "fail");
    assert.match(off.fix ?? "", /mctl setup/);
    assert.deepEqual(daemon.calls.map((call) => call.method), ["GET"]);
    assert.equal(daemon.state.enabled, initial.enabled);
    await skillsStep.run({ live: false, deps });
    assert.equal((await skillsStep.checkRetroSkill(deps)).status, "ok");
  }
});

test("the retro-skill check is in doctor's list, and fails rather than throws when the daemon does not answer", async () => {
  const daemon = fakeDaemon({ enabled: true, rows: { retro: true } });
  const deps = depsFor(daemon);
  const down = { ...deps, fetch: async () => { throw new Error("connection refused"); } };
  const check = await skillsStep.checkRetroSkill(down);
  assert.equal(check.status, "fail");
  assert.match(check.message, /^cannot be checked/);
  const names = (await runChecks({ ...deps, env: { ...deps.env, MISSION_MOD_PLUGIN_DIR: "/nonexistent" }, devPluginDir: "/nonexistent" })).map((c) => c.name);
  assert.ok(names.includes("retro-skill"));
});

test("doctor tells a skills endpoint error from a daemon that does not answer, and does not send the operator to the daemon check", async () => {
  const daemon = fakeDaemon({ enabled: true, rows: { retro: true } }, { status: 500 });
  const check = await skillsStep.checkRetroSkill(depsFor(daemon));
  assert.equal(check.status, "fail");
  assert.match(check.message, /answered the skills list with an error/);
  assert.doesNotMatch(check.fix ?? "", /daemon check/);
  assert.match(check.fix ?? "", /Restart Mission Control/);
});
