import { useContext, useEffect, useMemo, useState } from "react";
import {
  RESIDENT_WEEKDAYS,
  RESIDENT_WORKDAYS,
  residentActiveWindowAt,
  residentNextActiveAt,
  residentScheduleSummary,
  residentWakeOpeningLabel,
  type ResidentScheduleSection,
} from "@shared/resident-schedule.ts";
import { ResidentDrawerInertNote } from "../components/ResidentPlacementPanel.tsx";
import { residentModelSpendAvailable } from "@shared/resident-spend.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import { useOfferedResidentAgents } from "./offered-agents.ts";
import {
  RESIDENT_LIMITS,
  RESIDENT_MARKER_COLORS,
  RESIDENT_MARKER_LABEL_MAX,
  RESIDENT_REMOTE_CONTROL_HARNESS_REFUSAL,
  defaultResidentMarkerLabel,
  newResidentMcpSettings,
  residentCadenceLabel,
  residentLoopInvalidFields,
  residentLoops,
  residentMarkerColor,
  residentMcpRefKey,
  residentModelDisplay,
  residentRemoteControlOffered,
  residentRemoteControlOn,
  type ResidentAgent,
  type ResidentMcpNativeSources,
  type ResidentMcpServerRef,
  type ResidentProfileRevision,
  type ResidentProfileSectionId,
} from "@shared/residents.ts";
import type { ThinkingLevel } from "@shared/types.ts";
import { personaChoiceLabel, personaChoicesForDisplay, personasForDisplay, type PersonaView } from "@shared/workflow.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import { missionRouteHash } from "../workflows/useWorkflowRoute.ts";
import { AttachedRepoChips } from "../components/AttachedRepoChips.tsx";
import { RepoCombobox } from "../components/RepoCombobox.tsx";
import { fetchRepos } from "../lib/api.ts";
import { ModelCatalogNotice, ModelCatalogOptions, resolveResidentModelCatalog, useHarnessModelCatalogs } from "../model-catalog.tsx";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { REMOTE_CONTROL_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { SpokenNameField } from "../components/SpokenNameField.tsx";
import { rosterWithout, VoiceRosterContext } from "../lib/voice-roster.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { residentSpokenNameKey } from "@shared/voice-names.ts";
import { SPEAKER_VOICE_IDS, speakerVoiceName, VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { useSpeaker } from "../components/SpeakerToggle.tsx";
import { residentAccentStyle } from "./marker.ts";
import { McpAllSourcesConfirm } from "./McpAllSourcesConfirm.tsx";
import { ResidentFallbackFields } from "./ResidentFallbackFields.tsx";
import { RESIDENT_MODES } from "./ResidentModeChip.tsx";
import { residentMcpRefTarget, residentMcpSelectable, useResidentMcpCatalog } from "./mcp-catalog.ts";

/**
 * What Compaction focus adds to, and what every compaction is followed by. The daemon sends a
 * built-in focus with each resident `/compact` (`residentCompactionFocus`) and restates the
 * standing task on the first wake after any compaction, so an empty field is not "no focus".
 */
const RESIDENT_COMPACTION_FOCUS_HINT = "Added to the built-in focus, which asks the summary to keep the standing task and your instructions word for word. Claude Code uses it; Codex compacts without one. After any compaction, the next wake restates the standing task in full.";

/** What every section editor is handed. Harness changes also set the native MCP mode. */
export interface ResidentEditorSectionProps {
  draft: ResidentProfileRevision;
  update: <K extends ResidentProfileSectionId>(id: K, value: ResidentProfileRevision[K]) => void;
  changeHarness: (agent: ResidentAgent, nativeSources: ResidentMcpNativeSources) => void;
  /** The MCP section still uses the defaults of a fresh, unseeded draft. */
  useMcpDefault?: boolean;
  personas: readonly PersonaView[];
  disabled: boolean;
  /** Resolved by the editor using the same default ladder as launch. */
  spendUnavailable?: string | null;
  /** Open the Library's blank Persona editor. Absent where the editor cannot navigate. */
  onCreatePersona?: () => void;
  /** The profile being edited, or null for a new one: its own roster entry is not a clash. */
  profileId?: string | null;
  /** Copilot's editor: settings no system resident has (Remote Control, D27) are not drawn. */
  systemResident?: boolean;
}

/**
 * The Persona picker's last option. A `<select>` cannot hold a link, so choosing this option
 * navigates instead of writing the draft; the draft keeps the Persona it already had.
 */
const CREATE_PERSONA_OPTION = "__create-persona__";

/**
 * One section of the resident profile editor.
 *
 * `id` is the `RESIDENT_PROFILE_SECTIONS` key it edits, so the editor and the schema name the
 * same sections. Later phases append an entry here beside the section they add to the schema;
 * none edits another's entry.
 */
export interface ResidentEditorSection {
  /**
   * The schema section it edits, or `mode`: the loop's on/off switch, drawn as a card of its own
   * at the top of the profile though it is stored in the `loop` section.
   */
  id: ResidentProfileSectionId | "mode";
  /** A heading, or one that follows the draft (Loop and guardrails reads Compaction when on call). */
  title: string | ((draft: ResidentProfileRevision) => string);
  /** One line under the heading saying what the section decides. */
  blurb: string | ((draft: ResidentProfileRevision) => string);
  Body: (props: ResidentEditorSectionProps) => React.JSX.Element;
  /** Hide the card for this draft, keeping what it holds for when it comes back. */
  hidden?: (draft: ResidentProfileRevision) => boolean;
}

/**
 * The resident's mode: on a loop, or on call. Stored as `loop.enabled`. The settings that only
 * mean something on a loop are hidden when it is off and kept for when it is turned back on.
 */
function ModeSection({ draft, update, disabled }: ResidentEditorSectionProps): React.JSX.Element {
  const loops = residentLoops(draft.loop);
  const choose = (enabled: boolean) => update("loop", { ...draft.loop, enabled });
  return <div className="resident-fields resident-mode">
    <div className="resident-mode-options" role="radiogroup" aria-label="Mode">
      {([[true, RESIDENT_MODES.loop], [false, RESIDENT_MODES.onCall]] as const).map(([enabled, mode]) => (
        <label key={mode.chip} className={`resident-mode-option${loops === enabled ? " is-selected" : ""}`}>
          <Tooltip label={enabled ? "Wake on the profile's cadence with the loop prompt" : "Act only when you message it, answer or review"}>
            <input type="radio" name="resident-mode" checked={loops === enabled} disabled={disabled} onChange={() => choose(enabled)} />
          </Tooltip>
          {mode.title}
          <span className="field-hint resident-mode-detail">{enabled ? `Wakes every ${residentCadenceLabel(draft.loop.delaySeconds, "long")} with the loop prompt and paces itself.` : mode.detail}</span>
        </label>
      ))}
    </div>
    {!loops && <p className="field-hint resident-mode-note">
      If its Persona or instructions describe recurring check-ins, it is told at launch that its loop is off and to act only when
      you message it. No loop prompt, no requested wakes, and no iteration or spend caps or active hours apply.
    </p>}
  </div>;
}

/**
 * The resident's speaker voice and its mute (`voice-spoken-replies`). The voice is part of the
 * revision, so it applies from the next launch; the mute is a live preference applied at once.
 */
function ResidentSpeakerFields({ draft, update, disabled, profileId }: Pick<ResidentEditorSectionProps, "draft" | "update" | "disabled"> & { profileId: string | null }): React.JSX.Element {
  const { speaker, setMuted, busy, error } = useSpeaker(profileId ? { resident: profileId } : null);
  const chosen = draft.identity.voice;
  const assigned = speaker && !chosen ? speaker.voiceId : null;
  return <>
    <label className="field resident-speaker-voice">
      <span className="field-label">Speaker voice</span>
      <Tooltip label="The Mission Control voice this resident announces inbox items in. Takes effect at its next launch.">
        <select className="field-input" value={chosen ?? ""} disabled={disabled}
          onChange={(event) => update("identity", { ...draft.identity, voice: event.target.value })}>
          {!chosen && <option value="">{assigned ? `Assigned: ${speakerVoiceName(assigned)}` : "Chosen at random once"}</option>}
          {SPEAKER_VOICE_IDS.map((id) => <option key={id} value={id}>{speakerVoiceName(id)}</option>)}
        </select>
      </Tooltip>
      <span className="field-hint">A running resident keeps the voice it launched with.{speaker?.unavailable ? ` Silent for now: ${speaker.unavailable}` : ""}</span>
    </label>
    {profileId && <label className="field resident-speaker-mute">
      <span className="field-label">Spoken announcements</span>
      <Tooltip label={speaker?.muted ? "Let this resident announce inbox items aloud again" : "Silence this resident's announcements now. Its inbox items still arrive."}>
        <span className="resident-speaker-mute-row">
          <input type="checkbox" checked={speaker?.muted ?? false} disabled={!speaker || busy}
            onChange={(event) => void setMuted(event.target.checked)} aria-label="Mute this resident's announcements" />
          <span>Mute, applied now to every launch</span>
        </span>
      </Tooltip>
      {error && <span className="settings-error" role="alert">{error}</span>}
    </label>}
  </>;
}

function IdentitySection({ draft, update, disabled, profileId = null }: ResidentEditorSectionProps): React.JSX.Element {
  const voiceNames = useFeatureFlag(VOICE_FLAG);
  const announcements = useFeatureFlag(VOICE_SPOKEN_REPLIES_FLAG);
  const voiceRoster = useContext(VoiceRosterContext);
  const roster = useMemo(
    () => rosterWithout(voiceRoster, profileId ? residentSpokenNameKey(profileId) : null),
    [voiceRoster, profileId],
  );
  return (
    <div className={voiceNames ? "resident-fields resident-spoken-identity" : "resident-fields"}>
      <label className="field">
        <span className="field-label">Name</span>
        <input
          className="field-input"
          value={draft.identity.name}
          maxLength={RESIDENT_LIMITS.nameLength}
          disabled={disabled}
          placeholder="Triage Bot"
          onChange={(event) => update("identity", { ...draft.identity, name: event.target.value })}
        />
      </label>
      {/* Behind the voice preview. A saved reference name stays on the profile either way. */}
      {voiceNames && (
        <SpokenNameField
          className="resident-reference-name"
          referenceName
          label="Reference name"
          example="cut the release"
          value={draft.identity.referenceName ?? ""}
          disabled={disabled}
          roster={roster}
          placeholder={`Said instead of ${draft.identity.name.trim() || "the name"}`}
          // Saved blank when cleared, never dropped: a save that omits the key would keep the
          // previous revision's reference name.
          onChange={(value) => update("identity", { ...draft.identity, referenceName: value })}
        />
      )}
      {voiceNames && announcements && <ResidentSpeakerFields draft={draft} update={update} disabled={disabled} profileId={profileId} />}
      <label className="field resident-description">
        <span className="field-label">
          Description <span className="field-hint">optional</span>
        </span>
        <input
          className="field-input"
          value={draft.identity.description}
          maxLength={RESIDENT_LIMITS.descriptionLength}
          disabled={disabled}
          placeholder="What this resident is for"
          onChange={(event) => update("identity", { ...draft.identity, description: event.target.value })}
        />
      </label>
    </div>
  );
}

function PersonaSection({ draft, update, personas, disabled, onCreatePersona }: ResidentEditorSectionProps): React.JSX.Element {
  const { personaId } = draft.persona;
  // The same list every other Persona picker offers, keeping the profile's own choice when it has
  // since been archived, or is a built-in shadowed by an operator Persona of the same name: the
  // daemon still resolves a shadowed built-in by id, so the built-in Sidekick keeps its Persona.
  const choices = personaChoicesForDisplay(personas, personaId ? [personaId] : []);
  const selected = personas.find((persona) => persona.id === personaId) ?? null;
  const listed = !personaId || choices.some(({ persona }) => persona.id === personaId);
  // The Library lists what `personasForDisplay` keeps: archived Personas stay, but a built-in
  // shadowed by an operator Persona of the same name does not, so its id opens nothing there.
  const openable = selected !== null && personasForDisplay(personas).some((persona) => persona.id === selected.id);
  return (
    <div className="resident-fields">
      <label className="field">
        <span className="field-label">
          Persona <span className="field-hint">optional</span>
        </span>
        <Tooltip label="The Library Persona whose guidance becomes this resident's standing role, or none to run on the profile instructions alone">
          <select
            className="field-input"
            value={draft.persona.personaId}
            disabled={disabled}
            onChange={(event) => {
              if (event.target.value === CREATE_PERSONA_OPTION) onCreatePersona?.();
              else update("persona", { personaId: event.target.value });
            }}
          >
            <option value="">No Persona</option>
            {!listed && (
              <option value={personaId} disabled>A Persona that no longer exists</option>
            )}
            {choices.map(({ persona, retained }) => (
              <option key={persona.id} value={persona.id} disabled={persona.archivedAt !== null}>
                {personaChoiceLabel(persona, retained)}{persona.builtin && !retained ? " · built-in" : ""}
              </option>
            ))}
            {onCreatePersona && <option value={CREATE_PERSONA_OPTION}>＋ Create a new Persona…</option>}
          </select>
        </Tooltip>
      </label>
      {selected?.description && <p className="field-hint resident-persona-blurb">{selected.description}</p>}
      {selected && openable && (
        // A plain link, so the router's own hashchange handling (and its unsaved-changes gate)
        // applies, and a modified click still opens the Persona in a new tab.
        <Tooltip label={`Open ${selected.name} in the Library`}>
          <a
            className="resident-persona-link"
            href={missionRouteHash({ page: "library", shelf: "personas", assetId: selected.id })}
          >
            View {selected.name} in the Library
          </a>
        </Tooltip>
      )}
    </div>
  );
}

function InstructionsSection({ draft, update, disabled }: ResidentEditorSectionProps): React.JSX.Element {
  return (
    <label className="field">
      <span className="field-label">
        Profile instructions <span className="field-hint">Markdown, after any Persona</span>
      </span>
      <textarea
        className="field-input field-textarea resident-instructions"
        value={draft.instructions.markdown}
        maxLength={RESIDENT_LIMITS.instructionsLength}
        disabled={disabled}
        placeholder="Watch the fleet and summarize blockers…"
        onChange={(event) => update("instructions", { markdown: event.target.value })}
      />
    </label>
  );
}

function ExecutionSection({ draft, update, changeHarness, useMcpDefault, disabled, spendUnavailable }: ResidentEditorSectionProps): React.JSX.Element {
  const { agent, model, effort } = draft.execution;
  const { snapshot: modelCatalogSnapshot } = useHarnessModelCatalogs();
  const levels = capabilitiesFor(agent).effort?.levels ?? [];
  const [pendingHarness, setPendingHarness] = useState<ResidentAgent | null>(null);
  // A preview harness is offered only while its flag is on, but a saved choice stays listed.
  // A system resident runs only on a harness that can withhold its built-in tools; a saved
  // choice stays listed, as above, so the daemon's refusal can name it.
  const harnesses = useOfferedResidentAgents([agent])
    .filter((id) => id === agent || draft.identity.system !== true || capabilitiesFor(id).builtinToolAllowlist);
  const pendingSources = pendingHarness && capabilitiesFor(pendingHarness).mcpSelection?.allNativeSources;
  const chooseHarness = (next: ResidentAgent): void => {
    if (next === agent) return;
    if (useMcpDefault) {
      changeHarness(next, newResidentMcpSettings(next).nativeSources);
    } else if (draft.mcp.nativeSources === "all" && capabilitiesFor(next).mcpSelection?.allNativeSources) {
      setPendingHarness(next);
    } else {
      changeHarness(next, "pinned");
    }
  };
  return (<>
    <div className="resident-fields resident-fields-row">
      <label className="field">
        <span className="field-label">Harness</span>
        <Tooltip label="Which harness runs this resident, always in the Agent SDK">
          <select
            className="field-input"
            value={agent}
            disabled={disabled}
            onChange={(event) => chooseHarness(event.target.value as ResidentAgent)}
          >
            {harnesses.map((id) => (
              <option key={id} value={id}>{AGENT_IDENTITY[id].label}</option>
            ))}
          </select>
        </Tooltip>
      </label>
      <label className="field">
        <span className="field-label">Model</span>
        <Tooltip label="The model this resident launches with; a family choice follows the latest release, and unset uses the harness default">
          <select
            className="field-input"
            id="resident-model"
            aria-describedby={spendUnavailable ? "resident-model-spend" : undefined}
            aria-invalid={!!spendUnavailable && draft.loop.spendCapUsd !== null}
            value={model ?? ""}
            disabled={disabled}
            onChange={(event) => update("execution", { ...draft.execution, model: event.target.value || null })}
          >
            <option value="">harness default</option>
            <ModelCatalogOptions catalog={resolveResidentModelCatalog(modelCatalogSnapshot.catalogs[agent], agent, model ?? "")}
              optionSuffix={(choice) => !residentLoops(draft.loop) || residentModelSpendAvailable(agent, choice.id) ? null : "spend cap unavailable"} />
          </select>
        </Tooltip>
      </label>
      <label className="field">
        <span className="field-label">Effort</span>
        <Tooltip label="How much reasoning effort each turn spends; the harness default when unset">
          <select
            className="field-input"
            value={effort ?? ""}
            disabled={disabled || levels.length === 0}
            onChange={(event) =>
              update("execution", { ...draft.execution, effort: (event.target.value || null) as ThinkingLevel | null })}
          >
            <option value="">harness default</option>
            {levels.map((level) => (
              <option key={level} value={level}>{level}</option>
            ))}
          </select>
        </Tooltip>
      </label>
      {spendUnavailable && <p id="resident-model-spend" className="field-hint resident-problem" role="status">
        {spendUnavailable}
      </p>}
      <ModelCatalogNotice agent={agent} />
      {pendingHarness && pendingSources && (
        <McpAllSourcesConfirm
          harness={AGENT_IDENTITY[pendingHarness].label}
          sources={pendingSources.sources}
          changingHarness
          onClose={() => setPendingHarness(null)}
          onConfirm={() => {
            if (disabled) return;
            changeHarness(pendingHarness, "all");
            setPendingHarness(null);
          }}
        />
      )}
    </div>
    {/* A system resident has no fallback: one must run on another harness, and only a harness
        that can withhold its built-in tools may run a system resident. */}
    {draft.identity.system !== true && <ResidentFallbackFields draft={draft} disabled={disabled}
      onChange={(fallback) => update("execution", { ...draft.execution, fallback })} />}
  </>);
}

function WorkspaceSection({ draft, update, disabled }: ResidentEditorSectionProps): React.JSX.Element {
  const [repos, setRepos] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    void fetchRepos().then((list) => {
      if (live) setRepos(list);
    });
    return () => {
      live = false;
    };
  }, []);
  const { defaultRepoRoot, additionalRepoRoots } = draft.workspace;
  // Attached repositories need a primary, so clearing the primary detaches them in the same
  // write rather than leaving a profile the daemon would refuse to save.
  const setPrimary = (value: string | null): void =>
    update("workspace", { defaultRepoRoot: value, additionalRepoRoots: value ? additionalRepoRoots : [] });
  const canAttach = capabilitiesFor(draft.execution.agent).multiRepoDispatch !== null;
  return (
    <div className="field">
      <label className="field-label" htmlFor="resident-default-repo">
        Default repository <span className="field-hint">pre-filled at launch</span>
      </label>
      <RepoCombobox
        placeholder="No repository"
        id="resident-default-repo"
        repos={repos}
        value={defaultRepoRoot ?? ""}
        disabled={disabled}
        onChange={(value) => setPrimary(value.trim() ? value : null)}
      />
      <Tooltip label="Clear the default repository for this resident profile">
        <button type="button" className="btn btn-ghost" disabled={disabled} onClick={() => setPrimary(null)}>No repository</button>
      </Tooltip>
      {defaultRepoRoot && (canAttach || additionalRepoRoots.length > 0) && (
        <AttachedRepoChips
          primary={defaultRepoRoot}
          attached={additionalRepoRoots}
          repos={repos}
          canAttach={canAttach}
          disabled={disabled}
          attachLabel="Attach this repo to every launch of this profile"
          onChange={(next) => update("workspace", { defaultRepoRoot, additionalRepoRoots: next })}
        />
      )}
      {additionalRepoRoots.length > 0 && (
        <span className="field-hint">
          Each launch gets one worktree per repo, with write access to all of them. Each repo the
          resident changes gets its own pull request.
        </span>
      )}
    </div>
  );
}

