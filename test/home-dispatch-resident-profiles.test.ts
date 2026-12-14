// The two daemon routes behind `mctl resident create`: the defaults a new profile takes, and the
// dashboard's own create, called in process, so a profile made from the terminal passes the same
// validation and takes the same defaults as one saved in the dashboard.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import type { Persona } from "../src/shared/workflow.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { tempDir } from "./temp-root.mjs";

ensureNativeStateLockAddon();

const home = tempDir("mission-home-dispatch-resident-profiles-");
process.env.MISSION_HOME = home;

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { RESIDENT_LAUNCH_TASK_CREATE, TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ResidentManager } = await import("../src/server/residents/manager.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { ResidentProfileCreatedSchema, ResidentProfileDefaultsAnswerSchema } = await import("../src/shared/home-dispatch-resident-profiles.ts");
const { ResidentProfileDefaultsSchema, residentNewProfileDefaults } = await import("../src/shared/residents.ts");

type ReviewManager = import("../src/server/reviews.ts").ReviewManager;
type QueueManager = import("../src/server/queue.ts").QueueManager;

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const PERSONA: Persona = {
  id: "builtin:code-reviewer", name: "Code Reviewer", normalizedName: "code reviewer", description: "", guidanceMarkdown: "Review code.",
  runner: null, model: null, effort: null, revision: 1, archivedAt: null, createdAt: 0, updatedAt: 0, provenance: null, builtin: true,
};

const registry = new Registry();
const tasks = new TaskManager(registry);
const residents = new ResidentManager({
  registry,
  createTask: (input, internal) => tasks.create(input, internal, RESIDENT_LAUNCH_TASK_CREATE),
  persona: (id) => (id === PERSONA.id ? PERSONA : null),
  resolveRepoRoot: async (path) => ({ ok: false as const, error: `not a git repository: ${path}` }),
});
const app = buildApp({ registry, reviews: {} as ReviewManager, tasks, queues: {} as QueueManager, residents });
const loopback = { host: "127.0.0.1:7317", "content-type": "application/json" };
const authed = { ...loopback, "x-harness-token": ensureToken() };

function setFlag(enabled: boolean) {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled }).ok, true);
}

beforeEach(() => {
  setFlag(true);
  openDb().exec("DELETE FROM resident_runs; DELETE FROM resident_profile_revisions; DELETE FROM resident_profiles;");
  for (const profile of registry.listResidentProfiles()) registry.removeResidentProfile(profile.id);
});

const create = (settings: unknown, headers: Record<string, string> = authed) =>
  app.request("/dispatch/residents/profiles", { method: "POST", headers, body: JSON.stringify({ settings }) });

test("GET /dispatch/residents/profile-defaults answers the new-profile defaults in the shared schema", async () => {
  const res = await app.request("/dispatch/residents/profile-defaults", { headers: authed });
  assert.equal(res.status, 200);
  const body = ResidentProfileDefaultsAnswerSchema.parse(await res.json());
  assert.deepEqual(body.defaults, residentNewProfileDefaults());
  assert.equal(body.defaults.loop.spendCapUsd, 20);
  assert.equal(body.defaults.loop.enabled, false);
});

test("POST /dispatch/residents/profiles creates with the dashboard's defaults for every field left out", async () => {
  const res = await create({ identity: { name: "Doc Gardener" }, persona: { personaId: PERSONA.id } });
  assert.equal(res.status, 201);
  const { profile } = ResidentProfileCreatedSchema.parse(await res.json());
  assert.equal(profile.name, "Doc Gardener");
  assert.equal(profile.revision, 1);
  assert.deepEqual(ResidentProfileDefaultsSchema.parse(profile.settings), residentNewProfileDefaults());
  assert.equal(registry.listResidentProfiles().some((p) => p.id === profile.id), true, "the dashboard's list holds it");
});

test("a set field is saved, including a raised spend cap and the control permission", async () => {
  const res = await create({
    identity: { name: "Night Watch" }, persona: { personaId: PERSONA.id }, authority: { controlOtherSessions: true },
    loop: { enabled: true, spendCapUsd: 50, delaySeconds: 7200 },
  });
  assert.equal(res.status, 201);
  const { profile } = ResidentProfileCreatedSchema.parse(await res.json());
  assert.equal(profile.settings.authority.controlOtherSessions, true);
  assert.deepEqual([profile.settings.loop.enabled, profile.settings.loop.spendCapUsd, profile.settings.loop.delaySeconds], [true, 50, 7200]);
});

test("the dashboard's refusals keep their status and reason: duplicate name, no role, a cap out of range", async () => {
  assert.equal((await create({ identity: { name: "Doc Gardener" }, persona: { personaId: PERSONA.id } })).status, 201);
  const duplicate = await create({ identity: { name: "Doc Gardener" }, persona: { personaId: PERSONA.id } });
  assert.equal(duplicate.status, 409);
  const reason = ((await duplicate.json()) as { error: string }).error;
  assert.ok(reason.length > 0 && !reason.startsWith("["), reason);

  const noRole = await create({ identity: { name: "Roleless" } });
  assert.equal(noRole.status, 400);
  assert.match(((await noRole.json()) as { error: string }).error, /choose a Persona or write profile instructions/);

  const tooMuch = await create({ identity: { name: "Spender" }, persona: { personaId: PERSONA.id }, loop: { spendCapUsd: 1_000_000 } });
  assert.equal(tooMuch.status, 400);
  assert.match(((await tooMuch.json()) as { error: string }).error, /loop\.spendCapUsd/);

  const missing = await create({ identity: { name: "Ghost" }, persona: { personaId: "no-such-persona" } });
  assert.equal(missing.status, 400);
  assert.match(((await missing.json()) as { error: string }).error, /Persona no longer exists/);

  const garbled = await app.request("/dispatch/residents/profiles", { method: "POST", headers: authed, body: "{" });
  assert.equal(garbled.status, 400);
});

test("both routes need the token and the headless-mode flag", async () => {
  assert.equal((await create({ identity: { name: "A" } }, loopback)).status, 401);
  assert.equal((await app.request("/dispatch/residents/profile-defaults", { headers: loopback })).status, 401);
  setFlag(false);
  for (const res of [await create({ identity: { name: "A" } }), await app.request("/dispatch/residents/profile-defaults", { headers: authed })]) {
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: "headless-mode" });
  }
  assert.deepEqual(registry.listResidentProfiles(), []);
});
