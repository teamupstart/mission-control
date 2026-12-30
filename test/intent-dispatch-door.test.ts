// `mctl`'s door to a task's intent: GET and POST /dispatch/tasks/:taskId/intent
// (docs/plans/editable-intent, phase 1, contract C10). Behind `headless-mode` and
// `editable-intent`; the command line only, logged with actor and surface `mctl`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { tempDir } from "./temp-root.mjs";

const home = realpathSync(tempDir("mission-intent-dispatch-door-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb, openDb, loadSessionIntentChanges } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { bindIntentNoticeOutbox } = await import("../src/server/intent/notice.ts");
const { HomeDispatchIntentAdoptResultSchema, HomeDispatchIntentEditResultSchema, HomeDispatchIntentReadSchema } = await import("../src/shared/home-dispatch.ts");
const { mkTask, mkMuxHandle } = await import("./helpers/session-fixture.ts");
const { seedGoal } = await import("./helpers/goal-seed.ts");

after(() => {
  bindIntentNoticeOutbox(null);
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
const registry = new Registry();
const app = buildApp({
  registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry),
  workflowRouter: createTestWorkflowRouter(),
});
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "content-type": "application/json" };
const cliHeaders = { ...headers, "x-harness-surface": "cli" };
const sent: string[] = [];
bindIntentNoticeOutbox({ submitIntentNotice: (_id, text) => (sent.push(text), { ok: true }) });

const setFlag = (id: string, enabled: boolean) =>
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id, enabled }).ok, true);
beforeEach(() => {
  setFlag("headless-mode", true);
  setFlag("editable-intent", true);
});

const repo = join(home, "repo");
mkdirSync(repo, { recursive: true });
execFileSync("git", ["init", "-q", repo]);

/** A running task with a live session whose intent is "Ship the parser". */
function workerTask(id: string): string {
  const sessionId = `w-${id}`;
  registry.applyDiscovery([{
    syntheticId: sessionId, agent: "claude", name: sessionId, nameSource: "process", cwd: join(home, "worker", id), gitBranch: "feature",
    pid: 1, tty: "ttys1", terminals: [mkMuxHandle({ session: sessionId, windowName: "w", windowIndex: 0, paneId: `%${id.length}` })],
    startedAt: 0,
  } as DiscoveredSession]);
  registry.upsertTask(mkTask({ id, title: id, status: "running", kind: "ship", repoRoot: repo, sessionId, createdAt: 1_000, updatedAt: 1_000 }));
  openDb().prepare(`UPDATE tasks SET origin_surface = 'mctl', origin_repo = ? WHERE id = ?`).run(repo, id);
  seedGoal(registry, sessionId, {
    objective: "Ship the parser", text: "Ship the parser", source: "model", relationship: "initial",
    objectiveVersion: 1, promptRevision: 1, resolvedPromptRevision: 1, pendingPrompts: [],
  });
  return sessionId;
}

const path = (taskId: string) => `/dispatch/tasks/${taskId}/intent?repo=${encodeURIComponent(repo)}`;

test("mctl reads and edits a task's intent, and the change is logged as mctl", async () => {
  const sessionId = workerTask("door-ok");
  const read = await app.request(path("door-ok"), { headers: cliHeaders });
  assert.equal(read.status, 200, await read.clone().text());
  const body = HomeDispatchIntentReadSchema.parse(await read.json());
  assert.equal(body.goal.objective, "Ship the parser");
  assert.deepEqual(body.runs, [], "a task with no workflow run lists none");

  const edit = await app.request(path("door-ok"), {
    method: "POST", headers: cliHeaders, body: JSON.stringify({ objective: "Ship the parser and docs", expectedObjectiveVersion: 1 }),
  });
  assert.equal(edit.status, 200, await edit.clone().text());
  const result = HomeDispatchIntentEditResultSchema.parse(await edit.json());
  assert.equal(result.goal.objectiveVersion, 2);
  assert.equal(result.notice, "sent");
  const row = loadSessionIntentChanges(noteKeyFor(registry.getSession(sessionId)!))[0]!;
  assert.deepEqual([row.origin, row.actor, row.surface, row.clicked], ["operator_edit", "mctl", "mctl", true]);
  assert.equal(sent.length, 1, "the session hears about it");
});

