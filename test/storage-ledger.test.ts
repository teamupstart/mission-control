import assert from "node:assert/strict";
import test from "node:test";
import { isCheckoutUnitKey, isPoolSlotKey, isUnitContainer, storageUnitKey } from "../src/server/storage-unit-key.ts";
import { StorageLedger, type StorageUnit } from "../src/server/storage-ledger.ts";
import { expandedCategories } from "../src/server/storage-categories.ts";
import { MEASURED_STORAGE_CATEGORY_IDS, STORAGE_OTHER_ENTRIES_LIMIT, storageCategoriesFor } from "../src/shared/storage-health.ts";
import { accountRoot, measurementFrom, type DiskUsageListing } from "../src/server/storage-usage.ts";

test("unit keys accept both home spellings and stop at each unit boundary", () => {
  const roots = ["/home/state", "/real/state"];
  for (const root of roots) {
    for (const key of ["worktree-pools/p/1", "worktrees/task", "check-worktrees/check", "backups/database", "app-src"]) {
      assert.equal(storageUnitKey(roots, root + "/" + key + "/nested/file"), key);
    }
    assert.equal(storageUnitKey(roots, root), "");
    assert.equal(storageUnitKey(roots, root + "house/file"), null);
  }
});

test("inventory containers, checkout events and persisted pool retries share unit boundaries", () => {
  for (const key of ["worktree-pools", "worktree-pools/p", "worktrees", "check-worktrees", "backups"]) {
    assert.ok(isUnitContainer(key), key);
    assert.equal(isCheckoutUnitKey(key), false, key);
  }
  for (const key of ["worktree-pools/p/1", "worktrees/task", "check-worktrees/check"]) {
    assert.ok(isCheckoutUnitKey(key), key);
    assert.equal(isUnitContainer(key), false, key);
  }
  assert.ok(isPoolSlotKey("worktree-pools/p/1"));
  for (const key of ["backups/database", "worktree-pools/p/", "worktree-pools//1", "worktree-pools/../1", "worktree-pools/p/.", "worktree-pools/p/1/repo", "constructor/file"]) {
    assert.equal(isCheckoutUnitKey(key), false, key);
    assert.equal(isPoolSlotKey(key), false, key);
  }
});

const listing = (directories: Record<string, number>) => ({ directories: new Map(Object.entries(directories)), partial: null });
const unit = (key: string, bytes: number, measuredAt = 1): StorageUnit =>
  ({key, bytes, measuredAt, walkMs: 3, intervalMs: 90, source: "unit-walk"});

function adoptable(listing: DiskUsageListing, files: Map<string, number>, operandFiles?: Record<string, number>) {
  const measuredRootFiles = operandFiles && new Map(Object.entries(operandFiles));
  const result = accountRoot({...listing, measuredRootFiles}, files);
  assert.equal(result.kind, "adoptable");
  return result;
}

test("root attribution requires separate walk evidence when the closing allocation differs", () => {
  const walk = listing({"": 30, archives: 10});
  const files = new Map([["", 0], ["harness.db", 24]]);
  const plain = accountRoot(walk, files);
  assert.equal(plain.kind, "total-only");
  assert.equal(plain.fallback.totalBytes, 30);
  assert.equal(plain.fallback.categories.find(c => c.id === "archives")?.bytes, 10);
  assert.equal(plain.fallback.categories.find(c => c.id === "database")?.bytes, 0);
  const explicit = accountRoot({...walk, measuredRootFiles: new Map([["harness.db", 24]])}, files);
  assert.equal(explicit.kind, "total-only");
  assert.equal(explicit.fallback.totalBytes, 30);
  assert.equal(explicit.fallback.categories.find(c => c.id === "other")?.bytes, 30);
  assert.equal(adoptable(walk, files, {"harness.db": 20}).comparison, "root-group");
});

test("fold reproduces the full walk including pool and container remainders", () => {
  const walk = listing({"": 100, "worktree-pools": 42, "worktree-pools/p": 40, "worktree-pools/p/1": 30,
    backups: 20, "backups/database": 16, "app-src": 10, "app-src/src": 8});
  const files = new Map([["", 4], ["harness.db", 24]]);
  const ledger = new StorageLedger();
  assert.equal(ledger.adopt(adoptable(walk, files), 1, 2).keptDeltaBytes, 0);
  assert.deepEqual(ledger.fold(2,1), measurementFrom({listing: walk, root: "/state",
    fileBytes: path => files.get(path.slice(7)) ?? null, measuredAt: 2, durationMs: 1}));
});

