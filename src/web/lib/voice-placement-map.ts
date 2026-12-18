import {
  VOICE_CONFIG_DEFAULTS,
  resolveEffectivePlacement,
  type VoiceConfig,
  type VoiceEffectivePlacement,
  type VoiceInWindowZone,
  type VoiceSurfaceCategory,
  type VoiceSurfacePlacement,
  type VoiceSurfacePlacements,
} from "@shared/voice.ts";

export interface SurfaceMeta {
  readonly label: string;
  readonly chipLabel: string;
  readonly summaryLabel: string;
  readonly description: string;
  readonly desktopTopCenterLabel: string;
  readonly tooltip: string;
}

export const SURFACE_META: Record<VoiceSurfaceCategory, SurfaceMeta> = {
  countdown: {
    label: "Send countdown & receipts",
    chipLabel: "Countdown & receipts",
    summaryLabel: "Send countdown",
    description: "Active send timers plus Sent, Queued, and Cancelled receipts settling in place.",
    desktopTopCenterLabel: "Top center (pill)",
    tooltip: "Choose where send countdowns and delivery receipts appear",
  },
  notices: {
    label: "Errors & small notices",
    chipLabel: "Errors & notices",
    summaryLabel: "Errors",
    description: "Not sent, Failed, capture-limit, stopped-agent offers, and mute errors. Compact bar at Top center; expands when needed.",
    desktopTopCenterLabel: "Top center (compact)",
    tooltip: "Choose where voice errors, stopped-agent offers, and small notices appear",
  },
  picker: {
    label: "Recipient picker & larger cards",
    chipLabel: "Recipient picker",
    summaryLabel: "Recipient picker",
    description: "\"Who is this for?\", \"Focus which?\", \"Which question?\", and Held behind a question cards.",
    desktopTopCenterLabel: "Top center (card)",
    tooltip: "Choose where recipient pickers and held message cards appear",
  },
};

export const PLACEMENT_LABELS: Record<VoiceSurfacePlacement, string> = {
  "top-left": "Top left",
  "top-center": "Top center",
  "top-right": "Top right",
  "bottom-left": "Bottom left",
  "bottom-right": "Bottom right",
  "tray-popover": "Tray popover",
};

export const IN_WINDOW_CORNERS = ["top-left", "top-right", "bottom-left", "bottom-right"] as const;

export const UNIFORM_TOP_CENTER: VoiceSurfacePlacements = {
  countdown: "top-center",
  notices: "top-center",
  picker: "top-center",
};

const AWAY_NOTIFICATION_CLAUSE =
  "on macOS, when Mission Control is unfocused and desktop notifications are enabled and granted, a silent native notification alerts you for corner pickers and held cards without stealing focus (and existing Ask-aloud speech still plays when enabled, even if notifications are off).";

function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

export interface SurfaceModel {
  readonly category: VoiceSurfaceCategory;
  readonly placement: VoiceSurfacePlacement;
  readonly effective: VoiceEffectivePlacement;
  readonly isFallback: boolean;
  readonly desktopWouldFloat: boolean;
}

export interface ZoneModel {
  readonly zone: VoiceInWindowZone;
  readonly label: string;
  readonly floating: boolean;
  readonly chips: readonly VoiceSurfaceCategory[];
  readonly hasSpeakerOverlay: boolean;
  readonly hasTranscriptCard: boolean;
  readonly hasFloatingMic: boolean;
}

export interface ScreenMapModel {
  readonly desktopFloating: boolean;
  readonly placements: VoiceSurfacePlacements;
  readonly surfaces: Record<VoiceSurfaceCategory, SurfaceModel>;
  readonly trayBrowserFallbackZone: VoiceInWindowZone;
  readonly trayChips: readonly VoiceSurfaceCategory[];
  readonly zones: Record<VoiceInWindowZone, ZoneModel>;
  readonly hasTranscriptCapsule: boolean;
  readonly hasStatusLine: boolean;
}

export interface ScopeBadge {
  readonly label: string;
  readonly tone: "float" | "fallback" | "window";
}

