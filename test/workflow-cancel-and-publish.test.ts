import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { WORKFLOW_INBOX_CARDS_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { PULL_REQUEST_SKILL } from "../src/shared/skills.ts";
import { listPendingTurns, openDb, upgradeDatabaseToCurrentSchema } from "../src/server/db.ts";
import { Registry, noteKeyFor } from "../src/server/registry.ts";
import { daemonAuthorOf, PendingTurnManager } from "../src/server/pending-turns.ts";
import { checkoutPublishable } from "../src/server/git/working-tree.ts";
import { provisionSessionScoutCredential } from "../src/server/scouts/submission-auth.ts";
import { ensureToken } from "../src/server/auth.ts";
import { workflowAttentionMoves } from "../src/shared/workflow-recovery-moves.ts";
import { buildApp } from "../src/server/routes.ts";
import { ReviewManager } from "../src/server/reviews.ts";
import { QueueManager } from "../src/server/queue.ts";
import { WorkflowManager } from "../src/server/workflows/manager.ts";
import { WorkflowStore } from "../src/server/workflows/store.ts";
import { MAX_PUBLISH_ATTEMPTS, PublishHandoffRetrier } from "../src/server/workflows/publish-handoff.ts";
import { BUILTIN_WORKFLOWS } from "../src/server/workflows/builtin-workflows.ts";
import { TaskManager } from "./helpers/task-manager-fixture.ts";
import { unexpectedActiveSdkDelivery } from "./helpers/pending-turn-sender.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { overrideFeatureFlag } from "./helpers/feature-flag-override.ts";
import { tempDir } from "./temp-root.mjs";

test("schema 175 upgrades to an empty durable handoff queue and can reopen", () => {
  const db = new DatabaseSync(":memory:");
  try {
    upgradeDatabaseToCurrentSchema(db);
    db.exec("DROP TABLE workflow_publish_handoffs; PRAGMA user_version = 175");
    upgradeDatabaseToCurrentSchema(db);
    assert.ok(Number(db.prepare("PRAGMA user_version").get()?.user_version) >= 176);
    upgradeDatabaseToCurrentSchema(db);
    assert.deepEqual(db.prepare("SELECT * FROM workflow_publish_handoffs").all(), []);
  } finally {
    db.close();
  }
});

function checkout() {
  const root = tempDir("workflow-publish-");
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c",
    "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args]);
  git("init", "-q", "-b", "task");
  git("commit", "--allow-empty", "-qm", "start");
  return { root, git };
}

test("without an upstream the probe distinguishes unknown, remotely reachable and local-only commits", async () => {
  const { root, git } = checkout();
  assert.equal(await checkoutPublishable(root), null);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  assert.equal(await checkoutPublishable(root), false);
  git("commit", "--allow-empty", "-qm", "local work");
  assert.equal(await checkoutPublishable(root), true);
});

function fixture(t: TestContext, failed = false) {
  const flag = overrideFeatureFlag(t, WORKFLOW_INBOX_CARDS_FLAG_ID, true);
  const { root, git } = checkout();
  git("update-ref", "refs/heads/base", "HEAD");
  git("branch", "--set-upstream-to=base", "task");
  const registry = new Registry();
  const session = registry.registerSdkSession({ id: "sdk:" + randomUUID(), name: "Owner", agent: "claude",
    agentSessionId: randomUUID(), cwd: root, repoRoot: root, gitRoot: root });
  const noteKey = noteKeyFor(session);
  const store = new WorkflowStore();
  const workflowVersionId = BUILTIN_WORKFLOWS[0]!.definition.currentVersionId!;
  const bind = (repoRoot: string) => store.insertBinding({ id: randomUUID(), workflowVersionId, noteKey, sessionId: session.id,
    sessionAgent: session.agent, sessionName: "Owner", sessionCwd: root, sessionRepoRoot: root, repoRoot,
    triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 1, now: Date.now() });
  const binding = bind("");
  const sibling = bind("/other");
  const seed = () => store.createInitialSubmission({ id: randomUUID(), binding, intent: FIXTURE_RUN_INTENT,
    triggerSource: "manual", triggerKey: randomUUID(), now: Date.now() },
  { id: randomUUID(), triggerSource: "manual", triggerKey: randomUUID(), context: {}, evidence: {}, now: Date.now() });
  const { run } = seed();
  if (failed) store.setRunState(run.id, "failed", "failed_outcome", null);
  else store.blockForRoundLimit(run);
  const state = { available: true, afterCommitThrows: false, skillAvailable: true };
  const outbox: Pick<PendingTurnManager, "submitDaemonTurn"> = {
    submitDaemonTurn(id, create) {
      assert.equal(id, session.id);
      if (state.available) {
        create(noteKey, Date.now());
        if (state.afterCommitThrows) throw new Error("refresh failed");
      }
      return { ok: state.available, pasted: false, submitVerified: false };
    },
  };
  const workflows = new WorkflowManager(registry, store, {
    publishOutbox: () => outbox,
    requireSkill(owner, skill) {
      assert.equal(owner.id, session.id);
      assert.equal(skill, PULL_REQUEST_SKILL);
      if (!state.skillAvailable) return { ok: false, message: "PR skill disabled" };
      return { ok: true, command: "/custom-publish" };
    },
  });
  t.after(() => workflows.stop());
  const pendingTurns = new PendingTurnManager(registry, {
    ...unexpectedActiveSdkDelivery, holdsDelivery: () => true, sendWhenIdle: async () => null,
  });
  t.after(() => pendingTurns.stop());
  const app = buildApp({ registry, workflows, pendingTurns, tasks: new TaskManager(registry), queues: new QueueManager(registry),
    reviews: new ReviewManager(registry) });
  const requestId = randomUUID();
  const post = (body: object = { requestId }, action = "cancel-and-publish", surface = "inbox") =>
    app.request("/api/workflow-runs/" + run.id + "/" + action, { method: "POST", body: JSON.stringify(body),
      headers: { host: "localhost", "content-type": "application/json", "x-mission-operation-surface": surface } });
  const dirty = () => writeFileSync(join(root, "work"), "change");
  const events = () => store.listEvents(run.id).filter(e => e.kind === "recovery_move").map(e => e.payload);
  return { app, flag, store, workflows, registry, session, run, seed, binding, sibling, requestId, state, post, dirty, events,
    git, outbox, pendingTurns, turns: () => listPendingTurns(noteKey), receipt: () => store.publishHandoff(requestId) };
}

test("run-scoped Continue and Push each queue and attribute once, rejecting foreign, replaced and archived owners", async t => {
  const f = fixture(t);
  f.pendingTurns.start();
  const post = (kind: "continue" | "push", sessionId = f.session.id) =>
    f.app.request("/api/sessions/" + encodeURIComponent(sessionId) + "/inbox-message", {
      method: "POST", body: JSON.stringify({ kind, runId: f.run.id }),
      headers: { host: "localhost", "content-type": "application/json", "x-mission-operation-surface": "inbox" },
    });
  assert.ok(f.session.cwd);
  const other = f.registry.registerSdkSession({ id: "sdk:" + randomUUID(), name: "Other", agent: "claude",
    agentSessionId: randomUUID(), cwd: f.session.cwd });
  assert.equal((await post("push", other.id)).status, 409);
  assert.equal(listPendingTurns(noteKeyFor(other)).length, 0);
  const original = f.session.agentSessionId;
  f.session.agentSessionId = randomUUID();
  assert.equal((await post("continue")).status, 409);
  assert.equal(listPendingTurns(noteKeyFor(f.session)).length, 0);
  f.session.agentSessionId = original;
  assert.deepEqual(f.events(), []);

  const expected = [];
  for (const move of ["continue", "push"] as const) {
    const response = await post(move);
    assert.equal(response.status, 200, await response.clone().text());
    expected.push({ actor: "operator", surface: "inbox", move });
    assert.deepEqual(f.events(), expected);
    assert.equal(f.turns().length, expected.length);
  }
  f.store.archiveBindingAndCancel(f.binding.id, Date.now());
  assert.equal((await post("push")).status, 409);
  assert.deepEqual(f.events(), expected);
  assert.equal(f.turns().length, 2);
});

test("an inbox message refuses a run whose conversation changed while reading the body", async t => {
  const f = fixture(t);
  f.pendingTurns.start();
  const nextKey = randomUUID();
  const request = new Request("http://localhost/api/sessions/" + encodeURIComponent(f.session.id) + "/inbox-message", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ kind: "push", runId: f.run.id }),
  });
  const readBody = request.text.bind(request);
  t.mock.method(request, "text", () => {
    f.registry.applyDriverEvent(f.session.id, { kind: "bound", agentSessionId: nextKey, transcriptPath: null, modelId: null, pid: null });
    return readBody();
  });
  const response = await f.app.request(request);
  assert.equal(f.registry.getSession(f.session.id)?.agentSessionId, nextKey);
  assert.equal(response.status, 409);
  assert.deepEqual(listPendingTurns(nextKey), []);
  assert.deepEqual(f.turns(), []);
  assert.deepEqual(f.events(), []);
});

