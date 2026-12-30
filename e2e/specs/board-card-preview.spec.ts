import { mkdirSync } from "node:fs";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { openDisplaySection } from "../fixtures/display-items.ts";

/**
 * The panel answers its own question in place: the preview card redraws as items are
 * toggled, without leaving Settings.
 *
 * That is the whole argument for the preview existing. A checklist of eleven consequences
 * is a list of promises; the card beside it is the promise kept, before the operator has to
 * navigate to the Board to find out what they traded.
 *
 * Two things are being proved that no lower layer can. The card redraws IN PLACE - the same
 * click that stores the preference repaints the card two hundred pixels away, with no
 * reload - and the card is INERT: the session behind it does not exist, so nothing in it may
 * navigate, dispatch or take focus.
 *
 * No agent is dispatched, so no binary runs and no tokens are spent - this is the settings
 * page and a daemon.
 */

const EVIDENCE = artifactsDir("board-card-preview");

test("the preview redraws as items are toggled, and never navigates", async ({
  page,
  daemon,
}) => {
  // Tall enough for the whole panel to be on screen at once. The checklist is twenty rows
  // of label-over-prose across three sections, beside a sticky card, and a screenshot of it
  // taken across a scroll is stitched rather than photographed - which is not what a frame
  // meant for pixel review should be.
  await page.setViewportSize({ width: 1500, height: 2300 });

  // The preview's workflow panel is drawn from a run SUMMARY, and there is no run behind
  // it. Recorded from before the navigation, because the failure this guards against is a
  // request the page fires on mount: a preview that asked the daemon for its fixture run
  // would 404 on every visit to Settings to arrive at exactly the placeholder it draws
  // anyway.
  const runReads: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/workflow-runs/")) runReads.push(request.url());
  });

  await page.goto(`${daemon.baseURL}/#/settings/display`);
  // The event stream carries this daemon's feature-flag choices. Until it is live the page draws
  // with the registry defaults, where Voice is on, so the preview briefly holds a second,
  // call-sign card that the fixture's Voice-off seed takes away. Count tiles only once live.
  await expect(page.getByRole("button", { name: /^Keep awake/ }).getByText(/^live( · |$)/)).toBeVisible();
  await openDisplaySection(page, "Board cards");

  const panel = page.locator('[data-anchor="display/board-card"]');
  await expect(panel).toBeVisible();
  const card = panel.locator(".board-card-preview-stage .tile");
  await expect(card).toBeVisible();

  // Every registry item has a reachable checkbox, and the LAST one is reachable too.
  // Twenty-four in Board cards: twenty-two card items (including Work stream, both compact
  // progress meters, the jump shortcut, the workflow-details switch, the resident marker and
  // the five blocker items) plus the two resident name styles.
  await expect(panel.getByRole("checkbox")).toHaveCount(24);
  await expect(panel.getByRole("group", { name: "Board card: Resident name with call sign" })
    .getByRole("checkbox")).toHaveCount(2);
  await expect(panel.getByRole("heading", { name: "Board card" })).toBeVisible();
  await expect(panel.getByRole("checkbox", { name: "Last seen", exact: true }))
    .toBeVisible();

  // The fixture populates every item, which is what makes each checkbox visibly do
  // something. These three stand in for the rest and are the ones with the least in common:
  // a wrapped line of prose, a chip on the runtime row, and a cell in the foot.
  await expect(card.locator(".tile-goal")).toBeVisible();
  await expect(card.locator(".rt-model")).toBeVisible();
  await expect(card.locator(".tile-branch")).toBeVisible();
  // ...and the items that ship off, which the preview reports honestly rather than
  // showing the operator a card they do not have.
  await expect(card.locator(".tile-worktree")).toHaveCount(0);
  await expect(card.locator(".mode")).toHaveCount(0);

  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(EVIDENCE, { recursive: true });
    await page.mouse.move(0, 0);
    await panel.screenshot({ path: `${EVIDENCE}01-defaults.png` });
    console.log("CAPTURED e2e/.artifacts/board-card-preview/01-defaults.png");
  }

  // In place: no navigation, no reload. The URL is checked after each toggle because the
  // preview mounts a real tile whose open button is a real control - if it were reachable,
  // this is where it would show.
  const before = page.url();
  await panel.getByRole("checkbox", { name: "Goal", exact: true }).uncheck();
  await expect(card.locator(".tile-goal")).toHaveCount(0);
  await expect(card.locator(".rt-model")).toBeVisible();
  expect(page.url()).toBe(before);

  await panel.getByRole("checkbox", { name: "Model", exact: true }).uncheck();
  await expect(card.locator(".rt-model")).toHaveCount(0);

  // The resident marker: the preview card is drawn as a resident, so the glow and its chip
  // come and go with the box like every other card item.
  await expect(card).toHaveClass(/\bis-resident\b/);
  await expect(card.locator(".resident-chip")).toHaveText("⤒TRI");
  await panel.getByRole("checkbox", { name: "Resident marker", exact: true }).uncheck();
  await expect(card).not.toHaveClass(/\bis-resident\b/);
  await expect(card.locator(".resident-chip")).toHaveCount(0);
  await panel.getByRole("checkbox", { name: "Resident marker", exact: true }).check();
  await expect(card.locator(".resident-chip")).toHaveCount(1);
  expect(page.url()).toBe(before);

  await panel.getByRole("checkbox", { name: "Worktree", exact: true }).check();
  await expect(card.locator(".tile-worktree")).toBeVisible();
  await expect(card.locator(".tile-worktree")).toHaveText("parser-fix");
  expect(page.url()).toBe(before);

  if (process.env.MC_E2E_EVIDENCE === "1") {
    await page.mouse.move(0, 0);
    await panel.screenshot({ path: `${EVIDENCE}02-toggled.png` });
    console.log("CAPTURED e2e/.artifacts/board-card-preview/02-toggled.png");
  }

  // And back, which is the half that proves the checkbox is a preference rather than a
  // one-way trim.
  await panel.getByRole("checkbox", { name: "Goal", exact: true }).check();
  await expect(card.locator(".tile-goal")).toBeVisible();

  // The workflow panel drew - name, version, round and its disclosure control - and asked
  // the daemon for nothing at any point in all of that.
  await expect(card.locator(".tile-workflow-disclosure")).toBeVisible();
  await expect(card.locator(".wf-tile-peek-name")).toContainText("No-Mistakes Review");
  expect(runReads, "the preview fetched a workflow run that does not exist").toEqual([]);

  // Conversation header and Working indicator live in the Conversation sub-panel (5 more items).
  await openDisplaySection(page, "Conversation");
  const convHeader = page.locator('[data-anchor="display/conversation-header"]');
  const workingInd = page.locator('[data-anchor="display/working-indicator"]');
  await expect(convHeader.getByRole("heading", { name: "Conversation header" })).toBeVisible();
  await expect(convHeader.getByRole("checkbox", { name: "Git branch", exact: true })).toBeVisible();
  await expect(convHeader.getByRole("checkbox", { name: "Session permission mode", exact: true })).toBeVisible();
  await expect(workingInd.getByRole("heading", { name: "Working indicator" })).toBeVisible();
  await expect(workingInd.getByRole("checkbox", { name: "Reply box progress bar", exact: true })).toBeVisible();
  await expect(convHeader.getByRole("checkbox")).toHaveCount(3);
  await expect(workingInd.getByRole("checkbox")).toHaveCount(2);
});

