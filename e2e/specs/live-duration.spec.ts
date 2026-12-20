import { renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, expect, waitForSeededFlags } from "../fixtures/test.ts";

test.use({ daemonEnv: { MISSION_PI_EXTENSION: resolve("dist/pi-integration/extension.js") } });

test("an untimed startup has no Timed live runs switch", async ({ dashboard: page, daemon }) => {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flags = page.getByRole("region", { name: "Feature flags", exact: true });
  await flags.getByRole("textbox", { name: "Filter feature flags" }).fill("Timed live runs");
  await expect(flags.getByText("No feature flags match your filter.", { exact: true })).toBeVisible();
  await expect(flags.getByRole("button", { name: /^Timed live runs:/ })).toHaveCount(0);
  const health = await page.request.get(`${daemon.baseURL}/api/health`);
  expect((await health.json()).liveRun).toBe("unbounded");
});

test("dispatch during drain explains the refusal and can still save to backlog", async ({ dashboard: page, daemon }) => {
  const installed = await page.request.post(`${daemon.baseURL}/api/setup/install`, { data: { id: "pi-integration" } });
  expect(installed.ok(), await installed.text()).toBe(true);
  const runtime = await page.request.put(`${daemon.baseURL}/api/harnesses/config`, { data: { sessionRuntime: { pi: "sdk" } } });
  expect(runtime.ok(), await runtime.text()).toBe(true);
  await daemon.shutdown();
  // The window counts from process start, so a fixed short one spends most of itself on a slow
  // boot and can expire before the run below has started. Open a long window and end it on cue.
  await daemon.restart({
    MISSION_LIVE_DURATION: "1h",
    NODE_OPTIONS: "--import=" + new URL("../fixtures/daemon-uptime-step.mjs", import.meta.url).href,
  });
  const activeTitle = "Hold the live run open";
  const active = await page.request.post(`${daemon.baseURL}/api/tasks`, {
    data: { repoRoot: daemon.repo, title: activeTitle, intent: "Work SLOWLY", kind: "ship", agent: "pi", workflowId: null },
  });
  expect(active.ok(), await active.text()).toBe(true);
  await expect.poll(async () => {
    const sessions = await page.request.get(`${daemon.baseURL}/api/sessions`);
    return (await sessions.json()).some((session: { state: string }) => session.state === "working");
  }).toBe(true);
  // The run is still admitting work, so the drain below has a working session in flight.
  const live = await page.request.get(`${daemon.baseURL}/api/health`);
  expect((await live.json()).liveRun, "the live duration expired before the Pi session started working").toBe("live");
  // Keep the dashboard open and observe the successor's session over SSE. Check the
  // toolbar too, because applying the fixture's stored flags can move Dispatch.
  await expect(page.getByRole("button", { name: activeTitle, exact: true })).toBeVisible();
  await waitForSeededFlags(page);
  await expect(page.getByRole("button", { name: "Achievements", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill("Save this task for the next startup");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  // Publish by rename: the daemon switches clocks the first time the marker exists, and a
  // half-written file would read as a step of 0 and leave the window open for the whole hour.
  const step = join(daemon.home, "step-daemon-uptime.tmp");
  writeFileSync(step, String(60 * 60 * 1000));
  renameSync(step, join(daemon.home, "step-daemon-uptime"));
  await expect.poll(async () => {
    const health = await page.request.get(`${daemon.baseURL}/api/health`);
    return (await health.json()).liveRun;
  }, { timeout: 35_000 }).toBe("draining");

  const response = page.waitForResponse(result => result.request().method() === "POST" && new URL(result.url()).pathname === "/api/tasks");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  expect((await response).status()).toBe(409);
  await expect(dialog.getByText(/Mission Control is draining.*Use Add to backlog/)).toBeVisible();
  const backlog = page.waitForResponse(result => result.request().method() === "POST" && new URL(result.url()).pathname === "/api/tasks");
  await dialog.getByRole("button", { name: "Add to backlog" }).click();
  expect((await (await backlog).json()).status).toBe("backlog");
  await expect(dialog).toBeHidden();
});
