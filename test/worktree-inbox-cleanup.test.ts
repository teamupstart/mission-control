import assert from "node:assert/strict";
import files from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import {
  closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  statfsSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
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
  CleanupReceipt,
  type CleanupReview,
  type InboxWorktreeCleanupResult,
  type SweepState,
  type WorktreeCleanupAttentionState,
  type WorktreeCleanupIssue,
} from "../src/shared/worktree-automatic-cleanup.ts";
import { ArchiveCaptureStore } from "../src/server/archives/capture-store.ts";
import { ArchiveManager } from "../src/server/archives/manager.ts";
import { RegistryArchiveTaskGateway } from "../src/server/archives/task-gateway.ts";
import {
  deleteTaskWorktreeRetention,
  getTask,
  getTaskWorktreeRetention,
  listTaskWorktreeRetention,
  openDb,
} from "../src/server/db.ts";
import { featureEnabled } from "../src/server/feature-flags/index.ts";
import { QueueManager } from "../src/server/queue.ts";
import { Registry } from "../src/server/registry.ts";
import { ReviewManager } from "../src/server/reviews.ts";
import { buildApp } from "../src/server/routes.ts";
import { TaskManager } from "../src/server/tasks.ts";
import { REPORT_ONLY_ELIGIBLE } from "../src/server/task-worktree-retention.ts";
import { CheckLeaseManager, CheckLeaseStore } from "../src/server/workflows/check-lease.ts";
import { WorktreeSweep } from "../src/server/worktrees/automatic-cleanup.ts";
import { cleanupDismissals } from "../src/server/worktrees/cleanup-projection.ts";
import { WorktreeHolding } from "../src/server/worktrees/holding.ts";
import { WorktreeInboxCleanup } from "../src/server/worktrees/inbox-cleanup.ts";
import { WorktreeLeftovers } from "../src/server/worktrees/leftovers.ts";
import { LegacyTreehouseService } from "../src/server/worktrees/legacy-treehouse.ts";
import { WorktreeManager } from "../src/server/worktrees/manager.ts";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import { WorktreeOperationsService } from "../src/server/worktrees/operations.ts";
import { canonicalWorktreePath } from "../src/server/worktrees/path.ts";
import { cleanupReceipt, unresolvedCleanup } from "../src/server/worktrees/cleanup-receipts.ts";
import { OrdinaryCleanup } from "../src/server/worktrees/ordinary-cleanup.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { reserveWorktreeUse } from "../src/server/worktrees/use-reservation.ts";
import { overrideFeatureFlag } from "./helpers/feature-flag-override.ts";
import { gitIn, mkLinkedWorktree, mkOriginAndClone, seedGitRepo } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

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
  opts: { archives?: ArchiveManager } = {},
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
  });
  // Fixture clones can live outside dir. Their pools are registration sources
  // and must not carry into the next test in this worker.
  const initialPools = new Set(manager.store.pools().map(pool => pool.id));
  const legacy = new LegacyTreehouseService(db);
  const tasks = new TaskManager(registry, undefined, undefined, undefined, opts.archives, undefined, manager, legacy);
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
    dismissals: cleanupDismissals,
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
    leftovers: () => operations.leftoverInventoryForSweep(),
    runLeftover: (request, disposal, beforeRemove) => operations.automaticLeftover(request, disposal, beforeRemove),
    runRegistered: async () => ({ kind: "skipped", reasons: ["test seam"], targets: [] }),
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

test("refuses both live occupants and unknown-occupancy as code 'occupied' across all 6 classes", async (t) => {
  const h = createHarness(t);
  const { clone } = mkOriginAndClone("inbox-occupancy-");
  const taskWt = mkLinkedWorktree(clone, "feat/occ-task", join(h.dir, "occ-task"));
  const task = makeTask({ repoRoot: clone, worktreePath: taskWt, status: "done" });
  h.registry.upsertTask(task);
  insertRetentionRow(task.id, "unpushed commits");

  // Quarantined pool slot
  const acquiredSlot = await h.manager.acquire({
    repositoryPath: clone,
    baseSha: gitIn(clone, "rev-parse", "HEAD"),
    owner: { kind: "manual", key: "inbox-occ-slot-owner" },
  });
  assert.equal(acquiredSlot.outcome, "acquired");
  if (acquiredSlot.outcome !== "acquired") return;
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
    makeIssue({ id: leftId, targetKind: "leftover", path: leftoverDir }),
    makeIssue({ id: regId, targetKind: "registered-leftover", path: regDir }),
    makeIssue({ id: unknownId, targetKind: "unknown-repository", path: unknownDir }),
    makeIssue({ id: holdId, targetKind: "holding-entry", path: "/state/worktrees/200-abcdef12" }),
  ]);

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
  const review = await preview.json() as { token: string; targets: { reason: string }[] };
  assert.equal(review.targets[0]?.reason, "holding");
  for (const invalid of [
    { action: "force" }, { path: source }, { targets: [target, target] }, { targets: [{ ...target, id: "*" }] },
    { targets: Array.from({ length: 129 }, (_, i) => ({ ...target, id: i.toString(16).padStart(64, "0") })) },
  ]) assert.equal((await post("preview", { ...request, ...invalid })).status, 400);
  const execute = { requestId: request.requestId, action: request.action, token: review.token };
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
  const { taskResourceGeneration } = await import("../src/server/task-resource-generation.ts");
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
