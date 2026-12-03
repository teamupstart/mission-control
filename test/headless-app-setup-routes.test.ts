// The headless setup routes are gated by the `headless-mode` flag like every other headless surface.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = tempDir("mission-headless-app-setup-routes-");
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb } = await import("../src/server/db.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { HEADLESS_SETUP_ROUTES } = await import("../src/shared/headless-setup.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const registry = new Registry();
const app = buildApp({
  registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry),
});
const headers = { host: "127.0.0.1:7317", "content-type": "application/json" };

test("with the flag off every headless setup route answers the disabled 404 and does nothing", async () => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: false }).ok, true);
  const calls: [string, string][] = [
    ["GET", HEADLESS_SETUP_ROUTES.readiness],
    ["POST", HEADLESS_SETUP_ROUTES.installShim],
    ["POST", HEADLESS_SETUP_ROUTES.runStep],
    ["POST", HEADLESS_SETUP_ROUTES.runAll],
  ];
  for (const [method, path] of calls) {
    const res = await app.request(path, { method, headers, ...(method === "POST" ? { body: JSON.stringify({ id: "mod" }) } : {}) });
    assert.equal(res.status, 404, method + " " + path);
    assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: "headless-mode" });
  }
});

test("with the flag on the gate opens, and the routes stay loopback only and refuse a bad body, before any check runs", async () => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true }).ok, true);
  assert.equal((await app.request(HEADLESS_SETUP_ROUTES.readiness, { headers: { host: "evil.example" } })).status, 403);
  // Past the flag gate, a body that is not JSON-typed or names no step is refused without running a step.
  assert.equal((await app.request(HEADLESS_SETUP_ROUTES.runStep, { method: "POST", headers: { host: headers.host }, body: "{}" })).status, 403);
  assert.equal((await app.request(HEADLESS_SETUP_ROUTES.runStep, { method: "POST", headers, body: JSON.stringify({ id: "nonsense" }) })).status, 400);
});
