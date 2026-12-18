import { mkdirSync } from "node:fs";
import type { Page, Request } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";
import { enableVoice } from "../fixtures/voice.ts";
import { openSpokenRepliesSection } from "../fixtures/voice-settings.ts";

const prompt = (page: Page) => page.getByRole("dialog", { name: "What should sessions call you?" });
const nameField = (page: Page) => page.getByRole("textbox", { name: "Your name", exact: true });

function upgrade(daemon: DaemonHandle, showToursOnStartup = false) {
  // The fixture pinned a UI record. Reproduce the same profile before the name setting shipped.
  withDaemonDb(daemon, db => db.prepare("UPDATE app_config SET value = ? WHERE key = 'ui'")
    .run(JSON.stringify({ showToursOnStartup, announcedTours: ["residents", "voice-practice"] })));
}

async function configView(daemon: DaemonHandle) {
  const response = await fetch(daemon.baseURL + "/api/ui/config");
  expect(response.ok).toBe(true);
  return response.json();
}

async function config(daemon: DaemonHandle) {
  return (await configView(daemon)).config;
}

async function capture(page: Page, name: string, keepHover = false) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("operator-name");
  mkdirSync(dir, { recursive: true });
  if (!keepHover) await page.mouse.move(0, 0);
  await page.screenshot({ path: dir + name + ".png", animations: "disabled" });
}

test.describe("upgrade without saved UI preferences", () => {
  test.use({ startupPicker: true });

  for (const legacy of [false, true]) {
    test(`asks once with ${legacy ? "legacy browser preferences" : "an empty browser cache"}`, async ({ page, daemon }) => {
      // A fresh install can have a UI row containing only released card history.
      expect(await configView(daemon)).toMatchObject({
        configured: false, config: { namePromptSeen: true, operatorName: "Commander" },
      });
      await daemon.shutdown();
      // Recreate the last schema before the prompt, with no daemon UI preferences.
      withDaemonDb(daemon, db => {
        db.exec("DELETE FROM app_config WHERE key = 'installation.predatesNamePrompt'; PRAGMA user_version = 143");
      });
      await daemon.restart();
      expect(await configView(daemon)).toMatchObject({ configured: false, config: { namePromptSeen: false } });
      if (legacy) await page.addInitScript(() => localStorage.setItem("mission-control.rich-text", "0"));
      await page.goto(daemon.baseURL + "/#/fleet");
      const dialog = prompt(page);
      await expectContentClearsBorder(dialog);
      expect(await config(daemon)).toMatchObject({ namePromptSeen: false, richText: !legacy });
      if (!legacy) await capture(page, "upgrade-no-ui-row");
      await dialog.getByRole("button", { name: "Keep Commander" }).click();
      const tours = page.getByRole("dialog", { name: "Explore Mission Control" });
      await expect(tours).toBeVisible();
      await page.reload();
      // The startup picker can only open once hydration finishes and the name prompt is settled.
      await expect(tours).toBeVisible();
      await expect(dialog).toHaveCount(0);
      expect(await config(daemon)).toMatchObject({ namePromptSeen: true, operatorName: "Commander", richText: !legacy });
    });
  }
});

test("upgrade asks before tours, retries a refused save and remembers the trimmed name with Voice off", async ({ page, daemon }) => {
  upgrade(daemon, true);
  await page.goto(daemon.baseURL + "/#/fleet");
  const dialog = prompt(page);
  const tours = page.getByRole("dialog", { name: "Explore Mission Control" });
  await expectContentClearsBorder(dialog);
  await expect(tours).toHaveCount(0);
  await expect(nameField(page)).toBeFocused();
  await expect(nameField(page)).toHaveAttribute("placeholder", "Commander");
  await expect(dialog).toContainText("Sessions will call you by this name occasionally");
  await capture(page, "prompt");
  await nameField(page).fill("   ");
  await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
  await nameField(page).fill("<spoken>");
  await expect(dialog.getByRole("alert")).toContainText("without angle brackets");
  await nameField(page).fill("  Zoë  ");
  const save = dialog.getByRole("button", { name: "Save" });
  await expect(save).toHaveAccessibleDescription("Save the name sessions use in conversation mode");
  await save.hover();
  await expect(page.locator(".tooltip")).toHaveText("Save the name sessions use in conversation mode");
  await capture(page, "save-tooltip", true);
  await page.route("**/api/ui/name-prompt", route => route.request().method() === "PUT"
    ? route.fulfill({ status: 503, json: { error: "unavailable" } }) : route.continue());
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("Try again");
  await expect(nameField(page)).toHaveValue("  Zoë  ");
  expect(await config(daemon)).toMatchObject({ namePromptSeen: false, operatorName: "Commander" });
  await page.unroute("**/api/ui/name-prompt");
  await nameField(page).press("Enter");
  await expect(tours).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(await config(daemon)).toMatchObject({ namePromptSeen: true, operatorName: "Zoë" });
  await page.goto(daemon.baseURL + "/#/settings/setup");
  await page.reload();
  await tours.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(nameField(page)).toHaveValue("Zoë");
  await expect(dialog).toHaveCount(0);
  await nameField(page).fill("Jules");
  await nameField(page).press("Enter");
  await expect.poll(() => config(daemon)).toMatchObject({ operatorName: "Jules" });
});

