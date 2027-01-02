import { cleanupCost, isIssueDeletable } from "../src/web/lib/cleanup-groups.ts";
import assert from "node:assert/strict";
import files from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import fs, { type PathLike, type StatSyncOptions, chmodSync, closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, WORKTREE_CLEANUP_RECOVERY_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { CLEANUP_CASE_CLEARED } from "../src/shared/protocol.ts";
import type { Task, TaskStatus } from "../src/shared/types.ts";
import {
  classifyInboxCleanupFailure,
  cleanupCaseKey,
  holdingCleanupIssueId,
  leftoverCleanupIssueId,
  readSweepState,
  registeredCleanupIssueId,
  slotCleanupIssueId,
  taskCleanupIssueId,
  unknownRepoCleanupIssueId,
  WORKTREE_CLEANUP_ISSUE_LIMIT,
  CleanupCasePageSchema,
  CleanupHistory,
  CleanupReceipt,
  CleanupReview,
  type InboxWorktreeCleanupResult,
  type SweepState,
  type WorktreeCleanupAttentionState,
  type WorktreeCleanupIssue,
  ordinaryCleanupBlocker,
  type RecoveryIssue,
  WORKTREE_CLEANUP_ISSUE_PREFIX,
} from "../src/shared/worktree-automatic-cleanup.ts";
import { ArchiveCaptureStore } from "../src/server/archives/capture-store.ts";
import { verifyArchiveBundle } from "../src/server/archives/bundle.ts";
import { ArchiveManager, type ArchiveManagerOptions } from "../src/server/archives/manager.ts";
import { RegistryArchiveTaskGateway } from "../src/server/archives/task-gateway.ts";
import {
  deleteTaskWorktreeRetention,
  getTask,
  getTaskWorktreeRetention,
  listTaskWorktreeRetention,
  openDb,
  recordedPullRequestEnd,
} from "../src/server/db.ts";
import { featureEnabled } from "../src/server/feature-flags/index.ts";
import { QueueManager } from "../src/server/queue.ts";
import { Registry } from "../src/server/registry.ts";
import { ReviewManager } from "../src/server/reviews.ts";
import { buildApp } from "../src/server/routes.ts";
import { TaskManager } from "../src/server/tasks.ts";
import { taskResourceGeneration } from "../src/server/task-resource-generation.ts";
import { REPORT_ONLY_ELIGIBLE } from "../src/server/task-worktree-retention.ts";
import { CheckLeaseManager, CheckLeaseStore } from "../src/server/workflows/check-lease.ts";
import { WorktreeSweep } from "../src/server/worktrees/automatic-cleanup.ts";
import { automaticRegisteredLeftover } from "../src/server/worktrees/registered-leftover.ts";
import { subscribeCleanupAttention } from "../src/server/worktrees/automatic-cleanup-daemon.ts";
import { cleanupDismissals, cleanupSnoozed } from "../src/server/worktrees/cleanup-projection.ts";
import { cleanupSnoozeLengthMs, listAttentionSnoozes, releaseAttentionSnoozes, snoozeCleanup } from "../src/server/attention-snoozes.ts";
import { WorktreeHolding } from "../src/server/worktrees/holding.ts";
import { WorktreeInboxCleanup } from "../src/server/worktrees/inbox-cleanup.ts";
import { WorktreeLeftovers } from "../src/server/worktrees/leftovers.ts";
import { LegacyTreehouseService } from "../src/server/worktrees/legacy-treehouse.ts";
import { NativeWorktreeGit } from "../src/server/worktrees/git.ts";
import { WorktreeManager } from "../src/server/worktrees/manager.ts";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import { WorktreeOperationsService } from "../src/server/worktrees/operations.ts";
import { canonicalWorktreePath } from "../src/server/worktrees/path.ts";
import { cleanupReceipt, unresolvedCleanup } from "../src/server/worktrees/cleanup-receipts.ts";
import { OrdinaryCleanup } from "../src/server/worktrees/ordinary-cleanup.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { deferred } from "./helpers/deferred.ts";
import { reserveWorktreeUse } from "../src/server/worktrees/use-reservation.ts";
import { overrideFeatureFlag } from "./helpers/feature-flag-override.ts";
import { validReportHtml } from "./helpers/archive-fixture.ts";
import { gitIn, mkLinkedWorktree, mkOriginAndClone, seedGitRepo } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import { checkoutMismatch } from "../src/server/hibernation/checkout.ts";
import { directoryStillGranted } from "../src/server/terminal/directory-grant.ts";
import { matchesRecordedDevice } from "../src/server/util/recorded-device.ts";
import { WORKTREE_POOL_MARKER } from "../src/server/worktrees/marker.ts";
import { sameCheckoutDirectory } from "../src/server/worktrees/registration.ts";
import { cardTaskPullRequest, recordedTaskPullRequest } from "../src/server/worktrees/task-pull-request.ts";
import { discardCase } from "../src/server/worktrees/case-discard.ts";
import { insertTaskOutcome } from "../src/server/outcome-ledger/store.ts";

const db = openDb();
const DAY = 24 * 60 * 60 * 1000;
const HOUR_AGO = Date.now() / 1000 - 3600;
const LOOPBACK_HEADERS = {
  host: "127.0.0.1:7317",
  origin: "http://127.0.0.1:7317",
  "content-type": "application/json",
};

let seq = 0;

function makeTask(overrides: Partial<Task> & { repoRoot: string; worktreePath: string | null }): Task {
  const id = overrides.id ?? `inbox-cleanup-task-${++seq}`;
  const now = Date.now();
  return {
    id,
    workUnitId: null,
    title: overrides.title ?? `Task ${id}`,
    intent: "do work",
    kind: "ship",
    agent: "claude",
    status: "done",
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
    sessionId: null,
    branch: overrides.branch ?? `branch-${id}`,
    baseSha: null,
    provider: overrides.provider ?? "git",
    worktreeLeaseId: overrides.worktreeLeaseId ?? null,
    extraRepos: [],
    homeName: null,
    homeBackend: null,
    terminalResourceId: null,
    scheduleId: null,
    scheduleOccurrenceId: null,
    scheduledFor: null,
    outcome: null,
    outcomeUrl: null,
    error: null,
    automaticCleanup: null,
    createdAt: now - 10_000,
    updatedAt: now - 5_000,
    dispatchedAt: now - 9_000,
    completedAt: now - 5_000,
    ...overrides,
  };
}

function insertRetentionRow(taskId: string, lastError: string): void {
  const now = Date.now();
  db.prepare(`
    INSERT OR REPLACE INTO task_worktree_retention (
      task_id, generation, fingerprint, last_changed_at, observed_at,
      cleanup_due_at, retention_ms, unowned_since, cleanup_state,
      claim_token, claimed_at, last_attempt_at, retry_at, last_error, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?)
  `).run(
    taskId,
    `gen-${taskId}`,
    `fp-${taskId}`,
    now - DAY,
    now - DAY,
    now - 1000,
    DAY,
    now - DAY,
    "blocked",
    now - 1000,
    lastError,
    now,
  );
}

function makeIssue(overrides: Partial<WorktreeCleanupIssue> & Pick<WorktreeCleanupIssue, "id" | "targetKind" | "path">): WorktreeCleanupIssue {
  return {
    sweepClass: "leftover",
    ownership: { kind: "unowned", origin: "worktrees" },
    label: overrides.id,
    repoName: null,
    repoRoot: null,
    branch: null,
    slotOrdinal: null,
    checkoutCount: 1,
    diskBytes: 1024,
    reason: "needs operator review",
    risks: ["local-changes"],
    blockingFiles: [],
    blockingFilesTotal: 0,
    unpushedCommits: [],
    unpushedCommitsTotal: 0,
    cleanable: true,
    defaultSelected: false,
    detectedAt: 1_900_000_000_000,
    ...overrides,
  };
}

function writeStuckHoldingEntry(
  holdingRoot: string,
  id: string,
  state: "moving" | "restoring" | "purging",
  extra: Record<string, unknown> = {},
): string {
  const entry = join(holdingRoot, id);
  const content = join(entry, "content");
  mkdirSync(content, { recursive: true });
  writeFileSync(join(content, "left.txt"), "stuck bytes\n");
  writeFileSync(join(entry, "manifest.json"), JSON.stringify({
    version: 1,
    id,
    kind: "folder",
    class: "leftover",
    originalPath: `/state/worktrees/${id}`,
    source: `/state/worktrees/${id}`,
    repoRoot: null,
    heldAt: 1,
    purgeAt: 1 + 3 * DAY,
    bytes: 4096,
    state,
    ...extra,
  }));
  return content;
}

interface Harness {
  dir: string;
  taskRoot: string;
  checkRoot: string;
  holdingRoot: string;
  registry: Registry;
  tasks: TaskManager;
  manager: WorktreeManager;
  leftovers: WorktreeLeftovers;
  operations: WorktreeOperationsService;
  holding: WorktreeHolding;
  sweep: WorktreeSweep;
  cleanup: WorktreeInboxCleanup;
  app: ReturnType<typeof buildApp>;
  setIssues: (issues: WorktreeCleanupIssue[]) => void;
  setOccupancy: (fn: (paths: readonly string[]) => Promise<Map<string, WorktreeOccupancy>>) => void;
  events: Array<{ type: string; state?: WorktreeCleanupAttentionState }>;
}

function createHarness(
  t: TestContext,
  opts: { archives?: ArchiveManager; homeAbsent?: (task: Task) => Promise<boolean>; mountPoints?: () => Promise<string[]>;
    runRegistered?: ConstructorParameters<typeof WorktreeSweep>[0]["runRegistered"] } = {},
): Harness {
  const dir = realpathSync(tempDir("inbox-cleanup-"));
  const taskRoot = join(dir, "worktrees");
  const checkRoot = join(dir, "check-worktrees");
  const holdingRoot = join(dir, "holding");
  mkdirSync(taskRoot, { recursive: true });
  mkdirSync(checkRoot, { recursive: true });

  const createdTaskIds: string[] = [];

  let occupancyImpl = async (paths: readonly string[]): Promise<Map<string, WorktreeOccupancy>> =>
    new Map(paths.map((path) => [path, { status: "known" as const, occupants: [] }]));
  const occupancy = (paths: readonly string[]) => occupancyImpl(paths);

  const registry = new Registry();
  const manager = new WorktreeManager(db, {
    occupancy,
    resolvePolicy: () => ({ enabled: true, maxSlots: 2, setupArgv: null }),
    mountPoints: opts.mountPoints,
  });
  // Fixture clones can live outside dir. Their pools are registration sources
  // and must not carry into the next test in this worker.
  const initialPools = new Set(manager.store.pools().map(pool => pool.id));
  const legacy = new LegacyTreehouseService(db);
  const tasks = new TaskManager(registry, undefined, undefined, undefined, opts.archives,
    { homeAbsent: opts.homeAbsent, occupancy }, manager, legacy);
  const checks = new CheckLeaseManager(db, { manager, legacy });
  const captures = opts.archives ?? new ArchiveManager({ root: join(dir, "archives"), captureStore: new ArchiveCaptureStore(db) });
  const leftovers = new WorktreeLeftovers({
    unresolvedCleanup,
    unfinishedArchive: path => captures.hasUnfinishedCapture(path),
    ordinaryUseBlocker: path => tasks.leftoverUseBlocker(path),
    roots: { task: taskRoot, check: checkRoot },
    tasks: () => registry.listTasks(),
    checkOwned: paths => new Set([...new CheckLeaseStore(db).statesForPaths(paths)]
      .filter(([, state]) => state !== "returned").map(([path]) => path)),
    managedOwned: () => new Set(),
    pools: () => manager.store.pools(),
    slots: () => manager.store.slots(),
    occupancy,
    archives: null,
    diskBytes: async () => 2048,
  });
  const operations = new WorktreeOperationsService(manager, {
    retryUseBlocker: issue => issue.ownership.kind === "task" && tasks.cleanupTaskInUse(issue.ownership.taskId),
    legacy,
    tasks: {
      get: (id) => {
        const task = registry.getTask(id) ?? getTask(id);
        if (!task) return null;
        return {
          id: task.id,
          title: task.title,
          resources: [
            ...(task.worktreePath ? [{
              position: 0,
              repoRoot: task.repoRoot,
              path: task.worktreePath,
              provider: task.provider,
              leaseId: task.worktreeLeaseId,
              branch: task.branch,
            }] : []),
            ...task.extraRepos.flatMap((extra, index) => extra.worktreePath ? [{
              position: index + 1,
              repoRoot: extra.repoRoot,
              path: extra.worktreePath,
              provider: extra.provider,
              leaseId: extra.worktreeLeaseId,
              branch: extra.branch,
            }] : []),
          ],
        };
      },
      cleanupTaskCheckout: tasks.cleanupTaskCheckout.bind(tasks),
      discardTaskCheckout: tasks.discardTaskCheckout.bind(tasks),
      leftoverUseBlocker: tasks.leftoverUseBlocker.bind(tasks),
      repairMissingSlot: tasks.repairMissingSlot.bind(tasks),
      withArchiveRecovery: tasks.withArchiveRecovery.bind(tasks),
      reclaim: (id) => tasks.reclaim(id),
    },
    checks,
    checkRecovery: async () => "empty",
    notifyChanged: () => registry.emitWorktreesChanged(),
    diskBytes: async () => 2048,
    occupancy,
    leftovers,
  });

  const holding = new WorktreeHolding({
    root: holdingRoot,
    now: () => 1_900_000_000_000,
    remove: async (path) => rmSync(path, { recursive: true, force: true }),
    measure: async () => 4096,
  });

  let storedState: SweepState = readSweepState({});
  const sweep = new WorktreeSweep({
    recovery: () => featureEnabled(WORKTREE_CLEANUP_RECOVERY_FLAG_ID),
    captures: () => opts.archives ? new ArchiveCaptureStore(db).unfinished().filter(job => job.kind === "scout") : [],
    dismissals: cleanupDismissals,
    snoozed: cleanupSnoozed,
    enabled: () => true,
    config: () => ({ mode: "on", holdDays: 3, pauseRetention: null }),
    now: () => 1_900_000_000_000,
    facts: () => {
      const slots = manager.store.slots();
      const retention = listTaskWorktreeRetention();
      const map = new Map<string, Task>(registry.listTasks().map((task) => [task.id, task]));
      for (const row of retention) {
        if (!map.has(row.taskId)) {
          const durable = getTask(row.taskId);
          if (durable) map.set(durable.id, durable);
        }
      }
      return {
        tasks: [...map.values()],
        retention,
        slots,
        pools: manager.store.pools(),
        liveSessions: [],
        reportOnlyEligible: REPORT_ONLY_ELIGIBLE,
      };
    },
    checkRoot,
    taskPr: recordedTaskPullRequest,
    leftovers: () => operations.leftoverInventoryForSweep(),
    runLeftover: (request, disposal, beforeRemove) => operations.automaticLeftover(request, disposal, beforeRemove),
    runRegistered: opts.runRegistered ?? (async () => ({ kind: "skipped", reasons: ["test seam"], targets: [] })),
    holding,
    measure: async () => 2048,
    departedBlocker: () => null,
    settleDeparted: () => null,
    schedule: () => () => {},
    exclusive: (work) => operations.exclusive(work),
    setAsideRoots: [taskRoot, checkRoot],
    readState: () => storedState,
    writeState: (next) => { storedState = next; },
    changed: () => registry.emitWorktreesChanged("automatic_cleanup"),
    attentionChanged: (state) => registry.emitWorktreeCleanupChanged(state),
  });

  const cleanup = new WorktreeInboxCleanup({
    sweep,
    operations,
    leftovers,
    holding,
    tasks,
    getTask,
    deleteTaskRetention: deleteTaskWorktreeRetention,
    occupancy,
    emitWorktreesChanged: () => registry.emitWorktreesChanged(),
  });

  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks,
    queues: new QueueManager(registry),
    worktrees: manager,
    worktreeOperations: operations,
    worktreeSweep: sweep,
    worktreeInboxCleanup: cleanup,
    archives: opts.archives,
  });

  const events: Array<{ type: string; state?: WorktreeCleanupAttentionState }> = [];
  const unsubscribe = registry.subscribe((event) => {
    if (event.type === "worktree_cleanup_changed") {
      events.push({ type: event.type, state: event.state });
    } else if (event.type === "worktrees_changed") {
      events.push({ type: event.type });
    }
  });

  const origUpsert = registry.upsertTask.bind(registry);
  registry.upsertTask = ((task: Task) => {
    createdTaskIds.push(task.id);
    return origUpsert(task);
  }) as typeof registry.upsertTask;

  t.after(() => {
    unsubscribe();
    for (const taskId of createdTaskIds) {
      deleteTaskWorktreeRetention(taskId);
      db.prepare("DELETE FROM tasks WHERE id = ?").run(taskId);
    }
    for (const slot of manager.store.slots()) {
      if (slot.path.startsWith(dir) || slot.activeOwnerKey?.startsWith("inbox-cleanup-")) {
        db.prepare("DELETE FROM worktree_slots WHERE id = ?").run(slot.id);
      }
    }
    for (const pool of manager.store.pools()) {
      if (!initialPools.has(pool.id)) {
        db.prepare("DELETE FROM worktree_slots WHERE pool_id = ?").run(pool.id);
        db.prepare("DELETE FROM worktree_pools WHERE id = ?").run(pool.id);
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    dir,
    taskRoot,
    checkRoot,
    holdingRoot,
    registry,
    tasks,
    manager,
    leftovers,
    operations,
    holding,
    sweep,
    cleanup,
    app,
    events,
    setIssues: (issues) => {
      storedState = {
        ...storedState,
        attention: {
          ...storedState.attention,
          issues,
          lastSweepAt: 1_900_000_000_000,
        },
      };
      // Force WorktreeSweep's cached attention to re-read from storedState via revalidate or direct clear.
      // Because `storedState` is updated before first `attentionState()` read OR reset via sweep helper:
      (sweep as unknown as { attention: WorktreeCleanupAttentionState | null }).attention = storedState.attention;
    },
    setOccupancy: (fn) => {
      occupancyImpl = fn;
    },
  };
}

// ---- HTTP security & request validation ---------------------------------------------------------

test("POST /api/worktrees/inbox-cleanup/snooze hides the card or listed cases for the chosen period, for the operator only", async t => {
  const setRecovery = overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  t.after(() => db.exec("DELETE FROM attention_snoozes"));
  const h = createHarness(t);
  let changes = 0;
  h.registry.subscribe(event => { if (event.type === "attention_dismissals_changed") changes++; });
  const post = async (body: unknown, headers: Record<string, string> = {}) => (await h.app.request("/api/worktrees/inbox-cleanup/snooze", {
    method: "POST", headers: { ...LOOPBACK_HEADERS, ...headers }, body: JSON.stringify(body),
  })).status;
  const stored = () => listAttentionSnoozes().map(row => [row.itemId, row.rule, row.until - row.snoozedAt]);
  const ids = Array.from({ length: WORKTREE_CLEANUP_ISSUE_LIMIT + 1 }, (_, i) => `${i + 1}-abcdef12`);
  for (const id of ids) {
    const source = join(h.taskRoot, id);
    writeStuckHoldingEntry(h.holdingRoot, id, "moving", { source, originalPath: source });
  }
  const before = await h.sweep.revalidateAttention();
  assert.equal(before.visibleCases, ids.length);
  const [first, second] = before.issues.map(issue => issue.recovery!.caseId);

  const day = 24 * 60 * 60_000;
  assert.deepEqual((["1d", "3d", "1w", "1mo"] as const).map(id => cleanupSnoozeLengthMs(id, null) / day), [1, 3, 7, 30]);
  for (const body of [{ target: "card" }, { target: [], delay: "1d" }, { target: "all", delay: "1d" },
    { target: "card", delay: "1h" }, { target: "card", delay: "1d", until: 1 }]) assert.equal(await post(body), 400, JSON.stringify(body));
  const others: Record<string, string>[] = [{ "x-harness-token": "machine-token" }, { "x-mission-operation-actor": "agent" }, { origin: "https://example.com" }];
  for (const headers of others) {
    assert.equal(await post({ target: "card", delay: "1d" }, headers), 403, JSON.stringify(headers));
  }
  assert.equal(await post({ target: [first, "0".repeat(64)], delay: "1d" }), 409, "one gone case refuses the whole selection");
  assert.deepEqual(stored(), []);
  assert.equal(changes, 0);

  // Hidden cases give up their place on the page, so the one past it moves into the card.
  assert.equal(await post({ target: [first, second], delay: "3d" }), 200);
  assert.deepEqual(stored().sort(), [first, second].map(id => ["cleanup-case:" + id, "worktree-cleanup", 3 * day]).sort());
  assert.equal(changes, 1);
  h.sweep.refreshDismissals();
  const hidden = h.sweep.attentionState();
  assert.equal(hidden.visibleCases, ids.length - 2);
  assert.equal(hidden.issues.findIndex(issue => [first, second].includes(issue.recovery!.caseId)), WORKTREE_CLEANUP_ISSUE_LIMIT - 1);

  assert.equal(await post({ target: "card", delay: "1w" }), 200);
  assert.ok(h.sweep.cleanupDismissed(before.issues[5] as never), "the card's period covers every case");
  assert.equal(await post({ target: "card", delay: null }), 200);
  assert.ok(!h.sweep.cleanupDismissed(before.issues[5] as never));
  // Its end brings a case back through the shared sweep, not through anything of its own.
  assert.equal(releaseAttentionSnoozes({ dueBy: Date.now() + 4 * day }, () => {}), 2);
  h.sweep.refreshDismissals();
  assert.equal(h.sweep.attentionState().visibleCases, ids.length);
  setRecovery(false);
  assert.equal(await post({ target: "card", delay: "1d" }), 404);
});

test("cases whose period ends are published to open dashboards by the snooze clock, with no new inspection", async t => {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  t.after(() => db.exec("DELETE FROM attention_snoozes"));
  const h = createHarness(t);
  // Two past the page, so the two dismissed ones leave the published list altogether.
  const total = WORKTREE_CLEANUP_ISSUE_LIMIT + 2;
  for (let i = 1; i <= total; i++) {
    const id = `${i}-abcdef12`;
    const source = join(h.taskRoot, id);
    writeStuckHoldingEntry(h.holdingRoot, id, "moving", { source, originalPath: source });
  }
  const before = await h.sweep.revalidateAttention();
  const away = before.issues.slice(0, 2).map(issue => issue.recovery!.caseId);
  const listed = (state?: WorktreeCleanupAttentionState) => away.filter(id => state?.issues.some(issue => issue.recovery?.caseId === id));
  assert.deepEqual(listed(before), away);

  // The daemon's own wiring: the clock and the subscription `src/server/index.ts` starts.
  t.after(subscribeCleanupAttention(h.registry, h.sweep));
  const hour = 60 * 60_000;
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  t.after(new ReviewManager(h.registry).startSnoozeClock(hour));
  const inspections = [t.mock.method(h.sweep, "revalidateAttention"), t.mock.method(h.sweep, "run"), t.mock.method(h.holding, "listStuck")];
  const published = () => h.events.filter(event => event.type === "worktree_cleanup_changed").map(event => event.state);
  h.events.length = 0;

  const res = await h.app.request("/api/worktrees/inbox-cleanup/snooze", {
    method: "POST", headers: LOOPBACK_HEADERS, body: JSON.stringify({ target: away, delay: "1d" }),
  });
  assert.equal(res.status, 200);
  assert.equal(published().length, 1);
  assert.deepEqual(listed(published()[0]), [], "the published list no longer carries them");
  assert.equal(published()[0]?.visibleCases, total - 2);

  t.mock.timers.tick(23 * hour);
  assert.equal(published().length, 1, "nothing is announced while the period runs");
  t.mock.timers.tick(hour);
  assert.deepEqual(listAttentionSnoozes(), []);
  assert.equal(published().length, 2);
  assert.deepEqual(listed(published()[1]), away, "both are back on the published list");
  assert.equal(published()[1]?.visibleCases, total);
  assert.ok(published()[1]!.revision! > published()[0]!.revision!);
  t.mock.timers.tick(2 * hour);
  assert.equal(published().length, 2, "their return is announced once");
  assert.deepEqual(inspections.map(method => method.mock.callCount()), [0, 0, 0]);
});

test("GET /api/worktrees/inbox-cleanup/cases pages dismissed cases with their revisions and rejects invalid or disabled requests", async t => {
  const setRecovery = overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  const endpoint = "/api/worktrees/inbox-cleanup/cases";
  const get = (query = "") => h.app.request(endpoint + query, { headers: LOOPBACK_HEADERS });
  const page = async (query = "") => {
    const response = await get(query);
    assert.equal(response.status, 200);
    return CleanupCasePageSchema.parse(await response.json());
  };
  const limit = WORKTREE_CLEANUP_ISSUE_LIMIT;
  const ids = Array.from({ length: limit + 2 }, (_, i) => `${i + 1}-abcdef12`);
  for (const id of ids) {
    const source = join(h.taskRoot, id);
    writeStuckHoldingEntry(h.holdingRoot, id, "moving", { source, originalPath: source });
  }
  const initial = await h.sweep.revalidateAttention();
  const first = await page();
  const more = "?offset=" + limit;
  const last = await page(more);
  assert.equal(first.issues.length, limit);
  assert.equal(last.issues.length, 2);
  assert.equal(last.total, ids.length);
  assert.equal(last.revision, initial.revision);
  assert.deepEqual(last.dismissed, {});
  assert.deepEqual([...first.issues, ...last.issues].map(issue => issue.recovery.sourceId).sort(),
    ids.map(holdingCleanupIssueId).sort());

  // A dismissal on each page must expose only that page's revision, keyed by case ID.
  const a = first.issues[0]!.recovery;
  const b = last.issues[1]!.recovery;
  const items = [a, b].map(info => ({ ...cleanupCaseKey(info), basis: 0 }));
  const postDecisions = (decisions: unknown[]) => h.app.request("/api/attention/dismissals", {
    method: "POST", headers: LOOPBACK_HEADERS, body: JSON.stringify({ items: decisions }),
  });
  const posted = await postDecisions(items);
  assert.equal(posted.status, 200);
  const { accepted } = await posted.json() as { accepted: { itemId: string; revision: number }[] };
  const revisions = new Map(accepted.map(row => [row.itemId, row.revision]));
  assert.equal(revisions.size, 2);
  t.after(() => {
    for (const item of items) db.prepare("DELETE FROM attention_dismissals WHERE item_id = ?").run(item.itemId);
  });
  h.sweep.refreshDismissals();
  const next = await page(more);
  assert.deepEqual(next.issues, last.issues);
  assert.equal(next.revision, h.sweep.attentionState().revision);
  assert.deepEqual(next.dismissed, { [b.caseId]: revisions.get(cleanupCaseKey(b).itemId) });
  assert.deepEqual((await page()).dismissed, { [a.caseId]: revisions.get(cleanupCaseKey(a).itemId) });
  const reopened = await postDecisions([{
    itemId: cleanupCaseKey(b).itemId, basis: next.dismissed[b.caseId], occurrence: CLEANUP_CASE_CLEARED, reopen: b.occurrence,
  }]);
  assert.equal(reopened.status, 200);
  h.sweep.refreshDismissals();
  assert.deepEqual((await page(more)).dismissed, {}, "the cleared marker is not a current dismissal");
  assert.deepEqual((await page()).dismissed, { [a.caseId]: revisions.get(cleanupCaseKey(a).itemId) });
  assert.deepEqual((await page("?offset=" + ids.length)).issues, []);
  for (const invalid of ["-1", "1.5", "invalid", "9007199254740992"]) {
    assert.equal((await get("?offset=" + invalid)).status, 400, invalid);
  }
  setRecovery(false);
  assert.equal((await get(more)).status, 404);
});

test("POST /api/worktrees/inbox-cleanup enforces loopback, feature flag, and strict Zod schema", async (t) => {
  const h = createHarness(t);

  // Cross-site request refused with 403
  const crossSite = await h.app.request("/api/worktrees/inbox-cleanup", {
    method: "POST",
    headers: { ...LOOPBACK_HEADERS, origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    body: JSON.stringify({ itemIds: ["leftover:task/x"] }),
  });
  assert.equal(crossSite.status, 403);

  // Feature flag disabled returns 404
  const setFlag = overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  try {
    const disabled = await h.app.request("/api/worktrees/inbox-cleanup", {
      method: "POST",
      headers: LOOPBACK_HEADERS,
      body: JSON.stringify({ itemIds: ["leftover:task/x"] }),
    });
    assert.equal(disabled.status, 404);
  } finally {
    setFlag(true);
  }

  // Empty itemIds -> 400
  const empty = await h.app.request("/api/worktrees/inbox-cleanup", {
    method: "POST",
    headers: LOOPBACK_HEADERS,
    body: JSON.stringify({ itemIds: [] }),
  });
  assert.equal(empty.status, 400);

  // Wildcard / unknown property -> 400 (strict schema, no wildcard ever)
  const wildcard = await h.app.request("/api/worktrees/inbox-cleanup", {
    method: "POST",
    headers: LOOPBACK_HEADERS,
    body: JSON.stringify({ itemIds: ["leftover:task/x"], all: true }),
  });
  assert.equal(wildcard.status, 400);

  // >128 items -> 400
  const tooMany = await h.app.request("/api/worktrees/inbox-cleanup", {
    method: "POST",
    headers: LOOPBACK_HEADERS,
    body: JSON.stringify({ itemIds: Array.from({ length: 129 }, (_, i) => `leftover:task/item-${i}`) }),
  });
  assert.equal(tooMany.status, 400);
});

// ---- Snapshot-bound isolation -------------------------------------------------------------------

test("snapshot-bound isolation cleans only requested itemIds and ignores concurrently flagged items", async (t) => {
  const h = createHarness(t);
  const dirA = join(h.taskRoot, "residue-a");
  const dirB = join(h.taskRoot, "residue-b");
  const dirUnflagged = join(h.taskRoot, "unflagged-c");
  for (const d of [dirA, dirB, dirUnflagged]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "notes.txt"), "local\n");
    utimesSync(d, HOUR_AGO, HOUR_AGO);
  }
  const idA = leftoverCleanupIssueId("task/residue-a");
  const idB = leftoverCleanupIssueId("task/residue-b");
  const idMissing = leftoverCleanupIssueId("task/unflagged-c");
  h.setIssues([
    makeIssue({ id: idA, targetKind: "leftover", path: dirA, label: "residue-a" }),
    makeIssue({ id: idB, targetKind: "leftover", path: dirB, label: "residue-b" }),
  ]);

  const res = await h.app.request("/api/worktrees/inbox-cleanup", {
    method: "POST",
    headers: LOOPBACK_HEADERS,
    body: JSON.stringify({ itemIds: [idA, idMissing] }),
  });
  assert.equal(res.status, 200);
  const body = await res.json() as InboxWorktreeCleanupResult;
  assert.deepEqual(body.cleaned.map((c) => c.id), [idA]);
  assert.equal(body.failed.length, 1);
  assert.equal(body.failed[0]!.id, idMissing);
  assert.equal(body.failed[0]!.code, "not-found");
  assert.equal(existsSync(dirA), false, "requested flagged item removed");
  assert.equal(existsSync(dirB), true, "other flagged item left untouched");
  assert.equal(existsSync(dirUnflagged), true, "unflagged item left untouched");
  assert.deepEqual(body.state.issues.map((i) => i.id), [idB]);
});

// ---- All 6 worktree cleanup classes -------------------------------------------------------------

test("cleans all 6 worktree cleanup classes directly through POST /api/worktrees/inbox-cleanup", async (t) => {
  const h = createHarness(t);
  const { clone } = mkOriginAndClone("inbox-all-six-");

  // 1. task-checkout (dirty + unpushed, aged out of in-memory registry so durable SQLite lookup is exercised)
  const taskWt = mkLinkedWorktree(clone, "feat/dirty-task", join(h.dir, "task-wt"));
  writeFileSync(join(taskWt, "untracked.txt"), "dirty\n");
  writeFileSync(join(taskWt, "keep.txt"), "modified\n");
  gitIn(taskWt, "add", "keep.txt");
  gitIn(taskWt, "commit", "-qm", "unpushed local commit");
  const task = makeTask({ repoRoot: clone, worktreePath: taskWt, branch: "feat/dirty-task", status: "done" });
  h.registry.upsertTask(task);
  // Remove from in-memory map while keeping durable SQLite row to prove durable lookup works
  (h.registry as unknown as { tasks: Map<string, Task> }).tasks.delete(task.id);
  insertRetentionRow(task.id, "its branch has unpushed commits and untracked files");
  const taskIssueId = taskCleanupIssueId(task.id);

  // 2a. pool-slot (quarantined dirty + unmerged)
  const acquiredQ = await h.manager.acquire({
    repositoryPath: clone,
    baseSha: gitIn(clone, "rev-parse", "HEAD"),
    owner: { kind: "manual", key: "inbox-quarantined-owner" },
  });
  assert.equal(acquiredQ.outcome, "acquired");
  if (acquiredQ.outcome !== "acquired") return;
  writeFileSync(join(acquiredQ.lease.path, "dirty.txt"), "dirty slot\n");
  gitIn(acquiredQ.lease.path, "checkout", "-qb", "unmerged-slot-branch");
  gitIn(acquiredQ.lease.path, "add", "dirty.txt");
  gitIn(acquiredQ.lease.path, "commit", "-qm", "unmerged slot commit");
  writeFileSync(join(acquiredQ.lease.path, "extra-untracked.txt"), "more dirty\n");
  db.prepare(`
    UPDATE worktree_slots
    SET state = 'quarantined', active_lease_id = NULL, active_owner_kind = NULL, active_owner_key = NULL,
        quarantine_category = 'state', quarantine_reason = 'dirty quarantined slot'
    WHERE id = ?
  `).run(acquiredQ.lease.slotId);
  const quarantinedSlotId = slotCleanupIssueId(acquiredQ.lease.slotId);

  // 2b. pool-slot (leased to a deleted task)
  const acquiredDel = await h.manager.acquire({
    repositoryPath: clone,
    baseSha: gitIn(clone, "rev-parse", "HEAD"),
    owner: { kind: "task", key: "deleted-task-999:0" },
  });
  assert.equal(acquiredDel.outcome, "acquired");
  if (acquiredDel.outcome !== "acquired") return;
  writeFileSync(join(acquiredDel.lease.path, "orphan.txt"), "deleted task dirty\n");
  const deletedTaskSlotId = slotCleanupIssueId(acquiredDel.lease.slotId);

  // 3. leftover (ownerless residue with local files)
  const leftoverDir = join(h.taskRoot, "plain-residue");
  mkdirSync(leftoverDir, { recursive: true });
  writeFileSync(join(leftoverDir, "notes.txt"), "uncommitted local work\n");
  utimesSync(leftoverDir, HOUR_AGO, HOUR_AGO);
  const leftoverIssueId = leftoverCleanupIssueId("task/plain-residue");

  // 4. registered-leftover (dirty + unpushed + locked Git registration)
  const regDir = mkLinkedWorktree(clone, "feat/locked-leftover", join(h.taskRoot, "locked-reg"));
  writeFileSync(join(regDir, "dirty.txt"), "uncommitted\n");
  gitIn(regDir, "commit", "-q", "--allow-empty", "-m", "unpushed registered");
  gitIn(clone, "worktree", "lock", "--reason", "operator locked", regDir);
  utimesSync(regDir, HOUR_AGO, HOUR_AGO);
  const registeredIssueId = registeredCleanupIssueId("task/locked-reg");

  // 5. unknown-repository (dangling .git link pointing to an unrecognized repository)
  const unknownDir = join(h.taskRoot, "unknown-repo-wt");
  mkdirSync(unknownDir, { recursive: true });
  writeFileSync(join(unknownDir, ".git"), "gitdir: /nonexistent-old-clone/.git/worktrees/unknown-repo-wt\n");
  writeFileSync(join(unknownDir, "work.txt"), "some data\n");
  utimesSync(unknownDir, HOUR_AGO, HOUR_AGO);
  const unknownIssueId = unknownRepoCleanupIssueId("task/unknown-repo-wt");

  // 6. holding-entry (stuck purging manifest)
  writeStuckHoldingEntry(h.holdingRoot, "100-deadbeef", "purging");
  const holdingIssueId = holdingCleanupIssueId("100-deadbeef");

  const allIds = [
    taskIssueId,
    quarantinedSlotId,
    deletedTaskSlotId,
    leftoverIssueId,
    registeredIssueId,
    unknownIssueId,
    holdingIssueId,
  ];
  h.setIssues([
    makeIssue({ id: taskIssueId, targetKind: "task-checkout", sweepClass: "task-checkout", path: taskWt, label: task.title }),
    makeIssue({ id: quarantinedSlotId, targetKind: "pool-slot", sweepClass: "pool-lease", path: acquiredQ.lease.path }),
    makeIssue({ id: deletedTaskSlotId, targetKind: "pool-slot", sweepClass: "pool-lease", path: acquiredDel.lease.path }),
    makeIssue({ id: leftoverIssueId, targetKind: "leftover", path: leftoverDir }),
    makeIssue({ id: registeredIssueId, targetKind: "registered-leftover", path: regDir }),
    makeIssue({ id: unknownIssueId, targetKind: "unknown-repository", path: unknownDir }),
    makeIssue({ id: holdingIssueId, targetKind: "holding-entry", path: "/state/worktrees/100-deadbeef" }),
  ]);

  const res = await h.app.request("/api/worktrees/inbox-cleanup", {
    method: "POST",
    headers: LOOPBACK_HEADERS,
    body: JSON.stringify({ itemIds: allIds }),
  });
  assert.equal(res.status, 200);
  const body = await res.json() as InboxWorktreeCleanupResult;
  assert.deepEqual(body.failed, [], `expected zero failures, got: ${JSON.stringify(body.failed)}`);
  assert.deepEqual(body.cleaned.map((c) => c.id), allIds);
  assert.deepEqual(body.state.issues, [], "all resolved issues dropped immediately");

  // Verify filesystem & DB state for all 6 classes
  assert.equal(existsSync(taskWt), false, "task checkout deleted");
  assert.equal(getTask(task.id)?.worktreePath, null, "task worktreePath cleared");
  assert.equal(getTaskWorktreeRetention(task.id), null, "task retention row deleted");

  assert.equal(h.manager.store.slot(acquiredQ.lease.slotId), null, "quarantined slot destroyed");
  assert.equal(existsSync(acquiredQ.lease.path), false, "quarantined slot removed from disk");

  const returnedSlot = h.manager.store.slot(acquiredDel.lease.slotId);
  assert.equal(returnedSlot?.state, "available", "deleted-task slot returned to available");
  assert.equal(returnedSlot?.activeLeaseId, null);

  assert.equal(existsSync(leftoverDir), false, "leftover folder removed");
  assert.equal(existsSync(regDir), false, "locked registered leftover removed");
  assert.equal(gitIn(clone, "worktree", "list", "--porcelain").includes(regDir), false, "git worktree registration gone");
  assert.equal(existsSync(unknownDir), false, "unknown-repository folder removed");
  assert.equal(existsSync(join(h.holdingRoot, "100-deadbeef")), false, "stuck holding entry purged");
  assert.equal(h.events.filter((e) => e.type === "worktree_cleanup_changed").length, 1);
  assert.equal(h.events.some((e) => e.type === "worktrees_changed"), true);
});

test("registered-leftover falls back to removeTree + git worktree prune when admin metadata is broken", async (t) => {
  const h = createHarness(t);
  const { clone } = mkOriginAndClone("inbox-reg-broken-");
  // Register clone as a known repo via a task so WorktreeLeftovers recognizes it
  h.registry.upsertTask(makeTask({ repoRoot: clone, worktreePath: null, status: "done" }));
  const brokenDir = mkLinkedWorktree(clone, "feat/broken-meta", join(h.taskRoot, "broken-reg"));
  // Delete the checkout's `.git` link file while the main repo still registers it
  rmSync(join(brokenDir, ".git"));
  writeFileSync(join(brokenDir, "orphan.txt"), "local\n");
  utimesSync(brokenDir, HOUR_AGO, HOUR_AGO);

  const issueId = registeredCleanupIssueId("task/broken-reg");
  h.setIssues([makeIssue({ id: issueId, targetKind: "registered-leftover", path: brokenDir })]);

  const result = await h.cleanup.run([issueId]);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.cleaned.map((c) => c.id), [issueId]);
  assert.equal(existsSync(brokenDir), false, "broken registered leftover removed via fallback");
  assert.equal(gitIn(clone, "worktree", "list", "--porcelain").includes(brokenDir), false, "stale registration pruned");
});

