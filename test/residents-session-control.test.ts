import { afterEach, beforeEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Hono } from "hono";

import type { Persona } from "../src/shared/workflow.ts";
import type { ResidentLaunchAuthorization } from "../src/shared/session-control-authorization.ts";
import type { Task } from "../src/shared/types.ts";
import type { AuthorizeSessionControl } from "../src/server/session-control-authorization.ts";
import { deferred } from "./helpers/deferred.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Phase 6 of residents: a profile with Control other sessions on gives its run the existing
// session-control grant only through the operator's desktop Launch click. The click is armed in
// the shell, consumed once by the daemon over the private channel for exactly that request,
// profile and revision, applied through the Registry's own grant, recorded on the run, and
// re-applied after a restart only to the same conversation, working directory, work episode and
// task. Real Registry, TaskManager, store and routes; the dispatcher plays the SDK supervisor.

const home = tempDir("mission-residents-control-");
process.env.HARNESS_HOME = home;

const { Registry } = await import("../src/server/registry.ts");
const { RESIDENT_LAUNCH_TASK_CREATE, TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ResidentManager } = await import("../src/server/residents/manager.ts");
const { BUILTIN_PERSONAS } = await import("../src/server/workflows/builtin-personas.ts");
const store = await import("../src/server/residents/store.ts");
const { upsertSdkSession } = await import("../src/server/sdk/store.ts");
const { openDb, upsertTask } = await import("../src/server/db.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ResidentProfileRevisionSchema, residentRunControlRecorded, residentRestartRequestId } = await import("../src/shared/residents.ts");
const { ResidentLoop } = await import("../src/server/residents/loop.ts");
const { registerResidentLoopRoutes } = await import("../src/server/residents/routes.ts");
const { residentLaunchControlReport, residentRunControlOutcome } = await import("../src/web/residents/launch.ts");
const {
  armResidentLaunchAuthorization,
  armSessionControlAuthorization,
  serveSessionControlAuthorization,
} = await import("../src/main/session-control-authorization.ts");
const { residentLaunchAuthorization } = await import("../src/server/session-control-authorization.ts");
const { serveDashboardClick } = await import("../src/main/dashboard-click-ipc.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { provisionSessionScoutCredential } = await import("../src/server/scouts/submission-auth.ts");

type Registry = InstanceType<typeof Registry>;
type Manager = InstanceType<typeof ResidentManager>;
type ReviewManager = import("../src/server/reviews.ts").ReviewManager;
type QueueManager = import("../src/server/queue.ts").QueueManager;

const PERSONA: Persona = {
  id: "builtin:fleet-triage",
  name: "Fleet Triage",
  normalizedName: "fleet triage",
  description: "Watches the fleet.",
  guidanceMarkdown: "You watch the fleet.",
  runner: null,
  model: null,
  effort: null,
  revision: 1,
  archivedAt: null,
  createdAt: 0,
  updatedAt: 0,
  provenance: null,
  builtin: true,
};
const REPO = "/work/mission-control";

function settings(controlOtherSessions: boolean, name = "Triage Bot") {
  return ResidentProfileRevisionSchema.parse({
    identity: { name },
    persona: { personaId: PERSONA.id },
    workspace: { defaultRepoRoot: REPO },
    authority: { controlOtherSessions },
  });
}

const managers: Manager[] = [];
afterEach(() => {
  for (const manager of managers.splice(0)) manager.stop();
});
beforeEach(() => {
  openDb().exec("DELETE FROM resident_runs; DELETE FROM resident_profile_revisions; DELETE FROM resident_profiles; DELETE FROM sdk_sessions; DELETE FROM tasks;");
});

/**
 * The supervisor's part: write the session row, register the conversation, bind the task. An
 * `unbound` session has not learned its native conversation yet - a fresh launch learns it from the
 * driver's `bound` event - so the Registry has no full grant identity for it.
 */
function startSession(registry: Registry, taskId: string, unbound = false): void {
  const task = registry.getTask(taskId)!;
  const sessionId = `sdk:${taskId}`;
  const cwd = `/worktrees/${taskId}`;
  upsertSdkSession({
    id: sessionId,
    agent: task.agent,
    agentSessionId: unbound ? null : `native-${taskId}`,
    cwd,
    taskId,
    model: task.model,
    effort: task.effort,
    permissionMode: null,
    status: "starting",
    turnInProgress: true,
  });
  registry.registerSdkSession({
    id: sessionId,
    name: task.title,
    agent: task.agent,
    cwd,
    agentSessionId: unbound ? null : `native-${taskId}`,
  });
  registry.upsertTask({ ...task, status: "running", sessionId });
}

interface Harness {
  registry: Registry;
  residents: Manager;
  asked: ResidentLaunchAuthorization[];
  /** The clicks the shell would hold: consumed once, exact request, profile and revision. */
  clicks: Map<string, ResidentLaunchAuthorization>;
}

function harness(
  registry: Registry = new Registry(),
  options: { waitMs?: number; unbound?: boolean } = {},
): Harness {
  const tasks = new TaskManager(registry);
  (tasks as unknown as { dispatcher: { dispatch(id: string): Promise<void> } }).dispatcher = {
    async dispatch(id) {
      await Promise.resolve();
      startSession(registry, id, options.unbound);
    },
  };
  const asked: ResidentLaunchAuthorization[] = [];
  const clicks = new Map<string, ResidentLaunchAuthorization>();
  const residents = new ResidentManager({
    registry,
    createTask: (input, internal) => tasks.create(input, internal, RESIDENT_LAUNCH_TASK_CREATE),
    // The built-in Personas resolve by id, as the daemon's catalog resolves them: Sidekick names one.
    persona: (id) => (id === PERSONA.id ? PERSONA : BUILTIN_PERSONAS.find((persona) => persona.id === id) ?? null),
    resolveRepoRoot: async () => ({ ok: true as const, repoRoot: REPO }),
    availability: {
      present: async () => true,
      accountProblem: async () => null,
      usageBlockedUntil: async () => null,
      verifyResidentWorkspace: async () => true,
    },
    launchResponseWaitMs: options.waitMs ?? 5_000,
    authorizeLaunch: async (input) => {
      asked.push(input);
      const click = clicks.get(input.requestId);
      clicks.delete(input.requestId);
      return click?.profileId === input.profileId && click?.revision === input.revision;
    },
  });
  residents.start();
  managers.push(residents);
  return { registry, residents, asked, clicks };
}

function profileIn(h: Harness, controlOtherSessions: boolean) {
  const created = h.residents.createProfile(settings(controlOtherSessions));
  return created.ok ? created.profile : assert.fail(created.error);
}

async function launched(h: Harness, profileId: string, requestId: string, options?: Parameters<Manager["launch"]>[2]) {
  const outcome = await h.residents.launch(profileId, { repoRoot: REPO, requestId }, options ?? { mayConsumeControlClick: true });
  if (!("result" in outcome) || outcome.result.state !== "launched") assert.fail(JSON.stringify(outcome));
  const sessionId = h.registry.getTask(outcome.result.taskId)!.sessionId!;
  return { run: outcome.result.run, sessionId };
}

function control(runId: string) {
  return store.getResidentRun(runId)!.run.control;
}

for (const scenario of ["authorized", "off", "no-click", "stale-revision", "token", "agent", "credential", "foreign-origin"] as const) {
  test(`Restart on new profile session control: ${scenario}`, async () => {
    const h = harness();
    const profile = profileIn(h, true);
    const originalRequest = randomUUID();
    h.clicks.set(originalRequest, { requestId: originalRequest, profileId: profile.id, revision: 1 });
    const original = await launched(h, profile.id, originalRequest);
    assert.equal(h.registry.sessionControlEnabled(original.sessionId), true);
    const updated = h.residents.updateProfile(profile.id, 1, settings(scenario !== "off"));
    assert.ok(updated.ok);
    const requestId = residentRestartRequestId(original.run.id);
    if (scenario !== "no-click") h.clicks.set(requestId, {
      requestId, profileId: profile.id, revision: scenario === "stale-revision" ? 1 : 2,
    });
    const loop = new ResidentLoop({ registry: h.registry, refreshSession: () => {}, sdk: {
      sendWhenIdle: async () => null, compact: async () => 1,
    } });
    const app = new Hono();
    registerResidentLoopRoutes(app, { registry: h.registry, residents: h.residents, loop });
    const headers: Record<string, string> = scenario === "token" ? { "x-harness-token": "token" }
      : scenario === "agent" ? { "x-mission-operation-actor": "agent" }
      : scenario === "credential" ? { "x-mission-scout-credential": "credential" }
      : scenario === "foreign-origin" ? { origin: "https://example.com" } : {};
    const restartRequest = () => app.request(`/api/residents/runs/${original.run.id}/restart`, { method: "POST", headers });
    try {
      const response = await restartRequest();
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.run.profileRevision, 2);
      assert.notEqual(result.run.id, original.run.id);
      const sessionId = h.registry.getTask(result.taskId)!.sessionId!;
      assert.equal(h.registry.sessionControlEnabled(sessionId), scenario === "authorized");
      assert.equal(residentRunControlRecorded(control(result.run.id)), scenario === "authorized");
      const asks = h.asked.length;
      assert.equal(asks, ["authorized", "no-click", "stale-revision"].includes(scenario) ? 2 : 1);
      assert.deepEqual(await (await restartRequest()).json(), result, "retry returns the same replacement");
      assert.equal(h.asked.length, asks, "retry cannot consume another click");
    } finally { await loop.stop(); }
  });
}

// ---- the shell's half: arm and consume ----

function shellChannel() {
  const child = Object.assign(new EventEmitter(), { postMessage: (data: unknown) => port.emit("message", { data }) });
  const port = Object.assign(new EventEmitter(), { postMessage: (data: unknown) => { child.emit("message", data); } });
  serveSessionControlAuthorization(child as never);
  return { port, authorize: residentLaunchAuthorization(port as never) };
}

test("the shell accepts a resident restart's stable request id, bound to its new revision and single use", async () => {
  const c = shellChannel();
  const click = { requestId: residentRestartRequestId(randomUUID()), profileId: "profile-1", revision: 2 };
  for (const requestId of ["resident-restart:", "resident-restart:not-a-uuid", `other:${randomUUID()}`]) {
    assert.equal(armResidentLaunchAuthorization({ ...click, requestId }), false);
  }
  assert.equal(armResidentLaunchAuthorization(click), true);
  assert.equal(await c.authorize({ ...click, revision: 3 }), false);
  assert.equal(await c.authorize(click), false, "a mismatch consumes the click");
  assert.equal(armResidentLaunchAuthorization(click), true);
  assert.equal(await c.authorize(click), true);
  assert.equal(await c.authorize(click), false);
});

test("the shell gives a resident launch the click armed for its exact request, profile and revision, once, within 15 seconds", async () => {
  const c = shellChannel();
  const click = { requestId: randomUUID(), profileId: "profile-1", revision: 3 };
  assert.equal(await c.authorize(click), false, "no operator click");
  for (const mismatch of [{ profileId: "profile-2" }, { revision: 4 }]) {
    assert.equal(armResidentLaunchAuthorization(click), true);
    assert.equal(await c.authorize({ ...click, ...mismatch }), false);
    assert.equal(await c.authorize(click), false, "a refused use also consumes the click");
  }
  assert.equal(armResidentLaunchAuthorization(click), true);
  assert.equal(await c.authorize({ ...click, requestId: randomUUID() }), false, "another launch request");
  assert.equal(await c.authorize(click), true, "the click is still this request's");
  assert.equal(await c.authorize(click), false, "a replayed click");
  assert.equal(armResidentLaunchAuthorization(click, Date.now() - 15_001), true);
  assert.equal(await c.authorize(click), false, "an expired click");
  // The session menu's click is a different authority, even under the same request id.
  assert.equal(armSessionControlAuthorization({ requestId: click.requestId, sessionId: "sdk:x", enabled: true }), true);
  assert.equal(await c.authorize(click), false);
  assert.equal(c.port.listenerCount("message"), 0);
});

test("the shell refuses a malformed arm, and a replaced daemon inherits no click", async () => {
  const click = { requestId: randomUUID(), profileId: "profile-1", revision: 1 };
  for (const invalid of [
    null,
    { ...click, requestId: "forged" },
    { ...click, profileId: "" },
    { ...click, revision: 0 },
    { ...click, revision: 1.5 },
    { ...click, revision: "1" },
    { ...click, extra: true },
  ]) {
    assert.equal(armResidentLaunchAuthorization(invalid), false, JSON.stringify(invalid));
  }
  assert.equal(armResidentLaunchAuthorization(click), true);
  assert.equal(armResidentLaunchAuthorization(click), false, "one arm per request id");
  const replacement = shellChannel();
  assert.equal(await replacement.authorize(click), false);
  assert.equal(await residentLaunchAuthorization(undefined)(click), false, "a standalone daemon has no shell to ask");
});

test("only the dashboard's own contents can arm a resident Launch click", async () => {
  const c = shellChannel();
  const handlers = new Map<string, (event: { sender: unknown; returnValue?: unknown }, input: unknown) => void>();
  const dashboard = { id: "dashboard" };
  serveDashboardClick(
    { on: (channel: string, fn: never) => { handlers.set(channel, fn); } } as never,
    "mission:resident-launch-click",
    () => dashboard as never,
    armResidentLaunchAuthorization,
  );
  const arm = handlers.get("mission:resident-launch-click")!;
  const click = { requestId: randomUUID(), profileId: "profile-1", revision: 2 };
  const forged = { sender: { id: "another window" }, returnValue: undefined as unknown };
  arm(forged, click);
  assert.equal(forged.returnValue, false);
  assert.equal(await c.authorize(click), false, "nothing was armed");
  const real = { sender: dashboard, returnValue: undefined as unknown };
  arm(real, click);
  assert.equal(real.returnValue, true);
  assert.equal(await c.authorize(click), true);
});

// ---- the daemon's half: consume at launch, grant, record ----

/** A Registry whose grant refuses to apply, as it does for a session it no longer considers live. */
class GrantRefusingRegistry extends Registry {
  refusedGrants = 0;
  override setSessionControlEnabled(id: string, enabled: boolean): boolean {
    if (enabled) {
      this.refusedGrants += 1;
      return false;
    }
    return super.setSessionControlEnabled(id, enabled);
  }
}

test("the inspector desktop click grants only inspection, including after restore", async () => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "bug-fix-inspector", enabled: true });
  const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
  const h = harness();
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, Date.now());
  const profile = store.getResidentProfile("builtin:bug-fix-inspector")!;
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: profile.id, revision: profile.revision });
  const { run, sessionId } = await launched(h, profile.id, requestId);
  assert.equal(h.registry.sessionControlEnabled(sessionId, "read"), true);
  assert.equal(h.registry.sessionControlEnabled(sessionId), false);
  for (const manager of managers.splice(0)) manager.stop();
  const after = restart(run);
  assert.equal(after.h.registry.sessionControlEnabled(after.sessionId, "read"), true);
  assert.equal(after.h.registry.sessionControlEnabled(after.sessionId), false);
});

