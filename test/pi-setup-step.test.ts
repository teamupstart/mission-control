import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { checkPi, findPi, run } from "../src/cli/setup-steps/pi.ts";
import type { SetupDeps } from "../src/cli/setup-steps/context.ts";
import { tempDir } from "./temp-root.mjs";

// The `pi` step of `mctl setup`: the pi-headless flag and the Pi integration, through the daemon.

interface Daemon {
  flags: Record<string, boolean>;
  ready: boolean;
  installAnswer: { status: number; body: unknown };
  calls: string[];
}

function daemon(over: Partial<Daemon> = {}): Daemon {
  return { flags: {}, ready: false, installAnswer: { status: 200, body: { ok: true, detail: "Pi integration installed. Start a fresh Pi session to load it." } }, calls: [], ...over };
}

function depsFor(d: Daemon, over: Partial<SetupDeps> = {}): Partial<SetupDeps> {
  const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
  return {
    env: { MISSION_API_TOKEN: "t", MISSION_PORT: "7417", HOME: "/home/me" },
    stateDir: "/state",
    findPi: () => "/usr/local/bin/pi",
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      d.calls.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/health") return reply(200, { service: "mission-control" });
      if (path === "/api/feature-flags" && init?.method === "PUT") {
        const intent = JSON.parse(init.body!) as { id: string; enabled: boolean };
        d.flags[intent.id] = intent.enabled;
      }
      if (path === "/api/feature-flags") return reply(200, { config: { enableAll: false, overrides: d.flags } });
      if (path === "/api/environment/checks") return reply(200, { checks: [{ id: "pi-extension", ready: d.ready, warning: d.ready ? null : "The Pi integration is enabled, but the link is missing." }] });
      if (path === "/api/setup/install") return reply(d.installAnswer.status, d.installAnswer.body);
      return reply(404, {});
    },
    ...over,
  };
}

test("without Pi the step changes nothing and says how to point at it", async () => {
  const d = daemon();
  const result = await run({ live: false, deps: depsFor(d, { findPi: () => null }) });
  assert.equal(result.status, "skipped");
  assert.match(result.message, /Pi was not found \(set MISSION_PI_BIN or put pi on PATH\)/);
  assert.deepEqual(d.calls, []);
  assert.deepEqual(await checkPi({ ...depsFor(d, { findPi: () => null }) } as SetupDeps), [], "doctor reports nothing for a machine without Pi");
});

test("the step turns pi-headless on and installs the integration through the daemon's Setup action", async () => {
  const d = daemon();
  const result = await run({ live: false, deps: depsFor(d) });
  assert.equal(result.status, "ok", result.message);
  assert.equal(d.flags["pi-headless"], true);
  assert.ok(d.calls.includes("POST /api/setup/install"));
  assert.match(result.message, /^Pi headless mode is on; Pi integration installed/);
});

test("an integration already installed is left alone, and a second run changes nothing", async () => {
  const d = daemon({ ready: true, flags: { "pi-headless": true } });
  const result = await run({ live: false, deps: depsFor(d) });
  assert.equal(result.message, "Pi headless mode is on; the Pi integration is already installed");
  assert.equal(d.calls.filter((call) => call.startsWith("PUT") || call.startsWith("POST")).length, 0);
});

test("a foreign Pi extension entry is refused and reported, not replaced", async () => {
  const d = daemon({ installAnswer: { status: 409, body: { ok: false, detail: "The Pi extension entry isn't ours to replace. Move the foreign entry before installing from Setup." } } });
  const result = await run({ live: false, deps: depsFor(d) });
  assert.equal(result.status, "failed");
  assert.match(result.message, /the Pi integration was not installed: The Pi extension entry isn't ours to replace/);
});

test("--off turns pi-headless off even without Pi, and leaves the integration installed", async () => {
  const d = daemon({ flags: { "pi-headless": true } });
  const result = await run({ live: false, off: true, deps: depsFor(d, { findPi: () => null }) });
  assert.equal(result.message, "Pi headless mode is off; the Pi integration was left installed");
  assert.equal(d.flags["pi-headless"], false);
  assert.equal(d.calls.includes("POST /api/setup/install"), false);
});

test("the dev stack's extension is checked in place and nothing is installed", async () => {
  const dir = tempDir("pi-setup-step-");
  const built = join(dir, "extension.js");
  const d = daemon();
  const missing = await run({ live: false, deps: depsFor(d, { devPiExtension: built }) });
  assert.equal(missing.status, "failed");
  assert.match(missing.message, /Run `npm run build:pi-extension`/);
  writeFileSync(built, "export default () => {};\n");
  const ok = await run({ live: false, deps: depsFor(d, { devPiExtension: built }) });
  assert.equal(ok.status, "ok");
  assert.match(ok.message, /nothing was installed$/);
  assert.equal(d.calls.includes("POST /api/setup/install"), false);
  const checks = await checkPi(depsFor(d, { devPiExtension: built }) as SetupDeps);
  assert.deepEqual(checks.map((c) => [c.name, c.status]), [["pi-flag", "ok"], ["pi-dev", "ok"]]);
});

test("doctor reports the flag and the integration where Pi runs", async () => {
  const d = daemon();
  const checks = await checkPi(depsFor(d) as SetupDeps);
  assert.deepEqual(checks.map((c) => [c.name, c.status]), [["pi-flag", "fail"], ["pi-extension", "fail"]]);
  assert.match(checks[1]!.message, /link is missing/);
});

test("findPi takes MISSION_PI_BIN first, then PATH", () => {
  assert.equal(findPi({ MISSION_PI_BIN: "/opt/pi" }), "/opt/pi");
  assert.equal(findPi({ PATH: "" }), null);
});
