import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { ReviewItem, Session } from "../src/shared/types.ts";
import type { SessionIntentRead } from "../src/shared/intent.ts";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { INTENT_PROPOSAL_DECISION } from "../src/shared/intent.ts";
import { INTENT_MAX } from "../src/shared/protocol.ts";
import { tempDir } from "./temp-root.mjs";

// The intent card's HTTP surfaces (docs/plans/editable-intent, phase 2): the review answer route
// (operator only, contract C9; desktop label for an armed click, C7), the accept route's refusal
// while a card is open, the stop-asking switch and its `mctl` door, the Intent tab's read, the
// session tools' routes, and `mctl` answering a card through `/dispatch/answers`.

const home = realpathSync(tempDir("mission-intent-proposals-http-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const db = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { bindIntentNoticeOutbox } = await import("../src/server/intent/notice.ts");
const { fileIntentProposal } = await import("../src/server/intent/proposals.ts");
const { HomeDispatchIntentStopAskingResultSchema } = await import("../src/shared/home-dispatch.ts");
const { mkTask, mkMuxHandle } = await import("./helpers/session-fixture.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");

after(() => {
  bindIntentNoticeOutbox(null);
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const CLICK = "0b9f2a52-31c4-4a8e-9a3e-6f1d2f9c3e11";
const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
const registry = new Registry();
const reviews = new ReviewManager(registry);
const app = buildApp({
  registry, reviews, tasks: new TaskManager(registry), queues: new QueueManager(registry),
  workflowRouter: createTestWorkflowRouter(),
  authorizeSessionControl: async (input) => input.requestId === CLICK && input.intentClick === true,
});
const operator = { host: "127.0.0.1:7317", "content-type": "application/json" };
const agent = { ...operator, "x-harness-token": ensureToken() };
/** The operator's dashboard fetch, which the browser marks same-origin: the only `human` answerer. */
const dashboard = { ...operator, "sec-fetch-site": "same-origin" };
const cli = { ...agent, "x-harness-surface": "cli" };
const sent: string[] = [];
bindIntentNoticeOutbox({ submitIntentNotice: (_id, text) => (sent.push(text), { ok: true }) });

const setFlag = (id: string, enabled: boolean) =>
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id, enabled }).ok, true);
beforeEach(() => {
  // Return to the shipped default after any test that disabled the flag.
  db.setAppConfig(APP_CONFIG_ENTRIES.featureFlags, { enableAll: false, overrides: { "headless-mode": true } });
  flags.reloadFeatureFlags();
  sent.length = 0;
});

/** A judged SDK session with intent "Ship the parser" and a running task. */
function opened(name: string): { session: Session; taskId: string } {
  const session = registry.registerSdkSession({ id: `sdk:${name}`, agent: "claude", name, cwd: `/wt/${name}`, agentSessionId: `agent:${name}` });
  registry.captureAcceptedPrompt(session.id, "Ship the parser", `agent:${name}`);
  registry.resolveGoal(session.id, {
    objective: "Ship the parser", text: "Ship the parser", source: "model", relationship: "initial",
    rationale: "opening request", objectiveVersion: 1, resolvedPromptRevision: 1, pendingPrompts: [],
  }, "Ship the parser");
  const taskId = `task-${name}`;
  registry.upsertTask(mkTask({ id: taskId, sessionId: session.id, status: "running", worktreePath: session.cwd }));
  return { session, taskId };
}

function card(session: Session, proposed = "Write the docs"): ReviewItem {
  const filed = fileIntentProposal(registry, reviews, {
    sessionId: session.id, source: "session", proposed, instruction: "the docs matter more", objectiveVersion: 1,
  });
  assert.equal(filed.kind, "filed");
  return registry.getReview(registry.openIntentProposal(noteKeyFor(session))!.reviewId)!;
}

const post = (path: string, body: unknown, headers: Record<string, string> = operator, method = "POST") =>
  app.request(path, { method, headers, body: JSON.stringify(body) });
const resolve = (id: string, choice: "accept" | "keep", extra: Record<string, unknown> = {}, headers: Record<string, string> = dashboard) =>
  post(`/api/reviews/${id}/resolve`, {
    action: "answer", by: "human",
    selections: [{ decisionId: INTENT_PROPOSAL_DECISION, selected: [choice], other: null }], ...extra,
  }, headers);
const history = (s: Session) => db.loadSessionIntentChanges(noteKeyFor(s));

test("only the operator answers a card through the review route; an armed click is labelled desktop", async () => {
  const { session } = opened("resolve");
  const review = card(session);
  const refused = await resolve(review.id, "accept", {}, agent);
  assert.equal(refused.status, 403);
  const foreman = await resolve(review.id, "accept", {}, { ...dashboard, "x-mission-operation-actor": "foreman" });
  assert.equal(foreman.status, 403);
  assert.equal(registry.getReview(review.id)?.status, "pending");

  const res = await resolve(review.id, "accept", { intentText: "Write the user docs", intentClick: CLICK });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(registry.getGoal(session.id)?.objective, "Write the user docs");
  const [row] = history(session);
  assert.deepEqual([row!.origin, row!.source, row!.actor, row!.surface, row!.clicked], ["proposal_accepted", "session", "human", "desktop", true]);
  assert.equal(sent.length, 1);

  const { session: other } = opened("resolve-browser");
  const second = card(other);
  assert.equal((await resolve(second.id, "accept", { intentClick: "11111111-2222-4333-8444-555555555555" })).status, 200);
  assert.equal(history(other)[0]!.surface, "browser", "an unarmed click id is a browser answer");
});

test("an intent text past the limit is refused before anything is read", async () => {
  const { session } = opened("too-long");
  const review = card(session);
  assert.equal((await resolve(review.id, "accept", { intentText: "x".repeat(INTENT_MAX + 1) })).status, 400);
  assert.equal(registry.getReview(review.id)?.status, "pending");
});

test("Accept intent as is answers 409 naming the card while one is open", async () => {
  const { session } = opened("accept-held");
  const review = card(session);
  const res = await post(`/api/sessions/${encodeURIComponent(session.id)}/goal/accept`, {});
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { reviewId: string }).reviewId, review.id);
});