// ---- Hard safety refusals -----------------------------------------------------------------------

test("refuses active-task for every non-terminal task status on both task-checkout and pool-slot", async (t) => {
  const h = createHarness(t);
  const { clone } = mkOriginAndClone("inbox-non-terminal-");
  const nonTerminal: TaskStatus[] = ["running", "dispatching", "hibernated", "backlog"];

  for (const status of nonTerminal) {
    const wt = mkLinkedWorktree(clone, `branch-${status}`, join(h.dir, `wt-${status}`));
    const task = makeTask({ repoRoot: clone, worktreePath: wt, status });
    h.registry.upsertTask(task);
    insertRetentionRow(task.id, "unpushed commits");
    const taskIssue = taskCleanupIssueId(task.id);

    const acquired = await h.manager.acquire({
      repositoryPath: clone,
      baseSha: gitIn(clone, "rev-parse", "HEAD"),
      owner: { kind: "task", key: `${task.id}:0` },
    });
    assert.equal(acquired.outcome, "acquired");
    if (acquired.outcome !== "acquired") return;
    db.prepare(`UPDATE worktree_slots SET state = 'quarantined', quarantine_category = 'state' WHERE id = ?`)
      .run(acquired.lease.slotId);
    const slotIssue = slotCleanupIssueId(acquired.lease.slotId);

    h.setIssues([
      makeIssue({ id: taskIssue, targetKind: "task-checkout", path: wt, cleanable: false }),
      makeIssue({ id: slotIssue, targetKind: "pool-slot", path: acquired.lease.path, cleanable: false }),
    ]);

    const result = await h.cleanup.run([taskIssue, slotIssue]);
    assert.deepEqual(result.cleaned, [], `status ${status} must not clean`);
    assert.equal(result.failed.length, 2);
    assert.equal(result.failed[0]!.code, "active-task", `task-checkout refused for ${status}`);
    assert.equal(result.failed[1]!.code, "active-task", `pool-slot refused for ${status}`);
    assert.equal(existsSync(wt), true, `worktree preserved for ${status}`);
    assert.notEqual(getTaskWorktreeRetention(task.id), null, `retention row preserved for ${status}`);
    assert.notEqual(h.manager.store.slot(acquired.lease.slotId), null, `pool slot preserved for ${status}`);

    // Clean up pool slot for next iteration
    db.prepare("DELETE FROM worktree_slots WHERE id = ?").run(acquired.lease.slotId);
  }
});

async function sixOwnerFixture(t: TestContext) {
  const h = createHarness(t);
  const { clone } = mkOriginAndClone("inbox-occupancy-");
  const taskWt = mkLinkedWorktree(clone, "feat/occ-task", join(h.dir, "occ-task"));
  const task = makeTask({ repoRoot: clone, worktreePath: taskWt, branch: "feat/occ-task", status: "done" });
  h.registry.upsertTask(task);
  insertRetentionRow(task.id, "unpushed commits");
  db.prepare("UPDATE task_worktree_retention SET generation=? WHERE task_id=?").run(taskResourceGeneration(task), task.id);

  // Quarantined pool slot
  const acquiredSlot = await h.manager.acquire({
    repositoryPath: clone,
    baseSha: gitIn(clone, "rev-parse", "HEAD"),
    owner: { kind: "manual", key: "inbox-occ-slot-owner" },
  });
  assert.ok(acquiredSlot.outcome === "acquired");
  db.prepare(`
    UPDATE worktree_slots
    SET state = 'quarantined', active_lease_id = NULL, active_owner_kind = NULL, active_owner_key = NULL,
        quarantine_category = 'state', quarantine_reason = 'dirty quarantined slot'
    WHERE id = ?
  `).run(acquiredSlot.lease.slotId);

  const leftoverDir = join(h.taskRoot, "occ-leftover");
  mkdirSync(leftoverDir, { recursive: true });
  writeFileSync(join(leftoverDir, "file.txt"), "work\n");
  utimesSync(leftoverDir, HOUR_AGO, HOUR_AGO);

  const regDir = mkLinkedWorktree(clone, "feat/occ-reg", join(h.taskRoot, "occ-registered"));
  writeFileSync(join(regDir, "dirty.txt"), "local\n");
  utimesSync(regDir, HOUR_AGO, HOUR_AGO);

  const unknownDir = join(h.taskRoot, "occ-unknown");
  mkdirSync(unknownDir, { recursive: true });
  writeFileSync(join(unknownDir, ".git"), "gitdir: /nonexistent-old-clone/.git/worktrees/occ-unknown\n");
  writeFileSync(join(unknownDir, "work.txt"), "data\n");
  utimesSync(unknownDir, HOUR_AGO, HOUR_AGO);

  const holdingContent = writeStuckHoldingEntry(h.holdingRoot, "200-abcdef12", "purging");

  const taskId = taskCleanupIssueId(task.id);
  const slotId = slotCleanupIssueId(acquiredSlot.lease.slotId);
  const leftId = leftoverCleanupIssueId("task/occ-leftover");
  const regId = registeredCleanupIssueId("task/occ-registered");
  const unknownId = unknownRepoCleanupIssueId("task/occ-unknown");
  const holdId = holdingCleanupIssueId("200-abcdef12");
  const allIds = [taskId, slotId, leftId, regId, unknownId, holdId];

  h.setIssues([
    makeIssue({ id: taskId, targetKind: "task-checkout", path: taskWt }),
    makeIssue({ id: slotId, targetKind: "pool-slot", sweepClass: "pool-lease", path: acquiredSlot.lease.path }),
    makeIssue({ id: leftId, targetKind: "leftover", path: leftoverDir, repoRoot: clone }),
    makeIssue({ id: regId, targetKind: "registered-leftover", path: regDir, repoRoot: clone }),
    makeIssue({ id: unknownId, targetKind: "unknown-repository", path: unknownDir }),
    makeIssue({ id: holdId, targetKind: "holding-entry", path: "/state/worktrees/200-abcdef12" }),
  ]);

  return { h, clone, taskWt, acquiredSlot, leftoverDir, regDir, unknownDir, holdingContent,
    allIds, leftId, slotId, regId, unknownId };
}

test("refuses both live occupants and unknown-occupancy as code 'occupied' across all 6 classes", async (t) => {
  const { h, clone, taskWt, acquiredSlot, leftoverDir, regDir, unknownDir, holdingContent,
    allIds, leftId, slotId, regId, unknownId } = await sixOwnerFixture(t);
  // Case A: live occupants across all 6 classes
  h.setOccupancy(async (paths) => new Map(paths.map((p) => [p, {
    status: "known" as const,
    occupants: [{ pid: 4242, ppid: 1, startRaw: "now", startMs: 1, command: "vim", cwd: p, knownOwner: null }],
  }])));
  const liveRes = await h.cleanup.run(allIds);
  assert.deepEqual(liveRes.cleaned, []);
  assert.deepEqual(liveRes.failed.map((f) => f.code), allIds.map(() => "occupied"));
  assert.equal(existsSync(taskWt), true);
  assert.notEqual(h.manager.store.slot(acquiredSlot.lease.slotId), null);
  assert.equal(existsSync(acquiredSlot.lease.path), true);
  assert.equal(existsSync(leftoverDir), true);
  assert.equal(existsSync(regDir), true);
  assert.equal(gitIn(clone, "worktree", "list", "--porcelain").includes(regDir), true);
  assert.equal(existsSync(unknownDir), true);
  assert.equal(existsSync(holdingContent), true);

  // Case B: unknown-occupancy across all 6 classes
  h.setOccupancy(async (paths) => new Map(paths.map((p) => [p, {
    status: "unknown" as const,
    reason: "lsof timed out",
  }])));
  const unknownRes = await h.cleanup.run(allIds);
  assert.deepEqual(unknownRes.cleaned, []);
  assert.deepEqual(unknownRes.failed.map((f) => f.code), allIds.map(() => "occupied"));
  assert.equal(existsSync(taskWt), true);
  assert.notEqual(h.manager.store.slot(acquiredSlot.lease.slotId), null);
  assert.equal(existsSync(acquiredSlot.lease.path), true);
  assert.equal(existsSync(leftoverDir), true);
  assert.equal(existsSync(regDir), true);
  assert.equal(existsSync(unknownDir), true);
  assert.equal(existsSync(holdingContent), true);

  // Case C: active launch/dispatch use reservation
  h.setOccupancy(async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])));
  {
    using _use = reserveWorktreeUse([leftoverDir]);
    const reservedRes = await h.cleanup.run([leftId]);
    assert.deepEqual(reservedRes.cleaned, []);
    assert.equal(reservedRes.failed[0]!.code, "occupied");
    assert.equal(existsSync(leftoverDir), true);
  }

  // Case D: second occupancy recheck right before mutation (freshOccupancy in pool-slot,
  // recheckDirectGuard in registered-leftover and unknown-repository)
  const checkCounts = new Map<string, number>();
  const recheckPaths = new Set([
    canonicalWorktreePath(acquiredSlot.lease.path),
    canonicalWorktreePath(regDir),
    canonicalWorktreePath(unknownDir),
  ]);
  h.setOccupancy(async (paths) => new Map(paths.map((p) => {
    const key = canonicalWorktreePath(p);
    if (recheckPaths.has(key)) {
      const next = (checkCounts.get(key) ?? 0) + 1;
      checkCounts.set(key, next);
      if (next >= 2) {
        return [p, {
          status: "known" as const,
          occupants: [{ pid: 5150, ppid: 1, startRaw: "now", startMs: 1, command: "bash", cwd: p, knownOwner: null }],
        }];
      }
    }
    return [p, { status: "known" as const, occupants: [] }];
  })));
  const recheckRes = await h.cleanup.run([slotId, regId, unknownId]);
  assert.deepEqual(recheckRes.cleaned, []);
  assert.deepEqual(recheckRes.failed.map((f) => f.code), ["occupied", "occupied", "occupied"]);
  for (const key of recheckPaths) {
    assert.ok((checkCounts.get(key) ?? 0) >= 2, `second occupancy recheck ran for ${key}`);
  }
  assert.notEqual(h.manager.store.slot(acquiredSlot.lease.slotId), null, "slot preserved after post-release occupancy refusal");
  assert.equal(existsSync(acquiredSlot.lease.path), true);
  assert.equal(existsSync(regDir), true, "registered leftover preserved after recheckDirectGuard refusal");
  assert.equal(gitIn(clone, "worktree", "list", "--porcelain").includes(regDir), true);
  assert.equal(existsSync(unknownDir), true, "unknown-repository folder preserved after recheckDirectGuard refusal");
});

test("refuses mismatched classification targets in direct leftover removers", async (t) => {
  const h = createHarness(t);
  const { clone } = mkOriginAndClone("inbox-classify-guard-");
  // Register `clone` as a known repository via a task row
  h.registry.upsertTask(makeTask({ repoRoot: clone, worktreePath: null, status: "done" }));

  // 1. Dangling `.git` link pointing to a KNOWN repository (orphaned, NOT unknown-repository)
  const knownCommonDir = gitIn(clone, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const knownOrphanDir = join(h.taskRoot, "known-repo-orphan");
  mkdirSync(knownOrphanDir, { recursive: true });
  writeFileSync(join(knownOrphanDir, ".git"), `gitdir: ${join(knownCommonDir, "worktrees", "gone-wt")}\n`);
  writeFileSync(join(knownOrphanDir, "keep.txt"), "known repo file\n");
  utimesSync(knownOrphanDir, HOUR_AGO, HOUR_AGO);

  // 2. Plain residue directory (no `.git` link at all)
  const plainResidueDir = join(h.taskRoot, "plain-not-unknown");
  mkdirSync(plainResidueDir, { recursive: true });
  writeFileSync(join(plainResidueDir, "notes.txt"), "plain\n");
  utimesSync(plainResidueDir, HOUR_AGO, HOUR_AGO);

  // 3. Registered Git worktree
  const registeredDir = mkLinkedWorktree(clone, "feat/classify-reg", join(h.taskRoot, "still-registered"));
  writeFileSync(join(registeredDir, "dirty.txt"), "work\n");
  utimesSync(registeredDir, HOUR_AGO, HOUR_AGO);

  // 4. Unknown-repository dangling link
  const unknownRepoDir = join(h.taskRoot, "actual-unknown-repo");
  mkdirSync(unknownRepoDir, { recursive: true });
  writeFileSync(join(unknownRepoDir, ".git"), "gitdir: /unrecognized-clone/.git/worktrees/actual-unknown-repo\n");
  writeFileSync(join(unknownRepoDir, "data.txt"), "unknown\n");
  utimesSync(unknownRepoDir, HOUR_AGO, HOUR_AGO);

  // 5. Standalone Git repository (`.git` is a directory, not a linked worktree)
  const standaloneDir = join(h.taskRoot, "standalone-repo");
  seedGitRepo(standaloneDir, { files: { "README.md": "standalone\n" } });
  utimesSync(standaloneDir, HOUR_AGO, HOUR_AGO);

  const wrongUnknownKnown = unknownRepoCleanupIssueId("task/known-repo-orphan");
  const wrongUnknownPlain = unknownRepoCleanupIssueId("task/plain-not-unknown");
  const wrongLeftoverReg = leftoverCleanupIssueId("task/still-registered");
  const wrongLeftoverUnknown = leftoverCleanupIssueId("task/actual-unknown-repo");
  const wrongRegStandalone = registeredCleanupIssueId("task/standalone-repo");
  const ids = [
    wrongUnknownKnown,
    wrongUnknownPlain,
    wrongLeftoverReg,
    wrongLeftoverUnknown,
    wrongRegStandalone,
  ];

  h.setIssues([
    makeIssue({ id: wrongUnknownKnown, targetKind: "unknown-repository", path: knownOrphanDir }),
    makeIssue({ id: wrongUnknownPlain, targetKind: "unknown-repository", path: plainResidueDir }),
    makeIssue({ id: wrongLeftoverReg, targetKind: "leftover", path: registeredDir }),
    makeIssue({ id: wrongLeftoverUnknown, targetKind: "leftover", path: unknownRepoDir }),
    makeIssue({ id: wrongRegStandalone, targetKind: "registered-leftover", path: standaloneDir }),
  ]);

  const result = await h.cleanup.run(ids);
  assert.deepEqual(result.cleaned, [], "no misclassified target may be deleted");
  assert.equal(result.failed.length, 5);
  assert.equal(result.failed[0]!.code, "fs-error");
  assert.match(result.failed[0]!.error, /known repository/i);
  assert.equal(result.failed[1]!.code, "fs-error");
  assert.match(result.failed[1]!.error, /not an unknown-repository leftover/i);
  assert.equal(result.failed[2]!.code, "git-error");
  assert.equal(result.failed[3]!.code, "fs-error");
  assert.match(result.failed[3]!.error, /unknown repository/i);
  assert.equal(result.failed[4]!.code, "fs-error");
  assert.match(result.failed[4]!.error, /standalone repository/i);

  assert.equal(existsSync(knownOrphanDir), true, "known-repo orphan survives wrong unknown-repo remover");
  assert.equal(existsSync(plainResidueDir), true, "plain residue survives wrong unknown-repo remover");
  assert.equal(existsSync(registeredDir), true, "registered worktree survives plain leftover remover");
  assert.equal(gitIn(clone, "worktree", "list", "--porcelain").includes(registeredDir), true);
  assert.equal(existsSync(unknownRepoDir), true, "unknown-repo folder survives plain leftover remover");
  assert.equal(existsSync(standaloneDir), true, "standalone repo survives registered remover");
});

test("refuses task cleanup when settleArchivesBeforeTeardown fails and preserves retention row", async (t) => {
  const libDir = realpathSync(tempDir("inbox-scout-lib-"));
  t.after(() => rmSync(libDir, { recursive: true, force: true }));
  let h!: Harness;
  const failingArchives = new ArchiveManager({
    root: libDir,
    tasks: new RegistryArchiveTaskGateway({
      getTask: (id: string) => h.registry.getTask(id) ?? getTask(id) ?? undefined,
      listTasks: () => h.registry.listTasks(),
    } as unknown as Registry),
    intervalMs: null,
    watch: false,
    log: () => {},
    rename: () => Promise.reject(new Error("the archive volume disappeared")),
  });
  h = createHarness(t, { archives: failingArchives });

  const { clone } = mkOriginAndClone("inbox-scout-");
  const scoutWt = mkLinkedWorktree(clone, "scout/run-1", join(h.dir, "scout-wt"));
  mkdirSync(join(scoutWt, "docs", "reports", "resume"), { recursive: true });
  writeFileSync(
    join(scoutWt, "docs", "reports", "resume", "report.html"),
    "<!doctype html><html><head><title>Scout</title></head><body><h1>Findings</h1><p>Report body.</p></body></html>",
  );
  const scout = makeTask({
    kind: "scout",
    repoRoot: clone,
    worktreePath: scoutWt,
    branch: null,
    provider: "git",
    status: "failed",
  });
  h.registry.upsertTask(scout);
  insertRetentionRow(scout.id, "archive could not be published");
  const issueId = taskCleanupIssueId(scout.id);
  h.setIssues([makeIssue({ id: issueId, targetKind: "task-checkout", path: scoutWt })]);

  const result = await h.cleanup.run([issueId]);
  assert.deepEqual(result.cleaned, []);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0]!.id, issueId);
  assert.match(result.failed[0]!.error, /archive|published/i);
  assert.equal(existsSync(scoutWt), true, "scout worktree preserved when archive settlement refuses");
  assert.equal(getTask(scout.id)?.worktreePath, scoutWt);
  assert.notEqual(getTaskWorktreeRetention(scout.id), null, "retention row preserved on archive failure");
});

test("refuses path-escape and symlink removal attempts", async (t) => {
  const h = createHarness(t);
  const outside = join(h.dir, "outside-secret");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "precious.txt"), "do not delete\n");

  const symlinked = join(h.taskRoot, "sneaky-link");
  symlinkSync(outside, symlinked);

  const escapeId = leftoverCleanupIssueId("task/../outside-secret");
  const linkLeftoverId = leftoverCleanupIssueId("task/sneaky-link");
  const linkUnknownId = unknownRepoCleanupIssueId("task/sneaky-link");
  const linkRegId = registeredCleanupIssueId("task/sneaky-link");

  h.setIssues([
    makeIssue({ id: escapeId, targetKind: "leftover", path: outside }),
    makeIssue({ id: linkLeftoverId, targetKind: "leftover", path: symlinked }),
    makeIssue({ id: linkUnknownId, targetKind: "unknown-repository", path: symlinked }),
    makeIssue({ id: linkRegId, targetKind: "registered-leftover", path: symlinked }),
  ]);

  const result = await h.cleanup.run([escapeId, linkLeftoverId, linkUnknownId, linkRegId]);
  assert.deepEqual(result.cleaned, []);
  assert.equal(result.failed.length, 4);
  for (const failure of result.failed) assert.equal(failure.code, "fs-error");
  assert.equal(existsSync(join(outside, "precious.txt")), true, "outside directory untouched");
  assert.equal(existsSync(symlinked), true, "symlink not followed or deleted");
});

// ---- Multi-repo mid-reclaim partial failure -----------------------------------------------------

test("multi-repo mid-reclaim partial failure preserves retention row and surviving checkout until retry succeeds", async (t) => {
  const h = createHarness(t);
  const { clone: repo1 } = mkOriginAndClone("inbox-multi-1-");
  const { clone: repo2 } = mkOriginAndClone("inbox-multi-2-");
  const wt1 = mkLinkedWorktree(repo1, "feat/multi-1", join(h.dir, "multi-wt-1"));
  const wt2 = mkLinkedWorktree(repo2, "feat/multi-2", join(h.dir, "multi-wt-2"));
  writeFileSync(join(wt1, "dirty1.txt"), "repo1 dirty\n");
  writeFileSync(join(wt2, "dirty2.txt"), "repo2 dirty\n");
  // Lock repo 2's worktree so `git worktree remove --force` fails mid-reclaim while repo 1 succeeds
  gitIn(repo2, "worktree", "lock", "--reason", "simulate partial teardown failure", wt2);

  const task = makeTask({
    repoRoot: repo1,
    worktreePath: wt1,
    branch: "feat/multi-1",
    provider: "git",
    status: "done",
    extraRepos: [{
      repoRoot: repo2,
      worktreePath: wt2,
      branch: "feat/multi-2",
      baseSha: null,
      provider: "git",
      worktreeLeaseId: null,
      prUrl: null,
      prState: null,
      mergedAt: null,
    }],
  });
  h.registry.upsertTask(task);
  insertRetentionRow(task.id, "tracked changes and untracked files");
  const issueId = taskCleanupIssueId(task.id);
  h.setIssues([makeIssue({
    id: issueId,
    targetKind: "task-checkout",
    sweepClass: "task-checkout",
    path: wt1,
    checkoutCount: 2,
    label: task.title,
  })]);

  // First attempt: repo 1 releases, repo 2 fails -> retention row and task issue MUST remain
  const first = await h.cleanup.run([issueId]);
  assert.deepEqual(first.cleaned, []);
  assert.equal(first.failed.length, 1);
  assert.equal(first.failed[0]!.id, issueId);
  assert.equal(existsSync(wt1), false, "repo 1 worktree was released");
  assert.equal(existsSync(wt2), true, "repo 2 worktree survived failure");

  const afterPartial = getTask(task.id)!;
  assert.equal(afterPartial.worktreePath, null, "repo 1 cleared on task row");
  assert.equal(afterPartial.extraRepos[0]!.worktreePath, wt2, "repo 2 still recorded on task row");
  assert.notEqual(getTaskWorktreeRetention(task.id), null, "retention row MUST NOT be deleted on partial failure");
  assert.deepEqual(first.state.issues.map((i) => i.id), [issueId], "state.issues retains task for retry");

  // Clear the fault on repo 2 and retry
  gitIn(repo2, "worktree", "unlock", wt2);
  const retry = await h.cleanup.run([issueId]);
  assert.deepEqual(retry.failed, []);
  assert.deepEqual(retry.cleaned.map((c) => c.id), [issueId]);
  assert.equal(existsSync(wt2), false, "repo 2 worktree released on retry");
  assert.equal(getTask(task.id)!.extraRepos[0]!.worktreePath, null, "repo 2 cleared on task row");
  assert.equal(getTaskWorktreeRetention(task.id), null, "retention row deleted once reclaim returns ok:true");
  assert.deepEqual(retry.state.issues, [], "task issue dropped after full reclaim");
});

// ---- Batch partial failure ----------------------------------------------------------------------

test("batch partial failure cleans unoccupied items and reports occupied item without aborting", async (t) => {
  const h = createHarness(t);
  const d1 = join(h.taskRoot, "batch-clean-1");
  const d2 = join(h.taskRoot, "batch-occupied-2");
  const d3 = join(h.taskRoot, "batch-clean-3");
  for (const d of [d1, d2, d3]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "work.txt"), "data\n");
    utimesSync(d, HOUR_AGO, HOUR_AGO);
  }
  const canonicalOccupied = canonicalWorktreePath(d2);
  h.setOccupancy(async (paths) => new Map(paths.map((p) => [
    p,
    canonicalWorktreePath(p) === canonicalOccupied
      ? {
          status: "known" as const,
          occupants: [{ pid: 9999, ppid: 1, startRaw: "now", startMs: 1, command: "zsh", cwd: p, knownOwner: null }],
        }
      : { status: "known" as const, occupants: [] },
  ])));

  const id1 = leftoverCleanupIssueId("task/batch-clean-1");
  const id2 = leftoverCleanupIssueId("task/batch-occupied-2");
  const id3 = leftoverCleanupIssueId("task/batch-clean-3");
  h.setIssues([
    makeIssue({ id: id1, targetKind: "leftover", path: d1, label: "batch-clean-1" }),
    makeIssue({ id: id2, targetKind: "leftover", path: d2, label: "batch-occupied-2" }),
    makeIssue({ id: id3, targetKind: "leftover", path: d3, label: "batch-clean-3" }),
  ]);

  const res = await h.app.request("/api/worktrees/inbox-cleanup", {
    method: "POST",
    headers: LOOPBACK_HEADERS,
    body: JSON.stringify({ itemIds: [id1, id2, id3] }),
  });
  assert.equal(res.status, 200);
  const body = await res.json() as InboxWorktreeCleanupResult;
  assert.deepEqual(body.cleaned.map((c) => c.id), [id1, id3]);
  assert.equal(body.failed.length, 1);
  assert.equal(body.failed[0]!.id, id2);
  assert.equal(body.failed[0]!.code, "occupied");
  assert.equal(existsSync(d1), false);
  assert.equal(existsSync(d2), true, "occupied item preserved");
  assert.equal(existsSync(d3), false);
  assert.deepEqual(body.state.issues.map((i) => i.id), [id2], "state.issues dropped the 2 cleaned items immediately");
});

// ---- Pool-slot live terminal task, manual, and check owners + failure classification ------------

test("cleans pool slots owned by a live finished task (guarding secondary checkouts), manual lease, and check lease", async (t) => {
  const h = createHarness(t);
  const { clone: repo1 } = mkOriginAndClone("inbox-slot-owners-1-");
  const { clone: repo2 } = mkOriginAndClone("inbox-slot-owners-2-");

  // 1. Live terminal task owning a pool slot (primary) + a secondary disposable Git checkout
  const taskId = `inbox-cleanup-live-slot-task-${++seq}`;
  const acquiredTaskSlot = await h.manager.acquire({
    repositoryPath: repo1,
    baseSha: gitIn(repo1, "rev-parse", "HEAD"),
    owner: { kind: "task", key: `${taskId}:0` },
  });
  assert.equal(acquiredTaskSlot.outcome, "acquired");
  if (acquiredTaskSlot.outcome !== "acquired") return;
  const secondaryWt = mkLinkedWorktree(repo2, "feat/slot-secondary", join(h.dir, "slot-secondary-wt"));
  writeFileSync(join(secondaryWt, "uncommitted.txt"), "important local file\n");

  const finishedTask = makeTask({
    id: taskId,
    repoRoot: repo1,
    worktreePath: acquiredTaskSlot.lease.path,
    branch: "feat/slot-primary",
    provider: "mission",
    worktreeLeaseId: acquiredTaskSlot.lease.leaseId,
    status: "done",
    extraRepos: [{
      repoRoot: repo2,
      worktreePath: secondaryWt,
      branch: "feat/slot-secondary",
      baseSha: null,
      provider: "git",
      worktreeLeaseId: null,
      prUrl: null,
      prState: null,
      mergedAt: null,
    }],
  });
  // Flag the slot as an operator quarantine while still holding the finished task's active lease
  db.prepare(`UPDATE worktree_slots SET state = 'quarantined', quarantine_category = 'state', quarantine_reason = 'dirty slot' WHERE id = ?`)
    .run(acquiredTaskSlot.lease.slotId);
  h.registry.upsertTask(finishedTask);
  insertRetentionRow(finishedTask.id, "secondary checkout has untracked files");
  const taskSlotIssueId = slotCleanupIssueId(acquiredTaskSlot.lease.slotId);

  // When the secondary Git checkout is occupied, cleaning the pool slot MUST refuse as occupied
  const canonicalSecondary = canonicalWorktreePath(secondaryWt);
  h.setOccupancy(async (paths) => new Map(paths.map((p) => [
    p,
    canonicalWorktreePath(p) === canonicalSecondary
      ? {
          status: "known" as const,
          occupants: [{ pid: 7777, ppid: 1, startRaw: "now", startMs: 1, command: "vim", cwd: p, knownOwner: null }],
        }
      : { status: "known" as const, occupants: [] },
  ])));
  h.setIssues([makeIssue({
    id: taskSlotIssueId,
    targetKind: "pool-slot",
    sweepClass: "pool-lease",
    path: acquiredTaskSlot.lease.path,
  })]);

  const blocked = await h.cleanup.run([taskSlotIssueId]);
  assert.deepEqual(blocked.cleaned, []);
  assert.equal(blocked.failed[0]!.code, "occupied");
  assert.equal(existsSync(secondaryWt), true, "occupied secondary Git checkout preserved");
  assert.notEqual(getTaskWorktreeRetention(finishedTask.id), null, "retention row preserved on refusal");

  // Once idle, cleaning the pool slot reclaims the task, releases the slot, and deletes retention
  h.setOccupancy(async (paths) => new Map(paths.map((p) => [p, { status: "known" as const, occupants: [] }])));
  const cleanedTaskSlot = await h.cleanup.run([taskSlotIssueId]);
  assert.deepEqual(cleanedTaskSlot.failed, []);
  assert.deepEqual(cleanedTaskSlot.cleaned.map((c) => c.id), [taskSlotIssueId]);
  assert.equal(h.manager.store.slot(acquiredTaskSlot.lease.slotId)?.state, "available");
  assert.equal(existsSync(secondaryWt), false, "secondary checkout reclaimed with task");
  assert.equal(getTaskWorktreeRetention(finishedTask.id), null, "retention row deleted after reclaim ok");

  // 2. Active manual lease on a pool slot
  const acquiredManual = await h.manager.acquire({
    repositoryPath: repo1,
    baseSha: gitIn(repo1, "rev-parse", "HEAD"),
    owner: { kind: "manual", key: "inbox-manual-slot" },
  });
  assert.equal(acquiredManual.outcome, "acquired");
  if (acquiredManual.outcome !== "acquired") return;
  const manualSlotIssueId = slotCleanupIssueId(acquiredManual.lease.slotId);

  // 3. Active check lease on a pool slot
  const checkAttemptId = `inbox-check-attempt-${++seq}`;
  const acquiredCheck = await h.manager.acquire({
    repositoryPath: repo1,
    baseSha: gitIn(repo1, "rev-parse", "HEAD"),
    owner: { kind: "check", key: checkAttemptId },
  });
  assert.equal(acquiredCheck.outcome, "acquired");
  if (acquiredCheck.outcome !== "acquired") return;
  const checkStore = new CheckLeaseStore(db);
  checkStore.insertHeld({
    attemptId: checkAttemptId,
    submissionId: "sub-inbox-check",
    nodeId: "check-inbox",
    repoRoot: repo1,
    leasePath: acquiredCheck.lease.path,
    holderToken: acquiredCheck.lease.leaseId,
    provider: "mission",
    leaseId: acquiredCheck.lease.leaseId,
    now: Date.now(),
  });
  t.after(() => checkStore.delete(checkAttemptId));
  const checkSlotIssueId = slotCleanupIssueId(acquiredCheck.lease.slotId);

  h.setIssues([
    makeIssue({ id: manualSlotIssueId, targetKind: "pool-slot", sweepClass: "pool-lease", path: acquiredManual.lease.path }),
    makeIssue({ id: checkSlotIssueId, targetKind: "pool-slot", sweepClass: "pool-lease", path: acquiredCheck.lease.path }),
  ]);

  const ownerRes = await h.cleanup.run([manualSlotIssueId, checkSlotIssueId]);
  assert.deepEqual(ownerRes.failed, []);
  assert.deepEqual(ownerRes.cleaned.map((c) => c.id), [manualSlotIssueId, checkSlotIssueId]);
  assert.equal(h.manager.store.slot(acquiredManual.lease.slotId)?.state, "available");
  assert.equal(h.manager.store.slot(acquiredCheck.lease.slotId)?.state, "available");
});

