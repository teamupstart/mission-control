import { mkdirSync } from "node:fs";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Page, Route } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { WORKFLOW_MCP_AUTHORING_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { connect, dispatch } from "../fixtures/session-control.ts";

/**
 * An open builder follows a session's `update_workflow` the way it follows another tab's edit
 * (Phase 3 of docs/plans/mcp-workflow-authoring/): the write goes through the Library's manager,
 * which publishes `workflow_upsert`.
 *
 * - Clean, the builder reloads the newer draft: the session's new name and stages appear.
 * - Dirty, it keeps the operator's edit and pauses autosave behind the conflict banner. The spec
 *   produces that state with the real race rather than a faked reply: it holds the builder's
 *   autosave request, lets the session write first, then releases the request, and the daemon
 *   answers it with the genuine revision conflict.
 *
 * A dispatched fixture session makes every call through its own MCP descriptor. No model runs.
 */

const BANNER = "A newer draft revision exists. Autosave is paused.";
const EVIDENCE = artifactsDir("workflow-mcp-builder-refresh");

async function capture(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/workflow-mcp-builder-refresh/${name}.png`);
}

async function library(client: Client, operation: string, input: Record<string, unknown>): Promise<Record<string, any>> {
  const result = await client.callTool({ name: "workflow_library", arguments: { operation, input } });
  const text = (result.content as Array<{ type: string; text: string }>).map((part) => part.text).join("\n");
  const body = JSON.parse(text) as Record<string, any>;
  expect(body.ok, text).toBe(true);
  return body;
}

test("a clean builder reloads a session's update_workflow, and a dirty one keeps its edits behind the conflict banner", async ({
  dashboard,
  daemon,
}) => {
  await setFeatureFlag(daemon.baseURL, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const session = await dispatch(daemon, "Workflow editor");
  const client = await connect(daemon, session);
  try {
    const created = await library(client, "create_workflow", {
      name: "Edited under the builder",
      stages: [{ members: [{ check: "lint" }] }],
    });
    const id = created.workflow.id as string;
    const name = dashboard.locator("section.workflow-policy-fields").getByLabel("Name");
    await dashboard.goto(`${daemon.baseURL}/#/library/workflows/${id}`);
    await expect(name).toHaveValue("Edited under the builder");
    await expect(dashboard.getByRole("listitem", { name: "Command · lint, Command 1 of 1 in Stage 1" })).toBeVisible();

    // Clean: the session renames the workflow and adds a stage, and the open builder reloads.
    const renamed = await library(client, "update_workflow", {
      workflowId: id,
      expectedDraftRevision: created.draftRevision,
      name: "Renamed by the session",
      stages: [{ members: [{ check: "lint" }] }, { members: [{ check: "test" }] }],
    });
    await expect(name).toHaveValue("Renamed by the session");
    await expect(dashboard.getByRole("listitem", { name: "Command · test, Command 1 of 1 in Stage 2" })).toBeVisible();
    await expect(dashboard.getByText(BANNER)).toHaveCount(0);
    await capture(dashboard, "clean-reloaded");

    // Dirty: hold the builder's autosave of a local edit until the session has written.
    // One predicate reference: unroute removes only the route registered with this same matcher.
    const workflowRoute = (url: URL) => url.pathname === `/api/workflows/${id}`;
    let held!: Route;
    let releaseHeld!: () => void;
    const autosaveHeld = new Promise<void>((resolve) => { releaseHeld = resolve; });
    await dashboard.route(workflowRoute, async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      held = route;
      releaseHeld();
    });
    await name.fill("The operator's local name");
    await autosaveHeld;
    await library(client, "update_workflow", {
      workflowId: id,
      expectedDraftRevision: renamed.draftRevision,
      description: "The session wrote this while the operator was typing.",
    });
    const conflicted = dashboard.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/workflows/${id}` && response.request().method() === "PATCH");
    await held.continue();
    expect((await conflicted).status()).toBe(409);
    await dashboard.unroute(workflowRoute);

    const banner = dashboard.getByRole("alert").filter({ hasText: BANNER });
    await expect(banner).toBeVisible();
    await expect(banner.getByRole("button", { name: "Reload latest" })).toBeVisible();
    await expect(name).toHaveValue("The operator's local name", { timeout: 2_000 });
    await capture(dashboard, "dirty-conflict");
    // The daemon kept the session's write; the operator's edit is still only local.
    const stored = await (await fetch(`${daemon.baseURL}/api/workflows/${id}`)).json() as { workflow: { name: string; description: string } };
    expect(stored.workflow.name).toBe("Renamed by the session");
    expect(stored.workflow.description).toBe("The session wrote this while the operator was typing.");
  } finally {
    await client.close();
  }
});
