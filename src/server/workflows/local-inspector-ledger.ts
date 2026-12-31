import { INSPECTOR_REPLACEMENT_LIMIT, readStep, transportWake, type FollowUp } from "./local-inspector-recovery.ts";
import type { ProviderFailure } from "../llm/provider-failure.ts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { PersonaWorkloadRequest } from "@shared/repository-access.ts";
import type { WorkflowStore } from "./store.ts";
import { sha256 } from "./repository-artifact/format.ts";

export const digest = (value: unknown) => sha256(JSON.stringify(value));
export type Role = NonNullable<PersonaWorkloadRequest["inspectorUnit"]>["role"];
export class ReviewGap extends Error {
  constructor(readonly code: string, readonly item?: string, readonly detail?: unknown) {
    super(code);
  }
}

export class AssignmentGap extends ReviewGap {
  constructor(item: string, readonly check: "unit_id" | "item_count" | "duplicate_item" | "gap_item" |
    "unassigned_item" | "duplicate_source" | "missing_edit", readonly expected: number, readonly received: number) {
    super("assignment", item, { check, expected, received });
  }
}

interface Ownership {
  scope?: ReviewScope;
  attempt: string;
  identity: string;
  root: string;
  snapshot: string;
  deadline: number;
  workLimit: number;
  recovery?: { total: number; bytes: number; tokenBound: number };
  authorize(): boolean;
}

const checkpointBytes = 32 << 20;
type Recovery = FollowUp | { kind: "login" | "login_wait" } | { kind: "transport"; error: ProviderFailure };

interface Operation {
  version: number;
  identity: string;
  manifest_root: string;
  snapshot_digest: string;
  generation: number;
  deadline: number;
  state: string;
  active_call: string | null;
  active_unit: string | null;
  aggregate_json: string | null;
  calls: number;
  work_limit: number;
  accepted: number;
  retries: number;
}

function readOperation(db: DatabaseSync, attempt: string) {
  return db.prepare("SELECT * FROM workflow_inspector_operations WHERE attempt_id=?")
    .get(attempt) as unknown as Operation | undefined;
}

function gapRecord(identity: string, gap: ReviewGap) {
  return { id: digest([identity, gap.code, gap.item]), code: gap.code, item: gap.item, detail: gap.detail };
}

/** Only the exact, settled preflight may end this operation while its driver is parked. */
export function exhaustInspectorLogin(db: DatabaseSync, attempt: string, call: string, detail: string) {
  const row = readOperation(db, attempt);
  const retry = db.prepare(`SELECT unit_id FROM workflow_inspector_retries
    WHERE attempt_id=? AND call_id=? AND kind='login_wait'`).get(attempt, call);
  if (!row || !retry || row.active_call || row.state !== "running") return;
  const gap = new ReviewGap("authentication", String(retry.unit_id), detail);
  db.prepare("UPDATE workflow_inspector_operations SET state='incomplete',gap_json=? WHERE attempt_id=?")
    .run(JSON.stringify(gapRecord(row.identity, gap)), attempt);
}

function live(row: Operation | undefined): row is Operation {
  return (row?.version === 1 || row?.version === 2) && (row.state === "running" || row.state === "accepted") && Date.now() < row.deadline;
}

function owns(row: Operation | undefined, generation: number, identity: string, snapshot: string, deadline: number): row is Operation {
  return live(row) && row.generation === generation && row.identity === identity &&
    row.snapshot_digest === snapshot && row.deadline === deadline;
}

/** Run inside the transaction that inserts the workload, after the scheduler granted its slot. */
export function assertInspectorDispatch(db: DatabaseSync, request: PersonaWorkloadRequest) {
  const unit = request.inspectorUnit;
  if (!unit) return;
  const row = readOperation(db, request.attemptId);
  const step = db.prepare("SELECT step_deadline FROM workflow_inspector_recovery WHERE attempt_id=?").get(request.attemptId);
  if (!row || !owns(row, unit.generation, unit.operation, request.artifact.digest, row.deadline) ||
      request.deadline !== (step?.step_deadline ?? row.deadline) || request.deadline > row.deadline || request.deadline <= Date.now() ||
      row.state !== "running" || row.active_unit !== unit.unitId || row.active_call !== request.workloadId)
    throw new Error("Stale Inspector unit");
}