test("a refused dismissal leaves the prompt due and retrying keeps Commander after reload", async ({ page, daemon }) => {
  upgrade(daemon);
  await page.goto(daemon.baseURL + "/#/fleet");
  const dialog = prompt(page);
  await expectContentClearsBorder(dialog);
  await nameField(page).fill("Unsaved");
  const keep = dialog.getByRole("button", { name: "Keep Commander" });
  await expect(keep).toHaveAccessibleDescription("Discard any typed name and keep the default");
  await keep.hover();
  await expect(page.locator(".tooltip")).toHaveText("Discard any typed name and keep the default");
  await capture(page, "keep-tooltip", true);
  const attempts: unknown[] = [];
  await page.route("**/api/ui/name-prompt", route => {
    const request = route.request();
    if (request.method() !== "PUT" || !request.postDataJSON().namePromptSeen) return route.continue();
    attempts.push(request.postDataJSON());
    return attempts.length === 1 ? route.fulfill({ status: 503, json: { error: "unavailable" } }) : route.continue();
  });
  await keep.click();
  await expect(dialog.getByRole("alert")).toContainText("Try again");
  await expect(keep).toBeEnabled();
  expect(attempts).toEqual([{ namePromptSeen: true }]);
  expect(await config(daemon)).toMatchObject({ namePromptSeen: false, operatorName: "Commander" });
  await capture(page, "dismiss-retry");
  await keep.click();
  await expect(dialog).toHaveCount(0);
  expect(attempts).toEqual([{ namePromptSeen: true }, { namePromptSeen: true }]);
  await page.goto(daemon.baseURL + "/#/settings/setup");
  await page.reload();
  await expect(nameField(page)).toBeEnabled();
  await expect(nameField(page)).toHaveValue("Commander");
  await expect(dialog).toHaveCount(0);
  expect(await config(daemon)).toMatchObject({ namePromptSeen: true, operatorName: "Commander" });
});

for (const action of ["save", "dismiss"]) {
  test(`a stalled prompt ${action} times out after five seconds and restores the controls`, async ({ page, daemon }) => {
    upgrade(daemon);
    await page.goto(daemon.baseURL + "/#/fleet");
    const dialog = prompt(page);
    await expectContentClearsBorder(dialog);
    const keep = dialog.getByRole("button", { name: "Keep Commander" });
    const save = dialog.getByRole("button", { name: "Save" });
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    await nameField(page).fill("Unsaved");
    const release = Promise.withResolvers<void>();
    const promptWrite = (request: Request) => request.method() === "PUT" && request.url().endsWith("/api/ui/name-prompt");
    await page.route("**/api/ui/name-prompt", async route => {
      if (!promptWrite(route.request())) return route.continue();
      await release.promise;
      await route.abort();
    });
    try {
      const pending = page.waitForRequest(promptWrite);
      const start = performance.now();
      await (action === "save" ? save : keep).click();
      expect((await pending).postDataJSON()).toEqual(action === "save" ? { operatorName: "Unsaved" } : { namePromptSeen: true });
      await expect(keep).toBeDisabled();
      await expect(nameField(page)).toBeDisabled();
      // The request is still held. Only the dashboard's deadline can release the dialog.
      await expect(dialog.getByRole("alert")).toContainText("Try again", { timeout: 8_000 });
      expect(performance.now() - start).toBeGreaterThanOrEqual(4_500);
      await expect(keep).toBeEnabled();
      await expect(close).toBeEnabled();
      await expect(save).toBeEnabled();
      await expect(nameField(page)).toBeEnabled();
      expect(await config(daemon)).toMatchObject({ namePromptSeen: false, operatorName: "Commander" });
      await expect(nameField(page)).toHaveValue("Unsaved");
      await capture(page, action + "-timeout");
    } finally {
      release.resolve();
    }
  });
}

