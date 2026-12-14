// The tree's change counter and long poll, and the registration answer's `herdrAppBoard`.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { boardReplacesInbox, HERDR_APP_TERMINAL_ENV } from "../src/shared/home-dispatch.ts";
import type { HerdrTree } from "../src/shared/herdr-tree.ts";
import { HerdrTreeFeed } from "../src/server/home-dispatch/herdr-feed.ts";
import { daemonEntry, upsertDaemon } from "../src/server/herdr-panels/daemons.ts";
import { missionControlNames } from "../src/server/herdr-panels/labels.ts";
import { PANELS_LAYOUT, PANEL_MODS, daemonsPath } from "../src/server/herdr-panels/names.ts";
import { herdrAppHome, herdrPanelsStatus } from "../src/server/herdr-panels/status.ts";
import { tempDir } from "./temp-root.mjs";

const treeWith = (title: string): HerdrTree => ({
  seq: 99,
  needsYou: [],
  groups: [{ name: title, kind: "repo", tasks: [] }] as unknown as HerdrTree["groups"],
  dashboardUrl: "http://127.0.0.1:7317/",
});

/** A feed over a tree the test edits, with a listener list it can fire. */
function feedOf(settleMs = 1) {
  let title = "a";
  const listeners = new Set<() => void>();
  const feed = new HerdrTreeFeed({
    build: () => treeWith(title),
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    settleMs,
  });
  return {
    feed,
    listeners,
    edit: (next: string) => { title = next; for (const listener of listeners) listener(); },
  };
}

test("the counter starts at 1, ignores the tree's own seq, and moves only when what is shown changes", () => {
  const { feed, edit } = feedOf();
  assert.equal(feed.current().seq, 1);
  assert.equal(feed.current().seq, 1, "nothing changed");
  edit("b");
  assert.equal(feed.current().seq, 2);
  assert.equal(feed.current().seq, 2);
});

test("a read with a stale counter answers at once, and one at the counter waits for a change", async () => {
  const { feed, edit } = feedOf();
  assert.equal((await feed.read(undefined, 10)).seq, 1);
  assert.equal((await feed.read(0, 5_000)).seq, 1, "a counter from before a restart never equals the first one");

  const waiting = feed.read(1, 5_000);
  setTimeout(() => edit("b"), 5);
  const woke = await waiting;
  assert.equal(woke.seq, 2);
  assert.equal(woke.groups[0]?.name, "b");
  feed.dispose();
});

test("a wait that nothing changes ends at its limit with the same counter", async () => {
  const { feed } = feedOf();
  const started = Date.now();
  assert.equal((await feed.read(1, 40)).seq, 1);
  assert.ok(Date.now() - started >= 30);
  feed.dispose();
});

test("a burst of registry changes that leave the tree as it was does not wake a waiter's answer", async () => {
  const { feed, listeners } = feedOf();
  feed.current();
  const waiting = feed.read(1, 80);
  setTimeout(() => { for (let i = 0; i < 5; i++) for (const listener of listeners) listener(); }, 5);
  assert.equal((await waiting).seq, 1, "it looked again, saw the same tree, and kept waiting to its limit");
  feed.dispose();
});

test("the feed listens to the registry only while a read waits, and stops on dispose", async () => {
  const { feed, listeners } = feedOf();
  feed.current();
  assert.equal(listeners.size, 0, "no panel waiting, no subscription");
  const waiting = feed.read(1, 30);
  assert.equal(listeners.size, 1);
  await waiting;
  feed.dispose();
  assert.equal(listeners.size, 0);
});

// ---- registration: `herdrAppBoard` ------------------------------------------------------

