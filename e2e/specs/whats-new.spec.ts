import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import type { Locator, Page, Route } from "@playwright/test";
import { UI_CONFIG_DEFAULTS } from "../../src/shared/protocol.ts";
import { SETTINGS_RESTORE_CONFIRMATION, SettingsBackupsListResponseSchema } from "../../src/shared/settings-backups.ts";
import { test, expect } from "../fixtures/test.ts";
import { bundleRegistryDaemon } from "../fixtures/feature-flags-build.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { dispatch } from "../fixtures/session-control.ts";

const bundle = resolve("dist/server", `e2e-whats-new-${process.pid}-${Date.now()}.mjs`);
test.beforeAll(() => bundleRegistryDaemon(bundle, "whats-new-registry"));
test.afterAll(() => rmSync(bundle, { force: true }));
test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle } });

// The fixture registry's two flagged cards follow Achievements and Guided tours in Setup. Both are
// on by default, so every test starts from both switched off, and their switches are listed under
// Advanced in Settings > Feature flags.
test.beforeEach(async ({ daemon }) => {
  for (const id of ["achievements", "setup-tours"]) {
    const response = await fetch(daemon.baseURL + "/api/feature-flags", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "flag", id, enabled: false }),
    });
    expect(response.ok).toBe(true);
  }
});

/** Settings > Feature flags lists flags that are on by default under Advanced, collapsed until opened. */
async function expandAdvanced(page: Page): Promise<void> {
  const advanced = page.getByRole("button", { name: /Advanced/ });
  if (await advanced.getAttribute("aria-expanded") !== "true") await advanced.click();
}

async function capture(page: Page, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(artifactsDir("whats-new"), { recursive: true });
  await page.screenshot({ path: artifactsDir("whats-new") + name + ".png", animations: "disabled" });
}

const toursAck = "**/api/whats-new/tours/ack";
const boardAck = "**/api/whats-new/board/ack";
const bulkAck = "**/api/whats-new/ack";

type CardWindow = Window & { cardStream: EventSource; cardSnapshot: string };

async function openUpgradeWithStream(daemon: DaemonHandle, page: Page, seen: string[] = []) {
  await daemon.shutdown();
  withDaemonDb(daemon, db => {
    if (seen.length) {
      db.prepare(`UPDATE app_config SET value = json_set(value, '$.whatsNewSeen', json(?)) WHERE key = 'ui'`)
        .run(JSON.stringify(seen));
    } else {
      db.exec(`UPDATE app_config SET value = json_remove(value, '$.whatsNewSeen') WHERE key = 'ui'`);
    }
  });
  await daemon.restart();
  await page.addInitScript(() => {
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (String(url) !== "/events") return;
        const state = window as CardWindow;
        state.cardStream = this;
        this.addEventListener("message", event => {
          if (JSON.parse(event.data).type === "snapshot") state.cardSnapshot = event.data;
        });
      }
    };
  });
  await page.goto(daemon.baseURL + "/#/fleet");
  if (!seen.includes("board")) {
    const board = page.getByRole("article", { name: "Follow work on the Board" });
    await expect(board).toBeVisible();
    return board;
  }
  return page.getByRole("dialog", { name: "What's new" });
}

async function holdShortcut(page: Page, shortcut: Locator, ack: string): Promise<Route> {
  const held = Promise.withResolvers<Route>();
  await page.route(ack, route => held.resolve(route), { times: 1 });
  await shortcut.click();
  return held.promise;
}

test("fresh installs skip the backlog, including flags enabled later, but leave future cards unseen", async ({ daemon, page }) => {
  const row = withDaemonDb(daemon, db => db.prepare("SELECT value FROM app_config WHERE key = 'ui'").get());
  expect(JSON.parse(String(row?.value)).whatsNewSeen).toEqual(["board", "tours"]);
  const response = await page.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "master", enabled: true },
  });
  expect(response.ok()).toBeTruthy();
  for (const id of ["achievements", "setup-tours"]) {
    expect((await page.request.put(daemon.baseURL + "/api/feature-flags", { data: { kind: "flag", id, enabled: true } })).ok()).toBe(true);
  }
  await page.goto(daemon.baseURL);
  await expect(page.getByText("No agent sessions detected")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "What's new" })).toHaveCount(0);
});

