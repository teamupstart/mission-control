import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { tempDir } from "./temp-root.mjs";
import { startWalCheckpointer, WAL_BACKSTOP_FRAMES, WAL_CHECKPOINT_TARGET_FRAMES, type CheckpointWorkerData } from "../src/server/wal-checkpointer.ts";

function writer(t: test.TestContext) {
  const path = join(tempDir("wal-checkpointer-"), "harness.db");
  const db = new DatabaseSync(path);
  t.after(() => { if (db.isOpen) db.close(); });
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE pages(body BLOB NOT NULL)");
  return { db, path };
}

/** One page-sized row per commit, so each commit adds at least one frame to the log. */
function commitPages(db: DatabaseSync, commits: number) {
  const insert = db.prepare("INSERT INTO pages(body) VALUES (randomblob(4000))");
  for (let i = 0; i < commits; i++) insert.run();
}

/**
 * The log header's salts. SQLite changes them exactly when a writer restarts the log, which it
 * does only after a checkpoint copied every frame. Reading them copies nothing, unlike asking
 * SQLite for the log's length, which runs a checkpoint.
 */
function logGeneration(path: string): string {
  const fd = openSync(path + "-wal", "r");
  try {
    const header = Buffer.alloc(8);
    readSync(fd, header, 0, 8, 16);
    return header.toString("hex");
  } finally {
    closeSync(fd);
  }
}

/** Frames written since the log was created: exact until the log first restarts, since the file only grows. */
function framesWritten(db: DatabaseSync, path: string): number {
  return (statSync(path + "-wal").size - 32) / (24 + pragma(db, "page_size"));
}

function pragma(db: DatabaseSync, name: string): number {
  return Number(Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0]);
}

/** A thread that never checkpoints, so anything that restarts the log is the writer itself. */
function idleThread() {
  const thread = Object.assign(new EventEmitter(), {
    data: undefined as CheckpointWorkerData | undefined,
    posted: [] as unknown[],
    postMessage(message: unknown) {
      thread.posted.push(message);
      if (message === "close") Atomics.store(new Int32Array(thread.data!.closed), 0, 1);
    },
    terminate: async () => 0,
    unref() {},
  });
  return thread;
}

function startIdle(db: DatabaseSync, backstopFrames?: number) {
  const thread = idleThread();
  const checkpointer = startWalCheckpointer(db, data => { thread.data = data; return thread; }, backstopFrames);
  return { thread, checkpointer };
}

test("the writer's commits neither checkpoint nor sync while the worker owns checkpoints", t => {
  const { db, path } = writer(t);
  const { thread, checkpointer } = startIdle(db);
  assert.equal(pragma(db, "wal_autocheckpoint"), WAL_BACKSTOP_FRAMES);
  assert.equal(pragma(db, "synchronous"), 1, "commits append to the log without syncing (NORMAL)");
  commitPages(db, 1);
  const generation = logGeneration(path);
  // SQLite's default would have checkpointed inline and restarted the log at least twice by now.
  commitPages(db, 3 * WAL_CHECKPOINT_TARGET_FRAMES);
  assert.equal(logGeneration(path), generation);
  checkpointer.close();
  assert.deepEqual(thread.posted, ["close"]);
});

test("the worker checkpoints what the writer committed, so a later write restarts the log", { timeout: 30_000 }, async t => {
  const { db, path } = writer(t);
  const checkpointer = startWalCheckpointer(db);
  t.after(() => checkpointer.close());
  assert.equal(await checkpointer.mode, "worker");
  commitPages(db, 2 * WAL_CHECKPOINT_TARGET_FRAMES);
  const generation = logGeneration(path);
  // Nothing on this thread checkpoints, so only a worker pass can let a commit restart the log.
  while (logGeneration(path) === generation) {
    await sleep(50);
    commitPages(db, 1);
  }
});

test("a burst that outruns the worker restarts the log at the backstop, without a turn of the event loop", t => {
  const { db, path } = writer(t);
  // The shipped backstop is about 250 MiB of log. The mechanism is the same at a smaller one.
  const backstop = 4 * WAL_CHECKPOINT_TARGET_FRAMES;
  const { checkpointer } = startIdle(db, backstop);
  t.after(() => checkpointer.close());
  assert.equal(pragma(db, "wal_autocheckpoint"), backstop);
  commitPages(db, 1);
  const generation = logGeneration(path);
  while (framesWritten(db, path) < backstop - 50) commitPages(db, 10);
  assert.equal(logGeneration(path), generation, "below the backstop only the worker checkpoints");
  commitPages(db, 100);
  assert.notEqual(logGeneration(path), generation);
});

test("a worker that fails puts the writer back on SQLite's inline checkpoints and synced commits", async t => {
  const { db, path } = writer(t);
  const errors = t.mock.method(console, "error", () => {});
  const { thread, checkpointer } = startIdle(db);
  thread.emit("error", new Error("Cannot find module wal-checkpoint-worker.mjs"));
  thread.emit("exit", 1);
  assert.equal(await checkpointer.mode, "inline");
  assert.equal(pragma(db, "wal_autocheckpoint"), WAL_CHECKPOINT_TARGET_FRAMES);
  assert.equal(pragma(db, "synchronous"), 2, "FULL");
  assert.equal(errors.mock.callCount(), 1, "the fallback is reported once");
  assert.match(String(errors.mock.calls[0]!.arguments[0]), /checkpoint worker failed; checkpointing inline: Cannot find module/);
  commitPages(db, 1);
  const generation = logGeneration(path);
  commitPages(db, 2 * WAL_CHECKPOINT_TARGET_FRAMES);
  assert.notEqual(logGeneration(path), generation, "the writer checkpointed inline again");
  checkpointer.close();
  assert.deepEqual(thread.posted, [], "a dead worker is not waited on at close");
});

test("a worker that cannot be created leaves the writer on SQLite's defaults", async t => {
  const { db } = writer(t);
  t.mock.method(console, "error", () => {});
  const checkpointer = startWalCheckpointer(db, () => { throw new Error("no threads"); });
  assert.equal(await checkpointer.mode, "inline");
  assert.equal(pragma(db, "wal_autocheckpoint"), WAL_CHECKPOINT_TARGET_FRAMES);
  assert.equal(pragma(db, "synchronous"), 2);
});

test("close shuts the worker's connection first, so closing the writer removes the log as before", { timeout: 30_000 }, async t => {
  const { db, path } = writer(t);
  const checkpointer = startWalCheckpointer(db);
  assert.equal(await checkpointer.mode, "worker");
  commitPages(db, 100);
  assert.ok(existsSync(path + "-wal"));
  checkpointer.close();
  db.close();
  assert.equal(existsSync(path + "-wal"), false, "the writer was the last connection and checkpointed on close");
  const reopened = new DatabaseSync(path, { readOnly: true });
  t.after(() => reopened.close());
  assert.equal(Number((reopened.prepare("SELECT COUNT(*) AS n FROM pages").get() as { n: number }).n), 100);
});
