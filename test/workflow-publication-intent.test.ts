import assert from "node:assert/strict";
import { appendFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { resolvedSessionIntent } from "../src/shared/goal.ts";
import { promptedCompletionClaim } from "../src/server/foreman/workflow-claim.ts";
import { forgetInjections } from "../src/server/injections.ts";
import { harness, home, observeCleanInspectorReview, runToAction, SETTLED, waitFor, type Harness } from "./helpers/session-action-harness.ts";

const { humanTranscriptDecisions, readWorkflowIntentSnapshot } = await import("../src/server/workflows/context.ts");
const { freezeWorkflowRunIntent } = await import("../src/server/workflows/intent-fingerprint.ts");
const { toMessage } = await import("../src/server/harness/claude/transcript.ts");

const action = { id: "publish", skillId: "pull-request", prompt: "Publish the reviewed work." };
const continuation = "This session is being continued from a previous conversation that ran out of context. "
  + "The summary below covers the earlier portion of the conversation.\n\nSummary:\nThe PR is ready.";
const pastedInstruction = continuation + "\n\nAlso change the export format.";

function turn(uuid: string, content: string, extra = {}) {
  return { type: "user", uuid, timestamp: new Date().toISOString(), message: { role: "user", content }, ...extra };
}

test("Foreman and workflow decisions skip compaction but preserve human instructions quoting it", async () => {
  const { recentOperatorMessages } = await import("../src/server/foreman/intent-draft.ts");
  const { answeredReply } = await import("../src/server/goal/prompt.ts");
  const messages = [
    turn("summary", continuation, { isCompactSummary: true }),
    turn("marked", "Shortened summary", { isCompactSummary: true }),
    turn("pasted", pastedInstruction),
    turn("request", "Please explain this note.\n" + continuation),
    turn("local", continuation, { turnOrigin: "human", isCompactSummary: true }),
    turn("human", continuation, { origin: { kind: "human" }, isCompactSummary: true }),
    turn("remote", continuation, { origin: { kind: "human" }, clientPlatform: "android" }),
  ].map(row => toMessage(row)!);
  assert.deepEqual(humanTranscriptDecisions(messages).map(d => d.source.id), ["pasted", "request", "local", "human", "remote"]);
  assert.deepEqual(recentOperatorMessages(messages), messages.slice(2).map(m => m.text));
  const reply = toMessage({ type: "assistant", message: { role: "assistant", content: "What else should change?" } })!;
  assert.equal(answeredReply({ messages: [reply, ...messages], truncated: false, headCount: 0 }, pastedInstruction)?.text, reply.text);
});

// Claude records the invoked skill and its arguments in separately indented tags.
function command(id: string, payload: string) {
  const [name, ...args] = payload.split("\n");
  assert.equal(name, "/mission-pull-request");
  return turn(id, `<command-name>${name}</command-name>\n        <command-message>mission-pull-request</command-message>\n`
    + `        <command-args>${args.join("\n").trim()}</command-args>`);
}

function append(path: string, ...rows: object[]) {
  appendFileSync(path, rows.map(row => JSON.stringify(row) + "\n").join(""));
}

function claim(h: Harness, path: string) {
  const { logicalKey, generation } = h.registry.getSession(h.sessionId)!.workCycle!;
  return h.manager.claimCompletion(h.sessionId, promptedCompletionClaim({
    noteKey: logicalKey, workCycle: { logicalKey, generation },
    intent: resolvedSessionIntent(h.registry.getGoal(h.sessionId))!,
    headSha: h.head.sha, transcriptAnchor: statSync(path).size, summary: "Checked publication",
  }));
}

async function finishAction(h: Harness, runId: string, path: string, count: number, echo: boolean) {
  await waitFor(() => h.store.listDeliveries(runId).filter(d => d.state === "delivered").length === count, "no PR action");
  const binding = h.store.getBinding(h.store.getRun(runId)!.bindingId)!;
  const payload = h.injected.at(-1)!;
  const receipt = h.store.listDeliveredTranscriptAnchors(h.sessionId, binding.noteKey).find(a => a.payload === payload);
  assert.ok(receipt?.clientMessageId);
  const row = command(receipt.clientMessageId, payload);
  if (echo) append(path, row);
  h.reportWorking();
  h.reportIdle(path);
  if (!h.adopted.length) h.adoptPr();
  await h.manager.sweepSessionActions(SETTLED());
  return row;
}

for (const change of ["new instruction", "same tree at a new commit", "Run again"] as const) {
  test(`prompted claims reuse a published review across PR echoes and compaction until ${change}`, async t => {
    const inspector = change === "same tree at a new commit";
    if (inspector) {
      const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
      const { enabled } = getInspectorConfig();
      setInspectorConfig({ enabled: true });
      t.after(() => setInspectorConfig({ enabled }));
    }
    const h = await harness(`follow-up-${change.replaceAll(" ", "-")}`, {
      actions: [action, { ...action, id: "update", prompt: "Update the PR description." }],
      pullRequest: true, clientMessageIds: true, probeEvidence: true, inspector,
    });
    t.after(() => h.stop());
    const path = join(home, h.sessionId + ".jsonl");
    writeFileSync(path, "");
    const runId = await runToAction(h, true);
    h.head.sha = "published";
    await finishAction(h, runId, path, 1, true);
    // A second confirmed delivery becomes visible in the transcript only after the first claim.
    const second = await finishAction(h, runId, path, 2, false);
    if (inspector) {
      await waitFor(() => h.store.listEvents(runId).some(e => e.kind === "inspector_gate_entered"), "no Inspector gate");
      await observeCleanInspectorReview(h, h.adopted[0]!.number, h.full(h.head.sha), Date.now());
    }
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "publication did not complete");
    const run = h.store.getRun(runId)!;
    const binding = h.store.getBinding(run.bindingId)!;
    const submissions = h.store.listSubmissions(runId).map(s => s.id);
    const attached = { claimed: true, runId, submissionId: null, state: "already_claimed" };
    assert.deepEqual(await claim(h, path), attached);

    forgetInjections(h.sessionId);
    await h.restartWorkflowManager();
    append(path, second, turn("compacted", continuation, { isCompactSummary: true }));
    h.reportWorking();
    h.reportIdle(path);
    assert.deepEqual(await claim(h, path), attached);
    const snapshot = readWorkflowIntentSnapshot(h.registry, binding,
      h.store.listDeliveredTranscriptAnchors(h.sessionId, binding.noteKey))!;
    assert.deepEqual(snapshot.decisions, []);
    assert.equal(snapshot.fingerprint, run.intent!.fingerprint);
    assert.deepEqual(h.store.listRuns().filter(r => r.bindingId === binding.id).map(r => r.id), [runId]);
    assert.deepEqual(h.store.listSubmissions(runId).map(s => s.id), submissions);
    assert.equal(h.injected.length, 2);

    let nextId: string;
    if (change === "Run again") {
      const again = await h.manager.submit(binding.id, { requestId: "run-again" });
      assert.ok(again.ok);
      nextId = again.value.run.id;
    } else {
      if (change === "new instruction") append(path, turn("human", pastedInstruction));
      else h.head.sha = "other-commit";
      h.reportWorking();
      h.reportIdle(path);
      const next = await claim(h, path);
      assert.ok(next.claimed);
      assert.equal(next.state, "started");
      nextId = next.runId;
    }
    assert.notEqual(nextId, runId);
    const next = h.store.getRun(nextId)!;
    assert.deepEqual(next.intent!.decisions.map(d => d.source.id), change === "new instruction" ? ["human"] : []);
    const root = h.store.listSubmissions(nextId)[0]!;
    assert.deepEqual([root.mode, root.round, root.segment], ["full_workflow", 1, 0]);
  });
}

