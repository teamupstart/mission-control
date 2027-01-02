// The plugin routes over the daemon's real app, with the desktop app's real click store on the
// other end of the private channel. The clicks themselves are covered by the preload test.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import type { UiPluginView } from "../src/shared/ui-plugins.ts";
import type { ServerEvent } from "../src/shared/types.ts";
import { pluginManifestText, writeFiles, writePluginFolder } from "./helpers/ui-plugin-folder.ts";
import { desktopAuthorizationChannel } from "./helpers/desktop-authorization-channel.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("ui-plugin-routes-");
process.env.MISSION_HOME = home;
const db = await import("../src/server/db.ts");
const { PLUGINS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { UI_PLUGIN_STANDALONE_APPROVAL, UI_PLUGIN_UNCHECKED } = await import("../src/shared/ui-plugins.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { armSessionControlAuthorization, armUiPluginApproval } = await import("../src/main/session-control-authorization.ts");
const { uiPluginApproval } = await import("../src/server/session-control-authorization.ts");
const { SCOUT_SUBMISSION_CREDENTIAL_HEADER } = await import("../src/shared/harness-runtime.mjs");
const { ensureToken } = await import("../src/server/auth.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { uiPluginStore } = await import("../src/server/ui-plugins/store.ts");
const { wireUiPluginEvents } = await import("../src/server/ui-plugins/events.ts");
const { UI_PLUGINS_DIR } = await import("../src/server/config.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const registry = new Registry();
const deps = { registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry) };
const { port } = desktopAuthorizationChannel();
const app = buildApp({ ...deps, authorizeUiPluginApproval: uiPluginApproval(port as never) });

const HOST = "127.0.0.1:7317";
/** Carries this machine's token, as `mctl` and every agent does. The fixture home makes its own. */
const MACHINE_HEADER = "x-harness-token";
const dashboard = { host: HOST, origin: `http://${HOST}`, "sec-fetch-site": "same-origin", "content-type": "application/json" };
type Reply = { status: number; body: Record<string, any> };
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = dashboard, to = app): Promise<Reply> {
  const response = await to.request(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as Record<string, any> };
}
const flag = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: PLUGINS_FLAG_ID, enabled });

let n = 0;
let root = "";
beforeEach(() => {
  db.openDb().exec("DELETE FROM ui_plugins");
  root = writePluginFolder(join(home, `work-${++n}`, "acme-board"));
  flag(true);
});

async function addPlugin(): Promise<UiPluginView> {
  const { status, body } = await call("POST", "/api/plugins", { path: root });
  assert.equal(status, 200, JSON.stringify(body));
  return body.plugin as UiPluginView;
}
/** What the Approve button does: arm the click in the desktop app, then send the request it named. */
function approveWithClick(plugin: UiPluginView, armedAt = Date.now()) {
  const requestId = randomUUID();
  const fingerprint = plugin.waiting!.fingerprint;
  assert.equal(armUiPluginApproval({ requestId, pluginId: plugin.id, fingerprint }, armedAt), true);
  return call("POST", `/api/plugins/${plugin.id}/approve`, { requestId, fingerprint });
}

test("the dashboard can add, approve with a click, turn off, turn on and remove a plugin", async () => {
  const plugin = await addPlugin();
  assert.equal(plugin.current, null);
  const listed = await call("GET", "/api/plugins");
  assert.equal(listed.body.approval, "app");
  assert.deepEqual(listed.body.plugins, [plugin]);

  const approved = await approveWithClick(plugin);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.plugin.current.fingerprint, plugin.waiting!.fingerprint);
  assert.equal((await uiPluginStore().runnable(plugin.id)).ok, true);

  assert.equal((await call("PUT", `/api/plugins/${plugin.id}/enabled`, { enabled: false })).body.plugin.enabled, false);
  assert.equal((await uiPluginStore().runnable(plugin.id)).ok, false);
  assert.equal((await call("PUT", `/api/plugins/${plugin.id}/enabled`, { enabled: true })).body.plugin.enabled, true);
  assert.deepEqual((await call("DELETE", `/api/plugins/${plugin.id}`)).body, { ok: true });
  assert.deepEqual((await call("GET", "/api/plugins")).body.plugins, []);
});

/** Every change, aimed at a real plugin, so only the caller can be the reason for a refusal. */
const changes = (plugin: UiPluginView): Array<[string, string, unknown]> => [
  ["POST", "/api/plugins", { path: root }],
  ["POST", `/api/plugins/${plugin.id}/approve`, { requestId: randomUUID(), fingerprint: plugin.waiting!.fingerprint }],
  ["POST", `/api/plugins/${plugin.id}/load`, { requestId: randomUUID(), fingerprint: plugin.waiting!.fingerprint }],
  ["POST", `/api/plugins/${plugin.id}/check`, {}],
  ["POST", `/api/plugins/${plugin.id}/back`, {}],
  ["PUT", `/api/plugins/${plugin.id}/enabled`, { enabled: false }],
  ["DELETE", `/api/plugins/${plugin.id}`, undefined],
  ["PUT", "/api/plugins/screens", { board: null }],
];

