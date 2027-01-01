import { VoiceFormSubmission } from "./VoiceFormSubmission.tsx";
import { VoiceWorkStreamAmbiguityCard } from "./VoiceCardView.tsx";
import { dispatchForm, dispatchOperation, dispatchOperations, dispatchSubmissionDigest, dispatchVoiceAction,
  type DispatchOperation, type DispatchClaimBinding } from "@shared/voice-form-targets.ts";
import { useVoiceFormAdapter, type VoiceFormClient } from "../lib/voice-forms.ts";
import {
  dispatchVoiceEfforts,
  isSpokenWorkStreamDefault,
  resolveAsyncVoiceWorkStream,
  spokenDispatchEffort,
  spokenDispatchModel,
  spokenNonDefaultWorkStream,
} from "../lib/voice-dispatch-selection.ts";
import type { WorkStreamSummary } from "@shared/work-stream.ts";
import { WorkStreamCombobox } from "./work-streams/WorkStreamCombobox.tsx";
import { PinnedPlanChange, type PinnedPlanSelection } from "./PinnedPlanChange.tsx";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { managedPlanPreview, type TaskPlanDependencyRequirements } from "@shared/managed-plans.ts";
import { dependencyInputKey, dependencyInputOf } from "@shared/task-bulk.ts";
import { STACKING_SHIPPED_DEFAULT, type StackingMode } from "@shared/stacking.ts";
import { useCallback, useContext, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Clock,
  MessageSquare,
  Workflow,
  X,
} from "lucide-react";
import { Icon } from "./Icon.tsx";
import {
  TASK_KINDS,
  type Task,
  type Session,
  type TaskKind,
  type AgentType,
  type TaskPriority,
  type ThinkingLevel,
} from "@shared/types.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import {
  launchEffortFor,
  launchModelFor,
  taskKindAgent,
  taskKindEffort,
  taskKindModel,
} from "@shared/kind-defaults.ts";
import {
  capabilitiesFor,
  effortPickerLevels,
  harnessAvailable,
  pickableAgentTypes,
  plainInteractiveDispatch,
  visibleAgentTypes,
} from "@shared/harness-capabilities.ts";
import {
  BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID,
  EDITABLE_INTENT_FLAG_ID,
  FACTORY_DROID_PREVIEW_FLAG_ID,
  GEMINI_INTEGRATION_FLAG_ID,
  REPOSITORY_CLONE_FLAG_ID,
  TRUSTED_FOLDERS_FLAG_ID,
  WORKFLOWS_V2_FLAG_ID,
} from "@shared/feature-flag-registry.ts";
import { modelLabel, providerModelDefault } from "@shared/model.ts";
import { ADVISOR_CHOICE_LABELS, resolveLaunchAdvisor, type AdvisorResolution } from "@shared/advisor.ts";
import {
  DispatchSchema,
  SEE_WORK_TOUR_DEMO_INTENT,
  type HarnessesConfig,
  type TaskDependencyInput,
} from "@shared/protocol.ts";
import { withAttachments } from "@shared/attachments.ts";
import { kindAfterWork } from "@shared/after-work.ts";
import {
  BACKLOG_TASK_KINDS,
  BUILTIN_WORKFLOW_DEFAULTS,
  SCHEDULE_TASK_KINDS,
  DISPATCH_TASK_KINDS,
  MAX_LABELS,
  PRIORITY_LABELS,
  TASK_KIND_INFO,
  TASK_KIND_BEHAVIOR,
  TASK_PRIORITIES,
  followedDefaults,
  hasReviewableDiff,
  isGrillFirstTaskKind,
  taskAllowsBacklog,
  taskKindAllowsBacklog,
  CHAT_WORKFLOW_REFUSAL,
  type GrillFirstTaskKind,
} from "@shared/task.ts";
import type { EnvironmentCheckId, EnvironmentCheckView } from "@shared/environment-checks.ts";
import {
  TASK_SOURCE_KIND_INFO,
  type TaskSourceInstance,
  type TaskSourceRef,
} from "@shared/task-source.ts";
import {
  api,
  cachedRepos,
  fetchEnvironmentChecks,
  fetchHarnessesConfig,
  fetchPipelineRepos,
  fetchReposAnswer,
  fetchSkills,
  fetchTaskSources,
  onCachedReposDropped,
  type DispatchInput,
  type DispatchResult,
} from "../lib/api.ts";
import {
  readLastDispatchRepo,
  rememberDispatchRepo,
} from "../lib/lastRepo.ts";
import { WORKFLOW_LAUNCH_FIX_DOORS } from "../lib/workflow-fix.ts";
import {
  EMPTY_DISPATCH_DRAFT,
  draftCallSign,
  draftFromTask,
  draftPersonaId,
  draftStackStartEdge,
  draftsEqual,
  parseLabelInput,
  voiceLabelInput,
  taskUpdatePatch,
  type DispatchDraft,
} from "../lib/task-draft.ts";
import { backlogTrustNoticeText, stackEdgeLabel, type BacklogTrustView } from "../lib/backlog-copy.ts";
import {
  autopilotWouldJudge,
  dispatchAutopilotTrustHold,
  draftReposListed,
  resolveTrustDraft,
} from "../lib/dispatch-trust.ts";
import { useRepositoryTrustOffers } from "../useRepositoryTrustOffers.ts";
import { formatScheduledFor } from "../lib/schedules.ts";
import { repoLeaf } from "../lib/format.ts";
import {
  ModelCatalogNotice,
  ModelCatalogOptions,
  type ResolveHarnessModelCatalog,
  useHarnessModelCatalogs,
} from "../model-catalog.tsx";
import { AttachedRepoChips } from "./AttachedRepoChips.tsx";
import { repoOptionLabels, RepoCombobox } from "./RepoCombobox.tsx";
import { RepositoryName } from "./RepositoryName.tsx";
import {
  AttachmentStrip,
  readyAttachments,
  revokeAttachments,
  useImageDrop,
  type PendingAttachment,
} from "./ImageDrop.tsx";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { BacklogDeleteModal } from "./BacklogDeleteModal.tsx";
import { DeleteButton } from "./DeleteButton.tsx";
import { LabelChips, ScheduleSwitch } from "./session-bits.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { DispatchTrustCard } from "./DispatchTrustCard.tsx";
import { GRILL_FIRST_TIP } from "../lib/grill-first.ts";
import { DispatchModeToggle } from "./DispatchModeToggle.tsx";
import { DispatchPersonaField, dispatchPersonaSummary } from "./DispatchPersonaField.tsx";
import { SpokenNameField } from "./SpokenNameField.tsx";
import { rosterWithout, VoiceRosterContext } from "../lib/voice-roster.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { taskSpokenNameKey, validateSpokenName } from "@shared/voice-names.ts";
import { withoutSystemResidents, type ResidentProfile } from "@shared/residents.ts";
import { ResidentDispatch } from "../residents/ResidentDispatch.tsx";
import {
  freshResidentDispatchDraft,
  selectResidentProfile,
  type ResidentDispatchDraft,
} from "../residents/dispatch-draft.ts";
import {
  GuidedPicker,
  GuidedRail,
  GuidedToggle,
  type GuidedAnswer,
  type GuidedOption,
} from "./GuidedDispatch.tsx";
import { useGuidedDispatch } from "../lib/guided-dispatch.ts";
import { DISPATCH_DRAFT_GAP_REASON, dispatchDraftGap, dispatchRepoNote } from "../lib/dispatch-repo-notes.ts";
import { DispatchFirstRunCard, dispatchRepoCount } from "./DispatchFirstRunCard.tsx";
import { firstRunCardVisible } from "../lib/first-run-clone.ts";
import { cloneSubmitRoute, repoFieldCloneReference } from "../lib/repo-field-clone.ts";
import { CLONE_OPERATION_LABELS } from "../lib/repo-clone-copy.ts";
import { useCloneConfig } from "../useCloneConfig.ts";
import { useRepoFieldClone } from "../useRepoFieldClone.ts";
import { RepoFieldCloneRow } from "./RepoFieldCloneRow.tsx";
import { openSetupFor } from "../lib/clone-setup-link.ts";
import { useTourTargetRef } from "../tour/target-context.tsx";
import {
  GUIDED_HARNESS_KEYS,
  GUIDED_KIND_KEYS,
  NO_GUIDED_PASS,
  activeGuidedStep,
  answerGuidedStep,
  backGuidedStep,
  endGuidedPass,
  guidedMnemonic,
  isGuidedPassRunning,
  jumpToGuidedStep,
  startGuidedPass,
  type GuidedPass,
  type GuidedStepId,
} from "../lib/guided-dispatch-steps.ts";
import {
  workflowEngineOf,
  type PersonaView,
  type WorkflowConfig,
  type WorkflowEngine,
  type WorkflowLaunchFix,
  type WorkflowSummary,
} from "@shared/workflow.ts";
import { workflowDisplayName } from "@shared/workflow-v2/label.ts";
import { pickableWorkflows, workflowNeedsForeman, workflowOptionLabel } from "../workflows/pickable.ts";
import { workflowRequest } from "../workflows/workflowApi.ts";
import {
  EnsembleDispatch,
  EnsembleLaunchControls,
  useEnsembleLaunch,
} from "../ensembles/dispatch/EnsembleDispatch.tsx";
import { freshEnsembleDraft, type EnsembleDispatchDraft } from "../ensembles/dispatch/config.ts";
import {
  dispatchModeProblem,
  dispatchOpeningProblem,
  type DispatchLaunchMode,
  type DispatchMode,
  type DispatchOpening,
  type SeeWorkTourDispatchPreview,
} from "../lib/dispatch-mode.ts";
import { RepoSetupNote } from "./RepoSetupNote.tsx";
import { StandingInstructionsNote } from "./StandingInstructionsNote.tsx";
import type { EnsembleStrategyId } from "@shared/ensemble.ts";
import { supportsManagedPipelineHost, type PipelineLaunchRuntime } from "@shared/pipeline.ts";
import { CONDUCTOR_INTEGRATION_ENABLED } from "@shared/conductor-integration.ts";

/** How long the repository fields must stay unchanged before an unlisted path is judged. */
const TRUST_HOLD_SETTLE_MS = 500;

/** The runtime-specific provider contract shown where a pipeline launch is chosen. */
export function pipelineDispatchConstraint(runtime: PipelineLaunchRuntime | null): string {
  if (runtime === "agent-sdk") {
    return "Managed Agent SDK starts the selected Claude or Codex host with its Engineer skill as turn one. The host uses that harness's configured defaults; Conductor owns downstream agent, model, and effort choices, and its provider projection owns task completion. A managed launch failure does not fall back to Terminal. Its background build daemon keeps its own tmux supervision.";
  }
  if (runtime === "terminal") {
    return "Terminal remains a Claude-only compatibility setting for legacy uncommissioned work. This provider version cannot deliver a reserved Engineer run through Terminal, so new Pipeline dispatches refuse before spawn; use Managed Agent SDK. Conductor still owns downstream agent, model, effort, and task completion.";
  }
  return "The daemon has not confirmed which Conductor Engineer host this dispatch will use.";
}

/** Render leaf kept separate so both runtime explanations are covered without browser effects. */
export function PipelineDispatchConstraint({
  runtime,
}: {
  runtime: PipelineLaunchRuntime | null;
}): React.JSX.Element {
  return <>{pipelineDispatchConstraint(runtime)}</>;
}

/** Keep the persisted task agent valid when Pipeline changes who owns the host choice. */
export function pipelineAgentForKindTransition(
  kind: TaskKind,
  runtime: PipelineLaunchRuntime | null,
  agent: AgentType,
): AgentType {
  if (kind !== "pipeline") return agent;
  if (runtime === "terminal") return "claude";
  if (runtime === "agent-sdk" && !supportsManagedPipelineHost(agent)) {
    return EMPTY_DISPATCH_DRAFT.agent;
  }
  return agent;
}

const dependencyKey = dependencyInputKey;

/**
 * What a fresh dispatch form holds: nothing, except the repo the last one went to.
 *
 * Read at call time rather than captured in a constant, so a dispatch sent moments ago
 * seeds the next form in this same tab - not just the next reload. Lives here rather
 * than beside the rest of the draft shape because it is the one piece that reads the
 * browser: `lib/task-draft.ts` stays a pure translation between a form and a task.
 */
function freshDispatchDraft(repoRoot = readLastDispatchRepo()): DispatchDraft {
  return {
    ...EMPTY_DISPATCH_DRAFT,
    repoRoot,
    // Secondary repos widen one task's worktree and write scope. They are never a default
    // for the next task, even though the primary repo deliberately remains sticky.
    extraRepoRoots: [],
  };
}

/**
 * What the form prints when the daemon refuses, and whether that refusal has a door.
 *
 * `fix` is null for every refusal answered on this form - an empty task, a repo that is not a
 * checkout, a workflow to reselect. It is a settings destination only when the operator has
 * to grant something somewhere else before this launch can go.
 */
interface DispatchRefusal {
  message: string;
  fix: WorkflowLaunchFix | null;
  /**
   * The task row was saved and only its launch was refused ("saved, but ..."), so a trust
   * write from the Dispatch trust card leaves a task to launch from the backlog rather than a
   * draft to send again.
   */
  saved: boolean;
  /**
   * The primary repository of the draft that was submitted, as it was submitted. The Dispatch
   * trust card trusts this one, not whatever the repository field holds now: the field commits
   * on every keystroke, and an edit after the refusal must not turn the card into a request per
   * key for text nobody submitted.
   */
  repoRoot: string | null;
  /**
   * `notice` for the one line this slot prints that is not a refusal: the Dispatch trust card's
   * "Trusted." follow-up, which reports an outcome and must not read as a failure.
   */
  tone: "refusal" | "notice";
}

interface TourDispatchSlot {
  id: string;
  draft: DispatchDraft;
}

function freshTourDispatchDraft(preview: SeeWorkTourDispatchPreview): DispatchDraft {
  return {
    ...EMPTY_DISPATCH_DRAFT,
    repoRoot: preview.repoRoot ?? "",
    intent: preview.briefReady ? SEE_WORK_TOUR_DEMO_INTENT : "",
    title: "Tour demo",
    kind: "ship",
    agent: "codex",
    model: preview.model ?? providerModelDefault("codex", "balanced"),
    workflowId: null,
  };
}

/**
 * The secondary repos a draft sends: trimmed, with blanks dropped, and nothing else removed.
 *
 * It deliberately does NOT filter out an entry equal to the primary. It used to, and that
 * was a silent drop: retyping the primary onto an already-attached repo left the chip on
 * screen, the submit enabled, and the dispatch quietly single-repo. A chip is the operator's
 * stated intent, so the form either sends it or refuses - see `repoCollision`, which blocks
 * the submit and names the repo instead.
 */
function attachedRepoRoots(d: DispatchDraft): string[] {
  return d.extraRepoRoots.map((raw) => raw.trim()).filter(Boolean);
}

/**
 * The attached repo that is also the primary, or is attached twice - or null.
 *
 * STRING equality, and that bound is the honest one: only the daemon resolves a path to a
 * repo's main checkout, so it stays the authority on whether two spellings are one repo and
 * refuses those itself. What this catches is the case the operator can SEE - the same text
 * in two places - which is exactly the one that would otherwise be dropped without a word.
 */
function repoCollision(d: DispatchDraft): string | null {
  const primary = d.repoRoot.trim();
  const attached = attachedRepoRoots(d);
  return attached.find((root, i) => root === primary || attached.indexOf(root) !== i) ?? null;
}

/**
 * "Nothing put aside", for the after-work choice a scout switch stashes.
 *
 * A sentinel rather than `undefined`, because `undefined` is itself one of the three
 * values a stash can hold - it is the draft's way of saying "follow the dispatch default"
 * - and a fresh form stashes exactly that. Conflating the two would turn the very common
 * default-then-scout-then-ship reversal into a no-op.
 */
const NO_STASH = Symbol("no-stash");
type StashedWorkflowId = DispatchDraft["workflowId"] | typeof NO_STASH;
type ProvisionalWorkflow = { kind: TaskKind; workflowId: string | null };

const UNRESOLVED_KIND_DEFAULT =
  "The After work defaults on Settings → Tasks could not be read, so this kind's After work default is unknown. Choose an After work Workflow, or try again.";
type StashedDependencies = DispatchDraft["dependencies"] | typeof NO_STASH;

/**
 * True when a draft holds nothing worth keeping - so "Clear" has nothing to do.
 *
 * The seeded repo is not "something worth keeping": it was carried over from the last
 * dispatch, not typed here, and Clear puts it back rather than blanking it. Comparing
 * against the seed instead of "" is what keeps Clear greyed out on a form nobody has
 * touched yet.
 */
function isEmptyDispatchDraft(d: DispatchDraft, seedRepo = readLastDispatchRepo()): boolean {
  return (
    d.repoRoot.trim() === seedRepo &&
    d.extraRepoRoots.length === 0 &&
    !d.intent.trim() &&
    !d.title.trim() &&
    !d.labels.trim() &&
    d.attachments.length === 0 &&
    d.kind === EMPTY_DISPATCH_DRAFT.kind &&
    d.agent === EMPTY_DISPATCH_DRAFT.agent &&
    d.priority === EMPTY_DISPATCH_DRAFT.priority &&
    d.model === EMPTY_DISPATCH_DRAFT.model &&
    d.effort === EMPTY_DISPATCH_DRAFT.effort &&
    d.advisorModel === EMPTY_DISPATCH_DRAFT.advisorModel &&
    d.personaId === EMPTY_DISPATCH_DRAFT.personaId &&
    !d.callSign.trim() &&
    d.workflowId === EMPTY_DISPATCH_DRAFT.workflowId &&
    (d.workStreamId === null || d.workStreamSeeded === true) &&
    d.planStorage === EMPTY_DISPATCH_DRAFT.planStorage &&
    d.grillFirst === EMPTY_DISPATCH_DRAFT.grillFirst &&
    d.enabled === EMPTY_DISPATCH_DRAFT.enabled &&
    d.dependencies.length === 0
  );
}

/** Work streams props handed to Dispatch when the `work-streams` feature flag is enabled. */
export interface DispatchWorkStreamsProps {
  activeFilterStreamId: string | null;
  /** Present when the active `#/fleet?stream=` filter has not resolved yet or failed to load. */
  unresolvedFilter?: {
    streamId: string;
    error: string | null;
    onRetry: () => void;
  } | null;
  openStreams: readonly WorkStreamSummary[];
  archivedStreams: readonly WorkStreamSummary[];
  streamsById: ReadonlyMap<string, WorkStreamSummary>;
  totals: { open: number; archived: number };
  hasMoreOpen: boolean;
  hasMoreArchived: boolean;
  loadingMoreOpen: boolean;
  openLoadError?: string | null;
  onLoadMoreOpen: () => void;
  loadAllOpen: () => Promise<
    { ok: true; streams: WorkStreamSummary[] } | { ok: false; error: string }
  >;
  loadAllArchived: () => Promise<
    { ok: true; streams: WorkStreamSummary[] } | { ok: false; error: string }
  >;
  ensureStreamDetail?: (id: string, opts?: { force?: boolean }) => Promise<unknown>;
}

