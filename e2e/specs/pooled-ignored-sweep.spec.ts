import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect, test } from "../fixtures/test.ts";

test("the sweep toggle reaches a second window and the pool saves its dependency roots", async ({ dashboard, context, daemon }) => {
  const acquire = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "sweep settings" },
  });
  expect(acquire.status()).toBe(201);
  await dashboard.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const peer = await context.newPage();
  await peer.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const pool = peer.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  const paths = pool.getByRole("textbox", { name: /Preserved dependency paths/ });
  await expect(paths).toHaveCount(0);
  const toggle = dashboard.getByRole("button", { name: /^Sweep ignored worktree files:/ });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  const save = pool.getByRole("button", { name: "Save paths" });
  await paths.fill("cache/../outside");
  await expect(save).toBeDisabled();
  const invalid = pool.getByRole("alert");
  await expect(invalid).toContainText("repository-relative paths");
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("ignored-sweep");
    mkdirSync(dir, { recursive: true });
    await invalid.scrollIntoViewIfNeeded();
    await peer.screenshot({ path: join(dir, "invalid-path.png") });
  }
  await paths.fill("cache/*/deps");
  await save.hover();
  await expect(peer.locator(".tooltip")).toHaveText("Save the dependency paths to keep in this repository’s pooled worktrees");
  await save.click();
  await expect(save).toBeDisabled();
  await peer.reload();
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  await expect(paths).toHaveValue("cache/*/deps");
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("ignored-sweep");
    mkdirSync(dir, { recursive: true });
    await paths.scrollIntoViewIfNeeded();
    await peer.screenshot({ path: join(dir, "paths.png") });
  }
  await paths.fill("");
  await save.click();
  await expect(save).toBeDisabled();
  await peer.reload();
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  await expect(paths).toHaveValue("");
  await toggle.click();
  await expect(paths).toHaveCount(0);
});