test("an upgrade shows a centered Tactile Deck modal, reveals the next card on dismiss, and follows flags live", async ({ daemon, page, context }) => {
  // Keep the fixture's preferences but model an installation predating both announcements.
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.exec(`UPDATE app_config
    SET value = json_remove(value, '$.whatsNewSeen', '$.namePromptSeen') WHERE key = 'ui'`));
  await daemon.restart();
  const ack = (id: string) => page.request.post(daemon.baseURL + "/api/whats-new/" + id + "/ack");
  const config = async () => (await (await page.request.get(daemon.baseURL + "/api/ui/config")).json()).config;
  await page.goto(daemon.baseURL);
  const stack = page.getByRole("dialog", { name: "What's new" });
  const board = stack.getByRole("article", { name: "Follow work on the Board" });
  const tours = stack.getByRole("article", { name: "Explore guided tours" });
  const prompt = page.getByRole("dialog", { name: "What should sessions call you?" });
  // The companion name feature ships independently. When present, exercise its actual
  // dialog and PUT route, never a synthetic acknowledgement written into the database.
  const hasNamePrompt = Object.hasOwn(UI_CONFIG_DEFAULTS, "namePromptSeen");
  if (hasNamePrompt) {
    await expectContentClearsBorder(prompt);
    await expect(stack).toHaveCount(0);
    await capture(page, "name-prompt");
    await prompt.getByRole("button", { name: "Keep Commander" }).click();
    await expect(prompt).toHaveCount(0);
    await expect.poll(async () => (await config()).namePromptSeen).toBe(true);
  }
  await expect(stack).toBeVisible();
  await expect(board).toBeVisible();
  await expect(stack.getByRole("article")).toHaveCount(1);
  await expectContentClearsBorder(stack);
  // Centered horizontally over the viewport, never a full-width header bar.
  const viewport = page.viewportSize()!;
  const box = (await stack.boundingBox())!;
  expect(box.width).toBeLessThanOrEqual(562);
  expect(Math.abs((box.x + box.width / 2) - viewport.width / 2)).toBeLessThan(8);
  await expect(stack.locator(".whats-new-deck-layer")).toHaveCount(0);
  await expect(stack.getByRole("button", { name: /^Dismiss all/ })).toHaveCount(0);
  await capture(page, "automatic");
  for (const id of ["future", "unknown"]) expect((await ack(id)).status()).toBe(404);

  const peer = await context.newPage();
  await peer.goto(daemon.baseURL + "/#/settings/feature-flags");
  await expandAdvanced(peer);
  const achievements = peer.getByRole("button", { name: /^Achievements:/ });
  const shortcut = board.getByRole("button", { name: "Open Achievements" });
  await achievements.click();
  await expect(shortcut).toBeVisible();
  await achievements.click();
  await expect(shortcut).toHaveCount(0);
  const dismiss = board.getByRole("button", { name: "Dismiss", exact: true });
  await expect(dismiss).toBeEnabled();
  await expect(dismiss).toHaveAccessibleDescription("Dismiss this card in all windows");

  // Enabling the second card adds a peeking deck layer, progress indicator, and Dismiss all (2).
  const gallery = peer.getByRole("button", { name: /^Guided tours in Setup:/ });
  await gallery.click();
  await expect(stack.locator(".whats-new-deck-layer.depth-1")).toBeVisible();
  await expect(stack.getByRole("progressbar", { name: "What's new progress" })).toHaveAttribute("aria-valuenow", "1");
  await expect(stack.getByRole("progressbar", { name: "What's new progress" })).toHaveAttribute("aria-valuemax", "2");
  await expect(stack.getByRole("button", { name: "Dismiss all (2)" })).toBeVisible();
  await expect(board).toBeVisible();
  await expect(tours).toHaveCount(0);
  // Disabling the second card hides the peeking layer and Dismiss all without touching Board.
  await gallery.click();
  await expect(stack.locator(".whats-new-deck-layer")).toHaveCount(0);
  await expect(stack.getByRole("button", { name: /^Dismiss all/ })).toHaveCount(0);
  await gallery.click();
  await expect(stack.getByRole("button", { name: "Dismiss all (2)" })).toBeVisible();
  await expect(board.getByText("v1.9.0", { exact: true })).toBeVisible();
  // Board defaults to three work cards with status dots, artwork above heading.
  await expect(board.locator("svg g:has(circle.card-art-accent) rect.card-art-tile:visible")).toHaveCount(3);
  const boardArt = board.locator("svg");
  await expect(boardArt).toBeVisible();
  await expect(boardArt).toHaveAttribute("aria-hidden", "true");
  const artBox = (await boardArt.boundingBox())!;
  const headingBox = (await board.getByRole("heading", { level: 3 }).boundingBox())!;
  expect(artBox.y + artBox.height).toBeLessThan(headingBox.y);
  await expect(peer.getByRole("dialog", { name: "What's new" })).toHaveCount(0);
  await capture(page, "stack");

  await test.step("narrow viewports keep modal inset clear and controls reachable", async () => {
    const desktop = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await expectContentClearsBorder(stack);
    expect(await stack.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(dismiss).toBeInViewport({ ratio: 1 });
    await expect(stack.getByRole("button", { name: "Dismiss all (2)" })).toBeInViewport({ ratio: 1 });
    await capture(page, "stack-narrow");
    await page.setViewportSize(desktop);
  });

  await peer.goto(daemon.baseURL);
  const peerStack = peer.getByRole("dialog", { name: "What's new" });
  await expect(peerStack.getByRole("button", { name: "Dismiss all (2)" })).toBeVisible();

  // Failed dismissal stays on top card with alert; retry pops top card and reveals Tours in both windows.
  await page.route("**/api/whats-new/board/ack", route => route.fulfill({ status: 500 }), { times: 1 });
  await dismiss.click();
  await expect(board.getByRole("alert")).toContainText("Try again");
  await dismiss.click();
  await expect(board).toHaveCount(0);
  await expect(tours).toBeVisible();
  await expect(tours).toContainText("Choose a walkthrough");
  await expect(tours.getByText("v2.0.0", { exact: true })).toBeVisible();
  await expect(tours.locator("svg g:has(rect.card-art-accent) path.card-art-check:visible")).toHaveCount(3);
  await expect(stack.getByRole("progressbar", { name: "What's new progress" })).toHaveAttribute("aria-valuenow", "2");
  await expect(stack.getByRole("button", { name: /^Dismiss all/ })).toHaveCount(0);
  await expect(tours.getByRole("button", { name: "Dismiss", exact: true })).toBeFocused();
  await expect(peerStack.getByRole("article", { name: "Explore guided tours" })).toBeVisible();
  expect((await ack("board")).ok()).toBeTruthy();

  await test.step("restart with one dismissed card and one eligible unread card", async () => {
    await daemon.shutdown();
    await daemon.restart();
    await page.reload();
    await peer.reload();
    await expect(tours).toBeVisible();
    await expect(board).toHaveCount(0);
    await expect(peerStack.getByRole("article", { name: "Explore guided tours" })).toBeVisible();
    const saved = await config();
    expect(saved.whatsNewSeen).toEqual(["board"]);
    if (hasNamePrompt) {
      expect(saved.namePromptSeen).toBe(true);
      await expect(prompt).toHaveCount(0);
    }
  });

  await test.step("pending acknowledgment disables both controls until refusal, then retry opens Setup", async () => {
    const fleet = page.url();
    const setup = tours.getByRole("button", { name: "Open Setup" });
    const dismissTours = tours.getByRole("button", { name: "Dismiss", exact: true });
    const held = await holdShortcut(page, setup, toursAck);
    try {
      await expect(setup).toBeDisabled();
      await expect(dismissTours).toBeDisabled();
      await capture(page, "pending");
    } finally {
      await held.fulfill({ status: 503 });
    }
    await expect(tours.getByRole("alert")).toContainText("Try again");
    await expect(page).toHaveURL(fleet);
    await expect(setup).toBeEnabled();
    await expect(dismissTours).toBeEnabled();
    await capture(page, "retry");
    await setup.click();
    await expect(page).toHaveURL(/#\/settings\/setup/);
    await expect(peerStack).toHaveCount(0);
  });
  await daemon.shutdown();
  await daemon.restart();
  await page.goto(daemon.baseURL);
  await expect(page.getByText("No agent sessions detected")).toBeVisible();
  await expect(stack).toHaveCount(0);
  expect((await config()).whatsNewSeen).toEqual(["board", "tours"]);
});

test("dismissing before hydration preserves legacy preference adoption", async ({ daemon, page }) => {
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.exec(`UPDATE app_config SET value = '{"whatsNewSeen":["tours"]}' WHERE key = 'ui'`));
  await daemon.restart();
  await page.addInitScript(() => localStorage.setItem("mission-control.rich-text", "0"));
  const release = Promise.withResolvers<void>();
  const config = async () => (await page.request.get(daemon.baseURL + "/api/ui/config")).json();
  await page.route("**/api/ui/config", async route => {
    if (route.request().method() === "GET") await release.promise;
    await route.continue();
  });
  try {
    await page.goto(daemon.baseURL);
    const board = page.getByRole("article", { name: "Follow work on the Board" });
    await board.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(board).toHaveCount(0);
    expect(await config()).toMatchObject({ configured: false, config: { whatsNewSeen: ["tours", "board"] } });
  } finally {
    release.resolve();
  }
  await expect.poll(config).toMatchObject({
    configured: true, config: { richText: false, whatsNewSeen: ["tours", "board"] },
  });
});

