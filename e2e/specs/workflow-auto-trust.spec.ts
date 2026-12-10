import type { WorkflowConfig } from "../../src/shared/workflow.ts";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";

// Settings > Workflows > Allowed repositories carries the operator's switch for auto-trust: the
// repository a Claude Code session starts in joins the Workflows allowlist. On by default; off
// needs no confirmation, and turning it back on asks first because it grants authority.
async function autoTrust(daemon: DaemonHandle): Promise<boolean> {
  const response = await fetch(`${daemon.baseURL}/api/workflows/config`);
  return ((await response.json()) as WorkflowConfig).autoTrustRepos;
}

test("auto-trust defaults on, turns off in one click and asks before turning back on", async ({ dashboard, daemon }) => {
  await dashboard.goto(`${daemon.baseURL}/#/settings/workflows`);
  const card = dashboard.locator('[data-anchor="workflows/allowlist"]');
  const checkbox = card.getByRole("checkbox", { name: "Trust repositories Claude Code starts in" });
  await expect(checkbox).toBeEnabled();
  await expect(checkbox).toBeChecked();
  await expect(card).toContainText("Turn this off to grant repositories only in Trust.");

  await checkbox.uncheck();
  await expect.poll(() => autoTrust(daemon)).toBe(false);
  await dashboard.reload();
  await expect(checkbox).not.toBeChecked();

  await checkbox.click();
  const confirm = dashboard.getByRole("dialog", { name: "Trust repositories Claude Code starts in" });
  await expect(confirm).toBeVisible();
  await expectContentClearsBorder(confirm);
  await expect(confirm).toContainText("run Commands against branch code");
  await confirm.getByRole("button", { name: "Trust automatically" }).click();
  await expect.poll(() => autoTrust(daemon)).toBe(true);
  await expect(checkbox).toBeChecked();
});
