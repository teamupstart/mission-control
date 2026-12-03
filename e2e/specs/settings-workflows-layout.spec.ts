import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

/**
 * The Workflows settings panel reads as two columns, with its live readings above the fold.
 *
 * What was wrong: the panel was one column 2115px tall inside an 831px scrollport - 2.55
 * screens - and the five escalation tiles plus the health counters were the LAST things on
 * it, below y=1720, while 640px of width sat unused beside them the whole way down. So the
 * two tiles that can mean "somebody must look" (*Needs you*, *GitHub Inspector gates*) were
 * the least reachable things on the panel an operator opens to find them.
 *
 * Only this layer can settle it. The render test pins which column each anchor's markup
 * lands in, and markup is exactly what cannot answer this: `.sc-split` is a CSS grid, so
 * whether the two columns are actually SIDE BY SIDE, whether the strip is actually within
 * the first screenful, and how tall the laid-out panel really is are all facts about used
 * geometry that a string of HTML does not contain. A panel could satisfy every assertion in
 * `workflow-settings-panel.test.ts` and still stack into one 2115px column if a media query
 * or a `max-width` disagreed.
 *
 * So the claims here are all measured rectangles:
 *
 *   1. The columns overlap vertically and do not overlap horizontally - which is what
 *      "beside", rather than "above", means.
 *   2. The escalation strip's bottom is inside the first 831px of the panel.
 *   3. Retention sits with the counters it is measured against, in the readings column.
 *   4. The panel is under two screens tall, where it used to be 2.55.
 *
 * No model tokens: nothing here dispatches, runs a workflow or reaches a Persona. It reads
 * one settings panel against the daemon's own config and status routes.
 */

const EVIDENCE = artifactsDir("settings-workflows-layout");

/**
 * One screenful, as a fixed budget rather than as this run's own viewport.
 *
 * 831px is the settings scrollport measured on the live app at 1440x900, which is the window
 * the regression was reported and measured in - the panel was 2115px there, 2.55 screens.
 * This suite runs at Playwright's `Desktop Chrome` default of 1280x720, so it is deliberately
 * NOT the height of the viewport under test: it is the yardstick the numbers in the change
 * were quoted against, and every assertion using it measures from the PANEL's top so the page
 * header's height cannot shift the result.
 */
const SCROLLPORT = 831;

