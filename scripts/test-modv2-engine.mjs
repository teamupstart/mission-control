// Runs modv2's engine-level tests (`src/modv2/engine-tests/`) with `claude plugin test`, the engine's
// own runner, which mounts the banner on each surface as Claude Code draws it. It builds the mod,
// copies the bundle and the tests into a temporary folder, and runs them there, so the shipped build
// never carries a test. Skips with a message when the `claude` CLI is not installed. Not part of
// `npm test`: CI has no `claude`.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

if (spawnSync("claude", ["--version"], { stdio: "ignore" }).status !== 0) {
  console.log("[test:modv2] claude is not installed; skipping claude plugin test");
  process.exit(0);
}
const build = spawnSync(process.execPath, ["--import", "tsx", "scripts/build-modv2.ts"], { stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);

const out = mkdtempSync(join(tmpdir(), "mission-modv2-engine-"));
try {
  const pluginDir = join(out, "mission-controller");
  cpSync(resolve("dist/modv2/mission-controller"), pluginDir, { recursive: true });
  const testsDir = resolve("src/modv2/engine-tests");
  for (const name of readdirSync(testsDir)) cpSync(join(testsDir, name), join(pluginDir, name));
  const run = spawnSync("claude", ["plugin", "test", pluginDir], { stdio: "inherit" });
  process.exitCode = run.status ?? 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
