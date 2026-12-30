import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { WORK_STREAMS_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { canonicalEnsembleJson } from "../src/shared/ensemble.ts";
import { REPO_PALETTE } from "../src/shared/repo-palette.ts";
import type { TaskCandidate, TaskSourceInstance } from "../src/shared/task-source.ts";
import type { Task, TaskSummary } from "../src/shared/types.ts";
import type { MemberTaskRequest, ReplacementTaskRequest } from "../src/server/ensembles/engine.ts";
import type { QueueManager } from "../src/server/queue.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import { mkSession } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-work-stream-creation-home-");
const repos = tempDir("mission-work-stream-creation-repos-");
process.env.MISSION_HOME = home;
process.env.HARNESS_WORKSPACE_DIRS = repos;
process.env.HARNESS_REPOS_CACHE_MS = "0";

const db = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReportManager } = await import("../src/server/reports.ts");
const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { runRetro } = await import("../src/server/retro.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ScheduleManager } = await import("../src/server/schedules/manager.ts");
const scheduleStore = await import("../src/server/schedules/store.ts");
const { ingestSweep } = await import("../src/server/task-sources/ingest.ts");
const { TaskManager, RESIDENT_LAUNCH_TASK_CREATE } = await import("./helpers/task-manager-fixture.ts");
const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
const { TaskWorkStreamError } = await import("../src/server/tasks.ts");
const { WorkStreamManager } = await import("../src/server/work-streams/index.ts");
const { archiveWorkStreamRow, getWorkStreamRow } = await import("../src/server/work-streams/store.ts");
const { EnsembleEngine } = await import("../src/server/ensembles/engine.ts");
const { EnsembleStore, clearEnsembleTables } = await import("../src/server/ensembles/store.ts");
const { TaskManagerGateway } = await import("../src/server/ensembles/member-launch.ts");
const { createFinalizeDeps } = await import("../src/server/ensembles/finalize-deps.ts");
const { EnsembleManager } = await import("../src/server/ensembles/manager.ts");
const { FakeGateway, FakeFinalize, stubAdapters, singleWavePlan, twoWavePlan, decidePlan, runInsert } = await import("./ensemble-fixture.ts");

const repo = (() => {
  const dir = join(repos, "repo-create");
  execFileSync("mkdir", ["-p", dir]);
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", dir, "commit", "--allow-empty", "-m", "init", "-q"]);
  return realpathSync(dir);
})();

const repoB = (() => {
  const dir = join(repos, "repo-create-b");
  execFileSync("mkdir", ["-p", dir]);
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", dir, "commit", "--allow-empty", "-m", "init", "-q"]);
  return realpathSync(dir);
})();

const repoHeadSha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

setWorkflowPolicy({ kindWorkflowDefaults: { ship: null, bugfix: null, scout: null, document: null } });

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
  rmSync(repos, { recursive: true, force: true });
});

function setFlag(enabled: boolean): void {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: WORK_STREAMS_FLAG_ID, enabled }).ok, true);
}

const OP_HEADERS = { host: "127.0.0.1:7317", "content-type": "application/json" };

function setup() {
  const d = db.openDb();
  clearEnsembleTables(d);
  d.exec("DELETE FROM reports; DELETE FROM task_source_seen; DELETE FROM task_repos; DELETE FROM tasks; DELETE FROM work_streams;");
  for (const existing of scheduleStore.listSchedules()) {
    scheduleStore.archiveSchedule(existing.id, Date.now());
  }
  const registry = new Registry();
  const ws = new WorkStreamManager(registry);
  registry.setWorkStreams(ws);
  const tasks = new TaskManager(registry);
  tasks.setWorkStreams(ws);
  tasks.dispatch = async (id: string) => {
    const t = tasks.get(id);
    return t ? { ok: true, task: t } : { ok: false, error: "no such task" };
  };
  const reports = new ReportManager(registry);
  const app = buildApp({ registry, reviews: {} as ReviewManager, tasks, queues: {} as QueueManager, reports, workStreams: ws });
  return { registry, ws, tasks, reports, app };
}

async function postTask(app: ReturnType<typeof buildApp>, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const res = await app.request("/api/tasks", {
    method: "POST",
    headers: { ...OP_HEADERS, ...headers },
    body: JSON.stringify({
      repoRoot: repo,
      title: `Task ${randomUUID().slice(0, 6)}`,
      intent: "Do the work",
      kind: "ship",
      agent: "claude",
      workflowId: null,
      backlog: true,
      ...body,
    }),
  });
  return { status: res.status, body: (await res.json()) as Task & { error?: string } };
}

async function mcpCreate(
  app: ReturnType<typeof buildApp>,
  path: "/mcp/tasks" | "/mcp/v2/tasks" | "/mcp/v3/tasks",
  sessionId: string | null,
  body: Record<string, unknown> = {},
) {
  const res = await app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": ensureToken() },
    body: JSON.stringify({
      env: {},
      sessionId,
      cwd: repo,
      repoRoot: repo,
      title: `MCP ${randomUUID().slice(0, 6)}`,
      intent: "Subtask",
      ...(path === "/mcp/v3/tasks" ? { workflowId: null } : {}),
      ...body,
    }),
  });
  return { status: res.status, body: (await res.json()) as Task & { error?: string } };
}

