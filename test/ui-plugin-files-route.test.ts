// Sending a plugin's approved files: the headers that seal a page, and everything that is refused.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { Hono } from "hono";
import { PLUGIN_SECTION } from "../src/shared/plugin-api/v1/manifest.ts";
import { writeFiles, writePluginFolder } from "./helpers/ui-plugin-folder.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("ui-plugin-files-route-");
process.env.MISSION_HOME = home;
const sdk = join(home, "sdk");
process.env.MISSION_PLUGIN_SDK_DIR = sdk;
const db = await import("../src/server/db.ts");
const { PLUGINS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { UiPluginStore } = await import("../src/server/ui-plugins/store.ts");
const { registerUiPluginRoutes } = await import("../src/server/ui-plugins/routes.ts");
const { UI_PLUGINS_DIR } = await import("../src/server/config.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

let n = 0;
let root = "";
let store: InstanceType<typeof UiPluginStore>;
let app: Hono;
const flag = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: PLUGINS_FLAG_ID, enabled });
beforeEach(() => {
  db.openDb().exec("DELETE FROM ui_plugins");
  root = writePluginFolder(join(home, `work-${++n}`, "acme"), {
    [`${PLUGIN_SECTION}/app.js`]: "export {};",
    [`${PLUGIN_SECTION}/a b#c.txt`]: "odd name",
    [`${PLUGIN_SECTION}/thing.unknown`]: "x",
  });
  store = new UiPluginStore();
  app = new Hono();
  registerUiPluginRoutes(app, { authed: () => false, store });
  flag(true);
});

async function approved(): Promise<{ id: string; fingerprint: string }> {
  const added = await store.add(root);
  assert.ok(added.ok);
  const { id, waiting } = added.plugin;
  assert.ok((await store.approve(id, waiting!.fingerprint)).ok);
  return { id, fingerprint: waiting!.fingerprint };
}
const HOST = "127.0.0.1:7317";
/** What a sealed frame sends: no origin the daemon could recognise. */
const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers: { host: HOST, ...headers } });
const address = ({ id, fingerprint }: { id: string; fingerprint: string }, file = "stats.html") =>
  `/api/plugins/${id}/files/${fingerprint}/${PLUGIN_SECTION}/${file}`;

test("a page comes with the policy that seals it to its own files and the helper files", async () => {
  const plugin = await approved();
  const page = await get(address(plugin));
  assert.equal(page.status, 200);
  assert.equal(await page.text(), "<!doctype html><title>Stats</title>");
  const allowed = `http://${HOST}/api/plugins/${plugin.id}/files/${plugin.fingerprint}/ http://${HOST}/api/plugins/sdk/v1/`;
  const policy = page.headers.get("content-security-policy")!.split("; ");
  for (const rule of [
    "default-src 'none'", `script-src ${allowed}`, `style-src ${allowed}`, `img-src ${allowed} data:`,
    "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'", "sandbox allow-scripts",
  ]) assert.ok(policy.includes(rule), rule);
  assert.ok(!policy.some((rule) => /'self'/.test(rule) && !rule.startsWith("frame-ancestors")), "'self' would allow every daemon route");
  assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(page.headers.get("access-control-allow-origin"), "null");
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("x-dns-prefetch-control"), "off");
  assert.equal((await get(address(plugin, "app.js"))).headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal((await get(address(plugin, "a%20b%23c.txt"))).status, 200);
  assert.equal((await get(address(plugin, "thing.unknown"))).headers.get("content-type"), "application/octet-stream");
});

test("the policy names the address the browser used, behind the development server too", async () => {
  const plugin = await approved();
  const scripts = async (forwarded: string) => (await get(address(plugin), { "x-forwarded-host": forwarded })).headers.get("content-security-policy");
  assert.match((await scripts("localhost:5173"))!, /script-src http:\/\/localhost:5173\//);
  assert.match((await scripts("evil.example"))!, /script-src http:\/\/127\.0\.0\.1:7317\//);
});

test("nothing outside the approved list is sent", async () => {
  const plugin = await approved();
  // In the kept folder, and still not on the list.
  const kept = join(UI_PLUGINS_DIR, plugin.fingerprint, PLUGIN_SECTION);
  chmodSync(kept, 0o700);
  writeFileSync(join(kept, "later.html"), "added");
  for (const file of ["later.html", "missing.html", "", "../plugin.json", "%2e%2e/%2e%2e/%2e%2e/harness.db", "..%2f..%2fplugin.json", "%zz", "stats.html/"]) {
    const reply = await get(address(plugin, file));
    assert.notEqual(reply.status, 200, file);
  }
});

test("a file changed after approval, an old fingerprint and a plugin that is off send nothing", async () => {
  const plugin = await approved();
  const file = join(UI_PLUGINS_DIR, plugin.fingerprint, PLUGIN_SECTION, "stats.html");
  const original = readFileSync(file);
  chmodSync(file, 0o600);
  writeFileSync(file, String(original).replace("Stats", "Stolen"));
  assert.equal((await get(address(plugin))).status, 404);
  writeFileSync(file, original);
  assert.equal((await get(address(plugin))).status, 200);

  await store.setEnabled(plugin.id, false);
  assert.equal((await get(address(plugin))).status, 404);
  await store.setEnabled(plugin.id, true);

  writeFiles(root, { [`${PLUGIN_SECTION}/stats.html`]: "<!doctype html><title>Newer</title>" });
  const newer = await store.add(root);
  assert.ok(newer.ok);
  const waiting = newer.plugin.waiting!.fingerprint;
  assert.equal((await get(address({ id: plugin.id, fingerprint: waiting }))).status, 404, "what waits is not sent");
  assert.equal((await get(address(plugin))).status, 200);
  assert.ok((await store.approve(plugin.id, waiting)).ok);
  assert.equal((await get(address(plugin))).status, 404, "the version before it is not sent");

  flag(false);
  assert.equal((await get(address({ id: plugin.id, fingerprint: waiting }))).status, 404);
});

test("the helper route sends its two files and nothing else, and only while plugins are on", async () => {
  mkdirSync(sdk, { recursive: true });
  for (const file of ["mission-control.js", "mission-control.css", "mission-control.js.map"]) writeFileSync(join(sdk, file), "x");
  const script = await get("/api/plugins/sdk/v1/mission-control.js");
  assert.equal(script.status, 200);
  assert.equal(script.headers.get("access-control-allow-origin"), "null");
  assert.equal((await get("/api/plugins/sdk/v1/mission-control.css")).headers.get("content-type"), "text/css; charset=utf-8");
  for (const file of ["mission-control.js.map", "", "..%2f..%2fharness.db", "%2e%2e/work-1"]) assert.equal((await get(`/api/plugins/sdk/v1/${file}`)).status, 404, file);
  flag(false);
  assert.equal((await get("/api/plugins/sdk/v1/mission-control.js")).status, 404);
});
