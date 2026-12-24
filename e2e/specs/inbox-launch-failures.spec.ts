import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { Locator, Page } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test } from "../fixtures/test.ts";

// A dispatch that did not start was a task error, a toast and a top bar figure: nothing in the
// attention inbox said why, how often, or what Mission Control would do about it. Under the
// `inbox-launch-failures` flag each open failure is a Did not start row. This fails a real
// dispatch at a real boundary - the fixture repository's origin points at a path that does not
// exist, so the daemon's own `git fetch origin` refuses it - and follows it into the inbox and
// back out through the launch failure's own Dismiss. Every agent is the fake: no model tokens.

const EVIDENCE = artifactsDir("inbox-launch-failures");
const FLAG = "inbox-launch-failures";

async function shoot(page: Page, name: string, target?: Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await (target ?? page).screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/inbox-launch-failures/${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

/** Point the fixture repository's origin somewhere unfetchable, and hand back the undo. */
function breakOrigin(daemon: DaemonHandle): () => void {
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", daemon.repo, ...args], { stdio: "pipe" }).toString().trim();
  const original = git("remote", "get-url", "origin");
  git("remote", "set-url", "origin", join(daemon.home, "no-such-origin.git"));
  return () => git("remote", "set-url", "origin", original);
}

test("a dispatch that did not start is a Did not start row in the inbox, and its Dismiss clears the row and the top bar", async ({
  dashboard,
  daemon,
}) => {
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();
  await expect(dashboard.getByRole("button", { name: "Dispatch" })).toBeVisible();
  const restore = breakOrigin(daemon);
  const title = "Plan the CSS skins work";
  try {
    await api(daemon, "/api/tasks", {
      repoRoot: daemon.repo,
      title,
      intent: `${title}, then report back.`,
      kind: "chat",
      agent: "claude",
      workflowId: null,
    });
    const count = dashboard.getByRole("button", { name: /1\s*did not start/ });
    await expect(count).toBeVisible();
    const tile = dashboard.getByRole("list", { name: "Did not start" }).getByRole("listitem").filter({ hasText: title });
    await expect(tile).toBeVisible();
    const inbox = dashboard.getByRole("dialog", { name: "Attention inbox" });

    // Off, the figure shows the board, exactly as it always did, and opens no inbox.
    await count.click();
    await expect(tile).toBeVisible();
    await expect(inbox).toHaveCount(0);

    // On, live and without a reload: the same figure opens the inbox on the failure's row.
    await api(daemon, "/api/feature-flags", { kind: "flag", id: FLAG, enabled: true }, "PUT");
    await expect(async () => {
      if (!(await inbox.isVisible())) await count.click({ timeout: 3000 });
      await expect(inbox).toBeVisible({ timeout: 3000 });
    }).toPass({ timeout: 30_000 });

    // Counted by did not start, never as an answer owed.
    await expect(inbox.locator(".modal-head")).toContainText("Nothing to answer");
    await expect(inbox.locator(".modal-head")).toContainText("1 did not start");
    const row = inbox.getByRole("region", { name: `${title} did not start`, exact: true });
    await expect(row).toBeVisible();
    await expect(row).toContainText(title);
    await expect(row).toContainText("chat · stopped while provisioning");
    await expect(row).toContainText(/git fetch origin|could not freeze/);
    await expect(row).toContainText("1 attempt failed");
    await expect(row).toContainText("Nothing will retry it until you press Retry.");
    await expect(row.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(row.getByRole("button", { name: "Show" })).toBeVisible();
    // Kept unbound on purpose (the operator's decision): no button on the row is a dialog default,
    // and the shortcut re-dispatches nothing.
    await expect(row.locator("[data-dialog-default]")).toHaveCount(0);
    const dispatches: string[] = [];
    dashboard.on("request", (request) => {
      if (request.method() === "POST" && /\/api\/launch-failures\/(retry|report|dismiss)/.test(request.url())) dispatches.push(request.url());
    });
    await dashboard.keyboard.press("ControlOrMeta+Enter");
    await dashboard.waitForTimeout(800);
    expect(dispatches, "the shortcut re-dispatches nothing").toEqual([]);
    await expect(row).toContainText("1 attempt failed");
    // The inbox's one header layout ("Session names in the inbox"): a row about no session leads
    // with its kind's mark and names what it is about, in the list row and in the pane header,
    // with "time · kind · what stopped it" below the name and Show at the name's right.
    const option = inbox.getByRole("listbox", { name: "Inbox items" }).getByRole("option").filter({ hasText: title });
    await expect(option.locator(".inbox-split-row-subject .inbox-subject-glyph")).toHaveText("⊘");
    await expect(option.locator(".inbox-split-row-subject .inbox-subject-name")).toHaveText(title);
    await expect(option.locator(".cs-mark")).toHaveCount(0);
    await expect(option.locator(".inbox-split-row-title")).toContainText("Did not start");
    const head = row.locator(".inbox-head");
    await expect(head.locator(".inbox-head-line > .inbox-glyph")).toHaveText("⊘");
    await expect(head.locator(".inbox-head-name")).toHaveText(title);
    await expect(head.locator(".inbox-head-actions").getByRole("button", { name: "Show" })).toBeVisible();
    await expect(head.locator(".inbox-head-fact")).toHaveText([/ago|just now/, "Did not start", "chat · stopped while provisioning"]);
    await shoot(dashboard, "01-did-not-start-row", inbox);
    // Listed under All only: the To answer tab agrees with "Nothing to answer".
    const toAnswer = inbox.getByRole("tab", { name: /To answer/ });
    await expect(toAnswer).toContainText("0");
    await toAnswer.click();
    await expect(inbox.getByRole("listbox", { name: "Inbox items" }).getByRole("option")).toHaveCount(0);
    await inbox.getByRole("tab", { name: /All/ }).click();
    await expect(row).toBeVisible();

    // Dismiss is the launch failure's own: the row, the top bar figure and the tile go together.
    await row.getByRole("button", { name: "Dismiss" }).click();
    await expect(row).toHaveCount(0);
    await expect(inbox.locator(".modal-head")).not.toContainText("did not start");
    await expect(dashboard.getByRole("button", { name: /did not start/ })).toHaveCount(0);
    await dashboard.keyboard.press("Escape");
    await expect(inbox).toHaveCount(0);
    await expect(tile).toHaveCount(0);
    // The reason stays on the task; only the request for attention is answered.
    const tasks = await api<Array<{ title: string; error: string | null; launchFailure: { dismissedAt: number | null } | null }>>(daemon, "/api/tasks");
    const failed = tasks.find((task) => task.title === title);
    expect(failed?.error).toMatch(/git fetch origin|could not freeze/);
    expect(failed?.launchFailure?.dismissedAt).not.toBeNull();
    await shoot(dashboard, "02-dismissed");
  } finally {
    restore();
  }
});

test("a Did not start row's Open report session closes the inbox before it opens the session", async ({
  dashboard,
  daemon,
}) => {
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: FLAG, enabled: true }, "PUT");
  await dashboard.reload();
  const restore = breakOrigin(daemon);
  const title = "Plan the cache work";
  try {
    await api(daemon, "/api/tasks", {
      repoRoot: daemon.repo, title, intent: `${title}, then report back.`, kind: "chat", agent: "claude", workflowId: null,
    });
    const count = dashboard.getByRole("button", { name: /1\s*did not start/ });
    await expect(count).toBeVisible();
    restore();
    const inbox = dashboard.getByRole("dialog", { name: "Attention inbox" });
    await count.click();
    await expect(inbox).toBeVisible();
    const row = inbox.getByRole("region", { name: `${title} did not start`, exact: true });
    await row.getByRole("button", { name: "Report bug" }).click();
    const confirm = dashboard.getByRole("dialog", { name: "Report this launch failure" });
    // The Report bug dialog's submit is a default already: the keyboard starts the report session.
    await confirm.getByRole("button", { name: "Start report session" }).focus();
    await dashboard.keyboard.press("ControlOrMeta+Enter");
    await expect(confirm).toBeHidden();
    if (!(await inbox.isVisible())) await count.click();
    const open = row.getByRole("button", { name: "Open report session" });
    await expect(open).toBeVisible({ timeout: 60_000 });
    // Retry and Dismiss keep the inbox open; an action that navigates leaves it first.
    await open.click();
    await expect(inbox).toHaveCount(0);
    await expect(dashboard.getByRole("tab", { name: "Conversation" })).toBeVisible();
    await expect(dashboard.getByText(`Report: ${title} did not start`).first()).toBeVisible();
  } finally {
    restore();
  }
});
