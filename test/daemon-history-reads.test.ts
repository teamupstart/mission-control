import { seedJournalBacklog } from "./helpers/daemon-history-fixture.ts";
import { fleetSessionFigures } from "./helpers/fleet-ledger.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openDb, sessionCostFor, upgradeDatabaseToCurrentSchema } from "../src/server/db.ts";
import { WorkflowStore } from "../src/server/workflows/store.ts";
import { freezeWorkflowRunIntent } from "../src/server/workflows/intent-fingerprint.ts";
import { createTelemetryTables, migrateTelemetry } from "../src/server/telemetry/schema.ts";
import { journalBacklog, deliveryCounts, usedBytes, usedBytesForAdmission, notePrObservationBytesAdded, resetUsedBytesCache } from "../src/server/telemetry/store.ts";

test("telemetry charge includes pre-upgrade rows and follows updates, rollback and deletion", () => {
  const db = new DatabaseSync(":memory:");
  try {
    createTelemetryTables(db);
    db.exec("INSERT INTO telemetry_resources VALUES ('old', 'é', 0)");
    migrateTelemetry(db);
    assert.equal(usedBytes(db), 1);
    db.exec("BEGIN; UPDATE telemetry_resources SET attributes_json = 'longer'");
    assert.equal(usedBytes(db), 6);
    db.exec("ROLLBACK");
    migrateTelemetry(db);
    assert.equal(usedBytes(db), 1);
    db.exec("DELETE FROM telemetry_resources");
    assert.equal(usedBytes(db), 0);
  } finally {
    db.close();
  }
});

test("a retained PR observation adds the same charge to admission and the durable total", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => { resetUsedBytesCache(); db.close(); });
  createTelemetryTables(db);
  migrateTelemetry(db);
  resetUsedBytesCache();
  assert.equal(usedBytesForAdmission(db, 0), 0);
  const insert = db.prepare(`INSERT INTO telemetry_pr_observations VALUES
    ('task',?,'url','repo','primary','bug','{}',?,1,NULL,2)`);
  let total = 0;
  for (const [key, session] of [["a", null], ["b", "é"]] as const) {
    insert.run(key, session);
    notePrObservationBytesAdded(db, "task", key);
    total += 4 + 1 + 3 + 4 + 7 + 3 + 2 + (session ? 1 : 0) + 24;
    assert.equal(usedBytes(db), total);
    assert.equal(usedBytesForAdmission(db, 0), total);
  }
});

test("projection state is charged in UTF-8 bytes during backfill, update and deletion", () => {
  const db = new DatabaseSync(":memory:");
  try {
    createTelemetryTables(db);
    db.exec(`INSERT INTO telemetry_projection_state
      (projection, profile, state_version, consumed_seq, state_json, updated_at)
      VALUES ('usage', 'user', 1, 1, '"é"', 1)`);
    migrateTelemetry(db);
    assert.equal(usedBytes(db), 4); // Two quote bytes and a two-byte character.
    db.exec(`UPDATE telemetry_projection_state SET state_json = '"🌎"'`);
    assert.equal(usedBytes(db), 6);
    db.exec("DELETE FROM telemetry_projection_state");
    assert.equal(usedBytes(db), 0);
  } finally {
    db.close();
  }
});

test("fleet windows read bounded timestamp buckets and exclude automation twins across midnight", t => {
  const db = openDb();
  db.exec(`INSERT INTO usage_ledger(note_key,window_end_ns,ts,cost_usd,input,cost_known) VALUES
    ('previous','a',100,0,2,0), ('current','b',200,0.5,3,1), ('automated','c',200,4,8,1);
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind) VALUES ('reviewer','automated',50,'automation')`);
  const prepare = db.prepare.bind(db);
  const plans: string[] = [];
  t.mock.method(db, "prepare", (sql: string) => {
    assert.doesNotMatch(sql, /FROM usage_ledger/i);
    if (sql.includes("$start")) {
      plans.push(...prepare("EXPLAIN QUERY PLAN " + sql).all({ $start: 100, $kind: "session" }).map(row => String(row.detail)));
    }
    return prepare(sql);
  });
  assert.deepEqual(fleetSessionFigures(200, 100), {
    estimatedCostToday: 0.5, estimatedBurnPerHour: null, tokensToday: 3,
  });
  assert.ok(plans.some(p => /SEARCH fleet_usage_buckets USING PRIMARY KEY/.test(p)), plans.join("\n"));
  assert.ok(!plans.some(p => p.includes("SCAN fleet_usage_buckets")), plans.join("\n"));
});