/**
 * The board card this profile's next launch draws: its glow, its chip, and where it sorts. A pinned
 * resident sits above its neighbours, so the preview shows the pin as an order, not only a glyph.
 */
function ResidentBoardPreview({ draft }: { draft: ResidentProfileRevision }): React.JSX.Element {
  const { board, execution } = draft;
  const label = board.label?.trim() || defaultResidentMarkerLabel(draft.identity.name);
  const neighbour = <div className="resident-board-preview-ghost" aria-hidden />;
  return (
    <div className="resident-board-preview" role="group" aria-label="Board card preview">
      {!board.pin && neighbour}
      <div className="resident-board-preview-card" style={residentAccentStyle(residentMarkerColor(board.colorId))}>
        <span className="resident-chip">
          {board.pin && <span className="resident-chip-pin" aria-label="pinned">⤒</span>}
          {label}
        </span>
        <strong className="resident-board-preview-name">{draft.identity.name.trim() || "New resident"}</strong>
        <span className="resident-board-preview-meta">
          {AGENT_IDENTITY[execution.agent].label} · {residentModelDisplay(execution.model) ?? "harness default"}
        </span>
      </div>
      {neighbour}
    </div>
  );
}

function BoardSection({ draft, update, disabled }: ResidentEditorSectionProps): React.JSX.Element {
  const board = draft.board;
  const colorId = residentMarkerColor(board.colorId);
  const derived = defaultResidentMarkerLabel(draft.identity.name);
  return (
    <div className="resident-fields">
      <div className="field">
        <span className="field-label" id="resident-marker-color-label">Marker color</span>
        <div className="resident-swatches" role="radiogroup" aria-labelledby="resident-marker-color-label">
          {RESIDENT_MARKER_COLORS.map((color) => (
            <Tooltip key={color.id} label={`${color.label} border glow`}>
              <button
                type="button"
                role="radio"
                aria-checked={color.id === colorId}
                aria-label={color.label}
                className={`resident-swatch${color.id === colorId ? " active" : ""}`}
                style={residentAccentStyle(color.id)}
                disabled={disabled}
                onClick={() => update("board", { ...board, colorId: color.id })}
              />
            </Tooltip>
          ))}
        </div>
      </div>
      <div className="resident-fields-row">
        <label className="field">
          <span className="field-label">
            Marker label <span className="field-hint">up to {RESIDENT_MARKER_LABEL_MAX} characters</span>
          </span>
          <input
            className="field-input resident-marker-label"
            value={board.label ?? ""}
            maxLength={RESIDENT_MARKER_LABEL_MAX}
            disabled={disabled}
            placeholder={derived}
            onChange={(event) => update("board", { ...board, label: event.target.value.trim() ? event.target.value : null })}
          />
        </label>
        <label className="alert-row resident-pin">
          <Tooltip label="Sort this resident's sessions first in their board column and Console rail group">
            <input
              type="checkbox"
              checked={board.pin}
              disabled={disabled}
              onChange={(event) => update("board", { ...board, pin: event.target.checked })}
            />
          </Tooltip>
          <span>Pin to top of column</span>
        </label>
      </div>
      <ResidentDrawerInertNote what="Pin to top of column" />
      <ResidentBoardPreview draft={draft} />
      <p className="field-hint">Running residents keep the marker they launched with.</p>
    </div>
  );
}

