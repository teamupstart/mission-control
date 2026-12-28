import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

// What is at stake: an embedded session has TWO parties who can report what a turn cost,
// and exactly one of them may write it down.
//
// This file used to pin the opposite assignment. The rule was that the ledger has one writer
// per HARNESS - OpenTelemetry for Claude, the rollout reader for Codex - so the driver's own
// figure was display enrichment and the `turn_done` handler deliberately dropped it. The
// subprocess is the operator's own `claude`, launched with the OTel environment
// `~/.claude/settings.json` installs, so it was expected to report the same turn itself.
//
// That rule had one failure mode and no error path for it: it made every Claude session's
// spend depend on an exporter nothing here controls. A CLI whose metrics pipeline produces
// nothing - an inert build, a managed policy, a version regression - takes the whole fleet's
// session cost to zero, and the ledger cannot tell "nothing was spent" from "nobody wrote it
// down". The dashboard reads $0 and everything else looks healthy. That is what happened.
//
// So the writer is now chosen by RUNTIME instead of by harness. A session the daemon DRIVES
// is written by its driver, off the `result` frame it already reads, which no external
// setting can switch off. `applyOtelMetrics` yields for those note keys via
// `sdkOwnedNoteKey`, so the count stays single. OTel remains the writer for the sessions no
// driver owns - a human's terminal `claude`, which Mission Control merely discovered.
//
// The invariant under test is unchanged and is the only one that matters: ONE report of a
// turn is spent. These tests pin which party makes it, and that neither doubles the other.

const home = tempDir("mission-sdk-cost-");
process.env.MISSION_HOME = home;

const {
  closeDb,
  fleetEstimatedCostSince,
  openDb,
  recordAutomationUsage,
  sdkOwnedNoteKey,
  sessionCostFor,
  usageLedgerHasRows,
} = await import("../src/server/db.ts");
const { Registry, SDK_SESSION_ID_PREFIX } = await import("../src/server/registry.ts");
const { recordSdkSessionBinding, upsertSdkSession } = await import("../src/server/sdk/store.ts");
import type { SdkEvent } from "../src/server/harness/types.ts";
import { tempDir } from "./temp-root.mjs";

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

openDb();

const ID = `${SDK_SESSION_ID_PREFIX}44444444-4444-4444-8444-444444444444`;
const AGENT_SESSION = "agent-cost-1";

/**
 * A driver's `turn_done` with both halves of the ledger attribution.
 *
 * `turnId` is the `result` frame's own uuid and `models` its `modelUsage` breakdown - what
 * `claudeTurnUsage` reads off the wire. The flat fields alongside them are the display view.
 */
const TURN_DONE: SdkEvent = {
  kind: "turn_done",
  usage: {
    input: 1200,
    output: 800,
    cacheRead: 4000,
    cacheWrite: 100,
    modelId: "claude-opus-4-8[1m]",
    costUsd: 0.42,
    turnId: "11111111-1111-4111-8111-111111111111",
    models: [
      {
        modelId: "claude-opus-4-8[1m]",
        input: 1200,
        output: 800,
        reasoningOutput: 0,
        cacheRead: 4000,
        cacheWrite: 100,
        reportedCostUsd: 0.42,
      },
    ],
  },
};

/** One datapoint's attributes, as the exporter stamps them. */
function otelAttrs(noteKey: string, extra: Record<string, string> = {}) {
  return [
    { key: "session.id", value: { stringValue: noteKey } },
    { key: "model", value: { stringValue: "claude-opus-4-8[1m]" } },
    { key: "query_source", value: { stringValue: "main" } },
    ...Object.entries(extra).map(([key, value]) => ({ key, value: { stringValue: value } })),
  ];
}

/** One `claude_code.token.usage` datapoint for a tier. */
function tokenPoint(noteKey: string, value: number, type: string) {
  return {
    asInt: value,
    timeUnixNano: `10000000000000${String(200 + value).slice(0, 5)}`,
    startTimeUnixNano: "1000000000000000100",
    attributes: otelAttrs(noteKey, { type }),
  };
}

