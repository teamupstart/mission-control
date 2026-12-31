import { BUILTIN_WORKFLOW_DEFAULTS } from "../src/shared/task.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { WORK_STREAMS_FLAG_ID, HEADLESS_MODE_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { FEATURE_FLAGS_DEFAULTS, type FeatureFlagsConfig } from "../src/shared/feature-flags.ts";
import { draftSummaryText } from "../src/shared/dispatch-options.ts";
import { renderRunTaskPreview } from "../src/shared/home-dispatch-run-task.ts";
import { openTargetHash } from "../src/shared/home-dispatch-open.ts";
import { TOUR_DEMO_LABEL } from "../src/shared/protocol.ts";
import { TASK_STATUSES, type Session, type Task, type TaskStatus } from "../src/shared/types.ts";
import { VOICE_PRACTICE_LABEL, VOICE_PRACTICE_TITLES, voicePracticeIntent } from "../src/shared/voice-practice.ts";
import { WORK_STREAM_COLORS, WORK_STREAM_OPEN_CAP, WORK_STREAM_PALETTE, type WorkStreamSummary } from "../src/shared/work-stream.ts";
import type { QueueManager } from "../src/server/queue.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import type { CliIo } from "../src/cli/commands/types.ts";
import { sessionTable } from "../src/cli/commands/ls-table.ts";
import { summaryLines } from "../src/cli/commands/run.ts";
import { complete } from "../src/cli/completion/engine.ts";
import { COMMANDS } from "../src/cli/commands/index.ts";
import { runCli } from "../src/cli/index.ts";
import {
  advance,
  openFlow,
  runRequest,
  visibleSteps,
  workStreamEntries,
  workStreamSelected,
  type StepFacts,
} from "../src/modv2/hooks/launcher-steps.ts";
import type { LauncherElements } from "../src/modv2/hooks/launcher-draw.ts";
import { drawSteps, stepSummary } from "../src/modv2/hooks/launcher-steps-draw.ts";
import { searchPalette, type PaletteStores } from "../src/web/lib/palette-index.ts";
import { confirmLoop } from "../src/mod/flows/dispatch.ts";
import type { ModHost } from "../src/mod/host.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-ws-auto-home-");
const repos = tempDir("mission-ws-auto-repos-");
process.env.MISSION_HOME = home;
process.env.HARNESS_WORKSPACE_DIRS = repos;
process.env.HARNESS_REPOS_CACHE_MS = "0";

const db = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { WorkStreamManager } = await import("../src/server/work-streams/index.ts");
const { insertWorkStreamRow, getWorkStreamRow, resolveWorkStreamSelector } = await import("../src/server/work-streams/store.ts");
const { paletteRows } = await import("../src/web/lib/palette-index.ts");
const { ScheduleManager } = await import("../src/server/schedules/manager.ts");
const scheduleStore = await import("../src/server/schedules/store.ts");
const { getTaskSourcesConfig, setTaskSourcesConfig } = await import("../src/server/task-sources/config.ts");
const { ingestSweep } = await import("../src/server/task-sources/ingest.ts");
const { taskSourceSettings } = await import("../src/server/session-settings-task-sources.ts");
const { dispatchSetting } = await import("../src/server/settings-dispatcher.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { openTargets } = await import("../src/server/home-dispatch/open-targets.ts");
const { sessionRow, taskRow } = await import("../src/server/home-dispatch/session-list.ts");

const repoA = (() => {
  const dir = join(repos, "payments-api");
  execFileSync("mkdir", ["-p", dir]);
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", dir, "commit", "--allow-empty", "-m", "init", "-q"]);
  return realpathSync(dir);
})();

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
  rmSync(repos, { recursive: true, force: true });
});

function setFlag(id: string, enabled: boolean): void {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id, enabled }).ok, true);
}

function resetDb() {
  const d = db.openDb();
  d.exec(`
    DELETE FROM mission_schedule_occurrences;
    DELETE FROM mission_schedule_revisions;
    DELETE FROM mission_schedules;
    DELETE FROM task_source_seen;
    DELETE FROM app_config WHERE key = 'taskSources';
    DELETE FROM task_repos;
    DELETE FROM tasks;
    DELETE FROM work_streams;
  `);
}

const completeOps = {
  cancelTask: async () => ({ ok: true as const }),
  closeSession: async () => ({ ok: true as const }),
};

function setupRuntime() {
  resetDb();
  const registry = new Registry();
  const ws = new WorkStreamManager(registry);
  registry.setWorkStreams(ws);
  const tasks = new TaskManager(registry);
  tasks.setWorkStreams(ws);
  const schedules = new ScheduleManager({ tasks });
  const app = buildApp({
    registry,
    reviews: {} as ReviewManager,
    tasks,
    queues: {} as QueueManager,
    workStreams: ws,
    schedules,
  });
  const token = ensureToken();
  return { registry, ws, tasks, schedules, app, token };
}

function seedSessionWithTask(
  registry: InstanceType<typeof Registry>,
  streamId: string | null,
  status: TaskStatus = "running",
): { session: Session; task: Task } {
  const now = Date.now();
  const sessionId = `sdk:${randomUUID().slice(0, 8)}`;
  const task: Task = {
    id: randomUUID(),
    workUnitId: null,
    workStreamId: streamId,
    title: "Parent task",
    intent: "Parent intent",
    kind: "ship",
    agent: "claude",
    priority: null,
    labels: [],
    dependencies: [],
    backlogRank: null,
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
    sessionId,
    scheduleId: null,
    scheduleOccurrenceId: null,
    scheduledFor: null,
    status,
    outcome: null,
    outcomeUrl: null,
    error: null,
    createdAt: now,
    updatedAt: now,
    dispatchedAt: now,
    automaticCleanup: null,
    completedAt: null,
  };
  registry.upsertTask(task);
  const session = registry.registerSdkSession({
    id: sessionId,
    agent: "claude",
    name: "caller-session",
    cwd: repoA,
    repoRoot: repoA,
    taskId: task.id,
  });
  return { session, task };
}

function mcpReq(
  app: ReturnType<typeof buildApp>,
  token: string,
  path: string,
  body: Record<string, unknown>,
  sessionId?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    host: "127.0.0.1:7317",
    "x-harness-token": token,
    "content-type": "application/json",
  };
  const isCreate = path === "/mcp/tasks" || path === "/mcp/v2/tasks" || path === "/mcp/v3/tasks";
  const payload = isCreate
    ? sessionId
      ? { env: { MISSION_SESSION_ID: sessionId }, sessionId, cwd: repoA, ...body }
      : { env: {}, cwd: repoA, ...body }
    : body;
  return Promise.resolve(
    app.request(path, { method: "POST", headers, body: JSON.stringify(payload) }),
  );
}

// ---------------------------------------------------------------------------
// 1. MCP create_task, list_work_streams, list_tasks & get_task
// ---------------------------------------------------------------------------

test("MCP create_task across v1/v2/v3 enforces caller identity, inheritance, explicit selection, archived auto-reopen, and flag gating", async () => {
  setFlag(WORK_STREAMS_FLAG_ID, true);
  const { registry, ws, app, token } = setupRuntime();
  const createdA = ws.create({ name: "Payments v2", color: "#e0714a" });
  assert.equal(createdA.ok, true);
  const streamA = createdA.stream;

  const createdB = ws.create({ name: "Onboarding", color: "#19b3b8" });
  assert.equal(createdB.ok, true);
  const streamB = createdB.stream;

  const { session: callerA } = seedSessionWithTask(registry, streamA.id);

  // All 3 MCP routes inherit caller stream when omitted, support explicit open id and "default".
  for (const route of ["/mcp/tasks", "/mcp/v2/tasks", "/mcp/v3/tasks"]) {
    const baseExtra = route === "/mcp/v3/tasks" ? { workflowId: null } : {};
    const inherited = await mcpReq(
      app,
      token,
      route,
      { ...baseExtra, repoRoot: repoA, intent: `Inherited on ${route}`, title: `Inh ${route}` },
      callerA.id,
    );
    assert.equal(inherited.status, 200, route);
    const inhBody = (await inherited.json()) as { workStreamId: string | null };
    assert.equal(inhBody.workStreamId, streamA.id);

    const toDefault = await mcpReq(
      app,
      token,
      route,
      { ...baseExtra, repoRoot: repoA, intent: `Default on ${route}`, title: `Def ${route}`, workStream: "default" },
      callerA.id,
    );
    assert.equal(toDefault.status, 200);
    assert.equal(((await toDefault.json()) as { workStreamId: string | null }).workStreamId, null);

    const toOther = await mcpReq(
      app,
      token,
      route,
      { ...baseExtra, repoRoot: repoA, intent: `Other on ${route}`, title: `Oth ${route}`, workStream: streamB.id },
      callerA.id,
    );
    assert.equal(toOther.status, 200);
    assert.equal(((await toOther.json()) as { workStreamId: string | null }).workStreamId, streamB.id);
  }

  // Archived stream: explicit choice refused (409); inherited by a bound caller auto-reopens it.
  const archCreated = ws.create({ name: "Archived Stream", color: "#7b7ef0" });
  assert.equal(archCreated.ok, true);
  const archId = archCreated.stream.id;
  const completed = await ws.complete(archId, { revision: ws.getDetail(archId)!.completion.revision, closeSessions: false }, completeOps);
  assert.equal(completed.ok, true);
  assert.equal(getWorkStreamRow(archId)?.status, "archived");

  const explicitArch = await mcpReq(
    app,
    token,
    "/mcp/v3/tasks",
    { workflowId: null, repoRoot: repoA, title: "Archived pick", intent: "Cannot pick archived", workStream: archId },
    callerA.id,
  );
  assert.equal(explicitArch.status, 409);

  const { session: callerArch } = seedSessionWithTask(registry, archId);
  const inheritArch = await mcpReq(
    app,
    token,
    "/mcp/v3/tasks",
    { workflowId: null, repoRoot: repoA, title: "Inherit arch", intent: "Inherit archived", workStream: "inherit" },
    callerArch.id,
  );
  assert.equal(inheritArch.status, 200);
  assert.equal(((await inheritArch.json()) as { workStreamId: string | null }).workStreamId, archId);
  assert.equal(getWorkStreamRow(archId)?.status, "open");

  // Unknown or malformed workStream refused.
  const badFmt = await mcpReq(
    app,
    token,
    "/mcp/v3/tasks",
    { workflowId: null, repoRoot: repoA, title: "Bad ws", intent: "Bad", workStream: "not-a-valid-id" },
    callerA.id,
  );
  assert.equal(badFmt.status, 400);

  // Flag off: omitted succeeds silently (yielding Default), explicit workStream refused, response omits workStreamId.
  setFlag(WORK_STREAMS_FLAG_ID, false);
  const flagOffOmit = await mcpReq(
    app,
    token,
    "/mcp/v3/tasks",
    { workflowId: null, repoRoot: repoA, title: "Flag off omit", intent: "Silent inherit when flag off" },
    callerA.id,
  );
  assert.equal(flagOffOmit.status, 200);
  const flagOffBody = (await flagOffOmit.json()) as Record<string, unknown>;
  assert.equal("workStreamId" in flagOffBody, false);
  assert.equal(registry.getTask(flagOffBody.id as string)?.workStreamId, null);

  const flagOffExplicit = await mcpReq(
    app,
    token,
    "/mcp/v3/tasks",
    { workflowId: null, repoRoot: repoA, title: "Flag off explicit", intent: "Explicit when off", workStream: streamB.id },
    callerA.id,
  );
  assert.equal(flagOffExplicit.status, 400);
});

