import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { tempDir } from "./temp-root.mjs";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { MISSION_TEST_MCP_DEPS } from "./helpers/mission-mcp-deps.ts";
import { WORKTREES_DIR } from "../src/server/config.ts";
import { openDb, closeDb, getTask, upsertTask } from "../src/server/db.ts";
import { Registry } from "../src/server/registry.ts";
import { TaskManager } from "../src/server/tasks.ts";
import { teardownWorktree } from "../src/server/dispatcher.ts";
import { resetToOrigin } from "../src/server/actions.ts";
import { resetSession } from "../src/server/reset.ts";
import { HibernationManager } from "../src/server/hibernation/manager.ts";
import { checkoutIdentity } from "../src/server/hibernation/checkout.ts";
import {
  acquireResetCheckoutReservation,
  hibernatedTaskOwningAny,
  hibernatedTaskOwningPath,
  hibernatedTaskOwningSlot,
  taskOwnedCheckoutPaths,
} from "../src/server/hibernation/worktree-guard.ts";
import {
  WorktreeManager,
  maintenanceCandidates,
} from "../src/server/worktrees/manager.ts";
import { WorktreeOperationsService } from "../src/server/worktrees/operations.ts";
import { WorktreeLeftovers } from "../src/server/worktrees/leftovers.ts";
import { WorktreeInboxCleanup } from "../src/server/worktrees/inbox-cleanup.ts";
import { forceBlocker, type ForceOwners } from "../src/server/worktrees/force-removal.ts";
import { OrdinaryCleanup } from "../src/server/worktrees/ordinary-cleanup.ts";
import { cleanupReservedCheckout } from "../src/server/worktrees/task-checkout-cleanup.ts";
import { checkoutOffer, checkoutRevision } from "../src/server/worktrees/cleanup-cases.ts";
import {
  LegacyTreehouseAdapter,
  LegacyTreehouseService,
  LEGACY_TASK_HOLDER,
} from "../src/server/worktrees/legacy-treehouse.ts";
import { disposableWorktreeCensus } from "../src/server/worktrees/disposable-census.ts";
import {
  SweepStateSchema,
  taskCleanupIssueId,
  type RecoveryIssue,
  type SweepState,
  type WorktreeCleanupAttentionState,
  type WorktreeCleanupIssue,
} from "../src/shared/worktree-automatic-cleanup.ts";
import { classifyOwnedCheckouts, SweepTallies, WorktreeSweep } from "../src/server/worktrees/automatic-cleanup.ts";
import { taskResourceGeneration } from "../src/server/task-resource-generation.ts";
import { WorktreeHolding } from "../src/server/worktrees/holding.ts";
import { NO_PULL_REQUEST } from "../src/server/worktrees/cleanup-attention.ts";
import { taskOwnerKey } from "../src/server/worktrees/owners.ts";
import {
  endManagedEpisodeInTransaction,
  episodeHistory,
  managedDeparture,
  ownedCheckoutCurrent,
  reservedCheckoutCurrent,
  taskCheckoutGeneration,
} from "../src/server/managed-episodes.ts";
import { inTransaction } from "../src/server/db.ts";
import { HARNESSES } from "../src/server/harness/index.ts";
import { SdkSupervisor } from "../src/server/sdk/supervisor.ts";
import { upsertSdkSession } from "../src/server/sdk/store.ts";
import type { SdkEvent, SdkTurn } from "../src/server/harness/types.ts";
import type { Session, Task } from "../src/shared/types.ts";
import { worktreeStatus, stopsRunningTask, heldByHibernatedTask } from "../src/web/lib/worktree-view.ts";
import { isIssueSelectable } from "../src/web/lib/cleanup-groups.ts";
import { ManagedEpisodeHistory } from "../src/web/components/ManagedEpisodeHistory.tsx";
import { WorktreeCleanupInboxCard } from "../src/web/components/WorktreeCleanupInboxCard.tsx";
import { WorktreeSettingsPanel } from "../src/web/components/WorktreeSettingsPanel.tsx";
import { WorktreeTable } from "../src/web/components/worktrees/WorktreeTable.tsx";
import {
  heldSlotFixture,
  inventoryFixture,
  repositoryFixture,
  worktreesStateFixture,
} from "./helpers/worktree-inventory.ts";

const root = tempDir("hibernated-worktree-protection-");

function initRepo(dir: string, name: string): { repo: string; sha: string } {
  const origin = join(dir, `${name}-origin.git`);
  const repo = join(dir, name);
  mkdirSync(origin, { recursive: true });
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
  writeFileSync(join(repo, "README.md"), "hello\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-m", "init"]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", origin]);
  execFileSync("git", ["-C", repo, "push", "-u", "origin", "main"]);
  const sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  return { repo, sha };
}

function mkTask(overrides: Partial<Task> & { id: string; repoRoot: string; worktreePath: string | null }): Task {
  const now = Date.now();
  return {
    title: "Hibernated task",
    intent: "Work in progress",
    kind: "ship",
    status: "hibernated",
    priority: null,
    agent: "claude",
    model: null,
    effort: null,
    advisorModel: null,
    personaId: null,
    callSign: null,
    grillFirst: false,
    branch: "harness/hib-1",
    provider: "mission",
    worktreeLeaseId: null,
    baseSha: null,
    extraRepos: [],
    homeName: null,
    homeBackend: null,
    terminalResourceId: null,
    terminalLaunch: null,
    sessionId: null,
    workflowId: null,
    pipelineRun: null,
    pipelineCommissionId: null,
    workStreamId: null,
    workUnitId: null,
    labels: [],
    dependencies: [],
    enabled: true,
    backlogRank: null,
    source: null,
    sourceParent: null,
    scheduleId: null,
    scheduleOccurrenceId: null,
    scheduledFor: null,
    outcome: null,
    outcomeUrl: null,
    error: null,
    launchFailure: null,
    launchReportFor: null,
    claimWarnings: [],
    automaticCleanup: null,
    hibernation: {
      sessionId: `sdk:${overrides.id}`,
      runtime: "sdk",
      agentSessionId: `conv-${overrides.id}`,
      noteKey: `conv-${overrides.id}`,
      permissionMode: null,
      checkout: overrides.worktreePath ? checkoutIdentity(overrides.worktreePath) : null,
      hibernatedAt: now,
      blocker: null,
      failure: null,
    },
    createdAt: now,
    dispatchedAt: now,
    completedAt: null,
    updatedAt: now,
    ...overrides,
  };
}

function mkOps(worktrees: WorktreeManager, registry: Registry, tasks: TaskManager): WorktreeOperationsService {
  return new WorktreeOperationsService(worktrees, {
    tasks: {
      get: (id) => {
        const t = registry.getTask(id) ?? getTask(id);
        if (!t) return null;
        return {
          id: t.id,
          title: t.title,
          resources: [
            ...(t.worktreePath
              ? [{ position: 0, repoRoot: t.repoRoot, path: t.worktreePath, provider: t.provider, leaseId: t.worktreeLeaseId, branch: t.branch }]
              : []),
            ...t.extraRepos.flatMap((r, i) =>
              r.worktreePath
                ? [{ position: i + 1, repoRoot: r.repoRoot, path: r.worktreePath, provider: r.provider, leaseId: r.worktreeLeaseId, branch: r.branch }]
                : [],
            ),
          ],
        };
      },
      reclaim: (id) => tasks.reclaim(id),
    },
    checks: {} as never,
    checkRecovery: {} as never,
    notifyChanged: () => {},
    occupancy: async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])),
  });
}

after(() => {
  closeDb();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  const db = openDb();
  db.exec(
    "DELETE FROM managed_episode_checkouts; DELETE FROM managed_episodes; " +
      "DELETE FROM task_work_episode_bindings; DELETE FROM session_work_episodes; " +
      "DELETE FROM worktree_slots; DELETE FROM worktree_pools; " +
      "DELETE FROM task_repos; DELETE FROM sdk_sessions; DELETE FROM tasks;",
  );
});

test("WorktreeOperationsService hides cleanup actions, blocks single/bulk/pool destroy and return, and guards the preview-then-hibernate race for primary and attached worktrees", async () => {
  const dir = tempDir("hib-ops-");
  const { repo, sha } = initRepo(dir, "primary");
  const { repo: repo2, sha: sha2 } = initRepo(dir, "attached");
  const registry = new Registry();
  const worktrees = new WorktreeManager(openDb(), {
    poolsDirectory: join(dir, "pools"),
    occupancy: async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])),
  });
  const tasks = new TaskManager(registry, undefined, undefined, undefined, undefined, {}, worktrees);
  const ops = mkOps(worktrees, registry, tasks);

  const taskId = "task-hib-multi";
  const acq1 = await worktrees.acquire({
    repositoryPath: repo,
    baseSha: sha,
    owner: { kind: "task", key: taskOwnerKey(taskId, 0) },
  });
  const acq2 = await worktrees.acquire({
    repositoryPath: repo2,
    baseSha: sha2,
    owner: { kind: "task", key: taskOwnerKey(taskId, 1) },
  });
  assert.equal(acq1.outcome, "acquired");
  assert.equal(acq2.outcome, "acquired");
  const wip1 = join(acq1.lease.path, "wip-primary.txt");
  const wip2 = join(acq2.lease.path, "wip-attached.txt");
  writeFileSync(wip1, "primary uncommitted\n");
  writeFileSync(wip2, "attached uncommitted\n");

  const task = mkTask({
    id: taskId,
    title: "Multi-repo hibernated task",
    repoRoot: repo,
    worktreePath: acq1.lease.path,
    provider: "mission",
    worktreeLeaseId: acq1.lease.leaseId,
    baseSha: sha,
    extraRepos: [{
      repoRoot: repo2,
      worktreePath: acq2.lease.path,
      branch: "harness/hib-1",
      provider: "mission",
      worktreeLeaseId: acq2.lease.leaseId,
      baseSha: sha2,
      prUrl: null,
      prState: null,
      mergedAt: null,
    }],
  });
  upsertTask(task);
  registry.upsertTask(task);

  // Inventory marks both primary and attached slots as hibernated with zero cleanup actions
  const inv = await ops.inventory();
  const slotViews = inv.repositories.flatMap((r) => r.slots);
  assert.equal(slotViews.length, 2);
  for (const view of slotViews) {
    assert.deepEqual(view.actions, [], "hibernated slot offers no cleanup actions");
    assert.equal(view.owner?.hibernated, true);
    assert.equal(view.owner?.cleanupDueAt, undefined);
    assert.equal(heldByHibernatedTask(view), true);
    assert.equal(stopsRunningTask(view), false);
    assert.equal(worktreeStatus(view).label, "Hibernated");
  }

  // Single slot return, single slot destroy, bulk slots destroy, and full pool destroy all blocked
  for (const request of [
    { action: "return" as const, slotId: acq1.lease.slotId },
    { action: "return" as const, slotId: acq2.lease.slotId },
    { action: "destroy" as const, target: { kind: "slot" as const, slotId: acq1.lease.slotId } },
    { action: "destroy" as const, target: { kind: "slot" as const, slotId: acq2.lease.slotId } },
    { action: "destroy" as const, target: { kind: "slots" as const, slotIds: [acq1.lease.slotId, acq2.lease.slotId] } },
    { action: "destroy" as const, target: { kind: "pool" as const, poolId: acq1.lease.poolId } },
    { action: "destroy" as const, target: { kind: "pool" as const, poolId: acq2.lease.poolId } },
  ]) {
    const preview = await ops.preview(request);
    assert.equal(preview.allowed, false, `preview must refuse ${request.action}`);
    assert.ok(preview.blockers.some((b) => /hibernated/i.test(b)));
  }

  // Inbox slot reset/destroy helper refuses too
  const inboxRes = await ops.resetOrDestroySlotForInbox(acq1.lease.slotId);
  assert.equal(inboxRes.ok, false);
  if (!inboxRes.ok) assert.equal(inboxRes.code, "active-task");

  // Preview-while-running then hibernate BEFORE execute() -> refused at execution time
  const raceId = "task-hib-race";
  const raceAcq = await worktrees.acquire({
    repositoryPath: repo,
    baseSha: sha,
    owner: { kind: "task", key: taskOwnerKey(raceId, 0) },
  });
  assert.equal(raceAcq.outcome, "acquired");
  const raceWip = join(raceAcq.lease.path, "race-wip.txt");
  writeFileSync(raceWip, "must survive race\n");
  const runningTask = mkTask({
    id: raceId,
    title: "Raced task",
    status: "running",
    hibernation: null,
    sessionId: "sdk:race",
    repoRoot: repo,
    worktreePath: raceAcq.lease.path,
    provider: "mission",
    worktreeLeaseId: raceAcq.lease.leaseId,
    baseSha: sha,
  });
  upsertTask(runningTask);
  registry.upsertTask(runningTask);

  const racePreview = await ops.preview({
    action: "destroy",
    target: { kind: "slot", slotId: raceAcq.lease.slotId },
  });
  assert.equal(racePreview.allowed, true);

  // Task hibernates after preview was issued
  const hibernatedRace: Task = {
    ...runningTask,
    status: "hibernated",
    sessionId: null,
    hibernation: {
      sessionId: "sdk:race",
      runtime: "sdk",
      agentSessionId: "conv-race",
      noteKey: "conv-race",
      permissionMode: null,
      checkout: checkoutIdentity(raceAcq.lease.path),
      hibernatedAt: Date.now(),
      blocker: null,
      failure: null,
    },
  };
  upsertTask(hibernatedRace);
  registry.upsertTask(hibernatedRace);

  await assert.rejects(
    () => ops.execute(racePreview.token, racePreview.requiredAcknowledgements),
    /hibernated|changed/i,
  );
  assert.equal(existsSync(raceAcq.lease.path), true);
  assert.equal(readFileSync(raceWip, "utf8"), "must survive race\n");

  // Original multi-repo task worktrees and WIP remain untouched
  assert.equal(readFileSync(wip1, "utf8"), "primary uncommitted\n");
  assert.equal(readFileSync(wip2, "utf8"), "attached uncommitted\n");
});

