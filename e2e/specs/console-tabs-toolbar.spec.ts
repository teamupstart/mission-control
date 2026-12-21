import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { DETAIL_TAB_RUNGS } from "../../src/web/detailTabsLadder.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

/**
 * The console detail's tab strip IS the conversation's toolbar.
 *
 * The worktree band that used to sit above the transcript is gone, and the controls -
 * the compact control/view menus and the two launchers - live in the tab row, which already ran
 * the full width with dead space after "Files". That band was ~81px of the ~294px of fixed
 * chrome above the transcript in a 600px pane, and the conversation gets it back
 * (`docs/plans/console-header-density/plan.md`).
 *
 * These behaviors need a browser to verify:
 *
 *  1. The controls are really in the tab row, they really work from there, and the pane's
 *     worktree path appears exactly ONCE - in the `PATH`/`BRANCH` row. Twice would recreate
 *     the duplication this whole effort started from.
 *  2. The `t` / `a` chords still resolve from the shared Console/Board detail. That break is
 *     silent: App parks a
 *     `pendingLauncherAction` and clears it only when a `SessionLaunchers` registers for
 *     that id, so a host with no strip leaves a pending action that never fires and a stale
 *     ref that fires on some unrelated later mount.
 *  3. The row stays ONE row on a narrow pane, and the labels it sheds keep their accessible
 *     names. Modelled on `topbar-one-row.spec.ts`, including its width-based "is it actually
 *     drawn" poll - a visually-hidden label still has a 1x1 box, so Playwright counts it
 *     visible and `toBeVisible` cannot tell a shed label from a drawn one.
 *
 * No model tokens: `MISSION_CLAUDE_BIN` points at the fake throughout.
 */

const EVIDENCE = artifactsDir("console-tabs-toolbar");

