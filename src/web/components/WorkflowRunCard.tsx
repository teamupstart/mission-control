import { useMemo, useState } from "react";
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
};

export function WorkflowRunCard(props: Props): React.JSX.Element {
  const { run, moves } = props.item;
  const state = useWorkflowRunDetail(run.id, run.updatedAt);
  const ready = state.state === "ready" && state.detail.summary.attention?.stopKey === props.item.attention.stopKey;
  const actions = ready ? moves(state.detail, {
    publishable: run.publishable ?? null, canMessage: canMessage(props.item.session),
  }) : [];
  return <WorkflowRunContent {...props} moves={actions}
    loadError={state.state === "error" ? state.message : undefined} />;
}

export function WorkflowRunContent({
  item, subject, rules, onOpenRun, onLeave, onDismiss, moves, loadError,
}: Props & { moves: WorkflowAttentionMove[]; loadError?: string }): React.JSX.Element {
  const { run, session, attention } = item;
  const [rounds, setRounds] = useState(String(run.recovery?.grantRounds ?? 1));
  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stall = attention.need === "stall";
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
    if (!request || busy) return;
    setBusy(true);
    setError(null);
    try {
      await workflowRequest(movePath(request), {
        method: "POST",
        headers: { [OPERATION_SURFACE_HEADER]: "inbox" },
        body: JSON.stringify({
          ...request.parameters,
          ...(move.input === "grant-count" ? { rounds: Number(rounds) } : {}),
          ...(move.input === "evidence-packet" ? { evidence: packet.locators } : {}),
        }),
      });
      if (move.input === "evidence-packet") draft.clear();
      setExpanded(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not update the workflow.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="inbox-item inbox-workflow" aria-label={`Workflow run: ${run.workflowName}`}>
      <InboxHead subject={subject}
        facts={[run.workflowName, ...(repo ? [repo] : []), `Round ${run.round} · ${budget} allowed`]}
        actions={
          <Tooltip label="Hide this stop without changing the run">
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={onDismiss}>Dismiss</button>
          </Tooltip>
        } />
      <p className="inbox-line inbox-stuck-reason">{attention.cause}{stall && ` for ${elapsed}`}</p>
      <div className="inbox-actions">
        {moves.map(move => {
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
                : `${move.label} for ${run.workflowName}`}>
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
          <Tooltip label="Submit the current checkout and attached evidence for review (Cmd+Enter)">
            <button type="button" className="btn btn-primary" data-dialog-default data-keeps-inbox-open disabled={busy || !packet.ready}
              onClick={() => void execute(capture)}>Submit fresh capture</button>
          </Tooltip>
        </section>
      )}
      <div className="inbox-actions">
        <Tooltip label="View the full workflow history on the Runs page">
          <button type="button" className="btn" onClick={() => onOpenRun(run.id)}>Open run</button>
        </Tooltip>
        {rules && (
          <Tooltip label="Choose when this stop returns to the Inbox">
            <button type="button" className="btn btn-ghost" disabled={busy} aria-expanded={expanded === "later"}
              onClick={() => toggle("later")}>Remind me later</button>
          </Tooltip>
        )}
      </div>
      {rules && expanded === "later" && <RemindLaterPicker id={`later-${run.id}`} name={subject} onPick={delay => {
        setExpanded(null);
        void rules.onRemindLater(workflowSnoozeId(run.id, attention.stopKey), "workflow-run", delay).then(setError);
      }} />}
      {(error || loadError) && <p className="inbox-line inbox-error" role="alert">{error || loadError}</p>}
    </section>
  );
}
