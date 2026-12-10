import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { before, beforeEach, test } from "node:test";

import type { Task } from "../src/shared/types.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import type { SdkSupervisor } from "../src/server/sdk/supervisor.ts";
import type { CreateTaskInput, TaskManager } from "../src/server/tasks.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { tempDir } from "./temp-root.mjs";

// Voice practice's start and stop routes (docs/voice.md, "Starting and stopping"): the call sign
// a real agent holds is skipped, a start that cannot launch both agents closes the one it did
// launch, and an earlier agent that could not be closed is reported by stop and refused by start.

before(() => ensureNativeStateLockAddon());

process.env.MISSION_HOME = tempDir("mission-voice-practice-start-");
const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { voiceStateStore } = await import("../src/server/voice/state.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { openDb } = await import("../src/server/db.ts");
const { TOUR_DEMO_LABEL } = await import("../src/shared/protocol.ts");
const { VOICE_PRACTICE_CALL_SIGNS, VOICE_PRACTICE_LABEL, VOICE_PRACTICE_TITLES, voicePracticeIntent } =
  await import("../src/shared/voice-practice.ts");

applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });

const repoRoot = tempDir("voice-practice-repo-");
execFileSync("git", ["init", "-q", repoRoot]);

/** A real agent answering to `name`, as the voice roster lists it. */
const realAgent = (name: string): SpokenName => ({
  key: `task:real-${name}`, name, kind: "session", taskId: `real-${name}`, sessionId: `sdk:real-${name}`,
  role: "", colorId: null, agent: "claude", state: "running",
});

let roster: SpokenName[] = [];
voiceStateStore.useRoster(() => roster);

interface Rig {
  registry: InstanceType<typeof Registry>;
  app: ReturnType<typeof buildApp>;
  created: CreateTaskInput[];
  /** Throw from `create` on this call (counting from 0). */
  failCreate: { at: number };
  /** Whether the fake supervisor accepts a stop. */
  stopAccepted: { value: boolean };
  /** Whether an accepted stop's drain fails, as the supervisor's does when the driver will not end. */
  drainFails: { value: boolean };
  /** While set, an accepted stop's drain waits for it: a start's sweep is held mid-way. */
  drainGate: { value: Promise<void> | null };
}

function rig(): Rig {
  const registry = new Registry();
  const created: CreateTaskInput[] = [];
  const failCreate = { at: Number.POSITIVE_INFINITY };
  const stopAccepted = { value: true };
  const drainFails = { value: false };
  const drainGate: Rig["drainGate"] = { value: null };
  const update = (id: string, patch: Partial<Task>): Task | undefined => {
    const task = registry.getTask(id);
    if (!task) return undefined;
    const next = { ...task, ...patch };
    registry.upsertTask(next);
    return next;
  };
  const tasks = {
    create(input: CreateTaskInput) {
      if (created.length === failCreate.at) throw new Error("the task store refused the write");
      created.push(input);
      const task = mkTask({
        id: `practice-${created.length}`, title: input.title, intent: input.intent, kind: input.kind,
        labels: input.labels ?? [], callSign: input.callSign ?? null, repoRoot: input.repoRoot, status: "backlog",
      });
      registry.upsertTask(task);
      return task;
    },
    get: (id: string) => registry.getTask(id),
    async cancel(id: string) {
      update(id, { status: "cancelled" });
      return { ok: true as const };
    },
    async complete(id: string, outcome: string) {
      return update(id, { status: "done", outcome });
    },
  } as unknown as TaskManager;
  const sdkSessions = {
    handleFor: () => ({}),
    // The supervisor's own first step: an accepted stop marks the session stopping.
    requestStop: (id: string) => stopAccepted.value && registry.markSessionStopping(id) !== null,
    // The drain an accepted stop started. A failed one restores the session, as the supervisor does.
    async stop(id: string) {
      if (drainGate.value) await drainGate.value;
      if (drainFails.value) {
        registry.restoreSessionAfterStopFailure(id, { state: "idle", stateConfirmed: true, activity: null, lastActivity: Date.now() });
        throw new Error("the driver did not end");
      }
      registry.applyDriverEvent(id, { kind: "exited", reason: "stopped", resumable: false });
    },
  } as unknown as SdkSupervisor;
  const app = buildApp({ registry, reviews: {} as never, tasks, queues: {} as never, sdkSessions });
  return { registry, app, created, failCreate, stopAccepted, drainFails, drainGate };
}