test("the Intent tab's read carries the open card and the task's switch; the switch is the operator's", async () => {
  const { session, taskId } = opened("switch");
  const review = card(session);
  const read = async () => (await (await app.request(`/api/sessions/${encodeURIComponent(session.id)}/intent`, { headers: operator })).json()) as SessionIntentRead;
  let body = await read();
  assert.deepEqual([body.proposal?.reviewId, body.proposal?.proposed], [review.id, "Write the docs"]);
  assert.deepEqual([body.stopAsking.taskId, body.stopAsking.enabled], [taskId, false]);

  const path = `/api/tasks/${taskId}/intent-stop-asking`;
  assert.equal((await post(path, { enabled: true, sessionId: session.id }, agent, "PUT")).status, 403);
  assert.equal((await post(path, { enabled: true, sessionId: session.id, extra: 1 }, operator, "PUT")).status, 400);
  const granted = await post(path, { enabled: true, sessionId: session.id, intentClick: CLICK }, operator, "PUT");
  assert.equal(granted.status, 200, await granted.clone().text());
  body = await read();
  assert.equal(body.stopAsking.enabled, true);
  const [row] = history(session);
  assert.deepEqual([row!.origin, row!.surface], ["stop_asking_granted", "desktop"]);

  setFlag("editable-intent", false);
  assert.equal((await post(path, { enabled: false, sessionId: session.id }, operator, "PUT")).status, 404);
});

