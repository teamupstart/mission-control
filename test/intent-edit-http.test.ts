import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { Session, SessionGoal } from "../src/shared/types.ts";
import type { SessionIntentRead } from "../src/shared/intent.ts";
import { tempDir } from "./temp-root.mjs";

// GET and PUT /api/sessions/:id/intent (docs/plans/editable-intent, phase 1): the Intent tab's
// read and the operator's edit. Behind the `editable-intent` preview flag; the edit is the
// operator's alone (contract C9) and labels its surface `desktop` only for an armed click (C7).

const home = tempDir("mission-intent-edit-http-");
process.env.MISSION_HOME = home;

const { closeDb, openDb, loadSessionIntentChanges } = await import("../src/server/db.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { bindIntentNoticeOutbox } = await import("../src/server/intent/notice.ts");

type ReviewManager = import("../src/server/reviews.ts").ReviewManager;
type TaskManager = import("../src/server/tasks.ts").TaskManager;
type QueueManager = import("../src/server/queue.ts").QueueManager;
type RegistryT = InstanceType<typeof Registry>;

after(() => {
  bindIntentNoticeOutbox(null);
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

openDb();
bindIntentNoticeOutbox({ submitIntentNotice: () => ({ ok: true }) });

const HEADERS = { host: "127.0.0.1:7317", "content-type": "application/json" };
const CLICK = "0b9f2a52-31c4-4a8e-9a3e-6f1d2f9c3e11";

/** The desktop's click check, answering for one armed request id. */
const armed: Array<Record<string, unknown>> = [];
function mkApp(registry: RegistryT): ReturnType<typeof buildApp> {
  return buildApp({
    registry,
    reviews: {} as ReviewManager,
    tasks: {} as TaskManager,
    queues: {} as QueueManager,
    authorizeSessionControl: async (input) => {
      armed.push(input as unknown as Record<string, unknown>);
      return input.requestId === CLICK && input.intentClick === true;
    },
  });
}

function setFlag(enabled: boolean): void {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "editable-intent", enabled }).ok, true);
}

function opened(registry: RegistryT, name: string): Session {
  const s = registry.registerSdkSession({ id: `sdk:${name}`, agent: "claude", name, cwd: `/wt/${name}`, agentSessionId: `agent:${name}` });
  registry.captureAcceptedPrompt(s.id, "Ship the parser", `agent:${name}`);
  registry.resolveGoal(s.id, {
    objective: "Ship the parser", text: "Ship the parser", source: "model", relationship: "initial",
    rationale: "opening request", objectiveVersion: 1, resolvedPromptRevision: 1, pendingPrompts: [],
  }, "Ship the parser");
  return s;
}

const read = (app: ReturnType<typeof buildApp>, id: string) =>
  app.request(`/api/sessions/${encodeURIComponent(id)}/intent`, { headers: HEADERS });
const put = (app: ReturnType<typeof buildApp>, id: string, body: unknown, extra: Record<string, string> = {}) =>
  app.request(`/api/sessions/${encodeURIComponent(id)}/intent`, {
    method: "PUT", headers: { ...HEADERS, ...extra }, body: JSON.stringify(body),
  });

test("with the flag off both routes answer 404 and nothing is written", async () => {
  setFlag(false);
  const registry = new Registry();
  const app = mkApp(registry);
  const s = opened(registry, "flag-off");
  assert.equal((await read(app, s.id)).status, 404);
  const res = await put(app, s.id, { objective: "Something else", expectedObjectiveVersion: 1 });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: "editable-intent" });
  assert.equal(registry.getGoal(s.id)?.objective, "Ship the parser");
});

test("the read carries the Goal, its history, the opening request and the steering notes", async () => {
  setFlag(true);
  const registry = new Registry();
  const app = mkApp(registry);
  assert.equal((await read(app, "sdk:no-such")).status, 404);
  const s = opened(registry, "read");
  const res = await read(app, s.id);
  assert.equal(res.status, 200);
  const body = (await res.json()) as SessionIntentRead;
  assert.equal(body.goal.objective, "Ship the parser");
  assert.deepEqual(body.history.map((c) => c.origin), ["opening"]);
  assert.equal(body.opening, "Ship the parser");
  assert.deepEqual(body.steering, []);
});