const post = (app: Rig["app"], path: string, body?: unknown) => app.request(path, {
  method: "POST",
  headers: { host: "127.0.0.1:7317", ...(body === undefined ? {} : { "content-type": "application/json" }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const start = (app: Rig["app"]) => post(app, "/api/tours/voice-practice/start", { repoRoot });
const stop = (app: Rig["app"], taskIds?: string[]) => post(app, "/api/tours/voice-practice/stop", taskIds && { taskIds });

/** A practice Echo an earlier run launched, still running in an embedded session. */
function earlierEcho(registry: Rig["registry"], id = "earlier-echo", callSign = "Echo"): Task {
  const session = registry.registerSdkSession({ id: `sdk:${id}`, agent: "claude", name: callSign, cwd: repoRoot });
  const task = mkTask({
    id, title: VOICE_PRACTICE_TITLES.agent, intent: voicePracticeIntent("agent", callSign),
    labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL], callSign, kind: "chat", status: "running", sessionId: session.id,
  });
  registry.upsertTask(task);
  return task;
}

beforeEach(() => {
  roster = [];
  // Each rig's registry loads the stored tasks: start every test from none.
  openDb().exec("DELETE FROM tasks");
});

test("start launches Echo and Nova, skipping a call sign a real agent already answers to", async () => {
  const { app, created } = rig();
  roster = [realAgent("Echo")];
  const response = await start(app);
  assert.equal(response.status, 200);
  const body = await response.json() as { agents: { role: string; callSign: string }[] };
  assert.deepEqual(body.agents.map((agent) => [agent.role, agent.callSign]), [["agent", "Pixel"], ["absent", "Nova"]]);
  assert.deepEqual(created.map((input) => input.callSign), ["Pixel", "Nova"]);
});

test("start refuses with 409 and creates nothing when every practice call sign is taken", async () => {
  const { app, created } = rig();
  roster = VOICE_PRACTICE_CALL_SIGNS.agent.map(realAgent);
  const response = await start(app);
  assert.equal(response.status, 409);
  assert.match((await response.json() as { error: string }).error, /Every practice call sign is already taken/);
  assert.deepEqual(created, []);
});

test("a start that cannot pick the second call sign closes the agent it already launched", async () => {
  const { app, created, registry } = rig();
  roster = VOICE_PRACTICE_CALL_SIGNS.absent.map(realAgent);
  const response = await start(app);
  assert.equal(response.status, 409);
  assert.deepEqual(created.map((input) => input.callSign), ["Echo"]);
  const echo = registry.getTask("practice-1");
  assert.equal(echo?.status, "done", "the launched agent was cancelled, then closed with the recipe's outcome");
  assert.ok(echo?.outcome);
});

test("a start whose second create throws answers 500 and closes the first agent", async () => {
  const { app, created, failCreate, registry } = rig();
  failCreate.at = 1;
  const response = await start(app);
  assert.equal(response.status, 500);
  assert.match((await response.json() as { error: string }).error, /the task store refused the write/);
  assert.equal(created.length, 1);
  assert.equal(registry.getTask("practice-1")?.status, "done");
});

test("stop counts only the agents it closed", async () => {
  const { app, registry } = rig();
  earlierEcho(registry);
  const response = await stop(app);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, closed: 1 });
  assert.equal(registry.getTask("earlier-echo")?.status, "done");

  const again = await stop(app);
  assert.deepEqual(await again.json(), { ok: true, closed: 0 }, "nothing is left to close");
});

test("an agent whose session will not stop is reported by stop and blocks the next start until it stops", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const { app, created, registry, stopAccepted } = rig();
  earlierEcho(registry);
  stopAccepted.value = false;

  const stopped = await stop(app);
  assert.equal(stopped.status, 500);
  const body = await stopped.json() as { ok: boolean; closed: number; failed: { taskId: string; callSign: string; error: string }[]; error: string };
  assert.equal(body.ok, false);
  assert.equal(body.closed, 0);
  assert.deepEqual(body.failed.map((agent) => [agent.taskId, agent.callSign]), [["earlier-echo", "Echo"]]);
  assert.match(body.failed[0]!.error, /session could not be closed/);
  assert.match(body.error, /Could not close Echo/);
  assert.equal(warn.mock.callCount(), 1, "the failure is logged, since the closing page cannot show it");
  // Closing recorded the outcome before the stop failed: the task is done, its session still runs.
  assert.equal(registry.getTask("earlier-echo")?.status, "done");
  assert.notEqual(registry.getSession("sdk:earlier-echo")?.state, "exited");

  const refused = await start(app);
  assert.equal(refused.status, 409);
  assert.match((await refused.json() as { error: string }).error, /^Echo from an earlier practice run could not be closed/);
  assert.equal(created.length, 0, "no second Echo launches beside the one still running");

  stopAccepted.value = true;
  const started = await start(app);
  assert.equal(started.status, 200);
  assert.deepEqual(created.map((input) => input.callSign), ["Echo", "Nova"]);
});

