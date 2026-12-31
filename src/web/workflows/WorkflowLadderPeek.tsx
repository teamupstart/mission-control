import { workflowDisplayName } from "@shared/workflow-v2/label.ts";
import type { WorkflowRunDetail, WorkflowRunSummary } from "@shared/workflow.ts";
import {
  nodeLabel,
  stageMembers,
  stageSummary,
} from "@shared/workflow-stages.ts";
import { workflowRunLabel, workflowRunTone } from "../components/session-bits.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { isDragSelection } from "../lib/pointer.ts";
import type { PipelineStatus } from "./pipeline-bits.tsx";
import type { InheritedPass } from "./run-model.ts";
import { RepairRoundMeter, WorkflowStageMeter } from "./WorkflowStageMeter.tsx";
import { isRecordedCodeRabbitError, walkWorkflowStages, type StageWalk } from "@shared/workflow-stage-status.ts";
import {
  actionBlockSentence,
  sessionActionRecheckOffered,
  actionWaitSentence,
  checkStatusView,
  deliveryStateView,
  endStatus,
  errorView,
  gateSummaryStatus,
  inspectorGateSentence,
  inspectorGateHeadLabel,
  newestInheritedSource,
  shortSha,
  spentInspectorGateStatus,
  submissionStatus,
  verdictOf,
} from "./run-model.ts";

export interface WorkflowLadderPeekMember {
  key: string;
  name: string;
  status: PipelineStatus;
}

export interface WorkflowLadderPeekView {
  /** The selected stage's stable position, or null for delivery, gate, session, and end views. */
  stageIndex: number | null;
  name: string;
  sub: string | null;
  status: PipelineStatus;
  members: WorkflowLadderPeekMember[];
  sentence: string | null;
  /** `3 stages carried from Round 1 · evidence 1`, or null when this round ran them all. */
  carried: string | null;
}

/** Every stage, and the one rung worth a tile's height. Both engines draw a tile from this. */
export interface WorkflowLadderProjection {
  view: WorkflowLadderPeekView | null;
  stages: StagePeek[] | null;
}

export interface StagePeek {
  index: number;
  name: string;
  sub: string;
  status: PipelineStatus;
  members: WorkflowLadderPeekMember[];
  sentence: string | null;
  degradedSentence: string | null;
}

/**
 * Which rung is worth the tile's one slot.
 *
 * A CARRIED stage sorts as resolved rather than as a wait, and that ordering is the whole
 * correctness of this function on a continuation segment. Carried stages have no attempt in the
 * viewed submission, so before this they fell through to amber `waiting` and won the sort ahead
 * of the action actually running - the tile named "Stage 1", a stage that had already passed
 * and would never run again, while the Pull Request below it was the live work. A tile that
 * points at the wrong rung is worse than one that points at nothing.
 */
export function peekPriority(stage: StagePeek): number {
  if (stage.status.tone === "failed") return 0;
  if (stage.status.tone === "running") return 1;
  if (stage.status.degraded) return 2;
  if (stage.status.skipKind === "carried_pass") return 4;
  if (stage.status.tone === "waiting") return 3;
  return 4;
}

/** The tile's one line about everything this round did not have to run again. */
function carriedLine(passes: readonly InheritedPass[], stages: number): string | null {
  if (stages === 0) return null;
  const source = newestInheritedSource(passes);
  if (!source) return null;
  return `${stages} stage${stages === 1 ? "" : "s"} carried from ${source.roundLabel}`;
}

interface WorkflowLadderStageProjection {
  submission: StageWalk["submission"];
  pipeline: StageWalk["pipeline"];
  attempts: StageWalk["attempts"];
  inherited: StageWalk["inherited"];
  stages: StagePeek[] | null;
}

/**
 * Own the selected submission and its complete stage walk once for both Board representations.
 *
 * The walk itself - which round, each member's status, each stage's fold - is
 * `walkWorkflowStages`, shared with the daemon so the planned home-dispatch inbox draws the same tones.
 * What is added here is only what a person reads: member names and the one sentence per stage.
 */