test("resumption selects indexed lifecycle metadata without loading historical intents", t => {
  const db = openDb();
  const insert = db.prepare(`INSERT INTO workflow_runs
    (id,binding_id,workflow_version_id,status,current_phase,max_repair_rounds,trigger_source,
     trigger_key,started_at,updated_at,intent_json) VALUES (?, 'binding','version',?,'phase',5,'manual',?,1,1,?)`);
  const intent = JSON.stringify("x".repeat(2_900_000));
  for (let i = 0; i < 20; i++) insert.run(String(i), "completed", String(i), intent);
  insert.run("parked", "waiting_for_session", "parked", intent);
  const prepare = db.prepare.bind(db);
  const plans: string[] = [];
  t.mock.method(db, "prepare", (sql: string) => {
    if (sql.includes("workflow_runs")) {
      assert.doesNotMatch(sql, /SELECT \*|intent_json/i);
      plans.push(...prepare("EXPLAIN QUERY PLAN " + sql).all(...Array.from(sql.matchAll(/\?/g), () => null))
        .map(row => String(row.detail)));
    }
    return prepare(sql);
  });
  const ids = [...new WorkflowStore(db).resumptionCandidatePages()].flatMap(page => page.candidates).map(run => run.id);
  assert.deepEqual(ids, ["parked"]);
  assert.ok(plans.some(p => p.includes("SEARCH workflow_runs") && p.includes("resumption")), plans.join("\n"));
  assert.ok(plans.length && !plans.some(p => p.startsWith("SCAN workflow_runs") && !p.includes("resumption")), plans.join("\n"));
});

test("session cost reads the pricing groups and latest timestamp by index after updates and retention", t => {
  const db = openDb();
  db.exec(`INSERT INTO usage_ledger(note_key,window_end_ns,ts,model_id,input,cost_known,cost_usd)
    VALUES ('long-lived','1',10,'old',12,1,0.25), ('long-lived','2',20,'old',20,0,0);
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind) VALUES ('long-lived','3',30,'automation')`);
  const prepare = db.prepare.bind(db);
  const plans: string[] = [];
  t.mock.method(db, "prepare", (sql: string) => {
    if (sql.includes("FROM session_usage_totals") || sql.includes("FROM usage_ledger WHERE note_key")) {
      plans.push(...prepare("EXPLAIN QUERY PLAN " + sql).all({ $key: "long-lived" }).map(row => String(row.detail)));
    }
    return prepare(sql);
  });
  assert.equal(sessionCostFor("long-lived")?.costUsd, null);
  assert.ok(plans.some(p => /SEARCH session_usage_totals USING PRIMARY KEY/.test(p)), plans.join("\n"));
  assert.ok(plans.some(p => /SEARCH usage_ledger USING COVERING INDEX idx_session_usage_latest/.test(p)), plans.join("\n"));
  db.exec(`UPDATE usage_ledger SET cost_known=1, cost_usd=0.5, model_id='new', pricing_version='v1'
    WHERE note_key='long-lived' AND window_end_ns='2'`);
  const priced = sessionCostFor("long-lived")!;
  assert.deepEqual([priced.input, priced.costUsd, priced.pricingModels, priced.pricingVersions, priced.updatedAt],
    [32, 0.75, ["new", "old"], ["v1"], 20]);
  db.exec("BEGIN; DELETE FROM usage_ledger WHERE note_key='long-lived' AND ts=20");
  assert.equal(sessionCostFor("long-lived")?.updatedAt, 10);
  db.exec("ROLLBACK");
  assert.deepEqual(sessionCostFor("long-lived"), priced);
  db.exec("DELETE FROM usage_ledger WHERE note_key='long-lived' AND spend_kind='session'");
  assert.equal(sessionCostFor("long-lived"), null);
});

