import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { test, expect } from "../fixtures/test.ts";
import { api } from "../fixtures/session-control.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectCheckoutStatus, expectEpisodeStatus } from "../fixtures/session-history.ts";
import type { ManagedEpisodeView, RecoveryCheckoutView } from "../../src/shared/types.ts";
import type { TerminalTargetView } from "../../src/shared/terminal.ts";

/**
 * Session history cards are drawn as Board tiles: the state on the spine and in a flag, the
 * disposition as a kicker, each checkout as a compact block with its path tail, and the Resume
 * picker or Complete confirm opening in place of the buttons. The history and terminal reads are
 * served from fixtures so every state is on screen at once.
 */
const WORKTREES = "/Users/op/.mission-control/worktrees";
const HOLD = "This checkout is on an ordinary shared filesystem, which cannot block writes through files that are already open.";
const NEXT_STEPS = "Stop anything still writing to it, then inspect the checkout and keep any later changes before you remove it yourself.";
const base: ManagedEpisodeView = {
  id: "recoverable", sessionId: "s-recoverable", name: "Fix flaky resume receipt test", taskId: null, state: "recoverable",
  refusal: null, disposition: null, holdReason: null, receiptPending: false, deliveryOutcome: null, observedPrState: null,
  checkouts: [`${WORKTREES}/7c1e40aa/mission-control`],
};
const view: RecoveryCheckoutView = {
  path: `${WORKTREES}/a41c9f02/mission-control`, repoRoot: "/Users/op/workspace/mission-control", state: "waiting-shutdown",
  reason: null, itemId: null, baseOid: null, expiresAt: null, expiresInMs: null, restores: [], returnState: "pending", returnReason: null,
};
const expiresAt = Date.now() + 6 * 24 * 60 * 60 * 1000;
const savedPath = `${WORKTREES}/9b20f1c4/mission-control`;
const episodes: ManagedEpisodeView[] = [
  base,
  { ...base, id: "receipt", sessionId: "s-receipt", name: "Route a shared spoken name", receiptPending: true, checkouts: [`${WORKTREES}/3d88b0e1/mission-control`] },
  { ...base, id: "ending", sessionId: "s-ending", name: "Acknowledge manual storage measurements", state: "ending", disposition: "Completed",
    deliveryOutcome: "Pull request #2015 merged", holdReason: "Runtime stop failed: process 48213 did not exit", checkouts: [view.path], recovery: [view] },
  { ...base, id: "closed", sessionId: "s-closed", name: "Hide settled episodes from session history", state: "ended", disposition: "Ended without shipping",
    checkouts: [savedPath], recovery: [{ ...view, path: savedPath, state: "saved", itemId: "f3a9c2d1-item", expiresAt, expiresInMs: expiresAt - Date.now(),
      returnState: "held", returnReason: `${HOLD} ${NEXT_STEPS}`,
      restores: [{ id: "r1", destination: "/Users/op/workspace/mission-control-recovery-f3a9c2d1", state: "failed", error: "The destination is occupied.", completedAt: null }] }] },
  { ...base, id: "many", sessionId: "s-many", name: "Open a card's asks from its review and question flags", state: "ended", disposition: "Completed",
    deliveryOutcome: "Pull request #2014 merged", checkouts: [],
    recovery: [
      { ...view, path: `${WORKTREES}/5e17c0b9/mission-control`, state: "pending" },
      { ...view, path: `${WORKTREES}/6a02d4f7/mission-control`, state: "no-changes", returnState: "returned" },
      { ...view, path: `${WORKTREES}/81fd3e22/mission-control`, state: "expired", expiresAt: Date.now() - 60000, returnState: "held", returnReason: HOLD },
    ] },
];
const targets: TerminalTargetView[] = [
  { id: "ghostty", label: "Ghostty", glyph: "▸", blurb: "Opens a new Ghostty window", detail: null, unavailable: null },
  { id: "wezterm", label: "WezTerm", glyph: "▸", blurb: "Opens a new WezTerm window", detail: null, unavailable: "WezTerm is not installed" },
] as TerminalTargetView[];

async function openHistory(page: Page, daemon: { baseURL: string }) {
  await page.route("**/api/managed-episodes", route => route.fulfill({ json: episodes }));
  await page.route("**/api/terminal-targets", route => route.fulfill({ json: { targets } }));
  await page.goto(daemon.baseURL);
  const history = page.getByRole("region", { name: "Managed session history" });
  await expect(history.getByRole("article")).toHaveCount(episodes.length);
  return history;
}

