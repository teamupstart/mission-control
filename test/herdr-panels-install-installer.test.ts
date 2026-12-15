import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";

import { OLD_BOARD_MARK, installHerdrPanels, type HerdrPanelsDeps } from "../src/server/herdr-panels/install.ts";
import { parseDaemons } from "../src/server/herdr-panels/daemons.ts";
import { herdrPanelsStatus } from "../src/server/herdr-panels/status.ts";
import { tempDir } from "./temp-root.mjs";

const fixture = (name: string): string => readFileSync(join(import.meta.dirname, "fixtures", "herdr-app", name), "utf8");
const KEY = "k".repeat(64);
const FAKE_MODS = ["inbox", "sessions", "status", "new-task"].map((suffix) => ({
  name: `mission-control-${suffix}`,
  modJson: `{ "place": "none", "title": "${suffix}" }\n`,
  main: `// ${suffix}\n`,
}));

/** A Herdr app home as the app ships it: the main layout, sheet-tabs, a keys file and the person's own things. */
function shippedHome(): string {
  const home = tempDir("herdr-panels-home-");
  for (const dir of ["layouts", "mods/sheet-tabs", "mods/my-own-mod"]) mkdirSync(join(home, dir), { recursive: true });
  writeFileSync(join(home, "layouts", "main.json"), fixture("main.layout.json"));
  writeFileSync(join(home, "layouts", "mine.json"), `{ "id": "root", "note": "the person's own layout" }\n`);
  writeFileSync(join(home, "mods", "sheet-tabs", "main.js"), fixture("sheet-tabs.main.js"));
  writeFileSync(join(home, "mods", "sheet-tabs", "mod.json"), `{ "place": "none", "title": "Sheet tabs" }\n`);
  writeFileSync(join(home, "mods", "sheet-tabs", "foot-left.svg"), "<svg/>\n");
  writeFileSync(join(home, "mods", "sheet-tabs", "sidebar.js"), "export const SIDEBAR = {};\n");
  writeFileSync(join(home, "mods", "sheet-tabs", "gpui-kit.d.ts"), "// the app writes this\n");
  writeFileSync(join(home, "mods", "my-own-mod", "main.js"), "// mine\n");
  writeFileSync(join(home, "keys.json"), fixture("keys.json"));
  return home;
}

const depsFor = (home: string, env: NodeJS.ProcessEnv = {}, overrides: Partial<HerdrPanelsDeps> = {}): HerdrPanelsDeps => ({
  env: { HERDR_APP_HOME: home, ...env },
  home: "/unused",
  tokenFile: "/prod/token",
  boardKey: () => KEY,
  panelMods: () => FAKE_MODS,
  ...overrides,
});