test("every change is refused for an agent and for a request that is not the dashboard's", async () => {
  const plugin = await addPlugin();
  const before = uiPluginStore().list();
  const callers: Record<string, Record<string, string>> = {
    "an agent with the machine token": { ...dashboard, [MACHINE_HEADER]: ensureToken() },
    "an agent that names itself": { ...dashboard, "x-mission-operation-actor": "agent" },
    "a session's credential": { ...dashboard, [SCOUT_SUBMISSION_CREDENTIAL_HEADER]: "any" },
    "a script with no browser headers": { host: HOST, "content-type": "application/json" },
    "a page on another site": { ...dashboard, origin: "https://example.com", "sec-fetch-site": "cross-site" },
    "another page on this machine": { ...dashboard, origin: "http://127.0.0.1:9999", "sec-fetch-site": "same-site" },
  };
  for (const [who, headers] of Object.entries(callers)) {
    for (const [method, path, body] of changes(plugin)) {
      // Even with a real click waiting to be spent, the caller is refused first.
      const input = body as { requestId?: string; fingerprint?: string } | undefined;
      if (input?.requestId) armUiPluginApproval({ requestId: input.requestId, pluginId: plugin.id, fingerprint: input.fingerprint });
      const { status, body: reply } = await call(method, path, body, headers);
      assert.equal(status, 403, `${who}: ${method} ${path}`);
      assert.equal(reply.error, "Only the Mission Control dashboard can change plugins.");
    }
  }
  assert.deepEqual(uiPluginStore().list(), before);
});

test("an agent can add a plugin, and what it adds still waits for a click", async () => {
  const agent = { host: HOST, "content-type": "application/json", [MACHINE_HEADER]: ensureToken() };
  const added = await call("POST", "/mcp/plugins", { path: root }, agent);
  assert.equal(added.status, 200);
  assert.equal(added.body.waiting, true);
  assert.equal(added.body.plugin.current, null);
  assert.equal((await uiPluginStore().runnable(added.body.plugin.id)).ok, false);
  // A token is needed, and the dashboard's headers are not one.
  assert.equal((await call("POST", "/mcp/plugins", { path: root })).status, 401);
  // There is no way in through this door to approve, turn on or remove.
  for (const [method, path] of [["POST", "/approve"], ["PUT", "/enabled"], ["DELETE", ""]] as const) {
    const response = await app.request(`/mcp/plugins/${added.body.plugin.id}${path}`, { method, headers: agent, ...(method === "DELETE" ? {} : { body: "{}" }) });
    assert.equal(response.status, 404, `${method} ${path}`);
  }
});

test("with the flag off every route answers 404 and nothing is read, changed or deleted", async () => {
  const plugin = await addPlugin();
  assert.equal((await approveWithClick(plugin)).status, 200);
  const copies = readdirSync(UI_PLUGINS_DIR);
  flag(false);
  const agent = { host: HOST, "content-type": "application/json", [MACHINE_HEADER]: ensureToken() };
  for (const [method, path, body, headers] of [
    ["GET", "/api/plugins", undefined, dashboard],
    ...changes(plugin).map(([m, p, b]) => [m, p, b, dashboard] as const),
    ["POST", "/mcp/plugins", { path: root }, agent],
  ] as const) {
    const reply = await call(method, path, body, headers);
    assert.equal(reply.status, 404, `${method} ${path}`);
    assert.equal(reply.body.feature, PLUGINS_FLAG_ID);
  }
  assert.equal("uiPlugins" in registry.snapshot(), false);
  assert.deepEqual(readdirSync(UI_PLUGINS_DIR), copies);
  flag(true);
  assert.equal((await uiPluginStore().runnable(plugin.id)).ok, true, "turning it back on needs no new approval");
});

test("approval needs a real click, once, within 15 seconds, for this plugin and these files", async () => {
  const plugin = await addPlugin();
  const fingerprint = plugin.waiting!.fingerprint;
  const url = `/api/plugins/${plugin.id}/approve`;
  const refusedClick = async (label: string, requestId: string) => {
    const { status, body } = await call("POST", url, { requestId, fingerprint });
    assert.equal(status, 403, label);
    assert.match(body.error, /could not confirm your click/);
    assert.equal(uiPluginStore().get(plugin.id)?.current, null, label);
  };

  await refusedClick("no click", randomUUID());

  const expired = randomUUID();
  armUiPluginApproval({ requestId: expired, pluginId: plugin.id, fingerprint }, Date.now() - 15_001);
  await refusedClick("a click from more than 15 seconds ago", expired);

  for (const [label, armed] of Object.entries({
    "a click for another plugin": { pluginId: "0".repeat(16), fingerprint },
    "a click for other files": { pluginId: plugin.id, fingerprint: "0".repeat(64) },
  })) {
    const requestId = randomUUID();
    assert.equal(armUiPluginApproval({ requestId, ...armed }), true);
    await refusedClick(label, requestId);
    await refusedClick(`${label}, tried again`, requestId);
  }
  const other = randomUUID();
  armSessionControlAuthorization({ requestId: other, sessionId: plugin.id, enabled: true });
  await refusedClick("a click for another kind of action", other);

  // A used click: the first approval spends it, and a new version needs a new one.
  const used = randomUUID();
  armUiPluginApproval({ requestId: used, pluginId: plugin.id, fingerprint });
  assert.equal((await call("POST", url, { requestId: used, fingerprint })).status, 200);
  writeFiles(root, { "plugin.json": pluginManifestText({ version: "1.1.0" }) });
  const next = (await addPlugin()).waiting!.fingerprint;
  const again = await call("POST", url, { requestId: used, fingerprint: next });
  assert.equal(again.status, 403);
  assert.equal(uiPluginStore().get(plugin.id)?.current?.fingerprint, fingerprint);
});