test("modal keyboard focus trap, Escape top-card dismissal, and Cmd/Ctrl+Enter work with a session behind the deck", async ({ daemon, page }) => {
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.exec(`UPDATE app_config
    SET value = json_set(json_remove(value, '$.whatsNewSeen'), '$.layout', 'console') WHERE key = 'ui'`));
  await daemon.restart();
  await dispatch(daemon, "Keyboard navigation");
  await expect(await page.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: "achievements", enabled: true },
  })).toBeOK();
  await expect(await page.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: "setup-tours", enabled: true },
  })).toBeOK();
  await page.goto(daemon.baseURL);

  const stack = page.getByRole("dialog", { name: "What's new" });
  const board = stack.getByRole("article", { name: "Follow work on the Board" });
  const dismissAll = stack.getByRole("button", { name: "Dismiss all (2)" });
  const openAchievements = board.getByRole("button", { name: "Open Achievements" });
  const dismiss = board.getByRole("button", { name: "Dismiss", exact: true });

  await expect(board).toBeVisible();
  // Initial focus lands safely on Dismiss, never on Dismiss all.
  await expect(dismiss).toBeFocused();
  // Tab wraps inside the modal without escaping to the background Fleet or sessions.
  await page.keyboard.press("Tab");
  await expect(dismissAll).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(openAchievements).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dismiss).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(openAchievements).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dismissAll).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dismiss).toBeFocused();

  // Escape dismisses the top card and reveals the next card with focus anchored on its Dismiss button.
  await page.keyboard.press("Escape");
  const tours = stack.getByRole("article", { name: "Explore guided tours" });
  await expect(tours).toBeVisible();
  const dismissTours = tours.getByRole("button", { name: "Dismiss", exact: true });
  await expect(dismissTours).toBeFocused();

  // Ctrl+Enter / Meta+Enter invokes the dialog's default Dismiss button on the final card.
  await page.keyboard.press("Control+Enter");
  await expect(stack).toHaveCount(0);
  // Once dismissed, background Fleet is interactive again.
  const session = page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: "Keyboard navigation" });
  await session.click();
  await expect(page.locator(".cdetail .detail-body")).toBeVisible();
});

test("What's new stays behind Tour Picker and active Guided Tour, revealing when the tour is dismissed", async ({ daemon, page }) => {
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.exec(`UPDATE app_config
    SET value = json_set(json_remove(value, '$.whatsNewSeen'), '$.showToursOnStartup', json('true')) WHERE key = 'ui'`));
  await daemon.restart();
  await expect(await page.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: "setup-tours", enabled: true },
  })).toBeOK();

  await page.goto(daemon.baseURL + "/#/fleet");
  const tourPicker = page.getByRole("dialog", { name: "Explore Mission Control" });
  const whatsNewDialog = page.getByRole("dialog", { name: "What's new" });
  await expect(tourPicker).toBeVisible();
  await expect(whatsNewDialog).toHaveCount(0);
  await capture(page, "tour-picker-in-front");

  // Dismissing the Tour Picker reveals the centered What's New stack immediately.
  await tourPicker.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(tourPicker).toHaveCount(0);
  await expect(whatsNewDialog).toBeVisible();
  await expect(whatsNewDialog.getByRole("article", { name: "Follow work on the Board" })).toBeVisible();
  await expect(whatsNewDialog.getByRole("button", { name: "Dismiss", exact: true })).toBeFocused();
  await capture(page, "revealed-after-tour-picker");

  // Reload to exercise starting a Fleet Guided Tour ("See the work") from the Tour Picker:
  // What's New must remain hidden behind the active tour and reveal only after the tour exits.
  await page.reload();
  await expect(tourPicker).toBeVisible();
  await expect(whatsNewDialog).toHaveCount(0);
  await tourPicker.getByRole("radio", { name: "See the work" }).check();
  await tourPicker.getByRole("button", { name: "Start this tour" }).click();
  await expect(tourPicker).toHaveCount(0);
  const tourPopover = page.locator(".driver-popover.mc-tour");
  await expect(tourPopover).toBeVisible();
  await expect(whatsNewDialog).toHaveCount(0);
  await capture(page, "guided-tour-in-front");

  await tourPopover.getByRole("button", { name: "Exit tour" }).click();
  await expect(tourPopover).toHaveCount(0);
  await expect(whatsNewDialog).toBeVisible();
  await expect(whatsNewDialog.getByRole("article", { name: "Follow work on the Board" })).toBeVisible();
  await expect(whatsNewDialog.getByRole("button", { name: "Dismiss", exact: true })).toBeFocused();
  await capture(page, "revealed-after-guided-tour");
});