async function launchedInspector(slot: "primary" | "fallback" = "primary") {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "bug-fix-inspector", enabled: true });
  const h = harness();
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, Date.now());
  const live = await launched(h, "builtin:bug-fix-inspector", randomUUID(), {
    execution: { slot, reason: slot === "fallback" ? "Claude Code usage limit" : null },
  });
  return { ...h, ...live };
}

function inspectorControlApp(h: Harness, authorizeSessionControl?: AuthorizeSessionControl) {
  return buildApp({
    registry: h.registry,
    reviews: {} as ReviewManager,
    tasks: {} as import("../src/server/tasks.ts").TaskManager,
    queues: {} as QueueManager,
    residents: h.residents,
    ...(authorizeSessionControl ? { authorizeSessionControl } : {}),
  });
}

for (const slot of ["primary", "fallback"] as const) test(`the inspector ${slot} menu requires a desktop click and grants only inspection`, async () => {
  const h = await launchedInspector(slot);
  const { run, sessionId } = h;
  assert.equal(h.registry.sessionControlEnabled(sessionId, "read"), false);
  const requestId = randomUUID();
  let armed = false;
  const app = inspectorControlApp(h, async (input) =>
    armed && input.sessionId === sessionId && input.requestId === requestId && input.enabled);
  const authorize = (controlRequestId?: string) => app.request(`/api/sessions/${encodeURIComponent(sessionId)}/session-control`, {
    method: "PUT",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ enabled: true, requestId, controlRequestId }),
  });
  assert.equal((await authorize()).status, 403);
  armed = true;
  // The SDK row already names the resident task before the Registry publishes its binding.
  const boundTask = h.registry.getTask(run.taskId)!;
  h.registry.upsertTask({ ...boundTask, sessionId: null });
  const session = h.registry.getSession(sessionId)!;
  assert.equal(h.registry.taskForSession(sessionId, session.cwd), undefined);
  assert.notEqual(h.registry.sessionControlIdentity(sessionId), null);
  const beforeBinding = await authorize();
  assert.equal(beforeBinding.status, 409);
  assert.deepEqual(await beforeBinding.json(), { error: "Session control requires a bound resident run" });
  assert.equal(h.registry.sessionControlEnabled(sessionId, "read"), false);
  h.registry.upsertTask(boundTask);
  const fullControl = await authorize(randomUUID());
  assert.equal(fullControl.status, 409);
  assert.deepEqual(await fullControl.json(), { error: "Use the desktop session menu to grant read-only inspection" });
  assert.equal((await authorize()).status, 200);
  assert.equal(h.registry.sessionControlEnabled(sessionId, "read"), true);
  assert.equal(h.registry.sessionControlEnabled(sessionId), false);
  assert.deepEqual(control(run.id), { authorizedAt: null, conversationId: null, cwd: null, episodeId: null });
});