function browserFallbackZoneFor(placement: VoiceSurfacePlacement): VoiceInWindowZone {
  const effective = resolveEffectivePlacement(placement, false);
  return effective.kind === "in-window" ? effective.zone : "top-right";
}

/**
 * Derive one spatial layout model (per-surface effective placement, per-zone chips,
 * and active ghost landmarks) shared by the Screen-Zone Map, scope badges,
 * `role="img"` summary, and stacking/away note.
 */
export function buildScreenMapModel(options: {
  placements: VoiceSurfacePlacements;
  voiceConfig: VoiceConfig | null;
  indicators: readonly string[];
  desktopFloating: boolean;
}): ScreenMapModel {
  const { placements, voiceConfig, indicators, desktopFloating } = options;
  const trayChips: VoiceSurfaceCategory[] = [];
  const chipsByZone: Record<VoiceInWindowZone, VoiceSurfaceCategory[]> = {
    "top-left": [],
    "top-center": [],
    "top-right": [],
    "bottom-left": [],
    "bottom-right": [],
  };

  const makeSurface = (category: VoiceSurfaceCategory): SurfaceModel => {
    const placement = placements[category];
    const effective = resolveEffectivePlacement(placement, desktopFloating);
    if (effective.kind === "floating") {
      if (effective.surface === "popover") trayChips.push(category);
      else chipsByZone["top-center"].push(category);
    } else {
      chipsByZone[effective.zone].push(category);
    }
    return {
      category,
      placement,
      effective,
      isFallback: effective.kind === "in-window" && placement !== effective.zone,
      desktopWouldFloat: resolveEffectivePlacement(placement, true).kind === "floating",
    };
  };

  const surfaces: Record<VoiceSurfaceCategory, SurfaceModel> = {
    countdown: makeSurface("countdown"),
    notices: makeSurface("notices"),
    picker: makeSurface("picker"),
  };

  const showTranscript = voiceConfig?.showTranscript ?? VOICE_CONFIG_DEFAULTS.showTranscript;
  const transcriptStyle = voiceConfig?.transcriptStyle ?? VOICE_CONFIG_DEFAULTS.transcriptStyle;
  const transcriptCorner = voiceConfig?.transcriptCorner ?? VOICE_CONFIG_DEFAULTS.transcriptCorner;
  const showSpeakerOverlay = voiceConfig?.spokenReplies.speakerOverlay ?? VOICE_CONFIG_DEFAULTS.spokenReplies.speakerOverlay;
  const showFloatingMic = indicators.includes("floating");
  const hasStatusLine = indicators.includes("status-line");

  const makeZone = (zone: VoiceInWindowZone): ZoneModel => ({
    zone,
    label: PLACEMENT_LABELS[zone],
    floating: resolveEffectivePlacement(zone, desktopFloating).kind === "floating",
    chips: chipsByZone[zone],
    hasSpeakerOverlay: zone === "top-right" && showSpeakerOverlay,
    hasTranscriptCard: showTranscript && transcriptStyle === "card" && transcriptCorner === zone,
    hasFloatingMic: zone === "bottom-left" && showFloatingMic,
  });

  return {
    desktopFloating,
    placements,
    surfaces,
    trayBrowserFallbackZone: browserFallbackZoneFor("tray-popover"),
    trayChips,
    zones: {
      "top-left": makeZone("top-left"),
      "top-center": makeZone("top-center"),
      "top-right": makeZone("top-right"),
      "bottom-left": makeZone("bottom-left"),
      "bottom-right": makeZone("bottom-right"),
    },
    hasTranscriptCapsule: showTranscript && transcriptStyle === "capsule",
    hasStatusLine,
  };
}

export function scopeBadgeFor(surface: SurfaceModel): ScopeBadge {
  if (surface.effective.kind === "floating") {
    return { label: "Floats", tone: "float" };
  }
  if (surface.isFallback) {
    return { label: `${PLACEMENT_LABELS[surface.effective.zone]} (browser fallback)`, tone: "fallback" };
  }
  if (surface.desktopWouldFloat) {
    return { label: "In window (browser)", tone: "window" };
  }
  return { label: "In window", tone: "window" };
}

