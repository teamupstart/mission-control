import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { openDisplaySection } from "../fixtures/display-items.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

/**
 * The Board collects its cards by repository, on by default, and folds a group away.
 *
 * Five claims, and only a browser settles any of them. That the headings are there WITHOUT
 * anybody opening Settings - which is the whole of "shipped on", and is a claim about a fresh
 * profile rather than about a default constant. That a heading names its repository's directory
 * name. That a card really is INSIDE its repository's frame, which is a DOM containment fact no
 * markup assertion on a component in isolation can make. That the heading's disclosure hides and
 * restores its cards. And that unchecking the setting returns the column to one flat list with
 * every card still on it - a grouping that lost a session when switched off would be a far worse
 * bug than one that never grouped at all.
 *
 * Two repositories, because one cannot show a grouping: with a single repository every card is
 * in the same frame and a spec asserting "the cards are grouped" would pass over a board that
 * had simply drawn one box round everything.
 *
 * The first case also carries the frame's LOOK, because the look is the part of this feature that
 * has already been redrawn once and only a browser can see whether a stylesheet rule reached the
 * element. Four claims there: the repository's colour reaches the frame's top AND leading edges at
 * the same mix (one bracket, not two marks); it reaches nothing else, so the body and the head
 * band stay neutral and a repository cannot be read as a session state; the board hides the
 * swatch the rail needs, which is a decision about surfaces rather than a component that stopped
 * rendering it; and the frame refuses to be shrunk by its column, which is what keeps an
 * `overflow: hidden` frame from clipping the last card of a group.
 *
 * The last two cases cover surfaces the Board cases cannot reach. One walks the ARROW KEYS over a
 * folded frame: collapse is a view's state while navigation walks the ordering, and the cursor
 * used to step into rows nobody could see. The other covers the CONSOLE RAIL, which is a second
 * rendering of the same grouping - rows loose in the rail, or a folded group that kept them,
 * would have left every Board assertion above green.
 *
 * No model tokens: both dispatched agents are `e2e/fixtures/fake-agents.ts`.
 */

