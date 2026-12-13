import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, afterEach, test, type TestContext } from "node:test";
import type { AchievementBatchView, AchievementsView } from "../src/shared/achievements.ts";
import type { AwayBuffer, AwayDigest } from "../src/shared/away-buffer.ts";
import type { ServerEvent } from "../src/shared/types.ts";
import { tempDir } from "./temp-root.mjs";

// Phase 5's daemon half against a real state database: batches created during Away mode go to the
// digest (whatever their kind, with the off switch winning), the digest rebuilds their lines from
// the store on every read and only the dashboard's receipt settles them, the celebration
// acknowledgement, `awayDigestWaiting`, and the Away watcher counting unlocks in the open window.

const home = tempDir("mission-achievements-away-");
process.env.HARNESS_HOME = home;

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { setUiConfig } = await import("../src/server/ui-config.ts");
const { setAwayConfig } = await import("../src/server/away/config.ts");
const { startAwayWatcher } = await import("../src/server/away/watcher.ts");
const { startAchievementTracker } = await import("../src/server/achievements/tracker.ts");
const { achievementAwayAlerts } = await import("../src/server/achievements/digest.ts");
const store = await import("../src/server/achievements/store.ts");
const { ACHIEVEMENTS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { emptyBuffer, foldAlerts, summarizeBuffer } = await import("../src/shared/away-buffer.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");

type Tracker = ReturnType<typeof startAchievementTracker>;
type Source = NonNullable<Parameters<typeof startAchievementTracker>[0]["sources"]>[number];

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const trackers: Tracker[] = [];
afterEach(() => {
  for (const tracker of trackers.splice(0)) tracker.stop();
  for (const table of ["achievement_unlocks", "achievement_batches", "achievement_progress", "achievement_meta"]) {
    openDb().exec(`DELETE FROM ${table}`);
  }
  setUiConfig({ achievementsEnabled: true });
  setAwayConfig({ away: false });
});

const statuses = () => (openDb().prepare("SELECT kind, status FROM achievement_batches ORDER BY created_at, rowid").all() as Array<{
  kind: string; status: string;
}>).map((row) => `${row.kind}:${row.status}`);

/** A tracker over a fake registry, with one source that backfills `backfillKeys`. */
function harness(t: TestContext, backfillKeys: string[] = []) {
  overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, true);
  const listeners = new Set<(event: ServerEvent) => void>();
  const announced: Array<{ view: AchievementsView; batch: AchievementBatchView | null }> = [];
  const source: Source = { id: "test:backfill", keys: backfillKeys, backfill: () => ({ keys: backfillKeys }) };
  const tracker = startAchievementTracker({
    registry: {
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
      emitAchievements(view, batch) { announced.push({ view, batch }); },
    },
    sources: [source],
    debounceMs: 60_000,
    env: {},
  });
  trackers.push(tracker);
  const fire = (event: ServerEvent) => { for (const listener of new Set(listeners)) listener(event); };
  return { tracker, fire, announced };
}

/** Seed one batch straight into the store, as the tracker would have written it. */
function seedBatch(id: string, status: string, keys: string[], over: { kind?: string; levelReached?: number | null; createdAt?: number } = {}): void {
  openDb().prepare(`INSERT INTO achievement_batches (id, kind, status, created_at, level_before, level_reached, merged_into)
    VALUES (?, ?, ?, ?, 0, ?, NULL)`).run(id, over.kind ?? "live", status, over.createdAt ?? Date.now(), over.levelReached ?? null);
  const unlock = openDb().prepare("INSERT INTO achievement_unlocks (key, unlocked_at, source, batch_id) VALUES (?, ?, 'live', ?)");
  for (const key of keys) unlock.run(key, Date.now(), id);
}

