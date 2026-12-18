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
    const example = file === INTENT ? `
      <style>
        body { margin: 6% auto; padding: 0 6%; max-width: 880px; background: #10141a; color: #e7ebf1; font: 15px/1.6 system-ui }
        section { padding: 24px; background: #171c23; border: 1px solid #303846; border-radius: 12px }
        small { color: #939eae } a { color: #70b6ff }
      </style>
      <section><small>Current objective</small><h2>Review changes before dispatch</h2>
        <p>Show the original task alongside the proposed edit and keep the decision in the inbox.</p>
        <a href="inbox-cards.html">Compare inbox cards</a>
      </section>` : "";
    writeFileSync(join(cwd, file), `<!doctype html><title>${heading}</title><h1>${heading}</h1>${example}\n`);
  }
}

async function fileForm(daemon: DaemonHandle, cwd: string, kind: "plan-decisions" | "input" = "plan-decisions", body = PLAN): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({
      env: {},
      cwd,
      kind,
      title: "Intent plan: where the Intent view opens",
      body,
      decisions: [{
        id: "placement",
        allowOther: true,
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

async function openPreviewForm(
  page: Page,
  daemon: DaemonHandle,
  kind: "plan-decisions" | "input",
  body = PLAN,
  prepare?: (cwd: string) => void,
) {
  const session = await dispatch(daemon);
  writeMockups(session.cwd!);
  prepare?.(session.cwd!);
  await fileForm(daemon, session.cwd!, kind, body);
  const result = await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "inbox-file-previews", enabled: true },
  });
  expect(result.ok()).toBe(true);
  await page.reload();
  const inbox = await openInbox(page);
  const preview = page.getByRole("dialog", { name: "Inbox file preview" });
  const back = preview.getByRole("button", { name: /Back to inbox/ });
  return { session, inbox, preview, back };
}

test("inbox previews render images, follow Markdown links to plain text in place and reveal an offscreen source line", async ({ dashboard: page, daemon }) => {
  const guide = [
    "# Release guide", "", "[Read the build log](run.txt)", "",
    ...Array.from({ length: 120 }, (_, index) => `- Check build ${index + 1}`),
    "",
  ];
  const targetLine = guide.length + 1;
  guide.push("**Review this step**", "", "Confirm the release.");
  const body = [
    "[Diagram](diagram.svg)",
    "[Guide](guide.md)",
    "[Index](docs/index.md)",
    `[Source line](guide.md#L${targetLine})`,
    "[Log](run.txt)",
  ].join("\n\n");
  const { inbox, preview, back } = await openPreviewForm(page, daemon, "input", body, cwd => {
    writeFileSync(join(cwd, "diagram.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="green"/></svg>');
    writeFileSync(join(cwd, "guide.md"), guide.join("\n"));
    writeFileSync(join(cwd, "docs/index.md"), "[Check the release](guide.md#L42)");
    writeFileSync(join(cwd, "docs/guide.md"), "\n".repeat(41) + "Release checkpoint");
    writeFileSync(join(cwd, "run.txt"), "Build finished <successfully>");
  });
  const diagram = inbox.getByRole("link", { name: "Diagram" });
  await diagram.click();
  await expectContentClearsBorder(preview);
  const image = preview.getByRole("img", { name: "diagram.svg" });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(80);
  await test.step("Escape from the preview header returns focus to the Diagram link", async () => {
    await back.focus();
    await expect(back).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(preview).toBeHidden();
    await expect(diagram).toBeFocused();
  });
  await inbox.getByRole("link", { name: "Guide" }).click();
  await expect(preview.getByRole("heading", { name: "Release guide" })).toBeVisible();
  await expect(preview.locator("article strong")).toHaveText("Review this step");
  const dialog = await preview.elementHandle();
  await preview.getByRole("link", { name: "Read the build log" }).click();
  await expect(preview.getByText("run.txt", { exact: true })).toBeVisible();
  await expect(preview.locator("pre")).toHaveText("Build finished <successfully>");
  expect(await preview.evaluate((current, original) => current === original, dialog)).toBe(true);
  await capture(preview, "markdown-link-destination", page);
  await back.click();
  await test.step("A relative line link highlights the sibling file, even with a matching root filename", async () => {
    await inbox.getByRole("link", { name: "Index" }).click();
    await preview.getByRole("link", { name: "Check the release" }).click();
    await expect(preview.getByText("docs/guide.md:42", { exact: true })).toBeVisible();
    await expect(preview.locator("pre mark")).toHaveText("Release checkpoint");
    await capture(preview, "relative-line", page);
    await back.click();
  });
  await inbox.getByRole("link", { name: "Source line" }).click();
  await expect(preview.locator("pre")).toContainText("# Release guide");
  const highlight = preview.locator("pre mark");
  await expect(highlight).toHaveText("**Review this step**");
  await expect(highlight).toBeInViewport({ ratio: 1 });
  // Reconstruct the line's unscrolled position to prove it started below the scrollport.
  const position = await highlight.evaluate(mark => {
    const body = mark.closest(".modal-body")!;
    const top = mark.getBoundingClientRect().top - body.getBoundingClientRect().top;
    return { initialTop: top + body.scrollTop, height: body.clientHeight };
  });
  expect(position.initialTop).toBeGreaterThan(position.height);
  await capture(preview, "markdown-offscreen-line", page);
  await back.click();
  await inbox.getByRole("link", { name: "Log" }).click();
  await expect(preview.locator("pre")).toBeVisible();
  await expect(preview.locator("pre")).toHaveText("Build finished <successfully>");
});

test("Markdown preview wraps bold prose and keeps the draft on missing links while web links open separately", async ({ dashboard: page, daemon }) => {
  const url = "https://example.com/notes";
  const { inbox, preview, back } = await openPreviewForm(page, daemon, "input", "[Index](docs/index.md)", cwd => {
    writeFileSync(join(cwd, "docs/index.md"), [
      "# Release checklist",
      `**${"Review the build results before continuing. ".repeat(8).trim()}**`,
      `[Missing guide](./missing.md) · [Web notes](${url}) · [Source](./guide.md:12) · [Literal](guide.md#L42)`,
    ].join("\n\n"));
    writeFileSync(join(cwd, "docs/guide.md"), "\n".repeat(11) + "Sibling checkpoint");
    writeFileSync(join(cwd, "docs/guide.md#L42"), "Literal filename");
    writeFileSync(join(cwd, "guide.md"), "Wrong root file");
  });
  await page.context().route(url, route => route.fulfill({ contentType: "text/html", body: "<h1>Web notes</h1>" }));
  const draft = inbox.getByPlaceholder("Type your own answer directly, or pick an option above…");
  await draft.fill("Retain my feedback");
  const index = inbox.getByRole("link", { name: "Index" });
  const dashboardUrl = page.url();
  await index.click();
  await expectContentClearsBorder(preview);
  const article = preview.locator("article");
  await expect(article.getByRole("heading", { name: "Release checklist" })).toBeVisible();
  const newPages: Page[] = [];
  const recordPage = (opened: Page) => { newPages.push(opened); };
  page.context().on("page", recordPage);
  await test.step("The missing Markdown link opens no tab and keeps the preview in place", async () => {
    await article.getByRole("link", { name: "Missing guide" }).click();
    await expect(page).toHaveURL(dashboardUrl);
    await expect(article.getByRole("heading", { name: "Release checklist" })).toBeVisible();
    expect(newPages).toHaveLength(0);
  });
  expect(await article.locator("strong").evaluate(el => el.getClientRects().length)).toBeGreaterThan(1);
  expect(await article.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await capture(preview, "markdown-unresolved", page);
  const opened = page.waitForEvent("popup");
  await article.getByRole("link", { name: "Web notes" }).click();
  const popup = await opened;
  await expect(popup).toHaveURL(url);
  await popup.close();
  await article.getByRole("link", { name: "Source" }).click();
  await expect(preview.getByText("docs/guide.md:12", { exact: true })).toBeVisible();
  await expect(preview.locator("pre mark")).toHaveText("Sibling checkpoint");
  await back.click();
  await index.click();
  await article.getByRole("link", { name: "Literal" }).click();
  await expect(preview.getByText("docs/guide.md#L42", { exact: true })).toBeVisible();
  await expect(preview.locator("pre")).toHaveText("Literal filename");
  await back.click();
  await expect(index).toBeFocused();
  await expect(draft).toHaveValue("Retain my feedback");
  // Keep observing through the rest of the flow to catch a delayed or short-lived tab.
  page.context().off("page", recordPage);
  expect(newPages).toHaveLength(1);
  expect(newPages[0]).toBe(popup);
});

test("inbox web links open separately and preview navigation accepts only listed checkout files", async ({ dashboard: page, daemon }) => {
  const { inbox, preview } = await openPreviewForm(page, daemon, "plan-decisions", PLAN, cwd => {
    writeFileSync(join(cwd, INTENT), `<a href="#checkout:${CARDS}">Open checkout reference</a>`);
    writeFileSync(join(cwd, CARDS), `<h1>Cards</h1><a href="#checkout:${GONE}">Missing variant</a>`);
  });
  const url = "https://example.com/notes";
  await page.context().route(url, route => route.fulfill({ contentType: "text/html", body: "<h1>External notes</h1>" }));
  const opened = page.waitForEvent("popup");
  await inbox.getByRole("link", { name: "Design notes" }).click();
  const popup = await opened;
  await expect(popup).toHaveURL(url);
  await expect(popup.getByRole("heading", { name: "External notes" })).toBeVisible();
  await popup.close();
  await expect(preview).toHaveCount(0);
  await inbox.getByRole("link", { name: "The Intent view" }).click();
  await expectContentClearsBorder(preview);
  const frame = preview.frameLocator("iframe");
  await frame.getByRole("link", { name: "Open checkout reference" }).click();
  await expect(preview.getByText(CARDS, { exact: true })).toBeVisible();
  const heading = frame.getByRole("heading", { name: "Cards" });
  await expect(heading).toBeVisible();
  // Wait for the sandbox link message to reach the parent before asserting no navigation.
  const received = page.evaluate(href => new Promise<void>(resolve => {
    window.addEventListener("message", function listener(event) {
      if (event.data?.href !== href) return;
      window.removeEventListener("message", listener);
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  }), `#checkout:${GONE}`);
  await frame.getByRole("link", { name: "Missing variant" }).click();
  await received;
  await expect(preview.getByText(CARDS, { exact: true })).toBeVisible();
  await expect(heading).toBeVisible();
});

for (const failure of [
  { name: "returned error", status: 404, json: { error: "This mock-up was removed." }, alert: "This mock-up was removed." },
  { name: "rejected fetch", alert: "Failed to fetch" },
  { name: "invalid document", status: 200, json: null, alert: "This file cannot be previewed here." },
  { name: "document error", status: 200, json: { path: INTENT, error: "File too large." }, alert: "File too large." },
  { name: "no text or image", status: 200, json: { path: INTENT, text: null }, alert: "This file cannot be previewed here." },
] as const) {
  test(`inbox preview reports a file read with ${failure.name} and preserves the draft`, async ({ dashboard: page, daemon }) => {
    const { session, inbox, preview, back } = await openPreviewForm(page, daemon, "input");
    const draft = inbox.getByPlaceholder("Type your own answer directly, or pick an option above…");
    await draft.fill("Keep the original layout");
    const url = `${daemon.baseURL}/api/sessions/${encodeURIComponent(session.id)}/file?path=${encodeURIComponent(INTENT)}`;
    await page.route(url, route => "status" in failure
      ? route.fulfill({ status: failure.status, json: failure.json })
      : route.abort("failed"));
    await inbox.getByRole("link", { name: "The Intent view" }).click();
    await expectContentClearsBorder(preview);
    await expect(preview.getByRole("alert")).toBeVisible();
    await expect(preview.getByRole("alert")).toHaveText(failure.alert);
    if (failure.name === "returned error") await capture(preview, "file-read-error", page);
    if (failure.name === "invalid document") await capture(preview, "invalid-document", page);
    await back.click();
    await expect(preview).toBeHidden();
    await expect(draft).toBeVisible();
    await expect(draft).toHaveValue("Keep the original layout");
  });
}

test("dismissing a pending checkout read keeps the preview closed and restores link focus and draft", async ({ dashboard: page, daemon }) => {
  const { session, inbox, preview, back } = await openPreviewForm(page, daemon, "input");
  const draft = inbox.getByPlaceholder("Type your own answer directly, or pick an option above…");
  await draft.fill("Keep the original layout");
  const link = inbox.getByRole("link", { name: "The Intent view" });
  const url = `${daemon.baseURL}/api/sessions/${encodeURIComponent(session.id)}/file?path=${encodeURIComponent(INTENT)}`;
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(url, async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    held.resolve();
    await release.promise;
    if (!route.request().failure()) await route.fulfill({ response });
  }, { times: 1 });
  try {
    await link.click();
    await held.promise;
    await expectContentClearsBorder(preview);
    const loading = preview.getByRole("status");
    await expect(loading).toBeVisible();
    await expect(loading).toHaveText(`Loading ${INTENT}…`);
    await capture(preview, "pending-checkout-read", page);
    // The browser may abort the read on close or finish it once the response is released.
    const settled = Promise.race([
      page.waitForEvent("requestfailed", request => request.url() === url),
      page.waitForEvent("requestfinished", request => request.url() === url),
    ]);
    await back.click();
    await expect(preview).toHaveCount(0);
    release.resolve();
    await settled;
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(preview).toHaveCount(0);
    await expect(link).toBeFocused();
    await expect(draft).toHaveValue("Keep the original layout");
  } finally {
    release.resolve();
  }
});

test("inbox preview closes on live session removal with previews still enabled", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  const { session, inbox, preview } = await openPreviewForm(page, daemon, "plan-decisions");
  await inbox.getByRole("link", { name: "The Intent view" }).click();
  await expectContentClearsBorder(preview);
  await expect(preview.frameLocator("iframe").getByRole("heading", { name: "Intent view mock-up" })).toBeVisible();
  await api(daemon, `/api/sessions/${encodeURIComponent(session.id)}/kill`, {});
  await expect.poll(async () => (await api<Session[]>(daemon, "/api/sessions")).some(s => s.id === session.id),
    { timeout: 60_000 }).toBe(false);
  await expect(preview).toHaveCount(0);
  await expect(inbox).toBeVisible();
});

for (const kind of ["plan-decisions", "input"] as const) {
  test(`inbox file previews preserve the ${kind} draft and return focus to the link`, async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1200, height: 560 });
    const { session, inbox, preview } = await openPreviewForm(page, daemon, kind);
    const choice = inbox.getByRole("radio", { name: /A dialog/ });
    await choice.check();
    const draft = inbox.getByPlaceholder("Add constraints, tweaks, or a note for the agent (optional)…");
    await draft.fill("Keep the decision visible");
    const link = inbox.getByRole("link", { name: "The Intent view" });
    await link.focus();
    await expect(link).toHaveAccessibleDescription(`Preview ./${INTENT}#editing here`);
    const pane = inbox.locator(".inbox-split-pane");
    const scroll = await pane.evaluate(el => el.scrollTop);
    expect(scroll).toBeGreaterThan(0);
    await link.press("Enter");
    await expectContentClearsBorder(preview);
    await expect(inbox).toBeVisible();
    const frame = preview.locator("iframe");
    await expect(frame).toHaveAttribute("title", `Checkout preview: ${INTENT}`);
    expect(await frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    const heading = frame.contentFrame().getByRole("heading", { name: "Intent view mock-up" });
    await expect(heading).toBeVisible();
    await test.step("Preview reaches all four viewport edges within one CSS pixel", async () => {
      const bounds = (await preview.boundingBox())!;
      const viewport = page.viewportSize()!;
      expect(Math.abs(bounds.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(bounds.x + bounds.width - viewport.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(bounds.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(bounds.y + bounds.height - viewport.height)).toBeLessThanOrEqual(1);
    });
    if (kind === "plan-decisions") {
      await capture(page.locator("body"), "full-window-preview", page);
      await heading.click();
      await page.keyboard.press("Escape");
    } else {
      await test.step("Switching checkout files clears the old frame while the next file loads", async () => {
        const release = Promise.withResolvers<void>();
        const url = `${daemon.baseURL}/api/sessions/${encodeURIComponent(session.id)}/file?path=${encodeURIComponent(CARDS)}`;
        await page.route(url, async route => {
          await release.promise;
          await route.continue();
        }, { times: 1 });
        try {
          await frame.contentFrame().getByRole("link", { name: "Compare inbox cards" }).click();
          await expect(preview.getByRole("status")).toHaveText(`Loading ${CARDS}…`);
          await expect(frame).toHaveCount(0);
          await capture(preview, "switch-checkout-file", page);
        } finally {
          release.resolve();
        }
      });
      await expect(frame.contentFrame().getByRole("heading", { name: "Inbox cards mock-up" })).toBeVisible();
      await preview.getByRole("button", { name: /Back to inbox/ }).click();
    }
    await expect(preview).toBeHidden();
    await expect(link).toBeFocused();
    await expect(choice).toBeChecked();
    await expect(draft).toHaveValue("Keep the decision visible");
    expect(await pane.evaluate(el => el.scrollTop)).toBe(scroll);
    if (kind === "plan-decisions") {
      await capture(inbox, "returned-to-plan", page);
      await link.click();
      await expect(preview).toBeVisible();
      const disabled = await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
        data: { kind: "flag", id: "inbox-file-previews", enabled: false },
      });
      expect(disabled.ok()).toBe(true);
      await expect(preview).toBeHidden();
      await expect(link).toHaveAccessibleDescription(`Open ./${INTENT}#editing in this session's files`);
      await expect(draft).toHaveValue("Keep the decision visible");
    }
  });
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

/**
 * A relative checkout link is claimed only once the session's file listing says the file exists.
 * Clicked before that answer, the anchor used to let the browser follow its relative href, which
 * reloaded the dashboard and closed the inbox: the flake these preview tests hit under load. The
 * listing is held here so the click always lands first.
 */
test("a checkout link clicked before its file check answers waits for it instead of reloading the dashboard", async ({ dashboard: page, daemon }) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.context().route(/\/api\/sessions\/[^/?]+\/files(\?.*)?$/, async (route) => {
    await held;
    await route.continue();
  });
  const { inbox, preview } = await openPreviewForm(page, daemon, "input", "[Held guide](guide.md)", (cwd) => {
    writeFileSync(join(cwd, "guide.md"), "# Held guide heading\n");
  });
  const dashboardUrl = page.url();
  await inbox.getByRole("link", { name: "Held guide" }).click();
  // The check is still out: the click is held, the dashboard has not navigated, the inbox stays.
  await expect(page).toHaveURL(dashboardUrl);
  await expect(inbox).toBeVisible();
  await expect(preview).toHaveCount(0);
  release();
  await expectContentClearsBorder(preview);
  await expect(preview.getByRole("heading", { name: "Held guide heading" })).toBeVisible();
  await expect(page).toHaveURL(dashboardUrl);
  await page.context().unrouteAll({ behavior: "ignoreErrors" });
});

/**
 * The negative half of the held click: a link that looks like a checkout file but is not in the
 * listing. Clicked while the listing is held, then released without it, the click must neither
 * navigate the dashboard nor open a preview. A second link to a listed file then opens, which
 * proves the listing did arrive while the first click stayed inert.
 */
test("a held click on a checkout link the listing turns out not to contain stays put and opens nothing", async ({ dashboard: page, daemon }) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const listing = /\/api\/sessions\/[^/?]+\/files(\?.*)?$/;
  await page.context().route(listing, async (route) => {
    await held;
    await route.continue();
  });
  const { inbox, preview } = await openPreviewForm(page, daemon, "input", "[Absent guide](absent-guide.md)\n\n[Present guide](present-guide.md)", (cwd) => {
    writeFileSync(join(cwd, "present-guide.md"), "# Present guide heading\n");
  });
  const dashboardUrl = page.url();
  await inbox.getByRole("link", { name: "Absent guide" }).click();
  await expect(page).toHaveURL(dashboardUrl);
  await expect(inbox).toBeVisible();
  const listed = page.waitForResponse((response) => listing.test(new URL(response.url()).pathname) && response.ok());
  release();
  await listed;
  // The listing has answered without the file: the held click is declined, so nothing moved.
  await expect(page).toHaveURL(dashboardUrl);
  await expect(inbox).toBeVisible();
  await expect(preview).toHaveCount(0);
  // The same listing claims a file it does contain, so the first click was declined, not lost.
  await inbox.getByRole("link", { name: "Present guide" }).click();
  await expectContentClearsBorder(preview);
  await expect(preview.getByRole("heading", { name: "Present guide heading" })).toBeVisible();
  await expect(preview.getByText("absent-guide.md")).toHaveCount(0);
  await expect(page).toHaveURL(dashboardUrl);
  await page.context().unrouteAll({ behavior: "ignoreErrors" });
});
