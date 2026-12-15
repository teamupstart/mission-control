import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AchievementsView } from "../src/shared/achievements.ts";

// The Career track and Settings > Achievements as markup: the header count, the track, the next
// stop, the ladders and groups, the `?item=` target, the off state, and the settings rows during
// the preview. Whether a click reaches them and they update live is `e2e/specs/achievements-page.spec.ts`.

// A fake `localStorage` and a fetch that answers the achievements view, installed BEFORE the
// modules below load: `uiConfig.ts` seeds itself from the cache at import.
const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
});
const NOW = Date.now();
const VIEW: AchievementsView = {
  enabled: true,
  level: 1,
  unlocks: [
    { key: "first-ship", unlockedAt: NOW - 86_400_000, source: "backfill" },
    { key: "prs-shipped:1", unlockedAt: NOW - 86_400_000, source: "backfill" },
    { key: "prs-shipped:10", unlockedAt: NOW - 86_400_000, source: "backfill" },
    { key: "first-chat", unlockedAt: NOW - 1000, source: "live" },
  ],
  ladders: { "prs-shipped": 37 },
  batches: [],
  firstEnabledAt: NOW - 86_400_000,
  tourActive: false,
  awayDigestWaiting: false,
};
Object.defineProperty(globalThis, "fetch", {
  configurable: true,
  value: async (input: string | URL | Request) =>
    new Response(JSON.stringify(String(input).includes("/api/achievements") ? VIEW : { ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
});

const { AchievementsPage } = await import("../src/web/achievements/AchievementsPage.tsx");
const { AchievementsSettingsPanel, achievementsSwitchShown } = await import("../src/web/components/AchievementsSettingsPanel.tsx");
const { loadAchievements, syncAchievements } = await import("../src/web/achievements/store.ts");
const { FeatureFlagsContext } = await import("../src/web/useFeatureFlag.ts");
const { updateUiConfig } = await import("../src/web/lib/uiConfig.ts");

const FLAGS = { enableAll: false, overrides: { achievements: true, voice: false } };

function page(item?: string): string {
  return renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: FLAGS },
    createElement(AchievementsPage, item ? { item } : {})));
}

syncAchievements(true);
await loadAchievements();

