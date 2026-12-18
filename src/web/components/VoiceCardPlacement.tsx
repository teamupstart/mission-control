import { useEffect, useRef, useState } from "react";
import {
  VOICE_CONFIG_DEFAULTS,
  VOICE_CONFIRMATION_PLACEMENTS,
  VOICE_SURFACE_CATEGORIES,
  VOICE_SURFACE_PLACEMENT_FLAG,
  resolveEffectivePlacement,
  resolvedVoicePlacements,
  voicePlacementControlId,
  type VoiceConfig,
  type VoiceConfirmationPlacement,
  type VoiceInWindowZone,
  type VoiceSurfaceCategory,
  type VoiceSurfacePlacement,
  type VoiceSurfacePlacements,
} from "@shared/voice.ts";
import { updateVoicePlacement, updateVoicePlacements, useUiConfig } from "../lib/uiConfig.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { Tooltip } from "./Tooltip.tsx";

const LEGACY_CHOICES = { pill: "Floating pill", toast: "Corner toast", popover: "Tray popover" } as const;

export interface VoicePlacementFailedSave {
  surface: VoiceSurfaceCategory | "all";
  targetPlacements: Partial<VoiceSurfacePlacements>;
  targetLabel: string;
  message: string;
}

export interface VoiceCardPlacementProps {
  voiceConfig?: VoiceConfig | null;
  desktopFloating?: boolean;
  /** Optional initial failed-save state for static markup verification. */
  initialFailedSave?: VoicePlacementFailedSave | null;
}

interface SurfaceMeta {
  readonly label: string;
  readonly chipLabel: string;
  readonly summaryLabel: string;
  readonly description: string;
  readonly desktopTopCenterLabel: string;
  readonly tooltip: string;
}

