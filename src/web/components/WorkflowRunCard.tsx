import { WORKFLOW_INBOX_CARDS_FLAG_ID, WORKFLOW_STAGE_LEDGER_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { WORKFLOW_LEDGER_EVIDENCE_LABELS, type WorkflowLedgerEvidenceState, type WorkflowLedgerMember, type WorkflowStageLedger } from "@shared/workflow-stage-ledger.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { useMemo, useRef, useState } from "react";
import { workflowSnoozeId, type WorkflowRunRow } from "@shared/inbox/fold.ts";
import { canMessage } from "@shared/pane.ts";
import { WORKFLOW_LIMITS } from "@shared/workflow.ts";
import type { WorkflowAttentionMove } from "@shared/workflow-recovery-moves.ts";
import { OPERATION_SURFACE_HEADER } from "@shared/telemetry-ingress.ts";
import { repoLeaf } from "../lib/format.ts";
import type { InboxSubject } from "../lib/inbox-subject.ts";
import { useNow } from "../useNow.ts";
import { useWorkflowRunDetail } from "../workflows/useWorkflowRunDetail.ts";
import { workflowRequest } from "../workflows/workflowApi.ts";
import {
  WorkflowEvidenceComposer, useWorkflowEvidenceDraft, workflowBindingEvidenceOwner,
  workflowEvidenceScopes, workflowEvidenceSubmission,
} from "../workflows/WorkflowEvidenceComposer.tsx";
import type { InboxRulesControls } from "./AttentionInbox.tsx";
import { InboxHead } from "./InboxHead.tsx";
import type { BeginInboxSubmission } from "./InboxSplitView.tsx";
import { RemindLaterPicker } from "./StuckCard.tsx";
import { Tooltip } from "./Tooltip.tsx";

type MoveRequest = NonNullable<WorkflowAttentionMove["request"]>;

function movePath(request: MoveRequest): string {
  const encode = encodeURIComponent;
  switch (request.action) {
    case "submit": return `/api/workflow-bindings/${encode(request.bindingId)}/submit`;
    case "inbox-message": return `/api/sessions/${encode(request.sessionId)}/inbox-message`;
    case "resolve-delivery":
    case "retry-delivery":
      return `/api/workflow-deliveries/${encode(request.deliveryId)}/${request.action === "resolve-delivery" ? "resolve" : "retry"}`;
    case "recover-evidence":
    case "retry-evidence-readiness":
    case "override-evidence-readiness": {
      const suffix = request.action === "recover-evidence" ? "evidence-recovery"
        : request.action === "retry-evidence-readiness" ? "evidence-readiness/retry" : "evidence-readiness/override";
      return `/api/workflow-runs/${encode(request.runId)}/submissions/${encode(request.submissionId)}/${suffix}`;
    }
    default: return `/api/workflow-runs/${encode(request.runId)}/${request.action}`;
  }
}

type Props = {
  item: WorkflowRunRow;
  subject: InboxSubject;
  rules?: InboxRulesControls;
  onOpenRun: (id: string) => void;
  onLeave: () => void;
  onDismiss: () => void;
  beginSubmission?: BeginInboxSubmission;
};

export function WorkflowRunCard(props: Props): React.JSX.Element {
  const { run, moves } = props.item;
  const cards = useFeatureFlag(WORKFLOW_INBOX_CARDS_FLAG_ID);
  const preview = useFeatureFlag(WORKFLOW_STAGE_LEDGER_FLAG_ID) && cards;
  const state = useWorkflowRunDetail(run.id, run.updatedAt, preview);
  const ready = state.state === "ready" && state.detail.summary.attention?.stopKey === props.item.attention.stopKey
    && (!preview || state.detail.stageLedger?.revision === run.updatedAt
      && state.detail.stageLedger.stopKey === props.item.attention.stopKey);
  const actions = ready ? moves(state.detail, {
    publishable: run.publishable ?? null, canMessage: canMessage(props.item.session), stageLedger: preview,
  }) : [];
  const ledger = !preview ? undefined : ready ? state.detail.stageLedger ?? "unavailable"
    : state.state === "ready" ? state.detail.stageLedger ? "stale" : "unavailable"
    : state.state === "error" ? state.corrupt ? "corrupt" : "unavailable" : "loading";
  return <WorkflowRunContent {...props} moves={actions} ledger={ledger}
    loadError={!preview && state.state === "error" ? state.message : undefined} />;
}

type LedgerActions = { moves: WorkflowAttentionMove[]; disabled: boolean; execute: (move: WorkflowAttentionMove) => void };

function LedgerMember({ member, actions }: { member: WorkflowLedgerMember; actions: LedgerActions }) {
  const skip = actions.moves.find(move => move.skipStage?.nodeId === member.nodeId);
  const { failure } = member;
  return <li>
    <div className="workflow-ledger-state">
      <span>{member.name}</span><strong>{member.status}</strong>
    </div>
    {member.carriedFrom && <p>Passed in {member.carriedFrom}</p>}
    {member.skipReason && <p>{member.skipReason}</p>}
    {failure && <div className="workflow-ledger-failure">
      <p>{failure.description}</p>
      <p className="dim">{[
        member.attempt && `Attempt ${member.attempt.number}`,
        member.slot && `${member.slot} command`,
        member.workingDirectory && `Directory ${member.workingDirectory}`,
        failure.timeoutMs && `Limit ${failure.timeoutMs % 60_000 === 0 ? `${failure.timeoutMs / 60_000} min` : `${failure.timeoutMs / 1_000} s`}`,
        failure.exitCode !== null ? `Exit status ${failure.exitCode}`
          : failure.verdict === null ? "No verdict" : "Verdict recorded",
        failure.attribution === "current_attempt" && "Current submission",
      ].filter(Boolean).join(" · ")}</p>
      <p>{failure.nextStep}</p>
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
    {skip && <div className="workflow-ledger-failure">
      <p>{skip.explanation}</p>
      <Tooltip label="Queue the disclosed rerun and skip this member for the rest of the run">
        <button type="button" className="btn" aria-disabled={actions.disabled}
          onClick={() => actions.execute(skip)}>{skip.label}</button>
      </Tooltip>
    </div>}
  </li>;
}

function StageLedger({ ledger, actions }: { ledger: WorkflowStageLedger; actions: LedgerActions }) {
  const { progress, stages, unplaced } = ledger;
  return <section className="workflow-ledger" aria-label="Stage progress">
    <div className="workflow-ledger-state">
      <strong>{progress ? `${progress.completed} of ${progress.total} stages complete` : "Stage progress unavailable"}</strong>
      {progress?.current != null && <span>Stage {progress.current + 1} of {progress.total}</span>}
    </div>
    {!progress && <p>Recorded phase · {ledger.phase.replaceAll("_", " ")}</p>}
    {stages.length > 0 && <ol className="workflow-ledger-stages">
      {stages.map((stage, index) => {
        const only = stage.members.length === 1 ? stage.members[0] : null;
        return <li key={index} aria-current={progress?.current === index ? "step" : undefined}>
          {(!only || only.name !== stage.name) && <div className="workflow-ledger-state">
            <strong>{stage.name}</strong><span>{stage.status}</span>
          </div>}
          <ul>{stage.members.map((member, memberIndex) =>
            <LedgerMember key={member.nodeId ?? memberIndex} member={member} actions={actions} />)}</ul>
        </li>;
      })}
    </ol>}
    {ledger.skipUnavailable && <p>Skip unavailable · {ledger.skipUnavailable}</p>}
    {unplaced.length > 0 && <ul>{unplaced.map((member) => <LedgerMember key={member.nodeId} member={member} actions={actions} />)}</ul>}
  </section>;
}

export function WorkflowRunContent({
  item, subject, rules, onOpenRun, onLeave, onDismiss, beginSubmission, moves, loadError, ledger,
}: Props & { moves: WorkflowAttentionMove[]; loadError?: string; ledger?: WorkflowStageLedger | WorkflowLedgerEvidenceState }): React.JSX.Element {
  const { run, session, attention } = item;
  const [rounds, setRounds] = useState(String(run.recovery?.grantRounds ?? 1));
  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const requestInFlight = useRef(false);
  const [accepted, setAccepted] = useState(false);
  const next = ledger && moves.find(move => move.nextRound !== undefined);
  const cancellation = ledger && moves.find(move => move.id === "cancel-and-publish");
  const [error, setError] = useState<string | null>(null);
  const stall = attention.need === "stall";
  const diagnosis = typeof ledger === "object" ? ledger : null;
  const causeExplained = diagnosis && [...diagnosis.stages.flatMap(stage => stage.members), ...diagnosis.unplaced]
    .some(member => member.failure?.attribution === "recorded");
  const now = useNow(stall, 10_000);
  const minutes = Math.max(0, Math.floor((now - attention.since) / 60_000));
  const elapsed = minutes === 0 ? "less than a minute" : minutes === 1 ? "1 minute" : `${minutes} minutes`;
  const repo = run.repoRoot && repoLeaf(run.repoRoot);
  const budget = run.maxRepairRounds === 1 ? "1 repair round" : `${run.maxRepairRounds} repair rounds`;
  const capture = moves.find(move => move.input === "evidence-packet" && move.id === expanded);
  const scopes = useMemo(() => workflowEvidenceScopes(session, run.repoRoot), [session, run.repoRoot]);
  const draft = useWorkflowEvidenceDraft(workflowBindingEvidenceOwner(moves.some(move => move.input === "evidence-packet") ? run.bindingId : null), scopes.defaultScope);
  const packet = workflowEvidenceSubmission(draft, scopes.options);
  const toggle = (id: string) => {
    setError(null);
    setExpanded(current => current === id ? null : id);
  };
  const execute = async (move: WorkflowAttentionMove) => {
    const { request } = move;
    if (!request || requestInFlight.current || accepted) return;
    requestInFlight.current = true;
    const finishSubmission = (move.nextRound || request.action === "skip-stage") ? beginSubmission?.() : undefined;
    setBusy(true);
    setError(null);
    try {
      const result = await workflowRequest<{ receipt?: string }>(movePath(request), {
        method: "POST",
        headers: { [OPERATION_SURFACE_HEADER]: "inbox" },
        body: JSON.stringify({
          ...request.parameters,
          ...(move.input === "grant-count" ? { rounds: Number(rounds) } : {}),
          ...(move.input === "evidence-packet" ? { evidence: packet.locators } : {}),
        }),
      });
      if (move.nextRound || request.action === "skip-stage") {
        setAccepted(true);
        finishSubmission?.(result.receipt ?? `${run.workflowName} · Round ${move.nextRound} submitted.`);
      }
      if (move.input === "evidence-packet") draft.clear();
      setExpanded(null);
    } catch (caught) {
      finishSubmission?.(null);
      setError(caught instanceof Error ? caught.message : "Could not update the workflow.");
    } finally {
      requestInFlight.current = false;
      setBusy(false);
    }
  };
  return (
    <section className="inbox-item inbox-workflow" aria-label={`Workflow run: ${run.workflowName}`}>
      <InboxHead subject={subject}
        facts={[run.workflowName, ...(repo ? [repo] : []), `Round ${run.round} · ${budget} allowed`]}
        actions={<>
          {ledger && (rules || cancellation) && (
            <Tooltip label="Show workflow reminder and recovery actions">
              <button type="button" className="btn btn-ghost" aria-expanded={expanded === "more"}
                onClick={() => toggle("more")}>More</button>
            </Tooltip>
          )}
          <Tooltip label="Hide this stop without changing the run">
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={onDismiss}>Dismiss</button>
          </Tooltip>
        </>} />
      {ledger && expanded === "more" && <div className="inbox-actions" role="group" aria-label="More workflow actions">
        {rules && (
          <Tooltip label="Choose when this stop returns to the Inbox">
            <button type="button" className="btn btn-ghost" disabled={busy}
              onClick={() => toggle("later")}>Remind me later</button>
          </Tooltip>
        )}
        {cancellation && (
          <Tooltip label={cancellation.explanation ?? "End this workflow run"}>
            <button type="button" className="btn btn-ghost" disabled={busy}
              onClick={() => void execute(cancellation)}>{cancellation.label}</button>
          </Tooltip>
        )}
        {cancellation && /open (?:a )?PR/.test(cancellation.label) &&
          <p className="dim">Ends workflow review and hands publication to the session.</p>}
      </div>}
      {!causeExplained && <p className="inbox-line inbox-stuck-reason">{diagnosis?.cause ?? attention.cause}{stall && ` for ${elapsed}`}</p>}
      {typeof ledger === "object" ? <StageLedger ledger={ledger} actions={{ moves, disabled: busy || accepted, execute: move => void execute(move) }} /> : ledger &&
        <p className="inbox-line" role="status">Stage evidence · {WORKFLOW_LEDGER_EVIDENCE_LABELS[ledger]}</p>}
      <div className="inbox-actions">
        {moves.filter(move => move !== next && move !== cancellation && !move.skipStage).map(move => {
          if (move.link) return (
            <Tooltip key={move.id} label="Open Settings to resolve this workflow stop">
              <a className="btn" href={move.link} onClick={onLeave}>{move.label}</a>
            </Tooltip>
          );
          const grant = move.input === "grant-count";
          const evidence = move.input === "evidence-packet";
          const count = Number(rounds);
          return (
            <span className="workflow-move" key={move.id}>
              {grant && <input aria-label="Additional repair rounds" type="number" min={1} max={WORKFLOW_LIMITS.repairRoundsMax}
                value={rounds} disabled={busy} onChange={event => setRounds(event.target.value)} />}
              <Tooltip label={grant ? "Add the selected number of repair rounds"
                : evidence ? "Review and attach evidence before submitting"
                : move.explanation ?? `${move.label} for ${run.workflowName}`}>
                <button type="button" className={move.id === "cancel-and-publish" ? "btn btn-ghost" : "btn"}
                  disabled={busy || (grant && (!Number.isInteger(count) || count < 1 || count > WORKFLOW_LIMITS.repairRoundsMax))}
                  aria-expanded={evidence ? capture === move : undefined}
                  onClick={() => evidence ? toggle(move.id) : void execute(move)}>
                  {grant && count !== run.recovery?.grantRounds ? "Grant rounds" : move.label}
                </button>
              </Tooltip>
            </span>
          );
        })}
      </div>
      {capture && (
        <section className="workflow-inbox-evidence" aria-label="Fresh capture">
          <WorkflowEvidenceComposer controller={draft} scopes={scopes.options} disabled={busy} />
          <Tooltip label={`Submit the current checkout and attached evidence for review${ledger ? "" : " (Cmd+Enter)"}`}>
            {/* Primary, and so the card's Cmd+Enter default, only without the stage ledger (which demotes it). */}
            <button type="button" className={ledger ? "btn" : "btn btn-primary"} data-dialog-default={ledger ? undefined : "keep-open"} disabled={busy || !packet.ready}
              onClick={() => void execute(capture)}>Submit fresh capture</button>
          </Tooltip>
        </section>
      )}
      {next && <p className="inbox-line dim">
        Round {next.nextRound} · {next.explanation}
        {typeof ledger === "object" && ledger.exclusions.length > 0 &&
          ` Disabled for this run: ${ledger.exclusions.join(", ")}.`}
      </p>}
      <footer className={ledger ? "workflow-ledger-footer" : "inbox-actions"}>
        <Tooltip label="View the full workflow history on the Runs page">
          <button type="button" className="btn" onClick={() => onOpenRun(run.id)}>Open run</button>
        </Tooltip>
        {next && (
          <Tooltip label="Submit the current checkout for the next review round">
            <button className="btn btn-primary" type="button" data-dialog-default
              data-dialog-default-outside-entry aria-keyshortcuts="Meta+Enter Control+Enter"
              disabled={busy || accepted} onClick={() => void execute(next)}>Start next round</button>
          </Tooltip>
        )}
        {!ledger && rules && (
          <Tooltip label="Choose when this stop returns to the Inbox">
            <button type="button" className="btn btn-ghost" disabled={busy} aria-expanded={expanded === "later"}
              onClick={() => toggle("later")}>Remind me later</button>
          </Tooltip>
        )}
      </footer>
      {rules && expanded === "later" && <RemindLaterPicker id={`later-${run.id}`} name={subject} onPick={delay => {
        setExpanded(null);
        void rules.onRemindLater(workflowSnoozeId(run.id, attention.stopKey), "workflow-run", delay).then(setError);
      }} />}
      {(error || loadError) && <p className="inbox-line inbox-error" role="alert">{error || loadError}</p>}
    </section>
  );
}
