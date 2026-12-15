import assert from "node:assert/strict";
import test from "node:test";

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { STATUS_BAR_PX } from "../src/server/herdr-panels/layout-patch.ts";
import { panelMods } from "../src/server/herdr-panels/mods.ts";
import { PANEL_MODS, SHARED } from "../src/server/herdr-panels/names.ts";
import { STATUS_FILES, STATUS_LOGO, STATUS_LOGO_PATH } from "../src/server/herdr-panels/source-status.ts";
import { BRAND } from "../src/modv2/hooks/banner.ts";
import {
  DAEMON_URL, TOKEN_FILE, daemonJson, daemonRoutes, failed, inboxItem, inboxOf, json, loadPanel, need, pendingQuestion, settle,
  type DaemonRequest, type Panel,
} from "./helpers/herdr-panels-harness.ts";

const status = panelMods().find((m) => m.name === PANEL_MODS.status)!;
const GLOBAL = { running: 1, waiting: 0, blocked: 0, queued: 0, ready: 0, slots: { used: 1, ceiling: 20 } };

/** An inbox with one question per task id, each needing the operator. */
const asking = (...taskIds: string[]) =>
  json(inboxOf(taskIds.map((taskId) => inboxItem({ taskId, state: "waiting", pending: pendingQuestion({ reviewId: "rv-" + taskId }) })), taskIds));

/** Let the poller's wait end, so it reads again. */
async function nextBeat(p: Panel) {
  p.afters.shift()!.fn(p.cx);
  await settle();
}

test("the port comes from the daemon file", () => {
  const { helpers } = loadPanel(status);
  assert.equal(helpers.portOf("http://127.0.0.1:7317"), "7317");
  assert.equal(helpers.portOf("http://localhost:7417/dashboard"), "7417");
  assert.equal(helpers.portOf("http://example.com/"), "");
  assert.equal(helpers.portOf(""), "");
  assert.deepEqual(helpers.barModel({ url: DAEMON_URL, tokenFile: TOKEN_FILE }), { title: "Mission Control", port: ":7317" });
  assert.deepEqual(helpers.barModel(null), { title: "Mission Control", port: "" });
});

test("the daemon file names a loopback daemon and an absolute token path, or no daemon", () => {
  const { helpers } = loadPanel(status);
  assert.deepEqual(helpers.parseDaemon(daemonJson()), { url: DAEMON_URL, tokenFile: TOKEN_FILE });
  assert.equal(helpers.parseDaemon(daemonJson({ url: "http://example.com:7317" })), null, "only loopback is contacted");
  assert.equal(helpers.parseDaemon(daemonJson({ tokenFile: "token" })), null);
  assert.equal(helpers.parseDaemon("{"), null);
});

test("health words map to green, amber, red and gray", () => {
  const { helpers } = loadPanel(status);
  const tones = (health: unknown, treeOk = true) => helpers.healthDots(health, treeOk).map((d: { tone: string }) => d.tone);
  assert.deepEqual(tones({ daemonState: "up", foreman: "running" }), ["ok", "ok"]);
  assert.deepEqual(tones({ daemonState: "down", foreman: "stopped" }), ["bad", "bad"]);
  assert.deepEqual(tones({ daemonState: "up", foreman: "off" }), ["ok", "off"]);
  assert.deepEqual(tones({ daemonState: "up", foreman: "unknown" }), ["ok", "off"]);
  assert.deepEqual(tones({ daemonState: "up", foreman: "running" }, false), ["warn", "ok"], "a daemon whose sessions cannot be read is degraded");
  assert.deepEqual(tones({ daemonState: "trouble", foreman: "unknown" }, false), ["warn", "off"]);
  assert.deepEqual(tones(null, false), ["off", "off"]);
  assert.deepEqual(helpers.healthDots({ daemonState: "up", foreman: "stopped" }, true).map((d: { word: string }) => d.word), ["up", "stopped"]);
  const t = { done: "G", blocked: "R", unknown: "Y" };
  assert.deepEqual(["ok", "bad", "off"].map((tone) => helpers.toneColor(t, tone)), ["G", "R", "Y"]);
});