test("a vanished zero-byte slot cannot suppress a nonzero charge observed during the walk", () => {
  const slot = "worktree-pools/p/1";
  const ledger = new StorageLedger([unit(slot, 0)]);
  ledger.beginWalk();
  ledger.removeUnchargedSlot(slot, 11);
  const walk = listing({"": 40, "worktree-pools": 40, "worktree-pools/p": 40, [slot]: 40});
  ledger.adopt(adoptable(walk, new Map([["", 0]])), 10, 12);
  assert.equal(ledger.fold().slotBytes.get(slot), 40);
  assert.equal(ledger.fold().totalBytes, 40);
});

test("drift counts new and vanished units while files, touched units and tombstones explain the gap", () => {
  const ledger = new StorageLedger([unit("archives", 15), unit("worktrees/gone", 7), unit("harness.db", 10)]);
  ledger.beginWalk();
  // Both mutations happened during the walk, even though the wall clock moved back.
  ledger.set(unit("recent", 20, 8));
  ledger.remove("removed", 8);
  const result = ledger.adopt(adoptable(listing({"": 50, archives: 10, added: 5, recent: 10, removed: 10}),
    new Map([["", 0], ["harness.db", 19]]), {"harness.db": 15}), 10, 20);
  // du counted 15 root-file bytes against 10 saved. The later inventory
  // measured 19, so those last four bytes belong to the kept difference.
  assert.equal(result.driftBytes, -2);
  assert.equal(result.absDriftBytes, 22);
  assert.equal(result.keptUnits, 2);
  assert.equal(result.keptDeltaBytes, 4);
  assert.equal(ledger.fold().totalBytes, 54);
  assert.equal([...ledger.entries()].find(e => e.key === "archives")?.intervalMs, 90);
});

test("root-file drift counts opposing changes separately when the inventory matches the walk", () => {
  const ledger = new StorageLedger([unit("harness.db", 10), unit("output.log", 20)]);
  const result = ledger.adopt(adoptable(listing({"": 30}), new Map([["", 0], ["harness.db", 15], ["output.log", 15]])), 5);
  assert.equal(result.driftBytes, 0);
  assert.equal(result.absDriftBytes, 10);
  assert.deepEqual(result.byCategory, {database: 5, other: -5});
  assert.equal(result.keptDeltaBytes, 0);
});

test("a vanished top-level directory and walked root-file growth contribute separate absolute drift", () => {
  const ledger = new StorageLedger();
  ledger.adopt(adoptable(listing({"": 30, exports: 10}), new Map([["", 0], ["harness.db", 20]])), 1);
  // The directory disappeared and du counted ten more database bytes.
  // Five additional bytes arrived before the closing inventory.
  const result = ledger.adopt(adoptable(listing({"": 30}), new Map([["", 0], ["harness.db", 35]]), {"harness.db": 30}), 10);
  assert.equal(result.driftBytes, 0);
  assert.equal(result.absDriftBytes, 20);
  assert.equal(result.keptDeltaBytes, 5);
});

test("a file appearing at a vanished directory path does not cancel its loss against walked root growth", () => {
  const ledger = new StorageLedger();
  ledger.adopt(adoptable(listing({"": 30, archives: 10}), new Map([["", 0], ["harness.db", 20]])), 1);
  const result = ledger.adopt(adoptable(listing({"": 30}), new Map([["", 0], ["harness.db", 30], ["archives", 5]]), {"harness.db": 30}), 10);
  assert.equal(result.driftBytes, 0);
  assert.equal(result.absDriftBytes, 20);
  assert.deepEqual(result.topUnits, [{key: "archives", bytes: -10}]);
  assert.equal(result.keptDeltaBytes, 5);
  assert.equal(ledger.fold().totalBytes, 35);
  const replacement = [...ledger.entries()].find(unit => unit.key === "archives");
  assert.equal(replacement?.bytes, 5);
  assert.equal(replacement?.topLevelDirectory, false);
});

test("a walked directory replaced by a file contributes only its post-walk difference", () => {
  const walk = listing({"": 30, backups: 10, "backups/database": 7});
  // A later database shrink can also offset the five-byte replacement in the root inventory.
  for (const closingDatabaseBytes of [20, 15]) {
    const ledger = new StorageLedger();
    ledger.adopt(adoptable(walk, new Map([["", 0], ["harness.db", 20]])), 1);
    const result = ledger.adopt(adoptable(walk, new Map([["", 0], ["harness.db", closingDatabaseBytes], ["backups", 5]]), {"harness.db": 20}), 10);
    assert.equal(result.driftBytes, 0);
    assert.equal(result.absDriftBytes, 0);
    assert.deepEqual(result.topUnits, []);
    const adoptedTotal = closingDatabaseBytes + 5;
    assert.equal(result.keptDeltaBytes, adoptedTotal - 30);
    assert.equal(ledger.fold().totalBytes, adoptedTotal);
    assert.equal([...ledger.entries()].some(unit => unit.key === "backups/database"), false);
  }
});