test("an agent, a session-control caller and Foreman are refused; nothing is logged", async () => {
  setFlag(true);
  const registry = new Registry();
  const app = mkApp(registry);
  const s = opened(registry, "refused");
  for (const extra of [
    { "x-harness-token": "token" } as Record<string, string>,
    { "x-mission-operation-actor": "agent" },
    { "x-mission-operation-actor": "foreman" },
    { origin: "https://example.invalid" },
  ]) {
    const res = await put(app, s.id, { objective: "Something else", expectedObjectiveVersion: 1 }, extra);
    assert.equal(res.status, 403, JSON.stringify(extra));
  }
  assert.equal(loadSessionIntentChanges(noteKeyFor(s)).length, 1);
});

test("an operator edit from the browser is logged as browser; an armed desktop click as desktop", async () => {
  setFlag(true);
  const registry = new Registry();
  const app = mkApp(registry);
  const s = opened(registry, "surfaces");
  const browser = await put(app, s.id, { objective: "Ship the parser and docs", expectedObjectiveVersion: 1 });
  assert.equal(browser.status, 200);
  const saved = (await browser.json()) as { goal: SessionGoal; notice: string };
  assert.equal(saved.goal.objectiveVersion, 2);
  assert.equal(saved.notice, "sent", "the response says the session was told");
  assert.deepEqual(
    [loadSessionIntentChanges(noteKeyFor(s))[0]!.surface, loadSessionIntentChanges(noteKeyFor(s))[0]!.clicked],
    ["browser", true],
  );

  // An unrecognized click id is not a desktop click: still logged, as browser.
  const unarmed = await put(app, s.id, {
    objective: "Ship the parser, docs and tests", expectedObjectiveVersion: 2, intentClick: "7d2a51f0-8f3c-4a91-b0d4-2b8e6f3c1a90",
  });
  assert.equal(unarmed.status, 200);
  assert.equal(loadSessionIntentChanges(noteKeyFor(s))[0]!.surface, "browser");

  const desktop = await put(app, s.id, { objective: "Ship only the docs", expectedObjectiveVersion: 3, intentClick: CLICK });
  assert.equal(desktop.status, 200);
  assert.equal(loadSessionIntentChanges(noteKeyFor(s))[0]!.surface, "desktop");
  assert.deepEqual(armed.at(-1), { requestId: CLICK, enabled: true, sessionId: s.id, intentClick: true });
});

test("a stale version answers 409 with the current Goal, and a bad body 400", async () => {
  setFlag(true);
  const registry = new Registry();
  const app = mkApp(registry);
  const s = opened(registry, "stale");
  const stale = await put(app, s.id, { objective: "Something else", expectedObjectiveVersion: 4 });
  assert.equal(stale.status, 409);
  const body = (await stale.json()) as { error: string; goal: SessionGoal };
  assert.match(body.error, /changed since you opened it/);
  assert.equal(body.goal.objectiveVersion, 1);
  assert.equal((await put(app, s.id, { objective: "x", revertChangeId: 1, expectedObjectiveVersion: 1 })).status, 400);
  assert.equal((await put(app, "sdk:no-such", { objective: "x", expectedObjectiveVersion: 1 })).status, 404);
});

test("accepting as is records the operator's confirmation only for the operator", async () => {
  setFlag(true);
  const registry = new Registry();
  const app = mkApp(registry);
  const accept = (id: string, extra: Record<string, string> = {}) =>
    app.request(`/api/sessions/${encodeURIComponent(id)}/goal/accept`, { method: "POST", headers: { ...HEADERS, ...extra } });

  const agent = opened(registry, "accept-agent");
  registry.captureAcceptedPrompt(agent.id, "and the lexer", "agent:accept-agent");
  assert.equal((await accept(agent.id, { "x-mission-operation-actor": "foreman" })).status, 200);
  assert.equal(registry.getGoal(agent.id)?.operatorConfirmedVersion, undefined);

  const human = opened(registry, "accept-human");
  registry.captureAcceptedPrompt(human.id, "and the lexer", "agent:accept-human");
  assert.equal((await accept(human.id)).status, 200);
  assert.equal(registry.getGoal(human.id)?.operatorConfirmedVersion, 1);
  assert.equal(typeof registry.getGoal(human.id)?.operatorConfirmedAt, "number");

  // With the flag off the route is today's: no confirmation is recorded.
  setFlag(false);
  const off = opened(registry, "accept-off");
  registry.captureAcceptedPrompt(off.id, "and the lexer", "agent:accept-off");
  assert.equal((await accept(off.id)).status, 200);
  assert.equal(registry.getGoal(off.id)?.operatorConfirmedVersion, undefined);
});