/** Photograph a state this spec has already asserted on, behind the suite's evidence flag. */
async function shoot(target: Page | Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/settings-workflows-layout/${name}.png`);
}

/** A laid-out rectangle, or a failure naming what could not be measured. */
async function rect(target: Locator, what: string): Promise<{
  top: number;
  bottom: number;
  left: number;
  right: number;
  height: number;
}> {
  const box = await target.boundingBox();
  if (!box) throw new Error(`${what} has no laid-out box`);
  return {
    top: box.y,
    bottom: box.y + box.height,
    left: box.x,
    right: box.x + box.width,
    height: box.height,
  };
}

test("Settings Workflows draws policy beside its readings, with the strip above the fold", async ({
  dashboard, daemon,
}) => {
  expect((await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "workflow-history-retention", enabled: false }),
  })).ok).toBe(true);
  await dashboard.goto(`${dashboard.url().split("#")[0]}#/settings/workflows`);
  await expect(dashboard.getByRole("tab", { name: /Workflows/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  const panel = dashboard.locator("section.wf-settings");
  await expect(panel).toBeVisible();

  // The strip only draws once the status read lands, and every geometric claim below is
  // about where it sits - so wait for the tile rather than measuring an absent one.
  const strip = panel.locator(".sc-strip-links");
  await expect(strip).toBeVisible();
  await expect(strip.getByText("Needs you")).toBeVisible();
  await expect(strip.getByText("GitHub Inspector gates")).toBeVisible();

  const controls = panel.locator(".sc-controls");
  const readings = panel.locator(".wf-readings");
  await expect(controls).toBeVisible();
  await expect(readings).toBeVisible();

  // 1. BESIDE, not above. Horizontal ranges are disjoint and vertical ranges overlap; a
  //    panel that had collapsed back to one column fails both halves of this.
  const left = await rect(controls, "the control column");
  const right = await rect(readings, "the readings column");
  expect(
    left.right,
    "the control column overlaps the readings column horizontally",
  ).toBeLessThanOrEqual(right.left + 1);
  expect(
    Math.min(left.bottom, right.bottom) - Math.max(left.top, right.top),
    "the two columns do not overlap vertically, so they are stacked and not side by side",
  ).toBeGreaterThan(100);

  // 2. The escalation summary is within the first screenful of the panel. Measured from the
  //    PANEL's top rather than the viewport's, so the assertion does not silently depend on
  //    how tall the page header happens to be on the day.
  const stripBox = await rect(strip, "the escalation strip");
  expect(
    stripBox.bottom - left.top,
    "the escalation strip is no longer inside the first screenful of the panel",
  ).toBeLessThan(SCROLLPORT);

  // 3. Retention is with the counters that measure it, and the switches are not.
  const retention = await rect(
    panel.locator('.sc-card[data-anchor="workflows/retention"]'),
    "the retention card",
  );
  const health = await rect(
    panel.locator('.sc-card[data-anchor="workflows/health"]'),
    "the health card",
  );
  const liveDelivery = await rect(
    panel.locator('.sc-card[data-anchor="workflows/live-delivery"]'),
    "the Live delivery card",
  );
  expect(retention.left, "retention left the readings column").toBeGreaterThanOrEqual(
    right.left - 1,
  );
  expect(health.left, "the health counters left the readings column").toBeGreaterThanOrEqual(
    right.left - 1,
  );
  expect(liveDelivery.right, "Live delivery left the control column").toBeLessThanOrEqual(
    right.left + 1,
  );

  // 4. Under two screens, where the single column was 2.55. Asserted as a bound rather than
  //    an exact height: the copy in these cards is edited often, and a test that pinned the
  //    pixel would fail on a reworded sentence while saying nothing about the scroll.
  expect(
    left.height,
    "the panel is back over two screens tall",
  ).toBeLessThan(SCROLLPORT * 2);
  expect(
    Math.max(left.height, right.height),
    "the panel is back over two screens tall",
  ).toBeLessThan(SCROLLPORT * 2);

  // The six health counters SHARE lines rather than taking six full-width rows, which is
  // what a used-width measurement can see and markup cannot: two counters on one line have
  // the same `top`.
  //
  // Two claims, because they fail for different reasons. The counters must SHARE lines
  // rather than stack one per line, and the grid must never place more than TWO tracks.
  //
  // The upper bound is asserted because it used to be accidental. With a bare
  // `minmax(260px, 1fr)` the count was held at two only by `.settings-page`'s unrelated
  // 1400px cap, which leaves this grid 708px - under the 824px a third 260px track needs.
  // Lifting that cap gives the grid 832px and, before the fix, a third track: six counters
  // in two rows of three. The floor is now `max(260px, calc(50% - 11px))`, so two tracks
  // exactly fill the container and a third cannot be placed at any width.
  const rows = panel.locator('.sc-card[data-anchor="workflows/health"] .sc-health-row');
  await expect(rows).toHaveCount(6);
  const grid = panel.locator('.sc-card[data-anchor="workflows/health"] .wf-health-grid');
  const tracks = await grid.evaluate(
    (node) => getComputedStyle(node).gridTemplateColumns.split(" ").length,
  );
  expect(tracks, "the health grid placed more than two columns").toBeLessThanOrEqual(2);
  const tops = await rows.evaluateAll((nodes) =>
    nodes.map((node) => Math.round(node.getBoundingClientRect().top)),
  );
  expect(
    new Set(tops).size,
    "the health counters are laid out one per line instead of sharing lines",
  ).toBeLessThan(6);

  // The retention boxes are on one row with their Apply, and each keeps the full phrase as
  // its accessible name - which is how this spec reaches them without a `data-testid`.
  const raw = dashboard.getByLabel("Raw evidence days");
  const history = dashboard.getByLabel("Completed run days");
  const newest = dashboard.getByLabel("Newest completed runs kept");
  const apply = panel.getByRole("button", { name: "Apply" });
  await expect(raw).toBeVisible();
  await expect(newest).toBeVisible();
  await expect(apply).toBeVisible();
  const boxes = await Promise.all([
    rect(raw, "the raw evidence box"),
    rect(history, "the run history box"),
    rect(newest, "the newest-kept box"),
    rect(apply, "the Apply button"),
  ]);
  // "On one row" means all four share a horizontal scanline: the lowest top is still above
  // the highest bottom. If the flex row wrapped, the wrapped item's top would be at or below
  // the first line's bottom and this flips.
  //
  // Deliberately NOT a comparison of their `top` values. The first version of this bucketed
  // each top into 8px bins and required one bin, which passed on macOS and failed on the CI
  // Linux runner with "expected 1, received 2" - because `align-items: flex-end` aligns the
  // items' BOTTOMS, and the Apply button renders a few pixels taller than a number input
  // there, so the tops legitimately differ while the row is intact. CI's own failure
  // screenshot showed four controls side by side. The assertion was wrong, not the layout,
  // and a tolerance would only have moved the threshold that platform metrics can cross.
  const highestBottom = Math.min(...boxes.map((box) => box.bottom));
  const lowestTop = Math.max(...boxes.map((box) => box.top));
  expect(
    lowestTop,
    "the retention boxes and their Apply wrapped onto more than one row",
  ).toBeLessThan(highestBottom);

  // The panel still grows NO run list: `WorkflowRuns.tsx` owns that, and the wide column
  // holds readings. A tile is a link INTO that list, which is the distinction being kept.
  await expect(panel.locator(".sc-table, .sc-pager, .sc-ledger")).toHaveCount(0);
  await expect(strip.getByRole("link", { name: /Needs you/ })).toHaveAttribute(
    "href",
    /#\/runs\?status=waiting_for_session/,
  );

  // Two captures, because they answer different halves of the claim. The element shot shows
  // both columns end to end; only the VIEWPORT shot can show what is above the fold, which is
  // the whole point of moving the strip - a 1271px panel photographed as an element says
  // nothing about which of it fits in 900px of window.
  await shoot(panel, "workflows-two-column");
  await shoot(dashboard, "workflows-two-column-viewport");

  // A NARROW window collapses the split, and the readings must still lead.
  //
  // This is a measured regression, not a hypothetical. `.wf-settings > .sc-split` is two
  // classes and the shared collapse is one, inside a media query - and a media query does
  // not raise specificity - so the first cut of the width rule outranked the collapse at
  // every width and Workflows never folded at all: at an 820px window it squeezed both
  // columns into 320px and a sliver and ran to 3345px, four screens. The fix gates the
  // two-column rule on `min-width`, and the readings lead the collapsed layout because they
  // come first in the DOM - the shared "controls lead on narrow" default would put five
  // policy cards above the two tiles that mean "somebody must look", rebuilding this panel's
  // original defect at the one size where scrolling costs most.
  await dashboard.setViewportSize({ width: 900, height: 900 });
  await expect(strip).toBeVisible();
  const folded = {
    controls: await rect(controls, "the folded control column"),
    readings: await rect(readings, "the folded readings column"),
    strip: await rect(strip, "the folded strip"),
  };
  expect(
    folded.controls.left,
    "the columns are still side by side at 900px, so the split never collapsed",
  ).toBeCloseTo(folded.readings.left, -1);
  expect(
    folded.readings.top,
    "the readings column fell below the policy cards when the split collapsed",
  ).toBeLessThan(folded.controls.top);
  expect(
    folded.strip.bottom - folded.readings.top,
    "the escalation strip is not the first thing in the collapsed panel",
  ).toBeLessThan(200);

  // FOCUS ORDER, at the width where the layout is a single linear column.
  //
  // This is the assertion the `order: -1` version could not have passed. `order` moves boxes
  // and never moves focus, so that version showed the readings first here while the tab
  // sequence still entered the policy switches first - and the relationship between the two
  // inverted at the breakpoint, which is worse than either order consistently applied. The
  // panel now leads with the readings in the DOM and places the control column into grid
  // column 1 at desktop widths, so one sequence serves both layouts.
  //
  // A collapsed panel is a linear stack, so here the visual order is unambiguous and focus
  // must agree with it. Both facts are read from the live document rather than from the
  // markup, because the whole failure mode is CSS disagreeing with the DOM.
  const focus = await panel.evaluate((root) => {
    const controlsEl = root.querySelector(".sc-controls")!;
    const readingsEl = root.querySelector(".wf-readings")!;
    const tabbable = [...root.querySelectorAll<HTMLElement>(
      'a[href], button, input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])',
    )].filter((el) => !(el as HTMLInputElement).disabled && el.offsetParent !== null);
    const seq = tabbable.map((el) => (readingsEl.contains(el) ? "readings" : "controls"));
    return {
      first: seq[0] ?? null,
      // Each column's tabbables must be contiguous. A sequence that ping-pongs between the
      // columns would preserve neither column's meaning.
      blocks: seq.filter((column, i) => i === 0 || seq[i - 1] !== column).length,
      readingsTop: readingsEl.getBoundingClientRect().top,
      controlsTop: controlsEl.getBoundingClientRect().top,
      count: seq.length,
    };
  });
  expect(focus.count, "the panel has no tabbable controls to order").toBeGreaterThan(4);
  expect(
    focus.readingsTop,
    "the readings are not visually first in the collapsed panel",
  ).toBeLessThan(focus.controlsTop);
  expect(
    focus.first,
    "focus enters the control column first while the readings are drawn above it",
  ).toBe("readings");
  expect(
    focus.blocks,
    "the tab sequence alternates between the two columns instead of completing each",
  ).toBe(2);

  await shoot(dashboard, "workflows-collapsed-viewport");
});

test("history retention dropdown saves the selected period", async ({ dashboard, daemon }) => {
  await dashboard.goto(`${daemon.baseURL}/#/settings/workflows`);
  const card = dashboard.locator('[data-anchor="workflows/retention"]');
  const history = card.getByRole("combobox", { name: "Keep workflow history for" });
  await expect(history).toHaveValue("30");
  await shoot(dashboard, "history-default");
  await history.selectOption("90");
  const saved = dashboard.waitForResponse(res => res.url().endsWith("/api/workflows/config")
    && res.request().method() === "PATCH");
  await card.getByRole("button", { name: "Apply" }).click();
  expect((await saved).ok()).toBe(true);
  await dashboard.reload();
  await expect(history).toHaveValue("90");
  await shoot(card, "history-period");
});

test("shortening history requires confirmation and a refused save preserves the draft for retry", async ({ dashboard, daemon }) => {
  const configUrl = `${daemon.baseURL}/api/workflows/config`;
  const headers = { "content-type": "application/json" };
  expect((await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT", headers,
    body: JSON.stringify({ kind: "flag", id: "workflow-history-retention", enabled: true }),
  })).ok).toBe(true);
  expect((await fetch(configUrl, {
    method: "PATCH", headers, body: JSON.stringify({ retention: { completedRunDays: 90 } }),
  })).ok).toBe(true);
  const storedDays = async () => (await (await fetch(configUrl)).json()).retention.completedRunDays;
  await dashboard.goto(`${daemon.baseURL}/#/settings/workflows`);
  const card = dashboard.locator('[data-anchor="workflows/retention"]');
  const history = card.getByRole("combobox", { name: "Keep workflow history for" });
  const apply = card.getByRole("button", { name: "Apply" });
  const dialog = dashboard.getByRole("dialog", { name: "Shorten Workflow retention" });
  const confirm = dialog.getByRole("button", { name: "Shorten retention" });
  await expect(history).toHaveValue("90");
  await history.selectOption("30");
  await apply.click();
  await expectContentClearsBorder(dialog);
  await expect(dialog).toContainText("Blocked runs without recent activity may be cancelled sooner.");
  expect(await storedDays()).toBe(90);
  await shoot(dialog, "shorter-history-confirmation");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(await storedDays()).toBe(90);

  // Send a stale confirmation once. The real daemon must refuse to apply it.
  await dashboard.route(configUrl, async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    const body = route.request().postDataJSON();
    body.retentionConfirmation.current.completedRunDays = 180;
    await route.continue({ postData: JSON.stringify(body) });
  });
  await apply.click();
  await confirm.click();
  await expect(dashboard.getByRole("alert")).toContainText("Workflow retention would shorten");
  expect(await storedDays()).toBe(90);
  await expect(history).toHaveValue("30");
  await shoot(dashboard.locator("section.wf-settings"), "shorter-history-refused");
  await dashboard.unroute(configUrl);
  await apply.click();
  expect(await storedDays()).toBe(90);
  await confirm.click();
  await expect.poll(storedDays).toBe(30);
  await dashboard.reload();
  await expect(history).toHaveValue("30");
});

