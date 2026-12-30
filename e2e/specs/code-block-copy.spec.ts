import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import type { ManagedPlanRevision } from "../../src/shared/managed-plans.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * What is at stake: with the `code-block-copy` preview on, every fenced block an operator reads
 * in the conversation, a plan or a report has a Copy button in its corner that puts exactly the
 * block's text on the clipboard and says Copied. The Files preview, which is for reading a
 * file as it is, never grows one, and with the preview off nothing changes anywhere.
 *
 * Real daemon, real routes and the real built dashboard; the agent is the suite's fake, which
 * echoes the prompt it is sent, so a fence in the operator's message comes back as an assistant
 * turn to copy from.
 */

const COMMAND = 'npm test -- --grep "a b"\n  --reporter=dot\n';
const FENCE = "```bash\n" + COMMAND + "```";

const token = (daemon: DaemonHandle) => readFileSync(join(daemon.home, "token"), "utf8").trim();

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

async function setFlag(daemon: DaemonHandle, id: string, enabled: boolean): Promise<void> {
  await api(daemon, "/api/feature-flags", { kind: "flag", id, enabled }, "PUT");
}

async function startSession(daemon: DaemonHandle): Promise<Session> {
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: "Copy code", intent: "copy code", kind: "ship",
    agent: "claude", runtime: "sdk", workflowId: null,
  });
  let session!: Session;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id)!;
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  return session;
}

/** Read the real clipboard from a page that is not the one under test. */
async function clipboardText(page: Page, daemon: DaemonHandle): Promise<string> {
  const reader = await page.context().newPage();
  await reader.goto(`${daemon.baseURL}/#/fleet`);
  const text = await reader.evaluate(() => navigator.clipboard.readText());
  await reader.close();
  return text;
}

const copyButton = (scope: Locator) => scope.getByRole("button", { name: /^Cop(y|ied)$/ });

