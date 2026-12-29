import assert from "node:assert/strict";
import test from "node:test";
import { WindowStartup, type StartupProblem, type StartupScreen } from "../src/main/window-startup.ts";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function fixture(show?: (screen: StartupScreen | StartupProblem, signal: AbortSignal) => Promise<void>) {
  let now = 0;
  let ready = false;
  let resume: (() => void) | undefined;
  let loads = 0;
  let loaded = 0;
  let rejectLoad = false;
  const screens: (StartupScreen | StartupProblem)[] = [];
  let problem: StartupProblem | null = null;
  const since: number[] = [];
  const errors: unknown[] = [];
  const startup = new WindowStartup({
    now: () => now,
    show: async (screen, signal) => { screens.push(screen); await show?.(screen, signal); },
    ready: async () => ready,
    problem: (began) => { since.push(began); return problem; },
    load: async () => { loads++; if (rejectLoad) throw new Error("connection lost after health"); },
    loaded: () => { loaded++; },
    log: (error) => { errors.push(error); },
    pause: (signal) => new Promise<void>((resolve) => {
      const finish = () => { signal.removeEventListener("abort", finish); resolve(); };
      resume = finish;
      signal.addEventListener("abort", finish, { once: true });
    }),
  });
  return {
    startup, screens, errors, since,
    problem: (value: StartupProblem | null) => { problem = value; },
    ready: (value: boolean) => { ready = value; },
    failLoad: (value: boolean) => { rejectLoad = value; },
    loads: () => loads,
    loaded: () => loaded,
    async tick(time: number) { now = time; resume?.(); await flush(); },
  };
}

test("startup waits for readiness, reports a delay at 60 seconds, then recovers automatically", async () => {
  const f = fixture();
  const done = f.startup.start();
  await flush();
  assert.deepEqual(f.screens, ["starting"]);
  await f.tick(20_000);
  assert.equal(f.loads(), 0, "crossing the former retry budget cannot load an unavailable origin");
  await f.tick(59_999);
  assert.deepEqual(f.screens, ["starting"]);
  await f.tick(60_000);
  assert.deepEqual(f.screens, ["starting", "slow"]);
  await f.tick(120_000);
  assert.equal(f.loads(), 0);
  assert.deepEqual(f.screens, ["starting", "slow"], "polling preserves the retry control and focus");
  f.ready(true);
  await f.tick(121_000);
  await done;
  assert.equal(f.loaded(), 1);
  await f.startup.start();
  assert.equal(f.loads(), 1, "a completed startup cannot reload active work");
});

test("a healthy startup loads immediately without waiting for the timeout", async () => {
  const f = fixture();
  f.ready(true);
  await f.startup.start();
  assert.equal(f.loads(), 1);
  assert.equal(f.loaded(), 1);
  assert.deepEqual(f.screens, ["starting"]);
});

test("a refused duration replaces startup and stops readiness retries", async () => {
  const f = fixture();
  const done = f.startup.start();
  await flush();
  await f.startup.fail("live-duration-refused");
  await done;
  f.ready(true);
  await f.startup.start();
  assert.deepEqual(f.screens, ["starting", "live-duration-refused"]);
  assert.equal(f.loads(), 0);
});

for (const screen of ["starting", "slow", "error"] as const) {
  test(`a failed ${screen} page retries without abandoning startup`, async () => {
    let failed = false;
    const f = fixture(async (state) => {
      if (state === screen && !failed) { failed = true; throw new Error("local navigation failed"); }
    });
    f.ready(screen === "error");
    f.failLoad(screen === "error");
    const done = f.startup.start();
    await flush();
    if (screen === "slow") await f.tick(60_000);
    assert.equal(failed, true);
    f.failLoad(false);
    f.ready(true);
    await f.tick(61_000);
    await f.tick(62_000);
    assert.equal(f.screens.filter((state) => state === screen).length, 2);
    assert.equal(f.loaded(), 1);
    await done;
  });

  for (const action of ["stop", "Retry"] as const) {
    test(`${action} cancels an in-flight ${screen} page`, async () => {
      let pendingSignal: AbortSignal | undefined;
      let cancelled = false;
      const f = fixture(async (state, signal) => {
        if (state !== screen || pendingSignal) return;
        pendingSignal = signal;
        await new Promise<void>((resolve) => signal?.addEventListener("abort", () => {
          cancelled = true;
          resolve();
        }, { once: true }));
      });
      const first = f.startup.start();
      f.ready(screen === "error");
      f.failLoad(screen === "error");
      await flush();
      if (screen === "slow") await f.tick(60_000);
      assert.ok(pendingSignal, "local navigation must receive its attempt signal");
      f.ready(true);
      f.failLoad(false);
      if (action === "stop") f.startup.stop();
      else await f.startup.start();
      assert.equal(pendingSignal.aborted, true);
      assert.equal(cancelled, true);
      await first;
      assert.equal(f.loaded(), action === "stop" ? 0 : 1);
    });
  }
}

