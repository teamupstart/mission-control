import assert from "node:assert/strict";
import { once } from "node:events";
import { statSync } from "node:fs";
import { Server } from "node:http";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { serve } from "@hono/node-server";
import { costSummaryStatus } from "../src/server/cost-summary/status.ts";
import { openDb, walCheckpointMode } from "../src/server/db.ts";
import { Registry, SDK_SESSION_ID_PREFIX } from "../src/server/registry.ts";
import { ReviewManager } from "../src/server/reviews.ts";
import { TaskManager } from "../src/server/tasks.ts";
import { QueueManager } from "../src/server/queue.ts";
import { buildApp } from "../src/server/routes.ts";
import { WorkflowManager } from "../src/server/workflows/manager.ts";
import { deliveryBacklog, expiredUsageRows, multiGbHistory, noteKey, peerNotes, peerTurns, retainedPrs, seedHistory, seedJournalBacklog, workflowCount } from "./helpers/daemon-history-fixture.ts";
import { registerBuiltinTelemetry } from "../src/server/telemetry/service.ts";
import { setTelemetryConfig, telemetryIdentity } from "../src/server/telemetry/config.ts";

const id = SDK_SESSION_ID_PREFIX + "8de711f8-895a-4786-894c-725140ce1a7c";
const model = { modelId: "fixture-model", input: 1, output: 0, cacheRead: 0,
  cacheWrite: 0, reasoningOutput: 0, reportedCostUsd: 0.25 };

async function dashboardUsage(base: string) {
  const request = new AbortController();
  try {
    const response = await fetch(base + "/events", { signal: request.signal });
    assert.equal(response.status, 200);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let frame = "";
    while (!frame.includes("\n\n")) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      frame += chunk.value;
    }
    const data = frame.split("\n").find(line => line.startsWith("data:"));
    const snapshot = JSON.parse(data!.slice(5));
    assert.equal(snapshot.type, "snapshot");
    assert.equal(snapshot.fleetCost.prsToday, retainedPrs / 3);
    const shipped = snapshot.lineSummary.stages.find((stage: { stage: string }) => stage.stage === "shipped");
    assert.equal(shipped.count, 2 * retainedPrs / 3);
    assert.ok(snapshot.settingsStatus.telemetry.usedBytes >= 25_600_000);
    const user = snapshot.settingsStatus.telemetry.profiles.find((p: { profile: string }) => p.profile === "user");
    assert.deepEqual([user.pending, user.pendingBytes], [deliveryBacklog, 2 * deliveryBacklog]);
    return { input: snapshot.sessions.find((s: { id: string }) => s.id === id).cost.input as number,
      fleetTokens: snapshot.fleetCost.tokensToday as number, automationTokens: snapshot.fleetCost.automation.tokensToday as number };
  } finally {
    request.abort();
  }
}

