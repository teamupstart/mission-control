import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { WORK_STREAMS_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { REPO_PALETTE } from "../src/shared/repo-palette.ts";
import type { ServerEvent, Task } from "../src/shared/types.ts";
import {
  WORK_STREAM_NAME_MAX,
  WORK_STREAM_SNAPSHOT_ARCHIVED_LIMIT,
  WORK_STREAM_SNAPSHOT_MAX_BYTES,
  WORK_STREAM_SNAPSHOT_OPEN_LIMIT,
} from "../src/shared/work-stream.ts";
import {
  INITIAL_WORK_STREAM_STREAM_STATE,
  applyWorkStreamRemove,
  applyWorkStreamSnapshot,
  applyWorkStreamUpsert,
} from "../src/web/lib/work-stream-stream.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-work-stream-events-");
process.env.MISSION_HOME = join(home, "state");

const db = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { Registry } = await import("../src/server/registry.ts");
const { WorkStreamManager, mintWorkStreamId } = await import("../src/server/work-streams/index.ts");
const { insertWorkStreamRow } = await import("../src/server/work-streams/store.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

function setFlag(enabled: boolean): void {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: WORK_STREAMS_FLAG_ID, enabled }).ok, true);
}

function mkTask(streamId: string | null, status: Task["status"], title: string, sessionId: string | null = null): Task {
  const now = Date.now();
  return {
    id: randomUUID(),
    workUnitId: null,
    workStreamId: streamId,
    title,
    intent: "Work",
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
    repoRoot: "/repo",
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
    automaticCleanup: null,
    createdAt: now,
    updatedAt: now,
    dispatchedAt: status === "backlog" ? null : now,
    completedAt: status === "done" ? now : null,
  };
}