test("classifyInboxCleanupFailure keeps git file-status prose as git-error and maps cleanup contention to occupied", () => {
  assert.equal(classifyInboxCleanupFailure("fatal: worktree contains modified or untracked files"), "git-error");
  assert.equal(classifyInboxCleanupFailure("this task's resources are already being cleaned up"), "occupied");
  assert.equal(classifyInboxCleanupFailure("scout archive could not be published"), "fs-error");
});

test("ordinary cleanup binds the reviewed case, durably refuses purge and replays the same receipt", async t => {
  const flag = overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  const source = join(h.taskRoot, "original");
  const content = writeStuckHoldingEntry(h.holdingRoot, "1-abcdef12", "moving", { source, originalPath: source });
  const state = await h.sweep.revalidateAttention();
  const issue = state.issues.find(row => row.path === content)!;
  const base = "/api/worktrees/inbox-cleanup/";
  const post = (path: string, data: unknown) => h.app.request(base + path, {
    method: "POST", headers: LOOPBACK_HEADERS, body: JSON.stringify(data),
  });
  const target = { id: issue.id, generation: issue.recovery!.generation };
  const request = { requestId: crypto.randomUUID(), action: "ordinary", targets: [target] };
  for (const step of ["preview", "execute"]) {
    const crossSite = await h.app.request(base + step, { method: "POST",
      headers: { ...LOOPBACK_HEADERS, origin: "https://example.org" }, body: JSON.stringify(request) });
    assert.equal(crossSite.status, 403);
  }
  const preview = await post("preview", request);
  assert.equal(preview.status, 200);
  assert.equal((await post("preview", { ...request, action: "force" })).status, 409);
  const review = await preview.json() as { token: string; targets: { reason: string }[] };
  assert.equal(review.targets[0]?.reason, "holding");
  for (const invalid of [
    { action: "force", removeEmpty: true }, { path: source }, { targets: [target, target] }, { targets: [{ ...target, id: "*" }] },
    { targets: Array.from({ length: 129 }, (_, i) => ({ ...target, id: i.toString(16).padStart(64, "0") })) },
  ]) assert.equal((await post("preview", { ...request, ...invalid })).status, 400);
  const execute = { requestId: request.requestId, action: request.action, token: review.token };
  assert.equal((await post("execute", { ...execute, action: "force" })).status, 409);
  assert.equal((await post("execute", { ...execute, requestId: crypto.randomUUID() })).status, 409);
  const [response, concurrent] = await Promise.all([post("execute", execute), post("execute", execute)]);
  assert.equal(response.status, 200);
  const receipt = await response.json() as { targets: { outcome: string; path: string }[] };
  assert.deepEqual(await concurrent.json(), receipt);
  assert.equal(receipt.targets[0]?.outcome, "blocked");
  assert.equal(receipt.targets[0]?.path, issue.path);
  assert.ok(existsSync(issue.path));
  assert.deepEqual(await (await post("execute", execute)).json(), receipt);
  assert.equal((await post("execute", { ...execute, token: "f".repeat(64) })).status, 409);
  const read = await h.app.request(base + "operations/" + request.requestId, { headers: LOOPBACK_HEADERS });
  assert.deepEqual(await read.json(), receipt);
  flag(false);
  assert.equal((await post("execute", execute)).status, 404);
});

test("ordinary deletion cannot fence a writer even after native exclusive staging of a linked checkout", async () => {
  const { fstatSync, writeSync } = await import("node:fs");
  ensureNativeStateLockAddon();
  const { nativePlanFiles } = await import("../src/server/plans/native.ts");
  const io = nativePlanFiles();
  const root = realpathSync(tempDir("delete-proof-"));
  const main = join(root, "main");
  seedGitRepo(main);
  const path = mkLinkedWorktree(main, "reviewed", join(root, "a"));
  const peer = mkLinkedWorktree(main, "peer", join(root, "peer"));
  const file = gitIn(path, "ls-files").trim().split("\n")[0]!;
  const parent = openSync(root, "r");
  const reviewed = openSync(path, "r");
  const writer = openSync(join(path, file), "r+");
  try {
    assert.equal(gitIn(path, "status", "--porcelain").trim(), "");
    assert.throws(() => io.renamePlanEntry(parent, "a", "peer", false));
    io.renamePlanEntry(parent, "a", "private", false);
    mkdirSync(path);
    writeFileSync(join(path, "sentinel"), "replacement");
    assert.equal(fstatSync(reviewed).ino, statSync(join(root, "private")).ino);
    writeSync(writer, "late edit");
    assert.match(readFileSync(join(root, "private", file), "utf8"), /^late edit/);
    assert.equal(readFileSync(join(path, "sentinel"), "utf8"), "replacement");
    assert.equal(gitIn(peer, "status", "--porcelain").trim(), "");
    console.log("deletion / task and registered leftover / linked Git", process.platform, statfsSync(root).type, "writer survived capture");
  } finally {
    closeSync(writer);
    closeSync(reviewed);
    closeSync(parent);
  }
});

test("ordinary review expires, cannot transfer across clients or restart, and skips a replaced directory", async t => {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  let now = Date.now();
  const create = () => new OrdinaryCleanup(h.sweep, h.operations, () => true, () => now);
  const service = create();
  const paths = ["2-abcdef12", "3-abcdef12"].map(id => writeStuckHoldingEntry(h.holdingRoot, id, "moving"));
  const state = await h.sweep.revalidateAttention();
  const targets = state.issues.filter(i => paths.includes(i.path)).map(issue => ({ id: issue.id, generation: issue.recovery!.generation }));
  const request = { requestId: crypto.randomUUID(), action: "ordinary" as const, targets };
  const { token } = service.preview(request, "local");
  const exec = { requestId: request.requestId, action: request.action, token };
  assert.throws(() => service.preview({ ...request, targets: targets.slice(1) }, "local"), /expired or changed/);
  await assert.rejects(service.execute(exec, "other"), /expired or changed/);
  await assert.rejects(create().execute(exec, "local"), /expired or changed/);
  now += 120_000;
  await assert.rejects(service.execute(exec, "local"), /expired or changed/);

  const fresh = service.preview({ ...request, requestId: crypto.randomUUID() }, "local");
  const path = paths[0]!;
  const held = h.operations.exclusive(async () => {
    renameSync(path, path + "-old");
    mkdirSync(path);
    writeFileSync(join(path, "sentinel"), "keep");
  });
  const result = await service.execute({ requestId: fresh.requestId, action: "ordinary", token: fresh.token }, "local");
  await held;
  assert.equal(result.targets.find(x => x.path === path)?.outcome, "skipped");
  assert.equal(result.targets.find(x => x.path === paths[1])?.outcome, "blocked");
  assert.equal(readFileSync(join(path, "sentinel"), "utf8"), "keep");
  for (const dir of [path + "-old", paths[1]!]) assert.equal(readFileSync(join(dir, "left.txt"), "utf8"), "stuck bytes\n");
  assert.deepEqual(h.events.filter(e => e.type === "worktree_cleanup_changed").slice(-1)[0]?.state?.receiptRevision, 2);
});

test("ordinary cleanup checks only a selected Git position, preserving local work, siblings and retention", async t => {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  const { clone } = mkOriginAndClone("ordinary-primary-");
  const secondary = mkOriginAndClone("ordinary-secondary-").clone;
  const path = mkLinkedWorktree(clone, "chosen", join(h.dir, "chosen"));
  const peer = mkLinkedWorktree(secondary, "sibling", join(h.dir, "sibling"));
  const task = makeTask({ repoRoot: clone, worktreePath: path, branch: "chosen",
    extraRepos: [{ repoRoot: secondary, worktreePath: peer, branch: "sibling", provider: "git",
      worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null }] });
  h.registry.upsertTask(task);
  insertRetentionRow(task.id, "untracked files and unpushed commits");
  db.prepare("UPDATE task_worktree_retention SET generation=? WHERE task_id=?").run(taskResourceGeneration(task), task.id);
  const retention = getTaskWorktreeRetention(task.id);
  gitIn(path, "checkout", "--detach");
  gitIn(path, "commit", "--allow-empty", "-qm", "detached unpublished work");
  writeFileSync(join(path, ".gitignore"), "ignored\n");
  writeFileSync(join(path, "ignored"), "preserve");
  writeFileSync(join(path, "staged"), "stage");
  gitIn(path, "add", "staged");
  writeFileSync(join(path, "staged"), "unstaged");
  writeFileSync(join(peer, "untracked"), "peer");
  const snapshot = () => [path, peer].map(dir => ({
    head: gitIn(dir, "rev-parse", "HEAD"), refs: gitIn(dir, "show-ref"),
    status: gitIn(dir, "status", "--porcelain", "--ignored"), link: readFileSync(join(dir, ".git"), "utf8"),
    index: gitIn(dir, "ls-files", "--stage"),
  }));
  const before = snapshot();
  const state = await h.sweep.revalidateAttention();
  assert.ok(state.issues.some(i => i.path === peer));
  const issue = state.issues.find(i => i.path === path)!;
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true);
  const request = { requestId: crypto.randomUUID(), action: "ordinary" as const,
    targets: [{ id: issue.id, generation: issue.recovery!.generation }] };
  const { token } = service.preview(request, "local");
  const result = await service.execute({ requestId: request.requestId, token, action: "ordinary" }, "local");
  assert.deepEqual(result.targets.map(r => [r.path, r.outcome, r.freedBytes]), [[path, "blocked", null]]);
  assert.equal(result.targets[0]?.reason, "local");
  assert.deepEqual(snapshot(), before);
  assert.equal(readFileSync(join(path, "ignored"), "utf8"), "preserve");
  assert.equal(readFileSync(join(path, "staged"), "utf8"), "unstaged");
  assert.equal(readFileSync(join(peer, "untracked"), "utf8"), "peer");
  assert.deepEqual(getTaskWorktreeRetention(task.id), retention);
  assert.equal(getTask(task.id)?.extraRepos[0]?.worktreePath, peer);
});

test("ordinary pool check skips a lease version change in the queue and never returns or destroys the slot", async t => {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  const { clone } = mkOriginAndClone("ordinary-lease-");
  const acquired = await h.manager.acquire({ repositoryPath: clone, baseSha: gitIn(clone, "rev-parse", "HEAD"),
    owner: { kind: "task", key: "inbox-cleanup-orphan:0" } });
  assert.equal(acquired.outcome, "acquired");
  if (acquired.outcome !== "acquired") return;
  const { lease } = acquired;
  const state = await h.sweep.revalidateAttention();
  const issue = state.issues.find(i => i.path === lease.path)!;
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true);
  const targets = [{ id: issue.id, generation: issue.recovery!.generation }];
  const prepare = () => service.preview({ requestId: crypto.randomUUID(), action: "ordinary", targets }, "local");
  const exec = ({ requestId, token }: ReturnType<typeof prepare>) => service.execute({ requestId, token, action: "ordinary" }, "local");
  const before = h.manager.store.slot(lease.slotId)!;
  const head = gitIn(lease.path, "rev-parse", "HEAD");
  const refused = (await exec(prepare())).targets[0]!;
  assert.equal(refused.outcome, "blocked");
  assert.equal(refused.reason, "reset");
  assert.deepEqual(h.manager.store.slot(lease.slotId), before);
  const reviewed = prepare();
  const competing = h.operations.exclusive(async () => {
    db.prepare("UPDATE worktree_slots SET version=version+1 WHERE id=?").run(lease.slotId);
  });
  const result = await exec(reviewed);
  await competing;
  assert.equal(result.targets[0]?.outcome, "skipped");
  assert.deepEqual(h.manager.store.slot(lease.slotId), { ...before, version: before.version + 1 });
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), head);
});

function ordinaryRequests(h: Harness) {
  const preview = (issues: WorktreeCleanupIssue[], requestId: string, removeEmpty = true) =>
    h.app.request("/api/worktrees/inbox-cleanup/preview", {
      method: "POST", headers: LOOPBACK_HEADERS, body: JSON.stringify({
        requestId, action: "ordinary", ...(removeEmpty && { removeEmpty }),
        targets: issues.map(issue => ({ id: issue.id, generation: issue.recovery!.generation })),
      }),
    });
  const prepare = async (issue: WorktreeCleanupIssue, removeEmpty = true) => {
    const response = await preview([issue], crypto.randomUUID(), removeEmpty);
    assert.equal(response.status, 200);
    return await response.json() as CleanupReview;
  };
  const execute = async ({ requestId, action, token }: CleanupReview) => {
    const response = await h.app.request("/api/worktrees/inbox-cleanup/execute", {
      method: "POST", headers: LOOPBACK_HEADERS, body: JSON.stringify({ requestId, action, token }),
    });
    assert.equal(response.status, 200);
    const receipt = CleanupReceipt.parse(await response.json());
    assert.deepEqual(cleanupReceipt(requestId), receipt);
    return receipt;
  };
  return { preview, prepare, execute };
}

async function emptyCase(t: TestContext, root: "task" | "check" = "task", reason = "Previous local changes") {
  if (process.platform === "darwin") ensureNativeStateLockAddon();
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  h.registry.applyDiscovery([]);
  const base = root === "task" ? h.taskRoot : h.checkRoot;
  const path = join(base, "reviewed-empty");
  mkdirSync(path);
  utimesSync(path, HOUR_AGO, HOUR_AGO);
  const peer = join(base, "other");
  mkdirSync(peer);
  writeFileSync(join(peer, "keep"), "peer");
  h.setIssues([makeIssue({ id: leftoverCleanupIssueId(root + "/reviewed-empty"), targetKind: "leftover",
    ownership: { kind: "unowned", origin: root === "task" ? "worktrees" : "check-worktrees" },
    path, reason, risks: [] })]);
  const state = await h.sweep.revalidateAttention();
  const issue = state.issues.find(row => row.path === path)!;
  const { prepare: review, execute } = ordinaryRequests(h);
  const prepare = (removeEmpty = true) => review(issue, removeEmpty);
  return { h, path, peer, prepare, execute, issue };
}

for (const root of ["task", "check"] as const) {
  test("ordinary cleanup refuses empty folder removal and preserves both paths in the " + root + " root", async t => {
    const { h, path, peer, prepare, execute } = await emptyCase(t, root);
    const before = statSync(path, { bigint: true }).ino;
    const checked = await execute(await prepare(false));
    const review = await prepare();
    const receipt = await execute(review);
    for (const row of [checked.targets[0]!, review.targets[0]!, receipt.targets[0]!]) {
      assert.equal(row.outcome, "blocked");
      if (process.platform === "darwin" && statfsSync(path).type === 26) assert.equal(row.reason, "capture");
      assert.equal(row.stagingPath, undefined);
      assert.equal(row.freedBytes, null);
    }
    assert.equal(statSync(path, { bigint: true }).ino, before);
    assert.deepEqual(readdirSync(path), []);
    assert.ok(!existsSync(join(h.dir, ".empty-worktree-staging")));
    writeFileSync(join(path, "new"), "keep");
    assert.deepEqual(await execute(review), receipt);
    assert.equal(readFileSync(join(path, "new"), "utf8"), "keep");
    assert.equal(readFileSync(join(peer, "keep"), "utf8"), "peer");
  });
}

test("ordinary admission rejects empty, stale and aliased selections without receipts and accepts 128 distinct targets", async t => {
  const { h, issue } = await emptyCase(t);
  const state = h.sweep.attentionState();
  const key = (i: number) => i.toString(16).padStart(64, "0");
  const issues = Array.from({ length: 128 }, (_, i) => ({
    ...issue, id: key(i), path: join(h.taskRoot, "fixture-" + i),
    recovery: { ...issue.recovery!, generation: key(200 + i), physical: key(400 + i), caseId: key(600 + i) },
  }));
  t.mock.method(h.sweep, "attentionState", () => ({ ...state, issues }));
  t.mock.method(h.sweep, "revalidateAttention", async () => h.sweep.attentionState());
  const targets = issues.map(i => ({ id: i.id, generation: i.recovery.generation }));
  const post = (step: string, body: unknown) => h.app.request("/api/worktrees/inbox-cleanup/" + step, {
    method: "POST", headers: LOOPBACK_HEADERS, body: JSON.stringify(body),
  });
  async function reject(selection: typeof targets, status: number) {
    const requestId = crypto.randomUUID();
    const response = await post("preview", { requestId, targets: selection, action: "ordinary" });
    assert.equal(response.status, status);
    assert.equal(cleanupReceipt(requestId), null);
  }
  await reject([], 400);
  await reject([{ ...targets[0]!, generation: key(901) }], 409);
  issues[1]!.recovery.physical = issues[0]!.recovery.physical;
  await reject(targets.slice(0, 2), 409);
  issues[1]!.recovery.physical = key(401);
  const requestId = crypto.randomUUID();
  const preview = await post("preview", { requestId, action: "ordinary", targets });
  assert.equal(preview.status, 200);
  const { token } = await preview.json() as { token: string };
  assert.equal((await post("execute", { requestId, action: "ordinary", token })).status, 200);
  assert.deepEqual(cleanupReceipt(requestId)!.targets.map(({ id, generation }) => ({ id, generation })), targets);
});

for (const mode of ["inspection failure", "capability revoked", "reservation denied", "clean registration"] as const) {
  test("ordinary execution records " + mode + " without modifying the checkout", async t => {
    const flag = overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
    const h = createHarness(t);
    const { clone } = mkOriginAndClone("ordinary-registered-");
    const path = mkLinkedWorktree(clone, "clean", join(h.taskRoot, "clean"));
    h.setIssues([makeIssue({ id: registeredCleanupIssueId("task/clean"), targetKind: "registered-leftover",
      path, repoRoot: clone, risks: [] })]);
    const state = await h.sweep.revalidateAttention();
    const issue = state.issues.find(i => i.path === path)!;
    const service = new OrdinaryCleanup(h.sweep, h.operations, () => true);
    const requestId = crypto.randomUUID();
    const action = "ordinary";
    const preview = service.preview({ requestId, action,
      targets: [{ id: issue.id, generation: issue.recovery!.generation }] }, "local");
    assert.equal(preview.targets[0]?.reason, "deletion");
    const before = [gitIn(path, "rev-parse", "HEAD"), readFileSync(join(path, ".git"), "utf8")];
    using _reservation = mode === "reservation denied" ? reserveWorktreeUse([path]) : null;
    if (mode === "inspection failure" || mode === "capability revoked") {
      t.mock.method(h.sweep, "revalidateAttention", async () => {
        assert.equal(cleanupReceipt(requestId)!.targets[0]?.outcome, "pending");
        if (mode === "inspection failure") throw new Error("incomplete observation");
        await Promise.resolve();
        flag(false);
        return state;
      });
    }
    const result = await service.execute({ requestId, token: preview.token, action }, "local");
    assert.deepEqual(cleanupReceipt(requestId), result);
    const row = result.targets[0]!;
    assert.deepEqual([row.outcome, row.reason, row.presence],
      mode === "reservation denied" ? ["blocked", "occupied", "registered"] :
      mode === "clean registration" ? ["blocked", "deletion", "registered"] : ["failed", "inspection", "unknown"]);
    assert.deepEqual([gitIn(path, "rev-parse", "HEAD"), readFileSync(join(path, ".git"), "utf8")], before);
    assert.equal(gitIn(path, "status", "--porcelain"), "");
  });
}

for (const swap of ["parent", "target", "late child"] as const) {
  test("ordinary inspection skips a changed " + swap, async t => {
    const { h, path, peer, prepare, execute } = await emptyCase(t);
    if (process.platform !== "darwin" || statfsSync(path).type !== 26) return t.skip("No directory pin");
    const review = await prepare();
    assert.equal(review.targets[0]?.reason, "capture");
    let injected = false;
    h.setOccupancy(async paths => {
      if (!injected) {
        injected = true;
        if (swap !== "late child") {
          const source = swap === "parent" ? h.taskRoot : path;
          renameSync(source, source + "-saved");
          mkdirSync(path, { recursive: true });
        }
        writeFileSync(join(path, "sentinel"), "replacement");
      }
      return new Map(paths.map(p => [p, { status: "known" as const, occupants: [] }]));
    });
    const result = await execute(review);
    assert.ok(injected);
    assert.equal(result.targets[0]?.outcome, "skipped");
    assert.deepEqual(await execute(review), result);
    assert.equal(readFileSync(join(path, "sentinel"), "utf8"), "replacement");
    assert.equal(readFileSync(join(swap === "parent" ? h.taskRoot + "-saved/other" : peer, "keep"), "utf8"), "peer");
  });
}

test("ordinary cleanup admits 64 outstanding reviews and restores capacity on consumption and expiry", async t => {
  const { h, path, issue, prepare, execute } = await emptyCase(t);
  const { preview } = ordinaryRequests(h);
  const supported = process.platform === "darwin" && statfsSync(path).type === 26;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const reviews: CleanupReview[] = [];
    for (let i = 0; i < 64; i++) reviews.push(await prepare());
    assert.equal(new Set(reviews.map(r => r.requestId)).size, 64);
    assert.equal(new Set(reviews.map(r => r.token)).size, 64);
    if (supported) assert.ok(reviews.every(r => r.targets[0]?.reason === "capture"));

    const overflow = async () => {
      const id = crypto.randomUUID();
      const response = await preview([issue], id);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: "Too many open reviews.", code: "unavailable" });
      assert.equal(cleanupReceipt(id), null);
      return id;
    };
    const next = await overflow();
    // Consume one review under a use reservation so the same case remains available.
    using use = reserveWorktreeUse([path]);
    assert.ok(use);
    const receipt = await execute(reviews[0]!);
    assert.equal(receipt.targets[0]?.outcome, "blocked");
    assert.equal((await preview([issue], next)).status, 200);
    const waiting = await overflow();
    t.mock.timers.tick(120_000);
    assert.equal((await preview([issue], waiting)).status, 200);
    assert.ok(existsSync(path));
  } finally {
    // Expire every remaining pin before the fixture is torn down.
    t.mock.timers.tick(120_000);
  }
});

test("ordinary removal refuses a conflicting Git registration acquired after empty-folder preview", async t => {
  const { h, path, prepare, execute } = await emptyCase(t);
  if (process.platform !== "darwin" || statfsSync(path).type !== 26) return t.skip("No directory pin");
  const { clone } = mkOriginAndClone("ordinary-late-registration-");
  assert.equal(await h.leftovers.ordinaryBlocker(path), null);
  const before = statSync(path, { bigint: true }).ino;
  const review = await prepare();
  assert.equal(review.targets[0]?.kind, "leftover");
  assert.equal(review.targets[0]?.reason, "capture");

  // Model an incomplete worktree move. Only Git's private backlink changes.
  // The reviewed folder stays empty, with no .git file to invalidate the pin.
  const linked = mkLinkedWorktree(clone, "late", join(h.dir, "late"));
  h.registry.upsertTask(makeTask({ repoRoot: clone, worktreePath: null }));
  const backlink = join(gitIn(linked, "rev-parse", "--absolute-git-dir"), "gitdir");
  const target = join(path, ".git") + "\n";
  writeFileSync(backlink, target);
  const registrations = gitIn(clone, "worktree", "list", "--porcelain");
  assert.ok(registrations.includes("worktree " + path + "\n"));
  const guard = t.mock.method(h.leftovers, "ordinaryBlocker");
  const receipt = await execute(review);
  assert.equal(guard.mock.callCount(), 1);
  assert.deepEqual(guard.mock.calls[0]!.arguments, [path]);
  assert.equal(await guard.mock.calls[0]!.result, "inspection");
  const row = receipt.targets[0]!;
  assert.deepEqual([row.path, row.outcome, row.reason, row.presence, row.freedBytes],
    [path, "blocked", "inspection", "unknown", null]);
  assert.equal(statSync(path, { bigint: true }).ino, before);
  assert.deepEqual(readdirSync(path), []);
  assert.equal(readFileSync(backlink, "utf8"), target);
  assert.equal(gitIn(clone, "worktree", "list", "--porcelain"), registrations);
  assert.ok(!existsSync(join(h.dir, ".empty-worktree-staging")));
});

for (const change of ["conflicting", "incomplete", "missing", "relative"] as const) {
  test("ordinary removal retains the folder when a Git backlink becomes " + change + " during occupancy inspection", async t => {
    const { h, path, prepare, execute } = await emptyCase(t);
    if (process.platform !== "darwin" || statfsSync(path).type !== 26) return t.skip("No directory pin");
    const { clone } = mkOriginAndClone("ordinary-occupancy-registration-");
    const linked = mkLinkedWorktree(clone, "late", join(h.dir, "late"));
    const backlink = join(gitIn(linked, "rev-parse", "--absolute-git-dir"), "gitdir");
    const target = change === "conflicting" ? join(path, ".git") + "\n" : change === "relative" ? "../other/.git\n" : "";
    const before = statSync(path, { bigint: true }).ino;
    const review = await prepare();
    assert.equal(review.targets[0]?.reason, "capture");
    let injected = false;
    h.setOccupancy(async paths => {
      if (!injected) {
        h.registry.upsertTask(makeTask({ repoRoot: clone, worktreePath: null }));
        if (change === "missing") rmSync(backlink);
        else writeFileSync(backlink, target);
        injected = true;
      }
      return new Map(paths.map(p => [p, { status: "known" as const, occupants: [] }]));
    });
    const receipt = await execute(review);
    assert.ok(injected);
    assert.equal(receipt.targets[0]?.reason, "inspection");
    assert.equal(receipt.targets[0]?.outcome, "blocked");
    assert.equal(statSync(path, { bigint: true }).ino, before);
    if (change === "missing") assert.ok(!existsSync(backlink));
    else assert.equal(readFileSync(backlink, "utf8"), target);
    if (change === "conflicting") {
      assert.ok(gitIn(clone, "worktree", "list", "--porcelain").includes("worktree " + path + "\n"));
    }
  });
}

for (const source of ["task repository", "pool", "unresolved task root"] as const) {
  test("ordinary removal refuses an unfenced " + source + " even without a conflicting backlink", async t => {
    const { h, path, prepare, execute } = await emptyCase(t);
    const root = join(h.dir, "repo");
    if (source !== "unresolved task root") {
      mkdirSync(root);
      seedGitRepo(root);
    }
    if (source === "pool") {
      h.manager.store.ensurePool({ id: crypto.randomUUID(), gitCommonDirectory: join(root, ".git"),
        mainCheckoutRoot: root, poolPath: join(h.dir, "pool"), now: Date.now() });
    } else {
      h.registry.upsertTask(makeTask({ repoRoot: root, worktreePath: null }));
    }
    const before = statSync(path, { bigint: true }).ino;
    const review = await prepare();
    assert.equal(review.targets[0]?.outcome, "blocked");
    const result = await execute(review);
    assert.equal(result.targets[0]?.outcome, "blocked");
    assert.equal(statSync(path, { bigint: true }).ino, before);
    assert.ok(!existsSync(join(h.dir, ".empty-worktree-staging")));
  });
}