interface Receipt {
  unit_id: string;
  ordinal: number;
  role: Role | "page";
  input_digest: string;
  call_id: string | null;
  digest: string;
  receipt_json: string;
}

interface ReviewScope {
  runId: string;
  nodeId: string;
  submissionId: string;
  round: number;
  segment: number;
}

function extend(chain: string, row: Receipt) {
  if (sha256(row.receipt_json) !== row.digest) throw new ReviewGap("receipt", row.unit_id);
  return digest([chain, row.unit_id, row.role, row.input_digest, row.call_id, row.digest]);
}

// Check the original journal, including its terminal events and actual charge.
// Never move a call, forge a second charge or rebind a handle to another attempt.
function verifyChain(db: DatabaseSync, store: WorkflowStore, attempt: string, row: Operation, chain: string) {
  const rows = db.prepare(`SELECT u.*,w.state AS workload,l.state AS paid,w.digest AS snapshot,
    EXISTS(SELECT 1 FROM workflow_repository_events e WHERE e.workload_id=w.id AND e.kind='persona_returned') AS returned,
    EXISTS(SELECT 1 FROM workflow_repository_events e WHERE e.workload_id=w.id AND e.kind='terminal') AS terminal
    FROM workflow_inspector_units u LEFT JOIN workflow_repository_workloads w ON w.id=u.call_id AND w.attempt_id=u.attempt_id
    LEFT JOIN workflow_llm_calls l ON l.id=w.id AND l.node_attempt_id=u.attempt_id AND l.purpose='inspector_review'
    WHERE u.attempt_id=? ORDER BY u.ordinal`).iterate(attempt);
  const journal = store.inspectorAuditsByUnit(attempt);
  let seen = 0;
  try {
    for (const item of rows) {
      if (++seen !== item.ordinal) throw new ReviewGap("receipt", String(item.unit_id));
      chain = extend(chain, item as unknown as Receipt);
      if (item.role !== "page") {
        const batch = journal.next().value;
        if (item.workload !== "completed" || item.paid !== "succeeded" || item.snapshot !== row.snapshot_digest ||
            !item.returned || !item.terminal || !batch || batch.ordinal !== seen ||
            digest(batch.audits) !== JSON.parse(String(item.receipt_json)).audits)
          throw new ReviewGap("receipt", String(item.unit_id));
      } else if (item.call_id !== null) throw new ReviewGap("receipt", String(item.unit_id));
    }
    if (!journal.next().done || seen !== row.accepted) throw new ReviewGap("receipt");
  } finally {
    journal.return();
  }
  return chain;
}

// A correction may own findings and questions that aren't in its replacement.
// Seal the ordered instructions as well as the accepted prefix at a stop.
type HeldIssues = Pick<FollowUp, "findings" | "gaps"> & { unit: string };

function instructions(db: DatabaseSync, attempt: string, held?: HeldIssues) {
  const rows = db.prepare(`SELECT unit_id,call_id,kind,digest FROM workflow_inspector_retries
    WHERE attempt_id=? AND instruction_json IS NOT NULL ORDER BY call_id`).all(attempt);
  return digest([rows, held]);
}

interface Prefix {
  attempt: string;
  identity: string;
  accepted: number;
  chain: string;
  steps: string;
  held?: HeldIssues;
}

function attemptIdentity(key: string, attempt: string, submission: string, round: number, segment: number, parent?: Prefix) {
  return digest([key, attempt, submission, round, segment, parent]);
}

