import { ResidentState } from "./ResidentState.tsx";
import { useContext, useEffect, useState } from "react";
import { resolveFeatureFlag } from "@shared/feature-flags.ts";
import { RESIDENT_LOOP_SETTINGS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import { residentModelSpendAvailable } from "@shared/resident-spend.ts";
import { resolveLaunchModel } from "@shared/kind-defaults.ts";
import type { HarnessesConfig } from "@shared/protocol.ts";
import { fetchHarnessesConfig } from "../lib/api.ts";
import {
  newResidentMcpSettings,
  residentCadenceLabel,
  residentLoops,
  residentRemoteControlOffered,
  residentRemoteControlOn,
  residentRestartRequestId,
  ResidentProfileRevisionSchema,
  ResidentProfileRevisionRequestSchema,
  type ResidentAgent,
  type ResidentMcpNativeSources,
  type ResidentProfile,
  type ResidentProfileRevision,
  type ResidentProfileSectionId,
  type ResidentRunSummary,
} from "@shared/residents.ts";
import type { PersonaView } from "@shared/workflow.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import {
  ResidentRequestError,
  archiveResidentProfile,
  controlResident,
  createResidentProfile,
  updateResidentProfile,
} from "./api.ts";
import { RESIDENT_EDITOR_SECTIONS } from "./editor-sections.tsx";
import { WorkflowConfirmModal, type WorkflowConfirmRequest } from "../workflows/WorkflowConfirmModal.tsx";
import { useTourTargetRef } from "../tour/target-context.tsx";
import { authorizeResidentLaunch, canAuthorizeSessionControl } from "../lib/session-control-authorization.ts";
import { CLICK_AUTHORIZATION_TTL_MS } from "@shared/session-control-authorization.ts";
import { ResidentRestartPromptContext } from "./restart-prompt.ts";
import { ResidentModeConfirm } from "./ResidentModeConfirm.tsx";
import { ResidentRemoteControlConfirm } from "./ResidentRemoteControlConfirm.tsx";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";

const BlankDraftSections = ResidentProfileRevisionSchema.omit({ identity: true, mcp: true });

/** A new profile starts on call: its loop is off until the operator chooses one. */
export function blankResidentDraft(): ResidentProfileRevision {
  const sections = BlankDraftSections.parse({});
  return {
    ...sections,
    identity: { name: "", description: "" },
    mcp: newResidentMcpSettings(sections.execution.agent),
    loop: { ...sections.loop, enabled: false },
  };
}

/** The first thing wrong with a draft, in the operator's words, or null when it can be saved. */
export function residentDraftProblem(draft: ResidentProfileRevision): string | null {
  const parsed = ResidentProfileRevisionRequestSchema.safeParse(draft);
  if (parsed.success) return null;
  return parsed.error.issues[0]?.message ?? "This profile cannot be saved yet.";
}

/**
 * Save a profile, then restart each of its live runs on the saved revision.
 *
 * Each replacement is a new launch that needs the operator's click, and the desktop shell honours
 * a click only while it is being dispatched. So every replacement is armed synchronously, before
 * the save is awaited, for the revision the save writes: compare-and-set on `profile`, so exactly
 * the next one. Each restart then names that revision, and the daemon refuses it if the profile
 * has moved on. Where the shell grants authority (`canAuthorize`), nothing is restarted on
 * authority it no longer holds: a grant the shell refused to arm (an earlier one for the same run
 * is still pending), or one that will have expired by the time a restart is sent. Those runs are
 * left for Restart on new profile on their cards, which arms a fresh click.
 */
export async function saveAndRestartResidentRuns({ profile, runs, save, authorize, canAuthorize, restart, now = Date.now }: {
  profile: Pick<ResidentProfile, "id" | "revision">;
  runs: readonly Pick<ResidentRunSummary, "id" | "taskId">[];
  save: () => Promise<Pick<ResidentProfile, "id" | "revision"> | null>;
  authorize: (input: { requestId: string; profileId: string; revision: number }) => boolean;
  canAuthorize: boolean;
  restart: (runId: string, expectedRevision: number) => Promise<unknown>;
  now?: () => number;
}): Promise<{ kind: "not-saved" } | { kind: "failed"; message: string } | { kind: "restarted"; runs: readonly Pick<ResidentRunSummary, "id" | "taskId">[] }> {
  const revision = profile.revision + 1;
  const armedAt = now();
  const refused = runs.filter((run) => !authorize({ requestId: residentRestartRequestId(run.id), profileId: profile.id, revision }));
  const saved = await save();
  if (!saved) return { kind: "not-saved" };
  if (saved.revision !== revision) {
    return { kind: "failed", message: `Saved as revision ${saved.revision}, not the revision this click armed. Restart each run from its card.` };
  }
  if (canAuthorize && refused.length > 0) {
    return { kind: "failed", message: "Saved, but this click could not authorize every restart. Restart each run from its card." };
  }
  let failure: string | null = null;
  for (const run of runs) {
    // Leave margin for the daemon to consume the grant once the request arrives.
    if (canAuthorize && now() - armedAt > CLICK_AUTHORIZATION_TTL_MS - RESTART_GRANT_MARGIN_MS) {
      failure = "the save took too long for this click to restart every run. Restart the rest from their cards";
      break;
    }
    try { await restart(run.id, revision); }
    catch (cause) { failure = cause instanceof Error ? cause.message : String(cause); }
  }
  return failure ? { kind: "failed", message: `Saved, but a restart failed: ${failure}` } : { kind: "restarted", runs };
}