function AuthoritySection({ draft, update, disabled, systemResident }: ResidentEditorSectionProps): React.JSX.Element {
  const remoteControl = useFeatureFlag(REMOTE_CONTROL_FLAG_ID) && !systemResident;
  return (
    <div className="resident-fields">
      {draft.authority.inspectOtherSessions && (
        <p className="field-hint">A desktop Launch click grants read-only inspection of other sessions and workflows.</p>
      )}
      <label className="alert-row resident-authority">
        <Tooltip label="Let this resident's run read and steer your other live sessions, when you launch it with a click in the desktop app">
          <input
            type="checkbox"
            checked={draft.authority.controlOtherSessions}
            disabled={disabled}
            onChange={(event) => update("authority", { controlOtherSessions: event.target.checked })}
          />
        </Tooltip>
        <span>Control other sessions</span>
      </label>
      <p className="field-hint">
        Off by default. Only your Launch click in the Mission Control desktop app grants it, to that
        run: it lasts through a restart until the resident's conversation changes or you turn it off
        from its session control menu. A launch from the browser, or from anywhere else, starts
        without session control and says so.
      </p>
      {remoteControl && <ResidentRemoteControlField draft={draft} update={update} disabled={disabled} />}
    </div>
  );
}

/**
 * "Remote Control on while running" (`remote-control` preview; picked mock-up view 4): a checkbox
 * after Control other sessions. Saving it newly on asks first (`ResidentRemoteControlConfirm`).
 * Unavailable on a harness whose Agent SDK driver has no Remote Control.
 */