for (const bound of [true, false]) test(`an inspector with ${bound ? "a published" : "an unpublished"} task binding cannot request full control`, async () => {
  const h = await launchedInspector();
  const { registry, run, sessionId } = h;
  const task = registry.getTask(run.taskId)!;
  if (!bound) registry.upsertTask({ ...task, sessionId: null });
  const session = registry.getSession(sessionId)!;
  const episode = registry.workEpisodeForSession(sessionId)!;
  const taskId = registry.taskForSession(sessionId, session.cwd)?.id ?? null;
  assert.equal(taskId, bound ? task.id : null);
  const [credentialPath] = provisionSessionScoutCredential({
    sessionId, taskId, episodeId: episode.episodeId, pid: session.pid,
    agentSessionId: session.agentSessionId, cwd: session.cwd!,
  });
  const response = await inspectorControlApp(h).request("/mcp/session-control/requests", {
    method: "POST",
    headers: {
      host: "127.0.0.1:7317",
      "content-type": "application/json",
      "x-harness-token": ensureToken(),
      "x-mission-scout-credential": readFileSync(credentialPath!, "utf8").trim(),
    },
    body: JSON.stringify({ reason: "Help a blocked session" }),
  });
  assert.equal(response.status, bound ? 403 : 409);
  assert.deepEqual(await response.json(), { error: bound
    ? "The operator can grant read-only inspection from the desktop session menu"
    : "Session control requires a bound resident run" });
  assert.equal(registry.sessionControlRequest(sessionId), null);
});

