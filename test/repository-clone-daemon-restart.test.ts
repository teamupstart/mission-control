// A real daemon, started twice on one state directory. The first start is an untouched install
// (cloning on by default); the operator switches the flag off through the HTTP API; the second
// start must come up with cloning still off. Nothing here is carried over in memory: each daemon
// is its own process reading the state database the earlier one wrote.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { tempDirAsync } from "./temp-root.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const BOOT_TIMEOUT_MS = 40_000;
ensureNativeStateLockAddon();

async function freeLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

interface Daemon { port: number; child: ChildProcess; output: () => string; stop: () => Promise<void> }

async function startDaemon(fixtureRoot: string, fakeBin: string): Promise<Daemon> {
  const port = await freeLoopbackPort();
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["NODE_TEST_CONTEXT", "MISSION_TEST_STATE", "HARNESS_HOME", "FLEET_HOME", "MISSION_HOME"]) delete env[key];
  Object.assign(env, {
    HOME: fixtureRoot,
    CODEX_HOME: join(fixtureRoot, ".codex"),
    MISSION_HOME: join(fixtureRoot, "state"),
    MISSION_PORT: String(port),
    MISSION_WEB_DIR: join(fixtureRoot, "missing-web"),
    MISSION_WORKSPACE_DIRS: join(fixtureRoot, "workspace"),
    MISSION_POLL_MS: "0",
    MISSION_WORKTREE_SWEEP_MS: "0",
    MISSION_CLAUDE_BIN: fakeBin,
    MISSION_CODEX_BIN: fakeBin,
    MISSION_PI_BIN: fakeBin,
    MISSION_GH_BIN: fakeBin,
    MISSION_KEEP_AWAKE_BIN: fakeBin,
    MISSION_CONDUCTOR_BIN: fakeBin,
    AI_CONDUCTOR_REGISTRY: join(fixtureRoot, "conductor-registry.json"),
    MISSION_PRODUCT_ISSUES_REPO: "example/repository-clone-restart-test",
    ANTHROPIC_API_KEY: "",
    OPENAI_API_KEY: "",
  });
  const child = spawn(process.execPath, ["--import", "tsx", "src/server/index.ts"], {
    cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  try {
    for (;;) {
      assert.equal(child.exitCode, null, `daemon exited before startup\n${output}`);
      const ok = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false);
      if (ok) break;
      assert.ok(Date.now() <= deadline, `daemon did not answer /api/health within ${BOOT_TIMEOUT_MS}ms\n${output}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } catch (error) {
    // The caller has no handle yet, so a daemon that never came up is stopped here, not orphaned.
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    throw error;
  }
  return {
    port,
    child,
    output: () => output,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      await exited;
      clearTimeout(timer);
    },
  };
}

const CLONE_ROUTES = ["/api/repos/clone/config", "/api/repos/clones", "/api/github/repositories"];

test("a stored repository-clone off choice is still off after the daemon is restarted", { timeout: 4 * BOOT_TIMEOUT_MS }, async () => {
  const fixtureRoot = await tempDirAsync("mission-clone-restart-");
  const fakeBin = join(fixtureRoot, "fake-external.mjs");
  await writeFile(fakeBin, "#!/usr/bin/env node\nif (process.argv.includes('--version')) console.log('0.0.0-test');\n");
  await chmod(fakeBin, 0o700);
  const call = (daemon: Daemon, path: string, init?: RequestInit) =>
    fetch(`http://127.0.0.1:${daemon.port}${path}`, init);
  try {
    const first = await startDaemon(fixtureRoot, fakeBin);
    try {
      // Untouched: the config route answers.
      assert.equal((await call(first, "/api/repos/clone/config")).status, 200, first.output());
      const off = await call(first, "/api/feature-flags", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "flag", id: "repository-clone", enabled: false }),
      });
      assert.equal(off.status, 200, await off.text());
      assert.equal((await call(first, "/api/repos/clone/config")).status, 404);
    } finally {
      await first.stop();
    }

    const second = await startDaemon(fixtureRoot, fakeBin);
    try {
      const config = await (await call(second, "/api/feature-flags")).json() as { config?: { overrides?: Record<string, boolean> } };
      assert.equal(config.config?.overrides?.["repository-clone"], false, "the stored choice was read");
      for (const path of CLONE_ROUTES) {
        const response = await call(second, path);
        assert.equal(response.status, 404, `${path}\n${second.output()}`);
        assert.deepEqual(await response.json(), { error: "This feature is disabled.", feature: "repository-clone" }, path);
      }
    } finally {
      await second.stop();
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});