test("an approval for a version that is no longer waiting is refused and does not spend the click", async () => {
  const plugin = await addPlugin();
  const requestId = randomUUID();
  const old = plugin.waiting!.fingerprint;
  assert.equal(armUiPluginApproval({ requestId, pluginId: plugin.id, fingerprint: old }), true);
  // While the window was open, an agent added a changed copy of the same folder.
  writeFiles(root, { "plugin.json": pluginManifestText({ displayName: "Not Acme" }) });
  await addPlugin();
  const refused = await call("POST", `/api/plugins/${plugin.id}/approve`, { requestId, fingerprint: old });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /changed since you opened this window/);
  assert.equal(uiPluginStore().get(plugin.id)?.current, null);
  // Put the first files back: the same click still names exactly those.
  writeFiles(root, { "plugin.json": pluginManifestText() });
  await addPlugin();
  assert.equal((await call("POST", `/api/plugins/${plugin.id}/approve`, { requestId, fingerprint: old })).status, 200);
});

test("a daemon nothing started for the desktop app says it cannot confirm a click", async () => {
  const service = buildApp(deps);
  const plugin = await addPlugin();
  assert.equal((await call("GET", "/api/plugins", undefined, dashboard, service)).body.approval, "none");
  const { status, body } = await call("POST", `/api/plugins/${plugin.id}/approve`,
    { requestId: randomUUID(), fingerprint: plugin.waiting!.fingerprint }, dashboard, service);
  assert.equal(status, 409);
  assert.equal(body.error, UI_PLUGIN_STANDALONE_APPROVAL);
  assert.equal(uiPluginStore().get(plugin.id)?.current, null);
});

test("a plugin that cannot be installed comes back with every reason", async () => {
  writeFiles(root, { "plugin.json": pluginManifestText().replace('"api": 1', '"api": 9').replace('"isolated"', '"full"') });
  const { status, body } = await call("POST", "/api/plugins", { path: root });
  assert.equal(status, 400);
  assert.equal(body.problems.length, 2);
  assert.equal((await call("POST", "/api/plugins", { path: "" })).status, 400);
  assert.equal((await call("POST", "/api/plugins", { path: root, approve: true })).status, 400, "no field approves on the way in");
  assert.equal((await call("PUT", "/api/plugins/nope/enabled", { enabled: true })).status, 404);
  assert.equal((await call("POST", "/api/plugins", { path: "~/no-such-plugin-folder" })).body.error, `There is no folder at ${join(homedir(), "no-such-plugin-folder")}.`);
});

test("windows get the list in the snapshot and on every change, and an empty list when the flag goes off", async () => {
  const frames: UiPluginView[][] = [];
  const stopListening = registry.subscribe((event: ServerEvent) => { if (event.type === "ui_plugins") frames.push(event.plugins); });
  const stop = wireUiPluginEvents((plugins, screens) => registry.emitUiPlugins(plugins, screens));
  try {
    assert.equal(frames.length, 0, "an empty list is what every window already holds");
    const plugin = await addPlugin();
    assert.deepEqual(frames.at(-1), [plugin]);
    assert.deepEqual(registry.snapshot().uiPlugins, [plugin]);
    const sent = frames.length;
    await addPlugin();
    // Adding the same files again only moves its time.
    assert.ok(frames.length <= sent + 1);
    await approveWithClick(plugin);
    assert.equal(frames.at(-1)?.[0]?.waiting, null);
    flag(false);
    assert.deepEqual(frames.at(-1), []);
    const quiet = frames.length;
    await uiPluginStore().setEnabled(plugin.id, false);
    assert.equal(frames.length, quiet, "nothing is sent while the flag is off");
    flag(true);
    assert.equal(frames.at(-1)?.[0]?.enabled, false);
    // The files may have changed while the flag was off, so nothing says they are fine until read.
    assert.equal(frames.at(-1)?.[0]?.problem, UI_PLUGIN_UNCHECKED);
    assert.equal(registry.snapshot().uiPlugins?.[0]?.problem, UI_PLUGIN_UNCHECKED);
    await uiPluginStore().refresh();
    assert.equal(frames.at(-1)?.[0]?.problem, null);
  } finally {
    stop();
    stopListening();
  }
});
