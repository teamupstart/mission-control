import { mkdirSync } from "node:fs";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { WORKFLOW_MCP_AUTHORING_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { connect, dispatch } from "../fixtures/session-control.ts";

/**
 * A workflow a session writes through the `workflow_library` MCP tool opens cleanly in the builder
 * (Phase 3 of docs/plans/mcp-workflow-authoring/). A dispatched fixture session speaks to Mission
 * Control's MCP server through the exact descriptor its agent received, so the call carries that
 * session's own signed credential. It creates a Persona, then a workflow from a two-stage list -
 * the Persona, then the `test` Command - with no positions. The Library opens it in Pipeline view
 * with both members in their stages, and the rail warns that nothing is configured to run `test`,
 * because the fixture daemon's Command catalog is empty. No model runs.
 */

const WARNING = "No test Command is configured for this machine or any repository, so this check will be skipped at run time.";
const EVIDENCE = artifactsDir("workflow-mcp-authored-pipeline");

async function capture(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/workflow-mcp-authored-pipeline/${name}.png`);
}

/** One `workflow_library` call through the session's own MCP server; the parsed reply. */
async function library(client: Client, operation: string, input: Record<string, unknown>): Promise<Record<string, any>> {
  const result = await client.callTool({ name: "workflow_library", arguments: { operation, input } });
  const text = (result.content as Array<{ type: string; text: string }>).map((part) => part.text).join("\n");
  const body = JSON.parse(text) as Record<string, any>;
  expect(body.ok, text).toBe(true);
  return body;
}

test("a workflow a session creates from a stage list opens in Pipeline view with every member and the unconfigured-check warning", async ({
  dashboard,
  daemon,
}) => {
  await setFeatureFlag(daemon.baseURL, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const session = await dispatch(daemon, "Workflow author");
  const client = await connect(daemon, session);
  try {
    const persona = await library(client, "create_persona", {
      name: "Migration reviewer",
      description: "Checks schema migrations.",
      guidanceMarkdown: "# Review\nCheck every migration runs on an existing database.\n",
    });
    const created = await library(client, "create_workflow", {
      name: "Authored through MCP",
      description: "One reviewer, then the tests.",
      stages: [{ members: [{ persona: persona.persona.id }] }, { members: [{ check: "test" }] }],
    });
    expect(created.pipelineView).toEqual({ available: true, blockers: [] });
    expect(created.validation.valid).toBe(true);
    expect(created.validation.warnings.map((warning: { code: string }) => warning.code)).toEqual(["check_command_unconfigured"]);

    await dashboard.goto(`${daemon.baseURL}/#/library/workflows/${created.workflow.id}`);
    await expect(dashboard.locator("section.workflow-policy-fields").getByLabel("Name")).toHaveValue("Authored through MCP");
    // A stage list opens where a builder-made linear workflow does: Pipeline view.
    await expect(dashboard.getByRole("button", { name: "Pipeline", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(dashboard.getByRole("listitem", { name: "Migration reviewer, reviewer 1 of 1 in Stage 1" })).toBeVisible();
    await expect(dashboard.getByRole("listitem", { name: "Command · test, Command 1 of 1 in Stage 2" })).toBeVisible();
    await expect(dashboard.getByRole("button", { name: "Remove Stage 3" })).toHaveCount(0);
    const rail = dashboard.getByRole("complementary", { name: "Workflow settings and validation" });
    await expect(rail.getByText("Ready to publish.")).toBeVisible();
    await expect(rail.getByText(`Warning: ${WARNING}`)).toBeVisible();
    await expect(dashboard.getByRole("button", { name: "Publish", exact: true })).toBeEnabled();
    await capture(dashboard, "authored-pipeline");

    // The same draft in Graph view: every node placed on the grid, the warning counted.
    await dashboard.getByRole("button", { name: "Graph", exact: true }).click();
    await expect(dashboard.getByRole("heading", { name: "Validation · 0 errors · 1 warning" })).toBeVisible();
    await expect(dashboard.locator("li.workflow-diagnostic-warning code.workflow-diagnostic-code")).toHaveText("check_command_unconfigured");
    await capture(dashboard, "authored-graph");
  } finally {
    await client.close();
  }
});
