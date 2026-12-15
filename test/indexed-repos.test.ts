import assert from "node:assert/strict";
import test from "node:test";
import type { RepoReadOutcome } from "../src/web/lib/api.ts";
import { createIndexedReposController, type IndexedRepos } from "../src/web/lib/indexed-repos.ts";

// What is at stake: `useIndexedRepos` is the only way Trust reads the repository index, and
// later phases re-read trusted folders and track first-seen repositories whenever its `revision`
// changes. A counter that never moves hides a fresh clone from them; one that moves on every
// identical rescan re-reads on every focus. And when the indexed directories change, the old
// list must give way to "loading" - never to an answer sent for the directories that were.

interface Call {
  rescan: boolean;
  settle: (repos: string[], outcome: RepoReadOutcome) => Promise<void>;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

/** A controller over a fake `fetchReposAnswer` the test answers by hand, read by read. */
function harness() {
  const calls: Call[] = [];
  const published: IndexedRepos[] = [];
  const controller = createIndexedReposController({
    read: (rescan) =>
      new Promise((resolve) => {
        calls.push({
          rescan,
          settle: async (repos, outcome) => {
            resolve({ repos, outcome });
            await flush();
          },
        });
      }),
    publish: (state) => published.push(state),
  });
  const call = (i: number): Call => {
    const found = calls[i];
    assert.ok(found, `read ${i} was never sent`);
    return found;
  };
  const latest = (): IndexedRepos => published.at(-1) ?? { repos: null, revision: 0 };
  return { controller, calls, published, call, latest };
}

test("mount sends the cached read and a rescan", () => {
  const h = harness();
  h.controller.readAll();
  assert.deepEqual(h.calls.map((c) => c.rescan), [false, true]);
  assert.equal(h.published.length, 0);
});

test("revision rises when an answer changes the list and holds for an identical answer", async () => {
  const h = harness();
  h.controller.readAll();
  await h.call(0).settle(["/a"], "answered");
  assert.deepEqual(h.latest(), { repos: ["/a"], revision: 1 });

  // The mount rescan finds the same list: nothing to re-read downstream.
  await h.call(1).settle(["/a"], "answered");
  assert.deepEqual(h.latest(), { repos: ["/a"], revision: 1 });
  assert.equal(h.published.length, 1);

  // A focus rescan finds a fresh clone.
  h.controller.rescan();
  await h.call(2).settle(["/a", "/b"], "answered");
  assert.deepEqual(h.latest(), { repos: ["/a", "/b"], revision: 2 });

  // Another focus, nothing new on disk.
  h.controller.rescan();
  await h.call(3).settle(["/a", "/b"], "answered");
  assert.deepEqual(h.latest(), { repos: ["/a", "/b"], revision: 2 });
  assert.equal(h.published.length, 2);

  // A repository removed from disk is a change too.
  h.controller.rescan();
  await h.call(4).settle(["/b"], "answered");
  assert.deepEqual(h.latest(), { repos: ["/b"], revision: 3 });
});

test("a held answer (read failed, window keeps its list) counts by content like any other", async () => {
  const h = harness();
  h.controller.readAll();
  await h.call(0).settle(["/a"], "answered");
  await h.call(1).settle(["/a"], "held");
  assert.deepEqual(h.latest(), { repos: ["/a"], revision: 1 });
});

test("an index change returns to loading and applies the new index, never a dropped answer", async () => {
  const h = harness();
  h.controller.readAll();
  await h.call(0).settle(["/old/a"], "answered");
  await h.call(1).settle(["/old/a"], "answered");
  // A focus rescan is out when the indexed directories change.
  h.controller.rescan();
  assert.equal(h.calls.length, 3);

  h.controller.dropped();
  assert.deepEqual(h.latest(), { repos: null, revision: 1 });
  // The drop re-runs the mount reads: a cached read now, and a rescan queued behind the one out.
  assert.deepEqual(h.calls.map((c) => c.rescan), [false, true, true, false]);

  // The rescan sent before the change answers for the directories that were: not applied.
  await h.call(2).settle(["/old/a"], "dropped");
  assert.deepEqual(h.latest(), { repos: null, revision: 1 });
  // Its slot freed, the queued rescan goes out for the new index.
  assert.deepEqual(h.calls.map((c) => c.rescan), [false, true, true, false, true]);

  await h.call(3).settle(["/new/b"], "answered");
  assert.deepEqual(h.latest(), { repos: ["/new/b"], revision: 2 });
  await h.call(4).settle(["/new/b"], "answered");
  assert.deepEqual(h.latest(), { repos: ["/new/b"], revision: 2 });
});

test("after an index change, a list identical to the old one still replaces loading", async () => {
  const h = harness();
  h.controller.readAll();
  await h.call(0).settle(["/a"], "answered");
  await h.call(1).settle(["/a"], "answered");
  h.controller.dropped();
  assert.equal(h.latest().repos, null);
  await h.call(2).settle(["/a"], "answered");
  assert.deepEqual(h.latest(), { repos: ["/a"], revision: 2 });
});

test("a failed read keeps loading while another read can still answer", async () => {
  const h = harness();
  h.controller.readAll();
  await h.call(0).settle([], "failed");
  assert.equal(h.published.length, 0, "the failure must not show an empty index over loading");
  await h.call(1).settle(["/a"], "answered");
  assert.deepEqual(h.latest(), { repos: ["/a"], revision: 1 });
});

test("when every read has failed, the empty answer is shown", async () => {
  const h = harness();
  h.controller.readAll();
  await h.call(1).settle([], "failed");
  assert.equal(h.published.length, 0);
  await h.call(0).settle([], "failed");
  assert.deepEqual(h.latest(), { repos: [], revision: 1 });
});

test("an obsolete read settling last after every replacement failed still ends loading", async () => {
  const h = harness();
  h.controller.readAll();
  // The mount rescan answers; the cached read is still out when the index changes.
  await h.call(1).settle(["/old/a"], "answered");
  h.controller.dropped();
  assert.equal(h.latest().repos, null);
  // Both replacement reads (cached read 2, rescan 3) fail with nothing held.
  await h.call(2).settle([], "failed");
  await h.call(3).settle([], "failed");
  assert.equal(h.latest().repos, null, "the obsolete read is still out and could not answer, but has not settled");
  // The obsolete read settles last, for the directories that were: no read is left to answer.
  await h.call(0).settle(["/old/a"], "dropped");
  assert.deepEqual(h.latest(), { repos: [], revision: 2 });
});

test("an obsolete read settling while a replacement is still out leaves loading to it", async () => {
  const h = harness();
  h.controller.readAll();
  await h.call(1).settle(["/old/a"], "answered");
  h.controller.dropped();
  await h.call(0).settle(["/old/a"], "dropped");
  assert.equal(h.latest().repos, null);
  await h.call(2).settle(["/new/b"], "answered");
  assert.deepEqual(h.latest(), { repos: ["/new/b"], revision: 2 });
});

test("after dispose no answer is applied and no rescan is sent", async () => {
  const h = harness();
  h.controller.readAll();
  h.controller.rescan();
  h.controller.dispose();
  await h.call(0).settle(["/a"], "answered");
  await h.call(1).settle(["/a"], "answered");
  assert.equal(h.published.length, 0);
  h.controller.rescan();
  h.controller.dropped();
  h.controller.readAll();
  assert.equal(h.calls.length, 2, "the queued rescan was dropped and nothing new was sent");
});
