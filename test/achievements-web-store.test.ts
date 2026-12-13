import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { AchievementBatchView, AchievementsView } from "../src/shared/achievements.ts";
import {
  getAchievementsState,
  loadAchievements,
  receiveAchievementsEvent,
  subscribeAchievements,
  syncAchievements,
} from "../src/web/achievements/store.ts";

// The dashboard's achievements store: it follows the flag, reads the view on every connect,
// takes each `achievements` event whole, and never lets a read overwrite a newer event.

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  syncAchievements(false);
});

const view = (level: number): AchievementsView => ({
  enabled: true, level, unlocks: [], ladders: {}, batches: [], firstEnabledAt: 1, tourActive: false, awayDigestWaiting: false,
});
const batch: AchievementBatchView = { id: "b1", kind: "live", createdAt: 2, keys: ["first-ship"], levelBefore: 0, levelReached: 1 };

/** A fetch whose answer the test releases, recording each request. */
function deferredFetch() {
  const requests: string[] = [];
  let release: (value: AchievementsView) => void = () => {};
  globalThis.fetch = (async (input: string | URL | Request) => {
    requests.push(String(input));
    const body = await new Promise<AchievementsView>((resolve) => { release = resolve; });
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { requests, release: (value: AchievementsView) => release(value) };
}

test("while the flag is off the store holds nothing, asks nothing, and ignores events", () => {
  let fetched = false;
  globalThis.fetch = (async () => { fetched = true; return new Response("{}"); }) as typeof fetch;
  syncAchievements(false, { reload: true });
  receiveAchievementsEvent(view(1), batch);
  assert.deepEqual(getAchievementsState(), { view: null, latestBatch: null });
  assert.equal(fetched, false);
});

test("turning the flag on reads the view; an event then replaces it whole; turning it off forgets it", async () => {
  const fetcher = deferredFetch();
  let notified = 0;
  const unsubscribe = subscribeAchievements(() => { notified += 1; });
  syncAchievements(true);
  assert.deepEqual(fetcher.requests, ["/api/achievements"]);
  fetcher.release(view(0));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(getAchievementsState().view?.level, 0);
  receiveAchievementsEvent(view(1), batch);
  assert.deepEqual(getAchievementsState(), { view: view(1), latestBatch: batch });
  syncAchievements(false);
  assert.deepEqual(getAchievementsState(), { view: null, latestBatch: null });
  assert.equal(notified, 3);
  unsubscribe();
});

test("a read that an event overtook never overwrites the newer view", async () => {
  const fetcher = deferredFetch();
  syncAchievements(true);
  receiveAchievementsEvent(view(2), batch);
  fetcher.release(view(0));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(getAchievementsState().view?.level, 2);
});

test("a reconnect reads again while the flag stays on", async () => {
  const fetcher = deferredFetch();
  syncAchievements(true);
  syncAchievements(true);
  assert.equal(fetcher.requests.length, 1, "a repeated flag frame does not re-read");
  syncAchievements(true, { reload: true });
  assert.equal(fetcher.requests.length, 2, "every snapshot does");
  fetcher.release(view(1));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(getAchievementsState().view?.level, 1, "the latest read lands");
});

test("loadAchievements leaves the store alone when the route refuses", async () => {
  globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
  syncAchievements(true);
  receiveAchievementsEvent(view(3), null);
  await loadAchievements();
  assert.equal(getAchievementsState().view?.level, 3);
});

test("a read that stalls gives up at its timeout, and a later read still lands", async () => {
  let aborted = false;
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => { aborted = true; reject(init.signal!.reason); });
  })) as typeof fetch;
  syncAchievements(true);
  await loadAchievements({ timeoutMs: 20 });
  assert.equal(aborted, true, "the stalled request was abandoned");
  assert.equal(getAchievementsState().view, null);
  globalThis.fetch = (async () => new Response(JSON.stringify(view(2)), { status: 200 })) as typeof fetch;
  await loadAchievements();
  assert.equal(getAchievementsState().view?.level, 2);
});