test("reclaim, teardownWorktree, WorktreeManager low-level APIs, and resetSession protect hibernated worktrees, while Resume still succeeds", async () => {
  const dir = tempDir("hib-lowlevel-");
  const { repo, sha } = initRepo(dir, "primary");
  const { repo: repo2, sha: sha2 } = initRepo(dir, "attached");
  const registry = new Registry();
  const worktrees = new WorktreeManager(openDb(), {
    poolsDirectory: join(dir, "pools"),
    occupancy: async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])),
  });
  const tasks = new TaskManager(registry, undefined, undefined, undefined, undefined, {}, worktrees);

  // 1. Native pool hibernated task (primary + attached)
  const taskId = "task-hib-resume";
  const acq1 = await worktrees.acquire({
    repositoryPath: repo,
    baseSha: sha,
    owner: { kind: "task", key: taskOwnerKey(taskId, 0) },
  });
  const acq2 = await worktrees.acquire({
    repositoryPath: repo2,
    baseSha: sha2,
    owner: { kind: "task", key: taskOwnerKey(taskId, 1) },
  });
  assert.equal(acq1.outcome, "acquired");
  assert.equal(acq2.outcome, "acquired");
  const wip1 = join(acq1.lease.path, "keep-me.txt");
  const wip2 = join(acq2.lease.path, "keep-attached.txt");
  writeFileSync(wip1, "uncommitted primary\n");
  writeFileSync(wip2, "uncommitted attached\n");

  const sessionId = "sdk:hib-resume";
  const convId = "conv-hib-resume";
  const task = mkTask({
    id: taskId,
    title: "Resumable hibernated task",
    repoRoot: repo,
    worktreePath: acq1.lease.path,
    provider: "mission",
    worktreeLeaseId: acq1.lease.leaseId,
    baseSha: sha,
    extraRepos: [{
      repoRoot: repo2,
      worktreePath: acq2.lease.path,
      branch: "harness/hib-resume",
      provider: "mission",
      worktreeLeaseId: acq2.lease.leaseId,
      baseSha: sha2,
      prUrl: null,
      prState: null,
      mergedAt: null,
    }],
    hibernation: {
      sessionId,
      runtime: "sdk",
      agentSessionId: convId,
      noteKey: convId,
      permissionMode: null,
      checkout: checkoutIdentity(acq1.lease.path),
      hibernatedAt: Date.now(),
      blocker: null,
      failure: null,
    },
  });
  upsertTask(task);
  registry.upsertTask(task);

  // TaskManager.reclaim refuses
  const reclaimed = await tasks.reclaim(task.id);
  assert.equal(reclaimed.ok, false);
  assert.match(reclaimed.error ?? "", /hibernated/i);

  // Direct teardownWorktree refuses (default and with wrong allowHibernatedTaskId)
  await assert.rejects(() => teardownWorktree(task, undefined, "foreground", worktrees), /hibernated/i);
  await assert.rejects(
    () => teardownWorktree(task, undefined, "foreground", worktrees, undefined, { allowHibernatedTaskId: "other-task" }),
    /hibernated/i,
  );

  // WorktreeManager.release refuses (default and ownerAuthorized)
  const rel1 = await worktrees.release(acq1.lease);
  assert.equal(rel1.outcome, "refused");
  assert.match(rel1.reason, /hibernated/i);
  const rel2 = await worktrees.release(acq2.lease, { ownerAuthorized: true });
  assert.equal(rel2.outcome, "refused");
  assert.match(rel2.reason, /hibernated/i);

  // WorktreeManager.removeSlot refuses
  const rm1 = await worktrees.removeSlot({ slotId: acq1.lease.slotId, allowDirty: true, allowUnmerged: true, allowStaleLease: true });
  assert.equal(rm1.outcome, "refused");
  assert.match(rm1.reason, /hibernated/i);

  // Maintenance candidates on leased slots exclude them; test 6 isolates the `available` hibernatedOwner branch directly.
  assert.ok(hibernatedTaskOwningSlot(worktrees.store.slot(acq1.lease.slotId)!)?.taskId === taskId);

  // Quarantined hibernated slot cannot be recovered to available
  const qSlot = worktrees.store.slot(acq2.lease.slotId)!;
  worktrees.store.quarantine(qSlot.id, "observation", "test quarantine", null, Date.now(), qSlot.version);
  const recovery = await worktrees.previewQuarantineRecovery(qSlot.id);
  assert.ok(recovery);
  assert.ok(recovery.checks.some((c) => c.label === "No hibernated task" && c.status === "failed"));

  // resetSession refuses resetting a session standing in the hibernated task's checkout
  const fakeSession = {
    id: "term:lingering",
    name: "lingering",
    agent: "claude",
    runtime: "terminal",
    cwd: acq1.lease.path,
    gitRoot: acq1.lease.path,
    workspaceRoot: acq1.lease.path,
    agentSessionId: "other-conv",
    state: "idle",
    pid: 999999,
    startedAt: Date.now(),
    task: null,
  } as unknown as Session;
  let resetCalled = false;
  const resetResult = await resetSession(registry, fakeSession, true, async () => {
    resetCalled = true;
    return { ok: true, error: null, root: acq1.lease.path, cleared: true, detached: true };
  });
  assert.equal(resetResult.ok, false);
  assert.equal(resetCalled, false);
  assert.match(resetResult.error ?? "", /hibernated/i);

  // Disposable Git worktree hibernated task also protected from reclaim & teardownWorktree
  const gitWt = join(dir, "wt-git");
  execFileSync("git", ["-C", repo, "worktree", "add", "-b", "harness/hib-git", gitWt, sha]);
  const gitWip = join(gitWt, "git-wip.txt");
  writeFileSync(gitWip, "disposable wip\n");
  const gitTask = mkTask({
    id: "task-hib-git",
    title: "Disposable git hibernated task",
    repoRoot: repo,
    worktreePath: gitWt,
    branch: "harness/hib-git",
    provider: "git",
    worktreeLeaseId: null,
    baseSha: sha,
  });
  upsertTask(gitTask);
  registry.upsertTask(gitTask);
  assert.equal((await tasks.reclaim(gitTask.id)).ok, false);
  await assert.rejects(() => teardownWorktree(gitTask, undefined, "foreground", worktrees), /hibernated/i);
  assert.equal(readFileSync(gitWip, "utf8"), "disposable wip\n");

  // Uncommitted files in primary + attached worktrees are still intact
  assert.equal(readFileSync(wip1, "utf8"), "uncommitted primary\n");
  assert.equal(readFileSync(wip2, "utf8"), "uncommitted attached\n");

  // Verify Resume still works end-to-end with the preserved worktree!
  const realClaudeSdk = HARNESSES.claude.sdk;
  try {
    upsertSdkSession({
      id: sessionId,
      agent: "claude",
      agentSessionId: convId,
      cwd: acq1.lease.path,
      taskId,
      model: null,
      effort: null,
      permissionMode: null,
      status: "hibernated",
      turnInProgress: false,
    });

    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    HARNESSES.claude.sdk = {
      ...realClaudeSdk!,
      async launch() {
        const events: SdkEvent[] = [
          { kind: "bound", agentSessionId: convId, transcriptPath: null, modelId: null, pid: null },
        ];
        let waiting: ((r: IteratorResult<SdkEvent>) => void) | null = null;
        return {
          acceptedPromptFingerprint: null,
          events: {
            async *[Symbol.asyncIterator]() {
              for (;;) {
                const next = events.shift();
                if (next) {
                  yield next;
                  if (next.kind === "exited") return;
                  continue;
                }
                const m = await new Promise<IteratorResult<SdkEvent>>((r) => (waiting = r));
                if (m.done) return;
                yield m.value;
                if (m.value.kind === "exited") return;
              }
            },
          },
          async send(_turn: SdkTurn) { return "started" as const; },
          async sendIfIdle(_turn: SdkTurn) { return "started" as const; },
          async interrupt() {},
          async answer() {},
          setPermissionMode: null,
          setEffort: null,
          setModel: null,
          clearContext: null,
          async stop() {
            const w = waiting;
            waiting = null;
            if (w) w({ value: { kind: "exited", reason: "stopped", resumable: true }, done: false });
          },
        } as never;
      },
    };
    const hibernation = new HibernationManager(registry, supervisor, { confirmMs: 2_000 });
    const resumed = await hibernation.resume(taskId);
    assert.equal(resumed.ok, true, resumed.ok ? "" : resumed.error);
    assert.equal(getTask(taskId)?.status, "running");
    assert.equal(readFileSync(wip1, "utf8"), "uncommitted primary\n");
    assert.equal(readFileSync(wip2, "utf8"), "uncommitted attached\n");
    await supervisor.stop(sessionId).catch(() => {});
  } finally {
    HARNESSES.claude.sdk = realClaudeSdk;
  }
});