async function api<T>(daemon: DaemonHandle, path: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`);
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return (await response.json()) as T;
}

/** Dispatch one agent into `repo` and wait for it to settle idle. */
async function dispatchInto(
  page: Page,
  daemon: DaemonHandle,
  repo: string,
  goal: string,
  expectTotal: number,
): Promise<void> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(goal);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" })
    .selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  // Polled on the daemon rather than on the DOM: the card appears before the agent settles, and
  // a grouping assertion made against a starting session reads a column that is still moving.
  await expect.poll(async () => {
    const sessions = await api<Array<{ state: string; repoRoot: string | null }>>(
      daemon,
      "/api/sessions",
    );
    const settled = sessions.filter((s) => s.state === "idle");
    return settled.length;
  }, { timeout: 60_000 }).toBe(expectTotal);
}

async function useBoardLayout(page: Page, daemon: DaemonHandle): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ layout: "board" }),
  });
  expect(response.ok, "the daemon accepted the Board layout").toBe(true);
  // A RELOAD, not a hash navigation: the web store hydrates from `GET /api/ui/config` at boot
  // and paints from its `localStorage` mirror before that lands, so a preference written out of
  // band only takes on the next load.
  await page.reload();
  await expect(page.locator("main.board")).toBeVisible();
}

/** The Console layout, whose rail draws the same grouping the Board's columns do. */
async function selectConsoleLayout(page: Page, daemon: DaemonHandle): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ layout: "console" }),
  });
  expect(response.ok, "the daemon accepted the Console layout").toBe(true);
  await page.reload();
  await expect(page.getByRole("navigation", { name: "Sessions" })).toBeVisible();
}

const leaf = (path: string): string => path.replace(/\/+$/, "").split("/").pop()!;

test("the Board groups cards by repository out of the box, and a heading folds its group", async ({
  dashboard,
  daemon,
}) => {
  const first = leaf(daemon.repo);
  const second = leaf(daemon.secondRepo);

  await dispatchInto(dashboard, daemon, daemon.repo, "live in the first repo", 1);
  await dispatchInto(dashboard, daemon, daemon.secondRepo, "live in the second repo", 2);
  await useBoardLayout(dashboard, daemon);

  const board = dashboard.locator("main.board");
  await expect(board.locator(".tile")).toHaveCount(2);

  // ON, with nobody having opened Settings. Two repositories, two frames.
  const frames = board.locator(".board-repo");
  await expect(frames).toHaveCount(2);

  // Each heading names its repository's DIRECTORY name, not its path. Selected by accessible
  // name, which is also the assertion that the control announces which repository it governs.
  //
  const firstHead = dashboard.getByRole("button", { name: new RegExp(`Collapse ${first}\\b`) });
  const secondHead = dashboard.getByRole("button", { name: new RegExp(`Collapse ${second}\\b`) });
  await expect(firstHead).toBeVisible();
  await expect(secondHead).toBeVisible();

  // A frame is identified by the repository it NAMES, not by its head's accessible name: that
  // name carries the action, so it flips to "Expand …" the moment the group folds and a locator
  // built on it would stop matching exactly when the fold is being asserted.
  //
  // The inner locator is rooted at the PAGE, because `filter({ has })` re-queries it against each
  // candidate frame - one carrying a `main.board` prefix would be looking for the board inside
  // the frame.
  const frameFor = (name: string) =>
    frames.filter({
      has: dashboard.locator(".board-repo-head .bch-title", { hasText: new RegExp(`^${name}$`) }),
    });
  await expect(firstHead.locator(".bch-title")).toHaveText(first);
  await expect(firstHead.locator(".bch-title")).not.toContainText("/");
  // One session each, all of them in this column, so the count says `1 agent` rather than
  // inviting anyone to go looking for the other zero.
  await expect(firstHead.locator(".bch-meta")).toHaveText("1 agent");

  // Containment, which is the claim a frame actually makes. The card dispatched into the first
  // repository is inside the first repository's frame - and not inside the other one.
  const firstFrame = frameFor(first);
  const secondFrame = frameFor(second);
  await expect(firstFrame.locator(".tile-goal")).toHaveText("live in the first repo");
  await expect(secondFrame.locator(".tile-goal")).toHaveText("live in the second repo");
  await expect(firstFrame.locator(".tile")).toHaveCount(1);

  // The colour reaches the frame, and the stylesheet actually CONSUMES it. Both halves matter: a
  // `--repo-c` present inline but never read would leave every frame the same neutral grey, and
  // a `border-color` that happened to look tinted proves nothing on its own.
  //
  // Deliberately NOT "the two frames are different colours". The palette has seven entries and
  // these two roots are temp directories with a fresh random segment every run, so two of them
  // landing on one entry is an ordinary outcome rather than a bug - asserting otherwise is a
  // spec that fails one run in seven. Which root gets which entry, and that the entries are
  // distinct and exhaustive, is settled deterministically in `test/repo-color.test.ts`.
  for (const name of [first, second]) {
    expect(
      await frameFor(name).evaluate((el) =>
        getComputedStyle(el).getPropertyValue("--repo-c").trim(),
      ),
      `${name}'s frame carries a palette colour`,
    ).toMatch(/^#[0-9a-f]{6}$/i);
  }
  // What the frame paints, in ONE read, so every claim below compares against the same pristine
  // baseline. Reading a "this surface is not tinted" value AFTER the property has already been
  // overridden compares two reads taken under the same colour, which passes on a frame that is
  // still washed by it - so the baseline is taken before anything is set, and exactly one
  // override is applied afterwards.
  const paint = async (
    override: string | null,
  ): Promise<{ top: string; left: string; body: string; head: string }> =>
    firstFrame.evaluate((el, colour) => {
      if (colour !== null) (el as HTMLElement).style.setProperty("--repo-c", colour);
      const frame = getComputedStyle(el);
      const head = getComputedStyle(el.querySelector(".board-repo-head")!);
      return {
        top: frame.borderTopColor,
        left: frame.borderLeftColor,
        body: frame.backgroundColor,
        head: head.backgroundColor,
      };
    }, override);

  const asDrawn = await paint(null);
  // Magenta, which is in no palette entry, so a surface that moves cannot have moved by chance.
  const overridden = await paint("#ff00ff");
  await firstFrame.evaluate((el) => (el as HTMLElement).style.removeProperty("--repo-c"));

  // BOTH coloured edges, because the frame's whole identity treatment is the bracket its top and
  // leading edges make - and an assertion on one of them passes over a restyle that dropped the
  // other, which is the exact regression this pair exists to catch.
  expect(overridden.top, "the frame's top edge is mixed from --repo-c").not.toBe(asDrawn.top);
  expect(overridden.left, "the frame's leading edge is mixed from --repo-c").not.toBe(
    asDrawn.left,
  );
  // The same mix on both, which is what makes the miter where a 2px edge meets a 3px one
  // invisible. Two edges of one hue at two strengths read as two marks, not as one bracket.
  expect(asDrawn.left, "both coloured edges are the same mix of --repo-c").toBe(asDrawn.top);

  // And the hue is spent on those edges ONLY. The frame used to wash its body at 6% and tint its
  // head band at 11% from the same property, which is what made a repository read like a session
  // state; both are neutral now, so a different colour must move neither.
  expect(overridden.body, "the frame's body is not tinted from --repo-c").toBe(asDrawn.body);
  expect(overridden.head, "the head band is not tinted from --repo-c").toBe(asDrawn.head);

  // The board head does not draw the swatch - the frame's own edges are already the colour. The
  // element is still rendered, because the rail needs it (see the Console case below); what is
  // asserted here is that a person looking at the board does not see the colour twice.
  await expect(firstHead.locator(".brh-swatch")).toBeHidden();

  // The caret is drawn rather than set as the `⌄` character, and it points down while open.
  const caret = firstHead.locator("svg.brh-chevron");
  await expect(caret).toBeVisible();
  await expect(firstHead).not.toContainText("⌄");

  // The frame clips its corners, so it must not be allowed to clip its CARDS. `.board-col-body`
  // is a flex column: an `overflow: hidden` child loses its automatic minimum size and can be
  // shrunk to fit, which cut the last card off a group on a column holding eight sessions.
  // `flex-shrink: 0` is the guarantee, and nothing inside overflowing is the consequence.
  expect(
    await firstFrame.evaluate((el) => getComputedStyle(el).flexShrink),
    "the frame refuses to be shrunk by its column",
  ).toBe("0");
  expect(
    await firstFrame.evaluate((el) => el.scrollHeight - el.clientHeight),
    "nothing inside the frame is clipped by it",
  ).toBeLessThanOrEqual(1);

  // Fold. The heading stays - it is how you get the group back - and its cards go.
  await firstHead.click();
  await expect(firstFrame.locator(".tile")).toHaveCount(0);
  await expect(firstFrame).toHaveClass(/is-collapsed/);
  // The OTHER repository is untouched, which is what keying collapse per frame buys: folding one
  // group must never fold a sibling.
  await expect(secondFrame.locator(".tile")).toHaveCount(1);

  // And back. The label flips with the state, so the control says what it will do next.
  const expandFirst = board.getByRole("button", { name: new RegExp(`Expand ${first}\\b`) });
  await expect(expandFirst).toBeVisible();
  await expandFirst.click();
  await expect(firstFrame.locator(".tile")).toHaveCount(1);
});