test("table-driven creation paths cover Dispatch, MCP v1/v2/v3, ensembles, retro, chat retry, follow-ups, residents, schedules/sources, and flag-off suppression", async () => {
  setFlag(true);
  const { registry, ws, tasks, reports, app } = setup();
  try {
    ws.reconcileOnStartup();
    const open = ws.create({ name: "Payments v2", color: REPO_PALETTE[0] });
    const other = ws.create({ name: "Auth v2", color: REPO_PALETTE[2] });
    const archived = ws.create({ name: "Archived Launch", color: REPO_PALETTE[3] });
    assert.equal(open.ok && other.ok && archived.ok, true);
    if (!open.ok || !other.ok || !archived.ok) return;
    archiveWorkStreamRow(db.openDb(), archived.stream.id, Date.now());

    // 1. Dispatch / Add to backlog: explicit open, explicit null, omitted, archived refusal
    const dispatchedOpen = await postTask(app, { workStreamId: open.stream.id });
    assert.equal(dispatchedOpen.status, 200);
    assert.equal(dispatchedOpen.body.workStreamId, open.stream.id);

    const dispatchedDefault = await postTask(app, { workStreamId: null });
    assert.equal(dispatchedDefault.status, 200);
    assert.equal(dispatchedDefault.body.workStreamId, null);

    const dispatchedOmitted = await postTask(app, {});
    assert.equal(dispatchedOmitted.status, 200);
    assert.equal(dispatchedOmitted.body.workStreamId, null);

    const dispatchedArchived = await postTask(app, { workStreamId: archived.stream.id });
    assert.equal(dispatchedArchived.status, 409);

    // 2. All MCP create_task versions inherit from genuinely bound caller task even with workUnit: "new"
    const boundSessionId = `sdk:${randomUUID()}`;
    registry.registerSdkSession({ id: boundSessionId, agent: "claude", name: "Parent", cwd: repo });
    registry.upsertTask({
      ...registry.getTask(dispatchedOpen.body.id)!,
      status: "running",
      sessionId: boundSessionId,
      updatedAt: Date.now(),
    });
    for (const path of ["/mcp/tasks", "/mcp/v2/tasks", "/mcp/v3/tasks"] as const) {
      const created = await mcpCreate(app, path, boundSessionId, { workUnit: "new" });
      assert.equal(created.status, 200, `${path} should succeed`);
      assert.equal(created.body.workStreamId, open.stream.id, `${path} must inherit bound task stream`);

      // Cross-repository inheritance: parent in `repo`, child filed into `repoB` must still inherit parent's stream in SQLite
      const crossRepo = await mcpCreate(app, path, boundSessionId, { repoRoot: repoB, workUnit: "new" });
      assert.equal(crossRepo.status, 200, `${path} cross-repo child should succeed`);
      assert.equal(crossRepo.body.repoRoot, repoB);
      assert.equal(crossRepo.body.workStreamId, open.stream.id, `${path} must inherit stream across repositories`);
      assert.equal(db.getTask(crossRepo.body.id)?.repoRoot, repoB);
      assert.equal(db.getTask(crossRepo.body.id)?.workStreamId, open.stream.id);
    }

    // Unbound session (only cwd match, no session_id binding) -> Default
    const unboundSessionId = `sdk:${randomUUID()}`;
    registry.registerSdkSession({ id: unboundSessionId, agent: "claude", name: "Unbound", cwd: repo });
    const mcpUnbound = await mcpCreate(app, "/mcp/v3/tasks", unboundSessionId);
    assert.equal(mcpUnbound.status, 200);
    assert.equal(mcpUnbound.body.workStreamId, null);

    // Sessionless MCP -> Default
    const mcpNone = await mcpCreate(app, "/mcp/v3/tasks", null);
    assert.equal(mcpNone.status, 200);
    assert.equal(mcpNone.body.workStreamId, null);

    // 3. Retro follow-up AND session-based retro filing (`runRetro` in `src/server/retro.ts`)
    const retroSource = tasks.create({
      repoRoot: repo,
      title: "Retro Source",
      intent: "Ship it",
      kind: "ship",
      agent: "claude",
      workflowId: null,
      backlog: true,
      workStreamId: open.stream.id,
    });
    const retroTask = tasks.createRetroFollowup({
      sourceTask: retroSource,
      sourceEpisodeId: "ep-1",
      sourceSessionId: boundSessionId,
      title: "Retro follow-up",
      intent: "Run retro",
      agent: "claude",
    });
    assert.equal(retroTask.workStreamId, open.stream.id);
    assert.equal(db.getTask(retroTask.id)?.workStreamId, open.stream.id);

    const mkSummary = (t: Task, boundToSession: boolean): TaskSummary => ({
      id: t.id,
      title: t.title,
      fullTitle: t.title,
      kind: t.kind,
      workflowId: t.workflowId,
      status: "done",
      outcome: null,
      outcomeUrl: null,
      pipelineRun: null,
      scheduleId: null,
      scheduleOccurrenceId: null,
      scheduledFor: null,
      ensemble: null,
      repoPrs: [],
      boundToSession,
      workStreamId: t.workStreamId,
    });

    const boundExitedSession = mkSession({
      id: `retro-bound-${randomUUID()}`,
      agent: "claude",
      runtime: "terminal",
      state: "exited",
      terminals: [],
      cwd: repo,
      repoRoot: repo,
      task: mkSummary(retroSource, true),
    });
    const sessionRetroBound = await runRetro(boundExitedSession, {
      tasks,
      promptBlocker: () => null,
      resolveRepoRoot: async () => ({ ok: true as const, repoRoot: repo }),
      skillForAgent: () => ({ ok: true as const, command: "/retro" }),
      requireSkill: () => ({ ok: true as const, command: "/retro" }),
      remember: () => {},
      retroTaskIdForSession: () => null,
      recordRetroTask: () => {},
    });
    assert.equal(sessionRetroBound.kind, "dispatched");
    if (sessionRetroBound.kind === "dispatched") {
      assert.equal(sessionRetroBound.task.workStreamId, open.stream.id);
      assert.equal(db.getTask(sessionRetroBound.task.id)?.workStreamId, open.stream.id);
    }

    const unboundExitedSession = mkSession({
      id: `retro-unbound-${randomUUID()}`,
      agent: "claude",
      runtime: "terminal",
      state: "exited",
      terminals: [],
      cwd: repo,
      repoRoot: repo,
      task: mkSummary(retroSource, false),
    });
    const sessionRetroUnbound = await runRetro(unboundExitedSession, {
      tasks,
      promptBlocker: () => null,
      resolveRepoRoot: async () => ({ ok: true as const, repoRoot: repo }),
      skillForAgent: () => ({ ok: true as const, command: "/retro" }),
      requireSkill: () => ({ ok: true as const, command: "/retro" }),
      remember: () => {},
      retroTaskIdForSession: () => null,
      recordRetroTask: () => {},
    });
    assert.equal(sessionRetroUnbound.kind, "dispatched");
    if (sessionRetroUnbound.kind === "dispatched") {
      assert.equal(sessionRetroUnbound.task.workStreamId, null, "cwd-only unbound retro session must land in Default");
      assert.equal(db.getTask(sessionRetroUnbound.task.id)?.workStreamId, null);
    }

    // 4. Failed chat retry (`POST /api/launch-failures/retry` -> `fileChatRetry`) inherits named stream
    const failedChatRes = await postTask(app, {
      title: "Failed chat",
      intent: "Discuss payments",
      kind: "chat",
      backlog: false,
      workStreamId: open.stream.id,
    });
    assert.equal(failedChatRes.status, 200);
    const failedChat = failedChatRes.body;
    registry.upsertTask({
      ...failedChat,
      status: "failed",
      sessionId: null,
      error: "process exited before start",
      completedAt: Date.now(),
      launchFailure: {
        at: Date.now(),
        phase: "launch",
        dismissedAt: null,
        reportTaskId: null,
        residentProfileId: null,
        sessionKept: false,
      },
      updatedAt: Date.now() + 1,
    });
    const chatRetryRes = await app.request("/api/launch-failures/retry", {
      method: "POST",
      headers: OP_HEADERS,
      body: JSON.stringify({ taskId: failedChat.id }),
    });
    assert.equal(chatRetryRes.status, 200);
    const chatRetryBody = (await chatRetryRes.json()) as { ok: true; task: Task };
    assert.notEqual(chatRetryBody.task.id, failedChat.id);
    assert.equal(chatRetryBody.task.workStreamId, open.stream.id);
    assert.equal(db.getTask(chatRetryBody.task.id)?.workStreamId, open.stream.id);

    // Failed chat retry whose source task sits in an archived stream inherits AND auto-reopens it
    const archivedChatStream = ws.create({ name: "Archived Chat Retry", color: REPO_PALETTE[4] });
    assert.equal(archivedChatStream.ok, true);
    if (!archivedChatStream.ok) return;
    const failedArchivedChatRes = await postTask(app, {
      title: "Archived failed chat",
      intent: "Retry archived chat",
      kind: "chat",
      backlog: false,
      workStreamId: archivedChatStream.stream.id,
    });
    assert.equal(failedArchivedChatRes.status, 200);
    const failedArchivedChat = failedArchivedChatRes.body;
    registry.upsertTask({
      ...failedArchivedChat,
      status: "failed",
      sessionId: null,
      error: "could not start",
      completedAt: Date.now(),
      launchFailure: {
        at: Date.now(),
        phase: "launch",
        dismissedAt: null,
        reportTaskId: null,
        residentProfileId: null,
        sessionKept: false,
      },
      updatedAt: Date.now() + 2,
    });
    archiveWorkStreamRow(db.openDb(), archivedChatStream.stream.id, Date.now());
    assert.equal(getWorkStreamRow(archivedChatStream.stream.id)?.status, "archived");
    const archivedChatRetryRes = await app.request("/api/launch-failures/retry", {
      method: "POST",
      headers: OP_HEADERS,
      body: JSON.stringify({ taskId: failedArchivedChat.id }),
    });
    assert.equal(archivedChatRetryRes.status, 200);
    const archivedChatRetryBody = (await archivedChatRetryRes.json()) as { ok: true; task: Task };
    assert.equal(archivedChatRetryBody.task.workStreamId, archivedChatStream.stream.id);
    assert.equal(db.getTask(archivedChatRetryBody.task.id)?.workStreamId, archivedChatStream.stream.id);
    assert.equal(getWorkStreamRow(archivedChatStream.stream.id)?.status, "open", "chat retry must auto-reopen archived stream");

    // 5. Report follow-up (`POST /api/reports/:id/follow-up` -> `followUpTasks.create`) inherits originalTaskId stream
    const reportSessId = `sdk:${randomUUID()}`;
    const reportSourceTask = tasks.create({
      repoRoot: repo,
      title: "Report source task",
      intent: "Investigate billing",
      kind: "ship",
      agent: "claude",
      workflowId: null,
      backlog: true,
      workStreamId: open.stream.id,
    });
    registry.registerSdkSession({ id: reportSessId, agent: "claude", name: "Reporter", cwd: repo, repoRoot: repo });
    registry.upsertTask({ ...reportSourceTask, status: "running", sessionId: reportSessId, updatedAt: Date.now() + 3 });
    const reportSess = registry.getSession(reportSessId)!;
    const postedReport = await reports.post(reportSess, {
      title: "Billing audit report",
      body: "Found two edge cases to follow up on.",
    });
    // Mark session exited so the report follow-up takes the new follow-up task path
    registry.applyDriverEvent(reportSessId, { kind: "exited", reason: "done", resumable: false });
    const followUpRes = await app.request(`/api/reports/${postedReport.id}/follow-up`, {
      method: "POST",
      headers: OP_HEADERS,
      body: JSON.stringify({ text: "Fix both edge cases now" }),
    });
    assert.equal(followUpRes.status, 200);
    const followUpBody = (await followUpRes.json()) as { taskId: string };
    assert.ok(followUpBody.taskId);
    assert.equal(db.getTask(followUpBody.taskId)?.workStreamId, open.stream.id);

    // 6. Recurring missions (`ScheduleManager`) and task sources (`ingestSweep`) default to null in Phase 1
    const t0 = Date.parse("2026-07-23T08:00:00Z");
    const nine = Date.parse("2026-07-23T09:00:00Z");
    const clock = { now: t0 };
    let seq = 0;
    const scheduleManager = new ScheduleManager({
      tasks,
      now: () => clock.now,
      uuid: () => `ws-sched-${++seq}`,
      resolveRepoRoot: async () => ({ ok: true as const, repoRoot: repo }),
      notifier: { upsert: () => {}, remove: () => {} },
      log: () => {},
    });
    const schedCreated = await scheduleManager.create({
      name: "Nightly check",
      expression: "0 9 * * *",
      timezone: "UTC",
      overlapPolicy: "allow",
      missedPolicy: "coalesce-latest",
      completionPolicy: "manual",
      template: {
        title: "Nightly run",
        intent: "Run nightly verification",
        repoRoot: repo,
        kind: "ship",
        agent: "claude",
        priority: null,
        labels: [],
        model: null,
        effort: null,
        workflowId: null,
      },
    });
    assert.equal(schedCreated.ok, true);
    if (schedCreated.ok) {
      clock.now = nine + 5_000;
      await scheduleManager.tick();
      const scheduledRows = db.listTasks().filter((t) => t.scheduleId === schedCreated.schedule.id);
      assert.equal(scheduledRows.length, 1);
      assert.equal(scheduledRows[0]!.workStreamId, null, "schedules must default to null in Phase 1");
    }

    const sourceInst: TaskSourceInstance = {
      id: "src-ws-1",
      kind: "github-issues",
      label: "issues",
      enabled: true,
      repoRoot: repo,
      intervalMs: 900_000,
      keepUpdated: false,
      writeback: false,
      defaults: { kind: "ship", agent: "claude", priority: null, labels: [], enabled: true },
      maxPerSweep: 25,
      config: {},
    } as unknown as TaskSourceInstance;
    const candidate: TaskCandidate = {
      ref: { sourceId: sourceInst.id, externalId: "owner/repo#42", url: "https://example.test/42" },
      title: "Ingested issue",
      intent: "Fix issue 42",
      repoRoot: repo,
    };
    const sweepReport = await ingestSweep(sourceInst, { items: [candidate], error: null }, tasks, {
      resolveRepoRoot: async () => ({ ok: true as const, repoRoot: repo }),
      log: () => {},
    });
    assert.equal(sweepReport.filed, 1);
    const ingestedTask = db.listTasks().find((t) => t.source?.externalId === "owner/repo#42");
    assert.ok(ingestedTask);
    assert.equal(ingestedTask.workStreamId, null, "task sources must default to null in Phase 1");

    // 7. Inheriting an archived stream automatically reopens it in the same write (D21)
    archiveWorkStreamRow(db.openDb(), other.stream.id, Date.now());
    const archivedParent = tasks.create({
      repoRoot: repo,
      title: "Archived parent",
      intent: "Done work",
      kind: "ship",
      agent: "claude",
      workflowId: null,
      backlog: true,
    });
    db.openDb().prepare("UPDATE tasks SET work_stream_id = ?, status = 'done' WHERE id = ?").run(other.stream.id, archivedParent.id);
    assert.equal(getWorkStreamRow(other.stream.id)?.status, "archived");
    const inheritedChild = tasks.create(
      { repoRoot: repo, title: "Child of archived", intent: "Continue", kind: "ship", agent: "claude", workflowId: null, backlog: true },
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      { inherit: [archivedParent.id] },
    );
    assert.equal(inheritedChild.workStreamId, other.stream.id);
    assert.equal(getWorkStreamRow(other.stream.id)?.status, "open", "inherited task must auto-reopen archived stream");

    // 8. EnsembleManager persists launch workStreamId, honors idempotency fingerprint on workStreamId, and refuses archived stream
    const ensembles = new EnsembleManager(registry, undefined, {
      agentBinPresent: async () => true,
      missionMcpAvailable: async () => true,
    });
    const idemSourceKey = `ws-ens-idem-${randomUUID()}`;
    const ensRes = await ensembles.create({
      sourceKey: idemSourceKey,
      title: "Ensemble Test",
      intent: "Build feature",
      repoRoot: repo,
      strategyId: "best_of_n",
      strategyConfig: { count: 2 },
      workStreamId: open.stream.id,
    });
    assert.equal(ensRes.ok, true);
    if (ensRes.ok) {
      assert.equal(ensRes.created, true);
      assert.equal(ensRes.run.workStreamId, open.stream.id);

      // Replaying identical sourceKey + identical workStreamId reuses the original run
      const replaySame = await ensembles.create({
        sourceKey: idemSourceKey,
        title: "Ensemble Test",
        intent: "Build feature",
        repoRoot: repo,
        strategyId: "best_of_n",
        strategyConfig: { count: 2 },
        workStreamId: open.stream.id,
      });
      assert.equal(replaySame.ok, true);
      if (replaySame.ok) {
        assert.equal(replaySame.created, false);
        assert.equal(replaySame.run.id, ensRes.run.id);
        assert.equal(replaySame.run.workStreamId, open.stream.id);
      }

      // Replaying same sourceKey with a different workStreamId (or null) returns structured request_conflict
      const replayDiff = await ensembles.create({
        sourceKey: idemSourceKey,
        title: "Ensemble Test",
        intent: "Build feature",
        repoRoot: repo,
        strategyId: "best_of_n",
        strategyConfig: { count: 2 },
        workStreamId: other.stream.id,
      });
      assert.equal(replayDiff.ok, false);
      if (!replayDiff.ok) {
        assert.equal(replayDiff.reason, "request_conflict");
      }

      const replayDefault = await ensembles.create({
        sourceKey: idemSourceKey,
        title: "Ensemble Test",
        intent: "Build feature",
        repoRoot: repo,
        strategyId: "best_of_n",
        strategyConfig: { count: 2 },
        workStreamId: null,
      });
      assert.equal(replayDefault.ok, false);
      if (!replayDefault.ok) {
        assert.equal(replayDefault.reason, "request_conflict");
      }
    }

    // Pre-schema-179 Ensemble run (persisted fingerprint computed without `workStreamId` and `work_stream_id = NULL`)
    // must still replay idempotently on omitted or null `workStreamId`, while conflicting on a named stream.
    const legacySourceKey = `ws-ens-legacy-${randomUUID()}`;
    const legacyCreated = await ensembles.create({
      sourceKey: legacySourceKey,
      title: "Legacy Ensemble",
      intent: "Build legacy",
      repoRoot: repo,
      strategyId: "best_of_n",
      strategyConfig: { count: 2 },
    });
    assert.equal(legacyCreated.ok, true);
    if (legacyCreated.ok) {
      const storedRow = db
        .openDb()
        .prepare(`SELECT request_fingerprint, strategy_config_json, strategy_version FROM ensemble_runs WHERE id = ?`)
        .get(legacyCreated.run.id) as {
        request_fingerprint: string;
        strategy_config_json: string;
        strategy_version: number;
      };
      const legacyHashWithoutWorkStreamId = createHash("sha256")
        .update(
          canonicalEnsembleJson({
            sourceKind: "manual",
            sourceId: null,
            title: "Legacy Ensemble",
            intent: "Build legacy",
            repoRoot: repo,
            strategyId: "best_of_n",
            strategyVersion: null,
            config: JSON.parse(storedRow.strategy_config_json),
            workflow: null,
          }),
        )
        .digest("hex");
      assert.equal(
        storedRow.request_fingerprint,
        legacyHashWithoutWorkStreamId,
        "Default Ensemble fingerprint must remain byte-identical to pre-schema-179 hash",
      );
      const replayLegacyOmitted = await ensembles.create({
        sourceKey: legacySourceKey,
        title: "Legacy Ensemble",
        intent: "Build legacy",
        repoRoot: repo,
        strategyId: "best_of_n",
        strategyConfig: { count: 2 },
      });
      assert.equal(replayLegacyOmitted.ok, true);
      if (replayLegacyOmitted.ok) {
        assert.equal(replayLegacyOmitted.created, false);
        assert.equal(replayLegacyOmitted.run.id, legacyCreated.run.id);
      }
      const replayLegacyNull = await ensembles.create({
        sourceKey: legacySourceKey,
        title: "Legacy Ensemble",
        intent: "Build legacy",
        repoRoot: repo,
        strategyId: "best_of_n",
        strategyConfig: { count: 2 },
        workStreamId: null,
      });
      assert.equal(replayLegacyNull.ok, true);
      if (replayLegacyNull.ok) {
        assert.equal(replayLegacyNull.created, false);
        assert.equal(replayLegacyNull.run.id, legacyCreated.run.id);
      }
      const replayLegacyNamed = await ensembles.create({
        sourceKey: legacySourceKey,
        title: "Legacy Ensemble",
        intent: "Build legacy",
        repoRoot: repo,
        strategyId: "best_of_n",
        strategyConfig: { count: 2 },
        workStreamId: open.stream.id,
      });
      assert.equal(replayLegacyNamed.ok, false);
      if (!replayLegacyNamed.ok) {
        assert.equal(replayLegacyNamed.reason, "request_conflict");
      }
    }

    const ensArchived = await ensembles.create({
      sourceKey: `ws-ens-arch-${randomUUID()}`,
      title: "Ensemble Archived",
      intent: "Should refuse",
      repoRoot: repo,
      strategyId: "best_of_n",
      strategyConfig: { count: 2 },
      workStreamId: archived.stream.id,
    });
    assert.equal(ensArchived.ok, false);

    // 9. Residents always belong to Default and cannot be moved
    const resident = tasks.create(
      {
        repoRoot: repo,
        title: "Resident run",
        intent: "Watch fleet",
        kind: "resident",
        agent: "claude",
        workflowId: null,
        backlog: false,
      },
      { id: randomUUID(), resident: { runId: "res-1" } },
      RESIDENT_LAUNCH_TASK_CREATE,
    );
    assert.equal(resident.workStreamId, null);
    assert.throws(
      () =>
        tasks.create(
          {
            repoRoot: repo,
            title: "Bad resident",
            intent: "Watch",
            kind: "resident",
            agent: "claude",
            workflowId: null,
            backlog: false,
            workStreamId: open.stream.id,
          },
          { id: randomUUID(), resident: { runId: "res-2" } },
          RESIDENT_LAUNCH_TASK_CREATE,
        ),
      TaskWorkStreamError,
    );
    const moveRes = await tasks.update(resident.id, { workStreamId: open.stream.id });
    assert.equal(moveRes.ok, false);

    // 10. Flag OFF: rejects explicit selection, suppresses inheritance, preserves stored ids, keeps ordinary writes usable
    setFlag(false);
    ws.handleFeatureFlagChanged();
    const offExplicit = await postTask(app, { workStreamId: open.stream.id });
    assert.equal(offExplicit.status, 400);
    const offOrdinary = await postTask(app, {});
    assert.equal(offOrdinary.status, 200);
    assert.equal(offOrdinary.body.workStreamId, null);
    const offInherited = await mcpCreate(app, "/mcp/v3/tasks", boundSessionId);
    assert.equal(offInherited.status, 200);
    assert.equal("workStreamId" in offInherited.body, false, "flag off hides workStreamId from MCP create responses");
    assert.equal(db.getTask(offInherited.body.id)?.workStreamId, null, "flag off must suppress stream inheritance");
    assert.equal(db.getTask(dispatchedOpen.body.id)?.workStreamId, open.stream.id, "stored ids preserved while off");
  } finally {
    reports.stop();
    ws.dispose();
  }
});