test("sweep selects each recovery phase, skips malformed gates and clears an inactive run's persisted streak", async t => {
  const db = openDb();
  const store = new WorkflowStore(db);
  // Isolate this sweep from the parked selection fixture.
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM workflow_runs");
    const add = db.prepare(`INSERT INTO workflow_runs(id,binding_id,workflow_version_id,status,current_phase,
      max_repair_rounds,trigger_source,trigger_key,started_at,updated_at,gate_state_json)
      VALUES (?, 'binding','version',?,?,5,'manual',?,1,?,?)`);
    const gate = { preparationRecovery: { kind: "capture", submissionId: "s", attempts: 1, limit: 2, state: "pending", retryAt: null } };
    const mapping = { preparationRecovery: { ...gate.preparationRecovery, kind: "mapping" } };
    const prDraft = { preparationRecovery: { ...gate.preparationRecovery, kind: "pr_draft" } };
    const eligible = [
      ["waiting_for_session", "persona_feedback"], ["waiting_for_evidence_readiness", "waiting"],
      ["capturing", "capturing"], ["running", "activating"], ["blocked", "preflight_refinement_exhausted"],
      ["blocked", "capture_interrupted"], ["blocked", "image_evidence_capture"], ["blocked", "evidence_reconciliation_error"],
      ["blocked", "pull_request_draft_capture"],
    ];
    const ids = eligible.map(([status, phase]) => {
      const id = status + "-" + phase;
      const payload = phase === "image_evidence_capture"
        ? gate
        : phase === "evidence_reconciliation_error"
          ? mapping
          : phase === "pull_request_draft_capture"
            ? prDraft
            : null;
      add.run(id, status!, phase!, id, 1, payload && JSON.stringify(payload));
      return id;
    });
    add.run("mismatched", "blocked", "evidence_reconciliation_error", "mismatched", 1, JSON.stringify(gate));
    add.run("bad-gate", "blocked", "image_evidence_capture", "bad-gate", 5, "{");
    add.run("wrong-running", "running", "capturing", "wrong-running", 1, null);
    add.run("wrong-blocked", "blocked", "activating", "wrong-blocked", 1, null);
    add.run("inactive", "completed", "completed", "inactive", 1, null);
    store.setResumptionFailureStreak("inactive", { kind: "resumption_failed", submissionId: null,
      fingerprint: "failed", count: 1, consecutive: 1, pending: false });
    const selected = [...store.resumptionCandidatePages()].flatMap(page => page.candidates);
    assert.deepEqual(selected.map(run => run.id).sort(), [...ids, "inactive", "mismatched"].sort());
    assert.deepEqual(selected.find(run => run.currentPhase === "image_evidence_capture")?.gateState, gate);
    assert.deepEqual(selected.find(run => run.id === "blocked-evidence_reconciliation_error")?.gateState, mapping);
    assert.deepEqual(selected.find(run => run.id === "blocked-pull_request_draft_capture")?.gateState, prDraft);
    const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
    const { Registry } = await import("../src/server/registry.ts");
    const manager = new WorkflowManager(new Registry(), store);
    const recover = t.mock.method(manager as unknown as { resumeEvidencePreparation(id: string): Promise<void> },
      "resumeEvidencePreparation", async () => {});
    const readiness = t.mock.method(manager as unknown as { resumeEvidenceReadiness(id: string): Promise<void> },
      "resumeEvidenceReadiness", async () => {});
    const parked = t.mock.method(manager as unknown as { resumeParkedRun(id: string): Promise<void> },
      "resumeParkedRun", async () => {});
    await manager.sweepResumptions();
    assert.deepEqual(recover.mock.calls.map(call => call.arguments[0]).sort(),
      ["blocked-evidence_reconciliation_error", "blocked-image_evidence_capture", "blocked-pull_request_draft_capture"]);
    assert.deepEqual(readiness.mock.calls.map(call => call.arguments[0]).sort(), [
      "blocked-capture_interrupted", "blocked-preflight_refinement_exhausted", "capturing-capturing",
      "running-activating", "waiting_for_evidence_readiness-waiting",
    ]);
    assert.deepEqual(parked.mock.calls.map(call => call.arguments[0]), ["waiting_for_session-persona_feedback"]);
    assert.equal(store.resumptionFailureStreak("inactive"), null);
  } finally {
    db.exec("ROLLBACK");
  }
});

