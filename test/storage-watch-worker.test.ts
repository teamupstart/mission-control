import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { on } from "node:events";
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import type { ChangeReport } from "../src/server/storage-watch.ts";

test("recursive file events identify a slot and an updater download, then measure net growth from remembered allocation", {timeout: 40_000}, async t => {
  const root = realpathSync(tempDir("storage-watch-"));
  const slot = "worktree-pools/example/1";
  const updates = "update-downloads";
  for (const key of [slot, updates]) mkdirSync(join(root, key), {recursive: true});
  const worker = new Worker(new URL("../src/server/storage-watch-worker.mjs", import.meta.url), {workerData: {root}, execArgv: []});
  t.after(async () => { await worker.terminate(); });
  const messages = on(worker, "message");
  t.after(async () => { await messages.return?.(); });
  assert.deepEqual((await messages.next()).value![0], {type: "ready"});
  const next = async () => new Map(((await messages.next()).value![0] as ChangeReport).units);
  for (const key of [slot, updates]) writeFileSync(join(root, key, "output"), Buffer.alloc(2 ** 20, 1));
  const first = await next();
  while (!first.has(slot) || !first.has(updates)) {
    for (const [key, estimate] of await next()) first.set(key, estimate);
  }
  for (const key of [slot, updates]) {
    assert.ok(first.get(key)!.events > 0);
    assert.equal(first.get(key)!.unbased, true);
    assert.ok(first.get(key)!.unbasedBytes >= 2 ** 20);
    worker.postMessage({type: "walked", key, startedAt: Date.now(), reason: "measured"});
  }
  appendFileSync(join(root, updates, "output"), Buffer.alloc(2 ** 20, 2));
  const second = await next();
  assert.ok(second.get(updates)!.growthBytes >= 2 ** 20);
  assert.equal(second.get(updates)!.unbasedBytes, 0);
  assert.equal(second.has(slot), false);
  worker.postMessage({type: "removed", key: slot});
  writeFileSync(join(root, slot, "output"), Buffer.alloc(2 * 2 ** 20, 3));
  const replacement = (await next()).get(slot)!;
  assert.equal(replacement.growthBytes, 0);
  assert.ok(replacement.unbasedBytes >= 2 * 2 ** 20);
});

test("posting-time allocation, deletion, measured overlap, raised reports and burst recovery", async () => {
  const {storageWatchEvents} = await import("../src/server/storage-watch-events.ts");
  const {unlinkSync, truncateSync, statSync} = await import("node:fs");
  const root = tempDir("watch-events-");
  const key = "update-downloads";
  mkdirSync(join(root, key));
  const path = key + "/blob";
  const blob = join(root, path);
  const mib = 2 ** 20;
  let clock = 0;
  const stream = storageWatchEvents(root, () => ++clock);
  const size = () => statSync(blob).blocks * 512;
  const report = async () => (await stream.post())!.units[0]![1] as import("../src/server/storage-watch.ts").ChangeEstimate;
  const measured = () => stream.walked({key, startedAt: clock, reason: "measured"});
  writeFileSync(blob, Buffer.alloc(mib, 1));
  stream.event(path);
  appendFileSync(blob, Buffer.alloc(mib, 1));
  const base = size();
  assert.equal((await report()).unbasedBytes, base);
  measured();
  writeFileSync(blob, Buffer.alloc(2 * mib, 2));
  stream.event(path);
  assert.equal((await report()).growthBytes, 0);
  appendFileSync(blob, Buffer.alloc(mib, 2));
  stream.event(path);
  const gain = size() - base;
  assert.equal((await report()).growthBytes, gain);
  const raised = clock;
  appendFileSync(blob, Buffer.alloc(mib, 3));
  stream.event(path);
  const additional = size() - base - gain;
  await report();
  stream.walked({key, startedAt: raised, reason: "raised"});
  assert.equal((await report()).growthBytes, additional);
  stream.walked({key, startedAt: raised, reason: "measured"});
  const overlap = await report();
  assert.equal(overlap.unbasedBytes, additional);
  assert.equal(overlap.growthBytes, 0);
  assert.equal(overlap.unbased, true);
  measured();
  for (let i = 0; i < 1000; i++) stream.event(path);
  truncateSync(blob, 0);
  assert.equal((await report()).burst, true);
  measured();
  appendFileSync(blob, Buffer.alloc(mib, 1));
  stream.event(path);
  const afterBurst = await report();
  assert.equal(afterBurst.unbasedBytes, size());
  assert.equal(afterBurst.growthBytes, 0);
  measured();
  unlinkSync(blob);
  stream.event(path);
  const deleted = await report();
  assert.equal(deleted.unbased, false);
  assert.equal(deleted.growthBytes, 0);
  stream.event(path + ".unknown");
  assert.equal((await report()).unbased, true);
});

test("a moved tree is unsized on the second post, normal new directories and loose container files are distinguished", async () => {
  const {storageWatchEvents} = await import("../src/server/storage-watch-events.ts");
  const {renameSync} = await import("node:fs");
  const root = tempDir("watch-trees-");
  const key = "worktrees/task";
  const dir = key + "/out";
  mkdirSync(join(root, dir), {recursive: true});
  const stream = storageWatchEvents(root);
  const estimate = async () => (await stream.post())?.units[0]?.[1] as import("../src/server/storage-watch.ts").ChangeEstimate | undefined;
  stream.event(dir);
  await estimate();
  writeFileSync(join(root, dir, "file"), Buffer.alloc(8192, 1));
  stream.event(dir + "/file");
  assert.equal((await estimate())?.unsized, false);
  stream.walked({key, startedAt: Date.now(), reason: "measured"});
  renameSync(join(root, dir), join(root, key, "old"));
  mkdirSync(join(root, dir));
  writeFileSync(join(root, dir, "file"), Buffer.alloc(4096, 2));
  stream.event(dir);
  await estimate();
  assert.equal((await estimate())?.unsized, true);
  stream.event(dir + "/file");
  assert.ok((await estimate())!.unbasedBytes > 0);
  writeFileSync(join(root, "worktrees/loose"), "remainder");
  stream.event("worktrees/loose");
  const loose = await stream.post();
  assert.deepEqual(loose?.containers, ["worktrees"]);
  assert.deepEqual(loose?.units, []);
});

test("a removal drops checkout baselines and keeps queued events for a replacement at the same path", async () => {
  const {storageWatchEvents} = await import("../src/server/storage-watch-events.ts");
  const {renameSync, statSync} = await import("node:fs");
  const root = tempDir("watch-recycled-");
  const key = "worktrees/build";
  const dir = join(root, key);
  const path = key + "/output";
  const file = join(root, path);
  const stream = storageWatchEvents(root);
  for (const replacementPending of [false, true]) {
    mkdirSync(dir, {recursive: true});
    writeFileSync(file, Buffer.alloc(8192, 1));
    stream.event(path);
    await stream.post();
    renameSync(dir, join(tempDir("watch-away-"), "checkout"));
    mkdirSync(dir);
    writeFileSync(file, Buffer.alloc(4096, 2));
    if (replacementPending) stream.event(path);
    stream.removed(key);
    if (!replacementPending) {
      assert.equal(await stream.post(), undefined);
      stream.event(path);
    }
    assert.deepEqual((await stream.post())?.units, [[key, {
      events: 1, growthBytes: 0, unbasedBytes: statSync(file).blocks * 512,
      unbased: true, burst: false, unsized: false,
    }]]);
  }
});
