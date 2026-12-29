import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Task } from "../src/shared/types.ts";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { foldAttention, inboxFigures } from "../src/shared/inbox/index.ts";
import { AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, LEFTOVER_CHECKOUTS_FLAG_ID, WORKTREE_EVIDENCE_CLEANUP_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import {
  emptyClassTally, EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE, HELD_PAGE_SIZE, IGNORED_EVIDENCE_PAGE_SIZE, holdingCleanupIssueId,
  InboxWorktreeCleanupRequestSchema, InboxWorktreeQuestionRequestSchema, isInboxCleanableTaskStatus, leftoverCleanupIssueId,
  parseCleanupIssueId, readSweepState, registeredCleanupIssueId, RESTORED_BY_OPERATOR, recordSweep, slotCleanupIssueId, SWEEP_RECORD_LIMIT,
  SweepStateSchema, sweepDay, taskCleanupIssueId, unknownRepoCleanupIssueId, WorktreeCleanupIssueSchema,
  type AutomaticCleanupView, type IgnoredEvidencePage, type SweepRecord, type SweepState, type WorktreeCleanupAttentionState, type WorktreeCleanupIssue,
} from "../src/shared/worktree-automatic-cleanup.ts";
import { TASK_STATUSES } from "../src/shared/types.ts";
import { attentionMoved, DEFAULT_CLEANUP_PREVIEW, finishIssues, sameAttention, taskIssueDraft, NO_PULL_REQUEST, type CleanupPreviewReader } from "../src/server/worktrees/cleanup-attention.ts";
import { inspectUnpushedCommits, inspectWorktreeStatus, parsePorcelainZ } from "../src/server/worktrees/cleanup-preview-facts.ts";
import { subscribeCleanupAttention } from "../src/server/worktrees/automatic-cleanup-daemon.ts";
import { Registry } from "../src/server/registry.ts";
import type { WorktreeLeftoversView } from "../src/shared/worktrees.ts";
import { deleteAppConfig, getAppConfig, openDb, setAppConfig, type TaskWorktreeRetentionRow } from "../src/server/db.ts";
import { logicalConfigValue, mergeSettingPayload, settingPayloadForEntry } from "../src/server/settings-backups/config-registry.ts";
import { CheckLeaseManager } from "../src/server/workflows/check-lease.ts";
import {
  classifyOwnedCheckouts, planKey, planLeftovers, planRegisteredLeftovers, sanitizeReason, SWEEP_LEFTOVER_LIMIT, SWEEP_MODE_CHANGED, SweepTallies, WorktreeSweep, type CleanupIssueSink, type SweepFacts, type WorktreeSweepDeps,
} from "../src/server/worktrees/automatic-cleanup.ts";
import { HoldingRefusal, WorktreeHolding } from "../src/server/worktrees/holding.ts";
import { IGNORED_EVIDENCE_MANIFEST, IgnoredEvidenceManifestSchema, writeEvidenceManifest } from "../src/server/worktrees/disposable-ignored.ts";
import { IgnoredEvidenceStore } from "../src/server/worktrees/ignored-evidence-store.ts";
import { automaticRegisteredLeftover, linkEscaping } from "../src/server/worktrees/registered-leftover.ts";
import { reserveWorktreeUse } from "../src/server/worktrees/use-reservation.ts";
import { worktreeReturnBlocker } from "../src/server/git/worktree-return-safety.ts";
import { LegacyTreehouseService } from "../src/server/worktrees/legacy-treehouse.ts";
import { WorktreeLeftovers, type LeftoverDeps } from "../src/server/worktrees/leftovers.ts";
import { WorktreeManager } from "../src/server/worktrees/manager.ts";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import { WorktreeOperationsService } from "../src/server/worktrees/operations.ts";
import { worktreeCleanupReportOnly } from "../src/server/worktrees/orphaned-task-checkout.ts";
import { getWorktreesConfig, setWorktreesConfig } from "../src/server/worktrees/config.ts";
import type { WorktreePoolRow, WorktreeSlotRow } from "../src/server/worktrees/store.ts";
import { overrideFeatureFlag } from "./helpers/feature-flag-override.ts";
import { gitIn, mkOriginAndClone, seedGitRepo } from "./helpers/git-fixture.ts";
import { deferred } from "./helpers/deferred.ts";
import { tempDir } from "./temp-root.mjs";

// Automatic worktree cleanup. Every removal it makes must pass its owner's proofs, a removal is a
// move into a holding area that a later purge empties, and a daemon that stops part-way leaves
// nothing nowhere. Everything here runs against real directories and real Git repositories.

const DAY = 24 * 60 * 60 * 1000;
const HOUR_AGO = Date.now() / 1000 - 3600;
const db = openDb();

const idle = async (paths: readonly string[]) =>
  new Map(paths.map((path): [string, WorktreeOccupancy] => [path, { status: "known", occupants: [] }]));

function root(t: TestContext, prefix: string): string {
  const dir = realpathSync(tempDir(prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function holding(dir: string, clock = { now: 1_900_000_000_000 }) {
  return new WorktreeHolding({
    root: join(dir, "holding"), now: () => clock.now,
    remove: async (path) => rmSync(path, { recursive: true }), measure: async () => 4096,
  });
}

// ---- the holding area --------------------------------------------------------------------------

test("a held folder can be restored exactly, and is purged only after its hold", async (t) => {
  const dir = root(t, "holding-");
  const clock = { now: 1_900_000_000_000 };
  const area = holding(dir, clock);
  const original = join(dir, "worktrees", "leftover");
  mkdirSync(original, { recursive: true });
  writeFileSync(join(original, "notes.md"), "keep me\n");
  const aside = join(dir, "worktrees", ".leftover.aside");
  const held = await area.hold({ source: original, originalPath: original, kind: "folder", class: "leftover", holdMs: 3 * DAY });
  assert.equal(existsSync(original), false);
  assert.equal(held.bytes, 4096);
  assert.deepEqual((await area.list()).map((item) => item.originalPath), [original]);

  await area.restore(held.id);
  assert.equal(readFileSync(join(original, "notes.md"), "utf8"), "keep me\n");
  assert.deepEqual(await area.list(), []);

  mkdirSync(aside);
  const again = await area.hold({ source: aside, originalPath: original, kind: "folder", class: "leftover", holdMs: 3 * DAY });
  clock.now += 2 * DAY;
  assert.deepEqual(await area.purgeDue(), { count: 0, bytes: 0, failed: 0 }, "the hold has not passed");
  clock.now += 2 * DAY;
  assert.deepEqual(await area.due(), { count: 1, bytes: 4096 });
  assert.deepEqual(await area.purgeDue(), { count: 1, bytes: 4096, failed: 0 });
  assert.deepEqual(readdirSync(join(dir, "holding")), [], "the entry is gone with its content");
  await assert.rejects(area.restore(again.id), HoldingRefusal);
});

test("a restore racing a due purge either restores or refuses, and never both restores and purges", async (t) => {
  const dir = root(t, "holding-race-");
  const clock = { now: 1_900_000_000_000 };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let gated = true;
  const area = new WorktreeHolding({
    root: join(dir, "holding"), now: () => clock.now, measure: async () => 1,
    // The purge's delete stops half-way until the test lets it finish.
    remove: async (path) => {
      if (gated) await gate;
      rmSync(path, { recursive: true });
    },
  });
  const make = (name: string) => {
    const path = join(dir, name);
    mkdirSync(path);
    writeFileSync(join(path, "work.txt"), `${name}\n`);
    return path;
  };

  // Purge first: the restore asked for mid-purge waits for it, then finds nothing to restore.
  const first = make("first");
  const firstHeld = await area.hold({ source: first, originalPath: first, kind: "folder", class: "leftover", holdMs: DAY });
  clock.now += 2 * DAY;
  const purging = area.purgeDue();
  const restoring = area.restore(firstHeld.id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  assert.deepEqual(await purging, { count: 1, bytes: 1, failed: 0 });
  await assert.rejects(restoring, /no held checkout has that id/);
  assert.equal(existsSync(first), false, "nothing came back half-purged");
  assert.deepEqual(readdirSync(join(dir, "holding")), [], "no manifest is left behind");

  // Restore first: the purge asked for right after it finds the entry already gone.
  gated = false;
  const second = make("second");
  const secondHeld = await area.hold({ source: second, originalPath: second, kind: "folder", class: "leftover", holdMs: DAY });
  clock.now += 2 * DAY;
  const restored = area.restore(secondHeld.id);
  const purged = area.purgeDue();
  await restored;
  assert.deepEqual(await purged, { count: 0, bytes: 0, failed: 0 }, "a restored entry is never also purged");
  assert.equal(readFileSync(join(second, "work.txt"), "utf8"), "second\n");
  assert.deepEqual(readdirSync(join(dir, "holding")), []);
});

test("restore refuses to overwrite whatever now stands where the leftover came from", async (t) => {
  const dir = root(t, "holding-restore-");
  const area = holding(dir);
  const original = join(dir, "leftover");
  mkdirSync(original);
  const held = await area.hold({ source: original, originalPath: original, kind: "folder", class: "leftover", holdMs: DAY });
  mkdirSync(original);
  writeFileSync(join(original, "new.txt"), "a new checkout\n");
  await assert.rejects(area.restore(held.id), /already exists/);
  assert.equal(readFileSync(join(original, "new.txt"), "utf8"), "a new checkout\n");
  assert.equal((await area.list()).length, 1, "the held copy is kept");
  await assert.rejects(area.restore("../../etc"), /no held checkout/);
});

test("a crash mid-removal leaves nothing nowhere: an unfinished move is put back, a finished one is kept", async (t) => {
  const dir = root(t, "holding-crash-");
  const area = holding(dir);
  const original = join(dir, "worktrees", "leftover");
  const aside = join(dir, "worktrees", ".leftover.aside");
  mkdirSync(aside, { recursive: true });
  writeFileSync(join(aside, "work.txt"), "unfinished\n");
  // The daemon stopped after the manifest was written and before the rename.
  const entry = join(dir, "holding", "1900000000000-aaaaaaaa");
  mkdirSync(entry, { recursive: true });
  writeFileSync(join(entry, "manifest.json"), JSON.stringify({
    version: 1, id: "1900000000000-aaaaaaaa", kind: "folder", class: "leftover", originalPath: original, source: aside,
    heldAt: 1, purgeAt: 2, bytes: null, state: "moving",
  }));
  // And another stopped after the rename and before the manifest said so.
  const moved = join(dir, "holding", "1900000000000-bbbbbbbb");
  mkdirSync(join(moved, "content"), { recursive: true });
  writeFileSync(join(moved, "content", "kept.txt"), "kept\n");
  writeFileSync(join(moved, "manifest.json"), JSON.stringify({
    version: 1, id: "1900000000000-bbbbbbbb", kind: "folder", class: "check-residue", originalPath: join(dir, "elsewhere"),
    source: join(dir, ".gone"), heldAt: 1, purgeAt: 2, bytes: 10, state: "moving",
  }));

  assert.deepEqual(await area.reconcile(), { restored: 1, completed: 1, purged: 0, unhidden: 0, unrepaired: 0, finishedRestores: 0, unpurged: 0 });
  assert.equal(readFileSync(join(original, "work.txt"), "utf8"), "unfinished\n", "the leftover is back under its own name");
  assert.equal(existsSync(entry), false);
  assert.deepEqual((await area.list()).map((item) => item.id), ["1900000000000-bbbbbbbb"]);
  assert.deepEqual(await area.reconcile(), { restored: 0, completed: 0, purged: 0, unhidden: 0, unrepaired: 0, finishedRestores: 0, unpurged: 0 }, "reconcile is idempotent");
});

test("a purge that stopped part-way finishes, and never follows a link out of the holding area", async (t) => {
  const dir = root(t, "holding-purge-");
  const area = holding(dir);
  const outside = join(dir, "operator-data.txt");
  writeFileSync(outside, "never delete me\n");
  const entry = join(dir, "holding", "1900000000000-cccccccc");
  mkdirSync(join(entry, "content", "bin"), { recursive: true });
  symlinkSync(outside, join(entry, "content", "bin", "pnpm"));
  symlinkSync(dir, join(entry, "content", "up"));
  writeFileSync(join(entry, "manifest.json"), JSON.stringify({
    version: 1, id: "1900000000000-cccccccc", kind: "folder", class: "leftover", originalPath: join(dir, "x"),
    source: join(dir, ".x"), heldAt: 1, purgeAt: 2, bytes: 1, state: "purging",
  }));
  assert.deepEqual(await area.reconcile([], { purge: () => false }), { restored: 0, completed: 0, purged: 0, unhidden: 0, unrepaired: 0, finishedRestores: 0, unpurged: 1 },
    "without leave to purge, an interrupted purge waits untouched");
  assert.ok(existsSync(join(entry, "content", "bin", "pnpm")));
  assert.deepEqual(await area.reconcile([], { purge: () => true }), { restored: 0, completed: 0, purged: 1, unhidden: 0, unrepaired: 0, finishedRestores: 0, unpurged: 0 });
  assert.equal(existsSync(entry), false);
  assert.equal(readFileSync(outside, "utf8"), "never delete me\n", "the link was removed, not its target");
});

// ---- leftovers through the operations queue ----------------------------------------------------

function leftoverWorld(t: TestContext, over: Partial<LeftoverDeps> = {}) {
  const dir = root(t, "sweep-leftovers-");
  const tasksRoot = join(dir, "worktrees");
  const checksRoot = join(dir, "check-worktrees");
  mkdirSync(tasksRoot);
  mkdirSync(checksRoot);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  seedGitRepo(repo, { files: { "README.md": "hello\n" } });
  const pool: WorktreePoolRow = {
    id: "pool-1", gitCommonDirectory: realpathSync(join(repo, ".git")), mainCheckoutRoot: repo, poolPath: join(dir, "pool"),
    ordinalHighWater: 0, lastReconciledAt: null, reconciliationError: null, recentRebuilds: [], replacementsOwed: 0, createdAt: 0, updatedAt: 0,
  };
  mkdirSync(pool.poolPath);
  const tasks: Task[] = [];
  let occupancy: (paths: readonly string[]) => Promise<Map<string, WorktreeOccupancy>> = idle;
  let archived = 0;
  const leftovers = new WorktreeLeftovers({
    unresolvedCleanup: () => false,
    unfinishedArchive: () => false,
    roots: { task: tasksRoot, check: checksRoot },
    tasks: () => tasks, checkOwned: () => new Set(), managedOwned: () => new Set(),
    pools: () => [pool], slots: () => [] as WorktreeSlotRow[],
    occupancy: (paths) => occupancy(paths),
    archives: {
      preserveCheckoutFiles: async () => { archived += 1; return { ok: true }; },
      withCheckoutFilesHeld: async (_input, removal) => removal(),
    },
    diskBytes: async () => 2048, now: Date.now, notifyChanged: () => {},
    remove: async (path) => rmSync(path, { recursive: true }),
    ...over,
  });
  const manager = new WorktreeManager(db, { occupancy: idle, resolvePolicy: () => ({ enabled: true, maxSlots: 2, setupArgv: null }) });
  const legacy = new LegacyTreehouseService(db);
  t.after(() => db.exec("DELETE FROM worktree_slots; DELETE FROM worktree_pools;"));
  const operations = new WorktreeOperationsService(manager, {
    legacy, tasks: { get: () => null, reclaim: async () => ({ ok: false, error: "unexpected" }) },
    checks: new CheckLeaseManager(db, { manager, legacy }), checkRecovery: async () => "unknown",
    notifyChanged: () => {}, diskBytes: async () => 1024, leftovers,
  });
  const area = holding(dir);
  const disposal = async (source: string, original: string, kind: "folder" | "registration") => {
    await area.hold({ source, originalPath: original, kind, class: "leftover", holdMs: 3 * DAY });
  };
  const orphan = (name: string, files: Record<string, string> = {}): string => {
    const path = join(tasksRoot, name);
    gitIn(repo, "worktree", "add", "--detach", path);
    rmSync(join(repo, ".git", "worktrees", name), { recursive: true });
    for (const [file, content] of Object.entries(files)) writeFileSync(join(path, file), content);
    utimesSync(path, HOUR_AGO, HOUR_AGO);
    return path;
  };
  return {
    dir, tasksRoot, checksRoot, repo, tasks, leftovers, operations, area, disposal, orphan,
    archived: () => archived,
    occupy: (next: typeof occupancy) => { occupancy = next; },
  };
}

test("a leftover's own last checks run at the move, after the holding area's preparation: a file written then refuses it", async (t) => {
  const w = leftoverWorld(t);
  const path = w.orphan("task-written-late");
  let prepared = false;
  const disposal = async (source: string, original: string, kind: "folder" | "registration", beforeMove?: () => Promise<string | null>) => {
    // A file arrives while the holding area measures and records the folder.
    const late = new WorktreeHolding({
      root: join(w.dir, "holding-late"), now: () => Date.now(), remove: async (at) => rmSync(at, { recursive: true }),
      measure: async (at) => { if (!prepared) { prepared = true; writeFileSync(join(at, "late.txt"), "written during preparation\n"); } return 1; },
    });
    await late.hold({ source, originalPath: original, kind, class: "leftover", holdMs: 3 * DAY, beforeMove });
  };
  const outcome = await w.operations.automaticLeftover({ action: "removeLeftovers", entries: ["task/task-written-late"] }, disposal);
  assert.equal(prepared, true);
  assert.equal(outcome.kind, "skipped", JSON.stringify(outcome));
  assert.ok(existsSync(join(path, "late.txt")), "the folder is back under its own name, with the late file");
  assert.deepEqual(readdirSync(join(w.dir, "holding-late")), [], "no holding entry is left behind");
});

test("an orphaned checkout with uncommitted files is skipped untouched, and needs the operator", async (t) => {
  const w = leftoverWorld(t);
  const path = w.orphan("task-orphan", { "notes.md": "unfinished thought\n" });
  const outcome = await w.operations.automaticLeftover({ action: "removeLeftovers", entries: ["task/task-orphan"] }, w.disposal);
  assert.equal(outcome.kind, "skipped");
  assert.equal(outcome.kind === "skipped" && outcome.needsOperator, true);
  assert.match(outcome.kind === "skipped" ? outcome.reasons[0]! : "", /files no commit holds/);
  assert.equal(readFileSync(join(path, "notes.md"), "utf8"), "unfinished thought\n");
  assert.equal(w.archived(), 0, "nothing is archived or moved for it");
  assert.deepEqual(await w.area.list(), []);
});

// ---- a finished check's worktree Git still registers ----------------------------------------------

function registeredWorld(t: TestContext) {
  const w = leftoverWorld(t);
  const origin = join(w.dir, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  gitIn(w.repo, "remote", "add", "origin", origin);
  gitIn(w.repo, "push", "-q", "origin", "HEAD:refs/heads/main");
  gitIn(w.repo, "fetch", "-q", "origin");
  const git = async (cwd: string, args: readonly string[]) => {
    try {
      return { ok: true, stdout: execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" }).toString(), detail: "" };
    } catch (error) {
      return { ok: false, stdout: "", detail: String(error) };
    }
  };
  let duringPreparation: ((path: string) => void) | null = null;
  const area = new WorktreeHolding({
    root: join(w.dir, "holding-registered"), now: () => Date.now(),
    measure: async (path) => { duringPreparation?.(path); return 1; },
    remove: async (path) => rmSync(path, { recursive: true }),
    git: async (cwd, args) => { const r = await git(cwd, args); return { ok: r.ok, detail: r.detail }; },
  });
  let occupancy: (paths: readonly string[]) => Promise<Map<string, WorktreeOccupancy>> = idle;
  const register = (name: string): string => {
    const path = join(w.checksRoot, name);
    gitIn(w.repo, "worktree", "add", "--detach", path);
    utimesSync(path, HOUR_AGO, HOUR_AGO);
    return path;
  };
  let duringProof: (() => void) | null = null;
  const run = async (path: string, acting = true) => {
    const name = path.slice(w.checksRoot.length + 1);
    return automaticRegisteredLeftover({
      entry: { id: `check/${name}`, path },
      inventory: () => w.leftovers.inventory(),
      deps: {
        git, occupancy: (paths) => occupancy(paths), now: () => Date.now(),
        returnBlocker: duringProof ? async (at) => {
          duringProof?.();
          return worktreeReturnBlocker(at, { fetch: true, strictIndex: true, ignoredFiles: "allow" });
        } : undefined,
      },
      hold: acting ? async (source, repoRoot, beforeMove) => {
        await area.hold({ source, originalPath: source, kind: "checkout", class: "check-residue", repoRoot, holdMs: 3 * DAY, beforeMove });
      } : null,
    });
  };
  return {
    ...w, area, register, run, origin,
    occupy: (next: typeof occupancy) => { occupancy = next; },
    whileProving: (work: () => void) => { duringProof = work; },
    whilePreparing: (work: ((path: string) => void) | null) => { duringPreparation = work; },
  };
}

test("a finished check's worktree Git still registers is proved clean and held with Git, then restores", async (t) => {
  const w = registeredWorld(t);
  const path = w.register("attempt-registered");
  const listed = (await w.leftovers.inventory()).entries.find((entry) => entry.path === path);
  assert.equal(listed?.kind, "registered", "Leftover checkouts lists it and never removes it");
  const dry = await w.run(path, false);
  assert.equal(dry.kind, "would-act");
  assert.ok(existsSync(path), "Dry run moves nothing");
  const outcome = await w.run(path);
  assert.equal(outcome.kind, "acted");
  assert.equal(existsSync(path), false);
  const [held] = await w.area.list();
  assert.equal(held?.kind, "checkout");
  await w.area.restore(held!.id);
  assert.equal(gitIn(path, "status", "--porcelain"), "", "back as a working worktree");
});

test("a registered check worktree with local work, unpushed commits, a lock, a process or recent changes is left alone", async (t) => {
  const w = registeredWorld(t);
  const dirty = w.register("attempt-dirty");
  writeFileSync(join(dirty, "README.md"), "edited\n");
  const untracked = w.register("attempt-untracked");
  writeFileSync(join(untracked, "new.txt"), "new\n");
  const committed = w.register("attempt-committed");
  writeFileSync(join(committed, "only-here.txt"), "only here\n");
  gitIn(committed, "add", "only-here.txt");
  gitIn(committed, "commit", "-q", "-m", "only here");
  utimesSync(committed, HOUR_AGO, HOUR_AGO);
  // A commit another LOCAL branch also has is still not pushed: only origin's refs count.
  const sharedLocally = w.register("attempt-shared-locally");
  writeFileSync(join(sharedLocally, "local.txt"), "local\n");
  gitIn(sharedLocally, "add", "local.txt");
  gitIn(sharedLocally, "commit", "-q", "-m", "only local branches have this");
  gitIn(w.repo, "branch", "local-copy", gitIn(sharedLocally, "rev-parse", "HEAD").trim());
  const locked = w.register("attempt-locked");
  gitIn(w.repo, "worktree", "lock", locked);
  const escaping = w.register("attempt-escaping");
  mkdirSync(join(escaping, "node_modules"));
  symlinkSync(w.dir, join(escaping, "node_modules", "outside"));
  writeFileSync(join(w.repo, ".git", "info", "exclude"), "node_modules/\n");
  // Edits move a folder's modification time; settle them so each case reaches its own proof.
  for (const path of [dirty, untracked, committed, sharedLocally, locked, escaping]) utimesSync(path, HOUR_AGO, HOUR_AGO);
  const recent = join(w.checksRoot, "attempt-recent");
  gitIn(w.repo, "worktree", "add", "--detach", recent);
  const reasons = async (path: string) => {
    const outcome = await w.run(path);
    assert.equal(outcome.kind, "skipped", path);
    return outcome.kind === "skipped" ? [outcome.reasons[0], outcome.needsOperator === true] : [];
  };
  assert.deepEqual(await reasons(dirty), ["checkout has uncommitted or untracked work", true]);
  assert.deepEqual(await reasons(untracked), ["checkout has uncommitted or untracked work", true]);
  assert.deepEqual(await reasons(committed), ["checkout has unpublished commits", true]);
  assert.deepEqual(await reasons(sharedLocally), ["checkout has unpublished commits", true], "another local branch is not a push");
  assert.deepEqual(await reasons(locked), ["its Git registration is locked", true]);
  assert.deepEqual(await reasons(escaping), ["a link escapes it: node_modules/outside", true]);
  assert.deepEqual(await reasons(recent), ["Changed in the last ten minutes, so it may still be being created. Check again later.", false]);
  const busy = w.register("attempt-busy");
  w.occupy(async (paths) => new Map(paths.map((p): [string, WorktreeOccupancy] =>
    [p, { status: "known", occupants: [{ pid: 7, command: "node", kind: "cwd" } as never] }])));
  assert.deepEqual(await reasons(busy), ["a process is still in it", false]);
  // An occupancy read that cannot complete is a skip that proves nothing; a known occupant is not.
  const busyOutcome = await w.run(busy);
  assert.equal(busyOutcome.kind === "skipped" && busyOutcome.inconclusive, undefined);
  w.occupy(async (paths) => new Map(paths.map((p): [string, WorktreeOccupancy] => [p, { status: "unknown", reason: "lsof failed" }])));
  const unread = await w.run(busy);
  assert.deepEqual(unread.kind === "skipped" && [unread.reasons, unread.inconclusive], [["its process occupancy could not be verified"], true]);
  for (const path of [dirty, untracked, committed, sharedLocally, locked, escaping, recent, busy]) assert.ok(existsSync(join(path, ".git")), path);
  assert.deepEqual(await w.area.list(), []);
});

test("a registered check worktree a launch has reserved is left alone, and a dispatch cannot claim one being held", async (t) => {
  const w = registeredWorld(t);
  const path = w.register("attempt-reserved");
  {
    using launch = reserveWorktreeUse([path]);
    assert.ok(launch);
    const outcome = await w.run(path);
    assert.deepEqual(outcome.kind === "skipped" && outcome.reasons, ["a launch, resume or dispatch has reserved it"]);
  }
  // While the proofs run, the path is reserved for cleanup: a dispatch claiming it is refused.
  let claimed: Disposable | null | undefined;
  w.whileProving(() => { claimed = reserveWorktreeUse([path]); });
  assert.equal((await w.run(path)).kind, "acted");
  assert.equal(claimed, null, "the dispatch could not reserve the checkout mid-removal");
});

test("a registered leftover that changes during the final occupancy scan is proved again and left where it is", async (t) => {
  const w = registeredWorld(t);
  writeFileSync(join(w.repo, ".git", "info", "exclude"), "node_modules/\n");
  const cases: Array<[string, (path: string) => void, string]> = [
    ["attempt-wrote-file", (path) => writeFileSync(join(path, "late.txt"), "written after the proofs\n"),
      "it changed while it was being checked: checkout has uncommitted or untracked work"],
    ["attempt-committed-late", (path) => {
      writeFileSync(join(path, "late.txt"), "committed after the proofs\n");
      gitIn(path, "add", "late.txt");
      gitIn(path, "commit", "-q", "-m", "only here");
    }, "it changed while it was being checked: its HEAD moved"],
  ];
  for (const [name, change, reason] of cases) {
    const path = w.register(name);
    // The first scan belongs to the proofs; the second is the one right before the move. The
    // change lands during it, by a process that has left by the time the scan answers.
    let scans = 0;
    w.occupy(async (paths) => {
      if (++scans === 2) change(path);
      return idle(paths);
    });
    const outcome = await w.run(path);
    assert.equal(scans, 2, name);
    assert.equal(outcome.kind, "skipped", name);
    assert.deepEqual(outcome.kind === "skipped" && [outcome.reasons[0], outcome.needsOperator], [reason, true], name);
    assert.ok(existsSync(join(path, ".git")), `${name}: the checkout is where it was`);
    assert.ok(existsSync(join(path, name === "attempt-linked-late" ? "node_modules" : "late.txt")), `${name}: its change is intact`);
  }
  assert.deepEqual(await w.area.list(), [], "nothing was held");
  // A link added while the holding area prepares is caught by the walk at the move.
  w.occupy(idle);
  const linked = w.register("attempt-linked-late");
  w.whilePreparing((path) => {
    if (existsSync(join(path, "node_modules"))) return;
    mkdirSync(join(path, "node_modules"));
    symlinkSync(w.dir, join(path, "node_modules", "outside"));
  });
  const outcome = await w.run(linked);
  w.whilePreparing(null);
  assert.deepEqual(outcome.kind === "skipped" && [outcome.reasons[0], outcome.needsOperator],
    ["it changed while it was being checked: a link escapes it: node_modules/outside", true]);
  assert.ok(existsSync(join(linked, ".git")), "the checkout is where it was");
});

test("the last proofs run at the move itself, after the holding area's preparation: a change or a process arriving then refuses it", async (t) => {
  const w = registeredWorld(t);
  // A file written while the holding area measures and writes its manifest.
  const written = w.register("attempt-written-while-preparing");
  w.whilePreparing((path) => writeFileSync(join(path, "late.txt"), "written while the holding area prepared\n"));
  const wrote = await w.run(written);
  assert.deepEqual(wrote.kind === "skipped" && [wrote.reasons[0], wrote.needsOperator],
    ["it changed while it was being checked: checkout has uncommitted or untracked work", true]);
  assert.ok(existsSync(join(written, "late.txt")), "the change is where it was written");
  // A process that enters while the holding area prepares is seen by the scan at the move.
  const entered = w.register("attempt-entered-while-preparing");
  let inside = false;
  w.whilePreparing(() => { inside = true; });
  w.occupy(async (paths) => new Map(paths.map((p): [string, WorktreeOccupancy] =>
    [p, inside ? { status: "known", occupants: [{ pid: 9, command: "node", kind: "cwd" } as never] } : { status: "known", occupants: [] }])));
  const busy = await w.run(entered);
  assert.deepEqual(busy.kind === "skipped" && busy.reasons, ["a process is still in it"]);
  for (const path of [written, entered]) assert.ok(existsSync(join(path, ".git")), `${path} was not moved`);
  assert.deepEqual(await w.area.list(), []);
  assert.deepEqual(readdirSync(w.area.root), [], "a refused move leaves no holding entry behind");
  // With nothing arriving, the same path moves.
  w.whilePreparing(null);
  inside = false;
  assert.equal((await w.run(w.register("attempt-quiet"))).kind, "acted");
});

test("switching to Dry run or Off mid-sweep stops every later move and the purge", async (t) => {
  let mode: "on" | "dry-run" | "off" = "on";
  const clock = { now: 1_900_000_000_000 };
  const dir = root(t, "mode-switch-");
  const area = holding(dir, clock);
  // An item already due for purge.
  const due = join(dir, "worktrees", "due");
  mkdirSync(due, { recursive: true });
  await area.hold({ source: due, originalPath: due, kind: "folder", class: "leftover", holdMs: 0 });
  clock.now += 1;
  const w = sweepWorld(t, "on", {
    now: () => clock.now, holding: area,
    config: () => ({ mode, holdDays: 3, pauseRetention: false }),
  });
  // The operator switches to Off after the sweep started and before its move.
  const run = w.sweep.run("manual");
  mode = "off";
  const summary = await run;
  assert.ok(existsSync(w.leftover), "the leftover was not moved after the switch");
  assert.deepEqual((await area.list()).map((item) => item.originalPath), [due], "the due item was not purged");
  assert.equal(summary?.purged.count, 0);
  assert.ok(summary?.skipped.some((skip) => skip.reason === SWEEP_MODE_CHANGED || /stopped acting/.test(skip.reason)),
    JSON.stringify(summary?.skipped));
  // Back On, the next sweep acts and purges.
  mode = "on";
  const next = await w.sweep.run("manual");
  assert.equal(next?.purged.count, 1);
  assert.equal(existsSync(w.leftover), false);
});

test("a removal that bypasses the holding area asks the live mode right before it happens", async (t) => {
  let mode: "on" | "off" = "on";
  const answers: Array<string | null> = [];
  const w = sweepWorld(t, "on", {
    config: () => ({ mode, holdDays: 3, pauseRetention: false }),
    runLeftover: async (_request, _disposal, beforeRemove) => {
      answers.push(beforeRemove?.() ?? null);
      mode = "off"; // the operator switches the sweep off while this request's preview runs
      answers.push(beforeRemove?.() ?? null);
      return { kind: "skipped", reasons: [answers.at(-1) ?? "none"], targets: [] };
    },
  });
  await w.sweep.run("manual");
  assert.deepEqual(answers, [null, SWEEP_MODE_CHANGED], "allowed while On, refused the moment it is not");
});

test("what the operator restores is never taken again: the next sweeps leave it and say why", async (t) => {
  const clock = { now: 1_900_000_000_000 };
  const dir = root(t, "restored-");
  const area = holding(dir, clock);
  const w = sweepWorld(t, "on", { now: () => clock.now, holding: area });
  assert.equal((await w.sweep.run("manual"))?.reclaimed.leftover.count, 1);
  const [held] = await area.list();
  assert.equal(held?.originalPath, w.leftover);
  await w.sweep.restore(held!.id);
  assert.ok(existsSync(w.leftover), "restored");
  assert.deepEqual(w.state().restored.map((item) => item.path), [w.leftover], "recorded durably");

  // Quiet for hours, still listed as an ownerless leftover: the sweep leaves it alone.
  for (const hours of [1, 24]) {
    clock.now += hours * 60 * 60 * 1000;
    const before = w.runs.length;
    const summary = await w.sweep.run("schedule");
    assert.equal(w.runs.length, before, "never planned again");
    assert.equal(summary?.reclaimed.leftover.count, 0);
    assert.ok(existsSync(w.leftover));
    assert.ok(summary?.skipped.some((skip) => skip.reason === RESTORED_BY_OPERATOR && !skip.needsOperator), JSON.stringify(summary?.skipped));
  }
  assert.deepEqual(await area.list(), []);

  // Once the operator removes it themselves, the record goes after an hour.
  rmSync(w.leftover, { recursive: true });
  clock.now += 2 * 60 * 60 * 1000;
  await w.sweep.run("schedule");
  assert.deepEqual(w.state().restored, []);
});

test("a restore is recorded before the move back, so a stop part-way still protects the path", async (t) => {
  const clock = { now: 1_900_000_000_000 };
  const dir = root(t, "restored-first-");
  const area = holding(dir, clock);
  const w = sweepWorld(t, "on", { now: () => clock.now, holding: area });
  await w.sweep.run("manual");
  const [held] = await area.list();
  let recordedBeforeMove = false;
  const restore = area.restore.bind(area);
  area.restore = async (id: string) => {
    recordedBeforeMove = w.state().restored.some((item) => item.path === held!.originalPath);
    return restore(id);
  };
  await w.sweep.restore(held!.id);
  assert.equal(recordedBeforeMove, true);
});

test("a switch to Dry run or Off while a registered checkout's final proofs run stops its move", async (t) => {
  let mode: "on" | "off" = "on";
  const dir = root(t, "final-proof-mode-");
  const gitCalls: string[][] = [];
  const area = new WorktreeHolding({
    root: join(dir, "holding"), now: () => 1_900_000_000_000, measure: async () => 1,
    remove: async (path) => rmSync(path, { recursive: true }),
    git: async (_cwd, args) => { gitCalls.push([...args]); return { ok: true, detail: "" }; },
  });
  const checkout = join(dir, "check-worktrees", "attempt-final");
  mkdirSync(checkout, { recursive: true });
  let outcome: unknown = null;
  const w = sweepWorld(t, "on", {
    holding: area,
    config: () => ({ mode, holdDays: 3, pauseRetention: false }),
    leftovers: async () => ({
      roots: { task: "complete", check: "complete" }, owned: 0, bytes: 0, unmeasured: 0, registrations: [], emptyOrdinals: [],
      entries: [{ id: "check/attempt-final", root: "check", name: "attempt-final", path: checkout, kind: "registered", repository: null,
        diskBytes: 1, removable: false, note: null }],
    }),
    runRegistered: async (entry, hold) => {
      try {
        // The final proofs pass, but the operator switched the sweep off while they ran.
        await hold!(entry.path, dir, async () => { mode = "off"; return null; });
        outcome = "moved";
      } catch (error) {
        outcome = error instanceof Error ? error.message : String(error);
      }
      return { kind: "skipped", reasons: [String(outcome)], targets: [] };
    },
  });
  await w.sweep.run("manual");
  assert.equal(outcome, SWEEP_MODE_CHANGED);
  assert.deepEqual(gitCalls, [], "git worktree move never ran");
  assert.ok(existsSync(checkout));
  assert.deepEqual(readdirSync(join(dir, "holding")), [], "no holding entry is left behind");
});

test("a purge asks again after journaling its intent, and a switch then puts the entry back as held", async (t) => {
  const dir = root(t, "purge-after-intent-");
  const clock = { now: 1_900_000_000_000 };
  const area = holding(dir, clock);
  const folder = join(dir, "worktrees", "due");
  mkdirSync(folder, { recursive: true });
  await area.hold({ source: folder, originalPath: folder, kind: "folder", class: "leftover", holdMs: 0 });
  clock.now += 1;
  let asked = 0;
  const result = await area.purgeDue(() => ++asked === 1);
  assert.equal(asked, 2, "asked before the entry and again after its intent was journaled");
  assert.equal(result.count, 0);
  assert.equal((await area.list()).length, 1, "the entry is held again, untouched");
});

test("reconcile keeps a restoring entry whose original path cannot be read, rather than dropping its only record", async (t) => {
  const dir = root(t, "restoring-unreadable-");
  const area = holding(dir);
  const locked = join(dir, "locked");
  mkdirSync(locked);
  const entry = join(dir, "holding", "1900000000000-cccccccc");
  mkdirSync(entry, { recursive: true });
  writeFileSync(join(entry, "manifest.json"), JSON.stringify({
    version: 1, id: "1900000000000-cccccccc", kind: "folder", class: "leftover", originalPath: join(locked, "inside"),
    source: join(locked, "inside"), repoRoot: null, heldAt: 1, purgeAt: 2, bytes: 1, state: "restoring",
  }));
  chmodSync(locked, 0o000);
  let result;
  try {
    result = await area.reconcile();
  } finally {
    chmodSync(locked, 0o700);
  }
  assert.equal(result.unrepaired, 1, "an unreadable side is not an empty side");
  assert.ok(existsSync(join(entry, "manifest.json")), "the manifest that can finish the restore is kept");
  const after = await area.reconcile();
  assert.equal(existsSync(entry), false, "once both sides answer, the entry is resolved");
  assert.equal(after.unrepaired, 0);
});

test("a link that escapes through another link is caught, as the kernel resolves it", async (t) => {
  const dir = root(t, "link-hops-");
  const checkout = join(dir, "checkout");
  mkdirSync(join(checkout, "sub"), { recursive: true });
  mkdirSync(join(dir, "outside"));
  symlinkSync("..", join(checkout, "sub", "up"));
  assert.equal(await linkEscaping(checkout), null, "sub/up -> .. stays inside on its own");
  // Lexically sub/up/../outside is checkout/sub/outside; the kernel follows up first and lands outside.
  symlinkSync("sub/up/../outside", join(checkout, "x"));
  assert.equal(await linkEscaping(checkout), "a link escapes it: x");
  rmSync(join(checkout, "x"));
  // A dangling target that walks back with .. cannot be vouched for.
  symlinkSync("sub/up/../missing", join(checkout, "dangling"));
  assert.equal(await linkEscaping(checkout), "a link could not be resolved: dangling");
  rmSync(join(checkout, "dangling"));
  symlinkSync("sub/not-yet", join(checkout, "inside-dangling"));
  assert.equal(await linkEscaping(checkout), null, "a dangling link that stays inside is fine");
});

test("a refused Restore records nothing as restored, and sweeps project operator skips into live attention state", async (t) => {
  const clock = { now: 1_900_000_000_000 };
  const dir = root(t, "restore-refused-");
  const area = holding(dir, clock);
  const w = sweepWorld(t, "on", { now: () => clock.now, holding: area });
  await w.sweep.run("manual");
  const [held] = await area.list();
  mkdirSync(held!.originalPath, { recursive: true }); // something now stands where it came from
  await assert.rejects(w.sweep.restore(held!.id), /something already exists/);
  assert.deepEqual(w.state().restored, [], "nothing was restored, so nothing is the operator's");

  let mode: "on" | "dry-run" = "dry-run";
  const v = sweepWorld(t, "dry-run", { config: () => ({ mode, holdDays: 3, pauseRetention: false }) });
  await v.sweep.run("manual");
  assert.equal(v.state().noticeDigest, null);
  mode = "on";
  clock.now += 61_000;
  await v.sweep.run("manual");
  assert.equal(v.state().attention.issues.length, 1);
});

test("paths, spaces and all, never reach a sweep's stored reasons", () => {
  assert.equal(sanitizeReason("a link escapes it: /Users/me/Client Alpha/repo/node_modules/x (see /tmp/a)"),
    "a link escapes it: … (see …)");
  assert.equal(sanitizeReason("could not read ~/work/Client Alpha/repo"), "could not read …");
  assert.equal(sanitizeReason("checkout has unpublished commits"), "checkout has unpublished commits");
  assert.equal(sanitizeReason("Symlink escapes checkout: .evidence/bin/pnpm"), "Symlink escapes checkout: .evidence/bin/pnpm",
    "a path inside the checkout is the operator's clue, not a home path");
});

test("two overlapping restores of one item run in turn, and the refused one never undoes the other's record", async (t) => {
  const clock = { now: 1_900_000_000_000 };
  const dir = root(t, "restore-overlap-");
  const area = holding(dir, clock);
  const w = sweepWorld(t, "on", { now: () => clock.now, holding: area });
  await w.sweep.run("manual");
  const [held] = await area.list();
  const results = await Promise.allSettled([w.sweep.restore(held!.id), w.sweep.restore(held!.id)]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected"], "the first restores, the second finds nothing held");
  assert.deepEqual(w.state().restored.map((item) => item.path), [held!.originalPath], "the first restore's record survives the second's refusal");
});

test("a dead registration is proved again at the move: a checkout that reappears during preparation keeps its registration", async (t) => {
  const w = leftoverWorld(t);
  const gone = join(w.dir, "elsewhere", "deleted-by-hand");
  gitIn(w.repo, "worktree", "add", "--detach", gone);
  rmSync(join(w.dir, "elsewhere"), { recursive: true });
  const registration = (await w.leftovers.inventory()).registrations[0]!;
  const late = new WorktreeHolding({
    root: join(w.dir, "holding-registration"), now: () => Date.now(), remove: async (at) => rmSync(at, { recursive: true }),
    // The checkout reappears while the holding area measures and records the registration.
    measure: async () => { mkdirSync(gone, { recursive: true }); return 1; },
  });
  const disposal = async (source: string, original: string, kind: "folder" | "registration", beforeMove?: () => Promise<string | null>) => {
    await late.hold({ source, originalPath: original, kind, class: "leftover", holdMs: 3 * DAY, beforeMove });
  };
  const outcome = await w.operations.automaticLeftover({ action: "pruneRegistrations", registrationIds: [registration.id] }, disposal);
  assert.equal(outcome.kind, "skipped", JSON.stringify(outcome));
  assert.ok(existsSync(registration.path), "the administrative folder is where Git keeps it");
  assert.deepEqual(readdirSync(join(w.dir, "holding-registration")), [], "no holding entry is left behind");
});

test("the link walk never opens a folder that became a link", async (t) => {
  const dir = root(t, "walk-replaced-");
  mkdirSync(join(dir, "outside"));
  symlinkSync(join(dir, "outside"), join(dir, "looks-like-a-folder"));
  // What the walk sees when a queued folder was swapped for a link before it opened it.
  assert.equal(await linkEscaping(join(dir, "looks-like-a-folder")), ". changed while it was being checked");
});

test("a purge asks before every entry, so it stops where it is told to", async (t) => {
  const dir = root(t, "purge-stops-");
  const clock = { now: 1_900_000_000_000 };
  const area = holding(dir, clock);
  for (const name of ["a", "b", "c"]) {
    const folder = join(dir, "worktrees", name);
    mkdirSync(folder, { recursive: true });
    await area.hold({ source: folder, originalPath: folder, kind: "folder", class: "leftover", holdMs: 0 });
  }
  clock.now += 1;
  let asked = 0;
  // Two asks per entry: before it, and again once its purge intent is journaled.
  const result = await area.purgeDue(() => ++asked <= 2);
  assert.equal(result.count, 1, "one purged before the stop");
  assert.equal((await area.list()).length, 2, "the rest are still held");
});

test("an owner that appears while a registered leftover is being proved stops its move", async (t) => {
  const w = registeredWorld(t);
  const path = w.register("attempt-claimed-mid-proof");
  w.whileProving(() => {
    w.tasks.push({ id: "attempt-claimed-mid-proof", repoRoot: w.repo, worktreePath: path, provider: "git", branch: null,
      worktreeLeaseId: null, baseSha: null, extraRepos: [] } as unknown as Task);
  });
  const outcome = await w.run(path);
  assert.equal(outcome.kind, "skipped");
  assert.match(outcome.kind === "skipped" ? outcome.reasons[0]! : "", /no longer an ownerless registered leftover/);
  assert.ok(existsSync(join(path, ".git")), "the checkout is where it was");
  assert.deepEqual(await w.area.list(), []);
});

test("an interrupted git worktree move is finished by reconcile, and the held checkout restores through Git", async (t) => {
  const w = registeredWorld(t);
  const path = w.register("attempt-interrupted");
  // `git worktree move` renamed the folder and stopped before rewriting the links: the files are
  // in the holding entry, while the repository still names the old path.
  const entry = join(w.area.root, "1900000000000-dddddddd");
  mkdirSync(entry, { recursive: true });
  writeFileSync(join(entry, "manifest.json"), JSON.stringify({
    version: 1, id: "1900000000000-dddddddd", kind: "checkout", class: "check-residue", originalPath: path,
    source: path, repoRoot: w.repo, heldAt: Date.now(), purgeAt: Date.now() + DAY, bytes: 1, state: "moving",
  }));
  renameSync(path, join(entry, "content"));
  assert.match(gitIn(w.repo, "worktree", "list", "--porcelain"), /attempt-interrupted/);
  assert.deepEqual(await w.area.reconcile(), { restored: 0, completed: 1, purged: 0, unhidden: 0, unrepaired: 0, finishedRestores: 0, unpurged: 0 });
  assert.match(gitIn(w.repo, "worktree", "list", "--porcelain"), /1900000000000-dddddddd\/content/,
    "Git's links point at the held copy again");
  await w.area.restore("1900000000000-dddddddd");
  assert.equal(gitIn(path, "status", "--porcelain"), "", "the restored checkout is a working, clean worktree");
});

test("an interrupted move whose Git repair fails is never offered for restore, is retried, and the sweep reports it", async (t) => {
  const w = registeredWorld(t);
  const path = w.register("attempt-unrepaired");
  let repairWorks = false;
  const repairs: boolean[] = [];
  const area = new WorktreeHolding({
    root: join(w.dir, "holding-unrepaired"), now: () => Date.now(), measure: async () => 1,
    remove: async (at) => rmSync(at, { recursive: true }),
    git: async (cwd, args) => {
      if (args[1] === "repair") {
        repairs.push(repairWorks);
        if (!repairWorks) return { ok: false, detail: "fatal: repair refused" };
      }
      try {
        execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
        return { ok: true, detail: "" };
      } catch (error) {
        return { ok: false, detail: String(error) };
      }
    },
  });
  const id = "1900000000000-eeeeeeee";
  const entry = join(area.root, id);
  mkdirSync(entry, { recursive: true });
  writeFileSync(join(entry, "manifest.json"), JSON.stringify({
    version: 1, id, kind: "checkout", class: "check-residue", originalPath: path,
    source: path, repoRoot: w.repo, heldAt: Date.now() - 10 * DAY, purgeAt: Date.now() - DAY, bytes: 1, state: "moving",
  }));
  renameSync(path, join(entry, "content"));

  // Git refuses the repair: the checkout stays exactly where it is, unlisted and unpurgeable.
  assert.deepEqual(await area.reconcile(), { restored: 0, completed: 0, purged: 0, unhidden: 0, unrepaired: 1, finishedRestores: 0, unpurged: 0 });
  assert.deepEqual(await area.list(), [], "not presented as restorable without a working registration");
  await assert.rejects(area.restore(id), /no held checkout has that id/);
  assert.deepEqual(await area.purgeDue(), { count: 0, bytes: 0, failed: 0 }, "past its hold, yet never purged while unrepaired");
  assert.ok(existsSync(join(entry, "content", ".git")), "its files are untouched");
  assert.equal(JSON.parse(readFileSync(join(entry, "manifest.json"), "utf8")).state, "moving");

  // The sweep reconciles at every sweep and reports what only the operator can resolve.
  const sweep = sweepWorld(t, "on", { holding: area });
  const summary = await sweep.sweep.run("schedule");
  assert.ok(summary?.skipped.some((skip) => skip.needsOperator && /Git could not repair its registration/.test(skip.reason)));
  assert.deepEqual(repairs, [false, false], "the sweep tried the repair again");

  // Once Git can repair it, the next reconcile finishes it and it restores as a working worktree.
  repairWorks = true;
  assert.deepEqual(await area.reconcile(), { restored: 0, completed: 1, purged: 0, unhidden: 0, unrepaired: 0, finishedRestores: 0, unpurged: 0 });
  assert.ok((await area.list()).some((item) => item.id === id), "listed and restorable now");
  await area.restore(id);
  assert.equal(gitIn(path, "status", "--porcelain"), "");
});

/** A holding area whose Git calls the test can make fail, one subcommand at a time. */
function gitHolding(dir: string, failing: Set<string>, clock = { now: Date.now() }) {
  return new WorktreeHolding({
    root: join(dir, "holding-git"), now: () => clock.now, measure: async () => 1,
    remove: async (at) => rmSync(at, { recursive: true }),
    git: async (cwd, args) => {
      if (failing.has(args[1]!)) return { ok: false, detail: `fatal: ${args[1]} refused` };
      try {
        execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
        return { ok: true, detail: "" };
      } catch (error) {
        return { ok: false, detail: String(error) };
      }
    },
  });
}

test("an interrupted restore is finished on whichever side its checkout is, with Git's links repaired", async (t) => {
  const w = registeredWorld(t);
  const failing = new Set<string>();
  const area = gitHolding(w.dir, failing);
  const listed = () => gitIn(w.repo, "worktree", "list", "--porcelain");

  // The daemon stopped after the folder moved back and before Git rewrote its links.
  const back = w.register("attempt-restored-halfway");
  const first = await area.hold({ source: back, originalPath: back, kind: "checkout", class: "check-residue", repoRoot: w.repo, holdMs: DAY });
  const firstEntry = join(area.root, first.id);
  const manifest = JSON.parse(readFileSync(join(firstEntry, "manifest.json"), "utf8"));
  writeFileSync(join(firstEntry, "manifest.json"), JSON.stringify({ ...manifest, state: "restoring" }));
  renameSync(join(firstEntry, "content"), back);
  assert.doesNotMatch(listed(), /attempt-restored-halfway\n/, "Git still names the held path");

  // And another stopped after recording the restore and before anything moved.
  const stayed = w.register("attempt-restore-not-started");
  const second = await area.hold({ source: stayed, originalPath: stayed, kind: "checkout", class: "check-residue", repoRoot: w.repo, holdMs: DAY });
  const secondEntry = join(area.root, second.id);
  writeFileSync(join(secondEntry, "manifest.json"),
    JSON.stringify({ ...JSON.parse(readFileSync(join(secondEntry, "manifest.json"), "utf8")), state: "restoring" }));
  assert.deepEqual(await area.list(), [], "a restore in progress is never listed");

  // A failed repair keeps the restore open, untouched, for the next reconcile.
  failing.add("repair");
  assert.equal((await area.reconcile()).unrepaired, 1);
  assert.ok(existsSync(firstEntry), "the half-finished restore is kept");
  failing.delete("repair");
  const recovered = await area.reconcile();
  assert.equal(recovered.finishedRestores, 1);
  assert.equal(existsSync(firstEntry), false);
  assert.match(listed(), /attempt-restored-halfway\n/, "Git names the checkout where it is again");
  assert.equal(gitIn(back, "status", "--porcelain"), "", "a working, clean worktree");
  assert.deepEqual((await area.list()).map((item) => item.id), [second.id], "the restore that never moved is held again");
});

test("a restore Git refuses leaves the checkout held and restorable", async (t) => {
  const w = registeredWorld(t);
  const failing = new Set(["move"]);
  const area = gitHolding(w.dir, failing);
  const path = w.register("attempt-refused-restore");
  failing.delete("move");
  const held = await area.hold({ source: path, originalPath: path, kind: "checkout", class: "check-residue", repoRoot: w.repo, holdMs: DAY });
  failing.add("move");
  await assert.rejects(area.restore(held.id), /Git could not move the checkout back/);
  assert.deepEqual((await area.list()).map((item) => item.id), [held.id], "still held, with its files");
  failing.delete("move");
  await area.restore(held.id);
  assert.equal(gitIn(path, "status", "--porcelain"), "");
});

test("a held checkout Git will not remove is kept with its files and purged again later; a vanished repository lets it go", async (t) => {
  const w = registeredWorld(t);
  const failing = new Set<string>();
  const clock = { now: Date.now() };
  const area = gitHolding(w.dir, failing, clock);
  const path = w.register("attempt-purge-refused");
  const held = await area.hold({ source: path, originalPath: path, kind: "checkout", class: "check-residue", repoRoot: w.repo, holdMs: DAY });
  const entry = join(area.root, held.id);
  clock.now += 2 * DAY;
  failing.add("remove");
  assert.deepEqual(await area.purgeDue(), { count: 0, bytes: 0, failed: 1 });
  assert.ok(existsSync(join(entry, "content", ".git")), "nothing is deleted while Git still registers it");
  assert.equal(JSON.parse(readFileSync(join(entry, "manifest.json"), "utf8")).state, "purging");
  assert.match(gitIn(w.repo, "worktree", "list", "--porcelain"), /\/content\n/);
  // The sweep reports it, and keeps it, until Git can remove it.
  const sweep = sweepWorld(t, "on", { holding: area });
  const summary = await sweep.sweep.run("schedule");
  assert.ok(summary?.skipped.some((skip) => skip.needsOperator && /Git could not remove a held checkout's registration/.test(skip.reason)));
  assert.ok(existsSync(join(entry, "content", ".git")));
  failing.delete("remove");
  assert.equal((await area.reconcile([], { purge: () => true })).purged, 1);
  assert.doesNotMatch(gitIn(w.repo, "worktree", "list", "--porcelain"), /\/content\n/, "registration and files went together");

  // A repository that is gone took its registration with it: then the files may go without Git.
  const other = w.register("attempt-repo-gone");
  const orphaned = await area.hold({ source: other, originalPath: other, kind: "checkout", class: "check-residue", repoRoot: w.repo, holdMs: DAY });
  const orphanEntry = join(area.root, orphaned.id);
  const manifest = JSON.parse(readFileSync(join(orphanEntry, "manifest.json"), "utf8"));
  writeFileSync(join(orphanEntry, "manifest.json"), JSON.stringify({ ...manifest, repoRoot: join(w.dir, "deleted-repo") }));
  clock.now += 2 * DAY;
  failing.add("remove");
  assert.equal((await area.purgeDue()).count, 1);
  assert.equal(existsSync(orphanEntry), false);
});

test("a held checkout whose repository cannot be read is never purged without Git", async (t) => {
  const w = registeredWorld(t);
  const failing = new Set<string>();
  const clock = { now: Date.now() };
  const area = gitHolding(w.dir, failing, clock);
  const path = w.register("attempt-repo-unreadable");
  const held = await area.hold({ source: path, originalPath: path, kind: "checkout", class: "check-residue", repoRoot: w.repo, holdMs: DAY });
  const entry = join(area.root, held.id);
  // Its repository now sits behind a folder this process may not enter: lstat is denied, not "not found".
  const locked = join(w.dir, "locked");
  mkdirSync(locked);
  const manifest = JSON.parse(readFileSync(join(entry, "manifest.json"), "utf8"));
  writeFileSync(join(entry, "manifest.json"), JSON.stringify({ ...manifest, repoRoot: join(locked, "repo") }));
  chmodSync(locked, 0o000);
  try {
    clock.now += 2 * DAY;
    failing.add("remove");
    assert.deepEqual(await area.purgeDue(), { count: 0, bytes: 0, failed: 1 });
    assert.ok(existsSync(join(entry, "content", ".git")), "unknown is not absence: its files are kept");
  } finally {
    chmodSync(locked, 0o700);
  }
});

test("an interrupted purge is finished only when the sweep is On", async (t) => {
  for (const mode of ["dry-run", "off", "on"] as const) {
    const w = sweepWorld(t, mode);
    const entry = join(w.area.root, "1900000000000-ffffffff");
    mkdirSync(join(entry, "content"), { recursive: true });
    writeFileSync(join(entry, "content", "kept.txt"), "kept\n");
    writeFileSync(join(entry, "manifest.json"), JSON.stringify({
      version: 1, id: "1900000000000-ffffffff", kind: "folder", class: "leftover", originalPath: join(w.area.root, "..", "x"),
      source: join(w.area.root, "..", ".x"), heldAt: 1, purgeAt: 2, bytes: 1, state: "purging",
    }));
    await w.sweep.run("manual");
    assert.equal(existsSync(join(entry, "content", "kept.txt")), mode !== "on", mode);
  }
});

test("candidates are planned least recently tried first, so a blocked front never starves later leftovers", async (t) => {
  const entries = Array.from({ length: 4 }, (_, i) => ({
    id: `task/blocked-${i}`, root: "task" as const, name: `blocked-${i}`, path: `/s/worktrees/blocked-${i}`, kind: "residue" as const,
    repository: null, diskBytes: 0, removable: true, note: null,
  }));
  const view: WorktreeLeftoversView = {
    roots: { task: "complete", check: "complete" }, owned: 0, bytes: 0, unmeasured: 0, entries,
    registrations: [{ id: "r-late", repository: "/r", name: "late", path: "/elsewhere/late", removable: true, note: null }],
    emptyOrdinals: [{ poolId: "p", ordinal: 9, path: "/s/pools/p/9" }],
  };
  const first = planLeftovers(view, "/s/check-worktrees", new SweepTallies(), 2);
  assert.deepEqual(first.map((plan) => planKey(plan.request)), ["leftover:task/blocked-0", "leftover:task/blocked-1"]);
  const later = planLeftovers(view, "/s/check-worktrees", new SweepTallies(), 2, new Map(first.map((plan) => [planKey(plan.request), 1])));
  assert.deepEqual(later.map((plan) => planKey(plan.request)), ["leftover:task/blocked-2", "leftover:task/blocked-3"]);
  const last = planLeftovers(view, "/s/check-worktrees", new SweepTallies(), 2,
    new Map(entries.map((entry, i) => [`leftover:${entry.id}`, i < 2 ? 1 : 2])));
  assert.deepEqual(last.map((plan) => planKey(plan.request)), ["registration:r-late", "ordinals:p"],
    "the registration and the empty pool folder behind a blocked front still get their turn");

  // Through the sweep: what it skipped once is planned behind the others next time.
  const tried: string[] = [];
  const w = sweepWorld(t, "on", {
    leftovers: async () => view,
    runLeftover: async (request) => {
      tried.push(planKey(request));
      return { kind: "skipped", reasons: ["it holds files no commit holds"], targets: [], needsOperator: true };
    },
  });
  await w.sweep.run("schedule");
  const firstOrder = [...tried];
  tried.length = 0;
  await w.sweep.run("schedule");
  assert.deepEqual(tried, firstOrder, "everything was skipped, so the order holds and every candidate is still tried");
  assert.equal(firstOrder.length, 6);
});

test("a registered check worktree a check lease starts naming is no longer an ownerless leftover", async (t) => {
  const w = registeredWorld(t);
  const path = w.register("attempt-owned");
  w.tasks.push({ id: "attempt-owned", repoRoot: w.repo, worktreePath: path, provider: "git", branch: null,
    worktreeLeaseId: null, baseSha: null, extraRepos: [] } as unknown as Task);
  const outcome = await w.run(path);
  assert.equal(outcome.kind, "skipped");
  assert.match(outcome.kind === "skipped" ? outcome.reasons[0]! : "", /no longer an ownerless registered leftover/);
  assert.ok(existsSync(path));
});

test("a clean orphaned checkout is held whole and restores intact", async (t) => {
  const w = leftoverWorld(t);
  const path = w.orphan("task-clean");
  const outcome = await w.operations.automaticLeftover({ action: "removeLeftovers", entries: ["task/task-clean"] }, w.disposal);
  assert.equal(outcome.kind, "acted");
  assert.equal(existsSync(path), false);
  const [held] = await w.area.list();
  assert.equal(held?.originalPath, path);
  await w.area.restore(held!.id);
  assert.equal(readFileSync(join(path, "README.md"), "utf8"), "hello\n");
});

test("an automatic removal waits behind an operator's queued cleanup of the same folder and does not repeat it", async (t) => {
  const w = leftoverWorld(t);
  overrideFeatureFlag(t, LEFTOVER_CHECKOUTS_FLAG_ID, true);
  const residue = join(w.checksRoot, "attempt-shared");
  mkdirSync(join(residue, "observability"), { recursive: true });
  utimesSync(residue, HOUR_AGO, HOUR_AGO);
  const preview = await w.operations.preview({ action: "removeLeftovers", entries: ["check/attempt-shared"] });
  assert.deepEqual(preview.blockers, []);
  const submitted = w.operations.submit(preview.token, []);
  assert.equal(submitted.ok, true);
  // Asked while the operator's removal is queued: it runs after it, on the same queue.
  const automatic = await w.operations.automaticLeftover({ action: "removeLeftovers", entries: ["check/attempt-shared"] }, w.disposal);
  assert.equal(automatic.kind, "skipped");
  assert.match(automatic.kind === "skipped" ? automatic.reasons[0]! : "", /no longer an ownerless leftover/);
  assert.equal(existsSync(residue), false, "the operator's removal ran");
  assert.deepEqual(await w.area.list(), [], "and the sweep held nothing in its place");
});

test("a folder set aside before the holding manifest existed gets its own name back", async (t) => {
  const dir = root(t, "holding-aside-");
  const area = holding(dir);
  const worktrees = join(dir, "worktrees");
  const aside = join(worktrees, ".task-a.leftover-0b9e3f4a-1c2d-4e5f-8a9b-0c1d2e3f4a5b");
  mkdirSync(aside, { recursive: true });
  writeFileSync(join(aside, "kept.txt"), "kept\n");
  // A second one whose name is already taken again stays where it is.
  const taken = join(worktrees, ".task-b.leftover-1b9e3f4a-1c2d-4e5f-8a9b-0c1d2e3f4a5b");
  mkdirSync(taken);
  mkdirSync(join(worktrees, "task-b"));
  assert.deepEqual(await area.reconcile([worktrees]), { restored: 0, completed: 0, purged: 0, unhidden: 1, unrepaired: 0, finishedRestores: 0, unpurged: 0 });
  assert.equal(readFileSync(join(worktrees, "task-a", "kept.txt"), "utf8"), "kept\n");
  assert.ok(existsSync(taken), "never renamed over a folder that took the name meanwhile");
  assert.deepEqual((await area.reconcile([worktrees])).unhidden, 0, "idempotent");
});

test("a finished task's Git checkout is held with its registration, restores through Git, and purges through Git", async (t) => {
  const dir = root(t, "holding-checkout-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  seedGitRepo(repo, { files: { "README.md": "hello\n" } });
  const checkout = join(dir, "worktrees", "task-done");
  mkdirSync(join(dir, "worktrees"));
  gitIn(repo, "worktree", "add", "-b", "harness/task-done", checkout);
  const clock = { now: 1_900_000_000_000 };
  const area = new WorktreeHolding({
    root: join(dir, "holding"), now: () => clock.now, remove: async (path) => rmSync(path, { recursive: true }), measure: async () => 1,
    git: async (cwd, args) => {
      try {
        execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
        return { ok: true, detail: "" };
      } catch (error) {
        return { ok: false, detail: String(error) };
      }
    },
  });
  const listed = () => gitIn(repo, "worktree", "list", "--porcelain");
  const held = await area.hold({ source: checkout, originalPath: checkout, kind: "checkout", class: "task-checkout", repoRoot: repo, holdMs: 3 * DAY });
  assert.equal(existsSync(checkout), false);
  assert.match(listed(), /\/holding\/[^/\n]+\/content\n/, "Git still knows the held checkout, so nothing reads it as dead");
  await area.restore(held.id);
  assert.equal(gitIn(checkout, "status", "--porcelain"), "", "the restored checkout is a working, clean worktree");
  assert.equal(gitIn(checkout, "branch", "--show-current"), "harness/task-done");

  await area.hold({ source: checkout, originalPath: checkout, kind: "checkout", class: "task-checkout", repoRoot: repo, holdMs: 3 * DAY });
  clock.now += 4 * DAY;
  assert.equal((await area.purgeDue()).count, 1);
  assert.doesNotMatch(listed(), /\/holding\/[^/\n]+\/content/, "the purge took the registration with the files");
  assert.match(gitIn(repo, "branch", "--list", "harness/task-done"), /harness\/task-done/, "the branch is kept, as retention keeps it");
});

test("Dry run reports a removable leftover and moves nothing", async (t) => {
  const w = leftoverWorld(t);
  const path = w.orphan("task-dry");
  const outcome = await w.operations.automaticLeftover({ action: "removeLeftovers", entries: ["task/task-dry"] }, null);
  assert.deepEqual(outcome, { kind: "would-act", targets: [{ id: "task/task-dry", path }] });
  assert.ok(existsSync(path));
  assert.deepEqual(await w.area.list(), []);
});

test("a recently changed folder is skipped with its reason, never removed", async (t) => {
  const w = leftoverWorld(t);
  const fresh = join(w.checksRoot, "attempt-fresh");
  mkdirSync(fresh);
  const tallies = new SweepTallies();
  const planned = planLeftovers(await w.leftovers.inventory(), w.checksRoot, tallies);
  assert.deepEqual(planned, []);
  assert.deepEqual(tallies.skipped().map((skip) => [skip.class, skip.needsOperator]), [["check-residue", false]]);
  assert.match(tallies.skipped()[0]!.reason, /last ten minutes/);
  assert.ok(existsSync(fresh));
});

test("an occupied folder, or one whose occupancy is unknown, is skipped and left in place", async (t) => {
  const w = leftoverWorld(t);
  const path = w.orphan("task-busy");
  w.occupy(async (paths) => new Map(paths.map((p): [string, WorktreeOccupancy] =>
    [p, { status: "known", occupants: [{ pid: 4242, command: "vim", kind: "cwd" } as never] }])));
  const busy = await w.operations.automaticLeftover({ action: "removeLeftovers", entries: ["task/task-busy"] }, w.disposal);
  assert.equal(busy.kind, "skipped");
  w.occupy(async (paths) => new Map(paths.map((p): [string, WorktreeOccupancy] => [p, { status: "unknown", reason: "lsof failed" }])));
  const unknown = await w.operations.automaticLeftover({ action: "removeLeftovers", entries: ["task/task-busy"] }, w.disposal);
  assert.deepEqual(unknown.kind === "skipped" && unknown.reasons, ["lsof failed"]);
  // Unknown occupancy proves nothing; a known occupant is a completed refusal.
  assert.equal(unknown.kind === "skipped" && unknown.inconclusive, true);
  assert.equal(busy.kind === "skipped" && busy.inconclusive, undefined);
  assert.ok(existsSync(path));
  assert.deepEqual(await w.area.list(), []);
});

test("a dispatch that claims the folder after the preview refuses the removal and puts it back", async (t) => {
  const w = leftoverWorld(t);
  const path = w.orphan("task-raced");
  let calls = 0;
  // The preview reads occupancy once; the removal reads it again after the folder is set aside.
  // A task starts naming the path right between the two, as a dispatch would.
  w.occupy(async (paths) => {
    calls += 1;
    if (calls === 2) w.tasks.push({ id: "task-raced", repoRoot: w.repo, worktreePath: path, provider: "git", branch: null,
      worktreeLeaseId: null, baseSha: null, extraRepos: [] } as unknown as Task);
    return idle(paths);
  });
  const outcome = await w.operations.automaticLeftover({ action: "removeLeftovers", entries: ["task/task-raced"] }, w.disposal);
  assert.equal(outcome.kind, "skipped");
  assert.match(outcome.kind === "skipped" ? outcome.reasons[0]! : "", /now owned by a task/);
  assert.ok(existsSync(join(path, "README.md")), "the checkout is back under its own name");
  assert.deepEqual(await w.area.list(), []);
});

test("a leftover holding a link that escapes it is skipped, and its target is never touched", async (t) => {
  const w = leftoverWorld(t);
  const outside = join(w.dir, "outside.txt");
  writeFileSync(outside, "operator data\n");
  const residue = join(w.checksRoot, "attempt-link");
  mkdirSync(join(residue, ".evidence", "bin"), { recursive: true });
  writeFileSync(join(residue, "out.log"), "log\n");
  symlinkSync(outside, join(residue, "escape"));
  utimesSync(residue, HOUR_AGO, HOUR_AGO);
  const outcome = await w.operations.automaticLeftover({ action: "removeLeftovers", entries: ["check/attempt-link"] }, w.disposal);
  assert.equal(outcome.kind, "skipped");
  assert.ok(existsSync(join(residue, "escape")));
  assert.equal(readFileSync(outside, "utf8"), "operator data\n");
});

test("a dead registration is held, and restoring it brings its administrative folder back", async (t) => {
  const w = leftoverWorld(t);
  const gone = join(w.dir, "elsewhere", "gone");
  gitIn(w.repo, "worktree", "add", "--detach", gone);
  rmSync(join(w.dir, "elsewhere"), { recursive: true });
  const registration = (await w.leftovers.inventory()).registrations.find((entry) => entry.path === gone)!;
  const admin = join(realpathSync(join(w.repo, ".git")), "worktrees", "gone");
  const outcome = await w.operations.automaticLeftover({ action: "pruneRegistrations", registrationIds: [registration.id] }, w.disposal);
  assert.equal(outcome.kind, "acted");
  assert.equal(existsSync(admin), false);
  const [held] = await w.area.list();
  assert.equal(held?.kind, "registration");
  await w.area.restore(held!.id);
  assert.ok(existsSync(join(admin, "gitdir")));
});

// ---- what the sweep acts on, and what it skips ---------------------------------------------------

function task(id: string, over: Partial<Task> = {}): Task {
  return {
    id, title: `Task ${id}`, status: "done", sessionId: null, repoRoot: "/repo", worktreePath: `/state/worktrees/${id}`, provider: "git",
    branch: `harness/${id}`, worktreeLeaseId: null, baseSha: null, extraRepos: [], homeName: null, ...over,
  } as unknown as Task;
}

function row(taskId: string, over: Partial<TaskWorktreeRetentionRow> = {}): TaskWorktreeRetentionRow {
  return {
    taskId, generation: "g", fingerprint: "f", lastChangedAt: 0, unownedSince: 1, observedAt: 1, cleanupDueAt: 10,
    cleanupState: "observing", claimToken: null, claimedAt: null, lastAttemptAt: null, retryAt: null, lastError: null, updatedAt: 1, ...over,
  };
}

function slot(id: string, over: Partial<WorktreeSlotRow> = {}): WorktreeSlotRow {
  return {
    id, poolId: "pool", ordinal: 1, path: `/state/worktree-pools/pool/${id}/repo`, state: "leased",
    activeLeaseId: `lease-${id}`, activeOwnerKind: "task", activeOwnerKey: null, quarantineCategory: null, quarantineReason: null, ...over,
  } as unknown as WorktreeSlotRow;
}

function facts(over: Partial<SweepFacts>): SweepFacts {
  return {
    now: 100, tasks: [], retention: [], slots: [], liveSessions: [], reclaimed: [],
    reportOnlyEligible: "report only: checkout passed read-only eligibility checks", sizes: new Map(), ...over,
  };
}

test("finished checkouts are counted when returned, and skipped with the reason retention recorded", () => {
  const tallies = new SweepTallies();
  const pool = task("pooled", { provider: "mission", worktreeLeaseId: "lease-p" });
  classifyOwnedCheckouts(facts({
    tasks: [task("returned"), task("dirty"), task("unpushed"), task("recent"), task("live"), pool, task("eligible")],
    retention: [
      row("dirty", { lastError: "checkout has tracked changes" }),
      row("unpushed", { lastError: "HEAD is not published to origin (unpublished commits)" }),
      row("recent", { cleanupDueAt: 500 }),
      row("live", { lastError: "a tracked session still uses a checkout", unownedSince: null, cleanupDueAt: 0 }),
      row("pooled", { lastError: "a process still uses a checkout" }),
      row("eligible", { lastError: "report only: checkout passed read-only eligibility checks" }),
    ],
    reclaimed: [{ taskId: "returned", poolOnly: false }],
    sizes: new Map([["returned", 5_000_000]]),
  }), tallies, "on");
  assert.deepEqual(tallies.reclaimed["task-checkout"], { count: 1, bytes: 5_000_000 });
  assert.deepEqual(tallies.reclaimed["pool-lease"], { count: 0, bytes: 0 });
  const skips = Object.fromEntries(tallies.skipped().map((skip) => [skip.reason, [skip.class, skip.needsOperator]]));
  assert.deepEqual(skips["checkout has tracked changes"], ["task-checkout", true]);
  assert.deepEqual(skips["HEAD is not published to origin (unpublished commits)"], ["task-checkout", true]);
  assert.deepEqual(skips["its retention window has not passed"], ["task-checkout", false]);
  assert.deepEqual(skips["a tracked session still uses a checkout"], ["task-checkout", false]);
  assert.deepEqual(skips["a process still uses a checkout"], ["pool-lease", false]);
  assert.equal(skips["report only: checkout passed read-only eligibility checks"], undefined, "eligible is not a skip");

  const dry = new SweepTallies();
  classifyOwnedCheckouts(facts({ tasks: [task("eligible")], retention: [row("eligible", { lastError: "report only: checkout passed read-only eligibility checks" })] }), dry, "dry-run");
  assert.equal(dry.reclaimed["task-checkout"].count, 1, "Dry run counts what On would return");
});

test("a lease is reported when its task is gone, a candidate when its running task has no session, never when a session works in it", () => {
  const tallies = new SweepTallies();
  const quarantine = classifyOwnedCheckouts(facts({
    tasks: [task("running", { status: "running", sessionId: "s-gone" }), task("working", { status: "running", sessionId: "s-live" }),
      task("cwd", { status: "running", sessionId: null })],
    slots: [
      slot("orphan", { activeOwnerKey: "deleted-task:0" }),
      slot("running", { activeOwnerKey: "running:0" }),
      slot("working", { activeOwnerKey: "working:0" }),
      slot("cwd", { activeOwnerKey: "cwd:0" }),
      slot("q-state", { state: "quarantined", activeLeaseId: null, quarantineCategory: "state", quarantineReason: "Symlink escapes checkout: .evidence/bin/pnpm" }),
      slot("q-observation", { state: "quarantined", activeLeaseId: null, quarantineCategory: "observation", quarantineReason: "occupied" }),
    ],
    liveSessions: [{ id: "s-live", cwd: "/elsewhere" }, { id: "s-other", cwd: "/state/worktree-pools/pool/cwd/repo/src" }],
  }), tallies, "on");
  const reasons = tallies.skipped().map((skip) => [skip.reason, skip.needsOperator]);
  assert.deepEqual(reasons, [
    ["its owning task no longer exists; Return it in Settings > Worktrees", true],
    ["quarantined, needs you in Settings > Worktrees: Symlink escapes checkout: .evidence/bin/pnpm", true],
    ["quarantined until Reconcile re-proves it", false],
  ]);
  assert.deepEqual(quarantine.quarantined, { total: 2, needsOperator: 1 });
  assert.deepEqual(quarantine.departed, ["running"], "only the task no live session works in is a departure candidate");
});

test("reasons are stored without absolute paths", () => {
  assert.equal(sanitizeReason("/Users/me/.mission-control/worktrees/x: is in use by 2 process(es)"), "…: is in use by 2 process(es)");
  assert.equal(sanitizeReason("could not read (/tmp/a b)"), "could not read (… b)");
});

test("leftovers become one request each, and unremovable ones are skipped with the inventory's note", () => {
  const view: WorktreeLeftoversView = {
    roots: { task: "complete", check: "truncated" }, owned: 3,
    entries: [
      { id: "task/a", root: "task", name: "a", path: "/s/worktrees/a", kind: "orphaned", repository: "/r", diskBytes: 100, removable: true, note: null },
      { id: "check/b", root: "check", name: "b", path: "/s/check-worktrees/b", kind: "empty", repository: null, diskBytes: 0, removable: true, note: null },
      { id: "task/c", root: "task", name: "c", path: "/s/worktrees/c", kind: "registered", repository: "/r", diskBytes: null, removable: false, note: "Git still lists it" },
    ],
    registrations: [
      { id: "r1", repository: "/r", name: "d", path: "/s/check-worktrees/d", removable: true, note: null },
      { id: "r2", repository: "/r", name: "e", path: "/elsewhere/e", removable: false, note: "a slot still names it" },
    ],
    emptyOrdinals: [{ poolId: "p", ordinal: 7, path: "/s/pools/p/7" }, { poolId: "p", ordinal: 8, path: "/s/pools/p/8" }],
    bytes: 100, unmeasured: 0,
  };
  const tallies = new SweepTallies();
  const planned = planLeftovers(view, "/s/check-worktrees", tallies);
  assert.deepEqual(planned.map((entry) => [entry.class, entry.request]), [
    ["leftover", { action: "removeLeftovers", entries: ["task/a"] }],
    ["check-residue", { action: "removeLeftovers", entries: ["check/b"] }],
    ["check-residue", { action: "pruneRegistrations", registrationIds: ["r1"] }],
    ["leftover", { action: "removeEmptyOrdinals", poolId: "p" }],
  ]);
  assert.deepEqual(tallies.skipped().map((skip) => [skip.class, skip.reason, skip.needsOperator]), [
    ["leftover", "a slot still names it", false],
    ["check-residue", "more folders than one listing holds; the rest wait for a later sweep", false],
  ]);
  assert.equal(planLeftovers(view, "/s/check-worktrees", new SweepTallies(), 2).length, 2, "one sweep is bounded");
  assert.deepEqual(planRegisteredLeftovers(view), [{ class: "leftover", entry: { id: "task/c", path: "/s/worktrees/c", diskBytes: null } }],
    "a checkout Git still registers is planned for its own proofs, not skipped");
});

// ---- the sweep ---------------------------------------------------------------------------------

function sweepWorld(t: TestContext, mode: "on" | "dry-run" | "off", over: Partial<WorktreeSweepDeps> = {}) {
  const dir = root(t, "sweep-");
  const area = holding(dir);
  let state: SweepState = SweepStateSchema.parse({});
  const runs: Array<{ request: unknown; acting: boolean }> = [];
  const scheduled: Array<{ run: () => void; ms: number }> = [];
  const leftover = join(dir, "worktrees", "left");
  mkdirSync(leftover, { recursive: true });
  const deps: WorktreeSweepDeps = {
    enabled: () => true,
    config: () => ({ mode, holdDays: 3, pauseRetention: false }),
    now: () => 1_900_000_000_000,
    facts: () => ({
      tasks: [task("dirty")], retention: [row("dirty", { lastError: "checkout has tracked changes" })],
      slots: [], liveSessions: [], reportOnlyEligible: "x",
    }),
    checkRoot: join(dir, "check-worktrees"),
    leftovers: async () => ({
      roots: { task: "complete", check: "complete" }, owned: 0, bytes: 0, unmeasured: 0, registrations: [], emptyOrdinals: [],
      entries: [{ id: "task/left", root: "task", name: "left", path: leftover, kind: "residue", repository: null, diskBytes: 9, removable: true, note: null }],
    }),
    runLeftover: async (request, disposal) => {
      runs.push({ request, acting: disposal !== null });
      if (!disposal) return { kind: "would-act", targets: [{ id: "task/left", path: leftover }] };
      await disposal(leftover, leftover, "folder");
      return { kind: "acted", targets: [{ id: "task/left", path: leftover }] };
    },
    holding: area,
    measure: async () => 1,
    readState: () => state,
    writeState: (next) => { state = next; },
    changed: () => {},
    departedBlocker: () => "the task's session is still tracked",
    settleDeparted: () => "the task's session is still tracked",
    exclusive: (work) => work(),
    runRegistered: async () => ({ kind: "skipped", reasons: ["not expected"], targets: [] }),
    setAsideRoots: [],
    schedule: (run, ms) => { scheduled.push({ run, ms }); return () => {}; },
    ...over,
  };
  return { sweep: new WorktreeSweep(deps), state: () => state, runs, area, leftover, scheduled };
}

test("every held entry is reachable a page at a time, newest first, past the view's first page", async (t) => {
  const clock = { now: 1_900_000_000_000 };
  const dir = root(t, "held-pages-");
  const area = holding(dir, clock);
  const { sweep } = sweepWorld(t, "on", { now: () => clock.now, holding: area });
  const total = HELD_PAGE_SIZE * 2 + 7;
  for (let i = 0; i < total; i += 1) {
    const folder = join(dir, "worktrees", `left-${i}`);
    mkdirSync(folder, { recursive: true });
    clock.now += 1000;
    await area.hold({ source: folder, originalPath: folder, kind: "folder", class: "leftover", holdMs: 3 * DAY });
  }
  const view = await sweep.view();
  assert.equal(view.held.length, HELD_PAGE_SIZE, "the view carries the newest page");
  assert.equal(view.heldTotal.count, total, "and counts them all");
  const seen = [...view.held];
  for (let offset = view.held.length; offset < total; offset += HELD_PAGE_SIZE) {
    const page = await sweep.heldPage(offset);
    assert.equal(page.total, total);
    assert.equal(page.offset, offset);
    seen.push(...page.items);
  }
  assert.equal(seen.length, total);
  assert.equal(new Set(seen.map((item) => item.id)).size, total, "no entry twice, none missed");
  assert.deepEqual(seen.map((item) => item.heldAt), seen.map((item) => item.heldAt).sort((a, b) => b - a), "newest first");
  const oldest = seen.at(-1)!;
  assert.equal(oldest.originalPath, join(dir, "worktrees", "left-0"));
  await sweep.restore(oldest.id);
  assert.equal(existsSync(oldest.originalPath), true, "the oldest entry, beyond every first page, restores");
  assert.equal((await sweep.heldPage(0, total)).total, total - 1);
  assert.deepEqual((await sweep.heldPage(total)).items, [], "a page past the end is empty");
});

test("On holds the leftover, records the summary and projects live attention", async (t) => {
  const w = sweepWorld(t, "on");
  const summary = await w.sweep.run("task-end");
  assert.equal(summary?.reclaimed.leftover.count, 1);
  assert.equal(summary?.reclaimed.leftover.bytes, 4096, "the size the holding area measured as it took the folder");
  assert.equal(existsSync(w.leftover), false);
  assert.equal((await w.area.list()).length, 1);
  assert.equal(w.state().runs.length, 1);
  assert.equal(w.state().attention.issues.length, 1);
  assert.match(w.state().attention.issues[0]!.reason, /checkout has tracked changes/);
  await w.sweep.run("schedule");
  const view = await w.sweep.view();
  assert.equal(view.last?.trigger, "schedule");
  assert.equal(view.heldTotal.count, 1);
});

test("Dry run proves and reports without moving or purging; Off runs nothing", async (t) => {
  const dry = sweepWorld(t, "dry-run");
  const summary = await dry.sweep.run("manual");
  assert.equal(summary?.mode, "dry-run");
  assert.equal(summary?.reclaimed.leftover.count, 1, "what On would do");
  assert.ok(existsSync(dry.leftover));
  assert.deepEqual(dry.runs.map((run) => run.acting), [false]);

  const off = sweepWorld(t, "off");
  assert.equal(await off.sweep.run("schedule"), null);
  assert.deepEqual(off.runs, []);
  assert.ok(existsSync(off.leftover));
});

test("triggers that arrive during a sweep are coalesced into one follow-up", async (t) => {
  const w = sweepWorld(t, "dry-run");
  const first = w.sweep.run("task-end");
  const joined = [w.sweep.run("task-end"), w.sweep.run("task-end"), w.sweep.run("schedule")];
  assert.equal(await joined[0], await first, "a trigger during a sweep joins it");
  await first;
  await new Promise((resolve) => setTimeout(resolve, 50));
  await w.sweep.run("manual");
  assert.equal(w.state().runs.length, 3, "the first, one coalesced follow-up, and the manual run");
});

test("a task ending just after a sweep is deferred to the minute's end, never dropped, unless a return needs counting now", async (t) => {
  const w = sweepWorld(t, "dry-run");
  await w.sweep.run("schedule");
  assert.equal(await w.sweep.run("task-end"), null, "inside the minute it does not run at once");
  assert.equal(await w.sweep.run("task-end"), null);
  assert.equal(w.state().runs.length, 1);
  assert.equal(w.scheduled.length, 1, "a burst defers exactly one sweep");
  assert.equal(w.scheduled[0]!.ms, 60_000);
  const counted = await w.sweep.run("task-end", [{ taskId: "returned", poolOnly: true }]);
  assert.equal(counted?.reclaimed["pool-lease"].count, 1, "a return is never dropped from the summary");
  const running = w.sweep.run("manual");
  void w.sweep.run("task-end", [{ taskId: "late", poolOnly: false }]);
  await running;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(w.state().runs.at(-1)?.reclaimed["task-checkout"].count, 1, "a return reported during a sweep is counted by the next");
});

test("the deferred task-end sweep runs when the minute is up", async (t) => {
  const clock = { now: 1_900_000_000_000 };
  const w = sweepWorld(t, "dry-run", { now: () => clock.now });
  await w.sweep.run("schedule");
  clock.now += 5_000;
  assert.equal(await w.sweep.run("task-end"), null);
  assert.equal(w.scheduled[0]!.ms, 55_000, "deferred to exactly the minute's end");
  clock.now += 55_000;
  w.scheduled[0]!.run();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(w.state().runs.length, 2, "the task end got its sweep");
  assert.equal(w.state().runs.at(-1)?.trigger, "task-end");
});

// ---- a lease whose session is provably gone --------------------------------------------------

function departedFacts() {
  return () => ({
    tasks: [task("gone", { status: "running", sessionId: "s-gone" }), task("unproved", { status: "running", sessionId: "s-lingering" })],
    retention: [], liveSessions: [], reportOnlyEligible: "x",
    slots: [slot("gone", { activeOwnerKey: "gone:0" }), slot("unproved", { activeOwnerKey: "unproved:0" })],
  });
}

test("a running task whose session is provably gone is settled through its owner, only in On, and only when proved", async (t) => {
  const settled: string[] = [];
  const blockers = new Map<string, string | null>([["gone", null], ["unproved", "the task's session is still tracked"]]);
  const deps = {
    facts: departedFacts(),
    departedBlocker: (id: string) => blockers.has(id) ? blockers.get(id)! : "unknown",
    settleDeparted: (id: string) => { settled.push(id); return null; },
  };
  const on = await sweepWorld(t, "on", deps).sweep.run("schedule");
  assert.deepEqual(settled, ["gone"], "the unproved one is never settled");
  const reasons = Object.fromEntries(on!.skipped.filter((skip) => skip.class === "pool-lease").map((skip) => [skip.reason, skip.needsOperator]));
  assert.equal(reasons["its task's session is gone, so the task was settled; retention returns the slot once it is proved clean and published"], false);
  // Waiting, not "needs you": an unproved departure resolves on its own or through session removal.
  assert.equal(reasons["its task is still running with no live session in it, and its departure is not proved: the task's session is still tracked"], false);

  settled.length = 0;
  const dry = await sweepWorld(t, "dry-run", deps).sweep.run("manual");
  assert.deepEqual(settled, [], "Dry run settles nothing");
  assert.ok(dry!.skipped.some((skip) => skip.reason === "its task's session is gone; On settles the task so retention can return the slot"));
});

// ---- the daily summary ---------------------------------------------------------------------------

test("however many batches stay blocked, every candidate behind them is tried within ceil(n / limit) sweeps", async (t) => {
  // 200 leftovers that always fail a later proof, then one that would succeed.
  const blocked = Array.from({ length: 200 }, (_, i) => ({
    id: `task/blocked-${String(i).padStart(3, "0")}`, root: "task" as const, name: `blocked-${i}`, path: `/s/worktrees/blocked-${i}`,
    kind: "residue" as const, repository: null, diskBytes: 0, removable: true, note: null,
  }));
  const eligible = { ...blocked[0]!, id: "task/eligible", name: "eligible", path: "/s/worktrees/eligible" };
  const view: WorktreeLeftoversView = {
    roots: { task: "complete", check: "complete" }, owned: 0, bytes: 0, unmeasured: 0, entries: [...blocked, eligible], registrations: [], emptyOrdinals: [],
  };
  const tried: string[] = [];
  const w = sweepWorld(t, "on", {
    leftovers: async () => view,
    runLeftover: async (request) => {
      const key = planKey(request);
      tried.push(key);
      return key === "leftover:task/eligible"
        ? { kind: "would-act", targets: [] }
        : { kind: "skipped", reasons: ["it holds files no commit holds"], targets: [], needsOperator: true };
    },
  });
  const sweeps = Math.ceil(201 / 64);
  for (let i = 0; i < sweeps; i += 1) await w.sweep.run("schedule");
  assert.ok(tried.includes("leftover:task/eligible"), `tried within ${sweeps} sweeps`);
  assert.equal(new Set(tried).size, 201, "every candidate got a turn, none twice before all once");
  assert.equal(tried.indexOf("leftover:task/eligible"), 200, "the last one was reached on the round's last turn");
});

const HOUR = 60 * 60 * 1000;
function finishedSweep(finishedAt: number, mode: "on" | "dry-run", count: number) {
  const reclaimed = emptyClassTally();
  reclaimed.leftover = { count, bytes: count * 1024 };
  return { startedAt: finishedAt - 1, finishedAt, trigger: "schedule" as const, mode, reclaimed,
    purged: { count: 1, bytes: 10 }, skipped: [], quarantined: { total: 0, needsOperator: 0 }, errors: [] };
}

test("the daily summary rolls up the last 24 hours, and a Dry run reclaims nothing in it", () => {
  const now = 1_900_000_000_000;
  const recent = [
    finishedSweep(now - 25 * HOUR, "on", 7), // a day and an hour ago: out
    finishedSweep(now - 60_000, "on", 2),
    finishedSweep(now - 30_000, "dry-run", 5),
    finishedSweep(now, "on", 1),
  ].reduce(recordSweep, [] as SweepRecord[]);
  assert.deepEqual(sweepDay(recent, now), { sweeps: 3, reclaimed: { count: 3, bytes: 3 * 1024 }, purged: { count: 2, bytes: 20 } });
});

test("the daily window is exactly 24 hours: a sweep one millisecond inside counts, one at the cutoff does not", () => {
  // 12:59 on the second day. A sweep at 12:59:30 the day before is under 24 hours old, yet an
  // hourly window starting at 13:00 the day before dropped it with the rest of its hour.
  const now = Date.UTC(2026, 11, 15, 12, 59);
  const recent = [
    finishedSweep(now - DAY - 1, "on", 100), // just past the cutoff
    finishedSweep(now - DAY, "on", 50), // exactly 24 hours ago: out
    finishedSweep(now - DAY + 1, "on", 4), // one millisecond inside
    finishedSweep(Date.UTC(2026, 11, 14, 12, 59, 30), "on", 2), // 23 h 59 min 30 s ago
    finishedSweep(now - 1, "on", 1),
  ].reduce(recordSweep, [] as SweepRecord[]);
  assert.deepEqual(sweepDay(recent, now), { sweeps: 3, reclaimed: { count: 7, bytes: 7 * 1024 }, purged: { count: 3, bytes: 30 } });
  // A millisecond later the oldest one inside leaves too.
  assert.deepEqual(sweepDay(recent, now + 1), { sweeps: 2, reclaimed: { count: 3, bytes: 3 * 1024 }, purged: { count: 2, bytes: 20 } });
  // Recording drops what can no longer count, and keeps what still can.
  assert.deepEqual(recordSweep(recent, finishedSweep(now, "dry-run", 9)).map((record) => record.at),
    [now - DAY + 1, Date.UTC(2026, 11, 14, 12, 59, 30), now - 1, now]);
});

test("past the record limit the oldest sweeps fold forward, so none still inside the day is dropped", () => {
  const start = 1_900_000_000_000;
  let recent: SweepRecord[] = [];
  for (let i = 0; i < SWEEP_RECORD_LIMIT + 10; i += 1) recent = recordSweep(recent, finishedSweep(start + i * 1000, "on", 1));
  assert.equal(recent.length, SWEEP_RECORD_LIMIT, "the state stays bounded");
  const now = start + (SWEEP_RECORD_LIMIT + 9) * 1000;
  const day = sweepDay(recent, now);
  assert.equal(day.sweeps, SWEEP_RECORD_LIMIT + 10, "every sweep inside the day is still counted");
  assert.equal(day.reclaimed.count, SWEEP_RECORD_LIMIT + 10);
  assert.equal(recent[0]!.sweeps, 11, "the oldest eleven share one record");
  assert.equal(SweepStateSchema.safeParse({ recent }).success, true, "and the bounded state still parses");
});

test("sweep state that does not parse reads as no history instead of failing the sweep", () => {
  const empty = { runs: [], recent: [], restored: [], noticeDigest: null, legacyEvidenceDrain: null, attention: EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE };
  assert.deepEqual(readSweepState({ hours: [{ hour: 1 }] }), empty);
  assert.deepEqual(readSweepState(undefined), empty);
  // Pre-Phase-3 saved state without `legacyEvidenceDrain` defaults safely to null.
  assert.equal(readSweepState({ runs: [], recent: [], restored: [], noticeDigest: "ok" }).legacyEvidenceDrain, null);
});

test("a day's totals count every sweep, even past the run summaries the history keeps", async (t) => {
  // A sweep after every task end can run far more often than 64 summaries cover.
  const clock = { now: 1_900_000_000_000 };
  const w = sweepWorld(t, "on", { now: () => clock.now });
  for (let i = 0; i < 100; i += 1) {
    clock.now += 61_000;
    await w.sweep.run("manual");
  }
  assert.equal(w.state().runs.length, 64, "the detailed history stays bounded");
  const view = await w.sweep.view();
  assert.equal(view.day.sweeps, 100, "and the day's figure still counts all 100");
  assert.equal(view.day.reclaimed.count, 1, "the first sweep's reclaim still counts, though its summary rolled out of the history");
});

// ---- task worktree retention keeps its own policy --------------------------------------------

test("legacy retention preferences keep their effective state and explicit pauses survive settings restore", (t) => {
  const entry = APP_CONFIG_ENTRIES.worktrees;
  const previous = getAppConfig(entry);
  t.after(() => previous ? setAppConfig(entry, previous) : deleteAppConfig(entry));
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, true);
  const defaults = getWorktreesConfig();
  const legacyOn = { ...defaults, automaticCleanup: { mode: "on", holdDays: 9, pauseRetention: true } } as const;
  setAppConfig(entry, legacyOn);
  const legacyBackup = settingPayloadForEntry(entry, logicalConfigValue(entry));
  assert.deepEqual(getWorktreesConfig().automaticCleanup, { mode: "on", holdDays: 9, pauseRetention: false });
  assert.equal(worktreeCleanupReportOnly(""), false);
  setWorktreesConfig({ automaticCleanup: { mode: "off" } });
  assert.equal(worktreeCleanupReportOnly(""), false, "switching modes does not resurrect the legacy answer");

  for (const mode of ["dry-run", "off"] as const) {
    setAppConfig(entry, { ...legacyOn, automaticCleanup: { ...legacyOn.automaticCleanup, mode } });
    assert.equal(worktreeCleanupReportOnly(""), true, `legacy ${mode} remains paused`);
    setWorktreesConfig({ automaticCleanup: { mode: "on" } });
    assert.equal(worktreeCleanupReportOnly(""), true, "an active pause stays in force when switching modes");
  }

  setAppConfig(entry, legacyOn);
  setWorktreesConfig({ automaticCleanup: { pauseRetention: true } });
  assert.equal(worktreeCleanupReportOnly(""), true, "an explicit On-mode pause survives a stored read");
  const modernBackup = settingPayloadForEntry(entry, logicalConfigValue(entry));
  for (const [backup, paused] of [[legacyBackup, false], [modernBackup, true]] as const) {
    const restored = entry.schema.parse(mergeSettingPayload(entry, logicalConfigValue(entry), backup));
    setAppConfig(entry, restored);
    assert.deepEqual(getWorktreesConfig().automaticCleanup, { mode: "on", holdDays: 9, pauseRetention: paused });
    assert.equal(worktreeCleanupReportOnly(""), paused);
  }
});

test("the retention pause works independently of every automatic sweep mode", (t) => {
  const before = getWorktreesConfig().automaticCleanup;
  t.after(() => setWorktreesConfig({ automaticCleanup: before }));
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, true);
  for (const pauseRetention of [null, false, true]) {
    setWorktreesConfig({ automaticCleanup: { pauseRetention } });
    for (const mode of ["on", "dry-run", "off"] as const) {
      setWorktreesConfig({ automaticCleanup: { mode } });
      assert.equal(worktreeCleanupReportOnly(""), pauseRetention === true, `pause ${pauseRetention}, mode ${mode}`);
    }
  }
  assert.equal(worktreeCleanupReportOnly("enforce"), true, "the saved pause also holds returns with the default daemon policy");
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  assert.equal(worktreeCleanupReportOnly(""), false);
  assert.equal(worktreeCleanupReportOnly("report-only"), true, "the daemon setting is still retention's brake");
  setWorktreesConfig({ automaticCleanup: { holdDays: 9 } });
  assert.deepEqual(getWorktreesConfig().automaticCleanup, { mode: "off", holdDays: 9, pauseRetention: true }, "a patch merges field by field");
});

// ---- what needs the operator: structured, live attention state ---------------------------------

const noPreview: CleanupPreviewReader = {
  status: async () => ({ source: "none", files: [], total: 0 }),
  unpushed: async () => ({ commits: [], total: 0 }),
};

function issueFixture(over: Partial<WorktreeCleanupIssue> = {}): WorktreeCleanupIssue {
  return {
    id: "task:a", targetKind: "task-checkout", sweepClass: "task-checkout", ownership: { kind: "unowned", origin: "worktrees" },
    label: "a", repoName: null, repoRoot: null, branch: null, path: "/p", slotOrdinal: null, checkoutCount: 1, diskBytes: null,
    reason: "r", risks: [], blockingFiles: [], blockingFilesTotal: 0, unpushedCommits: [], unpushedCommitsTotal: 0,
    cleanable: true, defaultSelected: false, detectedAt: 1, ...over,
  };
}

test("only a task with no further lifecycle is cleanable from the Inbox, for every task status", () => {
  assert.deepEqual(Object.fromEntries(TASK_STATUSES.map((status) => [status, isInboxCleanableTaskStatus(status)])), {
    backlog: false, dispatching: false, running: false, done: true, cancelled: true, failed: true, hibernated: false,
  });
});

test("issue ids are deterministic, one prefix per target kind, and parse back", () => {
  const ids = [
    [taskCleanupIssueId("t-1"), "task:t-1", "task-checkout", "t-1"],
    [slotCleanupIssueId("s-1"), "slot:s-1", "pool-slot", "s-1"],
    [leftoverCleanupIssueId("task/a"), "leftover:task/a", "leftover", "task/a"],
    [registeredCleanupIssueId("check/b"), "registered:check/b", "registered-leftover", "check/b"],
    [unknownRepoCleanupIssueId("task/c"), "unknown:task/c", "unknown-repository", "task/c"],
    [holdingCleanupIssueId("100-aaaaaaaa"), "holding:100-aaaaaaaa", "holding-entry", "100-aaaaaaaa"],
  ] as const;
  for (const [made, expected, targetKind, key] of ids) {
    assert.equal(made, expected);
    assert.deepEqual(parseCleanupIssueId(made), { targetKind, key });
  }
  assert.deepEqual(parseCleanupIssueId("task:a:0"), { targetKind: "task-checkout", key: "a:0" }, "the key keeps its own colons");
  for (const bad of ["bogus:x", "task:", ":x", "nocolon"]) assert.equal(parseCleanupIssueId(bad), null, bad);
});

test("sweep state an older daemon wrote reads with nothing flagged, and damaged attention costs only itself", () => {
  const legacy = { runs: [], recent: [], restored: [], noticeDigest: "abc" };
  assert.deepEqual(readSweepState(legacy).attention, EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE);
  assert.equal(readSweepState(legacy).noticeDigest, "abc");
  assert.deepEqual(readSweepState({}).attention, EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE);
  assert.deepEqual(readSweepState(undefined).attention, EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE);
  const damaged = readSweepState({ ...legacy, attention: { issues: "not a list" } });
  assert.equal(damaged.noticeDigest, "abc", "the rest of the state is kept");
  assert.deepEqual(damaged.attention, EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE);
  const kept = readSweepState({ ...legacy, attention: { ...EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE, issues: [issueFixture()], resurfaceRevision: 3 } });
  assert.equal(kept.attention.issues[0]?.id, "task:a");
  assert.equal(kept.attention.resurfaceRevision, 3);
});

test("the wire schemas hold their bounds: 10 files, 5 commits, a fixed id list, a trimmed question", () => {
  const file = { status: "??", path: "a.txt", bytes: 1 };
  assert.equal(WorktreeCleanupIssueSchema.safeParse(issueFixture({ blockingFiles: Array(10).fill(file) })).success, true);
  assert.equal(WorktreeCleanupIssueSchema.safeParse(issueFixture({ blockingFiles: Array(11).fill(file) })).success, false);
  const commit = { sha: "abc1234", subject: "s" };
  assert.equal(WorktreeCleanupIssueSchema.safeParse(issueFixture({ unpushedCommits: Array(6).fill(commit) })).success, false);
  assert.equal(WorktreeCleanupIssueSchema.safeParse(issueFixture({ reason: "x".repeat(201) })).success, false);

  assert.equal(InboxWorktreeCleanupRequestSchema.safeParse({ itemIds: ["task:a"] }).success, true);
  assert.equal(InboxWorktreeCleanupRequestSchema.safeParse({ itemIds: [] }).success, false);
  assert.equal(InboxWorktreeCleanupRequestSchema.safeParse({ itemIds: Array.from({ length: 129 }, (_, i) => `task:${i}`) }).success, false);
  assert.equal(InboxWorktreeCleanupRequestSchema.safeParse({ itemIds: ["task:a"], all: true }).success, false, "no wildcard");

  const question = InboxWorktreeQuestionRequestSchema.parse({ question: "  what is in notes.md? ", itemIds: ["task:a"] });
  assert.deepEqual(question, { question: "what is in notes.md?", itemIds: ["task:a"], selectedIds: [] });
  assert.equal(InboxWorktreeQuestionRequestSchema.safeParse({ question: "   ", itemIds: ["task:a"] }).success, false);
});

test("each operator-only skip becomes one record naming its task, slot or former owner", () => {
  const merged = { prUrl: "https://github.com/o/r/pull/7", prNumber: 7, prState: "merged" as const };
  const sink: CleanupIssueSink = { drafts: [], pr: (owner) => (owner.id === "dirty" ? merged : NO_PULL_REQUEST) };
  classifyOwnedCheckouts(facts({
    tasks: [task("dirty"), task("recent"), task("running", { status: "running" })],
    retention: [row("dirty", { lastError: "checkout has tracked changes" }), row("recent", { cleanupDueAt: 500 })],
    slots: [
      slot("orphan", { activeOwnerKey: "gone-task:0" }),
      slot("q", { state: "quarantined", activeLeaseId: "lease-q", activeOwnerKey: "running:0", quarantineCategory: "state",
        quarantineReason: "Symlink escapes checkout: .evidence/bin/pnpm", ordinal: 4 }),
      slot("q-observation", { state: "quarantined", activeLeaseId: null, quarantineCategory: "observation", quarantineReason: "occupied" }),
    ],
    pools: [{ id: "pool", mainCheckoutRoot: "/repos/app" }],
  }), new SweepTallies(), "on", sink);
  assert.deepEqual(sink.drafts.map((draft) => [draft.id, draft.targetKind, draft.ownership.kind]), [
    ["task:dirty", "task-checkout", "task"],
    ["slot:orphan", "pool-slot", "deleted-task"],
    ["slot:q", "pool-slot", "task"],
  ], "a waiting retention window and an observation quarantine are not the operator's");
  const [dirty, orphan, quarantined] = sink.drafts;
  assert.deepEqual(dirty?.ownership, {
    kind: "task", taskId: "dirty", taskTitle: "Task dirty", taskStatus: "done", completed: true, active: false, terminal: true,
    sessionId: null, ...merged,
  });
  assert.equal(dirty?.reason, "checkout has tracked changes");
  assert.deepEqual(dirty?.risks, ["local-changes"]);
  assert.deepEqual(orphan?.ownership, { kind: "deleted-task", formerTaskId: "gone-task" });
  assert.equal(quarantined?.repoName, "app");
  assert.equal(quarantined?.slotOrdinal, 4);
  assert.equal(quarantined?.ownership.kind === "task" && quarantined.ownership.taskStatus, "running");
  assert.deepEqual(quarantined?.risks, ["quarantined"]);
});

test("a record is cleanable only for a finished task, pre-checked only when it completed, and its previews are bounded", async () => {
  const drafts = TASK_STATUSES.map((status) => taskIssueDraft(task(`t-${status}`, { status }), "task-checkout", "checkout has tracked changes", NO_PULL_REQUEST, null));
  const preview: CleanupPreviewReader = {
    status: async () => ({ source: "git", files: Array.from({ length: 10 }, (_, i) => ({ status: "??", path: `f${i}.txt`, bytes: i })), total: 15 }),
    unpushed: async () => ({ commits: Array.from({ length: 5 }, (_, i) => ({ sha: `abc123${i}`, subject: `c${i}` })), total: 8 }),
  };
  const issues = await finishIssues(drafts, [], 42, preview);
  const flags = Object.fromEntries(issues.map((issue) => [issue.ownership.kind === "task" ? issue.ownership.taskStatus : "?", [issue.cleanable, issue.defaultSelected]]));
  assert.deepEqual(flags, {
    backlog: [false, false], dispatching: [false, false], running: [false, false], hibernated: [false, false],
    done: [true, true], failed: [true, false], cancelled: [true, false],
  });
  const byStatus = new Map(issues.map((issue) => [issue.ownership.kind === "task" ? issue.ownership.taskStatus : "?", issue]));
  assert.deepEqual(byStatus.get("running")?.risks, ["local-changes", "unpushed-commits", "active-task"]);
  assert.deepEqual(byStatus.get("failed")?.risks, ["local-changes", "unpushed-commits", "incomplete-task"]);
  assert.deepEqual(byStatus.get("done")?.risks, ["local-changes", "unpushed-commits"]);
  for (const issue of issues) {
    assert.equal(WorktreeCleanupIssueSchema.safeParse(issue).success, true, issue.id);
    assert.equal(issue.blockingFiles.length, 10);
    assert.equal(issue.blockingFilesTotal, 15);
    assert.equal(issue.unpushedCommits.length, 5);
    assert.equal(issue.unpushedCommitsTotal, 8);
    assert.equal(issue.detectedAt, 42);
  }

  // A multi-repository task is one record: every checkout, its files named by repository.
  const multi = task("multi", { extraRepos: [{
    repoRoot: "/repos/docs", worktreePath: "/state/worktrees/multi-docs", branch: "harness/multi", provider: "git",
    worktreeLeaseId: null, baseSha: null, prUrl: "https://github.com/o/docs/pull/12", prState: "open", mergedAt: null,
  }] });
  const { taskPullRequest } = await import("../src/server/worktrees/cleanup-attention.ts");
  const pr = taskPullRequest(multi, null);
  assert.deepEqual(pr, { prUrl: "https://github.com/o/docs/pull/12", prNumber: 12, prState: "open" }, "a secondary's pull request when the primary has none");
  const [one] = await finishIssues([taskIssueDraft(multi, "task-checkout", "x", pr, null)],
    [issueFixture({ id: "task:multi", detectedAt: 7, diskBytes: 99 })], 50, preview);
  assert.equal(one?.checkoutCount, 2);
  assert.equal(one?.blockingFilesTotal, 30);
  assert.equal(one?.blockingFiles.length, 10);
  assert.equal(one?.blockingFiles[0]?.path, "repo/f0.txt");
  assert.equal(one?.unpushedCommitsTotal, 16);
  assert.equal(one?.detectedAt, 7, "first seen is kept");
  assert.equal(one?.diskBytes, 99, "the last size is kept until a new one is measured");
});

test("previews read Git without writing: checkout-relative files, and the commits origin does not have", async (t) => {
  const { root: fixture, clone } = mkOriginAndClone("cleanup-preview-");
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  writeFileSync(join(clone, "notes.md"), "draft\n");
  mkdirSync(join(clone, "dir"));
  writeFileSync(join(clone, "dir", "b c.txt"), "b");
  gitIn(clone, "commit", "--allow-empty", "-q", "-m", "local only one");
  gitIn(clone, "commit", "--allow-empty", "-q", "-m", "local only two");
  const index = join(clone, ".git", "index");
  const before = readFileSync(index);

  const status = await inspectWorktreeStatus(clone, { limit: 10, timeoutMs: 10_000 });
  assert.equal(status.source, "git");
  assert.deepEqual(status.files, [
    { status: "??", path: "dir/b c.txt", bytes: 1 },
    { status: "??", path: "notes.md", bytes: 6 },
  ]);
  assert.equal(status.total, 2);
  const bounded = await inspectWorktreeStatus(clone, { limit: 1, timeoutMs: 10_000 });
  assert.deepEqual([bounded.files.length, bounded.total], [1, 2]);

  const unpushed = await inspectUnpushedCommits(clone, { limit: 1, includeStat: false, timeoutMs: 10_000 });
  assert.equal(unpushed.total, 2, "HEAD --not --remotes=origin");
  assert.equal(unpushed.commits.length, 1);
  assert.equal(unpushed.commits[0]?.subject, "local only two", "newest first");
  assert.match(unpushed.commits[0]!.sha, /^[0-9a-f]{7,}$/);
  assert.deepEqual(readFileSync(index), before, "the index is never written back");

  // A folder Git does not track is listed, never read as part of the repository around it.
  const plain = join(clone, "dir");
  assert.deepEqual(await inspectWorktreeStatus(plain, { limit: 10, timeoutMs: 10_000 }), {
    source: "folder", files: [{ status: "local", path: "b c.txt", bytes: 1 }], total: 1,
  });
  assert.deepEqual(await inspectUnpushedCommits(plain, { limit: 5, includeStat: false, timeoutMs: 10_000 }), { commits: [], total: 0 });
  // A checkout whose status fails reads as nothing found, never as a listing of its folder.
  const broken = join(fixture, "broken");
  mkdirSync(join(broken, "src"), { recursive: true });
  writeFileSync(join(broken, ".git"), `gitdir: ${join(fixture, "no-such-registration")}\n`);
  writeFileSync(join(broken, "src", "tracked.ts"), "x");
  assert.deepEqual(await inspectWorktreeStatus(broken, { limit: 10, timeoutMs: 10_000 }), { source: "none", files: [], total: 0 });
  // Missing, and a link, read as nothing: never followed.
  assert.equal((await inspectWorktreeStatus(join(fixture, "missing"), { limit: 10, timeoutMs: 10_000 })).source, "none");
  const link = join(fixture, "link");
  symlinkSync(clone, link);
  assert.equal((await inspectWorktreeStatus(link, { limit: 10, timeoutMs: 10_000 })).source, "none");
  assert.equal((await inspectUnpushedCommits(link, { limit: 5, includeStat: false, timeoutMs: 10_000 })).total, 0);
});

test("porcelain parsing skips a rename's source and keeps paths with spaces", () => {
  assert.deepEqual(parsePorcelainZ("R  new name.txt\0old name.txt\0?? a b.txt\0 M src/x.ts\0"), [
    { status: "R", path: "new name.txt" },
    { status: "??", path: "a b.txt" },
    { status: "M", path: "src/x.ts" },
  ]);
});

test("porcelain parsing skips the source of a rename or copy made in the worktree, not only a staged one", () => {
  // `git add -N new.txt` with its tracked source deleted reports R in the second column.
  assert.deepEqual(parsePorcelainZ(" R new.txt\0old.txt\0 C copy.txt\0orig.txt\0 M src/x.ts\0"), [
    { status: "R", path: "new.txt" },
    { status: "C", path: "copy.txt" },
    { status: "M", path: "src/x.ts" },
  ]);
});

/** A sweep world whose leftovers are real folders, for projection and re-validation. */
function attentionWorld(t: TestContext, mode: "on" | "dry-run" = "on", recoveryDismissals?: ReadonlyMap<string, string>) {
  let recovery = Boolean(recoveryDismissals);
  let stored: import("../src/server/worktrees/cleanup-projection.ts").CleanupProjection | null = null;
  const clock = { now: 1_900_000_000_000 };
  const dir = root(t, "attention-");
  const paths = { local: join(dir, "worktrees", "local"), reg: join(dir, "worktrees", "reg"), unk: join(dir, "worktrees", "unk") };
  for (const path of Object.values(paths)) mkdirSync(path, { recursive: true });
  let retention = [row("dirty", { lastError: "checkout has tracked changes" })];
  const dirty = task("dirty", { worktreePath: join(dir, "worktrees", "dirty-task"), sessionId: "s-1" });
  mkdirSync(dirty.worktreePath!, { recursive: true });
  let listing: "ok" | "fails" = "ok";
  let taskRoot: "complete" | "truncated" | "unreadable" | "absent" = "complete";
  let proofs: "refuse" | "throw" | "clean" | "inconclusive" = "refuse";
  const unlisted = new Set<string>();
  const changes: WorktreeCleanupAttentionState[] = [];
  const entries = () => [
    { id: "task/local", root: "task" as const, name: "local", path: paths.local, kind: "residue" as const, repository: null, diskBytes: 10, removable: true, note: null },
    { id: "task/reg", root: "task" as const, name: "reg", path: paths.reg, kind: "registered" as const, repository: join(dir, "app"), diskBytes: 20, removable: false, note: null },
    { id: "task/unk", root: "task" as const, name: "unk", path: paths.unk, kind: "unknown-repository" as const, repository: null, diskBytes: 30, removable: false, note: "its repository is not one Mission Control knows" },
  ].filter((entry) => existsSync(entry.path) && !unlisted.has(entry.id));
  const w = sweepWorld(t, mode, {
    ...(recoveryDismissals && { recovery: () => recovery, dismissals: () => recoveryDismissals }),
    readProjection: () => structuredClone(stored),
    saveProjection: projection => { stored = projection; return { projection, migrated: false }; },
    now: () => clock.now,
    preview: noPreview,
    attentionChanged: (state) => changes.push(state),
    taskPr: (owner) => (owner.sessionId === "s-1" ? { prUrl: "https://github.com/o/r/pull/3", prNumber: 3, prState: "open" } : null),
    facts: () => ({ tasks: [dirty], retention, slots: [], liveSessions: [], reportOnlyEligible: "x" }),
    leftovers: async () => {
      if (listing === "fails") throw new Error("unreadable");
      return { roots: { task: taskRoot, check: "complete" }, owned: 0, bytes: 0, unmeasured: 0, registrations: [], emptyOrdinals: [], entries: entries() };
    },
    runLeftover: async () => {
      if (proofs === "throw") throw new Error("the preview could not be read");
      if (proofs === "inconclusive") return { kind: "skipped", inconclusive: true, targets: [], reasons: ["lsof failed"] };
      if (proofs === "clean") return { kind: "skipped", targets: [], reasons: ["its blocker is gone"] };
      return { kind: "skipped", needsOperator: true, targets: [], reasons: ["it holds files no commit holds; review it in Settings > Worktrees > Leftover checkouts"] };
    },
    runRegistered: async () => {
      if (proofs === "throw") throw new Error("the proof could not be read");
      if (proofs === "inconclusive") return { kind: "skipped", inconclusive: true, targets: [], reasons: ["its process occupancy could not be verified"] };
      if (proofs === "clean") return { kind: "skipped", targets: [], reasons: ["its blocker is gone"] };
      return { kind: "skipped", needsOperator: true, targets: [], reasons: ["checkout has unpublished commits"] };
    },
  });
  return {
    ...w, dir, paths, changes, dirty, clock, unlisted,
    setRecovery: async (enabled: boolean) => { recovery = enabled; await w.sweep.refreshCapability(); },
    setRetention: (next: typeof retention) => { retention = next; },
    setListing: (next: typeof listing) => { listing = next; },
    setTaskRoot: (next: typeof taskRoot) => { taskRoot = next; },
    setProofs: (next: typeof proofs) => { proofs = next; },
  };
}

test("a sweep records what needs the operator as live attention state", async (t) => {
  const w = attentionWorld(t);
  await w.sweep.run("manual");
  const attention = w.state().attention;
  assert.deepEqual(attention.issues.map((issue) => [issue.id, issue.targetKind, issue.cleanable, issue.defaultSelected]), [
    ["task:dirty", "task-checkout", true, true],
    ["leftover:task/local", "leftover", true, false],
    ["registered:task/reg", "registered-leftover", true, false],
    ["unknown:task/unk", "unknown-repository", true, false],
  ]);
  const [owned, local, reg, unk] = attention.issues;
  assert.equal(owned?.ownership.kind === "task" && owned.ownership.prUrl, "https://github.com/o/r/pull/3");
  assert.equal(owned?.path, w.dirty.worktreePath);
  assert.equal(owned?.diskBytes, 1, "measured in the sweep that flagged it");
  assert.deepEqual(local?.ownership, { kind: "unowned", origin: "worktrees" });
  assert.deepEqual(local?.risks, ["local-changes"]);
  assert.deepEqual(reg?.risks, ["unpushed-commits"]);
  assert.equal(reg?.repoName, "app");
  assert.deepEqual(unk?.risks, ["unknown-repository"]);
  assert.equal(attention.lastSweepAt, 1_900_000_000_000);
  assert.deepEqual(w.changes, [attention], "one broadcast for the change");
  assert.deepEqual(w.sweep.attentionState(), attention);

  // The clock moves, so this sweep finishes later: the new time is stored, never announced alone.
  w.clock.now += 60_000;
  await w.sweep.run("manual");
  assert.equal(w.changes.length, 1, "an unchanged projection is not announced again");
  assert.equal(w.state().attention.lastSweepAt, 1_900_000_060_000, "the later sweep time is stored");
  assert.equal(w.sweep.attentionState().lastSweepAt, 1_900_000_060_000, "and served to the next snapshot");

  // An inventory that cannot be listed keeps the leftover records it cannot re-prove.
  w.setListing("fails");
  await w.sweep.run("manual");
  assert.deepEqual(w.state().attention.issues.map((issue) => issue.id), attention.issues.map((issue) => issue.id));
});

test("a leftover whose proof throws or cannot read occupancy keeps its record; a proof that completes clean drops it", async (t) => {
  const w = attentionWorld(t);
  await w.sweep.run("manual");
  const flagged = ["leftover:task/local", "registered:task/reg"];
  for (const id of flagged) assert.ok(w.state().attention.issues.some((issue) => issue.id === id), id);
  w.setProofs("throw");
  await w.sweep.run("manual");
  for (const id of flagged) assert.ok(w.state().attention.issues.some((issue) => issue.id === id), `${id} survives a proof that threw`);
  // A preview that could not read process occupancy is a skip that proves nothing either.
  w.setProofs("inconclusive");
  await w.sweep.run("manual");
  for (const id of flagged) assert.ok(w.state().attention.issues.some((issue) => issue.id === id), `${id} survives an inconclusive occupancy read`);
  // A proof that completes and no longer needs the operator resolves it.
  w.setProofs("clean");
  await w.sweep.run("manual");
  for (const id of flagged) assert.equal(w.state().attention.issues.some((issue) => issue.id === id), false, `${id} leaves once proved`);
});

test("a leftover record survives a sweep whose root was listed only in part, and leaves once a whole listing lacks it", async (t) => {
  const w = attentionWorld(t);
  await w.sweep.run("manual");
  const ids = ["leftover:task/local", "registered:task/reg", "unknown:task/unk"];
  w.unlisted.add("task/local").add("task/reg").add("task/unk");
  for (const state of ["truncated", "unreadable"] as const) {
    w.setTaskRoot(state);
    await w.sweep.run("manual");
    for (const id of ids) assert.ok(w.state().attention.issues.some((issue) => issue.id === id), `${id} kept while the root is ${state}`);
  }
  w.setTaskRoot("complete");
  await w.sweep.run("manual");
  for (const id of ids) assert.equal(w.state().attention.issues.some((issue) => issue.id === id), false, `${id} leaves once the whole root lacks it`);
});

test("attention compares by content: key order never counts, and lastSweepAt alone is not a move", async (t) => {
  const w = attentionWorld(t);
  await w.sweep.run("manual");
  const built = w.sweep.attentionState();
  // The same record with its keys in another order, as a schema parse returns it.
  const reordered = JSON.parse(JSON.stringify(built, (_key, value: unknown) => (
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).reverse())
      : value
  ))) as WorktreeCleanupAttentionState;
  assert.notEqual(JSON.stringify(reordered), JSON.stringify(built));
  assert.equal(sameAttention(built, reordered), true);
  assert.equal(attentionMoved(built, reordered), false);
  const later = { ...built, lastSweepAt: (built.lastSweepAt ?? 0) + 1 };
  assert.equal(sameAttention(built, later), false, "a new sweep time is still written");
  assert.equal(attentionMoved(built, later), false, "but is not announced on its own");
  assert.equal(attentionMoved(built, { ...built, resurfaceRevision: built.resurfaceRevision + 1 }), true);
});

test("Dry run projects the same attention records", async (t) => {
  const dry = attentionWorld(t, "dry-run");
  await dry.sweep.run("manual");
  assert.equal(dry.state().attention.issues.length, 4);
});

test("re-validation drops what was resolved elsewhere, and the stretch's questions end with the last record", async (t) => {
  const w = attentionWorld(t);
  await w.sweep.run("manual");
  assert.equal(w.changes.length, 1);

  // A question: the card leaves To answer while it is investigated, one at a time.
  const asked = w.sweep.beginQuestion({ id: "q-1", question: "what is in local?", selectedIds: ["task:dirty", "task:dirty"], now: 5 });
  assert.equal(asked.ok, true);
  assert.deepEqual(asked.state.pendingQuestion, { id: "q-1", question: "what is in local?", askedAt: 5 });
  assert.deepEqual(asked.state.savedSelectedIds, ["task:dirty"]);
  const again = w.sweep.beginQuestion({ id: "q-2", question: "and reg?", selectedIds: [], now: 6 });
  assert.deepEqual(again.ok ? null : again.reason, "question-pending");
  const exchange = { id: "q-1", question: "what is in local?", answerMarkdown: "notes.md", inspectedIds: ["leftover:task/local"], askedAt: 5, answeredAt: 9, fallbackReason: null };
  assert.equal((await w.sweep.completeQuestion({ ...exchange, id: "stale" })).pendingQuestion?.id, "q-1", "an answer to another question is dropped");
  const answered = await w.sweep.completeQuestion(exchange);
  assert.equal(answered.pendingQuestion, null);
  assert.deepEqual(answered.qaHistory, [exchange]);
  assert.equal(answered.resurfaceRevision, 1, "the card comes back");

  // A question left pending by a daemon that stopped is cleared at the next start.
  w.sweep.beginQuestion({ id: "q-3", question: "?", selectedIds: [], now: 10 });
  assert.equal(w.sweep.clearStalePendingOnBoot().pendingQuestion, null);

  // Retention proved the task clean, and the operator removed a folder elsewhere.
  w.setRetention([row("dirty", { lastError: null })]);
  rmSync(w.paths.local, { recursive: true });
  const revalidated = await w.sweep.revalidateAttention();
  assert.deepEqual(revalidated.issues.map((issue) => issue.id), ["registered:task/reg", "unknown:task/unk"]);
  assert.equal(revalidated.qaHistory.length, 1, "the stretch goes on while anything is flagged");
  assert.deepEqual(w.changes.at(-1), revalidated);

  rmSync(w.paths.reg, { recursive: true });
  rmSync(w.paths.unk, { recursive: true });
  const cleared = await w.sweep.revalidateAttention();
  assert.deepEqual(cleared, { ...EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE, resurfaceRevision: 1, lastSweepAt: 1_900_000_000_000 });
  assert.deepEqual(w.state().attention, cleared, "persisted");
  assert.deepEqual(w.sweep.beginQuestion({ id: "q-4", question: "?", selectedIds: [], now: 11 }).ok ? null : "refused", "refused",
    "nothing flagged, nothing to ask about");
});

test("re-validation refreshes who owns a record: a resumed task's checkouts stop being cleanable", async (t) => {
  const w = attentionWorld(t);
  await w.sweep.run("manual");
  w.dirty.status = "running";
  const state = await w.sweep.revalidateAttention();
  const owned = state.issues.find((issue) => issue.id === "task:dirty");
  assert.equal(owned?.cleanable, false);
  assert.equal(owned?.defaultSelected, false);
  assert.ok(owned?.risks.includes("active-task"));
  w.dirty.status = "done";
  rmSync(w.dirty.worktreePath!, { recursive: true });
  assert.equal((await w.sweep.revalidateAttention()).issues.some((issue) => issue.id === "task:dirty"), false,
    "a task whose checkouts are gone is resolved");
});

test("an answer that arrives after a cleanup keeps only what is still flagged, and none at all when nothing is", async (t) => {
  const w = attentionWorld(t);
  await w.sweep.run("manual");
  const selected = ["task:dirty", "leftover:task/local", "registered:task/reg"];
  assert.equal(w.sweep.beginQuestion({ id: "q-1", question: "?", selectedIds: selected, now: 5 }).ok, true);

  // Some flagged worktrees are cleaned up while the question is answered.
  w.setRetention([row("dirty", { lastError: null })]);
  rmSync(w.paths.local, { recursive: true });
  const midway = await w.sweep.revalidateAttention();
  assert.equal(midway.pendingQuestion?.id, "q-1", "the question stays pending while anything is flagged");
  assert.deepEqual(midway.savedSelectedIds, ["registered:task/reg"], "the saved selection keeps what is still cleanable");

  rmSync(w.paths.unk, { recursive: true });
  const exchange = {
    id: "q-1", question: "?", answerMarkdown: "a", askedAt: 5, answeredAt: 9, fallbackReason: null,
    inspectedIds: ["task:dirty", "leftover:task/local", "registered:task/reg", "unknown:task/unk"],
  };
  const answered = await w.sweep.completeQuestion(exchange);
  assert.equal(answered.pendingQuestion, null);
  assert.deepEqual(answered.issues.map((issue) => issue.id), ["registered:task/reg"], "completing re-validates first");
  assert.deepEqual(answered.qaHistory.map((entry) => entry.inspectedIds), [["registered:task/reg"]]);
  assert.deepEqual(answered.savedSelectedIds, ["registered:task/reg"]);
  assert.equal(answered.resurfaceRevision, 1);

  // Everything is cleaned up while a second question is answered: its answer is dropped.
  assert.equal(w.sweep.beginQuestion({ id: "q-2", question: "?", selectedIds: [], now: 10 }).ok, true);
  rmSync(w.paths.reg, { recursive: true });
  const late = await w.sweep.completeQuestion({ ...exchange, id: "q-2" });
  assert.deepEqual(late, { ...EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE, resurfaceRevision: 1, lastSweepAt: 1_900_000_000_000 },
    "no answer is appended and the card is not resurfaced");
});

test("an answer beyond the fifth pushes the oldest out of the stretch", async (t) => {
  const w = attentionWorld(t);
  await w.sweep.run("manual");
  for (let i = 0; i < 7; i += 1) {
    w.sweep.beginQuestion({ id: `q-${i}`, question: `${i}`, selectedIds: [], now: i });
    await w.sweep.completeQuestion({ id: `q-${i}`, question: `${i}`, answerMarkdown: "a", inspectedIds: [], askedAt: i, answeredAt: i, fallbackReason: null });
  }
  const state = w.sweep.attentionState();
  assert.deepEqual(state.qaHistory.map((exchange) => exchange.id), ["q-2", "q-3", "q-4", "q-5", "q-6"]);
  assert.equal(state.resurfaceRevision, 7);
});

test("a stuck holding entry is one record the operator can act on, and leaves once it is no longer stuck", async (t) => {
  const w = attentionWorld(t);
  // A held checkout's move that stopped part-way, whose Git links cannot be repaired here.
  const id = "1800000000000-abcdef12";
  const entry = join(w.area.root, id);
  mkdirSync(join(entry, "content"), { recursive: true });
  writeFileSync(join(entry, "manifest.json"), JSON.stringify({
    version: 1, id, kind: "checkout", class: "task-checkout", originalPath: join(w.dir, "worktrees", "held-away"),
    source: join(w.dir, "worktrees", "held-away"), repoRoot: "/repos/app", heldAt: 1, purgeAt: 2, bytes: 777, state: "moving",
  }));
  await w.sweep.run("manual");
  const stuck = w.state().attention.issues.find((issue) => issue.id === holdingCleanupIssueId(id));
  assert.equal(stuck?.targetKind, "holding-entry");
  assert.deepEqual(stuck?.ownership, { kind: "unowned", origin: "holding" });
  assert.equal(stuck?.diskBytes, 777);
  assert.equal(stuck?.label, "held-away");
  assert.deepEqual(stuck?.risks, ["holding-error"]);
  // A holding area that cannot be read proves nothing resolved: the sweep and re-validation keep it.
  chmodSync(w.area.root, 0o000);
  try {
    await w.sweep.run("manual");
    assert.ok(w.state().attention.issues.some((issue) => issue.id === holdingCleanupIssueId(id)), "kept by a sweep that could not read it");
    assert.ok((await w.sweep.revalidateAttention()).issues.some((issue) => issue.id === holdingCleanupIssueId(id)), "kept by re-validation");
  } finally {
    chmodSync(w.area.root, 0o755);
  }
  rmSync(entry, { recursive: true });
  assert.equal((await w.sweep.revalidateAttention()).issues.some((issue) => issue.targetKind === "holding-entry"), false);
});

test("the registry's snapshot reads the sweep's attention live, never a copy, and is empty while the flag is off", async (t) => {
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, true);
  const registry = new Registry();
  assert.deepEqual(registry.snapshot().worktreeCleanupAttention, EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE, "no reader yet");
  const w = attentionWorld(t);
  registry.setWorktreeCleanupAttentionReader(() => w.sweep.attentionState());
  await w.sweep.run("manual");
  assert.equal(registry.snapshot().worktreeCleanupAttention.issues.length, 4, "after a sweep");
  w.sweep.beginQuestion({ id: "q-1", question: "?", selectedIds: [], now: 1 });
  assert.equal(registry.snapshot().worktreeCleanupAttention.pendingQuestion?.id, "q-1", "during a pending question");
  w.setRetention([]);
  rmSync(w.paths.local, { recursive: true });
  await w.sweep.revalidateAttention();
  assert.equal(registry.snapshot().worktreeCleanupAttention.issues.length, 2, "after a cleanup elsewhere");

  const events: unknown[] = [];
  const stop = registry.subscribe((event) => { if (event.type === "worktree_cleanup_changed") events.push(event.state); });
  t.after(stop);
  registry.emitWorktreeCleanupChanged(w.sweep.attentionState());
  assert.deepEqual(events, [w.sweep.attentionState()]);

  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  assert.deepEqual(registry.snapshot().worktreeCleanupAttention, EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE);
  registry.emitWorktreeCleanupChanged(w.sweep.attentionState());
  assert.deepEqual(events.at(-1), EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE);
});

test("task and worktree changes schedule one re-validation, the sweep's own summary none, and a flag change re-announces", () => {
  type Listener = (event: import("../src/shared/types.ts").ServerEvent) => void;
  let listener: Listener | null = null;
  const emitted: WorktreeCleanupAttentionState[] = [];
  const registry = {
    subscribe: (fn: Listener) => { listener = fn; return () => { listener = null; }; },
    emitWorktreeCleanupChanged: (state: WorktreeCleanupAttentionState) => { emitted.push(state); },
  };
  let state: WorktreeCleanupAttentionState = EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE;
  let revalidations = 0;
  const sweep = { attentionState: () => state, revalidateAttention: async () => { revalidations += 1; return state; } };
  const scheduled: Array<{ run: () => void; cancelled: boolean }> = [];
  const stop = subscribeCleanupAttention(registry, sweep, {
    schedule: (run) => {
      const job = { run, cancelled: false };
      scheduled.push(job);
      return () => { job.cancelled = true; };
    },
  });
  const send = (event: Parameters<Listener>[0]) => listener!(event);
  send({ type: "task_remove", id: "t" });
  assert.equal(scheduled.length, 0, "nothing flagged, nothing to re-validate");
  state = { ...EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE, issues: [issueFixture()] };
  send({ type: "worktrees_changed", source: "automatic_cleanup" });
  assert.equal(scheduled.length, 0, "the sweep's own summary");
  send({ type: "task_remove", id: "t" });
  send({ type: "worktrees_changed" });
  assert.equal(scheduled.length, 1, "a burst is one re-validation");
  scheduled[0]!.run();
  assert.equal(revalidations, 1);
  send({ type: "task_remove", id: "t" });
  assert.equal(scheduled.length, 2);
  send({ type: "feature_flags", config: {} } as unknown as Parameters<Listener>[0]);
  assert.deepEqual(emitted, [state]);
  stop();
  assert.equal(scheduled[1]!.cancelled, true, "stopping cancels a pending re-validation");
  assert.equal(listener, null);
});

test("re-validation drops a slot that left its quarantine or got its owner back, and refreshes who owns the rest", async (t) => {
  const owner = task("owner", { status: "failed" });
  let tasks: Task[] = [owner];
  let slots = [
    slot("q", { state: "quarantined", activeLeaseId: "lease-q", activeOwnerKey: "owner:0", quarantineCategory: "state", quarantineReason: "dirty", ordinal: 2 }),
    slot("orphan", { activeOwnerKey: "gone:0", ordinal: 3 }),
    slot("q2", { state: "quarantined", activeLeaseId: null, activeOwnerKey: null, activeOwnerKind: null, quarantineCategory: "state", quarantineReason: "x" }),
  ];
  const w = sweepWorld(t, "on", {
    preview: noPreview,
    facts: () => ({ tasks, retention: [], slots, liveSessions: [], reportOnlyEligible: "x" }),
    leftovers: async () => ({ roots: { task: "complete", check: "complete" }, owned: 0, bytes: 0, unmeasured: 0, registrations: [], emptyOrdinals: [], entries: [] }),
  });
  await w.sweep.run("manual");
  assert.deepEqual(w.state().attention.issues.map((issue) => [issue.id, issue.ownership.kind, issue.cleanable]), [
    ["slot:q", "task", true],
    ["slot:orphan", "deleted-task", true],
    ["slot:q2", "unowned", true],
  ]);

  // The owning task is resumed: the record stays, and stops being cleanable.
  owner.status = "running";
  let state = await w.sweep.revalidateAttention();
  const resumed = state.issues.find((issue) => issue.id === "slot:q");
  assert.equal(resumed?.ownership.kind === "task" && resumed.ownership.taskStatus, "running");
  assert.equal(resumed?.cleanable, false);
  assert.ok(resumed?.risks.includes("active-task"));
  assert.equal(state.issues.length, 3);

  // The deleted task's id is known again (read back from storage): no longer an orphaned lease.
  tasks = [owner, task("gone")];
  // The first slot leaves its quarantine; an observation quarantine is not the operator's.
  slots = [
    slot("q", { state: "free", activeLeaseId: null, activeOwnerKey: null, activeOwnerKind: null }),
    slots[1]!,
    slot("q2", { state: "quarantined", activeLeaseId: null, activeOwnerKey: null, activeOwnerKind: null, quarantineCategory: "observation" }),
  ];
  state = await w.sweep.revalidateAttention();
  assert.deepEqual(state.issues.map((issue) => issue.id), [], "every slot record was resolved");

  // A slot that is gone altogether leaves too.
  slots = [slot("q3", { state: "quarantined", activeLeaseId: "l", activeOwnerKey: null, activeOwnerKind: null, quarantineCategory: "state" })];
  await w.sweep.run("manual");
  assert.deepEqual(w.state().attention.issues.map((issue) => issue.id), ["slot:q3"]);
  slots = [];
  assert.deepEqual((await w.sweep.revalidateAttention()).issues, []);
});

test("a bounded sweep keeps the record of a listed leftover it did not reach, and drops one it tried or that is gone", async (t) => {
  // One more candidate than a sweep tries, so each sweep leaves exactly one listed entry untried.
  const names = Array.from({ length: SWEEP_LEFTOVER_LIMIT + 1 }, (_, i) => `a${i + 1}`);
  let withUnknown = true;
  let cleanNow = new Set<string>();
  const w = sweepWorld(t, "dry-run", {
    preview: noPreview,
    facts: () => ({ tasks: [], retention: [], slots: [], liveSessions: [], reportOnlyEligible: "x" }),
    leftovers: async () => ({
      roots: { task: "complete", check: "complete" }, owned: 0, bytes: 0, unmeasured: 0, registrations: [], emptyOrdinals: [],
      entries: [
        ...names.map((name) => ({ id: `task/${name}`, root: "task" as const, name, path: `/s/worktrees/${name}`, kind: "residue" as const,
          repository: null, diskBytes: 1, removable: true, note: null })),
        ...(withUnknown ? [{ id: "task/unk", root: "task" as const, name: "unk", path: "/s/worktrees/unk", kind: "unknown-repository" as const,
          repository: null, diskBytes: 1, removable: false, note: "unknown repository" }] : []),
      ],
    }),
    runLeftover: async (request) => {
      const id = request.action === "removeLeftovers" ? request.entries[0]! : "";
      return cleanNow.has(id)
        ? { kind: "would-act", targets: [{ id, path: `/s/worktrees/${id}` }] }
        : { kind: "skipped", needsOperator: true, targets: [], reasons: ["it holds files no commit holds"] };
    },
  });
  const leftoverIds = () => w.state().attention.issues.filter((issue) => issue.targetKind === "leftover").map((issue) => issue.id);

  // Sweep 1 tries a1..a64; a65 is never reached.
  await w.sweep.run("manual");
  assert.equal(leftoverIds().length, SWEEP_LEFTOVER_LIMIT);
  assert.equal(leftoverIds().includes("leftover:task/a65"), false);
  // Sweep 2 tries a65 and a1..a63; a64, listed and flagged before, is kept though not tried.
  await w.sweep.run("manual");
  assert.equal(leftoverIds().length, SWEEP_LEFTOVER_LIMIT + 1);
  assert.ok(leftoverIds().includes("leftover:task/a64"), "carried: listed, flagged before, not tried");
  assert.ok(w.state().attention.issues.some((issue) => issue.id === "unknown:task/unk"));

  // Sweep 3 tries a64 and a1..a63, and a1 now passes; the unknown folder is gone from the listing.
  cleanNow = new Set(["task/a1"]);
  withUnknown = false;
  await w.sweep.run("manual");
  assert.equal(leftoverIds().includes("leftover:task/a1"), false, "tried and no longer skipped: dropped");
  assert.ok(leftoverIds().includes("leftover:task/a65"), "a65, untried this time, is carried");
  assert.equal(leftoverIds().length, SWEEP_LEFTOVER_LIMIT);
  assert.equal(w.state().attention.issues.some((issue) => issue.targetKind === "unknown-repository"), false,
    "an unknown-repository record is re-proved every sweep, never carried");
});

test("at most 128 records are kept, task records first", async (t) => {
  const { leftoverIssueDraft } = await import("../src/server/worktrees/cleanup-attention.ts");
  const leftovers = Array.from({ length: 129 }, (_, i) => leftoverIssueDraft(
    { id: `task/l${i}`, root: "task", name: `l${i}`, path: `/s/l${i}`, repository: null, diskBytes: 1 }, "leftover", "leftover", "local files"));
  const finished = await finishIssues([...leftovers, taskIssueDraft(task("dirty"), "task-checkout", "x", NO_PULL_REQUEST, null)], [], 1, noPreview);
  assert.equal(finished.length, 128);
  assert.equal(finished[0]?.id, "task:dirty", "ordered by target kind before the cut");
  assert.equal(finished.at(-1)?.id, "leftover:task/l126");

  // The sweep's projection is capped the same way when carried records join fresh ones.
  const carried = await finishIssues(leftovers.slice(0, 128), [], 1, noPreview);
  let state: SweepState = SweepStateSchema.parse({ attention: { ...EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE, issues: carried } });
  const w = sweepWorld(t, "on", {
    preview: noPreview,
    readState: () => state,
    writeState: (next) => { state = next; },
    // The inventory cannot be listed, so every leftover record is carried.
    leftovers: async () => { throw new Error("unreadable"); },
  });
  await w.sweep.run("manual");
  assert.equal(state.attention.issues.length, 128);
  assert.equal(state.attention.issues[0]?.id, "task:dirty");
  assert.equal(state.attention.issues.at(-1)?.id, "leftover:task/l126", "the last carried record is the one cut");
  assert.equal(WorktreeCleanupIssueSchema.array().max(128).safeParse(state.attention.issues).success, true);
});

test("one slot rule decides what the sweep flags and what re-validation keeps", async () => {
  const { slotNeedsOperator, slotOwnerTaskId } = await import("../src/server/worktrees/cleanup-attention.ts");
  const known = (id: string) => id === "alive";
  assert.equal(slotOwnerTaskId(slot("a", { activeOwnerKey: "alive:0" })), "alive");
  assert.equal(slotOwnerTaskId(slot("a", { activeOwnerKey: "task:with:colons:2" })), "task:with:colons");
  assert.equal(slotOwnerTaskId(slot("a", { activeOwnerKind: "check", activeOwnerKey: "c:0" })), null, "only a task owns a slot this way");
  assert.equal(slotOwnerTaskId(slot("a", { activeOwnerKey: ":0" })), null);
  const cases: Array<[string, Partial<WorktreeSlotRow>, string | null]> = [
    ["state quarantine", { state: "quarantined", activeLeaseId: null, quarantineCategory: "state" }, "operator-quarantine"],
    ["leased observation quarantine", { state: "quarantined", activeLeaseId: "l", quarantineCategory: "observation" }, "operator-quarantine"],
    ["idle observation quarantine", { state: "quarantined", activeLeaseId: null, quarantineCategory: "observation" }, null],
    ["leased to a known task", { activeOwnerKey: "alive:0" }, null],
    ["leased to a deleted task", { activeOwnerKey: "gone:0" }, "orphaned-lease"],
    ["leased to an unparseable owner", { activeOwnerKey: ":0" }, "orphaned-lease"],
    ["leased to a check", { activeOwnerKind: "check", activeOwnerKey: "c:0" }, null],
    ["free", { state: "free", activeLeaseId: null, activeOwnerKey: null, activeOwnerKind: null }, null],
  ];
  for (const [name, over, expected] of cases) {
    assert.equal(slotNeedsOperator(slot("s", over), known)?.kind ?? null, expected, name);
  }
});

test("recovery imports new legacy refusals on preview resume without losing or reviving earlier cases", async t => {
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const dismissed = new Map<string, string>();
  const w = attentionWorld(t, "dry-run", dismissed);
  w.setRetention([]);
  w.unlisted.add("task/reg");
  w.unlisted.add("task/unk");
  await w.sweep.run("manual");
  const first = w.sweep.attentionState().issues[0]!;
  const key = cleanupCaseKey(first.recovery!);
  dismissed.set(key.itemId, key.occurrence);
  w.sweep.refreshDismissals();
  await w.setRecovery(false);
  w.clock.now++;
  w.unlisted.delete("task/reg");
  w.unlisted.add("task/local");
  await w.sweep.run("manual");
  assert.deepEqual(w.sweep.attentionState().issues.map(issue => issue.path), [w.paths.reg]);
  await w.setRecovery(true);
  const resumed = w.sweep.attentionState();
  assert.equal(resumed.totalCases, 2);
  assert.equal(resumed.visibleCases, 1);
  assert.equal(resumed.issues[0]?.path, w.paths.reg);
  assert.equal(w.sweep.caseOccurrence(key.itemId), key.occurrence);
  w.clock.now++;
  w.setProofs("clean");
  await w.sweep.run("manual");
  await w.setRecovery(false);
  await w.setRecovery(true);
  assert.deepEqual(w.sweep.attentionState().issues.map(issue => issue.path), [w.paths.local]);
});

test("recovery retains dismissed leftovers through failed and partial reads until a complete inspection proves absence", async t => {
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const dismissed = new Map<string, string>();
  const w = attentionWorld(t, "dry-run", dismissed);
  w.setRetention([]);
  await w.sweep.run("manual");
  const initial = w.sweep.attentionState();
  assert.deepEqual(initial.issues.map(issue => issue.targetKind).sort(), ["leftover", "registered-leftover", "unknown-repository"]);
  const keys = initial.issues.map(issue => cleanupCaseKey(issue.recovery!));
  for (const key of keys) dismissed.set(key.itemId, key.occurrence);
  w.sweep.refreshDismissals();
  const stillDismissed = (state: WorktreeCleanupAttentionState) => {
    assert.deepEqual(state.issues.map(issue => cleanupCaseKey(issue.recovery!)), keys);
    assert.equal(state.visibleCases, 0);
  };
  stillDismissed(w.sweep.attentionState());

  // A complete inventory can omit a checkout whose directory still exists.
  w.unlisted.add("task/local");
  await w.sweep.run("manual");
  stillDismissed(w.sweep.attentionState());
  stillDismissed(await w.sweep.revalidateAttention());

  // Absence on disk alone cannot resolve a case without a complete owner inventory.
  for (const path of Object.values(w.paths)) rmSync(path, { recursive: true });
  for (const read of ["fails", "truncated", "unreadable", "absent"] as const) {
    w.setListing(read === "fails" ? "fails" : "ok");
    if (read !== "fails") w.setTaskRoot(read);
    stillDismissed(await w.sweep.revalidateAttention());
    await w.sweep.run("manual");
    stillDismissed(w.sweep.attentionState());
  }
  w.setTaskRoot("complete");
  const resolved = await w.sweep.revalidateAttention();
  assert.deepEqual(resolved.issues, []);
  assert.equal(resolved.totalCases, 0);
  await w.sweep.run("manual");
  assert.equal(w.sweep.attentionState().totalCases, 0);
});

test("recovery retains a dismissed holding case on manifest read failure until the move is confirmed complete", async t => {
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const dismissed = new Map<string, string>();
  const { area, sweep } = sweepWorld(t, "dry-run", {
    recovery: () => true, dismissals: () => dismissed, preview: noPreview, leftovers: async () => null,
    facts: () => ({ tasks: [], retention: [], slots: [], liveSessions: [], reportOnlyEligible: "x" }),
  });
  const id = "1800000000000-abcdef12";
  const entry = join(area.root, id);
  const manifest = join(entry, "manifest.json");
  const source = join(area.root, "..", "original");
  const record = { version: 1, id, kind: "folder", class: "leftover", source, originalPath: source,
    repoRoot: null, heldAt: 1, purgeAt: 2, bytes: 777, state: "moving" };
  mkdirSync(join(entry, "content"), { recursive: true });
  writeFileSync(manifest, JSON.stringify(record));
  const initial = await sweep.revalidateAttention();
  assert.equal(initial.issues.length, 1);
  assert.equal(initial.issues[0]?.targetKind, "holding-entry");
  const key = cleanupCaseKey(initial.issues[0]!.recovery!);
  dismissed.set(key.itemId, key.occurrence);
  sweep.refreshDismissals();

  // Reading a directory as a manifest fails even when the test worker can bypass file permissions.
  rmSync(manifest);
  mkdirSync(manifest);
  await assert.rejects(area.listStuck(), { code: "EISDIR" });
  await sweep.run("manual");
  for (const state of [sweep.attentionState(), await sweep.revalidateAttention()]) {
    assert.deepEqual(state.issues.map(issue => cleanupCaseKey(issue.recovery!)), [key]);
    assert.equal(state.visibleCases, 0);
  }
  rmSync(manifest, { recursive: true });
  writeFileSync(manifest, JSON.stringify({ ...record, state: "held" }));
  const resolved = await sweep.revalidateAttention();
  assert.equal(resolved.totalCases, 0);
  assert.deepEqual(resolved.issues, []);
  assert.deepEqual((await area.list()).map(item => item.id), [id]);
});

test("recovery keeps both missing cases across 64 sweeps and rechecks", async (t) => {
  const dir = root(t, "missing-");
  const repoRoot = join(dir, "repo");
  seedGitRepo(repoRoot);
  const scout = task("scout", { status: "cancelled", repoRoot, worktreePath: join(dir, "absent") });
  const { taskResourceGeneration } = await import("../src/server/task-resource-generation.ts");
  const hidden = new Map<string, string>();
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const lease = slot("q", { path: join(dir, "slot"), state: "quarantined", quarantineCategory: "observation", quarantineReason: "unknown occupancy PID 123" });
  const changes: WorktreeCleanupAttentionState[] = [];
  const w = sweepWorld(t, "dry-run", {
    recovery: () => true,
    dismissals: () => hidden,
    captures: () => [{ operationKey: "missing-report", status: "failed", taskId: scout.id, title: scout.title, scope: null,
      repos: [{ slot: "primary", primary: true, root: scout.worktreePath, label: "repo", head: null }] }],
    preview: noPreview,
    attentionChanged: state => changes.push(state),
    facts: () => ({
      tasks: [scout], slots: [lease], pools: [{ id: "pool", mainCheckoutRoot: repoRoot }],
      retention: [row("scout", { generation: taskResourceGeneration(scout), lastError: "archive capture failed" })],
      liveSessions: [], reportOnlyEligible: "x",
    }),
  });
  for (let i = 0; i < 64; i++) {
    await w.sweep.run("manual");
    if (i === 0) {
      for (const issue of w.sweep.attentionState().issues) {
        const key = cleanupCaseKey(issue.recovery!);
        hidden.set(key.itemId, key.occurrence);
        w.sweep.refreshDismissals();
        assert.equal(w.sweep.attentionState().visibleCases, 2 - hidden.size);
      }
    }
    const before = w.sweep.attentionState();
    assert.equal(before.issues.length, 2);
    assert.equal(before.visibleCases, 0);
    assert.deepEqual((await w.sweep.revalidateAttention()).issues, before.issues);
  }
  assert.equal(changes.length, 3, "one projection plus two dismissals");
  lease.activeLeaseId = "different";
  const replacement = await w.sweep.revalidateAttention();
  assert.equal(replacement.visibleCases, 1);
  assert.equal(replacement.issues[0]?.targetKind, "pool-slot");
  assert.deepEqual(changes[0]?.issues.map(issue => issue.recovery?.presence), ["missing", "missing"]);
});

test("recovery keeps an existing archive incident through retries until publication", async t => {
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const dir = root(t, "capture-retry-");
  const repoRoot = join(dir, "repo");
  seedGitRepo(repoRoot);
  const owner = task("retry", { repoRoot, worktreePath: join(dir, "missing") });
  const dismissed = new Map<string, string>();
  let status: "reserved" | "submitted" | "failed" | "published" = "reserved";
  const { sweep } = sweepWorld(t, "dry-run", {
    recovery: () => true, preview: noPreview, dismissals: () => dismissed,
    captures: () => status === "published" ? [] : [{ operationKey: "retry", status, taskId: owner.id, title: owner.title,
      scope: null, repos: [{ slot: "primary", primary: true, root: owner.worktreePath!, label: "repo", head: null }] }],
    facts: () => ({ tasks: [owner], slots: [], retention: [], liveSessions: [], reportOnlyEligible: "x" }),
  });
  assert.equal((await sweep.revalidateAttention()).totalCases, 0);
  status = "failed";
  const first = (await sweep.revalidateAttention()).issues[0]!.recovery!;
  const key = cleanupCaseKey(first);
  dismissed.set(key.itemId, key.occurrence);
  sweep.refreshDismissals();
  for (status of ["reserved", "submitted", "failed"] as const) {
    const retry = await sweep.revalidateAttention();
    assert.equal(retry.totalCases, 1);
    assert.equal(retry.visibleCases, 0);
    assert.equal(retry.issues[0]?.recovery?.incident, first.incident);
    assert.equal(sweep.caseOccurrence(key.itemId), key.occurrence);
  }
  status = "published";
  assert.equal((await sweep.revalidateAttention()).totalCases, 0);
});

test("recovery reopens only a changed blocker or registration and withdraws a resolved archive ask", async t => {
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const dir = root(t, "case-transitions-");
  const repoRoot = join(dir, "repo");
  const path = join(dir, "scout");
  seedGitRepo(repoRoot);
  gitIn(repoRoot, "worktree", "add", "--detach", path);
  rmSync(path, { recursive: true });
  const scout = task("scout", { repoRoot, worktreePath: path });
  const lease = slot("q", { path: join(dir, "slot"), state: "quarantined",
    quarantineCategory: "state", quarantineReason: "unknown occupancy" });
  const dismissed = new Map<string, string>();
  let pending = true;
  const { sweep } = sweepWorld(t, "dry-run", {
    recovery: () => true, dismissals: () => dismissed, preview: noPreview,
    captures: () => pending ? [{ operationKey: "report", status: "failed", taskId: scout.id, title: scout.title, scope: null,
      repos: [{ slot: "primary", primary: true, root: path, label: "repo", head: null }] }] : [],
    facts: () => ({ tasks: [scout], slots: [lease], pools: [{ id: "pool", mainCheckoutRoot: repoRoot }],
      retention: [], liveSessions: [], reportOnlyEligible: "x" }),
  });
  function dismiss(issue: WorktreeCleanupIssue) {
    const key = cleanupCaseKey(issue.recovery!);
    dismissed.set(key.itemId, key.occurrence);
    sweep.refreshDismissals();
  }
  function expectVisible(...ids: string[]) {
    const state = sweep.attentionState();
    const fold = foldAttention({ sessions: [], reviews: [], ensembles: [], dismissed, worktreeCleanupAttention: state });
    assert.equal(state.visibleCases, ids.length);
    assert.equal(fold.total, ids.length ? 1 : 0);
    assert.equal(inboxFigures(fold).asks, fold.total);
    const card = fold.items[0];
    assert.deepEqual(card?.kind === "worktree_cleanup" ? card.state.issues.map(issue => issue.id) : [], ids);
  }
  const initial = await sweep.revalidateAttention();
  const archive = initial.issues.find(issue => issue.recovery?.blocker === "archive")!;
  const pool = initial.issues.find(issue => issue.targetKind === "pool-slot")!;
  assert.equal(archive.recovery?.presence, "missing-registered");
  assert.equal(pool.recovery?.blocker, "occupancy");
  dismiss(archive);
  dismiss(pool);
  expectVisible();

  lease.quarantineReason = "inconsistent slot state";
  const changed = await sweep.revalidateAttention();
  const updated = changed.issues.find(issue => issue.id === pool.id)!;
  assert.equal(updated.recovery?.blocker, "quarantine");
  expectVisible(pool.id);
  dismiss(updated);
  expectVisible();

  gitIn(repoRoot, "worktree", "prune", "--expire", "now");
  await sweep.run("manual");
  const missing = sweep.attentionState().issues.find(issue => issue.id === archive.id);
  assert.equal(missing?.recovery?.presence, "missing");
  expectVisible(archive.id);
  pending = false;
  const resolved = await sweep.revalidateAttention();
  assert.deepEqual(resolved.issues.map(issue => issue.id), [pool.id]);
  expectVisible();
});

test("recovery resurfaces only the physically replaced checkout under the same owner and lease", async t => {
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const dir = root(t, "physical-replacement-");
  const repoRoot = join(dir, "repo");
  seedGitRepo(repoRoot);
  const tasks = ["target", "peer"].map(id => {
    const worktreePath = join(dir, id);
    gitIn(repoRoot, "worktree", "add", "--detach", worktreePath);
    return task(id, { repoRoot, worktreePath, provider: "mission", worktreeLeaseId: "lease-" + id });
  });
  const slots = tasks.map((owner, i) => slot(owner.id, {
    ordinal: i + 1, path: owner.worktreePath!, activeOwnerKey: owner.id + ":0", activeLeaseId: owner.worktreeLeaseId,
    state: "quarantined", quarantineCategory: "state", quarantineReason: "inconsistent slot state",
  }));
  const dismissed = new Map<string, string>();
  const { sweep } = sweepWorld(t, "dry-run", {
    recovery: () => true, dismissals: () => dismissed, preview: noPreview,
    facts: () => ({ tasks, slots, pools: [{ id: "pool", mainCheckoutRoot: repoRoot }],
      retention: [], liveSessions: [], reportOnlyEligible: "x" }),
  });
  const path = slots[0]!.path;
  const initial = await sweep.revalidateAttention();
  assert.equal(initial.issues.length, 2);
  const original = initial.issues.find(issue => issue.path === path)!.recovery!;
  const peer = initial.issues.find(issue => issue.path === slots[1]!.path)!;
  assert.equal(original.presence, "registered");
  assert.ok(original.physical);
  for (const issue of initial.issues) {
    const key = cleanupCaseKey(issue.recovery!);
    dismissed.set(key.itemId, key.occurrence);
  }
  sweep.refreshDismissals();
  assert.equal(sweep.attentionState().visibleCases, 0);

  // Keep the original inode allocated while restoring identical contents and
  // the same .git link at the registered path. No owner or lease changes.
  const parked = join(dir, "original");
  renameSync(path, parked);
  cpSync(parked, path, { recursive: true });
  const next = await sweep.revalidateAttention();
  const replacement = next.issues.find(issue => issue.path === path)!;
  const current = replacement.recovery!;
  assert.equal(current.caseId, original.caseId);
  assert.equal(current.resource, original.resource);
  assert.equal(current.repository, original.repository);
  assert.equal(current.presence, original.presence);
  assert.equal(current.blocker, original.blocker);
  assert.ok(current.physical);
  assert.notEqual(current.physical, original.physical);
  assert.notEqual(current.generation, original.generation);
  assert.notEqual(current.occurrence, original.occurrence);
  assert.deepEqual(next.issues.find(issue => issue.path === peer.path), peer);
  assert.equal(next.visibleCases, 1);
  const fold = foldAttention({ sessions: [], reviews: [], ensembles: [], dismissed, worktreeCleanupAttention: next });
  const card = fold.items[0];
  assert.ok(card?.kind === "worktree_cleanup");
  assert.deepEqual(card.state.issues, [replacement]);
  assert.equal(inboxFigures(fold).asks, 1);
});

test("recovery pages all observations, promotes undismissed peers and keeps Q&A selection bound to the lease", async t => {
  const dir = root(t, "pages-");
  const slots = Array.from({ length: 130 }, (_, i) => slot(String(i), {
    path: join(dir, String(i)), state: "quarantined", quarantineCategory: "state", quarantineReason: "unknown occupancy PID 5",
  }));
  const hidden = new Map<string, string>();
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const w = sweepWorld(t, "dry-run", {
    recovery: () => true, dismissals: () => hidden, preview: noPreview,
    facts: () => ({ tasks: [], slots, retention: [], liveSessions: [], reportOnlyEligible: "x" }),
  });
  const first = await w.sweep.revalidateAttention();
  assert.equal(first.issues.length, 128);
  assert.equal(w.sweep.casePage(128).issues.length, 2);
  for (const issue of first.issues) {
    const key = cleanupCaseKey(issue.recovery!);
    hidden.set(key.itemId, key.occurrence);
  }
  w.sweep.refreshDismissals();
  const next = w.sweep.attentionState();
  assert.equal(next.visibleCases, 2);
  assert.deepEqual(next.issues.slice(0, 2), w.sweep.casePage(128).issues);
  const target = next.issues[0]!;
  const changed = slots.find(s => "slot:" + s.id === target.recovery!.sourceId)!;
  w.sweep.beginQuestion({ id: "q", selectedIds: [target.id], question: "What changed?", now: 5 });
  changed.quarantineReason = "unknown occupancy PID 77";
  assert.deepEqual((await w.sweep.revalidateAttention()).savedSelectedIds, [target.id]);
  changed.activeLeaseId = "replacement";
  const answer = await w.sweep.completeQuestion({ id: "q", question: "What changed?", answerMarkdown: "Fixture",
    askedAt: 5, answeredAt: 6, inspectedIds: [target.id], fallbackReason: null });
  assert.deepEqual(answer.savedSelectedIds, []);
  assert.deepEqual(answer.qaHistory[0]?.inspectedIds, []);
  assert.equal(answer.totalCases, 130);
  assert.equal(answer.visibleCases, 2);
  assert.ok((answer.revision ?? 0) > (first.revision ?? 0));
});

test("recovery never ticks a case for the operator, not even one the older card had ticked", async t => {
  const { taskResourceGeneration } = await import("../src/server/task-resource-generation.ts");
  const dir = root(t, "unticked-");
  const repoRoot = join(dir, "repo");
  // Only a finished task's checkout in the app's own folder can be deleted from the card.
  const { WORKTREES_DIR } = await import("../src/server/config.ts");
  mkdirSync(WORKTREES_DIR, { recursive: true });
  const path = join(realpathSync(WORKTREES_DIR), "done");
  t.after(() => rmSync(path, { recursive: true, force: true }));
  seedGitRepo(repoRoot);
  gitIn(repoRoot, "worktree", "add", "-b", "done", path);
  writeFileSync(join(path, "notes.txt"), "only here");
  const done = task("done", { repoRoot, worktreePath: path, branch: "done", completedAt: 1 });
  const lease = slot("q", { path: join(dir, "slot"), state: "quarantined",
    quarantineCategory: "state", quarantineReason: "unknown occupancy" });
  let recovery = false;
  let slots: ReturnType<typeof slot>[] = [];
  const w = sweepWorld(t, "dry-run", {
    recovery: () => recovery, preview: DEFAULT_CLEANUP_PREVIEW,
    facts: () => ({ tasks: [done], slots, retention: [row(done.id, {
      generation: taskResourceGeneration(done), lastError: "checkout has untracked files" })], liveSessions: [], reportOnlyEligible: "x" }),
  });
  await w.sweep.run("manual");
  assert.deepEqual(w.sweep.attentionState().issues.map(issue => [issue.id, issue.defaultSelected]), [["task:done", true]], "the older card ticks it");
  w.sweep.beginQuestion({ id: "q", selectedIds: ["task:done"], question: "Safe?", now: 5 });
  assert.deepEqual(w.sweep.attentionState().savedSelectedIds, ["task:done"]);

  recovery = true;
  await w.sweep.refreshCapability();
  const first = w.sweep.attentionState();
  assert.equal(first.capability, "inspect");
  assert.equal(first.savedSelectedIds, null);
  assert.ok(first.issues.some(issue => issue.recovery?.checkout), "the case can be deleted from the card");
  slots = [lease];
  const arrived = await w.sweep.revalidateAttention();
  assert.equal(arrived.issues.length, 2);
  for (const issue of arrived.issues) assert.deepEqual([issue.defaultSelected, issue.cleanable], [false, false], issue.id);
});

test("ticks stored by a build that copied the older card's are cleared once, and later ones survive a restart", async t => {
  const { readCleanupProjection, writeCleanupProjection } = await import("../src/server/worktrees/cleanup-projection.ts");
  const clear = () => db.exec("DELETE FROM worktree_cleanup_projection");
  clear();
  t.after(clear);
  const lease = slot("q", { path: join(root(t, "ticks-"), "slot"), state: "quarantined",
    quarantineCategory: "state", quarantineReason: "unknown occupancy" });
  const start = () => sweepWorld(t, "dry-run", {
    recovery: () => true, preview: noPreview, readProjection: readCleanupProjection, saveProjection: writeCleanupProjection,
    facts: () => ({ tasks: [], slots: [lease], retention: [], liveSessions: [], reportOnlyEligible: "x" }),
  }).sweep;
  const first = start();
  const id = (await first.revalidateAttention()).issues[0]!.id;
  first.beginQuestion({ id: "q", selectedIds: [id], question: "Safe?", now: 5 });
  assert.deepEqual((await start().revalidateAttention()).savedSelectedIds, [id], "the operator's ticks survive a restart");

  // The same row as an earlier build wrote it.
  const stored = () => JSON.parse(String(db.prepare("SELECT observations FROM worktree_cleanup_projection").get()!.observations));
  const { operatorTicks, ...earlier } = stored();
  assert.equal(operatorTicks, true);
  assert.deepEqual(earlier.state.savedSelectedIds, [id]);
  db.prepare("UPDATE worktree_cleanup_projection SET observations = ?").run(JSON.stringify(earlier));
  const upgraded = start();
  const state = await upgraded.revalidateAttention();
  assert.equal(state.savedSelectedIds, null);
  assert.deepEqual(state.issues.map(issue => issue.id), [id], "only the ticks are dropped");
  upgraded.beginQuestion({ id: "q2", selectedIds: [id], question: "Safe?", now: 6 });
  assert.deepEqual((await start().revalidateAttention()).savedSelectedIds, [id], "cleared once, not on every start");
});

// Legacy archive failures have no presence evidence. Exercise the positive
// migration and crash paths with an identifiable, still-registered holding entry.
async function legacyHoldingFixture(t: TestContext) {
  const dir = root(t, "legacy-holding-");
  const repoRoot = join(dir, "repo");
  const originalPath = join(dir, "checkout");
  seedGitRepo(repoRoot);
  gitIn(repoRoot, "worktree", "add", "--detach", originalPath);
  const clock = { now: 1_900_000_000_000 };
  const area = gitHolding(dir, new Set(["remove"]), clock);
  await area.hold({ source: originalPath, originalPath, kind: "checkout", class: "check-residue", repoRoot, holdMs: DAY });
  clock.now += 2 * DAY;
  assert.equal((await area.purgeDue()).failed, 1);
  return {
    holding: area, leftovers: async () => null, preview: noPreview,
    facts: () => ({ tasks: [], slots: [], liveSessions: [], reportOnlyEligible: "x", retention: [] }),
  };
}

test("recovery migrates only the verified holding member of a mixed legacy dismissal once and rejects an unmatched hash", async t => {
  const { attentionDismissalKeys } = await import("../src/shared/inbox/fold.ts");
  const { dismissAttentionItems, listAttentionDismissals } = await import("../src/server/attention-dismissals.ts");
  const { writeCleanupProjection, readCleanupProjection, cleanupDismissals } =
    await import("../src/server/worktrees/cleanup-projection.ts");
  const { taskResourceGeneration } = await import("../src/server/task-resource-generation.ts");
  const repoRoot = root(t, "mixed-archive-");
  seedGitRepo(repoRoot);
  const scout = task("migrate", { repoRoot, worktreePath: join(repoRoot, "missing") });
  let recovery = false;
  let migrations = 0;
  const options: Partial<WorktreeSweepDeps> = {
    ...await legacyHoldingFixture(t),
    facts: () => ({ tasks: [scout], slots: [], liveSessions: [], reportOnlyEligible: "x",
      retention: [row(scout.id, { generation: taskResourceGeneration(scout), lastError: "archive capture failed" })] }),
    recovery: () => recovery, dismissals: cleanupDismissals,
    saveProjection: writeCleanupProjection, readProjection: readCleanupProjection,
    dismissalsChanged: () => { migrations++; },
  };
  const w = sweepWorld(t, "on", options);
  await w.sweep.run("manual");
  const legacy = w.state().attention;
  const keys = attentionDismissalKeys({ kind: "worktree_cleanup", id: "worktree-cleanup", state: legacy });
  assert.equal(dismissAttentionItems(keys.map(key => ({ ...key, basis: 0 })), 100).stored, true);
  recovery = true;
  const mismatch = sweepWorld(t, "on", {
    ...options, readState: () => ({ ...w.state(), attention: { ...legacy, resurfaceRevision: 99 } }),
  });
  assert.equal((await mismatch.sweep.revalidateAttention()).visibleCases, 2);
  assert.equal(migrations, 0);
  db.exec("DELETE FROM worktree_cleanup_projection");
  const first = await w.sweep.revalidateAttention();
  assert.equal(first.visibleCases, 1);
  assert.equal(first.issues[0]?.recovery?.blocker, "archive");
  assert.equal(first.issues[1]?.recovery?.blocker, "holding");
  assert.equal(w.state().runs.length, 1);
  assert.equal(listAttentionDismissals().filter(item => item.itemId.startsWith("cleanup-case:")).length, 1);
  const restart = sweepWorld(t, "on", { ...options, readState: w.state });
  const after = await restart.sweep.revalidateAttention();
  assert.equal(after.visibleCases, 1);
  assert.deepEqual(first.issues, after.issues);
  assert.equal(migrations, 1);
});

test("recovery requires case metadata on both persisted pages while legacy issues remain readable", async t => {
  const { readCleanupProjection } = await import("../src/server/worktrees/cleanup-projection.ts");
  const { WorktreeCleanupIssueSchema, CleanupCasePageSchema } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const w = attentionWorld(t, "dry-run");
  await w.sweep.run("manual");
  const state = { ...w.sweep.attentionState(), capability: "inspect" };
  const issues = state.issues;
  assert.ok(issues.length);
  assert.ok(WorktreeCleanupIssueSchema.safeParse(issues[0]).success);
  assert.equal(CleanupCasePageSchema.safeParse({ issues, total: issues.length, revision: 1, dismissed: {} }).success, false);
  db.exec("SAVEPOINT invalid_projection");
  try {
    for (const projection of [{ state, cases: [] }, { state: { ...state, issues: [] }, cases: issues }]) {
      db.prepare("INSERT OR REPLACE INTO worktree_cleanup_projection VALUES (1, ?)").run(JSON.stringify(projection));
      assert.equal(readCleanupProjection(), null);
    }
  } finally {
    db.exec("ROLLBACK TO invalid_projection; RELEASE invalid_projection");
  }
});

test("recovery joins a proved slot alias, keeps a distinct frozen capture, and treats unreadable inventory as uncertain", async t => {
  const dir = root(t, "alias-");
  const repoRoot = join(dir, "repo");
  seedGitRepo(repoRoot);
  const path = join(dir, "checkout");
  const owner = task("owner", { repoRoot, worktreePath: path, provider: "mission", worktreeLeaseId: "lease-q" });
  const lease = slot("q", { path, activeOwnerKey: "owner:0", state: "quarantined", quarantineCategory: "state", quarantineReason: "dirty" });
  const { taskResourceGeneration } = await import("../src/server/task-resource-generation.ts");
  const w = sweepWorld(t, "dry-run", {
    recovery: () => true, preview: noPreview,
    facts: () => ({ tasks: [owner], retention: [row(owner.id, { generation: taskResourceGeneration(owner), lastError: "untracked files" })],
      slots: [lease], pools: [{ id: "pool", mainCheckoutRoot: repoRoot }], liveSessions: [], reportOnlyEligible: "x" }),
    captures: () => [{ operationKey: "job", status: "failed", taskId: owner.id, title: owner.title, scope: null,
      repos: [{ slot: "primary", primary: true, root: path, label: "repo", head: null }] }],
  });
  const before = await w.sweep.revalidateAttention();
  assert.equal(before.issues.length, 2);
  assert.ok(before.issues.every(issue => issue.recovery?.presence === "missing"));
  renameSync(repoRoot, join(dir, "unavailable"));
  const uncertain = await w.sweep.revalidateAttention();
  assert.ok(uncertain.issues.every(issue => issue.recovery?.presence === "unknown"));
  assert.deepEqual(uncertain.issues.map(issue => issue.recovery?.occurrence), before.issues.map(issue => issue.recovery?.occurrence));
  assert.equal(w.scheduled.length, 1);
  owner.worktreePath = null;
  const later = await w.sweep.revalidateAttention();
  assert.equal(later.issues.find(i => i.recovery?.blocker === "archive")?.id, before.issues.find(i => i.recovery?.blocker === "archive")?.id);
});

test("recovery tracks each frozen capture slot when only a secondary checkout is missing", async t => {
  const { scoutRepoSlots } = await import("../src/server/scouts/repos.ts");
  const { taskResourceGeneration } = await import("../src/server/task-resource-generation.ts");
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const dir = root(t, "multi-capture-");
  function checkout(name: string) {
    const repoRoot = join(dir, name);
    const worktreePath = join(dir, name + "-checkout");
    seedGitRepo(repoRoot);
    gitIn(repoRoot, "worktree", "add", "--detach", worktreePath);
    return { repoRoot, worktreePath };
  }
  const first = checkout("primary");
  const second = checkout("secondary");
  const owner = task("multi", { ...first, extraRepos: [{ ...second, branch: null, provider: "git",
    worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null }] });
  const repos = scoutRepoSlots(owner);
  gitIn(second.repoRoot, "worktree", "remove", second.worktreePath);
  const dismissed = new Map<string, string>();
  const job = { operationKey: "multi-report", status: "failed" as const, taskId: owner.id, title: owner.title, repos };
  const deps: Partial<WorktreeSweepDeps> = {
    recovery: () => true, preview: noPreview, dismissals: () => dismissed,
    captures: () => [{ ...job, scope: null }],
    facts: () => ({ tasks: [owner], slots: [], liveSessions: [], reportOnlyEligible: "x",
      retention: [row(owner.id, { generation: taskResourceGeneration(owner), lastError: "archive capture failed" })] }),
  };
  const { sweep } = sweepWorld(t, "dry-run", deps);
  await sweep.run("manual");
  const initial = sweep.attentionState();
  assert.equal(initial.totalCases, 2);
  const present = initial.issues.find(issue => issue.path === first.worktreePath)!;
  const absent = initial.issues.find(issue => issue.path === second.worktreePath)!;
  assert.equal(present.recovery?.presence, "registered");
  assert.equal(absent.recovery?.presence, "missing");
  assert.equal(absent.repoRoot, second.repoRoot);
  assert.notEqual(present.recovery?.caseId, absent.recovery?.caseId);
  const key = cleanupCaseKey(present.recovery!);
  dismissed.set(key.itemId, key.occurrence);
  repos.reverse();
  owner.extraRepos[0]!.worktreePath = null;
  const again = await sweep.revalidateAttention();
  assert.equal(again.visibleCases, 1);
  assert.equal(again.issues[0]?.id, absent.id);
  assert.equal(again.issues[0]?.recovery?.presence, "missing");
  owner.extraRepos[0]!.worktreePath = second.worktreePath;
  const scoped = sweepWorld(t, "dry-run", { ...deps, captures: () => [
    { ...job, operationKey: "scoped", scope: { slot: "repo-02", directory: "reports" } },
  ] });
  assert.deepEqual((await scoped.sweep.revalidateAttention()).issues.map(issue => issue.path), [second.worktreePath]);
});

test("recovery never transfers a legacy slot dismissal to a replacement lease at the same path", async t => {
  const { attentionDismissalKeys } = await import("../src/shared/inbox/fold.ts");
  const { dismissAttentionItems, listAttentionDismissals } = await import("../src/server/attention-dismissals.ts");
  const { writeCleanupProjection, cleanupDismissals } = await import("../src/server/worktrees/cleanup-projection.ts");
  const dir = root(t, "legacy-lease-");
  const repoRoot = join(dir, "repo");
  seedGitRepo(repoRoot);
  const path = join(dir, "slot");
  gitIn(repoRoot, "worktree", "add", "--detach", path);
  const lease = slot("same", { path, state: "quarantined", quarantineCategory: "state", quarantineReason: "dirty" });
  let enabled = false;
  const w = sweepWorld(t, "dry-run", {
    recovery: () => enabled, preview: noPreview, dismissals: cleanupDismissals, saveProjection: writeCleanupProjection,
    facts: () => ({ tasks: [], retention: [], slots: [lease], pools: [{ id: "pool", mainCheckoutRoot: repoRoot }],
      liveSessions: [], reportOnlyEligible: "x" }),
  });
  await w.sweep.run("manual");
  const legacy = w.state().attention;
  assert.deepEqual(legacy.issues.map(issue => issue.targetKind), ["pool-slot"]);
  const [key] = attentionDismissalKeys({ kind: "worktree_cleanup", id: "worktree-cleanup", state: legacy });
  const basis = listAttentionDismissals().find(row => row.itemId === key!.itemId)?.revision ?? 0;
  assert.equal(dismissAttentionItems([{ ...key!, basis }], Date.now()).stored, true);
  const prior = listAttentionDismissals();
  lease.activeLeaseId = "replacement";
  enabled = true;
  assert.equal((await w.sweep.revalidateAttention()).visibleCases, 1);
  assert.deepEqual(listAttentionDismissals(), prior);
});

test("recovery renews the occurrence only after a confirmed healthy interval on the same lease", async t => {
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const dir = root(t, "recurring-");
  const repoRoot = join(dir, "repo");
  seedGitRepo(repoRoot);
  const path = join(dir, "slot");
  gitIn(repoRoot, "worktree", "add", "--detach", path);
  const owner = task("owner", { repoRoot, worktreePath: path, provider: "mission", worktreeLeaseId: "lease-q" });
  const lease = slot("q", { path, activeOwnerKey: "owner:0", state: "quarantined", quarantineCategory: "state", quarantineReason: "dirty" });
  const dismissed = new Map<string, string>();
  let stored: import("../src/server/worktrees/cleanup-projection.ts").CleanupProjection | null = null;
  const start = () => sweepWorld(t, "dry-run", {
    recovery: () => true, preview: noPreview, dismissals: () => dismissed,
    readProjection: () => structuredClone(stored), saveProjection: projection => { stored = projection; return { projection, migrated: false }; },
    facts: () => ({ tasks: [owner], slots: [lease], retention: [], pools: [{ id: "pool", mainCheckoutRoot: repoRoot }],
      liveSessions: [], reportOnlyEligible: "x" }),
  }).sweep;
  let sweep = start();
  const original = (await sweep.revalidateAttention()).issues[0]!.recovery!;
  const key = cleanupCaseKey(original);
  dismissed.set(key.itemId, key.occurrence);
  sweep.refreshDismissals();
  sweep = start();
  assert.equal((await sweep.revalidateAttention()).visibleCases, 0);
  lease.state = "leased";
  await sweep.run("manual");
  assert.equal(sweep.attentionState().totalCases, 0);
  lease.state = "quarantined";
  sweep = start();
  const again = await sweep.revalidateAttention();
  const current = again.issues[0]!.recovery!;
  assert.equal(again.visibleCases, 1);
  assert.equal(current.caseId, original.caseId);
  assert.equal(current.generation, original.generation);
  assert.notEqual(current.occurrence, original.occurrence);
  assert.equal(sweep.caseOccurrence(key.itemId), current.occurrence);
  dismissed.set(key.itemId, current.occurrence);
  assert.equal((await sweep.revalidateAttention()).visibleCases, 0);
});

test("recovery preserves a new leftover when a concurrent recheck supersedes the sweep preview", async t => {
  const started = deferred();
  const release = deferred();
  const changes: WorktreeCleanupAttentionState[] = [];
  let first = true;
  const { sweep, leftover } = sweepWorld(t, "dry-run", {
    recovery: () => true, attentionChanged: state => changes.push(state),
    preview: { ...noPreview, status: async path => {
      if (first) {
        first = false;
        started.resolve();
        await release.promise;
      }
      return noPreview.status(path);
    } },
    runLeftover: async () => ({ kind: "skipped", needsOperator: true, reasons: ["untracked files"], targets: [] }),
  });
  const running = sweep.run("manual");
  await started.promise;
  const newer = await sweep.revalidateAttention();
  release.resolve();
  await running;
  assert.equal(newer.visibleCases, 1);
  assert.deepEqual(sweep.casePage(0).issues.map(issue => issue.path), [leftover]);
  assert.deepEqual(changes, [newer]);
  assert.equal(inboxFigures(foldAttention({ sessions: [], reviews: [], ensembles: [], worktreeCleanupAttention: newer })).asks, 1);
});

test("startup launches recovery inspection only after binding HTTP and handles rejection", () => {
  const source = readFileSync(new URL("../src/server/index.ts", import.meta.url), "utf8");
  const listen = source.indexOf("const server = serve(");
  const inspect = source.indexOf("void worktreeSweep.revalidateAttention().catch(");
  assert.ok(listen >= 0 && inspect > listen && inspect < source.indexOf("async function shutdown"));
  assert.ok(!source.slice(0, listen).includes("worktreeSweep.revalidateAttention()"));
});

test("a superseded quarantine preview still renews a dismissed occupancy occurrence", async t => {
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const lease = slot("overlap", { path: root(t, "overlap-"), state: "quarantined",
    quarantineCategory: "state", quarantineReason: "unknown occupancy" });
  const dismissed = new Map<string, string>();
  const changes: WorktreeCleanupAttentionState[] = [];
  const started = deferred();
  const release = deferred();
  let pause = false;
  const { sweep } = sweepWorld(t, "dry-run", {
    recovery: () => true, dismissals: () => dismissed, attentionChanged: state => changes.push(state),
    facts: () => ({ tasks: [], slots: [{ ...lease }], liveSessions: [], retention: [], reportOnlyEligible: "x" }),
    preview: { ...noPreview, status: async path => {
      if (pause) {
        pause = false;
        started.resolve();
        await release.promise;
      }
      return noPreview.status(path);
    } },
  });
  const first = (await sweep.revalidateAttention()).issues[0]!.recovery!;
  assert.equal(first.blocker, "occupancy");
  const key = cleanupCaseKey(first);
  dismissed.set(key.itemId, key.occurrence);
  sweep.refreshDismissals();
  assert.equal(sweep.attentionState().visibleCases, 0);
  changes.length = 0;
  pause = true;
  lease.quarantineReason = "inconsistent slot state";
  const slow = sweep.revalidateAttention();
  await started.promise;
  lease.quarantineReason = "unknown occupancy";
  const current = await sweep.revalidateAttention();
  release.resolve();
  assert.deepEqual(await slow, current);
  const renewed = current.issues[0]!.recovery!;
  assert.equal(renewed.blocker, first.blocker);
  assert.equal(renewed.incident, first.incident);
  assert.notEqual(renewed.occurrence, first.occurrence);
  assert.equal(current.visibleCases, 1);
  assert.equal(inboxFigures(foldAttention({ sessions: [], reviews: [], ensembles: [], dismissed, worktreeCleanupAttention: current })).asks, 1);
  assert.deepEqual(await sweep.revalidateAttention(), current);
  assert.deepEqual(changes, [current]);
});

test("a superseded preview cannot replace a later lease or announce another cleanup change", async t => {
  const path = root(t, "superseded-");
  const lease = slot("slow", { path, state: "quarantined", quarantineCategory: "state" });
  const started = deferred();
  const release = deferred();
  let wait = true;
  const changes: WorktreeCleanupAttentionState[] = [];
  const w = sweepWorld(t, "dry-run", {
    recovery: () => true,
    facts: () => ({ tasks: [], slots: [lease], liveSessions: [], retention: [], reportOnlyEligible: "x" }),
    preview: { ...noPreview, status: async target => {
      if (wait) {
        wait = false;
        started.resolve();
        await release.promise;
      }
      return noPreview.status(target);
    } },
    attentionChanged: state => changes.push(state),
  });
  const slower = w.sweep.revalidateAttention();
  await started.promise;
  lease.activeLeaseId = "new";
  const newer = await w.sweep.revalidateAttention();
  release.resolve();
  assert.deepEqual(await slower, newer);
  assert.deepEqual(changes, [newer]);
  assert.deepEqual(await w.sweep.revalidateAttention(), newer);
});

test("recovery rolls back the migrated dismissal if its first projection fails, then retries once on restart", async t => {
  const { attentionDismissalKeys } = await import("../src/shared/inbox/fold.ts");
  const { dismissAttentionItems, listAttentionDismissals } = await import("../src/server/attention-dismissals.ts");
  const { writeCleanupProjection, readCleanupProjection, cleanupDismissals } =
    await import("../src/server/worktrees/cleanup-projection.ts");
  const fixture = await legacyHoldingFixture(t);
  const legacy = sweepWorld(t, "on", fixture);
  await legacy.sweep.run("manual");
  const [key] = attentionDismissalKeys({ kind: "worktree_cleanup", id: "worktree-cleanup", state: legacy.state().attention });
  const basis = listAttentionDismissals().find(item => item.itemId === key!.itemId)?.revision ?? 0;
  assert.equal(dismissAttentionItems([{ ...key!, basis }], 100).stored, true);
  const before = listAttentionDismissals();
  const events: WorktreeCleanupAttentionState[] = [];
  let notifications = 0;
  const restart = () => sweepWorld(t, "on", {
    ...fixture, recovery: () => true, readState: legacy.state, dismissals: cleanupDismissals,
    readProjection: readCleanupProjection, saveProjection: writeCleanupProjection,
    dismissalsChanged: () => {
      assert.equal(db.isTransaction, false);
      assert.equal(readCleanupProjection()?.state.visibleCases, 0);
      notifications++;
    },
    attentionChanged: state => events.push(state),
  }).sweep;
  db.exec("DELETE FROM worktree_cleanup_projection");
  db.exec(`CREATE TEMP TRIGGER fail_projection BEFORE INSERT ON worktree_cleanup_projection
    BEGIN SELECT RAISE(ABORT, 'interrupted projection'); END`);
  try {
    await assert.rejects(restart().revalidateAttention(), /interrupted projection/);
  } finally {
    db.exec("DROP TRIGGER fail_projection");
  }
  assert.equal(readCleanupProjection(), null);
  assert.deepEqual(events, []);
  assert.equal(notifications, 0);
  assert.deepEqual(listAttentionDismissals(), before);
  const committed = await restart().revalidateAttention();
  assert.equal(committed.visibleCases, 0);
  assert.equal(committed.totalCases, 1);
  assert.deepEqual(readCleanupProjection()?.state, committed);
  const after = listAttentionDismissals();
  assert.equal(after.length, before.length + 1);
  assert.equal(after[0]!.occurrence, committed.issues[0]!.recovery!.occurrence);
  const restarted = await restart().revalidateAttention();
  assert.equal(restarted.visibleCases, 0);
  assert.deepEqual(restarted.issues, committed.issues);
  assert.deepEqual(listAttentionDismissals(), after);
  assert.equal(notifications, 1);
});

test("recovery keeps the frozen archive case but invalidates a dismissal when its physical source is replaced", async t => {
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const { scoutRepoSlots } = await import("../src/server/scouts/repos.ts");
  const dir = root(t, "archive-replacement-");
  const repoRoot = join(dir, "repo");
  const path = join(dir, "capture");
  seedGitRepo(repoRoot);
  gitIn(repoRoot, "worktree", "add", "--detach", path);
  const owner = task("capture", { repoRoot, worktreePath: path });
  const job = { taskId: owner.id, operationKey: "frozen", status: "failed" as const, scope: null, repos: scoutRepoSlots(owner), title: owner.title };
  const dismissed = new Map<string, string>();
  const { sweep } = sweepWorld(t, "dry-run", {
    recovery: () => true, preview: noPreview, captures: () => [job], dismissals: () => dismissed,
    facts: () => ({ tasks: [owner], slots: [], retention: [], liveSessions: [], reportOnlyEligible: "x" }),
  });
  const initial = (await sweep.revalidateAttention()).issues[0]!.recovery!;
  assert.equal(initial.presence, "registered");
  const key = cleanupCaseKey(initial);
  dismissed.set(key.itemId, key.occurrence);
  await sweep.run("manual");
  assert.equal(sweep.attentionState().visibleCases, 0);
  const parked = join(dir, "original");
  renameSync(path, parked);
  cpSync(parked, path, { recursive: true });
  const state = await sweep.revalidateAttention();
  const next = state.issues[0]!.recovery!;
  assert.equal(next.caseId, initial.caseId);
  assert.equal(next.presence, initial.presence);
  assert.equal(next.blocker, "archive");
  assert.notEqual(next.physical, initial.physical);
  assert.notEqual(next.generation, initial.generation);
  assert.notEqual(next.occurrence, initial.occurrence);
  assert.equal(state.visibleCases, 1);
  assert.deepEqual(await sweep.revalidateAttention(), state);
});

test("recovery publishes during sustained rechecks and coalesces the burst into a trailing inspection", async t => {
  const path = root(t, "recheck-burst-");
  const lease = slot("burst", { path, state: "quarantined", quarantineCategory: "state" });
  const starts = [deferred(), deferred(), deferred()];
  const gates = [deferred(), deferred(), deferred()];
  const settled = deferred();
  const changes: WorktreeCleanupAttentionState[] = [];
  let calls = 0;
  const { sweep } = sweepWorld(t, "dry-run", {
    recovery: () => true, attentionChanged: state => {
      changes.push(state);
      if (changes.length === 3) settled.resolve();
    },
    facts: () => ({ tasks: [], slots: [{ ...lease }], retention: [], liveSessions: [], reportOnlyEligible: "x" }),
    preview: { ...noPreview, status: async target => {
      const index = calls++;
      starts[index]?.resolve();
      await gates[index]?.promise;
      return noPreview.status(target);
    } },
  });
  const first = sweep.revalidateAttention();
  await starts[0]!.promise;
  lease.activeLeaseId = "next";
  const second = sweep.revalidateAttention();
  await starts[1]!.promise;
  gates[0]!.resolve();
  await first;
  lease.activeLeaseId = "latest";
  const burst = Array.from({ length: 12 }, () => sweep.revalidateAttention());
  gates[1]!.resolve();
  const published = await second;
  await starts[2]!.promise;
  assert.equal(published.visibleCases, 1);
  assert.deepEqual(changes, [published]);
  lease.activeLeaseId = "final";
  const after = Array.from({ length: 12 }, () => sweep.revalidateAttention());
  gates[2]!.resolve();
  await Promise.all([...burst, ...after, settled.promise]);
  assert.equal(changes.length, 3);
  assert.equal(new Set(changes.map(state => state.issues[0]!.id)).size, 3);
  assert.deepEqual(sweep.attentionState(), changes[2]);
  assert.equal(calls, 4);
});

test("recovery resurfaces a failed purge after repairing a dismissed move in the same sweep", async t => {
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const dir = root(t, "holding-transition-");
  const repoRoot = join(dir, "repo");
  const originalPath = join(dir, "checkout");
  seedGitRepo(repoRoot);
  gitIn(repoRoot, "worktree", "add", "--detach", originalPath);
  const clock = { now: 1_900_000_000_000 };
  const failing = new Set(["repair", "remove"]);
  const area = gitHolding(dir, failing, clock);
  const held = await area.hold({ source: originalPath, originalPath, kind: "checkout", class: "check-residue", repoRoot, holdMs: DAY });
  // Simulate an interruption after Git moved the checkout but before the manifest advanced.
  const manifest = join(area.root, held.id, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), state: "moving" }));
  clock.now += 2 * DAY;
  const dismissed = new Map<string, string>();
  const { sweep } = sweepWorld(t, "on", {
    holding: area, now: () => clock.now, recovery: () => true, dismissals: () => dismissed,
    preview: noPreview, leftovers: async () => null,
    facts: () => ({ tasks: [], retention: [], slots: [], liveSessions: [], reportOnlyEligible: "x" }),
  });
  function checkAsks(expected: number) {
    const state = sweep.attentionState();
    const inbox = foldAttention({ sessions: [], reviews: [], ensembles: [], dismissed, worktreeCleanupAttention: state });
    assert.equal(state.totalCases, 1);
    assert.equal(state.visibleCases, expected);
    assert.equal(inbox.total, expected);
    assert.equal(inboxFigures(inbox).asks, expected);
    return state.issues[0]!.recovery!;
  }
  await sweep.run("manual");
  const move = checkAsks(1);
  assert.equal((await area.listStuck())[0]?.state, "moving");
  assert.equal(move.presence, "registered");
  const key = cleanupCaseKey(move);
  dismissed.set(key.itemId, key.occurrence);
  sweep.refreshDismissals();
  checkAsks(0);

  // Reconcile succeeds and the overdue purge fails before another observation is published.
  failing.delete("repair");
  await sweep.run("manual");
  assert.equal((await area.listStuck())[0]?.state, "purging");
  const purge = checkAsks(1);
  assert.equal(move.holdingState, "moving");
  assert.equal(purge.holdingState, "purging");
  assert.equal(purge.caseId, move.caseId);
  assert.equal(purge.generation, move.generation);
  assert.equal(purge.incident, move.incident);
  assert.equal(purge.presence, move.presence);
  assert.equal(purge.actionability, move.actionability);
  assert.notEqual(purge.occurrence, move.occurrence);
  assert.equal(sweep.caseOccurrence(key.itemId), purge.occurrence);
  dismissed.set(key.itemId, purge.occurrence);
  sweep.refreshDismissals();
  for (let i = 0; i < 2; i++) {
    await sweep.run("manual");
    assert.equal(checkAsks(0).occurrence, purge.occurrence);
    await sweep.revalidateAttention();
    assert.equal(checkAsks(0).occurrence, purge.occurrence);
  }
  assert.ok(existsSync(join(area.root, held.id, "content", ".git")));
});

test("recovery distinguishes holding operations even with identical reasons and unknown Git presence", async t => {
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const dismissed = new Map<string, string>();
  const { sweep, area } = sweepWorld(t, "dry-run", {
    recovery: () => true, dismissals: () => dismissed, preview: noPreview, leftovers: async () => null,
    facts: () => ({ tasks: [], retention: [], slots: [], liveSessions: [], reportOnlyEligible: "x" }),
  });
  const id = "1900000000000-aabbccdd";
  const entry = join(area.root, id);
  const manifest = join(entry, "manifest.json");
  const source = join(area.root, "..", "original");
  const record = { version: 1, id, kind: "folder", class: "leftover", originalPath: source, source,
    repoRoot: null, heldAt: 1, purgeAt: 2, bytes: 4 };
  mkdirSync(join(entry, "content"), { recursive: true });
  writeFileSync(manifest, JSON.stringify({ ...record, state: "moving" }));
  const move = (await sweep.revalidateAttention()).issues[0]!;
  const key = cleanupCaseKey(move.recovery!);
  dismissed.set(key.itemId, key.occurrence);
  sweep.refreshDismissals();
  assert.equal(sweep.attentionState().visibleCases, 0);
  writeFileSync(manifest, JSON.stringify({ ...record, state: "restoring" }));
  const next = await sweep.revalidateAttention();
  const restore = next.issues[0]!;
  assert.equal(restore.id, move.id);
  assert.equal(restore.reason, move.reason);
  assert.equal(restore.recovery?.presence, "unknown");
  assert.equal(restore.recovery?.holdingState, "restoring");
  assert.notEqual(restore.recovery?.occurrence, key.occurrence);
  assert.equal(next.visibleCases, 1);
});

test("recovery keeps a dismissed interrupted purge stable through alternating Dry run sweeps and rechecks", async t => {
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const dismissed = new Map<string, string>();
  const { sweep, area } = sweepWorld(t, "dry-run", {
    recovery: () => true, dismissals: () => dismissed, preview: noPreview, leftovers: async () => null,
    facts: () => ({ tasks: [], retention: [], slots: [], liveSessions: [], reportOnlyEligible: "x" }),
  });
  const id = "1900000000000-abcdef12";
  const entry = join(area.root, id);
  const file = join(entry, "content", "kept.txt");
  mkdirSync(join(entry, "content"), { recursive: true });
  writeFileSync(file, "kept");
  writeFileSync(join(entry, "manifest.json"), JSON.stringify({
    version: 1, id, kind: "folder", class: "leftover", originalPath: join(area.root, "..", "x"),
    source: join(area.root, "..", ".x"), heldAt: 1, purgeAt: 2, bytes: 4, state: "purging",
  }));
  const initial = await sweep.revalidateAttention();
  assert.equal(initial.visibleCases, 1);
  const key = cleanupCaseKey(initial.issues[0]!.recovery!);
  assert.match(initial.issues[0]!.reason, /waiting for automatic cleanup/);
  const asks = (state: WorktreeCleanupAttentionState) => {
    const fold = foldAttention({ sessions: [], reviews: [], ensembles: [], dismissed, worktreeCleanupAttention: state });
    assert.equal(inboxFigures(fold).asks, fold.total);
    return fold.total;
  };
  assert.equal(asks(initial), 1);
  dismissed.set(key.itemId, key.occurrence);
  sweep.refreshDismissals();
  for (let i = 0; i < 3; i++) {
    await sweep.run("manual");
    for (const state of [sweep.attentionState(), await sweep.revalidateAttention()]) {
      assert.deepEqual(state.issues.map(issue => cleanupCaseKey(issue.recovery!)), [key]);
      assert.equal(state.visibleCases, 0);
      assert.equal(asks(state), 0);
    }
    assert.equal(readFileSync(file, "utf8"), "kept");
  }
});

test("recovery shows missing archive sources as one Inbox and desktop ask after a legacy dismissal before checkout loss", async t => {
  const { attentionDismissalKeys } = await import("../src/shared/inbox/fold.ts");
  const { dismissAttentionItems, listAttentionDismissals } = await import("../src/server/attention-dismissals.ts");
  const { writeCleanupProjection, readCleanupProjection, cleanupDismissals } =
    await import("../src/server/worktrees/cleanup-projection.ts");
  const { taskResourceGeneration } = await import("../src/server/task-resource-generation.ts");
  const dir = root(t, "archive-before-preview-");
  const repoRoot = join(dir, "repo");
  seedGitRepo(repoRoot);
  const removed = join(dir, "removed");
  const stale = join(dir, "stale");
  const absent = join(dir, "already-missing");
  const scouts = [removed, stale, absent].map((worktreePath, i) => task("scout-" + i, { repoRoot, worktreePath }));
  gitIn(repoRoot, "worktree", "add", "--detach", removed);
  gitIn(repoRoot, "worktree", "add", "--detach", stale);
  const facts = () => ({ tasks: scouts, slots: [], liveSessions: [], reportOnlyEligible: "x",
    retention: scouts.map(scout => row(scout.id, {
      generation: taskResourceGeneration(scout), lastError: "archive capture failed",
    })) });
  const legacy = sweepWorld(t, "dry-run", { facts, preview: noPreview });
  await legacy.sweep.run("manual");
  const state = legacy.state().attention;
  assert.equal(state.issues.length, 3);
  const [key] = attentionDismissalKeys({ kind: "worktree_cleanup", id: "worktree-cleanup", state });
  const basis = listAttentionDismissals().find(item => item.itemId === key!.itemId)?.revision ?? 0;
  assert.equal(dismissAttentionItems([{ ...key!, basis }], 100).stored, true);
  const before = listAttentionDismissals();
  const fold = (attention: WorktreeCleanupAttentionState) => foldAttention({
    sessions: [], reviews: [], ensembles: [], dismissed: cleanupDismissals(), worktreeCleanupAttention: attention,
  });
  assert.equal(fold(state).total, 0);
  gitIn(repoRoot, "worktree", "remove", removed);
  rmSync(stale, { recursive: true });
  db.exec("DELETE FROM worktree_cleanup_projection");
  const start = () => sweepWorld(t, "dry-run", {
    facts, recovery: () => true, preview: noPreview, readState: legacy.state, dismissals: cleanupDismissals,
    readProjection: readCleanupProjection, saveProjection: writeCleanupProjection,
  }).sweep;
  const sweep = start();
  const initial = await sweep.revalidateAttention();
  assert.deepEqual(Object.fromEntries(initial.issues.map(issue => [issue.path, issue.recovery?.presence])), {
    [removed]: "missing", [stale]: "missing-registered", [absent]: "missing",
  });
  for (const current of [initial, await sweep.revalidateAttention(), await start().revalidateAttention()]) {
    assert.equal(current.visibleCases, 3);
    assert.deepEqual(current.issues, initial.issues);
    const inbox = fold(current);
    assert.equal(inbox.total, 1);
    assert.equal(inboxFigures(inbox).asks, 1);
    assert.deepEqual(listAttentionDismissals(), before);
  }
});

test("recovery keeps a returning occupancy blocker visible after quarantine without an intermediate dismissal", async t => {
  const { cleanupCaseKey } = await import("../src/shared/worktree-automatic-cleanup.ts");
  const { readCleanupProjection, writeCleanupProjection } = await import("../src/server/worktrees/cleanup-projection.ts");
  const dir = root(t, "returning-blocker-");
  const repoRoot = join(dir, "repo");
  seedGitRepo(repoRoot);
  const lease = slot("cycle", { path: join(dir, "slot"), state: "quarantined",
    quarantineCategory: "state", quarantineReason: "unknown occupancy" });
  gitIn(repoRoot, "worktree", "add", "--detach", lease.path);
  const dismissed = new Map<string, string>();
  const start = () => sweepWorld(t, "dry-run", {
    recovery: () => true, preview: noPreview, dismissals: () => dismissed,
    readProjection: readCleanupProjection, saveProjection: writeCleanupProjection,
    facts: () => ({ tasks: [], slots: [lease], retention: [], liveSessions: [],
      pools: [{ id: "pool", mainCheckoutRoot: repoRoot }], reportOnlyEligible: "x" }),
  }).sweep;
  let sweep = start();
  function checkAsks(expected: number) {
    const state = sweep.attentionState();
    const inbox = foldAttention({ sessions: [], reviews: [], ensembles: [], dismissed, worktreeCleanupAttention: state });
    assert.equal(state.totalCases, 1);
    assert.equal(state.visibleCases, expected);
    assert.equal(inbox.total, expected);
    assert.equal(inboxFigures(inbox).asks, expected);
    return state.issues[0]!.recovery!;
  }
  await sweep.revalidateAttention();
  const first = checkAsks(1);
  assert.equal(first.blocker, "occupancy");
  assert.equal(first.presence, "registered");
  const key = cleanupCaseKey(first);
  dismissed.set(key.itemId, key.occurrence);
  sweep.refreshDismissals();
  checkAsks(0);

  lease.quarantineReason = "inconsistent slot state";
  await sweep.run("manual");
  const intermediate = checkAsks(1);
  assert.equal(intermediate.blocker, "quarantine");
  // Leave the original decision in the ledger across the return to occupancy.
  lease.quarantineReason = "unknown occupancy";
  await sweep.revalidateAttention();
  const returned = checkAsks(1);
  assert.equal(returned.caseId, first.caseId);
  assert.equal(returned.generation, first.generation);
  assert.equal(returned.incident, first.incident);
  assert.equal(returned.blocker, first.blocker);
  assert.equal(new Set([first.occurrence, intermediate.occurrence, returned.occurrence]).size, 3);
  assert.equal(dismissed.get(key.itemId), first.occurrence);
  assert.equal(sweep.caseOccurrence(key.itemId), returned.occurrence);

  sweep = start();
  await sweep.revalidateAttention();
  assert.equal(checkAsks(1).occurrence, returned.occurrence);
  dismissed.set(key.itemId, returned.occurrence);
  sweep.refreshDismissals();
  const unavailable = join(dir, "offline");
  renameSync(repoRoot, unavailable);
  await sweep.revalidateAttention();
  const uncertain = checkAsks(0);
  assert.equal(uncertain.presence, "unknown");
  assert.equal(uncertain.occurrence, returned.occurrence);
  renameSync(unavailable, repoRoot);
  sweep = start();
  await sweep.run("manual");
  const confirmed = checkAsks(0);
  assert.equal(confirmed.presence, "registered");
  assert.equal(confirmed.occurrence, returned.occurrence);

  // A different blocker is material even while Git is unavailable. Confirming
  // the same registration later must not invalidate the new dismissal.
  renameSync(repoRoot, unavailable);
  lease.quarantineReason = "inconsistent slot state";
  await sweep.revalidateAttention();
  const changed = checkAsks(1);
  assert.equal(changed.blocker, "quarantine");
  assert.equal(changed.presence, "unknown");
  dismissed.set(key.itemId, changed.occurrence);
  sweep.refreshDismissals();
  checkAsks(0);
  renameSync(unavailable, repoRoot);
  sweep = start();
  await sweep.revalidateAttention();
  const restored = checkAsks(0);
  assert.equal(restored.presence, "registered");
  assert.equal(restored.occurrence, changed.occurrence);
});

// ---- ignored-evidence expiry, legacy gate, pagination, holding protection, and routes ----------

function seedLegacyBatch(evidenceRoot: string, checkoutName: string, createdAt: number, suffix: string): string {
  const batchDir = join(evidenceRoot, checkoutName, `${createdAt}-${suffix}`);
  mkdirSync(batchDir, { recursive: true });
  writeFileSync(join(batchDir, "artifact.log"), `legacy ${checkoutName}\n`);
  return batchDir;
}

async function seedManifestedBatch(
  evidenceRoot: string,
  checkoutName: string,
  createdAt: number,
  suffix: string,
  originalCheckoutPath: string,
  state: "held" | "purging" = "held",
): Promise<string> {
  const batchDir = join(evidenceRoot, checkoutName, `${createdAt}-${suffix}`);
  mkdirSync(batchDir, { recursive: true });
  writeFileSync(join(batchDir, "notes.md"), `manifested ${checkoutName}\n`);
  await writeEvidenceManifest(batchDir, {
    version: 1,
    createdAt,
    checkoutName,
    originalCheckoutPath,
    state,
  });
  return batchDir;
}

function emptyLeftovers(): WorktreeLeftoversView {
  return {
    roots: { task: "complete", check: "complete" },
    owned: 0,
    bytes: 0,
    unmeasured: 0,
    registrations: [],
    emptyOrdinals: [],
    entries: [],
  };
}

test("ignored-evidence legacy gate blocks unapproved legacy drain in On mode while expiring manifested copies and paginating past 50", async (t) => {
  const dir = root(t, "evidence-legacy-gate-");
  const clock = { now: 1_900_000_000_000 };
  let mode: "on" | "dry-run" | "off" = "on";
  const area = holding(dir, clock);
  const evidenceRoot = join(dir, "worktree-ignored-evidence");
  const store = new IgnoredEvidenceStore({
    root: evidenceRoot,
    now: () => clock.now,
    remove: async (path) => rmSync(path, { recursive: true }),
    measure: async () => 2048,
  });

  // Seed 52 overdue legacy copies and 1 overdue manifested copy.
  const legacyPaths: string[] = [];
  for (let i = 0; i < 52; i += 1) {
    const idx = String(i).padStart(2, "0");
    const ts = clock.now - (10 * DAY) + i * 1000;
    legacyPaths.push(seedLegacyBatch(evidenceRoot, `legacy-checkout-${idx}`, ts, `00000000-0000-0000-0000-0000000000${idx}`));
  }
  const manifestedPath = await seedManifestedBatch(
    evidenceRoot,
    "manifested-checkout",
    clock.now - 12 * DAY,
    "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    join(dir, "worktrees", "manifested-checkout"),
  );

  let changedCount = 0;
  const w = sweepWorld(t, "on", {
    now: () => clock.now,
    config: () => ({ mode, holdDays: 3, pauseRetention: false }),
    holding: area,
    evidenceCleanupEnabled: () => true,
    ignoredEvidence: store,
    leftovers: async () => emptyLeftovers(),
    facts: () => ({ tasks: [], retention: [], slots: [], liveSessions: [], reportOnlyEligible: "x" }),
    changed: () => { changedCount += 1; },
  });

  // First On sweep with legacyEvidenceDrain === null: purges the 1 manifested copy, deletes 0 legacy copies.
  const firstRun = await w.sweep.run("manual");
  assert.equal(existsSync(manifestedPath), false, "manifested copy past holdDays is purged");
  assert.equal(firstRun?.purged.count, 1);
  assert.equal(firstRun?.purged.bytes, 2048);
  for (const p of legacyPaths) assert.equal(existsSync(p), true, "every legacy copy remains untouched before approval");
  assert.ok(
    firstRun?.skipped.some((s) => s.count === 52 && !s.needsOperator && /await dry-run review/.test(s.reason)),
    "informational skip explains that legacy copies await dry-run review",
  );

  // View carries first 50 entries; ignoredEvidencePage paginates all 52 with zero truncation.
  const view = await w.sweep.view();
  assert.ok(view.ignoredEvidence);
  assert.equal(view.ignoredEvidence.dueEntries.length, IGNORED_EVIDENCE_PAGE_SIZE);
  assert.equal(view.ignoredEvidence.dueCount, 52);
  assert.equal(view.ignoredEvidence.legacyDueCount, 52);
  assert.equal(view.ignoredEvidence.legacyPendingApproval, true);
  assert.match(view.ignoredEvidence.listingFingerprint ?? "", /^[0-9a-f]{64}$/);

  const page1 = await w.sweep.ignoredEvidencePage(0, IGNORED_EVIDENCE_PAGE_SIZE);
  const page2 = await w.sweep.ignoredEvidencePage(IGNORED_EVIDENCE_PAGE_SIZE, IGNORED_EVIDENCE_PAGE_SIZE);
  assert.equal(page1.items.length, 50);
  assert.equal(page1.total, 52);
  assert.equal(page2.items.length, 2);
  assert.equal(page2.total, 52);
  assert.equal(page2.offset, 50);
  assert.equal(new Set([...page1.items, ...page2.items].map((item) => item.id)).size, 52);

  // Stale / mismatched fingerprint refuses with 409 and changes nothing.
  const stale = await w.sweep.acknowledgeLegacyEvidenceDrain("0".repeat(64));
  assert.equal(stale.ok, false);
  if (!stale.ok) {
    assert.equal(stale.status, 409);
    assert.equal(stale.listingFingerprint, view.ignoredEvidence.listingFingerprint);
  }
  assert.equal(w.state().legacyEvidenceDrain, null);

  // Valid acknowledgement persists approval and notifies listeners.
  const beforeChanged = changedCount;
  const ack = await w.sweep.acknowledgeLegacyEvidenceDrain(view.ignoredEvidence.listingFingerprint!);
  assert.equal(ack.ok, true);
  assert.equal(changedCount, beforeChanged + 1);
  assert.equal(w.state().legacyEvidenceDrain?.listingFingerprint, view.ignoredEvidence.listingFingerprint);

  // Dry run after approval still deletes nothing while reporting all 52 due copies.
  mode = "dry-run";
  const dryRun = await w.sweep.run("manual");
  assert.equal(dryRun?.purged.count, 52);
  assert.equal(dryRun?.purged.bytes, 52 * 2048);
  for (const p of legacyPaths) assert.equal(existsSync(p), true);

  // Switching to On drains all 52 legacy copies and clears the persisted approval cleanly.
  mode = "on";
  const drainRun = await w.sweep.run("manual");
  assert.equal(drainRun?.purged.count, 52);
  assert.equal(drainRun?.purged.bytes, 52 * 2048);
  for (const p of legacyPaths) assert.equal(existsSync(p), false);
  assert.deepEqual(readdirSync(evidenceRoot), [], "empty checkout parent directories removed");
  assert.equal(w.state().legacyEvidenceDrain, null);
});

test("WorktreeSweep reconciles interrupted ignored-evidence purges only in On mode", async (t) => {
  const dir = root(t, "evidence-sweep-reconcile-");
  const clock = { now: 1_900_000_000_000 };
  let mode: "on" | "dry-run" | "off" = "off";
  const evidenceRoot = join(dir, "worktree-ignored-evidence");
  const store = new IgnoredEvidenceStore({
    root: evidenceRoot,
    now: () => clock.now,
    remove: async (path) => rmSync(path, { recursive: true }),
    measure: async () => 1024,
  });
  const interrupted = await seedManifestedBatch(
    evidenceRoot,
    "checkout-crashed",
    clock.now - 5 * DAY,
    "11111111-2222-3333-4444-555555555555",
    join(dir, "worktrees", "checkout-crashed"),
    "purging",
  );
  const w = sweepWorld(t, "off", {
    now: () => clock.now,
    config: () => ({ mode, holdDays: 3, pauseRetention: false }),
    holding: holding(dir, clock),
    evidenceCleanupEnabled: () => true,
    ignoredEvidence: store,
    leftovers: async () => emptyLeftovers(),
    facts: () => ({ tasks: [], retention: [], slots: [], liveSessions: [], reportOnlyEligible: "x" }),
  });

  // Off: returns null, leaves files untouched.
  assert.equal(await w.sweep.run("manual"), null);
  assert.equal(existsSync(interrupted), true);

  // Dry run: leaves files untouched and reports interrupted purge.
  mode = "dry-run";
  const dry = await w.sweep.run("manual");
  assert.equal(existsSync(interrupted), true);
  assert.equal(dry?.purged.count, 1);
  assert.ok(dry?.skipped.some((s) => /interrupted ignored-evidence purge/.test(s.reason)));

  // On: finishes purging payload, manifest, batch dir, and empty parent.
  mode = "on";
  const on = await w.sweep.run("manual");
  assert.equal(on?.purged.count, 1);
  assert.equal(existsSync(interrupted), false);
  assert.deepEqual(readdirSync(evidenceRoot), []);
});

test("WorktreeSweep protects companion ignored-evidence copies for restorable held worktrees and fails closed on holding errors", async (t) => {
  const dir = root(t, "evidence-holding-guard-");
  const clock = { now: 1_900_000_000_000 };
  const area = holding(dir, clock);
  const evidenceRoot = join(dir, "worktree-ignored-evidence");
  const store = new IgnoredEvidenceStore({
    root: evidenceRoot,
    now: () => clock.now,
    remove: async (path) => rmSync(path, { recursive: true }),
    measure: async () => 512,
  });

  // Hold a restorable checkout in worktree-holding.
  const checkoutPath = join(dir, "worktrees", "shared-checkout");
  mkdirSync(checkoutPath, { recursive: true });
  writeFileSync(join(checkoutPath, "code.ts"), "export const x = 1;\n");
  await area.hold({ source: checkoutPath, originalPath: checkoutPath, kind: "folder", class: "task-checkout", holdMs: 5 * DAY });

  // Seed both a legacy and a manifested companion copy older than holdDays.
  const companionLegacy = seedLegacyBatch(
    evidenceRoot,
    "shared-checkout",
    clock.now - 10 * DAY,
    "aaaaaaaa-1111-2222-3333-444444444444",
  );
  const companionManifested = await seedManifestedBatch(
    evidenceRoot,
    "shared-checkout",
    clock.now - 9 * DAY,
    "bbbbbbbb-1111-2222-3333-444444444444",
    checkoutPath,
  );
  const unrelatedManifested = await seedManifestedBatch(
    evidenceRoot,
    "unrelated-checkout",
    clock.now - 9 * DAY,
    "cccccccc-1111-2222-3333-444444444444",
    join(dir, "worktrees", "unrelated-checkout"),
  );

  let failHoldingStuck = false;
  const guardedHolding = Object.assign(Object.create(Object.getPrototypeOf(area)), area, {
    list: () => area.list(),
    listStuck: async () => {
      if (failHoldingStuck) throw new Error("EACCES: holding unreadable");
      return area.listStuck();
    },
    reconcile: (...args: Parameters<WorktreeHolding["reconcile"]>) => area.reconcile(...args),
    purgeDue: (...args: Parameters<WorktreeHolding["purgeDue"]>) => area.purgeDue(...args),
    due: () => area.due(),
  }) as WorktreeHolding;

  const w = sweepWorld(t, "on", {
    now: () => clock.now,
    config: () => ({ mode: "on", holdDays: 3, pauseRetention: false }),
    holding: guardedHolding,
    evidenceCleanupEnabled: () => true,
    ignoredEvidence: store,
    leftovers: async () => emptyLeftovers(),
    facts: () => ({ tasks: [], retention: [], slots: [], liveSessions: [], reportOnlyEligible: "x" }),
  });

  // Fail-closed: if holding.listStuck() throws, sweep purges ZERO evidence copies.
  failHoldingStuck = true;
  const blocked = await w.sweep.run("manual");
  assert.equal(existsSync(unrelatedManifested), true, "fail-closed skips all evidence purges when holding cannot be read");
  assert.ok(blocked?.errors.some((e) => /holding area could not be read/.test(e)));
  failHoldingStuck = false;

  // With holding readable: unrelated copy purges, both companions stay protected.
  const first = await w.sweep.run("manual");
  assert.equal(first?.purged.count, 1);
  assert.equal(existsSync(unrelatedManifested), false);
  assert.equal(existsSync(companionLegacy), true);
  assert.equal(existsSync(companionManifested), true);
  const summaryWhileHeld = await w.sweep.ignoredEvidenceSummary();
  assert.equal(summaryWhileHeld?.protectedCount, 2);
  assert.equal(summaryWhileHeld?.dueCount, 0);

  // Advance past the held worktree's 5-day hold: holding purges the worktree, then the manifested companion purges.
  clock.now += 6 * DAY;
  await w.sweep.run("manual");
  assert.deepEqual(await area.list(), [], "held worktree purged");
  assert.equal(existsSync(companionManifested), false, "manifested companion purges once held worktree is gone");
  assert.equal(existsSync(companionLegacy), true, "legacy companion still requires approval after protection lifts");

  // Approving the newly unprotected legacy companion lets the next On sweep purge it.
  const afterHold = await w.sweep.ignoredEvidenceSummary();
  assert.equal(afterHold?.protectedCount, 0);
  assert.equal(afterHold?.legacyDueCount, 1);
  assert.equal((await w.sweep.acknowledgeLegacyEvidenceDrain(afterHold!.listingFingerprint!)).ok, true);
  await w.sweep.run("manual");
  assert.equal(existsSync(companionLegacy), false);
});

test("WorktreeSweep enforces mode/flag gate matrix and stops mid-sweep on flag disable", async (t) => {
  const dir = root(t, "evidence-gate-matrix-");
  const clock = { now: 1_900_000_000_000 };
  let autoEnabled = false;
  let evidenceEnabled = true;
  let mode: "on" | "dry-run" | "off" = "on";
  const evidenceRoot = join(dir, "worktree-ignored-evidence");

  const first = await seedManifestedBatch(
    evidenceRoot,
    "checkout-1",
    clock.now - 10 * DAY,
    "11111111-1111-1111-1111-111111111111",
    join(dir, "worktrees", "checkout-1"),
  );
  const second = await seedManifestedBatch(
    evidenceRoot,
    "checkout-2",
    clock.now - 9 * DAY,
    "22222222-2222-2222-2222-222222222222",
    join(dir, "worktrees", "checkout-2"),
  );
  // Add a subdirectory inside first so `remove` runs during its purge and flips the flag mid-sweep.
  mkdirSync(join(first, "sub"), { recursive: true });
  writeFileSync(join(first, "sub", "f.txt"), "1\n");
  mkdirSync(join(second, "sub"), { recursive: true });
  writeFileSync(join(second, "sub", "f.txt"), "2\n");

  let flipDuringRemove = false;
  const store = new IgnoredEvidenceStore({
    root: evidenceRoot,
    now: () => clock.now,
    measure: async () => 256,
    remove: async (target) => {
      rmSync(target, { recursive: true });
      if (flipDuringRemove) evidenceEnabled = false;
    },
  });
  const w = sweepWorld(t, "on", {
    now: () => clock.now,
    enabled: () => autoEnabled,
    evidenceCleanupEnabled: () => evidenceEnabled,
    config: () => ({ mode, holdDays: 3, pauseRetention: false }),
    holding: holding(dir, clock),
    ignoredEvidence: store,
    leftovers: async () => emptyLeftovers(),
    facts: () => ({ tasks: [], retention: [], slots: [], liveSessions: [], reportOnlyEligible: "x" }),
  });

  // automatic-worktree-cleanup OFF -> skips everything.
  assert.equal(await w.sweep.run("manual"), null);
  assert.equal(await w.sweep.ignoredEvidenceSummary(), null);
  assert.equal((await w.sweep.view()).ignoredEvidence, undefined);
  assert.equal(existsSync(first), true);

  // automatic-worktree-cleanup ON, worktree-evidence-cleanup OFF -> skips evidence.
  autoEnabled = true;
  evidenceEnabled = false;
  await w.sweep.run("manual");
  assert.equal((await w.sweep.view()).ignoredEvidence, undefined);
  assert.equal(existsSync(first), true);

  // Both ON, mode OFF -> skips evidence.
  evidenceEnabled = true;
  mode = "off";
  assert.equal(await w.sweep.run("manual"), null);
  assert.equal(existsSync(first), true);

  // Both ON, mode ON, flag disabled mid-sweep -> stops after first copy, second copy untouched.
  mode = "on";
  flipDuringRemove = true;
  const partial = await w.sweep.run("manual");
  assert.equal(partial?.purged.count, 1);
  assert.equal(existsSync(first), false);
  assert.equal(existsSync(second), true, "mid-sweep flag disable stops before purging next copy");
});

test("ignored-evidence HTTP routes enforce feature flags, loopback CSRF, pagination, and 409 fingerprint drift", async (t) => {
  const { buildApp } = await import("../src/server/routes.ts");
  const { ReviewManager } = await import("../src/server/reviews.ts");
  const { TaskManager } = await import("../src/server/tasks.ts");
  const { QueueManager } = await import("../src/server/queue.ts");
  const { featureEnabled } = await import("../src/server/feature-flags/index.ts");

  const dir = root(t, "evidence-routes-");
  const clock = { now: 1_900_000_000_000 };
  const evidenceRoot = join(dir, "worktree-ignored-evidence");
  for (let i = 0; i < 52; i += 1) {
    const idx = String(i).padStart(2, "0");
    seedLegacyBatch(evidenceRoot, `route-checkout-${idx}`, clock.now - 10 * DAY + i * 1000, `aaaaaaaa-0000-0000-0000-0000000000${idx}`);
  }
  const store = new IgnoredEvidenceStore({
    root: evidenceRoot,
    now: () => clock.now,
    remove: async (path) => rmSync(path, { recursive: true }),
    measure: async () => 1024,
  });
  const registry = new Registry();
  const events: unknown[] = [];
  registry.subscribe((event) => events.push(event));
  const w = sweepWorld(t, "dry-run", {
    now: () => clock.now,
    enabled: () => featureEnabled(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID),
    evidenceCleanupEnabled: () => featureEnabled(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID),
    holding: holding(dir, clock),
    ignoredEvidence: store,
    leftovers: async () => emptyLeftovers(),
    facts: () => ({ tasks: [], retention: [], slots: [], liveSessions: [], reportOnlyEligible: "x" }),
    changed: () => registry.emitWorktreesChanged("automatic_cleanup"),
  });
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    worktreeSweep: w.sweep,
  });
  const loopbackJson = { host: "127.0.0.1:7317", origin: "http://127.0.0.1:7317", "content-type": "application/json" };

  // Flag OFF (preview default): both routes return 404.
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, true);
  overrideFeatureFlag(t, WORKTREE_EVIDENCE_CLEANUP_FLAG_ID, false);
  const offGet = await app.request("/api/worktrees/automatic-cleanup/ignored-evidence", { headers: { host: "127.0.0.1:7317" } });
  assert.equal(offGet.status, 404);
  const offPost = await app.request("/api/worktrees/automatic-cleanup/acknowledge-legacy-evidence", {
    method: "POST",
    headers: loopbackJson,
    body: JSON.stringify({ listingFingerprint: "a".repeat(64) }),
  });
  assert.equal(offPost.status, 404);

  // Enable preview flag, disable automatic-worktree-cleanup: still 404.
  overrideFeatureFlag(t, WORKTREE_EVIDENCE_CLEANUP_FLAG_ID, true);
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  assert.equal((await app.request("/api/worktrees/automatic-cleanup/ignored-evidence", { headers: { host: "127.0.0.1:7317" } })).status, 404);

  // Enable both flags.
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, true);

  // Non-loopback / missing JSON header POST refused with 403.
  const crossSite = await app.request("/api/worktrees/automatic-cleanup/acknowledge-legacy-evidence", {
    method: "POST",
    headers: { host: "127.0.0.1:7317", origin: "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({ listingFingerprint: "a".repeat(64) }),
  });
  assert.equal(crossSite.status, 403);

  // Query validation on GET.
  assert.equal((await app.request("/api/worktrees/automatic-cleanup/ignored-evidence?offset=-1", { headers: { host: "127.0.0.1:7317" } })).status, 400);
  assert.equal((await app.request("/api/worktrees/automatic-cleanup/ignored-evidence?limit=101", { headers: { host: "127.0.0.1:7317" } })).status, 400);

  // Paginated GET across all 52 copies.
  const r1 = await app.request("/api/worktrees/automatic-cleanup/ignored-evidence?offset=0&limit=50", { headers: { host: "127.0.0.1:7317" } });
  assert.equal(r1.status, 200);
  const p1 = await r1.json() as IgnoredEvidencePage;
  assert.equal(p1.items.length, 50);
  assert.equal(p1.total, 52);
  assert.equal(p1.legacyDueCount, 52);
  assert.equal(p1.legacyPendingApproval, true);
  assert.match(p1.listingFingerprint ?? "", /^[0-9a-f]{64}$/);

  const r2 = await app.request("/api/worktrees/automatic-cleanup/ignored-evidence?offset=50&limit=50", { headers: { host: "127.0.0.1:7317" } });
  assert.equal(r2.status, 200);
  const p2 = await r2.json() as IgnoredEvidencePage;
  assert.equal(p2.items.length, 2);
  assert.equal(p2.total, 52);

  // Invalid body returns 400; stale fingerprint returns 409; live fingerprint returns 200 and emits worktrees_changed.
  const badBody = await app.request("/api/worktrees/automatic-cleanup/acknowledge-legacy-evidence", {
    method: "POST",
    headers: loopbackJson,
    body: JSON.stringify({ listingFingerprint: "not-a-hash" }),
  });
  assert.equal(badBody.status, 400);

  const conflict = await app.request("/api/worktrees/automatic-cleanup/acknowledge-legacy-evidence", {
    method: "POST",
    headers: loopbackJson,
    body: JSON.stringify({ listingFingerprint: "f".repeat(64) }),
  });
  assert.equal(conflict.status, 409);

  const approved = await app.request("/api/worktrees/automatic-cleanup/acknowledge-legacy-evidence", {
    method: "POST",
    headers: loopbackJson,
    body: JSON.stringify({ listingFingerprint: p1.listingFingerprint }),
  });
  assert.equal(approved.status, 200);
  const approvedBody = await approved.json() as { ok: boolean; listingFingerprint: string; view: AutomaticCleanupView };
  assert.equal(approvedBody.ok, true);
  assert.equal(approvedBody.listingFingerprint, p1.listingFingerprint);
  assert.equal(approvedBody.view.ignoredEvidence?.legacyPendingApproval, false);
  assert.ok(events.some((e) => (e as { type?: string }).type === "worktrees_changed"));
});

