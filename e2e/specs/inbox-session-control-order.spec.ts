import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { seedOwedRun } from "../fixtures/round-limited-run.ts";
import { api, connect, dispatch } from "../fixtures/session-control.ts";

test.use({ legacyInbox: false });

const EVIDENCE = artifactsDir("inbox-session-control-order");
const QUESTION = "Which linter should this repository enforce?";
const CONTROL_REASON = "Inspect another session and help unblock its open check.";

async function capture(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(EVIDENCE, `${name}.png`) });
}

async function ask(daemon: DaemonHandle, cwd: string, question: string): Promise<string> {
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const res = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token },
    body: JSON.stringify({ env: {}, cwd, kind: "input", title: question, body: question, snoozable: true }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

async function groupLabels(list: Locator): Promise<string[]> {
  return list.getByRole("group").evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute("aria-label") ?? ""),
  );
}

test("inbox lists agent questions first, session control requests second, and workflow runs after, with or without questions", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1360, height: 880 });

  await api(daemon, "/api/feature-flags", { kind: "flag", id: "workflow-inbox-cards", enabled: true }, "PUT");
  await seedOwedRun(page, daemon);

  const controller = await dispatch(daemon, "Controller");
  const asker = await dispatch(daemon, "Asker");
  const client = await connect(daemon, controller);
  let askedControl: Promise<unknown> | null = null;
  try {
    // Raise the session control request and agent question after the workflow run so arrival order
    // cannot accidentally produce the expected ranking.
    askedControl = client.callTool(
      { name: "request_session_control", arguments: { reason: CONTROL_REASON } },
      undefined,
      { timeout: 120_000 },
    );
    await ask(daemon, asker.cwd!, QUESTION);

    const mark = page.getByRole("button", { name: /^Inbox, 3 to answer/ });
    await expect(mark).toBeVisible({ timeout: 30_000 });
    await mark.click();

    const inbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expect(inbox).toBeVisible();
    await expectContentClearsBorder(inbox);

    const list = inbox.getByRole("listbox", { name: "Inbox items" });
    await expect.poll(() => groupLabels(list)).toEqual([
      "Questions from agents",
      "Session control requests",
      "Workflow runs · Needs you",
    ]);

    const options = list.getByRole("option");
    await expect(options).toHaveCount(3);
    await expect(options.nth(0)).toContainText(QUESTION);
    await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");
    await expect(options.nth(1)).toContainText("Asks to control your other sessions");
    await expect(options.nth(2)).toContainText("E2E workflow fixes");
    const upNext = inbox.locator(".inbox-split-upnext-row");
    await expect(upNext).toHaveCount(2);
    await expect(upNext.nth(0)).toContainText("Asks to control your other sessions");
    await expect(upNext.nth(1)).toContainText("E2E workflow fixes");
    await capture(page, "inbox-order-all-three");

    // The To answer tab preserves the exact same order.
    await inbox.getByRole("tab", { name: /^To answer/ }).click();
    await expect.poll(() => groupLabels(list)).toEqual([
      "Questions from agents",
      "Session control requests",
      "Workflow runs · Needs you",
    ]);
    await inbox.getByRole("tab", { name: /^All/ }).click();

    // Answering the only agent question moves selection directly to the session control request,
    // which now leads above the workflow run.
    await inbox.getByPlaceholder("Your answer…").fill("Use Oxlint.");
    await inbox.getByRole("button", { name: "Send answer" }).click();

    await expect.poll(() => groupLabels(list)).toEqual([
      "Session control requests",
      "Workflow runs · Needs you",
    ]);
    await expect(options).toHaveCount(2);
    await expect(options.nth(0)).toContainText("Asks to control your other sessions");
    await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");
    await expect(options.nth(1)).toContainText("E2E workflow fixes");
    await expect(inbox.getByRole("region", { name: "Session control request" })).toBeVisible();
    await capture(page, "inbox-order-no-questions");

    // Closing and reopening with no agent questions lands on the session control request first.
    await inbox.getByRole("button", { name: "Close (esc)" }).click();
    await expect(inbox).toBeHidden();
    await page.getByRole("button", { name: /^Inbox, 2 to answer/ }).click();
    await expect(inbox).toBeVisible();
    await expect.poll(() => groupLabels(list)).toEqual([
      "Session control requests",
      "Workflow runs · Needs you",
    ]);
    await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");
    await expect(inbox.getByRole("region", { name: "Session control request" })).toBeVisible();

    // Narrow stacked layout keeps the same order.
    await page.setViewportSize({ width: 640, height: 860 });
    await inbox.getByRole("button", { name: "‹ Inbox" }).click();
    await expect.poll(() => groupLabels(list)).toEqual([
      "Session control requests",
      "Workflow runs · Needs you",
    ]);

    // Cleanly settle the pending session control request so the MCP call resolves before teardown.
    await options.nth(0).click();
    await inbox.getByRole("button", { name: "Decline", exact: true }).click();
    await expect(askedControl).resolves.toBeDefined();
    askedControl = null;
  } finally {
    await client.close();
    if (askedControl) await askedControl.catch(() => undefined);
  }
});
