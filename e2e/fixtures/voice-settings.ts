import { expect, type Page } from "@playwright/test";

/** The tabs of Settings > Voice, by the names an operator reads. */
export type VoiceSettingsTab = "Listening" | "Names & routing" | "Spoken replies" | "On screen" | "Recently heard";

/**
 * Settings > Voice shows one tab at a time. Open the page when a base URL is given, then
 * select a tab by its visible name and wait until the tab says it is selected.
 */
export async function openVoiceTab(page: Page, name: VoiceSettingsTab, baseURL?: string): Promise<void> {
  if (baseURL) await page.goto(baseURL + "/#/settings/voice");
  const tab = page.getByRole("tablist", { name: "Voice settings" }).getByRole("tab", { name, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}

/**
 * The accessible name of a Recently heard row's Heard cell: the words heard, then the Fix a word
 * button that Voice custom words (on by default) adds to every spoken row. A typed row, or one read
 * with custom words switched off, has the words alone.
 */
export function heardCellName(text: string): RegExp {
  return new RegExp("^" + text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "( Fix a word)?$");
}

/** The sections of Settings > Voice > Names & routing, by the names an operator reads. */
export type NamesAndRoutingSection = "Routing" | "Addressable names" | "Custom words" | "Decision model";

/**
 * Names & routing shows one section at a time and opens on Routing. Open the Names & routing tab
 * (loading the page first when a base URL is given), then select a section by its visible name
 * and wait until it says it is selected.
 */
export async function openNamesAndRoutingSection(page: Page, name: NamesAndRoutingSection, baseURL?: string): Promise<void> {
  await openVoiceTab(page, "Names & routing", baseURL);
  const tab = page.getByRole("tablist", { name: "Names & routing sections" }).getByRole("tab", { name, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}

/** The sections of Settings > Voice > Spoken replies, by the names an operator reads. */
export type SpokenRepliesSection = "Playback" | "Answers" | "Announcements" | "Inbox replies" | "Names & captions";

/**
 * Spoken replies shows one section at a time and opens on Playback. Open the Spoken replies tab
 * (loading the page first when a base URL is given), then select a section by its visible name
 * and wait until it says it is selected.
 */
export async function openSpokenRepliesSection(page: Page, name: SpokenRepliesSection, baseURL?: string): Promise<void> {
  await openVoiceTab(page, "Spoken replies", baseURL);
  const tab = page.getByRole("tablist", { name: "Spoken replies sections" }).getByRole("tab", { name, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}

/**
 * Download the Mission Control voices from Spoken replies > Playback, then wait until
 * Announcements says each speaker uses its own downloaded voice. Leaves Announcements open.
 */
export async function downloadSpeakerVoices(page: Page): Promise<void> {
  const replies = page.getByRole("region", { name: "Spoken replies" });
  await openSpokenRepliesSection(page, "Playback");
  await replies.getByRole("button", { name: /^Download/ }).click();
  await openSpokenRepliesSection(page, "Announcements");
  await expect(replies).toContainText("Each session and resident speaks in its own Mission Control voice.", { timeout: 30_000 });
}
