import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FEATURE_FLAGS_DEFAULTS, type FeatureFlagsConfig } from "../src/shared/feature-flags.ts";
import {
  VOICE_CONFIG_DEFAULTS,
  VOICE_SURFACE_PLACEMENT_FLAG,
  type VoiceConfig,
  type VoiceConfirmationPlacement,
  type VoiceSurfacePlacements,
} from "../src/shared/voice.ts";

const localStorageMap = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => localStorageMap.get(key) ?? null,
    setItem: (key: string, value: string) => void localStorageMap.set(key, value),
    removeItem: (key: string) => void localStorageMap.delete(key),
  },
});

const { applyVoiceIndicatorSelection } = await import("../src/web/lib/uiConfig.ts");
const {
  IN_WINDOW_CORNERS,
  PLACEMENT_LABELS,
  ZONE_ORDER,
  buildScreenMapModel,
  buildScreenMapSummary,
  buildStackingAndAwayNote,
  scopeBadgeFor,
} = await import("../src/web/lib/voice-placement-map.ts");
const { FeatureFlagsContext } = await import("../src/web/useFeatureFlag.ts");
const { VoiceCardPlacement } = await import("../src/web/components/VoiceCardPlacement.tsx");
type VoicePlacementFailedSave = import("../src/web/components/VoiceCardPlacement.tsx").VoicePlacementFailedSave;

let revision = 0;

function seedVoiceUi(options: {
  indicators?: string[];
  confirmation?: VoiceConfirmationPlacement;
  placements?: VoiceSurfacePlacements;
} = {}): void {
  revision += 1;
  applyVoiceIndicatorSelection(
    options.indicators ?? ["status-line"],
    { source: "voice-card-placement-ui-test", revision },
    options.confirmation ?? "pill",
    options.placements ?? {
      countdown: "top-center",
      notices: "top-center",
      picker: "top-center",
    },
  );
}

const FLAG_ON: FeatureFlagsConfig = {
  enableAll: false,
  overrides: { [VOICE_SURFACE_PLACEMENT_FLAG]: true },
};

const FLAG_OFF: FeatureFlagsConfig = {
  ...FEATURE_FLAGS_DEFAULTS,
  overrides: {},
};

function renderPlacement(options: {
  flags?: FeatureFlagsConfig;
  voiceConfig?: VoiceConfig | null;
  desktopFloating?: boolean;
  initialFailedSave?: VoicePlacementFailedSave | null;
} = {}): string {
  return renderToStaticMarkup(
    createElement(
      FeatureFlagsContext.Provider,
      { value: options.flags ?? FLAG_ON },
      createElement(VoiceCardPlacement, {
        voiceConfig: options.voiceConfig === undefined ? VOICE_CONFIG_DEFAULTS : options.voiceConfig,
        desktopFloating: options.desktopFloating ?? false,
        initialFailedSave: options.initialFailedSave ?? null,
      }),
    ),
  );
}

function extractZoneHtml(html: string, zone: keyof typeof PLACEMENT_LABELS): string {
  if (zone === "tray-popover") {
    const start = html.indexOf('class="vsm-tray-zone');
    assert.ok(start >= 0, "expected tray zone to be rendered");
    const canvasStart = html.indexOf('class="vsm-canvas"', start);
    return html.slice(start, canvasStart > start ? canvasStart : html.length);
  }
  const marker = `<div class="vsm-zone-head"><span>${PLACEMENT_LABELS[zone]}</span>`;
  const start = html.indexOf(marker);
  assert.ok(start >= 0, `expected zone "${PLACEMENT_LABELS[zone]}" to be rendered`);
  const nextZone = html.indexOf('<div class="vsm-zone-head">', start + marker.length);
  const rowsStart = html.indexOf('class="vsm-rows"', start);
  const candidates = [nextZone, rowsStart].filter((index) => index > start);
  const end = candidates.length > 0 ? Math.min(...candidates) : html.length;
  return html.slice(start, end);
}

beforeEach(() => {
  localStorageMap.clear();
  seedVoiceUi();
});

