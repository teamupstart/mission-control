import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect, test } from "../fixtures/test.ts";
import { enableVoice, sayAccepted } from "../fixtures/voice.ts";
import { openNamesAndRoutingSection, openVoiceTab } from "../fixtures/voice-settings.ts";
import { DEFAULT_VOICE_CUSTOM_WORDS, VOICE_CUSTOM_WORDS_FLAG } from "../../src/shared/voice-custom-words.ts";

// Settings > Voice > Names & routing > Custom words (`voice-custom-words` preview): add, edit and
// remove words with their warnings, import and export them as text, try the replacement pass,
// fix a word from Recently heard, and hear the daemon write the word in what it routes.

async function enableCustomWords(daemon: DaemonHandle): Promise<void> {
  await enableVoice(daemon);
  const response = await fetch(daemon.baseURL + "/api/feature-flags", {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: true }),
  });
  expect(response.ok, await response.text()).toBe(true);
}

async function savedWords(page: Page, daemon: DaemonHandle) {
  return (await (await page.request.get(daemon.baseURL + "/api/voice/config")).json()).config.customWords;
}

/** Screenshots for the pull request, only with MC_E2E_EVIDENCE set. Never committed. */
async function shoot(page: Page, target: Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-custom-words");
  mkdirSync(dir, { recursive: true });
  await page.mouse.move(1, 1);
  await target.screenshot({ path: join(dir, name + ".png") });
}