async function shoot(page: Page, target: Locator, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  // Off every control first: `Tooltip` portals a bubble under a resting pointer, and it
  // lands on top of the row being photographed.
  await page.mouse.move(0, 0);
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/console-tabs-toolbar/${name}.png`);
}

async function dispatch(page: Page, daemon: DaemonHandle, goal: string): Promise<void> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  // The combobox portals its listbox over the fields below and reopens on every keystroke.
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(goal);
  await dialog
    .locator("select")
    .filter({ hasText: "finish without a Workflow" })
    .selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
}

/**
 * Switch to the Console layout and open one session's detail.
 *
 * Written to the daemon rather than to `localStorage`, because the web store hydrates from
 * `GET /api/ui/config` at boot and overwrites the local cache - the same idiom
 * `conversation-terminal-view.spec.ts` uses. The session is then chosen the way a person
 * chooses one, off the rail by name, so the detail under test is one somebody arrived at.
 */
async function openConsoleDetail(page: Page, daemon: DaemonHandle, name: RegExp): Promise<Locator> {
  const response = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ layout: "console" }),
  });
  expect(((await response.json()) as { config?: { layout?: string } }).config?.layout).toBe(
    "console",
  );
  await page.reload();

  const rail = page.getByRole("navigation", { name: "Sessions" });
  await rail.getByRole("button", { name }).click();
  const detail = page.locator(".cdetail");
  await expect(detail).toBeVisible();
  return detail;
}

/**
 * Assert whether an element is actually DRAWN, rather than clipped to the 1x1
 * visually-hidden box a shed label keeps so it can hold on to its accessible name.
 * Playwright counts that box as visible, so `toBeVisible` cannot tell the two apart and the
 * width has to be read. Polled, because a rung lands a frame after the resize that caused it.
 */
async function expectDrawn(locator: Locator, want: boolean, why: string): Promise<void> {
  await expect
    .poll(async () => ((await locator.boundingBox())?.width ?? 0) > 2, { message: why })
    .toBe(want);
}

interface Row {
  /** How many rows the strip's controls are laid out on. */
  rows: number;
  /** The rungs currently applied, e.g. `1 2`. */
  rung: string;
  /** The room the row has, and how much text it carries - the fit's two guards. */
  container: number;
  textLength: number;
}

/**
 * Read the tab strip after letting the fit run.
 *
 * The wait is not slack. `ResizeObserver` delivers after layout and before paint, so a
 * sample taken between a viewport change and that delivery catches a row the operator never
 * sees - which reads as an intermittent two-row failure at scattered widths.
 */
async function readRow(page: Page): Promise<Row> {
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  return await page.evaluate(() => {
    const row = document.querySelector(".detail-tabs") as HTMLElement;
    const style = getComputedStyle(row);
    const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    // One row is as tall as the tallest control on it. A second row costs the 6px row-gap
    // plus a ~37px tab, so this is never a close call.
    const tallest = Math.max(0, ...[...row.children].map((k) => (k as HTMLElement).offsetHeight));
    return {
      rows: row.clientHeight - padY > tallest + 2 ? 2 : 1,
      rung: row.dataset.rung ?? "",
      container: Math.round(
        row.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      ),
      textLength: (row.textContent ?? "").length,
    };
  });
}

test("the console detail's tab row carries the conversation's toolbar, and the path once", async ({
  dashboard,
  daemon,
}) => {
  await dispatch(dashboard, daemon, "fold the toolbar into the tab row");
  const detail = await openConsoleDetail(dashboard, daemon, /Fold the Toolbar Into the Tab Row/i);

  const tabs = detail.locator(".detail-tabs");
  await expect(tabs).toBeVisible();

  // The three controls are IN the tab row - asserted through the row rather than through the
  // detail, which is the difference between "they moved" and "they exist somewhere".
  await expect(tabs.getByRole("button", { name: "Conversation view" })).toBeVisible();
  await expect(tabs.getByRole("button", { name: /Terminal$/ })).toBeVisible();
  await expect(tabs.getByRole("button", { name: /Claude Code$/ })).toBeVisible();
  // And Foreman is still at the far end of it, past them.
  await expect(tabs.getByRole("button", { name: /foreman/i })).toBeVisible();

  // The band they came from is gone: the conversation pane draws no strip of its own.
  await expect(detail.locator(".detail-conv .conv-launch")).toHaveCount(0);

  // The reply box owns its row outright: the composer carries no delivery selector, so
  // nothing reclaims the band the launch strip gave up.
  await expect(detail.locator(".compose-row").getByPlaceholder(/^Reply to this session/)).toBeVisible();
  await expect(detail.getByRole("combobox", { name: "Message delivery" })).toHaveCount(0);

  // The worktree path appears EXACTLY ONCE in the pane, in the `PATH`/`BRANCH` row. This is
  // the assertion that keeps the move from recreating the duplication the plan started from:
  // option 2 keeps that row, so a copy in the tab strip would be the second one.
  const cwd = (await detail.locator(".detail-sub .kv").first().innerText()).split("\n").pop()!;
  const leaf = cwd.trim().split("/").filter(Boolean).pop()!;
  expect(leaf.length, "the path row rendered nothing to look for").toBeGreaterThan(3);
  await expect(tabs.getByText(leaf)).toHaveCount(0);

  // And the point of all of it: the log takes a materially larger share of the pane. Stated
  // as a SHARE rather than as a pixel count, because the absolute figure is a function of
  // the window and of the font stack, while the split between the log and the chrome
  // stacked on top of it inside `.detail-conv` is the thing this change moved. Measured on
  // this machine at a 600px detail: 236/404 = 58% before, 285/404 = 71% after - so a 65%
  // floor fails the previous commit and passes this one with room on both sides.
  const share = await dashboard.evaluate(() => {
    const conv = document.querySelector(".detail-conv") as HTMLElement;
    const log = document.querySelector(".transcript-log") as HTMLElement;
    return log.getBoundingClientRect().height / conv.getBoundingClientRect().height;
  });
  expect(share, "the transcript log is not taking the height the retired band gave back")
    .toBeGreaterThan(0.65);

  await shoot(dashboard, detail, "01-console-detail-tab-toolbar");
});

test("the toggle in the tab row really switches the conversation under it", async ({
  dashboard,
  daemon,
}) => {
  // `useSessionConversationView` re-renders only its OWN caller, and the caller is now
  // `ConsoleDetail` rather than the panel that draws the log. That works because the panel
  // is this component's child and is not memoized - a cascade, not a subscription - so the
  // claim is worth asserting rather than reasoning about. A sibling of the panel would have
  // set the override and left the log drawn in the other rendering.
  await dispatch(dashboard, daemon, "switch the rendering from the tab row");
  const detail = await openConsoleDetail(dashboard, daemon, /Switch the Rendering From the Tab Row/i);

  const toggle = detail.locator(".detail-tabs").getByRole("button", { name: "Conversation view" });
  await expect(toggle).toHaveAttribute("aria-label", "Conversation view: Chat");
  await expect(detail.getByRole("region", { name: "Conversation terminal" })).toHaveCount(0);

  await toggle.click();
  await dashboard.getByRole("menuitemradio", { name: "Terminal" }).click();
  await expect(toggle).toHaveAttribute("aria-label", "Conversation view: Terminal");
  await expect(detail.getByRole("region", { name: "Conversation terminal" })).toBeVisible();
  await expect(detail.getByPlaceholder(/^Send the next instruction/)).toBeEnabled();

  await toggle.click();
  await dashboard.getByRole("menuitemradio", { name: "Chat" }).click();
  await expect(toggle).toHaveAttribute("aria-label", "Conversation view: Chat");
  await expect(detail.getByRole("region", { name: "Conversation terminal" })).toHaveCount(0);
  await expect(detail.getByPlaceholder(/^Reply to this session/)).toBeVisible();

  // The toggle is about the pane you are READING, so it stands down on a tab that is not the
  // conversation - where its rendering choices would affect a surface not on screen.
  // The launchers do not: they open the session somewhere else, which is a question you can
  // ask from any tab.
  await detail.getByRole("tab", { name: /Files/ }).click();
  await expect(toggle).toHaveCount(0);
  await expect(
    detail.locator(".detail-tabs").getByRole("button", { name: /Terminal$/ }),
  ).toBeVisible();
});

test("t reaches the tab row's launcher in the console too", async ({ dashboard, daemon }) => {
  // The other half of the same registration. The console's strip is the one that registers
  // now, and it does so from a row that is mounted on every tab - so the chord resolves
  // without first having to reveal the conversation.
  await dispatch(dashboard, daemon, "drive the console launcher by chord");
  const detail = await openConsoleDetail(dashboard, daemon, /Drive the Console Launcher by Chord/i);
  await expect(detail.locator(".detail-tabs .conv-launch")).toBeVisible();

  await detail.getByRole("tab", { name: /Files/ }).click();
  await dashboard.keyboard.press("t");
  const menu = detail.getByRole("menu", { name: /Open a shell in the worktree with/ });
  await expect(menu).toBeVisible();
  // It is the tab row's button that owns it, not a resurrected second mount in the pane.
  await expect(detail.locator(".detail-tabs .launch-pop")).toHaveCount(1);
  await dashboard.keyboard.press("Escape");
});

// Fixture daemons start with Voice addressing off. Shipped installs have it on, and then every
// session's row also carries the speaker menu - the ~50px that rung 5 exists to find.
for (const voice of [false, true]) {
  test(`the tab row stays one row on a narrow pane, and keeps every name (voice ${voice ? "on" : "off"})`, async ({
    dashboard,
    daemon,
  }) => {
    if (voice) {
      const response = await fetch(daemon.baseURL + "/api/feature-flags", {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "flag", id: "voice", enabled: true }),
      });
      expect(response.ok, "Voice addressing could not be switched on").toBe(true);
    }
    await dispatch(dashboard, daemon, "hold the tab row to one line");
    const detail = await openConsoleDetail(dashboard, daemon, /Hold the Tab Row to One Line/i);
    const tabs = detail.locator(".detail-tabs");
    await expect(tabs.getByRole("button", { name: /^Spoken announcements/ })).toHaveCount(voice ? 1 : 0);

    // Wide first, so the narrow case below is a change rather than a starting condition.
    await dashboard.setViewportSize({ width: 1800, height: 900 });
    const wide = await readRow(dashboard);
    expect(wide.rows, "the row is already stacked at 1800px").toBe(1);
    const viewIcon = tabs.getByRole("button", { name: "Conversation view" }).locator("svg");
    await expect(viewIcon).toBeVisible();

    // The reported width. The console gives the rail ~300px, so this is the pane the design
    // mockup measured a 101px overflow at.
    await dashboard.setViewportSize({ width: 1160, height: 900 });
    const narrow = await readRow(dashboard);

    // Photographed BEFORE the assertion, so the same command run against the commit this
    // builds on produces the stacked frame rather than stopping at a red assertion with
    // nothing to look at. "One row" is checkable in the DOM as a height; it is only legible
    // as a toolbar here.
    await shoot(dashboard, tabs, voice ? "03-narrow-one-row-voice" : "03-narrow-one-row");

    expect(narrow.rows, `the tab row wrapped to ${narrow.rows} rows`).toBe(1);
    expect(narrow.rung, "the row bought that by spending no rung at all").not.toBe("");

    // The view icon and its accessible name survive at every width.
    await expect(viewIcon).toBeVisible();
    await expect(tabs.getByRole("button", { name: "Conversation view" })).toBeVisible();
    // And no tab ever gives up its own word. The tabs are what this row IS.
    for (const label of ["Conversation", "Intent", "Work queue", "Workflows", "Scouts", "Diff", "Files"]) {
      await expectDrawn(
        tabs.getByRole("tab", { name: new RegExp(label) }),
        true,
        `the ${label} tab was shed, and no rung may ever do that`,
      );
    }

    // The invariant, stated without a magic number: at every width the row is either on one
    // line or has already spent every rung it has. A threshold cannot promise that, because
    // this row's requirement moves with the session - the agent's own name, the Foreman slot's
    // three shapes, the queue pip.
    const allRungs = Array.from({ length: DETAIL_TAB_RUNGS }, (_, i) => i + 1).join(" ");
    const stacked: string[] = [];
    for (let width = 1800; width >= 900; width -= 40) {
      await dashboard.setViewportSize({ width, height: 900 });
      const row = await readRow(dashboard);
      if (row.rows === 1 || row.rung === allRungs) continue;
      stacked.push(`${width}px (rungs applied: "${row.rung}")`);
    }
    expect(stacked, "the tab row stacked while it still had rungs in hand").toEqual([]);

    // And it is a ladder, not a ratchet: the words come back when the room does. A fit that
    // only ever collapsed would satisfy the sweep above completely and leave the row reading
    // as unnamed glyphs for the rest of the session.
    await dashboard.setViewportSize({ width: 1800, height: 900 });
    const back = await readRow(dashboard);
    expect(back.rows).toBe(1);
    expect(
      back.rung.split(" ").filter(Boolean).length,
      `the wide row still holds the narrow row's rungs ("${back.rung}" after "${narrow.rung}")`,
    ).toBeLessThan(narrow.rung.split(" ").filter(Boolean).length);
    await expect(viewIcon).toBeVisible();
  });
}

