import { useCallback, useMemo } from "react";
import { CircleDot, MoreHorizontal } from "lucide-react";
import type {
  SessionActionWaitReason,
  WorkflowCheckOutcome,
  WorkflowVersion,
} from "@shared/workflow.ts";
import {
  nodeLabel,
  projectStages,
  stageMemberKey,
  stageMembers,
  stageName,
  stageSeamGate,
  stageSummary,
  type StageNode,
} from "@shared/workflow-stages.ts";
import {
  CarriedProvenance,
  ElapsedClock,
  InspectorFooter,
  PipelineFrame,
  ReviewerRow,
  StageCard,
  StageSeam,
  TerminusCard,
  type ElapsedSpan,
  type PipelineStatus,
} from "./pipeline-bits.tsx";
import { WorkflowCanvas } from "./WorkflowCanvas.tsx";
import { Icon } from "../components/Icon.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import {
  carriedStageStatus,
  carriedStatus,
  checkAttemptStatus,
  newestInheritedSource,
  reviewerStatus,
  sessionActionStatus,
  stageElapsed,
  stageStatus,
  type InheritedPass,
} from "./run-model.ts";
import { moveWorkflowStageSelection } from "./run-navigation.ts";
import { useTourTargetRef } from "../tour/target-context.tsx";
import { useNow } from "../useNow.ts";
import type { QueuedCheckFate } from "@shared/workflow-stage-status.ts";

/** A reviewer or Command whose current attempt has settled and has worklist data to inspect. */
function opensReviewWorklist(raw: string | undefined): boolean {
  return raw === "pass"
    || raw === "fail"
    || raw === "completed"
    || raw === "error"
    || raw === "cancelled";
}

/** A stage member whose run has finished and whose Review worklist record can be opened. */
function completedReviewWorklist(raw: string | undefined): boolean {
  return raw !== "cancelled" && opensReviewWorklist(raw);
}

function PipelineActionsMenu({
  label,
  onFeedback = null,
  feedbackActive = false,
  onToggleDisabled = null,
  onToggleDefault,
  defaultDisabled,
  disabled = false,
}: {
  label: string;
  onFeedback?: (() => void) | null;
  feedbackActive?: boolean;
  onToggleDisabled?: (() => void) | null;
  onToggleDefault?: () => void;
  defaultDisabled?: boolean;
  disabled?: boolean;
}): React.JSX.Element | null {
  if (!onFeedback && !onToggleDisabled && !onToggleDefault) return null;
  const close = (target: HTMLElement): void => {
    target.closest("details")?.removeAttribute("open");
  };
  return (
    <details className="wf-pipeline-item-menu">
      <Tooltip label={`Actions for ${label}`}>
        <summary
          role="button"
          aria-haspopup="menu"
          aria-label={`Actions for ${label}`}
        >
          <Icon icon={MoreHorizontal} size="sm" />
        </summary>
      </Tooltip>
      <div className="wf-pipeline-item-menu-pop" role="menu" aria-label={`Actions for ${label}`}>
        {onFeedback && (
          <Tooltip label={`${feedbackActive ? "Edit" : "Add"} run-specific critical feedback for ${label}`}>
            <button type="button" role="menuitem" onClick={(event) => { close(event.currentTarget); onFeedback(); }}>
              {feedbackActive ? "Edit critical feedback" : "Add critical feedback"}
            </button>
          </Tooltip>
        )}
        {onToggleDisabled && (
          <Tooltip label={`${disabled ? "Enable" : "Disable"} ${label} for this workflow run`}>
            <button type="button" role="menuitem" onClick={(event) => { close(event.currentTarget); onToggleDisabled(); }}>
              {disabled ? "Enable for this run" : "Disable for this run"}
            </button>
          </Tooltip>
        )}
        {onToggleDefault && (
          <Tooltip label={`Change the default for ${label}. This run keeps its current setting.`}>
            <button type="button" role="menuitem" onClick={(event) => { close(event.currentTarget); onToggleDefault(); }}>
              {defaultDisabled ? "Enable" : "Disable"} for new runs on this binding
            </button>
          </Tooltip>
        )}
      </div>
    </details>
  );
}

