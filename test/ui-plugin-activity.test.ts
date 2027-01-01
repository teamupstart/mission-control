// The record of what a plugin did, which is also what stops a retry doing it twice.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import test, { after, beforeEach } from "node:test";
import { Hono } from "hono";
import { PLUGIN_CHANGES_PER_MINUTE } from "../src/shared/plugin-api/v1/operations.ts";
import { activityOf, approvedPlugin, operate, type ApprovedPlugin } from "./helpers/ui-plugin-operations.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("ui-plugin-activity-");
process.env.MISSION_HOME = home;
const db = await import("../src/server/db.ts");
const { PLUGINS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { UiPluginStore } = await import("../src/server/ui-plugins/store.ts");
const { PLUGIN_ACTIVITY_KEPT, PluginActivity } = await import("../src/server/ui-plugins/activity.ts");
const { registerUiPluginRoutes } = await import("../src/server/ui-plugins/routes.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

let now = 1_000_000;
let n = 0;
let store: InstanceType<typeof UiPluginStore>;
let app: Hono;
let plugin: ApprovedPlugin;
let calls: number;
/** What the daemon's own handler does with the next message. */
let handler: () => Response | Promise<Response>;

/** One daemon's life. The database is what the next one finds. */
function daemon(): Hono {
  const started = new Hono();
  registerUiPluginRoutes(started, {
    authed: () => false, store, activity: new PluginActivity(() => now),
    operations: { review: () => undefined, names: { session: () => "Ada", task: () => null, resident: () => null, run: () => null } },
  });
  started.post("/api/sessions/:id/send", () => { calls += 1; return handler(); });
  return started;
}
beforeEach(async () => {
  db.openDb().exec("DELETE FROM ui_plugins");
  applyFeatureFlagIntent({ kind: "flag", id: PLUGINS_FLAG_ID, enabled: true });
  store = new UiPluginStore();
  app = daemon();
  calls = 0;
  handler = () => Response.json({ ok: true });
  plugin = await approvedPlugin(store, home, `acme-${++n}`);
});
const message = { sessionId: "s1", text: "a secret nobody else should read" };
const send = (requestId: string = randomUUID(), on = app) => operate(on, plugin, "send-message", message, { requestId });
const sent = { status: 200, body: { ok: true, result: {} } };

test("a retry while the first call runs waits for it, and one after it gets the same answer", async () => {
  let release!: (reply: Response) => void;
  handler = () => new Promise((resolve) => { release = resolve; });
  const requestId = randomUUID();
  const first = send(requestId);
  while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  let waiting = true;
  const second = send(requestId).finally(() => { waiting = false; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(waiting);
  assert.deepEqual((await activityOf(app, plugin)).map(({ state }) => state), ["started"]);
  release(Response.json({ ok: true }));
  assert.deepEqual(await Promise.all([first, second]), [sent, sent]);
  assert.deepEqual(await send(requestId), sent);
  assert.equal(calls, 1);

  // Both at the same moment, before either has a row.
  handler = () => Response.json({ ok: true });
  const together = randomUUID();
  assert.deepEqual(await Promise.all([send(together), send(together), send(together)]), [sent, sent, sent]);
  assert.equal(calls, 2);
});

test("retries whose files are checked at the same moment all get the first one's answer", async () => {
  const checked = await store.runnable(plugin.id);
  let finish!: (result: typeof checked) => void;
  let asking = 0;
  // One promise for all of them, so they go on in the same turn with no row written yet.
  const check = new Promise<typeof checked>((resolve) => { finish = resolve; });
  store.runnable = () => { asking += 1; return check; };
  const requestId = randomUUID();
  const replies = Promise.all([send(requestId), send(requestId), send(requestId)]);
  while (asking < 3) await new Promise((resolve) => setTimeout(resolve, 5));
  finish(checked);
  assert.deepEqual(await replies, [sent, sent, sent]);
  assert.equal(calls, 1);
  assert.equal((await activityOf(app, plugin)).length, 1);
});

test("a repeated refusal is the first one, and the handler is not asked again", async () => {
  handler = () => Response.json({ error: "no such session" }, { status: 404 });
  const requestId = randomUUID();
  const first = await send(requestId);
  handler = () => Response.json({ ok: true });
  assert.deepEqual(await send(requestId), first);
  assert.equal(calls, 1);
});

test("over the limit nothing new happens, and a change already made still answers", async () => {
  const requestId = randomUUID();
  await send(requestId);
  for (let i = 1; i < PLUGIN_CHANGES_PER_MINUTE; i++) assert.equal((await send()).status, 200);
  const refused = await send();
  assert.deepEqual([refused.status, refused.body.ok || refused.body.code], [429, "limit"]);
  assert.equal(calls, PLUGIN_CHANGES_PER_MINUTE);
  assert.deepEqual(await send(requestId), sent);

  // Another plugin has its own minute.
  const other = await approvedPlugin(store, home, `other-${n}`);
  assert.equal((await operate(app, other, "send-message", message)).status, 200);

  now += 60_001;
  assert.equal((await send()).status, 200);
});

test("a change already made still answers once the plugin is off, and a new one is refused", async () => {
  const requestId = randomUUID();
  await send(requestId);
  await store.setEnabled(plugin.id, false);
  assert.deepEqual(await send(requestId), sent);
  assert.equal((await send()).status, 409);
  assert.equal(calls, 1);

  // Removing the plugin takes its record with it. What is left is a refusal, never a second message.
  assert.ok((await store.remove(plugin.id)).ok);
  assert.equal((await send(requestId)).status, 404);
  assert.equal(calls, 1);
});

test("a daemon that stopped before the answer leaves the outcome unknown, and does not try again", async () => {
  handler = () => new Promise(() => {});
  const requestId = randomUUID();
  void send(requestId);
  while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 5));

  const next = daemon();
  const reply = await send(requestId, next);
  assert.deepEqual([reply.status, reply.body.ok || reply.body.code], [504, "unknown"]);
  assert.equal(calls, 1);
  assert.deepEqual((await activityOf(next, plugin)).map(({ state }) => state), ["unknown"]);
});

test("a handler that fails part way is an unknown outcome, not a refusal", async () => {
  const { error } = console;
  console.error = () => {};
  try {
    handler = () => { throw new Error("the database went away"); };
    const requestId = randomUUID();
    const reply = await send(requestId);
    assert.deepEqual([reply.status, reply.body.ok || reply.body.code], [504, "unknown"]);
    assert.deepEqual(await send(requestId), reply);
    assert.deepEqual((await activityOf(app, plugin)).map(({ state }) => state), ["unknown"]);
    assert.equal(calls, 1);
  } finally { console.error = error; }
});

test("the newest 500 are kept, without the words that were sent", async () => {
  const insert = db.openDb().prepare("INSERT INTO ui_plugin_activity (plugin_id, request_id, operation, target, state, result, at) VALUES (?, ?, 'send-message', 'Ada', 'done', '{\"status\":200,\"reply\":{\"ok\":true,\"result\":{}}}', 1)");
  for (let i = 0; i < PLUGIN_ACTIVITY_KEPT; i++) insert.run(plugin.id, `old-${i}`);
  const other = await approvedPlugin(store, home, `other-${n}`);
  insert.run(other.id, "old-0");
  const requestId = randomUUID();
  await send(requestId);

  const kept = await activityOf(app, plugin);
  assert.equal(kept.length, PLUGIN_ACTIVITY_KEPT);
  assert.equal(kept[0]!.id, requestId);
  assert.equal(kept.at(-1)!.id, "old-1");
  assert.equal((await activityOf(app, other)).length, 1);
  assert.doesNotMatch(JSON.stringify(db.openDb().prepare("SELECT * FROM ui_plugin_activity").all()), /secret/);
});

test("a schema 199 database gains both tables and both columns, and loses nothing", async () => {
  const before = db.openDb();
  before.exec(`
    DROP TABLE ui_plugin_activity; DROP TABLE ui_plugin_messages;
    ALTER TABLE reviews DROP COLUMN via_plugin; ALTER TABLE pending_turns DROP COLUMN via_plugin;
    PRAGMA user_version = 199;`);
  db.closeDb();
  const upgraded = db.openDb();
  assert.equal((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  for (const table of ["reviews", "pending_turns"]) {
    const columns = upgraded.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    assert.ok(columns.some(({ name }) => name === "via_plugin"), table);
  }
  store = new UiPluginStore();
  app = daemon();
  const { body } = await operate(app, plugin, "send-message", { sessionId: "s1", text: "after the upgrade" });
  assert.equal(body.ok, true, "the approval is kept, and the change is made and recorded");
  assert.equal((await activityOf(app, plugin)).length, 1);
});
