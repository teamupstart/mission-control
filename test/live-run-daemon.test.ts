import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DAEMON_LIVE_DURATION_EXIT_CODE, DAEMON_LIVE_DURATION_REFUSED_EXIT_CODE } from "../src/shared/daemon-protocol.ts";
import { tempDir } from "./temp-root.mjs";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";

const home = tempDir("mission-live-duration-");
process.env.MISSION_HOME = home;
const { openDb, closeDb, setAppConfig } = await import("../src/server/db.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
ensureNativeStateLockAddon();

async function startTimedDaemon(t: TestContext, desktopOwned = false, duration = "2s") {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MISSION_HOME: home,
    MISSION_PORT: "0",
    MISSION_LIVE_DURATION: duration,
    MISSION_POLL_MS: "0",
    MISSION_WORKSPACE_DIRS: join(home, "empty-workspace"),
    MISSION_SCOUT_RECONCILE_MS: "0",
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.MISSION_TEST_STATE;
  const parentPort = "import { EventEmitter } from 'node:events'; process.parentPort = new EventEmitter();";
  const preload = desktopOwned ? ["--import", `data:text/javascript,${encodeURIComponent(parentPort)}`] : [];
  const child = spawn(process.execPath, [...preload, "--import", "tsx", "src/server/index.ts"], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); });
  let output = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { output += String(chunk); });
  const [code, signal] = await once(child, "close");
  assert.equal(signal, null, output);
  return { code, output };
}

for (const desktopOwned of [false, true]) test(
  `an idle ${desktopOwned ? "desktop-owned" : "standalone"} daemon expires and releases SQLite and state ownership`,
  { timeout: 60_000 },
  async (t) => {
    setAppConfig(APP_CONFIG_ENTRIES.featureFlags, { enableAll: false, overrides: { "live-duration": true } });
    closeDb();
    const { code, output } = await startTimedDaemon(t, desktopOwned);
    assert.equal(code, desktopOwned ? DAEMON_LIVE_DURATION_EXIT_CODE : 0, output);
    assert.match(output, /live duration expired; draining/);
    assert.match(output, /shutdown finished/);
    const { acquireStateOwnership } = await import("../src/server/state-ownership.ts");
    const ownership = acquireStateOwnership();
    try {
      assert.equal(openDb().prepare("PRAGMA quick_check").get()?.quick_check, "ok");
    } finally {
      closeDb();
      ownership.release();
    }
  },
);

for (const { enableAll, desktopOwned } of [
  { enableAll: false, desktopOwned: false },
  { enableAll: true, desktopOwned: false },
  { enableAll: true, desktopOwned: true },
]) test(
  `a configured duration refuses startup with the preview disabled (Enable all: ${enableAll}, desktop-owned: ${desktopOwned})`,
  { timeout: 60_000 },
  async (t) => {
    setAppConfig(APP_CONFIG_ENTRIES.featureFlags, { enableAll, overrides: {} });
    closeDb();
    const { code, output } = await startTimedDaemon(t, desktopOwned);
    assert.equal(code, desktopOwned ? DAEMON_LIVE_DURATION_REFUSED_EXIT_CODE : 1, output);
    assert.match(output, /Enable the Timed live runs preview before configuring MISSION_LIVE_DURATION/);
    assert.doesNotMatch(output, /\[mission-control\] listening on/);
  },
);

test("invalid duration syntax refuses startup in both daemon launch modes", { timeout: 60_000 }, async (t) => {
  for (const desktopOwned of [false, true]) {
    const { code, output } = await startTimedDaemon(t, desktopOwned, "invalid");
    assert.equal(code, desktopOwned ? DAEMON_LIVE_DURATION_REFUSED_EXIT_CODE : 1, output);
    assert.match(output, /MISSION_LIVE_DURATION must use h\/m\/s units/);
    assert.doesNotMatch(output, /\[mission-control\] listening on/);
  }
});