test("automatic cleanup sweep, leftovers, census, and managed episodes never target or expose hibernated tasks", async () => {
  const dir = tempDir("hib-sweep-");
  const { repo, sha } = initRepo(dir, "primary");
  const worktrees = new WorktreeManager(openDb(), {
    poolsDirectory: join(dir, "pools"),
    occupancy: async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])),
  });

  const taskId = "task-hib-sweep";
  const acq = await worktrees.acquire({
    repositoryPath: repo,
    baseSha: sha,
    owner: { kind: "task", key: taskOwnerKey(taskId, 0) },
  });
  assert.equal(acq.outcome, "acquired");
  const task = mkTask({
    id: taskId,
    title: "Hibernated sweep task",
    repoRoot: repo,
    worktreePath: acq.lease.path,
    provider: "mission",
    worktreeLeaseId: acq.lease.leaseId,
    baseSha: sha,
  });
  upsertTask(task);

  // 1. classifyOwnedCheckouts: neither departed nor Inbox draft (even when quarantined)
  const drafts: unknown[] = [];
  const res1 = classifyOwnedCheckouts({
    now: Date.now(),
    tasks: [task],
    retention: [],
    slots: worktrees.store.slots(),
    liveSessions: [],
    reclaimed: [],
    reportOnlyEligible: "eligible",
    sizes: new Map(),
    pools: worktrees.store.pools(),
  }, new SweepTallies(), "on", { drafts: drafts as never[], pr: () => NO_PULL_REQUEST });
  assert.deepEqual(res1.departed, []);
  assert.deepEqual(drafts, []);

  const qSweepSlot = worktrees.store.slot(acq.lease.slotId)!;
  worktrees.store.quarantine(qSweepSlot.id, "transition", "test quarantine", null, Date.now(), qSweepSlot.version);
  const qDrafts: unknown[] = [];
  classifyOwnedCheckouts({
    now: Date.now(),
    tasks: [task],
    retention: [],
    slots: worktrees.store.slots(),
    liveSessions: [],
    reclaimed: [],
    reportOnlyEligible: "eligible",
    sizes: new Map(),
    pools: worktrees.store.pools(),
  }, new SweepTallies(), "on", { drafts: qDrafts as never[], pr: () => NO_PULL_REQUEST });
  assert.deepEqual(qDrafts, [], "quarantined hibernated slot must not enter Attention Inbox");

  // 2. WorktreeLeftovers & census protect hibernation.checkout.path even when worktreePath is null
  const taskWorktreesRoot = join(dir, "worktrees");
  const assignedCheckout = join(taskWorktreesRoot, "assigned-checkout");
  mkdirSync(assignedCheckout, { recursive: true });
  writeFileSync(join(assignedCheckout, "notes.txt"), "assigned wip\n");
  const assignedTask = mkTask({
    id: "task-hib-assigned",
    title: "Assigned hibernated task",
    repoRoot: repo,
    worktreePath: null,
    provider: null,
    worktreeLeaseId: null,
    hibernation: {
      sessionId: "sdk:assigned",
      runtime: "sdk",
      agentSessionId: "conv-assigned",
      noteKey: "conv-assigned",
      permissionMode: null,
      checkout: checkoutIdentity(assignedCheckout),
      hibernatedAt: Date.now() - 30 * 60_000,
      blocker: null,
      failure: null,
    },
  });
  upsertTask(assignedTask);
  assert.ok(taskOwnedCheckoutPaths(assignedTask).some((p) => p.endsWith("assigned-checkout")));
  assert.equal(hibernatedTaskOwningAny({ paths: [assignedCheckout] })?.taskId, assignedTask.id);

  const leftovers = new WorktreeLeftovers({
    roots: { task: taskWorktreesRoot, check: join(dir, "check-worktrees") },
    tasks: () => [task, assignedTask],
    checkOwned: () => new Set(),
    managedOwned: () => new Set(),
    pools: () => [],
    slots: () => [],
    occupancy: async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])),
    archives: null,
    diskBytes: async () => 0,
    unresolvedCleanup: () => false,
    unfinishedArchive: () => false,
    now: () => Date.now() + 20 * 60_000,
  });
  const leftoverInv = await leftovers.inventory();
  assert.equal(leftoverInv.entries.some((e) => e.id === "task/assigned-checkout"), false);
  const directRes = await leftovers.removeDirectLeftover("task", "assigned-checkout");
  assert.equal(directRes.ok, false);
  assert.equal(existsSync(join(assignedCheckout, "notes.txt")), true);

  // Even if tasks() callback is stale, durable SQLite guard still blocks direct removal
  const staleLeftovers = new WorktreeLeftovers({
    roots: { task: taskWorktreesRoot, check: join(dir, "check-worktrees") },
    tasks: () => [],
    checkOwned: () => new Set(),
    managedOwned: () => new Set(),
    pools: () => [],
    slots: () => [],
    occupancy: async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])),
    archives: null,
    diskBytes: async () => 0,
    unresolvedCleanup: () => false,
    unfinishedArchive: () => false,
    now: () => Date.now() + 20 * 60_000,
  });
  assert.equal((await staleLeftovers.removeDirectLeftover("task", "assigned-checkout")).ok, false);
  assert.equal(existsSync(join(assignedCheckout, "notes.txt")), true);

  // disposableWorktreeCensus identifies a hibernation.checkout.path-only checkout under WORKTREES_DIR as task-owned
  const censusDir = join(WORKTREES_DIR, "assigned-census-hib");
  mkdirSync(censusDir, { recursive: true });
  try {
    const censusTask = mkTask({
      id: "task-hib-census",
      title: "Census hibernated task",
      repoRoot: repo,
      worktreePath: null,
      provider: null,
      worktreeLeaseId: null,
      hibernation: {
        sessionId: "sdk:census",
        runtime: "sdk",
        agentSessionId: "conv-census",
        noteKey: "conv-census",
        permissionMode: null,
        checkout: checkoutIdentity(censusDir),
        hibernatedAt: Date.now(),
        blocker: null,
        failure: null,
      },
    });
    const withTask = await disposableWorktreeCensus([censusTask]);
    const ownedEntry = withTask.entries.find((e) => e.root === "task" && e.name === "assigned-census-hib");
    assert.ok(ownedEntry, "census must observe the checkout under WORKTREES_DIR");
    assert.equal(ownedEntry.taskId, censusTask.id, "census must attribute hibernation.checkout.path to its hibernated task");
    const withoutTask = await disposableWorktreeCensus([]);
    const unownedEntry = withoutTask.entries.find((e) => e.root === "task" && e.name === "assigned-census-hib");
    assert.equal(unownedEntry?.taskId, null, "without the hibernated task the same folder would appear unowned");
  } finally {
    rmSync(censusDir, { recursive: true, force: true });
  }

  // 3. Managed episodes: hibernate departure never becomes recoverable, never shows in episodeHistory, and end/return guards refuse
  const epId = "ep-hib-1";
  const epSession = "sdk:ep-hib-1";
  const db = openDb();
  const now = Date.now();
  db.prepare(
    `INSERT INTO session_work_episodes(session_id, episode_id, agent_session_id, awaiting_agent_rebind, started_at, updated_at)
     VALUES (?, ?, 'conv-ep', 0, ?, ?)`,
  ).run(epSession, epId, now, now);
  db.prepare(
    `INSERT INTO task_work_episode_bindings(task_id, episode_id, session_id, agent_session_id, bound_at, updated_at)
     VALUES (?, ?, ?, 'conv-ep', ?, ?)`,
  ).run(taskId, epId, epSession, now, now);
  db.prepare(
    `INSERT INTO managed_episodes(id, session_id, task_id, source, name, grants, attachments, provenance, refusal, state)
     VALUES (?, ?, ?, ?, 'ep-hib', '[]', '[]', 'task', NULL, 'live')`,
  ).run(epId, epSession, taskId, JSON.stringify({
    id: epSession, agent: "claude", agentSessionId: "conv-ep", cwd: acq.lease.path, runtime: "sdk",
  }));
  db.prepare(
    `INSERT INTO managed_episode_checkouts(episode_id, repo_root, path, generation)
     VALUES (?, ?, ?, 'gen-1')`,
  ).run(epId, repo, acq.lease.path);

  managedDeparture(epSession);
  const epState = db.prepare("SELECT state FROM managed_episodes WHERE id = ?").get(epId) as { state: string };
  assert.equal(epState.state, "live", "hibernated departure must not mark episode recoverable");
  assert.equal(episodeHistory().some((e) => e.taskId === taskId), false);

  // Even if an episode row was already recoverable, episodeHistory excludes it and end/return guards refuse
  db.prepare("UPDATE managed_episodes SET state = 'recoverable' WHERE id = ?").run(epId);
  assert.equal(episodeHistory().some((e) => e.taskId === taskId), false);
  assert.throws(
    () => inTransaction(() => endManagedEpisodeInTransaction(epId)),
    /hibernated/i,
  );

  // Discriminating test for ownedCheckoutCurrent & reservedCheckoutCurrent hibernation guards:
  // 1. Valid bound non-hibernated task + episode passes BOTH checks (control).
  // 2. Adding a separate hibernated task owning an overlapping checkout path makes BOTH fail.
  const boundTaskId = "task-bound-ep-control";
  const boundSessionId = "sdk:ep-bound-control";
  const boundEpId = "ep-bound-control";
  const boundAcq = await worktrees.acquire({
    repositoryPath: repo,
    baseSha: sha,
    owner: { kind: "task", key: taskOwnerKey(boundTaskId, 0) },
  });
  assert.equal(boundAcq.outcome, "acquired");
  const boundTask = mkTask({
    id: boundTaskId,
    title: "Bound episode control task",
    status: "running",
    sessionId: boundSessionId,
    hibernation: null,
    repoRoot: repo,
    worktreePath: boundAcq.lease.path,
    provider: "mission",
    worktreeLeaseId: boundAcq.lease.leaseId,
    baseSha: sha,
  });
  upsertTask(boundTask);
  const boundGen = taskCheckoutGeneration(boundTask, repo, boundAcq.lease.path)!;
  assert.ok(boundGen, "control task must compute a checkout generation");
  db.prepare(
    `INSERT INTO session_work_episodes(session_id, episode_id, agent_session_id, awaiting_agent_rebind, started_at, updated_at)
     VALUES (?, ?, 'conv-bound', 0, ?, ?)`,
  ).run(boundSessionId, boundEpId, now, now);
  db.prepare(
    `INSERT INTO task_work_episode_bindings(task_id, episode_id, session_id, agent_session_id, bound_at, updated_at)
     VALUES (?, ?, ?, 'conv-bound', ?, ?)`,
  ).run(boundTaskId, boundEpId, boundSessionId, now, now);
  db.prepare(
    `INSERT INTO managed_episodes(id, session_id, task_id, source, name, grants, attachments, provenance, refusal, state)
     VALUES (?, ?, ?, ?, 'ep-bound', '[]', '[]', 'task', NULL, 'live')`,
  ).run(boundEpId, boundSessionId, boundTaskId, JSON.stringify({
    id: boundSessionId, agent: "claude", agentSessionId: "conv-bound", cwd: boundAcq.lease.path, runtime: "sdk",
  }));
  db.prepare(
    `INSERT INTO managed_episode_checkouts(episode_id, repo_root, path, generation)
     VALUES (?, ?, ?, ?)`,
  ).run(boundEpId, repo, boundAcq.lease.path, boundGen);

  assert.equal(ownedCheckoutCurrent(boundEpId, repo, boundAcq.lease.path, boundGen), true, "non-hibernated bound control must pass ownedCheckoutCurrent");
  assert.equal(reservedCheckoutCurrent(boundEpId, repo, boundAcq.lease.path, boundGen), true, "non-hibernated bound control must pass reservedCheckoutCurrent");

  const overlapHibTask = mkTask({
    id: "task-hib-overlap-ep",
    title: "Overlapping hibernated task",
    repoRoot: repo,
    worktreePath: null,
    provider: null,
    worktreeLeaseId: null,
    hibernation: {
      sessionId: "sdk:overlap-ep",
      runtime: "sdk",
      agentSessionId: "conv-overlap-ep",
      noteKey: "conv-overlap-ep",
      permissionMode: null,
      checkout: checkoutIdentity(boundAcq.lease.path),
      hibernatedAt: now,
      blocker: null,
      failure: null,
    },
  });
  upsertTask(overlapHibTask);
  assert.equal(ownedCheckoutCurrent(boundEpId, repo, boundAcq.lease.path, boundGen), false, "hibernation guard must reject ownedCheckoutCurrent when overlapping hibernated task exists");
  assert.equal(reservedCheckoutCurrent(boundEpId, repo, boundAcq.lease.path, boundGen), false, "hibernation guard must reject reservedCheckoutCurrent when overlapping hibernated task exists");

  upsertTask({ ...overlapHibTask, status: "done", hibernation: null });
  assert.equal(ownedCheckoutCurrent(boundEpId, repo, boundAcq.lease.path, boundGen), true, "removing hibernated overlap restores ownedCheckoutCurrent");
  assert.equal(reservedCheckoutCurrent(boundEpId, repo, boundAcq.lease.path, boundGen), true, "removing hibernated overlap restores reservedCheckoutCurrent");
});