test("a home session is refused, and with either flag off the door is closed", async () => {
  workerTask("door-refused");
  const homeCaller = await app.request(path("door-refused"), { headers });
  assert.equal(homeCaller.status, 403);
  const homeEdit = await app.request(path("door-refused"), {
    method: "POST", headers, body: JSON.stringify({ objective: "Ship nothing", expectedObjectiveVersion: 1 }),
  });
  assert.equal(homeEdit.status, 403);

  setFlag("editable-intent", false);
  assert.equal((await app.request(path("door-refused"), { headers: cliHeaders })).status, 404);
  setFlag("editable-intent", true);
  setFlag("headless-mode", false);
  assert.equal((await app.request(path("door-refused"), { headers: cliHeaders })).status, 404);
});

test("mctl applies the task's intent to its runs as mctl, through the same gate", async () => {
  // Editable intent, phase 3: the run side is the manager's (`adoptIntentForSession`, covered in
  // workflow-run-intent-snapshot.test.ts); the door only gates, parses and passes it on.
  const sessionId = workerTask("door-adopt");
  const calls: unknown[] = [];
  const adoption = { sequence: 1, objectiveVersion: 1, changeId: 7, actor: "mctl", surface: "mctl", afterRound: 2, createdAt: 5 };
  const adoptApp = buildApp({
    registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry),
    workflowRouter: createTestWorkflowRouter(),
    workflows: {
      localPlanPublication: () => null,
      adoptIntentForSession: (id: string, version: number, by: unknown) => {
        calls.push([id, version, by]);
        return version === 1
          ? { ok: true, adoptions: [{ runId: "run-1", adoption }] }
          : { ok: false, status: 409, error: "The intent changed since you opened it. Review the current version and try again." };
      },
    } as never,
  });
  const adopt = (body: unknown, h: Record<string, string> = cliHeaders) =>
    adoptApp.request(`/dispatch/tasks/door-adopt/adopt-intent?repo=${encodeURIComponent(repo)}`, {
      method: "POST", headers: h, body: JSON.stringify(body),
    });

  const ok = await adopt({ expectedObjectiveVersion: 1 });
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.deepEqual(HomeDispatchIntentAdoptResultSchema.parse(await ok.json()), { adoptions: [{ runId: "run-1", adoption }] });
  assert.deepEqual(calls, [[sessionId, 1, { actor: "mctl", surface: "mctl" }]]);
  assert.equal((await adopt({ expectedObjectiveVersion: 4 })).status, 409);
  assert.equal((await adopt({ expectedObjectiveVersion: 1, intentClick: "5c1d7e2a-9b3f-4a61-8d2e-7f0a1b2c3d4e" })).status, 400,
    "the command line has no desktop click to offer");
  assert.equal((await adopt({ expectedObjectiveVersion: 1 }, headers)).status, 403, "a home session is refused");
  setFlag("editable-intent", false);
  assert.equal((await adopt({ expectedObjectiveVersion: 1 })).status, 404);
  assert.equal(calls.length, 2);
});

for (const [kind, origin] of [
  ["a dashboard task", (id: string) => openDb().prepare(`UPDATE tasks SET origin_surface = NULL, origin_repo = NULL WHERE id = ?`).run(id)],
  ["another repository's task", (id: string) => openDb().prepare(`UPDATE tasks SET origin_repo = ? WHERE id = ?`).run(join(home, "elsewhere"), id)],
] as const) test(`mctl can neither read nor edit ${kind}, and a refused edit writes nothing`, async () => {
  const id = `door-scope-${kind.split(" ")[1]}`;
  const sessionId = workerTask(id);
  origin(id);
  const before = structuredClone(registry.getGoal(sessionId)!);
  const key = noteKeyFor(registry.getSession(sessionId)!);
  const rowsBefore = loadSessionIntentChanges(key).length;
  const noticesBefore = sent.length;

  assert.equal((await app.request(path(id), { headers: cliHeaders })).status, 403);
  const edit = await app.request(path(id), {
    method: "POST", headers: cliHeaders, body: JSON.stringify({ objective: "Ship nothing", expectedObjectiveVersion: 1 }),
  });
  assert.equal(edit.status, 403);
  assert.deepEqual(registry.getGoal(sessionId), before, "no edit");
  assert.equal(loadSessionIntentChanges(key).length, rowsBefore, "no log row");
  assert.equal(sent.length, noticesBefore, "no notice");
});