function app(deps: Partial<Parameters<typeof buildApp>[0]> = {}) {
  const registry = new Registry();
  const events: ServerEvent[] = [];
  registry.subscribe((event) => events.push(event));
  const built = buildApp({ registry, reviews: {} as never, tasks: {} as never, queues: {} as never, ...deps });
  const call = (method: string, path: string, json?: unknown, headers: Record<string, string> = {}) => built.request(path, {
    method,
    headers: { host: "127.0.0.1:7317", "content-type": "application/json", ...headers },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
  return { call, events };
}

const AGENT = { "x-harness-token": "agent" };

// ---- routing while away ----

test("while away, a live, a backfill and a back-on batch are all `digest`; the off switch wins with `quiet`", (t) => {
  setAwayConfig({ away: true });
  const { tracker } = harness(t, ["first-ship"]);
  assert.deepEqual(statuses(), ["backfill:digest"], "the backfill found while away");
  tracker.unlock(["line-by-line"], { source: "live" });
  tracker.flush();
  assert.deepEqual(statuses(), ["backfill:digest", "live:digest"]);

  setUiConfig({ achievementsEnabled: false });
  tracker.unlock(["equipped"], { source: "live" });
  tracker.flush();
  assert.deepEqual(statuses(), ["backfill:digest", "live:digest", "live:quiet"], "the off switch wins over Away");
  setUiConfig({ achievementsEnabled: true });
  assert.deepEqual(statuses(), ["backfill:digest", "live:digest", "live:merged", "back-on:digest"]);
  assert.deepEqual(store.undeliveredBatches(), [], "nothing created while away is ever queued for the browser");
});

test("at the desk a batch is `pending`, as before", (t) => {
  const { tracker } = harness(t);
  tracker.unlock(["line-by-line"], { source: "live" });
  tracker.flush();
  assert.deepEqual(statuses(), ["live:pending"]);
  assert.equal(store.undeliveredBatches().length, 1);
});

test("no `digest` or `digest-claimed` batch is ever undelivered", () => {
  seedBatch("d", "digest", ["first-chat"]);
  seedBatch("c", "digest-claimed", ["first-ship"]);
  seedBatch("p", "pending", ["line-by-line"]);
  assert.deepEqual(store.undeliveredBatches().map((batch) => batch.id), ["p"]);
});

test("`awayDigestWaiting` is true while Away is off with a `digest` batch, and announced on the return", (t) => {
  setAwayConfig({ away: true });
  const { tracker, fire, announced } = harness(t);
  tracker.unlock(["line-by-line"], { source: "live" });
  tracker.flush();
  assert.equal(announced.at(-1)!.view.awayDigestWaiting, false, "still away: the lines are not ready");
  announced.length = 0;
  setAwayConfig({ away: false });
  fire({ type: "settings_config_changed", domain: "away" });
  assert.deepEqual(announced.map((entry) => [entry.view.awayDigestWaiting, entry.batch]), [[true, null]]);
  fire({ type: "settings_config_changed", domain: "away" });
  assert.equal(announced.length, 1, "a change that leaves it as it was is not announced again");
  assert.equal(store.awayDigestWaiting(false), false, "nothing is waiting while achievements are off");
  store.claimDigestBatches(store.digestBatches().map((batch) => batch.id));
  assert.equal(store.achievementsView(true).awayDigestWaiting, false, "after the receipt");
});

// ---- the digest route ----

test("the digest rebuilds the achievement lines on every read, with their ids, and changes no status", async (t) => {
  overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, true);
  seedBatch("b1", "digest", ["first-chat", "tasks-completed:1"]);
  const pending: AwayBuffer[] = [foldAlerts(emptyBuffer(0), [{ id: "idle:a", kind: "idle", title: "auth went idle", body: "", sessionId: "a", severity: "info" }], 10)];
  const away = { takePending: () => pending.shift() ?? null };
  const { call } = app({ away: away as never });

  const first = await call("GET", "/api/away/digest");
  assert.equal(first.status, 200);
  const one = await first.json() as AwayDigest;
  assert.deepEqual(one.lines, ["auth went idle"]);
  assert.deepEqual(one.achievements!.map((line) => line.key), ["first-chat", "tasks-completed:1"]);
  assert.deepEqual(one.achievementBatchIds, ["b1"]);
  assert.equal(one.rollup, "1 finished · 2 achievements");

  // The watcher's window was handed over; a lost response, or a restart (a new app over the same
  // store), reads the achievement lines again.
  for (const reader of [call, app({ away: { takePending: () => null } as never }).call]) {
    const again = await reader("GET", "/api/away/digest");
    assert.equal(again.status, 200, "an achievement-only digest is not empty");
    const digest = await again.json() as AwayDigest;
    assert.deepEqual(digest.lines, []);
    assert.deepEqual(digest.achievementBatchIds, ["b1"]);
    assert.equal(digest.rollup, "2 achievements");
  }
  assert.deepEqual(statuses(), ["live:digest"], "reading claims nothing");

  const agent = await call("GET", "/api/away/digest", undefined, AGENT);
  assert.equal(agent.status, 204, "an agent's read carries no achievement lines");
  setAwayConfig({ away: true });
  assert.equal((await call("GET", "/api/away/digest")).status, 204, "not while away");
});

test("the receipt claims only the named `digest` batches, announces it, and a repeat is a no-op", async (t) => {
  overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, true);
  seedBatch("d1", "digest", ["first-chat"]);
  seedBatch("d2", "digest", ["first-ship"]);
  seedBatch("p", "pending", ["line-by-line"]);
  const { call, events } = app();
  const receipt = async (batchIds: string[], headers?: Record<string, string>) => call("POST", "/api/achievements/digest/ack", { batchIds }, headers);

  assert.equal((await receipt(["d1"], AGENT)).status, 404, "agents see nothing about achievements");
  const res = await receipt(["d1", "p", "missing"]);
  assert.deepEqual(await res.json(), { ok: true, claimed: 1 });
  const claimed = openDb().prepare("SELECT id, status FROM achievement_batches ORDER BY id").all();
  assert.deepEqual(claimed.map((row) => `${row.id}:${row.status}`), ["d1:digest-claimed", "d2:digest", "p:pending"]);
  const announced = events.filter((event) => event.type === "achievements");
  assert.equal(announced.length, 1);
  assert.equal((announced[0] as { view: AchievementsView }).view.awayDigestWaiting, true, "d2 is still waiting");

  assert.deepEqual(await (await receipt(["d1"])).json(), { ok: true, claimed: 0 });
  assert.equal(events.filter((event) => event.type === "achievements").length, 1, "a repeat announces nothing");
  assert.equal((await receipt(["x".repeat(65)])).status, 400);

  const digest = await (await call("GET", "/api/away/digest")).json() as AwayDigest;
  assert.deepEqual(digest.achievementBatchIds, ["d2"], "a claimed batch's lines are not read again");
});

