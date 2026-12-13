import assert from "node:assert/strict";
import { realpathSync, rmSync } from "node:fs";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Reset state for Copilot (Phase 4, C6): a system resident always has a live run, so its reset
// goes through `restartSystemResident(id, "reset", { resetState: true })` and the memory is told
// it was cleared, where any other resident's reset stays refused while a run is live. Only the
// operator may reset it.

const home = realpathSync(tempDir("mission-copilot-reset-state-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const db = await import("../src/server/db.ts");
const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");
type CopilotSupervisor = import("../src/server/copilot/supervisor.ts").CopilotSupervisor;
type CopilotMemory = import("../src/server/copilot/memory.ts").CopilotMemory;
type ResidentManager = import("../src/server/residents/manager.ts").ResidentManager;

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const registry = new Registry();
registry.upsertTask(mkTask({ id: "task-copilot", kind: "resident", status: "running" }));
seedResidentRun("task-copilot");
const { getResidentProfile } = await import("../src/server/residents/store.ts");
for (const id of ["builtin:copilot", "builtin:agent-shepherd"]) registry.upsertResidentProfile(getResidentProfile(id)!);

function harness(result: { ok: true } | { ok: false; error: string } = { ok: true }, enabled = true, resetSucceeds = false) {
  const restarts: Array<{ id: string; reason: string; options: unknown }> = [];
  const resets: string[] = [];
  let cleared = 0;
  const copilot = {
    restartSystemResident: async (id: string, reason: string, options: unknown) => { restarts.push({ id, reason, options }); return result; },
    status: () => ({ enabled }),
  } as unknown as CopilotSupervisor;
  const residents = {
    resetState: async (id: string) => { resets.push(id); if (!resetSucceeds) throw new Error("A resident's state cannot be reset while it runs"); },
  } as unknown as ResidentManager;
  const copilotMemory = { cleared: () => { cleared += 1; } } as unknown as CopilotMemory;
  const app = buildApp({
    registry,
    reviews: {} as never,
    tasks: {} as never,
    queues: {} as never,
    residents,
    copilot,
    copilotMemory,
  });
  const reset = (id: string, headers: Record<string, string> = {}) => app.request(`/api/residents/profiles/${encodeURIComponent(id)}/state/reset`, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json", ...headers },
    body: JSON.stringify({ confirm: true }),
  });
  return { reset, restarts, resets, cleared: () => cleared };
}

test("Reset state on live Copilot restarts it with its state cleared, and clears the memory's tip", async () => {
  const h = harness();
  const res = await h.reset("builtin:copilot", { origin: "http://127.0.0.1:7317" });
  assert.equal(res.status, 200);
  assert.deepEqual(h.restarts, [{ id: "builtin:copilot", reason: "reset", options: { resetState: true } }]);
  assert.deepEqual(h.resets, [], "the plain reset, refused while a run is live, is not used");
  assert.equal(h.cleared(), 1);
});

test("a refused restart answers 409 with its reason", async () => {
  const h = harness({ ok: false, error: "Copilot is turned off" });
  const res = await h.reset("builtin:copilot");
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "Copilot is turned off" });
});

test("an agent or session caller cannot reset Copilot", async () => {
  const callers: Array<Record<string, string>> = [{ "x-harness-token": "token" }, { "x-mission-operation-actor": "agent" }, { origin: "https://evil.example.com" }];
  for (const headers of callers) {
    const h = harness();
    const res = await h.reset("builtin:copilot", headers);
    assert.equal(res.status, 403, JSON.stringify(headers));
    assert.deepEqual(h.restarts, []);
    assert.equal(h.cleared(), 0);
  }
});

test("any other resident's reset still goes to the plain reset, refused while it runs", async () => {
  const h = harness();
  const res = await h.reset("builtin:agent-shepherd");
  assert.equal(res.status, 409);
  assert.deepEqual(h.resets, ["builtin:agent-shepherd"]);
  assert.deepEqual(h.restarts, []);
  assert.equal(h.cleared(), 0);
});

// Last: these end Copilot's live run.
test("a stopped Copilot (no live run, still on) is reset through the supervisor, which launches it again", async () => {
  db.openDb().prepare("UPDATE resident_runs SET system_live_slot = NULL").run();
  const h = harness();
  const res = await h.reset("builtin:copilot");
  assert.equal(res.status, 200);
  assert.deepEqual(h.restarts, [{ id: "builtin:copilot", reason: "reset", options: { resetState: true } }]);
  assert.deepEqual(h.resets, []);
});

test("with Copilot off and no live run, its reset only clears the state, and the memory hears of it", async () => {
  db.openDb().prepare("UPDATE resident_runs SET system_live_slot = NULL").run();
  const h = harness({ ok: true }, false, true);
  const res = await h.reset("builtin:copilot");
  assert.equal(res.status, 200);
  assert.deepEqual(h.restarts, []);
  assert.deepEqual(h.resets, ["builtin:copilot"]);
  assert.equal(h.cleared(), 1);
});