test("flag off preserves the legacy 3-radio Confirmation card picker verbatim", () => {
  seedVoiceUi({ confirmation: "toast" });
  const html = renderPlacement({ flags: FLAG_OFF, desktopFloating: true });

  assert.match(html, /<fieldset class="settings-group vc-placements" data-anchor="voice\/confirmation">/);
  assert.match(html, /<legend class="settings-group-label">Confirmation card<\/legend>/);
  assert.equal(Array.from(html.matchAll(/type="radio"/g)).length, 3);
  assert.ok(html.includes("Floating pill"));
  assert.ok(html.includes("Corner toast"));
  assert.ok(html.includes("Tray popover"));
  assert.doesNotMatch(html, /Voice surfaces placement/);
  assert.doesNotMatch(html, /<select\b/);
  assert.doesNotMatch(html, /vsm-map/);
});

test("flag on in desktop mode renders Option B Screen-Zone Map, optgroups, stacking order, away copy, and Reset state", () => {
  seedVoiceUi({
    indicators: ["status-line", "floating"],
    placements: {
      countdown: "top-center",
      notices: "top-center",
      picker: "bottom-right",
    },
  });
  const html = renderPlacement({
    desktopFloating: true,
    voiceConfig: {
      ...VOICE_CONFIG_DEFAULTS,
      showTranscript: true,
      transcriptStyle: "card",
      transcriptCorner: "bottom-right",
      spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, speakerOverlay: true },
    },
  });

  assert.match(html, /data-anchor="voice\/confirmation"/);
  assert.ok(html.includes("Voice surfaces placement"));
  const resetButtonMatch = html.match(/<button\b[^>]*>Reset all to Top center<\/button>/);
  assert.ok(resetButtonMatch, "Reset button should render");
  assert.doesNotMatch(resetButtonMatch[0]!, /\bdisabled=/, "Reset button should be enabled when split");

  assert.ok(
    html.includes(
      'role="img" aria-label="Preview map: Send countdown and Errors at Top center floating; Recipient picker anchored at Bottom right inside window with Live transcript lifted above it."',
    ),
    `unexpected desktop aria-label in: ${html}`,
  );

  assert.equal(Array.from(html.matchAll(/<optgroup label="Floats over all apps \(macOS\)">/g)).length, 3);
  assert.equal(Array.from(html.matchAll(/<optgroup label="Inside Mission Control">/g)).length, 3);
  assert.ok(html.includes('id="voice-placement-countdown"'));
  assert.ok(html.includes('id="voice-placement-notices"'));
  assert.ok(html.includes('id="voice-placement-picker"'));
  assert.ok(html.includes("Top center (pill)"));
  assert.ok(html.includes("Top center (compact)"));
  assert.ok(html.includes("Top center (card)"));
  assert.ok(html.includes('<span class="vsm-scope is-float">Floats</span>'));
  assert.ok(html.includes('<span class="vsm-scope">In window</span>'));

  const topCenter = extractZoneHtml(html, "top-center");
  assert.ok(topCenter.includes("Countdown &amp; receipts"));
  assert.ok(topCenter.includes("Errors &amp; notices"));
  assert.ok(topCenter.includes("Floats"));

  const topRight = extractZoneHtml(html, "top-right");
  assert.ok(topRight.includes("Speaker overlay"));

  const bottomLeft = extractZoneHtml(html, "bottom-left");
  assert.ok(bottomLeft.includes("Floating mic button"));
  assert.ok(html.includes("Status line"));

  const bottomRight = extractZoneHtml(html, "bottom-right");
  const transcriptIdx = bottomRight.indexOf("Live transcript (lifts)");
  const pickerIdx = bottomRight.indexOf("Recipient picker");
  assert.ok(transcriptIdx >= 0 && pickerIdx > transcriptIdx, "Live transcript (lifts) must render above Recipient picker");

  assert.ok(
    html.includes(
      "Top center stacks active countdowns above compact errors. Bottom right keeps the recipient picker anchored to the corner while Live transcript lifts above it; on macOS, when Mission Control is unfocused and desktop notifications are enabled and granted, a silent native notification alerts you for corner pickers and held cards without stealing focus (and existing Ask-aloud speech still plays when enabled, even if notifications are off).",
    ),
  );
  assert.ok(
    html.includes(
      "Without desktop floating windows, Top center renders inside the window below the top bar and Tray popover falls back to Top right.",
    ),
  );
  assert.doesNotMatch(html, /data-testid=/);
});

