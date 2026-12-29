import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Task } from "../src/shared/types.ts";
import { LEFTOVER_CHECKOUTS_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { WorktreeActionRequestSchema } from "../src/shared/protocol.ts";
import { worktreeRetryRequest, type WorktreeOperationView } from "../src/shared/worktrees.ts";
import type { CheckoutPreservation } from "../src/server/archives/manager.ts";
import { openDb } from "../src/server/db.ts";
import { CheckLeaseManager } from "../src/server/workflows/check-lease.ts";
import { LegacyTreehouseService } from "../src/server/worktrees/legacy-treehouse.ts";
import { WorktreeLeftovers, type LeftoverDeps } from "../src/server/worktrees/leftovers.ts";
import { WorktreeManager } from "../src/server/worktrees/manager.ts";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import { WorktreeOperationsService } from "../src/server/worktrees/operations.ts";
import type { WorktreePoolRow, WorktreeSlotRow } from "../src/server/worktrees/store.ts";
import { overrideFeatureFlag } from "./helpers/feature-flag-override.ts";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Settings > Worktrees > Leftover checkouts. The rules under test are the removal rules: an
// owned directory is never a leftover, files no commit holds are archived and held before the
// delete, a directory a process is in is refused, and every refusal leaves the bytes in place.

const HOUR_AGO = Date.now() / 1000 - 3600;

function settle(path: string): void {
  utimesSync(path, HOUR_AGO, HOUR_AGO);
}

const idle = async (paths: readonly string[]) =>
  new Map(paths.map((path): [string, WorktreeOccupancy] => [path, { status: "known", occupants: [] }]));

interface ArchiveCall { kind: "preserve" | "held"; input: CheckoutPreservation }

function world(t: TestContext, over: Partial<LeftoverDeps> = {}) {
  const root = realpathSync(tempDir("leftovers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tasksRoot = join(root, "worktrees");
  const checksRoot = join(root, "check-worktrees");
  mkdirSync(tasksRoot);
  mkdirSync(checksRoot);
  const repo = join(root, "repo");
  mkdirSync(repo);
  seedGitRepo(repo, { files: { "README.md": "hello\n", "src/app.ts": "export {};\n" } });
  const poolPath = join(root, "pool");
  mkdirSync(poolPath);
  const pool: WorktreePoolRow = {
    id: "pool-1", gitCommonDirectory: realpathSync(join(repo, ".git")), mainCheckoutRoot: repo, poolPath,
    ordinalHighWater: 4, lastReconciledAt: null, reconciliationError: null, recentRebuilds: [], replacementsOwed: 0, createdAt: 0, updatedAt: 0,
  };
  const tasks: Task[] = [];
  const slots: WorktreeSlotRow[] = [];
  const archiveCalls: ArchiveCall[] = [];
  /** For each delete: whether an archive hold was active while it ran. */
  const removedWhileHeld: boolean[] = [];
  let holding = false;
  let occupancy = idle;
  const deps: LeftoverDeps = {
    unresolvedCleanup: () => false,
    unfinishedArchive: () => false,
    roots: { task: tasksRoot, check: checksRoot },
    tasks: () => tasks,
    checkOwned: () => new Set(),
    managedOwned: () => new Set(),
    pools: () => [pool],
    slots: () => slots,
    occupancy: (paths) => occupancy(paths),
    archives: {
      preserveCheckoutFiles: async (input) => {
        archiveCalls.push({ kind: "preserve", input });
        return { ok: true };
      },
      withCheckoutFilesHeld: async (input, removal) => {
        archiveCalls.push({ kind: "held", input });
        holding = true;
        try {
          return await removal();
        } finally {
          holding = false;
        }
      },
    },
    diskBytes: async () => 2048,
    now: Date.now,
    notifyChanged: () => {},
    remove: (path) => {
      removedWhileHeld.push(holding);
      return Promise.resolve(rmSync(path, { recursive: true }));
    },
    ...over,
  };
  const leftovers = new WorktreeLeftovers(deps);
  /** A checkout of `repo` whose registration a re-clone threw away. */
  const orphan = (name: string, files: Record<string, string> = {}): string => {
    const path = join(tasksRoot, name);
    gitIn(repo, "worktree", "add", "--detach", path);
    rmSync(join(repo, ".git", "worktrees", name), { recursive: true });
    for (const [file, content] of Object.entries(files)) writeFileSync(join(path, file), content);
    settle(path);
    return path;
  };
  return {
    root, tasksRoot, checksRoot, repo, pool, tasks, slots, archiveCalls, removedWhileHeld, leftovers, orphan,
    occupy: (next: typeof idle) => { occupancy = next; },
  };
}

test("an owned directory is never a leftover, and a preview naming it is refused", async (t) => {
  const w = world(t);
  const owned = join(w.tasksRoot, "task-owned");
  mkdirSync(owned);
  settle(owned);
  w.tasks.push({ id: "task-owned", repoRoot: w.repo, worktreePath: owned, provider: "git", branch: null,
    worktreeLeaseId: null, baseSha: null, extraRepos: [] } as unknown as Task);
  const view = await w.leftovers.inventory();
  assert.equal(view.owned, 1);
  assert.deepEqual(view.entries.map((entry) => entry.id), []);

  const preview = await w.leftovers.preview({ action: "removeLeftovers", entries: ["task/task-owned"] }, new Set());
  assert.deepEqual(preview.affected, []);
  assert.match(preview.blockers.join("\n"), /no longer an ownerless leftover/);
  assert.ok(existsSync(owned));
});

test("ordinary removal consults the injected archive owner on each inspection", async t => {
  let pending: string | null = null;
  const w = world(t, {
    pools: () => [], ordinaryUseBlocker: () => null, unfinishedArchive: path => path === pending,
  });
  const path = join(w.tasksRoot, "capturing");
  mkdirSync(path);
  assert.equal(await w.leftovers.ordinaryBlocker(path), null);
  pending = path;
  assert.equal(await w.leftovers.ordinaryBlocker(path), "archive");
  assert.deepEqual(readdirSync(path), []);
});

test("reconciliation protects direct and planned removal independently of session inspection", async t => {
  const w = world(t, { unresolvedCleanup: path => basename(path) === "pending" });
  const protectedPath = join(w.tasksRoot, "pending");
  mkdirSync(protectedPath);
  settle(protectedPath);
  const request = { action: "removeLeftovers" as const, entries: ["task/pending"] };
  const preview = await w.leftovers.preview(request, new Set());
  assert.deepEqual(preview.blockers, []);
  await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, () => {}), /reconciliation/);
  const result = await w.leftovers.removeDirectLeftover("task", "pending");
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /reconciliation/);
  assert.deepEqual(readdirSync(protectedPath), []);
  assert.deepEqual(w.removedWhileHeld, []);
});

