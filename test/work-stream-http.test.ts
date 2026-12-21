import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { WORK_STREAMS_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { REPO_PALETTE } from "../src/shared/repo-palette.ts";
import type { Task, TaskStatus } from "../src/shared/types.ts";
import type {
  WorkStreamDetail,
  WorkStreamPage,
  WorkStreamTaskHistoryPage,
} from "../src/shared/work-stream.ts";
import type { QueueManager } from "../src/server/queue.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-work-stream-http-home-");
const repos = tempDir("mission-work-stream-http-repos-");
process.env.MISSION_HOME = home;
process.env.HARNESS_WORKSPACE_DIRS = repos;
process.env.HARNESS_REPOS_CACHE_MS = "0";

const db = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { WorkStreamManager, mintWorkStreamId } = await import("../src/server/work-streams/index.ts");
const { insertWorkStreamRow, getWorkStreamRow } = await import("../src/server/work-streams/store.ts");
const { EnsembleStore, clearEnsembleTables } = await import("../src/server/ensembles/store.ts");
const { singleWavePlan, runInsert } = await import("./ensemble-fixture.ts");

const repoA = (() => {
  const dir = join(repos, "repo-http-a");
  execFileSync("mkdir", ["-p", dir]);
  execFileSync("git", ["-C", dir, "init", "-q"]);
  return realpathSync(dir);
})();

const repoB = (() => {
  const dir = join(repos, "repo-http-b");
  execFileSync("mkdir", ["-p", dir]);
  execFileSync("git", ["-C", dir, "init", "-q"]);
  return realpathSync(dir);
})();

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
  rmSync(repos, { recursive: true, force: true });
});

function setFlag(enabled: boolean): void {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: WORK_STREAMS_FLAG_ID, enabled }).ok, true);
}

function setup() {
  const d = db.openDb();
  clearEnsembleTables(d);
  d.exec("DELETE FROM task_repos; DELETE FROM tasks; DELETE FROM work_streams;");
  const registry = new Registry();
  const ws = new WorkStreamManager(registry);
  registry.setWorkStreams(ws);
  const tasks = new TaskManager(registry);
  tasks.setWorkStreams(ws);
  const app = buildApp({ registry, reviews: {} as ReviewManager, tasks, queues: {} as QueueManager, workStreams: ws });
  return { registry, ws, tasks, app };
}

const OP_HEADERS = { host: "127.0.0.1:7317" };

function req(
  app: ReturnType<typeof buildApp>,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", OP_HEADERS.host);
  return Promise.resolve(app.request(path, { ...init, headers }));
}

function seedTask(
  registry: InstanceType<typeof Registry>,
  streamId: string | null,
  status: TaskStatus,
  over: Partial<Task> = {},
): Task {
  const now = Date.now();
  const task: Task = {
    id: randomUUID(),
    workUnitId: null,
    workStreamId: streamId,
    title: `Task ${randomUUID().slice(0, 6)}`,
    intent: "Test task",
    kind: "ship",
    agent: "claude",
    priority: null,
    labels: [],
    dependencies: [],
    backlogRank: status === "backlog" ? 1000 : null,
    enabled: true,
    model: null,
    effort: null,
    advisorModel: null,
    personaId: null,
    workflowId: null,
    source: null,
    sourceParent: null,
    pipelineRun: null,
    repoRoot: repoA,
    worktreePath: null,
    branch: null,
    provider: null,
    worktreeLeaseId: null,
    baseSha: null,
    extraRepos: [],
    homeName: null,
    terminalResourceId: null,
    sessionId: null,
    scheduleId: null,
    scheduleOccurrenceId: null,
    scheduledFor: null,
    status,
    outcome: status === "done" ? "done" : null,
    outcomeUrl: null,
    error: status === "failed" ? "failed reason" : null,
    automaticCleanup: null,
    createdAt: now,
    updatedAt: now,
    dispatchedAt: status === "backlog" ? null : now,
    completedAt: status === "done" || status === "failed" || status === "cancelled" ? now : null,
    ...over,
  };
  registry.upsertTask(task);
  return task;
}

