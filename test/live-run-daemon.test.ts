import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import test from "node:test";
import { DAEMON_LIVE_DURATION_EXIT_CODE } from "../src/shared/daemon-protocol.ts";
import { tempDir } from "./temp-root.mjs";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";

const home = tempDir("mission-live-duration-");
process.env.MISSION_HOME = home;
const { openDb, closeDb, setAppConfig } = await import("../src/server/db.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
ensureNativeStateLockAddon();

for (const desktopOwned of [false, true]) test(
  `an idle ${desktopOwned ? "desktop-owned" : "standalone"} daemon expires and releases SQLite and state ownership`,
  { timeout: 60_000 },
  async (t) => {
    setAppConfig(APP_CONFIG_ENTRIES.featureFlags, { enableAll: false, overrides: { "live-duration": true } });
    closeDb();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MISSION_HOME: home,
      MISSION_PORT: "0",
      MISSION_LIVE_DURATION: "2s",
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
