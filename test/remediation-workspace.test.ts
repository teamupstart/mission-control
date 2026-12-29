import assert from "node:assert/strict";
import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-remediation-workspace-");
process.env.MISSION_HOME = join(home, "state");

const { GEMINI_INTEGRATION_FLAG_ID, SYSTEM_NOTIFICATIONS_FLAG_ID } = await import(
  "../src/shared/feature-flag-registry.ts"
);
const { taskHasRepository } = await import("../src/shared/task.ts");
const { closeDb, getTask, openDb, upsertTask } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { setHarnessesConfig } = await import("../src/server/harnesses.ts");
const { Registry } = await import("../src/server/registry.ts");
const { SYSTEM_REMEDIATION_TASK_CREATE, TaskManager } = await import(
  "./helpers/task-manager-fixture.ts"
);
const { SystemNotificationService } = await import("../src/server/system-notifications/index.ts");
import type { ServerEvent, Task } from "../src/shared/types.ts";

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function setFlag(id: typeof SYSTEM_NOTIFICATIONS_FLAG_ID | typeof GEMINI_INTEGRATION_FLAG_ID, enabled: boolean) {
  const res = applyFeatureFlagIntent({ kind: "flag", id, enabled });
  assert.equal(res.ok, true);
}

function sampleTask(overrides: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: `task-${Math.random().toString(36).slice(2)}`,
    workUnitId: null,
    title: "Remediation check",
    intent: "Inspect the error",
    kind: "chat",
    agent: "claude",
    priority: null,
    labels: [],
    dependencies: [],
    planInputs: [],
    planPolicy: null,
    planInputError: null,
    planPolicyError: null,
    grillFirst: false,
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
    repoRoot: join(home, "remediation", "sample"),
    workspaceKind: "remediation-workspace",
    worktreePath: null,
    branch: null,
    provider: null,
    worktreeLeaseId: null,
    baseSha: null,
    extraRepos: [],
    homeName: null,
    homeBackend: null,
    terminalResourceId: null,
    sessionId: null,
    scheduleId: null,
    scheduleOccurrenceId: null,
    scheduledFor: null,
    status: "dispatching",
    outcome: null,
    outcomeUrl: null,
    error: null,
    automaticCleanup: null,
    createdAt: now,
    updatedAt: now,
    dispatchedAt: null,
    completedAt: null,
    ...overrides,
  };
}