function projectWorkflowLadderStages(
  detail: WorkflowRunDetail,
): WorkflowLadderStageProjection | null {
  const walk = walkWorkflowStages(detail);
  if (!walk) return null;
  const { submission, pipeline, attempts, inherited, personaNames, actionNames } = walk;
  if (!walk.stages) return { submission, pipeline, attempts, inherited, stages: null };
  const graph = detail.version!.graph;

  const stages = walk.stages.map((walked): StagePeek => {
    let sentence: string | null = null;
    let degradedSentence: string | null = null;
    const members = walked.members.map(({ member, node, attempt, outcome, actionState, status }, memberIndex) => {
      const nodeId = member.nodeId;
      const name = node
        ? nodeLabel(graph, node, personaNames, actionNames)
        : member.kind === "check"
          ? `Command · ${member.slot}`
          : member.kind === "session_action" ? "Missing session action" : "Missing persona";
      const verdict = attempt ? verdictOf(attempt) : null;
      if (sentence === null && verdict?.verdict === "fail") {
        const summary = outcome?.changesRequested ? outcome.review?.diagnostic ?? verdict.summary : verdict.summary;
        sentence = `${name}: ${summary}`;
      }
      if (sentence === null && member.kind === "check" && !status.degraded && isRecordedCodeRabbitError(attempt)) {
        const cause = errorView(attempt?.error)?.sentence;
        if (cause) sentence = `${name}: ${cause}`;
      }
      // The peek shows ONE sentence, and a running action's is the most useful thing on the
      // tile: the stage is moving, so no failure sentence exists to claim the slot, and
      // without this the card reads "Session working" with nothing saying on what.
      if (sentence === null && actionState?.blocked) {
        sentence = `${name}: ${actionBlockSentence(actionState.blocked.code,
          sessionActionRecheckOffered(detail, attempt?.id))}`;
      } else if (sentence === null && actionState?.wait) {
        sentence = `${name}: ${actionWaitSentence(actionState.wait)}`;
      }
      if (degradedSentence === null && status.degraded && outcome) {
        degradedSentence = checkStatusView(outcome.status).sentence;
      }
      return {
        key: nodeId ?? `${walked.index}:${memberIndex}:${name}`,
        name,
        status,
      };
    });
    return {
      index: walked.index,
      name: walked.name,
      sub: stageSummary(walked.stage),
      status: walked.status,
      members,
      sentence,
      degradedSentence,
    };
  });

  return { submission, pipeline, attempts, inherited, stages };
}

export function stagePeekView(stage: StagePeek, carried: string | null): WorkflowLadderPeekView {
  return {
    stageIndex: stage.index,
    name: stage.name,
    sub: stage.sub,
    status: stage.status,
    members: stage.members,
    sentence: stage.sentence ?? stage.degradedSentence,
    carried,
  };
}

/**
 * The stage list and the one rung worth spending Board height on.
 *
 * This is the single Board projection entrypoint. An uncertain delivery wins, then the Inspector
 * gate, then the first failed/running/degraded stage. A healthy run falls through to its next end
 * state. Non-stage cases retain their purpose-built rung and return no stage list.
 */
export function workflowLadderPeekProjection(
  summary: WorkflowRunSummary,
  detail: WorkflowRunDetail,
): WorkflowLadderProjection {
  const uncertain = detail.deliveries.find((delivery) => delivery.state === "uncertain");
  if (uncertain) {
    const view = deliveryStateView(uncertain.state);
    return {
      view: {
        stageIndex: null,
        name: "Repair delivery",
        sub: null,
        status: { tone: "waiting", label: view.label },
        members: [],
        sentence: view.sentence,
        carried: null,
      },
      stages: null,
    };
  }

  const gate = detail.inspectorGate
    && detail.inspectorGate.state.waitReason !== null
    ? detail.inspectorGate
    : null;
  if (gate) {
    const spentStatus = spentInspectorGateStatus(detail);
    const facts = [
      summary.gatePrNumber ? `PR #${summary.gatePrNumber}` : null,
      spentStatus && gate.inspection?.observedHeadSha
        ? `head ${shortSha(gate.inspection.observedHeadSha)}`
        : inspectorGateHeadLabel(detail),
    ].filter((fact): fact is string => fact !== null);
    return {
      view: {
        stageIndex: null,
        name: "GitHub Inspector gate",
        sub: facts.join(" · ") || null,
        status: spentStatus ?? gateSummaryStatus(summary.gate),
        members: [],
        sentence: inspectorGateSentence(detail),
        carried: null,
      },
      stages: null,
    };
  }

  const projection = projectWorkflowLadderStages(detail);
  if (!projection) return { view: null, stages: null };
  const { submission, pipeline, attempts, inherited, stages } = projection;
  const changesRequested = [...attempts.values()]
    .some((attempt) => verdictOf(attempt)?.verdict === "fail");

  if (submission.mode === "inspector_only") {
    return {
      view: {
        stageIndex: null,
        name: "Session",
        sub: "GitHub Inspector-only round",
        status: submissionStatus(submission, changesRequested),
        members: [],
        sentence: null,
        // Counted in STAGES rather than nodes, so the tile and the ladder beside it agree on
        // what a unit is. An Inspector-only round bypasses whole stages at a time.
        carried: carriedLine(
          [...inherited.values()],
          pipeline.stages.filter((stage) => {
            const ids = stageMembers(stage).flatMap((member) =>
              member.nodeId ? [member.nodeId] : []);
            return ids.length > 0 && ids.every((id) => inherited.has(id));
          }).length,
        ),
      },
      stages: null,
    };
  }

  if (!stages) return { view: null, stages: null };

  const carried = carriedLine(
    [...inherited.values()],
    stages.filter((stage) => stage.status.skipKind === "carried_pass").length,
  );
  const active = stages
    .slice()
    .sort((left, right) => peekPriority(left) - peekPriority(right) || left.index - right.index)[0];
  if (active && peekPriority(active) < 4) {
    return { view: stagePeekView(active, carried), stages };
  }

  const end = endStatus(detail, submission, true);
  if (end.tone !== "passed") {
    return {
      view: {
        stageIndex: null,
        name: pipeline.endOutcome,
        sub: null,
        status: end,
        members: [],
        sentence: null,
        carried,
      },
      stages,
    };
  }

  const lastStage = stages.at(-1);
  return lastStage
    ? { view: stagePeekView(lastStage, carried), stages }
    : {
        view: {
          stageIndex: null,
          name: pipeline.endOutcome,
          sub: null,
          status: end,
          members: [],
          sentence: null,
          carried,
        },
        stages,
      };
}