test("feature gate, operator authorization, CRUD, archived name guidance, delete refusals (history + references), and 50-open cap", async () => {
  setFlag(false);
  const { registry, ws, app } = setup();
  try {
    // 1. Flag off -> 404 on every /api/work-streams route
    const offList = await req(app, "/api/work-streams");
    assert.equal(offList.status, 404);
    const offCreate = await req(app, "/api/work-streams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Payments", color: REPO_PALETTE[0] }),
    });
    assert.equal(offCreate.status, 404);

    setFlag(true);
    ws.handleFeatureFlagChanged();

    // 2. Non-operator (MCP token) caller is refused on all stream mutations and task moves
    const tokenHeaders = { host: OP_HEADERS.host, "content-type": "application/json", "x-harness-token": ensureToken() };
    const agentCreate = await req(app, "/api/work-streams", {
      method: "POST",
      headers: tokenHeaders,
      body: JSON.stringify({ name: "Agent Stream", color: REPO_PALETTE[0] }),
    });
    assert.equal(agentCreate.status, 403);

    // 3. Operator create, update, duplicate refusal, reserved Default refusal
    const createRes = await req(app, "/api/work-streams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "  Payments v2  ", color: REPO_PALETTE[0] }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { ok: true; stream: { id: string; name: string } };
    assert.equal(created.stream.name, "Payments v2");

    // Agent task move via /api/tasks/:id/update refused 403
    const t0 = seedTask(registry, null, "backlog");
    const agentMove = await req(app, `/api/tasks/${t0.id}/update`, {
      method: "POST",
      headers: tokenHeaders,
      body: JSON.stringify({ workStreamId: created.stream.id }),
    });
    assert.equal(agentMove.status, 403);

    // Duplicate open name refused
    const dupRes = await req(app, "/api/work-streams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "payments v2", color: REPO_PALETTE[1] }),
    });
    assert.equal(dupRes.status, 409);

    // Reserved Default refused
    const defRes = await req(app, "/api/work-streams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Default", color: REPO_PALETTE[1] }),
    });
    assert.equal(defRes.status, 400);

    // 4. Delete refusals: referenced (View 17 Option A) vs has_history vs clean delete
    ws.setReferenceChecker((_d, streamId) =>
      streamId === created.stream.id
        ? [
            { kind: "schedule", id: "sched-1", name: "Nightly billing audit", state: "paused" },
            { kind: "task_source", id: "src-1", name: "GitHub: billing-issues", state: "disabled" },
          ]
        : [],
    );
    const refDelete = await req(app, `/api/work-streams/${created.stream.id}`, { method: "DELETE" });
    assert.equal(refDelete.status, 409);
    const refBody = (await refDelete.json()) as { ok: false; reason: string; references: Array<{ kind: string; name: string; state: string }> };
    assert.equal(refBody.reason, "referenced");
    assert.equal(refBody.references.length, 2);
    assert.equal(refBody.references[0]!.state, "paused");
    assert.equal(refBody.references[1]!.state, "disabled");

    // Clear reference checker -> clean delete succeeds when never used
    ws.setReferenceChecker(() => []);
    const cleanDelete = await req(app, `/api/work-streams/${created.stream.id}`, { method: "DELETE" });
    assert.equal(cleanDelete.status, 200);
    assert.equal((await req(app, `/api/work-streams/${created.stream.id}`)).status, 404);

    // Stream referenced by persisted Ensemble launch context (before any member task materializes) cannot be deleted
    const ensStreamRes = await req(app, "/api/work-streams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Ensemble Launch Stream", color: REPO_PALETTE[1] }),
    });
    assert.equal(ensStreamRes.status, 201);
    const ensStream = ((await ensStreamRes.json()) as { stream: { id: string } }).stream;
    const ensStore = new EnsembleStore(db.openDb());
    const { run: ensRun } = ensStore.createRun(
      runInsert(singleWavePlan(2), {
        sourceKey: `ws-del-guard-${randomUUID()}`,
        title: "Pre-materialization Ensemble",
        repoRoot: repoA,
        workStreamId: ensStream.id,
      }),
    );
    const ensDelete = await req(app, `/api/work-streams/${ensStream.id}`, { method: "DELETE" });
    assert.equal(ensDelete.status, 409);
    const ensDeleteBody = (await ensDelete.json()) as {
      ok: false;
      reason: string;
      references: Array<{ kind: string; id: string; name: string; state: string }>;
    };
    assert.equal(ensDeleteBody.reason, "referenced");
    assert.deepEqual(ensDeleteBody.references, [
      { kind: "ensemble", id: ensRun.id, name: "Pre-materialization Ensemble", state: "active" },
    ]);
    assert.ok(getWorkStreamRow(ensStream.id), "stream referenced by persisted Ensemble run must not be deleted");

    // Stream with history: even after task is moved away and deleted, delete returns structured `has_history`
    const histCreate = await req(app, "/api/work-streams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Has History", color: REPO_PALETTE[2] }),
    });
    const histStream = ((await histCreate.json()) as { stream: { id: string } }).stream;
    const ht = seedTask(registry, histStream.id, "done");
    registry.upsertTask({ ...ht, workStreamId: null, updatedAt: Date.now() + 1 });
    registry.removeTask(ht.id);

    const histDelete = await req(app, `/api/work-streams/${histStream.id}`, { method: "DELETE" });
    assert.equal(histDelete.status, 409);
    const histBody = (await histDelete.json()) as { ok: false; reason: string; firstTaskAt: number };
    assert.equal(histBody.reason, "has_history");
    assert.equal(typeof histBody.firstTaskAt, "number");

    // Complete -> archived name refusal guidance
    const detail = (await (await req(app, `/api/work-streams/${histStream.id}`)).json()) as WorkStreamDetail;
    const comp = await req(app, `/api/work-streams/${histStream.id}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: detail.completion.revision }),
    });
    assert.equal(comp.status, 200);

    const archivedNameRes = await req(app, "/api/work-streams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "HAS HISTORY", color: REPO_PALETTE[3] }),
    });
    assert.equal(archivedNameRes.status, 409);
    const archivedNameBody = (await archivedNameRes.json()) as { reason: string; error: string };
    assert.equal(archivedNameBody.reason, "archived_name");
    assert.match(archivedNameBody.error, /Reopen it or choose another name/);
  } finally {
    ws.dispose();
  }
});

test("pagination walks 105 open (50, 50, 5) and 21 archived (20, 1) without duplicates, rejects mismatched cursors, and serves GET /:id and GET /:id/tasks", async () => {
  setFlag(true);
  const { registry, ws, app } = setup();
  try {
    ws.reconcileOnStartup();
    const d = db.openDb();
    const openIds: string[] = [];
    const archivedIds: string[] = [];
    const base = 1_700_000_000_000;
    for (let i = 0; i < 105; i += 1) {
      const id = mintWorkStreamId(base + i * 10);
      openIds.push(id);
      insertWorkStreamRow(d, {
        id,
        name: `Open ${String(i).padStart(3, "0")}`,
        nameKey: `open ${String(i).padStart(3, "0")}`,
        color: REPO_PALETTE[i % REPO_PALETTE.length]!,
        status: "open",
        firstTaskAt: null,
        createdAt: base + i,
        archivedAt: null,
        updatedAt: base + i,
      });
    }
    for (let i = 0; i < 21; i += 1) {
      const id = mintWorkStreamId(base + 10_000 + i * 10);
      archivedIds.push(id);
      insertWorkStreamRow(d, {
        id,
        name: `Archived ${String(i).padStart(2, "0")}`,
        nameKey: `archived ${String(i).padStart(2, "0")}`,
        color: REPO_PALETTE[i % REPO_PALETTE.length]!,
        status: "archived",
        firstTaskAt: base + i,
        createdAt: base + i,
        archivedAt: base + 50_000 + i * 100,
        updatedAt: base + 50_000 + i * 100,
      });
    }

    // Manual create and manual reopen are both refused at >= 50 open
    const capCreate = await req(app, "/api/work-streams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Over Cap", color: REPO_PALETTE[0] }),
    });
    assert.equal(capCreate.status, 409);
    const capReopen = await req(app, `/api/work-streams/${archivedIds[0]}/reopen`, { method: "POST" });
    assert.equal(capReopen.status, 409);

    // Walk open pages: 50, 50, 5
    const seenOpen: string[] = [];
    let cursor: string | null = null;
    const openPageSizes: number[] = [];
    let firstOpenCursor = "";
    for (;;) {
      const url = cursor ? `/api/work-streams?status=open&cursor=${encodeURIComponent(cursor)}` : "/api/work-streams?status=open";
      const res = await req(app, url);
      assert.equal(res.status, 200);
      const page = (await res.json()) as WorkStreamPage;
      openPageSizes.push(page.streams.length);
      seenOpen.push(...page.streams.map((s) => s.id));
      if (!firstOpenCursor && page.nextCursor) firstOpenCursor = page.nextCursor;
      if (!page.nextCursor) break;
      assert.ok(page.nextCursor.length <= 256);
      cursor = page.nextCursor;
    }
    assert.deepEqual(openPageSizes, [50, 50, 5]);
    assert.equal(new Set(seenOpen).size, 105);
    assert.deepEqual(seenOpen, [...openIds].sort());

    // Mismatched cursor (open cursor sent to archived) rejected 400
    const badCursor = await req(app, `/api/work-streams?status=archived&cursor=${encodeURIComponent(firstOpenCursor)}`);
    assert.equal(badCursor.status, 400);

    // Walk archived pages: 20, 1
    const seenArchived: string[] = [];
    cursor = null;
    const archivedPageSizes: number[] = [];
    for (;;) {
      const url = cursor ? `/api/work-streams?status=archived&cursor=${encodeURIComponent(cursor)}` : "/api/work-streams?status=archived";
      const res = await req(app, url);
      assert.equal(res.status, 200);
      const page = (await res.json()) as WorkStreamPage;
      archivedPageSizes.push(page.streams.length);
      seenArchived.push(...page.streams.map((s) => s.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    assert.deepEqual(archivedPageSizes, [20, 1]);
    assert.equal(new Set(seenArchived).size, 21);

    // Direct lookup of an off-page open stream (index 100) + on-demand task history pagination (55 tasks -> 50, 5)
    const offPageId = seenOpen[100]!;
    for (let i = 0; i < 55; i += 1) {
      seedTask(registry, offPageId, i % 3 === 0 ? "failed" : "done", {
        title: `History task ${i}`,
        repoRoot: repoA,
        extraRepos: i === 0 ? [{ repoRoot: repoB, worktreePath: null, branch: null, provider: null, worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null }] : [],
        completedAt: base + i * 1000,
        updatedAt: base + i * 1000,
      });
    }
    const detailRes = await req(app, `/api/work-streams/${offPageId}`);
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as WorkStreamDetail;
    assert.equal(detail.stream.id, offPageId);
    assert.deepEqual(detail.touchedRepos, [repoA, repoB].sort());

    const histSeen: string[] = [];
    let taskCursor: string | null = null;
    const histSizes: number[] = [];
    let firstTaskCursor = "";
    for (;;) {
      const url = taskCursor
        ? `/api/work-streams/${offPageId}/tasks?cursor=${encodeURIComponent(taskCursor)}`
        : `/api/work-streams/${offPageId}/tasks`;
      const res = await req(app, url);
      assert.equal(res.status, 200);
      const page = (await res.json()) as WorkStreamTaskHistoryPage;
      assert.equal(page.total, 55);
      histSizes.push(page.tasks.length);
      histSeen.push(...page.tasks.map((t) => t.id));
      if (!firstTaskCursor && page.nextCursor) firstTaskCursor = page.nextCursor;
      if (!page.nextCursor) break;
      taskCursor = page.nextCursor;
    }
    assert.deepEqual(histSizes, [50, 5]);
    assert.equal(new Set(histSeen).size, 55);

    // Task history cursor from offPageId refused on another stream
    const wrongStreamCursor = await req(app, `/api/work-streams/${seenOpen[0]}/tasks?cursor=${encodeURIComponent(firstTaskCursor)}`);
    assert.equal(wrongStreamCursor.status, 400);

    // Archiving a first-page member refills page 1 from page 2
    const firstPageId = seenOpen[0]!;
    const firstDetail = (await (await req(app, `/api/work-streams/${firstPageId}`)).json()) as WorkStreamDetail;
    const archivedFirst = await req(app, `/api/work-streams/${firstPageId}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: firstDetail.completion.revision }),
    });
    assert.equal(archivedFirst.status, 200);
    const refilled = (await (await req(app, "/api/work-streams?status=open")).json()) as WorkStreamPage;
    assert.equal(refilled.streams.length, 50);
    assert.equal(refilled.streams.some((s) => s.id === firstPageId), false);
    assert.equal(refilled.streams.at(-1)?.id, seenOpen[50], "51st open stream must refill page 1");
  } finally {
    ws.dispose();
  }
});

