import { mkdirSync } from "node:fs";

import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { WORKFLOW_MCP_AUTHORING_FLAG_ID } from "../fixtures/feature-flag-registry.ts";

/**
 * Workflow settings show a draft's `resumptionPolicy` read-only as "Repair resumption" while the
 * `workflow-mcp-authoring` preview is on (Phase 2 of docs/plans/mcp-workflow-authoring/). The
 * builder has no control for it, but sessions and the API can set it, so the operator can see
 * which one a draft carries. With the preview off the row is absent. No agent runs.
 */

async function createWorkflow(daemon: DaemonHandle, name: string, resumptionPolicy?: "auto" | "manual"): Promise<string> {
  const response = await fetch(`${daemon.baseURL}/api/workflows`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, ...(resumptionPolicy ? { resumptionPolicy } : {}) }),
  });
  if (!response.ok) throw new Error(`create workflow answered ${response.status}: ${await response.text()}`);
  return ((await response.json()) as { workflow: { id: string } }).workflow.id;
}

const EVIDENCE = artifactsDir("workflow-resumption-policy");

/** Gated behind `MC_E2E_EVIDENCE`: the rendered state the assertions beside it just passed on. */
async function capture(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/workflow-resumption-policy/${name}.png`);
}

test("Workflow settings show Repair resumption read-only while the preview is on, and not while it is off", async ({
  dashboard,
  daemon,
}) => {
  const automatic = await createWorkflow(daemon, "Resumes on its own");
  const manual = await createWorkflow(daemon, "Waits for a resubmit", "manual");
  const settings = dashboard.locator("section.workflow-policy-fields");
  const row = settings.getByRole("group", { name: "Repair resumption" });
  const name = settings.getByLabel("Name");

  await setFeatureFlag(daemon.baseURL, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  await dashboard.goto(`${daemon.baseURL}/#/library/workflows/${automatic}`);
  await expect(name).toHaveValue("Resumes on its own");
  await expect(row).toBeVisible();
  await expect(row).toContainText("Resumes automatically");
  await expect(row).toContainText("Sessions and the API can change this.");
  // Read-only: the row offers nothing to change.
  await expect(row.getByRole("combobox")).toHaveCount(0);
  await expect(row.getByRole("radio")).toHaveCount(0);
  await expect(row.getByRole("button")).toHaveCount(0);
  await capture(dashboard, "repair-resumption-auto");

  // The Graph view's rail renders the same settings.
  await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
  await expect(row).toContainText("Resumes automatically");

  await dashboard.goto(`${daemon.baseURL}/#/library/workflows/${manual}`);
  await dashboard.reload();
  await expect(name).toHaveValue("Waits for a resubmit");
  await expect(row).toContainText("Waits for a manual resubmit");
  await capture(dashboard, "repair-resumption-manual");

  await setFeatureFlag(daemon.baseURL, WORKFLOW_MCP_AUTHORING_FLAG_ID, false);
  await dashboard.reload();
  await expect(name).toHaveValue("Waits for a resubmit");
  await expect(row).toHaveCount(0);
  await expect(dashboard.getByText("Repair resumption")).toHaveCount(0);
  await capture(dashboard, "repair-resumption-flag-off");
});
