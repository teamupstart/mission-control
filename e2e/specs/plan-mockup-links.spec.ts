import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * What is at stake: a plan or decisions form (`request_plan_decisions`) that links to its
 * mock-ups opens them. The links used to render as inert anchors - a plan body was drawn with
 * no link handler, so only a `request_input` question's context opened Files - and clicking a
 * mock-up in the form the operator was deciding on did nothing at all.
 *
 * Real daemon, real routes, real SSE and the real built dashboard. The form is filed on the
 * channel the MCP tool uses; the mock-ups are git-ignored files in the session's own checkout,
 * where the mock-ups skill writes them; the agent is the suite's fake.
 */

const EVIDENCE = artifactsDir("plan-mockup-links");

async function capture(target: Locator, name: string, page: Page): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0, { timeout: 3000 }).catch(() => undefined);
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/plan-mockup-links/${name}.png`);
}

const token = (daemon: DaemonHandle) => readFileSync(join(daemon.home, "token"), "utf8").trim();

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

const PLACEMENT = "docs/mockups/editable-intent/placement-options.html";
const INTENT = "docs/mockups/editable-intent/intent-view.html";
const CARDS = "docs/mockups/editable-intent/inbox-cards.html";
/** Linked in the fragment form, which save keeps as written, but never written to the checkout. */
const GONE = "docs/mockups/editable-intent/gone.html";

/** The form's plan, with each spelling an agent writes for a checkout link, and two that are not. */
const PLAN = [
  "## The mock-ups",
  "",
  `- [Placement options: dialog, tab or drawer](${PLACEMENT})`,
  `- [The Intent view](./${INTENT}#editing)`,
  `- [Inbox cards](${CARDS}?v=2)`,
  "- [Design notes](https://example.com/notes)",
  "- [Jump to the decisions](#the-decisions)",
].join("\n");

/** Write the mock-ups where the mock-ups skill does: git-ignored, under the checkout's docs/mockups. */
function writeMockups(cwd: string): void {
  const dir = join(cwd, "docs/mockups/editable-intent");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".gitignore"), "*\n");
  for (const [file, heading] of [
    [PLACEMENT, "Placement options"],
    [INTENT, "Intent view mock-up"],
    [CARDS, "Inbox cards mock-up"],
  ] as const) {
    writeFileSync(join(cwd, file), `<!doctype html><title>${heading}</title><h1>${heading}</h1>\n`);
  }
}

async function fileForm(daemon: DaemonHandle, cwd: string): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({
      env: {},
      cwd,
      kind: "plan-decisions",
      title: "Intent plan: where the Intent view opens",
      body: PLAN,
      decisions: [{
        id: "placement",
        question: "Where does the Intent view open?",
        options: [{ id: "dialog", label: "A dialog" }, { id: "tab", label: "A tab" }],
      }],
    }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

/** Dispatch a task to the fake agent and wait until it has finished its turn. */
async function dispatch(daemon: DaemonHandle): Promise<Session> {
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: "Plan the Intent view", intent: "plan the intent view", kind: "ship",
    agent: "claude", runtime: "sdk", workflowId: null,
  });
  let session!: Session;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id)!;
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  return session;
}

