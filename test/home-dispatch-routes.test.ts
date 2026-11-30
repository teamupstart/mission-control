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

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });
beforeEach(() => { setFlag(false); setExtras(false); });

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
function setExtras(enabled: boolean) {
  const result = flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-pane-extras", enabled });
  assert.equal(result.ok, true);
}
/** The residents, transcript and send routes: owned by the pane extras preview as well as headless mode. */
const EXTRAS_PATHS = [
  "/dispatch/residents",
  "/dispatch/residents/:runId/:action",
  "/dispatch/tasks/:taskId/transcript",
  "/dispatch/tasks/:taskId/transcript/stream",
  "/dispatch/tasks/:taskId/send",
];
const EXTRAS_ROUTES = new Set(EXTRAS_PATHS);
const concrete = (path: string) =>
  path.replace(":id", "draft-1").replace(":runId", "run-1").replace(":action", "pause").replace(":taskId", "task-1");
const call = (route: { method: string; path: string }, headers: Record<string, string>) =>
  app.request(concrete(route.path), { method: route.method, headers });

test("the registered /dispatch routes are exactly the declared table", () => {
  const registered = app.routes
    .filter((route) => route.path.startsWith("/dispatch/") && route.method !== "ALL")
    .map((route) => `${route.method} ${route.path}`).sort();
  assert.deepEqual(registered, HOME_DISPATCH_ROUTES.map((route) => `${route.method} ${route.path}`).sort());
  assert.equal(HOME_DISPATCH_ROUTES.length, 14);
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
  "/dispatch/inbox",
  "/dispatch/answers",
  "/dispatch/config",
  "/dispatch/dispatch-options",
  "/dispatch/drafts",
  "/dispatch/drafts/:id",
  "/dispatch/drafts/:id/confirm",
]);

test("flag on: every unfilled route is 501 with a token, 401 without one and 403 off loopback", async () => {
  setFlag(true);
  setExtras(true);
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

test("the pane extras routes need their own preview: with headless mode alone they answer 404 naming it, and the capability follows", async () => {
  setFlag(true);
  const capabilities = async () => ((await (await app.request("/api/health", { headers: loopback })).json()) as { capabilities: string[] }).capabilities;
  assert.ok(!(await capabilities()).includes(DAEMON_PROTOCOL_CAPABILITIES.homeDispatchPaneExtras));
  for (const route of HOME_DISPATCH_ROUTES.filter((r) => EXTRAS_ROUTES.has(r.path))) {
    const res = await call(route, authed);
    assert.equal(res.status, 404, `${route.method} ${route.path}`);
    assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: "headless-pane-extras" });
  }
  // The rest of the group is unaffected.
  assert.notEqual((await call({ method: "GET", path: "/dispatch/inbox" }, authed)).status, 404);

  setExtras(true);
  assert.ok((await capabilities()).includes(DAEMON_PROTOCOL_CAPABILITIES.homeDispatchPaneExtras));
  for (const route of HOME_DISPATCH_ROUTES.filter((r) => EXTRAS_ROUTES.has(r.path))) {
    assert.notEqual((await call(route, authed)).status, 404, `${route.method} ${route.path} opens with the preview`);
  }
  // The extras never open the group by themselves: with headless mode off everything is 404 and the capability is gone.
  setFlag(false);
  assert.ok(!(await capabilities()).includes(DAEMON_PROTOCOL_CAPABILITIES.homeDispatchPaneExtras));
  assert.equal((await call({ method: "GET", path: "/dispatch/residents" }, authed)).status, 404);
  assert.deepEqual(await (await call({ method: "GET", path: "/dispatch/residents" }, authed)).json(), { error: "This feature is disabled.", feature: "headless-mode" });
});