test("Run again attributes the failed run once and leaves the replacement run untouched", async t => {
  const f = fixture(t, true);
  // Create the replacement in the store without starting background capture or reviewer work.
  let replacement: ReturnType<typeof f.seed> | undefined;
  t.mock.method(f.workflows, "enqueueSubmit", () => {
    const idempotent = !!replacement;
    replacement ??= f.seed();
    return { ok: true, value: replacement, idempotent };
  });
  const submit = () => f.app.request("/api/workflow-bindings/" + f.binding.id + "/submit", {
    method: "POST", body: JSON.stringify({ requestId: f.requestId }),
    headers: { host: "localhost", "content-type": "application/json" },
  });
  const response = await submit();
  assert.equal(response.status, 202);
  const nextId = (await response.json()).run.id;
  assert.notEqual(nextId, f.run.id);
  assert.equal((await submit()).status, 200);
  assert.deepEqual(f.events(), [{ actor: "operator", surface: "runs", move: "run-again" }]);
  assert.deepEqual(f.store.listEvents(nextId).filter(e => e.kind === "recovery_move"), []);
});

test("ordinary submissions after completed or cancelled runs have no recovery attribution", async t => {
  for (const [status, phase] of [["completed", "complete"], ["cancelled", "binding_archived"]] as const) {
    const f = fixture(t);
    f.store.setRunState(f.run.id, status, phase, null);
    t.mock.method(f.workflows, "enqueueSubmit", () => ({ ok: true, value: f.seed() }));
    const response = await f.app.request("/api/workflow-bindings/" + f.binding.id + "/submit", {
      method: "POST", body: JSON.stringify({ requestId: f.requestId }),
      headers: { host: "localhost", "content-type": "application/json" },
    });
    assert.equal(response.status, 202);
    assert.deepEqual(f.events(), []);
  }
});

