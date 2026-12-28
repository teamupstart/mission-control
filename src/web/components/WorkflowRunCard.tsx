import { WORKFLOW_INBOX_CARDS_FLAG_ID, WORKFLOW_STAGE_LEDGER_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { WORKFLOW_LEDGER_EVIDENCE_LABELS, type WorkflowLedgerEvidenceState, type WorkflowStageLedger } from "@shared/workflow-stage-ledger.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { useMemo, useRef, useState } from "react";
import { workflowSnoozeId, type WorkflowRunRow } from "@shared/inbox/fold.ts";
import { canMessage } from "@shared/pane.ts";
import { WORKFLOW_LIMITS, workflowRoundFigures } from "@shared/workflow.ts";
import { WORKFLOW_INSPECTOR_ENTRY_PHASE } from "@shared/workflow-lifecycle.ts";
import type { WorkflowAttentionMove } from "@shared/workflow-recovery-moves.ts";
import { OPERATION_SURFACE_HEADER } from "@shared/telemetry-ingress.ts";
import { relativeTime, repoLeaf } from "../lib/format.ts";
import type { InboxSubject } from "../lib/inbox-subject.ts";
import { useNow } from "../useNow.ts";
import { useWorkflowRunDetail } from "../workflows/useWorkflowRunDetail.ts";
import { gateSummaryStatus } from "../workflows/run-model.ts";
import { workflowRequest } from "../workflows/workflowApi.ts";
import {
  WorkflowEvidenceComposer, useWorkflowEvidenceDraft, workflowBindingEvidenceOwner,
  workflowEvidenceScopes, workflowEvidenceSubmission,
} from "../workflows/WorkflowEvidenceComposer.tsx";
import type { InboxRulesControls } from "./AttentionInbox.tsx";
import { InboxHead } from "./InboxHead.tsx";
import type { BeginInboxSubmission } from "./InboxSplitView.tsx";
import { Keycap } from "./Keycap.tsx";
import { RemindLaterPicker } from "./StuckCard.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { WorkflowNeedIcon, workflowNeed } from "./WorkflowNeed.tsx";
import { StageLedger } from "./WorkflowStageLedger.tsx";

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

/** What a move does, in one sentence: the daemon's own words, or these for a message to the session. */
function moveExplanation(move: WorkflowAttentionMove): string | undefined {
  if (move.explanation) return move.explanation;
  if (move.request?.action !== "inbox-message") return undefined;
  return move.request.parameters.kind === "push"
    ? "Asks the session to push its commits." : "Asks the session to carry on with this step.";
}

/** Round budgets above this many repairs show figures only, with no marks. */
const MAX_REPAIR_MARKS = 15;

function RepairBudget({ run }: { run: WorkflowRunRow["run"] }) {
  const { allowed, left, spent } = workflowRoundFigures(run, false);
  const used = allowed - left;
  return <span className="workflow-budget">
    <strong>Round {run.round}</strong>
    {allowed <= MAX_REPAIR_MARKS && <span className={`workflow-budget-marks${spent ? " is-spent" : ""}`} aria-hidden>
      {Array.from({ length: allowed }, (_, index) => <i key={index} className={index < used ? "is-used" : undefined} />)}
    </span>}
    <span>{used} of {allowed} {allowed === 1 ? "repair" : "repairs"} used</span>
  </span>;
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
  const next = ledger ? moves.find(move => move.nextRound !== undefined) : undefined;
  const cancellation = moves.find(move => move.id === "cancel-and-publish");
  const skips = moves.filter(move => move.skipStage);
  const [error, setError] = useState<string | null>(null);
  const stall = attention.need === "stall";
  const diagnosis = typeof ledger === "object" ? ledger : null;
  const finalGate = run.gate !== "none" && <div className="workflow-final-gate" role="group" aria-label="GitHub Inspector final gate">
    <strong>GitHub Inspector final gate</strong>
    <span>{run.phase === WORKFLOW_INSPECTOR_ENTRY_PHASE.unadopted_pr
      ? "Awaiting PR adoption" : gateSummaryStatus(run.gate).label}</span>
  </div>;
  const now = useNow(true, 10_000);
  const minutes = Math.max(0, Math.floor((now - attention.since) / 60_000));
  const elapsed = minutes === 0 ? "less than a minute" : minutes === 1 ? "1 minute" : `${minutes} minutes`;
  const repo = run.repoRoot && repoLeaf(run.repoRoot);
  const { label: needLabel, tone } = workflowNeed(attention.need);
  const offered = moves.filter(move => move !== next && move !== cancellation && !move.skipStage);
  // One plain move is the way forward, so it is the solid button. Cmd+Enter still belongs to `next` alone.
  const lone = !next && offered.length === 1 && !offered[0]!.link && offered[0]!.input !== "evidence-packet" ? offered[0] : undefined;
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
  const laterId = `later-${run.id}`;
  // The one sentence above the buttons belongs to the solid one.
  const lead = next ? `Round ${next.nextRound} · ${next.explanation}` : lone && moveExplanation(lone);
  // The label can read like a message to the session ("Tell it to open a PR"), so what it ends is printed.
  const publishes = cancellation && /open (?:a )?PR/.test(cancellation.label);
  const exclusions = next && diagnosis?.exclusions.length ? ` Disabled for this run: ${diagnosis.exclusions.join(", ")}.` : "";
  const moveButton = (move: WorkflowAttentionMove) => {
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
        {grant && <input className="field-input" aria-label="Additional repair rounds" type="number" min={1} max={WORKFLOW_LIMITS.repairRoundsMax}
          value={rounds} disabled={busy} onChange={event => setRounds(event.target.value)} />}
        <Tooltip label={grant ? "Add the selected number of repair rounds"
          : evidence ? "Review and attach evidence before submitting"
          : moveExplanation(move) ?? `${move.label} for ${run.workflowName}`}>
          <button type="button" className={move === lone ? "btn btn-primary" : "btn"}
            disabled={busy || (grant && (!Number.isInteger(count) || count < 1 || count > WORKFLOW_LIMITS.repairRoundsMax))}
            aria-expanded={evidence ? capture === move : undefined}
            onClick={() => evidence ? toggle(move.id) : void execute(move)}>
            {grant && count !== run.recovery?.grantRounds ? "Grant rounds" : move.label}
          </button>
        </Tooltip>
      </span>
    );
  };
  return (
    <section className="inbox-item inbox-workflow" aria-label={`Workflow run: ${run.workflowName}`}>
      <InboxHead subject={subject} facts={[run.workflowName, repo]} />
      <div className={`workflow-stop is-${tone}`} role="group" aria-label="Why this run stopped">
        <div className="workflow-stop-head">
          <WorkflowNeedIcon need={attention.need} />
          <strong className="workflow-stop-cause">{diagnosis?.cause ?? attention.cause}</strong>
          <span className="workflow-stop-need">{needLabel}{stall ? ` for ${elapsed}` : ` · ${relativeTime(attention.since, now)}`}</span>
        </div>
        {lead && <p>{lead}{exclusions}</p>}
        {/* These take one click, so what they cost is read here, never only on hover. */}
        {skips.map(move => <p className="workflow-move-cost" key={move.id}><strong>{move.label}:</strong> {move.explanation}</p>)}
        {publishes && <p className="workflow-move-cost"><strong>{cancellation.label}:</strong> Ends workflow review and hands publication to the session.</p>}
        {/* Every action on the card: what moves the run, the default first, then what leaves it alone. */}
        <div className="workflow-actions" role="group" aria-label="Workflow actions">
          <div className="workflow-actions-group">
            {next && (
              <Tooltip label="Submit the current checkout for the next review round">
                <button className="btn btn-primary" type="button" data-dialog-default
                  data-dialog-default-outside-entry aria-keyshortcuts="Meta+Enter Control+Enter"
                  disabled={busy || accepted} onClick={() => void execute(next)}>
                  Start next round
                  <Keycap chord="cmd+Enter" />
                </button>
              </Tooltip>
            )}
            {offered.map(moveButton)}
            {skips.map(move => (
              <Tooltip key={move.id} label="Queue the disclosed rerun and skip this member for the rest of the run">
                {/* Not `disabled`, so a refusal leaves focus on it. */}
                <button type="button" className="btn" aria-disabled={busy || accepted}
                  onClick={() => void execute(move)}>{move.label}</button>
              </Tooltip>
            ))}
            {cancellation && (
              <Tooltip label={publishes
                ? "Ends workflow review and hands publication to the session" : "End this workflow run"}>
                <button type="button" className="btn" disabled={busy}
                  onClick={() => void execute(cancellation)}>{cancellation.label}</button>
              </Tooltip>
            )}
          </div>
          <div className="workflow-actions-group">
            <Tooltip label="View the full workflow history on the Runs page">
              <button type="button" className="btn" onClick={() => onOpenRun(run.id)}>Open run</button>
            </Tooltip>
            {rules && (
              <Tooltip label="Choose when this stop returns to the Inbox">
                <button type="button" className="btn btn-ghost" disabled={busy} aria-expanded={expanded === "later"}
                  aria-controls={expanded === "later" ? laterId : undefined}
                  onClick={() => toggle("later")}>Remind me later ▾</button>
              </Tooltip>
            )}
            <Tooltip label="Hide this stop without changing the run">
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={onDismiss}>Dismiss</button>
            </Tooltip>
          </div>
        </div>
        {rules && expanded === "later" && <RemindLaterPicker id={laterId} name={subject} onPick={delay => {
          setExpanded(null);
          void rules.onRemindLater(workflowSnoozeId(run.id, attention.stopKey), "workflow-run", delay).then(setError);
        }} />}
        {(error || loadError) && <p className="inbox-error" role="alert">{error || loadError}</p>}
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
      {diagnosis ? <StageLedger ledger={diagnosis} budget={<RepairBudget run={run} />} finalGate={finalGate} skips={skips} />
        : <div className="workflow-progress-line">
          {typeof ledger === "string" && <span role="status">Stage evidence · {WORKFLOW_LEDGER_EVIDENCE_LABELS[ledger]}</span>}
          <RepairBudget run={run} />
        </div>}
    </section>
  );
}
