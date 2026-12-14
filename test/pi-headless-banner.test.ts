import assert from "node:assert/strict";
import test from "node:test";
import { bannerLines, PI_TOGGLE_OPEN } from "../src/pi/headless/banner.ts";
import { BANNER_WIDGET, hasMessages, homeSessionEligible, startSource } from "../src/pi/headless/session.ts";
import { cells, stripAnsi, truncate } from "../src/pi/headless/text.ts";
import { MOD_VERSION } from "../src/mod/constants.ts";
import { initialStatus, type MissionStatus } from "../src/modv2/hooks/status.ts";
import { PLAIN_THEME } from "./helpers/fake-pi.ts";
import { inbox, item } from "./helpers/modv2-inbox-fixtures.ts";
import { piRig, registrationAnswer } from "./helpers/pi-headless-rig.ts";

// Pi headless mode phase 1: who registers, how, the banner and the notices.

const healthy: MissionStatus = {
  health: "healthy",
  counts: { running: 3, needsYou: 1, backlog: 4 },
  kinds: { ship: 2, scout: 0, plan: 0, bugfix: 1, document: 0, resident: 2, pipeline: 0 },
  foreman: "running",
  daemonUrl: "http://127.0.0.1:7417",
};

test("only a person's interactive session registers: never print, JSON or RPC, a dispatched or a managed one", () => {
  const ui = { hasUI: true, mode: "tui" as const };
  assert.equal(homeSessionEligible(ui, { managed: false, env: {} }), true);
  assert.equal(homeSessionEligible({ hasUI: false, mode: "print" }, { managed: false, env: {} }), false);
  assert.equal(homeSessionEligible({ hasUI: true, mode: "rpc" }, { managed: false, env: {} }), false);
  assert.equal(homeSessionEligible(ui, { managed: true, env: {} }), false);
  assert.equal(homeSessionEligible(ui, { managed: false, env: { MISSION_SESSION_ID: "m-1" } }), false);
  assert.equal(homeSessionEligible(ui, { managed: false, env: { HARNESS_SESSION_ID: "m-1" } }), false, "the older names count too");
});

test("a start is fresh only on startup with no conversation; /new is a clear, and everything else a resume", () => {
  assert.equal(startSource("startup", false), "startup");
  assert.equal(startSource("startup", true), "resume", "pi -c loads a conversation at startup");
  assert.equal(startSource("new", false), "clear");
  for (const reason of ["resume", "fork", "reload"] as const) assert.equal(startSource(reason, false), "resume");
  const ctx = (entries?: { type: string }[]) => ({ sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined, ...(entries ? { getEntries: () => entries } : {}) } });
  assert.equal(hasMessages(ctx([{ type: "model_change" }])), false);
  assert.equal(hasMessages(ctx([{ type: "message" }])), true);
  assert.equal(hasMessages(ctx()), true, "an unreadable history fails safe");
});

test("the banner draws modv2's three rows in a card, with the inbox chord", () => {
  const lines = bannerLines(healthy, 100, PLAIN_THEME, false).map(stripAnsi);
  assert.equal(lines.length, 6);
  for (const line of lines) assert.equal(cells(line), 100, line);
  assert.match(lines[1]!, /Mission Control\s+3 running · 1 needs you/);
  assert.match(lines[3]!, /■ ship 2 {3}■ scout 0 {3}■ plan 0 {3}■ bugfix 1 {3}■ backlog 4 {3}◆ residents 2/);
  assert.match(lines[4]!, /Health {2}● Daemon {2}● Foreman {2}Open app ↗/);
  assert.ok(lines[4]!.includes(PI_TOGGLE_OPEN), "the toggle names ctrl+x i, as modv2's does");
  assert.match(stripAnsi(bannerLines(healthy, 100, PLAIN_THEME, true)[4]!), /⌃x i Close inbox/);
});

test("the banner says why it has no counts, and draws nothing with the flag off", () => {
  const connecting = bannerLines(initialStatus("http://127.0.0.1:7417"), 100, PLAIN_THEME, null);
  assert.match(connecting[3]!, /loading counts/);
  assert.match(connecting[4]!, /Reaching http:\/\/127\.0\.0\.1:7417/);
  const down = bannerLines({ ...initialStatus("http://127.0.0.1:7417"), health: "unreachable" }, 100, PLAIN_THEME, null);
  assert.match(down[4]!, /No daemon at http:\/\/127\.0\.0\.1:7417 · retrying/);
  assert.deepEqual(bannerLines({ ...healthy, health: "off" }, 100, PLAIN_THEME, null), []);
  for (const line of bannerLines(healthy, 60, PLAIN_THEME, false)) assert.equal(cells(line), 60, "a narrow terminal still fits");
});

test("truncate keeps escapes and ends a cut line in an ellipsis", () => {
  assert.equal(truncate("abcdef", 4), "abc…\u001b[0m");
  assert.equal(truncate("abc", 4), "abc");
  assert.equal(cells(truncate("\u001b[1mbold words\u001b[22m", 5)), 5);
});

