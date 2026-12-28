import { replaceFixtureAddress } from "./helpers/workflow-ownership.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { LlmRunner } from "../src/shared/llm.ts";
import type { Session } from "../src/shared/types.ts";
import type { InjectDeps, PromptWriteGuard } from "../src/server/actions.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-workflow-delivery-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { WorkflowStore } = await import("../src/server/workflows/store.ts");

function seededStore(suffix: string, identity?: { noteKey: string; sessionAgent: "pi"; sessionCwd: string }): InstanceType<typeof WorkflowStore> {
  const store = new WorkflowStore();
  const binding = store.insertBinding({
    id: `binding-${suffix}`,
    workflowVersionId: `version-${suffix}`,
    noteKey: `note-${suffix}`,
    sessionId: `session-${suffix}`,
    sessionAgent: "claude",
    sessionName: "work",
    sessionCwd: "/repo",
    sessionRepoRoot: "/repo",
    triggerMode: "manual",
    deliveryMode: "live",
    maxRepairRounds: 5,
    now: 1,
    ...identity,
  });
  store.createInitialSubmission(
    { id: `run-${suffix}`, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: `manual:${suffix}`, now: 2 },
    {
      id: `submission-${suffix}`,
      triggerSource: "manual",
      triggerKey: `manual:${suffix}`,
      context: {},
      evidence: {},
      now: 2,
    },
  );
  return store;
}

function prepare(
  store: InstanceType<typeof WorkflowStore>,
  suffix: string,
  kind: "persona_feedback" | "evidence_readiness" = "persona_feedback",
) {
  return store.prepareDelivery({
    id: `delivery-${suffix}`,
    runId: `run-${suffix}`,
    submissionId: `submission-${suffix}`,
    kind,
    sessionId: `session-${suffix}`,
    noteKey: store.getBinding(`binding-${suffix}`)!.noteKey,
    payload: "repair exactly once",
    payloadSha256: "a".repeat(64),
  }).delivery;
}

test("delivery rows are immutable packets claimed prepared to sending exactly once", () => {
  const store = seededStore("claim");
  const delivery = prepare(store, "claim");
  assert.equal(delivery.state, "prepared");
  assert.equal(prepare(store, "claim").id, delivery.id);
  assert.equal(store.claimDeliverySend(delivery.id)?.state, "sending");
  assert.equal(store.claimDeliverySend(delivery.id), null);
  assert.equal(store.setDeliveryState(delivery.id, "delivered", null)?.state, "delivered");
  assert.equal(store.claimDeliverySend(delivery.id, true), null);
});

test("confirmed workflow payloads remain available for transcript attribution after restart", () => {
  const store = seededStore("attribution");
  const delivered = prepare(store, "attribution", "evidence_readiness");
  store.claimDeliverySend(delivered.id);
  store.confirmDeliverySend(delivered.id, 1_234, true, 11, 900);

  const restarted = new WorkflowStore();
  assert.deepEqual(
    restarted.listDeliveredTranscriptAnchors("session-attribution", "note-attribution"),
    [{ payload: "repair exactly once", transcriptAnchor: 900, beforeSend: true, legacySend: { start: 11, end: 11 } }],
  );
});

test("after restart a persisted legacy post-send anchor excludes only the packet in its native conversation file", async (t) => {
  const { closeDb } = await import("../src/server/db.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { readWorkflowIntentSnapshot } = await import("../src/server/workflows/context.ts");
  const { piProjectDir } = await import("../src/server/harness/pi/transcript.ts");
  const suffix = "legacy-attribution";
  const previousPiDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(home, suffix);
  t.after(() => {
    if (previousPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousPiDir;
  });
  const noteKey = "e395b35b-a5cd-4711-a7d3-cb6e4e9a80e1";
  const store = seededStore(suffix, { noteKey, sessionAgent: "pi", sessionCwd: home });
  const delivery = prepare(store, suffix, "evidence_readiness");
  mkdirSync(piProjectDir(home), { recursive: true });
  const transcriptPath = join(piProjectDir(home), `2026-09-06T13-01-00-000Z_${noteKey}.jsonl`);
  const replacement = join(home, "replacement.jsonl");
  const header = JSON.stringify({ type: "session", id: noteKey, cwd: home }) + "\n";
  writeFileSync(transcriptPath, header);
  writeFileSync(replacement, header);
  const started = Date.now();
  const turn = (id: string, text: string, ts: number) => JSON.stringify({
    type: "message", id, timestamp: new Date(ts).toISOString(), message: { role: "user", content: text },
  }) + "\n";
  const throughDelivery = header + turn("initial-ask", "Publish the reviewed work", started - 1)
    + turn("workflow-packet", delivery.payload, started + 1);
  const transcriptAnchor = Buffer.byteLength(throughDelivery);
  writeFileSync(transcriptPath, throughDelivery + turn("human-repeat", delivery.payload, started + 3));
  writeFileSync(replacement, throughDelivery.replace('"workflow-packet"', '"human-copy-here"'));

  // Persist exactly the old event shape. Today's confirmation writer also records transcriptStart.
  store.claimDeliverySend(delivery.id);
  store.appendEvent(delivery.runId, "delivery_sending", { deliveryId: delivery.id }, started);
  store.setDeliveryState(delivery.id, "delivered", null, started + 2);
  store.appendEvent(delivery.runId, "delivery_delivered", {
    deliveryId: delivery.id, transcriptAnchor, submitVerified: true,
  }, started + 2);
  closeDb();

  const restarted = new WorkflowStore();
  const binding = restarted.getBinding(`binding-${suffix}`)!;
  const anchors = restarted.listDeliveredTranscriptAnchors(delivery.sessionId, binding.noteKey);
  assert.deepEqual(anchors, [{ payload: delivery.payload, transcriptAnchor, legacySend: { start: started, end: started + 2 } }]);
  const registry = new Registry();
  const decisions = (path: string) => {
    registry.applyDiscovery([{
      syntheticId: delivery.sessionId, agentSessionId: binding.noteKey, agent: "pi", name: "work",
      nameSource: "process", cwd: home, gitBranch: "feature", gitRoot: home, repoRoot: home,
      pid: 91, tty: "tty-legacy-attribution", terminals: [], startedAt: 1, transcriptPath: path,
    } as DiscoveredSession]);
    return readWorkflowIntentSnapshot(registry, binding, anchors)!.decisions.filter(d => d.source.kind === "transcript").map(d => d.source.id);
  };
  assert.deepEqual(decisions(transcriptPath), ["initial-ask", "human-repeat"]);
  // Both files predate delivery, report the same conversation, and match its bytes and timing.
  assert.deepEqual(decisions(replacement), ["initial-ask", "human-copy-here"]);
  writeFileSync(transcriptPath, header + turn("another-human", delivery.payload, started + 5));
  assert.deepEqual(decisions(transcriptPath), ["another-human"]);
});

test("positive refusal is explicitly retryable while uncertain delivery never auto-retries", () => {
  const store = seededStore("states");
  const delivery = prepare(store, "states");
  store.claimDeliverySend(delivery.id);
  store.setDeliveryState(delivery.id, "refused", "pane_blocked");
  assert.equal(store.claimDeliverySend(delivery.id), null);
  assert.equal(store.claimDeliverySend(delivery.id, true)?.state, "sending");
  store.setDeliveryState(delivery.id, "uncertain", "outcome_unknown");
  assert.equal(store.claimDeliverySend(delivery.id, true), null);
});

test("daemon recovery converts sending to uncertain and blocks its run, preserving prepared rows", () => {
  const sendingStore = seededStore("recover");
  const sending = prepare(sendingStore, "recover");
  sendingStore.claimDeliverySend(sending.id);
  const preparedStore = seededStore("prepared");
  const prepared = prepare(preparedStore, "prepared");
  const recovered = sendingStore.recoverSendingDeliveries(10);
  assert.equal(recovered.some((item) => item.id === sending.id), true);
  assert.equal(sendingStore.getDelivery(sending.id)?.state, "uncertain");
  assert.equal(sendingStore.getRun("run-recover")?.currentPhase, "delivery_uncertain");
  assert.equal(preparedStore.getDelivery(prepared.id)?.state, "prepared");
});

test("marking an uncertain readiness packet delivered restores the readiness wait", () => {
  const store = seededStore("readiness-recovery");
  const delivery = prepare(store, "readiness-recovery", "evidence_readiness");
  store.setRunState(
    "run-readiness-recovery",
    "waiting_for_evidence_readiness",
    "evidence_readiness",
    { submissionId: "submission-readiness-recovery" },
    3,
  );
  store.claimDeliverySend(delivery.id);
  store.recoverSendingDeliveries(4);

  const resolved = store.resolveUncertainDelivery(
    delivery.id,
    "mark_delivered",
    "confirm-readiness-delivered",
    5,
  );

  assert.equal(resolved?.delivery.state, "delivered");
  assert.equal(store.getRun("run-readiness-recovery")?.status, "waiting_for_evidence_readiness");
  assert.equal(store.getRun("run-readiness-recovery")?.currentPhase, "evidence_readiness");
});

test("resolving an uncertain delivery preserves an orphaned run block", () => {
  const store = seededStore("orphaned-resolution");
  const delivery = prepare(store, "orphaned-resolution");
  store.claimDeliverySend(delivery.id);
  store.recoverSendingDeliveries(10);
  store.orphanBinding("binding-orphaned-resolution", "session_disappeared", 11);

  const blocked = store.getRun("run-orphaned-resolution");
  const resolved = store.resolveUncertainDelivery(
    delivery.id,
    "mark_delivered",
    "inspected-after-orphan",
    12,
  );

  assert.equal(resolved?.delivery.state, "delivered");
  assert.equal(resolved?.rearmed, null);
  assert.deepEqual(store.getRun("run-orphaned-resolution"), blocked);
});

test("resolving an old uncertain delivery preserves a reattached run block", () => {
  const store = seededStore("reattached-resolution");
  const delivery = prepare(store, "reattached-resolution");
  store.claimDeliverySend(delivery.id);
  store.recoverSendingDeliveries(10);
  replaceFixtureAddress(store, "binding-reattached-resolution", {
    noteKey: "note-reattached",
    sessionId: "session-reattached",
    sessionAgent: "claude",
    sessionName: "work",
    sessionCwd: "/repo",
    sessionRepoRoot: "/repo",
  }, 11);
  store.setRunState("run-reattached-resolution", "waiting_for_session", "reattached_resubmit_required", {
    priorNoteKey: "note-reattached-resolution",
    noteKey: "note-reattached",
  }, 11);

  const blocked = store.getRun("run-reattached-resolution");
  const resolved = store.resolveUncertainDelivery(
    delivery.id,
    "mark_delivered",
    "inspected-after-reattach",
    12,
  );

  assert.equal(resolved?.delivery.state, "delivered");
  assert.equal(resolved?.rearmed, null);
  assert.deepEqual(store.getRun("run-reattached-resolution"), blocked);
});

test("prompted consumption survives delivery; only a natural work cycle re-arms it", async () => {
  const { getQueueRow, upsertQueue } = await import("../src/server/db.ts");
  const store = seededStore("prompted-rearm");
  const delivery = prepare(store, "prompted-rearm");
  store.claimDeliverySend(delivery.id);
  upsertQueue({
    noteKey: "note-prompted-rearm",
    cwd: "/repo",
    branch: "feature",
    wrapupAskedAt: null,
    wrapupAnswer: null,
    promptedGoal: "Ship the feature",
    promptedEvidence: "a".repeat(64),
    promptedActivityAt: 9,
    promptedLegacyCutoverGeneration: null,
    promptedConsumedGeneration: 2,
    promptedDirectHandoff: null,
    promptedDecision: null,
    updatedAt: 10,
  });

  const confirmed = store.confirmDeliverySend(delivery.id, 1, true, 11);
  assert.equal(confirmed?.rearmed, null);
  assert.equal(getQueueRow("note-prompted-rearm")?.promptedGoal, "Ship the feature");
  assert.equal(getQueueRow("note-prompted-rearm")?.promptedEvidence, "a".repeat(64));
  assert.equal(getQueueRow("note-prompted-rearm")?.promptedActivityAt, 9);
  assert.equal(getQueueRow("note-prompted-rearm")?.promptedConsumedGeneration, 2);

  const noRow = seededStore("prompted-absent");
  const absent = prepare(noRow, "prompted-absent");
  noRow.claimDeliverySend(absent.id);
  assert.equal(noRow.confirmDeliverySend(absent.id, 1, true, 11)?.rearmed, null);
  assert.equal(getQueueRow("note-prompted-absent"), undefined);
});

test("terminal runs allow acknowledgement-only uncertain delivery resolution", async () => {
  const { Registry } = await import("../src/server/registry.ts");
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");

  for (const resolution of ["mark_delivered", "discard_and_new_round"] as const) {
    const suffix = `terminal-${resolution}`;
    const store = seededStore(suffix);
    const delivery = prepare(store, suffix);
    store.claimDeliverySend(delivery.id);
    store.cancelRun(`run-${suffix}`, "operator_cancelled", 10);
    const terminalRun = store.getRun(`run-${suffix}`);
    assert.equal(store.getDelivery(delivery.id)?.state, "uncertain");

    const manager = new WorkflowManager(new Registry(), store);
    const resolved = await manager.resolveDelivery(delivery.id, resolution === "mark_delivered"
      ? {
          requestId: `resolve-${suffix}`,
          resolution,
        }
      : {
          requestId: `resolve-${suffix}`,
          resolution,
          confirmation: "DISCARD AND SEND A NEW REPAIR ROUND",
          expectedSessionId: `session-${suffix}`,
          expectedNoteKey: `note-${suffix}`,
        }, 11);

    assert.equal(resolved.ok, true);
    assert.equal(
      store.getDelivery(delivery.id)?.state,
      resolution === "mark_delivered" ? "delivered" : "cancelled",
    );
    assert.deepEqual(store.getRun(`run-${suffix}`), terminalRun);
    assert.equal(store.listSubmissions(`run-${suffix}`).length, 1);
  }
});

test("copy-mode refusal stays retryable, an ambiguous retry never repeats, and recovery is explicit", async () => {
  const { Registry } = await import("../src/server/registry.ts");
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const store = seededStore("policy");
  const delivery = prepare(store, "policy");
  store.setDeliveryState(delivery.id, "refused", "ready_for_policy_test", 3);
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "session-policy",
    agent: "claude",
    name: "work",
    nameSource: "process",
    cwd: "/repo",
    gitBranch: "feature",
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: 91,
    tty: "tty-policy",
    terminals: [],
    startedAt: 1,
    agentSessionId: "note-policy",
  } as DiscoveredSession]);
  const attempts: string[] = [];
  const attributed: string[] = [];
  const results = [
    {
      ok: false as const,
      error: "copy mode",
      paneBlocked: true,
      pasted: false,
      submitVerified: false,
    },
    {
      ok: false as const,
      error: "connection lost after paste",
      pasted: true,
      submitVerified: false,
    },
  ];
  const manager = new WorkflowManager(registry, store, {
    inject: (async (
      _session: Session,
      payload: string,
      _deps?: InjectDeps,
      beforeWrite?: PromptWriteGuard,
    ) => {
      const blocked = beforeWrite?.();
      if (blocked) return { ok: false, error: blocked, pasted: false, submitVerified: false };
      attempts.push(payload);
      return results.shift()!;
    }) as never,
    recordInjection: ((sessionId: string, payload: string, origin: string) => {
      attributed.push(`${sessionId}:${origin}:${payload}`);
    }) as never,
  });

  store.appendEvent(delivery.runId, "delivery_retry_requested", {
    deliveryId: delivery.id,
    requestId: "copy-mode",
  });
  const refused = await manager.retryDelivery(delivery.id, {
    requestId: "copy-mode",
    expectedSessionId: "session-policy",
    expectedNoteKey: "note-policy",
  });
  assert.equal(refused.ok && refused.value.state, "refused");
  assert.equal(store.getDelivery(delivery.id)?.error, "pane_blocked");
  const repeatedRefusal = await manager.retryDelivery(delivery.id, {
    requestId: "copy-mode",
    expectedSessionId: "session-policy",
    expectedNoteKey: "note-policy",
  });
  assert.equal(repeatedRefusal.ok && repeatedRefusal.idempotent, true);
  assert.equal(attempts.length, 1);

  const ambiguous = await manager.retryDelivery(delivery.id, {
    requestId: "ambiguous",
    expectedSessionId: "session-policy",
    expectedNoteKey: "note-policy",
  });
  assert.equal(ambiguous.ok && ambiguous.value.state, "uncertain");
  assert.equal(attempts.length, 2);
  const automaticRetry = await manager.retryDelivery(delivery.id, {
    requestId: "must-not-repeat",
    expectedSessionId: "session-policy",
    expectedNoteKey: "note-policy",
  });
  assert.equal(automaticRetry.ok, false);
  assert.equal(attempts.length, 2, "an uncertain packet must never cross the write boundary again");

  const badDiscard = await manager.resolveDelivery(delivery.id, {
    requestId: "bad-discard",
    resolution: "discard_and_new_round",
    confirmation: "discard",
    expectedSessionId: "session-policy",
    expectedNoteKey: "note-policy",
  });
  assert.equal(badDiscard.ok, false);
  assert.equal(store.getDelivery(delivery.id)?.state, "uncertain");

  const resolved = await manager.resolveDelivery(delivery.id, {
    requestId: "mark-after-inspection",
    resolution: "mark_delivered",
  });
  assert.equal(resolved.ok, true);
  assert.equal(store.getDelivery(delivery.id)?.state, "delivered");
  assert.deepEqual(attributed, ["session-policy:workflow:repair exactly once"]);
  const duplicate = await manager.resolveDelivery(delivery.id, {
    requestId: "mark-after-inspection",
    resolution: "mark_delivered",
  });
  assert.equal(duplicate.ok && duplicate.idempotent, true);
  assert.equal(attributed.length, 1);
  const conflictingReuse = await manager.resolveDelivery(delivery.id, {
    requestId: "mark-after-inspection",
    resolution: "discard_and_new_round",
    confirmation: "DISCARD AND SEND A NEW REPAIR ROUND",
    expectedSessionId: "session-policy",
    expectedNoteKey: "note-policy",
  });
  assert.equal(conflictingReuse.ok, false);
});

test("workflow Live delivery sends an SDK session through its driver", async () => {
  const { Registry } = await import("../src/server/registry.ts");
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const { runtimePromptInjector } = await import("../src/server/sdk/deliver.ts");
  type SdkSupervisor = import("../src/server/sdk/supervisor.ts").SdkSupervisor;

  const sessionId = "sdk:11111111-1111-4111-8111-111111111111";
  const noteKey = "agent-sdk-workflow";
  const store = seededStore("sdk-driver");
  replaceFixtureAddress(store, "binding-sdk-driver", {
    noteKey,
    sessionId,
    sessionAgent: "claude",
    sessionName: "embedded review",
    sessionCwd: "/repo",
    sessionRepoRoot: "/repo",
  }, 3);
  const delivery = store.prepareDelivery({
    id: "delivery-sdk-driver",
    runId: "run-sdk-driver",
    submissionId: "submission-sdk-driver",
    kind: "persona_feedback",
    sessionId,
    noteKey,
    payload: "apply the requested review changes",
    payloadSha256: "b".repeat(64),
  }).delivery;
  store.setDeliveryState(delivery.id, "refused", "ready_for_sdk_retry", 4);

  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
  const registry = new Registry();
  registry.registerSdkSession({
    id: sessionId,
    agent: "claude",
    name: "embedded review",
    cwd: "/repo",
    gitRoot: "/repo",
    repoRoot: "/repo",
  });
  registry.applyDriverEvent(sessionId, {
    kind: "bound",
    agentSessionId: noteKey,
    transcriptPath: null,
    modelId: null,
    pid: null,
  });

  const sent: { id: string; text: string; clientMessageId?: string }[] = [];
  const supervisor = {
    async send(id: string, turn: { text: string; clientMessageId?: string }, beforeSend?: () => string | null) {
      assert.equal(beforeSend?.(), null);
      sent.push({ id, ...turn });
      return "started" as const;
    },
  } as unknown as SdkSupervisor;
  const attributed: string[] = [];
  const manager = new WorkflowManager(registry, store, {
    inject: runtimePromptInjector(supervisor),
    recordInjection: ((id: string, payload: string, origin: string) => {
      attributed.push(`${id}:${origin}:${payload}`);
    }) as never,
  });

  const result = await manager.retryDelivery(delivery.id, {
    requestId: "send-sdk-feedback",
    expectedSessionId: sessionId,
    expectedNoteKey: noteKey,
  }, 5);

  assert.equal(result.ok && result.value.state, "delivered");
  const anchors = new WorkflowStore().listDeliveredTranscriptAnchors(sessionId, noteKey);
  assert.ok(anchors[0]?.clientMessageId);
  assert.equal(anchors[0].transcriptAnchor, null);
  assert.deepEqual(sent, [{ id: sessionId, text: "apply the requested review changes", clientMessageId: anchors[0].clientMessageId }]);
  assert.deepEqual(attributed, [
    `${sessionId}:workflow:apply the requested review changes`,
  ]);
});

