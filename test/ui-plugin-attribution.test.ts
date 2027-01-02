// A plugin's answer or message is the operator's own everywhere, with the plugin's name beside it.
// Every case goes through the real handlers, from the operations route to what the answer releases.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import test, { after, before, beforeEach, type TestContext } from "node:test";
import { GOAL_AMENDMENT_DECISION } from "../src/shared/goal.ts";
import { INTENT_PROPOSAL_DECISION } from "../src/shared/intent.ts";
import { ResidentProfileRevisionSchema, residentLaunchInput } from "../src/shared/residents.ts";
import { isHumanResolvedReview } from "../src/shared/review-item.ts";
import type { ReviewItem, Session, TranscriptMessage } from "../src/shared/types.ts";
import { NO_MISTAKES_REVIEW_WORKFLOW_ID } from "../src/shared/builtin-workflow.ts";
import { WORKFLOW_AUTHORING_APPLY, WORKFLOW_AUTHORING_DECISION } from "../src/shared/workflow-authoring-cards.ts";
import { fakeTranscript } from "./helpers/fake-transcript.ts";
import { seedGitRepo } from "./helpers/git-fixture.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { DASHBOARD, approvedPlugin, operate, type ApprovedPlugin } from "./helpers/ui-plugin-operations.ts";
import { tempDir } from "./temp-root.mjs";