/** A whole `claude_code.cost.usage` export for one session, as the exporter POSTs it. */
function otelCost(noteKey: string, usd: number, windowEndNs: string) {
  return {
    resourceMetrics: [
      {
        scopeMetrics: [
          {
            metrics: [
              {
                name: "claude_code.cost.usage",
                sum: {
                  aggregationTemporality: 1,
                  dataPoints: [
                    {
                      asDouble: usd,
                      timeUnixNano: windowEndNs,
                      startTimeUnixNano: "1000000000000000001",
                      attributes: otelAttrs(noteKey),
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

/** The same turn with the display view only - what a driver that owns no ledger write sends. */
const TURN_DONE_UNATTRIBUTED: SdkEvent = {
  kind: "turn_done",
  usage: {
    input: 1200,
    output: 800,
    cacheRead: 4000,
    cacheWrite: 100,
    modelId: "claude-opus-4-8[1m]",
    costUsd: 0.42,
  },
};

test("a driver's attributed turn is spent, and spent exactly once", () => {
  const registry = new Registry();
  registry.registerSdkSession({ id: ID, agent: "claude", name: "embedded", cwd: "/repo" });
  registry.applyDriverEvent(ID, {
    kind: "bound",
    agentSessionId: AGENT_SESSION,
    transcriptPath: null,
    modelId: "claude-opus-4-8[1m]",
    pid: null,
  });

  assert.equal(usageLedgerHasRows(), false, "nothing has reported usage yet");
  registry.applyDriverEvent(ID, TURN_DONE);
  // The same turn again - a resumed stream replaying its tail, a supervisor reconnecting.
  // `window_end_ns` holds the turn's uuid, so this is a conflict rather than a second row.
  registry.applyDriverEvent(ID, TURN_DONE);

  const cost = sessionCostFor(AGENT_SESSION);
  assert.ok(cost, "the driver's report reached the ledger");
  assert.equal(cost.costUsd, 0.42, "re-reporting one turn does not double its cost");
  assert.equal(cost.input, 1200, "nor its tokens");
  assert.equal(cost.output, 800);
});

test("a driver's turn records its effort on the session's own model and not on a helper's", () => {
  const registry = new Registry();
  const id = `${SDK_SESSION_ID_PREFIX}77777777-7777-4777-8777-777777777777`;
  registry.registerSdkSession({ id, agent: "claude", name: "embedded", cwd: "/repo" });
  registry.applyDriverEvent(id, {
    kind: "bound", agentSessionId: "agent-effort", transcriptPath: null,
    modelId: "claude-opus-4-8[1m]", pid: null, effort: "high",
  });
  registry.applyDriverEvent(id, {
    ...TURN_DONE,
    usage: {
      ...TURN_DONE.usage!, turnId: "77777777-7777-4777-8777-777777777778",
      models: [...TURN_DONE.usage!.models!, { ...TURN_DONE.usage!.models![0]!, modelId: "claude-haiku-4-5-20251001" }],
    },
  });
  const rows = openDb().prepare("SELECT model_id, effort, effort_source FROM usage_ledger WHERE note_key = ? ORDER BY model_id")
    .all("agent-effort").map((row) => ({ ...row }));
  assert.deepEqual(rows, [
    { model_id: "claude-haiku-4-5-20251001", effort: null, effort_source: null },
    { model_id: "claude-opus-4-8[1m]", effort: "high", effort_source: "recorded" },
  ]);
});

test("the turn's cost is denormalized onto the card, not just into the ledger", () => {
  // A regression with a very specific shape, caught first by the browser spec and pinned here
  // because it costs milliseconds to hold. `turn_done` does two things - the idle transition
  // and the ledger write - and `applyDriverState` REBUILDS the session from the snapshot the
  // handler captured on entry, then writes it back to the map. Recording the usage before that
  // put the cost on an object the state change immediately overwrote: the ledger row was
  // correct and durable, the fleet total (an aggregate, read straight from the ledger) was
  // correct, and only the card's own figure was missing. So the two surfaces disagreed while
  // the one under test looked right.
  const registry = new Registry();
  const id = `${SDK_SESSION_ID_PREFIX}99999999-9999-4999-8999-999999999999`;
  const noteKey = "agent-cost-5";
  registry.registerSdkSession({ id, agent: "claude", name: "embedded", cwd: "/repo" });
  registry.applyDriverEvent(id, {
    kind: "bound",
    agentSessionId: noteKey,
    transcriptPath: null,
    modelId: "claude-opus-4-8[1m]",
    pid: null,
  });
  registry.applyDriverEvent(id, { kind: "state", state: "working", activity: "Editing" });
  registry.applyDriverEvent(id, {
    ...TURN_DONE,
    usage: { ...TURN_DONE.usage!, turnId: "44444444-4444-4444-8444-444444444444" },
  });

  const session = registry.getSession(id);
  assert.equal(session?.state, "idle", "the turn still ended");
  assert.equal(session?.cost?.costUsd, 0.42, "and the card carries what it cost");
  assert.equal(
    sessionCostFor(noteKey)?.costUsd,
    0.42,
    "the ledger and the card agree, which is the whole point",
  );
});

test("a turn the driver could not identify is not written at all", () => {
  // Both halves or neither. A breakdown with no turn id cannot be deduplicated, so writing
  // it would double the session's cost on the first replayed `result` - and a synthesized
  // key would be worse, because a counter restarts when the daemon does and would collide
  // with a real turn's row. This is also how Codex's driver, which reports the flat view
  // only, leaves its spend to the rollout reader without this path naming a harness.
  const registry = new Registry();
  const id = `${SDK_SESSION_ID_PREFIX}77777777-7777-4777-8777-777777777777`;
  const noteKey = "agent-cost-3";
  registry.registerSdkSession({ id, agent: "claude", name: "embedded", cwd: "/repo" });
  registry.applyDriverEvent(id, {
    kind: "bound",
    agentSessionId: noteKey,
    transcriptPath: null,
    modelId: "claude-opus-4-8[1m]",
    pid: null,
  });
  registry.applyDriverEvent(id, TURN_DONE_UNATTRIBUTED);
  assert.equal(
    sessionCostFor(noteKey),
    null,
    "an unattributable turn reads as unknown, not as zero and not as a guess",
  );
});

test("the turn still ends the session's turn, whether or not the usage was spendable", () => {
  // The `turn_done` handler's other job is the IDLE transition (the same fact a `Stop` hook
  // carries). A usage path that threw or returned early must not cost the state change -
  // that would leave an embedded session reading `working` for ever.
  const registry = new Registry();
  const id = `${SDK_SESSION_ID_PREFIX}55555555-5555-4555-8555-555555555555`;
  registry.registerSdkSession({ id, agent: "claude", name: "embedded", cwd: "/repo" });
  registry.applyDriverEvent(id, { kind: "state", state: "working", activity: "Editing" });
  assert.equal(registry.getSession(id)?.state, "working");
  registry.applyDriverEvent(id, TURN_DONE_UNATTRIBUTED);
  assert.equal(registry.getSession(id)?.state, "idle", "an unspendable turn still idles");
  registry.applyDriverEvent(id, { kind: "state", state: "working", activity: "Editing" });
  registry.applyDriverEvent(id, TURN_DONE);
  assert.equal(registry.getSession(id)?.state, "idle", "and so does a spent one");
});

test("the subprocess's own OTel export does not double the driver's report", () => {
  // The half that makes the new assignment safe. A driven session's subprocess IS ordinary
  // Claude Code, so when its exporter works it reports the same turns under the same note
  // key. `applyOtelMetrics` has to yield for a key an SDK session owns, or every embedded
  // card reads roughly double - the exact error the old rule avoided in the other direction.
  const registry = new Registry();
  const id = `${SDK_SESSION_ID_PREFIX}66666666-6666-4666-8666-666666666666`;
  const noteKey = "agent-cost-2";
  registry.registerSdkSession({ id, agent: "claude", name: "embedded", cwd: "/repo" });
  registry.applyDriverEvent(id, {
    kind: "bound",
    agentSessionId: noteKey,
    transcriptPath: null,
    modelId: "claude-opus-4-8[1m]",
    pid: null,
  });
  registry.applyDriverEvent(id, {
    ...TURN_DONE,
    usage: { ...TURN_DONE.usage!, turnId: "22222222-2222-4222-8222-222222222222" },
  });

  registry.applyOtelMetrics(otelCost(noteKey, 0.42, "1000000000000000002"));

  const cost = sessionCostFor(noteKey);
  assert.ok(cost, "the driver's report is what the ledger holds");
  assert.equal(cost.costUsd, 0.42, "the export for a driven key is dropped, not added");
});

test("an export that beats the driver's first report is dropped, not banked", () => {
  // The race the ledger cannot recover from afterwards. A driven session's exporter runs on an
  // interval of its own, so a datapoint can land for turn one BEFORE that turn's `result`
  // frame has been written - at which point there is no driver row to recognise, and a guard
  // that only checked for one would bank the export and then add the driver's report on top.
  //
  // What closes it is the durable session record: the supervisor writes the binding when the
  // driver binds, on the `init` frame, which precedes every turn. This drives that seam
  // directly (`recordSdkSessionBinding`) because in production the supervisor owns it, not
  // the registry - so a test that only fed the registry would pass while production doubled.
  const registry = new Registry();
  const id = `${SDK_SESSION_ID_PREFIX}88888888-8888-4888-8888-888888888888`;
  const noteKey = "agent-cost-4";
  registry.registerSdkSession({ id, agent: "claude", name: "embedded", cwd: "/repo" });
  upsertSdkSession({
    id,
    agent: "claude",
    agentSessionId: null,
    cwd: "/repo",
    taskId: null,
    model: null,
    effort: null,
    permissionMode: null,
    status: "running",
    turnInProgress: false,
  });
  recordSdkSessionBinding(id, noteKey, "claude-opus-4-8[1m]");
  registry.applyDriverEvent(id, {
    kind: "bound",
    agentSessionId: noteKey,
    transcriptPath: null,
    modelId: "claude-opus-4-8[1m]",
    pid: null,
  });

  // The export arrives first, with no driver row anywhere in the ledger for this key.
  registry.applyOtelMetrics(otelCost(noteKey, 0.42, "1000000000000000012"));
  assert.equal(sessionCostFor(noteKey), null, "the export for a driven key never lands");

  registry.applyDriverEvent(id, {
    ...TURN_DONE,
    usage: { ...TURN_DONE.usage!, turnId: "33333333-3333-4333-8333-333333333333" },
  });
  const cost = sessionCostFor(noteKey);
  assert.ok(cost, "the driver's report is what the card reads");
  assert.equal(cost.costUsd, 0.42, "and it is the only figure counted for that turn");
});

test("a once-driven conversation resumed in a terminal is counted again", () => {
  // The hand-off neither table forgets. A conversation driven through the Agent SDK can later be
  // continued as a plain `claude --resume <id>` in a terminal - a DISCOVERED session, no driver,
  // whose note key is that same id. `sdk_sessions` rows are never deleted and driver rows live
  // for the ledger's 180 days, so an unbounded ownership test keeps dropping that session's
  // datapoints for months. The exporter is the only party that can ever report a discovered
  // session's cost, so its spend would vanish permanently and silently - the failure this whole
  // change exists to close, moved one workflow sideways.
  //
  // Driven forwards rather than back-dated so the durable rows are real ones this test made.
  const registry = new Registry();
  const id = `${SDK_SESSION_ID_PREFIX}aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
  const noteKey = "agent-cost-handoff";
  registry.registerSdkSession({ id, agent: "claude", name: "embedded", cwd: "/repo" });
  upsertSdkSession({
    id,
    agent: "claude",
    agentSessionId: null,
    cwd: "/repo",
    taskId: null,
    model: null,
    effort: null,
    permissionMode: null,
    status: "running",
    turnInProgress: false,
  });
  recordSdkSessionBinding(id, noteKey, "claude-opus-4-8[1m]");
  registry.applyDriverEvent(id, {
    kind: "bound",
    agentSessionId: noteKey,
    transcriptPath: null,
    modelId: "claude-opus-4-8[1m]",
    pid: null,
  });
  registry.applyDriverEvent(id, {
    ...TURN_DONE,
    usage: { ...TURN_DONE.usage!, turnId: "55555555-5555-4555-8555-555555555555" },
  });

  // While it is driven, the exporter must still yield - that is the guard doing its job.
  assert.equal(sdkOwnedNoteKey(noteKey), true, "a live driven key is owned");

  // A day later the human resumes the same conversation in a terminal. Nothing drives it now.
  const tomorrow = Date.now() + 24 * 60 * 60 * 1000;
  assert.equal(
    sdkOwnedNoteKey(noteKey, tomorrow),
    false,
    "ownership has to expire, or a discovered session's only reporter is silenced for good",
  );
});

test("OTel remains the writer for a session no driver owns", () => {
  // The regression this guards, and the reason it goes through `applyOtelMetrics` rather than
  // calling `upsertUsageCell`: a discovered session - a `claude` a human started in a terminal -
  // has no driver, so its exporter is the only party that can ever report its cost. The new
  // yield in the ingest is a `continue` BEFORE the write, so a test that wrote the cell
  // directly would bypass the very branch that could break this and pass either way.
  const registry = new Registry();
  const noteKey = "discovered-session-1";
  registry.applyOtelMetrics(otelCost(noteKey, 0.17, "1000000000000000009"));
  const cost = sessionCostFor(noteKey);
  assert.ok(cost, "a discovered session's telemetry still lands");
  assert.equal(cost.costUsd, 0.17);
  assert.equal(cost.basis, "reported", "with the provenance it always had");
});

test("token metrics still ride the same ingest, tier by tier", () => {
  // The other half of what the exporter carries. Cost and tokens are separate metrics sharing
  // one window, and the yield is applied per DATAPOINT, so a guard that matched too broadly
  // could drop one and keep the other - leaving a session with dollars and no tokens.
  const registry = new Registry();
  const noteKey = "discovered-session-2";
  registry.applyOtelMetrics({
    resourceMetrics: [
      {
        scopeMetrics: [
          {
            metrics: [
              {
                name: "claude_code.token.usage",
                sum: {
                  aggregationTemporality: 1,
                  dataPoints: [
                    tokenPoint(noteKey, 1_200, "input"),
                    tokenPoint(noteKey, 800, "output"),
                    tokenPoint(noteKey, 4_000, "cacheRead"),
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  });
  const cost = sessionCostFor(noteKey);
  assert.ok(cost, "a discovered session's tokens still land");
  assert.equal(cost.input, 1_200);
  assert.equal(cost.output, 800);
  assert.equal(cost.cacheRead, 4_000);
});

test("a headless run's OTel twin is still admitted, and still kept out of session spend", () => {
  // The pre-existing arrangement this must not disturb. A `claude -p` automation run IS Claude
  // Code, so it exports under the fresh session id it minted - a key belonging to no card. The
  // ingest cannot tell, and should not: it accepts the rows, and `SESSION_SPEND_ONLY` excludes
  // them at READ time by matching the automation row's `window_end_ns`. The new yield sits in
  // the same branch that admits them, so this pins that it did not start swallowing them.
  const registry = new Registry();
  const runId = "headless-run-1";
  recordAutomationUsage({
    role: "inspector:review",
    agent: "claude",
    runId,
    ts: 50_000,
    models: [
      {
        modelId: "claude-sonnet-5",
        input: 100,
        output: 50,
        reasoningOutput: 0,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0.9,
        basis: "reported",
        pricingVersion: "",
      },
    ],
  });
  const fleetBefore = fleetEstimatedCostSince(0);

  // The twin arrives under the run's own id, which is what the automation row stored.
  registry.applyOtelMetrics(otelCost(runId, 0.9, "1000000000000000020"));

  assert.ok(sessionCostFor(runId), "the twin is written, exactly as it always was");
  assert.equal(
    fleetEstimatedCostSince(0),
    fleetBefore,
    "and excluded from session spend at read time, so it is not billed twice",
  );
});

// The adapter regression covers process replacement; these cover the transaction boundary
// where a crash or replay must not consume a baseline without booking its matching delta.
test("cumulative checkpoints commit atomically, reject old replay, and survive ledger pruning", async () => {
  const { recordDriverSessionUsage, closeDb, pruneUsageLedger } = await import("../src/server/db.ts");
  const { claudeTurnUsage } = await import("../src/server/harness/claude/sdk.ts");
  const key = "atomic-checkpoint";
  function record(turnId: string, total: number, cost: number | null = total) {
    const usage = claudeTurnUsage({ type: "result", uuid: turnId, total_cost_usd: cost,
      modelUsage: { "claude-opus-5": { inputTokens: total * 10, outputTokens: total,
        cacheReadInputTokens: total * 100, costUSD: cost } } }, "claude-opus-5")!;
    return recordDriverSessionUsage({ noteKey: key, sessionId: null, agent: "claude",
      turnId, ts: 100, models: usage.models!, snapshot: { usage, resumed: false } });
  }
  record("a", 10);
  openDb().exec(`CREATE TEMP TRIGGER reject_checkpoint BEFORE UPDATE ON driver_usage_snapshots
    BEGIN SELECT RAISE(ABORT, 'simulated checkpoint failure'); END`);
  assert.throws(() => record("b", 15), /simulated checkpoint failure/);
  assert.equal(sessionCostFor(key)?.costUsd, 10, "failed checkpoint rolls back its ledger rows");
  openDb().exec("DROP TRIGGER reject_checkpoint");
  assert.equal(record("b", 15)[0]?.reportedCostUsd, 5);
  assert.deepEqual(record("a", 10), [], "old result must not rewind the durable baseline");
  record("unpriced", 17, null);
  closeDb();
  assert.equal(record("repriced", 20)[0]?.reportedCostUsd, 5, "last known price survives restart");
  assert.equal(sessionCostFor(key)?.input, 200);
  await pruneUsageLedger(101);
  assert.equal(sessionCostFor(key), null, "the old economic rows really were pruned");
  assert.equal(record("after-retention", 25)[0]?.reportedCostUsd, 5, "retention does not erase baseline");
  closeDb();
  const checkpointBeforeReplay = openDb().prepare("SELECT snapshot_json FROM driver_usage_snapshots WHERE note_key = ?")
    .get(key)?.snapshot_json;
  const costBeforeReplay = sessionCostFor(key)?.costUsd;
  const fleetBeforeReplay = fleetEstimatedCostSince(0);
  assert.deepEqual(record("a", 10), [], "a pruned older result must not be mistaken for a provider reset");
  assert.equal(openDb().prepare("SELECT snapshot_json FROM driver_usage_snapshots WHERE note_key = ?")
    .get(key)?.snapshot_json, checkpointBeforeReplay, "old replay cannot rewind the checkpoint");
  assert.equal(sessionCostFor(key)?.costUsd, costBeforeReplay);
  assert.equal(fleetEstimatedCostSince(0), fleetBeforeReplay);
  assert.equal(record("after-old-replay", 28)[0]?.reportedCostUsd, 3, "new work still uses the latest baseline");
  assert.equal(record("reset", 2)[0]?.reportedCostUsd, 2, "a genuine provider reset counts fresh spend");
});

// Upgrade uncertainty is deliberately persisted, not inferred from a heuristic over spend.
test("upgrade flags historical Claude rows once and a legacy resume records a durable transition gap", async () => {
  const { recordDriverSessionUsage, closeDb } = await import("../src/server/db.ts");
  const { claudeTurnUsage } = await import("../src/server/harness/claude/sdk.ts");
  const key = "legacy-resume";
  function record(turnId: string, total: number, resumed?: boolean) {
    const usage = claudeTurnUsage({ type: "result", uuid: turnId, total_cost_usd: total,
      modelUsage: { "claude-opus-5": { inputTokens: total * 10, outputTokens: total, costUSD: total } } }, "claude-opus-5")!;
    return recordDriverSessionUsage({ noteKey: key, sessionId: null, agent: "claude",
      turnId, ts: 100, models: usage.models!,
      ...(resumed === undefined ? {} : { snapshot: { usage, resumed } }) });
  }
  record("legacy-a", 10);
  record("legacy-replay", 15); // Inflated history: actual cumulative spend was 15.
  // Near misses isolate every predicate, alongside the ordinary non-driver writers.
  // Omitting any one migration guard must fail this fixture.
  const excluded = [
    { key: "migration-codex-driver", agent: "codex", writer: "driver", kind: "session" },
    { key: "migration-claude-otel", agent: "claude", writer: "otel", kind: "session" },
    { key: "migration-driver-automation", agent: "claude", writer: "driver", kind: "automation" },
    { key: "migration-codex-rollout", agent: "codex", writer: "rollout", kind: "session" },
    { key: "migration-claude-report", agent: "claude", writer: "report", kind: "automation" },
  ];
  for (const row of excluded) {
    openDb().prepare(`INSERT INTO usage_ledger
      (note_key, agent, writer, spend_kind, window_end_ns, ts, cost_usd)
      VALUES (?, ?, ?, ?, 'historical', 100, 7)`)
      .run(row.key, row.agent, row.writer, row.kind);
  }
  openDb().exec("ALTER TABLE usage_ledger DROP COLUMN accounting_issue");
  closeDb();
  const issues = () => openDb().prepare("SELECT accounting_issue FROM usage_ledger WHERE note_key = ? ORDER BY id")
    .all(key).map(r => r.accounting_issue);
  assert.deepEqual(issues(), ["possible_resume_replay", "possible_resume_replay"]);
  for (const row of excluded) {
    const actual = openDb().prepare("SELECT accounting_issue, cost_usd FROM usage_ledger WHERE note_key = ?")
      .get(row.key);
    assert.deepEqual({ ...actual }, { accounting_issue: "", cost_usd: 7 },
      `${row.agent}/${row.writer}/${row.kind} is outside the migration's scope`);
  }
  assert.deepEqual(record("transition", 20, true), [], "do not add history or guess from inflated sums");
  assert.equal(sessionCostFor(key)?.costUsd, 25, "retain historical figures without silent repair");
  assert.equal(openDb().prepare("SELECT baseline_gap_turn_id FROM driver_usage_snapshots WHERE note_key = ?")
    .get(key)?.baseline_gap_turn_id, "transition");
  closeDb();
  assert.equal(record("next", 23, true)[0]?.reportedCostUsd, 3);
  assert.equal(sessionCostFor(key)?.costUsd, 28);
  assert.deepEqual(record("transition", 20, true), [], "replaying the baseline-only result cannot rewind it");
  assert.deepEqual(issues(), ["possible_resume_replay", "possible_resume_replay", ""]);
  closeDb();
  assert.deepEqual(issues(), ["possible_resume_replay", "possible_resume_replay", ""], "reopening does not flag corrected rows");
  assert.equal(openDb().prepare("SELECT baseline_gap_turn_id FROM driver_usage_snapshots WHERE note_key = ?")
    .get(key)?.baseline_gap_turn_id, "transition", "later turns retain the gap marker");

  // Simulate an upgrade from a database that has ledger/checkpoint history but no receipts.
  // Neither the gap nor the latest result has a ledger row now: both must be seeded
  // from checkpoint metadata, while the older IDs must come from retained ledger rows.
  openDb().prepare("DELETE FROM usage_ledger WHERE note_key = ? AND window_end_ns = 'next'").run(key);
  openDb().exec("DROP TABLE driver_usage_receipts");
  closeDb();
  const seeded = openDb().prepare("SELECT turn_id FROM driver_usage_receipts WHERE note_key = ? ORDER BY turn_id")
    .all(key).map(row => row.turn_id);
  assert.deepEqual(seeded, ["legacy-a", "legacy-replay", "next", "transition"]);
  openDb().prepare("DELETE FROM usage_ledger WHERE note_key = ?").run(key);
  closeDb();
  assert.deepEqual(record("legacy-a", 10, true), [], "seeded historical IDs survive pruning");
  assert.deepEqual(record("transition", 20, true), [], "seeded baseline-only IDs survive pruning");
  assert.deepEqual(record("next", 23, true), [], "seeded latest IDs survive pruning");
  assert.equal(record("post-upgrade", 26, true)[0]?.reportedCostUsd, 3);
});

test("a legacy baseline with unknown prices never books historical cost when prices return", async () => {
  const { recordDriverSessionUsage } = await import("../src/server/db.ts");
  const { claudeTurnUsage } = await import("../src/server/harness/claude/sdk.ts");
  function record(turnId: string, tokens: number, price: number | null) {
    const usage = claudeTurnUsage({ type: "result", uuid: turnId, total_cost_usd: price,
      modelUsage: { "claude-opus-5": { inputTokens: tokens, outputTokens: tokens, costUSD: price } } }, "claude-opus-5")!;
    return recordDriverSessionUsage({ noteKey: "legacy-unpriced", sessionId: null, agent: "claude",
      turnId, ts: 100, models: usage.models!, snapshot: { usage, resumed: true } });
  }
  assert.deepEqual(record("gap", 100, null), []);
  assert.equal(record("priced", 110, 20)[0]?.reportedCostUsd, null);
  assert.equal(record("delta", 120, 23)[0]?.reportedCostUsd, 3);
  assert.equal(sessionCostFor("legacy-unpriced")?.input, 20);
  assert.equal(sessionCostFor("legacy-unpriced")?.costUsd, null, "the price gap remains unknown");
  record("provider-reset", 1, null);
  assert.equal(record("fresh-price", 2, 5)[0]?.reportedCostUsd, 5,
    "once the legacy price baseline is established, a later genuine reset counts fresh cost");
});

for (const resetIsPriced of [true, false]) {
  test(`an unpriced legacy baseline yields to a ${resetIsPriced ? "priced" : "temporarily unpriced"} provider reset`, async () => {
    const { recordDriverSessionUsage, closeDb } = await import("../src/server/db.ts");
    const { claudeTurnUsage } = await import("../src/server/harness/claude/sdk.ts");
    const key = `legacy-reset-${resetIsPriced}`;
    function record(turnId: string, tokens: number, cost: number | null) {
      const usage = claudeTurnUsage({ type: "result", uuid: turnId, total_cost_usd: cost,
        modelUsage: { "claude-opus-5": { inputTokens: tokens, outputTokens: tokens, costUSD: cost } } }, "claude-opus-5")!;
      return recordDriverSessionUsage({ noteKey: key, sessionId: null, agent: "claude",
        turnId, ts: 100, models: usage.models!, snapshot: { usage, resumed: true } });
    }
    assert.deepEqual(record("legacy-gap", 100, null), []);
    if (!resetIsPriced) {
      record("reset-unpriced", 1, null);
      closeDb(); // Clearing the obsolete marker must survive restart before cost is known.
    }
    assert.equal(record("reset-priced", 2, 5)[0]?.reportedCostUsd, 5,
      "lower counters prove the reported cumulative cost belongs to fresh spend");
    const row = openDb().prepare(`SELECT cost_usd, cost_known FROM usage_ledger
      WHERE note_key = ? AND window_end_ns = 'reset-priced'`).get(key);
    assert.deepEqual({ ...row }, { cost_usd: 5, cost_known: 1 });
    assert.equal(openDb().prepare("SELECT unpriced_baseline_models_json FROM driver_usage_snapshots WHERE note_key = ?")
      .get(key)?.unpriced_baseline_models_json, "[]");
    closeDb();
    assert.equal(record("next-priced", 3, 7)[0]?.reportedCostUsd, 2);
  });
}

test("one model's reset clears only its pending legacy cost baseline while aggregate counters grow", async () => {
  const { recordDriverSessionUsage } = await import("../src/server/db.ts");
  const { claudeTurnUsage } = await import("../src/server/harness/claude/sdk.ts");
  const key = "legacy-model-reset";
  function record(turnId: string, opusTokens: number, haikuTokens: number, opusCost: number | null) {
    const usage = claudeTurnUsage({ type: "result", uuid: turnId,
      modelUsage: {
        "claude-opus-5": { inputTokens: opusTokens, outputTokens: opusTokens, costUSD: opusCost },
        "claude-haiku-5": { inputTokens: haikuTokens, outputTokens: haikuTokens, costUSD: null },
      } }, "claude-opus-5")!;
    return recordDriverSessionUsage({ noteKey: key, sessionId: null, agent: "claude",
      turnId, ts: 100, models: usage.models!, snapshot: { usage, resumed: true } });
  }
  assert.deepEqual(record("gap", 100, 100, null), []);
  const delta = record("opus-reset", 2, 250, 5);
  assert.equal(delta.find(m => m.modelId === "claude-opus-5")?.reportedCostUsd, 5);
  assert.equal(delta.find(m => m.modelId === "claude-haiku-5")?.reportedCostUsd, null);
  assert.deepEqual(JSON.parse(String(openDb().prepare(
    "SELECT unpriced_baseline_models_json FROM driver_usage_snapshots WHERE note_key = ?",
  ).get(key)?.unpriced_baseline_models_json)), ["claude-haiku-5"]);
});

test("a driver event with an empty model list preserves the displayed cost without a session-cost lookup", t => {
  const registry = new Registry();
  const id = SDK_SESSION_ID_PREFIX + "f6301deb-da2c-4ce0-a3b8-b040bf67a28c";
  registry.registerSdkSession({ id, agent: "claude", name: "embedded", cwd: "/repo" });
  registry.applyDriverEvent(id, { kind: "bound", agentSessionId: "empty-models", transcriptPath: null,
    modelId: "claude-opus-4-8", pid: null });
  const db = openDb();
  const prepare = db.prepare.bind(db);
  let lookups = 0;
  t.mock.method(db, "prepare", (sql: string) => {
    if (sql.includes("FROM session_usage_totals")) lookups++;
    return prepare(sql);
  });
  registry.applyDriverEvent(id, TURN_DONE);
  const prior = registry.getSession(id)!.cost;
  assert.equal(prior?.costUsd, 0.42);
  assert.ok(lookups > 0, "the attributed event exercised the session-cost lookup");
  lookups = 0;
  assert.ok(TURN_DONE.kind === "turn_done" && TURN_DONE.usage);
  registry.applyDriverEvent(id, { kind: "turn_done", usage: { ...TURN_DONE.usage, turnId: "empty", models: [] } });
  assert.deepEqual(registry.getSession(id)!.cost, prior);
  assert.equal(lookups, 0);
  // A replay has models on the wire but commits no new model rows either.
  registry.applyDriverEvent(id, TURN_DONE);
  assert.deepEqual(registry.getSession(id)!.cost, prior);
  assert.equal(lookups, 0);
});
