import { X } from "lucide-react";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { Icon } from "../components/Icon.tsx";
import type { Session } from "@shared/types.ts";
import { repoAllowlisted } from "@shared/allowlist.ts";
import { WORKFLOWS_V2_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";
import { isWorkflowV2Id } from "@shared/workflow-v2/lists.ts";
import { HARNESS_CAPABILITIES } from "@shared/harness-capabilities.ts";
import {
  DEFAULT_WORKFLOW_BINDING_DEFAULTS,
  type WorkflowBinding,
  type WorkflowBindingDefaults,
  type WorkflowBindingSummary,
  type WorkflowDetail,
  type WorkflowRunSummary,
  type WorkflowSummary,
  type WorkflowConfig,
  WORKFLOW_LIMITS,
  workflowEngineOf,
  workflowIdForVersion,
  workflowRunIsOpen,
  workflowVersionLabel,
} from "@shared/workflow.ts";
import { OVERLAY_IDS, Overlay } from "../components/Overlay.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { useTourTargetRef } from "../tour/target-context.tsx";
import { api } from "../lib/api.ts";
import { workflowCompletionStallReason } from "../lib/held.ts";
import {
  unstartedConfirmationText,
  unstartedCountingDown,
  unstartedExpected,
  type UnstartedConfirmation,
  useUnstartedWorkflow,
  type UnstartedStallFacts,
} from "../lib/workflow-unstarted.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { pickableWorkflows, workflowOptionLabel } from "./pickable.ts";
import { WorkflowApiError, workflowRequest } from "./workflowApi.ts";
import {
  WorkflowEvidenceComposer,
  type WorkflowEvidenceDraftController,
  useWorkflowEvidenceDraft,
  workflowEvidenceScopes,
  workflowEvidenceSubmission,
  workflowSessionEvidenceOwner,
} from "./WorkflowEvidenceComposer.tsx";

export interface WorkflowBindingTarget {
  sessionId?: string;
  workflowVersionId?: string;
  workflowId?: string;
  bindingDefaults?: WorkflowBindingDefaults;
}

interface WorkflowBindingDialogSharedProps {
  sessions: Session[];
  workflows: WorkflowSummary[];
  onClose: () => void;
  onRun: (id: string) => void;
  foremanEnabled?: boolean;
  promptedWrapupEnabled?: boolean;
  /**
   * The fleet's armed bindings and runs, the same maps the console detail's chip reads, so the
   * dialog names a stalled Foreman-complete binding with the chip's own predicate. Optional:
   * without them the dialog simply never offers the stall notice.
   */
  workflowBindingBySession?: ReadonlyMap<string, WorkflowBindingSummary>;
  workflowRunsBySession?: ReadonlyMap<string, readonly WorkflowRunSummary[]>;
  /**
   * Open a session's review modal on one card. A submit refused because an intent card is open
   * (`workflow_intent_proposal_open`) offers it, so the operator can answer the card and retry.
   */
  onOpenReview?: (sessionId: string, reviewId: string) => void;
}

/** The intent card a submit refusal names, when the refusal is the open-card hold. */
export function intentCardRefusal(error: unknown): string | null {
  if (!(error instanceof WorkflowApiError) || error.body?.code !== "workflow_intent_proposal_open") return null;
  const current = error.body.current;
  const reviewId = current && typeof current === "object" ? (current as { reviewId?: unknown }).reviewId : null;
  return typeof reviewId === "string" && reviewId ? reviewId : null;
}

/**
 * Keep the session-owned browser draft above the transient overlay. The host stays mounted
 * when the dialog closes, so an accidental close preserves uploads, captions, scopes, and
 * their object URLs until the daemon accepts them or the selected session changes.
 */
export function WorkflowBindingDialogHost({
  target,
  sessions,
  workflows,
  onClose,
  onRun,
  foremanEnabled = false,
  promptedWrapupEnabled = false,
  workflowBindingBySession,
  workflowRunsBySession,
  onOpenReview,
}: WorkflowBindingDialogSharedProps & {
  target: WorkflowBindingTarget | null;
}): React.JSX.Element | null {
  const live = useMemo(
    () => sessions.filter((session) => session.state !== "exited" && session.state !== "stopping"),
    [sessions],
  );
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const selectionStillAvailable = selectedSessionId === ""
    || live.some((session) => session.id === selectedSessionId);
  const sessionId = target?.sessionId
    ?? (selectionStillAvailable ? selectedSessionId! : live[0]?.id ?? "");
  const ownerSessionId = target ? sessionId : selectionStillAvailable ? selectedSessionId : null;
  const session = live.find((item) => item.id === ownerSessionId) ?? null;
  const evidenceScopeSet = useMemo(() => workflowEvidenceScopes(session), [session]);
  const evidenceDraft = useWorkflowEvidenceDraft(
    workflowSessionEvidenceOwner(ownerSessionId),
    evidenceScopeSet.defaultScope,
  );

  useEffect(() => {
    if (target && selectedSessionId !== sessionId) setSelectedSessionId(sessionId);
  }, [selectedSessionId, sessionId, target]);

  if (!target) return null;
  return (
    <WorkflowBindingDialog
      target={target}
      sessions={sessions}
      workflows={workflows}
      sessionId={sessionId}
      onSessionIdChange={setSelectedSessionId}
      evidenceDraft={evidenceDraft}
      onClose={onClose}
      onRun={onRun}
      foremanEnabled={foremanEnabled}
      promptedWrapupEnabled={promptedWrapupEnabled}
      workflowBindingBySession={workflowBindingBySession}
      workflowRunsBySession={workflowRunsBySession}
      onOpenReview={onOpenReview}
    />
  );
}

/**
 * The bind dialog's notice for a Foreman-complete binding that cannot complete on its own.
 *
 * Two ways forward, and only two. **Accept objective as is** confirms the current objective as
 * the completion contract through the same route the Foreman drawer uses; the notice then goes
 * away as the session's goal resolves, and Foreman verifies and claims on its next tick.
 * **Submit bound version** is the footer's existing button, which the notice names rather than
 * repeats: a second button with the same name and the same effect would make the dialog read
 * every action twice to a screen reader, and a manual run keeps freezing exactly what it did.
 *
 * Accept is offered only when the goal has an objective, the drawer's rule: without one there is
 * no contract to accept, and the route would refuse it.
 *
 * `reconciling` says whether a manual run would carry the `unreconciled` badge, and only then
 * does the notice promise it. The stall also covers a latest instruction already judged "needs
 * more context", whose revision is resolved, and a run frozen then is not badged.
 */
/**
 * Whether a run frozen now would be badged `unreconciled`: the same rule the daemon's provenance
 * classifier applies at freeze time (`classifyWorkflowGoalProvenance`), restated here because
 * that module is server-side. The opening ask never counts, hence the floor of 1.
 */
export function stallRunUnreconciled(session: Pick<Session, "goal">): boolean {
  const goal = session.goal;
  if (!goal) return false;
  return (goal.promptRevision ?? 0) > Math.max(goal.resolvedPromptRevision ?? 0, 1);
}

export function WorkflowCompletionStallNotice({
  sessionId,
  reason,
  hasObjective,
  reconciling,
  disabled,
  unstarted = null,
}: {
  sessionId: string;
  reason: string;
  hasObjective: boolean;
  reconciling: boolean;
  disabled: boolean;
  /** The daemon's unstarted-workflow facts, which add Accept intent and start workflow for an unresolved intent. */
  unstarted?: UnstartedStallFacts | null;
}): React.JSX.Element {
  const [accepting, setAccepting] = useState(false);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [started, setStarted] = useState<UnstartedConfirmation | null>(null);
  async function accept(): Promise<void> {
    setAccepting(true);
    setAcceptError(null);
    const res = await api.acceptGoal(sessionId);
    setAccepting(false);
    if (!res.ok) setAcceptError(`The objective was not accepted: ${res.error.replace(/[.\s]+$/, "")}.`);
  }
  async function acceptAndStart(facts: UnstartedStallFacts): Promise<void> {
    setAccepting(true);
    setAcceptError(null);
    setStarted(null);
    const res = await api.acceptAndStartUnstartedWorkflow(sessionId, unstartedExpected(facts));
    setAccepting(false);
    if (res.ok) {
      setStarted({ text: `Accepted the intent and started ${facts.workflowName} v${facts.workflowVersion}.`, episodeKey: null });
      return;
    }
    const error = (res.error ?? "The request failed").replace(/[.\s]+$/, "");
    setAcceptError(res.accepted
      ? `The intent was accepted, but the workflow did not start: ${error}.`
      : `Nothing changed: ${error}.`);
  }
  async function hold(facts: UnstartedStallFacts): Promise<void> {
    setAccepting(true);
    setAcceptError(null);
    setStarted(null);
    const res = await api.holdUnstartedWorkflow(sessionId, unstartedExpected(facts));
    setAccepting(false);
    if (res.ok) {
      // A Hold answers one instruction: a new one in the same session drops this line.
      setStarted({ text: "Held auto-submit for this instruction. Submit bound version below still starts it.", episodeKey: facts.episodeKey });
      return;
    }
    setAcceptError(`Nothing changed: ${(res.error ?? "The request failed").replace(/[.\s]+$/, "")}.`);
  }
  const offerAcceptAndStart = unstarted?.cause === "unresolved_intent" && hasObjective;
  const offerHold = unstarted !== null && unstartedCountingDown(unstarted);
  const confirmation = unstartedConfirmationText(started, unstarted);
  return (
    <section className="modal-bleed workflow-binding-stall" role="status" aria-label="Workflow waiting on the goal">
      <p>{reason}</p>
      {hasObjective && (
        <Tooltip label="Record the pending instructions as steering and let Foreman judge completion against this objective">
          <button
            type="button"
            className="btn"
            disabled={disabled || accepting}
            onClick={() => void accept()}
          >
            Accept objective as is
          </button>
        </Tooltip>
      )}
      {offerAcceptAndStart && unstarted && (
        <Tooltip label={`Accept the current objective as this session's intent, then start ${unstarted.workflowName} v${unstarted.workflowVersion} on it`}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={disabled || accepting}
            onClick={() => void acceptAndStart(unstarted)}
          >
            Accept intent and start workflow
          </button>
        </Tooltip>
      )}
      {offerHold && unstarted && (
        <Tooltip label={`Stop Foreman from starting ${unstarted.workflowName} v${unstarted.workflowVersion} on its own for this instruction`}>
          <button
            type="button"
            className="btn"
            disabled={disabled || accepting}
            onClick={() => void hold(unstarted)}
          >
            Hold
          </button>
        </Tooltip>
      )}
      <p className="workflow-binding-stall-alt">
        {hasObjective ? "Or use " : "Use "}
        <strong>Submit bound version</strong> below to run it now against the objective as it
        stands{reconciling
          ? "; while the latest instruction is still reconciling, that run is marked unreconciled."
          : "."}
      </p>
      {acceptError && <p className="wf-error" role="alert">{acceptError}</p>}
      {confirmation && <p>{confirmation}</p>}
    </section>
  );
}

/**
 * Whether a binding owns its session. A V2 binding whose last run finished reads as paused, but it
 * is still the session's workflow: it starts again on the next submission, and nothing reattaches it.
 */
function ownsSession(binding: WorkflowBinding): boolean {
  return binding.state === "active" || (binding.state === "paused" && isWorkflowV2Id(binding.id));
}

export function workflowBindingSelection(
  bindings: WorkflowBinding[],
  session: Session | null,
  versionId: string,
): { existing: WorkflowBinding | undefined; conflict: WorkflowBinding | undefined } {
  if (!session) return { existing: undefined, conflict: undefined };
  /*
   * An empty selection is not a conflict. Every comparison below is against `versionId`, and
   * `active.workflowVersionId === ""` is false for any real binding, so clearing the select on
   * an already-bound session reported the binding as a CONFLICT and told the operator to
   * "Archive that binding before selecting another version". They had not selected another
   * one; they had selected nothing, and the way forward is to pick a version, not to archive
   * anything. Answering "no opinion" for an empty selection keeps the notices about versions
   * the operator actually chose.
   */
  if (!versionId) return { existing: undefined, conflict: undefined };
  const compatible = bindings.filter((binding) =>
    ownsSession(binding) ? binding.sessionId === session.id
      : binding.state !== "archived" && binding.reattachSessionIds?.includes(session.id));
  const active = compatible.find(ownsSession);
  if (active) {
    return active.workflowVersionId === versionId
      ? { existing: active, conflict: undefined }
      : { existing: undefined, conflict: active };
  }
  const exact = compatible.find((binding) => binding.workflowVersionId === versionId);
  if (exact) return { existing: exact, conflict: undefined };
  return { existing: undefined, conflict: undefined };
}

export function WorkflowBindingDialog({
  target,
  sessions,
  workflows,
  sessionId,
  onSessionIdChange,
  evidenceDraft,
  onClose,
  onRun,
  foremanEnabled = false,
  promptedWrapupEnabled = false,
  workflowBindingBySession,
  workflowRunsBySession,
  onOpenReview,
}: WorkflowBindingDialogSharedProps & {
  target: WorkflowBindingTarget;
  sessionId: string;
  onSessionIdChange: (sessionId: string) => void;
  evidenceDraft: WorkflowEvidenceDraftController;
}): React.JSX.Element {
  /** The guided workflows tour's handle on this dialog. Inert unless a tour runs. */
  const tourDialogRef = useTourTargetRef<HTMLElement>("workflows:bind-dialog");
  const live = useMemo(
    () =>
      sessions.filter(
        (session) => session.state !== "exited" && session.state !== "stopping",
      ),
    [sessions],
  );
  /**
   * Empty until the caller pins a version or this conversation's own binding is known.
   *
   * It used to fall back to `publishable[0]` - the catalog's first entry BY NAME. With one
   * published workflow that is always the right answer, which is why it survived; with two it
   * silently offers whichever sorts first, so an operator opening this on a session already
   * bound to No-Mistakes Review was shown a different workflow, pre-armed, one click from
   * replacing the binding they came here to confirm. There is no defensible guess to make
   * here, so the select opens on "Choose a published version" and the effect below fills in
   * the only answer that is not a guess: what this session is actually bound to.
   */
  const [versionId, setVersionId] = useState(target.workflowVersionId ?? "");
  const v2On = useFeatureFlag(WORKFLOWS_V2_FLAG_ID);
  const publishable = useMemo(
    () => pickableWorkflows(workflows, {
      pick: "bind", v2On, chosenId: workflowIdForVersion(versionId, workflows),
    }),
    [v2On, versionId, workflows],
  );
  /**
   * What the selected IMMUTABLE VERSION declares, or null while that is not yet known.
   *
   * Nullable on purpose, and separate from the control values below. This drives one
   * sentence - "This version defaults to …" - which is a claim about the published version
   * and nothing else. It used to be seeded with the application-wide placeholder, so before
   * any version was resolved the dialog asserted `foreman_complete` and `preview` as though
   * it had read them off the version. On a conversation already bound to No-Mistakes Review
   * v8 that produced a flat contradiction: the sentence said "preview" directly above a
   * Delivery field correctly showing Live. Null renders no sentence, which is the honest
   * answer to a question nothing has answered yet.
   */
  const [defaults, setDefaults] = useState<WorkflowBindingDefaults | null>(
    target.bindingDefaults ?? null,
  );
  // The editable values still need something to open on before anything is resolved, and the
  // placeholder is the right seed for THAT - it is a starting position the operator can change,
  // not a claim about a version.
  const seed = target.bindingDefaults ?? DEFAULT_WORKFLOW_BINDING_DEFAULTS;
  const [maxRepairRounds, setMaxRepairRounds] = useState(seed.maxRepairRounds);
  const [triggerMode, setTriggerMode] = useState(seed.triggerMode);
  const [deliveryMode, setDeliveryMode] = useState(seed.deliveryMode);
  const [workflowConfig, setWorkflowConfig] = useState<WorkflowConfig | null>(null);
  const [bindings, setBindings] = useState<WorkflowBinding[]>([]);
  /**
   * Whether the binding fetch has SETTLED, as distinct from having returned rows.
   *
   * The hydration effect below must not mistake "not loaded yet" for "this session is
   * unbound" - it runs once per session, so reading the initial empty array would spend that
   * one chance before the answer existed and leave the dialog permanently blank on a session
   * that is in fact bound. Set on the failure path too: a fetch that failed has also stopped
   * being pending, and re-arming forever on an error would be a spinner with no spinner.
   */
  const [bindingsSettled, setBindingsSettled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The intent card a refused submit named, so the error can offer to open it.
  const [blockingCard, setBlockingCard] = useState<{ sessionId: string; reviewId: string } | null>(null);
  const overridesTouchedRef = useRef({
    triggerMode: false,
    deliveryMode: false,
    maxRepairRounds: false,
  });
  const resetTouchedOverrides = (): void => {
    overridesTouchedRef.current = {
      triggerMode: false,
      deliveryMode: false,
      maxRepairRounds: false,
    };
  };
  useEffect(() => {
    void workflowRequest<WorkflowBinding[]>("/api/workflow-bindings")
      .then(setBindings)
      .catch(() => {})
      .finally(() => setBindingsSettled(true));
    void workflowRequest<WorkflowConfig>("/api/workflows/config").then(setWorkflowConfig).catch(() => {});
  }, []);
  const session = live.find((item) => item.id === sessionId) ?? null;
  /**
   * Which session's binding has already been offered to the empty selection, so that answering
   * "what is bound here" happens once per session rather than fighting the operator's own
   * choice on every re-render. Switching the Session select re-arms it deliberately: the
   * question "what is bound" has a new answer, and the stale selection belongs to a
   * conversation no longer on screen.
   */
  const hydratedForSession = useRef<string | null>(null);
  /**
   * Whether the operator has picked a version BY HAND for the session now on screen.
   *
   * The version select's counterpart to `overridesTouchedRef`, which guards the other three
   * editable fields against exactly this: an async seed landing on top of a manual edit. The
   * version had no such guard, and its seed is the slowest of them - it waits on
   * `GET /api/workflow-bindings` - while the select is live the whole time that request is in
   * flight. A pick inside that window was reverted to whatever was actually bound, silently,
   * which is the same wrong-selection failure this dialog was changed to end.
   *
   * A separate ref rather than a fourth key on `overridesTouchedRef`, because that one is
   * CLEARED by the version select's own `onChange` - a new version re-seeds trigger, delivery
   * and repair rounds from its published defaults. Folding this in would have the pick clear
   * the very flag that records it.
   *
   * Cleared when the SESSION changes, on the same reasoning `hydratedForSession` re-arms
   * there: "what is bound" has a new answer, and a pick made about a conversation no longer on
   * screen should not suppress it.
   */
  const versionPickedByHand = useRef(false);
  useEffect(() => {
    /*
     * A caller that named WHAT TO BIND asked for that, and hydration answers a different
     * question: what is this session already bound to. Overriding a named request with the
     * session's own binding is how the Library's "Bind to a session…" could open on an
     * unrelated workflow and sit one click from reattaching it.
     *
     * Both fields are checked, not just the version. A caller with a published workflow pins
     * `workflowVersionId`, but one naming only `workflowId` has still named a workflow, and
     * treating that as "no request" is what made the field decorative. Whether such a caller
     * can produce a bindable selection is a separate question the surrounding UI answers -
     * the Library no longer offers the button for an unpublished draft - and it is not a
     * reason to overwrite what was asked for.
     */
    if (target.workflowVersionId || target.workflowId) return;
    // Deliberately before the latch below, and not latching: a hand-picked version means this
    // effect has nothing left to say about this session, so there is no state to record.
    if (versionPickedByHand.current) return;
    if (!bindingsSettled) return;
    if (hydratedForSession.current === sessionId) return;
    hydratedForSession.current = sessionId;
    const active = bindings.find(
      (binding) => ownsSession(binding) && binding.sessionId === sessionId,
    );
    /*
     * Assigned unconditionally, empty included. Only setting it when a binding was FOUND left
     * the previous session's answer standing over the new one: open the dialog with no session
     * pinned, let it settle on a bound session, then switch to an unbound one, and the
     * Published workflow select still showed the first session's workflow - with no existing or
     * conflict notice to flag it, because the new session genuinely has no binding to conflict
     * with. Binding from there attached a workflow the operator never chose for that
     * conversation, which is the failure this dialog was changed to end.
     *
     * "What is this session bound to" has an answer for an unbound session too, and it is
     * nothing. Saying nothing is what the empty selection means.
     */
    setVersionId(active?.workflowVersionId ?? "");
  }, [bindings, bindingsSettled, sessionId, target.workflowId, target.workflowVersionId]);
  const { existing, conflict } = useMemo(
    () => workflowBindingSelection(bindings, session, versionId),
    [bindings, session, versionId],
  );
  // The effects below follow which binding is open, not each revision of it.
  const existingId = existing?.id;
  /*
   * The chip's stall, read off the same binding summary and runs, and only while the dialog is
   * on THAT binding: the notice's submit is the footer's, which acts on `existing`, so a
   * different version selected here would turn it into a switch.
   */
  const armed = session ? workflowBindingBySession?.get(session.id) ?? null : null;
  // The daemon's unstarted-workflow facts (`foreman-workflow-auto-submit`), read from the same
  // stall the inbox row and the chip draw, so the dialog names the same cause.
  const unstarted = useUnstartedWorkflow(session?.id);
  const stallReason = session && existing?.state === "active" && armed?.id === existing.id
    ? workflowCompletionStallReason(session, armed, workflowRunsBySession?.get(session.id), unstarted)
    : null;
  const evidenceScopeSet = useMemo(() => workflowEvidenceScopes(session), [session]);
  const evidenceSubmission = workflowEvidenceSubmission(evidenceDraft, evidenceScopeSet.options);
  const previewIntent = useRef<{ key: string; requestId: string } | null>(null);
  /*
   * Resolved the same way the version is NAMED, rather than by `currentVersionId` equality.
   *
   * That equality only holds while a version is the newest one, so a session bound to a
   * superseded built-in - `@7` after `@8` ships - resolved to null, the detail fetch below
   * never fired, and "This version defaults to …" silently never rendered for it. Hydration
   * makes that reachable by design: it selects whatever the session is actually bound to,
   * superseded versions included, and the select already renders an option for exactly that
   * case. Naming and lookup have to recognise the same set of versions.
   */
  const selectedWorkflowId = workflowIdForVersion(versionId, publishable);
  const selectedWorkflow = workflows.find((workflow) =>
    workflow.id === (selectedWorkflowId ?? target.workflowId));
  const v2 = existing
    ? isWorkflowV2Id(existing.id)
    : versionId !== "" && workflowEngineOf(selectedWorkflow) === "v2";
  useEffect(() => {
    /*
     * No version selected, no claim to make about one. Returning early instead left `defaults`
     * describing whatever was selected before, so the sentence outlived its subject: pick a
     * bound session, read "This version defaults to foreman complete and live", switch to an
     * unbound one, and the Published workflow field correctly empties while that sentence
     * keeps asserting the defaults of a workflow no longer on screen.
     *
     * Cleared HERE rather than beside the `setVersionId` that empties it, because this effect
     * owns `defaults` and this covers every route to an empty selection - hydration landing on
     * an unbound session, and an operator choosing "Choose a published version" by hand. A
     * reset at one call site would have fixed the route that was reported and left the other.
     */
    if (!versionId) {
      setDefaults(null);
      return;
    }
    /*
     * Two different questions, which this effect used to answer with one early return.
     *
     * What the VERSION declares is worth resolving either way - it is the sentence below the
     * controls, and a binding does not change what a published version says. What the CONTROLS
     * should show is a separate question, and there a binding's own overrides win: the effect
     * after this one hydrates them from the binding, so seeding them from the version here
     * would fight it and quietly revert an operator's stored choice.
     *
     * Returning early on `existing` conflated the two, so a conversation that WAS bound - the
     * case this dialog exists to show, and the one hydration now reaches on open - never
     * resolved the version and left the sentence asserting the placeholder.
     */
    const seedControls = existingId === undefined;
    const apply = (resolved: WorkflowBindingDefaults): void => {
      setDefaults(resolved);
      if (!seedControls) return;
      if (!overridesTouchedRef.current.maxRepairRounds) setMaxRepairRounds(resolved.maxRepairRounds);
      if (!overridesTouchedRef.current.triggerMode) setTriggerMode(resolved.triggerMode);
      if (!overridesTouchedRef.current.deliveryMode) setDeliveryMode(resolved.deliveryMode);
    };
    if (versionId === target.workflowVersionId && target.bindingDefaults) {
      apply(target.bindingDefaults);
      return;
    }
    if (!selectedWorkflowId) return;
    let current = true;
    void workflowRequest<WorkflowDetail>(`/api/workflows/${selectedWorkflowId}`).then((detail) => {
      if (!current) return;
      const version = detail.versions.find((item) => item.id === versionId);
      if (!version) return;
      apply(version.bindingDefaults);
    }).catch(() => {});
    return () => { current = false; };
  }, [
    existingId,
    selectedWorkflowId,
    sessionId,
    target.bindingDefaults,
    target.workflowVersionId,
    versionId,
  ]);
  // Hydrates when the binding or session changes identity, reading that binding's latest
  // overrides; a revision of the same binding does not re-seed the controls.
  const hydrateFromBinding = useEffectEvent(() => {
    if (!existing) return;
    if (!overridesTouchedRef.current.triggerMode) setTriggerMode(existing.triggerMode);
    if (!overridesTouchedRef.current.deliveryMode) setDeliveryMode(existing.deliveryMode);
    if (!overridesTouchedRef.current.maxRepairRounds) setMaxRepairRounds(existing.maxRepairRounds);
  });
  useEffect(() => {
    hydrateFromBinding();
  }, [existingId, sessionId]);
  const liveAllowed = Boolean(
    session
    && workflowConfig?.liveEnabled
    && repoAllowlisted(session.cwd, session.repoRoot, workflowConfig.repoAllowlist),
  );
  const harness = session ? HARNESS_CAPABILITIES[session.agent] : null;
  const foremanAllowed = Boolean(
    session
    && foremanEnabled
    && harness?.workQueue,
  );
  const canSubmit = Boolean(
    sessionId
    && (versionId || existing)
    && Number.isInteger(maxRepairRounds)
    && maxRepairRounds >= WORKFLOW_LIMITS.repairRoundsMin
    && maxRepairRounds <= WORKFLOW_LIMITS.repairRoundsMax
    && (deliveryMode !== "live" || liveAllowed)
    && (v2 || triggerMode !== "foreman_complete" || foremanAllowed),
  );

  const create = async (): Promise<WorkflowBinding | null> => {
    let bound = existing ?? null;
    if (existing) {
      if (!ownsSession(existing)) {
        bound = await workflowRequest<WorkflowBinding>(`/api/workflow-bindings/${existing.id}/reattach`, {
          method: "POST",
          body: JSON.stringify({ sessionId }),
        });
      }
      if (
        bound
        && (
          bound.triggerMode !== triggerMode
          || bound.deliveryMode !== deliveryMode
          || bound.maxRepairRounds !== maxRepairRounds
        )
      ) {
        bound = await workflowRequest<WorkflowBinding>(`/api/workflow-bindings/${bound.id}`, {
          method: "PATCH",
          body: JSON.stringify({ triggerMode, deliveryMode, maxRepairRounds }),
        });
      }
      if (bound) {
        setBindings((current) => current.map((binding) =>
          binding.id === bound!.id ? bound! : binding));
      }
      return bound;
    }
    if (!sessionId || !versionId) return null;
    // An engine replaces only its own bindings, so a switch between V1 and V2 unbinds first.
    const crossing = conflict !== undefined && isWorkflowV2Id(conflict.id) !== v2;
    if (crossing) {
      await workflowRequest(`/api/workflow-bindings/${conflict.id}`, { method: "DELETE", body: "{}" });
      setBindings((current) => current.filter((binding) => binding.id !== conflict.id));
    }
    const binding = await workflowRequest<WorkflowBinding>("/api/workflow-bindings", {
      method: "POST",
      body: JSON.stringify({
        workflowVersionId: versionId,
        sessionId,
        ...(conflict && !crossing ? { replaceBindingId: conflict.id } : {}),
        triggerMode,
        deliveryMode,
        maxRepairRounds,
      }),
    });
    setBindings((current) => [...current, binding]);
    return binding;
  };

  /** One id per intent, so an answer that got lost and is asked for again starts nothing twice. */
  const requestId = (): string => {
    const key = `${sessionId}:${versionId}:${triggerMode}:${deliveryMode}:${maxRepairRounds}`;
    if (previewIntent.current?.key !== key) {
      previewIntent.current = { key, requestId: crypto.randomUUID() };
    }
    return previewIntent.current.requestId;
  };

  /** V2 reviews the work as it is now: the next round of an open run, or a new run. */
  const submitV2 = async (bindingId: string): Promise<string> => {
    const open = workflowRunsBySession?.get(sessionId)?.find((run) =>
      run.bindingId === bindingId && workflowRunIsOpen(run.status));
    const details = await workflowRequest<WorkflowV2RunDetails>(
      open
        ? `/api/workflows-v2/runs/${encodeURIComponent(open.id)}/submit`
        : `/api/workflows-v2/bindings/${encodeURIComponent(bindingId)}/start`,
      { method: "POST", body: JSON.stringify({ requestId: requestId() }) },
    );
    return details.summary.id;
  };

  const perform = async (preview: boolean): Promise<void> => {
    if (busy) return;
    if (preview && !v2 && !evidenceSubmission.ready) return;
    setBusy(true);
    setError(null);
    setBlockingCard(null);
    try {
      const binding = await create();
      if (!binding) throw new Error("Choose a published version and live session");
      if (existing?.reattachRunId) {
        onClose();
        onRun(existing.reattachRunId);
        return;
      }
      if (!preview) {
        onClose();
        return;
      }
      if (v2) {
        const runId = await submitV2(binding.id);
        previewIntent.current = null;
        onClose();
        onRun(runId);
        return;
      }
      const result = await workflowRequest<{ run: { id: string } }>(
        `/api/workflow-bindings/${binding.id}/submit`,
        {
          method: "POST",
          body: JSON.stringify({
            requestId: requestId(),
            evidence: evidenceSubmission.locators,
          }),
        },
      );
      evidenceDraft.clear();
      previewIntent.current = null;
      onClose();
      onRun(result.run.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not create workflow binding");
      const reviewId = intentCardRefusal(caught);
      setBlockingCard(reviewId ? { sessionId, reviewId } : null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Overlay
      id={OVERLAY_IDS.workflowBinding}
      onClose={onClose}
      className="modal workflow-binding-dialog"
      role="dialog"
      ariaLabel="Bind workflow"
      surfaceRef={tourDialogRef}
      closable={!busy}
    >
      <header className="modal-head">
        <div><p className="workflow-eyebrow">Immutable version binding</p><h2>Bind workflow</h2></div>
        <Tooltip label="Close without binding (Escape)">
          <button className="icon-btn" onClick={onClose} disabled={busy} aria-label="Close">
            <Icon icon={X} size="sm" />
          </button>
        </Tooltip>
      </header>
      <p>
        {v2
          ? "The judges review a copy of the session's work as it is when a round starts. Live sends what they find to the session. Preview types nothing, and you copy the findings yourself."
          : "Preview reviews one immutable evidence snapshot without terminal writes. Live can send one deterministic repair packet after a failed review."}
      </p>
      <label>
        Session
        <Tooltip label="Which live session this workflow will review">
          <select
            value={sessionId}
            disabled={busy || Boolean(target.sessionId)}
            onChange={(event) => {
              resetTouchedOverrides();
              // A different conversation has a different answer to "what is bound here", so the
              // previous session's hand-pick stops standing in the way of hydrating this one.
              versionPickedByHand.current = false;
              onSessionIdChange(event.target.value);
            }}
          >
            <option value="">Choose a live session</option>
            {live.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.agent}</option>)}
          </select>
        </Tooltip>
      </label>
      <label>
        Published workflow
        <Tooltip label="Which published, immutable workflow version to bind">
          <select
            value={versionId}
            disabled={busy || Boolean(target.workflowVersionId)}
            onChange={(event) => {
              resetTouchedOverrides();
              // Recorded before the state write, so a binding fetch settling on the very next
              // tick finds the pick already registered rather than racing it.
              versionPickedByHand.current = true;
              setVersionId(event.target.value);
            }}
          >
            <option value="">Choose a published version</option>
          {/* The selection is not always in the list below, which offers each workflow's
              CURRENT version only. Version history can pin an older one, and a session bound
              before a new version shipped still holds the version it was bound to - the case
              this dialog exists to show. Naming it keeps that binding readable instead of
              rendering a select with nothing chosen over a conversation that is armed. */}
          {versionId
            && !publishable.some((workflow) => workflow.currentVersionId === versionId) && (
              <option value={versionId}>{workflowVersionLabel(versionId, workflows)}</option>
            )}
            {publishable.map((workflow) => (
              <option key={workflow.currentVersionId!} value={workflow.currentVersionId!}>
                {workflowOptionLabel(workflow)}
              </option>
            ))}
          </select>
        </Tooltip>
      </label>
      <div className="workflow-binding-modes">
        <label>
          Trigger
          <Tooltip label={v2
            ? "Choose whether a review starts when the session submits its work, or only when you start it"
            : "Choose whether runs start manually or when Foreman proves completion"}>
            <select
              value={triggerMode}
              disabled={busy}
              onChange={(event) => {
                overridesTouchedRef.current.triggerMode = true;
                setTriggerMode(event.target.value as WorkflowBindingDefaults["triggerMode"]);
              }}
            >
              <option value="manual">Manual</option>
              <option value="foreman_complete" disabled={!v2 && !foremanAllowed}>
                {v2 ? "When the session submits its work" : "Foreman complete"}
              </option>
            </select>
          </Tooltip>
        </label>
        <label>
          Delivery
          <Tooltip label={v2
            ? "Live sends the findings to the session. Preview shows them to you, to copy yourself"
            : "Preview reports a verdict; Live can send a deterministic repair packet"}>
            <select
              value={deliveryMode}
              disabled={busy}
              onChange={(event) => {
                overridesTouchedRef.current.deliveryMode = true;
                setDeliveryMode(event.target.value as WorkflowBindingDefaults["deliveryMode"]);
              }}
            >
              <option value="preview">Preview</option>
              <option value="live" disabled={!liveAllowed}>Live</option>
            </select>
          </Tooltip>
        </label>
        <label>
          Maximum repair rounds
          <input
            type="number"
            min={WORKFLOW_LIMITS.repairRoundsMin}
            max={WORKFLOW_LIMITS.repairRoundsMax}
            value={maxRepairRounds}
            disabled={busy}
            onChange={(event) => {
              overridesTouchedRef.current.maxRepairRounds = true;
              setMaxRepairRounds(Number(event.target.value));
            }}
          />
        </label>
      </div>
      {defaults && (defaults.triggerMode !== "manual" || defaults.deliveryMode !== "preview") && (
        <p className="workflow-binding-existing">
          {v2
            ? `By default this version starts ${defaults.triggerMode === "manual" ? "manually" : "when the session submits its work"}, with ${defaults.deliveryMode} delivery.`
            : `This version defaults to ${defaults.triggerMode.replaceAll("_", " ")} and ${defaults.deliveryMode}.`}
        </p>
      )}
      {deliveryMode === "live" && !liveAllowed && (
        <p className="wf-error" role="alert">
          Live delivery requires Workflow Live mode and this session's repository in the Workflow allowlist.
        </p>
      )}
      {!v2 && triggerMode === "foreman_complete" && !foremanAllowed && (
        <p className="wf-error" role="alert">
          Foreman Complete requires Foreman and a session harness with measured work-queue support.
        </p>
      )}
      {!v2 && triggerMode === "foreman_complete" && session?.queue === null && !promptedWrapupEnabled && (
        <p className="workflow-binding-existing">
          Foreman's prompted trigger is off. Itemless first and later completions require Manual Submit.
        </p>
      )}
      {existing && (
        <p className="workflow-binding-existing">
          {ownsSession(existing) ? "Already bound" : `Ready to reattach (${existing.state})`}
          {" "}to {workflowVersionLabel(existing.workflowVersionId, workflows)}.
          {existing.reattachRunId && " Reattach only opens the run. Submit fresh evidence there to restart checks and judges."}
        </p>
      )}
      {conflict && (
        <p className="workflow-binding-existing">
          This conversation is already bound to{" "}
          {workflowVersionLabel(conflict.workflowVersionId, workflows)}.
          Switching archives that binding and cancels any active run.
        </p>
      )}
      {session && !v2 && stallReason && (
        <WorkflowCompletionStallNotice
          // Keyed by session: switching the Session select between two stalled sessions on
          // the same version must not carry one session's error or in-flight accept to the other.
          key={session.id}
          sessionId={session.id}
          reason={stallReason}
          hasObjective={Boolean(session.goal?.text)}
          reconciling={stallRunUnreconciled(session)}
          disabled={busy}
          unstarted={unstarted}
        />
      )}
      {session && (
        <dl className="workflow-binding-session">
          <div><dt>Session</dt><dd>{session.name}</dd></div>
          <div><dt>Harness</dt><dd>{session.agent}</dd></div>
          <div><dt>Checkout</dt><dd>{session.cwd ?? "unavailable"}</dd></div>
          <div><dt>Branch</dt><dd>{session.gitBranch ?? "unavailable"}</dd></div>
          <div><dt>Conversation</dt><dd>{session.agentSessionId ?? session.id}</dd></div>
          <div>
            <dt>Workflow</dt>
            <dd>{versionId ? workflowVersionLabel(versionId, workflows) : "none selected"}</dd>
          </div>
        </dl>
      )}
      {!v2 && !existing?.reattachRunId && <WorkflowEvidenceComposer
        controller={evidenceDraft}
        scopes={evidenceScopeSet.options}
        disabled={busy}
      />}
      {error && (
        <div className="wf-error-row">
          <p className="wf-error" role="alert">{error}</p>
          {blockingCard && onOpenReview && (
            <Tooltip label="Close this dialog and open the intent card, to accept the proposed intent or keep the current one">
              <button
                type="button"
                className="btn"
                onClick={() => {
                  onClose();
                  onOpenReview(blockingCard.sessionId, blockingCard.reviewId);
                }}
              >
                Open the intent card
              </button>
            </Tooltip>
          )}
        </div>
      )}
      <footer className="modal-foot">
        <Tooltip label="Attach the workflow to this session without starting a run">
          <button className="btn btn-ghost" disabled={busy || !canSubmit} onClick={() => void perform(false)}>
            {conflict ? "Switch workflow" : existing && ownsSession(existing) ? "Update binding" : existing ? "Reattach only" : "Bind only"}
          </button>
        </Tooltip>
        {!existing?.reattachRunId && <Tooltip label={v2
          ? "Attach the workflow and have the judges review the work as it is now"
          : "Attach the workflow and take an evidence snapshot to review now"}>
          <button
            data-dialog-default
            className="btn"
            disabled={busy || !canSubmit || (!v2 && !evidenceSubmission.ready)}
            onClick={() => void perform(true)}
          >
          {busy
            ? v2 ? "Submitting…" : "Capturing…"
            : conflict
              ? "Switch and submit"
              : v2
              ? "Submit now"
              : existing
              ? existing.state === "active" ? "Submit bound version" : "Reattach and submit"
              : "Bind and submit"}
          </button>
        </Tooltip>}
      </footer>
    </Overlay>
  );
}