test("a stalled card acknowledgment times out and can be retried", async ({ daemon, page }) => {
  await openUpgradeWithStream(daemon, page, ["board"]);
  await expect(await page.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: "setup-tours", enabled: true },
  })).toBeOK();
  const tours = page.getByRole("article", { name: "Explore guided tours" });
  const dismiss = tours.getByRole("button", { name: "Dismiss", exact: true });
  const open = tours.getByRole("button", { name: "Open Setup" });
  await expect(tours).toBeVisible();
  const held = await holdShortcut(page, open, toursAck);
  try {
    await expect(open).toBeDisabled();
    await expect(dismiss).toBeDisabled();
    await expect(tours.getByRole("alert")).toContainText("Try again", { timeout: 8_000 });
    await expect(open).toBeEnabled();
    await expect(dismiss).toBeEnabled();
  } finally {
    await held.abort();
  }
  await dismiss.click();
  await expect(tours).toHaveCount(0);
});

test("a late Open Setup acknowledgment preserves Library and keeps Tours dismissed on Fleet", async ({ daemon, page }) => {
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.exec(`UPDATE app_config
    SET value = json_set(value, '$.whatsNewSeen', json('["board"]')) WHERE key = 'ui'`));
  await daemon.restart();
  await expect(await page.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: "setup-tours", enabled: true },
  })).toBeOK();
  await page.goto(daemon.baseURL);
  const tours = page.getByRole("article", { name: "Explore guided tours" });
  const library = page.getByRole("heading", { name: "Library" });
  const held = await holdShortcut(page, tours.getByRole("button", { name: "Open Setup" }), toursAck);
  await page.evaluate(() => { window.location.hash = "#/library"; });
  await expect(library).toBeVisible();
  const [response] = await Promise.all([page.waitForResponse(toursAck), held.continue()]);
  expect(await response.json()).toMatchObject({ ok: true, availableCategory: "setup" });
  const saved = await page.request.get(daemon.baseURL + "/api/ui/config");
  expect((await saved.json()).config.whatsNewSeen).toEqual(["board", "tours"]);
  await expect(page).toHaveURL(/#\/library$/);
  await expect(library).toBeVisible();
  await capture(page, "library-after-ack");
  await page.getByRole("navigation", { name: "Pages" }).getByRole("button", { name: /Fleet/ }).click();
  await expect(page.getByText("No agent sessions detected")).toBeVisible();
  await expect(tours).toHaveCount(0);
  await capture(page, "fleet-after-ack");
});

