import { mkdirSync } from "node:fs";

import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { WORKFLOW_MCP_AUTHORING_FLAG_ID } from "../fixtures/feature-flag-registry.ts";

/**
 * The builder shows the non-blocking `check_command_unconfigured` warning (Phase 2 of
 * docs/plans/mcp-workflow-authoring/) in both validation rails while the
 * `workflow-mcp-authoring` preview is on, and nothing new while it is off.
 *
 * The fixture daemon starts with an empty Command catalog, so a workflow gating on `test` names
 * a slot nothing is configured for: at run time that check would be skipped. The warning says so
 * before it runs, and blocks nothing, so the rail still reads "Ready to publish." and Publish
 * stays enabled. No agent runs.
 */

const WARNING = "No test Command is configured for this machine or any repository, so this check will be skipped at run time.";

/** A one-stage pipeline: Session, a `test` Check, End, and the Check's repair route back. */
async function createWorkflow(daemon: DaemonHandle, name: string): Promise<string> {
  const response = await fetch(`${daemon.baseURL}/api/workflows`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name,
      draft: {
        nodes: [
          { id: "session", kind: "session", position: { x: 0, y: 0 } },
          { id: "tests", kind: "check", slot: "test", position: { x: 220, y: 0 } },
          { id: "end", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
        ],
        edges: [
          { id: "session~submitted~tests~activate", source: "session", sourcePort: "submitted", target: "tests", targetPort: "activate" },
          { id: "tests~pass~end~terminal", source: "tests", sourcePort: "pass", target: "end", targetPort: "terminal" },
          { id: "tests~fail~session~return_for_changes", source: "tests", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
        ],
      },
    }),
  });
  if (!response.ok) throw new Error(`create workflow answered ${response.status}: ${await response.text()}`);
  return ((await response.json()) as { workflow: { id: string } }).workflow.id;
}

const EVIDENCE = artifactsDir("workflow-builder-warnings");

/**
 * Gated behind `MC_E2E_EVIDENCE`: the rail's Validation section the assertions beside it just
 * passed on. The section sits below the settings, out of a full-page frame, so it is scrolled into
 * view and captured with the page around it.
 */
async function capture(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  const section = page.locator("section.workflow-validation");
  await section.scrollIntoViewIfNeeded();
  await expect(section).toBeInViewport();
  await page.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/workflow-builder-warnings/${name}.png`);
}

test("an unconfigured check warns in the Pipeline and Graph rails while the preview is on, and nowhere while it is off", async ({
  dashboard,
  daemon,
}) => {
  const id = await createWorkflow(daemon, "Gates on an unconfigured test");
  const rail = dashboard.getByRole("complementary", { name: "Workflow settings and validation" });
  const publish = dashboard.getByRole("button", { name: "Publish", exact: true });
  const name = dashboard.locator("section.workflow-policy-fields").getByLabel("Name");

  await setFeatureFlag(daemon.baseURL, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  await dashboard.goto(`${daemon.baseURL}/#/library/workflows/${id}`);
  await expect(name).toHaveValue("Gates on an unconfigured test");

  // Pipeline view, where a linear workflow opens: the warning follows the clean verdict.
  await expect(dashboard.getByRole("button", { name: "Pipeline", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(rail.getByText("Ready to publish.")).toBeVisible();
  await expect(rail.getByText(`Warning: ${WARNING}`)).toBeVisible();
  await expect(publish).toBeEnabled();
  await capture(dashboard, "pipeline-warning-flag-on");

  // Graph view: the heading counts it, and the entry is labelled as a warning, not an error.
  await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
  await expect(dashboard.getByRole("heading", { name: "Validation · 0 errors · 1 warning" })).toBeVisible();
  await expect(dashboard.getByText("Ready to publish.")).toBeVisible();
  const entry = dashboard.locator("li.workflow-diagnostic-warning");
  await expect(entry).toHaveCount(1);
  await expect(entry.getByText("Warning", { exact: true })).toBeVisible();
  await expect(entry.getByText(WARNING)).toBeVisible();
  await expect(entry.locator("code.workflow-diagnostic-code")).toHaveText("check_command_unconfigured");
  await expect(publish).toBeEnabled();
  await capture(dashboard, "graph-warning-flag-on");

  // Preview off: both rails read exactly as they did before the warnings existed.
  await setFeatureFlag(daemon.baseURL, WORKFLOW_MCP_AUTHORING_FLAG_ID, false);
  await dashboard.reload();
  await expect(name).toHaveValue("Gates on an unconfigured test");
  await expect(rail.getByText("Ready to publish.")).toBeVisible();
  await expect(dashboard.getByText(WARNING, { exact: false })).toHaveCount(0);
  await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
  await expect(dashboard.getByRole("heading", { name: "Validation · 0 errors" })).toBeVisible();
  await expect(dashboard.getByText(WARNING, { exact: false })).toHaveCount(0);
  await expect(dashboard.locator("li.workflow-diagnostic-warning")).toHaveCount(0);
  await capture(dashboard, "graph-no-warning-flag-off");
});