test("a sweep yields across retained malformed gates and recovers a healthy run with the same timestamp", async t => {
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const db = openDb();
  db.exec("SAVEPOINT backlog");
  t.after(() => db.exec("ROLLBACK TO backlog; RELEASE backlog"));
  db.exec("DELETE FROM workflow_runs");
  const add = db.prepare(`INSERT INTO workflow_runs(id,binding_id,workflow_version_id,status,current_phase,
    max_repair_rounds,trigger_source,trigger_key,started_at,updated_at,gate_state_json)
    VALUES (?, 'binding','version','blocked','image_evidence_capture',5,'manual',?,1,1,?)`);
  const malformed = " ".repeat(64_000) + "{";
  for (let i = 0; i < 128; i++) add.run("bad-" + i, "bad-" + i, malformed);
  // A syntactically valid oversized gate must also be skipped, before it is copied into JS.
  const recovery = { preparationRecovery: { kind: "capture", submissionId: "s", attempts: 1, limit: 2, state: "pending", retryAt: null } };
  add.run("bad-size", "bad-size", JSON.stringify({ ...recovery, extra: "x".repeat(2_000_000) }));
  add.run("a-healthy", "a-healthy", JSON.stringify(recovery));
  const manager = new WorkflowManager(new Registry(), new WorkflowStore(db));
  const recover = t.mock.method(manager as unknown as { resumeEvidencePreparation(id: string): Promise<void> },
    "resumeEvidencePreparation", async () => {});
  let rejected = 0;
  let consecutive = 0;
  let mostPerTurn = 0;
  t.mock.method(console, "error", (line: string) => {
    assert.match(line, /malformed_durable_row/);
    if (consecutive === 0) setImmediate(() => { consecutive = 0; });
    mostPerTurn = Math.max(mostPerTurn, ++consecutive);
    rejected++;
  });
  await manager.sweepResumptions();
  assert.equal(rejected, 129);
  assert.ok(mostPerTurn <= 4, `diagnosed ${mostPerTurn} gates in one turn`);
  assert.deepEqual(recover.mock.calls.map(call => call.arguments[0]), ["a-healthy"]);
  t.diagnostic(`${rejected} malformed gates, at most ${mostPerTurn} per event-loop turn before recovery`);
});

test("a sweep recovers each run once when a processed run moves behind the page cursor", async t => {
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const db = openDb();
  db.exec("SAVEPOINT moving_candidate");
  t.after(() => db.exec("ROLLBACK TO moving_candidate; RELEASE moving_candidate"));
  db.exec("DELETE FROM workflow_runs");
  const add = db.prepare(`INSERT INTO workflow_runs(id,binding_id,workflow_version_id,status,current_phase,
    max_repair_rounds,trigger_source,trigger_key,started_at,updated_at)
    VALUES (?, 'binding','version','waiting_for_session','persona_feedback',5,'manual',?,1,?)`);
  const ids = ["moving", "second", "third", "fourth", "later"];
  ids.forEach((id, i) => add.run(id, id, 10 - i));
  const store = new WorkflowStore(db);
  const pages: string[][] = [];
  const readPages = store.resumptionCandidatePages.bind(store);
  t.mock.method(store, "resumptionCandidatePages", function* () {
    for (const page of readPages()) {
      pages.push(page.candidates.map(run => run.id));
      yield page;
    }
  });
  const manager = new WorkflowManager(new Registry(), store);
  const recover = t.mock.method(manager as unknown as { resumeParkedRun(id: string): Promise<void> },
    "resumeParkedRun", async (id: string) => {
      if (id === "moving") db.exec("UPDATE workflow_runs SET updated_at=1 WHERE id='moving'");
    });
  await manager.sweepResumptions();
  assert.deepEqual(pages, [ids.slice(0, 4), ["later", "moving"]]);
  assert.deepEqual(recover.mock.calls.map(call => call.arguments[0]), ids);
});

test("failure cache cleanup yields between batches and preserves the current sweep's candidate", async t => {
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const db = openDb();
  db.exec("SAVEPOINT failure_cache");
  t.after(() => db.exec("ROLLBACK TO failure_cache; RELEASE failure_cache"));
  db.exec("DELETE FROM workflow_runs");
  const gate = { preparationRecovery: { kind: "mapping", submissionId: "s", attempts: 1, limit: 2, state: "stalled", retryAt: null } };
  db.prepare(`INSERT INTO workflow_runs(id,binding_id,workflow_version_id,status,current_phase,
    max_repair_rounds,trigger_source,trigger_key,started_at,updated_at,gate_state_json)
    VALUES ('current','binding','version','blocked','evidence_reconciliation_error',5,'manual','current',1,1,?)`).run(JSON.stringify(gate));
  const manager = new WorkflowManager(new Registry(), new WorkflowStore(db));
  const failures = (manager as unknown as { resumptionFailures: Map<string, unknown> }).resumptionFailures;
  const cached = { updatedAt: 1, streak: { kind: "resumption_failed", submissionId: null, fingerprint: "failed",
    count: 2, consecutive: 2, pending: false } };
  for (let i = 0; i < 1025; i++) failures.set("gone-" + i, cached);
  failures.set("current", cached);

  const sizes = [failures.size];
  let observer = setImmediate(function sample() {
    sizes.push(failures.size);
    observer = setImmediate(sample);
  });
  try {
    await manager.sweepResumptions();
  } finally {
    clearImmediate(observer);
  }
  sizes.push(failures.size);
  assert.deepEqual([...failures.keys()], ["current"]);
  assert.equal(failures.get("current"), cached);
  const maxRemoved = Math.max(...sizes.slice(1).map((size, i) => sizes[i]! - size));
  t.diagnostic(`1025 stale failures, 1 current candidate, at most ${maxRemoved} removals per event-loop turn`);
  assert.ok(maxRemoved <= 256, `removed ${maxRemoved} cached failures in one turn`);
});

