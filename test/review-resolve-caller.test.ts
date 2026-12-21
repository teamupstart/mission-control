import { after, test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import type { Session } from "../src/shared/types.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Who `POST /api/reviews/:id/resolve` lets an answer be recorded as
// (docs/plans/remote-control-sdk-sessions, section 8.3). `human` belongs to the operator's
// dashboard or a voice answer the voice router has bound to the card; `foreman` needs the
// machine token. A session's shell, a bare curl and a token-carrying tool cannot answer as the
// operator, and nothing without the token can answer as Foreman.

process.env.MISSION_HOME = tempDir("mission-review-resolve-caller-");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { DASHBOARD_ONLY_ANSWER, FOREMAN_ANSWER_NEEDS_TOKEN, reviewResolveRefusal } =
  await import("../src/server/operator-caller.ts");

type TaskManager = import("../src/server/tasks.ts").TaskManager;
type QueueManager = import("../src/server/queue.ts").QueueManager;

openDb();
after(() => closeDb());
const TOKEN = ensureToken();

const BARE = { host: "127.0.0.1:7317", "content-type": "application/json" };
/** What the dashboard's own fetch carries: the browser marks it same-origin. */
const DASHBOARD = { ...BARE, "sec-fetch-site": "same-origin" };
/** The other dashboard shape `isOperatorDashboardRequest` accepts: an Origin naming the daemon. */
const DASHBOARD_ORIGIN = { ...BARE, origin: "http://127.0.0.1:7317" };
const TOKEN_HEADERS = { ...BARE, "x-harness-token": TOKEN };
const FOREMAN = { ...TOKEN_HEADERS, "x-mission-operation-actor": "foreman" };

let seq = 0;
function harness() {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const app = buildApp({ registry, reviews, tasks: {} as TaskManager, queues: {} as QueueManager });
  const n = ++seq;
  const discovered = {
    syntheticId: `proc:ttys20${n}:${n}:0`,
    agent: "claude",
    name: "work",
    nameSource: "process",
    cwd: `/repo/resolve-caller-${n}`,
    gitBranch: "main",
    pid: 5000 + n,
    tty: `ttys20${n}`,
    terminals: [mkMuxHandle({ session: "s", windowName: "w", windowIndex: 0, paneId: `%${n}` })],
    startedAt: 0,
  } as DiscoveredSession;
  registry.applyDiscovery([discovered]);
  const session = registry.getSession(discovered.syntheticId) as Session;
  // Foreman's own invite gate is a separate rule; invite so this file tests only the caller.
  registry.setForemanInvite(session.id, "dispatch");
  const review = reviews.create(session.id, "input", "Which linter?", "biome or eslint");
  const resolve = (headers: Record<string, string>, body: Record<string, unknown>) =>
    app.request(`/api/reviews/${review.id}/resolve`, { method: "POST", headers, body: JSON.stringify(body) });
  return { registry, review, resolve };
}

const ANSWER = { action: "answer", response: "biome" };

async function refused(res: Response, sentence: string) {
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: sentence });
}

test("the dashboard answers a card as the operator", async () => {
  const { registry, review, resolve } = harness();
  const res = await resolve(DASHBOARD, ANSWER);
  assert.equal(res.status, 200, await res.clone().text());
  const settled = registry.getReview(review.id);
  assert.equal(settled?.status, "answered");
  assert.equal(settled?.resolvedBy, "human");
});

test("a dashboard request that names the daemon's own origin answers too", async () => {
  const { registry, review, resolve } = harness();
  assert.equal((await resolve(DASHBOARD_ORIGIN, { action: "dismiss" })).status, 200);
  assert.equal(registry.getReview(review.id)?.status, "dismissed");
});

test("a bare local request cannot answer as the operator, by default or by name", async () => {
  const { registry, review, resolve } = harness();
  await refused(await resolve(BARE, ANSWER), DASHBOARD_ONLY_ANSWER);
  await refused(await resolve(BARE, { ...ANSWER, by: "human" }), DASHBOARD_ONLY_ANSWER);
  // Every action records who settled the card, so a dismissal is refused the same way.
  await refused(await resolve(BARE, { action: "dismiss" }), DASHBOARD_ONLY_ANSWER);
  assert.equal(registry.getReview(review.id)?.status, "pending", "the card is untouched");
});

test("a request from another site's page cannot answer as the operator", async () => {
  const { registry, review, resolve } = harness();
  await refused(await resolve({ ...BARE, origin: "https://example.com", "sec-fetch-site": "cross-site" }, ANSWER),
    DASHBOARD_ONLY_ANSWER);
  assert.equal(registry.getReview(review.id)?.status, "pending");
});

test("the machine token does not make an answer the operator's, even beside browser headers", async () => {
  const { registry, review, resolve } = harness();
  await refused(await resolve(TOKEN_HEADERS, ANSWER), DASHBOARD_ONLY_ANSWER);
  await refused(await resolve({ ...DASHBOARD, "x-harness-token": TOKEN }, ANSWER), DASHBOARD_ONLY_ANSWER);
  await refused(await resolve({ ...DASHBOARD, "x-mission-operation-actor": "agent" }, ANSWER), DASHBOARD_ONLY_ANSWER);
  assert.equal(registry.getReview(review.id)?.status, "pending");
});

test("Foreman answers with the machine token", async () => {
  const { registry, review, resolve } = harness();
  const res = await resolve(FOREMAN, { ...ANSWER, by: "foreman" });
  assert.equal(res.status, 200, await res.clone().text());
  const settled = registry.getReview(review.id);
  assert.equal(settled?.status, "answered");
  assert.equal(settled?.resolvedBy, "foreman");
});

test("an answer as Foreman without the machine token is refused, from anywhere", async () => {
  const { registry, review, resolve } = harness();
  await refused(await resolve({ ...BARE, "x-mission-operation-actor": "foreman" }, { ...ANSWER, by: "foreman" }),
    FOREMAN_ANSWER_NEEDS_TOKEN);
  await refused(await resolve(DASHBOARD, { ...ANSWER, by: "foreman" }), FOREMAN_ANSWER_NEEDS_TOKEN);
  await refused(await resolve({ ...BARE, "x-harness-token": "not-the-token" }, { ...ANSWER, by: "foreman" }),
    FOREMAN_ANSWER_NEEDS_TOKEN);
  assert.equal(registry.getReview(review.id)?.status, "pending");
});

/** The rule alone, on a request the route would build its context from. */
async function refusalFor(headers: Record<string, string>, by: Parameters<typeof reviewResolveRefusal>[1], voice: boolean) {
  const probe = new Hono();
  probe.post("/probe", (c) => c.json({ refusal: reviewResolveRefusal(c, by, voice) }));
  const res = await probe.request("/probe", { method: "POST", headers });
  return ((await res.json()) as { refusal: string | null }).refusal;
}

test("a voice answer the voice router bound to the card still answers as the operator", async () => {
  // The route passes `nativeVoice` only after `beginNativeSubmission` accepted the card's claim,
  // which itself requires an operator caller; the guard honours that proof as it stands.
  assert.equal(await refusalFor(BARE, "human", true), null);
  assert.equal(await refusalFor(BARE, "human", false), DASHBOARD_ONLY_ANSWER);
});

test("a delegated session-control actor is left to its own grant check", async () => {
  // `session:<id>` is set only by the verified control endpoint (test/session-control.test.ts
  // covers its grant and its refusal of a forged `by`), never from the request body.
  assert.equal(await refusalFor(BARE, "session:abc", false), null);
});
