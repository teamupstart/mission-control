import { mkdirSync } from "node:fs";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { WORKFLOW_MCP_AUTHORING_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api, connect, dispatch } from "../fixtures/session-control.ts";
import type { Session } from "../../src/shared/types.ts";

/**
 * A session's `request_publish` raises an Inbox card, and only the operator's answer publishes
 * (Phase 4 of docs/plans/mcp-workflow-authoring/).
 *
 * - The card shows the daemon's own text, with the apply labelled by its version.
 * - Approving it publishes that version, and Version history says who asked.
 * - A card outlives the session that asked: once that session is gone it is still listed, on
 *   its own row, and approving it still publishes.
 *
 * A dispatched fixture session makes every call through its own MCP descriptor. No model runs.
 */

const EVIDENCE = artifactsDir("workflow-mcp-publish-card");
const SESSION = "Workflow publisher";

async function capture(page: Page, target: Locator | Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/workflow-mcp-publish-card/${name}.png`);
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

async function closeInbox(page: Page, inbox: Locator): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(inbox).toBeHidden();
}

async function hasVersion(daemon: DaemonHandle, workflowId: string, version: number): Promise<boolean> {
  return (await fetch(`${daemon.baseURL}/api/workflows/${workflowId}/versions/${version}`)).ok;
}

/** Pick the card's apply and submit it. */
async function approve(inbox: Locator, label: string): Promise<void> {
  await inbox.getByRole("radio", { name: label }).check();
  await inbox.getByRole("button", { name: "Submit", exact: true }).click();
}

test("a session's request_publish waits for the operator's card, and a card outlives the session that asked", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(180_000);
  await setFeatureFlag(daemon.baseURL, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const session = await dispatch(daemon, SESSION);
  const client = await connect(daemon, session);
  let id = "";
  try {
    const created = await library(client, "create_workflow", {
      name: "Published by approval",
      stages: [{ members: [{ check: "lint" }] }],
    });
    id = created.workflow.id as string;
    const requested = await library(client, "request_publish", { workflowId: id, expectedDraftRevision: created.draftRevision });
    expect(requested.status).toBe("pending_approval");
    expect(await hasVersion(daemon, id, 1)).toBe(false);

    // The card, in the daemon's words.
    let inbox = await openInbox(dashboard);
    await expect(inbox).toContainText("Publish version 1 of Published by approval?");
    await expect(inbox).toContainText(`${SESSION} asks to publish version 1 of the workflow Published by approval`);
    await expect(inbox.getByRole("radio", { name: "Don't publish" })).toBeVisible();
    await capture(dashboard, inbox, "card");
    await approve(inbox, "Publish v1");
    await expect.poll(() => hasVersion(daemon, id, 1), { timeout: 15_000 }).toBe(true);
    await closeInbox(dashboard, inbox);

    // Version history says who asked.
    await dashboard.goto(`${daemon.baseURL}/#/library/workflows/${id}`);
    const history = dashboard.locator(".workflow-version-history");
    const row = history.getByRole("button", { name: /^Version 1/ });
    await expect(row).toContainText(`Requested by ${SESSION} · approved by you`);
    await row.click();
    const detail = history.locator(".workflow-version-detail");
    await expect(detail.locator("dt", { hasText: "Published by" })).toBeVisible();
    await expect(detail.locator("dd", { hasText: "Requested by" })).toHaveText(`Requested by ${SESSION} · approved by you`);
    await capture(dashboard, history, "version-history");

    // A second card, then the session that asked is removed.
    const edited = await library(client, "update_workflow", {
      workflowId: id,
      expectedDraftRevision: created.draftRevision,
      stages: [{ members: [{ check: "lint" }] }, { members: [{ check: "test" }] }],
    });
    const second = await library(client, "request_publish", { workflowId: id, expectedDraftRevision: edited.draftRevision });
    expect(second.status).toBe("pending_approval");
  } finally {
    await client.close();
  }
  await api(daemon, `/api/sessions/${encodeURIComponent(session.id)}/kill`, {});
  await expect.poll(async () => (await api(daemon, "/api/sessions") as Session[]).some((s) => s.id === session.id),
    { timeout: 60_000 }).toBe(false);

  const inbox = await openInbox(dashboard);
  await expect(inbox).toContainText("Publish version 2 of Published by approval?");
  await expect(inbox).toContainText("The session that asked for this has ended. Approving it still makes the change.");
  await capture(dashboard, inbox, "card-after-session-ended");
  await approve(inbox, "Publish v2");
  await expect.poll(() => hasVersion(daemon, id, 2), { timeout: 15_000 }).toBe(true);
  const version = await (await fetch(`${daemon.baseURL}/api/workflows/${id}/versions/2`)).json() as { publishedBy?: Record<string, unknown> };
  expect(version.publishedBy).toMatchObject({ source: "session", sessionName: SESSION, approvedBy: "human" });
});