test("readiness sweeps leave unchanged multi-MB submissions unopened", async t => {
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  upgradeDatabaseToCurrentSchema(db);
  db.exec(`INSERT INTO workflow_bindings(id,workflow_version_id,note_key,trigger_mode,delivery_mode,state,max_repair_rounds,created_at,updated_at)
      VALUES ('binding','version','note','manual','live','active',5,1,1);
    INSERT INTO workflow_runs(id,binding_id,workflow_version_id,status,current_phase,max_repair_rounds,trigger_source,trigger_key,started_at,updated_at)
      VALUES ('waiting','binding','version','waiting_for_evidence_readiness','evidence_readiness',5,'manual','root',1,1);
    INSERT INTO workflow_submissions(id,run_id,round,mode,trigger_source,trigger_key,evidence_fingerprint,context_json,evidence_json,status,created_at,updated_at)
      VALUES ('submission','waiting',2,'full_workflow','manual','root','snapshot',
        json_quote(printf('%01700000d',1)),json_quote(printf('%01700000d',2)),'waiting_for_evidence_readiness',1,1)`);
  const refine = db.prepare(`INSERT INTO workflow_submissions(id,run_id,round,segment,parent_submission_id,
      refinement_reason,mode,trigger_source,trigger_key,evidence_fingerprint,context_json,evidence_json,status,created_at,updated_at)
    SELECT ?,run_id,round,segment+1,id,?,mode,'session',?,evidence_fingerprint,context_json,evidence_json,status,1,1
      FROM workflow_submissions WHERE id=?`);
  refine.run("recovery", "evidence_recovery", "repair", "submission");
  refine.run("refined", "evidence_preflight", "refine", "recovery");
  const store = new WorkflowStore(db);
  const manager = new WorkflowManager(new Registry(), store);
  const generations = t.mock.method(store, "workflowEvidenceGeneration");
  const reads = t.mock.method(db, "prepare");
  await manager.sweepResumptions();
  await manager.sweepResumptions();
  assert.equal(generations.mock.callCount(), 2);
  const queries = reads.mock.calls.map(call => call.arguments[0]).filter(sql => /FROM workflow_submissions/i.test(sql));
  assert.ok(queries.length);
  assert.doesNotMatch(queries.join("\n"), /SELECT\s+(?:\w+\.)?\*|context_json|evidence_json/i);
  assert.match(queries.join("\n"), /SELECT parent_submission_id, refinement_reason/);
  assert.deepEqual(store.latestSubmissionIdentity("waiting"), { id: "refined", round: 2 });
});