test("stop counts an agent closed only once its session has ended, and reports a stop whose drain failed", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { app, registry, drainFails } = rig();
  earlierEcho(registry);
  drainFails.value = true;
  const failed = await stop(app);
  assert.equal(failed.status, 500);
  const body = await failed.json() as { closed: number; failed: { callSign: string; error: string }[] };
  assert.equal(body.closed, 0, "an accepted stop is not a closed agent");
  assert.match(body.failed[0]!.error, /could not be stopped: the driver did not end/);
  assert.equal(registry.getSession("sdk:earlier-echo")?.state, "idle", "the supervisor restored the session");

  drainFails.value = false;
  const retried = await stop(app);
  assert.deepEqual(await retried.json(), { ok: true, closed: 1 });
  assert.equal(registry.getSession("sdk:earlier-echo")?.state, "exited");
});

test("a page's stop closes only the agents it names, leaving another window's newer run alone", async () => {
  const { app, registry } = rig();
  earlierEcho(registry, "first-echo", "Echo");
  earlierEcho(registry, "second-echo", "Pixel");
  const scoped = await stop(app, ["first-echo"]);
  assert.deepEqual(await scoped.json(), { ok: true, closed: 1 });
  assert.equal(registry.getTask("first-echo")?.status, "done");
  assert.equal(registry.getTask("second-echo")?.status, "running");
  // A body naming something else is refused before anything closes, and so is one that cannot be
  // parsed: neither is taken for the bodiless sweep.
  assert.equal((await post(app, "/api/tours/voice-practice/stop", { taskIds: [] })).status, 400);
  const garbled = await app.request("/api/tours/voice-practice/stop", {
    method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "application/json" }, body: "{\"taskIds\": [",
  });
  assert.equal(garbled.status, 400);
  assert.equal(registry.getTask("second-echo")?.status, "running");
  // Without a body, every practice agent still open closes.
  assert.deepEqual(await (await stop(app)).json(), { ok: true, closed: 1 });
  assert.equal(registry.getTask("second-echo")?.status, "done");
});

const startRun = (app: Rig["app"], runId: string) => post(app, "/api/tours/voice-practice/start", { repoRoot, runId });
const stopRun = (app: Rig["app"], runId: string) => post(app, "/api/tours/voice-practice/stop", { runId });

