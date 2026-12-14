import assert from "node:assert/strict";
import test from "node:test";
import type { HomeDispatchInbox, HomeSessionRegistrationAnswer } from "../src/shared/home-dispatch.ts";
import type { DaemonResult } from "../src/mod/client.ts";
import { createPoller, type PollerDeps } from "../src/modv2/hooks/poller.ts";
import type { Notice } from "../src/modv2/hooks/notices.ts";
import type { MissionStatus } from "../src/modv2/hooks/status.ts";

type Counts = HomeDispatchInbox["counts"];

/** One question waiting, one stuck workflow run, two disabled backlog tasks: the operator's live fleet. */
const COUNTS: Counts = { waiting: 1, blocked: 1, ready: 14, running: 2, queued: 0, shelved: 2, failed: 12 };
const DAEMON = "http://127.0.0.1:7317";

const NO_STATES: Counts = { waiting: 0, blocked: 0, ready: 0, running: 0, queued: 0, shelved: 0, failed: 0 };
/** The same fleet by kind: a running and a stuck ship task, two disabled scout tasks, and a waiting resident. */
const KIND_COUNTS: NonNullable<HomeDispatchInbox["kindCounts"]> = {
  ship: { ...NO_STATES, running: 1, blocked: 1, ready: 10, failed: 10 },
  scout: { ...NO_STATES, shelved: 2, failed: 1 },
  plan: { ...NO_STATES, failed: 1 },
  bugfix: { ...NO_STATES, ready: 2 },
  document: NO_STATES,
  resident: { ...NO_STATES, running: 1, waiting: 1, ready: 2 },
  pipeline: NO_STATES,
  chat: NO_STATES,
};

const registration = (): DaemonResult<HomeSessionRegistrationAnswer> => ({
  kind: "ok",
  value: {
    sessionId: "s1",
    repoRoot: null,
    created: true,
    offerLauncher: false,
    counts: { running: 0, waiting: 0 },
    // The answer's global block has no `shelved` count, so the poller must not draw from it.
    global: { running: 2, waiting: 1, blocked: 1, queued: 0, ready: 14, slots: { used: 4, ceiling: 20 } },
    daemonVersion: "0.0.0",
    minModApi: 1,
    dashboardUrl: DAEMON,
  },
});

const inbox = (counts: Counts = COUNTS): DaemonResult<HomeDispatchInbox> => ({
  kind: "ok",
  value: { items: [], needsYou: [], counts, kindCounts: KIND_COUNTS, slots: { used: 4, ceiling: 20 }, dashboardOnly: 0, foreman: { enabled: true, running: true } },
});

/** A poller over scripted daemon answers and a hand-turned clock. */
function harness(
  script: { register: Array<DaemonResult<HomeSessionRegistrationAnswer>>; inbox: Array<DaemonResult<HomeDispatchInbox>> },
  delayFor?: PollerDeps["delayFor"],
  extra: Partial<PollerDeps> = {},
) {
  const published: MissionStatus[] = [];
  const notices: Notice[] = [];
  const asks: Array<readonly string[]> = [];
  const timers: Array<{ ms: number; fn: () => void; cancelled: boolean }> = [];
  const calls = { register: 0, inbox: 0 };
  const deps: PollerDeps = {
    daemonUrl: DAEMON,
    register: async () => {
      calls.register += 1;
      return script.register.shift() ?? { kind: "down" };
    },
    inbox: async () => {
      calls.inbox += 1;
      return script.inbox.shift() ?? { kind: "down" };
    },
    publish: (status) => {
      published.push(status);
    },
    notify: (batch) => {
      notices.push(...batch);
    },
    newAsks: (keys) => {
      asks.push(keys);
    },
    after: (ms, fn) => {
      const timer = { ms, fn, cancelled: false };
      timers.push(timer);
      return { cancel: () => (timer.cancelled = true) };
    },
    now: async () => 1000,
    log: () => undefined,
    delayFor: delayFor ?? (({ health, consecutiveFailures }) => (health === "unreachable" ? 1000 * consecutiveFailures : 5000)),
    ...extra,
  };
  const pending = () => timers.filter((t) => !t.cancelled);
  /** Fires the one live timer, as the clock would. */
  const fire = () => {
    const live = pending();
    assert.equal(live.length, 1, "exactly one timer is ever scheduled");
    live[0]!.cancelled = true;
    live[0]!.fn();
  };
  return { poller: createPoller(deps), published, notices, asks, calls, pending, fire };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the first fetch registers the session and reads the inbox in the same tick", async () => {
  const h = harness({ register: [registration()], inbox: [inbox()] });
  h.poller.setEnabled(true);
  await settle();
  assert.equal(h.calls.register, 1);
  assert.equal(h.calls.inbox, 1);
  assert.equal(h.pending().length, 1);
});