test("Retry cancels the old attempt and resets the delay message", async () => {
  const f = fixture();
  const first = f.startup.start();
  await flush();
  await f.tick(60_000);
  const second = f.startup.start();
  await flush();
  await first;
  assert.deepEqual(f.screens, ["starting", "slow", "starting"]);
  f.ready(true);
  await f.tick(60_001);
  await second;
  assert.equal(f.loads(), 1);
  assert.equal(f.loaded(), 1);
});

test("a navigation failure after successful health returns to a visible retry screen", async () => {
  const f = fixture();
  f.ready(true);
  f.failLoad(true);
  const done = f.startup.start();
  await flush();
  assert.deepEqual(f.screens, ["starting", "error"]);
  assert.equal(f.errors.length, 1);
  assert.equal(f.loaded(), 0);
  f.failLoad(false);
  await f.tick(1000);
  await done;
  assert.equal(f.loads(), 2);
  assert.equal(f.loaded(), 1);
});

test("a daemon's own reason replaces the waiting screens once, follows new figures, and is withdrawn", async () => {
  const f = fixture();
  const done = f.startup.start();
  await flush();
  const short = { title: "Not enough disk space to finish upgrading", description: "needs 12.8 GiB, 11.0 GiB available" };
  f.problem(short);
  await f.tick(1_000);
  f.problem({ ...short });
  await f.tick(2_000);
  await f.tick(120_000);
  assert.deepEqual(f.screens, ["starting", short], "the same reason is not redrawn, and no generic delay replaces it");
  const less = { ...short, description: "needs 12.8 GiB, 9.0 GiB available" };
  f.problem(less);
  await f.tick(121_000);
  f.problem(null);
  await f.tick(122_000);
  assert.deepEqual(f.screens, ["starting", short, less, "starting", "slow"], "a withdrawn reason returns to waiting");
  assert.deepEqual([...new Set(f.since)], [0], "asked for what was reported since this startup began");
  f.ready(true);
  await f.tick(123_000);
  await done;
  assert.equal(f.loaded(), 1);
});

test("a daemon's reason is drawn again when the reconnecting page replaced it, and that page stays without one", async () => {
  const f = fixture();
  const reason = { title: "Mission Control could not open its database", description: "disk I/O error" };
  f.problem(reason);
  const done = f.startup.start();
  await flush();
  f.failLoad(true);
  f.ready(true);
  await f.tick(1_000);
  assert.deepEqual(f.screens, ["starting", reason, "error"]);
  f.ready(false);
  await f.tick(2_000);
  await f.tick(3_000);
  assert.deepEqual(f.screens, ["starting", reason, "error", reason], "the same reason replaces the generic page, once");
  f.ready(true);
  await f.tick(4_000);
  f.ready(false);
  f.problem(null);
  await f.tick(5_000);
  assert.deepEqual(f.screens.slice(4), ["error"], "with no reason the reconnecting page is still the right one");
  f.startup.stop();
  await done;
});

for (const boundary of ["health", "navigation"] as const) {
  test(`closing the window during ${boundary} prevents stale startup work`, async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let signal!: AbortSignal;
    let loads = 0;
    let loaded = 0;
    const startup = new WindowStartup({
      now: Date.now, show: async () => {},
      ready: async (s) => { signal = s; if (boundary === "health") await pending; return true; },
      load: async (s) => { signal = s; loads++; await pending; },
      loaded: () => { loaded++; }, log: assert.fail,
      pause: async () => { assert.fail("closed startup must not schedule another attempt"); },
    });
    const done = startup.start();
    await flush();
    startup.stop();
    assert.equal(signal.aborted, true);
    release();
    await done;
    await startup.start();
    assert.equal(loads, boundary === "health" ? 0 : 1);
    assert.equal(loaded, 0);
  });
}