test("50 open + 76 archived -> auto-reopen 55 -> 105 open / 21 archived: exact on-page & off-page one-time auto-reopen notices, live & reconnect caps <= 72 KiB, post-move session counts & TaskSummary.workStreamId flag toggles", async () => {
  db.openDb().exec("DELETE FROM task_repos; DELETE FROM tasks; DELETE FROM work_streams;");
  setFlag(true);

  const registry = new Registry();
  const ws = new WorkStreamManager(registry);
  registry.setWorkStreams(ws);

  const events: ServerEvent[] = [];
  registry.subscribe((e) => events.push(e));

  const applyEvents = (
    state: typeof INITIAL_WORK_STREAM_STREAM_STATE,
    batch: readonly ServerEvent[],
  ) => {
    let next = state;
    for (const ev of batch) {
      if (ev.type === "work_stream_remove") {
        next = applyWorkStreamRemove(next, ev);
      } else if (ev.type === "work_stream_upsert") {
        next = applyWorkStreamUpsert(next, ev);
      }
    }
    return next;
  };

  try {
    const d = db.openDb();
    const base = 1_700_000_000_000;
    const openIds: string[] = [];
    const archivedIds: string[] = [];
    const archivedNames = new Map<string, string>();

    // Maximum-width multibyte names (48 chars each) to stress-test the 72 KiB UTF-8 byte ceiling
    for (let i = 0; i < 50; i += 1) {
      const id = mintWorkStreamId(base + i * 10);
      openIds.push(id);
      const name = `${"日".repeat(44)}${String(i).padStart(4, "0")}`;
      assert.equal(name.length, WORK_STREAM_NAME_MAX);
      insertWorkStreamRow(d, {
        id,
        name,
        nameKey: name.toLowerCase(),
        color: REPO_PALETTE[i % REPO_PALETTE.length]!,
        status: "open",
        firstTaskAt: base,
        createdAt: base + i,
        archivedAt: null,
        updatedAt: base + i,
      });
    }

    // 1 archived stream with an earlier ULID (lands ON page 1 when reopened)
    const onPageArchivedId = mintWorkStreamId(base - 10_000);
    const onPageArchivedName = `${"漢".repeat(44)}0000`;
    assert.equal(onPageArchivedName.length, WORK_STREAM_NAME_MAX);
    archivedIds.push(onPageArchivedId);
    archivedNames.set(onPageArchivedId, onPageArchivedName);
    insertWorkStreamRow(d, {
      id: onPageArchivedId,
      name: onPageArchivedName,
      nameKey: onPageArchivedName.toLowerCase(),
      color: REPO_PALETTE[0],
      status: "archived",
      firstTaskAt: base - 10_000,
      createdAt: base - 10_000,
      archivedAt: base + 100_000,
      updatedAt: base + 100_000,
    });

    // 75 archived streams with later ULIDs (land OFF-PAGE beyond the first 50 open when reopened)
    for (let i = 1; i < 76; i += 1) {
      const id = mintWorkStreamId(base + 10_000 + i * 10);
      archivedIds.push(id);
      const name = `${"漢".repeat(44)}${String(i).padStart(4, "0")}`;
      assert.equal(name.length, WORK_STREAM_NAME_MAX);
      archivedNames.set(id, name);
      insertWorkStreamRow(d, {
        id,
        name,
        nameKey: name.toLowerCase(),
        color: REPO_PALETTE[i % REPO_PALETTE.length]!,
        status: "archived",
        firstTaskAt: base,
        createdAt: base + i,
        archivedAt: base + 100_000 + i * 10,
        updatedAt: base + 100_000 + i * 10,
      });
    }

    // Seed initial client reducer state from cold-start snapshot
    ws.reconcileOnStartup();
    const initialSnap = registry.snapshot(Date.now(), null);
    let clientState = applyWorkStreamSnapshot(INITIAL_WORK_STREAM_STREAM_STATE, initialSnap.workStreams);
    assert.equal(clientState.snapshot?.open.length, 50);
    assert.equal(clientState.snapshot?.archived.length, 20);
    assert.equal(clientState.snapshot?.totals.open, 50);
    assert.equal(clientState.snapshot?.totals.archived, 76);

    // 1. On-page auto-reopen: assert exact identity, one-time delivery, and no repeat on subsequent task edit
    events.length = 0;
    const onPageReopenTask = mkTask(onPageArchivedId, "running", "Resume on-page billing");
    registry.upsertTask(onPageReopenTask);
    const onPageReopenEvents = events.filter(
      (e): e is Extract<ServerEvent, { type: "work_stream_upsert" }> =>
        e.type === "work_stream_upsert" && e.autoReopen !== undefined,
    );
    assert.equal(onPageReopenEvents.length, 1, "on-page reopen must emit exactly one autoReopen notice");
    assert.equal(onPageReopenEvents[0]!.stream?.id, onPageArchivedId);
    assert.equal(onPageReopenEvents[0]!.affectedId, onPageArchivedId);
    assert.deepEqual(onPageReopenEvents[0]!.autoReopen, {
      kind: "task_inherited",
      streamId: onPageArchivedId,
      streamName: onPageArchivedName,
      taskId: onPageReopenTask.id,
      taskTitle: "Resume on-page billing",
      message: `${onPageArchivedName} reopened: Resume on-page billing joined this stream`,
    });
    clientState = applyEvents(clientState, events);
    assert.deepEqual(clientState.latestAutoReopen, onPageReopenEvents[0]!.autoReopen);

    // Editing that same task again while already open must emit ZERO additional auto-reopen notices
    events.length = 0;
    registry.upsertTask({
      ...registry.getTask(onPageReopenTask.id)!,
      priority: "high",
      updatedAt: Date.now() + 5,
    });
    assert.equal(
      events.filter((e) => e.type === "work_stream_upsert" && e.autoReopen !== undefined).length,
      0,
      "subsequent edit on already-open stream must not re-emit autoReopen notice",
    );
    clientState = applyEvents(clientState, events);

    // 2. Off-page auto-reopen (beyond first 50 open): assert distinct stream-less notice event, exact identity, one-time delivery
    events.length = 0;
    const offPageArchivedId = archivedIds[1]!;
    const offPageArchivedName = archivedNames.get(offPageArchivedId)!;
    const offPageReopenTask = mkTask(offPageArchivedId, "running", "Resume off-page ledger");
    registry.upsertTask(offPageReopenTask);
    const offPageReopenEvents = events.filter(
      (e): e is Extract<ServerEvent, { type: "work_stream_upsert" }> =>
        e.type === "work_stream_upsert" && e.autoReopen !== undefined,
    );
    assert.equal(offPageReopenEvents.length, 1, "off-page reopen must emit exactly one autoReopen notice");
    assert.equal(offPageReopenEvents[0]!.stream, undefined, "off-page reopen must not carry an on-page summary");
    assert.equal(offPageReopenEvents[0]!.affectedId, offPageArchivedId);
    assert.equal(offPageReopenEvents[0]!.invalidatePages, true);
    assert.deepEqual(offPageReopenEvents[0]!.autoReopen, {
      kind: "task_inherited",
      streamId: offPageArchivedId,
      streamName: offPageArchivedName,
      taskId: offPageReopenTask.id,
      taskTitle: "Resume off-page ledger",
      message: `${offPageArchivedName} reopened: Resume off-page ledger joined this stream`,
    });
    clientState = applyEvents(clientState, events);
    assert.deepEqual(clientState.latestAutoReopen, offPageReopenEvents[0]!.autoReopen);

    // Subsequent edit on off-page reopened task emits ZERO additional autoReopen notices
    events.length = 0;
    registry.upsertTask({
      ...registry.getTask(offPageReopenTask.id)!,
      priority: "low",
      updatedAt: Date.now() + 10,
    });
    assert.equal(
      events.filter((e) => e.type === "work_stream_upsert" && e.autoReopen !== undefined).length,
      0,
      "subsequent edit on off-page open stream must not re-emit autoReopen notice",
    );
    clientState = applyEvents(clientState, events);

    // 3. Reopen 53 more archived streams (total 55 reopened -> 105 open / 21 archived)
    events.length = 0;
    const reopenedStreamIds = archivedIds.slice(0, 55);
    for (let i = 2; i < reopenedStreamIds.length; i += 1) {
      const sid = reopenedStreamIds[i]!;
      const task = mkTask(sid, "running", `Reopen trigger ${i}`);
      registry.upsertTask(task);
    }

    const makeNeedsYou = (sessionId: string): void => {
      registry.applyDriverEvent(sessionId, {
        kind: "request",
        request: {
          id: `req-${sessionId}`,
          kind: "question",
          prompt: "Proceed?",
          options: [{ number: 1, label: "Yes" }],
        },
      });
    };

    // Add needs-you sessions: 1 in Default (taskless), 1 on-page open, 2 off-page open
    const defaultSess = `sdk:${randomUUID()}`;
    registry.registerSdkSession({
      id: defaultSess,
      agent: "claude",
      name: "Taskless",
      cwd: "/repo",
    });
    makeNeedsYou(defaultSess);

    const onPageSess = `sdk:${randomUUID()}`;
    const onPageTask = mkTask(openIds[0]!, "running", "On page", onPageSess);
    registry.registerSdkSession({
      id: onPageSess,
      agent: "claude",
      name: "On page",
      cwd: "/repo",
    });
    registry.upsertTask(onPageTask);
    makeNeedsYou(onPageSess);

    for (const offId of [reopenedStreamIds[5]!, reopenedStreamIds[20]!]) {
      const offSess = `sdk:${randomUUID()}`;
      const offTask = mkTask(offId, "running", "Off page", offSess);
      registry.registerSdkSession({
        id: offSess,
        agent: "claude",
        name: "Off page",
        cwd: "/repo",
      });
      registry.upsertTask(offTask);
      makeNeedsYou(offSess);
    }

    clientState = applyEvents(clientState, events);

    // Live reduced state matches exact caps and totals
    assert.equal(clientState.snapshot?.open.length, WORK_STREAM_SNAPSHOT_OPEN_LIMIT);
    assert.equal(clientState.snapshot?.archived.length, WORK_STREAM_SNAPSHOT_ARCHIVED_LIMIT);
    assert.equal(clientState.snapshot?.totals.open, 105);
    assert.equal(clientState.snapshot?.totals.archived, 21);
    assert.equal(clientState.snapshot?.offPageNeedsYou, 2);
    assert.equal(clientState.snapshot?.defaultCounts.openSessions, 1);
    assert.equal(clientState.snapshot?.defaultCounts.needsYou, 1);
    assert.equal(registry.getSession(onPageSess)?.task?.workStreamId, openIds[0]);

    // Reconnect snapshot matches and NEVER replays autoReopen, stays <= 72 KiB, and performs ZERO DB queries!
    const origPrepare = d.prepare.bind(d);
    let prepareCallsDuringSnapshot = 0;
    (d as unknown as { prepare: typeof d.prepare }).prepare = ((sql: string) => {
      if (sql.includes("work_streams") || sql.includes("work_stream_id")) {
        prepareCallsDuringSnapshot += 1;
      }
      return origPrepare(sql);
    }) as typeof d.prepare;
    let reconnectedSnap: ReturnType<typeof registry.snapshot>;
    try {
      reconnectedSnap = registry.snapshot(Date.now(), null);
    } finally {
      (d as unknown as { prepare: typeof d.prepare }).prepare = origPrepare;
    }
    assert.equal(prepareCallsDuringSnapshot, 0, "snapshot() must serve from cache without per-session DB scans");
    assert.ok(reconnectedSnap.workStreams);
    assert.equal("autoReopen" in (reconnectedSnap.workStreams as unknown as Record<string, unknown>), false);
    assert.equal(reconnectedSnap.workStreams.open.length, 50);
    assert.equal(reconnectedSnap.workStreams.archived.length, 20);
    assert.equal(reconnectedSnap.workStreams.totals.open, 105);
    assert.equal(reconnectedSnap.workStreams.totals.archived, 21);
    assert.equal(reconnectedSnap.workStreams.offPageNeedsYou, 2);
    assert.equal(reconnectedSnap.sessions.find((s) => s.id === onPageSess)?.task?.workStreamId, openIds[0]);

    const bytes = Buffer.byteLength(JSON.stringify(reconnectedSnap.workStreams), "utf8");
    assert.ok(
      bytes <= WORK_STREAM_SNAPSHOT_MAX_BYTES,
      `workStreams snapshot (${bytes} bytes) exceeded ${WORK_STREAM_SNAPSHOT_MAX_BYTES} byte budget`,
    );

    // Reconnect replaces state and clears latestAutoReopen
    const afterReconnect = applyWorkStreamSnapshot(clientState, reconnectedSnap.workStreams);
    assert.equal(afterReconnect.latestAutoReopen, null);
    assert.ok(afterReconnect.pagesRevision > clientState.pagesRevision);

    // 4. Moving a task with a bound needs-you session updates active, openSessions, needsYou, AND TaskSummary.workStreamId
    events.length = 0;
    registry.upsertTask({ ...registry.getTask(onPageTask.id)!, workStreamId: openIds[1]!, updatedAt: Date.now() + 50 });

    const afterLiveMove = applyEvents(afterReconnect, events);
    const liveOld = afterLiveMove.snapshot?.open.find((s) => s.id === openIds[0]);
    const liveNew = afterLiveMove.snapshot?.open.find((s) => s.id === openIds[1]);
    assert.equal(liveOld?.counts.active, 0);
    assert.equal(liveOld?.openSessions, 0, "old stream openSessions must drop to 0 in live events");
    assert.equal(liveOld?.needsYou, 0, "old stream needsYou must drop to 0 in live events");
    assert.equal(liveNew?.counts.active, 1);
    assert.equal(liveNew?.openSessions, 1, "new stream openSessions must rise to 1 in live events");
    assert.equal(liveNew?.needsYou, 1, "new stream needsYou must rise to 1 in live events");

    const sessionUpsertAfterMove = events
      .filter((e): e is Extract<ServerEvent, { type: "session_upsert" }> => e.type === "session_upsert" && e.session.id === onPageSess)
      .at(-1);
    assert.equal(sessionUpsertAfterMove?.session.task?.workStreamId, openIds[1], "live session_upsert must carry updated TaskSummary.workStreamId");
    assert.equal(registry.getSession(onPageSess)?.task?.workStreamId, openIds[1]);

    const afterMoveSnap = registry.snapshot(Date.now(), null);
    const afterMove = afterMoveSnap.workStreams!;
    assert.equal(afterMove.open.find((s) => s.id === openIds[0])?.counts.active, 0);
    assert.equal(afterMove.open.find((s) => s.id === openIds[0])?.openSessions, 0);
    assert.equal(afterMove.open.find((s) => s.id === openIds[0])?.needsYou, 0);
    assert.equal(afterMove.open.find((s) => s.id === openIds[1])?.counts.active, 1);
    assert.equal(afterMove.open.find((s) => s.id === openIds[1])?.openSessions, 1);
    assert.equal(afterMove.open.find((s) => s.id === openIds[1])?.needsYou, 1);
    assert.equal(afterMoveSnap.sessions.find((s) => s.id === onPageSess)?.task?.workStreamId, openIds[1]);

    // 5. Live flag off clears projection AND strips TaskSummary.workStreamId; re-enabling restores both
    events.length = 0;
    setFlag(false);
    ws.handleFeatureFlagChanged();
    registry.resyncAllSessionTasks();
    const clearEv = events.find(
      (e): e is Extract<ServerEvent, { type: "work_stream_remove" }> =>
        e.type === "work_stream_remove" && e.reason === "flag_disabled",
    );
    assert.ok(clearEv, "disabling flag must emit flag_disabled clear event");
    const clearedClient = applyWorkStreamRemove(afterLiveMove, clearEv);
    assert.equal(clearedClient.snapshot, null);
    const offSnap = registry.snapshot(Date.now(), null);
    assert.equal(offSnap.workStreams, undefined);
    assert.equal(registry.getSession(onPageSess)?.task?.workStreamId, undefined, "flag off must omit TaskSummary.workStreamId");
    assert.equal(offSnap.sessions.find((s) => s.id === onPageSess)?.task?.workStreamId, undefined);

    setFlag(true);
    ws.handleFeatureFlagChanged();
    registry.resyncAllSessionTasks();
    const reEnabledSnap = registry.snapshot(Date.now(), null);
    assert.equal(registry.getSession(onPageSess)?.task?.workStreamId, openIds[1], "re-enabling flag must restore TaskSummary.workStreamId");
    assert.equal(reEnabledSnap.sessions.find((s) => s.id === onPageSess)?.task?.workStreamId, openIds[1]);
    assert.equal(reEnabledSnap.workStreams?.open.find((s) => s.id === openIds[1])?.openSessions, 1);
    assert.equal(reEnabledSnap.workStreams?.open.find((s) => s.id === openIds[1])?.needsYou, 1);

    // 6. Completing an on-page open stream when >50 open streams exist must NOT drop the 51st replacement stream
    let liveBeforeComplete = applyWorkStreamSnapshot(INITIAL_WORK_STREAM_STREAM_STATE, reEnabledSnap.workStreams);
    assert.equal(liveBeforeComplete.snapshot?.open.length, WORK_STREAM_SNAPSHOT_OPEN_LIMIT);
    const onPageToComplete = openIds[2]!;
    const detailToComplete = ws.getDetail(onPageToComplete)!;
    assert.equal(detailToComplete.completion.readiness.ready, true);
    events.length = 0;
    const compResult = await ws.complete(
      onPageToComplete,
      { revision: detailToComplete.completion.revision, closeSessions: false },
      { cancelTask: async () => ({ ok: true }), closeSession: async () => ({ ok: true }) },
    );
    assert.equal(compResult.ok, true);
    const liveAfterComplete = applyEvents(liveBeforeComplete, events);
    const freshSnapAfterComplete = registry.snapshot(Date.now(), null).workStreams!;
    assert.equal(
      liveAfterComplete.snapshot?.open.length,
      WORK_STREAM_SNAPSHOT_OPEN_LIMIT,
      "live reduced open list must retain 50 items with the 51st replacement stream refilled",
    );
    assert.equal(
      liveAfterComplete.snapshot?.open.some((s) => s.id === onPageToComplete),
      false,
    );
    assert.equal(
      liveAfterComplete.snapshot?.archived.some((s) => s.id === onPageToComplete),
      true,
    );
    assert.deepEqual(
      liveAfterComplete.snapshot,
      freshSnapAfterComplete,
      "live reduced state after completing an on-page open stream must equal a fresh reconnect snapshot",
    );
  } finally {
    ws.dispose();
  }
});
