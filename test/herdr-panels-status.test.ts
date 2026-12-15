import assert from "node:assert/strict";
import test from "node:test";

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { STATUS_BAR_PX } from "../src/server/herdr-panels/layout-patch.ts";
import { panelMods } from "../src/server/herdr-panels/mods.ts";
import { PANEL_MODS, SHARED } from "../src/server/herdr-panels/names.ts";
import { STATUS_FILES, STATUS_LOGO, STATUS_LOGO_PATH } from "../src/server/herdr-panels/source-status.ts";
import { BRAND } from "../src/modv2/hooks/banner.ts";
import { asKind, daemonsJson, failed, json, loadPanel, need, profile, settle, treeOf, type DaemonRequest, type Reply } from "./helpers/herdr-panels-harness.ts";

const status = panelMods().find((m) => m.name === PANEL_MODS.status)!;
const GLOBAL = { running: 1, waiting: 0, blocked: 0, queued: 0, ready: 0, slots: { used: 1, ceiling: 20 } };

/** An exec handler that answers each daemon call from a queue per route; an empty queue hangs, as a long poll does. */
function router(routes: { tree?: Array<Reply | Promise<Reply>>; status?: Array<Reply | Promise<Reply>> }, calls: DaemonRequest[] = []) {
  return (argv: DaemonRequest) => {
    calls.push(argv);
    const queue = argv.path.startsWith("/dispatch/herdr/tree") ? routes.tree : argv.path.startsWith("/dispatch/inbox") ? routes.status : undefined;
    return queue?.shift() as Reply | Promise<Reply> | undefined;
  };
}

test("port, label and tone come from the daemon profile", () => {
  const { helpers } = loadPanel(status);
  assert.equal(helpers.portOf("http://127.0.0.1:7317"), "7317");
  assert.equal(helpers.portOf("http://localhost:7417/dashboard"), "7417");
  assert.equal(helpers.portOf("http://example.com/"), "");
  assert.equal(helpers.portOf(""), "");
  assert.deepEqual(helpers.barModel(profile("prod")), { title: "Mission Control", port: ":7317", label: "prod", tone: "neutral" });
  assert.deepEqual(helpers.barModel(profile("dev")), { title: "Mission Control", port: ":7417", label: "dev", tone: "amber" });
  assert.equal(helpers.barModel(null).label, "");
});

test("health words map to green, amber, red and gray", () => {
  const { helpers } = loadPanel(status);
  const tones = (health: unknown, treeOk = true) => helpers.healthDots(health, treeOk).map((d: { tone: string }) => d.tone);
  assert.deepEqual(tones({ daemonState: "up", foreman: "running" }), ["ok", "ok"]);
  assert.deepEqual(tones({ daemonState: "down", foreman: "stopped" }), ["bad", "bad"]);
  assert.deepEqual(tones({ daemonState: "up", foreman: "off" }), ["ok", "off"]);
  assert.deepEqual(tones({ daemonState: "up", foreman: "unknown" }), ["ok", "off"]);
  assert.deepEqual(tones({ daemonState: "up", foreman: "running" }, false), ["warn", "ok"], "a daemon whose tree cannot be read is degraded");
  assert.deepEqual(tones(null, false), ["off", "off"]);
  assert.deepEqual(helpers.healthDots({ daemonState: "up", foreman: "stopped" }, true).map((d: { word: string }) => d.word), ["up", "stopped"]);
  const t = { done: "G", blocked: "R", unknown: "Y" };
  assert.deepEqual(["ok", "bad", "off"].map((tone) => helpers.toneColor(t, tone)), ["G", "R", "Y"]);
});