test("Live sends one exact packet, attributes it once, and re-arms only the drain guard", async () => {
  const { openDb } = await import("../src/server/db.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { QueueManager } = await import("../src/server/queue.ts");
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { fallbackWorkflowContext } = await import("../src/server/workflows/context.ts");
  const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const db = openDb();
  const snapshot = {
    sourcePersonaId: "live-persona",
    sourceRevision: 1,
    name: "Live reviewer",
    description: "",
    guidanceMarkdown: "Review.",
    runner: "claude" as const,
    model: "fake",
  };
  const graph = {
    nodes: [
      { id: "live-session", kind: "session", position: { x: 0, y: 0 } },
      { id: "live-persona", kind: "persona", persona: snapshot, position: { x: 100, y: 0 } },
    ],
    edges: [
      { id: "activate", source: "live-session", sourcePort: "submitted", target: "live-persona", targetPort: "activate" },
      { id: "repair", source: "live-persona", sourcePort: "fail", target: "live-session", targetPort: "return_for_changes" },
    ],
  };
  const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "live", maxRepairRounds: 2 });
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES ('live-workflow', 'Live review', 'live review', '', '{"nodes":[],"edges":[]}', '{"kind":"none"}', ?, 1, 'live-version', NULL, 1, 1)`,
  ).run(defaults);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES ('live-version', 'live-workflow', 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(JSON.stringify(graph), defaults);
  db.prepare(
    `INSERT INTO foreman_queues (
       note_key, cwd, branch, wrapup_asked_at, wrapup_answer, prompted_goal, updated_at
     ) VALUES ('live-session', '/repo', 'feature', 5, 'workflow:old', NULL, 5)`,
  ).run();
  db.prepare(
    `INSERT INTO foreman_queue_items (
       id, note_key, seq, intent, state, round, base_sha, transcript_anchor, gaps,
       send_attempts, verify_failures, escalation_reason, last_verdict, approved_at,
       proposed_payload, recovered_at, revision, created_at, updated_at, sent_at, completed_at
     ) VALUES (
       'live-item', 'live-session', 0, 'work', 'verified', 1, 'base', 1, '[]',
       1, 0, NULL, 'complete', NULL, NULL, NULL, 0, 1, 2, 1, 2
     )`,
  ).run();
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "live-session",
    agent: "claude",
    name: "work",
    nameSource: "process",
    cwd: "/repo",
    gitBranch: "feature",
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: 88,
    tty: "tty-live",
    terminals: [],
    startedAt: 1,
  } as DiscoveredSession]);
  const queues = new QueueManager(registry);
  const injected: string[] = [];
  const attributed: string[] = [];
  const fakeRunner: LlmRunner = {
    id: "claude",
    label: "fake",
    runInThread: null,
    structuredOutput: null,
    sandbox: null,
    price: () => null,
    litter: null,
    killLiveRuns() {},
    async run() {
      return JSON.stringify({
        verdict: "fail",
        summary: "One issue",
        requestedChanges: [{
          basis: "substantive",
          title: "Fix it",
          rationale: "The evidence requires it.",
          evidence: [{ kind: "diff", quote: "bad line" }],
        }],
        confidence: 1,
      });
    },
  };
  const manager = new WorkflowManager(registry, new WorkflowStore(), {
    queueManager: queues,
    inject: (async (
      _session: Session,
      payload: string,
      _deps?: InjectDeps,
      beforeWrite?: PromptWriteGuard,
    ) => {
      const blocked = beforeWrite?.();
      if (blocked) return { ok: false, error: blocked, pasted: false, submitVerified: false };
      injected.push(payload);
      return { ok: true, pasted: true, submitVerified: true };
    }) as never,
    recordInjection: ((sessionId: string, payload: string, origin: string) => {
      attributed.push(`${sessionId}:${origin}:${payload}`);
    }) as never,
    readContextRaw: async (_registry, binding) => {
      const raw = {
        primaryGoal: { rawPrompt: "Original live goal", refined: null, sourceNoteKey: binding.noteKey },
        humanDecisions: [],
        priorPersonaFeedback: [],
        session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
        evidence: {
          headSha: "head",
          diffFingerprint: "diff",
          diff: "patch",
          diffTruncated: false,
          workingTreeDirty: true,
          workingTreeStatus: [],
          workingTreeStatusTruncated: false,
          transcript: [],
          transcriptAnchor: null,
          transcriptTruncated: false,
          standards: [],
          standardsTruncated: false,
        },
      };
      return {
        raw,
        context: fallbackWorkflowContext(raw, null),
        boundary: {
          noteKey: binding.noteKey,
          sessionId: binding.sessionId!,
          headSha: "head",
          transcriptPath: null,
          transcriptSize: 0,
          repositoryFingerprint: "repo",
        },
      };
    },
    boundaryChanged: async () => false,
    compactContext: async (raw) => fallbackWorkflowContext(raw, "test"),
    engine: {
      runnerFor: () => fakeRunner,
      resolveExecution: () => ({
        runner: { id: "claude", source: "config", unknown: null },
        model: { id: "fake", source: "config" },
      }),
    },
  });
  const binding = manager.createBinding({
    workflowVersionId: "live-version",
    sessionId: "live-session",
    triggerMode: "manual",
    deliveryMode: "live",
    maxRepairRounds: 2,
  });
  assert.equal(binding.ok, true);
  manager.start();
  const submitted = await manager.submit(
    binding.ok ? binding.value.id : "",
    { requestId: "live-submit" },
  );
  assert.equal(submitted.ok, true);
  const runId = submitted.ok ? submitted.value.run.id : "";
  const started = Date.now();
  while (manager.store.listDeliveries(runId)[0]?.state !== "delivered") {
    if (Date.now() - started > 3_000) throw new Error("timed out waiting for Live delivery");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const delivery = manager.store.listDeliveries(runId)[0]!;
  assert.deepEqual(injected, [delivery.payload]);
  assert.equal(attributed.length, 1);
  assert.match(attributed[0]!, /^live-session:workflow:/);
  const queue = queues.getByKey("live-session")!;
  assert.equal(queue.wrapupAskedAt, null);
  assert.equal(queue.wrapupAnswer, null);
  assert.equal(queue.items[0]?.state, "verified");
  await manager.stop();
  setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
  manager.start();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(manager.store.getDelivery(delivery.id)?.state, "delivered");
  assert.equal(injected.length, 1);
  const second = await manager.resubmit(runId, {
    requestId: "live-consent-removed",
    resubmitUnchanged: true,
  });
  assert.equal(second.ok, true);
  const refusedStarted = Date.now();
  while (manager.store.listDeliveries(runId)[1]?.state !== "refused") {
    if (Date.now() - refusedStarted > 3_000) throw new Error("timed out waiting for refused delivery");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const refused = manager.store.listDeliveries(runId)[1]!;
  assert.equal(refused.state, "refused");
  assert.equal(refused.error, "live_not_authorized");
  assert.equal(manager.store.getBinding(binding.ok ? binding.value.id : "")?.deliveryMode, "live");
  assert.equal(injected.length, 1, "consent removal must block before a second terminal write");
  await manager.stop();
});

test("archiving cancels retryable packets and makes an in-flight send uncertain", () => {
  const store = seededStore("archive");
  const sending = prepare(store, "archive");
  const refused = store.prepareDelivery({
    id: "delivery-archive-refused",
    runId: "run-archive",
    submissionId: "submission-archive",
    kind: "persona_feedback",
    sessionId: "session-archive",
    noteKey: "note-archive",
    payload: "second repair",
    payloadSha256: "b".repeat(64),
  }).delivery;
  store.claimDeliverySend(sending.id);
  store.setDeliveryState(refused.id, "refused", "pane_blocked");

  const archived = store.archiveBindingAndCancel("binding-archive", 20);

  assert.equal(archived?.cancelledRunId, "run-archive");
  assert.equal(store.getDelivery(sending.id)?.state, "uncertain");
  assert.equal(store.getDelivery(sending.id)?.error, "binding_archived_during_send");
  assert.equal(store.getDelivery(refused.id)?.state, "cancelled");
  assert.equal(store.getRun("run-archive")?.status, "cancelled");
  assert.equal(
    store.listEvents("run-archive").some((event) =>
      event.kind === "delivery_uncertain"
      && (event.payload as { deliveryId?: string }).deliveryId === sending.id),
    true,
  );
});

async function pausedPacketRound(k: string, pauseWhile: "before the offer" | "typing") {
  const { openDb } = await import("../src/server/db.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { fallbackWorkflowContext } = await import("../src/server/workflows/context.ts");
  const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const db = openDb();
  const persona = {
    sourcePersonaId: "paused-persona",
    sourceRevision: 1,
    name: "Paused reviewer",
    description: "",
    guidanceMarkdown: "Review.",
    runner: "claude" as const,
    model: "fake",
  };
  const graph = {
    nodes: [
      { id: "paused-node-session", kind: "session", position: { x: 0, y: 0 } },
      { id: "paused-persona", kind: "persona", persona, position: { x: 100, y: 0 } },
    ],
    edges: [
      { id: "activate", source: "paused-node-session", sourcePort: "submitted", target: "paused-persona", targetPort: "activate" },
      { id: "repair", source: "paused-persona", sourcePort: "fail", target: "paused-node-session", targetPort: "return_for_changes" },
    ],
  };
  const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "live", maxRepairRounds: 2 });
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES (?, 'Paused review', ?, '', '{"nodes":[],"edges":[]}', '{"kind":"none"}', ?, 1, ?, NULL, 1, 1)`,
  ).run(`paused-workflow-${k}`, `paused review ${k}`, defaults, `paused-version-${k}`);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES (?, ?, 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(`paused-version-${k}`, `paused-workflow-${k}`, JSON.stringify(graph), defaults);
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/repo"] });
  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: `paused-session-${k}`,
    agent: "claude",
    name: "work",
    nameSource: "process",
    cwd: "/repo",
    gitBranch: "feature",
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: 89,
    tty: `tty-paused-${k}`,
    terminals: [],
    startedAt: 1,
  } as DiscoveredSession]);
  const PAUSED = { reason: "operator", phase: "frozen", since: Date.now(), interrupted: null, stopped: true } as const;
  const injected: string[] = [];
  let pausedMidWrite = false;
  const fakeRunner: LlmRunner = {
    id: "claude",
    label: "fake",
    runInThread: null,
    structuredOutput: null,
    sandbox: null,
    price: () => null,
    litter: null,
    killLiveRuns() {},
    async run() {
      return JSON.stringify({
        verdict: "fail",
        summary: "One issue",
        requestedChanges: [{
          basis: "substantive",
          title: "Fix it",
          rationale: "The evidence requires it.",
          evidence: [{ kind: "diff", quote: "bad line" }],
        }],
        confidence: 1,
      });
    },
  };
  const manager = new WorkflowManager(registry, new WorkflowStore(), {
    inject: (async (
      _session: Session,
      payload: string,
      _deps?: InjectDeps,
      beforeWrite?: PromptWriteGuard,
    ) => {
      // Paused while this packet was on its way: after the offer's own check, before the write.
      if (pauseWhile === "typing" && !pausedMidWrite) {
        pausedMidWrite = true;
        registry.setSessionPause(`paused-session-${k}`, PAUSED);
      }
      const blocked = beforeWrite?.();
      if (blocked) return { ok: false, error: blocked, pasted: false, submitVerified: false };
      injected.push(payload);
      return { ok: true, pasted: true, submitVerified: true };
    }) as never,
    recordInjection: (() => {}) as never,
    readContextRaw: async (_registry, binding) => {
      const raw = {
        primaryGoal: { rawPrompt: "Paused goal", refined: null, sourceNoteKey: binding.noteKey },
        humanDecisions: [],
        priorPersonaFeedback: [],
        session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
        evidence: {
          headSha: "head",
          diffFingerprint: "diff",
          diff: "patch",
          diffTruncated: false,
          workingTreeDirty: true,
          workingTreeStatus: [],
          workingTreeStatusTruncated: false,
          transcript: [],
          transcriptAnchor: null,
          transcriptTruncated: false,
          standards: [],
          standardsTruncated: false,
        },
      };
      return {
        raw,
        context: fallbackWorkflowContext(raw, null),
        boundary: {
          noteKey: binding.noteKey,
          sessionId: binding.sessionId!,
          headSha: "head",
          transcriptPath: null,
          transcriptSize: 0,
          repositoryFingerprint: "repo",
        },
      };
    },
    boundaryChanged: async () => false,
    compactContext: async (raw) => fallbackWorkflowContext(raw, "test"),
    engine: {
      runnerFor: () => fakeRunner,
      resolveExecution: () => ({
        runner: { id: "claude", source: "config", unknown: null },
        model: { id: "fake", source: "config" },
      }),
    },
  });
  const binding = manager.createBinding({
    workflowVersionId: `paused-version-${k}`,
    sessionId: `paused-session-${k}`,
    triggerMode: "manual",
    deliveryMode: "live",
    maxRepairRounds: 2,
  });
  assert.equal(binding.ok, true);
  manager.start();

  // Paused by the operator before the review returns its repair packet.
  if (pauseWhile === "before the offer") registry.setSessionPause(`paused-session-${k}`, PAUSED);
  const submitted = await manager.submit(binding.ok ? binding.value.id : "", { requestId: `paused-submit-${k}` });
  assert.equal(submitted.ok, true);
  const runId = submitted.ok ? submitted.value.run.id : "";
  const prepared = Date.now();
  while (!manager.store.listDeliveries(runId)[0]) {
    if (Date.now() - prepared > 3_000) throw new Error("timed out waiting for the repair packet");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  // Long enough for the offer that follows preparation to have run and been held.
  await new Promise((resolve) => setTimeout(resolve, 150));
  const held = manager.store.listDeliveries(runId)[0]!;
  assert.equal(held.state, "prepared", `a packet paused ${pauseWhile} is held, not refused`);
  assert.equal(held.error, null, "no refusal reason was recorded");
  assert.deepEqual(injected, [], "nothing was typed into the paused session");
  const heldRun = manager.store.getRun(runId)!;
  assert.notEqual(heldRun.status, "blocked", "the run is not blocked on a refused delivery");
  assert.notEqual(heldRun.currentPhase, "delivery_blocked");

  // Resuming offers the same packet again, on its own, and it is typed exactly once.
  registry.setSessionPause(`paused-session-${k}`, null);
  const resumed = Date.now();
  while (manager.store.getDelivery(held.id)?.state !== "delivered") {
    if (Date.now() - resumed > 3_000) throw new Error("timed out waiting for delivery after resume");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(injected, [held.payload], "the held packet, unchanged, typed once");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(injected.length, 1, "the resume did not offer it twice");
  await manager.stop();
  setWorkflowPolicy({ liveEnabled: false, repoAllowlist: ["/repo"] });
}

test("a packet for a paused session stays prepared, unrefused, and is delivered once the session resumes", async () => {
  await pausedPacketRound("before", "before the offer");
});

test("a pause that lands while the packet is being typed holds it the same way, and resume delivers it", async () => {
  await pausedPacketRound("typing", "typing");
});

test("Gemini and Pi SDK workflow deliveries record durable provenance for started and queued packets while keeping human repeats", async () => {
  const { appendFileSync, readFileSync, renameSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { openDb } = await import("../src/server/db.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const { runtimePromptInjector } = await import("../src/server/sdk/deliver.ts");
  const { readWorkflowContextRaw, readWorkflowIntentSnapshot } = await import("../src/server/workflows/context.ts");
  const { forgetInjections } = await import("../src/server/injections.ts");
  const { noteOtherSend } = await import("../src/server/delivery-ledgers.ts");
  const { forgetDeliveryBindingState } = await import("../src/server/delivery-binding.ts");
  const { sessionMessages } = await import("../src/server/harness/index.ts");
  const { seedGitRepo } = await import("./helpers/git-fixture.ts");
  type SdkSupervisor = import("../src/server/sdk/supervisor.ts").SdkSupervisor;

  const repo = join(home, "gemini-provenance-repo");
  seedGitRepo(repo, { branch: "main" });

  const agyUserLine = (stepIndex: number, text: string, ms: number) => JSON.stringify({
    step_index: stepIndex,
    type: "USER_INPUT",
    status: "DONE",
    // agy writes whole-second ISO timestamps (truncating sub-second milliseconds).
    created_at: new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  }) + "\n";

  const agyAssistantLine = (stepIndex: number, text: string, ms: number, toolPayload?: string) => JSON.stringify({
    step_index: stepIndex,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    content: text,
    ...(toolPayload !== undefined ? { tool_calls: [{ name: "run_command", args: { output: toolPayload } }] } : {}),
  }) + "\n";

  for (const mode of [
    "started",
    "started-delayed-flush",
    "queued",
    "queued-operator-behind",
    "queued-delayed-flush-large-turn",
    "queued-delayed-flush-after-finish-operator-behind",
    "queued-delayed-flush-after-finish-operator-ahead",
    "queued-operator-ahead-split-flush-before-finish",
    "queued-operator-ahead-split-flush-after-finish",
    "queued-older-operator-outside-window",
    "queued-older-plus-buffered-operator-ahead",
    "queued-earlier-different-text-buffered",
    "queued-restart-between-accept-and-finish",
    "queued-operator-ahead",
    "queued-competing-never-ran",
    "queued-rejected-before-accept",
    "competing",
    "two-turns",
    "pi-started",
  ] as const) {
    const db = openDb();
    const suffix = `prov-${mode}`;
    const store = seededStore(suffix);
    const agent = mode === "pi-started" ? "pi" : "gemini";
    const sessionId = `sdk:${agent}-${suffix}`;
    const noteKey = `${agent}-note-${mode}`;
    const transcriptPath = join(home, `${agent}-${suffix}.jsonl`);
    const baseTs = Date.now() - 10_000;
    if (agent === "pi") {
      writeFileSync(transcriptPath, [
        JSON.stringify({ type: "session", id: noteKey, cwd: repo, timestamp: new Date(baseTs).toISOString() }),
        JSON.stringify({
          type: "message",
          id: "pi-0",
          parentId: null,
          timestamp: new Date(baseTs).toISOString(),
          message: { role: "user", content: [{ type: "text", text: "Original ask" }] },
        }),
      ].join("\n") + "\n");
    } else {
      writeFileSync(transcriptPath, agyUserLine(0, "Original ask", baseTs));
    }

    const packet = `Workflow review failed (${mode}). Fix the failing check.`;
    replaceFixtureAddress(store, `binding-${suffix}`, {
      noteKey,
      sessionId,
      sessionAgent: agent,
      sessionName: mode,
      sessionCwd: repo,
      sessionRepoRoot: repo,
    }, 3);
    const delivery = store.prepareDelivery({
      id: `del-${suffix}`,
      runId: `run-${suffix}`,
      submissionId: `submission-${suffix}`,
      kind: "persona_feedback",
      sessionId,
      noteKey,
      payload: packet,
      payloadSha256: "c".repeat(64),
    }).delivery;
    store.setDeliveryState(delivery.id, "refused", "ready_for_sdk_retry", 4);

    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repo] });
    const registry = new Registry();
    registry.registerSdkSession({
      id: sessionId,
      agent,
      name: mode,
      cwd: repo,
      gitRoot: repo,
      repoRoot: repo,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: noteKey,
      transcriptPath,
      modelId: null,
      pid: null,
    });

    const firstOperatorBaseline = sessionMessages(registry.getSession(sessionId)!)!.read.snapshot!(transcriptPath)!;
    if (
      mode === "queued-older-operator-outside-window"
      || mode === "queued-older-plus-buffered-operator-ahead"
      || mode === "queued-earlier-different-text-buffered"
    ) {
      // An older identical operator prompt already flushed earlier in this ACP session with NO
      // recent `otherSends` entry (e.g., >24h old or launch seed).
      appendFileSync(transcriptPath, agyUserLine(1, packet, baseTs + 1_000));
    }

    if (
      mode === "queued-operator-ahead"
      || mode === "queued-delayed-flush-after-finish-operator-ahead"
      || mode === "queued-operator-ahead-split-flush-before-finish"
      || mode === "queued-operator-ahead-split-flush-after-finish"
      || mode === "queued-older-plus-buffered-operator-ahead"
      || mode === "queued-earlier-different-text-buffered"
      || mode === "queued-restart-between-accept-and-finish"
    ) {
      // Operator already queued identical text ahead of the workflow packet while Turn 0 is active.
      const liveSession = registry.getSession(sessionId)!;
      noteOtherSend({ key: noteKey, transcript: sessionMessages(liveSession) }, packet);
    }

    let capturedLifecycle: import("../src/server/harness/types.ts").SdkTurnLifecycle | undefined;
    const supervisor = {
      async send(_id: string, turn: import("../src/server/harness/types.ts").SdkTurn, beforeSend?: () => string | null) {
        assert.equal(beforeSend?.(), null);
        capturedLifecycle = turn.turnLifecycle;
        const now = Date.now();
        if (mode === "competing") {
          noteOtherSend({ key: noteKey, transcript: null }, turn.text);
        }
        if (agent === "pi") {
          assert.ok(turn.turnLifecycle?.beforeStart && turn.turnLifecycle?.onSettled, "Pi SDK must arm turnLifecycle");
          turn.turnLifecycle.beforeStart({ priorSameFingerprint: 0 });
          appendFileSync(transcriptPath, JSON.stringify({
            type: "message",
            id: "pi-1",
            parentId: "pi-0",
            timestamp: new Date(now).toISOString(),
            message: { role: "user", content: [{ type: "text", text: turn.text }] },
          }) + "\n");
          turn.turnLifecycle.onSettled("accepted", true);
          turn.turnLifecycle.onSettled("finished", true);
          return "started" as const;
        }
        if (
          mode === "queued"
          || mode === "queued-operator-behind"
          || mode === "queued-delayed-flush-large-turn"
          || mode === "queued-delayed-flush-after-finish-operator-behind"
          || mode === "queued-delayed-flush-after-finish-operator-ahead"
          || mode === "queued-operator-ahead-split-flush-before-finish"
          || mode === "queued-operator-ahead-split-flush-after-finish"
          || mode === "queued-older-operator-outside-window"
          || mode === "queued-older-plus-buffered-operator-ahead"
          || mode === "queued-earlier-different-text-buffered"
          || mode === "queued-restart-between-accept-and-finish"
          || mode === "queued-operator-ahead"
          || mode === "queued-competing-never-ran"
          || mode === "queued-rejected-before-accept"
        ) {
          assert.ok(turn.turnLifecycle?.beforeStart && turn.turnLifecycle?.onSettled, `${mode} must arm Gemini turnLifecycle`);
          return "queued" as const;
        }
        if (mode === "started-delayed-flush") {
          turn.turnLifecycle?.beforeStart?.();
          // Turn accepted before USER_INPUT flushes to transcript.jsonl.
          return "started" as const;
        }
        if (mode !== "competing") turn.turnLifecycle?.beforeStart?.();
        appendFileSync(transcriptPath, agyUserLine(1, turn.text, now));
        if (mode === "two-turns") {
          appendFileSync(transcriptPath, agyUserLine(2, turn.text, now));
        }
        if (mode !== "competing") turn.turnLifecycle?.onSettled?.();
        return "started" as const;
      },
    } as unknown as SdkSupervisor;

    const manager = new WorkflowManager(registry, store, {
      inject: runtimePromptInjector(supervisor),
    });
    const res = await manager.retryDelivery(delivery.id, {
      requestId: `send-${mode}`,
      expectedSessionId: sessionId,
      expectedNoteKey: noteKey,
    }, 5);
    assert.equal(res.ok && res.value.state, "delivered");

    const initialAnchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
    if (mode === "competing" || mode === "two-turns") {
      assert.deepEqual(initialAnchors, [], `${mode} must not fabricate a durable transcriptTurn receipt`);
      continue;
    }
    if (mode === "pi-started") {
      assert.equal(initialAnchors.length, 1);
      assert.equal(initialAnchors[0]?.turn?.id, "pi-1");
      assert.ok(initialAnchors[0]?.turn?.fileId);
      assert.equal(initialAnchors[0]?.transcriptPath, transcriptPath);
      continue;
    }

    const binding = store.getBinding(`binding-${suffix}`)!;
    if (mode === "started") {
      assert.equal(initialAnchors.length, 1);
      assert.equal(initialAnchors[0]?.turn?.id, "step-1");
      assert.ok(initialAnchors[0]?.turn?.fileId);
      assert.equal(initialAnchors[0]?.transcriptPath, transcriptPath);
    } else if (mode === "started-delayed-flush") {
      // `delivery === "started"` is positive evidence of acceptance: a file-bound pending anchor
      // is persisted immediately even before USER_INPUT flushes.
      assert.equal(initialAnchors.length, 1);
      assert.ok(initialAnchors[0]?.pendingDispatchedTurn?.fileId, `${mode} must persist a file-bound pendingDispatchedTurn`);
      assert.equal(initialAnchors[0]?.transcriptPath, transcriptPath);
    } else {
      // Queued packets persist NO durable attribution until Gemini positively accepts/completes them.
      assert.deepEqual(initialAnchors, []);
    }

    // Clear live in-memory injections and delivery binding cache to prove restart durability.
    forgetInjections(sessionId);
    forgetDeliveryBindingState();

    if (mode === "queued-competing-never-ran" || mode === "queued-rejected-before-accept") {
      // Competing operator send contests the enqueued receipt; if the queued workflow turn never
      // runs (driver stopped) or fails before agy accepts it (delivered === false), capture must
      // fail closed and keep the operator's turn.
      const liveSession = registry.getSession(sessionId)!;
      noteOtherSend({ key: noteKey, transcript: sessionMessages(liveSession) }, packet);
      if (mode === "queued-rejected-before-accept") {
        capturedLifecycle?.beforeStart?.({ priorSameFingerprint: 0 });
        capturedLifecycle?.onSettled?.("finished", false);
      }
      appendFileSync(transcriptPath, agyUserLine(1, packet, Date.now()));
      const anchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
      const intent = readWorkflowIntentSnapshot(registry, binding, anchors)!;
      assert.deepEqual(
        intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["step-0", "step-1"],
        `${mode}: must fail closed and keep the operator turn`,
      );
      continue;
    }

    let packetStepId = "step-1";
    let humanRepeatStepId = "step-2";
    let expectedLargeTurnOperatorTs: number | null = null;
    const expectedTranscript: string[] = ["Original ask"];
    if (mode === "queued-operator-behind") {
      // Operator sends identical text BEFORE the queued workflow packet lands, contesting the
      // enqueue-time ledger row. Gemini's FIFO driver still runs the workflow turn exclusively
      // before dispatching the operator's queued turn behind it.
      const liveSession = registry.getSession(sessionId)!;
      noteOtherSend({ key: noteKey, transcript: sessionMessages(liveSession) }, packet);
      appendFileSync(transcriptPath, agyAssistantLine(1, "Finished earlier turn", Date.now()));
      capturedLifecycle?.beforeStart?.();
      appendFileSync(transcriptPath, agyUserLine(2, packet, Date.now()));
      capturedLifecycle?.onSettled?.();
      // Now drain() dispatches the operator's identical queued turn.
      appendFileSync(transcriptPath, agyUserLine(3, packet, Date.now()));
      packetStepId = "step-2";
      humanRepeatStepId = "step-3";
      expectedTranscript.push("Finished earlier turn", packet);
    } else if (mode === "queued-delayed-flush-large-turn") {
      // Operator queues identical text BEFORE workflow lands (contesting the enqueue-time receipt).
      // When Gemini starts the workflow turn, acceptance runs before USER_INPUT flushes to disk;
      // by finishTurn, the turn has written USER_INPUT plus 60 assistant/tool steps (>300 KiB raw
      // JSONL via tool payloads and >50 messages across multiple pages, while retained text stays
      // well within the 180,000-byte evidence budget so frozen capture never truncates step-2 by
      // age). Confirmation at finishTurn must walk all pages and durably attribute step-2 before
      // the operator's identical turn lands as step-63 with a distinct timestamp.
      const liveSession = registry.getSession(sessionId)!;
      noteOtherSend({ key: noteKey, transcript: sessionMessages(liveSession) }, packet);
      appendFileSync(transcriptPath, agyAssistantLine(1, "Finished earlier turn", Date.now()));
      capturedLifecycle?.beforeStart?.();
      // Acceptance runs while USER_INPUT has not yet flushed to transcript.jsonl.
      capturedLifecycle?.onSettled?.();
      const workflowTs = Date.now();
      const operatorTs = workflowTs + 2_000;
      expectedLargeTurnOperatorTs = Math.floor(operatorTs / 1000) * 1000;
      appendFileSync(transcriptPath, agyUserLine(2, packet, workflowTs));
      const toolPad = "x".repeat(5_000);
      for (let step = 3; step <= 62; step++) {
        appendFileSync(transcriptPath, agyAssistantLine(step, `Tool step ${step}`, workflowTs, toolPad));
      }
      // finishTurn runs before drain() dispatches the operator's queued identical turn.
      capturedLifecycle?.onSettled?.("finished", true);
      appendFileSync(transcriptPath, agyUserLine(63, packet, operatorTs));
      packetStepId = "step-2";
      humanRepeatStepId = "step-63";
      expectedTranscript.push("Finished earlier turn");
      for (let step = 3; step <= 62; step++) {
        expectedTranscript.push(`Tool step ${step}`);
      }
      expectedTranscript.push(packet);
    } else if (mode === "queued-delayed-flush-after-finish-operator-behind") {
      // Operator queues identical text BEFORE workflow lands (contesting the enqueue-time receipt).
      // Workflow runs and finishes BEFORE its USER_INPUT flushes to disk; drain() then runs the
      // operator's identical turn behind it, and BOTH USER_INPUT writes land on disk afterward.
      const liveSession = registry.getSession(sessionId)!;
      noteOtherSend({ key: noteKey, transcript: sessionMessages(liveSession) }, packet);
      appendFileSync(transcriptPath, agyAssistantLine(1, "Finished earlier turn", Date.now()));
      capturedLifecycle?.beforeStart?.({ priorSameFingerprint: 0 });
      capturedLifecycle?.onSettled?.("accepted", true);
      // Turn completes while USER_INPUT is still buffered and not on disk yet.
      capturedLifecycle?.onSettled?.("finished", true);
      // Now BOTH turns flush to disk in ACP FIFO order after finishTurn and drain().
      const now = Date.now();
      appendFileSync(transcriptPath, agyUserLine(2, packet, now));
      appendFileSync(transcriptPath, agyUserLine(3, packet, now));
      packetStepId = "step-2";
      humanRepeatStepId = "step-3";
      expectedTranscript.push("Finished earlier turn", packet);
    } else if (mode === "queued-delayed-flush-after-finish-operator-ahead") {
      // Operator queued identical text AHEAD of workflow (contested at enqueue).
      // Operator's turn runs first (and still hasn't flushed yet when workflow starts!), then
      // workflow runs with priorSameFingerprint: 1 and finishes before either USER_INPUT flushes.
      appendFileSync(transcriptPath, agyAssistantLine(1, "Finished earlier turn", Date.now()));
      capturedLifecycle?.beforeStart?.({
        priorSameFingerprint: 1,
        priorStartOffset: firstOperatorBaseline.size,
        priorStartFileId: firstOperatorBaseline.fileId,
      });
      capturedLifecycle?.onSettled?.("accepted", true);
      capturedLifecycle?.onSettled?.("finished", true);
      // Both turns flush afterward in ACP FIFO order: operator's step-2 first, workflow's step-3 second.
      const now = Date.now();
      appendFileSync(transcriptPath, agyUserLine(2, packet, now));
      appendFileSync(transcriptPath, agyUserLine(3, packet, now));
      packetStepId = "step-3";
      humanRepeatStepId = "step-2";
      expectedTranscript.push("Finished earlier turn", packet);
    } else if (mode === "queued-operator-ahead-split-flush-before-finish") {
      // Operator ran first (still buffered at workflow beforeStart -> matchIndex: 1).
      // ONLY the operator's step-2 flushes by workflow acceptance in the same second; acceptance
      // must NOT misattribute step-2. Workflow's step-3 then flushes before finishTurn, which
      // durably confirms step-3 while preserving operator's step-2.
      appendFileSync(transcriptPath, agyAssistantLine(1, "Finished earlier turn", Date.now()));
      capturedLifecycle?.beforeStart?.({
        priorSameFingerprint: 1,
        priorStartOffset: firstOperatorBaseline.size,
        priorStartFileId: firstOperatorBaseline.fileId,
      });
      const now = Date.now();
      appendFileSync(transcriptPath, agyUserLine(2, packet, now));
      capturedLifecycle?.onSettled?.("accepted", true);
      // Verify acceptance did NOT misattribute operator's step-2 (only a matchIndex=1 pending
      // anchor is persisted, which keeps step-2 as an operator decision).
      const afterAcceptAnchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
      assert.equal(afterAcceptAnchors[0]?.turn, undefined, "acceptance must not confirm operator's late-flushed step-2");
      assert.equal(afterAcceptAnchors[0]?.pendingDispatchedTurn?.matchIndex, 1);
      const afterAcceptIntent = readWorkflowIntentSnapshot(registry, binding, afterAcceptAnchors)!;
      assert.deepEqual(
        afterAcceptIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["step-0", "step-2"],
        "before workflow step-3 flushes, operator's step-2 must stay preserved",
      );
      appendFileSync(transcriptPath, agyUserLine(3, packet, now));
      capturedLifecycle?.onSettled?.("finished", true);
      packetStepId = "step-3";
      humanRepeatStepId = "step-2";
      expectedTranscript.push("Finished earlier turn", packet);
    } else if (mode === "queued-operator-ahead-split-flush-after-finish") {
      // Same split flush, except workflow's step-3 flushes AFTER finishTurn: acceptance and
      // finishTurn must both leave operator's step-2 alone and record pendingDispatchedTurn
      // with matchIndex === 1 so capture excludes step-3 once it flushes.
      appendFileSync(transcriptPath, agyAssistantLine(1, "Finished earlier turn", Date.now()));
      capturedLifecycle?.beforeStart?.({
        priorSameFingerprint: 1,
        priorStartOffset: firstOperatorBaseline.size,
        priorStartFileId: firstOperatorBaseline.fileId,
      });
      const now = Date.now();
      appendFileSync(transcriptPath, agyUserLine(2, packet, now));
      capturedLifecycle?.onSettled?.("accepted", true);
      capturedLifecycle?.onSettled?.("finished", true);
      appendFileSync(transcriptPath, agyUserLine(3, packet, now));
      packetStepId = "step-3";
      humanRepeatStepId = "step-2";
      expectedTranscript.push("Finished earlier turn", packet);
    } else if (mode === "queued-older-operator-outside-window") {
      // Earlier identical operator prompt (step-1) already flushed with NO recent otherSends entry.
      // Gemini still reports priorSameFingerprint: 1 with priorStartOffset before step-1.
      // Manager subtracts alreadyFlushed (1) -> matchIndex === 0, so workflow's step-2 is excluded
      // and both the older operator turn (step-1) and a later operator reply (step-3) stay.
      capturedLifecycle?.beforeStart?.({
        priorSameFingerprint: 1,
        priorStartOffset: firstOperatorBaseline.size,
        priorStartFileId: firstOperatorBaseline.fileId,
      });
      capturedLifecycle?.onSettled?.("accepted", true);
      capturedLifecycle?.onSettled?.("finished", true);
      const now = Date.now();
      appendFileSync(transcriptPath, agyUserLine(2, packet, now));
      appendFileSync(transcriptPath, agyUserLine(3, packet, now));
      packetStepId = "step-2";
      humanRepeatStepId = "step-3";
      expectedTranscript.push(packet, packet);
    } else if (mode === "queued-older-plus-buffered-operator-ahead") {
      // Older identical operator prompt (step-1, outside otherSends) already flushed, PLUS a
      // second identical operator prompt (step-2) queued ahead is still buffered when workflow
      // starts -> priorSameFingerprint: 2, alreadyFlushed: 1 -> matchIndex === 1 at boundary.offset.
      // Only workflow's step-3 is excluded; step-1, step-2, and later operator reply step-4 stay.
      capturedLifecycle?.beforeStart?.({
        priorSameFingerprint: 2,
        priorStartOffset: firstOperatorBaseline.size,
        priorStartFileId: firstOperatorBaseline.fileId,
      });
      const now = Date.now();
      appendFileSync(transcriptPath, agyUserLine(2, packet, now));
      capturedLifecycle?.onSettled?.("accepted", true);
      capturedLifecycle?.onSettled?.("finished", true);
      appendFileSync(transcriptPath, agyUserLine(3, packet, now));
      appendFileSync(transcriptPath, agyUserLine(4, packet, now));
      packetStepId = "step-3";
      humanRepeatStepId = "step-4";
      expectedTranscript.push(packet, packet, packet);
    } else if (mode === "queued-earlier-different-text-buffered") {
      // Earlier identical operator prompt (step-1) is already on disk, and an intervening operator
      // prompt with DIFFERENT text ("Also check the retry logs") finished ahead of workflow but
      // is still buffered -> matchIndex === 0 (delivery contested at enqueue, no deferred receipt).
      // Both the intervening different-text operator turn (step-2) and the workflow packet (step-3)
      // flush past the dispatch boundary; inspectSdkWorkflowTurn must ignore step-2's non-matching
      // text, confirm step-3, and preserve both step-1 and step-2 as operator turns.
      const differentText = "Also check the retry logs";
      capturedLifecycle?.beforeStart?.({
        priorSameFingerprint: 1,
        priorStartOffset: firstOperatorBaseline.size,
        priorStartFileId: firstOperatorBaseline.fileId,
      });
      const now = Date.now();
      appendFileSync(transcriptPath, agyUserLine(2, differentText, now));
      // Acceptance runs when only the different-text operator turn has flushed: must stay pending, not fail.
      capturedLifecycle?.onSettled?.("accepted", true);
      appendFileSync(transcriptPath, agyUserLine(3, packet, now));
      capturedLifecycle?.onSettled?.("finished", true);
      packetStepId = "step-3";
      humanRepeatStepId = "step-2";
      expectedTranscript.push(packet, differentText);
    } else if (mode === "queued-restart-between-accept-and-finish") {
      // Contested queued packet: agy positively accepts the turn
      // while USER_INPUT is still buffered, then the daemon restarts BEFORE finishTurn ever fires.
      // Because acceptance already persisted delivery_transcript_turn_pending, capture after
      // restart still excludes workflow's step-3 and preserves operator's identical step-2.
      appendFileSync(transcriptPath, agyAssistantLine(1, "Finished earlier turn", Date.now()));
      capturedLifecycle?.beforeStart?.({
        priorSameFingerprint: 1,
        priorStartOffset: firstOperatorBaseline.size,
        priorStartFileId: firstOperatorBaseline.fileId,
      });
      capturedLifecycle?.onSettled?.("accepted", true);
      // Daemon restarts here: finishTurn never runs. Both turns flush to disk in ACP FIFO order.
      const now = Date.now();
      appendFileSync(transcriptPath, agyUserLine(2, packet, now));
      appendFileSync(transcriptPath, agyUserLine(3, packet, now));
      packetStepId = "step-3";
      humanRepeatStepId = "step-2";
      expectedTranscript.push("Finished earlier turn", packet);
    } else if (mode === "queued-operator-ahead") {
      // Active turn finishes, then the operator's earlier queued turn runs and finishes FIRST.
      appendFileSync(transcriptPath, agyAssistantLine(1, "Finished earlier turn", Date.now()));
      appendFileSync(transcriptPath, agyUserLine(2, packet, Date.now()));
      // Now Gemini drains the workflow packet behind it (contested at enqueue). Acceptance fires
      // before USER_INPUT flushes; by finishTurn, 16 tool steps (>12 messages) have been appended
      // after step-3. Confirmation must still bind step-3.
      capturedLifecycle?.beforeStart?.();
      capturedLifecycle?.onSettled?.();
      const now = Date.now();
      appendFileSync(transcriptPath, agyUserLine(3, packet, now));
      for (let step = 4; step <= 19; step++) {
        appendFileSync(transcriptPath, agyAssistantLine(step, `Follow-up tool step ${step}`, now));
      }
      capturedLifecycle?.onSettled?.();
      packetStepId = "step-3";
      humanRepeatStepId = "step-2";
      expectedTranscript.push("Finished earlier turn", packet);
      for (let step = 4; step <= 19; step++) {
        expectedTranscript.push(`Follow-up tool step ${step}`);
      }
    } else if (mode === "queued") {
      // Active turn finishes with assistant output, then queued workflow packet lands, then operator repeats it.
      appendFileSync(transcriptPath, agyAssistantLine(1, "Finished earlier turn", Date.now()));
      capturedLifecycle?.beforeStart?.();
      appendFileSync(transcriptPath, agyUserLine(2, packet, Date.now()));
      capturedLifecycle?.onSettled?.();
      const liveSession = registry.getSession(sessionId)!;
      noteOtherSend({ key: noteKey, transcript: sessionMessages(liveSession) }, packet);
      appendFileSync(transcriptPath, agyUserLine(3, packet, Date.now()));
      packetStepId = "step-2";
      humanRepeatStepId = "step-3";
      expectedTranscript.push("Finished earlier turn", packet);
    } else if (mode === "started-delayed-flush") {
      // Flush in the same second (agy truncates created_at to whole seconds), then finishTurn settles it.
      appendFileSync(transcriptPath, agyUserLine(1, packet, Date.now()));
      capturedLifecycle?.onSettled?.();
      appendFileSync(transcriptPath, agyUserLine(2, packet, Date.now()));
      expectedTranscript.push(packet);
    } else {
      appendFileSync(transcriptPath, agyUserLine(2, packet, Date.now()));
      expectedTranscript.push(packet);
    }

    // Re-read anchors and clear caches to prove the attribution is durable in SQLite across restart.
    forgetDeliveryBindingState();
    const anchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
    assert.equal(anchors.length, 1);
    if (
      mode === "queued-delayed-flush-after-finish-operator-behind"
      || mode === "queued-delayed-flush-after-finish-operator-ahead"
      || mode === "queued-operator-ahead-split-flush-after-finish"
      || mode === "queued-older-operator-outside-window"
      || mode === "queued-older-plus-buffered-operator-ahead"
      || mode === "queued-restart-between-accept-and-finish"
    ) {
      assert.ok(anchors[0]?.pendingDispatchedTurn?.fileId, `${mode} must durably persist a file-bound pendingDispatchedTurn`);
    } else {
      assert.equal(anchors[0]?.turn?.id, packetStepId, `${mode} must durably confirm native turn ${packetStepId}`);
      assert.ok(anchors[0]?.turn?.fileId);
    }

    const intent = readWorkflowIntentSnapshot(registry, binding, anchors)!;
    const expectedDecisionIds = mode === "queued-older-operator-outside-window"
      ? ["step-0", "step-1", "step-3"]
      : mode === "queued-older-plus-buffered-operator-ahead"
        ? ["step-0", "step-1", "step-2", "step-4"]
        : mode === "queued-earlier-different-text-buffered"
          ? ["step-0", "step-1", "step-2"]
          : ["step-0", humanRepeatStepId];
    assert.deepEqual(
      intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      expectedDecisionIds,
      `${mode}: delivered workflow packet ${packetStepId} is stripped while opening ask and genuine human turns stay`,
    );
    const rawCapture = await readWorkflowContextRaw(registry, binding, [], anchors);
    if (mode === "queued-delayed-flush-large-turn") {
      // Both user turns fit comfortably inside the 80-turn / 180,000-byte evidence budget so
      // zero truncation occurs; proving step-2 was excluded by attribution (not age) and only
      // the operator's step-63 (with its distinct timestamp) survives.
      assert.equal(rawCapture.context.evidence.transcriptTruncated, false, `${mode}: fixture must not truncate by age`);
      assert.deepEqual(
        rawCapture.context.evidence.transcript.map((t) => t.content),
        expectedTranscript,
        `${mode}: evidence.transcript excludes ${packetStepId} and retains all 63 genuine turns`,
      );
      const matchingUserTurns = rawCapture.context.evidence.transcript.filter((t) => t.role === "user" && t.content === packet);
      assert.equal(matchingUserTurns.length, 1);
      assert.equal(
        matchingUserTurns[0]?.timestamp,
        expectedLargeTurnOperatorTs,
        `${mode}: surviving user turn must have the operator's distinct timestamp (step-63), not workflow step-2`,
      );
    } else {
      assert.deepEqual(
        rawCapture.context.evidence.transcript.map((t) => t.content),
        expectedTranscript,
        `${mode}: evidence.transcript excludes ${packetStepId} and retains genuine turns + human repeat`,
      );
    }

    // Replacing the transcript file with a new inode must not spend the old fileId-bound receipt.
    const backup = `${transcriptPath}.orig`;
    renameSync(transcriptPath, backup);
    writeFileSync(transcriptPath, readFileSync(backup));
    forgetDeliveryBindingState();
    const afterReplace = readWorkflowIntentSnapshot(registry, binding, anchors)!;
    assert.ok(
      afterReplace.decisions.some((d) => d.source.kind === "transcript" && d.source.id === packetStepId),
      `${mode}: a replaced transcript file cannot inherit an earlier file's durable turn receipt`,
    );
  }

  // Two back-to-back queued identical Gemini workflow packets bind in FIFO order to their own
  // native turns while preserving a third verbatim human repeat.
  {
    const db = openDb();
    const suffix = "prov-queued-fifo";
    const store = seededStore(suffix);
    const sessionId = `sdk:gemini-${suffix}`;
    const noteKey = `gemini-note-${suffix}`;
    const transcriptPath = join(home, `gemini-${suffix}.jsonl`);
    const baseTs = Date.now() - 10_000;
    writeFileSync(transcriptPath, agyUserLine(0, "Original ask", baseTs));

    const packet = "Workflow review failed (fifo). Fix the failing check.";
    replaceFixtureAddress(store, `binding-${suffix}`, {
      noteKey,
      sessionId,
      sessionAgent: "gemini",
      sessionName: suffix,
      sessionCwd: repo,
      sessionRepoRoot: repo,
    }, 3);
    const deliveries = [0, 1].map((idx) => {
      const del = store.prepareDelivery({
        id: `del-${suffix}-${idx}`,
        runId: `run-${suffix}`,
        submissionId: `submission-${suffix}`,
        kind: idx === 0 ? "persona_feedback" : "parked_repair_reminder",
        sessionId,
        noteKey,
        payload: packet,
        payloadSha256: idx === 0 ? "d".repeat(64) : "e".repeat(64),
      }).delivery;
      store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4 + idx);
      return del;
    });

    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repo] });
    const registry = new Registry();
    registry.registerSdkSession({
      id: sessionId,
      agent: "gemini",
      name: suffix,
      cwd: repo,
      gitRoot: repo,
      repoRoot: repo,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: noteKey,
      transcriptPath,
      modelId: null,
      pid: null,
    });
    const lifecycles: Array<import("../src/server/harness/types.ts").SdkTurnLifecycle | undefined> = [];
    const supervisor = {
      async send(
        _id: string,
        turn: { text: string; turnLifecycle?: import("../src/server/harness/types.ts").SdkTurnLifecycle },
        beforeSend?: () => string | null,
      ) {
        assert.equal(beforeSend?.(), null);
        assert.ok(turn.turnLifecycle?.beforeStart && turn.turnLifecycle?.onSettled);
        lifecycles.push(turn.turnLifecycle);
        return "queued" as const;
      },
    } as unknown as SdkSupervisor;
    const manager = new WorkflowManager(registry, store, {
      inject: runtimePromptInjector(supervisor),
    });
    for (const [idx, del] of deliveries.entries()) {
      const res = await manager.retryDelivery(del.id, {
        requestId: `send-${suffix}-${idx}`,
        expectedSessionId: sessionId,
        expectedNoteKey: noteKey,
      }, 10 + idx);
      assert.equal(res.ok && res.value.state, "delivered");
    }

    // No durable attribution before Gemini accepts either queued packet.
    assert.deepEqual(new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey), []);

    // Active turn finishes, then Gemini drains and accepts both queued packets in FIFO order
    // while their USER_INPUT writes are still buffered (flushing afterwards).
    const later = Date.now() + 1_000;
    appendFileSync(transcriptPath, agyAssistantLine(1, "Finished active turn", later));
    const snapBeforeFirst = sessionMessages(registry.getSession(sessionId)!)!.read.snapshot!(transcriptPath)!;
    lifecycles[0]?.beforeStart?.({
      priorSameFingerprint: 0,
      priorStartOffset: snapBeforeFirst.size,
      priorStartFileId: snapBeforeFirst.fileId,
    });
    lifecycles[0]?.onSettled?.("accepted", true);
    lifecycles[0]?.onSettled?.("finished", true);
    lifecycles[1]?.beforeStart?.({
      priorSameFingerprint: 1,
      priorStartOffset: snapBeforeFirst.size,
      priorStartFileId: snapBeforeFirst.fileId,
    });
    lifecycles[1]?.onSettled?.("accepted", true);
    lifecycles[1]?.onSettled?.("finished", true);

    const anchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
    assert.equal(anchors.length, 2);
    assert.ok(anchors.every((a) => a.pendingDispatchedTurn?.fileId));
    forgetInjections(sessionId);
    forgetDeliveryBindingState();

    appendFileSync(transcriptPath, agyUserLine(2, packet, later + 1_000));
    appendFileSync(transcriptPath, agyUserLine(3, packet, later + 2_000));
    appendFileSync(transcriptPath, agyUserLine(4, packet, later + 3_000));

    const binding = store.getBinding(`binding-${suffix}`)!;
    const intent = readWorkflowIntentSnapshot(registry, binding, anchors)!;
    assert.deepEqual(
      intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-0", "step-4"],
      "FIFO accepted pending bindings strip both queued packets (step-2, step-3) and keep the third human repeat (step-4)",
    );
    const rawCapture = await readWorkflowContextRaw(registry, binding, [], anchors);
    assert.deepEqual(
      rawCapture.context.evidence.transcript.map((t) => t.content),
      ["Original ask", "Finished active turn", packet],
    );
  }

  // Pre-dispatch daemon restart: an uncontested queued Gemini delivery that never ran (no
  // beforeStart/onSettled) must persist NO durable attribution so a subsequent identical operator
  // turn appended after restart WITHOUT noteOtherSend stays operator-authored in both live intent
  // and frozen capture.
  {
    const db = openDb();
    const suffix = "prov-queued-pre-dispatch-restart";
    const store = seededStore(suffix);
    const sessionId = `sdk:gemini-${suffix}`;
    const noteKey = `gemini-note-${suffix}`;
    const transcriptPath = join(home, `gemini-${suffix}.jsonl`);
    const baseTs = Date.now() - 10_000;
    writeFileSync(transcriptPath, agyUserLine(0, "Original ask", baseTs));

    const packet = "Workflow review failed (pre-dispatch restart). Fix the failing check.";
    replaceFixtureAddress(store, `binding-${suffix}`, {
      noteKey,
      sessionId,
      sessionAgent: "gemini",
      sessionName: suffix,
      sessionCwd: repo,
      sessionRepoRoot: repo,
    }, 3);
    const del = store.prepareDelivery({
      id: `del-${suffix}`,
      runId: `run-${suffix}`,
      submissionId: `submission-${suffix}`,
      kind: "persona_feedback",
      sessionId,
      noteKey,
      payload: packet,
      payloadSha256: "a".repeat(64),
    }).delivery;
    store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4);

    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repo] });
    const registry = new Registry();
    registry.registerSdkSession({
      id: sessionId,
      agent: "gemini",
      name: suffix,
      cwd: repo,
      gitRoot: repo,
      repoRoot: repo,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: noteKey,
      transcriptPath,
      modelId: null,
      pid: null,
    });
    const supervisor = {
      async send(
        _id: string,
        turn: { text: string; turnLifecycle?: import("../src/server/harness/types.ts").SdkTurnLifecycle },
        beforeSend?: () => string | null,
      ) {
        assert.equal(beforeSend?.(), null);
        assert.ok(turn.turnLifecycle?.beforeStart && turn.turnLifecycle?.onSettled);
        return "queued" as const;
      },
    } as unknown as SdkSupervisor;
    const manager = new WorkflowManager(registry, store, {
      inject: runtimePromptInjector(supervisor),
    });
    const res = await manager.retryDelivery(del.id, {
      requestId: `send-${suffix}`,
      expectedSessionId: sessionId,
      expectedNoteKey: noteKey,
    }, 10);
    assert.equal(res.ok && res.value.state, "delivered");

    // Daemon restarts BEFORE dispatch: no lifecycle callback ever ran, no noteOtherSend called.
    forgetInjections(sessionId);
    forgetDeliveryBindingState();
    const anchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
    assert.deepEqual(anchors, [], "queued delivery lost before dispatch must hold zero durable attribution");

    appendFileSync(transcriptPath, agyUserLine(1, packet, Date.now() + 1_000));
    const binding = store.getBinding(`binding-${suffix}`)!;
    const intent = readWorkflowIntentSnapshot(registry, binding, anchors)!;
    assert.deepEqual(
      intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-0", "step-1"],
      "pre-dispatch restart must keep the identical operator turn in live intent without noteOtherSend",
    );
    const rawCapture = await readWorkflowContextRaw(registry, binding, [], anchors);
    assert.deepEqual(
      rawCapture.context.evidence.transcript.map((t) => t.content),
      ["Original ask", packet],
      "pre-dispatch restart must keep the identical operator turn in frozen capture without noteOtherSend",
    );
  }

  // An uncontested queued Gemini delivery that Gemini rejects before accepting (delivered=false)
  // must leave zero durable attribution so a subsequent identical operator turn (without
  // noteOtherSend) is never dropped as workflow input.
  {
    const db = openDb();
    const suffix = "prov-queued-rejected";
    const store = seededStore(suffix);
    const sessionId = `sdk:gemini-${suffix}`;
    const noteKey = `gemini-note-${suffix}`;
    const transcriptPath = join(home, `gemini-${suffix}.jsonl`);
    const baseTs = Date.now() - 10_000;
    writeFileSync(transcriptPath, agyUserLine(0, "Original ask", baseTs));

    const packet = "Workflow review failed (rejected queued). Fix the failing check.";
    replaceFixtureAddress(store, `binding-${suffix}`, {
      noteKey,
      sessionId,
      sessionAgent: "gemini",
      sessionName: suffix,
      sessionCwd: repo,
      sessionRepoRoot: repo,
    }, 3);
    const del = store.prepareDelivery({
      id: `del-${suffix}`,
      runId: `run-${suffix}`,
      submissionId: `submission-${suffix}`,
      kind: "persona_feedback",
      sessionId,
      noteKey,
      payload: packet,
      payloadSha256: "f".repeat(64),
    }).delivery;
    store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4);

    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repo] });
    const registry = new Registry();
    registry.registerSdkSession({
      id: sessionId,
      agent: "gemini",
      name: suffix,
      cwd: repo,
      gitRoot: repo,
      repoRoot: repo,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: noteKey,
      transcriptPath,
      modelId: null,
      pid: null,
    });
    let capturedLifecycle: import("../src/server/harness/types.ts").SdkTurnLifecycle | undefined;
    const supervisor = {
      async send(
        _id: string,
        turn: { text: string; turnLifecycle?: import("../src/server/harness/types.ts").SdkTurnLifecycle },
        beforeSend?: () => string | null,
      ) {
        assert.equal(beforeSend?.(), null);
        assert.ok(turn.turnLifecycle?.beforeStart && turn.turnLifecycle?.onSettled, "Gemini must arm turnLifecycle");
        capturedLifecycle = turn.turnLifecycle;
        return "queued" as const;
      },
    } as unknown as SdkSupervisor;
    const manager = new WorkflowManager(registry, store, {
      inject: runtimePromptInjector(supervisor),
    });
    const res = await manager.retryDelivery(del.id, {
      requestId: `send-${suffix}`,
      expectedSessionId: sessionId,
      expectedNoteKey: noteKey,
    }, 10);
    assert.equal(res.ok && res.value.state, "delivered");
    assert.deepEqual(
      new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey),
      [],
      "queued delivery must not persist durable attribution before acceptance",
    );

    // Gemini rejects the queued turn before accepting it.
    capturedLifecycle?.beforeStart?.({ priorSameFingerprint: 0 });
    capturedLifecycle?.onSettled?.("finished", false);

    // Reload anchors without calling noteOtherSend and append an identical operator turn.
    forgetInjections(sessionId);
    forgetDeliveryBindingState();
    const later = Date.now() + 1_000;
    appendFileSync(transcriptPath, agyUserLine(1, packet, later));

    const anchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
    const binding = store.getBinding(`binding-${suffix}`)!;
    const intent = readWorkflowIntentSnapshot(registry, binding, anchors)!;
    assert.deepEqual(
      intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-0", "step-1"],
      "rejected queued receipt must keep identical operator turn without noteOtherSend",
    );
    const rawCapture = await readWorkflowContextRaw(registry, binding, [], anchors);
    assert.deepEqual(
      rawCapture.context.evidence.transcript.map((t) => t.content),
      ["Original ask", packet],
      "frozen capture must preserve the operator turn after a pre-accept queued rejection",
    );
  }

  // Recurring identical Gemini packets advance a verified file-bound cursor instead of rescanning
  // from firstOffset to EOF, so an oversized (>16 MiB) record later in the transcript neither
  // delays nor disables attribution of subsequent repeats.
  {
    const { rmSync } = await import("node:fs");
    const db = openDb();
    const suffix = "prov-recurring-cursor";
    const store = seededStore(suffix);
    const sessionId = `sdk:gemini-${suffix}`;
    const noteKey = `gemini-note-${suffix}`;
    const transcriptPath = join(home, `gemini-${suffix}.jsonl`);
    const baseTs = Date.now() - 10_000;
    writeFileSync(transcriptPath, agyUserLine(0, "Original ask", baseTs));

    const packet = "Workflow review failed (recurring cursor). Fix the failing check.";
    replaceFixtureAddress(store, `binding-${suffix}`, {
      noteKey,
      sessionId,
      sessionAgent: "gemini",
      sessionName: suffix,
      sessionCwd: repo,
      sessionRepoRoot: repo,
    }, 3);
    const deliveries = [0, 1, 2].map((idx) => {
      const del = store.prepareDelivery({
        id: `del-${suffix}-${idx}`,
        runId: `run-${suffix}`,
        submissionId: `submission-${suffix}`,
        kind: idx === 0 ? "persona_feedback" : idx === 1 ? "parked_repair_reminder" : "evidence_readiness",
        sessionId,
        noteKey,
        payload: packet,
        payloadSha256: String(idx + 1).repeat(64),
      }).delivery;
      store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4 + idx);
      return del;
    });

    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repo] });
    const registry = new Registry();
    registry.registerSdkSession({
      id: sessionId,
      agent: "gemini",
      name: suffix,
      cwd: repo,
      gitRoot: repo,
      repoRoot: repo,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: noteKey,
      transcriptPath,
      modelId: null,
      pid: null,
    });
    const lifecycles: Array<import("../src/server/harness/types.ts").SdkTurnLifecycle | undefined> = [];
    const supervisor = {
      async send(
        _id: string,
        turn: { text: string; turnLifecycle?: import("../src/server/harness/types.ts").SdkTurnLifecycle },
        beforeSend?: () => string | null,
      ) {
        assert.equal(beforeSend?.(), null);
        assert.ok(turn.turnLifecycle?.beforeStart && turn.turnLifecycle?.onSettled, "Gemini must arm turnLifecycle");
        lifecycles.push(turn.turnLifecycle);
        return "queued" as const;
      },
    } as unknown as SdkSupervisor;
    const manager = new WorkflowManager(registry, store, {
      inject: runtimePromptInjector(supervisor),
    });

    try {
      const initialSnap = sessionMessages(registry.getSession(sessionId)!)!.read.snapshot!(transcriptPath)!;

      // Packet #1: dispatches at initialSnap, flushes as step-1, and advances the verified cursor.
      const res0 = await manager.retryDelivery(deliveries[0]!.id, {
        requestId: `send-${suffix}-0`,
        expectedSessionId: sessionId,
        expectedNoteKey: noteKey,
      }, 10);
      assert.equal(res0.ok && res0.value.state, "delivered");
      lifecycles[0]?.beforeStart?.({
        priorSameFingerprint: 0,
        priorStartOffset: initialSnap.size,
        priorStartFileId: initialSnap.fileId,
      });
      const t1 = Date.now();
      appendFileSync(transcriptPath, agyUserLine(1, packet, t1));
      lifecycles[0]?.onSettled?.("accepted", true);
      lifecycles[0]?.onSettled?.("finished", true);

      // Operator sends identical text (step-2), followed by a 17 MiB oversized record (>MAX_SCAN_BYTES).
      appendFileSync(transcriptPath, agyUserLine(2, packet, t1));
      appendFileSync(transcriptPath, agyAssistantLine(3, "x".repeat(17 * 1024 * 1024), t1));

      // Packet #2: incremental scan from cursor finds operator's step-2 and stops before the 17 MiB record.
      const res1 = await manager.retryDelivery(deliveries[1]!.id, {
        requestId: `send-${suffix}-1`,
        expectedSessionId: sessionId,
        expectedNoteKey: noteKey,
      }, 11);
      assert.equal(res1.ok && res1.value.state, "delivered");
      lifecycles[1]?.beforeStart?.({
        priorSameFingerprint: 2,
        priorStartOffset: initialSnap.size,
        priorStartFileId: initialSnap.fileId,
      });
      const t2 = Date.now();
      appendFileSync(transcriptPath, agyUserLine(4, packet, t2));
      lifecycles[1]?.onSettled?.("accepted", true);
      lifecycles[1]?.onSettled?.("finished", true);

      // Packet #3: cursor already accounts for all 3 prior matches (step-1, step-2, step-4) -> O(1) fast path.
      const res2 = await manager.retryDelivery(deliveries[2]!.id, {
        requestId: `send-${suffix}-2`,
        expectedSessionId: sessionId,
        expectedNoteKey: noteKey,
      }, 12);
      assert.equal(res2.ok && res2.value.state, "delivered");
      lifecycles[2]?.beforeStart?.({
        priorSameFingerprint: 3,
        priorStartOffset: initialSnap.size,
        priorStartFileId: initialSnap.fileId,
      });
      const t3 = Date.now();
      appendFileSync(transcriptPath, agyUserLine(5, packet, t3));
      lifecycles[2]?.onSettled?.("accepted", true);
      lifecycles[2]?.onSettled?.("finished", true);

      // Trailing verbatim operator repeat stays operator-authored.
      appendFileSync(transcriptPath, agyUserLine(6, packet, t3));

      forgetInjections(sessionId);
      forgetDeliveryBindingState();
      const anchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
      assert.deepEqual(
        anchors.map((a) => a.turn?.id).sort(),
        ["step-1", "step-4", "step-5"],
        "all three recurring workflow packets must confirm their native turn ids past the oversized record",
      );
      const binding = store.getBinding(`binding-${suffix}`)!;
      const intent = readWorkflowIntentSnapshot(registry, binding, anchors)!;
      assert.deepEqual(
        intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["step-0", "step-2", "step-6"],
        "recurring cursor attribution strips step-1, step-4, step-5 while keeping opening ask and both operator repeats",
      );
    } finally {
      rmSync(transcriptPath, { force: true });
    }
  }

  // Oversized non-user record flushing AFTER workflow dispatch boundary and BEFORE workflow
  // USER_INPUT must preserve durable Gemini attribution (including contested queued sends),
  // while ambiguous/oversized USER_INPUT or cancelled/duplicate-key records must fail closed.
  {
    const { rmSync, statSync } = await import("node:fs");
    const { agyMessages } = await import("../src/server/harness/gemini/transcript.ts");
    const { clearResolvedPendingTurnCache, hydratePendingWorkflowTurnAnchors } = await import("../src/server/workflows/context.ts");
    const db = openDb();
    const packet = "Workflow review failed (oversized before packet). Fix the failing check.";
    const earlierDifferentText = "Earlier operator prompt with different text";

    // Sub-case A: 17 MiB PLANNER_RESPONSE (status DONE) flushes after workflow dispatch boundary
    // and before workflow USER_INPUT while an identical operator turn is queued behind workflow.
    {
      const suffix = "prov-oversized-before-nonuser";
      const store = seededStore(suffix);
      const sessionId = `sdk:gemini-${suffix}`;
      const noteKey = `gemini-note-${suffix}`;
      const transcriptPath = join(home, `gemini-${suffix}.jsonl`);
      const baseTs = Date.now() - 10_000;
      writeFileSync(transcriptPath, agyUserLine(0, "Original ask", baseTs) + agyUserLine(1, earlierDifferentText, baseTs + 1000));
      replaceFixtureAddress(store, `binding-${suffix}`, {
        noteKey,
        sessionId,
        sessionAgent: "gemini",
        sessionName: suffix,
        sessionCwd: repo,
        sessionRepoRoot: repo,
      }, 3);
      const del = store.prepareDelivery({
        id: `del-${suffix}`,
        runId: `run-${suffix}`,
        submissionId: `submission-${suffix}`,
        kind: "persona_feedback",
        sessionId,
        noteKey,
        payload: packet,
        payloadSha256: "7".repeat(64),
      }).delivery;
      store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4);

      setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repo] });
      const registry = new Registry();
      registry.registerSdkSession({
        id: sessionId,
        agent: "gemini",
        name: suffix,
        cwd: repo,
        gitRoot: repo,
        repoRoot: repo,
      });
      registry.applyDriverEvent(sessionId, {
        kind: "bound",
        agentSessionId: noteKey,
        transcriptPath,
        modelId: null,
        pid: null,
      });
      let capturedLifecycle: import("../src/server/harness/types.ts").SdkTurnLifecycle | undefined;
      const supervisor = {
        async send(
          _id: string,
          turn: { text: string; turnLifecycle?: import("../src/server/harness/types.ts").SdkTurnLifecycle },
          beforeSend?: () => string | null,
        ) {
          assert.equal(beforeSend?.(), null);
          capturedLifecycle = turn.turnLifecycle;
          return "queued" as const;
        },
      } as unknown as SdkSupervisor;
      const manager = new WorkflowManager(registry, store, {
        inject: runtimePromptInjector(supervisor),
      });
      try {
        const res = await manager.retryDelivery(del.id, {
          requestId: `send-${suffix}`,
          expectedSessionId: sessionId,
          expectedNoteKey: noteKey,
        }, 10);
        assert.equal(res.ok && res.value.state, "delivered");
        // Identical operator send queued behind workflow contests the enqueue window.
        noteOtherSend({ key: noteKey, transcript: sessionMessages(registry.getSession(sessionId)!) }, packet);

        // Workflow dispatches -> boundary recorded BEFORE earlier turn's 17 MiB PLANNER_RESPONSE flushes.
        capturedLifecycle?.beforeStart?.({ priorSameFingerprint: 0 });
        const now = Date.now();
        appendFileSync(transcriptPath, agyAssistantLine(2, "x".repeat(17 * 1024 * 1024), now));
        // Acceptance fires while workflow USER_INPUT is still buffered behind the 17 MiB record.
        // Synchronous settlement must NOT synchronously scan the 17 MiB line; it must persist the
        // accepted dispatch anchor immediately and yield/defer inspection cooperatively.
        let syncOversizedScans = 0;
        const origSyncSkip = agyMessages.skipNonUserOversizedRecord;
        agyMessages.skipNonUserOversizedRecord = (...args) => {
          syncOversizedScans += 1;
          return origSyncSkip!(...args);
        };
        try {
          capturedLifecycle?.onSettled?.("accepted", true);
          assert.equal(syncOversizedScans, 0, "onSettled(accepted) must not synchronously scan a 17 MiB oversized record");
        } finally {
          agyMessages.skipNonUserOversizedRecord = origSyncSkip;
        }
        const afterAccept = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
        assert.equal(afterAccept.length, 1);
        assert.ok(
          afterAccept[0]?.pendingDispatchedTurn?.fileId,
          "accepted packet behind provably non-user oversized record must persist pendingDispatchedTurn immediately",
        );

        // Workflow USER_INPUT flushes after the 17 MiB record, then turn finishes.
        appendFileSync(transcriptPath, agyUserLine(3, packet, now));
        agyMessages.skipNonUserOversizedRecord = (...args) => {
          syncOversizedScans += 1;
          return origSyncSkip!(...args);
        };
        try {
          capturedLifecycle?.onSettled?.("finished", true);
          assert.equal(syncOversizedScans, 0, "onSettled(finished) must not synchronously scan a 17 MiB oversized record");
        } finally {
          agyMessages.skipNonUserOversizedRecord = origSyncSkip;
        }

        // Wait for cooperative async settlement (yielding every 64 KiB inside the 17 MiB line) to confirm step-3.
        let anchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
        for (let tick = 0; tick < 2000 && !anchors[0]?.turn?.id; tick++) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          anchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
        }
        assert.equal(anchors[0]?.turn?.id, "step-3", "cooperative async settlement behind 17 MiB PLANNER_RESPONSE must confirm step-3");

        // Operator's identical queued turn runs next and flushes as step-4.
        appendFileSync(transcriptPath, agyUserLine(4, packet, now));

        // Verify pending-only path (simulating restart with ONLY persisted `afterAccept` before the 17 MiB record):
        // 1) First cold synchronous live intent must NEVER synchronously scan the 17 MiB line AND
        //    must NOT project the unresolved workflow packet (step-3) as a live operator decision.
        // 2) Enforcing the async byte ceiling inside oversized-record scans caps the verifier at
        //    `cursor + remainingBytes`, stops with unresolved attribution when the record's newline
        //    lies beyond it, and caches the terminal miss so later reads never repeat the scan.
        // 3) Frozen capture awaits cooperative async resolution against its pinned prefix and excludes step-3.
        // 4) After cooperative hydration, synchronous live intent hits cache with 0 sync scans and excludes step-3.
        clearResolvedPendingTurnCache();
        forgetInjections(sessionId);
        forgetDeliveryBindingState();
        const binding = store.getBinding(`binding-${suffix}`)!;
        let pendingSyncOversizedScans = 0;
        agyMessages.skipNonUserOversizedRecord = (...args) => {
          pendingSyncOversizedScans += 1;
          return origSyncSkip!(...args);
        };
        try {
          const coldPendingIntent = readWorkflowIntentSnapshot(registry, binding, afterAccept)!;
          assert.equal(pendingSyncOversizedScans, 0, "sync live intent must not synchronously scan 17 MiB record for pending anchor");
          assert.deepEqual(
            coldPendingIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
            ["step-0", "step-1"],
            "cold sync live intent before hydration completes must not project unresolved workflow step-3 as an operator decision",
          );

          // Async byte-ceiling check inside oversized-record scan: 16.5 MiB ceiling (>16 MiB page
          // threshold so skipNonUserOversizedRecordAsync runs, <17 MiB record so newline lies beyond it).
          clearResolvedPendingTurnCache();
          const tightBudget = Math.floor(16.5 * 1024 * 1024);
          const pendingOffset = afterAccept[0]!.pendingDispatchedTurn!.offset;
          const fileSize = statSync(transcriptPath).size;
          assert.ok(pendingOffset + tightBudget < fileSize, "17 MiB record newline must lie beyond tightBudget");
          const asyncVerifierCalls: Array<{ start: number; size: number }> = [];
          const origAsyncSkip = agyMessages.skipNonUserOversizedRecordAsync;
          agyMessages.skipNonUserOversizedRecordAsync = async (src, start, size, shouldAbort) => {
            asyncVerifierCalls.push({ start, size });
            return origAsyncSkip!(src, start, size, shouldAbort);
          };
          try {
            await hydratePendingWorkflowTurnAnchors(registry.getSession(sessionId)!, afterAccept, { maxBytes: tightBudget });
            assert.equal(asyncVerifierCalls.length, 1, "tight ceiling must invoke oversized verifier once");
            assert.ok(
              asyncVerifierCalls[0]!.size <= pendingOffset + tightBudget && asyncVerifierCalls[0]!.size < fileSize,
              `oversized verifier must be capped at remaining byte ceiling (${asyncVerifierCalls[0]!.size} vs ${pendingOffset + tightBudget} < ${fileSize})`,
            );
            // Subsequent live intent and frozen capture calls hit cached budget_exceeded (never
            // repeating the scan) AND preserve unknown authorship (`originUnresolved` / `nonOperator`)
            // so the workflow packet never surfaces as operator input in either projection.
            const afterCeilingIntent = readWorkflowIntentSnapshot(registry, binding, afterAccept)!;
            assert.deepEqual(
              afterCeilingIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
              ["step-0", "step-1"],
              "after async ceiling is exceeded, live intent must keep post-minTs candidates unresolved rather than surfacing workflow step-3 as operator input",
            );
            const ceilingCapture = await readWorkflowContextRaw(registry, binding, [], afterAccept);
            assert.deepEqual(
              ceilingCapture.context.humanDecisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
              ["step-0", "step-1"],
              "after async ceiling is exceeded, frozen capture humanDecisions must not project unresolved workflow step-3 as operator input",
            );
            const ceilingPacketTurns = ceilingCapture.context.evidence.transcript.filter(
              (t) => t.role === "user" && t.content === packet,
            );
            assert.ok(ceilingPacketTurns.length > 0 && ceilingPacketTurns.every((t) => t.nonOperator === true),
              "after async ceiling is exceeded, frozen evidence.transcript must mark unresolved packet candidates nonOperator=true",
            );
            await hydratePendingWorkflowTurnAnchors(registry.getSession(sessionId)!, afterAccept, { maxBytes: tightBudget });
            assert.equal(asyncVerifierCalls.length, 1, "later live intent, capture, and hydration reads must not repeat a scan that exceeded the byte ceiling");
          } finally {
            agyMessages.skipNonUserOversizedRecordAsync = origAsyncSkip;
          }

          clearResolvedPendingTurnCache();
          const pendingCapture = await readWorkflowContextRaw(registry, binding, [], afterAccept);
          assert.equal(pendingSyncOversizedScans, 0, "frozen capture must resolve pending anchor cooperatively without sync 17 MiB scan");
          const pendingPacketTurns = pendingCapture.context.evidence.transcript.filter((t) => t.role === "user" && t.content === packet);
          assert.equal(
            pendingPacketTurns.length,
            1,
            "frozen capture with only pending anchor must exclude step-3 and retain operator repeat step-4",
          );
          assert.equal(
            pendingPacketTurns[0]?.nonOperator,
            undefined,
            "once resolved within budget, surviving operator repeat step-4 must stay operator-authored",
          );
          clearResolvedPendingTurnCache();
          await hydratePendingWorkflowTurnAnchors(registry.getSession(sessionId)!, afterAccept);
          assert.equal(pendingSyncOversizedScans, 0, "cooperative hydration must not invoke sync oversized scanner");
          const hydratedIntent = readWorkflowIntentSnapshot(registry, binding, afterAccept)!;
          assert.deepEqual(
            hydratedIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
            ["step-0", "step-1", "step-4"],
            "live intent after cooperative pending hydration must exclude step-3 and keep step-4",
          );
        } finally {
          agyMessages.skipNonUserOversizedRecord = origSyncSkip;
        }

        const intent = readWorkflowIntentSnapshot(registry, binding, anchors)!;
        assert.deepEqual(
          intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          ["step-0", "step-1", "step-4"],
          "live intent must exclude step-3 while preserving opening ask, earlier operator turn, and queued operator repeat",
        );
        const rawCapture = await readWorkflowContextRaw(registry, binding, [], anchors);
        assert.ok(
          rawCapture.context.evidence.transcript.some((t) => t.role === "user" && t.content === packet),
          "frozen capture must keep the operator repeat step-4",
        );
        assert.equal(
          rawCapture.context.evidence.transcript.filter((t) => t.role === "user" && t.content === packet).length,
          1,
          "frozen capture must exclude workflow step-3",
        );
      } finally {
        await manager.stop();
        rmSync(transcriptPath, { force: true });
      }
    }

    // Sub-case B: 17 MiB oversized USER_INPUT record (and duplicate-key / CANCELLED records)
    // MUST fail closed and never be skipped.
    {
      const suffix = "prov-oversized-before-user-failclosed";
      const store = seededStore(suffix);
      const sessionId = `sdk:gemini-${suffix}`;
      const noteKey = `gemini-note-${suffix}`;
      const transcriptPath = join(home, `gemini-${suffix}.jsonl`);
      const baseTs = Date.now() - 10_000;
      writeFileSync(transcriptPath, agyUserLine(0, "Original ask", baseTs));
      replaceFixtureAddress(store, `binding-${suffix}`, {
        noteKey,
        sessionId,
        sessionAgent: "gemini",
        sessionName: suffix,
        sessionCwd: repo,
        sessionRepoRoot: repo,
      }, 3);
      const del = store.prepareDelivery({
        id: `del-${suffix}`,
        runId: `run-${suffix}`,
        submissionId: `submission-${suffix}`,
        kind: "persona_feedback",
        sessionId,
        noteKey,
        payload: packet,
        payloadSha256: "8".repeat(64),
      }).delivery;
      store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4);

      const registry = new Registry();
      registry.registerSdkSession({
        id: sessionId,
        agent: "gemini",
        name: suffix,
        cwd: repo,
        gitRoot: repo,
        repoRoot: repo,
      });
      registry.applyDriverEvent(sessionId, {
        kind: "bound",
        agentSessionId: noteKey,
        transcriptPath,
        modelId: null,
        pid: null,
      });
      let capturedLifecycle: import("../src/server/harness/types.ts").SdkTurnLifecycle | undefined;
      const supervisor = {
        async send(
          _id: string,
          turn: { text: string; turnLifecycle?: import("../src/server/harness/types.ts").SdkTurnLifecycle },
          beforeSend?: () => string | null,
        ) {
          assert.equal(beforeSend?.(), null);
          capturedLifecycle = turn.turnLifecycle;
          return "queued" as const;
        },
      } as unknown as SdkSupervisor;
      const manager = new WorkflowManager(registry, store, {
        inject: runtimePromptInjector(supervisor),
      });
      const dupPath = join(home, `gemini-${suffix}-dup.jsonl`);
      const cancelPath = join(home, `gemini-${suffix}-cancel.jsonl`);
      const malformedPath = join(home, `gemini-${suffix}-malformed.jsonl`);
      const incompletePath = join(home, `gemini-${suffix}-incomplete.jsonl`);
      const rawTabPath = join(home, `gemini-${suffix}-rawtab.jsonl`);
      const badUnicodePath = join(home, `gemini-${suffix}-badunicode.jsonl`);
      const splitBadUnicodePath = join(home, `gemini-${suffix}-split-badunicode.jsonl`);
      const splitGoodUnicodePath = join(home, `gemini-${suffix}-split-goodunicode.jsonl`);
      try {
        const res = await manager.retryDelivery(del.id, {
          requestId: `send-${suffix}`,
          expectedSessionId: sessionId,
          expectedNoteKey: noteKey,
        }, 10);
        assert.equal(res.ok && res.value.state, "delivered");
        capturedLifecycle?.beforeStart?.({ priorSameFingerprint: 0 });
        const now = Date.now();
        // Oversized USER_INPUT (>16 MiB) cannot be skipped safely: both async settlement and
        // capture-time resolution must fail closed without attributing any turn.
        appendFileSync(transcriptPath, agyUserLine(1, "u".repeat(17 * 1024 * 1024), now));
        capturedLifecycle?.onSettled?.("accepted", true);
        appendFileSync(transcriptPath, agyUserLine(2, packet, now));
        capturedLifecycle?.onSettled?.("finished", true);
        await manager.stop();
        const anchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
        assert.equal(anchors[0]?.turn, undefined, "oversized USER_INPUT must never confirm a turn id");
        clearResolvedPendingTurnCache();
        forgetInjections(sessionId);
        forgetDeliveryBindingState();
        const binding = store.getBinding(`binding-${suffix}`)!;
        // Cold sync live intent before hydration completes must not synchronously scan 17 MiB or
        // project an unverified post-minTs turn; cooperative hydration and frozen capture then
        // verify the 17 MiB record is USER_INPUT and fail closed without stripping step-2.
        const coldIntent = readWorkflowIntentSnapshot(registry, binding, anchors)!;
        assert.deepEqual(
          coldIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          ["step-0"],
          "cold sync live intent before hydration completes must defer unverified post-minTs candidate",
        );
        await hydratePendingWorkflowTurnAnchors(registry.getSession(sessionId)!, anchors);
        const intent = readWorkflowIntentSnapshot(registry, binding, anchors)!;
        assert.deepEqual(
          intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          ["step-0"],
          "blocked resolution behind oversized USER_INPUT must keep workflow packet step-2 out of operator decisions",
        );
        const failClosedCapture = await readWorkflowContextRaw(registry, binding, [], anchors);
        const retainedPackets = failClosedCapture.context.evidence.transcript.filter(
          (t) => t.role === "user" && t.content === packet,
        );
        assert.equal(
          retainedPackets.length,
          1,
          "frozen capture behind oversized USER_INPUT must retain visible step-2 in transcript evidence",
        );
        assert.equal(
          retainedPackets[0]?.nonOperator,
          true,
          "frozen capture behind oversized USER_INPUT must mark step-2 nonOperator=true rather than crediting it to the operator",
        );
        assert.deepEqual(
          failClosedCapture.context.humanDecisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          ["step-0"],
          "frozen capture behind oversized USER_INPUT must keep step-2 out of humanDecisions",
        );

        // Direct verifier checks (sync & async): duplicate `"type":"USER_INPUT"`, CANCELLED,
        // malformed nested JSON, and missing terminating newline must all fail closed.
        writeFileSync(
          dupPath,
          `{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","content":"${"x".repeat(1024)}","type":"USER_INPUT"}\n`,
        );
        assert.equal(
          agyMessages.skipNonUserOversizedRecord?.(dupPath, 0, statSync(dupPath).size),
          null,
          "duplicate trailing type=USER_INPUT must fail closed",
        );
        assert.equal(
          await agyMessages.skipNonUserOversizedRecordAsync?.(dupPath, 0, statSync(dupPath).size),
          null,
          "async duplicate trailing type=USER_INPUT must fail closed",
        );
        writeFileSync(
          cancelPath,
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "CANCELLED", content: "x".repeat(1024) }) + "\n",
        );
        assert.equal(
          agyMessages.skipNonUserOversizedRecord?.(cancelPath, 0, statSync(cancelPath).size),
          null,
          "cancelled PLANNER_RESPONSE (which emits a user interrupt turn) must fail closed",
        );
        assert.equal(
          await agyMessages.skipNonUserOversizedRecordAsync?.(cancelPath, 0, statSync(cancelPath).size),
          null,
          "async cancelled PLANNER_RESPONSE must fail closed",
        );
        writeFileSync(
          malformedPath,
          `{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{invalid}],"content":"${"x".repeat(1024)}"}\n`,
        );
        assert.equal(
          agyMessages.skipNonUserOversizedRecord?.(malformedPath, 0, statSync(malformedPath).size),
          null,
          "assistant-shaped record with invalid nested JSON must fail closed",
        );
        assert.equal(
          await agyMessages.skipNonUserOversizedRecordAsync?.(malformedPath, 0, statSync(malformedPath).size),
          null,
          "async assistant-shaped record with invalid nested JSON must fail closed",
        );
        writeFileSync(
          incompletePath,
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "x".repeat(1024) }),
        );
        assert.equal(
          agyMessages.skipNonUserOversizedRecord?.(incompletePath, 0, statSync(incompletePath).size),
          null,
          "valid-looking record missing its terminating newline must fail closed",
        );
        assert.equal(
          await agyMessages.skipNonUserOversizedRecordAsync?.(incompletePath, 0, statSync(incompletePath).size),
          null,
          "async valid-looking record missing its terminating newline must fail closed",
        );
        // Raw control byte (literal tab 0x09) inside skipped string value must fail closed.
        writeFileSync(
          rawTabPath,
          `{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","content":"hello\tworld"}\n`,
        );
        assert.equal(
          agyMessages.skipNonUserOversizedRecord?.(rawTabPath, 0, statSync(rawTabPath).size),
          null,
          "sync verifier must reject raw control byte (tab) inside skipped string",
        );
        assert.equal(
          await agyMessages.skipNonUserOversizedRecordAsync?.(rawTabPath, 0, statSync(rawTabPath).size),
          null,
          "async verifier must reject raw control byte (tab) inside skipped string",
        );
        // Invalid Unicode escape inside skipped string must fail closed.
        writeFileSync(
          badUnicodePath,
          `{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","content":"bad \\u12ZZ escape"}\n`,
        );
        assert.equal(
          agyMessages.skipNonUserOversizedRecord?.(badUnicodePath, 0, statSync(badUnicodePath).size),
          null,
          "sync verifier must reject invalid unicode escape inside skipped string",
        );
        assert.equal(
          await agyMessages.skipNonUserOversizedRecordAsync?.(badUnicodePath, 0, statSync(badUnicodePath).size),
          null,
          "async verifier must reject invalid unicode escape inside skipped string",
        );
        // Invalid and valid Unicode escapes straddling the 64 KiB (65,536-byte) chunk boundary.
        const chunkPrefix = `{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","content":"`;
        const padToBoundary = "a".repeat(65_536 - chunkPrefix.length - 4); // places `\u12` at bytes 65532..65535
        writeFileSync(splitBadUnicodePath, `${chunkPrefix}${padToBoundary}\\u12ZZ"}\n`);
        assert.equal(
          agyMessages.skipNonUserOversizedRecord?.(splitBadUnicodePath, 0, statSync(splitBadUnicodePath).size),
          null,
          "sync verifier must reject invalid unicode escape split across 64 KiB chunk boundary",
        );
        assert.equal(
          await agyMessages.skipNonUserOversizedRecordAsync?.(splitBadUnicodePath, 0, statSync(splitBadUnicodePath).size),
          null,
          "async verifier must reject invalid unicode escape split across 64 KiB chunk boundary",
        );
        writeFileSync(splitGoodUnicodePath, `${chunkPrefix}${padToBoundary}\\u0041"}\n`);
        const goodSize = statSync(splitGoodUnicodePath).size;
        assert.equal(
          agyMessages.skipNonUserOversizedRecord?.(splitGoodUnicodePath, 0, goodSize),
          goodSize,
          "sync verifier must accept valid unicode escape split across 64 KiB chunk boundary",
        );
        assert.equal(
          await agyMessages.skipNonUserOversizedRecordAsync?.(splitGoodUnicodePath, 0, goodSize),
          goodSize,
          "async verifier must accept valid unicode escape split across 64 KiB chunk boundary",
        );
      } finally {
        await manager.stop();
        rmSync(transcriptPath, { force: true });
        rmSync(dupPath, { force: true });
        rmSync(cancelPath, { force: true });
        rmSync(malformedPath, { force: true });
        rmSync(incompletePath, { force: true });
        rmSync(rawTabPath, { force: true });
        rmSync(badUnicodePath, { force: true });
        rmSync(splitBadUnicodePath, { force: true });
        rmSync(splitGoodUnicodePath, { force: true });
      }
    }
  }

  // Cold/evicted cursor with >2.5 MiB (6+ pages) of history before the earlier identical operator
  // turn: synchronous beforeStart stops at the bounded page/byte budget, immediately persists a
  // file-bound pending anchor at acceptance (safe across restart), and cooperative async catch-up
  // upgrades it to a confirmed native turn id without blocking dispatch.
  {
    const { rmSync } = await import("node:fs");
    const db = openDb();
    const suffix = "prov-cold-cursor-bounded-dispatch";
    const store = seededStore(suffix);
    const sessionId = `sdk:gemini-${suffix}`;
    const noteKey = `gemini-note-${suffix}`;
    const transcriptPath = join(home, `gemini-${suffix}.jsonl`);
    const baseTs = Date.now() - 60_000;
    writeFileSync(transcriptPath, agyUserLine(0, "Original ask", baseTs));

    const packet = "Workflow review failed (cold cursor). Fix the failing check.";
    replaceFixtureAddress(store, `binding-${suffix}`, {
      noteKey,
      sessionId,
      sessionAgent: "gemini",
      sessionName: suffix,
      sessionCwd: repo,
      sessionRepoRoot: repo,
    }, 3);
    const del = store.prepareDelivery({
      id: `del-${suffix}`,
      runId: `run-${suffix}`,
      submissionId: `submission-${suffix}`,
      kind: "persona_feedback",
      sessionId,
      noteKey,
      payload: packet,
      payloadSha256: "9".repeat(64),
    }).delivery;
    store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4);

    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repo] });
    const registry = new Registry();
    registry.registerSdkSession({
      id: sessionId,
      agent: "gemini",
      name: suffix,
      cwd: repo,
      gitRoot: repo,
      repoRoot: repo,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: noteKey,
      transcriptPath,
      modelId: null,
      pid: null,
    });
    let capturedLifecycle: import("../src/server/harness/types.ts").SdkTurnLifecycle | undefined;
    const supervisor = {
      async send(
        _id: string,
        turn: { text: string; turnLifecycle?: import("../src/server/harness/types.ts").SdkTurnLifecycle },
        beforeSend?: () => string | null,
      ) {
        assert.equal(beforeSend?.(), null);
        capturedLifecycle = turn.turnLifecycle;
        return "queued" as const;
      },
    } as unknown as SdkSupervisor;
    const manager = new WorkflowManager(registry, store, {
      inject: runtimePromptInjector(supervisor),
    });

    try {
      const priorSnap = sessionMessages(registry.getSession(sessionId)!)!.read.snapshot!(transcriptPath)!;

      // Append ~2.7 MiB of earlier conversation (60 x ~46 KiB assistant turns) BEFORE the earlier
      // identical operator turn flushes near the end (well outside the 2-page / 1 MiB sync budget).
      const filler = "a".repeat(46 * 1024);
      let step = 1;
      for (let i = 0; i < 60; i++) {
        appendFileSync(transcriptPath, agyAssistantLine(step, `${i}:${filler}`, baseTs + step * 100));
        step += 1;
      }
      const earlierOperatorStep = step;
      appendFileSync(transcriptPath, agyUserLine(earlierOperatorStep, packet, baseTs + step * 100));
      step += 1;
      const boundarySnap = sessionMessages(registry.getSession(sessionId)!)!.read.snapshot!(transcriptPath)!;
      assert.ok(boundarySnap.size > 2.5 * 1024 * 1024, "fixture must exceed the 1 MiB synchronous dispatch budget");

      const res = await manager.retryDelivery(del.id, {
        requestId: `send-${suffix}`,
        expectedSessionId: sessionId,
        expectedNoteKey: noteKey,
      }, 10);
      assert.equal(res.ok && res.value.state, "delivered");

      // Cold cursor (operator-only prior send): observe exact byte ranges read synchronously
      // during beforeStart and prove synchronous reads stay strictly within the 1 MiB budget.
      const { agyMessages } = await import("../src/server/harness/gemini/transcript.ts");
      const syncDispatchReads: Array<{ start: number; end: number; viewSize: number }> = [];
      const origAfter = agyMessages.after;
      agyMessages.after = (source, afterOffset, wantTurns, requireReadable) => {
        const page = origAfter(source, afterOffset, wantTurns, requireReadable);
        const viewSize = typeof source === "string" ? boundarySnap.size : source.size;
        syncDispatchReads.push({ start: page.start, end: page.end, viewSize });
        return page;
      };
      try {
        capturedLifecycle?.beforeStart?.({
          priorSameFingerprint: 1,
          priorStartOffset: priorSnap.size,
          priorStartFileId: priorSnap.fileId,
        });
      } finally {
        agyMessages.after = origAfter;
      }
      assert.ok(syncDispatchReads.length > 0 && syncDispatchReads.length <= 2, "beforeStart must bound synchronous page reads");
      const maxSyncReadEnd = Math.max(...syncDispatchReads.map((r) => r.end));
      const maxSyncViewSize = Math.max(...syncDispatchReads.map((r) => r.viewSize));
      assert.ok(
        maxSyncReadEnd - priorSnap.size <= 1024 * 1024 && maxSyncViewSize - priorSnap.size <= 1024 * 1024,
        `synchronous beforeStart reads must stay within 1 MiB budget (read span=${maxSyncReadEnd - priorSnap.size}, view span=${maxSyncViewSize - priorSnap.size})`,
      );
      capturedLifecycle?.onSettled?.("accepted", true);

      // Immediately after acceptance (before async catch-up yields), pendingDispatchedTurn is
      // already durable at the partial cursor offset strictly before boundarySnap.size.
      const immediateAnchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
      assert.equal(immediateAnchors.length, 1);
      assert.ok(immediateAnchors[0]?.pendingDispatchedTurn, "must persist pending anchor immediately at acceptance");
      assert.ok(
        immediateAnchors[0]!.pendingDispatchedTurn!.offset < boundarySnap.size,
        "synchronous beforeStart must stop at bounded budget instead of scanning all 2.7 MiB",
      );

      // Append workflow's USER_INPUT first and prove BOTH:
      // 1) Synchronous live intent on ONLY the persisted partial-cursor pending anchor stays strictly <=1 MiB.
      // 2) Frozen capture and cooperative hydration resolve across the 1.7 MiB gap and strip workflowStep.
      const { clearResolvedPendingTurnCache, hydratePendingWorkflowTurnAnchors } = await import("../src/server/workflows/context.ts");
      const workflowStep = step;
      step += 1;
      const trailingOperatorStep = step;
      const now = Date.now();
      appendFileSync(transcriptPath, agyUserLine(workflowStep, packet, now));

      clearResolvedPendingTurnCache();
      forgetInjections(sessionId);
      forgetDeliveryBindingState();
      const binding = store.getBinding(`binding-${suffix}`)!;
      const pendingOffset = immediateAnchors[0]!.pendingDispatchedTurn!.offset;
      const syncPendingReads: Array<{ start: number; end: number; viewSize: number }> = [];
      let coldPendingIntent: ReturnType<typeof readWorkflowIntentSnapshot>;
      agyMessages.after = (source, afterOffset, wantTurns, requireReadable) => {
        const page = origAfter(source, afterOffset, wantTurns, requireReadable);
        const viewSize = typeof source === "string" ? boundarySnap.size : source.size;
        syncPendingReads.push({ start: page.start, end: page.end, viewSize });
        return page;
      };
      try {
        coldPendingIntent = readWorkflowIntentSnapshot(registry, binding, immediateAnchors);
      } finally {
        agyMessages.after = origAfter;
      }
      assert.ok(syncPendingReads.length > 0 && syncPendingReads.length <= 2, "sync live intent pending walk must bound page reads");
      const maxPendingView = Math.max(...syncPendingReads.map((r) => r.viewSize));
      assert.ok(
        maxPendingView - pendingOffset <= 1024 * 1024,
        `sync live intent pending walk must stay within 1 MiB budget (span=${maxPendingView - pendingOffset})`,
      );
      assert.deepEqual(
        coldPendingIntent!.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["step-0", `step-${earlierOperatorStep}`],
        "first cold live intent read before hydration completes must keep earlier operator turn and never project unresolved workflowStep as an operator decision",
      );

      // Frozen capture cooperatively resolves the pending anchor against its pinned prefix and excludes workflowStep.
      clearResolvedPendingTurnCache();
      const pendingCapture = await readWorkflowContextRaw(registry, binding, [], immediateAnchors);
      assert.equal(
        pendingCapture.context.evidence.transcript.filter((t) => t.role === "user" && t.content === packet).length,
        1,
        "frozen capture with only partial-cursor pending anchor must strip workflow turn and keep earlier operator turn",
      );

      // Cooperative hydration populates cache so synchronous live intent resolves accurately without blocking.
      clearResolvedPendingTurnCache();
      await hydratePendingWorkflowTurnAnchors(registry.getSession(sessionId)!, immediateAnchors);
      const intentFromPending = readWorkflowIntentSnapshot(registry, binding, immediateAnchors)!;
      assert.deepEqual(
        intentFromPending.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["step-0", `step-${earlierOperatorStep}`],
        "hydrated partial-cursor pending anchor must strip workflow turn while keeping earlier operator turn",
      );

      // Finish the turn and let cooperative async catch-up upgrade the delivery to a confirmed native turn id.
      capturedLifecycle?.onSettled?.("finished", true);
      let confirmedAnchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
      for (let tick = 0; tick < 50 && !confirmedAnchors[0]?.turn?.id; tick++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        confirmedAnchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
      }
      assert.equal(
        confirmedAnchors[0]?.turn?.id,
        `step-${workflowStep}`,
        "cooperative async catch-up must confirm the exact native workflow turn id past the 2.7 MiB gap",
      );

      // Append trailing verbatim operator repeat and assert both operator turns stay while workflow is excluded.
      appendFileSync(transcriptPath, agyUserLine(trailingOperatorStep, packet, now));
      forgetInjections(sessionId);
      forgetDeliveryBindingState();
      const finalIntent = readWorkflowIntentSnapshot(registry, binding, confirmedAnchors)!;
      assert.deepEqual(
        finalIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["step-0", `step-${earlierOperatorStep}`, `step-${trailingOperatorStep}`],
        "confirmed attribution after async catch-up must keep opening ask and both operator turns",
      );
    } finally {
      await manager.stop();
      rmSync(transcriptPath, { force: true });
    }
  }

  // Settlement backlog exceeding synchronous budget (>2.5 MiB suffix after workflow USER_INPUT):
  // onSettled(finished) must bound synchronous reads to <=1 MiB, persist pending anchor
  // immediately, and confirm the native turn id cooperatively without blocking the daemon.
  {
    const { rmSync } = await import("node:fs");
    const { agyMessages } = await import("../src/server/harness/gemini/transcript.ts");
    const db = openDb();
    const suffix = "prov-settlement-backlog-bounded";
    const store = seededStore(suffix);
    const sessionId = `sdk:gemini-${suffix}`;
    const noteKey = `gemini-note-${suffix}`;
    const transcriptPath = join(home, `gemini-${suffix}.jsonl`);
    const baseTs = Date.now() - 60_000;
    writeFileSync(transcriptPath, agyUserLine(0, "Original ask", baseTs));

    const packet = "Workflow review failed (settlement backlog). Fix the failing check.";
    replaceFixtureAddress(store, `binding-${suffix}`, {
      noteKey,
      sessionId,
      sessionAgent: "gemini",
      sessionName: suffix,
      sessionCwd: repo,
      sessionRepoRoot: repo,
    }, 3);
    const del = store.prepareDelivery({
      id: `del-${suffix}`,
      runId: `run-${suffix}`,
      submissionId: `submission-${suffix}`,
      kind: "persona_feedback",
      sessionId,
      noteKey,
      payload: packet,
      payloadSha256: "b".repeat(64),
    }).delivery;
    store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4);

    setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repo] });
    const registry = new Registry();
    registry.registerSdkSession({
      id: sessionId,
      agent: "gemini",
      name: suffix,
      cwd: repo,
      gitRoot: repo,
      repoRoot: repo,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: noteKey,
      transcriptPath,
      modelId: null,
      pid: null,
    });
    let capturedLifecycle: import("../src/server/harness/types.ts").SdkTurnLifecycle | undefined;
    const supervisor = {
      async send(
        _id: string,
        turn: { text: string; turnLifecycle?: import("../src/server/harness/types.ts").SdkTurnLifecycle },
        beforeSend?: () => string | null,
      ) {
        assert.equal(beforeSend?.(), null);
        capturedLifecycle = turn.turnLifecycle;
        return "queued" as const;
      },
    } as unknown as SdkSupervisor;
    const manager = new WorkflowManager(registry, store, {
      inject: runtimePromptInjector(supervisor),
    });

    try {
      const res = await manager.retryDelivery(del.id, {
        requestId: `send-${suffix}`,
        expectedSessionId: sessionId,
        expectedNoteKey: noteKey,
      }, 10);
      assert.equal(res.ok && res.value.state, "delivered");

      const boundarySnap = sessionMessages(registry.getSession(sessionId)!)!.read.snapshot!(transcriptPath)!;
      capturedLifecycle?.beforeStart?.({ priorSameFingerprint: 0 });
      // Acceptance before USER_INPUT flushes persists pending anchor immediately.
      capturedLifecycle?.onSettled?.("accepted", true);

      // Workflow USER_INPUT flushes followed by a ~2.7 MiB assistant/tool suffix (using tool
      // payloads with short text so frozen capture retains all turns without age truncation).
      const workflowTs = Date.now();
      const operatorTs = workflowTs + 2_000;
      const expectedOperatorTs = Math.floor(operatorTs / 1000) * 1000;
      appendFileSync(transcriptPath, agyUserLine(1, packet, workflowTs));
      const filler = "s".repeat(46 * 1024);
      for (let i = 0; i < 60; i++) {
        appendFileSync(transcriptPath, agyAssistantLine(2 + i, `Step ${i}`, workflowTs, filler));
      }
      const afterSuffixSnap = sessionMessages(registry.getSession(sessionId)!)!.read.snapshot!(transcriptPath)!;
      assert.ok(afterSuffixSnap.size - boundarySnap.size > 2.5 * 1024 * 1024);

      const syncSettleReads: Array<{ start: number; end: number; viewSize: number }> = [];
      const origAfter = agyMessages.after;
      agyMessages.after = (source, afterOffset, wantTurns, requireReadable) => {
        const page = origAfter(source, afterOffset, wantTurns, requireReadable);
        const viewSize = typeof source === "string" ? afterSuffixSnap.size : source.size;
        syncSettleReads.push({ start: page.start, end: page.end, viewSize });
        return page;
      };
      try {
        capturedLifecycle?.onSettled?.("finished", true);
      } finally {
        agyMessages.after = origAfter;
      }
      assert.ok(syncSettleReads.length > 0 && syncSettleReads.length <= 2, "onSettled must bound synchronous page reads");
      const maxSettleEnd = Math.max(...syncSettleReads.map((r) => r.end));
      const maxSettleView = Math.max(...syncSettleReads.map((r) => r.viewSize));
      assert.ok(
        maxSettleEnd - boundarySnap.size <= 1024 * 1024 && maxSettleView - boundarySnap.size <= 1024 * 1024,
        `synchronous onSettled reads must stay within 1 MiB budget (read span=${maxSettleEnd - boundarySnap.size}, view span=${maxSettleView - boundarySnap.size})`,
      );

      // Append an identical operator turn (step-62) AFTER cooperative async settlement has read
      // its first page and yielded, BEFORE it resumes its next page. Settlement must stay pinned
      // to its sampled prefix (`afterSuffixSnap.size`) rather than following the growing EOF.
      let asyncSettlePages = 0;
      let appendedWhileYielding = false;
      agyMessages.after = (source, afterOffset, wantTurns, requireReadable) => {
        const page = origAfter(source, afterOffset, wantTurns, requireReadable);
        asyncSettlePages += 1;
        if (!appendedWhileYielding && asyncSettlePages === 1 && !page.atEnd) {
          appendedWhileYielding = true;
          appendFileSync(transcriptPath, agyUserLine(62, packet, operatorTs));
        }
        return page;
      };
      let confirmedAnchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
      try {
        for (let tick = 0; tick < 200 && !confirmedAnchors[0]?.turn?.id; tick++) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          confirmedAnchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
        }
      } finally {
        agyMessages.after = origAfter;
      }
      assert.equal(appendedWhileYielding, true, "operator turn must have been appended while async settlement was yielding between pages");
      assert.ok(asyncSettlePages >= 2, "async settlement must have resumed across multiple pages after operator append");
      assert.equal(confirmedAnchors[0]?.turn?.id, "step-1", "cooperative async settlement must confirm step-1 despite operator append while yielding");

      forgetInjections(sessionId);
      forgetDeliveryBindingState();
      const binding = store.getBinding(`binding-${suffix}`)!;
      const finalIntent = readWorkflowIntentSnapshot(registry, binding, confirmedAnchors)!;
      assert.deepEqual(
        finalIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["step-0", "step-62"],
        "live intent must exclude step-1 and retain opening ask and operator turn appended during settlement yield",
      );
      const finalCapture = await readWorkflowContextRaw(registry, binding, [], confirmedAnchors);
      assert.equal(finalCapture.context.evidence.transcriptTruncated, false, "frozen capture must retain all turns without age truncation");
      const retainedPackets = finalCapture.context.evidence.transcript.filter((t) => t.role === "user" && t.content === packet);
      assert.equal(retainedPackets.length, 1, "frozen capture must exclude workflow step-1 and preserve operator step-62");
      assert.equal(
        retainedPackets[0]?.timestamp,
        expectedOperatorTs,
        "frozen capture must preserve the operator's distinct timestamp (step-62), not workflow step-1",
      );
    } finally {
      await manager.stop();
      rmSync(transcriptPath, { force: true });
    }
  }
  setWorkflowPolicy({ liveEnabled: false, repoAllowlist: [] });
});