test("an empty folder is removed whole; a recently changed one waits", async (t) => {
  const w = world(t);
  const empty = join(w.checksRoot, "attempt-1");
  mkdirSync(join(empty, "observability"), { recursive: true });
  settle(empty);
  const fresh = join(w.checksRoot, "attempt-2");
  mkdirSync(fresh);
  const view = await w.leftovers.inventory();
  const byId = new Map(view.entries.map((entry) => [entry.id, entry]));
  assert.equal(byId.get("check/attempt-1")?.kind, "empty");
  assert.equal(byId.get("check/attempt-1")?.removable, true);
  assert.equal(byId.get("check/attempt-2")?.removable, false);
  assert.match(byId.get("check/attempt-2")?.note ?? "", /last ten minutes/);

  const preview = await w.leftovers.preview({ action: "removeLeftovers", entries: ["check/attempt-1"] }, new Set());
  assert.deepEqual(preview.blockers, []);
  assert.deepEqual(preview.risks, []);
  const removed: string[] = [];
  await w.leftovers.execute({ action: "removeLeftovers", entries: ["check/attempt-1"] }, preview.affected, preview.plan,
    (target) => removed.push(target.id));
  assert.deepEqual(removed, ["check/attempt-1"]);
  assert.equal(existsSync(empty), false);
  assert.deepEqual(w.archiveCalls, []);
  assert.deepEqual(readdirSync(w.checksRoot), ["attempt-2"]);
});

test("an orphan's local files require an acknowledgement and are archived and held before the delete", async (t) => {
  const w = world(t);
  const path = w.orphan("task-orphan", { "notes.md": "unfinished\n", "README.md": "edited\n" });
  const view = await w.leftovers.inventory();
  const entry = view.entries.find((row) => row.id === "task/task-orphan");
  assert.equal(entry?.kind, "orphaned");
  assert.equal(entry?.repository, w.repo);

  const preview = await w.leftovers.preview({ action: "removeLeftovers", entries: ["task/task-orphan"] }, new Set());
  assert.deepEqual(preview.blockers, []);
  const local = preview.risks.find((risk) => risk.key === "local-files");
  assert.equal(local?.acknowledgeable, true);
  assert.match(local?.label ?? "", /2 local files/);

  await w.leftovers.execute({ action: "removeLeftovers", entries: ["task/task-orphan"] }, preview.affected, preview.plan, () => {});
  assert.equal(existsSync(path), false);
  assert.deepEqual(w.archiveCalls.map((call) => call.kind), ["preserve", "held"]);
  // The delete ran inside the hold, not after it was released.
  assert.deepEqual(w.removedWhileHeld, [true]);
  assert.deepEqual(w.archiveCalls[0]!.input.files.map((file) => file.path), ["README.md", "notes.md"]);
  assert.equal(w.archiveCalls[0]!.input.checkout, path);
  assert.equal(w.archiveCalls[0]!.input.source, "leftover-checkout");
  assert.equal(w.archiveCalls[0]!.input.commit, gitIn(w.repo, "rev-parse", "HEAD"));
});

test("local files are never deleted without the archive library", async (t) => {
  const w = world(t, { archives: null });
  const path = w.orphan("task-orphan", { "notes.md": "unfinished\n" });
  const preview = await w.leftovers.preview({ action: "removeLeftovers", entries: ["task/task-orphan"] }, new Set());
  assert.match(preview.blockers.join("\n"), /need the archive library/);
  await assert.rejects(
    w.leftovers.execute({ action: "removeLeftovers", entries: ["task/task-orphan"] }, preview.affected, preview.plan, () => {}),
    /archive library/,
  );
  assert.ok(existsSync(join(path, "notes.md")));
});

test("a refused archive leaves the checkout exactly where it was", async (t) => {
  const w = world(t);
  const path = w.orphan("task-orphan", { "notes.md": "unfinished\n" });
  const preview = await w.leftovers.preview({ action: "removeLeftovers", entries: ["task/task-orphan"] }, new Set());
  const refusing = new WorktreeLeftovers({
    unresolvedCleanup: () => false,
    unfinishedArchive: () => false,
    roots: { task: w.tasksRoot, check: w.checksRoot }, tasks: () => [], checkOwned: () => new Set(),
    managedOwned: () => new Set(), pools: () => [w.pool], slots: () => [], occupancy: idle, diskBytes: async () => null,
    archives: {
      preserveCheckoutFiles: async () => ({ ok: false, error: "the archive of this checkout's local-only files was deleted" }),
      withCheckoutFilesHeld: async () => assert.fail("never held"),
    },
  });
  await assert.rejects(
    refusing.execute({ action: "removeLeftovers", entries: ["task/task-orphan"] }, preview.affected, preview.plan, () => {}),
    /was deleted/,
  );
  assert.ok(existsSync(join(path, "notes.md")));
  assert.deepEqual(readdirSync(w.tasksRoot), ["task-orphan"]);
});