test("Foreman's word comes from the status reading: off, running, stopped, else unknown", () => {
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

test("the selected daemon defaults to prod when present, else the first, and is written to shared state", async () => {
  const both = loadPanel(status, { daemons: daemonsJson(profile("dev"), profile("prod")) });
  await settle();
  assert.equal(both.store.get(SHARED.daemon), "prod");
  assert.deepEqual(both.requests[0]?.url, "http://127.0.0.1:7317");

  const devOnly = loadPanel(status, { daemons: daemonsJson(profile("dev")) });
  await settle();
  assert.equal(devOnly.store.get(SHARED.daemon), "dev");

  const remembered = loadPanel(status, { daemons: daemonsJson(profile("prod"), profile("dev")), shared: new Map([[SHARED.daemon, "dev"]]) });
  await settle();
  assert.equal(remembered.store.get(SHARED.daemon), "dev", "a stored choice survives a restart");
});

test("a profile from an older install asks for Setup without running its checkout CLI", async () => {
  const old = profile("prod", { tokenFile: undefined, mctl: ["/checkout/node", "/checkout/dist/cli/mctl.mjs"] });
  const p = loadPanel(status, { daemons: daemonsJson(old) });
  await settle();
  assert.deepEqual(p.execs, []);
  assert.match(JSON.stringify(p.store.get(SHARED.tree)), /Connect these panels/);
});

test("it polls the tree, writes the shared keys and the badge, and toasts only what is new", async () => {
  const calls: DaemonRequest[] = [];
  const reads = { tree: [json(treeOf([need()], [], 4)), json(treeOf([need(), need({ taskId: "t2", revision: "r1" })], [], 5)), json(treeOf([need(), need({ taskId: "t2", revision: "r1" })], [], 6))], status: [json(GLOBAL)] };
  const p = loadPanel(status, { daemons: daemonsJson(profile("prod")), exec: router(reads, calls) });
  await settle();
  const tree = p.store.get(SHARED.tree) as { daemon: string; tree: { seq: number }; error: unknown };
  assert.equal(tree.daemon, "prod");
  assert.equal(tree.tree.seq, 6);
  assert.equal(tree.error, null);
  assert.equal(p.store.get(SHARED.needs), 2);
  assert.deepEqual(p.badges.at(-1), "2");
  // The first reading was seen already; the second added one request; the third repeated it.
  assert.equal(p.notified.length, 1);
  assert.equal(p.notified[0]!.title, "Needs you");
  assert.equal(p.notified[0]!.level, "warning");
  assert.deepEqual(p.sounds, ["blocked"]);
  assert.deepEqual(calls.filter((c) => c.path.startsWith("/dispatch/herdr/tree")).map((c) => c.path), [
    "/dispatch/herdr/tree", "/dispatch/herdr/tree?since=4", "/dispatch/herdr/tree?since=5", "/dispatch/herdr/tree?since=6",
  ]);
});

test("a toast click opens the Inbox on that request", async () => {
  const reads = { tree: [json(treeOf([asKind("plan")], [], 1)), json(treeOf([asKind("plan"), need({ taskId: "t9" })], [], 2))] };
  const p = loadPanel(status, { daemons: daemonsJson(profile("prod")), exec: router(reads) });
  await settle();
  const action = p.notified[0]!.action as { name: string };
  assert.match(action.name, /^mission-control-status\.open-inbox:/);
  p.sendCommand(action.name.slice("mission-control-status.".length));
  await settle();
  assert.equal(p.store.get(SHARED.focusRequest), "rv1");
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
  const reads = { tree: [json(treeOf([need()], [], 1)), failed("unreachable", "the daemon did not answer")] };
  const p = loadPanel(status, { daemons: daemonsJson(profile("prod")), exec: router(reads) });
  await settle();
  const state = p.store.get(SHARED.tree) as { tree: unknown; error: { title: string; detail: string } };
  assert.equal(state.tree, null, "a stale tree never looks live");
  assert.deepEqual(state.error, { title: "Mission Control isn't running.", detail: "Open it and this panel fills in on its own." });
  assert.equal(p.store.get(SHARED.needs), 0);
  assert.equal(p.badges.at(-1), null);
  assert.equal(p.afters.at(-1)?.ms, 3000, "it waits before it asks again");
});

test("health is read every few seconds while the window shows, and an unreachable daemon reads as down", async () => {
  const hidden = loadPanel(status, { daemons: daemonsJson(profile("prod")), visible: false, exec: router({ status: [json(GLOBAL)] }) });
  await settle();
  assert.equal(hidden.requests.filter((c) => c.path.startsWith("/dispatch/inbox")).length, 0, "nothing polls while the window is hidden");

  const up = loadPanel(status, { daemons: daemonsJson(profile("prod")), exec: router({ status: [json({ ...GLOBAL, foreman: { enabled: true, running: false } })] }) });
  await settle();
  assert.deepEqual(up.store.get(SHARED.health), { daemon: "prod", daemonState: "up", foreman: "stopped", url: "http://127.0.0.1:7317", detail: null });
  assert.equal(up.afters.some((a) => a.ms === 5000), true);

  const down = loadPanel(status, { daemons: daemonsJson(profile("prod")), exec: router({ status: [failed("unreachable", "no answer at :7317")] }) });
  await settle();
  const health = down.store.get(SHARED.health) as { daemonState: string; foreman: string; detail: string };
  assert.equal(health.daemonState, "down");
  assert.equal(health.foreman, "unknown");
  assert.equal(health.detail, "Mission Control isn't running.");

  // A client that exits without a response also counts as unreachable.
  const silent = loadPanel(status, { daemons: daemonsJson(profile("prod")), exec: router({ status: [{ code: 1, stdout: "", stderr: "" }] }) });
  await settle();
  const said = silent.store.get(SHARED.health) as { daemonState: string; detail: string };
  assert.deepEqual([said.daemonState, said.detail], ["down", "Mission Control isn't running."]);
});

test("switching daemon resets the shared state, cancels the old poll and polls only the new daemon", async () => {
  let release!: (reply: Reply) => void;
  const prodRead = new Promise<Reply>((resolve) => (release = resolve));
  const calls: DaemonRequest[] = [];
  const exec = (argv: DaemonRequest) => {
    calls.push(argv);
    if (!argv.path.startsWith("/dispatch/herdr/tree")) return undefined;
    if (argv.url === "http://127.0.0.1:7317") return prodRead;
    return argv.path.includes("?since=") ? undefined : json(treeOf([need({ taskId: "d1" })], [], 9));
  };
  const p = loadPanel(status, { daemons: daemonsJson(profile("prod"), profile("dev")), exec });
  await settle();
  assert.equal(p.store.get(SHARED.daemon), "prod");
  p.render();
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("toggle-")), ["toggle-prod", "toggle-dev"]);

  p.handlers.get("toggle-dev")!({}, p.cx);
  await settle();
  assert.equal(p.store.get(SHARED.daemon), "dev");
  const afterSwitch = p.store.get(SHARED.tree) as { daemon: string; tree: { seq: number } };
  assert.equal(afterSwitch.daemon, "dev");
  assert.equal(afterSwitch.tree.seq, 9);
  assert.equal(p.store.get(SHARED.needs), 1);

  // The old poll answers late: it is stale, so nothing of prod's reaches the shared state.
  release(json(treeOf([need({ taskId: "p1" }), need({ taskId: "p2" })], [], 99)));
  await settle();
  assert.equal((p.store.get(SHARED.tree) as { daemon: string }).daemon, "dev");
  assert.equal(p.store.get(SHARED.needs), 1);
  assert.equal(p.notified.length, 0, "the first reading of the new daemon is not toasted either");
  assert.deepEqual(calls.filter((c) => c.url === "http://127.0.0.1:7317" && c.path.startsWith("/dispatch/herdr/tree")).length, 1, "prod is not polled again");
  assert.equal((p.store.get(SHARED.health) as { daemon: string }).daemon, "dev");
});

