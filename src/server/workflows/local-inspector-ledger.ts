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

interface Ownership {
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
  return row?.version === 1 && (row.state === "running" || row.state === "accepted") && Date.now() < row.deadline;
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

/** A writer is fenced even between workloads. A new driver may replay the accepted
 * prefix, but may never guess what happened to an outstanding provider call. */
export function openInspectorLedger(store: WorkflowStore, owner: Ownership) {
  const { attempt, identity, root, snapshot, workLimit } = owner;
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
    if (kind === "transport" || kind === "interrupted") {
      // Both paths spend the same persisted allowance. Refuse before
      // settling the call, releasing ownership or recording a wake.
      const prior = Number(db.prepare(`SELECT count(*) AS n FROM workflow_inspector_retries
        WHERE attempt_id=? AND unit_id=? AND kind IN ('transport','interrupted')`).get(attempt, unit)?.n);
      if (prior >= INSPECTOR_REPLACEMENT_LIMIT) return false;
      if (kind === "transport") {
        wake = transportWake(request.error, prior, Date.now(), row.deadline);
        if (wake === undefined) return false;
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
    return true;
  }
  const initial = store.transact(db => {
    if (!owner.authorize()) throw new ReviewGap("authorization");
    db.prepare(`INSERT OR IGNORE INTO workflow_inspector_operations
      (attempt_id,version,identity,manifest_root,snapshot_digest,generation,deadline,work_limit,state)
      VALUES(?,1,?,?,?,0,?,?,'running')`).run(attempt, identity, root, snapshot, owner.deadline, workLimit);
    if (owner.recovery) {
      const { total, bytes, tokenBound } = owner.recovery;
      db.prepare(`INSERT OR IGNORE INTO workflow_inspector_recovery(attempt_id,started_at,total,bytes,token_bound)
        VALUES(?,?,?,?,?)`).run(attempt, Date.now(), total, bytes, tokenBound);
    }
    const row = operation();
    if (row.version !== 1 || row.identity !== identity || row.snapshot_digest !== snapshot || row.manifest_root !== root || row.work_limit !== workLimit ||
        row.state === "incomplete") throw new ReviewGap("unreconciled", row.active_unit ?? undefined);
    if (Date.now() >= row.deadline) throw new ReviewGap("deadline");
    if (row.active_call) {
      // Called only after the supervisor has confirmed all pending cancellations.
      // A return without a sealed receipt is paid but cannot be reused.
      const call = row.active_call;
      const workload = db.prepare("SELECT state,error_code FROM workflow_repository_workloads WHERE id=?").get(call);
      if (!owner.recovery || !row.active_unit || (workload && (workload.state !== "failed" ||
          workload.error_code !== "workload_interrupted"))) throw new ReviewGap("unreconciled", row.active_unit ?? undefined);
      if (!retry(db, row, "workload_interrupted", { kind: "interrupted" })) throw new ReviewGap("interrupted", row.active_unit);
    }
    db.prepare("UPDATE workflow_inspector_recovery SET wake=NULL WHERE attempt_id=?").run(attempt);
    db.prepare("UPDATE workflow_inspector_operations SET generation=generation+1 WHERE attempt_id=?").run(attempt);
    return operation();
  });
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
  function account(row: Receipt) {
    if (++ordinal !== row.ordinal || sha256(row.receipt_json) !== row.digest) throw new ReviewGap("receipt", row.unit_id);
    chain = digest([chain, row.unit_id, row.role, row.input_digest, row.call_id, row.digest]);
  }
  function lookup(unit: string, role: Receipt["role"], input: string) {
    return store.transact(db => {
      const progress = current();
      const row = db.prepare("SELECT * FROM workflow_inspector_units WHERE attempt_id=? AND unit_id=?")
        .get(attempt, unit) as unknown as Receipt | undefined;
      if (!row) {
        if (progress.accepted !== ordinal || progress.state !== "running") throw new ReviewGap("hole", unit);
        return;
      }
      if (row.role !== role || row.input_digest !== input) throw new ReviewGap("stale", unit);
      account(row);
      return row;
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
  function recordGap(db: DatabaseSync, gap: ReviewGap, rejectedCall?: string) {
    const record = gapRecord(identity, gap);
    // Only a settled rejection can release a call. An interruption with no
    // confirmed result must keep its outstanding call for reconciliation.
    db.prepare(`UPDATE workflow_inspector_operations SET state='incomplete',gap_json=?,
      active_call=CASE WHEN active_call=? THEN NULL ELSE active_call END
      WHERE attempt_id=? AND generation=? AND state='running'`).run(JSON.stringify(record), rejectedCall ?? null, attempt, generation);
    return record.id;
  }
  return {
    generation, deadline, current, lookup, save,
    step: (unit: string) => store.transact(db => readStep(db, attempt, unit)),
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
        if (row.active_call || row.calls >= workLimit || row.state !== "running") throw new ReviewGap("work_limit", unit);
        db.prepare("UPDATE workflow_inspector_operations SET active_call=?,active_unit=?,calls=calls+1 WHERE attempt_id=?")
          .run(id, unit, attempt);
        db.prepare("UPDATE workflow_inspector_recovery SET step_deadline=? WHERE attempt_id=?").run(stepDeadline, attempt);
        insert(id, row.calls + 1);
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
        if ((workload && (workload.state !== "failed" || workload.error_code !== "live_run_draining")) ||
            db.prepare("SELECT 1 FROM workflow_repository_events WHERE workload_id=? AND kind='persona_returned'").get(call))
          throw new ReviewGap("unreconciled", row.active_unit ?? undefined);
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
        if (workload && workload.state !== "failed") throw new ReviewGap("unreconciled", row.active_unit);
        if (request.kind === "login" && (db.prepare("SELECT login_retry FROM workflow_inspector_recovery WHERE attempt_id=?").get(attempt)?.login_retry ||
            db.prepare("SELECT 1 FROM workflow_repository_events WHERE workload_id=? AND kind='persona_returned'").get(call))) return false;
        // A failed preflight can wait for rotation even if it was the reread after
        // a refusal. A second launch, spent allowance or prior wait cannot buy another.
        if (request.kind === "login_wait" && (!workload || row.calls >= row.work_limit ||
            db.prepare("SELECT 1 FROM workflow_repository_events WHERE workload_id=? AND kind IN ('persona_started','persona_returned')").get(call) ||
            db.prepare("SELECT 1 FROM workflow_inspector_retries WHERE attempt_id=? AND kind='login_wait'").get(attempt))) return false;
        return retry(db, row, request.kind === "login_wait" ? "provider_authentication_required" : gap.code, request);
      });
    },
    interrupt(call: string, gap: ReviewGap, errorCode: string, transport?: ProviderFailure) {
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
        if (transport && retry(db, row, gap.code, { kind: "transport", error: transport })) return "waiting";
        store.finishLlmCall(call, "failed", 0, errorCode);
        recordGap(db, gap, call);
        return "stopped";
      });
    },
    failed(call: string, gap: ReviewGap, errorCode: string, retry: boolean) {
      return store.transact(db => {
        const row = operation();
        if (row.generation !== generation || row.active_call !== call || row.state !== "running") return false;
        // The supervisor records a terminal workload only after teardown.
        // A missing row means dispatch was refused before the executor started.
        const workload = db.prepare("SELECT state FROM workflow_repository_workloads WHERE id=? AND attempt_id=?")
          .get(call, attempt);
        if (workload && workload.state !== "failed" && workload.state !== "completed") {
          recordGap(db, gap);
          return false;
        }
        store.finishLlmCall(call, "failed", 0, errorCode);
        if (retry && !row.retries && !db.prepare(`SELECT 1 FROM workflow_repository_events
            WHERE workload_id=? AND kind='persona_returned'`).get(call)) {
          db.prepare(`UPDATE workflow_inspector_operations SET active_call=NULL, retries=retries+1
            WHERE attempt_id=?`).run(attempt);
          return true;
        }
        recordGap(db, gap, call);
        return false;
      });
    },
    incomplete(gap: ReviewGap) {
      return store.transact(db => recordGap(db, gap));
    },
    publish(aggregate: { root: string; blocked: boolean; count: number; body: string | null; artifact: string | null }) {
      return store.transact(db => {
        const row = current();
        let seen = 0, verified = identity;
        const rows = db.prepare(`SELECT u.*,w.state AS workload,l.state AS paid,w.digest AS snapshot,
          EXISTS(SELECT 1 FROM workflow_repository_events e WHERE e.workload_id=w.id AND e.kind='persona_returned') AS returned,
          EXISTS(SELECT 1 FROM workflow_repository_events e WHERE e.workload_id=w.id AND e.kind='terminal') AS terminal
          FROM workflow_inspector_units u LEFT JOIN workflow_repository_workloads w ON w.id=u.call_id AND w.attempt_id=u.attempt_id
          LEFT JOIN workflow_llm_calls l ON l.id=w.id AND l.node_attempt_id=u.attempt_id AND l.purpose='inspector_review'
          WHERE u.attempt_id=? ORDER BY u.ordinal`).iterate(attempt);
        const journal = store.inspectorAuditsByUnit(attempt);
        try {
          for (const item of rows) {
            if (++seen !== item.ordinal || sha256(String(item.receipt_json)) !== item.digest)
              throw new ReviewGap("receipt", String(item.unit_id));
            if (item.role !== "page") {
              const batch = journal.next().value;
              if (item.workload !== "completed" || item.paid !== "succeeded" || item.snapshot !== snapshot ||
                  !item.returned || !item.terminal || !batch || batch.ordinal !== seen ||
                  digest(batch.audits) !== JSON.parse(String(item.receipt_json)).audits)
                throw new ReviewGap("receipt", String(item.unit_id));
            }
            verified = digest([verified, item.unit_id, item.role, item.input_digest, item.call_id, item.digest]);
          }
          if (!journal.next().done) throw new ReviewGap("receipt");
        } finally {
          journal.return();
        }
        if (!db.prepare(`SELECT 1 FROM workflow_inspector_units WHERE attempt_id=? AND unit_id=? AND ordinal=?
          AND role IN ('single','integration')`).get(attempt, aggregate.root, ordinal)) throw new ReviewGap("aggregate");
        const body = JSON.stringify({ chain, aggregate });
        if (row.active_call || seen !== ordinal || row.accepted !== ordinal || verified !== chain ||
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
