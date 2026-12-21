import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { enableVoice } from "../fixtures/voice.ts";
import { openSpokenRepliesSection, openVoiceTab, type SpokenRepliesSection } from "../fixtures/voice-settings.ts";

// Settings > Voice > Spoken replies, arranged as the operator-selected "section tabs" design: a row
// of pill tabs under the Voice tabs (Playback, Answers, Announcements, Inbox replies, Names &
// captions) shows one section at a time with a line saying what it covers. A section whose preview
// is off is not offered, a row whose preview is off is not drawn, a search result opens the
// section that holds its control, and the strip wraps inside the narrowest window.

const EVIDENCE = process.env.MC_E2E_EVIDENCE ? artifactsDir("spoken-replies-sections") : null;

async function capture(page: Page, name: string): Promise<void> {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(page.locator(".tooltip")).toHaveCount(0);
  await page.locator(".voice-settings").screenshot({ path: join(EVIDENCE, `${name}.png`) });
}

async function setFlag(daemon: DaemonHandle, id: string, enabled: boolean): Promise<void> {
  const response = await fetch(daemon.baseURL + "/api/feature-flags", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "flag", id, enabled }),
  });
  if (!response.ok) throw new Error(`Could not set ${id}: ${response.status}`);
}

const SECTIONS: SpokenRepliesSection[] = ["Playback", "Answers", "Announcements", "Inbox replies", "Names & captions"];
const strip = (page: Page) => page.getByRole("tablist", { name: "Spoken replies sections" });
const section = (page: Page, name: SpokenRepliesSection) => strip(page).getByRole("tab", { name, exact: true });
const panel = (page: Page, name: SpokenRepliesSection) => page.getByRole("tabpanel", { name, exact: true });

/** What each section holds, by the names a person reads, with every preview on. */
const CONTROLS: Record<SpokenRepliesSection, (scope: Locator) => Locator[]> = {
  "Playback": scope => [scope.getByRole("checkbox", { name: "Speak replies aloud" }), scope.getByRole("combobox", { name: "Voice", exact: true }),
    scope.getByRole("button", { name: "Play sample" }), scope.getByRole("slider", { name: "Speech speed" }),
    scope.getByRole("checkbox", { name: "Mute spoken replies during calls" }), scope.getByRole("checkbox", { name: "Hold muted replies for after the call" })],
  "Answers": scope => [scope.getByRole("checkbox", { name: "Direct answers" }), scope.getByLabel("When to answer aloud"),
    scope.getByLabel("Addressed messages"), scope.getByLabel("Spoken answer length"), scope.getByRole("checkbox", { name: "Plan forms by voice" })],
  "Announcements": scope => [scope.getByRole("checkbox", { name: "Work started" }), scope.getByRole("checkbox", { name: "Completion acknowledgment" }),
    scope.getByRole("checkbox", { name: "Announce inbox questions" }), scope.getByRole("checkbox", { name: "Announce reports" }),
    scope.getByRole("checkbox", { name: "Private inbox announcements" })],
  "Inbox replies": scope => [scope.getByLabel("When to file"), scope.getByLabel("Which requests"), scope.getByLabel("Keep replies for (days)"),
    scope.getByText("Muted replies", { exact: true })],
  "Names & captions": scope => [scope.getByLabel("Your name"), scope.getByRole("checkbox", { name: "Always say the agent's call sign" }),
    scope.getByRole("checkbox", { name: "Say who you focused" }), scope.getByRole("checkbox", { name: "Speaker overlay" }),
    scope.getByRole("checkbox", { name: "Live captions" })],
};

async function enableAll(daemon: DaemonHandle): Promise<void> {
  await enableVoice(daemon);
  for (const id of ["voice-spoken-replies", "voice-inbox-replies", "voice-answer-length", "voice-speaker-overlay"]) await setFlag(daemon, id, true);
}