test("needs you counts waiting and blocked tasks, backlog counts shelved ones, and the kinds and Foreman come with the inbox", async () => {
  const h = harness({ register: [registration()], inbox: [inbox()] });
  h.poller.setEnabled(true);
  await settle();
  assert.deepEqual(h.published, [{
    health: "healthy",
    counts: { running: 2, needsYou: 2, backlog: 2 },
    kinds: { ship: 2, scout: 2, plan: 0, bugfix: 0, document: 0, resident: 2, pipeline: 0 },
    foreman: "running",
    daemonUrl: DAEMON,
  }]);
});

test("later fetches read only the inbox, and an unchanged answer does not redraw", async () => {
  const h = harness({ register: [registration()], inbox: [inbox(), inbox(), inbox({ ...COUNTS, queued: 1 })] });
  h.poller.setEnabled(true);
  await settle();
  h.fire();
  await settle();
  assert.equal(h.published.length, 1, "same counts, no publish");
  h.fire();
  await settle();
  assert.equal(h.published.length, 2);
  const second = h.published[1]!;
  assert.equal(second.health === "healthy" ? second.counts.backlog : null, 3);
  assert.equal(h.calls.register, 1);
});

test("a daemon that stops answering shows no counts, backs off, and the session registers again when it returns", async () => {
  const h = harness({ register: [registration(), registration()], inbox: [inbox(), { kind: "down" }, inbox()] });
  h.poller.setEnabled(true);
  await settle();
  h.fire();
  await settle();
  assert.deepEqual(h.published.at(-1), { health: "unreachable", daemonUrl: DAEMON });
  assert.equal(h.pending()[0]!.ms, 1000);
  h.fire(); // registers again, and the daemon answers
  await settle();
  assert.equal(h.calls.register, 2);
  assert.equal(h.published.at(-1)!.health, "healthy");
});

/** The health and, for a degraded status, why. */
const degradation = (status: MissionStatus) => [status.health, status.health === "degraded" ? status.degradedBy : null];

test("a refused token and an error reply are degraded, and a flag that is off is told apart from both", async () => {
  const h = harness({ register: [{ kind: "unauthorized" }, { kind: "error", status: 500 }, { kind: "off" }], inbox: [] });
  h.poller.setEnabled(true);
  await settle();
  assert.deepEqual(degradation(h.published.at(-1)!), ["degraded", "token"]);
  h.fire();
  await settle();
  assert.deepEqual(degradation(h.published.at(-1)!), ["degraded", "error"]);
  h.fire();
  await settle();
  assert.equal(h.published.at(-1)!.health, "off");
  assert.equal(h.calls.inbox, 0, "no inbox read without a registration");
});

test("a refresh during a fetch runs once more when it settles, and never starts a second loop", async () => {
  const held: Array<(r: DaemonResult<HomeDispatchInbox>) => void> = [];
  const poller = createPoller({
    daemonUrl: DAEMON,
    register: async () => registration(),
    inbox: () => new Promise((resolve) => held.push(resolve)),
    publish: () => undefined,
    notify: () => undefined,
    after: () => ({ cancel: () => undefined }),
    now: async () => 0,
    log: () => undefined,
    delayFor: () => 5000,
  });
  poller.setEnabled(true);
  await settle(); // registered, first inbox read in flight
  poller.refresh();
  poller.refresh();
  assert.equal(held.length, 1, "refreshes during a fetch wait for it");
  held[0]!(inbox());
  await settle();
  assert.equal(held.length, 2, "and then run exactly once");
});

test("hiding every component stops the timer, and showing one fetches at once", async () => {
  const h = harness({ register: [registration()], inbox: [inbox(), inbox()] });
  h.poller.setEnabled(true);
  await settle();
  h.poller.setEnabled(false);
  assert.equal(h.pending().length, 0);
  h.poller.setEnabled(true);
  await settle();
  assert.equal(h.calls.inbox, 2);
});

test("a stopped poller neither fetches nor schedules", async () => {
  const h = harness({ register: [registration()], inbox: [] });
  h.poller.stop();
  h.poller.setEnabled(true);
  h.poller.refresh();
  await settle();
  assert.equal(h.calls.register, 0);
  assert.equal(h.pending().length, 0);
});

