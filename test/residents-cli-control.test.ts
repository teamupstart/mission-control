import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";

import type { Persona } from "../src/shared/workflow.ts";
import type { ResidentLaunchAuthorization } from "../src/shared/session-control-authorization.ts";
import { tempDir } from "./temp-root.mjs";

// The daemon's half of `mctl resident start` and `mctl resident ls`: the launch route pins the
// profile's current revision, grants session control only when the profile allows it and the
// request passed the explicit CLI key, records the CLI as the surface that granted it (distinct from
// a desktop Launch click), and refuses a profile that does not allow control before anything
// starts. The roster lists live profiles with the status of their newest live run. Real Registry,
// TaskManager, store and handlers; the dispatcher plays the SDK supervisor.

const home = tempDir("mission-residents-cli-control-");
process.env.MISSION_HOME = home;

const { Registry } = await import("../src/server/registry.ts");
const { RESIDENT_LAUNCH_TASK_CREATE, TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ResidentManager } = await import("../src/server/residents/manager.ts");
const { BUILTIN_PERSONAS } = await import("../src/server/workflows/builtin-personas.ts");
const store = await import("../src/server/residents/store.ts");
const { upsertSdkSession } = await import("../src/server/sdk/store.ts");
const { openDb } = await import("../src/server/db.ts");
const { launchProfileHandler, rosterHandler } = await import("../src/server/home-dispatch/residents.ts");
const { ResidentProfileRevisionSchema } = await import("../src/shared/residents.ts");
const { CliResidentLaunchAnswerSchema, ResidentRosterAnswerSchema, SESSION_CONTROL_NOT_ALLOWED } = await import("../src/shared/home-dispatch-resident-profiles.ts");

type Registry = InstanceType<typeof Registry>;
type Manager = InstanceType<typeof ResidentManager>;

const PERSONA: Persona = {
  id: "builtin:fleet-triage", name: "Fleet Triage", normalizedName: "fleet triage", description: "Watches the fleet.",
  guidanceMarkdown: "You watch the fleet.", runner: null, model: null, effort: null, revision: 1, archivedAt: null,
  createdAt: 0, updatedAt: 0, provenance: null, builtin: true,
};
const REPO = "/work/mission-control";

function settings(controlOtherSessions: boolean, name: string, loop = false) {
  return ResidentProfileRevisionSchema.parse({
    identity: { name },
    persona: { personaId: PERSONA.id },
    workspace: { defaultRepoRoot: REPO },
    authority: { controlOtherSessions },
    loop: { enabled: loop, delaySeconds: 300 },
  });
}

const managers: Manager[] = [];
afterEach(() => {
  for (const manager of managers.splice(0)) manager.stop();
});
beforeEach(() => {
  openDb().exec("DELETE FROM resident_runs; DELETE FROM resident_profile_revisions; DELETE FROM resident_profiles; DELETE FROM sdk_sessions; DELETE FROM session_events; DELETE FROM tasks;");
});

function startSession(registry: Registry, taskId: string): void {
  const task = registry.getTask(taskId)!;
  const sessionId = `sdk:${taskId}`;
  const cwd = `/worktrees/${taskId}`;
  upsertSdkSession({ id: sessionId, agent: task.agent, agentSessionId: `native-${taskId}`, cwd, taskId, model: task.model, effort: task.effort, permissionMode: null, status: "starting", turnInProgress: true });
  registry.registerSdkSession({ id: sessionId, name: task.title, agent: task.agent, cwd, agentSessionId: `native-${taskId}` });
  registry.upsertTask({ ...task, status: "running", sessionId });
}