test("deliberate operator cancel and delete of a hibernated task still tear down primary and attached worktrees", async () => {
  const dir = tempDir("hib-deliberate-");
  const { repo, sha } = initRepo(dir, "primary");
  const { repo: repo2, sha: sha2 } = initRepo(dir, "attached");
  const registry = new Registry();
  const worktrees = new WorktreeManager(openDb(), {
    poolsDirectory: join(dir, "pools"),
    occupancy: async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])),
  });
  const tasks = new TaskManager(registry, undefined, undefined, undefined, undefined, {}, worktrees);

  // 1. Deliberate cancel of a hibernated task with primary + attached native pool slots
  const cancelId = "task-hib-cancel";
  const c1 = await worktrees.acquire({
    repositoryPath: repo,
    baseSha: sha,
    owner: { kind: "task", key: taskOwnerKey(cancelId, 0) },
  });
  const c2 = await worktrees.acquire({
    repositoryPath: repo2,
    baseSha: sha2,
    owner: { kind: "task", key: taskOwnerKey(cancelId, 1) },
  });
  assert.equal(c1.outcome, "acquired");
  assert.equal(c2.outcome, "acquired");
  writeFileSync(join(c1.lease.path, "cancel-wip.txt"), "discard on cancel\n");
  writeFileSync(join(c2.lease.path, "cancel-wip2.txt"), "discard attached on cancel\n");

  const cancelTask = mkTask({
    id: cancelId,
    title: "Deliberately cancelled hibernated task",
    repoRoot: repo,
    worktreePath: c1.lease.path,
    provider: "mission",
    worktreeLeaseId: c1.lease.leaseId,
    baseSha: sha,
    extraRepos: [{
      repoRoot: repo2,
      worktreePath: c2.lease.path,
      branch: "harness/hib-cancel",
      provider: "mission",
      worktreeLeaseId: c2.lease.leaseId,
      baseSha: sha2,
      prUrl: null,
      prState: null,
      mergedAt: null,
    }],
  });
  upsertTask(cancelTask);
  registry.upsertTask(cancelTask);

  const cancelRes = await tasks.cancel(cancelId);
  assert.equal(cancelRes.ok, false, "generic cancel must direct operator to close from the hibernated card");
  assert.match(cancelRes.error ?? "", /hibernated card/i);
  assert.equal(getTask(cancelId)?.status, "hibernated");
  assert.equal(worktrees.store.slot(c1.lease.slotId)?.state, "leased");
  assert.equal(worktrees.store.slot(c2.lease.slotId)?.state, "leased");

  // Closing from the hibernated card marks the task cancelled while keeping both checkouts in place
  const hibernation = new HibernationManager(registry, null);
  const closedRes = await hibernation.close(
    cancelId,
    { status: "cancelled", hibernatedAt: cancelTask.hibernation!.hibernatedAt },
    tasks,
  );
  assert.equal(closedRes.ok, true, closedRes.ok ? "" : closedRes.error);
  const afterClose = getTask(cancelId);
  assert.equal(afterClose?.status, "cancelled");
  assert.equal(afterClose?.worktreePath, c1.lease.path);
  assert.equal(afterClose?.extraRepos[0]?.worktreePath, c2.lease.path);
  assert.equal(worktrees.store.slot(c1.lease.slotId)?.state, "leased");
  assert.equal(worktrees.store.slot(c2.lease.slotId)?.state, "leased");

  // Deliberate delete (remove) of a hibernated task with primary + attached native pool slots tears down both
  const delPoolId = "task-hib-delete-pool";
  const dp1 = await worktrees.acquire({
    repositoryPath: repo,
    baseSha: sha,
    owner: { kind: "task", key: taskOwnerKey(delPoolId, 0) },
  });
  const dp2 = await worktrees.acquire({
    repositoryPath: repo2,
    baseSha: sha2,
    owner: { kind: "task", key: taskOwnerKey(delPoolId, 1) },
  });
  assert.equal(dp1.outcome, "acquired");
  assert.equal(dp2.outcome, "acquired");
  writeFileSync(join(dp1.lease.path, "del-pool-wip.txt"), "discard on delete\n");
  writeFileSync(join(dp2.lease.path, "del-pool-wip2.txt"), "discard attached on delete\n");
  const delPoolTask = mkTask({
    id: delPoolId,
    title: "Deliberately deleted hibernated pool task",
    repoRoot: repo,
    worktreePath: dp1.lease.path,
    provider: "mission",
    worktreeLeaseId: dp1.lease.leaseId,
    baseSha: sha,
    extraRepos: [{
      repoRoot: repo2,
      worktreePath: dp2.lease.path,
      branch: "harness/hib-del-pool",
      provider: "mission",
      worktreeLeaseId: dp2.lease.leaseId,
      baseSha: sha2,
      prUrl: null,
      prState: null,
      mergedAt: null,
    }],
  });
  upsertTask(delPoolTask);
  registry.upsertTask(delPoolTask);
  const delPoolRes = await tasks.remove(delPoolId);
  assert.equal(delPoolRes.ok, true, delPoolRes.error);
  assert.equal(getTask(delPoolId), undefined);
  assert.equal(worktrees.store.slot(dp1.lease.slotId)?.state, "available");
  assert.equal(worktrees.store.slot(dp2.lease.slotId)?.state, "available");

  // 2. Deliberate delete (remove) of a hibernated task with primary + attached disposable git worktrees
  const delId = "task-hib-delete";
  const wt1 = join(dir, "del-primary");
  const wt2 = join(dir, "del-attached");
  execFileSync("git", ["-C", repo, "worktree", "add", "-b", "harness/hib-del", wt1, sha]);
  execFileSync("git", ["-C", repo2, "worktree", "add", "-b", "harness/hib-del", wt2, sha2]);
  const delTask = mkTask({
    id: delId,
    title: "Deliberately deleted hibernated task",
    repoRoot: repo,
    worktreePath: wt1,
    branch: "harness/hib-del",
    provider: "git",
    worktreeLeaseId: null,
    baseSha: sha,
    extraRepos: [{
      repoRoot: repo2,
      worktreePath: wt2,
      branch: "harness/hib-del",
      provider: "git",
      worktreeLeaseId: null,
      baseSha: sha2,
      prUrl: null,
      prState: null,
      mergedAt: null,
    }],
  });
  upsertTask(delTask);
  registry.upsertTask(delTask);

  const delRes = await tasks.remove(delId);
  assert.equal(delRes.ok, true, delRes.error);
  assert.equal(getTask(delId), undefined);
  assert.equal(existsSync(wt1), false);
  assert.equal(existsSync(wt2), false);
});

