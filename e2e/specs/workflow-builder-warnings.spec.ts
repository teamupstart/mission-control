import { mkdirSync } from "node:fs";

import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { LOCAL_INSPECTOR_FLAG_ID, WORKFLOW_MCP_AUTHORING_FLAG_ID } from "../fixtures/feature-flag-registry.ts";

/**
 * The builder shows the three non-blocking warnings (Phase 2 of docs/plans/mcp-workflow-authoring/)
 * in both validation rails while the `workflow-mcp-authoring` preview is on, and nothing new while
 * it is off. Each case drives the browser input its warning reads: the streamed Command catalog,
 * the slots the Local Inspector flag offers, and the published version the builder fetches beside
 * the live Persona catalog.
 *
 * The fixture daemon starts with an empty Command catalog, so a workflow gating on `test` names
 * a slot nothing is configured for: at run time that check would be skipped. The warning says so
 * before it runs, and blocks nothing, so the rail still reads "Ready to publish." and Publish
 * stays enabled. No agent runs.
 */

const WARNING = "No test Command is configured for this machine or any repository, so this check will be skipped at run time.";
const NOT_OFFERED = "This build does not offer the Local Inspector Command, so this check cannot run here.";
const STALE_REVIEWER = "Snapshot reviewer";
const STALE = `The published version froze the Persona “${STALE_REVIEWER}”, which has changed since. Republish to pick up the change.`;

async function api<T>(daemon: DaemonHandle, path: string, method: string, body: unknown): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

/** A one-stage pipeline: Session, one judge node, End, and the judge's repair route back. */
async function createWorkflow(
  daemon: DaemonHandle,
  name: string,
  judge: { kind: "check"; slot: string } | { kind: "persona"; personaId: string } = { kind: "check", slot: "test" },
): Promise<string> {
  const created = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", "POST", {
    name,
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "judge", ...judge, position: { x: 220, y: 0 } },
        { id: "end", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
      ],
      edges: [
        { id: "session~submitted~judge~activate", source: "session", sourcePort: "submitted", target: "judge", targetPort: "activate" },
        { id: "judge~pass~end~terminal", source: "judge", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "judge~fail~session~return_for_changes", source: "judge", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  });
  return created.workflow.id;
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