test("unpublishing a resident binding while desktop authorization is pending refuses the grant", async (t) => {
  const h = await launchedInspector();
  const { registry, residents, run, sessionId } = h;
  const task = registry.getTask(run.taskId)!;
  const conversationId = registry.getSession(sessionId)?.agentSessionId;
  assert.ok(conversationId);
  const readIdentity = registry.sessionControlIdentity.bind(registry);
  const identity = readIdentity(sessionId);
  assert.ok(identity);
  assert.equal(residents.sessionControlMenuScope(sessionId), "read");
  // The composite identity normally changes when its task id disappears. Keep that separate
  // check stable so the real scope resolver must catch the lost task binding on its own.
  t.mock.method(registry, "sessionControlIdentity", (id: string) => id === sessionId ? identity : readIdentity(id));
  const requestId = randomUUID();
  const entered = deferred();
  const decision = deferred();
  const app = inspectorControlApp(h, async (input) => {
    assert.deepEqual(input, { sessionId, requestId, enabled: true });
    entered.resolve();
    await decision.promise;
    return true;
  });
  const granting = app.request(`/api/sessions/${encodeURIComponent(sessionId)}/session-control`, {
    method: "PUT",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ enabled: true, requestId }),
  });
  try {
    assert.equal(await Promise.race([entered.promise, granting]), undefined, "the grant reached the desktop check");
    registry.upsertTask({ ...task, sessionId: null });
    assert.equal(registry.getSession(sessionId)?.agentSessionId, conversationId);
    assert.equal(registry.sessionControlIdentity(sessionId), identity);
    assert.equal(residents.sessionControlMenuScope(sessionId), null);
  } finally {
    decision.resolve();
  }
  const response = await granting;
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "Session control requires a live, registered conversation" });
  assert.equal(registry.sessionControlEnabled(sessionId, "read"), false);
  assert.equal(registry.sessionControlEnabled(sessionId, "control"), false);
});

test("Sidekick, like Agent Shepherd: a desktop Launch click grants full session control, and a launch without it starts ungranted", async () => {
  const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
  const h = harness();
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, Date.now());
  for (const id of ["builtin:agent-shepherd", "builtin:sidekick"]) {
    const profile = store.getResidentProfile(id)!;
    assert.equal(profile.settings.authority.controlOtherSessions, true, id);
    const requestId = randomUUID();
    h.clicks.set(requestId, { requestId, profileId: id, revision: profile.revision });
    const desktop = await launched(h, id, requestId);
    assert.deepEqual(h.asked.at(-1), { requestId, profileId: id, revision: profile.revision }, `${id} asks the shell for the click`);
    assert.equal(h.registry.sessionControlEnabled(desktop.sessionId), true, `${id}: the desktop click grants control`);
    assert.equal(h.registry.sessionControlEnabled(desktop.sessionId, "read"), true, `${id}: control includes reading`);
    assert.equal(residentRunControlOutcome(desktop.run), "granted", id);
    // The dashboard in a browser has no shell to arm a click: the launch starts without the grant.
    const dashboard = await launched(h, id, randomUUID());
    assert.equal(h.registry.sessionControlEnabled(dashboard.sessionId), false, `${id}: no click, no grant`);
    assert.equal(residentRunControlOutcome(dashboard.run), "not-granted", id);
    assert.equal(control(dashboard.run.id).authorizedAt, null, id);
  }
});

test("an upgrade writes Sidekick's next revision while an active Sidekick run keeps the revision it launched with", async () => {
  const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
  const h = harness();
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 1);
  const { run } = await launched(h, "builtin:sidekick", randomUUID());
  assert.equal(run.profileRevision, 1);

  const shipped = BUILTIN_RESIDENTS.find((builtin) => builtin.id === "builtin:sidekick")!;
  const upgraded = { ...shipped, settings: { ...shipped.settings, loop: { ...shipped.settings.loop, spendCapUsd: 41 } } };
  store.reconcileBuiltinResidentProfiles([upgraded], 2);

  const profile = store.getAvailableResidentProfile("builtin:sidekick")!;
  assert.equal(profile.revision, 2, "the catalog offers the upgrade");
  assert.equal(profile.settings.loop.spendCapUsd, 41);
  const active = store.getResidentRun(run.id)!.run;
  assert.equal(active.endedAt, null, "the run is still active");
  assert.equal(active.profileRevision, 1, "and still pinned to the revision it launched with");
  assert.equal(active.settings.loop.spendCapUsd, 40, "reading that revision's settings, not the upgrade's");
});

test("a Launch click whose grant the Registry refuses answers not granted and records nothing a restart could restore", async () => {
  const registry = new GrantRefusingRegistry();
  const h = harness(registry);
  const profile = profileIn(h, true);
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: profile.id, revision: profile.revision });
  const { run, sessionId } = await launched(h, profile.id, requestId);
  assert.equal(h.asked.length, 1, "the click was consumed");
  assert.equal(registry.refusedGrants, 1, "the grant was attempted once, and refused");
  assert.equal(registry.sessionControlEnabled(sessionId), false);
  // The launch answers with the grant's outcome, not the consumed click's.
  assert.equal(residentRunControlOutcome(run), "not-granted");
  assert.deepEqual(control(run.id), { authorizedAt: null, conversationId: null, cwd: null, episodeId: null });
  for (const manager of managers.splice(0)) manager.stop();
  const after = restart(run);
  assert.equal(after.h.registry.sessionControlEnabled(after.sessionId), false);
});

/** Run `fn` while SQLite refuses the writes `trigger` describes, then lift the refusal. */
async function refusing<T>(name: string, trigger: string, fn: () => Promise<T>): Promise<T> {
  openDb().exec(`CREATE TRIGGER ${name} ${trigger} BEGIN SELECT RAISE(ABORT, '${name}'); END;`);
  try {
    return await fn();
  } finally {
    openDb().exec(`DROP TRIGGER ${name}`);
  }
}