test("acknowledging a celebration sets only a `pending` batch `celebrated`, and announces it", async (t) => {
  overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, true);
  seedBatch("p", "pending", ["line-by-line"]);
  seedBatch("d", "digest", ["first-chat"]);
  const { call, events } = app();
  assert.equal((await call("POST", "/api/achievements/batches/p/ack", undefined, AGENT)).status, 404);
  assert.deepEqual(await (await call("POST", "/api/achievements/batches/p/ack")).json(), { ok: true, changed: true });
  const announced = events.filter((event) => event.type === "achievements") as Array<{ view: AchievementsView }>;
  assert.equal(announced.length, 1);
  assert.deepEqual(announced[0]!.view.batches, [], "every other window drops it");
  assert.deepEqual(await (await call("POST", "/api/achievements/batches/p/ack")).json(), { ok: true, changed: false });
  assert.deepEqual(await (await call("POST", "/api/achievements/batches/d/ack")).json(), { ok: true, changed: false },
    "a digest batch is never celebrated");
  assert.deepEqual(statuses(), ["live:celebrated", "live:digest"]);
});

test("with the flag off the acknowledgement routes do not exist", async (t) => {
  overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, false);
  const { call } = app();
  assert.equal((await call("POST", "/api/achievements/batches/p/ack")).status, 404);
  assert.equal((await call("POST", "/api/achievements/digest/ack", { batchIds: [] })).status, 404);
});

