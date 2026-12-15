import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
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

function run(appHome: string, missionHome: string, options: { port?: string; label?: string; outdated?: boolean; binDir?: string } = {}) {
  const binDir = options.binDir ?? join(missionHome, "installed CLI");
  mkdirSync(binDir, { recursive: true });
  const mctl = join(binDir, "mctl");
  const shell = join(missionHome, "login-shell");
  writeFileSync(shell, '#!/bin/sh\nprintf \'__MISSION_PATH__%s__MISSION_PATH__\' "$PATH"\n', { mode: 0o700 });
  const help = options.outdated ? 'echo "mctl: unknown command herdr" >&2; exit 2' : 'echo "usage: mctl herdr tree [--since <seq>]"';
  writeFileSync(mctl, [
    "#!/bin/sh",
    'if [ "$1" = herdr ] && [ "$2" = --help ]; then',
    `  ${help}`,
    "  exit 0",
    "fi",
    'printf "%s\\n" "$MISSION_PORT" "$MISSION_HOME" "${MISSION_API_TOKEN-unset}" "${MISSION_API_TOKEN_FILE-unset}"',
    "",
  ].join("\n"), { mode: 0o700 });
  return spawnSync(process.execPath, ["--import", "tsx", script], {
    encoding: "utf8",
    env: {
      ...process.env,
      HERDR_APP_HOME: appHome,
      MISSION_HOME: missionHome,
      MISSION_PORT: options.port,
      MISSION_HERDR_APP_LABEL: options.label,
      MISSION_MCTL_BIN: undefined,
      SHELL: shell,
      PATH: binDir + delimiter + process.env.PATH,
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

test("the registered command uses PATH's installed mctl with the selected daemon's port and state", () => {
  const appHome = shippedHome();
  const prodHome = tempDir("herdr-install-prod-");
  const devHome = tempDir("herdr-install-dev-");
  const binDir = join(prodHome, "installed CLI");
  const prod = run(appHome, prodHome, { port: "7317", binDir });
  assert.equal(prod.status, 0, prod.stderr);
  const dev = run(appHome, devHome, { port: "7417", label: "dev", binDir });
  assert.equal(dev.status, 0, dev.stderr);

  const { daemons } = JSON.parse(readFileSync(join(appHome, "mods", "mission-control-panels", "daemons.json"), "utf8")) as {
    daemons: Array<{ id: string; mctl: [string, ...string[]]; transport: string }>;
  };
  assert.deepEqual(daemons.map(({ id }) => id), ["prod", "dev"]);
  for (const [index, stateHome, port] of [[0, prodHome, "7317"], [1, devHome, "7417"]] as const) {
    const { mctl: [command, ...args], transport } = daemons[index]!;
    assert.equal(transport, "installed-mctl");
    assert.equal(args.at(-1), join(binDir, "mctl"));
    const output = execFileSync(command, [...args, "status", "--json"], {
      encoding: "utf8",
      env: { ...process.env, PATH: "/usr/bin:/bin", MISSION_PORT: "9999", MISSION_HOME: "/different/state", MISSION_API_TOKEN: "parent-token", MISSION_API_TOKEN_FILE: "/different/token" },
    });
    assert.deepEqual(output.trimEnd().split("\n"), [port, stateHome, "unset", "unset"]);
  }
});

test("an installed CLI without Herdr commands is reported before any files are changed", () => {
  const appHome = shippedHome();
  const missionHome = tempDir("herdr-install-old-cli-");
  const result = run(appHome, missionHome, { outdated: true });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Update Mission Control/);
  assert.equal(existsSync(join(appHome, "mods", "mission-control-panels")), false);
  assert.equal(existsSync(join(missionHome, "herdr-board.key")), false);
});