describe("repo-less remediation workspace contract", () => {
  test("taskHasRepository returns false for remediation chats and residents, true for regular chats and other kinds", () => {
    assert.equal(taskHasRepository({ kind: "chat", workspaceKind: "remediation-workspace" }), false);
    assert.equal(taskHasRepository({ kind: "resident", workspaceKind: "resident-workspace" }), false);

    assert.equal(taskHasRepository({ kind: "chat", workspaceKind: null }), true);
    assert.equal(taskHasRepository({ kind: "chat", workspaceKind: undefined }), true);
    assert.equal(taskHasRepository({ kind: "chat", workspaceKind: "resident-workspace" }), true);
    assert.equal(taskHasRepository({ kind: "ship", workspaceKind: "remediation-workspace" }), true);
    assert.equal(taskHasRepository({ kind: "resident", workspaceKind: null }), true);
  });

  test("db round-trips workspace_kind = remediation-workspace", () => {
    openDb();
    const task = sampleTask({ id: "roundtrip-remediation", workspaceKind: "remediation-workspace" });
    upsertTask(task);
    const loaded = getTask("roundtrip-remediation");
    assert.ok(loaded);
    assert.equal(loaded.workspaceKind, "remediation-workspace");
    assert.equal(taskHasRepository(loaded), false);
  });

  test("TaskManager.create refuses remediation workspace without capability symbol, non-chat kind, mismatched repoRoot, or extra repos", () => {
    const registry = new Registry();
    const tasks = new TaskManager(registry);
    const ws = join(home, "remediation", "denied");

    assert.throws(
      () =>
        tasks.create(
          { repoRoot: ws, title: "Spoof", intent: "Spoof", kind: "chat", backlog: false, workflowId: null },
          { remediation: { workspaceDir: ws } },
        ),
      /remediation workspaces are only allowed/,
    );

    assert.throws(
      () =>
        tasks.create(
          { repoRoot: ws, title: "Wrong kind", intent: "Wrong kind", kind: "ship", backlog: false, workflowId: null },
          { remediation: { workspaceDir: ws } },
          SYSTEM_REMEDIATION_TASK_CREATE,
        ),
      /remediation workspaces are only allowed/,
    );

    assert.throws(
      () =>
        tasks.create(
          {
            repoRoot: join(home, "other-repo"),
            title: "Mismatched root",
            intent: "Mismatched root",
            kind: "chat",
            backlog: false,
            workflowId: null,
          },
          { remediation: { workspaceDir: ws } },
          SYSTEM_REMEDIATION_TASK_CREATE,
        ),
      /cannot attach repositories/,
    );

    assert.throws(
      () =>
        tasks.create(
          {
            repoRoot: ws,
            extraRepoRoots: [join(home, "attached-repo")],
            title: "Extra repo",
            intent: "Extra repo",
            kind: "chat",
            backlog: false,
            workflowId: null,
          },
          { remediation: { workspaceDir: ws } },
          SYSTEM_REMEDIATION_TASK_CREATE,
        ),
      /cannot attach repositories/,
    );
  });

  test("createRemediationChat resolves default chat harness and falls back to first available harness when default is unavailable", () => {
    openDb();
    setFlag(GEMINI_INTEGRATION_FLAG_ID, true);
    setHarnessesConfig({ kindDefaults: { chat: { agent: "gemini" } } });

    const registry = new Registry();
    const tasks = new TaskManager(registry);
    // Stub dispatcher so createRemediationChat does not spawn a real agent process.
    (tasks as unknown as { dispatcher: { dispatch: () => Promise<void> } }).dispatcher = {
      dispatch: async () => {},
    };

    const ws1 = join(home, "remediation", "ws-gemini");
    const taskWhenEnabled = tasks.createRemediationChat({
      title: "Fix alert 1",
      intent: "Diagnose",
      workspaceDir: ws1,
    });
    assert.equal(taskWhenEnabled.agent, "gemini");
    assert.equal(taskWhenEnabled.kind, "chat");
    assert.equal(taskWhenEnabled.workspaceKind, "remediation-workspace");
    assert.equal(taskWhenEnabled.model, null);
    assert.equal(taskWhenEnabled.effort, null);
    assert.equal(taskWhenEnabled.workflowId, null);
    assert.equal(taskHasRepository(taskWhenEnabled), false);

    // Disable gemini flag -> configured default becomes unavailable, must fall back to first available harness.
    setFlag(GEMINI_INTEGRATION_FLAG_ID, false);
    const ws2 = join(home, "remediation", "ws-fallback");
    const taskFallback = tasks.createRemediationChat({
      title: "Fix alert 2",
      intent: "Diagnose",
      workspaceDir: ws2,
    });
    assert.equal(taskFallback.agent, "claude");
    assert.equal(taskFallback.workspaceKind, "remediation-workspace");
    assert.equal(taskFallback.model, null);
    assert.equal(taskFallback.effort, null);
    assert.equal(taskFallback.workflowId, null);

    // Restore default config.
    setHarnessesConfig({ kindDefaults: { chat: { agent: "claude" } } });
    setFlag(GEMINI_INTEGRATION_FLAG_ID, true);
  });

  test("startFix creates 0o700 workspace, builds safe server brief, deduplicates launches, tracks sessionId, and reverts on task termination", async () => {
    openDb().exec("DELETE FROM system_notifications");
    setFlag(SYSTEM_NOTIFICATIONS_FLAG_ID, true);

    const registry = new Registry();
    const tasks = new TaskManager(registry);
    const createdCalls: Array<{ title: string; intent: string; workspaceDir: string }> = [];
    (tasks as unknown as { dispatcher: { dispatch: () => Promise<void> } }).dispatcher = {
      dispatch: async () => {},
    };

    const originalCreate = tasks.createRemediationChat.bind(tasks);
    tasks.createRemediationChat = (input) => {
      createdCalls.push(input);
      return originalCreate(input);
    };

    const remediationRoot = join(home, "remediation-run");
    const service = new SystemNotificationService({
      registry,
      tasks,
      remediationWorkspacesDir: remediationRoot,
      stateDir: process.env.MISSION_HOME!,
    });
    const events: ServerEvent[] = [];
    const unsub = registry.subscribe((e) => events.push(e));

    try {
      service.registerSource({
        id: "backup-test",
        label: "Backup test",
        buildFixBrief: (record) => `Check backup directory ${(record.context as { dir?: string })?.dir ?? "unknown"}.`,
      });

      const alert = service.raise({
        source: "backup-test",
        key: "scheduled",
        fingerprint: "ENOSPC",
        title: "Scheduled backup failed",
        summary: "Volume has insufficient free space.",
        details: "ENOSPC: no space left on device",
        context: { dir: "/tmp/backups" },
      });

      // Concurrent startFix calls deduplicate to one task creation.
      const [first, second] = await Promise.all([
        service.startFix(alert.id),
        service.startFix(alert.id),
      ]);
      assert.equal(first.ok, true);
      assert.equal(second.ok, true);
      assert.equal(createdCalls.length, 1);
      if (!first.ok || !second.ok) throw new Error("expected ok outcomes");
      assert.equal(first.existing, false);
      assert.equal(second.existing, true);
      assert.equal(first.task.id, second.task.id);
      assert.equal(first.task.workspaceKind, "remediation-workspace");
      assert.equal(taskHasRepository(first.task), false);

      // Workspace directory exists under remediationRoot with 0o700 mode.
      const wsDir = first.task.repoRoot;
      assert.equal(existsSync(wsDir), true);
      assert.ok(wsDir.startsWith(remediationRoot));
      assert.equal(statSync(wsDir).mode & 0o777, 0o700);

      // Server-authored brief carries incident details, source guidance, and safety posture.
      const brief = createdCalls[0]!.intent;
      assert.match(brief, /Scheduled backup failed/);
      assert.match(brief, /Check backup directory \/tmp\/backups/);
      assert.match(brief, /read-only checks/i);
      assert.match(brief, /explicit confirmation before deleting files/i);

      // Subsequent call while active returns existing task without spawning another.
      const third = await service.startFix(alert.id);
      assert.equal(third.ok, true);
      if (third.ok) {
        assert.equal(third.existing, true);
        assert.equal(third.task.id, first.task.id);
      }
      assert.equal(createdCalls.length, 1);

      // When task binds a sessionId, service emits system_notification_upsert with remediationSessionId.
      const boundTask: Task = { ...first.task, status: "running", sessionId: "sdk:remediation-1" };
      registry.upsertTask(boundTask);
      const afterBind = service.listOpen().find((n) => n.id === alert.id);
      assert.equal(afterBind?.remediationTaskId, first.task.id);
      assert.equal(afterBind?.remediationSessionId, "sdk:remediation-1");
      assert.ok(
        events.some(
          (e) =>
            e.type === "system_notification_upsert" &&
            e.notification.id === alert.id &&
            e.notification.remediationSessionId === "sdk:remediation-1",
        ),
      );

      // When task finishes without resolving the alert, link clears and reverts to Fix with agent.
      const doneTask: Task = { ...boundTask, status: "done", completedAt: Date.now() };
      registry.upsertTask(doneTask);
      const afterDone = service.listOpen().find((n) => n.id === alert.id);
      assert.equal(afterDone?.remediationTaskId, null);
      assert.equal(afterDone?.remediationSessionId, null);
      assert.equal(service.getStored(alert.id)?.remediationTaskId, null);

      // Unregistered source still launches using a safe generic server-authored brief.
      const unreg = service.raise({
        source: "orphan-source",
        key: "k1",
        sourceLabel: "Orphan source",
        fingerprint: "ERR",
        title: "Orphan alert",
        summary: "Source is no longer registered.",
      });
      const unregFix = await service.startFix(unreg.id);
      assert.equal(unregFix.ok, true);
      if (!unregFix.ok) throw new Error("expected ok outcome for unregistered source");
      assert.equal(createdCalls.length, 2);
      assert.match(createdCalls[1]!.intent, /Generic Diagnostic Guidance/);
      assert.match(createdCalls[1]!.intent, /Orphan alert/);

      // Deleting the linked task (task_remove) clears remediation_task_id and republishes the open alert.
      const eventsBeforeRemove = events.length;
      registry.removeTask(unregFix.task.id);
      const afterRemove = service.listOpen().find((n) => n.id === unreg.id);
      assert.equal(afterRemove?.remediationTaskId, null);
      assert.equal(afterRemove?.remediationSessionId, null);
      assert.equal(service.getStored(unreg.id)?.remediationTaskId, null);
      assert.ok(
        events
          .slice(eventsBeforeRemove)
          .some(
            (e) =>
              e.type === "system_notification_upsert" &&
              e.notification.id === unreg.id &&
              e.notification.remediationTaskId === null,
          ),
      );
    } finally {
      unsub();
      service.stop();
    }
  });

  test("startFix returns 404 for unknown/resolved alerts, 400 when canFix is false, and 503 without writing remediation_task_id when launch throws", async () => {
    openDb().exec("DELETE FROM system_notifications");
    setFlag(SYSTEM_NOTIFICATIONS_FLAG_ID, true);

    const registry = new Registry();
    const tasks = new TaskManager(registry);
    tasks.createRemediationChat = () => {
      throw new Error("harness launch failed");
    };

    const service = new SystemNotificationService({
      registry,
      tasks,
      remediationWorkspacesDir: join(home, "remediation-errors"),
      stateDir: process.env.MISSION_HOME!,
    });

    try {
      // Unknown alert id -> 404.
      const unknown = await service.startFix("missing:alert");
      assert.equal(unknown.ok, false);
      if (!unknown.ok) assert.equal(unknown.status, 404);

      // Resolved alert -> 404.
      const resolvedAlert = service.raise({
        source: "fix-err",
        key: "resolved",
        fingerprint: "ERR",
        title: "Resolved alert",
        summary: "Already cleared.",
      });
      service.resolve("fix-err", "resolved");
      const resolvedFix = await service.startFix(resolvedAlert.id);
      assert.equal(resolvedFix.ok, false);
      if (!resolvedFix.ok) assert.equal(resolvedFix.status, 404);

      // Alert with canFix: false -> 400.
      const noFixAlert = service.raise({
        source: "fix-err",
        key: "no-fix",
        fingerprint: "ERR",
        title: "Manual only alert",
        summary: "Cannot launch agent.",
        canFix: false,
      });
      const noFix = await service.startFix(noFixAlert.id);
      assert.equal(noFix.ok, false);
      if (!noFix.ok) assert.equal(noFix.status, 400);

      // Task creation throws -> 503 and remediation_task_id stays null.
      const throwingAlert = service.raise({
        source: "fix-err",
        key: "throws",
        fingerprint: "ERR",
        title: "Launch error alert",
        summary: "Dispatcher throws.",
      });
      const failedFix = await service.startFix(throwingAlert.id);
      assert.equal(failedFix.ok, false);
      if (!failedFix.ok) {
        assert.equal(failedFix.status, 503);
        assert.equal(failedFix.error, "Could not start troubleshooting session");
      }
      assert.equal(service.getStored(throwingAlert.id)?.remediationTaskId, null);
    } finally {
      service.stop();
    }
  });

  test("startFix recovers an existing active unlinked remediation task for the same alert without spawning a duplicate", async () => {
    openDb().exec("DELETE FROM system_notifications");
    setFlag(SYSTEM_NOTIFICATIONS_FLAG_ID, true);

    const registry = new Registry();
    const tasks = new TaskManager(registry);
    let createCalls = 0;
    tasks.createRemediationChat = () => {
      createCalls++;
      throw new Error("should not create a duplicate task");
    };

    const remediationRoot = join(home, "remediation-recover");
    const service = new SystemNotificationService({
      registry,
      tasks,
      remediationWorkspacesDir: remediationRoot,
      stateDir: process.env.MISSION_HOME!,
    });

    try {
      const { ensureRemediationWorkspace } = await import(
        "../src/server/system-notifications/remediation.ts"
      );
      const alert = service.raise({
        source: "recover-src",
        key: "k1",
        fingerprint: "ERR",
        title: "Recoverable link alert",
        summary: "Task exists without stored link.",
      });
      const wsDir = ensureRemediationWorkspace(alert.id, remediationRoot);
      const existingTask = sampleTask({
        id: "preexisting-remediation-task",
        kind: "chat",
        workspaceKind: "remediation-workspace",
        repoRoot: wsDir,
        status: "running",
        sessionId: "sdk:recovered-1",
      });
      registry.upsertTask(existingTask);
      assert.equal(service.getStored(alert.id)?.remediationTaskId, null);

      const recovered = await service.startFix(alert.id);
      assert.equal(createCalls, 0);
      assert.equal(recovered.ok, true);
      if (recovered.ok) {
        assert.equal(recovered.existing, true);
        assert.equal(recovered.task.id, existingTask.id);
        assert.equal(recovered.sessionId, "sdk:recovered-1");
      }
      assert.equal(service.getStored(alert.id)?.remediationTaskId, existingTask.id);
    } finally {
      service.stop();
    }
  });
});
