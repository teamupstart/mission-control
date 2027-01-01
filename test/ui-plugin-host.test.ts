// The parts of the plugin host that need no browser: when a click counts, when a page is stuck,
// what is sent to it, and which pages there are.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PluginView } from "../src/shared/plugin-api/v1/data.ts";
import { PLUGIN_CLICK_MS, awaitPluginClick, pluginClick, type PluginClickFacts } from "../src/shared/ui-plugin-click.ts";
import { UI_PLUGIN_FILES_CHANGED, type UiPluginView } from "../src/shared/ui-plugins.ts";
import { SentData } from "../src/web/ui-plugins/channel.ts";
import type { PluginCollections } from "../src/web/ui-plugins/data.ts";
import { FrameHealth, PLUGIN_ANSWER_MS, PLUGIN_READY_MS, PLUGIN_TICK_MS, type HealthStep } from "../src/web/ui-plugins/health.ts";
import { hostCall, type PluginOpeners } from "../src/web/ui-plugins/host-calls.ts";
import { pluginPages, pluginPageUrl, pluginsTopbarItem } from "../src/web/ui-plugins/pages.ts";
import { PluginsPage } from "../src/web/ui-plugins/PluginsPage.tsx";

const facts = (over: Partial<PluginClickFacts> = {}): PluginClickFacts =>
  ({ active: true, focused: true, visible: true, dashboardInputAt: null, now: 100_000, ...over });

test("a click counts only in the visible frame with focus, and never when it may have been on the dashboard", () => {
  assert.deepEqual(pluginClick(facts()), { answer: "yes" });
  for (const missing of ["active", "focused", "visible"] as const) assert.deepEqual(pluginClick(facts({ [missing]: false })), { answer: "no" }, missing);
  const { answer, ms } = pluginClick(facts({ dashboardInputAt: 99_000 })) as { answer: string; ms: number };
  assert.equal(answer, "wait");
  assert.ok(ms > PLUGIN_CLICK_MS - 1_000);
  assert.deepEqual(pluginClick(facts({ dashboardInputAt: 90_000 })), { answer: "yes" });
  assert.equal(pluginClick(facts({ dashboardInputAt: 200_000 })).answer, "wait", "a clock set back");
});

test("waiting out a dashboard click tells the two apart", async () => {
  let now = 100_000;
  const sleep = async (ms: number) => { now += ms; };
  const read = (clickedInPluginAt: number, dashboardInputAt: number) => () =>
    facts({ now, dashboardInputAt, active: now - Math.max(clickedInPluginAt, dashboardInputAt) < PLUGIN_CLICK_MS });
  assert.equal(await awaitPluginClick(read(0, 100_000), sleep), false, "only the dashboard was clicked");
  now = 100_000;
  assert.equal(await awaitPluginClick(read(101_500, 100_000), sleep), true, "the plugin was clicked after it");
  now = 100_000;
  assert.equal(await awaitPluginClick(() => facts({ now, dashboardInputAt: now }), sleep), false, "it does not wait for ever");
});

test("a click the dashboard has not heard of yet still counts, and no click never does", async () => {
  for (const late of ["active", "focused"] as const) {
    let looks = 0;
    assert.equal(await awaitPluginClick(() => facts({ [late]: looks++ > 0 }), async () => {}), true, late);
  }
  let looks = 0;
  assert.equal(await awaitPluginClick(() => { looks++; return facts({ active: false }); }, async () => {}), false);
  assert.equal(looks, 2, "it looks again only once");
});

/** Tick for `ms`, starting at `from`. Returns the first step that is not `wait`, and when. */
function tickUntil(health: FrameHealth, from: number, ms: number): { step: HealthStep; after: number } | null {
  for (let now = from + PLUGIN_TICK_MS; now <= from + ms; now += PLUGIN_TICK_MS) {
    const step = health.tick(now);
    if (step !== "wait") return { step, after: now - from };
  }
  return null;
}

test("a page is stopped after 10 seconds without a word, or 15 without an answer, and can come back", () => {
  assert.deepEqual(tickUntil(new FrameHealth(0), 0, 60_000), { step: "stopped", after: PLUGIN_READY_MS });

  const health = new FrameHealth(0);
  health.onReady();
  const pinged = tickUntil(health, 0, 10_000)!;
  assert.equal(pinged.step, "ping");
  assert.equal(health.onPong(health.ping!), false);
  const again = tickUntil(health, pinged.after, 10_000)!;
  assert.equal(again.step, "ping");
  const asked = health.ping!;
  const from = pinged.after + again.after;
  assert.equal(health.suspect, false);
  assert.deepEqual(tickUntil(health, from, 60_000), { step: "stopped", after: PLUGIN_ANSWER_MS });
  assert.equal(health.suspect, true);
  assert.equal(tickUntil(health, from + PLUGIN_ANSWER_MS, 60_000), null, "said once");
  assert.equal(health.onPong(asked + 1), false, "only the ping that was sent counts");
  assert.equal(health.onPong(asked), true, "it was only busy");
  assert.equal(health.suspect, false);
});

test("time the computer slept is not held against a page", () => {
  const health = new FrameHealth(0);
  assert.equal(health.tick(3_600_000), "wait");
  assert.equal(health.tick(3_600_500), "wait");
});

const view: PluginView = { skin: { id: "dark", scheme: "dark", values: {} }, search: "", screen: null, session: null };
const task = (id: string, title = id) => ({
  id, title, instructions: "", status: "backlog" as const, order: null, project: { path: "/a", name: "a" }, agent: { id: "claude", name: "Claude Code" }, labels: [], sessionId: null,
});
const collections = (tasks: ReturnType<typeof task>[]): PluginCollections => ({ sessions: [], tasks, workflowRuns: [], questions: [] });

