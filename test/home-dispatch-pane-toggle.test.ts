// Headless mode: the one pane toggle (spec 7.22). The mod engine cannot receive a chord such as
// `ctrl+x p` (`ui.key` is never raised for chords, and a Button `action` only names an existing engine
// binding), so the toggle is the band button's `1` hotkey and `/mission-dispatch pane`. Both read the
// same state, and the hint in the banner and the band's label say what they do now.
import assert from "node:assert/strict";
import test from "node:test";
import { bandFor } from "../src/mod/attention.ts";
import { bannerLines } from "../src/mod/banner.ts";
import { MOD_VERSION } from "../src/mod/constants.ts";
import { createModCore, type ModSessionFacts } from "../src/mod/core.ts";
import { runDispatchCommand } from "../src/mod/flows/command.ts";
import { CANNED_INBOX, CANNED_REGISTRATION, FAKE_SESSION_ID, createFakeDaemon, createFakeModHost } from "./helpers/home-dispatch-fakes.ts";

const FACTS: ModSessionFacts = {
  sessionId: FAKE_SESSION_ID,
  cwd: "/fake/repo",
  modVersion: MOD_VERSION,
  source: "startup",
  entrypoint: "cli",
  interactive: true,
};

const SESSION = { sessionId: FAKE_SESSION_ID, cwd: "/fake/repo", reminded: new Set<string>(), launcherDrafts: new Set<string>() };

function world(registration: object = {}) {
  const daemon = createFakeDaemon({ routes: { "POST /dispatch/sessions": () => ({ body: { ...CANNED_REGISTRATION, daemonVersion: MOD_VERSION, ...registration } }) } });
  const fake = createFakeModHost({ daemon });
  const core = createModCore(fake.host, FACTS);
  // As the adapter does: a pane that opens or closes tells the core, which redraws the band and banner.
  fake.onPaneChange = () => core.paneStateChanged();
  return { fake, core };
}

const lastBanner = (fake: ReturnType<typeof createFakeModHost>) => fake.banners.filter((b) => b !== undefined).at(-1)!;

test("the pane opens itself once at start, so the hint and the band say close", async () => {
  const { fake, core } = world({ banner: undefined });
  await core.start();
  assert.equal(fake.paneIsOpen, true);
  assert.deepEqual(lastBanner(fake), ["◆ Mission Control  1 running · 1 waiting · ctrl+x tab 1 close"]);
  assert.equal(fake.bands.at(-1)?.button?.label, "1 Close");
});

test("the toggle closes an open pane and opens a closed one, and the labels follow", async () => {
  const { fake, core } = world({ banner: undefined });
  await core.start();
  await core.togglePane();
  assert.equal(fake.paneIsOpen, false);
  assert.equal(fake.paneCloses, 1);
  assert.equal(fake.bands.at(-1)?.button?.label, "1 Open");
  assert.deepEqual(lastBanner(fake), ["◆ Mission Control  1 running · 1 waiting · ctrl+x tab 1 pane"]);
  await core.togglePane();
  assert.equal(fake.paneIsOpen, true);
  assert.deepEqual(fake.paneOpens.at(-1), { tab: "needs-you", focus: true });
  assert.equal(fake.bands.at(-1)?.button?.label, "1 Close");
  assert.match(lastBanner(fake)[0]!, /ctrl\+x tab 1 close$/);
});

test("a pane the person closed stays closed: the poll does not open it again", async () => {
  const { fake, core } = world();
  await core.start();
  await core.togglePane();
  const opens = fake.paneOpens.length;
  await core.tick();
  await core.tick();
  assert.equal(fake.paneOpens.length, opens);
  assert.equal(fake.paneIsOpen, false);
  // Closed with the engine's own key (ctrl+x x) is the same: the person's choice stands.
  await core.togglePane();
  fake.closeByPerson();
  core.paneClosedByPerson();
  const reopened = fake.paneOpens.length;
  await core.tick();
  assert.equal(fake.paneOpens.length, reopened);
  assert.equal(fake.bands.at(-1)?.button?.label, "1 Open");
});

test("closing keeps the pane's state: the tab and the open item are untouched", async () => {
  const { fake, core } = world();
  await core.start();
  fake.state.selectedTaskId = "task-42";
  fake.state.paneView = "item";
  fake.state.paneTab = "tasks";
  await core.togglePane();
  assert.deepEqual([fake.state.selectedTaskId, fake.state.paneView], ["task-42", "item"]);
  assert.equal(fake.paneCloses, 1);
});