test("the list never offers a folder a process is in, and offers it once the process exits", async (t) => {
  const w = world(t);
  const busyPath = join(w.checksRoot, "attempt-in-use");
  const idlePath = join(w.checksRoot, "attempt-idle");
  for (const path of [busyPath, idlePath]) {
    mkdirSync(path);
    writeFileSync(join(path, "build.log"), "partial\n");
    settle(path);
  }
  const inUse = async (paths: readonly string[]) => new Map(paths.map((at): [string, WorktreeOccupancy] =>
    [at, { status: "known", occupants: at === busyPath
      ? [{ pid: 4242, ppid: 1, startRaw: "", startMs: 0, command: "node", cwd: at, knownOwner: null }] : [] }]));
  w.occupy(inUse);
  const listed = await w.leftovers.inventory();
  assert.equal(listed.unmeasured, 1, "only the idle folder needs measurement");
  await w.leftovers.idle();
  assert.equal((await w.leftovers.inventory()).bytes, 2048, "only the idle folder contributes bytes");
  const ids = listed.entries.map((entry) => entry.id);
  assert.equal(ids.includes("check/attempt-in-use"), false, "a folder a process is in is not listed");
  assert.deepEqual(listed.entries.filter((entry) => entry.id === "check/attempt-idle").map((entry) => entry.removable), [true],
    "the idle folder beside it is offered");

  // The process exits: the folder is an ordinary leftover again.
  w.occupy(idle);
  const freed = await w.leftovers.inventory();
  assert.equal(freed.unmeasured, 1, "the busy folder was not measured while hidden");
  assert.deepEqual(freed.entries.filter((entry) => entry.id === "check/attempt-in-use").map((entry) => entry.removable), [true]);

  // When the process table cannot be read, nothing is offered: each folder is listed, not removable.
  w.occupy(async (paths) => new Map(paths.map((at): [string, WorktreeOccupancy] => [at, { status: "unknown", reason: "ps failed" }])));
  const unread = await w.leftovers.inventory();
  assert.ok(unread.entries.length >= 2);
  for (const entry of unread.entries) {
    assert.equal(entry.removable, false, entry.id);
    assert.match(entry.note ?? "", /could not be checked \(ps failed\), so it is not offered/);
  }
  assert.equal(unread.bytes, 0);
  assert.equal(unread.unmeasured, 0);
  assert.ok(existsSync(join(busyPath, "build.log")) && existsSync(join(idlePath, "build.log")), "listing removed nothing");
});

test("occupancy is read in batches, and a later batch's busy or unreadable folders are not offered", async (t) => {
  const w = world(t);
  // More eligible folders than one occupancy query takes (128), so the inventory asks twice.
  const count = 130;
  const paths: string[] = [];
  for (let i = 0; i < count; i++) {
    const path = join(w.checksRoot, `attempt-${String(i).padStart(3, "0")}`);
    mkdirSync(path);
    writeFileSync(join(path, "build.log"), "partial\n");
    settle(path);
    paths.push(path);
  }
  const idOf = (path: string) => `check/${path.slice(w.checksRoot.length + 1)}`;
  const removable = (view: Awaited<ReturnType<typeof w.leftovers.inventory>>) =>
    new Map(view.entries.map((entry) => [entry.id, entry.removable]));

  // Pass 1: the first folder of the second batch has a process in it.
  let calls: string[][] = [];
  let busyPath = "";
  w.occupy(async (asked) => {
    calls.push([...asked]);
    if (calls.length === 2) busyPath = asked[0]!;
    return new Map(asked.map((at): [string, WorktreeOccupancy] => [at, { status: "known", occupants: at === busyPath
      ? [{ pid: 4242, ppid: 1, startRaw: "", startMs: 0, command: "node", cwd: at, knownOwner: null }] : [] }]));
  });
  const listed = removable(await w.leftovers.inventory());
  assert.equal(calls.length, 2, "two occupancy queries");
  assert.ok(calls.every((asked) => asked.length <= 128), "no query exceeds the batch");
  assert.deepEqual(calls.flat().sort(), [...paths].sort(), "every eligible folder is asked about once");
  assert.ok(busyPath, "the second batch had a folder");
  assert.equal(listed.has(idOf(busyPath)), false, "the busy folder in the later batch is not listed");
  for (const path of paths.filter((path) => path !== busyPath)) assert.equal(listed.get(idOf(path)), true, `${path} is offered`);

  // Pass 2: the whole second batch cannot be read; the first batch is still offered.
  calls = [];
  w.occupy(async (asked) => {
    calls.push([...asked]);
    const unread = calls.length === 2;
    return new Map(asked.map((at): [string, WorktreeOccupancy] => [at, unread
      ? { status: "unknown", reason: "ps failed" } : { status: "known", occupants: [] }]));
  });
  const view = await w.leftovers.inventory();
  const second = removable(view);
  assert.equal(calls.length, 2);
  for (const path of calls[0]!) assert.equal(second.get(idOf(path)), true, `${path} in the first batch is offered`);
  for (const path of calls[1]!) {
    assert.equal(second.get(idOf(path)), false, `${path} in the unreadable batch is not offered`);
    assert.match(view.entries.find((entry) => entry.id === idOf(path))!.note ?? "", /could not be checked \(ps failed\)/);
  }
  assert.ok(paths.every((path) => existsSync(join(path, "build.log"))), "listing removed nothing");
});

test("an occupied path is refused at preview and again at execution", async (t) => {
  const w = world(t);
  const path = join(w.checksRoot, "attempt-busy");
  mkdirSync(path);
  writeFileSync(join(path, "build.log"), "partial\n");
  settle(path);
  const busy = async (paths: readonly string[]) => new Map(paths.map((at): [string, WorktreeOccupancy] =>
    [at, { status: "known", occupants: [{ pid: 4242, ppid: 1, startRaw: "", startMs: 0, command: "node", cwd: at, knownOwner: null }] }]));
  w.occupy(busy);
  const preview = await w.leftovers.preview({ action: "removeLeftovers", entries: ["check/attempt-busy"] }, new Set());
  assert.ok(preview.risks.some((risk) => risk.key === "occupied" && !risk.acknowledgeable));
  assert.ok(preview.blockers.some((blocker) => blocker.includes(path)));

  // Free when previewed, busy by the time the queue reaches it: still refused, files kept.
  w.occupy(idle);
  const clean = await w.leftovers.preview({ action: "removeLeftovers", entries: ["check/attempt-busy"] }, new Set());
  w.occupy(busy);
  await assert.rejects(
    w.leftovers.execute({ action: "removeLeftovers", entries: ["check/attempt-busy"] }, clean.affected, clean.plan, () => {}),
    /in use/,
  );
  assert.ok(existsSync(join(path, "build.log")));
  assert.deepEqual(w.archiveCalls, []);
});