function harness() {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  (tasks as unknown as { dispatcher: { dispatch(id: string): Promise<void> } }).dispatcher = {
    async dispatch(id) {
      await Promise.resolve();
      startSession(registry, id);
    },
  };
  const clicks = new Map<string, ResidentLaunchAuthorization>();
  const asked: ResidentLaunchAuthorization[] = [];
  const residents = new ResidentManager({
    registry,
    createTask: (input, internal) => tasks.create(input, internal, RESIDENT_LAUNCH_TASK_CREATE),
    persona: (id) => (id === PERSONA.id ? PERSONA : BUILTIN_PERSONAS.find((persona) => persona.id === id) ?? null),
    resolveRepoRoot: async () => ({ ok: true as const, repoRoot: REPO }),
    availability: { present: async () => true, accountProblem: async () => null, usageBlockedUntil: async () => null, verifyResidentWorkspace: async () => true },
    launchResponseWaitMs: 5_000,
    authorizeLaunch: async (input) => {
      asked.push(input);
      const click = clicks.get(input.requestId);
      clicks.delete(input.requestId);
      return click?.profileId === input.profileId && click?.revision === input.revision;
    },
  });
  residents.start();
  managers.push(residents);
  const deps = { registry, residents } as never;
  const app = new Hono();
  app.post("/launch/:id", launchProfileHandler(deps, app));
  app.get("/roster", rosterHandler(deps, app));
  const launch = (profileId: string, body: Record<string, unknown>) =>
    app.request(`/launch/${encodeURIComponent(profileId)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: randomUUID(), ...body }) });
  return { registry, residents, clicks, asked, launch, roster: () => app.request("/roster") };
}

function profileIn(h: ReturnType<typeof harness>, name: string, control: boolean, loop = false) {
  const created = h.residents.createProfile(settings(control, name, loop));
  return created.ok ? created.profile : assert.fail(created.error);
}

test("6. the launch route records the CLI as the surface that granted session control", async () => {
  const h = harness();
  const profile = profileIn(h, "Builder", true);
  const response = await h.launch(profile.id, { controlSessions: true });
  assert.equal(response.status, 200);
  const answer = CliResidentLaunchAnswerSchema.parse(await response.json());
  assert.equal(answer.state, "launched");
  assert.equal(answer.controlSessions, true);
  assert.equal(answer.controlSurface, "cli");
  const run = store.getResidentRun(answer.runId)!.run;
  assert.equal(run.controlSurface, "cli");
  assert.equal(typeof run.control.authorizedAt, "number");
  assert.equal(h.registry.sessionControlEnabled(h.registry.getTask(answer.taskId)!.sessionId!), true, "the Registry's own grant is applied");
  assert.deepEqual(h.asked, [], "the CLI key consumes no desktop click");
  // Reads back the same after the row is read again.
  assert.equal(store.getResidentRun(answer.runId)!.run.controlSurface, "cli");
});

test("6b. a desktop Launch click records the desktop surface, and a launch with neither records none", async () => {
  const h = harness();
  const profile = profileIn(h, "Builder", true);
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: profile.id, revision: profile.revision });
  const outcome = await h.residents.launch(profile.id, { repoRoot: REPO, requestId }, { mayConsumeControlClick: true });
  assert.ok("result" in outcome && outcome.result.state === "launched");
  assert.equal(store.getResidentRun(outcome.result.run.id)!.run.controlSurface, "desktop");

  const plain = await h.launch(profile.id, {});
  const answer = CliResidentLaunchAnswerSchema.parse(await plain.json());
  assert.equal(answer.controlSessions, false);
  assert.equal(answer.controlSurface, null);
  const run = store.getResidentRun(answer.runId)!.run;
  assert.equal(run.controlSurface, undefined);
  assert.equal(run.control.authorizedAt, null);
  assert.equal(h.registry.sessionControlEnabled(h.registry.getTask(answer.taskId)!.sessionId!), false, "a profile that allows control still starts without it");
});

test("a click armed for the same request is never consumed by the CLI route, so the profile alone grants nothing", async () => {
  const h = harness();
  const profile = profileIn(h, "Builder", true);
  const requestId = randomUUID();
  h.clicks.set(requestId, { requestId, profileId: profile.id, revision: profile.revision });
  const response = await h.launch(profile.id, { requestId });
  const answer = CliResidentLaunchAnswerSchema.parse(await response.json());
  assert.equal(answer.controlSessions, false);
  assert.deepEqual(h.asked, []);
});

test("5. control requested on a profile that does not allow it is refused before any run exists", async () => {
  const h = harness();
  const profile = profileIn(h, "Doc Gardener", false);
  const response = await h.launch(profile.id, { controlSessions: true });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: SESSION_CONTROL_NOT_ALLOWED });
  assert.equal(h.registry.listResidentRuns().length, 0);
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM resident_runs").get()!.n, 0);
});

test("1. the launch pins the profile's current revision and takes its repository unless the request names one", async () => {
  const h = harness();
  const profile = profileIn(h, "Builder", false);
  const updated = h.residents.updateProfile(profile.id, 1, settings(false, "Builder", true));
  assert.ok(updated.ok);
  const response = await h.launch(profile.id, {});
  const answer = CliResidentLaunchAnswerSchema.parse(await response.json());
  assert.equal(answer.revision, 2);
  assert.equal(answer.mode, "loop");
  assert.equal(answer.repository, REPO);
  assert.equal(store.getResidentRun(answer.runId)!.run.profileRevision, 2);
  // A null repository is a private working directory.
  const none = CliResidentLaunchAnswerSchema.parse(await (await h.launch(profile.id, { repoRoot: null })).json());
  assert.equal(none.repository, null);
  assert.equal((await h.launch("missing", {})).status, 404);
  assert.equal((await h.launch(profile.id, { requestId: "bad id!" })).status, 400);
});

test("8. the roster lists live profiles, built-ins included, with the status of their newest live run", async () => {
  const h = harness();
  const idle = profileIn(h, "Idle Helper", false);
  const builder = profileIn(h, "Builder", true, true);
  const gardener = profileIn(h, "Doc Gardener", false);
  await h.launch(builder.id, {});
  await h.launch(gardener.id, {});
  // A built-in ships with Mission Control rather than being created, so seed one into the live catalog.
  h.registry.upsertResidentProfile({ ...idle, id: "builtin:shipped-helper", name: "Shipped Helper", builtin: true });
  const archived = profileIn(h, "Retired Helper", false);
  assert.ok(h.residents.archiveProfile(archived.id, 1).ok);

  const roster = ResidentRosterAnswerSchema.parse(await (await h.roster()).json());
  const byName = new Map(roster.profiles.map((p) => [p.name, p]));
  assert.equal(byName.get("Shipped Helper")?.builtIn, true, "built-in profiles are listed");
  assert.equal(byName.has("Retired Helper"), false, "an archived profile is not listed");
  assert.equal(byName.get("Idle Helper")!.status, "not-running");
  assert.equal(byName.get("Idle Helper")!.runId, null);
  assert.equal(byName.get("Idle Helper")!.id, idle.id);
  const built = byName.get("Builder")!;
  assert.equal(built.mode, "loop");
  assert.equal(built.allowsSessionControl, true);
  assert.equal(built.repository, REPO);
  assert.ok(built.runId);
  assert.ok(["running", "standing-by"].includes(built.status));
  assert.equal(byName.get("Doc Gardener")!.mode, "on-call");
  assert.equal(byName.get("Doc Gardener")!.allowsSessionControl, false);
  // Custom profiles come before built-ins, each group by name.
  const order = roster.profiles.map((p) => p.builtIn);
  assert.deepEqual(order, [...order].sort((a, b) => Number(a) - Number(b)));
  assert.equal(h.registry.listResidentRuns().length >= 2, true);
});

test("roster status and next wake come from the newest live run of each profile", async () => {
  const h = harness();
  const looping = profileIn(h, "Looper", false, true);
  const first = CliResidentLaunchAnswerSchema.parse(await (await h.launch(looping.id, {})).json());
  const second = CliResidentLaunchAnswerSchema.parse(await (await h.launch(looping.id, {})).json());
  const runs = new Map(h.registry.listResidentRuns().map((r) => [r.id, r]));
  const older = runs.get(first.runId)!;
  const newer = runs.get(second.runId)!;
  older.createdAt = 1;
  newer.createdAt = 2;
  const statusOf = async () => {
    const roster = ResidentRosterAnswerSchema.parse(await (await h.roster()).json());
    return roster.profiles.find((p) => p.id === looping.id)!;
  };

  older.loopState = "working";
  newer.loopState = "waiting";
  newer.nextWakeAt = 1_800_000_000_000;
  let row = await statusOf();
  assert.equal(row.status, "standing-by");
  assert.equal(row.nextWakeAt, 1_800_000_000_000);
  assert.equal(row.runId, second.runId, "the newest run decides");

  newer.loopState = "paused";
  row = await statusOf();
  assert.equal(row.status, "paused");
  assert.equal(row.nextWakeAt, null, "a paused run has no next wake");

  newer.loopState = "working";
  assert.equal((await statusOf()).status, "running");
  newer.loopState = "waiting";
  older.createdAt = 3;
  older.loopState = "paused";
  assert.equal((await statusOf()).runId, first.runId, "swapping which run is newer swaps the status");
});

test("the control surface survives a resident move, and clearing control removes it", async () => {
  const h = harness();
  const profile = profileIn(h, "Builder", true);
  const source = CliResidentLaunchAnswerSchema.parse(await (await h.launch(profile.id, { controlSessions: true })).json());
  const target = CliResidentLaunchAnswerSchema.parse(await (await h.launch(profile.id, {})).json());
  assert.equal(store.getResidentRun(target.runId)!.run.controlSurface, undefined);
  const before = store.getResidentRun(source.runId)!.run;
  assert.equal(before.controlSurface, "cli");
  assert.ok(before.control.conversationId);

  // Stage the pending move the daemon's fallback writes, then commit it as the daemon does.
  openDb().prepare("UPDATE resident_runs SET handoff = ? WHERE id = ?").run(JSON.stringify({ sourceId: source.runId, sessionId: "sdk:" + source.taskId, sourceEpisode: before.control.episodeId, scope: "control", conversation: before.control.conversationId, cwd: before.control.cwd }), target.runId);
  store.commitResidentMove(before, store.getResidentRun(target.runId)!.run, {
    conversationId: before.control.conversationId!, cwd: before.control.cwd!, episodeId: before.control.episodeId!,
  });
  const moved = store.getResidentRun(target.runId)!.run;
  assert.equal(moved.controlSurface, "cli", "a move of a CLI-granted run stays a CLI grant");
  assert.equal(moved.control.authorizedAt, before.control.authorizedAt);

  assert.equal(store.clearResidentRunControl(target.runId), true);
  const cleared = store.getResidentRun(target.runId)!.run;
  assert.equal(cleared.controlSurface, undefined);
  assert.equal(cleared.control.authorizedAt, null);
  const raw = openDb().prepare("SELECT control_surface AS s FROM resident_runs WHERE id = ?").get(target.runId) as { s: string | null };
  assert.equal(raw.s, null);
});

test("a replay of a launch that is still starting is answered even after the profile stops allowing control", async () => {
  const h = harness();
  const profile = profileIn(h, "Builder", true);
  const requestId = randomUUID();
  const first = CliResidentLaunchAnswerSchema.parse(await (await h.launch(profile.id, { requestId, controlSessions: true })).json());
  assert.equal(first.controlSessions, true);
  const edited = h.residents.updateProfile(profile.id, 1, settings(false, "Builder"));
  assert.ok(edited.ok);
  // A new launch with the flag is now refused, but the poll of the existing request is not.
  assert.equal((await h.launch(profile.id, { controlSessions: true })).status, 409);
  const replay = await h.launch(profile.id, { requestId, controlSessions: true });
  assert.equal(replay.status, 200);
  const again = CliResidentLaunchAnswerSchema.parse(await replay.json());
  assert.equal(again.runId, first.runId, "the same run, not a second launch");
  assert.equal(again.revision, 1, "it keeps the revision it pinned");
  assert.equal(again.controlSessions, true);
});

test("an authorized grant the Registry has not applied yet is reported pending, not on", async () => {
  const h = harness();
  const profile = profileIn(h, "Builder", true);
  const first = CliResidentLaunchAnswerSchema.parse(await (await h.launch(profile.id, { controlSessions: true })).json());
  assert.equal(first.controlSessions, true);
  assert.equal(first.controlPending, false);
  // Drop the recorded identity, as when the session has no conversation yet.
  openDb().prepare("UPDATE resident_runs SET control_conversation_id = NULL, control_cwd = NULL, control_episode_id = NULL WHERE id = ?").run(first.runId);
  const replay = CliResidentLaunchAnswerSchema.parse(await (await h.launch(profile.id, { requestId: store.getResidentRun(first.runId)!.run.launchRequestId, controlSessions: true })).json());
  assert.equal(replay.controlSessions, false);
  assert.equal(replay.controlPending, true);
  assert.equal(replay.controlSurface, "cli");
});

test("an explicit CLI grant on an initial launch that falls back is refused before anything starts", async () => {
  const h = harness();
  const created = h.residents.createProfile(ResidentProfileRevisionSchema.parse({
    ...settings(true, "Fallbacker"),
    execution: { agent: "claude", fallback: { agent: "codex", model: "gpt-5", effort: "high", triggers: ["provider-exhausted"], returnPolicy: "next-wake" } },
  }));
  assert.ok(created.ok);
  const outcome = await h.residents.launch(created.profile.id, { repoRoot: REPO, requestId: randomUUID() }, {
    cliControlGrant: true,
    execution: { slot: "fallback", reason: "Claude Code usage limit", revision: created.profile.revision },
  });
  assert.equal(outcome.ok, false);
  assert.ok(!outcome.ok && "error" in outcome && /cannot be granted session control/.test(outcome.error), JSON.stringify(outcome));
  assert.equal(h.registry.listResidentRuns().length, 0);
});

test("a replay that omitted the repository is answered after the profile's default repository changes", async () => {
  const h = harness();
  const profile = profileIn(h, "Builder", true);
  const requestId = randomUUID();
  const first = CliResidentLaunchAnswerSchema.parse(await (await h.launch(profile.id, { requestId })).json());
  const moved = ResidentProfileRevisionSchema.parse({
    identity: { name: "Builder" },
    persona: { personaId: PERSONA.id },
    workspace: { defaultRepoRoot: "/work/elsewhere" },
    authority: { controlOtherSessions: true },
    loop: { enabled: false, delaySeconds: 300 },
  });
  assert.ok(h.residents.updateProfile(profile.id, 1, moved).ok);
  const replay = await h.launch(profile.id, { requestId });
  assert.equal(replay.status, 200, "an identical replay is not a conflict");
  assert.equal(CliResidentLaunchAnswerSchema.parse(await replay.json()).runId, first.runId);
});

test("a replay of a launch is answered after its profile is archived", async () => {
  const h = harness();
  const profile = profileIn(h, "Builder", true);
  const requestId = randomUUID();
  const first = CliResidentLaunchAnswerSchema.parse(await (await h.launch(profile.id, { requestId })).json());
  assert.ok(h.residents.archiveProfile(profile.id, 1).ok);
  assert.equal(h.registry.getResidentProfile(profile.id), undefined, "the archived profile has left the live registry");
  const replay = await h.launch(profile.id, { requestId });
  assert.equal(replay.status, 200);
  const again = CliResidentLaunchAnswerSchema.parse(await replay.json());
  assert.equal(again.runId, first.runId);
  assert.equal(again.profileName, "Builder");
  assert.equal((await h.launch(profile.id, {})).status, 404, "a new launch of an archived profile is still refused");
});

test("the manager refuses a CLI grant the pinned revision does not allow, before any run is reserved", async () => {
  const h = harness();
  const profile = profileIn(h, "Builder", false);
  // The route's own check is bypassed, as when the profile is edited between that check and the pin.
  const outcome = await h.residents.launch(
    profile.id,
    { repoRoot: REPO, additionalRepoRoots: [], requestId: randomUUID(), answerWhen: "settled" },
    { cliControlGrant: true },
  );
  assert.ok(!("result" in outcome));
  if (!("result" in outcome)) {
    assert.equal(outcome.status, 409);
    assert.equal(outcome.error, SESSION_CONTROL_NOT_ALLOWED);
  }
  const runs = openDb().prepare("SELECT COUNT(*) AS n FROM resident_runs").get() as { n: number };
  assert.equal(runs.n, 0, "nothing was reserved");
});

test("the session audit line names the CLI, not a desktop click, as the source of a CLI grant", async () => {
  const h = harness();
  const profile = profileIn(h, "Builder", true);
  const answer = CliResidentLaunchAnswerSchema.parse(await (await h.launch(profile.id, { controlSessions: true })).json());
  const sessionId = h.registry.getTask(answer.taskId)!.sessionId!;
  const rows = openDb().prepare("SELECT payload FROM session_events WHERE session_id = ? AND kind = 'session_control_grant'").all(sessionId) as Array<{ payload: string }>;
  assert.equal(rows.length, 1);
  assert.equal((JSON.parse(rows[0]!.payload) as { source: string }).source, "cli_launch");
});