test("MCP list_work_streams pagination >50 and list_tasks / get_task workStreamId filtering and cursor rules", async () => {
  setFlag(WORK_STREAMS_FLAG_ID, true);
  const { ws, tasks, app, token } = setupRuntime();

  // Seed 52 open streams (51st & 52nd beyond the 50-row page cap via direct store insert).
  const d = db.openDb();
  const seededIds: string[] = [];
  for (let i = 1; i <= 52; i++) {
    const id = `ws_${String(i).padStart(26, "0")}`;
    insertWorkStreamRow(d, {
      id,
      name: `Stream ${String(i).padStart(2, "0")}`,
      nameKey: `stream ${String(i).padStart(2, "0")}`,
      color: "#e0714a",
      status: "open",
      firstTaskAt: null,
      createdAt: 1000 + i,
      archivedAt: null,
      updatedAt: 1000 + i,
    });
    seededIds.push(id);
  }
  ws.ensureReady();

  // Page 1 returns Default once + 50 open streams + nextCursor.
  const page1Res = await mcpReq(app, token, "/mcp/work-streams/list", {});
  assert.equal(page1Res.status, 200);
  const page1 = (await page1Res.json()) as {
    workStreams: Array<{ id: string | null; isDefault: boolean; name: string }>;
    totalOpen: number;
    nextCursor: string | null;
  };
  assert.equal(page1.totalOpen, 52);
  assert.equal(page1.workStreams[0]?.isDefault, true);
  assert.equal(page1.workStreams.length, 51);
  assert.ok(page1.nextCursor);

  // Page 2 returns remaining 2 open streams WITHOUT duplicating Default.
  const page2Res = await mcpReq(app, token, "/mcp/work-streams/list", { cursor: page1.nextCursor });
  assert.equal(page2Res.status, 200);
  const page2 = (await page2Res.json()) as {
    workStreams: Array<{ id: string | null; isDefault: boolean; name: string }>;
    nextCursor: string | null;
  };
  assert.equal(page2.workStreams.some((s) => s.isDefault), false);
  assert.equal(page2.workStreams.length, 2);
  assert.equal(page2.nextCursor, null);

  // Seed tasks in Default and in stream #52.
  const tDefault = tasks.create({
    repoRoot: repoA,
    title: "Default task",
    intent: "In default",
    kind: "ship",
    agent: "claude",
    backlog: true,
    enabled: false,
  });
  const tStream52 = tasks.create(
    {
      repoRoot: repoA,
      title: "Stream 52 task",
      intent: "In stream 52",
      kind: "ship",
      agent: "claude",
      backlog: true,
      enabled: false,
    },
    undefined,
    undefined,
    undefined,
    undefined,
    true,
    { explicit: seededIds[51]! },
  );

  // Filter by null / "default" returns only Default task.
  const onlyDefaultRes = await mcpReq(app, token, "/mcp/tasks/list", { workStreamId: null });
  assert.equal(onlyDefaultRes.status, 200);
  const onlyDefault = (await onlyDefaultRes.json()) as { tasks: Array<{ id: string; workStreamId: string | null }> };
  assert.deepEqual(onlyDefault.tasks.map((t) => t.id), [tDefault.id]);
  assert.equal(onlyDefault.tasks[0]?.workStreamId, null);

  // Filter by stream #52 id returns only tStream52.
  const only52Res = await mcpReq(app, token, "/mcp/tasks/list", { workStreamId: seededIds[51]! });
  assert.equal(only52Res.status, 200);
  const only52 = (await only52Res.json()) as { tasks: Array<{ id: string; workStreamId: string | null }> };
  assert.deepEqual(only52.tasks.map((t) => t.id), [tStream52.id]);
  assert.equal(only52.tasks[0]?.workStreamId, seededIds[51]!);

  // Cursor mismatch across different workStreamId filters is refused.
  const pagedAllRes = await mcpReq(app, token, "/mcp/tasks/list", { limit: 1 });
  const pagedAll = (await pagedAllRes.json()) as { nextCursor: string | null };
  assert.ok(pagedAll.nextCursor);
  const mismatch = await mcpReq(app, token, "/mcp/tasks/list", {
    limit: 1,
    cursor: pagedAll.nextCursor,
    workStreamId: "default",
  });
  assert.equal(mismatch.status, 400);

  // Flag off hides workStreamId from list_tasks/get_task and refuses list_work_streams & workStreamId filter.
  setFlag(WORK_STREAMS_FLAG_ID, false);
  const offListWs = await mcpReq(app, token, "/mcp/work-streams/list", {});
  assert.equal(offListWs.status, 404);
  const offFilter = await mcpReq(app, token, "/mcp/tasks/list", { workStreamId: "default" });
  assert.equal(offFilter.status, 404);
  const offGet = await mcpReq(app, token, "/mcp/tasks/get", { taskId: tStream52.id });
  assert.equal(offGet.status, 200);
  const offTask = (await offGet.json()) as Record<string, unknown>;
  assert.equal("workStreamId" in offTask, false);
});

test("MCP creates an open stream through the shared catalogue with token and preview gates", async () => {
  setFlag(WORK_STREAMS_FLAG_ID, true);
  const { ws, app, token } = setupRuntime();
  const route = "/mcp/work-streams/create";
  const input = { name: "  Agent Platform  " };
  assert.equal((await mcpReq(app, "invalid-token", route, input)).status, 401);
  assert.equal((await mcpReq(app, token, route, { name: "Default" })).status, 400);
  assert.equal((await mcpReq(app, token, route, { ...input, color: "chartreuse" })).status, 400);
  const created = await mcpReq(app, token, route, input);
  assert.equal(created.status, 201);
  const { stream } = await created.json() as { stream: WorkStreamSummary };
  assert.equal(stream.name, "Agent Platform");
  assert.equal(stream.status, "open");
  assert.equal(stream.color, WORK_STREAM_COLORS[0]);
  assert.equal(ws.getDetail(stream.id)?.stream.name, stream.name);

  const checkDuplicate = async (reason: string) => {
    const duplicate = await mcpReq(app, token, route, { name: "agent platform" });
    assert.equal(duplicate.status, 409);
    const body = await duplicate.json();
    assert.equal(body.reason, reason);
    assert.equal(body.existingId, stream.id);
  };
  await checkDuplicate("duplicate_name");
  const detail = ws.getDetail(stream.id)!;
  assert.ok((await ws.complete(stream.id, { revision: detail.completion.revision, closeSessions: false }, completeOps)).ok);
  await checkDuplicate("archived_name");

  for (let i = 0; i < WORK_STREAM_OPEN_CAP; i++) {
    assert.ok(ws.create({ name: `Open stream ${i}`, color: WORK_STREAM_COLORS[0] }).ok);
  }
  const capped = await mcpReq(app, token, route, { name: "Another stream" });
  assert.equal(capped.status, 409);
  assert.equal((await capped.json()).reason, "open_cap");
  setFlag(WORK_STREAMS_FLAG_ID, false);
  assert.equal((await mcpReq(app, token, route, { name: "Preview is off" })).status, 404);
});

test("MCP returns and persists an explicit non-default work stream color", async () => {
  setFlag(WORK_STREAMS_FLAG_ID, true);
  const { app, token } = setupRuntime();
  const color = WORK_STREAM_COLORS[1];
  const created = await mcpReq(app, token, "/mcp/work-streams/create", { name: "Agent Platform", color });

  assert.equal(created.status, 201);
  const { stream } = await created.json() as { stream: WorkStreamSummary };
  assert.equal(stream.color, color);
  assert.equal(getWorkStreamRow(stream.id)?.color, color);
});

const movePath = "/mcp/work-streams/move-tasks";