test("a residue's regenerable folders are dropped, a link blocks, and a queued path is not offered twice", async (t) => {
  const w = world(t);
  const path = join(w.checksRoot, "attempt-residue");
  mkdirSync(join(path, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(path, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  mkdirSync(join(path, "native", "voice-listener", ".build", "debug"), { recursive: true });
  writeFileSync(join(path, "native", "voice-listener", ".build", "debug", "listener"), "binary\n");
  writeFileSync(join(path, "report.html"), "<p>kept</p>\n");
  settle(path);
  const preview = await w.leftovers.preview({ action: "removeLeftovers", entries: ["check/attempt-residue"] }, new Set([path]));
  assert.match(preview.blockers.join("\n"), /already has a cleanup queued/);
  const plan = preview.plan[0]!;
  assert.equal(plan.content.kind, "read");
  assert.deepEqual(plan.content.kind === "read" && plan.content.files.map((file) => file.path), ["report.html"]);

  const linked = join(w.checksRoot, "attempt-linked");
  mkdirSync(linked);
  writeFileSync(join(w.root, "elsewhere.txt"), "outside\n");
  (await import("node:fs")).symlinkSync(join(w.root, "elsewhere.txt"), join(linked, "link"));
  settle(linked);
  const blocked = await w.leftovers.preview({ action: "removeLeftovers", entries: ["check/attempt-linked"] }, new Set());
  assert.match(blocked.blockers.join("\n"), /symbolic link or special file/);
});

test("a check residue keeps its files in an archive, drops its regenerable folders, and is removed whole", async (t) => {
  const w = world(t);
  const path = join(w.checksRoot, "attempt-residue");
  mkdirSync(join(path, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(path, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  mkdirSync(join(path, "logs"));
  writeFileSync(join(path, "logs", "build.log"), "partial build\n");
  writeFileSync(join(path, "report.html"), "<p>kept</p>\n");
  settle(path);
  const view = await w.leftovers.inventory();
  const entry = view.entries.find((row) => row.id === "check/attempt-residue");
  assert.equal(entry?.kind, "residue");
  assert.equal(entry?.removable, true);

  const request = { action: "removeLeftovers" as const, entries: ["check/attempt-residue"] };
  const preview = await w.leftovers.preview(request, new Set());
  assert.deepEqual(preview.blockers, []);
  const local = preview.risks.find((risk) => risk.key === "local-files");
  assert.equal(local?.acknowledgeable, true);
  assert.match(local?.label ?? "", /2 local files/);
  assert.match(preview.consequences.join("\n"), /Archives 2 local files from .*attempt-residue/);

  const removed: string[] = [];
  await w.leftovers.execute(request, preview.affected, preview.plan, (target) => removed.push(target.id));
  assert.deepEqual(removed, ["check/attempt-residue"]);
  // Archived from where it stood, then held while the whole folder, regenerable output included, went.
  assert.deepEqual(w.archiveCalls.map((call) => call.kind), ["preserve", "held"]);
  const archived = w.archiveCalls[0]!.input;
  assert.equal(archived.checkout, path);
  assert.equal(archived.source, "leftover-checkout");
  assert.equal(archived.commit, null);
  assert.deepEqual(archived.files.map((file) => file.path).sort(), ["logs/build.log", "report.html"]);
  assert.deepEqual(w.archiveCalls[1]!.input, archived);
  assert.deepEqual(w.removedWhileHeld, [true]);
  assert.equal(existsSync(path), false);
  assert.deepEqual(readdirSync(w.checksRoot), []);
});

test("an orphan in a repository Mission Control does not know is listed and never offered", async (t) => {
  const w = world(t, { pools: () => [] });
  w.orphan("task-foreign", { "notes.md": "x\n" });
  const view = await w.leftovers.inventory();
  const entry = view.entries.find((row) => row.id === "task/task-foreign");
  assert.equal(entry?.kind, "unknown-repository");
  assert.equal(entry?.removable, false);
  const preview = await w.leftovers.preview({ action: "removeLeftovers", entries: ["task/task-foreign"] }, new Set());
  assert.match(preview.blockers.join("\n"), /not one Mission Control knows about/);
});

test("a dead registration is pruned alone; a locked one and one a slot names are left", async (t) => {
  const w = world(t);
  const gone = join(w.root, "elsewhere", "gone");
  gitIn(w.repo, "worktree", "add", "--detach", gone);
  rmSync(gone, { recursive: true });
  const locked = join(w.root, "elsewhere", "locked");
  gitIn(w.repo, "worktree", "add", "--detach", locked);
  gitIn(w.repo, "worktree", "lock", locked);
  rmSync(locked, { recursive: true });
  const slotPath = join(w.root, "elsewhere", "slot");
  gitIn(w.repo, "worktree", "add", "--detach", slotPath);
  rmSync(slotPath, { recursive: true });
  w.slots.push({ id: "slot-1", poolId: "pool-1", ordinal: 1, path: slotPath } as WorktreeSlotRow);

  const view = await w.leftovers.inventory();
  const byPath = new Map(view.registrations.map((entry) => [entry.path, entry]));
  assert.equal(byPath.has(locked), false);
  assert.equal(byPath.get(gone)?.removable, true);
  assert.equal(byPath.get(slotPath)?.removable, false);

  const refused = await w.leftovers.preview({ action: "pruneRegistrations", registrationIds: [byPath.get(slotPath)!.id] }, new Set());
  assert.match(refused.blockers.join("\n"), /pool slot still names/);

  const request = { action: "pruneRegistrations" as const, registrationIds: [byPath.get(gone)!.id] };
  const preview = await w.leftovers.preview(request, new Set());
  assert.deepEqual(preview.blockers, []);
  await w.leftovers.execute(request, preview.affected, preview.plan, () => {});
  const listed = gitIn(w.repo, "worktree", "list", "--porcelain");
  assert.equal(listed.includes(gone), false);
  assert.ok(listed.includes(locked));
  assert.ok(listed.includes(slotPath));
});

test("an empty pool ordinal goes only while no slot row names it and it stays empty", async (t) => {
  const w = world(t);
  for (const ordinal of ["1", "2", "3"]) mkdirSync(join(w.pool.poolPath, ordinal));
  writeFileSync(join(w.pool.poolPath, "3", "keep"), "x");
  w.slots.push({ id: "slot-1", poolId: "pool-1", ordinal: 1, path: join(w.pool.poolPath, "1", "repo") } as WorktreeSlotRow);
  const view = await w.leftovers.inventory();
  assert.deepEqual(view.emptyOrdinals.map((entry) => entry.ordinal), [2]);

  const request = { action: "removeEmptyOrdinals" as const, poolId: "pool-1" };
  const preview = await w.leftovers.preview(request, new Set());
  assert.deepEqual(preview.affected.map((entry) => entry.path), [join(w.pool.poolPath, "2")]);
  // A file arrives between the preview and the queue: rmdir refuses and nothing is lost.
  writeFileSync(join(w.pool.poolPath, "2", "arrived"), "x");
  await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, () => {}), /no longer empty/);
  assert.ok(existsSync(join(w.pool.poolPath, "2", "arrived")));
  rmSync(join(w.pool.poolPath, "2", "arrived"));
  // A slot row now names it: refused.
  w.slots.push({ id: "slot-2", poolId: "pool-1", ordinal: 2, path: join(w.pool.poolPath, "2", "repo") } as WorktreeSlotRow);
  await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, () => {}), /slot record now names/);
  assert.ok(existsSync(join(w.pool.poolPath, "2")));
});

test("an automatic sweep is asked right before each empty pool folder's rmdir, and a stop keeps the folder", async (t) => {
  const w = world(t);
  for (const ordinal of ["2", "3", "4"]) mkdirSync(join(w.pool.poolPath, ordinal));
  const request = { action: "removeEmptyOrdinals" as const, poolId: "pool-1" };
  const preview = await w.leftovers.preview(request, new Set());
  assert.equal(preview.affected.length, 3);
  // The operator switches the sweep off after the first folder went: the rest stay.
  let asked = 0;
  const gone: string[] = [];
  await assert.rejects(
    w.leftovers.execute(request, preview.affected, preview.plan, (target) => gone.push(target.path), undefined,
      () => (++asked > 1 ? "the sweep stopped acting" : null)),
    /the sweep stopped acting/,
  );
  assert.equal(asked, 2, "asked before each removal, and stopped at the second");
  assert.deepEqual(gone, [preview.affected[0]!.path]);
  assert.equal(existsSync(preview.affected[0]!.path), false, "the first folder really went from disk");
  for (const target of preview.affected.slice(1)) assert.ok(existsSync(target.path), `${target.path} was kept`);
});

test("an empty slot folder a process is in, or a Git registration names, is refused at preview and again at execution", async (t) => {
  const w = world(t);
  const folder = join(w.pool.poolPath, "2");
  mkdirSync(folder);
  const request = { action: "removeEmptyOrdinals" as const, poolId: "pool-1" };
  const busy = async (paths: readonly string[]) => new Map(paths.map((at): [string, WorktreeOccupancy] =>
    [at, { status: "known", occupants: [{ pid: 4242, ppid: 1, startRaw: "", startMs: 0, command: "zsh", cwd: at, knownOwner: null }] }]));

  w.occupy(busy);
  const blocked = await w.leftovers.preview(request, new Set());
  assert.ok(blocked.risks.some((risk) => risk.key === "occupied" && !risk.acknowledgeable));
  assert.match(blocked.blockers.join("\n"), /must exit first/);

  // Free when previewed, then a shell enters it before the queue runs.
  w.occupy(idle);
  const preview = await w.leftovers.preview(request, new Set());
  assert.deepEqual(preview.blockers, []);
  w.occupy(busy);
  await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, () => {}), /in use by 1 process/);
  assert.ok(existsSync(folder));
  w.occupy(async (paths) => new Map(paths.map((at): [string, WorktreeOccupancy] => [at, { status: "unknown", reason: "lsof failed" }])));
  await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, () => {}), /occupancy of .* is unknown/);
  assert.ok(existsSync(folder));

  // `git worktree add` into the folder has registered it but not yet written a file.
  w.occupy(idle);
  const adminDir = join(w.pool.gitCommonDirectory, "worktrees", "arriving");
  mkdirSync(adminDir, { recursive: true });
  writeFileSync(join(adminDir, "gitdir"), `${join(folder, "repo", ".git")}\n`);
  await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, () => {}), /Git worktree registration now names/);
  assert.ok(existsSync(folder));
  assert.deepEqual((await w.leftovers.inventory()).emptyOrdinals, []);
  assert.match((await w.leftovers.preview(request, new Set())).blockers.join("\n"), /No empty slot folders/);

  rmSync(adminDir, { recursive: true });
  const removed: string[] = [];
  await w.leftovers.execute(request, preview.affected, preview.plan, (target) => removed.push(target.path));
  assert.deepEqual(removed, [folder]);
  assert.equal(existsSync(folder), false);
});