test("a custom history period saves 365 and 3650 days across reload and rejects invalid day counts", async ({ dashboard, daemon }) => {
  const configUrl = `${daemon.baseURL}/api/workflows/config`;
  await dashboard.goto(`${daemon.baseURL}/#/settings/workflows`);
  const card = dashboard.locator('[data-anchor="workflows/retention"]');
  const history = card.getByRole("combobox", { name: "Keep workflow history for" });
  const custom = card.getByRole("spinbutton", { name: "Custom history days" });
  const apply = card.getByRole("button", { name: "Apply" });

  await expect(history).toHaveValue("30");
  await history.selectOption({ label: "Custom…" });
  await custom.fill("29");
  await apply.click();
  await expect(dashboard.getByRole("alert")).toContainText("between 30 and 3650");
  expect((await (await fetch(configUrl)).json()).retention.completedRunDays).toBe(30);

  await custom.fill("365");
  await shoot(card, "custom-year-entry");
  const saved = dashboard.waitForResponse(res => res.url() === configUrl && res.request().method() === "PATCH");
  await apply.click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON().retention).toEqual({ completedRunDays: 365 });
  await expect(history).toHaveValue("365");
  await dashboard.reload();
  await expect(history.locator("option:checked")).toHaveText("365 days");
  await expect(custom).toBeHidden();
  await shoot(card, "custom-year-saved");

  await history.selectOption({ label: "Custom…" });
  await custom.fill("3650");
  await apply.click();
  await expect(history).toHaveValue("3650");
  await dashboard.reload();
  await expect(history.locator("option:checked")).toHaveText("3650 days");
  await shoot(card, "custom-maximum-saved");

  await history.selectOption({ label: "Custom…" });
  const alert = dashboard.getByRole("alert");
  for (const invalid of ["3651", "365.5"]) {
    await custom.fill(invalid);
    await expect(alert).toBeHidden();
    await apply.click();
    await expect(alert).toContainText("must be a whole number between 30 and 3650");
    expect((await (await fetch(configUrl)).json()).retention.completedRunDays).toBe(3650);
  }
});