function ensembleDraftsEqual(
  a: EnsembleDispatchDraft,
  b: EnsembleDispatchDraft,
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The configured sources this task could actually be filed into.
 *
 * The SAME two questions the daemon asks, deliberately - `pushTask` refuses a kind whose
 * `canPush` is false and a source whose stored `repoRoot` is not the task's, by exact string
 * comparison of two values that were both resolved to a git root when they were stored. The
 * browser cannot run git, so it cannot re-derive either of them; matching the daemon's
 * comparison exactly is what keeps the modal from offering an action the route would refuse.
 *
 * `canPush` is readable here because it lives on the pure half of the contract
 * (`TASK_SOURCE_KIND_INFO`), which is the whole reason it was put there: the modal decides
 * whether to offer the action without importing an implementation the browser cannot load.
 */
function eligiblePushSources(
  sources: TaskSourceInstance[],
  repoRoot: string,
): TaskSourceInstance[] {
  return sources.filter((s) => TASK_SOURCE_KIND_INFO[s.kind].canPush && s.repoRoot === repoRoot);
}

/** What to call a source in a picker: the operator's own name for it, else its kind's. */
function sourceName(source: TaskSourceInstance): string {
  return source.label.trim() || TASK_SOURCE_KIND_INFO[source.kind].label;
}

/**
 * The push surface's state, tagged with the task it belongs to.
 *
 * The tag is the whole point of the type: see the state's declaration in `DispatchModal`.
 * Every field here answers a question about ONE task, and a reader that forgets which task
 * shows another one's issue as this one's.
 */
type PushState = {
  taskId: string;
  /** Which eligible source the operator picked. Null takes the first. */
  sourceId: string | null;
  /** What the push created, read off the route's own 200 body. */
  ref: TaskSourceRef | null;
  /** The daemon's own refusal, kept verbatim. */
  error: string | null;
  /** The 504: the item MAY exist, so the action is withdrawn rather than offered again. */
  outcomeUnknown: boolean;
};

/** Nothing asked yet, for this task. */
function freshPushState(taskId: string): PushState {
  return { taskId, sourceId: null, ref: null, error: null, outcomeUnknown: false };
}

/**
 * Re-exported so a caller that opens this form needs one import, not two. The shapes
 * themselves live in `lib/dispatch-mode.ts`, which also holds the rule that makes a
 * contradictory opening unrepresentable - see the header there.
 */
export type { DispatchOpening, SeeWorkTourDispatchPreview };

/**
 * A kept working copy of one backlog task: what the operator has written, and the
 * `seed` it was written on top of. The seed is what makes the copy falsifiable - see
 * the staleness test in `DispatchLayer`.
 */
type EditSlot = { id: string; seed: DispatchDraft; draft: DispatchDraft };

/**
 * What the "no override" option is called - the auto-recommended choice, so it names
 * the model the dispatch will really run on rather than saying a bare "Default" the
 * operator would have to open Settings to decode.
 *
 * Three readings, all honest: the configured default by name; "the harness decides"
 * when no default is set (nothing is passed to the CLI, so its own configuration
 * wins); and a plain "Default" in the instant before the config lands, which never
 * claims a model it can't see.
 */
export function defaultModelOptionLabel(
  agent: AgentType,
  kind: TaskKind,
  defaults: HarnessesConfig | null,
  resolveModels: ResolveHarnessModelCatalog,
): string {
  if (!defaults) return "Default";
  // Which TIER the value came from, named, because there are now two of them and they can
  // disagree. A form that says "Default - Sonnet" while a `plan` row is about to launch this
  // on Opus is confidently stating the wrong source, and the operator's only way to find out
  // is to dispatch and read the card.
  const fromKind = taskKindModel(defaults, agent, kind);
  if (fromKind) {
    const label = resolveModels(agent, fromKind).choices.find((m) => m.id === fromKind)?.label ?? fromKind;
    return `Default for ${TASK_KIND_INFO[kind].label} - ${label}`;
  }
  const id = defaults.defaultModel[agent];
  if (!id) return "Default - whatever the harness is set to";
  const label = resolveModels(agent, id).choices.find((m) => m.id === id)?.label ?? id;
  return `Default - ${label}`;
}

/**
 * The same, for effort - and it has to be told which model, for the reason the resolver is:
 * the kind's level applies only if the harness offers it ON THE MODEL this task will launch
 * with, and `levelsFor` narrows per model.
 */
export function defaultEffortOptionLabel(
  agent: AgentType,
  kind: TaskKind,
  model: string | null,
  defaults: HarnessesConfig | null,
): string {
  if (!defaults) return "Default";
  const fromKind = taskKindEffort(defaults, agent, kind, model);
  if (fromKind) return `Default for ${TASK_KIND_INFO[kind].label} - ${fromKind}`;
  const level = launchEffortFor(defaults, agent, kind, null, model);
  return level ? `Default - ${level}` : "Default - whatever the harness is set to";
}

/**
 * What the three crew questions describe, hoisted to constants because two surfaces now ask
 * each one: the field's own `<select>`, and the guided pass's floating list over it. Hovering
 * an option in the list has to say what hovering the control says, or the pass would be a
 * place where the app describes the same choice in different words.
 */
const AGENT_FIELD_TIP =
  "Which harness this task is dispatched to - switching resets the model and effort overrides";
/**
 * Grill me first: this dispatch's override of its kind's default on Settings -> Tasks, as a
 * toggle chip in a bar under the Task box - where the request is written, which is when its
 * author knows whether it is clear enough to start on. What it does is the chip's tooltip; the
 * bar's trailing text says where the value came from.
 *
 * An untouched chip sends nothing and the daemon pins the kind's default, so the chip only
 * claims an answer once it knows that default: `aria-pressed="mixed"`, and disabled, while it
 * loads; mixed but choosable when it could not be read. It never shows an "off" it would not
 * send. Outside the Task `<label>` on purpose: inside it, the chip's text would become part of
 * the text box's accessible name.
 */
function GrillFirstBar({
  kind,
  choice,
  fallback,
  editing,
  className,
  onChange,
}: {
  kind: TaskKind;
  /** The choice made on this form, or undefined to follow the default. */
  choice: boolean | undefined;
  /** The kind's default: undefined while loading, null when it could not be read. */
  fallback: boolean | null | undefined;
  /** The backlog editor, whose value is the task's own pin rather than a default to reset to. */
  editing: boolean;
  className: string;
  onChange: (grillFirst: boolean | undefined) => void;
}): React.JSX.Element {
  const label = TASK_KIND_INFO[kind].label;
  const value = choice ?? fallback;
  const known = typeof value === "boolean";
  const overridden = choice !== undefined && typeof fallback === "boolean" && choice !== fallback;
  const tip = value === undefined
    ? `${GRILL_FIRST_TIP} Reading this kind's default from Settings → Tasks…`
    : value === null
      ? `${GRILL_FIRST_TIP} This kind's default could not be read, so an untouched chip follows it; click it to choose for this task.`
      : GRILL_FIRST_TIP;
  // Where the value came from. A choice reads as this task's own unless it merely repeats a
  // default the form can see; the editor's value is always the task's pin.
  const status = value === undefined
    ? `Reading the ${label} default…`
    : choice === undefined
      ? fallback === null ? `${label} default unknown` : `Follows the ${label} default`
      : editing || fallback !== choice
        ? `${choice ? "On" : "Off"} for this task`
        : `Same as the ${label} default`;
  return (
    <div className={`dispatch-composer-bar${className}`}>
      <Tooltip label={tip}>
        <button
          type="button"
          className="grill-chip dispatch-grill-chip"
          aria-pressed={known ? value : "mixed"}
          disabled={value === undefined}
          onClick={() => onChange(!(value === true))}
        >
          <Icon icon={MessageSquare} size="sm" />
          Grill me first
          {overridden && <span className="grill-chip-dot" aria-hidden />}
        </button>
      </Tooltip>
      <span className="dispatch-composer-status">
        {status}
        {overridden && !editing && (
          <>
            {" · "}
            <Tooltip label={`Follow the ${label} default again`}>
              <button type="button" className="link-btn" onClick={() => onChange(undefined)}>
                Reset
              </button>
            </Tooltip>
          </>
        )}
      </span>
    </div>
  );
}

/**
 * Which advisor this launch will get, and where that came from - read-only, because the
 * advisor is chosen per model on Settings -> Harnesses. The one action is for a pin a task
 * was saved with before that move: "Use Settings" clears it on the next save.
 */
function DispatchAdvisorLine({
  agent,
  resolution,
  model,
  className,
  onUseSettings,
}: {
  agent: AgentType;
  resolution: AdvisorResolution;
  model: string | null;
  className: string;
  onUseSettings: () => void;
}): React.JSX.Element {
  const value = resolution.choice ? ADVISOR_CHOICE_LABELS[resolution.choice] : "Inherit";
  const settingsLink = (
    <Tooltip label="Open Settings → Harnesses, where the advisor is chosen per model">
      <a href="#/settings/harnesses">Settings → Harnesses</a>
    </Tooltip>
  );
  return (
    <p className={`dispatch-advisor-line${className}`} role="note" aria-label="Advisor for this launch">
      <span className="dispatch-advisor-label">Advisor</span>
      <span className="dispatch-advisor-value">{value}</span>
      {resolution.source === "task" ? (
        <>
          <span>saved on this task before the advisor moved to {settingsLink}.</span>
          <Tooltip label="Clear this task's advisor so Settings → Harnesses chooses it when it launches">
            <button type="button" className="btn btn-ghost dispatch-advisor-clear" onClick={onUseSettings}>
              Use Settings
            </button>
          </Tooltip>
        </>
      ) : resolution.source === "override" ? (
        <span>for {modelLabel(model) ?? model}, from {settingsLink}</span>
      ) : resolution.choice ? (
        <span>from {settingsLink}</span>
      ) : (
        <span>inherits {AGENT_IDENTITY[agent].label}&apos;s own settings. Change it on {settingsLink}.</span>
      )}
    </p>
  );
}

const KIND_FIELD_TIP =
  "What this task is asked to produce - a kind with no diff also clears the after-work Workflow";
const AFTER_WORK_FIELD_TIP =
  "Run a published Workflow when Foreman confirms this agent's work is complete";
const V2_AFTER_WORK_TIP = "Have this Workflow review the work when the agent submits it";

/**
 * What a harness would launch with, as one line - the model and effort the pass deliberately
 * does not ask about, said out loud so choosing a harness is not choosing them blind.
 *
 * Null until the defaults land, and null for a harness the machine has nothing configured
 * for; both render as an option with no second line rather than as a promise the form cannot
 * keep.
 */
export function harnessDefaultsLine(
  agent: AgentType,
  kind: TaskKind,
  defaults: HarnessesConfig | null,
  resolveModels: ResolveHarnessModelCatalog,
): string | null {
  if (!defaults) return null;
  // Through the SAME ladder the daemon runs, so the line under a harness option in the guided
  // pass is what that harness would actually launch this kind with - kind tier included.
  const modelId = launchModelFor(defaults, agent, kind, null, null);
  const model = modelId
    ? resolveModels(agent, modelId).choices.find((m) => m.id === modelId)?.label ?? modelId
    : null;
  const effort = launchEffortFor(defaults, agent, kind, null, modelId);
  const parts = [model, effort].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * Owns the dispatch draft and mounts the modal over it. Stays mounted whether or
 * not the modal is open, which is the whole point of the indirection:
 *  - the draft can't live in the modal, which unmounts on close and would take a
 *    half-written task with it;
 *  - it can't live in App either, where every keystroke would re-render the
 *    session grid - dozens of cards, each with an ActionBar - behind the backdrop
 *    where none of it can be seen. A child's state update doesn't re-render its
 *    parent, so parking the draft here keeps typing inside the modal subtree.
 *
 * The modal itself still mounts per open, so its fetch-repos and autofocus
 * effects run each time.
 *
 * TWO drafts, not one. `editTask` reopens this same form over a task already in the
 * backlog, and that working copy is kept in its own slot: a half-written new dispatch
 * must survive someone clicking a backlog card to check what they queued yesterday,
 * and it would not if the two shared a slot. Only one task is held at a time, though -
 * opening the editor on a different card seeds fresh from that card's stored row, so
 * an unsaved edit lives exactly as long as the operator keeps coming back to it.
 *
 * And only as long as the ROW it was written against stands still. A kept working copy
 * is a picture of the task as it read when the form was closed, and the task is live:
 * the board's priority picker, another window, a task source. Reopening on the old
 * picture would show values the daemon no longer holds and save them back over the
 * newer ones - the reported bug, where a priority set on the card came back changed by
 * a save that was only meant to fix a typo. So the slot carries the seed it was built
 * from, and a reopen whose row has moved on drops it and starts from the row.
 */
function DispatchDraftOwner({
  formClient,
  onVoiceOpen,
  opening,
  suspended = false,
  tasks = [],
  sessions = [],
  personas = [],
  workflowSummaries = [],
  foremanEnabled = false,
  backlogTrust = null,
  harnessesRevision = 0,
  pipelinesRevision = "count:0",
  stackingDefault = STACKING_SHIPPED_DEFAULT,
  onClose,
  onOpenSchedule,
  onOpenLaunchFix,
  onOpenEnvironmentFix,
  onOpenRepositorySetup,
  onEnsembleLaunched,
  residentProfiles = [],
  onEditResidentProfile,
  workStreams,
}: {
  formClient?: VoiceFormClient;
  onVoiceOpen?: () => void;
  /**
   * What this opening is FOR, or `null` for a closed form.
   *
   * ONE input rather than the four booleans-and-optionals this used to take, because those
   * four could be combined into openings with no meaning - a task to edit alongside an armed
   * Ensemble strategy, a tour preview alongside either - and the form then had to invent a
   * precedence between them. A caller now names the job, and exactly one mode comes out of it.
   *
   * The Library's strategy launchers reach Ensemble mode through here rather than by setting
   * the launch mode themselves: mode and Ensemble draft are this component's state (so
   * switching mode or closing loses neither), and a caller allowed to write them would be a
   * second place that decides what Ensemble mode means. An opening is a request; the layer
   * applies it.
   */
  opening: DispatchOpening | null;
  /** A card-only route hides the form while this owner retains its drafts and attachment URLs. */
  suspended?: boolean;
  tasks?: Task[];
  sessions?: Session[];
  /** Live Personas, for the Ensemble evaluator-guidance selector and the Advanced Persona choice. */
  personas?: PersonaView[];
  /** Live Workflow summaries, for the optional post-selection handoff placement. */
  workflowSummaries?: WorkflowSummary[];
  /** Whether the completion detector needed by an after-work Workflow is running. */
  foremanEnabled?: boolean;
  /**
   * Foreman's loaded posture (`App`'s `backlogTrust`), for the Dispatch trust card's autopilot
   * hold. Null until both Foreman reads land, so the card never guesses at a hold.
   */
  backlogTrust?: BacklogTrustView | null;
  /**
   * `MissionState.harnessesRevision`. Forwarded to the modal so a change to the per-harness
   * defaults re-reads them WHILE THE MODAL IS OPEN - the read used to happen only on open,
   * so a modal left open kept naming a model that was no longer the default.
   */
  harnessesRevision?: number;
  /** Refetch exact active pipeline roots when observation consent changes under an open modal. */
  pipelinesRevision?: string;
  /**
   * The effective Stacked pull requests default (`SettingsStatus.shipping.stacking`), which a
   * same-repository dependency chip shows as the mode it inherits until the operator picks one.
   */
  stackingDefault?: StackingMode;
  onClose: () => void;
  /** Open Recurring Missions from a generated task's read-only provenance in edit mode. */
  onOpenSchedule?: (scheduleId: string, occurrenceId?: string, scheduledFor?: number) => void;
  /**
   * Open the settings screen that grants what a refused launch was missing.
   *
   * The modal closes itself first: the destination is a full page under this dialog, and a
   * form left standing over the screen the operator was just sent to is not an offer.
   */
  onOpenLaunchFix?: (fix: WorkflowLaunchFix) => void;
  /**
   * Open the Setup row that repairs what an environment warning reports. Closes the form
   * first, for `onOpenLaunchFix`'s reason.
   */
  onOpenEnvironmentFix?: (check: EnvironmentCheckId) => void;
  /**
   * Open Setup at the Repositories family's add-directory control, from the Repo field's notes
   * on an install with nothing indexed. Closes the form first, for `onOpenLaunchFix`'s reason.
   */
  onOpenRepositorySetup?: () => void;
  /** Navigate to a freshly launched Ensemble run's detail. */
  onEnsembleLaunched?: (runId: string) => void;
  /** Live resident profiles, for the Resident mode's profile cards. */
  residentProfiles?: ResidentProfile[];
  /**
   * Leave Dispatch for the Residents page, on one profile or on its rail. The form closes
   * first, for `onOpenLaunchFix`'s reason: the destination is a page under this dialog.
   */
  onEditResidentProfile?: (profileId: string | null) => void;
  /** Active Work streams context when the `work-streams` feature flag is on; omitted when off. */
  workStreams?: DispatchWorkStreamsProps;
}): React.JSX.Element | null {
  /**
   * An opening that means more than one thing is refused here, before it can seed anything.
   *
   * The union above makes these unreachable from TypeScript, so what is left is a value that
   * never went through the compiler - a hand-built object, a stale bundle, a caller reaching
   * in from plain JavaScript. Treating one as CLOSED is the whole point: the old code would
   * have picked a winner and rendered a form whose fields and submit path came from two
   * different jobs, and a form that quietly does the wrong thing is worse than no form. The
   * reason is logged once, because the fix belongs to whoever wrote the caller.
   */
  const openingProblem = dispatchOpeningProblem(opening);
  const requested = openingProblem ? null : opening;
  const editTask = requested?.kind === "edit" ? requested.task : null;
  const tourDemo = requested?.kind === "tour" ? requested.demo : null;
  const seedRepo = requested?.kind === "new" ? requested.followUp?.repoRoot : undefined;
  const [draft, setDraft] = useState<DispatchDraft>(() => freshDispatchDraft(seedRepo));
  // Seed a fresh empty draft from the active Fleet work-stream filter when opening Dispatch
  // (View 07 Option A), without ever overwriting a non-empty draft or an explicit override
  // (including an explicit Reset to Default). Also seeds once a previously unresolved filter
  // finishes resolving while the untouched draft is still open.
  const wasOpenForCreate = useRef(false);
  const wasUnresolvedFilter = useRef(false);
  const isOpenForCreate =
    requested !== null && (requested.kind === "new" || requested.kind === "ensemble");
  const workStreamsEnabled = Boolean(workStreams);
  const activeFilterStreamId = workStreams?.activeFilterStreamId ?? null;
  const unresolvedFilterActive = Boolean(workStreams?.unresolvedFilter);
  const ensureEditStreamDetail = workStreams?.ensureStreamDetail;
  const editWorkStreamId = editTask?.workStreamId ?? null;
  const editWorkStreamKnown = Boolean(
    editWorkStreamId && workStreams?.streamsById.has(editWorkStreamId),
  );
  useEffect(() => {
    if (!workStreamsEnabled || !editWorkStreamId || editWorkStreamKnown) return;
    void ensureEditStreamDetail?.(editWorkStreamId);
  }, [workStreamsEnabled, editWorkStreamId, editWorkStreamKnown, ensureEditStreamDetail]);
  useEffect(() => {
    const justOpened = isOpenForCreate && !wasOpenForCreate.current;
    const justResolvedFilter =
      isOpenForCreate && wasUnresolvedFilter.current && !unresolvedFilterActive;
    wasOpenForCreate.current = isOpenForCreate;
    wasUnresolvedFilter.current = unresolvedFilterActive;
    if ((!justOpened && !justResolvedFilter) || !workStreamsEnabled) return;
    setDraft((current) => {
      if (current.workStreamExplicitDefault) return current;
      if (!isEmptyDispatchDraft(current, seedRepo)) return current;
      if (activeFilterStreamId) {
        return {
          ...current,
          workStreamId: activeFilterStreamId,
          workStreamSeeded: true,
          workStreamExplicitDefault: false,
        };
      }
      if (current.workStreamSeeded) {
        return {
          ...current,
          workStreamId: null,
          workStreamSeeded: false,
          workStreamExplicitDefault: false,
        };
      }
      return current;
    });
  }, [
    isOpenForCreate,
    seedRepo,
    workStreamsEnabled,
    activeFilterStreamId,
    unresolvedFilterActive,
  ]);
  // Lives with the draft, which outlives the modal: a guess left by a closed form is still a guess.
  const draftProvisionalWorkflow = useRef<ProvisionalWorkflow | null>(null);
  // The tour demonstrates the real form without borrowing or erasing the operator's draft.
  // This temporary slot lives beside the owner's existing new/edit slots and disappears when
  // a later tour id replaces it. It is not a second Dispatch owner or a persisted draft.
  const [storedTourSlot, setTourSlot] = useState<TourDispatchSlot | null>(() =>
    tourDemo ? { id: tourDemo.id, draft: freshTourDispatchDraft(tourDemo) } : null,
  );
  let tourSlot = storedTourSlot;
  if (tourDemo) {
    const nextDraft = tourSlot?.id === tourDemo.id
      ? {
          ...tourSlot.draft,
          model: tourDemo.model ?? tourSlot.draft.model,
          ...(tourDemo.repoRoot && !tourSlot.draft.repoRoot.trim()
            ? { repoRoot: tourDemo.repoRoot }
            : {}),
          ...(tourDemo.briefReady && !tourSlot.draft.intent
            ? { intent: SEE_WORK_TOUR_DEMO_INTENT }
            : {}),
        }
      : freshTourDispatchDraft(tourDemo);
    if (tourSlot?.id !== tourDemo.id || !draftsEqual(tourSlot.draft, nextDraft)) {
      tourSlot = { id: tourDemo.id, draft: nextDraft };
      setTourSlot(tourSlot);
    }
  }
  /**
   * The guided pass belongs to the new-dispatch draft, so it has the same lifetime.
   *
   * `null` means this draft has not started a pass yet. When Guided is on, the modal derives
   * the first question from that value; the first answer replaces it with the real progress.
   * Keeping it here means dismissing the modal loses neither answered rungs nor a completed
   * handoff. Clear and a successful submit rotate both the draft and this state together.
   */
  const [guidedPass, setGuidedPass] = useState<GuidedPass | null>(null);
  // The Single vs Ensemble launch mode and the Ensemble draft live BESIDE the compose draft,
  // so switching mode or closing the modal loses neither. Edit mode is always Single: an
  // existing backlog Task cannot be turned into an Ensemble.
  const [launchMode, setLaunchMode] = useState<DispatchLaunchMode>("single");
  const [ensembleDraft, setEnsembleDraft] = useState<EnsembleDispatchDraft>(freshEnsembleDraft);
  // Resident mode's draft, beside the other two for the same reason: switching mode or closing
  // the form loses none of it.
  const [residentDraft, setResidentDraft] = useState<ResidentDispatchDraft>(freshResidentDispatchDraft);
  // Read by the dispatch-accepted callback below, which can fire after the modal
  // instance that armed it is gone - a stale closure would compare against
  // whatever the draft held when that instance last rendered.
  const draftRef = useRef(draft);
  const tourDraftRef = useRef(tourSlot?.draft ?? null);
  const ensembleDraftRef = useRef(ensembleDraft);
  draftRef.current = draft;
  useEffect(() => () => revokeAttachments(draftRef.current.attachments), []);
  tourDraftRef.current = tourSlot?.draft ?? null;
  ensembleDraftRef.current = ensembleDraft;

  // The working copy of the task being edited, if any, beside the seed it was built
  // from. Seeded during render rather than from an effect: an effect would show one
  // frame of whatever the slot last held - an empty form, or the PREVIOUS task's text -
  // and a task whose intent blinks blank is a task that looks like it lost its intent.
  const [edit, setEdit] = useState<EditSlot | null>(null);
  const editProvisionalWorkflow = useRef<ProvisionalWorkflow | null>(null);
  const stored = editTask ? draftFromTask(editTask) : null;
  // Which task the open form is over. Held as state so the staleness test below runs
  // exactly once per opening, and never again while the form is up: re-testing on every
  // render would re-seed the fields under the operator's cursor the moment anything
  // touched the row, which loses the very typing the slot exists to keep.
  const [openedOn, setOpenedOn] = useState<string | null>(null);
  const openOn = editTask ? editTask.id : null;
  if (openOn !== openedOn) {
    setOpenedOn(openOn);
    // The row moved while this form was closed, so the working copy describes a task
    // that no longer exists. Dropping it costs an abandoned draft; keeping it costs
    // whoever made that change their change, silently, on the next Save.
    if (openOn && edit?.id === openOn && stored && !draftsEqual(edit.seed, stored)) setEdit(null);
    // The guess belongs to the slot: a form opened without that slot, on another task or
    // after it was saved, dropped or reverted, must not inherit it.
    if (openOn && !(edit?.id === openOn && !(stored && !draftsEqual(edit.seed, stored)))) {
      editProvisionalWorkflow.current = null;
    }
  }
  /**
   * The mode the OPERATOR last chose, as distinct from one a launch intent imposed.
   *
   * The modal deliberately keeps its launch mode across a close - switching mode and closing
   * must lose neither. That was unambiguous while the toggle was the only way in; a Library
   * strategy card is a second way, and without this an operator who launched one ensemble
   * would find every later Dispatch sitting in Ensemble mode, having never asked for it.
   * So an intent arms Ensemble for its own opening, and hands the mode back when it is spent.
   */
  const operatorMode = useRef<DispatchLaunchMode>("single");
  /**
   * Entering Ensemble ends the guided pass, and this is the one place that knows both routes
   * in: the operator's own toggle, and a Library launch intent arriving as an opening.
   *
   * It used to be an effect inside the modal, and could not stay one. The pass belongs to a
   * Single dispatch - Ensemble's body replaces the very controls the questions point at - so
   * Ensemble mode is not handed a way to write pass state at all, which leaves ending it to
   * whoever owns it. Every answer already in the draft stays in the draft; what ends is the
   * asking.
   */
  const endPassForEnsemble = useCallback(() => {
    setGuidedPass((current) => endGuidedPass(current ?? NO_GUIDED_PASS));
  }, []);
  const chooseLaunchMode = useCallback((mode: DispatchLaunchMode) => {
    operatorMode.current = mode;
    setLaunchMode(mode);
    // A guided pass belongs to Single; Ensemble and Resident replace the controls it asks about.
    if (mode !== "single") endPassForEnsemble();
  }, [endPassForEnsemble]);

  // A launch intent is applied the way the edit slot above is - during render, once per
  // opening, keyed on what was asked for - so the modal never paints one frame of Single
  // mode before flipping to Ensemble.
  const [armedStrategy, setArmedStrategy] = useState<EnsembleStrategyId | null>(null);
  const askedStrategy = requested?.kind === "ensemble" ? requested.strategyId : null;
  if (askedStrategy !== armedStrategy) {
    setArmedStrategy(askedStrategy);
    if (askedStrategy) {
      setLaunchMode("ensemble");
      endPassForEnsemble();
      // Only RESET the config when the strategy actually changes, which is the rule the
      // in-modal strategy picker keeps: relaunching the same strategy from the Library must
      // not throw away a config the operator already filled in.
      if (ensembleDraft.strategyId !== askedStrategy) {
        setEnsembleDraft(freshEnsembleDraft(askedStrategy));
      }
    } else {
      setLaunchMode(operatorMode.current);
    }
  }
  // A Resident opening - the Residents page's Launch - is applied the same way: once per
  // opening, during render, arming Resident mode on the profile it names. The repository is
  // pre-filled from that profile unless the operator already typed one of their own.
  const [armedResident, setArmedResident] = useState<string | null>(null);
  const askedResident = requested?.kind === "resident" ? `resident:${requested.profileId ?? ""}` : null;
  if (askedResident !== armedResident) {
    setArmedResident(askedResident);
    if (requested?.kind === "resident") {
      setLaunchMode("resident");
      endPassForEnsemble();
      if (requested.profileId) {
        const next = residentProfiles.find((profile) => profile.id === requested.profileId) ?? null;
        if (next) setResidentDraft(selectResidentProfile(residentDraft, next));
      }
    } else if (!askedStrategy) {
      setLaunchMode(operatorMode.current);
    }
  }

  const slot = editTask && edit?.id === editTask.id ? edit : null;
  const editDraft = slot ? slot.draft : stored;
  // The effective slot, refreshed every render, for the callbacks below that can fire
  // long after the render that armed them.
  const editRef = useRef<EditSlot | null>(null);
  editRef.current =
    editTask && editDraft && stored
      ? { id: editTask.id, seed: slot ? slot.seed : stored, draft: editDraft }
      : null;

  const onEditDraftChange = useCallback((next: DispatchDraft) => {
    const cur = editRef.current;
    if (cur) setEdit({ ...cur, draft: next });
  }, []);

  // A dispatch is accepted server-side. The reply to an async network POST can
  // land after the modal has been closed and reopened, so reconcile against what
  // the draft holds *now*, not against the instance that sent it:
  //  - unchanged since dispatch -> it's been consumed; clear and close, whether or
  //    not the modal is still open (a closed modal makes the close a no-op, and
  //    reopening shows an empty form instead of a ghost that invites a duplicate).
  //  - edited since dispatch -> that's newer input; keep it and leave the modal be.
  const onSubmitted = useCallback(
    (submitted: DispatchDraft) => {
      if (!draftsEqual(draftRef.current, submitted)) return;
      // The task has the paths now; these thumbnails are the last thing holding the
      // blobs. (The files themselves stay on the daemon - the agent hasn't read them
      // yet, and won't for as long as it takes to provision a worktree.)
      revokeAttachments(draftRef.current.attachments);
      // Fresh, not blank: the repo just dispatched into is the one the next task is
      // most likely to want, and it was remembered before this fired.
      setDraft(freshDispatchDraft());
      setGuidedPass(null);
      onClose();
    },
    [onClose],
  );

  const beginVoiceWrite = useCallback((submitted: DispatchDraft, claim: string) => {
    const current = draftRef.current;
    if (current.voiceWrite || !draftsEqual(current, submitted)) return;
    const pending: DispatchDraft = { ...current, voiceWrite: { claim, status: "pending" } };
    draftRef.current = pending;
    setDraft(pending);
    return (outcomeKnown: boolean) => setDraft(draft => draft.voiceWrite?.claim === claim
      ? { ...draft, voiceWrite: outcomeKnown ? undefined : { claim, status: "unknown" } }
      : draft);
  }, []);

  // A successful tour dispatch consumes only the temporary slot. The operator's draft and
  // guided-pass progress underneath it are deliberately left byte-for-byte as they were.
  const onTourSubmitted = useCallback(
    (submitted: DispatchDraft) => {
      if (!tourDraftRef.current || !draftsEqual(tourDraftRef.current, submitted)) return;
      revokeAttachments(tourDraftRef.current.attachments);
      setTourSlot(null);
      onClose();
    },
    [onClose],
  );

  // The same reconciliation for a saved edit, against the edit slot. Dropping the slot
  // is what makes the next open re-read the row we just wrote, rather than re-showing
  // a working copy that is now merely a duplicate of it.
  const onEditSubmitted = useCallback(
    (submitted: DispatchDraft, savedPinTask?: Task) => {
      const cur = editRef.current;
      if (!cur) return;
      if (!draftsEqual(cur.draft, submitted)) {
        // Reconcile first: rebasing before this comparison would keep an otherwise
        // consumed draft open. Newer typing keeps the dependencies just saved with the pin.
        if (savedPinTask?.id === cur.id) setEdit({ ...cur, draft: {
          ...cur.draft, dependencies: savedPinTask.dependencies.map(dependencyInputOf),
        } });
        return;
      }
      revokeAttachments(cur.draft.attachments);
      setEdit(null);
      onClose();
    },
    [onClose],
  );

  /**
   * The edited task was deleted. The same teardown a saved edit gets, minus the staleness
   * test: that test exists to avoid discarding newer typing, and there is no row left for
   * newer typing to be saved to. Dropping the slot is what keeps a deleted task's working
   * copy from sitting in memory holding blob URLs open for the life of the page.
   */
  const onEditDeleted = useCallback(() => {
    const cur = editRef.current;
    if (cur) revokeAttachments(cur.draft.attachments);
    setEdit(null);
    onClose();
  }, [onClose]);

  /**
   * Attachment writes go through a functional update with a STABLE identity, which
   * the other fields don't need and this one can't do without: an upload resolves
   * a network round-trip after the drop that started it, and patches its row from
   * a callback captured back then. Handed a plain `{...draft, attachments}` from
   * that render, a late upload would restore the intent as it read at drop time,
   * silently eating everything typed since.
   */
  const onAttachmentsChange = useCallback((attachments: PendingAttachment[]) => {
    setDraft((d) => ({ ...d, attachments }));
  }, []);

  /** The same, for the edit slot - where the ref, not a functional update, is what
   *  keeps a late upload from resurrecting the text as it read at drop time. */
  const onEditAttachmentsChange = useCallback((attachments: PendingAttachment[]) => {
    const cur = editRef.current;
    if (cur) setEdit({ ...cur, draft: { ...cur.draft, attachments } });
  }, []);

  /**
   * Revert: throw the working copy away, rather than replace it with a copy of the row.
   *
   * Those are not the same thing even though they look identical on screen. Writing a
   * snapshot back into the slot leaves the form pinned to the row as it read at THAT
   * moment - which is the state this whole slot has to be able to leave. Dropping it
   * puts the form back on the live derivation, which is what "put it back how it was"
   * means when the thing it was is still moving.
   */
  const onEditRevert = useCallback(() => {
    // The form stays open, so the reset on opening never runs: a guess that matches the
    // restored Workflow would otherwise retarget it when the rows land.
    editProvisionalWorkflow.current = null;
    setEdit(null);
  }, []);

  /**
   * The last refusal printed, so a form re-rendering on every keystroke cannot print the same
   * programming error a hundred times - and a later, different contradiction still gets said.
   */
  const refused = useRef<string | null>(null);
  const refuse = useCallback((problem: string): null => {
    if (refused.current !== problem) {
      refused.current = problem;
      console.error(`Dispatch did not open: it was given ${problem}.`);
    }
    return null;
  }, []);

  /** Clear, for a fresh dispatch: blank but for the seeded repo, as it opened. */
  const onNewRevert = useCallback(() => {
    setDraft(freshDispatchDraft(seedRepo));
    setGuidedPass(null);
  }, [seedRepo]);

  /**
   * Clear the Ensemble draft: reset the compose fields AND rotate the request id, so the next
   * launch is a genuinely new request rather than an idempotent replay of a half-abandoned one.
   */
  const onEnsembleClear = useCallback(() => {
    revokeAttachments(draftRef.current.attachments);
    setDraft(freshDispatchDraft(seedRepo));
    setGuidedPass(null);
    setEnsembleDraft(freshEnsembleDraft());
  }, [seedRepo]);

  /**
   * An Ensemble was accepted. Like a Single dispatch it clears the compose draft and revokes
   * its attachments, and it mints a fresh request id so the same key never launches a second
   * fleet; then it hands the run id up to navigate to its detail.
   */
  const onEnsembleLaunchedInternal = useCallback(
    (runId: string, submitted: DispatchDraft, submittedEnsemble: EnsembleDispatchDraft) => {
      const draftChanged =
        !draftsEqual(draftRef.current, submitted) ||
        !ensembleDraftsEqual(ensembleDraftRef.current, submittedEnsemble);
      if (draftChanged) {
        setEnsembleDraft({
          ...ensembleDraftRef.current,
          requestId: crypto.randomUUID(),
          previewFingerprint: null,
        });
      } else {
        revokeAttachments(draftRef.current.attachments);
        setDraft(freshDispatchDraft());
        setGuidedPass(null);
        setEnsembleDraft(freshEnsembleDraft());
      }
      onEnsembleLaunched?.(runId);
      onClose();
    },
    [onClose, onEnsembleLaunched],
  );

  const eligible = !suspended && !openingProblem && launchMode === "single" &&
    (!requested || (requested.kind === "new" && !requested.followUp));
  useLayoutEffect(() => {
    if (eligible && onVoiceOpen) return formClient?.offer(dispatchForm.id, () => {
      setGuidedPass(current => endGuidedPass(current ?? NO_GUIDED_PASS));
      onVoiceOpen();
    });
  }, [eligible, formClient, onVoiceOpen]);

  if (openingProblem) return refuse(openingProblem);
  if (requested === null || suspended) return null;
  refused.current = null;

  /**
   * The one mode this opening is, built before anything is rendered.
   *
   * Three of the four come straight off the opening. The fourth is the Single/Ensemble split,
   * which is not an opening at all but a toggle the operator works from inside the form - so
   * it is read here, once, instead of being handed to the modal beside an Ensemble draft it
   * may not be allowed to use.
   *
   * One value rather than a mode built inline per branch below, so the contradiction test runs
   * over the object the form is actually given. The union already refuses these at compile
   * time; this catches a derivation that drifts after a shape changes, which is the failure
   * the type cannot see because both halves of it would be edited together.
   */
  const mode: DispatchMode =
    requested.kind === "edit"
      ? { kind: "edit", task: requested.task, onDeleted: onEditDeleted, onOpenSchedule }
      : requested.kind === "tour"
        ? { kind: "tour", demo: requested.demo }
        : launchMode === "resident"
          ? {
              kind: "resident",
              onLaunchModeChange: chooseLaunchMode,
              resident: residentDraft,
              onResidentChange: setResidentDraft,
              onResidentLaunched: (submitted) => {
                // The same reconciliation a Single dispatch gets: a draft edited while the
                // launch was in flight is newer input, and is kept with a fresh request id.
                setResidentDraft((current) =>
                  current.requestId === submitted.requestId && current.profileId === submitted.profileId
                    && current.repoRoot === submitted.repoRoot && current.repoFromProfile === submitted.repoFromProfile
                    && current.instructions === submitted.instructions
                    && current.uncertain === submitted.uncertain
                    ? {
                        ...freshResidentDispatchDraft(),
                        profileId: submitted.profileId,
                        repoRoot: submitted.repoRoot,
                        repoFromProfile: submitted.repoFromProfile,
                      }
                    : { ...current, requestId: crypto.randomUUID() });
                onClose();
              },
              // Copilot is started by Mission Control, never dispatched.
              profiles: withoutSystemResidents(residentProfiles),
              personas,
              onEditProfile: (profileId) => {
                onClose();
                onEditResidentProfile?.(profileId);
              },
            }
        : launchMode === "ensemble"
          ? {
              kind: "ensemble",
              onLaunchModeChange: chooseLaunchMode,
              ensemble: ensembleDraft,
              onEnsembleChange: setEnsembleDraft,
              onEnsembleClear,
              onEnsembleLaunched: onEnsembleLaunchedInternal,
              personas,
            }
          : {
              kind: "single",
              guidedPass,
              onGuidedPassChange: setGuidedPass,
              onLaunchModeChange: chooseLaunchMode,
            };
  const modeProblem = dispatchModeProblem(mode);
  if (modeProblem) return refuse(modeProblem);

  if (mode.kind === "edit") {
    if (!editDraft) return null;
    return (
      <DispatchModal
        // Remounted per task, so the autofocus and repo-index effects run for each one
        // and the box you land in is that task's, not the previous card's.
        key={mode.task.id}
        mode={mode}
        tasks={tasks}
        sessions={sessions}
        draft={editDraft}
        onDraftChange={onEditDraftChange}
        provisionalWorkflowRef={editProvisionalWorkflow}
        onAttachmentsChange={onEditAttachmentsChange}
        onRevert={onEditRevert}
        onClose={onClose}
        onSubmitted={onEditSubmitted}
        onOpenLaunchFix={onOpenLaunchFix}
        onOpenEnvironmentFix={onOpenEnvironmentFix}
        onOpenRepositorySetup={onOpenRepositorySetup}
        workflowSummaries={workflowSummaries}
        foremanEnabled={foremanEnabled}
        backlogTrust={backlogTrust}
        harnessesRevision={harnessesRevision}
        pipelinesRevision={pipelinesRevision}
        stackingDefault={stackingDefault}
        personas={personas}
        workStreams={workStreams}
      />
    );
  }
  if (mode.kind === "resident") {
    return <ResidentDispatch mode={mode} onClose={onClose} />;
  }
  if (mode.kind === "tour") {
    // The slot is seeded during render above, so this is unreachable in practice; refusing to
    // render rather than falling through is what keeps a tour opening from quietly becoming an
    // ordinary dispatch over the operator's own draft.
    if (!tourSlot) return null;
    const demoId = mode.demo.id;
    return (
      <DispatchModal
        mode={mode}
        tasks={tasks}
        sessions={sessions}
        draft={tourSlot.draft}
        onDraftChange={(next) => setTourSlot({ id: demoId, draft: next })}
        onAttachmentsChange={(attachments) => setTourSlot({
          id: demoId,
          draft: { ...tourDraftRef.current!, attachments },
        })}
        onRevert={() => setTourSlot({ id: demoId, draft: freshTourDispatchDraft(mode.demo) })}
        onClose={onClose}
        onSubmitted={onTourSubmitted}
        onOpenLaunchFix={onOpenLaunchFix}
        onOpenEnvironmentFix={onOpenEnvironmentFix}
        onOpenRepositorySetup={onOpenRepositorySetup}
        workflowSummaries={workflowSummaries}
        foremanEnabled={foremanEnabled}
        backlogTrust={backlogTrust}
        harnessesRevision={harnessesRevision}
        pipelinesRevision={pipelinesRevision}
        stackingDefault={stackingDefault}
        personas={personas}
      />
    );
  }
  return (
    <DispatchModal
      mode={mode}
      tasks={tasks}
      sessions={sessions}
      draft={draft}
      formClient={eligible ? formClient : undefined}
      beginVoiceWrite={beginVoiceWrite}
      onDraftChange={setDraft}
      provisionalWorkflowRef={draftProvisionalWorkflow}
      onAttachmentsChange={onAttachmentsChange}
      seedRepo={seedRepo}
      onRevert={onNewRevert}
      onClose={onClose}
      onSubmitted={onSubmitted}
      onOpenLaunchFix={onOpenLaunchFix}
      onOpenEnvironmentFix={onOpenEnvironmentFix}
      onOpenRepositorySetup={onOpenRepositorySetup}
      workflowSummaries={workflowSummaries}
      foremanEnabled={foremanEnabled}
      backlogTrust={backlogTrust}
      harnessesRevision={harnessesRevision}
      pipelinesRevision={pipelinesRevision}
      stackingDefault={stackingDefault}
      personas={personas}
      workStreams={workStreams}
    />
  );
}

export function DispatchLayer({ repairFollowUpId, ...props }: React.ComponentProps<typeof DispatchDraftOwner> & { repairFollowUpId?: string }) {
  const followUp = props.opening?.kind === "new" ? props.opening.followUp : undefined;
  const retainedId = followUp?.id ?? repairFollowUpId;
  // Keep the regular owner's drafts and guided progress mounted underneath the temporary form.
  return <>
    <DispatchDraftOwner {...props} opening={followUp ? null : props.opening} />
    {retainedId && <DispatchDraftOwner key={retainedId} {...props} formClient={undefined} opening={followUp ? props.opening : null} />}
  </>;
}

/**
 * Launch (or shelve) a new agent: pick a repo, describe the task, and dispatch.
 * The daemon provisions an isolated worktree, opens a terminal home, and
 * injects the intent - the new session then appears on the grid on the next poll.
 *
 * Also the EDITOR for a task already in the backlog (`mode.kind === "edit"`), which
 * is the same form over a row that exists: shelved work is written here, so it is
 * read and corrected here too rather than through a second, thinner dialog that would
 * inevitably offer fewer fields than the one that created it. The verbs shift with the
 * mode - "Add to backlog" becomes "Save", "Clear" becomes "Revert" - and "Dispatch
 * now" means the same thing in both: this is ready, start it.
 *
 * The form values live in a draft on `DispatchLayer` so they survive close/reopen;
 * only the transient UI state (repo index, in-flight action, error) is local here.
 */
function DispatchModal({
  formClient,
  beginVoiceWrite,
  mode,
  tasks,
  sessions,
  draft,
  onDraftChange,
  provisionalWorkflowRef,
  onAttachmentsChange,
  seedRepo,
  onRevert,
  onClose,
  onSubmitted,
  onOpenLaunchFix,
  onOpenEnvironmentFix,
  onOpenRepositorySetup,
  workflowSummaries = [],
  foremanEnabled = false,
  backlogTrust = null,
  harnessesRevision = 0,
  pipelinesRevision = "count:0",
  stackingDefault = STACKING_SHIPPED_DEFAULT,
  personas = [],
  workStreams,
}: {
  /**
   * Which of the form's four jobs this is, carrying that job's inputs and no others.
   *
   * Everything else below is shared by all four. What used to sit beside them - an edit
   * target, a guided pass, a launch mode, an Ensemble draft and its four callbacks, a tour
   * preview, all optional and all independent - could be combined into openings that mean
   * nothing, and the form had to pick a winner to render at all. `lib/dispatch-mode.ts` holds
   * the union and the reason; the only thing this component derives is which fields it may
   * read, and it derives that from `mode.kind` alone.
   */
  formClient?: VoiceFormClient;
  beginVoiceWrite?: (draft: DispatchDraft, claim: string) => ((outcomeKnown: boolean) => void) | undefined;
  mode: DispatchMode;
  tasks: Task[];
  sessions: Session[];
  draft: DispatchDraft;
  onDraftChange: (draft: DispatchDraft) => void;
  provisionalWorkflowRef?: MutableRefObject<ProvisionalWorkflow | null>;
  onAttachmentsChange: (attachments: PendingAttachment[]) => void;
  /** Discard the working copy - an empty form for a create, the live row for an edit. */
  seedRepo?: string;
  onRevert: () => void;
  onClose: () => void;
  onSubmitted: (submitted: DispatchDraft, savedPinTask?: Task) => void;
  /** Open the settings screen that grants what a refused launch named as missing. */
  onOpenLaunchFix?: (fix: WorkflowLaunchFix) => void;
  /** Open the Setup row that repairs what an environment warning reports. */
  onOpenEnvironmentFix?: (check: EnvironmentCheckId) => void;
  /** Open Setup's repository directories, from the Repo field's notes. */
  onOpenRepositorySetup?: () => void;
  workflowSummaries?: WorkflowSummary[];
  foremanEnabled?: boolean;
  /** Foreman's loaded posture, for the Dispatch trust card's autopilot hold. */
  backlogTrust?: BacklogTrustView | null;
  /**
   * `MissionState.harnessesRevision`. Watched so the "Default - …" labels re-read when the
   * defaults change under an open modal, rather than only when the modal is reopened.
   */
  harnessesRevision?: number;
  pipelinesRevision?: string;
  stackingDefault?: StackingMode;
  /** Live Personas, for the Advanced fold's Persona choice. */
  personas?: PersonaView[];
  /** Work streams context when the `work-streams` preview flag is enabled. */
  workStreams?: DispatchWorkStreamsProps;
}): React.JSX.Element {
  const { resolve: resolveModels, snapshot: modelCatalog } = useHarnessModelCatalogs();
  /**
   * The mode's own inputs, unpacked once.
   *
   * Every one of these is `null`, `undefined` or a fixed default outside the mode that owns
   * it, and the whole form below reads them rather than `mode` - so a field belonging to
   * another job is not merely unused here, it is not reachable. The names are the ones the
   * form has always used, which is why the body of this component did not have to change
   * along with the props.
   */
  const editing = mode.kind === "edit" ? mode.task : null;
  const onDeleted = mode.kind === "edit" ? mode.onDeleted : undefined;
  const onOpenSchedule = mode.kind === "edit" ? mode.onOpenSchedule : undefined;
  const tourDemo = mode.kind === "tour" ? mode.demo : null;
  const guidedPass = mode.kind === "single" ? mode.guidedPass : null;
  const onGuidedPassChange = mode.kind === "single" ? mode.onGuidedPassChange : undefined;
  // Single and Ensemble are the two halves of a fresh dispatch and the toggle moves between
  // them; Edit and Tour offer no toggle at all, so they read as Single with no way to leave it.
  const launchMode: DispatchLaunchMode = mode.kind === "ensemble" ? "ensemble" : "single";
  const onLaunchModeChange =
    mode.kind === "single" || mode.kind === "ensemble" ? mode.onLaunchModeChange : undefined;
  const ensembleDraft = mode.kind === "ensemble" ? mode.ensemble : undefined;
  const onEnsembleDraftChange = mode.kind === "ensemble" ? mode.onEnsembleChange : undefined;
  const onEnsembleLaunched = mode.kind === "ensemble" ? mode.onEnsembleLaunched : undefined;
  const tourModalRef = useTourTargetRef<HTMLElement>("see-work:dispatch-modal");
  const tourKindRef = useTourTargetRef<HTMLDivElement>("see-work:dispatch-kind");
  const tourInputRef = useTourTargetRef<HTMLLabelElement>("see-work:dispatch-input");
  const tourWorkflowRef = useTourTargetRef<HTMLDivElement>("see-work:dispatch-workflow");
  const tourSubmitRef = useTourTargetRef<HTMLButtonElement>("see-work:dispatch-submit");
  // Where focus goes once a Dispatch trust card leaves with the button that was pressed: the
  // control that takes the step the card cleared. The primary after a Live-delivery refusal,
  // since the next press dispatches; Add to backlog after an autopilot hold, never the primary,
  // so a key press after trusting cannot launch an agent the operator meant to shelve.
  const primaryButtonRef = useRef<HTMLButtonElement | null>(null);
  const shelveButtonRef = useRef<HTMLButtonElement | null>(null);
  const setPrimaryButton = useCallback((element: HTMLButtonElement | null) => {
    primaryButtonRef.current = element;
    tourSubmitRef(element);
  }, [tourSubmitRef]);
  // The workflows tour reads the same two surfaces under its own namespace, so each element
  // carries one merged callback rather than choosing which tour may spotlight it.
  const workflowsTourModalRef = useTourTargetRef<HTMLElement>("workflows:dispatch-modal");
  const workflowsTourAfterWorkRef = useTourTargetRef<HTMLDivElement>("workflows:dispatch-after-work");
  const tourSurfaceRef = useCallback((element: HTMLElement | null) => {
    tourModalRef(element);
    workflowsTourModalRef(element);
  }, [tourModalRef, workflowsTourModalRef]);
  const tourAfterWorkRef = useCallback((element: HTMLDivElement | null) => {
    tourWorkflowRef(element);
    workflowsTourAfterWorkRef(element);
  }, [tourWorkflowRef, workflowsTourAfterWorkRef]);
  // Ensemble mode IS a mode now, rather than three conditions that had to agree: an Ensemble
  // draft without the launch mode, or either without a fresh dispatch, cannot be spelled.
  const ensembleMode = mode.kind === "ensemble";
  // Every kind Dispatch launches, for the two modes that launch something new - `resident` is
  // launched from a profile in Resident mode, never picked as a kind. An edit is confined to
  // the kinds a backlog row can hold, and Ensemble to the kinds its members can be.
  //
  // A backlog row a Recurring Mission filed may also hold a chat, so its edit offers the
  // mission's kinds - see `taskAllowsBacklog`.
  const editedScheduleId = mode.kind === "edit" ? mode.task.scheduleId : null;
  const availableTaskKinds: readonly TaskKind[] =
    mode.kind === "single" || mode.kind === "tour"
      ? DISPATCH_TASK_KINDS
      : editedScheduleId !== null
        ? SCHEDULE_TASK_KINDS
        : BACKLOG_TASK_KINDS;
  const scoped = capabilitiesFor(draft.agent).interactiveDispatchOnly === true;
  const allowsBacklog = (kind: TaskKind): boolean =>
    taskAllowsBacklog({ kind, scheduleId: editedScheduleId });
  const backlogCompatible = allowsBacklog(draft.kind) && !scoped;
  // A separate question from the one above, and asked of the KIND: a chat a mission filed may
  // sit in the backlog, but a conversation never waits on other work. See
  // `CHAT_DEPENDENCY_REFUSAL`.
  const dependenciesAllowed = taskKindAllowsBacklog(draft.kind);
  // An edit can only reach a chat on a row a mission filed, and that chat runs no after-work:
  // the daemon refuses a Workflow on it (`CHAT_WORKFLOW_REFUSAL`), so the control stands down.
  const afterWorkLocked = editing !== null && !dependenciesAllowed;
  // Opens on the last list this window received, so a rescan behind the daemon never leaves
  // the picker empty. "Loading" means there is no list at all yet, never "a newer one is due".
  const [repos, setRepos] = useState<string[]>(() => cachedRepos() ?? []);
  const [reposLoading, setReposLoading] = useState(() => cachedRepos() === null);
  // Every read of this load failed and the window holds no list: no answer, which is not the
  // same as an index with no repositories in it.
  const [reposUnavailable, setReposUnavailable] = useState(false);
  const [pipelineRepos, setPipelineRepos] = useState<Set<string>>(new Set());
  const [pipelineLaunchRuntime, setPipelineLaunchRuntime] =
    useState<PipelineLaunchRuntime | null>(null);
  // The attach-a-repo control is a two-step (open, then pick) rather than a combobox that
  // is always mounted: an empty repo picker sitting under the primary on every dispatch
  // would read as a second required field. Local rather than drafted - a half-typed path
  // in a picker that has not been confirmed is not part of the task.
  // The configured per-harness defaults, so both pickers can name what "Default"
  // means. Null until the fetch lands (and if it fails).
  const [defaults, setDefaults] = useState<HarnessesConfig | null>(null);
  const [planStorage, setPlanStorage] = useState<"repository" | "local" | null>(null);
  /**
   * The kinds Settings -> Tasks starts with Grill me first on, which a task the form leaves
   * alone gets: undefined while it loads, null when it could not be read.
   */
  const [grillFirstKinds, setGrillFirstKinds] = useState<readonly GrillFirstTaskKind[] | null | undefined>(undefined);
  const [workflowConfig, setWorkflowConfig] = useState<WorkflowConfig | null>(null);
  /**
   * What this MACHINE has to say about tooling a launched session will inherit - already
   * filtered to the checks that actually found something, so rendering is a fold over it.
   *
   * Empty on a machine none of the checks recognise, which is most of them, and empty when
   * the fetch does not land. Both must look identical here: this is context, not a gate, and
   * nothing below reaches `submit` or the primary button's `disabled`. An operator who knows
   * their agent will hit a setup gate is still allowed to dispatch - that is the difference
   * between this and `selectedWorkflowBlocked`, which genuinely blocks.
   */
  const [envWarnings, setEnvWarnings] = useState<EnvironmentCheckView[]>([]);
  /**
   * The configured sources, or null while the read is out - and if it never landed.
   *
   * Not tagged with a task the way `pushState` below is, because it is not about one: the
   * source list is global, and the eligibility filter is applied against whichever task the
   * form is over at render time. A list fetched for one task is therefore correct for the
   * next; it is re-read per opening only so a source added in Settings a moment ago is usable
   * without a reload.
   */
  const [taskSources, setTaskSources] = useState<TaskSourceInstance[] | null>(null);
  /**
   * What has been asked of the push surface, and what came back - CARRYING THE TASK IT IS
   * ABOUT.
   *
   * One tagged object rather than four loose pieces of state, because every one of them is
   * meaningful only about the task that produced it, and the cost of that going wrong is the
   * worst kind: a `ref` left over from task A renders as task B's link, telling an operator
   * that a task they have not filed anywhere is already upstream. An `outcomeUnknown` left
   * over withdraws B's button for a failure that was not B's.
   *
   * `DispatchLayer` keys this component on the task id, so today a different task remounts it
   * and the whole question is moot. That is exactly why the tag is here: the invariant this
   * state depends on lives in another component, three hundred lines away, in a prop that is
   * easy to drop in a refactor and whose loss would show up as a wrong ISSUE LINK rather than
   * as anything that looks like a missing key. Reading it through `editing.id` makes the
   * staleness unrepresentable instead of merely unlikely.
   *
   * `ref` is held even though the daemon emits `task_upsert` for the same fact, because the
   * two arrive on different clocks: the route's own reply carries the updated `Task`, so
   * reading the ref off it draws the link in the tick the button was pressed rather than
   * whenever the event loop delivers the frame. The event still lands and still updates
   * `editing`; this just refuses to race it.
   *
   * `outcomeUnknown` is scoped to the opening for the reason the 504 exists: the item may be
   * upstream already, and the operator's next move is to go and look, not to press again.
   * Reopening the form is a deliberate second act, and by then the row itself will say whether
   * the sweep found it.
   */
  const [pushState, setPushState] = useState<PushState | null>(null);
  // Which action is in flight, not merely whether one is: every footer button reaches the
  // daemon, and only the one that was pressed should say so.
  const [pending, setPending] = useState<null | "shelve" | "dispatch" | "delete" | "push">(null);
  const submitting = useRef(false);
  const voiceStop = useRef<HTMLButtonElement>(null);
  const [pinPreviewPending, setPinPreviewPending] = useState(false);
  const [voiceStreamResolving, setVoiceStreamResolving] = useState(false);
  const [workStreamCreating, setWorkStreamCreating] = useState(false);
  const unresolvedFilterBlocked =
    !editing &&
    Boolean(workStreams?.unresolvedFilter) &&
    draft.workStreamId === null &&
    !draft.workStreamExplicitDefault;
  const busy = pending !== null || pinPreviewPending;
  /**
   * The refusal printed under the form, and the settings screen that would clear it.
   *
   * One state and not two, so a refusal can never be shown beside the previous one's door:
   * the daemon answers a Workflow block with a `fix` destination, and every other failure
   * here answers with a sentence alone.
   */
  const [error, setError] = useState<DispatchRefusal | null>(null);
  const fail = (message: string, fix?: WorkflowLaunchFix, saved = false, repoRoot: string | null = null): void =>
    setError({ message, fix: fix ?? null, saved, tone: "refusal", repoRoot });
  // Read out of state once, so the door's label, its tooltip and what it opens are the same
  // answer rather than three reads a later refusal could land between.
  const errorFix = error?.fix ?? null;
  const intentRef = useRef<HTMLTextAreaElement>(null);
  // The primary repo field's input. Held because the Repo question is the one whose control is
  // a text field: the pass has to put the caret in it when the question opens, and has to be
  // able to tell a key pressed IN it from one pressed anywhere else in the dialog.
  const repoInputRef = useRef<HTMLInputElement>(null);
  // The guided pass's keys use a stable listener, so pointing it at a ref is what
  // keeps typing in the task box from re-subscribing a window listener on every keystroke.
  const guidedKeyRef = useRef<(event: KeyboardEvent) => boolean>(() => false);
  // Parsed once per render: the preview below and the submit body must never disagree
  // about what the typed text means.
  const labels = parseLabelInput(draft.labels);
  const draftHasBacklogDetails = Boolean(
    draft.priority ||
      draft.labels.trim() ||
      draft.title.trim() ||
      draft.dependencies.length > 0,
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // The backlog details fold (priority, labels, title, dependencies). Open from the start
  // when there is something inside to see - an edit, or a draft that already carries one of
  // them - and closed on a fresh dispatch, where the summary line names what is unset.
  const [detailsOpen, setDetailsOpen] = useState<boolean>(
    () => editing !== null || draftHasBacklogDetails,
  );
  const [guided, setGuided] = useGuidedDispatch();
  /**
   * Whether a guided pass belongs to this form AT ALL - for a given value of the preference,
   * so the toggle can ask it about the value it is about to write.
   *
   * ONE predicate with three readers (the mount rule, the header toggle, and Clear), because
   * they ask the same question at three moments: *should this form be asking the questions?*
   * An edit never should - those answers exist already, and re-asking them would be a quiz -
   * Ensemble never should, because its body replaces Crew and After work outright, so there
   * would be nothing left to point at, and the tour never should, because its draft is
   * server-owned down to the harness and a pass has nothing left to ask. So this is exactly
   * "is this a Single dispatch", which is now one mode rather than three agreeing conditions.
   * The tour used to satisfy it and get the switch: live, persisting the preference, and
   * unable to start a pass, because the pass state it would have written was never wired.
   *
   * This is deliberately NOT `guidedRunning`, which answers something narrower: is a question
   * on screen *right now*. The two part company the moment a pass hands over, and a reader
   * that wants the first question but asks the second gets a plain form.
   */
  const guidedAppliesWith = (on: boolean): boolean => on && mode.kind === "single";
  const guidedApplies = guidedAppliesWith(guided);
  /**
   * Whether the switch is offered at all: "would a pass apply here if the preference were on".
   *
   * The same predicate, asked with the preference held true, so the switch appears exactly
   * where flipping it does something. Gating it on anything else is how it ends up live and
   * inert - which is the failure the comment beside it warns about, and Ensemble was the one
   * launch mode where it was true.
   */
  const guidedOfferable = guidedAppliesWith(true);
  /**
   * Where the guided pass stands. `null` is an untouched draft: Guided turns it into the
   * first question at render time, without mistaking a deliberately ended pass for a fresh
   * one. The owner lives above this per-opening modal, beside the draft, so dismiss/reopen
   * resumes the first unanswered question instead of asking completed questions again.
   * That persisted progress is read only where a pass applies. Edit and Ensemble forms must
   * hold the no-pass value even while the separate new-dispatch draft has saved progress.
   */
  // The first question of an untouched draft is built once per opening, not once per render. The repo-focus effect below
  // is keyed on the pass OBJECT, so a fresh object on every render would take the caret back to the repo field whenever
  // anything re-rendered the modal while the operator was on another field. Clear still restarts a pass: it stores a new
  // `startGuidedPass()` through `setPass`, which changes the object this reads.
  const untouchedPass = useMemo(() => startGuidedPass(), []);
  const pass = guidedApplies ? (guidedPass ?? untouchedPass) : NO_GUIDED_PASS;
  const setPass = useCallback(
    (next: GuidedPass | null): void => onGuidedPassChange?.(next),
    [onGuidedPassChange],
  );
  const guidedRunning = isGuidedPassRunning(pass);
  const drop = useImageDrop({
    attachments: draft.attachments,
    onChange: onAttachmentsChange,
    // The pass makes the Task field inert, but a file dropped on the window still means
    // exactly what it means over that field. Handoff removes this wider target again.
    windowTarget: guidedRunning,
  });
  /**
   * `null` means "wherever the draft already points", resolved at render.
   *
   * Deliberately not resolved when a step is entered: answering writes the draft through
   * React state, so a seed computed inside the same handler would read the value the answer
   * just replaced - and the After work step, which the Kind answer moves, would open on the
   * wrong row every single time.
   */
  const [highlight, setHighlight] = useState<number | null>(null);
  const previousEnsembleMode = useRef(ensembleMode);
  useEffect(() => {
    const returnedToSingle = previousEnsembleMode.current && !ensembleMode;
    previousEnsembleMode.current = ensembleMode;
    if (returnedToSingle && draftHasBacklogDetails) setDetailsOpen(true);
  }, [draftHasBacklogDetails, ensembleMode]);
  // The Ensemble preview/launch state machine, called unconditionally (it is a hook) and
  // inert outside Ensemble mode. The form body and the footer both read this one object,
  // so the plan strip and the Launch button cannot disagree about what is reviewed.
  const ensembleLaunch = useEnsembleLaunch({
    compose: {
      repoRoot: draft.repoRoot,
      title: draft.title,
      intent: draft.intent,
      attachments: draft.attachments,
      ...(workStreams ? { workStreamId: draft.workStreamId } : {}),
    },
    ensemble: ensembleMode ? ensembleDraft : undefined,
    onEnsembleChange: onEnsembleDraftChange,
    uploading:
      drop.uploading ||
      workStreamCreating ||
      voiceStreamResolving ||
      unresolvedFilterBlocked,
    onLaunched:
      onEnsembleLaunched === undefined
        ? undefined
        : (runId, submittedEnsemble) => onEnsembleLaunched(runId, draft, submittedEnsemble),
  });
  // Voice addressing: the Advanced fold's call sign, checked against who else answers to a name.
  const voiceNames = useFeatureFlag(VOICE_FLAG);
  const geminiEnabled = useFeatureFlag(GEMINI_INTEGRATION_FLAG_ID);
  const factoryPreview = useFeatureFlag(FACTORY_DROID_PREVIEW_FLAG_ID);
  const factoryIntentTools = useFeatureFlag(EDITABLE_INTENT_FLAG_ID);
  // The Dispatch trust card (`DispatchTrustCard`): missing trust fixed in place rather than by a
  // trip to Settings. Off, the Live-delivery refusal keeps its Grant it in Trust door.
  const trustedFoldersOn = useFeatureFlag(TRUSTED_FOLDERS_FLAG_ID);
  const repositoryCloneOn = useFeatureFlag(REPOSITORY_CLONE_FLAG_ID);
  const closeSourceOnDelete = useFeatureFlag(BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  useEffect(() => {
    setDeleteConfirmOpen(false);
  }, [editing?.id]);
  // The repositories that would keep this draft from being taken by backlog autopilot, asked
  // before submit so the card can offer the grant while the operator is still here. Never a
  // reason to disable a control: "Add to backlog" still files the task, held, as it always did.
  //
  // A repository the picker lists is read at once. Any other path is read only after the
  // repository fields have stopped changing for `TRUST_HOLD_SETTLE_MS`: the field commits on
  // every keystroke, and reading each partial path would start a git-backed daemon read per key.
  //
  // The hold is then judged on the main checkouts the daemon resolved the paths to, the roots a
  // trust grant names and a filed task carries, so the grant the card writes always clears it:
  // a linked worktree outside its main checkout is never covered by the grant on that checkout.
  // A path the daemon refuses is not a repository and raises no card.
  const draftReposKnown = draftReposListed(draft, repos);
  const draftRepoKey = [draft.repoRoot.trim(), ...attachedRepoRoots(draft)].join("\n");
  const [settledRepoKey, setSettledRepoKey] = useState(draftRepoKey);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettledRepoKey(draftRepoKey), TRUST_HOLD_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [draftRepoKey]);
  const draftReposJudged = draftReposKnown || settledRepoKey === draftRepoKey;
  const autopilotJudges = trustedFoldersOn && backlogCompatible && !tourDemo && !ensembleMode
    && autopilotWouldJudge(draft, backlogTrust, editing?.scheduleId ?? null);
  const trustOffers = useRepositoryTrustOffers(
    autopilotJudges && draftReposJudged ? draftRepoKey.split("\n") : [],
    // The folder offer's count and validity depend on the indexed repositories as well as the
    // allowlist, so a rescan that changes the list reads the offers again too.
    [backlogTrust?.repoAllowlist.join("\n") ?? "", repos.join("\n")].join("\u0000"),
  );
  const resolvedTrustDraft = autopilotJudges && draftReposJudged ? resolveTrustDraft(draft, trustOffers) : null;
  const autopilotTrustMissing = resolvedTrustDraft
    ? dispatchAutopilotTrustHold(resolvedTrustDraft.draft, backlogTrust, editing?.scheduleId ?? null)
    : null;
  // A Live-delivery refusal for this repository is answered by the trust card, not the door.
  // A refusal that names no submitted repository keeps the door, so it is never left unanswered.
  const repoTrustCardShown = trustedFoldersOn && errorFix === "workflow-repo-trust" && Boolean(error?.repoRoot);
  const voiceRoster = useContext(VoiceRosterContext);
  const callSignRoster = useMemo(
    () => rosterWithout(voiceRoster, editing ? taskSpokenNameKey(editing.id) : null),
    [voiceRoster, editing],
  );
  const [editingPin, setEditingPin] = useState<number | null>(null);
  const [pinSelection, setPinSelection] = useState<PinnedPlanSelection | null>(null);
  const pinChange = pinSelection?.change ?? null;
  const pinPreviewRequired = editingPin !== null && pinChange === null;
  const pinPreviewHint = "Preview or cancel the revision change before saving or dispatching";
  const dependencyEditsBlocked = busy || editingPin !== null || pinChange !== null;
  const [pinReset, setPinReset] = useState(0);
  const [planRequirements, setPlanRequirements] = useState<{ task: Task; result: TaskPlanDependencyRequirements } | null>(null);
  const hasPlanPins = Boolean(editing?.planInputs?.length || editing?.planInputError);
  useEffect(() => {
    if (!editing || !hasPlanPins) return;
    let cancelled = false;
    void api.taskPlanDependencies(editing.id).then((result) => {
      if (!cancelled) setPlanRequirements({ task: editing, result: result ?? { requirements: [], error: "Could not verify pinned plan prerequisites. Reopen the editor to retry." } });
    });
    return () => { cancelled = true; };
  }, [editing, hasPlanPins]);
  const planRequirementsResult = planRequirements?.task === editing ? planRequirements.result : null;
  const planRequirementsProblem = hasPlanPins
    ? planRequirementsResult?.error ?? (planRequirementsResult ? null : "Checking pinned plan prerequisites…")
    : null;
  function removalReason(key: string): string | null {
    if (pinPreviewPending) return "Wait for the revision preview before editing dependencies.";
    if (busy) return "Wait for the current task action before editing dependencies.";
    if (editingPin !== null || pinChange) return "Cancel the revision change before editing dependencies.";
    if (planRequirementsProblem) return planRequirementsProblem;
    const required = planRequirementsResult?.requirements.filter(requirement =>
      requirement.dependencyKeys.includes(key) && !draft.dependencies.some(candidate =>
        dependencyKey(candidate) !== key && requirement.dependencyKeys.includes(dependencyKey(candidate))));
    if (!required?.length) return null;
    return required.map(requirement => `Required by pinned plan ${requirement.title} revision ${requirement.input.revision}.`).join(" ")
      + " Retain this prerequisite to preserve the exact originating work episode or local publication artifact. Changing it requires updating the plan input and dependency together.";
  }
  /**
   * Can this dependency start the task on its open pull request at all? Stacking covers a
   * same-repository TASK prerequisite that has not merged: a pull request has one base, and
   * only a task records what it was cut on. The chip's Stack / After merge control and the
   * wait note both ask this, so neither promises a stack the other would not offer.
   */
  function isStackable(dependency: TaskDependencyInput): dependency is Extract<TaskDependencyInput, { type: "task" }> {
    if (dependency.type !== "task") return false;
    const target = tasks.find((task) => task.id === dependency.taskId);
    if (target === undefined || target.repoRoot !== draft.repoRoot.trim()) return false;
    // Already merged, so the edge is satisfied the moment it is saved and there is no open
    // parent to start on: a stored edge says so itself, and a prerequisite added now is
    // judged the way the server will record it - a finished task, or a live session whose
    // pull request merged (see `TaskManager`'s dependency resolution).
    const stored = editing?.dependencies.find((edge) => dependencyKey(dependencyInputOf(edge)) === dependencyKey(dependency));
    if (stored?.satisfiedAt != null) return false;
    if (target.status === "done") return false;
    return !sessions.some((session) => session.state !== "exited" && session.task?.id === target.id && session.prState === "merged");
  }
  const dependencyByKey = useMemo(() => {
    const out = new Map<string, { input: TaskDependencyInput; label: string; group: "backlog" | "session" }>();
    for (const task of tasks) {
      if (task.status !== "backlog" || task.id === editing?.id) continue;
      out.set(`task:${task.id}`, {
        input: { type: "task", taskId: task.id },
        label: `${task.title} (${task.kind})`,
        group: "backlog",
      });
    }
    for (const session of sessions) {
      if (
        session.state === "exited" ||
        !session.hooksSeen ||
        (editing !== null && session.task?.id === editing.id)
      ) continue;
      const linkedTask = session.task
        ? tasks.find((task) => task.id === session.task?.id)
        : undefined;
      const input: TaskDependencyInput = linkedTask
        ? { type: "task", taskId: linkedTask.id }
        : { type: "session", sessionId: session.id };
      const key = dependencyKey(input);
      if (out.has(key)) continue;
      out.set(key, {
        input,
        label: `${session.task?.title ?? session.name}${session.prState === "merged" ? " (merged)" : session.prState === "open" ? " (PR open)" : ""}`,
        group: "session",
      });
    }
    // Durable completion takes precedence over current source availability or a newer episode.
    // Keep unresolved disappeared targets visible so they can still be removed. An external
    // item a task source linked is listed under its tracker id: it can be removed here, and
    // only the source's sweep adds one.
    for (const dependency of editing?.dependencies ?? []) {
      const input = dependencyInputOf(dependency);
      const key = dependencyKey(input);
      const label =
        dependency.type === "source"
          ? `${dependency.title} (${dependency.externalId})`
          : `${dependency.title} (${dependency.satisfiedAt !== null ? dependency.type === "plan" ? "published" : "merged" : dependency.type === "plan" ? "waiting for publication" : "unavailable"})`;
      if (dependency.satisfiedAt !== null || !out.has(key)) out.set(key, { input, label, group: "session" });
    }
    return out;
  }, [editing, sessions, tasks]);
  const byId = useMemo(() => new Map(tasks.map(task => [task.id, task])), [tasks]);
  const stackEdge = editing && !pinSelection ? draftStackStartEdge(editing, draft, byId) : null;
  const unmetDependencyCount = pinSelection
    ? pinSelection.dependencies.filter(dependency => dependency.satisfiedAt === null).length
    : draft.dependencies.filter((dependency) => {
    const stored = editing?.dependencies.find(
      (candidate) =>
        dependencyKey(
          dependencyInputOf(candidate),
        ) === dependencyKey(dependency),
    );
    if (stored === stackEdge || stored?.satisfiedAt != null) return false;
    // Only the source's sweep can satisfy an external item, only its publication a plan edge,
    // and nothing satisfies an edge this build does not know.
    if (dependency.type === "source" || dependency.type === "unknown" || dependency.type === "plan") return true;
    if (dependency.type === "session") {
      return sessions.find((session) => session.id === dependency.sessionId)?.prState !== "merged";
    }
    return sessions.find((session) => session.task?.id === dependency.taskId)?.prState !== "merged";
  }).length;
  const selectedDependenciesUnmet = unmetDependencyCount > 0;
  const primaryOperation = dispatchOperation(true, selectedDependenciesUnmet);
  const firstRunRepoCount = dispatchRepoCount({ repos, loading: reposLoading, unavailable: reposUnavailable });
  // With the clone preview on and nothing indexed, the first-run card stands in for phase 1's
  // "No repositories on this machine yet." note.
  const firstRunCard = firstRunCardVisible({ flagOn: repositoryCloneOn, repoCount: firstRunRepoCount, holdsClone: false });
  // Clone from the Repo field: a GitHub name typed or pasted there is cloned in front of the
  // footer's operation, so no task is ever filed against a repository that is not on disk.
  const repoFieldClone = useRepoFieldClone({
    enabled: repositoryCloneOn,
    reference: repoFieldCloneReference({
      flagOn: repositoryCloneOn,
      // The tour's demo form sends nothing; every other form sends what the field holds.
      sends: mode.kind !== "tour",
      value: draft.repoRoot,
      repos,
    }),
    value: draft.repoRoot,
    onLanded: (job) => update({ repoRoot: job.destination }),
  });
  const cloneReadiness = repoFieldClone.readiness;
  // The GitHub group in the Repo picker: the preview is on and this form sends what the field
  // holds (not the tour's demo form), the same condition the field's clone row has.
  const repoGitHubGroupOn = repositoryCloneOn && mode.kind !== "tour";
  const githubCloneFolder = useCloneConfig(repoGitHubGroupOn).config?.directory ?? null;
  // The clone a footer button started has landed with nothing for the operator to read first, and
  // the Repo value is now its checkout: send the operation that button named, from the draft that
  // holds the checkout. A clone that carries agent configuration stops at its done row instead (G6),
  // and the button, back to its own label, sends it on one more click.
  const { pendingSubmit, consumePendingSubmit } = repoFieldClone;
  useEffect(() => {
    if (!pendingSubmit || draft.repoRoot.trim() !== pendingSubmit.destination) return;
    consumePendingSubmit();
    // An Ensemble's follow-up is the plan review; its Launch stays a second press on that plan.
    if (pendingSubmit.operation === "review") void ensembleLaunch.review();
    else void submit(pendingSubmit.operation);
    // `submit` and the review read the render's draft, which is the one this effect saw holding
    // the checkout.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingSubmit, draft.repoRoot]);
  // A plan that follows a default keeps the engine it was filed under when its storage changes, as the
  // daemon does. So that engine's default is the one to name, also after Settings moved to the other one.
  const engineOf = (workflowId: string | null | undefined): WorkflowEngine | null => {
    const workflow = workflowSummaries.find(({ id }) => id === workflowId);
    return workflow ? workflowEngineOf(workflow) : null;
  };
  const savedPlanDefaults = editing?.kind === "plan"
    ? followedDefaults(
      editing.workflowId, engineOf(editing.workflowId), "plan", workflowConfig?.kindWorkflowDefaults ?? {},
      workflowConfig?.builtinDefaults ?? BUILTIN_WORKFLOW_DEFAULTS.v1, editing.planPolicy?.storage ?? "repository",
    )
    : undefined;
  // Null while the config is out, as it always was: the rows are not known yet, and arming a
  // built-in the operator may have replaced would gate the launch on Foreman for nothing.
  const defaultWorkflowId = workflowConfig
    ? kindAfterWork(
      draft.kind,
      workflowConfig.kindWorkflowDefaults,
      (draft.kind === "plan" ? savedPlanDefaults : undefined) ?? workflowConfig.builtinDefaults,
      draft.planStorage ?? planStorage ?? "repository",
    )
    : null;
  const selectedWorkflowId = draft.workflowId === undefined ? defaultWorkflowId : draft.workflowId;
  const workflowsV2On = useFeatureFlag(WORKFLOWS_V2_FLAG_ID);
  const publishedWorkflows = useMemo(
    () => pickableWorkflows(workflowSummaries, {
      pick: draft.kind === "plan" && (draft.planStorage ?? planStorage) === "local" ? "local_plan" : "task",
      v2On: workflowsV2On,
      chosenId: draft.workflowId,
    }),
    [draft.kind, draft.planStorage, draft.workflowId, planStorage, workflowSummaries, workflowsV2On],
  );
  const defaultWorkflow = workflowSummaries.find((workflow) => workflow.id === defaultWorkflowId) ?? null;
  const kindBehavior = TASK_KIND_BEHAVIOR[draft.kind];
  const usesHarness = kindBehavior.launch === "harness";
  const managedPipeline = draft.kind === "pipeline" && pipelineLaunchRuntime === "agent-sdk";
  const advisorSpec = capabilitiesFor(draft.agent).advisor;
  const launchModel = defaults
    ? launchModelFor(defaults, draft.agent, draft.kind, draft.model || null, null)
    : draft.model || null;
  const factoryAvailable = !editing && !ensembleMode && plainInteractiveDispatch({
    kind: draft.kind, repoRoot: draft.repoRoot, extraCount: draft.extraRepoRoots.length,
    requiresLaunchOptions: Boolean(selectedWorkflowId || draft.personaId || draft.dependencies.length || draft.advisorModel || factoryIntentTools),
  }) && harnessAvailable("factory", (flag) => flag === FACTORY_DROID_PREVIEW_FLAG_ID && factoryPreview,
    (modelCatalog.catalogs.factory?.choices.length ?? 0) > 0);
  const baseSelectableAgents = editing
    ? pickableAgentTypes(geminiEnabled, draft.agent)
    : [...visibleAgentTypes(geminiEnabled), ...(factoryAvailable ? ["factory" as const] : [])];
  const factoryBlocked = scoped && !factoryAvailable;
  const launchEfforts = scoped
    ? modelCatalog.catalogs[draft.agent]?.choices.find((choice) => choice.id === launchModel)?.launchEfforts ?? []
    : effortPickerLevels(draft.agent, launchModel);
  const selectableAgents = managedPipeline
    ? baseSelectableAgents.filter(supportsManagedPipelineHost)
    : baseSelectableAgents;
  const kindAvailable = (kind: TaskKind, root = draft.repoRoot): boolean => {
    const behavior = TASK_KIND_BEHAVIOR[kind];
    if (behavior.repoAvailability === "workspace") return true;
    // Pipeline is never offered while the ai-conductor integration is hidden, whatever
    // repository consent is still stored for it.
    return CONDUCTOR_INTEGRATION_ENABLED && pipelineRepos.has(root.trim());
  };
  const kindUnavailable =
    !availableTaskKinds.includes(draft.kind) || !kindAvailable(draft.kind);
  const offeredKinds = TASK_KINDS.filter(
    (kind) =>
      kind === draft.kind ||
      (availableTaskKinds.includes(kind) && kindAvailable(kind)),
  );
  const needsForeman = workflowNeedsForeman(workflowSummaries, selectedWorkflowId);
  const selectedWorkflowBlocked = usesHarness && Boolean(
    needsForeman
    && (!foremanEnabled || !capabilitiesFor(draft.agent).workQueue),
  );
  // Whether this harness can hold write access outside its cwd. Read through
  // `capabilitiesFor`, which is the browser-safe door to the same record the daemon reads,
  // so the control that is offered and the request that is accepted cannot disagree.
  const multiRepoSupported =
    usesHarness && capabilitiesFor(draft.agent).multiRepoDispatch !== null;
  // The control is absent in ENSEMBLE mode: an ensemble is N sessions over ONE repo, and
  // running one across several is deliberately out of scope for this release. The draft is
  // shared between the two modes, so the attachments are kept rather than cleared - flipping
  // back to a single dispatch brings the chips back exactly as they were - and the ensemble
  // launch, which composes its own request from the primary alone, simply does not use them.
  const multiRepoOffered = !ensembleMode && multiRepoSupported;
  // The chips outlive the ADDER. A harness that cannot hold write access outside its cwd
  // stops offering new attachments, but the ones already made stay on screen with their
  // Detach buttons - otherwise the refusal below tells the operator to detach repos that
  // are not drawn anywhere, and the only way out of a blocked form is to guess.
  const repoChipsShown = !ensembleMode && (multiRepoSupported || draft.extraRepoRoots.length > 0);
  // Blocks the SINGLE dispatch only, and only for the reason an operator can act on from
  // this form. Blocking in ensemble mode would put an unreachable instruction on screen:
  // its chips are not rendered, so there would be nothing to detach.
  const multiRepoBlocked = !ensembleMode && !multiRepoSupported && draft.extraRepoRoots.length > 0;
  // The same repo named twice - as the primary and a chip, or as two chips. Only meaningful
  // where the chips are part of the request at all, which is not ensemble mode.
  const collidingRepo = ensembleMode ? null : repoCollision(draft);
  // One gate for "this repo set cannot be sent as it stands", so the three submit paths and
  // the two sentences under the field cannot disagree about it.
  const repoSetBlocked = multiRepoBlocked || collidingRepo !== null;

  // Merge one field's change into the lifted draft.
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  function writeDraft(patch: Partial<DispatchDraft>): void {
    onDraftChange({ ...latestDraft.current, ...patch });
  }

  /**
   * What a switch away from Ship put aside, so switching back can hand it straight back.
   *
   * A ref rather than draft state: it is scratch belonging to one uninterrupted sequence
   * of clicks, not something a shelved task should carry. Losing it on close is correct -
   * a reopened form has no reversal in flight - and the no-stash path leaves the stored
   * selection alone rather than inventing one. Handing it back needs no config fetch, which
   * is what keeps an edit's stored Workflow safe while the config is still loading.
   */
  const stashedWorkflowId = useRef<StashedWorkflowId>(NO_STASH);
  const stashedDependencies = useRef<StashedDependencies>(NO_STASH);
  /**
   * A kind default written while the Settings rows were still unknown, resolved against the
   * built-ins. Held so the rows can correct it when they land: the value is otherwise
   * indistinguishable from an operator's pick and would override their configured row.
   */
  const ownProvisionalWorkflow = useRef<ProvisionalWorkflow | null>(null);
  const provisionalWorkflow = provisionalWorkflowRef ?? ownProvisionalWorkflow;

  // These Kind side effects are local to Dispatch and never enter provider snapshots.
  // Save them once per speculative capture. Manual choices supersede their own undo.
  const kindUndo = useRef<{
    preview: string;
    fields: Partial<DispatchDraft>;
    workflow: StashedWorkflowId;
    provisional: ProvisionalWorkflow | null;
    dependencies: StashedDependencies;
  } | null>(null);
  // Model and Effort versions live in the form adapter. Keep the native
  // harness overrides alongside them so retracting a preview can restore the crew.
  const voiceCrewUndo = useRef<{
    preview: string;
    fields: Pick<DispatchDraft, "agent" | "agentPinned" | "model" | "effort" | "advisorModel">;
  } | null>(null);

  function editVoiceCrew(field?: "model" | "effort") {
    // A manual choice can change the harness or the model an outstanding effort refers to.
    voiceCrewUndo.current = null;
    if (field) formClient?.edited(field, [field === "model" ? "effort" : "model"]);
    else {
      formClient?.edited("model");
      formClient?.edited("effort");
    }
  }

  function update(patch: Partial<DispatchDraft>): void {
    const saved = kindUndo.current;
    if ("kind" in patch) kindUndo.current = null;
    else if (saved) {
      // Overrides belong to a harness. If the operator picked one for the
      // preview's agent, keep that agent on rewind, including through the
      // effect that normally follows the restored Kind's default.
      if (!("agent" in patch) && ("model" in patch || "effort" in patch || "advisorModel" in patch) &&
          saved.fields.agent && saved.fields.agent !== draft.agent) {
        const { agent, model, effort, advisorModel } = draft;
        Object.assign(saved.fields, { agent, model, effort, advisorModel, agentPinned: true });
      }
      for (const key of Object.keys(patch) as (keyof DispatchDraft)[]) delete saved.fields[key];
    }
    writeDraft(patch);
  }

  /**
   * A kind switch arms that kind's After work row under Settings -> Tasks.
   *
   * Ship is the kind the stash belongs to: leaving it puts the current choice aside, and
   * returning hands it back, unless the operator chose an after-work Workflow by hand in
   * between (which clears the stash, so their choice stands). Every other kind arms its row.
   * Moving between two kinds with no diff whose rows agree leaves the choice alone, so a
   * Workflow picked by hand on chat survives a hop to scout.
   */
  function afterWorkForKind(kind: TaskKind): Partial<DispatchDraft> {
    if (kind === draft.kind) return {};
    const guess = provisionalWorkflow.current;
    provisionalWorkflow.current = null;
    if (kind === "ship") {
      const stashed = stashedWorkflowId.current;
      stashedWorkflowId.current = NO_STASH;
      return stashed === NO_STASH ? {} : { workflowId: stashed };
    }
    if (kind === "plan") {
      if (stashedWorkflowId.current === NO_STASH) stashedWorkflowId.current = draft.workflowId;
      // Plan defaults resolve with storage at save time, even if Settings changed.
      return { workflowId: undefined };
    }
    const rows = workflowConfig?.kindWorkflowDefaults ?? {};
    // The daemon's answer replaces this guess when it lands, like the rows.
    const builtins = workflowConfig?.builtinDefaults ?? BUILTIN_WORKFLOW_DEFAULTS.v1;
    const storage = draft.planStorage ?? planStorage ?? "repository";
    const target = kindAfterWork(kind, rows, builtins, storage);
    if (
      !hasReviewableDiff(kind)
      && !hasReviewableDiff(draft.kind)
      && target === kindAfterWork(draft.kind, rows, builtins, storage)
    ) {
      // The rows only agree as built-ins, so a guess still standing stays a guess.
      if (guess && guess.kind === draft.kind && guess.workflowId === draft.workflowId) {
        provisionalWorkflow.current = { kind, workflowId: guess.workflowId };
      }
      return {};
    }
    if (stashedWorkflowId.current === NO_STASH) stashedWorkflowId.current = draft.workflowId;
    if (!workflowConfig) provisionalWorkflow.current = { kind, workflowId: target };
    return { workflowId: target };
  }

  // The rows landed after a kind switch guessed at them: replace the guess with the kind's
  // real row, unless the operator has since chosen, or the kind has moved on. Not while a
  // save is out: it captured this draft, and a changed one stops it closing the form.
  useEffect(() => {
    const guess = provisionalWorkflow.current;
    if (!workflowConfig || !guess || busy) return;
    provisionalWorkflow.current = null;
    if (draft.kind !== guess.kind || draft.workflowId !== guess.workflowId) return;
    // An edit into a mission chat is locked at None (`afterWorkLocked`): a chat row configured
    // in Settings must not land on it late, where the daemon would refuse the save.
    if (editing !== null && !taskKindAllowsBacklog(guess.kind)) return;
    const resolved = kindAfterWork(
      guess.kind,
      workflowConfig.kindWorkflowDefaults,
      workflowConfig.builtinDefaults,
      draft.planStorage ?? planStorage ?? "repository",
    );
    if (resolved !== guess.workflowId) writeDraft({ workflowId: resolved });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the rows arrive, or once a save settles
  }, [workflowConfig, busy]);

  /** Clear chat's scheduling inputs while preserving a reversible, modal-local copy. */
  function dependenciesForKind(kind: TaskKind): Partial<DispatchDraft> {
    if (kind === draft.kind) return {};
    if (!taskKindAllowsBacklog(kind)) {
      stashedDependencies.current = draft.dependencies;
      return { dependencies: [] };
    }
    if (!taskKindAllowsBacklog(draft.kind)) {
      const stashed = stashedDependencies.current;
      stashedDependencies.current = NO_STASH;
      return stashed === NO_STASH ? {} : { dependencies: stashed };
    }
    return {};
  }

  function updateDependencies(dependencies: DispatchDraft["dependencies"]): void {
    if (dependencyEditsBlocked) return;
    stashedDependencies.current = NO_STASH;
    update({ dependencies });
  }

  /**
   * Everything a kind transition owns, shared by the select and the guided question.
   *
   * Pipeline is a single-repository provider launch. Repositories attached to a harness
   * task cannot cross that boundary, so selecting pipeline removes them at the moment the
   * form changes shape instead of leaving Dispatch enabled for a request the daemon refuses.
   */
  function selectKind(kind: TaskKind): void {
    formClient?.edited("kind");
    editVoiceCrew();
    update(kindChanges(kind));
  }

  function kindChanges(kind: TaskKind): Partial<DispatchDraft> {
    const normalizedPipelineAgent = pipelineAgentForKindTransition(
      kind,
      pipelineLaunchRuntime,
      draft.agent,
    );
    return {
      kind,
      ...afterWorkForKind(kind),
      // A row edited into a mission chat takes None, whatever the kind's Settings row arms.
      ...(editing !== null && kind !== draft.kind && !taskKindAllowsBacklog(kind)
        ? { workflowId: null }
        : {}),
      ...dependenciesForKind(kind),
      ...(kind !== draft.kind && TASK_KIND_BEHAVIOR[kind].launch === "pipeline"
        ? { extraRepoRoots: [] }
        : {}),
      ...(normalizedPipelineAgent !== draft.agent
        ? {
            agent: normalizedPipelineAgent,
            ...overridesForAgent(normalizedPipelineAgent),
          }
        : {}),
    };
  }

  /**
   * The overrides a harness switch carries with it, as a patch fragment - the same shape as
   * `afterWorkForKind` above, and guarded the same way for the same reason.
   *
   * Neither the model nor the effort selection is portable across harnesses, so switching
   * drops both back to the defaults of the one now chosen. CONFIRMING the harness already
   * selected is not a switch, and drops nothing.
   *
   * That second sentence had nowhere to live until the guided pass existed. A `<select>`
   * never fires `onChange` for re-picking its own value, so the no-op case was unreachable
   * through the form; the pass reaches it, because it commits whichever option is taken,
   * changed or not. Unguarded, pressing `c` on the already-selected Claude Code - the fastest
   * way to move the pass along - silently wiped a Model or Effort override set moments
   * earlier, with nothing on screen to say so.
   *
   * Here rather than in the option's `commit` so that the pass and the `<select>` read one
   * rule. Two copies of this expression are what let them disagree in the first place.
   */
  function overridesForAgent(agent: AgentType): Partial<DispatchDraft> {
    return agent === draft.agent ? {} : { model: "", effort: "", advisorModel: "" };
  }

  // The two agent-following effects below answer a change of kind, runtime or defaults, not
  // every render: these read the latest draft writer and agent list without becoming triggers.
  const switchDraftAgent = useEffectEvent((agent: AgentType) => {
    writeDraft({ agent, ...overridesForAgent(agent) });
  });
  const resetUnavailableAgent = useEffectEvent((agent: AgentType) => {
    update({ agent, agentPinned: false, ...overridesForAgent(agent) });
  });
  const agentSelectable = useEffectEvent((agent: AgentType) => selectableAgents.includes(agent));
  // The Agent label wraps its select through a Tooltip, which hides the nesting from a
  // static check; the explicit id says the same association outright.
  const agentSelectId = useId();

  // If a preview harness is turned off while a new-dispatch draft holds it, clear it back
  // to an available harness rather than leaving a disabled choice in the new-dispatch picker.
  // Saved backlog tasks (`editing`) keep their stored agent intact.
  useEffect(() => {
    if (editing || tourDemo || !usesHarness || capabilitiesFor(draft.agent).interactiveDispatchOnly) return;
    if (harnessAvailable(draft.agent, geminiEnabled)) return;
    const kindDefault = defaults ? taskKindAgent(defaults, draft.kind) : null;
    const fallback =
      kindDefault && harnessAvailable(kindDefault, geminiEnabled)
        ? kindDefault
        : visibleAgentTypes(geminiEnabled)[0] ?? "claude";
    resetUnavailableAgent(fallback);
  }, [defaults, draft.agent, draft.kind, editing, geminiEnabled, tourDemo, usesHarness]);

  // Pipeline host constraints can change while this modal stays open. Kind selection applies
  // the same rule immediately, while this effect preserves it when a live config refresh moves
  // an existing Pipeline draft between the managed SDK and Claude-only Terminal hosts.
  useEffect(() => {
    const normalizedAgent = pipelineAgentForKindTransition(
      draft.kind,
      pipelineLaunchRuntime,
      draft.agent,
    );
    if (normalizedAgent === draft.agent) return;
    switchDraftAgent(normalizedAgent);
  }, [draft.agent, draft.kind, pipelineLaunchRuntime]);

  /**
   * The Agent select follows the KIND, until somebody moves it themselves.
   *
   * An effect rather than a line in `selectKind`, because the draft exists before the config
   * does: the form opens on `ship` and the defaults land a fetch later, and a form that only
   * moved on a kind CHANGE would sit there naming Claude while the daemon was about to file
   * the task on Codex. The form must show what will actually happen.
   *
   * Guarded three ways, and each guard is a case where moving it would be wrong:
   *  - `editing`, because a shelved task already HOLDS an agent. It was resolved when the
   *    task was filed and is now an ordinary pin, and re-resolving it in the editor would
   *    rewrite somebody's stored choice for them.
   *  - `tourDemo`, whose draft is server-owned down to the harness.
   *  - `draft.agentPinned`, the standing rule this form already follows for After work: a
   *    choice made by hand is never reverted by a later kind switch. It lives on the DRAFT
   *    rather than in a ref because closing this surface keeps the draft and reopening
   *    resumes it - a ref dies with the unmount, and a resumed harness would then read as
   *    "nobody has chosen" and be overwritten on sight.
   *
   * `pipeline` reaches here and moves nothing: it has no kind row at all, so `taskKindAgent`
   * answers with the inherited agent and `pipelineAgentForKindTransition` above still owns
   * that kind's harness.
   */
  useEffect(() => {
    if (editing || tourDemo || draft.agentPinned || !defaults) return;
    if (!usesHarness) return;
    const wanted = taskKindAgent(defaults, draft.kind);
    if (wanted === draft.agent || !agentSelectable(wanted)) return;
    switchDraftAgent(wanted);
  }, [defaults, draft.agent, draft.agentPinned, draft.kind, editing, geminiEnabled, tourDemo, usesHarness]);

  // ---- the guided pass ----------------------------------------------------------------
  //
  // A phase of THIS dialog, not a second one: `OVERLAY_IDS.dispatch` keeps its single entry
  // either way, so App's stand-down guard and everything built on it are untouched. What
  // follows is the options each question offers, the moves between them, and the keys - the
  // drawing is in `GuidedDispatch.tsx`.

  const guidedStep = activeGuidedStep(pass);

  /**
   * The After work value as its `<select>` spells it, so the pass's list and the control it
   * floats over are reading one thing. `undefined` is "follow the dispatch default", which is
   * a different answer from an explicit None - see `NO_STASH`.
   */
  const afterWorkValue =
    draft.workflowId === undefined ? "__default" : draft.workflowId ?? "__none";

  /**
   * The After work options, in the `<select>`'s order and with its copy.
   *
   * Built once and read twice - by the picker, and by the rail, which needs the chosen row's
   * short form. `d` and `n` are spent on the two sentinels before the workflows are walked,
   * so a workflow whose name starts with either letter earns its next free one instead of
   * shadowing the option above it.
   */
  const afterWorkOptions: GuidedOption[] = (() => {
    const taken = new Set<string>();
    const out: GuidedOption[] = [];
    const push = (option: GuidedOption): void => {
      if (option.hotkey) taken.add(option.hotkey);
      out.push(option);
    };
    const chosen = (workflowId: DispatchDraft["workflowId"]): void => {
      // Chosen by hand, exactly as the `<select>`'s own handler reads it: a later kind
      // switch must not hand back what scout put aside and revert this underneath them.
      //
      // Unguarded on purpose, unlike `overridesForAgent` above, and the difference is what
      // the gesture MEANS. Dropping an override is a consequence of switching harness, and
      // confirming the current one is not a switch - so it must drop nothing. Dropping the
      // stash is a consequence of choosing for yourself, and being asked "what runs after
      // the work?" and answering IS choosing for yourself, even when the answer is the row
      // that was already lit. Taking None at that question therefore stands, and a later
      // kind switch leaves it alone.
      stashedWorkflowId.current = NO_STASH;
      provisionalWorkflow.current = null;
      update({ workflowId });
    };
    const defaultName = defaultWorkflow
      ? workflowOptionLabel(defaultWorkflow)
      : workflowConfig === null
        ? "loading…"
        : defaultWorkflowId
          ? "unavailable workflow"
          : "none";
    push({
      value: "__default",
      label: `Dispatch default — ${defaultName}`,
      short: defaultName,
      sub: "The default workflow for this task kind",
      hotkey: "d",
      commit: () => chosen(undefined),
    });
    push({
      value: "__none",
      label: "None — finish without a Workflow",
      short: "None",
      sub: "The agent finishes and the task is done - nothing runs after it.",
      hotkey: "n",
      commit: () => chosen(null),
    });
    for (const workflow of publishedWorkflows) {
      const label = workflowOptionLabel(workflow);
      push({
        value: workflow.id,
        label,
        short: workflowDisplayName(workflow),
        hotkey: guidedMnemonic(workflow.name, taken),
        commit: () => chosen(workflow.id),
      });
    }
    // The same fallback row the `<select>` carries, for a reopened draft pinned to a
    // Workflow this build no longer publishes: without it the list would render on nothing
    // and read as a choice the operator never made.
    if (draft.workflowId && !publishedWorkflows.some((w) => w.id === draft.workflowId)) {
      push({
        value: draft.workflowId,
        label: "Unavailable Workflow",
        short: "Unavailable Workflow",
        hotkey: guidedMnemonic("unavailable", taken),
        commit: () => chosen(draft.workflowId),
      });
    }
    return out;
  })();

  /** The options for each question, in the order the rail and the digits count them. */
  const guidedOptions: Record<GuidedStepId, readonly GuidedOption[]> = {
    // None, and that is the Repo step's whole shape: `RepoCombobox` draws the list, filters it
    // and arrows through it, so a second list here would be a copy of a control the operator is
    // already looking at. See `answeredBy` on the step.
    repo: [],
    kind: availableTaskKinds.filter(kind => kindAvailable(kind)).map((k) => ({
      value: k,
      label: TASK_KIND_INFO[k].label,
      sub: TASK_KIND_INFO[k].blurb,
      hotkey: GUIDED_KIND_KEYS[k],
      // Byte-identical to the Kind `<select>`'s own handler, `afterWorkForKind` and all.
      // Workflow, dependency, and provider-launch transitions have one implementation,
      // so the guided pass cannot become a second meaning for Kind.
      commit: () => selectKind(k),
      // A terminal provider launch has no harness or after-work choice. A managed launch
      // keeps the harness question because its selected Agent SDK host is part of the task.
      advance: (current) => {
        let next = answerGuidedStep(current);
        if (
          TASK_KIND_BEHAVIOR[k].launch === "pipeline" &&
          pipelineLaunchRuntime !== "agent-sdk"
        ) {
          next = answerGuidedStep(next);
          next = answerGuidedStep(next);
        }
        return next;
      },
    })),
    harness: selectableAgents.map((a) => ({
      value: a,
      label: AGENT_IDENTITY[a].label,
      accent: AGENT_IDENTITY[a].accent,
      sub: harnessDefaultsLine(a, draft.kind, defaults, resolveModels),
      hotkey: GUIDED_HARNESS_KEYS[a],
      // And identical to the Agent `<select>`'s, `overridesForAgent` and all - including its
      // guard, which is what keeps confirming the current harness from dropping anything.
      commit: () => {
        editVoiceCrew();
        update({ agent: a, agentPinned: true, ...overridesForAgent(a) });
      },
      ...(managedPipeline
        ? {
            advance: (current: GuidedPass) =>
              answerGuidedStep(answerGuidedStep(current)),
          }
        : {}),
    })),
    afterWork: afterWorkOptions,
  };

  /** Which option a question opens on: the one the draft already points at. */
  function guidedSeed(id: GuidedStepId): number {
    // A field step draws no list, so it has no row to seed. Its equivalent is the draft's own
    // `repoRoot` sitting in the field when the question opens, which is what makes ↵ with
    // nothing typed a real answer rather than a skip.
    if (id === "repo") return 0;
    const value =
      id === "kind" ? draft.kind : id === "harness" ? draft.agent : afterWorkValue;
    const at = guidedOptions[id].findIndex((option) => option.value === value);
    return at < 0 ? 0 : at;
  }

  const guidedList = guidedStep ? guidedOptions[guidedStep.id] : [];
  const guidedAt = guidedStep ? highlight ?? guidedSeed(guidedStep.id) : 0;

  /** What the answered rungs read, taken from the draft rather than from what was clicked. */
  const guidedAnswers: Partial<Record<GuidedStepId, GuidedAnswer>> = {
    // The leaf, never the path: four rungs share one 640px row, and the part of a repo path
    // that tells two repos apart is the last segment. The full path is still on screen in the
    // field the rung sends you back to.
    repo: { text: repoLeaf(draft.repoRoot) },
    kind: { text: TASK_KIND_INFO[draft.kind].label },
    harness: {
      text: AGENT_IDENTITY[draft.agent].label,
      accent: AGENT_IDENTITY[draft.agent].accent,
    },
    afterWork: {
      text:
        afterWorkOptions.find((option) => option.value === afterWorkValue)?.short ??
        "Dispatch default",
    },
  };

  /** Take the highlighted option and move on. */
  function guidedTake(index: number): boolean {
    const option = guidedList[index];
    if (!option) return false;
    option.commit();
    setPass(option.advance?.(pass) ?? answerGuidedStep(pass));
    setHighlight(null);
    return true;
  }

  /**
   * The active question was answered through the field's OWN control rather than the list
   * floating under it, and the pass takes it.
   *
   * The list is positioned below its control, not over it, so the `<select>` a question is
   * about stays visible and clickable throughout - and a mouse user reaching for the control
   * they can see is doing the reasonable thing. Left to its own `onChange` it would write the
   * draft correctly and leave the pass parked on a question it had just answered, with the
   * rail still calling it unanswered and the list still open. So the two routes converge here
   * instead: the value is written by the option's own `commit`, which IS that `onChange`, and
   * the pass then advances exactly as if the option had been clicked.
   *
   * Returns false when this step is not the live one - an ordinary form, another question's
   * field, an edit - and the caller runs its own handler untouched.
   */
  function guidedTakeValue(id: GuidedStepId, value: string): boolean {
    if (guidedStep?.id !== id) return false;
    const at = guidedList.findIndex((option) => option.value === value);
    return at < 0 ? false : guidedTake(at);
  }

  /**
   * The Repo question has been answered - by ↵ on the field, or by taking a row from its list.
   *
   * It writes nothing, and that is the same division every other step keeps: `RepoCombobox`'s
   * own `onChange` has already put the path in the draft through the very `update(...)` the
   * ordinary form uses, exactly as an option's `commit` is the field's own handler. This moves
   * the pass, and only that.
   *
   * `pass` is read from THIS render rather than through the functional form of `setPass`, like
   * every other move here, and the Repo step is the one where it matters: two routes can fire
   * for one ↵. Advancing twice from a stale-but-equal pass lands on the same question, where
   * advancing twice from the live one would skip past Kind without asking it.
   */
  function answerGuidedRepo(): boolean {
    if (guidedStep?.id !== "repo") return false;
    setPass(answerGuidedStep(pass));
    setHighlight(null);
    return true;
  }

  const guidedLeave = useCallback((): void => {
    setPass(endGuidedPass(pass));
    setHighlight(null);
  }, [setPass, pass]);

  /**
   * The pass's keys, offered the event before the dialog's own ⌘↵ and reporting whether it
   * took it.
   *
   * Bare letters are safe here for a stated reason rather than by luck: <kbd>p</kbd>,
   * <kbd>t</kbd> and <kbd>c</kbd> are all bound in App's global `selection` group, and
   * `App.tsx` stands down whenever any overlay is open. That is why no capture-phase listener
   * is needed - `LaunchMenu`'s pattern, which does need one, is competing with a live handler.
   *
   * Escape is not here. For the closed-set questions, `Overlay` ends the pass before it can
   * close Dispatch; a second press closes the modal. The Repo question's combobox consumes
   * the first press to dismiss its own list, so that step reports it through
   * `guidedRepoEscaped` and ends the pass there instead.
   *
   * Modifier chords fall through untouched, so ⌘↵ still dispatches and ⌘V still pastes; and
   * so does anything typed while a text field genuinely holds the caret, which the pass takes
   * as evidence that it is not the thing being driven.
   */
  function handleGuidedKey(event: KeyboardEvent): boolean {
    if (!guidedStep || event.metaKey || event.ctrlKey || event.altKey) return false;
    if (guidedStep.answeredBy === "field") return handleGuidedFieldKey(event);
    const target = event.target as HTMLElement | null;
    if (
      target?.tagName === "INPUT" ||
      target?.tagName === "TEXTAREA" ||
      target?.isContentEditable === true
    ) return false;

    const count = guidedList.length;
    const take = (index: number): boolean => {
      if (!guidedList[index]) return false;
      event.preventDefault();
      return guidedTake(index);
    };
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp": {
        if (count === 0) return false;
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : count - 1;
        setHighlight((guidedAt + step) % count);
        return true;
      }
      case "Enter":
        return take(guidedAt);
      case "Backspace":
        event.preventDefault();
        // A no-op at the first question rather than an exit: ⇥ is the exit, and it is
        // printed on the strip. The event is still swallowed so it cannot reach anything
        // behind the dialog.
        setPass(backGuidedStep(pass));
        setHighlight(null);
        return true;
      case "Tab":
        event.preventDefault();
        guidedLeave();
        return true;
      default:
        break;
    }
    if (event.key.length !== 1) return false;
    if (event.key >= "1" && event.key <= "9") return take(Number(event.key) - 1);
    const hit = guidedList.findIndex((option) => option.hotkey === event.key.toLowerCase());
    return hit < 0 ? false : take(hit);
  }

  /**
   * A step whose control is the form's own field - Repo, and only Repo.
   *
   * Two keys, because `RepoCombobox` owns the rest and owning them is the reason the plan
   * points this step at it: every character filters (DIGITS INCLUDED - repository names contain
   * them), <kbd>↑</kbd><kbd>↓</kbd> walk its list, and <kbd>⌫</kbd> deletes a character rather
   * than stepping back, which is the same no-op the machine would give at a first question.
   *
   * Gated on the caret being IN that field, so a key pressed anywhere else in the dialog - the
   * Guided switch, the launch-mode radios - is left to the control that has focus.
   */
  function handleGuidedFieldKey(event: KeyboardEvent): boolean {
    if (event.target !== repoInputRef.current) return false;
    switch (event.key) {
      case "Enter":
        // The combobox takes ↵ for a highlighted row and marks it handled, and `onPick` has
        // already moved the pass by the time this runs. What is left for this branch is the
        // case it does NOT take: a field whose text is already a repo, where the list is not
        // even drawn - which is the seeded ↵-alone path this step exists for.
        if (event.defaultPrevented) return true;
        event.preventDefault();
        return answerGuidedRepo();
      case "Tab":
        event.preventDefault();
        guidedLeave();
        return true;
      default:
        // Escape is deliberately not here, and could not be: `RepoCombobox` stops that press
        // to close its own list, so `Overlay`'s window listener never sees it. It arrives
        // through `onEscape` on the field instead - see `guidedRepoEscaped`.
        return false;
    }
  }

  /**
   * The repo field's list was dismissed with Escape, which ends the pass.
   *
   * Escape in this question is progressive rather than a cancel, and that is forced rather
   * than chosen: `RepoCombobox` closes its portalled list on Escape and stops the event,
   * deliberately, so that an open list over half a form cannot let one press close the whole
   * dialog. The plan points this step at that control rather than at a picker of its own, so
   * the press is the list's; what the pass does is leave WITH it. A pass still running over a
   * question whose list has gone would be a dimmed form waiting on keys that no longer arrive.
   *
   * The operator gets the ladder the form already has, one rung longer: the first press
   * closes the list and ends the pass, leaving the ordinary form with the field exactly as
   * typed, and the second closes the modal, as Escape does in every other dialog.
   *
   * Reading the press earlier - on the way down to the field - was tried and is wrong in a way
   * worth recording: ending the pass mid-dispatch moves the caret to the task box, the blur
   * closes the list before the widget's own handler runs, and the press it would have stopped
   * carries on to `Overlay` and closes the dialog. One Escape, both rungs.
   */
  function guidedRepoEscaped(): void {
    if (guidedStep?.id === "repo") guidedLeave();
  }

  /**
   * Repo Escape still has its first rung after the combobox has lost focus.
   *
   * The input owns Escape while its dropdown is open and reports the swallowed press through
   * `guidedRepoEscaped` above. Blur closes that dropdown without a key, though, and focus can
   * move to a live header or footer control while the Repo question remains active. In that
   * state `Overlay` would see the next Escape first and close the whole modal.
   *
   * Listen in capture only for the case the combobox cannot own: an Escape whose target is
   * not the repo input while Repo is active. `stopImmediatePropagation` is intentional because
   * Overlay's dismiss listener is another window listener; stopping ordinary propagation at
   * the same node would not stop that sibling listener. An Escape in the input falls through
   * untouched, preserving the combobox's close-and-report path instead of recreating the
   * one-press-two-rungs bug described above.
   */
  useEffect(() => {
    if (pass.active !== "repo") return;
    function onBlurredRepoEscape(event: KeyboardEvent): void {
      if (event.key !== "Escape" || event.target === repoInputRef.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      guidedLeave();
    }
    window.addEventListener("keydown", onBlurredRepoEscape, true);
    return () => window.removeEventListener("keydown", onBlurredRepoEscape, true);
  }, [guidedLeave, pass.active]);
  guidedKeyRef.current = handleGuidedKey;

  /**
   * A switch to Ensemble drops the highlight with the controls it was pointing at.
   *
   * Ending the PASS on that same switch used to live here too, and does not any more: it wrote
   * pass state, and the pass belongs to a Single dispatch, so Ensemble - the mode that replaces
   * Crew and After work outright - is exactly the mode that is no longer handed the setter for
   * it. `DispatchLayer` owns that state and knows both routes into Ensemble, so it ends it
   * there, for the toggle and for a Library launch intent alike.
   */
  useEffect(() => {
    if (ensembleMode) setHighlight(null);
  }, [ensembleMode]);

  /**
   * The mount autofocus, now conditional - and the reason it had to become so.
   *
   * `Overlay.onKeyDown` is a `window` listener, so while a pass is running <kbd>p</kbd> would
   * both advance it and type a `p` into the task box. The caret therefore stays out of the
   * textarea until the pass ends, and this same effect is what puts it there when it does:
   * completing the last question, <kbd>⇥</kbd>, turning Guided off, or switching to Ensemble
   * all land on the same transition. `clearDraft()`'s own refocus is untouched.
   */
  useEffect(() => {
    if (!guidedRunning) intentRef.current?.focus();
  }, [guidedRunning]);

  /**
   * The Repo question puts the caret in the repo field, which is where the mount autofocus
   * above used to go and is why it had to become conditional in the first place.
   *
   * The other three questions focus their own floating list (`GuidedPicker`), so this is the
   * one step whose focus the pass has to place itself - and placing it is what makes the
   * question answerable at all: `RepoCombobox` opens its list on focus, filters on what is
   * typed into it, and takes ↵ on the row it has highlighted.
   *
   * Keyed on the pass OBJECT rather than on the active step's id, and that is the difference
   * between working and looking like it works: Clear restarts a pass that may already be on
   * Repo, so an id-keyed effect would not re-run and the caret would stay on the Clear button
   * the operator just clicked - where every key that followed would be swallowed rather than
   * answering. `startGuidedPass()` is a new object every time, so this re-runs.
   */
  useEffect(() => {
    // `preventScroll` for the reason the picker gives: the dialog is fully on screen already,
    // and the browser's scroll-into-view would nudge something that is not moving.
    if (pass.active === "repo") repoInputRef.current?.focus({ preventScroll: true });
  }, [pass]);

  /**
   * Everything the pass is not asking about recedes, and stops taking the pointer inside the
   * body - a click into the task box mid-pass would put the caret somewhere the next
   * mnemonic gets swallowed instead of typed. The footer keeps its clicks: it is dim because
   * it is not the question, not because it is unavailable.
   *
   * All three are empty strings when no pass is running, so a form with the preference off
   * carries exactly the classes it carried before this existed.
   */
  const guidedDim = guidedRunning ? " dispatch-guided-dim" : "";
  const guidedDimUnless = (id: GuidedStepId): string =>
    guidedRunning && guidedStep?.id !== id ? " dispatch-guided-dim" : "";
  const guidedAnchor = (id: GuidedStepId): string =>
    guidedStep?.id === id ? " dispatch-guided-anchor" : "";
  /** The question over a field, or nothing. One call site per step, beside its control. */
  const guidedPickerFor = (
    id: GuidedStepId,
    tip: string,
    { hint, place }: { hint?: string | null; place?: "below" | "above" } = {},
  ): React.JSX.Element | null =>
    guidedStep?.id === id ? (
      <GuidedPicker
        step={guidedStep}
        options={guidedList}
        highlight={guidedAt}
        hint={hint}
        optionTip={tip}
        canGoBack={pass.answered.length > 0}
        place={place}
        onPick={(index) => guidedTake(index)}
      />
    ) : null;

  // Read the harness defaults so the model and effort pickers can name what "Default"
  // means. Keyed on `harnessesRevision` as well as the mount, so a default changed in
  // Settings is renamed here WHILE THIS MODAL IS OPEN. Previously this rode the mount-only
  // effect below, and a modal left open went on offering "Default - Opus 5" after the
  // operator had moved the default to something else - the dispatch used the new value, so
  // the label was the only thing that lied, which is the worse failure of the two.
  useEffect(() => {
    let alive = true;
    void fetchHarnessesConfig().then((cfg) => {
      if (alive && cfg) setDefaults(cfg);
    });
    return () => {
      alive = false;
    };
  }, [harnessesRevision]);

  // Index the workspace's repos so the base can be searched/picked. Two reads on every open:
  // the daemon's last scan, which answers at once, and a current one, which waits for a walk
  // that may be slow under load. Each answers with the newest list the window holds - ordered
  // by scan, not arrival - so a freshly cloned repo still shows up without a full app reload,
  // a late older answer never replaces it, and the picker is never empty while a rescan runs.
  //
  // When the window drops its list while this form is open - another window saved the
  // indexed directories, or settings were restored - the picker lets go of it at once rather
  // than keep offering a repository from a directory no longer indexed, and asks again.
  //
  // Only the latest load's reads are shown. One still out when the list was dropped resolves
  // for the directories that were; applying it would clear "indexing workspace…" and print
  // "0 repos found" over a load that has not answered yet.
  useEffect(() => {
    let alive = true;
    let currentLoad = 0;
    const load = (): void => {
      const thisLoad = ++currentLoad;
      let unanswered = 2;
      const take = ({ repos: list, outcome }: Awaited<ReturnType<typeof fetchReposAnswer>>): void => {
        if (!alive || thisLoad !== currentLoad) return;
        unanswered -= 1;
        // A newer load is already out (the drop listener started it).
        if (outcome === "dropped") return;
        if (outcome === "answered" || outcome === "held") {
          setRepos(list);
          setReposLoading(false);
          setReposUnavailable(false);
          return;
        }
        // Failed with nothing held: say so once both reads have, rather than "0 repos".
        if (unanswered === 0) {
          setReposLoading(false);
          setReposUnavailable(true);
        }
      };
      void fetchReposAnswer().then(take);
      void fetchReposAnswer({ rescan: true }).then(take);
    };
    load();
    const stopListening = onCachedReposDropped(() => {
      if (!alive) return;
      setRepos([]);
      setReposLoading(true);
      setReposUnavailable(false);
      load();
    });
    void fetchSkills().then((skills) => {
      if (!alive) return;
      setPlanStorage(skills?.planStorage ?? "repository");
      setGrillFirstKinds(skills ? skills.grillFirstKinds : null);
    });
    void workflowRequest<WorkflowConfig>("/api/workflows/config")
      .then((config) => {
        if (alive) setWorkflowConfig(config);
      })
      .catch(() => {});
    // Asked on every open, never cached, because the answer changes when the operator
    // repairs their own machine - they run the setup a warning names, reopen the form, and
    // the note is gone. A read taken once at load would go on naming a problem they have
    // already fixed, which is the fastest way to teach someone to ignore a warning.
    void fetchEnvironmentChecks().then((view) => {
      if (!alive) return;
      // A read that did not land is reported as "nothing to warn about", never as the last
      // answer. Those two are indistinguishable by design (see the state above), and this
      // assignment is what makes that true HERE rather than only as a consequence of
      // `DispatchLayer` unmounting the modal on close - which is where it currently comes
      // from, and is not a property this callback should have to rely on. A note the daemon
      // can no longer vouch for is the one kind that could outlive the problem it named.
      setEnvWarnings(view ? view.checks.filter((check) => check.warning !== null) : []);
    });
    return () => {
      alive = false;
      stopListening();
    };
  }, []);

  // Pipeline eligibility is exact-repository consent from the daemon. Re-read it when the
  // settings status exact-root key changes so a modal already open during Register and observe
  // gains Pipeline only after the consent PUT succeeds, without optimistically widening the gate.
  useEffect(() => {
    let alive = true;
    void fetchPipelineRepos().then((answer) => {
      if (!alive) return;
      setPipelineRepos(new Set((answer?.repos ?? []).map((repo) => repo.repoRoot)));
      setPipelineLaunchRuntime(answer?.launchRuntime ?? null);
    });
    return () => {
      alive = false;
    };
  }, [pipelinesRevision]);

  /**
   * What this task could be filed into, read once when the editor opens.
   *
   * Gated twice, and each gate removes a read that could tell nobody anything: a fresh
   * dispatch has no row to file, and a task that already carries a source renders its link
   * from the row it is over. A read that does not land leaves this `null` rather than `[]` -
   * see `PushToSourceBlock`, where those two states print different sentences.
   *
   * Here rather than lifted to `App`, like every other open-scoped read this form does: the
   * answer is only ever rendered inside this dialog, it changes when the operator edits
   * Settings (which no server event announces), and asking on each open is what makes a source
   * added five seconds ago usable without a reload.
   *
   * Keyed on the task's id as well as on whether it needs asking, so that a form which shows a
   * DIFFERENT task without remounting still re-reads. Nothing stale can be rendered in the
   * meantime - the list is global and the filter is applied per render - but a list read for
   * yesterday's opening should not be the last word on today's.
   */
  const editingId = editing?.id ?? null;
  const unlinkedEdit = editing !== null && editing.source === null;
  useEffect(() => {
    if (!unlinkedEdit) return;
    let alive = true;
    void fetchTaskSources().then((view) => {
      if (alive && view) setTaskSources(view.sources);
    });
    return () => {
      alive = false;
    };
  }, [editingId, unlinkedEdit]);

  /**
   * The push state, but only if it is THIS task's.
   *
   * The read that makes the tag worth carrying. Everything below - the link, the picker's
   * selection, the error, the withdrawn button - comes through here, so a state object left
   * over from another task is not merely unlikely to be rendered, it cannot be.
   */
  const push = editing && pushState?.taskId === editing.id ? pushState : null;
  // The link this form should draw: the row's own, or the one this opening just created.
  const taskLink = editing?.source ?? push?.ref ?? null;
  // The parent a sweep recorded beside the row's own link. Display only, never an edge.
  const taskParent = editing?.source ? editing.sourceParent : null;
  /**
   * The form holds edits the daemon has not been told about.
   *
   * Load-bearing for the push, not only for Revert: the issue is composed by the DAEMON from
   * the stored row, so pushing over an unsaved title publishes the old one to a place that
   * cannot be edited from here. Disabled with a tooltip that says which order to do it in,
   * rather than silently pushing something the operator can see is not what is on screen.
   */
  const editDirty = editing !== null && (pinChange !== null || !draftsEqual(draft, draftFromTask(editing)));

  /**
   * File this task upstream, through the source the block has selected.
   *
   * The one action in this form that PUBLISHES, which is why it folds into `pending` like the
   * others: `busy` seals all four dismiss routes (`closable={!busy}`), so a modal cannot be
   * escaped out from under a `gh issue create` that is still running and take the only thing
   * that can report what happened with it.
   *
   * Both failures are kept apart exactly as the route sends them. A 502 published nothing, so
   * the button stays and the error sits beside it; a 504 may have published, so the button is
   * withdrawn for this opening and the sentence tells the operator to look before retrying.
   */
  async function pushToSource(): Promise<void> {
    if (!editing || busy) return;
    const eligible = eligiblePushSources(taskSources ?? [], editing.repoRoot);
    const chosen = eligible.find((s) => s.id === push?.sourceId) ?? eligible[0];
    if (!chosen) return;
    // Captured, not re-read after the await. Every write below is tagged with the task this
    // push was FOR, so an answer that arrives late lands on that task or on nothing - the same
    // reconciliation `onSubmitted` does against the draft, for the same reason.
    const taskId = editing.id;
    const answered = (patch: Partial<PushState>): void =>
      setPushState({ ...freshPushState(taskId), sourceId: chosen.id, ...patch });
    setPending("push");
    answered({});
    const r = await api.pushTaskToSource(taskId, chosen.id);
    setPending(null);
    if (r.ok && r.source) {
      answered({ ref: r.source });
      return;
    }
    // An accepted push that names nothing cannot be told from a created issue we failed to
    // read, so it takes the cautious reading rather than the convenient one. This is the
    // route's contract being violated, not a state it can reach - and the direction to fail in
    // is the one where nobody files a duplicate.
    answered({
      outcomeUnknown: r.ok || Boolean(r.outcomeUnknown),
      error: r.ok
        ? "the push was accepted but the daemon did not name the issue it created - check GitHub before retrying"
        : r.error ?? "could not create the issue",
    });
  }

  // Put the form back where it started without closing: every close path preserves
  // what's typed, so this is the one way to abandon it. For a new dispatch that means
  // a form as freshly opened - blank but for the seeded repo, which is where "start
  // again" starts; for an edit it means the task as the daemon still holds it, which
  // is the only "start again" an edit has.
  function clearDraft(): void {
    formClient?.close();
    voiceStreamGenRef.current += 1;
    voiceWorkStreamUndo.current = null;
    setVoiceStreamResolving(false);
    setVoiceStreamNotice(null);
    revokeAttachments(draft.attachments);
    onRevert();
    setPinSelection(null);
    setEditingPin(null);
    setPinReset(value => value + 1);
    setError(null);
    // A pass is part of how a guided dispatch OPENED, so putting the form back where it
    // started puts the questions back too - whether or not one is still on screen. Asking
    // `guidedApplies` rather than `guidedRunning` is the whole point: the two agree until the
    // pass hands over, and after that `guidedRunning` is false while the preference is still
    // on, so Clear on a finished guided dispatch would blank the draft and leave the operator
    // in the plain form - which is the one thing Clear is not for.
    //
    // Mid-pass it also un-strands the keyboard. Answering Kind alone is enough to enable this
    // button, and the focus call below would put the caret in the task box with the strip
    // still up - where `handleGuidedKey` stands down for a text field, so every remaining key
    // would type instead of answering.
    setPass(guidedApplies ? startGuidedPass() : null);
    if (guidedApplies) {
      setHighlight(null);
      return;
    }
    intentRef.current?.focus();
  }

  /**
   * Throw the task away - the same `DELETE /api/tasks/:id` the Sitrep row calls, offered
   * where the task is actually read.
   *
   * Edit mode only, and the button that reaches this is not rendered otherwise: there is no
   * row behind a new dispatch to delete, and a Delete beside "Add to backlog" would read as
   * an offer to discard the form.
   *
   * No confirm, deliberately, because the Sitrep's has none and two dialogs asking the same
   * question in two places is how they drift. Reaching this already took opening the card.
   *
   * The card leaves every surface at once on the daemon's `task_remove`, so this closes
   * rather than trying to reconcile a form over a row that is gone. A REFUSAL - a task that
   * went `running` under the open modal, a worktree that would not reclaim - keeps the modal
   * up with the reason printed where every other refusal from this form is printed, because
   * the task still exists and the operator's next move is still about it.
   */
  async function remove(): Promise<void> {
    if (!editing || busy) return;
    if ((closeSourceOnDelete || editing.sourceClose) && editing.status === "backlog" && taskLink !== null) {
      setDeleteConfirmOpen(true);
      return;
    }
    setPending("delete");
    setError(null);
    const r = await api.deleteTask(editing.id);
    setPending(null);
    if (!r.ok) fail(r.error ?? "could not delete the task");
    else (onDeleted ?? onClose)();
  }

  /**
   * The draft's Workflow, with a kind-switch guess still standing from before the rows loaded
   * resolved against the real rows first: saved as-is it would pin a built-in the operator
   * may have replaced. On a manual create the daemon can resolve a missing default.
   * A voice attempt needs a resolved choice before claiming, and an edit needs it
   * because omitting the Workflow would keep the previous kind's choice.
   */
  async function settledWorkflowId(
    d: DispatchDraft,
    requireKnownDefault = false,
  ): Promise<{ resolved: true; workflowId: DispatchDraft["workflowId"] } | { resolved: false }> {
    const guess = provisionalWorkflow.current;
    if (workflowConfig || !guess || guess.kind !== d.kind || guess.workflowId !== d.workflowId) {
      return { resolved: true, workflowId: d.workflowId };
    }
    const config = await workflowRequest<WorkflowConfig>("/api/workflows/config").catch(() => null);
    if (!config) return editing || requireKnownDefault ? { resolved: false } : { resolved: true, workflowId: undefined };
    return {
      resolved: true,
      workflowId: kindAfterWork(d.kind, config.kindWorkflowDefaults, config.builtinDefaults, d.planStorage ?? planStorage ?? "repository"),
    };
  }

  // What the draft still lacks before any button may send it. Read by `canSubmit` and by the
  // buttons' tooltips, so a disabled button names the same gap that disabled it.
  const draftGap = dispatchDraftGap(draft);

  function canSubmit(operation: DispatchOperation, projectVoiceActions = false): boolean {
    // Ensemble has no route through here. Its primary action and Cmd/Ctrl+Enter follow
    // Review-then-Launch through `useEnsembleLaunch`; its shelve button is not rendered.
    // An Ensemble goes out whole, never as a single task built from this draft.
    // A new task with unmet dependencies is filed into the backlog even from the primary
    // action. It is not launching yet, so an unavailable Foreman must not erase the user's
    // after-work choice or prevent the task from being saved for later.
    const { backlog, id } = dispatchOperations[operation];
    const launchesNow = !backlog;
    const dispatchNow = id === "primary";
    // A voice POST disables the buttons, but its own pending state is not an edit.
    const voiceWritePending = projectVoiceActions && draft.voiceWrite?.status === "pending";
    // An image still uploading has no path yet, so dispatching now would launch the
    // agent on a task missing the screenshot it was written around. The buttons say
    // so; this also guards ⌘Enter, which doesn't.
    return !(
      mode.kind === "ensemble" ||
      (!voiceWritePending && (draft.voiceWrite !== undefined || busy)) ||
      pinPreviewPending ||
      voiceStreamResolving ||
      workStreamCreating ||
      unresolvedFilterBlocked ||
      draftGap !== null ||
      pinPreviewRequired ||
      drop.uploading ||
      repoSetBlocked ||
      // A GitHub name in the Repo field goes out only behind its clone: never while gh is still
      // being asked, a clone is running, or the row is refused.
      cloneSubmitRoute(cloneReadiness) === "hold" ||
      factoryBlocked ||
      (scoped && Boolean(draft.effort) && !launchEfforts.some((level) => level === draft.effort)) ||
      kindUnavailable ||
      (launchesNow && selectedWorkflowBlocked) ||
      Boolean(editing && dispatchNow && selectedDependenciesUnmet) ||
      (!dependenciesAllowed && draft.dependencies.length > 0) ||
      (!backlogCompatible &&
        (!dispatchNow || editing !== null || ensembleMode || draft.dependencies.length > 0))
    );
  }

  function nativeDispatchInput(submitted: DispatchDraft, workflowId: DispatchDraft["workflowId"], operation: DispatchOperation): DispatchInput {
    const { backlog } = dispatchOperations[operation];
    return {
      repoRoot: submitted.repoRoot.trim(),
      extraRepoRoots: attachedRepoRoots(submitted),
      intent: withAttachments(submitted.intent.trim(), readyAttachments(submitted.attachments)),
      kind: submitted.kind,
      agent: submitted.agent,
      priority: submitted.priority || null,
      labels: parseLabelInput(submitted.labels),
      title: submitted.title.trim() || undefined,
      model: submitted.model || undefined,
      effort: submitted.effort || undefined,
      personaId: draftPersonaId(submitted) ?? undefined,
      // A hidden call sign is not part of the draft being sent.
      callSign: voiceNames ? draftCallSign(submitted) ?? undefined : undefined,
      workflowId,
      ...(submitted.kind === "plan" ? { planStorage: submitted.planStorage } : {}),
      grillFirst: isGrillFirstTaskKind(submitted.kind) ? submitted.grillFirst : undefined,
      dependencies: submitted.dependencies,
      ...(workStreams ? { workStreamId: submitted.workStreamId } : {}),
      backlog,
      enabled: backlog ? submitted.enabled : true,
    };
  }

  async function submit(operation: DispatchOperation, authorize?: (binding: DispatchClaimBinding) => Promise<string | undefined>): Promise<void> {
    if (submitting.current || !canSubmit(operation)) return;
    // Every footer door (the buttons, ⌘↵, Guided's final submit) arrives here. With a GitHub name
    // in the Repo field the clone runs first; the operation follows from the effect below once it
    // lands and the Repo value is its checkout, so the draft that is sent never names the reference.
    const cloneRoute = cloneSubmitRoute(cloneReadiness);
    if (cloneRoute === "hold") return;
    if (cloneRoute === "clone") {
      await repoFieldClone.start(operation);
      return;
    }
    // Voice resolves native preparation while the attempt is still revocable.
    // Claim it immediately before the shared submission takes the draft.
    const prepared = authorize ? await settledWorkflowId(draft, true) : undefined;
    if (prepared?.resolved === false) {
      if (!submitting.current && latestDraft.current === draft) fail(UNRESOLVED_KIND_DEFAULT);
      return;
    }
    if (submitting.current) return;
    let voice: { claim: string; input: DispatchInput } | undefined;
    if (authorize) {
      if (!prepared?.resolved) return;
      const input = nativeDispatchInput(draft, prepared.workflowId, operation);
      const parsed = DispatchSchema.safeParse(input);
      if (!parsed.success) {
        if (latestDraft.current === draft) fail(parsed.error.issues[0]?.message ?? "Invalid Dispatch draft");
        return;
      }
      const claim = await authorize({ target: dispatchForm.id, submissionDigest: dispatchSubmissionDigest(parsed.data) });
      if (!claim || submitting.current) return;
      voice = { claim, input };
    }
    submitting.current = true;
    if (!authorize) formClient?.close();
    setPending(dispatchOperations[operation].id === "primary" ? "dispatch" : "shelve");
    setError(null);
    try {
      await submitDraft(operation, prepared, voice);
    } finally {
      submitting.current = false;
      setPending(null);
    }
  }

  async function submitDraft(operation: DispatchOperation,
    prepared?: Awaited<ReturnType<typeof settledWorkflowId>>, voice?: { claim: string; input: DispatchInput }) {
    const { id } = dispatchOperations[operation];
    const dispatchNow = id === "primary";
    // Submitting is an async network POST, so this promise can resolve after the
    // modal has been closed - even a short round-trip leaves room for a quick
    // Escape, a reopen, and fresh typing. Hand the exact draft we sent back to the
    // owner, which clears it only if nothing newer has been typed since - see
    // onSubmitted in DispatchLayer.
    const submitted = draft;
    // An edit sends a PATCH of what actually changed, a create sends the whole form.
    // The asymmetry is the point: there is no row behind a create to leave alone, while
    // an edit posting all nine fields posts the ones it was merely seeded with too, and
    // those overwrite whatever the daemon has learned about them since (see
    // `taskUpdatePatch`). A patch with nothing in it is not sent at all - a form that
    // changed nothing has nothing to save.
    //
    // An emptied title means different things to the two endpoints, and both are the
    // right meaning: on create, "no title given, go and summarize one"; on update,
    // "drop the title I had, derive it from the intent as it now reads". Only the
    // create path can express the first as an absent field.
    //
    // "No model" splits the same way, and neither half pins a model: create omits the
    // field, update sends an explicit null to take an override back off a row that has
    // one. Either way the daemon resolves the default at launch, so a task shelved
    // today runs on the default in force when it is finally picked up.
    const settled = prepared ?? await settledWorkflowId(submitted);
    if (!settled.resolved) {
      fail(UNRESOLVED_KIND_DEFAULT);
      return;
    }
    const { workflowId } = settled;
    const draftPatch = editing ? taskUpdatePatch(editing, { ...submitted, workflowId },
      withAttachments(submitted.intent.trim(), readyAttachments(submitted.attachments)), voiceNames) : null;
    const patch = pinChange ? { ...draftPatch, planInputChange: pinChange } : draftPatch;
    const finishVoiceWrite = voice ? beginVoiceWrite?.(submitted, voice.claim) : undefined;
    if (voice && !finishVoiceWrite) return;
    // One call per mode, chosen by the mode itself rather than by asking which optional inputs
    // happen to be present: an edit PATCHes its row, the tour hands its own fixed dispatcher
    // the repo and nothing else, and a Single dispatch posts the form.
    //
    // Typed as the refusal shape every branch satisfies, so a Workflow block's `fix` survives
    // whichever call produced it rather than being narrowed away by the branch that cannot
    // carry one.
    const r: DispatchResult & { task?: Task } = mode.kind === "edit"
      ? patch
        ? await api.updateTask(mode.task.id, patch)
        : { ok: true }
      : mode.kind === "tour"
        ? await mode.demo.dispatch(submitted.repoRoot.trim(), submitted.model)
        : await api.dispatch(voice?.input ?? nativeDispatchInput(submitted, workflowId, operation),
          voice ? { claim: voice.claim, operation } : undefined);
    const outcomeUnknown = voice !== undefined && !(r.ok ? r.id : r.confirmedRefusal === true);
    finishVoiceWrite?.(!outcomeUnknown);
    if (outcomeUnknown) return;
    // An edit is a save first and a launch second, so the two are two calls: the save
    // has landed by the time the dispatch is asked for, and a refused dispatch leaves
    // the modal open over a task whose text is already stored - nothing to lose, and
    // the same button to press again.
    if (r.ok && pinChange) {
      setPinSelection(null);
      setEditingPin(null);
      setPinReset(value => value + 1);
    }
    const launched =
      r.ok && editing && dispatchNow ? await api.dispatchBacklog(editing.id, true) : null;
    // Seed the next dispatch with this repo, once the daemon has accepted it - a repo
    // that was rejected is not one to hand the next task. Shelving counts as much as
    // launching: both are "the repo I'm working in right now", which is the whole
    // question this answers.
    //
    // Only from THIS form, not the editor. Reopening a task shelved last week and
    // saving it is a visit to an old decision, not a statement about what to dispatch
    // next, and letting it move the seed would strand the next task in that repo.
    if (r.ok && !editing && !tourDemo) {
      rememberDispatchRepo(submitted.repoRoot.trim());
    }
    // Clear the draft and close only once the task row exists - the worktree and
    // terminal home are provisioned in the background after this reply, and any
    // failure there surfaces on the task card rather than here. A rejected submit
    // keeps the modal open with the fields intact so you can retry.
    if (!r.ok) fail(editing
      ? `${dispatchNow ? "Could not save task; dispatch was not attempted" : "Could not save task"}: ${r.error ?? "save rejected"}`
      : r.error ?? "dispatch failed", r.fix, false, submitted.repoRoot.trim());
    else if (launched && !launched.ok) {
      if (pinChange && r.task) update({ dependencies: r.task.dependencies.map(dependencyInputOf) });
      fail(`saved, but ${launched.error ?? "could not dispatch"}`, launched.fix, true, submitted.repoRoot.trim());
    }
    else onSubmitted(submitted, pinChange ? r.task : undefined);
  }

  const onOverlayEscape = useCallback((event: KeyboardEvent): boolean => {
    if (!guidedRunning) return false;
    event.preventDefault();
    guidedLeave();
    return true;
  }, [guidedLeave, guidedRunning]);

  const onOverlayKeyDown = useCallback((event: KeyboardEvent): void => {
    // The guided pass refuses modifier chords; Overlay owns the default action.
    guidedKeyRef.current(event);
  }, []);

  const [voiceStreamNotice, setVoiceStreamNotice] = useState<
    | { kind: "ambiguous"; spoken: string; candidates: WorkStreamSummary[]; preview?: string }
    | { kind: "warning"; message: string; preview?: string }
    | null
  >(null);
  const voiceWorkStreamUndo = useRef<{
    preview: string;
    workStreamId: string | null;
    seeded: boolean;
    explicitDefault: boolean;
  } | null>(null);
  const voiceStreamGenRef = useRef(0);
  useEffect(() => () => {
    voiceStreamGenRef.current += 1;
  }, []);
  const hasWorkStreams = Boolean(workStreams);
  useEffect(() => {
    if (hasWorkStreams) return;
    voiceStreamGenRef.current += 1;
    voiceWorkStreamUndo.current = null;
    setVoiceStreamResolving(false);
    setVoiceStreamNotice(null);
  }, [hasWorkStreams]);

  const voiceDraftIdentity = useRef(draft);
  if (!draftsEqual(voiceDraftIdentity.current, draft)) voiceDraftIdentity.current = draft;
  const voiceFill = useVoiceFormAdapter(formClient, {
    id: dispatchForm.id,
    identity: voiceDraftIdentity.current,
    resumed: !isEmptyDispatchDraft(draft, seedRepo),
    ready: !reposLoading && planStorage !== null && !busy,
    fields() {
      const fields = dispatchForm.fields;
      const roots = [...new Set(repos)].filter(root => !draft.extraRepoRoots.includes(root));
      const base = [
        { id: "repository", ...fields.repository, value: roots.includes(draft.repoRoot) ? draft.repoRoot : null,
          options: repoOptionLabels(roots).map(({ repo, name, hint }) => ({ id: repo, label: hint ? `${name} (${hint})` : name })) },
        { id: "intent", ...fields.intent, value: draft.intent },
        { id: "kind", ...fields.kind, value: draft.kind,
          options: offeredKinds.map(id => ({ id, label: TASK_KIND_INFO[id].label })) },
        { id: "labels", ...fields.labels, value: draft.labels },
        { id: "model", ...fields.model, value: `${draft.agent}: ${draft.model || "Default"}` },
        { id: "effort", ...fields.effort, value: draft.effort ? `Selected: ${draft.effort}` : "Inherited" },
      ];
      if (!workStreams) return base;
      const activeStream = draft.workStreamId
        ? (workStreams.streamsById.get(draft.workStreamId) ?? null)
        : null;
      return [
        ...base,
        { id: "work_stream", ...fields.work_stream, value: activeStream?.name ?? "Default" },
      ];
    },
    actions() {
      const actions = [];
      if (primaryButtonRef.current) actions.push(dispatchVoiceAction(primaryOperation, canSubmit(primaryOperation, true)));
      if (shelveButtonRef.current) actions.push(dispatchVoiceAction("backlog", canSubmit("backlog", true)));
      return actions;
    },
    countdownVisible() {
      const bounds = voiceStop.current?.getBoundingClientRect();
      return !!bounds && bounds.width > 0 && bounds.height > 0 && bounds.top >= 0 && bounds.left >= 0 &&
        bounds.bottom <= window.innerHeight && bounds.right <= window.innerWidth;
    },
    close: onClose,
    async submit(action, authorize) {
      if (dispatchForm.acceptsAction(action)) await submit(action.operation, authorize);
    },
    apply(changes, speech, preview, uncertain) {
      const patch: Partial<DispatchDraft> = {};
      const refused: string[] = [];
      const repository = changes.repository;
      if (repository !== undefined) {
        if (speech !== null && draft.repoRoot && !repos.includes(draft.repoRoot)) refused.push("repository");
        else if (typeof repository === "string" && repos.includes(repository) && !draft.extraRepoRoots.includes(repository)) {
          patch.repoRoot = repository;
        } else if (speech === null && repository === null) patch.repoRoot = "";
        else refused.push("repository");
      }
      if (changes.intent !== undefined && !Array.isArray(changes.intent)) patch.intent = changes.intent ?? "";
      if (changes.labels !== undefined && !Array.isArray(changes.labels)) {
        const raw = changes.labels ?? "";
        const accepted = speech === null ? raw : voiceLabelInput(draft.labels, raw, speech);
        if (accepted !== undefined) patch.labels = accepted;
        else refused.push("labels");
      }
      // A rewind can restore a repository and a Kind unavailable at the
      // current root together. Validate against the proposed root below.
      const kind = TASK_KINDS.find(k => k === changes.kind);
      const root = patch.repoRoot ?? draft.repoRoot;
      if (changes.kind !== undefined) {
        if (!kind || !availableTaskKinds.includes(kind) || planStorage === null || !kindAvailable(kind, root) ||
            (!taskKindAllowsBacklog(kind) && draft.dependencies.length > 0) ||
            (TASK_KIND_BEHAVIOR[kind].launch === "pipeline" && draft.extraRepoRoots.length > 0)) {
          refused.push("kind");
        } else if (speech === null && kindUndo.current) {
          const saved = kindUndo.current;
          kindUndo.current = null;
          if ("workflowId" in saved.fields) {
            stashedWorkflowId.current = saved.workflow;
            provisionalWorkflow.current = saved.provisional;
          }
          if ("dependencies" in saved.fields) stashedDependencies.current = saved.dependencies;
          Object.assign(patch, saved.fields, { kind });
        } else if (kind !== draft.kind) {
          if (preview && kindUndo.current?.preview !== preview) {
            const { workflowId, dependencies, agent, agentPinned, model, effort, advisorModel } = draft;
            const crew = voiceCrewUndo.current?.preview === preview ? voiceCrewUndo.current.fields : undefined;
            kindUndo.current = {
              preview, fields: { workflowId, dependencies, agent, agentPinned, model, effort, advisorModel, ...crew },
              workflow: stashedWorkflowId.current, provisional: provisionalWorkflow.current,
              dependencies: stashedDependencies.current,
            };
          }
          Object.assign(patch, kindChanges(kind));
        }
      }
      if (patch.repoRoot && !kindAvailable(patch.kind ?? draft.kind, root)) {
        delete patch.repoRoot;
        refused.push("repository");
      }
      if (speech === null) {
        const undo = voiceCrewUndo.current;
        if (undo && undo.preview === preview) {
          voiceCrewUndo.current = null;
          const { agent, agentPinned, model, effort, advisorModel } = undo.fields;
          if (changes.model !== undefined) {
            patch.agent ??= agent;
            patch.agentPinned ??= agentPinned;
            patch.model ??= model;
            patch.advisorModel ??= advisorModel;
          }
          if (changes.effort !== undefined) patch.effort ??= effort;
        }
      } else if (changes.model !== undefined || changes.effort !== undefined) {
        refused.push(...applySpokenCrew(patch, changes, speech, preview, uncertain ?? []));
      }
      if (workStreams) {
        if (speech === null) {
          // Rollback / rewind: cancel any in-flight async lookup, restore any preview-applied
          // work stream, and clear any ambiguity or warning notice owned by this preview even
          // when the preview created no undo entry.
          voiceStreamGenRef.current += 1;
          setVoiceStreamResolving(false);
          const undo = voiceWorkStreamUndo.current;
          if (undo && undo.preview === preview) {
            voiceWorkStreamUndo.current = null;
            patch.workStreamId = undo.workStreamId;
            patch.workStreamSeeded = undo.seeded;
            patch.workStreamExplicitDefault = undo.explicitDefault;
          }
          setVoiceStreamNotice((current) =>
            current && preview !== undefined && current.preview === preview ? null : current,
          );
        } else if (changes.work_stream !== undefined) {
          const resolveAndApply = (openList: readonly WorkStreamSummary[]): boolean => {
            const res = spokenNonDefaultWorkStream(
              changes.work_stream,
              speech,
              openList,
              workStreams.archivedStreams,
            );
            if (!res) return false;
            switch (res.kind) {
              case "match":
                if (preview && voiceWorkStreamUndo.current?.preview !== preview) {
                  voiceWorkStreamUndo.current = {
                    preview,
                    workStreamId: draft.workStreamId,
                    seeded: Boolean(draft.workStreamSeeded),
                    explicitDefault: Boolean(draft.workStreamExplicitDefault),
                  };
                }
                setVoiceStreamNotice(null);
                patch.workStreamId = res.stream.id;
                patch.workStreamSeeded = false;
                patch.workStreamExplicitDefault = false;
                return true;
              case "ambiguous":
                setVoiceStreamNotice({
                  kind: "ambiguous",
                  spoken: res.spoken,
                  candidates: res.candidates,
                  ...(preview ? { preview } : {}),
                });
                return false;
              case "archived":
                setVoiceStreamNotice({
                  kind: "warning",
                  message: `“${res.stream.name}” is archived - draft unchanged.`,
                  ...(preview ? { preview } : {}),
                });
                return false;
              case "unknown":
                setVoiceStreamNotice({
                  kind: "warning",
                  message: `No open work stream matches “${res.spoken}” - draft unchanged.`,
                  ...(preview ? { preview } : {}),
                });
                return false;
            }
          };

          if (isSpokenWorkStreamDefault(changes.work_stream, speech)) {
            voiceStreamGenRef.current += 1;
            setVoiceStreamResolving(false);
            if (preview && voiceWorkStreamUndo.current?.preview !== preview) {
              voiceWorkStreamUndo.current = {
                preview,
                workStreamId: draft.workStreamId,
                seeded: Boolean(draft.workStreamSeeded),
                explicitDefault: Boolean(draft.workStreamExplicitDefault),
              };
            }
            setVoiceStreamNotice(null);
            patch.workStreamId = null;
            patch.workStreamSeeded = false;
            patch.workStreamExplicitDefault = true;
          } else if (!workStreams.hasMoreOpen && !workStreams.hasMoreArchived) {
            voiceStreamGenRef.current += 1;
            setVoiceStreamResolving(false);
            if (!resolveAndApply(workStreams.openStreams)) refused.push("work_stream");
          } else {
            // Walk remaining open and archived stream pages before finalizing voice selection so
            // off-page open streams resolve accurately and off-page archived names are refused
            // before partial open-stream matching. Hold automatic voice submission until resolved,
            // and capture the pre-preview baseline so rewind restores cleanly after async apply.
            const gen = ++voiceStreamGenRef.current;
            const beforePreview = preview
              ? (voiceWorkStreamUndo.current?.preview === preview
                  ? voiceWorkStreamUndo.current
                  : {
                      preview,
                      workStreamId: draft.workStreamId,
                      seeded: Boolean(draft.workStreamSeeded),
                      explicitDefault: Boolean(draft.workStreamExplicitDefault),
                    })
              : null;
            setVoiceStreamResolving(true);
            refused.push("work_stream");
            void resolveAsyncVoiceWorkStream({
              reference: changes.work_stream,
              speech,
              generation: gen,
              currentGeneration: () => voiceStreamGenRef.current,
              loadAllOpen: workStreams.loadAllOpen,
              loadAllArchived: workStreams.hasMoreArchived ? workStreams.loadAllArchived : undefined,
              archivedStreams: workStreams.archivedStreams,
            }).then((outcome) => {
              if (gen !== voiceStreamGenRef.current) return;
              setVoiceStreamResolving(false);
              if (outcome.status === "stale" || outcome.status === "noop") return;
              if (outcome.status === "apply") {
                if (beforePreview && voiceWorkStreamUndo.current?.preview !== preview) {
                  voiceWorkStreamUndo.current = beforePreview;
                }
                setVoiceStreamNotice(null);
                writeDraft({
                  workStreamId: outcome.workStreamId,
                  workStreamSeeded: false,
                  workStreamExplicitDefault: outcome.workStreamId === null,
                });
                if (!preview) formClient?.edited("work_stream");
              } else {
                setVoiceStreamNotice({
                  ...outcome.notice,
                  ...(preview ? { preview } : {}),
                });
              }
            });
          }
        }
      }
      if (Object.keys(patch).length) writeDraft(patch);
      return refused;
    },
    reveal(fields) {
      if (fields.includes("labels")) setDetailsOpen(true);
    },
  });

  function applySpokenCrew(
    patch: Partial<DispatchDraft>,
    changes: { model?: unknown; effort?: unknown },
    speech: string,
    preview: string | undefined,
    uncertain: readonly string[],
  ): string[] {
    const requested = Object.keys(changes).filter(id => id === "model" || id === "effort");
    const next = { ...draft, ...patch };
    if (TASK_KIND_BEHAVIOR[next.kind].launch !== "harness") return requested;
    const kindAgent = defaults && !next.agentPinned ? taskKindAgent(defaults, next.kind) : next.agent;
    const baseAgent = baseSelectableAgents.includes(kindAgent) ? kindAgent : next.agent;
    const modelAgents = modelCatalog.phase === "loading" ? [] : baseSelectableAgents;
    const selection = changes.model !== undefined
      ? spokenDispatchModel(changes.model, speech, baseAgent, modelAgents, resolveModels) : undefined;
    if (changes.model !== undefined && !selection) return requested;
    if (uncertain.includes("model") || uncertain.includes("effort")) return requested;

    const agent = selection?.agent ?? baseAgent;
    const model = selection?.model ?? (agent === next.agent ? next.model : "");
    const effectiveModel = defaults ? launchModelFor(defaults, agent, next.kind, model || null, null) : model || null;
    const previousEffort = agent === next.agent ? next.effort : "";
    const effort = changes.effort !== undefined
      ? spokenDispatchEffort(changes.effort, speech, agent, effectiveModel, resolveModels) : previousEffort;
    // Apply an explicitly requested pair together. Also keep a prior effort pin
    // when a model-only correction would make it invalid on the same harness.
    if (effort === undefined) return requested;
    if (effort && !dispatchVoiceEfforts(agent, effectiveModel, resolveModels).includes(effort)) return ["model"];
    if (preview && voiceCrewUndo.current?.preview !== preview) {
      const { agent, agentPinned, model, effort, advisorModel } = draft;
      voiceCrewUndo.current = { preview, fields: { agent, agentPinned, model, effort, advisorModel } };
    }
    const agentPinned = next.agentPinned || Boolean(selection?.model && model !== next.model) || agent !== baseAgent;
    Object.assign(patch, overridesForAgent(agent), { agent, agentPinned, model, effort });
    return [];
  }

  function selectModelOrEffort(field: "model" | "effort", patch: Pick<Partial<DispatchDraft>, "model" | "effort">) {
    editVoiceCrew(field);
    let nextPatch: Partial<DispatchDraft> = patch;
    if (field === "model" && scoped && draft.effort) {
      const nextModel = defaults
        ? launchModelFor(defaults, draft.agent, draft.kind, patch.model || null, null)
        : patch.model || null;
      const nextEfforts = modelCatalog.catalogs[draft.agent]?.choices.find((choice) => choice.id === nextModel)?.launchEfforts ?? [];
      if (!nextEfforts.some((level) => level === draft.effort)) {
        nextPatch = { ...patch, effort: "" };
      }
    }
    // A pending voice Kind change may still land. It cannot clear a newer
    // manual override by making the draft follow a different harness default.
    update(voiceFill?.status === "processing" ? { ...nextPatch, agentPinned: true } : nextPatch);
  }

  const uncertain = (id: string) => voiceFill?.unsure.includes(id) || undefined;
  const dispatchedRepoNote = dispatchRepoNote({
    value: draft.repoRoot,
    repos,
    loading: reposLoading,
    unavailable: reposUnavailable,
  });
  // Under the preview the clone row replaces phase 1's GitHub note, and the first-run card its
  // empty note. Off, both notes are as they were.
  const repoNote = (firstRunCard && dispatchedRepoNote === "empty") || (repoFieldClone.shown && dispatchedRepoNote === "github")
    ? null : dispatchedRepoNote;
  // The brief - repo, title, task - is shared by both modes but arranged differently:
  // Single leads repo-then-task with the title folded into Backlog details, Ensemble puts
  // repo and title side by side above the shared composer. One JSX definition each, so the
  // two arrangements cannot drift apart in behavior.
  const repoField = (
    <label data-voice-unsure={uncertain("repository")} className={`field${guidedDimUnless("repo")}`}>
      <span className="field-label">
        Repo{" "}
        {/* The question rides in the field's own hint slot, which is the one place on this
            field a question can go. Below the input is where `RepoCombobox` portals its list,
            so a question drawn there would be covered by the answers to it; above the input
            would insert a row and move every field under it, and a pass that reflows the form
            it is about to hand over is the one thing this interaction promises not to do.
            Same slot, same line, a different sentence while the question stands. */}
        {guidedStep?.id === "repo" ? (
          <span className="dispatch-guided-ask">
            {guidedStep.question} <kbd>↑↓</kbd> <kbd>↵</kbd> <kbd>⇥</kbd>
          </span>
        ) : (
          <span className="field-hint">
            {reposLoading
              ? "indexing workspace…"
              : reposUnavailable
                ? "workspace index unavailable - type a path"
                : repos.length === 0
                  ? "0 repos found"
                  : `${repos.length} repo${repos.length === 1 ? "" : "s"} found - type to filter`}
          </span>
        )}
      </span>
      <RepoCombobox
        repos={repos}
        value={draft.repoRoot}
        inputRef={repoInputRef}
        onChange={(v) => { formClient?.edited("repository"); update({ repoRoot: v }); }}
        // Taking a row from the list ANSWERS the Repo question, by the rule the other three
        // steps already keep: a question answered through its own control moves the pass on,
        // rather than leaving it parked over a form that has already moved. Inert unless that
        // question is the live one.
        onPick={() => answerGuidedRepo()}
        // And dismissing the list ENDS the pass, on the press the dialog never sees.
        onEscape={() => guidedRepoEscaped()}
        // Under the clone preview the list gains an On GitHub group under On this machine, on
        // this field alone: attached repositories and every other combobox stay as they were.
        remote={repoGitHubGroupOn ? { cloneFolder: githubCloneFolder } : undefined}
      />
      {/* The door closes the form first, as "Fix in Setup" does. The daemon's refusal of a
          non-checkout stays the backstop for anything this note does not catch. */}
      {repoNote && (
        <span className="dispatch-wait-note dispatch-repo-note">
          <span aria-hidden>⚠</span>
          <span>
            {repoNote === "github"
              ? "That is a GitHub repository. Mission Control dispatches into a checkout on this machine."
              : "No repositories on this machine yet."}
            {onOpenRepositorySetup && (
              <>
                {" "}
                <Tooltip label="Open Settings, Setup, at the indexed repository directories">
                  <button
                    type="button"
                    className="settings-link"
                    disabled={busy || ensembleLaunch.launching}
                    onClick={() => {
                      if (busy || ensembleLaunch.launching) return;
                      onClose();
                      onOpenRepositorySetup();
                    }}
                  >
                    Set up repositories
                  </button>
                </Tooltip>
              </>
            )}
          </span>
        </span>
      )}
      {/* Attached secondary repos. The primary above stays exactly what it was - its own
          combobox, its own value - rather than becoming the first of a list of chips: it
          is the session's working directory and the task's repo everywhere else in the
          app, and demoting it to "chip one" would make the one field every single-repo
          dispatch fills in a different control for the sake of a case most tasks never
          reach. The chips are strictly additive, and absent entirely for a harness that
          cannot be granted write access beyond its cwd. */}
      {repoChipsShown && (
        // Dimmed and inert while the Repo QUESTION is up, even though the field around them is
        // the one thing on the form that is lit. The question is which repo this task is for,
        // and multi-repo is a form control the pass has no opinion about: left live under a lit
        // field it reads as part of the question, and clicking it puts the caret in a second
        // combobox the pass cannot see, where ↵ answers nothing and the operator is stuck in a
        // question they cannot finish. They come back the moment the pass hands over. The other
        // three steps need no rule here - the whole field is dim for them.
        <AttachedRepoChips
          className={guidedStep?.id === "repo" ? "dispatch-guided-dim" : ""}
          primary={draft.repoRoot}
          attached={draft.extraRepoRoots}
          repos={repos}
          canAttach={multiRepoOffered}
          onChange={(extraRepoRoots) => update({ extraRepoRoots })}
        />
      )}
      {draft.extraRepoRoots.length > 0 && multiRepoOffered && (
        <span className="field-hint">
          One session, one worktree per repo. Each repo you change gets its own pull request.
        </span>
      )}
      {/* Refused rather than silently dropped, which is what the equivalent workflow gate
          above this form does and for the same reason: sending the dispatch minus the repos
          the operator attached would launch a session that quietly does less than they
          asked for. The submit is blocked; this sentence says why. */}
      {multiRepoBlocked && (
        <span className="dispatch-workflow-warning">
          {draft.agent} cannot be given write access beyond one repo. Detach the{" "}
          {draft.extraRepoRoots.length === 1 ? "attached repo" : "attached repos"} or choose
          a harness that can.
        </span>
      )}
      {collidingRepo !== null && (
        <span className="dispatch-workflow-warning">
          <RepositoryName path={collidingRepo} /> is named twice. Detach it, or point the Repo
          field at a different repo.
        </span>
      )}
    </label>
  );

  const titleField = (
    <label className="field">
      <span className="field-label">
        Title{" "}
        <span className="field-hint">
          {/* "optional" is a promise about a field you are yet to fill in. On a task
              that already has a title, the useful half of that sentence is what the
              title will go on to name. */}
          {editing
            ? "names the session / card"
            : ensembleMode
              ? "optional - names the run"
              : "optional - names the session / card"}
        </span>
      </span>
      <input
        className="field-input"
        placeholder={
          editing ? "clear it to re-derive one from the task" : "summarized from the task if left blank"
        }
        value={draft.title}
        onChange={(e) => update({ title: e.target.value })}
      />
    </label>
  );

  const taskField = (
    <label data-voice-unsure={uncertain("intent")} ref={tourInputRef} className={`field${guidedDim}`}>
      <span className="field-label">
        {draft.kind === "chat" && !editing ? "What would you like to talk about?" : "Task"}{" "}
        <span className="field-hint">
          {ensembleMode
            ? "every candidate gets this brief - drop or paste images to attach"
            : "drop or paste images to attach them"}
        </span>
      </span>
      <div className="drop-zone" {...(guidedRunning ? {} : drop.dropProps)}>
        <textarea
          ref={intentRef}
          className="field-input field-textarea"
          placeholder={
            draft.kind === "chat" && !editing
              ? "Start the conversation"
              : "What should this agent do?"
          }
          required
          rows={5}
          value={draft.intent}
          onChange={(e) => { formClient?.edited("intent"); update({ intent: e.target.value }); }}
          onPaste={drop.onPaste}
        />
        <AttachmentStrip attachments={draft.attachments} onRemove={drop.remove} />
        {drop.dropping && <div className="drop-veil">Drop images to attach</div>}
      </div>
    </label>
  );

  // What the collapsed Backlog details row says. It names every field it hides, set or
  // not, so nothing carried by the draft can hide behind the fold silently.
  const dependencyCount = draft.dependencies.length;
  const backlogSummary = [
    draft.priority ? PRIORITY_LABELS[draft.priority] : "no priority",
    labels.length > 0 ? labels.join(", ") : "no labels",
    draft.title.trim() ? "titled" : "title summarized",
    ...(backlogCompatible
      ? [
          draft.enabled ? "autopilot on" : "autopilot off",
          ...(dependenciesAllowed
            ? [dependencyCount > 0
              ? `${dependencyCount} ${dependencyCount === 1 ? "dependency" : "dependencies"}`
              : "no dependencies"]
            : []),
        ]
      : []),
  ].join(" · ");

  /** Dependency choices not already picked, for the add control's grouped options. */
  const unselectedDependencies = (
    group: "backlog" | "session",
  ): Array<[string, { input: TaskDependencyInput; label: string }]> =>
    [...dependencyByKey.entries()].filter(
      ([key, option]) =>
        option.group === group &&
        !draft.dependencies.some((dependency) => dependencyKey(dependency) === key),
    );

  return (
    <>
    <Overlay
      id={OVERLAY_IDS.dispatch}
      onClose={onClose}
      // Ensemble alone widens the dialog: a candidate lane holds four controls on one
      // line at 760 and clips at Single's width.
      className={`modal dispatch-modal${ensembleMode ? " dispatch-modal-ensemble" : ""}${
        guidedRunning ? " dispatch-modal-guided" : ""
      }`}
      role="dialog"
      ariaLabel={editing ? "Edit a backlog task" : "Dispatch an agent"}
      surfaceRef={tourSurfaceRef}
      onEscape={onOverlayEscape}
      onKeyDown={onOverlayKeyDown}
      // Sealed while a submit is in flight, all four dismiss routes at once. A modal
      // dismissed mid-save unmounts the only thing that can report the answer, so a
      // refusal - a repo that no longer resolves, a task the autopilot just started -
      // lands on nothing and reads as a save that worked.
      closable={!busy}
    >
      <header className="modal-head">
        <h2>{editing ? "Edit backlog task" : "Dispatch an agent"}</h2>
        {/* The launch mode lives at dialog level, not among the fields: choosing Single or
            Ensemble reshapes the whole form below it. Only a fresh dispatch has the choice -
            an existing backlog Task cannot be turned into an Ensemble, and the tour drives a
            fixed form - so the toggle rides with the callback that moves between the two
            halves of one, and is absent wherever there is nowhere to move to. */}
        {onLaunchModeChange && (
          <DispatchModeToggle mode={launchMode} onChange={onLaunchModeChange} />
        )}
        {/* The preference, beside the launch mode and for its reason: both are properties of
            the dialog rather than fields in it. Turning it ON starts a pass here and now -
            arming one for the NEXT opening is a switch that appears to do nothing, which is
            a switch nobody flips twice.
            Offered exactly where that is true, off the SAME predicate the pass itself reads,
            so the two cannot drift: absent on an edit, whose answers already exist, absent in
            Ensemble, which replaces Crew and After work outright, and absent during the tour,
            whose draft is server-owned down to the harness - a switch offering to ask about
            controls that are not on screen, or that it cannot change, is the inert switch that
            sentence is about, and the tour's WAS one until the mode became a union.
            Settings is the durable home for it either way (phase 3). */}
        {guidedOfferable && (
          <GuidedToggle
            on={guided}
            onChange={(next) => {
              setGuided(next);
              setHighlight(null);
              // Asked about the value being written, not the one being replaced.
              setPass(guidedAppliesWith(next) ? startGuidedPass() : endGuidedPass(pass));
            }}
          />
        )}
        <Tooltip
          label={
            busy
              ? "Waiting for the dispatch to land"
              : guidedRunning
                ? "Close without dispatching"
                : "Close without dispatching (Escape)"
          }
        >
          <button className="icon-btn" aria-label="Close" onClick={onClose} disabled={busy}>
            <Icon icon={X} size="md" />
          </button>
        </Tooltip>
      </header>

      {guidedRunning && (
        <GuidedRail
          pass={pass}
          answers={guidedAnswers}
          onJump={(id) => {
            setPass(jumpToGuidedStep(pass, id));
            setHighlight(null);
          }}
        />
      )}

      {voiceFill && (
        <div className="dispatch-voice" role="status" aria-label="Voice form fill" aria-atomic="true">
          <strong>{voiceFill.status === "manual" ? "Voice fill stopped" : voiceFill.status === "processing" ? "Filling draft…" : "Voice fill active"}</strong>
          {voiceFill.resumed && <span>Resumed your draft.</span>}
          {voiceFill.finalOnly && <span>Final speech only.</span>}
          {voiceFill.status === "manual" && <span>Finish manually.</span>}
          {!draft.voiceWrite && !voiceFill.submission && voiceFill.status !== "manual" && <span>Submit manually or say “send it”.</span>}
          {voiceFill.model && <small>{voiceFill.model}</small>}
          {voiceFill.unsure.length > 0 && <span className="dispatch-voice-warning">Check {voiceFill.unsure.map(id =>
            ({ repository: "Repo", labels: "Labels", intent: "Task", kind: "Kind", model: "Model", effort: "Effort", work_stream: "Work stream" })[id]).join(", ")}.</span>}
        </div>
      )}
      {voiceFill?.submission && (
        <VoiceFormSubmission target="Dispatch" value={voiceFill.submission} stopRef={voiceStop} stop={() => formClient?.stop()} />
      )}
      {workStreams && voiceStreamNotice?.kind === "ambiguous" && (
        <VoiceWorkStreamAmbiguityCard
          spoken={voiceStreamNotice.spoken}
          candidates={voiceStreamNotice.candidates}
          onSelectStream={(candidate) => {
            voiceStreamGenRef.current += 1;
            voiceWorkStreamUndo.current = null;
            setVoiceStreamResolving(false);
            formClient?.edited("work_stream");
            setVoiceStreamNotice(null);
            update({
              workStreamId: candidate.id,
              workStreamSeeded: false,
              workStreamExplicitDefault: false,
            });
          }}
          onSelectDefault={() => {
            voiceStreamGenRef.current += 1;
            voiceWorkStreamUndo.current = null;
            setVoiceStreamResolving(false);
            formClient?.edited("work_stream");
            setVoiceStreamNotice(null);
            update({
              workStreamId: null,
              workStreamSeeded: false,
              workStreamExplicitDefault: true,
            });
          }}
          onCancel={() => setVoiceStreamNotice(null)}
        />
      )}
      {workStreams && voiceStreamNotice?.kind === "warning" && (
        <div className="alert-inline ws-voice-warn" role="status">
          <span>{voiceStreamNotice.message}</span>
        </div>
      )}
      {draft.voiceWrite?.status === "unknown" && (
        <p className="dispatch-error" role="alert">
          Dispatch could not be confirmed. Check Fleet and Backlog before clearing this draft.
        </p>
      )}
      <div className="modal-bleed dispatch-body">
        {editing?.scheduleId && (
          <div className="rm-provenance-note">
            <span className="rm-provenance-text">
              <Icon icon={Clock} size="sm" /> Scheduled by a recurring mission
              {editing.scheduledFor != null
                ? ` for ${formatScheduledFor(editing.scheduledFor)}`
                : ""}
              . This origin is immutable and is not changed by saving.
              {/* Two provenances, and no longer a contradiction. This used to say "(conflict)"
                  because the only way a task could carry both was a bug - a schedule created
                  it, and a sweep somehow claimed it too. Now a scheduled task can be filed
                  upstream on purpose, so the second line is where it came to be, not evidence
                  that something went wrong.

                  Read from `taskLink`, the same value the block below draws, rather than from
                  `editing.source` directly: a scheduled task pushed in this opening gets its
                  link from the route's own reply, and `editing.source` does not catch up until
                  the `task_upsert` frame lands. Sourced separately, the two banners disagree
                  about the same fact for as long as that takes. */}
              {taskLink && " This task is also linked to an external item below."}
            </span>
            <Tooltip label="Open this task's recurring mission and its run history">
              <button
                className="btn"
                type="button"
                onClick={() =>
                  onOpenSchedule?.(
                    editing.scheduleId!,
                    editing.scheduleOccurrenceId ?? undefined,
                    editing.scheduledFor ?? undefined,
                  )
                }
              >
                Open schedule / history
              </button>
            </Tooltip>
          </div>
        )}
        {/* Beside the schedule's provenance rather than among the fields, because it is the
            same kind of fact: where this task stands in relation to something outside the
            form. Edit-only - a task that does not exist yet cannot be filed anywhere. */}
        {editing && (
          <PushToSourceBlock
            link={taskLink}
            parent={taskParent}
            sources={taskSources}
            /* The STORED repo, never `draft.repoRoot`: the daemon compares a source against
               the row it holds, so filtering on an unsaved edit would offer sources for a repo
               this task is not based on yet - and the push would be refused with a sentence
               about a mismatch the operator cannot see. */
            repoRoot={editing.repoRoot}
            selectedSourceId={push?.sourceId ?? null}
            onSelectSource={(id) =>
              setPushState({ ...(push ?? freshPushState(editing.id)), sourceId: id })
            }
            onPush={() => void pushToSource()}
            pushing={pending === "push"}
            dirty={editDirty}
            error={push?.error ?? null}
            outcomeUnknown={push?.outcomeUnknown ?? false}
          />
        )}
        {editing && editing.status === "backlog" && editing.sourceClose && (
          <div
            className={`backlog-delete-callout ${editing.sourceClose.status === "failed" ? "is-error" : "is-warn"}`}
            role="status"
          >
            <div className="backlog-delete-callout-body">
              <strong>
                {editing.sourceClose.status === "in_progress"
                  ? "Closing upstream source item…"
                  : editing.sourceClose.status === "unknown"
                    ? "Source close outcome unknown"
                    : "Source close did not finish"}
              </strong>
              <span>
                {editing.sourceClose.status === "in_progress"
                  ? `Waiting for ${editing.sourceClose.externalId} to settle before deleting this task.`
                  : (editing.sourceClose.lastError ??
                    editing.sourceClose.lastDetail ??
                    `Could not finish closing ${editing.sourceClose.externalId}.`)}
              </span>
            </div>
            {editing.sourceClose.status !== "in_progress" && (
              <Tooltip label="Open recovery options to retry, finish deleting locally, or keep the task">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setDeleteConfirmOpen(true)}
                >
                  Finish or retry…
                </button>
              </Tooltip>
            )}
          </div>
        )}
        {/* The brief leads: repo and task are the dispatch, everything below them is a
            default you occasionally override. When `work-streams` is on, Repository and Work
            stream sit in a paired two-column grid (View 07 Option A, shared by Single and
            Ensemble; the 4-step Guided pass stays unchanged). */}
        {workStreams ? (
          <>
            <div className="dm-grid">
              {repoField}
              <div
                data-voice-unsure={uncertain("work_stream")}
                className={`field ws-dispatch-field${guidedDim}`}
              >
                <span className="field-label">Work stream</span>
                <WorkStreamCombobox
                  mode="select"
                  ariaLabel="Work stream"
                  value={draft.workStreamId}
                  openStreams={workStreams.openStreams}
                  streamsById={workStreams.streamsById}
                  totals={workStreams.totals}
                  hasMoreOpen={workStreams.hasMoreOpen}
                  loadingMoreOpen={workStreams.loadingMoreOpen}
                  openLoadError={workStreams.openLoadError}
                  disabled={busy}
                  onLoadMoreOpen={workStreams.onLoadMoreOpen}
                  onCreatingChange={setWorkStreamCreating}
                  onChange={(nextId) => {
                    voiceStreamGenRef.current += 1;
                    voiceWorkStreamUndo.current = null;
                    setVoiceStreamResolving(false);
                    formClient?.edited("work_stream");
                    setVoiceStreamNotice(null);
                    update({
                      workStreamId: nextId,
                      workStreamSeeded: false,
                      workStreamExplicitDefault: nextId === null,
                    });
                  }}
                />
                {unresolvedFilterBlocked && workStreams.unresolvedFilter && (
                  <div className="alert-inline ws-unresolved-dispatch" role="alert">
                    <span>
                      {workStreams.unresolvedFilter.error
                        ? "Active stream filter failed to load. Retry or choose a destination stream before dispatching."
                        : "Loading active work stream filter… Wait or choose a destination stream explicitly."}
                    </span>
                    {workStreams.unresolvedFilter.error && (
                      <Tooltip label="Retry loading the active work stream filter">
                        <button
                          type="button"
                          className="link-btn"
                          disabled={busy}
                          onClick={workStreams.unresolvedFilter.onRetry}
                        >
                          Retry
                        </button>
                      </Tooltip>
                    )}
                  </div>
                )}
                {!editing && draft.workStreamSeeded && draft.workStreamId && (
                  <span className="ws-seed-hint">
                    <span>Preselected from fleet filter</span>
                    <Tooltip label="Clear the preselected stream back to Default">
                      <button
                        type="button"
                        className="link-btn"
                        disabled={busy}
                        onClick={() => {
                          voiceStreamGenRef.current += 1;
                          voiceWorkStreamUndo.current = null;
                          setVoiceStreamResolving(false);
                          formClient?.edited("work_stream");
                          setVoiceStreamNotice(null);
                          update({
                            workStreamId: null,
                            workStreamSeeded: false,
                            workStreamExplicitDefault: true,
                          });
                        }}
                      >
                        Reset to Default
                      </button>
                    </Tooltip>
                  </span>
                )}
              </div>
            </div>
            {ensembleMode && titleField}
          </>
        ) : ensembleMode ? (
          <div className="field-row dispatch-brief">
            {repoField}
            {titleField}
          </div>
        ) : (
          repoField
        )}
        {/* The Repo field's own clone row, directly under the field it belongs to and ahead of the
            first-run card. Like the card, a sibling of the Repo `<label>`, never inside it. */}
        <RepoFieldCloneRow
          clone={repoFieldClone}
          // Part of the Repo field: lit with it at the Repo question, dimmed with it at the others.
          className={guidedDimUnless("repo")}
          disabled={busy}
          onUseCheckout={(path) => { formClient?.edited("repository"); update({ repoRoot: path }); }}
          onOpenSetup={(code) => { onClose(); openSetupFor(code); }}
        />
        {/* A sibling of the Repo `<label>`, never inside it: a label names its control from its
            own text, and the card's fields would rewrite the Repo field's accessible name. */}
        <DispatchFirstRunCard
          repoCount={firstRunRepoCount}
          onOpenSetup={(code) => { onClose(); openSetupFor(code); }}
          onHandBack={(job) => {
            update({ repoRoot: job.destination });
            // The Repo question is answered by the checkout that just landed: Guided resumes at Kind.
            answerGuidedRepo();
          }}
        />

        {taskField}
        {!ensembleMode && !tourDemo && isGrillFirstTaskKind(draft.kind) && (
          <GrillFirstBar
            kind={draft.kind}
            choice={draft.grillFirst}
            fallback={grillFirstKinds ? grillFirstKinds.includes(draft.kind) : grillFirstKinds}
            editing={editing !== null}
            className={guidedDim}
            onChange={(grillFirst) => update({ grillFirst })}
          />
        )}

        {!ensembleMode && (
        <>
        {/* The crew: which agent, doing what kind of work, on which model at which effort -
            one compact row instead of four full-width ones. Overrides read as values (a
            named model instead of "Default"), so no per-field "overriding" hint is needed. */}
        <div className="field dispatch-crew-field">
          <span className={`field-label${guidedDim}`}>Crew</span>
          <div className="dispatch-crew">
            {/* The cell exists so the guided pass's list can hang off the field WITHOUT
                being inside its `<label>`. A `<label>` names the control it wraps from its
                own text content, so a list rendered in there would rewrite the Agent
                select's accessible name to the whole question - and a click on the list's
                own chrome would be forwarded to the select and pop the native dropdown
                under it. Always rendered, so the grid's items do not change shape when a
                pass starts. */}
            <div className={`dispatch-crew-cell${guidedAnchor("harness")}`}>
              <label className={`field${guidedDimUnless("harness")}`} htmlFor={agentSelectId}>
                <span className="field-label">Agent</span>
                <Tooltip label={AGENT_FIELD_TIP}>
                  <span
                    className="agent-accent-select"
                    style={{ ["--agent-accent" as string]: AGENT_IDENTITY[draft.agent].accent }}
                  >
                    <select
                      id={agentSelectId}
                      className="field-input"
                      value={draft.agent}
                      disabled={!usesHarness && !managedPipeline}
                      // Switching harness drops model and effort overrides with it: neither
                      // selection is portable across harnesses. Back to the defaults, which are
                      // per-agent and always right for the harness now chosen.
                      onChange={(e) => {
                        const agent = e.target.value as AgentType;
                        // Chosen by hand, so a later kind switch must not move it back to
                        // that kind's default underneath the operator - the same rule After
                        // work follows with its stash. Set before the pass takes the value,
                        // because the pass's own commit is this same choice by another route.
                        // While the pass is asking this question, using the control it is
                        // about answers it - the same write, and the pass moves on.
                        if (guidedTakeValue("harness", agent)) return;
                        editVoiceCrew();
                        update({ agent, agentPinned: true, ...overridesForAgent(agent) });
                      }}
                    >
                    {/* Driven off the union, so a harness that exists cannot be one the
                        operator has no way to pick: a hand-written pair of options is a
                        list that goes stale silently, with the new agent dispatchable
                        everywhere except the modal that dispatches. */}
                      {factoryBlocked && <option value={draft.agent} disabled>{AGENT_IDENTITY[draft.agent].label} (unavailable)</option>}
                      {selectableAgents.map((a) => (
                        <option key={a} value={a}>
                          {AGENT_IDENTITY[a].label}
                        </option>
                      ))}
                    </select>
                  </span>
                </Tooltip>
              </label>
              {guidedPickerFor("harness", AGENT_FIELD_TIP)}
            </div>
            <div
              ref={tourKindRef}
              className={`dispatch-crew-cell${guidedAnchor("kind")}`}
              role="group"
              aria-label="Task type selection"
            >
              <label data-voice-unsure={uncertain("kind")} className={`field${guidedDimUnless("kind")}`}>
                <span className="field-label">Kind</span>
                <Tooltip label={KIND_FIELD_TIP}>
                  <select
                    className="field-input"
                    value={draft.kind}
                    disabled={planStorage === null}
                    onChange={(e) => {
                      const kind = e.target.value as TaskKind;
                      if (guidedTakeValue("kind", kind)) return;
                      selectKind(kind);
                    }}
                  >
                    {/* Driven off the tuple for the reason the harness select above it is:
                        a hand-written pair goes stale silently, and the array's order is
                        the order every surface that offers the choice lists it in. */}
                    {offeredKinds.map((k) => (
                      <option
                        key={k}
                        value={k}
                        disabled={
                          (!availableTaskKinds.includes(k) || !kindAvailable(k)) &&
                          k !== draft.kind
                        }
                      >
                        {TASK_KIND_INFO[k].label}
                      </option>
                    ))}
                  </select>
                </Tooltip>
              </label>
              {guidedPickerFor("kind", KIND_FIELD_TIP)}
            </div>
            <label data-voice-unsure={uncertain("model")} className={`field${guidedDim}`}>
              <span className="field-label">Model</span>
              <Tooltip label={tourDemo
                ? "The model this tour launches with"
                : managedPipeline
                  ? "The Engineer host uses this harness's configured default; Conductor owns downstream model selection"
                  : "Pin the model this task's agent launches with, overriding the harness default"}>
                <select
                  className="field-input"
                  value={draft.model}
                  disabled={!usesHarness || Boolean(tourDemo)}
                  onChange={(e) => selectModelOrEffort("model", { model: e.target.value })}
                >
                  {tourDemo ? (
                    <option value={draft.model}>{draft.model}</option>
                  ) : (
                    <>
                      <option value="">
                        {defaultModelOptionLabel(draft.agent, draft.kind, defaults, resolveModels)}
                      </option>
                      {/* Keep a shelved task's pinned model visible even if it left the catalog. */}
                      <ModelCatalogOptions catalog={resolveModels(draft.agent, draft.model)} />
                    </>
                  )}
                </select>
              </Tooltip>
            </label>
            <label data-voice-unsure={uncertain("effort")} className={`field${guidedDim}`}>
              <span className="field-label">Effort</span>
              <Tooltip label={managedPipeline
                ? "The Engineer host uses this harness's configured default; Conductor owns downstream effort selection"
                : "How much reasoning effort this task's agent spends, overriding the harness default"}>
                <select
                  className="field-input"
                  value={draft.effort}
                  disabled={!usesHarness}
                  onChange={(e) => selectModelOrEffort("effort", { effort: e.target.value as ThinkingLevel | "" })}
                  aria-label={`Effort for dispatched ${AGENT_IDENTITY[draft.agent].label} session`}
                >
                <option value="">
                  {defaultEffortOptionLabel(
                    draft.agent,
                    draft.kind,
                    launchModel,
                    defaults,
                  )}
                </option>
                  {launchEfforts.map((level) => (
                    <option key={level} value={level}>
                      {level}
                    </option>
                  ))}
                </select>
              </Tooltip>
            </label>
          </div>
          {/* The advisor is a harness setting chosen per model, not a task field, so the form
              only says which one this launch will get - resolved against the model the
              launch will actually run on, the same rule the daemon applies. */}
          {usesHarness && advisorSpec && defaults && (
            <DispatchAdvisorLine
              agent={draft.agent}
              resolution={resolveLaunchAdvisor(
                defaults,
                draft.agent,
                launchModelFor(defaults, draft.agent, draft.kind, draft.model || null, null),
                draft.advisorModel || null,
              )}
              model={launchModelFor(defaults, draft.agent, draft.kind, draft.model || null, null)}
              className={guidedDim}
              onUseSettings={() => update({ advisorModel: "" })}
            />
          )}
          <span className={`field-hint dispatch-crew-hint${guidedDim}`}>
            {usesHarness
              ? "Defaults come from this kind's row on Settings → Models, then from Settings → Harnesses. Switching agent resets the model and effort overrides."
              : draft.kind === "pipeline"
                ? <PipelineDispatchConstraint runtime={pipelineLaunchRuntime} />
                : kindBehavior.constraint}
          </span>
          {usesHarness && <ModelCatalogNotice agent={draft.agent} />}
          {tourDemo && error && <p className="dispatch-error" role="alert">{error.message}</p>}
          {kindUnavailable && (
            <span className={`dispatch-workflow-warning${guidedDim}`}>
              This kind is available only when conductor is enabled for the selected repository.
            </span>
          )}
        </div>

        {/* Advanced: settings most tasks leave alone, offered for every kind. The Persona is
            the one every kind shares; a plan adds where it saves. The tour's fixed dispatcher
            sends the repository and nothing else, so it offers none of them. */}
        {!tourDemo && (
          <div className="dispatch-more-wrap">
            <Tooltip label={advancedOpen
              ? "Collapse advanced task settings"
              : draft.kind === "plan"
                ? `Choose this task's Persona${voiceNames ? ", call sign" : ""} and where it saves its plan`
                : voiceNames
                  ? "Choose a Persona and a call sign for this task's agent"
                  : "Choose a Persona for this task's agent"}>
              <button
                type="button"
                className={`dispatch-more${advancedOpen ? " open" : ""}${guidedDim}`}
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((open) => !open)}
              >
                <span className="dispatch-more-title">Advanced</span>
                {!advancedOpen && (
                  <span className="dispatch-more-summary">
                    {dispatchPersonaSummary(personas, draft.kind, draft.personaId)}
                    {voiceNames && draftCallSign(draft) && ` · Call sign: ${draftCallSign(draft)}`}
                    {draft.kind === "plan" && ` · Plan storage: ${(draft.planStorage ?? planStorage) === "local" ? "Local plan store" : "Repository"}`}
                  </span>
                )}
                <span className="dispatch-more-chev" aria-hidden>
                  <Icon icon={advancedOpen ? ChevronUp : ChevronDown} size="sm" />
                </span>
              </button>
            </Tooltip>
            {advancedOpen && (
              <div className={`dispatch-more-body${guidedDim}`}>
                <DispatchPersonaField
                  personas={personas}
                  kind={draft.kind}
                  personaId={draft.personaId}
                  onChange={(personaId) => update({ personaId })}
                />
                {/* Behind the voice preview. A task keeps a name it was given while the field
                    is hidden; the draft carries it and an unchanged save does not send it. */}
                {voiceNames && (
                  <SpokenNameField
                    label="Call sign"
                    value={draft.callSign}
                    onChange={(callSign) => update({ callSign })}
                    roster={callSignRoster}
                    placeholder="Leave blank to get one automatically"
                  />
                )}
                {draft.kind === "plan" && (
                <label className="field">
                  <span className="field-label">Plan storage</span>
                  <Tooltip label="Choose where this task saves its plan. The global default is resolved when saved; existing plan artifacts keep their storage.">
                    <select aria-label="Plan storage" className="field-input" value={draft.planStorage ?? "__default"} disabled={planStorage === null}
                      onChange={(event) => {
                        const storage = event.target.value === "__default" ? null : event.target.value as "repository" | "local";
                        const rows = workflowConfig?.kindWorkflowDefaults ?? {};
                        const builtins = workflowConfig?.builtinDefaults ?? BUILTIN_WORKFLOW_DEFAULTS.v1;
                        // A plan filed under the other engine's default sits on that one, and stays there.
                        const followed = followedDefaults(draft.workflowId ?? null, engineOf(draft.workflowId), "plan", rows, builtins, draft.planStorage ?? planStorage ?? "repository");
                        // Saving without a choice lands on this engine's default. A workflow of the other one,
                        // picked in this form, needs its own local or repository version named.
                        const unchosen = editing?.kind === "plan" ? savedPlanDefaults : builtins;
                        update({ planStorage: storage,
                          ...(followed ? { workflowId: followed.localPlan === unchosen?.localPlan
                            ? undefined
                            : kindAfterWork("plan", rows, followed, storage ?? planStorage ?? "repository") } : {}) });
                      }}>
                      <option value="__default">Use global default - {planStorage === null ? "loading…" : planStorage === "local" ? "Local plan store" : "Repository"}</option>
                      <option value="local">Local plan store</option>
                      <option value="repository">Repository</option>
                    </select>
                  </Tooltip>
                  <span className="field-hint">{editing ? `Pinned storage: ${editing.planPolicy?.storage === "local" ? "Local plan store" : "Repository"}. ` : ""}
                    {(draft.planStorage ?? planStorage) === "local" ? "Retained outside Git; validates without a plan PR." : "Published through the repository PR workflow."}
                  </span>
                </label>
                )}
              </div>
            )}
          </div>
        )}
        {/* The completion handoff is a first-class dispatch choice, not backlog metadata:
            it changes what happens after the agent finishes rather than how the task is
            ranked. The rail shape makes that sequence legible without turning one select
            into another full-width card. */}
        {/* The lit/dim class goes on the rail rather than on the control inside it: an
            `opacity` on an ancestor cannot be undone by a descendant, and this whole block -
            mark, control and consequence - is what the After work question is about. The rail
            is also the pass's anchor, and already `position: relative`; the question hangs
            off it rather than off the `<label>` inside it, for the reason the crew cells
            above exist. An absolutely-positioned child takes no grid track. */}
        <div
          ref={tourAfterWorkRef}
          className={`dispatch-workflow${selectedWorkflowId ? " armed" : ""}${guidedDimUnless(
            "afterWork",
          )}${guidedAnchor("afterWork")}`}
        >
          <span className="dispatch-workflow-mark" aria-hidden>
            <Icon icon={Workflow} size="md" />
          </span>
          <label className="dispatch-workflow-control">
            <span className="field-label">After work</span>
            <Tooltip label={selectedWorkflowId && !needsForeman ? V2_AFTER_WORK_TIP : AFTER_WORK_FIELD_TIP}>
              <select
                className="field-input"
                disabled={!usesHarness || afterWorkLocked}
                value={
                  draft.workflowId === undefined
                    ? "__default"
                    : draft.workflowId ?? "__none"
                }
                onChange={(event) => {
                  const value = event.target.value;
                  if (guidedTakeValue("afterWork", value)) return;
                  // Chosen by hand, so a later kind switch must not hand back what scout
                  // put aside and revert this underneath the operator.
                  stashedWorkflowId.current = NO_STASH;
                  provisionalWorkflow.current = null;
                  update({
                    workflowId:
                      value === "__default"
                        ? editing && draft.kind !== "plan"
                          ? defaultWorkflowId
                          : undefined
                        : value === "__none"
                          ? null
                          : value,
                  });
                }}
              >
                {(!editing || draft.workflowId === undefined) && (
                  <option value="__default">
                    {workflowConfig === null
                      ? "Dispatch default — loading…"
                      : defaultWorkflowId
                      ? defaultWorkflow
                        ? `Dispatch default — ${workflowOptionLabel(defaultWorkflow)}`
                        : "Dispatch default — unavailable workflow"
                      : "Dispatch default — none"}
                  </option>
                )}
                <option value="__none">None — finish without a Workflow</option>
                {publishedWorkflows.map((workflow) => (
                  <option key={workflow.id} value={workflow.id}>
                    {workflowOptionLabel(workflow)}
                  </option>
                ))}
                {draft.workflowId
                  && !publishedWorkflows.some((workflow) => workflow.id === draft.workflowId)
                  && (
                    <option value={draft.workflowId}>
                      Unavailable Workflow
                    </option>
                  )}
              </select>
            </Tooltip>
          </label>
          <span className="dispatch-workflow-state">
            <Icon icon={ArrowRight} size="sm" />
            {needsForeman ? "Foreman complete" : selectedWorkflowId ? "Submits its work" : "No handoff"}
          </span>
          {/* The one question that says something the others do not have to: the row it
              opens on was moved by the answer before it, and a preselection nobody
              explained reads as the form having lost the operator's place.
              Named per kind rather than said generically, because the sentence is only
              worth reading if it names the kind the operator just chose - "a scout has no
              diff" answers "why did this move?" where "this kind has no diff" restates it.
              Opens UPWARD - this rail is the last field before the fold and the footer, and
              a list of every published Workflow hung below it leaves the panel entirely. */}
          {guidedPickerFor("afterWork", AFTER_WORK_FIELD_TIP, {
            hint: TASK_KIND_INFO[draft.kind].afterWorkHint ?? (hasReviewableDiff(draft.kind)
              ? null
              : `A ${TASK_KIND_INFO[draft.kind].label} has no diff, so None is preselected.`),
            place: "above",
          })}
        </div>
        {afterWorkLocked && (
          <span className={`field-hint${guidedDim}`}>{CHAT_WORKFLOW_REFUSAL}</span>
        )}
        {selectedWorkflowBlocked && (
          <span className={`dispatch-workflow-warning${guidedDim}`}>
            {!foremanEnabled
              ? backlogCompatible
                ? "You can add this task to the backlog, but turn on Foreman before dispatching it, or choose None."
                : "Turn on Foreman before dispatching this chat, or choose None."
              : backlogCompatible
                ? `You can add this task to the backlog, but ${AGENT_IDENTITY[draft.agent].label} cannot detect the completion boundary; choose another agent or None before dispatching.`
                : `${AGENT_IDENTITY[draft.agent].label} cannot detect the completion boundary; choose another agent or None before dispatching this chat.`}
          </span>
        )}
        </>
        )}

        {/* Backlog details: the fields that rank, label, name and gate the task. Folded
            behind a summary that names every field it hides - set or not - so nothing the
            draft carries can hide silently. Opens in place: dispatch stays one screen. */}
        {!ensembleMode && (
          <div className="dispatch-more-wrap">
            <Tooltip
              label={
                detailsOpen
                  ? `Collapse the ${backlogCompatible ? "backlog" : "task"} details`
                  : backlogCompatible
                    ? "Priority, labels, title, backlog autopilot and dependencies"
                    : "Priority, labels and title"
              }
            >
              <button
                type="button"
                className={`dispatch-more${detailsOpen ? " open" : ""}${guidedDim}`}
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((open) => !open)}
              >
                <span className="dispatch-more-title">
                  {backlogCompatible ? "Backlog details" : "Task details"}
                </span>
                {!detailsOpen && <span className="dispatch-more-summary">{backlogSummary}</span>}
                <span className="dispatch-more-chev" aria-hidden>
                  <Icon icon={detailsOpen ? ChevronUp : ChevronDown} size="sm" />
                </span>
              </button>
            </Tooltip>
            {/* A collapsed fold must retain the revision editor that owns the staged preview. */}
            {(detailsOpen || editingPin !== null) && (
              <div className={`dispatch-more-body${guidedDim}`} hidden={!detailsOpen}>
                <div className="field-row">
                  <label className="field">
                    <span className="field-label">
                      Priority <span className="field-hint">optional</span>
                    </span>
                    <Tooltip label="How this task is ranked in the backlog - a task carries one only if you choose it">
                      <select
                        className="field-input"
                        value={draft.priority}
                        onChange={(e) => update({ priority: e.target.value as TaskPriority | "" })}
                      >
                      {/* The empty option is first and is the default: a task carries a priority
                          only because someone chose one, never because the form defaulted it. */}
                        <option value="">none</option>
                        {TASK_PRIORITIES.map((p) => (
                          <option key={p} value={p}>
                            {PRIORITY_LABELS[p]}
                          </option>
                        ))}
                      </select>
                    </Tooltip>
                  </label>
                  <label className="field" data-voice-unsure={uncertain("labels")}>
                    <span className="field-label">
                      Labels <span className="field-hint">optional - comma separated</span>
                    </span>
                    <input
                      className="field-input"
                      placeholder="e.g. bug, infra"
                      value={draft.labels}
                      onChange={(e) => { formClient?.edited("labels"); update({ labels: e.target.value }); }}
                    />
                    {/* Previews what will actually be stored - deduped, trimmed and capped by
                        the same function the server applies - so a trailing comma or a repeat
                        is visibly a no-op rather than a surprise on the card. Rendered INSIDE
                        this field rather than under the row, or it would sit beneath the
                        priority select and read as that control's output. */}
                    {labels.length > 0 && (
                      <span className="dispatch-label-preview">
                        <LabelChips labels={labels} />
                        {labels.length >= MAX_LABELS && (
                          <span className="field-hint">{MAX_LABELS} maximum</span>
                        )}
                      </span>
                    )}
                  </label>
                </div>

                {titleField}

                {backlogCompatible && (
                  <div className={`dispatch-autopilot${draft.enabled ? "" : " is-off"}`}>
                    <span className="dispatch-autopilot-copy">
                      <span className="field-label">Allow backlog autopilot</span>
                      <span className="field-hint">
                        {draft.enabled
                          ? "Foreman may schedule this task from the backlog."
                          : "This task stays parked until you dispatch it or turn this back on."}
                      </span>
                    </span>
                    <ScheduleSwitch
                      enabled={draft.enabled}
                      taskTitle={draft.title.trim() || "this backlog task"}
                      ariaLabel="Allow backlog autopilot to schedule this task"
                      onChange={(enabled) => update({ enabled })}
                    />
                  </div>
                )}

                {dependenciesAllowed && <div className="field">
                  <span className="field-label">
                    Dependencies{" "}
                    <span className="field-hint">{draft.dependencies.some((dependency) => dependency.type === "plan") ? "exact plan publication and code merges" : "each waits for its merged PR unless set to Stack"}</span>
                  </span>
                  {/* Chips plus one grouped add control, instead of an always-tall native
                      multi-select: each chip names its target and removes with one click,
                      and the picker only offers what is not already chosen. */}
                  {hasPlanPins && <div className="field-hint">
                    Pinned plan inputs:
                    {editing?.planInputs?.map((input, inputIndex) => <div key={`${input.repoKey}:${input.planId}:${input.revision}`}>
                      <Tooltip label={`Open pinned plan revision ${input.revision} in a new tab`}>
                        <a href={managedPlanPreview(input.planId, input.revision)} target="_blank" rel="noreferrer">
                          {planRequirementsResult?.requirements.find(requirement => requirement.input.planId === input.planId && requirement.input.revision === input.revision)?.title ?? input.planId} revision {input.revision}
                        </a>
                      </Tooltip>{" · "}{input.files.join(", ")}
                      {editing && <PinnedPlanChange key={pinReset} task={editing} input={input}
                        disabled={busy || (editingPin !== null && editingPin !== inputIndex) || JSON.stringify(draft.dependencies) !== JSON.stringify(editing.dependencies.map(dependencyInputOf))}
                        onPending={setPinPreviewPending}
                        onEditing={open => setEditingPin(open ? inputIndex : null)}
                        onChange={selection => { setPinSelection(selection); if (selection) update({}); }} />}
                    </div>)}
                  </div>}
                  <div className="dep-chips">
                    {draft.dependencies.map((dependency) => {
                      const key = dependencyKey(dependency);
                      const label = dependencyByKey.get(key)?.label ?? "unavailable";
                      const reason = removalReason(key);
                      const stackable = isStackable(dependency);
                      const mode = dependency.type === "task" || dependency.type === "session" ? dependency.mode : undefined;
                      const shown = mode ?? stackingDefault;
                      return (
                        <span key={key} className="dep-entry">
                          <span className="dep-chip">
                            {label}
                            {stackable && dependency.type === "task" && (
                              <span className="dep-mode" role="group" aria-label={`When to start after ${label}`}>
                                {(["stack", "merge"] as const).map((option) => (
                                  <Tooltip
                                    key={option}
                                    label={option === "stack"
                                      ? "Start as soon as this has an open pull request, and open this task's pull request against its branch"
                                      : "Start once this task's pull request has merged"}
                                  >
                                    <button
                                      type="button"
                                      className={`dep-mode-opt${shown === option ? " is-on" : ""}${shown === option && mode === undefined ? " is-inherited" : ""}`}
                                      aria-pressed={shown === option}
                                      disabled={dependencyEditsBlocked}
                                      onClick={() =>
                                        updateDependencies(draft.dependencies.map((candidate) =>
                                          dependencyKey(candidate) === key && candidate.type === "task"
                                            ? { ...candidate, mode: option }
                                            : candidate))
                                      }
                                    >
                                      {option === "stack" ? "Stack" : "After merge"}
                                    </button>
                                  </Tooltip>
                                ))}
                                {mode === undefined && <span className="dep-mode-default">default</span>}
                              </span>
                            )}
                            <Tooltip label={reason ?? "Remove this dependency"}>
                              <button
                                type="button"
                                className="dep-chip-x"
                                aria-label={`Remove dependency: ${label}`}
                                disabled={Boolean(reason)}
                                onClick={() =>
                                  updateDependencies(
                                    draft.dependencies.filter(
                                      (candidate) => dependencyKey(candidate) !== key,
                                    ),
                                  )
                                }
                              >
                                <Icon icon={X} size="xs" />
                              </button>
                            </Tooltip>
                          </span>
                          {reason && <span className="field-hint dep-requirement">{reason}</span>}
                        </span>
                      );
                    })}
                    <Tooltip label="Tasks that must finish before this one may be dispatched">
                      <select
                        className="dep-add"
                        value=""
                        aria-label="Add dependency"
                        disabled={dependencyEditsBlocked}
                        onChange={(event) => {
                          const option = dependencyByKey.get(event.target.value);
                          if (option) {
                            updateDependencies([...draft.dependencies, option.input]);
                          }
                        }}
                      >
                        <option value="">+ Add dependency</option>
                        {unselectedDependencies("backlog").length > 0 && (
                          <optgroup label="Backlog tasks">
                            {unselectedDependencies("backlog").map(([key, option]) => (
                              <option key={key} value={key}>{option.label}</option>
                            ))}
                          </optgroup>
                        )}
                        {unselectedDependencies("session").length > 0 && (
                          <optgroup label="Active sessions">
                            {unselectedDependencies("session").map(([key, option]) => (
                              <option key={key} value={key}>{option.label}</option>
                            ))}
                          </optgroup>
                        )}
                      </select>
                    </Tooltip>
                  </div>
                  <span className="field-hint">
                    Sessions without observable hooks cannot be selected.
                  </span>
                  {stackEdge && !selectedDependenciesUnmet && <span className="field-hint">{stackEdgeLabel(stackEdge)}</span>}
                  {selectedDependenciesUnmet && (
                    <span className="dispatch-wait-note">
                      <Icon icon={Clock} size="sm" /> Waits for {unmetDependencyCount}{" "}
                      {unmetDependencyCount === 1 ? "dependency" : "dependencies"} - it{" "}
                      {editing ? "stays in" : "lands in"} the backlog {draft.dependencies.some((dependency) => dependency.type === "plan") ? "until its exact plan publications and code merges are ready." : draft.dependencies.some((dependency) => isStackable(dependency) && (dependency.mode ?? stackingDefault) === "stack") ? "and dispatches when their PRs merge, or sooner on a Stack dependency once its PR is open and every other dependency has merged." : "and dispatches when their PRs merge."}
                    </span>
                  )}
                </div>}
              </div>
            )}
          </div>
        )}

        {/* Narrowed on the mode rather than on "are all four Ensemble inputs present", which
            is the same question only as long as nobody forgets one. */}
        {mode.kind === "ensemble" && (
          <EnsembleDispatch
            ensemble={mode.ensemble}
            onEnsembleChange={mode.onEnsembleChange}
            personas={mode.personas}
            workflowSummaries={workflowSummaries}
            launch={ensembleLaunch}
            workStream={
              workStreams
                ? draft.workStreamId
                  ? (() => {
                      const s = workStreams.streamsById.get(draft.workStreamId);
                      return s ? { name: s.name, color: s.color } : "default";
                    })()
                  : "default"
                : undefined
            }
          />
        )}

        {/* What the MACHINE says about tooling this dispatch would inherit from `~/.claude`.
            Last in the body, so it is the final thing read before the buttons - and a note,
            never a gate: the footer below is untouched by it, because a stalled agent is a
            cost the operator may knowingly accept while a blocked Workflow is a task the
            daemon would have to refuse. Absent entirely on a machine no check recognises.
            Every check that warns has a Setup row carrying its remedy, so the note ends in a
            door to that row rather than a sentence naming a settings path the operator then
            has to find; it closes the form first, and the draft survives the close. */}
        {envWarnings.map((check) => (
          <p className="dispatch-wait-note dispatch-env-note" key={check.id}>
            <Icon icon={AlertTriangle} size="sm" />
            <span>
              <strong>{check.label}:</strong> {check.warning}
              {check.detail && <span className="dispatch-env-detail">{check.detail}</span>}
              {onOpenEnvironmentFix && (
                <>
                {" "}
                <Tooltip label={`Open Settings, Setup, at the ${check.label} row`}>
                  <button
                    type="button"
                    className="settings-link dispatch-env-fix"
                    aria-label={`Fix ${check.label} in Setup`}
                    // Leaving mid-dispatch or mid-Ensemble-launch would unmount the form
                    // before it can report the outcome, so the link waits for either.
                    disabled={busy || ensembleLaunch.launching}
                    onClick={() => {
                      if (busy || ensembleLaunch.launching) return;
                      onClose();
                      onOpenEnvironmentFix(check.id);
                    }}
                  >
                    Fix in Setup
                  </button>
                </Tooltip>
                </>
              )}
            </span>
          </p>
        ))}

        {/* What the operator's OWN configuration will send, for every attached repository
            in manifest order - not only the primary. Live config, because nothing has
            happened yet, and read-only: one editor, in Settings, is the point. Renders
            nothing at all when no attached checkout has a rule, so a dispatch that was
            never going to carry one looks exactly as it did before this feature existed. */}
        <StandingInstructionsNote
          repoRoots={[draft.repoRoot.trim(), ...attachedRepoRoots(draft)].filter(Boolean)}
          agent={draft.agent}
          storedRuntime={defaults?.sessionRuntime?.[draft.agent]}
          personaId={draftPersonaId(draft)}
          kind={draft.kind}
          pipelineRuntime={draft.kind === "pipeline" ? pipelineLaunchRuntime : null}
        />

        {/* Agent setup for a repository that has not run it (`docs/repo-setup.md`): a note, never a
            gate. Start files a SEPARATE task, so nothing here reads or writes this form's fields
            or its Submit. Following a receipt's Open link closes the form, which keeps its draft,
            unless a dispatch is mid-flight and would lose its outcome. */}
        <RepoSetupNote
          repoRoots={[draft.repoRoot.trim(), ...attachedRepoRoots(draft)].filter(Boolean)}
          onNavigate={() => {
            if (busy || ensembleLaunch.launching) return;
            onClose();
          }}
        />

        {/* The refusal, and - when the daemon named one - the screen that clears it. The door
            is a control rather than a sentence naming a settings path, because the operator is
            standing in a modal and the grant is three navigations away; and it closes the form
            first, since the destination is a full page this dialog would otherwise sit over.
            The draft survives that close, so coming back finds the launch exactly as typed. */}
        {/* With the trusted-folders preview on, a refusal for a repository Live delivery is not
            granted in gets the trust card in place of the door: the grant is made here and the
            operator stays on the launch they typed. Trusting clears a refusal that saved
            nothing, so the next press dispatches; a saved task is left to launch from the
            backlog. The machine-wide Live delivery switch keeps its door to Settings. */}
        {/* The autopilot hold, offered before submit. Here rather than under the autopilot
            switch it is about: that switch lives in the Backlog details fold, which is usually
            collapsed, and a card folded away is no offer. Deliberately not keyed by the
            repository: trusting the first of several missing repositories moves this same card
            to the next, so keyboard focus stays on it instead of being handed off as if the card
            had left. It leaves once Foreman's allowlist re-reads and covers them all, and a
            Live-delivery refusal card for the same draft already writes the same grants. */}
        {autopilotTrustMissing && !(error && repoTrustCardShown) && (
          <DispatchTrustCard
            repoRoot={autopilotTrustMissing[0]!}
            offer={resolvedTrustDraft?.offers.get(autopilotTrustMissing[0]!)}
            reason={backlogTrustNoticeText(autopilotTrustMissing)}
            missingCount={autopilotTrustMissing.length}
            returnFocusTo={shelveButtonRef}
            fallbackFocusTo={intentRef}
            onTrusted={() => {}}
          />
        )}
        {!tourDemo && error && repoTrustCardShown && error.repoRoot && (
          <DispatchTrustCard
            repoRoot={error.repoRoot}
            offerRefreshKey={repos.join("\n")}
            reason={`${error.message}.`}
            returnFocusTo={primaryButtonRef}
            fallbackFocusTo={intentRef}
            onTrusted={() => {
              // Only while the refusal this write answered is still the one shown. Dispatch stays
              // available while the write is in flight, so a newer submit may already have
              // replaced it, and a late answer must not erase that newer outcome.
              const answered = error;
              setError((current) => current !== answered ? current
                : answered.saved
                  ? { message: "Trusted. The saved task can launch from the backlog.", fix: null, saved: true, tone: "notice", repoRoot: null }
                  : null);
            }}
          />
        )}
        {!tourDemo && error && !repoTrustCardShown && (
          <p
            className={error.tone === "notice" ? "dispatch-notice" : "dispatch-error"}
            role={error.tone === "notice" ? "status" : undefined}
          >
            {error.message}
            {errorFix && onOpenLaunchFix && (
              <>
                {". "}
                <Tooltip label={WORKFLOW_LAUNCH_FIX_DOORS[errorFix].tooltip}>
                  <button
                    type="button"
                    className="settings-link"
                    onClick={() => {
                      onClose();
                      onOpenLaunchFix(errorFix);
                    }}
                  >
                    {WORKFLOW_LAUNCH_FIX_DOORS[errorFix].label}
                  </button>
                </Tooltip>
              </>
            )}
          </p>
        )}
      </div>

      <footer className={`modal-foot${guidedDim}`}>
        {voiceNames && advancedOpen && !ensembleMode && !tourDemo && validateSpokenName(draft.callSign, callSignRoster).length > 0 && (
          <span className="voice-name-warning">Warning only</span>
        )}
        {/* Leading edge, ahead of the verbs that keep the task, because it is the one action
            here that destroys something - and edit-only, because a new dispatch has no row
            behind it to delete. Ghost-danger rather than filled: it must be findable without
            competing with the primary, which is the same weight the Sitrep's Delete carries. */}
        {editing && (
          <DeleteButton
              // The same pair the Sitrep's Delete wears, and the same pair every other
              // destructive control in the app wears (ReportPanel, WorkflowRuns,
              // WorkflowLibrary, ActionBar): one class for the danger tone, none for the
              // frame. Deleting a backlog task should look like itself wherever it is
              // offered, so this deliberately does not get a bespoke weight for this footer.
              className="btn btn-danger-ghost"
              tooltip="Delete this task from the backlog"
              onClick={() => void remove()}
              disabled={busy}
            >
              {pending === "delete" ? "Deleting…" : "Delete"}
          </DeleteButton>
        )}
        {/* Ensemble launches immediately and owns its own member backlog wave, so "Add to
            backlog" makes no sense there; its Review/Launch control owns the primary slot. */}
        {!tourDemo && !ensembleMode && backlogCompatible && (
          <Tooltip
            label={
              draftGap ? DISPATCH_DRAFT_GAP_REASON[draftGap]
                : pinPreviewRequired ? pinPreviewHint
                : cloneReadiness.kind === "blocked" ? cloneReadiness.reason
                : cloneReadiness.kind === "ready" ? "Clone this repository from GitHub, then file the task against the checkout"
                : editing ? "Keep it in the backlog" : "Shelve it without launching an agent"
            }
          >
            <button
              ref={shelveButtonRef}
              className="btn btn-ghost"
              onClick={() => void submit("backlog")}
              disabled={!canSubmit("backlog")}
            >
            {editing
              ? pending === "shelve"
                ? "Saving…"
                : cloneReadiness.kind === "none" ? "Save" : CLONE_OPERATION_LABELS.save
              : pending === "shelve"
                ? "Shelving…"
                : cloneReadiness.kind === "none" ? dispatchOperations.backlog.label : CLONE_OPERATION_LABELS.backlog}
            </button>
          </Tooltip>
        )}
        <Tooltip label={editing ? "Undo these edits" : "Reset the form"}>
          <button
            className="btn btn-ghost"
            onClick={mode.kind === "ensemble" ? mode.onEnsembleClear : clearDraft}
            disabled={
              busy || draft.voiceWrite?.status === "pending" ||
              (ensembleMode ? false : editing ? !editDirty : !draft.voiceWrite && isEmptyDispatchDraft(draft, seedRepo))
            }
          >
            {editing ? "Revert" : "Clear"}
          </button>
        </Tooltip>
        <span className="actions-spacer" />
        <Tooltip label="Close without dispatching (Escape)">
          <button className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
        </Tooltip>
        {ensembleMode && cloneReadiness.kind !== "none" ? (
          // A GitHub name in the Repo field: Review launch clones first, then reviews the plan
          // against the checkout it landed in. Launch is the same second press it always is.
          <Tooltip label={cloneReadiness.kind === "blocked" ? cloneReadiness.reason
            : "Clone this repository from GitHub, then review the launch plan in the checkout (⌘/Ctrl+Enter)"}>
            <button
              type="button"
              data-dialog-default
              className="btn btn-primary"
              disabled={cloneReadiness.kind !== "ready" || repoFieldClone.starting || !draft.intent.trim() || drop.uploading}
              onClick={() => void repoFieldClone.start("review")}
            >
              {repoFieldClone.starting || (repoFieldClone.job !== null && repoFieldClone.job.state !== "done" && cloneReadiness.kind === "blocked")
                ? "Cloning…" : CLONE_OPERATION_LABELS.review}
            </button>
          </Tooltip>
        ) : ensembleMode ? (
          // The Ensemble two-step lives in the primary slot: Review until the plan
          // verifies, then a Reviewed chip beside Launch. One action row, like Single.
          <EnsembleLaunchControls launch={ensembleLaunch} />
        ) : (
          <Tooltip
            label={
              draftGap ? DISPATCH_DRAFT_GAP_REASON[draftGap]
                : pinPreviewRequired ? pinPreviewHint : selectedDependenciesUnmet
                ? "Dependencies must complete first; schedule this in the backlog"
                : selectedWorkflowBlocked
                  ? "Resolve the after-work Workflow requirement before dispatching"
                : cloneReadiness.kind === "blocked" ? cloneReadiness.reason
                : cloneReadiness.kind === "ready"
                  ? "Clone this repository from GitHub, then launch the agent in the checkout (⌘/Ctrl+Enter)"
                : "Provision a worktree and launch the agent now (⌘/Ctrl+Enter)"
            }
          >
            <button
              ref={setPrimaryButton}
              data-dialog-default
              className={`btn btn-primary${selectedDependenciesUnmet && !editing ? " btn-wait" : ""}`}
              onClick={() => void submit(primaryOperation)}
              disabled={!canSubmit(primaryOperation)}
            >
            {pending === "dispatch"
              ? "Dispatching…"
              : drop.uploading
                ? "Uploading…"
                : selectedDependenciesUnmet && editing ? "Waiting for dependencies"
                : repoFieldClone.starting || cloneReadiness.kind === "blocked" && repoFieldClone.job !== null && repoFieldClone.job.state !== "done"
                  ? "Cloning…"
                : cloneReadiness.kind === "none" ? dispatchOperations[primaryOperation].label : CLONE_OPERATION_LABELS[primaryOperation]}
            </button>
          </Tooltip>
        )}
      </footer>
    </Overlay>
    {deleteConfirmOpen && editing && taskLink && (
      <BacklogDeleteModal
        task={editing.source ? editing : { ...editing, source: taskLink }}
        onDeleted={() => {
          setDeleteConfirmOpen(false);
          (onDeleted ?? onClose)();
        }}
        onClose={() => setDeleteConfirmOpen(false)}
      />
    )}
    </>
  );
}

/**
 * The short form of an external id beside `sibling`: "#12" for a GitHub "owner/repo#12" in the
 * same repo as the sibling, and the id as it is otherwise ("other/repo#12", "MC-14").
 */
function shortSourceId(externalId: string, sibling: string): string {
  const hash = externalId.lastIndexOf("#");
  if (hash < 0) return externalId;
  return sibling.slice(0, sibling.lastIndexOf("#")) === externalId.slice(0, hash)
    ? externalId.slice(hash)
    : externalId;
}

/**
 * Where a backlog task meets the world outside Mission Control: the item it is linked to, or
 * the one action that creates one.
 *
 * Two things share this spot because they are two readings of one fact - `Task.source`, which
 * until now was persisted, swept into, and rendered nowhere. A task that arrived from a source
 * shows its link here with no fetch and no click; a task that was written here offers to
 * become such an item. The states are exclusive by construction rather than by CSS, and the
 * order below is the priority: a linked task is never also offered the button, because the
 * daemon would refuse the second push and the operator should not have to learn that by
 * pressing it.
 *
 * Deliberately pure and exported: it renders from props alone, so
 * `test/backlog-edit-render.test.ts` can put it in each of its states without a daemon, and a
 * later surface that wants to show a task's source (a board card, a Sitrep row) reuses this
 * rendering rather than inventing a second one that drifts.
 *
 * The wording of the linked state names no tracker, and that is not vagueness - `Task.source`
 * is also what a JIRA sweep writes, and this block is the first place any of them is drawn.
 * The external id it prints ("acme/demo-repo#123", "MC-14") already says which world it came
 * from, and says it truthfully for a kind that cannot receive pushes at all.
 */
export function PushToSourceBlock({
  link,
  parent = null,
  sources,
  repoRoot,
  selectedSourceId = null,
  onSelectSource,
  onPush,
  pushing = false,
  dirty = false,
  error = null,
  outcomeUnknown = false,
}: {
  /** The item this task is linked to - stored on the row, or minted by a push in this opening. */
  link: TaskSourceRef | null;
  /**
   * The item `link` is a sub-issue of, as the source last reported it. Display only: shown
   * beside the link, and never a dependency.
   */
  parent?: TaskSourceRef | null;
  /**
   * The configured sources, or null while the read is out - AND if it never landed.
   *
   * Those two really are the same state here. "We could not ask the daemon" and "you have no
   * source for this repo" are different sentences, and only the second one is safe to print:
   * a failed read that rendered the Settings hint would tell an operator to go and configure a
   * source they may already have.
   */
  sources: TaskSourceInstance[] | null;
  /** The task's STORED repo, which is the value the daemon compares a source against. */
  repoRoot: string;
  /** Which eligible source the operator picked. Null takes the first. */
  selectedSourceId?: string | null;
  onSelectSource?: (id: string) => void;
  onPush?: () => void;
  /** A push is in flight. Folded into the modal's `busy`, which seals every dismiss route. */
  pushing?: boolean;
  /** The form holds unsaved edits, so the item would carry text the daemon does not have. */
  dirty?: boolean;
  /** The daemon's own refusal, rendered verbatim. */
  error?: string | null;
  /** The 504: the item MAY exist, so the action is withdrawn rather than offered again. */
  outcomeUnknown?: boolean;
}): React.JSX.Element | null {
  if (link) {
    return (
      <div className="rm-provenance-note source-provenance-note">
        <span className="rm-provenance-text">
          <Icon icon={ArrowUpRight} size="sm" /> Filed upstream as{" "}
          {link.url ? (
            <Tooltip label={`Open ${link.externalId} in a new tab`}>
              <a
                className="source-provenance-link"
                href={link.url}
                target="_blank"
                rel="noreferrer"
              >
                {link.externalId}
              </a>
            </Tooltip>
          ) : (
            /* A kind with no URL for its items. The id is still the whole identity, so it is
               shown as text rather than as a link to nowhere. */
            <strong>{link.externalId}</strong>
          )}
          .
          {parent && (
            <>
              {" "}Sub-issue of{" "}
              {parent.url ? (
                <Tooltip label={`Open ${parent.externalId} in a new tab`}>
                  <a className="source-provenance-link" href={parent.url} target="_blank" rel="noreferrer">
                    {shortSourceId(parent.externalId, link.externalId)}
                  </a>
                </Tooltip>
              ) : (
                <strong>{shortSourceId(parent.externalId, link.externalId)}</strong>
              )}
              .
            </>
          )}
          {" "}This task stays in the backlog, and that source will not file it back as a new one.
        </span>
      </div>
    );
  }
  // Nothing at all until the read lands: a button that appears a beat after the form does is
  // a button the operator's cursor is already moving past.
  if (sources === null) return null;

  const eligible = eligiblePushSources(sources, repoRoot);
  if (eligible.length === 0) {
    return (
      // A muted line rather than the banner the other two states wear, deliberately: this is
      // the state EVERY task is in on a machine with no GitHub source configured, and a
      // bordered box at the top of every editor would be permanent chrome advertising a
      // feature nobody here uses. Said at all, because the reason the action is missing is
      // something the operator can fix in about a minute - and an action that appears on some
      // tasks and not others, with no explanation, reads as a bug.
      <p className="source-provenance-hint">
        <Icon icon={ArrowUpRight} size="sm" /> To create a GitHub issue from this task, add a GitHub
        Issues task source for this repo in Settings.
      </p>
    );
  }

  const selected = eligible.find((s) => s.id === selectedSourceId) ?? eligible[0];
  if (!selected) return null;
  const name = sourceName(selected);
  // An unknown outcome always carries the daemon's own sentence; the fallback exists so that
  // withdrawing the button is never unexplained, which would read as the action vanishing.
  const failure =
    error ??
    (outcomeUnknown
      ? "the push did not report back - the issue may already exist; check GitHub before retrying"
      : null);
  return (
    <div className="rm-provenance-note source-provenance-note">
      <span className="rm-provenance-text">
        {/* "any labels" rather than "the labels": a source with an empty filter is a valid
            source, and it files an issue carrying none. The sentence has to be true of both.
            The source's name is quoted because it is an arbitrary string in the middle of a
            sentence - unquoted, "any labels mission-control bugs filters on" reads as prose
            that has lost a word. */}
        <Icon icon={ArrowUpRight} size="sm" /> Not filed in an external tracker. The issue carries this
        task's saved title and text, plus any labels &ldquo;{name}&rdquo; filters on.
        {failure && (
          // The refusal wears `dispatch-error` as well as its own layout class, so the two
          // refusals this form can print - a failed save at the foot of the body, a failed push
          // here - are the same red by construction rather than by two rules agreeing.
          <span
            className={
              outcomeUnknown
                ? "source-provenance-warn"
                : "dispatch-error source-provenance-error"
            }
          >
            <Icon icon={outcomeUnknown ? AlertTriangle : X} size="sm" /> {failure}
          </span>
        )}
      </span>
      {/* One source needs no picker - a select of one is a control that cannot be used. */}
      {eligible.length > 1 && (
        <Tooltip label="Which configured source files the issue - they may point at different repositories or sweep different labels">
          <select
            className="field-input source-provenance-pick"
            aria-label="GitHub issue source"
            value={selected.id}
            onChange={(e) => onSelectSource?.(e.target.value)}
            disabled={pushing}
          >
            {eligible.map((s) => (
              <option key={s.id} value={s.id}>
                {sourceName(s)}
              </option>
            ))}
          </select>
        </Tooltip>
      )}
      {/* Withdrawn, not merely disabled, when the outcome is unknown. A disabled button is a
          promise that something will re-enable it; here the correct next move is to go and
          look at GitHub, and pressing this again is the one thing that could file a duplicate.
          A refusal is the opposite case - nothing was published, so the button stays live. */}
      {!outcomeUnknown && (
        <Tooltip
          label={
            dirty
              ? "Save your changes first - the issue carries the task's saved title and intent"
              : `File this task as a GitHub issue through "${name}" - it carries the task's title, its text, and any labels that source filters on`
          }
        >
          <button className="btn" type="button" onClick={onPush} disabled={pushing || dirty}>
            {pushing ? "Creating issue…" : "Create GitHub issue"}
          </button>
        </Tooltip>
      )}
    </div>
  );
}