const FOREMAN = {
  "x-mission-operation-id": "f".repeat(32),
  "x-mission-operation-surface": "automation",
  "x-mission-operation-actor": "foreman",
};

test("only the operator acknowledges: an agent or a Foreman-declared request finds no route", async (t) => {
  overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, true);
  seedBatch("p", "pending", ["line-by-line"]);
  seedBatch("d", "digest", ["first-chat"]);
  const { call } = app();
  for (const headers of [AGENT, FOREMAN]) {
    assert.equal((await call("POST", "/api/achievements/batches/p/ack", undefined, headers)).status, 404);
    assert.equal((await call("POST", "/api/achievements/digest/ack", { batchIds: ["d"] }, headers)).status, 404);
  }
  assert.deepEqual(statuses(), ["live:pending", "live:digest"], "nothing was settled");
});

test("the open window's buffer counts unlocks only for the operator while achievements are shown", async (t) => {
  overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, true);
  setAwayConfig({ away: true });
  seedBatch("d", "digest", ["first-chat", "tasks-completed:1"]);
  const watcher = startAwayWatcher({
    subscribe: () => () => undefined,
    awayScopeView: () => ({ sessions: [], tasks: [] }),
  }, () => Date.now(), { achievementAlerts: achievementAwayAlerts });
  t.after(() => watcher.stop());
  watcher.tick();
  const { call } = app({ away: watcher } as never);
  const count = async (headers: Record<string, string> = {}) =>
    ((await (await call("GET", "/api/away/buffer", undefined, headers)).json()) as { count: number }).count;

  assert.equal(await count(), 2, "the operator sees the unlocks piling up");
  assert.equal(await count(AGENT), 0, "an agent's read counts the window's other events alone");
  assert.equal(await count(FOREMAN), 0);
  setUiConfig({ achievementsEnabled: false });
  assert.equal(await count(), 0, "the off switch hides them from the operator too");
  setUiConfig({ achievementsEnabled: true });
  assert.equal(summarizeBuffer(watcher.buffer()).count, 2, "the buffer itself keeps them for the return digest");
});

// ---- the Away watcher ----

test("an earlier window's unreceipted batch is not this window's activity, and still reaches the digest", async (t) => {
  overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, true);
  const enteredAt = Date.now();
  setAwayConfig({ away: true }, enteredAt);
  seedBatch("earlier", "digest", ["first-chat"], { createdAt: enteredAt - 60_000 });
  seedBatch("now", "digest", ["tasks-completed:1"], { createdAt: enteredAt });
  assert.deepEqual(achievementAwayAlerts().map((alert) => alert.id), ["achievement:tasks-completed:1"]);

  setAwayConfig({ away: false });
  const { call } = app();
  const digest = await (await call("GET", "/api/away/digest")).json() as AwayDigest;
  assert.deepEqual(digest.achievementBatchIds, ["earlier", "now"], "the return digest still shows the earlier window's line");
});

test("a daemon restarted while away counts the unlocks still `digest` in its new window", (t) => {
  overrideFeatureFlag(t, ACHIEVEMENTS_FLAG_ID, true);
  setAwayConfig({ away: true });
  seedBatch("d", "digest", ["first-chat", "tasks-completed:1"]);
  const registry = {
    subscribe: () => () => undefined,
    awayScopeView: () => ({ sessions: [], tasks: [] }),
  };
  const watcher = startAwayWatcher(registry, () => Date.now(), { achievementAlerts: achievementAwayAlerts });
  t.after(() => watcher.stop());
  watcher.tick();
  watcher.tick();
  const summary = summarizeBuffer(watcher.buffer());
  assert.equal(summary.count, 2, "once each, however many passes");
  assert.equal(summary.rollup, "2 achievements");

  // On return the digest's lines come from the store, so the buffer's copies are dropped.
  setAwayConfig({ away: false });
  watcher.flush();
  const pending = watcher.takePending()!;
  assert.equal(pending.events.length, 2);
});