function ResidentRemoteControlField({ draft, update, disabled }: Pick<ResidentEditorSectionProps, "draft" | "update" | "disabled">): React.JSX.Element {
  const offered = residentRemoteControlOffered(draft.execution.agent);
  const on = offered && residentRemoteControlOn(draft);
  return (
    <>
      <label className={`alert-row resident-authority resident-remote-control${offered ? "" : " is-unavailable"}`}>
        <Tooltip label={offered
          ? "Turn on Remote Control as each run starts, so you can reach it from claude.ai or the Claude app"
          : RESIDENT_REMOTE_CONTROL_HARNESS_REFUSAL}>
          <input
            type="checkbox"
            checked={on}
            disabled={disabled || !offered}
            onChange={(event) => update("remoteControl", { ...draft.remoteControl, onWhileRunning: event.target.checked })}
          />
        </Tooltip>
        <span>Remote Control on while running</span>
      </label>
      <p className="field-hint">
        {offered
          ? "Each run turns on Remote Control when it starts, so you can steer it from claude.ai or the Claude app. Anyone signed in to your claude.ai account can open and steer each run of this resident. Turning it off on a running session lasts until that run ends."
          : RESIDENT_REMOTE_CONTROL_HARNESS_REFUSAL}
      </p>
    </>
  );
}

