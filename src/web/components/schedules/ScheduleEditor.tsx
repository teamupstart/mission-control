import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import type { AgentType, TaskKind, TaskPriority, ThinkingLevel } from "@shared/types.ts";
import type {
  MissionSchedule,
  ScheduleCompletionPolicy,
  ScheduleMissedPolicy,
  ScheduleOverlapPolicy,
  ScheduleValidationField,
} from "@shared/schedules.ts";
import { SCHEDULE_CATCHUP_CREATE_CAP } from "@shared/schedules.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import {
  capabilitiesFor,
  pickableAgentTypes,
  portableEffortLevels,
  visibleAgentTypes,
} from "@shared/harness-capabilities.ts";
import { GEMINI_INTEGRATION_FLAG_ID, WORKFLOWS_V2_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { useFeatureFlag } from "../../useFeatureFlag.ts";
import type { WorkflowSummary } from "@shared/workflow.ts";
import { pickableWorkflows, workflowOptionLabel } from "../../workflows/pickable.ts";
import {
  BUILTIN_WORKFLOW_DEFAULTS,
  MAX_LABELS,
  SCHEDULE_TASK_KINDS,
  PRIORITY_LABELS,
  TASK_KIND_INFO,
  TASK_PRIORITIES,
  hasReviewableDiff,
  taskDefaultWorkflowId,
} from "@shared/task.ts";
import {
  createSchedule,
  fetchKindWorkflowDefaults,
  fetchRepos,
  previewSchedule,
  setScheduleEnabled,
  updateSchedule,
  type ScheduleDefinitionPayload,
  type WorkflowDefaults,
} from "../../lib/api.ts";
import { parseLabelInput } from "../../lib/task-draft.ts";
import {
  CADENCE_PRESET_LABELS,
  availableTimezones,
  browserTimezone,
  expressionToForm,
  presetToExpression,
  scheduleDefinitionFingerprint,
  weekdayName,
  type CadenceForm,
  type CadencePreset,
} from "../../lib/schedules.ts";
import {
  ModelCatalogNotice,
  ModelCatalogOptions,
  useHarnessModelCatalogs,
} from "../../model-catalog.tsx";
import { afterWorkLabel } from "../../lib/schedules.ts";
import { Icon } from "../Icon.tsx";
import { RepoCombobox } from "../RepoCombobox.tsx";
import { LabelChips } from "../session-bits.tsx";
import { Tooltip } from "../Tooltip.tsx";
import {
  WorkStreamCombobox,
  type WorkStreamsPickerContext,
} from "../work-streams/WorkStreamCombobox.tsx";
import { SchedulePreview } from "./SchedulePreview.tsx";

/**
 * Create or edit a recurring mission. Configuration, not a compose surface: no
 * `DraftKind`, no attachment box, no send chord, no reset nonce - just local component
 * state that survives while the overlay is mounted (see the Recurring Missions plan).
 *
 * Every semantic judgement is still the daemon's. The presets assemble a five-field cron
 * STRING deterministically, but whether that string is valid, what instants it produces,
 * and whether Save & enable may proceed all come back from `POST /api/schedules/preview` -
 * the same route the save uses, so the browser can never preview a cadence the save
 * refuses. Save & enable re-previews the exact definition being saved before enabling it,
 * so a stale preview can never approve changed data.
 */

interface EditorDraft {
  name: string;
  intent: string;
  title: string;
  repoRoot: string;
  kind: TaskKind;
  /** `""` is Inherit - the kind's row on Settings -> Models decides, when each run fires. */
  agent: AgentType | "";
  priority: TaskPriority | "";
  labels: string;
  model: string;
  effort: ThinkingLevel | "";
  /** `""` is None - no Workflow runs after the task a run files. */
  workflowId: string;
  /** `null` is Default - no named work stream for future runs. */
  workStreamId: string | null;
  cadence: CadenceForm;
  timezone: string;
  overlapPolicy: ScheduleOverlapPolicy;
  missedPolicy: ScheduleMissedPolicy;
  completionPolicy: ScheduleCompletionPolicy;
}

function emptyDraft(): EditorDraft {
  return {
    name: "",
    intent: "",
    title: "",
    repoRoot: "",
    kind: "ship",
    agent: "",
    priority: "",
    labels: "",
    model: "",
    effort: "",
    workflowId: "",
    workStreamId: null,
    cadence: { preset: "weekly", weekday: 1, monthday: 1, time: "08:00", expression: "0 8 * * 1" },
    timezone: browserTimezone(),
    overlapPolicy: "skip-active",
    missedPolicy: "coalesce-latest",
    // A NEW mission rests on auto-on-conclusion while the schema's default stays `manual`,
    // and the two are answering different questions. The schema speaks for a caller that
    // never mentioned the field - an older dashboard, a script - and must keep saving the
    // behaviour it was written for. This speaks for an operator writing a recurring mission
    // today, whose cadence is the whole point and which one un-concluded run would stop for
    // good. Editing an existing mission still shows whatever that mission stored.
    completionPolicy: "auto-on-conclusion",
  };
}

/** Seed the editor from an existing schedule's active revision (edit mode). */
function draftFromSchedule(schedule: MissionSchedule): EditorDraft {
  const template = schedule.template;
  return {
    name: schedule.name,
    intent: template?.intent ?? "",
    title: template?.title ?? "",
    repoRoot: template?.repoRoot ?? "",
    kind: template?.kind ?? "ship",
    agent: template?.agent ?? "",
    priority: template?.priority ?? "",
    labels: (template?.labels ?? []).join(", "),
    model: template?.model ?? "",
    effort: template?.effort ?? "",
    workflowId: template?.workflowId ?? "",
    workStreamId: template?.workStreamId ?? null,
    cadence: expressionToForm(schedule.expression),
    timezone: schedule.timezone,
    overlapPolicy: schedule.overlapPolicy ?? "skip-active",
    missedPolicy: schedule.missedPolicy ?? "coalesce-latest",
    // An unreadable stored value falls back to `manual`, not to the new-mission default: a
    // value this build cannot read is one somebody chose, and the repair an editor offers for
    // it must not be a policy the operator never asked for.
    completionPolicy: schedule.completionPolicy ?? "manual",
  };
}

/** What the form goes by until the daemon has answered, and corrects then. */
const UNREAD_DEFAULTS: WorkflowDefaults = { kindWorkflowDefaults: {}, builtinDefaults: BUILTIN_WORKFLOW_DEFAULTS.v1 };

/**
 * The after-work Workflow a switch to this kind preselects in a mission, as the draft's
 * string ("" is None), or `undefined` for a kind that keeps the mission's own choice.
 *
 * Ship is deliberately absent: a mission has always started a Ship with None rather than the
 * machine's dispatch default. The other diff-producing kinds preselect their Settings row.
 */
function missionPresetWorkflowId(kind: TaskKind, defaults: WorkflowDefaults): string | undefined {
  if (kind === "ship" || !hasReviewableDiff(kind)) return undefined;
  return taskDefaultWorkflowId(kind, defaults.kindWorkflowDefaults, defaults.builtinDefaults) ?? "";
}

function draftToDefinition(
  draft: EditorDraft,
  includeWorkStream: boolean,
): ScheduleDefinitionPayload {
  return {
    name: draft.name.trim(),
    expression: presetToExpression(draft.cadence),
    timezone: draft.timezone,
    overlapPolicy: draft.overlapPolicy,
    missedPolicy: draft.missedPolicy,
    completionPolicy: draft.completionPolicy,
    template: {
      title: draft.title.trim(),
      intent: draft.intent.trim(),
      repoRoot: draft.repoRoot.trim(),
      kind: draft.kind,
      agent: draft.agent || null,
      priority: draft.priority || null,
      labels: parseLabelInput(draft.labels),
      model: draft.model || null,
      effort: draft.effort || null,
      workflowId: hasReviewableDiff(draft.kind) ? draft.workflowId || null : null,
      ...(includeWorkStream ? { workStreamId: draft.workStreamId } : {}),
    },
  };
}

const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];
const PRESETS: CadencePreset[] = ["daily", "weekdays", "weekly", "monthly", "advanced"];