test("rejected preparation recovery records and publishes the current failure without reading large frozen intents", async t => {
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const db = openDb();
  db.exec("SAVEPOINT rejected_preparation");
  t.after(() => db.exec("ROLLBACK TO rejected_preparation; RELEASE rejected_preparation"));
  db.exec(`DELETE FROM workflow_runs;
    INSERT INTO workflow_bindings(id,workflow_version_id,note_key,trigger_mode,delivery_mode,state,max_repair_rounds,created_at,updated_at)
    VALUES ('review-binding','version','review-note','manual','live','active',5,1,1)`);
  const intent = JSON.stringify(freezeWorkflowRunIntent({
    rawGoal: "Review", refinedGoal: null, sourceNoteKey: "review-note", frozenAt: 1,
    decisions: Array.from({ length: 108 }, (_, i) => ({
      decision: i + "d".repeat(9000), rationale: "r".repeat(9000), source: { kind: "review", id: String(i) },
    })),
  }));
  assert.ok(Buffer.byteLength(intent) > 1_900_000);
  const gate = { preparationRecovery: { kind: "capture", submissionId: "s", attempts: 1, limit: 2, state: "pending", retryAt: null } };
  const add = db.prepare(`INSERT INTO workflow_runs(id,binding_id,workflow_version_id,status,current_phase,
    max_repair_rounds,trigger_source,trigger_key,started_at,updated_at,gate_state_json,intent_json)
    VALUES (?, 'review-binding','version','blocked','image_evidence_capture',5,'manual',?,1,1,?,?)`);
  for (const id of ["failed", "moved"]) add.run(id, id, JSON.stringify(gate), intent);

  const store = new WorkflowStore(db);
  assert.equal(store.getRun("failed")?.intentState, "frozen");
  const registry = new Registry();
  const manager = new WorkflowManager(registry, store);
  const published = t.mock.method(registry, "upsertWorkflowRun");
  t.mock.method(store, "latestSubmissionMetadata", (id: string) => {
    if (id === "moved") db.exec("UPDATE workflow_runs SET current_phase='capture_interrupted' WHERE id='moved'");
    throw new Error("reservation failed");
  });
  const prepare = db.prepare.bind(db);
  const runReads: string[] = [];
  t.mock.method(db, "prepare", (sql: string) => {
    if (/^\s*SELECT/i.test(sql) && /FROM workflow_runs\b/i.test(sql)) runReads.push(sql);
    return prepare(sql);
  });
  await manager.sweepResumptions();
  assert.ok(runReads.length);
  assert.doesNotMatch(runReads.join("\n"), /SELECT\s+(?:r\.)?\*|intent_json|run_criteria_json/i);
  const failed = store.getRunMetadata("failed");
  assert.equal(failed?.currentPhase, "capture_error");
  assert.deepEqual(failed.gateState, { error: "Evidence preparation recovery could not reserve its next attempt: reservation failed" });
  assert.equal(store.getRunMetadata("moved")?.currentPhase, "capture_interrupted");
  assert.deepEqual(store.listEvents("failed").map(event => event.kind), ["evidence_preparation_resumption_failed"]);
  assert.equal(store.listEvents("moved").length, 0);
  assert.deepEqual(published.mock.calls.map(({ arguments: [run] }) => [run.id, run.phase]), [["failed", "capture_error"]]);
});

test("publication retries yield between batches and defer repeated failures to the next sweep", async t => {
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const db = openDb();
  db.exec("SAVEPOINT publications");
  t.after(() => db.exec("ROLLBACK TO publications; RELEASE publications"));
  db.exec("DELETE FROM workflow_runs");
  const ids = Array.from({ length: 17 }, (_, i) => "publication-" + i);
  const add = db.prepare(`INSERT INTO workflow_runs(id,binding_id,workflow_version_id,status,current_phase,
    max_repair_rounds,trigger_source,trigger_key,started_at,updated_at,gate_state_json)
    VALUES (?, 'binding','version','blocked','image_evidence_capture',5,'manual',?,1,1,?)`);
  const gate = JSON.stringify({ preparationRecovery: { kind: "capture", submissionId: "s", attempts: 1,
    limit: 2, state: "pending", retryAt: null } });
  for (const id of ids) add.run(id, id, gate);

  const store = new WorkflowStore(db);
  const manager = new WorkflowManager(new Registry(), store);
  t.mock.method(manager as unknown as { resumeEvidencePreparation(id: string): Promise<void> }, "resumeEvidencePreparation",
    async () => { throw new Error("reservation failed"); });
  t.mock.method(console, "error", () => {});
  const summary = t.mock.method(store, "runSummary", () => { throw new Error("summary unavailable"); });
  await manager.sweepResumptions();
  assert.equal(summary.mock.callCount(), ids.length);
  assert.deepEqual([...store.resumptionCandidatePages()], [], "only queued publications remain");

  let thisTurn = 0;
  let mostPerTurn = 0;
  const attempts: string[] = [];
  summary.mock.mockImplementation((id: string) => {
    attempts.push(id);
    if (++thisTurn === 1) setImmediate(() => { thisTurn = 0; });
    mostPerTurn = Math.max(mostPerTurn, thisTurn);
    if (id === ids[0]) throw new Error("still unavailable");
    return null;
  });
  await manager.sweepResumptions();
  assert.deepEqual(attempts.toSorted(), ids.toSorted());
  assert.ok(mostPerTurn <= 4, `${mostPerTurn} publication retries in one event-loop turn`);
  t.diagnostic(`${attempts.length} queued publications, at most ${mostPerTurn} retries per event-loop turn`);
  summary.mock.resetCalls();
  summary.mock.mockImplementation(() => null);
  await manager.sweepResumptions();
  assert.deepEqual(summary.mock.calls.map(call => call.arguments[0]), [ids[0]]);
  summary.mock.resetCalls();
  await manager.sweepResumptions();
  assert.equal(summary.mock.callCount(), 0);
});

