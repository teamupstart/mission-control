import assert from "node:assert/strict";
import test from "node:test";
import { createRescanQueue } from "../src/web/lib/rescan-queue.ts";

// What is at stake: Trust rescans the workspace when the window regains focus, so a repository
// cloned while Settings was open appears. A focus that lands while a rescan is already walking
// must still get a walk that starts after it - the running walk may have passed the folder the
// clone went into - and a burst of focus events must not stack walks on the daemon.

/** A fake rescan the test settles by hand, counting how many were sent. */
function harness() {
  const settlers: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const queue = createRescanQueue(
    () =>
      new Promise<void>((resolve, reject) => {
        settlers.push({ resolve, reject });
      }),
  );
  const settler = (i: number) => {
    const found = settlers[i];
    assert.ok(found, `rescan ${i} was never sent`);
    return found;
  };
  return {
    queue,
    sent: () => settlers.length,
    answer: async (i: number) => {
      settler(i).resolve();
      await flush();
    },
    fail: async (i: number) => {
      settler(i).reject(new Error("walk failed"));
      await flush();
    },
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

test("a trigger while idle sends one rescan at once", () => {
  const h = harness();
  h.queue.trigger();
  assert.equal(h.sent(), 1);
});

test("a trigger while one is in flight waits for it to answer, then sends exactly one", async () => {
  const h = harness();
  h.queue.trigger();
  h.queue.trigger();
  assert.equal(h.sent(), 1);
  await h.answer(0);
  assert.equal(h.sent(), 2);
  await h.answer(1);
  assert.equal(h.sent(), 2);
});

test("three triggers during one in-flight rescan still queue exactly one", async () => {
  const h = harness();
  h.queue.trigger();
  h.queue.trigger();
  h.queue.trigger();
  h.queue.trigger();
  assert.equal(h.sent(), 1);
  await h.answer(0);
  assert.equal(h.sent(), 2);
  await h.answer(1);
  assert.equal(h.sent(), 2);
});

test("a failed in-flight rescan still sends the queued one", async () => {
  const h = harness();
  h.queue.trigger();
  h.queue.trigger();
  await h.fail(0);
  assert.equal(h.sent(), 2);
});

test("after dispose nothing more is sent, and a queued rescan is dropped", async () => {
  const h = harness();
  h.queue.trigger();
  h.queue.trigger();
  h.queue.dispose();
  await h.answer(0);
  assert.equal(h.sent(), 1);
  h.queue.trigger();
  assert.equal(h.sent(), 1);
});