function McpSection({ draft, update, disabled }: ResidentEditorSectionProps): React.JSX.Element {
  const { catalog, error } = useResidentMcpCatalog();
  const [choice, setChoice] = useState("");
  const [confirmingAll, setConfirmingAll] = useState(false);
  const agent = draft.execution.agent;
  const label = AGENT_IDENTITY[agent].label;
  const mcp = draft.mcp;
  const selectable = residentMcpSelectable(catalog, agent);
  const allSources = capabilitiesFor(agent).mcpSelection?.allNativeSources;
  const claudeConnectors = allSources?.mechanism === "lift-strict-mcp-config";
  const importsAll = mcp.nativeSources === "all";
  const chosen = new Set(mcp.selected.map(residentMcpRefKey));
  const harness = catalog?.harnesses.find((row) => row.agent === agent) ?? null;
  const options: Array<{ key: string; label: string; ref: ResidentMcpServerRef; group: "global" | "custom"; unavailable: string | null }> = [
    // With all native sources the harness loads its global servers itself: only custom ones add.
    ...(importsAll ? [] : harness?.servers ?? []).map((server) => ({
      ref: { source: "global" as const, agent, name: server.name },
      label: server.name,
      group: "global" as const,
      unavailable: server.unavailable,
    })),
    ...(catalog?.custom ?? [])
      .filter((server) => server.harnesses.includes(agent))
      .map((server) => ({ ref: { source: "custom" as const, id: server.id }, label: server.name, group: "custom" as const, unavailable: null })),
  ]
    .map((option) => ({ ...option, key: residentMcpRefKey(option.ref) }))
    .filter((option) => !chosen.has(option.key));
  const set = (next: typeof mcp): void => update("mcp", next);
  const add = (): void => {
    const option = options.find((candidate) => candidate.key === choice);
    if (!option) return;
    set({ ...mcp, selected: [...mcp.selected, option.ref] });
    setChoice("");
  };
  const locked = disabled || selectable === false;
  return (
    <div className="resident-fields">
      {error && <p role="alert" className="resident-error">{error}</p>}
      {selectable === false && (
        <p className="resident-skill-notice">
          Residents on {label} cannot choose MCP servers: no measured launch control pins the set.
          They start with the harness's own servers.
        </p>
      )}
      {(allSources || importsAll) && (
        <fieldset className="resident-mcp-sources">
          <legend className="field-label">Server set</legend>
          <label className="alert-row">
            <Tooltip label="Start on the exact set this profile resolves at launch, which every resume keeps">
              <input
                type="radio"
                name="resident-mcp-native-sources"
                checked={!importsAll}
                disabled={locked}
                onChange={() => set({ ...mcp, nativeSources: "pinned" })}
              />
            </Tooltip>
            <span>Pinned at launch</span>
          </label>
          <label className="alert-row">
            <Tooltip label={allSources ? `Start on everything ${label} loads natively, read again at every start` : `${label} cannot start a resident on all of its native MCP sources`}>
              <input
                type="radio"
                name="resident-mcp-native-sources"
                checked={importsAll}
                disabled={locked || !allSources}
                // Widening an autonomous resident's reach is confirmed first; the radio stays on
                // Pinned until the operator says yes.
                onChange={() => setConfirmingAll(true)}
              />
            </Tooltip>
            <span>All native sources (not pinned)</span>
          </label>
        </fieldset>
      )}
      {importsAll && claudeConnectors && (
        <div>
          <label className="alert-row">
            <Tooltip label="Keep plugin MCP servers enabled while disabling all claude.ai connectors for this resident">
              <input
                type="checkbox"
                checked={mcp.disableClaudeAiConnectors === true}
                disabled={locked}
                onChange={(event) => set({ ...mcp, disableClaudeAiConnectors: event.target.checked })}
              />
            </Tooltip>
            <span>Disable claude.ai connectors</span>
          </label>
          <p className="field-hint">
            Use this if plugin MCP tools disappear because they duplicate claude.ai connectors.
            Installed plugin servers still load. All claude.ai connectors are disabled for this
            resident, including Claude Docs. Applies on the next launch.
          </p>
        </div>
      )}
      {importsAll ? (
        allSources ? (
          <p className="field-hint">
            {label} loads native MCP servers and their saved logins at every start.
            {claudeConnectors && " The connector preference above applies."} Mission Control's server
            and the custom servers below are required. The set is not pinned: native changes reach
            the resident at its next start or resume.
          </p>
        ) : (
          <p role="alert" className="field-hint resident-problem resident-mcp-unavailable">
            {label} cannot start a resident on all of its native MCP sources. Choose Pinned at launch to save this profile.
          </p>
        )
      ) : (
        <>
          <label className="alert-row resident-mcp-inherit">
            <Tooltip label={`Start with every global MCP server ${label} configures at launch, plus the selection below`}>
              <input
                type="checkbox"
                checked={mcp.inheritDefaults}
                disabled={locked}
                onChange={(event) => set({ ...mcp, inheritDefaults: event.target.checked })}
              />
            </Tooltip>
            <span>Inherit harness defaults</span>
          </label>
          <p className="field-hint">
            {mcp.inheritDefaults
              ? `Every global server ${label} has when the resident launches, plus the selection.`
              : "Only the selection."}{" "}
            Mission Control's own server is always attached. A running resident keeps the set it
            launched with.
          </p>
          {allSources?.mechanism === "codex-native-home" && (
            <p className="field-hint">
              Choose All native sources to use Codex's saved MCP logins.
            </p>
          )}
        </>
      )}
      <ul className="resident-mcp-selected" aria-label="Selected MCP servers">
        {mcp.selected.map((ref, index) => {
          const target = residentMcpRefTarget(catalog, ref);
          const problem = ref.source === "global" && ref.agent !== agent
            ? `belongs to ${AGENT_IDENTITY[ref.agent].label}`
            : catalog && !target
              ? "no longer exists"
              : target?.kind === "global"
                ? importsAll ? null : target.server.unavailable
                : target?.kind === "custom" && !target.server.harnesses.includes(agent)
                  ? `does not apply to ${label}`
                  : null;
          const name = target?.server.name ?? (ref.source === "global" ? ref.name : "Custom server");
          return (
            <li key={residentMcpRefKey(ref)}>
              <span className="resident-mcp-name">{name}</span>
              <span className="resident-editor-meta">{ref.source === "global" ? "global" : "custom"}</span>
              {problem && <span className="resident-mcp-unavailable">{problem}</span>}
              {!problem && importsAll && ref.source === "global" && (
                <span className="resident-editor-meta">loads natively</span>
              )}
              <Tooltip label={`Remove ${name} from this profile`}>
                <button
                  type="button"
                  className="btn btn-quiet"
                  aria-label={`Remove MCP server ${name}`}
                  disabled={disabled}
                  onClick={() => set({ ...mcp, selected: mcp.selected.filter((_, at) => at !== index) })}
                >
                  Remove
                </button>
              </Tooltip>
            </li>
          );
        })}
        {mcp.selected.length === 0 && <li className="resident-section-blurb">None selected.</li>}
      </ul>
      <div className="resident-mcp-add">
        <label className="field">
          <span className="field-label">Add an MCP server</span>
          <Tooltip label={importsAll ? `A custom server that applies to ${label}` : `A global server ${label} configures, or a custom server that applies to ${label}`}>
            <select className="field-input" value={choice} disabled={locked || options.length === 0} onChange={(event) => setChoice(event.target.value)}>
              <option value="">{catalog ? (options.length ? "Choose a server…" : "No more servers") : "Loading…"}</option>
              {!importsAll && (
                <optgroup label={`${label} global`}>
                  {options.filter((option) => option.group === "global").map((option) => (
                    <option key={option.key} value={option.key} disabled={option.unavailable !== null}>
                      {option.label}{option.unavailable ? " (unavailable)" : ""}
                    </option>
                  ))}
                </optgroup>
              )}
              <optgroup label="Custom">
                {options.filter((option) => option.group === "custom").map((option) => (
                  <option key={option.key} value={option.key}>{option.label}</option>
                ))}
              </optgroup>
            </select>
          </Tooltip>
        </label>
        <Tooltip label="Add the chosen server to this profile">
          <button type="button" className="btn" disabled={locked || !choice} onClick={add}>Add</button>
        </Tooltip>
      </div>
      {confirmingAll && allSources && (
        <McpAllSourcesConfirm
          harness={label}
          sources={allSources.sources}
          onClose={() => setConfirmingAll(false)}
          onConfirm={() => {
            setConfirmingAll(false);
            set({ ...mcp, nativeSources: "all" });
          }}
        />
      )}
    </div>
  );
}