function priorReviews(db: DatabaseSync, store: WorkflowStore, owner: Ownership) {
  const scope = owner.scope;
  const prefix: Prefix[] = [];
  if (!scope || !store.submissionAllowsUnchangedReview(scope.submissionId)) return prefix;
  const rows = db.prepare(`SELECT o.*,a.state AS attempt_state
    FROM workflow_submissions s JOIN workflow_node_attempts a ON a.submission_id=s.id
    JOIN workflow_inspector_operations o ON o.attempt_id=a.id
    WHERE s.run_id=? AND a.node_id=? AND s.round>=? AND s.round<?
    ORDER BY s.round DESC,s.segment DESC,a.attempt DESC`).iterate(
    scope.runId, scope.nodeId, store.reviewStartRound(scope.runId), scope.round);
  let expected: string | undefined;
  for (const row of rows) {
    if (row.version !== 2 || row.state !== "incomplete" || row.attempt_state !== "error" || row.active_call ||
        row.snapshot_digest !== owner.snapshot || row.manifest_root !== owner.root || row.work_limit !== owner.workLimit) break;
    const gap = JSON.parse(String(row.gap_json));
    if (gap.key !== owner.identity) break;
    if (expected && expected !== row.attempt_id) throw new ReviewGap("receipt");
    prefix.push({ attempt: String(row.attempt_id), identity: String(row.identity), accepted: Number(row.accepted),
      chain: gap.chain, steps: gap.steps, held: gap.held });
    expected = gap.parent;
    if (!expected) break;
  }
  if (expected) throw new ReviewGap("receipt");
  return prefix.reverse();
}

function verifyPrefix(db: DatabaseSync, store: WorkflowStore, owner: Ownership, prefix: Prefix[]) {
  let parent: Prefix | undefined;
  for (const part of prefix) {
    const row = readOperation(db, part.attempt);
    const origin = db.prepare(`SELECT a.submission_id,s.round,s.segment FROM workflow_node_attempts a
      JOIN workflow_submissions s ON s.id=a.submission_id
      WHERE a.id=? AND a.node_id=? AND s.run_id=? AND a.state='error'`)
      .get(part.attempt, owner.scope!.nodeId, owner.scope!.runId);
    if (!row || !origin || row.state !== "incomplete" || row.active_call || row.accepted !== part.accepted ||
        row.identity !== part.identity || row.snapshot_digest !== owner.snapshot || row.manifest_root !== owner.root ||
        row.identity !== attemptIdentity(owner.identity, part.attempt, String(origin.submission_id),
          Number(origin.round), Number(origin.segment), parent) ||
        instructions(db, part.attempt, part.held) !== part.steps || verifyChain(db, store, part.attempt, row, row.identity) !== part.chain)
      throw new ReviewGap("receipt");
    parent = part;
  }
}

/** A writer is fenced even between workloads. A new driver may replay the accepted
 * prefix, but may never guess what happened to an outstanding provider call. */
