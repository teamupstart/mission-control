import { resolve } from "node:path";
import { test, expect } from "../fixtures/test.ts";

test.use({ daemonEnv: { MISSION_PI_EXTENSION: resolve("dist/pi-integration/extension.js") } });

test("Timed live runs is an operator preview that persists and updates peer windows", async ({ dashboard: page, context, daemon }) => {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const peer = await context.newPage();
  await peer.goto(page.url());
  const toggle = page.getByRole("button", { name: /^Timed live runs:/ });
  const peerToggle = peer.getByRole("button", { name: /^Timed live runs:/ });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByText("Allow MISSION_LIVE_DURATION to limit new work, drain active work and shut down cleanly. Takes effect at daemon startup.")).toBeVisible();
  await toggle.click();
  await expect(peerToggle).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  const health = await fetch(`${daemon.baseURL}/api/health`).then(response => response.json());
  expect(health.liveRun, "a flag change cannot install or reset an instance deadline").toBe("unbounded");
  await peerToggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
});

test("dispatch during drain explains the refusal and can still save to backlog", async ({ dashboard: page, daemon }) => {
  const installed = await page.request.post(`${daemon.baseURL}/api/setup/install`, { data: { id: "pi-integration" } });
  expect(installed.ok(), await installed.text()).toBe(true);
  const runtime = await page.request.put(`${daemon.baseURL}/api/harnesses/config`, { data: { sessionRuntime: { pi: "sdk" } } });
  expect(runtime.ok(), await runtime.text()).toBe(true);
  const flag = await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "live-duration", enabled: true },
  });
  expect(flag.ok()).toBe(true);
  await daemon.shutdown();
  await daemon.restart({ MISSION_LIVE_DURATION: "12s" });
  const active = await page.request.post(`${daemon.baseURL}/api/tasks`, {
    data: { repoRoot: daemon.repo, title: "Hold the live run open", intent: "Work SLOWLY", kind: "ship", agent: "pi", workflowId: null },
  });
  expect(active.ok(), await active.text()).toBe(true);
  await expect.poll(async () => {
    const sessions = await page.request.get(`${daemon.baseURL}/api/sessions`);
    return (await sessions.json()).some((session: { state: string }) => session.state === "working");
  }).toBe(true);
  await page.reload();
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill("Save this task for the next startup");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await expect.poll(async () => {
    const health = await page.request.get(`${daemon.baseURL}/api/health`);
    return (await health.json()).liveRun;
  }, { timeout: 18_000 }).toBe("draining");

  const response = page.waitForResponse(result => result.request().method() === "POST" && new URL(result.url()).pathname === "/api/tasks");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  expect((await response).status()).toBe(409);
  await expect(dialog.getByText(/Mission Control is draining.*Use Add to backlog/)).toBeVisible();
  const backlog = page.waitForResponse(result => result.request().method() === "POST" && new URL(result.url()).pathname === "/api/tasks");
  await dialog.getByRole("button", { name: "Add to backlog" }).click();
  expect((await (await backlog).json()).status).toBe("backlog");
  await expect(dialog).toBeHidden();
});