test("a stop that names only the page's run closes what its start launched, and one that overtakes its start launches nothing", async () => {
  const { app, registry, created } = rig();
  const started = await startRun(app, "run-a");
  const { agents } = await started.json() as { agents: { taskId: string }[] };
  assert.equal(agents.length, 2);
  // The page left before it read the answer, so it knows only its run.
  assert.deepEqual(await (await stopRun(app, "run-a")).json(), { ok: true, closed: 2 });
  for (const agent of agents) assert.equal(registry.getTask(agent.taskId)?.status, "done");

  assert.deepEqual(await (await stopRun(app, "run-b")).json(), { ok: true, closed: 0 });
  const refused = await startRun(app, "run-b");
  assert.equal(refused.status, 409);
  assert.match((await refused.json() as { error: string }).error, /closed before its agents started/);
  assert.equal(created.length, 2, "the overtaken start launched nothing");
});

test("a page that leaves while its start is still sweeping an earlier run launches nothing", async () => {
  const { app, registry, created, drainGate } = rig();
  earlierEcho(registry);
  let release!: () => void;
  drainGate.value = new Promise<void>((resolve) => { release = resolve; });
  const starting = startRun(app, "leaving");
  for (let turn = 0; registry.getSession("sdk:earlier-echo")?.state !== "stopping"; turn++) {
    assert.ok(turn < 1_000, "the start reaches its sweep");
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(await (await stopRun(app, "leaving")).json(), { ok: true, closed: 0 }, "nothing of this run exists yet");
  drainGate.value = null;
  release();
  const refused = await starting;
  assert.equal(refused.status, 409);
  assert.match((await refused.json() as { error: string }).error, /closed before its agents started/);
  assert.equal(created.length, 0);
  assert.equal(registry.getSession("sdk:earlier-echo")?.state, "exited", "the sweep still closed the earlier run");
});

test("a start still under way keeps its run however many other runs arrive, so its page's stop still reaches it", async () => {
  const { app, registry, created, drainGate } = rig();
  earlierEcho(registry);
  let release!: () => void;
  drainGate.value = new Promise<void>((resolve) => { release = resolve; });
  const starting = startRun(app, "held");
  for (let turn = 0; registry.getSession("sdk:earlier-echo")?.state !== "stopping"; turn++) {
    assert.ok(turn < 1_000, "the start reaches its sweep");
    await new Promise((resolve) => setImmediate(resolve));
  }
  // More pages that left before they started than the daemon keeps runs for.
  for (let other = 0; other < 40; other++) assert.equal((await stopRun(app, `other-${other}`)).status, 200);
  assert.deepEqual(await (await stopRun(app, "held")).json(), { ok: true, closed: 0 });
  drainGate.value = null;
  release();
  assert.equal((await starting).status, 409);
  assert.equal(created.length, 0, "the stopped run launched nothing");
});

test("a run keeps the agents a stop could not close, so a retry that names only the run closes them", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { app, registry, stopAccepted } = rig();
  const { agents } = await (await startRun(app, "stuck")).json() as { agents: { taskId: string; callSign: string }[] };
  const echo = agents.find((agent) => agent.callSign === "Echo")!;
  // Echo's session is running and will not stop yet.
  const session = registry.registerSdkSession({ id: "sdk:stuck-echo", agent: "claude", name: "Echo", cwd: repoRoot });
  registry.upsertTask({ ...registry.getTask(echo.taskId)!, status: "running", sessionId: session.id });
  stopAccepted.value = false;
  const failed = await stopRun(app, "stuck");
  assert.equal(failed.status, 500);
  assert.deepEqual((await failed.json() as { failed: { taskId: string }[] }).failed.map((agent) => agent.taskId), [echo.taskId]);

  stopAccepted.value = true;
  assert.deepEqual(await (await stopRun(app, "stuck")).json(), { ok: true, closed: 1 });
  assert.equal(registry.getSession(session.id)?.state, "exited");
  assert.deepEqual(await (await stopRun(app, "stuck")).json(), { ok: true, closed: 0 }, "nothing of the run is left");
});
