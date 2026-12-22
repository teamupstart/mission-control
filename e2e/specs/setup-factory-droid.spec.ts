import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SetupChecksSnapshot } from "../../src/shared/setup-catalog.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect, test } from "../fixtures/test.ts";
import { expectRowStatus, setupRow } from "../fixtures/setup-panel.ts";

test.use({ daemonEnv: { MISSION_DROID_BIN: "", FLEET_DROID_BIN: "", HARNESS_DROID_BIN: "" } });

test("Factory Droid Setup guides optional key setup and re-checks readiness", async ({ dashboard: page, daemon }) => {
  await page.context().route("https://github.com/**", (route) => route.abort());
  const droidBin = join(daemon.home, ".local", "bin");
  await mkdir(droidBin, { recursive: true });
  await writeFile(join(droidBin, "droid"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  const rail = page.getByRole("navigation", { name: "Setup families" });
  await expect(rail).toBeVisible();
  const family = rail.getByRole("button", { name: /^Factory Droid(:|$)/ });
  const set = async (body: object) => {
    const result = await page.request.put(`${daemon.baseURL}/api/feature-flags`, { data: body });
    expect(result.ok()).toBe(true);
  };
  // Readiness must not release Factory Dispatch in either flag state.
  const checkDispatchRefused = async () => {
    const response = await page.request.post(`${daemon.baseURL}/api/tasks`, { data: {
      repoRoot: daemon.repo, title: "Factory preview must not dispatch", intent: "Fixture only", agent: "factory",
      kind: "document", workflowId: null,
    } });
    expect(response.status()).toBe(400);
    expect(await response.text()).toContain("Factory Droid is unavailable");
  };
  await expect(family).toHaveCount(0);
  await checkDispatchRefused();
  await set({ kind: "master", enabled: true });
  await expect(family).toHaveCount(0);
  await set({ kind: "flag", id: "factory-droid-preview", enabled: true });
  await family.click();
  const cli = setupRow(page, "dependency-factory-droid-cli");
  await expect(cli.getByText("Factory Droid CLI", { exact: true })).toBeVisible();
  await expectRowStatus(page, "dependency-factory-droid-cli", "Ready");
  await expect(cli.getByText("~/.local/bin/droid", { exact: true })).toBeVisible();
  await expect(cli.getByText("Source: supported application location", { exact: true })).toBeVisible();
  await expectRowStatus(page, "dependency-factory-droid-key", "Missing");
  const keyRow = setupRow(page, "dependency-factory-droid-key");
  await expect(keyRow.getByText("Factory Droid API key", { exact: true })).toBeVisible();
  await expect(keyRow.getByText("optional", { exact: true })).toBeVisible();
  const guideLink = keyRow.getByRole("link", { name: "Open Factory Droid setup guide" });
  await expect(guideLink).toBeVisible();
  await expect(keyRow.getByRole("textbox")).toHaveCount(0);
  const evidence = process.env.MC_E2E_EVIDENCE === "1" ? artifactsDir("setup-factory-droid") : null;
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await keyRow.getByText("Factory Droid API key", { exact: true }).hover();
    await page.screenshot({ path: join(evidence, "setup-sdk-guarantee-entry.png"), animations: "disabled" });
  }
  await guideLink.click();
  const guide = page.getByRole("region", { name: "Factory Droid setup guide" });
  await expect(guide).toHaveClass(/settings-flash/);
  await expect(guide.getByRole("listitem")).toHaveText(["~/.mission-control", "~/.fleet-control", "~/.ai-harness"]);
  await expect(guide).toContainText("$MISSION_HOME, $FLEET_HOME, and $HARNESS_HOME, in that order");
  await expect(guide).toContainText("~/.mission-control/FACTORY_API_KEY");
  await expect(guide).toContainText(
    /create an empty regular file named\s+FACTORY_API_KEY with mode 0600.*Then save only the Factory key.*preserves the file's\s+ownership and permissions/s,
  );
  await expect(guide).toContainText("Press Re-check");
  await expect(guide).toContainText("These checks run without loading the Factory SDK.");
  if (evidence) {
    await guide.screenshot({ path: join(evidence, "setup-sdk-guarantee-body.png"), animations: "disabled" });
  }
  await checkDispatchRefused();
  const key = "factory-setup-fixture-not-a-credential";
  const keyPath = join(daemon.home, "FACTORY_API_KEY");
  await writeFile(keyPath, "", { flag: "wx", mode: 0o600 });
  await writeFile(keyPath, key, { flag: "r+" });
  await page.getByRole("button", { name: "Re-check", exact: true }).click();
  await expectRowStatus(page, "dependency-factory-droid-key", "Ready");
  await expect(keyRow.getByText("Key file present (not validated)", { exact: true })).toBeVisible();
  await expect(keyRow).not.toContainText(key);
  const checks = await page.request.get(`${daemon.baseURL}/api/setup/checks`);
  expect(checks.ok()).toBe(true);
  expect(await checks.text()).not.toContain(key);
  await set({ kind: "flag", id: "factory-droid-preview", enabled: false });
  await expect(family).toHaveCount(0);
  await expect(page.getByText("Factory Droid API key", { exact: true })).toHaveCount(0);
});

for (const enabled of [false, true]) {
  test(`Dispatch excludes Droid even with the Factory preview ${enabled ? "on" : "off"}`, async ({ page, daemon }) => {
    const response = await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
      data: { kind: "flag", id: "factory-droid-preview", enabled },
    });
    expect(response.ok()).toBe(true);
    expect((await response.json()).config.overrides["factory-droid-preview"]).toBe(enabled);

    // Boot only once, with the flag in place, and drain the startup Setup check before teardown.
    const setupChecks = page.waitForResponse((candidate) =>
      new URL(candidate.url()).pathname === "/api/setup/checks" && candidate.request().method() === "GET");
    await page.goto(`${daemon.baseURL}/#/fleet`);
    const checks = await setupChecks;
    expect(checks.ok()).toBe(true);
    const snapshot = await checks.json() as SetupChecksSnapshot;
    expect(snapshot.rows.some(({ rowId }) => rowId.source === "dependency" && rowId.id === "factory-droid-cli"))
      .toBe(enabled);
    await page.getByRole("button", { name: "Dispatch" }).click();
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    const agent = dialog.getByRole("combobox", { name: "Agent", exact: true });
    await expect(agent).toBeVisible();
    await expect(agent.getByRole("option", { name: "Claude Code", exact: true })).toHaveCount(1);
    await expect(agent.locator('option[value="factory"]')).toHaveCount(0);
    await expect(agent.getByRole("option", { name: /Factory|Droid/i })).toHaveCount(0);
  });
}