test("ordinary removal refuses a backlink written in the first repository while inspecting the second", async t => {
  const { h, path, prepare, execute } = await emptyCase(t);
  if (process.platform !== "darwin" || statfsSync(path).type !== 26) return t.skip("No directory pin");
  const before = statSync(path, { bigint: true }).ino;
  const review = await prepare();
  assert.equal(review.targets[0]?.reason, "capture");
  const repos = ["first", "second"].map(name => {
    const { clone } = mkOriginAndClone("ordinary-registration-" + name + "-");
    const linked = mkLinkedWorktree(clone, name, join(h.dir, name));
    const backlink = join(gitIn(linked, "rev-parse", "--absolute-git-dir"), "gitdir");
    return { clone, backlink, original: readFileSync(backlink, "utf8") };
  });
  const [first, second] = [repos[0]!, repos[1]!];
  const target = join(path, ".git") + "\n";
  const inspected: string[] = [];
  const open = files.open;
  const hook = t.mock.method(files, "open", (...args: Parameters<typeof open>) => {
    if (inspected.length < 2) {
      if (args[0] === first.backlink) inspected.push("first");
      if (args[0] === second.backlink) {
        inspected.push("second");
        writeFileSync(first.backlink, target);
      }
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  // Both become known after preview. A negative scan still cannot authorize removal.
  for (const { clone } of repos) h.registry.upsertTask(makeTask({ repoRoot: clone, worktreePath: null }));
  const result = await execute(review);
  assert.deepEqual(inspected, ["first", "second"]);
  assert.equal(result.targets[0]?.outcome, "blocked");
  assert.equal(statSync(path, { bigint: true }).ino, before);
  assert.equal(readFileSync(first.backlink, "utf8"), target);
  assert.equal(readFileSync(second.backlink, "utf8"), second.original);
  assert.ok(gitIn(first.clone, "worktree", "list", "--porcelain").includes("worktree " + path + "\n"));
  assert.deepEqual(await execute(review), result);
});

test("ordinary removal respects the occupancy blocker at both preview and execution for an empty folder", async t => {
  const { path, prepare, execute } = await emptyCase(t, "task", "Process in use");
  const review = await prepare();
  const result = await execute(review);
  for (const { targets } of [review, result]) {
    assert.deepEqual([targets[0]?.outcome, targets[0]?.reason], ["blocked", "occupied"]);
  }
  assert.deepEqual(readdirSync(path), []);
});

test("ordinary removal rejects consent for two distinct empty folders without accepting a request", async t => {
  if (process.platform === "darwin") ensureNativeStateLockAddon();
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  h.registry.applyDiscovery([]);
  const paths = ["first", "second"].map(name => join(h.taskRoot, name));
  h.setIssues(paths.map(path => {
    mkdirSync(path);
    utimesSync(path, HOUR_AGO, HOUR_AGO);
    return makeIssue({ id: leftoverCleanupIssueId("task/" + basename(path)), targetKind: "leftover", path, risks: [] });
  }));
  const state = await h.sweep.revalidateAttention();
  const issues = paths.map(path => state.issues.find(issue => issue.path === path)!);
  assert.notEqual(issues[0]!.id, issues[1]!.id);
  assert.notEqual(issues[0]!.recovery!.physical, issues[1]!.recovery!.physical);
  const { preview } = ordinaryRequests(h);
  const before = paths.map(path => statSync(path, { bigint: true }).ino);
  assert.equal((await preview(issues, crypto.randomUUID(), false)).status, 200);
  const requestId = crypto.randomUUID();
  assert.equal((await preview(issues, requestId)).status, 400);
  assert.equal(cleanupReceipt(requestId), null);
  assert.deepEqual(paths.map(path => statSync(path, { bigint: true }).ino), before);
  assert.ok(!existsSync(join(h.dir, ".empty-worktree-staging")));
});

for (const kind of ["populated folder", "registered checkout"] as const) {
  test("ordinary removal blocks a " + kind + " at preview and execution", async t => {
    if (process.platform === "darwin") ensureNativeStateLockAddon();
    overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
    const h = createHarness(t);
    h.registry.applyDiscovery([]);
    const path = join(h.taskRoot, "protected");
    const clone = kind === "registered checkout" ? mkOriginAndClone("ordinary-protected-").clone : null;
    if (clone) {
      mkLinkedWorktree(clone, "protected", path);
    } else {
      mkdirSync(path);
      writeFileSync(join(path, ".hidden"), "unpublished");
    }
    utimesSync(path, HOUR_AGO, HOUR_AGO);
    const snapshot = () => ({
      inode: statSync(path, { bigint: true }).ino,
      files: readdirSync(path).sort().map(name => [name, readFileSync(join(path, name))]),
      registration: clone && gitIn(clone, "worktree", "list", "--porcelain"),
      head: clone && gitIn(path, "rev-parse", "HEAD"),
    });
    const before = snapshot();
    if (clone) assert.ok(before.registration?.includes(path));
    h.setIssues([makeIssue({
      id: clone ? registeredCleanupIssueId("task/protected") : leftoverCleanupIssueId("task/protected"),
      targetKind: clone ? "registered-leftover" : "leftover", path, repoRoot: clone,
      // The sweep already flagged local work. A first discovery at execution
      // would invalidate the review before the removal guard can run.
      risks: clone ? [] : ["local-changes"],
    })]);
    const issue = (await h.sweep.revalidateAttention()).issues.find(row => row.path === path)!;
    const { prepare, execute } = ordinaryRequests(h);
    const review = await prepare(issue);
    assert.equal(review.targets[0]?.outcome, "blocked");
    const reason = clone ? "deletion" : "local";
    assert.equal(review.targets[0]?.reason, reason);
    const receipt = await execute(review);
    assert.equal(receipt.targets.length, 1);
    assert.equal(receipt.targets[0]?.outcome, "blocked");
    assert.equal(receipt.targets[0]?.reason, reason);
    assert.equal(receipt.targets[0]?.freedBytes, null);
    assert.deepEqual(snapshot(), before);
    assert.ok(!existsSync(join(h.dir, ".empty-worktree-staging")));
  });
}

test("ordinary cleanup protects only the source slot of a scoped archive and all slots of an unscoped archive", () => {
  const root = realpathSync(tempDir("inbox-capture-"));
  const store = new ArchiveCaptureStore(db);
  const archives = new ArchiveManager({ root: join(root, "archives"), captureStore: store });
  const repos = ["repo-01", "repo-02"].map((slot, i) => {
    const path = join(root, slot);
    mkdirSync(path);
    return { slot, root: path, primary: i === 0, label: null, head: null };
  });
  for (const slot of ["repo-01", "repo-02", null]) {
    const job = store.reserve({
      operationKey: crypto.randomUUID(), kind: "scout", taskId: null, episodeId: null, sessionId: null,
      producerId: crypto.randomUUID(), title: "Pending report", question: null,
      origin: { agent: null, model: null, source: null }, repos, scope: slot ? { slot, directory: "report" } : null,
    });
    try {
      for (const repo of repos) assert.equal(archives.hasUnfinishedCapture(repo.root), !slot || repo.slot === slot);
    } finally {
      db.prepare("DELETE FROM archive_capture_jobs WHERE operation_key=?").run(job.operationKey);
    }
  }
});

for (const blocker of ["new owner", "process", "unknown occupancy", "hidden session", "unfinished archive"] as const) {
  for (const removeEmpty of [false, true]) {
    const mode = removeEmpty ? "removal request" : "Inbox check";
    test("ordinary " + mode + " revalidates after preview on " + blocker, async t => {
      const { h, path, peer, prepare, execute } = await emptyCase(t);
      if (process.platform !== "darwin" || statfsSync(path).type !== 26) return t.skip("No directory pin");
      const before = statSync(path, { bigint: true }).ino;
      const review = await prepare(removeEmpty);
      assert.equal(review.targets[0]?.outcome, "blocked");
      if (removeEmpty) assert.equal(review.targets[0]?.reason, "capture");
      const guard = join(h.dir, ".empty-worktree-staging");
      if (blocker === "new owner") {
        // A lost lease is no longer live, but the new holder still owns this path.
        const leases = new CheckLeaseStore(db);
        const attemptId = crypto.randomUUID();
        leases.insertHeld({ attemptId, submissionId: "fixture", nodeId: "fixture", holderToken: crypto.randomUUID(),
          provider: "git", repoRoot: h.dir, leasePath: path, now: Date.now() });
        t.after(() => leases.delete(attemptId));
        leases.setState(attemptId, "lost", Date.now());
      } else if (blocker === "unfinished archive") {
        const job = new ArchiveCaptureStore(db).reserve({
          operationKey: crypto.randomUUID(), kind: "checkout", taskId: null, episodeId: null, sessionId: null,
          producerId: crypto.randomUUID(), title: "Pending preservation", question: null,
          origin: { agent: null, model: null, source: null },
          repos: [{ slot: "repo-01", label: null, root: path, head: null, primary: true }],
        });
        t.after(() => { db.prepare("DELETE FROM archive_capture_jobs WHERE operation_key=?").run(job.operationKey); });
      } else if (blocker === "hidden session") {
        h.registry.applyDiscovery([], [], new Set([path]));
      } else {
        h.setOccupancy(async paths => {
          return new Map(paths.map(p => [p, blocker === "unknown occupancy"
            ? { status: "unknown" as const, reason: "fixture scan failed" }
            : { status: "known" as const, occupants: blocker === "process" ? [
              { pid: 4242, ppid: 1, startRaw: "now", startMs: 1, command: "vim", cwd: p, knownOwner: null },
            ] : [] }]));
        });
      }
      const receipt = await execute(review);
      assert.ok(receipt.finishedAt);
      const row = cleanupReceipt(review.requestId)!.targets[0]!;
      const changed = blocker === "new owner";
      assert.deepEqual([row.path, row.outcome, row.reason, row.presence, row.freedBytes], [
        path, changed ? "skipped" : "blocked", changed ? "changed" : blocker === "unfinished archive" ? "archive" : "occupied",
        "unknown", null,
      ]);
      assert.equal(row.stagingPath, undefined);
      assert.ok(!existsSync(guard));
      assert.equal(statSync(path, { bigint: true }).ino, before);
      assert.deepEqual(readdirSync(path), []);
      assert.equal(readFileSync(join(peer, "keep"), "utf8"), "peer");
    });
  }
}

test("ordinary removal never displaces a substitute at the initial capture rename boundary", async t => {
  const { h, path, prepare, execute } = await emptyCase(t);
  if (process.platform !== "darwin" || statfsSync(path).type !== 26) return t.skip("No directory pin");
  const { interceptRemovalIO } = await import("./helpers/repository-artifact-fixture.ts");
  const { nativePlanFiles } = await import("../src/server/plans/native.ts");
  const io = nativePlanFiles();
  const other = join(h.taskRoot, "unrelated");
  mkdirSync(other);
  writeFileSync(join(other, "sentinel"), "unrelated");
  const inode = (folder: string) => statSync(folder, { bigint: true }).ino;
  const original = inode(path);
  const replacement = inode(other);
  let captures = 0;
  interceptRemovalIO(t, {
    renamePlanEntry(...args) {
      if (args[1] === basename(path)) {
        captures++;
        io.renamePlanEntry(args[0], args[1], basename(other), true);
      }
      io.renamePlanEntry(...args);
    },
  });
  const checked = await execute(await prepare(false));
  const review = await prepare();
  const receipt = await execute(review);
  assert.ok(existsSync(path), "the unrelated directory was moved out of the public checkout path");
  for (const row of [checked.targets[0]!, review.targets[0]!, receipt.targets[0]!]) {
    assert.deepEqual([row.outcome, row.reason, row.stagingPath], ["blocked", "capture", undefined]);
  }
  assert.ok(!existsSync(join(h.dir, ".empty-worktree-staging")));
  assert.equal(captures, 0);
  assert.equal(inode(path), original);
  assert.equal(inode(other), replacement);
  assert.equal(readFileSync(join(other, "sentinel"), "utf8"), "unrelated");
  assert.deepEqual(await execute(review), receipt);
});

function cleanupPost(h: Harness, step: string, data: unknown) {
  return h.app.request("/api/worktrees/inbox-cleanup/" + step, {
    method: "POST", headers: LOOPBACK_HEADERS, body: JSON.stringify(data),
  });
}

test("force review refuses all six shared owners at preview and execution without accepting a receipt", async t => {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const { h, clone, taskWt, acquiredSlot, leftoverDir, regDir, unknownDir, holdingContent } = await sixOwnerFixture(t);
  const { path, slotId } = acquiredSlot.lease;
  const snapshot = () => ({
    directories: [taskWt, path, leftoverDir, regDir, unknownDir, holdingContent].map(dir => statSync(dir, { bigint: true }).ino),
    contents: [join(leftoverDir, "file.txt"), join(regDir, "dirty.txt"), join(unknownDir, "work.txt"),
      join(holdingContent, "left.txt"), join(holdingContent, "../manifest.json")].map(file => readFileSync(file, "utf8")),
    slot: h.manager.store.slot(slotId),
    registrations: gitIn(clone, "worktree", "list", "--porcelain"),
    refs: gitIn(clone, "show-ref"),
  });
  const before = snapshot();
  const expected = {
    "task-checkout": "position", "pool-slot": "lease", leftover: "custody",
    "registered-leftover": "registration", "unknown-repository": "provenance", "holding-entry": "holding",
  };
  const { issues } = await h.sweep.revalidateAttention();
  assert.deepEqual(issues.map(i => i.targetKind).sort(), Object.keys(expected).sort());
  for (const issue of issues) {
    const requestId = crypto.randomUUID();
    const targets = [{ id: issue.id, generation: issue.recovery!.generation }];
    const response = await cleanupPost(h, "preview", { requestId, action: "force", targets });
    assert.equal(response.status, 200, issue.targetKind);
    const review = await response.json() as CleanupReview;
    assert.deepEqual(review.targets.map(row => [row.kind, row.outcome, row.reason]),
      [[issue.targetKind, "blocked", expected[issue.targetKind]]]);
    const execute = await cleanupPost(h, "execute", { action: "force", requestId, token: review.token });
    assert.equal(execute.status, 409, issue.targetKind);
    assert.equal(cleanupReceipt(requestId), null);
    assert.deepEqual(snapshot(), before, issue.targetKind);
  }
});

test("force review refuses unsupported shared storage at both routes, even for dirty leftovers", async t => {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  h.registry.applyDiscovery([]);
  const path = join(h.taskRoot, "protected");
  mkdirSync(path);
  writeFileSync(join(path, ".hidden"), "unpublished");
  utimesSync(path, HOUR_AGO, HOUR_AGO);
  h.setIssues([makeIssue({ id: leftoverCleanupIssueId("task/protected"), targetKind: "leftover", path,
    repoRoot: null, risks: ["local-changes"] })]);
  const issue = (await h.sweep.revalidateAttention()).issues.find(row => row.path === path)!;
  const request = { requestId: crypto.randomUUID(), action: "force",
    targets: [{ id: issue.id, generation: issue.recovery!.generation }] };
  const response = await cleanupPost(h, "preview", request);
  assert.equal(response.status, 200);
  const review = await response.json() as CleanupReview;
  assert.equal(review.targets[0]?.outcome, "blocked");
  assert.equal((await cleanupPost(h, "execute", { action: "force", requestId: request.requestId, token: review.token })).status, 409);
  assert.equal(cleanupReceipt(request.requestId), null);
  assert.equal(readFileSync(join(path, ".hidden"), "utf8"), "unpublished");
});

test("force review limits pins across independent selections and recovers capacity on cancellation", async t => {
  const { h, issue } = await emptyCase(t);
  const state = h.sweep.attentionState();
  const limit = WORKTREE_CLEANUP_ISSUE_LIMIT;
  const key = (i: number) => i.toString(16).padStart(64, "0");
  const rows = Array.from({ length: limit + 1 }, (_, i) => {
    const path = join(h.taskRoot, "candidate-" + i);
    mkdirSync(path);
    return { ...issue, id: key(i), path, recovery: { ...issue.recovery!, presence: "unregistered" as const,
      generation: key(1000 + i), physical: key(2000 + i), caseId: key(3000 + i) } };
  });
  // A newly visible checkout can need a review while earlier pages remain pinned.
  let page = rows.slice(0, limit);
  t.mock.method(h.sweep, "attentionState", () => ({ ...state, issues: page }));
  t.mock.method(h.sweep, "revalidateAttention", async () => h.sweep.attentionState());
  const pinned = new Set<string>();
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true, Date.now, {
    leftover: {
      supports: row => rows.some(r => r.path === row.path),
      pin({ path }) {
        pinned.add(path);
        return {
          fingerprint: path, inspect: async () => path, stagingPath: join(h.dir, "stage", basename(path)),
          loss: { branch: null, files: 0, ignored: 0, unpublished: null, unlock: false, heldCopy: false },
          [Symbol.dispose]() { pinned.delete(path); },
          async remove() { assert.fail("capacity checks must never remove a checkout"); },
        };
      },
    },
  });
  const prepare = async (selection: typeof rows) => {
    const targets = selection.map(r => ({ id: r.id, generation: r.recovery.generation }));
    const review = await service.prepare({ requestId: crypto.randomUUID(), action: "force", targets }, "local");
    assert.deepEqual(review.targets.map(row => row.outcome), targets.map(() => "ready"));
    return review;
  };
  const first = await prepare(page.slice(0, 1));
  const second = await prepare(page.slice(1));
  assert.equal(pinned.size, limit);
  page = rows.slice(limit);
  await assert.rejects(prepare(page), { status: 503, code: "unavailable", message: /Too many pinned worktrees/ });
  assert.equal(pinned.size, limit);
  assert.ok(!pinned.has(page[0]!.path));
  service.cancel(first, "local");
  assert.equal(pinned.size, limit - 1);
  assert.ok(!pinned.has(rows[0]!.path));
  const replacement = await prepare(page);
  assert.equal(pinned.size, limit);
  assert.ok(pinned.has(page[0]!.path));
  service.cancel(second, "local");
  service.cancel(replacement, "local");
  assert.equal(pinned.size, 0);
});

test("force review releases resources after a thrown pin and invalid loss, then confirms only the eligible peer", async t => {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const { cleanupRetryPaused, worktreeCleanupReserved } = await import("../src/server/worktrees/use-reservation.ts");
  const h = createHarness(t);
  const { clone } = mkOriginAndClone("force-preparation-");
  const checkout = (name: string) => mkLinkedWorktree(clone, name, join(h.taskRoot, name));
  const unavailable = checkout("pin-error");
  const invalid = checkout("invalid-loss");
  const peer = checkout("eligible");
  const paths = [unavailable, invalid, peer];
  for (const path of paths) writeFileSync(join(path, "draft"), basename(path));
  h.setIssues(paths.map(path => makeIssue({ path, repoRoot: clone, targetKind: "registered-leftover",
    id: registeredCleanupIssueId("task/" + basename(path)) })));
  const { issues } = await h.sweep.revalidateAttention();
  const targets = paths.map(path => {
    const issue = issues.find(row => row.path === path)!;
    return { id: issue.id, generation: issue.recovery!.generation };
  });
  const attempted: string[] = [];
  const disposed: string[] = [];
  const removals: string[] = [];
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true, Date.now, {
    "registered-leftover": {
      supports: row => paths.includes(row.path),
      pin({ path }) {
        attempted.push(path);
        if (path === unavailable) throw new Error("cannot acquire checkout handle");
        const inspect = () => readFileSync(join(path, "draft"), "utf8");
        return {
          fingerprint: inspect(), inspect: async () => inspect(), stagingPath: join(h.dir, "stage", basename(path)),
          loss: { branch: basename(path), files: path === invalid ? -1 : 1, ignored: 0,
            unpublished: 0, unlock: false, heldCopy: false },
          [Symbol.dispose]() { disposed.push(path); },
          async remove(live) {
            removals.push(path);
            if (path !== peer || !live()) return "changed";
            gitIn(clone, "worktree", "remove", "--force", peer);
            return "removed";
          },
        };
      },
    },
  });
  const requestId = crypto.randomUUID();
  const review = await service.prepare({ requestId, action: "force", targets }, "local");
  assert.deepEqual(attempted, paths);
  assert.deepEqual(review.targets.map(row => [row.path, row.outcome, row.reason, row.loss?.files]), [
    [unavailable, "blocked", "inspection", undefined], [invalid, "blocked", "inspection", undefined],
    [peer, "ready", "verified", 1],
  ]);
  assert.deepEqual(disposed, [invalid]);
  assert.deepEqual(targets.map(row => cleanupRetryPaused(row.generation)), [false, false, true]);
  assert.equal(worktreeCleanupReserved(paths), false);
  assert.deepEqual(removals, []);
  assert.equal(readFileSync(join(peer, "draft"), "utf8"), "eligible");

  const receipt = await service.execute({ requestId, action: "force", token: review.token }, "local");
  assert.deepEqual(receipt.targets.map(row => [row.path, row.outcome, row.reason]), [
    [unavailable, "blocked", "inspection"], [invalid, "blocked", "inspection"], [peer, "removed", "permanent"],
  ]);
  assert.deepEqual(cleanupReceipt(requestId), receipt);
  assert.deepEqual(removals, [peer]);
  assert.deepEqual(disposed, [invalid, peer]);
  assert.ok(targets.every(row => !cleanupRetryPaused(row.generation)));
  assert.equal(worktreeCleanupReserved(paths), false);
  assert.equal(existsSync(peer), false);
  for (const path of [unavailable, invalid]) assert.equal(readFileSync(join(path, "draft"), "utf8"), basename(path));
});

async function pendingForceCase(t: TestContext) {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  const { clone } = mkOriginAndClone("force-pending-");
  const path = mkLinkedWorktree(clone, "pending", join(h.taskRoot, "pending"));
  writeFileSync(join(path, "draft"), "keep");
  h.setIssues([makeIssue({ id: registeredCleanupIssueId("task/pending"), targetKind: "registered-leftover",
    path, repoRoot: clone })]);
  const issue = (await h.sweep.revalidateAttention()).issues.find(row => row.path === path)!;
  const generation = issue.recovery!.generation;
  return { h, path, issue, generation };
}

test("force admission skips a matching checkout when capability changes during asynchronous inspection", async t => {
  const { h, path, issue, generation } = await pendingForceCase(t);
  const inspecting = deferred();
  const resume = deferred();
  const fingerprint = () => readFileSync(join(path, "draft"), "utf8");
  const identity = statSync(path, { bigint: true }).ino;
  let removals = 0;
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true, Date.now, {
    "registered-leftover": {
      supports: row => row.path === path,
      pin: () => ({
        fingerprint: fingerprint(), stagingPath: join(h.dir, "stage"),
        loss: { branch: "pending", files: 1, ignored: 0, unpublished: 0, unlock: false, heldCopy: false },
        async inspect() {
          inspecting.resolve();
          await resume.promise;
          return fingerprint();
        },
        async remove() { removals++; return "removed"; },
        [Symbol.dispose]() {},
      }),
    },
  });
  const requestId = crypto.randomUUID();
  const review = await service.prepare({ requestId, action: "force", targets: [{ id: issue.id, generation }] }, "local");
  assert.equal(review.targets[0]?.outcome, "ready");
  const execution = service.execute({ requestId, action: "force", token: review.token }, "local");
  // A premature completion must fail the pending assertion instead of hanging the test.
  await Promise.race([inspecting.promise, execution]);
  try {
    assert.equal(cleanupReceipt(requestId)?.targets[0]?.outcome, "pending");
    await h.sweep.refreshCapability();
  } finally {
    resume.resolve();
  }
  const receipt = await execution;
  assert.equal(removals, 0);
  assert.deepEqual(receipt.targets.map(r => [r.path, r.outcome, r.reason]), [[path, "skipped", "changed"]]);
  assert.deepEqual(cleanupReceipt(requestId), receipt);
  assert.equal(statSync(path, { bigint: true }).ino, identity);
  assert.equal(fingerprint(), "keep");
});

test("force cancellation authenticates the review and releases pins on cancel, timeout and invalidation", async t => {
  const { cleanupRetryPaused } = await import("../src/server/worktrees/use-reservation.ts");
  const { h, path, issue, generation } = await pendingForceCase(t);
  const disposed: string[] = [];
  let removals = 0;
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true, Date.now, {
    "registered-leftover": {
      supports: row => row.path === path,
      pin() {
        const id = crypto.randomUUID();
        return {
          fingerprint: id, inspect: async () => id, stagingPath: join(h.dir, id),
          loss: { branch: "pending", files: 1, ignored: 0, unpublished: 0, unlock: false, heldCopy: false },
          [Symbol.dispose]() { disposed.push(id); },
          async remove() { removals++; return "uncertain"; },
        };
      },
    },
  });
  // The route constructs its own coordinator with no enabled owners. Forward
  // to the same implementation with a fixture owner, preserving all HTTP arguments.
  t.mock.method(OrdinaryCleanup.prototype, "prepare", service.prepare.bind(service));
  t.mock.method(OrdinaryCleanup.prototype, "cancel", service.cancel.bind(service));
  t.mock.method(OrdinaryCleanup.prototype, "execute", service.execute.bind(service));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const release of ["cancel", "timeout", "invalidation"]) {
    const requestId = crypto.randomUUID();
    const before = disposed.length;
    const response = await cleanupPost(h, "preview", { requestId, action: "force", targets: [{ id: issue.id, generation }] });
    assert.equal(response.status, 200);
    const { token, targets } = await response.json() as CleanupReview;
    assert.equal(targets[0]?.outcome, "ready");
    const approval = { requestId, action: "force", token };
    assert.equal(cleanupRetryPaused(generation), true);
    if (release === "cancel") {
      for (const wrong of [{ token: "0".repeat(64) }, { action: "ordinary" }]) {
        assert.equal((await cleanupPost(h, "cancel", { ...approval, ...wrong })).status, 409);
        assert.equal(disposed.length, before);
        assert.equal(cleanupRetryPaused(generation), true);
      }
      const cancelled = await cleanupPost(h, "cancel", approval);
      assert.equal(cancelled.status, 200);
      assert.deepEqual(await cancelled.json(), { ok: true });
    } else if (release === "timeout") {
      t.mock.timers.tick(120_000);
    } else {
      await h.sweep.refreshCapability();
    }
    assert.equal(disposed.length, before + 1, release);
    assert.equal(cleanupRetryPaused(generation), false);
    assert.equal((await cleanupPost(h, "execute", approval)).status, 409);
    assert.equal(cleanupReceipt(requestId), null);
  }
  t.mock.timers.tick(120_000);
  assert.equal(disposed.length, 3);
  assert.equal(new Set(disposed).size, 3);
  assert.equal(removals, 0);
  assert.equal(readFileSync(join(path, "draft"), "utf8"), "keep");
});

// Feasibility probe only. A private temp root gives the positive control a
// single writer. Inject a second writer synchronously at each syscall boundary.
test("force custody prototype detects checkout, registration and staged child replacements", async () => {
  ensureNativeStateLockAddon();
  const { nativePlanFiles } = await import("../src/server/plans/native.ts");
  const { fstatSync, chmodSync } = await import("node:fs");
  const io = nativePlanFiles();
  const root = realpathSync(tempDir("force-proof-"));
  const main = join(root, "main");
  seedGitRepo(main);
  const path = mkLinkedWorktree(main, "reviewed", join(root, "a"));
  const peer = mkLinkedWorktree(main, "peer", join(root, "peer"));
  const admin = gitIn(path, "rev-parse", "--absolute-git-dir");
  const gate = join(root, "gate");
  const stage = join(gate, "stage");
  mkdirSync(stage, { recursive: true, mode: 0o700 });
  writeFileSync(join(path, ".gitignore"), ".ignored\n");
  writeFileSync(join(path, ".ignored"), "private");
  writeFileSync(join(path, "keep.txt"), "dirty");
  const snapshot = () => [
    gitIn(main, "show-ref"), gitIn(main, "remote", "-v"), gitIn(main, "status", "--porcelain"),
    gitIn(peer, "status", "--porcelain"), readFileSync(join(peer, ".git"), "utf8"),
  ];
  const before = snapshot();
  using stack = new DisposableStack();
  function pin(dir: string) {
    const fd = openSync(dir, "r");
    stack.defer(() => closeSync(fd));
    return fd;
  }
  const custody = pin(stage);
  const entries = [path, admin].map(source => ({
    source, name: basename(source), parent: pin(join(source, "..")), fd: pin(source),
  }));
  const ino = (fd: number) => fstatSync(fd, { bigint: true }).ino;
  const held = (name: string) => io.openPlanDirectory(custody, Buffer.from(name));
  for (const [i, entry] of entries.entries()) {
    const { source, parent, name, fd } = entry;
    assert.equal(statSync(source, { bigint: true }).ino, ino(fd));
    renameSync(source, source + "-original");
    mkdirSync(source);
    writeFileSync(join(source, "sentinel"), "replacement");
    io.renamePlanEntry(parent, name, "candidate", false, custody);
    const moved = held("candidate");
    try { assert.notEqual(ino(moved), ino(fd)); } finally { closeSync(moved); }
    mkdirSync(source);
    assert.throws(() => io.renamePlanEntry(custody, "candidate", name, false, parent));
    assert.equal(readFileSync(join(stage, "candidate", "sentinel"), "utf8"), "replacement");
    renameSync(source, join(root, "new-" + i));
    io.renamePlanEntry(custody, "candidate", name, false, parent);
    renameSync(source, join(root, "replacement-" + i));
    renameSync(source + "-original", source);
    assert.equal(statSync(source, { bigint: true }).ino, ino(fd));
    assert.deepEqual(snapshot(), before);
  }
  const [checkout, registration] = entries;
  assert.ok(checkout && registration);
  // A parent replacement must never redirect a descriptor-relative lookup.
  const parent = join(main, ".git", "worktrees");
  renameSync(parent, parent + "-original");
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(admin, "sentinel"), "different parent");
  const pinned = io.openPlanDirectory(registration.parent, Buffer.from(registration.name));
  try { assert.equal(ino(pinned), ino(registration.fd)); } finally { closeSync(pinned); }
  assert.notEqual(statSync(admin, { bigint: true }).ino, ino(registration.fd));
  renameSync(parent, join(root, "other-parent"));
  renameSync(parent + "-original", parent);
  const backlink = readFileSync(join(admin, "gitdir"), "utf8");
  assert.equal(backlink.trim(), join(path, ".git"));
  const link = join(admin, "gitdir");
  const lock = join(admin, "locked");
  const sameLinks = () => readFileSync(link, "utf8") === backlink &&
    readFileSync(join(path, ".git"), "utf8").trim() === "gitdir: " + admin && !existsSync(lock);
  assert.ok(sameLinks());
  writeFileSync(link, join(peer, ".git") + "\n");
  assert.equal(sameLinks(), false);
  writeFileSync(link, backlink);
  writeFileSync(lock, "foreign");
  assert.equal(sameLinks(), false);
  renameSync(lock, join(root, "saved-lock"));
  assert.ok(sameLinks());
  mkdirSync(join(stage, "tree"));
  assert.throws(() => io.renamePlanEntry(checkout.parent, checkout.name, "tree", false, custody));
  renameSync(join(stage, "tree"), join(root, "competitor"));
  io.renamePlanEntry(checkout.parent, checkout.name, "tree", false, custody);
  // Crash point between moves. Recovery must fence the unfinished pair
  // and preserve a new occupant at the old name.
  const { acceptCleanup, recordCleanupTarget, recoverCleanupReceipts } = await import("../src/server/worktrees/cleanup-receipts.ts");
  const requestId = crypto.randomUUID();
  const selection = { id: "1".repeat(64), generation: "2".repeat(64) };
  const row = { ...selection, caseId: "3".repeat(64), path, repository: main, kind: "registered-leftover",
    presence: "registered", outcome: "running", reason: "verified", stagingPath: stage, freedBytes: null, updatedAt: Date.now() } as const;
  acceptCleanup({ requestId, action: "force", targets: [selection] }, "fixture", "fixture", [row], Date.now());
  recordCleanupTarget(requestId, row);
  mkdirSync(path);
  writeFileSync(join(path, "sentinel"), "new occupant");
  recoverCleanupReceipts();
  assert.equal(cleanupReceipt(requestId)?.targets[0]?.outcome, "uncertain");
  assert.equal(cleanupReceipt(requestId)?.targets[0]?.stagingPath, stage);
  assert.equal(unresolvedCleanup(path), true);
  assert.equal(readFileSync(join(admin, "gitdir"), "utf8"), backlink);
  assert.equal(readFileSync(join(stage, "tree", ".ignored"), "utf8"), "private");
  // Start a separate manual control. No recovery code moves a registration.
  io.renamePlanEntry(registration.parent, registration.name, "admin", false, custody);
  const tree = pin(join(stage, "tree"));
  assert.equal(ino(tree), ino(checkout.fd));
  assert.equal(ino(pin(join(stage, "admin"))), ino(registration.fd));
  // Even with an inaccessible outer directory the previously opened fd
  // can substitute the child after the final check. Stop before unlink.
  const original = pin(join(stage, "tree", "keep.txt"));
  assert.equal(ino(original), statSync(join(stage, "tree", "keep.txt"), { bigint: true }).ino);
  chmodSync(gate, 0o600);
  try {
    io.renamePlanEntry(checkout.fd, "keep.txt", "saved", false);
    io.renamePlanEntry(checkout.fd, ".ignored", "keep.txt", false);
  } finally {
    chmodSync(gate, 0o700);
  }
  assert.notEqual(ino(original), ino(pin(join(stage, "tree", "keep.txt"))));
  assert.equal(readFileSync(join(stage, "tree", "keep.txt"), "utf8"), "private");
  assert.equal(readFileSync(join(stage, "tree", "saved"), "utf8"), "dirty");
  console.log("force custody", process.platform, statfsSync(root).type, "linked Git: staged names remain mutable");
  // Single-writer positive control on the isolated pair only.
  io.renamePlanEntry(tree, "keep.txt", ".ignored", false);
  io.renamePlanEntry(tree, "saved", "keep.txt", false);
  await io.removePlanDirectory(custody, "tree");
  await io.removePlanDirectory(custody, "admin");
  assert.deepEqual(readdirSync(stage), []);
  assert.equal(existsSync(admin), false);
  assert.equal(readFileSync(join(path, "sentinel"), "utf8"), "new occupant");
  assert.ok(!gitIn(main, "worktree", "list", "--porcelain").includes("worktree " + path + "\n"));
  assert.deepEqual(snapshot(), before);
});

test("force confirmation blocks late reservations, removes eligible peers and refuses fresh approval for unresolved paths", async t => {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const { cleanupRetryPaused, worktreeCleanupReserved } = await import("../src/server/worktrees/use-reservation.ts");
  const { recoverCleanupReceipts } = await import("../src/server/worktrees/cleanup-receipts.ts");
  const h = createHarness(t);
  const { clone } = mkOriginAndClone("force-control-");
  const names = ["late-change", "uncertain", "inspection", "reserved", "dirty", "changed", "blocked", "partial", "interrupted", "peer"];
  const paths = names.map(name => mkLinkedWorktree(clone, name, join(h.taskRoot, name)));
  const [lateChange, uncertain, inspection, reserved, dirty, changed, blocked, partial, interrupted, peer] = paths;
  assert.ok(lateChange && uncertain && inspection && reserved && dirty && changed && blocked && partial && interrupted && peer);
  for (const path of paths) {
    writeFileSync(join(path, ".gitignore"), "ignored\n");
    writeFileSync(join(path, "ignored"), "secret");
    writeFileSync(join(path, "draft"), "local");
  }
  h.setIssues(paths.map(path => makeIssue({ path, repoRoot: clone, targetKind: "registered-leftover",
    id: registeredCleanupIssueId("task/" + basename(path)) })));
  const state = await h.sweep.revalidateAttention();
  const targets = paths.slice(0, -1).map(path => {
    const issue = state.issues.find(row => row.path === path)!;
    return { id: issue.id, generation: issue.recovery!.generation };
  });
  const snapshot = () => [gitIn(clone, "show-ref"), gitIn(clone, "remote", "-v"),
    gitIn(clone, "status", "--porcelain"), gitIn(peer, "status", "--porcelain", "--ignored")];
  const before = snapshot();
  const attempts: string[] = [];
  const pins: string[] = [];
  let now = Date.now();
  let ready = false;
  let requestId = "";
  // This provider exists only in a private, single-writer fixture. Its
  // allowlist is closed over the exact linked checkouts created above.
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true, () => now, {
    "registered-leftover": {
      supports: issue => paths.includes(issue.path),
      pin({ path }) {
        pins.push(path);
        if (path === blocked && !ready) return "occupied";
        const inventory = () => readFileSync(join(path, "ignored"), "utf8");
        return {
          fingerprint: inventory(),
          async inspect() {
            if (path === inspection) throw new Error("cannot inspect checkout");
            return inventory();
          },
          stagingPath: join(h.dir, "stage", basename(path)),
          loss: { branch: basename(path), files: 3, ignored: 1, unpublished: null, unlock: false, heldCopy: false },
          [Symbol.dispose]() {},
          async remove(live) {
            attempts.push(path);
            assert.equal(worktreeCleanupReserved([path]), true);
            if (!live()) return "changed";
            const row = cleanupReceipt(requestId)!.targets.find(r => r.path === path)!;
            assert.equal(row.outcome, "running");
            if (path === lateChange) return "changed";
            if (path === uncertain) return "uncertain";
            if (path === interrupted) throw new Error("lost acknowledgement");
            if (path === partial) {
              renameSync(path, path + "-aside");
              return "registration-remains";
            }
            assert.equal(path, dirty);
            gitIn(clone, "worktree", "remove", "--force", dirty);
            return "removed";
          },
        };
      },
    },
  });
  const prepare = async () => {
    requestId = crypto.randomUUID();
    const review = await service.prepare({ requestId, action: "force", targets }, "local");
    assert.deepEqual(review.targets.map(row => row.outcome), paths.slice(0, -1).map(path => path === blocked ? "blocked" : "ready"));
    assert.equal(review.targets[0]?.loss?.ignored, 1);
    assert.equal(cleanupRetryPaused(targets[0]!.generation), true);
    return { action: "force" as const, requestId, token: review.token };
  };
  const cancelled = await prepare();
  assert.throws(() => service.cancel(cancelled, "other"), /expired or changed/);
  service.cancel(cancelled, "local");
  assert.equal(cleanupRetryPaused(targets[0]!.generation), false);
  await assert.rejects(service.execute(cancelled, "local"), /expired or changed/);
  const invalidated = await prepare();
  await h.sweep.refreshCapability();
  assert.equal(cleanupRetryPaused(targets[0]!.generation), false);
  await assert.rejects(service.execute(invalidated, "local"), /expired or changed/);
  const expired = await prepare();
  now += 120_000;
  assert.equal(cleanupRetryPaused(targets[0]!.generation), false);
  await assert.rejects(service.execute(expired, "local"), /expired or changed/);
  const exec = await prepare();
  const competing = await service.prepare({ action: "force", requestId: crypto.randomUUID(), targets }, "other");
  assert.ok(competing.targets.every(row => row.outcome === "blocked"));
  await assert.rejects(service.execute({ ...exec, action: "ordinary" }, "local"), /expired or changed/);
  await assert.rejects(service.execute(exec, "other"), /expired or changed/);
  await assert.rejects(service.prepare({ ...exec, targets: targets.slice(1) }, "local"), /expired or changed/);
  assert.deepEqual(attempts, []);
  assert.equal(readFileSync(join(dirty, "ignored"), "utf8"), "secret");
  writeFileSync(join(changed, "ignored"), "new content");
  ready = true;
  // Both checkouts were ready. A new user takes only the first one before confirmation.
  const reservedInode = statSync(reserved, { bigint: true }).ino;
  using use = reserveWorktreeUse([reserved]);
  assert.ok(use);
  const [receipt, duplicate] = await Promise.all([service.execute(exec, "local"), service.execute(exec, "local")]);
  assert.deepEqual(receipt, duplicate);
  assert.deepEqual(cleanupReceipt(requestId), receipt);
  assert.deepEqual(receipt.targets.map(r => [r.path, r.outcome, r.reason]), [
    [lateChange, "skipped", "changed"], [uncertain, "uncertain", "uncertain"], [inspection, "failed", "inspection"],
    [reserved, "blocked", "occupied"], [dirty, "removed", "permanent"], [changed, "skipped", "changed"],
    [blocked, "blocked", "occupied"], [partial, "uncertain", "partial"], [interrupted, "uncertain", "uncertain"],
  ]);
  assert.equal(cleanupRetryPaused(targets[0]!.generation), false);
  assert.equal(statSync(reserved, { bigint: true }).ino, reservedInode);
  assert.equal(existsSync(dirty), false);
  for (const path of [lateChange, uncertain, inspection, reserved]) {
    assert.equal(unresolvedCleanup(path), path === uncertain);
    assert.equal(readFileSync(join(path, "ignored"), "utf8"), "secret");
    assert.equal(readFileSync(join(path, "draft"), "utf8"), "local");
  }
  assert.equal(receipt.targets[1]?.stagingPath, join(h.dir, "stage", "uncertain"));
  assert.equal(readFileSync(join(changed, "ignored"), "utf8"), "new content");
  assert.equal(readFileSync(join(blocked, "draft"), "utf8"), "local");
  assert.deepEqual(snapshot(), before);
  assert.equal(receipt.targets.find(row => row.path === partial)?.presence, "missing-registered");
  assert.equal(unresolvedCleanup(partial), true);
  assert.equal(unresolvedCleanup(interrupted), true);
  recoverCleanupReceipts(now);
  const restarted = new OrdinaryCleanup(h.sweep, h.operations, () => true);
  assert.deepEqual(await restarted.execute(exec, "local"), receipt);

  // Keep the provider enrolled. A new request must stop before pinning either
  // checkout, even though both directories and their registrations still exist.
  const fresh = await h.sweep.revalidateAttention();
  const choices = service.forceChoices();
  pins.length = 0;
  for (const path of [uncertain, interrupted]) {
    const issue = fresh.issues.find(row => row.path === path)!;
    const target = { id: issue.id, generation: issue.recovery!.generation };
    assert.deepEqual(choices.find(row => row.id === target.id), { ...target, blocker: "uncertain" });
    const nextId = crypto.randomUUID();
    const review = await service.prepare({ requestId: nextId, action: "force", targets: [target] }, "local");
    assert.deepEqual(review.targets.map(row => [row.path, row.outcome, row.reason]), [[path, "blocked", "uncertain"]]);
    assert.equal(cleanupRetryPaused(target.generation), false);
    await assert.rejects(service.execute({ requestId: nextId, action: "force", token: review.token }, "local"), { status: 409 });
    assert.equal(cleanupReceipt(nextId), null);
    assert.equal(unresolvedCleanup(path), true);
    assert.equal(readFileSync(join(path, "draft"), "utf8"), "local");
  }
  assert.deepEqual(pins, []);
  assert.deepEqual(attempts, [lateChange, uncertain, dirty, partial, interrupted]);
});