test("a Tours disable frame vetoes an already accepted Open Setup shortcut without undoing dismissal", async ({ daemon, page, context }) => {
  await openUpgradeWithStream(daemon, page, ["board"]);
  const settings = await context.newPage();
  await settings.goto(daemon.baseURL + "/#/settings/feature-flags");
  await expandAdvanced(settings);
  const gallery = settings.getByRole("button", { name: /^Guided tours in Setup:/ });
  await gallery.click();
  const tours = page.getByRole("article", { name: "Explore guided tours" });
  const shortcut = tours.getByRole("button", { name: "Open Setup" });
  const held = await holdShortcut(page, shortcut, toursAck);
  await expect(shortcut).toBeDisabled();
  await capture(page, "tours-shortcut-pending");
  const accepted = await held.fetch();
  expect(await accepted.json()).toMatchObject({ ok: true, availableCategory: "setup" });
  await expect(tours).toHaveCount(0);

  // The seen event already removed Tours. Observe the later disable frame on Fleet itself.
  const flags = await page.evaluateHandle(() => {
    const state = { disabled: false };
    (window as CardWindow).cardStream.addEventListener("message", event => {
      const frame = JSON.parse(event.data);
      if (frame.type === "feature_flags") state.disabled = frame.config.overrides["setup-tours"] === false;
    });
    return state;
  });
  await gallery.click();
  await expect.poll(() => flags.evaluate(state => state.disabled)).toBe(true);
  const [response] = await Promise.all([page.waitForResponse(toursAck), held.fulfill({ response: accepted })]);
  expect(await response.json()).toMatchObject({ ok: true, availableCategory: "setup" });
  const saved = await page.request.get(daemon.baseURL + "/api/ui/config");
  expect((await saved.json()).config.whatsNewSeen).toEqual(["board", "tours"]);
  await expect(page).toHaveURL(/#\/fleet$/);
  await capture(page, "fleet-after-tours-disable");
  await gallery.click();
  await expect.poll(() => flags.evaluate(state => state.disabled)).toBe(false);
  await page.reload();
  await expect(page.getByText("No agent sessions detected")).toBeVisible();
  await expect(tours).toHaveCount(0);
});

test("disabling Achievements during acknowledgment dismisses Board without leaving Fleet", async ({ daemon, page, context }) => {
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.exec(`UPDATE app_config
    SET value = json_remove(value, '$.whatsNewSeen') WHERE key = 'ui'`));
  await daemon.restart();
  await page.goto(daemon.baseURL + "/#/fleet");
  const board = page.getByRole("article", { name: "Follow work on the Board" });
  const shortcut = board.getByRole("button", { name: "Open Achievements" });
  const settings = await context.newPage();
  await settings.goto(daemon.baseURL + "/#/settings/feature-flags");
  await expandAdvanced(settings);
  const achievements = settings.getByRole("button", { name: /^Achievements:/ });
  await achievements.click();
  const held = await holdShortcut(page, shortcut, boardAck);
  await expect(shortcut).toBeDisabled();
  await achievements.click();
  await expect(shortcut).toHaveCount(0);
  await expect(board.getByRole("button", { name: "Dismiss", exact: true })).toBeDisabled();
  await capture(page, "shortcut-withdrawn");

  const [response] = await Promise.all([page.waitForResponse(boardAck), held.continue()]);
  expect(await response.json()).toMatchObject({ ok: true, availableCategory: null });
  const saved = await page.request.get(daemon.baseURL + "/api/ui/config");
  expect((await saved.json()).config.whatsNewSeen).toEqual(["board"]);
  await expect(page).toHaveURL(/#\/fleet$/);
  await expect(page.getByText("No agent sessions detected")).toBeVisible();
  await expect(board).toHaveCount(0);
  await capture(page, "fleet-after-withdrawal");
});

async function disconnectCardStream(page: Page) {
  await page.evaluate(() => {
    const stream = (window as CardWindow).cardStream;
    stream.close();
    stream.dispatchEvent(new Event("error"));
  });
  const reconnecting = page.getByText("reconnecting", { exact: true });
  await expect(reconnecting).toBeVisible();
  return reconnecting;
}

async function toggleFlag(toggle: Locator, enabled: boolean) {
  const [response] = await Promise.all([
    toggle.page().waitForResponse(res => res.request().method() === "PUT" && res.url().endsWith("/api/feature-flags")),
    toggle.click(),
  ]);
  expect(response.ok()).toBe(true);
  await expect(toggle).toHaveAttribute("aria-pressed", String(enabled));
}

for (const { id, title, flag, action, category, ack, seen } of [
  { id: "tours", title: "Explore guided tours", flag: /^Guided tours in Setup:/, action: "Open Setup", category: "setup", ack: toursAck, seen: ["board"] },
  { id: "board", title: "Follow work on the Board", flag: /^Achievements:/, action: "Open Achievements", category: "achievements", ack: boardAck, seen: [] },
]) {
  test(`losing the stream after ${action} is accepted keeps Fleet open when a peer disables the flag`, async ({ daemon, page, context }) => {
    await openUpgradeWithStream(daemon, page, seen);
    const settings = await context.newPage();
    await settings.goto(daemon.baseURL + "/#/settings/feature-flags");
    await expandAdvanced(settings);
    const toggle = settings.getByRole("button", { name: flag });
    await toggleFlag(toggle, true);
    const card = page.getByRole("article", { name: title });
    const held = await holdShortcut(page, card.getByRole("button", { name: action }), ack);
    const accepted = await held.fetch();
    expect(await accepted.json()).toMatchObject({ ok: true, availableCategory: category });
    await expect(card).toHaveCount(0);

    const reconnecting = await disconnectCardStream(page);
    await toggleFlag(toggle, false);
    const [reply] = await Promise.all([page.waitForResponse(ack), held.fulfill({ response: accepted })]);
    expect(await reply.json()).toMatchObject({ ok: true, availableCategory: category });
    const saved = await page.request.get(daemon.baseURL + "/api/ui/config");
    expect((await saved.json()).config.whatsNewSeen).toEqual([...seen, id]);
    await expect(page).toHaveURL(/#\/fleet$/);
    await expect(reconnecting).toBeVisible();
    await capture(page, `lost-stream-${id}`);

    await toggleFlag(toggle, true);
    await page.reload();
    await expect(page.getByText("No agent sessions detected")).toBeVisible();
    await expect(card).toHaveCount(0);
  });
}

test("HTTP dismissal removes Board while the event stream stays disconnected", async ({ daemon, page }) => {
  const board = await openUpgradeWithStream(daemon, page);
  const reconnecting = await disconnectCardStream(page);
  await capture(page, "disconnected-before");
  const [response] = await Promise.all([
    page.waitForResponse(boardAck),
    board.getByRole("button", { name: "Dismiss", exact: true }).click(),
  ]);
  expect(await response.json()).toMatchObject({ ok: true });
  await expect(board).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "What's new" })).toHaveCount(0);
  await expect(reconnecting).toBeVisible();
  expect(await page.evaluate(() => (window as CardWindow).cardStream.readyState === EventSource.CLOSED)).toBe(true);
  await capture(page, "disconnected-after");
});

test("a disconnected Fleet can dismiss Tours after a peer disables its flag and it stays dismissed on re-enable", async ({ daemon, page, context }) => {
  await openUpgradeWithStream(daemon, page, ["board"]);
  const tours = page.getByRole("article", { name: "Explore guided tours" });
  const settings = await context.newPage();
  await settings.goto(daemon.baseURL + "/#/settings/feature-flags");
  await expandAdvanced(settings);
  const gallery = settings.getByRole("button", { name: /^Guided tours in Setup:/ });
  await toggleFlag(gallery, true);
  await expect(tours.getByRole("button", { name: "Open Setup" })).toBeVisible();
  const reconnecting = await disconnectCardStream(page);
  await toggleFlag(gallery, false);
  await expect(tours).toBeVisible();
  await capture(page, "stale-tours");
  const [response] = await Promise.all([
    page.waitForResponse(toursAck),
    tours.getByRole("button", { name: "Dismiss", exact: true }).click(),
  ]);
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true, availableCategory: null });
  await expect(tours).toHaveCount(0);
  await expect(reconnecting).toBeVisible();
  const saved = await page.request.get(daemon.baseURL + "/api/ui/config");
  expect((await saved.json()).config.whatsNewSeen).toEqual(["board", "tours"]);

  await toggleFlag(gallery, true);
  await page.reload();
  await expect(page.getByText("No agent sessions detected")).toBeVisible();
  await expect(tours).toHaveCount(0);
  await capture(page, "tours-dismissed-after-reload");
});

