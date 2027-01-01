// What a plugin keeps for itself: 1 MB each, apart from every other plugin, and gone with it.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { Hono } from "hono";
import { PLUGIN_STORAGE_MAX_BYTES } from "../src/shared/plugin-api/v1/messages.ts";
import { UI_PLUGIN_STORAGE_FULL } from "../src/shared/ui-plugins.ts";
import { pluginManifestText, writePluginFolder } from "./helpers/ui-plugin-folder.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("ui-plugin-storage-");
process.env.MISSION_HOME = home;
const db = await import("../src/server/db.ts");
const { PLUGINS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { UiPluginStore } = await import("../src/server/ui-plugins/store.ts");
const { registerUiPluginRoutes } = await import("../src/server/ui-plugins/routes.ts");
const { deletePluginStorage, readPluginStorage, writePluginStorage } = await import("../src/server/ui-plugins/storage.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

let n = 0;
let store: InstanceType<typeof UiPluginStore>;
let app: Hono;
beforeEach(() => {
  db.openDb().exec("DELETE FROM ui_plugins");
  applyFeatureFlagIntent({ kind: "flag", id: PLUGINS_FLAG_ID, enabled: true });
  store = new UiPluginStore();
  app = new Hono();
  registerUiPluginRoutes(app, { authed: () => false, store });
});

async function plugin(): Promise<string> {
  const name = `acme-${++n}`;
  const added = await store.add(writePluginFolder(join(home, name), { "plugin.json": pluginManifestText({ name }) }));
  assert.ok(added.ok, JSON.stringify(added));
  assert.ok((await store.approve(added.plugin.id, added.plugin.waiting!.fingerprint)).ok);
  return added.plugin.id;
}
const HOST = "127.0.0.1:7317";
const dashboard = { host: HOST, origin: `http://${HOST}`, "sec-fetch-site": "same-origin", "content-type": "application/json" };
async function call(method: string, id: string, key: string, value?: string, headers: Record<string, string> = dashboard) {
  const reply = await app.request(`/api/plugins/${id}/storage/${key}`, { method, headers, ...(value === undefined ? {} : { body: JSON.stringify({ value }) }) });
  return { status: reply.status, body: await reply.json() as Record<string, unknown> };
}

test("the dashboard saves, reads and deletes a value for a plugin that is running", async () => {
  const id = await plugin();
  assert.deepEqual(await call("GET", id, "note"), { status: 200, body: { value: null } });
  assert.equal((await call("PUT", id, "note", "héllo")).status, 200);
  assert.equal((await call("PUT", id, "note", "again")).status, 200);
  assert.deepEqual((await call("GET", id, "note")).body, { value: "again" });
  assert.equal((await call("DELETE", id, "note")).status, 200);
  assert.deepEqual((await call("GET", id, "note")).body, { value: null });

  assert.equal((await call("PUT", id, "a%20name", "x")).status, 400);
  assert.equal((await call("GET", "0".repeat(16), "note")).status, 404);
  await store.setEnabled(id, false);
  assert.equal((await call("PUT", id, "note", "x")).status, 409);
  assert.equal((await call("GET", id, "note")).status, 409);
});

test("only the dashboard can use it", async () => {
  const id = await plugin();
  writePluginStorage(id, "note", "mine");
  for (const headers of [
    { host: HOST, "content-type": "application/json" },
    { ...dashboard, origin: "null", "sec-fetch-site": "cross-site" },
    { ...dashboard, "x-mission-operation-actor": "agent" },
  ]) {
    for (const [method, value] of [["GET"], ["PUT", "x"], ["DELETE"]] as const) assert.equal((await call(method, id, "note", value, headers)).status, 403, method);
  }
  assert.equal(readPluginStorage(id, "note"), "mine");
});

test("a plugin has 1 MB in all, counted in bytes with its names", async () => {
  const id = await plugin();
  const half = "x".repeat(PLUGIN_STORAGE_MAX_BYTES / 2 - 1);
  assert.equal((await call("PUT", id, "a", half)).status, 200);
  assert.equal((await call("PUT", id, "b", half)).status, 200, "exactly full");
  const over = await call("PUT", id, "c", "");
  assert.deepEqual([over.status, over.body.error], [413, UI_PLUGIN_STORAGE_FULL]);
  assert.equal(readPluginStorage(id, "c"), null);
  // Replacing a value counts its new size and not both.
  assert.equal(writePluginStorage(id, "a", half), true);
  assert.equal(writePluginStorage(id, "a", `${half}x`), false);
  assert.equal(readPluginStorage(id, "a"), half, "a refused write changes nothing");
  deletePluginStorage(id, "a");
  assert.equal(writePluginStorage(id, "a", "é".repeat(PLUGIN_STORAGE_MAX_BYTES / 4)), false, "two bytes each");
  assert.equal(writePluginStorage(id, "c", "small"), true);
});

test("a request too large to fit is refused before it is read, and the largest that fits is not", async () => {
  const id = await plugin();
  // Each of these is one byte kept and six sent.
  assert.equal((await call("PUT", id, "a", "\u0001".repeat(PLUGIN_STORAGE_MAX_BYTES - 1))).status, 200);
  const sent = { pulled: 0 };
  const chunk = new TextEncoder().encode(" ".repeat(1024 * 1024));
  const body = new ReadableStream<Uint8Array>({ pull(out) { if (++sent.pulled > 50) out.close(); else out.enqueue(chunk); } });
  const reply = await app.request(`/api/plugins/${id}/storage/b`, { method: "PUT", headers: dashboard, body, duplex: "half" } as RequestInit);
  assert.deepEqual([reply.status, await reply.json()], [413, { error: UI_PLUGIN_STORAGE_FULL }]);
  assert.ok(sent.pulled < 15, `read ${sent.pulled} MB`);
});

test("plugins do not share values or room, and removing one deletes only its own", async () => {
  const [one, two] = [await plugin(), await plugin()];
  assert.equal(writePluginStorage(one, "note", "x".repeat(PLUGIN_STORAGE_MAX_BYTES - 4)), true);
  assert.equal(writePluginStorage(two, "note", "two"), true);
  assert.ok((await store.remove(one)).ok);
  assert.equal(readPluginStorage(one, "note"), null);
  assert.equal(readPluginStorage(two, "note"), "two");
});

test("a schema 198 database gains the storage table and loses nothing", async () => {
  const id = await plugin();
  const before = db.openDb();
  before.exec("DROP TABLE ui_plugin_storage; DROP TABLE ui_plugin_activity; DROP TABLE ui_plugin_messages; PRAGMA user_version = 198;");
  db.closeDb();
  const { user_version: version } = db.openDb().prepare("PRAGMA user_version").get() as { user_version: number };
  assert.equal(version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  assert.ok(version >= 199);
  store = new UiPluginStore();
  assert.equal((await store.runnable(id)).ok, true, "its approval is kept");
  assert.equal(writePluginStorage(id, "note", "new"), true);
  assert.throws(() => writePluginStorage("f".repeat(16), "note", "x"), /FOREIGN KEY/);
});