function summaryCategoryName(surface: SurfaceModel): string {
  const base = SURFACE_META[surface.category].summaryLabel;
  if (surface.isFallback) {
    return `${base} (saved as ${PLACEMENT_LABELS[surface.placement]})`;
  }
  return base;
}

export function buildScreenMapSummary(model: ScreenMapModel): string {
  const { desktopFloating, surfaces, trayChips, zones } = model;
  const clauses: string[] = [];
  const names = (categories: readonly VoiceSurfaceCategory[]) =>
    joinList(categories.map((category) => summaryCategoryName(surfaces[category])));

  if (trayChips.length > 0) {
    clauses.push(`${names(trayChips)} at Tray popover floating`);
  }

  const orderedZones: readonly VoiceInWindowZone[] = [
    "top-left",
    "top-center",
    "top-right",
    "bottom-left",
    "bottom-right",
  ];
  for (const key of orderedZones) {
    const zone = zones[key];
    if (zone.chips.length === 0) continue;
    if (zone.floating) {
      clauses.push(`${names(zone.chips)} at ${zone.label} floating`);
      continue;
    }
    const suffix = [
      zone.hasSpeakerOverlay ? " below Speaker overlay" : "",
      zone.hasFloatingMic ? " above Floating mic button" : "",
    ].join("");
    if (zone.hasTranscriptCard) {
      clauses.push(
        `${names(zone.chips)} anchored at ${zone.label} inside window${suffix} with Live transcript lifted above it`,
      );
    } else {
      clauses.push(`${names(zone.chips)} at ${zone.label} inside window${suffix}`);
    }
  }

  const prefix = desktopFloating ? "Preview map: " : "Preview map (browser): ";
  return `${prefix}${clauses.join("; ")}.`;
}

export function buildStackingAndAwayNote(model: ScreenMapModel): string {
  const { placements, trayChips, zones } = model;
  const sentences: string[] = [];

  if (placements.countdown === "top-center" && placements.notices === "top-center") {
    sentences.push(
      placements.picker === "top-center"
        ? "Top center stacks active countdowns above compact errors and larger picker cards."
        : "Top center stacks active countdowns above compact errors.",
    );
  } else if (placements.notices === "top-center") {
    sentences.push("Top center shows short errors as compact bars that expand when needed.");
  } else {
    const sharedZone = ([
      ["Tray popover", trayChips],
      ...Object.values(zones).map((zone) => [zone.label, zone.chips] as const),
    ] as const).find(([, categories]) => categories.length >= 2);
    if (sharedZone) {
      sentences.push(`${sharedZone[0]} stacks ${joinList(sharedZone[1].map((c) => SURFACE_META[c].summaryLabel))} together.`);
    }
  }

  const topRight = zones["top-right"];
  if (topRight.chips.length > 0 && topRight.hasSpeakerOverlay) {
    sentences.push("Top right stacks below Speaker overlay.");
  }

  const bottomLeft = zones["bottom-left"];
  if (bottomLeft.chips.length > 0 && (bottomLeft.hasFloatingMic || bottomLeft.hasTranscriptCard)) {
    const parts: string[] = [];
    if (bottomLeft.hasFloatingMic) parts.push("clears Floating mic button");
    if (bottomLeft.hasTranscriptCard) parts.push("lifts Live transcript above it");
    sentences.push(`Bottom left ${parts.join(" and ")}.`);
  }

  const bottomRight = zones["bottom-right"];
  if (bottomRight.chips.length > 0 && bottomRight.hasTranscriptCard) {
    const subject = placements.picker === "bottom-right"
      ? "Bottom right keeps the recipient picker anchored to the corner while Live transcript lifts above it"
      : "Bottom right keeps cards anchored to the corner while Live transcript lifts above them";
    sentences.push(`${subject}; ${AWAY_NOTIFICATION_CLAUSE}`);
  } else {
    sentences.push(`On macOS${AWAY_NOTIFICATION_CLAUSE.slice("on macOS".length)}`);
  }

  return sentences.join(" ");
}

export function browserFallbackLabel(model: ScreenMapModel): string {
  return PLACEMENT_LABELS[model.trayBrowserFallbackZone];
}