test("the Copy button copies a fenced block exactly, in the conversation, plans and reports, and never in the Files preview", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  // Granted before the first click: an ungranted `writeText` waits on a prompt nobody answers.
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const session = await startSession(daemon);
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const detail = page.locator(".console-detail");
  const reply = detail.getByPlaceholder(/^Reply to this session/);
  await expect(reply).toBeEnabled();
  await reply.fill("run it:\n\n" + FENCE);
  await reply.press("Enter");
  // The assistant turn that echoes the fence; the operator's own turn is not the one to copy from.
  const turn = detail.locator(".turn-text", { hasText: "Mock reply to: run it:" });
  await expect(turn.locator("pre")).toBeVisible();

  // On by default: the button is already present without enabling any flag.
  const button = copyButton(turn);
  await expect(button).toHaveCount(1);
  // Explicit off hides it live, and switching back on restores it.
  await setFlag(daemon, "code-block-copy", false);
  await expect(copyButton(detail)).toHaveCount(0);
  await setFlag(daemon, "code-block-copy", true);
  await expect(button).toHaveCount(1);
  await expect(button).toHaveAccessibleName("Copy");
  await expect(button).toHaveAccessibleDescription("Copy");
  // The controls sit in a band above the code, never over it, so a long first line stays readable.
  const controls = await button.boundingBox();
  const firstLine = await turn.locator("pre code").boundingBox();
  expect(controls!.y + controls!.height, "the button ends above the first line of code").toBeLessThanOrEqual(firstLine!.y);
  await button.hover();
  await expect(page.locator(".tooltip")).toHaveText("Copy");
  await button.click();
  await expect(copyButton(turn)).toHaveAccessibleName("Copied");
  await expect(turn.getByText("Copied", { exact: true })).toBeVisible();
  expect(await clipboardText(page, daemon)).toBe(COMMAND);
  // The hold ends and the control returns to its resting name.
  await expect(copyButton(turn)).toHaveAccessibleName("Copy", { timeout: 6000 });

  // A refused copy says so beside the button.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error("Write permission denied.")) },
    });
    document.execCommand = () => false;
  });
  await copyButton(turn).click();
  await expect(turn.getByRole("alert")).toContainText(/\S/);
  await expect(copyButton(turn)).toHaveAccessibleName("Copy");

  // Plans: a managed plan opens in the reader, whose Markdown fences take the button too.
  const plan = await fetch(daemon.baseURL + "/mcp/plans/save", {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({
      env: {}, sessionId: session.id, cwd: session.cwd, repoSlot: "repo-01", slug: "copy-plan",
      requestId: randomUUID(), expectedRevision: 0,
      files: [
        { name: "plan.md", content: "# Copy plan\n\n" + FENCE + "\n" },
        { name: "plan.html", content: "<!doctype html><h1>Copy plan</h1>" },
      ],
    }),
  });
  expect(plan.status, await plan.clone().text()).toBe(200);
  const saved = await plan.json() as ManagedPlanRevision & { preview: string };
  const planPage = await page.context().newPage();
  let readerStreams = 0;
  const watchReader = (reader: Page) => reader.on("request", request => {
    if (new URL(request.url()).pathname === "/events") readerStreams++;
  });
  watchReader(planPage);
  await planPage.goto(daemon.baseURL + saved.preview);
  await planPage.getByRole("navigation", { name: "Plan revision files" }).getByRole("button", { name: "plan.md", exact: true }).click();
  const planArticle = planPage.locator("article");
  await expect(planArticle.getByRole("heading", { name: "Copy plan" })).toBeVisible();
  await expect(copyButton(planArticle)).toHaveCount(1);
  const second = await page.context().newPage();
  watchReader(second);
  await second.goto(daemon.baseURL + saved.preview);
  await second.getByRole("navigation", { name: "Plan revision files" }).getByRole("button", { name: "plan.md", exact: true }).click();
  const secondArticle = second.locator("article");
  await expect(copyButton(secondArticle)).toHaveCount(1);
  expect(readerStreams).toBe(1);
  await setFlag(daemon, "code-block-copy", false);
  await expect(copyButton(secondArticle)).toHaveCount(0);
  await expect(copyButton(planArticle)).toHaveCount(0);
  await setFlag(daemon, "code-block-copy", true);
  await expect(copyButton(planArticle)).toHaveCount(1);
  await expect(copyButton(secondArticle)).toHaveCount(1);
  await planPage.close();
  await expect.poll(() => readerStreams).toBe(2);
  await setFlag(daemon, "code-block-copy", false);
  await expect(copyButton(secondArticle)).toHaveCount(0);
  await second.close();
  await setFlag(daemon, "code-block-copy", true);

  // Reports: the report body, and the document an agent attached.
  writeFileSync(join(session.cwd!, "notes.md"), "# Release notes\n\n" + FENCE + "\n");
  const posted = await fetch(daemon.baseURL + "/mcp/reports", {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({ env: {}, cwd: session.cwd, title: "Copy report", body: "Run:\n\n" + FENCE, file: "notes.md" }),
  });
  expect(posted.status, await posted.clone().text()).toBe(200);
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await page.locator("button.pulse-seg", { hasText: "to read" }).click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  await inbox.getByRole("listbox", { name: "Inbox items" }).getByRole("option", { name: /Copy report/ }).click();
  const card = inbox.getByRole("region", { name: "Selected item" }).getByRole("article", { name: "Report: Copy report" });
  await expect(copyButton(card)).toHaveCount(1);
  await card.getByRole("button", { name: "Open report" }).click();
  const reader = page.getByRole("dialog", { name: "Report document: Copy report" });
  await expect(reader.getByRole("heading", { name: "Release notes" })).toBeVisible({ timeout: 20_000 });
  await expect(copyButton(reader)).toHaveCount(1);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(inbox).toBeHidden();

  // Files preview: the same fence, and no button.
  mkdirSync(join(session.cwd!, "docs"), { recursive: true });
  writeFileSync(join(session.cwd!, "docs/copy.md"), "# Files copy\n\n" + FENCE + "\n");
  const tabs = detail.getByRole("tablist", { name: "Session detail" });
  await tabs.getByRole("tab", { name: /Files$/ }).click();
  await page.getByRole("listbox", { name: "Session files" }).getByRole("option", { name: "docs/copy.md" }).click();
  const preview = page.locator("article.file-markdown-preview");
  await expect(preview.locator("pre code")).toContainText("--reporter=dot");
  await expect(copyButton(preview)).toHaveCount(0);

  // Off again, live: the conversation loses it.
  await tabs.getByRole("tab").first().click();
  await expect(copyButton(turn)).toHaveCount(1);
  await setFlag(daemon, "code-block-copy", false);
  await expect(copyButton(detail)).toHaveCount(0);
});
