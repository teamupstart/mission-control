import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { DB_PATH } from "../src/server/config.ts";
import { closeDb, CURRENT_DATABASE_SCHEMA_VERSION, databaseMigratedOnOpen, openDb } from "../src/server/db.ts";
import {
  acceptCleanup, cleanupHistory, cleanupReceipt, cleanupRequest, finishCleanup, recordCleanupTarget, recoverCleanupReceipts,
  unresolvedCleanup,
} from "../src/server/worktrees/cleanup-receipts.ts";
import { CleanupHistory, WORKTREE_CLEANUP_HISTORY_PAGE_SIZE, type CleanupTargetResult } from "../src/shared/worktree-automatic-cleanup.ts";
import { removeReviewed } from "../src/server/worktrees/force-removal.ts";
import { tempDir } from "./temp-root.mjs";

test("receipt tables trigger a recovery backup before upgrading schema 181", () => {
  openDb().exec("DROP TABLE worktree_cleanup_retries; DROP TABLE worktree_cleanup_targets; DROP TABLE worktree_cleanup_requests; PRAGMA user_version=181");
  closeDb();
  const upgraded = openDb();
  assert.equal(databaseMigratedOnOpen(), true);
  assert.equal(upgraded.prepare("PRAGMA user_version").get()?.user_version, CURRENT_DATABASE_SCHEMA_VERSION);
  const tables = "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('worktree_cleanup_requests','worktree_cleanup_targets')";
  assert.equal(upgraded.prepare(tables).get()?.n, 2);
  const root = join(dirname(DB_PATH), "backups", "database");
  const backups = readdirSync(root).filter(name => name.startsWith("pre-migration-"));
  assert.equal(backups.length, 1);
  using before = new DatabaseSync(join(root, backups[0]!), { readOnly: true });
  assert.equal(before.prepare("PRAGMA user_version").get()?.user_version, 181);
  assert.equal(before.prepare(tables).get()?.n, 0);
});

test("receipt recovery protects only running and uncertain paths across restarts and history pruning", () => {
  openDb();
  const now = Date.now();
  const target: CleanupTargetResult = {
    id: "a".repeat(64), generation: "b".repeat(64), caseId: "c".repeat(64), path: "fixture",
    kind: "task-checkout", repository: null, reason: "deletion", presence: "registered",
    updatedAt: now, outcome: "blocked", freedBytes: null,
  };
  function accept(targets: CleanupTargetResult[]) {
    const requestId = crypto.randomUUID();
    acceptCleanup({ requestId, action: "ordinary", targets }, "selection", "consent", targets, now);
    return requestId;
  }
  const running = { ...target, id: "d".repeat(64), path: "fixture/active", outcome: "running" as const };
  const completing = { ...target, id: "e".repeat(64), path: "fixture/done" };
  const interrupted = accept([target, running, completing]);
  assert.equal(unresolvedCleanup(running.path), false, "acceptance alone is pending");
  recordCleanupTarget(interrupted, running);
  recordCleanupTarget(interrupted, { ...completing, outcome: "running" });
  assert.equal(unresolvedCleanup(completing.path), true);
  const done = { ...completing, outcome: "removed" as const, reason: "verified" as const, presence: "missing" as const };
  recordCleanupTarget(interrupted, done);

  // All three positions share an unresolved request. Only the position with
  // an outstanding mutation needs protection, even after boot recovery.
  function assertProtection() {
    assert.equal(unresolvedCleanup(running.path), true);
    assert.equal(unresolvedCleanup(target.path), false);
    assert.equal(unresolvedCleanup(done.path), false);
    assert.equal(unresolvedCleanup(running.path + "-sibling"), false);
  }
  assertProtection();
  for (let i = 0; i < 2; i++) {
    closeDb();
    openDb();
    recoverCleanupReceipts(now);
    const receipt = cleanupReceipt(interrupted)!;
    assert.deepEqual(receipt.targets.map(t => t.outcome), ["skipped", "uncertain", "removed"]);
    assert.deepEqual(receipt.targets[2], done);
    assert.equal(receipt.targets[1]!.presence, "unknown");
    assertProtection();
  }
  const pending = accept([target]);
  const ids = Array.from({ length: 101 }, () => {
    const id = accept([target]);
    recordCleanupTarget(id, target);
    finishCleanup(id, now);
    return id;
  });
  assert.equal(cleanupReceipt(ids[0]!), null);
  assert.equal(cleanupRequest(ids[0]!)?.consent_digest, "consent");
  const expires = now + 30 * 86_400_000;
  const expected = [...ids.slice(1).reverse(), pending, interrupted];
  const size = WORKTREE_CLEANUP_HISTORY_PAGE_SIZE;
  for (let offset = 0; offset < expected.length; offset += size) {
    const page = CleanupHistory.parse(cleanupHistory(offset, expires - 1));
    assert.equal(page.more, offset + size < expected.length);
    assert.deepEqual(page.items.map(r => r.requestId), expected.slice(offset, offset + size));
  }
  const lastFull = cleanupHistory(expected.length - size, expires - 1);
  assert.equal(lastFull.items.length, size);
  assert.equal(lastFull.more, false);
  assert.ok(!CleanupHistory.safeParse({ items: [...lastFull.items, lastFull.items[0]], more: true }).success);
  const retained = cleanupHistory(0, expires);
  assert.equal(retained.more, false);
  assert.deepEqual(retained.items.map(r => r.requestId), [pending, interrupted]);
  assert.equal(cleanupRequest(ids[0]!), undefined);
  assertProtection();
});