test("force policy refuses every shared owner and preserves hard stops even with an enrolled provider", async () => {
  const { forceBlocker, forceOwners } = await import("../src/server/worktrees/force-removal.ts");
  const { RecoveryIssueSchema, WORKTREE_CLEANUP_TARGET_KINDS } = await import("../src/shared/worktree-automatic-cleanup.ts");
  for (const kind of WORKTREE_CLEANUP_TARGET_KINDS) {
    const issue = RecoveryIssueSchema.parse({
      ...makeIssue({ id: "target", targetKind: kind, path: "/fixture/tree", repoRoot: "/fixture/main" }),
      recovery: { caseId: "case", generation: "generation", occurrence: "a".repeat(64), sourceId: "source",
        presence: kind === "leftover" ? "unregistered" : "registered", blocker: "local-work",
        actionability: "inspect", physical: "physical", repository: "repository", resource: "resource",
        previewKnown: true, holdingState: kind === "holding-entry" ? "moving" : undefined },
    });
    assert.ok(forceBlocker(issue, forceOwners), kind);
    const enrolled = { [kind]: { supports: () => true, pin: () => { throw new Error("must not pin"); } } };
    const unverified = kind === "holding-entry" ? "holding" : kind === "unknown-repository" ? "provenance" : "inspection";
    for (const [change, reason] of [
      [{ actionability: "locked" }, "locked"], [{ blocker: "archive" }, "archive"],
      [{ presence: "missing-registered" }, "missing"], [{ blocker: "occupancy" }, "occupied"],
      [{ physical: null }, unverified], [{ presence: "unknown" }, unverified],
    ] as const) {
      assert.equal(forceBlocker({ ...issue, recovery: { ...issue.recovery, ...change } }, enrolled), reason, kind);
    }
  }
});

test("force admission skips a pool version change after review without handing off the slot", async t => {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  const { clone } = mkOriginAndClone("force-lease-");
  const acquired = await h.manager.acquire({ repositoryPath: clone, baseSha: gitIn(clone, "rev-parse", "HEAD"),
    owner: { kind: "task", key: "inbox-cleanup-orphan:0" } });
  assert.equal(acquired.outcome, "acquired");
  if (acquired.outcome !== "acquired") return;
  const { lease } = acquired;
  const issue = (await h.sweep.revalidateAttention()).issues.find(i => i.path === lease.path)!;
  const before = h.manager.store.slot(lease.slotId)!;
  const head = gitIn(lease.path, "rev-parse", "HEAD");
  let contacted = false;
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true, Date.now, {
    "pool-slot": {
      supports: row => row.path === lease.path,
      pin: () => ({
        fingerprint: head, inspect: async () => head, stagingPath: join(h.dir, "stage"),
        loss: { branch: null, files: null, ignored: null, unpublished: null, unlock: false, heldCopy: false },
        [Symbol.dispose]() {},
        async remove() { contacted = true; return "uncertain"; },
      }),
    },
  });
  const targets = [{ id: issue.id, generation: issue.recovery!.generation }];
  const review = await service.prepare({ requestId: crypto.randomUUID(), action: "force", targets }, "local");
  assert.equal(review.targets[0]?.outcome, "ready");
  const { action, requestId, token } = review;
  const exec = { action, requestId, token };
  await assert.rejects(new OrdinaryCleanup(h.sweep, h.operations, () => true).execute(exec, "local"), /expired or changed/);
  await h.operations.exclusive(async () => {
    db.prepare("UPDATE worktree_slots SET version=version+1 WHERE id=?").run(lease.slotId);
  });
  const result = await service.execute(exec, "local");
  assert.equal(result.targets[0]?.outcome, "skipped");
  assert.equal(contacted, false);
  assert.deepEqual(h.manager.store.slot(lease.slotId), { ...before, version: before.version + 1 });
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), head);
});

async function quarantinedTaskSlot(t: TestContext, opts?: Parameters<typeof createHarness>[1]) {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t, opts);
  h.registry.sessionsObserved = () => true;
  const { clone } = mkOriginAndClone("repair-lease-");
  const id = "inbox-cleanup-repair-" + crypto.randomUUID();
  const grant = await h.manager.acquire({ repositoryPath: clone, baseSha: gitIn(clone, "rev-parse", "HEAD"),
    owner: { kind: "task", key: id + ":0" } });
  assert.equal(grant.outcome, "acquired");
  const { path, leaseId, slotId } = grant.lease;
  const sibling = mkLinkedWorktree(clone, "sibling", join(h.dir, "sibling"));
  const task = makeTask({ id, repoRoot: clone, worktreePath: path, provider: "mission", worktreeLeaseId: leaseId,
    outcome: "completed", extraRepos: [{ repoRoot: clone, worktreePath: sibling, provider: "git", worktreeLeaseId: null,
      branch: "sibling", baseSha: null, prUrl: null, prState: null, mergedAt: null }] });
  h.registry.upsertTask(task);
  db.prepare("UPDATE worktree_slots SET state='quarantined', quarantine_category='state' WHERE id=?").run(slotId);
  return { h, clone, id, task, sibling, path, leaseId, slotId };
}

test("record repair refuses an absent directory while its Git registration remains", async t => {
  const { h, clone, id, path, leaseId, slotId } = await quarantinedTaskSlot(t);
  const slot = h.manager.store.slot(slotId)!;
  const task = getTask(id)!;
  // Move only the disposable fixture directory, leaving Git's registration at its original path.
  const saved = join(h.dir, "saved-checkout");
  renameSync(path, saved);
  const registrations = gitIn(clone, "worktree", "list", "--porcelain");
  assert.ok(registrations.split("\n").includes("worktree " + path));
  assert.equal(existsSync(path), false);
  const issue = (await h.sweep.revalidateAttention()).issues.find(i => i.path === path && i.targetKind === "pool-slot")!;
  assert.equal(issue.recovery?.presence, "missing-registered");
  assert.equal(issue.recovery.recoveryAction, undefined);
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true);
  await assert.rejects(service.prepare({ action: "repair", requestId: crypto.randomUUID(),
    targets: [{ id: issue.id, generation: issue.recovery.generation }] }, "local"), /changed/);

  // The owner must independently refuse even if an earlier review had authorized repair.
  assert.ok(issue.recovery.repository);
  assert.equal(await h.tasks.repairMissingSlot(slot, clone, issue.recovery.repository, true, () => true), false);
  assert.deepEqual(h.manager.store.slot(slotId), slot);
  assert.deepEqual(h.manager.store.slotByLeaseId(leaseId), slot);
  assert.deepEqual(getTask(id), task);
  assert.equal(gitIn(clone, "worktree", "list", "--porcelain"), registrations);
  assert.equal(existsSync(path), false);
  assert.ok(existsSync(join(saved, ".git")));
});

test("record repair refuses a Git registration created during final terminal verification", async t => {
  let checks = 0;
  const { h, clone, task, path, leaseId, slotId } = await quarantinedTaskSlot(t, {
    homeAbsent: async () => {
      if (++checks === 2) {
        gitIn(clone, "worktree", "add", "--detach", path, "HEAD");
        renameSync(path, join(h.dir, "late-registration"));
      }
      return true;
    },
  });
  gitIn(clone, "worktree", "remove", "--force", "--force", path);
  h.registry.upsertTask({ ...task, homeName: "fixture-home" });
  const before = getTask(task.id)!;
  const slot = h.manager.store.slot(slotId)!;
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true);
  const issue = (await h.sweep.revalidateAttention()).issues.find(i => i.path === path)!;
  const { action, requestId, token, targets } = await service.prepare({ action: "repair", requestId: crypto.randomUUID(),
    targets: [{ id: issue.id, generation: issue.recovery!.generation }] }, "local");
  assert.equal(targets[0]?.outcome, "ready");
  assert.equal(checks, 1);
  const result = await service.execute({ action, requestId, token }, "local");
  assert.equal(checks, 2);
  assert.equal(existsSync(path), false);
  assert.ok(gitIn(clone, "worktree", "list", "--porcelain").split("\n").includes("worktree " + path));
  assert.equal(result.targets[0]?.outcome, "skipped");
  assert.deepEqual(h.manager.store.slotByLeaseId(leaseId), slot);
  assert.deepEqual(getTask(task.id), before);
});

test("record repair rechecks the task attempt, grant, marker, parent and absent leaf before atomic handoff", async t => {
  const { h, clone, id, task, sibling, path, leaseId, slotId } = await quarantinedTaskSlot(t);
  gitIn(clone, "worktree", "remove", "--force", "--force", path);
  const pool = h.manager.store.poolForSlot(slotId)!;
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true);
  async function review() {
    const row = (await h.sweep.revalidateAttention()).issues.find(i => i.path === path)!;
    assert.equal(row.recovery?.recoveryAction, "repair");
    const result = await service.prepare({ action: "repair", requestId: crypto.randomUUID(),
      targets: [{ id: row.id, generation: row.recovery.generation }] }, "local");
    assert.equal(result.targets[0]!.outcome, "ready");
    const { action, requestId, token } = result;
    return { action, requestId, token };
  }
  const replaced = await review();
  await assert.rejects(service.execute({ ...replaced, action: "force" }, "local"), /changed/);
  mkdirSync(path);
  writeFileSync(join(path, "keep"), "replacement");
  assert.equal((await service.execute(replaced, "local")).targets[0]?.outcome, "skipped");
  assert.equal(readFileSync(join(path, "keep"), "utf8"), "replacement");
  rmSync(path, { recursive: true });
  const changed = await review();
  db.prepare("UPDATE worktree_slots SET active_lease_id='replacement' WHERE id=?").run(slotId);
  assert.equal((await service.execute(changed, "local")).targets[0]?.outcome, "skipped");
  db.prepare("UPDATE worktree_slots SET active_lease_id=? WHERE id=?").run(leaseId, slotId);
  const marker = join(pool.poolPath, ".mission-control-worktree-pool");
  for (const entry of [marker, join(path, "..")]) {
    const approval = await review();
    renameSync(entry, entry + "-aside");
    assert.equal((await service.execute(approval, "local")).targets[0]?.outcome, "skipped");
    renameSync(entry + "-aside", entry);
  }
  const busy = await review();
  {
    using grant = reserveWorktreeUse([], [path]);
    assert.ok(grant);
    assert.equal((await service.execute(busy, "local")).targets[0]?.outcome, "skipped");
  }
  const terminal = await review();
  h.registry.upsertTask({ ...task, terminalResourceId: "prior-home" });
  assert.equal((await service.execute(terminal, "local")).targets[0]?.outcome, "skipped");
  h.registry.upsertTask(task);
  const confirmation = await review();
  const result = await service.execute(confirmation, "local");
  assert.equal(result.targets[0]?.outcome, "repaired");
  assert.equal(result.targets[0]?.freedBytes, null);
  assert.deepEqual(await service.execute(confirmation, "local"), result);
  assert.equal(h.manager.store.slot(slotId), null);
  assert.equal(getTask(id)?.worktreePath, null);
  assert.equal(getTask(id)?.outcome, task.outcome);
  assert.equal(getTask(id)?.extraRepos[0]?.worktreePath, sibling);
  assert.ok(gitIn(clone, "worktree", "list", "--porcelain").includes(sibling));
  assert.equal(existsSync(path), false);
});

test("record repair rolls back the submission hold and task handoff if absent-slot settlement fails", async t => {
  const { h, clone, id, path, leaseId, slotId } = await quarantinedTaskSlot(t);
  gitIn(clone, "worktree", "remove", "--force", "--force", path);
  const slot = h.manager.store.slot(slotId)!;
  const before = getTask(id)!;
  const store = new ArchiveCaptureStore(db);
  const { job } = submittedReport(t, store, before, path);
  const issue = (await h.sweep.revalidateAttention()).issues.find(i => i.path === path)!;
  assert.equal(issue.recovery?.recoveryAction, "repair");
  const removal = t.mock.method(h.manager.store, "removePruned", () => {
    assert.equal(getTask(id)?.worktreePath, null);
    assert.equal(store.get(job.operationKey)?.sourceUnavailable, "missing-checkout");
    return false;
  });
  await assert.rejects(h.tasks.repairMissingSlot(slot, clone, issue.recovery.repository!, true, () => true),
    /Could not settle absent slot/);
  assert.equal(removal.mock.callCount(), 1);
  assert.deepEqual(store.get(job.operationKey), job);
  assert.deepEqual(h.manager.store.slotByLeaseId(leaseId), slot);
  assert.deepEqual(getTask(id), before);
  assert.equal(h.registry.getTask(id)?.worktreePath, path);
});

test("record repair releases only the missing secondary checkout and its lease", async t => {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  h.registry.sessionsObserved = () => true;
  const id = "inbox-cleanup-secondary";
  const { clone: primary } = mkOriginAndClone("repair-primary-");
  const { clone: sibling } = mkOriginAndClone("repair-sibling-");
  const { clone: secondary } = mkOriginAndClone("repair-secondary-");
  const primaryPath = mkLinkedWorktree(primary, "main-task", join(h.dir, "primary"));
  const siblingPath = mkLinkedWorktree(sibling, "peer", join(h.dir, "peer"));
  const baseSha = gitIn(secondary, "rev-parse", "HEAD");
  const grant = await h.manager.acquire({ repositoryPath: secondary, baseSha,
    owner: { kind: "task", key: id + ":2" } });
  assert.equal(grant.outcome, "acquired");
  const { path, leaseId, slotId } = grant.lease;
  h.registry.upsertTask(makeTask({ id, repoRoot: primary, worktreePath: primaryPath, branch: "main-task",
    outcome: "completed", extraRepos: [
      { repoRoot: sibling, worktreePath: siblingPath, branch: "peer", provider: "git",
        baseSha: null, worktreeLeaseId: null, prUrl: null, prState: null, mergedAt: null },
      { repoRoot: secondary, worktreePath: path, branch: "missing", provider: "mission",
        baseSha, worktreeLeaseId: leaseId, prUrl: null, prState: null, mergedAt: null },
    ] }));
  const before = getTask(id)!;
  db.prepare("UPDATE worktree_slots SET state='quarantined', quarantine_category='state' WHERE id=?").run(slotId);
  gitIn(secondary, "worktree", "remove", "--force", "--force", path);
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true);
  const row = (await h.sweep.revalidateAttention()).issues.find(i => i.path === path)!;
  assert.equal(row.recovery?.recoveryAction, "repair");
  const review = await service.prepare({ action: "repair", requestId: crypto.randomUUID(),
    targets: [{ id: row.id, generation: row.recovery.generation }] }, "local");
  assert.equal(review.targets[0]?.outcome, "ready");
  const { action, requestId, token } = review;
  const result = await service.execute({ action, requestId, token }, "local");
  assert.deepEqual(result.targets.map(target => [target.path, target.outcome]), [[path, "repaired"]]);
  assert.equal(h.manager.store.slot(slotId), null);
  assert.equal(h.manager.store.slotByLeaseId(leaseId), null);
  const after = getTask(id)!;
  assert.deepEqual(after, { ...before, updatedAt: after.updatedAt, extraRepos: [
    before.extraRepos[0], { ...before.extraRepos[1], worktreePath: null, worktreeLeaseId: null,
      branch: null, provider: null, baseSha: null },
  ] });
  assert.equal(gitIn(primaryPath, "branch", "--show-current"), "main-task");
  assert.equal(gitIn(siblingPath, "branch", "--show-current"), "peer");
  assert.equal(existsSync(path), false);
});

function submittedReport(t: TestContext, store: ArchiveCaptureStore, task: Task, path: string, episodeId = "initial",
  directory = "docs/reports/notes") {
  const job = store.reserve({ kind: "scout", taskId: task.id, sessionId: null, episodeId,
    producerId: crypto.randomUUID(), title: "Recovery", question: null, origin: { agent: null, model: null, source: null },
    scope: { slot: "repo-01", directory },
    repos: [{ slot: "repo-01", label: "notes", primary: true, head: null, root: path }] });
  t.after(() => { db.prepare("DELETE FROM archive_capture_jobs WHERE operation_key=?").run(job.operationKey); });
  const reportPath = directory + "/report.html";
  store.recordSubmission(job.operationKey, { reportPath, summary: "Original", tags: [], supporting: [],
    files: [{ repoSlot: "repo-01", path: reportPath }] });
  return { job: store.get(job.operationKey)!, reportPath };
}

function failedReport(t: TestContext, store: ArchiveCaptureStore, task: Task, path: string) {
  const { job, reportPath } = submittedReport(t, store, task, path);
  store.noteAttempt(job.operationKey);
  store.markFailed(job.operationKey, "source lost");
  return { job: store.get(job.operationKey)!, reportPath };
}

test("record repair holds the submitted source through a late capture failure and restart", async t => {
  const store = new ArchiveCaptureStore(db);
  const root = realpathSync(tempDir("repair-submitted-"));
  const archives = new ArchiveManager({ root, captureStore: store, intervalMs: null });
  t.after(() => archives.stop());
  const { h, task, path, clone, sibling } = await quarantinedTaskSlot(t, { archives });
  const { job } = submittedReport(t, store, task, path);
  const peer = submittedReport(t, store, task, sibling, "peer").job;
  store.noteAttempt(job.operationKey);
  gitIn(clone, "worktree", "remove", "--force", "--force", path);
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true);
  const issue = (await h.sweep.revalidateAttention()).issues.find(i => i.path === path && i.recovery?.recoveryAction === "repair")!;
  const { action, requestId, token } = await service.prepare({ action: "repair", requestId: crypto.randomUUID(),
    targets: [{ id: issue.id, generation: issue.recovery!.generation }] }, "local");
  assert.equal(store.get(job.operationKey)?.status, "submitted");
  assert.equal((await service.execute({ action, requestId, token }, "local")).targets[0]?.outcome, "repaired");
  const history = CleanupHistory.parse(await (await h.app.request("/api/worktrees/inbox-cleanup/history",
    { headers: LOOPBACK_HEADERS })).json());
  const repair = history.items.find(item => item.requestId === requestId)!.targets[0]!;
  assert.ok(repair.archiveIds?.includes(peer.archiveId), "history preserves the sibling obligation");
  assert.deepEqual(repair.recoverableArchiveIds, [job.archiveId]);
  assert.equal(cleanupReceipt(requestId)!.targets[0]!.recoverableArchiveIds, undefined);
  assert.equal(getTask(task.id)?.worktreePath, null);
  assert.deepEqual(store.get(peer.operationKey), peer);
  store.markFailed(job.operationKey, "capture finished after repair");
  const held = store.get(job.operationKey)!;
  assert.equal(held.status, "failed");
  assert.equal(held.sourceUnavailable, "missing-checkout");
  assert.deepEqual(held.submission, job.submission);
  assert.equal(held.archiveId, job.archiveId);
  assert.equal(held.attempts, 1);
  assert.ok(store.heldForTask(task.id));
  const restartedStore = new ArchiveCaptureStore(db);
  const restarted = new ArchiveManager({ root, captureStore: restartedStore, intervalMs: null,
    tasks: new RegistryArchiveTaskGateway(h.registry) });
  t.after(() => restarted.stop());
  // Limit the restart worklist to this fixture's interrupted operation.
  t.mock.method(restartedStore, "unfinished", () => [restartedStore.get(job.operationKey)!]);
  const attempts = t.mock.method(restartedStore, "noteAttempt");
  await restarted.recoverJobs();
  await restarted.recoverJobs();
  assert.equal(attempts.mock.callCount(), 0);
  assert.deepEqual(restartedStore.get(job.operationKey), held);
  const recovery = (await h.sweep.revalidateAttention()).issues.find(i => i.recovery?.submission?.archiveId === job.archiveId);
  assert.equal(recovery?.recovery?.recoveryAction, "recover");
});

test("startup and cleanup classification require the same missing source, terminal task, lease and pool marker", async t => {
  const { missingCaptureSource } = await import("../src/server/worktrees/automatic-cleanup-daemon.ts");
  const { classifyCleanupCases } = await import("../src/server/worktrees/cleanup-cases.ts");
  const { h, clone, task, path, slotId } = await quarantinedTaskSlot(t);
  const { job } = failedReport(t, new ArchiveCaptureStore(db), task, path);
  const marker = join(h.manager.store.poolForSlot(slotId)!.poolPath, ".mission-control-worktree-pool");
  async function check(expected: boolean) {
    assert.equal(await missingCaptureSource(job, h.manager), expected, "startup");
    let offered = false;
    await classifyCleanupCases([], {
      tasks: [getTask(task.id)!], slots: h.manager.store.slots(), pools: h.manager.store.pools(),
      now: Date.now(), retention: [], liveSessions: [], reclaimed: [], sizes: new Map(), reportOnlyEligible: REPORT_ONLY_ELIGIBLE,
    }, [job], [], undefined, () => { offered = true; return null; });
    assert.equal(offered, expected, "cleanup classification");
  }
  await check(false);
  gitIn(clone, "worktree", "remove", "--force", "--force", path);
  await check(true);
  h.registry.upsertTask({ ...task, status: "running" });
  const store = new ArchiveCaptureStore(db);
  assert.equal(store.holdUnavailable(job), false, "a task reopened after observation must not be held");
  assert.deepEqual(store.get(job.operationKey), job);
  await check(false);
  h.registry.upsertTask({ ...task, worktreeLeaseId: "replacement" });
  await check(false);
  h.registry.upsertTask(task);
  renameSync(marker, marker + "-aside");
  await check(false);
  renameSync(marker + "-aside", marker);
  await check(true);
});

test("reviewed recovery replays a failed receipt without republishing and requires fresh approval to retry", async t => {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const root = realpathSync(tempDir("reviewed-recovery-"));
  const store = new ArchiveCaptureStore(db);
  const destinations: string[] = [];
  const archives = new ArchiveManager({ root, captureStore: store, intervalMs: null, rename: async (from, to) => {
    destinations.push(to);
    if (destinations.length === 1) throw new Error("fixture publication failure");
    await files.rename(from, to);
  } });
  t.after(() => archives.stop());
  const h = createHarness(t, { archives });
  h.registry.sessionsObserved = () => true;
  const { clone } = mkOriginAndClone("reviewed-recovery-source-");
  const path = join(h.taskRoot, "absent");
  const task = makeTask({ kind: "scout", repoRoot: clone, worktreePath: path, status: "failed" });
  h.registry.upsertTask(task);
  const { job, reportPath } = failedReport(t, store, task, path);
  assert.ok(store.holdUnavailable(job));
  const held = store.get(job.operationKey)!;
  const destination = join(root, held.producerId, held.archiveId);
  const { execute } = ordinaryRequests(h);
  async function review() {
    const state = await h.sweep.revalidateAttention();
    const issue = state.issues.find(row => row.recovery?.submission?.archiveId === held.archiveId)!;
    assert.equal(issue.recovery?.recoveryAction, "recover");
    const response = await h.app.request("/api/worktrees/inbox-cleanup/preview", {
      method: "POST", headers: LOOPBACK_HEADERS, body: JSON.stringify({
        action: "recover", requestId: crypto.randomUUID(),
        targets: [{ id: issue.id, generation: issue.recovery.generation }],
        copy: { fingerprint: issue.recovery.submission!.fingerprint, originalConfirmed: true,
          files: [{ name: "repo-01/" + reportPath, data: Buffer.from(validReportHtml()).toString("base64") }] },
      }),
    });
    assert.equal(response.status, 200);
    const approval = CleanupReview.parse(await response.json());
    assert.equal(approval.targets[0]?.outcome, "ready");
    return approval;
  }
  const first = await review();
  const failed = await execute(first);
  assert.equal(failed.targets[0]?.outcome, "failed");
  assert.deepEqual(failed.targets[0]?.archiveIds, [held.archiveId]);
  assert.ok(failed.finishedAt);
  assert.deepEqual(destinations, [destination]);
  assert.equal(existsSync(destination), false);
  assert.deepEqual(store.get(job.operationKey), held, "identity, submission, hold and attempts survive");
  assert.deepEqual(await execute(first), failed);
  assert.deepEqual(destinations, [destination], "replaying consent only reads the receipt");
  assert.deepEqual(store.get(job.operationKey), held);

  const second = await review();
  assert.notEqual(second.requestId, first.requestId);
  assert.notEqual(second.token, first.token);
  assert.deepEqual(destinations, [destination], "a fresh preview cannot publish");
  const stale = await h.app.request("/api/worktrees/inbox-cleanup/execute", {
    method: "POST", headers: LOOPBACK_HEADERS,
    body: JSON.stringify({ action: second.action, requestId: second.requestId, token: first.token }),
  });
  assert.equal(stale.status, 409);
  assert.deepEqual(destinations, [destination], "the first token cannot authorize the new request");
  const recovered = await execute(second);
  assert.equal(recovered.targets[0]?.outcome, "recovered");
  assert.deepEqual(recovered.targets[0]?.archiveIds, [held.archiveId]);
  assert.deepEqual(destinations, [destination, destination]);
  assert.equal((await archives.reconcileNow()).failed, null);
  assert.equal((await verifyArchiveBundle(root, held)).kind, "verified");
  const published = store.get(job.operationKey)!;
  assert.equal(published.archiveId, held.archiveId);
  assert.equal(published.status, "published");
  assert.equal(published.sourceUnavailable, null);
  assert.deepEqual(cleanupReceipt(first.requestId), failed);
});

for (const afterRename of [false, true]) {
  test(`interrupted archive recovery ${afterRename ? "after" : "before"} rename requires fresh review and publishes exactly once`, async t => {
    const { acceptCleanup, recordCleanupTarget, recoverCleanupReceipts } = await import("../src/server/worktrees/cleanup-receipts.ts");
    const root = realpathSync(tempDir("recovery-interruption-"));
    const store = new ArchiveCaptureStore(db);
    let publications = 0;
    const rename = async (from: string, to: string) => {
      await files.rename(from, to);
      publications++;
    };
    const manager = () => new ArchiveManager({ root, captureStore: new ArchiveCaptureStore(db), intervalMs: null, rename });
    const archives = manager();
    t.after(() => archives.stop());
    const { h, clone, task, path, slotId } = await quarantinedTaskSlot(t, { archives });
    gitIn(clone, "worktree", "remove", "--force", "--force", path);
    const slot = h.manager.store.slot(slotId);
    const { job, reportPath } = failedReport(t, store, task, path);
    assert.ok(store.holdUnavailable(job));
    const held = store.get(job.operationKey)!;
    const cases = (await h.sweep.revalidateAttention()).issues;
    const issue = cases.find(i => i.recovery?.submission?.archiveId === job.archiveId)!;
    const copy = { fingerprint: issue.recovery!.submission!.fingerprint, originalConfirmed: true as const,
      files: [{ name: "repo-01/" + reportPath, data: Buffer.from(validReportHtml()).toString("base64") }] };
    const request = { requestId: crypto.randomUUID(), action: "recover" as const, copy,
      targets: [{ id: issue.id, generation: issue.recovery!.generation }] };
    const service = new OrdinaryCleanup(h.sweep, h.operations, () => true, Date.now, undefined, archives);
    const first = await service.prepare(request, "local");
    assert.equal(first.targets[0]?.outcome, "ready");
    service.cancel({ ...request, token: first.token }, "local");
    acceptCleanup(request, "fixture", "fixture", first.targets, Date.now());
    recordCleanupTarget(request.requestId, { ...first.targets[0]!, outcome: "running" });
    assert.ok(unresolvedCleanup(path, "", "recover", issue.recovery), "a running publication still excludes review");
    if (afterRename) {
      // The bundle reached its final name, but the daemon never committed the job update.
      const { stageSubmission } = await import("../src/server/archives/submission-recovery.ts");
      const { captureArchive } = await import("../src/server/archives/capture.ts");
      const result = await stageSubmission(held, copy, staged =>
        captureArchive(staged, { libraryRoot: root, producerLabel: null, rename }));
      assert.ok(result?.ok);
    }
    recoverCleanupReceipts();
    const prior = cleanupReceipt(request.requestId)!;
    assert.equal(prior.targets[0]?.outcome, "uncertain");
    assert.deepEqual(prior.targets[0]?.archiveIds, [held.archiveId]);
    assert.ok(unresolvedCleanup(path, "", "recover", { ...issue.recovery!,
      submission: { ...issue.recovery!.submission!, archiveId: crypto.randomUUID() } }));
    assert.ok(unresolvedCleanup(path, "", "recover", { ...issue.recovery!, caseId: "0".repeat(64) }));
    assert.deepEqual(store.get(job.operationKey), held);
    const next = manager();
    t.after(() => next.stop());
    const restarted = new OrdinaryCleanup(h.sweep, h.operations, () => true, Date.now, undefined, next);
    const repair = cases.find(i => i.path === path && i.recovery?.recoveryAction === "repair")!;
    await assert.rejects(restarted.prepare({ action: "repair", requestId: crypto.randomUUID(),
      targets: [{ id: repair.id, generation: repair.recovery!.generation }] }, "local"), /changed/);
    await assert.rejects(restarted.prepare(request, "local"), /changed/);
    if (afterRename) {
      const other = { ...copy, files: [{ ...copy.files[0]!, data: Buffer.from(validReportHtml("Different")).toString("base64") }] };
      const refused = await restarted.prepare({ ...request, copy: other, requestId: crypto.randomUUID() }, "local");
      assert.equal(refused.targets[0]?.outcome, "blocked");
      assert.deepEqual(store.get(job.operationKey), held);
    }
    const fresh = await restarted.prepare({ ...request, requestId: crypto.randomUUID() }, "local");
    assert.equal(fresh.targets[0]?.outcome, "ready");
    assert.equal(publications, Number(afterRename));
    const { action, requestId, token } = fresh;
    await assert.rejects(restarted.execute({ action, requestId, token: first.token }, "local"), /changed/);
    const receipt = await restarted.execute({ action, requestId, token }, "local");
    assert.equal(receipt.targets[0]?.outcome, "recovered");
    assert.deepEqual(await restarted.execute({ action, requestId, token }, "local"), receipt);
    assert.equal(publications, 1);
    assert.equal((await next.reconcileNow()).failed, null);
    assert.equal((await verifyArchiveBundle(root, job)).kind, "verified");
    assert.equal(store.get(job.operationKey)?.status, "published");
    assert.equal(store.get(job.operationKey)?.sourceUnavailable, null);
    assert.deepEqual(cleanupReceipt(request.requestId), prior);
    assert.ok(unresolvedCleanup(path));
    assert.deepEqual(h.manager.store.slot(slotId), slot);
  });
}

test("reconciling an interrupted archive lets a second submission recover on the same fenced checkout", async t => {
  const { acceptCleanup, recordCleanupTarget, recoverCleanupReceipts } = await import("../src/server/worktrees/cleanup-receipts.ts");
  const root = realpathSync(tempDir("shared-recovery-"));
  const store = new ArchiveCaptureStore(db);
  const archives = new ArchiveManager({ root, captureStore: store, intervalMs: null });
  t.after(() => archives.stop());
  const { h, clone, task, path, slotId } = await quarantinedTaskSlot(t, { archives });
  gitIn(clone, "worktree", "remove", "--force", "--force", path);
  const slot = h.manager.store.slot(slotId);
  const first = failedReport(t, store, task, path).job;
  const second = submittedReport(t, store, task, path, "initial", "docs/reports/peer").job;
  store.markFailed(second.operationKey, "source lost");
  assert.ok(store.holdUnavailable(first));
  assert.ok(store.holdUnavailable(store.get(second.operationKey)!));
  const peer = store.get(second.operationKey)!;
  const issues = (await h.sweep.revalidateAttention()).issues;
  const request = (job: typeof first) => {
    const issue = issues.find(i => i.recovery?.submission?.archiveId === job.archiveId)!;
    assert.equal(issue.path, path);
    return { action: "recover" as const, requestId: crypto.randomUUID(),
      targets: [{ id: issue.id, generation: issue.recovery!.generation }],
      copy: { fingerprint: issue.recovery!.submission!.fingerprint, originalConfirmed: true as const,
        files: [{ name: "repo-01/" + job.submission!.reportPath,
          data: Buffer.from(validReportHtml(job.archiveId)).toString("base64") }] } };
  };
  const service = () => new OrdinaryCleanup(h.sweep, h.operations, () => true, Date.now, undefined, archives);
  const before = service();
  const original = request(first);
  const review = await before.prepare(original, "local");
  assert.equal(review.targets[0]?.outcome, "ready");
  before.cancel({ ...original, token: review.token }, "local");
  acceptCleanup(original, "fixture", "fixture", review.targets, Date.now());
  recordCleanupTarget(original.requestId, { ...review.targets[0]!, outcome: "running" });
  recoverCleanupReceipts();
  const interrupted = cleanupReceipt(original.requestId)!;
  assert.equal(interrupted.targets[0]?.outcome, "uncertain");
  const restarted = service();
  await assert.rejects(restarted.prepare(request(second), "local"), /changed/);

  async function recover(cleanup: OrdinaryCleanup, job: typeof first) {
    const { action, requestId, token, targets } = await cleanup.prepare(request(job), "local");
    assert.equal(targets[0]?.outcome, "ready");
    const receipt = await cleanup.execute({ action, requestId, token }, "local");
    assert.equal(receipt.targets[0]?.outcome, "recovered");
    assert.deepEqual(receipt.targets[0]?.archiveIds, [job.archiveId]);
    assert.equal((await archives.reconcileNow()).failed, null);
    assert.equal((await verifyArchiveBundle(root, job)).kind, "verified");
    assert.equal(store.get(job.operationKey)?.status, "published");
  }
  await recover(restarted, first);
  const published = store.get(first.operationKey)!;
  assert.deepEqual(store.get(second.operationKey), peer);
  recoverCleanupReceipts();
  await recover(service(), second);
  assert.deepEqual(store.get(first.operationKey), published);
  assert.deepEqual(cleanupReceipt(original.requestId), interrupted);
  assert.ok(unresolvedCleanup(path));
  assert.ok(unresolvedCleanup(path, "", "repair"));
  assert.ok(unresolvedCleanup(path, "", "force"));
  assert.deepEqual(h.manager.store.slot(slotId), slot);
});