test("Settings and the dashboard respond during fleet ticks, workflow sweeps and driver usage on retained history", async t => {
  let wall = new Date(2026, 5, 10, 12).getTime();
  t.mock.method(Date, "now", () => wall);
  const db = openDb();
  // The bounds below hold because the daemon's commits never wait on the disk: a worker thread
  // checkpoints and syncs the log. Inline checkpoints stalled single commits for over 500 ms.
  assert.equal(await walCheckpointMode(), "worker");
  seedHistory(db);
  const laggingJournal = 75_000;
  registerBuiltinTelemetry();
  // Opting in establishes the projection checkpoints at the current journal head.
  assert.equal(setTelemetryConfig({ enabled: true }).ok, true);
  seedJournalBacklog(db, laggingJournal);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const bytes = statSync(db.location()!).size;
  const history = db.prepare(`SELECT COUNT(*) AS workflows, SUM(status='waiting_for_session') AS parked,
    SUM(octet_length(intent_json)) AS intentBytes FROM workflow_runs`).get()!;
  assert.equal(history.workflows, workflowCount);
  assert.equal(history.parked, 4);
  if (multiGbHistory) assert.ok(bytes >= 2_300_000_000 && Number(history.intentBytes) >= 2_300_000_000);
  telemetryIdentity();
  const registry = new Registry();
  const workflows = new WorkflowManager(registry);
  const reviewers = [id, ...peerNotes.slice(0, 3).map((_, i) => SDK_SESSION_ID_PREFIX + "118fb21f-6094-48ac-ad56-00000000000" + i)];
  const reviewNotes = [noteKey, ...peerNotes.slice(0, 3)];
  reviewers.forEach((session, i) => {
    registry.registerSdkSession({ id: session, agent: "claude", name: "review " + i, cwd: "/repo" });
    registry.applyDriverEvent(session, { kind: "bound", agentSessionId: reviewNotes[i]!, transcriptPath: null, modelId: model.modelId, pid: null });
  });
  t.diagnostic(`SQLite main file ${bytes} bytes, ${history.workflows} workflows with ${history.intentBytes} intent bytes, ${history.parked} parked workflows, ${reviewers.length} active synthetic review sessions`);
  const app = buildApp({ registry, workflows, tasks: new TaskManager(registry),
    reviews: new ReviewManager(registry), queues: new QueueManager(registry) });
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  assert.ok(server instanceof Server);
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port;
  const settings = async () => {
    const response = await fetch(base + "/api/telemetry/health");
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.ok(health.journalBacklog >= laggingJournal);
    assert.ok(health.usedBytes >= 25_600_000);
    const user = health.profiles.find((p: { profile: string }) => p.profile === "user");
    assert.deepEqual([user.pending, user.retrying, user.pendingBytes],
      [2 * deliveryBacklog / 3, deliveryBacklog / 3, 2 * deliveryBacklog]);
  };
  const { input: initial } = await dashboardUsage(base);
  assert.equal(initial, 100000);
  await settings();

  // Advance the scheduling clock past the fleet refresh floor on each discovery tick.
  // Measure real elapsed time, including time spent waiting for the daemon to service I/O.
  const idleDelay = monitorEventLoopDelay({ resolution: 10 });
  idleDelay.enable();
  await new Promise(resolve => setTimeout(resolve, 1000));
  idleDelay.disable();
  t.diagnostic(`Idle event-loop p99 ${(idleDelay.percentile(99) / 1e6).toFixed(1)} ms; loaded target 500 ms`);
  const durations: number[] = [];
  const readDuringLoad = async () => {
    const started = performance.now();
    await Promise.all([settings(), dashboardUsage(base)]);
    durations.push(performance.now() - started);
  };
  const expiredRows = () => Number(db.prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE note_key = 'expired-session'").get()!.n);
  let turns = 0;
  let peerDriverTurns = 0;
  const adopt = db.prepare(`INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind,input,cost_usd)
    VALUES ('review',?,?,'automation',1,0.25)`);
  const release = db.prepare("DELETE FROM usage_ledger WHERE note_key='review' AND window_end_ns=?");
  const notes = [noteKey, ...peerNotes];
  const pending = db.prepare("SELECT COUNT(*) AS n FROM fleet_attribution_pending");
  let peakPending = 0;
  let slowestFlip = 0;
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  loopDelay.enable();
  t.after(() => loopDelay.disable());
  for (let tick = 0; tick < 12; tick++) {
    wall += 31_000;
    await Promise.all([readDuringLoad(), nextTurn().then(async () => {
      for (const note of notes) {
        const flipStarted = performance.now();
        if (tick % 2 === 0) adopt.run(note, wall);
        else release.run(note);
        slowestFlip = Math.max(slowestFlip, performance.now() - flipStarted);
        // Each session reports independently. Let the daemon service I/O between
        // reports instead of charging 25 synchronous commits to one callback.
        await nextTurn();
      }
      peakPending = Math.max(peakPending, Number(pending.get()!.n));
    })]);
    // Also measure reads during discovery and driver usage, after all reports arrive.
    await Promise.all([readDuringLoad(), nextTurn().then(async () => {
      registry.applyAutomationUsage();
      registry.applyDiscovery([]);
      if (tick === 0) {
        // Expired charges go once the cost summary holds them, so its work is the prune's first slice.
        const summary = costSummaryStatus(db);
        assert.ok(summary.generation > 0 && summary.waiting > 0, "discovery must commit a slice and leave work for later turns");
        assert.equal(expiredRows(), expiredUsageRows, "nothing goes before it is summarized");
      }
      await workflows.sweepResumptions();
      for (const session of reviewers.slice(1)) {
        registry.applyDriverEvent(session, { kind: "turn_done", usage: {
          ...model, costUsd: model.reportedCostUsd, models: [model], turnId: "peer-turn-" + ++peerDriverTurns,
        } });
      }
      for (let i = 0; i < 8; i++) {
        registry.applyDriverEvent(id, { kind: "turn_done", usage: {
          ...model, costUsd: model.reportedCostUsd, models: [model], turnId: "turn-" + ++turns,
        } });
      }
    })]);
    // A new subscriber after the commits must receive one coherent fleet view,
    // even when the periodic refresh and its coalesced successor are still busy.
    const attributed = tick % 2 === 0;
    assert.deepEqual(await dashboardUsage(base), { input: initial + turns,
      fleetTokens: attributed ? 0 : initial + turns + peerDriverTurns + peerNotes.length * peerTurns * 2,
      automationTokens: attributed ? notes.length : 0 });
  }
  assert.equal(peakPending, notes.length);
  for (let wait = 0; wait < 600 && expiredRows() > 0; wait++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(expiredRows(), 0, "the prune finishes once the summary has caught up");
  assert.equal(db.prepare("SELECT SUM(input) AS n FROM cost_daily WHERE source = 'expired-session'").get()!.n, expiredUsageRows);
  loopDelay.disable();
  const p99 = loopDelay.percentile(99) / 1e6;
  const worst = Math.max(...durations);
  const sorted = durations.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  const median = (sorted[middle - 1]! + sorted[middle]!) / 2;
  t.diagnostic(`${durations.length} paired Settings and dashboard reads over a projection lagging by at least ${laggingJournal} live journal entries, ${deliveryBacklog} undelivered batches and ${retainedPrs} retained PRs, 12 discovery ticks and resumption sweeps with ${expiredUsageRows} expired usage rows at the first tick, ${turns + peerDriverTurns} driver turns, ${notes.length * 12} first/last automation changes, ${peakPending} simultaneously pending sessions (slowest write ${slowestFlip.toFixed(1)} ms); median ${median.toFixed(1)} ms, slowest response pair ${worst.toFixed(1)} ms, event-loop p99 ${p99.toFixed(1)} ms`);
  assert.ok(p99 < 500, `loaded event-loop p99 exceeded 500 ms: ${p99} ms`);
  assert.ok(median < 500, "typical loaded reads exceeded 500 ms");
  assert.ok(worst < 5000, `requests reached the watchdog stall threshold: ${worst} ms`);
});
