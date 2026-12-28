import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { command as setup } from "../src/cli/commands/setup.ts";
import { command as service } from "../src/cli/commands/service.ts";
import { tempDir } from "./temp-root.mjs";

// The background service is opt-in. The headless-mode flag, `mctl setup` without --service, the headless
// setup routes and the app's own start never register one. Only these explicit entry points may.
const EXPLICIT = new Set([
  "src/cli/commands/setup.ts", // mctl setup --service --yes
  "src/cli/commands/service.ts", // mctl service install --yes
  "src/server/background-service-routes.ts", // Settings > Background service, body needs consent: true
  "src/web/components/BackgroundServicePanel.tsx", // the panel's consent dialog confirm button
]);

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.(ts|tsx|mjs)$/.test(name)) out.push(path);
  }
  return out;
}

test("only the explicit entry points can call the service installer", () => {
  const root = join(import.meta.dirname, "..");
  const callers = sources(join(root, "src")).concat(sources(join(root, "scripts")))
    .map((path) => relative(root, path))
    .filter((path) => readFileSync(join(root, path), "utf8").match(/\b(?:installBackgroundService|installService|installFromCli)\s*\(/))
    // The definitions themselves.
    .filter((path) => path !== "src/main/background-service.ts" && path !== "scripts/launchd-service.mjs");
  assert.deepEqual(callers.sort(), [...EXPLICIT].sort());
});

test("the headless flag, its setup routes and the headless mod stage never install a service", () => {
  const root = join(import.meta.dirname, "..");
  for (const file of ["src/server/headless-setup.ts", "src/server/feature-flags/index.ts", "src/main/headless-mod-stage.ts", "src/cli/setup-steps/flag.ts", "src/cli/setup-steps/run.ts"]) {
    const text = readFileSync(join(root, file), "utf8");
    assert.doesNotMatch(text, /launchd-service|installService|installBackgroundService|installFromCli/, file);
  }
});

test("without --yes, neither mctl service install nor mctl setup --service writes a LaunchAgent", async () => {
  const home = tempDir("mission-service-optin-");
  const io = { stdout: () => {}, stderr: () => {}, env: { HOME: home }, cwd: "/", stdinIsTty: false };
  assert.equal(await service.run(["install"], io), 1);
  assert.equal(await setup.run(["--service"], io), 1);
  assert.equal(existsSync(join(home, "Library", "LaunchAgents")), false);
});