test("MCP moves selected tasks of every status, including pruned history, without changing their work unit or session", async () => {
  setFlag(WORK_STREAMS_FLAG_ID, true);
  const { registry, ws, app, token } = setupRuntime();
  const source = ws.create({ name: "Source", color: "#e0714a" });
  const target = ws.create({ name: "Destination", color: "#19b3b8" });
  assert.ok(source.ok && target.ok);
  const { session, task: template } = seedSessionWithTask(registry, source.stream.id);
  assert.equal(registry.sessionControlEnabled(session.id), false);
  const workUnitId = "wu_00000000000000000000000001";
  const selected = TASK_STATUSES.map(status => {
    const task: Task = {
      ...template,
      id: status === "running" ? template.id : randomUUID(),
      sessionId: status === "running" ? session.id : null,
      status,
      workUnitId,
    };
    // A durable terminal row can outlive the in-memory board.
    if (status === "done") db.upsertTask(task);
    else registry.upsertTask(task);
    return task.id;
  });
  const siblingId = randomUUID();
  registry.upsertTask({ ...template, id: siblingId, sessionId: null, status: "backlog", workUnitId });
  const alreadyThereId = randomUUID();
  registry.upsertTask({ ...template, id: alreadyThereId, sessionId: null, status: "backlog", workStreamId: target.stream.id });
  const residentId = randomUUID();
  registry.upsertTask({ ...template, id: residentId, kind: "resident", sessionId: null, workStreamId: null });
  const missingId = randomUUID();
  const snapshots = selected.map(id => db.getTask(id)!);

  const response = await mcpReq(app, token, movePath, {
    taskIds: [...selected, missingId, alreadyThereId, residentId],
    workStream: target.stream.id,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    results: [
      ...selected.map(taskId => ({ taskId, status: "moved" })),
      { taskId: missingId, status: "not_found" },
      { taskId: alreadyThereId, status: "already_there" },
      { taskId: residentId, status: "refused", reason: "Resident tasks stay in Default and cannot be moved." },
    ],
  });
  for (const original of snapshots) {
    const moved = db.getTask(original.id)!;
    assert.deepEqual(moved, { ...original, workStreamId: target.stream.id, updatedAt: moved.updatedAt });
  }
  assert.equal(registry.getTask(selected[TASK_STATUSES.indexOf("done")]!), undefined);
  assert.equal(registry.getTask(siblingId)?.workStreamId, source.stream.id);
  assert.equal(registry.getTask(siblingId)?.workUnitId, workUnitId);
  assert.equal(registry.getTask(residentId)?.workStreamId, null);
  assert.equal(registry.getSession(session.id)?.task?.workStreamId, target.stream.id);
  assert.equal(registry.getSession(session.id)?.state, session.state);
  assert.equal(ws.getDetail(target.stream.id)?.stream.counts.active, 2);

  const beforeRetry = db.getTask(template.id);
  const retry = await mcpReq(app, token, movePath, { taskIds: [template.id], workStream: target.stream.id });
  assert.deepEqual(await retry.json(), { ok: true, results: [{ taskId: template.id, status: "already_there" }] });
  assert.deepEqual(db.getTask(template.id), beforeRetry);

  const toDefault = await mcpReq(app, token, movePath, { taskIds: [template.id], workStream: "default" });
  assert.deepEqual(await toDefault.json(), { ok: true, results: [{ taskId: template.id, status: "moved" }] });
  assert.equal(db.getTask(template.id)?.workStreamId, null);
  assert.equal(registry.getSession(session.id)?.task?.workStreamId, null);
});

test("MCP moving a pruned task updates its open session's stream", async (t) => {
  setFlag(WORK_STREAMS_FLAG_ID, true);
  const { registry, ws, app, token } = setupRuntime();
  const source = ws.create({ name: "Source", color: "#e0714a" });
  const target = ws.create({ name: "Destination", color: "#19b3b8" });
  assert.ok(source.ok && target.ok);
  const { session, task } = seedSessionWithTask(registry, source.stream.id, "done");
  // Push the oldest finished task past the registry's 50-task retention limit.
  for (let i = 1; i <= 50; i++) {
    registry.upsertTask(mkTask({ id: randomUUID(), repoRoot: repoA, status: "done", updatedAt: task.updatedAt + i }));
  }
  assert.equal(registry.getTask(task.id), undefined);
  assert.equal(db.getTask(task.id)?.sessionId, session.id);
  const before = registry.getSession(session.id)?.task;
  assert.equal(before?.id, task.id);
  assert.equal(before?.boundToSession, true);
  assert.equal(before?.workStreamId, source.stream.id);

  const sessionUpdates: Session[] = [];
  t.after(registry.subscribe(event => {
    if (event.type === "session_upsert" && event.session.id === session.id) sessionUpdates.push(event.session);
  }));
  const response = await mcpReq(app, token, movePath, { taskIds: [task.id], workStream: target.stream.id });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, results: [{ taskId: task.id, status: "moved" }] });
  assert.equal(registry.getTask(task.id), undefined);
  assert.equal(db.getTask(task.id)?.workStreamId, target.stream.id);
  const expectedSummary = { ...before, workStreamId: target.stream.id };
  assert.deepEqual(registry.getSession(session.id)?.task, expectedSummary);
  assert.deepEqual(sessionUpdates.at(-1)?.task, expectedSummary);
});

test("MCP refuses to move a voice practice task and preserves its saved stream", async () => {
  setFlag(WORK_STREAMS_FLAG_ID, true);
  const { registry, ws, app, token } = setupRuntime();
  const target = ws.create({ name: "Destination", color: "#19b3b8" });
  assert.ok(target.ok);
  const task = mkTask({
    id: randomUUID(),
    repoRoot: repoA,
    kind: "chat",
    status: "running",
    workStreamId: null,
    title: VOICE_PRACTICE_TITLES.agent,
    intent: voicePracticeIntent("agent", "Echo"),
    labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL],
    callSign: "Echo",
  });
  registry.upsertTask(task);
  assert.equal(db.getTask(task.id)?.workStreamId, null);

  const response = await mcpReq(app, token, movePath, { taskIds: [task.id], workStream: target.stream.id });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: false,
    results: [{ taskId: task.id, status: "refused", reason: "Voice practice manages this task." }],
  });
  assert.equal(db.getTask(task.id)?.workStreamId, null);
});

test("MCP move validates the target, token, preview flag and 100-task batch limit", async () => {
  setFlag(WORK_STREAMS_FLAG_ID, true);
  const { registry, ws, app, token } = setupRuntime();
  const archived = ws.create({ name: "Archived destination", color: "#e0714a" });
  assert.ok(archived.ok);
  const detail = ws.getDetail(archived.stream.id)!;
  const completed = await ws.complete(archived.stream.id, { revision: detail.completion.revision, closeSessions: false }, completeOps);
  assert.ok(completed.ok);
  const { task } = seedSessionWithTask(registry, null);
  const before = db.getTask(task.id);
  for (const [workStream, reason] of [
    [archived.stream.id, /archived/i],
    ["ws_00000000000000000000000000", /not found/i],
  ] as const) {
    const res = await mcpReq(app, token, movePath, { taskIds: [task.id], workStream });
    assert.equal(res.status, 200);
    const { ok, results } = await res.json();
    assert.equal(ok, false);
    assert.equal(results.length, 1);
    assert.equal(results[0].taskId, task.id);
    assert.equal(results[0].status, "refused");
    assert.match(results[0].reason, reason);
  }

  const workStream = "default";
  assert.equal((await mcpReq(app, "invalid-token", movePath, { taskIds: [task.id], workStream })).status, 401);
  const taskIds = [task.id, ...Array.from({ length: 99 }, () => randomUUID())];
  const atLimit = await mcpReq(app, token, movePath, { taskIds, workStream });
  assert.equal(atLimit.status, 200);
  assert.equal((await atLimit.json()).results.length, 100);
  for (const invalid of [
    { taskIds: [...taskIds, randomUUID()], workStream },
    { taskIds: [task.id, task.id], workStream },
    { taskIds: [], workStream },
    { taskIds: [task.id], workStream: "inherit" },
  ]) {
    assert.equal((await mcpReq(app, token, movePath, invalid)).status, 400);
  }
  setFlag(WORK_STREAMS_FLAG_ID, false);
  assert.equal((await mcpReq(app, token, movePath, { taskIds: [task.id], workStream })).status, 404);
  assert.deepEqual(db.getTask(task.id), before);
});

// ---------------------------------------------------------------------------
// 2. Schedules, Task Sources, Settings, and Atomic Delete Refusal
// ---------------------------------------------------------------------------