test("a dead registration that is locked or whose checkout returns after its preview is left", async (t) => {
  const w = world(t);
  const gone = join(w.root, "elsewhere", "gone");
  gitIn(w.repo, "worktree", "add", "--detach", gone);
  rmSync(gone, { recursive: true });
  const view = await w.leftovers.inventory();
  const registration = view.registrations.find((entry) => entry.path === gone)!;
  assert.equal(registration.removable, true);
  const adminDir = join(w.pool.gitCommonDirectory, "worktrees", "gone");
  const request = { action: "pruneRegistrations" as const, registrationIds: [registration.id] };
  const preview = await w.leftovers.preview(request, new Set());
  assert.deepEqual(preview.blockers, []);
  assert.deepEqual(preview.affected.map((entry) => entry.path), [adminDir]);

  // Locked between the preview and the queue: Git's own prune would keep it, and so does this.
  writeFileSync(join(adminDir, "locked"), "on a removable drive\n");
  await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, () => {}), /changed before it was removed/);
  assert.ok(existsSync(join(adminDir, "gitdir")));

  // Unlocked, but its checkout is back.
  rmSync(join(adminDir, "locked"));
  mkdirSync(gone, { recursive: true });
  writeFileSync(join(gone, ".git"), `gitdir: ${adminDir}\n`);
  await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, () => {}), /changed before it was removed/);
  assert.ok(existsSync(join(adminDir, "gitdir")));
  assert.ok(gitIn(w.repo, "worktree", "list", "--porcelain").includes(gone));
});

test("a dead registration a process is in is refused at preview and again at execution", async (t) => {
  const w = world(t);
  const gone = join(w.root, "elsewhere", "gone");
  gitIn(w.repo, "worktree", "add", "--detach", gone);
  rmSync(gone, { recursive: true });
  const adminDir = join(w.pool.gitCommonDirectory, "worktrees", "gone");
  const registration = (await w.leftovers.inventory()).registrations.find((entry) => entry.path === gone)!;
  const request = { action: "pruneRegistrations" as const, registrationIds: [registration.id] };
  const inspected: string[] = [];
  const busy = async (paths: readonly string[]) => {
    inspected.push(...paths);
    return new Map(paths.map((at): [string, WorktreeOccupancy] =>
      [at, { status: "known", occupants: [{ pid: 99, ppid: 1, startRaw: "", startMs: 0, command: "zsh", cwd: at, knownOwner: null }] }]));
  };

  w.occupy(busy);
  const blocked = await w.leftovers.preview(request, new Set());
  assert.deepEqual(inspected, [adminDir]);
  assert.ok(blocked.risks.some((risk) => risk.key === "occupied" && !risk.acknowledgeable));
  assert.match(blocked.blockers.join("\n"), /must exit first/);

  // Free when previewed; a shell is in the administrative folder by the time the queue runs.
  w.occupy(idle);
  const preview = await w.leftovers.preview(request, new Set());
  assert.deepEqual(preview.blockers, []);
  w.occupy(busy);
  await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, () => {}), /in use by 1 process/);
  assert.ok(existsSync(join(adminDir, "gitdir")));
  w.occupy(async (paths) => new Map(paths.map((at): [string, WorktreeOccupancy] => [at, { status: "unknown", reason: "lsof failed" }])));
  await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, () => {}), /occupancy of .* is unknown/);
  assert.ok(existsSync(join(adminDir, "gitdir")));

  w.occupy(idle);
  await w.leftovers.execute(request, preview.affected, preview.plan, () => {});
  assert.equal(existsSync(adminDir), false);
});