test("Foreman's word comes from the inbox: off, running, stopped, else unknown", () => {
  const { helpers } = loadPanel(status);
  assert.equal(helpers.foremanState({ foreman: { enabled: false, running: false } }), "off");
  assert.equal(helpers.foremanState({ foreman: { enabled: true, running: true } }), "running");
  assert.equal(helpers.foremanState({ global: { foreman: { enabled: true, running: false } } }), "stopped");
  assert.equal(helpers.foremanState(GLOBAL), "unknown");
  assert.equal(helpers.foremanState(null), "unknown");
});

test("a toast fires once per new revision and never for the first load", () => {
  const { helpers } = loadPanel(status);
  const first = helpers.newAlerts(null, [need()]);
  assert.deepEqual(first.alerts, [], "opening the window must not replay old requests");
  assert.deepEqual(first.keys, ["t1:r1"]);
  assert.deepEqual(helpers.newAlerts(first.keys, [need()]).alerts, [], "the same revision is not new");
  const next = helpers.newAlerts(first.keys, [need(), need({ revision: "r2" }), need({ taskId: "t2" })]);
  assert.deepEqual(next.alerts.map((n: { taskId: string; revision: string }) => `${n.taskId}:${n.revision}`), ["t1:r2", "t2:r1"]);
  assert.deepEqual(helpers.newAlerts(first.keys, [need({ revision: "r2", alert: false })]).alerts, [], "a row the person is looking at already is not toasted");
});

test("retries back off, doubling from a few seconds up to a minute", () => {
  const { helpers } = loadPanel(status);
  assert.deepEqual([1, 2, 3, 4, 10].map(helpers.backoffMs), [3000, 6000, 12000, 24000, 60000]);
});

test("each reading is the inbox and the roster with the token and the sessions without it", async () => {
  const calls: DaemonRequest[] = [];
  const p = loadPanel(status, { exec: daemonRoutes({ inbox: [json(inboxOf())] }, calls) });
  await settle();
  assert.deepEqual(calls.map((c) => [c.method, c.path, c.tokenFile, c.url]), [
    ["GET", "/dispatch/inbox?repo=%2A", TOKEN_FILE, DAEMON_URL],
    ["GET", "/api/sessions", null, DAEMON_URL],
    ["GET", "/dispatch/residents/profiles", TOKEN_FILE, DAEMON_URL],
  ]);
  assert.equal((p.store.get(SHARED.tree) as { error: unknown }).error, null);
});

test("it builds the tree, writes the shared keys and the badge, and toasts only what is new", async () => {
  const inbox = [asking("t1"), asking("t1", "t2"), asking("t1", "t2")];
  const p = loadPanel(status, { exec: daemonRoutes({ inbox }) });
  await settle();
  await nextBeat(p);
  await nextBeat(p);
  const tree = p.store.get(SHARED.tree) as { tree: { needsYou: Array<{ taskId: string }>; groups: Array<{ name: string }> }; error: unknown };
  assert.equal(tree.error, null);
  assert.deepEqual(tree.tree.needsYou.map((n) => n.taskId), ["t1", "t2"]);
  assert.deepEqual(tree.tree.groups.map((g) => g.name), ["a"]);
  assert.equal(p.store.get(SHARED.needs), 2);
  assert.deepEqual(p.badges.at(-1), "2");
  // The first reading was seen already; the second added one request; the third repeated it.
  assert.equal(p.notified.length, 1);
  assert.equal(p.notified[0]!.title, "Needs you");
  assert.equal(p.notified[0]!.level, "warning");
  assert.deepEqual(p.sounds, ["blocked"]);
});