test("an ambiguous root-file comparison keeps a newer unit out of drift", () => {
  const ledger = new StorageLedger();
  ledger.beginWalk();
  ledger.set(unit("harness.db", 20, 12));
  const result = ledger.adopt(adoptable(listing({"": 10}), new Map([["", 0], ["harness.db", 25]]), {"harness.db": 10}), 10, 30);
  assert.equal(result.driftBytes, 0);
  assert.equal(result.absDriftBytes, 0);
  assert.equal(result.keptDeltaBytes, 10);
  assert.equal(ledger.fold().totalBytes, 20);
});

test("a root-file deletion after du counted it contributes only the post-walk gap", () => {
  const ledger = new StorageLedger([unit("temporary.log", 20)]);
  const result = ledger.adopt(adoptable(listing({"": 20}), new Map([["", 0]]), {"temporary.log": 20}), 10);
  assert.equal(result.driftBytes, 0);
  assert.equal(result.absDriftBytes, 0);
  assert.equal(result.keptDeltaBytes, -20);
  assert.equal(ledger.fold().totalBytes, 0);
});

test("partial walk keeps missing units and only prevents decreases for named unreadable units", () => {
  const ledger = new StorageLedger([unit("archives", 10), unit("missing", 8), unit("increased", 3)]);
  const result = ledger.adopt(adoptable({...listing({"": 14, archives: 4, increased: 10}), partial: "permission denied",
    unreadable: new Set(["archives", "increased"])}, new Map([["",0]])), 10);
  assert.equal(result.keptUnits, 2);
  assert.equal(result.keptDeltaBytes, 14);
  assert.equal(result.absDriftBytes, 7);
  assert.equal(ledger.fold().totalBytes, 28);
});

test("the expanded categories split Everything else by its entries without changing any total", () => {
  const small = Object.fromEntries(Array.from({length: 10}, (_, index) => [`small-${index}`, 1]));
  const directories = {"": 1000, "worktree-ignored-evidence": 300, "worktree-holding": 200, "workflow-repositories": 100,
    "workflow-evidence": 50, "worktrees": 10, uploads: 90, logs: 90, backups: 40, "backups/database": 30, ...small};
  const walk = listing(directories);
  const files = new Map([["", 4], ["harness.db", 20], ["daemon.log", 86]]);
  const ledger = new StorageLedger();
  ledger.adopt(adoptable(walk, files), 1, 2);
  const folded = ledger.fold(2, 1);
  assert.deepEqual(folded.categories.map(({id}) => id), [...MEASURED_STORAGE_CATEGORY_IDS]);
  const measuredOther = folded.categories.find(({id}) => id === "other")!.bytes;

  const {categories, otherEntries} = expandedCategories(folded.categories, folded.otherBytes!);
  const bytes = Object.fromEntries(categories.map((category) => [category.id, category.bytes]));
  assert.deepEqual(categories.map(({id}) => id), storageCategoriesFor(true).map(({id}) => id));
  assert.equal(bytes["removed-worktrees"], 500);
  assert.equal(bytes.evidence, 150);
  assert.equal(bytes.worktrees, 10);
  assert.equal(bytes.other, measuredOther - 600);
  assert.equal(categories.reduce((sum, category) => sum + category.bytes, 0), folded.totalBytes);
  // Largest first, ties by name, ten at most, and only what is outside backups/database.
  assert.equal(otherEntries.length, STORAGE_OTHER_ENTRIES_LIMIT);
  assert.deepEqual(otherEntries.slice(0, 4).map(({key}) => key), ["logs", "uploads", "daemon.log", "backups"]);
  assert.equal(otherEntries.find(({key}) => key === "backups")?.bytes, 10);
  assert.ok(otherEntries.every(({key}) => !key.startsWith("worktree-") && key !== "workflow-repositories"));
});

test("the expanded categories never move more than Everything else holds, and invent no breakdown", () => {
  const measured = [{id: "evidence" as const, bytes: 5}, {id: "other" as const, bytes: 10}];
  const grown = expandedCategories(measured, new Map([["worktree-holding", 8], ["workflow-repositories", 9]]));
  assert.equal(grown.categories.reduce((sum, {bytes}) => sum + bytes, 0), 15);
  assert.equal(grown.categories.find(({id}) => id === "other")?.bytes, 0);
  assert.deepEqual(grown.otherEntries, []);
  // An older snapshot knows only the total of `other`.
  const old = expandedCategories(measured, new Map());
  assert.equal(old.categories.find(({id}) => id === "removed-worktrees")?.bytes, 0);
  assert.equal(old.categories.find(({id}) => id === "other")?.bytes, 10);
  assert.deepEqual(old.otherEntries, []);
  // What the named entries leave over is listed once, without a name.
  assert.deepEqual(expandedCategories(measured, new Map([["uploads", 4]])).otherEntries, [{key: "", bytes: 6}, {key: "uploads", bytes: 4}]);
});