test("a refusal after the checkout is set aside puts it back with its local files", async (t) => {
  const busyAside = async (paths: readonly string[]) => new Map(paths.map((at): [string, WorktreeOccupancy] =>
    [at, at.includes(".leftover-")
      ? { status: "known", occupants: [{ pid: 7, ppid: 1, startRaw: "", startMs: 0, command: "vim", cwd: at, knownOwner: null }] }
      : { status: "known", occupants: [] }]));
  const cases: Array<{ name: string; over: Partial<LeftoverDeps>; error: RegExp; held?: number }> = [
    {
      name: "the archive is gone when it is held",
      over: { archives: {
        preserveCheckoutFiles: async () => ({ ok: true }),
        withCheckoutFilesHeld: async () => { throw new Error("the archive of this checkout's local-only files was deleted"); },
      } },
      error: /was deleted/,
    },
    { name: "a process enters the set-aside folder", over: { occupancy: busyAside }, error: /in use by 1 process/ },
    {
      name: "the delete fails",
      over: { remove: async () => { throw new Error("EBUSY"); } },
      error: /could not be removed/,
    },
  ];
  for (const { name, over, error } of cases) {
    await t.test(name, async (t) => {
      const w = world(t, over);
      const path = w.orphan("task-orphan", { "notes.md": "unfinished\n" });
      const request = { action: "removeLeftovers" as const, entries: ["task/task-orphan"] };
      const preview = await w.leftovers.preview(request, new Set());
      assert.deepEqual(preview.blockers, []);
      const removed: string[] = [];
      await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, (target) => removed.push(target.id)), error);
      assert.deepEqual(removed, []);
      assert.equal(readFileSync(join(path, "notes.md"), "utf8"), "unfinished\n");
      // Back under its own name, with nothing left beside it under the private one.
      assert.deepEqual(readdirSync(w.tasksRoot), ["task-orphan"]);
    });
  }
});

test("a checkout that gains an owner while it is archived or held is put back, never removed", async (t) => {
  const claim = (tasks: Task[], path: string) => tasks.push({ id: "task-reclaimed", repoRoot: "/r", worktreePath: path,
    provider: "git", branch: null, worktreeLeaseId: null, baseSha: null, extraRepos: [] } as unknown as Task);
  const checkClaims = new Set<string>();
  for (const moment of ["the archive is published", "the archive is held for the delete", "a check lease names it during the hold"] as const) {
    await t.test(moment, async (t) => {
      checkClaims.clear();
      const tasks: Task[] = [];
      let path = "";
      const w = world(t, {
        tasks: () => tasks,
        checkOwned: (paths) => new Set(paths.filter((at) => checkClaims.has(at))),
        archives: {
          preserveCheckoutFiles: async () => {
            if (moment === "the archive is published") claim(tasks, path);
            return { ok: true };
          },
          withCheckoutFilesHeld: async (_input, removal) => {
            if (moment === "the archive is held for the delete") claim(tasks, path);
            if (moment === "a check lease names it during the hold") checkClaims.add(path);
            return removal();
          },
        },
      });
      path = w.orphan("task-orphan", { "notes.md": "unfinished\n" });
      const request = { action: "removeLeftovers" as const, entries: ["task/task-orphan"] };
      const preview = await w.leftovers.preview(request, new Set());
      assert.deepEqual(preview.blockers, []);
      const removed: string[] = [];
      await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, (target) => removed.push(target.id)),
        /is now owned by a task, check or managed session/);
      assert.deepEqual(removed, []);
      assert.equal(readFileSync(join(path, "notes.md"), "utf8"), "unfinished\n");
      assert.deepEqual(readdirSync(w.tasksRoot), ["task-orphan"]);
    });
  }
});

test("Git state or content that changes during the archive hold refuses the delete and puts the folder back", async (t) => {
  type Drift = { name: string; residue?: boolean; drift: (w: ReturnType<typeof world>, aside: string, path: string) => void; error: RegExp };
  const drifts: Drift[] = [
    {
      name: "a local file is edited",
      drift: (_w, aside) => writeFileSync(join(aside, "notes.md"), "edited during the hold\n"),
      error: /changed after its preview/,
    },
    {
      name: "the orphan's administrative folder reappears",
      drift: (w) => mkdirSync(join(w.pool.gitCommonDirectory, "worktrees", "task-orphan"), { recursive: true }),
      error: /Git link of .* changed after its preview/,
    },
    {
      name: "the repository registers a worktree at the path again",
      drift: (w, _aside, path) => {
        const adminDir = join(w.pool.gitCommonDirectory, "worktrees", "re-added");
        mkdirSync(adminDir, { recursive: true });
        writeFileSync(join(adminDir, "gitdir"), `${join(path, ".git")}\n`);
      },
      error: /registration names .* again/,
    },
    {
      name: "a residue gains a Git link",
      residue: true,
      drift: (_w, aside) => writeFileSync(join(aside, ".git"), "gitdir: /somewhere/worktrees/x\n"),
      error: /gained a Git link after its preview/,
    },
  ];
  for (const { name, residue, drift, error } of drifts) {
    await t.test(name, async (t) => {
      let path = "";
      let parent = "";
      let w!: ReturnType<typeof world>;
      w = world(t, {
        archives: {
          preserveCheckoutFiles: async () => ({ ok: true }),
          withCheckoutFilesHeld: async (_input, removal) => {
            const aside = readdirSync(parent).find((entry) => entry.includes(".leftover-"));
            assert.ok(aside, "the folder is set aside before the hold");
            drift(w, join(parent, aside), path);
            return removal();
          },
        },
      });
      if (residue) {
        parent = w.checksRoot;
        path = join(parent, "attempt-residue");
        mkdirSync(path);
        writeFileSync(join(path, "notes.md"), "unfinished\n");
        settle(path);
      } else {
        parent = w.tasksRoot;
        path = w.orphan("task-orphan", { "notes.md": "unfinished\n" });
      }
      const id = residue ? "check/attempt-residue" : "task/task-orphan";
      const request = { action: "removeLeftovers" as const, entries: [id] };
      const preview = await w.leftovers.preview(request, new Set());
      assert.deepEqual(preview.blockers, []);
      const removed: string[] = [];
      await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, (target) => removed.push(target.id)), error);
      assert.deepEqual(removed, []);
      assert.ok(existsSync(join(path, "notes.md")));
      assert.deepEqual(readdirSync(parent), [basename(path)]);
    });
  }
});