async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const button = page.getByRole("button", { name: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await button.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

async function openReview(page: Page): Promise<Locator> {
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  await page.locator(".console-detail").getByRole("button", { name: "to review" }).click();
  const modal = page.getByRole("dialog", { name: "Review request" });
  await expect(modal).toBeVisible();
  await expectContentClearsBorder(modal);
  return modal;
}

/** The plan's body on a card. */
const planBody = (scope: Locator) => scope.locator("section.review .review-content");

/** The Files tab is showing `path`, rendered in its sandboxed preview. */
async function expectPreviewed(page: Page, path: string, heading: string): Promise<void> {
  await expect(
    page.getByRole("tablist", { name: "Session detail" }).getByRole("tab", { name: /Files$/ }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByRole("listbox", { name: "Session files" }).getByRole("option", { name: path }),
  ).toHaveAttribute("aria-selected", "true");
  const frame = page.locator(`iframe[title="Preview of ${path}"]`);
  await expect(frame).toHaveAttribute("sandbox", /.*/);
  expect(await frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
  await expect(page.frameLocator(`iframe[title="Preview of ${path}"]`).getByRole("heading", { name: heading })).toBeVisible();
}

test("a mock-up link in a plan-decisions form opens the file in Files, from the inbox and from the review modal", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  const session = await dispatch(daemon);
  writeMockups(session.cwd!);
  await fileForm(daemon, session.cwd!);
  await page.reload();
  await expect(page.locator("button.pulse-seg", { hasText: "to answer" }).locator(".pulse-n")).toHaveText("1");

  // From the inbox: the plain checkout-relative link.
  let inbox = await openInbox(page);
  const body = planBody(inbox);
  await expect(body.getByRole("heading", { name: "The mock-ups" })).toBeVisible();
  // Links that are not checkout files keep their behaviour: a web link leaves in a new tab and
  // an in-page anchor stays an anchor.
  await expect(body.getByRole("link", { name: "Design notes" })).toHaveAttribute("target", "_blank");
  await expect(body.getByRole("link", { name: "Jump to the decisions" })).toHaveAttribute("href", "#the-decisions");
  await capture(inbox, "01-inbox-plan-links", page);
  await body.getByRole("link", { name: "Placement options: dialog, tab or drawer" }).click();
  await expect(inbox).toBeHidden();
  await expectPreviewed(page, PLACEMENT, "Placement options");
  await capture(page.locator(".console-detail"), "02-files-preview-from-inbox", page);

  // A `./` prefix and a `#fragment` resolve to the same listed file.
  inbox = await openInbox(page);
  await planBody(inbox).getByRole("link", { name: "The Intent view" }).click();
  await expect(inbox).toBeHidden();
  await expectPreviewed(page, INTENT, "Intent view mock-up");

  // From the session's review modal: a `?query` suffix resolves too, and the form stays owed.
  const modal = await openReview(page);
  await planBody(modal).getByRole("link", { name: "Inbox cards" }).click();
  await expect(modal).toBeHidden();
  await expectPreviewed(page, CARDS, "Inbox cards mock-up");
  await expect(page.locator("button.pulse-seg", { hasText: "to answer" }).locator(".pulse-n")).toHaveText("1");
});

/*
 * The managed plan reader is its own tab, opened from the session's Files tab, and it carries
 * that session. A mock-up the plan links to in the checkout previews there, in the same
 * sandbox: from the plan's Markdown by its path, and from the plan's HTML by a plain link too.
 * `save_plan` stores that link as the `#checkout:<path>` fragment, the one form archives accept
 * outside the bundle. The plan's own bundle links still navigate the bundle.
 */
test("a managed plan opened from Files previews the checkout mock-ups its HTML and Markdown link to", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  const session = await dispatch(daemon);
  writeMockups(session.cwd!);
  const save = (planHtml: string) => fetch(`${daemon.baseURL}/mcp/plans/save`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({
      env: {}, sessionId: session.id, cwd: session.cwd, repoSlot: "repo-01", slug: "editable-intent",
      requestId: crypto.randomUUID(), expectedRevision: 0,
      files: [
        { name: "plan.md", content: `# Editable intent\n\n- [The Intent view](./${INTENT}#editing)\n- [Placement options](${PLACEMENT})\n- [Phases](phases.md)` },
        { name: "plan.html", content: planHtml },
        { name: "phases.md", content: "# Phases" },
        { name: "phases.html", content: "<h1>Phases</h1>" },
      ],
    }),
  });
  // A plain link to a checkout file that does not exist is a typo, refused at save.
  const typo = await save(`<!doctype html><h1>Editable intent</h1><a href="docs/mockups/editable-intent/pacement.html">Typo</a>`);
  expect(typo.status).toBe(400);
  expect(await typo.text()).toContain("pacement.html");
  const saved = await save(`<!doctype html><h1>Editable intent</h1><a href="./${CARDS}">Inbox cards</a> <a href="#checkout:${INTENT}">Intent view</a> <a href="README.md">Readme</a> <a href="phases.html">Phases page</a> <a href="#checkout:${GONE}">Gone</a>`);
  expect(saved.status, await saved.clone().text()).toBe(200);
  // The plain link saved, stored as the fragment the archive accepts; the explicit one is kept.
  const { manifest } = await saved.json() as { manifest: { planId: string } };
  const stored = await (await fetch(`${daemon.baseURL}/api/plans/${manifest.planId}/1/files/plan.html`)).text();
  expect(stored).toContain(`href="#checkout:${CARDS}"`);
  expect(stored).toContain(`href="#checkout:${INTENT}"`);
  expect(stored).toContain('href="phases.html"');
  // A checkout root file is linked too, because the checkout holds it.
  expect(stored).toContain('href="#checkout:README.md"');

  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  await page.getByRole("tablist", { name: "Session detail" }).getByRole("tab", { name: /Files$/ }).click();
  await page.getByRole("button", { name: "Refresh managed plans" }).click();
  const link = page.getByRole("link", { name: "editable-intent · revision 1" });
  await expect(link).toHaveAttribute("href", new RegExp(`&session=${encodeURIComponent(session.id)}$`));
  const opened = page.waitForEvent("popup");
  await link.click();
  const reader = await opened;
  const planPage = reader.frameLocator('iframe[title="Plan preview: plan.html"]');
  await expect(planPage.getByRole("heading", { name: "Editable intent" })).toBeVisible();

  // From the plan's HTML: a plain `./` link previews the mock-up in the reader's sandbox.
  await planPage.getByRole("link", { name: "Inbox cards" }).click();
  const cards = reader.locator(`iframe[title="Checkout preview: ${CARDS}"]`);
  await expect(reader.frameLocator(`iframe[title="Checkout preview: ${CARDS}"]`).getByRole("heading", { name: "Inbox cards mock-up" })).toBeVisible();
  expect(await cards.getAttribute("sandbox")).not.toContain("allow-same-origin");
  await capture(reader.locator("main"), "04-reader-html-checkout-preview", reader);
  await reader.getByRole("button", { name: "Back to the plan" }).click();
  // So does a link the plan wrote in the fragment form itself.
  await planPage.getByRole("link", { name: "Intent view" }).click();
  await expect(reader.frameLocator(`iframe[title="Checkout preview: ${INTENT}"]`).getByRole("heading", { name: "Intent view mock-up" })).toBeVisible();
  await reader.getByRole("button", { name: "Back to the plan" }).click();
  // And a checkout root file, which previews as its rendered Markdown.
  await planPage.getByRole("link", { name: "Readme" }).click();
  await expect(reader.getByRole("region", { name: "Checkout file README.md" }).locator("article")).toBeVisible();
  await reader.getByRole("button", { name: "Back to the plan" }).click();
  // A fragment link to a file the checkout does not hold says so instead of doing nothing.
  await planPage.getByRole("link", { name: "Gone" }).click();
  await expect(reader.getByRole("status").filter({ hasText: `${GONE} is not in this session's checkout.` })).toBeVisible();
  // A bundle link in the HTML still navigates the bundle.
  await planPage.getByRole("link", { name: "Phases page" }).click();
  await expect(reader.frameLocator('iframe[title="Plan preview: phases.html"]').getByRole("heading", { name: "Phases" })).toBeVisible();

  // A `./` prefix and a `#fragment` resolve to the listed mock-up, previewed in the sandbox.
  await reader.getByRole("navigation", { name: "Plan revision files" }).getByRole("button", { name: "plan.md", exact: true }).click();
  const article = reader.locator("article");
  await article.getByRole("link", { name: "The Intent view" }).click();
  const preview = reader.locator(`iframe[title="Checkout preview: ${INTENT}"]`);
  await expect(reader.frameLocator(`iframe[title="Checkout preview: ${INTENT}"]`).getByRole("heading", { name: "Intent view mock-up" })).toBeVisible();
  expect(await preview.getAttribute("sandbox")).not.toContain("allow-same-origin");
  await capture(reader.locator("main"), "03-reader-checkout-preview", reader);

  // Back to the plan, the plain path previews too, and a bundle link still navigates the bundle.
  await reader.getByRole("button", { name: "Back to the plan" }).click();
  await article.getByRole("link", { name: "Placement options" }).click();
  await expect(reader.frameLocator(`iframe[title="Checkout preview: ${PLACEMENT}"]`).getByRole("heading", { name: "Placement options" })).toBeVisible();
  // Choosing a plan file closes the preview and shows that file.
  const files = reader.getByRole("navigation", { name: "Plan revision files" });
  await files.getByRole("button", { name: "plan.md", exact: true }).click();
  await expect(reader.getByRole("button", { name: "Back to the plan" })).toHaveCount(0);
  await article.getByRole("link", { name: "Phases" }).click();
  await expect(article.getByRole("heading", { name: "Phases" })).toBeVisible();
  await reader.close();

  // The reader's checkout list answers late and fails, then answers late again after Retry.
  // A link clicked while the list loads is dropped when the reader chooses another plan file,
  // a failed list never calls a file missing, and a held link opens once the list arrives.
  let listings = 0;
  const gates = [0, 1].map(() => {
    let open = (): void => undefined;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { open, opened };
  });
  await page.context().route(`**/api/sessions/${encodeURIComponent(session.id)}/files`, async (route) => {
    let fromReader = false;
    try { fromReader = route.request().frame().url().includes("plan="); } catch { /* a worker request */ }
    if (!fromReader) return route.fallback();
    listings += 1;
    await gates[Math.min(listings, 2) - 1]!.opened;
    if (listings === 1) {
      return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "listing unavailable" }) });
    }
    return route.fallback();
  });
  const reopened = page.waitForEvent("popup");
  await link.click();
  const retried = await reopened;
  const planFiles = retried.getByRole("navigation", { name: "Plan revision files" });
  await planFiles.getByRole("button", { name: "plan.md", exact: true }).click();
  await retried.locator("article").getByRole("link", { name: "Placement options" }).click();
  await planFiles.getByRole("button", { name: "phases.md", exact: true }).click();
  gates[0]!.open();
  const failure = retried.getByRole("alert").filter({ hasText: "Could not list this session's checkout files" });
  await expect(failure).toContainText("listing unavailable");
  // The later choice stands: the dropped link did not replace phases.md with a preview.
  await expect(retried.locator("article").getByRole("heading", { name: "Phases" })).toBeVisible();
  await expect(retried.getByRole("button", { name: "Back to the plan" })).toHaveCount(0);
  // With the list failed, a link to a file that exists is not reported as missing.
  await planFiles.getByRole("button", { name: "plan.html", exact: true }).click();
  await retried.frameLocator('iframe[title="Plan preview: plan.html"]').getByRole("link", { name: "Intent view" }).click();
  await expect(retried.getByText("is not in this session's checkout")).toHaveCount(0);
  await failure.getByRole("button", { name: "Retry" }).click();
  await expect(failure).toHaveCount(0);
  await planFiles.getByRole("button", { name: "plan.md", exact: true }).click();
  await retried.locator("article").getByRole("link", { name: "Placement options" }).click();
  // Still loading: the click is held rather than sent off to the raw path.
  await expect(retried.locator("article").getByRole("heading", { name: "Editable intent" })).toBeVisible();
  gates[1]!.open();
  await expect(retried.frameLocator(`iframe[title="Checkout preview: ${PLACEMENT}"]`).getByRole("heading", { name: "Placement options" })).toBeVisible();
  expect(listings).toBe(2);
  await page.context().unrouteAll({ behavior: "ignoreErrors" });
  await retried.close();
});