test("a launch grant whose event log fails stays live and recorded, and a restart restores it", async () => {
  const h = harness();
  const profile = profileIn(h, true);
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: profile.id, revision: profile.revision });
  const { run, sessionId } = await refusing("refuse_grant_log", "BEFORE INSERT ON session_events",
    () => launched(h, profile.id, requestId));
  assert.equal(h.registry.sessionControlEnabled(sessionId), true);
  assert.equal(residentRunControlOutcome(run), "granted", "the launch answers granted");
  assert.equal(residentRunControlRecorded(control(run.id)), true, "the identity was saved before the log write");
  for (const manager of managers.splice(0)) manager.stop();
  const after = restart(run);
  assert.equal(after.h.registry.sessionControlEnabled(after.sessionId), true);
});

test("a launch grant whose record cannot be saved is taken back, and the launch answers not granted", async () => {
  const h = harness();
  const profile = profileIn(h, true);
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: profile.id, revision: profile.revision });
  const { run, sessionId } = await refusing("refuse_grant_record",
    "BEFORE UPDATE OF control_conversation_id ON resident_runs WHEN NEW.control_conversation_id IS NOT NULL",
    () => launched(h, profile.id, requestId));
  assert.equal(h.registry.sessionControlEnabled(sessionId), false, "no live grant without a record a restart could restore");
  assert.equal(h.registry.getSession(sessionId)!.sessionControlEnabled, false);
  assert.equal(residentRunControlOutcome(run), "not-granted");
  assert.deepEqual(control(run.id), { authorizedAt: null, conversationId: null, cwd: null, episodeId: null });
  for (const manager of managers.splice(0)) manager.stop();
  const after = restart(run);
  assert.equal(after.h.registry.sessionControlEnabled(after.sessionId), false);
});

test("a desktop Launch click grants the run session control and records the identity it was applied to", async () => {
  const h = harness();
  const profile = profileIn(h, true);
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: profile.id, revision: profile.revision });
  const { run, sessionId } = await launched(h, profile.id, requestId);
  assert.deepEqual(h.asked, [{ requestId, profileId: profile.id, revision: 1 }]);
  assert.equal(h.registry.sessionControlEnabled(sessionId), true);
  assert.equal(residentRunControlOutcome(run), "granted", "the launch answers with the applied grant");
  assert.equal(h.registry.getSession(sessionId)!.sessionControlEnabled, true);
  const recorded = control(run.id);
  assert.equal(typeof recorded.authorizedAt, "number");
  assert.deepEqual({ ...recorded, authorizedAt: null }, {
    authorizedAt: null,
    conversationId: `native-${run.taskId}`,
    cwd: `/worktrees/${run.taskId}`,
    episodeId: h.registry.workEpisodeForSession(sessionId)!.episodeId,
  });
});

test("a launch that answers before its session has an identity reports the grant as pending, and applies it once bound", async () => {
  const h = harness(new Registry(), { waitMs: 50, unbound: true });
  const profile = profileIn(h, true);
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: profile.id, revision: profile.revision });
  const { run, sessionId } = await launched(h, profile.id, requestId);
  // The click was consumed, but the session has no native conversation, so no grant yet.
  assert.equal(h.registry.sessionControlEnabled(sessionId), false);
  assert.equal(residentRunControlOutcome(run), "pending");
  assert.equal(residentLaunchControlReport(run, true), "pending", "a pending grant is reported on every surface");
  assert.equal(typeof control(run.id).authorizedAt, "number");
  assert.equal(control(run.id).conversationId, null);
  // The first sweep after restore arrives while this daemon run's own grant is still waiting: it is
  // that watch's to decide, so the sweep leaves the consumed click in place.
  h.registry.applyDiscovery([]);
  assert.equal(typeof control(run.id).authorizedAt, "number", "a grant pending in this daemon run survives the sweep");
  // The driver binds the conversation: the waiting grant is applied and recorded.
  h.registry.applyDriverEvent(sessionId, {
    kind: "bound",
    agentSessionId: `native-${run.taskId}`,
    transcriptPath: null,
    modelId: null,
    pid: null,
  });
  assert.equal(h.registry.sessionControlEnabled(sessionId), true);
  assert.equal(control(run.id).conversationId, `native-${run.taskId}`);
  assert.equal(residentRunControlOutcome(store.getResidentRun(run.id)!.run), "granted");
});

test("a launch without the click, or with one for another revision, starts ungranted", async () => {
  const h = harness();
  const profile = profileIn(h, true);
  const first = await launched(h, profile.id, randomUUID());
  assert.equal(h.asked.length, 1, "it asked, and the shell had nothing");
  assert.equal(h.registry.sessionControlEnabled(first.sessionId), false);
  assert.deepEqual(control(first.run.id), { authorizedAt: null, conversationId: null, cwd: null, episodeId: null });
  // A click armed against the revision the operator saw does not authorize a newer one.
  const edited = h.residents.updateProfile(profile.id, 1, settings(true));
  assert.equal(edited.ok, true);
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: profile.id, revision: 1 });
  const second = await launched(h, profile.id, requestId);
  assert.equal(h.asked.at(-1)!.revision, 2, "the daemon asks for the revision the run pinned");
  assert.equal(h.registry.sessionControlEnabled(second.sessionId), false);
  assert.equal(control(second.run.id).authorizedAt, null);
});

test("a profile with control off never asks for a click, and a replay never consumes one", async () => {
  const h = harness();
  const off = profileIn(h, false);
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: off.id, revision: 1 });
  const { sessionId } = await launched(h, off.id, requestId);
  assert.equal(h.asked.length, 0);
  assert.equal(h.registry.sessionControlEnabled(sessionId), false);
  const on = h.residents.updateProfile(off.id, 1, settings(true));
  assert.equal(on.ok, true);
  const granted = randomUUID();
  h.clicks.set(granted, { requestId: granted, profileId: off.id, revision: 2 });
  await launched(h, off.id, granted);
  await launched(h, off.id, granted);
  assert.equal(h.asked.length, 1, "the replay is answered from the run row");
});