test("a residue holding a bare repository, or a file one archive cannot keep, is blocked before anything is read in full", async (t) => {
  const w = world(t);
  const bare = join(w.checksRoot, "attempt-vendor");
  mkdirSync(join(bare, "vendor", "lib.git", "objects"), { recursive: true });
  mkdirSync(join(bare, "vendor", "lib.git", "refs"));
  writeFileSync(join(bare, "vendor", "lib.git", "HEAD"), "ref: refs/heads/main\n");
  settle(bare);
  const blocked = await w.leftovers.preview({ action: "removeLeftovers", entries: ["check/attempt-vendor"] }, new Set());
  assert.match(blocked.blockers.join("\n"), /nested repository/);

  // 64 MiB is the archive's per-file limit: one byte more is refused in the preview, from its
  // size on disk, instead of failing after the operator has acknowledged and queued it.
  const large = join(w.checksRoot, "attempt-large");
  mkdirSync(large);
  writeFileSync(join(large, "core.dump"), "");
  truncateSync(join(large, "core.dump"), 64 * 1024 * 1024 + 1);
  settle(large);
  const tooLarge = await w.leftovers.preview({ action: "removeLeftovers", entries: ["check/attempt-large"] }, new Set());
  assert.match(tooLarge.blockers.join("\n"), /core\.dump is larger than the 64\.0 MiB one archived file may be/);

  const many = join(w.checksRoot, "attempt-many");
  mkdirSync(many);
  for (let index = 0; index <= 512; index += 1) writeFileSync(join(many, `f${index}.txt`), "x");
  settle(many);
  const tooMany = await w.leftovers.preview({ action: "removeLeftovers", entries: ["check/attempt-many"] }, new Set());
  assert.match(tooMany.blockers.join("\n"), /more local files than one archive can keep/);

  // An orphan's local file over the limit is refused the same way.
  const orphan = w.orphan("task-orphan", { "huge.bin": "" });
  truncateSync(join(orphan, "huge.bin"), 64 * 1024 * 1024 + 1);
  settle(orphan);
  const orphanPreview = await w.leftovers.preview({ action: "removeLeftovers", entries: ["task/task-orphan"] }, new Set());
  assert.match(orphanPreview.blockers.join("\n"), /huge\.bin is larger than/);
  for (const path of [bare, large, many, orphan]) assert.ok(existsSync(path));
});

test("a folder with no Git link that a known repository still registers is not a residue to clear", async (t) => {
  const w = world(t);
  const path = join(w.tasksRoot, "task-unlinked");
  mkdirSync(path);
  writeFileSync(join(path, "notes.md"), "unfinished\n");
  settle(path);
  const adminDir = join(w.pool.gitCommonDirectory, "worktrees", "task-unlinked");
  mkdirSync(adminDir, { recursive: true });
  writeFileSync(join(adminDir, "gitdir"), `${join(path, ".git")}\n`);
  const listed = (await w.leftovers.inventory()).entries.find((entry) => entry.id === "task/task-unlinked");
  assert.equal(listed?.kind, "registered");
  assert.equal(listed?.removable, false);
  assert.match(listed?.note ?? "", /still registers this folder/);

  // Unregistered when previewed, registered again by the time the queue reaches it.
  rmSync(adminDir, { recursive: true });
  const request = { action: "removeLeftovers" as const, entries: ["task/task-unlinked"] };
  const preview = await w.leftovers.preview(request, new Set());
  assert.deepEqual(preview.blockers, []);
  mkdirSync(adminDir, { recursive: true });
  writeFileSync(join(adminDir, "gitdir"), `${join(path, ".git")}\n`);
  await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, () => {}), /registration names .* again/);
  assert.equal(readFileSync(join(path, "notes.md"), "utf8"), "unfinished\n");
  assert.deepEqual(readdirSync(w.tasksRoot), ["task-unlinked"]);
});

test("owners of every dead registration are read in one batch", async (t) => {
  let reads = 0;
  const w = world(t, { managedOwned: () => { reads += 1; return new Set(); } });
  for (const name of ["a", "b", "c"]) {
    const gone = join(w.root, "elsewhere", name);
    gitIn(w.repo, "worktree", "add", "--detach", gone);
    rmSync(gone, { recursive: true });
  }
  const view = await w.leftovers.inventory();
  assert.equal(view.registrations.length, 3);
  // The roots list nothing, so nothing is asked for them; all three registrations in one read.
  assert.equal(reads, 1);
});

test("owner queries for many dead registrations stay within SQLite's parameter limit", async (t) => {
  const chunks: number[] = [];
  let claimed = "";
  const w = world(t, {
    managedOwned: (paths) => {
      chunks.push(paths.length);
      return new Set(paths.filter((path) => path === claimed));
    },
  });
  // Each gitdir is spelled with a "." segment, so its checkout is asked about in two spellings:
  // 500 registrations make 1000 paths, more than one query may bind.
  const adminRoot = join(w.repo, ".git", "worktrees");
  for (let index = 0; index < 500; index += 1) {
    const admin = join(adminRoot, `r${String(index).padStart(3, "0")}`);
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(admin, "gitdir"), `${join(w.root, "elsewhere")}/./r${index}/.git\n`);
  }
  claimed = join(w.root, "elsewhere", "r499");
  const view = await w.leftovers.inventory();
  assert.equal(view.registrations.length, 500);
  assert.ok(chunks.every((size) => size <= 900), `chunks: ${chunks.join(",")}`);
  // The roots list nothing, so nothing is asked for them; the registrations take two queries.
  assert.equal(chunks.length, 2);
  // An owner found in the last chunk still counts.
  assert.equal(view.registrations.find((entry) => entry.path.endsWith("r499"))?.removable, false);
  assert.equal(view.registrations.filter((entry) => entry.removable).length, 499);
});

