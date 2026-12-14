// `GET /dispatch/sessions` through the real app: gated like every /dispatch route, validated like
// the dashboard's routes, and shaped by the shared schema `mctl ls` parses.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = tempDir("mission-home-session-list-");
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { NOT_IN_REPOSITORY_CODE, SessionListSchema } = await import("../src/shared/home-dispatch-sessions.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const registry = new Registry();
const app = buildApp({
  registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry),
});
const authed = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "x-harness-surface": "cli" };
const setFlag = (enabled: boolean) => assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled }).ok, true);

test("with the preview off the route answers the disabled 404 mctl status reports", async () => {
  setFlag(false);
  const res = await app.request("/dispatch/sessions", { headers: authed });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: "headless-mode" });
});

test("with the preview on it needs the token, answers the shared schema, and validates its query", async () => {
  setFlag(true);
  const noToken = await app.request("/dispatch/sessions", { headers: { host: "127.0.0.1:7317" } });
  assert.equal(noToken.status, 401);

  const ok = await app.request("/dispatch/sessions?all=1&state=idle&state=working&provider=claude", { headers: authed });
  assert.equal(ok.status, 200);
  assert.deepEqual(SessionListSchema.parse(await ok.json()), { sessions: [] });

  const badState = await app.request("/dispatch/sessions?state=sleeping", { headers: authed });
  assert.equal(badState.status, 400);

  const here = await app.request(`/dispatch/sessions?here=${encodeURIComponent(home)}`, { headers: authed });
  assert.equal(here.status, 400, "a temp directory is not a repository");
  assert.equal(((await here.json()) as { code?: string }).code, NOT_IN_REPOSITORY_CODE);
});