/**
 * The run, drawn on the pipeline its author drew.
 *
 * The same leaves the editor uses (`pipeline-bits.tsx`), fed the immutable published graph
 * and a node-id -> runtime status map the reader already computed. That sameness is the
 * point of the whole migration: an operator authored Session -> stage -> End and watches
 * Session -> stage -> End, rather than authoring one shape and reading a wall of sections
 * headed by node ids.
 *
 * A version whose graph is NOT stage-expressible still renders - on the read-only canvas
 * this surface used before, with the same statuses. Hand-built graphs predate stages and a
 * run of one must not become unwatchable; the canvas is the fallback the plan's adopted
 * decision 2 keeps alive for exactly this.
 */
export function RunPipeline({
  version,
  statuses,
  session,
  end,
  metaFor,
  checkOutcomeFor,
  inherited,
  elapsed,
  onOpenRound,
  actionWaitFor,
  inspectorDetail = null,
  inspectorStatus = null,
  repair,
  disabledNodeIds,
  queuedFate = "waiting",
  disabledChipFor,
  onToggleNodes,
  defaultDisabledNodeIds = [],
  onToggleCheckDefault,
  directiveFor,
  onOpenPersonaDirective,
  onOpenNode,
  onOpenStage,
}: {
  version: WorkflowVersion;
  /** Node id -> runtime status, scoped to the round being viewed. */
  statuses: Record<string, string>;
  session: PipelineStatus;
  end: PipelineStatus;
  /** The `runner · model` line for one reviewer, or null when nothing ran yet. */
  metaFor: (nodeId: string) => string | null;
  /**
   * The outcome a check RECORDED, which the attempt state cannot supply.
   *
   * A skipped or unavailable check still finishes as a passing attempt, so without this the
   * chip would report "Passed" for a command that was never spawned. Optional so the canvas
   * fallback and older callers keep compiling; a caller that omits it simply loses the
   * distinction rather than asserting the wrong half of it.
  */
  checkOutcomeFor?: (nodeId: string) => WorkflowCheckOutcome | null;
  /**
   * Node id -> the earlier round's pass this round carries rather than re-earning.
   *
   * Computed by the caller, which is the only party holding the whole run: whether a node was
   * legitimately not re-run is a question about SUBMISSIONS - the continuation chain, or an
   * Inspector-only bypass - and this component is deliberately scoped to one round's statuses.
   */
  inherited?: ReadonlyMap<string, InheritedPass>;
  /**
   * Node id -> how long it has run in the viewed round (`elapsedSpansFor`). A node absent here
   * draws no clock: it has not launched, or this round carried it rather than running it.
   */
  elapsed?: ReadonlyMap<string, ElapsedSpan>;
  /** Scrub the reader to the round a carried stage passed in. Absent leaves it unlinked. */
  onOpenRound?: (submissionId: string) => void;
  /**
   * What a session action node is waiting FOR, when it is waiting.
   *
   * Read off the durable attempt by the caller rather than derived here, because it is the
   * runtime's own answer: the difference between "sent" and "the session read it" is a
   * transcript byte offset the daemon recorded, and nothing in a node status map can
   * reconstruct it.
   */
  actionWaitFor?: (nodeId: string) => SessionActionWaitReason | null;
  /** The Inspector wait sentence for the fixed footer, or null when there is no gate. */
  inspectorDetail?: string | null;
  /** The gate's chip for the footer. Absent draws the footer without one. */
  inspectorStatus?: PipelineStatus | null;
  repair: string | null;
  /**
   * Verdict node ids the operator disabled FOR THIS RUN. Absent reads as none. Drives the
   * row's red treatment, its ⊘ mark and the toggle's direction - the control's CURRENT
   * state - never the member's chip, which stays the viewed round's history.
   */
  disabledNodeIds?: readonly string[];
  /**
   * What can become of a Command still queued in the viewed round, so its chip does not say it
   * is waiting for a slot when it is held with the run or will never start. See `queuedCheckFate`.
   */
  queuedFate?: QueuedCheckFate;
  /**
   * The Disabled chip for one member, or null when the viewed round's real outcome must
   * show (see `disabledStatusFor`). Owned by the caller because deciding it takes the
   * round's attempts, which this component deliberately never holds.
   */
  disabledChipFor?: (nodeId: string) => PipelineStatus | null;
  /** Toggle the per-run auto-pass from a member or stage actions menu. */
  defaultDisabledNodeIds?: readonly string[];
  onToggleCheckDefault?: (nodeId: string, disabled: boolean) => void;
  onToggleNodes?: (nodeIds: string[], disabled: boolean) => void;
  /** Active persistent feedback for one Persona node of this run. */
  directiveFor?: (nodeId: string) => boolean;
  /** Open the run-scoped feedback editor. Supplied only while the run is live. */
  onOpenPersonaDirective?: (nodeId: string) => void;
  /** Select one settled reviewer or Command in the review worklist below the pipeline. */
  onOpenNode?: (nodeId: string) => void;
  /** Load the completed stage's recorded member details in the review worklist. */
  onOpenStage?: (nodeIds: readonly string[]) => void;
}): React.JSX.Element {
  const graph = version.graph;
  const pipeline = useMemo(() => projectStages(graph), [graph]);
  // Memoised for the reason `WorkflowLibrary` memoises its own: the canvas lists this in the
  // dependency array of the projection it syncs into React Flow's store from an effect, so a
  // fresh closure per render re-runs that sync per render.
  /** The guided tours' handle on THIS strip - one run's real state, not the authored graph.
   * Two tours read it under their own namespaces, so the element carries one merged
   * callback; the workflows tour's stage-level beats resolve inside this registration. */
  const libraryTourStripRef = useTourTargetRef<HTMLDivElement>("library:run-pipeline-strip");
  const workflowsTourStripRef = useTourTargetRef<HTMLDivElement>("workflows:run-pipeline");
  const tourStripRef = useCallback((element: HTMLDivElement | null) => {
    libraryTourStripRef(element);
    workflowsTourStripRef(element);
  }, [libraryTourStripRef, workflowsTourStripRef]);
  const labelFor = useCallback(
    (node: StageNode): string => nodeLabel(graph, node, []),
    [graph],
  );
  const nodes = useMemo(
    () => new Map(graph.nodes.map((node) => [node.id, node])),
    [graph],
  );
  const disabledSet = useMemo(
    () => new Set(disabledNodeIds ?? []),
    [disabledNodeIds],
  );
  // One clock for the whole strip, and it ticks only while something is live: a finished
  // round re-renders nothing once a second, and every clock on screen reads the same instant.
  const now = useNow([...(elapsed?.values() ?? [])].some((span) => span.finishedAt === null));

  if (!pipeline) {
    return (
      <div className="wf-run-graph">
        <p className="wf-run-graph-note">
          This version was drawn freehand rather than as stages, so the run is shown on its
          graph.
        </p>
        <WorkflowCanvas
          graph={graph}
          personas={[]}
          labelFor={labelFor}
          readOnly
          compact
          nodeStatuses={statuses}
        />
      </div>
    );
  }

  const personaNames = graph.nodes.flatMap((node) =>
    node.kind === "persona" && "persona" in node
      ? [{ id: node.persona.sourcePersonaId, name: node.persona.name }]
      : []);
  // A published action node carries its snapshot, so this list is always complete for a
  // version - no live catalog is consulted, and a library edit cannot rename a stage in a
  // run that already happened.
  const actionNames = graph.nodes.flatMap((node) =>
    node.kind === "session_action" && "action" in node
      ? [{ id: node.action.sourceSessionActionId, name: node.action.name }]
      : []);

  /** Focus one authored stage inside this strip and reveal it without moving the page further. */
  const focusStage = (source: HTMLElement, index: number): void => {
    const next = source.closest(".wf-pipeline-strip")
      ?.querySelector<HTMLElement>(`[data-focus-key="run-stage:${index}"]`);
    next?.focus({ preventScroll: true });
    next?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  /**
   * A run stage is one keyboard stop. Arrows and Tab walk the authored stages; Enter opens
   * recorded detail only after every member has a completed item in the Review worklist.
   */
  const onStageKeyDown = (
    event: React.KeyboardEvent<HTMLElement>,
    index: number,
    nodeIds: readonly string[],
    openable: boolean,
  ): void => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter") {
      if (!openable || !onOpenStage) return;
      event.preventDefault();
      onOpenStage(nodeIds);
      return;
    }
    if (
      event.key !== "ArrowUp"
      && event.key !== "ArrowDown"
      && event.key !== "ArrowLeft"
      && event.key !== "ArrowRight"
      && event.key !== "Tab"
    ) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = moveWorkflowStageSelection(
      pipeline.stages.length,
      index,
      event.key,
      event.shiftKey,
    );
    // Tab may leave either end of the strip normally. Arrows stay owned by the strip so an
    // edge press cannot fall through to the Runs rail and select a different workflow.
    if (next === null) {
      if (event.key !== "Tab") event.preventDefault();
      return;
    }
    event.preventDefault();
    focusStage(event.currentTarget, next);
  };

  return (
    <PipelineFrame ariaLabel="Workflow run pipeline" repair={repair} stripRef={tourStripRef}>
      <TerminusCard
        kind="session"
        name="Session"
        subtitle="Submits the work"
        status={session}
      />
      <StageSeam gate="submitted" />
      {pipeline.stages.map((stage, index) => {
        const members = stageMembers(stage).map((member) => {
          const node = member.nodeId ? nodes.get(member.nodeId) : undefined;
          const name = member.kind === "check"
            // A check's row carries the bare slot and its own chip, the way the editor draws
            // it - `nodeLabel` would supply "Check · test", which the chip would then say
            // again. A Persona keeps the snapshot name the version was published with.
            ? member.slot
            : node
              ? nodeLabel(graph, node, personaNames, actionNames)
              : member.kind === "session_action" ? "Missing session action" : "Missing persona";
          // A session action is never disable-able. The per-run auto-pass converts an
          // attempt into a PASS, and `WorkflowManager` scopes the whole feature to
          // `isVerdictNode` - so offering the toggle here would send a request the server
          // refuses, on a node that has no verdict to force in the first place.
          const togglable = member.kind !== "session_action";
          const disabled = togglable && member.nodeId ? disabledSet.has(member.nodeId) : false;
          const directiveActive = member.kind === "persona" && Boolean(
            member.nodeId && directiveFor?.(member.nodeId),
          );
          const openWorklist = member.kind !== "session_action"
            && member.nodeId
            && onOpenNode
            && opensReviewWorklist(statuses[member.nodeId])
            ? () => onOpenNode(member.nodeId!)
            : null;
          const carried = member.nodeId ? inherited?.get(member.nodeId) ?? null : null;
          // A carried member did not run in this round, so it has no time of its own here.
          const span = member.nodeId && !carried ? elapsed?.get(member.nodeId) ?? null : null;
          return {
            key: member.nodeId ?? `${index}:${stageMemberKey(member)}`,
            nodeId: member.nodeId,
            kind: member.kind,
            name,
            togglable,
            disabled,
            directiveActive,
            openWorklist,
            carried,
            span,
            meta: member.nodeId ? metaFor(member.nodeId) : null,
            status: carried
              ? carriedStatus(carried.roundLabel)
              // The chip is the viewed round's history: Disabled only when the auto-pass
              // will convert (or synthesized) this node's attempt, never over an outcome the
              // round already reached - a recorded failure painted as Disabled would claim
              // the toggle rewrote it. The row's red treatment carries the control's state.
              //
              // An action reports LIFECYCLE, never a verdict, and gets its OWN status table
              // rather than borrowing either evaluator's. A "Passed" chip on a node that judged
              // nothing is the failure this third branch avoids, and routing it through
              // `reviewerStatus` would also flatten every stage of a waiting turn into the one
              // word "Waiting".
              : (togglable && member.nodeId ? disabledChipFor?.(member.nodeId) ?? null : null)
                ?? (member.kind === "session_action"
                  ? sessionActionStatus(
                      member.nodeId ? statuses[member.nodeId] : undefined,
                      member.nodeId ? actionWaitFor?.(member.nodeId) ?? null : null,
                    )
                  : member.kind === "check"
                    ? checkAttemptStatus(
                        member.nodeId ? statuses[member.nodeId] : undefined,
                        member.nodeId ? checkOutcomeFor?.(member.nodeId) ?? null : null,
                        member.slot ?? null,
                        // The same clock the chip's stopwatch reads, so what the tooltip says
                        // agrees with the number beside it and advances with it.
                        span && span.finishedAt === null ? Math.max(0, now - span.startedAt) : null,
                        queuedFate,
                      )
                    : reviewerStatus(member.nodeId ? statuses[member.nodeId] : undefined)),
          };
        });
        // The stage toggle needs every member addressable AND switchable; a projection member
        // without a node id (a compile-time placeholder), or a session action, leaves the
        // stage header unswitchable rather than half-switching it.
        const stageToggleNodeIds = members.flatMap((member) =>
          member.togglable && member.nodeId ? [member.nodeId] : []);
        const stageDisabled = members.length > 0 && members.every((member) => member.disabled);
        const stageTitle = stageName(stage, index, personaNames, actionNames);
        const stagePersonaNodeIds = members.flatMap((member) =>
          member.kind === "persona" && member.nodeId ? [member.nodeId] : []);
        const stageFeedbackNodeId = stagePersonaNodeIds.length === 1
          ? stagePersonaNodeIds[0]!
          : null;
        const openStageFeedback = stageFeedbackNodeId && onOpenPersonaDirective
          ? () => onOpenPersonaDirective(stageFeedbackNodeId)
          : null;
        // A stage header is an unambiguous worklist target only when it contains one settled
        // reviewer or Command. Multi-member stages keep their member rows as the precise clicks.
        const stageWorklistMember = members.length === 1 && members[0]?.openWorklist
          ? members[0]
          : null;
        const openStage = stageWorklistMember?.openWorklist ?? openStageFeedback;
        const openStageLabel = stageWorklistMember
          ? `Show ${stageWorklistMember.name} in the review worklist`
          : openStageFeedback
            ? `${members.some((member) => member.directiveActive) ? "Edit" : "Add"} critical feedback for ${stageTitle}`
            : null;
        // A stage is carried only when EVERY member was. A stage half of whose members ran
        // here is a stage that ran, and folding it to "Not re-run" would hide live work.
        const carriedPasses = members.flatMap((member) => member.carried ? [member.carried] : []);
        const stageCarried = members.length > 0 && carriedPasses.length === members.length;
        const carriedSource = stageCarried ? newestInheritedSource(carriedPasses) : null;
        const displayStatus = stageCarried
          ? carriedStageStatus(carriedPasses.map((pass) => pass.roundLabel))
          : stageStatus(members.map((member) => member.status), stage.kind);
        // Authored kind does not decide whether Enter works. Each member's settled worklist
        // state does, so Commands such as test and lint behave exactly like completed Persona
        // stages, while an unfinished or action-only stage never advertises a dead action.
        const stageWorklistNodeIds = members.flatMap((member) =>
          member.kind !== "session_action"
          && member.nodeId
          && completedReviewWorklist(statuses[member.nodeId])
            ? [member.nodeId]
            : []);
        const opensWorklist = Boolean(onOpenStage)
          && stageWorklistNodeIds.length === members.length;
        const stageSpan = stageElapsed(members.map((member) => member.span));
        return (
          <div className="wf-pipeline-slot" key={`stage:${index}`}>
            <StageCard
              name={stageTitle}
              subtitle={stageSummary(stage)}
              status={displayStatus}
              elapsed={stageSpan ? <ElapsedClock span={stageSpan} now={now} /> : null}
              header={{
                tabIndex: 0,
                focusKey: `run-stage:${index}`,
                ariaLabel: [
                  stageTitle,
                  `Stage ${index + 1} of ${pipeline.stages.length}`,
                  displayStatus.label,
                  opensWorklist ? "Press Enter to load this stage in the review worklist" : null,
                ].filter(Boolean).join(", "),
                onKeyDown: (event) =>
                  onStageKeyDown(event, index, stageWorklistNodeIds, opensWorklist),
              }}
              carried={stageCarried}
              footer={carriedSource
                ? (
                    <CarriedProvenance
                      roundLabel={carriedSource.roundLabel}
                      onOpen={onOpenRound
                        ? () => onOpenRound(carriedSource.submission.id)
                        : null}
                    />
                  )
                : null}
              disabled={stageDisabled}
              hasDirective={members.some((member) => member.directiveActive)}
              onOpen={openStage}
              openLabel={openStageLabel}
              actions={<PipelineActionsMenu
                label={stageTitle}
                onFeedback={openStageFeedback}
                feedbackActive={members.some((member) => member.directiveActive)}
                disabled={stageDisabled}
                onToggleDisabled={onToggleNodes && stageToggleNodeIds.length === members.length
                  ? () => onToggleNodes(stageToggleNodeIds, !stageDisabled)
                  : null}
              />}
            >
              <ul className="wf-pipeline-members">
                {members.map((member) => (
                  <ReviewerRow
                    key={member.key}
                    kind={member.kind}
                    name={member.name}
                    meta={member.meta}
                    status={member.status}
                    elapsed={member.span ? <ElapsedClock span={member.span} now={now} /> : null}
                    disabled={member.disabled}
                    hasDirective={member.directiveActive}
                    notice={member.directiveActive
                      ? (
                          <span className="wf-pipeline-directive-mark">
                            <Icon icon={CircleDot} size="xs" /> Critical feedback active
                          </span>
                        )
                      : null}
                    onOpen={member.openWorklist
                      ?? (member.kind === "persona" && member.nodeId && onOpenPersonaDirective
                        ? () => onOpenPersonaDirective(member.nodeId!)
                        : null)}
                    openLabel={member.openWorklist
                      ? `Show ${member.name} in the review worklist`
                      : member.kind === "persona"
                        ? `${member.directiveActive ? "Edit" : "Add"} critical feedback for ${member.name}`
                        : null}
                    actions={<PipelineActionsMenu
                      label={member.name}
                      onFeedback={member.kind === "persona" && member.nodeId && onOpenPersonaDirective
                        ? () => onOpenPersonaDirective(member.nodeId!)
                        : null}
                      feedbackActive={member.directiveActive}
                      disabled={member.disabled}
                      defaultDisabled={defaultDisabledNodeIds.includes(member.nodeId ?? "")}
                      onToggleDefault={onToggleCheckDefault && member.kind === "check" && member.nodeId
                        ? () => onToggleCheckDefault(member.nodeId!, !defaultDisabledNodeIds.includes(member.nodeId!))
                        : undefined}
                      onToggleDisabled={onToggleNodes && member.togglable && member.nodeId
                        ? () => onToggleNodes([member.nodeId!], !member.disabled)
                        : null}
                    />}
                  />
                ))}
              </ul>
            </StageCard>
            <StageSeam gate={stageSeamGate(stage)} />
          </div>
        );
      })}
      {pipeline.stages.length === 0 && <StageSeam />}
      <TerminusCard
        kind="end"
        name={pipeline.endOutcome}
        subtitle="Terminal outcome"
        status={end}
      />
      {/* The same footer the author saw, now carrying the run's own gate state. Drawn from
          the VERSION's policy rather than the workflow's, so a run pinned to an older version
          shows the gate that version was published with. */}
      <InspectorFooter
        policy={version.completionPolicy}
        status={inspectorStatus}
        detail={inspectorDetail}
      />
    </PipelineFrame>
  );
}
