import { z } from "zod";
import type { Task } from "@shared/types.ts";
import type { WorkflowCanonicalCriterion } from "@shared/workflow.ts";
import type { Registry } from "../registry.ts";
import type { TaskManager } from "../tasks.ts";
import type { WorkflowManager } from "./manager.ts";
import { openDb } from "../db.ts";

const label = z.string().trim().min(1).max(300);
const targetFields = {
  monitor: label, alert: label, environment: label, deployment: label, destination: label,
};
const requirementSchema = z.object({ ...targetFields, source: label }).strict();
const receiptSchema = z.object({
  ...targetFields,
  kind: z.enum(["notification_receipt", "monitoring_run", "approved_equivalent"]),
  source: label,
  receiptId: label,
  outcome: z.literal("delivered"),
  deployedAt: z.number().int().positive(),
  deliveredAt: z.number().int().positive(),
}).strict();
export const moveCriterionSchema = z.object({
  criterionId: label, followUpTaskId: label, downstreamTaskId: label,
  owner: label, actor: label, requirement: requirementSchema,
  amendment: z.object({ reason: z.string().trim().min(1).max(2000), source: label }).strict().optional(),
}).strict();
export const approveProofSchema = z.object({
  actor: label, artifact: z.string().min(1).max(12_000), verifiedSource: z.literal(true),
}).strict();

type Move = z.input<typeof moveCriterionSchema>;
type Approval = z.input<typeof approveProofSchema>;
interface DeferredCriterion {
  runId: string;
  criterion: { id: string; text: string };
  followUp: { id: string; title: string };
  downstream: { id: string; title: string };
  owner: string;
  requirement: z.infer<typeof requirementSchema>;
  movedBy: string;
  movedAt: number;
  amendment: { reason: string; source: string; approvedBy: string; approvedAt: number } | null;
  proof: { artifact: string; receipt: z.infer<typeof receiptSchema>; approvedBy: string; approvedAt: number } | null;
}

/** Only the exact material criterion frozen in this submission can consume the deferral. */
export function appliesToCriteria(
  deferral: DeferredCriterion, criteria: readonly WorkflowCanonicalCriterion[] | undefined,
): boolean {
  return criteria?.some(row => row.material && row.fulfilledByAction === null
    && row.id === deferral.criterion.id && row.text === deferral.criterion.text) ?? false;
}

type Row = { decision_json: string; proof_json: string | null };
function decode(row: Row): DeferredCriterion {
  return { ...JSON.parse(row.decision_json) as Omit<DeferredCriterion, "proof">,
    proof: row.proof_json === null ? null : JSON.parse(row.proof_json) as DeferredCriterion["proof"] };
}

export class DeferredCriterionConflict extends Error {}
export class DeferredCriterionNotFound extends Error {}

/** Read eligibility and persist the gate together without yielding between them. */
export function moveDeferredCriterion(
  runId: string, move: Move, registry: Registry, tasks: TaskManager, manager: WorkflowManager | null,
): DeferredCriterion {
  const detail = manager?.run(runId);
  if (!manager || detail?.kind !== "found") throw new DeferredCriterionNotFound("Workflow run not found");
  const { run, binding } = detail.detail;
  if (binding.state !== "active" || !binding.sessionId
      || !["waiting_for_session", "blocked", "waiting_for_evidence_readiness"].includes(run.status)) {
    throw new DeferredCriterionConflict("The implementation workflow must be attached and waiting before its criterion can move");
  }
  if (manager.store.deferredCriterionRefinementExhausted(runId)) {
    throw new DeferredCriterionConflict("The held submission has no evidence readiness refinements remaining");
  }
  const criterion = run.criteria?.canonicalCriteria.find((item) => item.id === move.criterionId);
  const followUp = registry.getTask(move.followUpTaskId);
  const downstream = registry.getTask(move.downstreamTaskId);
  if (!criterion || !followUp || !downstream) {
    throw new DeferredCriterionNotFound("Select a frozen criterion and two existing tasks");
  }
  const implementation = registry.taskForSession(binding.sessionId, binding.sessionCwd);
  if (implementation?.id === followUp.id || implementation?.id === downstream.id
      || !tasks.canAddDeferredProofGate(downstream.id)) {
    throw new DeferredCriterionConflict("Select a separate follow-up and an idle downstream backlog task");
  }
  if (tasks.deferredProofWouldCreateCycle(downstream, followUp.id)) {
    throw new DeferredCriterionConflict("The deployment proof gate would create a task dependency cycle");
  }
  const decision = createDeferredCriterion({ runId, move, criterion, followUp, downstream });
  registry.refreshDeploymentProofs();
  return decision;
}


export function deferredCriterionForRun(runId: string, db = openDb()): DeferredCriterion | null {
  const row = db.prepare(`SELECT decision_json, proof_json FROM workflow_deferred_criteria WHERE run_id = ?`).get(runId) as Row | undefined;
  return row ? decode(row) : null;
}

export function deferredCriteriaForTask(taskId: string): DeferredCriterion[] {
  return (openDb().prepare(`SELECT decision_json, proof_json FROM workflow_deferred_criteria
    WHERE downstream_task_id = ? OR follow_up_task_id = ? ORDER BY run_id`).all(taskId, taskId) as Row[]).map(decode);
}

