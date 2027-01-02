import assert from "node:assert/strict";
import { chmodSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { PLUGIN_SECTION } from "../src/shared/plugin-api/v1/manifest.ts";
import { UI_PLUGIN_FILES_CHANGED, UI_PLUGIN_LIMIT, UI_PLUGIN_UNCHECKED } from "../src/shared/ui-plugins.ts";
import { pluginManifestText, writeFiles, writePluginFolder } from "./helpers/ui-plugin-folder.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("ui-plugin-store-");
process.env.MISSION_HOME = home;
const db = await import("../src/server/db.ts");
const { UiPluginStore } = await import("../src/server/ui-plugins/store.ts");
const { UI_PLUGINS_DIR } = await import("../src/server/config.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

let n = 0;
let root = "";
let clock = 1_000;
let store: InstanceType<typeof UiPluginStore>;
beforeEach(() => {
  db.openDb().exec("DELETE FROM ui_plugins");
  root = join(home, `work-${++n}`, "acme-board");
  writePluginFolder(root);
  store = new UiPluginStore({ now: () => ++clock });
});

const copies = () => readdirSync(UI_PLUGINS_DIR).sort();
async function added(path = root) {
  const result = await store.add(path);
  assert.ok(result.ok, JSON.stringify(result));
  return result.plugin;
}
async function approved(path = root) {
  const plugin = await added(path);
  const result = await store.approve(plugin.id, plugin.waiting!.fingerprint);
  assert.ok(result.ok, JSON.stringify(result));
  return result.plugin;
}
const flipByte = (file: string) => {
  const bytes = readFileSync(file);
  bytes[0] = bytes[0]! ^ 1;
  chmodSync(file, 0o600);
  writeFileSync(file, bytes);
};

test("an added plugin waits, and runs only once its exact copy is approved and on", async () => {
  let changes = 0;
  store.onChanged(() => { changes += 1; });
  const plugin = await added();
  assert.match(plugin.id, /^[0-9a-f]{16}$/);
  assert.equal(plugin.name, "Acme Board");
  assert.deepEqual(plugin.source, { kind: "folder", path: realpathSync(root) });
  assert.deepEqual(plugin.waiting?.adds, ["a board", "a page called Stats", "background work"]);
  assert.equal(plugin.current, null);
  assert.deepEqual(await store.runnable(plugin.id), { ok: false, reason: "not_approved" });

  const result = await store.approve(plugin.id, plugin.waiting!.fingerprint);
  assert.ok(result.ok);
  assert.equal(result.plugin.waiting, null);
  assert.equal(result.plugin.current?.fingerprint, plugin.waiting!.fingerprint);
  const run = await store.runnable(plugin.id);
  assert.ok(run.ok);
  assert.equal(run.dir, join(UI_PLUGINS_DIR, run.fingerprint));
  assert.equal(run.manifest.screens.length, 2);
  assert.equal(run.files.length, 4);

  await store.setEnabled(plugin.id, false);
  assert.deepEqual(await store.runnable(plugin.id), { ok: false, reason: "off" });
  await store.setEnabled(plugin.id, true);
  assert.equal((await store.runnable(plugin.id)).ok, true);

  assert.deepEqual(await store.remove(plugin.id), { ok: true });
  assert.deepEqual(await store.runnable(plugin.id), { ok: false, reason: "unknown" });
  assert.deepEqual(store.list(), []);
  assert.deepEqual(copies(), [], "its copies go with it");
  assert.equal(readdirSync(root).length, 2, "its own folder stays");
  assert.equal(changes, 5);
});

test("a new version waits while the approved one runs, then the old one becomes previous", async () => {
  const first = await approved();
  const one = first.current!.fingerprint;
  writeFiles(root, { "plugin.json": pluginManifestText({ version: "1.1.0" }) });
  const second = await added();
  assert.equal(second.id, first.id, "the same folder is the same plugin");
  const two = second.waiting!.fingerprint;
  assert.notEqual(two, one);
  assert.equal((await store.runnable(first.id) as { fingerprint: string }).fingerprint, one);
  assert.deepEqual(copies(), [one, two].sort());

  // An edit while it waits replaces what is waiting. An approval of the copy before it is refused.
  writeFiles(root, { "plugin.json": pluginManifestText({ version: "1.2.0" }) });
  const three = (await added()).waiting!.fingerprint;
  assert.deepEqual(copies(), [one, three].sort());
  for (const wrong of [two, one, "0".repeat(64)]) {
    const refused = await store.approve(first.id, wrong);
    assert.ok(!refused.ok);
    assert.equal(refused.status, 409);
  }
  assert.equal((await store.runnable(first.id) as { fingerprint: string }).fingerprint, one);

  const result = await store.approve(first.id, three);
  assert.ok(result.ok);
  assert.equal(result.plugin.current?.fingerprint, three);
  assert.equal(result.plugin.previous?.fingerprint, one);
  // Only one previous version is kept.
  writeFiles(root, { "plugin.json": pluginManifestText({ version: "2.0.0" }) });
  const last = await approved();
  assert.equal(last.previous?.fingerprint, three);
  assert.deepEqual(copies(), [three, last.current!.fingerprint].sort());
});

test("approving does not turn a plugin that is off back on", async () => {
  const plugin = await approved();
  await store.setEnabled(plugin.id, false);
  writeFiles(root, { "notes.txt": "new" });
  assert.equal((await approved()).enabled, false);
  assert.deepEqual(await store.runnable(plugin.id), { ok: false, reason: "off" });
});

test("changing one byte of an approved copy stops it, and adding it again repairs it", async () => {
  const plugin = await approved();
  const board = join(UI_PLUGINS_DIR, plugin.current!.fingerprint, PLUGIN_SECTION, "board.html");
  assert.equal((await store.runnable(plugin.id)).ok, true);
  flipByte(board);
  let changes = 0;
  store.onChanged(() => { changes += 1; });
  assert.deepEqual(await store.runnable(plugin.id), { ok: false, reason: "files_changed" });
  assert.deepEqual(await store.runnable(plugin.id), { ok: false, reason: "files_changed" });
  assert.equal(changes, 1, "windows are told once");
  assert.equal(store.get(plugin.id)?.problem, UI_PLUGIN_FILES_CHANGED);

  // A daemon that starts with a damaged copy finds it before anything asks to run it.
  const restarted = new UiPluginStore();
  const starting = restarted.start();
  assert.equal(restarted.get(plugin.id)?.problem, UI_PLUGIN_UNCHECKED, "never shown as fine before it is checked");
  await starting;
  // A check that cannot finish leaves it unchecked, never fine.
  const failing = new UiPluginStore();
  Object.assign(failing, { checkCurrent: async () => { throw new Error("no disk"); } });
  await assert.rejects(failing.start(), /no disk/);
  assert.equal(failing.get(plugin.id)?.problem, UI_PLUGIN_UNCHECKED);
  assert.equal(restarted.get(plugin.id)?.problem, UI_PLUGIN_FILES_CHANGED);

  const again = await store.add(root);
  assert.ok(again.ok);
  assert.equal(again.waiting, false, "the same files need no second approval");
  assert.equal(again.plugin.problem, null);
  assert.equal((await store.runnable(plugin.id)).ok, true);
});

test("a waiting copy edited after it was added cannot be approved", async () => {
  const plugin = await added();
  flipByte(join(UI_PLUGINS_DIR, plugin.waiting!.fingerprint, "plugin.json"));
  const refused = await store.approve(plugin.id, plugin.waiting!.fingerprint);
  assert.ok(!refused.ok);
  assert.match(refused.problems[0]!, /have changed\. Add the plugin again/);
  assert.equal(store.get(plugin.id)?.current, null);
  assert.equal((await approved()).problem, null);
});

test("going back to the approved files clears what was waiting", async () => {
  const plugin = await approved();
  writeFiles(root, { "notes.txt": "new" });
  assert.ok((await added()).waiting);
  rmSync(join(root, "notes.txt"));
  const back = await added();
  assert.equal(back.waiting, null);
  assert.equal(back.current?.fingerprint, plugin.current?.fingerprint);
  assert.deepEqual(copies(), [plugin.current!.fingerprint]);
});

test("identity is the folder, so the same name elsewhere is another plugin", async () => {
  const first = await approved();
  const other = writePluginFolder(join(home, `work-${n}`, "copy"));
  const second = await added(other);
  assert.notEqual(second.id, first.id);
  assert.equal(second.waiting?.fingerprint, first.current?.fingerprint, "the files are the same");
  assert.deepEqual(await store.runnable(second.id), { ok: false, reason: "not_approved" }, "the approval is not shared");
  await store.remove(second.id);
  assert.equal((await store.runnable(first.id)).ok, true, "removing one keeps the copy the other uses");
});

test("a plugin with a problem is not added, and neither is one past the limit", async () => {
  writeFiles(root, { "plugin.json": "{" });
  const broken = await store.add(root);
  assert.deepEqual(broken, { ok: false, status: 400, problems: ["plugin.json is not valid JSON."] });
  assert.deepEqual(store.list(), []);
  assert.equal((await store.add(join(home, "nowhere"))).ok, false);

  writePluginFolder(root);
  const insert = db.openDb().prepare("INSERT INTO ui_plugins (id, source_key, source_json, enabled, created_at, updated_at) VALUES (?, ?, '{\"kind\":\"folder\",\"path\":\"/x\"}', 1, 1, 1)");
  for (let i = 0; i < UI_PLUGIN_LIMIT; i += 1) insert.run(String(i).padStart(16, "0"), `folder:/x/${i}`);
  const full = await store.add(root);
  assert.ok(!full.ok);
  assert.equal(full.status, 409);
  assert.match(full.problems[0]!, /can hold 50 plugins/);
});

test("actions on a plugin that is gone say so", async () => {
  const id = "0".repeat(16);
  for (const result of [await store.approve(id, "0".repeat(64)), await store.setEnabled(id, true), await store.remove(id)]) {
    assert.ok(!result.ok);
    assert.equal(result.status, 404);
  }
});

test("turning off while the files are being checked wins", async () => {
  const plugin = await approved();
  const running = store.runnable(plugin.id);
  db.openDb().prepare("UPDATE ui_plugins SET enabled = 0").run();
  assert.deepEqual(await running, { ok: false, reason: "off" });
});

test("a schema 197 database gains the two plugin tables and loses nothing", async () => {
  await approved();
  const before = db.openDb();
  before.exec("DROP TABLE ui_plugin_versions; DROP TABLE ui_plugins; PRAGMA user_version = 197;");
  before.prepare("INSERT INTO app_config (key, value) VALUES ('ui-plugin-upgrade', '{}')").run();
  db.closeDb();

  const upgraded = db.openDb();
  assert.equal((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  assert.ok(db.CURRENT_DATABASE_SCHEMA_VERSION >= 198);
  assert.ok(upgraded.prepare("SELECT 1 FROM app_config WHERE key = 'ui-plugin-upgrade'").get());
  assert.deepEqual(store.list(), []);
  const plugin = await approved();
  // The table itself holds one version of each status, and an approval time for every approved one.
  const insert = upgraded.prepare(
    "INSERT INTO ui_plugin_versions (plugin_id, status, fingerprint, manifest_json, files_json, added_at, approved_at) VALUES (?, ?, ?, '{}', '[]', 1, ?)",
  );
  assert.throws(() => insert.run(plugin.id, "current", "a".repeat(64), 1), /UNIQUE/);
  assert.throws(() => insert.run(plugin.id, "waiting", "a".repeat(64), 1), /CHECK/);
  assert.throws(() => insert.run(plugin.id, "previous", "a".repeat(64), null), /CHECK/);
  assert.throws(() => insert.run("f".repeat(16), "waiting", "a".repeat(64), null), /FOREIGN KEY/);
});