test("a session in a Herdr app terminal drops its own inbox pane only when the daemon says the panels are installed", () => {
  assert.equal(HERDR_APP_TERMINAL_ENV, "HC_TERMINAL_ID");
  assert.equal(boardReplacesInbox({ herdrAppBoard: true }, "terminal-1"), true);
  assert.equal(boardReplacesInbox({ herdrAppBoard: true }, undefined), false, "not in the app");
  assert.equal(boardReplacesInbox({ herdrAppBoard: true }, ""), false);
  assert.equal(boardReplacesInbox({ herdrAppBoard: false }, "terminal-1"), false);
  assert.equal(boardReplacesInbox({}, "terminal-1"), false, "an older daemon says nothing");
});

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function herdrHome(env: NodeJS.ProcessEnv = {}) {
  const base = tempDir("mission-herdr-panels-status-");
  dirs.push(base);
  const home = join(base, "herdr-app");
  return { home, deps: { env: { ...env, HERDR_APP_HOME: home }, home: base } };
}

function install(home: string, env: NodeJS.ProcessEnv, mods: readonly string[] = Object.values(PANEL_MODS).filter((name) => name !== PANEL_MODS.data)) {
  for (const mod of mods) {
    mkdirSync(join(home, "mods", mod), { recursive: true });
    writeFileSync(join(home, "mods", mod, "main.js"), "// mod\n");
  }
  mkdirSync(join(home, "layouts"), { recursive: true });
  writeFileSync(join(home, "layouts", `${PANELS_LAYOUT}.json`), "{}\n");
  mkdirSync(join(home, "mods", PANEL_MODS.data), { recursive: true });
  writeFileSync(daemonsPath(home), upsertDaemon(null, daemonEntry(env, ["/bin/mctl"], "k")));
}

test("the panels read as installed once their mods, layout and this daemon's profile are in the Herdr app's home", () => {
  const { home, deps } = herdrHome();
  assert.equal(herdrAppHome(deps), home, "HERDR_APP_HOME wins");
  assert.equal(herdrAppHome({ env: {}, home: "/h" }), join("/h", ".config", "herdr-app"));
  const empty = herdrPanelsStatus(deps);
  assert.equal(empty.installed, false);
  assert.match(empty.problems.join("\n"), /mods missing/);
  assert.match(empty.problems.join("\n"), /layout is missing/);
  assert.match(empty.problems.join("\n"), /daemons\.json does not list the prod daemon/);

  install(home, deps.env);
  assert.deepEqual(herdrPanelsStatus(deps), { installed: true, path: home, problems: [] });
});

test("a missing mod is named", () => {
  const { home, deps } = herdrHome();
  install(home, deps.env, [PANEL_MODS.inbox, PANEL_MODS.sessions, PANEL_MODS.status, PANEL_MODS.tabs]);
  const status = herdrPanelsStatus(deps);
  assert.equal(status.installed, false);
  assert.deepEqual(status.problems, [`mods missing: ${PANEL_MODS.newTask}`]);
});

test("a labelled install has its own names and its own daemons.json entry, beside the unlabelled one", () => {
  assert.deepEqual(missionControlNames({}), { layout: "mission-control", mod: "mission-control", title: "Mission Control" });
  assert.deepEqual(missionControlNames({ MISSION_HERDR_APP_LABEL: " Dev " }), { layout: "mission-control-dev", mod: "mission-control-dev", title: "Mission Control (dev)" });
  assert.equal(missionControlNames({ MISSION_HERDR_APP_LABEL: "!!!" }).mod, "mission-control-other", "a label never falls back to the operator's names");

  const prod = daemonEntry({}, ["/bin/mctl"], "k1");
  const dev = daemonEntry({ MISSION_HERDR_APP_LABEL: "dev", MISSION_PORT: "7400" }, ["/bin/mctl-dev"], "k2");
  assert.deepEqual([prod.id, dev.id], ["prod", "dev"]);
  assert.equal(dev.url, "http://127.0.0.1:7400");
  const both = JSON.parse(upsertDaemon(upsertDaemon(null, prod), dev)) as { daemons: Array<{ id: string }> };
  assert.deepEqual(both.daemons.map((d) => d.id), ["prod", "dev"]);
  const again = JSON.parse(upsertDaemon(upsertDaemon(upsertDaemon(null, prod), dev), { ...prod, key: "k3" })) as { daemons: Array<{ id: string; key: string }> };
  assert.deepEqual(again.daemons.map((d) => [d.id, d.key]), [["prod", "k3"], ["dev", "k2"]], "one daemon's install keeps the other's entry");
});