test("desktop Reset button disables when all three surfaces are at Top center, and tray-popover chip sits in menu bar", () => {
  seedVoiceUi({
    placements: { countdown: "top-center", notices: "top-center", picker: "top-center" },
  });
  const uniformHtml = renderPlacement({ desktopFloating: true });
  const uniformReset = uniformHtml.match(/<button\b[^>]*>Reset all to Top center<\/button>/);
  assert.ok(uniformReset, "Reset button should render when uniform");
  assert.match(uniformReset[0]!, /\bdisabled=""/, "Reset button should be disabled when all three are Top center");

  seedVoiceUi({
    placements: { countdown: "top-center", notices: "tray-popover", picker: "bottom-left" },
    indicators: ["floating"],
  });
  const trayHtml = renderPlacement({
    desktopFloating: true,
    voiceConfig: {
      ...VOICE_CONFIG_DEFAULTS,
      showTranscript: true,
      transcriptStyle: "card",
      transcriptCorner: "bottom-left",
    },
  });
  const trayZone = extractZoneHtml(trayHtml, "tray-popover");
  assert.ok(trayZone.includes("Errors &amp; notices"), "desktop tray-popover renders live chip in menu bar");
  assert.doesNotMatch(trayZone, /From Tray popover/);

  const bottomLeft = extractZoneHtml(trayHtml, "bottom-left");
  const transcriptIdx = bottomLeft.indexOf("Live transcript (lifts)");
  const pickerIdx = bottomLeft.indexOf("Recipient picker");
  const micIdx = bottomLeft.indexOf("Floating mic button");
  assert.ok(
    transcriptIdx >= 0 && pickerIdx > transcriptIdx && micIdx > pickerIdx,
    "Bottom left orders Live transcript (lifts) above Recipient picker above Floating mic button",
  );
});

test("ghost landmarks follow live showTranscript, transcriptStyle, speakerOverlay, and indicators settings", () => {
  seedVoiceUi({
    indicators: [],
    placements: { countdown: "top-center", notices: "top-center", picker: "top-center" },
  });
  const hiddenHtml = renderPlacement({
    desktopFloating: true,
    voiceConfig: {
      ...VOICE_CONFIG_DEFAULTS,
      showTranscript: false,
      spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, speakerOverlay: false },
    },
  });
  assert.doesNotMatch(hiddenHtml, /Live transcript/);
  assert.doesNotMatch(hiddenHtml, /Speaker overlay/);
  assert.doesNotMatch(hiddenHtml, /Floating mic button/);
  assert.doesNotMatch(hiddenHtml, /vsm-status-line/);

  const capsuleHtml = renderPlacement({
    desktopFloating: true,
    voiceConfig: {
      ...VOICE_CONFIG_DEFAULTS,
      showTranscript: true,
      transcriptStyle: "capsule",
    },
  });
  assert.ok(capsuleHtml.includes("Live transcript (Floating capsule)"));
});

test("flag on in browser mode adapts optgroups, badges, effective Tray fallback chip, and browser aria-label while preserving saved values", () => {
  seedVoiceUi({
    indicators: ["status-line", "floating"],
    placements: {
      countdown: "top-center",
      notices: "tray-popover",
      picker: "bottom-right",
    },
  });
  const html = renderPlacement({
    desktopFloating: false,
    voiceConfig: {
      ...VOICE_CONFIG_DEFAULTS,
      showTranscript: true,
      transcriptStyle: "card",
      transcriptCorner: "bottom-right",
      spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, speakerOverlay: true },
    },
  });

  assert.doesNotMatch(html, /Floats over all apps \(macOS\)/);
  assert.equal(
    Array.from(html.matchAll(/<optgroup label="Inside Mission Control \(desktop floating options\)">/g)).length,
    3,
  );
  assert.ok(html.includes("Top center (in window, below top bar)"));
  assert.ok(html.includes("Tray popover (renders at Top right in browser)"));

  assert.ok(html.includes('<span class="vsm-scope">In window (browser)</span>'));
  assert.ok(html.includes('<span class="vsm-scope is-fallback">Top right (browser fallback)</span>'));
  assert.ok(html.includes('<span class="vsm-scope">In window</span>'));

  const noticesSelectMatch = html.match(/<select[^>]*id="voice-placement-notices"[\s\S]*?<\/select>/);
  assert.ok(noticesSelectMatch, "notices select should exist");
  assert.match(noticesSelectMatch[0]!, /<option value="tray-popover" selected="">Tray popover \(renders at Top right in browser\)<\/option>/);

  const trayZone = extractZoneHtml(html, "tray-popover");
  assert.ok(trayZone.includes("Tray popover · browser -&gt; Top right"));
  assert.doesNotMatch(trayZone, /vsm-chip/);

  const topRight = extractZoneHtml(html, "top-right");
  const speakerIdx = topRight.indexOf("Speaker overlay");
  const errorsIdx = topRight.indexOf("Errors &amp; notices");
  const fallbackBadgeIdx = topRight.indexOf("From Tray popover");
  assert.ok(speakerIdx >= 0 && errorsIdx > speakerIdx && fallbackBadgeIdx > errorsIdx);

  const topCenter = extractZoneHtml(html, "top-center");
  assert.ok(topCenter.includes("Countdown &amp; receipts"));
  assert.ok(topCenter.includes("In win"));
  assert.doesNotMatch(topCenter, /Floats/);

  assert.ok(
    html.includes(
      'role="img" aria-label="Preview map (browser): Send countdown at Top center inside window; Errors (saved as Tray popover) at Top right inside window below Speaker overlay; Recipient picker anchored at Bottom right inside window with Live transcript lifted above it."',
    ),
    `unexpected browser aria-label in: ${html}`,
  );
});