test("the band shows the key and its state on both rows, so the hint outlives the banner", async () => {
  const { fake, core } = world();
  await core.start();
  core.promptSubmitted();
  assert.equal(fake.banners.at(-1), undefined, "the banner clears on the first prompt");
  assert.deepEqual(fake.bands.at(-1)?.button, { label: "1 Close", hotkey: "1" });
  await core.togglePane();
  assert.deepEqual(fake.bands.at(-1)?.button, { label: "1 Open", hotkey: "1" });
  const idle = { ...CANNED_INBOX, items: [], needsYou: [], counts: { ...CANNED_INBOX.counts }, global: { running: 0, waiting: 0, blocked: 0, queued: 0, ready: 0, slots: { used: 0, ceiling: 20 } } };
  assert.deepEqual(bandFor(idle, false)?.button, { label: "1 Open", hotkey: "1" });
  assert.deepEqual(bandFor(idle, true)?.button, { label: "1 Close", hotkey: "1" });
  const waiting = { ...CANNED_INBOX, global: { running: 1, waiting: 1, blocked: 0, queued: 0, ready: 0, slots: { used: 1, ceiling: 20 } } };
  assert.equal(bandFor(waiting, true)?.button?.label, "1 Close");
  assert.equal(bandFor(waiting, false)?.button?.label, "1 Open");
});

test("a toggle before the daemon answers does nothing", async () => {
  const daemon = createFakeDaemon({ flag: false });
  const fake = createFakeModHost({ daemon });
  const core = createModCore(fake.host, FACTS);
  await core.start();
  await core.togglePane();
  assert.deepEqual([fake.paneOpens.length, fake.paneCloses], [0, 0]);
});

test("/mission-dispatch pane toggles: it opens a closed pane as it was and closes an open one", async () => {
  const { fake, core } = world();
  await core.start();
  assert.equal(fake.paneIsOpen, true);
  await runDispatchCommand(fake.host, SESSION, "pane");
  assert.equal(fake.paneIsOpen, false);
  assert.equal(fake.paneCloses, 1);
  await runDispatchCommand(fake.host, SESSION, "pane");
  assert.equal(fake.paneIsOpen, true);
  assert.equal(fake.paneOpens.at(-1)?.tab, undefined, "as it was: no tab asked for");
  assert.equal(fake.paneOpens.at(-1)?.focus, true);
});

test("/mission-dispatch inbox and check still open, never close", async () => {
  const { fake, core } = world();
  await core.start();
  await runDispatchCommand(fake.host, SESSION, "inbox");
  assert.equal(fake.paneIsOpen, true);
  assert.equal(fake.paneCloses, 0);
  assert.deepEqual(fake.paneOpens.at(-1), { tab: "needs-you", focus: true });
});

test("the banner with the pane open reads close, with the same builder as the daemon's line", () => {
  const answer = { ...CANNED_REGISTRATION, daemonVersion: MOD_VERSION };
  assert.match(bannerLines(answer, "open")[0]!, /ctrl\+x tab 1 close$/);
  // While closed the daemon's own line is used as sent.
  assert.deepEqual(bannerLines({ ...answer, banner: ["from the daemon"] }, "closed"), ["from the daemon"]);
  assert.match(bannerLines({ ...answer, banner: ["from the daemon"] }, "open")[0]!, /close$/);
});

test("a chord is not offered: no hint in the banner names ctrl+x p", async () => {
  const { fake, core } = world({ banner: undefined });
  await core.start();
  for (const lines of fake.banners) for (const line of lines ?? []) assert.ok(!line.includes("ctrl+x p"), line);
});

test("a close made by /mission-dispatch pane is a dismissal: neither a poll nor a reconnect opens the pane again", async () => {
  const { fake, core } = world();
  await core.start();
  await runDispatchCommand(fake.host, SESSION, "pane");
  assert.equal(fake.paneIsOpen, false);
  const opens = fake.paneOpens.length;
  await core.tick();
  assert.equal(fake.paneOpens.length, opens);
  // And a pane opened again by the command is wanted: a close after that is a new dismissal.
  await runDispatchCommand(fake.host, SESSION, "pane");
  assert.equal(fake.paneIsOpen, true);
  await runDispatchCommand(fake.host, SESSION, "pane");
  await core.tick();
  assert.equal(fake.paneIsOpen, false);
});

test("the core's own close when the daemon goes away is not a dismissal", async () => {
  const daemon = createFakeDaemon({ routes: { "POST /dispatch/sessions": () => ({ body: { ...CANNED_REGISTRATION, daemonVersion: MOD_VERSION } }) } });
  const fake = createFakeModHost({ daemon });
  const core = createModCore(fake.host, FACTS);
  fake.onPaneChange = () => core.paneStateChanged();
  await core.start();
  assert.equal(fake.paneIsOpen, true);
  daemon.setDown(true);
  await core.tick();
  daemon.setDown(false);
  await core.tick();
  await core.tick();
  assert.equal(fake.paneIsOpen, true, "the pane comes back with the daemon");
});

test("a refused close leaves the pane open and the poll does not move it back to Needs you", async () => {
  const { fake, core } = world();
  await core.start();
  await core.togglePane();
  // The engine refused the close: the host reports the pane open again.
  fake.paneIsOpen = true;
  core.paneStateChanged();
  const opens = fake.paneOpens.length;
  await core.tick();
  assert.equal(fake.paneOpens.length, opens, "no automatic open on top of the pane the person is looking at");
  assert.equal(fake.bands.at(-1)?.button?.label, "1 Close");
});
