import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { tempDir } from "./temp-root.mjs";

const fixture = (name: string): string => readFileSync(join(import.meta.dirname, "fixtures", "herdr-app", name), "utf8");
const script = join(import.meta.dirname, "..", "scripts", "install-herdr-panels.ts");

/** A Herdr app home as the app ships it, in a scratch folder: the real one is never read. */
function shippedHome(): string {
  const home = tempDir("herdr-install-script-home-");
  for (const dir of ["layouts", "mods/sheet-tabs"]) mkdirSync(join(home, dir), { recursive: true });
  writeFileSync(join(home, "layouts", "main.json"), fixture("main.layout.json"));
  writeFileSync(join(home, "mods", "sheet-tabs", "main.js"), fixture("sheet-tabs.main.js"));
  writeFileSync(join(home, "keys.json"), fixture("keys.json"));
  return home;
}

function run(appHome: string, missionHome: string, options: { port?: string; label?: string } = {}) {
  return spawnSync(process.execPath, ["--import", "tsx", script], {
    encoding: "utf8",
    env: {
      ...process.env,
      HERDR_APP_HOME: appHome,
      MISSION_HOME: missionHome,
      MISSION_PORT: options.port,
      MISSION_HERDR_APP_LABEL: options.label,
      MISSION_MCTL_BIN: "/nonexistent/mctl",
    },
  });
}

test("npm run herdr:install adds the panels and layout to the Herdr app home it is pointed at", () => {
  const appHome = shippedHome();
  const missionHome = tempDir("herdr-install-script-state-");
  const first = run(appHome, missionHome);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /layout\.switch/);
  assert.ok(existsSync(join(appHome, "layouts", "mission-control.json")));
  assert.ok(existsSync(join(appHome, "mods", "mission-control-inbox", "main.js")));
  assert.match(readFileSync(join(missionHome, "herdr-board.key"), "utf8").trim(), /^[0-9a-f]{64}$/);
  assert.equal(readFileSync(join(appHome, "layouts", "main.json"), "utf8"), fixture("main.layout.json"), "the shipped layout is untouched");

  const again = run(appHome, missionHome);
  assert.equal(again.status, 0, again.stderr);
});

test("a Herdr app home with no shipped layout still gets the mods, and the script says what it could not finish", () => {
  const appHome = tempDir("herdr-install-script-empty-");
  const result = run(appHome, tempDir("herdr-install-script-state-"));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /warning:/);
  assert.ok(existsSync(join(appHome, "mods", "mission-control-inbox", "main.js")));
  assert.equal(existsSync(join(appHome, "layouts", "mission-control.json")), false);
});

test("Setup registers separate daemon addresses and token files without running mctl", () => {
  const appHome = shippedHome();
  const prodHome = tempDir("herdr-install-prod-");
  const devHome = tempDir("herdr-install-dev-");
  const prod = run(appHome, prodHome, { port: "7317" });
  assert.equal(prod.status, 0, prod.stderr);
  const dev = run(appHome, devHome, { port: "7417", label: "dev" });
  assert.equal(dev.status, 0, dev.stderr);

  const { daemons } = JSON.parse(readFileSync(join(appHome, "mods", "mission-control-panels", "daemons.json"), "utf8")) as {
    daemons: Array<{ id: string; url: string; tokenFile: string; mctl?: unknown }>;
  };
  assert.deepEqual(daemons.map(({ id, url, tokenFile, mctl }) => [id, url, tokenFile, mctl]), [
    ["prod", "http://127.0.0.1:7317", join(prodHome, "token"), undefined],
    ["dev", "http://127.0.0.1:7417", join(devHome, "token"), undefined],
  ]);
});