for (const damage of ["null retention", "invalid newest-run limit"] as const) {
  test(`the default panel repairs ${damage} and resumes cleanup`, async ({ dashboard, daemon }) => {
    const configUrl = `${daemon.baseURL}/api/workflows/config`;
    const status = async () => (await fetch(`${daemon.baseURL}/api/workflows/status`)).json();
    const damaged = damage === "null retention" ? null : { rawEvidenceDays: 60, completedRunDays: 365, maxCompletedRuns: -1 };
    await daemon.shutdown();
    withDaemonDb(daemon, db => db.prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES ('workflows', ?)")
      .run(JSON.stringify({ retention: damaged })));
    await daemon.restart();
    await expect.poll(async () => (await status()).lastRetentionError).toBe("retention_config_invalid");
    await dashboard.goto(`${daemon.baseURL}/#/settings/workflows`);
    const card = dashboard.locator('[data-anchor="workflows/retention"]');
    const warning = card.getByRole("alert");
    const count = card.getByRole("spinbutton", { name: "Newest completed runs kept" });
    await expect(warning).toContainText("Cleanup is paused");
    await expect(count).toHaveValue("1000");
    const history = card.getByRole("combobox", { name: "Keep workflow history for" });
    await expect(history).toHaveValue(damaged ? "365" : "30");
    await history.selectOption("90");
    await count.fill("1200");
    if (!damaged) {
      await warning.click();
      await shoot(card, "retention-repair");
    }
    const saved = dashboard.waitForResponse(res => res.url() === configUrl && res.request().method() === "PATCH");
    await card.getByRole("button", { name: "Apply" }).click();
    if (damaged) {
      const dialog = dashboard.getByRole("dialog", { name: "Shorten Workflow retention" });
      await expectContentClearsBorder(dialog);
      expect((await (await fetch(configUrl)).json()).retention.completedRunDays).toBe(365);
      await dialog.getByRole("button", { name: "Shorten retention" }).click();
    }
    const response = await saved;
    expect(response.ok()).toBe(true);
    const limits = { rawEvidenceDays: damaged?.rawEvidenceDays ?? 30, completedRunDays: 90, maxCompletedRuns: 1200 };
    expect(response.request().postDataJSON().retention).toEqual(limits);
    await expect(warning).toBeHidden();
    await expect(count).toBeHidden();
    await daemon.shutdown();
    await daemon.restart();
    await expect.poll(status).toMatchObject({ lastRetentionAt: expect.any(Number), lastRetentionError: null });
    expect((await (await fetch(configUrl)).json()).retention).toEqual(limits);
  });
}