for (const historical of ["clean", "confirmed", "different id", "different text", "human copy", "missing proof"] as const) {
  test(`a binding retains the earlier run's PR receipt across a new freeze, historical decisions: ${historical}`, async t => {
    let legacy: ReturnType<typeof turn>[] = [];
    const h = await harness(`earlier-${historical.replaceAll(" ", "-")}`, {
      actions: [action], pullRequest: true, clientMessageIds: true, probeEvidence: true,
      // Simulate an older build's insert without changing a frozen row or its criteria.
      readIntentSnapshot: (...args) => {
        const snapshot = readWorkflowIntentSnapshot(...args);
        if (!snapshot || !legacy.length) return snapshot;
        const decisions = legacy.map(row => ({
          decision: toMessage(row)!.text, rationale: null, source: { kind: "transcript" as const, id: row.uuid },
        }));
        return freezeWorkflowRunIntent({ ...snapshot, decisions });
      },
    });
    t.after(() => h.stop());
    const path = join(home, h.sessionId + ".jsonl");
    writeFileSync(path, "");
    const first = await runToAction(h, true);
    h.head.sha = "published";
    const packet = await finishAction(h, first, path, 1, true);
    await waitFor(() => h.store.getRun(first)?.status === "completed", "first publication did not complete");
    const bindingId = h.store.getRun(first)!.bindingId;
    const note = turn("summary", continuation, { isCompactSummary: true });
    append(path, note);
    if (historical !== "clean") {
      legacy = [historical === "different id" ? { ...packet, uuid: "human" }
        : historical === "different text" ? turn(packet.uuid, "Change the export format.") : packet, note];
    }
    const again = await h.manager.submit(bindingId, { requestId: "second-review" });
    assert.ok(again.ok);
    legacy = [];
    const runId = again.value.run.id;
    const frozen = h.store.getRun(runId)!.intent!;
    assert.deepEqual(frozen.decisions.map(d => d.source.id),
      historical === "clean" ? [] : [historical === "different id" ? "human" : packet.uuid, note.uuid]);
    await finishAction(h, runId, path, 1, true);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "second publication did not complete");
    if (historical === "human copy") {
      append(path, { ...packet, uuid: "copied-by-human" });
      h.reportWorking();
      h.reportIdle(path);
    }
    if (historical === "missing proof") writeFileSync(path, "");
    const result = await claim(h, path);
    assert.ok(result.claimed);
    if (historical === "clean" || historical === "confirmed") {
      assert.equal(result.state, "already_claimed");
      assert.equal(result.runId, runId);
    } else {
      assert.equal(result.state, "started");
      assert.notEqual(result.runId, runId);
      if (historical === "human copy") {
        assert.deepEqual(h.store.getRun(result.runId)!.intent!.decisions.map(d => d.source.id), ["copied-by-human"]);
      }
    }
    assert.deepEqual(h.store.getRun(runId)!.intent, frozen, "reuse leaves stored intent and its hash intact");
  });
}