test("the toggle shows only with two daemons, and the bar names the selected one", async () => {
  const one = loadPanel(status, { daemons: daemonsJson(profile("prod")) });
  await settle();
  one.render();
  assert.equal(one.drawn.some((id) => id.startsWith("toggle-")), false);
  assert.ok(one.texts().includes("Mission Control"));
  assert.ok(one.texts().includes(":7317"));
  assert.ok(one.texts().includes("prod"));

  const two = loadPanel(status, { daemons: daemonsJson(profile("dev"), profile("prod")), shared: new Map([[SHARED.daemon, "dev"]]) });
  await settle();
  two.render();
  assert.ok(two.texts().includes(":7417"));
  assert.ok(two.texts().includes("dev"));
});

test("a click on a dot toggles a one-line detail", async () => {
  const p = loadPanel(status, { daemons: daemonsJson(profile("prod")), exec: router({ status: [failed("unreachable", "no answer at :7317")] }) });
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
  const p = loadPanel(status, { daemons: daemonsJson(profile("prod")), checking: true });
  await settle();
  assert.equal(p.execs.length, 0);
  assert.doesNotThrow(() => p.render());
});

test("the bar's health reads as the Claude band's: healthy, degraded, unreachable or connecting", () => {
  const { helpers } = loadPanel(status);
  assert.equal(helpers.barHealth({ daemonState: "up" }, true), "healthy");
  assert.equal(helpers.barHealth({ daemonState: "unknown" }, true), "healthy", "a tree that reads is a daemon that answers");
  assert.equal(helpers.barHealth({ daemonState: "up" }, false), "degraded");
  assert.equal(helpers.barHealth({ daemonState: "down" }, true), "unreachable");
  assert.equal(helpers.barHealth(null, false), "connecting");
  const t = { border: "#border" };
  assert.deepEqual(["healthy", "connecting", "degraded", "unreachable"].map((state) => helpers.edgeColor(t, state)), ["#border", "#border", BRAND.amber, BRAND.red]);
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
  const p = loadPanel(status, { daemons: daemonsJson(profile("prod")) });
  p.render();
  assert.ok(p.trace.some(([name, arg]) => name === "image" && arg === STATUS_LOGO_PATH));
});