test("EnsembleEngine carries persisted workStreamId across waves, moved-member retries, unavailable-source fallbacks, and winner replacements", async () => {
  setFlag(true);
  const { registry, ws, tasks, reports } = setup();

  function engineHarness(finalizeSafeIdle: boolean) {
    const productionGateway = new TaskManagerGateway(tasks, registry);
    class StoringGateway extends FakeGateway {
      override create(request: MemberTaskRequest): void {
        productionGateway.create(request);
        super.create(request);
      }
    }
    const productionFinalize = createFinalizeDeps({ registry, tasks, workflows: createTestWorkflowRouter() });
    class StoringFinalize extends FakeFinalize {
      override async materializeReplacement(request: ReplacementTaskRequest) {
        const stored = await productionFinalize.materializeReplacement(request);
        assert.equal(stored.ok, true, JSON.stringify(stored));
        return super.materializeReplacement(request);
      }
    }
    const gateway = new StoringGateway();
    const finalize = new StoringFinalize();
    finalize.safeIdle = finalizeSafeIdle;
    const store = new EnsembleStore(db.openDb());
    const engine = new EnsembleEngine({
      store,
      tasks: gateway,
      publish: () => {},
      adapters: stubAdapters(),
      finalize,
      now: () => 1_000,
      armTimer: () => () => {},
    });
    return { store, gateway, finalize, engine };
  }

  try {
    ws.reconcileOnStartup();
    const launchStream = ws.create({ name: "Launch Stream", color: REPO_PALETTE[0] });
    const movedStream = ws.create({ name: "Moved Stream", color: REPO_PALETTE[1] });
    const peerStream = ws.create({ name: "Peer Stream", color: REPO_PALETTE[2] });
    assert.equal(launchStream.ok && movedStream.ok && peerStream.ok, true);
    if (!launchStream.ok || !movedStream.ok || !peerStream.ok) return;

    // 1. Multi-wave launch: wave 1 & wave 2 both inherit persisted run.workStreamId even if a wave-1 peer moved
    {
      const { store, gateway, engine } = engineHarness(true);
      const { run } = store.createRun(
        runInsert(twoWavePlan(2), {
          sourceKey: `ws-two-wave-${randomUUID()}`,
          repoRoot: repo,
          baseSha: repoHeadSha,
          workStreamId: launchStream.stream.id,
        }),
      );
      await engine.launch(run.id);
      const wave1Tasks = gateway.created.slice();
      assert.equal(wave1Tasks.length, 2);
      for (const req of wave1Tasks) {
        assert.equal(db.getTask(req.taskId)?.workStreamId, launchStream.stream.id);
      }

      // Move first wave-1 peer to movedStream before wave 2 spawns
      await tasks.update(wave1Tasks[0]!.taskId, { workStreamId: movedStream.stream.id });

      // Complete both wave-1 members so the engine launches wave 2
      for (const req of wave1Tasks) {
        gateway.running(req.taskId, `/wt/${req.taskId}`);
        await engine.wake(run.id);
        const memberId = store.listAttempts(run.id).find((a) => a.taskId === req.taskId)!.memberId;
        await engine.submit({
          runId: run.id,
          memberId,
          claims: { summary: "wave 1 done", checks: [], testEvidence: null },
          source: "mcp",
          requireWorktree: null,
        });
      }

      const wave2Req = gateway.created.find((r) => !wave1Tasks.some((w1) => w1.taskId === r.taskId));
      assert.ok(wave2Req, "engine must create wave 2 member task");
      assert.equal(
        db.getTask(wave2Req.taskId)?.workStreamId,
        launchStream.stream.id,
        "subsequent wave must inherit persisted run launch workStreamId, not a moved wave-1 peer",
      );
    }

    // 2. Retry of moved member inherits that member's stream; fallback to persisted run.workStreamId when source task is unavailable
    {
      const { store, gateway, engine } = engineHarness(true);
      const { run } = store.createRun(
        runInsert(singleWavePlan(2, { maxMembers: 4 }), {
          sourceKey: `ws-retry-${randomUUID()}`,
          repoRoot: repo,
          baseSha: repoHeadSha,
          workStreamId: launchStream.stream.id,
        }),
      );
      await engine.launch(run.id);
      const [first, second] = gateway.created;
      assert.ok(first && second);
      assert.equal(db.getTask(first.taskId)?.workStreamId, launchStream.stream.id);
      assert.equal(db.getTask(second.taskId)?.workStreamId, launchStream.stream.id);

      // Move member 1 to movedStream and member 2 to peerStream, then retry member 1 through the real engine
      await tasks.update(first.taskId, { workStreamId: movedStream.stream.id });
      await tasks.update(second.taskId, { workStreamId: peerStream.stream.id });
      const member1Id = store.listAttempts(run.id).find((a) => a.taskId === first.taskId)!.memberId;
      gateway.fail(first.taskId);
      await engine.wake(run.id);
      gateway.vanish(first.taskId);
      assert.equal(await engine.retryMember(run.id, member1Id), true);
      const retry1 = gateway.created.at(-1)!;
      assert.notEqual(retry1.taskId, first.taskId);
      assert.equal(
        db.getTask(retry1.taskId)?.workStreamId,
        movedStream.stream.id,
        "member retry must inherit its prior attempt's moved stream, not an arbitrary peer",
      );

      // Remove retry1's Task from both Registry and SQLite so source task is unavailable -> next retry falls back to persisted run.workStreamId
      registry.removeTask(retry1.taskId);
      gateway.fail(retry1.taskId);
      await engine.wake(run.id);
      gateway.vanish(retry1.taskId);
      assert.equal(await engine.retryMember(run.id, member1Id), true);
      const retry2 = gateway.created.at(-1)!;
      assert.notEqual(retry2.taskId, retry1.taskId);
      assert.equal(
        db.getTask(retry2.taskId)?.workStreamId,
        launchStream.stream.id,
        "member retry must fall back to persisted run launch workStreamId when source task is unavailable",
      );
    }

    // 3. Winner replacement inherits the winner's moved stream (not an arbitrary moved peer)
    {
      const { store, gateway, finalize, engine } = engineHarness(false);
      const { run } = store.createRun(
        runInsert(decidePlan(2, 2), {
          sourceKey: `ws-replace-winner-${randomUUID()}`,
          repoRoot: repo,
          baseSha: repoHeadSha,
          workStreamId: launchStream.stream.id,
        }),
      );
      await engine.launch(run.id);
      for (const dispatch of gateway.dispatched.slice()) {
        gateway.running(dispatch.taskId, `/wt/${dispatch.taskId}`);
        await engine.wake(run.id);
        const memberId = store.listAttempts(run.id).find((a) => a.taskId === dispatch.taskId)!.memberId;
        await engine.submit({
          runId: run.id,
          memberId,
          claims: { summary: "done", checks: [], testEvidence: null },
          source: "mcp",
          requireWorktree: null,
        });
      }
      const loser = store.listMembers(run.id).find((m) => m.ordinal === 1)!;
      const winner = store.listMembers(run.id).find((m) => m.ordinal === 2)!;
      const loserAttempt = store.listAttempts(run.id).find((a) => a.memberId === loser.id)!;
      const winnerAttempt = store.listAttempts(run.id).find((a) => a.memberId === winner.id)!;
      assert.ok(loserAttempt.taskId && winnerAttempt.taskId);
      await tasks.update(loserAttempt.taskId, { workStreamId: peerStream.stream.id });
      await tasks.update(winnerAttempt.taskId, { workStreamId: movedStream.stream.id });

      const artifact = store
        .listArtifacts(run.id)
        .find((a) => a.status === "ready" && a.kind === "commit" && a.attemptId === winnerAttempt.id)!;
      const decided = await engine.decide({
        runId: run.id,
        requestId: `req-${randomUUID()}`,
        expectedStatus: "awaiting_decision",
        selection: { kind: "selected", artifactId: artifact.id },
        rationale: "winner is better",
        actorId: null,
      });
      assert.equal(decided.ok, true);
      assert.equal(finalize.materialized.length, 1);
      const replacement = finalize.materialized[0]!;
      assert.equal(
        db.getTask(replacement.taskId)?.workStreamId,
        movedStream.stream.id,
        "winner replacement must inherit the winning candidate's moved stream",
      );
    }

    // 4. Winner replacement falls back to persisted run.workStreamId when winner task is unavailable
    {
      const { store, gateway, finalize, engine } = engineHarness(false);
      const { run } = store.createRun(
        runInsert(decidePlan(2, 2), {
          sourceKey: `ws-replace-fallback-${randomUUID()}`,
          repoRoot: repo,
          baseSha: repoHeadSha,
          workStreamId: launchStream.stream.id,
        }),
      );
      await engine.launch(run.id);
      for (const dispatch of gateway.dispatched.slice()) {
        gateway.running(dispatch.taskId, `/wt/${dispatch.taskId}`);
        await engine.wake(run.id);
        const memberId = store.listAttempts(run.id).find((a) => a.taskId === dispatch.taskId)!.memberId;
        await engine.submit({
          runId: run.id,
          memberId,
          claims: { summary: "done", checks: [], testEvidence: null },
          source: "mcp",
          requireWorktree: null,
        });
      }
      const winner = store.listMembers(run.id).find((m) => m.ordinal === 2)!;
      const winnerAttempt = store.listAttempts(run.id).find((a) => a.memberId === winner.id)!;
      assert.ok(winnerAttempt.taskId);
      registry.removeTask(winnerAttempt.taskId);

      const artifact = store
        .listArtifacts(run.id)
        .find((a) => a.status === "ready" && a.kind === "commit" && a.attemptId === winnerAttempt.id)!;
      const decided = await engine.decide({
        runId: run.id,
        requestId: `req-${randomUUID()}`,
        expectedStatus: "awaiting_decision",
        selection: { kind: "selected", artifactId: artifact.id },
        rationale: "winner fallback",
        actorId: null,
      });
      assert.equal(decided.ok, true);
      assert.equal(finalize.materialized.length, 1);
      const replacement = finalize.materialized[0]!;
      assert.equal(
        db.getTask(replacement.taskId)?.workStreamId,
        launchStream.stream.id,
        "winner replacement must fall back to persisted run launch workStreamId when winner task is missing",
      );
    }

    // 5. Attempt recreation after recovery (`ensureMemberTask`): missing retry task inherits prior attempt's moved stream
    {
      const { store, gateway, engine } = engineHarness(true);
      const { run } = store.createRun(
        runInsert(singleWavePlan(2, { maxMembers: 4 }), {
          sourceKey: `ws-recover-retry-${randomUUID()}`,
          repoRoot: repo,
          baseSha: repoHeadSha,
          workStreamId: launchStream.stream.id,
        }),
      );
      await engine.launch(run.id);
      const [first, second] = gateway.created;
      assert.ok(first && second);
      await tasks.update(first.taskId, { workStreamId: movedStream.stream.id });
      await tasks.update(second.taskId, { workStreamId: peerStream.stream.id });

      const attempt1 = store.listAttempts(run.id).find((a) => a.taskId === first.taskId)!;
      gateway.fail(first.taskId);
      await engine.wake(run.id);
      gateway.vanish(first.taskId);

      // Simulate a crash right after durable retry reservation (attempt 2 reserved, Task never created yet)
      const missingRetryTaskId = randomUUID();
      store.reserveAttempt(
        {
          runId: run.id,
          memberId: attempt1.memberId,
          attempt: 2,
          taskId: missingRetryTaskId,
          sessionId: null,
          agent: attempt1.agent,
          requestedModel: attempt1.requestedModel,
          requestedEffort: attempt1.requestedEffort,
          baseSha: attempt1.baseSha,
          worktreePath: null,
          branch: null,
          status: "pending",
        },
        ["failed"],
        2_000,
      );
      assert.equal(db.getTask(missingRetryTaskId), undefined, "reserved retry task must be missing before recovery");

      // A recovered engine wakes the run and recreates the missing retry task via `ensureMemberTask`
      const recovered = engineHarness(true);
      await recovered.engine.wake(run.id);
      assert.equal(
        db.getTask(missingRetryTaskId)?.workStreamId,
        movedStream.stream.id,
        "recovered retry task must inherit attempt 1's moved stream, not peerStream or launchStream",
      );
    }

    // 6. Attempt recreation after recovery falls back to persisted run.workStreamId when prior attempt task is unavailable
    {
      const { store, gateway, engine } = engineHarness(true);
      const { run } = store.createRun(
        runInsert(singleWavePlan(2, { maxMembers: 4 }), {
          sourceKey: `ws-recover-retry-fallback-${randomUUID()}`,
          repoRoot: repo,
          baseSha: repoHeadSha,
          workStreamId: launchStream.stream.id,
        }),
      );
      await engine.launch(run.id);
      const [first, second] = gateway.created;
      assert.ok(first && second);
      await tasks.update(first.taskId, { workStreamId: movedStream.stream.id });
      await tasks.update(second.taskId, { workStreamId: peerStream.stream.id });

      const attempt1 = store.listAttempts(run.id).find((a) => a.taskId === first.taskId)!;
      gateway.fail(first.taskId);
      await engine.wake(run.id);
      gateway.vanish(first.taskId);

      const missingRetryTaskId = randomUUID();
      store.reserveAttempt(
        {
          runId: run.id,
          memberId: attempt1.memberId,
          attempt: 2,
          taskId: missingRetryTaskId,
          sessionId: null,
          agent: attempt1.agent,
          requestedModel: attempt1.requestedModel,
          requestedEffort: attempt1.requestedEffort,
          baseSha: attempt1.baseSha,
          worktreePath: null,
          branch: null,
          status: "pending",
        },
        ["failed"],
        2_000,
      );
      // Remove prior attempt's task from Registry and SQLite so recovery must fall back to run.workStreamId
      registry.removeTask(first.taskId);
      assert.equal(db.getTask(missingRetryTaskId), undefined);

      const recovered = engineHarness(true);
      await recovered.engine.wake(run.id);
      assert.equal(
        db.getTask(missingRetryTaskId)?.workStreamId,
        launchStream.stream.id,
        "recovered retry task must fall back to persisted run.workStreamId when prior attempt task is unavailable",
      );
    }

    // 7. Existing member moved to Default (null) preserves Default on retry, recovery recreation, and winner replacement (never falls back to launchStream!)
    {
      const { store, gateway, engine } = engineHarness(true);
      const { run } = store.createRun(
        runInsert(singleWavePlan(2, { maxMembers: 5 }), {
          sourceKey: `ws-default-member-${randomUUID()}`,
          repoRoot: repo,
          baseSha: repoHeadSha,
          workStreamId: launchStream.stream.id,
        }),
      );
      await engine.launch(run.id);
      const [first, second] = gateway.created;
      assert.ok(first && second);
      await tasks.update(first.taskId, { workStreamId: null });
      await tasks.update(second.taskId, { workStreamId: peerStream.stream.id });
      assert.equal(db.getTask(first.taskId)?.workStreamId, null);

      const attempt1 = store.listAttempts(run.id).find((a) => a.taskId === first.taskId)!;
      gateway.fail(first.taskId);
      await engine.wake(run.id);
      gateway.vanish(first.taskId);

      // 7a. Explicit retry of a member moved to Default stays in Default (null), not launchStream
      assert.equal(await engine.retryMember(run.id, attempt1.memberId), true);
      const defaultRetry = gateway.created.at(-1)!;
      assert.notEqual(defaultRetry.taskId, first.taskId);
      assert.equal(
        db.getTask(defaultRetry.taskId)?.workStreamId,
        null,
        "retrying a member moved to Default must preserve null membership rather than falling back to launchStream",
      );

      // 7b. Recovery recreation (`ensureMemberTask`) of a member whose prior attempt is in Default also preserves null
      gateway.fail(defaultRetry.taskId);
      await engine.wake(run.id);
      gateway.vanish(defaultRetry.taskId);
      const recoveredDefaultTaskId = randomUUID();
      store.reserveAttempt(
        {
          runId: run.id,
          memberId: attempt1.memberId,
          attempt: 3,
          taskId: recoveredDefaultTaskId,
          sessionId: null,
          agent: attempt1.agent,
          requestedModel: attempt1.requestedModel,
          requestedEffort: attempt1.requestedEffort,
          baseSha: attempt1.baseSha,
          worktreePath: null,
          branch: null,
          status: "pending",
        },
        ["failed"],
        3_000,
      );
      const recovered = engineHarness(true);
      await recovered.engine.wake(run.id);
      assert.equal(
        db.getTask(recoveredDefaultTaskId)?.workStreamId,
        null,
        "recovered retry task whose prior attempt is in Default must preserve null rather than falling back to launchStream",
      );
    }

    // 7c. Winner moved to Default preserves null on replacement finalization even with named launchStream
    {
      const { store, gateway, finalize, engine } = engineHarness(false);
      const { run } = store.createRun(
        runInsert(decidePlan(2, 2), {
          sourceKey: `ws-replace-default-${randomUUID()}`,
          repoRoot: repo,
          baseSha: repoHeadSha,
          workStreamId: launchStream.stream.id,
        }),
      );
      await engine.launch(run.id);
      for (const dispatch of gateway.dispatched.slice()) {
        gateway.running(dispatch.taskId, `/wt/${dispatch.taskId}`);
        await engine.wake(run.id);
        const memberId = store.listAttempts(run.id).find((a) => a.taskId === dispatch.taskId)!.memberId;
        await engine.submit({
          runId: run.id,
          memberId,
          claims: { summary: "done", checks: [], testEvidence: null },
          source: "mcp",
          requireWorktree: null,
        });
      }
      const winner = store.listMembers(run.id).find((m) => m.ordinal === 2)!;
      const winnerAttempt = store.listAttempts(run.id).find((a) => a.memberId === winner.id)!;
      assert.ok(winnerAttempt.taskId);
      await tasks.update(winnerAttempt.taskId, { workStreamId: null });
      assert.equal(db.getTask(winnerAttempt.taskId)?.workStreamId, null);

      const artifact = store
        .listArtifacts(run.id)
        .find((a) => a.status === "ready" && a.kind === "commit" && a.attemptId === winnerAttempt.id)!;
      const decided = await engine.decide({
        runId: run.id,
        requestId: `req-${randomUUID()}`,
        expectedStatus: "awaiting_decision",
        selection: { kind: "selected", artifactId: artifact.id },
        rationale: "winner in Default",
        actorId: null,
      });
      assert.equal(decided.ok, true);
      assert.equal(finalize.materialized.length, 1);
      const replacement = finalize.materialized[0]!;
      assert.equal(
        db.getTask(replacement.taskId)?.workStreamId,
        null,
        "winner replacement must preserve Default (null) when winning task was moved to Default",
      );
    }

    // 8. EnsembleManager.createAndLaunch revalidates workStreamId inside the insert tx if archived mid-preflight,
    //    while idempotent replay of an already-committed run still succeeds after its stream is archived.
    {
      const raceStream = ws.create({ name: "Ensemble Preflight Race", color: REPO_PALETTE[5] });
      assert.equal(raceStream.ok, true);
      if (!raceStream.ok) return;
      const raceStore = new EnsembleStore();
      const raceGateway = new FakeGateway();
      const raceFinalize = new FakeFinalize();
      let archiveDuringPreflight = false;
      const raceManager = new EnsembleManager(registry, raceStore, {
        tasks: raceGateway,
        finalize: raceFinalize,
        adapters: stubAdapters(repo),
        agentBinPresent: async () => {
          if (archiveDuringPreflight) {
            archiveDuringPreflight = false;
            archiveWorkStreamRow(db.openDb(), raceStream.stream.id, Date.now());
          }
          return true;
        },
        missionMcpAvailable: async () => true,
      });

      // First commit a run while the stream is open, then archive during a new run's async preflight.
      const committedKey = `ws-race-committed-${randomUUID()}`;
      const committedInput = {
        sourceKey: committedKey,
        title: "Committed before archive",
        intent: "Keep replayable",
        repoRoot: repo,
        strategyId: "best_of_n" as const,
        strategyConfig: { count: 2 },
        workStreamId: raceStream.stream.id,
      };
      const committedOut = await raceManager.createAndLaunch(committedInput);
      assert.equal(committedOut.ok, true);

      archiveDuringPreflight = true;
      const racedKey = `ws-race-new-${randomUUID()}`;
      const racedOut = await raceManager.createAndLaunch({
        sourceKey: racedKey,
        title: "Archived mid-preflight",
        intent: "Must refuse insert",
        repoRoot: repo,
        strategyId: "best_of_n",
        strategyConfig: { count: 2 },
        workStreamId: raceStream.stream.id,
      });
      assert.equal(racedOut.ok, false);
      if (!racedOut.ok) {
        assert.equal(racedOut.reason, "invalid_config");
        assert.match(racedOut.issues[0]?.message ?? "", /archived/i);
      }
      assert.equal(
        raceStore.listRuns().find((r) => r.sourceKey === racedKey),
        undefined,
        "raced run must not be inserted",
      );

      // Idempotent replay of the already-committed run still succeeds even though its stream is now archived.
      const replayOut = await raceManager.createAndLaunch(committedInput);
      assert.equal(replayOut.ok, true);
      if (replayOut.ok && committedOut.ok) {
        assert.equal(replayOut.run.id, committedOut.run.id);
        assert.equal(replayOut.created, false);
      }
    }
  } finally {
    reports.stop();
    ws.dispose();
  }
});