const home = realpathSync(tempDir("ui-plugin-attribution-"));
process.env.MISSION_HOME = join(home, "state");
const { unexpectedActiveSdkDelivery } = await import("./helpers/pending-turn-sender.ts");
const { seedGoal } = await import("./helpers/goal-seed.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const db = await import("../src/server/db.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const registryFlags = await import("../src/shared/feature-flag-registry.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
const { bindIntentNoticeOutbox } = await import("../src/server/intent/notice.ts");
const { fileIntentProposal } = await import("../src/server/intent/proposals.ts");
const { savePlan } = await import("../src/server/plans/store.ts");
const { planAuthority } = await import("../src/server/plans/authority.ts");
const residents = await import("../src/server/residents/store.ts");
const { uiPluginStore } = await import("../src/server/ui-plugins/store.ts");
const { sendAsPlugin } = await import("../src/server/ui-plugins/caller.ts");
const { attributeTranscript } = await import("../src/server/transcript-attribution.ts");
const { followPluginMessages, pluginTurns, prunePluginMessages } = await import("../src/server/ui-plugins/messages.ts");
const { workflowReviewDecision } = await import("../src/server/workflows/context.ts");

after(() => {
  bindIntentNoticeOutbox(null);
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

before(ensureNativeStateLockAddon);
/** Named here so a line that sends it is not taken for a secret, which would hide this file from a review. */
const AGENT_HEADER = "x-harness-token";
const flag = (id: string, enabled: boolean) => assert.ok(flags.applyFeatureFlagIntent({ kind: "flag", id, enabled }).ok);
let n = 0;
let plugin: ApprovedPlugin;
let acme: { id: string; name: string };
beforeEach(async () => {
  for (const id of [registryFlags.PLUGINS_FLAG_ID, registryFlags.EDITABLE_INTENT_FLAG_ID, registryFlags.RELAYED_GOAL_FLAG, registryFlags.WORKFLOW_MCP_AUTHORING_FLAG_ID]) flag(id, true);
  plugin = await approvedPlugin(uiPluginStore(), home, `acme-${++n}`);
  acme = { id: plugin.id, name: "Acme Board" };
});

function fixture(t: TestContext) {
  const registry = new Registry();
  const stopCredentials = maintainScoutSessionCredentials(registry);
  const reviews = new ReviewManager(registry);
  const delivered: string[] = [];
  const queued: string[] = [];
  const sdk = {
    ...unexpectedActiveSdkDelivery,
    send: async (_id: string, turn: { text: string }, guard?: () => string | null) => {
      assert.equal(guard?.() ?? null, null);
      delivered.push(turn.text);
      return "started";
    },
    sendWhenIdle: async (_id: string, turn: { text: string }) => { delivered.push(turn.text); return "started" as const; },
  } as unknown as import("../src/server/sdk/supervisor.ts").SdkSupervisor;
  const transcript = fakeTranscript();
  const turns = new PendingTurnManager(registry, sdk, { idleSettleMs: 0, messagesFor: () => null });
  turns.start();
  const workflows = new WorkflowManager(registry);
  const personas = new PersonaManager(registry, workflows.store);
  const tasks = new TaskManager(registry);
  const app = buildApp({ registry, reviews, tasks, workflows, personas, queues: new QueueManager(registry), sdkSessions: sdk, pendingTurns: turns,
    authorizeSessionControl: async () => true });
  t.after(async () => { turns.stop(); await workflows.stop(); stopCredentials(); });
  const session = (name: string, initialState: "starting" | "idle" = "starting"): Session =>
    registry.registerSdkSession({ id: `sdk:${name}-${++n}`, agent: "claude", name, cwd: home, agentSessionId: `native-${n}`, initialState });
  const asAgent = (path: string, body: unknown, who: Session) => app.request(path, {
    method: "POST", body: JSON.stringify(body),
    headers: { host: DASHBOARD.host, "content-type": "application/json", [AGENT_HEADER]: ensureToken(),
      "x-mission-scout-credential": readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(who.id)}`), "utf8").trim() },
  });
  const fromDashboard = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, { method: "POST", headers: { ...DASHBOARD, ...headers }, body: JSON.stringify(body) });
  /** The plugin's answer, and the question as it is stored afterwards. */
  const answer = async (id: string, part: string, choice: string): Promise<ReviewItem> => {
    const { body } = await operate(app, plugin, "answer-question", { questionId: id, parts: [{ id: part, choices: [choice] }] });
    assert.deepEqual(body, { ok: true, result: {} });
    const live = registry.getReview(id)!;
    assert.deepEqual([live.resolvedBy, live.viaPlugin], ["human", acme]);
    const stored = db.loadReview(id)!;
    assert.deepEqual([stored.status, stored.resolvedBy, stored.viaPlugin], [live.status, "human", acme]);
    assert.ok(isHumanResolvedReview(stored));
    assert.ok(db.loadHumanResolvedReviews(stored.sessionId).some((review) => review.id === id && review.viaPlugin?.name === "Acme Board"));
    return stored;
  };
  return { registry, reviews, tasks, workflows, personas, app, turns, transcript, delivered, queued, session, asAgent, fromDashboard, answer };
}

test("a plan approved through a plugin releases the work, exactly as the dashboard's approval does", async (t) => {
  const f = fixture(t);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  const planned = async () => {
    const id = randomUUID(), repo = join(home, id);
    seedGitRepo(repo, { branch: "main", files: {}, message: "initial", name: "Test", email: "test@example.com", storeIdentity: false });
    f.registry.applyDiscovery([{ syntheticId: id, agent: "claude", name: id, nameSource: "process", cwd: repo, gitRoot: repo, repoRoot: repo, gitBranch: "main", pid: 1, tty: null, terminals: [], startedAt: 1 }]);
    f.registry.applyHook({ agent: "claude", event: "Stop", sessionId: id, cwd: repo, transcriptPath: null, env: {} });
    f.registry.upsertTask(mkTask({ id: `task-${id}`, kind: "plan", status: "running", sessionId: id, repoRoot: repo, worktreePath: repo, baseSha: git(repo, "rev-parse", "HEAD"),
      workflowId: null, planPolicy: { version: 2, storage: "local", commitPlanHtml: true }, planInputs: [] }));
    const authority = planAuthority(f.registry, f.registry.getSession(id)!, "repo-01");
    const { manifest } = await savePlan(authority, { repoSlot: "repo-01", requestId: randomUUID(), slug: "the-plan", expectedRevision: 0,
      files: [{ name: "plan.md", content: "# The plan" }, { name: "plan.html", content: "<h1>The plan</h1>" }] });
    const identity = { repoKey: manifest.repoKey, planId: manifest.planId, revision: 1 };
    const filed = await f.app.request("/mcp/v2/reviews", {
      method: "POST", headers: { host: DASHBOARD.host, "content-type": "application/json", [AGENT_HEADER]: ensureToken() },
      body: JSON.stringify({ env: {}, sessionId: id, cwd: repo, kind: "plan-decisions", title: "Approve the plan", body: "Read it",
        managedPlan: { repoSlot: "repo-01", planId: identity.planId, revision: 1 } }),
    });
    assert.equal(filed.status, 200, await filed.clone().text());
    return { authority, identity, reviewId: (await filed.json() as { id: string }).id };
  };
  const service = f.workflows.localPlanPublication(f.tasks);

  const mine = await planned();
  await assert.rejects(service.publish(mine.authority, mine.identity), /explicit human approval/);
  const stored = await f.answer(mine.reviewId, "approve-final-bundle", "approve");
  assert.equal(service.readiness(mine.identity).state, "approved");
  // Publishing the plan is what lets the work that depends on it start.
  const receipt = await service.publish(mine.authority, mine.identity);
  assert.equal(receipt.reviewId, mine.reviewId);
  assert.equal(service.readiness(mine.identity).state, "published");

  // The dashboard's own click stores the same answer, without the plugin.
  const theirs = await planned();
  const question = f.registry.getReview(theirs.reviewId)!.decisions![0]!;
  const click = await f.fromDashboard(`/api/reviews/${theirs.reviewId}/resolve`, { action: "answer", by: "human", response: stored.response,
    selections: [{ decisionId: question.id, selected: ["approve"], other: null }] });
  assert.equal(click.status, 200, await click.clone().text());
  const byHand = db.loadReview(theirs.reviewId)!;
  assert.equal("viaPlugin" in byHand, false);
  assert.deepEqual([stored.status, stored.response, stored.selections, stored.resolvedBy], [byHand.status, byHand.response, byHand.selections, byHand.resolvedBy]);
  assert.equal(service.readiness(theirs.identity).state, "approved");
});

test("a workflow card, a resident's proposal, and an intent card all take a plugin's answer", async (t) => {
  const f = fixture(t);
  const sent: string[] = [];
  bindIntentNoticeOutbox({ submitIntentNotice: (_id, text) => (sent.push(text), { ok: true }) });

  const author = f.session("author");
  const library = async (operation: string, input: object) => {
    const reply = await f.asAgent("/mcp/workflow-library", { operation, input }, author);
    assert.equal(reply.status, 200, await reply.clone().text());
    return await reply.json() as Record<string, any>;
  };
  const copy = await library("duplicate_workflow", { sourceWorkflowId: NO_MISTAKES_REVIEW_WORKFLOW_ID, name: `Mine ${n}` });
  const asked = await library("request_publish", { workflowId: copy.workflow.id, expectedDraftRevision: copy.draftRevision });
  assert.equal(asked.status, "pending_approval", JSON.stringify(asked));
  await f.answer(asked.reviewId, WORKFLOW_AUTHORING_DECISION, WORKFLOW_AUTHORING_APPLY);
  const published = f.workflows.store.getWorkflowVersion(copy.workflow.id, 1)!.publishedBy;
  assert.equal(published?.source === "session" && published.approvedBy, "human");

  const profileId = `profile-${n}`, runId = `run-${n}`, taskId = `resident-${n}`;
  residents.createResidentProfile({ id: profileId, at: Date.now(), settings: ResidentProfileRevisionSchema.parse({
    identity: { name: "Queue watcher" }, persona: { personaId: "" }, instructions: { markdown: "Check every hour." } }) });
  residents.reserveResidentRun({ id: runId, profileId, profileRevision: 1, taskId, launchRequestId: `launch-${n}`, launchInput: residentLaunchInput("/repo", ""),
    repoSpelling: "/repo", persona: null, runInstructions: "", at: Date.now() });
  residents.markResidentRunLaunched(runId, null);
  const resident = f.session("resident");
  f.registry.upsertTask(mkTask({ id: taskId, kind: "resident", status: "running", sessionId: resident.id, repoRoot: "/repo" }));
  const proposed = await f.asAgent("/mcp/residents/instructions/proposals",
    { changes: [{ target: "profile", title: "Half-hourly", find: "every hour", replace: "every 30 minutes" }] }, resident);
  assert.equal(proposed.status, 200, await proposed.clone().text());
  await f.answer((await proposed.json() as { reviewId: string }).reviewId, "q", "o0");
  assert.equal(residents.getResidentProfile(profileId)!.settings.instructions.markdown, "Check every 30 minutes.");

  const builder = f.session("builder");
  f.registry.captureAcceptedPrompt(builder.id, "Ship the parser", builder.agentSessionId!);
  f.registry.resolveGoal(builder.id, { objective: "Ship the parser", text: "Ship the parser", source: "model", relationship: "initial",
    rationale: "opening request", objectiveVersion: 1, resolvedPromptRevision: 1, pendingPrompts: [] }, "Ship the parser");
  f.registry.upsertTask(mkTask({ id: `built-${n}`, sessionId: builder.id, status: "running", worktreePath: builder.cwd }));
  assert.equal(fileIntentProposal(f.registry, f.reviews, { sessionId: builder.id, source: "session", proposed: "Write the docs", instruction: "the docs matter more", objectiveVersion: 1 }).kind, "filed");
  await f.answer(f.registry.openIntentProposal(noteKeyFor(builder))!.reviewId, INTENT_PROPOSAL_DECISION, "accept");
  assert.equal(f.registry.getGoal(builder.id)?.objective, "Write the docs");
  assert.equal(sent.length, 1, "the session hears of its new intent");
});

test("a Goal card takes Keep from a plugin, and its confirmation still needs Mission Control's own window", async (t) => {
  const f = fixture(t);
  const controller = f.session("controller"), target = f.session("target", "idle");
  f.registry.setSessionControlEnabled(controller.id, true);
  f.registry.upsertTask(mkTask({ id: `goal-${n}`, kind: "ship", status: "running", sessionId: target.id, repoRoot: home }));
  seedGoal(f.registry, target.id, { objective: "Limit voice to two minutes.", prompt: "Limit voice to two minutes.", promptRevision: 1, objectiveVersion: 1, resolvedPromptRevision: 1, relationship: "initial" });
  const proposed = await f.asAgent("/mcp/session-control/act", { sessionId: target.id,
    command: { action: "propose_goal_amendment", text: "Use five.", edit: { replaces: "two", replacement: "five" } } }, controller);
  const { amendmentReviewId: id } = await proposed.json() as { amendmentReviewId: string };
  assert.ok(id);
  const confirmed = await operate(f.app, plugin, "answer-question", { questionId: id, parts: [{ id: GOAL_AMENDMENT_DECISION, choices: ["confirm"] }] });
  assert.deepEqual(confirmed, { status: 403, body: { ok: false, code: "refused", error: "Confirm the amendment in the desktop app." } });
  assert.equal(f.registry.getReview(id)?.status, "pending");
  await f.answer(id, GOAL_AMENDMENT_DECISION, "decline");
  assert.equal(f.registry.getGoal(target.id)?.objective, "Limit voice to two minutes.");
});

test("a question's answer reaches the agent and a workflow as the operator's, and its name outlives the plugin", async (t) => {
  const f = fixture(t);
  const asker = f.session("asker");
  const ask = () => f.reviews.create(asker.id, "input", "Which database?", "Which database?", [{ id: "q", question: "Which database?", options: [{ id: "0", label: "Staging" }, { id: "1", label: "Local" }] }]);
  const byPlugin = ask();
  const stored = await f.answer(byPlugin.id, "q", "0");
  assert.match(stored.response!, /→ Staging/);
  const byHand = ask();
  assert.equal((await f.fromDashboard(`/api/reviews/${byHand.id}/resolve`, { action: "answer", by: "human", response: stored.response, selections: stored.selections })).status, 200);
  const fromPlugin = workflowReviewDecision(db.loadReview(byPlugin.id)!);
  assert.match(fromPlugin.decision, /→ Staging/);
  assert.deepEqual(fromPlugin, { ...workflowReviewDecision(db.loadReview(byHand.id)!), source: { kind: "review", id: byPlugin.id } });

  const again = await operate(f.app, plugin, "answer-question", { questionId: byPlugin.id, parts: [{ id: "q", choices: ["1"] }] });
  assert.deepEqual(again, { status: 409, body: { ok: false, code: "refused", error: "This question has already been answered." } });
  assert.equal(db.loadReview(byPlugin.id)!.response, stored.response);

  assert.ok((await uiPluginStore().remove(plugin.id)).ok);
  assert.deepEqual(db.loadReview(byPlugin.id)!.viaPlugin, acme);
});

test("a plugin's answer that arrives as another one settles the question is refused, not taken for that one", async (t) => {
  const f = fixture(t);
  const { id } = f.reviews.create(f.session("asker").id, "input", "Go?", "Go?", null);
  // Past the operation's own check, which both had passed while the question was open.
  const answer = (response: string) => sendAsPlugin(f.app, acme, randomUUID(), "POST", `/api/reviews/${id}/resolve`, { action: "answer", response, by: "human" });
  const replies = await Promise.all([answer("Yes"), answer("No")]);
  assert.deepEqual(replies.map(({ status }) => status).sort(), [200, 409]);
  const lost = replies.findIndex(({ status }) => status === 409);
  assert.deepEqual(await replies[lost]!.json(), { error: "This question has already been answered." });
  assert.equal(db.loadReview(id)!.response, ["No", "Yes"][lost]);
});

test("a plugin's name that cannot be read leaves the answer and the message without one", async (t) => {
  const f = fixture(t);
  const { id } = f.reviews.create(f.session("asker").id, "input", "Go?", "Go?", null);
  await operate(f.app, plugin, "answer-question", { questionId: id, text: "Yes" });
  for (const stored of ["{", "null", '{"id":1,"name":"Acme Board"}']) {
    db.openDb().prepare("UPDATE reviews SET via_plugin = ? WHERE id = ?").run(stored, id);
    const review = db.loadReview(id)!;
    assert.deepEqual([review.response, "viaPlugin" in review], ["Yes", false], stored);
  }
});

test("no request can claim a plugin for itself, and every other answerer is stored as before", async (t) => {
  const f = fixture(t);
  const asker = f.session("asker"), controller = f.session("controller");
  const ask = () => f.reviews.create(asker.id, "input", "Go?", "Go?", null).id;
  const body = { action: "answer", response: "Yes", viaPlugin: acme, remote: { viaPlugin: acme } };
  const stored = (id: string) => {
    const review = db.loadReview(id)!;
    return [review.status, review.resolvedBy, "viaPlugin" in review];
  };

  const mine = ask();
  assert.equal((await f.fromDashboard(`/api/reviews/${mine}/resolve`, { ...body, by: "human" }, { "x-mission-operation-surface": "plugin" })).status, 200);
  assert.deepEqual(stored(mine), ["answered", "human", false]);

  f.registry.inviteForeman(asker.id);
  const foreman = ask();
  const reply = await f.app.request(`/api/reviews/${foreman}/resolve`, { method: "POST", body: JSON.stringify({ ...body, by: "foreman" }),
    headers: { host: DASHBOARD.host, "content-type": "application/json", [AGENT_HEADER]: ensureToken(), "x-mission-operation-actor": "foreman" } });
  assert.equal(reply.status, 200, await reply.clone().text());
  assert.deepEqual(stored(foreman), ["answered", "foreman", false]);

  f.registry.setSessionControlEnabled(controller.id, true);
  const delegated = ask();
  assert.equal((await f.asAgent("/mcp/session-control/act", { sessionId: asker.id, command: { action: "resolve_review", reviewId: delegated, resolution: { action: "answer", response: "Yes" } } }, controller)).status, 200);
  assert.deepEqual(stored(delegated), ["answered", `session:${controller.id}`, false]);

  // Home's own answers, and anything else holding the token, come in as they always did.
  const token = ask();
  assert.equal((await f.app.request(`/api/reviews/${token}/resolve`, { method: "POST", body: JSON.stringify({ ...body, by: "human" }),
    headers: { ...DASHBOARD, [AGENT_HEADER]: ensureToken() } })).status, 403);
  assert.deepEqual(stored(token), ["pending", null, false]);
});

const until = async (what: string, check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), what);
};

test("a message waits its turn with the plugin's name, reaches the agent once, and its turn is the operator's", async (t) => {
  const f = fixture(t);
  const busy = f.session("busy");
  f.registry.applyDriverEvent(busy.id, { kind: "state", state: "working", activity: null });
  const requestId = randomUUID();
  const message = { sessionId: busy.id, text: "Run the tests" };
  const first = await operate(f.app, plugin, "send-message", message, { requestId });
  assert.deepEqual(first, { status: 200, body: { ok: true, result: {} } });
  const waiting = db.listPendingTurns(noteKeyFor(busy));
  assert.deepEqual(waiting.map(({ text, viaPlugin }) => [text, viaPlugin]), [["Run the tests", acme]]);
  assert.deepEqual(f.registry.getSession(busy.id)?.pendingTurns?.map(({ viaPlugin }) => viaPlugin), [acme], "the window sees it too");
  // A retry, and one after the plugin is turned off.
  assert.deepEqual(await operate(f.app, plugin, "send-message", message, { requestId }), first);
  await uiPluginStore().setEnabled(plugin.id, false);
  assert.deepEqual(await operate(f.app, plugin, "send-message", message, { requestId }), first);
  assert.equal(db.listPendingTurns(noteKeyFor(busy)).length, 1);

  f.registry.applyDriverEvent(busy.id, { kind: "state", state: "idle", activity: null });
  await until("the message was not delivered", () => f.delivered.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(f.delivered, ["Run the tests"], "delivered as it was written, once");
  const rows = db.openDb().prepare("SELECT note_key, plugin_id, plugin_name FROM ui_plugin_messages WHERE plugin_id = ?").all(plugin.id).map((row) => ({ ...row }));
  assert.deepEqual(rows, [{ note_key: noteKeyFor(busy), plugin_id: plugin.id, plugin_name: "Acme Board" }]);
});

test("a message whose record cannot be written is put back in the queue, and goes out once it can", async (t) => {
  const f = fixture(t);
  const busy = f.session("busy");
  f.registry.applyDriverEvent(busy.id, { kind: "state", state: "working", activity: null });
  await operate(f.app, plugin, "send-message", { sessionId: busy.id, text: "Run the tests" });
  const d = db.openDb();
  d.exec("CREATE TEMP TRIGGER no_record BEFORE INSERT ON ui_plugin_messages BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  t.after(() => d.exec("DROP TRIGGER IF EXISTS no_record"));
  const queue = () => db.listPendingTurns(noteKeyFor(busy)).map(({ state, lastError }) => [state, lastError]);
  f.registry.applyDriverEvent(busy.id, { kind: "state", state: "idle", activity: null });
  await until("the failure was not recorded", () => queue().some(([, error]) => error !== null));
  assert.deepEqual(queue(), [["queued", "disk full"]]);
  assert.deepEqual(f.delivered, [], "nothing was sent without its record");

  d.exec("DROP TRIGGER no_record");
  f.registry.applyDriverEvent(busy.id, { kind: "state", state: "working", activity: null });
  f.registry.applyDriverEvent(busy.id, { kind: "state", state: "idle", activity: null });
  await until("the message was not delivered", () => f.delivered.length > 0);
  assert.deepEqual(f.delivered, ["Run the tests"]);
});

test("in the conversation, a plugin's turn carries its name and nothing that makes it somebody else's", async () => {
  const { reservePluginMessage } = await import("../src/server/ui-plugins/messages.ts");
  const transcript = fakeTranscript();
  const key = `conversation-${++n}`;
  const conversation = transcript.conversation(key);
  const before = transcript.append("before", "Run the tests", 900);
  reservePluginMessage(conversation, "Run the tests", acme, 1_000);
  const turn = transcript.append("turn", "Run the tests", 1_100);
  const later = transcript.append("later", "Run the tests", 9_000);
  const plain: TranscriptMessage = { ...turn };
  const read = () => attributeTranscript("a-session", [before, turn, later], null, undefined, conversation);
  assert.deepEqual(read(), [before, { ...plain, viaPlugin: acme }, later]);

  // It stays once the plugin is gone, and moves with the conversation when it gets its own id.
  await uiPluginStore().remove(plugin.id);
  assert.deepEqual([...pluginTurns(conversation, [turn]).values()], [acme]);
  followPluginMessages("another-session", key, "elsewhere");
  assert.equal(pluginTurns(conversation, [turn]).size, 1, "only a session id becoming its native id is a move");
  followPluginMessages(key, key, `${key}-native`);
  assert.equal(pluginTurns(conversation, [turn]).size, 0);
  assert.deepEqual([...pluginTurns(transcript.conversation(`${key}-native`), [turn]).values()], [acme]);

  assert.equal(prunePluginMessages(null, Date.now()), 0);
  assert.equal(prunePluginMessages([`${key}-native`], Date.now()) >= 0, true);
  assert.equal(pluginTurns(transcript.conversation(`${key}-native`), [turn]).size, 1, "a live conversation keeps its rows");
  assert.ok(prunePluginMessages([], Date.now()) > 0);
  assert.equal(pluginTurns(transcript.conversation(`${key}-native`), [turn]).size, 0);
});