test("Spoken replies opens on Playback, and each section tab shows only its own controls with a line saying what it covers", async ({ dashboard: page, daemon }) => {
  await enableAll(daemon);
  await page.setViewportSize({ width: 1280, height: 1100 });
  await openVoiceTab(page, "Spoken replies", daemon.baseURL);
  await expect(strip(page).getByRole("tab")).toHaveText(SECTIONS);
  await expect(section(page, "Playback")).toHaveAttribute("aria-selected", "true");
  await capture(page, "desktop-playback");

  for (const name of SECTIONS) {
    await openSpokenRepliesSection(page, name);
    const open = panel(page, name);
    await expect(page.getByRole("region", { name: "Spoken replies" }).getByRole("tabpanel"), "one section is drawn at a time").toHaveCount(1);
    for (const control of CONTROLS[name](open)) await expect(control).toBeVisible();
    for (const other of SECTIONS.filter(entry => entry !== name)) {
      await expect(section(page, other)).toHaveAttribute("aria-selected", "false");
      for (const control of CONTROLS[other](page.getByRole("region", { name: "Spoken replies" }))) await expect(control).toHaveCount(0);
    }
    await expect(open).toHaveAccessibleDescription(/\.$/);
    await capture(page, "desktop-section-" + name.toLowerCase().replace(/[^a-z]+/g, "-"));
  }
  await openSpokenRepliesSection(page, "Answers");
  await expect(panel(page, "Answers")).toHaveAccessibleDescription("When the session or resident you asked answers aloud, and answering forms by voice.");
  await expect(panel(page, "Answers").getByRole("heading", { name: "Answering by voice", level: 4 })).toBeVisible();
  await expect(panel(page, "Answers").getByLabel("When to answer aloud")).toHaveAccessibleDescription(/Only when you ask for a spoken answer/);
  await capture(page, "desktop-answers");
  await openSpokenRepliesSection(page, "Announcements");
  await expect(panel(page, "Announcements").getByRole("heading", { name: "Your task", level: 4 })).toBeVisible();
  await expect(panel(page, "Announcements").getByRole("heading", { name: "New inbox items", level: 4 })).toBeVisible();
  await capture(page, "desktop-announcements");

  // A choice made in one section is still there after visiting another.
  await openSpokenRepliesSection(page, "Answers");
  await panel(page, "Answers").getByRole("checkbox", { name: "Plan forms by voice" }).uncheck();
  await openSpokenRepliesSection(page, "Playback");
  await openSpokenRepliesSection(page, "Answers");
  await expect(panel(page, "Answers").getByRole("checkbox", { name: "Plan forms by voice" })).not.toBeChecked();
});

test("arrow keys move between the section tabs and wrap, without moving the Voice tabs", async ({ dashboard: page, daemon }) => {
  await enableAll(daemon);
  await openVoiceTab(page, "Spoken replies", daemon.baseURL);
  const playback = section(page, "Playback");
  await playback.focus();
  await playback.press("ArrowRight");
  await expect(section(page, "Answers")).toBeFocused();
  await expect(section(page, "Answers")).toHaveAttribute("aria-selected", "true");
  await expect(section(page, "Playback")).toHaveAttribute("tabindex", "-1");
  await section(page, "Answers").press("ArrowLeft");
  await section(page, "Playback").press("ArrowLeft");
  await expect(section(page, "Names & captions")).toBeFocused();
  await expect(panel(page, "Names & captions")).toBeVisible();
  await section(page, "Names & captions").press("ArrowRight");
  await expect(section(page, "Playback")).toBeFocused();
  await expect(page.getByRole("tablist", { name: "Voice settings" }).getByRole("tab", { name: "Spoken replies" })).toHaveAttribute("aria-selected", "true");
});