/** Every file under a folder with its mtime and content: what "nothing changed" means. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else out[relative(root, path)] = `${statSync(path).mtimeMs}:${readFileSync(path, "utf8")}`;
    }
  };
  walk(root);
  return out;
}

const read = (home: string, path: string): string => readFileSync(join(home, path), "utf8");

test("installing writes the mods, the profile, the cloned tab bar, the layout and the chords", () => {
  const home = shippedHome();
  const result = installHerdrPanels(depsFor(home, { MISSION_PORT: "7317" }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings.filter((warning) => !/no chord/.test(warning)), []);
  assert.equal(result.home, home);

  for (const mod of FAKE_MODS) assert.equal(read(home, `mods/${mod.name}/main.js`), mod.main);
  assert.deepEqual(parseDaemons(read(home, "mods/mission-control-panels/daemons.json")).daemons, [
    { id: "prod", label: "prod", title: "Mission Control", url: "http://127.0.0.1:7317", tokenFile: "/prod/token", key: KEY },
  ]);

  const tabs = "mods/mission-control-tabs";
  assert.match(read(home, `${tabs}/main.js`), /mission-control\.needs/);
  assert.equal(read(home, `${tabs}/foot-left.svg`), "<svg/>\n");
  assert.equal(read(home, `${tabs}/sidebar.js`), "export const SIDEBAR = {};\n");
  assert.match(read(home, `${tabs}/inbox.svg`), /<svg/);
  assert.match(read(home, `${tabs}/sessions.svg`), /<svg/);
  assert.equal(existsSync(join(home, tabs, "gpui-kit.d.ts")), false, "the app writes that one itself");
  assert.equal(JSON.parse(read(home, `${tabs}/mod.json`)).place, "none");

  const layout = JSON.parse(read(home, "layouts/mission-control.json"));
  assert.deepEqual(layout.cloned_from, { name: "main", version: "unknown" });
  assert.match(JSON.stringify(layout), /mission-control-tabs/);

  const keys = JSON.parse(read(home, "keys.json"));
  assert.deepEqual(keys["layout:mission-control"], { "cmd-alt-i": "mission-control-tabs.inbox" });
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings[0] ?? "", /no chord for sessions: cmd-alt-s is already bound to "space\.next"/);
  assert.match(result.warnings[1] ?? "", /no chord for new-task: cmd-alt-n is already bound to "terminal\.select_all"/);
  for (const path of ["mods/mission-control-panels/daemons.json", "mods/mission-control-tabs", "layouts/mission-control.json"]) assert.ok(result.installed.includes(path), path);
});

test("the person's own layouts, mods and the shipped files are never touched", () => {
  const home = shippedHome();
  const before = snapshot(home);
  installHerdrPanels(depsFor(home));
  const after = snapshot(home);
  for (const path of ["layouts/main.json", "layouts/mine.json", "mods/my-own-mod/main.js", "mods/sheet-tabs/main.js", "mods/sheet-tabs/mod.json"]) {
    assert.equal(after[path], before[path], path);
  }
});

test("a second run changes no file's content or mtime", () => {
  const home = shippedHome();
  installHerdrPanels(depsFor(home));
  // Age every file, so a rewrite shows in the mtime even on a coarse clock.
  const old = new Date(Date.now() - 60_000);
  const age = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) age(path);
      else utimesSync(path, old, old);
    }
  };
  age(home);
  const first = snapshot(home);
  const again = installHerdrPanels(depsFor(home));
  assert.equal(again.ok, true);
  assert.deepEqual(snapshot(home), first);
});

test("a layout that is ours already is left as the person arranged it", () => {
  const home = shippedHome();
  installHerdrPanels(depsFor(home));
  const path = join(home, "layouts", "mission-control.json");
  const layout = JSON.parse(readFileSync(path, "utf8"));
  layout.titlebar = "native";
  writeFileSync(path, `${JSON.stringify(layout, null, 2)}\n`);
  installHerdrPanels(depsFor(home));
  assert.equal(JSON.parse(readFileSync(path, "utf8")).titlebar, "native");
});

test("an earlier build's layout gets the taller status bar and keeps the person's arrangement", () => {
  const home = shippedHome();
  installHerdrPanels(depsFor(home));
  const path = join(home, "layouts", "mission-control.json");
  const layout = JSON.parse(readFileSync(path, "utf8"));
  layout.titlebar = "native";
  const bar = JSON.stringify(layout).replace('"size":{"px":36},"content":{"mod":"mission-control-status"}', '"size":{"px":28},"content":{"mod":"mission-control-status"}');
  assert.notEqual(bar, JSON.stringify(layout), "the fixture holds the bar where the test expects it");
  writeFileSync(path, `${JSON.stringify(JSON.parse(bar), null, 2)}\n`);
  assert.ok(herdrPanelsStatus(depsFor(home)).problems.some((p) => /earlier build's height/.test(p)), "the doctor says why Setup is due");

  const result = installHerdrPanels(depsFor(home));
  assert.deepEqual(result.warnings.filter((w) => /not the Mission Control layout|layout was not/.test(w)), [], "the layout is ours, so it is upgraded, not refused");
  const after = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(after.titlebar, "native");
  assert.match(JSON.stringify(after), /"size":\{"px":36\},"content":\{"mod":"mission-control-status"\}/);
});

test("a layout of that name that is not ours is never overwritten", () => {
  const home = shippedHome();
  writeFileSync(join(home, "layouts", "mission-control.json"), `{ "id": "root", "note": "theirs" }\n`);
  const result = installHerdrPanels(depsFor(home));
  assert.equal(result.ok, true);
  assert.equal(read(home, "layouts/mission-control.json"), `{ "id": "root", "note": "theirs" }\n`);
  assert.ok(result.warnings.some((warning) => /exists and is not the Mission Control layout/.test(warning)));
});

test("when the shipped layout drifts the mods and the profile are still installed, and the warning says why", () => {
  const home = shippedHome();
  const drifted = JSON.parse(fixture("main.layout.json"));
  drifted.children = [];
  writeFileSync(join(home, "layouts", "main.json"), JSON.stringify(drifted));
  const result = installHerdrPanels(depsFor(home));
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((warning) => /layout was not made: the layout has no "panel-body" block/.test(warning)), result.warnings.join("\n"));
  assert.equal(existsSync(join(home, "layouts", "mission-control.json")), false);
  assert.equal(read(home, "mods/mission-control-inbox/main.js"), FAKE_MODS[0]?.main);
  assert.equal(parseDaemons(read(home, "mods/mission-control-panels/daemons.json")).daemons.length, 1);
  // The chords would reach a layout that is not there.
  assert.equal(read(home, "keys.json"), fixture("keys.json"));
});

test("when the shipped tab bar drifts no clone, layout or chords are written, and the warning names the anchor", () => {
  const home = shippedHome();
  writeFileSync(join(home, "mods", "sheet-tabs", "main.js"), "export default class Tabs {}\n");
  const result = installHerdrPanels(depsFor(home));
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((warning) => /Inbox and Sessions buttons were not added: cannot find the herdr import line/.test(warning)), result.warnings.join("\n"));
  assert.equal(existsSync(join(home, "mods", "mission-control-tabs")), false);
  assert.equal(existsSync(join(home, "layouts", "mission-control.json")), false);
  assert.equal(existsSync(join(home, "mods", "mission-control-sessions", "main.js")), true);
  assert.equal(read(home, "keys.json"), fixture("keys.json"));
});

test("a missing keys.json is not created: Herdr gives an untouched file its defaults, and ours would hold only the chords", () => {
  const home = shippedHome();
  rmSync(join(home, "keys.json"));
  const result = installHerdrPanels(depsFor(home));
  assert.equal(existsSync(join(home, "keys.json")), false);
  assert.ok(result.warnings.some((warning) => /keys\.json does not exist yet/.test(warning)));
  assert.equal(existsSync(join(home, "layouts", "mission-control.json")), true);
});

test("a labelled install adds a second daemon beside the first and shares the mods and layout", () => {
  const home = shippedHome();
  installHerdrPanels(depsFor(home, { MISSION_PORT: "7317" }));
  const dev = installHerdrPanels(depsFor(home, { MISSION_PORT: "7417", MISSION_HERDR_APP_LABEL: "dev" }, { tokenFile: "/dev/token", boardKey: () => "d".repeat(64) }));
  assert.equal(dev.ok, true);
  assert.deepEqual(parseDaemons(read(home, "mods/mission-control-panels/daemons.json")).daemons.map((daemon) => [daemon.id, daemon.title, daemon.url, daemon.tokenFile]), [
    ["prod", "Mission Control", "http://127.0.0.1:7317", "/prod/token"],
    ["dev", "Mission Control (dev)", "http://127.0.0.1:7417", "/dev/token"],
  ]);
  assert.equal(existsSync(join(home, "layouts", "mission-control-dev.json")), false);
});

test("the earlier board is removed only when its mod's first line says it is ours", () => {
  const home = shippedHome();
  const board = (folder: string, main: string, layout?: string): void => {
    mkdirSync(join(home, "mods", folder), { recursive: true });
    writeFileSync(join(home, "mods", folder, "main.js"), main);
    if (layout) writeFileSync(join(home, "layouts", `${folder}.json`), layout);
  };
  board("mission-control", `${OLD_BOARD_MARK}, docked beside the home Claude Code session.\n`, `{ "block": { "mod": "mission-control" } }`);
  board("mission-control-dev", "// my own mod that happens to be called that\n", `{ "note": "the person's own sidebar" }`);

  installHerdrPanels(depsFor(home));
  assert.equal(existsSync(join(home, "mods", "mission-control")), false, "ours: removed");
  assert.equal(existsSync(join(home, "layouts", "mission-control.json")) && /"id": "root"/.test(read(home, "layouts/mission-control.json")), true, "the new layout took the old sidebar layout's name");

  installHerdrPanels(depsFor(home, { MISSION_HERDR_APP_LABEL: "dev" }));
  assert.equal(read(home, "mods/mission-control-dev/main.js"), "// my own mod that happens to be called that\n", "not ours: kept");
  assert.equal(read(home, "layouts/mission-control-dev.json"), `{ "note": "the person's own sidebar" }`, "not ours: kept");
});

test("the old sidebar layout is removed when it names this daemon's board mod", () => {
  const home = shippedHome();
  writeFileSync(join(home, "layouts", "mission-control-dev.json"), `{\n  "content": { "mod": "mission-control-dev" }\n}\n`);
  installHerdrPanels(depsFor(home, { MISSION_HERDR_APP_LABEL: "dev" }));
  assert.equal(existsSync(join(home, "layouts", "mission-control-dev.json")), false);
});

test("Setup asks to register profiles from a CLI-based install again", () => {
  const home = shippedHome();
  const deps = depsFor(home);
  installHerdrPanels(deps);
  const profiles = join(home, "mods", "mission-control-panels", "daemons.json");
  const previous = JSON.parse(readFileSync(profiles, "utf8"));
  previous.daemons[0].mctl = ["/bin/mctl"];
  delete previous.daemons[0].tokenFile;
  writeFileSync(profiles, JSON.stringify(previous));
  assert.deepEqual(herdrPanelsStatus(deps).problems, ["register the prod daemon again to connect to the daemon"]);
  assert.equal(installHerdrPanels(deps).ok, true);
  assert.equal(herdrPanelsStatus(deps).installed, true);
});

test("the status names what is missing or stale, and is clean after an install", () => {
  const home = shippedHome();
  const deps = depsFor(home);
  const empty = herdrPanelsStatus(deps);
  assert.equal(empty.installed, false);
  assert.ok(empty.problems.some((problem) => /mods missing/.test(problem)));

  // The fake mods stand in for the real four; the real ones are checked by their own tests.
  installHerdrPanels(deps);
  const clean = herdrPanelsStatus(deps);
  assert.deepEqual(clean, { installed: true, path: home, problems: [] });

  writeFileSync(join(home, "mods", "mission-control-tabs", "main.js"), fixture("sheet-tabs.main.js"));
  assert.match(herdrPanelsStatus(deps).problems.join("\n"), /not the patched tab bar/);

  const other = herdrPanelsStatus(depsFor(home, { MISSION_HERDR_APP_LABEL: "dev" }));
  assert.match(other.problems.join("\n"), /does not list the dev daemon/);
});
