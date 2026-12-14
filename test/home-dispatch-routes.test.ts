// Headless mode phase 1: every /dispatch/* route is gated by the `headless-mode` flag, answers
// 501 once it is on, and the health capability follows the flag.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = tempDir("mission-home-dispatch-routes-");
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { HOME_DISPATCH_ROUTES } = await import("../src/shared/home-dispatch.ts");
const { DAEMON_PROTOCOL_CAPABILITIES } = await import("../src/shared/daemon-protocol.ts");
const { HomeDispatchInboxSchema } = await import("../src/shared/home-dispatch.ts");
const { claimForemanLease, releaseForemanLease, setForemanConfig } = await import("../src/server/foreman/config.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });
beforeEach(() => setFlag(false));

const registry = new Registry();
const app = buildApp({
  registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry),
});
const loopback = { host: "127.0.0.1:7317" };
const authed = { ...loopback, "x-harness-token": ensureToken() };

function setFlag(enabled: boolean) {
  const result = flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled });
  assert.equal(result.ok, true);
}
/** The residents, transcript and send routes: part of headless mode, with no flag of their own. */
const EXTRAS_PATHS = [
  "/dispatch/residents",
  "/dispatch/residents/:runId/:action",
  "/dispatch/residents/profile-defaults",
  "/dispatch/residents/profiles",
  "/dispatch/residents/profiles/:id/launch",
  "/dispatch/tasks/:taskId/transcript",
  "/dispatch/tasks/:taskId/transcript/stream",
  "/dispatch/tasks/:taskId/launch-context",
  "/dispatch/workers/:workerSessionId/launch-context",
  "/dispatch/tasks/:taskId/send",
];
const EXTRAS_ROUTES = new Set(EXTRAS_PATHS);
const concrete = (path: string) =>
  path.replace(":id", "draft-1").replace(":reviewId", "review-1").replace(":runId", "run-1").replace(":action", "pause").replace(":taskId", "task-1").replace(":workerSessionId", "worker-1").replace(":name", "kinds").replace(":nonce", "0123456789abcdef0123");
const call = (route: { method: string; path: string }, headers: Record<string, string>) =>
  app.request(concrete(route.path), { method: route.method, headers });

test("the registered /dispatch routes are exactly the declared table", () => {
  const registered = app.routes
    .filter((route) => route.path.startsWith("/dispatch/") && route.method !== "ALL")
    .map((route) => `${route.method} ${route.path}`).sort();
  assert.deepEqual(registered, HOME_DISPATCH_ROUTES.map((route) => `${route.method} ${route.path}`).sort());
  assert.equal(HOME_DISPATCH_ROUTES.length, 45);
});

test("flag off: every route answers the disabled 404, even with a token, and the capability is absent", async () => {
  for (const route of HOME_DISPATCH_ROUTES) {
    const res = await call(route, authed);
    assert.equal(res.status, 404, `${route.method} ${route.path}`);
    assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: "headless-mode" });
  }
  const health = await (await app.request("/api/health", { headers: loopback })).json() as { capabilities: string[] };
  assert.ok(!health.capabilities.includes(DAEMON_PROTOCOL_CAPABILITIES.homeDispatch));
  assert.ok(health.capabilities.includes(DAEMON_PROTOCOL_CAPABILITIES.explicitScoutFiles), "other capabilities stay");
});

// Routes a later phase has filled; they no longer answer 501. Add a path when its phase lands.
const FILLED = new Set([
  ...EXTRAS_PATHS,
  "/dispatch/sessions",
  "/dispatch/sessions/stream",
  "/dispatch/catalog/:name",
  "/dispatch/open-targets",
  "/dispatch/open-acks/:nonce",
  "/dispatch/run",
  "/dispatch/runs/:taskId",
  "/dispatch/runs/:taskId/events",
  "/dispatch/sessions/:id/end-plan",
  "/dispatch/sessions/:id/end",
  "/dispatch/tasks/:taskId/retro",
  "/dispatch/inbox",
  "/dispatch/answers",
  "/dispatch/config",
  "/dispatch/dispatch-options",
  "/dispatch/launcher/repos",
  "/dispatch/launcher/choices",
  "/dispatch/launcher/trust",
  "/dispatch/drafts",
  "/dispatch/drafts/:id",
  "/dispatch/drafts/:id/confirm",
  // The editable intent's door: 404 while `editable-intent` is off, never 501.
  "/dispatch/tasks/:taskId/intent",
  "/dispatch/tasks/:taskId/intent-stop-asking",
  "/dispatch/tasks/:taskId/adopt-intent",
  "/dispatch/workflow-fixes",
  // The Herdr app's panels: 404 while `herdr-workers` is off, never 501.
  "/dispatch/herdr/tree",
  "/dispatch/herdr/answers",
  "/dispatch/herdr/requests/:reviewId",
  "/dispatch/herdr/sessions/:id/open",
  "/dispatch/herdr/options",
  "/dispatch/herdr/tasks",
]);