test("interrupted repair stays fenced across restart while reviewed recovery publishes the held archive", async t => {
  const { acceptCleanup, recordCleanupTarget, recoverCleanupReceipts } = await import("../src/server/worktrees/cleanup-receipts.ts");
  const root = realpathSync(tempDir("repair-interruption-"));
  const store = new ArchiveCaptureStore(db);
  const archives = new ArchiveManager({ root, captureStore: store, intervalMs: null });
  t.after(() => archives.stop());
  const { h, clone, task, path, slotId } = await quarantinedTaskSlot(t, { archives });
  gitIn(clone, "worktree", "remove", "--force", "--force", path);
  const slot = h.manager.store.slot(slotId);
  const { job, reportPath } = failedReport(t, store, task, path);
  assert.ok(store.holdUnavailable(job));
  const issues = (await h.sweep.revalidateAttention()).issues;
  const repair = issues.find(i => i.path === path && i.recovery?.recoveryAction === "repair")!;
  const selection = { id: repair.id, generation: repair.recovery!.generation };
  const request = { requestId: crypto.randomUUID(), action: "repair" as const, targets: [selection] };
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true);
  const review = await service.prepare(request, "local");
  assert.equal(review.targets[0]?.outcome, "ready");
  service.cancel({ ...request, token: review.token }, "local");
  acceptCleanup(request, "fixture", "fixture", review.targets, Date.now());
  recordCleanupTarget(request.requestId, { ...review.targets[0]!, outcome: "running" });
  assert.ok(unresolvedCleanup(path, "", "recover"), "a running repair still excludes recovery");
  recoverCleanupReceipts();
  recoverCleanupReceipts();
  const interrupted = cleanupReceipt(request.requestId)!;
  const [result] = interrupted.targets;
  assert.equal(result?.outcome, "uncertain");
  assert.deepEqual(result?.archiveIds, [job.archiveId]);
  assert.equal(result?.freedBytes, null);
  assert.ok(unresolvedCleanup(path));
  assert.ok(unresolvedCleanup(path, "", "force"));
  const restarted = new OrdinaryCleanup(h.sweep, h.operations, () => true, Date.now, undefined, archives);
  await assert.rejects(restarted.prepare({ ...request, requestId: crypto.randomUUID() }, "local"), /changed/);
  const issue = (await h.sweep.revalidateAttention()).issues.find(i => i.recovery?.submission?.archiveId === job.archiveId)!;
  const { action, requestId, token, targets } = await restarted.prepare({
    requestId: crypto.randomUUID(), action: "recover", targets: [{ id: issue.id, generation: issue.recovery!.generation }],
    copy: { fingerprint: issue.recovery!.submission!.fingerprint, originalConfirmed: true,
      files: [{ name: "repo-01/" + reportPath, data: Buffer.from(validReportHtml()).toString("base64") }] },
  }, "local");
  assert.equal(targets[0]?.outcome, "ready");
  assert.equal((await restarted.execute({ action, requestId, token }, "local")).targets[0]?.outcome, "recovered");
  assert.equal((await archives.reconcileNow()).failed, null);
  assert.equal((await verifyArchiveBundle(root, job)).kind, "verified");
  assert.equal(store.get(job.operationKey)?.sourceUnavailable, null);
  assert.deepEqual(cleanupReceipt(request.requestId), interrupted);
  assert.ok(unresolvedCleanup(path));
  assert.deepEqual(h.manager.store.slot(slotId), slot);
  assert.equal(getTask(task.id)?.worktreePath, path);
  assert.equal(existsSync(path), false);
});

async function retryFixture(t: TestContext) {
  const gate = overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  const { clone } = mkOriginAndClone("bounded-ordinary-");
  const path = mkLinkedWorktree(clone, "clean", join(h.taskRoot, "clean"));
  h.setIssues([makeIssue({ id: registeredCleanupIssueId("task/clean"), targetKind: "registered-leftover",
    path, repoRoot: clone, risks: [] })]);
  const issue = (await h.sweep.revalidateAttention()).issues.find(i => i.path === path)!;
  const selection = { id: issue.id, generation: issue.recovery!.generation };
  const started = Date.now();
  let now = started;
  const create = () => new OrdinaryCleanup(h.sweep, h.operations, () => true, () => now);
  const service = create();
  const requestId = crypto.randomUUID();
  const request = { requestId, action: "ordinary" as const, targets: [selection] };
  const { token } = service.preview(request, "local");
  const { reserveWorktreeCleanup } = await import("../src/server/worktrees/use-reservation.ts");
  const reservation = reserveWorktreeCleanup([path])!;
  t.after(() => reservation[Symbol.dispose]());
  await service.execute({ requestId, token, action: "ordinary" }, "local");
  const read = () => cleanupReceipt(requestId)!.targets[0]!;
  assert.equal(read().retry?.dueAt, started + 30_000);
  return { h, gate, started, path, requestId, service, create, selection, read, reservation, issue,
    advance: (ms: number) => { now = started + ms; } };
}

test("bounded ordinary checks keep the Git blocker for a durable-only task and refuse an absent owner", async t => {
  const { h, id, path } = await quarantinedTaskSlot(t);
  insertRetentionRow(id, "checkout requires review");
  (h.registry as unknown as { tasks: Map<string, Task> }).tasks.delete(id);
  assert.equal(h.registry.getTask(id), undefined);
  assert.equal(h.tasks.cleanupTaskInUse(id), false);
  assert.equal(h.tasks.cleanupTaskInUse(crypto.randomUUID()), true);
  const lock = gitIn(path, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
  writeFileSync(lock, "writer", { flag: "wx" });
  const issue = (await h.sweep.revalidateAttention()).issues.find(i => i.path === path && i.targetKind === "pool-slot")!;
  assert.equal(issue.ownership.kind, "task");
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true);
  const selection = { id: issue.id, generation: issue.recovery!.generation };
  const requestId = crypto.randomUUID();
  const review = service.preview({ requestId, action: "ordinary", targets: [selection] }, "local");
  const result = await service.execute(review, "local");
  assert.equal(result.targets[0]?.reason, "gitBusy");
  assert.equal(result.targets[0]?.retry?.slot, 1);
  await service.control({ requestId, ...selection, slot: 1, action: "stop" });
});

test("bounded ordinary deadline sleeps during repair review and rearms on cancellation", async t => {
  const { acceptCleanup, finishCleanup, recordOrdinaryFailure } = await import("../src/server/worktrees/cleanup-receipts.ts");
  const { h, clone, path } = await quarantinedTaskSlot(t);
  gitIn(clone, "worktree", "remove", "--force", "--force", path);
  const row = (await h.sweep.revalidateAttention()).issues.find(i => i.path === path)!;
  assert.equal(row.recovery?.recoveryAction, "repair");
  const selection = { id: row.id, generation: row.recovery.generation };
  let now = Date.now();
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true, () => now);
  // Model an outstanding retry from before this generation's directory went missing.
  const request = { requestId: crypto.randomUUID(), action: "ordinary" as const, targets: [selection] };
  const target = { ...service.preview(request, "local").targets[0]!, outcome: "failed" as const, reason: "contention" as const };
  acceptCleanup(request, "selection", "consent", [target], now);
  recordOrdinaryFailure(request.requestId, target, { ...row.recovery, physical: path }, "prior");
  finishCleanup(request.requestId, now);
  const due = now + 30_000;
  const wakes: (number | null)[] = [];
  service.connectRetries(() => wakes.push(service.nextRetry()));
  assert.equal(wakes.at(-1), due);
  const review = await service.prepare({ action: "repair", requestId: crypto.randomUUID(), targets: [selection] }, "local");
  assert.equal(review.targets[0]?.outcome, "ready");
  now = due;
  await service.runDueRetries();
  assert.equal(service.nextRetry(), null);
  assert.equal(cleanupReceipt(request.requestId)?.targets[0]?.retry?.attempts.length, 1);
  service.cancel(review, "local");
  assert.equal(wakes.at(-1), due);
  await service.runDueRetries();
  assert.equal(cleanupReceipt(request.requestId)?.targets[0]?.retry?.attempts.length, 2);
  assert.equal(service.nextRetry(), null);
});

for (const failure of ["notification", "target write", "receipt write"]) {
  test("bounded ordinary retry reconciles after failed " + failure + " without replay or restart", async t => {
    const { service, requestId, selection, read, h, advance, started, path, gate } = await retryFixture(t);
    const { cleanupOwned } = await import("../src/server/worktrees/cleanup-receipts.ts");
    const wakes: (number | null)[] = [];
    service.connectRetries(() => wakes.push(service.nextRetry()));
    let inspections = 0;
    h.setOccupancy(async paths => {
      inspections++;
      return new Map(paths.map(p => [p, { status: "known", occupants: [] }]));
    });
    if (failure === "notification") {
      t.mock.method(h.sweep, "receiptsChanged", () => { throw new Error("notification failed"); }, { times: 1 });
    } else {
      const update = failure === "target write"
        ? "worktree_cleanup_targets WHEN json_extract(OLD.result, '$.retry.running') = 1"
        : "worktree_cleanup_requests WHEN NEW.finished_at IS NOT NULL";
      db.exec(`CREATE TEMP TRIGGER refuse_retry_settlement BEFORE UPDATE ON ${update}
        BEGIN SELECT RAISE(ABORT, 'settlement failed'); END`);
      t.after(() => db.exec("DROP TRIGGER IF EXISTS refuse_retry_settlement"));
    }
    await assert.rejects(service.control({ requestId, ...selection, slot: 1, action: "retry" }), /failed/);
    assert.equal(read().retry?.running, true);
    assert.equal(cleanupOwned([path]), true);
    const due = wakes.at(-1);
    assert.ok(due && due > started, "reconciliation must have a future wake even without another check");
    if (failure === "notification") {
      gate(false);
      await h.sweep.refreshCapability();
    }
    advance(due - started);
    if (failure !== "notification") {
      await assert.rejects(service.runDueRetries(), /settlement failed/);
      assert.equal(read().retry?.running, true);
      const later = service.nextRetry();
      assert.ok(later && later > due, "another failed write must not cause a tight loop");
      db.exec("DROP TRIGGER refuse_retry_settlement");
      advance(later - started);
    }
    await service.runDueRetries();
    await service.runDueRetries();
    assert.equal(read().retry?.stop, "interrupted");
    assert.equal(read().retry?.running, false);
    assert.equal(read().outcome, "uncertain");
    assert.ok(cleanupReceipt(requestId)?.finishedAt);
    assert.equal(cleanupOwned([path]), false);
    assert.ok(unresolvedCleanup(path));
    assert.equal(service.nextRetry(), null);
    assert.equal(inspections, failure === "notification" ? 0 : 1);
  });
}

test("bounded ordinary final retry returns its receipt even when history immediately trims it", async t => {
  const { h, requestId, selection, started, reservation } = await retryFixture(t);
  const newer = db.prepare(`INSERT INTO worktree_cleanup_requests
    (request_id, operator, action, selection_digest, consent_digest, started_at, finished_at, unresolved)
    VALUES (?, 'local', 'ordinary', 'selection', 'consent', ?, ?, 0)`);
  for (let i = 0; i < 100; i++) newer.run(crypto.randomUUID(), started + 1, started + 1);
  reservation[Symbol.dispose]();
  const response = await h.app.request("/api/worktrees/inbox-cleanup/retry", {
    method: "POST", headers: LOOPBACK_HEADERS,
    body: JSON.stringify({ requestId, ...selection, slot: 1, action: "retry" }),
  });
  assert.equal(response.status, 200);
  assert.equal(CleanupReceipt.parse(await response.json()).targets[0]?.retry?.stop, "settled");
  assert.equal(cleanupReceipt(requestId), null);
});

test("bounded ordinary retries use the two original deadlines across restart and never force", async t => {
  const { service, create, advance, started, read, path } = await retryFixture(t);
  advance(29_999);
  await service.runDueRetries();
  assert.equal(read().retry?.attempts.length, 1);
  advance(30_000);
  await service.runDueRetries();
  assert.equal(read().retry?.dueAt, started + 120_000);
  advance(120_000);
  const restarted = create();
  await restarted.runDueRetries();
  await restarted.runDueRetries();
  assert.equal(read().retry?.stop, "exhausted");
  assert.deepEqual(read().retry?.attempts.map(a => a.at - started), [0, 30_000, 120_000]);
  assert.equal(gitIn(path, "status", "--porcelain"), "");
});

test("bounded ordinary retry now races a timer and another window, with strict scoped stop and no duplicate", async t => {
  const { h, requestId, selection, read, service, advance } = await retryFixture(t);
  const post = (data: object, origin = LOOPBACK_HEADERS.origin) => h.app.request("/api/worktrees/inbox-cleanup/retry", {
    method: "POST", headers: { ...LOOPBACK_HEADERS, origin }, body: JSON.stringify(data),
  });
  const retry = { requestId, ...selection, slot: 1, action: "retry" };
  assert.equal((await post(retry, "https://example.org")).status, 403);
  assert.equal((await post({ ...retry, path: "/" })).status, 400);
  assert.equal((await post({ ...retry, generation: "0".repeat(64) })).status, 200);
  assert.equal(read().retry?.attempts.length, 1);
  advance(30_000);
  await Promise.all([post(retry), service.runDueRetries(), post(retry)]);
  assert.equal(read().retry?.attempts.length, 2);
  assert.equal(read().retry?.slot, 2);
  const stop = { ...retry, slot: 2, action: "stop" };
  for (const request of [stop, stop, retry]) {
    assert.equal(CleanupReceipt.parse(await (await post(request)).json()).targets[0]?.retry?.stop, "stopped");
  }
  advance(180_000);
  await service.runDueRetries();
  assert.equal(read().retry?.attempts.length, 2);
});

test("bounded ordinary overdue wake expires a slot and a later explicit check can start a fresh budget", async t => {
  const { service, selection, read, advance } = await retryFixture(t);
  advance(240_000);
  await service.runDueRetries();
  assert.equal(read().retry?.stop, "exhausted");
  assert.equal(read().retry?.attempts.length, 2);
  const next = service.preview({ requestId: crypto.randomUUID(), action: "ordinary", targets: [selection] }, "local");
  const receipt = await service.execute(next, "local");
  assert.equal(receipt.targets[0]?.retry?.slot, 1);
  await service.control({ ...selection, requestId: receipt.requestId, slot: 1, action: "stop" });
});

test("bounded ordinary dismissal during an attempt survives reopening and preserves the result", async t => {
  const { service, requestId, issue, selection, read, h, advance } = await retryFixture(t);
  const { dismissAttentionItems } = await import("../src/server/attention-dismissals.ts");
  const key = cleanupCaseKey(issue.recovery!);
  const seen = deferred();
  const resume = deferred();
  h.setOccupancy(async paths => {
    seen.resolve();
    await resume.promise;
    return new Map(paths.map(path => [path, { status: "known", occupants: [] }]));
  });
  const running = service.control({ requestId, ...selection, slot: 1, action: "retry" });
  await seen.promise;
  const current = () => key.occurrence;
  const dismissed = dismissAttentionItems([{ ...key, basis: 0 }], Date.now(), current);
  resume.resolve();
  assert.ok(dismissed.stored);
  assert.ok(dismissAttentionItems([{ itemId: key.itemId, occurrence: CLEANUP_CASE_CLEARED,
    reopen: key.occurrence, basis: dismissed.accepted[0]!.revision }], Date.now(), current).stored);
  await running;
  advance(200_000);
  await service.runDueRetries();
  assert.equal(read().retry?.stop, "dismissed");
  assert.equal(read().retry?.attempts.length, 2);
  assert.equal(read().reason, "contention");
  assert.equal(read().retry?.running, false);
});

test("dismissing a case or the card for a period stops its scheduled checks", async t => {
  t.after(() => db.exec("DELETE FROM attention_snoozes"));
  for (const target of ["case", "card"] as const) {
    db.exec("DELETE FROM attention_snoozes");
    const { service, issue, read, advance } = await retryFixture(t);
    snoozeCleanup(["another-case"], "1d", Date.now());
    assert.equal(read().retry?.stop, null, "another case's dismissal leaves this one alone");
    snoozeCleanup(target === "card" ? "card" : [issue.recovery!.caseId], "1d", Date.now());
    assert.equal(read().retry?.stop, "dismissed", target);
    advance(200_000);
    await service.runDueRetries();
    assert.equal(read().retry?.attempts.length, 1, target);
  }
});

test("bounded ordinary pause, stale cancel, confirmation and changed selection never replay force", async t => {
  const { h, selection, read, reservation, advance, service, path } = await retryFixture(t);
  reservation[Symbol.dispose]();
  let removals = 0;
  let reviewTime = Date.now();
  const reviewer = new OrdinaryCleanup(h.sweep, h.operations, () => true, () => reviewTime, {
    "registered-leftover": {
      supports: issue => issue.path === path,
      pin: () => ({
        fingerprint: "clean", inspect: async () => "clean", stagingPath: join(h.dir, "stage"),
        loss: { branch: "clean", files: 0, ignored: 0, unpublished: 0, unlock: false, heldCopy: false },
        [Symbol.dispose]() {},
        async remove() { removals++; return "changed"; },
      }),
    },
  });
  const prepare = () => reviewer.prepare({ requestId: crypto.randomUUID(), action: "force", targets: [selection] }, "local");
  const first = await prepare();
  assert.equal(read().retry?.paused, true);
  advance(31_000);
  await service.runDueRetries();
  assert.equal(read().retry?.attempts.length, 1);
  reviewer.cancel(first, "local");
  assert.equal(read().retry?.paused, false);
  const expiring = await prepare();
  reviewTime = expiring.expiresAt;
  const second = await prepare();
  assert.throws(() => reviewer.cancel(expiring, "local"), /expired/);
  assert.throws(() => reviewer.cancel(first, "local"), /expired/);
  assert.equal(read().retry?.paused, true);
  writeFileSync(join(path, "draft"), "keep");
  const receipt = await reviewer.execute(second, "local");
  assert.equal(receipt.targets[0]?.outcome, "skipped");
  assert.equal(read().retry?.stop, "reviewed");
  advance(240_000);
  await service.runDueRetries();
  assert.equal(removals, 0);
  assert.equal(readFileSync(join(path, "draft"), "utf8"), "keep");
});

for (const reason of ["rollback", "replacement", "unknown use", "interrupted claim", "permanent refusal"]) {
  test("bounded ordinary stops on " + reason, async t => {
    const { h, service, read, gate, advance, path, requestId, reservation } = await retryFixture(t);
    const { activeRetries, claimRetry, recoverCleanupReceipts, cleanupOwned } = await import("../src/server/worktrees/cleanup-receipts.ts");
    assert.ok(cleanupOwned([join(h.dir, "other"), path]));
    assert.equal(cleanupOwned([path + "-other"]), false);
    if (reason === "rollback") {
      gate(false);
      await h.sweep.refreshCapability();
      gate(true);
    } else if (reason === "replacement") {
      renameSync(path, path + "-prior");
      mkdirSync(path);
      writeFileSync(join(path, "draft"), "replacement");
    } else if (reason === "unknown use") h.setOccupancy(async () => new Map());
    else if (reason === "interrupted claim") {
      assert.ok(claimRetry(activeRetries().find(row => row.requestId === requestId)!, Date.now()));
      recoverCleanupReceipts();
      recoverCleanupReceipts();
      assert.equal(read().outcome, "uncertain");
      assert.ok(unresolvedCleanup(path));
    } else reservation[Symbol.dispose]();
    advance(30_000);
    await service.runDueRetries();
    assert.ok(read().retry?.stop);
    assert.equal(read().retry?.dueAt, null);
    assert.equal(cleanupOwned([path]), false);
    if (reason === "unknown use") assert.equal(read().reason, "occupied");
    if (reason === "permanent refusal") assert.equal(read().reason, "deletion");
    if (reason === "replacement") assert.equal(readFileSync(join(path, "draft"), "utf8"), "replacement");
  });
}

test("bounded ordinary Git lock in a mixed batch keeps dirty work and unresolved archives outside the retry", async t => {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  const { clone } = mkOriginAndClone("retry-mixed-");
  const checkout = (name: string) => mkLinkedWorktree(clone, name, join(h.taskRoot, name));
  const paths = [checkout("writer"), checkout("edits"), checkout("protected")];
  const [writer, edits, protectedPath] = paths;
  assert.ok(writer && edits && protectedPath);
  const lock = gitIn(writer, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
  writeFileSync(lock, "other writer", { flag: "wx" });
  writeFileSync(join(edits, "notes"), "untracked");
  h.setIssues(paths.map(path => makeIssue({ path, repoRoot: clone, targetKind: "registered-leftover",
    reason: path === protectedPath ? "archive incomplete" : "needs review", risks: path === edits ? ["local-changes"] : [],
    id: registeredCleanupIssueId("task/" + basename(path)) })));
  const rows = (await h.sweep.revalidateAttention()).issues;
  const targets = paths.map(path => {
    const issue = rows.find(row => row.path === path)!;
    return { id: issue.id, generation: issue.recovery!.generation };
  });
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true);
  const review = service.preview({ requestId: crypto.randomUUID(), action: "ordinary", targets }, "local");
  const receipt = await service.execute(review, "local");
  assert.deepEqual(receipt.targets.map(row => row.reason), ["gitBusy", "local", "archive"]);
  assert.deepEqual(receipt.targets.map(row => !!row.retry), [true, false, false]);
  const { cleanupHistory } = await import("../src/server/worktrees/cleanup-receipts.ts");
  cleanupHistory(0, Date.now() + 31 * DAY);
  assert.ok(cleanupReceipt(review.requestId), "pending series survives history trimming");
  assert.equal(readFileSync(lock, "utf8"), "other writer");
  rmSync(lock);
  const checked = await service.control({ requestId: review.requestId, ...targets[0]!, slot: 1, action: "retry" });
  assert.equal(checked?.targets[0]?.reason, "deletion");
  assert.equal(checked?.targets[0]?.retry?.stop, "settled");
  assert.deepEqual(checked?.targets.slice(1), receipt.targets.slice(1));
  assert.equal(readFileSync(join(edits, "notes"), "utf8"), "untracked");
  assert.equal(gitIn(writer, "status", "--porcelain"), "");
});

async function checkoutActionFixture(t: TestContext, provider: "mission" | "git", rename?: ArchiveManagerOptions["rename"]) {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const root = realpathSync(tempDir("checkout-action-archive-"));
  const store = new ArchiveCaptureStore(db);
  const archives = new ArchiveManager({ root, captureStore: store, intervalMs: null, rename });
  t.after(() => archives.stop());
  const h = createHarness(t, { archives });
  h.registry.sessionsObserved = () => true;
  const { clone } = mkOriginAndClone("checkout-action-");
  const id = "inbox-cleanup-" + crypto.randomUUID();
  let path: string;
  let leaseId: string | null = null;
  if (provider === "mission") {
    const grant = await h.manager.acquire({ repositoryPath: clone, baseSha: gitIn(clone, "rev-parse", "HEAD"),
      owner: { kind: "task", key: id + ":0" } });
    assert.equal(grant.outcome, "acquired");
    path = grant.lease.path;
    leaseId = grant.lease.leaseId;
    gitIn(path, "switch", "-c", id);
  } else {
    const { worktreeSlotPath } = await import("../src/server/dispatcher.ts");
    path = mkLinkedWorktree(clone, id, worktreeSlotPath(id, 0));
  }
  const task = makeTask({ id, repoRoot: clone, worktreePath: path, provider, branch: id, worktreeLeaseId: leaseId,
    outcome: "completed" });
  h.registry.upsertTask(task);
  insertRetentionRow(id, "checkout has untracked files");
  db.prepare("UPDATE task_worktree_retention SET generation=? WHERE task_id=?").run(taskResourceGeneration(task), id);
  const file = join(path, "report.html");
  writeFileSync(file, "r".repeat(36 * 1024));
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true, Date.now, undefined, archives);
  const row = (await h.sweep.revalidateAttention()).issues.find(issue => issue.path === path)!;
  assert.equal(row?.recovery?.checkout?.provider, provider, JSON.stringify(row));
  const request = (action: "save" | "delete") => ({
    action, requestId: crypto.randomUUID(), checkoutRevision: row.recovery!.checkout!.revision,
    targets: [{ id: row.id, generation: row.recovery!.generation }],
  });
  const run = async (action: "save" | "delete") => {
    const fresh = (await h.sweep.revalidateAttention()).issues.find(issue => issue.path === path)!;
    const review = await service.prepare({ ...request(action), checkoutRevision: fresh.recovery!.checkout!.revision }, "local");
    assert.equal(review.targets[0]?.outcome, "ready");
    const execution = { action, requestId: review.requestId, token: review.token };
    const receipt = await service.execute(execution, "local");
    assert.deepEqual(await service.execute(execution, "local"), receipt);
    return receipt.targets[0]!;
  };
  return { h, root, file, store, archives, service, run, request, task, id, path, clone };
}

for (const provider of ["mission", "git"] as const) {
  test("checkout action saves the only untracked report before releasing " + provider, async t => {
    const { h, root, store, run, path, file, id, clone } = await checkoutActionFixture(t, provider);
    const head = gitIn(clone, "rev-parse", id);
    const result = await run("save");
    assert.equal(result.outcome, provider === "git" ? "removed" : "returned", JSON.stringify(result));
    assert.equal(result.reason, "saved");
    assert.match(result.record!, /Local files left in/);
    assert.ok(result.savedArchiveKey);
    const [job] = store.forTask(id);
    assert.equal(job?.status, "published");
    assert.equal((await verifyArchiveBundle(root, job!)).kind, "verified");
    assert.equal(job?.scope?.files?.[0]?.bytes, 36 * 1024);
    assert.equal(gitIn(clone, "rev-parse", id), head);
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(path), provider === "mission");
    if (provider === "mission") assert.equal(h.manager.store.slotByPath(path)?.state, "available");
    assert.equal(getTask(id)?.worktreePath, null);
    assert.equal(getTaskWorktreeRetention(id), null);
    assert.ok(!(await h.sweep.revalidateAttention()).issues.some(i => i.path === path));
  });

  test("checkout action Save releases a clean " + provider + " checkout without archiving", async t => {
    const { h, store, run, path, file, id } = await checkoutActionFixture(t, provider);
    rmSync(file);
    assert.equal(gitIn(path, "status", "--porcelain", "--untracked-files=all"), "");

    const result = await run("save");
    assert.equal(result.outcome, provider === "mission" ? "returned" : "removed", JSON.stringify(result));
    assert.equal(result.reason, "released");
    assert.equal(result.savedArchiveKey, undefined);
    assert.deepEqual(store.forTask(id), []);
    assert.equal(existsSync(path), provider === "mission");
    if (provider === "mission") assert.equal(h.manager.store.slotByPath(path)?.state, "available");
  });

  test("checkout action deletes just the selected " + provider + " checkout without archiving", async t => {
    const { h, store, run, path, id, clone } = await checkoutActionFixture(t, provider);
    const sibling = mkLinkedWorktree(clone, "keep", join(h.dir, "keep"));
    writeFileSync(join(sibling, "keep.txt"), "keep");
    writeFileSync(join(path, ".gitignore"), "ignored\n");
    writeFileSync(join(path, "ignored"), "discard");
    const result = await run("delete");
    assert.equal(result.outcome, "removed", JSON.stringify(result));
    assert.equal(existsSync(path), false);
    assert.equal(h.manager.store.slotByPath(path), null);
    assert.equal(getTask(id)?.worktreePath, null);
    assert.deepEqual(store.forTask(id), []);
    assert.equal(readFileSync(join(sibling, "keep.txt"), "utf8"), "keep");
    assert.ok(gitIn(clone, "rev-parse", id));
  });
}

const commitHere = (path: string) => {
  gitIn(path, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-m", "unpushed work");
  return gitIn(path, "rev-parse", "HEAD");
};

for (const provider of ["mission", "git"] as const) {
  // Delete needs no confirmation, so the card's words are the only warning: a commit no branch
  // holds must read as only here, and a click made before it existed must not remove it.
  test("a detached " + provider + " checkout names its unpushed commit as only here before Delete", async t => {
    const { h, run, path, clone, service, request } = await checkoutActionFixture(t, provider);
    // Reviewed while the task's branch was checked out, then detached before the removal runs.
    const review = await service.prepare(request("delete"), "local");
    assert.equal(review.targets[0]?.outcome, "ready");
    gitIn(path, "switch", "--detach");
    const commit = commitHere(path);
    assert.equal(gitIn(clone, "for-each-ref", "--contains", commit), "", "no ref holds the commit");
    const receipt = await service.execute({ requestId: review.requestId, action: "delete", token: review.token }, "local");
    assert.ok(["blocked", "skipped"].includes(receipt.targets[0]!.outcome), JSON.stringify(receipt.targets[0]));
    assert.equal(gitIn(path, "rev-parse", "HEAD"), commit);

    const row = (await h.sweep.revalidateAttention()).issues.find(issue => issue.path === path)!;
    assert.equal(row.branch, null);
    assert.equal(row.recovery?.checkout?.provider, undefined, "Save cannot keep a commit no branch holds");
    assert.equal(isIssueDeletable(row), true);
    assert.deepEqual(cleanupCost(row), { text: "1 local file and 1 unpushed commit are only here", loss: true });
    assert.equal((await run("delete")).outcome, "removed");
    assert.equal(existsSync(path), false);
  });

  test("a " + provider + " checkout on another branch keeps its unpushed commit reachable", async t => {
    const { h, run, path, clone, id } = await checkoutActionFixture(t, provider);
    gitIn(path, "switch", "-c", "side-work");
    const commit = commitHere(path);
    const row = (await h.sweep.revalidateAttention()).issues.find(issue => issue.path === path)!;
    assert.equal(row.branch, "side-work", "the branch that holds the commit, not the task's recorded one");
    assert.notEqual(gitIn(clone, "rev-parse", id), commit);
    assert.deepEqual(cleanupCost(row), { text: "1 local file is only here. 1 unpushed commit stays on its branch", loss: true });
    assert.equal(isIssueDeletable(row), true);
    assert.equal(!!row.recovery?.checkout?.provider, provider === "mission", "Save needs a one-off checkout on its task's branch");
    assert.equal((await run("delete")).outcome, "removed");
    assert.equal(existsSync(path), false);
    assert.equal(gitIn(clone, "rev-parse", "side-work"), commit);
  });
}

for (const away of [["switch", "--detach"], ["switch", "-c", "side-work"]]) {
  // Save keeps files under the task's branch, so it is withdrawn off that branch and says so.
  test("a one-off checkout off its task's branch names the branch as the reason: " + away.join(" "), async t => {
    const { h, path, file, service, id } = await checkoutActionFixture(t, "git");
    const reason = async () => {
      const row = (await h.sweep.revalidateAttention()).issues.find(issue => issue.path === path)!;
      assert.equal(isIssueDeletable(row), true);
      return row.recovery?.checkout?.provider ? null : ordinaryCleanupBlocker(row);
    };
    gitIn(path, ...away);
    assert.equal(await reason(), "branch", "local files alone never withdraw Save, so they are not the reason");
    rmSync(file);
    assert.equal(await reason(), "branch");
    const row = (await h.sweep.revalidateAttention()).issues.find(issue => issue.path === path)!;
    const check = await service.prepare({ action: "ordinary", requestId: crypto.randomUUID(),
      targets: [{ id: row.id, generation: row.recovery!.generation }] }, "local");
    const receipt = await service.execute({ requestId: check.requestId, action: "ordinary", token: check.token }, "local");
    assert.equal(receipt.targets[0]?.reason, "branch");
    gitIn(path, "switch", id);
    assert.equal(await reason(), null, "back on its branch, Save is offered again");
  });
}

test("checkout removal itself refuses an unpushed commit on a detached HEAD, whatever the card offered", async t => {
  const { path } = await checkoutActionFixture(t, "mission");
  gitIn(path, "switch", "--detach");
  commitHere(path);
  const { worktreeReturnBlocker } = await import("../src/server/git/worktree-return-safety.ts");
  assert.equal(await worktreeReturnBlocker(path, { strictIndex: true, localWork: "discard", ignoredFiles: "allow" }),
    "checkout has unpublished commits on a detached HEAD");
});

// A stale or switched button must remove nothing. An attached repository limits a row to its
// own checkout: Save is for single-repository tasks, and Delete leaves the sibling alone.
test("checkout action rejects stale slot versions and mixed actions, and deletes one attached checkout", async t => {
  const { h, file, task, path, request, service, clone } = await checkoutActionFixture(t, "mission");
  const review = await service.prepare(request("save"), "local");
  await assert.rejects(service.execute({ requestId: review.requestId, action: "delete", token: review.token }, "local"), /changed/);
  db.prepare("UPDATE worktree_slots SET version=version+1 WHERE path=?").run(path);
  const receipt = await service.execute({ requestId: review.requestId, action: "save", token: review.token }, "local");
  assert.equal(receipt.targets[0]?.outcome, "skipped");
  await assert.rejects(service.prepare(request("delete"), "local"), /changed/);
  const sibling = mkLinkedWorktree(clone, "other", join(h.dir, "other"));
  const attached = { ...task, extraRepos: [{ repoRoot: clone, provider: "git" as const, branch: "other",
    worktreePath: sibling, worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null }] };
  h.registry.upsertTask(attached);
  db.prepare("UPDATE task_worktree_retention SET generation=? WHERE task_id=?").run(taskResourceGeneration(attached), task.id);
  const rows = (await h.sweep.revalidateAttention()).issues.filter(i => i.recovery?.checkout);
  assert.deepEqual(rows.map(i => i.path).sort(), [path, sibling].sort());
  assert.ok(rows.every(i => !i.recovery?.checkout?.provider), "an attached repository offers Delete, not Save");
  const row = rows.find(i => i.path === path)!;
  const ready = await service.prepare({ action: "delete", requestId: crypto.randomUUID(),
    checkoutRevision: row.recovery!.checkout!.revision,
    targets: [{ id: row.id, generation: row.recovery!.generation }] }, "local");
  const removed = await service.execute({ requestId: ready.requestId, action: "delete", token: ready.token }, "local");
  assert.equal(removed.targets[0]?.outcome, "removed", JSON.stringify(removed.targets[0]));
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(sibling), true);
  assert.equal(getTask(task.id)?.worktreePath, null);
  assert.equal(getTask(task.id)?.extraRepos[0]?.worktreePath, sibling);
});

test("checkout action previews ignored dependencies without archiving or deleting them", async t => {
  const { h, file, path, store, id, run } = await checkoutActionFixture(t, "git");
  writeFileSync(join(path, ".gitignore"), "node_modules/\n");
  mkdirSync(join(path, "node_modules"));
  const local = join(path, "node_modules", "local.js");
  writeFileSync(local, "local edit");
  const row = (await h.sweep.revalidateAttention()).issues.find(issue => issue.path === path)!;
  assert.deepEqual(row.recovery?.checkout?.ignoredPaths, ["node_modules/"]);
  assert.equal((await run("save")).reason, "ignored");
  assert.equal(readFileSync(local, "utf8"), "local edit");
  assert.ok(existsSync(file));
  assert.deepEqual(store.forTask(id), []);
});

// Save must finish the archive it started before the files go.
test("checkout action retries a failed capture before save without restarting", async t => {
  let fail = true;
  const { run, file, path, store, id, root } = await checkoutActionFixture(t, "git", async (from, to) => {
    if (fail) throw new Error("archive temporarily unavailable");
    await files.rename(from, to);
  });
  assert.equal((await run("save")).outcome, "blocked");
  const [failed] = store.forTask(id);
  assert.equal(failed?.status, "failed");
  const retry = await run("save");
  assert.equal(retry.reason, "captureFailed");
  assert.equal(store.forTask(id)[0]?.attempts, failed!.attempts + 1);
  assert.equal(readFileSync(file, "utf8"), "r".repeat(36 * 1024));
  fail = false;
  // Even with writable storage, another file of the same size cannot satisfy the frozen job.
  writeFileSync(file, "x".repeat(36 * 1024));
  assert.equal((await run("save")).reason, "captureFailed");
  assert.equal(readFileSync(file, "utf8"), "x".repeat(36 * 1024));
  writeFileSync(file, "r".repeat(36 * 1024));
  const done = await run("save");
  assert.equal(done.outcome, "removed");
  assert.equal(done.reason, "saved");
  assert.equal(existsSync(path), false);
  const jobs = store.forTask(id);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.operationKey, failed!.operationKey);
  assert.equal(jobs[0]?.status, "published");
  assert.equal((await verifyArchiveBundle(root, jobs[0]!)).kind, "verified");
});