test("history cards read state first, then title, disposition and each checkout's pieces", async ({ dashboard: page, daemon }) => {
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  const history = await openHistory(page, daemon);
  await expect(history.getByRole("heading", { name: "Session history" })).toBeVisible();
  await expect(history.locator(".board-col-n")).toHaveText(String(episodes.length));
  const card = (name: string) => history.getByRole("article").filter({ hasText: name });

  // The spine and the state flag carry the state's tone: amber, blue while the daemon waits, grey once closed.
  const tone = async (name: string) => card(name).evaluate(el => getComputedStyle(el).getPropertyValue("--tone-color").trim());
  const token = async (name: string) => page.evaluate(n => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
  await expectEpisodeStatus(card(base.name), "Unexpected exit", "Recoverable");
  expect(await tone(base.name)).toBe(await token("--attention"));
  // The flag wears the same tone as the spine.
  expect(await card(base.name).locator(".mh-state").evaluate(el => getComputedStyle(el).color))
    .toBe(await card(base.name).evaluate(el => getComputedStyle(el, "::before").backgroundColor));
  await expect(card("Route a shared spoken name").locator(".mh-state")).toHaveText("Waiting for resume launch confirmation");
  expect(await tone("Route a shared spoken name")).toBe(await token("--working"));
  await expectEpisodeStatus(card("Acknowledge manual storage"), "Completed", "Waiting for shutdown");
  expect(await tone("Acknowledge manual storage")).toBe(await token("--working"));
  await expectEpisodeStatus(card("Hide settled episodes"), "Ended without shipping", "Closed");
  expect(await tone("Hide settled episodes")).toBe(await token("--neutral"));

  // Delivery and the hold reason sit beside the kicker.
  await expect(card("Acknowledge manual storage")).toContainText("Pull request #2015 merged");
  await expect(card("Acknowledge manual storage")).toContainText("Runtime stop failed: process 48213 did not exit");

  // A checkout before any end request is held and names when its diff starts; it has no recovery group.
  await expectCheckoutStatus(card(base.name), { path: base.checkouts[0]!, flag: "Held for guarded recovery", diff: "Recovery diff starts once the session is ended" });
  await expect(card(base.name).getByRole("group", { name: /^Recovery for / })).toHaveCount(0);

  // The path tail shows the last two segments; the full path is in the tooltip and the group's name.
  const saved = card("Hide settled episodes").getByRole("group", { name: `Recovery for ${savedPath}` });
  await expect(saved.locator(".mh-path [aria-hidden]")).toHaveText("…/9b20f1c4/mission-control");
  await saved.locator(".mh-path").hover();
  // The bubble itself is aria-hidden; the path also reaches assistive technology as the group's name.
  await expect(page.locator(".tooltip")).toHaveText(savedPath);
  await page.mouse.move(0, 0);
  await expectCheckoutStatus(saved, { path: savedPath, flag: "Held for guarded recovery", diff: "Recovery diff saved · Expires" });
  await expect(saved.locator(".mh-diff b")).toHaveText(/^Expires /);
  // The whole return hold, next steps included, is visible on the card without a click.
  await expect(saved.getByText(`Return held: ${HOLD} ${NEXT_STEPS}`)).toBeVisible();
  await expect(saved).toContainText("Restore to /Users/op/workspace/mission-control-recovery-f3a9c2d1 failed: The destination is occupied.");
  await expect(saved.getByRole("button", { name: "Restore", exact: true })).toBeVisible();
  await expect(saved.getByRole("button", { name: "Retry return" })).toBeVisible();

  const many = card("Open a card's asks");
  await expectCheckoutStatus(many.getByRole("group", { name: `Recovery for ${WORKTREES}/5e17c0b9/mission-control` }), { flag: "Held for guarded recovery", diff: "Recovery diff pending" });
  await expectCheckoutStatus(many.getByRole("group", { name: `Recovery for ${WORKTREES}/6a02d4f7/mission-control` }), { flag: "Returned", diff: "No local changes to save" });
  await expectCheckoutStatus(many.getByRole("group", { name: `Recovery for ${WORKTREES}/81fd3e22/mission-control` }), { flag: "Held for guarded recovery", diff: "Recovery diff expired" });
});

test("Resume and Complete open in place, unavailable terminals say why, and an action error stays in its card", async ({ dashboard: page, daemon }) => {
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  const history = await openHistory(page, daemon);
  const card = history.getByRole("article").filter({ hasText: base.name });
  const resume = card.getByRole("button", { name: "Resume", exact: true });
  const complete = card.getByRole("button", { name: "Complete", exact: true });

  await resume.click();
  const picker = card.getByRole("group", { name: "Resume in terminal" });
  await expect(picker).toBeVisible();
  await expect(resume).toHaveCount(0);
  await expect(complete).toHaveCount(0);
  await expect(picker.getByRole("button", { name: /Ghostty/ })).toBeEnabled();
  await expect(picker.getByRole("button", { name: /WezTerm/ })).toBeDisabled();
  await expect(picker.getByText("WezTerm is not installed")).toBeVisible();
  await expect(picker.getByText("Opens a new Ghostty window")).toBeVisible();
  await picker.getByRole("button", { name: "Cancel" }).click();
  await expect(picker).toHaveCount(0);
  await expect(resume).toBeVisible();

  await complete.click();
  await expect(card).toContainText("Complete this episode");
  await expect(card).toContainText("No observed pull request.");
  await expect(card).toContainText("0 dependent tasks still waiting.");
  await expect(resume).toHaveCount(0);
  await expect(complete).toHaveCount(0);
  await expect(card.getByRole("button", { name: "End without shipping" })).toBeVisible();
  await card.getByRole("button", { name: "Cancel" }).click();
  await expect(card.getByRole("button", { name: "End without shipping" })).toHaveCount(0);
  await expect(complete).toBeVisible();

  // Keyboard alone opens each panel, lands inside it, and Cancel hands focus back to the card's buttons.
  await resume.focus();
  await page.keyboard.press("Enter");
  await expect(picker.getByRole("button", { name: /Ghostty/ })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(picker.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(picker).toHaveCount(0);
  await expect(resume).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(complete).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(card.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(resume).toBeFocused();

  // A refused Resume prints its error inside this card, not at the column's top.
  await page.route("**/api/managed-episodes/recoverable/resume", route =>
    route.fulfill({ status: 409, json: { ok: false, error: "The terminal refused the launch." } }));
  await resume.click();
  await picker.getByRole("button", { name: /Ghostty/ }).click();
  await expect(card.getByRole("alert")).toHaveText("The terminal refused the launch.");
  // The refused choice took focus with it; it comes back to the card's first available action.
  await expect(resume).toBeFocused();
  await expect(history.getByRole("alert")).toHaveCount(1);
  await expect(history.getByRole("article").filter({ hasText: "Hide settled episodes" }).getByRole("alert")).toHaveCount(0);
});

for (const skin of ["default", "daylight"] as const) {
  test(`history cards fit the Board's column widths in the ${skin} skin`, async ({ dashboard: page, daemon }) => {
    await api(daemon, "/api/ui/config", { layout: "board", skin }, "PUT");
    // Tall enough that the column shows every card without scrolling.
    await page.setViewportSize({ width: 1600, height: 2400 });
    const history = await openHistory(page, daemon);
    if (skin === "daylight") await expect(page.locator("html")).toHaveAttribute("data-skin", "daylight");
    // The read error banner sits above the cards; the cards already read stay on screen.
    await page.route("**/api/managed-episodes", route => route.fulfill({ status: 503 }));
    await expect(history.locator(".mh-banner")).toContainText("Could not load session history", { timeout: 15000 });
    await expect(history.getByRole("article")).toHaveCount(episodes.length);
    const evidence = process.env.MC_E2E_EVIDENCE ? artifactsDir("session-history-cards") : null;
    if (evidence) mkdirSync(evidence, { recursive: true });
    for (const width of [340, 250]) {
      await page.addStyleTag({ content: `.mh-col { flex: none !important; width: ${width}px !important; min-width: ${width}px !important; }` });
      await expect.poll(() => history.evaluate(el => Math.round(el.getBoundingClientRect().width))).toBe(width);
      // Nothing in a card runs past its edge at this width.
      const overflow = await history.getByRole("article").evaluateAll(cards => cards.map(c => c.scrollWidth - c.clientWidth));
      expect(overflow.every(px => px <= 0), `card overflow at ${width}px: ${overflow.join(", ")}`).toBe(true);
      await history.screenshot({ path: test.info().outputPath(`history-${skin}-${width}.png`) });
      if (evidence) await history.screenshot({ path: join(evidence, `history-${skin}-${width}.png`) });
    }
  });
}

test("a repository resident being recovered keeps its held checkout in view with nothing to resume or complete", async ({ dashboard: page, daemon }) => {
  // No production provider admits a checkout-owning episode yet, so this state is served from a fixture.
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.route("**/api/managed-episodes", route => route.fulfill({ json: [
    { ...base, id: "resident", sessionId: "s-resident", name: "Agent Shepherd", resident: true }, base,
  ] satisfies ManagedEpisodeView[] }));
  await page.goto(daemon.baseURL);
  const cards = page.getByRole("region", { name: "Managed session history" }).getByRole("article");
  const resident = cards.filter({ hasText: "Agent Shepherd" });
  await expectEpisodeStatus(resident, "Unexpected exit", "Recovering automatically");
  await expect(resident.getByText("Held for guarded recovery")).toBeVisible();
  await expect(resident.getByRole("button")).toHaveCount(0);
  // An ordinary task session still asks.
  const ordinary = cards.filter({ hasText: base.name });
  await expectEpisodeStatus(ordinary, "Unexpected exit", "Recoverable");
  for (const action of ["Resume", "Complete"]) await expect(ordinary.getByRole("button", { name: action, exact: true })).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(artifactsDir("session-history-cards"), { recursive: true });
    await page.screenshot({ path: join(artifactsDir("session-history-cards"), "resident-recovering.png"), animations: "disabled" });
  }
});
