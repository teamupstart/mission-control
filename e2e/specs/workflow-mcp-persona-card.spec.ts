import { mkdirSync } from "node:fs";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { WORKFLOW_MCP_AUTHORING_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api, connect } from "../fixtures/session-control.ts";
import type { Session } from "../../src/shared/types.ts";

/**
 * An edit to a Persona that a task names is not written at once: the session's `update_persona`
 * raises an Inbox card listing the task, and approving it updates the Persona, which the open
 * Persona detail screen shows (Phase 4 of docs/plans/mcp-workflow-authoring/).
 *
 * The task that names the Persona is the same dispatched fixture session that asks, through its
 * own MCP descriptor. No model runs.
 */

const EVIDENCE = artifactsDir("workflow-mcp-persona-card");
const TASK = "Review with the shelf reviewer";

async function capture(page: Page, target: Locator | Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/workflow-mcp-persona-card/${name}.png`);
}

async function library(client: Client, operation: string, input: Record<string, unknown>): Promise<Record<string, any>> {
  const result = await client.callTool({ name: "workflow_library", arguments: { operation, input } });
  const text = (result.content as Array<{ type: string; text: string }>).map((part) => part.text).join("\n");
  const body = JSON.parse(text) as Record<string, any>;
  expect(body.ok, text).toBe(true);
  return body;
}

async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const button = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await button.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  await expectContentClearsBorder(inbox);
  return inbox;
}

test("editing a Persona a task names raises a card, and approving it updates the Persona detail screen", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(150_000);
  await setFeatureFlag(daemon.baseURL, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const persona = await api(daemon, "/api/personas", {
    name: "Shelf reviewer",
    description: "Reads the diff.",
    guidanceMarkdown: "# Review\nRead the diff.\n",
  }) as { id: string; revision: number };

  // A task that names the Persona, dispatched as the suite's fake agent.
  const before = await api(daemon, "/api/sessions") as Session[];
  await api(daemon, "/api/tasks", { repoRoot: daemon.repo, intent: "review the shelf", title: TASK, kind: "ship",
    agent: "claude", workflowId: null, personaId: persona.id });
  let session: Session | undefined;
  await expect.poll(async () => {
    const all = await api(daemon, "/api/sessions") as Session[];
    session = all.find((s) => !before.some((previous) => previous.id === s.id) && s.agentSessionId && s.state === "idle");
    return !!session;
  }, { timeout: 60_000 }).toBe(true);

  await dashboard.goto(`${daemon.baseURL}/#/library/personas/${persona.id}`);
  const description = dashboard.locator("section.persona-fields").getByLabel("Description");
  await expect(description).toHaveValue("Reads the diff.");

  const client = await connect(daemon, session!);
  try {
    const requested = await library(client, "update_persona", {
      personaId: persona.id,
      expectedRevision: persona.revision,
      description: "Reads the diff and its tests.",
      guidanceMarkdown: "# Review\nRead the diff and its tests.\n",
    });
    expect(requested.status).toBe("pending_approval");
  } finally {
    await client.close();
  }
  // Nothing is written before the answer.
  const unchanged = await api(daemon, `/api/personas/${persona.id}`) as { revision: number };
  expect(unchanged.revision).toBe(persona.revision);

  const inbox = await openInbox(dashboard);
  await expect(inbox).toContainText("Edit the Persona Shelf reviewer?");
  await expect(inbox).toContainText(`Task ${TASK}`);
  await expect(inbox).toContainText("+ Read the diff and its tests.");
  await capture(dashboard, inbox, "persona-card");
  await inbox.getByRole("radio", { name: "Apply the edit" }).check();
  await inbox.getByRole("button", { name: "Submit", exact: true }).click();
  await dashboard.keyboard.press("Escape");
  await expect(inbox).toBeHidden();

  // The open detail screen follows the Persona's upsert.
  await expect(description).toHaveValue("Reads the diff and its tests.", { timeout: 15_000 });
  const updated = await api(daemon, `/api/personas/${persona.id}`) as { revision: number; guidanceMarkdown: string };
  expect(updated.revision).toBe(persona.revision + 1);
  expect(updated.guidanceMarkdown).toBe("# Review\nRead the diff and its tests.\n");
  await capture(dashboard, dashboard, "persona-updated");
});