test("UI components hide hibernated tasks from Session history, Inbox cleanup, and Worktrees cleanup controls while showing non-hibernated controls", () => {
  const hibernatedTask = mkTask({
    id: "task-ui-hib",
    title: "Hibernated UI task",
    repoRoot: "/tmp/repo",
    worktreePath: "/tmp/repo-wt",
  });
  const runningControlTask = mkTask({
    id: "task-ui-run",
    title: "Running control task",
    status: "running",
    hibernation: null,
    sessionId: "sdk:task-ui-run",
    repoRoot: "/tmp/repo",
    worktreePath: "/tmp/repo-wt-run",
  });
  const doneControlTask = mkTask({
    id: "task-ui-done",
    title: "Completed control task",
    status: "done",
    hibernation: null,
    completedAt: Date.now(),
    repoRoot: "/tmp/repo",
    worktreePath: "/tmp/repo-wt-done",
  });

  const hibEpisode = {
    id: "ep-1",
    sessionId: "sdk:task-ui-hib",
    taskId: hibernatedTask.id,
    name: "hib-session",
    refusal: null,
    state: "recoverable" as const,
    disposition: null,
    deliveryOutcome: null,
    observedPrState: null,
    holdReason: null,
    receiptPending: false,
    checkouts: ["/tmp/repo-wt"],
    recovery: [],
  };
  const runningEpisode = {
    ...hibEpisode,
    id: "ep-2",
    sessionId: "sdk:task-ui-run",
    taskId: runningControlTask.id,
    name: "run-session",
    checkouts: ["/tmp/repo-wt-run"],
  };

  // ManagedEpisodeHistory renders nothing for a hibernated-only episode list, and shows the
  // non-hibernated control episode (with Complete) while still hiding the hibernated one
  const hibOnlyHistoryHtml = renderToStaticMarkup(
    React.createElement(ManagedEpisodeHistory, {
      tasks: [hibernatedTask],
      readError: null,
      refresh: () => {},
      episodesNeedingAttention: [hibEpisode],
    }),
  );
  assert.equal(hibOnlyHistoryHtml, "");

  const mixedHistoryHtml = renderToStaticMarkup(
    React.createElement(ManagedEpisodeHistory, {
      tasks: [hibernatedTask, runningControlTask],
      readError: null,
      refresh: () => {},
      episodesNeedingAttention: [hibEpisode, runningEpisode],
    }),
  );
  assert.equal(mixedHistoryHtml.includes("Running control task"), true, "non-hibernated control episode must render");
  assert.equal(mixedHistoryHtml.includes("Complete"), true, "non-hibernated control episode must show Complete");
  assert.equal(mixedHistoryHtml.includes("Hibernated UI task"), false, "hibernated episode must be hidden");

  // WorktreeCleanupInboxCard and isIssueSelectable exclude hibernated issues while rendering
  // and selecting a non-hibernated completed control issue
  const hibIssue = {
    id: "task:task-ui-hib",
    targetKind: "task-checkout" as const,
    sweepClass: "task-checkout" as const,
    label: "Hibernated UI task",
    repoName: "repo",
    repoRoot: "/tmp/repo",
    branch: "harness/hib-1",
    path: "/tmp/repo-wt",
    slotOrdinal: 1,
    checkoutCount: 1,
    diskBytes: 1024,
    reason: "unpushed commits",
    cleanable: true,
    defaultSelected: false,
    risks: [],
    blockingFiles: [],
    blockingFilesTotal: 0,
    unpushedCommits: [],
    unpushedCommitsTotal: 0,
    detectedAt: Date.now(),
    ownership: {
      kind: "task" as const,
      taskId: hibernatedTask.id,
      taskTitle: hibernatedTask.title,
      taskStatus: "hibernated" as const,
      completed: false,
      active: false,
      terminal: false,
      sessionId: null,
      prUrl: null,
      prNumber: null,
      prState: null,
    },
  };
  const doneIssue = {
    ...hibIssue,
    id: "task:task-ui-done",
    label: "Completed control task",
    path: "/tmp/repo-wt-done",
    slotOrdinal: 2,
    defaultSelected: true,
    ownership: {
      ...hibIssue.ownership,
      taskId: doneControlTask.id,
      taskTitle: doneControlTask.title,
      taskStatus: "done" as const,
      completed: true,
      terminal: true,
    },
  };
  assert.equal(isIssueSelectable(hibIssue), false);
  assert.equal(isIssueSelectable(doneIssue), true);
  const inboxHtml = renderToStaticMarkup(
    React.createElement(WorktreeCleanupInboxCard, {
      state: {
        revision: 1,
        resurfaceRevision: 1,
        lastSweepAt: Date.now(),
        issues: [hibIssue, doneIssue],
        qaHistory: [],
        pendingQuestion: null,
        savedSelectedIds: null,
        visibleCases: 2,
      },
    }),
  );
  assert.equal(inboxHtml.includes("Completed control task"), true, "non-hibernated completed control issue must render");
  assert.equal(inboxHtml.includes("Hibernated UI task"), false, "hibernated issue must be hidden from Inbox card");
  assert.equal(inboxHtml.includes("Showing 1 of 2"), false, "hidden hibernated issue must not inflate visibleCases count");

  // With inspect/recovery Delete all: hidden hibernated issue must not be counted in "Skips N"
  const recoveryDoneIssue: WorktreeCleanupIssue = {
    ...doneIssue,
    recovery: {
      caseId: doneIssue.id,
      generation: "gen-ui-done",
      occurrence: "d".repeat(64),
      sourceId: doneIssue.id,
      presence: "registered",
      blocker: "local-work",
      actionability: "inspect",
      previewKnown: true,
      physical: "phys-ui-done",
      resource: "task",
      repository: "/tmp/repo",
      checkout: { provider: "git", revision: "e".repeat(64) },
    },
  };
  const recoveryInboxHtml = renderToStaticMarkup(
    React.createElement(WorktreeCleanupInboxCard, {
      state: {
        revision: 2,
        resurfaceRevision: 1,
        capability: "inspect",
        lastSweepAt: Date.now(),
        issues: [hibIssue, recoveryDoneIssue],
        qaHistory: [],
        pendingQuestion: null,
        savedSelectedIds: null,
        visibleCases: 2,
      },
    }),
  );
  assert.equal(recoveryInboxHtml.includes("Delete all (1)"), true, "deletable control issue must render Delete all (1)");
  assert.equal(recoveryInboxHtml.includes("Skips 1"), false, "hidden hibernated issue must not be counted in Delete all skips");

  // WorktreeTable (Split View): hides bulk checkbox & cleanup actions on hibernated slot while
  // keeping them on a non-hibernated control slot
  const hibSlot = heldSlotFixture(1, "Hibernated slot task", {
    owner: { kind: "task", key: "task-ui-hib:0", label: "Hibernated slot task", hibernated: true },
    actions: [],
  });
  const runningSlot = heldSlotFixture(2, "Running slot task", {
    owner: { kind: "task", key: "task-ui-run:0", label: "Running slot task" },
    actions: ["return", "destroy"],
  });
  const tableHtml = renderToStaticMarkup(
    React.createElement(WorktreeTable, {
      name: "demo-repo",
      slots: [hibSlot, runningSlot],
      left: new Map(),
      actions: {
        selected: new Set<string>(),
        pendingBySlot: new Map(),
        select: () => {},
        clearSelection: () => {},
        request: () => {},
      } as never,
    }),
  );
  assert.equal(tableHtml.includes("Hibernated task. Kept until resumed, cancelled, or deleted"), true);
  assert.equal(tableHtml.includes('aria-label="Select worktree 1"'), false, "hibernated row must not render a bulk checkbox");
  assert.equal(tableHtml.includes('aria-label="Select worktree 2"'), true, "non-hibernated control row must render a bulk checkbox");
  assert.equal(tableHtml.includes("Stop task and free"), true, "non-hibernated control row must render Stop task and free");

  // WorktreeSettingsPanel (Classic Panel): omits pool-wide "Destroy fixed pool set", bulk checkbox,
  // Return, and Destroy when a hibernated slot is present, and renders them for a non-hibernated control pool
  const hibRepo = repositoryFixture("hib-repo", [hibSlot], 16, { status: "attention" });
  const hibPanelHtml = renderToStaticMarkup(
    React.createElement(WorktreeSettingsPanel, {
      state: worktreesStateFixture(inventoryFixture([hibRepo])),
    }),
  );
  assert.equal(hibPanelHtml.includes("Hibernated task. Kept until resumed, cancelled, or deleted."), true);
  assert.equal(hibPanelHtml.includes("Destroy fixed pool set"), false, "pool with hibernated slot must omit Destroy fixed pool set");
  assert.equal(hibPanelHtml.includes('aria-label="Select slot 1 for bulk destroy"'), false);
  assert.equal(hibPanelHtml.includes(">Return</button>"), false);
  assert.equal(hibPanelHtml.includes(">Destroy</button>"), false);

  const controlRepo = repositoryFixture("control-repo", [runningSlot], 16, { status: "attention" });
  const controlPanelHtml = renderToStaticMarkup(
    React.createElement(WorktreeSettingsPanel, {
      state: worktreesStateFixture(inventoryFixture([controlRepo])),
    }),
  );
  assert.equal(controlPanelHtml.includes("Destroy fixed pool set"), true, "non-hibernated control pool must render Destroy fixed pool set");
  assert.equal(controlPanelHtml.includes('aria-label="Select slot 2 for bulk destroy"'), true);
  assert.equal(controlPanelHtml.includes(">Return</button>"), true);
  assert.equal(controlPanelHtml.includes(">Destroy</button>"), true);
});

test("hibernatedTaskOwningPath matches exact, child, and parent paths without false-matching sibling prefixes", () => {
  const dir = tempDir("hib-path-overlap-");
  const held = join(dir, "wt1");
  const nested = join(held, "nested", "subdir");
  const siblingNumeric = join(dir, "wt10");
  const siblingSuffix = join(dir, "wt1-copy");
  mkdirSync(nested, { recursive: true });
  mkdirSync(siblingNumeric, { recursive: true });
  mkdirSync(siblingSuffix, { recursive: true });

  const hibTask = mkTask({
    id: "task-hib-overlap",
    title: "Overlap boundary task",
    repoRoot: dir,
    worktreePath: held,
    provider: "git",
  });
  upsertTask(hibTask);

  assert.equal(hibernatedTaskOwningPath(held)?.taskId, hibTask.id, "exact path must match");
  assert.equal(hibernatedTaskOwningPath(nested)?.taskId, hibTask.id, "nested child path inside held worktree must match");
  assert.equal(hibernatedTaskOwningPath(dir)?.taskId, hibTask.id, "parent directory containing held worktree must match");
  assert.equal(hibernatedTaskOwningPath(siblingNumeric), null, "sibling wt10 sharing prefix with wt1 must NOT match");
  assert.equal(hibernatedTaskOwningPath(siblingSuffix), null, "sibling wt1-copy sharing prefix with wt1 must NOT match");
});

test("WorktreeManager.acquire never reassigns an available slot whose path belongs to a hibernated task", async () => {
  const dir = tempDir("hib-reassign-");
  const { repo, sha } = initRepo(dir, "primary");
  const worktrees = new WorktreeManager(openDb(), {
    poolsDirectory: join(dir, "pools"),
    occupancy: async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])),
  });

  // Acquire and release slot 1 cleanly so it becomes `available`
  const acq1 = await worktrees.acquire({
    repositoryPath: repo,
    baseSha: sha,
    owner: { kind: "task", key: taskOwnerKey("task-prior", 0) },
  });
  assert.equal(acq1.outcome, "acquired");
  const rel = await worktrees.release(acq1.lease, { ownerAuthorized: true });
  assert.equal(rel.outcome, "released");
  assert.equal(worktrees.store.slot(acq1.lease.slotId)?.state, "available");

  // Now a hibernated task records that exact checkout path in hibernation.checkout.path
  const hibTask = mkTask({
    id: "task-hib-holder",
    title: "Hibernated holder",
    repoRoot: repo,
    worktreePath: null,
    provider: null,
    worktreeLeaseId: null,
    hibernation: {
      sessionId: "sdk:hib-holder",
      runtime: "sdk",
      agentSessionId: "conv-hib-holder",
      noteKey: "conv-hib-holder",
      permissionMode: null,
      checkout: checkoutIdentity(acq1.lease.path),
      hibernatedAt: Date.now(),
      blocker: null,
      failure: null,
    },
  });
  upsertTask(hibTask);

  // Acquiring for another task must NOT reuse slot 1; it must allocate a separate slot
  const acq2 = await worktrees.acquire({
    repositoryPath: repo,
    baseSha: sha,
    owner: { kind: "task", key: taskOwnerKey("task-other", 0) },
  });
  assert.equal(acq2.outcome, "acquired");
  assert.notEqual(acq2.lease.slotId, acq1.lease.slotId, "hibernated checkout slot must never be reassigned");
  assert.notEqual(acq2.lease.path, acq1.lease.path);

  // Isolate the maintenanceCandidates `entry.hibernatedOwner` branch on an `available`, clean, merged, unleased slot
  const candidatesWhileHibernated = maintenanceCandidates(await worktrees.status());
  const slot1WhileHibernated = candidatesWhileHibernated.find((c) => c.slotId === acq1.lease.slotId);
  assert.ok(slot1WhileHibernated, "available slot 1 must appear in maintenanceCandidates");
  assert.equal(slot1WhileHibernated.safe, false, "available slot owned by a hibernated task must not be safe for prune or Storage idle trim");
  assert.match(slot1WhileHibernated.reason ?? "", /hibernated/i);

  // Negative control: once the task is no longer hibernated, the exact same available slot becomes safe
  upsertTask({ ...hibTask, status: "done", hibernation: null, completedAt: Date.now() });
  const candidatesAfterNonHibernated = maintenanceCandidates(await worktrees.status());
  const slot1AfterNonHibernated = candidatesAfterNonHibernated.find((c) => c.slotId === acq1.lease.slotId);
  assert.ok(slot1AfterNonHibernated);
  assert.equal(slot1AfterNonHibernated.safe, true, "same available slot must become safe once its task is no longer hibernated");
  assert.equal(slot1AfterNonHibernated.reason, null);
});

