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
  store.reattachBinding("binding-reattached-resolution", {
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
  store.reattachBinding("binding-sdk-driver", {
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