// A failed archive must not hold a checkout the operator asked to delete, and must not stay
// queued to read a folder that is gone.
test("checkout action deletes past a failed capture and discards it", async t => {
  const { run, path, store, id } = await checkoutActionFixture(t, "git", async () => {
    throw new Error("archive unavailable");
  });
  assert.equal((await run("save")).outcome, "blocked");
  assert.equal(store.forTask(id)[0]?.status, "failed");
  const done = await run("delete");
  assert.equal(done.outcome, "removed", JSON.stringify(done));
  assert.equal(done.reason, "deleted");
  assert.equal(existsSync(path), false);
  assert.equal(store.forTask(id)[0]?.status, "deleted");
});

test("checkout action retains ignored files, failed captures and changes during archive verification", async t => {
  const { run, path, file, archives, id } = await checkoutActionFixture(t, "git");
  writeFileSync(join(path, ".gitignore"), "ignored\n");
  writeFileSync(join(path, "ignored"), "secret");
  assert.equal((await run("save")).reason, "ignored");
  assert.equal(readFileSync(join(path, "ignored"), "utf8"), "secret");
  renameSync(join(path, "ignored"), join(path, "ordinary"));
  const preserve = archives.preserveCheckoutFiles.bind(archives);
  archives.preserveCheckoutFiles = async () => ({ ok: false, error: "unavailable" });
  assert.equal((await run("save")).reason, "preservation");
  archives.preserveCheckoutFiles = async input => {
    const result = await preserve(input);
    writeFileSync(file, "edited while saving");
    return result;
  };
  assert.equal((await run("save")).reason, "changed");
  assert.equal(readFileSync(file, "utf8"), "edited while saving");
  assert.equal(getTask(id)?.worktreePath, path);
});

test("checkout action refuses changed previews, unknown use and an unfinished submission", async t => {
  const { h, task, store, path, file, request, service, run } = await checkoutActionFixture(t, "git");
  writeFileSync(file, "new work after this row was shown");
  await assert.rejects(service.prepare(request("delete"), "local"), /changed/);
  h.setOccupancy(async paths => new Map(paths.map(p => [p, { status: "unknown" as const, reason: "no answer" }])));
  assert.equal((await run("delete")).reason, "occupied");
  h.setOccupancy(async paths => new Map(paths.map(p => [p, { status: "known" as const, occupants: [] }])));
  const fresh = (await h.sweep.revalidateAttention()).issues.find(issue => issue.path === path)!;
  const review = await service.prepare({ ...request("delete"), checkoutRevision: fresh.recovery!.checkout!.revision }, "local");
  const { job } = submittedReport(t, store, task, path);
  const result = await service.execute({ action: "delete", requestId: review.requestId, token: review.token }, "local");
  assert.equal(result.targets[0]?.outcome, "skipped");
  assert.equal(store.get(job.operationKey)?.status, "submitted");
  assert.equal(readFileSync(file, "utf8"), "new work after this row was shown");
  assert.equal(getTask(task.id)?.worktreePath, path);
});

test("checkout action refuses an active task and preserves a protected pool lease on save failure", async t => {
  const { h, task, path, run, file, store } = await checkoutActionFixture(t, "mission");
  const slot = h.manager.store.slotByPath(path);
  writeFileSync(join(path, ".gitignore"), "secret.txt\n");
  writeFileSync(join(path, "secret.txt"), "private");
  assert.equal((await run("save")).reason, "ignored");
  assert.deepEqual(h.manager.store.slotByPath(path), slot);
  assert.deepEqual(store.forTask(task.id), []);
  h.registry.upsertTask({ ...task, status: "running", completedAt: null });
  const state = await h.sweep.revalidateAttention();
  assert.ok(!state.issues.some(issue => issue.path === path && issue.recovery?.checkout));
  assert.equal(existsSync(file), true);
  assert.equal(readFileSync(join(path, "secret.txt"), "utf8"), "private");
});

test("checkout action never archives or drops an edited lease env copy", async t => {
  const { path, clone } = await checkoutActionFixture(t, "mission");
  const { collectNativeLocalWork, IGNORED_LOCAL_WORK } = await import("../src/server/worktrees/native-lease-return.ts");
  writeFileSync(join(path, ".gitignore"), ".env\n");
  writeFileSync(join(clone, ".env"), "source");
  writeFileSync(join(path, ".env"), "local edit");
  const target = { sha: gitIn(path, "rev-parse", "HEAD"), envCopies: [".env"] };
  const collect = () => collectNativeLocalWork(path, async () => target, { mainCheckout: clone });
  assert.deepEqual(await collect(), { kind: "held", reason: IGNORED_LOCAL_WORK });
  writeFileSync(join(path, ".env"), "source");
  const verified = await collect();
  assert.equal(verified.kind, "files");
  assert.deepEqual(verified.retainedUnder?.omittedEnvCopies, [".env"]);
  assert.ok(!verified.files.some(file => file.path === ".env"));
});

test("checkout action accepts only a single displayed revision and cannot upgrade a check", async t => {
  const { request, service, file } = await checkoutActionFixture(t, "git");
  const { CleanupPreviewRequest } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const selection = request("delete");
  assert.ok(CleanupPreviewRequest.safeParse(selection).success);
  assert.ok(!CleanupPreviewRequest.safeParse({ ...selection, checkoutRevision: undefined }).success);
  assert.ok(!CleanupPreviewRequest.safeParse({ ...selection, action: "ordinary" }).success);
  assert.ok(!CleanupPreviewRequest.safeParse({ ...selection, targets: [...selection.targets,
    { id: "a".repeat(64), generation: "b".repeat(64) }] }).success);
  const check = await service.prepare({ targets: selection.targets, requestId: selection.requestId, action: "ordinary" }, "local");
  await assert.rejects(service.execute({ action: "delete", token: check.token, requestId: check.requestId }, "local"), /changed/);
  assert.ok(existsSync(file));
});

// A restart can renumber the disk. The lease record keeps the old number, and nothing else changes.
for (const action of ["delete", "save"] as const) {
  test(action + " works on a finished pool slot leased before the disk was renumbered", async t => {
    const { h, run, path } = await checkoutActionFixture(t, "mission");
    recordEarlierDevice(h, path);
    const result = await run(action);
    assert.ok(result.outcome === "removed" || result.outcome === "returned", JSON.stringify([result.outcome, result.reason]));
  });

  // Forgiving the device number must not let another checkout through. This one is a new worktree
  // of the same branch at the same path, so only its identity on disk tells it apart.
  test(action + " refuses another checkout at the path of a slot leased before the disk was renumbered", async t => {
    const { h, service, path, id, clone } = await checkoutActionFixture(t, "mission");
    recordEarlierDevice(h, path);
    gitIn(clone, "worktree", "remove", "--force", path);
    gitIn(clone, "worktree", "add", path, id);
    writeFileSync(join(path, "unrelated.txt"), "someone else's");
    // The card as it lists the folder now, so nothing is refused for being out of date.
    const row = await rowAt(h, path);
    const review = await service.prepare({ action, requestId: crypto.randomUUID(),
      checkoutRevision: row.recovery!.checkout!.revision,
      targets: [{ id: row.id, generation: row.recovery!.generation }] }, "local");
    const result = review.targets[0]!.outcome !== "ready" ? review.targets[0]!
      : (await service.execute({ requestId: review.requestId, action, token: review.token }, "local")).targets[0]!;
    assert.equal(result.outcome, "blocked", JSON.stringify([result.outcome, result.reason, result.detail]));
    assert.equal(existsSync(join(path, "unrelated.txt")), true);
    assert.equal(h.manager.store.slotByPath(path)?.state, "leased");
  });

  // Another disk mounted at the path reports a device its parent directory does not have. That is
  // not a renumbered disk, so the slot stays. The mounted disk is faked in what `lstat` reports.
  test(action + " refuses a checkout on another disk, mounted at the path of a slot leased before the disk was renumbered", async t => {
    const { h, service, path, file } = await checkoutActionFixture(t, "mission");
    recordEarlierDevice(h, path);
    const real = { lstatSync: fs.lstatSync, statSync: fs.statSync };
    for (const name of ["lstatSync", "statSync"] as const) {
      t.mock.method(fs, name, ((target: PathLike, options?: StatSyncOptions) => {
        const stat = real[name](target, options as { bigint: true });
        if (stat && typeof stat.dev === "bigint" && (String(target) === path || String(target).startsWith(path + "/"))) {
          stat.dev += 9n;
        }
        return stat;
      }) as typeof fs.statSync);
    }
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const row = await rowAt(h, path);
    const review = await service.prepare({ action, requestId: crypto.randomUUID(),
      checkoutRevision: row.recovery!.checkout!.revision,
      targets: [{ id: row.id, generation: row.recovery!.generation }] }, "local");
    const result = review.targets[0]!.outcome !== "ready" ? review.targets[0]!
      : (await service.execute({ requestId: review.requestId, action, token: review.token }, "local")).targets[0]!;
    assert.equal(result.outcome, "blocked", JSON.stringify([result.outcome, result.reason, result.detail]));
    if (action === "delete") assert.match(result.detail ?? "", /not the checkout the slot was leased with/);
    assert.equal(existsSync(file), true);
    assert.equal(h.manager.store.slotByPath(path)?.state, "leased");
  });
}

/** Rewrites a slot's lease record as it reads after a restart has renumbered the disk. */
function recordEarlierDevice(h: Harness, path: string): void {
  const slot = h.manager.store.slotByPath(path)!;
  const row = db.prepare("SELECT terminal_registration reg FROM worktree_slots WHERE id = ?").get(slot.id) as { reg: string };
  const [admin, identities] = JSON.parse(row.reg);
  const earlier = JSON.stringify([admin, identities.map((entry: unknown[]) => [String(BigInt(entry[0] as string) + 5n), ...entry.slice(1)])]);
  db.prepare("UPDATE worktree_slots SET terminal_registration = ? WHERE id = ?").run(earlier, slot.id);
}

/** The case the card shows for one folder, after a fresh inspection. */
const rowAt = async (h: Harness, path: string) =>
  (await h.sweep.revalidateAttention()).issues.find(issue => issue.path === path)!;

/** Delete as the operator clicks it: one row, its displayed revision, no confirmation. */
async function clickDelete(service: OrdinaryCleanup, row: WorktreeCleanupIssue) {
  const review = await service.prepare({ action: "delete", requestId: crypto.randomUUID(),
    checkoutRevision: row.recovery!.checkout!.revision,
    targets: [{ id: row.id, generation: row.recovery!.generation }] }, "local");
  const receipt = await service.execute({ requestId: review.requestId, action: "delete", token: review.token }, "local");
  return receipt.targets[0]!;
}

// Delete releases the task's lease before the files go. When removal then fails, the slot that
// survives must still be that task's row, carry the reason, and delete on a second try.
test("a Delete that fails after releasing the lease keeps the task's row, its reason and Try again", async t => {
  const { h, path, task, service } = await checkoutActionFixture(t, "mission");
  // A folder nothing can be removed from, as a root-owned folder left by a container is.
  const stuck = join(path, "stuck");
  mkdirSync(stuck);
  writeFileSync(join(stuck, "kept.txt"), "kept");
  chmodSync(stuck, 0o500);
  t.after(() => { if (existsSync(stuck)) chmodSync(stuck, 0o700); });
  const before = await rowAt(h, path);

  const failed = await clickDelete(service, before);
  assert.equal(failed.outcome, "uncertain", JSON.stringify(failed));
  assert.match(failed.detail ?? "", /Permission denied|EACCES/);
  assert.equal(h.manager.store.slotByPath(path)?.state, "quarantined");

  const after = await rowAt(h, path);
  assert.equal(after.label, task.title);
  assert.equal(after.ownership.kind, "task");
  assert.equal(after.recovery!.physical, before.recovery!.physical, "it is still the same folder");

  chmodSync(stuck, 0o700);
  const retried = await clickDelete(service, after);
  assert.equal(retried.outcome, "removed", JSON.stringify([retried.outcome, retried.reason, retried.detail]));
  assert.equal(existsSync(path), false);
});

// A removal that fails leaves the slot quarantined, and the background pass rebuilds quarantined
// slots of finished tasks under the task's cleanup lock. Try again must wait for that pass, not be
// refused for a cleanup the operator did not start.
test("Try again waits for the background rebuild of the slot a failed Delete left behind", async t => {
  const { h, path, service } = await checkoutActionFixture(t, "mission");
  const stuck = join(path, "stuck");
  mkdirSync(stuck);
  writeFileSync(join(stuck, "kept.txt"), "kept");
  chmodSync(stuck, 0o500);
  t.after(() => { if (existsSync(stuck)) chmodSync(stuck, 0o700); });
  const failed = await clickDelete(service, await rowAt(h, path));
  assert.equal(failed.outcome, "uncertain", JSON.stringify(failed));
  chmodSync(stuck, 0o700);
  const after = await rowAt(h, path);
  // Hold the background pass at its process scan, inside the task's cleanup lock.
  const entered = deferred(), release = deferred();
  let hold = true;
  h.setOccupancy(async paths => {
    if (hold) {
      hold = false;
      entered.resolve();
      await release.promise;
    }
    return new Map(paths.map(folder => [folder, { status: "known" as const, occupants: [] }]));
  });
  const sweeping = h.tasks.destroyTerminalQuarantines();
  await entered.promise;

  const retried = clickDelete(service, after);
  // A click that does not wait has answered well before this.
  await new Promise(resolve => setTimeout(resolve, 1_000));
  release.resolve();
  await sweeping;

  const result = await retried;
  assert.doesNotMatch(result.detail ?? "", /has not ended/);
  assert.equal(result.outcome, "removed", JSON.stringify([result.outcome, result.reason, result.detail]));
  assert.equal(existsSync(path), false);
});

// A slot can stay quarantined after its task released it, and the task can then be deleted. No
// task is left to own the Delete, so the slot's own checks have to take it.
test("Delete removes a released quarantined slot whose task was deleted", async t => {
  const { h, path, id, service } = await checkoutActionFixture(t, "mission");
  db.prepare(`UPDATE worktree_slots SET state='quarantined', quarantine_category='transition',
    last_released_lease_id=active_lease_id, last_released_owner_kind=active_owner_kind,
    last_released_owner_key=active_owner_key, active_lease_id=NULL, active_owner_kind=NULL,
    active_owner_key=NULL WHERE path=?`).run(path);
  h.registry.removeTask(id);
  db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
  const row = await rowAt(h, path);
  assert.equal(isIssueDeletable(row), true, JSON.stringify(row));
  const result = await clickDelete(service, row);
  assert.equal(result.outcome, "removed", JSON.stringify([result.outcome, result.reason, result.detail]));
  assert.equal(existsSync(path), false);
});

// An unfinished archive outlives its task. With no task and no pool slot, Delete discards the
// archive, and the folder is left to the leftover list.
test("Delete discards a deleted task's unfinished archive when no pool slot holds its folder", async t => {
  const { h, store, path, task, id, service } = await checkoutActionFixture(t, "git");
  failedReport(t, store, task, path);
  h.registry.removeTask(id);
  db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
  const row = await rowAt(h, path);
  assert.equal(row.ownership.kind, "deleted-task", JSON.stringify(row));
  assert.equal(isIssueDeletable(row), true, JSON.stringify(row));
  const result = await clickDelete(service, row);
  assert.equal(result.outcome, "removed", JSON.stringify([result.outcome, result.reason, result.detail]));
  assert.equal(result.reason, "abandoned");
  assert.ok(!(await h.sweep.revalidateAttention()).issues.some(i => i.recovery?.caseId === row.recovery!.caseId));
});

// A cancelled or failed task is finished too: its checkout must not sit on the card for ever.
for (const [status, provider] of [["cancelled", "git"], ["failed", "mission"]] as const) {
  test("Delete removes a " + status + " task's checkout", async t => {
    const { h, task, path, run, id } = await checkoutActionFixture(t, provider);
    const stopped = { ...task, status, outcome: null };
    h.registry.upsertTask(stopped);
    db.prepare("UPDATE task_worktree_retention SET generation=? WHERE task_id=?").run(taskResourceGeneration(stopped), id);
    const row = await rowAt(h, path);
    assert.ok(row.ownership.kind === "task" && row.ownership.taskStatus === status);
    assert.equal(isIssueDeletable(row), true);
    assert.equal((await run("delete")).outcome, "removed");
    assert.equal(existsSync(path), false);
    assert.equal(getTask(id)?.worktreePath, null);
  });
}

// A quarantine says Mission Control will not reuse the slot. It must not stop the operator from
// removing it, whether or not the lease was released before the quarantine.
for (const [category, lease] of [["observation", "held"], ["observation", "released"],
  ["env-ownership", "held"], ["env-ownership", "released"]] as const) {
  test("Delete removes a slot quarantined as " + category + " with its lease " + lease, async t => {
    const { h, path, service, id } = await checkoutActionFixture(t, "mission");
    writeFileSync(join(path, ".gitignore"), ".env\n");
    writeFileSync(join(path, ".env"), "only=here");
    db.prepare("UPDATE worktree_slots SET state='quarantined', quarantine_category=?, quarantine_reason='held' WHERE path=?")
      .run(category, path);
    if (lease === "released") {
      db.prepare(`UPDATE worktree_slots SET last_released_lease_id=active_lease_id, last_released_owner_kind=active_owner_kind,
        last_released_owner_key=active_owner_key, active_lease_id=NULL, active_owner_kind=NULL, active_owner_key=NULL
        WHERE path=?`).run(path);
    }
    const row = await rowAt(h, path);
    // The env file is nowhere else, so the card has to know about it before the click.
    assert.equal(row.recovery?.checkout?.envFiles, 1, JSON.stringify(row));
    const result = await clickDelete(service, row);
    assert.equal(result.outcome, "removed", JSON.stringify(result));
    assert.equal(existsSync(path), false);
    assert.equal(h.manager.store.slotByPath(path), null);
    assert.equal(getTask(id)?.worktreePath, null);
  });
}

// An env file the main checkout also has, byte for byte, is not lost by a Delete.
test("an env file copied from the main checkout is not named as only in the worktree", async t => {
  const { h, path, clone } = await checkoutActionFixture(t, "mission");
  writeFileSync(join(path, ".gitignore"), ".env\n");
  writeFileSync(join(clone, ".env"), "shared=1");
  writeFileSync(join(path, ".env"), "shared=1");
  assert.equal((await rowAt(h, path)).recovery?.checkout?.envFiles, undefined);
  writeFileSync(join(path, ".env"), "shared=2");
  assert.equal((await rowAt(h, path)).recovery?.checkout?.envFiles, 1);
});

