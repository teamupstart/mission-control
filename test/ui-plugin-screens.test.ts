// Which plugin screens stand in for the built-in board and conversation window: the saved choice,
// what it means now, and what the dashboard says when a chosen screen cannot be drawn.
import assert from "node:assert/strict";
import { chmodSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PLUGIN_SECTION } from "../src/shared/plugin-api/v1/manifest.ts";
import type { UiPluginScreens, UiPluginView } from "../src/shared/ui-plugins.ts";
import { pluginManifestText, writePluginFolder } from "./helpers/ui-plugin-folder.ts";
import { withOverlayHost } from "./helpers/overlay-host.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("ui-plugin-screens-");
process.env.MISSION_HOME = home;
const db = await import("../src/server/db.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { PLUGINS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { NO_UI_PLUGIN_SCREENS, UI_PLUGIN_FILES_CHANGED, UI_PLUGIN_UNCHECKED } = await import("../src/shared/ui-plugins.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { uiPluginStore } = await import("../src/server/ui-plugins/store.ts");
const { UI_PLUGINS_DIR } = await import("../src/server/config.ts");
const { setUiConfig, getUiConfig } = await import("../src/server/ui-config.ts");
const { captureSettingsConfig, stageSettingsConfigRestore, restoreSettingsConfigInTransaction } = await import("../src/server/settings-backups/config-registry.ts");
const { baseSessionSettings } = await import("../src/server/session-settings.ts");
const { dispatchSetting } = await import("../src/server/settings-dispatcher.ts");
const { chosenScreen, fallbackNotices } = await import("../src/web/ui-plugins/chosen-screens.ts");
const { PluginFallbackNotices, fallbackText } = await import("../src/web/ui-plugins/PluginScreens.tsx");
const { LayoutPanel } = await import("../src/web/components/LayoutPanel.tsx");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const registry = new Registry();
const app = buildApp({ registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry) });
const HOST = "127.0.0.1:7317";
const dashboard = { host: HOST, origin: `http://${HOST}`, "sec-fetch-site": "same-origin", "content-type": "application/json" };
const put = async (body: unknown, headers: Record<string, string> = dashboard) => {
  const response = await app.request("/api/plugins/screens", { method: "PUT", headers, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as { screens?: UiPluginScreens; error?: string } };
};
const flag = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: PLUGINS_FLAG_ID, enabled });

const THREE = pluginManifestText({ extensions: { [PLUGIN_SECTION]: { api: 1, access: "isolated", screens: [
  { id: "board", kind: "board", title: "Acme Board", entry: "board.html" },
  { id: "talk", kind: "session-view", title: "Acme Talk", entry: "stats.html" },
  { id: "stats", kind: "page", title: "Stats", entry: "stats.html" },
] } } });
let n = 0;
let plugin: UiPluginView;
beforeEach(async () => {
  db.openDb().exec("DELETE FROM ui_plugins; DELETE FROM app_config");
  flag(true);
  const added = await uiPluginStore().add(writePluginFolder(join(home, `work-${++n}`, "acme"), { "plugin.json": THREE }));
  assert.ok(added.ok, JSON.stringify(added));
  const approved = await uiPluginStore().approve(added.plugin.id, added.plugin.waiting!.fingerprint);
  assert.ok(approved.ok, JSON.stringify(approved));
  plugin = approved.plugin;
});
const screens = () => uiPluginStore().screens();
const listed = () => uiPluginStore().list();

test("the two places are chosen apart, and a place that is not named stays as it is", async () => {
  assert.deepEqual(screens(), NO_UI_PLUGIN_SCREENS);
  const board = { pluginId: plugin.id, screen: "board" };
  const sessionView = { pluginId: plugin.id, screen: "talk" };
  assert.deepEqual((await put({ board })).body.screens, { board, sessionView: null });
  assert.deepEqual((await put({ sessionView })).body.screens, { board, sessionView });
  assert.deepEqual((await put({ board: null })).body.screens, { board: null, sessionView });
  assert.deepEqual(registry.snapshot().uiPluginScreens, { board: null, sessionView });
});

test("a screen that is not there, or is another kind, cannot be chosen", async () => {
  for (const [body, status] of [
    [{ board: { pluginId: "0".repeat(16), screen: "board" } }, 404],
    [{ board: { pluginId: plugin.id, screen: "nothing" } }, 409],
    [{ board: { pluginId: plugin.id, screen: "stats" } }, 409],
    [{ board: { pluginId: plugin.id, screen: "board" }, sessionView: { pluginId: plugin.id, screen: "board" } }, 409],
    [{}, 400],
    [{ layout: "console" }, 400],
    [{ board: { pluginId: "../x", screen: "board" } }, 400],
  ] as const) assert.equal((await put(body)).status, status, JSON.stringify(body));
  assert.deepEqual(screens(), NO_UI_PLUGIN_SCREENS, "and a refused change changes nothing");
});