test("a toast click opens the Inbox on that request", async () => {
  const p = loadPanel(status, { exec: daemonRoutes({ inbox: [asking("t1"), asking("t1", "t9")] }) });
  await settle();
  await nextBeat(p);
  const action = p.notified[0]!.action as { name: string };
  assert.match(action.name, /^mission-control-status\.open-inbox:/);
  p.sendCommand(action.name.slice("mission-control-status.".length));
  await settle();
  assert.equal(p.store.get(SHARED.focusRequest), "rv-t9");
  assert.deepEqual(p.ran, [
    ["layout.show", { id: "panel" }],
    ["layout.select", { stack: "panel-body", child: "inbox" }],
  ]);
  p.ran.length = 0;
  p.sendCommand("something-else");
  await settle();
  assert.deepEqual(p.ran, [], "another command is not ours");
});

test("a failed read shows the sentence for its reason, drops the tree and the badge, and retries later", async () => {
  const p = loadPanel(status, { exec: daemonRoutes({ inbox: [asking("t1"), failed("unreachable", "the daemon did not answer")] }) });
  await settle();
  assert.equal(p.badges.at(-1), "1");
  await nextBeat(p);
  const state = p.store.get(SHARED.tree) as { tree: unknown; error: { title: string; detail: string } };
  assert.equal(state.tree, null, "a stale tree never looks live");
  assert.deepEqual(state.error, { title: "Mission Control isn't running.", detail: "Open it and this panel fills in on its own." });
  assert.equal(p.store.get(SHARED.needs), 0);
  assert.equal(p.badges.at(-1), null);
  assert.equal(p.afters.at(-1)?.ms, 3000, "it waits before it asks again");
});

test("a daemon without the panels' reads asks to be updated, not that it is degraded", async () => {
  // An older daemon serves its dashboard page for a path it does not know.
  const page = { code: 0, stdout: "<!doctype html>\n200" };
  const p = loadPanel(status, { exec: daemonRoutes({ inbox: [page] }) });
  await settle();
  const health = p.store.get(SHARED.health) as { daemonState: string; detail: string };
  assert.deepEqual([health.daemonState, health.detail], ["trouble", "Update Mission Control to use this here."]);
  assert.equal(p.mod.treeOk, false);
  assert.equal(p.helpers.barHealth(health, false), "attention");
});

test("sessions that cannot be read leave the daemon up but the bar degraded", async () => {
  const p = loadPanel(status, { exec: daemonRoutes({ inbox: [json(inboxOf())], sessions: failed("other", "boom") }) });
  await settle();
  const health = p.store.get(SHARED.health) as { daemonState: string };
  assert.equal(health.daemonState, "up");
  assert.equal(p.helpers.barHealth(health, p.mod.treeOk), "degraded");
  assert.equal((p.store.get(SHARED.tree) as { tree: unknown }).tree, null);
});

test("a roster that cannot be read still draws the tree, with no residents", async () => {
  const p = loadPanel(status, { exec: daemonRoutes({ inbox: [json(inboxOf([inboxItem()]))], roster: failed("other", "403") }) });
  await settle();
  const tree = p.store.get(SHARED.tree) as { tree: { residents: unknown[]; groups: unknown[] } };
  assert.deepEqual(tree.tree.residents, []);
  assert.equal(tree.tree.groups.length, 1);
});

test("without a daemon file the panels say Setup has not run, and nothing is called", async () => {
  const p = loadPanel(status, { daemon: null });
  await settle();
  assert.deepEqual(p.execs, []);
  assert.deepEqual((p.store.get(SHARED.tree) as { error: { title: string } }).error.title, "These panels aren't connected to Mission Control.");
});