async function assertRefused(f: ReturnType<typeof fixture>, status: number, code: string, message: string,
  requestId: string = f.requestId) {
  const response = await f.post({ requestId });
  assert.equal(response.status, status);
  const body = await response.json();
  assert.equal(body.code, code);
  assert.equal(body.error, message);
  assert.equal(f.store.getBinding(f.binding.id)?.state, "active");
  assert.equal(f.store.activeRunForBinding(f.binding.id)?.id, f.run.id);
  assert.equal(f.receipt(), null);
  assert.deepEqual(f.events(), []);
  assert.equal(f.turns().length, 0);
}

test("a missing PR skill refuses publication before cancelling or detaching", async t => {
  const f = fixture(t);
  f.dirty();
  f.state.skillAvailable = false;
  await assertRefused(f, 422, "workflow_unsupported_mode", "PR skill disabled");
});

test("another run cannot replay a publication request or displace the original receipt", async t => {
  const first = fixture(t);
  first.dirty();
  assert.equal((await first.post()).status, 200);
  const receipt = first.receipt();
  assert.equal(receipt?.outcome, "queued");
  const second = fixture(t);
  second.dirty();
  await assertRefused(second, 409, "workflow_conflict", "That request belongs to another run.", first.requestId);
  assert.deepEqual(first.receipt(), receipt);
  assert.equal(first.turns().length, 1);
});

