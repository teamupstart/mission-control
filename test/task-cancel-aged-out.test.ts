import assert from "node:assert/strict";
import { after, test } from "node:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "../src/shared/types.ts";
import type { TaskArchiveGate } from "../src/server/tasks.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-cancel-aged-out-");
const repoDir = join(home, "repo");
mkdirSync(repoDir, { recursive: true });
const repoRoot = realpathSync(repoDir);
process.env.MISSION_HOME = home;

const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { closeDb, getTask, openDb, upsertTask } = await import("../src/server/db.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const dashboardHeaders = { host: "127.0.0.1:7317", "content-type": "application/json" };

function buildHarness(archives?: TaskArchiveGate) {
  const registry = new Registry();
  const tasks = new TaskManager(registry, undefined, undefined, undefined, archives);
  const queues = new QueueManager(registry);
  const workflows = new WorkflowManager(registry);
  const reviews = new ReviewManager(registry);
  const app = buildApp({ registry, tasks, queues, workflows, reviews });
  const token = ensureToken();

  function seedAgedOutFailedTask(overrides: Partial<Task> = {}): Task {
    const seed = tasks.create({
      repoRoot,
      title: "Seed task",
      intent: "Seed task",
      kind: "ship",
      agent: "claude",
      backlog: true,
    });
    const id = overrides.id ?? randomUUID();
    const row: Task = {
      ...getTask(seed.id)!,
      id,
      title: "Aged out sessionless failed task",
      status: "failed",
      sessionId: null,
      error: "the agent's session did not survive a restart",
      worktreePath: null,
      branch: null,
      provider: null,
      worktreeLeaseId: null,
      baseSha: null,
      homeName: null,
      homeBackend: null,
      terminalResourceId: null,
      completedAt: null,
      ...overrides,
    };
    upsertTask(row);
    assert.equal(registry.getTask(id), undefined, "fixture task must be outside the live Registry");
    assert.equal(getTask(id)?.status, row.status, "fixture task must exist in durable SQLite");
    return row;
  }

  return { registry, tasks, workflows, app, token, seedAgedOutFailedTask };
}

test("aged-out sessionless failed tasks can be cancelled through both MCP and dashboard routes while keeping their records", async (t) => {
  const h = buildHarness();
  t.after(() => h.workflows.stop());

  const mcpTask = h.seedAgedOutFailedTask({ title: "Aged out MCP failure" });
  const dashTask = h.seedAgedOutFailedTask({ title: "Aged out dashboard failure" });

  const cancelledEvents: string[] = [];
  h.registry.on("event", (event) => {
    if (event.type === "task_upsert" && event.task.status === "cancelled") {
      cancelledEvents.push(event.task.id);
    }
  });

  // Both routes still return 404 for genuinely missing tasks.
  const missingMcp = await h.app.request("/mcp/tasks/cancel", {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": h.token },
    body: JSON.stringify({ taskId: "does-not-exist" }),
  });
  assert.equal(missingMcp.status, 404);
  assert.deepEqual(await missingMcp.json(), { ok: false, error: "no such task" });

  const missingDash = await h.app.request("/api/tasks/does-not-exist/cancel", {
    method: "POST",
    headers: dashboardHeaders,
  });
  assert.equal(missingDash.status, 404);
  assert.deepEqual(await missingDash.json(), { ok: false, error: "no such task" });

  // Cancel through the MCP route.
  const mcpRes = await h.app.request("/mcp/tasks/cancel", {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": h.token },
    body: JSON.stringify({ taskId: mcpTask.id }),
  });
  assert.equal(mcpRes.status, 200);
  assert.deepEqual(await mcpRes.json(), { ok: true });
  const savedMcp = getTask(mcpTask.id);
  assert.ok(savedMcp, "MCP cancel preserves the durable task record");
  assert.equal(savedMcp.status, "cancelled");
  assert.equal(savedMcp.sessionId, null);
  assert.ok(savedMcp.completedAt !== null);

  // Cancel through the dashboard route.
  const dashRes = await h.app.request(`/api/tasks/${dashTask.id}/cancel`, {
    method: "POST",
    headers: dashboardHeaders,
  });
  assert.equal(dashRes.status, 200);
  assert.deepEqual(await dashRes.json(), { ok: true });
  const savedDash = getTask(dashTask.id);
  assert.ok(savedDash, "dashboard cancel preserves the durable task record");
  assert.equal(savedDash.status, "cancelled");
  assert.equal(savedDash.sessionId, null);
  assert.ok(savedDash.completedAt !== null);

  assert.ok(cancelledEvents.includes(mcpTask.id));
  assert.ok(cancelledEvents.includes(dashTask.id));
});

test("dashboard cancel route returns 409 for refusals and 404 only for missing tasks", async (t) => {
  let archiveReady = false;
  const h = buildHarness({
    ensureReady: async () => ({ ok: true }),
    settleBeforeCleanup: async () =>
      archiveReady ? { ok: true } : { ok: false, error: "archive unavailable" },
  });
  t.after(() => h.workflows.stop());

  const liveTask = h.tasks.create({
    repoRoot,
    title: "Live refused scout",
    intent: "Live refused scout",
    kind: "scout",
    agent: "claude",
    backlog: true,
  });
  const liveRefused = await h.app.request(`/api/tasks/${liveTask.id}/cancel`, {
    method: "POST",
    headers: dashboardHeaders,
  });
  assert.equal(liveRefused.status, 409);
  assert.match(((await liveRefused.json()) as { error?: string }).error ?? "", /archive unavailable/);

  const task = h.seedAgedOutFailedTask({ kind: "scout", title: "Refused aged-out scout" });

  const refused = await h.app.request(`/api/tasks/${task.id}/cancel`, {
    method: "POST",
    headers: dashboardHeaders,
  });
  assert.equal(refused.status, 409);
  const body = (await refused.json()) as { ok: boolean; error?: string };
  assert.equal(body.ok, false);
  assert.match(body.error ?? "", /archive unavailable/);
  assert.equal(getTask(task.id)?.status, "cancelled");

  archiveReady = true;
  const retried = await h.app.request(`/api/tasks/${task.id}/cancel`, {
    method: "POST",
    headers: dashboardHeaders,
  });
  assert.equal(retried.status, 200);
  assert.deepEqual(await retried.json(), { ok: true });
});

test("durable-only aged-out tasks honor cleanup reservation, managed-checkout, and managed-episode guards on cancel", async (t) => {
  let releaseArchive!: () => void;
  let archiveEntered!: () => void;
  const entered = new Promise<void>((resolve) => { archiveEntered = resolve; });
  const gate = new Promise<void>((resolve) => { releaseArchive = resolve; });

  const h = buildHarness({
    ensureReady: async () => ({ ok: true }),
    settleBeforeCleanup: async (taskId) => {
      if (taskId === reservedTask.id) {
        archiveEntered();
        await gate;
      }
      return { ok: true };
    },
  });
  t.after(() => h.workflows.stop());

  // 1. In-flight cleanup reservation refuses a concurrent cancel with 409.
  const reservedTask = h.seedAgedOutFailedTask({ title: "Reserved aged-out task" });
  const firstCancel = h.app.request(`/api/tasks/${reservedTask.id}/cancel`, {
    method: "POST",
    headers: dashboardHeaders,
  });
  const outcome = await Promise.race([
    entered.then(() => "entered" as const),
    Promise.resolve(firstCancel).then(async (res) => `exited:${res.status}:${await res.text()}`),
  ]);
  assert.equal(outcome, "entered", "first cancel must enter archive cleanup under reservation");
  const concurrent = await h.app.request(`/api/tasks/${reservedTask.id}/cancel`, {
    method: "POST",
    headers: dashboardHeaders,
  });
  assert.equal(concurrent.status, 409);
  assert.deepEqual(await concurrent.json(), {
    ok: false,
    error: "this task's resources are being cleaned up - try again in a moment",
  });
  releaseArchive();
  assert.equal((await firstCancel).status, 200);
  assert.equal(getTask(reservedTask.id)?.status, "cancelled");

  // 2. Managed checkout hold refuses cancelling a durable-only task with 409.
  const heldPath = join(home, `held-worktree-${randomUUID()}`);
  const heldTask = h.seedAgedOutFailedTask({
    title: "Held checkout aged-out task",
    worktreePath: heldPath,
    branch: "harness/held-checkout",
    provider: "git",
  });
  const episodeId = `ep-${randomUUID()}`;
  const db = openDb();
  db.prepare(
    `INSERT INTO managed_episodes (id, session_id, task_id, source, name, grants, attachments, provenance, state)
     VALUES (?, ?, ?, '{}', ?, '[]', '[]', '{}', 'ending')`,
  ).run(episodeId, "sdk:held-session", heldTask.id, heldTask.title);
  db.prepare(
    `INSERT INTO managed_episode_checkouts (episode_id, repo_root, path, generation)
     VALUES (?, ?, ?, 'gen-1')`,
  ).run(episodeId, repoRoot, heldPath);

  const heldMcp = await h.app.request("/mcp/tasks/cancel", {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": h.token },
    body: JSON.stringify({ taskId: heldTask.id }),
  });
  assert.equal(heldMcp.status, 409);
  assert.deepEqual(await heldMcp.json(), {
    ok: false,
    error: "this task's resources are being cleaned up - try again in a moment",
  });
  assert.equal(getTask(heldTask.id)?.status, "failed", "managed checkout hold leaves the durable task untouched");

  const heldDash = await h.app.request(`/api/tasks/${heldTask.id}/cancel`, {
    method: "POST",
    headers: dashboardHeaders,
  });
  assert.equal(heldDash.status, 409);
  assert.equal(getTask(heldTask.id)?.status, "failed");

  // 3. Active managed episode (even without a worktree checkout row) refuses cancel on a durable-only task.
  const epTaskSession = `sdk:ep-${randomUUID()}`;
  const epTask = h.seedAgedOutFailedTask({
    title: "Managed episode aged-out task",
    sessionId: epTaskSession,
  });
  const activeEpisodeId = `ep-${randomUUID()}`;
  db.prepare(
    `INSERT INTO managed_episodes (id, session_id, task_id, source, name, grants, attachments, provenance, state)
     VALUES (?, ?, ?, '{}', ?, '[]', '[]', '{}', 'live')`,
  ).run(activeEpisodeId, epTaskSession, epTask.id, epTask.title);
  db.prepare(
    `INSERT INTO task_work_episode_bindings (task_id, episode_id, session_id, agent_session_id, bound_at, updated_at)
     VALUES (?, ?, ?, 'native-ep', 1, 1)`,
  ).run(epTask.id, activeEpisodeId, epTaskSession);

  const epCancel = await h.app.request(`/api/tasks/${epTask.id}/cancel`, {
    method: "POST",
    headers: dashboardHeaders,
  });
  assert.equal(epCancel.status, 409);
  assert.equal(getTask(epTask.id)?.status, "failed", "live managed episode leaves the durable task untouched");
});

test("cancelReserved re-reads durable SQLite changes landed during async awaits on an aged-out task", async (t) => {
  const h = buildHarness({
    ensureReady: async () => ({ ok: true }),
    settleBeforeCleanup: async (taskId) => {
      // Simulate a durable-only annotation write landing while archive settlement awaits.
      openDb().prepare("UPDATE tasks SET labels = ? WHERE id = ?").run(JSON.stringify(["kept-during-cancel"]), taskId);
      return { ok: true };
    },
  });
  t.after(() => h.workflows.stop());

  const task = h.seedAgedOutFailedTask({ title: "Updated during cancel", labels: [] });
  const res = await h.tasks.cancel(task.id);
  assert.deepEqual(res, { ok: true });
  const saved = getTask(task.id);
  assert.equal(saved?.status, "cancelled");
  assert.deepEqual(saved?.labels, ["kept-during-cancel"]);
});

test("cancel refuses both in-memory and aged-out done tasks with 409 without overwriting their status", async (t) => {
  const h = buildHarness();
  t.after(() => h.workflows.stop());

  const liveDoneSeed = h.tasks.create({
    repoRoot,
    title: "Live done task",
    intent: "Shipped recently",
    kind: "ship",
    agent: "claude",
    backlog: true,
  });
  const liveDone: Task = {
    ...getTask(liveDoneSeed.id)!,
    status: "done",
    outcome: "merged PR #100",
    completedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
  h.registry.upsertTask(liveDone);
  assert.ok(h.registry.getTask(liveDone.id), "live done task is held in Registry");

  const agedDone = h.seedAgedOutFailedTask({
    title: "Aged out done task",
    status: "done",
    error: null,
    outcome: "merged PR #42",
    completedAt: 1_600_000_000_000,
    updatedAt: 1_600_000_000_000,
  });

  for (const doneTask of [liveDone, agedDone]) {
    const before = getTask(doneTask.id);
    const mcpRes = await h.app.request("/mcp/tasks/cancel", {
      method: "POST",
      headers: { "content-type": "application/json", "x-harness-token": h.token },
      body: JSON.stringify({ taskId: doneTask.id }),
    });
    assert.equal(mcpRes.status, 409);
    assert.deepEqual(await mcpRes.json(), {
      ok: false,
      error: "task is done and cannot be cancelled",
    });

    const dashRes = await h.app.request(`/api/tasks/${doneTask.id}/cancel`, {
      method: "POST",
      headers: dashboardHeaders,
    });
    assert.equal(dashRes.status, 409);
    assert.deepEqual(await dashRes.json(), {
      ok: false,
      error: "task is done and cannot be cancelled",
    });

    assert.deepEqual(getTask(doneTask.id), before, "refused cancel leaves done task untouched");
  }
});