test("the preview card cannot be clicked, tabbed into, or opened", async ({ page, daemon }) => {
  await page.goto(`${daemon.baseURL}/#/settings/display`);
  await openDisplaySection(page, "Board cards");
  // The card's stage, by its tile: the Working indicator group mounts a second one.
  const stage = page.locator(".board-card-preview-stage").filter({ has: page.locator(".tile") });
  await expect(stage).toBeVisible();

  // `inert` takes the whole subtree out of the accessibility tree and out of hit-testing,
  // which is exactly the claim: the tile's stretched open button, its permission-mode
  // picker and its workflow disclosure are all real controls aimed at a session that does
  // not exist.
  await expect(stage).toHaveAttribute("inert", "");
  // The controls are still IN the markup - the preview is the real tile, so of course they
  // are - and the claim is that none of them can be reached. Focus is the sharpest form of
  // that: `inert` makes every descendant unfocusable, so a `.focus()` on the tile's own
  // open button leaves the document's focus exactly where it was.
  const openButton = stage.locator(".tile-open");
  await expect(openButton).toHaveCount(1);
  const tookFocus = await openButton.evaluate((node: HTMLElement) => {
    node.focus();
    return document.activeElement === node;
  });
  expect(tookFocus, "a control inside the preview took focus").toBe(false);

  const before = page.url();
  // `force`, because the point is that the click LANDS on the element and still does
  // nothing - an ordinary click would be refused by actionability checks and prove less.
  await stage.locator(".tile").click({ force: true, position: { x: 20, y: 20 } });
  expect(page.url()).toBe(before);
  await expect(page.locator("main.board")).toHaveCount(0);
  await expect(page.locator(".console-detail")).toHaveCount(0);

  // Nothing inside can take focus either, so a keyboard walk through Settings does not
  // wander into a card that is a picture.
  const focusedInside = await stage.evaluate(
    (node) => node.contains(document.activeElement) && node !== document.activeElement,
  );
  expect(focusedInside).toBe(false);
});