test("a tool, an agent or another origin launches without consuming a click", async () => {
  const h = harness();
  const app = buildApp({
    registry: h.registry,
    reviews: {} as ReviewManager,
    tasks: {} as import("../src/server/tasks.ts").TaskManager,
    queues: {} as QueueManager,
    residents: h.residents,
  });
  const profile = profileIn(h, true);
  const base = { host: "127.0.0.1:7317", "content-type": "application/json" };
  const launch = async (headers: Record<string, string>) => {
    const requestId = randomUUID();
    h.clicks.set(requestId, { requestId, profileId: profile.id, revision: 1 });
    const response = await app.request(`/api/residents/profiles/${profile.id}/launch`, {
      method: "POST",
      headers: { ...base, ...headers },
      body: JSON.stringify({ repoRoot: REPO, requestId }),
    });
    const body = await response.json() as { state: string; run: { id: string; taskId: string } };
    assert.equal(body.state, "launched");
    return { run: body.run, sessionId: h.registry.getTask(body.run.taskId)!.sessionId! };
  };
  const callers: Array<Record<string, string>> = [
    { "x-harness-token": "machine-token" },
    { "x-mission-scout-credential": "signed-agent" },
    { "x-mission-operation-actor": "agent" },
    { origin: "https://example.com" },
  ];
  for (const headers of callers) {
    const { run, sessionId } = await launch(headers);
    assert.equal(h.asked.length, 0, JSON.stringify(headers));
    assert.equal(h.registry.sessionControlEnabled(sessionId), false);
    assert.equal(control(run.id).authorizedAt, null);
  }
  const operator = await launch({ origin: "http://127.0.0.1:7317" });
  assert.equal(h.asked.length, 1);
  assert.equal(h.registry.sessionControlEnabled(operator.sessionId), true);
});

test("the ordinary launch route cannot reserve a restart ID or consume its pending click", async () => {
  const h = harness();
  const profile = profileIn(h, true);
  const original = await launched(h, profile.id, randomUUID(), { mayConsumeControlClick: false });
  assert.ok(h.residents.updateProfile(profile.id, 1, settings(true)).ok);
  const requestId = residentRestartRequestId(original.run.id);
  const click = { requestId, profileId: profile.id, revision: 2 };
  h.clicks.set(requestId, click);
  const loop = new ResidentLoop({ registry: h.registry, refreshSession: () => {}, sdk: {
    sendWhenIdle: async () => null, compact: async () => 1,
  } });
  const app = buildApp({
    registry: h.registry,
    reviews: {} as ReviewManager,
    tasks: {} as import("../src/server/tasks.ts").TaskManager,
    queues: {} as QueueManager,
    residents: h.residents,
    residentLoop: loop,
  });
  const headers = { host: "127.0.0.1:7317", "content-type": "application/json" };
  try {
    // An unattributed loopback caller with no Origin is otherwise eligible to consume clicks.
    const refused = await app.request(`/api/residents/profiles/${profile.id}/launch`, {
      method: "POST", headers, body: JSON.stringify({ repoRoot: REPO, requestId }),
    });
    assert.equal(refused.status, 400);
    assert.match(JSON.stringify(await refused.json()), /reserved for profile restarts/);
    assert.equal(store.residentRunIdentityByRequest(requestId), null, "no replacement was reserved");
    assert.equal(h.asked.length, 0, "the ordinary route never asks for the restart click");
    assert.deepEqual(h.clicks.get(requestId), click, "authorization remains available");

    const response = await app.request(`/api/residents/runs/${original.run.id}/restart`, { method: "POST", headers });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.state, "launched");
    assert.equal(result.run.profileRevision, 2);
    assert.deepEqual(h.asked, [click]);
    assert.equal(h.clicks.has(requestId), false);
    assert.equal(residentRunControlRecorded(control(result.run.id)), true);
    assert.equal(h.registry.sessionControlEnabled(h.registry.getTask(result.taskId)!.sessionId!), true);
  } finally { await loop.stop(); }
});

test("turning control off with the session control toggle forgets the run's grant", async () => {
  const h = harness();
  const menuClicks = new Set<string>();
  const app = buildApp({
    registry: h.registry,
    reviews: {} as ReviewManager,
    tasks: {} as import("../src/server/tasks.ts").TaskManager,
    queues: {} as QueueManager,
    residents: h.residents,
    authorizeSessionControl: async (input) => menuClicks.delete(input.requestId),
  });
  const profile = profileIn(h, true);
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: profile.id, revision: 1 });
  const { run, sessionId } = await launched(h, profile.id, requestId);
  assert.notEqual(control(run.id).conversationId, null);
  const revoke = randomUUID();
  menuClicks.add(revoke);
  const response = await app.request(`/api/sessions/${encodeURIComponent(sessionId)}/session-control`, {
    method: "PUT",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ enabled: false, requestId: revoke }),
  });
  assert.equal(response.status, 200);
  assert.equal(h.registry.sessionControlEnabled(sessionId), false);
  assert.deepEqual(control(run.id), { authorizedAt: null, conversationId: null, cwd: null, episodeId: null });
});

test("a revoke whose event log fails still forgets the run's grant, so a restart cannot restore it", async () => {
  const h = harness();
  const menuClicks = new Set<string>();
  const app = buildApp({
    registry: h.registry,
    reviews: {} as ReviewManager,
    tasks: {} as import("../src/server/tasks.ts").TaskManager,
    queues: {} as QueueManager,
    residents: h.residents,
    authorizeSessionControl: async (input) => menuClicks.delete(input.requestId),
  });
  const profile = profileIn(h, true);
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: profile.id, revision: 1 });
  const { run, sessionId } = await launched(h, profile.id, requestId);
  assert.equal(residentRunControlRecorded(control(run.id)), true);
  const revoke = randomUUID();
  menuClicks.add(revoke);
  // The session event ledger refuses every write, as a full disk or a locked database would.
  openDb().exec(`CREATE TRIGGER refuse_session_events BEFORE INSERT ON session_events
    BEGIN SELECT RAISE(ABORT, 'session event ledger unavailable'); END;`);
  try {
    const response = await app.request(`/api/sessions/${encodeURIComponent(sessionId)}/session-control`, {
      method: "PUT",
      headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
      body: JSON.stringify({ enabled: false, requestId: revoke }),
    });
    assert.equal(response.status, 500, "the failed log write still fails the request");
  } finally {
    openDb().exec("DROP TRIGGER refuse_session_events");
  }
  assert.equal(h.registry.sessionControlEnabled(sessionId), false);
  assert.deepEqual(control(run.id), { authorizedAt: null, conversationId: null, cwd: null, episodeId: null });
  for (const manager of managers.splice(0)) manager.stop();
  const after = restart(run);
  assert.equal(after.h.registry.sessionControlEnabled(after.sessionId), false, "the revoked grant stays revoked");
});