test("WorktreeSweep refuses legacy drain in On mode when the due legacy set drifts after approval", async (t) => {
  const dir = root(t, "evidence-purge-drift-");
  const clock = { now: 1_900_000_000_000 };
  const evidenceRoot = join(dir, "worktree-ignored-evidence");
  const store = new IgnoredEvidenceStore({
    root: evidenceRoot,
    now: () => clock.now,
    remove: async (path) => rmSync(path, { recursive: true }),
    measure: async () => 1024,
  });

  const batchA = seedLegacyBatch(evidenceRoot, "legacy-a", clock.now - 10 * DAY, "aaaaaaaa-1111-1111-1111-111111111111");
  const batchB = seedLegacyBatch(evidenceRoot, "legacy-b", clock.now - 9 * DAY, "bbbbbbbb-2222-2222-2222-222222222222");

  const w = sweepWorld(t, "on", {
    now: () => clock.now,
    config: () => ({ mode: "on", holdDays: 3, pauseRetention: false }),
    holding: holding(dir, clock),
    evidenceCleanupEnabled: () => true,
    ignoredEvidence: store,
    leftovers: async () => emptyLeftovers(),
    facts: () => ({ tasks: [], retention: [], slots: [], liveSessions: [], reportOnlyEligible: "x" }),
  });

  // Acknowledge the live fingerprint for the initial two overdue legacy copies.
  const initialSummary = await w.sweep.ignoredEvidenceSummary();
  assert.equal(initialSummary?.legacyDueCount, 2);
  assert.equal(initialSummary?.legacyPendingApproval, true);
  const approvedFingerprint = initialSummary!.listingFingerprint!;
  const ack = await w.sweep.acknowledgeLegacyEvidenceDrain(approvedFingerprint);
  assert.equal(ack.ok, true);
  assert.equal(w.state().legacyEvidenceDrain?.listingFingerprint, approvedFingerprint);

  // A third overdue legacy copy arrives after approval, changing the live fingerprint.
  const batchC = seedLegacyBatch(evidenceRoot, "legacy-c", clock.now - 8 * DAY, "cccccccc-3333-3333-3333-333333333333");
  const driftedSummary = await w.sweep.ignoredEvidenceSummary();
  assert.equal(driftedSummary?.legacyDueCount, 3);
  assert.equal(driftedSummary?.legacyPendingApproval, true);
  assert.notEqual(driftedSummary?.listingFingerprint, approvedFingerprint);

  // On sweep re-checks the live fingerprint at purge time: zero deletions, skip reported, stored approval kept.
  const blockedRun = await w.sweep.run("manual");
  assert.equal(blockedRun?.purged.count, 0);
  assert.equal(existsSync(batchA), true, "previously approved copy is kept once the set drifts");
  assert.equal(existsSync(batchB), true, "previously approved copy is kept once the set drifts");
  assert.equal(existsSync(batchC), true, "newly added unreviewed legacy copy is never purged");
  assert.ok(
    blockedRun?.skipped.some((s) => s.count === 3 && !s.needsOperator && /await dry-run review/.test(s.reason)),
    "await dry-run review skip is reported for all 3 legacy copies",
  );
  assert.equal(
    w.state().legacyEvidenceDrain?.listingFingerprint,
    approvedFingerprint,
    "stored approval is not cleared while legacy copies remain due",
  );

  // Approving the updated live fingerprint allows the next On sweep to drain all three and clear the approval.
  const reAck = await w.sweep.acknowledgeLegacyEvidenceDrain(driftedSummary!.listingFingerprint!);
  assert.equal(reAck.ok, true);
  const drainRun = await w.sweep.run("manual");
  assert.equal(drainRun?.purged.count, 3);
  assert.equal(existsSync(batchA), false);
  assert.equal(existsSync(batchB), false);
  assert.equal(existsSync(batchC), false);
  assert.equal(w.state().legacyEvidenceDrain, null);
});