test("compact session menus share one row and support keyboard view selection", async ({ dashboard, daemon }) => {
  await dispatch(dashboard, daemon, "compact session menus");
  const detail = await openConsoleDetail(dashboard, daemon, /Compact Session Menus/i);
  await expect(detail.getByPlaceholder(/^Reply to this session/)).toBeEnabled();
  await expect(detail.locator(".turn").first()).toBeVisible();
  await detail.getByPlaceholder(/^Reply to this session/).fill("Keep the conversation concise.");
  await detail.getByPlaceholder(/^Reply to this session/).press("Enter");
  await expect(detail.getByText("Mock reply to: Keep the conversation concise.", { exact: true })).toBeVisible();
  const tabs = detail.getByRole("tablist", { name: "Session detail" });
  const control = tabs.getByRole("button", { name: "Session control: Off" });
  const view = tabs.getByRole("button", { name: "Conversation view" });
  await expect(control).toBeVisible();
  await expect(view).toHaveAttribute("aria-haspopup", "menu");
  await expect(view.locator("svg")).toBeVisible();
  await expect(detail.getByRole("checkbox", { name: "Control other sessions" })).toHaveCount(0);
  const before = await detail.locator(".transcript-log").boundingBox();
  const positions = await Promise.all([control.boundingBox(), view.boundingBox()]);
  expect(positions[0]!.x + positions[0]!.width).toBeLessThanOrEqual(positions[1]!.x);
  expect(Math.abs(positions[0]!.y - positions[1]!.y)).toBeLessThan(2);
  expect(positions[0]!.width).toBeLessThan(60);
  expect(positions[1]!.width).toBeLessThan(60);

  await control.click();
  const controlMenu = dashboard.getByRole("menu", { name: "Control other sessions" });
  await expect(controlMenu.getByRole("menuitemradio", { name: "Off", exact: true })).toBeChecked();
  await expect(controlMenu.getByRole("menuitemradio", { name: "On", exact: true })).toBeDisabled();
  const choices = await controlMenu.getByRole("menuitemradio").evaluateAll(rows => rows.map(row => {
    const { x, y, width, height } = row.getBoundingClientRect();
    return { x, y, width, height };
  }));
  expect(choices[1]!.y).toBeGreaterThanOrEqual(choices[0]!.y + choices[0]!.height);
  expect(choices[0]!.x).toBe(choices[1]!.x);
  expect(choices[0]!.width).toBeGreaterThan(240);
  const during = await detail.locator(".transcript-log").boundingBox();
  expect(during!.height).toBe(before!.height);
  await shoot(dashboard, detail, "04-session-control-menu");
  await dashboard.keyboard.press("Escape");
  await expect(control).toBeFocused();

  await view.focus();
  await dashboard.keyboard.press("Enter");
  const viewMenu = dashboard.getByRole("menu", { name: "Conversation view" });
  await expect(viewMenu.getByRole("menuitemradio", { name: "Chat" })).toBeChecked();
  await expect(viewMenu.getByRole("menuitemradio", { name: "Chat" })).toBeFocused();
  const chatTip = dashboard.locator(".tooltip").filter({ hasText: "Turns as messages:" });
  await expect(chatTip).toBeVisible();
  // Placed at the focused row's measured coordinates, not the menu's pre-layout origin: the
  // bubble sits beside the menu (an option's tooltip never covers its siblings, #1315) and
  // level with the row it explains.
  const tipBox = (await chatTip.boundingBox())!;
  const menuBox = (await viewMenu.boundingBox())!;
  const chatBox = (await viewMenu.getByRole("menuitemradio", { name: "Chat" }).boundingBox())!;
  expect(tipBox.x + tipBox.width <= menuBox.x || tipBox.x >= menuBox.x + menuBox.width).toBe(true);
  expect(tipBox.y).toBeLessThan(chatBox.y + chatBox.height);
  expect(tipBox.y + tipBox.height).toBeGreaterThan(chatBox.y);
  // Photograph the choices without the focused row's help bubble covering the heading.
  await viewMenu.focus();
  await shoot(dashboard, detail, "05-conversation-view-menu");
  await viewMenu.getByRole("menuitemradio", { name: "Chat" }).focus();
  await dashboard.keyboard.press("ArrowDown");
  await dashboard.keyboard.press("Enter");
  await expect(viewMenu).toHaveCount(0);
  await expect(view).toHaveAttribute("aria-label", "Conversation view: Terminal");
  await expect(detail.getByRole("region", { name: "Conversation terminal" })).toBeVisible();
  await expect(view).toBeFocused();
  await view.click();
  await expect(viewMenu.getByRole("menuitemradio", { name: "Terminal" })).toBeChecked();
  await expect(viewMenu.getByRole("menuitemradio", { name: "Terminal" })).toBeFocused();
  await dashboard.keyboard.press("Home");
  await dashboard.keyboard.press("Enter");
  await expect(view).toHaveAttribute("aria-label", "Conversation view: Chat");
  await expect(detail.getByPlaceholder(/^Reply to this session/)).toBeVisible();
  await control.click();
  await view.click();
  await expect(controlMenu).toHaveCount(0);
  await expect(viewMenu).toBeVisible();
  await tabs.getByRole("tab", { name: /Files/ }).click();
  await expect(viewMenu).toHaveCount(0);
});

