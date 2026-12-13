import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Session } from "../../src/shared/types.ts";
import { expect, test } from "../fixtures/test.ts";

// Script only the host process/terminal inventory. Keep the real discovery timer,
// task dispatcher, SDK supervisor, filesystem, registry and HTTP server.
test.use({ daemonEnv: {
  MC_E2E_TERMINAL_BOUNDARY: "1",
  MISSION_POLL_MS: "1500",
  MISSION_PI_EXTENSION: resolve("dist/pi-integration/extension.js"),
} });

test("daemon serves health during a stalled discovery read with 24 live SDK sessions", async ({ daemon, request }) => {
  test.skip(process.platform === "win32", "uses a POSIX FIFO to control checkout I/O latency");
  test.setTimeout(180_000);
  const url = daemon.baseURL;
  const installed = await request.post(url + "/api/setup/install", { data: { id: "pi-integration" } });
  expect(installed.ok(), await installed.text()).toBe(true);
  const configured = await request.put(url + "/api/harnesses/config", { data: { sessionRuntime: { pi: "sdk" } } });
  expect(configured.ok(), await configured.text()).toBe(true);
  // SLOWLY holds each fake Pi turn open. All 24 real SDK sessions can be working
  // simultaneously without starting 24 agent subprocesses or calling a provider.
  for (let i = 0; i < 24; i++) {
    const title = `Discovery workload ${i}`;
    const filed = await request.post(url + "/api/tasks", {
      data: { title, intent: `Work SLOWLY on ${title}`, repoRoot: daemon.repo, agent: "pi",
        model: "amazon-bedrock/deepseek.v3.2", runtime: "sdk", workflowId: null },
    });
    expect(filed.ok(), await filed.text()).toBe(true);
  }

  const live = async (): Promise<Session[]> => {
    const response = await request.get(url + "/api/sessions");
    expect(response.ok()).toBe(true);
    return ((await response.json()) as Session[]).filter(s => s.runtime === "sdk" && s.agent === "pi" && s.state === "working");
  };
  await expect.poll(async () => (await live()).length, { timeout: 90_000 }).toBe(24);
  const sessions = await live();
  expect(new Set(sessions.map(s => s.cwd)).size).toBe(24);
  const target = sessions[0]!;
  const cwd = target.cwd!;
  const admin = execFileSync("git", ["-C", cwd, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
  // Change only the disposable daemon's worktree. Keep its actual HEAD available
  // for every subsequent reader once the discovery read has acquired the pipe.
  const inside = relative(daemon.home, admin);
  expect(inside.startsWith("..") || isAbsolute(inside)).toBe(false);
  const head = join(admin, "HEAD");
  const saved = join(admin, "HEAD.before-stall");
  const pipe = join(admin, "HEAD.fifo");
  execFileSync("mkfifo", [pipe]);
  writeFileSync(saved, readFileSync(head));
  renameSync(pipe, head);
  let writer: number | undefined;
  const waitMs = 6000;
  try {
    await expect.poll(() => {
      try {
        writer = openSync(head, constants.O_WRONLY | constants.O_NONBLOCK);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENXIO") throw error;
        return false;
      }
    }, { intervals: [25] }).toBe(true);
    renameSync(saved, head);
    const started = performance.now();
    const probe = request.get(url + "/api/health", { timeout: 20_000 }).then(response => ({
      status: response.status(), elapsedMs: Math.round(performance.now() - started),
    }));
    await delay(waitMs);
    writeFileSync(writer!, "ref: refs/heads/discovery-stall-probe\n");
    closeSync(writer!);
    writer = undefined;
    const health = await probe;
    console.log(`Working SDK sessions=${sessions.length}, delayed HEAD=${waitMs}ms, health HTTP ${health.status} in ${health.elapsedMs}ms`);
    // Only the FIFO returned this value, so the reader really was the driver refresh.
    await expect.poll(async () => (await live()).find(s => s.id === target.id)?.gitBranch,
      { intervals: [25] }).toBe("discovery-stall-probe");
    expect(health.status).toBe(200);
    expect(health.elapsedMs).toBeLessThan(1000);
  } finally {
    if (writer !== undefined) closeSync(writer);
    // A timeout before a reader connected leaves the FIFO installed.
    if (existsSync(saved)) renameSync(saved, head);
  }
});