test("a stale repair cannot overwrite a shorter history period confirmed in another dashboard", async ({ dashboard, daemon }) => {
  const configUrl = `${daemon.baseURL}/api/workflows/config`;
  withDaemonDb(daemon, db => db.prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES ('workflows', ?)")
    .run(JSON.stringify({ retention: { rawEvidenceDays: 60, completedRunDays: 365, maxCompletedRuns: -1 } })));
  const stale = await (await fetch(configUrl)).json();
  await dashboard.route(configUrl, route => route.request().method() === "GET"
    ? route.fulfill({ json: stale }) : route.continue());
  const peer = await dashboard.context().newPage();
  const url = `${daemon.baseURL}/#/settings/workflows`;
  await Promise.all([dashboard.goto(url), peer.goto(url)]);
  const card = dashboard.locator('[data-anchor="workflows/retention"]');
  const history = { name: "Keep workflow history for" };
  await expect(card.getByRole("combobox", history)).toHaveValue("365");
  await card.getByRole("spinbutton", { name: "Newest completed runs kept" }).fill("1500");
  await peer.getByRole("combobox", history).selectOption("90");
  await peer.getByRole("button", { name: "Apply", exact: true }).click();
  const dialog = peer.getByRole("dialog", { name: "Shorten Workflow retention" });
  await expectContentClearsBorder(dialog);
  await dialog.getByRole("button", { name: "Shorten retention" }).click();
  await expect(peer.getByRole("spinbutton", { name: "Newest completed runs kept" })).toBeHidden();

  const attempted = dashboard.waitForResponse(res => res.url() === configUrl && res.request().method() === "PATCH");
  await card.getByRole("button", { name: "Apply" }).click();
  expect((await attempted).status()).toBe(409);
  await expect(dashboard.getByText("Retention settings changed. Reload Workflow settings before repairing them.")).toBeVisible();
  expect((await (await fetch(configUrl)).json()).retention).toEqual({
    rawEvidenceDays: 60, completedRunDays: 90, maxCompletedRuns: 1000,
  });
  await dashboard.unroute(configUrl);
  await dashboard.reload();
  await expect(card.getByRole("combobox", history)).toHaveValue("90");
  await shoot(card, "history-after-concurrent-repair");
});