export function pendingDeploymentProofPrerequisites(): Map<string, string[]> {
  const rows = openDb().prepare(`SELECT downstream_task_id, follow_up_task_id FROM workflow_deferred_criteria
    WHERE proof_json IS NULL`).all() as { downstream_task_id: string; follow_up_task_id: string }[];
  const prerequisites = new Map<string, string[]>();
  for (const row of rows) {
    const followUps = prerequisites.get(row.downstream_task_id) ?? [];
    followUps.push(row.follow_up_task_id);
    prerequisites.set(row.downstream_task_id, followUps);
  }
  return prerequisites;
}

function proofTitle({ criterion, owner, followUp }: DeferredCriterion): string {
  return `Deployment proof: ${criterion.text} (${owner}, ${followUp.title})`;
}

export function pendingDeploymentProofs(): Map<string, string[]> {
  const rows = openDb().prepare(`SELECT decision_json, proof_json FROM workflow_deferred_criteria
    WHERE proof_json IS NULL ORDER BY run_id`).all() as Row[];
  const pending = new Map<string, string[]>();
  for (const record of rows.map(decode)) {
    const proofs = pending.get(record.downstream.id) ?? [];
    proofs.push(proofTitle(record));
    pending.set(record.downstream.id, proofs);
  }
  return pending;
}

/** One task's pending gates from the store, for a task the registry is not holding. */
export function pendingDeploymentProofsForTask(taskId: string): string[] | undefined {
  const rows = openDb().prepare(`SELECT decision_json, proof_json FROM workflow_deferred_criteria
    WHERE downstream_task_id = ? AND proof_json IS NULL ORDER BY run_id`).all(taskId) as Row[];
  return rows.length ? rows.map(decode).map(proofTitle) : undefined;
}

export function createDeferredCriterion(input: {
  runId: string; move: Move; criterion: WorkflowCanonicalCriterion; followUp: Task; downstream: Task;
}, now = Date.now()): DeferredCriterion {
  const { runId, followUp, downstream, criterion } = input;
  const move = moveCriterionSchema.parse(input.move);
  if (criterion.id !== move.criterionId || !criterion.material || criterion.fulfilledByAction !== null) {
    throw new DeferredCriterionConflict("Select a classified, material criterion that is not owned by the Pull Request action");
  }
  if (followUp.id !== move.followUpTaskId || downstream.id !== move.downstreamTaskId || followUp.id === downstream.id) {
    throw new DeferredCriterionConflict("Select distinct follow-up and downstream tasks");
  }
  if (downstream.status !== "backlog" || downstream.dispatchedAt !== null || downstream.sessionId !== null) {
    throw new DeferredCriterionConflict("The downstream task must be backlogged and not yet started");
  }
  const db = openDb();
  if (db.prepare(`SELECT 1 FROM workflow_deferred_criteria WHERE proof_json IS NULL
    AND (downstream_task_id = ? OR follow_up_task_id = ?) LIMIT 1`).get(followUp.id, downstream.id)) {
    throw new DeferredCriterionConflict("A pending proof gate cannot block its own or another proof's producer");
  }
  const decision: Omit<DeferredCriterion, "proof"> = {
    runId, criterion: { id: criterion.id, text: criterion.text },
    followUp: { id: followUp.id, title: followUp.title }, downstream: { id: downstream.id, title: downstream.title },
    owner: move.owner, requirement: move.requirement, movedBy: move.actor, movedAt: now,
    amendment: move.amendment ? { ...move.amendment, approvedBy: move.actor, approvedAt: now } : null,
  };
  const result = db.prepare(`INSERT INTO workflow_deferred_criteria(run_id, follow_up_task_id, downstream_task_id, decision_json)
    VALUES (?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING`).run(runId, followUp.id, downstream.id, JSON.stringify(decision));
  if (!result.changes) throw new DeferredCriterionConflict("This run already has a deferred criterion");
  return { ...decision, proof: null };
}

export function approveDeferredProof(runId: string, input: Approval, now = Date.now()): DeferredCriterion {
  const approval = approveProofSchema.parse(input);
  const record = deferredCriterionForRun(runId);
  if (!record) throw new DeferredCriterionConflict("This run has no deferred criterion");
  if (record.proof) throw new DeferredCriterionConflict("Approved proof is immutable");
  let value: unknown;
  try { value = JSON.parse(approval.artifact); }
  catch { throw new DeferredCriterionConflict("Supply the receipt content, not a link or a description"); }
  const parsed = receiptSchema.safeParse(value);
  if (!parsed.success) throw new DeferredCriterionConflict("The record is not a completed delivery receipt");
  const receipt = parsed.data;
  const targetKeys = Object.keys(targetFields) as Array<keyof typeof targetFields>;
  if (targetKeys.some((key) => receipt[key] !== record.requirement[key])) {
    throw new DeferredCriterionConflict("The receipt does not identify the recorded alert, deployment and destination");
  }
  const nativeSource = receipt.kind !== "approved_equivalent" && receipt.source === record.requirement.source;
  if (!nativeSource && receipt.source !== record.amendment?.source) {
    throw new DeferredCriterionConflict("The receipt source is not the original or an approved alternative");
  }
  if (receipt.deliveredAt <= receipt.deployedAt || receipt.deliveredAt > now) {
    throw new DeferredCriterionConflict("Delivery must have been observed after deployment and no later than approval");
  }
  const proof = { artifact: JSON.stringify(receipt), receipt, approvedBy: approval.actor, approvedAt: now };
  const result = openDb().prepare(`UPDATE workflow_deferred_criteria SET proof_json = ? WHERE run_id = ? AND proof_json IS NULL`)
    .run(JSON.stringify(proof), runId);
  if (!result.changes) throw new DeferredCriterionConflict("Proof was already approved");
  return { ...record, proof };
}