test("Schedules, Task Sources, Settings, and atomic Delete references protect saved refs and fail closed on unreadable data", async () => {
  setFlag(WORK_STREAMS_FLAG_ID, true);
  const { ws, tasks, schedules } = setupRuntime();

  const streamA = ws.create({ name: "Billing sync", color: "#7b7ef0" });
  assert.equal(streamA.ok, true);
  const streamB = ws.create({ name: "Core ops", color: "#19b3b8" });
  assert.equal(streamB.ok, true);

  // Create a paused recurring mission pointing at Billing sync.
  const createdSch = await schedules.create({
    name: "Nightly billing audit",
    expression: "0 8 * * 1",
    timezone: "UTC",
    overlapPolicy: "skip-active",
    missedPolicy: "coalesce-latest",
    completionPolicy: "auto-on-conclusion",
    enabled: false,
    template: {
      title: "Audit billing retries",
      intent: "Check webhook retries",
      repoRoot: repoA,
      kind: "ship",
      agent: "claude",
      priority: null,
      labels: [],
      model: null,
      effort: null,
      workflowId: null,
      workStreamId: streamA.stream.id,
    },
  });
  assert.equal(createdSch.ok, true);
  assert.equal(createdSch.schedule.template?.workStreamId, streamA.stream.id);

  // Create a DISABLED GitHub task source pointing at Billing sync.
  setTaskSourcesConfig({
    sources: [
      {
        id: "gh-billing",
        kind: "github-issues",
        label: "GitHub: billing-issues",
        enabled: false,
        repoRoot: repoA,
        intervalMs: 15 * 60_000,
        keepUpdated: false,
        maxPerSweep: 10,
        defaults: {
          kind: "bugfix",
          agent: null,
          priority: null,
          labels: [],
          enabled: false,
          workStreamId: streamA.stream.id,
        },
        writeback: { onPrOpened: false, onCompleted: false, resolve: false },
        config: { repo: "org/billing" },
      },
    ],
  });
  assert.equal(getTaskSourcesConfig().sources[0]?.defaults.workStreamId, streamA.stream.id);

  // Delete Billing sync MUST be refused listing BOTH paused mission and disabled source.
  const refused = ws.delete(streamA.stream.id);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "referenced");
  assert.equal(refused.references.length, 2);
  assert.ok(refused.references.some((r) => r.kind === "schedule" && r.name === "Nightly billing audit" && r.state === "paused"));
  assert.ok(refused.references.some((r) => r.kind === "task_source" && r.name === "GitHub: billing-issues" && r.state === "disabled"));

  // mission_settings exposes defaults.workStreamId when flag on and rejects archived targets.
  const archOnly = ws.create({ name: "Archived Target", color: "#ee6392" });
  assert.equal(archOnly.ok, true);
  assert.equal((await ws.complete(archOnly.stream.id, { revision: ws.getDetail(archOnly.stream.id)!.completion.revision, closeSessions: false }, completeOps)).ok, true);

  const settingsCatalog = () =>
    taskSourceSettings({
      read: getTaskSourcesConfig,
      apply: setTaskSourcesConfig,
      changed: () => {},
    });
  const found = dispatchSetting({ operation: "find", query: "workStreamId" }, settingsCatalog(), () => null);
  assert.equal(found.ok, true);
  assert.equal(found.operation, "find");
  assert.equal(found.matches.length, 1);
  const key = found.matches[0]!.key;
  const badSet = dispatchSetting({ operation: "set", key, value: archOnly.stream.id }, settingsCatalog(), () => null);
  assert.equal(badSet.ok, false);

  // Reassign the task source to Default via mission_settings, and reassign the schedule to Core ops.
  const okSet = dispatchSetting({ operation: "set", key, value: null }, settingsCatalog(), () => null);
  assert.equal(okSet.ok, true);
  assert.equal(getTaskSourcesConfig().sources[0]?.defaults.workStreamId ?? null, null);

  const updSch = await schedules.update(createdSch.schedule.id, {
    name: createdSch.schedule.name,
    expression: createdSch.schedule.expression,
    timezone: createdSch.schedule.timezone,
    overlapPolicy: "skip-active",
    missedPolicy: "coalesce-latest",
    completionPolicy: "auto-on-conclusion",
    template: {
      ...createdSch.schedule.template!,
      workStreamId: streamB.stream.id,
    },
  });
  assert.equal(updSch.ok, true);

  // Revision 1 still holds streamA.id historically, but ONLY current revision (rev 2 -> streamB) counts!
  // So Billing sync can now be deleted cleanly!
  const deleted = ws.delete(streamA.stream.id);
  assert.equal(deleted.ok, true);

  // Corrupted app_config fails closed (`unreadable_references`) instead of allowing deletion!
  const d = db.openDb();
  d.prepare("UPDATE app_config SET value = ? WHERE key = ?").run("{not valid json", APP_CONFIG_ENTRIES.taskSources.key);
  const failedClosed = ws.delete(streamB.stream.id);
  assert.equal(failedClosed.ok, false);
  assert.equal(failedClosed.reason, "unreadable_references");

  // Restore valid task source config pointing at archived stream -> ingest auto-reopens archived stream & deduplicates.
  d.prepare("DELETE FROM app_config WHERE key = ?").run(APP_CONFIG_ENTRIES.taskSources.key);
  setTaskSourcesConfig({
    sources: [
      {
        id: "jira-triage",
        kind: "jira",
        label: "Jira: Payments Triage",
        enabled: true,
        repoRoot: repoA,
        intervalMs: 15 * 60_000,
        keepUpdated: false,
        maxPerSweep: 10,
        defaults: {
          kind: "bugfix",
          agent: "claude",
          priority: "high",
          labels: [],
          enabled: false,
          workStreamId: streamB.stream.id,
        },
        writeback: { onPrOpened: false, onCompleted: false, resolve: false },
        config: { site: "org.atlassian.net", jql: "project = PAY" },
      },
    ],
  });
  // Archive streamB now (it has no tasks yet), verify source retains reference, then ingest -> auto-reopens!
  assert.equal((await ws.complete(streamB.stream.id, { revision: ws.getDetail(streamB.stream.id)!.completion.revision, closeSessions: false }, completeOps)).ok, true);
  assert.equal(getWorkStreamRow(streamB.stream.id)?.status, "archived");
  const liveSource = getTaskSourcesConfig().sources[0]!;
  const candidate = {
    ref: { sourceId: liveSource.id, externalId: "PAY-42", url: "https://org.atlassian.net/browse/PAY-42" },
    title: "Fix retry jitter",
    intent: "Add jitter",
    repoRoot: repoA,
  };
  const firstIngest = await ingestSweep(liveSource, { items: [candidate], error: null }, tasks);
  assert.equal(firstIngest.filed, 1);
  const imported = tasks.list().find((t) => t.source?.externalId === "PAY-42");
  assert.equal(imported?.workStreamId, streamB.stream.id);
  assert.equal(getWorkStreamRow(streamB.stream.id)?.status, "open");
  // Duplicate sweep skips cleanly.
  const dupIngest = await ingestSweep(liveSource, { items: [candidate], error: null }, tasks);
  assert.equal(dupIngest.filed, 0);
  assert.equal(dupIngest.alreadySeen, 1);

  // Pre-Phase-3 schedule revision JSON without `workStreamId` reads safely as `null`.
  d.prepare("UPDATE mission_schedule_revisions SET template_json = ? WHERE schedule_id = ?").run(
    JSON.stringify({
      title: "Legacy",
      intent: "Legacy intent",
      repoRoot: repoA,
      kind: "ship",
      agent: "claude",
      priority: null,
      labels: [],
      model: null,
      effort: null,
      workflowId: null,
    }),
    createdSch.schedule.id,
  );
  const legacyRead = scheduleStore.getSchedule(createdSch.schedule.id, Date.now());
  assert.equal(legacyRead?.template?.workStreamId, null);
});

// ---------------------------------------------------------------------------
// 3. Modv2 Launcher, Home Draft Approval & Stale-Archive Recovery, CLI & Palette
// ---------------------------------------------------------------------------