test("an evidence-only edit preserves a saved 75-day history period", async ({ dashboard, daemon }) => {
  const configUrl = `${daemon.baseURL}/api/workflows/config`;
  const headers = { "content-type": "application/json" };
  expect((await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT", headers,
    body: JSON.stringify({ kind: "flag", id: "workflow-history-retention", enabled: true }),
  })).ok).toBe(true);
  expect((await fetch(configUrl, {
    method: "PATCH", headers, body: JSON.stringify({ retention: { completedRunDays: 75 } }),
  })).ok).toBe(true);
  await dashboard.goto(`${daemon.baseURL}/#/settings/workflows`);
  const card = dashboard.locator('[data-anchor="workflows/retention"]');
  const history = card.getByRole("combobox", { name: "Keep workflow history for" });
  await expect(history).toHaveValue("75");
  await expect(history.locator("option:checked")).toHaveText("75 days");
  await card.getByRole("spinbutton", { name: "Raw evidence days" }).fill("45");
  const saved = dashboard.waitForResponse(res => res.url() === configUrl && res.request().method() === "PATCH");
  await card.getByRole("button", { name: "Apply" }).click();
  expect((await saved).ok()).toBe(true);
  const config = await fetch(configUrl);
  expect(config.ok).toBe(true);
  expect((await config.json()).retention).toMatchObject({ rawEvidenceDays: 45, completedRunDays: 75 });
  await dashboard.reload();
  await expect(history).toHaveValue("75");
  await expect(card.getByRole("spinbutton", { name: "Raw evidence days" })).toHaveValue("45");
  await shoot(card, "custom-history-after-evidence-edit");
});

test("a retention draft survives a failed config refresh and can be saved after recovery", async ({ dashboard, daemon }) => {
  const url = `${daemon.baseURL}/api/workflows/config`;
  await dashboard.goto(`${daemon.baseURL}/#/settings/workflows`);
  const card = dashboard.locator('[data-anchor="workflows/retention"]');
  const history = card.getByRole("combobox", { name: "Keep workflow history for" });
  await history.selectOption("custom");
  const days = card.getByRole("spinbutton", { name: "Custom history days" });
  await days.fill("365");
  await dashboard.route(url, route => route.fulfill({ status: 503, json: { error: "temporarily unavailable" } }));
  const apply = card.getByRole("button", { name: "Apply", exact: true });
  await expect(apply).toBeDisabled({ timeout: 12_000 });
  await dashboard.unroute(url);
  await expect(apply).toBeEnabled({ timeout: 12_000 });
  await expect(days).toHaveValue("365");
  await apply.click();
  await expect(history).toHaveValue("365");
  expect((await (await fetch(url)).json()).retention.completedRunDays).toBe(365);
});