test("the Custom words group is shown by default and hidden while its flag is switched off", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await openNamesAndRoutingSection(page, "Custom words", daemon.baseURL);
  await expect(page.getByRole("group", { name: "Custom words" })).toBeVisible();
  const off = await fetch(daemon.baseURL + "/api/feature-flags", { method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: false }) });
  expect(off.ok).toBe(true);
  await expect(page.getByRole("group", { name: "Custom words" })).toHaveCount(0);
  await expect(page.getByRole("tablist", { name: "Names & routing sections" }).getByRole("tab", { name: "Custom words", exact: true })).toHaveCount(0);
  await expect(page.getByRole("tablist", { name: "Names & routing sections" }).getByRole("tab", { name: "Routing", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("custom words are added, warned about, edited, tried, imported, exported and removed", async ({ dashboard: page, daemon }) => {
  await enableCustomWords(daemon);
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.keyboard.press("Meta+k");
  await page.getByRole("combobox", { name: "Search everything" }).fill("custom words");
  await page.getByRole("option", { name: /Custom words, setting/ }).click();
  const group = page.getByRole("group", { name: "Custom words" });
  await expect(group).toHaveClass(/settings-flash/);
  await expect(page.getByRole("tab", { name: "Names & routing", exact: true })).toHaveAttribute("aria-selected", "true");
  const wordsTab = page.getByRole("tablist", { name: "Names & routing sections" }).getByRole("tab", { name: "Custom words", exact: true });
  const wordsBadge = wordsTab.locator(".voice-section-badge");
  await expect(wordsTab).toHaveAttribute("aria-selected", "true");
  await expect(wordsBadge).toHaveText("1");
  const table = group.getByRole("table", { name: "Custom words" });
  const sidekick = table.getByRole("row").filter({ hasText: "Sidekick" });
  await expect(sidekick).toContainText("Side Kick");
  await expect(sidekick).toContainText("Strong");
  await expect(page.locator('[data-anchor="voice/roster"]')).toHaveCount(0);

  // The shipped Sidekick default works immediately in Try a word, and removing it persists.
  const trial = group.getByRole("textbox", { name: "Try a word" });
  await trial.fill("Side kick, check the build.");
  const result = group.getByRole("status", { name: "Voice writes" });
  await expect(result).toHaveText("Sidekick, check the build.");
  await shoot(page, group, "custom-words-default-sidekick");
  await sidekick.getByRole("button", { name: "Remove Sidekick" }).click();
  await expect.poll(() => savedWords(page, daemon)).toEqual([]);
  await expect(wordsBadge).toHaveText("0");
  await expect(group).toContainText("No custom words yet.");
  await page.reload();
  await openNamesAndRoutingSection(page, "Custom words");
  await expect(wordsBadge).toHaveText("0");
  await expect(group).toContainText("No custom words yet.");

  await group.getByRole("button", { name: "Add word" }).click();
  const editor = group.getByRole("form", { name: "New custom word" });
  await expect(editor.getByRole("textbox", { name: "Word" })).toBeFocused();
  // A form that is a voice command is refused where it was typed.
  await editor.getByRole("textbox", { name: "Word" }).fill("Kansas");
  await editor.getByRole("textbox", { name: "Heard as" }).fill("cancel");
  await editor.getByRole("button", { name: "Save word" }).click();
  await expect(editor.getByRole("alert")).toHaveText("Heard as: “cancel” is a voice command, so custom words never replace it.");
  expect(await savedWords(page, daemon)).toEqual([]);

  await editor.getByRole("textbox", { name: "Word" }).fill("MySQL");
  await editor.getByRole("textbox", { name: "Heard as" }).fill("my sequel, my sql");
  await expect(editor.getByRole("alert")).toHaveCount(0);
  await editor.getByRole("combobox", { name: "Boost" }).selectOption("strong");
  await editor.getByRole("button", { name: "Save word" }).click();
  await expect.poll(() => savedWords(page, daemon)).toEqual([{ word: "MySQL", heardAs: ["my sequel", "my sql"], boost: "strong" }]);
  await expect(wordsBadge).toHaveText("1");
  const mysql = table.getByRole("row").filter({ hasText: "MySQL" });
  await expect(mysql).toContainText("my sequel, my sql");
  await expect(mysql).toContainText("Strong");
  await expect(mysql).toContainText("Fine");

  // Warnings: a roster name as a form, the separator word, an everyday word.
  await group.getByRole("button", { name: "Add word" }).click();
  await editor.getByRole("textbox", { name: "Word" }).fill("Sidecar");
  await editor.getByRole("textbox", { name: "Heard as" }).fill("sidekick, bagel, will");
  await expect(editor).toContainText("“sidekick” is how you address Sidekick. Replacing it can stop messages reaching that agent.");
  await expect(editor).toContainText("“bagel” is your separator word. Replacing it stops it splitting messages.");
  await expect(editor).toContainText("“will” is an everyday word. Every time voice hears it, it is replaced.");
  await shoot(page, group, "custom-words-warnings");
  // A word that duplicates a roster name.
  await editor.getByRole("textbox", { name: "Word" }).fill("Sidekick");
  await editor.getByRole("textbox", { name: "Heard as" }).fill("side kick");
  await expect(editor).toContainText("“Sidekick” is already a name voice listens for in Who you can address.");
  await editor.getByRole("button", { name: "Cancel" }).click();
  await expect(editor).toHaveCount(0);

  // Edit keeps the boost unless changed.
  await mysql.getByRole("button", { name: "Edit MySQL" }).click();
  const edit = group.getByRole("form", { name: "Edit MySQL" });
  await edit.getByRole("textbox", { name: "Heard as" }).fill("my sequel, my ess queue ell");
  await edit.getByRole("button", { name: "Save word" }).click();
  await expect.poll(() => savedWords(page, daemon)).toEqual([{ word: "MySQL", heardAs: ["my sequel", "my ess queue ell"], boost: "strong" }]);

  // Try a word shows the same replacement pass the daemon runs.
  await trial.fill("My sequel is down, restart my ess queue ell.");
  await expect(result).toHaveText("MySQL is down, restart MySQL.");
  await trial.fill("my sequels stay");
  await expect(result).toHaveText("my sequels stay");

  // Export shows the list one word per line; import adds and updates, and refuses bad lines.
  await group.getByRole("button", { name: "Import or export" }).click();
  const text = group.getByRole("textbox", { name: "Custom words as text" });
  await expect(text).toHaveValue("MySQL: my sequel, my ess queue ell");
  await text.fill("MySQL: my sequel\nKubernetes: cube a net ease\nBad: cancel");
  await group.getByRole("button", { name: "Import", exact: true }).click();
  await expect(group.getByRole("alert")).toHaveText("Line 3: “cancel” is a voice command, so custom words never replace it.");
  expect((await savedWords(page, daemon)).length).toBe(1);
  await text.fill("MySQL: my sequel\nKubernetes: cube a net ease");
  await group.getByRole("button", { name: "Import", exact: true }).click();
  await expect(group.getByRole("status").filter({ hasText: "Imported" })).toHaveText("Imported: 1 word added, 1 word updated.");
  await expect.poll(() => savedWords(page, daemon)).toEqual([
    { word: "MySQL", heardAs: ["my sequel"], boost: "strong" },
    { word: "Kubernetes", heardAs: ["cube a net ease"], boost: "normal" },
  ]);
  await expect(text).toHaveValue("MySQL: my sequel\nKubernetes: cube a net ease");
  await shoot(page, group, "custom-words-import-export");

  await table.getByRole("button", { name: "Remove Kubernetes" }).click();
  await expect.poll(() => savedWords(page, daemon)).toEqual([{ word: "MySQL", heardAs: ["my sequel"], boost: "strong" }]);
  await expect(table.getByRole("row").filter({ hasText: "Kubernetes" })).toHaveCount(0);
  await expect(wordsBadge).toHaveText("1");
  await page.reload();
  await openNamesAndRoutingSection(page, "Custom words");
  await expect(page.getByRole("group", { name: "Custom words" }).getByRole("row").filter({ hasText: "MySQL" })).toContainText("Strong");

  // An edit follows its word, even when a word above it is removed while the editor is open.
  await group.getByRole("button", { name: "Add word" }).click();
  await editor.getByRole("textbox", { name: "Word" }).fill("Zod");
  await editor.getByRole("textbox", { name: "Heard as" }).fill("zed");
  await editor.getByRole("button", { name: "Save word" }).click();
  await expect.poll(() => savedWords(page, daemon)).toEqual([
    { word: "MySQL", heardAs: ["my sequel"], boost: "strong" },
    { word: "Zod", heardAs: ["zed"], boost: "normal" },
  ]);
  await table.getByRole("button", { name: "Edit Zod" }).click();
  const editZod = group.getByRole("form", { name: "Edit Zod" });
  await table.getByRole("button", { name: "Remove MySQL" }).click();
  await expect.poll(() => savedWords(page, daemon)).toEqual([{ word: "Zod", heardAs: ["zed"], boost: "normal" }]);
  await editZod.getByRole("textbox", { name: "Word" }).fill("ZodJS");
  await editZod.getByRole("button", { name: "Save word" }).click();
  await expect.poll(() => savedWords(page, daemon)).toEqual([{ word: "ZodJS", heardAs: ["zed"], boost: "normal" }]);
  await expect(editZod).toHaveCount(0);

  // A save that fails keeps the editor and what was typed, so trying again needs no retyping.
  await page.route("**/api/voice/config", route => route.request().method() === "PUT"
    ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ ok: false, error: "unavailable" }) })
    : route.fallback());
  await table.getByRole("button", { name: "Edit ZodJS" }).click();
  const editZodJs = group.getByRole("form", { name: "Edit ZodJS" });
  await editZodJs.getByRole("textbox", { name: "Heard as" }).fill("zed, zod jay ess");
  await editZodJs.getByRole("button", { name: "Save word" }).click();
  await expect(group.getByRole("alert").filter({ hasText: "not saved" })).toHaveText("The custom words were not saved. Try again.");
  await expect(editZodJs.getByRole("textbox", { name: "Heard as" })).toHaveValue("zed, zod jay ess");
  await page.unroute("**/api/voice/config");
  await editZodJs.getByRole("button", { name: "Save word" }).click();
  await expect.poll(() => savedWords(page, daemon)).toEqual([{ word: "ZodJS", heardAs: ["zed", "zod jay ess"], boost: "normal" }]);
  await expect(editZodJs).toHaveCount(0);

  /** Hold the next voice config save until the returned release is called. */
  const holdSave = async (): Promise<() => Promise<void>> => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/voice/config", async route => {
      if (route.request().method() === "PUT") await held;
      await route.fallback();
    });
    return async () => {
      release();
      await page.unroute("**/api/voice/config");
    };
  };

  // A form changed while a new word is saving stays in the editor, which then edits the saved word.
  let release = await holdSave();
  await group.getByRole("button", { name: "Add word" }).click();
  await editor.getByRole("textbox", { name: "Word" }).fill("Hono");
  await editor.getByRole("textbox", { name: "Heard as" }).fill("ho no");
  await editor.getByRole("button", { name: "Save word" }).click();
  await editor.getByRole("textbox", { name: "Heard as" }).fill("ho no, hoe no");
  await release();
  await expect.poll(() => savedWords(page, daemon)).toEqual([
    { word: "ZodJS", heardAs: ["zed", "zod jay ess"], boost: "normal" },
    { word: "Hono", heardAs: ["ho no"], boost: "normal" },
  ]);
  const editHono = group.getByRole("form", { name: "Edit Hono" });
  await expect(editHono.getByRole("textbox", { name: "Heard as" })).toHaveValue("ho no, hoe no");
  await editHono.getByRole("button", { name: "Save word" }).click();
  await expect.poll(() => savedWords(page, daemon)).toEqual([
    { word: "ZodJS", heardAs: ["zed", "zod jay ess"], boost: "normal" },
    { word: "Hono", heardAs: ["ho no", "hoe no"], boost: "normal" },
  ]);
  await expect(editHono).toHaveCount(0);
  // Switching sections after the second save must not reopen the already-saved editor.
  await openNamesAndRoutingSection(page, "Routing");
  await openNamesAndRoutingSection(page, "Custom words");
  await expect(group.getByRole("form")).toHaveCount(0);

  // Cancelled while its save is pending, the editor stays closed once the save lands.
  release = await holdSave();
  await group.getByRole("button", { name: "Add word" }).click();
  await editor.getByRole("textbox", { name: "Word" }).fill("Vite");
  await editor.getByRole("textbox", { name: "Heard as" }).fill("veet");
  await editor.getByRole("button", { name: "Save word" }).click();
  await editor.getByRole("button", { name: "Cancel" }).click();
  await release();
  await expect.poll(async () => (await savedWords(page, daemon)).map((entry: { word: string }) => entry.word)).toEqual(["ZodJS", "Hono", "Vite"]);
  await expect(group.getByRole("form")).toHaveCount(0);

  // Another word opened while a save is pending keeps its own editor when the save lands.
  release = await holdSave();
  await group.getByRole("button", { name: "Add word" }).click();
  await editor.getByRole("textbox", { name: "Word" }).fill("Bun");
  await editor.getByRole("textbox", { name: "Heard as" }).fill("bunn");
  await editor.getByRole("button", { name: "Save word" }).click();
  await table.getByRole("button", { name: "Edit Hono" }).click();
  await editHono.getByRole("textbox", { name: "Heard as" }).fill("ho no, hoe no, hono");
  await release();
  await expect.poll(async () => (await savedWords(page, daemon)).map((entry: { word: string }) => entry.word)).toEqual(["ZodJS", "Hono", "Vite", "Bun"]);
  await expect(editHono.getByRole("textbox", { name: "Heard as" })).toHaveValue("ho no, hoe no, hono");
  await expect(group.getByRole("form")).toHaveCount(1);
});