test("health is read while the window shows, and an unreachable daemon reads as down", async () => {
  const up = loadPanel(status, { exec: daemonRoutes({ inbox: [json(inboxOf([], [], { foreman: { enabled: true, running: false } }))] }) });
  await settle();
  assert.deepEqual(up.store.get(SHARED.health), { daemonState: "up", foreman: "stopped", url: DAEMON_URL, detail: null });
  assert.equal(up.afters.at(-1)?.ms, 3000);

  const hidden = loadPanel(status, { visible: false, exec: daemonRoutes({ inbox: [json(inboxOf())] }) });
  await settle();
  assert.equal(hidden.afters.at(-1)?.ms, 30000, "a hidden window reads now and then, so the badge still follows");

  const down = loadPanel(status, { exec: daemonRoutes({ inbox: [failed("unreachable", "no answer at :7317")] }) });
  await settle();
  const health = down.store.get(SHARED.health) as { daemonState: string; foreman: string; detail: string };
  assert.equal(health.daemonState, "down");
  assert.equal(health.foreman, "unknown");
  assert.equal(health.detail, "Mission Control isn't running.");

  // A client that exits without a response also counts as unreachable.
  const silent = loadPanel(status, { exec: daemonRoutes({ inbox: [{ code: 1, stdout: "", stderr: "" }] }) });
  await settle();
  const said = silent.store.get(SHARED.health) as { daemonState: string; detail: string };
  assert.deepEqual([said.daemonState, said.detail], ["down", "Mission Control isn't running."]);
});

test("the bar names Mission Control and its port, with no environment toggle", async () => {
  const p = loadPanel(status);
  await settle();
  p.render();
  assert.ok(p.texts().includes("Mission Control"));
  assert.ok(p.texts().includes(":7317"));
  assert.equal(p.drawn.some((id) => id.startsWith("toggle-") || id === "daemon-label"), false);
});

test("a click on a dot toggles a one-line detail", async () => {
  const p = loadPanel(status, { exec: daemonRoutes({ inbox: [failed("unreachable", "no answer at :7317")] }) });
  await settle();
  p.render();
  assert.equal(p.texts().includes("Mission Control isn't running."), false);
  p.handlers.get("dot-daemon")!({}, p.cx);
  p.render();
  assert.ok(p.texts().includes("Mission Control isn't running."), "the daemon's last error");
  p.handlers.get("dot-daemon")!({}, p.cx);
  p.render();
  assert.equal(p.texts().includes("Mission Control isn't running."), false);
});

test("a check run starts nothing", async () => {
  const p = loadPanel(status, { checking: true });
  await settle();
  assert.equal(p.execs.length, 0);
  assert.doesNotThrow(() => p.render());
});

test("the bar's health reads as the Claude band's: healthy, degraded, attention, unreachable or connecting", () => {
  const { helpers } = loadPanel(status);
  assert.equal(helpers.barHealth({ daemonState: "up" }, true), "healthy");
  assert.equal(helpers.barHealth({ daemonState: "up" }, false), "degraded");
  assert.equal(helpers.barHealth({ daemonState: "trouble" }, false), "attention");
  assert.equal(helpers.barHealth({ daemonState: "down" }, true), "unreachable");
  assert.equal(helpers.barHealth(null, false), "connecting");
  const t = { border: "#border" };
  assert.deepEqual(["healthy", "connecting", "degraded", "attention", "unreachable"].map((state) => helpers.edgeColor(t, state)), ["#border", "#border", BRAND.amber, BRAND.amber, BRAND.red]);
});

test("the bar draws in the Claude band's palette", () => {
  const { helpers } = loadPanel(status);
  for (const name of ["blue", "green", "amber", "gray", "red"] as const) assert.equal(helpers.BRAND[name], BRAND[name], name);
  assert.deepEqual(helpers.BRAND_TONE, { ok: BRAND.green, warn: BRAND.amber, bad: BRAND.red, off: BRAND.gray });
});

