import { Check, CircleDashed, CirclePause, LoaderCircle, SkipForward, X, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { WorkflowAttentionMove } from "@shared/workflow-recovery-moves.ts";
import { WORKFLOW_LEDGER_EVIDENCE_LABELS, type WorkflowLedgerMember, type WorkflowStageLedger } from "@shared/workflow-stage-ledger.ts";
import { Icon } from "./Icon.tsx";
import { Tooltip } from "./Tooltip.tsx";

export type LedgerActions = { moves: WorkflowAttentionMove[]; disabled: boolean; execute: (move: WorkflowAttentionMove) => void };
type Tone = WorkflowLedgerMember["tone"];
type Placed = { member: WorkflowLedgerMember; stage: string | null };

const TONE_ICONS: Record<Tone, LucideIcon> = {
  passed: Check, failed: X, running: LoaderCircle, waiting: CircleDashed, stopped: CirclePause, skipped: SkipForward,
};
/** Members with nothing to act on fold into one line per tone, in this order. */
const FOLDED_TONES: Tone[] = ["running", "failed", "stopped", "passed", "skipped", "waiting"];

function ToneIcon({ tone }: { tone: Tone }) {
  return <span className={`workflow-tone is-${tone}`}><Icon icon={TONE_ICONS[tone]} /></span>;
}

/** The one tone a stage bar takes: the first that applies, so a failure is never averaged away. */
export function stageTone(members: readonly Pick<WorkflowLedgerMember, "tone">[]): Tone {
  const has = (tone: Tone) => members.some(member => member.tone === tone);
  return (["failed", "stopped", "running", "waiting"] as const).find(has) ?? (has("passed") ? "passed" : members.length ? "skipped" : "waiting");
}

/** A member the operator reads in full: it failed, or the run offers to skip it. */
function Finding({ member, stage, skip, actions }: Placed & { skip: WorkflowAttentionMove | undefined; actions: LedgerActions }) {
  const { failure } = member;
  return <li>
    <div className="workflow-finding-head">
      <ToneIcon tone={member.tone} />
      <strong>{member.name}</strong>
      <span className={`workflow-status is-${member.tone}`}>{member.status}</span>
    </div>
    {member.carriedFrom && <p>Passed in {member.carriedFrom}</p>}
    {member.skipReason && <p>{member.skipReason}</p>}
    {failure && <div>
      <p>{failure.description}</p>
      <p className="workflow-finding-next"><strong>Next:</strong> {failure.nextStep}</p>
      <p className="workflow-finding-facts">{[
        stage !== member.name && stage,
        member.attempt && `Attempt ${member.attempt.number}`,
        member.slot && `${member.slot} command`,
        member.workingDirectory && `Directory ${member.workingDirectory}`,
        failure.timeoutMs && `Limit ${failure.timeoutMs % 60_000 === 0 ? `${failure.timeoutMs / 60_000} min` : `${failure.timeoutMs / 1_000} s`}`,
        failure.exitCode !== null ? `Exit status ${failure.exitCode}`
          : failure.verdict === null ? "No verdict" : "Verdict recorded",
        failure.attribution === "current_attempt" && "Current submission",
      ].filter(Boolean).join(" · ")}</p>
      <details>
        <Tooltip label="Show redacted diagnostics and retained output">
          <summary>Failure evidence</summary>
        </Tooltip>
        {failure.evidence.excerpt ? <pre>{failure.evidence.excerpt}</pre>
          : <p>Excerpt {WORKFLOW_LEDGER_EVIDENCE_LABELS[failure.evidence.state].toLowerCase()}.</p>}
        {failure.evidence.truncated && <p>Excerpt truncated.</p>}
        {failure.artifacts.map((artifact) => <p key={artifact.kind}>
          {artifact.kind} · {WORKFLOW_LEDGER_EVIDENCE_LABELS[artifact.state]}{artifact.id && " in run history"}
        </p>)}
        {failure.artifacts.length === 0 && member.slot && <p>Retained command output unavailable.</p>}
      </details>
    </div>}
    {skip && <div>
      <p>{skip.explanation}</p>
      <Tooltip label="Queue the disclosed rerun and skip this member for the rest of the run">
        <button type="button" className="btn" aria-disabled={actions.disabled}
          onClick={() => actions.execute(skip)}>{skip.label}</button>
      </Tooltip>
    </div>}
  </li>;
}

function Fold({ tone, rows }: { tone: Tone; rows: Placed[] }) {
  return <details className="workflow-fold">
    <Tooltip label={`Show each ${tone} member and its status`}>
      <summary>
        <ToneIcon tone={tone} />
        <strong>{rows.length} {tone}</strong>
        <span className="dim">{rows.map(({ member }) => member.name).join(", ")}</span>
      </summary>
    </Tooltip>
    <ul>{rows.map(({ member, stage }, index) => <li key={member.nodeId ?? index}>
      <div>{member.name} · {member.status}{stage && stage !== member.name && <span className="dim"> · {stage}</span>}</div>
      {member.carriedFrom && <p>Passed in {member.carriedFrom}</p>}
      {member.skipReason && <p>{member.skipReason}</p>}
    </li>)}</ul>
  </details>;
}

/** The run's stages as one bar, then what failed in full, then everything else folded. */
export function StageLedger({ ledger, actions, budget, finalGate }: {
  ledger: WorkflowStageLedger; actions: LedgerActions; budget: ReactNode; finalGate?: ReactNode;
}) {
  const { progress, stages, unplaced } = ledger;
  const placed: Placed[] = [
    ...stages.flatMap(stage => stage.members.map(member => ({ member, stage: stage.name }))),
    ...unplaced.map(member => ({ member, stage: null })),
  ];
  const skipFor = (member: WorkflowLedgerMember) => actions.moves.find(move => move.skipStage?.nodeId === member.nodeId);
  const findings = placed.filter(({ member }) => member.failure || skipFor(member));
  const rest = placed.filter(row => !findings.includes(row));
  return <section className="workflow-ledger" aria-label="Stage progress">
    <div className="workflow-progress-line">
      <strong>{progress ? `${progress.completed} of ${progress.total} stages complete` : "Stage progress unavailable"}</strong>
      {budget}
    </div>
    {!progress && <p>Recorded phase · {ledger.phase.replaceAll("_", " ")}</p>}
    {stages.length > 0 && <ol className="workflow-stage-bar">
      {stages.map((stage, index) => <li key={index} className={`is-${stageTone(stage.members)}`}
        aria-current={progress?.current === index ? "step" : undefined}>
        <strong>{stage.name}</strong>
        <span>{stage.status}</span>
      </li>)}
    </ol>}
    {finalGate}
    {findings.length > 0 && <ul className="workflow-findings">{findings.map((row, index) =>
      <Finding key={row.member.nodeId ?? index} {...row} skip={skipFor(row.member)} actions={actions} />)}</ul>}
    {ledger.skipUnavailable && <p>Skip unavailable · {ledger.skipUnavailable}</p>}
    {FOLDED_TONES.map(tone => {
      const rows = rest.filter(({ member }) => member.tone === tone);
      return rows.length > 0 && <Fold key={tone} tone={tone} rows={rows} />;
    })}
  </section>;
}