test("an unavailable session, missing action or slot, and packet errors leave the binding active", async t => {
  const f = fixture(t);
  f.dirty();
  const writing = f.workflows.pullRequestWriting;
  const message = "The PR action or repository assignment is unavailable.";
  const action = t.mock.method(f.store, "getSessionAction", () => null);
  await assertRefused(f, 409, "workflow_conflict", message);
  action.mock.restore();
  const slot = t.mock.method(writing, "repositorySlotForBinding", () => null);
  await assertRefused(f, 409, "workflow_conflict", message);
  slot.mock.restore();
  const packet = t.mock.method(writing, "detachedPublication", () => { throw new Error("packet unavailable"); });
  await assertRefused(f, 409, "workflow_conflict", "Error: packet unavailable");
  packet.mock.restore();
  f.session.agentSessionId = randomUUID();
  await assertRefused(f, 404, "workflow_session_unavailable", "The bound conversation is no longer live.");
});

test("a stale Cancel run label cannot drop new commits, only this binding detaches and a replay queues once", async t => {
  const f = fixture(t);
  const found = f.workflows.run(f.run.id);
  assert.ok(found.kind === "found" && found.detail.summary.attention);
  assert.ok(!found.detail.summary.publishable);
  f.git("commit", "--allow-empty", "-qm", "new work");
  f.state.afterCommitThrows = true;
  const responses = await Promise.all([f.post(), f.post()]);
  const results = await Promise.all(responses.map(r => r.json()));
  assert.deepEqual(results.map(r => r.idempotent).sort(), [false, true]);
  assert.ok(results.every(r => r.published && r.outcome === "queued"), JSON.stringify(results));
  assert.equal(f.store.getBinding(f.binding.id)?.state, "archived");
  assert.equal(f.store.getBinding(f.sibling.id)?.state, "active");
  assert.equal(f.store.getRun(f.run.id)?.status, "cancelled");
  assert.equal(f.workflows.runEndedReason(f.run.id), "operator_cancel_and_publish");
  assert.deepEqual(f.events(), [{ actor: "operator", surface: "inbox", move: "cancel-and-publish" }]);
  assert.equal(f.turns().length, 1);
  const turn = f.turns()[0]!;
  assert.equal(daemonAuthorOf(turn), "workflow");
  assert.match(turn.text, /operator cancelled the run and detached the workflow/);
  assert.match(turn.text, /no longer owns publication/);
  assert.match(turn.text, /\/custom-publish/);
  assert.match(turn.text, /repoSlot repo-01/);
  assert.match(turn.text, /# Pull Request/);
  assert.equal(f.receipt()?.attempts, 1);
});

test("a queued publication stays with its original conversation while ordinary messages follow the session", async t => {
  const f = fixture(t);
  f.pendingTurns.start();
  f.dirty();
  assert.equal((await (await f.post()).json()).outcome, "queued");
  const packet = f.turns()[0]!;
  const message = f.pendingTurns.submit(f.session.id, "ordinary message").pendingTurn!;
  const nextKey = randomUUID();
  f.registry.applyDriverEvent(f.session.id, { kind: "bound", agentSessionId: nextKey, transcriptPath: null, modelId: null, pid: null });
  assert.deepEqual(listPendingTurns(nextKey).map(turn => turn.id), [message.id]);
  assert.deepEqual(f.turns(), [packet]);
});

test("signed MCP reads the shared list, sends its exact cancel request and replays the queued result", async t => {
  const f = fixture(t);
  const session = f.session;
  const episode = f.registry.workEpisodeForSession(session.id);
  assert.ok(episode && session.cwd);
  const files = provisionSessionScoutCredential({ sessionId: session.id, episodeId: episode.episodeId, taskId: null,
    pid: session.pid, agentSessionId: session.agentSessionId, cwd: session.cwd });
  t.after(() => { for (const path of files) rmSync(path, { force: true }); });
  const headers = { host: "localhost", "content-type": "application/json", "x-harness-token": ensureToken(),
    "x-mission-scout-credential": readFileSync(files[0]!, "utf8").trim() };
  const mcp = (path: string, body: object) => f.app.request("/mcp/workflows/" + path,
    { method: "POST", headers, body: JSON.stringify(body) });
  const response = await mcp("read", { runId: f.run.id });
  assert.equal(response.status, 200);
  const detail = await response.json();
  const moves = workflowAttentionMoves(detail, { publishable: null, canMessage: true });
  assert.deepEqual(detail.attentionMoves, moves);
  const request = moves.at(-1)!.request;
  assert.equal(request?.action, "cancel-and-publish");
  f.dirty();
  const body = { request };
  const act = await mcp("act", body);
  assert.equal(act.status, 200, await act.clone().text());
  assert.equal((await act.json()).outcome, "queued");
  assert.equal((await (await mcp("act", body)).json()).idempotent, true);
  assert.equal(f.turns().length, 1);
  assert.deepEqual(f.events(), [{ actor: `session:${session.id}`, surface: "mcp", move: "cancel-and-publish" }]);
});

test("clean and explicitly opted-out checkouts detach without queuing", async t => {
  for (const publish of [true, false]) {
    const f = fixture(t);
    if (!publish) f.dirty();
    const result = await (await f.post({ requestId: f.requestId, publish })).json();
    assert.equal(result.published, false);
    assert.equal(result.reason, publish ? "nothing_to_publish" : "opted_out");
    assert.equal(f.workflows.runEndedReason(f.run.id), "operator_cancel");
    assert.equal(f.store.getBinding(f.binding.id)?.state, "archived");
    assert.equal(f.turns().length, 0);
    assert.equal((await f.post({ requestId: randomUUID() })).status, 409);
  }
});

test("a live session without a message channel still detaches and does not receive a packet", async t => {
  const f = fixture(t);
  f.dirty();
  Object.assign(f.session, { runtime: "terminal" });
  const result = await (await f.post()).json();
  assert.equal(result.reason, "cannot_message");
  assert.equal(f.store.getBinding(f.binding.id)?.state, "archived");
  assert.equal(f.turns().length, 0);
});

test("a failed run hands off dirty work without rewriting its outcome or cancelling a newer run", async t => {
  const f = fixture(t, true);
  f.dirty();
  assert.equal((await (await f.post()).json()).published, true);
  assert.equal(f.store.getRun(f.run.id)?.status, "failed");
  assert.equal(f.store.getBinding(f.binding.id)?.state, "archived");
  assert.match(f.turns()[0]!.text, /after this run ended/);
  const stale = fixture(t, true);
  const next = stale.seed();
  assert.equal((await stale.post()).status, 409);
  assert.equal(stale.store.getBinding(stale.binding.id)?.state, "active");
  assert.equal(stale.store.activeRunForBinding(stale.binding.id)?.id, next.run.id);
});

test("a failed outbox submit survives archival, retries from SQLite and records both attempts", async t => {
  const f = fixture(t);
  f.dirty();
  f.state.available = false;
  assert.equal((await (await f.post()).json()).outcome, "pending");
  assert.equal(f.store.getBinding(f.binding.id)?.state, "archived");
  assert.equal(f.turns().length, 0);
  f.state.available = true;
  const retrier = new PublishHandoffRetrier(new WorkflowStore(), f.registry, () => f.outbox);
  retrier.tick();
  retrier.tick();
  assert.equal(f.turns().length, 1);
  assert.equal(f.receipt()?.attempts, 2);
  assert.equal(f.store.listEvents(f.run.id).filter(e => e.kind === "publish_handoff_attempt").length, 2);
  assert.equal((await (await f.post()).json()).published, true);
});

test("persistent outbox failures stop at the attempt limit and release the run from the pending queue", async t => {
  const f = fixture(t);
  f.dirty();
  f.state.available = false;
  assert.equal((await (await f.post()).json()).reason, "outbox_unavailable");
  const retrier = new PublishHandoffRetrier(f.store, f.registry, () => f.outbox);
  for (let i = 1; i < MAX_PUBLISH_ATTEMPTS - 1; i++) retrier.tick();
  assert.equal(f.receipt()?.outcome, "pending");
  retrier.tick();
  f.state.available = true;
  retrier.tick();
  assert.equal(f.receipt()?.attempts, MAX_PUBLISH_ATTEMPTS);
  assert.equal(f.store.pendingPublishHandoffs().some(row => row.runId === f.run.id), false);
  const replay = await (await f.post()).json();
  assert.equal(replay.outcome, "abandoned");
  assert.equal(replay.reason, "retry_exhausted");
  assert.equal(replay.published, false);
  assert.equal(f.turns().length, 0);
  const history = f.store.listEvents(f.run.id).filter(e => e.kind.startsWith("publish_handoff_"));
  assert.equal(history.length, MAX_PUBLISH_ATTEMPTS);
  assert.equal(history.at(-1)?.kind, "publish_handoff_abandoned");
});

test("a refused publication records the scrubbed outbox error and remains retryable", async t => {
  const f = fixture(t);
  f.dirty();
  const submit = t.mock.method(f.outbox, "submitDaemonTurn", () => ({
    ok: false, pasted: false, submitVerified: false, error: "queue refused Bearer sample-private-value",
  }));
  assert.equal((await (await f.post()).json()).reason, "outbox_error");
  const event = f.store.listEvents(f.run.id).find(e => e.kind === "publish_handoff_attempt");
  assert.match(JSON.stringify(event?.payload), /queue refused/);
  assert.doesNotMatch(JSON.stringify(event?.payload), /sample-private-value/);
  submit.mock.restore();
  new PublishHandoffRetrier(f.store, f.registry, () => f.outbox).tick();
  assert.equal(f.receipt()?.outcome, "queued");
  assert.equal(f.turns().length, 1);
});

test("pre-commit errors record a scrubbed diagnostic and remain retryable", async t => {
  const f = fixture(t);
  f.dirty();
  const submit = t.mock.method(f.outbox, "submitDaemonTurn", () => {
    throw new Error("queue write failed with Bearer sample-private-value");
  });
  assert.equal((await (await f.post()).json()).reason, "outbox_error");
  const event = f.store.listEvents(f.run.id).find(e => e.kind === "publish_handoff_attempt");
  assert.match(JSON.stringify(event?.payload), /queue write failed/);
  assert.doesNotMatch(JSON.stringify(event?.payload), /sample-private-value/);
  submit.mock.restore();
  new PublishHandoffRetrier(f.store, f.registry, () => f.outbox).tick();
  assert.equal(f.receipt()?.outcome, "queued");
  assert.equal(f.turns().length, 1);
});

test("a retry abandons an evicted or replaced conversation", async t => {
  for (const changed of [true, false]) {
    const f = fixture(t);
    f.dirty();
    f.state.available = false;
    await f.post();
    const registry = { getSession: () => changed ? { ...f.session, agentSessionId: randomUUID() } : undefined };
    new PublishHandoffRetrier(f.store, registry, () => f.outbox).tick();
    assert.equal(f.receipt()?.outcome, "abandoned");
    assert.equal(f.receipt()?.reason, changed ? "conversation_changed" : "session_removed");
    assert.equal(f.store.listEvents(f.run.id).at(-1)?.kind, "publish_handoff_abandoned");
    assert.equal(f.turns().length, 0);
  }
});

test("the flag gates the route and attribution, and a handoff insert failure rolls back", async t => {
  const f = fixture(t);
  f.flag(false);
  const disabled = await f.post();
  assert.equal(disabled.status, 409);
  assert.equal((await disabled.json()).code, "feature_disabled");
  assert.equal((await f.post({}, "cancel")).status, 400);
  assert.equal((await f.post(undefined, "cancel")).status, 200);
  assert.deepEqual(f.events(), []);
  f.flag(true);
  assert.equal((await f.post({ requestId: f.requestId, publish: "no" })).status, 400);
  const db = openDb();
  db.exec("CREATE TEMP TRIGGER fail_archive BEFORE UPDATE OF state ON workflow_bindings BEGIN SELECT RAISE(ABORT,'abort archive'); END");
  try {
    assert.throws(() => f.store.archiveForPublication(f.binding.id, { requestId: f.requestId, runId: f.run.id,
      noteKey: f.binding.noteKey, sessionId: f.session.id, packet: null, outcome: "none", reason: "opted_out", attempts: 0 }, Date.now()));
  } finally {
    db.exec("DROP TRIGGER fail_archive");
  }
  assert.equal(f.receipt(), null);
  assert.equal(f.store.getBinding(f.binding.id)?.state, "active");
});

test("each recovery route attributes successful moves once and stays quiet outside preview", async t => {
  const f = fixture(t);
  const id = f.run.id;
  const base = "/api/workflow-runs/" + id + "/";
  const delivery = "/api/workflow-deliveries/packet/";
  const target = { expectedSessionId: f.session.id, expectedNoteKey: f.binding.noteKey };
  const routes = [
    ["resubmit", "resubmit", {}, "resubmit"],
    ["resubmit", "resubmit", { resubmitUnchanged: true }, "resubmit-unchanged"],
    ["resubmit", "resubmit", { captureSubmissionId: "capture" }, "retry-repository-capture"],
    ["retry", "retry", {}, "retry"],
    ["grant-rounds", "grantRepairRounds", { rounds: 1 }, "grant-rounds"],
    ["set-nodes-disabled", "setNodesDisabled", { nodeIds: ["judge"], disabled: true }, "set-nodes-disabled"],
    ["prepare-pr", "preparePr", {}, "prepare-pr"],
    ["recheck-inspector", "recheckInspector", {}, "recheck-inspector"],
    ["submissions/sub/evidence-recovery", "recoverEvidence", {}, "recover-evidence"],
    ["submissions/sub/evidence-readiness/retry", "retryEvidenceReadiness", {}, "retry-evidence-readiness"],
    ["submissions/sub/evidence-readiness/override", "overrideEvidenceReadiness",
      { reason: "review anyway", acknowledgedRisk: true }, "override-evidence-readiness"],
    ["restart-full", "restartFull", {}, "restart-full"],
    ["cancel", "cancel", {}, "cancel"],
    [delivery + "retry", "retryDelivery", target, "retry-delivery"],
    [delivery + "resolve", "resolveDelivery", { resolution: "mark_delivered" }, "mark_delivered"],
  ] as const;
  // Rejected bodies must never become recovery receipts on any registered route.
  for (const [path] of routes) {
    const response = await f.app.request(path.startsWith("/") ? path : base + path, {
      method: "POST", headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ requestId: 42 }),
    });
    assert.equal(response.status, 400, path);
  }
  assert.deepEqual(f.events(), []);
  // Exercise route parsing, target selection and the event store without executing reviewer work.
  let idempotent = false;
  for (const method of new Set(routes.map(([, method]) => method))) {
    t.mock.method(f.workflows, method, () => ({ ok: true, idempotent,
      value: method === "retryDelivery" || method === "resolveDelivery" ? { runId: id }
        : { ...f.run, run: f.run }, override: {} }));
  }
  for (const enabled of [false, true]) {
    f.flag(enabled);
    const expected: Array<{ move: string; actor: string; surface: string }> = [];
    for (const [path, , body, move] of routes) {
      const headers = { host: "localhost", "content-type": "application/json",
        ...(move === "retry" ? { "x-mission-operation-actor": "foreman" }
          : move === "cancel" ? { "x-mission-operation-surface": "board" } : {}) };
      for (idempotent of [false, true]) {
        const response = await f.app.request(path.startsWith("/") ? path : base + path, {
          method: "POST", headers, body: JSON.stringify({ requestId: randomUUID(), ...body }),
        });
        assert.equal(response.status, 200, path);
      }
      if (enabled) expected.push({ move, actor: move === "retry" ? "foreman" : "operator",
        surface: move === "retry" ? "foreman" : move === "cancel" ? "session-tab" : "runs" });
    }
    assert.deepEqual(f.events(), expected);
  }
});