test("Mark complete blocks active/hibernated, rejects stale same-count swaps, handles move-to-default, partial cancel failures, and terminal session close preserving failed/cancelled outcomes", async () => {
  setFlag(true);
  const { registry, ws, tasks, app } = setup();
  try {
    ws.reconcileOnStartup();
    const created = ws.create({ name: "Onboarding revamp", color: REPO_PALETTE[0] });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const sid = created.stream.id;

    // 1. Blocked while running + hibernated
    const runningTask = seedTask(registry, sid, "running", { title: "Live work" });
    const hibTask = seedTask(registry, sid, "hibernated", { title: "Hibernated work" });
    const d1 = (await (await req(app, `/api/work-streams/${sid}`)).json()) as WorkStreamDetail;
    assert.equal(d1.completion.readiness.ready, false);
    if (!d1.completion.readiness.ready) {
      assert.equal(d1.completion.readiness.reason, "1 running, 1 hibernated");
    }
    const blockedRes = await req(app, `/api/work-streams/${sid}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: d1.completion.revision }),
    });
    assert.equal(blockedRes.status, 409);
    assert.equal(((await blockedRes.json()) as { reason: string }).reason, "blocked");

    // Finish blockers -> add 1 backlog task -> require backlog choice
    registry.upsertTask({ ...runningTask, status: "done", completedAt: Date.now(), updatedAt: Date.now() + 1 });
    registry.upsertTask({ ...hibTask, status: "failed", error: "preserved error", completedAt: Date.now(), updatedAt: Date.now() + 1 });
    const b1 = seedTask(registry, sid, "backlog", { title: "Queued 1" });

    const d2 = (await (await req(app, `/api/work-streams/${sid}`)).json()) as WorkStreamDetail;
    assert.equal(d2.completion.readiness.ready, true);
    const noChoice = await req(app, `/api/work-streams/${sid}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: d2.completion.revision }),
    });
    assert.equal(noChoice.status, 409);
    assert.equal(((await noChoice.json()) as { reason: string }).reason, "backlog_choice_required");

    // 2. Same-count backlog swap invalidates revision (stale refusal!)
    registry.removeTask(b1.id);
    const b2 = seedTask(registry, sid, "backlog", { title: "Queued swapped" });
    const staleRes = await req(app, `/api/work-streams/${sid}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: d2.completion.revision, backlog: "move-to-default" }),
    });
    assert.equal(staleRes.status, 409);
    const staleBody = (await staleRes.json()) as { reason: string; detail?: WorkStreamDetail };
    assert.equal(staleBody.reason, "stale");
    assert.ok(staleBody.detail?.completion.revision);

    // 3. Partial cancel failure leaves stream open and reports cancelled + failed tasks
    const b3 = seedTask(registry, sid, "backlog", { title: "Copy audit" });
    const d3 = (await (await req(app, `/api/work-streams/${sid}`)).json()) as WorkStreamDetail;
    const origCancel = tasks.cancel.bind(tasks);
    let cancelCalls = 0;
    const partialRes = await ws.complete(
      sid,
      { revision: d3.completion.revision, backlog: "cancel", closeSessions: false },
      {
        cancelTask: async (taskId) => {
          cancelCalls += 1;
          if (cancelCalls === 2) return { ok: false, error: "cleanup failed" };
          return origCancel(taskId);
        },
        closeSession: async () => ({ ok: true }),
      },
    );
    assert.equal(partialRes.ok, false);
    if (!partialRes.ok) {
      assert.equal(partialRes.reason, "partial_cancel_failure");
      assert.equal(partialRes.cancelledTasks?.length, 1);
      assert.equal(partialRes.failedCancellations?.length, 1);
      assert.equal(getWorkStreamRow(sid)?.status, "open", "partial failure must leave stream open");
    }

    // 4. Complete with remaining backlog moved to Default + open finished session on FAILED task closed without rewriting status
    const remainingBacklog = [b2, b3].find((t) => registry.getTask(t.id)?.status === "backlog")!;
    const openSessionId = `sdk:${randomUUID()}`;
    registry.registerSdkSession({ id: openSessionId, agent: "claude", name: "Failed chat", cwd: repoA });
    registry.upsertTask({
      ...registry.getTask(hibTask.id)!,
      sessionId: openSessionId,
      updatedAt: Date.now() + 5,
    });

    const d4 = ws.getDetail(sid)!;
    assert.equal(d4.completion.openSessions.length, 1);
    let closedSessionCalledWith: { sessionId: string; taskId: string } | null = null;
    const okRes = await ws.complete(
      sid,
      { revision: d4.completion.revision, backlog: "move-to-default", closeSessions: true },
      {
        cancelTask: origCancel,
        closeSession: async (session, expectedTaskId) => {
          closedSessionCalledWith = { sessionId: session.id, taskId: expectedTaskId };
          return { ok: true };
        },
      },
    );
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.stream.status, "archived");
      assert.deepEqual(okRes.movedToDefault, [remainingBacklog.id]);
      assert.deepEqual(okRes.closedSessions, [openSessionId]);
      assert.deepEqual(okRes.sessionCloseFailures, []);
    }
    assert.deepEqual(closedSessionCalledWith, { sessionId: openSessionId, taskId: hibTask.id });
    assert.equal(registry.getTask(remainingBacklog.id)?.workStreamId, null);
    // Failed task preserved its status & error (never rewritten to done!)
    assert.equal(db.getTask(hibTask.id)?.status, "failed");
    assert.equal(db.getTask(hibTask.id)?.error, "preserved error");
    assert.equal(db.getTask(hibTask.id)?.workStreamId, sid, "archived stream keeps task history");

    // 5. Failed session close reports failure while stream stays archived
    const s2 = ws.create({ name: "Close Failure Stream", color: REPO_PALETTE[1] });
    assert.equal(s2.ok, true);
    if (!s2.ok) return;
    const doneTask = seedTask(registry, s2.stream.id, "done");
    const sess2 = `sdk:${randomUUID()}`;
    registry.registerSdkSession({ id: sess2, agent: "claude", name: "Stubborn", cwd: repoA });
    registry.upsertTask({ ...doneTask, sessionId: sess2, updatedAt: Date.now() + 10 });
    const d5 = ws.getDetail(s2.stream.id)!;
    const closeFail = await ws.complete(
      s2.stream.id,
      { revision: d5.completion.revision, closeSessions: true },
      {
        cancelTask: origCancel,
        closeSession: async () => ({ ok: false, error: "driver refused stop" }),
      },
    );
    assert.equal(closeFail.ok, true);
    if (closeFail.ok) {
      assert.equal(closeFail.stream.status, "archived");
      assert.equal(closeFail.closedSessions.length, 0);
      assert.equal(closeFail.sessionCloseFailures.length, 1);
      assert.equal(closeFail.sessionCloseFailures[0]!.sessionId, sess2);
    }

    // 6. Moving a confirmed terminal task to another stream during an awaited session close prevents closing it
    const sMoveTarget = ws.create({ name: "Reassigned Target", color: REPO_PALETTE[2] });
    const sTwoSess = ws.create({ name: "Two Sessions Stream", color: REPO_PALETTE[3] });
    assert.equal(sMoveTarget.ok && sTwoSess.ok, true);
    if (!sMoveTarget.ok || !sTwoSess.ok) return;
    const tSessA = seedTask(registry, sTwoSess.stream.id, "done", { title: "Done A" });
    const tSessB = seedTask(registry, sTwoSess.stream.id, "done", { title: "Done B" });
    const sessA = `sdk:a-${randomUUID()}`;
    const sessB = `sdk:b-${randomUUID()}`;
    registry.registerSdkSession({ id: sessA, agent: "claude", name: "Sess A", cwd: repoA });
    registry.registerSdkSession({ id: sessB, agent: "claude", name: "Sess B", cwd: repoA });
    registry.upsertTask({ ...tSessA, sessionId: sessA, updatedAt: Date.now() + 20 });
    registry.upsertTask({ ...tSessB, sessionId: sessB, updatedAt: Date.now() + 21 });

    const dTwo = ws.getDetail(sTwoSess.stream.id)!;
    assert.equal(dTwo.completion.openSessions.length, 2);
    const closedOrder: string[] = [];
    const revalRes = await ws.complete(
      sTwoSess.stream.id,
      { revision: dTwo.completion.revision, closeSessions: true },
      {
        cancelTask: origCancel,
        closeSession: async (session) => {
          closedOrder.push(session.id);
          // While closing sessA, the operator moves tSessB to another stream!
          if (session.id === sessA) {
            registry.upsertTask({
              ...registry.getTask(tSessB.id)!,
              workStreamId: sMoveTarget.stream.id,
              updatedAt: Date.now() + 30,
            });
          }
          return { ok: true };
        },
      },
    );
    assert.equal(revalRes.ok, true);
    if (revalRes.ok) {
      assert.deepEqual(closedOrder, [sessA], "sessB must NOT be closed after its task moved to another stream");
      assert.deepEqual(revalRes.closedSessions, [sessA]);
      assert.equal(revalRes.sessionCloseFailures.length, 1);
      assert.equal(revalRes.sessionCloseFailures[0]!.sessionId, sessB);
    }

    // 7. Disabling Work streams mid-cancel aborts completion without archiving or restoring disabled projections
    const sDisabling = ws.create({ name: "Disable Mid Cancel", color: REPO_PALETTE[4] });
    assert.equal(sDisabling.ok, true);
    if (!sDisabling.ok) return;
    seedTask(registry, sDisabling.stream.id, "backlog", { title: "Backlog 1" });
    seedTask(registry, sDisabling.stream.id, "backlog", { title: "Backlog 2" });
    const dDisable = ws.getDetail(sDisabling.stream.id)!;
    const firstExpectedCancelId = dDisable.completion.backlogTasks[0]!.taskId;
    const postDisableEvents: string[] = [];
    const unsub = registry.subscribe((ev) => {
      if (ev.type === "work_stream_upsert" || ev.type === "work_stream_remove") {
        postDisableEvents.push(ev.type);
      }
    });
    try {
      const disabledMidRes = await ws.complete(
        sDisabling.stream.id,
        { revision: dDisable.completion.revision, backlog: "cancel", closeSessions: false },
        {
          cancelTask: async (taskId) => {
            const res = await origCancel(taskId);
            // Operator disables the preview flag while the first cancellation settles
            setFlag(false);
            ws.handleFeatureFlagChanged();
            postDisableEvents.length = 0;
            return res;
          },
          closeSession: async () => ({ ok: true }),
        },
      );
      assert.equal(disabledMidRes.ok, false);
      if (!disabledMidRes.ok) {
        assert.equal(disabledMidRes.reason, "disabled");
        assert.deepEqual(disabledMidRes.cancelledTasks, [firstExpectedCancelId]);
      }
      assert.equal(getWorkStreamRow(sDisabling.stream.id)?.status, "open", "disabling mid-flight must leave stream open");
      assert.equal(registry.snapshot(Date.now(), null).workStreams, undefined, "disabled projection must remain absent");
      assert.deepEqual(postDisableEvents, [], "in-flight completion must not emit work_stream_upsert after flag_disabled");

      // 8. Disabling Work streams mid-close reports skipped confirmed sessions as failures without dropping them
      setFlag(true);
      ws.handleFeatureFlagChanged();
      const sDisableClose = ws.create({ name: "Disable Mid Close", color: REPO_PALETTE[5] });
      assert.equal(sDisableClose.ok, true);
      if (!sDisableClose.ok) return;
      const tCloseA = seedTask(registry, sDisableClose.stream.id, "done", { title: "Close A" });
      const tCloseB = seedTask(registry, sDisableClose.stream.id, "done", { title: "Close B" });
      const sessCloseA = `sdk:ca-${randomUUID()}`;
      const sessCloseB = `sdk:cb-${randomUUID()}`;
      registry.registerSdkSession({ id: sessCloseA, agent: "claude", name: "Close A", cwd: repoA });
      registry.registerSdkSession({ id: sessCloseB, agent: "claude", name: "Close B", cwd: repoA });
      registry.upsertTask({ ...tCloseA, sessionId: sessCloseA, updatedAt: Date.now() + 40 });
      registry.upsertTask({ ...tCloseB, sessionId: sessCloseB, updatedAt: Date.now() + 41 });
      const dCloseDisable = ws.getDetail(sDisableClose.stream.id)!;
      const closedIds: string[] = [];
      const closeDisableRes = await ws.complete(
        sDisableClose.stream.id,
        { revision: dCloseDisable.completion.revision, closeSessions: true },
        {
          cancelTask: origCancel,
          closeSession: async (session) => {
            closedIds.push(session.id);
            setFlag(false);
            ws.handleFeatureFlagChanged();
            postDisableEvents.length = 0;
            return { ok: true };
          },
        },
      );
      assert.equal(closeDisableRes.ok, true);
      if (closeDisableRes.ok) {
        assert.equal(closeDisableRes.stream.status, "archived");
        assert.deepEqual(closedIds, [sessCloseA]);
        assert.deepEqual(closeDisableRes.closedSessions, [sessCloseA]);
        assert.equal(closeDisableRes.sessionCloseFailures.length, 1);
        assert.equal(closeDisableRes.sessionCloseFailures[0]!.sessionId, sessCloseB);
        assert.match(closeDisableRes.sessionCloseFailures[0]!.error, /disabled/i);
      }
      assert.deepEqual(postDisableEvents, []);

      // 9. Disabling Work streams while request body is being parsed blocks create & update at mutation boundary
      setFlag(true);
      ws.handleFeatureFlagChanged();
      const existingForRace = ws.create({ name: "Before Race", color: REPO_PALETTE[0] });
      assert.equal(existingForRace.ok, true);
      if (!existingForRace.ok) return;

      const streamBodyThatDisablesFlag = (payload: unknown) => {
        const bytes = new TextEncoder().encode(JSON.stringify(payload));
        let sent = false;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              setFlag(false);
              ws.handleFeatureFlagChanged();
              controller.enqueue(bytes);
              controller.close();
            }
          },
        });
      };

      const raceCreateRes = await req(app, "/api/work-streams", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: streamBodyThatDisablesFlag({ name: "Should Not Create", color: REPO_PALETTE[1] }),
        // @ts-expect-error Node fetch RequestInit supports duplex for ReadableStream bodies
        duplex: "half",
      });
      assert.equal(raceCreateRes.status, 404);
      const raceCreateBody = (await raceCreateRes.json()) as { ok: false; reason: string };
      assert.equal(raceCreateBody.reason, "disabled");
      const createdAfterRace = db
        .openDb()
        .prepare(`SELECT id FROM work_streams WHERE name = ?`)
        .get("Should Not Create");
      assert.equal(createdAfterRace, undefined, "create disabled during body parsing must not write a row");

      setFlag(true);
      ws.handleFeatureFlagChanged();
      const raceUpdateRes = await req(app, `/api/work-streams/${existingForRace.stream.id}/update`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: streamBodyThatDisablesFlag({ name: "Should Not Rename" }),
        // @ts-expect-error Node fetch RequestInit supports duplex for ReadableStream bodies
        duplex: "half",
      });
      assert.equal(raceUpdateRes.status, 404);
      const raceUpdateBody = (await raceUpdateRes.json()) as { ok: false; reason: string };
      assert.equal(raceUpdateBody.reason, "disabled");
      assert.equal(
        getWorkStreamRow(existingForRace.stream.id)?.name,
        "Before Race",
        "update disabled during body parsing must not mutate stored stream",
      );
    } finally {
      unsub();
      setFlag(true);
      ws.handleFeatureFlagChanged();
    }
  } finally {
    ws.dispose();
  }
});

test("HTTP POST /api/work-streams/:id/complete closes genuinely bound terminal sessions via closeTerminalBoundSession and /api/sessions/:id/kill while preserving failed and cancelled outcomes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  setFlag(true);
  const d = db.openDb();
  clearEnsembleTables(d);
  d.exec("DELETE FROM task_repos; DELETE FROM tasks; DELETE FROM work_streams;");
  const registry = new Registry();
  const ws = new WorkStreamManager(registry);
  registry.setWorkStreams(ws);
  const tasks = new TaskManager(registry);
  tasks.setWorkStreams(ws);

  const stopCalls: Array<{ sessionId: string; endRemoteControl?: boolean }> = [];
  const refusedSessionIds = new Set<string>();
  const sdkSessions = {
    requestStop(sessionId: string, opts?: { endRemoteControl?: boolean }): boolean {
      stopCalls.push({ sessionId, endRemoteControl: opts?.endRemoteControl });
      if (refusedSessionIds.has(sessionId)) return false;
      registry.applyDriverEvent(sessionId, { kind: "exited", reason: "stopped", resumable: false });
      return true;
    },
  };
  const app = buildApp({
    registry,
    reviews: {} as ReviewManager,
    tasks,
    queues: {} as QueueManager,
    sdkSessions: sdkSessions as never,
    workStreams: ws,
  });

  const removedSessionIds: string[] = [];
  const unsub = registry.subscribe((ev) => {
    if (ev.type === "session_remove") removedSessionIds.push(ev.id);
  });

  try {
    ws.reconcileOnStartup();
    const created = ws.create({ name: "Real Close Stream", color: REPO_PALETTE[0] });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const sid = created.stream.id;

    // Bind one failed task (with preserved error text) and one cancelled task to live SDK sessions,
    // plus one refused-stop session to confirm HTTP failure reporting without un-archiving.
    const failedTask = seedTask(registry, sid, "failed", {
      title: "Failed build",
      error: "preserved failure text",
      outcome: "failed",
    });
    const cancelledTask = seedTask(registry, sid, "cancelled", {
      title: "Cancelled rollout",
      outcome: "cancelled",
    });
    const refusedTask = seedTask(registry, sid, "done", {
      title: "Done stubborn",
      outcome: "shipped",
    });

    const sessFailed = `sdk:1-failed-${randomUUID()}`;
    const sessCancelled = `sdk:2-cancelled-${randomUUID()}`;
    const sessRefused = `sdk:3-refused-${randomUUID()}`;
    refusedSessionIds.add(sessRefused);

    registry.registerSdkSession({ id: sessFailed, agent: "claude", name: "Failed Sess", cwd: repoA });
    registry.registerSdkSession({ id: sessCancelled, agent: "claude", name: "Cancelled Sess", cwd: repoA });
    registry.registerSdkSession({ id: sessRefused, agent: "claude", name: "Refused Sess", cwd: repoA });
    registry.upsertTask({ ...failedTask, sessionId: sessFailed, updatedAt: Date.now() + 1 });
    registry.upsertTask({ ...cancelledTask, sessionId: sessCancelled, updatedAt: Date.now() + 2 });
    registry.upsertTask({ ...refusedTask, sessionId: sessRefused, updatedAt: Date.now() + 3 });

    const detailRes = await req(app, `/api/work-streams/${sid}`);
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as WorkStreamDetail;
    assert.equal(detail.completion.openSessions.length, 3);

    const completeRes = await req(app, `/api/work-streams/${sid}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        revision: detail.completion.revision,
        closeSessions: true,
      }),
    });
    assert.equal(completeRes.status, 200);
    const body = (await completeRes.json()) as {
      ok: true;
      stream: { status: string };
      closedSessions: string[];
      sessionCloseFailures: Array<{ sessionId: string; taskId: string; error: string }>;
    };

    assert.equal(body.ok, true);
    assert.equal(body.stream.status, "archived");
    assert.deepEqual(body.closedSessions, [sessFailed, sessCancelled]);
    assert.equal(body.sessionCloseFailures.length, 1);
    assert.equal(body.sessionCloseFailures[0]!.sessionId, sessRefused);
    assert.match(body.sessionCloseFailures[0]!.error, /no live embedded driver/);

    // Verify real /api/sessions/:id/kill -> requestSessionStop -> Registry.beginEviction ran
    assert.deepEqual(
      stopCalls,
      [
        { sessionId: sessFailed, endRemoteControl: true },
        { sessionId: sessCancelled, endRemoteControl: true },
        { sessionId: sessRefused, endRemoteControl: true },
      ],
    );
    assert.equal(registry.getSession(sessFailed)?.state, "exited", "failed task's session must enter eviction");
    assert.equal(registry.getSession(sessCancelled)?.state, "exited", "cancelled task's session must enter eviction");
    t.mock.timers.tick(8_000);
    assert.equal(registry.getSession(sessFailed), undefined, "failed task's session must be evicted");
    assert.equal(registry.getSession(sessCancelled), undefined, "cancelled task's session must be evicted");
    assert.ok(removedSessionIds.includes(sessFailed));
    assert.ok(removedSessionIds.includes(sessCancelled));
    assert.ok(registry.getSession(sessRefused), "refused stop session remains live");

    // Verify terminal task statuses and errors were NOT rewritten by closeTerminalBoundSession
    const storedFailed = db.getTask(failedTask.id);
    assert.equal(storedFailed?.status, "failed");
    assert.equal(storedFailed?.error, "preserved failure text");
    assert.equal(storedFailed?.outcome, "failed");
    assert.equal(storedFailed?.workStreamId, sid);

    const storedCancelled = db.getTask(cancelledTask.id);
    assert.equal(storedCancelled?.status, "cancelled");
    assert.equal(storedCancelled?.outcome, "cancelled");
    assert.equal(storedCancelled?.workStreamId, sid);
  } finally {
    unsub();
    ws.dispose();
  }
});