export function ScheduleEditor({
  schedule,
  workflowSummaries,
  workStreams,
  focusWorkStream = false,
  onSaved,
  onCancel,
  onDirtyChange,
  onBusyChange,
}: {
  /** The schedule being edited, or null to create a new one. */
  schedule: MissionSchedule | null;
  /**
   * The live Workflow catalog the after-work select offers. App holds it and keeps it
   * current from `workflow_upsert`, so an open editor never offers a stale list.
   *
   * No empty default: an omitted catalog and an empty library render identically, so a
   * caller with nothing to pass says `[]`.
   */
  workflowSummaries: WorkflowSummary[];
  /** Shared Work streams catalogue when the preview flag is on (View 25). */
  workStreams?: WorkStreamsPickerContext;
  /** Focus the Work stream combobox on mount (e.g. opened via Reassign in Edit or Delete refusal). */
  focusWorkStream?: boolean;
  /** A save landed; the argument is the canonical schedule the daemon returned. */
  onSaved: (saved: MissionSchedule) => void;
  onCancel: () => void;
  /** Report unsaved edits up, so closing the overlay can confirm before discarding. */
  onDirtyChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
}): React.JSX.Element {
  const { resolve: resolveModels } = useHarnessModelCatalogs();
  const geminiEnabled = useFeatureFlag(GEMINI_INTEGRATION_FLAG_ID);
  const [draft, setDraft] = useState<EditorDraft>(() =>
    schedule ? draftFromSchedule(schedule) : emptyDraft(),
  );
  // Kind defaults are temporary while switching kinds. Explicit after-work edits cancel
  // restoration; an existing mission using its kind's default returns to None for Ship.
  // `undefined` until the first switch, so the comparison reads the Settings rows once they
  // have loaded rather than the built-ins at mount.
  const workflowBeforeKindDefault = useRef<string | null | undefined>(undefined);
  // The Settings rows: null while the read is out, and "unreadable" when it failed - never
  // collapsed into `{}`, which would read as "every kind on its built-in".
  const [kindWorkflowDefaults, setKindWorkflowDefaults] =
    useState<WorkflowDefaults | "unreadable" | null>(null);
  // A kind preset written before the rows were known, corrected when they land.
  const provisionalWorkflow = useRef<{ kind: TaskKind; workflowId: string } | null>(null);
  // Where the mission stood at a first switch made before the rows were known, so whether it
  // sat on its kind's row can be asked again against the real rows.
  const deferredOrigin = useRef<{ kind: TaskKind; workflowId: string } | null>(null);
  const [repos, setRepos] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<ScheduleValidationField, string>>>(
    {},
  );
  const [formError, setFormError] = useState<string | null>(null);
  // The fingerprint of the definition the last SUCCESSFUL preview described. Save & enable
  // re-previews anyway (the authoritative gate), but this drives the "preview is stale" hint.
  const [previewedOk, setPreviewedOk] = useState<string | null>(null);

  const timezones = useMemo(() => {
    const available = availableTimezones();
    return available.includes(draft.timezone) ? available : [draft.timezone, ...available];
  }, [draft.timezone]);

  useEffect(() => {
    void fetchRepos().then(setRepos);
    let alive = true;
    void fetchKindWorkflowDefaults().then((rows) => {
      if (alive) setKindWorkflowDefaults(rows ?? "unreadable");
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);

  const workStreamsEnabled = workStreams?.enabled === true;
  const ensureStreamDetail = workStreams?.ensureStreamDetail;
  const selectedWorkStream = useMemo(() => {
    if (!workStreamsEnabled || !draft.workStreamId) return null;
    return (
      workStreams.openStreams.find((s) => s.id === draft.workStreamId) ??
      workStreams.streamsById.get(draft.workStreamId) ??
      null
    );
  }, [workStreamsEnabled, workStreams, draft.workStreamId]);
  const retainedArchivedStream =
    selectedWorkStream !== null && selectedWorkStream.archivedAt !== null
      ? selectedWorkStream
      : null;

  useEffect(() => {
    if (!workStreamsEnabled || !draft.workStreamId || selectedWorkStream || !ensureStreamDetail) {
      return;
    }
    void ensureStreamDetail(draft.workStreamId);
  }, [workStreamsEnabled, draft.workStreamId, selectedWorkStream, ensureStreamDetail]);

  const setSaving = (saving: boolean): void => {
    setBusy(saving);
    onBusyChange?.(saving);
  };

  const update = (patch: Partial<EditorDraft>): void => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setFormError(null);
    onDirtyChange?.(true);
  };
  const rowsKnown = kindWorkflowDefaults !== null && kindWorkflowDefaults !== "unreadable";
  const rows: WorkflowDefaults = rowsKnown ? kindWorkflowDefaults : UNREAD_DEFAULTS;

  const pendingGuesses = () => ({ guess: provisionalWorkflow.current, origin: deferredOrigin.current });

  /**
   * Re-answer what kind switches decided before the rows were known: the kind's preset, and
   * what a return to a preset-less kind restores. Returns the draft correction; a manual
   * After work edit clears both guesses, so it is never undone. Safe to apply twice.
   */
  function settleGuesses(
    { guess, origin }: ReturnType<typeof pendingGuesses>,
    configured: WorkflowDefaults,
  ): (prev: EditorDraft) => EditorDraft {
    provisionalWorkflow.current = null;
    deferredOrigin.current = null;
    const restoreFor = (of: WorkflowDefaults): string | null => {
      if (!origin) return null;
      const preset = missionPresetWorkflowId(origin.kind, of);
      return preset !== undefined && origin.workflowId === preset ? "" : origin.workflowId;
    };
    const guessedRestore = restoreFor(UNREAD_DEFAULTS);
    const realRestore = restoreFor(configured);
    if (guessedRestore !== null && workflowBeforeKindDefault.current === guessedRestore) {
      workflowBeforeKindDefault.current = realRestore;
    }
    return (prev) => {
      if (guess && prev.kind === guess.kind && prev.workflowId === guess.workflowId) {
        const resolved = missionPresetWorkflowId(guess.kind, configured);
        return resolved === undefined ? prev : { ...prev, workflowId: resolved };
      }
      if (
        realRestore !== null
        && missionPresetWorkflowId(prev.kind, configured) === undefined
        && prev.workflowId === guessedRestore
      ) {
        return { ...prev, workflowId: realRestore };
      }
      return prev;
    };
  }

  useEffect(() => {
    if (!rowsKnown) return;
    setDraft(settleGuesses(pendingGuesses(), rows));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once, when the rows arrive
  }, [kindWorkflowDefaults]);

  const selectKind = (kind: TaskKind): void => {
    if (kind === draft.kind) return;
    provisionalWorkflow.current = null;
    const preset = (of: TaskKind): string | undefined => missionPresetWorkflowId(of, rows);
    // Only before the first switch: null is also what an explicit After work edit leaves.
    if (workflowBeforeKindDefault.current === undefined) {
      workflowBeforeKindDefault.current =
        preset(draft.kind) !== undefined && draft.workflowId === preset(draft.kind) ? "" : null;
      if (kindWorkflowDefaults === null) deferredOrigin.current = { kind: draft.kind, workflowId: draft.workflowId };
    }
    let workflowId = draft.workflowId;
    const kindPreset = preset(kind);
    if (kindPreset !== undefined) {
      workflowBeforeKindDefault.current ??= workflowId;
      workflowId = kindPreset;
      if (kindWorkflowDefaults === null) provisionalWorkflow.current = { kind, workflowId };
    } else if (workflowBeforeKindDefault.current !== null) {
      workflowId = workflowBeforeKindDefault.current;
      workflowBeforeKindDefault.current = null;
    }
    update({ kind, workflowId });
  };

  const updateCadence = (patch: Partial<CadenceForm>): void => {
    setDraft((prev) => ({ ...prev, cadence: { ...prev.cadence, ...patch } }));
    onDirtyChange?.(true);
  };

  const [creatingWorkStream, setCreatingWorkStream] = useState(false);
  const definition = useMemo(
    () => draftToDefinition(draft, workStreamsEnabled),
    [draft, workStreamsEnabled],
  );
  const fingerprint = useMemo(() => scheduleDefinitionFingerprint(definition), [definition]);
  const expression = definition.expression;
  const previewFresh = previewedOk === fingerprint;

  const labels = parseLabelInput(draft.labels);
  // With no agent chosen the harness is not known until the run fires, so only the levels
  // every available harness offers are selectable - see `portableEffortLevels`.
  const effortLevels = draft.agent
    ? capabilitiesFor(draft.agent).effort?.levels ?? []
    : portableEffortLevels(visibleAgentTypes(geminiEnabled));
  // A level this mission STORES that the list above does not offer - a template saved on
  // Claude at `max` and later moved to Inherit, whose portable list has no `max`. Kept and
  // shown rather than dropped: a `<select>` whose value matches no option draws its first
  // one, so the form would say "harness default" over a stored `max` and save that erasure
  // the next time anything else on the form changed.
  const strandedEffort =
    draft.effort && !effortLevels.includes(draft.effort) ? draft.effort : null;
  const workflowsV2On = useFeatureFlag(WORKFLOWS_V2_FLAG_ID);
  const publishedWorkflows = useMemo(
    () => pickableWorkflows(workflowSummaries, { pick: "task", v2On: workflowsV2On, chosenId: draft.workflowId }),
    [draft.workflowId, workflowSummaries, workflowsV2On],
  );
  // Kept and shown for the reason `strandedEffort` above is: otherwise the select draws
  // None over it and saves the erasure. Named from the FULL catalog so an archived Workflow
  // reads the same here as it does on the detail row.
  const strandedWorkflow = useMemo(() => {
    if (!draft.workflowId) return null;
    if (publishedWorkflows.some((workflow) => workflow.id === draft.workflowId)) return null;
    return {
      id: draft.workflowId,
      label: afterWorkLabel(draft.workflowId, workflowSummaries),
    };
  }, [draft.workflowId, publishedWorkflows, workflowSummaries]);
  // A kind with no diff has nothing for a review Workflow to read, so the control stands down.
  const afterWorkWhy = hasReviewableDiff(draft.kind)
    ? null
    : `A ${TASK_KIND_INFO[draft.kind].label} has no diff to review, so no Workflow runs after it.`;
  // A model id belongs to one harness, so an inheriting template cannot name one. Said here,
  // on the control, rather than left to the save route to refuse.
  const modelWhy = draft.agent
    ? null
    : "Choose an agent first - a model belongs to one harness, so a mission that inherits its agent can't pin one.";

  /** Local required-field guard. Server validation stays authoritative; this improves UX. */
  function localValidation(): Partial<Record<ScheduleValidationField, string>> {
    const errors: Partial<Record<ScheduleValidationField, string>> = {};
    if (!draft.name.trim()) errors.name = "A schedule needs a name.";
    if (!draft.title.trim()) errors.title = "A task title is required so runs never spend a titling call.";
    if (!draft.intent.trim()) errors.intent = "Describe what the task should do.";
    if (!draft.repoRoot.trim()) errors.repoRoot = "Choose a repository.";
    return errors;
  }

  /**
   * The draft's definition, with a kind preset guessed before the rows loaded resolved
   * against the real rows first: saved as-is, every future run would take a built-in the
   * operator may have replaced. Rows that cannot be read keep the guess, as the hint says.
   */
  async function settledDefinition(): Promise<ScheduleDefinitionPayload> {
    const pending = pendingGuesses();
    if (kindWorkflowDefaults !== null || (!pending.guess && !pending.origin)) return definition;
    const fetched = await fetchKindWorkflowDefaults();
    setKindWorkflowDefaults(fetched ?? "unreadable");
    if (!fetched) return definition;
    const correct = settleGuesses(pending, fetched);
    setDraft(correct);
    const settled = correct(draft);
    return settled === draft ? definition : draftToDefinition(settled, workStreamsEnabled);
  }

  async function save(enable: boolean): Promise<void> {
    if (creatingWorkStream) return;
    const local = localValidation();
    if (Object.keys(local).length > 0) {
      setFieldErrors(local);
      setFormError("Fix the highlighted fields before saving.");
      return;
    }
    setSaving(true);
    setFieldErrors({});
    setFormError(null);
    const payload = await settledDefinition();

    // Save & enable must first obtain a successful preview for the CURRENT definition, so
    // a stale or failed cadence can never be enabled. Save paused skips this - a paused
    // schedule starts no clock - but still relies on the save route's own validation.
    if (enable) {
      const preview = await previewSchedule({ ...payload, excludeScheduleId: schedule?.id });
      if (!preview.ok) {
        setSaving(false);
        setFieldErrors({ [preview.error.field]: preview.error.message });
        setFormError("The cadence must preview successfully before it can be enabled.");
        return;
      }
      setPreviewedOk(scheduleDefinitionFingerprint(payload));
    }

    // A create is atomic: the route takes `enabled` in one write.
    if (!schedule) {
      const result = await createSchedule({ ...payload, enabled: enable });
      setSaving(false);
      if (!result.ok) {
        if (result.field) setFieldErrors({ [result.field]: result.error ?? "Invalid value." });
        setFormError(result.error ?? "Could not save the schedule.");
        return;
      }
      if (result.schedule) onSaved(result.schedule);
      return;
    }

    // An EDIT is two requests - Phase 3 has no atomic update-and-enabled route - so the
    // ORDER carries the safety, and the rule is: move the enabled flag to its safe side
    // before the revision changes, never after.
    //
    // Pausing (target disabled) pauses FIRST: once the pause is durable no tick can fire,
    // so the new revision is never runnable while the operator asked for paused (a tick in
    // the gap could otherwise create a task from a just-saved, immediately-due cadence).
    // Enabling (target enabled) defers the enable until AFTER the update, so a revision is
    // only ever runnable once it is saved. Either way the save itself rolls the enabled
    // flag back on failure, so a rejected edit never changes the mission's running state.
    const wasEnabled = schedule.enabled;
    const pauseFirst = !enable && wasEnabled;

    if (pauseFirst) {
      const paused = await setScheduleEnabled(schedule.id, false);
      if (!paused.ok) {
        setSaving(false);
        setFormError(paused.error ?? "Could not pause the schedule.");
        return;
      }
    }

    const result = await updateSchedule(schedule.id, payload);
    if (!result.ok) {
      // The save failed: undo the pre-emptive pause so the mission is left exactly as it
      // was (enabled, previous revision) rather than stopped by a rejected edit.
      if (pauseFirst) await setScheduleEnabled(schedule.id, true);
      setSaving(false);
      if (result.field) setFieldErrors({ [result.field]: result.error ?? "Invalid value." });
      setFormError(result.error ?? "Could not save the schedule.");
      return;
    }

    // Enable only now, after the revision is durably saved (never before).
    if (enable && !wasEnabled) {
      const toggled = await setScheduleEnabled(schedule.id, true);
      setSaving(false);
      if (!toggled.ok) {
        setFormError(
          "Saved, but the mission could not be enabled - it stays paused. Resume it from the catalog.",
        );
        return;
      }
      if (toggled.schedule) onSaved(toggled.schedule);
      return;
    }

    setSaving(false);
    if (result.schedule) onSaved(result.schedule);
  }

  return (
    <div className="rm-editor">
      <fieldset className="rm-editor-form" disabled={busy}>
        <FormSection
          title="Task template"
          blurb="Every occurrence creates an ordinary backlog task from this immutable revision."
        >
          <Field label="Mission name" error={fieldErrors.name}>
            <input
              className="field-input"
              value={draft.name}
              onChange={(event) => update({ name: event.target.value })}
              placeholder="e.g. Dependency audit"
            />
          </Field>
          {/* The hint names what the number COUNTS. Bare, it rendered as
              "Repository 202 in workspace", which parses as the repository being named 202. */}
          {workStreamsEnabled && workStreams ? (
            <>
              <div className="rm-field-row">
                <Field
                  label="Repository"
                  hint={`${repos.length} available`}
                  error={fieldErrors.repoRoot}
                >
                  <RepoCombobox
                    repos={repos}
                    value={draft.repoRoot}
                    onChange={(value) => update({ repoRoot: value })}
                  />
                </Field>
                <div className={`field rm-field${fieldErrors.workStreamId ? " has-error" : ""}`}>
                  <span className="field-label">Work stream for future runs</span>
                  <WorkStreamCombobox
                    ariaLabel="Work stream for future runs"
                    value={draft.workStreamId}
                    openStreams={workStreams.openStreams}
                    streamsById={workStreams.streamsById}
                    totals={workStreams.totals}
                    hasMoreOpen={workStreams.hasMoreOpen}
                    loadingMoreOpen={workStreams.loadingMoreOpen}
                    openLoadError={workStreams.openLoadError}
                    disabled={busy}
                    focusOnMount={focusWorkStream}
                    onCreatingChange={setCreatingWorkStream}
                    onLoadMoreOpen={workStreams.onLoadMoreOpen}
                    onChange={(streamId) => update({ workStreamId: streamId })}
                  />
                  {fieldErrors.workStreamId && (
                    <span className="rm-field-error">{fieldErrors.workStreamId}</span>
                  )}
                </div>
              </div>
              {retainedArchivedStream && (
                <div className="ws-warn-inline" role="status">
                  <Icon icon={AlertTriangle} size="sm" />
                  <span>
                    <strong>{retainedArchivedStream.name} is archived.</strong> Keeping it will
                    automatically reopen that stream the next time this mission runs - or choose an
                    open stream or Default now. Prior runs are never retargeted.
                  </span>
                </div>
              )}
            </>
          ) : (
            <Field
              label="Repository"
              hint={`${repos.length} available`}
              error={fieldErrors.repoRoot}
            >
              <RepoCombobox
                repos={repos}
                value={draft.repoRoot}
                onChange={(value) => update({ repoRoot: value })}
              />
            </Field>
          )}
          <Field label="Task title" error={fieldErrors.title}>
            <input
              className="field-input"
              value={draft.title}
              onChange={(event) => update({ title: event.target.value })}
              placeholder="e.g. Run dependency audit and update unsafe packages"
            />
          </Field>
          <Field
            label="Agent instructions"
            hint="stored as the generated task's intent"
            error={fieldErrors.intent}
            full
          >
            <textarea
              className="field-input field-textarea"
              value={draft.intent}
              onChange={(event) => update({ intent: event.target.value })}
              placeholder="What should the agent do each run?"
            />
          </Field>
          <div className="rm-field-row">
            <Field label="Agent">
              <Tooltip label="Which harness each generated task is dispatched to. Inherit follows this kind's row on Settings - Models, read when each run files its task.">
                <select
                  className="field-input"
                  value={draft.agent}
                  onChange={(event) =>
                    update({
                      agent: event.target.value as AgentType | "",
                      model: "",
                      effort: "",
                    })
                  }
                >
                  <option value="">Inherit - this kind's agent</option>
                  {pickableAgentTypes(geminiEnabled, draft.agent || null).map((agent) => (
                    <option key={agent} value={agent}>
                      {AGENT_IDENTITY[agent].label}
                    </option>
                  ))}
                </select>
              </Tooltip>
            </Field>
            <Field label="Task kind">
              <Tooltip label="What each run is asked to produce">
                <select
                  className="field-input"
                  value={draft.kind}
                  onChange={(event) => selectKind(event.target.value as TaskKind)}
                >
                  {/* Driven off the tuple, like the harness select above it. These options
                      were hand-written until a third kind was added, which is the failure
                      worth naming: a hand-written list does not fail to compile when the
                      vocabulary grows, so this control simply stopped offering a kind the
                      dispatch form beside it offered. `label - purpose` because this
                      select is the only thing on this row that says what a kind IS - the
                      dispatch form can afford the blurb beside the option, and this
                      cannot. Chat is offered here though no backlog form offers it: a
                      mission-filed chat is the one chat Foreman launches - see
                      `taskAllowsBacklog`. */}
                  {SCHEDULE_TASK_KINDS.map((kind) => (
                    <option key={kind} value={kind}>
                      {`${TASK_KIND_INFO[kind].label} - ${TASK_KIND_INFO[kind].purpose}`}
                    </option>
                  ))}
                </select>
              </Tooltip>
            </Field>
          </div>
          <div className="rm-field-row">
            <Field label="Priority" hint="optional">
              <Tooltip label="How each generated task is ranked in the backlog">
                <select
                  className="field-input"
                  value={draft.priority}
                  onChange={(event) => update({ priority: event.target.value as TaskPriority | "" })}
                >
                  <option value="">none</option>
                  {TASK_PRIORITIES.map((priority) => (
                    <option key={priority} value={priority}>
                      {PRIORITY_LABELS[priority]}
                    </option>
                  ))}
                </select>
              </Tooltip>
            </Field>
            <Field label="Labels" hint="optional - comma separated">
              <input
                className="field-input"
                value={draft.labels}
                onChange={(event) => update({ labels: event.target.value })}
                placeholder="e.g. maintenance, dependencies"
              />
              {labels.length > 0 && (
                <span className="rm-label-preview">
                  <LabelChips labels={labels} />
                  {labels.length >= MAX_LABELS && (
                    <span className="field-hint">{MAX_LABELS} maximum</span>
                  )}
                </span>
              )}
            </Field>
          </div>
          <div className="rm-field-row">
            <Field label="Model" hint={draft.model ? "overriding harness default" : "harness default"}>
              <Tooltip
                label={
                  modelWhy
                  ?? "Pin the model each run launches with, overriding the harness default"
                }
              >
                <select
                  className="field-input"
                  value={draft.model}
                  disabled={modelWhy !== null}
                  onChange={(event) => update({ model: event.target.value })}
                >
                  <option value="">harness default</option>
                  {draft.agent && (
                    <ModelCatalogOptions catalog={resolveModels(draft.agent, draft.model)} />
                  )}
                </select>
              </Tooltip>
            </Field>
            <Field label="Effort" hint={draft.effort ? "overriding harness default" : "harness default"}>
              <Tooltip
                label={
                  strandedEffort
                    ? `${strandedEffort} is kept but not offered by every harness this mission could run on, so a run that resolves to one without it falls back to that harness's default.`
                    : "How much reasoning effort each run spends, overriding the harness default"
                }
              >
                <select
                  className="field-input"
                  value={draft.effort}
                  onChange={(event) => update({ effort: event.target.value as ThinkingLevel | "" })}
                  disabled={effortLevels.length === 0 && !strandedEffort}
                >
                  <option value="">harness default</option>
                  {strandedEffort && (
                    <option value={strandedEffort} disabled>
                      {strandedEffort} - not offered here
                    </option>
                  )}
                  {effortLevels.map((level) => (
                    <option key={level} value={level}>
                      {level}
                    </option>
                  ))}
                </select>
              </Tooltip>
            </Field>
          </div>
          <Field
            label="After work"
            hint="optional - runs after each generated task"
            error={fieldErrors.workflowId}
          >
            <Tooltip label="Which Workflow runs after each generated task finishes.">
              <select
                className="field-input"
                // Shows what `draftToDefinition` would save; the draft keeps the choice.
                value={afterWorkWhy ? "" : draft.workflowId}
                disabled={afterWorkWhy !== null}
                onChange={(event) => {
                  workflowBeforeKindDefault.current = null;
                  provisionalWorkflow.current = null;
                  deferredOrigin.current = null;
                  update({ workflowId: event.target.value });
                }}
              >
                <option value="">None - finish without a Workflow</option>
                {publishedWorkflows.map((workflow) => (
                  <option key={workflow.id} value={workflow.id}>
                    {workflowOptionLabel(workflow)}
                  </option>
                ))}
                {strandedWorkflow && (
                  <option value={strandedWorkflow.id}>{strandedWorkflow.label}</option>
                )}
              </select>
            </Tooltip>
          </Field>
          {/* Outside the `<label>`, like `ModelCatalogNotice` below it: a sentence rendered
              inside one joins the control's accessible name, and this select is reached by
              that name. */}
          {afterWorkWhy && <span className="field-hint">{afterWorkWhy}</span>}
          {kindWorkflowDefaults === "unreadable" && !afterWorkWhy && (
            <span className="field-hint">
              The After work defaults on Settings → Tasks could not be read, so choosing a
              kind preselects its built-in Workflow. Check the choice before saving.
            </span>
          )}
          {strandedWorkflow && !afterWorkWhy && (
            <span className="field-hint">
              This mission names a Workflow the library no longer publishes. It is kept until
              you change it, and a run that fires meanwhile finishes with no handoff.
            </span>
          )}
          {draft.agent && <ModelCatalogNotice agent={draft.agent} />}
        </FormSection>

        <FormSection
          title="Cadence and time zone"
          blurb="Presets stay readable; the stored, validated schedule is a five-field cron expression. One hour is the minimum interval, and seconds are not expressible."
        >
          <div className="rm-field-row">
            <Field label="Repeats">
              <Tooltip label="A readable preset, or Advanced for the raw five-field expression">
                <select
                  className="field-input"
                  value={draft.cadence.preset}
                  onChange={(event) => updateCadence({ preset: event.target.value as CadencePreset })}
                >
                  {PRESETS.map((preset) => (
                    <option key={preset} value={preset}>
                      {CADENCE_PRESET_LABELS[preset]}
                    </option>
                  ))}
                </select>
              </Tooltip>
            </Field>
            {draft.cadence.preset !== "advanced" && (
              <Field label="Time">
                <Tooltip label="Wall-clock time of day in the selected time zone">
                  <input
                    className="field-input"
                    type="time"
                    value={draft.cadence.time}
                    onChange={(event) => updateCadence({ time: event.target.value })}
                  />
                </Tooltip>
              </Field>
            )}
          </div>
          {draft.cadence.preset === "weekly" && (
            <Field label="Day of week">
              <Tooltip label="Which day of the week this mission runs">
                <select
                  className="field-input"
                  value={draft.cadence.weekday}
                  onChange={(event) => updateCadence({ weekday: Number(event.target.value) })}
                >
                  {WEEKDAYS.map((day) => (
                    <option key={day} value={day}>
                      {weekdayName(day)}
                    </option>
                  ))}
                </select>
              </Tooltip>
            </Field>
          )}
          {draft.cadence.preset === "monthly" && (
            <Field label="Day of month">
              <input
                className="field-input"
                type="number"
                min={1}
                max={31}
                value={draft.cadence.monthday}
                onChange={(event) => updateCadence({ monthday: Number(event.target.value) })}
              />
            </Field>
          )}
          {draft.cadence.preset === "advanced" && (
            <Field label="Cron expression" hint="five fields: minute hour day-of-month month day-of-week" error={fieldErrors.expression}>
              <input
                className="field-input rm-mono-input"
                value={draft.cadence.expression}
                onChange={(event) => updateCadence({ expression: event.target.value })}
                placeholder="0 8 * * 1"
              />
            </Field>
          )}
          <div className="rm-field-row">
            <Field label="Time zone" error={fieldErrors.timezone}>
              <Tooltip label="The IANA time zone the wall-clock cadence is interpreted in">
                <select
                  className="field-input"
                  value={draft.timezone}
                  onChange={(event) => update({ timezone: event.target.value })}
                >
                  {timezones.map((zone) => (
                    <option key={zone} value={zone}>
                      {zone}
                    </option>
                  ))}
                </select>
              </Tooltip>
            </Field>
            <Field label="Stored expression">
              <input className="field-input rm-mono-input" value={expression} readOnly />
            </Field>
          </div>
        </FormSection>

        <FormSection
          title="Laptop availability"
          blurb="No local timer can run while the CPU is suspended. V1 offers durable local catch-up; other modes are shown for context but cannot be selected yet."
        >
          <div className="rm-radio-cards">
            <Tooltip label="Durable local catch-up: the only execution mode available in V1">
              <label className="rm-radio-card is-selected">
                <input type="radio" name="rm-availability" value="local-catchup" checked readOnly />
                <span className="rm-radio-body">
                  <strong>Catch up when Mission Control resumes</strong>
                  Persist every due instant. No work runs while this laptop is asleep or powered
                  off; overdue instants are accounted for exactly once when the daemon resumes,
                  and the catalog shows the actual delay.
                </span>
                <span className="rm-radio-tag">Recommended · V1</span>
              </label>
            </Tooltip>
            <Tooltip label="OS-assisted wake is not available yet; catch-up remains the fallback">
              <label className="rm-radio-card is-disabled">
                <input type="radio" name="rm-availability" value="os-wake" disabled />
                <span className="rm-radio-body">
                  <strong>Ask the operating system to wake this machine</strong>
                  A platform wake adapter is not available yet. When added it will fall back to
                  catch-up and never promise wall-clock execution.
                </span>
                <span className="rm-radio-tag">Not available</span>
              </label>
            </Tooltip>
            <Tooltip label="An always-on runner is a separate future project; not available yet">
              <label className="rm-radio-card is-disabled">
                <input type="radio" name="rm-availability" value="remote-runner" disabled />
                <span className="rm-radio-body">
                  <strong>Run on an always-on Mission runner</strong>
                  The only mode that can promise wall-clock execution when the laptop is off.
                  A separate remote-runner project; not available yet.
                </span>
                <span className="rm-radio-tag">Future</span>
              </label>
            </Tooltip>
          </div>
        </FormSection>

        <FormSection
          title="Overlap, missed-run and completion guardrails"
          blurb="These decide how many tasks a resume or an overlap produces, and what lets the next one through."
        >
          <Field label="When prior generated work is still active">
            <Tooltip label="Whether to skip a run while this mission's previous task is still in flight">
              <select
                className="field-input"
                value={draft.overlapPolicy}
                onChange={(event) => update({ overlapPolicy: event.target.value as ScheduleOverlapPolicy })}
              >
                <option value="skip-active">Skip and record the occurrence</option>
                <option value="allow">Create another backlog task regardless</option>
              </select>
            </Tooltip>
          </Field>
          <Field
            label="After one or more missed occurrences"
            hint={`create-all is capped at the newest ${SCHEDULE_CATCHUP_CREATE_CAP} tasks per catch-up`}
          >
            <Tooltip label="What to do with instants that came due while Mission Control was not running">
              <select
                className="field-input"
                value={draft.missedPolicy}
                onChange={(event) => update({ missedPolicy: event.target.value as ScheduleMissedPolicy })}
              >
                <option value="coalesce-latest">Coalesce to one task on resume</option>
                <option value="create-all">Create every missed task</option>
                <option value="skip">Skip every missed task</option>
              </select>
            </Tooltip>
          </Field>
          <Field
            label="When Foreman concludes a run's work is done"
            hint="a run with nothing to ship never completes on its own"
          >
            <Tooltip label="Whether Foreman's own settled verdict may complete the task a run filed. A run that ships nothing opens no pull request, so nothing else ever completes its task - and under Skip above, that one task blocks this mission for good.">
              <select
                className="field-input"
                value={draft.completionPolicy}
                onChange={(event) =>
                  update({ completionPolicy: event.target.value as ScheduleCompletionPolicy })
                }
              >
                <option value="auto-on-conclusion">Complete the task automatically</option>
                <option value="manual">Leave it open for a merge or for me</option>
              </select>
            </Tooltip>
          </Field>
        </FormSection>
      </fieldset>

      <aside className="rm-editor-preview">
        <div className="rm-panel-head">
          <h3>Preview and enable</h3>
          {!previewFresh && <span className="rm-dim rm-tiny">edited since last preview</span>}
        </div>
        <SchedulePreview
          definition={definition}
          excludeScheduleId={schedule?.id}
          ready={Boolean(
            draft.name.trim() && draft.repoRoot.trim() && draft.title.trim() && draft.intent.trim(),
          )}
          onResult={(printed, result) => {
            if (result.ok) setPreviewedOk(printed);
          }}
        />
      </aside>

      <footer className="rm-editor-foot">
        <span className="rm-dim rm-small">
          {schedule ? "Editing creates a new immutable revision." : "Draft · not enabled"}
        </span>
        {formError && (
          <span className="rm-error rm-inline-error" role="alert">
            {formError}
          </span>
        )}
        <span className="rm-spacer" />
        <Tooltip label="Discard and return to the catalog">
          <button className="btn" onClick={() => !busy && onCancel()} disabled={busy}>
            Cancel
          </button>
        </Tooltip>
        <Tooltip label="Store the configuration without starting the clock">
          <button
            className="btn"
            onClick={() => void save(false)}
            disabled={busy || creatingWorkStream}
          >
            Save paused
          </button>
        </Tooltip>
        <Tooltip label="Preview the cadence, then create/update this mission enabled">
          <button
            data-dialog-default
            className="btn btn-primary"
            onClick={() => void save(true)}
            disabled={busy || creatingWorkStream}
          >
            {busy ? "Saving…" : creatingWorkStream ? "Creating stream…" : "Save & enable"}
          </button>
        </Tooltip>
      </footer>
    </div>
  );
}

function FormSection({
  title,
  blurb,
  children,
}: {
  title: string;
  blurb: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <section className="rm-form-section">
      <h3>{title}</h3>
      <p className="rm-dim">{blurb}</p>
      <div className="rm-form-fields">{children}</div>
    </section>
  );
}

function Field({
  label,
  hint,
  error,
  full,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  full?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <label className={`field rm-field${full ? " rm-field-full" : ""}${error ? " has-error" : ""}`}>
      <span className="field-label">
        {label}
        {hint && <span className="field-hint"> {hint}</span>}
      </span>
      {children}
      {error && <span className="rm-field-error">{error}</span>}
    </label>
  );
}