test("the bar is as tall as the layout's block for it", () => {
  const p = loadPanel(status, { daemons: daemonsJson(profile("prod")) });
  p.render();
  const root = p.trace.findIndex(([name, arg]) => name === "id" && arg === "root");
  const height = p.trace.slice(root).find(([name]) => name === "h");
  assert.deepEqual(height, ["h", STATUS_BAR_PX]);
});

test("the counts show while all is well, and each opens its panel", async () => {
  const reads = { tree: [json(treeOf([need()], [], 3))], status: [json({ ...GLOBAL, running: 4, waiting: 1, blocked: 1, foreman: { enabled: true, running: true } })] };
  const p = loadPanel(status, { daemons: daemonsJson(profile("prod")), exec: router(reads) });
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

test("no counts are drawn while the tree cannot be read or before the daemon has counted", async () => {
  const degraded = loadPanel(status, { daemons: daemonsJson(profile("prod")), exec: router({ tree: [failed("unreachable", "no answer")], status: [json(GLOBAL)] }) });
  await settle();
  degraded.render();
  assert.equal(degraded.drawn.includes("counts"), false, "a degraded daemon's counts are not trusted");

  const unread = loadPanel(status, { daemons: daemonsJson(profile("prod")), visible: false, exec: router({ tree: [json(treeOf([], [], 1))] }) });
  await settle();
  unread.render();
  assert.equal(unread.drawn.includes("counts"), false, "no health reading yet, so no counts");
});

test("a well dot breathes and says only its name; a dot in trouble is still and says why", async () => {
  const reads = { tree: [json(treeOf([], [], 1))], status: [json({ ...GLOBAL, foreman: { enabled: true, running: false } })] };
  const p = loadPanel(status, { daemons: daemonsJson(profile("prod")), exec: router(reads) });
  await settle();
  p.render();
  const loops = p.trace.filter(([name]) => name === "loop");
  assert.equal(loops.length, 1, "only the daemon's dot breathes");
  const texts = p.texts();
  assert.ok(texts.includes("Daemon") && !texts.includes("up"), "a well daemon is named, not described");
  assert.ok(texts.includes("Foreman") && texts.includes("stopped"));
});

test("with two daemons the toggle is the only word for the environment, and the selected one is filled", async () => {
  const two = loadPanel(status, { daemons: daemonsJson(profile("prod"), profile("dev")), shared: new Map([[SHARED.daemon, "dev"]]) });
  await settle();
  two.render();
  assert.equal(two.drawn.includes("daemon-label"), false);
  assert.ok(two.trace.some(([name, arg]) => name === "bg" && arg === BRAND.amber), "dev is filled amber");

  const one = loadPanel(status, { daemons: daemonsJson(profile("prod")) });
  await settle();
  one.render();
  assert.ok(one.drawn.includes("daemon-label"), "with no toggle the label says which daemon this is");
});