test("after everything once, only what changed is sent", () => {
  const sent = new SentData();
  const one = task("one");
  sent.all(collections([one, task("two")]), view);
  assert.equal(sent.changes(collections([one, task("two")]), view), null, "the same content in a new object is no change");
  assert.deepEqual(sent.changes(collections([one, task("three")]), view), { tasks: { set: [task("three")], remove: ["two"] } });
  assert.deepEqual(sent.changes(collections([task("one", "new"), task("three")]), { ...view, search: "x" }),
    { tasks: { set: [task("one", "new")], remove: [] }, view: { ...view, search: "x" } });
});

test("a call opens what the dashboard has, and says so when it has nothing with that id", async () => {
  const asked: string[] = [];
  const open: PluginOpeners = {
    session: (id) => { asked.push(`session ${id}`); return id === "s1"; },
    task: () => false,
    question: () => false,
    page: (page) => { asked.push(`page ${page}`); },
    screen: (pluginId, screenId) => { asked.push(`${pluginId} ${screenId}`); return true; },
  };
  const conversations = {
    follow: (id: string) => { asked.push(`follow ${id}`); },
    stop: (id: string) => { asked.push(`stop ${id}`); },
    loadOlder: async (id: string) => { asked.push(`older ${id}`); },
  };
  const caller = { pluginId: "p1", open, clicked: async () => false, hasSession: (id: string) => id === "s1", conversations };
  await hostCall("open-session", { id: "s1" }, caller);
  await hostCall("open-page", { page: "settings" }, caller);
  await hostCall("open-page", { screen: "stats" }, caller);
  assert.deepEqual(asked, ["session s1", "page settings", "p1 stats"]);
  await assert.rejects(hostCall("open-session", { id: "gone" }, caller), /no session with that id/);
  asked.length = 0;
  for (const name of ["follow-conversation", "load-older-turns", "stop-conversation"] as const) await hostCall(name, { session: "s1" }, caller);
  await assert.rejects(hostCall("follow-conversation", { session: "gone" }, caller), /no session with that id/);
  assert.deepEqual(asked, ["follow s1", "older s1", "stop s1"]);
  await assert.rejects(hostCall("open-task", { id: "gone" }, caller), /no task with that id/);
  await assert.rejects(hostCall("open-link", { url: "https://example.com" }, caller), /only after a click/);
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "x-apple.systempreferences:"]) {
    await assert.rejects(hostCall("open-link", { url }, { ...caller, clicked: async () => true }), /Only http and https/);
  }
});

const version = (screens: { id: string; kind: "page" | "board"; title: string }[]) => ({
  fingerprint: "f".repeat(64), adds: [], notes: [], addedAt: 1, approvedAt: 1,
  manifest: { name: "acme", displayName: "Acme", version: "1.0.0", description: null, api: 1, access: "isolated", background: null,
    screens: screens.map((screen) => ({ ...screen, entry: `x/${screen.id} #1.html` })) },
});
const plugin = (over: Partial<UiPluginView> = {}): UiPluginView => ({
  id: "a".repeat(16), name: "Acme", enabled: true, problem: null, source: { kind: "folder", path: "/acme" }, waiting: null, previous: null,
  current: version([{ id: "stats", kind: "page", title: "Stats" }, { id: "board", kind: "board", title: "Board" }]), ...over,
} as UiPluginView);

test("only a plugin that may run adds pages, and the title bar names one page or says Plugins", () => {
  assert.deepEqual(pluginPages([plugin()]).map(({ screen }) => screen.id), ["stats"]);
  assert.equal(pluginPageUrl(pluginPages([plugin()])[0]!), `/api/plugins/${"a".repeat(16)}/files/${"f".repeat(64)}/x/stats%20%231.html`);
  for (const none of [plugin({ enabled: false }), plugin({ problem: UI_PLUGIN_FILES_CHANGED }), plugin({ waiting: plugin().current, current: null })]) {
    assert.deepEqual(pluginPages([none]), []);
  }
  assert.equal(pluginsTopbarItem([]), null);
  const [one] = pluginPages([plugin()]);
  assert.deepEqual(pluginsTopbarItem([one!])?.route, { page: "plugins", pluginId: "a".repeat(16), screen: "stats" });
  assert.equal(pluginsTopbarItem([one!])?.label, "Stats");
  assert.deepEqual(pluginsTopbarItem([one!, one!])?.label, "Plugins");
  assert.deepEqual(pluginsTopbarItem([one!, one!])?.route, { page: "plugins" });
});

test("a page that cannot be shown says why, and a list is offered without one", () => {
  const words = (plugins: UiPluginView[], route: { pluginId?: string; screen?: string } = { pluginId: "a".repeat(16), screen: "stats" }, loaded = true) =>
    renderToStaticMarkup(createElement(PluginsPage, {
      route: { page: "plugins", ...route }, plugins, pages: pluginPages(plugins), loaded, host: {} as never, covered: false, navigate: () => {},
    })).replace(/<[^>]+>/g, " ");
  assert.match(words([]), /no longer in Mission Control/);
  assert.match(words([], undefined, false), /Checking this plugin/);
  assert.match(words([plugin({ enabled: false })]), /turned off/);
  assert.match(words([plugin({ problem: UI_PLUGIN_FILES_CHANGED })]), /not the ones you approved/);
  assert.match(words([plugin({ current: null })]), /not approved this plugin yet/);
  assert.match(words([plugin()], { pluginId: "a".repeat(16), screen: "gone" }), /no page with this name/);
  assert.match(words([plugin()], {}), /Stats\s+Acme/);
  assert.match(words([], {}), /None of your plugins adds a page/);
});
