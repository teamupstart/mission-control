import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { openDisplaySection } from "../fixtures/display-items.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

/**
 * A task's kind, marked on every task session and every task card - `ship` included.
 *
 * Before this, the console printed a kind only when it was NOT `ship`, as a small chip in the
 * PATH and BRANCH band, and no Board card printed one at all - so the most common kind of task
 * said what it was nowhere. The operator chose a badge leading the session's name for the
 * console and a tab on the card's top edge for the Board, and both are styles in
 * Settings > Display with `Off` beside them.
 *
 * Laid out in a browser because the claims are about placement: the badge is read before the
 * name on the name's own line, and the tab sits ON the card's top border rather than inside
 * the card. Neither is a fact markup alone can state.
 */

// Neither title names its kind: a task's branch is made from its title, and the band shows the branch.
const SHIP = { title: "Label the kind badge", intent: "mark every task with its kind" };
const SCOUT = { title: "Survey the kind badge", intent: "survey where the kind is printed" };

const EVIDENCE = artifactsDir("task-kind-visibility");

async function shot(locator: Locator, name: string, observed: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await locator.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`OBSERVED ${observed}`);
  console.log(`CAPTURED e2e/.artifacts/task-kind-visibility/${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method = "POST"): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: body === undefined ? "GET" : method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

/**
 * Dispatch a task of `kind` straight through the route. The dispatch form is not this spec's
 * subject, and `workflowId: null` keeps the daemon from refusing a repo that is not
 * allowlisted for Workflows delivery.
 */
async function dispatch(
  daemon: DaemonHandle,
  task: { title: string; intent: string },
  kind: "ship" | "scout",
): Promise<void> {
  await api(daemon, "/api/tasks", {
    repoRoot: daemon.repo,
    title: task.title,
    intent: task.intent,
    kind,
    workflowId: null,
  });
}

/** Wait until the dispatched sessions are live and named, so the surfaces are stable. */
async function live(daemon: DaemonHandle, ...tasks: Array<{ title: string }>): Promise<void> {
  await expect
    .poll(
      async () => {
        const sessions = await api<Array<{ name: string; cwd: string | null; task: unknown }>>(
          daemon,
          "/api/sessions",
        );
        return sessions.filter((s) => s.cwd && s.task).map((s) => s.name).sort();
      },
      { timeout: 60_000, message: "the dispatched sessions should be live" },
    )
    .toEqual(tasks.map((t) => t.title).sort());
}

/**
 * Write a UI preference out of band and reload, because the web store paints from its
 * `localStorage` mirror before `GET /api/ui/config` lands.
 */
async function useUi(page: Page, daemon: DaemonHandle, patch: Record<string, unknown>): Promise<void> {
  await api(daemon, "/api/ui/config", patch, "PUT");
  // To the fleet first: a hash change alone does not reload, and a reload alone stays on
  // whatever route the page is on - Settings, for the test that comes back from there.
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.reload();
}

async function openDetail(page: Page, name: string): Promise<Locator> {
  await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name }).first().click();
  const detail = page.locator(".cdetail");
  await expect(detail.getByRole("heading", { name })).toBeVisible();
  return detail;
}

function boardTile(page: Page, name: string): Locator {
  return page.locator("main.board .tile").filter({ has: page.locator(".tile-name", { hasText: name }) });
}

test("a ship task is badged before its name in the console, and the path band no longer carries a kind", async ({
  dashboard,
  daemon,
}) => {
  await dispatch(daemon, SHIP, "ship");
  await dispatch(daemon, SCOUT, "scout");
  await live(daemon, SHIP, SCOUT);
  await useUi(dashboard, daemon, { layout: "console" });

  for (const [task, kind] of [[SHIP, "ship"], [SCOUT, "scout"]] as const) {
    const detail = await openDetail(dashboard, task.title);
    const head = detail.locator("header.detail-head");
    const badge = head.locator(".detail-title-line .tk-badge");
    await expect(badge, `the ${kind} task is not badged`).toBeVisible();
    await expect(badge).toHaveText(kind);

    // Before the name, on the name's own line: the badge and the name are read in one glance.
    const badgeBox = (await badge.boundingBox())!;
    const nameBox = (await head.getByRole("heading", { name: task.title }).boundingBox())!;
    expect(badgeBox.x + badgeBox.width, "the badge does not lead the name").toBeLessThanOrEqual(nameBox.x);
    expect(Math.abs(badgeBox.y + badgeBox.height / 2 - (nameBox.y + nameBox.height / 2)))
      .toBeLessThan(6);

    // The PATH and BRANCH band says nothing about the kind any more, for either kind. The
    // session is named after its task, so the pill has nothing left to host at all.
    await expect(detail.locator(".detail-sub")).not.toContainText(kind);
    await expect(detail.locator(".task-chip")).toHaveCount(0);
    await shot(
      detail.locator(".detail-sub"),
      `path-band-${kind}`,
      `the ${kind} session's PATH and BRANCH band carries no kind`,
    );

    // Hover says what the kind is for, and so does the badge's accessible description.
    await expect(badge).toHaveAccessibleDescription(new RegExp(`^${kind} task - `));
    // The tooltip opens on mouseenter, and a hover is one mouseenter. A live session's header
    // re-renders on every upsert, and one landing as the pointer arrives can swallow the
    // tooltip with no second mouseenter to bring it back (the pointer never moved), which is
    // what loses this read under full-suite load. Leave and re-enter until it shows.
    await expect(async () => {
      await dashboard.mouse.move(0, 0);
      await badge.hover();
      await expect(dashboard.locator(".tooltip")).toContainText(`${kind} task - `, { timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
    await shot(head, `console-${kind}-badge`, `the ${kind} session is badged ${kind.toUpperCase()} before its name`);
  }
});

test("at the header's last rung the badge keeps its icon, and its word stays readable to assistive tech", async ({
  dashboard,
  daemon,
}) => {
  // Rung 7 is where every other header control has already been reduced to its mark, and the
  // badge sheds its word the same way. The task type has to survive that: still drawn as the
  // kind's icon and colour, still the badge's text for a screen reader, still named on hover.
  await dispatch(daemon, SHIP, "ship");
  await live(daemon, SHIP);
  await useUi(dashboard, daemon, { layout: "console" });
  const detail = await openDetail(dashboard, SHIP.title);
  const head = detail.locator("header.detail-head");
  const badge = head.locator(".detail-title-line .tk-badge");
  await expect(badge).toBeVisible();

  // Narrow the window until the header's fit reaches its last rung. Below ~560px the rail
  // drops out and the pane takes the whole window, so this is reached well before 360px.
  let width = 640;
  for (; width >= 360; width -= 20) {
    await dashboard.setViewportSize({ width, height: 900 });
    await dashboard.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    if (((await head.getAttribute("data-rung")) ?? "").split(" ").includes("7")) break;
  }
  await expect(head, "the header never reached its last rung").toHaveAttribute("data-rung", /(^| )7( |$)/);

  // Measured in one read, because a shed word keeps a 1x1 box that Playwright counts as visible.
  const drawn = await badge.evaluate((el) => ({
    badge: el.getBoundingClientRect().width,
    icon: el.querySelector(".tk-icon")!.getBoundingClientRect().width,
    word: el.querySelector(".tk-label")!.getBoundingClientRect().width,
    name: el.closest(".detail-title-line")!.querySelector("h2")!.getBoundingClientRect().width,
  }));
  expect(drawn.icon, "the kind's icon is not drawn").toBeGreaterThan(2);
  expect(drawn.word, "the word was not shed to a mark").toBeLessThanOrEqual(1);
  expect(drawn.badge, "the badge did not narrow to its icon").toBeLessThan(40);
  expect(drawn.name, "the session's name was squeezed out beside the badge").toBeGreaterThan(2);

  // Still the task type for anyone not reading the colour: the word is the badge's text, the
  // purpose its accessible description, and hovering it says both.
  await expect(badge).toHaveText("ship");
  await expect(badge).toHaveAccessibleDescription(/^ship task - deliver a change$/);
  // Leave and re-enter until it shows: see the console case above for why one hover can miss.
  await expect(async () => {
    await dashboard.mouse.move(0, 0);
    await badge.hover();
    await expect(dashboard.locator(".tooltip")).toContainText("ship task - deliver a change", { timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  await shot(head, "console-badge-last-rung", `at ${width}px the header is on rung 7 and the SHIP badge is its icon`);
});

test("every Board card carries its kind on a tab on its top edge", async ({ dashboard, daemon }) => {
  await dispatch(daemon, SHIP, "ship");
  await dispatch(daemon, SCOUT, "scout");
  await live(daemon, SHIP, SCOUT);
  await useUi(dashboard, daemon, { layout: "board" });
  await expect(dashboard.locator("main.board")).toBeVisible();

  for (const [task, kind] of [[SHIP, "ship"], [SCOUT, "scout"]] as const) {
    const tile = boardTile(dashboard, task.title);
    await expect(tile).toBeVisible();
    const tab = tile.getByText(kind, { exact: true });
    await expect(tab, `the ${kind} card is not marked`).toBeVisible();

    // ON the top border: the tab straddles the card's top edge rather than taking a row
    // inside it, and the name below it is not pushed aside.
    // Both rectangles in one read, polled: a card can move column while its session
    // settles, and a read that lands mid re-render measures a detached node as all zeros.
    await expect
      .poll(
        () =>
          tab.evaluate((el) => {
            const own = el.getBoundingClientRect();
            const card = el.closest(".tile")!.getBoundingClientRect();
            if (card.height === 0) return "not laid out";
            if (own.top >= card.top) return "the tab does not rise above the card's edge";
            if (own.bottom <= card.top) return "the tab floats clear of the card";
            return "on the edge";
          }),
        { message: `the ${kind} tab should sit on the card's top border` },
      )
      .toBe("on the edge");
  }
  await shot(dashboard.locator("main.board"), "board-kind-tabs", "each card has a SHIP or SCOUT tab on its top edge");
});

test("the Display settings switch both surfaces to another style, and off", async ({ dashboard, daemon }) => {
  await dispatch(daemon, SHIP, "ship");
  await live(daemon, SHIP);

  await dashboard.goto(`${daemon.baseURL}/#/settings/display`);
  await openDisplaySection(dashboard, "Board cards");
  const panel = dashboard.locator('[data-anchor="display/board-card"]');
  const cardStyle = panel.getByRole("radiogroup", { name: "Board card: Task type" });
  await expect(cardStyle.getByRole("radio", { name: "Edge tab" })).toBeChecked();

  // The preview beside the checklist is the real card, so it follows the choice live.
  const preview = panel.locator(".board-card-preview").first();
  await expect(preview.getByText("ship", { exact: true })).toBeVisible();
  await cardStyle.getByText("Top band", { exact: true }).click();
  await expect(cardStyle.getByRole("radio", { name: "Top band" })).toBeChecked();
  await expect(preview.getByText("deliver a change")).toBeVisible();
  await shot(
    panel.locator(".display-choice").first(),
    "settings-card-task-type",
    "the Board card section offers Edge tab, Name chip, Top band, Medallion and Off",
  );
  await shot(preview, "settings-preview-band", "the preview card redraws with the Top band");

  await openDisplaySection(dashboard, "Conversation");
  const headerPanel = dashboard.locator('[data-anchor="display/conversation-header"]');
  const headerStyle = headerPanel.getByRole("radiogroup", { name: "Conversation header: Task type" });
  await expect(headerStyle.getByRole("radio", { name: "Title badge" })).toBeChecked();
  await headerStyle.getByText("Eyebrow", { exact: true }).click();
  // The radiogroup's own container: the label, description and all five segments.
  await expect(headerStyle.getByRole("radio")).toHaveCount(5);
  await shot(
    headerStyle.locator("xpath=.."),
    "settings-header-task-type",
    "the Conversation header section offers Title badge, Eyebrow, Kind tile, Tab strip and Off",
  );

  // Stored in the daemon, not only painted: a reload reads it back.
  await expect
    .poll(async () => {
      const view = await api<{ config: { taskKindCard: string; taskKindHeader: string } }>(daemon, "/api/ui/config");
      return [view.config.taskKindCard, view.config.taskKindHeader];
    })
    .toEqual(["band", "eyebrow"]);

  await useUi(dashboard, daemon, { layout: "board" });
  const tile = boardTile(dashboard, SHIP.title);
  await expect(tile.getByText("deliver a change")).toBeVisible();
  await expect(tile.locator(".tk-tab")).toHaveCount(0);

  await useUi(dashboard, daemon, { layout: "console" });
  const detail = await openDetail(dashboard, SHIP.title);
  await expect(detail.locator(".detail-title").getByText("ship task", { exact: true })).toBeVisible();
  await expect(detail.locator(".detail-title-line").getByText("ship", { exact: true })).toHaveCount(0);

  // Off takes the mark away on both surfaces.
  await dashboard.goto(`${daemon.baseURL}/#/settings/display`);
  await openDisplaySection(dashboard, "Board cards");
  await cardStyle.getByText("Off", { exact: true }).click();
  await expect(preview.locator(".tk-mark")).toHaveCount(0);
  await openDisplaySection(dashboard, "Conversation");
  await headerStyle.getByText("Off", { exact: true }).click();
  await expect(headerStyle.getByRole("radio", { name: "Off" })).toBeChecked();

  await useUi(dashboard, daemon, { layout: "board" });
  await expect(boardTile(dashboard, SHIP.title)).toBeVisible();
  await expect(boardTile(dashboard, SHIP.title).locator(".tk-mark")).toHaveCount(0);
  await useUi(dashboard, daemon, { layout: "console" });
  const quiet = await openDetail(dashboard, SHIP.title);
  await expect(quiet.locator(".tk-mark")).toHaveCount(0);
});

test("every style draws its mark in the real layout", async ({ dashboard, daemon }) => {
  // The defaults are covered above; this lays out the other six styles in the built app so
  // none of them ships having only ever been rendered to a string.
  await dispatch(daemon, SHIP, "ship");
  await live(daemon, SHIP);

  for (const style of ["eyebrow", "tile", "tabs"] as const) {
    await useUi(dashboard, daemon, { layout: "console", taskKindHeader: style });
    const detail = await openDetail(dashboard, SHIP.title);
    const mark = detail.locator(`.tk-${style}`);
    await expect(mark).toBeVisible();
    if (style === "tile") await expect(mark).toHaveAccessibleName("ship task");
    else await expect(mark).toContainText("ship", { ignoreCase: true });
    await shot(detail.locator("header.detail-head"), `console-${style}`, `the console header marks the kind as ${style}`);
    if (style === "tabs") await shot(detail.locator(".detail-tabs"), "console-tabs-strip", "the kind anchors the tab strip");
  }

  for (const style of ["chip", "band", "medallion"] as const) {
    await useUi(dashboard, daemon, { layout: "board", taskKindCard: style });
    const tile = boardTile(dashboard, SHIP.title);
    const mark = tile.locator(`.tk-${style}`);
    await expect(mark).toBeVisible();
    if (style === "medallion") await expect(mark).toHaveAccessibleName("ship task");
    else await expect(mark).toContainText("ship", { ignoreCase: true });
    await shot(tile, `card-${style}`, `the card marks the kind as ${style}`);
  }
});
