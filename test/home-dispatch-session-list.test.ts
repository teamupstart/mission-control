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

test("the stream route is gated, needs the token, validates its query, and opens with a snapshot then sends upserts and removals", async () => {
  const { SessionStreamEventSchema } = await import("../src/shared/home-dispatch-sessions.ts");
  setFlag(false);
  const off = await app.request("/dispatch/sessions/stream", { headers: authed });
  assert.equal(off.status, 404);
  assert.deepEqual(await off.json(), { error: "This feature is disabled.", feature: "headless-mode" });

  setFlag(true);
  assert.equal((await app.request("/dispatch/sessions/stream", { headers: { host: "127.0.0.1:7317" } })).status, 401);
  assert.equal((await app.request("/dispatch/sessions/stream?state=sleeping", { headers: authed })).status, 400);

  const res = await app.request("/dispatch/sessions/stream?provider=claude", { headers: authed });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const next = async (): Promise<ReturnType<typeof SessionStreamEventSchema.parse>> => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
        if (data) return SessionStreamEventSchema.parse(JSON.parse(data));
        continue;
      }
      const { value, done } = await reader.read();
      assert.equal(done, false, "the stream stays open");
      buffer += decoder.decode(value, { stream: true });
    }
  };
  try {
    assert.deepEqual(await next(), { type: "snapshot", sessions: [] });

    registry.registerSdkSession({ id: "sdk:streamed", agent: "claude", name: "streamed", cwd: "/repo/streamed", agentSessionId: "conv:streamed" });
    registry.applyDriverEvent("sdk:streamed", { kind: "state", state: "working", activity: "Running npm test" });
    let added = await next();
    while (added.type === "upsert" && added.session.state !== "working") added = await next();
    assert.ok(added.type === "upsert" && added.session.name === "streamed" && added.session.state === "working");

    registry.applyDriverEvent("sdk:streamed", { kind: "exited", reason: "done" } as never);
    const ended = await next();
    assert.ok(ended.type === "upsert" && ended.session.state === "ended", "an exit is an update, not a removal");
    const removed = await next();
    assert.deepEqual(removed, { type: "remove", sessionId: "sdk:streamed" }, "the eviction is the removal");
  } finally {
    await reader.cancel();
  }
});