test("a section or row whose preview is off is not offered, and appears when the preview turns on", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  // These previews are on by default, so each state is set explicitly.
  await setFlag(daemon, "voice-spoken-replies", true);
  await setFlag(daemon, "voice-inbox-replies", false);
  await setFlag(daemon, "voice-answer-length", false);
  await page.setViewportSize({ width: 1280, height: 1000 });
  await openSpokenRepliesSection(page, "Answers", daemon.baseURL);
  // Voice replies in the inbox is off: no Inbox replies section. Spoken answer length is off: no length row.
  await expect(strip(page).getByRole("tab")).toHaveText(["Playback", "Answers", "Announcements", "Names & captions"]);
  await expect(panel(page, "Answers").getByLabel("When to answer aloud")).toBeVisible();
  await expect(page.getByLabel("Spoken answer length")).toHaveCount(0);
  await capture(page, "desktop-answers-previews-off");

  await setFlag(daemon, "voice-answer-length", true);
  await expect(panel(page, "Answers").getByLabel("Spoken answer length")).toBeVisible();
  await setFlag(daemon, "voice-inbox-replies", true);
  await expect(strip(page).getByRole("tab")).toHaveText(SECTIONS);
  await openSpokenRepliesSection(page, "Inbox replies");
  await expect(panel(page, "Inbox replies").getByLabel("When to file")).toHaveValue("unspoken");

  // The open section's preview turning off returns the strip to Playback.
  await setFlag(daemon, "voice-inbox-replies", false);
  await expect(section(page, "Inbox replies")).toHaveCount(0);
  await expect(section(page, "Playback")).toHaveAttribute("aria-selected", "true");

  // Without Spoken inbox announcements, only what works without it is offered.
  await setFlag(daemon, "voice-spoken-replies", false);
  await expect(strip(page).getByRole("tab")).toHaveText(["Playback", "Answers", "Names & captions"]);
  await expect(page.getByRole("checkbox", { name: "Hold muted replies for after the call" })).toBeDisabled();
  await expect(page.getByRole("checkbox", { name: "Mute spoken replies during calls" })).toBeEnabled();
  await openSpokenRepliesSection(page, "Answers");
  await expect(page.getByRole("checkbox", { name: "Direct answers" })).toHaveCount(0);
  await expect(panel(page, "Answers").getByRole("checkbox", { name: "Plan forms by voice" })).toBeChecked();
});

test("a settings search result opens the Spoken replies section that holds its control and flashes it", async ({ dashboard: page, daemon }) => {
  await enableAll(daemon);
  await page.goto(daemon.baseURL + "/#/settings/voice");
  const search = async (query: string, option: RegExp) => {
    await page.keyboard.press("Meta+k");
    await page.getByRole("combobox", { name: "Search everything" }).fill(query);
    await page.getByRole("option", { name: option }).click();
  };
  await search("Say who you focused", /^Say who you focused, setting/);
  await expect(section(page, "Names & captions")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('[data-anchor="voice/focus-spoken"]')).toHaveClass(/settings-flash/);
  await search("Speech speed", /^Speech speed, setting/);
  await expect(section(page, "Playback")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('[data-anchor="voice/speech-speed"]')).toHaveClass(/settings-flash/);
  await search("Plan forms by voice", /^Plan forms by voice, setting/);
  await expect(section(page, "Answers")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('[data-anchor="voice/plan-forms"]')).toHaveClass(/settings-flash/);
  // The tab's own result keeps the section that is open.
  await page.keyboard.press("Meta+k");
  await page.getByRole("combobox", { name: "Search everything" }).fill("answer aloud");
  await page.getByRole("option", { name: /^Spoken replies, setting/ }).click();
  await expect(page.locator('[data-anchor="voice/spoken-replies"]')).toHaveClass(/settings-flash/);
  await expect(section(page, "Answers")).toHaveAttribute("aria-selected", "true");
});