test("unchecking Group by repository returns the column to one flat list", async ({
  dashboard,
  daemon,
}) => {
  await dispatchInto(dashboard, daemon, daemon.repo, "first flat card", 1);
  await dispatchInto(dashboard, daemon, daemon.secondRepo, "second flat card", 2);
  await useBoardLayout(dashboard, daemon);

  const board = dashboard.locator("main.board");
  await expect(board.locator(".board-repo")).toHaveCount(2);

  await dashboard.goto(`${daemon.baseURL}/#/settings/display`);
  await openDisplaySection(dashboard, "Theme & layout");
  const toggle = dashboard.getByRole("checkbox", { name: "Group by repository", exact: true });
  // Checked on a profile that has never touched it, which is the setting's half of the
  // shipped-on claim - the board's half is the test above.
  await expect(toggle).toBeChecked();
  await toggle.uncheck();

  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await expect(board.locator(".board-repo")).toHaveCount(0);
  // Every card still on the board. A grouping that dropped a session when switched off would be
  // a worse defect than one that never grouped.
  await expect(board.locator(".tile")).toHaveCount(2);
  await expect(board.locator(".tile-goal", { hasText: "first flat card" })).toBeVisible();
  await expect(board.locator(".tile-goal", { hasText: "second flat card" })).toBeVisible();
});