test("the session tools read the intent and file a proposal for the calling session", async (t) => {
  t.after(maintainScoutSessionCredentials(registry));
  const { session } = opened("tools");
  const { session: other } = opened("tools-other");
  // The signed Registry credential each session's MCP bridge sends: it, not the body, names the proposer.
  const credentialOf = (id: string) => {
    const path = sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(id)}`);
    t.after(() => rmSync(path, { force: true }));
    return readFileSync(path, "utf8").trim();
  };
  const own = { ...agent, "x-mission-scout-credential": credentialOf(session.id) };
  const foreign = { ...agent, "x-mission-scout-credential": credentialOf(other.id) };
  const caller = { env: {}, sessionId: session.agentSessionId, cwd: session.cwd };
  assert.equal((await post("/mcp/intent/read", caller, operator)).status, 401);
  const read = await post("/mcp/intent/read", caller, agent);
  assert.equal(read.status, 200, await read.clone().text());
  assert.equal(((await read.json()) as { intent: string }).intent, "Ship the parser");

  // The machine token alone, or another session's credential naming this one, proposes nothing.
  const change = { ...caller, proposedIntent: "Parse and format", reason: "the formatter is needed" };
  assert.equal((await post("/mcp/intent/propose", change, agent)).status, 403);
  assert.equal((await post("/mcp/intent/propose", change, foreign)).status, 403);
  assert.equal(registry.openIntentProposal(noteKeyFor(session)), null);
  assert.equal(registry.openIntentProposal(noteKeyFor(other)), null);

  const proposed = await post("/mcp/intent/propose", change, own);
  assert.equal(proposed.status, 200, await proposed.clone().text());
  assert.equal(((await proposed.json()) as { kind: string }).kind, "filed");
  const open = registry.openIntentProposal(noteKeyFor(session));
  assert.equal(registry.getReview(open!.reviewId)?.intentProposal?.source, "session");

  const same = await post("/mcp/intent/propose", { ...caller, proposedIntent: "Ship the parser", reason: "no change" }, own);
  assert.equal(same.status, 409);
  // Re-spacing the current wording changes nothing either: it is refused, and does not join the open card.
  const respaced = await post("/mcp/intent/propose", { ...caller, proposedIntent: "  Ship  the parser\r\n", reason: "no change" }, own);
  assert.equal(respaced.status, 409);
  assert.match(((await respaced.json()) as { error: string }).error, /already the intent/);
  assert.deepEqual(registry.getReview(open!.reviewId)?.intentProposal?.alternatives, []);
  setFlag("editable-intent", false);
  assert.equal((await post("/mcp/intent/read", caller, agent)).status, 404);
  assert.equal((await post("/mcp/intent/propose", { ...caller, proposedIntent: "Other", reason: "why" }, own)).status, 404);
});

// ---- mctl -------------------------------------------------------------------------------

const repo = join(home, "repo");
mkdirSync(repo, { recursive: true });
execFileSync("git", ["init", "-q", repo]);

/** A task `mctl` started, with a live, judged terminal session whose intent is "Ship the parser". */
function mctlTask(id: string): Session {
  const sessionId = `w-${id}`;
  registry.applyDiscovery([{
    syntheticId: sessionId, agent: "claude", name: sessionId, nameSource: "process", cwd: join(home, "worker", id), gitBranch: "feature",
    pid: 1, tty: "ttys1", terminals: [mkMuxHandle({ session: sessionId, windowName: "w", windowIndex: 0, paneId: `%${id}` })],
    startedAt: 0,
  } as DiscoveredSession]);
  registry.upsertTask(mkTask({ id, title: id, status: "running", kind: "ship", repoRoot: repo, sessionId, createdAt: 1_000, updatedAt: 1_000 }));
  db.openDb().prepare(`UPDATE tasks SET origin_surface = 'mctl', origin_repo = ? WHERE id = ?`).run(repo, id);
  registry.inviteForeman(sessionId);
  registry.captureAcceptedPrompt(sessionId, "Ship the parser", noteKeyFor(registry.getSession(sessionId)!));
  registry.resolveGoal(sessionId, {
    objective: "Ship the parser", text: "Ship the parser", source: "model", relationship: "initial",
    rationale: "opening request", objectiveVersion: 1, resolvedPromptRevision: 1, pendingPrompts: [],
  }, "Ship the parser");
  return registry.getSession(sessionId)!;
}

const answer = (body: Record<string, unknown>, headers: Record<string, string> = cli, sessionId = "mctl") =>
  post("/dispatch/answers", { sessionId, cwd: repo, fromForm: true, ...body }, headers);

test("mctl answers an intent card with Accept and its text, logged as mctl", async () => {
  const session = mctlTask("mctl-accept");
  const review = card(session);
  const res = await answer({ action: "answer", taskId: "mctl-accept", reviewId: review.id, option: "Accept", text: "Write the user docs" });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(registry.getGoal(session.id)?.objective, "Write the user docs");
  assert.equal(registry.getReview(review.id)?.resolvedBy, "mctl");
  const [row] = history(session);
  assert.deepEqual([row!.origin, row!.actor, row!.surface, row!.clicked], ["proposal_accepted", "mctl", "mctl", true]);
});

test("mctl keeps the current intent; a home session is sent to the dashboard", async () => {
  const session = mctlTask("mctl-keep");
  const review = card(session);
  const homeCaller = await answer({ action: "answer", taskId: "mctl-keep", reviewId: review.id, option: "Keep current intent" }, agent, "home-x");
  assert.notEqual(homeCaller.status, 200);
  assert.equal(registry.getReview(review.id)?.status, "pending");
  const res = await answer({ action: "answer", taskId: "mctl-keep", reviewId: review.id, option: "Keep current intent" });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(registry.getGoal(session.id)?.objective, "Ship the parser");
  assert.equal(db.loadIntentProposal(review.id)?.outcome, "kept");
});

test("mctl turns the stop-asking switch through its own door", async () => {
  const session = mctlTask("mctl-switch");
  const path = `/dispatch/tasks/mctl-switch/intent-stop-asking?repo=${encodeURIComponent(repo)}`;
  assert.equal((await post(path, { enabled: true }, agent)).status, 403, "a home session is refused");
  const res = await post(path, { enabled: true }, cli);
  assert.equal(res.status, 200, await res.clone().text());
  const body = HomeDispatchIntentStopAskingResultSchema.parse(await res.json());
  assert.equal(body.stopAsking.enabled, true);
  const [row] = history(session);
  assert.deepEqual([row!.origin, row!.actor, row!.surface], ["stop_asking_granted", "mctl", "mctl"]);
  setFlag("editable-intent", false);
  assert.equal((await post(path, { enabled: false }, cli)).status, 404);
});
