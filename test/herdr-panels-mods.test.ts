import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { panelMods } from "../src/server/herdr-panels/mods.ts";
import { PANEL_MODS } from "../src/server/herdr-panels/names.ts";
import { SHARED_JS } from "../src/server/herdr-panels/source-shared.ts";
import { tempDir } from "./temp-root.mjs";

test("there are five panel mods, named from names.ts, each a place-none mod with its own main.js", () => {
  const mods = panelMods();
  assert.deepEqual(mods.map((m) => m.name), [PANEL_MODS.inbox, PANEL_MODS.sessions, PANEL_MODS.status, PANEL_MODS.newTask, PANEL_MODS.workflow]);
  for (const mod of mods) {
    const parsed = JSON.parse(mod.modJson);
    assert.equal(parsed.place, "none", `${mod.name} is placed only where a layout puts it`);
    assert.equal(typeof parsed.title, "string");
    assert.ok(mod.modJson.endsWith("\n"));
    assert.match(mod.main, /^\/\/ .*\n/, "it opens with a comment saying what it is");
  }
  assert.equal(JSON.parse(mods[0]!.modJson).focusable, true, "the Inbox's keys can be given the keyboard");
});

test("every main.js is plain JavaScript that parses as a module, with no backticks or template placeholders", () => {
  for (const mod of panelMods()) {
    assert.equal(mod.main.includes("`"), false, `${mod.name}: no backticks, so the source can sit in a raw string`);
    assert.equal(mod.main.includes("${"), false, `${mod.name}: no template placeholders`);
    const imports = mod.main.match(/^import .*$/gm) ?? [];
    assert.ok(imports.some((line) => line.includes('from "herdr"')), `${mod.name} imports the herdr module`);
    assert.ok(imports.every((line) => /from "(gpui-kit|gpui-base|herdr)";$/.test(line)), `${mod.name} imports only the app's own modules`);
    assert.equal(mod.main.match(/export default class/g)?.length, 1, `${mod.name} default-exports one class`);
    const body = mod.main.replace(/^import .*$/gm, "").replace("export default class", "class");
    assert.doesNotThrow(() => new Function(body), `${mod.name} parses`);
  }
  assert.equal(SHARED_JS.includes("`"), false);
});

test("every main.js parses as the ES module the app loads, so a helper declared twice is caught here", () => {
  // `new Function` is sloppy script, where a second `function toneColor` silently wins; the app
  // loads a mod as a module, where it is a syntax error and the panel does not load at all.
  const dir = tempDir("herdr-mod-parse-");
  for (const mod of panelMods()) {
    const file = join(dir, `${mod.name}.mjs`);
    writeFileSync(file, mod.main);
    const checked = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    assert.equal(checked.status, 0, `${mod.name} parses as a module: ${checked.stderr}`);
  }
});

test("the mods carry the names the installer and the tab bar use", () => {
  const status = panelMods().find((m) => m.name === PANEL_MODS.status)!;
  for (const mod of panelMods()) {
    assert.ok(mod.main.includes('"mission-control.tree"'), mod.name);
    assert.ok(mod.main.includes('"mods/mission-control-panels/daemon.json"'), mod.name);
    assert.ok(mod.main.includes('"mission-control-new-task"'), mod.name);
  }
  // The Status mod runs the commands the tab bar's Inbox and Sessions buttons run.
  assert.ok(status.main.includes('run("layout.select", { stack: "panel-body", child: child })'));
  assert.ok(status.main.includes('this.openPanel("inbox")'));
  assert.ok(status.main.includes('"sessions")'));
  assert.ok(status.main.includes('run("layout.show", { id: "panel" })'));
});

function herdrApp(): string | null {
  const candidates = [process.env.HERDR_APP_BIN, join(process.env.HOME ?? "", ".local", "bin", "herdr-app")].filter((p): p is string => Boolean(p));
  return candidates.find((path) => existsSync(path)) ?? null;
}

test("herdr-app check loads and renders every generated mod", (t) => {
  const binary = herdrApp();
  if (!binary) {
    t.skip("herdr-app is not installed here (set HERDR_APP_BIN to run `herdr-app check`)");
    return;
  }
  const home = tempDir("herdr-panels-check-");
  for (const mod of panelMods()) {
    const dir = join(home, "mods", mod.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "mod.json"), mod.modJson);
    writeFileSync(join(dir, "main.js"), mod.main);
    // A private app home, so the check never reads the person's own.
    const result: SpawnSyncReturns<string> = spawnSync(binary, ["check", dir], { env: { ...process.env, HERDR_APP_HOME: home }, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, `${mod.name}: ${result.stdout}${result.stderr}`);
  }
});
