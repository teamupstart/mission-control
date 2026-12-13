import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { SetupChecksSnapshot } from "../../src/shared/setup-catalog.ts";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { recordsIn } from "../fixtures/records.ts";
import { expectRowStatus, openSetupFamily, setupRow } from "../fixtures/setup-panel.ts";

/**
 * Setup's Antigravity CLI rows, behind the `gemini-integration` preview flag.
 *
 * Mission Control's Gemini sessions run on the Antigravity CLI (`agy`). With the flag on, Setup
 * shows whether `agy` is installed, its version (and whether it is new enough for Gemini
 * sessions), and whether it is signed in. The daemon's `MISSION_AGY_BIN` is the suite's
 * `fake-agy.mjs`, whose sign-in and version a spec flips through `fake-agy-state.json`, so every
 * reading below is the real probe parsing a real subprocess - and nothing here reaches Google.
 */

test.describe.configure({ timeout: 90_000 });

async function shoot(page: import("@playwright/test").Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  const dir = artifactsDir("setup-antigravity");
  mkdirSync(dir, { recursive: true });
  await page.mouse.move(1, 1);
  await page.screenshot({ path: join(dir, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/setup-antigravity/${name}.png`);
}

test("Setup shows the Antigravity CLI's install, version gate and sign-in only while gemini-integration is on", async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  const state = join(daemon.recordDir, "fake-agy-state.json");
  const setFlag = async (enabled: boolean) => {
    const result = await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
      data: { kind: "flag", id: "gemini-integration", enabled },
    });
    expect(result.ok()).toBe(true);
  };
  // Signed out from the first probe.
  writeFileSync(state, JSON.stringify({ signedIn: false }));
  const agyRecords = () => recordsIn<{ argv: string[] }>(join(daemon.recordDir, "agy"), () => true);
  const cli = setupRow(page, "dependency-agy-cli");
  const auth = setupRow(page, "dependency-agy-auth");

  // Flag off: the Agent CLIs family lists no Antigravity row, and nothing ran agy.
  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  await openSetupFamily(page, "agents");
  await expect(setupRow(page, "dependency-claude-cli")).toBeVisible();
  await expect(cli).toHaveCount(0);
  await expect(auth).toHaveCount(0);
  await expect(page.getByText("Antigravity CLI", { exact: true })).toHaveCount(0);
  const catalog = await page.request.get(`${daemon.baseURL}/api/harnesses/models?refresh=1`);
  expect(catalog.ok()).toBe(true);
  expect((await catalog.json()).gemini.source).toBe("shipped");
  expect(agyRecords()).toEqual([]);

  // Flag on, signed out: installed with its version, and the sign-in row says what to run.
  await setFlag(true);
  await expectRowStatus(page, "dependency-agy-cli", "Ready");
  await expect(cli).toContainText("Antigravity CLI");
  await expect(page.getByText("Gemini CLI", { exact: true })).toHaveCount(0);
  await expect(cli).toContainText("(Antigravity CLI 1.5.28)");
  await expectRowStatus(page, "dependency-agy-auth", "Needs setup");
  await expect(auth).toContainText("Antigravity CLI sign-in");
  await expect(auth).toContainText(
    "The Antigravity CLI is installed but not signed in. Run `agy acp --login` in a terminal, then press Re-check.",
  );
  await expect(auth.locator(".setup-command code")).toHaveText("agy acp --login");
  await expect(auth.getByRole("button", { name: "Run in a terminal" })).toBeEnabled();
  await auth.scrollIntoViewIfNeeded();
  await shoot(page, "setup-agy-signed-out");

  // Signed in: Re-check reads it, and the quota agy printed is never shown.
  writeFileSync(state, JSON.stringify({ signedIn: true }));
  await page.getByRole("button", { name: "Re-check", exact: true }).click();
  await expectRowStatus(page, "dependency-agy-auth", "Ready");
  await expect(auth).toContainText("Signed in to Antigravity");
  await expect(page.locator("#setup-pane")).not.toContainText("Weekly Limit");
  await auth.scrollIntoViewIfNeeded();
  await shoot(page, "setup-agy-signed-in");

  const checks = await (await page.request.get(`${daemon.baseURL}/api/setup/checks`)).json() as SetupChecksSnapshot;
  const statusOf = (id: string) => checks.rows.find((row) => row.rowId.source === "dependency" && row.rowId.id === id)?.status;
  expect(statusOf("agy-cli")).toMatchObject({ state: "satisfied", evidence: expect.stringMatching(/fake-agy \(Antigravity CLI 1\.5\.28\)$/) });
  expect(statusOf("agy-auth")).toEqual({ state: "satisfied", evidence: "Signed in to Antigravity" });
  expect(JSON.stringify(checks)).not.toContain("remaining_fraction");

  // An agy older than Gemini sessions need: the CLI row says to update it.
  writeFileSync(state, JSON.stringify({ signedIn: true, version: "1.5.25" }));
  await page.getByRole("button", { name: "Re-check", exact: true }).click();
  await expectRowStatus(page, "dependency-agy-cli", "Needs setup");
  await expect(cli).toContainText("The installed Antigravity CLI 1.5.25 is older than 1.5.28, which Gemini sessions need.");
  await expect(cli).toContainText("agy update");
  await cli.scrollIntoViewIfNeeded();
  await shoot(page, "setup-agy-too-old");

  // Read-only: with the flag on, agy was asked for its version, its usage and (by the model
  // catalog) its models, never a prompt or a session.
  await expect.poll(() => agyRecords().some((r) => r.argv.join(" ") === "models")).toBe(true);
  expect([...new Set(agyRecords().map((r) => r.argv.join(" ")))].sort()).toEqual(["--version", "models", "usage --json"]);

  // Flag off again: the rows leave the open panel.
  await setFlag(false);
  await expect(cli).toHaveCount(0);
  await expect(auth).toHaveCount(0);
});