test("a check that throws after the folder is set aside puts the folder back", async (t) => {
  let tasksRoot = "";
  const w = world(t, {
    checkOwned: () => {
      if (readdirSync(tasksRoot).some((name) => name.includes(".leftover-"))) throw new Error("database is locked");
      return new Set();
    },
  });
  tasksRoot = w.tasksRoot;
  const path = w.orphan("task-orphan", { "notes.md": "unfinished\n" });
  const request = { action: "removeLeftovers" as const, entries: ["task/task-orphan"] };
  const preview = await w.leftovers.preview(request, new Set());
  await assert.rejects(w.leftovers.execute(request, preview.affected, preview.plan, () => {}),
    /could not be checked again after it was set aside: Error: database is locked/);
  assert.equal(readFileSync(join(path, "notes.md"), "utf8"), "unfinished\n");
  assert.deepEqual(readdirSync(w.tasksRoot), ["task-orphan"]);
});

test("request ids are validated, and a partial removal retries only what it left", () => {
  assert.equal(WorktreeActionRequestSchema.safeParse({ action: "removeLeftovers", entries: ["task/a"] }).success, true);
  for (const id of ["task/../x", "pool/a", "task/", "task/a/b", "task/.."]) {
    assert.equal(WorktreeActionRequestSchema.safeParse({ action: "removeLeftovers", entries: [id] }).success, false, id);
  }
  const operation = {
    request: { action: "removeLeftovers", entries: ["task/a", "task/b"] },
    completed: [{ id: "task/a", path: "/x/a" }], removals: [],
  } as unknown as WorktreeOperationView;
  assert.deepEqual(worktreeRetryRequest(operation), { action: "removeLeftovers", entries: ["task/b"] });
});

// ---- through the Settings > Worktrees contract -----------------------------------------------

const db = openDb();

function service(t: TestContext, leftovers: WorktreeLeftovers, diskBytes: (path: string) => Promise<number | null> = async () => 1024): WorktreeOperationsService {
  const manager = new WorktreeManager(db, { occupancy: idle, resolvePolicy: () => ({ enabled: true, maxSlots: 2, setupArgv: null }) });
  const legacy = new LegacyTreehouseService(db);
  t.after(() => db.exec("DELETE FROM worktree_slots; DELETE FROM worktree_pools;"));
  return new WorktreeOperationsService(manager, {
    legacy,
    tasks: { get: () => null, reclaim: async () => ({ ok: false, error: "unexpected" }) },
    checks: new CheckLeaseManager(db, { manager, legacy }),
    checkRecovery: async () => "unknown",
    notifyChanged: () => {},
    diskBytes,
    leftovers,
  });
}

test("every leftover preview carries the size measured for each path it shows", async (t) => {
  const w = world(t);
  const orphan = w.orphan("task-orphan", { "notes.md": "unfinished\n" });
  const gone = join(w.root, "elsewhere", "gone");
  gitIn(w.repo, "worktree", "add", "--detach", gone);
  rmSync(gone, { recursive: true });
  const ordinal = join(w.pool.poolPath, "7");
  mkdirSync(ordinal);
  const measured: string[] = [];
  const sizes = new Map([[orphan, 40_960], [join(w.pool.gitCommonDirectory, "worktrees", "gone"), 2_048], [ordinal, 0]]);
  const operations = service(t, w.leftovers, async (path) => {
    measured.push(path);
    return sizes.get(path) ?? null;
  });
  overrideFeatureFlag(t, LEFTOVER_CHECKOUTS_FLAG_ID, true);

  const removal = await operations.preview({ action: "removeLeftovers", entries: ["task/task-orphan"] });
  assert.deepEqual(removal.affected.map((entry) => [entry.path, entry.diskBytes]), [[orphan, 40_960]]);
  const registration = (await w.leftovers.inventory()).registrations.find((entry) => entry.path === gone)!;
  const prune = await operations.preview({ action: "pruneRegistrations", registrationIds: [registration.id] });
  assert.deepEqual(prune.affected.map((entry) => entry.diskBytes), [2_048]);
  const ordinals = await operations.preview({ action: "removeEmptyOrdinals", poolId: "pool-1" });
  assert.deepEqual(ordinals.affected.map((entry) => [entry.path, entry.diskBytes]), [[ordinal, 0]]);
  assert.deepEqual(measured, [orphan, join(w.pool.gitCommonDirectory, "worktrees", "gone"), ordinal]);
});

test("the preview is refused while the flag is off, and local work needs its acknowledgement", async (t) => {
  const w = world(t);
  const path = w.orphan("task-orphan", { "notes.md": "unfinished\n" });
  const operations = service(t, w.leftovers);
  const set = overrideFeatureFlag(t, LEFTOVER_CHECKOUTS_FLAG_ID, false);
  await assert.rejects(operations.preview({ action: "removeLeftovers", entries: ["task/task-orphan"] }), /not enabled/);
  assert.equal(await operations.leftoverInventory(), null);
  set(true);

  const preview = await operations.preview({ action: "removeLeftovers", entries: ["task/task-orphan"] });
  assert.deepEqual(preview.requiredAcknowledgements, ["local-files"]);
  assert.deepEqual(preview.affected.map((entry) => [entry.provider, entry.path]), [["leftover", path]]);
  assert.throws(() => operations.submit(preview.token, []), /missing acknowledgement: local-files/);

  const again = await operations.preview({ action: "removeLeftovers", entries: ["task/task-orphan"] });
  // The checkout changed after the preview: the queue's rebuild refuses it as stale.
  writeFileSync(join(path, "notes.md"), "more work\n");
  const accepted = operations.submit(again.token, ["local-files"]);
  await operations.idle();
  const failed = (await operations.inventory()).operations.find((entry) => entry.id === accepted.operation.id);
  assert.equal(failed?.changed, true);
  assert.ok(existsSync(join(path, "notes.md")));

  const fresh = await operations.preview({ action: "removeLeftovers", entries: ["task/task-orphan"] });
  operations.submit(fresh.token, ["local-files"]);
  await operations.idle();
  assert.equal(existsSync(path), false);
  assert.deepEqual(w.archiveCalls.map((call) => call.kind), ["preserve", "held"]);
});
