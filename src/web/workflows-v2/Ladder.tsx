import { useId } from "react";
import { Workflow } from "lucide-react";
import type { WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";
import { workflowDisplayName } from "@shared/workflow-v2/label.ts";
import type { WorkflowRunSummary } from "@shared/workflow.ts";
import { workflowRunLabel, workflowRunTone } from "../components/session-bits.tsx";
import { Icon } from "../components/Icon.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { Rung, StatusGlyph } from "../workflows/pipeline-bits.tsx";
import { WorkflowTileDisclosure, type WorkflowTileDisclosureState } from "../workflows/WorkflowTileDisclosure.tsx";
import { memberSaid, v2LadderProjection, v2Stages } from "./ladder.ts";
import { useV2Details } from "./useV2Details.ts";
import { waitingSentence } from "./waiting.ts";

interface LadderPanelProps {
  run: WorkflowRunSummary;
  onOpenRun: () => void;
  sectionRef?: React.Ref<HTMLElement>;
  tileDisclosure: WorkflowTileDisclosureState | null;
  progressMeter: boolean;
  workflowDetails: boolean;
}

/**
 * A V2 run on a session: every stage in its Workflows tab, the one that matters on its Board tile.
 * A session moves on to its next run, and that one starts without the last one's details or error.
 */
export function WorkflowV2LadderPanel(props: LadderPanelProps): React.JSX.Element {
  return <LadderPanel key={props.run.id} {...props} />;
}

function LadderPanel({ run, onOpenRun, sectionRef, tileDisclosure, progressMeter, workflowDetails }: LadderPanelProps): React.JSX.Element {
  const regionId = useId();
  const { details, error } = useV2Details(run.id, run.updatedAt);
  const ladder = details
    ? <WorkflowV2Ladder summary={run} details={details} onOpenRun={onOpenRun} sectionRef={sectionRef} />
    : error
      ? (
          <section className="wf-ladder-feedback" role="alert">
            <p className="wf-ladder-error">{error}</p>
            <OpenRun onOpenRun={onOpenRun} />
          </section>
        )
      : <section className="wf-ladder-feedback" aria-busy>Loading workflow stages…</section>;
  if (!tileDisclosure) return ladder;
  return (
    <WorkflowTileDisclosure
      run={run}
      projection={details && v2LadderProjection(details)}
      onOpenRun={onOpenRun}
      expanded={tileDisclosure.expanded}
      onExpandedChange={tileDisclosure.onExpandedChange}
      onSurfaceClick={tileDisclosure.onSurfaceClick ?? null}
      progressMeter={progressMeter}
      workflowDetails={workflowDetails}
      regionId={regionId}
      loadError={error !== null}
    >
      {ladder}
    </WorkflowTileDisclosure>
  );
}

export function WorkflowV2Ladder({ summary, details, onOpenRun, sectionRef }: {
  summary: WorkflowRunSummary;
  details: WorkflowV2RunDetails;
  onOpenRun: () => void;
  sectionRef?: React.Ref<HTMLElement>;
}): React.JSX.Element {
  return (
    <section className="wf-ladder-panel" aria-label={`${summary.workflowName} workflow stages`} ref={sectionRef}>
      <header className="wf-ladder-head">
        <span className="wf-ladder-name">
          <Icon icon={Workflow} size="sm" />
          {workflowDisplayName({ name: summary.workflowName, engine: "v2" })}
        </span>
        <span className="wf-ladder-version">v{summary.workflowVersion}</span>
        <span className={`wf-ladder-runstate workflow-${workflowRunTone(summary)}`}>{workflowRunLabel(summary)}</span>
        <span className="wf-ladder-round">round {summary.round} / {summary.maxRepairRounds}</span>
      </header>
      <p className="wf-ladder-sentence">{waitingSentence(details.sentence, details.waiting)}</p>
      <ul className="wf-ladder">
        {v2Stages(details).map((stage) => (
          <Rung key={stage.index} name={stage.name} sub={stage.sub} status={stage.status}>
            <ul className="wf-ladder-members">
              {details.stages[stage.index]!.map((member, at) => {
                const { status } = stage.members[at]!;
                const said = memberSaid(member);
                return (
                  <li className={`wf-ladder-member workflow-${status.tone}`} key={member.nodeId}>
                    <span className="wf-ladder-member-row">
                      <span className="wf-ladder-member-mark" aria-hidden><StatusGlyph status={status} /></span>
                      <span className="wf-ladder-member-name">{member.name}</span>
                      <span className="wf-ladder-member-state">{status.label}</span>
                    </span>
                    {said && <span className="wf-ladder-member-note">{said}</span>}
                  </li>
                );
              })}
            </ul>
          </Rung>
        ))}
      </ul>
      <div className="wf-ladder-actrow"><OpenRun onOpenRun={onOpenRun} /></div>
    </section>
  );
}

function OpenRun({ onOpenRun }: { onOpenRun: () => void }): React.JSX.Element {
  return (
    <Tooltip label="Open this workflow in Runs">
      <button className="wf-ladder-open" type="button" onClick={onOpenRun}>Open run</button>
    </Tooltip>
  );
}