test("the arrow keys skip a collapsed repository instead of vanishing into it", async ({
  dashboard,
  daemon,
}) => {
  // The consequence of collapse being a VIEW's state while the arrow keys walk the ORDERING.
  // Fold a group and its cards leave the DOM, but nothing had told navigation that - so the
  // cursor stepped into rows nobody can see: no tile drew as selected, the scroll-into-view had
  // no element to reach, and Enter would have opened a session that was not on screen.
  //
  // Asserted through the keyboard rather than over the ordering, because the divergence only
  // exists between the two and a unit test on either half would have passed.
  await dispatchInto(dashboard, daemon, daemon.secondRepo, "aaa first alphabetically", 1);
  await dispatchInto(dashboard, daemon, daemon.repo, "mmm second", 2);
  await dispatchInto(dashboard, daemon, daemon.repo, "zzz third", 3);
  await useBoardLayout(dashboard, daemon);

  const board = dashboard.locator("main.board");
  await expect(board.locator(".board-repo")).toHaveCount(2);
  await expect(board.locator(".tile")).toHaveCount(3);

  // Fold the frame holding the alphabetically FIRST card, which is the one an arrow press from
  // nothing would otherwise land on.
  const firstLeaf = leaf(daemon.secondRepo);
  await dashboard.getByRole("button", { name: new RegExp(`Collapse ${firstLeaf}\\b`) }).click();
  await expect(board.locator(".tile")).toHaveCount(2);

  // One press from no selection: the cursor must land on a card that is actually drawn.
  await dashboard.locator("main.board").click({ position: { x: 4, y: 4 } });
  await dashboard.keyboard.press("ArrowDown");
  const selected = board.locator(".tile.selected");
  await expect(selected).toHaveCount(1);

  // And walking the whole column never selects nothing, which is what stepping through the
  // folded rows looked like.
  for (let press = 0; press < 4; press += 1) {
    await dashboard.keyboard.press("ArrowDown");
    await expect(selected).toHaveCount(1);
  }
  // Every stop was one of the two visible cards, never a folded one.
  await expect(selected.locator(".tile-goal")).not.toHaveText("aaa first alphabetically");
});

test("the Console rail groups its rows by repository, and a heading folds them", async ({
  dashboard,
  daemon,
}) => {
  // The rail is a SECOND rendering of the same grouping - `ConsoleView` draws its own frame and
  // reads the same fold store - and every assertion above it exercises only the Board. A
  // regression here (rows rendering loose in the rail, or a folded group keeping its rows) would
  // have left those green, which is the gap this closes.
  //
  // It matters because the board's focused column BECOMES this rail on drill-in: a grouping that
  // stopped at the morph would read as the fleet regrouping when only the layout moved.
  await dispatchInto(dashboard, daemon, daemon.repo, "rail first card", 1);
  await dispatchInto(dashboard, daemon, daemon.repo, "rail second card", 2);
  await dispatchInto(dashboard, daemon, daemon.secondRepo, "rail other repo", 3);
  await selectConsoleLayout(dashboard, daemon);

  const rail = dashboard.getByRole("navigation", { name: "Sessions" });
  const frames = rail.locator(".rail-repo");
  await expect(frames).toHaveCount(2);
  await expect(rail.locator("button.rail-row")).toHaveCount(3);

  const own = leaf(daemon.repo);
  const other = leaf(daemon.secondRepo);
  const ownFrame = frames.filter({
    has: dashboard.locator(".rail-repo-group .reg-title", { hasText: new RegExp(`^${own}$`) }),
  });
  const otherFrame = frames.filter({
    has: dashboard.locator(".rail-repo-group .reg-title", { hasText: new RegExp(`^${other}$`) }),
  });

  // CONTAINMENT, which is the claim a frame makes: the two sessions dispatched into one
  // repository are inside that repository's frame, not merely somewhere in the rail.
  await expect(ownFrame.locator("button.rail-row")).toHaveCount(2);
  await expect(otherFrame.locator("button.rail-row")).toHaveCount(1);
  // And no row is left loose outside a frame, which is what "rendering loose in the rail" means.
  await expect(rail.locator("button.rail-row")).toHaveCount(
    await ownFrame.locator("button.rail-row").count()
      + await otherFrame.locator("button.rail-row").count(),
  );

  // The head says which repository and how much of it, in the rail's own register.
  await expect(ownFrame.locator(".reg-stage")).toHaveText("2 agents");

  // The rail's dot is DRAWN, unlike the board's. A rail row has no frame to carry a coloured
  // edge, so the swatch is the only colour a repository gets here - and the board hiding it
  // (see the Board case above) is a stylesheet decision about surfaces, not a component that
  // stopped rendering it.
  const railSwatch = ownFrame.locator(".rail-repo-group .brh-swatch");
  await expect(railSwatch).toBeVisible();
  expect(
    await railSwatch.evaluate((el) => getComputedStyle(el).backgroundColor),
    "the rail's swatch is painted from --repo-c",
  ).toMatch(/^rgb\(/);

  // Folding takes its rows away and leaves the other frame alone.
  await dashboard.getByRole("button", { name: new RegExp(`Collapse ${own}\\b`) }).click();
  await expect(ownFrame.locator("button.rail-row")).toHaveCount(0);
  await expect(otherFrame.locator("button.rail-row")).toHaveCount(1);
  await expect(rail.locator("button.rail-row")).toHaveCount(1);

  // And back, through the label that flipped with the state.
  await dashboard.getByRole("button", { name: new RegExp(`Expand ${own}\\b`) }).click();
  await expect(ownFrame.locator("button.rail-row")).toHaveCount(2);
});