test("in the narrowest window the section tabs wrap inside the pane and every row fits", async ({ dashboard: page, daemon }) => {
  await enableAll(daemon);
  await page.setViewportSize({ width: 720, height: 1100 });
  await openVoiceTab(page, "Spoken replies", daemon.baseURL);
  const region = page.getByRole("region", { name: "Spoken replies" });
  const fits = async (name: SpokenRepliesSection) => {
    const box = (await region.boundingBox())!;
    for (const pill of await strip(page).getByRole("tab").all()) {
      const rect = (await pill.boundingBox())!;
      expect(rect.x, "a section tab starts inside the pane").toBeGreaterThanOrEqual(box.x - 0.5);
      expect(rect.x + rect.width, "a section tab ends inside the pane").toBeLessThanOrEqual(box.x + box.width + 0.5);
    }
    const overflow = await region.evaluate(node => node.scrollWidth - node.clientWidth);
    expect(overflow, `${name} does not scroll sideways`).toBeLessThanOrEqual(0);
    for (const row of await panel(page, name).locator(".kb-row").all()) {
      const rect = (await row.boundingBox())!;
      expect(rect.x + rect.width, `${name}: a row ends inside the pane`).toBeLessThanOrEqual(box.x + box.width + 0.5);
      for (const control of await row.locator("select, input, button").all()) {
        if (!await control.isVisible()) continue;
        const inner = (await control.boundingBox())!;
        expect(inner.x + inner.width, `${name}: a control ends inside its row`).toBeLessThanOrEqual(rect.x + rect.width + 0.5);
      }
    }
  };
  for (const name of SECTIONS) {
    await openSpokenRepliesSection(page, name);
    await fits(name);
  }
  await openSpokenRepliesSection(page, "Playback");
  await capture(page, "narrow-playback");
  await openSpokenRepliesSection(page, "Inbox replies");
  await capture(page, "narrow-inbox-replies");
  await setFlag(daemon, "voice-answer-length", false);
  await setFlag(daemon, "voice-inbox-replies", false);
  await expect(section(page, "Inbox replies")).toHaveCount(0);
  await openSpokenRepliesSection(page, "Answers");
  await expect(page.getByLabel("Spoken answer length")).toHaveCount(0);
  await fits("Answers");
  await capture(page, "narrow-answers-previews-off");
});

test("leaving and returning to Spoken replies keeps the section you chose, and does not replay an old search jump", async ({ dashboard: page, daemon }) => {
  await enableAll(daemon);
  await page.goto(daemon.baseURL + "/#/settings/voice");
  await page.keyboard.press("Meta+k");
  await page.getByRole("combobox", { name: "Search everything" }).fill("Plan forms by voice");
  await page.getByRole("option", { name: /^Plan forms by voice, setting/ }).click();
  await expect(section(page, "Answers")).toHaveAttribute("aria-selected", "true");

  // A section chosen after the jump survives a visit to another Voice tab.
  await openSpokenRepliesSection(page, "Names & captions");
  await openVoiceTab(page, "Listening");
  await openVoiceTab(page, "Spoken replies");
  await expect(section(page, "Names & captions"), "the old search result is not replayed").toHaveAttribute("aria-selected", "true");
  await expect(page.locator('[data-anchor="voice/plan-forms"]')).toHaveCount(0);

  // A new search still opens the section that holds its control.
  await page.keyboard.press("Meta+k");
  await page.getByRole("combobox", { name: "Search everything" }).fill("speech speed");
  await page.getByRole("option", { name: /^Speech speed, setting/ }).click();
  await expect(section(page, "Playback")).toHaveAttribute("aria-selected", "true");
});

test("before the voices are downloaded, Announcements says so and links to the download in Playback", async ({ dashboard: page, daemon }) => {
  await enableAll(daemon);
  await openSpokenRepliesSection(page, "Announcements", daemon.baseURL);
  const announcements = panel(page, "Announcements");
  await expect(announcements).toContainText("stay silent until they are downloaded");
  await announcements.getByRole("button", { name: "Download them in Playback" }).click();
  await expect(section(page, "Playback")).toHaveAttribute("aria-selected", "true");
  await expect(panel(page, "Playback").getByRole("button", { name: /^Download/ })).toBeVisible();
});