test("a session menu opens above a trigger in the lower half of the viewport", async ({ dashboard, daemon }) => {
  await dispatch(dashboard, daemon, "lower screen session menu");
  const detail = await openConsoleDetail(dashboard, daemon, /Lower Screen Session Menu/i);
  await expect(detail.getByPlaceholder(/^Reply to this session/)).toBeEnabled();

  // A short window puts the real toolbar in the lower half, without moving or mocking it.
  // The compact topbar places the tab row near y=217px, so 410px keeps it cleanly below midpoint.
  const viewport = { width: 1280, height: 410 };
  await dashboard.setViewportSize(viewport);
  const view = detail.getByRole("button", { name: "Conversation view" });
  await expect(view).toBeVisible();
  expect((await view.boundingBox())!.y).toBeGreaterThan(viewport.height / 2);
  await view.click();

  const menu = dashboard.getByRole("menu", { name: "Conversation view" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitemradio", { checked: true })).toBeFocused();
  const triggerBox = (await view.boundingBox())!;
  const menuBox = (await menu.boundingBox())!;
  expect(triggerBox.y).toBeGreaterThan(viewport.height / 2);
  expect(menuBox.y + menuBox.height).toBeLessThan(triggerBox.y);
  expect(menuBox.x).toBeGreaterThanOrEqual(0);
  expect(menuBox.y).toBeGreaterThanOrEqual(0);
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(viewport.width);
  expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(viewport.height);
  console.log(`LOWER_SCREEN_MENU ${JSON.stringify({ viewport, trigger: triggerBox, menu: menuBox })}`);

  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(EVIDENCE, { recursive: true });
    await menu.focus();
    await dashboard.mouse.move(0, 0);
    await dashboard.screenshot({ path: `${EVIDENCE}06-lower-screen-menu.png` });
    console.log("CAPTURED e2e/.artifacts/console-tabs-toolbar/06-lower-screen-menu.png");
  }
});

test("a tall session menu scrolls within the space above or below its trigger", async ({ dashboard, daemon }) => {
  await dispatch(dashboard, daemon, "tall session menu");
  const detail = await openConsoleDetail(dashboard, daemon, /Tall Session Menu/i);
  await expect(detail.getByPlaceholder(/^Reply to this session/)).toBeEnabled();
  // Larger user text makes the explanatory copy wrap. Keep the real toolbar geometry
  // and menu content so this exercises available space, not a mocked menu rectangle.
  await dashboard.addStyleTag({ content: ".session-toolbar-note { font-size: 18px; line-height: 1.6; }" });
  const control = detail.getByRole("button", { name: "Session control: Off" });
  const menu = dashboard.getByRole("menu", { name: "Control other sessions" });
  // 410px puts the compact-chrome toolbar (y~217px) in the lower half; 500px puts it in the
  // upper half while leaving ~242px below it so the enlarged menu overflows and scrolls.
  for (const height of [410, 500]) {
    const viewport = { width: 1280, height };
    await dashboard.setViewportSize(viewport);
    // Let the responsive layout settle before the menu measures its trigger.
    await readRow(dashboard);
    await control.click();
    await expect(menu).toBeVisible();
    const trigger = (await control.boundingBox())!;
    const box = (await menu.boundingBox())!;
    if (height === 410) {
      expect(trigger.y).toBeGreaterThan(height / 2);
      expect(box.y + box.height).toBeLessThan(trigger.y);
    } else {
      expect(trigger.y).toBeLessThan(height / 2);
      expect(box.y).toBeGreaterThan(trigger.y + trigger.height);
    }
    expect(box.y).toBeGreaterThanOrEqual(8);
    expect(box.y + box.height).toBeLessThanOrEqual(height - 8);
    expect(await menu.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
    await menu.locator(".session-toolbar-foot").scrollIntoViewIfNeeded();
    await expect(menu.locator(".session-toolbar-foot")).toBeInViewport();
    console.log(`TALL_SESSION_MENU ${JSON.stringify({ viewport, trigger, menu: box })}`);
    if (process.env.MC_E2E_EVIDENCE === "1") {
      mkdirSync(EVIDENCE, { recursive: true });
      await menu.evaluate(el => { el.scrollTop = 0; });
      await menu.focus();
      await dashboard.mouse.move(0, 0);
      await dashboard.screenshot({ path: `${EVIDENCE}07-tall-menu-${height}.png` });
    }
    await dashboard.keyboard.press("Escape");
    await expect(control).toBeFocused();
  }
});
