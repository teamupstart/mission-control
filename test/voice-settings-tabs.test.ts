import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { ALL_SETTINGS_CONTROLS } from "../src/shared/settings-controls.ts";
import { VOICE_SETTINGS_TABS, voiceTabForAnchor } from "../src/web/lib/voice-settings-tabs.ts";
import { VoiceSettingsPanel } from "../src/web/components/VoiceSettingsPanel.tsx";
import type { VoiceConfigState } from "../src/web/useVoiceConfig.ts";
import { FEATURE_FLAGS_DEFAULTS } from "../src/shared/feature-flags.ts";
import { VOICE_CONVERSATION_FLAG, VOICE_CALL_POLL_RETRY, VOICE_CONFIG_DEFAULTS, voiceStateOff, type VoiceCapability, type VoiceConfig, type VoiceState } from "../src/shared/voice.ts";
import { VOICE_ANSWER_LENGTH_FLAG, VOICE_SPOKEN_REPLIES_FLAG } from "../src/shared/voice-announcements.ts";
import { VOICE_INBOX_REPLIES_FLAG } from "../src/shared/voice-replies.ts";
import { VOICE_CUSTOM_WORDS_FLAG } from "../src/shared/voice-custom-words.ts";
import { VOICE_WAKE_WORD_FLAG } from "../src/shared/voice-wake-word.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";

/** The status line sits above the tabs, so it is the one Voice anchor no tab holds. */
const ABOVE_TABS = new Set(["voice/mode"]);

const VOICE_SOURCES = [
  "src/web/components/VoiceSettingsPanel.tsx",
  "src/web/components/NamesAndRouting.tsx",
  "src/web/components/VoiceCustomWords.tsx",
  "src/web/components/SpokenReplies.tsx",
  "src/web/components/VoiceCardPlacement.tsx",
  "src/web/components/VoiceIndicators.tsx",
  "src/web/components/RecentlyHeard.tsx",
  "src/web/components/VoiceWakeWordRow.tsx",
];

test("every searchable Voice setting lives on exactly one tab", () => {
  const anchors = ALL_SETTINGS_CONTROLS.filter((control) => control.category === "voice").map((control) => control.anchor);
  assert.ok(anchors.length > 10, "the registry lists the Voice controls");
  for (const anchor of anchors) {
    if (ABOVE_TABS.has(anchor)) continue;
    assert.ok(voiceTabForAnchor(anchor), `${anchor} has no Voice tab, so a search result for it would land on a hidden control`);
  }
  const all = VOICE_SETTINGS_TABS.flatMap((tab) => [...tab.anchors]);
  assert.equal(new Set(all).size, all.length, "no anchor is claimed by two tabs");
});

test("every anchor the Voice panel renders resolves to a tab", () => {
  const rendered = VOICE_SOURCES.flatMap((path) =>
    Array.from(readFileSync(path, "utf8").matchAll(/data-anchor[=:]\s*\{?[`"](voice\/[a-z-]+)(\$\{[^}]+\})?[`"]/g), (match) =>
      match[2] ? null : match[1]!)).filter((anchor): anchor is string => anchor !== null);
  assert.ok(rendered.length > 10, "the scan found the panel's anchors");
  for (const anchor of rendered) {
    if (ABOVE_TABS.has(anchor)) continue;
    assert.ok(voiceTabForAnchor(anchor), `${anchor} is rendered but no tab claims it`);
  }
  assert.equal(voiceTabForAnchor("voice/key-openai"), "routing");
  assert.equal(voiceTabForAnchor("voice/key-jev"), "routing");
});

test("anchors outside the Voice tabs resolve to no tab", () => {
  assert.equal(voiceTabForAnchor("voice/mode"), null);
  assert.equal(voiceTabForAnchor("storage/backups"), null);
  assert.equal(voiceTabForAnchor("voice/nonexistent"), null);
});

const state = {
  config: null,
  error: null,
  update: async () => true,
  confirmedDecisionProvider: undefined,
  pendingDecisionProvider: undefined,
  keyReportVersion: "",
  observeProvider: () => true,
  clock: { observe: () => {} },
} as unknown as VoiceConfigState;

function render(
  jumpAnchor: string | null,
  jumpRequestId: number | null,
  flags = FEATURE_FLAGS_DEFAULTS,
  { config = null, voice = null }: { config?: VoiceConfig | null; voice?: VoiceState | null } = {},
): string {
  return renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: flags },
    createElement(VoiceSettingsPanel, { state: { ...state, config }, voice, onNavigate: () => {}, jumpAnchor, jumpRequestId })));
}

function renderAutoMute(config: VoiceConfig | null, detection?: VoiceCapability) {
  const voice = detection ? { ...voiceStateOff(), capabilities: { "call-detection": detection } } : null;
  const html = render(null, null, FEATURE_FLAGS_DEFAULTS, { config, voice });
  const row = html.match(/data-anchor="voice\/auto-mute"[\s\S]*?(?=data-anchor=)/)?.[0];
  assert.ok(row, "the Auto-mute on calls row is rendered");
  const input = row.match(/<input\b[^>]*type="checkbox"[^>]*>/)?.[0];
  assert.ok(input, "the auto-mute checkbox is rendered");
  return { row, checked: input.includes(' checked=""'), disabled: input.includes(' disabled=""') };
}