test("failed-save state renders inline role=alert below affected control with keyboard-focusable Retry and Dismiss buttons", () => {
  seedVoiceUi({
    placements: { countdown: "top-center", notices: "top-center", picker: "top-center" },
  });
  const rowFailureHtml = renderPlacement({
    desktopFloating: false,
    initialFailedSave: {
      surface: "picker",
      targetPlacements: { picker: "bottom-right" },
      targetLabel: "Bottom right for Recipient picker & larger cards",
      message: "Couldn't save Bottom right for Recipient picker & larger cards.",
    },
  });

  assert.match(rowFailureHtml, /<div class="vsm-save-alert" role="alert">/);
  assert.ok(rowFailureHtml.includes("Couldn&#x27;t save Bottom right for Recipient picker &amp; larger cards."));
  assert.match(rowFailureHtml, /<button type="button" class="btn rh-btn-sm"[^>]*>Retry<\/button>/);
  assert.match(rowFailureHtml, /<button type="button" class="btn rh-btn-sm"[^>]*>Dismiss<\/button>/);
  const pickerSelect = rowFailureHtml.match(/<select[^>]*id="voice-placement-picker"[\s\S]*?<\/select>/);
  assert.ok(pickerSelect);
  assert.match(pickerSelect[0]!, /<option value="top-center" selected="">/);
  const pickerSelectEnd = rowFailureHtml.indexOf("</select>", rowFailureHtml.indexOf('id="voice-placement-picker"'));
  const alertIdx = rowFailureHtml.indexOf('class="vsm-save-alert"');
  assert.ok(alertIdx > pickerSelectEnd, "alert must render directly below the affected control");

  const resetFailureHtml = renderPlacement({
    desktopFloating: false,
    initialFailedSave: {
      surface: "all",
      targetPlacements: { countdown: "top-center", notices: "top-center", picker: "top-center" },
      targetLabel: "Top center for all voice surfaces",
      message: "Couldn't reset voice surfaces to Top center.",
    },
  });
  const resetAlertIdx = resetFailureHtml.indexOf('class="vsm-save-alert"');
  const mapIdx = resetFailureHtml.indexOf('class="vsm-map"');
  assert.ok(resetAlertIdx >= 0 && resetAlertIdx < mapIdx, "reset failure alert renders below the header before the map");
});