test("WorktreeSweep retention-draft inspection excludes hibernated tasks while keeping non-hibernated control tasks", async () => {
  const dir = tempDir("hib-sweep-retention-");
  const { repo, sha } = initRepo(dir, "primary");
  const hibWt = join(dir, "wt-hib-ret");
  const runWt = join(dir, "wt-run-ret");
  execFileSync("git", ["-C", repo, "worktree", "add", "-b", "harness/hib-ret", hibWt, sha]);
  execFileSync("git", ["-C", repo, "worktree", "add", "-b", "harness/run-ret", runWt, sha]);

  const hibTask = mkTask({
    id: "task-hib-retention-draft",
    title: "Hibernated task with stale retention row",
    status: "hibernated",
    repoRoot: repo,
    worktreePath: hibWt,
    branch: "harness/hib-ret",
    provider: "git",
    worktreeLeaseId: null,
    baseSha: sha,
  });
  const runningControl = mkTask({
    id: "task-run-retention-draft",
    title: "Running control task with retention row",
    status: "running",
    hibernation: null,
    sessionId: "sdk:run-ret",
    repoRoot: repo,
    worktreePath: runWt,
    branch: "harness/run-ret",
    provider: "git",
    worktreeLeaseId: null,
    baseSha: sha,
  });
  upsertTask(hibTask);
  upsertTask(runningControl);

  const now = Date.now();
  let sweepState: SweepState = SweepStateSchema.parse({});
  let savedProjection: Parameters<NonNullable<ConstructorParameters<typeof WorktreeSweep>[0]["saveProjection"]>>[0] | null = null;
  const sweep = new WorktreeSweep({
    enabled: () => true,
    recovery: () => true,
    config: () => ({ mode: "on", holdDays: 7, pauseRetention: null }),
    now: () => now,
    facts: () => ({
      tasks: [hibTask, runningControl],
      retention: [
        {
          taskId: hibTask.id,
          generation: taskResourceGeneration(hibTask),
          fingerprint: "fp-hib",
          lastChangedAt: now - 60_000,
          unownedSince: now - 60_000,
          observedAt: now,
          cleanupDueAt: now - 1000,
          cleanupState: "blocked",
          claimToken: null,
          claimedAt: null,
          lastAttemptAt: now - 1000,
          retryAt: null,
          lastError: "unpushed commits",
          updatedAt: now,
        },
        {
          taskId: runningControl.id,
          generation: taskResourceGeneration(runningControl),
          fingerprint: "fp-run",
          lastChangedAt: now - 60_000,
          unownedSince: now - 60_000,
          observedAt: now,
          cleanupDueAt: now - 1000,
          cleanupState: "blocked",
          claimToken: null,
          claimedAt: null,
          lastAttemptAt: now - 1000,
          retryAt: null,
          lastError: "unpushed commits",
          updatedAt: now,
        },
      ],
      slots: [],
      pools: [],
      liveSessions: [],
      reportOnlyEligible: "eligible",
    }),
    checkRoot: join(dir, "check-worktrees"),
    leftovers: async () => null,
    runLeftover: async () => ({ kind: "acted", targets: [] }),
    runRegistered: async () => ({ kind: "acted", targets: [] }),
    holding: new WorktreeHolding({
      root: join(dir, "holding"),
      now: () => now,
      remove: async () => {},
      measure: async () => 0,
    }),
    measure: async () => 0,
    departedBlocker: () => null,
    settleDeparted: () => null,
    schedule: () => () => {},
    exclusive: (fn) => fn(),
    setAsideRoots: [],
    readState: () => sweepState,
    writeState: (next) => { sweepState = next; },
    readProjection: () => savedProjection,
    saveProjection: (projection) => {
      savedProjection = projection;
      return { projection, migrated: false };
    },
    changed: () => {},
  });

  const attention = await sweep.revalidateAttention();
  const taskIdsInAttention = attention.issues
    .filter((issue) => issue.ownership.kind === "task")
    .map((issue) => issue.ownership.kind === "task" ? issue.ownership.taskId : null);
  assert.equal(
    taskIdsInAttention.includes(hibTask.id),
    false,
    "WorktreeSweep retention-draft loop must exclude hibernated tasks",
  );
  assert.equal(
    taskIdsInAttention.includes(runningControl.id),
    true,
    "non-hibernated control task with matching retention error must still produce an attention draft",
  );
});