// ---- after a restart ----

/**
 * Bring the run's session back the way SDK restore does - same session id and native
 * conversation, unless `conversation` says otherwise - into a fresh Registry and manager, then
 * complete the first sweep that follows restore.
 *
 * `claimedBy` is another active task, stored before the restart and created before the resident
 * task, bound to that same session: the restarted Registry loads it first, so its grant identity
 * names it as the session's task instead of the run's.
 */
function restart(
  run: { taskId: string },
  conversation = `native-${run.taskId}`,
  claimedBy?: Task,
  makeRegistry: () => Registry = () => new Registry(),
) {
  if (claimedBy) upsertTask(claimedBy);
  const registry = makeRegistry();
  const h = harness(registry);
  const sessionId = `sdk:${run.taskId}`;
  registry.registerSdkSession({
    id: sessionId,
    name: "Triage Bot",
    agent: "claude",
    cwd: `/worktrees/${run.taskId}`,
    agentSessionId: conversation,
    initialState: "idle",
  });
  const durable = h.registry.getTask(run.taskId);
  assert.ok(durable, "the TaskManager hydrated the resident task");
  registry.upsertTask({ ...durable, status: "running", sessionId });
  if (claimedBy) registry.upsertTask({ ...registry.getTask(claimedBy.id)!, status: "running", sessionId });
  registry.applyDiscovery([]);
  return { h, sessionId };
}

async function grantedRun() {
  const h = harness();
  const profile = profileIn(h, true);
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: profile.id, revision: 1 });
  const result = await launched(h, profile.id, requestId);
  assert.equal(h.registry.sessionControlEnabled(result.sessionId), true);
  for (const manager of managers.splice(0)) manager.stop();
  return result;
}

test("a restart re-grants the same conversation, working directory, work episode and task", async () => {
  const { run } = await grantedRun();
  const before = control(run.id);
  const { h, sessionId } = restart(run);
  assert.equal(h.asked.length, 0, "a restart never asks for a new click");
  assert.equal(h.registry.sessionControlEnabled(sessionId), true);
  assert.equal(h.registry.getSession(sessionId)!.sessionControlEnabled, true);
  assert.deepEqual(control(run.id), before, "the record is unchanged");
});

for (const [field, value] of [
  ["control_cwd", "/worktrees/elsewhere"],
  ["control_episode_id", "a-replacement-episode"],
  ["control_conversation_id", "native-before-a-clear"],
] as const) {
  test(`a restart does not carry the grant when only the recorded ${field.replace("control_", "")} differs`, async () => {
    const { run } = await grantedRun();
    openDb().prepare(`UPDATE resident_runs SET ${field} = ? WHERE id = ?`).run(value, run.id);
    const { h, sessionId } = restart(run);
    assert.equal(h.registry.sessionControlEnabled(sessionId), false);
    assert.deepEqual(control(run.id), { authorizedAt: null, conversationId: null, cwd: null, episodeId: null },
      "a grant that no longer matches is forgotten");
  });
}

test("a restart does not carry the grant to a session that now belongs to another task", async () => {
  const { run } = await grantedRun();
  const sessionId = `sdk:${run.taskId}`;
  const other = mkTask({ id: "another-task", status: "running", sessionId, worktreePath: `/worktrees/${run.taskId}` });
  const { h } = restart(run, `native-${run.taskId}`, other);
  // The conversation, working directory and work episode all still match; only the task differs.
  // The Registry binds a session to one task, so the run's own task no longer names it.
  assert.equal(h.registry.taskForSession(sessionId, `/worktrees/${run.taskId}`)?.id, "another-task");
  assert.equal(h.registry.getTask(run.taskId)?.sessionId, null);
  assert.equal(h.registry.sessionControlEnabled(sessionId), false);
  assert.deepEqual(control(run.id), { authorizedAt: null, conversationId: null, cwd: null, episodeId: null },
    "a grant whose task no longer matches is forgotten");
});

test("a restart into a new conversation does not carry the grant", async () => {
  const { run } = await grantedRun();
  const { h, sessionId } = restart(run, "native-after-a-clear");
  assert.equal(h.registry.sessionControlEnabled(sessionId), false);
  assert.equal(control(run.id).authorizedAt, null);
});

for (const field of ["control_authorized_at", "control_conversation_id", "control_cwd", "control_episode_id"]) {
  test(`a run missing ${field} stays ungranted after a restart`, async () => {
    const { run } = await grantedRun();
    openDb().prepare(`UPDATE resident_runs SET ${field} = NULL WHERE id = ?`).run(run.id);
    const { h, sessionId } = restart(run);
    assert.equal(h.registry.sessionControlEnabled(sessionId), false);
  });
}

test("a restore whose grant the Registry refuses forgets the record, so a later restart cannot apply it", async () => {
  const { run } = await grantedRun();
  // The restored session matches the record, but the Registry refuses to apply the grant.
  const refusing = new GrantRefusingRegistry();
  const { h, sessionId } = restart(run, `native-${run.taskId}`, undefined, () => refusing);
  assert.equal(refusing.refusedGrants, 1, "the restore attempted the grant once");
  assert.equal(h.registry.sessionControlEnabled(sessionId), false);
  assert.deepEqual(control(run.id), { authorizedAt: null, conversationId: null, cwd: null, episodeId: null });
  for (const manager of managers.splice(0)) manager.stop();
  const later = restart(run);
  assert.equal(later.h.registry.sessionControlEnabled(later.sessionId), false, "nothing is left to apply");
});

/** How many times the session event ledger recorded a session-control grant for this session. */
function grantEvents(sessionId: string): number {
  return (openDb().prepare(`SELECT COUNT(*) AS n FROM session_events WHERE session_id = ? AND kind = 'session_control_grant'`)
    .get(sessionId) as { n: number }).n;
}

