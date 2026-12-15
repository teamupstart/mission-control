import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement, type ContextType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FEATURE_FLAGS_DEFAULTS } from "../src/shared/feature-flags.ts";
import { VOICE_CONFIG_DEFAULTS, voiceStateOff, type VoiceState } from "../src/shared/voice.ts";
import { VOICE_CUSTOM_WORDS_FLAG } from "../src/shared/voice-custom-words.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import { NamesAndRouting } from "../src/web/components/NamesAndRouting.tsx";
import {
  NAMES_AND_ROUTING_SECTIONS,
  namesAndRoutingSectionForAnchor,
  voiceTabForAnchor,
} from "../src/web/lib/voice-settings-tabs.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import type { VoiceConfigState, VoiceDecisionKeyState } from "../src/web/useVoiceConfig.ts";

// Settings > Voice > Names & routing shows one section at a time from its own row of section pills.
// These checks hold the arrangement to the registry: every control is drawn in exactly the section
// a deep link opens, flags remove gated sections, badges stay aria-hidden, and nothing is lost.

const ALL_ON = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [VOICE_CUSTOM_WORDS_FLAG]: true } };
const CUSTOM_WORDS_OFF = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [VOICE_CUSTOM_WORDS_FLAG]: false } };

const baseState = {
  config: VOICE_CONFIG_DEFAULTS,
  error: null,
  update: async () => true,
  confirmedDecisionProvider: undefined,
  pendingDecisionProvider: undefined,
  keyReportVersion: "",
  observeProvider: () => true,
  clock: { observe: () => {} },
} as unknown as VoiceConfigState;

const baseKeys: VoiceDecisionKeyState = {
  report: {
    snapshotOrder: 1,
    serverTime: 1,
    provider: "openai",
    selection: null,
    providerRevision: "rev-1",
    keyRevisions: { openai: "k-1", jev: "k-2" },
    keys: { openai: { source: "settings" }, jev: { source: null } },
  },
  busy: false,
  error: null,
  save: async () => "confirmed",
  remove: async () => "confirmed",
};

function entry(key: string, name: string, kind: SpokenName["kind"], state: SpokenName["state"]): SpokenName {
  return { key, name, kind, taskId: null, sessionId: null, role: `${name} role`, colorId: null, agent: "claude", state };
}

function render({
  flags = ALL_ON,
  anchor = null,
  voice = voiceStateOff(),
  keys = baseKeys,
  state = baseState,
}: {
  flags?: ContextType<typeof FeatureFlagsContext>;
  anchor?: string | null;
  voice?: VoiceState;
  keys?: VoiceDecisionKeyState;
  state?: VoiceConfigState;
} = {}): string {
  const section = (anchor && namesAndRoutingSectionForAnchor(anchor)) || undefined;
  return renderToStaticMarkup(
    createElement(
      FeatureFlagsContext.Provider,
      { value: flags },
      createElement(NamesAndRouting, { state, keys, voice, section }),
    ),
  );
}

const tabLabels = (html: string) =>
  Array.from(html.matchAll(/role="tab"[^>]*><span>([^<]+)<\/span>/g), (match) => match[1]);
const selectedTab = (html: string) =>
  html.match(/role="tab" aria-selected="true"[^>]*><span>([^<]+)<\/span>/)?.[1];
const panel = (html: string) => html.slice(html.indexOf('role="tabpanel"'));