test("point-of-removal guards refuse hibernated tasks across Inbox cleanup, forceBlocker, OrdinaryCleanup, cleanupReservedCheckout, LegacyTreehouseService, rebuildLayer, rebuildSlot, and completeManagedEpisode", async () => {
  const dir = tempDir("hib-guards-");
  const { repo, sha } = initRepo(dir, "primary");
  const registry = new Registry();
  const worktrees = new WorktreeManager(openDb(), {
    poolsDirectory: join(dir, "pools"),
    occupancy: async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])),
  });
  const tasks = new TaskManager(registry, undefined, undefined, undefined, undefined, {}, worktrees);
  const ops = mkOps(worktrees, registry, tasks);

  const mkCleanupIssue = (task: Task, path: string, overrides: Partial<WorktreeCleanupIssue> = {}): WorktreeCleanupIssue => ({
    id: taskCleanupIssueId(task.id),
    targetKind: "task-checkout",
    sweepClass: "task-checkout",
    label: task.title,
    repoName: "primary",
    repoRoot: task.repoRoot,
    branch: task.branch,
    path,
    slotOrdinal: 1,
    checkoutCount: 1,
    diskBytes: 1024,
    reason: "unpushed commits",
    cleanable: true,
    defaultSelected: false,
    risks: ["local-changes"],
    blockingFiles: [{ status: "??", path: "wip.txt", bytes: 16 }],
    blockingFilesTotal: 1,
    unpushedCommits: [],
    unpushedCommitsTotal: 0,
    detectedAt: Date.now(),
    ownership: {
      kind: "task",
      taskId: task.id,
      taskTitle: task.title,
      taskStatus: "done",
      completed: true,
      active: false,
      terminal: true,
      sessionId: null,
      prUrl: null,
      prNumber: null,
      prState: null,
    },
    ...overrides,
  });

  // 1. WorktreeInboxCleanup.cleanTaskCheckout refuses a hibernated task even when flagged in the Inbox snapshot
  const inboxWt = join(dir, "wt-inbox-hib");
  execFileSync("git", ["-C", repo, "worktree", "add", "-b", "harness/hib-inbox", inboxWt, sha]);
  const inboxWip = join(inboxWt, "inbox-wip.txt");
  writeFileSync(inboxWip, "keep inbox wip\n");
  const inboxTask = mkTask({
    id: "task-hib-inbox",
    title: "Inbox hibernated task",
    repoRoot: repo,
    worktreePath: inboxWt,
    branch: "harness/hib-inbox",
    provider: "git",
    worktreeLeaseId: null,
    baseSha: sha,
  });
  upsertTask(inboxTask);
  registry.upsertTask(inboxTask);
  const inboxIssue = mkCleanupIssue(inboxTask, inboxWt);
  const attentionState: WorktreeCleanupAttentionState = {
    revision: 1,
    resurfaceRevision: 1,
    lastSweepAt: Date.now(),
    issues: [inboxIssue],
    qaHistory: [],
    pendingQuestion: null,
    savedSelectedIds: null,
    visibleCases: 1,
  };
  let inboxReclaimCalled = false;
  const inboxCleanup = new WorktreeInboxCleanup({
    sweep: {
      attentionState: () => attentionState,
      revalidateAttention: async () => attentionState,
    },
    operations: ops,
    leftovers: null,
    holding: { forcePurge: async () => ({}) as never },
    tasks: {
      reclaim: async () => {
        inboxReclaimCalled = true;
        return { ok: true };
      },
    },
    getTask: (id) => getTask(id),
    deleteTaskRetention: () => {},
    occupancy: async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])),
    emitWorktreesChanged: () => {},
  });
  const inboxOutcome = await inboxCleanup.run([inboxIssue.id]);
  assert.deepEqual(inboxOutcome.cleaned, []);
  assert.equal(inboxOutcome.failed.length, 1);
  assert.equal(inboxOutcome.failed[0]?.code, "active-task");
  assert.match(inboxOutcome.failed[0]?.error ?? "", /hibernated/i);
  assert.equal(inboxReclaimCalled, false);
  assert.equal(readFileSync(inboxWip, "utf8"), "keep inbox wip\n");

  // 2. forceBlocker returns "locked" for a hibernated task even when the cached RecoveryIssue claims terminal "done"
  const fakeOwners: ForceOwners = {
    "task-checkout": {
      supports: () => true,
      pin: () => "locked",
    },
  };
  const forceIssue: RecoveryIssue = {
    ...inboxIssue,
    recovery: {
      caseId: inboxIssue.id,
      generation: "gen-force-1",
      occurrence: "a".repeat(64),
      sourceId: inboxIssue.id,
      presence: "registered",
      blocker: "local-work",
      actionability: "inspect",
      previewKnown: true,
      physical: "phys-1",
      resource: "task",
      repository: repo,
    },
  };
  assert.equal(forceBlocker(forceIssue, fakeOwners), "locked", "forceBlocker must lock a hibernated task");
  // Negative control: once the task is done (not hibernated), forceBlocker allows it
  upsertTask({ ...inboxTask, status: "done", hibernation: null });
  assert.equal(forceBlocker(forceIssue, fakeOwners), null, "forceBlocker must allow a completed non-hibernated task");
  upsertTask(inboxTask);

  // 3. OrdinaryCleanup current() closure skips a save/delete checkout cleanup if the task hibernates after prepare()
  const ordAcq = await worktrees.acquire({
    repositoryPath: repo,
    baseSha: sha,
    owner: { kind: "task", key: taskOwnerKey("task-hib-ord", 0) },
  });
  assert.equal(ordAcq.outcome, "acquired");
  const ordWip = join(ordAcq.lease.path, "ord-wip.txt");
  writeFileSync(ordWip, "keep ordinary wip\n");
  const ordSlot = worktrees.store.slot(ordAcq.lease.slotId)!;
  const ordDoneTask = mkTask({
    id: "task-hib-ord",
    title: "Ordinary cleanup race task",
    status: "done",
    hibernation: null,
    completedAt: Date.now(),
    repoRoot: repo,
    worktreePath: ordAcq.lease.path,
    branch: "harness/hib-ord",
    provider: "mission",
    worktreeLeaseId: ordAcq.lease.leaseId,
    baseSha: sha,
  });
  upsertTask(ordDoneTask);
  const ordOccurrence = "b".repeat(64);
  const ordCaseId = "c".repeat(64);
  const ordGen = "d".repeat(64);
  const ordRequestId = randomUUID();
  const ordOffer = checkoutOffer(ordDoneTask, ordAcq.lease.path, ordSlot, ordOccurrence);
  assert.ok(ordOffer, "completed task checkout must produce a checkout offer");
  const ordIssueBase: RecoveryIssue = {
    ...mkCleanupIssue(ordDoneTask, ordAcq.lease.path, { id: ordCaseId }),
    recovery: {
      caseId: ordCaseId,
      generation: ordGen,
      occurrence: ordOccurrence,
      sourceId: taskCleanupIssueId(ordDoneTask.id),
      presence: "registered",
      blocker: "local-work",
      actionability: "inspect",
      previewKnown: true,
      physical: "phys-ord-1",
      resource: "task",
      repository: repo,
      checkout: {
        provider: "mission",
        revision: "",
        ignoredPaths: [],
      },
    },
  };
  const ordRev = checkoutRevision(ordOffer.revision, ordIssueBase);
  ordIssueBase.recovery.checkout!.revision = ordRev;

  const ordAttention: WorktreeCleanupAttentionState = {
    revision: 1,
    resurfaceRevision: 1,
    lastSweepAt: Date.now(),
    capability: "inspect",
    issues: [ordIssueBase],
    qaHistory: [],
    pendingQuestion: null,
    savedSelectedIds: null,
    visibleCases: 1,
  };
  let ordinaryCheckoutCleanupCalled = false;
  const ordSweep = {
    cleanupEpoch: 1,
    recoveryEnabled: () => true,
    onCleanupInvalidated: () => {},
    revalidateAttention: async () => ordAttention,
    attentionState: () => ordAttention,
    cleanupPage: () => [ordIssueBase],
    cleanupTarget: (id: string) => (id === ordIssueBase.id ? ordIssueBase : null),
    cleanupDismissed: () => false,
    receiptsChanged: () => {},
  };
  const ordOps = {
    exclusive: <T>(work: () => Promise<T>) => work(),
    cleanupPending: () => false,
    cleanupRevision: () => "rev-1",
    cleanupOccupied: async () => false,
    cleanupTaskCheckout: async (_issue: RecoveryIssue, target: Parameters<typeof cleanupReservedCheckout>[0]["target"]) => {
      ordinaryCheckoutCleanupCalled = true;
      return { ...target, outcome: "removed" as const, reason: "permanent" as const };
    },
  };
  const ordinary = new OrdinaryCleanup(ordSweep as never, ordOps as never, () => true);
  const ordReview = await ordinary.prepare({
    requestId: ordRequestId,
    action: "save",
    targets: [{ id: ordIssueBase.id, generation: ordIssueBase.recovery.generation }],
    checkoutRevision: ordRev,
  }, "ctx-1");
  assert.equal(ordReview.targets[0]?.outcome, "ready");
  // Now hibernate the task AFTER prepare() and BEFORE execute()
  const ordHibTask = mkTask({
    ...ordDoneTask,
    status: "hibernated",
    hibernation: {
      sessionId: "sdk:ord",
      runtime: "sdk",
      agentSessionId: "conv-ord",
      noteKey: "conv-ord",
      permissionMode: null,
      checkout: checkoutIdentity(ordAcq.lease.path),
      hibernatedAt: Date.now(),
      blocker: null,
      failure: null,
    },
  });
  upsertTask(ordHibTask);
  const ordReceipt = await ordinary.execute({
    requestId: ordRequestId,
    action: "save",
    token: ordReview.token,
  }, "ctx-1");
  assert.equal(ordReceipt.targets[0]?.outcome, "skipped");
  assert.equal(ordinaryCheckoutCleanupCalled, false, "OrdinaryCleanup must not invoke checkout cleanup once task hibernated");
  assert.equal(readFileSync(ordWip, "utf8"), "keep ordinary wip\n");

  // 4. cleanupReservedCheckout directly refuses when the task is hibernated in SQLite
  const reservedResult = await cleanupReservedCheckout({
    task: ordDoneTask,
    issue: ordIssueBase,
    target: {
      id: ordIssueBase.id,
      generation: ordIssueBase.recovery.generation,
      caseId: ordIssueBase.recovery.caseId,
      path: ordAcq.lease.path,
      repository: repo,
      kind: "task-checkout",
      presence: "registered",
      outcome: "ready",
      reason: "local",
      freedBytes: null,
      updatedAt: Date.now(),
    },
    action: "delete",
    manager: worktrees,
    archives: { hasUnfinishedCapture: () => false, preserveCheckoutFiles: async () => ({ ok: true }) } as never,
    handoff: { current: () => true, releaseInTransaction: () => {} } as never,
    occupied: async () => null,
  });
  assert.equal(reservedResult.outcome, "blocked");
  assert.equal(reservedResult.reason, "changed");
  assert.equal(readFileSync(ordWip, "utf8"), "keep ordinary wip\n");

  // 5. LegacyTreehouseService.previewReturn and executeReturn refuse a hibernated task's legacy lease
  const legacyWt = join(dir, "wt-legacy-hib");
  execFileSync("git", ["-C", repo, "worktree", "add", "-b", "harness/hib-legacy", legacyWt, sha]);
  const legacyWip = join(legacyWt, "legacy-wip.txt");
  writeFileSync(legacyWip, "keep legacy wip\n");
  const legacyTask = mkTask({
    id: "task-hib-legacy",
    title: "Legacy Treehouse hibernated task",
    repoRoot: repo,
    worktreePath: legacyWt,
    branch: "harness/hib-legacy",
    provider: "treehouse",
    worktreeLeaseId: "th-lease-1",
    baseSha: sha,
  });
  upsertTask(legacyTask);
  let conditionalReturnCalled = false;
  const fakeLegacyAdapter = new LegacyTreehouseAdapter({
    present: () => true,
    execute: async (_cmd, args) => {
      if (args[0] === "--version") return { code: 0, stdout: "treehouse v2.1.1\n", stderr: "", outcomeUnknown: false, overflowed: false };
      if (args[0] === "status") {
        return {
          code: 0,
          stdout: JSON.stringify([{
            name: "wt-legacy-hib",
            path: legacyWt,
            status: "leased",
            lease_id: "th-lease-1",
            lease_holder: LEGACY_TASK_HOLDER,
            leased_at: new Date().toISOString(),
            processes: [],
          }]),
          stderr: "",
          outcomeUnknown: false,
          overflowed: false,
        };
      }
      conditionalReturnCalled = true;
      return { code: 0, stdout: "", stderr: "", outcomeUnknown: false, overflowed: false };
    },
  });
  const legacyService = new LegacyTreehouseService(openDb(), {
    adapter: fakeLegacyAdapter,
    occupancy: async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])),
    git: {
      inspect: async (p) => ({
        ok: true,
        value: {
          path: p,
          commonDirectory: join(repo, ".git"),
          head: sha,
          detached: false,
          dirty: false,
          trackedDirty: false,
          dirtyForRemoval: false,
        },
      }),
    },
  });
  const legacyPreview = await legacyService.previewReturn({
    kind: "task",
    id: legacyTask.id,
    position: 0,
    path: legacyWt,
    leaseId: "th-lease-1",
  });
  assert.equal(legacyPreview.allowed, false);
  assert.match(legacyPreview.reason, /hibernated/i);
  const legacyExec = await legacyService.executeReturn({
    kind: "task",
    id: legacyTask.id,
    position: 0,
    path: legacyWt,
    leaseId: "th-lease-1",
  });
  assert.equal(legacyExec.outcome, "blocked");
  assert.match(legacyExec.reason, /hibernated/i);
  assert.equal(conditionalReturnCalled, false, "legacy Treehouse return must not execute for hibernated task");
  assert.equal(readFileSync(legacyWip, "utf8"), "keep legacy wip\n");

  // Race: task is non-hibernated when executeReturn starts, then hibernates inside beforeReturn
  // before conditionalReturn runs `treehouse return --force`. The final gate must block it.
  upsertTask({ ...legacyTask, status: "done", hibernation: null });
  const legacyRaceExec = await legacyService.executeReturn(
    {
      kind: "task",
      id: legacyTask.id,
      position: 0,
      path: legacyWt,
      leaseId: "th-lease-1",
    },
    async () => {
      upsertTask(legacyTask);
      return null;
    },
  );
  assert.equal(legacyRaceExec.outcome, "blocked");
  assert.match(legacyRaceExec.reason, /hibernated/i);
  assert.equal(conditionalReturnCalled, false, "legacy Treehouse return must not execute when task hibernates during final gate");
  assert.equal(readFileSync(legacyWip, "utf8"), "keep legacy wip\n");

  // 6. WorktreeManager.rebuildLayer and rebuildSlot refuse slots owned by a hibernated task
  const layerAcq = await worktrees.acquire({
    repositoryPath: repo,
    baseSha: sha,
    owner: { kind: "task", key: taskOwnerKey("task-prior-layer", 0) },
  });
  assert.equal(layerAcq.outcome, "acquired");
  const layerReleased = await worktrees.release(layerAcq.lease, { ownerAuthorized: true });
  assert.equal(layerReleased.outcome, "released");
  const layerFile = join(layerAcq.lease.path, "cached-layer.txt");
  writeFileSync(layerFile, "keep prepared layer\n");
  openDb().prepare("UPDATE worktree_slots SET prepared_layer = ? WHERE id = ?")
    .run(JSON.stringify(["cached-layer.txt"]), layerAcq.lease.slotId);
  const layerSlot = worktrees.store.slot(layerAcq.lease.slotId)!;
  const layerHibTask = mkTask({
    id: "task-hib-layer",
    title: "Layer hibernated task",
    repoRoot: repo,
    worktreePath: null,
    provider: null,
    worktreeLeaseId: null,
    hibernation: {
      sessionId: "sdk:layer",
      runtime: "sdk",
      agentSessionId: "conv-layer",
      noteKey: "conv-layer",
      permissionMode: null,
      checkout: checkoutIdentity(layerAcq.lease.path),
      hibernatedAt: Date.now(),
      blocker: null,
      failure: null,
    },
  });
  upsertTask(layerHibTask);
  await assert.rejects(() => worktrees.rebuildLayer(layerSlot.id, layerSlot.version), /hibernated/i);
  assert.equal(readFileSync(layerFile, "utf8"), "keep prepared layer\n");

  // rebuildSlot on a quarantined hibernated task slot refuses even if taskOwnerGone is passed
  const rbAcq = await worktrees.acquire({
    repositoryPath: repo,
    baseSha: sha,
    owner: { kind: "task", key: taskOwnerKey("task-hib-rebuild", 0) },
  });
  assert.equal(rbAcq.outcome, "acquired");
  const rbWip = join(rbAcq.lease.path, "rebuild-wip.txt");
  writeFileSync(rbWip, "keep rebuild wip\n");
  const rbTask = mkTask({
    id: "task-hib-rebuild",
    title: "Rebuild hibernated task",
    repoRoot: repo,
    worktreePath: rbAcq.lease.path,
    provider: "mission",
    worktreeLeaseId: rbAcq.lease.leaseId,
    baseSha: sha,
  });
  upsertTask(rbTask);
  const rbSlotBefore = worktrees.store.slot(rbAcq.lease.slotId)!;
  worktrees.store.quarantine(rbSlotBefore.id, "transition", "interrupted reset", null, Date.now(), rbSlotBefore.version);
  const rbSlot = worktrees.store.slot(rbAcq.lease.slotId)!;
  const rbResult = await worktrees.rebuildSlot(rbSlot.id, "test rebuild", rbSlot.version, { taskOwnerGone: true });
  assert.equal(rbResult.outcome, "refused");
  assert.match(rbResult.reason, /hibernated/i);
  assert.equal(readFileSync(rbWip, "utf8"), "keep rebuild wip\n");

  // 7. TaskManager.completeManagedEpisode refuses a hibernated task's managed episode
  const db = openDb();
  const now = Date.now();
  const epId = "ep-hib-complete-1";
  const epSession = "sdk:ep-hib-complete";
  db.prepare(
    `INSERT INTO session_work_episodes(session_id, episode_id, agent_session_id, awaiting_agent_rebind, started_at, updated_at)
     VALUES (?, ?, 'conv-complete', 0, ?, ?)`,
  ).run(epSession, epId, now, now);
  db.prepare(
    `INSERT INTO task_work_episode_bindings(task_id, episode_id, session_id, agent_session_id, bound_at, updated_at)
     VALUES (?, ?, ?, 'conv-complete', ?, ?)`,
  ).run(rbTask.id, epId, epSession, now, now);
  db.prepare(
    `INSERT INTO managed_episodes(id, session_id, task_id, source, name, grants, attachments, provenance, refusal, state)
     VALUES (?, ?, ?, ?, 'ep-complete', '[]', '[]', 'task', NULL, 'recoverable')`,
  ).run(epId, epSession, rbTask.id, JSON.stringify({
    id: epSession, agent: "claude", agentSessionId: "conv-complete", cwd: rbAcq.lease.path, runtime: "sdk",
  }));
  const completeRes = await tasks.completeManagedEpisode(epId, {
    expectedSessionId: epSession,
    expectedTaskId: rbTask.id,
    expectedDisposition: "Ended without shipping",
  });
  assert.equal(completeRes.ok, false);
  if (!completeRes.ok) {
    assert.equal(completeRes.reason, "conflict");
    assert.match(completeRes.error, /hibernated/i);
  }
  assert.equal(getTask(rbTask.id)?.status, "hibernated");
  assert.equal(readFileSync(rbWip, "utf8"), "keep rebuild wip\n");
});

