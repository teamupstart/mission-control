import { useState } from "react";
import {
  VOICE_CONFIRMATION_PLACEMENTS,
  VOICE_SURFACE_CATEGORIES,
  VOICE_SURFACE_PLACEMENT_FLAG,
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
import {
  IN_WINDOW_CORNERS,
  PLACEMENT_LABELS,
  SURFACE_META,
  UNIFORM_TOP_CENTER,
  ZONE_ORDER,
  browserFallbackLabel,
  buildScreenMapModel,
  buildScreenMapSummary,
  buildStackingAndAwayNote,
  scopeBadgeFor,
} from "../lib/voice-placement-map.ts";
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
          <button
            type="button"
            className="btn rh-btn-sm"
            aria-disabled={saving || undefined}
            aria-busy={saving || undefined}
            onClick={() => { if (!saving) onRetry(); }}
          >
            Retry
          </button>
        </Tooltip>
        <Tooltip label="Dismiss placement save error">
          <button
            type="button"
            className="btn rh-btn-sm"
            aria-disabled={saving || undefined}
            onClick={() => { if (!saving) onDismiss(); }}
          >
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
  const trayFallbackName = browserFallbackLabel(mapModel);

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
    if (allTopCenter || saving !== null) return;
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
    const surface = mapModel.surfaces[category];
    return (
      <div key={category} className={`vsm-chip vsm-chip-${category}`}>
        <span className="vsm-chip-name">{SURFACE_META[category].chipLabel}</span>
        {surface.isFallback && (
          <span className="vsm-chip-fallback">{`From ${PLACEMENT_LABELS[surface.placement]}`}</span>
        )}
      </div>
    );
  };

  const renderZone = (zoneKey: VoiceInWindowZone) => {
    const zoneModel = mapModel.zones[zoneKey];
    const isOccupied = zoneModel.chips.length > 0;
    const zoneClass = `vsm-zone${isOccupied ? " is-occupied" : ""}${zoneModel.floating && isOccupied ? " is-float" : ""}`;
    return (
      <div key={zoneModel.zone} className={zoneClass}>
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
            type="button"
            className="btn rh-btn-sm"
            disabled={allTopCenter}
            aria-disabled={saving !== null || undefined}
            aria-busy={saving?.surface === "all" || undefined}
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
              <span>{`Tray popover · browser -> ${trayFallbackName}`}</span>
            )}
          </div>
        </div>

        <div className="vsm-canvas">
          {ZONE_ORDER.flatMap((zone) => {
            const nodes = [renderZone(zone)];
            if (zone === "top-right") {
              nodes.push(
                <div key="watermark" className="vsm-center-watermark">
                  <span>Mission Control workspace</span>
                </div>,
              );
            }
            if (zone === "bottom-left") {
              nodes.push(
                <div key="bottom-center" className="vsm-bottom-center">
                  {mapModel.hasTranscriptCapsule && (
                    <div className="vsm-ghost">Live transcript (Floating capsule)</div>
                  )}
                  {mapModel.hasStatusLine && <span className="vsm-status-line">Status line</span>}
                </div>,
              );
            }
            return nodes;
          })}
        </div>
      </div>

      <div className="vsm-rows">
        {VOICE_SURFACE_CATEGORIES.map((category) => {
          const meta = SURFACE_META[category];
          const controlId = voicePlacementControlId(category);
          const labelId = `${controlId}-label`;
          const surface = mapModel.surfaces[category];
          const badge = scopeBadgeFor(surface);
          return (
            <div key={category} className="vsm-row-group">
              <div className="kb-row vsm-row" role="group" aria-labelledby={labelId}>
                <div className="kb-row-text">
                  <label id={labelId} className="kb-row-label vsm-row-label" htmlFor={controlId}>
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
                      value={surface.placement}
                      aria-busy={saving?.surface === category || undefined}
                      onChange={(event) => handleSurfaceChange(category, event.target.value as VoiceSurfacePlacement)}
                    >
                      <optgroup label={floatingOptgroupLabel}>
                        <option value="top-center">
                          {desktopFloating ? meta.desktopTopCenterLabel : "Top center (in window, below top bar)"}
                        </option>
                        <option value="tray-popover">
                          {desktopFloating ? "Tray popover" : `Tray popover (renders at ${trayFallbackName} in browser)`}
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
          <strong>Browser fallback:</strong> {`Without desktop floating windows, Top center renders inside the window below the top bar and Tray popover falls back to ${trayFallbackName}.`}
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