test("the page leads with your level, the track and the next stop", () => {
  const html = page();
  assert.match(html, /<p class="workflow-eyebrow achievements-eyebrow">Achievements<\/p><h2>Your track<\/h2>/);
  // The count is over what is on offer (First pipeline hidden): 40 one-offs and 42 tiers.
  assert.match(html, /Level 1 of 5 · 4 of 82 earned\. Kept on this machine only\./);
  assert.match(html, /<div class="level-track" style="--level-count:6"><div class="level-rail"/);
  assert.match(html, /<ol class="level-stations" aria-label="Level track">/);
  assert.match(html, /<li class="level-station is-current" aria-current="step">/);
  assert.match(html, /Levels 1 to 4 follow Steve Yegge&#x27;s levels 5 to 8, the levels about coding agents, and level 5 goes beyond them\./);
  // Level 0 sits below Yegge's levels and Maestro beyond them; neither reads as a Yegge number.
  assert.match(html, /<span class="level-yegge">Below Yegge 5<\/span>/);
  assert.match(html, /<span class="level-yegge">Yegge 8<\/span><span class="level-yegge-line">Building your own orchestrator<\/span>/);
  assert.match(html, /Maestro<span class="sr-only">, ahead<\/span><\/span><span class="level-yegge">Beyond Yegge 8<\/span><span class="level-yegge-line">Conducting ensembles and residents by voice, across repositories<\/span>/);
  assert.doesNotMatch(html, /Yegge (level )?null/);
  assert.match(html, /<ul class="level-gates" aria-label="What Maestro needs">.*?Ensembles run · 5.*?All stations.*?Spoken messages · 500.*?Cross-repository ship/);
  // Next stop: Squad and its three gates, the ladder gate with progress toward its tier.
  assert.match(html, /<h3 id="next-stop-title">2 · Squad<\/h3>/);
  assert.match(html, /PRs shipped · 50/);
  assert.match(html, /13 more to reach 50/);
  assert.match(html, /37 of 50/);
});

test("ladders and groups list every offered achievement, locked or unlocked", () => {
  const html = page();
  assert.match(html, /<h3 id="achievement-group-ladders">Ladders<\/h3><span class="achievement-group-count">2 of 42 tiers<\/span>/);
  assert.match(html, /<h3 id="achievement-group-first-time">First time per task kind<\/h3><span class="achievement-group-count">2 of 7<\/span>/);
  assert.match(html, /<h3 id="achievement-group-discovery">Discovery<\/h3>/);
  assert.match(html, /<h3 id="achievement-group-craft">Craft<\/h3>/);
  // Unlocked: what you did, and when; live and moments ago reads Just now.
  assert.match(html, /id="achievement-first-chat" class="achievement-item"[^>]*>.*?A chat task was completed\..*?Just now/);
  // Backfilled: Before the enable day.
  assert.match(html, /id="achievement-first-ship" class="achievement-item is-gate"[^>]*>.*?◆ Level 1.*?Before /);
  // Locked: dashed, with its how-to.
  assert.match(html, /id="achievement-first-fix" class="achievement-item is-locked"[^>]*>.*?How: <\/span>Merge a pull request from a bugfix task\..*?Locked/);
  assert.doesNotMatch(html, /First pipeline/, "hidden while the pipeline integration is not offered");
  // The voice achievements say to turn Voice on while it is off.
  assert.match(html, /id="achievement-call-sign"[^>]*>.*?Turn on Voice addressing/);
  // ◆ follows each ladder tier a level needs.
  assert.match(html, /<span>50◆<\/span>/);
  assert.match(html, /<span>250◆<\/span>/);
});

test("the item a View link names is the target, and only that one", () => {
  const html = page("first-chat");
  assert.match(html, /id="achievement-first-chat" class="achievement-item is-target" aria-current="true"/);
  assert.equal(html.match(/aria-current="true"/g)?.length, 1);
  // A ladder tier targets its ladder's card.
  assert.match(page("prs-shipped:50"), /id="achievement-ladder-prs-shipped" class="ladder-card is-target" aria-current="true"/);
});

test("with achievements off the page shows its off state and a way back to Settings", async () => {
  await updateUiConfig({ achievementsEnabled: false });
  const html = page();
  assert.match(html, /Achievements are off\. Progress is still tracked on this machine\./);
  assert.match(html, /href="#\/settings\/achievements"/);
  assert.doesNotMatch(html, /Level track/);
  await updateUiConfig({ achievementsEnabled: true });
});

test("Settings > Achievements: the Show achievements switch, the chime row with Hear it, and where to find them", () => {
  assert.equal(achievementsSwitchShown(), true, "the flag is on by default, so its off switch is drawn");
  const html = renderToStaticMarkup(createElement(AchievementsSettingsPanel, { onNavigate: () => {} }));
  assert.match(html, /Goals to reach by using Mission Control, and your level from 0 to 5\./);
  // Copilot reads progress into its model turns, so the panel says only what holds for everyone.
  assert.match(html, /Achievement data is kept on this machine and is never sent through telemetry\./);
  assert.doesNotMatch(html, /never told about achievements/);
  assert.doesNotMatch(html, /stays on this machine/);
  // On by default, the off switch is the panel's own checkbox, checked until turned off.
  assert.match(html, /data-anchor="achievements\/show"/);
  assert.match(html, /<input type="checkbox"[^>]*aria-label="Show achievements"[^>]*>/);
  assert.match(html.match(/<input type="checkbox"[^>]*aria-label="Show achievements"[^>]*>/)![0], /checked=""/);
  assert.doesNotMatch(html, /Achievements is a preview\./);
  // The chime row, on by default, with its Hear it button.
  assert.match(html, /data-anchor="achievements\/chime"/);
  assert.match(html, /<input type="checkbox" aria-label="Play a chime when you unlock something"[^>]*checked=""/);
  assert.match(html, /<button type="button" class="btn btn-sm"[^>]*><span aria-hidden="true">♪ <\/span>Hear it<\/button>/);
  assert.match(html, /href="#\/achievements"/);
});