/** A Registry that calls its sessions-observed listeners on every sweep, not only the first. */
class EverySweepRegistry extends Registry {
  private readonly observers = new Set<() => void>();
  override onSessionsObserved(fn: () => void): () => void {
    this.observers.add(fn);
    return () => { this.observers.delete(fn); };
  }
  override applyDiscovery(...args: Parameters<Registry["applyDiscovery"]>): void {
    super.applyDiscovery(...args);
    for (const fn of Array.from(this.observers)) fn();
  }
}

test("a run granted by a Launch click while restore is settling is not granted again by the first sweep", async () => {
  // The daemon serves launches before its first sweep completes: this harness has not swept yet.
  const h = harness();
  const profile = profileIn(h, true);
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: profile.id, revision: profile.revision });
  const { run, sessionId } = await launched(h, profile.id, requestId);
  assert.equal(residentRunControlRecorded(control(run.id)), true);
  assert.equal(grantEvents(sessionId), 1);
  h.registry.applyDiscovery([]);
  assert.equal(h.registry.sessionControlEnabled(sessionId), true);
  assert.equal(grantEvents(sessionId), 1, "the first sweep does not restore a grant this daemon run already applied");
});

test("a recorded grant is restored once per daemon run, however often sessions are observed", async () => {
  const { run } = await grantedRun();
  const before = grantEvents(`sdk:${run.taskId}`);
  const registry = new EverySweepRegistry();
  const { h, sessionId } = restart(run, `native-${run.taskId}`, undefined, () => registry);
  assert.equal(h.registry.sessionControlEnabled(sessionId), true);
  assert.equal(grantEvents(sessionId), before + 1, "restored and logged once");
  registry.applyDiscovery([]);
  registry.applyDiscovery([]);
  assert.equal(h.registry.sessionControlEnabled(sessionId), true);
  assert.equal(grantEvents(sessionId), before + 1, "later sweeps neither re-apply nor log it again");
});

/**
 * The resident's runtime goes away while this daemon runs, and the ordinary eviction takes the live
 * grant with it. With Managed session completion on, the episode keeps the task, and so the run,
 * open while the resident is Recoverable. That is what recovery reopens, and what
 * `residents-crash-recovery.spec.ts` drives end to end. This harness enrols no episode, so the
 * eviction settles the task and ends the run, and both are put back as the episode would hold them.
 */
function loseRuntime(t: TestContext, h: Harness, run: { id: string; taskId: string }, sessionId: string): void {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  h.registry.applyDriverEvent(sessionId, { kind: "exited", reason: "driver ended", resumable: false });
  t.mock.timers.tick(30_000);
  t.mock.timers.reset();
  assert.equal(h.registry.getSession(sessionId), undefined);
  assert.equal(h.registry.sessionControlEnabled(sessionId), false);
  openDb().prepare("UPDATE resident_runs SET ended_at = NULL WHERE id = ?").run(run.id);
  h.registry.upsertTask({ ...h.registry.getTask(run.taskId)!, status: "running", sessionId });
}

for (const rewatched of [true, false]) {
  test(`a session reopened in place after an unexpected exit ${rewatched ? "gets its recorded grant again" : "is not granted without the rewatch"}`, async (t) => {
    const { run } = await grantedRun();
    const { h, sessionId } = restart(run);
    assert.equal(h.registry.sessionControlEnabled(sessionId), true);
    const before = grantEvents(sessionId);
    loseRuntime(t, h, run, sessionId);

    // The reopen comes back as the same session and conversation; recovery then rewatches.
    h.registry.registerSdkSession({ id: sessionId, name: "Triage Bot", agent: "claude", cwd: `/worktrees/${run.taskId}`,
      agentSessionId: `native-${run.taskId}`, initialState: "idle" });
    h.registry.upsertTask({ ...h.registry.getTask(run.taskId)!, status: "running", sessionId });
    if (rewatched) h.residents.rewatchGrantForReopen(run.id);
    assert.equal(h.registry.sessionControlEnabled(sessionId), rewatched,
      rewatched ? "decided again on the reopened session's identity" : "a grant is restored once per daemon run unless rewatched");
    assert.equal(grantEvents(sessionId), before + (rewatched ? 1 : 0));
    assert.equal(h.asked.length, 0, "a reopen never asks for a new click");
    assert.equal(residentRunControlRecorded(control(run.id)), true, "the record is kept for the next restart");
  });
}

test("rewatching a grant before the reopened session is registered would forget it", async (t) => {
  // Why recovery rewatches only AFTER the reopen: an absent session reads as gone.
  const { run } = await grantedRun();
  const { h, sessionId } = restart(run);
  loseRuntime(t, h, run, sessionId);
  h.residents.rewatchGrantForReopen(run.id);
  assert.equal(residentRunControlRecorded(control(run.id)), false);
});

test("a consumed click a restart left unapplied is cleared, so a launch replay reads not granted rather than pending", async () => {
  // The launch answers before its session has an identity: the click is consumed, the grant waits.
  const h = harness(new Registry(), { waitMs: 50, unbound: true });
  const profile = profileIn(h, true);
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: profile.id, revision: profile.revision });
  const { run } = await launched(h, profile.id, requestId);
  assert.equal(residentRunControlOutcome(run), "pending");
  // The daemon stops before the session binds: the in-memory watch that would apply it is gone.
  for (const manager of managers.splice(0)) manager.stop();
  const after = restart(run);
  assert.equal(after.h.registry.sessionControlEnabled(after.sessionId), false);
  assert.deepEqual(control(run.id), { authorizedAt: null, conversationId: null, cwd: null, episodeId: null });
  const replay = await after.h.residents.launch(profile.id, { repoRoot: REPO, requestId }, { mayConsumeControlClick: true });
  if (!("result" in replay) || replay.result.state !== "launched") assert.fail(JSON.stringify(replay));
  assert.equal(residentRunControlOutcome(replay.result.run), "not-granted");
  assert.equal(residentLaunchControlReport(replay.result.run, false), "not-granted");
  assert.equal(after.h.asked.length, 0, "a replay never consumes a click");
});

test("a run whose click was consumed but whose grant never applied stays ungranted after a restart", async () => {
  const { run } = await grantedRun();
  openDb().prepare(`UPDATE resident_runs SET control_conversation_id = NULL, control_cwd = NULL, control_episode_id = NULL WHERE id = ?`).run(run.id);
  assert.notEqual(control(run.id).authorizedAt, null);
  const { h, sessionId } = restart(run);
  assert.equal(h.registry.sessionControlEnabled(sessionId), false);
});