export function openInspectorLedger(store: WorkflowStore, owner: Ownership) {
  const { attempt, scope, root, snapshot, workLimit } = owner;
  const version = scope ? 2 : 1;
  const prefix = store.transact(db => {
    if (!owner.authorize()) throw new ReviewGap("authorization");
    const prior = priorReviews(db, store, owner);
    verifyPrefix(db, store, owner, prior);
    return prior;
  });
  const identity = scope ? attemptIdentity(owner.identity, attempt, scope.submissionId, scope.round, scope.segment, prefix.at(-1)) : owner.identity;
  function operation() {
    const row = store.transact(db => readOperation(db, attempt));
    if (!row) throw new ReviewGap("ownership");
    return row;
  }
  function retry(db: DatabaseSync, row: Operation, code: string, request: Recovery | { kind: "interrupted" }) {
    const { active_call: call, active_unit: unit } = row;
    if (!call || !unit) throw new ReviewGap("ownership");
    const { kind } = request;
    let wake: number | undefined;
    if (kind === "correct" && row.calls >= row.work_limit) return "work_limit";
    if (kind === "transport" || kind === "interrupted") {
      // Both paths spend the same persisted allowance. Refuse before
      // settling the call, releasing ownership or recording a wake.
      const prior = Number(db.prepare(`SELECT count(*) AS n FROM workflow_inspector_retries
        WHERE attempt_id=? AND unit_id=? AND kind IN ('transport','interrupted')`).get(attempt, unit)?.n);
      if (prior >= INSPECTOR_REPLACEMENT_LIMIT) return "replacement_limit";
      if (kind === "transport") {
        wake = transportWake(request.error, prior, Date.now(), row.deadline);
        if (wake === undefined) return "transport_deadline";
      }
    }
    store.finishLlmCall(call, "failed", 0, code);
    const step = "gaps" in request ? request : undefined;
    const body = step ? JSON.stringify(step) : null;
    const bytes = Buffer.byteLength(body ?? "") + 256;
    if (bytes > 65536 || !db.prepare(`UPDATE workflow_inspector_operations SET active_call=NULL,active_unit=NULL,
        retries=retries+1,stored_bytes=stored_bytes+? WHERE attempt_id=? AND active_call=? AND stored_bytes+?<=?`)
      .run(bytes, attempt, call, bytes, checkpointBytes).changes) throw new ReviewGap("quota", unit);
    db.prepare(`INSERT INTO workflow_inspector_retries(attempt_id,unit_id,call_id,kind,instruction_json,digest)
      VALUES(?,?,?,?,?,?)`).run(attempt, unit, call, kind, body, sha256(body ?? ""));
    db.prepare(`UPDATE workflow_inspector_recovery SET wake=?,login_retry=max(login_retry,?),
      pending=max(pending,?) WHERE attempt_id=?`).run(wake ?? null, Number(kind === "login" || kind === "login_wait"),
      step ? Math.max(1, step.gaps.length) : 0, attempt);
    return "scheduled";
  }
  function sealGap(db: DatabaseSync, generation: number, chain: string, gap: ReviewGap, rejectedCall?: string, held?: HeldIssues) {
    const record = { ...gapRecord(identity, gap), ...(scope && {
      key: owner.identity, parent: prefix.at(-1)?.attempt, chain, steps: instructions(db, attempt, held), held,
    }) };
    // Only a settled rejection can release a call. An interruption with no
    // confirmed result must keep its outstanding call for reconciliation.
    db.prepare(`UPDATE workflow_inspector_operations SET state='incomplete',gap_json=?,
      active_call=CASE WHEN active_call=? THEN NULL ELSE active_call END
      WHERE attempt_id=? AND generation=? AND state='running'`).run(JSON.stringify(record), rejectedCall ?? null, attempt, generation);
    return record.id;
  }
  let restart: { unit: string; reason: string } | undefined;
  const initial = store.transact(db => {
    if (!owner.authorize()) throw new ReviewGap("authorization");
    db.prepare(`INSERT OR IGNORE INTO workflow_inspector_operations
      (attempt_id,version,identity,manifest_root,snapshot_digest,generation,deadline,work_limit,state)
      VALUES(?,?,?,?,?,0,?,?,'running')`).run(attempt, version, identity, root, snapshot, owner.deadline, workLimit);
    if (owner.recovery) {
      const { total, bytes, tokenBound } = owner.recovery;
      db.prepare(`INSERT OR IGNORE INTO workflow_inspector_recovery(attempt_id,started_at,total,bytes,token_bound)
        VALUES(?,?,?,?,?)`).run(attempt, Date.now(), total, bytes, tokenBound);
    }
    const row = operation();
    const unit = row.active_unit ?? undefined;
    if (row.version !== version) throw new ReviewGap("checkpoint_version_mismatch", unit);
    if (row.snapshot_digest !== snapshot) throw new ReviewGap("snapshot_mismatch", unit);
    if (row.manifest_root !== root) throw new ReviewGap("manifest_mismatch", unit);
    if (row.work_limit !== workLimit) throw new ReviewGap("work_limit_mismatch", unit);
    if (row.identity !== identity) throw new ReviewGap("identity_mismatch", unit);
    if (row.state === "incomplete") throw new ReviewGap("checkpoint_incomplete", unit);
    if (row.active_call) {
      // A missing workload is possible between claim and dispatch. A recorded
      // workload must belong to this call and have confirmed teardown.
      const call = row.active_call;
      if (!owner.recovery) throw new ReviewGap("recovery_disabled", unit);
      if (row.state !== "running") throw new ReviewGap("operation_not_running", unit);
      const paid = db.prepare(`SELECT state,run_id FROM workflow_llm_calls WHERE id=? AND node_attempt_id=?
        AND purpose='inspector_review'`).get(call, attempt);
      if (typeof paid?.run_id !== "string") throw new ReviewGap("call_owner_mismatch", unit);
      const workload = db.prepare("SELECT attempt_id,digest,state,error_code FROM workflow_repository_workloads WHERE id=?").get(call);
      if (workload && (workload.attempt_id !== attempt || workload.digest !== snapshot))
        throw new ReviewGap("workload_owner_mismatch", unit);
      if (workload && workload.state !== "failed") throw new ReviewGap("workload_not_failed", unit);
      const verified = verifyChain(db, store, attempt, row, identity);
      // A settled stop can use exactly the same prefix seal as a rejected
      // review. Return the gap so this transaction commits before we throw.
      function stop(code: string) {
        const gap = new ReviewGap(code, unit);
        if (scope) {
          store.finishLlmCall(call, "interrupted", 0, "workload_interrupted");
          sealGap(db, row.generation, verified, gap, call);
        }
        return gap;
      }
      if (!unit) return stop("missing_active_unit");
      if (workload && workload.error_code !== "workload_interrupted") return stop("workload_not_interrupted");
      if (paid.state !== "interrupted" && paid.state !== "running") return stop("call_not_interrupted");
      if (Date.now() >= row.deadline) return stop("deadline");
      if (row.calls >= row.work_limit) return stop("work_limit");
      // Unit IDs include the stable review inputs. A manual Resubmit of
      // that same review cannot buy a second automatic restart.
      const spent = db.prepare(`SELECT 1 FROM workflow_llm_calls l
        JOIN workflow_inspector_retries r ON r.call_id=l.id
        WHERE l.run_id=? AND r.unit_id=? AND r.kind='interrupted' LIMIT 1`).get(paid.run_id, unit);
      if (spent) return stop("restart_limit");
      if (retry(db, row, "workload_interrupted", { kind: "interrupted" }) !== "scheduled") return stop("replacement_limit");
      const returned = db.prepare("SELECT 1 FROM workflow_repository_events WHERE workload_id=? AND kind='persona_returned'").get(call);
      restart = { unit, reason: returned ? "unsealed_return" : "workload_interrupted" };
    }
    if (Date.now() >= row.deadline) throw new ReviewGap("deadline");
    db.prepare("UPDATE workflow_inspector_recovery SET wake=NULL WHERE attempt_id=?").run(attempt);
    db.prepare("UPDATE workflow_inspector_operations SET generation=generation+1 WHERE attempt_id=?").run(attempt);
    return operation();
  });
  if (initial instanceof ReviewGap) throw initial;
  const { generation, deadline } = initial;
  let ordinal = 0;
  let chain = identity;
  function authorizedOperation() {
    if (!owner.authorize()) return;
    const row = store.transact(db => readOperation(db, attempt));
    if (owns(row, generation, identity, snapshot, deadline) && row.manifest_root === root &&
        row.work_limit === workLimit) return row;
  }
  function current() {
    const row = authorizedOperation();
    if (!row) throw new ReviewGap("ownership");
    return row;
  }
  let source = 0, priorOrdinal = 0, reused = 0;
  let priorChain = prefix[0]?.identity;
  function remaining() {
    while (source < prefix.length && prefix[source]!.accepted === priorOrdinal) {
      if (priorChain !== prefix[source]!.chain) throw new ReviewGap("receipt");
      priorOrdinal = 0;
      priorChain = prefix[++source]?.identity;
    }
    return prefix[source];
  }
  function account(row: Receipt) {
    if (++ordinal !== row.ordinal) throw new ReviewGap("receipt", row.unit_id);
    chain = extend(chain, row);
  }
  function lookup(unit: string, role: Receipt["role"], input: string) {
    return store.transact(db => {
      const progress = current();
      const prior = remaining();
      const row = db.prepare("SELECT * FROM workflow_inspector_units WHERE attempt_id=? AND unit_id=?")
        .get(prior?.attempt ?? attempt, unit) as unknown as Receipt | undefined;
      if (!row) {
        if (prior || progress.accepted !== ordinal || progress.state !== "running") throw new ReviewGap("hole", unit);
        if (restart && restart.unit !== unit) throw new ReviewGap("active_unit_mismatch", unit);
        return;
      }
      if (row.role !== role || row.input_digest !== input) throw new ReviewGap("stale", unit);
      if (prior) {
        if (++priorOrdinal !== row.ordinal) throw new ReviewGap("receipt", unit);
        priorChain = extend(priorChain!, row);
      } else account(row);
      if (role !== "page") reused++;
      return { ...row, origin: prior?.attempt ?? attempt };
    });
  }
  function save(unit: string, role: Receipt["role"], input: string, call: string | null, receipt: string) {
    store.transact(db => {
      const progress = current();
      if (progress.active_call !== call || (call && progress.active_unit !== unit) ||
          progress.accepted !== ordinal || progress.state !== "running") throw new ReviewGap("stale", unit);
      const bytes = Buffer.byteLength(receipt) + 512;
      if (bytes > 65536 || !db.prepare(`UPDATE workflow_inspector_operations SET accepted=accepted+1,
          active_call=NULL, active_unit=NULL, stored_bytes=stored_bytes+?
          WHERE attempt_id=? AND stored_bytes+?<=?`).run(bytes, attempt, bytes, checkpointBytes).changes)
        throw new ReviewGap("quota", unit);
      const hash = sha256(receipt);
      db.prepare(`INSERT INTO workflow_inspector_units
        (attempt_id,unit_id,ordinal,role,generation,input_digest,call_id,receipt_json,digest)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(attempt, unit, ordinal + 1, role, generation, input, call, receipt, hash);
      account({ ordinal: ordinal + 1, unit_id: unit, role, input_digest: input, call_id: call, receipt_json: receipt, digest: hash });
    });
  }
  return {
    identity, generation, deadline, current, lookup, save,
    // The audit list also includes daemon pre-reads. Only a provider query
    // has a corresponding event, both on first verification and on replay.
    hasUnitAudit: (call: string) => store.transact(db => !!db.prepare(
      "SELECT 1 FROM workflow_repository_events WHERE workload_id=? AND kind='repository_query' LIMIT 1"
    ).get(call)),
    get reused() { return reused; },
    get restartReason() { return restart?.reason; },
    // A failed correction may itself report new issues. Resubmit can replace
    // that call, but it must keep those issues as well as the first refusal's.
    held: (unit: string) => prefix.flatMap(part => part.held?.unit === unit ? [part.held] : []),
    get retried() {
      return store.transact(db => Number(db.prepare(`SELECT count(DISTINCT unit_id) AS n
        FROM workflow_inspector_retries WHERE attempt_id=? AND kind='correct'`).get(attempt)?.n));
    },
    step: (unit: string) => store.transact(db => {
      for (const part of prefix) {
        const step = readStep(db, part.attempt, unit);
        if (step) return step;
      }
      return readStep(db, attempt, unit);
    }),
    progress(reviewed: number, synthesis: number, pending: number) {
      store.transact(db => {
        current();
        db.prepare(`UPDATE workflow_inspector_recovery SET reviewed=max(reviewed,?),synthesis=max(synthesis,?),pending=?
          WHERE attempt_id=?`).run(reviewed, synthesis, pending, attempt);
      });
    },
    claim(unit: string, insert: (id: string, number: number) => void, stepDeadline = deadline, id: string = randomUUID()) {
      return store.transact(db => {
        const row = current();
        if (restart && restart.unit !== unit) throw new ReviewGap("active_unit_mismatch", unit);
        if (row.active_call || row.calls >= workLimit || row.state !== "running") throw new ReviewGap("work_limit", unit);
        db.prepare("UPDATE workflow_inspector_operations SET active_call=?,active_unit=?,calls=calls+1 WHERE attempt_id=?")
          .run(id, unit, attempt);
        db.prepare("UPDATE workflow_inspector_recovery SET step_deadline=? WHERE attempt_id=?").run(stepDeadline, attempt);
        insert(id, row.calls + 1);
        restart = undefined;
        return { id, number: row.calls + 1 };
      });
    },
    /** The spawn gate refused this unit. Keep the sealed prefix and return its unused attempt. */
    defer(call: string) {
      store.transact(db => {
        const row = operation();
        if (row.generation !== generation || row.state !== "running" || row.active_call !== call)
          throw new ReviewGap("ownership");
        const workload = db.prepare("SELECT state,error_code FROM workflow_repository_workloads WHERE id=? AND attempt_id=?")
          .get(call, attempt);
        if (workload && workload.state !== "failed") throw new ReviewGap("defer_workload_not_failed", row.active_unit ?? undefined);
        if (workload && workload.error_code !== "live_run_draining") throw new ReviewGap("defer_not_draining", row.active_unit ?? undefined);
        if (db.prepare("SELECT 1 FROM workflow_repository_events WHERE workload_id=? AND kind='persona_returned'").get(call))
          throw new ReviewGap("defer_provider_returned", row.active_unit ?? undefined);
        db.prepare(`UPDATE workflow_inspector_operations SET active_call=NULL,active_unit=NULL,calls=calls-1
          WHERE attempt_id=?`).run(attempt);
        store.finishLlmCall(call, "interrupted", 0, "live_run_draining");
      });
    },
    recover(call: string, gap: ReviewGap, request: Recovery) {
      return store.transact(db => {
        const row = current();
        if (row.active_call !== call || !row.active_unit || row.state !== "running") throw new ReviewGap("ownership");
        const workload = db.prepare("SELECT state FROM workflow_repository_workloads WHERE id=?").get(call);
        if (workload && workload.state !== "failed") throw new ReviewGap("recovery_workload_not_failed", row.active_unit);
        if (request.kind === "login" && (db.prepare("SELECT login_retry FROM workflow_inspector_recovery WHERE attempt_id=?").get(attempt)?.login_retry ||
            db.prepare("SELECT 1 FROM workflow_repository_events WHERE workload_id=? AND kind='persona_returned'").get(call))) return "login_limit";
        // A failed preflight can wait for rotation even if it was the reread after
        // a refusal. A second launch, spent allowance or prior wait cannot buy another.
        if (request.kind === "login_wait" && (!workload || row.calls >= row.work_limit ||
            db.prepare("SELECT 1 FROM workflow_repository_events WHERE workload_id=? AND kind IN ('persona_started','persona_returned')").get(call) ||
            db.prepare("SELECT 1 FROM workflow_inspector_retries WHERE attempt_id=? AND kind='login_wait'").get(attempt))) return "login_wait_refused";
        return retry(db, row, request.kind === "login_wait" ? "provider_authentication_required" : gap.code, request);
      });
    },
    interrupt(call: string, gap: ReviewGap, errorCode: string, transport?: ProviderFailure, held?: HeldIssues) {
      // Losing the grant forbids dispatch and publication. The owner must still
      // settle a recorded refusal in the supervisor's failure transaction.
      return store.transact(db => {
        const row = operation();
        if (row.generation !== generation || row.active_call !== call || row.state !== "running")
          throw new ReviewGap("ownership");
        const workload = db.prepare("SELECT state,error_code FROM workflow_repository_workloads WHERE id=? AND attempt_id=?")
          .get(call, attempt);
        if (workload?.state !== "failed" || workload.error_code === "workload_interrupted") {
          store.finishLlmCall(call, "interrupted", 0, "inspector_authorization_lost");
          return "interrupted";
        }
        if (transport && retry(db, row, gap.code, { kind: "transport", error: transport }) === "scheduled") return "waiting";
        store.finishLlmCall(call, "failed", 0, errorCode);
        sealGap(db, generation, chain, gap, call, held);
        return "stopped";
      });
    },
    failed(call: string, gap: ReviewGap, errorCode: string, retry: boolean, held?: HeldIssues) {
      return store.transact(db => {
        const row = operation();
        if (row.generation !== generation || row.active_call !== call || row.state !== "running") return false;
        // The supervisor records a terminal workload only after teardown.
        // A missing row means dispatch was refused before the executor started.
        const workload = db.prepare("SELECT state FROM workflow_repository_workloads WHERE id=? AND attempt_id=?")
          .get(call, attempt);
        if (workload && workload.state !== "failed" && workload.state !== "completed") {
          sealGap(db, generation, chain, gap);
          return false;
        }
        store.finishLlmCall(call, "failed", 0, errorCode);
        if (retry && !row.retries && !db.prepare(`SELECT 1 FROM workflow_repository_events
            WHERE workload_id=? AND kind='persona_returned'`).get(call)) {
          db.prepare(`UPDATE workflow_inspector_operations SET active_call=NULL, retries=retries+1
            WHERE attempt_id=?`).run(attempt);
          return true;
        }
        sealGap(db, generation, chain, gap, call, held);
        return false;
      });
    },
    incomplete(gap: ReviewGap) {
      return store.transact(db => sealGap(db, generation, chain, gap));
    },
    publish(aggregate: { root: string; blocked: boolean; count: number; body: string | null; artifact: string | null }) {
      return store.transact(db => {
        const row = current();
        if (restart) throw new ReviewGap("active_unit_mismatch", restart.unit);
        if (remaining()) throw new ReviewGap("hole");
        verifyPrefix(db, store, owner, prefix);
        const verified = verifyChain(db, store, attempt, row, identity);
        // Retention can fail after the final receipt was sealed. In that case
        // the last verified segment still owns the root, even with no new call.
        const previous = ordinal === 0 ? prefix.findLast(part => part.accepted > 0) : undefined;
        if (!db.prepare(`SELECT 1 FROM workflow_inspector_units WHERE attempt_id=? AND unit_id=? AND ordinal=?
          AND role IN ('single','integration')`).get(previous?.attempt ?? attempt, aggregate.root, previous?.accepted ?? ordinal))
          throw new ReviewGap("aggregate");
        const body = JSON.stringify({ chain, aggregate });
        if (row.active_call || row.accepted !== ordinal || verified !== chain ||
            (row.aggregate_json !== null && row.aggregate_json !== body)) throw new ReviewGap("aggregate");
        current();
        db.prepare("UPDATE workflow_inspector_operations SET state='accepted',aggregate_json=? WHERE attempt_id=?")
          .run(body, attempt);
        // Only this generation may publish this exact decision. Recheck the same
        // live policy and persisted scope used to accept every receipt.
        return () => store.transact(() => {
          const accepted = authorizedOperation();
          return accepted?.state === "accepted" && accepted.active_call === null && accepted.aggregate_json === body;
        });
      });
    },
  };
}