for (const [version, legacyIndex] of [
  [78, "idx_workflow_runs_resumption"],
  [79, "idx_workflow_runs_resumption_v79"],
  [80, "idx_workflow_runs_resumption_v80"],
] as const) {
  test(`schema upgrade replaces the v${version} resumption index and retains newly eligible rows`, t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    upgradeDatabaseToCurrentSchema(db);
    db.exec(`DROP INDEX idx_workflow_runs_resumption_v81;
      CREATE INDEX ${legacyIndex} ON workflow_runs(updated_at DESC) WHERE status='waiting_for_session';
      PRAGMA user_version = ${version};
      INSERT INTO workflow_runs(id,binding_id,workflow_version_id,status,current_phase,max_repair_rounds,
        trigger_source,trigger_key,started_at,updated_at)
        VALUES ('activation','binding','version','running','activating',5,'manual','key',1,1)`);
    upgradeDatabaseToCurrentSchema(db);
    upgradeDatabaseToCurrentSchema(db);
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name=?").get(legacyIndex), undefined);
    const ids = [...new WorkflowStore(db).resumptionCandidatePages()].flatMap(page => page.candidates).map(run => run.id);
    assert.deepEqual(ids, ["activation"]);
  });
}

test("telemetry releases the journal payload charge on pruning and charges nothing on later deletion", () => {
  const db = new DatabaseSync(":memory:");
  try {
    createTelemetryTables(db);
    migrateTelemetry(db);
    const before = usedBytes(db);
    db.exec(`INSERT INTO telemetry_journal(event_id,envelope_version,name,event_version,source_kind,source_id,
      source_revision,occurred_at,observed_at,resource_id,context_id,actor_json,refs_json,facts_json,
      profiles_json,epochs_json,bytes)
      VALUES ('event',1,'observed',1,'fixture','source',1,100,100,'resource','context','{}','{}','{}','[]','{}',137)`);
    assert.equal(usedBytes(db), before + 137);
    // Retain nonzero bytes in the row so the assertion specifically exercises the prune marker.
    db.exec("UPDATE telemetry_journal SET payload_pruned_at=200 WHERE event_id='event'");
    assert.equal(usedBytes(db), before);
    assert.equal(db.prepare("DELETE FROM telemetry_journal WHERE event_id='event'").run().changes, 1);
    assert.equal(usedBytes(db), before);
  } finally {
    db.close();
  }
});

test("lagging journal checkpoints count live payloads across bucket boundaries, pruning and rollback", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  createTelemetryTables(db);
  seedJournalBacklog(db, 65_538);
  db.exec("UPDATE telemetry_journal SET payload_pruned_at=1 WHERE seq IN (256,65536)");
  db.exec("DELETE FROM telemetry_journal WHERE seq=65537");
  migrateTelemetry(db);
  const prepare = db.prepare.bind(db);
  const plans: string[] = [];
  const trace = t.mock.method(db, "prepare", (sql: string) => {
    if (sql.includes("FROM telemetry_journal")) {
      plans.push(...prepare("EXPLAIN QUERY PLAN " + sql).all({ seq: 0 }).map(row => String(row.detail)));
    }
    return prepare(sql);
  });
  for (const checkpoint of [0, 253, 255, 256, 65534, 65535, 65536, 65538]) {
    const expected = prepare("SELECT COUNT(*) n FROM telemetry_journal WHERE seq>? AND payload_pruned_at IS NULL").get(checkpoint)!.n;
    assert.equal(journalBacklog(db, checkpoint), expected);
  }
  trace.mock.restore();
  // SQLite can bound this bucket by rowid or by the partial index of live sequences.
  const boundedJournal = /SEARCH telemetry_journal USING (?:INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)|(?:COVERING )?INDEX telemetry_journal_payload_seq \(seq>\? AND seq<\?\))/;
  assert.ok(plans.some(plan => boundedJournal.test(plan)), plans.join("\n"));
  assert.ok(plans.some(plan => /SEARCH telemetry_journal_counts USING PRIMARY KEY/.test(plan)));
  assert.ok(!plans.some(plan => /SCAN telemetry_journal/.test(plan)));

  db.exec(`SAVEPOINT edit;
    UPDATE telemetry_journal SET payload_pruned_at=NULL WHERE seq=65536;
    UPDATE telemetry_journal SET seq=70000 WHERE seq=255;
    UPDATE telemetry_journal SET payload_pruned_at=1 WHERE seq=65538;
    DELETE FROM telemetry_journal WHERE seq=65536`);
  assert.equal(journalBacklog(db, 65535), 1);
  assert.equal(journalBacklog(db, 69999), 1);
  db.exec("ROLLBACK TO edit; RELEASE edit");
  assert.equal(journalBacklog(db, 65535), 1);
  assert.equal(journalBacklog(db, 69999), 0);
});

