import { useCallback, useEffect, useId, useRef, useState } from "react";
import { isWorkflowV2Id } from "@shared/workflow-v2/lists.ts";
import { inspectorRetry } from "@shared/workflow-recovery-moves.ts";
import { useNow } from "../useNow.ts";
import { isRecordedCodeRabbitError, queuedCheckFate } from "@shared/workflow-stage-status.ts";
import { Check, ChevronDown, Circle, CircleDot, Workflow, X } from "lucide-react";
import type { Session } from "@shared/types.ts";
import type { WorkflowRunDetail, WorkflowRunSummary } from "@shared/workflow.ts";
import {
  nodeLabel,
  projectStages,
  stageMemberKey,
  stageMembers,
  stageName,
  stageSummary,
} from "@shared/workflow-stages.ts";
import { duration } from "../lib/format.ts";
import { useCopyFeedback } from "../lib/clipboard.ts";
import { api } from "../lib/api.ts";
import {
  retroCallView,
  retroOffer,
  retroOutcome,
  type RetroCall,
} from "../lib/retro-offer.ts";
import {
  WorkflowChip,
  workflowRunTone,
} from "../components/session-bits.tsx";
import { isDragSelection, isSurfaceClick } from "../lib/pointer.ts";
import { Icon } from "../components/Icon.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { Keycap } from "../components/Keycap.tsx";
import { CarriedProvenance, Rung, type PipelineStatus } from "./pipeline-bits.tsx";
import {
  actionBlockSentence,
  sessionActionRecheckOffered,
  actionWaitSentence,
  carriedStageStatus,
  carriedStatus,
  checkOutcomeOf,
  checkAttemptStatus,
  checkStatusView,
  deliveryStateView,
  disabledStatusFor,
  endStatus,
  errorView,
  inheritedAttempts,
  inheritedPasses,
  inspectorGateSentence,
  inspectorFooterStatus,
  inspectorOnlyRoundSentence,
  latestAttemptsFor,
  newestInheritedSource,
  nodeStatusesForSubmission,
  reviewerStatus,
  runStatusLabel,
  selectedSubmission,
  sessionActionProgress,
  sessionActionStatus,
  shortSha,
  stageStatus,
  spentInspectorGateStatus,
  submissionStatus,
  verdictMeta,
  verdictOf,
  workflowFeedbackText,
} from "./run-model.ts";
import {
  copyFeedbackAction,
  deliveryResolutionActions,
  inspectorGateActions,
  runActionTooltip,
  type RunActionDescriptor,
  type RunActionId,
  type WorkflowDeliveryResolution,
} from "./run-actions.ts";
import { useRunActions } from "./run-action-store.ts";
import {
  WorkflowConfirmModal,
  type WorkflowConfirmRequest,
} from "./WorkflowConfirmModal.tsx";
import { workflowRequest } from "./workflowApi.ts";
import {
  createWorkflowLoadAcknowledgement,
  createWorkflowLoadCommitBarrier,
  createWorkflowRefreshQueue,
} from "./workflow-load-commit.ts";
import { useWorkflowRunDetail } from "./useWorkflowRunDetail.ts";
import {
  WorkflowLadderPeek,
  WorkflowLadderPeekPlaceholder,
} from "./WorkflowLadderPeek.tsx";

interface WorkflowLadderProps {
  /**
   * A semantic ref the HOST may attach to this ladder's panel.
   *
   * Two hosts draw this component - a session's Workflows tab and every Board tile - so which
   * ladder a guided tour means is the host's to say rather than this renderer's. Absent
   * everywhere else, and the panel's element, class, and accessible name are the same either
   * way.
   */
  sectionRef?: React.Ref<HTMLElement>;
  summary: WorkflowRunSummary;
  detail: WorkflowRunDetail;
  onOpenRun: () => void;
  onCopyFeedback?: () => void;
  onRecheckInspector?: () => void;
  onPreparePr?: () => void;
  onOpenPr?: () => void;
  onResolveDelivery?: (
    deliveryId: string,
    action: WorkflowDeliveryResolution,
  ) => void;
  feedbackCopied?: boolean;
  actionError?: string | null;
  /** A settled outcome worth stating - today, a retro that became a backlog task. */
  actionNotice?: string | null;
  /**
   * The retro offer for the session this run is reviewing, or null when it is not offered.
   *
   * Handed DOWN rather than derived here, and that is the point of the prop: the condition is
   * a fact about the SESSION (has anyone corrected it, has its review finished) and this
   * component holds a run. Deriving it from run detail alone would make the ladder disagree
   * with the console footer beside it about the same session.
   */
  retro?: RunActionDescriptor | null;
  /** Deliver the retro. Absent means the host cannot, so nothing is drawn. */
  onRetro?: () => void;
  /** `detail.binding.sessionId !== null`; never inferred from the viewed Session. */
  sessionBound: boolean;
  isPending?: (id: RunActionId) => boolean;
}

function StatusGlyph({ status }: { status: PipelineStatus }): React.JSX.Element {
  if (status.degraded) return <Icon icon={Circle} size="xs" />;
  if (status.tone === "passed") return <Icon icon={Check} size="xs" />;
  if (status.tone === "failed") return <Icon icon={X} size="xs" />;
  if (status.tone === "running") return <Icon icon={CircleDot} size="xs" />;
  return <Icon icon={Circle} size="xs" />;
}