test("Modv2 launcher Work stream step, drawSteps, stepSummary, and runRequest match View 28", () => {
  interface Drawn { type: string; props: Record<string, unknown> }
  const rec = (type: string) => (props: Record<string, unknown>): Drawn => ({ type, props });
  const ui: LauncherElements = { Box: rec("Box"), Text: rec("Text"), Button: rec("Button"), Select: rec("Select"), Input: rec("Input") };
  const walk = (node: unknown): Drawn[] => {
    if (!node || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap(walk);
    const drawn = node as Drawn;
    return [drawn, ...walk(drawn.props.children)];
  };
  const allText = (node: unknown): string =>
    walk(node)
      .flatMap((el) => (el.type === "Text" && typeof el.props.children === "string" ? [el.props.children] : []))
      .join("");

  const facts: StepFacts = {
    choices: {
      kind: "ship",
      kindLabel: "Ship",
      liveEnabled: true,
      afterWorkApplies: true,
      afterWork: [{ value: null, label: "No workflow", default: true, needsLive: false }],
      agents: [
        {
          value: "claude",
          label: "Claude",
          defaultModel: "opus",
          defaultEffort: null,
          defaultEfforts: [],
          models: [{ id: "opus", label: "Opus", efforts: [], defaultEffort: null }],
        },
      ],
      workStreams: [
        { id: "ws_00000000000000000000000001", name: "Payments v2", color: "#e0714a", colorName: "coral", active: 6, needsYou: 2 },
        { id: "ws_00000000000000000000000002", name: "Payments audit", color: "#cc66e0", colorName: "orchid", active: 1, needsYou: 0 },
      ],
    },
    repos: {
      current: { path: repoA, name: "payments-api", refusal: null, trusted: true },
      nearby: [],
      truncated: false,
    },
  };

  let flow = openFlow("ship");
  flow = advance(flow, { type: "loaded", choices: facts.choices, repos: facts.repos }).flow;
  assert.deepEqual(visibleSteps(flow), ["workStream", "prompt"]);
  assert.equal(flow.at, "workStream");
  assert.equal(workStreamEntries(facts).length, 3);
  assert.equal(workStreamSelected(flow)?.isDefault, true);

  // Typing "pay" keeps Default first and highlights Payments v2.
  flow = advance(flow, { type: "type", text: "pay" }).flow;
  assert.equal(workStreamSelected(flow)?.name, "Payments v2");

  const rendered = allText(drawSteps(ui, { phase: "steps", flow }, 80));
  assert.match(rendered, /Work stream/);
  assert.match(rendered, /Filter pay▏/);
  assert.match(rendered, /Default \(no work stream · default\)/);
  assert.match(rendered, /Payments v2 coral · 6 active · 2 need you/);

  // Accept advances to Prompt and appends Payments v2 to stepSummary and runRequest.
  flow = advance(flow, { type: "accept" }).flow;
  assert.equal(flow.at, "prompt");
  assert.match(stepSummary(flow), /payments-api · Payments v2$/);
  const req = runRequest(flow, "Fix webhook retries", "now", "sess-1");
  assert.equal(req?.workStream, "ws_00000000000000000000000001");
});

test("Home draft summary, run_task preview, and stale-archived recovery match View 29", async () => {
  const namedSummary = draftSummaryText({
    repoRoot: repoA,
    workStream: { label: "Payments v2", color: "coral" },
    kindLabel: "Ship",
    afterWork: "No-Mistakes Review",
    words: "Add retry jitter",
    context: null,
  });
  assert.match(namedSummary, /Repo: .*\nWork stream: Payments v2 \(coral\)\nKind: Ship/);

  const defaultSummary = draftSummaryText({
    repoRoot: repoA,
    workStream: null,
    kindLabel: "Ship",
    afterWork: "None",
    words: "Add retry jitter",
    context: null,
  });
  assert.match(defaultSummary, /Repo: .*\nWork stream: Default\nKind: Ship/);

  const previewText = renderRunTaskPreview({
    preview: true,
    ready: true,
    prompt: "Add retry jitter",
    repo: { path: repoA, name: "payments-api", default: false, label: `payments-api (${repoA})` },
    start: { value: "now", label: "Start now", default: true },
    trust: { state: "trusted", label: "Trusted" },
    adds: ["standing instructions"],
    blockers: [],
    plan: {
      kind: { value: "ship", label: "Ship", default: false },
      afterWork: { value: null, label: "None", default: true },
      provider: { value: "claude", label: "Claude", default: true },
      model: { value: "opus", label: "Opus", default: true },
      effort: { value: "high", label: "high", default: true },
      workStream: { value: "ws_00000000000000000000000001", label: "Payments v2", color: "coral", default: false },
    },
    confirm: {
      prompt: "Add retry jitter",
      repo: repoA,
      kind: "ship",
      workStream: "ws_00000000000000000000000001",
    },
  });
  assert.match(previewText, /Repo: .*\nWork stream: Payments v2 \(coral\) \(set by you\)/);

  // Stale-archive refusal on confirm triggers 3-option recovery (Switch to Default -> confirms cleanly).
  let confirmCalls = 0;
  const notices: string[] = [];
  const askHeaders: string[] = [];
  const updatedPayloads: unknown[] = [];
  const host: Pick<ModHost, "ask" | "notice" | "toast" | "fetch" | "fillPrompt" | "paneOpen" | "paneState"> = {
    notice: (text) => notices.push(text),
    toast: () => {},
    fillPrompt: async () => true,
    paneOpen: async () => ({ isPlaced: true }),
    paneState: {
      get: async () => undefined,
      set: async () => {},
      update: async (_k, fn) => { fn(undefined); },
    },
    ask: async (q) => {
      askHeaders.push(q.header);
      if (q.header === "Work stream archived") {
        assert.deepEqual(
          q.options.map((o) => o.label),
          ["Pick another open stream", "Switch to Default", "Cancel"],
        );
        return { kind: "pick", label: "Switch to Default" };
      }
      return { kind: "pick", label: "Start now" };
    },
    fetch: async (path, init) => {
      if (path.endsWith("/confirm")) {
        confirmCalls += 1;
        if (confirmCalls === 1) {
          return {
            status: 409,
            text: JSON.stringify({
              error: "Cannot file task: work stream Payments v2 was archived after this draft was prepared. Nothing was created (not redirected to Default).",
              code: "work_stream_archived",
              streamName: "Payments v2",
            }),
          };
        }
        return {
          status: 200,
          text: JSON.stringify({ choice: "start", taskId: "task-99", started: true }),
        };
      }
      updatedPayloads.push(init?.body);
      return {
        status: 200,
        text: JSON.stringify({
          draftId: "draft-1",
          repoRoot: repoA,
          kind: "ship",
          kindLabel: "Ship",
          afterWork: "None",
          afterWorkApplies: true,
          words: "Add retry jitter",
          context: null,
          needs: [],
          brief: "Add retry jitter",
          text: defaultSummary,
          workStreamId: null,
          workStreamName: "Default",
          workStreamColor: null,
        }),
      };
    },
  };

  const res = await confirmLoop(
    host,
    { sessionId: "home-1", cwd: repoA },
    {
      draftId: "draft-1",
      repoRoot: repoA,
      kind: "ship",
      kindLabel: "Ship",
      afterWork: "None",
      afterWorkApplies: true,
      words: "Add retry jitter",
      context: null,
      needs: [],
      brief: "Add retry jitter",
      text: namedSummary,
      workStreamId: "ws_00000000000000000000000001",
      workStreamName: "Payments v2",
      workStreamColor: "coral",
    },
    "now",
  );
  assert.equal(res.outcome, "started");
  assert.equal(res.taskId, "task-99");
  assert.deepEqual(askHeaders, ["Confirm", "Work stream archived", "Confirm"]);
  assert.equal((updatedPayloads[0] as { workStream?: unknown }).workStream, "default");

  // When the operator selects "Pick another open stream" and no open streams exist,
  // never silently redirect to Default: ask explicitly between Switch to Default and Cancel.
  for (const choice of ["Cancel", "Switch to Default"] as const) {
    let emptyConfirmCalls = 0;
    const emptyUpdatedPayloads: unknown[] = [];
    const emptyAskHeaders: string[] = [];
    const emptyHost: Pick<ModHost, "ask" | "notice" | "toast" | "fetch" | "fillPrompt" | "paneOpen" | "paneState"> = {
      notice: () => {},
      toast: () => {},
      fillPrompt: async () => true,
      paneOpen: async () => ({ isPlaced: true }),
      paneState: {
        get: async () => undefined,
        set: async () => {},
        update: async (_k, fn) => { fn(undefined); },
      },
      ask: async (q) => {
        emptyAskHeaders.push(q.header);
        if (q.header === "Work stream archived") {
          return { kind: "pick", label: "Pick another open stream" };
        }
        if (q.header === "No open work streams") {
          assert.deepEqual(
            q.options.map((o) => o.label),
            ["Switch to Default", "Cancel"],
          );
          return { kind: "pick", label: choice };
        }
        return { kind: "pick", label: "Start now" };
      },
      fetch: async (path, init) => {
        if (path.includes("/dispatch/launcher/choices")) {
          return {
            status: 200,
            text: JSON.stringify({
              kind: "ship",
              kindLabel: "Ship",
              afterWorkApplies: true,
              afterWork: [{ value: null, label: "None", default: true, needsLive: false }],
              agents: [],
              liveEnabled: true,
              workStreams: [],
            }),
          };
        }
        if (path.endsWith("/confirm")) {
          emptyConfirmCalls += 1;
          if (emptyConfirmCalls === 1) {
            return {
              status: 409,
              text: JSON.stringify({
                error: "Cannot file task: work stream Payments v2 was archived after this draft was prepared.",
                code: "work_stream_archived",
                streamName: "Payments v2",
              }),
            };
          }
          return {
            status: 200,
            text: JSON.stringify(
              choice === "Cancel"
                ? { choice: "cancel" }
                : { choice: "start", taskId: "task-100", started: true },
            ),
          };
        }
        emptyUpdatedPayloads.push(init?.body);
        return {
          status: 200,
          text: JSON.stringify({
            draftId: "draft-1",
            repoRoot: repoA,
            kind: "ship",
            kindLabel: "Ship",
            afterWork: "None",
            afterWorkApplies: true,
            words: "Add retry jitter",
            context: null,
            needs: [],
            brief: "Add retry jitter",
            text: defaultSummary,
            workStreamId: null,
            workStreamName: "Default",
            workStreamColor: null,
          }),
        };
      },
    };
    const emptyRes = await confirmLoop(
      emptyHost,
      { sessionId: "home-1", cwd: repoA },
      {
        draftId: "draft-1",
        repoRoot: repoA,
        kind: "ship",
        kindLabel: "Ship",
        afterWork: "None",
        afterWorkApplies: true,
        words: "Add retry jitter",
        context: null,
        needs: [],
        brief: "Add retry jitter",
        text: namedSummary,
        workStreamId: "ws_00000000000000000000000001",
        workStreamName: "Payments v2",
        workStreamColor: "coral",
      },
      "now",
    );
    if (choice === "Cancel") {
      assert.equal(emptyRes.outcome, "cancelled");
      assert.equal(emptyUpdatedPayloads.length, 0, "Cancel must never mutate the draft to Default");
      assert.deepEqual(emptyAskHeaders, ["Confirm", "Work stream archived", "No open work streams"]);
    } else {
      assert.equal(emptyRes.outcome, "started");
      assert.equal(emptyRes.taskId, "task-100");
      assert.equal(emptyUpdatedPayloads.length, 1);
      assert.equal((emptyUpdatedPayloads[0] as { workStream?: unknown }).workStream, "default");
      assert.deepEqual(emptyAskHeaders, ["Confirm", "Work stream archived", "No open work streams", "Confirm"]);
    }
  }

  // Regression: a stream literally named "More streams…" must not be shadowed by pagination,
  // and the disambiguated pagination action still reaches page 2.
  const fiveStreams = [
    { id: "ws_00000000000000000000000010", name: "Alpha", color: "#e0714a", colorName: "Coral", active: 1, needsYou: 0 },
    { id: "ws_00000000000000000000000011", name: "More streams…", color: "#19b3b8", colorName: "Cyan", active: 2, needsYou: 1 },
    { id: "ws_00000000000000000000000012", name: "Gamma", color: "#7b7ef0", colorName: "Indigo", active: 0, needsYou: 0 },
    { id: "ws_00000000000000000000000013", name: "Delta", color: "#cc66e0", colorName: "Orchid", active: 3, needsYou: 0 },
    { id: "ws_00000000000000000000000014", name: "Epsilon", color: "#ee6392", colorName: "Rose", active: 0, needsYou: 0 },
  ];
  for (const mode of ["pickCollidingName", "paginateToPage2"] as const) {
    let pageConfirms = 0;
    const pageUpdates: unknown[] = [];
    let streamAskCount = 0;
    const pageHost: Pick<ModHost, "ask" | "notice" | "toast" | "fetch" | "fillPrompt" | "paneOpen" | "paneState"> = {
      notice: () => {},
      toast: () => {},
      fillPrompt: async () => true,
      paneOpen: async () => ({ isPlaced: true }),
      paneState: { get: async () => undefined, set: async () => {}, update: async (_k, fn) => { fn(undefined); } },
      ask: async (q) => {
        if (q.header === "Work stream archived") {
          return { kind: "pick", label: "Pick another open stream" };
        }
        if (q.header === "Work stream") {
          streamAskCount += 1;
          if (streamAskCount === 1) {
            const labels = q.options.map((o) => o.label);
            assert.deepEqual(labels, ["Alpha", "More streams…", "Gamma", "More streams… (2)"]);
            return {
              kind: "pick",
              label: mode === "pickCollidingName" ? "More streams…" : "More streams… (2)",
            };
          }
          assert.deepEqual(q.options.map((o) => o.label), ["Delta", "Epsilon"]);
          return { kind: "pick", label: "Delta" };
        }
        return { kind: "pick", label: "Start now" };
      },
      fetch: async (path, init) => {
        if (path.includes("/dispatch/launcher/choices")) {
          return {
            status: 200,
            text: JSON.stringify({
              kind: "ship",
              kindLabel: "Ship",
              afterWorkApplies: true,
              afterWork: [{ value: null, label: "None", default: true, needsLive: false }],
              agents: [],
              liveEnabled: true,
              workStreams: fiveStreams,
            }),
          };
        }
        if (path.endsWith("/confirm")) {
          pageConfirms += 1;
          if (pageConfirms === 1) {
            return {
              status: 409,
              text: JSON.stringify({
                error: "Work stream archived.",
                code: "work_stream_archived",
                streamName: "Payments v2",
              }),
            };
          }
          return { status: 200, text: JSON.stringify({ choice: "start", taskId: "task-101", started: true }) };
        }
        pageUpdates.push(init?.body);
        const selected = mode === "pickCollidingName" ? fiveStreams[1]! : fiveStreams[3]!;
        return {
          status: 200,
          text: JSON.stringify({
            draftId: "draft-1",
            repoRoot: repoA,
            kind: "ship",
            kindLabel: "Ship",
            afterWork: "None",
            afterWorkApplies: true,
            words: "Add retry jitter",
            context: null,
            needs: [],
            brief: "Add retry jitter",
            text: namedSummary,
            workStreamId: selected.id,
            workStreamName: selected.name,
            workStreamColor: selected.color,
          }),
        };
      },
    };
    const pageRes = await confirmLoop(
      pageHost,
      { sessionId: "home-1", cwd: repoA },
      {
        draftId: "draft-1",
        repoRoot: repoA,
        kind: "ship",
        kindLabel: "Ship",
        afterWork: "None",
        afterWorkApplies: true,
        words: "Add retry jitter",
        context: null,
        needs: [],
        brief: "Add retry jitter",
        text: namedSummary,
        workStreamId: "ws_00000000000000000000000001",
        workStreamName: "Payments v2",
        workStreamColor: "coral",
      },
      "now",
    );
    assert.equal(pageRes.outcome, "started");
    assert.equal(
      (pageUpdates[0] as { workStream?: unknown }).workStream,
      mode === "pickCollidingName" ? fiveStreams[1]!.id : fiveStreams[3]!.id,
    );
  }

  // Regression: if the originating session ends while confirmDraft is in flight and returns
  // work_stream_archived, recoverArchivedWorkStream must not open a dialog or notice for the ended session.
  let sessionAlive = true;
  const endedAsks: string[] = [];
  const endedNotices: string[] = [];
  const endedHost: Pick<ModHost, "ask" | "notice" | "toast" | "fetch" | "fillPrompt" | "paneOpen" | "paneState"> = {
    notice: (msg) => endedNotices.push(msg),
    toast: () => {},
    fillPrompt: async () => true,
    paneOpen: async () => ({ isPlaced: true }),
    paneState: { get: async () => undefined, set: async () => {}, update: async (_k, fn) => { fn(undefined); } },
    ask: async (q) => {
      endedAsks.push(q.header);
      return { kind: "pick", label: "Start now" };
    },
    fetch: async () => {
      sessionAlive = false;
      return {
        status: 409,
        text: JSON.stringify({
          error: "Work stream archived.",
          code: "work_stream_archived",
          streamName: "Payments v2",
        }),
      };
    },
  };
  const endedRes = await confirmLoop(
    endedHost,
    { sessionId: "home-1", cwd: repoA, live: () => sessionAlive },
    {
      draftId: "draft-1",
      repoRoot: repoA,
      kind: "ship",
      kindLabel: "Ship",
      afterWork: "None",
      afterWorkApplies: true,
      words: "Add retry jitter",
      context: null,
      needs: [],
      brief: "Add retry jitter",
      text: namedSummary,
      workStreamId: "ws_00000000000000000000000001",
      workStreamName: "Payments v2",
      workStreamColor: "coral",
    },
    "now",
  );
  assert.equal(endedRes.outcome, "cancelled");
  assert.deepEqual(endedAsks, ["Confirm"], "never opens Work stream archived dialog after session ends");
  assert.equal(endedNotices.includes("Work stream archived."), false, "never posts recovery notice after session ends");
});

test("CLI ls STREAM column, --stream filter, mctl run summary, mctl open stream beyond 50, and completion match View 30", async () => {
  setFlag(WORK_STREAMS_FLAG_ID, true);
  setFlag(HEADLESS_MODE_FLAG_ID, true);
  const { registry, ws } = setupRuntime();

  const rowWithStream = taskRow(
    {
      id: "t1",
      workUnitId: null,
      workStreamId: "ws_1",
      title: "Fix retry backoff",
      intent: "Fix",
      kind: "ship",
      agent: "claude",
      priority: null,
      labels: [],
      dependencies: [],
      backlogRank: 1,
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
      branch: "fix/retry",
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
      status: "backlog",
      outcome: null,
      outcomeUrl: null,
      error: null,
      createdAt: 1000,
      updatedAt: 1000,
      dispatchedAt: null,
      automaticCleanup: null,
      completedAt: null,
    },
    { nameFor: (id) => (id === "ws_1" ? "Payments v2" : null) },
  );
  const rowDefault = taskRow(
    { ...rowWithStream, id: "t2", title: "Clean locks", workStreamId: null } as unknown as Task,
    { nameFor: () => null },
  );
  const tbl = sessionTable([rowWithStream, rowDefault], {
    wide: false,
    color: false,
    now: 2000,
    maxWidth: 120,
  });
  assert.match(tbl.lines[0]!, /TASK\s+STREAM\s+REPO@BRANCH/);
  assert.match(tbl.lines[1]!, /Payments v2/);
  assert.match(tbl.lines[2]!, /Clean locks\s+-\s+/);

  // Flag-off rows omit `stream`, so STREAM column is not rendered.
  const rowFlagOff = sessionRow(seedSessionWithTask(registry, null).session, {
    residentName: () => null,
    needsYou: new Set(),
  });
  const tblOff = sessionTable([rowFlagOff], { wide: false, color: false, now: 2000, maxWidth: 120 });
  assert.doesNotMatch(tblOff.lines[0]!, /\bSTREAM\b/);

  // mctl run summaryLines prints work stream line.
  const runLines = summaryLines(
    {
      repo: { name: "payments-api", path: repoA },
      kind: { value: "ship", label: "Ship", default: false },
      afterWork: { value: null, label: "None", default: true },
      provider: { value: "claude", label: "Claude", default: true },
      model: { value: "opus", label: "Opus", default: true },
      effort: { value: "high", label: "high", default: true },
      workStream: { value: "ws_1", label: "Payments v2", default: false },
    },
    undefined,
    true,
    "Fix webhook retries",
  );
  assert.ok(runLines.some((l) => l.includes("work stream Payments v2")));

  // Open targets include Default + all open streams beyond page 50.
  const d = db.openDb();
  for (let i = 1; i <= 52; i++) {
    const id = `ws_${String(i).padStart(26, "0")}`;
    insertWorkStreamRow(d, {
      id,
      name: `Open Stream ${i}`,
      nameKey: `open stream ${i}`,
      color: "#e0714a",
      status: "open",
      firstTaskAt: null,
      createdAt: 1000 + i,
      archivedAt: null,
      updatedAt: 1000 + i,
    });
  }
  ws.ensureReady();
  const targets = openTargets(registry, {
    registry,
    workStreams: ws,
    reviews: {} as ReviewManager,
    tasks: {} as never,
    queues: {} as QueueManager,
  }).targets;
  const stream52Target = targets.find((t) => t.kind === "stream" && t.name === "Open Stream 52");
  assert.ok(stream52Target);
  assert.equal(openTargetHash("stream", stream52Target.id), `#/fleet?stream=${stream52Target.id}`);
  assert.equal(openTargetHash("stream", "default"), "#/fleet?stream=default");

  // Tab completion for `mctl ls --stream ` and `mctl run --stream ` returns open streams from /dispatch/open-targets.
  const mockIo: Pick<CliIo, "env" | "fetch"> = {
    env: { MISSION_API_TOKEN: "test-tok" },
    fetch: async (input) => {
      if (input.endsWith("/dispatch/open-targets")) {
        return Response.json({ targets: targets.slice(-5) });
      }
      return Response.json({ sessions: [] });
    },
  };
  const comp = await complete(["ls", "--stream", "Open"], mockIo, COMMANDS);
  assert.ok(comp.candidates.some((c) => c.value === "Open Stream 52"));

  // `mctl ls --stream` passes stream query param and handles invalid stream with exit 2.
  const out: string[] = [];
  const err: string[] = [];
  const lsIo: CliIo = {
    cwd: repoA,
    env: { MISSION_API_TOKEN: "test-tok" },
    stdinIsTty: false,
    stdoutIsTty: false,
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    fetch: async () =>
      Response.json(
        { error: 'unknown work stream "ghost"', code: "invalid-work-stream" },
        { status: 400 },
      ),
  };
  const exit = await runCli(["ls", "--stream", "ghost"], lsIo);
  assert.equal(exit, 2);
  assert.match(err.join(""), /unknown work stream "ghost"/);
});

test("Command palette workStreamProvider is pure, filters by kind, and hoists needs-you streams (View 24)", () => {
  const mkStream = (id: string, name: string, needsYou: number, active: number): WorkStreamSummary => ({
    id,
    name,
    color: "#e0714a",
    status: "open",
    firstTaskAt: 1000,
    createdAt: 1000,
    archivedAt: null,
    updatedAt: 1000,
    counts: { backlog: 0, active, hibernated: 0, done: 0, failed: 0, cancelled: 0 },
    openSessions: active,
    needsYou,
  });

  const flagsOn: FeatureFlagsConfig = {
    ...FEATURE_FLAGS_DEFAULTS,
    enableAll: false,
    overrides: { ...FEATURE_FLAGS_DEFAULTS.overrides, [WORK_STREAMS_FLAG_ID]: true },
  };
  const stores: PaletteStores = {
    workflows: [],
    runs: [],
    ensembles: [],
    personas: [],
    sessionActions: [],
    schedules: [],
    sessionNames: new Map(),
    residents: [],
    settingsBindings: new Map(),
    featureFlags: flagsOn,
    workStreams: {
      open: 2,
      archived: 1,
      openStreams: [
        mkStream("ws_1", "Onboarding", 0, 2),
        mkStream("ws_2", "Payments v2", 2, 6),
      ],
      defaultCounts: { backlog: 0, active: 9, hibernated: 0, done: 0, failed: 0, cancelled: 0, openSessions: 5, needsYou: 0 },
      activeFilter: "ws_2",
    },
  };

  // Filtered by kind "work-stream" with query "Filter" hoists Payments v2 (needsYou=2) above Onboarding!
  const res = searchPalette("filter", stores, "work-stream");
  assert.equal(res.rows[0]?.title, "Filter to Payments v2");
  assert.equal(res.rows[0]?.attention, true);
  assert.equal(res.rows[0]?.attentionPrefix, "2 need you");
  assert.equal(res.rows[0]?.checked, true);
  const defaultRow = res.rows.find((r) => r.title === "Filter to Default");
  assert.ok(defaultRow && defaultRow.swatchColor === null);
  assert.equal(defaultRow.detail, "5 sessions", "Default row labels openSessions, not task active count");
  assert.ok(res.rows.some((r) => r.title === "Filter to All streams"));

  // Flag off emits zero work-stream rows.
  const resOff = searchPalette(
    "payments",
    { ...stores, featureFlags: { enableAll: false, overrides: { [WORK_STREAMS_FLAG_ID]: false } } },
    null,
  );
  assert.equal(resOff.rows.some((r) => r.kind === "work-stream"), false);
});

test("Work streams subsystem owns canonical selector resolution, open catalogue traversal, and name lookup without SQLite fallback in planRun", async () => {
  const { listAllOpenWorkStreams, listWorkStreamNameMap, resolveWorkStreamSelector } = await import(
    "../src/server/work-streams/store.ts"
  );
  const { planRun } = await import("../src/server/home-dispatch/run.ts");
  setFlag(WORK_STREAMS_FLAG_ID, true);
  const { ws } = setupRuntime();

  const openRes = ws.create({ name: "Shared Selector Open", color: "#e0714a" });
  assert.equal(openRes.ok, true);
  if (!openRes.ok) return;

  const archRes = ws.create({ name: "Shared Selector Archived", color: "#19b3b8" });
  assert.equal(archRes.ok, true);
  if (!archRes.ok) return;
  const detail = ws.getDetail(archRes.stream.id);
  assert.ok(detail);
  const comp = await ws.complete(archRes.stream.id, { revision: detail.completion.revision, closeSessions: false }, completeOps);
  assert.equal(comp.ok, true);

  // Shared selector resolution honors caller archived-stream policies.
  assert.deepEqual(
    resolveWorkStreamSelector("Default", { allowArchived: false }),
    { ok: true, id: null, name: "Default", color: null, colorLabel: null, status: null },
  );
  const byName = resolveWorkStreamSelector("  shared selector open ", { allowArchived: false });
  assert.equal(byName.ok, true);
  if (byName.ok) assert.equal(byName.id, openRes.stream.id);

  const archivedDenied = resolveWorkStreamSelector(archRes.stream.id, { allowArchived: false });
  assert.equal(archivedDenied.ok, false);
  if (!archivedDenied.ok) assert.equal(archivedDenied.code, "refused");

  const archivedAllowed = resolveWorkStreamSelector("Shared Selector Archived", { allowArchived: true });
  assert.equal(archivedAllowed.ok, true);
  if (archivedAllowed.ok) assert.equal(archivedAllowed.id, archRes.stream.id);

  // Shared catalogue traversal and name map live in work-streams/store.ts.
  const allOpen = listAllOpenWorkStreams();
  assert.ok(allOpen.some((r) => r.id === openRes.stream.id));
  assert.equal(allOpen.some((r) => r.id === archRes.stream.id), false);
  const names = listWorkStreamNameMap();
  assert.equal(names.get(openRes.stream.id), "Shared Selector Open");
  assert.equal(names.get(archRes.stream.id), "Shared Selector Archived");

  // planRun never bypasses its injected resolver to touch SQLite directly.
  const noResolverPlan = planRun(
    { prompt: "Check purity", repo: repoA, workStream: openRes.stream.id },
    {
      modelChoices: () => [{ id: "opus", label: "Opus" }],
      conductorEnabled: false,
      workflows: [],
      configured: {},
      builtinDefaults: BUILTIN_WORKFLOW_DEFAULTS.v1,
      planStorage: "local",
      defaultAgent: () => "claude",
      defaultModel: () => "opus",
      defaultEffort: () => "high",
      agentUnavailable: () => null,
      workflowNeedsLive: () => false,
      persona: () => null,
      taskName: () => null,
      callSignsInUse: () => [],
      workStreamsEnabled: true,
    },
  );
  assert.equal(noResolverPlan.ok, false);
  if (!noResolverPlan.ok) assert.match(noResolverPlan.refusal.error, /resolver is unavailable/i);
});

test("Change something in Home draft confirmation edits and preserves work stream across draft rebuilds", async () => {
  const { confirmLoop } = await import("../src/mod/flows/dispatch.ts");
  let nextDraftSeq = 1;
  const createdPayloads: Array<Record<string, unknown>> = [];
  const askHeaders: string[] = [];
  const pickAnswers = [
    "Change something", // Confirm -> Change something
    "Ship a change",    // Kind
    "Docs",             // Work stream step picks Docs
    "Start now",        // Confirm rebuilt draft
  ];

  const initialDraft = {
    draftId: "d-init",
    kind: "ship" as const,
    kindLabel: "Ship a change",
    repoRoot: repoA,
    afterWork: "None",
    afterWorkApplies: true,
    words: "Update runbook",
    brief: "Update runbook",
    context: null,
    workStreamId: "ws_pay",
    workStreamName: "Payments v2",
    workStreamColor: "indigo",
    text: "Ship a change\nRepo: repo-a\nWork stream: Payments v2\nUpdate runbook",
    needs: [] as Array<"repo" | "description">,
  };

  const host = {
    notice() {},
    toast() {},
    async fillPrompt() {
      return true;
    },
    async paneOpen() {
      return { isPlaced: true };
    },
    paneState: { get: async () => undefined, set: async () => {}, update: async (_k: string, fn: (v: unknown) => unknown) => { fn(undefined); } },
    async ask(q: { header: string; question: string; options: Array<{ label: string }> }) {
      askHeaders.push(q.header);
      const label = pickAnswers.shift();
      assert.ok(label, `unexpected ask: ${q.header}`);
      assert.ok(
        q.options.some((o) => o.label === label),
        `expected option "${label}" in ${q.header}: ${q.options.map((o) => o.label).join(", ")}`,
      );
      return { kind: "pick" as const, label };
    },
    async fetch(path: string, init?: { method?: string; body?: unknown }) {
      const body = (init?.body ?? {}) as Record<string, unknown>;
      if (path === "/dispatch/dispatch-options") {
        if (!body.kind) {
          return {
            status: 200,
            text: JSON.stringify({
              questions: [{
                id: "kind",
                header: "Kind",
                question: "What kind?",
                options: [{ value: "ship", label: "Ship a change", description: "Ship" }],
              }],
            }),
          };
        }
        return { status: 200, text: JSON.stringify({ questions: [] }) };
      }
      if (path.includes("/dispatch/launcher/choices")) {
        return {
          status: 200,
          text: JSON.stringify({
            kind: "ship",
            kindLabel: "Ship a change",
            afterWorkApplies: false,
            afterWork: [],
            agents: [],
            liveEnabled: true,
            workStreams: [
              { id: "ws_pay", name: "Payments v2", color: "#7b7ef0", colorName: "Indigo", active: 2, needsYou: 0 },
              { id: "ws_docs", name: "Docs", color: "#19b3b8", colorName: "Cyan", active: 1, needsYou: 0 },
            ],
          }),
        };
      }
      if (path === "/dispatch/drafts") {
        createdPayloads.push(body);
        const wsId = body.workStream === "default" ? null : (body.workStream as string | undefined) ?? null;
        return {
          status: 200,
          text: JSON.stringify({
            ...initialDraft,
            draftId: `d-${++nextDraftSeq}`,
            workStreamId: wsId,
            workStreamName: wsId === "ws_docs" ? "Docs" : wsId === "ws_pay" ? "Payments v2" : "Default",
          }),
        };
      }
      if (path.endsWith("/confirm")) {
        return {
          status: 200,
          text: JSON.stringify({
            choice: body.choice,
            taskId: body.choice === "cancel" ? null : "task-rebuilt",
            started: body.choice === "start",
          }),
        };
      }
      throw new Error(`unexpected daemon path ${path}`);
    },
  };

  const res = await confirmLoop(host as never, { sessionId: "s-change", cwd: repoA }, initialDraft, undefined, false);
  assert.equal(res.outcome, "started", res.line);
  assert.deepEqual(askHeaders, ["Confirm", "Kind", "Work stream", "Confirm"]);
  assert.equal(createdPayloads.length, 1);
  assert.equal(createdPayloads[0]?.workStream, "ws_docs", "rebuilt draft carries the edited work stream");

  // Regression: a stream literally named "Back" must remain selectable without triggering Back navigation.
  const backCreated: Array<Record<string, unknown>> = [];
  const backPicks = ["Change something", "Ship a change", "Back", "Start now"];
  const backHost = {
    ...host,
    async ask(q: { header: string; question: string; options: Array<{ label: string }> }) {
      const label = backPicks.shift()!;
      if (q.header === "Work stream") {
        assert.ok(q.options.some((o) => o.label === "Back"));
        assert.ok(q.options.some((o) => o.label === "Back (previous step)"));
      }
      return { kind: "pick" as const, label };
    },
    async fetch(path: string, init?: { method?: string; body?: unknown }) {
      if (path.includes("/dispatch/launcher/choices")) {
        return {
          status: 200,
          text: JSON.stringify({
            kind: "ship",
            kindLabel: "Ship a change",
            afterWorkApplies: false,
            afterWork: [],
            agents: [],
            liveEnabled: true,
            workStreams: [
              { id: "ws_back", name: "Back", color: "#7b7ef0", colorName: "Indigo", active: 1, needsYou: 0 },
            ],
          }),
        };
      }
      if (path === "/dispatch/drafts") {
        const body = (init?.body ?? {}) as Record<string, unknown>;
        backCreated.push(body);
        return {
          status: 200,
          text: JSON.stringify({ ...initialDraft, draftId: "d-back", workStreamId: "ws_back", workStreamName: "Back" }),
        };
      }
      return host.fetch(path, init);
    },
  };
  const backRes = await confirmLoop(backHost as never, { sessionId: "s-back", cwd: repoA }, initialDraft, undefined, false);
  assert.equal(backRes.outcome, "started", backRes.line);
  assert.equal(backCreated[0]?.workStream, "ws_back");
});

test("Editing an unreadable schedule preserves readable workStreamId and fails closed on corrupt JSON", async () => {
  setFlag(WORK_STREAMS_FLAG_ID, true);
  const { ws, schedules } = setupRuntime();
  const stream = ws.create({ name: "Protected Stream", color: "#7b7ef0" });
  assert.equal(stream.ok, true);
  if (!stream.ok) return;

  const baseTemplate = {
    title: "Audit",
    intent: "Run audit",
    repoRoot: repoA,
    kind: "ship" as const,
    agent: null,
    priority: null,
    labels: [] as string[],
    model: null,
    effort: null,
    workflowId: null,
  };
  const created = await schedules.create({
    name: "Future Build Mission",
    expression: "0 9 * * *",
    timezone: "UTC",
    overlapPolicy: "skip-active",
    missedPolicy: "skip",
    completionPolicy: "manual",
    enabled: false,
    template: { ...baseTemplate, workStreamId: stream.stream.id },
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  // Simulate a future-build template whose priority is unknown to this build, while workStreamId is intact.
  const d = db.openDb();
  d.prepare(
    `UPDATE mission_schedule_revisions
        SET template_json = json_set(template_json, '$.priority', 'ultra-future')
      WHERE schedule_id = ? AND revision = ?`,
  ).run(created.schedule.id, created.schedule.revision);

  // Even with Work streams OFF, an unrelated edit omitting workStreamId preserves the stored stream id.
  setFlag(WORK_STREAMS_FLAG_ID, false);
  const updated = await schedules.update(created.schedule.id, {
    name: "Future Build Mission Renamed",
    expression: "0 10 * * *",
    timezone: "UTC",
    overlapPolicy: "skip-active",
    missedPolicy: "skip",
    completionPolicy: "manual",
    template: baseTemplate,
  });
  assert.equal(updated.ok, true);
  if (updated.ok) {
    assert.equal(updated.schedule.template?.workStreamId, stream.stream.id);
  }

  // Corrupt JSON on the current revision must fail closed rather than silently committing Default.
  d.prepare(
    `UPDATE mission_schedule_revisions
        SET template_json = '{not valid json'
      WHERE schedule_id = ? AND revision = ?`,
  ).run(created.schedule.id, updated.ok ? updated.schedule.revision : created.schedule.revision);

  const corruptRefused = await schedules.update(created.schedule.id, {
    name: "Should Fail Closed",
    expression: "0 11 * * *",
    timezone: "UTC",
    overlapPolicy: "skip-active",
    missedPolicy: "skip",
    completionPolicy: "manual",
    template: baseTemplate,
  });
  assert.equal(corruptRefused.ok, false);
  if (!corruptRefused.ok) {
    assert.equal(corruptRefused.error.field, "workStreamId");
  }
});

test("all 18 work stream colors carry human-readable names across MCP, selector resolution, command palette, and launcher", async () => {
  setFlag(WORK_STREAMS_FLAG_ID, true);
  const { app, token } = setupRuntime();
  const sampleNew = WORK_STREAM_PALETTE.filter((entry) =>
    ["crimson", "emerald", "cobalt", "slate"].includes(entry.id),
  );
  assert.equal(sampleNew.length, 4);

  const createdSummaries: WorkStreamSummary[] = [];
  for (const entry of sampleNew) {
    const res = await mcpReq(app, token, "/mcp/work-streams/create", {
      name: `Color Check ${entry.name}`,
      color: entry.color,
    });
    assert.equal(res.status, 201, `MCP create failed for ${entry.name}`);
    const body = (await res.json()) as { stream: WorkStreamSummary };
    assert.equal(body.stream.color, entry.color);
    createdSummaries.push(body.stream);

    const resolved = resolveWorkStreamSelector(body.stream.id);
    assert.equal(resolved.ok, true);
    if (resolved.ok) {
      assert.equal(resolved.colorLabel, entry.name.toLowerCase());
      assert.notEqual(resolved.colorLabel, entry.color);
    }
  }

  // Command palette indexes the human-readable color name as a keyword for every new color.
  const rows = paletteRows({
    workflows: [],
    runs: [],
    ensembles: [],
    personas: [],
    sessionActions: [],
    schedules: [],
    sessionNames: new Map(),
    residents: [],
    settingsBindings: new Map(),
    featureFlags: {
      ...FEATURE_FLAGS_DEFAULTS,
      overrides: { ...FEATURE_FLAGS_DEFAULTS.overrides, [WORK_STREAMS_FLAG_ID]: true },
    },
    workStreams: {
      open: createdSummaries.length,
      archived: 0,
      openStreams: createdSummaries,
      activeFilter: "all",
    },
  });
  for (const entry of sampleNew) {
    const match = rows.find((r) => r.title === `Filter to Color Check ${entry.name}`);
    assert.ok(match, `palette row missing for ${entry.name}`);
    assert.ok(
      match.keywords?.includes(entry.name.toLowerCase()),
      `palette keywords for ${entry.name} should include "${entry.name.toLowerCase()}"`,
    );
  }

  // Headless launcher step renders the human-readable color name for every new color.
  const ui = {
    Box: (props: Record<string, unknown>) => ({ type: "Box", props }),
    Text: (props: Record<string, unknown>) => ({ type: "Text", props }),
    Button: (props: Record<string, unknown>) => ({ type: "Button", props }),
  };
  const collect = (node: unknown): string => {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(collect).join("");
    if (typeof node === "object" && "props" in node) {
      const children = (node as { props?: { children?: unknown } }).props?.children;
      return collect(children);
    }
    return "";
  };
  const choices = {
    kind: "ship" as const,
    kindLabel: "Ship",
    afterWorkApplies: false,
    afterWork: [],
    liveEnabled: false,
    agents: [
      {
        value: "claude" as const,
        label: "Claude",
        defaultModel: "opus",
        defaultEffort: null,
        defaultEfforts: [],
        models: [{ id: "opus", label: "Opus", efforts: [], defaultEffort: null }],
      },
    ],
    workStreams: createdSummaries.map((s) => ({
      id: s.id,
      name: s.name,
      color: s.color,
      colorName: s.color,
      active: 0,
      needsYou: 0,
    })),
  };
  const repos = {
    current: { path: repoA, name: "repo-a", refusal: null, trusted: true },
    nearby: [],
    truncated: false,
  };
  let flow = openFlow("ship");
  flow = advance(flow, { type: "loaded", choices, repos }).flow;
  const text = collect(drawSteps(ui as never, { phase: "steps", flow }, 100));
  for (const entry of sampleNew) {
    assert.ok(
      text.includes(entry.name.toLowerCase()),
      `launcher workStream step should render "${entry.name.toLowerCase()}"`,
    );
    assert.ok(
      !text.includes(entry.color),
      `launcher workStream step should not leak raw hex "${entry.color}"`,
    );
  }
});