test("the headline is the daemon's own counts, as the Claude band reads them: running, and waiting plus blocked", () => {
  const { helpers } = loadPanel(status);
  assert.deepEqual(helpers.statusCounts({ ...GLOBAL, running: 4, waiting: 1, blocked: 2 }), { running: 4, needsYou: 3 });
  assert.deepEqual(helpers.statusCounts({ global: { running: 2, waiting: 0, blocked: 1 } }), { running: 2, needsYou: 1 });
  assert.equal(helpers.statusCounts({ foreman: { enabled: true, running: true } }), null, "no counts, nothing to draw");
  assert.equal(helpers.statusCounts(null), null);
});

test("the logo is the dashboard's mark, written beside the mod and drawn at the path the app reads", () => {
  const favicon = readFileSync(join(import.meta.dirname, "..", "src", "web", "public", "favicon.svg"), "utf8");
  assert.equal(STATUS_FILES[STATUS_LOGO], favicon, "one mark: keep STATUS_FILES in step with the favicon");
  assert.deepEqual(status.files, STATUS_FILES);
  assert.equal(STATUS_LOGO_PATH, "mods/" + PANEL_MODS.status + "/logo.svg");
  assert.ok(status.main.includes(JSON.stringify(STATUS_LOGO_PATH)), "the mod draws the mark where it is written");
  const p = loadPanel(status);
  p.render();
  assert.ok(p.trace.some(([name, arg]) => name === "image" && arg === STATUS_LOGO_PATH));
});

test("the bar is as tall as the layout's block for it", () => {
  const p = loadPanel(status);
  p.render();
  const root = p.trace.findIndex(([name, arg]) => name === "id" && arg === "root");
  const height = p.trace.slice(root).find(([name]) => name === "h");
  assert.deepEqual(height, ["h", STATUS_BAR_PX]);
});

test("the counts show while all is well, and each opens its panel", async () => {
  const inbox = json(inboxOf([], [], { global: { ...GLOBAL, running: 4, waiting: 1, blocked: 1 }, foreman: { enabled: true, running: true } }));
  const p = loadPanel(status, { exec: daemonRoutes({ inbox: [inbox] }) });
  await settle();
  p.render();
  const texts = p.texts();
  assert.ok(texts.includes("running") && texts.includes("needs you"));
  assert.ok(texts.includes("4"));
  assert.ok(texts.includes("2"), "waiting and blocked tasks both need you");

  p.handlers.get("count-running")!({}, p.cx);
  p.handlers.get("count-needs")!({}, p.cx);
  assert.deepEqual(p.ran, [
    ["layout.show", { id: "panel" }],
    ["layout.select", { stack: "panel-body", child: "sessions" }],
    ["layout.show", { id: "panel" }],
    ["layout.select", { stack: "panel-body", child: "inbox" }],
  ]);
});

test("no counts are drawn while the bar is not healthy or before the first reading", async () => {
  const degraded = loadPanel(status, { exec: daemonRoutes({ inbox: [json(inboxOf())], sessions: failed("unreachable", "no answer") }) });
  await settle();
  degraded.render();
  assert.equal(degraded.drawn.includes("counts"), false, "a degraded daemon's counts are not trusted");

  const unread = loadPanel(status, { exec: daemonRoutes({}) });
  await settle();
  unread.render();
  assert.equal(unread.drawn.includes("counts"), false, "no reading yet, so no counts");
});

test("a well dot breathes and says only its name; a dot in trouble is still and says why", async () => {
  const p = loadPanel(status, { exec: daemonRoutes({ inbox: [json(inboxOf([], [], { foreman: { enabled: true, running: false } }))] }) });
  await settle();
  p.render();
  const loops = p.trace.filter(([name]) => name === "loop");
  assert.equal(loops.length, 1, "only the daemon's dot breathes");
  const texts = p.texts();
  assert.ok(texts.includes("Daemon") && !texts.includes("up"), "a well daemon is named, not described");
  assert.ok(texts.includes("Foreman") && texts.includes("stopped"));
});
