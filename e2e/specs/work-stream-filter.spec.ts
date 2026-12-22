import { expect, test } from "../fixtures/test.ts";
import {
  createTask,
  createWorkStream,
  enableWorkStreams,
  expectButtonsClearEachOther,
  setLayout,
  setSkin,
  shootEvidence,
  shootEvidenceSkins,
} from "../fixtures/work-streams.ts";

test("Left rail switcher, filtered Board/Console/drill-in, card markers, display settings, palette, and invalid filter notices", async ({
  dashboard: page,
  daemon,
}) => {
  await enableWorkStreams(daemon.baseURL);
  for (const id of ["inbox-title-bar", "focused-inbox"]) {
    const flagRes = await fetch(`${daemon.baseURL}/api/feature-flags`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "flag", id, enabled: true }),
    });
    expect(flagRes.ok).toBe(true);
  }
  await setLayout(daemon.baseURL, "board");
  await setSkin(daemon.baseURL, "orca-dark");

  const payments = await createWorkStream(daemon.baseURL, "Payments v2", "#e0714a");
  const auth = await createWorkStream(daemon.baseURL, "Auth Refresh", "#7b7ef0");
  await createWorkStream(daemon.baseURL, "Mobile Polish", "#19b3b8");
  const archived = await createWorkStream(daemon.baseURL, "Legacy Billing", "#cc66e0");

  // Archive Legacy Billing so we can verify View 20 archived fallback notice.
  const detailRes = await fetch(`${daemon.baseURL}/api/work-streams/${archived.id}`);
  const detail = (await detailRes.json()) as { completion: { revision: string } };
  const archRes = await fetch(`${daemon.baseURL}/api/work-streams/${archived.id}/complete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ revision: detail.completion.revision }),
  });
  expect(archRes.ok).toBe(true);

  await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Migrate checkout ledger",
    intent: "Migrate checkout ledger",
    workStreamId: payments.id,
    backlog: false,
  });
  await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Rotate OAuth keys",
    intent: "Rotate OAuth keys",
    workStreamId: auth.id,
    backlog: true,
  });
  await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Fix README typo",
    intent: "Fix README typo",
    workStreamId: null,
    backlog: true,
  });

  // Cross-repository task in Auth Refresh (daemon.secondRepo); once idle, trigger a permission prompt -> fleet-wide Inbox attention.
  const crossRepoTask = await createTask(daemon.baseURL, {
    repoRoot: daemon.secondRepo,
    title: "Cross-repo permission gate",
    intent: "Cross-repo permission gate",
    workStreamId: auth.id,
    backlog: false,
  });

  // Launch a Resident (D10: residents always stay visible when filtering Fleet by work stream).
  const residentLaunch = await fetch(
    `${daemon.baseURL}/api/residents/profiles/builtin%3Asidekick/launch`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoRoot: null, requestId: "ws-filter-resident" }),
    },
  );
  expect(residentLaunch.ok).toBe(true);

  // Wait for the cross-repo session and resident session to spawn, then send the permission prompt to Auth Refresh.
  let crossRepoSessionId = "";
  await expect.poll(async () => {
    const sessions = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Array<{
      id: string;
      state: string;
      task?: { id: string } | null;
    }>;
    const hit = sessions.find((s) => s.task?.id === crossRepoTask.id && s.state === "idle");
    if (hit) crossRepoSessionId = hit.id;
    return sessions.length >= 3 && crossRepoSessionId.length > 0;
  }, { timeout: 25_000 }).toBe(true);

  const askRes = await fetch(
    `${daemon.baseURL}/api/sessions/${encodeURIComponent(crossRepoSessionId)}/send`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "ask permission to run the suite",
        submit: true,
        origin: "human",
      }),
    },
  );
  expect(askRes.ok).toBe(true);

  await page.reload();
  await expect(page.getByRole("button", { name: /Keep awake/ })).toContainText("live", {
    timeout: 20_000,
  });

  // Wait for cross-repo permission ask to hit the fleet-wide Inbox before testing filtered views.
  const inboxBtn = page.getByRole("button", { name: /^Inbox,.*\b1 to answer/ });
  await expect(inboxBtn).toBeVisible({ timeout: 25_000 });

  // View 01 Option F: 44px left-column rail + 228px hover flyout with zero layout shift.
  const rail = page.getByRole("navigation", { name: "Work streams switcher" });
  await expect(rail).toBeVisible();
  const railBoxBefore = await rail.boundingBox();
  expect(Math.round(railBoxBefore!.width)).toBe(44);

  const mainBefore = await page.locator(".fleet-ws-main").boundingBox();
  await rail.hover();
  await expect(page.getByRole("searchbox", { name: "Search work streams" })).toBeVisible();
  const mainAfter = await page.locator(".fleet-ws-main").boundingBox();
  expect(Math.round(mainAfter!.x)).toBe(Math.round(mainBefore!.x));
  await shootEvidenceSkins(page, "01-fleet-switcher");

  // View 03 & View 12: All streams shows quiet neutral hairline tag on non-Default cards/backlog.
  await page.mouse.move(700, 120);
  await expect(page.locator(".tile .ws-tag", { hasText: "Payments v2" }).first()).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.locator(".bl-card .ws-tag", { hasText: "Auth Refresh" })).toBeVisible();
  await shootEvidenceSkins(page, "03-all-streams-board");

  // View 02 Option A: filter to Payments v2 via the expanded flyout -> context strip visible, card tag omitted,
  // resident stays visible (D10), and fleet-wide attention count stays unchanged.
  await rail.hover();
  await expect(page.getByRole("searchbox", { name: "Search work streams" })).toBeVisible();
  await rail.locator(".lc-flyout").getByRole("button", { name: /Payments v2/ }).click();
  await expect(page).toHaveURL(new RegExp(`stream=${payments.id}`));
  const strip = page.getByRole("region", { name: "Active work stream filter" });
  await expect(strip).toContainText("Payments v2");
  await expect(strip).toContainText("Residents always shown");
  await expect(page.locator(".tile .ws-tag")).toHaveCount(0);
  await expect(page.locator("main").getByText("Rotate OAuth keys")).toHaveCount(0);
  // Resident stays visible on filtered Board (D10).
  await expect(page.locator(".tile").filter({ hasText: /Sidekick/i }).first()).toBeVisible({
    timeout: 15_000,
  });
  // Fleet-wide attention stays unchanged while filtered to Payments v2.
  await expect(inboxBtn).toBeVisible();
  await shootEvidenceSkins(page, "02-filtered-board");

  // Cross-stream reveal (D25): opening the out-of-stream Auth Refresh attention item resets filter to All streams & shows notice.
  await inboxBtn.click();
  const inboxDialog = page.getByRole("dialog", { name: /Inbox/i });
  await expect(inboxDialog).toBeVisible();
  const openInFleet = inboxDialog.getByRole("button", { name: "Open session" }).first();
  await expect(openInFleet).toBeVisible();
  await openInFleet.click();
  await expect(page).toHaveURL(/#\/fleet$/);
  await expect(page.getByText(/Switched this window from Payments v2 to All streams to reveal/i)).toBeVisible();
  await page.getByRole("button", { name: "Dismiss" }).click();
  await page.getByRole("button", { name: "Back to the board" }).click();

  // In-stream focusSession: opening the Auth Refresh attention item while already filtered to Auth Refresh
  // preserves the active work stream filter and shows no cross-stream reveal notice.
  await rail.hover();
  await rail.locator(".lc-flyout").getByRole("button", { name: /Auth Refresh/ }).click();
  await expect(page).toHaveURL(new RegExp(`stream=${auth.id}`));
  await inboxBtn.click();
  await expect(inboxDialog).toBeVisible();
  await inboxDialog.getByRole("button", { name: "Open session" }).first().click();
  await expect(page).toHaveURL(new RegExp(`stream=${auth.id}`));
  await expect(page.getByText(/Switched this window from/i)).toHaveCount(0);
  await page.getByRole("button", { name: "Back to the board (Auth Refresh)" }).click();

  await rail.hover();
  await rail.locator(".lc-flyout").getByRole("button", { name: /Payments v2/ }).click();
  await expect(page).toHaveURL(new RegExp(`stream=${payments.id}`));

  // View 05 Option B & View 06 None (D28): drill into session on filtered Board.
  await page.locator(".tile").filter({ hasText: "Migrate checkout ledger" }).first().click();
  const backBtn = page.getByRole("button", { name: "Back to the board (Payments v2)" });
  await expect(backBtn).toBeVisible();
  // D28: ConsoleDetail displays NO work stream tag/chip.
  await expect(page.locator(".detail-head .ws-tag, .detail-sub .ws-tag")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "More session actions" })).toBeVisible();
  await shootEvidenceSkins(page, "05-06-drill-in-detail");
  await backBtn.click();

  // Empty filtered stream recovery state (View 02 Option A): full-width dashed-border centered panel.
  await rail.hover();
  await rail.locator(".lc-flyout").getByRole("button", { name: /Mobile Polish/ }).click();
  await expect(page.getByRole("heading", { name: "No active sessions in Mobile Polish" })).toBeVisible();
  const emptyPanel = page.locator(".fb-empty");
  await expect(emptyPanel).toBeVisible();
  const emptyBox = await emptyPanel.boundingBox();
  expect(emptyBox!.width).toBeGreaterThan(700);
  const emptyStyle = await emptyPanel.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { borderTopStyle: cs.borderTopStyle, textAlign: cs.textAlign, alignItems: cs.alignItems };
  });
  expect(emptyStyle).toEqual({ borderTopStyle: "dashed", textAlign: "center", alignItems: "center" });
  const dispatchIntoEmpty = page.getByRole("button", { name: "Dispatch into Mobile Polish" });
  const showAllEmpty = page.getByRole("button", { name: "Show all streams" });
  await expect(dispatchIntoEmpty).toBeVisible();
  await expect(showAllEmpty).toBeVisible();
  await shootEvidenceSkins(page, "02-empty-stream");

  // Exercise both empty-stream recovery controls: Dispatch preselects Mobile Polish, Show all streams clears filter.
  await dispatchIntoEmpty.click();
  const emptyDispatchDialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(emptyDispatchDialog).toBeVisible();
  await expect(emptyDispatchDialog.getByRole("button", { name: "Work stream" })).toContainText("Mobile Polish");
  await expect(emptyDispatchDialog.getByText("Preselected from fleet filter")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(emptyDispatchDialog).toBeHidden();

  await showAllEmpty.click();
  await expect(page).toHaveURL(/#\/fleet$/);
  await expect(page.locator(".tile").filter({ hasText: "Migrate checkout ledger" }).first()).toBeVisible();
  await expect(page.locator(".bl-card").filter({ hasText: "Rotate OAuth keys" })).toBeVisible();

  // View 04 Option A: Console view filtered rail sticky header bar.
  await setLayout(daemon.baseURL, "console");
  await page.goto(`${daemon.baseURL}/#/fleet?stream=${payments.id}`);
  await page.reload();
  const fcBar = page.getByRole("region", { name: "Filtered work stream" });
  await expect(fcBar).toContainText("Payments v2");
  await shootEvidenceSkins(page, "04-filtered-console");
  if (process.env.MC_E2E_EVIDENCE) {
    await page.getByRole("button", { name: "Fold the session rail" }).click();
    await expect(page.locator(".console-rail.is-folded")).toBeVisible();
    await shootEvidenceSkins(page, "04-filtered-console-folded");
    await page.locator(".console-rail.is-folded button").first().click();
    await expect(fcBar).toBeVisible();
  }
  await page.getByRole("button", { name: "Clear stream filter" }).click();
  await expect(page).toHaveURL(/#\/fleet$/);

  // View 20 Option A: Archived link fallback notice & zero-overlap button spacing at desktop + compact widths.
  await page.goto(`${daemon.baseURL}/#/fleet?stream=${archived.id}`);
  await expect(page).toHaveURL(/#\/fleet$/);
  const viewCompletedBtn = page.getByRole("button", { name: "View in Completed" });
  const dismissBtn = page.getByRole("button", { name: "Dismiss" });
  await expect(page.getByText("Legacy Billing was archived.")).toBeVisible();
  await expectButtonsClearEachOther(viewCompletedBtn, dismissBtn);
  const viewBox = await viewCompletedBtn.boundingBox();
  const dismissBox = await dismissBtn.boundingBox();
  expect(dismissBox!.y).toBeLessThan(viewBox!.y);
  expect(dismissBox!.x).toBeGreaterThan(viewBox!.x);
  await shootEvidenceSkins(page, "20-invalid-filter-notice");

  // Compact width spacing check (View 20 operator requirement).
  await page.setViewportSize({ width: 480, height: 800 });
  await expectButtonsClearEachOther(viewCompletedBtn, dismissBtn);
  await shootEvidenceSkins(page, "20-invalid-filter-notice-compact");
  await page.setViewportSize({ width: 1280, height: 800 });
  await dismissBtn.click();

  // View 20 Option A (deleted/unknown link with deep-link target): clears invalid stream while
  // preserving the requested task target, and renders the notice without View in Completed.
  await page.goto(`${daemon.baseURL}/#/fleet?stream=ws_01ZZZZZZZZZZZZZZZZZZZZZZ&task=pending-deep-link`);
  await expect(page).toHaveURL(/#\/fleet\?task=pending-deep-link$/);
  await expect(
    page.getByText("That work stream link no longer exists (deleted or unknown)."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "View in Completed" })).toHaveCount(0);
  await page.getByRole("button", { name: "Dismiss" }).click();

  // Orca Light verification of filtered Board + notice.
  await setSkin(daemon.baseURL, "orca-light");
  await setLayout(daemon.baseURL, "board");
  await page.goto(`${daemon.baseURL}/#/fleet?stream=${payments.id}`);
  await page.reload();
  await expect(page.getByRole("region", { name: "Active work stream filter" })).toBeVisible();
  await shootEvidence(page, "02-filtered-board-light");

  // View 21 & View 22: Display settings Work stream item + live toggle effect + Top bar Search description.
  await page.goto(`${daemon.baseURL}/#/settings/display`);
  await page.getByRole("button", { name: /Board cards/ }).click();
  const wsCheckbox = page.getByRole("checkbox", { name: "Work stream", exact: true });
  await expect(wsCheckbox).toBeChecked();
  await expect(page.locator(".board-card-preview-stage .ws-tag", { hasText: "Payments v2" })).toBeVisible();
  await shootEvidenceSkins(page, "21-display-settings");

  // Unchecking Work stream hides the neutral hairline tag in both live preview and All-streams Board cards.
  await wsCheckbox.click();
  await expect(wsCheckbox).not.toBeChecked();
  await expect(page.locator(".board-card-preview-stage .ws-tag")).toHaveCount(0);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(page.locator(".tile").filter({ hasText: "Migrate checkout ledger" }).first()).toBeVisible();
  await expect(page.locator(".tile .ws-tag")).toHaveCount(0);
  await page.goto(`${daemon.baseURL}/#/settings/display`);
  await page.getByRole("button", { name: /Board cards/ }).click();
  await wsCheckbox.click();
  await expect(wsCheckbox).toBeChecked();
  await expect(page.locator(".board-card-preview-stage .ws-tag", { hasText: "Payments v2" })).toBeVisible();

  await page.getByRole("tab", { name: /Top bar/ }).click();
  await expect(
    page.getByText(/leaves the 44px Work streams left rail and active filter indicator visible/i),
  ).toBeVisible();
  await shootEvidenceSkins(page, "22-topbar-display-settings");

  // View 24 Option A (Phase 2 subset): Command palette opens unconditionally and executes both Work streams commands.
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(page.getByRole("navigation", { name: "Work streams switcher" })).toBeVisible();
  await page.keyboard.press("Meta+k");
  const paletteDialog = page.getByRole("dialog", { name: "Search everything" });
  await expect(paletteDialog).toBeVisible();
  const paletteInput = paletteDialog.getByRole("combobox", { name: "Search everything" });
  await paletteInput.fill("work stream");
  const wsPageOpt = paletteDialog.getByRole("option", { name: /Work streams/ }).first();
  const wsNewOpt = paletteDialog.getByRole("option", { name: /New work stream/ }).first();
  await expect(wsPageOpt).toBeVisible();
  await expect(wsNewOpt).toBeVisible();
  await shootEvidenceSkins(page, "24-command-palette");
  await wsPageOpt.click();
  await expect(page).toHaveURL(/#\/work-streams$/);

  await page.keyboard.press("Meta+k");
  await expect(paletteDialog).toBeVisible();
  await paletteInput.fill("new work stream");
  await paletteDialog.getByRole("option", { name: /New work stream/ }).first().click();
  await expect(page.getByRole("dialog", { name: "New work stream" })).toBeVisible();
});