test("a custom history draft stays selected after a peer changes the saved period", async ({ dashboard, daemon }) => {
  const configUrl = `${daemon.baseURL}/api/workflows/config`;
  expect((await fetch(configUrl, {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ retention: { completedRunDays: 75 } }),
  })).ok).toBe(true);
  const peer = await dashboard.context().newPage();
  const url = `${daemon.baseURL}/#/settings/workflows`;
  await Promise.all([dashboard.goto(url), peer.goto(url)]);
  const label = { name: "Keep workflow history for" };
  const history = dashboard.getByRole("combobox", label);
  await expect(history).toHaveValue("75");
  await history.selectOption("60");
  await history.selectOption("75");
  await peer.getByRole("combobox", label).selectOption("90");
  await peer.getByRole("spinbutton", { name: "Raw evidence days" }).fill("45");
  await peer.getByRole("button", { name: "Apply", exact: true }).click();

  // The other field witnesses that the poll reached the form with the peer's new limits.
  await expect(dashboard.getByRole("spinbutton", { name: "Raw evidence days" })).toHaveValue("45");
  await expect(history.locator("option:checked")).toHaveText("75 days");
  await shoot(dashboard.locator('[data-anchor="workflows/retention"]'), "custom-draft-after-poll");
  await dashboard.getByRole("button", { name: "Apply", exact: true }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Shorten Workflow retention" });
  await expectContentClearsBorder(dialog);
  const saved = dashboard.waitForResponse(res => res.url() === configUrl && res.request().method() === "PATCH");
  await dialog.getByRole("button", { name: "Shorten retention" }).click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON().retention).toEqual({ completedRunDays: 75 });
  expect((await response.json()).retention).toMatchObject({ completedRunDays: 75, rawEvidenceDays: 45 });
  await dashboard.reload();
  await expect(history).toHaveValue("75");
});

test("an evidence-only save from a stale dashboard preserves a peer's shorter history", async ({ dashboard, daemon }) => {
  const configUrl = `${daemon.baseURL}/api/workflows/config`;
  expect((await fetch(configUrl, {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ retention: { completedRunDays: 90, maxCompletedRuns: 1200 } }),
  })).ok).toBe(true);
  const staleConfig = await (await fetch(configUrl)).json();
  // Keep this window's reads at the last poll. Writes still reach the daemon.
  await dashboard.route(configUrl, route => route.request().method() === "GET"
    ? route.fulfill({ json: staleConfig }) : route.continue());
  const settingsUrl = `${daemon.baseURL}/#/settings/workflows`;
  const peer = await dashboard.context().newPage();
  await Promise.all([dashboard.goto(settingsUrl), peer.goto(settingsUrl)]);
  const history = { name: "Keep workflow history for" };
  await expect(dashboard.getByRole("combobox", history)).toHaveValue("90");
  await dashboard.getByRole("spinbutton", { name: "Raw evidence days" }).fill("45");

  await peer.getByRole("combobox", history).selectOption("30");
  await peer.getByRole("button", { name: "Apply", exact: true }).click();
  const confirmation = peer.getByRole("dialog", { name: "Shorten Workflow retention" });
  await expectContentClearsBorder(confirmation);
  const peerSave = peer.waitForResponse(res => res.url() === configUrl && res.request().method() === "PATCH");
  await confirmation.getByRole("button", { name: "Shorten retention" }).click();
  const confirmed = await peerSave;
  expect(confirmed.ok()).toBe(true);
  expect(confirmed.request().postDataJSON()).toMatchObject({
    retentionConfirmation: {
      mode: "age-only", current: staleConfig.retention, proposed: { ...staleConfig.retention, completedRunDays: 30 },
    },
  });
  expect(confirmed.request().postDataJSON().retention).toEqual({ completedRunDays: 30 });
  await expect(dashboard.getByRole("combobox", history)).toHaveValue("90");
  const draftSave = dashboard.waitForResponse(res => res.url() === configUrl && res.request().method() === "PATCH");
  await dashboard.getByRole("button", { name: "Apply", exact: true }).click();
  const saved = await draftSave;
  expect(saved.ok()).toBe(true);
  expect(saved.request().postDataJSON()).toEqual({ retention: { rawEvidenceDays: 45 } });
  expect((await (await fetch(configUrl)).json()).retention).toEqual({
    completedRunDays: 30, rawEvidenceDays: 45, maxCompletedRuns: 1200,
  });
  await dashboard.unroute(configUrl);
  await dashboard.reload();
  await expect(dashboard.getByRole("combobox", history)).toHaveValue("30");
  await expect(dashboard.getByRole("spinbutton", { name: "Raw evidence days" })).toHaveValue("45");
  await shoot(dashboard.locator('[data-anchor="workflows/retention"]'), "concurrent-retention-edits");
});