test("negative controls: completed tasks, unowned leftovers, and resumed-then-completed tasks remain cleanable", async () => {
  const dir = tempDir("hib-neg-");
  const { repo, sha } = initRepo(dir, "primary");
  const { repo: repo2, sha: sha2 } = initRepo(dir, "attached");
  const registry = new Registry();
  const worktrees = new WorktreeManager(openDb(), {
    poolsDirectory: join(dir, "pools"),
    occupancy: async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])),
  });
  const tasks = new TaskManager(registry, undefined, undefined, undefined, undefined, {}, worktrees);
  const ops = mkOps(worktrees, registry, tasks);

  // 1. Completed non-hibernated task: inventory offers cleanup, preview allows destroy, reclaim succeeds, and slot can be removed
  const doneId = "task-done-cleanable";
  const d1 = await worktrees.acquire({
    repositoryPath: repo,
    baseSha: sha,
    owner: { kind: "task", key: taskOwnerKey(doneId, 0) },
  });
  assert.equal(d1.outcome, "acquired");
  const doneTask = mkTask({
    id: doneId,
    title: "Completed cleanable task",
    status: "done",
    hibernation: null,
    repoRoot: repo,
    worktreePath: d1.lease.path,
    provider: "mission",
    worktreeLeaseId: d1.lease.leaseId,
    baseSha: sha,
  });
  upsertTask(doneTask);
  registry.upsertTask(doneTask);

  const inv = await ops.inventory();
  const doneSlotView = inv.repositories[0]!.slots.find((s) => s.id === d1.lease.slotId)!;
  assert.ok(doneSlotView.actions.includes("return") && doneSlotView.actions.includes("destroy"));
  assert.equal(doneSlotView.owner?.hibernated, undefined);
  const donePreview = await ops.preview({ action: "destroy", target: { kind: "slot", slotId: d1.lease.slotId } });
  assert.equal(donePreview.allowed, true);
  const doneReclaim = await tasks.reclaim(doneId);
  assert.equal(doneReclaim.ok, true, doneReclaim.error);
  assert.equal(worktrees.store.slot(d1.lease.slotId)?.state, "available");
  const rmDone = await worktrees.removeSlot({ slotId: d1.lease.slotId, allowDirty: false, allowUnmerged: false });
  assert.equal(rmDone.outcome, "removed");

  // 2. Unowned leftover directory remains removable
  const leftoversRoot = join(dir, "leftovers-task");
  const unownedDir = join(leftoversRoot, "orphan-empty");
  mkdirSync(unownedDir, { recursive: true });
  const leftovers = new WorktreeLeftovers({
    roots: { task: leftoversRoot, check: join(dir, "leftovers-check") },
    tasks: () => [],
    checkOwned: () => new Set(),
    managedOwned: () => new Set(),
    pools: () => [],
    slots: () => [],
    occupancy: async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])),
    archives: null,
    diskBytes: async () => 0,
    unresolvedCleanup: () => false,
    unfinishedArchive: () => false,
    now: () => Date.now() + 20 * 60_000,
  });
  const leftoverInv = await leftovers.inventory();
  assert.ok(leftoverInv.entries.some((e) => e.id === "task/orphan-empty" && e.removable));
  const rmLeftover = await leftovers.removeDirectLeftover("task", "orphan-empty");
  assert.equal(rmLeftover.ok, true);
  assert.equal(existsSync(unownedDir), false);

  // 3. A hibernated task that resumes and later completes becomes cleanable again (primary + attached)
  const cycleId = "task-hib-cycle";
  const c1 = await worktrees.acquire({
    repositoryPath: repo,
    baseSha: sha,
    owner: { kind: "task", key: taskOwnerKey(cycleId, 0) },
  });
  const c2 = await worktrees.acquire({
    repositoryPath: repo2,
    baseSha: sha2,
    owner: { kind: "task", key: taskOwnerKey(cycleId, 1) },
  });
  assert.equal(c1.outcome, "acquired");
  assert.equal(c2.outcome, "acquired");
  const cycleSessionId = "sdk:hib-cycle";
  const cycleConvId = "conv-hib-cycle";
  const cycleTask = mkTask({
    id: cycleId,
    title: "Hibernate then resume then reclaim",
    repoRoot: repo,
    worktreePath: c1.lease.path,
    provider: "mission",
    worktreeLeaseId: c1.lease.leaseId,
    baseSha: sha,
    extraRepos: [{
      repoRoot: repo2,
      worktreePath: c2.lease.path,
      branch: "harness/hib-cycle",
      provider: "mission",
      worktreeLeaseId: c2.lease.leaseId,
      baseSha: sha2,
      prUrl: null,
      prState: null,
      mergedAt: null,
    }],
    hibernation: {
      sessionId: cycleSessionId,
      runtime: "sdk",
      agentSessionId: cycleConvId,
      noteKey: cycleConvId,
      permissionMode: null,
      checkout: checkoutIdentity(c1.lease.path),
      hibernatedAt: Date.now(),
      blocker: null,
      failure: null,
    },
  });
  upsertTask(cycleTask);
  registry.upsertTask(cycleTask);

  // Refused while hibernated
  assert.equal((await tasks.reclaim(cycleId)).ok, false);

  // Resume through HibernationManager
  const realClaudeSdk = HARNESSES.claude.sdk;
  try {
    upsertSdkSession({
      id: cycleSessionId,
      agent: "claude",
      agentSessionId: cycleConvId,
      cwd: c1.lease.path,
      taskId: cycleId,
      model: null,
      effort: null,
      permissionMode: null,
      status: "hibernated",
      turnInProgress: false,
    });
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    HARNESSES.claude.sdk = {
      ...realClaudeSdk!,
      async launch() {
        const events: SdkEvent[] = [
          { kind: "bound", agentSessionId: cycleConvId, transcriptPath: null, modelId: null, pid: null },
        ];
        let waiting: ((r: IteratorResult<SdkEvent>) => void) | null = null;
        return {
          acceptedPromptFingerprint: null,
          events: {
            async *[Symbol.asyncIterator]() {
              for (;;) {
                const next = events.shift();
                if (next) {
                  yield next;
                  if (next.kind === "exited") return;
                  continue;
                }
                const m = await new Promise<IteratorResult<SdkEvent>>((r) => (waiting = r));
                if (m.done) return;
                yield m.value;
                if (m.value.kind === "exited") return;
              }
            },
          },
          async send(_turn: SdkTurn) { return "started" as const; },
          async sendIfIdle(_turn: SdkTurn) { return "started" as const; },
          async interrupt() {},
          async answer() {},
          setPermissionMode: null,
          setEffort: null,
          setModel: null,
          clearContext: null,
          async stop() {
            const w = waiting;
            waiting = null;
            if (w) w({ value: { kind: "exited", reason: "stopped", resumable: true }, done: false });
          },
        } as never;
      },
    };
    const hibernation = new HibernationManager(registry, supervisor, { confirmMs: 2_000 });
    const resumed = await hibernation.resume(cycleId);
    assert.equal(resumed.ok, true, resumed.ok ? "" : resumed.error);
    await supervisor.stop(cycleSessionId).catch(() => {});
  } finally {
    HARNESSES.claude.sdk = realClaudeSdk;
  }

  // After resuming and completing, the task is cleanable again
  const resumedTask = getTask(cycleId)!;
  const completedAfterResume: Task = {
    ...resumedTask,
    status: "done",
    sessionId: null,
    hibernation: null,
    completedAt: Date.now(),
    updatedAt: Date.now(),
  };
  upsertTask(completedAfterResume);
  registry.upsertTask(completedAfterResume);
  const reclaimedAfterResume = await tasks.reclaim(cycleId);
  assert.equal(reclaimedAfterResume.ok, true, reclaimedAfterResume.error);
  assert.equal(worktrees.store.slot(c1.lease.slotId)?.state, "available");
  assert.equal(worktrees.store.slot(c2.lease.slotId)?.state, "available");
});

test("hibernate refuses during active reset or cleanup reservation, and resetToOrigin refuses before git reset/clean", async () => {
  const dir = tempDir("hib-reset-mutual-excl-");
  const { repo, sha } = initRepo(dir, "primary");
  const wt = join(dir, "wt-reset-excl");
  execFileSync("git", ["-C", repo, "worktree", "add", "-b", "harness/reset-excl", wt, sha]);
  const trackedFile = join(wt, "README.md");
  const untrackedFile = join(wt, "untracked-wip.txt");
  writeFileSync(trackedFile, "local tracked edit\n");
  writeFileSync(untrackedFile, "local untracked wip\n");

  const registry = new Registry();
  const taskId = "task-reset-excl";
  const sessionId = "proc-reset-excl";
  registry.applyDiscovery([{
    syntheticId: sessionId,
    agent: "claude",
    name: "reset-excl",
    nameSource: "process",
    cwd: wt,
    gitBranch: "harness/reset-excl",
    pid: 999998,
    tty: "ttys998",
    terminals: [mkMuxHandle({ session: "home-reset-excl", paneId: "%91" })],
    startedAt: Date.now(),
  } as never]);
  registry.applyHook({
    agent: "claude",
    event: "SessionStart",
    sessionId: "conv-reset-excl",
    cwd: wt,
    transcriptPath: null,
    env: { tmuxPane: "%91" },
  } as never);
  registry.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: "conv-reset-excl",
    cwd: wt,
    transcriptPath: null,
    env: { tmuxPane: "%91" },
  } as never);
  const runningTask = mkTask({
    id: taskId,
    title: "Reset exclusion task",
    status: "running",
    sessionId,
    hibernation: null,
    repoRoot: repo,
    worktreePath: wt,
    branch: "harness/reset-excl",
    provider: "git",
    worktreeLeaseId: null,
    baseSha: sha,
  });
  upsertTask(runningTask);
  registry.upsertTask(runningTask);
  const liveSession = registry.getSession(sessionId)!;
  assert.ok(liveSession, "live session must be registered in Registry");

  let reserved = false;
  const hibernation = new HibernationManager(registry, null, {
    cleanupReserved: (id) => reserved && id === taskId,
    terminal: {
      stop: async () => ({ ok: true }),
      exited: async () => true,
    },
  });

  // 1. Active session reset blocks hibernate
  registry.beginSessionReset(sessionId);
  try {
    const duringReset = await hibernation.hibernate(sessionId);
    assert.equal(duringReset.ok, false);
    if (!duringReset.ok) {
      assert.equal(duringReset.status, 409);
      assert.match(duringReset.error, /reset/i);
    }
    assert.equal(getTask(taskId)?.status, "running");
  } finally {
    registry.endSessionReset(sessionId);
  }

  // 2. Active checkout-wide reset reservation (e.g. another session running resetToOrigin on the same checkout) blocks hibernate
  const releaseCheckout = acquireResetCheckoutReservation(wt);
  try {
    const duringCheckoutReset = await hibernation.hibernate(sessionId);
    assert.equal(duringCheckoutReset.ok, false);
    if (!duringCheckoutReset.ok) {
      assert.equal(duringCheckoutReset.status, 409);
      assert.match(duringCheckoutReset.error, /reset/i);
    }
    assert.equal(getTask(taskId)?.status, "running");
  } finally {
    releaseCheckout();
  }

  // 3. Active cleanup reservation blocks hibernate
  reserved = true;
  try {
    const duringCleanup = await hibernation.hibernate(sessionId);
    assert.equal(duringCleanup.ok, false);
    if (!duringCleanup.ok) {
      assert.equal(duringCleanup.status, 409);
      assert.match(duringCleanup.error, /cleaned up/i);
    }
    assert.equal(getTask(taskId)?.status, "running");
  } finally {
    reserved = false;
  }

  // 3. Once hibernated, resetToOrigin refuses after fetch and before git reset --hard / git clean -fd
  const hibTask = mkTask({
    ...runningTask,
    status: "hibernated",
    sessionId: null,
    hibernation: {
      sessionId,
      runtime: "terminal",
      agentSessionId: "conv-reset-excl",
      noteKey: "conv-reset-excl",
      permissionMode: null,
      checkout: checkoutIdentity(wt),
      hibernatedAt: Date.now(),
      blocker: null,
      failure: null,
    },
  });
  upsertTask(hibTask);
  registry.upsertTask(hibTask);

  const resetOut = await resetToOrigin(liveSession, false);
  assert.equal(resetOut.ok, false);
  assert.match(resetOut.error ?? "", /hibernated/i);
  assert.equal(readFileSync(trackedFile, "utf8"), "local tracked edit\n", "git reset --hard must not discard tracked edits");
  assert.equal(readFileSync(untrackedFile, "utf8"), "local untracked wip\n", "git clean -fd must not delete untracked WIP");
});