for (const action of ["Close", "Escape", "Keep Commander"]) {
  test(action + " discards an unsaved name once and keeps Commander after a reload", async ({ page, daemon }) => {
    upgrade(daemon);
    await page.goto(daemon.baseURL + "/#/fleet");
    await expectContentClearsBorder(prompt(page));
    await nameField(page).fill("Unsaved");
    if (action === "Escape") await page.keyboard.press("Escape");
    else await prompt(page).getByRole("button", { name: action, exact: true }).click();
    await expect(prompt(page)).toHaveCount(0);
    expect(await config(daemon)).toMatchObject({ namePromptSeen: true, operatorName: "Commander" });
    await page.reload();
    await page.goto(daemon.baseURL + "/#/settings/setup");
    await expect(nameField(page)).toBeEnabled();
    await expect(nameField(page)).toHaveValue("Commander");
    await expect(prompt(page)).toHaveCount(0);
  });
}

test("a late prompt Save preserves the name saved in Setup in a second window", async ({ page, daemon, context }) => {
  upgrade(daemon);
  await page.goto(daemon.baseURL + "/#/settings/setup");
  const dialog = prompt(page);
  await expectContentClearsBorder(dialog);
  const peer = await context.newPage();
  await peer.goto(daemon.baseURL + "/#/settings/setup");
  await expect(nameField(peer)).toBeEnabled();
  await expect(prompt(peer)).toHaveCount(0);
  await dialog.getByRole("textbox", { name: "Your name" }).fill("Stale");
  await nameField(peer).fill("Sam");

  // Delay the prompt request itself so its server-side check runs after the Settings save.
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const answer = page.waitForResponse(response => response.url().endsWith("/api/ui/name-prompt")
    && response.request().method() === "PUT");
  await page.route("**/api/ui/*", async route => {
    const request = route.request();
    if (request.method() === "PUT" && request.postDataJSON().operatorName === "Stale") {
      held.resolve();
      await release.promise;
    }
    await route.continue();
  });
  try {
    await dialog.getByRole("button", { name: "Save" }).click();
    await held.promise;
    await nameField(peer).press("Enter");
    await expect.poll(() => config(daemon)).toMatchObject({ operatorName: "Sam", namePromptSeen: true });
  } finally {
    release.resolve();
  }
  expect(await (await answer).json()).toMatchObject({ config: { operatorName: "Sam", namePromptSeen: true } });
  await expect(dialog).toHaveCount(0);
  expect(await config(daemon)).toMatchObject({ operatorName: "Sam", namePromptSeen: true });
  await expect(nameField(page)).toHaveValue("Sam");
  await expect(nameField(peer)).toHaveValue("Sam");
  await capture(page, "late-prompt-save");
  await page.reload();
  await expect(nameField(page)).toBeEnabled();
  await expect(nameField(page)).toHaveValue("Sam");
  await expect(dialog).toHaveCount(0);
});

test("two windows share one upgrade prompt and hand it over if the first window closes", async ({ page, daemon, context }) => {
  upgrade(daemon);
  await page.goto(daemon.baseURL + "/#/fleet");
  await expectContentClearsBorder(prompt(page));
  const peer = await context.newPage();
  await peer.goto(daemon.baseURL + "/#/settings/setup");
  await expect(nameField(peer)).toBeEnabled();
  await expect(prompt(peer)).toHaveCount(0);
  await page.close();
  await expectContentClearsBorder(prompt(peer));
  await prompt(peer).getByRole("textbox", { name: "Your name" }).fill("Sam");
  await prompt(peer).getByRole("button", { name: "Save" }).click();
  await expect(prompt(peer)).toHaveCount(0);
  await expect(nameField(peer)).toHaveValue("Sam");
});