test("Fix a word in Recently heard opens a new word from the selected span, and voice then writes it", async ({ dashboard: page, daemon }) => {
  await enableCustomWords(daemon);
  await sayAccepted(daemon, "Please deploy it to cube a net ease today.");
  await openVoiceTab(page, "Recently heard", daemon.baseURL);
  const history = page.getByRole("region", { name: "Recently heard" });
  const row = history.getByRole("row").filter({ hasText: "cube a net ease" });
  await expect(row).toBeVisible();
  // Select the misheard words in the row, as an operator drags across them.
  await row.locator("td").nth(1).evaluate((cell) => {
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent!.indexOf("cube a net ease");
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + "cube a net ease".length);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      return;
    }
    throw new Error("the heard words are not in the row");
  });
  await row.getByRole("button", { name: "Fix a word" }).click();

  await expect(page.getByRole("tab", { name: "Names & routing", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tablist", { name: "Names & routing sections" }).getByRole("tab", { name: "Custom words", exact: true })).toHaveAttribute("aria-selected", "true");
  const group = page.getByRole("group", { name: "Custom words" });
  const editor = group.getByRole("form", { name: "New custom word" });
  await expect(editor.getByRole("textbox", { name: "Heard as" })).toHaveValue("cube a net ease");
  await expect(editor.getByRole("textbox", { name: "Word" })).toBeFocused();
  await page.keyboard.type("Kubernetes");
  await page.keyboard.press("Enter");
  await expect.poll(() => savedWords(page, daemon)).toEqual([
    ...DEFAULT_VOICE_CUSTOM_WORDS,
    { word: "Kubernetes", heardAs: ["cube a net ease"], boost: "normal" },
  ]);
  await shoot(page, group, "custom-words-fixed-from-heard");

  // The daemon now writes both the default Sidekick entry and the new word before routing and Recently heard.
  await sayAccepted(daemon, "Please ask side kick to deploy it to cube a net ease again.");
  await openVoiceTab(page, "Recently heard");
  await expect(history.getByRole("row").filter({ hasText: "Please ask Sidekick to deploy it to Kubernetes again." })).toBeVisible();

  // The request was used once: coming back to Names & routing shows the list, not a second new word.
  await openVoiceTab(page, "Names & routing");
  await expect(group.getByRole("row").filter({ hasText: "Kubernetes" })).toBeVisible();
  await expect(group.getByRole("form", { name: "New custom word" })).toHaveCount(0);
});