test("WorktreeSweep records an error and keeps purging state on mid-purge failure, then completes on retry", async (t) => {
  const dir = root(t, "evidence-purge-retry-");
  const clock = { now: 1_900_000_000_000 };
  const evidenceRoot = join(dir, "worktree-ignored-evidence");
  let shouldThrow = true;
  const store = new IgnoredEvidenceStore({
    root: evidenceRoot,
    now: () => clock.now,
    measure: async () => 2048,
    remove: async (target) => {
      if (shouldThrow) throw new Error("EIO: disk busy");
      rmSync(target, { recursive: true });
    },
  });

  const batchDir = await seedManifestedBatch(
    evidenceRoot,
    "checkout-flaky",
    clock.now - 10 * DAY,
    "dddddddd-4444-4444-4444-444444444444",
    join(dir, "worktrees", "checkout-flaky"),
  );
  mkdirSync(join(batchDir, "payload-dir"), { recursive: true });
  writeFileSync(join(batchDir, "payload-dir", "data.bin"), "payload\n");

  const w = sweepWorld(t, "on", {
    now: () => clock.now,
    config: () => ({ mode: "on", holdDays: 3, pauseRetention: false }),
    holding: holding(dir, clock),
    evidenceCleanupEnabled: () => true,
    ignoredEvidence: store,
    leftovers: async () => emptyLeftovers(),
    facts: () => ({ tasks: [], retention: [], slots: [], liveSessions: [], reportOnlyEligible: "x" }),
  });

  // First On sweep fails partway through payload removal: records error, keeps batch journaled as "purging".
  const failedRun = await w.sweep.run("manual");
  assert.equal(failedRun?.purged.count, 0);
  assert.ok(
    failedRun?.errors.some((e) => e.includes("some ignored-evidence copies could not be purged; they will be retried at the next sweep")),
    "error tally reports the failed purge",
  );
  assert.equal(existsSync(batchDir), true);
  assert.equal(existsSync(join(batchDir, "payload-dir", "data.bin")), true);
  const manifest = IgnoredEvidenceManifestSchema.parse(
    JSON.parse(readFileSync(join(batchDir, IGNORED_EVIDENCE_MANIFEST), "utf8")),
  );
  assert.equal(manifest.state, "purging");

  // Second On sweep with working remove reconciles the leftover "purging" batch and removes empty parent.
  shouldThrow = false;
  const retryRun = await w.sweep.run("manual");
  assert.equal(retryRun?.purged.count, 1);
  assert.equal(retryRun?.purged.bytes, 2048);
  assert.deepEqual(retryRun?.errors, []);
  assert.equal(existsSync(batchDir), false);
  assert.deepEqual(readdirSync(evidenceRoot), []);
});