test("a Local Inspector check warns that this build does not offer it while the Local Inspector flag is off", async ({
  dashboard,
  daemon,
}) => {
  const id = await createWorkflow(daemon, "Gates on the Local Inspector", { kind: "check", slot: "inspector" });
  const rail = dashboard.getByRole("complementary", { name: "Workflow settings and validation" });
  const name = dashboard.locator("section.workflow-policy-fields").getByLabel("Name");
  const entry = dashboard.locator("li.workflow-diagnostic-warning");

  await setFeatureFlag(daemon.baseURL, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  await setFeatureFlag(daemon.baseURL, LOCAL_INSPECTOR_FLAG_ID, false);
  await dashboard.goto(`${daemon.baseURL}/#/library/workflows/${id}`);
  await expect(name).toHaveValue("Gates on the Local Inspector");

  // Only the not-offered warning: a slot this build hides is not also reported as unconfigured.
  await expect(rail.getByText("Ready to publish.")).toBeVisible();
  await expect(rail.getByText(`Warning: ${NOT_OFFERED}`)).toBeVisible();
  await capture(dashboard, "pipeline-not-offered-inspector-off");
  await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
  await expect(dashboard.getByRole("heading", { name: "Validation · 0 errors · 1 warning" })).toBeVisible();
  await expect(entry).toHaveCount(1);
  await expect(entry.getByText(NOT_OFFERED)).toBeVisible();
  await expect(entry.locator("code.workflow-diagnostic-code")).toHaveText("check_slot_not_offered");
  await capture(dashboard, "graph-not-offered-inspector-off");

  // With the Local Inspector flag on, the builder offers the slot and the warning leaves.
  await setFeatureFlag(daemon.baseURL, LOCAL_INSPECTOR_FLAG_ID, true);
  await dashboard.reload();
  await expect(name).toHaveValue("Gates on the Local Inspector");
  await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
  await expect(dashboard.getByRole("heading", { name: "Validation · 0 errors" })).toBeVisible();
  await expect(dashboard.getByText(NOT_OFFERED, { exact: false })).toHaveCount(0);
  await expect(entry).toHaveCount(0);
});

test("editing a Persona the published version froze warns in both rails that the snapshot is outdated", async ({
  dashboard,
  daemon,
}) => {
  const persona = await api<{ id: string; revision: number }>(daemon, "/api/personas", "POST", {
    name: STALE_REVIEWER,
    guidanceMarkdown: "Read the submitted change.",
  });
  const id = await createWorkflow(daemon, "Freezes a reviewer", { kind: "persona", personaId: persona.id });
  await api(daemon, `/api/workflows/${id}/publish`, "POST", { expectedDraftRevision: 1 });
  const rail = dashboard.getByRole("complementary", { name: "Workflow settings and validation" });
  const name = dashboard.locator("section.workflow-policy-fields").getByLabel("Name");
  const entry = dashboard.locator("li.workflow-diagnostic-warning");

  await setFeatureFlag(daemon.baseURL, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  await dashboard.goto(`${daemon.baseURL}/#/library/workflows/${id}`);
  await expect(name).toHaveValue("Freezes a reviewer");
  await expect(rail.getByText("Ready to publish.")).toBeVisible();
  await expect(dashboard.getByText(STALE, { exact: false })).toHaveCount(0);

  // The Persona moves on while the builder is open: the live catalog and the fetched version
  // now disagree, and the Pipeline rail says so without a reload.
  await api(daemon, `/api/personas/${persona.id}`, "PATCH", {
    expectedRevision: persona.revision,
    guidanceMarkdown: "Read the submitted change and its tests.",
  });
  await expect(rail.getByText(`Warning: ${STALE}`)).toBeVisible();
  await expect(rail.getByText("Ready to publish.")).toBeVisible();
  await capture(dashboard, "pipeline-snapshot-outdated");

  await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
  await expect(dashboard.getByRole("heading", { name: "Validation · 0 errors · 1 warning" })).toBeVisible();
  await expect(entry).toHaveCount(1);
  await expect(entry.getByText(STALE)).toBeVisible();
  await expect(entry.locator("code.workflow-diagnostic-code")).toHaveText("published_snapshot_outdated");
  await capture(dashboard, "graph-snapshot-outdated");

  // A reload reads the same version again, so the warning comes from the fetch, not from state
  // the open page kept.
  await dashboard.reload();
  await expect(name).toHaveValue("Freezes a reviewer");
  await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
  await expect(entry.locator("code.workflow-diagnostic-code")).toHaveText("published_snapshot_outdated");

  // Preview off: the outdated snapshot is not reported anywhere.
  await setFeatureFlag(daemon.baseURL, WORKFLOW_MCP_AUTHORING_FLAG_ID, false);
  await dashboard.reload();
  await expect(name).toHaveValue("Freezes a reviewer");
  await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
  await expect(dashboard.getByRole("heading", { name: "Validation · 0 errors" })).toBeVisible();
  await expect(dashboard.getByText(STALE, { exact: false })).toHaveCount(0);
});

test("with nothing selected, an outdated snapshot is listed beside a Check's warning rather than hiding it", async ({
  dashboard,
  daemon,
}) => {
  const persona = await api<{ id: string; revision: number }>(daemon, "/api/personas", "POST", {
    name: STALE_REVIEWER,
    guidanceMarkdown: "Read the submitted change.",
  });
  // Session, the Persona, then an unconfigured `test` Check: one node warning, and after the edit
  // below one workflow-level warning with no node.
  const { workflow } = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", "POST", {
    name: "Freezes a reviewer before a check",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "review", kind: "persona", personaId: persona.id, position: { x: 220, y: 0 } },
        { id: "tests", kind: "check", slot: "test", position: { x: 440, y: 0 } },
        { id: "end", kind: "end", outcome: "Approved", position: { x: 660, y: 0 } },
      ],
      edges: [
        { id: "session~submitted~review~activate", source: "session", sourcePort: "submitted", target: "review", targetPort: "activate" },
        { id: "review~pass~tests~activate", source: "review", sourcePort: "pass", target: "tests", targetPort: "activate" },
        { id: "review~fail~session~return_for_changes", source: "review", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
        { id: "tests~pass~end~terminal", source: "tests", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "tests~fail~session~return_for_changes", source: "tests", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  });
  await api(daemon, `/api/workflows/${workflow.id}/publish`, "POST", { expectedDraftRevision: 1 });
  await api(daemon, `/api/personas/${persona.id}`, "PATCH", {
    expectedRevision: persona.revision,
    guidanceMarkdown: "Read the submitted change and its tests.",
  });
  const name = dashboard.locator("section.workflow-policy-fields").getByLabel("Name");
  const entries = dashboard.locator("li.workflow-diagnostic-warning");

  await setFeatureFlag(daemon.baseURL, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  await dashboard.goto(`${daemon.baseURL}/#/library/workflows/${workflow.id}`);
  await expect(name).toHaveValue("Freezes a reviewer before a check");
  await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
  await expect(dashboard.getByRole("heading", { name: "Validation · 0 errors · 2 warnings" })).toBeVisible();
  await expect(entries).toHaveCount(2);
  await expect(entries.getByText(STALE)).toBeVisible();
  await expect(entries.getByText(WARNING)).toBeVisible();
});