test("pure voice-placement-map builders derive effective placements, badges, summaries, and notes from resolveEffectivePlacement", () => {
  const browserModel = buildScreenMapModel({
    placements: { countdown: "top-center", notices: "tray-popover", picker: "bottom-right" },
    voiceConfig: {
      ...VOICE_CONFIG_DEFAULTS,
      showTranscript: true,
      transcriptStyle: "card",
      transcriptCorner: "bottom-right",
      spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, speakerOverlay: true },
    },
    indicators: ["status-line", "floating"],
    desktopFloating: false,
  });
  assert.equal(browserModel.zones["top-center"].floating, false);
  assert.equal(browserModel.surfaces.notices.isFallback, true);
  assert.deepEqual(scopeBadgeFor(browserModel.surfaces.countdown), { label: "In window (browser)", tone: "window" });
  assert.deepEqual(scopeBadgeFor(browserModel.surfaces.notices), { label: "Top right (browser fallback)", tone: "fallback" });
  assert.deepEqual(scopeBadgeFor(browserModel.surfaces.picker), { label: "In window", tone: "window" });
  assert.equal(
    buildScreenMapSummary(browserModel),
    "Preview map (browser): Send countdown at Top center inside window; Errors (saved as Tray popover) at Top right inside window below Speaker overlay; Recipient picker anchored at Bottom right inside window with Live transcript lifted above it.",
  );
  assert.match(buildStackingAndAwayNote(browserModel), /Top right stacks below Speaker overlay\./);

  const desktopModel = buildScreenMapModel({
    placements: { countdown: "top-center", notices: "tray-popover", picker: "bottom-right" },
    voiceConfig: null,
    indicators: [],
    desktopFloating: true,
  });
  assert.equal(desktopModel.zones["top-center"].floating, true);
  assert.equal(desktopModel.surfaces.notices.isFallback, false);
  assert.deepEqual(scopeBadgeFor(desktopModel.surfaces.countdown), { label: "Floats", tone: "float" });
  assert.deepEqual(scopeBadgeFor(desktopModel.surfaces.notices), { label: "Floats", tone: "float" });
  assert.equal(desktopModel.hasTranscriptCapsule, VOICE_CONFIG_DEFAULTS.transcriptStyle === "capsule");
  assert.deepEqual(Object.keys(desktopModel.zones), [...ZONE_ORDER]);
  assert.deepEqual(IN_WINDOW_CORNERS, ["top-left", "top-right", "bottom-left", "bottom-right"]);
});

test("buildStackingAndAwayNote covers notices-only Top center, shared non-Top-center zones, Bottom left landmarks, and capitalized macOS fallback", () => {
  const awayFallback =
    "On macOS, when Mission Control is unfocused and desktop notifications are enabled and granted, a silent native notification alerts you for corner pickers and held cards without stealing focus (and existing Ask-aloud speech still plays when enabled, even if notifications are off).";

  const noticesOnlyTopCenter = buildScreenMapModel({
    placements: { countdown: "top-left", notices: "top-center", picker: "top-left" },
    voiceConfig: {
      ...VOICE_CONFIG_DEFAULTS,
      showTranscript: false,
      spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, speakerOverlay: false },
    },
    indicators: [],
    desktopFloating: true,
  });
  assert.equal(
    buildStackingAndAwayNote(noticesOnlyTopCenter),
    `Top center shows short errors as compact bars that expand when needed. ${awayFallback}`,
  );

  const sharedTray = buildScreenMapModel({
    placements: { countdown: "tray-popover", notices: "tray-popover", picker: "top-left" },
    voiceConfig: {
      ...VOICE_CONFIG_DEFAULTS,
      showTranscript: false,
      spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, speakerOverlay: false },
    },
    indicators: [],
    desktopFloating: true,
  });
  assert.equal(
    buildStackingAndAwayNote(sharedTray),
    `Tray popover stacks Send countdown and Errors together. ${awayFallback}`,
  );

  const sharedBottomLeftWithLandmarks = buildScreenMapModel({
    placements: { countdown: "bottom-left", notices: "top-left", picker: "bottom-left" },
    voiceConfig: {
      ...VOICE_CONFIG_DEFAULTS,
      showTranscript: true,
      transcriptStyle: "card",
      transcriptCorner: "bottom-left",
      spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, speakerOverlay: false },
    },
    indicators: ["floating"],
    desktopFloating: true,
  });
  assert.equal(
    buildStackingAndAwayNote(sharedBottomLeftWithLandmarks),
    `Bottom left stacks Send countdown and Recipient picker together. Bottom left clears Floating mic button and lifts Live transcript above it. ${awayFallback}`,
  );

  const bottomRightWithoutPicker = buildScreenMapModel({
    placements: { countdown: "bottom-right", notices: "top-left", picker: "top-left" },
    voiceConfig: {
      ...VOICE_CONFIG_DEFAULTS,
      showTranscript: true,
      transcriptStyle: "card",
      transcriptCorner: "bottom-right",
      spokenReplies: { ...VOICE_CONFIG_DEFAULTS.spokenReplies, speakerOverlay: false },
    },
    indicators: [],
    desktopFloating: true,
  });
  assert.equal(
    buildStackingAndAwayNote(bottomRightWithoutPicker),
    `Top left stacks Errors and Recipient picker together. Bottom right keeps cards anchored to the corner while Live transcript lifts above them; on macOS${awayFallback.slice("On macOS".length)}`,
  );
});