test("Open Setup waits for a fresh snapshot after reconnect and leaves Tours unread until clicked", async ({ daemon, page }) => {
  await openUpgradeWithStream(daemon, page, ["board"]);
  await expect(await page.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: "setup-tours", enabled: true },
  })).toBeOK();
  const tours = page.getByRole("article", { name: "Explore guided tours" });
  const shortcut = tours.getByRole("button", { name: "Open Setup" });
  const dismiss = tours.getByRole("button", { name: "Dismiss", exact: true });
  await expect(shortcut).toBeEnabled();
  await expect(shortcut).toHaveAccessibleDescription("Open these settings and dismiss this card");
  await shortcut.hover();
  await expect(page.locator(".tooltip").filter({ hasText: "Open these settings and dismiss this card" })).toBeVisible();
  await capture(page, "shortcut-tooltip");
  await page.mouse.move(0, 0);

  // Hold the next real snapshot so opening the transport alone cannot enable the shortcut.
  const snapshot = await page.evaluateHandle(() => {
    const stream = (window as CardWindow).cardStream;
    const receive = stream.onmessage!;
    let held: MessageEvent | undefined;
    stream.onmessage = event => {
      if (JSON.parse(event.data).type === "snapshot") held = event;
      else receive.call(stream, event);
    };
    return {
      pending: () => !!held,
      release: () => {
        stream.onmessage = receive;
        receive.call(stream, held!);
      },
    };
  });
  await daemon.crash();
  await expect(page.getByText("reconnecting", { exact: true })).toBeVisible();
  await expect(shortcut).toBeDisabled();
  await expect(dismiss).toBeEnabled();
  await daemon.restart();
  await expect.poll(() => snapshot.evaluate(frame => frame.pending())).toBe(true);
  await expect(shortcut).toBeDisabled();
  await expect(dismiss).toBeEnabled();
  await snapshot.evaluate(frame => frame.release());
  await expect(shortcut).toBeEnabled();
  await capture(page, "shortcut-restored");
  await shortcut.click();
  await expect(page).toHaveURL(/#\/settings\/setup$/);
});

test("disconnected Fleet blocks Open Achievements immediately but still accepts Dismiss", async ({ daemon, page, context }) => {
  const board = await openUpgradeWithStream(daemon, page);
  const settings = await context.newPage();
  await settings.goto(daemon.baseURL + "/#/settings/feature-flags");
  await expandAdvanced(settings);
  const achievements = settings.getByRole("button", { name: /^Achievements:/ });
  await achievements.click();
  const shortcut = board.getByRole("button", { name: "Open Achievements" });
  const dismiss = board.getByRole("button", { name: "Dismiss", exact: true });
  await expect(shortcut).toBeEnabled();
  const requests: string[] = [];
  page.on("request", request => {
    if (request.url().endsWith("/api/whats-new/board/ack")) requests.push(request.url());
  });
  // A click can arrive before React has committed the disabled button.
  await shortcut.evaluate(button => {
    const stream = (window as CardWindow).cardStream;
    stream.close();
    stream.dispatchEvent(new Event("error"));
    (button as HTMLButtonElement).click();
  });
  const reconnecting = page.getByText("reconnecting", { exact: true });
  await expect(reconnecting).toBeVisible();
  await expect(shortcut).toBeDisabled();
  await expect(dismiss).toBeEnabled();
  await expect(shortcut).toHaveAccessibleDescription("Available when Fleet reconnects");
  await capture(page, "disconnected-disabled-shortcut");
  await toggleFlag(achievements, false);
  expect(requests).toHaveLength(0);
  const [response] = await Promise.all([page.waitForResponse(boardAck), dismiss.click()]);
  expect(requests).toHaveLength(1);
  const acknowledgment = await response.json();
  expect(acknowledgment.ok).toBe(true);
  await expect(board).toHaveCount(0);
  await expect(page).toHaveURL(/#\/fleet$/);
  await expect(reconnecting).toBeVisible();
  expect(acknowledgment.availableCategory).toBeNull();
  await capture(page, "disconnected-shortcut-saved");
  const saved = await page.request.get(daemon.baseURL + "/api/ui/config");
  expect((await saved.json()).config.whatsNewSeen).toEqual(["board"]);
  await page.reload();
  await expect(page.getByText("No agent sessions detected")).toBeVisible();
  await expect(board).toHaveCount(0);
});

test("a delayed flag frame cannot restore Board after HTTP dismissal while the seen event is pending", async ({ daemon, page }) => {
  const board = await openUpgradeWithStream(daemon, page);
  const tours = page.getByRole("article", { name: "Explore guided tours" });
  const frames = await page.evaluateHandle(() => {
    const stream = (window as CardWindow).cardStream;
    const receive = stream.onmessage!;
    const queued: MessageEvent[] = [];
    stream.onmessage = event => {
      const { type } = JSON.parse(event.data);
      if (type === "feature_flags" || type === "whats_new_seen") queued.push(event);
      else receive.call(stream, event);
    };
    return {
      pending: () => queued.map(event => JSON.parse(event.data)),
      deliverNext: () => receive.call(stream, queued.shift()!),
    };
  });
  await expect(await page.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: "setup-tours", enabled: true },
  })).toBeOK();
  await expect.poll(() => frames.evaluate(queue => queue.pending())).toMatchObject([
    { type: "feature_flags", whatsNew: [{ id: "board" }, { id: "tours" }] },
  ]);
  const [response] = await Promise.all([
    page.waitForResponse(boardAck),
    board.getByRole("button", { name: "Dismiss", exact: true }).click(),
  ]);
  expect(await response.json()).toMatchObject({ ok: true });
  await expect(board).toHaveCount(0);
  await expect(tours).toHaveCount(0);

  // Tours proves React applied the older list before we check that Board stayed gone.
  await frames.evaluate(queue => queue.deliverNext());
  await expect(tours).toBeVisible();
  await expect.poll(() => frames.evaluate(queue => queue.pending())).toMatchObject([
    { type: "whats_new_seen", id: "board" },
  ]);
  await expect(board).toHaveCount(0);
  await capture(page, "delayed-flags");
  await frames.evaluate(queue => queue.deliverNext());
  await expect(tours).toBeVisible();
  await expect(board).toHaveCount(0);

  // The original snapshot predates Tours and still lists Board. It must clear the stack.
  await page.evaluate(() => {
    const { cardStream, cardSnapshot } = window as CardWindow;
    cardStream.dispatchEvent(new MessageEvent("message", { data: cardSnapshot }));
  });
  await expect(tours).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "What's new" })).toHaveCount(0);
});