export function workflowLadderPeekView(
  summary: WorkflowRunSummary,
  detail: WorkflowRunDetail,
): WorkflowLadderPeekView | null {
  return workflowLadderPeekProjection(summary, detail).view;
}

export function workflowLadderStages(
  summary: WorkflowRunSummary,
  detail: WorkflowRunDetail,
): StagePeek[] | null {
  return workflowLadderPeekProjection(summary, detail).stages;
}

function glyph(status: PipelineStatus): string {
  if (status.degraded) return "○";
  if (status.tone === "passed") return "✓";
  if (status.tone === "failed") return "×";
  if (status.tone === "running") return "●";
  return "○";
}

function splitSentence(sentence: string): { lead: string | null; rest: string } {
  const colon = sentence.indexOf(":");
  if (colon < 1) return { lead: null, rest: sentence };
  return {
    lead: sentence.slice(0, colon + 1),
    rest: sentence.slice(colon + 1).trimStart(),
  };
}

/**
 * Keep an ordinary primary click on App's single run opener, while preserving the native link
 * contract for opening a run in another tab. The href is the durable fallback; the callback is
 * the in-app path that owns navigation history and any route state worth carrying forward.
 */
function followRunLink(
  event: React.MouseEvent<HTMLAnchorElement>,
  onOpenRun: () => void,
): void {
  event.stopPropagation();
  if (isDragSelection(window.getSelection())) {
    event.preventDefault();
    return;
  }
  if (
    event.button !== 0
    || event.metaKey
    || event.ctrlKey
    || event.shiftKey
    || event.altKey
  ) return;
  event.preventDefault();
  onOpenRun();
}

export function WorkflowLadderPeek({ detail, ...props }: {
  summary: WorkflowRunSummary;
  detail: WorkflowRunDetail;
  onOpenRun: () => void;
  progressMeter?: boolean;
  workflowDetails?: boolean;
}): React.JSX.Element {
  return <WorkflowLadderPeekCard {...props} projection={workflowLadderPeekProjection(props.summary, detail)} />;
}