test("Gemini background settlement byte ceiling preserves unknown authorship in live intent and frozen capture", async () => {
  const { appendFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { openDb } = await import("../src/server/db.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const { runtimePromptInjector } = await import("../src/server/sdk/deliver.ts");
  const {
    clearResolvedPendingTurnCache,
    readWorkflowContextRaw,
    readWorkflowIntentSnapshot,
  } = await import("../src/server/workflows/context.ts");
  const { forgetInjections } = await import("../src/server/injections.ts");
  const { forgetDeliveryBindingState } = await import("../src/server/delivery-binding.ts");
  const { agyMessages } = await import("../src/server/harness/gemini/transcript.ts");
  const { seedGitRepo } = await import("./helpers/git-fixture.ts");
  type SdkSupervisor = import("../src/server/sdk/supervisor.ts").SdkSupervisor;

  const repo = join(home, "gemini-settlement-ceiling-repo");
  seedGitRepo(repo, { branch: "main" });
  const db = openDb();
  const suffix = "prov-bg-settlement-ceiling";
  const store = seededStore(suffix);
  const sessionId = `sdk:gemini-${suffix}`;
  const noteKey = `gemini-note-${suffix}`;
  const transcriptPath = join(home, `gemini-${suffix}.jsonl`);
  const baseTs = Date.now() - 10_000;
  const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const userLine = (stepIndex: number, text: string, ms: number) => JSON.stringify({
    step_index: stepIndex,
    type: "USER_INPUT",
    status: "DONE",
    created_at: iso(ms),
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  }) + "\n";
  const assistantLine = (stepIndex: number, text: string, ms: number) => JSON.stringify({
    step_index: stepIndex,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: iso(ms),
    content: text,
  }) + "\n";

  const packet = "Workflow review failed (bg settlement ceiling). Fix the failing check.";
  writeFileSync(
    transcriptPath,
    userLine(0, "Original ask", baseTs) + userLine(1, "Earlier operator direction", baseTs + 1_000),
  );
  replaceFixtureAddress(store, `binding-${suffix}`, {
    noteKey,
    sessionId,
    sessionAgent: "gemini",
    sessionName: suffix,
    sessionCwd: repo,
    sessionRepoRoot: repo,
  }, 3);
  const del = store.prepareDelivery({
    id: `del-${suffix}`,
    runId: `run-${suffix}`,
    submissionId: `submission-${suffix}`,
    kind: "persona_feedback",
    sessionId,
    noteKey,
    payload: packet,
    payloadSha256: "e".repeat(64),
  }).delivery;
  store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4);

  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repo] });
  const registry = new Registry();
  registry.registerSdkSession({
    id: sessionId,
    agent: "gemini",
    name: suffix,
    cwd: repo,
    gitRoot: repo,
    repoRoot: repo,
  });
  registry.applyDriverEvent(sessionId, {
    kind: "bound",
    agentSessionId: noteKey,
    transcriptPath,
    modelId: null,
    pid: null,
  });

  let capturedLifecycle: import("../src/server/harness/types.ts").SdkTurnLifecycle | undefined;
  const supervisor = {
    async send(
      _id: string,
      turn: { text: string; turnLifecycle?: import("../src/server/harness/types.ts").SdkTurnLifecycle },
      beforeSend?: () => string | null,
    ) {
      assert.equal(beforeSend?.(), null);
      capturedLifecycle = turn.turnLifecycle;
      return "queued" as const;
    },
  } as unknown as SdkSupervisor;
  const tightBudget = Math.floor(16.5 * 1024 * 1024);
  const manager = new WorkflowManager(registry, store, {
    inject: runtimePromptInjector(supervisor),
    sdkAsyncSettlementOptions: { maxBytes: tightBudget },
  });

  const origAsyncSkip = agyMessages.skipNonUserOversizedRecordAsync;
  clearResolvedPendingTurnCache();
  try {
    const res = await manager.retryDelivery(del.id, {
      requestId: `send-${suffix}`,
      expectedSessionId: sessionId,
      expectedNoteKey: noteKey,
    }, 10);
    assert.equal(res.ok && res.value.state, "delivered");

    capturedLifecycle?.beforeStart?.({ priorSameFingerprint: 0 });
    const now = Date.now();
    // 17 MiB PLANNER_RESPONSE crosses the 16.5 MiB settlement ceiling before visible packet step-3.
    appendFileSync(transcriptPath, assistantLine(2, "x".repeat(17 * 1024 * 1024), now));
    appendFileSync(transcriptPath, userLine(3, packet, now));

    const verifierCalls: Array<{ start: number; size: number }> = [];
    let resolveSettlement!: () => void;
    const settlementFinished = new Promise<void>((resolve) => {
      resolveSettlement = resolve;
    });
    agyMessages.skipNonUserOversizedRecordAsync = async (src, start, size, shouldAbort) => {
      verifierCalls.push({ start, size });
      const out = await origAsyncSkip!(src, start, size, shouldAbort);
      setImmediate(resolveSettlement);
      return out;
    };

    capturedLifecycle?.onSettled?.("accepted", true);
    capturedLifecycle?.onSettled?.("finished", true);
    await settlementFinished;
    // Allow inspectSdkWorkflowTurnAsync to cache budget_exceeded and unwind cleanly before stop.
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.ok(verifierCalls.length >= 1, "background settlement must invoke oversized verifier");
    const anchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
    assert.equal(anchors.length, 1);
    assert.equal(anchors[0]?.turn, undefined, "ceiling-exhausted settlement must not confirm a turn id");
    assert.ok(anchors[0]?.pendingDispatchedTurn?.fileId, "accepted delivery must keep its pending anchor");
    const pendingOffset = anchors[0]!.pendingDispatchedTurn!.offset;
    assert.ok(
      verifierCalls.every((call) => call.size <= pendingOffset + tightBudget),
      "background settlement must cap oversized verifier at pendingAnchor.offset + tightBudget",
    );

    forgetInjections(sessionId);
    forgetDeliveryBindingState();
    const binding = store.getBinding(`binding-${suffix}`)!;

    // Settlement's tighter ceiling must NOT poison the pending-turn cache: when pending hydration
    // itself hits tightBudget, it caches budget_exceeded and keeps step-3 visible as nonOperator=true
    // without rescanning on subsequent reads.
    const { hydratePendingWorkflowTurnAnchors } = await import("../src/server/workflows/context.ts");
    await hydratePendingWorkflowTurnAnchors(registry.getSession(sessionId)!, anchors, { maxBytes: tightBudget });
    const callsAfterTightHydration = verifierCalls.length;

    const liveIntentAfterTight = readWorkflowIntentSnapshot(registry, binding, anchors)!;
    assert.deepEqual(
      liveIntentAfterTight.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-0", "step-1"],
      "live intent must keep the visible workflow packet out of human decisions after pending budget ceiling",
    );

    const budgetFrozen = await readWorkflowContextRaw(registry, binding, [], anchors);
    assert.deepEqual(
      budgetFrozen.context.humanDecisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-0", "step-1"],
      "frozen capture must keep the visible workflow packet out of humanDecisions after pending budget ceiling",
    );
    const packetTurns = budgetFrozen.context.evidence.transcript.filter((t) => t.role === "user" && t.content === packet);
    assert.equal(packetTurns.length, 1, "visible packet turn remains in frozen evidence transcript");
    assert.equal(
      packetTurns[0]?.nonOperator,
      true,
      "frozen evidence must mark the visible workflow packet nonOperator=true after pending budget ceiling",
    );
    assert.equal(
      verifierCalls.length,
      callsAfterTightHydration,
      "subsequent live intent and frozen capture must hit cached pending budget_exceeded without rescanning",
    );

    // Clear pending cache and let frozen capture run with its default 256 MiB ceiling: without
    // settlement cache poisoning, it skips the 17 MiB PLANNER_RESPONSE and excludes step-3 cleanly!
    clearResolvedPendingTurnCache();
    const resolvedFrozen = await readWorkflowContextRaw(registry, binding, [], anchors);
    assert.equal(
      resolvedFrozen.context.evidence.transcript.filter((t) => t.role === "user" && t.content === packet).length,
      0,
      "without settlement cache poisoning, default-budget frozen capture resolves and excludes step-3",
    );
  } finally {
    await manager.stop();
    agyMessages.skipNonUserOversizedRecordAsync = origAsyncSkip;
    clearResolvedPendingTurnCache();
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: [] });
    rmSync(transcriptPath, { force: true });
  }
});

