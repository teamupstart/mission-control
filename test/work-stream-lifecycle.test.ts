import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { WORK_STREAMS_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { REPO_PALETTE } from "../src/shared/repo-palette.ts";
import type { ServerEvent, Task, TaskStatus } from "../src/shared/types.ts";
import type { QueueManager } from "../src/server/queue.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import {
  INITIAL_WORK_STREAM_STREAM_STATE,
  applyWorkStreamRemove,
  applyWorkStreamSnapshot,
  applyWorkStreamUpsert,
} from "../src/web/lib/work-stream-stream.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-work-stream-lifecycle-home-");
const repos = tempDir("mission-work-stream-lifecycle-repos-");
process.env.MISSION_HOME = home;
process.env.HARNESS_WORKSPACE_DIRS = repos;
process.env.HARNESS_REPOS_CACHE_MS = "0";

const db = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { WorkStreamManager, mintWorkStreamId } = await import("../src/server/work-streams/index.ts");
const { insertWorkStreamRow, getWorkStreamRow, archiveWorkStreamRow } = await import("../src/server/work-streams/store.ts");
const { buildApp } = await import("../src/server/routes.ts");

const repo = (() => {
  const dir = join(repos, "repo-a");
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
  const res = applyFeatureFlagIntent({ kind: "flag", id: WORK_STREAMS_FLAG_ID, enabled });
  assert.equal(res.ok, true);
}

function seedArchivedStream(name: string, colorIndex = 0): string {
  const id = mintWorkStreamId();
  const now = Date.now();
  insertWorkStreamRow(db.openDb(), {
    id,
    name,
    nameKey: name.trim().toLowerCase(),
    color: REPO_PALETTE[colorIndex % REPO_PALETTE.length]!,
    status: "archived",
    firstTaskAt: now - 10_000,
    createdAt: now - 20_000,
    archivedAt: now - 5_000,
    updatedAt: now - 5_000,
  });
  return id;
}

function seedTaskRow(streamId: string | null, status: TaskStatus, title = `Task ${status}`): Task {
  const now = Date.now();
  const task: Task = {
    id: randomUUID(),
    workUnitId: null,
    workStreamId: streamId,
    title,
    intent: "Verify lifecycle",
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
    repoRoot: repo,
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
    outcome: status === "done" ? "shipped" : null,
    outcomeUrl: null,
    error: status === "failed" ? "boom" : null,
    automaticCleanup: null,
    createdAt: now,
    updatedAt: now,
    dispatchedAt: status === "backlog" ? null : now,
    completedAt: status === "done" || status === "failed" || status === "cancelled" ? now : null,
  };
  db.upsertTask(task);
  return task;
}

function resetTables(): void {
  const d = db.openDb();
  d.exec("DELETE FROM task_repos; DELETE FROM tasks; DELETE FROM work_streams;");
}

test("live off-to-on enable reconciles backlog-only, hibernated-only, dispatching-only, running-only and mixed archives; leaves terminal-only and empty archived; stays inert on disabled restart", () => {
  resetTables();
  setFlag(false);

  const backlogOnly = seedArchivedStream("Backlog Only", 0);
  const hibernatedOnly = seedArchivedStream("Hibernated Only", 1);
  const dispatchingOnly = seedArchivedStream("Dispatching Only", 2);
  const runningOnly = seedArchivedStream("Running Only", 3);
  const mixed = seedArchivedStream("Mixed Archive", 4);
  const doneOnly = seedArchivedStream("Done Only", 5);
  const failedOnly = seedArchivedStream("Failed Only", 0);
  const cancelledOnly = seedArchivedStream("Cancelled Only", 1);
  const emptyArchive = seedArchivedStream("Empty Archive", 2);

  seedTaskRow(backlogOnly, "backlog", "Queued fix");
  seedTaskRow(hibernatedOnly, "hibernated", "Sleeping refactor");
  seedTaskRow(dispatchingOnly, "dispatching", "Provisioning build");
  seedTaskRow(runningOnly, "running", "Live migration");
  seedTaskRow(mixed, "done", "Old step");
  seedTaskRow(mixed, "hibernated", "Active step");
  seedTaskRow(doneOnly, "done", "Finished");
  seedTaskRow(failedOnly, "failed", "Errored");
  seedTaskRow(cancelledOnly, "cancelled", "Stopped");

  const registry = new Registry();
  const events: ServerEvent[] = [];
  registry.subscribe((e) => events.push(e));
  const ws = new WorkStreamManager(registry);
  registry.setWorkStreams(ws);

  try {
    // Startup while disabled stays inert
    ws.reconcileOnStartup();
    assert.equal(ws.snapshot(), undefined);
    for (const id of [backlogOnly, hibernatedOnly, dispatchingOnly, runningOnly, mixed]) {
      assert.equal(getWorkStreamRow(id)?.status, "archived", "disabled startup must not reopen archives");
    }

    // Live enable reconciles all non-terminal archives in one transaction
    setFlag(true);
    ws.handleFeatureFlagChanged();

    const snap = ws.snapshot()!;
    assert.ok(snap);
    const openIds = new Set(snap.open.map((s) => s.id));
    const archivedIds = new Set(snap.archived.map((s) => s.id));
    for (const id of [backlogOnly, hibernatedOnly, dispatchingOnly, runningOnly, mixed]) {
      assert.ok(openIds.has(id), `expected ${id} to be reopened`);
      assert.equal(getWorkStreamRow(id)?.archivedAt, null);
    }
    for (const id of [doneOnly, failedOnly, cancelledOnly, emptyArchive]) {
      assert.ok(archivedIds.has(id), `expected ${id} to remain archived`);
    }

    const reopenEvents = events.filter(
      (e): e is Extract<ServerEvent, { type: "work_stream_upsert" }> =>
        e.type === "work_stream_upsert" && Boolean(e.autoReopen),
    );
    assert.equal(reopenEvents.length, 5);

    // Repeating check / second restart produces no second transition or notice
    events.length = 0;
    ws.handleFeatureFlagChanged();
    assert.equal(events.length, 0);

    ws.dispose();
    const registry2 = new Registry();
    const events2: ServerEvent[] = [];
    registry2.subscribe((e) => events2.push(e));
    const ws2 = new WorkStreamManager(registry2);
    registry2.setWorkStreams(ws2);
    try {
      ws2.reconcileOnStartup();
      const snap2 = ws2.snapshot()!;
      assert.equal(snap2.totals.open, 5);
      assert.equal(snap2.totals.archived, 4);
      assert.equal(events2.length, 0);
    } finally {
      ws2.dispose();
    }
  } finally {
    ws.dispose();
  }
});

test("enabled cold start reconciles non-terminal archives and rollback keeps projection unavailable until retry", () => {
  resetTables();
  setFlag(true);

  const backlogOnly = seedArchivedStream("Cold Backlog", 0);
  const hibernatedOnly = seedArchivedStream("Cold Hibernated", 1);
  const doneOnly = seedArchivedStream("Cold Done", 2);
  seedTaskRow(backlogOnly, "backlog");
  seedTaskRow(hibernatedOnly, "hibernated");
  seedTaskRow(doneOnly, "done");

  let failOnce = true;
  const registry = new Registry();
  const ws = new WorkStreamManager(registry, {
    beforeReconcileCommit() {
      if (failOnce) {
        failOnce = false;
        throw new Error("simulated reconcile rollback");
      }
    },
  });
  registry.setWorkStreams(ws);

  try {
    // First attempt rolls back: archives remain archived in SQLite
    assert.throws(() => ws.reconcileOnStartup(), /simulated reconcile rollback/);
    assert.equal(getWorkStreamRow(backlogOnly)?.status, "archived");
    assert.equal(getWorkStreamRow(hibernatedOnly)?.status, "archived");

    // Retry succeeds from durable state
    const snap = ws.snapshot()!;
    assert.equal(snap.totals.open, 2);
    assert.equal(snap.totals.archived, 1);
    assert.equal(getWorkStreamRow(backlogOnly)?.status, "open");
    assert.equal(getWorkStreamRow(hibernatedOnly)?.status, "open");
    assert.equal(getWorkStreamRow(doneOnly)?.status, "archived");
  } finally {
    ws.dispose();
  }

  // Live off-to-on rollback must preserve pending live seed so subsequent retry publishes live upserts + autoReopen notices
  resetTables();
  setFlag(false);
  const liveRetryStream = seedArchivedStream("Live Retry Running", 3);
  const liveRetryTask = seedTaskRow(liveRetryStream, "running", "Keep working");

  let failLiveOnce = true;
  const registryLive = new Registry();
  const wsLive = new WorkStreamManager(registryLive, {
    beforeReconcileCommit() {
      if (failLiveOnce) {
        failLiveOnce = false;
        throw new Error("simulated live enable rollback");
      }
    },
  });
  registryLive.setWorkStreams(wsLive);
  const liveEvents: ServerEvent[] = [];
  registryLive.subscribe((e) => liveEvents.push(e));

  try {
    wsLive.reconcileOnStartup();
    setFlag(true);
    assert.throws(() => wsLive.handleFeatureFlagChanged(), /simulated live enable rollback/);
    assert.equal(getWorkStreamRow(liveRetryStream)?.status, "archived");
    assert.equal(liveEvents.filter((e) => e.type === "work_stream_upsert").length, 0);

    // Subsequent read via snapshot()/ensureReady() retries reconciliation AND emits the live seed + autoReopen notice!
    const retriedSnap = wsLive.snapshot()!;
    assert.equal(retriedSnap.totals.open, 1);
    assert.equal(getWorkStreamRow(liveRetryStream)?.status, "open");
    const seedUpserts = liveEvents.filter(
      (e): e is Extract<ServerEvent, { type: "work_stream_upsert" }> => e.type === "work_stream_upsert",
    );
    assert.equal(seedUpserts.length, 1, "retried live enable must publish live seed to open windows");
    assert.equal(seedUpserts[0]!.stream?.id, liveRetryStream);
    assert.deepEqual(seedUpserts[0]!.autoReopen, {
      kind: "reconciled",
      streamId: liveRetryStream,
      streamName: "Live Retry Running",
      taskId: liveRetryTask.id,
      taskTitle: "Keep working",
      message: "Live Retry Running reopened: Keep working is working again",
    });
  } finally {
    wsLive.dispose();
  }

  // Recovery through a task write after live-enable rollback must preserve the task's autoReopen notice AND resync session summaries
  resetTables();
  setFlag(false);
  const openSyncStreamId = mintWorkStreamId();
  insertWorkStreamRow(db.openDb(), {
    id: openSyncStreamId,
    name: "Open Sync Stream",
    nameKey: "open sync stream",
    color: REPO_PALETTE[0],
    status: "open",
    firstTaskAt: Date.now() - 5_000,
    createdAt: Date.now() - 10_000,
    archivedAt: null,
    updatedAt: Date.now() - 5_000,
  });
  const writeRetryStream = seedArchivedStream("Write Recovery Stream", 4);

  let failWriteRecoveryOnce = true;
  const registryWrite = new Registry();
  const wsWrite = new WorkStreamManager(registryWrite, {
    beforeReconcileCommit() {
      if (failWriteRecoveryOnce) {
        failWriteRecoveryOnce = false;
        throw new Error("simulated write-recovery rollback");
      }
    },
  });
  registryWrite.setWorkStreams(wsWrite);
  const syncSessId = `sdk:${randomUUID()}`;
  const syncTask = seedTaskRow(openSyncStreamId, "running", "Open bound work");
  registryWrite.registerSdkSession({ id: syncSessId, agent: "claude", name: "Sync Sess", cwd: repo });
  registryWrite.upsertTask({ ...syncTask, sessionId: syncSessId, updatedAt: Date.now() + 1 });
  assert.equal(registryWrite.getSession(syncSessId)?.task?.workStreamId, undefined, "flag off must omit TaskSummary.workStreamId");

  const writeEvents: ServerEvent[] = [];
  registryWrite.subscribe((e) => writeEvents.push(e));
  try {
    wsWrite.reconcileOnStartup();
    setFlag(true);
    assert.throws(() => wsWrite.handleFeatureFlagChanged(), /simulated write-recovery rollback/);
    assert.equal(registryWrite.getSession(syncSessId)?.task?.workStreamId, undefined, "failed enable did not resync yet");

    // Task write reopens writeRetryStream inside its transaction, then commit recovers reconciliation
    const triggerTask: Task = {
      ...syncTask,
      id: randomUUID(),
      workStreamId: writeRetryStream,
      title: "Write-triggered recovery",
      sessionId: null,
      status: "running",
      updatedAt: Date.now() + 5,
    };
    registryWrite.upsertTask(triggerTask);

    assert.equal(getWorkStreamRow(writeRetryStream)?.status, "open");
    const reopenEvents = writeEvents.filter(
      (e): e is Extract<ServerEvent, { type: "work_stream_upsert" }> =>
        e.type === "work_stream_upsert" && e.autoReopen !== undefined,
    );
    assert.equal(reopenEvents.length, 1, "recovery via task write must preserve and emit exactly one autoReopen notice");
    assert.deepEqual(reopenEvents[0]!.autoReopen, {
      kind: "task_inherited",
      streamId: writeRetryStream,
      streamName: "Write Recovery Stream",
      taskId: triggerTask.id,
      taskTitle: "Write-triggered recovery",
      message: "Write Recovery Stream reopened: Write-triggered recovery joined this stream",
    });
    assert.equal(
      registryWrite.getSession(syncSessId)?.task?.workStreamId,
      openSyncStreamId,
      "recovery via task write must resync open session TaskSummary.workStreamId",
    );
  } finally {
    wsWrite.dispose();
  }

  // When post-commit reconciliation retry STILL fails during a task write, the already-committed
  // task write must succeed without throwing, stay consistent in SQLite and Registry, preserve
  // deferred autoReopen notices, and emit them once reconciliation later recovers.
  resetTables();
  setFlag(false);
  const openPersistStreamId = mintWorkStreamId();
  insertWorkStreamRow(db.openDb(), {
    id: openPersistStreamId,
    name: "Open Persist Stream",
    nameKey: "open persist stream",
    color: REPO_PALETTE[0],
    status: "open",
    firstTaskAt: Date.now() - 5_000,
    createdAt: Date.now() - 10_000,
    archivedAt: null,
    updatedAt: Date.now() - 5_000,
  });
  const persistentRetryStream = seedArchivedStream("Persistent Failure Stream", 5);

  let remainingReconcileFailures = 2;
  const registryPersist = new Registry();
  const wsPersist = new WorkStreamManager(registryPersist, {
    beforeReconcileCommit() {
      if (remainingReconcileFailures > 0) {
        remainingReconcileFailures -= 1;
        throw new Error("simulated persistent reconciliation failure");
      }
    },
  });
  registryPersist.setWorkStreams(wsPersist);
  const persistSessId = `sdk:${randomUUID()}`;
  const persistOpenTask = seedTaskRow(openPersistStreamId, "running", "Persist open work");
  registryPersist.registerSdkSession({ id: persistSessId, agent: "claude", name: "Persist Sess", cwd: repo });
  registryPersist.upsertTask({ ...persistOpenTask, sessionId: persistSessId, updatedAt: Date.now() + 1 });

  const persistEvents: ServerEvent[] = [];
  registryPersist.subscribe((e) => persistEvents.push(e));
  try {
    wsPersist.reconcileOnStartup();
    setFlag(true);
    // Failure 1: initial live-enable reconciliation fails
    assert.throws(() => wsPersist.handleFeatureFlagChanged(), /simulated persistent reconciliation failure/);
    assert.equal(remainingReconcileFailures, 1);

    // Failure 2: task write commits and reopens persistentRetryStream while post-commit reconciliation
    // retry STILL fails -> committed task write must NOT throw and Registry must remain in sync
    const committedTask: Task = {
      ...persistOpenTask,
      id: randomUUID(),
      workStreamId: persistentRetryStream,
      title: "Committed during outage",
      sessionId: null,
      status: "running",
      updatedAt: Date.now() + 5,
    };
    assert.doesNotThrow(
      () => registryPersist.upsertTask(committedTask),
      "post-commit reconciliation failure must not turn a committed task write into a thrown failure",
    );
    assert.equal(remainingReconcileFailures, 0, "post-commit retry ran and hit the second simulated failure");
    assert.equal(db.getTask(committedTask.id)?.workStreamId, persistentRetryStream, "task must be durably committed in SQLite");
    assert.equal(registryPersist.getTask(committedTask.id)?.workStreamId, persistentRetryStream, "Registry must reflect the committed task");
    assert.equal(getWorkStreamRow(persistentRetryStream)?.status, "open", "archived stream must be durably reopened");
    assert.equal(
      persistEvents.filter((e) => e.type === "work_stream_upsert").length,
      0,
      "no work_stream_upsert emitted while projection remains unready",
    );

    // Later recovery succeeds once reconciliation becomes available again
    const recoveredSnap = wsPersist.snapshot()!;
    assert.equal(recoveredSnap.totals.open, 2);
    const recoveredReopens = persistEvents.filter(
      (e): e is Extract<ServerEvent, { type: "work_stream_upsert" }> =>
        e.type === "work_stream_upsert" && e.autoReopen !== undefined,
    );
    assert.equal(recoveredReopens.length, 1, "deferred autoReopen notice must survive the failed post-commit retry and emit once recovered");
    assert.deepEqual(recoveredReopens[0]!.autoReopen, {
      kind: "task_inherited",
      streamId: persistentRetryStream,
      streamName: "Persistent Failure Stream",
      taskId: committedTask.id,
      taskTitle: "Committed during outage",
      message: "Persistent Failure Stream reopened: Committed during outage joined this stream",
    });
    assert.equal(
      registryPersist.getSession(persistSessId)?.task?.workStreamId,
      openPersistStreamId,
      "later recovery must still resync open session TaskSummary.workStreamId",
    );
  } finally {
    wsPersist.dispose();
  }
});

test("terminal metadata edit never reopens archive, while requeue/resumed work reopens in the same write and outer rollback emits nothing", async () => {
  resetTables();
  setFlag(true);

  const registry = new Registry();
  const ws = new WorkStreamManager(registry);
  registry.setWorkStreams(ws);
  const tasks = new TaskManager(registry);
  tasks.setWorkStreams(ws);
  const events: ServerEvent[] = [];
  registry.subscribe((e) => events.push(e));

  try {
    ws.reconcileOnStartup();
    const created = ws.create({ name: "Payments v2", color: REPO_PALETTE[0] });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const streamId = created.stream.id;
    const doneTask = seedTaskRow(streamId, "done", "Fix retry backoff");
    registry.upsertTask(doneTask);
    archiveWorkStreamRow(db.openDb(), streamId, Date.now());
    assert.equal(getWorkStreamRow(streamId)?.status, "archived");

    // 1. Metadata edit on terminal task does NOT reopen archived stream
    events.length = 0;
    const metaRes = await tasks.update(doneTask.id, { priority: "high" });
    assert.equal(metaRes.ok, true);
    assert.equal(getWorkStreamRow(streamId)?.status, "archived");
    assert.equal(
      events.some((e) => e.type === "work_stream_upsert" && Boolean(e.autoReopen)),
      false,
    );

    // 2. Outer transaction rollback leaves stream archived and emits nothing
    events.length = 0;
    assert.throws(() => {
      db.inTransaction(() => {
        db.upsertTask({ ...doneTask, status: "running", completedAt: null, updatedAt: Date.now() });
        throw new Error("abort outer tx");
      });
    }, /abort outer tx/);
    assert.equal(getWorkStreamRow(streamId)?.status, "archived");
    assert.equal(
      events.some((e) => e.type === "work_stream_upsert" || e.type === "work_stream_remove"),
      false,
    );

    // 3. Requeue (reschedule) / resume reopens archived stream in same write with one-time notice
    events.length = 0;
    registry.upsertTask({
      ...registry.getTask(doneTask.id)!,
      status: "running",
      completedAt: null,
      updatedAt: Date.now() + 10,
    });
    assert.equal(getWorkStreamRow(streamId)?.status, "open");
    const reopen = events.find(
      (e): e is Extract<ServerEvent, { type: "work_stream_upsert" }> =>
        e.type === "work_stream_upsert" && Boolean(e.autoReopen),
    );
    assert.ok(reopen?.autoReopen);
    assert.equal(reopen.autoReopen.streamId, streamId);
    assert.equal(reopen.autoReopen.taskId, doneTask.id);
    assert.match(reopen.autoReopen.message, /Payments v2 reopened: Fix retry backoff/);
  } finally {
    ws.dispose();
  }
});

test("any-status moves, pruned terminal task moves without resurrecting resources, and atomic backlog bulk moves", async () => {
  resetTables();
  setFlag(true);

  const registry = new Registry();
  const ws = new WorkStreamManager(registry);
  registry.setWorkStreams(ws);
  const tasks = new TaskManager(registry);
  tasks.setWorkStreams(ws);
  const app = buildApp({ registry, reviews: {} as ReviewManager, tasks, queues: {} as QueueManager, workStreams: ws });
  void app;

  try {
    ws.reconcileOnStartup();
    const sA = ws.create({ name: "Stream A", color: REPO_PALETTE[0] });
    const sB = ws.create({ name: "Stream B", color: REPO_PALETTE[1] });
    assert.equal(sA.ok, true);
    assert.equal(sB.ok, true);
    if (!sA.ok || !sB.ok) return;

    // Seed 55 finished tasks in Stream A so early ones are pruned from Registry.tasks (limit 50)
    const prunedIds: string[] = [];
    for (let i = 0; i < 55; i += 1) {
      const t = seedTaskRow(sA.stream.id, "done", `Finished #${i}`);
      prunedIds.push(t.id);
    }
    const registry2 = new Registry();
    const ws2 = new WorkStreamManager(registry2);
    registry2.setWorkStreams(ws2);
    const tasks2 = new TaskManager(registry2);
    tasks2.setWorkStreams(ws2);
    try {
      ws2.reconcileOnStartup();
      const prunedId = prunedIds.find((id) => !registry2.getTask(id));
      assert.ok(prunedId, "expected at least one of 55 finished tasks to be pruned from memory");
      assert.equal(ws2.getDetail(sA.stream.id)?.stream.counts.done, 55);

      // Move pruned terminal task with an open bound needs-you session to Stream B without resurrecting it
      const prunedSessId = `sdk:${randomUUID()}`;
      db.openDb().prepare(`UPDATE tasks SET session_id = ? WHERE id = ?`).run(prunedSessId, prunedId);
      registry2.registerSdkSession({ id: prunedSessId, agent: "claude", name: "Pruned Open", cwd: repo });
      registry2.applyDriverEvent(prunedSessId, {
        kind: "request",
        request: { id: "req-pruned", kind: "question", prompt: "Check?", options: [{ number: 1, label: "Yes" }] },
      });
      // Simulate stale in-memory Session.task summary still naming Stream A even after the task was pruned
      const prunedSessLive = registry2.getSession(prunedSessId)!;
      (prunedSessLive as { task: unknown }).task = {
        id: prunedId,
        title: "Finished pruned",
        fullTitle: "Finished pruned",
        kind: "ship",
        workflowId: null,
        status: "done",
        outcome: "shipped",
        outcomeUrl: null,
        pipelineRun: null,
        scheduleId: null,
        scheduleOccurrenceId: null,
        scheduledFor: null,
        ensemble: null,
        repoPrs: [],
        boundToSession: true,
        workStreamId: sA.stream.id,
      };
      assert.equal(ws2.getDetail(sA.stream.id)?.stream.openSessions, 1);
      assert.equal(ws2.getDetail(sA.stream.id)?.stream.needsYou, 1);
      assert.equal(ws2.getDetail(sB.stream.id)?.stream.openSessions, 0);

      const moved = await tasks2.update(prunedId, { workStreamId: sB.stream.id });
      assert.equal(moved.ok, true);
      assert.equal(registry2.getTask(prunedId), undefined, "pruned task must not be resurrected into memory");
      assert.equal(db.getTask(prunedId)?.workStreamId, sB.stream.id);
      assert.equal(ws2.getDetail(sA.stream.id)?.stream.counts.done, 54);
      assert.equal(ws2.getDetail(sB.stream.id)?.stream.counts.done, 1);
      assert.equal(ws2.getDetail(sA.stream.id)?.stream.openSessions, 0, "old stream openSessions must drop after moving pruned task");
      assert.equal(ws2.getDetail(sA.stream.id)?.stream.needsYou, 0, "old stream needsYou must drop after moving pruned task");
      assert.equal(ws2.getDetail(sB.stream.id)?.stream.openSessions, 1, "new stream openSessions must rise after moving pruned task");
      assert.equal(ws2.getDetail(sB.stream.id)?.stream.needsYou, 1, "new stream needsYou must rise after moving pruned task");
      assert.equal(
        registry2.getSession(prunedSessId)?.task?.workStreamId,
        sB.stream.id,
        "live session bound to pruned terminal task must refresh its TaskSummary.workStreamId",
      );

      // Atomic backlog bulk move
      const b1 = tasks2.create({ repoRoot: repo, intent: "b1", title: "B1", kind: "ship", agent: "claude", workflowId: null, backlog: true, workStreamId: sA.stream.id });
      const b2 = tasks2.create({ repoRoot: repo, intent: "b2", title: "B2", kind: "ship", agent: "claude", workflowId: null, backlog: true, workStreamId: sA.stream.id });
      const bulkOk = await tasks2.bulkUpdate({ taskIds: [b1.id, b2.id], set: { workStreamId: sB.stream.id } });
      assert.equal(bulkOk.ok, true);
      assert.equal(registry2.getTask(b1.id)?.workStreamId, sB.stream.id);
      assert.equal(registry2.getTask(b2.id)?.workStreamId, sB.stream.id);

      // Bulk move rejects non-backlog task atomically
      const running = seedTaskRow(sA.stream.id, "running", "Active");
      registry2.upsertTask(running);
      const bulkFail = await tasks2.bulkUpdate({ taskIds: [b1.id, running.id], set: { workStreamId: null } });
      assert.equal(bulkFail.ok, false);
      assert.equal(registry2.getTask(b1.id)?.workStreamId, sB.stream.id, "failed bulk edit must leave b1 untouched");

      // Direct movePrunedTask enforces terminal-status and non-resident eligibility uniformly
      assert.equal(ws2.movePrunedTask(running.id, sB.stream.id).ok, false, "movePrunedTask must refuse non-terminal task");
      const doneResident: Task = { ...seedTaskRow(null, "done", "Done Resident"), kind: "resident" };
      db.upsertTask(doneResident);
      assert.equal(ws2.movePrunedTask(doneResident.id, sB.stream.id).ok, false, "movePrunedTask must refuse resident task");
    } finally {
      ws2.dispose();
    }
  } finally {
    ws.dispose();
  }
});

test("post-commit projection failures do not misreport committed stream mutations or skip terminal session closure", async () => {
  resetTables();
  setFlag(true);

  let failSnapshot = false;
  const registry = new Registry();
  const ws = new WorkStreamManager(registry, {
    beforeSnapshotCompute() {
      if (failSnapshot) throw new Error("simulated post-commit snapshot failure");
    },
  });
  registry.setWorkStreams(ws);
  const events: ServerEvent[] = [];
  registry.subscribe((e) => events.push(e));

  try {
    ws.reconcileOnStartup();
    const initialSnap = ws.snapshot()!;
    let clientState = applyWorkStreamSnapshot(INITIAL_WORK_STREAM_STREAM_STATE, initialSnap);

    // 1. create() succeeds even if post-commit refresh fails
    failSnapshot = true;
    const created = ws.create({ name: "Outage Create", color: REPO_PALETTE[0] });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.equal(getWorkStreamRow(created.stream.id)?.name, "Outage Create");

    // Recover before next mutation
    failSnapshot = false;
    ws.snapshot();

    // 2. update() succeeds even if post-commit refresh fails
    failSnapshot = true;
    const updated = ws.update(created.stream.id, { name: "Outage Renamed", color: REPO_PALETTE[2] });
    assert.equal(updated.ok, true);
    if (!updated.ok) return;
    assert.equal(updated.stream.name, "Outage Renamed");
    assert.equal(updated.stream.color, REPO_PALETTE[2]);
    assert.equal(getWorkStreamRow(created.stream.id)?.name, "Outage Renamed");

    // Recover and prepare a stream with a finished task + open bound session for complete()
    failSnapshot = false;
    ws.snapshot();

    const sessId = `sdk:${randomUUID()}`;
    const doneTask = seedTaskRow(created.stream.id, "done", "Finished before complete");
    registry.registerSdkSession({ id: sessId, agent: "claude", name: "Terminal Bound", cwd: repo });
    registry.upsertTask({ ...doneTask, sessionId: sessId, updatedAt: Date.now() + 1 });
    const detailBeforeComplete = ws.getDetail(created.stream.id)!;
    assert.equal(detailBeforeComplete.completion.openSessions.length, 1);

    // 3. complete() with closeSessions: true succeeds AND closes confirmed terminal session even if
    // post-commit projection refresh fails after archiving
    const closedByMock: string[] = [];
    failSnapshot = true;
    const completed = await ws.complete(
      created.stream.id,
      { revision: detailBeforeComplete.completion.revision, closeSessions: true },
      {
        cancelTask: async () => ({ ok: true }),
        closeSession: async (session) => {
          closedByMock.push(session.id);
          return { ok: true };
        },
      },
    );
    assert.equal(completed.ok, true);
    if (!completed.ok) return;
    assert.equal(completed.stream.status, "archived");
    assert.deepEqual(completed.closedSessions, [sessId], "confirmed terminal session closure must not be skipped on post-commit refresh failure");
    assert.deepEqual(completed.sessionCloseFailures, []);
    assert.deepEqual(closedByMock, [sessId]);
    assert.equal(getWorkStreamRow(created.stream.id)?.status, "archived");

    // Recover before reopen()
    failSnapshot = false;
    ws.snapshot();

    // 4. reopen() succeeds even if post-commit refresh fails
    failSnapshot = true;
    const reopened = ws.reopen(created.stream.id);
    assert.equal(reopened.ok, true);
    if (!reopened.ok) return;
    assert.equal(reopened.stream.status, "open");
    assert.equal(getWorkStreamRow(created.stream.id)?.status, "open");

    // Recover, create an empty stream, and delete() while post-commit refresh fails
    failSnapshot = false;
    ws.snapshot();
    const emptyRes = ws.create({ name: "Empty To Delete", color: REPO_PALETTE[3] });
    assert.equal(emptyRes.ok, true);
    if (!emptyRes.ok) return;
    const preDeleteSnap = ws.snapshot()!;
    clientState = applyWorkStreamSnapshot(INITIAL_WORK_STREAM_STREAM_STATE, preDeleteSnap);
    assert.ok(clientState.snapshot?.open.some((s) => s.id === emptyRes.stream.id));

    events.length = 0;
    failSnapshot = true;
    const deleted = ws.delete(emptyRes.stream.id);
    assert.equal(deleted.ok, true);
    assert.equal(getWorkStreamRow(emptyRes.stream.id), null);

    // 5. Recovery after failed delete refresh removes the deleted stream from existing clients
    failSnapshot = false;
    const recoveredSnap = ws.snapshot()!;
    for (const ev of events) {
      if (ev.type === "work_stream_remove") {
        clientState = applyWorkStreamRemove(clientState, ev);
      } else if (ev.type === "work_stream_upsert") {
        clientState = applyWorkStreamUpsert(clientState, ev);
      }
    }
    assert.deepEqual(
      clientState.snapshot,
      recoveredSnap,
      "recovered live client window must drop deleted stream and match fresh snapshot exactly",
    );
  } finally {
    ws.dispose();
  }
});

test("projection recovery after a failed post-commit refresh removes obsolete window entries from existing clients", () => {
  resetTables();
  setFlag(true);

  let failSnapshot = false;
  const registry = new Registry();
  const ws = new WorkStreamManager(registry, {
    beforeSnapshotCompute() {
      if (failSnapshot) throw new Error("simulated post-commit refresh outage");
    },
  });
  registry.setWorkStreams(ws);
  const events: ServerEvent[] = [];
  registry.subscribe((e) => events.push(e));

  try {
    const baseMs = Date.now() - 100_000;
    // Seed 50 open streams whose ULIDs sort strictly before the sole archived stream
    for (let i = 0; i < 50; i += 1) {
      const id = mintWorkStreamId(baseMs + i * 10);
      insertWorkStreamRow(db.openDb(), {
        id,
        name: `Open Slot ${String(i).padStart(2, "0")}`,
        nameKey: `open slot ${String(i).padStart(2, "0")}`,
        color: REPO_PALETTE[i % REPO_PALETTE.length]!,
        status: "open",
        firstTaskAt: baseMs + i * 10,
        createdAt: baseMs + i * 10,
        archivedAt: null,
        updatedAt: baseMs + i * 10,
      });
    }
    // Sole archived stream has a later ULID so reopening places it at open slot 51 (off-page)
    const soleArchivedId = mintWorkStreamId(baseMs + 50_000);
    insertWorkStreamRow(db.openDb(), {
      id: soleArchivedId,
      name: "Off-Page Reopened Archive",
      nameKey: "off-page reopened archive",
      color: REPO_PALETTE[4],
      status: "archived",
      firstTaskAt: baseMs + 50_000,
      createdAt: baseMs + 50_000,
      archivedAt: baseMs + 55_000,
      updatedAt: baseMs + 55_000,
    });

    ws.reconcileOnStartup();
    const initialSnap = ws.snapshot()!;
    assert.equal(initialSnap.open.length, 50);
    assert.deepEqual(
      initialSnap.archived.map((s) => s.id),
      [soleArchivedId],
    );
    let clientState = applyWorkStreamSnapshot(INITIAL_WORK_STREAM_STREAM_STATE, initialSnap);

    // Trigger an automatic off-page reopen while post-commit refresh fails
    events.length = 0;
    failSnapshot = true;
    const triggerTask = seedTaskRow(soleArchivedId, "running", "Reopen off-page during outage");
    assert.doesNotThrow(() => registry.upsertTask(triggerTask));
    assert.equal(getWorkStreamRow(soleArchivedId)?.status, "open");
    assert.equal(events.filter((e) => e.type === "work_stream_upsert" || e.type === "work_stream_remove").length, 0);

    // Recover and reduce all live recovery frames onto the existing client state
    failSnapshot = false;
    const recoveredSnap = ws.snapshot()!;
    assert.equal(recoveredSnap.open.length, 50);
    assert.equal(recoveredSnap.archived.length, 0);
    assert.deepEqual(recoveredSnap.totals, { open: 51, archived: 0 });

    for (const ev of events) {
      if (ev.type === "work_stream_remove") {
        clientState = applyWorkStreamRemove(clientState, ev);
      } else if (ev.type === "work_stream_upsert") {
        clientState = applyWorkStreamUpsert(clientState, ev);
      }
    }

    assert.deepEqual(
      clientState.snapshot,
      recoveredSnap,
      "recovered client window must remove the obsolete archived stream and equal a fresh snapshot",
    );
    assert.deepEqual(clientState.latestAutoReopen, {
      kind: "task_inherited",
      streamId: soleArchivedId,
      streamName: "Off-Page Reopened Archive",
      taskId: triggerTask.id,
      taskTitle: "Reopen off-page during outage",
      message: "Off-Page Reopened Archive reopened: Reopen off-page during outage joined this stream",
    });
  } finally {
    ws.dispose();
  }
});

test("TaskManager.update revalidates workStreamId right before commit if destination stream is archived or deleted during async preparation", async () => {
  resetTables();
  setFlag(true);

  let releaseTools: (() => void) | null = null;
  let toolsEntered: (() => void) | null = null;
  const registry = new Registry();
  const ws = new WorkStreamManager(registry);
  registry.setWorkStreams(ws);
  const tasks = new TaskManager(registry, undefined, undefined, undefined, undefined, {
    missionTools: async () => {
      toolsEntered?.();
      await new Promise<void>((resolve) => {
        releaseTools = resolve;
      });
      return { available: true, reason: null };
    },
  });
  tasks.setWorkStreams(ws);

  try {
    ws.reconcileOnStartup();
    const sDelete = ws.create({ name: "Deleted Mid Update", color: REPO_PALETTE[0] });
    const sArchive = ws.create({ name: "Archived Mid Update", color: REPO_PALETTE[1] });
    assert.equal(sDelete.ok && sArchive.ok, true);
    if (!sDelete.ok || !sArchive.ok) return;

    const t1 = tasks.create({
      repoRoot: repo,
      intent: "move into deleted",
      title: "Move into deleted",
      kind: "ship",
      agent: "claude",
      workflowId: null,
      backlog: true,
    });

    // 1. Delete target stream while prepareUpdate awaits missionTools
    const enteredDelete = new Promise<void>((resolve) => {
      toolsEntered = resolve;
    });
    const updateDeletePromise = tasks.update(t1.id, {
      kind: "scout",
      workStreamId: sDelete.stream.id,
    });
    await enteredDelete;
    const deleted = ws.delete(sDelete.stream.id);
    assert.equal(deleted.ok, true);
    releaseTools!();

    const deleteRaceRes = await updateDeletePromise;
    assert.equal(deleteRaceRes.ok, false, "update must refuse destination deleted during async preparation");
    assert.equal(db.getTask(t1.id)?.workStreamId, null, "no dangling workStreamId may be persisted");

    // 2. Archive target stream while prepareUpdate awaits missionTools
    const enteredArchive = new Promise<void>((resolve) => {
      toolsEntered = resolve;
    });
    const updateArchivePromise = tasks.update(t1.id, {
      kind: "scout",
      workStreamId: sArchive.stream.id,
    });
    await enteredArchive;
    const detailArchive = ws.getDetail(sArchive.stream.id)!;
    const archived = await ws.complete(
      sArchive.stream.id,
      { revision: detailArchive.completion.revision, closeSessions: false },
      { cancelTask: async () => ({ ok: true }), closeSession: async () => ({ ok: true }) },
    );
    assert.equal(archived.ok, true);
    assert.equal(getWorkStreamRow(sArchive.stream.id)?.status, "archived");
    releaseTools!();

    const archiveRaceRes = await updateArchivePromise;
    assert.equal(archiveRaceRes.ok, false, "update must refuse destination archived during async preparation");
    assert.equal(db.getTask(t1.id)?.workStreamId, null, "task membership must stay untouched");
    assert.equal(
      getWorkStreamRow(sArchive.stream.id)?.status,
      "archived",
      "refused update must not reopen the archived stream",
    );
  } finally {
    ws.dispose();
  }
});

test("retention settlement preserves concurrent stream move, create refusal leaves legacy parent workUnitId untouched, and persisted partial cancellations are reported", async () => {
  resetTables();
  setFlag(true);

  const registry = new Registry();
  let failSnapOnce = false;
  let clock = 10_000;
  const ws = new WorkStreamManager(registry, {
    now: () => clock,
    beforeSnapshotCompute() {
      if (failSnapOnce) {
        failSnapOnce = false;
        throw new Error("simulated post-reconcile snapshot failure");
      }
    },
  });
  registry.setWorkStreams(ws);
  const tasks = new TaskManager(registry);
  tasks.setWorkStreams(ws);
  const { taskResourceGeneration } = await import("../src/server/task-resource-generation.ts");

  try {
    ws.reconcileOnStartup();
    const sA = ws.create({ name: "Settle A", color: REPO_PALETTE[0] });
    const sB = ws.create({ name: "Settle B", color: REPO_PALETTE[1] });
    assert.equal(sA.ok && sB.ok, true);
    if (!sA.ok || !sB.ok) return;

    // 1. Retention settlement preserves operator's concurrent stream move from sA -> sB
    const staleSnapshot = seedTaskRow(sA.stream.id, "running", "Settling task");
    registry.upsertTask(staleSnapshot);
    const movedRes = await tasks.update(staleSnapshot.id, { workStreamId: sB.stream.id });
    assert.equal(movedRes.ok, true);
    const settleOut = db.settleTaskWithRetentionAdoption({
      settled: { ...staleSnapshot, status: "failed", sessionId: null, updatedAt: Date.now() + 50 },
      expectedStatus: "running",
      expectedGeneration: taskResourceGeneration(staleSnapshot),
      now: Date.now() + 50,
    });
    assert.equal(settleOut.committed, true);
    assert.equal(settleOut.task?.workStreamId, sB.stream.id, "settlement must return current stream B");
    assert.equal(db.getTask(staleSnapshot.id)?.workStreamId, sB.stream.id, "SQLite must keep operator move to stream B");

    // 2. Refused stream in TaskManager.create must NOT stamp workUnitId onto a legacy parent task
    const legacyParent: Task = { ...seedTaskRow(null, "running", "Legacy Parent"), workUnitId: null };
    registry.upsertTask(legacyParent);
    assert.equal(db.getTask(legacyParent.id)?.workUnitId, null);
    assert.throws(() => {
      tasks.create(
        {
          repoRoot: repo,
          intent: "child with bad stream",
          title: "Child bad stream",
          kind: "ship",
          agent: "claude",
          workflowId: null,
          backlog: true,
          workStreamId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        },
        undefined,
        undefined,
        undefined,
        { inherit: [legacyParent.id] },
      );
    });
    assert.equal(
      db.getTask(legacyParent.id)?.workUnitId,
      null,
      "refused creation must not mutate legacy parent's workUnitId",
    );

    // 3. Complete reports a persisted cancellation even when cancelTask returns { ok: false } for cleanup error
    const sPartial = ws.create({ name: "Persisted Cancel Partial", color: REPO_PALETTE[2] });
    assert.equal(sPartial.ok, true);
    if (!sPartial.ok) return;
    const bTask = tasks.create({
      repoRoot: repo,
      intent: "cancel cleanup fails",
      title: "Cleanup fails after cancel",
      kind: "ship",
      agent: "claude",
      workflowId: null,
      backlog: true,
      workStreamId: sPartial.stream.id,
    });
    const detailPartial = ws.getDetail(sPartial.stream.id)!;
    const partialOut = await ws.complete(
      sPartial.stream.id,
      { revision: detailPartial.completion.revision, backlog: "cancel", closeSessions: false },
      {
        cancelTask: async (taskId) => {
          const live = registry.getTask(taskId)!;
          registry.upsertTask({ ...live, status: "cancelled", updatedAt: Date.now() + 100 });
          return { ok: false, error: "worktree cleanup failed after cancel persisted" };
        },
        closeSession: async () => ({ ok: true }),
      },
    );
    assert.equal(partialOut.ok, false);
    if (!partialOut.ok) {
      assert.equal(partialOut.reason, "partial_cancel_failure");
      assert.deepEqual(partialOut.cancelledTasks, [bTask.id], "persisted cancellation must be included in cancelledTasks");
      assert.equal(partialOut.failedCancellations?.length, 1);
    }

    // 3b. Same-count terminal task swap invalidates completion revision without loading full history
    const sSwap = ws.create({ name: "Terminal Swap Guard", color: REPO_PALETTE[4] });
    assert.equal(sSwap.ok, true);
    if (!sSwap.ok) return;
    const doneInStream = seedTaskRow(sSwap.stream.id, "done", "Done originally in stream");
    const doneInDefault = seedTaskRow(null, "done", "Done originally in default");
    registry.upsertTask(doneInStream);
    registry.upsertTask(doneInDefault);
    const swapBefore = ws.getDetail(sSwap.stream.id)!;
    assert.equal(swapBefore.stream.counts.done, 1);
    // Swap one done task out and another done task in: counts remain identical (done=1).
    await tasks.update(doneInStream.id, { workStreamId: null });
    await tasks.update(doneInDefault.id, { workStreamId: sSwap.stream.id });
    const swapAfter = ws.getDetail(sSwap.stream.id)!;
    assert.equal(swapAfter.stream.counts.done, 1);
    assert.notEqual(
      swapAfter.completion.revision,
      swapBefore.completion.revision,
      "same-count terminal swap must change completion revision",
    );
    const staleSwapComplete = await ws.complete(
      sSwap.stream.id,
      { revision: swapBefore.completion.revision, closeSessions: false },
      { cancelTask: async () => ({ ok: true }), closeSession: async () => ({ ok: true }) },
    );
    assert.equal(staleSwapComplete.ok, false);
    if (!staleSwapComplete.ok) {
      assert.equal(staleSwapComplete.reason, "stale");
    }

    // 4. Pruned terminal bound session preserves workStreamId when work-streams toggles off -> on
    const prunedSessId = `sdk:pruned-${randomUUID()}`;
    const prunedTask: Task = {
      ...seedTaskRow(sA.stream.id, "done", "Pruned terminal task"),
      sessionId: prunedSessId,
      completedAt: Date.now(),
    };
    db.upsertTask(prunedTask);
    assert.equal(registry.getTask(prunedTask.id), undefined, "pruned terminal task is in SQLite only, not Registry.tasks");
    registry.registerSdkSession({ id: prunedSessId, agent: "claude", name: "Pruned Bound", cwd: repo });
    const prunedSessLive = registry.getSession(prunedSessId)!;
    (prunedSessLive as { task: unknown }).task = {
      id: prunedTask.id,
      title: prunedTask.title,
      fullTitle: prunedTask.title,
      kind: prunedTask.kind,
      workflowId: null,
      status: "done",
      outcome: "shipped",
      outcomeUrl: null,
      pipelineRun: null,
      scheduleId: null,
      scheduleOccurrenceId: null,
      scheduledFor: null,
      ensemble: null,
      repoPrs: [],
      boundToSession: true,
      workStreamId: sA.stream.id,
    };
    setFlag(false);
    ws.handleFeatureFlagChanged();
    assert.equal(registry.getSession(prunedSessId)?.task?.workStreamId, undefined, "flag off strips workStreamId");

    // 5. Committed reconciliation transitions survive a post-commit snapshot failure and emit once recovered via session event
    // Seed archived stream + non-terminal task while flag is OFF so reconcileNow transitions it on re-enable.
    const archivedStreamId = seedArchivedStream("Survive Snapshot Fail", 3);
    const nonTermTask = seedTaskRow(archivedStreamId, "running", "Keep alive across snapshot fail");
    const events: ServerEvent[] = [];
    const unsub = registry.subscribe((ev) => events.push(ev));
    try {
      events.length = 0;
      setFlag(true);
      failSnapOnce = true;
      assert.throws(() => ws.handleFeatureFlagChanged(), /simulated post-reconcile snapshot failure/);
      assert.equal(getWorkStreamRow(archivedStreamId)?.status, "open", "reconcile tx already committed");
      assert.equal(events.filter((e) => e.type === "work_stream_upsert").length, 0);

      // Session observation recovers the projection after cooldown and emits the preserved reconciled notice
      clock += 3_000;
      const sessId = `sdk:recover-${randomUUID()}`;
      registry.registerSdkSession({ id: sessId, agent: "claude", name: "Recover Sess", cwd: repo });
      const reopenedUpsert = events.find(
        (e): e is Extract<ServerEvent, { type: "work_stream_upsert" }> =>
          e.type === "work_stream_upsert" && e.autoReopen?.streamId === archivedStreamId,
      );
      assert.ok(reopenedUpsert?.autoReopen, "session-triggered recovery must emit preserved reconciled autoReopen notice");
      assert.equal(reopenedUpsert.autoReopen.taskId, nonTermTask.id);
      assert.equal(
        registry.getSession(prunedSessId)?.task?.workStreamId,
        sA.stream.id,
        "resyncAllSessionTasks must restore pruned terminal task workStreamId from SQLite",
      );
    } finally {
      unsub();
    }
  } finally {
    ws.dispose();
  }
});