test("a Pi session registers as harness pi from a fresh startup and draws the banner from the inbox", async () => {
  const rig = piRig({
    inbox: () => ({ ...inbox([item({ taskId: "t1" })]), counts: { waiting: 1, blocked: 0, ready: 0, running: 3, queued: 1, shelved: 1, failed: 0 } }),
  });
  await rig.start();
  const registration = rig.daemon.calls.find((call) => call.path === "/dispatch/sessions")!;
  assert.deepEqual(
    (({ harness, source, beforeFirstPrompt, launcherMenu, entrypoint, interactive }) => ({ harness, source, beforeFirstPrompt, launcherMenu, entrypoint, interactive }))(registration.body as Record<string, unknown>),
    { harness: "pi", source: "startup", beforeFirstPrompt: true, launcherMenu: true, entrypoint: "cli", interactive: true },
  );
  const lines = rig.pi.widget(BANNER_WIDGET).map(stripAnsi);
  assert.match(lines[1]!, /3 running · 1 needs you/);
  // This inbox carries no per-kind counts, as an older daemon's does.
  assert.match(lines[3]!, /restart Mission Control to see tasks by kind/);
});

test("with pi-headless off the daemon refuses registration and the banner draws nothing", async () => {
  const rig = piRig({ register: () => ({ status: 404, body: { error: "This feature is disabled.", feature: "pi-headless" } }) });
  await rig.start();
  assert.deepEqual(rig.pi.widget(BANNER_WIDGET), []);
  assert.equal(rig.daemon.calls.some((call) => call.path === "/dispatch/inbox"), false, "no inbox read without a registration");
});

test("a dispatched Pi session registers nothing and draws nothing", async () => {
  const rig = piRig({ env: { MISSION_SESSION_ID: "m-1" } });
  await rig.start();
  assert.equal(rig.daemon.calls.length, 0);
  assert.equal(rig.pi.widgets.size, 0);
});

test("a daemon that needs a newer client is told once in Pi's words, and nothing more is polled", async () => {
  const rig = piRig({ register: () => ({ status: 200, body: registrationAnswer({ daemonVersion: "99.0.0", minModApi: 99 }) }) });
  await rig.start();
  assert.deepEqual(rig.pi.notices.map((n) => n.message), [
    `Mission Control 99.0.0 needs a newer Pi extension than ${MOD_VERSION}. Run \`mctl setup\`, then restart Pi.`,
  ]);
  // The banner names Pi's fix, never the mod's rebuild; the toast above carries the whole sentence.
  assert.match(rig.pi.widget(BANNER_WIDGET)[4]!, /needs a newer Pi extension · run mctl/);
  assert.doesNotMatch(rig.pi.widget(BANNER_WIDGET)[4]!, /build:modv2/);
  await rig.poll();
  assert.equal(rig.daemon.calls.filter((call) => call.path === "/dispatch/sessions").length, 1);
});

test("a task newly waiting on you is toasted once, never on the first poll", async () => {
  const waiting = item({ taskId: "t1", title: "Retry banner flicker", state: "waiting" });
  const rig = piRig({ inbox: () => inbox([item({ taskId: "t1", title: "Retry banner flicker" })]) });
  await rig.start();
  assert.equal(rig.pi.notices.length, 0);
  rig.setInbox(() => inbox([waiting], ["t1"]));
  await rig.poll();
  assert.deepEqual(rig.pi.notices.map((n) => n.message), ["Needs you: Retry banner flicker"]);
  await rig.poll();
  assert.equal(rig.pi.notices.length, 1);
});

test("a repository trusted on registration is toasted", async () => {
  const rig = piRig({ register: () => ({ status: 200, body: registrationAnswer({ trust: { repoTrusted: true, autoTrusted: true, liveEnabled: true } }) }) });
  await rig.start();
  assert.deepEqual(rig.pi.notices.map((n) => n.message), ["Trusted repo for Mission Control workflows"]);
});

test("/mission-control off hides the banner for later sessions too, and reset brings it back", async () => {
  const rig = piRig();
  await rig.start();
  assert.ok(rig.pi.widget(BANNER_WIDGET).length > 0);
  await rig.pi.command("mission-control", "off");
  assert.equal(rig.pi.widgets.has(BANNER_WIDGET), false);
  assert.deepEqual(rig.store.saved.at(-1), { banner: false, inbox: false });
  await rig.start("new");
  assert.equal(rig.pi.widgets.has(BANNER_WIDGET), false, "a new session reads the stored choice");
  await rig.pi.command("mission-control", "reset");
  assert.ok(rig.pi.widget(BANNER_WIDGET).length > 0);
  await rig.pi.command("mission-control", "sideways");
  assert.match(rig.pi.notices.at(-1)!.message, /^Usage: \/mission-control \[on\|off\|reset\]/);
});