// Delete asks for no confirmation, so an ignored file with no other copy is warned about too. Build
// output, and files the main checkout also has, would only bury that warning.
test("ignored files that are not build output and have no other copy are named as only in the worktree", async t => {
  const { h, path, clone } = await checkoutActionFixture(t, "mission");
  const put = (root: string, file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const only = async () => (await rowAt(h, path)).recovery?.checkout?.ignoredOnlyHere;
  put(path, ".gitignore", "node_modules/\ndist/\n*.pyc\n.evidence/\n*.local\n");
  put(path, "node_modules/pkg/index.js", "installed");
  put(path, "tools/dist/out.js", "built");
  put(path, "cached.pyc", "compiled");
  put(clone, "shared.local", "same");
  put(path, "shared.local", "same");
  assert.equal(await only(), undefined);
  put(path, ".evidence/shot.png", "proof");
  put(path, "notes.local", "mine");
  assert.deepEqual(await only(), { path: ".evidence/", count: 2 });
  put(path, "shared.local", "edited");
  assert.deepEqual(await only(), { path: ".evidence/", count: 3 });
});

// An archive that can no longer finish must not pin its checkout, and must not stay queued to read
// a folder that is gone. The card says the archive was never saved before the click.
test("Delete removes a checkout an unfinished archive still reads, and discards the archive", async t => {
  const { h, task, store, path, run } = await checkoutActionFixture(t, "git");
  const { job } = submittedReport(t, store, task, path);
  assert.equal((await rowAt(h, path)).recovery?.checkout?.unarchived, true);
  const result = await run("delete");
  assert.equal(result.outcome, "removed", JSON.stringify(result));
  assert.equal(existsSync(path), false);
  assert.equal(store.get(job.operationKey)?.status, "deleted");
});

// A slot whose pool record no longer matches its repository has no other way off the disk.
test("Delete removes an unowned slot whose pool record no longer matches its repository", async t => {
  const { h, path, service } = await checkoutActionFixture(t, "mission");
  const { clone } = mkOriginAndClone("damaged-pool-");
  const stray = await h.manager.acquire({ repositoryPath: clone, baseSha: gitIn(clone, "rev-parse", "HEAD"), owner: { kind: "manual", key: "inbox-cleanup-damaged" } });
  assert.equal(stray.outcome, "acquired", JSON.stringify(stray));
  if (stray.outcome !== "acquired") return;
  const { slotId, path: folder } = stray.lease;
  db.prepare(`UPDATE worktree_slots SET state='quarantined', quarantine_category='state', active_lease_id=NULL,
    active_owner_kind=NULL, active_owner_key=NULL WHERE id=?`).run(slotId);
  db.prepare("UPDATE worktree_pools SET git_common_dir = git_common_dir || '-moved' WHERE id = (SELECT pool_id FROM worktree_slots WHERE id=?)")
    .run(slotId);
  const row = await rowAt(h, folder);
  assert.equal(isIssueDeletable(row), true, JSON.stringify(row));
  const result = await clickDelete(service, row);
  assert.equal(result.outcome, "removed", JSON.stringify(result));
  assert.equal(existsSync(folder), false);
  assert.equal(h.manager.store.slot(slotId), null);
  assert.ok(existsSync(path), "the other slot stays");
});

/** A finished task's slot, or one that nothing owns, whose pool row no longer exists. */
/** A quarantined pool slot no task owns, leased by hand. Returns its folder. */
async function unownedSlot(h: Harness): Promise<string> {
  const { clone } = mkOriginAndClone("unowned-slot-");
  const stray = await h.manager.acquire({ repositoryPath: clone, baseSha: gitIn(clone, "rev-parse", "HEAD"), owner: { kind: "manual", key: "inbox-cleanup-unowned" } });
  if (stray.outcome !== "acquired") throw new Error(JSON.stringify(stray));
  db.prepare(`UPDATE worktree_slots SET state='quarantined', quarantine_category='state', active_lease_id=NULL,
    active_owner_kind=NULL, active_owner_key=NULL WHERE id=?`).run(stray.lease.slotId);
  return stray.lease.path;
}

async function slotWithoutPoolRow(t: TestContext, owned: boolean) {
  const fixture = await checkoutActionFixture(t, "mission");
  const { h } = fixture;
  const folder = owned ? fixture.path : await unownedSlot(h);
  const slot = h.manager.store.slotByPath(folder)!;
  db.prepare("DELETE FROM worktree_pools WHERE id = ?").run(slot.poolId);
  return { ...fixture, folder, slot };
}

// The card still lists such a slot and counts it on Delete, so the slot's folder and the pool's
// marker have to stand in for the lost row.
for (const owned of [true, false]) {
  test("Delete removes " + (owned ? "a finished task's" : "an unowned") + " slot whose pool row is gone", async t => {
    const { h, folder, slot, service } = await slotWithoutPoolRow(t, owned);
    const repository = dirname(gitIn(folder, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    const row = await rowAt(h, folder);
    assert.equal(isIssueDeletable(row), true, JSON.stringify(row));
    const result = await clickDelete(service, row);
    assert.equal(result.outcome, "removed", JSON.stringify([result.outcome, result.reason, result.detail]));
    assert.equal(existsSync(folder), false);
    assert.equal(h.manager.store.slot(slot.id), null);
    assert.ok(!gitIn(repository, "worktree", "list", "--porcelain").includes(folder), "Git forgets the checkout too");
  });
}

// Without the row, the marker is what says the folder is this pool's. Nothing else may be removed.
test("Delete refuses a slot whose pool row is gone when its folder is another pool's", async t => {
  const { h, folder, slot, service } = await slotWithoutPoolRow(t, false);
  const marker = join(dirname(dirname(folder)), WORKTREE_POOL_MARKER);
  writeFileSync(marker, JSON.stringify({ schemaVersion: 1, poolId: "another-pool" }) + "\n");
  const result = await clickDelete(service, await rowAt(h, folder));
  assert.equal(result.outcome, "blocked", JSON.stringify(result));
  assert.match(result.detail ?? "", /marker/);
  assert.ok(existsSync(folder));
  assert.ok(h.manager.store.slot(slot.id));
});

// Losing the row loosens nothing else: a folder in use, or one that replaced the checkout, stays.
test("Delete still refuses a slot whose pool row is gone when its folder is in use or was replaced", async t => {
  // A task's slot: its lease recorded which checkout the folder held.
  const { h, folder, slot, service } = await slotWithoutPoolRow(t, true);
  const occupiedBy = (occupants: { pid: number; command: string }[]) => h.setOccupancy(async paths => new Map(paths.map(p => [p, {
    status: "known" as const, occupants: occupants.map(o => ({ ...o, ppid: 1, startRaw: "now", startMs: 1, cwd: p, knownOwner: null })),
  }])));
  occupiedBy([{ pid: 4242, command: "vim" }]);
  const busy = await clickDelete(service, await rowAt(h, folder));
  assert.equal(busy.outcome, "blocked", JSON.stringify(busy));
  assert.match(busy.detail ?? "", /vim/);
  occupiedBy([]);
  renameSync(folder, folder + "-moved-away");
  mkdirSync(folder);
  writeFileSync(join(folder, "someone-elses.txt"), "keep\n");
  const replaced = await clickDelete(service, await rowAt(h, folder));
  assert.equal(replaced.outcome, "blocked", JSON.stringify(replaced));
  assert.match(replaced.detail ?? "", /not the checkout/);
  assert.ok(existsSync(join(folder, "someone-elses.txt")));
  assert.ok(h.manager.store.slot(slot.id));
});

// A folder put where a checkout was is not that checkout, whoever leased the slot.
test("Delete refuses a folder that replaced the checkout of a slot no task leased", async t => {
  const { h, service } = await checkoutActionFixture(t, "mission");
  const folder = await unownedSlot(h);
  renameSync(folder, folder + "-moved-away");
  mkdirSync(folder);
  writeFileSync(join(folder, "someone-elses.txt"), "keep\n");
  const result = await clickDelete(service, await rowAt(h, folder));
  assert.equal(result.outcome, "blocked", JSON.stringify(result));
  assert.match(result.detail ?? "", /not the checkout/);
  assert.ok(existsSync(join(folder, "someone-elses.txt")));
});

// A slot leased before every lease recorded its checkout has nothing to compare. It stays deletable.
test("Delete removes a slot that has no record of its checkout", async t => {
  const { h, service } = await checkoutActionFixture(t, "mission");
  const folder = await unownedSlot(h);
  db.prepare("UPDATE worktree_slots SET terminal_registration = NULL WHERE path = ?").run(folder);
  const result = await clickDelete(service, await rowAt(h, folder));
  assert.equal(result.outcome, "removed", JSON.stringify([result.outcome, result.reason, result.detail]));
  assert.equal(existsSync(folder), false);
});

// A hibernated task's worktree is kept for Resume, so no Delete takes it: not when the task holds
// the folder at the click, and not when it starts to while Delete is still checking.
const hibernateOn = (h: Harness, repoRoot: string, path: string) => h.registry.upsertTask(makeTask({
  id: "hibernated-" + crypto.randomUUID(), title: "Paused work", repoRoot, worktreePath: path,
  status: "hibernated", completedAt: null }));

for (const provider of ["mission", "git"] as const) {
  test("Delete refuses a " + provider + " checkout a hibernated task holds", async t => {
    const { h, path, clone, id, file } = await checkoutActionFixture(t, provider);
    hibernateOn(h, clone, path);
    const result = await h.tasks.discardTaskCheckout(id, path, () => true);
    assert.equal(result.outcome, "blocked", JSON.stringify(result));
    assert.match(result.detail ?? "", /hibernated task "Paused work"/);
    assert.equal(existsSync(file), true);
  });
}

test("Delete refuses a slot a task hibernates in while Delete is still checking it", async t => {
  const { h, clone } = await checkoutActionFixture(t, "mission");
  const folder = await unownedSlot(h);
  const slot = h.manager.store.slotByPath(folder)!;
  h.setOccupancy(async paths => {
    hibernateOn(h, clone, folder);
    return new Map(paths.map(p => [p, { status: "known" as const, occupants: [] }]));
  });
  const result = await h.manager.discardSlot({ slotId: slot.id, expectedVersion: slot.version });
  assert.equal(result.outcome, "refused", JSON.stringify(result));
  assert.match(result.outcome === "refused" ? result.reason : "", /hibernated task "Paused work"/);
  assert.equal(existsSync(folder), true);
});

// In use is not finished. The row says why, so the operator can close what is using it and retry.
for (const provider of ["mission", "git"] as const) {
  test("Delete refuses a " + provider + " checkout a process is using, and names it", async t => {
    const { h, path, run, file, id } = await checkoutActionFixture(t, provider);
    h.setOccupancy(async paths => new Map(paths.map(p => [p, { status: "known" as const,
      occupants: [{ pid: 4242, ppid: 1, startRaw: "now", startMs: 1, command: "vim", cwd: p, knownOwner: null }] }])));
    const result = await run("delete");
    assert.equal(result.outcome, "blocked", JSON.stringify(result));
    assert.match(result.detail ?? "", /vim/);
    assert.ok(existsSync(file));
    assert.equal(getTask(id)?.worktreePath, path);
  });
}

// The row is where the operator learns why a Delete failed, so a step that throws keeps its message.
// Only a throw from the removal itself leaves open whether anything was removed.
for (const step of ["inspection", "revision check", "removal"] as const) {
  test("Delete keeps the reason when the " + step + " throws", async t => {
    const { h, path, service } = await checkoutActionFixture(t, "mission");
    const row = await rowAt(h, path);
    const review = await service.prepare({ action: "delete", requestId: crypto.randomUUID(),
      checkoutRevision: row.recovery!.checkout!.revision,
      targets: [{ id: row.id, generation: row.recovery!.generation }] }, "local");
    const fail = () => { throw new Error("EACCES: permission denied, unlink '/private/var/someone/report.html'"); };
    if (step === "inspection") t.mock.method(h.sweep, "revalidateAttention", async () => fail());
    else if (step === "revision check") t.mock.method(h.operations, "cleanupRevision", fail);
    else t.mock.method(h.manager, "discardSlot", async () => fail());
    const receipt = await service.execute({ requestId: review.requestId, action: "delete", token: review.token }, "local");
    const target = receipt.targets[0]!;
    assert.equal(target.outcome, step === "removal" ? "uncertain" : "failed", JSON.stringify(target));
    assert.match(target.detail ?? "", /^EACCES: permission denied, unlink/);
    assert.doesNotMatch(target.detail ?? "", /private|someone/);
    assert.ok(existsSync(path));
  });
}

test("a Delete preview that fails answers with its reason, without absolute paths", async t => {
  const { h, path } = await checkoutActionFixture(t, "git");
  const row = await rowAt(h, path);
  t.mock.method(h.sweep, "revalidateAttention", async () => { throw new Error("unable to open /private/var/someone/state.db"); });
  const response = await h.app.request("/api/worktrees/inbox-cleanup/preview", {
    method: "POST", headers: LOOPBACK_HEADERS, body: JSON.stringify({ requestId: crypto.randomUUID(), action: "delete",
      checkoutRevision: row.recovery!.checkout!.revision, targets: [{ id: row.id, generation: row.recovery!.generation }] }),
  });
  assert.equal(response.status, 503);
  const body = await response.json() as { error: string };
  assert.match(body.error, /^unable to open/);
  assert.doesNotMatch(body.error, /private|someone/);
});

// A purge that fails after it started may have removed some files, so it cannot read as untouched.
for (const started of [true, false]) {
  test("a held copy whose purge fails " + (started ? "midway is uncertain" : "before it starts is not deleted"), async () => {
    const content = realpathSync(tempDir("held-purge-"));
    const result = await discardCase({ path: content, ownership: { kind: "unowned" },
      recovery: { sourceId: WORKTREE_CLEANUP_ISSUE_PREFIX["holding-entry"] + ":100-deadbeef", physical: null } } as unknown as RecoveryIssue,
    "request", () => true, {
      manager: null as never, leftovers: null,
      occupancy: async paths => new Map(paths.map(p => [p, { status: "known" as const, occupants: [] }])),
      holding: { forcePurge: async (_id, guard) => {
        if (!started) throw new Error("the holding manifest could not be read");
        await guard!(content, async () => { throw new Error("the stuck holding entry's files could not be removed"); });
        return null as never;
      } },
    });
    assert.equal(result.outcome, started ? "uncertain" : "blocked", JSON.stringify(result));
    assert.match(result.detail ?? "", started ? /files could not be removed/ : /manifest could not be read/);
  });
}

// Settling archives takes time, so the first look at who is using a folder can be stale by the time
// it is removed. Delete looks again just before it removes anything.
for (const linked of [true, false]) {
  test("Delete refuses a one-off " + (linked ? "checkout" : "folder Git no longer registers") + " a process enters after the first look", async t => {
    const { h, path, run, file, id } = await checkoutActionFixture(t, "git");
    if (!linked) rmSync(join(path, ".git"));
    let looks = 0;
    h.setOccupancy(async paths => new Map(paths.map(p => [p, { status: "known" as const,
      occupants: ++looks === 1 ? [] : [{ pid: 4242, ppid: 1, startRaw: "now", startMs: 1, command: "vim", cwd: p, knownOwner: null }] }])));
    const result = await run("delete");
    assert.equal(result.outcome, "blocked", JSON.stringify(result));
    assert.match(result.detail ?? "", /vim/);
    assert.ok(looks > 1);
    assert.ok(existsSync(file));
    assert.equal(getTask(id)?.worktreePath, path);
  });
}

// A locked record outlives its folder. Reporting success would leave Git still holding the
// checkout with nothing on the card to remove it from.
test("Delete keeps a missing checkout whose Git record is locked, and says why", async t => {
  const { h, path, service, id, clone } = await checkoutActionFixture(t, "git");
  gitIn(clone, "worktree", "lock", path);
  t.after(() => gitIn(clone, "worktree", "unlock", path));
  rmSync(path, { recursive: true, force: true });
  const result = await clickDelete(service, await rowAt(h, path));
  assert.equal(result.outcome, "blocked", JSON.stringify(result));
  assert.match(result.detail ?? "", /locked/);
  assert.equal(getTask(id)?.worktreePath, path);
  assert.ok(gitIn(clone, "worktree", "list", "--porcelain").includes(path));
});

test("Delete clears a missing checkout only once Git has forgotten it", async t => {
  const { h, path, service, id, clone } = await checkoutActionFixture(t, "git");
  rmSync(path, { recursive: true, force: true });
  const result = await clickDelete(service, await rowAt(h, path));
  assert.ok(result.outcome === "removed" || result.outcome === "absent", JSON.stringify([result.outcome, result.reason, result.detail]));
  assert.equal(getTask(id)?.worktreePath, null);
  assert.ok(!gitIn(clone, "worktree", "list", "--porcelain").includes(path));
});

// Git's removal takes whatever is at the path. A checkout put back while Delete waits on Git's
// worktree list was never checked, so it has to survive.
for (const provider of ["git", "mission"] as const) {
  test("Delete leaves a " + provider + " checkout put back while Git was listing worktrees", async t => {
    const { h, path, service, clone } = await checkoutActionFixture(t, provider);
    rmSync(path, { recursive: true, force: true });
    const row = await rowAt(h, path);
    const review = await service.prepare({ action: "delete", requestId: crypto.randomUUID(),
      checkoutRevision: row.recovery!.checkout!.revision,
      targets: [{ id: row.id, generation: row.recovery!.generation }] }, "local");
    const list = NativeWorktreeGit.prototype.list;
    let looks = 0;
    // The first list looks for a lock. The second is the one the removal follows.
    t.mock.method(NativeWorktreeGit.prototype, "list", async function (this: NativeWorktreeGit, identity: Parameters<typeof list>[0]) {
      const listed = await list.call(this, identity);
      if (++looks === 2) {
        mkdirSync(path);
        writeFileSync(join(path, "restored.txt"), "put back");
      }
      return listed;
    });
    const receipt = await service.execute({ requestId: review.requestId, action: "delete", token: review.token }, "local");
    assert.ok(looks >= 2, "the folder was put back");
    assert.notEqual(receipt.targets[0]?.outcome, "removed", JSON.stringify(receipt.targets[0]));
    assert.match(receipt.targets[0]?.detail ?? "", /appeared here/);
    assert.equal(existsSync(join(path, "restored.txt")), true);
    assert.ok(gitIn(clone, "worktree", "list", "--porcelain").includes(path));
  });
}

// A checkout swapped for another registered one while Delete waits on Git has a Git link of its
// own, so only the folder itself shows that it is not the one the operator clicked on.
for (const [name, provider, recorded] of [["mission", "mission", true], ["git", "git", true],
  ["legacy-lease", "mission", false]] as const) {
  test("Delete leaves another checkout swapped in for a " + name + " one while Git was listing worktrees", async t => {
    const { h, path, service, clone } = await checkoutActionFixture(t, provider);
    // A slot leased before every lease recorded its checkout has nothing to compare against.
    if (!recorded) db.prepare("UPDATE worktree_slots SET terminal_registration = NULL WHERE path = ?").run(path);
    const row = await rowAt(h, path);
    const review = await service.prepare({ action: "delete", requestId: crypto.randomUUID(),
      checkoutRevision: row.recovery!.checkout!.revision,
      targets: [{ id: row.id, generation: row.recovery!.generation }] }, "local");
    const list = NativeWorktreeGit.prototype.list;
    let looks = 0;
    t.mock.method(NativeWorktreeGit.prototype, "list", async function (this: NativeWorktreeGit, identity: Parameters<typeof list>[0]) {
      if (++looks === 1) {
        gitIn(clone, "worktree", "remove", "--force", path);
        gitIn(clone, "worktree", "add", "--detach", path);
        writeFileSync(join(path, "someone-elses.txt"), "not the one clicked");
      }
      return list.call(this, identity);
    });
    const receipt = await service.execute({ requestId: review.requestId, action: "delete", token: review.token }, "local");
    assert.ok(looks >= 1, "the checkout was swapped");
    assert.equal(receipt.targets[0]?.outcome, "blocked", JSON.stringify(receipt.targets[0]));
    assert.match(receipt.targets[0]?.detail ?? "", /replaced|not the checkout the slot was leased with/);
    assert.equal(existsSync(join(path, "someone-elses.txt")), true);
  });
}

// A finished task can still name a slot the pool has since leased to someone else and taken back.
// Delete clears the task's stale record and leaves the pool's folder alone.
test("Delete only forgets a task's stale record of a slot the pool has reused since", async t => {
  const { h, path, id, service } = await checkoutActionFixture(t, "mission");
  db.prepare(`UPDATE worktree_slots SET state='available', active_lease_id=NULL, active_owner_kind=NULL,
    active_owner_key=NULL, last_released_lease_id=?, last_released_owner_kind='task',
    last_released_owner_key='later-task:0' WHERE path=?`).run(crypto.randomUUID(), path);
  writeFileSync(join(path, "pool-file.txt"), "not the task's");
  const result = await clickDelete(service, await rowAt(h, path));
  assert.equal(result.outcome, "removed", JSON.stringify([result.outcome, result.reason, result.detail]));
  assert.equal(result.reason, "abandoned");
  assert.equal(getTask(id)?.worktreePath, null);
  assert.equal(h.manager.store.slotByPath(path)?.state, "available");
  assert.equal(existsSync(join(path, "pool-file.txt")), true);
});

// The line is the only warning before a Delete, so a local file counts only when deleting the
// checkout would lose it: not a deletion, and not a copy the main checkout holds byte for byte.
test("the cost line counts only the local files the main checkout does not hold", async t => {
  const { h, path, file, clone } = await checkoutActionFixture(t, "git");
  const tracked = gitIn(path, "ls-files").split("\n")[0]!;
  const cost = async () => cleanupCost(await rowAt(h, path)).text;
  assert.equal(await cost(), "1 local file is only here");
  writeFileSync(join(clone, "report.html"), readFileSync(file));
  assert.equal(await cost(), "Nothing is only here");
  writeFileSync(join(clone, "report.html"), "x".repeat(36 * 1024));
  assert.equal(await cost(), "1 local file is only here", "the same size, other bytes");
  rmSync(file);
  writeFileSync(join(path, tracked), "edited\n");
  writeFileSync(join(clone, tracked), "edited\n");
  assert.equal(await cost(), "Nothing is only here");
  chmodSync(join(path, tracked), 0o755);
  assert.equal(await cost(), "1 local file is only here", "only this checkout made it executable");
  chmodSync(join(clone, tracked), 0o755);
  assert.equal(await cost(), "Nothing is only here");
  // The staged version differs from the file, and only this checkout holds it.
  gitIn(path, "add", tracked);
  writeFileSync(join(path, tracked), "edited again\n");
  writeFileSync(join(clone, tracked), "edited again\n");
  assert.equal(await cost(), "1 local file is only here");
  gitIn(path, "rm", "-q", "-f", tracked);
  assert.equal(await cost(), "Nothing is only here", "a deletion holds nothing to lose");
});

// Delete keeps a branch, so a commit a branch holds is not only in the checkout, even with HEAD detached.
for (const held of [true, false]) {
  test("a detached commit " + (held ? "a branch holds stays on its branch" : "on no branch is only here"), async t => {
    const { h, path, file } = await checkoutActionFixture(t, "git");
    rmSync(file);
    gitIn(path, "commit", "--allow-empty", "-m", "local only");
    gitIn(path, ...(held ? ["switch", "--detach"] : ["switch", "--detach", "HEAD~0"]));
    if (!held) gitIn(path, "commit", "--allow-empty", "-m", "on no branch");
    const row = await rowAt(h, path);
    assert.equal(row.recovery!.checkout!.commitsOnBranch ?? false, held, JSON.stringify(row.recovery!.checkout));
  });
}

// The task can start again between the click and the removal.
test("Delete refuses a task that is running again by the time it runs", async t => {
  const { h, task, path, file, service } = await checkoutActionFixture(t, "git");
  const row = await rowAt(h, path);
  const review = await service.prepare({ action: "delete", requestId: crypto.randomUUID(),
    checkoutRevision: row.recovery!.checkout!.revision,
    targets: [{ id: row.id, generation: row.recovery!.generation }] }, "local");
  h.registry.upsertTask({ ...task, status: "running", completedAt: null });
  const receipt = await service.execute({ requestId: review.requestId, action: "delete", token: review.token }, "local");
  assert.notEqual(receipt.targets[0]?.outcome, "removed", JSON.stringify(receipt.targets[0]));
  assert.ok(existsSync(file));
});

// Ignoring the renumbered device number must not stop the lease from catching another checkout at
// the same path: here a new folder, listed afresh, stands where the slot was leased.
test("Delete refuses a folder that replaced the checkout a slot was leased with", async t => {
  const { h, path, service } = await checkoutActionFixture(t, "mission");
  renameSync(path, path + "-original");
  t.after(() => rmSync(path + "-original", { recursive: true, force: true }));
  mkdirSync(path);
  writeFileSync(join(path, "unrelated.txt"), "someone else's");
  const result = await clickDelete(service, await rowAt(h, path));
  assert.equal(result.outcome, "blocked", JSON.stringify(result));
  assert.match(result.detail ?? "", /not the checkout the slot was leased with/);
  assert.ok(existsSync(join(path, "unrelated.txt")));
  assert.ok(h.manager.store.slotByPath(path));
});

// Delete checks the folder, then waits on the process scan. A folder swapped in during that wait
// was never checked, and with no Git pointer only the folder itself can tell them apart.
for (const [name, provider, recorded] of [["mission", "mission", true], ["git", "git", true],
  ["legacy-lease", "mission", false]] as const) {
  test("Delete refuses a " + name + " folder with no Git pointer that is swapped during the last process scan", async t => {
    const { h, path, service } = await checkoutActionFixture(t, provider);
    // A slot leased before every lease recorded its checkout has nothing to compare against.
    if (!recorded) db.prepare("UPDATE worktree_slots SET terminal_registration = NULL WHERE path = ?").run(path);
    rmSync(join(path, ".git"));
    const row = await rowAt(h, path);
    const review = await service.prepare({ action: "delete", requestId: crypto.randomUUID(),
      checkoutRevision: row.recovery!.checkout!.revision,
      targets: [{ id: row.id, generation: row.recovery!.generation }] }, "local");
    t.after(() => rmSync(path + "-original", { recursive: true, force: true }));
    let looks = 0;
    const swapOnSecondLook = () => {
      if (++looks !== 2) return;
      renameSync(path, path + "-original");
      mkdirSync(path);
      writeFileSync(join(path, "unrelated.txt"), "someone else's");
    };
    if (provider === "mission") {
      // A pool slot scans through its manager.
      const manager = h.manager as unknown as { occupancyBlocker(path: string): Promise<string | null> };
      const scan = manager.occupancyBlocker.bind(manager);
      t.mock.method(manager, "occupancyBlocker", async (folder: string) => {
        const found = await scan(folder);
        swapOnSecondLook();
        return found;
      });
    } else {
      h.setOccupancy(async paths => {
        swapOnSecondLook();
        return new Map(paths.map(p => [p, { status: "known" as const, occupants: [] }]));
      });
    }
    const receipt = await service.execute({ requestId: review.requestId, action: "delete", token: review.token }, "local");
    assert.ok(looks >= 2, "the swap happened");
    assert.equal(receipt.targets[0]?.outcome, "blocked", JSON.stringify(receipt.targets[0]));
    assert.match(receipt.targets[0]?.detail ?? "", /not the checkout|was replaced/);
    assert.ok(existsSync(join(path, "unrelated.txt")));
  });
}

test("a folder swapped after the card listed it is not deleted", async t => {
  const { h, path, service } = await checkoutActionFixture(t, "git");
  const row = await rowAt(h, path);
  const review = await service.prepare({ action: "delete", requestId: crypto.randomUUID(),
    checkoutRevision: row.recovery!.checkout!.revision,
    targets: [{ id: row.id, generation: row.recovery!.generation }] }, "local");
  renameSync(path, path + "-original");
  t.after(() => rmSync(path + "-original", { recursive: true, force: true }));
  mkdirSync(path);
  writeFileSync(join(path, "unrelated.txt"), "someone else's");
  const receipt = await service.execute({ requestId: review.requestId, action: "delete", token: review.token }, "local");
  assert.notEqual(receipt.targets[0]?.outcome, "removed", JSON.stringify(receipt.targets[0]));
  assert.ok(existsSync(join(path, "unrelated.txt")));
});

// A renumbered disk changes the device of a folder and of the directory holding it together. A
// folder whose device differs from its parent's is a mounted disk, whatever number was recorded.
test("a recorded device number is forgiven only for an entry on its parent's disk", () => {
  const dir = realpathSync(tempDir("recorded-device-"));
  const path = join(dir, "checkout");
  mkdirSync(path);
  const stat = statSync(path, { bigint: true });
  const current = String(stat.dev);
  const earlier = String(stat.dev + 5n);
  assert.equal(matchesRecordedDevice(earlier, path, current), true);
  assert.equal(matchesRecordedDevice(current, path, current), true);
  assert.equal(matchesRecordedDevice(earlier, path, String(stat.dev + 9n)), false, "on another disk than its parent");

  const recorded = JSON.stringify(["admin", [[earlier, String(stat.ino), String(stat.birthtimeNs), null]]]);
  assert.equal(sameCheckoutDirectory(path, recorded), true);
  renameSync(path, path + "-original");
  mkdirSync(path);
  assert.equal(sameCheckoutDirectory(path, recorded), false, "another directory at the same path");

  // Grants and hibernation records keep the device beside the inode, and follow the same rule.
  const real = statSync(path, { bigint: true });
  const grant = (device: bigint, inode: bigint) => ({ path, identity: JSON.stringify([path, String(device), String(inode)]) });
  assert.equal(directoryStillGranted(grant(real.dev + 5n, real.ino)), true);
  assert.equal(directoryStillGranted(grant(real.dev, real.ino + 1n)), false);
  const saved = (device: bigint, inode: bigint) => ({ path, dev: String(device), ino: String(inode) });
  assert.equal(checkoutMismatch(saved(real.dev + 5n, real.ino)), null);
  assert.match(checkoutMismatch(saved(real.dev, real.ino + 1n)) ?? "", /not the one it was hibernated in/);
});

// A live session can report a merge that nothing recorded yet. The grouped card lists a row as
// Shipped from the state it is given, so it gives none, and keeps the link.
test("the grouped card does not take a merge from the live session alone", () => {
  const url = "https://github.com/example/repo/pull/" + (7000 + ++seq);
  const task = makeTask({ repoRoot: "/work/repo", worktreePath: null, sessionId: "live-session" });
  const reports = (prState: "open" | "merged") => () => ({ prUrl: url, prNumber: 7, prState });
  assert.deepEqual(cardTaskPullRequest(task, 0, reports("merged"), true), { prUrl: url, prNumber: 7, prState: null });
  assert.deepEqual(cardTaskPullRequest(task, 0, reports("open"), true), { prUrl: url, prNumber: 7, prState: "open" });
  // Without the grouped card nothing is listed as shipped, so the session's answer stands.
  assert.equal(cardTaskPullRequest(task, 0, reports("merged"), false)?.prState, "merged");
  assert.equal(cardTaskPullRequest(task, 1, reports("merged"), true), null, "the session speaks for the primary repository");
});

// A finished task has no session left to ask, so its row's pull request comes from the records
// that outlive the session: merged only when one of them says so.
test("a finished task's row reads its pull request from the durable merge records", async t => {
  const { h, path, id, task } = await checkoutActionFixture(t, "git");
  const url = "https://github.com/example/repo/pull/" + (7000 + ++seq);
  const sibling = "https://github.com/example/other/pull/" + (7000 + ++seq);
  t.after(() => {
    db.prepare("DELETE FROM task_outcomes WHERE task_id=?").run(id);
    db.prepare("DELETE FROM inspector_prs WHERE url=?").run(url);
  });
  assert.equal(recordedTaskPullRequest(task, 0), null);
  insertTaskOutcome({ id: "outcome-" + id, taskId: id, completedAt: 1, episodeId: null, sessionId: null,
    repoRoot: task.repoRoot, taskTitle: "A task", taskKind: "ship", origin: null, outcome: null, reason: "retro-pending",
    retroReasons: [], reviewId: null, retroTaskId: null, workPrUrl: url, workMergedAt: null, workMergeSha: null, recordedAt: 1 });
  assert.equal(recordedTaskPullRequest(task, 0)?.prState, "open");
  db.prepare("UPDATE task_outcomes SET work_merged_at = 2 WHERE task_id=?").run(id);
  assert.deepEqual(recordedTaskPullRequest(task, 0), { prUrl: url, prNumber: Number(url.split("/").at(-1)), prState: "merged" });
  const row = await rowAt(h, path);
  assert.ok(row.ownership.kind === "task" && row.ownership.prState === "merged", JSON.stringify(row.ownership));

  // An attached repository reads its own pull request, and a closed one reads closed.
  const attached = { ...task, extraRepos: [{ repoRoot: task.repoRoot, provider: "git" as const, branch: "other",
    worktreePath: null, worktreeLeaseId: null, baseSha: null, prUrl: sibling, prState: "open" as const, mergedAt: null }] };
  assert.equal(recordedTaskPullRequest(attached, 1)?.prState, "open");
  db.prepare("UPDATE task_outcomes SET work_merged_at = NULL WHERE task_id=?").run(id);
  db.prepare(`INSERT INTO inspector_prs (key, url, owner, repo, number, source, state, adopted_at, updated_at)
    VALUES (?, ?, 'example', 'repo', 1, 'hook', 'closed', 1, 1)`).run("example/repo#" + id, url);
  assert.equal(recordedTaskPullRequest(task, 0)?.prState, "closed");

  // Somebody else merged it: Inspector records no merge time, only what it last saw. The records
  // may also spell the repository's owner with other capitals than the task's record does.
  db.prepare("UPDATE inspector_prs SET observed_state='MERGED', url=? WHERE url=?")
    .run(url.replace("/example/", "/Example/"), url);
  t.after(() => db.prepare("DELETE FROM inspector_prs WHERE key=?").run("example/repo#" + id));
  assert.equal(recordedTaskPullRequest(task, 0)?.prState, "merged");
  // A pull request whose number only starts with the same digits is another pull request.
  assert.equal(recordedPullRequestEnd(url.slice(0, -1)), null);
});

// A folder with no task can fail part way too, on a permission error below it. Files may already be
// gone by then, so the row must not claim nothing was deleted. Git also drops its registration with
// a failed removal, while the card keeps listing the row as it was, so Try again has to finish it
// whether or not the .git file went with the other files.
test("a Delete of a folder with no task that fails part way is uncertain, and a retry finishes it", async t => {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  h.registry.sessionsObserved = () => true;
  const { clone } = mkOriginAndClone("leftover-partial-");
  h.registry.upsertTask(makeTask({ repoRoot: clone, worktreePath: null }));
  const plain = join(h.taskRoot, "half-loose");
  mkdirSync(plain);
  const linked = mkLinkedWorktree(clone, "half-linked", join(h.taskRoot, "half-linked"));
  const unlinked = mkLinkedWorktree(clone, "half-unlinked", join(h.taskRoot, "half-unlinked"));
  const orphan = join(h.taskRoot, "half-orphan");
  mkdirSync(orphan);
  writeFileSync(join(orphan, ".git"), "gitdir: /nonexistent-old-clone/.git/worktrees/half-orphan\n");
  const paths = [plain, linked, unlinked, orphan];
  const stuck = paths.map(path => join(path, "stuck"));
  for (const folder of stuck) {
    mkdirSync(folder);
    writeFileSync(join(folder, "kept.txt"), "kept");
    chmodSync(folder, 0o500);
  }
  t.after(() => { for (const folder of stuck) if (existsSync(folder)) chmodSync(folder, 0o700); });
  writeFileSync(join(plain, "draft.txt"), "draft");
  for (const path of paths) utimesSync(path, HOUR_AGO, HOUR_AGO);
  h.setIssues([
    makeIssue({ id: leftoverCleanupIssueId("task/half-loose"), targetKind: "leftover", path: plain }),
    makeIssue({ id: registeredCleanupIssueId("task/half-linked"), targetKind: "registered-leftover", path: linked }),
    makeIssue({ id: registeredCleanupIssueId("task/half-unlinked"), targetKind: "registered-leftover", path: unlinked }),
    makeIssue({ id: unknownRepoCleanupIssueId("task/half-orphan"), targetKind: "unknown-repository", path: orphan }),
  ]);
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true);

  for (const path of paths) {
    const failed = await clickDelete(service, await rowAt(h, path));
    assert.equal(failed.outcome, "uncertain", JSON.stringify([path, failed.outcome, failed.detail]));
    assert.match(failed.detail ?? "", /Permission denied|EACCES/);
    assert.equal(existsSync(join(path, "stuck", "kept.txt")), true);
  }
  assert.equal(existsSync(join(plain, "draft.txt")), false, "removal had started");
  assert.equal(existsSync(join(orphan, ".git")), false, "the file naming its missing repository went too");
  assert.equal(gitIn(clone, "worktree", "list", "--porcelain").includes("half-"), false, "Git dropped both");

  // Which files Git removed before it stopped varies, so both outcomes are set here.
  writeFileSync(join(linked, ".git"), `gitdir: ${join(clone, ".git", "worktrees", "half-linked")}\n`);
  rmSync(join(unlinked, ".git"), { force: true });
  for (const folder of stuck) chmodSync(folder, 0o700);
  for (const path of paths) utimesSync(path, HOUR_AGO, HOUR_AGO);
  for (const path of paths) {
    const row = await rowAt(h, path);
    assert.ok(row, "no row for " + path);
    const retried = await clickDelete(service, row);
    assert.equal(retried.outcome, "removed", JSON.stringify([path, retried.outcome, retried.detail]));
    assert.equal(existsSync(path), false);
  }
});

// Delete records itself as running before it removes anything. A folder with no task goes to the
// leftover owner, which must not read that record as an earlier removal that never finished.
test("Delete removes a folder with no task, of every kind, also after an earlier uncertain delete", async t => {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const h = createHarness(t);
  h.registry.sessionsObserved = () => true;
  const plain = join(h.taskRoot, "loose-folder");
  mkdirSync(plain);
  writeFileSync(join(plain, "draft.txt"), "draft");
  const orphan = join(h.taskRoot, "orphan-folder");
  mkdirSync(orphan);
  writeFileSync(join(orphan, ".git"), "gitdir: /nonexistent-old-clone/.git/worktrees/orphan-folder\n");
  const { clone } = mkOriginAndClone("leftover-delete-");
  // A task names the clone, so its worktrees are known leftovers.
  h.registry.upsertTask(makeTask({ repoRoot: clone, worktreePath: null }));
  const registered = mkLinkedWorktree(clone, "left-behind", join(h.taskRoot, "left-behind"));
  for (const path of [plain, orphan, registered]) utimesSync(path, HOUR_AGO, HOUR_AGO);
  h.setIssues([
    makeIssue({ id: leftoverCleanupIssueId("task/loose-folder"), targetKind: "leftover", path: plain }),
    makeIssue({ id: unknownRepoCleanupIssueId("task/orphan-folder"), targetKind: "unknown-repository", path: orphan }),
    makeIssue({ id: registeredCleanupIssueId("task/left-behind"), targetKind: "registered-leftover", path: registered }),
  ]);
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true);

  // An uncertain delete that has finished says what happened then. It is not a lock on the folder.
  const earlier = crypto.randomUUID();
  const before = await rowAt(h, plain);
  db.prepare(`INSERT INTO worktree_cleanup_requests (request_id, operator, action, selection_digest, consent_digest,
    started_at, finished_at, unresolved) VALUES (?, 'local', 'delete', 'fixture', 'fixture', 1, 2, 1)`).run(earlier);
  db.prepare("INSERT INTO worktree_cleanup_targets VALUES (?, 0, ?, ?)").run(earlier, before.id, JSON.stringify({
    id: before.id, generation: before.recovery!.generation, caseId: before.recovery!.caseId, path: plain,
    repository: null, kind: before.targetKind, presence: "unknown", outcome: "uncertain", reason: "uncertain",
    freedBytes: null, updatedAt: 2,
  }));
  t.after(() => {
    db.prepare("DELETE FROM worktree_cleanup_targets WHERE request_id=?").run(earlier);
    db.prepare("DELETE FROM worktree_cleanup_requests WHERE request_id=?").run(earlier);
  });

  for (const path of [plain, orphan, registered]) {
    const row = await rowAt(h, path);
    assert.equal(isIssueDeletable(row), true, path);
    const result = await clickDelete(service, row);
    assert.equal(result.outcome, "removed", JSON.stringify([row.targetKind, result.outcome, result.detail]));
    assert.equal(existsSync(path), false);
  }
  assert.ok(gitIn(clone, "rev-parse", "left-behind"));
});

const LEFTOVER_REMOVERS = {
  leftover: "removeDirectLeftover",
  "registered-leftover": "removeRegisteredLeftover",
  "unknown-repository": "removeUnknownRepositoryLeftover",
} as const;
type LeftoverKind = keyof typeof LEFTOVER_REMOVERS;

/** A leftover folder the card lists, holding one local file, and the card's Delete over it. */
async function leftoverFixture(t: TestContext, kind: LeftoverKind,
  beforeListing: (path: string, clone: string) => void = () => {},
  runRegistered?: ConstructorParameters<typeof WorktreeSweep>[0]["runRegistered"]) {
  overrideFeatureFlag(t, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, true);
  const mounts: string[] = [];
  const h = createHarness(t, { mountPoints: async () => mounts, runRegistered });
  h.registry.sessionsObserved = () => true;
  const { clone } = mkOriginAndClone("card-leftover-");
  const path = join(h.taskRoot, "kept-" + kind);
  if (kind === "registered-leftover") {
    mkLinkedWorktree(clone, "leftover-" + crypto.randomUUID(), path);
    // A task in the repository keeps it known when the folder's own Git link is gone.
    h.registry.upsertTask(makeTask({ id: "inbox-cleanup-" + crypto.randomUUID(), repoRoot: clone, worktreePath: null }));
  } else {
    mkdirSync(path);
    if (kind === "unknown-repository") writeFileSync(join(path, ".git"), "gitdir: /nonexistent-old-clone/.git/worktrees/gone\n");
  }
  const file = join(path, "notes.txt");
  writeFileSync(file, "uncommitted local work\n");
  mkdirSync(join(path, "data"));
  beforeListing(path, clone);
  utimesSync(path, HOUR_AGO, HOUR_AGO);
  const service = new OrdinaryCleanup(h.sweep, h.operations, () => true);
  const issueId = { leftover: leftoverCleanupIssueId, "registered-leftover": registeredCleanupIssueId,
    "unknown-repository": unknownRepoCleanupIssueId }[kind]("task/kept-" + kind);
  h.setIssues([makeIssue({ id: issueId, targetKind: kind, path, risks: [],
    ...(kind === "registered-leftover" && { repoRoot: clone }) })]);
  // The first inspection fills in what the listed row lacks, which changes its revision.
  await rowAt(h, path);
  const row = await rowAt(h, path);
  assert.equal(row?.targetKind, kind, JSON.stringify(row));
  return { h, clone, path, file, mounts, service, row };
}

// A Git lock says "keep this checkout". Only the explicit unlock-and-remove actions may release
// one, so the card's one-click Delete leaves the folder and the lock, whether or not `.git` works.
for (const link of ["intact", "missing"] as const) {
  test("Delete keeps a locked registered leftover whose Git link is " + link, async t => {
    const { clone, path, file, service, row } = await leftoverFixture(t, "registered-leftover", (folder, repo) => {
      gitIn(repo, "worktree", "lock", folder);
      if (link === "missing") rmSync(join(folder, ".git"));
    });
    t.after(() => gitIn(clone, "worktree", "unlock", path));
    const result = await clickDelete(service, row);
    assert.equal(result.outcome, "blocked", JSON.stringify([result.outcome, result.reason, result.detail]));
    assert.match(result.detail ?? "", /Git has this checkout locked/);
    assert.equal(existsSync(file), true);
    assert.match(gitIn(clone, "worktree", "list", "--porcelain"), /\nlocked/);
  });
}

// A broken `.git` file is not a lock: such a leftover must stay deletable from the card.
test("Delete removes an unlocked registered leftover whose Git link is missing", async t => {
  const { path, service, row } = await leftoverFixture(t, "registered-leftover", folder => rmSync(join(folder, ".git")));
  const result = await clickDelete(service, row);
  assert.equal(result.outcome, "removed", JSON.stringify([result.outcome, result.reason, result.detail]));
  assert.equal(existsSync(path), false);
});

for (const kind of Object.keys(LEFTOVER_REMOVERS) as LeftoverKind[]) {
  // Removing a folder crosses mount points, which would delete another volume's files.
  test("Delete keeps a " + kind + " folder with a volume mounted inside it", async t => {
    const { path, file, mounts, service, row } = await leftoverFixture(t, kind);
    mounts.push(join(path, "data"));
    const result = await clickDelete(service, row);
    assert.equal(result.outcome, "blocked", JSON.stringify([result.outcome, result.reason, result.detail]));
    assert.match(result.detail ?? "", /volume is mounted/);
    assert.equal(existsSync(file), true);
  });

  // A process can start while the card is still checking mounts and locks. The folder is then in
  // use, and stays.
  test("Delete keeps a " + kind + " folder a process entered during the card's checks", async t => {
    const { h, file, service, row } = await leftoverFixture(t, kind);
    let armed = false, entered = false;
    const remover = LEFTOVER_REMOVERS[kind];
    const remove = h.leftovers[remover].bind(h.leftovers);
    t.mock.method(h.leftovers, remover, (...[root, name, card]: Parameters<WorktreeLeftovers["removeDirectLeftover"]>) => {
      armed = true;
      return remove(root, name, card);
    });
    const mounted = h.manager.rebuildsBlockedByMounts.bind(h.manager);
    t.mock.method(h.manager, "rebuildsBlockedByMounts", async (...args: Parameters<typeof mounted>) => {
      const blocked = await mounted(...args);
      entered ||= armed;
      return blocked;
    });
    h.setOccupancy(async paths => new Map(paths.map(p => [p, { status: "known" as const,
      occupants: entered ? [{ pid: 4242, ppid: 1, startRaw: "now", startMs: 0, command: "vim", cwd: p, knownOwner: null }] : [] }])));
    const result = await clickDelete(service, row);
    assert.equal(entered, true);
    assert.equal(result.outcome, "blocked", JSON.stringify([result.outcome, result.reason, result.detail]));
    assert.match(result.detail ?? "", /4242/);
    assert.equal(existsSync(file), true);
  });

  // The remover takes time to look for processes. A folder put at the path meanwhile, even one that
  // looks the same, is not the folder the row listed.
  test("Delete keeps a folder swapped in while it was checking a " + kind, async t => {
    const { h, path, service, row } = await leftoverFixture(t, kind);
    let armed = false;
    const remover = LEFTOVER_REMOVERS[kind];
    const remove = h.leftovers[remover].bind(h.leftovers);
    t.mock.method(h.leftovers, remover, (...[root, name, card]: Parameters<WorktreeLeftovers["removeDirectLeftover"]>) => {
      armed = true;
      return remove(root, name, card);
    });
    h.setOccupancy(async paths => {
      if (armed) {
        armed = false;
        renameSync(path, path + "-moved");
        cpSync(path + "-moved", path, { recursive: true });
        writeFileSync(join(path, "theirs.txt"), "somebody else's work\n");
      }
      return new Map(paths.map(p => [p, { status: "known" as const, occupants: [] }]));
    });
    const result = await clickDelete(service, row);
    assert.equal(result.outcome, "blocked", JSON.stringify([result.outcome, result.reason, result.detail]));
    assert.match(result.detail ?? "", /replaced/);
    assert.equal(existsSync(join(path, "theirs.txt")), true);
  });
}

// A removal can fail part way and take `.git` with it. If the second try is then refused, files are
// still gone, so the row keeps saying so, with the reason the removal failed.
for (const second of ["refused", "also part way"] as const) {
  test("a leftover Delete whose second try is " + second + " still reads as partly deleted", async () => {
    const content = realpathSync(tempDir("partial-leftover-"));
    const result = await discardCase({ path: content, ownership: { kind: "unowned" },
      recovery: { sourceId: registeredCleanupIssueId("task/partial"), physical: null } } as unknown as RecoveryIssue,
    "request", () => true, {
      manager: null as never, holding: null as never,
      occupancy: async paths => new Map(paths.map(p => [p, { status: "known" as const, occupants: [] }])),
      leftovers: {
        removeRegisteredLeftover: async () => ({ ok: false, code: "git-error", error: "permission denied on a file", partial: true }),
        removeDirectLeftover: async () => second === "refused"
          ? { ok: false, code: "git-error", error: "a known repository still registers this folder" }
          : { ok: false, code: "fs-error", error: "permission denied on another file", partial: true },
        removeUnknownRepositoryLeftover: async () => { throw new Error("not this kind"); },
      },
    });
    assert.equal(result.outcome, "uncertain", JSON.stringify(result));
    assert.match(result.detail ?? "", second === "refused" ? /on a file/ : /on another file/);
  });
}

// A sweep can list a folder as a registered checkout and judge it only after a Delete has failed
// part way and taken its registration. That stale listing proves nothing about the folder, so the
// sweep must not clear the row that says what went wrong.
test("a sweep that listed a checkout before its Delete failed part way keeps the row", async t => {
  let deleteNow: (() => Promise<string>) | null = null;
  let deleted = "";
  const { h, path, service, row } = await leftoverFixture(t, "registered-leftover", folder => {
    mkdirSync(join(folder, "stuck"));
    writeFileSync(join(folder, "stuck", "kept.txt"), "kept");
    chmodSync(join(folder, "stuck"), 0o500);
  }, async (entry, hold) => {
    deleted = await deleteNow!();
    return automaticRegisteredLeftover({ entry, hold,
      inventory: () => h.operations.leftoverInventoryForSweep(),
      // The proof stops at the listing, before it reads anything through these.
      deps: null as never });
  });
  // Restored here: the harness removes its folder before a hook of this test would run.
  try {
    deleteNow = async () => (await clickDelete(service, row)).outcome;

    await h.sweep.run("manual");

    assert.equal(deleted, "uncertain");
    assert.equal(existsSync(join(path, "stuck", "kept.txt")), true);
    assert.ok(h.sweep.attentionState().issues.some(issue => issue.path === path),
      JSON.stringify(h.sweep.attentionState().issues.map(issue => [issue.targetKind, issue.path])));
  } finally {
    chmodSync(join(path, "stuck"), 0o700);
  }
});

// The same race for a plain folder: the sweep listed it as removable, a Delete then failed part
// way through it, and the sweep's preview now finds it changed. Its row stays.
test("a sweep that listed a plain folder before its Delete failed part way keeps the row", async t => {
  const { h, path, service, row } = await leftoverFixture(t, "leftover", folder => {
    mkdirSync(join(folder, "stuck"));
    writeFileSync(join(folder, "stuck", "kept.txt"), "kept");
    chmodSync(join(folder, "stuck"), 0o500);
  });
  // Restored here: the harness removes its folder before a hook of this test would run.
  try {
    let deleted = "";
    const preview = h.operations.automaticLeftover.bind(h.operations);
    t.mock.method(h.operations, "automaticLeftover", async (...args: Parameters<typeof preview>) => {
      deleted = (await clickDelete(service, row)).outcome;
      return preview(...args);
    });

    await h.sweep.run("manual");

    assert.equal(deleted, "uncertain");
    assert.equal(existsSync(join(path, "stuck", "kept.txt")), true);
    assert.ok(h.sweep.attentionState().issues.some(issue => issue.path === path),
      JSON.stringify(h.sweep.attentionState().issues.map(issue => [issue.targetKind, issue.path])));
  } finally {
    chmodSync(join(path, "stuck"), 0o700);
  }
});