test("WorktreeSweep honors exact holdDays boundary in On mode: purges purgeAt === now and keeps younger copies", async (t) => {
  const dir = root(t, "evidence-hold-boundary-");
  const clock = { now: 1_900_000_000_000 };
  const holdDays = 3;
  const holdMs = holdDays * DAY;
  const evidenceRoot = join(dir, "worktree-ignored-evidence");
  const store = new IgnoredEvidenceStore({
    root: evidenceRoot,
    now: () => clock.now,
    remove: async (path) => rmSync(path, { recursive: true }),
    measure: async () => 512,
  });

  // Exact boundary (purgeAt === now) and 1 ms inside hold (purgeAt === now + 1) for both manifested and legacy copies.
  const manifestedDue = await seedManifestedBatch(
    evidenceRoot,
    "manifested-at-boundary",
    clock.now - holdMs,
    "11111111-aaaa-4444-8888-111111111111",
    join(dir, "worktrees", "manifested-at-boundary"),
  );
  const manifestedYoung = await seedManifestedBatch(
    evidenceRoot,
    "manifested-younger",
    clock.now - holdMs + 1,
    "22222222-aaaa-4444-8888-222222222222",
    join(dir, "worktrees", "manifested-younger"),
  );
  const legacyDue = seedLegacyBatch(
    evidenceRoot,
    "legacy-at-boundary",
    clock.now - holdMs,
    "33333333-aaaa-4444-8888-333333333333",
  );
  const legacyYoung = seedLegacyBatch(
    evidenceRoot,
    "legacy-younger",
    clock.now - holdMs + 1,
    "44444444-aaaa-4444-8888-444444444444",
  );

  const w = sweepWorld(t, "on", {
    now: () => clock.now,
    config: () => ({ mode: "on", holdDays, pauseRetention: false }),
    holding: holding(dir, clock),
    evidenceCleanupEnabled: () => true,
    ignoredEvidence: store,
    leftovers: async () => emptyLeftovers(),
    facts: () => ({ tasks: [], retention: [], slots: [], liveSessions: [], reportOnlyEligible: "x" }),
  });

  const before = await w.sweep.ignoredEvidenceSummary();
  assert.equal(before?.totalCount, 4);
  assert.equal(before?.dueCount, 2);
  assert.equal(before?.legacyDueCount, 1);
  assert.equal(before?.nextPurgeAt, clock.now);

  // Approve the single due legacy copy and run an On sweep.
  assert.equal((await w.sweep.acknowledgeLegacyEvidenceDrain(before!.listingFingerprint!)).ok, true);
  const run1 = await w.sweep.run("manual");
  assert.equal(run1?.purged.count, 2, "only the two exact-boundary copies are purged");
  assert.equal(run1?.purged.bytes, 1024);
  assert.equal(existsSync(manifestedDue), false, "manifested copy with purgeAt === now is removed");
  assert.equal(existsSync(legacyDue), false, "approved legacy copy with purgeAt === now is removed");
  assert.equal(existsSync(manifestedYoung), true, "manifested copy 1 ms younger than holdDays stays on disk");
  assert.equal(existsSync(legacyYoung), true, "legacy copy 1 ms younger than holdDays stays on disk even with approval");

  const after = await w.sweep.ignoredEvidenceSummary();
  assert.equal(after?.totalCount, 2);
  assert.equal(after?.dueCount, 0);
  assert.equal(after?.nextPurgeAt, clock.now + 1);

  // Advancing 1 ms brings the two younger copies onto the boundary: manifested purges, newly due legacy awaits approval.
  clock.now += 1;
  const run2 = await w.sweep.run("manual");
  assert.equal(run2?.purged.count, 1);
  assert.equal(existsSync(manifestedYoung), false);
  assert.equal(existsSync(legacyYoung), true, "newly due legacy copy requires fresh approval");
});