function LadderAction({
  descriptor,
  pending,
  danger = false,
  onClick,
}: {
  descriptor: RunActionDescriptor;
  pending: boolean;
  danger?: boolean;
  onClick: () => void;
}): React.JSX.Element {
  const disabled = descriptor.disabled || pending;
  return (
    <Tooltip label={runActionTooltip(descriptor, pending)}>
      <button
        className={`btn wf-ladder-action${danger ? " btn-danger-ghost" : ""}`}
        type="button"
        disabled={disabled}
        onClick={onClick}
      >
        {descriptor.label}
      </button>
    </Tooltip>
  );
}

/**
 * One workflow run, projected onto a compact vertical reading of its authored stages.
 *
 * This is deliberately a pure renderer. Fetch ownership stays in `WorkflowLadderPanel`, so
 * tests and later phases can provide literal run detail without opening a second client path.
 */
export function WorkflowLadder({
  summary,
  detail,
  onOpenRun,
  onCopyFeedback,
  onRecheckInspector,
  onPreparePr,
  onOpenPr,
  onResolveDelivery,
  feedbackCopied = false,
  actionError = null,
  actionNotice = null,
  retro = null,
  onRetro,
  sessionBound,
  sectionRef,
  isPending = () => false,
}: WorkflowLadderProps): React.JSX.Element {
  // `pending` is false on purpose, and it is not an oversight. That flag is the shared
  // run-action store's, keyed by RUN, and this request has no run - the descriptor carries
  // its own `disabled` while the POST is in flight and its label says "Sending…". Reading the
  // store here would ask a question about a different action and answer this one with it.
  const retroAction = retro && onRetro
    ? <LadderAction descriptor={retro} pending={false} onClick={onRetro} />
    : null;
  const submission = selectedSubmission(detail, null);
  const attempts = latestAttemptsFor(detail, submission?.id ?? null);
  const statuses = nodeStatusesForSubmission(detail, submission?.id ?? null);
  // A queued Command's tooltip says how long it has waited, so the ladder holds one ticking
  // clock for as long as any member is queued and none otherwise. Without it the number would
  // stay at whatever the last data update left, through a wait that can last half an hour.
  const now = useNow(Object.values(statuses).includes("queued"));
  const pipeline = detail.version ? projectStages(detail.version.graph) : null;

  if (pipeline === null) {
    return (
      <section className="wf-ladder-fallback" aria-label="Workflow run" ref={sectionRef}>
        <WorkflowChip run={summary} onOpen={onOpenRun} />
        {/* Offered here too. A run whose version cannot be projected still belongs to a
            session that was corrected and reviewed, and the offer is about that session -
            withholding it because this component could not draw a graph would hide the
            prompt on exactly the runs an operator is already unhappy with. */}
        {retroAction}
        <Tooltip label="Open this workflow in Runs">
          <button className="wf-ladder-open" type="button" onClick={onOpenRun}>
            Open run
          </button>
        </Tooltip>
      </section>
    );
  }

  const graph = detail.version!.graph;
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const personaNames = graph.nodes.flatMap((node) =>
    node.kind === "persona" && "persona" in node
      ? [{ id: node.persona.sourcePersonaId, name: node.persona.name }]
      : []);
  const actionNames = graph.nodes.flatMap((node) =>
    node.kind === "session_action" && "action" in node
      ? [{ id: node.action.sourceSessionActionId, name: node.action.name }]
      : []);
  const calls = detail.llmCalls ?? [];
  const changesRequested = [...attempts.values()]
    .some((attempt) => verdictOf(attempt)?.verdict === "fail");
  const session = submissionStatus(submission, changesRequested);
  const end = endStatus(detail, submission, true);
  const inspectorOnly = submission?.mode === "inspector_only";
  // Both shapes that leave a node without an attempt of its own, through the one derivation
  // the runs monitor uses. The ladder has no scrubber, so its provenance line names the round
  // without linking to it - "Open run" is the route to the round itself.
  const inherited = inheritedPasses(detail, submission);
  // The wider set behind it, for rows that need the nearest recorded OUTCOME rather than a pass.
  const inheritedOutcomes = inheritedAttempts(detail, submission);
  const gate = detail.inspectorGate
    && detail.inspectorGate.state.waitReason !== null
    ? detail.inspectorGate
    : null;
  // The VERSION's policy, not the workflow's and not the gate's liveness: a run is pinned to
  // the version it was published from, so the footer it shows is the one that version ends
  // with, whatever the draft has since become.
  const inspectorPolicy = detail.version?.completionPolicy.kind === "inspector";
  const uncertain = detail.deliveries.find((delivery) => delivery.state === "uncertain");
  const delivery = uncertain ? deliveryStateView(uncertain.state) : null;
  const feedbackAction = copyFeedbackAction(detail, feedbackCopied);
  const gateActions = inspectorGateActions(detail);
  const spentGateStatus = spentInspectorGateStatus(detail);

  return (
    <section
      className="wf-ladder-panel"
      aria-label={`${summary.workflowName} workflow stages`}
      ref={sectionRef}
    >
      <header className="wf-ladder-head">
        <span className="wf-ladder-name">
          <Icon icon={Workflow} size="sm" />
          {summary.workflowName}
        </span>
        <span className="wf-ladder-version">v{summary.workflowVersion}</span>
        <span className={`wf-ladder-runstate workflow-${workflowRunTone(summary)}`}>
          {runStatusLabel(summary.status)}
        </span>
        <span className="wf-ladder-round">
          round {summary.round} / {summary.maxRepairRounds}
          {/* Only when there IS one, and stated as evidence rather than folded into the
              round counter: a segment costs no repair budget, so adding it to the left of
              that slash would report a run as closer to its limit than it is. */}
          {(summary.segment ?? 0) > 0 && ` · evidence ${(summary.segment ?? 0) + 1}`}
        </span>
      </header>

      {inspectorOnly && (
        <p className="wf-ladder-bypass">{inspectorOnlyRoundSentence()}</p>
      )}

      <ul className="wf-ladder">
        <Rung name="Session" status={session} terminal />

        {pipeline.stages.map((stage, index) => {
          const members = stageMembers(stage).map((member) => {
            const nodeId = member.nodeId;
            const node = nodeId ? nodes.get(nodeId) : undefined;
            const attempt = nodeId ? attempts.get(nodeId) : undefined;
            const carried = nodeId ? inherited.get(nodeId) ?? null : null;
            // The nearest recorded outcome, not the carried PASS: an unconfigured command
            // records `skipped`, so reading this from the pass map would strip the sentence
            // that explains why the row is amber.
            const previous = nodeId ? inheritedOutcomes.get(nodeId) : undefined;
            const outcome = attempt
              ? checkOutcomeOf(attempt)
              : previous ? checkOutcomeOf(previous.attempt) : null;
            // The runs monitor's override, read-only here and under the same boundary: a
            // switched-off gate the round has not reached reads Disabled, while an outcome
            // this round already recorded keeps its real chip on the session tile too. An
            // action is never in that set - the feature is scoped to `isVerdictNode` - so
            // asking is skipped rather than relying on it to answer null.
            //
            // A session action then reads its OWN lifecycle table, which is the same one the
            // run monitor uses: it has no pass/fail outcome to colour, and either evaluator's
            // table would print an earned-looking word for a node that judged nothing.
            // Not gated on `waiting`. A BLOCK is recorded as `state: "error"` carrying the
            // same observation record plus its code, so gating here on the waiting state
            // made the one sentence explaining why an action stopped unreachable on the
            // surface whose whole job is to carry it.
            const actionState = member.kind === "session_action" && attempt
              ? sessionActionProgress(attempt)
              : null;
            const status = carried
              ? carriedStatus(carried.roundLabel)
              : (member.kind === "session_action"
                ? null
                : disabledStatusFor(detail.run.disabledNodeIds, nodeId, attempt))
                ?? (member.kind === "session_action"
                  ? sessionActionStatus(
                      nodeId ? statuses[nodeId] : undefined,
                      actionState?.wait ?? null,
                    )
                  : member.kind === "check"
                    ? checkAttemptStatus(nodeId ? statuses[nodeId] : undefined, outcome, member.slot ?? null,
                      attempt ? Math.max(0, now - attempt.createdAt) : null,
                      queuedCheckFate(detail, submission?.id ?? null))
                    : reviewerStatus(nodeId ? statuses[nodeId] : undefined));
            const name = node
              ? nodeLabel(graph, node, personaNames, actionNames)
              : member.kind === "check"
                ? `Command · ${member.slot}`
                : member.kind === "session_action" ? "Missing session action" : "Missing persona";
            const verdict = attempt ? verdictOf(attempt) : null;
            const meta = attempt ? verdictMeta(attempt, calls) : null;
            return { member, name, attempt, outcome, status, verdict, meta, actionState, carried };
          });
          const carriedPasses = members.flatMap((member) => member.carried ? [member.carried] : []);
          const stageCarried = members.length > 0 && carriedPasses.length === members.length;
          const carriedSource = stageCarried ? newestInheritedSource(carriedPasses) : null;
          const status = stageCarried
            ? carriedStageStatus(carriedPasses.map((pass) => pass.roundLabel))
            : stageStatus(members.map((member) => member.status), stage.kind);
          const objection = members.find((member) => member.verdict?.verdict === "fail");
          const repeatOffenders = status.tone === "failed"
            ? (detail.repeatOffenders ?? []).filter((offender) =>
                stageMembers(stage).some((member) => member.nodeId === offender.nodeId))
            : [];

          return (
            <Rung
              key={stage.kind === "evaluation" && stage.joinId !== null
                ? stage.joinId
                : `stage:${index}`}
              name={stageName(stage, index, personaNames, actionNames)}
              sub={stageSummary(stage)}
              status={status}
              carried={stageCarried}
            >
              {/* EVERY member, whatever the stage folded to. A stage that hid its rows once it
                  passed threw away the only thing that says who passed it: "All passed" beside
                  `3 reviewers` names none of the three, and the reviewers are the evidence. The
                  Runs monitor has always listed every member unconditionally
                  (`wf-pipeline-members`), so a collapsing ladder also meant two readings of one
                  run disagreeing about how much of it is knowable. The Board tile's compact case
                  is served by a purpose-built view instead - `WorkflowLadderPeek`, which is what
                  a collapsed tile shows - so the full ladder is only ever reached by the
                  Workflows tab or by an explicit `Show full workflow`, and both of those asked
                  for all of it. Guarded on length only so a memberless stage emits no empty
                  list. */}
              {members.length > 0 && (
                <ul className="wf-ladder-members">
                  {members.map((member) => {
                    // One note slot, two sources. A check explains a gate that advanced
                    // without running; an action explains what the run is waiting for, or
                    // why it stopped. The ladder is the Board's compact view, so this is
                    // often the only place an operator sees the reason at all.
                    const commandError = member.member.kind === "check" && !member.status.degraded
                      && isRecordedCodeRabbitError(member.attempt)
                      ? errorView(member.attempt?.error)?.sentence : null;
                    const checkExplanation = commandError ?? (member.status.degraded
                      && member.outcome
                      ? checkStatusView(member.outcome.status).sentence
                      : member.actionState?.blocked
                        ? actionBlockSentence(member.actionState.blocked.code,
                          sessionActionRecheckOffered(detail, member.attempt?.id))
                        : member.actionState?.wait
                          ? actionWaitSentence(member.actionState.wait)
                          : null);
                    const meta = member.meta
                      ? [
                          member.verdict
                            ? `${Math.round(member.verdict.confidence * 100)}% confident`
                            : null,
                          member.meta.durationMs === null
                            ? null
                            : duration(member.meta.durationMs),
                          member.meta.costUsd === null
                            ? null
                            : `$${member.meta.costUsd.toFixed(4)}`,
                        ].filter((part): part is string => part !== null).join(" · ")
                      : "";
                    return (
                      <li
                        className={`wf-ladder-member workflow-${member.status.tone}`}
                        key={member.member.nodeId ?? `${index}:${stageMemberKey(member.member)}`}
                      >
                        <span className="wf-ladder-member-row">
                          <span className="wf-ladder-member-mark" aria-hidden>
                            <StatusGlyph status={member.status} />
                          </span>
                          <span className="wf-ladder-member-name">{member.name}</span>
                          {member.status.tooltip ? (
                            <Tooltip label={member.status.tooltip} focusable>
                              <span
                                className="wf-ladder-member-state wf-status-explained"
                              >
                                {member.status.label}
                              </span>
                            </Tooltip>
                          ) : (
                            <span className="wf-ladder-member-state">{member.status.label}</span>
                          )}
                        </span>
                        {meta && <span className="wf-ladder-member-meta">{meta}</span>}
                        {checkExplanation && (
                          <span className="wf-ladder-member-note">{checkExplanation}</span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {/* UNDER the members, which is where the runs monitor puts it too. The members are
                  the evidence of the pass this line is citing, so the line reads as their
                  conclusion rather than as a heading over rows it does not describe - and one
                  placement across both surfaces keeps a reader who moves between them from
                  meeting two arrangements of the same three facts. */}
              {carriedSource && <CarriedProvenance roundLabel={carriedSource.roundLabel} />}
              {objection?.verdict?.verdict === "fail" && (
                <p className="wf-ladder-why">
                  <strong>{objection.name}:</strong> {objection.outcome?.changesRequested
                    ? objection.outcome.review?.diagnostic ?? objection.verdict.summary
                    : objection.verdict.summary}
                </p>
              )}
              {repeatOffenders.map((offender) => (
                <p className="wf-ladder-repeat" key={offender.nodeId}>
                  {offender.personaName} has failed {offender.rounds} rounds running.
                </p>
              ))}
              {status.tone === "failed" && changesRequested && onCopyFeedback && (
                <div className="wf-ladder-actrow">
                  <LadderAction
                    descriptor={feedbackAction}
                    pending={false}
                    onClick={onCopyFeedback}
                  />
                </div>
              )}
            </Rung>
          );
        })}

        {delivery && uncertain && (
          <Rung
            name={uncertain.kind === "session_action" ? "Session action delivery" : "Repair delivery"}
            status={{ tone: "waiting", label: delivery.label }}
          >
            <p className="wf-ladder-sentence">{delivery.sentence}</p>
            {onResolveDelivery && (
              <div className="wf-ladder-actrow">
                {deliveryResolutionActions(uncertain, sessionBound).map((action) => (
                  <LadderAction
                    key={action.id}
                    descriptor={action}
                    pending={isPending(action.id)}
                    danger={action.confirm.danger}
                    onClick={() => onResolveDelivery(action.deliveryId, action.resolution)}
                  />
                ))}
              </div>
            )}
          </Rung>
        )}

        <Rung
          name={pipeline.endOutcome}
          status={end}
          terminal
          pending={end.tone === "waiting"}
        />

        {/* AFTER the End, and drawn from the version's completion policy rather than from
            whether the gate currently has something to say. Inspector claims a run that has
            already reached graph success, so a ladder that showed it above End told the
            reader the two happen the other way round - and one that appeared only while the
            gate was waiting made the final step of an approved run vanish the moment it
            passed.

            It carries no `sub`. Every other rung's sub says what the stage HOLDS; this one
            would say "completion policy", which the Fixed badge beside it and the sentence
            below it already say twice - and a third label is what pushed this row past the
            Board's ~200px column at the Electron window's minimum width. */}
        {inspectorPolicy && (
          <Rung
            name="GitHub Inspector"
            status={spentGateStatus ?? inspectorFooterStatus(summary.gate)}
            fixed
          >
            <p className="wf-ladder-sentence">
              {gate
                ? inspectorGateSentence(detail)
                : "Reviews the finished pull request once the workflow succeeds."}
            </p>
            {/* The FACTS and the buttons stay gated on a live gate, even though the rung no
                longer is. Making the rung unconditional was the point of the footer; moving
                its body with it printed `pull request: not resolved · target head: not
                pinned · posture: unknown` beside a permanently disabled Open PR from the
                first submission of every Inspector workflow - three unknowns and a dead
                control, for a gate the run has not reached. */}
            {gate && (
              <dl className="wf-ladder-meta">
                <div>
                  <dt>pull request</dt>
                  <dd>{summary.gatePrNumber ? `#${summary.gatePrNumber}` : "not resolved"}</dd>
                </div>
                <div>
                  <dt>{spentGateStatus ? "last workflow head" : "target head"}</dt>
                  <dd>{shortSha(spentGateStatus
                    ? gate.state.failedHeadSha ?? gate.state.targetHeadSha
                    : summary.gateHeadShort) ?? "not pinned"}</dd>
                </div>
                {spentGateStatus && (
                  <div>
                    <dt>current Inspector head</dt>
                    <dd>{shortSha(gate.inspection?.observedHeadSha) ?? "not observed"}</dd>
                  </div>
                )}
                <div>
                  <dt>posture</dt>
                  <dd>{summary.reviewPosture ?? "unknown"}</dd>
                </div>
              </dl>
            )}
            {gate && (onPreparePr || onRecheckInspector || onOpenPr) && (
              <div className="wf-ladder-actrow">
                {gateActions.map((action) => {
                  const callback = action.kind === "prepare-pr"
                    ? onPreparePr
                    : action.kind === "recheck-inspector"
                      ? onRecheckInspector
                      : onOpenPr;
                  if (!callback) return null;
                  return (
                    <LadderAction
                      key={action.id}
                      descriptor={action}
                      pending={isPending(action.id)}
                      onClick={callback}
                    />
                  );
                })}
              </div>
            )}
          </Rung>
        )}
      </ul>

      {actionError && (
        <p className="wf-ladder-action-error" role="alert">{actionError}</p>
      )}
      {actionNotice && (
        <p className="wf-ladder-action-notice" role="status">{actionNotice}</p>
      )}

      <div className="wf-ladder-actrow">
        {/* In the ladder's own action row rather than inside the Inspector rung, even though
            the Inspector finishing is what makes the moment. A rung is a stage of the graph
            and this acts on no stage - it types into the session - and the rung is drawn only
            for an inspector-policy version, which would have hidden the offer on every other
            kind of workflow the same session could be bound to. */}
        {retroAction}
        <Tooltip label="Open this workflow in Runs">
          <button className="wf-ladder-open" type="button" onClick={onOpenRun}>
            Open run
          </button>
        </Tooltip>
      </div>
    </section>
  );
}

export interface WorkflowTileDisclosureState {
  /**
   * Whether the tile is VISIBLY showing the expanded ladder, already resolved by the host.
   *
   * Not the raw disclosure state, and the distinction is the whole reason this is documented.
   * The host owns every precondition on it - today the `workflowDetails` Display item, which
   * an operator can switch off while a tile is already expanded - and settles them into this
   * one boolean before handing it over. The tile's own `workflow-expanded` class, which
   * reserves the layout space, and this panel's `is-expanded` content state have to be the
   * SAME decision; two separately written conjunctions would be two decisions, and the first
   * change to the condition would strand a reserved-but-empty tile behind a collapsed panel.
   * See `SessionTile`'s `workflowVisiblyExpanded`, which is that owner.
   */
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  /**
   * A click that landed on this panel's own surface rather than on a control inside it.
   *
   * The panel still refuses to let such a click bubble to the tile - an expanded ladder is
   * tall enough that "anywhere in here opens the console" would fire on every miss - so the
   * host says here what its background should mean instead. Null keeps the old silence.
   */
  onSurfaceClick?: (() => void) | null;
}

function WorkflowTileDisclosure({
  run,
  detail,
  onOpenRun,
  expanded,
  onExpandedChange,
  onSurfaceClick = null,
  progressMeter = false,
  workflowDetails = true,
  regionId,
  loadError = false,
  children,
}: {
  run: WorkflowRunSummary;
  detail: WorkflowRunDetail | null;
  onOpenRun: () => void;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onSurfaceClick?: (() => void) | null;
  progressMeter?: boolean;
  workflowDetails?: boolean;
  regionId: string;
  loadError?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  /*
   * The section stays even with the details item off, and that is deliberate rather than
   * left over. It is what stops a click inside the panel from bubbling to the tile - a
   * miss would otherwise open the console - and what asks the host what its own background
   * means. Only the row of controls and the expansion it drives are the operator's choice.
   *
   * `expanded` is read as given rather than re-derived against `workflowDetails`. It arrives
   * already resolved - see `WorkflowTileDisclosureState.expanded` - so "is this tile showing
   * the ladder" has exactly one author, the host, which is the only place every precondition
   * on it is in scope. `workflowDetails` is still read below, for a different question.
   */
  return (
    <section
      className={`tile-workflow-disclosure${expanded ? " is-expanded" : ""}`}
      // A pointer convenience: the board's arrow keys move the cursor and the ladder's own
      // "Open run" control follows the run, so the unnamed section stays presentational.
      role="presentation"
      // The stop stays: this panel is the tallest thing on a tile, and letting a stray click
      // inside it bubble would make every miss open the console. What changes is that a miss
      // is no longer nothing - the host is asked what its own surface means, and only for
      // clicks no control inside here already answers.
      onClick={(event) => {
        event.stopPropagation();
        if (!onSurfaceClick) return;
        if (isDragSelection(window.getSelection())) return;
        if (!isSurfaceClick(event.target as Element | null)) return;
        onSurfaceClick();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <div className="tile-workflow-content" id={regionId}>
        {expanded
          ? children
          : detail
            ? (
                <WorkflowLadderPeek
                  summary={run}
                  detail={detail}
                  onOpenRun={onOpenRun}
                  progressMeter={progressMeter}
                  workflowDetails={workflowDetails}
                />
              )
            : (
                <WorkflowLadderPeekPlaceholder
                  summary={run}
                  error={loadError}
                  onOpenRun={onOpenRun}
                  progressMeter={progressMeter}
                />
              )}
      </div>
      {/* The ROW's own question, and it is not the one `expanded` answers: the control is
          drawn whenever the operator has the details item on, open or closed. That is why
          `workflowDetails` still travels separately from the resolved flag above. */}
      {workflowDetails && (
        <div className="tile-workflow-disclosure-row">
          <Tooltip label={expanded
            ? "Return to the consequential workflow rung"
            : "Show every workflow stage and action inside this Board tile"}>
            <button
              className="tile-workflow-disclosure-btn"
              type="button"
              aria-controls={regionId}
              aria-expanded={expanded}
              onClick={() => onExpandedChange(!expanded)}
            >
              <span className="tile-workflow-chevron" aria-hidden>
                <Icon icon={ChevronDown} size="xs" />
              </span>
              <Keycap action="expand" />
              {expanded ? "Collapse workflow" : "Show full workflow"}
            </button>
          </Tooltip>
          <span className="tile-workflow-disclosure-hint">
            {expanded ? "The active rung stays in context" : "Expand this tile in place"}
          </span>
        </div>
      )}
    </section>
  );
}

export function WorkflowLadderPanel({
  run,
  onOpenRun,
  tileDisclosure = null,
  stageDetail = "load",
  progressMeter = false,
  workflowDetails = true,
  session = null,
  sectionRef,
}: {
  run: WorkflowRunSummary;
  onOpenRun: () => void;
  /** Forwarded to the ladder. See `WorkflowLadderProps.sectionRef`. */
  sectionRef?: React.Ref<HTMLElement>;
  tileDisclosure?: WorkflowTileDisclosureState | null;
  /**
   * Where the stage detail comes from.
   *
   * `"load"`, the default, is every real host: the panel fetches the run by id and draws
   * the live ladder or its cropped peek. `"summary"` is for a host that has a run SUMMARY
   * and no run - the Board card preview in Settings mounts a real tile against a fixture
   * session, and its run does not exist. Without this the preview would GET a run id the
   * daemon can only 404, every time an operator opens Settings, to arrive at the same
   * placeholder this draws directly. The summary carries the workflow's name, version, run
   * state and round, which is the shape the card's Workflow item actually governs.
   */
  stageDetail?: "load" | "summary";
  /** Use the Board's whole-pipeline meter instead of its single-rung fallback. */
  progressMeter?: boolean;
  /**
   * Whether this host offers the run's REASONS: the expand/collapse control that opens the
   * full ladder in place, and the peek's one sentence about what objected or what the run is
   * waiting on.
   *
   * The Board card's own `workflowDetails` Display item, and true everywhere else. It is one
   * flag rather than two because the two are one reading: a card that states no reason has
   * nowhere useful for "why" to come from, and a card that offers no way in has no business
   * starting the sentence. Defaults true so the session pane, which has a whole tab of
   * height to spend, is unaffected by a preference about card density.
   */
  workflowDetails?: boolean;
  /**
   * The session this run is reviewing, when the host already renders it.
   *
   * Only the retro offer reads it, and only because that offer is conditioned on facts this
   * run does not carry - whether a human corrected the session, and what its own Inspector
   * chip says. Both hosts of this panel draw the session anyway, so nothing is fetched for it;
   * null simply means no offer, which is what a surface with no session can honestly say.
   */
  session?: Session | null;
}): React.JSX.Element {
  const disclosureRegionId = useId();
  const [refreshRevision, setRefreshRevision] = useState(0);
  // `resetOn` carries what the `[run.id]` effect below used to do by hand for this flag.
  const feedbackCopy = useCopyFeedback({ resetOn: run.id });
  const [localError, setLocalError] = useState<string | null>(null);
  /**
   * The retro request, keyed by the SESSION it is about rather than by the run.
   *
   * Every other transient here belongs to the run and is cleared when `run.id` changes. This
   * one does not: `api.runRetro` takes a session id, is offered on sessions with no run at
   * all, and a new round starting in the background changes nothing about a request already
   * in flight to that session's pane.
   *
   * That distinction is the whole reason it is a keyed record and not a boolean. A bare
   * `retroBusy` sat in the run-scoped reset regime and belonged to neither: left out of the
   * reset it outlived what the panel was showing, and put INTO the reset it would re-enable
   * the button mid-flight and let a second click type a second retro packet into the same
   * session. Keying it by session makes both questions answerable - "is one in flight FOR
   * THIS SESSION", and "is this outcome about the session I am looking at".
   */
  const [retroCall, setRetroCall] = useState<RetroCall | null>(null);
  const [confirm, setConfirm] = useState<WorkflowConfirmRequest | null>(null);
  const mounted = useRef(false);
  const refreshGeneration = useRef(0);
  const refreshCommit = useRef(createWorkflowLoadCommitBarrier());
  const refreshAcknowledgement = useRef(createWorkflowLoadAcknowledgement());
  const refreshQueue = useRef(createWorkflowRefreshQueue());
  const performRefresh = useCallback((): Promise<void> => {
    if (!mounted.current) return Promise.resolve();
    const generation = ++refreshGeneration.current;
    const committed = refreshCommit.current.waitFor(generation);
    setRefreshRevision(generation);
    return committed;
  }, []);
  const requestRefresh = useCallback(
    (): Promise<void> => refreshQueue.current.enqueue(performRefresh),
    [performRefresh],
  );
  // A null run id is what tells the hook not to fetch, so `"summary"` costs no request at
  // all rather than firing one and ignoring its answer.
  const v2 = isWorkflowV2Id(run.id);
  const summaryOnly = stageDetail === "summary" || v2;
  const state = useWorkflowRunDetail(
    summaryOnly ? null : run.id,
    run.updatedAt + refreshRevision,
  );
  const controller = useRunActions(run.id, requestRefresh);

  useEffect(() => {
    mounted.current = true;
    // The barrier is created once and never replaced, so the one seen here is the one to release.
    const commit = refreshCommit.current;
    return () => {
      mounted.current = false;
      commit.release();
    };
  }, []);
  useEffect(() => {
    // React can run the prior ready-state effect after requestRefresh registers a waiter but
    // before useWorkflowRunDetail publishes loading. Require this generation's loading render
    // before its later ready/error render may release the shared action guard.
    if (refreshAcknowledgement.current.observe(
      refreshRevision,
      state.state === "loading",
    )) refreshCommit.current.commit(refreshRevision);
  }, [refreshRevision, state]);
  useEffect(() => {
    refreshCommit.current.release();
    setLocalError(null);
    setConfirm(null);
    // `retroCall` is deliberately NOT reset here. It is about the session, which has not
    // changed - this panel is mounted under a session-keyed parent - so clearing it would
    // either drop the answer to a click the operator just made, or, mid-flight, re-enable a
    // button whose second press sends a second retro. It is filtered by session id at the
    // render site instead, which is the honest form of the same intent.
  }, [run.id]);

  // A V2 run has its own page and its own details, so it shows where it stands and a link there.
  if (v2) return <WorkflowLadderPeekPlaceholder summary={run} onOpenRun={onOpenRun} />;

  // `summaryOnly` lands here too - the hook reports `loading` forever for a null id - and
  // takes the same shape with the placeholder's settled wording rather than a spinner that
  // is waiting for nothing.
  if (state.state === "loading") {
    const feedback = (
      <section className="wf-ladder-feedback" aria-busy={!summaryOnly}>
        {summaryOnly ? "Stage detail is unavailable." : "Loading workflow stages…"}
      </section>
    );
    return tileDisclosure
      ? (
          <WorkflowTileDisclosure
            run={run}
            detail={null}
            onOpenRun={onOpenRun}
            expanded={tileDisclosure.expanded}
            onExpandedChange={tileDisclosure.onExpandedChange}
            onSurfaceClick={tileDisclosure.onSurfaceClick ?? null}
            progressMeter={progressMeter}
            workflowDetails={workflowDetails}
            regionId={disclosureRegionId}
            loadError={summaryOnly}
          >
            {feedback}
          </WorkflowTileDisclosure>
        )
      : feedback;
  }
  if (state.state === "error") {
    const feedback = (
      <section className="wf-ladder-feedback" role="alert">
        <p className="wf-ladder-error">{state.message}</p>
        <Tooltip label="Open this workflow in Runs">
          <button className="wf-ladder-open" type="button" onClick={onOpenRun}>
            Open run
          </button>
        </Tooltip>
      </section>
    );
    return tileDisclosure
      ? (
          <WorkflowTileDisclosure
            run={run}
            detail={null}
            onOpenRun={onOpenRun}
            expanded={tileDisclosure.expanded}
            onExpandedChange={tileDisclosure.onExpandedChange}
            onSurfaceClick={tileDisclosure.onSurfaceClick ?? null}
            progressMeter={progressMeter}
            workflowDetails={workflowDetails}
            regionId={disclosureRegionId}
            loadError
          >
            {feedback}
          </WorkflowTileDisclosure>
        )
      : feedback;
  }
  const detail = state.detail;
  const sessionBound = detail.binding.sessionId !== null;
  const copyFeedback = (): void => {
    setLocalError(null);
    // Into `localError` rather than rendered from `feedbackCopy.error`, so this panel keeps ONE
    // error line with last-write-wins. Two sources for one `<p>` is how a stale copy refusal
    // ends up masking the sentence from whatever the operator did next.
    void feedbackCopy.copy(() => workflowFeedbackText(detail))
      .then(({ error }) => {
        // Named, because this panel's error line sits well below the button and the reason
        // `copyText` throws describes the mechanism rather than what was being copied.
        if (error !== null) setLocalError(`Could not copy workflow feedback. ${error}`);
      });
  };
  const runPost = (
    id: RunActionId,
    path: string,
    body: (requestId: string) => object,
  ): void => {
    setLocalError(null);
    controller.run(id, (requestId) => workflowRequest(path, {
      method: "POST",
      body: JSON.stringify(body(requestId)),
    }));
  };
  const resolveDelivery = (
    deliveryId: string,
    resolution: WorkflowDeliveryResolution,
  ): void => {
    const target = detail.deliveries.find((item) => item.id === deliveryId);
    if (!target) return;
    const action = deliveryResolutionActions(target, sessionBound)
      .find((candidate) => candidate.resolution === resolution);
    if (!action || action.disabled) return;
    setConfirm({
      ...action.confirm,
      onConfirm: () => runPost(
        action.id,
        `/api/workflow-deliveries/${encodeURIComponent(deliveryId)}/resolve`,
        (requestId) => ({
          requestId,
          resolution,
          ...(action.confirm.requirePhrase
            ? { confirmation: action.confirm.requirePhrase }
            : {}),
          ...(resolution === "discard_and_new_round" && detail.binding.sessionId
            ? {
                expectedSessionId: detail.binding.sessionId,
                expectedNoteKey: detail.binding.noteKey,
              }
            : {}),
        }),
      ),
    });
  };
  const prUrl = detail.inspectorGate?.state.prUrl ?? null;
  /**
   * The retro offer as a ladder control, or null.
   *
   * `id` is a `RunActionId` only so `LadderAction` can share the shared pending helper's
   * shape; it is deliberately NOT registered with the run-action store. That store keys
   * in-flight state and request ids by RUN, and this request carries no run at all - it POSTs
   * to a session route that takes no body and no `requestId`, and it is offered on sessions
   * with no run. Borrowing the store would have filed a session's action under a run's key
   * and made a second surface's identical offer look already-pending.
   */
  const offer = session ? retroOffer(session, run) : null;
  // Only this session's own call is ever read, so a record left over from a session this
  // panel is no longer showing can neither disable its button nor claim its outcome.
  const call = retroCallView(retroCall, session?.id);
  const sending = call.sending;
  const retro = offer
    ? {
        id: "retro",
        label: sending ? "Sending…" : offer.label,
        tooltip: offer.tooltip,
        disabled: sending,
      }
    : null;
  const runRetro = (): void => {
    if (!session || sending) return;
    const sessionId = session.id;
    setRetroCall({ sessionId, status: "sending", message: null });
    setLocalError(null);
    // `sessionId` is captured rather than re-read off `session` in the callback: the props
    // may have moved on by the time this settles, and an outcome has to be filed under the
    // session it was actually requested for.
    void api.runRetro(sessionId).then((result) => {
      setRetroCall(result.ok
        ? { sessionId, status: "sent", message: retroOutcome(result) }
        : {
            sessionId,
            status: "failed",
            message: result.error ?? "Could not start a retro for this session",
          });
    });
  };
  const ladder = (
    <WorkflowLadder
      summary={run}
      detail={detail}
      sectionRef={sectionRef}
      onOpenRun={onOpenRun}
      retro={retro}
      onRetro={session ? runRetro : undefined}
      actionNotice={call.notice}
      onCopyFeedback={copyFeedback}
      onPreparePr={() => runPost(
        "prepare-pr",
        `/api/workflow-runs/${encodeURIComponent(run.id)}/prepare-pr`,
        (requestId) => ({ requestId }),
      )}
      onRecheckInspector={() => runPost(
        "recheck-inspector",
        `/api/workflow-runs/${encodeURIComponent(run.id)}/recheck-inspector`,
        (requestId) => ({ requestId, ...inspectorRetry(detail) }),
      )}
      onOpenPr={() => {
        if (prUrl) window.open(prUrl, "_blank", "noopener,noreferrer");
      }}
      onResolveDelivery={resolveDelivery}
      feedbackCopied={feedbackCopy.copied}
      actionError={localError ?? call.error ?? controller.error}
      sessionBound={sessionBound}
      isPending={controller.isPending}
    />
  );
  return (
    <>
      {tileDisclosure
        ? (
            <WorkflowTileDisclosure
              run={run}
              detail={detail}
              onOpenRun={onOpenRun}
              expanded={tileDisclosure.expanded}
              onExpandedChange={tileDisclosure.onExpandedChange}
              onSurfaceClick={tileDisclosure.onSurfaceClick ?? null}
              progressMeter={progressMeter}
              workflowDetails={workflowDetails}
              regionId={disclosureRegionId}
            >
              {ladder}
            </WorkflowTileDisclosure>
          )
        : ladder}
      {confirm && (
        <WorkflowConfirmModal request={confirm} onClose={() => setConfirm(null)} />
      )}
    </>
  );
}