test("flag on: every unfilled route is 501 with a token, 401 without one and 403 off loopback", async () => {
  setFlag(true);
  for (const route of HOME_DISPATCH_ROUTES) {
    const res = await call(route, authed);
    if (FILLED.has(route.path)) {
      assert.notEqual(res.status, 501, `${route.method} ${route.path} is filled`);
    } else {
      assert.equal(res.status, 501, `${route.method} ${route.path}`);
      assert.deepEqual(await res.json(), { error: "not implemented", feature: "headless-mode" });
    }
    assert.equal((await call(route, loopback)).status, 401, `${route.path} without a token`);
    assert.equal((await call(route, { host: "evil.example", "x-harness-token": authed["x-harness-token"] })).status, 403, `${route.path} off loopback`);
  }
  const health = await (await app.request("/api/health", { headers: loopback })).json() as { capabilities: string[] };
  assert.ok(health.capabilities.includes("home-dispatch-v1"));
});

test("a flag change takes effect on the next request, in both directions, with no restart", async () => {
  const route = { method: "GET", path: "/dispatch/inbox" };
  assert.equal((await call(route, authed)).status, 404);
  setFlag(true);
  assert.notEqual((await call(route, authed)).status, 404);
  setFlag(false);
  assert.equal((await call(route, authed)).status, 404);
});


test("the Herdr app routes need the herdr-workers preview on top of headless mode, read on each request", async () => {
  const herdr = HOME_DISPATCH_ROUTES.filter((r) => r.path.startsWith("/dispatch/herdr/"));
  assert.equal(herdr.length, 6);
  const setHerdr = (enabled: boolean) => assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "herdr-workers", enabled }).ok, true);

  setFlag(true);
  setHerdr(false);
  for (const route of herdr) {
    const res = await call(route, authed);
    assert.equal(res.status, 404, route.method + " " + route.path);
    assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: "herdr-workers" });
  }
  assert.notEqual((await call({ method: "GET", path: "/dispatch/inbox" }, authed)).status, 404, "the rest of headless mode is unaffected");

  setHerdr(true);
  for (const route of herdr) {
    // A route can still answer 404 for what it was asked about (no such request); it must not be the preview's.
    const body = (await (await call(route, authed)).json().catch(() => ({}))) as { feature?: string };
    assert.notEqual(body.feature, "herdr-workers", route.method + " " + route.path);
  }
  for (const route of herdr) assert.equal((await call(route, loopback)).status, 401, route.path + " still needs the token");

  // Headless mode off wins: the group answers its own disabled 404 first.
  setFlag(false);
  const off = await call(herdr[0]!, authed);
  assert.equal(off.status, 404);
  assert.equal(((await off.json()) as { feature: string }).feature, "headless-mode");
  setHerdr(false);
});

test("the pane extras routes and their capability follow headless mode alone", async () => {
  const capabilities = async () => ((await (await app.request("/api/health", { headers: loopback })).json()) as { capabilities: string[] }).capabilities;
  const extras = HOME_DISPATCH_ROUTES.filter((r) => EXTRAS_ROUTES.has(r.path));
  // A path may serve two methods (the profile roster reads and creates), so compare the paths, not the routes.
  assert.deepEqual(new Set(extras.map((r) => r.path)), EXTRAS_ROUTES);

  setFlag(true);
  assert.ok((await capabilities()).includes(DAEMON_PROTOCOL_CAPABILITIES.homeDispatchPaneExtras));
  for (const route of extras) {
    assert.notEqual((await call(route, authed)).status, 404, route.method + " " + route.path + " opens with headless mode alone");
  }

  setFlag(false);
  assert.ok(!(await capabilities()).includes(DAEMON_PROTOCOL_CAPABILITIES.homeDispatchPaneExtras));
  for (const route of extras) {
    const res = await call(route, authed);
    assert.equal(res.status, 404, route.method + " " + route.path);
    assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: "headless-mode" });
  }
});

test("nothing headless is reachable with the flag off, and headless-mode is the only headless flag", async () => {
  // Read the app's own route table, not the declared one, so a route added without a table entry is still caught.
  const registered = app.routes.filter((route) => route.path.startsWith("/dispatch") && route.method !== "ALL");
  assert.ok(registered.length >= HOME_DISPATCH_ROUTES.length);
  const registryModule = await import("../src/shared/feature-flag-registry.ts");
  const headlessIds = registryModule.FEATURE_FLAGS.map((f) => f.id).filter((id) => /headless|dispatch|modv2/.test(id));
  assert.deepEqual(headlessIds, ["headless-mode"]);
  for (const route of registered) {
    for (const headers of [authed, loopback]) {
      const res = await call(route, headers);
      assert.equal(res.status, 404, route.method + " " + route.path);
      assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: "headless-mode" });
    }
  }
  const unregistered = await app.request("/dispatch/never-added", { headers: authed });
  assert.equal(unregistered.status, 404);
  assert.deepEqual(await unregistered.json(), { error: "This feature is disabled.", feature: "headless-mode" });
});