test("the Storage summary counts what is held in every mode, and schedules nothing that waits for approval", async (t) => {
  const dir = root(t, "removed-worktrees-");
  const clock = { now: 1_900_000_000_000 };
  const area = holding(dir, clock);
  const evidenceRoot = join(dir, "worktree-ignored-evidence");
  let measured = 0;
  const store = new IgnoredEvidenceStore({
    root: evidenceRoot, now: () => clock.now,
    remove: async (path) => rmSync(path, { recursive: true }),
    measure: async () => { measured += 1; return 512; },
  });
  let evidenceOn = true;
  let cleanupOn = true;
  let mode: "on" | "dry-run" | "off" = "on";
  const w = sweepWorld(t, "on", {
    enabled: () => cleanupOn, now: () => clock.now, holding: area, ignoredEvidence: store,
    config: () => ({ mode, holdDays: 3, pauseRetention: false }), evidenceCleanupEnabled: () => evidenceOn,
  });
  const empty = { holdDays: 3, heldCount: 0, evidenceCount: 0, dueCount: 0, awaitingApprovalCount: 0, nextPurgeAt: null };
  assert.deepEqual(await w.sweep.removedWorktrees(), { automaticCleanupMode: "on", ...empty });

  // One restorable checkout, two overdue legacy copies and a manifested copy with a day left.
  const checkout = join(dir, "worktrees", "kept");
  mkdirSync(checkout, { recursive: true });
  await area.hold({ source: checkout, originalPath: checkout, kind: "folder", class: "task-checkout", holdMs: 2 * DAY });
  seedLegacyBatch(evidenceRoot, "legacy-a", clock.now - 10 * DAY, "aaaaaaaa-1111-1111-1111-111111111111");
  seedLegacyBatch(evidenceRoot, "legacy-b", clock.now - 9 * DAY, "bbbbbbbb-1111-1111-1111-111111111111");
  await seedManifestedBatch(evidenceRoot, "later", clock.now - 2 * DAY, "cccccccc-1111-1111-1111-111111111111", join(dir, "worktrees", "later"));
  const counts = { holdDays: 3, heldCount: 1, evidenceCount: 3, dueCount: 2 };
  assert.deepEqual(await w.sweep.removedWorktrees(),
    { automaticCleanupMode: "on", ...counts, awaitingApprovalCount: 2, nextPurgeAt: clock.now + DAY });
  mode = "dry-run";
  assert.equal((await w.sweep.removedWorktrees())?.automaticCleanupMode, "dry-run");
  mode = "off";
  assert.deepEqual(await w.sweep.removedWorktrees(), { automaticCleanupMode: "off", ...counts, awaitingApprovalCount: 2, nextPurgeAt: null });
  mode = "on";
  cleanupOn = false;
  assert.deepEqual(await w.sweep.removedWorktrees(), { automaticCleanupMode: "disabled", ...counts, awaitingApprovalCount: 2, nextPurgeAt: null });
  cleanupOn = true;

  // Approved, the overdue copies are what goes next.
  const fingerprint = (await store.scan({ holdMs: 3 * DAY, protectedCheckouts: new Set(), protectedPaths: new Set(), measureBytes: false })).listingFingerprint!;
  assert.equal((await w.sweep.acknowledgeLegacyEvidenceDrain(fingerprint)).ok, true);
  assert.deepEqual(await w.sweep.removedWorktrees(),
    { automaticCleanupMode: "on", ...counts, awaitingApprovalCount: 0, nextPurgeAt: clock.now - 7 * DAY });
  assert.equal(measured, 0, "Storage has its own sizes: nothing is walked for the counts");
  evidenceOn = false;
  assert.equal(await w.sweep.removedWorktrees(), null);
});