test("Setup and Spoken replies share a name across two windows and recover from refusal and a five-second save timeout", async ({ page, daemon, context }) => {
  await enableVoice(daemon);
  await page.goto(daemon.baseURL + "/#/settings/setup");
  await page.getByRole("navigation", { name: "Setup families" }).getByRole("button", { name: /^Voice\b/ }).click();
  await expect(nameField(page)).toHaveValue("Commander");
  const peer = await context.newPage();
  await openSpokenRepliesSection(peer, "Names & captions", daemon.baseURL);
  await expect(nameField(peer)).toHaveValue("Commander");
  await nameField(page).fill("María José");
  await page.locator("form").filter({ has: nameField(page) }).getByRole("button", { name: "Save" }).click();
  await expect(nameField(peer)).toHaveValue("María José");
  await capture(page, "setup");
  const editor = peer.locator("form").filter({ has: nameField(peer) });
  const save = editor.getByRole("button", { name: "Save" });
  await peer.route("**/api/ui/config", route => {
    const request = route.request();
    return request.method() === "PUT" && request.postDataJSON().operatorName === "Ari"
      ? route.fulfill({ status: 503, json: { error: "unavailable" } }) : route.continue();
  });
  await nameField(peer).fill("Ari");
  await nameField(peer).press("Enter");
  await expect(editor.getByRole("alert")).toContainText("Try again");
  await expect(nameField(peer)).toHaveValue("Ari");
  await expect(save).toBeEnabled();
  await expect(nameField(page)).toHaveValue("María José");
  expect(await config(daemon)).toMatchObject({ operatorName: "María José" });
  await capture(peer, "settings-retry");
  await peer.unroute("**/api/ui/config");
  await save.click();
  await expect(nameField(page)).toHaveValue("Ari");
  await expect(nameField(peer)).toHaveValue("Ari");
  await expect(editor.getByRole("alert")).toHaveCount(0);
  await expect(save).toBeDisabled();
  await capture(peer, "spoken-replies");
  await peer.reload();
  await openSpokenRepliesSection(peer, "Names & captions");
  await expect(nameField(peer)).toHaveValue("Ari");
  expect(await config(daemon)).toMatchObject({ operatorName: "Ari", namePromptSeen: true });

  const nameWrite = (request: Request) => request.method() === "PUT" && request.url().endsWith("/api/ui/config")
    && request.postDataJSON().operatorName === "Sam";
  await peer.route("**/api/ui/config", route => {
    // Leave only this save unanswered until the editor's own deadline cancels it.
    if (!nameWrite(route.request())) return route.continue();
  });
  await nameField(peer).fill("Sam");
  const pending = peer.waitForRequest(nameWrite);
  const start = performance.now();
  await save.click();
  const held = await pending;
  await expect(nameField(peer)).toBeDisabled();
  await expect(editor.getByRole("button", { name: "Saving…" })).toBeDisabled();
  await peer.waitForEvent("requestfailed", { predicate: request => request === held, timeout: 8_000 });
  expect(performance.now() - start).toBeGreaterThanOrEqual(4_500);
  await expect(editor.getByRole("alert")).toContainText("Try again");
  await expect(nameField(peer)).toBeEnabled();
  await expect(nameField(peer)).toHaveValue("Sam");
  await expect(save).toBeEnabled();
  await expect(nameField(page)).toHaveValue("Ari");
  expect(await config(daemon)).toMatchObject({ operatorName: "Ari" });
  await capture(peer, "settings-timeout");

  await peer.unroute("**/api/ui/config");
  await save.click();
  await expect(nameField(page)).toHaveValue("Sam");
  await expect(nameField(peer)).toHaveValue("Sam");
  await expect(editor.getByRole("alert")).toHaveCount(0);
  await expect(save).toBeDisabled();
  expect(await config(daemon)).toMatchObject({ operatorName: "Sam" });
  await capture(peer, "settings-timeout-retry");
  await peer.keyboard.press("Meta+k");
  await peer.getByRole("combobox", { name: "Search everything" }).fill("Your name");
  await peer.getByRole("option", { name: /^Your name, setting/ }).click();
  await expect(peer.locator('[data-anchor="setup/your-name"]')).toHaveClass(/settings-flash/);
  await expect(nameField(peer)).toHaveValue("Sam");
});