test("the inbox says whether Foreman is switched on and whether a worker leads it now", async () => {
  setFlag(true);
  const cli = { ...authed, "x-harness-surface": "cli" };
  const foreman = async () => {
    const res = await app.request("/dispatch/inbox?repo=*", { headers: cli });
    assert.equal(res.status, 200);
    return HomeDispatchInboxSchema.parse(await res.json()).foreman;
  };

  setForemanConfig({ enabled: true });
  assert.deepEqual(await foreman(), { enabled: true, running: false }, "on, but no worker leads it");

  claimForemanLease("inbox-leader");
  assert.deepEqual(await foreman(), { enabled: true, running: true });

  releaseForemanLease("inbox-leader");
  setForemanConfig({ enabled: false });
  assert.deepEqual(await foreman(), { enabled: false, running: false });
});

test("the inbox reports the keyboard shortcuts as on with headless-mode alone, and 404s with it off", async () => {
  setFlag(true);
  try {
    const cli = { ...authed, "x-harness-surface": "cli" };
    const res = await app.request("/dispatch/inbox?repo=*", { headers: cli });
    assert.equal(res.status, 200);
    assert.equal(HomeDispatchInboxSchema.parse(await res.json()).keyboardShortcuts, true);
    setFlag(false);
    assert.equal((await app.request("/dispatch/inbox?repo=*", { headers: cli })).status, 404);
  } finally {
    setFlag(false);
  }
});

// `mctl get`: the catalogs are built by the daemon from the registries that own the items.
test("GET /dispatch/catalog/:name answers each catalog in its shared schema, and 404s an unknown one", async () => {
  const { CATALOG_NAMES, CATALOG_SCHEMAS } = await import("../src/shared/home-dispatch-catalog.ts");
  setFlag(true);
  for (const name of CATALOG_NAMES) {
    const res = await app.request("/dispatch/catalog/" + name, { headers: authed });
    assert.equal(res.status, 200, name);
    assert.ok(CATALOG_SCHEMAS[name].safeParse(await res.json()).success, name);
  }
  const kinds = (await (await app.request("/dispatch/catalog/kinds", { headers: authed })).json()) as {
    kinds: Array<{ slug: string; default: boolean }>;
  };
  assert.deepEqual(kinds.kinds.filter((k) => k.default).map((k) => k.slug), ["ship"]);
  assert.equal((await app.request("/dispatch/catalog/nope", { headers: authed })).status, 404);
  assert.equal((await app.request("/dispatch/catalog/kinds", { headers: loopback })).status, 401);
});

// `mctl open`: the daemon builds the list of sessions, tasks and resident profiles a link can open.
test("GET /dispatch/open-targets answers in its shared schema behind the token and the flag", async () => {
  const { OpenTargetListSchema } = await import("../src/shared/home-dispatch-open.ts");
  setFlag(true);
  try {
    const res = await app.request("/dispatch/open-targets", { headers: authed });
    assert.equal(res.status, 200);
    assert.ok(OpenTargetListSchema.safeParse(await res.json()).success);
    assert.equal((await app.request("/dispatch/open-targets", { headers: loopback })).status, 401);
  } finally {
    setFlag(false);
  }
  assert.equal((await app.request("/dispatch/open-targets", { headers: authed })).status, 404);
});

// `mctl open`: the desktop window acknowledges a link it followed, and `mctl` reads that back.
test("POST /api/open-ack is what GET /dispatch/open-acks/:nonce reports, behind the flag and the pattern", async () => {
  const nonce = "0123456789abcdef0123";
  const post = (body: unknown) => app.request("/api/open-ack", { method: "POST", headers: { ...loopback, "content-type": "application/json" }, body: JSON.stringify(body) });
  const read = async (word: string) => ((await (await app.request("/dispatch/open-acks/" + word, { headers: authed })).json()) as { acknowledged: boolean }).acknowledged;
  assert.equal((await post({ nonce })).status, 404, "flag off: the window's post is refused");
  setFlag(true);
  try {
    assert.equal(await read(nonce), false);
    assert.equal((await post({ nonce: "short" })).status, 400);
    assert.equal((await post({ nonce })).status, 204);
    assert.equal(await read(nonce), true);
    assert.equal(await read("fedcba9876543210fedc"), false, "another word was never acknowledged");
    assert.equal((await app.request("/dispatch/open-acks/" + nonce, { headers: loopback })).status, 401);
  } finally {
    setFlag(false);
  }
});