export function WorkflowLadderPeekCard({
  summary,
  projection,
  onOpenRun,
  progressMeter = false,
  workflowDetails = true,
}: {
  summary: WorkflowRunSummary;
  projection: WorkflowLadderProjection;
  onOpenRun: () => void;
  progressMeter?: boolean;
  /**
   * Whether this peek states WHY - the objection, block or wait sentence.
   *
   * The Board card's `workflowDetails` Display item, which ships off. The projection above
   * is unchanged either way: which rung is consequential, what its members are doing and
   * which stages were carried are all facts about progress, and only the sentence naming a
   * reviewer's reasoning is somebody else's reading on somebody else's card.
   */
  workflowDetails?: boolean;
}): React.JSX.Element {
  const name = workflowDisplayName({ name: summary.workflowName, engine: summary.engine });
  const view = projection.view;
  const stages = progressMeter ? projection.stages : null;
  const showMeter = view !== null && stages !== null;
  const sentence = workflowDetails && view?.sentence ? splitSentence(view.sentence) : null;
  return (
    <Tooltip label={`Open ${name} v${summary.workflowVersion} in Runs`}>
      <a
        href={`#/runs/${encodeURIComponent(summary.id)}`}
        className={`wf-tile-peek workflow-${view?.status.tone ?? workflowRunTone(summary)}`}
        aria-label={`Open ${name} v${summary.workflowVersion} workflow run: ${workflowRunLabel(summary)}`}
        onClick={(event) => followRunLink(event, onOpenRun)}
      >
        <header className="wf-tile-peek-head">
          <span className="wf-tile-peek-name">⌁ {name}</span>
          <span className="wf-tile-peek-version">v{summary.workflowVersion}</span>
          <span className={`wf-tile-peek-runstate workflow-${workflowRunTone(summary)}`}>
            {workflowRunLabel(summary)}
          </span>
          {!showMeter && (
            <span className="wf-tile-peek-round">R{summary.round} / {summary.maxRepairRounds}</span>
          )}
        </header>
        {showMeter ? (
          <>
            <WorkflowStageMeter summary={summary} stages={stages} active={view} />
            {sentence && (
              <p className="wf-tile-peek-sentence">
                {sentence.lead && <strong>{sentence.lead}</strong>} {" "}
                {sentence.rest}
              </p>
            )}
          </>
        ) : view ? (
          <div className="wf-tile-peek-rung">
            <div className="wf-tile-peek-row">
              <span className="wf-tile-peek-title">
                <strong>{view.name}</strong>
                {view.sub && <span>{view.sub}</span>}
              </span>
              <span className="wf-tile-peek-state">{view.status.label}</span>
            </div>
            {view.members.length > 0 && (
              <div className="wf-tile-peek-members">
                {view.members.map((member) => (
                  <span className={`workflow-${member.status.tone}`} key={member.key}>
                    <span aria-hidden>{glyph(member.status)}</span> {member.name}
                  </span>
                ))}
              </div>
            )}
            {sentence && (
              <p className="wf-tile-peek-sentence">
                {sentence.lead && <strong>{sentence.lead}</strong>}{" "}
                {sentence.rest}
              </p>
            )}
            {/* Last, and outside the rung's own reading: it is about the stages this tile is
                NOT showing, so putting it above the active rung would answer a question the
                reader has not asked yet. */}
            {view.carried && (
              <p className="wf-tile-peek-carried">
                <span className="wf-carried-tick" aria-hidden>✓</span> {view.carried}
              </p>
            )}
          </div>
        ) : (
          <p className="wf-tile-peek-unavailable">This workflow has no stage-shaped preview.</p>
        )}
      </a>
    </Tooltip>
  );
}

export function WorkflowLadderPeekPlaceholder({
  summary,
  error = false,
  onOpenRun,
  progressMeter = false,
}: {
  summary: WorkflowRunSummary;
  error?: boolean;
  onOpenRun: () => void;
  progressMeter?: boolean;
}): React.JSX.Element {
  const name = workflowDisplayName({ name: summary.workflowName, engine: summary.engine });
  return (
    <Tooltip label={`Open ${name} v${summary.workflowVersion} in Runs`}>
      <a
        href={`#/runs/${encodeURIComponent(summary.id)}`}
        className={`wf-tile-peek workflow-${workflowRunTone(summary)} is-placeholder`}
        aria-label={`Open ${name} v${summary.workflowVersion} workflow run: ${workflowRunLabel(summary)}`}
        onClick={(event) => followRunLink(event, onOpenRun)}
      >
        <header className="wf-tile-peek-head">
          <span className="wf-tile-peek-name">⌁ {name}</span>
          <span className="wf-tile-peek-version">v{summary.workflowVersion}</span>
          <span className={`wf-tile-peek-runstate workflow-${workflowRunTone(summary)}`}>
            {workflowRunLabel(summary)}
          </span>
          {!progressMeter && (
            <span className="wf-tile-peek-round">R{summary.round} / {summary.maxRepairRounds}</span>
          )}
        </header>
        {progressMeter && <RepairRoundMeter summary={summary} />}
        <p className="wf-tile-peek-unavailable">
          {error ? "Stage detail is unavailable." : "Loading the current stage…"}
        </p>
      </a>
    </Tooltip>
  );
}