/** How much of a click's lifetime a restart must have left when it is sent. */
const RESTART_GRANT_MARGIN_MS = 3_000;

/**
 * The editor for one resident profile, or for a new one.
 *
 * Every save writes a new immutable revision, compare-and-set on the revision this editor
 * opened; a resident already running keeps the revision it launched with. Sections render from
 * `RESIDENT_EDITOR_SECTIONS`, so a later phase adds its controls by registering a section.
 */
export function ResidentProfileEditor({
  profile,
  personas,
  onSaved,
  onArchived,
  onLaunch,
  onDuplicate,
  onDirtyChange,
  onCreatePersona,
  seed,
  archivedElsewhere = false,
  liveRuns = [],
}: {
  /** The profile being edited, or null for a new one. The parent keys this per profile. */
  profile: ResidentProfile | null;
  /** A new profile's starting settings, from Duplicate. Ignored when editing a profile. */
  seed?: ResidentProfileRevision;
  /** Open a new, unsaved profile seeded with these settings. */
  onDuplicate?: (settings: ResidentProfileRevision) => void;
  /**
   * Another window archived this profile while the draft here had unsaved edits. The editor
   * stays mounted to say so: the draft can be read and copied, then discarded, but not saved.
   */
  archivedElsewhere?: boolean;
  personas: readonly PersonaView[];
  onSaved: (profile: ResidentProfile) => void;
  onArchived: (profile: ResidentProfile) => void;
  onLaunch: (profile: ResidentProfile) => void;
  onDirtyChange?: (dirty: boolean) => void;
  /** Open the Library's blank Persona editor, offered at the end of the Persona picker. */
  onCreatePersona?: () => void;
  /** This profile's live runs: a save that switches its mode offers to restart them. */
  liveRuns?: readonly ResidentRunSummary[];
}): React.JSX.Element {
  const [draft, setDraft] = useState<ResidentProfileRevision>(() => profile?.settings ?? seed ?? blankResidentDraft());
  // A built-in ships with Mission Control and is replaced on upgrade: nothing here can save it.
  const readOnly = profile?.builtin === true;
  const featureFlags = useContext(FeatureFlagsContext);
  const [dirty, setDirtyState] = useState(profile === null);
  const [mcpEdited, setMcpEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The residents tour reads the open profile, then points at Duplicate and Launch.
  const tourEditorRef = useTourTargetRef<HTMLElement>("residents:editor");
  const tourDuplicateRef = useTourTargetRef<HTMLButtonElement>("residents:duplicate");
  const tourLaunchRef = useTourTargetRef<HTMLButtonElement>("residents:launch");
  const [confirm, setConfirm] = useState<WorkflowConfirmRequest | null>(null);
  const [confirmMode, setConfirmMode] = useState(false);
  const [confirmRemote, setConfirmRemote] = useState(false);
  const promptToComplete = useContext(ResidentRestartPromptContext);
  const setDirty = (next: boolean): void => {
    setDirtyState(next);
    onDirtyChange?.(next);
  };
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  /**
   * The revision this draft was seeded from. Saves and archives compare-and-set against it, and
   * the editor stays mounted when the catalog moves on: a revision saved elsewhere replaces a
   * clean draft, and is held as a visible conflict over a dirty one rather than discarding it.
   */
  const [base, setBase] = useState<ResidentProfile | null>(profile);
  const newer = profile && base && profile.id === base.id && profile.revision > base.revision
    ? profile
    : null;
  if (newer && !dirty) {
    setBase(newer);
    setDraft(newer.settings);
  }
  const conflict = newer && dirty && !archivedElsewhere ? newer : null;

  const editDraft = (edit: (current: ResidentProfileRevision) => ResidentProfileRevision): void => {
    setDraft(edit);
    setDirty(true);
    setError(null);
  };
  const update = <K extends ResidentProfileSectionId>(id: K, value: ResidentProfileRevision[K]): void => {
    if (id === "mcp") setMcpEdited(true);
    editDraft((current) => ({ ...current, [id]: value }));
  };
  const changeHarness = (agent: ResidentAgent, nativeSources: ResidentMcpNativeSources): void =>
    editDraft((current) => ({
      ...current,
      // A fallback on the harness now chosen would be refused; any other fallback is kept.
      execution: {
        ...current.execution,
        agent, model: null, effort: null,
        ...(current.execution.fallback?.agent === agent && { fallback: null }),
      },
      mcp: { ...current.mcp, nativeSources },
      // A harness with no Remote Control cannot keep it on: the save would be refused.
      ...(!residentRemoteControlOffered(agent) && residentRemoteControlOn(current) && {
        remoteControl: { ...current.remoteControl, onWhileRunning: false },
      }),
    }));

  // Undefined is still loading; null is a failed read. Neither can verify an inherited cap.
  const [harnesses, setHarnesses] = useState<HarnessesConfig | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void fetchHarnessesConfig()
      .then((config) => { if (live) setHarnesses(config); })
      .catch(() => { if (live) setHarnesses(null); });
    return () => { live = false; };
  }, []);
  // Resolve an unset model with the daemon's shared ladder, never with the catalog's first row.
  const spendModel = draft.execution.model ?? (harnesses
    ? resolveLaunchModel(harnesses, draft.execution.agent, "resident", null, null).model
    : undefined);
  // An on-call resident runs no guardrails: its stored cap is hidden and never enforced.
  const spendUnavailable = !residentLoops(draft.loop) ? null : spendModel === undefined
    ? harnesses === undefined
      ? "Checking spend cap availability for the harness default. Wait for settings to load, choose a priced Model, or clear Spend per 24 hours (USD)."
      : "Could not check spend cap availability for the harness default. Reload to retry, choose a priced Model, or clear Spend per 24 hours (USD)."
    : !residentModelSpendAvailable(draft.execution.agent, spendModel)
      ? `Spend cap unavailable for ${spendModel ?? "the harness default model"}. Choose a priced Model, or clear Spend per 24 hours (USD) under Loop and guardrails.`
      : null;
  const spendProblem = draft.loop.spendCapUsd !== null ? spendUnavailable : null;
  // When a live flag change hides the field, validate and save the name from the revision
  // being edited (or overwritten), including a duplicated profile's starting settings.
  const storedSettings = (conflict ?? base)?.settings ?? seed;
  const saveDraft = resolveFeatureFlag(VOICE_FLAG, featureFlags) ? draft : {
    ...draft,
    identity: { ...draft.identity, referenceName: storedSettings?.identity.referenceName },
  };
  const problem = residentDraftProblem(saveDraft) ?? spendProblem;

  /** Save the draft, on top of `expectedRevision` - the base, or a newer one the operator chose to overwrite. */
  async function save(expectedRevision = base?.revision ?? null): Promise<ResidentProfile | null> {
    if (problem || busy) return null;
    setBusy(true);
    setError(null);
    try {
      const saved = base && expectedRevision !== null
        ? await updateResidentProfile(base.id, expectedRevision, saveDraft)
        : await createResidentProfile(saveDraft);
      setBase(saved);
      setDraft(saved.settings);
      setDirty(false);
      onSaved(saved);
      return saved;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save this profile");
      return null;
    } finally {
      setBusy(false);
    }
  }

  /** Whether this save switches an existing profile between a loop and on call. */
  const modeChanges = !!base && residentLoops(base.settings.loop) !== residentLoops(draft.loop);
  /** Whether this save turns "Remote Control on while running" on, a new or duplicated profile included (D18). */
  const remoteTurnsOn = residentRemoteControlOn(draft) && !(base && residentRemoteControlOn(base.settings));
  /** The permission mode this profile's runs start in: a resident launches as a dispatch does. */
  const runMode = (harnesses?.autoModeOnDispatch ?? true)
    ? capabilitiesFor(draft.execution.agent).permissionModes?.onDispatch ?? null
    : null;

  /**
   * Save, asking first when the save turns Remote Control on, or switches an existing profile
   * between a loop and on call. A save that does both asks about Remote Control, then the mode.
   */
  function requestSave(): void {
    if (remoteTurnsOn) setConfirmRemote(true);
    else if (modeChanges) setConfirmMode(true);
    else void save();
  }

  /** Save, then restart every live run of this profile on the saved revision. */
  async function saveAndRestart(): Promise<void> {
    if (!base) return;
    const outcome = await saveAndRestartResidentRuns({
      profile: base, runs: [...liveRuns], save, authorize: authorizeResidentLaunch,
      canAuthorize: canAuthorizeSessionControl(),
      restart: (runId, revision) => controlResident(runId, "restart", revision),
    });
    if (outcome.kind === "failed") setError(outcome.message);
    // One replaced run is offered for completion here; with several, each old session's band offers it.
    else if (outcome.kind === "restarted" && outcome.runs.length === 1) promptToComplete?.(outcome.runs[0]!.taskId, false);
  }

  /** Discard the draft and adopt the revision saved elsewhere. */
  function loadNewer(): void {
    if (!conflict) return;
    setBase(conflict);
    setDraft(conflict.settings);
    setDirty(false);
    setError(null);
  }

  /**
   * Archive, asking first when there are unsaved edits: archiving closes the editor, and a draft
   * is never thrown away without the operator choosing to. One dialog for both decisions, as the
   * Persona library does.
   */
  function requestArchive(): void {
    if (!base || busy) return;
    if (!dirty) {
      void archive();
      return;
    }
    setConfirm({
      title: `Archive ${base.name}`,
      body: `Unsaved changes in the editor are discarded. ${base.name} moves to the archive and `
        + "stops being offered in Dispatch; running residents keep the revision they launched with.",
      confirmLabel: "Discard changes and archive",
      confirmHint: "Throw the unsaved edits away and archive this profile",
      cancelHint: "Keep editing; nothing is archived",
      danger: true,
      onConfirm: () => void archive(),
    });
  }

  async function archive(): Promise<void> {
    if (!base || busy) return;
    setBusy(true);
    setError(null);
    try {
      const archived = await archiveResidentProfile(base.id, base.revision);
      setDirty(false);
      onArchived(archived);
    } catch (cause) {
      setError(cause instanceof ResidentRequestError || cause instanceof Error
        ? cause.message
        : "Could not archive this profile");
    } finally {
      setBusy(false);
    }
  }

  const title = draft.identity.name.trim() || (profile ? profile.name : "New resident");
  const liveSchedule = resolveFeatureFlag(RESIDENT_LOOP_SETTINGS_FLAG_ID, featureFlags);
  const editTiming = liveSchedule
    ? "Active hours and wake cadence apply on save. Other edits apply at the next launch."
    : "Edits apply at the next launch.";
  return (
    <section ref={tourEditorRef} className="resident-editor resident-profile-editor" aria-label={profile ? `Resident profile ${profile.name}` : "New resident profile"}>
      <header className="resident-editor-head">
        <div>
          <h3>{title}</h3>
          <p className="resident-editor-meta">
            {readOnly && base
              ? `Built-in · revision ${base.revision}.${liveSchedule ? "" : " Updated with Mission Control."}`
              : base
              ? `Revision ${base.revision}${dirty ? " · unsaved changes" : ""}. ${editTiming}`
              : "Not saved yet."}
          </p>
        </div>
        <div className="resident-editor-actions">
          {profile && onDuplicate && (
            <Tooltip
              label={dirty
                ? "Save or discard your changes before duplicating"
                : readOnly
                ? "Start an editable copy of this built-in resident"
                : "Start a new profile from a copy of this one"}
            >
              <button
                ref={tourDuplicateRef}
                type="button"
                className={readOnly ? "btn" : "btn btn-ghost"}
                disabled={busy || dirty || archivedElsewhere}
                onClick={() => onDuplicate(base?.settings ?? draft)}
              >
                {readOnly ? "Duplicate to edit" : "Duplicate"}
              </button>
            </Tooltip>
          )}
          {profile && !readOnly && (
            <Tooltip label="Move this profile to the archive; running residents keep their revision">
              <button type="button" className="btn btn-ghost" disabled={busy || archivedElsewhere} onClick={requestArchive}>
                Archive
              </button>
            </Tooltip>
          )}
          {!readOnly && <Tooltip
            label={archivedElsewhere
              ? "This profile was archived elsewhere, so there is nothing to save to"
              : conflict
              ? "A newer revision was saved elsewhere; choose below whether to keep yours"
              : problem ?? (dirty ? "Save these settings as a new revision" : "Nothing to save")}
          >
            <button
              type="button"
              className="btn"
              disabled={busy || !dirty || problem !== null || conflict !== null || archivedElsewhere}
              onClick={requestSave}
            >
              {busy ? "Saving…" : "Save"}
            </button>
          </Tooltip>}
          <Tooltip
            label={!profile
              ? "Save the profile before launching it"
              : dirty
                ? "Save or discard your changes before launching"
                : "Launch this resident from Dispatch"}
          >
            <button
              ref={tourLaunchRef}
              type="button"
              className="btn btn-primary"
              disabled={!profile || dirty || busy || archivedElsewhere}
              onClick={() => profile && onLaunch(profile)}
            >
              Launch
            </button>
          </Tooltip>
        </div>
      </header>
      {readOnly && (
        <p className="resident-builtin-note">
          {liveSchedule
            ? "This editor is read-only. A running resident can update its own active hours and wake cadence through mission_settings. Duplicate this profile to edit a copy."
            : `${profile?.name ?? "This resident"} ships with Mission Control and is read-only. Upgrading Mission Control updates it; a running resident keeps the revision it launched with until you restart it on the new profile. Duplicate it to make a copy you can edit.`}
        </p>
      )}
      {archivedElsewhere && (
        <div className="resident-conflict" role="alert">
          <p>
            This profile was archived elsewhere while you were editing. Your unsaved changes are
            still here to copy; they can no longer be saved to it.
          </p>
          <div className="resident-conflict-actions">
            <Tooltip label="Discard your changes and close this profile">
              <button type="button" className="btn btn-ghost" onClick={() => setDirty(false)}>
                Discard changes
              </button>
            </Tooltip>
          </div>
        </div>
      )}
      {conflict && (
        <div className="resident-conflict" role="alert">
          <p>
            Revision {conflict.revision} of this profile was saved elsewhere while you were editing.
            Your unsaved changes are still here.
          </p>
          <div className="resident-conflict-actions">
            <Tooltip label={`Discard your changes and show revision ${conflict.revision}`}>
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={loadNewer}>
                Load revision {conflict.revision}
              </button>
            </Tooltip>
            <Tooltip label={problem ?? `Save your changes as the revision after ${conflict.revision}`}>
              <button
                type="button"
                className="btn"
                disabled={busy || problem !== null}
                onClick={() => void save(conflict.revision)}
              >
                Save mine over it
              </button>
            </Tooltip>
          </div>
        </div>
      )}
      {error && <p className="resident-error" role="alert">{error}</p>}
      {!error && dirty && problem && <p className="field-hint resident-problem">{problem}</p>}
      <div className="resident-cards">
        {RESIDENT_EDITOR_SECTIONS.filter(({ hidden }) => !hidden?.(draft)).map(({ id, title, blurb, Body }) => (
          <section key={id} className={`resident-section resident-editor-card resident-editor-card-${id}`} aria-labelledby={`resident-section-${id}`}>
            <h4 id={`resident-section-${id}`}>{typeof title === "function" ? title(draft) : title}</h4>
            <p className="resident-section-blurb">
              {id === "identity" && resolveFeatureFlag(VOICE_FLAG, featureFlags)
                ? "Residents are addressed by their profile name unless a reference name is set."
                : typeof blurb === "function" ? blurb(draft) : blurb}
            </p>
            <Body draft={draft} update={update} changeHarness={changeHarness} useMcpDefault={!base && !seed && !mcpEdited} personas={personas} disabled={busy || readOnly} onCreatePersona={onCreatePersona} spendUnavailable={spendUnavailable} profileId={profile?.id ?? null} />
          </section>
        ))}
        {profile && <ResidentState key={profile.id} profileId={profile.id} profileName={profile.name} />}
      </div>
      {confirm && <WorkflowConfirmModal request={confirm} onClose={() => setConfirm(null)} />}
      {confirmRemote && <ResidentRemoteControlConfirm
        name={draft.identity.name.trim() || base?.name || "this resident"}
        mode={runMode}
        liveRuns={base ? liveRuns.length : 0}
        next={modeChanges ? "mode" : "save"}
        onClose={() => setConfirmRemote(false)}
        onSave={() => {
          setConfirmRemote(false);
          if (modeChanges) setConfirmMode(true);
          else void save();
        }}
        onSaveAndRestart={() => { setConfirmRemote(false); void saveAndRestart(); }}
      />}
      {confirmMode && base && <ResidentModeConfirm
        name={draft.identity.name.trim() || base.name}
        loops={residentLoops(draft.loop)}
        cadence={residentCadenceLabel(draft.loop.delaySeconds)}
        liveRuns={liveRuns.length}
        onClose={() => setConfirmMode(false)}
        onSave={() => { setConfirmMode(false); void save(); }}
        onSaveAndRestart={() => { setConfirmMode(false); void saveAndRestart(); }}
      />}
    </section>
  );
}