test("a confirmed flag change blocks shortcut navigation before React commits it", async ({ daemon, page }) => {
  const board = await openUpgradeWithStream(daemon, page);
  // Keep the separate achievements store empty so disabling it cannot force a synchronous render.
  await page.route("**/api/achievements", route => route.abort());
  await expect(await page.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: "achievements", enabled: true },
  })).toBeOK();
  const shortcut = board.getByRole("button", { name: "Open Achievements" });
  const held = await holdShortcut(page, shortcut, boardAck);

  // Save while the destination is available. Delay the HTTP reply and suppress the
  // redundant seen event so the newer flag frame has to veto a positive reply.
  await page.evaluate(() => {
    const stream = (window as CardWindow).cardStream;
    const receive = stream.onmessage!;
    stream.onmessage = event => {
      if (JSON.parse(event.data).type !== "whats_new_seen") receive.call(stream, event);
    };
  });
  const accepted = await held.fetch();
  expect(await accepted.json()).toMatchObject({ ok: true, availableCategory: "achievements" });

  // Buffer the real disable frame, then deliver it in the same turn as the HTTP
  // body. The acknowledgment handler runs before React can commit the flag update.
  await page.evaluate(async () => {
    const stream = (window as CardWindow).cardStream;
    const frame = Promise.withResolvers<MessageEvent>();
    const receive = stream.onmessage!;
    stream.onmessage = event => {
      if (JSON.parse(event.data).type !== "feature_flags") return receive.call(stream, event);
      // Keep the stream live so only the new flags can veto navigation.
      stream.onmessage = receive;
      frame.resolve(event);
    };
    await fetch("/api/feature-flags", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "flag", id: "achievements", enabled: false }),
    });
    const { data } = await frame.promise;
    const json = Response.prototype.json;
    Response.prototype.json = async function () {
      const body = await json.call(this);
      if (this.url.endsWith("/api/whats-new/board/ack")) {
        Response.prototype.json = json;
        stream.dispatchEvent(new MessageEvent("message", { data }));
      }
      return body;
    };
  });
  await expect(shortcut).toBeDisabled();
  await held.fulfill({ response: accepted });
  await expect(shortcut).toHaveCount(0);
  await expect(page).toHaveURL(/#\/fleet$/);
  await expect(page.getByText("No agent sessions detected")).toBeVisible();
  await expect(board).toHaveCount(0);
});

test("restoring a settings backup from before dismissal keeps the Board card seen after reload", async ({ daemon, page }) => {
  // Set aside the fresh-install snapshot so startup captures the upgraded profile with Board unread.
  await daemon.shutdown();
  const backups = resolve(daemon.home, "backups", "settings");
  renameSync(backups, backups + "-fresh-install");
  withDaemonDb(daemon, db => db.exec(`UPDATE app_config
    SET value = json_remove(value, '$.whatsNewSeen') WHERE key = 'ui'`));
  await daemon.restart();
  const backupUrl = daemon.baseURL + "/api/settings-backups";
  const latest = async () => SettingsBackupsListResponseSchema.parse(
    await (await page.request.get(backupUrl)).json(),
  ).lastSuccessfulSnapshot;
  await expect.poll(latest).toMatchObject({ kind: "daily" });
  const snapshot = (await latest())!;

  await page.goto(daemon.baseURL);
  const board = page.getByRole("article", { name: "Follow work on the Board" });
  await expect(board).toBeVisible();
  await capture(page, "before-restore-dismissal");
  await board.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(board).toHaveCount(0);

  // Force the restore to rewrite the UI config row. Unchanged settings skip that write.
  const uiUrl = daemon.baseURL + "/api/ui/config";
  const changed = await page.request.put(uiUrl, { data: { richText: !UI_CONFIG_DEFAULTS.richText } });
  expect(await changed.json()).toMatchObject({ config: { richText: !UI_CONFIG_DEFAULTS.richText, whatsNewSeen: ["board"] } });
  const restore = await page.request.post(backupUrl + "/" + snapshot.id + "/restore", {
    data: { expectedDigest: snapshot.digest, requestId: randomUUID(), confirmation: SETTINGS_RESTORE_CONFIRMATION },
  });
  await expect(restore).toBeOK();
  expect(await restore.json()).toMatchObject({ status: "restored", snapshotId: snapshot.id });
  await Promise.all([page.waitForEvent("load"), page.getByRole("button", { name: "Reload now" }).click()]);
  await expect(page.getByText("No agent sessions detected")).toBeVisible();
  expect(await (await page.request.get(uiUrl)).json()).toMatchObject({
    config: { richText: UI_CONFIG_DEFAULTS.richText, whatsNewSeen: ["board"] },
  });
  await expect(board).toHaveCount(0);
  await capture(page, "after-settings-restore");
});