test("resubmit recovers a blocked capture_error run on a >100-step <512 KiB Gemini transcript", async () => {
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { openDb } = await import("../src/server/db.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { fallbackWorkflowContext } = await import("../src/server/workflows/context.ts");
  const { WorkflowContextSnapshotSchema } = await import("../src/shared/protocol.ts");
  const { seedGitRepo } = await import("./helpers/git-fixture.ts");

  const repo = join(home, "gemini-blocked-recovery-repo");
  seedGitRepo(repo, { branch: "main" });
  const db = openDb();
  const store = new WorkflowStore(db);
  const sessionId = "sdk:gemini-blocked-recovery";
  const noteKey = "gemini-blocked-recovery-note";
  const transcriptPath = join(home, "gemini-blocked-recovery.jsonl");

  const lines = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-15T18:19:17Z",
      content: "<USER_REQUEST>\nFix backlog search for hibernated tasks\n</USER_REQUEST>",
    }),
  ];
  for (let i = 1; i <= 108; i++) {
    lines.push(JSON.stringify({
      step_index: i,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: new Date(1_797_358_757_000 + i * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      content: i % 3 === 0 ? `Verification note ${i}` : "",
      ...(i % 3 !== 0 ? { tool_calls: [{ name: "run_command", args: { cmd: JSON.stringify("npm test") } }] } : {}),
    }));
  }
  const body = lines.join("\n") + "\n";
  assert.ok(Buffer.byteLength(body) < 512 * 1024);
  writeFileSync(transcriptPath, body);

  const graph = {
    nodes: [
      { id: "rec-session", kind: "session", position: { x: 0, y: 0 } },
      {
        id: "rec-persona",
        kind: "persona",
        position: { x: 200, y: 0 },
        persona: {
          sourcePersonaId: "p-rec",
          sourceRevision: 1,
          name: "Reviewer",
          description: "",
          guidanceMarkdown: "Review.",
          runner: "claude",
          model: "fake",
        },
      },
    ],
    edges: [
      { id: "e1", source: "rec-session", sourcePort: "submitted", target: "rec-persona", targetPort: "activate" },
    ],
  };
  const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 10 });
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES ('wf-blocked-recovery', 'Blocked Recovery', 'blocked recovery', '', '{"nodes":[],"edges":[]}', '{"kind":"none"}', ?, 1, 'ver-blocked-recovery', NULL, 1, 1)`,
  ).run(defaults);
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES ('ver-blocked-recovery', 'wf-blocked-recovery', 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(JSON.stringify(graph), defaults);

  const binding = store.insertBinding({
    id: "bind-blocked-recovery",
    workflowVersionId: "ver-blocked-recovery",
    noteKey,
    sessionId,
    sessionAgent: "gemini",
    sessionName: "Blocked Gemini",
    sessionCwd: repo,
    sessionRepoRoot: repo,
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 10,
    now: 1,
  });
  store.createInitialSubmission(
    {
      id: "run-blocked-recovery",
      binding,
      intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual",
      triggerKey: "manual:initial",
      now: 1,
    },
    {
      id: "sub-blocked-1",
      triggerSource: "manual",
      triggerKey: "manual:initial",
      context: {},
      evidence: {},
      now: 1,
    },
  );
  // Park the run in blocked / capture_error matching the <=100 schema failure.
  store.setSubmissionState("sub-blocked-1", "failed", 2);
  store.setRunState("run-blocked-recovery", "blocked", "capture_error", {
    error: "Too big: expected array to have <=100 items",
  }, 2);

  const registry = new Registry();
  registry.registerSdkSession({
    id: sessionId,
    agent: "gemini",
    name: "Blocked Gemini",
    cwd: repo,
    gitRoot: repo,
    repoRoot: repo,
  });
  registry.applyDriverEvent(sessionId, {
    kind: "bound",
    agentSessionId: noteKey,
    transcriptPath,
    modelId: null,
    pid: null,
  });

  const manager = new WorkflowManager(registry, store, {
    compactContext: async (raw) => fallbackWorkflowContext(raw, null),
    engine: {
      runnerFor: () => ({
        run: async () => ({
          ok: true,
          raw: JSON.stringify({
            verdict: "pass",
            summary: "Looks good",
            approvalDetails: { reason: "Verified", evidence: [{ kind: "transcript", quote: "Verification note 108" }] },
            confidence: 0.9,
          }),
          stderr: "",
          exitCode: 0,
        }),
      }) as never,
      resolveExecution: () => ({
        runner: { id: "claude", source: "config", unknown: null },
        model: { id: "fake", source: "config" },
      }),
    },
  });

  try {
    const resubmitted = await manager.resubmit("run-blocked-recovery", { requestId: "recover-blocked-capture" }, 10);
    assert.equal(resubmitted.ok, true, "resubmit must recover out of blocked capture_error");
    if (!resubmitted.ok) return;
    const parsed = WorkflowContextSnapshotSchema.parse(resubmitted.value.submission.context);
    assert.equal(parsed.evidence.transcript.length, 37);
    assert.ok(parsed.evidence.transcript.every((turn) => turn.content.trim().length > 0));
    assert.equal(parsed.evidence.transcript[0]?.content, "Fix backlog search for hibernated tasks");
    assert.equal(parsed.evidence.transcript.at(-1)?.content, "Verification note 108");
  } finally {
    await manager.stop();
  }
});

test("Gemini direct delivery persists pending anchor when finished fires before send returns or transcript appears after finish", async () => {
  const { appendFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { openDb } = await import("../src/server/db.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const { runtimePromptInjector } = await import("../src/server/sdk/deliver.ts");
  const { WorkflowStore } = await import("../src/server/workflows/store.ts");
  const { forgetInjections } = await import("../src/server/injections.ts");
  const { forgetDeliveryBindingState } = await import("../src/server/delivery-binding.ts");
  const {
    clearResolvedPendingTurnCache,
    readWorkflowContextRaw,
    readWorkflowIntentSnapshot,
  } = await import("../src/server/workflows/context.ts");
  const { seedGitRepo } = await import("./helpers/git-fixture.ts");

  const repo = join(home, "gemini-direct-edge-repo");
  seedGitRepo(repo, { branch: "main" });
  const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const userLine = (step: number, text: string, ts: number) =>
    JSON.stringify({
      step_index: step,
      type: "USER_INPUT",
      status: "DONE",
      created_at: iso(ts),
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
    }) + "\n";

  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repo] });
  try {
    // Sub-case 1: Direct send where both accepted and finished callbacks fire BEFORE sendWhenIdle returns "started".
    {
      const db = openDb();
      const suffix = "prov-finished-before-return";
      const store = seededStore(suffix);
      const sessionId = `sdk:gemini-${suffix}`;
      const noteKey = `gemini-note-${suffix}`;
      const transcriptPath = join(home, `gemini-${suffix}.jsonl`);
      const now = Date.now();
      writeFileSync(transcriptPath, userLine(0, "Opening ask", now));
      replaceFixtureAddress(store, `binding-${suffix}`, {
        noteKey,
        sessionId,
        sessionAgent: "gemini",
        sessionName: suffix,
        sessionCwd: repo,
        sessionRepoRoot: repo,
      }, 3);
      const registry = new Registry();
      registry.registerSdkSession({
        id: sessionId,
        agent: "gemini",
        name: `gemini-${suffix}`,
        cwd: repo,
        gitRoot: repo,
        repoRoot: repo,
      });
      registry.applyDriverEvent(sessionId, {
        kind: "bound",
        agentSessionId: noteKey,
        transcriptPath,
        modelId: null,
        pid: null,
      });
      const packet = "Direct Gemini packet finishing before send returns";
      const del = store.prepareDelivery({
        id: `del-${suffix}`,
        runId: `run-${suffix}`,
        submissionId: `submission-${suffix}`,
        sessionId,
        noteKey,
        kind: "persona_feedback",
        payload: packet,
        payloadSha256: "f".repeat(64),
      }).delivery;
      store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4);
      const supervisor = {
        sendWhenIdle: async (_id: string, input: { turnLifecycle?: import("../src/server/harness/types.ts").SdkTurnLifecycle }, guard?: () => string | null) => {
          if (guard?.()) return null;
          input.turnLifecycle?.beforeStart?.({ priorSameFingerprint: 0 });
          // Both callbacks fire BEFORE sendWhenIdle returns "started" while USER_INPUT is still buffered.
          input.turnLifecycle?.onSettled?.("accepted", true);
          input.turnLifecycle?.onSettled?.("finished", true);
          return "started" as const;
        },
        send: async (_id: string, input: { turnLifecycle?: import("../src/server/harness/types.ts").SdkTurnLifecycle }, guard?: () => string | null) => {
          if (guard?.()) return null;
          input.turnLifecycle?.beforeStart?.({ priorSameFingerprint: 0 });
          input.turnLifecycle?.onSettled?.("accepted", true);
          input.turnLifecycle?.onSettled?.("finished", true);
          return "started" as const;
        },
      } as unknown as import("../src/server/sdk/supervisor.ts").SdkSupervisor;
      const manager = new WorkflowManager(registry, store, { inject: runtimePromptInjector(supervisor) });
      clearResolvedPendingTurnCache();
      try {
        const res = await manager.retryDelivery(del.id, {
          requestId: `send-${suffix}`,
          expectedSessionId: sessionId,
          expectedNoteKey: noteKey,
        }, 10);
        assert.equal(res.ok && res.value.state, "delivered");

        const anchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
        assert.equal(anchors.length, 1);
        assert.ok(anchors[0]?.pendingDispatchedTurn?.fileId, "pending anchor must be persisted atomically even when finished ran before send returned");

        // Flush packet and a later identical operator turn; restart-safe capture excludes only step-1.
        appendFileSync(transcriptPath, userLine(1, packet, Date.now()));
        appendFileSync(transcriptPath, userLine(2, packet, Date.now()));
        forgetInjections(sessionId);
        forgetDeliveryBindingState();
        const binding = store.getBinding(`binding-${suffix}`)!;
        const intent = readWorkflowIntentSnapshot(registry, binding, anchors)!;
        assert.deepEqual(
          intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          ["step-0", "step-2"],
        );
        const captured = await readWorkflowContextRaw(registry, binding, [], anchors);
        assert.equal(captured.context.evidence.transcript.filter((t) => t.role === "user" && t.content === packet).length, 1);
      } finally {
        await manager.stop();
        clearResolvedPendingTurnCache();
        rmSync(transcriptPath, { force: true });
      }
    }

    // Sub-case 2: Accepted send whose transcript file is created AFTER both accepted and finished callbacks.
    {
      const db = openDb();
      const suffix = "prov-file-created-after-finish";
      const store = seededStore(suffix);
      const sessionId = `sdk:gemini-${suffix}`;
      const noteKey = `gemini-note-${suffix}`;
      const transcriptPath = join(home, `gemini-${suffix}.jsonl`);
      replaceFixtureAddress(store, `binding-${suffix}`, {
        noteKey,
        sessionId,
        sessionAgent: "gemini",
        sessionName: suffix,
        sessionCwd: repo,
        sessionRepoRoot: repo,
      }, 3);
      const registry = new Registry();
      registry.registerSdkSession({
        id: sessionId,
        agent: "gemini",
        name: `gemini-${suffix}`,
        cwd: repo,
        gitRoot: repo,
        repoRoot: repo,
      });
      registry.applyDriverEvent(sessionId, {
        kind: "bound",
        agentSessionId: noteKey,
        transcriptPath,
        modelId: null,
        pid: null,
      });
      const packet = "Accepted Gemini packet before transcript file exists";
      const del = store.prepareDelivery({
        id: `del-${suffix}`,
        runId: `run-${suffix}`,
        submissionId: `submission-${suffix}`,
        sessionId,
        noteKey,
        kind: "persona_feedback",
        payload: packet,
        payloadSha256: "d".repeat(64),
      }).delivery;
      store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4);
      const supervisor = {
        sendWhenIdle: async (_id: string, input: { turnLifecycle?: import("../src/server/harness/types.ts").SdkTurnLifecycle }, guard?: () => string | null) => {
          if (guard?.()) return null;
          input.turnLifecycle?.beforeStart?.({ priorSameFingerprint: 0, priorStartOffset: 0, priorStartFileId: null });
          input.turnLifecycle?.onSettled?.("accepted", true);
          input.turnLifecycle?.onSettled?.("finished", true);
          return "started" as const;
        },
        send: async (_id: string, input: { turnLifecycle?: import("../src/server/harness/types.ts").SdkTurnLifecycle }, guard?: () => string | null) => {
          if (guard?.()) return null;
          input.turnLifecycle?.beforeStart?.({ priorSameFingerprint: 0, priorStartOffset: 0, priorStartFileId: null });
          input.turnLifecycle?.onSettled?.("accepted", true);
          input.turnLifecycle?.onSettled?.("finished", true);
          return "started" as const;
        },
      } as unknown as import("../src/server/sdk/supervisor.ts").SdkSupervisor;
      const manager = new WorkflowManager(registry, store, { inject: runtimePromptInjector(supervisor) });
      clearResolvedPendingTurnCache();
      try {
        const res = await manager.retryDelivery(del.id, {
          requestId: `send-${suffix}`,
          expectedSessionId: sessionId,
          expectedNoteKey: noteKey,
        }, 10);
        assert.equal(res.ok && res.value.state, "delivered");

        const anchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, noteKey);
        assert.equal(anchors.length, 1);
        assert.equal(anchors[0]?.pendingDispatchedTurn?.fileId, null, "file-less pending anchor must be persisted atomically");
        assert.equal(anchors[0]?.pendingDispatchedTurn?.offset, 0);

        // Transcript file is created AFTER both callbacks and delivery confirmation.
        const flushNow = Date.now();
        writeFileSync(transcriptPath, userLine(0, packet, flushNow) + userLine(1, packet, flushNow));
        forgetInjections(sessionId);
        forgetDeliveryBindingState();
        const binding = store.getBinding(`binding-${suffix}`)!;
        const intent = readWorkflowIntentSnapshot(registry, binding, anchors)!;
        assert.deepEqual(
          intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          ["step-1"],
          "file-less pending anchor must exclude step-0 once the transcript appears and retain operator step-1",
        );
        const captured = await readWorkflowContextRaw(registry, binding, [], anchors);
        assert.equal(captured.context.evidence.transcript.filter((t) => t.role === "user" && t.content === packet).length, 1);
      } finally {
        await manager.stop();
        clearResolvedPendingTurnCache();
        rmSync(transcriptPath, { force: true });
      }
    }
  } finally {
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: [] });
  }
});

test("Pi SDK workflow deliveries persist durable transcriptTurn provenance and preserve later verbatim human repeats and replacement transcripts", async () => {
  const { appendFileSync, existsSync } = await import("node:fs");
  const { openDb } = await import("../src/server/db.ts");
  const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const { runtimePromptInjector } = await import("../src/server/sdk/deliver.ts");
  const { piSdkSpec } = await import("../src/server/harness/pi/sdk.ts");
  const { forgetInjections } = await import("../src/server/injections.ts");
  const { forgetDeliveryBindingState } = await import("../src/server/delivery-binding.ts");
  const { transcriptSnapshot } = await import("../src/server/transcript-boundary.ts");
  const {
    clearResolvedPendingTurnCache,
    readWorkflowContextRaw,
    readWorkflowIntentSnapshot,
  } = await import("../src/server/workflows/context.ts");
  const { WorkflowContextSnapshotSchema } = await import("../src/shared/protocol.ts");
  const { FakePiSdk, FakePiSession, collect, fakePiSdkDeps, launchOptions, settle } = await import(
    "./helpers/pi-sdk-fake.ts"
  );
  const { seedGitRepo } = await import("./helpers/git-fixture.ts");

  const repo = join(home, "pi-sdk-wf-provenance-repo");
  seedGitRepo(repo, { branch: "main" });

  const piHeader = (sessionId: string, cwd: string, ts: number) =>
    JSON.stringify({ type: "session", version: 3, id: sessionId, cwd, timestamp: new Date(ts).toISOString() }) + "\n";
  const piMessage = (id: string, parentId: string | null, role: "user" | "assistant", text: string, ts: number) =>
    JSON.stringify({
      type: "message",
      id,
      parentId,
      timestamp: new Date(ts).toISOString(),
      message: { role, content: [{ type: "text", text }], ...(role === "assistant" ? { stopReason: "stop" } : {}) },
    }) + "\n";

  const setupPiRun = async (suffix: string, transcriptPath: string, createInitialFile: boolean) => {
    const db = openDb();
    const sessionId = `sdk:pi-${suffix}`;
    const agentSessionId = `pi-session-${suffix}`;
    if (createInitialFile) {
      const startTs = Date.now() - 10_000;
      writeFileSync(
        transcriptPath,
        piHeader(agentSessionId, repo, startTs)
          + piMessage("p-0", null, "user", "Opening Pi ask", startTs),
      );
    } else {
      rmSync(transcriptPath, { force: true });
    }
    const fakeSession = new FakePiSession(agentSessionId, { sessionFile: transcriptPath });
    const fakeSdk = new FakePiSdk(fakeSession);
    const handle = await piSdkSpec(fakePiSdkDeps(fakeSdk)).launch(launchOptions({ cwd: repo, prompt: "" }));
    const stream = collect(handle);
    await settle();

    const registry = new Registry();
    registry.registerSdkSession({
      id: sessionId,
      agent: "pi",
      name: `pi-${suffix}`,
      cwd: repo,
      gitRoot: repo,
      repoRoot: repo,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId,
      transcriptPath,
      modelId: null,
      pid: null,
    });
    const live = registry.getSession(sessionId)!;
    const noteKey = noteKeyFor(live);
    const store = seededStore(suffix, { noteKey, sessionAgent: "pi", sessionCwd: repo });
    replaceFixtureAddress(store, `binding-${suffix}`, {
      noteKey,
      sessionId,
      sessionAgent: "pi",
      sessionName: `pi-${suffix}`,
      sessionCwd: repo,
      sessionRepoRoot: repo,
    }, 3);
    const supervisor = {
      async send(
        id: string,
        turn: import("../src/server/harness/types.ts").SdkTurn,
        beforeSend?: () => string | null,
      ) {
        assert.equal(id, sessionId);
        const refused = beforeSend?.();
        if (refused) throw new Error(refused);
        return await handle.send(turn);
      },
    } as unknown as import("../src/server/sdk/supervisor.ts").SdkSupervisor;
    const manager = new WorkflowManager(registry, store, { inject: runtimePromptInjector(supervisor) });
    return { db, store, registry, manager, handle, fakeSession, stream, sessionId, agentSessionId, noteKey };
  };

  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repo] });
  try {
    // Sub-case 1: Direct "started" Pi SDK workflow delivery with delayed flush (matching real Pi
    // where SessionManager.appendMessage writes after preflightResult), later verbatim human repeat,
    // simulated restart, and replacement transcript at the same path (new inode/fileId).
    {
      const suffix = "pi-direct-prov";
      const transcriptPath = join(home, `${suffix}.jsonl`);
      const ctx = await setupPiRun(suffix, transcriptPath, true);
      const originalSnap = transcriptSnapshot(transcriptPath)!;
      const packet = "Workflow review failed. Fix the missing provenance.";
      const del = ctx.store.prepareDelivery({
        id: `del-${suffix}`,
        runId: `run-${suffix}`,
        submissionId: `submission-${suffix}`,
        sessionId: ctx.sessionId,
        noteKey: ctx.noteKey,
        kind: "persona_feedback",
        payload: packet,
        payloadSha256: "b".repeat(64),
      }).delivery;
      ctx.store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4);
      clearResolvedPendingTurnCache();
      try {
        // 1) Deliver while idle -> Pi accepts via preflightResult before writing the JSONL line.
        const res = await ctx.manager.retryDelivery(del.id, {
          requestId: `send-${suffix}`,
          expectedSessionId: ctx.sessionId,
          expectedNoteKey: ctx.noteKey,
        }, 10);
        assert.equal(res.ok && res.value.state, "delivered");

        // Mid-turn (before finish), durable pendingTurn is already persisted in SQLite.
        const midTurnAnchors = new WorkflowStore(ctx.db).listDeliveredTranscriptAnchors(ctx.sessionId, ctx.noteKey);
        assert.equal(midTurnAnchors.length, 1);
        assert.equal(midTurnAnchors[0]?.pendingDispatchedTurn?.fileId, originalSnap.fileId);

        // 2) Pi writes the user message and assistant reply, then settles the turn.
        const turnTs = Date.now();
        appendFileSync(
          transcriptPath,
          piMessage("p-wf", "p-0", "user", packet, turnTs)
            + piMessage("p-wf-reply", "p-wf", "assistant", "Fixed the issue", turnTs + 10),
        );
        ctx.fakeSession.emit({ type: "message_end", assistant: null, user: true });
        ctx.fakeSession.emit({ type: "agent_settled" });
        ctx.fakeSession.finish();
        await settle();

        // Durable transcriptTurn is now confirmed in SQLite with exact native id and fileId.
        const confirmedAnchors = new WorkflowStore(ctx.db).listDeliveredTranscriptAnchors(ctx.sessionId, ctx.noteKey);
        assert.equal(confirmedAnchors.length, 1);
        assert.equal(confirmedAnchors[0]?.turn?.id, "p-wf");
        assert.equal(confirmedAnchors[0]?.turn?.fileId, originalSnap.fileId);

        // 3) Later verbatim human repeat arrives with the EXACT same packet text.
        const repeatTs = turnTs + 1_000;
        appendFileSync(
          transcriptPath,
          piMessage("p-human-repeat", "p-wf-reply", "user", packet, repeatTs)
            + piMessage("p-human-reply", "p-human-repeat", "assistant", "Acknowledged repeat", repeatTs + 10),
        );

        // 4) Clear ALL in-memory attribution to simulate a full daemon restart.
        forgetInjections(ctx.sessionId);
        forgetDeliveryBindingState();
        clearResolvedPendingTurnCache();

        const binding = ctx.store.getBinding(`binding-${suffix}`)!;
        const liveIntent = readWorkflowIntentSnapshot(ctx.registry, binding, confirmedAnchors)!;
        assert.deepEqual(
          liveIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          ["p-0", "p-human-repeat"],
          "Pi SDK live humanDecisions must exclude workflow packet p-wf and preserve later verbatim human repeat",
        );

        const captured = await readWorkflowContextRaw(ctx.registry, binding, [], confirmedAnchors);
        const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
        assert.deepEqual(
          parsed.humanDecisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          ["p-0", "p-human-repeat"],
        );
        assert.deepEqual(
          parsed.evidence.transcript.map((t) => ({ role: t.role, content: t.content })),
          [
            { role: "user", content: "Opening Pi ask" },
            { role: "assistant", content: "Fixed the issue" },
            { role: "user", content: packet },
            { role: "assistant", content: "Acknowledged repeat" },
          ],
          "Pi SDK frozen evidence.transcript must exclude workflow turn p-wf and keep later verbatim human repeat",
        );

        // 5) Replacement transcript at the SAME path (new inode/fileId), even reusing the same turn id
        //    and timestamp: must NOT inherit the old file's workflow exclusion!
        rmSync(transcriptPath, { force: true });
        writeFileSync(
          transcriptPath,
          piHeader(ctx.agentSessionId, repo, turnTs)
            + piMessage("p-wf", null, "user", packet, turnTs)
            + piMessage("p-repl-reply", "p-wf", "assistant", "Handled replacement turn", turnTs + 10),
        );
        const replacementSnap = transcriptSnapshot(transcriptPath)!;
        assert.notEqual(replacementSnap.fileId, originalSnap.fileId, "replacement file must have a distinct fileId");
        clearResolvedPendingTurnCache();

        const replacementIntent = readWorkflowIntentSnapshot(ctx.registry, binding, confirmedAnchors)!;
        assert.deepEqual(
          replacementIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          ["p-wf"],
          "replacement transcript with different fileId must preserve operator turn even with same id and text",
        );
        const replacementCaptured = await readWorkflowContextRaw(ctx.registry, binding, [], confirmedAnchors);
        const replacementParsed = WorkflowContextSnapshotSchema.parse(replacementCaptured.context);
        assert.deepEqual(
          replacementParsed.evidence.transcript.map((t) => ({ role: t.role, content: t.content })),
          [
            { role: "user", content: packet },
            { role: "assistant", content: "Handled replacement turn" },
          ],
          "replacement transcript frozen evidence must preserve the turn",
        );
      } finally {
        await ctx.manager.stop();
        await ctx.handle.stop();
        forgetInjections(ctx.sessionId);
        forgetDeliveryBindingState();
        clearResolvedPendingTurnCache();
        rmSync(transcriptPath, { force: true });
      }
    }

    // Sub-case 2: Brand-new Pi session whose transcript file does not exist on disk yet at send time.
    {
      const suffix = "pi-new-file-prov";
      const transcriptPath = join(home, `${suffix}.jsonl`);
      const ctx = await setupPiRun(suffix, transcriptPath, false);
      assert.equal(existsSync(transcriptPath), false);
      const packet = "First turn workflow packet before Pi creates session file";
      const del = ctx.store.prepareDelivery({
        id: `del-${suffix}`,
        runId: `run-${suffix}`,
        submissionId: `submission-${suffix}`,
        sessionId: ctx.sessionId,
        noteKey: ctx.noteKey,
        kind: "persona_feedback",
        payload: packet,
        payloadSha256: "c".repeat(64),
      }).delivery;
      ctx.store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4);
      clearResolvedPendingTurnCache();
      try {
        const res = await ctx.manager.retryDelivery(del.id, {
          requestId: `send-${suffix}`,
          expectedSessionId: ctx.sessionId,
          expectedNoteKey: ctx.noteKey,
        }, 10);
        assert.equal(res.ok && res.value.state, "delivered");

        const pendingAnchors = new WorkflowStore(ctx.db).listDeliveredTranscriptAnchors(ctx.sessionId, ctx.noteKey);
        assert.equal(pendingAnchors.length, 1);
        assert.equal(pendingAnchors[0]?.pendingDispatchedTurn?.fileId, null);
        assert.equal(pendingAnchors[0]?.pendingDispatchedTurn?.offset, 0);

        // Pi creates the session file on first user message, then settles the turn.
        const turnTs = Date.now();
        writeFileSync(
          transcriptPath,
          piHeader(ctx.agentSessionId, repo, turnTs)
            + piMessage("p-first", null, "user", packet, turnTs)
            + piMessage("p-first-reply", "p-first", "assistant", "Done", turnTs + 10),
        );
        ctx.fakeSession.emit({ type: "agent_settled" });
        ctx.fakeSession.finish();
        await settle();

        const createdSnap = transcriptSnapshot(transcriptPath)!;
        const confirmedAnchors = new WorkflowStore(ctx.db).listDeliveredTranscriptAnchors(ctx.sessionId, ctx.noteKey);
        assert.equal(confirmedAnchors.length, 1);
        assert.equal(confirmedAnchors[0]?.turn?.id, "p-first");
        assert.equal(confirmedAnchors[0]?.turn?.fileId, createdSnap.fileId);

        // Later verbatim human repeat is preserved after simulated restart.
        appendFileSync(
          transcriptPath,
          piMessage("p-human-second", "p-first-reply", "user", packet, turnTs + 1_000),
        );
        forgetInjections(ctx.sessionId);
        forgetDeliveryBindingState();
        clearResolvedPendingTurnCache();

        const binding = ctx.store.getBinding(`binding-${suffix}`)!;
        const liveIntent = readWorkflowIntentSnapshot(ctx.registry, binding, confirmedAnchors)!;
        assert.deepEqual(
          liveIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          ["p-human-second"],
        );
        const captured = await readWorkflowContextRaw(ctx.registry, binding, [], confirmedAnchors);
        assert.equal(
          captured.context.evidence.transcript.filter((t) => t.role === "user" && t.content === packet).length,
          1,
        );
      } finally {
        await ctx.manager.stop();
        await ctx.handle.stop();
        forgetInjections(ctx.sessionId);
        forgetDeliveryBindingState();
        clearResolvedPendingTurnCache();
        rmSync(transcriptPath, { force: true });
      }
    }

    // Sub-case 3: Steered Pi SDK workflow delivery while streaming (with an earlier identical
    // operator turn preserved, plus an aborted unconsumed steer leaving no bogus pendingTurn).
    {
      const suffix = "pi-steered-prov";
      const transcriptPath = join(home, `${suffix}.jsonl`);
      const ctx = await setupPiRun(suffix, transcriptPath, true);
      const packet = "Steered workflow packet text";
      const del = ctx.store.prepareDelivery({
        id: `del-${suffix}`,
        runId: `run-${suffix}`,
        submissionId: `submission-${suffix}`,
        sessionId: ctx.sessionId,
        noteKey: ctx.noteKey,
        kind: "persona_feedback",
        payload: packet,
        payloadSha256: "e".repeat(64),
      }).delivery;
      ctx.store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4);
      clearResolvedPendingTurnCache();
      try {
        // 1) Operator starts an active turn with the EXACT same text (not yet flushed to disk).
        assert.equal(await ctx.handle.send({ text: packet }), "started");

        // 2) WorkflowManager delivers the same packet while Pi is streaming -> "steered".
        const res = await ctx.manager.retryDelivery(del.id, {
          requestId: `send-${suffix}`,
          expectedSessionId: ctx.sessionId,
          expectedNoteKey: ctx.noteKey,
        }, 10);
        assert.equal(res.ok && res.value.state, "delivered");

        // Before the steer is consumed, NO durable anchor is persisted yet.
        assert.deepEqual(
          new WorkflowStore(ctx.db).listDeliveredTranscriptAnchors(ctx.sessionId, ctx.noteKey),
          [],
        );

        // 3) Operator's turn flushes, then steered workflow turn flushes and emits message_end(user:true).
        const opTs = Date.now();
        appendFileSync(
          transcriptPath,
          piMessage("p-op-first", "p-0", "user", packet, opTs)
            + piMessage("p-op-reply", "p-op-first", "assistant", "Handled operator turn", opTs),
        );
        ctx.fakeSession.emit({ type: "message_end", assistant: null, user: true });

        const steeredTs = Date.now();
        appendFileSync(
          transcriptPath,
          piMessage("p-wf-steered", "p-op-reply", "user", packet, steeredTs)
            + piMessage("p-wf-steered-reply", "p-wf-steered", "assistant", "Handled steered packet", steeredTs),
        );
        ctx.fakeSession.emit({ type: "message_end", assistant: null, user: true });
        await settle();

        // Steered workflow turn is confirmed immediately after its user message_end!
        const confirmedAnchors = new WorkflowStore(ctx.db).listDeliveredTranscriptAnchors(ctx.sessionId, ctx.noteKey);
        assert.equal(confirmedAnchors.length, 1);
        assert.equal(confirmedAnchors[0]?.turn?.id, "p-wf-steered");

        ctx.fakeSession.emit({ type: "agent_settled" });
        ctx.fakeSession.finish();
        await settle();

        // 4) Later verbatim human repeat arrives -> both earlier and later operator turns stay preserved!
        appendFileSync(
          transcriptPath,
          piMessage("p-op-later", "p-wf-steered-reply", "user", packet, steeredTs + 1_000),
        );
        forgetInjections(ctx.sessionId);
        forgetDeliveryBindingState();
        clearResolvedPendingTurnCache();

        const binding = ctx.store.getBinding(`binding-${suffix}`)!;
        const liveIntent = readWorkflowIntentSnapshot(ctx.registry, binding, confirmedAnchors)!;
        assert.deepEqual(
          liveIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          ["p-0", "p-op-first", "p-op-later"],
          "steered Pi delivery must exclude only p-wf-steered and preserve both earlier and later operator turns",
        );
        const captured = await readWorkflowContextRaw(ctx.registry, binding, [], confirmedAnchors);
        assert.equal(
          captured.context.evidence.transcript.filter((t) => t.role === "user" && t.content === packet).length,
          2,
        );
      } finally {
        await ctx.manager.stop();
        await ctx.handle.stop();
        forgetInjections(ctx.sessionId);
        forgetDeliveryBindingState();
        clearResolvedPendingTurnCache();
        rmSync(transcriptPath, { force: true });
      }
    }

    // Sub-case 4: Aborted unconsumed steered Pi SDK delivery persists NO durable pendingTurn
    // or transcriptTurn, so a later verbatim human repeat is preserved as an operator turn.
    {
      const suffix = "pi-steered-aborted-prov";
      const transcriptPath = join(home, `${suffix}.jsonl`);
      const ctx = await setupPiRun(suffix, transcriptPath, true);
      const packet = "Aborted steered workflow packet text";
      const del = ctx.store.prepareDelivery({
        id: `del-${suffix}`,
        runId: `run-${suffix}`,
        submissionId: `submission-${suffix}`,
        sessionId: ctx.sessionId,
        noteKey: ctx.noteKey,
        kind: "persona_feedback",
        payload: packet,
        payloadSha256: "d".repeat(64),
      }).delivery;
      ctx.store.setDeliveryState(del.id, "refused", "ready_for_sdk_retry", 4);
      clearResolvedPendingTurnCache();
      try {
        assert.equal(await ctx.handle.send({ text: "Active operator turn" }), "started");
        const res = await ctx.manager.retryDelivery(del.id, {
          requestId: `send-${suffix}`,
          expectedSessionId: ctx.sessionId,
          expectedNoteKey: ctx.noteKey,
        }, 10);
        assert.equal(res.ok && res.value.state, "delivered");

        // Active turn is interrupted BEFORE the steered workflow packet was consumed or flushed.
        await ctx.handle.interrupt();
        await settle();

        const anchors = new WorkflowStore(ctx.db).listDeliveredTranscriptAnchors(ctx.sessionId, ctx.noteKey);
        assert.deepEqual(anchors, [], "aborted unconsumed steered delivery must persist no durable turn anchor");

        // Later human types the exact same text verbatim: must stay preserved as an operator turn!
        const laterTs = Date.now() + 1_000;
        appendFileSync(
          transcriptPath,
          piMessage("p-human-after-abort", "p-0", "user", packet, laterTs),
        );
        forgetInjections(ctx.sessionId);
        forgetDeliveryBindingState();
        clearResolvedPendingTurnCache();

        const binding = ctx.store.getBinding(`binding-${suffix}`)!;
        const liveIntent = readWorkflowIntentSnapshot(ctx.registry, binding, anchors)!;
        assert.deepEqual(
          liveIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          ["p-0", "p-human-after-abort"],
        );
        const captured = await readWorkflowContextRaw(ctx.registry, binding, [], anchors);
        assert.equal(
          captured.context.evidence.transcript.filter((t) => t.role === "user" && t.content === packet).length,
          1,
        );
      } finally {
        await ctx.manager.stop();
        await ctx.handle.stop();
        forgetInjections(ctx.sessionId);
        forgetDeliveryBindingState();
        clearResolvedPendingTurnCache();
        rmSync(transcriptPath, { force: true });
      }
    }
  } finally {
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: [] });
  }
});
