import { workflowCommandName, workflowEngineOf } from "@shared/workflow.ts";
import { v2NeverBlocksNote } from "./v2-command-note.ts";
import { useWorkflowCommandSlots } from "./useWorkflowCommandSlots.ts";
import type {
  PersonaView,
  SessionAction,
  SessionActionCompletionKind,
  WorkflowCheckSlot,
  WorkflowDefinition,
  WorkflowDiagnostic,
  WorkflowJudgeRepairPolicy,
  WorkflowDraftGraph,
  WorkflowMissingPrAction,
  WorkflowResumptionPolicy,
} from "@shared/workflow.ts";
import { WORKFLOW_MCP_AUTHORING_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { WORKFLOW_STAGE_LEDGER_FLAG_ID, WORKFLOW_INBOX_CARDS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { canAuthorStageException } from "@shared/workflow-stage-exceptions.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import {
  CODERABBIT_COMMAND_STATUS_NOTE,
  DEFAULT_WORKFLOW_JUDGE_REPAIR_POLICY,
  WORKFLOW_LIMITS,
  WORKFLOW_EVIDENCE_READINESS_POLICIES,
  WORKFLOW_JUDGE_EXHAUSTION_ACTIONS,
  personaChoiceLabel,
  personaChoicesForDisplay,
  sessionActionChoiceLabel,
  sessionActionChoicesForDisplay,
  sessionActionCompletionLabel,
  withNodeExecutionOverride,
} from "@shared/workflow.ts";
import type { LlmProviderView } from "@shared/types.ts";
import { useEffect, useId, useState } from "react";
import { NodeExecutionEditor } from "./NodeExecutionEditor.tsx";
import { NodeReviewPolicyEditor } from "./NodeReviewPolicyEditor.tsx";
import { personaNodeRouting } from "./node-execution.ts";
import { nodeLabel } from "@shared/workflow-stages.ts";
import { missionRouteHash } from "./useWorkflowRoute.ts";
import { INSPECTOR_COMPLETION_REQUIREMENT } from "./pipeline-bits.tsx";

/**
 * What the rail says about the action a node names: the skill it needs and the proof it
 * waits for. Both are facts the runtime enforces, so the panel states them rather than
 * leaving an operator to open the library to find out what the node will do.
 */
function selectedActionSummary(
  sessionActionId: string,
  sessionActions: readonly SessionAction[],
): string {
  const action = sessionActions.find((candidate) => candidate.id === sessionActionId);
  if (!action) return "This session action no longer exists, so this node cannot be published.";
  return [
    action.requiredSkillId
      ? `Requires the ${action.requiredSkillId} skill.`
      : "Requires no skill.",
    // Derived from the capability table rather than from a ternary over the kind. The kinds
    // are append-only, so a two-armed conditional does not merely go out of date when a third
    // adapter ships - its `else` silently ABSORBS the new kind and states the wrong proof
    // confidently, which is worse than saying nothing.
    `Completes when ${sessionActionCompletionLabel(action.completion).toLocaleLowerCase("en-US")}.`,
    ...(action.archivedAt === null
      ? []
      : ["Its source is archived, so this draft cannot be published until it is replaced."]),
  ].join(" ");
}

/** A module constant, so an omitted prop does not re-render every consumer of this set. */
const EMPTY_COMPLETIONS: ReadonlySet<SessionActionCompletionKind> = new Set();
import type { WorkflowSelection } from "./WorkflowCanvas.tsx";
import type { WorkflowConfirmRequest } from "./WorkflowConfirmModal.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { DeleteButton } from "../components/DeleteButton.tsx";
import { personaRoutingLabel } from "../library/library-model.ts";
import type { WorkflowPatch } from "./useWorkflowDraft.ts";

/** How a built-in's round limit is saved, or absent where the workflow cannot take one. */
export interface WorkflowRoundLimitControl {
  disabled: boolean;
  /** A save or reset is in flight. Owned by the draft hook so both rails see the same request. */
  saving: boolean;
  onSave: (maxRepairRounds: number | null, judgeRepairPolicy?: WorkflowJudgeRepairPolicy | null) => Promise<boolean>;
}

/** The typed count as a round budget the daemon will accept, or null. */
export function parseRoundLimit(value: string): number | null {
  if (!/^\d+$/.test(value.trim())) return null;
  const rounds = Number(value);
  return rounds >= WORKFLOW_LIMITS.repairRoundsMin && rounds <= WORKFLOW_LIMITS.repairRoundsMax
    ? rounds
    : null;
}

function WorkflowPolicyChoices<T extends string>({ legend, choices, labels, value, onChange, disabled }: {
  legend: string;
  choices: readonly T[];
  labels: Record<T, { title: string; detail: string }>;
  value: T;
  onChange: (choice: T) => void;
  disabled: boolean;
}): React.JSX.Element {
  const groupId = useId();
  return (
    <fieldset className="workflow-policy-choices" disabled={disabled}>
      <legend>{legend}</legend>
      {choices.map(choice => {
        const { title, detail } = labels[choice];
        const detailId = `${groupId}-${choice}`;
        return (
          <label key={choice}>
            <input type="radio" name={groupId} value={choice} checked={value === choice}
              onChange={() => onChange(choice)} aria-label={title} aria-describedby={detailId} />
            <span>{title}
              <small className="decision-option-detail" id={detailId}>{detail}</small>
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

function JudgeRepairFields({ rounds, onRounds, onRoundsBlur, exhaustion, onExhaustion, disabled }: {
  rounds: string;
  onRounds: (rounds: string) => void;
  onRoundsBlur?: () => void;
  exhaustion: WorkflowJudgeRepairPolicy["exhaustion"];
  onExhaustion: (action: WorkflowJudgeRepairPolicy["exhaustion"]) => void;
  disabled: boolean;
}): React.JSX.Element {
  return (
    <>
      <label>Maximum repair rounds per judge
        <input type="number" min={WORKFLOW_LIMITS.repairRoundsMin} max={WORKFLOW_LIMITS.repairRoundsMax}
          value={rounds} aria-invalid={parseRoundLimit(rounds) === null}
          onChange={(event) => onRounds(event.target.value)} onBlur={onRoundsBlur} disabled={disabled} />
      </label>
      {parseRoundLimit(rounds) === null && (
        <p className="settings-hint workflow-round-limit-error" role="alert">
          Enter a whole number from {WORKFLOW_LIMITS.repairRoundsMin} through {WORKFLOW_LIMITS.repairRoundsMax}.
        </p>
      )}
      <WorkflowPolicyChoices
        legend="When a judge reaches its limit"
        choices={WORKFLOW_JUDGE_EXHAUSTION_ACTIONS}
        labels={{
          skip: { title: "Skip this judge and continue", detail: "Leave this judge out for the rest of the run." },
          pause: { title: "Pause and let me decide", detail: "Wait for your decision before continuing." },
        }}
        value={exhaustion}
        onChange={onExhaustion}
        disabled={disabled}
      />
    </>
  );
}

export function BuiltinRoundLimitField({ workflow, control }: {
  workflow: WorkflowDefinition;
  control: WorkflowRoundLimitControl;
}): React.JSX.Element {
  const current = workflow.bindingDefaults.maxRepairRounds;
  const policy = workflow.bindingDefaults.judgeRepairPolicy ?? DEFAULT_WORKFLOW_JUDGE_REPAIR_POLICY;
  const shipped = workflow.shippedMaxRepairRounds;
  const [value, setValue] = useState(String(current));
  const [judgeRounds, setJudgeRounds] = useState(String(policy.maxRounds));
  const [exhaustion, setExhaustion] = useState(policy.exhaustion);
  useEffect(() => setValue(String(current)), [current, workflow.id]);
  useEffect(() => setJudgeRounds(String(policy.maxRounds)), [policy.maxRounds, workflow.id]);
  useEffect(() => setExhaustion(policy.exhaustion), [policy.exhaustion, workflow.id]);
  const rounds = parseRoundLimit(value);
  const perJudge = parseRoundLimit(judgeRounds);
  const disabled = control.disabled || control.saving;
  const policyChanged = perJudge !== policy.maxRounds || exhaustion !== policy.exhaustion;
  const hasOverride = shipped !== undefined || workflow.shippedJudgeRepairPolicy !== undefined;
  const save = (): void => {
    if (disabled || rounds === null || perJudge === null) return;
    void control.onSave(rounds, { maxRounds: perJudge, exhaustion });
  };
  const reset = async (): Promise<void> => {
    if (!await control.onSave(null, null)) return;
    const shippedPolicy = workflow.shippedJudgeRepairPolicy ?? policy;
    setValue(String(shipped ?? current));
    setJudgeRounds(String(shippedPolicy.maxRounds));
    setExhaustion(shippedPolicy.exhaustion);
  };
  return (
    <div className="workflow-round-limit with-judge-limit">
      <label>Maximum repair rounds
        <input type="number" min={WORKFLOW_LIMITS.repairRoundsMin} max={WORKFLOW_LIMITS.repairRoundsMax}
          disabled={disabled} value={value} aria-invalid={rounds === null}
          onChange={(event) => setValue(event.target.value)} />
      </label>
      {rounds === null && (
        <p className="settings-hint workflow-round-limit-error" role="alert">
          Enter a whole number from {WORKFLOW_LIMITS.repairRoundsMin} through {WORKFLOW_LIMITS.repairRoundsMax}.
        </p>
      )}
      <JudgeRepairFields rounds={judgeRounds} onRounds={setJudgeRounds}
        exhaustion={exhaustion} onExhaustion={setExhaustion} disabled={disabled} />
      <p className="settings-hint">
        Once the overall repair allowance is used, requesting another repair blocks the workflow. New bindings use these settings.
      </p>
      <div className="workflow-round-limit-actions">
        <Tooltip label="Save repair settings for new bindings of this built-in workflow">
          <button type="button" className="btn btn-primary"
            disabled={disabled || rounds === null || perJudge === null || (rounds === current && !policyChanged)}
            onClick={save}>
            {control.saving ? "Saving…" : "Save repair settings"}
          </button>
        </Tooltip>
        {hasOverride && (
          <Tooltip label="Restore the repair settings shipped with this build">
            <button type="button" className="btn btn-ghost" disabled={disabled}
              onClick={() => void reset()}>
              Reset repair settings
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  );
}

function DraftJudgeRepairFields({ workflow, readOnly, onUpdate }: {
  workflow: WorkflowDefinition;
  readOnly: boolean;
  onUpdate: (patch: WorkflowPatch) => void;
}): React.JSX.Element {
  const policy = workflow.bindingDefaults.judgeRepairPolicy ?? DEFAULT_WORKFLOW_JUDGE_REPAIR_POLICY;
  const [value, setValue] = useState(String(policy.maxRounds));
  useEffect(() => setValue(String(policy.maxRounds)), [policy.maxRounds, workflow.id]);
  const update = (judgeRepairPolicy: WorkflowJudgeRepairPolicy) =>
    onUpdate({ bindingDefaults: { ...workflow.bindingDefaults, judgeRepairPolicy } });
  return <JudgeRepairFields rounds={value} onRounds={(next) => {
    setValue(next);
    const maxRounds = parseRoundLimit(next);
    if (maxRounds !== null) update({ ...policy, maxRounds });
  }} onRoundsBlur={() => {
    if (parseRoundLimit(value) === null) setValue(String(policy.maxRounds));
  }} exhaustion={policy.exhaustion}
    onExhaustion={(exhaustion) => update({ ...policy, exhaustion })} disabled={readOnly} />;
}

/**
 * The workflow's `resumptionPolicy`, read-only. The builder has no control for it, but sessions
 * and the API can set it, so the operator can at least see which one a draft carries. Shown only
 * while the authoring preview is on.
 */
export function RepairResumptionRow({ policy }: { policy: WorkflowResumptionPolicy }): React.JSX.Element {
  const labelId = useId();
  return (
    <div className="workflow-readonly-setting" role="group" aria-labelledby={labelId}>
      <span id={labelId} className="workflow-readonly-setting-label">Repair resumption</span>
      <span className="workflow-readonly-setting-value">
        {policy === "auto" ? "Resumes automatically" : "Waits for a manual resubmit"}
      </span>
      <span className="settings-hint">Sessions and the API can change this.</span>
    </div>
  );
}

/**
 * The one set of workflow-level fields, shared by both right rails.
 *
 * The trigger, delivery and final-gate options used to be labelled with the plan phase that
 * would implement them ("Live (Phase 4)"). All three shipped; the labels outlived the
 * uncertainty and now read as a warning not to pick a mode that is live and gated
 * server-side. Blurbs say what each option DOES instead.
 */
export function WorkflowSettingsFields({
  workflow,
  readOnly,
  onUpdate,
  roundLimit,
}: {
  workflow: WorkflowDefinition;
  readOnly: boolean;
  onUpdate: (patch: WorkflowPatch) => void;
  /** Present for a built-in whose repair settings can be changed in place. */
  roundLimit?: WorkflowRoundLimitControl;
}): React.JSX.Element {
  const authoringPreview = useFeatureFlag(WORKFLOW_MCP_AUTHORING_FLAG_ID);
  const v2 = workflowEngineOf(workflow) === "v2";
  return (
    <section className="workflow-policy-fields">
      <p className="workflow-eyebrow">Workflow settings</p>
      <label>Name<input disabled={readOnly} value={workflow.name} onChange={(event) => onUpdate({ name: event.target.value })} /></label>
      <label>Description<textarea disabled={readOnly} value={workflow.description} onChange={(event) => onUpdate({ description: event.target.value })} /></label>
      <label>Default trigger
        <Tooltip label="What starts a run of this workflow once it is bound to a session">
          <select disabled={readOnly} value={workflow.bindingDefaults.triggerMode} onChange={(event) => onUpdate({ bindingDefaults: { ...workflow.bindingDefaults, triggerMode: event.target.value as "manual" | "foreman_complete" } })}>
            <option value="manual">Manual</option><option value="foreman_complete">{v2 ? "When the session submits its work" : "When Foreman calls the work complete"}</option>
          </select>
        </Tooltip>
      </label>
      <label>Default delivery
        <Tooltip label="Preview only reports the verdict. Live writes findings back into the session, and has to be enabled in Workflow settings first.">
          <select disabled={readOnly} value={workflow.bindingDefaults.deliveryMode} onChange={(event) => onUpdate({ bindingDefaults: { ...workflow.bindingDefaults, deliveryMode: event.target.value as "preview" | "live" } })}>
            <option value="preview">Preview</option><option value="live">Live</option>
          </select>
        </Tooltip>
      </label>
      {roundLimit && workflow.builtin
        ? <BuiltinRoundLimitField key={workflow.id} workflow={workflow} control={roundLimit} />
        : (
          <>
            <label>Maximum repair rounds
              <input disabled={readOnly} type="number" min={WORKFLOW_LIMITS.repairRoundsMin} max={WORKFLOW_LIMITS.repairRoundsMax} value={workflow.bindingDefaults.maxRepairRounds} onChange={(event) => onUpdate({ bindingDefaults: { ...workflow.bindingDefaults, maxRepairRounds: Number(event.target.value) } })} />
            </label>
            <DraftJudgeRepairFields workflow={workflow} readOnly={readOnly} onUpdate={onUpdate} />
          </>
        )}
      {/* The rest is V1's alone: V2 has no evidence preflight, no final gate and nothing to resume. */}
      {!v2 && authoringPreview && <RepairResumptionRow policy={workflow.resumptionPolicy} />}
      {!v2 && <WorkflowPolicyChoices
        legend="Evidence preflight"
        choices={WORKFLOW_EVIDENCE_READINESS_POLICIES}
        labels={{
          off: { title: "Off", detail: "Evidence gaps are advisory. Review can start." },
          criterion_mapped_v1: {
            title: "Criterion mapped",
            detail: "Pause before any Persona or Check runs if a criterion lacks required evidence.",
          },
        }}
        value={workflow.evidenceReadinessPolicy}
        onChange={evidenceReadinessPolicy => onUpdate({ evidenceReadinessPolicy })}
        disabled={readOnly}
      />}
      {!v2 && <label>Final gate
        <Tooltip label="An extra approval this workflow must clear before it completes">
          <select disabled={readOnly} value={workflow.completionPolicy.kind} onChange={(event) => onUpdate({ completionPolicy: event.target.value === "none" ? { kind: "none" } : { kind: "inspector", onFindings: "restart_workflow", missingPrAction: "wait" } })}>
            <option value="none">None</option><option value="inspector">GitHub Inspector approval</option>
          </select>
        </Tooltip>
      </label>}
      {!v2 && workflow.completionPolicy.kind === "inspector" && (
        <>
          <p className="settings-hint">{INSPECTOR_COMPLETION_REQUIREMENT}</p>
          <label>After findings
            <Tooltip label="What re-runs when GitHub Inspector reports findings">
              <select disabled={readOnly} value={workflow.completionPolicy.onFindings} onChange={(event) => workflow.completionPolicy.kind === "inspector" && onUpdate({ completionPolicy: { ...workflow.completionPolicy, onFindings: event.target.value as "restart_workflow" | "inspector_only" } })}>
                <option value="restart_workflow">Restart all Personas</option><option value="inspector_only">Repush and recheck GitHub Inspector only</option>
              </select>
            </Tooltip>
          </label>
          <label>Missing PR
            <Tooltip label="What to do when the gate needs a pull request and none exists yet">
              <select disabled={readOnly} value={workflow.completionPolicy.missingPrAction} onChange={(event) => workflow.completionPolicy.kind === "inspector" && onUpdate({ completionPolicy: { ...workflow.completionPolicy, missingPrAction: event.target.value as WorkflowMissingPrAction } })}>
                <option value="wait">Wait</option><option value="offer_prepare_pr">Offer Prepare PR</option><option value="prepare_pr">Prepare PR automatically</option>
              </select>
            </Tooltip>
          </label>
        </>
      )}
    </section>
  );
}

/** How a warning entry is labelled in both rails, so it never reads as an error. */
const WARNING_LABEL = "Warning";

/**
 * Diagnostics as sentences, not codes.
 *
 * A pipeline cannot be structurally wrong - `compileStages` emits the joins, fail routes and
 * return edges - so the only errors reachable from the Pipeline view are about the Personas
 * themselves. The one exception is the fresh draft, which is legitimately invalid until it
 * has a reviewer; it gets ONE sentence naming the next action rather than the three
 * structural codes the validator emits for a graph nobody has finished drawing yet.
 */
export function pipelineValidationSentences(
  diagnostics: readonly WorkflowDiagnostic[],
  stageCount: number,
): string[] {
  const errors = diagnostics.filter((item) => item.severity === "error");
  // Warnings follow the errors and never replace them. They block nothing, so the rail still
  // says the draft is ready to publish beside them. Only builds with the authoring preview on
  // pass the inputs that produce one.
  const warnings = [...new Set(diagnostics
    .filter((item) => item.severity === "warning")
    .map((item) => `${WARNING_LABEL}: ${item.message}`))];
  if (errors.length === 0) return warnings;
  if (stageCount === 0) return ["Add a reviewer to route the submission.", ...warnings];
  return [...new Set(errors.map((item) => item.message)), ...warnings];
}

/** "N errors", and "· M warnings" only when there is a warning, for the Graph rail's heading. */
export function validationHeading(diagnostics: readonly WorkflowDiagnostic[]): string {
  const errors = diagnostics.filter((item) => item.severity === "error").length;
  const warnings = diagnostics.filter((item) => item.severity === "warning").length;
  const counted = `Validation · ${errors} error${errors === 1 ? "" : "s"}`;
  return warnings > 0 ? `${counted} · ${warnings} warning${warnings === 1 ? "" : "s"}` : counted;
}

/**
 * The sentence a clean draft gets.
 *
 * A built-in cannot be published - it already was, by the build - so the usual "Ready to
 * publish" would name an action beside a Publish button that is deliberately off, which reads
 * as a broken control rather than as a shipped workflow.
 */
export function workflowValidSentence(builtin: boolean): string {
  return builtin ? "Published with this build." : "Ready to publish.";
}

function DiagnosticList({
  diagnostics,
}: {
  diagnostics: readonly WorkflowDiagnostic[];
}): React.JSX.Element {
  return (
    <ul>
      {diagnostics.map((item, index) => (
        <li
          key={`${item.code}-${item.nodeId ?? item.edgeId ?? index}`}
          className={item.severity === "warning" ? "workflow-diagnostic-warning" : undefined}
        >
          {item.severity === "warning" && <span className="workflow-diagnostic-severity">{WARNING_LABEL}</span>}
          <span className="workflow-diagnostic-message">{item.message}</span>
          <Tooltip label="The validator's own name for this rule - quote it in a bug report">
            <code className="workflow-diagnostic-code">{item.code}</code>
          </Tooltip>
        </li>
      ))}
    </ul>
  );
}

/**
 * The Pipeline view's right rail: settings, sentence-first validation, and nothing about
 * nodes or edges - a pipeline author never selects one.
 */
export function WorkflowPipelineProperties({
  workflow,
  diagnostics,
  stageCount,
  readOnly,
  onUpdate,
  roundLimit,
}: {
  workflow: WorkflowDefinition;
  diagnostics: WorkflowDiagnostic[];
  stageCount: number;
  readOnly: boolean;
  onUpdate: (patch: WorkflowPatch) => void;
  roundLimit?: WorkflowRoundLimitControl;
}): React.JSX.Element {
  const sentences = pipelineValidationSentences(diagnostics, stageCount);
  const hasErrors = diagnostics.some((item) => item.severity === "error");
  return (
    <aside className="workflow-properties" aria-label="Workflow settings and validation">
      <WorkflowSettingsFields workflow={workflow} readOnly={readOnly} onUpdate={onUpdate} roundLimit={roundLimit} />
      <section className="workflow-validation">
        <h4>Validation</h4>
        {!hasErrors && <p className="workflow-valid">{workflowValidSentence(workflow.builtin)}</p>}
        {sentences.length > 0 && <ul>{sentences.map((sentence) => <li key={sentence}>{sentence}</li>)}</ul>}
      </section>
    </aside>
  );
}

/**
 * The Graph view's right rail. It still speaks nodes and edges, because that view still
 * edits them - but it names them the way every other surface does, through `nodeLabel`.
 */
export function WorkflowProperties({
  workflow,
  personas,
  providers = [],
  sessionActions = [],
  availableCompletions = EMPTY_COMPLETIONS,
  diagnostics,
  selection,
  readOnly,
  onUpdate,
  onConfirm,
  roundLimit,
}: {
  workflow: WorkflowDefinition;
  personas: PersonaView[];
  /** Headless providers a node override may name. Empty until the daemon has answered. */
  providers?: readonly LlmProviderView[];
  /** Names a selected action node and populates its picker, archived rows included. */
  sessionActions?: SessionAction[];
  /** Adapters this daemon can run. Narrows the picker; never narrows what can be NAMED. */
  availableCompletions?: ReadonlySet<SessionActionCompletionKind>;
  diagnostics: WorkflowDiagnostic[];
  selection: WorkflowSelection;
  readOnly: boolean;
  onUpdate: (patch: WorkflowPatch) => void;
  onConfirm: (request: WorkflowConfirmRequest) => void;
  roundLimit?: WorkflowRoundLimitControl;
}): React.JSX.Element {
  const stageLedger = useFeatureFlag(WORKFLOW_STAGE_LEDGER_FLAG_ID);
  const workflowCards = useFeatureFlag(WORKFLOW_INBOX_CARDS_FLAG_ID);
  const visibleCommandSlots = useWorkflowCommandSlots();
  const v2 = workflowEngineOf(workflow) === "v2";
  const selectedNode = selection?.kind === "node" ? workflow.draft.nodes.find((node) => node.id === selection.id) : null;
  const neverBlocks = v2 && selectedNode?.kind === "check" ? v2NeverBlocksNote(selectedNode.slot) : null;
  const selectedEdge = selection?.kind === "edge" ? workflow.draft.edges.find((edge) => edge.id === selection.id) : null;
  // With nothing selected, workflow-level errors narrow the list. A workflow-level warning (an
  // outdated published snapshot) does not, so it never hides the node errors and Check warnings.
  const scoped = diagnostics.filter((item) =>
    (!selection && !item.nodeId && !item.edgeId && item.severity === "error") ||
    (selection?.kind === "node" && item.nodeId === selection.id) ||
    (selection?.kind === "edge" && item.edgeId === selection.id),
  );
  const labelOf = (id: string): string => {
    const node = workflow.draft.nodes.find((candidate) => candidate.id === id);
    return node
      ? nodeLabel(workflow.draft, node, personas, sessionActions)
      : "a node that no longer exists";
  };
  const replaceNode = (next: WorkflowDraftGraph["nodes"][number]): void => onUpdate({
    draft: { ...workflow.draft, nodes: workflow.draft.nodes.map((node) => node.id === next.id ? next : node) },
  });
  const removeEdge = (edgeId: string): void => {
    const edge = workflow.draft.edges.find((candidate) => candidate.id === edgeId);
    if (!edge) return;
    onConfirm({
      title: "Remove connection",
      body: `Remove the ${edge.sourcePort} route from ${labelOf(edge.source)} to ${labelOf(edge.target)}?`,
      confirmLabel: "Remove connection",
      confirmHint: "Removes just this route - both nodes stay",
      danger: true,
      onConfirm: () => onUpdate({
        draft: {
          ...workflow.draft,
          edges: workflow.draft.edges.filter((candidate) => candidate.id !== edgeId),
        },
      }),
    });
  };
  const removeSelection = (): void => {
    if (!selection) return;
    if (selection.kind === "edge") {
      removeEdge(selection.id);
      return;
    }
    if (selection.kind === "multi") return;
    const node = workflow.draft.nodes.find((candidate) => candidate.id === selection.id);
    // Session is the one node a graph must keep. Refused at the model layer too, not only by
    // hiding the button: the canvas delete key routes here as well, and an affordance
    // withheld in one place and left open in the other is the same affordance.
    if (!node || node.kind === "session") return;
    const edgeCount = workflow.draft.edges.filter((edge) =>
      edge.source === selection.id || edge.target === selection.id).length;
    onConfirm({
      title: "Remove node",
      body: `Remove ${labelOf(selection.id)} and ${edgeCount} connected route${edgeCount === 1 ? "" : "s"}?`,
      confirmLabel: "Remove node",
      confirmHint: "Removes the node and every route touching it",
      danger: true,
      onConfirm: () => onUpdate({
        draft: {
          nodes: workflow.draft.nodes.filter((candidate) => candidate.id !== selection.id),
          edges: workflow.draft.edges.filter((edge) => edge.source !== selection.id && edge.target !== selection.id),
        },
      }),
    });
  };

  const errorCount = diagnostics.filter((item) => item.severity === "error").length;
  const selectedPersonaId = selectedNode?.kind === "persona" ? selectedNode.personaId : null;
  const personaChoices = personaChoicesForDisplay(
    personas,
    selectedPersonaId === null ? [] : [selectedPersonaId],
  );
  const selectedPersonaAvailable = selectedPersonaId === null
    || personaChoices.some(({ persona }) => persona.id === selectedPersonaId);
  const selectedPersona = selectedPersonaId === null
    ? undefined
    : personas.find((persona) => persona.id === selectedPersonaId);
  const selectedPersonaRouting = selectedPersona ? personaRoutingLabel(selectedPersona) : null;
  const selectedActionId = selectedNode?.kind === "session_action"
    ? selectedNode.sessionActionId
    : null;
  const actionChoices = sessionActionChoicesForDisplay(
    sessionActions,
    selectedActionId === null ? [] : [selectedActionId],
    availableCompletions,
    workflowEngineOf(workflow),
  );
  const selectedActionListed = selectedActionId === null
    || actionChoices.some(({ action }) => action.id === selectedActionId);

  return (
    <aside className="workflow-properties" aria-label="Workflow properties and validation">
      {selectedNode ? (
        <section>
          <p className="workflow-eyebrow">Selected node</p>
          <h3>{nodeLabel(workflow.draft, selectedNode, personas, sessionActions)}</h3>
          {!v2 && stageLedger && workflowCards && (selectedNode.kind === "persona" || selectedNode.kind === "check")
            && canAuthorStageException(selectedNode) && (
            <Tooltip label="Let an operator skip this member after an eligible execution error">
              <label>
                <input type="checkbox" disabled={readOnly} checked={selectedNode.optionalForRecovery === true}
                  onChange={event => replaceNode({ ...selectedNode, optionalForRecovery: event.target.checked })} />
                Allow skipping this member after an execution error
              </label>
            </Tooltip>
          )}
          {selectedNode.kind === "persona" && (
            <>
              <label>Persona
                <Tooltip label="Which reviewer Persona this node runs">
                  <select
                    disabled={readOnly}
                    value={selectedNode.personaId}
                    onChange={(event) => replaceNode(withNodeExecutionOverride(
                      { ...selectedNode, personaId: event.target.value },
                      // Pointing a node at a different reviewer RESETS its routing. A model
                      // chosen for one Persona is not a choice about another one, and
                      // carrying it across is how a node ends up running a provider the new
                      // reviewer was never evaluated on.
                      null,
                    ))}
                  >
                    {!selectedPersonaAvailable && (
                      <option value={selectedNode.personaId}>Unavailable: {selectedNode.personaId}</option>
                    )}
                    {personaChoices.map(({ persona, retained }) => (
                      <option key={persona.id} value={persona.id}>
                        {personaChoiceLabel(persona, retained)}
                      </option>
                    ))}
                  </select>
                </Tooltip>
              </label>
              <NodeReviewPolicyEditor
                name={nodeLabel(workflow.draft, selectedNode, personas, sessionActions)}
                enabled={selectedNode.recheckAfterRepair === true}
                readOnly={readOnly}
                onChange={(recheckAfterRepair) => replaceNode({ ...selectedNode, recheckAfterRepair })}
              />
              <NodeExecutionEditor
                // The rail is ONE mount that the selection re-points, so the form resyncs
                // from these rather than from a `key`: selecting another node, swapping this
                // node's Persona, and a reload replacing the stored pair all have to reopen
                // it on what is actually saved.
                subject={{ nodeId: selectedNode.id, personaId: selectedNode.personaId }}
                name={nodeLabel(workflow.draft, selectedNode, personas, sessionActions)}
                override={selectedNode.executionOverride ?? null}
                seed={personaNodeRouting(selectedPersona)}
                inherited={selectedPersonaRouting}
                providers={providers}
                readOnly={readOnly}
                onChange={(override) => replaceNode(
                  withNodeExecutionOverride(selectedNode, override),
                )}
              />
            </>
          )}
          {selectedNode.kind === "end" && (
            <label>Outcome
              <input disabled={readOnly} value={selectedNode.outcome} onChange={(event) => replaceNode({ ...selectedNode, outcome: event.target.value })} />
            </label>
          )}
          {selectedNode.kind === "check" && (
            <>
              <label>Command
                <Tooltip label="Which deterministic gate this node runs">
                  <select disabled={readOnly} value={selectedNode.slot} onChange={(event) => replaceNode({ ...selectedNode, slot: event.target.value as WorkflowCheckSlot })}>
                    {selectedNode.slot === "inspector" && !visibleCommandSlots.some(slot => slot === "inspector") && <option value="inspector">Local Inspector (preview off)</option>}
                    {visibleCommandSlots.map((slot) => <option key={slot} value={slot}>{workflowCommandName(slot)}</option>)}
                  </select>
                </Tooltip>
              </label>
              {/* The node names the slot; the machine names the command. Said here because
                  this is the panel where an operator would otherwise go looking for a field
                  to type `npm test` into - and the link is where that field actually is. */}
              <p>
                This node names the <code>{selectedNode.slot}</code> Command, never an argv, so
                this workflow travels between repositories. What runs is what{" "}
                <Tooltip label={`Set what the ${selectedNode.slot} Command runs on this machine`}>
                  <a href={missionRouteHash({ page: "library", shelf: "commands", assetId: selectedNode.slot })}>
                    Library › Commands
                  </a>
                </Tooltip>{" "}
                configures for that slot here. {neverBlocks ? neverBlocks : selectedNode.slot === "coderabbit"
                  ? CODERABBIT_COMMAND_STATUS_NOTE
                  : selectedNode.slot === "inspector" ? "Enabled reviews read the submitted checkout. If access is unavailable, the stage waits for operator action."
                  : "An unconfigured or unauthorized Command, or one this build cannot run, passes with a note saying which."}
              </p>
            </>
          )}
          {selectedNode.kind === "session" && <p>Session is the one submission and repair boundary. It cannot be deleted.</p>}
          {selectedNode.kind === "all_pass" && <p>Waits for one pass/fail receipt from every predecessor.</p>}
          {selectedNode.kind === "session_action" && (
            <>
              <label>Session action
                <Tooltip label="Which authored instruction this node sends to the bound session">
                  <select
                    disabled={readOnly}
                    value={selectedNode.sessionActionId}
                    onChange={(event) => replaceNode({
                      ...selectedNode,
                      sessionActionId: event.target.value,
                    })}
                  >
                    {/* A source that left the catalog entirely still needs an option, or the
                        select would paint a different action as chosen and the next change
                        would rewrite a node nobody meant to edit. */}
                    {!selectedActionListed && (
                      <option value={selectedNode.sessionActionId}>
                        Unavailable: {selectedNode.sessionActionId}
                      </option>
                    )}
                    {actionChoices.map(({ action, retained }) => (
                      <option key={action.id} value={action.id}>
                        {sessionActionChoiceLabel(action, retained, availableCompletions)}
                      </option>
                    ))}
                  </select>
                </Tooltip>
              </label>
              <p>
                Sends this action's exact instruction to the bound session and waits for it to
                finish. Every stage after it reviews evidence captured once it has.
              </p>
              <p>
                {selectedActionSummary(selectedNode.sessionActionId, sessionActions)}
              </p>
            </>
          )}
          {/* Session is excluded because a graph has exactly one of it. Every other kind,
              a session action included, is removable now that it is authorable - an add
              control without a matching remove is half an authoring loop. */}
          {!readOnly && selectedNode.kind !== "session" && (
            <DeleteButton
              className="btn btn-danger"
              shortcutPrimary
              tooltip="Remove this node and every route touching it"
              onClick={removeSelection}
            >Delete node</DeleteButton>
          )}
        </section>
      ) : selectedEdge ? (
        <section>
          <p className="workflow-eyebrow">Selected connection</p>
          <h3>{selectedEdge.sourcePort} → {selectedEdge.targetPort}</h3>
          <p>{labelOf(selectedEdge.source)} to {labelOf(selectedEdge.target)}</p>
          {!readOnly && (
            <DeleteButton
              className="btn btn-danger"
              shortcutPrimary
              tooltip="Remove this connection between the two nodes"
              onClick={removeSelection}
            >Delete edge</DeleteButton>
          )}
        </section>
      ) : selection?.kind === "multi" ? (
        <section>
          <p className="workflow-eyebrow">Multiple selection</p>
          <h3>{selection.nodeIds.length} nodes · {selection.edgeIds.length} connections</h3>
          <p>Use Delete from the canvas to remove this selection with one confirmation.</p>
        </section>
      ) : (
        <WorkflowSettingsFields workflow={workflow} readOnly={readOnly} onUpdate={onUpdate} roundLimit={roundLimit} />
      )}
      <section className="workflow-edge-list" aria-label="Workflow connections">
        <h4>Connections · {workflow.draft.edges.length}</h4>
        {workflow.draft.edges.length === 0 ? <p>No connections yet.</p> : (
          <ul>
            {workflow.draft.edges.map((edge) => (
              <li key={edge.id}>
                {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- each connection is a deliberate keyboard stop with its own focus ring, so a read-only graph's edges can still be stepped through. */}
                <span tabIndex={0}>
                  {labelOf(edge.source)} ({edge.sourcePort}) → {labelOf(edge.target)} ({edge.targetPort})
                </span>
                {!readOnly && (
                  <Tooltip label={`Remove the ${edge.sourcePort} connection from ${labelOf(edge.source)} to ${labelOf(edge.target)}`}>
                    <button
                      className="btn btn-ghost"
                      aria-label={`Remove ${edge.sourcePort} connection from ${labelOf(edge.source)} to ${labelOf(edge.target)}`}
                      onClick={() => removeEdge(edge.id)}
                    >
                      Remove
                    </button>
                  </Tooltip>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="workflow-validation">
        <h4>{validationHeading(diagnostics)}</h4>
        {errorCount === 0 && <p className="workflow-valid">{workflowValidSentence(workflow.builtin)}</p>}
        {diagnostics.length > 0 && <DiagnosticList diagnostics={scoped.length ? scoped : diagnostics} />}
      </section>
    </aside>
  );
}
