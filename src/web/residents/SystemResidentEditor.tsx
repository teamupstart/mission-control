import { useCallback, useContext, useEffect, useState } from "react";
import { resolveFeatureFlag } from "@shared/feature-flags.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { COPILOT_MEMORY_PRIVACY_NOTE, type CopilotStatus } from "@shared/copilot.ts";
import type { SessionContextNotice } from "@shared/types.ts";
import {
  applyProfileOverrides,
  copilotSettingsOverride,
  overriddenResidentFields,
  residentOverridesFromDraft,
  type ResidentProfileOverridesView,
} from "@shared/resident-overrides.ts";
import {
  canonicalResidentJson,
  type ResidentAgent,
  type ResidentMcpNativeSources,
  type ResidentProfile,
  type ResidentProfileRevision,
  type ResidentProfileSectionId,
  type ResidentRunSummary,
} from "@shared/residents.ts";
import type { PersonaView } from "@shared/workflow.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import { fetchCopilotStatus, fetchResidentOverrides, resetResidentOverrides, saveResidentOverrides } from "./api.ts";
import { RESIDENT_EDITOR_SECTIONS, type ResidentEditorSection } from "./editor-sections.tsx";
import { residentDraftProblem } from "./ResidentProfileEditor.tsx";
import { ResidentState } from "./ResidentState.tsx";
import { ResidentContextNotice } from "./ResidentContextNotice.tsx";

/** The editor cards an override may change. The rest are shown, read-only, for reference. */
/** How long after a due attempt, or between reads while one is in flight, the status is read again. */
const STATUS_REREAD_MS = 5_000;

const EDITABLE_CARDS: ReadonlySet<ResidentEditorSection["id"]> = new Set([
  "identity", "mode", "instructions", "execution", "loop", "schedule", "mcp",
]);

/** Each overridable field's name on its card, and the card its marker is drawn on. */
const FIELD_MARKERS: Readonly<Record<string, { card: ResidentEditorSection["id"]; label: string }>> = {
  "identity.name": { card: "identity", label: "Name" },
  "identity.referenceName": { card: "identity", label: "Reference name" },
  "identity.voice": { card: "identity", label: "Voice" },
  "instructions.markdown": { card: "instructions", label: "Instructions" },
  "execution.agent": { card: "execution", label: "Harness" },
  "execution.model": { card: "execution", label: "Model" },
  "execution.effort": { card: "execution", label: "Effort" },
  "loop.enabled": { card: "mode", label: "Mode" },
  "loop.delaySeconds": { card: "loop", label: "Cadence" },
  "loop.iterationCap": { card: "loop", label: "Iterations per 24 hours" },
  "loop.spendCapUsd": { card: "loop", label: "Spend per 24 hours (USD)" },
  "loop.contextThreshold": { card: "loop", label: "Compact at context (%)" },
  "loop.compactionFocus": { card: "loop", label: "Compaction focus" },
};

function markerFor(field: string): { card: ResidentEditorSection["id"]; label: string } {
  const known = FIELD_MARKERS[field];
  if (known) return known;
  const [section, key] = field.split(".") as [string, string];
  if (section === "schedule") return { card: "schedule", label: `Active hours (${key})` };
  if (section === "mcp") return { card: "mcp", label: `MCP servers (${key})` };
  return { card: section as ResidentEditorSection["id"], label: key };
}