const SURFACE_META: Record<VoiceSurfaceCategory, SurfaceMeta> = {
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

const PLACEMENT_LABELS: Record<VoiceSurfacePlacement, string> = {
  "top-left": "Top left",
  "top-center": "Top center",
  "top-right": "Top right",
  "bottom-left": "Bottom left",
  "bottom-right": "Bottom right",
  "tray-popover": "Tray popover",
};

const IN_WINDOW_CORNERS = ["top-left", "top-right", "bottom-left", "bottom-right"] as const;

const UNIFORM_TOP_CENTER: VoiceSurfacePlacements = {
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

interface ZoneModel {
  readonly zone: VoiceInWindowZone;
  readonly label: string;
  readonly floating: boolean;
  readonly chips: readonly VoiceSurfaceCategory[];
  readonly hasSpeakerOverlay: boolean;
  readonly hasTranscriptCard: boolean;
  readonly hasFloatingMic: boolean;
}

interface ScreenMapModel {
  readonly desktopFloating: boolean;
  readonly placements: VoiceSurfacePlacements;
  readonly trayChips: readonly VoiceSurfaceCategory[];
  readonly zones: Record<VoiceInWindowZone, ZoneModel>;
  readonly hasTranscriptCapsule: boolean;
  readonly hasStatusLine: boolean;
}

/**
 * Derive one spatial layout model (per-zone effective chips and active ghost landmarks)
 * shared by the visual Screen-Zone Map, its `role="img"` summary, and the stacking/away note.
 */
function buildScreenMapModel(options: {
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
  for (const category of VOICE_SURFACE_CATEGORIES) {
    const effective = resolveEffectivePlacement(placements[category], desktopFloating);
    if (effective.kind === "floating") {
      if (effective.surface === "popover") trayChips.push(category);
      else chipsByZone["top-center"].push(category);
    } else {
      chipsByZone[effective.zone].push(category);
    }
  }

  const showTranscript = voiceConfig?.showTranscript ?? VOICE_CONFIG_DEFAULTS.showTranscript;
  const transcriptStyle = voiceConfig?.transcriptStyle ?? VOICE_CONFIG_DEFAULTS.transcriptStyle;
  const transcriptCorner = voiceConfig?.transcriptCorner ?? VOICE_CONFIG_DEFAULTS.transcriptCorner;
  const showSpeakerOverlay = voiceConfig?.spokenReplies.speakerOverlay ?? VOICE_CONFIG_DEFAULTS.spokenReplies.speakerOverlay;
  const showFloatingMic = indicators.includes("floating");
  const hasStatusLine = indicators.includes("status-line");

  const makeZone = (zone: VoiceInWindowZone): ZoneModel => ({
    zone,
    label: PLACEMENT_LABELS[zone],
    floating: desktopFloating && zone === "top-center",
    chips: chipsByZone[zone],
    hasSpeakerOverlay: zone === "top-right" && showSpeakerOverlay,
    hasTranscriptCard: showTranscript && transcriptStyle === "card" && transcriptCorner === zone,
    hasFloatingMic: zone === "bottom-left" && showFloatingMic,
  });

  return {
    desktopFloating,
    placements,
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

function summaryCategoryName(
  category: VoiceSurfaceCategory,
  placements: VoiceSurfacePlacements,
  desktopFloating: boolean,
): string {
  const base = SURFACE_META[category].summaryLabel;
  if (!desktopFloating && placements[category] === "tray-popover") {
    return `${base} (saved as Tray popover)`;
  }
  return base;
}

function buildScreenMapSummary(model: ScreenMapModel): string {
  const { placements, desktopFloating, trayChips, zones } = model;
  const clauses: string[] = [];
  const names = (categories: readonly VoiceSurfaceCategory[]) =>
    joinList(categories.map((category) => summaryCategoryName(category, placements, desktopFloating)));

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

function buildStackingAndAwayNote(model: ScreenMapModel): string {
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

function scopeBadgeFor(
  placement: VoiceSurfacePlacement,
  desktopFloating: boolean,
): { label: string; tone: "float" | "fallback" | "window" } {
  if (desktopFloating) {
    if (placement === "top-center" || placement === "tray-popover") {
      return { label: "Floats", tone: "float" };
    }
    return { label: "In window", tone: "window" };
  }
  if (placement === "top-center") {
    return { label: "In window (browser)", tone: "window" };
  }
  if (placement === "tray-popover") {
    return { label: "Top right (browser fallback)", tone: "fallback" };
  }
  return { label: "In window", tone: "window" };
}

function LegacyVoiceCardPlacement() {
  const { voice } = useUiConfig();
  const [saving, setSaving] = useState<VoiceConfirmationPlacement | null>(null);
  const [error, setError] = useState("");
  const save = async (placement: VoiceConfirmationPlacement) => {
    setSaving(placement);
    const saved = await updateVoicePlacement(placement);
    setError(saved ? "" : "Could not save the confirmation card placement. Select the placement you want to keep, even if it is already checked.");
    setSaving(null);
  };
  return <fieldset className="settings-group vc-placements" data-anchor="voice/confirmation">
    <legend className="settings-group-label">Confirmation card</legend>
    <div>{VOICE_CONFIRMATION_PLACEMENTS.map(id => <label key={id}>
      <span className={`vc-preview vc-preview-${id}`} aria-hidden="true"><i /></span>
      <span><Tooltip label={`Save ${LEGACY_CHOICES[id]} as your preferred confirmation card placement`}>
        <input type="radio" name="voice-placement" checked={(saving ?? voice.confirmation) === id} disabled={saving !== null}
          onClick={() => { if (error && id === voice.confirmation) void save(id); }}
          onChange={() => void save(id)} />
      </Tooltip> {LEGACY_CHOICES[id]}</span>
    </label>)}</div>{error && <p role="alert">{error}</p>}
  </fieldset>;
}

function SaveAlert({
  failedSave,
  saving,
  onRetry,
  onDismiss,
}: {
  failedSave: VoicePlacementFailedSave;
  saving: boolean;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="vsm-save-alert" role="alert">
      <span className="vsm-save-alert-msg">{failedSave.message}</span>
      <div className="vsm-save-alert-actions">
        <Tooltip label={`Retry saving ${failedSave.targetLabel}`}>
          <button type="button" className="btn rh-btn-sm" disabled={saving} onClick={onRetry}>
            Retry
          </button>
        </Tooltip>
        <Tooltip label="Dismiss placement save error">
          <button type="button" className="btn rh-btn-sm" disabled={saving} onClick={onDismiss}>
            Dismiss
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

function OptionBVoiceCardPlacement({
  voiceConfig = null,
  desktopFloating = false,
  initialFailedSave = null,
}: VoiceCardPlacementProps) {
  const { voice } = useUiConfig();
  const committedPlacements = resolvedVoicePlacements(voice);
  const [saving, setSaving] = useState<{
    surface: VoiceSurfaceCategory | "all";
    preview: VoiceSurfacePlacements;
  } | null>(null);
  const [failedSave, setFailedSave] = useState<VoicePlacementFailedSave | null>(initialFailedSave);
  const resetButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousSavingRef = useRef<VoiceSurfaceCategory | "all" | null>(null);

  useEffect(() => {
    const previous = previousSavingRef.current;
    previousSavingRef.current = saving?.surface ?? null;
    if (previous === "all" && saving === null && failedSave?.surface === "all") {
      if (document.activeElement === document.body) {
        resetButtonRef.current?.focus();
      }
    }
  }, [saving, failedSave]);

  const displayPlacements = saving?.preview ?? committedPlacements;
  const allTopCenter = VOICE_SURFACE_CATEGORIES.every((category) => committedPlacements[category] === "top-center");
  const mapModel = buildScreenMapModel({
    placements: displayPlacements,
    voiceConfig,
    indicators: voice.indicators,
    desktopFloating,
  });

  const mapSummary = buildScreenMapSummary(mapModel);
  const stackingNote = buildStackingAndAwayNote(mapModel);

  const commitPatch = async (
    surface: VoiceSurfaceCategory | "all",
    patch: Partial<VoiceSurfacePlacements>,
    targetLabel: string,
    failureMessage: string,
  ) => {
    if (saving !== null) return;
    setSaving({
      surface,
      preview: { ...committedPlacements, ...patch },
    });
    const saved = await updateVoicePlacements(patch);
    setSaving(null);
    if (saved) {
      setFailedSave(null);
    } else {
      setFailedSave({
        surface,
        targetPlacements: patch,
        targetLabel,
        message: failureMessage,
      });
    }
  };

  const handleSurfaceChange = (category: VoiceSurfaceCategory, nextPlacement: VoiceSurfacePlacement) => {
    const targetLabel = `${PLACEMENT_LABELS[nextPlacement]} for ${SURFACE_META[category].label}`;
    void commitPatch(
      category,
      { [category]: nextPlacement },
      targetLabel,
      `Couldn't save ${targetLabel}.`,
    );
  };

  const handleResetAll = () => {
    void commitPatch(
      "all",
      UNIFORM_TOP_CENTER,
      "Top center for all voice surfaces",
      "Couldn't reset voice surfaces to Top center.",
    );
  };

  const handleRetry = () => {
    if (!failedSave) return;
    void commitPatch(
      failedSave.surface,
      failedSave.targetPlacements,
      failedSave.targetLabel,
      failedSave.message,
    );
  };

  const renderChip = (category: VoiceSurfaceCategory) => {
    const isBrowserTrayFallback = !desktopFloating && displayPlacements[category] === "tray-popover";
    return (
      <div key={category} className={`vsm-chip vsm-chip-${category}`}>
        <span className="vsm-chip-name">{SURFACE_META[category].chipLabel}</span>
        {isBrowserTrayFallback && <span className="vsm-chip-fallback">From Tray popover</span>}
      </div>
    );
  };

  const renderZone = (zoneKey: VoiceInWindowZone) => {
    const zoneModel = mapModel.zones[zoneKey];
    const isOccupied = zoneModel.chips.length > 0;
    const zoneClass = `vsm-zone${isOccupied ? " is-occupied" : ""}${zoneModel.floating && isOccupied ? " is-float" : ""}`;
    return (
      <div className={zoneClass} data-zone={zoneModel.zone}>
        <div className="vsm-zone-head">
          <span>{zoneModel.label}</span>
          <span className="vsm-zone-scope">{zoneModel.floating ? "Floats" : "In win"}</span>
        </div>
        {zoneModel.hasSpeakerOverlay && (
          <div className="vsm-ghost">Speaker overlay</div>
        )}
        {zoneModel.hasTranscriptCard && (
          <div className="vsm-ghost">{isOccupied ? "Live transcript (lifts)" : "Live transcript"}</div>
        )}
        {zoneModel.chips.map(renderChip)}
        {zoneModel.hasFloatingMic && (
          <div className="vsm-ghost">Floating mic button</div>
        )}
      </div>
    );
  };

  const floatingOptgroupLabel = desktopFloating
    ? "Floats over all apps (macOS)"
    : "Inside Mission Control (desktop floating options)";

  return (
    <section
      className="settings-group vsm-section"
      data-anchor="voice/confirmation"
      aria-labelledby="voice-surfaces-heading"
    >
      <div className="vsm-head">
        <div className="vsm-head-text">
          <h3 id="voice-surfaces-heading" className="settings-group-label">Voice surfaces placement</h3>
          <p className="vsm-lead">
            See how all three voice surfaces sit beside your other overlays before leaving Settings.
          </p>
        </div>
        <Tooltip
          label={allTopCenter
            ? "All voice surfaces are already at Top center"
            : "Reset all three voice surfaces to Top center"}
        >
          <button
            ref={resetButtonRef}
            type="button"
            className="btn rh-btn-sm"
            disabled={allTopCenter || saving !== null}
            onClick={handleResetAll}
          >
            Reset all to Top center
          </button>
        </Tooltip>
      </div>

      {failedSave?.surface === "all" && (
        <SaveAlert
          failedSave={failedSave}
          saving={saving !== null}
          onRetry={handleRetry}
          onDismiss={() => setFailedSave(null)}
        />
      )}

      <div className="vsm-map" role="img" aria-label={mapSummary}>
        <div className={`vsm-menubar${desktopFloating ? "" : " is-browser"}`}>
          <span className="vsm-menubar-title">macOS Menu Bar</span>
          <div
            className={`vsm-tray-zone${mapModel.trayChips.length > 0 ? " is-occupied is-float" : ""}${desktopFloating ? "" : " is-dimmed"}`}
            data-zone="tray-popover"
          >
            {desktopFloating ? (
              mapModel.trayChips.length > 0 ? (
                <>
                  <span>Tray popover</span>
                  <div className="vsm-tray-chips">{mapModel.trayChips.map(renderChip)}</div>
                </>
              ) : (
                <span>Tray popover · empty</span>
              )
            ) : (
              <span>Tray popover · browser -&gt; Top right</span>
            )}
          </div>
        </div>

        <div className="vsm-canvas">
          {renderZone("top-left")}
          {renderZone("top-center")}
          {renderZone("top-right")}

          <div className="vsm-center-watermark">
            <span>Mission Control workspace</span>
          </div>

          {renderZone("bottom-left")}
          <div className="vsm-bottom-center">
            {mapModel.hasTranscriptCapsule && (
              <div className="vsm-ghost">Live transcript (Floating capsule)</div>
            )}
            {mapModel.hasStatusLine && <span className="vsm-status-line">Status line</span>}
          </div>
          {renderZone("bottom-right")}
        </div>
      </div>

      <div className="vsm-rows">
        {VOICE_SURFACE_CATEGORIES.map((category) => {
          const meta = SURFACE_META[category];
          const controlId = voicePlacementControlId(category);
          const value = displayPlacements[category];
          const badge = scopeBadgeFor(value, desktopFloating);
          return (
            <div key={category} className="vsm-row-group">
              <div className="kb-row vsm-row">
                <div className="kb-row-text">
                  <label className="kb-row-label vsm-row-label" htmlFor={controlId}>
                    <span className={`vsm-dot vsm-dot-${category}`} aria-hidden="true" />
                    {meta.label}
                  </label>
                  <span className="kb-row-desc">{meta.description}</span>
                </div>
                <div className="kb-row-controls vsm-row-controls">
                  <span
                    className={`vsm-scope${badge.tone === "float" ? " is-float" : badge.tone === "fallback" ? " is-fallback" : ""}`}
                  >
                    {badge.label}
                  </span>
                  <Tooltip label={meta.tooltip}>
                    <select
                      id={controlId}
                      className="settings-select vsm-select"
                      value={value}
                      aria-busy={saving?.surface === category || undefined}
                      onChange={(event) => handleSurfaceChange(category, event.target.value as VoiceSurfacePlacement)}
                    >
                      <optgroup label={floatingOptgroupLabel}>
                        <option value="top-center">
                          {desktopFloating ? meta.desktopTopCenterLabel : "Top center (in window, below top bar)"}
                        </option>
                        <option value="tray-popover">
                          {desktopFloating ? "Tray popover" : "Tray popover (renders at Top right in browser)"}
                        </option>
                      </optgroup>
                      <optgroup label="Inside Mission Control">
                        {IN_WINDOW_CORNERS.map((corner) => (
                          <option key={corner} value={corner}>
                            {PLACEMENT_LABELS[corner]}
                          </option>
                        ))}
                      </optgroup>
                    </select>
                  </Tooltip>
                </div>
              </div>
              {failedSave?.surface === category && (
                <SaveAlert
                  failedSave={failedSave}
                  saving={saving !== null}
                  onRetry={handleRetry}
                  onDismiss={() => setFailedSave(null)}
                />
              )}
            </div>
          );
        })}
      </div>

      <div className="vsm-notes">
        <p className="vsm-note is-info">
          <strong>Stacking &amp; away rules:</strong> {stackingNote}
        </p>
        <p className="vsm-note">
          <strong>Browser fallback:</strong> Without desktop floating windows, Top center renders inside the window below the top bar and Tray popover falls back to Top right.
        </p>
      </div>
    </section>
  );
}

export function VoiceCardPlacement(props: VoiceCardPlacementProps) {
  const independentPlacement = useFeatureFlag(VOICE_SURFACE_PLACEMENT_FLAG);
  if (!independentPlacement) {
    return <LegacyVoiceCardPlacement />;
  }
  return <OptionBVoiceCardPlacement {...props} />;
}