test.describe("multi-card Tactile Deck and Dismiss all", () => {
  test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle, MC_E2E_THREE_CARDS: "1" } });

  test("three-card deck shows two peeking layers, Dismiss all retries on error, syncs peers, and keeps hidden flagged cards eligible", async ({ daemon, page, context }) => {
    await daemon.shutdown();
    withDaemonDb(daemon, db => db.exec(`UPDATE app_config
      SET value = json_remove(value, '$.whatsNewSeen') WHERE key = 'ui'`));
    await daemon.restart();

    await page.goto(daemon.baseURL + "/#/fleet");
    const stack = page.getByRole("dialog", { name: "What's new" });
    await expect(stack).toBeVisible();
    await expectContentClearsBorder(stack);
    await expect(stack.getByRole("article", { name: "Follow work on the Board" })).toBeVisible();
    await expect(stack.locator(".whats-new-deck-layer.depth-1")).toBeVisible();
    await expect(stack.locator(".whats-new-deck-layer.depth-2")).toBeVisible();
    await expect(stack.getByRole("progressbar", { name: "What's new progress" })).toHaveAttribute("aria-valuenow", "1");
    await expect(stack.getByRole("progressbar", { name: "What's new progress" })).toHaveAttribute("aria-valuemax", "3");
    const dismissAll = stack.getByRole("button", { name: "Dismiss all (3)" });
    await expect(dismissAll).toBeVisible();
    await capture(page, "tactile-deck-three");

    // Dismissing the top card drops depth-2, reveals Inbox (card 2 of 3), and updates Dismiss all (2).
    await stack.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(stack.getByRole("article", { name: "One Inbox in the title bar" })).toBeVisible();
    await expect(stack.locator(".whats-new-deck-layer.depth-1")).toBeVisible();
    await expect(stack.locator(".whats-new-deck-layer.depth-2")).toHaveCount(0);
    await expect(stack.getByRole("progressbar", { name: "What's new progress" })).toHaveAttribute("aria-valuenow", "2");
    await expect(stack.getByRole("button", { name: "Dismiss all (2)" })).toBeVisible();
    await capture(page, "tactile-deck-two");

    // Peer window also reflects the remaining 2 cards.
    const peer = await context.newPage();
    await peer.goto(daemon.baseURL + "/#/fleet");
    const peerStack = peer.getByRole("dialog", { name: "What's new" });
    await expect(peerStack.getByRole("article", { name: "One Inbox in the title bar" })).toBeVisible();

    // Failed Dismiss all shows alert and leaves both cards open; retry clears both across windows.
    await page.route(bulkAck, route => route.fulfill({ status: 500 }), { times: 1 });
    await stack.getByRole("button", { name: "Dismiss all (2)" }).click();
    await expect(stack.getByRole("alert")).toContainText("Try again");
    await expect(stack.getByRole("article", { name: "One Inbox in the title bar" })).toBeVisible();

    const [bulkResponse] = await Promise.all([
      page.waitForResponse(bulkAck),
      stack.getByRole("button", { name: "Dismiss all (2)" }).click(),
    ]);
    expect(await bulkResponse.json()).toMatchObject({ ok: true, acknowledgedIds: ["inbox", "voice"] });
    await expect(stack).toHaveCount(0);
    await expect(peerStack).toHaveCount(0);

    // The hidden flagged card ("tours") was NOT dismissed by Dismiss all and appears once enabled.
    const saved = await (await page.request.get(daemon.baseURL + "/api/ui/config")).json();
    expect(saved.config.whatsNewSeen).toEqual(["board", "inbox", "voice"]);
    await expect(await page.request.put(daemon.baseURL + "/api/feature-flags", {
      data: { kind: "flag", id: "setup-tours", enabled: true },
    })).toBeOK();
    await expect(stack.getByRole("article", { name: "Explore guided tours" })).toBeVisible();
    await expect(stack.getByRole("button", { name: /^Dismiss all/ })).toHaveCount(0);
  });
});

test.describe("flagged releases only", () => {
  test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle, MC_E2E_FLAGGED_CARDS_ONLY: "1" } });

  test("a card without an action only offers Dismiss and the last flag hides and restores the dialog", async ({ daemon, page, context }) => {
    await daemon.shutdown();
    withDaemonDb(daemon, db => db.exec(`UPDATE app_config
      SET value = json_remove(value, '$.whatsNewSeen') WHERE key = 'ui'`));
    await daemon.restart();
    await page.goto(daemon.baseURL);
    await expect(page.getByText("No agent sessions detected")).toBeVisible();
    const stack = page.getByRole("dialog", { name: "What's new" });
    const tours = stack.getByRole("article", { name: "Explore guided tours" });
    const settings = await context.newPage();
    await settings.goto(daemon.baseURL + "/#/settings/feature-flags");
    await expandAdvanced(settings);
    const gallery = settings.getByRole("button", { name: /^Guided tours in Setup:/ });
    await gallery.click();
    await expect(tours).toBeVisible();
    const achievements = settings.getByRole("button", { name: /^Achievements:/ });
    await achievements.click();
    const badges = stack.getByRole("article", { name: "Track your achievements" });
    await expect(badges.getByText("Track your achievements", { exact: true })).toBeVisible();
    await expect(badges.getByText("Earn badges as you complete tasks in Mission Control.", { exact: true })).toBeVisible();
    // With two eligible cards, Badges shows Dismiss all (2) and Dismiss (no shortcut button).
    await expect(badges.getByRole("button")).toHaveCount(2);
    const dismiss = badges.getByRole("button", { name: "Dismiss", exact: true });
    await expect(dismiss).toBeVisible();
    await capture(page, "no-action");
    await dismiss.click();
    await expect(badges).toHaveCount(0);
    await achievements.click();
    await expect(stack.getByRole("article")).toHaveCount(1);
    await expect(tours).toBeVisible();

    await gallery.click();
    await expect(stack).toHaveCount(0);
    await capture(page, "flags-off");
    await gallery.click();
    await expect(tours).toBeVisible();
    await expect(stack.getByRole("article")).toHaveCount(1);
    await capture(page, "tours-restored");
  });
});