test("only the dashboard chooses, and only while plugins are on", async () => {
  const body = { board: { pluginId: plugin.id, screen: "board" } };
  for (const headers of [{ ...dashboard, "x-harness-token": ensureToken() }, { host: HOST, "content-type": "application/json" }]) {
    assert.equal((await put(body, headers)).status, 403);
  }
  flag(false);
  assert.equal((await put(body)).status, 404);
  assert.equal(registry.snapshot().uiPluginScreens, undefined);
  flag(true);
  assert.deepEqual(screens(), NO_UI_PLUGIN_SCREENS);
});

test("a session's settings tool can neither read nor change the choice, whatever it calls it", async () => {
  await put({ board: { pluginId: plugin.id, screen: "board" } });
  const chosen = screens();
  const value = { board: null, sessionView: null };
  for (const [key, error] of [["plugins.screens", "protected"], ["plugins", "unknown_key"], ["plugin-screens", "unknown_key"]] as const) {
    for (const request of [{ operation: "get", key }, { operation: "set", key, value }] as const) {
      const result = dispatchSetting(request as never, baseSessionSettings, () => null);
      assert.ok(!result.ok && result.error === error, `${request.operation} ${key}: ${JSON.stringify(result)}`);
    }
  }
  assert.deepEqual(baseSessionSettings.filter(({ key, access }) => key.startsWith("plugins") && access !== "protected"), []);
  assert.deepEqual(screens(), chosen);
});

test("turning a plugin off keeps the choice, and removing it clears only what was its own", async () => {
  await put({ board: { pluginId: plugin.id, screen: "board" }, sessionView: { pluginId: plugin.id, screen: "talk" } });
  const chosen = screens();
  await uiPluginStore().setEnabled(plugin.id, false);
  assert.deepEqual(screens(), chosen);
  await uiPluginStore().setEnabled(plugin.id, true);
  assert.equal(chosenScreen("board", screens(), listed(), null, null).page?.screen.id, "board");
  await uiPluginStore().remove(plugin.id);
  assert.deepEqual(screens(), NO_UI_PLUGIN_SCREENS);
});

test("a backup does not carry the choice, and restoring one leaves it alone", async () => {
  await put({ board: { pluginId: plugin.id, screen: "board" } });
  const captured = captureSettingsConfig();
  assert.ok(!JSON.stringify(captured).includes(plugin.id));
  await put({ sessionView: { pluginId: plugin.id, screen: "talk" } });
  const before = screens();
  restoreSettingsConfigInTransaction(db.openDb(), stageSettingsConfigRestore(new Map(captured.map((entry) => [entry.domain, entry.payload]))));
  assert.deepEqual(screens(), before);
});

test("the layout is only ever Board or Console, and Console set elsewhere leaves the plugin board waiting", async () => {
  await put({ board: { pluginId: plugin.id, screen: "board" } });
  assert.throws(() => setUiConfig({ layout: `${plugin.id}/board` } as never));
  setUiConfig({ layout: "console" });
  assert.equal(getUiConfig().layout, "console");
  assert.equal(screens().board?.screen, "board");
});

test("a choice that cannot be read is no choice", () => {
  db.setAppConfig(APP_CONFIG_ENTRIES.plugins, { board: "acme", sessionView: { pluginId: plugin.id, screen: "talk" } } as never);
  assert.deepEqual(screens(), { board: null, sessionView: { pluginId: plugin.id, screen: "talk" } });
  db.setAppConfig(APP_CONFIG_ENTRIES.plugins, "nonsense" as never);
  assert.deepEqual(screens(), NO_UI_PLUGIN_SCREENS);
});

test("a chosen screen is drawn while it can be, and otherwise the built-in one with the reason", async () => {
  const chosen: UiPluginScreens = { board: { pluginId: plugin.id, screen: "board" }, sessionView: null };
  const last = { id: plugin.id, name: plugin.name };
  const now = (plugins: UiPluginView[], over = chosen, had: typeof last | null = last, stopped: string | null = null) =>
    chosenScreen("board", over, plugins, had, stopped);

  const { page } = now(listed(), chosen, null);
  assert.equal(page?.screen.title, "Acme Board");
  assert.equal(now(listed(), chosen, last, `/api/plugins/${plugin.id}/files/${plugin.current!.fingerprint}/board.html`).fallback?.reason, undefined, "another address is another page");
  const { pluginPageUrl } = await import("../src/web/ui-plugins/pages.ts");
  assert.equal(now(listed(), chosen, last, pluginPageUrl(page!)).fallback?.reason, "stopped");

  assert.equal(now([{ ...plugin, enabled: false }]).fallback?.reason, "off");
  assert.deepEqual(now([{ ...plugin, enabled: false }], chosen, null), { page: null, fallback: null }, "off all along is not news");
  assert.deepEqual(now([{ ...plugin, problem: UI_PLUGIN_UNCHECKED }]), { page: null, fallback: null });
  assert.equal(now([], NO_UI_PLUGIN_SCREENS).fallback?.reason, "removed");
  assert.deepEqual(now(listed(), NO_UI_PLUGIN_SCREENS), { page: null, fallback: null }, "the operator chose the built-in one");
  assert.deepEqual(now([], chosen, null), { page: null, fallback: null }, "a choice with no plugin is the built-in one");
  assert.match(now(listed(), { ...chosen, board: { pluginId: plugin.id, screen: "gone" } }).fallback!.detail, /does not have this screen/);

  const copy = join(UI_PLUGINS_DIR, plugin.current!.fingerprint, PLUGIN_SECTION, "board.html");
  assert.ok(readdirSync(UI_PLUGINS_DIR).includes(plugin.current!.fingerprint));
  chmodSync(copy, 0o600);
  writeFileSync(copy, `${readFileSync(copy, "utf8")}<!-- edited -->`);
  await uiPluginStore().refresh();
  assert.equal(now(listed()).fallback?.detail, UI_PLUGIN_FILES_CHANGED);
});