test("each anchor drawn in Names & routing belongs to exactly one section of the tab", () => {
  const sources = [
    readFileSync("src/web/components/NamesAndRouting.tsx", "utf8"),
    readFileSync("src/web/components/VoiceCustomWords.tsx", "utf8"),
  ];
  const drawn = sources.flatMap((source) =>
    Array.from(source.matchAll(/data-anchor[=:]\s*\{?[`"](voice\/[a-z-]+)(\$\{[^}]+\})?[`"]/g), (match) =>
      match[2] ? null : match[1]!,
    ).filter((anchor): anchor is string => anchor !== null),
  );
  assert.ok(drawn.length >= 6, `the scan found the section anchors: ${drawn.join(", ")}`);
  for (const anchor of [...drawn, "voice/key-openai", "voice/key-jev"]) {
    assert.ok(namesAndRoutingSectionForAnchor(anchor), `${anchor} is drawn but no section claims it`);
  }
  const claimed = NAMES_AND_ROUTING_SECTIONS.flatMap((section) => [...section.anchors]);
  assert.equal(new Set(claimed).size, claimed.length, "no anchor is claimed by two sections");
  for (const anchor of claimed) {
    assert.equal(voiceTabForAnchor(anchor), "routing", `${anchor} lives on the Names & routing tab`);
    const destination = panel(render({ flags: ALL_ON, anchor }));
    assert.ok(destination.includes(`data-anchor="${anchor}"`), `${anchor} is missing from the section its jump opens`);
  }
  assert.equal(namesAndRoutingSectionForAnchor("voice/mode"), null);
});

test("opens on Routing with separated Unclear requests and Voice focus commands, and hides Custom words when its flag is off", () => {
  const html = render();
  assert.deepEqual(tabLabels(html), ["Routing", "Addressable names", "Custom words", "Decision model"]);
  assert.equal(selectedTab(html), "Routing");
  assert.match(html, /role="tablist" aria-label="Names &amp; routing sections"/);
  assert.match(panel(html), /^role="tabpanel" id="names-routing-panel-routing" aria-labelledby="names-routing-tab-routing"/);

  const open = panel(html);
  assert.ok(open.includes("Unclear requests"));
  assert.ok(open.includes("When unsure"));
  assert.ok(open.includes("Configure model &amp; keys"));
  assert.ok(open.includes("Voice focus commands"));
  assert.ok(open.includes("Bring Mission Control forward"));
  assert.ok(!open.includes("Provider API keys"), "Decision model keys live in their own section");
  assert.ok(!open.includes("Who you can address"), "Roster lives in its own section");

  const off = render({ flags: CUSTOM_WORDS_OFF });
  assert.deepEqual(tabLabels(off), ["Routing", "Addressable names", "Decision model"]);
  const jumpHidden = render({ flags: CUSTOM_WORDS_OFF, anchor: "voice/custom-words" });
  assert.equal(selectedTab(jumpHidden), "Routing", "an unavailable section falls back to Routing");
});

test("every control is drawn in the section a deep link to it opens", () => {
  const cases: [string, string, string[]][] = [
    ["voice/when-unsure", "Routing", ["Unclear requests", "When unsure", "Configure model &amp; keys", "Voice focus commands", "Bring Mission Control forward"]],
    ["voice/focus-bring-forward", "Routing", ["Unclear requests", "Voice focus commands", "Bring Mission Control forward"]],
    ["voice/roster", "Addressable names", ["Who you can address"]],
    ["voice/custom-words", "Custom words", ["Custom words", "Add word", "Import or export", "Try a word"]],
    ["voice/faster-routing", "Decision model", ["Using OpenAI Decisions.", "Provider selection", "Decision model", "Provider API keys", "OpenAI Decisions key", "Jev key"]],
    ["voice/decision-provider", "Decision model", ["Provider selection", "Decision model", "Provider API keys"]],
    ["voice/key-openai", "Decision model", ["OpenAI Decisions key", "Saved on this Mac"]],
    ["voice/key-jev", "Decision model", ["Jev key", "Not set"]],
  ];
  for (const [anchor, tab, labels] of cases) {
    const html = render({ flags: ALL_ON, anchor });
    assert.equal(selectedTab(html), tab, `${anchor} opens ${tab}`);
    assert.ok(panel(html).includes(`data-anchor="${anchor}"`), `${anchor} is drawn in ${tab}`);
    for (const label of labels) assert.ok(panel(html).includes(label), `${tab} shows ${label}`);
  }
});

test("pill badges reflect roster warnings, custom word count, and active provider while staying aria-hidden", () => {
  const voice: VoiceState = {
    ...voiceStateOff(),
    roster: [
      entry("resident:a", "Sidekick", "resident", "running"),
      entry("task:1", "Steve", "session", "running"),
      entry("task:2", "Steeve", "session", "running"),
    ],
  };
  const state = {
    ...baseState,
    config: { ...VOICE_CONFIG_DEFAULTS, customWords: [{ word: "MySQL", heardAs: ["my sequel"], boost: "strong" as const }] },
  } as VoiceConfigState;
  const html = render({ voice, state, keys: baseKeys });
  assert.match(html, /voice-section-badge is-warn" aria-hidden="true">3 · 2 warn</);
  assert.match(html, /voice-section-badge is-neutral" aria-hidden="true">1</);
  assert.match(html, /voice-section-badge is-ok" aria-hidden="true">OpenAI</);

  const optInKeys: VoiceDecisionKeyState = {
    ...baseKeys,
    report: {
      snapshotOrder: 2,
      serverTime: 2,
      provider: null,
      routingOptInRequired: true,
      selection: null,
      providerRevision: "rev-2",
      keyRevisions: { openai: "k-1", jev: "k-2" },
      keys: { openai: { source: null }, jev: { source: null } },
    },
  };
  const optInHtml = render({ keys: optInKeys });
  assert.match(optInHtml, /voice-section-badge is-warn" aria-hidden="true">Opt in</);
  assert.ok(panel(optInHtml).includes("Model routing is off until you allow it."));

  const noKeyKeys: VoiceDecisionKeyState = {
    ...baseKeys,
    report: {
      snapshotOrder: 3,
      serverTime: 3,
      provider: null,
      selection: null,
      providerRevision: "rev-3",
      keyRevisions: { openai: "k-1", jev: "k-2" },
      keys: { openai: { source: null }, jev: { source: null } },
    },
  };
  const noKeyHtml = render({ keys: noKeyKeys });
  assert.match(noKeyHtml, /voice-section-badge is-neutral" aria-hidden="true">Not set</);
  assert.ok(panel(noKeyHtml).includes("Codex"), "Routing summary accounts for Codex when no key provider is set");
  assert.ok(panel(noKeyHtml).includes("Unresolved sentences fall back to Show."));

  const offKeys: VoiceDecisionKeyState = {
    ...noKeyKeys,
    report: { ...noKeyKeys.report!, selection: "off" },
  };
  const offHtml = render({ keys: offKeys });
  assert.match(offHtml, /voice-section-badge is-neutral" aria-hidden="true">Off</);
  assert.ok(panel(offHtml).includes("Decision model is Off."));
  assert.ok(panel(offHtml).includes("Codex"), "Routing summary accounts for Codex when provider is Off");

  const unavailableKeys: VoiceDecisionKeyState = {
    ...noKeyKeys,
    report: { ...noKeyKeys.report!, savedKeysUnavailable: true },
  };
  const unavailableHtml = render({ keys: unavailableKeys });
  assert.match(unavailableHtml, /voice-section-badge is-warn" aria-hidden="true">Unavailable</);
  assert.ok(panel(unavailableHtml).includes("Saved key status unavailable."));
  assert.ok(panel(unavailableHtml).includes("Codex"));

  const rosterHtml = render({ voice, anchor: "voice/roster" });
  assert.ok(panel(rosterHtml).includes("Every running session has a spoken name"));
});

test("each section carries a one-line description and the decision model select is described", () => {
  for (const section of NAMES_AND_ROUTING_SECTIONS) {
    assert.match(section.description, /\.$/, `${section.id} has a one-line description`);
  }
  const model = render({ anchor: "voice/decision-provider" });
  assert.match(model, /aria-describedby="names-routing-section-desc"/);
  assert.match(model, /<select id="voice-decision-provider"[^>]*aria-describedby="voice-decision-provider-desc[ "]/);
});
