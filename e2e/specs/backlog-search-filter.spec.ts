import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

/**
 * Backlog search and filtering (issue #1395), on both surfaces that draw the backlog: the
 * Board's Backlog column and the Line's Backlog drawer.
 *
 * The seeded backlog covers each facet value once over: two ready tasks with autopilot on and
 * off, one task blocked on another, and one task only a label search can find. No model
 * tokens - nothing here dispatches.
 */

const EVIDENCE = artifactsDir("backlog-search-filter");

async function shoot(target: Page | Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/backlog-search-filter/${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string, body: unknown, method: "POST" | "PUT" = "POST"): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${text}`);
  return JSON.parse(text) as T;
}

function file(daemon: DaemonHandle, title: string, over: Record<string, unknown> = {}) {
  return api<{ id: string }>(daemon, "/api/tasks", {
    repoRoot: daemon.repo,
    title,
    intent: `Whatever "${title}" is for.`,
    backlog: true,
    workflowId: null,
    ...over,
  });
}

async function seed(daemon: DaemonHandle): Promise<void> {
  const task = (title: string, over: Record<string, unknown> = {}) => file(daemon, title, over);
  const base = await task("Fix GitHub auth refresh");
  await task("Rotate Codex auth token", { enabled: false });
  await task("Build on the auth fix", { dependencies: [{ type: "task", taskId: base.id, mode: "merge" }] });
  await task("Tidy the changelog script", { labels: ["docs"] });
}

const titles = (scope: Locator, selector: string): Promise<string[]> =>
  scope.locator(selector).allInnerTexts();

test("the Board's Backlog column searches and filters by dependencies and autopilot", async ({
  dashboard,
  daemon,
}) => {
  await seed(daemon);
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();

  const column = dashboard.locator("section.board-backlog");
  const cards = column.locator(".bl-card");
  const count = column.locator(".board-col-n");
  await expect(cards).toHaveCount(4);
  await expect(count).toHaveText("4");

  // ---- search: title, and a label the title does not carry ----
  await column.getByRole("button", { name: "Search the backlog" }).click();
  const search = column.getByRole("textbox", { name: "Search backlog tasks" });
  await expect(search).toBeFocused();
  // The input has no outline of its own, so the field carries a visible focus ring.
  await expect(column.locator(".bl-filter-search")).not.toHaveCSS("box-shadow", "none");
  await search.fill("auth");
  await expect(cards).toHaveCount(3);
  await expect(count).toHaveText("3 of 4");
  await expect(column.locator("mark.bl-hit").first()).toHaveText("auth");
  await expect(column.getByRole("status")).toHaveText("1 task hidden by search and filters. Clear");

  // ---- the dependencies facet ----
  const filter = column.getByRole("button", { name: /^Filter the backlog/ });
  await filter.click();
  const menu = dashboard.getByRole("menu", { name: "Backlog filters" });
  await expect(menu).toBeVisible();
  // The column's button can sit at the window's left edge; the menu stays inside the window.
  const box = await menu.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= dashboard.viewportSize()!.width).toBe(true);
  // Counts reflect the search, so they say what checking the row would show.
  await expect(menu.getByRole("menuitemcheckbox", { name: /^Ready to start/ })).toContainText("2");
  await expect(menu.getByRole("menuitemcheckbox", { name: /^Blocked/ })).toContainText("1");
  await menu.getByRole("menuitemcheckbox", { name: /^Blocked/ }).click();
  await expect(menu.getByRole("menuitemcheckbox", { name: /^Blocked/ })).toHaveAttribute("aria-checked", "true");
  expect(await titles(column, ".bl-title")).toEqual(["Build on the auth fix"]);

  await menu.getByRole("menuitemcheckbox", { name: /^Blocked/ }).click();
  await menu.getByRole("menuitemcheckbox", { name: /^Ready to start/ }).click();
  expect(await titles(column, ".bl-title")).toEqual(["Fix GitHub auth refresh", "Rotate Codex auth token"]);

  // ---- the autopilot facet, combined with the first ----
  await menu.getByRole("menuitemcheckbox", { name: /^Autopilot off/ }).click();
  expect(await titles(column, ".bl-title")).toEqual(["Rotate Codex auth token"]);
  await expect(count).toHaveText("1 of 4");
  await expect(filter).toHaveAccessibleName("Filter the backlog, 2 active");
  await shoot(dashboard, "board-filter-menu");

  // Escape closes the menu and leaves the filters and search in place.
  await dashboard.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(column.getByRole("button", { name: "Remove filter: Ready to start" })).toBeVisible();
  await expect(column.getByRole("button", { name: "Remove filter: Autopilot off" })).toBeVisible();
  await shoot(column, "board-filtered-column");

  await column.getByRole("button", { name: "Remove filter: Autopilot off" }).click();
  expect(await titles(column, ".bl-title")).toEqual(["Fix GitHub auth refresh", "Rotate Codex auth token"]);

  // Autopilot on without the search reaches the label-only task too.
  await column.getByRole("button", { name: "Clear the backlog search" }).click();
  await expect(search).toBeHidden();
  await filter.click();
  await menu.getByRole("menuitemcheckbox", { name: /^Autopilot on/ }).click();
  await dashboard.keyboard.press("Escape");
  expect(await titles(column, ".bl-title")).toEqual(["Fix GitHub auth refresh", "Tidy the changelog script"]);

  // ---- a label search, and the way back to everything ----
  const searchButton = column.getByRole("button", { name: "Search the backlog" });
  await searchButton.click();
  await search.fill("chang");
  // Cmd/Ctrl-A in the field selects its text, not the column's cards: typing replaces it.
  await dashboard.keyboard.press("ControlOrMeta+a");
  await expect(dashboard.getByRole("toolbar", { name: "Selected backlog tasks" })).toHaveCount(0);
  await dashboard.keyboard.type("docs");
  await expect(search).toHaveValue("docs");
  expect(await titles(column, ".bl-title")).toEqual(["Tidy the changelog script"]);
  // With a search typed, the Search button hides the field AND clears it, so no search is
  // left filtering behind a closed field.
  await expect(searchButton).toHaveAttribute("aria-pressed", "true");
  await searchButton.click();
  await expect(search).toBeHidden();
  await expect(searchButton).toHaveAttribute("aria-pressed", "false");
  expect(await titles(column, ".bl-title")).toEqual(["Fix GitHub auth refresh", "Tidy the changelog script"]);
  await searchButton.click();
  await expect(search).toHaveValue("");
  await search.fill("nothing like this");
  await expect(cards).toHaveCount(0);
  await expect(column.getByRole("status")).toHaveText("No backlog tasks match. 4 tasks hidden by search and filters. Clear");
  await column.getByRole("status").getByRole("button", { name: "Clear" }).click();
  await expect(cards).toHaveCount(4);
  await expect(count).toHaveText("4");
  await expect(search).toBeHidden();
  await expect(column.getByRole("status")).toHaveCount(0);
});

test("the Line's Backlog drawer carries the same search and filters", async ({ dashboard, daemon }) => {
  await seed(daemon);
  await dashboard
    .getByRole("navigation", { name: "The Line" })
    .getByRole("button", { name: /^Backlog,/ })
    .click();
  const drawer = dashboard.getByRole("region", { name: "Backlog drawer" });
  const rows = drawer.locator(".line-bl-title");
  const count = drawer.locator(".line-drawer-count");
  await expect(rows).toHaveCount(4);
  await expect(count).toHaveText("2 ready · 1 blocked · 1 parked");

  await drawer.getByRole("button", { name: /^Filter the backlog/ }).click();
  const menu = dashboard.getByRole("menu", { name: "Backlog filters" });
  await menu.getByRole("menuitemcheckbox", { name: /^Blocked/ }).click();
  await dashboard.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  // Escape belonged to the menu: the drawer is still open.
  await expect(drawer).toBeVisible();
  expect(await titles(drawer, ".line-bl-title")).toEqual(["Build on the auth fix"]);
  await expect(count).toHaveText("1 of 4 shown");
  await expect(drawer.getByRole("button", { name: "Remove filter: Blocked" })).toBeVisible();

  await drawer.getByRole("button", { name: "Remove filter: Blocked" }).click();
  await drawer.getByRole("button", { name: "Search the backlog" }).click();
  await drawer.getByRole("textbox", { name: "Search backlog tasks" }).fill("codex");
  expect(await titles(drawer, ".line-bl-title")).toEqual(["Rotate Codex auth token"]);
  await expect(drawer.locator("mark.bl-hit")).toHaveText("Codex");
  await shoot(drawer, "line-drawer-search");

  // Escape in the field clears the search, not the drawer.
  await dashboard.keyboard.press("Escape");
  await expect(drawer).toBeVisible();
  await expect(rows).toHaveCount(4);
  await expect(count).toHaveText("2 ready · 1 blocked · 1 parked");
});

/**
 * A backlog whose middle three cards match "match" and whose two ends do not, filed in this
 * order, so a search leaves hidden cards on BOTH sides of what the column shows.
 */
const FILED = ["Hidden top", "Match alpha", "Match beta", "Match gamma", "Hidden bottom"];

async function searchedBoard(dashboard: Page, daemon: DaemonHandle): Promise<Locator> {
  for (const title of FILED) await file(daemon, title);
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();
  const column = dashboard.locator("section.board-backlog");
  await expect(column.locator(".bl-card")).toHaveCount(5);
  await column.getByRole("button", { name: "Search the backlog" }).click();
  await column.getByRole("textbox", { name: "Search backlog tasks" }).fill("match");
  await expect.poll(() => titles(column, ".bl-title")).toEqual(["Match alpha", "Match beta", "Match gamma"]);
  return column;
}

/** Every backlog task's title in the daemon's own rank order - the list the scheduler reads. */
async function storedOrder(daemon: DaemonHandle): Promise<string[]> {
  const response = await fetch(`${daemon.baseURL}/api/tasks`);
  const tasks = (await response.json()) as Array<{ title: string; status: string; backlogRank: number | null }>;
  return tasks
    .filter((t) => t.status === "backlog")
    .sort((a, b) => (a.backlogRank ?? Infinity) - (b.backlogRank ?? Infinity))
    .map((t) => t.title);
}

/**
 * One HTML5 drag with a real page-side `DataTransfer`, dispatched the way
 * `backlog-reorder.spec.ts` does and for its reason: Chromium's own drag machinery does not
 * reliably raise native HTML5 drag events through CDP.
 */
async function dragInto(page: Page, source: Locator, gap: Locator): Promise<void> {
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  await source.dispatchEvent("dragstart", { dataTransfer });
  await gap.dispatchEvent("dragover", { dataTransfer });
  await gap.dispatchEvent("drop", { dataTransfer });
  await source.dispatchEvent("dragend", { dataTransfer });
}

test("a drop at either end of a filtered column lands beside the visible cards, not past the hidden ones", async ({
  dashboard,
  daemon,
}) => {
  const column = await searchedBoard(dashboard, daemon);
  const gaps = column.locator(".bl-gap");
  const card = (title: string) => column.locator(".bl-card", { hasText: title });
  // Three visible cards, four places to drop one.
  await expect(gaps).toHaveCount(4);

  // The first gap means "above the first card you can see": the hidden top card stays first.
  await dragInto(dashboard, card("Match gamma"), gaps.first());
  await expect.poll(() => storedOrder(daemon)).toEqual([
    "Hidden top",
    "Match gamma",
    "Match alpha",
    "Match beta",
    "Hidden bottom",
  ]);
  await expect.poll(() => titles(column, ".bl-title")).toEqual(["Match gamma", "Match alpha", "Match beta"]);

  // The last gap means "below the last card you can see": the hidden bottom card stays last.
  await dragInto(dashboard, card("Match gamma"), gaps.last());
  await expect.poll(() => storedOrder(daemon)).toEqual([
    "Hidden top",
    "Match alpha",
    "Match beta",
    "Match gamma",
    "Hidden bottom",
  ]);
  await expect.poll(() => titles(column, ".bl-title")).toEqual(["Match alpha", "Match beta", "Match gamma"]);
});

test("select-all takes only the visible cards, and a bulk delete leaves the hidden ones", async ({
  dashboard,
  daemon,
}) => {
  const column = await searchedBoard(dashboard, daemon);
  // Focus inside the column but outside the search field, which keeps Cmd-A for its own text.
  await column.getByRole("button", { name: "Match alpha", exact: true }).focus();
  await dashboard.keyboard.press("ControlOrMeta+a");
  const bar = dashboard.getByRole("toolbar", { name: "Selected backlog tasks" });
  await expect(bar).toContainText("3 selected");
  for (const title of ["Match alpha", "Match beta", "Match gamma"]) {
    await expect(column.getByRole("checkbox", { name: `Select "${title}"` })).toBeChecked();
  }

  await bar.getByRole("button", { name: "Delete…" }).click();
  await expect(bar).toContainText("Delete 3 tasks?");
  await bar.getByRole("button", { name: "Delete", exact: true }).click();
  await expect.poll(() => storedOrder(daemon)).toEqual(["Hidden top", "Hidden bottom"]);
  await expect(bar).toBeHidden();
});

test("a card hidden by the filter leaves the selection, and does not come back selected", async ({
  dashboard,
  daemon,
}) => {
  const column = await searchedBoard(dashboard, daemon);
  const search = column.getByRole("textbox", { name: "Search backlog tasks" });
  const bar = dashboard.getByRole("toolbar", { name: "Selected backlog tasks" });
  // Start unfiltered, and pick one card the search will hide and one it will keep.
  await search.fill("");
  await expect(column.locator(".bl-card")).toHaveCount(5);
  await column.getByRole("checkbox", { name: 'Select "Hidden top"' }).click();
  await column.getByRole("checkbox", { name: 'Select "Match alpha"' }).click();
  await expect(bar).toContainText("2 selected");

  await search.fill("match");
  await expect(bar).toContainText("1 selected");
  await search.fill("");
  await expect(column.locator(".bl-card")).toHaveCount(5);
  await expect(bar).toContainText("1 selected");
  await expect(column.getByRole("checkbox", { name: 'Select "Hidden top"' })).not.toBeChecked();
  await expect(column.getByRole("checkbox", { name: 'Select "Match alpha"' })).toBeChecked();
});

test("the filter menu stays inside a window too short to open it below its button", async ({
  dashboard,
  daemon,
}) => {
  await seed(daemon);
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();
  const column = dashboard.locator("section.board-backlog");
  const filter = column.getByRole("button", { name: /^Filter the backlog/ });
  await filter.click();
  const menu = dashboard.getByRole("menu", { name: "Backlog filters" });
  await menu.getByRole("menuitemcheckbox", { name: /^Blocked/ }).click();
  const button = (await filter.boundingBox())!;
  // Shrink the window until the menu no longer fits below its button. The menu re-places
  // itself on resize and must stay entirely inside the window.
  const height = Math.round(button.y + button.height + 120);
  await dashboard.setViewportSize({ width: 1280, height });
  await expect
    .poll(async () => {
      const box = await menu.boundingBox();
      return Boolean(box && box.y >= 0 && box.y + box.height <= height);
    })
    .toBe(true);
  // Every row, Clear filters included, is reachable inside it.
  const clear = menu.getByRole("menuitem", { name: "Clear filters" });
  await clear.scrollIntoViewIfNeeded();
  await clear.click();
  await expect(filter).toHaveAccessibleName("Filter the backlog");
});

/**
 * The search reaches each task's text, which a card shows only in its tooltip. A card the
 * search keeps for a word its title lacks shows that text around the match, so every kept
 * card says why it was kept - a search for "content" once kept ten cards and marked one.
 */
async function seedTaskText(daemon: DaemonHandle): Promise<void> {
  await file(daemon, "Seed the first curated content");
  await file(daemon, "Publish guidance zips", {
    intent:
      "Engine 11 has a stated hand-off and waits on the S3-backed content delivery work it is superseded by, so do not dispatch it as written until that lands.",
  });
  await file(daemon, "Rotate Codex auth token");
}

test("a card kept for a word only its task text holds shows that text, on the Board and the Line", async ({
  dashboard,
  daemon,
}) => {
  await seedTaskText(daemon);
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();

  const column = dashboard.locator("section.board-backlog");
  await expect(column.locator(".bl-card")).toHaveCount(3);
  await column.getByRole("button", { name: "Search the backlog" }).click();
  await column.getByRole("textbox", { name: "Search backlog tasks" }).fill("content");
  await expect.poll(() => titles(column, ".bl-title")).toEqual(["Seed the first curated content", "Publish guidance zips"]);

  // The title that shows the word is marked and carries no excerpt; the one that does not
  // shows the task text with the word marked in it.
  const titled = column.locator(".bl-card", { hasText: "Seed the first curated content" });
  await expect(titled.locator(".bl-title mark.bl-hit")).toHaveText("content");
  await expect(titled.locator(".bl-excerpt")).toHaveCount(0);
  const hidden = column.locator(".bl-card", { hasText: "Publish guidance zips" });
  const excerpt = hidden.locator(".bl-excerpt");
  await expect(excerpt).toBeVisible();
  await expect(excerpt).toContainText("Task text");
  await expect(excerpt).toContainText("S3-backed content delivery");
  await expect(excerpt.locator("mark.bl-hit")).toHaveText("content");
  // Kept inside the card rather than spilling past its border.
  const card = (await hidden.boundingBox())!;
  const text = (await excerpt.boundingBox())!;
  expect(text.x + text.width).toBeLessThanOrEqual(card.x + card.width);
  await hidden.scrollIntoViewIfNeeded();
  await shoot(hidden, "board-task-text-excerpt");

  // Clearing the search takes the excerpt away with it.
  await column.getByRole("button", { name: "Clear the backlog search" }).click();
  await expect(column.locator(".bl-card")).toHaveCount(3);
  await expect(column.locator(".bl-excerpt")).toHaveCount(0);

  // The Line's drawer row is one fixed height, so the excerpt takes the meta line's place.
  await api(daemon, "/api/ui/config", { layout: "console" }, "PUT");
  await dashboard.reload();
  await dashboard
    .getByRole("navigation", { name: "The Line" })
    .getByRole("button", { name: /^Backlog,/ })
    .click();
  const drawer = dashboard.getByRole("region", { name: "Backlog drawer" });
  await expect(drawer.locator(".line-bl-title")).toHaveCount(3);
  const row = drawer.locator(".line-bl-row", { hasText: "Publish guidance zips" });
  const rowHeight = (await row.boundingBox())!.height;
  await drawer.getByRole("button", { name: "Search the backlog" }).click();
  await drawer.getByRole("textbox", { name: "Search backlog tasks" }).fill("content");
  await expect.poll(() => titles(drawer, ".line-bl-title")).toEqual(["Seed the first curated content", "Publish guidance zips"]);
  await expect(row.locator(".line-bl-excerpt")).toContainText("S3-backed content delivery");
  await expect(row.locator(".line-bl-excerpt mark.bl-hit")).toHaveText("content");
  expect((await row.boundingBox())!.height).toBe(rowHeight);
  await expect(drawer.locator(".line-bl-row", { hasText: "Seed the first curated content" }).locator(".line-bl-excerpt")).toHaveCount(0);
  await expectMarkInsideLine(row);
  await shoot(drawer, "line-drawer-task-text-excerpt");

  // The narrow breakpoint takes the identity column down to 240px. The marked word must still
  // land inside the visible line rather than behind its ellipsis.
  await dashboard.setViewportSize({ width: 740, height: 800 });
  await expect.poll(async () => (await row.locator(".line-bl-excerpt").boundingBox())!.width).toBeLessThanOrEqual(240);
  await expectMarkInsideLine(row);
  await shoot(drawer, "line-drawer-task-text-excerpt-narrow");
});

/**
 * The drawer's excerpt is one ellipsized line, and `toContainText` reads text a clip hides, so
 * this measures: the marked word ends inside the line's own box.
 */
async function expectMarkInsideLine(row: Locator): Promise<void> {
  const line = (await row.locator(".line-bl-excerpt").boundingBox())!;
  const mark = (await row.locator(".line-bl-excerpt mark.bl-hit").boundingBox())!;
  expect(mark.x).toBeGreaterThanOrEqual(line.x);
  expect(mark.x + mark.width).toBeLessThanOrEqual(line.x + line.width);
}

interface LiveSession {
  id: string;
  state: string;
  cwd: string | null;
  agentSessionId: string | null;
}

/** Dispatch a real fake-Claude task, wait for it to settle idle, and hibernate it via the route. */
async function createHibernatedTask(
  daemon: DaemonHandle,
  title: string,
  intent: string,
): Promise<string> {
  const before = new Set(
    ((await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as LiveSession[]).map((s) => s.id),
  );
  const created = await api<{ id: string }>(daemon, "/api/tasks", {
    repoRoot: daemon.repo,
    title,
    intent,
    backlog: false,
    workflowId: null,
  });
  let sessionId = "";
  await expect
    .poll(
      async () => {
        const list = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as LiveSession[];
        const fresh = list.find((s) => !before.has(s.id) && s.state !== "exited");
        if (fresh?.cwd && fresh.agentSessionId && fresh.state === "idle") {
          sessionId = fresh.id;
          return "idle";
        }
        return "";
      },
      { timeout: 60_000, message: `session for "${title}" settled idle` },
    )
    .toBe("idle");
  await api(daemon, `/api/sessions/${encodeURIComponent(sessionId)}/hibernate`, {});
  await expect
    .poll(async () => {
      const tasks = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Array<{
        id: string;
        status: string;
      }>;
      return tasks.find((t) => t.id === created.id)?.status ?? "";
    })
    .toBe("hibernated");
  return created.id;
}

test("searching the backlog filters hibernated tasks on both the Board and the Line drawer", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(180_000);
  await createHibernatedTask(
    daemon,
    "Migrate billing webhooks",
    "Rotate the Stripe signing secret before cutover.",
  );
  await createHibernatedTask(
    daemon,
    "Upgrade Postgres pooler",
    "Tune connection limits for peak traffic.",
  );
  const queuedBilling = await file(daemon, "Audit billing receipts");
  const queuedDocs = await file(daemon, "Tidy changelog script");

  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();

  const column = dashboard.locator("section.board-backlog");
  const hibSection = column.getByRole("region", { name: "Hibernated tasks" });
  const hibCards = hibSection.locator(".bl-hib-card");
  const queuedCards = column.locator(".bl-card");
  const count = column.locator(".board-col-n");

  await expect(hibCards).toHaveCount(2);
  await expect(queuedCards).toHaveCount(2);
  await expect(count).toHaveText("4");
  await expect(column.getByRole("heading", { name: "Queued" })).toBeVisible();

  // ---- Search narrows both hibernated and queued tasks ----
  await column.getByRole("button", { name: "Search the backlog" }).click();
  const search = column.getByRole("textbox", { name: "Search backlog tasks" });
  await search.fill("billing");
  await expect(hibCards).toHaveCount(1);
  await expect(hibCards.first()).toContainText("Migrate billing webhooks");
  await expect(hibCards.first().locator(".bl-hib-title mark.bl-hit")).toHaveText("billing");
  await expect(hibSection.locator(".bl-hib-n")).toHaveText("1");
  await expect(queuedCards).toHaveCount(1);
  await expect(queuedCards.first()).toContainText("Audit billing receipts");
  await expect(count).toHaveText("2 of 4");
  await expect(column.getByRole("status")).toHaveText("2 tasks hidden by search and filters. Clear");
  await shoot(column, "board-hibernated-search");

  // ---- A search matching only a hibernated task's intent shows its excerpt and hides Queued ----
  await search.fill("signing secret");
  await expect(hibCards).toHaveCount(1);
  await expect(hibCards.first()).toContainText("Migrate billing webhooks");
  await expect(hibCards.first().locator(".bl-excerpt")).toContainText("Stripe signing secret");
  await expect(queuedCards).toHaveCount(0);
  await expect(column.getByRole("heading", { name: "Queued" })).toHaveCount(0);
  await expect(count).toHaveText("1 of 4");
  await expect(column.getByRole("status")).toHaveText("3 tasks hidden by search and filters. Clear");

  // ---- A search matching only queued work hides the Hibernated section ----
  await search.fill("changelog");
  await expect(hibSection).toHaveCount(0);
  await expect(queuedCards).toHaveCount(1);
  await expect(queuedCards.first()).toContainText("Tidy changelog script");
  await expect(count).toHaveText("1 of 4");

  // ---- No matches hides everything and reports zero ----
  await search.fill("nothing matches this");
  await expect(hibSection).toHaveCount(0);
  await expect(queuedCards).toHaveCount(0);
  await expect(count).toHaveText("0 of 4");
  await expect(column.getByRole("status")).toHaveText("No backlog tasks match. 4 tasks hidden by search and filters. Clear");

  await column.getByRole("status").getByRole("button", { name: "Clear" }).click();
  await expect(hibCards).toHaveCount(2);
  await expect(queuedCards).toHaveCount(2);
  await expect(count).toHaveText("4");

  // ---- Queued-only facets hide hibernated tasks so the count matches the menu ----
  await column.getByRole("button", { name: /^Filter the backlog/ }).click();
  const menu = dashboard.getByRole("menu", { name: "Backlog filters" });
  await menu.getByRole("menuitemcheckbox", { name: /^Ready to start/ }).click();
  await dashboard.keyboard.press("Escape");
  await expect(hibSection).toHaveCount(0);
  await expect(queuedCards).toHaveCount(2);
  await expect(count).toHaveText("2 of 4");
  await column.getByRole("button", { name: "Remove filter: Ready to start" }).click();
  await expect(hibCards).toHaveCount(2);

  // ---- Same search filtering in the Line's Backlog drawer ----
  await dashboard
    .getByRole("navigation", { name: "The Line" })
    .getByRole("button", { name: /^Backlog,/ })
    .click();
  const drawer = dashboard.getByRole("region", { name: "Backlog drawer" });
  const drawerHib = drawer.getByRole("region", { name: "Hibernated tasks" });
  const drawerCount = drawer.locator(".line-drawer-count");
  await expect(drawerHib.locator(".bl-hib-card")).toHaveCount(2);
  await expect(drawer.locator(".line-bl-title")).toHaveCount(2);
  await expect(drawerCount).toHaveText("2 hibernated · 2 ready");

  await drawer.getByRole("button", { name: "Search the backlog" }).click();
  const drawerSearch = drawer.getByRole("textbox", { name: "Search backlog tasks" });
  await drawerSearch.fill("billing");
  await expect(drawerHib.locator(".bl-hib-card")).toHaveCount(1);
  await expect(drawerHib.locator(".bl-hib-card .bl-hib-title mark.bl-hit")).toHaveText("billing");
  await expect(drawer.locator(".line-bl-title")).toHaveCount(1);
  await expect(drawerCount).toHaveText("2 of 4 shown");
  await expect(drawer.getByRole("status")).toHaveText("2 tasks hidden by search and filters. Clear");
  await shoot(drawer, "line-drawer-hibernated-search");

  await drawerSearch.fill("changelog");
  await expect(drawerHib).toHaveCount(0);
  await expect(drawer.locator(".line-bl-title")).toHaveCount(1);
  await expect(drawerCount).toHaveText("1 of 4 shown");

  await drawerSearch.fill("nothing matches this");
  await expect(drawerHib).toHaveCount(0);
  await expect(drawer.locator(".line-bl-title")).toHaveCount(0);
  await expect(drawerCount).toHaveText("0 of 4 shown");
  await expect(drawer.getByRole("status")).toHaveText("No backlog tasks match. 4 tasks hidden by search and filters. Clear");

  await drawer.getByRole("status").getByRole("button", { name: "Clear" }).click();
  await expect(drawerHib.locator(".bl-hib-card")).toHaveCount(2);
  await expect(drawer.locator(".line-bl-title")).toHaveCount(2);
  // Close drawer before checking hibernated-only backlog.
  await dashboard.getByRole("navigation", { name: "The Line" }).getByRole("button", { name: /^Backlog,/ }).click();

  // ---- Leaving a facet selected while the last queued task disappears keeps Filter reachable ----
  await column.getByRole("button", { name: /^Filter the backlog/ }).click();
  await menu.getByRole("menuitemcheckbox", { name: /^Ready to start/ }).click();
  await dashboard.keyboard.press("Escape");
  await expect(hibSection).toHaveCount(0);
  const activeFilter = column.getByRole("button", { name: "Filter the backlog, 1 active" });
  await expect(activeFilter).toBeVisible();

  await api(daemon, "/api/tasks/bulk-delete", { taskIds: [queuedBilling.id, queuedDocs.id] });
  await expect(queuedCards).toHaveCount(0);
  await expect(hibSection).toHaveCount(0);
  await expect(activeFilter).toBeVisible();
  await activeFilter.click();
  await menu.getByRole("menuitem", { name: "Clear filters" }).click();
  await expect(menu).toBeHidden();
  await expect(column.getByRole("button", { name: "Search the backlog" })).toBeFocused();
  await expect(hibCards).toHaveCount(2);
  await expect(column.getByRole("button", { name: /^Filter the backlog/ })).toHaveCount(0);

  // ---- A backlog with ONLY hibernated tasks still offers Search ----
  await expect(column.getByRole("button", { name: "Search the backlog" })).toBeVisible();
  await column.getByRole("button", { name: "Search the backlog" }).click();
  await column.getByRole("textbox", { name: "Search backlog tasks" }).fill("pooler");
  await expect(hibCards).toHaveCount(1);
  await expect(hibCards.first()).toContainText("Upgrade Postgres pooler");
  await expect(count).toHaveText("1 of 2");
  await expect(column.locator(".bl-drop-empty")).toHaveText("Nothing queued");
  await expect(column.getByRole("status")).toHaveText("1 task hidden by search and filters. Clear");

  // ---- Same hibernated-only search in the Line's Backlog drawer ----
  await dashboard
    .getByRole("navigation", { name: "The Line" })
    .getByRole("button", { name: /^Backlog,/ })
    .click();
  await expect(drawerHib.locator(".bl-hib-card")).toHaveCount(2);
  await expect(drawerCount).toHaveText("2 hibernated");
  await expect(drawer.getByRole("button", { name: "Search the backlog" })).toBeVisible();
  await expect(drawer.getByRole("button", { name: /^Filter the backlog/ })).toHaveCount(0);
  await drawer.getByRole("button", { name: "Search the backlog" }).click();
  await drawer.getByRole("textbox", { name: "Search backlog tasks" }).fill("pooler");
  await expect(drawerHib.locator(".bl-hib-card")).toHaveCount(1);
  await expect(drawerHib.locator(".bl-hib-card").first()).toContainText("Upgrade Postgres pooler");
  await expect(drawerHib.locator(".bl-hib-card .bl-hib-title mark.bl-hit")).toHaveText("pooler");
  await expect(drawerCount).toHaveText("1 of 2 shown");
  await expect(drawer.getByRole("status")).toHaveText("1 task hidden by search and filters. Clear");
});

test("quoted phrases match exact sequences and highlight as phrases on both the Board and the Line", async ({
  dashboard,
  daemon,
}) => {
  await file(daemon, "Fix Multiple words handling", { intent: "Routine backlog cleanup." });
  await file(daemon, "Multiple changes to words", {
    intent: "Ensure the exact Multiple words phrase is matched in task text.",
  });
  await file(daemon, "Multiple unrelated words", { intent: "Words appear separately here." });
  await file(daemon, "Words before multiple", { intent: "Reversed order should not match." });
  await file(daemon, "Multiple", { intent: "Handle words in another field." });

  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();

  const column = dashboard.locator("section.board-backlog");
  const cards = column.locator(".bl-card");
  const count = column.locator(".board-col-n");
  await expect(cards).toHaveCount(5);

  await column.getByRole("button", { name: "Search the backlog" }).click();
  const search = column.getByRole("textbox", { name: "Search backlog tasks" });

  // Unquoted keywords match all five tasks (any order, any gap, any field).
  await search.fill("Multiple words");
  await expect(cards).toHaveCount(5);
  await expect(count).toHaveText("5 of 5");

  // An opening quote alone does not hide tasks or falsely mark the filter active.
  await search.fill('"');
  await expect(cards).toHaveCount(5);
  await expect(count).toHaveText("5");

  // Double quotes require the exact phrase within a single field.
  await search.fill('"Multiple words"');
  await expect.poll(() => titles(column, ".bl-title")).toEqual([
    "Fix Multiple words handling",
    "Multiple changes to words",
  ]);
  await expect(count).toHaveText("2 of 5");
  await expect(column.getByRole("status")).toHaveText("3 tasks hidden by search and filters. Clear");

  // Title match marks the whole phrase once and needs no excerpt.
  const exactCard = column.locator(".bl-card", { hasText: "Fix Multiple words handling" });
  await expect(exactCard.locator(".bl-title mark.bl-hit")).toHaveCount(1);
  await expect(exactCard.locator(".bl-title mark.bl-hit")).toHaveText("Multiple words");
  await expect(exactCard.locator(".bl-excerpt")).toHaveCount(0);

  // Intent-only phrase match leaves split words in the title unmarked and marks the phrase in Task text.
  const intentCard = column.locator(".bl-card", { hasText: "Multiple changes to words" });
  await expect(intentCard.locator(".bl-title mark.bl-hit")).toHaveCount(0);
  await expect(intentCard.locator(".bl-excerpt")).toBeVisible();
  await expect(intentCard.locator(".bl-excerpt mark.bl-hit")).toHaveText("Multiple words");
  await dashboard.setViewportSize({ width: 1280, height: 960 });
  await shoot(column, "board-quoted-phrase-search");

  // Quoted phrases combine with unquoted keywords.
  await search.fill('"Multiple words" handling');
  await expect.poll(() => titles(column, ".bl-title")).toEqual(["Fix Multiple words handling"]);
  await expect(count).toHaveText("1 of 5");

  // The same quoted-phrase search works in the Line's Backlog drawer.
  await dashboard
    .getByRole("navigation", { name: "The Line" })
    .getByRole("button", { name: /^Backlog,/ })
    .click();
  const drawer = dashboard.getByRole("region", { name: "Backlog drawer" });
  const drawerCount = drawer.locator(".line-drawer-count");
  await expect(drawer.locator(".line-bl-title")).toHaveCount(5);

  await drawer.getByRole("button", { name: "Search the backlog" }).click();
  const drawerSearch = drawer.getByRole("textbox", { name: "Search backlog tasks" });
  await drawerSearch.fill('"Multiple words"');
  await expect.poll(() => titles(drawer, ".line-bl-title")).toEqual([
    "Fix Multiple words handling",
    "Multiple changes to words",
  ]);
  await expect(drawerCount).toHaveText("2 of 5 shown");
  const drawerExact = drawer.locator(".line-bl-row", { hasText: "Fix Multiple words handling" });
  await expect(drawerExact.locator(".line-bl-title mark.bl-hit")).toHaveText("Multiple words");
  await expect(drawerExact.locator(".line-bl-excerpt")).toHaveCount(0);
  const drawerIntent = drawer.locator(".line-bl-row", { hasText: "Multiple changes to words" });
  await expect(drawerIntent.locator(".line-bl-title mark.bl-hit")).toHaveCount(0);
  await expect(drawerIntent.locator(".line-bl-excerpt mark.bl-hit")).toHaveText("Multiple words");
  await shoot(drawer, "line-drawer-quoted-phrase-search");
});