test("one plugin missing from both places is said once, in words that fit the reason", () => {
  const off = { page: null, fallback: { reason: "off" as const, pluginId: plugin.id, pluginName: "Acme Board", detail: "" } };
  const builtIn = { page: null, fallback: null };
  const [both, ...more] = fallbackNotices({ board: off, sessionView: off });
  assert.equal(more.length, 0);
  assert.equal(fallbackText(both!, true), "Acme Board is turned off. Showing the built-in board and conversation window.");
  assert.deepEqual(fallbackNotices({ board: off, sessionView: builtIn }, ["sessionView"]), [], "Console does not draw the board");
  const stopped = { ...both!, reason: "stopped" as const, slots: ["board" as const] };
  assert.equal(fallbackText(stopped, true), "Acme Board stopped responding. Showing the built-in board.");
  assert.match(fallbackText(stopped, false), /close this tab and open Mission Control in a new one/);

  Object.assign(globalThis, { window: {} });
  const html = (notice: typeof stopped | (Omit<typeof both, "reason"> & { reason: string })) => renderToStaticMarkup(withOverlayHost(
    createElement(PluginFallbackNotices, { notices: [notice as never], onRetry: () => {}, onDismiss: () => {} })));
  assert.match(html(stopped), /Turn off<\/button>/);
  assert.match(html(both as never), /Turn on<\/button>/);
  assert.match(html({ ...both!, reason: "problem" }), /href="#\/settings\/plugins"/);
  assert.equal((html({ ...both!, reason: "removed" }).match(/<button/g) ?? []).length, 1, "only Dismiss");
  delete (globalThis as { window?: unknown }).window;
});

test("the pickers list only what an enabled plugin offers, and mark what is in use", () => {
  const html = (layout: "board" | "console", plugins: UiPluginView[], over: UiPluginScreens = NO_UI_PLUGIN_SCREENS) =>
    renderToStaticMarkup(withOverlayHost(createElement(LayoutPanel, { layout, onLayoutChange: () => {}, uiPlugins: plugins, uiPluginScreens: over })));
  const checked = (markup: string) => [...markup.matchAll(/<input[^>]*type="radio"[^>]*>/g)]
    .filter(([input]) => input.includes("checked")).map(([input]) => /aria-label="([^"]*)"/.exec(input)![1]);
  const chosen: UiPluginScreens = { board: { pluginId: plugin.id, screen: "board" }, sessionView: { pluginId: plugin.id, screen: "talk" } };

  assert.ok(!html("board", []).includes("Conversation window"));
  // A saved screen that cannot be shown is not offered, but there is a way to let go of it.
  const clear = (markup: string) => [...markup.matchAll(/<button[^>]*>(Use the built-in [^<]*)</g)].map(([, label]) => label);
  for (const unable of [{ ...plugin, enabled: false }, { ...plugin, problem: UI_PLUGIN_FILES_CHANGED }]) {
    const markup = html("board", [unable], chosen);
    assert.deepEqual(checked(markup), ["Board", "Built-in"]);
    assert.deepEqual(clear(markup), ["Use the built-in board", "Use the built-in conversation window"]);
  }
  assert.deepEqual(clear(html("board", [{ ...plugin, enabled: false }], { ...chosen, sessionView: null })), ["Use the built-in board"]);
  for (const layout of ["board", "console"] as const) assert.deepEqual(clear(html(layout, listed(), chosen)), []);
  assert.deepEqual(checked(html("board", listed())), ["Board", "Built-in"]);
  assert.deepEqual(checked(html("board", listed(), chosen)), ["Acme Board", "Acme Talk"]);
  assert.deepEqual(checked(html("console", listed(), chosen)), ["Console", "Acme Talk"], "the plugin board waits");
});