const withItems = (...items: Array<[string, string, HomeDispatchInbox["items"][number]["state"]]>): DaemonResult<HomeDispatchInbox> => {
  const base = inbox();
  if (base.kind !== "ok") throw new Error("the fixture is ok");
  const listed = items.map(([taskId, title, state], i) => ({ taskId, title, state, kind: "ship", origin: "dashboard", changedAt: i, canMessage: false, agent: "claude", runtime: null }) as unknown as HomeDispatchInbox["items"][number]);
  return { kind: "ok", value: { ...base.value, items: listed } };
};

test("a toast names what became new between polls, and the first poll announces nothing", async () => {
  const h = harness({
    register: [registration()],
    inbox: [withItems(["a", "Old work", "running"]), withItems(["a", "Old work", "waiting"], ["b", "Fresh idea", "queued"])],
  });
  h.poller.setEnabled(true);
  await settle();
  assert.deepEqual(h.notices, [], "work already there at start is not announced");
  h.fire();
  await settle();
  assert.deepEqual(h.notices, [
    { kind: "needsYou", titles: ["Old work"] },
    { kind: "backlog", titles: ["Fresh idea"] },
  ]);
});

test("after the daemon goes quiet the next poll starts a new comparison, so nothing is announced late", async () => {
  const h = harness({
    register: [registration(), registration()],
    inbox: [withItems(["a", "One", "running"]), { kind: "down" }, withItems(["a", "One", "running"], ["b", "Two", "waiting"])],
  });
  h.poller.setEnabled(true);
  await settle();
  h.fire();
  await settle();
  h.fire();
  await settle();
  assert.deepEqual(h.notices, []);
});

test("a prompt after a quiet poll shortens the pending timer, and an outage keeps its backoff", async () => {
  // Quiet (30s) until the person has been active within the last second, then 5s; an outage backs off by failures.
  const policy: PollerDeps["delayFor"] = ({ health, consecutiveFailures, msSinceActivity }) =>
    health === "unreachable" ? 1000 * consecutiveFailures : msSinceActivity < 1000 ? 5000 : 30_000;
  const healthy = harness({ register: [registration()], inbox: [inbox()] }, policy);
  healthy.poller.setEnabled(true);
  await settle();
  assert.equal(healthy.pending()[0]!.ms, 30_000, "a quiet session polls slowly");
  healthy.poller.noteActivity(1000);
  await settle();
  assert.equal(healthy.pending().length, 1, "still exactly one timer");
  assert.equal(healthy.pending()[0]!.ms, 5000, "a prompt brings the next poll forward");

  const down = harness({ register: [registration()], inbox: [{ kind: "down" }] }, policy);
  down.poller.setEnabled(true);
  await settle();
  const backoff = down.pending()[0]!.ms;
  down.poller.noteActivity(1000);
  await settle();
  assert.equal(down.pending()[0]!.ms, backoff, "activity does not cut an outage's backoff short");
});

test("with notices off the poll still publishes, and nothing is toasted or opened", async () => {
  const h = harness(
    {
      register: [registration()],
      inbox: [withItems(["a", "Old work", "running"]), withItems(["a", "Old work", "waiting"], ["b", "Fresh idea", "queued"])],
    },
    undefined,
    { noticesOn: () => false },
  );
  h.poller.setEnabled(true);
  await settle();
  h.fire();
  await settle();
  assert.deepEqual(h.notices, []);
  assert.deepEqual(h.asks, []);
  assert.equal(h.published.at(-1)?.health, "healthy", "the banner is still fed");
});

test("notices turned on later announce only what changes then, never what came while they were off", async () => {
  let on = false;
  const h = harness(
    {
      register: [registration()],
      inbox: [
        withItems(["a", "Old work", "running"]),
        withItems(["a", "Old work", "waiting"]),
        withItems(["a", "Old work", "waiting"]),
        withItems(["a", "Old work", "waiting"], ["b", "Fresh idea", "queued"]),
      ],
    },
    undefined,
    { noticesOn: () => on },
  );
  h.poller.setEnabled(true);
  await settle();
  h.fire();
  await settle();
  assert.deepEqual(h.notices, [], "the ask that came while notices were off is remembered, not announced");
  on = true;
  h.fire();
  await settle();
  assert.deepEqual(h.notices, [], "an unchanged board announces nothing once notices are on");
  h.fire();
  await settle();
  assert.deepEqual(h.notices, [{ kind: "backlog", titles: ["Fresh idea"] }]);
});

test("notices are on when the poller is not told otherwise", async () => {
  const h = harness({
    register: [registration()],
    inbox: [withItems(["a", "Old work", "running"]), withItems(["a", "Old work", "waiting"])],
  });
  h.poller.setEnabled(true);
  await settle();
  h.fire();
  await settle();
  assert.deepEqual(h.notices, [{ kind: "needsYou", titles: ["Old work"] }]);
});
