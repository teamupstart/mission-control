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
const { openDb, closeDb } = await import("../src/server/db.ts");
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
  const closed = once(child, "close");
  t.after(async () => {
    // Only failure/timeout can leave a child here. Its graceful shutdown is what the test
    // exercises, so do not ask a stuck shutdown path to clean up the failed test.
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed.catch(() => {}); // A spawn failure is already reported by the main wait.
  });
  let output = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { output += String(chunk); });
  const [code, signal] = await closed;
  assert.equal(signal, null, output);
  return { code, output };
}

for (const desktopOwned of [false, true]) test(
  `an idle ${desktopOwned ? "desktop-owned" : "standalone"} daemon expires and releases SQLite and state ownership`,
  { timeout: 60_000 },
  async (t) => {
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

test("invalid duration syntax refuses startup in both daemon launch modes", { timeout: 60_000 }, async (t) => {
  for (const desktopOwned of [false, true]) {
    const { code, output } = await startTimedDaemon(t, desktopOwned, "invalid");
    assert.equal(code, desktopOwned ? DAEMON_LIVE_DURATION_REFUSED_EXIT_CODE : 1, output);
    assert.match(output, /MISSION_LIVE_DURATION must use h\/m\/s units/);
    assert.doesNotMatch(output, /\[mission-control\] listening on/);
  }
});