test("delivery totals backfill and track payloads, states, oldest age and rollback with bounded reads", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  createTelemetryTables(db);
  const batch = db.prepare(`INSERT INTO telemetry_batches
    (id,profile,signal,destination_generation,policy_epoch,catalog_version,envelope_version,payload_json,digest,item_count,bytes,created_at,oldest_event_at)
    VALUES (?,'user','metrics',1,1,1,1,'{}','digest',1,?,?,1)`);
  const delivery = db.prepare(`INSERT INTO telemetry_delivery(batch_id,profile,signal,state,next_attempt_at,updated_at)
    VALUES (?,'user','metrics',?,0,0)`);
  batch.run("a", 10, 100);
  batch.run("b", 20, 200);
  delivery.run("a", "retry");
  delivery.run("b", "leased");
  delivery.run("orphan", "pending");
  delivery.run("settled", "accepted");
  migrateTelemetry(db);
  migrateTelemetry(db);

  const prepare = db.prepare.bind(db);
  const plans: string[] = [];
  const inspect = t.mock.method(db, "prepare", (sql: string) => {
    plans.push(...prepare("EXPLAIN QUERY PLAN " + sql).all("user").map(row => String(row.detail)));
    return prepare(sql);
  });
  const initial = deliveryCounts(db, "user");
  inspect.mock.restore();
  assert.deepEqual(initial, { pending: 2, retrying: 1, accepted: 1, rejected: 0, expired: 0,
    pendingBytes: 30, oldestPendingAt: 100 });
  assert.ok(plans.some(p => p.includes("SEARCH telemetry_delivery_totals USING PRIMARY KEY")), plans.join("\n"));
  assert.ok(plans.some(p => p.includes("telemetry_delivery_oldest")), plans.join("\n"));
  assert.ok(plans.every(p => !/SCAN |TEMP B-TREE/.test(p)), plans.join("\n"));

  db.exec("SAVEPOINT changes; UPDATE telemetry_delivery SET state='accepted' WHERE batch_id='a'");
  assert.equal(deliveryCounts(db, "user").oldestPendingAt, 200);
  batch.run("orphan", 8, 50);
  db.exec("UPDATE telemetry_batches SET bytes=9,created_at=25 WHERE id='orphan'; DELETE FROM telemetry_batches WHERE id='b'");
  assert.deepEqual(deliveryCounts(db, "user"), { ...initial, retrying: 0, accepted: 2, pendingBytes: 9, oldestPendingAt: 25 });
  db.exec("UPDATE telemetry_delivery SET profile='product',state='retry',batch_id='a-new' WHERE batch_id='orphan'");
  assert.deepEqual(deliveryCounts(db, "product"), { pending: 0, retrying: 1, accepted: 0, rejected: 0, expired: 0,
    pendingBytes: 0, oldestPendingAt: null });
  db.exec("UPDATE telemetry_batches SET id='a-new' WHERE id='orphan'");
  assert.equal(deliveryCounts(db, "product").pendingBytes, 9);
  batch.run("replacement", 47, 123);
  db.exec("UPDATE telemetry_delivery SET batch_id='replacement' WHERE batch_id='a-new'");
  assert.deepEqual(deliveryCounts(db, "product"), { pending: 0, retrying: 1, accepted: 0, rejected: 0, expired: 0,
    pendingBytes: 47, oldestPendingAt: 123 });
  db.exec("DELETE FROM telemetry_delivery WHERE batch_id='replacement'");
  assert.equal(deliveryCounts(db, "product").retrying, 0);
  db.exec("ROLLBACK TO changes; RELEASE changes");
  assert.deepEqual(deliveryCounts(db, "user"), initial);
  assert.equal(deliveryCounts(db, "product").pendingBytes, 0);
});