test("force receipts preserve owner observations and fence every incomplete removal across restart", async () => {
  openDb();
  const root = tempDir("force-outcomes-");
  const now = Date.now();
  const requestId = crypto.randomUUID();
  const observations = [
    { kind: "leftover", presence: "unregistered", reason: "filesRemain" },
    { kind: "pool-slot", presence: "missing", reason: "slotRemains" },
    { kind: "holding-entry", presence: "unknown", reason: "manifestRemains" },
    { kind: "task-checkout", presence: "registered", reason: "recordsRemain" },
  ] as const;
  const targets = observations.map(({ kind }, i): CleanupTargetResult => ({
    id: String(i).repeat(64), generation: "a".repeat(64), caseId: "b".repeat(64),
    path: join(root, kind), repository: null, kind, presence: "registered",
    outcome: "ready", reason: "verified", updatedAt: now, freedBytes: null,
  }));
  acceptCleanup({ requestId, action: "force", targets }, "selection", "consent", targets, now);
  for (const [i, target] of targets.entries()) {
    const { presence, reason } = observations[i]!;
    const stagingPath = join(root, "stage", target.kind);
    const journal = (row: CleanupTargetResult) => recordCleanupTarget(requestId, row);
    const result = await removeReviewed(target, {
      loss: { branch: null, files: 1, ignored: 0, unpublished: 0, unlock: false, heldCopy: false },
      fingerprint: target.id, inspect: async () => target.id, stagingPath,
      async remove() {
        const running = cleanupReceipt(requestId)!.targets[i]!;
        assert.equal(running.outcome, "running");
        assert.equal(running.stagingPath, stagingPath);
        return { presence, reason };
      },
      [Symbol.dispose]() {},
    }, target.id, () => true, journal);
    assert.deepEqual(result, { ...target, outcome: "uncertain", presence, reason, stagingPath });
    journal(result);
  }
  const receipt = finishCleanup(requestId, now);
  closeDb();
  openDb();
  recoverCleanupReceipts(now);
  assert.deepEqual(cleanupReceipt(requestId), receipt);
  for (const target of targets) assert.equal(unresolvedCleanup(target.path), true);
});

test("schema 184 gains empty retry ownership once and never retries old attempts", () => {
  const before = cleanupHistory(0);
  openDb().exec("DROP TABLE worktree_cleanup_retries; PRAGMA user_version=184");
  for (let i = 0; i < 2; i++) {
    closeDb();
    assert.equal(openDb().prepare("SELECT count(*) AS n FROM worktree_cleanup_retries").get()?.n, 0);
    assert.deepEqual(cleanupHistory(0), before);
  }
});