function ResidentLoopSection({ draft, update, disabled, spendUnavailable }: ResidentEditorSectionProps): React.JSX.Element {
  const loop = draft.loop;
  const loops = residentLoops(loop);
  // On call the loop's own fields are hidden but still saved and validated: an invalid one stays
  // shown, marked invalid, so the operator can correct what blocks Save.
  const invalid = residentLoopInvalidFields(loop);
  const shown = (key: string) => loops || key === "contextThreshold" || invalid.has(key);
  const numeric = ([
    ["delaySeconds", "Wake cadence (seconds)"], ["minDelaySeconds", "Minimum requested delay (seconds)"],
    ["maxDelaySeconds", "Maximum requested delay (seconds)"], ["iterationCap", "Iterations per 24 hours"],
    ["spendCapUsd", "Spend per 24 hours (USD)"], ["contextThreshold", "Compact at context (%)"],
  ] as const).filter(([key]) => shown(key));
  return <div className={`resident-fields resident-loop${loops ? "" : " is-on-call"}`}>
    <div className="resident-loop-text">
      {shown("prompt") && <label className="field"><span className="field-label">Loop prompt</span>
        <textarea className="field-input" value={loop.prompt} disabled={disabled} aria-invalid={invalid.has("prompt") || undefined}
          onChange={(e) => update("loop", { ...loop, prompt: e.target.value })} />
      </label>}
      <label className="field"><span className="field-label">Compaction focus</span>
        <input className="field-input" value={loop.compactionFocus} disabled={disabled} aria-describedby="resident-compaction-focus-hint"
          onChange={(e) => update("loop", { ...loop, compactionFocus: e.target.value })} />
      </label>
      <p id="resident-compaction-focus-hint" className="field-hint">{RESIDENT_COMPACTION_FOCUS_HINT}</p>
      <p className="field-hint">Compaction before wakes is active. Native backstop: {capabilitiesFor(draft.execution.agent).residentCompaction?.nativeBackstop ? "active" : "unavailable on this harness"}.</p>
      {loops
        ? <p className="field-hint">Guardrails pause the resident. Clear a cap to disable it. Guardrail edits apply on the next launch.</p>
        : <p className="field-hint">On call, a turn that ends above the threshold is compacted while the resident stands by, and your next message restates its standing task. The loop's cadence and caps are kept for when you switch back to a loop.</p>}
    </div>
    <div className="resident-loop-limits">
      {numeric.map(([key, label]) => <label className="field resident-loop-limit" key={key}>
        <span className="field-label">{label}</span>
        <input className="field-input" type="number" min="1" step={key === "spendCapUsd" ? "0.01" : "1"}
          id={key === "spendCapUsd" ? "resident-spend-cap" : undefined}
          aria-describedby={key === "spendCapUsd" && spendUnavailable ? "resident-cap-spend" : undefined}
          aria-invalid={invalid.has(key) || (key === "spendCapUsd" && !!spendUnavailable && loop.spendCapUsd !== null)}
          value={loop[key] ?? ""} disabled={disabled}
          onChange={(e) => update("loop", { ...loop, [key]: e.target.value === "" && (key === "iterationCap" || key === "spendCapUsd") ? null : Number(e.target.value) })} />
      </label>)}
    </div>
    {loops && spendUnavailable && <div className="field resident-loop-spend">
      <p id="resident-cap-spend" className="field-hint resident-problem" role="status">{spendUnavailable}</p>
      {loop.spendCapUsd !== null && <Tooltip label="Disable the spend guardrail for future launches; keep the selected model">
        <button type="button" className="btn btn-ghost" disabled={disabled}
          onClick={() => update("loop", { ...loop, spendCapUsd: null })}>Clear spend cap</button>
      </Tooltip>}
    </div>}
  </div>;
}

/**
 * The browser's zone: what turning active hours on stores, explicitly, so the zone that governs
 * the windows is the one the operator sees. A stored null means the daemon's zone, which this
 * browser cannot read and so never names.
 */
function browserTimeZone(): string | null {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch { return null; }
}

/**
 * The schedule after Sleep outside active hours is switched. Turning it on names a zone, the
 * browser's, so the clock that governs the windows is stored and shown rather than implied;
 * a zone already chosen is kept, and turning it off changes nothing else.
 */
export function residentScheduleToggled(schedule: ResidentScheduleSection, enabled: boolean, browserZone: string | null): ResidentScheduleSection {
  return { ...schedule, enabled, timeZone: enabled && schedule.timeZone === null ? browserZone : schedule.timeZone };
}

/** How a stored null zone is named: the daemon's clock, with no browser-derived claim. */
const DAEMON_ZONE_LABEL = "the Mission Control daemon's time zone";

/** Every zone this browser can name, or just the common ones where the list is unavailable. */
function timeZoneChoices(): string[] {
  const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
  // Chromium's canonical list leaves out plain UTC, the zone a schedule most often wants.
  try { if (supported) return ["UTC", ...supported("timeZone").filter((zone) => zone !== "UTC")]; } catch { /* fall through */ }
  return ["UTC", "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "Europe/London", "Europe/Berlin", "Asia/Tokyo", "Australia/Sydney"];
}

function minutesOf(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
}

/**
 * Each weekday's awake spans, as [from, to] minutes of that day, Monday first. A window that runs
 * past midnight draws its tail on the following day, so a night shift reads as it will run.
 */
export function residentWeekSpans(schedule: Pick<ResidentScheduleSection, "days" | "start" | "end">): Map<number, Array<[number, number]>> {
  const spans = new Map<number, Array<[number, number]>>(RESIDENT_WEEKDAYS.map((entry) => [entry.day, []]));
  const start = minutesOf(schedule.start);
  const end = minutesOf(schedule.end);
  for (const day of schedule.days) {
    if (end > start) { spans.get(day)?.push([start, end]); continue; }
    spans.get(day)?.push([start, 1440]);
    if (end > 0) spans.get((day + 1) % 7)?.push([0, end]);
  }
  return spans;
}

/**
 * Where a sleeping resident's schedule stands right now, in one sentence, on the schedule's own
 * clock: a window chosen as 09:00 UTC reads as 09:00 UTC, not as the browser's local hour.
 */
function scheduleNowLine(schedule: ResidentScheduleSection, now: number): string {
  if (!schedule.enabled) return "Always awake: the loop wakes it on its cadence, day and night.";
  if (schedule.days.length === 0) return "Choose at least one day.";
  const zone = schedule.timeZone;
  // This browser's clock may not be the daemon's, so it cannot say where a null zone stands.
  if (zone === null) return `Times follow ${DAEMON_ZONE_LABEL}. Choose a zone to preview the next window.`;
  const at = (instant: number) => `${residentWakeOpeningLabel(instant, now, zone)}${zone ? ` ${zone}` : ""}`;
  const window = residentActiveWindowAt(schedule, now);
  if (window) return `Awake now, until ${at(window.end)}.`;
  const next = residentNextActiveAt(schedule, now);
  return next === null ? "Asleep." : `Asleep now. Next window opens ${at(next)}.`;
}

function ActiveHoursSection({ draft, update, disabled }: ResidentEditorSectionProps): React.JSX.Element {
  const schedule = draft.schedule;
  const set = (patch: Partial<ResidentScheduleSection>) => update("schedule", { ...schedule, ...patch });
  const off = disabled || !schedule.enabled;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const browserZone = browserTimeZone();
  const zones = timeZoneChoices();
  const toggleDay = (day: number) => set({
    days: schedule.days.includes(day) ? schedule.days.filter((d) => d !== day) : [...schedule.days, day].sort((a, b) => a - b),
  });
  const spans = residentWeekSpans(schedule);
  const overnight = minutesOf(schedule.end) <= minutesOf(schedule.start);
  return (
    <div className={`resident-fields resident-schedule${schedule.enabled ? "" : " is-off"}`}>
      <label className="alert-row resident-schedule-toggle">
        <Tooltip label="Hold the loop's wakes outside the days and hours below; the resident keeps running and sleeps until its next window">
          <input
            type="checkbox"
            checked={schedule.enabled}
            disabled={disabled}
            onChange={(event) => update("schedule", residentScheduleToggled(schedule, event.target.checked, browserZone))}
          />
        </Tooltip>
        <span>Sleep outside active hours</span>
      </label>
      <div className="resident-schedule-grid">
        <div className="resident-schedule-controls">
          <div className="field">
            <span className="field-label" id="resident-schedule-days-label">Active days</span>
            <div className="resident-schedule-days" role="group" aria-labelledby="resident-schedule-days-label">
              {RESIDENT_WEEKDAYS.map((entry) => {
                const on = schedule.days.includes(entry.day);
                return (
                  <Tooltip key={entry.day} label={`${on ? "Stop waking" : "Wake"} this resident on ${entry.label}s`}>
                    <button
                      type="button"
                      className={`resident-schedule-day${on ? " active" : ""}`}
                      aria-pressed={on}
                      aria-label={entry.label}
                      disabled={off}
                      onClick={() => toggleDay(entry.day)}
                    >
                      {entry.short}
                    </button>
                  </Tooltip>
                );
              })}
            </div>
            <div className="resident-schedule-presets">
              <Tooltip label="Monday to Friday">
                <button type="button" className="btn btn-ghost" disabled={off} onClick={() => set({ days: [...RESIDENT_WORKDAYS] })}>Weekdays</button>
              </Tooltip>
              <Tooltip label="All seven days">
                <button type="button" className="btn btn-ghost" disabled={off} onClick={() => set({ days: [0, 1, 2, 3, 4, 5, 6] })}>Every day</button>
              </Tooltip>
            </div>
          </div>
          <div className="resident-fields-row resident-schedule-hours">
            <label className="field">
              <span className="field-label">Wakes at</span>
              <Tooltip label="When each active day's window opens and held wakes are sent">
                <input
                  className="field-input"
                  type="time"
                  value={schedule.start}
                  disabled={off}
                  onChange={(event) => { if (event.target.value) set({ start: event.target.value }); }}
                />
              </Tooltip>
            </label>
            <label className="field">
              <span className="field-label">
                Sleeps at {overnight && <span className="field-hint">{schedule.start === schedule.end ? "24 hours" : "next day"}</span>}
              </span>
              <Tooltip label="When the window closes; at or before Wakes at, it runs into the next day">
                <input
                  className="field-input"
                  type="time"
                  value={schedule.end}
                  disabled={off}
                  onChange={(event) => { if (event.target.value) set({ end: event.target.value }); }}
                />
              </Tooltip>
            </label>
          </div>
          <div className="field">
            {/* Labelled by id, not by wrapping: a wrapping label would read every zone into its name. */}
            <label className="field-label" htmlFor="resident-schedule-zone">Time zone</label>
            <Tooltip label="The clock the wake and sleep times are read on">
              <select
                id="resident-schedule-zone"
                className="field-input"
                value={schedule.timeZone ?? ""}
                disabled={off}
                onChange={(event) => set({ timeZone: event.target.value || null })}
              >
                <option value="">{DAEMON_ZONE_LABEL[0]!.toUpperCase() + DAEMON_ZONE_LABEL.slice(1)}</option>
                {schedule.timeZone && !zones.includes(schedule.timeZone) && <option value={schedule.timeZone}>{schedule.timeZone}</option>}
                {zones.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
              </select>
            </Tooltip>
          </div>
        </div>
        <div className="resident-schedule-week" role="img" aria-label={`Weekly active hours: ${residentScheduleSummary(schedule, DAEMON_ZONE_LABEL)}`}>
          {RESIDENT_WEEKDAYS.map((entry) => (
            <div key={entry.day} className="resident-schedule-week-row">
              <span className="resident-schedule-week-day">{entry.short}</span>
              <span className="resident-schedule-week-track">
                {spans.get(entry.day)!.map(([from, to]) => (
                  <span
                    key={`${from}-${to}`}
                    className="resident-schedule-week-span"
                    style={{ left: `${(from / 1440) * 100}%`, width: `${((to - from) / 1440) * 100}%` }}
                  />
                ))}
              </span>
            </div>
          ))}
          <div className="resident-schedule-week-row resident-schedule-week-axis" aria-hidden="true">
            <span className="resident-schedule-week-day" />
            <span className="resident-schedule-week-ticks"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></span>
          </div>
        </div>
      </div>
      <p className="field-hint resident-schedule-now" role="status">{scheduleNowLine(schedule, now)}</p>
      <p className="field-hint">
        While asleep the resident keeps running but gets no loop prompt and spends no tokens. A wake
        that falls due waits for the next window. Your messages and Run now still reach it.
      </p>
    </div>
  );
}

/**
 * The editor's sections, in reading order. Phase 1 registered the core five; later phases append
 * theirs (marker, loop, skills, MCP servers, authority) beside the schema section they add.
 *
 * The editor lays these out as a card grid, and this order is the grid's reading and tab order:
 * each band reads its wide left card before its narrow right one. A section the grid does not
 * place spans the full width after the rest, so appending one needs no layout change.
 */
export const RESIDENT_EDITOR_SECTIONS: readonly ResidentEditorSection[] = [
  {
    id: "identity",
    title: "Identity",
    blurb: "What this resident is called on the board and in Dispatch.",
    Body: IdentitySection,
  },
  {
    id: "mode",
    title: "Mode",
    blurb: "Whether this resident keeps working on its own, or acts only when you talk to it.",
    Body: ModeSection,
  },
  {
    id: "persona",
    title: "Persona",
    blurb: "Who the agent is, if a Library Persona says it. Its guidance arrives as standing instructions, never as a message.",
    Body: PersonaSection,
  },
  {
    id: "board",
    title: "Board presence",
    blurb: "How this resident is found: a glowing outline and label chip, and whether it sorts first in its column.",
    Body: BoardSection,
  },
  {
    id: "instructions",
    title: "Instructions",
    blurb: "How this profile wants the resident to work, added after any Persona's guidance. Without a Persona, these are its whole role.",
    Body: InstructionsSection,
  },
  {
    id: "execution",
    title: "Harness, model and effort",
    blurb: "Claude Code or Codex, launched in the Agent SDK.",
    Body: ExecutionSection,
  },
  {
    id: "workspace",
    title: "Workspace",
    blurb: "Choose a repository for a task worktree, or no repository for a private directory removed when the run ends.",
    Body: WorkspaceSection,
  },
  {
    id: "loop",
    title: (draft) => residentLoops(draft.loop) ? "Loop and guardrails" : "Compaction",
    blurb: (draft) => residentLoops(draft.loop)
      ? "Cadence, self-pacing and rolling 24-hour limits."
      : "When the conversation is compacted. On call, nothing wakes the resident, so no cadence or caps apply.",
    Body: ResidentLoopSection,
  },
  {
    id: "schedule",
    hidden: (draft) => !residentLoops(draft.loop),
    title: "Active hours",
    blurb: "The days and hours the loop may wake this resident. Outside them it stays running but sleeps.",
    Body: ActiveHoursSection,
  },
  {
    id: "mcp",
    title: "MCP servers",
    blurb: "Which MCP servers the resident starts with: a pinned set from its harness's global servers and your custom ones, or, where the harness offers it, everything it loads natively.",
    Body: McpSection,
  },
  {
    id: "authority",
    title: "Authority",
    blurb: "What this resident may do beyond its own session.",
    Body: AuthoritySection,
  },
];