test("the retention form uses the mode of its config response while a newer policy is active", async ({ dashboard, daemon }) => {
  const headers = { "content-type": "application/json" };
  const configUrl = `${daemon.baseURL}/api/workflows/config`;
  const setMode = (enabled: boolean) => fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT", headers, body: JSON.stringify({ kind: "flag", id: "workflow-history-retention", enabled }),
  });
  expect((await setMode(false)).ok).toBe(true);
  const saved = await fetch(configUrl, { method: "PATCH", headers, body: JSON.stringify({ retention: { completedRunDays: 365 } }) });
  expect(saved.ok).toBe(true);
  const legacy = await saved.json();
  expect(legacy.retentionMode).toBe("legacy");
  expect((await setMode(true)).ok).toBe(true);
  await dashboard.route(configUrl, route => route.request().method() === "GET"
    ? route.fulfill({ json: legacy }) : route.continue());
  await dashboard.goto(`${daemon.baseURL}/#/settings/workflows`);
  const card = dashboard.locator('[data-anchor="workflows/retention"]');
  const days = card.getByRole("spinbutton", { name: "Completed run days" });
  await expect(days).toHaveValue("365");
  await days.fill("45");
  await card.getByRole("button", { name: "Apply" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Shorten Workflow retention" });
  await expectContentClearsBorder(dialog);
  await expect(dialog).toContainText("never age-pruned");
  const saving = dashboard.waitForResponse(res => res.url() === configUrl && res.request().method() === "PATCH");
  await dialog.getByRole("button", { name: "Shorten retention" }).click();
  const response = await saving;
  expect(response.request().postDataJSON().retentionConfirmation.mode).toBe("legacy");
  expect(response.status()).toBe(409);
  await dashboard.unroute(configUrl);
  const history = card.getByRole("combobox", { name: "Keep workflow history for" });
  await expect(history).toHaveValue("365", { timeout: 12_000 });
  await shoot(card, "policy-mode-from-config");
});

test("switching retention policy discards the legacy draft and requires a new shortening confirmation", async ({ dashboard, daemon }) => {
  const headers = { "content-type": "application/json" };
  const configUrl = `${daemon.baseURL}/api/workflows/config`;
  const switchPolicy = async (enabled: boolean) => {
    const response = await fetch(`${daemon.baseURL}/api/feature-flags`, {
      method: "PUT", headers,
      body: JSON.stringify({ kind: "flag", id: "workflow-history-retention", enabled }),
    });
    expect(response.ok).toBe(true);
  };
  await switchPolicy(false);
  const read = await (await fetch(configUrl)).json();
  expect(read.retention.completedRunDays).toBe(180);
  const write = await fetch(configUrl, {
    method: "PUT", headers, body: JSON.stringify({ skipPassedJudges: false }),
  });
  expect(write.ok).toBe(true);
  const current = (await write.json()).retention;
  expect(current).toEqual(read.retention);
  await switchPolicy(true);
  expect((await (await fetch(configUrl)).json()).retention.completedRunDays).toBe(30);

  // An explicitly chosen 180 days does survive the same policy switch.
  await switchPolicy(false);
  const chosen = await fetch(configUrl, {
    method: "PUT", headers, body: JSON.stringify({ retention: { completedRunDays: 180 } }),
  });
  expect(chosen.ok).toBe(true);

  await dashboard.goto(`${daemon.baseURL}/#/settings/workflows`);
  const card = dashboard.locator('[data-anchor="workflows/retention"]');
  const apply = card.getByRole("button", { name: "Apply" });
  const dialog = dashboard.getByRole("dialog", { name: "Shorten Workflow retention" });
  await card.getByRole("spinbutton", { name: "Completed run days" }).fill("75");
  await apply.click();
  await expectContentClearsBorder(dialog);
  await expect(dialog).toContainText("never age-pruned");
  await switchPolicy(true);
  await expect(dialog).toBeHidden();
  const history = card.getByRole("combobox", { name: "Keep workflow history for" });
  await expect(history).toHaveValue("180");
  // Even a client that confirmed before receiving the flag event cannot use the old consent.
  const proposed = { ...current, completedRunDays: 75 };
  const stale = await fetch(configUrl, {
    method: "PATCH", headers, body: JSON.stringify({
      retention: proposed, retentionConfirmation: { mode: "legacy", current, proposed },
    }),
  });
  expect(stale.status).toBe(409);
  expect((await (await fetch(configUrl)).json()).retention).toEqual(current);
  await history.selectOption("90");
  await apply.click();
  await expect(dialog).toContainText("Blocked runs without recent activity may be cancelled sooner.");
  await shoot(dialog, "policy-change-confirmation");
  await dialog.getByRole("button", { name: "Shorten retention" }).click();
  await expect.poll(async () => (await (await fetch(configUrl)).json()).retention.completedRunDays).toBe(90);
});