/** Preview-gated controls render too, so a jump to any of them is checked against its panel. */
const PREVIEWS_ON = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [VOICE_SPOKEN_REPLIES_FLAG]: true, [VOICE_INBOX_REPLIES_FLAG]: true, [VOICE_ANSWER_LENGTH_FLAG]: true,
  [VOICE_CONVERSATION_FLAG]: true, [VOICE_CUSTOM_WORDS_FLAG]: true, [VOICE_WAKE_WORD_FLAG]: true } };

test("the panel opens on Listening, with the status line above the tabs", () => {
  const html = render(null, null);
  assert.match(html, /aria-label="Voice mode"[\s\S]*role="tablist" aria-label="Voice settings"/);
  assert.match(html, /id="voice-tab-listening"[^>]*aria-selected="true"/);
  for (const label of ["Listening mode", "Input device", "Mute hotkey", "Auto-mute on calls", "End-of-speech delay", "Cancel window"]) {
    assert.ok(html.includes(label), `Listening shows ${label}`);
  }
  assert.ok(!html.includes("Plan forms by voice"), "other tabs are not rendered");
  assert.deepEqual(
    Array.from(html.matchAll(/role="tab"[^>]*>([^<]+)</g), (match) => match[1]),
    ["Listening", "Names &amp; routing", "Spoken replies", "On screen", "Recently heard"],
  );
});

test("Auto-mute on calls waits for the saved configuration before accepting edits", () => {
  assert.equal(renderAutoMute(null, { available: true, reason: null }).disabled, true);
});

test("Auto-mute on calls exposes the saved preference and explains detection in both listening modes", () => {
  const cases = [
    { detection: undefined, canEnable: true, reason: null },
    { detection: { available: true, reason: null }, canEnable: true, reason: null },
    { detection: { available: false, reason: VOICE_CALL_POLL_RETRY + "CoreAudio busy." }, canEnable: true, reason: "CoreAudio busy." },
    { detection: { available: false, reason: "CoreAudio input query failed." }, canEnable: true, reason: "CoreAudio input query failed." },
    { detection: { available: false, reason: "Call detection requires macOS 14.2 or later." }, canEnable: false, reason: "Call detection requires macOS 14.2 or later." },
    { detection: { available: false, reason: null }, canEnable: false, reason: "Call detection is unavailable." },
  ];
  for (const listeningMode of ["always-on", "push-to-talk"] as const) {
    for (const { detection, canEnable, reason } of cases) {
      const context = `${listeningMode}, ${JSON.stringify(detection)}`;
      const config = { ...VOICE_CONFIG_DEFAULTS, listeningMode, autoMuteDuringCalls: true };
      const on = renderAutoMute(config, detection);
      const off = renderAutoMute({ ...config, autoMuteDuringCalls: false }, detection);
      assert.equal(on.checked, true, context);
      assert.equal(on.disabled, false, context);
      assert.equal(off.checked, false, context);
      assert.equal(off.disabled, !canEnable, context);
      assert.match(on.row, /Applies to Always-on listening\. Push-to-talk still works during calls\./, context);
      if (reason) assert.ok(on.row.includes(reason), context);
    }
  }
});

test("a deep link shows its tab in the same render", () => {
  const cases: [string, string, string][] = [
    ["voice/plan-forms", "replies", "Plan forms by voice"],
    ["voice/when-unsure", "routing", "When routing is unsure"],
    ["voice/indicators", "screen", "In the window"],
    ["voice/heard", "heard", "Recently heard utterances"],
  ];
  for (const [anchor, tab, text] of cases) {
    const html = render(anchor, 7);
    assert.match(html, new RegExp(`id="voice-tab-${tab}"[^>]*aria-selected="true"`), anchor);
    assert.ok(html.includes(text), `${anchor} renders ${text}`);
  }
  assert.match(render("voice/mode", 8), /id="voice-tab-listening"[^>]*aria-selected="true"/, "the status line keeps the current tab");
});

test("a jump to each Voice anchor selects the tab whose panel renders that control", () => {
  // The registry and the panel can drift apart: a control moved to another tab without updating
  // the registry would still be rendered somewhere and still resolve to a tab, yet a search
  // result would open the wrong tab and find nothing. Render every anchor through its own jump.
  const registered = ALL_SETTINGS_CONTROLS.filter((control) => control.category === "voice").map((control) => control.anchor);
  const anchors = new Set([...registered, ...VOICE_SETTINGS_TABS.flatMap((tab) => [...tab.anchors])]);
  let checked = 0;
  for (const anchor of anchors) {
    if (ABOVE_TABS.has(anchor)) continue;
    const tab = voiceTabForAnchor(anchor)!;
    const html = render(anchor, 11, PREVIEWS_ON);
    assert.match(html, new RegExp(`id="voice-tab-${tab}"[^>]*aria-selected="true"`), `${anchor} selects ${tab}`);
    const panel = html.slice(html.indexOf('role="tabpanel"'));
    assert.ok(panel.includes(`id="voice-tabpanel-${tab}"`), `${anchor}: the open panel is ${tab}`);
    assert.ok(panel.includes(`data-anchor="${anchor}"`), `${anchor} is not rendered on the ${tab} tab its jump opens`);
    checked++;
  }
  assert.ok(checked >= 18, `checked ${checked} anchors`);
});