/** A sentence on what the supervisor is doing with Copilot right now. */
function supervisionLine(status: CopilotStatus | null, live: boolean, unavailable: boolean, notice: SessionContextNotice | null = null): string {
  if (!status) {
    if (live) return "Running.";
    return unavailable ? "Could not read whether Copilot is running. Trying again…" : "Checking whether Copilot is running…";
  }
  if (status.stoppedReason) return `${status.stoppedReason} Save a change or restart Mission Control to try again.`;
  if (status.unavailableReason) return `Paused: ${status.unavailableReason}. Copilot checks again every 15 minutes and whenever Setup checks this machine.`;
  if (status.waitingForIdle === "restart") return "Restarting on its new settings as soon as it is idle.";
  if (status.waitingForIdle === "complete") return "Turned off: ending its run as soon as it is idle.";
  if (live && notice?.kind === "connectors_dropped") return "Running with Mission Control's tools only, for this run. Mission Control relaunches it a minute after its run ends.";
  if (live) return "Running. Mission Control relaunches it a minute after its run ends.";
  if (status.nextAttemptAt !== null) {
    const at = new Date(status.nextAttemptAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return status.failures > 0
      ? `Not running: launch attempt ${status.failures} failed. Retrying at ${at}.`
      : `Not running. Relaunching at ${at}.`;
  }
  return "Starting…";
}

/**
 * The Copilot section's editor: the shipped defaults with the operator's overrides on top (C5).
 *
 * The cards are the ordinary profile editor's, but a save writes only the fields that differ from
 * the defaults, so a field left alone follows the next release's default. Each overridden field is
 * marked on its card, and Reset to defaults removes every override. Mission Control starts and
 * restarts Copilot itself, so there is no Launch, Duplicate or Archive: a saved change restarts it
 * when it is next idle.
 */
export function SystemResidentEditor({ profile, personas, runs, contextNotices = [], onDirtyChange }: {
  profile: ResidentProfile;
  personas: readonly PersonaView[];
  /** This profile's live runs (at most one). */
  runs: readonly ResidentRunSummary[];
  /**
   * Why the live run started without its connectors, or why its last turn did not fit, from its
   * session (`Session.contextNotice`). Drawn under the status line for as long as it stands.
   */
  contextNotices?: readonly SessionContextNotice[];
  onDirtyChange?: (dirty: boolean) => void;
}): React.JSX.Element {
  const featureFlags = useContext(FeatureFlagsContext);
  const [view, setView] = useState<ResidentProfileOverridesView | null>(null);
  const [status, setStatus] = useState<CopilotStatus | null>(null);
  const [draft, setDraft] = useState<ResidentProfileRevision>(profile.settings);
  const [base, setBase] = useState(profile.revision);
  const [dirty, setDirtyState] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const setDirty = useCallback((next: boolean) => {
    setDirtyState(next);
    onDirtyChange?.(next);
  }, [onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  // A revision saved here or elsewhere replaces a clean draft and refreshes the overrides read.
  if (profile.revision !== base && !dirty) {
    setBase(profile.revision);
    setDraft(profile.settings);
  }
  useEffect(() => {
    let live = true;
    fetchResidentOverrides(profile.id)
      .then((next) => { if (live) setView(next); })
      .catch((cause: unknown) => { if (live) setError(cause instanceof Error ? cause.message : "Could not read Copilot's overrides"); });
    return () => { live = false; };
  }, [profile.id, profile.revision]);
  const liveRunId = runs[0]?.id ?? null;
  // While Copilot has no run and has not stopped, read again: when a scheduled attempt is due, or
  // shortly while one is in flight. A launch that fails creates no run, so nothing else would
  // replace a passed retry time with the next one, or with the reason relaunching stopped.
  // A read that fails is tried again too, so a passing outage cannot leave the line stuck.
  const [statusReads, setStatusReads] = useState(0);
  const [statusUnavailable, setStatusUnavailable] = useState(false);
  useEffect(() => {
    let live = true;
    fetchCopilotStatus()
      .then((next) => { if (live) { setStatus(next); setStatusUnavailable(false); } })
      .catch(() => { if (live) { setStatus(null); setStatusUnavailable(true); } });
    return () => { live = false; };
  }, [profile.revision, liveRunId, statusReads]);
  useEffect(() => {
    let wait: number;
    if (!status) {
      if (!statusUnavailable) return;
      wait = STATUS_REREAD_MS;
    } else {
      if (!status.enabled || status.runId !== null || status.stoppedReason !== null) return;
      wait = status.nextAttemptAt === null ? STATUS_REREAD_MS : Math.max(0, status.nextAttemptAt - Date.now()) + STATUS_REREAD_MS;
    }
    const timer = window.setTimeout(() => setStatusReads((reads) => reads + 1), wait);
    return () => window.clearTimeout(timer);
  }, [status, statusUnavailable, statusReads]);

  const overrides = view ? residentOverridesFromDraft(view.defaults, draft) : null;
  // A field outside the overridable set (a description, a loop prompt) cannot be saved: say so
  // rather than dropping the edit without a word.
  const unsaved = view && overrides
    && canonicalResidentJson(applyProfileOverrides(view.defaults, overrides)) !== canonicalResidentJson(draft)
    ? "Only the marked settings can be customized. Undo the other change to save."
    : null;
  const problem = residentDraftProblem(draft) ?? unsaved;
  const marked = overriddenResidentFields(dirty && overrides ? overrides : view?.overrides ?? {});
  const markersByCard = new Map<ResidentEditorSection["id"], string[]>();
  for (const field of marked) {
    const { card, label } = markerFor(field);
    markersByCard.set(card, [...(markersByCard.get(card) ?? []), label]);
  }
  const hasOverrides = Object.keys(view?.overrides ?? {}).length > 0;

  const update = <K extends ResidentProfileSectionId>(id: K, value: ResidentProfileRevision[K]): void => {
    setDraft((current) => ({ ...current, [id]: value }));
    setDirty(true);
    setError(null);
  };
  const changeHarness = (agent: ResidentAgent, nativeSources: ResidentMcpNativeSources): void => {
    setDraft((current) => ({ ...current, execution: { ...current.execution, agent, model: null, effort: null }, mcp: { ...current.mcp, nativeSources } }));
    setDirty(true);
    setError(null);
  };

  async function write(action: () => Promise<ResidentProfileOverridesView>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await action();
      setView(next);
      setDirty(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save Copilot's settings");
      // A refusal can mean the stored overrides moved on: read them again, so the next save
      // compares against what is stored now.
      fetchResidentOverrides(profile.id).then(setView, () => {});
    } finally {
      setBusy(false);
    }
  }
  const overridesRevision = view?.overridesRevision ?? 0;
  // Copilot's own settings (tips, wake time, teaching level) are not editor cards: a save keeps them.
  const save = () => overrides && write(() => saveResidentOverrides(profile.id, base, overridesRevision, {
    ...copilotSettingsOverride(view?.overrides),
    ...overrides,
  }));
  const reset = () => write(() => resetResidentOverrides(profile.id, base, overridesRevision));
  const discard = (): void => {
    setDraft(profile.settings);
    setBase(profile.revision);
    setDirty(false);
    setError(null);
  };

  return (
    <section className="resident-editor resident-profile-editor resident-system-editor" aria-label={`Resident profile ${profile.name}`}>
      <header className="resident-editor-head">
        <div>
          <h3>{profile.name}</h3>
          <p className="resident-editor-meta">
            {`Ships with Mission Control · revision ${base}${dirty ? " · unsaved changes" : ""}.`}
          </p>
        </div>
        <div className="resident-editor-actions">
          {dirty && (
            <Tooltip label="Throw away the unsaved changes">
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={discard}>Discard</button>
            </Tooltip>
          )}
          <Tooltip label={hasOverrides ? "Remove every customization and follow the shipped settings again" : "Nothing is customized"}>
            <button type="button" className="btn btn-ghost" disabled={busy || dirty || !hasOverrides} onClick={() => void reset()}>
              Reset to defaults
            </button>
          </Tooltip>
          <Tooltip label={problem ?? (dirty ? "Save your customizations; Copilot restarts on them when it is next idle" : "Nothing to save")}>
            <button type="button" className="btn btn-primary" disabled={busy || !dirty || problem !== null || !view} onClick={() => void save()}>
              {busy ? "Saving…" : "Save"}
            </button>
          </Tooltip>
        </div>
      </header>
      <p className="resident-builtin-note">
        Mission Control runs {profile.name} for you and restarts it when it ends. Your
        customizations sit on top of the settings it ships with: an upgrade updates every setting
        you have not changed, and Reset to defaults removes them all. Its Persona and knowledge are
        Mission Control&apos;s and cannot be edited. {COPILOT_MEMORY_PRIVACY_NOTE}
      </p>
      <p className="resident-system-status" role="status">{supervisionLine(status, runs.length > 0, statusUnavailable, contextNotices.find((notice) => notice.kind === "connectors_dropped") ?? null)}</p>
      {runs.length > 0 && <ResidentContextNotice notices={contextNotices} />}
      {error && <p className="resident-error" role="alert">{error}</p>}
      {!error && dirty && problem && <p className="field-hint resident-problem">{problem}</p>}
      <div className="resident-cards">
        {RESIDENT_EDITOR_SECTIONS.filter(({ hidden }) => !hidden?.(draft)).map(({ id, title, blurb, Body }) => {
          const markers = markersByCard.get(id) ?? [];
          return (
            <section key={id} className={`resident-section resident-editor-card resident-editor-card-${id}`} aria-labelledby={`resident-section-${id}`}>
              <h4 id={`resident-section-${id}`}>{typeof title === "function" ? title(draft) : title}</h4>
              <p className="resident-section-blurb">
                {id === "identity" && resolveFeatureFlag(VOICE_FLAG, featureFlags)
                  ? "Residents are addressed by their profile name unless a reference name is set."
                  : typeof blurb === "function" ? blurb(draft) : blurb}
              </p>
              {markers.length > 0 && (
                <ul className="resident-override-markers" aria-label={`Customized in ${typeof title === "function" ? title(draft) : title}`}>
                  {markers.map((label) => <li key={label} className="resident-override-marker">Overridden: {label}</li>)}
                </ul>
              )}
              <Body
                draft={draft}
                update={update}
                changeHarness={changeHarness}
                personas={personas}
                disabled={busy || !EDITABLE_CARDS.has(id)}
                profileId={profile.id}
                systemResident
              />
            </section>
          );
        })}
        <ResidentState key={profile.id} profileId={profile.id} profileName={profile.name} system />
      </div>
    </section>
  );
}
