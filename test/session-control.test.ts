import assert from "node:assert/strict";
import { after, test } from "node:test";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { CONVERSATION_TEXT_MAX_LENGTH, SessionControlActionSchema, type SessionControlAction } from "../src/shared/protocol.ts";
import type { Session, SessionGoal, SessionQueue } from "../src/shared/types.ts";
import type { SessionRequestAnswer } from "../src/server/harness/types.ts";
import type { AnnouncementJob } from "../src/server/voice/speech.ts";
import { unexpectedActiveSdkDelivery } from "./helpers/pending-turn-sender.ts";
import { deferred } from "./helpers/deferred.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import { seedGoal } from "./helpers/goal-seed.ts";

const home = tempDir("mission-session-control-");
process.env.MISSION_HOME = home;
// The request-line cases below have a session voice able to speak (`operatorRequestsMarked`).
await (await import("./helpers/spoken-answers.ts")).assumeSpokenAnswersPossible();
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
const { TaskKillReceipts } = await import("../src/server/task-kill-receipts.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator, provisionSessionScoutCredential } = await import("../src/server/scouts/submission-auth.ts");
const { sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
const {
  closeDb,
  loadHumanResolvedReviews, loadConversationResolvedReviews, createPendingTurn, listPendingTurns,
  claimNextPendingTurn, markPendingTurnUncertain,
} = await import("../src/server/db.ts");
const { upsertSdkSession, getSdkSession } = await import("../src/server/sdk/store.ts");
const { sessionController } = await import("../src/server/session-control.ts");
const { reviewToolResult } = await import("../src/shared/review-item.ts");
const { originOf, forgetInjections } = await import("../src/server/injections.ts");
const { attributeTranscript } = await import("../src/server/transcript-attribution.ts");
const { forgetDelegatedTurnCache, reserveDelegatedTurn } = await import("../src/server/delegated-turns.ts");
const { mkMuxHandle } = await import("./helpers/session-fixture.ts");
const { noteKeyFor } = await import("../src/server/registry.ts");
const { fakeTranscript } = await import("./helpers/fake-transcript.ts");
const { sessionMessages } = await import("../src/server/harness/index.ts");

/**
 * Give the target a real Claude JSONL transcript, read by the production reader, so the route
 * records true send offsets and binding walks the actual file.
 */
function realTranscript(f: ReturnType<typeof fixture>) {
  const path = join(home, `target-${++serial}.jsonl`);
  writeFileSync(path, "");
  const target = f.registry.getSession(f.target.id)!;
  f.registry.applyDriverEvent(f.target.id, { kind: "bound", agentSessionId: target.agentSessionId!, transcriptPath: path, modelId: null, pid: null });
  const conversation = () => {
    const session = f.registry.getSession(f.target.id)!;
    return { key: noteKeyFor(session), transcript: sessionMessages(session) };
  };
  return {
    append(uuid: string, text: string, ts: number) {
      appendFileSync(path, JSON.stringify({ type: "user", uuid, timestamp: new Date(ts).toISOString(), message: { role: "user", content: text } }) + "\n");
    },
    read() {
      const c = conversation();
      assert.ok(c.transcript, "the target's transcript is readable");
      const messages = c.transcript.read.window(c.transcript.path).messages;
      return attributeTranscript(f.target.id, messages, null, undefined, c).map((m) => [m.id, m.originSession?.id ?? m.origin ?? "operator"]);
    },
  };
}
const cleanups: Array<() => void> = [];
after(() => {
  for (const cleanup of cleanups) cleanup();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
let serial = 0;

function fixture(
  authorizeOverride?: import("../src/server/session-control-authorization.ts").AuthorizeSessionControl,
  idleSettleMs = 60_000,
  tasks = {} as import("../src/server/tasks.ts").TaskManager,
) {
  const registry = new Registry();
  cleanups.push(maintainScoutSessionCredentials(registry));
  const make = () => registry.registerSdkSession({ id: `sdk:control-${++serial}`, name: `Session ${serial}`, agent: "claude", cwd: home, agentSessionId: `native-${serial}` });
  const caller = make(); const target = make(); const other = make();
  const paths = [caller, target, other].map((s) => sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(s.id)}`));
  cleanups.push(() => paths.forEach((path) => rmSync(path, { force: true })));
  const credential = readFileSync(paths[0]!, "utf8").trim();
  const messages: Array<{ id: string; text: string }> = [];
  const interrupts: string[] = [];
  const modes: string[] = [];
  const models: Array<{ id: string; model: string }> = [];
  const efforts: Array<{ id: string; effort: string }> = [];
  const answers: Array<{ id: string; requestId: string; answer: SessionRequestAnswer }> = [];
  const stops: string[] = [];
  /** Completions and stops in the order they happened, for ordering assertions across both. */
  const events: string[] = [];
  let stopAccepted = true;
  const sdk = {
    ...unexpectedActiveSdkDelivery,
    send: async (id: string, input: { text: string }, guard?: () => string | null) => {
      assert.equal(guard?.() ?? null, null);
      messages.push({ id, text: input.text }); return "started";
    },
    sendWhenIdle: async () => "started" as const,
    interrupt: async (id: string) => { interrupts.push(id); return "interrupted"; },
    requestStop: (id: string) => { stops.push(id); events.push(`stop:${id}`); return stopAccepted; },
    setPermissionMode: async (_id: string, mode: string) => { modes.push(mode); },
    setModel: async (id: string, model: string) => { models.push({ id, model }); },
    setEffort: async (id: string, effort: string) => { efforts.push({ id, effort }); },
    answer: async (id: string, requestId: string, answer: SessionRequestAnswer) => {
      answers.push({ id, requestId, answer });
      registry.applyDriverEvent(id, { kind: "request_resolved", requestId });
    },
  } as unknown as import("../src/server/sdk/supervisor.ts").SdkSupervisor;
  const reviews = new ReviewManager(registry);
  const pending = new PendingTurnManager(registry, sdk, { idleSettleMs });
  pending.start(); cleanups.push(() => pending.stop());
  reviews.startContinuationRecovery((review, text) => pending.submitReviewContinuation(review.id, review.sessionId, text).ok);
  const queues = new QueueManager(registry);
  const clicks = new Map<string, { sessionId: string; enabled: boolean }>();
  const authorizeSessionControl = authorizeOverride ?? (async (input) => {
    const click = clicks.get(input.requestId); clicks.delete(input.requestId);
    return click?.sessionId === input.sessionId && click?.enabled === input.enabled;
  });
  const app = buildApp({ registry, reviews, queues, tasks, sdkSessions: sdk, pendingTurns: pending, authorizeSessionControl });
  const headers = { host: "localhost", "content-type": "application/json" };
  const agentHeaders = { ...headers, "x-harness-token": ensureToken(), "x-mission-scout-credential": credential };
  /** The operator's dashboard, which the browser marks same-origin: what answers a card as `human`. */
  const dashboard = { ...headers, "sec-fetch-site": "same-origin" };
  const request = (path: string, body: unknown, auth: Record<string, string> = agentHeaders, method = "POST") => app.request(path, { method, headers: auth, body: JSON.stringify(body) });
  const grant = (enabled: boolean) => {
    const requestId = randomUUID(); clicks.set(requestId, { sessionId: caller.id, enabled });
    return request(`/api/sessions/${caller.id}/session-control`, { enabled, requestId }, headers, "PUT");
  };
  const act = (command: SessionControlAction, sessionId = target.id) => request("/mcp/session-control/act", { sessionId, command });
  const refuseStops = () => { stopAccepted = false; };
  return { registry, caller, target, other, credential, messages, interrupts, modes, models, efforts, answers, stops, events, refuseStops, sdk, reviews, pending, request, grant, act, headers, dashboard, agentHeaders, clicks };
}

test("read-only grant permits session inspection but refuses mutations and can be revoked", async () => {
  const f = fixture();
  f.registry.setSessionControlEnabled(f.caller.id, true, "read");
  assert.equal((await f.request("/mcp/session-control/read", { sessionId: f.target.id })).status, 200);
  assert.equal((await f.act({ action: "message", text: "must not send" })).status, 403);
  assert.deepEqual(f.messages, []);
  await f.grant(false);
  const denied = await f.request("/mcp/session-control/read", {});
  assert.equal(denied.status, 403);
  assert.match((await denied.json()).error, /grant read-only access/);
});

test("a headerless local caller cannot enable its own session-control grant", async () => {
  const f = fixture();
  const response = await f.request(`/api/sessions/${f.caller.id}/session-control`, { enabled: true }, f.headers, "PUT");
  assert.equal(response.status, 403);
  assert.equal(f.registry.sessionControlEnabled(f.caller.id), false);
  const forged = await f.request(`/api/sessions/${f.caller.id}/session-control`, { enabled: true, requestId: randomUUID() }, {
    ...f.headers, origin: "http://localhost", "x-mission-operation-actor": "human",
  }, "PUT");
  assert.equal(forged.status, 403);
  assert.equal(f.registry.sessionControlEnabled(f.caller.id), false);
});

test("a private click is bound to its session and setting and is consumed once", async () => {
  const f = fixture();
  const put = (id: string, enabled: boolean, requestId: string) => f.request(`/api/sessions/${id}/session-control`, { enabled, requestId }, f.headers, "PUT");
  for (const [id, enabled] of [[f.other.id, true], [f.caller.id, false]] as const) {
    const requestId = randomUUID(); f.clicks.set(requestId, { sessionId: f.caller.id, enabled: true });
    assert.equal((await put(id, enabled, requestId)).status, 403);
  }
  const requestId = randomUUID(); f.clicks.set(requestId, { sessionId: f.caller.id, enabled: true });
  assert.equal((await put(f.caller.id, true, requestId)).status, 200);
  assert.equal((await f.grant(false)).status, 200);
  assert.equal((await put(f.caller.id, true, requestId)).status, 403);
  assert.equal(f.registry.sessionControlEnabled(f.caller.id), false);
});

test("a conversation replaced while desktop authorization is pending cannot inherit the click", async () => {
  let confirm!: (value: boolean) => void;
  const f = fixture(() => new Promise((resolve) => { confirm = resolve; }));
  const granting = f.grant(true);
  while (!confirm) await delay(1);
  f.registry.beginSessionReset(f.caller.id);
  f.registry.endSessionReset(f.caller.id);
  const newId = `${f.caller.agentSessionId}-replacement`;
  f.registry.applyDriverEvent(f.caller.id, { kind: "bound", agentSessionId: newId, transcriptPath: null, modelId: null, pid: null });
  confirm(true);
  assert.equal((await granting).status, 409);
  assert.equal(f.registry.sessionControlEnabled(f.caller.id), false);
});

test("an authenticated revoke still succeeds when the task changes during authorization", async () => {
  let confirm!: (value: boolean) => void;
  const f = fixture(({ enabled }) => enabled ? Promise.resolve(true) : new Promise((resolve) => { confirm = resolve; }));
  assert.equal((await f.grant(true)).status, 200);
  const before = f.registry.sessionControlIdentity(f.caller.id);
  const revoking = f.grant(false);
  while (!confirm) await delay(1);
  const task = mkTask({ id: `revoke-race-${serial}`, sessionId: f.caller.id, status: "running", repoRoot: home, worktreePath: home });
  f.registry.upsertTask(task);
  assert.notEqual(f.registry.sessionControlIdentity(f.caller.id), before);
  confirm(true);
  assert.equal((await revoking).status, 200);
  f.registry.removeTask(task.id);
  assert.equal(f.registry.sessionControlEnabled(f.caller.id), false);
  assert.equal(f.registry.getSession(f.caller.id)?.sessionControlEnabled, false);
  assert.equal((await f.act({ action: "interrupt" })).status, 403);
});

test("authenticated revokes still refuse a session that stops during authorization", async () => {
  let confirm!: (value: boolean) => void;
  const f = fixture(({ enabled }) => enabled ? Promise.resolve(true) : new Promise((resolve) => { confirm = resolve; }));
  await f.grant(true);
  const revoking = f.grant(false);
  while (!confirm) await delay(1);
  f.registry.markSessionStopping(f.caller.id);
  confirm(true);
  assert.equal((await revoking).status, 409);
  assert.equal(f.registry.sessionControlEnabled(f.caller.id), false);
});

test("control is off for every session, cannot be self-granted, and revocation is immediate", async () => {
  const f = fixture();
  // The route records a send boundary only against a readable target transcript.
  realTranscript(f);
  assert.equal(f.registry.sessionControlEnabled(f.caller.id), false);
  assert.equal((await f.act({ action: "message", text: "must not send" })).status, 403);
  assert.equal((await f.request(`/api/sessions/${f.caller.id}/session-control`, { enabled: true }, f.agentHeaders, "PUT")).status, 403);
  assert.equal((await f.grant(true)).status, 200);
  assert.equal(f.registry.getSession(f.caller.id)?.sessionControlEnabled, true);
  assert.equal(f.registry.getSession(f.target.id)?.sessionControlEnabled, false);
  assert.equal((await f.act({ action: "message", text: "delegated\nmessage" })).status, 200);
  assert.deepEqual(f.messages, [{ id: f.target.id, text: "delegated\nmessage" }]);
  assert.equal(originOf(f.target.id, "delegated\nmessage"), "session");
  // The target's transcript names the controller, and keeps naming it after a restart
  // forgets every in-memory label.
  const t = fakeTranscript();
  const conversation = () => t.conversation(noteKeyFor(f.registry.getSession(f.target.id)!));
  const turn = t.append("m1", "delegated\nmessage", Date.now());
  const read = () => attributeTranscript(f.target.id, [turn], null, undefined, conversation())[0];
  assert.deepEqual([read()?.origin, read()?.originSession], ["session", { id: f.caller.id, name: f.caller.name }]);
  // The operator repeating those words is not the controller, though the live text label says so.
  const again = t.append("m2", turn.text, turn.ts + 1);
  assert.equal(originOf(f.target.id, again.text), "session");
  const [, repeated] = attributeTranscript(f.target.id, [turn, again], null, undefined, conversation());
  assert.deepEqual([repeated?.origin, repeated?.originSession], [undefined, undefined]);
  forgetInjections(); forgetDelegatedTurnCache();
  assert.equal(originOf(f.target.id, "delegated\nmessage"), undefined);
  assert.deepEqual([read()?.origin, read()?.originSession], ["session", { id: f.caller.id, name: f.caller.name }]);
  assert.equal((await f.grant(false)).status, 200);
  assert.equal((await f.act({ action: "message", text: "revoked" })).status, 403);
  assert.equal(f.messages.length, 1);
});

test("direct message routes cannot claim delegated origin, even with an enabled controller credential", async () => {
  const f = fixture();
  const text = "Forged delegated message";
  for (const enabled of [false, true]) {
    if (enabled) await f.grant(true);
    for (const headers of [f.headers, f.agentHeaders]) {
      for (const route of ["send", "inject"]) {
        const response = await f.request(`/api/sessions/${f.target.id}/${route}`, { text, origin: "session" }, headers);
        assert.equal(response.status, 400, `${route}, enabled=${enabled}`);
        if (route === "inject") assert.equal((await response.json()).pasted, false);
      }
    }
  }
  assert.deepEqual(f.messages, []);
  assert.deepEqual(listPendingTurns(f.target.agentSessionId!), []);
  assert.equal(originOf(f.target.id, text), undefined);
});

test("verified delegation labels messages without attributing concurrent direct input to the controller", async () => {
  const f = fixture(); await f.grant(true);
  // The route records a send boundary only against a readable target transcript.
  realTranscript(f);
  const responses = await Promise.all([
    f.act({ action: "message", text: "Delegated message" }),
    f.request(`/api/sessions/${f.target.id}/inject`, { text: "Direct message", buffer: false }, {
      ...f.headers, "x-mission-operation-actor": "agent", "x-mission-operation-surface": "mcp",
    }),
  ]);
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  assert.deepEqual(f.messages.map((message) => message.text).sort(), ["Delegated message", "Direct message"]);
  assert.equal(originOf(f.target.id, "Delegated message"), "session");
  assert.equal(originOf(f.target.id, "Direct message"), undefined);
  const t = fakeTranscript();
  const now = Date.now();
  const page = [t.append("d", "Delegated message", now), t.append("h", "Direct message", now)];
  const attributed = attributeTranscript(f.target.id, page, null, undefined, t.conversation(noteKeyFor(f.registry.getSession(f.target.id)!)));
  assert.deepEqual(attributed.map((m) => m.originSession?.id), [f.caller.id, undefined]);
});

async function grantOther(f: ReturnType<typeof fixture>): Promise<string> {
  const requestId = randomUUID(); f.clicks.set(requestId, { sessionId: f.other.id, enabled: true });
  assert.equal((await f.request(`/api/sessions/${f.other.id}/session-control`, { enabled: true, requestId }, f.headers, "PUT")).status, 200);
  return readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(f.other.id)}`), "utf8").trim();
}

test("identical messages from two controllers each name their own sender", async () => {
  const f = fixture(); await f.grant(true);
  const otherCredential = await grantOther(f);
  const transcript = realTranscript(f);
  const text = "Rebase onto main";
  const sent = Date.now();
  assert.equal((await f.act({ action: "message", text })).status, 200);
  transcript.append("first", text, sent);
  // The second controller sends once the first one's turn is in the transcript.
  assert.equal((await f.request("/mcp/session-control/act", { sessionId: f.target.id, command: { action: "message", text } },
    { ...f.agentHeaders, "x-mission-scout-credential": otherCredential })).status, 200);
  transcript.append("second", text, sent + 1);
  // The operator then repeats the words; a restart forgets every in-memory label.
  transcript.append("third", text, sent + 2);
  forgetInjections(); forgetDelegatedTurnCache();
  assert.deepEqual(transcript.read(), [["first", f.caller.id], ["second", f.other.id], ["third", "operator"]]);
});

test("two controllers sending identical words before either lands credit neither", async () => {
  const f = fixture(); await f.grant(true);
  const otherCredential = await grantOther(f);
  const transcript = realTranscript(f);
  const text = "Ship the hotfix";
  assert.equal((await f.act({ action: "message", text })).status, 200);
  assert.equal((await f.request("/mcp/session-control/act", { sessionId: f.target.id, command: { action: "message", text } },
    { ...f.agentHeaders, "x-mission-scout-credential": otherCredential })).status, 200);
  // The second controller's turn reaches the transcript first.
  const sent = Date.now();
  transcript.append("from-other", text, sent);
  transcript.append("from-caller", text, sent + 1);
  assert.deepEqual(transcript.read(), [["from-other", "operator"], ["from-caller", "operator"]]);
});

test("a delegated delivery that provably did not land labels no later turn", async () => {
  const f = fixture(); await f.grant(true);
  const text = "Retry the migration";
  const send = f.sdk.send;
  // The driver rejects the turn, so `/inject` reports `pasted: false`.
  Object.assign(f.sdk, { send: async () => { throw new Error("driver refused the turn"); } });
  const refused = await f.act({ action: "message", text });
  Object.assign(f.sdk, { send });
  assert.equal(refused.status, 500);
  assert.equal((await refused.json()).pasted, false);
  assert.deepEqual(f.messages, []);
  // The operator then types the same words; nothing the controller tried may claim them.
  const t = fakeTranscript();
  const typed = t.append("operator", text, Date.now());
  const [read] = attributeTranscript(f.target.id, [typed], null, undefined, t.conversation(noteKeyFor(f.registry.getSession(f.target.id)!)));
  assert.deepEqual([read?.origin, read?.originSession], [undefined, undefined]);
});

test("a human send that provably did not land does not cost the controller its label", async () => {
  const f = fixture(); await f.grant(true);
  // The route records a send boundary only against a readable target transcript.
  realTranscript(f);
  const text = "Rebuild the index";
  assert.equal((await f.act({ action: "message", text })).status, 200);
  const send = f.sdk.send;
  // The operator's attempt is refused by the driver, so `/inject` reports `pasted: false`.
  Object.assign(f.sdk, { send: async () => { throw new Error("driver refused the turn"); } });
  const refused = await f.request(`/api/sessions/${f.target.id}/inject`, { text, buffer: false }, {
    ...f.headers, origin: "http://localhost", "x-mission-operation-actor": "human",
  });
  Object.assign(f.sdk, { send });
  assert.equal((await refused.json()).pasted, false);
  const t = fakeTranscript();
  const controller = t.append("controller", text, Date.now());
  const [read] = attributeTranscript(f.target.id, [controller], null, undefined, t.conversation(noteKeyFor(f.registry.getSession(f.target.id)!)));
  assert.deepEqual([read?.origin, read?.originSession?.id], ["session", f.caller.id]);
});

test("a queued human turn the driver did not accept does not cost the controller its label", async (t) => {
  const f = fixture(undefined, 0); await f.grant(true);
  // The route records a send boundary only against a readable target transcript.
  realTranscript(f);
  const key = f.target.agentSessionId!;
  const text = "Run the migration again";
  assert.equal((await f.act({ action: "message", text })).status, 200);
  let calls = 0;
  t.after(() => f.pending.stop());
  // The agent turns busy before the queued turn is handed over: the row is released, unsent.
  t.mock.method(f.sdk, "sendWhenIdle", async () => {
    calls += 1;
    f.pending.stop();
    return null;
  });
  f.registry.applyDriverEvent(f.target.id, { kind: "state", state: "working", activity: null });
  const queued = f.pending.submit(f.target.id, text).pendingTurn!;
  f.registry.applyDriverEvent(f.target.id, { kind: "state", state: "idle", activity: null });
  for (let attempt = 0; attempt < 200 && !(calls > 0 && listPendingTurns(key).find((row) => row.id === queued.id)?.state === "queued"); attempt++) await delay(10);
  assert.equal(calls, 1);
  assert.equal(listPendingTurns(key).find((row) => row.id === queued.id)?.state, "queued");
  const t2 = fakeTranscript();
  const controller = t2.append("controller", text, Date.now());
  const [read] = attributeTranscript(f.target.id, [controller], null, undefined, t2.conversation(noteKeyFor(f.registry.getSession(f.target.id)!)));
  assert.deepEqual([read?.origin, read?.originSession?.id], ["session", f.caller.id]);
});

test("an unsubmitted terminal draft contests a delegated message of the same words", async () => {
  const f = fixture();
  const discovered = {
    syntheticId: `proc:ttys9${++serial}:${serial}:0`, agent: "claude", name: "terminal target", nameSource: "process",
    cwd: home, gitBranch: "main", pid: 7000 + serial, tty: `ttys9${serial}`,
    terminals: [mkMuxHandle({ session: "s", windowName: "w", windowIndex: 0, paneId: `%${serial}` })], startedAt: 0,
  } as unknown as import("../src/server/discovery/correlate.ts").DiscoveredSession;
  f.registry.applyDiscovery([discovered]);
  const terminal = f.registry.getSession(discovered.syntheticId)!;
  assert.notEqual(terminal.runtime, "sdk");
  const t = fakeTranscript();
  const conversation = t.conversation(noteKeyFor(terminal));
  const text = "Draft the release notes";
  // A controller's message to the terminal target is still on its way...
  reserveDelegatedTurn(conversation, text, { id: f.caller.id, name: f.caller.name });
  // ...when the operator pastes the same words without submitting them.
  await f.request(`/api/sessions/${terminal.id}/send`, { text, submit: false }, { ...f.headers, origin: "http://localhost", "x-mission-operation-actor": "human" });
  const page = [t.append("operator", text, Date.now()), t.append("controller", text, Date.now() + 1)];
  const read = attributeTranscript(terminal.id, page, null, undefined, conversation);
  assert.deepEqual(read.map((m) => m.originSession?.id), [undefined, undefined]);
});

test("a human send racing a delegated send of the same words credits neither, in either order", async () => {
  const humanHeaders = { origin: "http://localhost", "x-mission-operation-actor": "human" };
  for (const order of ["controller-first", "human-first"] as const) {
    const f = fixture(); await f.grant(true);
    const text = `Run the parser tests (${order})`;
    const human = () => f.request(`/api/sessions/${f.target.id}/inject`, { text, buffer: false }, { ...f.headers, ...humanHeaders });
    // Neither turn has been written to the target's transcript when the second send starts.
    if (order === "controller-first") {
      assert.equal((await f.act({ action: "message", text })).status, 200);
      assert.equal((await human()).status, 200);
    } else {
      assert.equal((await human()).status, 200);
      assert.equal((await f.act({ action: "message", text })).status, 200);
    }
    const sent = Date.now();
    const t = fakeTranscript();
    // The human's turn is written first, which is exactly the turn a naive walk would credit.
    const page = [t.append("human", text, sent), t.append("controller", text, sent + 1)];
    const read = attributeTranscript(f.target.id, page, null, undefined, t.conversation(noteKeyFor(f.registry.getSession(f.target.id)!)));
    assert.deepEqual(read.map((m) => [m.id, m.originSession?.id]), [["human", undefined], ["controller", undefined]], order);
    assert.equal(read[0]?.origin, undefined, `${order}: the human's turn never reads as delegated`);
  }
});

test("shared machine token, claimed ids, forged signatures and stale episodes do not grant control", async () => {
  const f = fixture(); await f.grant(true);
  assert.equal((await f.request("/mcp/session-control/read", {}, { ...f.agentHeaders, "x-mission-scout-credential": "" })).status, 403);
  assert.equal((await f.request("/mcp/session-control/read", {}, { ...f.agentHeaders, "x-harness-token": "wrong" })).status, 401);
  assert.equal(sessionController(f.registry, f.credential + "tamper"), null);
  assert.equal((await f.request("/mcp/session-control/act", { sessionId: f.target.id, callerId: f.caller.id, command: { action: "interrupt" } })).status, 400);
  const stalePaths = provisionSessionScoutCredential({ sessionId: f.caller.id, taskId: null, episodeId: "old", cwd: home, pid: f.caller.pid, agentSessionId: f.caller.agentSessionId });
  assert.equal(sessionController(f.registry, readFileSync(stalePaths[0]!, "utf8").trim()), null);
  assert.deepEqual(f.interrupts, []);
});

test("reset and daemon replacement revoke the grant without inheriting it", async () => {
  const f = fixture(); await f.grant(true);
  f.registry.beginSessionReset(f.caller.id);
  assert.equal(f.registry.getSession(f.caller.id)?.sessionControlEnabled, false);
  f.registry.endSessionReset(f.caller.id);
  assert.equal((await f.act({ action: "interrupt" })).status, 403);
  await f.grant(true);
  const restored = new Registry();
  restored.registerSdkSession({ id: f.caller.id, name: "restored", agent: "claude", cwd: home, agentSessionId: f.caller.agentSessionId });
  assert.equal(restored.sessionControlEnabled(f.caller.id), false);
});

test("assigning a different task does not carry a controller grant into the new episode", async () => {
  const f = fixture(); await f.grant(true);
  f.registry.upsertTask(mkTask({ id: `assignment-${serial}`, sessionId: f.caller.id, status: "running", repoRoot: home, worktreePath: home }));
  assert.equal(sessionController(f.registry, f.credential), null);
  assert.equal(f.registry.sessionControlEnabled(f.caller.id), false);
  assert.equal(f.registry.getSession(f.caller.id)?.sessionControlEnabled, false);
});

test("reads expose target state and pending reviews; unknown, self, stopping and exited targets disclose nothing", async () => {
  const f = fixture(); await f.grant(true);
  const review = f.reviews.create(f.target.id, "input", "Choose", "Which option?");
  const read = await f.request("/mcp/session-control/read", { sessionId: f.target.id });
  assert.equal(read.status, 200);
  const body = await read.json(); assert.equal(body.session.id, f.target.id); assert.equal(body.reviews[0].id, review.id);
  assert.equal(Object.hasOwn(body, "transcript"), false);
  const listed = await f.request("/mcp/session-control/read", {});
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).sessions.map((s: { id: string }) => s.id).sort(), [f.target.id, f.other.id].sort());
  f.registry.markSessionStopping(f.target.id);
  f.registry.applyDriverEvent(f.other.id, { kind: "exited", reason: "finished", resumable: false });
  assert.equal(f.registry.getSession(f.other.id)?.state, "exited");
  for (const sessionId of ["missing", f.caller.id, f.target.id, f.other.id]) {
    for (const transcript of [false, true]) {
      const refused = await f.request("/mcp/session-control/read", { sessionId, transcript });
      assert.equal(refused.status, 404, `${sessionId}, transcript=${transcript}`);
      assert.deepEqual(await refused.json(), { error: "No such other live session" });
    }
    assert.equal((await f.act({ action: "interrupt" }, sessionId)).status, 404);
  }
  const filtered = await f.request("/mcp/session-control/read", {});
  assert.equal(filtered.status, 200);
  assert.deepEqual(await filtered.json(), { sessions: [] });
});

test("target detail reads avoid building a full registry snapshot", async (t) => {
  const f = fixture(); await f.grant(true);
  const review = f.reviews.create(f.target.id, "input", "Choose", "Which option?");
  f.reviews.create(f.other.id, "input", "Other", "Not this target");
  const snapshot = t.mock.method(f.registry, "snapshot");
  const response = await f.request("/mcp/session-control/read", { sessionId: f.target.id });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.session.id, f.target.id);
  assert.deepEqual(body.reviews.map((item: { id: string }) => item.id), [review.id]);
  assert.equal(snapshot.mock.callCount(), 0);
});

test("optional transcript reads return the target's opening turns and bounded recent conversation", async () => {
  const f = fixture(); await f.grant(true);
  const transcriptPath = join(home, `transcript-${serial}.jsonl`);
  // The existing reader returns small files whole. Cross its byte window so the
  // endpoint's requested tail count is actually exercised instead of that fast path.
  const textFor = (i: number) => `Target turn ${i}: ${"x".repeat(1000)}`;
  writeFileSync(transcriptPath, Array.from({ length: 900 }, (_, i) => JSON.stringify({
    type: "user", uuid: `turn-${i}`, timestamp: new Date(1_000 * i).toISOString(),
    message: { role: "user", content: textFor(i) },
  })).join("\n") + "\n");
  f.registry.applyDriverEvent(f.target.id, {
    kind: "bound", agentSessionId: f.target.agentSessionId!, transcriptPath, modelId: null, pid: null,
  });
  const response = await f.request("/mcp/session-control/read", { sessionId: f.target.id, transcript: true });
  assert.equal(response.status, 200);
  const { session, transcript } = await response.json();
  assert.equal(session.id, f.target.id);
  const expected = [...Array.from({ length: 12 }, (_, i) => i), ...Array.from({ length: 20 }, (_, i) => i + 880)];
  assert.deepEqual(transcript.messages.map((m: { id: string }) => m.id), expected.map((i) => `turn-${i}`));
  assert.deepEqual(transcript.messages.map((m: { text: string }) => m.text), expected.map(textFor));
  assert.equal(transcript.truncated, true);
  assert.equal(transcript.headCount, 12);
});

test("read-only history pages recover turns displaced during an outage and identify unavailable session listings and ended sessions", async () => {
  const f = fixture();
  f.registry.setSessionControlEnabled(f.caller.id, true, "read");
  const t = realTranscript(f);
  const text = "x".repeat(1024);
  for (let i = 0; i < 1200; i++) t.append(`outage-${i}`, text, 1000 * (i + 1));
  const read = (args: object) => f.request("/mcp/session-control/read", args);
  const list = await (await read({ history: "latest" })).json();
  assert.equal(list.history.reason, "historical_session_list_unavailable");
  assert.ok(list.sessions.some((session: { id: string }) => session.id === f.target.id));

  const ids: string[] = [];
  let history: unknown = "latest";
  let pages = 0;
  do {
    const response = await read({ sessionId: f.target.id, history });
    assert.equal(response.status, 200);
    const page = (await response.json()).history;
    assert.equal(page.status, "page");
    assert.ok(page.messages.length <= 20);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 26 * 1024);
    ids.unshift(...page.messages.map((m: { id: string }) => m.id));
    history = page.next;
    pages++;
    assert.ok(pages <= 1200, "every page advances");
  } while (history !== null);
  assert.ok(pages >= 60);
  assert.deepEqual(ids, Array.from({ length: 1200 }, (_, i) => `outage-${i}`));

  t.append("oversized", "x".repeat(65_536), 1_300_000);
  const current = await (await read({ sessionId: f.target.id, history: "latest" })).json();
  assert.equal(current.history.messages[0].truncated, true);
  assert.ok(current.history.next);
  const stale = await read({ sessionId: f.target.id, history: { ...current.history.next, conversationId: "previous-conversation" } });
  assert.deepEqual((await stale.json()).history, { status: "unavailable", reason: "transcript_replaced" });
  f.registry.applyDriverEvent(f.target.id, { kind: "exited", reason: "finished", resumable: false });
  const ended = await read({ sessionId: f.target.id, history: current.history.next });
  assert.equal(ended.status, 404);
  assert.deepEqual(await ended.json(), { history: { status: "unavailable", reason: "no_live_session" } });
  await f.grant(false);
  assert.equal((await read({ sessionId: f.other.id, history: "latest" })).status, 403);
});

test("review answers preserve delegation, ownership, structured choices and continuation delivery", async () => {
  const f = fixture(); await f.grant(true);
  const review = f.reviews.create(f.target.id, "input", "Pick", "Choose a path", [{ id: "path", question: "Path?", options: [{ id: "safe", label: "Safe" }] }]);
  f.reviews.detachWait(review.id, f.target.id);
  const command: SessionControlAction = { action: "resolve_review", reviewId: review.id, resolution: { action: "answer", response: "Safe", selections: [{ decisionId: "path", selected: ["safe"], other: null }], by: "human" } };
  assert.equal((await f.act(command, f.other.id)).status, 404);
  assert.equal(f.registry.getReview(review.id)?.status, "pending");
  assert.equal((await f.act(command)).status, 200);
  const saved = loadConversationResolvedReviews(f.target.id).find((r) => r.id === review.id)!;
  assert.equal(saved.resolvedBy, `session:${f.caller.id}`);
  assert.match(reviewToolResult(saved).text, /Delegated response from session/);
  assert.deepEqual(saved.selections, [{ decisionId: "path", selected: ["safe"], other: null }]);
  assert.equal(loadHumanResolvedReviews(f.target.id).some((r) => r.id === review.id), false, "delegation is not direct human approval evidence");
  assert.equal(f.registry.getSession(f.target.id)?.pendingTurns.length, 1);
  assert.equal((await f.act(command)).status, 409);
});

test("a delegated answer sent as selections alone reaches the asker as the chosen options, not '(no answer given)'", async () => {
  const f = fixture(); await f.grant(true);
  const decisions = [
    { id: "path", question: "Path?", options: [{ id: "safe", label: "Safe" }, { id: "fast", label: "Fast" }] },
    { id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "later", label: "Later" }] },
  ];
  const review = f.reviews.create(f.target.id, "plan-decisions", "Pick", "Choose a path", decisions);
  f.reviews.detachWait(review.id, f.target.id);
  const selections = [
    { decisionId: "path", selected: ["fast"], other: null, note: "Tests already cover it" },
    { decisionId: "when", selected: ["now"], other: null },
  ];
  assert.equal((await f.act({ action: "resolve_review", reviewId: review.id, resolution: { action: "answer", response: null, selections, by: "human" } })).status, 200);
  const saved = loadConversationResolvedReviews(f.target.id).find((r) => r.id === review.id)!;
  assert.equal(saved.resolvedBy, `session:${f.caller.id}`);
  assert.deepEqual(saved.selections, selections, "the structured answer is kept as sent");
  const delivered = reviewToolResult(saved).text;
  assert.doesNotMatch(delivered, /no (answer|selections) given/);
  assert.equal(
    delivered,
    `Delegated response from session ${f.caller.id}:\nPlan decisions submitted:\n\n• Path?\n  → Fast\n  Note: Tests already cover it\n\n• When?\n  → Now`,
  );

  // Text the controller wrote is delivered as written, never replaced by the formatted form.
  const written = f.reviews.create(f.target.id, "input", "Pick", "Choose a path", [{ id: "path", question: "Path?", options: [{ id: "safe", label: "Safe" }] }]);
  f.reviews.detachWait(written.id, f.target.id);
  assert.equal((await f.act({ action: "resolve_review", reviewId: written.id, resolution: { action: "answer", response: "Safe, because it is reversible", selections: [{ decisionId: "path", selected: ["safe"], other: null }], by: "human" } })).status, 200);
  assert.equal(f.registry.getReview(written.id)?.response, "Safe, because it is reversible");
});

test("with Remote Control on, the asker's question waits as a message and a delegated session answer still reaches it through the outbox with the chosen options", async () => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { REMOTE_CONTROL_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  applyFeatureFlagIntent({ kind: "flag", id: REMOTE_CONTROL_FLAG_ID, enabled: true });
  try {
    const f = fixture(); await f.grant(true);
    f.registry.applyDriverEvent(f.target.id, { kind: "remote_control", state: "on", url: "https://claude.ai/code/session_x" });
    // Not a `request_input` question (no snooze): without Remote Control a receipt-capable child
    // would wait inside its call. With it on, it is filed (D14).
    const filed = await f.request("/mcp/reviews", {
      env: {}, sessionId: f.target.id, cwd: null, kind: "input", title: "Which path?", body: "Which path?",
      decisions: [{ id: "path", question: "Which path?", options: [{ id: "safe", label: "Safe" }, { id: "fast", label: "Fast" }] }],
      asyncCapable: true,
    }, { ...f.headers, "x-harness-token": ensureToken() });
    assert.equal(filed.status, 200);
    const created = await filed.json() as { id: string; wait: string };
    assert.equal(created.wait, "message");
    assert.equal(f.registry.getReview(created.id)?.waitMode, "message");

    const selections = [{ decisionId: "path", selected: ["fast"], other: null }];
    assert.equal((await f.act({ action: "resolve_review", reviewId: created.id, resolution: { action: "answer", response: null, selections, by: "human" } })).status, 200);
    const saved = f.registry.getReview(created.id)!;
    assert.equal(saved.resolvedBy, `session:${f.caller.id}`, "still the controlling session's answer, not the operator's");
    assert.equal(saved.via, undefined, "no Remote Control channel is recorded on a session-control answer");
    const turns = f.registry.getSession(f.target.id)?.pendingTurns ?? [];
    assert.equal(turns.length, 1, "the answer is queued to the asker through the continuation outbox");
    const queued = listPendingTurns(noteKeyFor(f.registry.getSession(f.target.id)!));
    assert.match(queued.at(-1)?.text ?? "", /Delegated response from session/);
    assert.match(queued.at(-1)?.text ?? "", /→ Fast/);
  } finally {
    applyFeatureFlagIntent({ kind: "flag", id: REMOTE_CONTROL_FLAG_ID, enabled: false });
  }
});

for (const [action, status] of [["approve", "approved"], ["reject", "rejected"], ["dismiss", "dismissed"]] as const) {
  test(`delegated review ${action} persists ${status} with controller attribution outside human history`, async () => {
    const f = fixture(); await f.grant(true);
    const review = f.reviews.create(f.target.id, "plan", `Plan to ${action}`, "Review this proposed change");
    const command: SessionControlAction = {
      action: "resolve_review", reviewId: review.id,
      resolution: { action, response: "Controller decision", selections: null, by: "human" },
    };
    assert.equal((await f.act(command)).status, 200);
    const saved = loadConversationResolvedReviews(f.target.id).find(item => item.id === review.id)!;
    assert.ok(saved, "the decision must survive in durable conversation history");
    assert.equal(saved.status, status);
    assert.equal(saved.resolvedBy, `session:${f.caller.id}`);
    assert.equal(saved.response, action === "dismiss" ? null : "Controller decision");
    assert.equal(typeof saved.resolvedAt, "number");
    assert.equal(f.registry.getReview(review.id)?.status, status);
    assert.equal(f.registry.getReview(review.id)?.resolvedBy, saved.resolvedBy);
    assert.equal(loadHumanResolvedReviews(f.target.id).some(item => item.id === review.id), false);
    assert.equal((await f.act(command)).status, 409, "the same decision cannot be replayed");
  });
}

test("direct answer routes cannot claim delegated attribution, even with an enabled controller credential", async () => {
  const f = fixture();
  const review = f.reviews.create(f.target.id, "input", "Choose", "Choose a path");
  const requestId = `unspoofable-${serial}`;
  f.registry.applyDriverEvent(f.target.id, { kind: "request", request: {
    id: requestId, kind: "question", prompt: "Which linter?", options: [{ number: 1, label: "biome" }],
  } });
  const by = `session:${f.caller.id}`;
  const routes = [
    [`/api/reviews/${review.id}/resolve`, { action: "answer", response: "Forged", by }],
    [`/api/sessions/${f.target.id}/select-option`, { requestId, number: 1, label: "biome", by }],
    [`/api/sessions/${f.target.id}/submit-options`, { requestId, answers: [{ question: "Which linter?", labels: ["biome"] }], by }],
  ] as const;
  for (const enabled of [false, true]) {
    if (enabled) await f.grant(true);
    for (const headers of [f.headers, f.agentHeaders]) {
      for (const [path, body] of routes) {
        assert.equal((await f.request(path, body, headers)).status, 400, `${path}, enabled=${enabled}`);
      }
    }
  }
  assert.equal(f.registry.getReview(review.id)?.status, "pending");
  assert.deepEqual(f.answers, []);
  assert.deepEqual(loadConversationResolvedReviews(f.target.id), []);
  assert.equal((await f.request(`/api/reviews/${review.id}/resolve`, { action: "answer", response: "Human answer" }, f.dashboard)).status, 200);
  assert.equal(loadHumanResolvedReviews(f.target.id).find((item) => item.id === review.id)?.resolvedBy, "human");
});

test("verified delegation sets the actor without attributing concurrent direct answers to the controller", async () => {
  const f = fixture(); await f.grant(true);
  const delegated = f.reviews.create(f.target.id, "input", "Delegated", "Choose a path");
  const direct = f.reviews.create(f.target.id, "input", "Human", "Choose a path");
  const responses = await Promise.all([
    f.act({ action: "resolve_review", reviewId: delegated.id, resolution: { action: "answer", response: "Delegated", selections: null, by: "foreman" } }),
    f.request(`/api/reviews/${direct.id}/resolve`, { action: "answer", response: "Direct" }, f.dashboard),
  ]);
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  assert.equal(f.registry.getReview(delegated.id)?.resolvedBy, `session:${f.caller.id}`);
  assert.equal(f.registry.getReview(direct.id)?.resolvedBy, "human");
  assert.deepEqual(loadHumanResolvedReviews(f.target.id).map((review) => review.id), [direct.id]);
});

test("interruption uses the existing runtime action and clears queued input", async () => {
  const f = fixture(); await f.grant(true);
  const key = f.target.agentSessionId!;
  createPendingTurn({ id: `queued-${serial}`, noteKey: key, text: "queued", now: 1 });
  f.registry.refreshPendingTurns(key);
  assert.equal((await f.act({ action: "interrupt" })).status, 200);
  assert.deepEqual(f.interrupts, [f.target.id]);
  assert.equal(listPendingTurns(key).length, 0);
});

test("queued input keeps revision guards and runtime permission changes use the existing handler", async () => {
  const f = fixture(); await f.grant(true);
  const id = `recall-${serial}`; const key = f.target.agentSessionId!;
  createPendingTurn({ id, noteKey: key, text: "editable", now: 1 }); f.registry.refreshPendingTurns(key);
  assert.equal((await f.act({ action: "pending_recall", turnId: id, revision: 9 })).status, 409);
  assert.equal((await f.act({ action: "pending_recall", turnId: id, revision: 0 })).status, 200);
  assert.equal(listPendingTurns(key).length, 0);
  assert.equal((await f.act({ action: "set_permission_mode", mode: "acceptEdits" })).status, 200);
  assert.deepEqual(f.modes, ["acceptEdits"]);
  assert.equal((await f.request("/mcp/session-control/act", { sessionId: f.target.id, command: { action: "reset" } })).status, 400);
});

test("work queue operations preserve item ownership and edit revisions", async () => {
  const f = fixture(); await f.grant(true);
  const added = await f.act({ action: "queue_add", intent: "First delegated work item" });
  assert.equal(added.status, 200);
  const item = await added.json();
  assert.equal((await f.act({ action: "queue_edit", itemId: item.id, intent: "Revised intent", revision: item.revision + 1 })).status, 409);
  assert.equal((await f.act({ action: "queue_edit", itemId: item.id, intent: "Revised intent", revision: item.revision })).status, 200);
  assert.equal((await f.act({ action: "queue_remove", itemId: item.id }, f.other.id)).status, 404);
  assert.equal(f.registry.getQueueItem(item.id)?.intent, "Revised intent");
  assert.equal((await f.act({ action: "queue_remove", itemId: item.id })).status, 200);
  assert.equal(f.registry.getQueueItem(item.id), undefined);
});

test("target reads expose only that session's full queue for subsequent delegated actions", async () => {
  const f = fixture();
  const read = () => f.request("/mcp/session-control/read", { sessionId: f.target.id });
  assert.equal((await read()).status, 403);
  await f.grant(true);
  assert.equal((await (await read()).json()).queue, null);

  // Seed existing work through the operator route. The controller learns item identities
  // and revisions from its read response, not from creating the work itself.
  for (const [id, intent] of [[f.target.id, "First operator item"], [f.target.id, "Second operator item"], [f.other.id, "Other session's item"]]) {
    assert.equal((await f.request(`/api/sessions/${id}/queue`, { intent }, f.headers)).status, 200);
  }
  const readQueue = async (): Promise<SessionQueue> => {
    const response = await read();
    assert.equal(response.status, 200);
    return (await response.json()).queue;
  };
  const queue = await readQueue();
  assert.deepEqual(queue, f.registry.getQueue(f.target.id));
  assert.deepEqual(queue.items.map(item => item.intent), ["First operator item", "Second operator item"]);
  const [first, second] = queue.items;
  assert.equal((await f.act({ action: "queue_edit", itemId: first!.id, intent: "Revised operator item", revision: first!.revision })).status, 200);
  const edited = (await readQueue()).items[0]!;
  assert.equal(edited.intent, "Revised operator item");
  assert.ok(edited.revision > first!.revision);
  assert.equal((await f.act({ action: "queue_edit", itemId: first!.id, intent: "Stale edit", revision: first!.revision })).status, 409);

  // A proposed payload is produced by Foreman; expose it for the controller to inspect
  // before choosing to approve the existing item.
  f.registry.putQueueItem({ ...edited, state: "proposed", proposedPayload: "Exact proposed instruction" });
  const proposed = (await readQueue()).items[0]!;
  assert.equal(proposed.state, "proposed");
  assert.equal(proposed.proposedPayload, "Exact proposed instruction");
  assert.equal((await f.act({ action: "queue_approve", itemId: proposed.id, revision: proposed.revision })).status, 200);
  assert.equal(typeof (await readQueue()).items[0]!.approvedAt, "number");
  assert.equal((await f.act({ action: "queue_reorder", ids: [second!.id, proposed.id] })).status, 200);
  const reordered = await readQueue();
  assert.deepEqual(reordered.items.map(item => item.id), [second!.id, proposed.id]);
  assert.equal((await f.act({ action: "queue_remove", itemId: reordered.items[0]!.id })).status, 200);
  assert.deepEqual((await readQueue()).items.map(item => item.id), [proposed.id]);
  assert.deepEqual(f.registry.getQueue(f.other.id)?.items.map(item => item.intent), ["Other session's item"]);

  await f.grant(false);
  const denied = await read();
  assert.equal(denied.status, 403);
  assert.equal(Object.hasOwn(await denied.json(), "queue"), false);
});

test("single-option answers reach the target driver and refuse stale requests or mismatched labels", async () => {
  const f = fixture(); await f.grant(true);
  const requestId = `choice-${serial}`;
  f.registry.applyDriverEvent(f.target.id, { kind: "request", request: {
    id: requestId, kind: "question", prompt: "Which linter?",
    options: [{ number: 1, label: "biome" }, { number: 2, label: "eslint" }],
  } });
  assert.equal((await f.act({ action: "select_option", requestId: "stale", number: 1, label: "biome" })).status, 409);
  assert.equal((await f.act({ action: "select_option", requestId, number: 1, label: "eslint" })).status, 409);
  assert.deepEqual(f.answers, []);
  assert.deepEqual(loadConversationResolvedReviews(f.target.id), []);
  assert.equal((await f.act({ action: "select_option", requestId, number: 1, label: "biome" })).status, 200);
  assert.deepEqual(f.answers, [{ id: f.target.id, requestId, answer: { kind: "option", number: 1, label: "biome" } }]);
  assert.equal(f.registry.getSession(f.target.id)?.paneDialog, null);
  const saved = loadConversationResolvedReviews(f.target.id);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.resolvedBy, `session:${f.caller.id}`);
  assert.match(saved[0]!.response!, /biome/);
  assert.equal((await f.act({ action: "select_option", requestId, number: 1, label: "biome" })).status, 409);
  assert.equal(f.answers.length, 1);
});

test("delegated option selection requires the read prompt id even when a newer prompt has identical options", async () => {
  const f = fixture(); await f.grant(true);
  const oldId = `old-choice-${serial}`;
  const newId = `new-choice-${serial}`;
  const ask = (id: string) => f.registry.applyDriverEvent(f.target.id, { kind: "request", request: {
    id, kind: "question", prompt: "Continue?", options: [{ number: 1, label: "Yes" }],
  } });
  ask(oldId);
  const read = await f.request("/mcp/session-control/read", { sessionId: f.target.id });
  assert.equal((await read.json()).session.paneDialog.requestId, oldId);
  f.registry.applyDriverEvent(f.target.id, { kind: "request_resolved", requestId: oldId });
  ask(newId);
  assert.equal(f.registry.getSession(f.target.id)?.paneDialog?.requestId, newId);
  for (const requestId of [undefined, ""]) {
    const response = await f.request("/mcp/session-control/act", {
      sessionId: f.target.id, command: { action: "select_option", requestId, number: 1, label: "Yes" },
    });
    assert.equal(response.status, 400);
  }
  assert.equal((await f.act({ action: "select_option", requestId: oldId, number: 1, label: "Yes" })).status, 409);
  assert.deepEqual(f.answers, []);
  assert.equal(f.registry.getSession(f.target.id)?.paneDialog?.requestId, newId);
  assert.equal((await f.act({ action: "select_option", requestId: newId, number: 1, label: "Yes" })).status, 200);
  assert.deepEqual(f.answers, [{ id: f.target.id, requestId: newId, answer: { kind: "option", number: 1, label: "Yes" } }]);
});

test("delegated SDK form answers require the current request id even for identical replacement questions", async () => {
  const f = fixture(); await f.grant(true);
  const oldId = `old-form-${serial}`;
  const newId = `new-form-${serial}`;
  const ask = (id: string) => f.registry.applyDriverEvent(f.target.id, { kind: "request", request: {
    id, kind: "question", prompt: "Which linter?", options: [],
    questions: [{ question: "Which linter?", options: [{ number: 1, label: "biome" }] }],
  } });
  const answers = [{ question: "Which linter?", labels: ["biome"] }];
  ask(oldId);
  const read = await f.request("/mcp/session-control/read", { sessionId: f.target.id });
  assert.equal((await read.json()).session.paneDialog.requestId, oldId);
  f.registry.applyDriverEvent(f.target.id, { kind: "request_resolved", requestId: oldId });
  ask(newId);
  for (const requestId of [undefined, "", oldId]) {
    const response = await f.request("/mcp/session-control/act", {
      sessionId: f.target.id, command: { action: "submit_options", form: { requestId, answers } },
    });
    assert.equal(response.status, requestId === oldId ? 409 : 400);
    assert.equal(f.answers.length, 0);
    assert.equal(f.registry.getSession(f.target.id)?.paneDialog?.requestId, newId);
  }
  assert.equal((await f.act({ action: "submit_options", form: { requestId: newId, answers, by: "human" } })).status, 200);
  assert.deepEqual(f.answers, [{ id: f.target.id, requestId: newId, answer: { kind: "form", answers } }]);
  assert.equal(loadConversationResolvedReviews(f.target.id)[0]?.resolvedBy, `session:${f.caller.id}`);
  assert.equal((await f.act({ action: "submit_options", form: { requestId: newId, answers, by: "human" } })).status, 409);
  assert.equal(f.answers.length, 1);
});

test("delegated pane form rows remain valid without an SDK request id", () => {
  const parsed = SessionControlActionSchema.parse({
    action: "submit_options", form: { options: [{ number: 1, label: "biome", checked: true }] },
  });
  assert.deepEqual(parsed, { action: "submit_options", form: { options: [{ number: 1, label: "biome", checked: true }], by: "human" } });
});

test("pending delivery steers the selected text and refuses stale revisions or a covering prompt", async () => {
  const f = fixture(); await f.grant(true);
  f.registry.applyDriverEvent(f.target.id, { kind: "state", state: "working", activity: null });
  const row = f.pending.submit(f.target.id, "Steer the running task").pendingTurn!;
  const deliver: SessionControlAction = { action: "pending_deliver", turnId: row.id, revision: row.revision, delivery: "steer" };
  assert.equal((await f.act({ ...deliver, revision: row.revision + 1 })).status, 409);
  assert.equal((await f.act(deliver, f.other.id)).status, 409);
  f.registry.applyDriverEvent(f.target.id, { kind: "request", request: {
    id: "covering-prompt", kind: "permission", prompt: "Allow?", options: [{ number: 1, label: "Yes" }],
  } });
  assert.equal((await f.act(deliver)).status, 409);
  assert.deepEqual(listPendingTurns(f.target.agentSessionId!), [row]);
  assert.deepEqual(f.messages, []);
  f.registry.applyDriverEvent(f.target.id, { kind: "request_resolved", requestId: "covering-prompt" });
  f.registry.applyDriverEvent(f.target.id, { kind: "state", state: "working", activity: null });
  assert.equal((await f.act(deliver)).status, 200);
  const expedited = listPendingTurns(f.target.agentSessionId!)[0]!;
  assert.equal(expedited.deliveryMode, "steer");
  assert.equal(expedited.revision, row.revision + 1);
  // The manager drains on its next timer tick. Observe delivery, not just route acceptance.
  for (let attempt = 0; attempt < 100 && listPendingTurns(f.target.agentSessionId!).length; attempt++) await delay(10);
  assert.deepEqual(f.messages, [{ id: f.target.id, text: row.text }]);
  assert.deepEqual(listPendingTurns(f.target.agentSessionId!), []);
});

test("delegated interrupt delivery waits for idle, starts the selected input and preserves other queued work", async (t) => {
  const f = fixture(undefined, 0); await f.grant(true);
  const key = f.target.agentSessionId!;
  f.registry.applyDriverEvent(f.target.id, { kind: "state", state: "working", activity: null });
  const later = f.pending.submit(f.target.id, "Keep this for a later turn").pendingTurn!;
  const selected = f.pending.submit(f.target.id, "Interrupt and change course").pendingTurn!;
  const calls: Array<{ action: string; id: string; text?: string }> = [];
  let confirmIdle!: () => void;
  const acknowledgement = new Promise<void>(resolve => { confirmIdle = resolve; });
  t.after(() => { confirmIdle(); f.pending.stop(); });
  t.mock.method(f.sdk, "interruptForDelivery", async (id: string, guard: () => string | null) => {
    assert.equal(guard(), null);
    assert.equal(f.registry.getSession(id)?.state, "working");
    calls.push({ action: "interrupt", id });
    await acknowledgement;
    f.registry.applyDriverEvent(id, { kind: "state", state: "idle", activity: null });
  });
  t.mock.method(f.sdk, "sendWhenIdle", async (id: string, input: { text: string }, guard?: () => string | null) => {
    assert.equal(guard?.(), null);
    assert.equal(f.registry.getSession(id)?.state, "idle");
    calls.push({ action: "sendWhenIdle", id, text: input.text });
    f.messages.push({ id, text: input.text });
    f.registry.applyDriverEvent(id, { kind: "state", state: "working", activity: null });
    return "started" as const;
  });
  const command: SessionControlAction = {
    action: "pending_deliver", turnId: selected.id, revision: selected.revision, delivery: "interrupt",
  };
  assert.equal((await f.act(command)).status, 200);
  for (let attempt = 0; attempt < 100 && calls.length === 0; attempt++) await delay(10);
  assert.deepEqual(calls, [{ action: "interrupt", id: f.target.id }]);
  assert.equal(f.registry.getSession(f.target.id)?.state, "working");
  assert.equal(f.messages.length, 0, "input must wait for confirmed interruption and idle");
  const claimed = listPendingTurns(key).find(row => row.id === selected.id)!;
  assert.equal(claimed.deliveryMode, "interrupt-after-wait");
  assert.equal(claimed.state, "sending");
  assert.equal(typeof claimed.interruptAttemptedAt, "number");
  confirmIdle();
  for (let attempt = 0; attempt < 100 && listPendingTurns(key).some(row => row.id === selected.id); attempt++) await delay(10);
  assert.deepEqual(calls, [
    { action: "interrupt", id: f.target.id },
    { action: "sendWhenIdle", id: f.target.id, text: selected.text },
  ]);
  assert.deepEqual(f.messages, [{ id: f.target.id, text: selected.text }]);
  assert.equal(f.registry.getSession(f.target.id)?.state, "working");
  assert.deepEqual(listPendingTurns(key), [later]);
  assert.deepEqual(f.registry.getSession(f.target.id)?.pendingTurns, [later]);
  assert.equal((await f.act(command)).status, 409);
  assert.equal(calls.length, 2, "a stale delivery cannot interrupt or send again");
});

test("pending retry and resolution reconcile uncertain delivery with ownership, state and revision guards", async () => {
  const f = fixture(); await f.grant(true);
  f.registry.applyDriverEvent(f.target.id, { kind: "state", state: "working", activity: null });
  const key = f.target.agentSessionId!;
  const row = createPendingTurn({ id: `uncertain-${serial}`, noteKey: key, text: "Keep this instruction", now: 1 });
  f.registry.refreshPendingTurns(key);
  for (const action of ["pending_retry", "pending_resolve"] as const) {
    assert.equal((await f.act({ action, turnId: row.id, revision: row.revision })).status, 409, "a queued message is not uncertain");
  }
  const claimed = claimNextPendingTurn(key, 2)!;
  const uncertain = markPendingTurnUncertain(row.id, claimed.revision, "Delivery acknowledgement lost", 3)!;
  f.registry.refreshPendingTurns(key);
  for (const action of ["pending_retry", "pending_resolve"] as const) {
    assert.equal((await f.act({ action, turnId: row.id, revision: uncertain.revision + 1 })).status, 409);
    assert.equal((await f.act({ action, turnId: row.id, revision: uncertain.revision }, f.other.id)).status, 409);
    assert.deepEqual(listPendingTurns(key), [uncertain]);
  }
  assert.equal((await f.act({ action: "pending_retry", turnId: row.id, revision: uncertain.revision })).status, 200);
  const retried = listPendingTurns(key)[0]!;
  assert.equal(retried.id, row.id);
  assert.equal(retried.text, row.text);
  assert.equal(retried.state, "queued");
  assert.equal(retried.revision, uncertain.revision + 1);
  assert.equal(retried.lastError, null);
  assert.equal(retried.claimedAt, null);
  assert.deepEqual(f.registry.getSession(f.target.id)?.pendingTurns, [retried]);
  const reclaimed = claimNextPendingTurn(key, 4)!;
  const unresolved = markPendingTurnUncertain(row.id, reclaimed.revision, "Still unconfirmed", 5)!;
  f.registry.refreshPendingTurns(key);
  assert.equal((await f.act({ action: "pending_resolve", turnId: row.id, revision: unresolved.revision })).status, 200);
  assert.deepEqual(listPendingTurns(key), []);
  assert.deepEqual(f.registry.getSession(f.target.id)?.pendingTurns, []);
  assert.deepEqual(f.messages, [], "marking a message sent must not resend it");
});

test("queue approval requires a drafted proposal and reordering rejects another session's items", async () => {
  const f = fixture(); await f.grant(true);
  const firstResponse = await f.act({ action: "queue_add", intent: "First item" });
  const secondResponse = await f.act({ action: "queue_add", intent: "Second item" });
  const foreignResponse = await f.act({ action: "queue_add", intent: "Another session's item" }, f.other.id);
  for (const response of [firstResponse, secondResponse, foreignResponse]) assert.equal(response.status, 200);
  const first = await firstResponse.json(); const second = await secondResponse.json(); const foreign = await foreignResponse.json();
  assert.equal((await f.act({ action: "queue_approve", itemId: first.id, revision: first.revision })).status, 409);
  f.registry.putQueueItem({ ...f.registry.getQueueItem(first.id)!, state: "proposed" });
  assert.equal((await f.act({ action: "queue_approve", itemId: first.id, revision: first.revision })).status, 409, "no drafted text to approve");
  assert.equal(f.registry.getQueueItem(first.id)?.approvedAt, null);
  f.registry.putQueueItem({ ...f.registry.getQueueItem(first.id)!, proposedPayload: "Exact prompt to send" });
  assert.equal((await f.act({ action: "queue_approve", itemId: first.id, revision: first.revision }, f.other.id)).status, 404);
  assert.equal((await f.act({ action: "queue_approve", itemId: first.id, revision: first.revision })).status, 200);
  const approved = f.registry.getQueueItem(first.id)!;
  assert.equal(typeof approved.approvedAt, "number");
  assert.equal(approved.state, "proposed");
  assert.equal(approved.proposedPayload, "Exact prompt to send");
  assert.equal((await f.act({ action: "queue_reorder", ids: [second.id, foreign.id, first.id] })).status, 409);
  assert.deepEqual(f.registry.getQueue(f.target.id)?.items.map((item) => item.id), [first.id, second.id]);
  assert.equal((await f.act({ action: "queue_reorder", ids: [second.id, first.id] })).status, 200);
  assert.deepEqual(f.registry.getQueue(f.target.id)?.items.map((item) => item.id), [second.id, first.id]);
  assert.deepEqual(f.registry.getQueue(f.other.id)?.items.map((item) => item.id), [foreign.id]);
});

test("delegated queue approval requires the revision of the inspected proposal", async () => {
  const f = fixture(); await f.grant(true);
  const added = await f.act({ action: "queue_add", intent: "Review a proposed instruction" });
  const item = await added.json();
  const draft = async (text: string) => {
    const response = await f.request(`/api/sessions/${f.target.id}/queue/${item.id}/state`, {
      state: "proposed", proposedPayload: text,
    }, f.headers, "PUT");
    assert.equal(response.status, 200);
  };
  const readItem = async () => {
    const response = await f.request("/mcp/session-control/read", { sessionId: f.target.id });
    assert.equal(response.status, 200);
    return ((await response.json()).queue as SessionQueue).items[0]!;
  };
  await draft("The instruction the controller inspected");
  const inspected = await readItem();
  for (const revision of [undefined, -1, 0.5]) {
    const response = await f.request("/mcp/session-control/act", {
      sessionId: f.target.id, command: { action: "queue_approve", itemId: inspected.id, revision },
    });
    assert.equal(response.status, 400);
    assert.equal(f.registry.getQueueItem(item.id)?.approvedAt, null);
  }
  await draft("A replacement the controller has not inspected");
  const approve = (revision: number) => f.act({ action: "queue_approve", itemId: inspected.id, revision });
  const stale = await approve(inspected.revision);
  assert.equal(stale.status, 409);
  assert.match((await stale.json()).error, /changed since you loaded/);
  const replacement = await readItem();
  assert.ok(replacement.revision > inspected.revision);
  assert.equal(replacement.proposedPayload, "A replacement the controller has not inspected");
  assert.equal(replacement.approvedAt, null);
  assert.equal((await approve(replacement.revision)).status, 200);
  assert.equal(typeof (await readItem()).approvedAt, "number");

  // An identical draft update keeps its revision and approval; genuinely new text
  // invalidates both the old approval and the token used to give it.
  await draft(replacement.proposedPayload!);
  const unchanged = await readItem();
  assert.equal(unchanged.revision, replacement.revision);
  assert.equal(typeof unchanged.approvedAt, "number");
  await draft("A third proposal needs fresh approval");
  const latest = await readItem();
  assert.ok(latest.revision > replacement.revision);
  assert.equal(latest.approvedAt, null);
  assert.equal((await approve(replacement.revision)).status, 409);
  assert.equal((await f.request(`/api/sessions/${f.target.id}/queue/${item.id}/approve`, undefined, f.headers)).status, 200,
    "the existing direct-user approval route retains its bodyless request contract");
});

test("delegated renaming updates the live card and durable SDK row and refuses blank names", async () => {
  const f = fixture(); await f.grant(true);
  upsertSdkSession({
    id: f.target.id, agent: "claude", agentSessionId: f.target.agentSessionId, cwd: home,
    taskId: null, model: null, effort: null, permissionMode: null, status: "running", turnInProgress: false,
  });
  assert.equal((await f.act({ action: "rename", name: "Delegated task name" })).status, 200);
  assert.equal(f.registry.getSession(f.target.id)?.name, "Delegated task name");
  assert.equal(getSdkSession(f.target.id)?.displayName, "Delegated task name");
  assert.equal((await f.act({ action: "rename", name: "   " })).status, 400);
  assert.equal(f.registry.getSession(f.target.id)?.name, "Delegated task name");
  assert.equal(getSdkSession(f.target.id)?.displayName, "Delegated task name");
});

test("delegated model changes reach the target supervisor and surface driver refusals", async (t) => {
  const f = fixture(); await f.grant(true);
  assert.equal((await f.act({ action: "set_model", model: "claude-sonnet-5" })).status, 200);
  assert.deepEqual(f.models, [{ id: f.target.id, model: "claude-sonnet-5" }]);
  t.mock.method(f.sdk, "setModel", async () => { throw new Error("model unavailable"); });
  const refused = await f.act({ action: "set_model", model: "claude-opus-5" });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { ok: false, error: "model unavailable" });
  assert.deepEqual(f.models, [{ id: f.target.id, model: "claude-sonnet-5" }]);
});

test("delegated effort changes publish the accepted level and preserve it when the driver refuses", async (t) => {
  const f = fixture(); await f.grant(true);
  const unready = await f.act({ action: "set_effort", effort: "max" });
  assert.equal(unready.status, 409);
  assert.match((await unready.json()).error, /baseline is not ready/);
  assert.deepEqual(f.efforts, []);
  const transcriptPath = join(home, `effort-${serial}.jsonl`);
  writeFileSync(transcriptPath, JSON.stringify({
    type: "assistant", uuid: "effort-baseline", timestamp: "2026-10-23T12:00:00.000Z",
    message: { model: "claude-opus-4-8", usage: { input_tokens: 10, output_tokens: 2 } },
  }) + "\n");
  f.registry.applyDriverEvent(f.target.id, {
    kind: "bound", agentSessionId: f.target.agentSessionId!, transcriptPath, modelId: "claude-opus-4-8", pid: null,
  });
  f.registry.applyRuntimeMeta(f.target.id, {
    modelId: "claude-opus-4-8", contextTokens: 1000, contextWindow: 200_000, contextPct: 1,
    longContext: false, thinkingLevel: "high", effortRevision: "effort-baseline",
  }, "transcript");
  assert.equal((await f.act({ action: "set_effort", effort: "max" })).status, 200);
  assert.deepEqual(f.efforts, [{ id: f.target.id, effort: "max" }]);
  assert.equal(f.registry.getSession(f.target.id)?.meta?.thinkingLevel, "max");
  assert.equal(f.registry.getSession(f.target.id)?.pendingEffort, null);
  t.mock.method(f.sdk, "setEffort", async () => { throw new Error("driver refused effort"); });
  const refused = await f.act({ action: "set_effort", effort: "high" });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { ok: false, error: "driver refused effort", effort: null });
  assert.equal(f.registry.getSession(f.target.id)?.meta?.thinkingLevel, "max");
});

test("residents list blocked sessions, flag a reply without clearing, and clear through the dashboard routes", async () => {
  const f = fixture(); await f.grant(true);
  const reported = f.registry.reportBlocker(f.target.id, {
    kind: "question", reason: "Needs the retention window", waitingOn: "Dana (platform)",
    resumeWhen: "Platform answers", referenceUrl: "https://example.com/t/1", details: "Long **markdown**",
  });
  assert.equal(reported.ok, true);

  // The list form carries a compact summary on every row, and `blocked: true` narrows to it.
  const listed = await (await f.request("/mcp/session-control/read", {})).json() as { sessions: Array<{ id: string; blocker: unknown }> };
  const row = listed.sessions.find((s) => s.id === f.target.id)!;
  assert.deepEqual(Object.keys(row.blocker as object).sort(), ["id", "kind", "reason", "referenceUrl", "reply", "startedAt", "waitingOn"]);
  assert.equal(listed.sessions.find((s) => s.id === f.other.id)?.blocker, null);
  const blocked = await (await f.request("/mcp/session-control/read", { blocked: true })).json() as { sessions: Array<{ id: string }> };
  assert.deepEqual(blocked.sessions.map((s) => s.id), [f.target.id]);

  // The single-session form already returns the whole Session, details included.
  const detail = await (await f.request("/mcp/session-control/read", { sessionId: f.target.id })).json() as { session: { blocker: { details: string } } };
  assert.equal(detail.session.blocker.details, "Long **markdown**");

  // flag_blocker_reply maps onto the dashboard route, records the controller, and keeps the blocker.
  const flagged = await f.act({ action: "flag_blocker_reply", note: "Dana answered at 14:02", referenceUrl: "https://example.com/t/1#r" });
  assert.equal(flagged.status, 200);
  const afterFlag = f.registry.getSession(f.target.id)!.blocker!;
  assert.equal(afterFlag.reply?.flaggedBy, `session:${f.caller.id}`);
  assert.equal(afterFlag.reply?.note, "Dana answered at 14:02");
  assert.equal(f.messages.length, 0, "a flag sends nothing to the session");

  // A resident that names the blocker it read is refused once a different one stands.
  const shown = f.registry.getSession(f.target.id)!.blocker!.id;
  assert.equal((await f.act({ action: "clear_blocker", blockerId: "a-blocker-that-was-replaced" })).status, 409);
  assert.ok(f.registry.getSession(f.target.id)!.blocker, "a stale resident clear removed the blocker");
  const cleared = await f.act({ action: "clear_blocker", resolution: "Dana chose 400 days", blockerId: shown });
  assert.equal(cleared.status, 200);
  assert.equal(f.registry.getSession(f.target.id)!.blocker, null);
  const { openDb } = await import("../src/server/db.ts");
  const kinds = (openDb().prepare(`SELECT kind, payload FROM session_events WHERE session_id = ? ORDER BY id`).all(f.target.id) as Array<{ kind: string; payload: string }>);
  assert.deepEqual(kinds.filter((e) => e.kind.startsWith("session_blocker_")).map((e) => e.kind), [
    "session_blocker_set", "session_blocker_reply_flagged", "session_blocker_cleared",
  ]);
  const actions = kinds.filter((e) => e.kind === "session_control_action").map((e) => JSON.parse(e.payload).action);
  // The refused stale clear is logged too, like every delegated action.
  assert.deepEqual(actions.slice(-3), ["flag_blocker_reply", "clear_blocker", "clear_blocker"]);
});

test("residents list sessions awaiting a background process, overdue ones included, and clear one through the dashboard route", async (t) => {
  const f = fixture(); await f.grant(true);
  const now = Date.now();
  const wait = (what: string, expectedBy: number) => ({
    what, wakeSource: "command" as const, expectedBy, referenceUrl: null, details: "Long **notes**",
  });
  assert.equal(f.registry.reportAwaiting(f.target.id, wait("CI checks on PR #7", now + 20 * 60_000), now).ok, true);
  // Declared twenty minutes ago with a ten-minute deadline: overdue now.
  const past = now - 20 * 60_000;
  assert.equal(f.registry.reportAwaiting(f.other.id, wait("Staging deploy", past + 10 * 60_000), past).ok, true);

  // The list form carries a compact summary on every row, and `awaiting: true` narrows to the
  // sessions with a declared wait, the overdue one included.
  const filtered = await (await f.request("/mcp/session-control/read", { awaiting: true })).json() as {
    sessions: Array<{ id: string; awaiting: { what: string; overdue: boolean } & Record<string, unknown> }>;
  };
  assert.deepEqual(filtered.sessions.map((s) => s.id).sort(), [f.target.id, f.other.id].sort());
  const target = filtered.sessions.find((s) => s.id === f.target.id)!.awaiting;
  assert.deepEqual(Object.keys(target).sort(), ["expectedBy", "id", "overdue", "referenceUrl", "startedAt", "wakeSource", "what"]);
  assert.equal(target.what, "CI checks on PR #7");
  assert.equal(target.overdue, false);
  const other = filtered.sessions.find((s) => s.id === f.other.id)!.awaiting;
  assert.equal(other.what, "Staging deploy");
  assert.equal(other.overdue, true);

  // clear_awaiting maps onto the dashboard route: a stale id is refused, the current one clears
  // the target's wait, sends the session nothing and leaves the other session's wait alone.
  const shown = f.registry.getSession(f.target.id)!.awaiting!.id;
  // Watched directly: `f.messages` records `send` only, and a clear must use neither path.
  const sends = t.mock.method(f.sdk, "send");
  const idleSends = t.mock.method(f.sdk, "sendWhenIdle");
  assert.equal((await f.act({ action: "clear_awaiting", awaitingId: "a-wait-that-was-replaced" })).status, 409);
  assert.ok(f.registry.getSession(f.target.id)!.awaiting, "a stale resident clear removed the wait");
  const cleared = await f.act({ action: "clear_awaiting", awaitingId: shown, resolution: "CI was cancelled" });
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), { ok: true, cleared: true });
  assert.equal(f.registry.getSession(f.target.id)!.awaiting, null);
  assert.ok(f.registry.getSession(f.other.id)!.awaiting, "clearing one session's wait touched another's");
  assert.equal(f.messages.length, 0, "a clear sends nothing to the session");
  assert.equal(sends.mock.callCount(), 0, "a clear called send");
  assert.equal(idleSends.mock.callCount(), 0, "a clear called sendWhenIdle");
  const after = await (await f.request("/mcp/session-control/read", { awaiting: true })).json() as { sessions: Array<{ id: string }> };
  assert.deepEqual(after.sessions.map((s) => s.id), [f.other.id]);

  const { openDb } = await import("../src/server/db.ts");
  const events = openDb().prepare(`SELECT kind, payload FROM session_events WHERE session_id = ? ORDER BY id`).all(f.target.id) as Array<{ kind: string; payload: string }>;
  const clearedEvent = events.filter((e) => e.kind === "session_awaiting_cleared").at(-1)!;
  assert.equal(JSON.parse(clearedEvent.payload).actor, `session:${f.caller.id}`);
  assert.equal(JSON.parse(clearedEvent.payload).resolution, "CI was cancelled");
});

test("a granted controller cannot choose Remind me later for the operator", async () => {
  const f = fixture(); await f.grant(true);
  const question = "Which linter should this repo use?";
  const review = f.reviews.create(f.target.id, "input", question, question, null, { snoozable: true });

  // Session control has no snooze command: the controller's only reach is refused outright.
  const refused = await f.act({ action: "snooze_review", reviewId: review.id, delay: "1h" } as unknown as SessionControlAction);
  assert.equal(refused.status, 400);
  // Nor can a delegated resolution be bent into one: its action is the resolve route's, which
  // answers, approves, rejects or dismisses and never parks.
  const bent = await f.act({
    action: "resolve_review", reviewId: review.id, resolution: { action: "snooze", response: null, selections: null, by: "human" },
  } as unknown as SessionControlAction);
  assert.equal(bent.status, 400);
  assert.equal(f.registry.getReview(review.id)?.status, "pending", "the question stays open for the operator");

  // The operator's own route still parks it.
  const parked = await f.request(`/api/reviews/${review.id}/snooze`, { delay: "1h" }, f.headers);
  assert.equal(parked.status, 200);
  assert.equal(f.registry.getReview(review.id)?.status, "snoozed");
});

/** A task service that records each completion the delegated Complete makes, as the route passes it. */
function completionTasks(refuse?: (call: CompletionCall) => Error | null) {
  const calls: CompletionCall[] = [];
  const tasks = {
    taskKills: new TaskKillReceipts(() => assert.fail("the completion fixture has no quarantined lease")),
    async complete(id: string, outcome: string, outcomeUrl?: string, satisfyDependents = false, requireStopped = false, confirmIncompleteScout = false) {
      const call = { id, outcome, outcomeUrl, satisfyDependents, requireStopped, confirmIncompleteScout };
      calls.push(call);
      eventsFor.get(tasks)?.push(`complete:${id}`);
      const refusal = refuse?.(call);
      if (refusal) throw refusal;
      const current = registryFor.get(tasks)!.getTask(id)!;
      return { ...current, status: "done", outcome };
    },
  } as unknown as import("../src/server/tasks.ts").TaskManager;
  const registryFor = new Map<unknown, import("../src/server/registry.ts").Registry>();
  const eventsFor = new Map<unknown, string[]>();
  return {
    tasks, calls,
    bind: (registry: import("../src/server/registry.ts").Registry, events: string[]) => {
      registryFor.set(tasks, registry);
      eventsFor.set(tasks, events);
    },
  };
}
interface CompletionCall {
  id: string; outcome: string; outcomeUrl?: string; satisfyDependents: boolean; requireStopped: boolean; confirmIncompleteScout: boolean;
}

function completionFixture(refuse?: (call: CompletionCall) => Error | null) {
  const service = completionTasks(refuse);
  const f = fixture(undefined, undefined, service.tasks);
  service.bind(f.registry, f.events);
  return { ...f, calls: service.calls };
}

test("completing another session requires the controller grant and touches nothing without it", async () => {
  const f = completionFixture();
  f.registry.upsertTask(mkTask({ id: `complete-ungranted-${serial}`, sessionId: f.target.id, status: "running", repoRoot: home }));
  const refused = await f.act({ action: "complete", outcome: "done" });
  assert.equal(refused.status, 403);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.stops, []);

  await f.grant(true);
  await f.grant(false);
  assert.equal((await f.act({ action: "complete" })).status, 403);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.stops, []);
});

test("a controller completes another session the way the Complete dialog does: task first, then the stop", async () => {
  const f = completionFixture(); await f.grant(true);
  const taskId = `complete-dialog-${serial}`;
  f.registry.upsertTask(mkTask({ id: taskId, sessionId: f.target.id, status: "running", repoRoot: home }));
  const response = await f.act({ action: "complete" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, taskId, taskStatus: "done", session: "closing" });
  // The dialog's own fallback outcome, and neither confirmation implied.
  assert.deepEqual(f.calls, [{ id: taskId, outcome: "completed", outcomeUrl: undefined, satisfyDependents: false, requireStopped: false, confirmIncompleteScout: false }]);
  assert.deepEqual(f.stops, [f.target.id]);
  assert.deepEqual(f.interrupts, []);
});

test("delegated completion records the task before it asks the session to stop", async () => {
  const f = completionFixture(); await f.grant(true);
  const taskId = `complete-order-${serial}`;
  f.registry.upsertTask(mkTask({ id: taskId, sessionId: f.target.id, status: "running", repoRoot: home }));
  assert.equal((await f.act({ action: "complete", outcome: "done" })).status, 200);
  // One shared record of both side effects: the Complete dialog's order, never the reverse.
  assert.deepEqual(f.events, [`complete:${taskId}`, `stop:${f.target.id}`]);
});

test("a target that leaves while its task completes is reported closed and is not asked to stop", async (t) => {
  // Runs inside the task completion, after it was recorded and before the route decides on a stop.
  let leaveDuringCompletion = () => {};
  const f = completionFixture(() => { leaveDuringCompletion(); return null; });
  await f.grant(true);
  const taskId = `complete-left-${serial}`;
  f.registry.upsertTask(mkTask({ id: taskId, sessionId: f.target.id, status: "running", repoRoot: home }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  leaveDuringCompletion = () => {
    // The ordinary way an SDK session goes: exited, then evicted once its linger elapses.
    f.registry.applyDriverEvent(f.target.id, { kind: "exited", reason: "finished", resumable: false });
    t.mock.timers.tick(60_000);
    assert.equal(f.registry.getSession(f.target.id), undefined, "the target was evicted during completion");
  };
  const response = await f.act({ action: "complete", outcome: "done" });
  t.mock.timers.reset();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, taskId, taskStatus: "done", session: "closed" });
  assert.deepEqual(f.calls.map((call) => call.id), [taskId]);
  assert.deepEqual(f.stops, []);
  assert.deepEqual(f.events, [`complete:${taskId}`]);
});

test("delegated completion forwards the outcome and explicit confirmations, and sends no second stop when completion closes the session", async () => {
  const f = completionFixture(); await f.grant(true);
  const taskId = `complete-worktree-${serial}`;
  // A task with its own worktree: completion itself requests the session's closure.
  f.registry.upsertTask(mkTask({ id: taskId, sessionId: f.target.id, status: "running", repoRoot: home, worktreePath: home }));
  const response = await f.act({ action: "complete", outcome: "  Fix merged in #42  ", satisfyDependents: true });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, taskId, taskStatus: "done", session: "closing" });
  assert.deepEqual(f.calls, [{ id: taskId, outcome: "Fix merged in #42", outcomeUrl: undefined, satisfyDependents: true, requireStopped: false, confirmIncompleteScout: false }]);
  assert.deepEqual(f.stops, []);
});

test("an unarchived scout is refused with its problems until the controller confirms, and nothing is stopped meanwhile", async () => {
  const { ScoutArchiveNotReadyError } = await import("../src/server/tasks.ts");
  const f = completionFixture((call) => call.confirmIncompleteScout ? null : new ScoutArchiveNotReadyError(["report.html was never submitted"]));
  await f.grant(true);
  const taskId = `complete-scout-${serial}`;
  f.registry.upsertTask(mkTask({ id: taskId, kind: "scout", sessionId: f.target.id, status: "running", repoRoot: home }));
  const refused = await f.act({ action: "complete", outcome: "answered" });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), {
    error: "report.html was never submitted", problems: ["report.html was never submitted"], confirmIncompleteScout: true,
  });
  assert.deepEqual(f.stops, []);
  const confirmed = await f.act({ action: "complete", outcome: "answered", confirmIncompleteScout: true });
  assert.equal(confirmed.status, 200);
  assert.equal(f.calls.at(-1)?.confirmIncompleteScout, true);
  assert.deepEqual(f.stops, [f.target.id]);
});

test("delegated completion refuses a target without a task, the controller itself, and reports a stop that failed after the task was recorded", async () => {
  const f = completionFixture(); await f.grant(true);
  const none = await f.act({ action: "complete" });
  assert.equal(none.status, 409);
  assert.deepEqual(await none.json(), { error: "Target session has no task to complete" });
  assert.equal((await f.act({ action: "complete" }, f.caller.id)).status, 404);
  assert.deepEqual(f.calls, []);

  const taskId = `complete-stop-refused-${serial}`;
  f.registry.upsertTask(mkTask({ id: taskId, sessionId: f.target.id, status: "running", repoRoot: home }));
  f.refuseStops();
  const failed = await f.act({ action: "complete", outcome: "done" });
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), {
    ok: false, taskId, taskStatus: "done",
    error: "task marked done, but the session could not be closed: this session has no live embedded driver",
  });
  assert.equal(f.calls.length, 1);
});

test("the complete action schema bounds and trims its outcome and rejects unknown fields", () => {
  const parse = (command: unknown) => SessionControlActionSchema.safeParse(command);
  assert.deepEqual(parse({ action: "complete", outcome: "  shipped  " }).data, { action: "complete", outcome: "shipped" });
  assert.equal(parse({ action: "complete", taskId: "someone-else" }).success, false);
  assert.equal(parse({ action: "complete", requireStopped: true }).success, false);
  // Both sides of the limit, so lowering it by accident fails here as surely as raising it.
  const atLimit = parse({ action: "complete", outcome: "x".repeat(CONVERSATION_TEXT_MAX_LENGTH) });
  assert.equal(atLimit.success, true);
  assert.equal(atLimit.data?.action === "complete" && atLimit.data.outcome?.length, CONVERSATION_TEXT_MAX_LENGTH);
  assert.equal(parse({ action: "complete", outcome: "x".repeat(CONVERSATION_TEXT_MAX_LENGTH + 1) }).success, false);
});

test("authenticated spoken replies reject premature, unrelated and non-work starts, wait for the matching native record at EOF before playback and bind finals to the signed recipient", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { openDb } = await import("../src/server/db.ts");
  const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  for (const flag of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id: flag, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id: flag, enabled: false }));
  }
  const before = getVoiceConfig().spokenReplies;
  t.after(() => setVoiceConfig({ spokenReplies: before }));
  setVoiceConfig({ spokenReplies: { workStarted: true } });
  t.mock.method(voiceStateStore, "speakerUnavailable", () => null);
  const { VoiceSpeechManager } = await import("../src/server/voice/speech.ts");
  const { announcementClaims } = await import("../src/server/voice/announcement-claims.ts");
  const { fixtureVoiceSupervisor } = await import("./helpers/voice-supervisor.ts");
  const { instance } = fixtureVoiceSupervisor("dev");
  const speech = new VoiceSpeechManager({ directory: join(home, "binding-listener"), now: Date.now, changed() {},
    claims: announcementClaims, target: (_purpose, voice) => voice ? { instance, voice } : null,
    synthesizer: { warm() {}, stop() {}, async synthesize() { return { wav: new Uint8Array([1]), durationMs: 30 }; } } });
  speech.announced.add(instance);
  t.after(() => speech.dispose());
  t.mock.getter(voiceStateStore, "speech", () => speech);
  const open = t.mock.method(speech, "open");
  const f = fixture(undefined, 0);
  const path = join(home, "binding-at-eof.jsonl");
  writeFileSync(path, "");
  f.registry.applyDriverEvent(f.caller.id, { kind: "bound", agentSessionId: f.caller.agentSessionId!, transcriptPath: path, modelId: null, pid: null });
  const credentialPath = sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(f.caller.id)}`);
  f.agentHeaders["x-mission-scout-credential"] = readFileSync(credentialPath, "utf8").trim();
  f.registry.applyDriverEvent(f.caller.id, { kind: "state", state: "idle", activity: null });
  let received: string | undefined;
  let confirm!: () => void;
  const acceptance = new Promise<void>(resolve => { confirm = resolve; });
  f.sdk.sendWhenIdle = async (_session, turn, guard) => {
    assert.equal(guard?.() ?? null, null);
    received = turn.text;
    await acceptance;
    return "started";
  };
  const queued = await f.request(`/api/sessions/${f.caller.id}/send`, { text: "Fix CI", origin: "human", submit: true }, f.headers);
  assert.equal(queued.status, 200);
  const { pendingTurn } = await queued.json();
  const input = { requestId: pendingTurn.id, kind: "work", final: true };
  const post = (headers: Record<string, string>) => f.request("/mcp/spoken-reply", input, headers);
  for (let i = 0; i < 100 && !received; i++) await delay(5);
  assert.ok(received?.includes(pendingTurn.id));
  assert.equal((await post({ ...f.agentHeaders, "x-mission-scout-credential": "" })).status, 403);
  const foreign = readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(f.other.id)}`), "utf8").trim();
  assert.equal((await post({ ...f.agentHeaders, "x-mission-scout-credential": foreign })).status, 409);
  assert.equal((await post(f.agentHeaders)).status, 425, "only the matching in-flight caller may retry");
  const start = (requestId: string, kind: "work" | "information") =>
    f.request("/mcp/spoken-reply", { requestId, kind, final: false }, f.agentHeaders);
  assert.equal((await start(pendingTurn.id, "work")).status, 425);
  assert.equal((await start(pendingTurn.id, "information")).status, 409);
  assert.equal((await start(randomUUID(), "work")).status, 409);
  assert.equal(open.mock.callCount(), 0);
  confirm();
  await delay(0);
  const delivery = () => openDb().prepare("SELECT work_started_at, request_record_id FROM operator_request_deliveries WHERE request_id = ?")
    .get(pendingTurn.id);
  assert.equal(delivery()?.work_started_at, null, "delivery confirmed without a start");
  assert.equal((await start(pendingTurn.id, "information")).status, 409);
  assert.equal(delivery()?.work_started_at, null);
  assert.equal(open.mock.callCount(), 0);
  const key = `start:session:${f.caller.id}:${pendingTurn.id}`;
  const appendUser = (uuid: string, content: string) => appendFileSync(path,
    JSON.stringify({ type: "user", uuid, parentUuid: null, message: { role: "user", content } }) + "\n");
  // Check both an unchanged EOF and one reached after an unrelated input.
  for (const unrelated of [false, true]) {
    if (unrelated) appendUser(randomUUID(), "Fix CI");
    assert.equal((await start(pendingTurn.id, "work")).status, 425);
    assert.equal(delivery()?.request_record_id, null);
    assert.equal(delivery()?.work_started_at, null);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(announcementClaims.handedOff(key), false);
    assert.equal(speech.speak(instance), null);
  }
  const nativeUser = randomUUID();
  appendUser(nativeUser, received!);
  assert.equal((await start(pendingTurn.id, "work")).status, 200);
  assert.equal(delivery()?.request_record_id, nativeUser);
  assert.equal(announcementClaims.handedOff(key), true);
  const directive = speech.speak(instance);
  assert.ok(directive && "kind" in directive && directive.kind === "audio");
  assert.deepEqual(speech.audio(directive.id, instance), new Uint8Array([1]));
  assert.equal(speech.event(directive.id, instance, "ended"), "accepted");
  assert.equal((await start(pendingTurn.id, "work")).status, 200);
  assert.ok(delivery()?.work_started_at);
  assert.equal(open.mock.callCount(), 1);
  // Another input breaks the native parent chain, so the final needs a signed receipt.
  appendUser(randomUUID(), "One more question.");
  const staged = await post(f.agentHeaders);
  assert.equal(staged.status, 200);
  const receipt = (await staged.json()).receipt;
  assert.ok(receipt);
  assert.equal((await (await post(f.agentHeaders)).json()).receipt, receipt);
  f.registry.applyDriverEvent(f.caller.id, { kind: "bound", agentSessionId: f.caller.agentSessionId!, transcriptPath: null, modelId: null, pid: 12001 });
  assert.equal((await post(f.agentHeaders)).status, 403, "the previous process credential cannot retry a proposal");
  const renewed = readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(f.caller.id)}`), "utf8").trim();
  const resumed = await post({ ...f.agentHeaders, "x-mission-scout-credential": renewed });
  assert.equal(resumed.status, 200);
  assert.equal((await resumed.json()).receipt, receipt, "fresh authentication keeps the same conversation receipt");
});

test("starting a conversation cancels an armed spoken send and prevents submission past its deadline", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  for (const id of ["voice", "voice-spoken-replies", "voice-conversation"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  const { cancelWindow, listeningMode } = getVoiceConfig();
  t.after(() => setVoiceConfig({ cancelWindow, listeningMode }));
  setVoiceConfig({ listeningMode: "push-to-talk", cancelWindow: { enabled: true, seconds: 30 } });
  const f = fixture();
  const router = f.registry.voiceRouter!;
  const call = voiceStateStore.conversation!;
  t.after(() => { call.retire(); router.reset(); });
  const submit = t.mock.method(f.pending, "submitSpoken");
  const cards: import("../src/shared/voice-routing.ts").VoiceCard[] = [];
  t.after(f.registry.subscribe(event => { if (event.type === "voice_card") cards.push(event.card); }));

  // Supply a ready listener while keeping the dashboard route, coordinator and router wired by buildApp.
  const state = voiceStateStore.state();
  const roster: typeof state.roster = [{ key: "task:finch", name: "Finch", kind: "session", taskId: "finch",
    sessionId: f.target.id, role: "", colorId: null, agent: "claude", state: "running" }];
  t.mock.method(voiceStateStore, "state", () => ({ ...state, mode: "waiting-for-key", roster, conversation: call.projection(null) }));
  t.mock.method(voiceStateStore, "conversationListener", () => "fixture");
  t.mock.method(voiceStateStore, "replyPlayUnavailable", () => null);
  t.mock.method(voiceStateStore.speech, "open", () => null);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const id = "armed-before-conversation";
  assert.ok(await router.accept({ id, text: "Finch, check the build", capturedAt: Date.now(), backend: "fluidaudio", words: [] },
    { heldBeforeRelease: true }, { mode: "waiting-for-key", roster, backend: "fluidaudio" }));
  const armed = cards.at(-1)!;
  assert.equal(armed.id, id);
  assert.equal(armed.state, "pending");
  assert.equal(armed.deadline, Date.now() + 30_000);
  assert.equal(armed.parts[0]?.target?.sessionId, f.target.id);

  const response = await f.request("/api/voice/conversation", {
    action: "start", generation: call.epoch, sessionId: f.caller.id,
  }, f.headers, "PUT");
  assert.equal(response.status, 200);
  assert.equal(call.current?.sessionId, f.caller.id);
  assert.deepEqual(cards.map(card => [card.id, card.state, card.deadline]), [[id, "pending", armed.deadline], [id, "cancelled", null]]);
  t.mock.timers.tick(30_001);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(cards.at(-1)?.state, "cancelled");
  assert.equal(router.heard.list().find(entry => entry.id === id)?.outcome, "cancelled");
});

async function authenticatedConversation(t: import("node:test").TestContext, refuse?: (job: AnnouncementJob) => boolean) {
  const { conversationRequest } = await import("./helpers/conversation-request.ts");
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { scanWrittenReplies } = await import("../src/server/voice/direct-answer-records.ts");
  const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
  const { anchorOperatorRequest, retireDeliveredPendingTurnKey } = await import("../src/server/db.ts");
  const { injectionFingerprint } = await import("../src/server/injections.ts");
  const { withRequestLine } = await import("../src/shared/voice-direct-answers.ts");
  for (const id of ["voice", "voice-spoken-replies", "voice-conversation"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  const f = fixture();
  const sessionId = f.caller.id;
  const path = join(home, `conversation-${randomUUID()}.jsonl`);
  writeFileSync(path, "");
  f.registry.applyDriverEvent(sessionId, { kind: "bound", agentSessionId: f.caller.agentSessionId!, transcriptPath: path, modelId: null, pid: null });
  const credential = sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(sessionId)}`);
  const auth = { ...f.agentHeaders, "x-mission-scout-credential": readFileSync(credential, "utf8").trim() };
  const requestId = randomUUID();
  const text = "Did CI pass?";
  const lines: string[] = [];
  let lastJob: AnnouncementJob | undefined;
  t.mock.method(voiceStateStore.speech, "open", (_purpose: string, words: string, _card: null, job?: AnnouncementJob) => {
    if (job && refuse?.(job)) return null;
    lastJob = job;
    lines.push(job?.render() ?? words);
    return { id: randomUUID() };
  });
  const call = conversationRequest(t, f.registry, sessionId, requestId, text,
    (_, queued) => { queued(requestId); return "sent"; }, () => voiceStateStore.speech);
  // Staging and final verification must work even when the prompt has no guidance to render.
  t.mock.method(call, "guidance", () => null);
  const previous = voiceStateStore.conversation;
  voiceStateStore.conversation = call;
  t.after(() => { voiceStateStore.conversation = previous; });
  const before = lines.length;
  const prompt = withRequestLine(text, requestId, null);
  const queued = createPendingTurn({ noteKey: sessionId, id: requestId, text, spokenWords: text, now: Date.now(),
    operatorTarget: { sessionId, answerPolicy: "conversation" } });
  const turn = claimNextPendingTurn(sessionId, Date.now(), queued, words => words)!;
  const transcript = sessionMessages(f.registry.getSession(sessionId)!)!;
  const snapshot = transcript.read.snapshot!(path)!;
  anchorOperatorRequest(requestId, turn.revision, snapshot.fileId!, snapshot.size, injectionFingerprint(prompt));
  retireDeliveredPendingTurnKey(requestId, turn.revision, Date.now(), null, sessionId, f.registry.operatorReplyIdentity(sessionId)!);
  const userId = randomUUID();
  const append = (record: object) => appendFileSync(path, JSON.stringify(record) + "\n");
  append({ type: "user", uuid: userId, parentUuid: null, message: { role: "user", content: prompt } });

  const propose = (writtenAnswer?: string) => f.request("/mcp/spoken-reply", {
    requestId, kind: "information", final: true, takeaway: "CI passed.", writtenAnswer,
  }, auth);
  const finish = (written: string) => {
    const recordId = randomUUID();
    append({ type: "assistant", uuid: recordId, parentUuid: userId, message: {
      role: "assistant", stop_reason: "end_turn", content: written,
    } });
    const finals: string[] = [];
    const scan = () => scanWrittenReplies(f.registry, (owner, id, evidence, final) => {
      assert.deepEqual([owner, id, evidence, final.recordId], [sessionId, requestId, "exact-prose", recordId]);
      finals.push(final.text);
      admitWrittenAnswer(f.registry, owner, id, evidence, final, undefined, () => call);
    });
    scan();
    scan();
    assert.deepEqual(finals, [written]);
    assert.equal(call.hasGrant(sessionId, requestId), false);
  };
  const postWork = (fields: object) => f.request("/mcp/spoken-reply", {
    requestId, kind: "work", final: false, ...fields,
  }, auth);
  const beginCycle = () => {
    f.registry.applyDriverEvent(sessionId, { kind: "state", state: "working", activity: null });
    call.delivered(sessionId, requestId, f.registry.getSession(sessionId)!.workCycle!.generation);
  };
  const startWork = async () => {
    beginCycle();
    assert.equal((await postWork({})).status, 200);
  };
  return { requestId, propose, finish, playback: () => lines.slice(before), postWork, beginCycle, startWork, append, userId,
    latestJob: () => lastJob, call, session: () => f.registry.getSession(sessionId)! };
}

for (const path of ["start", "milestone", "final staging", "final playback"]) {
  test(`an unconfirmed SDK read without a delivery notification blocks ${path}`, async t => {
    const { call, session, requestId, beginCycle, postWork, playback, propose } = await authenticatedConversation(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    beginCycle();
    const written = "All checks passed.\n\n<spoken>CI passed.</spoken>";
    if (path === "milestone") assert.equal((await postWork({})).status, 200);
    if (path === "final playback") assert.equal((await propose(written)).status, 200);
    const before = playback();
    call.awaitRead(session().id, requestId, () => "unconfirmed");
    if (path === "final playback") {
      let filed = 0;
      call.final(session().id, requestId, call.current!.identity, written, {
        cue: "", file() { filed++; }, wait() {}, tail: () => null, handedOff() {}, settled() {},
      });
      assert.equal(filed, 1);
    } else {
      const response = path === "start" ? await postWork({}) : path === "milestone" ?
        await postWork({ update: { event: "progress", milestone: "compiled", spoken: "<spoken>CI passed.</spoken>" } }) :
        await propose(written);
      assert.equal(response.status, 409);
    }
    assert.deepEqual(playback(), before);
  });
}

test("an authenticated work-start receipt speaks before the state timer and the timer cannot repeat it", async t => {
  const { beginCycle, postWork, playback, latestJob, call } = await authenticatedConversation(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  beginCycle();
  assert.deepEqual(playback(), []);
  const receipt = await postWork({});
  assert.equal(receipt.status, 200);
  assert.deepEqual(await receipt.json(), { instruction: "work-started", receipt: null });
  assert.deepEqual(playback(), ["I’m on it."]);
  const start = latestJob()!;
  assert.equal(start.conversation, call.epoch);
  assert.equal(start.checkHandoff?.(), true);
  start.handedOff?.();
  t.mock.timers.tick(2000);
  assert.deepEqual(playback(), ["I’m on it."]);
});

test("a refused authenticated work start reaches handoff once when the state timer fires", async t => {
  let available = false;
  const offers: string[] = [];
  const { startWork, playback, latestJob, call, session, requestId } = await authenticatedConversation(t, job => {
    if (job.render() !== "I’m on it.") return false;
    offers.push(job.eventKey);
    return !available;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const epoch = call.epoch;
  await startWork();
  const generation = session().workCycle!.generation;
  assert.equal(offers.length, 1);
  assert.deepEqual(playback(), []);

  available = true;
  t.mock.timers.tick(1199);
  assert.deepEqual(playback(), []);
  t.mock.timers.tick(1);
  assert.deepEqual(playback(), ["I’m on it."]);
  const start = latestJob()!;
  assert.equal(start.conversation, epoch);
  assert.deepEqual(call.replyEligibility(session().id, requestId), { status: "eligible", generation });
  assert.equal(session().workCycle?.generation, generation);
  assert.ok(session().workCycle?.active);
  assert.equal(start.checkHandoff?.(), true);
  start.handedOff?.();
  t.mock.timers.tick(2000);
  assert.deepEqual(offers, [start.eventKey, start.eventKey]);
  assert.deepEqual(playback(), ["I’m on it."]);
});

for (const cue of ["work start", "milestone"]) {
  test(`a queued ${cue} loses native attribution at handoff while the same call and work cycle stay active`, async t => {
    const { startWork, postWork, append, userId, latestJob, call, session, requestId } = await authenticatedConversation(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await startWork();
    const generation = session().workCycle!.generation;
    if (cue === "milestone") {
      const update = { event: "progress", milestone: "compiled", spoken: "<spoken>The compiler checks passed.</spoken>" };
      assert.equal((await postWork({ update })).status, 200);
    }
    const job = latestJob()!;
    assert.equal(job.render(), cue === "milestone" ? "The compiler checks passed." : "I’m on it.");
    assert.equal(job.checkHandoff?.(), true);

    append({ type: "user", uuid: randomUUID(), parentUuid: userId, message: { role: "user", content: "Check the logs too." } });
    assert.equal(call.epoch, job.conversation);
    assert.deepEqual(call.replyEligibility(session().id, requestId), { status: "eligible", generation });
    assert.equal(session().workCycle?.generation, generation);
    assert.ok(session().workCycle?.active);
    assert.ok(job.valid(), "the conversation and work cycle still permit playback");
    assert.equal(job.checkHandoff?.(), false, "the newer native input superseded the queued request");
    if (cue === "work start") {
      t.mock.timers.tick(1199);
      assert.equal(latestJob(), job);
      t.mock.timers.tick(1);
      const stateStart = latestJob()!;
      assert.notEqual(stateStart.eventKey, job.eventKey);
      assert.equal(stateStart.render(), "I’m on it.");
      assert.equal(stateStart.conversation, call.epoch);
      assert.equal(session().workCycle?.generation, generation);
      assert.deepEqual([job, stateStart].map(start => start.checkHandoff?.()), [false, true]);
      stateStart.handedOff?.();
      t.mock.timers.tick(2000);
      assert.equal(latestJob(), stateStart);
      assert.equal(job.checkHandoff?.(), false);
    }
  });
}

test("authenticated work update rejects mixed final fields (400), retries attribution (425), speaks once (200) and refuses duplicates (409)", async t => {
  const { postWork, startWork, append, userId, playback } = await authenticatedConversation(t);
  await startWork();
  const before = playback();
  const update = { event: "progress", milestone: "build", spoken: "<spoken>The build passed.</spoken>" };
  const mixed = await postWork({ update, writtenAnswer: "The full answer." });
  assert.equal(mixed.status, 400);
  assert.deepEqual(await mixed.json(), { error: "A work update must stand alone with final false." });
  assert.deepEqual(playback(), before);
  // More than one scan page. The first check cannot yet rule out a later input.
  let parentUuid = userId;
  for (let i = 0; i < 80; i++) {
    const uuid = randomUUID();
    append({ type: "assistant", uuid, parentUuid, message: { role: "assistant", content: "x".repeat(8192) } });
    parentUuid = uuid;
  }
  const pending = await postWork({ update });
  assert.equal(pending.status, 425);
  assert.deepEqual(await pending.json(), { error: "Checking the active request." });
  assert.deepEqual(playback(), before);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const accepted = await postWork({ update });
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { instruction: "work-update", receipt: null });
  assert.deepEqual(playback(), [...before, "The build passed."]);
  t.mock.timers.tick(180_000);
  assert.equal((await postWork({ update })).status, 409);
  assert.deepEqual(playback(), [...before, "The build passed."]);
  const next = { ...update, milestone: "tests", spoken: "<spoken>The tests passed.</spoken>" };
  assert.equal((await postWork({ update: next })).status, 200);
  assert.deepEqual(playback(), [...before, "The build passed.", "The tests passed."]);
});

test("authenticated conversation staging rejects a missing writtenAnswer without staging or playback and accepts the exact prose on retry", async t => {
  const { openDb } = await import("../src/server/db.ts");
  const { requestId, propose, finish, playback } = await authenticatedConversation(t);
  const delivery = () => openDb().prepare(`SELECT staged_at, proposed_final_hash, receipt, reply_kind, final_record_id
    FROM operator_request_deliveries WHERE request_id = ?`).get(requestId)!;
  const missing = await propose();
  assert.equal(missing.status, 409);
  assert.deepEqual(await missing.json(), {
    error: "Call spoken_reply again with writtenAnswer set to the exact full final you will write.",
  });
  assert.deepEqual({ ...delivery() }, {
    staged_at: null, proposed_final_hash: null, receipt: null, reply_kind: null, final_record_id: null,
  });
  assert.deepEqual(playback(), []);

  const written = "All four checks passed on the branch.\n\n<spoken>CI passed.</spoken>";
  const retry = await propose(written);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { instruction: "exact-prose", receipt: null });
  const staged = delivery();
  assert.ok(staged.staged_at && staged.proposed_final_hash);
  assert.equal(staged.final_record_id, null);
  assert.deepEqual(playback(), []);
  finish(written);
  assert.deepEqual(playback(), ["CI passed."]);
});

test("authenticated conversation staging asks once for a correction, keeps the second invalid final intact and offers only one failure cue", async t => {
  const { propose, finish, playback } = await authenticatedConversation(t);
  const body = "All four checks passed. The deployment log is attached to the build.";
  const first = await propose(body + "\n\n<spoken>CI passed</spoken>");
  assert.equal(first.status, 409);
  assert.match((await first.json()).error, /Supply a spoken summary once/);
  const written = body + "\n\n<spoken>CI passed. Lint passed. Tests passed. Build passed.</spoken>";
  const second = await propose(written);
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { instruction: "exact-prose", receipt: null });
  assert.deepEqual(playback(), []);
  finish(written);
  assert.deepEqual(playback(), ["I couldn’t get a spoken answer."]);
});

test("a delivered conversation work start is acknowledged silently even with work-start audio enabled", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { openDb, retireDeliveredPendingTurnKey } = await import("../src/server/db.ts");
  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  const before = getVoiceConfig().spokenReplies;
  t.after(() => setVoiceConfig({ spokenReplies: before }));
  setVoiceConfig({ spokenReplies: { workStarted: true } });
  t.mock.method(voiceStateStore, "speakerUnavailable", () => null);
  const open = t.mock.method(voiceStateStore.speech, "open", () => null);
  const f = fixture();
  const sessionId = f.caller.id;
  const start = async (answerPolicy: "conversation" | "explicit") => {
    const requestId = randomUUID();
    const queued = createPendingTurn({ noteKey: sessionId, id: requestId, text: "Fix CI", spokenWords: "Fix CI",
      now: Date.now(), operatorTarget: { sessionId, answerPolicy } });
    const turn = claimNextPendingTurn(sessionId, Date.now(), queued, words => words)!;
    retireDeliveredPendingTurnKey(requestId, turn.revision, Date.now(), null, sessionId, f.registry.operatorReplyIdentity(sessionId));
    const response = await f.request("/mcp/spoken-reply", { requestId, kind: "work", final: false });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { instruction: "work-started", receipt: null });
    assert.ok(openDb().prepare("SELECT work_started_at FROM operator_request_deliveries WHERE request_id = ?")
      .get(requestId)?.work_started_at);
  };
  await start("conversation");
  assert.equal(open.mock.callCount(), 0);
  await start("explicit");
  assert.equal(open.mock.callCount(), 1, "the same speaker can announce an ordinary work start");
});

test("a late first authenticated work start checks the bound transcript before any listener handoff", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { scanWrittenReplies } = await import("../src/server/voice/direct-answer-records.ts");
  const { anchorOperatorRequest, openDb, retireDeliveredPendingTurnKey } = await import("../src/server/db.ts");
  const { injectionFingerprint } = await import("../src/server/injections.ts");
  const { withRequestLine } = await import("../src/shared/voice-direct-answers.ts");
  for (const flag of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id: flag, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id: flag, enabled: false }));
  }
  const before = getVoiceConfig().spokenReplies;
  t.after(() => setVoiceConfig({ spokenReplies: before }));
  setVoiceConfig({ spokenReplies: { workStarted: true } });
  t.mock.method(voiceStateStore, "speakerUnavailable", () => null);
  const open = t.mock.method(voiceStateStore.speech, "open");
  const f = fixture();
  const path = join(home, "late-work-start.jsonl");
  writeFileSync(path, "");
  f.registry.applyDriverEvent(f.caller.id, { kind: "bound", agentSessionId: f.caller.agentSessionId!, transcriptPath: path, modelId: null, pid: null });
  const caller = f.registry.getSession(f.caller.id)!;
  const auth = { ...f.agentHeaders, "x-mission-scout-credential": readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(caller.id)}`), "utf8").trim() };
  for (const progressRecords of [0, 80]) {
    const requestId = randomUUID();
    const prompt = withRequestLine("Fix CI", requestId, null);
    createPendingTurn({ noteKey: caller.id, id: requestId, text: "Fix CI", now: 1, operatorTarget: { sessionId: caller.id } });
    const turn = claimNextPendingTurn(caller.id, 2)!;
    const transcript = sessionMessages(caller)!;
    const snapshot = transcript.read.snapshot!(path)!;
    anchorOperatorRequest(requestId, turn.revision, snapshot.fileId!, snapshot.size, injectionFingerprint(prompt));
    retireDeliveredPendingTurnKey(requestId, turn.revision, 3, null, caller.id, f.registry.operatorReplyIdentity(caller.id)!);
    const userId = randomUUID();
    const append = (record: object) => appendFileSync(path, JSON.stringify(record) + "\n");
    append({ type: "user", uuid: userId, parentUuid: null, message: { role: "user", content: prompt } });
    const delivery = () => openDb().prepare("SELECT request_record_id, work_started_at, work_turn_ended_at FROM operator_request_deliveries WHERE request_id = ?").get(requestId)!;
    scanWrittenReplies(f.registry, () => assert.fail("no final was staged"));
    assert.equal(delivery().request_record_id, userId);
    // The longer transcript needs a second bounded read to reach its terminal record.
    let parentUuid = userId;
    for (let i = 0; i < progressRecords; i++) {
      const uuid = randomUUID();
      append({ type: "assistant", uuid, parentUuid, message: { role: "assistant", content: "x".repeat(8192) } });
      parentUuid = uuid;
    }
    append({ type: "assistant", uuid: randomUUID(), parentUuid, message: { role: "assistant", stop_reason: "end_turn", content: "CI passed." } });
    assert.equal(delivery().work_turn_ended_at, null);
    const start = () => f.request("/mcp/spoken-reply", { requestId, kind: "work", final: false }, auth);
    if (progressRecords) {
      assert.equal((await start()).status, 425);
      assert.equal(delivery().work_started_at, null);
      assert.equal(open.mock.callCount(), 0);
    }
    assert.equal((await start()).status, 409);
    assert.ok(delivery().work_turn_ended_at);
    assert.equal(delivery().work_started_at, null);
    assert.equal((await start()).status, 409);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(voiceStateStore.speech.speak("fixture-listener"), null);
  }
});

async function amendmentFixture(t: import("node:test").TestContext) {
  const { desktopAuthorizationChannel } = await import("./helpers/desktop-authorization-channel.ts");
  const { armSessionControlAuthorization } = await import("../src/main/session-control-authorization.ts");
  const { GOAL_AMENDMENT_DECISION } = await import("../src/shared/goal.ts");
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { RELAYED_GOAL_FLAG } = await import("../src/shared/feature-flag-registry.ts");
  const f = fixture(desktopAuthorizationChannel().authorize);
  const flag = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: RELAYED_GOAL_FLAG, enabled });
  flag(true);
  t.after(() => flag(false));
  f.registry.setSessionControlEnabled(f.caller.id, true);
  const task = mkTask({ id: `task-${f.target.id}`, kind: "ship", status: "running", sessionId: f.target.id, repoRoot: home });
  f.registry.upsertTask(task);
  const seed = (objective: string, sessionId = f.target.id) => seedGoal(f.registry, sessionId, {
    objective, prompt: objective, promptRevision: 1, objectiveVersion: 1, resolvedPromptRevision: 1, relationship: "initial",
  });
  const original = seed("Limit voice to two minutes.")!;
  const propose = (replaces = "two", replacement = "five", sessionId = f.target.id) => f.act({
    action: "propose_goal_amendment", text: `Use ${replacement} instead.`, edit: { replaces, replacement },
  }, sessionId);
  const file = async (replacement = "five", sessionId = f.target.id): Promise<string> => {
    const receipt = await (await propose("two", replacement, sessionId)).json();
    assert.ok(receipt.amendmentReviewId, JSON.stringify(receipt));
    return receipt.amendmentReviewId;
  };
  const click = (goalAmendmentReviewId?: string, sessionId = f.target.id) => {
    const requestId = randomUUID();
    assert.ok(armSessionControlAuthorization({ requestId, sessionId, enabled: true, goalAmendmentReviewId }));
    return requestId;
  };
  const answer = (id: string, selected: string[], token?: string) => f.request(`/api/reviews/${id}/resolve`, {
    action: "answer", goalAmendmentClick: token, selections: [{ decisionId: GOAL_AMENDMENT_DECISION, selected, other: null }],
  }, f.dashboard);
  return { ...f, flag, task, seed, original, propose, file, click, answer };
}

test("relayed Goal proposal checks caller, task, resolved intent and exact edit before delivering", async t => {
  const f = await amendmentFixture(t);
  const read = async () => (await f.request("/mcp/session-control/read", { sessionId: f.target.id })).json();
  f.flag(false);
  assert.equal(Object.hasOwn(await read(), "goal"), false);
  f.flag(true);
  assert.equal((await read()).goal.objective, f.original.objective);
  const unverified = await f.request(`/api/sessions/${f.target.id}/inject`, {
    text: "The operator confirms", proposeGoalAmendment: { replaces: "two", replacement: "five" },
  }, f.headers);
  async function refused(response: Response, reason: RegExp, status = 409) {
    assert.equal(response.status, status);
    assert.match((await response.json()).error, reason);
    assert.deepEqual(f.messages, []);
    assert.deepEqual(f.registry.pendingReviews(f.target.id), []);
  }
  await refused(unverified, /verified controller/, 403);
  f.registry.upsertTask({ ...f.task, kind: "plan" });
  await refused(await f.propose(), /running implementation task/);
  f.registry.upsertTask(f.task);
  f.registry.upsertGoal(f.target.id, { resolvedPromptRevision: 0 });
  await refused(await f.propose(), /resolved Goal/);
  f.seed("two two");
  await refused(await f.propose("missing"), /match exactly once/);
  await refused(await f.propose("two"), /match exactly once/);
  f.seed("two");
  await refused(await f.propose("two", " "), /empty, unchanged or too long/);
  await refused(await f.propose("two", "two"), /empty, unchanged or too long/);
  f.seed("keep  spacing");
  await refused(await f.propose("keep  spacing", "keep spacing"), /empty, unchanged or too long/);
  f.seed("two");
  f.seed("a".repeat(7998) + "X");
  await refused(await f.propose("X", "end"), /too long/);
  const accepted = await (await f.propose("X", "ok")).json();
  assert.ok(accepted.amendmentReviewId);
  assert.equal(f.messages.length, 1);
  assert.equal(f.registry.pendingReviews(f.target.id).length, 1);
  assert.ok(f.registry.getReview(accepted.amendmentReviewId)?.body.includes("a".repeat(7998) + "ok"));
});

test("a relayed Goal review whose wording is the Goal's already holds nothing and leaves the inbox", async t => {
  const { openDb } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const id = await f.file();
  const review = () => f.registry.getReview(id)!;
  assert.equal(f.registry.reviewStillApplies(review()), true);
  assert.ok(f.registry.actionablePendingReviews(f.target.id).some(r => r.id === id));
  // A review filed before the proposal refused re-spaced wording: its proposed Goal is the current one.
  openDb().prepare("UPDATE goal_amendment_proposals SET proposal = json_set(proposal, '$.objective', json_extract(proposal, '$.intent.objective') || '  ') WHERE review_id = ?").run(id);
  assert.equal(f.registry.reviewStillApplies(review()), false);
  assert.equal(f.registry.actionablePendingReviews(f.target.id).some(r => r.id === id), false);
});

test("relayed Goal controller rejects blank instructions and empty edit passages before delivery, and accepts one character per field", async t => {
  const { loadPendingReviews, openDb } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const filed = openDb().prepare("SELECT id FROM reviews WHERE session_id = ?");
  const propose = (text: string, replaces: string, replacement: string) =>
    f.act({ action: "propose_goal_amendment", text, edit: { replaces, replacement } });

  for (const [text, replaces, replacement] of [
    [" \t\n", ".", "!"],
    ["!", "", "!"],
    ["!", ".", ""],
  ] as const) {
    const response = await propose(text, replaces, replacement);
    assert.equal(response.status, 400, JSON.stringify({ text, replaces, replacement }));
    assert.deepEqual(f.messages, []);
    assert.deepEqual(filed.all(f.target.id), []);
  }

  const accepted = await propose("!", ".", "!");
  assert.equal(accepted.status, 200);
  const receipt = await accepted.json();
  assert.equal(receipt.submitVerified, true);
  assert.deepEqual(f.messages, [{ id: f.target.id, text: "!" }]);
  const pending = loadPendingReviews(f.target.id);
  assert.deepEqual(pending.map(review => review.id), [receipt.amendmentReviewId]);
  assert.equal(pending[0]?.goalAmendment?.proposedGoal, "Limit voice to two minutes!");
});

for (const field of ["text", "replacement"] as const) test(`relayed Goal controller accepts 4000 characters of ${field} and rejects 4001 before delivery`, async t => {
  const f = await amendmentFixture(t);
  const propose = (length: number) => f.act({
    action: "propose_goal_amendment",
    text: field === "text" ? "x".repeat(length) : "Change the limit.",
    edit: { replaces: "two", replacement: field === "replacement" ? "y".repeat(length) : "five" },
  });
  const tooLong = await propose(4001);
  assert.equal(tooLong.status, 400);
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.registry.pendingReviews(f.target.id), []);

  const response = await propose(4000);
  assert.equal(response.status, 200);
  const receipt = await response.json();
  assert.equal(receipt.ok, true);
  const text = field === "text" ? "x".repeat(4000) : "Change the limit.";
  const replacement = field === "replacement" ? "y".repeat(4000) : "five";
  assert.deepEqual(f.messages, [{ id: f.target.id, text }]);
  const [review] = f.registry.pendingReviews(f.target.id);
  assert.ok(review && review.id === receipt.amendmentReviewId);
  assert.ok(review.body.includes(`Delivered instruction\n${text}\n\n`));
  assert.ok(review.body.includes(`Proposed Goal\nLimit voice to ${replacement} minutes.\n\n`));
  assert.deepEqual(f.registry.getGoal(f.target.id), f.original);
});

test("relayed Goal controller files an exact 8000-character match and rejects 8001 before delivery or filing", async t => {
  const { loadReview, openDb } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const passage = "a".repeat(8000);
  f.seed(passage);
  const text = "Apply the five-minute limit.";
  const replacement = "Limit voice to five minutes.";
  const propose = (replaces: string) => f.act({ action: "propose_goal_amendment", text, edit: { replaces, replacement } });

  const accepted = await propose(passage);
  assert.equal(accepted.status, 200);
  const receipt = await accepted.json();
  assert.equal(receipt.submitVerified, true);
  const delivery = { id: f.target.id, text };
  assert.deepEqual(f.messages, [delivery]);
  const review = loadReview(receipt.amendmentReviewId);
  assert.equal(review?.status, "pending");
  assert.equal(review.goalAmendment?.currentGoal, passage);
  assert.equal(review.goalAmendment?.proposedGoal, replacement);

  const rejected = await propose(passage + "a");
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /replaces/);
  assert.deepEqual(f.messages, [delivery]);
  const filed = openDb().prepare("SELECT id FROM reviews WHERE session_id = ?").all(f.target.id);
  assert.deepEqual(filed.map(row => row.id), [review.id]);
});

test("relayed Goal review rejects invalid choices and records Keep current Goal without holding completion", async t => {
  const { GOAL_AMENDMENT_DECISION } = await import("../src/shared/goal.ts");
  const { pendingFor } = await import("../src/server/home-dispatch/approval.ts");
  const { loadReview, getSessionGoal } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const id = await f.file();
  assert.deepEqual(pendingFor(loadReview(id)!, false), {
    reviewId: id, kind: "question", question: "Amend this session's Goal?", allowsText: false, dashboardOnly: true, decisions: 1,
  });
  assert.ok(f.registry.completionHeldByQuestion(f.target));
  for (const selection of [
    { selected: ["confirm", "decline"] },
    { selected: ["confirm"], chat: true },
    { selected: ["confirm"], other: "Use a different limit." },
    { selected: ["confirm"], note: "Only for browser messages." },
  ]) {
    const invalid = await f.request(`/api/reviews/${id}/resolve`, {
      action: "answer", goalAmendmentClick: f.click(id),
      selections: [{ decisionId: GOAL_AMENDMENT_DECISION, ...selection }],
    }, f.dashboard);
    assert.equal(invalid.status, 400, JSON.stringify(selection));
    assert.match((await invalid.json()).error, /Choose whether to confirm/);
    assert.equal(loadReview(id)?.status, "pending");
    assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
  }
  assert.equal((await f.answer(id, ["decline"])).status, 200);
  const review = loadReview(id)!;
  assert.equal(review.status, "answered");
  assert.equal(review.resolvedBy, "human");
  assert.deepEqual(review.selections?.[0]?.selected, ["decline"]);
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
  assert.deepEqual(f.registry.pendingReviews(f.target.id), []);
  assert.deepEqual(f.registry.getGoal(f.target.id), f.original);
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
});

test("operator dismissal of a pending relayed Goal amendment preserves the Goal revision and releases the completion hold", async t => {
  const { getSessionGoal, loadReview } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const id = await f.file();
  assert.equal(loadReview(id)?.status, "pending");
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);

  const response = await f.request(`/api/reviews/${id}/resolve`, { action: "dismiss" }, f.dashboard);
  assert.equal(response.status, 200);
  const review = loadReview(id);
  assert.ok(review);
  assert.equal(review.status, "dismissed");
  assert.equal(review.resolvedBy, "human");
  assert.equal(review.selections, null);
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
  assert.deepEqual(f.registry.getGoal(f.target.id), f.original);
  assert.deepEqual(f.registry.pendingReviews(f.target.id), []);
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
});

test("relayed Goal desktop clicks bind the review, distinguish grants, and are single-use", async t => {
  const f = await amendmentFixture(t);
  const first = await f.file("five");
  const second = await f.file("four");
  const wrong = f.click(first);
  assert.equal((await f.answer(second, ["confirm"], wrong)).status, 403);
  assert.equal((await f.answer(first, ["confirm"], wrong)).status, 403);
  assert.equal((await f.answer(first, ["confirm"], f.click())).status, 403);

  assert.equal(f.registry.sessionControlEnabled(f.target.id), false);
  const grant = await f.request(`/api/sessions/${f.target.id}/session-control`, {
    enabled: true, requestId: f.click(first),
  }, f.headers, "PUT");
  assert.equal(grant.status, 403);
  assert.equal(f.registry.sessionControlEnabled(f.target.id), false);

  assert.equal(f.registry.pendingReviews(f.target.id).length, 2);
  assert.deepEqual(f.registry.getGoal(f.target.id), f.original);
  const right = f.click(first);
  assert.equal((await f.answer(first, ["confirm"], right)).status, 200);
  assert.equal((await f.answer(first, ["confirm"], right)).status, 403);
  assert.equal((await f.answer(second, ["confirm"], f.click(second))).status, 409, "the other proposal is now stale");
  assert.equal(f.registry.getReview(second)?.status, "pending");
  assert.equal(f.registry.getGoal(f.target.id)?.promptRevision, 2);
});

for (const decision of ["decline", "dismiss"] as const) test(`an authenticated controller cannot ${decision} a relayed Goal amendment or release its hold`, async t => {
  const { GOAL_AMENDMENT_DECISION } = await import("../src/shared/goal.ts");
  const { getSessionGoal, loadReview } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const id = await f.file();
  const pending = loadReview(id);
  assert.equal(pending?.status, "pending");
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);
  const response = await f.act({
    action: "resolve_review", reviewId: id,
    resolution: decision === "dismiss"
      ? { action: "dismiss", response: null, by: "human", selections: null }
      : { action: "answer", response: null, by: "human", selections: [{ decisionId: GOAL_AMENDMENT_DECISION, selected: ["decline"], other: null }] },
  });
  assert.equal(response.status, 403);
  assert.match((await response.json()).error, /Only the operator can decide/);
  assert.deepEqual(loadReview(id), pending);
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
});

for (const removal of ["archived", "deleted"] as const) test(`a relayed Goal proposal stays stale when its started binding is paused and then ${removal}`, async t => {
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { readWorkflowContextRaw } = await import("../src/server/workflows/context.ts");
  const { BUG_FIX_REVIEW_WORKFLOW_ID } = await import("../src/shared/builtin-workflow.ts");
  const { getSessionGoal, loadReview, openDb } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const finish = deferred();
  const workflows = new WorkflowManager(f.registry, undefined, {
    // Keep the first submission in capture while the desktop confirmation arrives.
    readContextRaw: async (...args) => {
      await finish.promise;
      return readWorkflowContextRaw(...args);
    },
  });
  const store = workflows.store;
  const beforeBinding = await f.file("three");
  const bound = workflows.createBinding({
    workflowVersionId: store.getWorkflow(BUG_FIX_REVIEW_WORKFLOW_ID)!.currentVersionId!,
    sessionId: f.target.id, triggerMode: "manual", deliveryMode: "preview",
  });
  assert.ok(bound.ok);
  const binding = bound.value;
  const id = await f.file();
  const bindingRecord = openDb().prepare(`
    SELECT json_extract(proposal, '$.workflowBindingIds') AS binding_ids, frozen_by_binding_id
    FROM goal_amendment_proposals WHERE review_id = ?
  `);
  assert.equal(bindingRecord.get(beforeBinding)?.binding_ids, "[]");
  assert.equal(bindingRecord.get(id)?.binding_ids, JSON.stringify([binding.id]));
  const question = f.reviews.create(f.target.id, "input", "Which mode?", "Choose a mode.", null, { snoozable: true });
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 3);
  const started = workflows.enqueueSubmit(binding.id, { requestId: randomUUID() });
  assert.ok(started.ok);
  t.after(async () => {
    if (store.activeRunForBinding(binding.id)) workflows.cancel(started.value.run.id, randomUUID());
    finish.resolve();
    await workflows.stop();
  });
  assert.equal(store.latestRunForBinding(binding.id)?.intent?.rawGoal, f.original.objective);
  assert.equal(bindingRecord.get(id)?.frozen_by_binding_id, binding.id);
  assert.equal(bindingRecord.get(beforeBinding)?.frozen_by_binding_id, binding.id);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 1, "run publication drops the amendment from the session count");
  assert.equal(f.registry.completionHeldByQuestion(f.target), true, "the independent question still holds completion");
  f.reviews.resolve(question.id, "answer", "Both modes.", "human");
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 0);
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
  assert.equal(f.registry.hasPendingReviewCall(f.target.id), false);
  assert.equal((await f.answer(id, ["confirm"], f.click(id))).status, 409);
  assert.equal(store.latestRunForBinding(binding.id)?.status, "capturing");
  assert.equal(loadReview(id)?.status, "pending");
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
  assert.ok(workflows.cancel(started.value.run.id, randomUUID()).ok);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 0);
  assert.ok(workflows.updateBinding(binding.id, { state: "paused" }).ok);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 0);
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
  assert.equal((await f.answer(id, ["confirm"], f.click(id))).status, 409);
  assert.equal((await f.answer(beforeBinding, ["confirm"], f.click(beforeBinding))).status, 409);
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);

  // This proposal arrived after the earlier run, with no active binding of its own.
  const later = await f.file("four");
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 1);
  assert.ok(workflows.reattach(binding.id, f.target.id).ok);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 0);
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
  const removed: Array<[string, number | undefined]> = [];
  t.after(f.registry.subscribe(event => {
    if (event.type === "workflow_binding_remove") removed.push([event.id, f.registry.getSession(f.target.id)?.pendingReviews]);
  }));
  if (removal === "archived") {
    assert.ok(workflows.archiveBinding(binding.id).ok);
    assert.equal(store.getBinding(binding.id)?.state, "archived");
  } else {
    f.registry.clearWorkflowState(f.original.noteKey);
    assert.equal(store.getBinding(binding.id), null);
  }
  assert.deepEqual(removed, [[binding.id, 1]]);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 1);
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);
  assert.equal(loadReview(later)?.status, "pending");
  assert.equal((await f.answer(id, ["confirm"], f.click(id))).status, 409);
  assert.equal((await f.answer(beforeBinding, ["confirm"], f.click(beforeBinding))).status, 409);
  assert.equal(loadReview(id)?.status, "pending");
  assert.equal(loadReview(beforeBinding)?.status, "pending");
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
  assert.equal((await f.answer(later, ["confirm"], f.click(later))).status, 200);
  assert.equal(getSessionGoal(f.original.noteKey)?.objective, "Limit voice to four minutes.");
  assert.equal(getSessionGoal(f.original.noteKey)?.promptRevision, 2);
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
});

test("a superseded relayed Goal stays pending across restart and releases only its own hold", async t => {
  const f = await amendmentFixture(t);
  const first = await f.file();
  const second = await f.file("four");
  const question = f.reviews.create(f.target.id, "input", "Which mode?", "Choose a mode.", null, { snoozable: true });
  assert.equal((await f.answer(second, ["confirm"], f.click(second))).status, 200);
  assert.ok(f.registry.completionHeldByQuestion(f.target), "the ordinary question still holds completion");
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 1);
  f.reviews.resolve(question.id, "answer", "Both modes.", "human");
  const restored = new Registry();
  const target = restored.registerSdkSession({ id: f.target.id, agent: f.target.agent, name: f.target.name,
    cwd: home, agentSessionId: f.target.agentSessionId });
  assert.equal(restored.getReview(first)?.status, "pending");
  assert.equal(target.pendingReviews, 0);
  assert.equal(restored.completionHeldByQuestion(target), false);
});

async function bindAmendmentWorkflow(session: Session, goal: SessionGoal) {
  const { WorkflowStore } = await import("../src/server/workflows/store.ts");
  const { BUG_FIX_REVIEW_WORKFLOW_ID } = await import("../src/shared/builtin-workflow.ts");
  const store = new WorkflowStore();
  const binding = store.insertBinding({
    id: randomUUID(), workflowVersionId: store.getWorkflow(BUG_FIX_REVIEW_WORKFLOW_ID)!.currentVersionId!,
    noteKey: goal.noteKey, sessionId: session.id, sessionAgent: session.agent, sessionName: session.name,
    sessionCwd: session.cwd, sessionRepoRoot: home, triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 2, now: Date.now(),
  });
  const start = () => {
    const trigger = { triggerSource: "manual" as const, triggerKey: randomUUID(), now: Date.now() };
    return store.createInitialSubmission({
      ...trigger, id: randomUUID(), binding, intent: { rawGoal: goal.objective!, refinedGoal: null,
        sourceNoteKey: binding.noteKey, decisions: [], frozenAt: trigger.now },
    }, { ...trigger, id: randomUUID(), context: {}, evidence: {} });
  };
  return { store, binding, start };
}

for (const removal of ["archived", "deleted"] as const) test(`a relayed Goal delivery cannot file a proposal if its captured binding runs and is ${removal} during delivery`, async t => {
  const { getSessionGoal } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const { store, binding, start } = await bindAmendmentWorkflow(f.target, f.original);
  const send = f.sdk.send.bind(f.sdk);
  const duringDelivery = t.mock.method(f.sdk, "send", async (...args: Parameters<typeof send>) => {
    const result = await send(...args);
    assert.deepEqual(f.registry.pendingReviews(f.target.id), []);
    const { run, submission } = start();
    assert.equal(store.getSubmission(submission.id)?.runId, run.id);
    if (removal === "archived") {
      store.archiveBindingAndCancel(binding.id, Date.now());
      assert.equal(store.getBinding(binding.id)?.state, "archived");
    } else {
      assert.deepEqual(store.resetForNoteKey(binding.noteKey), { runIds: [run.id], bindingIds: [binding.id] });
      assert.equal(store.getBinding(binding.id), null);
      assert.equal(store.getRun(run.id), null);
    }
    return result;
  });
  const receipt = await (await f.propose()).json();
  assert.equal(receipt.ok, true);
  assert.equal(receipt.submitVerified, true);
  assert.equal(f.messages.length, 1);
  assert.match(receipt.amendmentError, /No confirmation was filed/);
  assert.equal(receipt.amendmentReviewId, undefined);
  assert.deepEqual(f.registry.pendingReviews(f.target.id), []);
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
  duringDelivery.mock.restore();
  await f.file("four");
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
});

test("overlapping relayed Goal deliveries can both file while their conversation has no workflow start", async t => {
  const f = await amendmentFixture(t);
  const send = f.sdk.send.bind(f.sdk);
  let second: string | undefined;
  t.mock.method(f.sdk, "send", async (...args: Parameters<typeof send>) => {
    const result = await send(...args);
    second = await f.file("four");
    return result;
  }, { times: 1 });
  const first = await f.file("five");
  assert.notEqual(first, second);
  assert.deepEqual(new Set(f.registry.pendingReviews(f.target.id).map(review => review.id)), new Set([first, second]));
  assert.deepEqual(f.registry.getGoal(f.target.id), f.original);
});

test("a workflow start invalidates only its own conversation's in-flight relayed Goal delivery", async t => {
  const { getSessionGoal, loadReview } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  f.registry.upsertTask(mkTask({ id: `task-${f.other.id}`, kind: "ship", status: "running", sessionId: f.other.id, repoRoot: home }));
  const otherGoal = f.seed("Export two audio formats.", f.other.id)!;
  assert.notEqual(f.original.noteKey, otherGoal.noteKey);
  const workflow = await bindAmendmentWorkflow(f.other, otherGoal);

  const bothInFlight = deferred();
  const resume = deferred();
  const send = f.sdk.send.bind(f.sdk);
  t.mock.method(f.sdk, "send", async (...args: Parameters<typeof send>) => {
    const result = await send(...args);
    if (f.messages.length === 2) bothInFlight.resolve();
    await resume.promise;
    return result;
  });
  const voiceDelivery = f.propose();
  const exportDelivery = f.act({ action: "propose_goal_amendment", text: "Export three audio formats.",
    edit: { replaces: "two", replacement: "three" } }, f.other.id);
  try {
    // An early route refusal should fail the target assertion instead of waiting for a missing send.
    await Promise.race([bothInFlight.promise, voiceDelivery, exportDelivery]);
    assert.deepEqual(new Set(f.messages.map(message => message.id)), new Set([f.target.id, f.other.id]));
    assert.deepEqual(f.registry.pendingReviews(f.target.id), []);
    assert.deepEqual(f.registry.pendingReviews(f.other.id), []);
    workflow.start();
  } finally {
    resume.resolve();
  }

  const voice = await (await voiceDelivery).json();
  const exported = await (await exportDelivery).json();
  assert.equal(exported.ok, true);
  assert.equal(exported.submitVerified, true);
  assert.match(exported.amendmentError, /No confirmation was filed/);
  assert.equal(exported.amendmentReviewId, undefined);
  assert.deepEqual(f.registry.pendingReviews(f.other.id), []);
  assert.equal(voice.ok, true);
  assert.equal(voice.submitVerified, true);
  assert.equal(voice.amendmentError, undefined, "starting the export workflow must leave the voice delivery eligible");
  const review = loadReview(voice.amendmentReviewId);
  assert.ok(review);
  assert.equal(review.sessionId, f.target.id);
  assert.equal(review.status, "pending");
  assert.deepEqual(f.registry.pendingReviews(f.target.id).map(item => item.id), [review.id]);
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
  assert.deepEqual(getSessionGoal(otherGoal.noteKey), otherGoal);

  assert.equal((await f.answer(review.id, ["confirm"], f.click(review.id))).status, 200);
  assert.equal(loadReview(review.id)?.resolvedBy, "human");
  assert.equal(getSessionGoal(f.original.noteKey)?.promptRevision, 2);
  assert.equal(getSessionGoal(f.original.noteKey)?.objective, "Limit voice to five minutes.");
  assert.deepEqual(getSessionGoal(otherGoal.noteKey), otherGoal);
  t.diagnostic(`Both deliveries were verified at revision 1. The workflow started on export session ${f.other.id}. Voice session ${f.target.id} received review ${review.id}, and the recorded human confirmation advanced only its Goal to revision 2.`);
});

test("a workflow start freezes only its own conversation's filed relayed Goal amendment", async t => {
  const { getSessionGoal, loadReview, openDb } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  f.registry.upsertTask(mkTask({ id: `task-${f.other.id}`, kind: "ship", status: "running", sessionId: f.other.id, repoRoot: home }));
  const exportGoal = f.seed("Export two audio formats.", f.other.id)!;
  assert.notEqual(exportGoal.noteKey, f.original.noteKey);
  const workflow = await bindAmendmentWorkflow(f.other, exportGoal);

  const voiceId = await f.file();
  const exportId = await f.file("three", f.other.id);
  assert.deepEqual(f.registry.pendingReviews(f.target.id).map(review => review.id), [voiceId]);
  assert.deepEqual(f.registry.pendingReviews(f.other.id).map(review => review.id), [exportId]);
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);
  assert.equal(f.registry.completionHeldByQuestion(f.other), true);

  workflow.start();
  const freeze = openDb().prepare("SELECT frozen_by_binding_id FROM goal_amendment_proposals WHERE review_id = ?");
  assert.equal(freeze.get(exportId)?.frozen_by_binding_id, workflow.binding.id);
  assert.equal(freeze.get(voiceId)?.frozen_by_binding_id, null);
  assert.equal(f.registry.completionHeldByQuestion(f.other), false);
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);

  assert.equal((await f.answer(exportId, ["confirm"], f.click(exportId, f.other.id))).status, 409);
  assert.equal(loadReview(exportId)?.status, "pending");
  assert.equal(loadReview(voiceId)?.status, "pending");
  assert.deepEqual(getSessionGoal(exportGoal.noteKey), exportGoal);
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);

  assert.equal((await f.answer(voiceId, ["confirm"], f.click(voiceId))).status, 200);
  assert.equal(loadReview(voiceId)?.resolvedBy, "human");
  assert.equal(getSessionGoal(f.original.noteKey)?.promptRevision, 2);
  assert.equal(getSessionGoal(f.original.noteKey)?.objective, "Limit voice to five minutes.");
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
  assert.deepEqual(getSessionGoal(exportGoal.noteKey), exportGoal);
});

test("a legacy relayed Goal proposal without recorded workflow bindings requires a fresh proposal", async t => {
  const { getSessionGoal, loadReview, openDb } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const id = await f.file();
  openDb().prepare("UPDATE goal_amendment_proposals SET proposal = json_remove(proposal, '$.workflowBindingIds') WHERE review_id = ?").run(id);
  assert.equal((await f.answer(id, ["confirm"], f.click(id))).status, 409);
  assert.equal(loadReview(id)?.status, "pending");
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
  const fresh = await f.file("four");
  assert.equal((await f.answer(fresh, ["confirm"], f.click(fresh))).status, 200);
});

test("relayed Goal delivery with an unverified terminal submission succeeds without filing a confirmation", async t => {
  const { CMUX_BIN } = await import("../src/server/terminal/cmux.ts");
  const { resolveBin } = await import("../src/server/terminal/bin.ts");
  const { getSessionGoal } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const bin = join(home, "cmux-fixture.cjs");
  const log = join(home, "cmux-paste.json");
  writeFileSync(bin, `#!${process.execPath}\n
    const [, , verb, method, params] = process.argv;
    if (verb !== "rpc" || method !== "terminal.paste") process.exit(1);
    require("node:fs").writeFileSync(${JSON.stringify(log)}, params);
  `, { mode: 0o755 });
  const previous = process.env.MISSION_CMUX_BIN;
  process.env.MISSION_CMUX_BIN = bin;
  t.after(() => {
    if (previous === undefined) delete process.env.MISSION_CMUX_BIN;
    else process.env.MISSION_CMUX_BIN = previous;
  });
  assert.equal(resolveBin(CMUX_BIN), bin);
  const id = "proc:fixture-cmux";
  f.registry.applyDiscovery([{ syntheticId: id, agent: "claude", name: "Terminal implementation", nameSource: "process",
    cwd: home, gitBranch: null, gitRoot: home, repoRoot: home, pid: 7001, tty: "ttys901", startedAt: 1,
    terminals: [mkMuxHandle({ backend: "cmux", paneId: "fixture-surface" })] }]);
  f.registry.bindLaunchedAgentSession(id, "claude", "fixture-cmux-conversation");
  f.registry.upsertTask({ ...f.task, id: "task-cmux", sessionId: id });
  const original = seedGoal(f.registry, id, { objective: "two minutes", prompt: "two minutes", promptRevision: 1,
    resolvedPromptRevision: 1, objectiveVersion: 1, relationship: "initial" })!;
  const text = "Extend the maximum to five minutes.";
  const response = await f.act({ action: "propose_goal_amendment", text, edit: { replaces: "two", replacement: "five" } }, id);
  assert.equal(response.status, 200);
  const receipt = await response.json();
  assert.deepEqual(JSON.parse(readFileSync(log, "utf8")), { surface_id: "fixture-surface", text });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.pasted, true);
  assert.equal(receipt.submitVerified, false);
  assert.match(receipt.amendmentError, /No confirmation was filed/);
  assert.equal(Object.hasOwn(receipt, "amendmentReviewId"), false);
  assert.deepEqual(f.registry.pendingReviews(id), []);
  assert.deepEqual(getSessionGoal(original.noteKey), original);
});

test("a current relayed Goal amendment regains its hold only after the last overlapping session reset ends", async t => {
  const { getSessionGoal, loadReview } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const id = await f.file();
  const identity = f.registry.operatorReplyIdentity(f.target.id);
  assert.ok(identity);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 1);
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);
  f.registry.beginSessionReset(f.target.id);
  assert.equal(f.registry.operatorReplyIdentity(f.target.id), null);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 0);
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
  assert.equal(loadReview(id)?.status, "pending");
  f.registry.beginSessionReset(f.target.id);
  f.registry.endSessionReset(f.target.id);
  assert.equal(f.registry.operatorReplyIdentity(f.target.id), null);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 0);
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
  assert.equal(loadReview(id)?.status, "pending");
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
  f.registry.endSessionReset(f.target.id);
  assert.equal(f.registry.operatorReplyIdentity(f.target.id), identity);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 1);
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);
  assert.equal(loadReview(id)?.status, "pending");
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
});

test("relayed Goal confirmation rechecks conversation identity even when the task and Goal stay current", async t => {
  const f = await amendmentFixture(t);
  const id = await f.file();
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 1);
  const identity = f.registry.operatorReplyIdentity(f.target.id);
  f.registry.resetWorkEpisode(f.target.id);
  // Reattach the same task so the changed work episode is the only stale input.
  f.registry.upsertTask(f.task);
  assert.equal(f.registry.taskForSession(f.target.id, f.target.cwd)?.id, f.task.id);
  assert.notEqual(f.registry.operatorReplyIdentity(f.target.id), identity);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 0);
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
  const question = f.reviews.create(f.target.id, "input", "Which mode?", "Choose a mode.", null, { snoozable: true });
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 1);
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);
  assert.deepEqual(f.registry.getGoal(f.target.id), f.original);
  assert.equal((await f.answer(id, ["confirm"], f.click(id))).status, 409);
  assert.equal(f.registry.getReview(id)?.status, "pending");
  assert.deepEqual(f.registry.getGoal(f.target.id), f.original);
  f.reviews.resolve(question.id, "answer", "Both modes.", "human");
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
});

test("relayed Goal review releases the hold when its task becomes ineligible at the same revision", async t => {
  const f = await amendmentFixture(t);
  const id = await f.file();
  f.registry.upsertTask({ ...f.task, kind: "scout" });
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 0);
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
  assert.equal((await f.answer(id, ["confirm"], f.click(id))).status, 409);
  assert.deepEqual(f.registry.getGoal(f.target.id), f.original);
  f.registry.upsertTask(f.task);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 1);
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);
});

test("relayed Goal refuses delivery and a pending confirmation when the same implementation task stops running", async t => {
  const { getSessionGoal, loadReview } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const id = await f.file();
  const identity = f.registry.operatorReplyIdentity(f.target.id);
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);
  const stopped = { ...f.task, status: "done" as const };
  f.registry.upsertTask(stopped);
  assert.deepEqual(f.registry.taskForSession(f.target.id, f.target.cwd), stopped);
  assert.equal(f.registry.operatorReplyIdentity(f.target.id), identity);
  const refused = await f.propose("two", "four");
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /running implementation task/);
  assert.equal(f.messages.length, 1, "only the original proposal reached the SDK");
  assert.equal((await f.answer(id, ["confirm"], f.click(id))).status, 409);
  assert.equal(loadReview(id)?.status, "pending");
  assert.deepEqual(f.registry.pendingReviews(f.target.id).map(review => review.id), [id]);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 0);
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
});

test("a relayed Goal amendment holds completion without blocking an addressed follow-up as a review call", async t => {
  const { getSessionGoal } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const id = await f.file();
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 1);
  assert.equal(f.registry.hasPendingReviewCall(f.target.id), false);
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);
  const text = "Please include browser evidence for the duration limit.";
  const followUp = await f.act({ action: "message", text }, f.target.id);
  assert.equal(followUp.status, 200);
  const receipt = await followUp.json();
  assert.equal(receipt.ok, true);
  assert.equal(receipt.submitVerified, true);
  assert.deepEqual(f.messages.at(-1), { id: f.target.id, text });
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
  assert.equal(f.registry.getReview(id)?.status, "pending");
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);
  f.registry.upsertTask({ ...f.task, kind: "scout" });
  f.reviews.create(f.target.id, "plan-decisions", "Choose the plan", "Review the plan.", null, { waitMode: "message" });
  assert.equal(f.registry.getReview(id)?.status, "pending");
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 1);
  assert.equal(f.registry.hasPendingReviewCall(f.target.id), false);
  f.reviews.create(f.target.id, "input", "Which mode?", "Choose a mode.", null, { snoozable: true });
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 2);
  assert.equal(f.registry.hasPendingReviewCall(f.target.id), true);
});

test("disabling the relayed Goal preview releases only the amendment hold and refuses a valid desktop click", async t => {
  const { getSessionGoal, loadReview } = await import("../src/server/db.ts");
  const { onFeatureFlagsChanged } = await import("../src/server/feature-flags/index.ts");
  const f = await amendmentFixture(t);
  t.after(onFeatureFlagsChanged(config => f.registry.emitFeatureFlags(config)));
  const id = await f.file();
  const question = f.reviews.create(f.target.id, "input", "Which mode?", "Choose a mode.", null, { snoozable: true });
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 2);
  f.flag(false);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 1);
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);
  assert.equal(f.registry.hasPendingReviewCall(f.target.id), true);
  f.reviews.resolve(question.id, "answer", "Both modes.", "human");
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 0);
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
  assert.equal(f.registry.hasPendingReviewCall(f.target.id), false);
  assert.equal((await f.answer(id, ["confirm"], f.click(id))).status, 409);
  assert.equal(loadReview(id)?.status, "pending");
  assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
  f.flag(true);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 1);
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);
  assert.equal(f.registry.hasPendingReviewCall(f.target.id), false);
  assert.equal((await f.answer(id, ["confirm"], f.click(id))).status, 200);
});

test("relayed Goal rechecks eligibility inside SDK delivery and after acceptance before filing", async t => {
  const f = await amendmentFixture(t);
  const send = f.sdk.send.bind(f.sdk);
  t.mock.method(f.sdk, "send", (id: string, turn: { text: string }, guard: () => string | null) => {
    f.registry.upsertTask({ ...f.task, kind: "plan" });
    const blocked = guard();
    if (blocked) throw new Error(blocked);
    return send(id, turn);
  });
  const refused = await f.propose();
  assert.equal(refused.status, 500);
  assert.match((await refused.json()).error, /stale/);
  assert.equal(f.messages.length, 0);
  assert.deepEqual(f.registry.pendingReviews(f.target.id), []);
  f.registry.upsertTask(f.task);
  t.mock.method(f.sdk, "send", async (...args: Parameters<typeof send>) => {
    const result = await send(...args);
    f.registry.upsertTask({ ...f.task, kind: "plan" });
    return result;
  });
  const receipt = await (await f.propose()).json();
  assert.equal(receipt.ok, true);
  assert.equal(receipt.amendmentReviewId, undefined);
  assert.match(receipt.amendmentError, /No confirmation was filed/);
  assert.equal(f.messages.length, 1);
  assert.deepEqual(f.registry.pendingReviews(f.target.id), []);
  assert.deepEqual(f.registry.getGoal(f.target.id), f.original);
});

test("a relayed Goal filing returns the committed review ID when a publication listener throws", async t => {
  const { loadReview } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  t.after(f.registry.subscribe(event => {
    if (event.type === "review_upsert" && event.review.goalAmendment) throw new Error("fixture subscriber failed");
  }));
  const logged = t.mock.method(console, "warn", () => {});
  const receipt = await (await f.propose()).json();
  assert.equal(receipt.ok, true);
  assert.equal(receipt.amendmentError, undefined);
  assert.equal(typeof receipt.amendmentReviewId, "string");
  assert.equal(loadReview(receipt.amendmentReviewId)?.status, "pending");
  assert.deepEqual(f.registry.pendingReviews(f.target.id).map(r => r.id), [receipt.amendmentReviewId]);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 1);
  assert.equal(f.registry.completionHeldByQuestion(f.target), true);
  assert.deepEqual(f.registry.getGoal(f.target.id), f.original);
  assert.equal(f.messages.length, 1);
  assert.ok(logged.mock.calls.some(call => call.arguments.some(arg => String(arg).includes("fixture subscriber failed"))));
});

test("a session listener throwing during Goal publication leaves the operator's confirmation settled exactly once", async t => {
  const { getSessionGoal, loadReview } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const id = await f.file();
  let interrupted = false;
  let receivedGoal: Session["goal"] | undefined;
  let inboxStatus: string | undefined;
  const logged = t.mock.method(console, "warn", () => {});
  t.after(f.registry.subscribe(event => {
    if (event.type === "session_upsert" && event.session.id === f.target.id && event.session.goal?.promptRevision === 2) {
      interrupted = true;
      throw new Error("fixture Goal subscriber failed");
    }
  }));
  t.after(f.registry.subscribe(event => {
    if (event.type === "session_upsert" && event.session.id === f.target.id && interrupted) receivedGoal ??= event.session.goal;
    if (event.type === "review_upsert" && event.review.id === id) inboxStatus = event.review.status;
  }));
  const waiter = f.reviews.wait(id, 2000);
  const response = await f.answer(id, ["confirm"], f.click(id));
  assert.equal(interrupted, true);
  assert.equal(receivedGoal?.text, "Limit voice to five minutes.");
  assert.equal(receivedGoal.promptRevision, 2);
  assert.ok(logged.mock.calls.some(call => call.arguments.some(arg => String(arg).includes("fixture Goal subscriber failed"))));
  assert.equal(response.status, 200);
  const recorded = loadReview(id);
  assert.equal(recorded?.status, "answered");
  assert.equal(recorded.resolvedBy, "human");
  assert.deepEqual(recorded.selections?.[0]?.selected, ["confirm"]);
  const live = f.registry.getReview(id);
  assert.equal(live?.status, "answered");
  assert.equal(live.resolvedAt, recorded.resolvedAt);
  assert.deepEqual(await response.json(), live);
  assert.equal(inboxStatus, "answered");
  assert.equal((await waiter)?.status, "answered");
  assert.deepEqual(f.registry.pendingReviews(f.target.id), []);
  assert.equal(f.registry.getSession(f.target.id)?.pendingReviews, 0);
  assert.equal(f.registry.completionHeldByQuestion(f.target), false);
  const goal = getSessionGoal(f.original.noteKey);
  assert.equal(goal?.objective, "Limit voice to five minutes.");
  assert.equal(goal.promptRevision, 2);
  assert.deepEqual(f.registry.getGoal(f.target.id), goal);
  assert.equal((await f.answer(id, ["confirm"], f.click(id))).status, 409);
  assert.deepEqual(loadReview(id), recorded);
  assert.deepEqual(getSessionGoal(f.original.noteKey), goal);
});

test("a merge closure during relayed Goal publication preserves the committed human confirmation", async t => {
  const { loadReview } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const id = await f.file();
  const question = f.reviews.create(f.target.id, "input", "Which mode?", "Choose a mode.", null, { snoozable: true });
  let closed: string[] | undefined;
  t.after(f.registry.subscribe(event => {
    if (closed || event.type !== "session_upsert" || event.session.id !== f.target.id || f.registry.getGoal(f.target.id)?.promptRevision !== 2) return;
    closed = f.reviews.closeQuestionsForMerge(f.target.id).map(review => review.id);
  }));
  assert.equal((await f.answer(id, ["confirm"], f.click(id))).status, 200);
  assert.deepEqual(closed, [question.id]);
  assert.equal(loadReview(question.id)?.closedReason, "merged");
  const answered = loadReview(id);
  assert.equal(answered?.status, "answered");
  assert.equal(answered.resolvedBy, "human");
  assert.deepEqual(answered.selections?.[0]?.selected, ["confirm"]);
  assert.equal(f.registry.getReview(id)?.status, "answered");
  assert.equal(f.registry.getGoal(f.target.id)?.objective, "Limit voice to five minutes.");
});

test("relayed Goal persistence failures roll back filing and confirmation, and a fresh click commits once", async t => {
  const { openDb, loadReview, getSessionGoal } = await import("../src/server/db.ts");
  const f = await amendmentFixture(t);
  const db = openDb();
  db.exec("CREATE TEMP TRIGGER fail_filing BEFORE INSERT ON goal_amendment_proposals BEGIN SELECT RAISE(ABORT, 'fixture filing failure'); END");
  try {
    const logged = t.mock.method(console, "warn", () => {});
    const receipt = await (await f.propose()).json();
    logged.mock.restore();
    assert.ok(logged.mock.calls.some(call => call.arguments.some(arg => String(arg).includes("fixture filing failure"))));
    assert.equal(receipt.ok, true);
    assert.equal(receipt.amendmentError, "Could not file the Goal amendment confirmation.");
    assert.equal(receipt.amendmentReviewId, undefined);
    assert.equal(f.messages.length, 1);
    assert.deepEqual(f.registry.pendingReviews(f.target.id), []);
    assert.equal(db.prepare("SELECT count(*) AS n FROM reviews WHERE session_id = ?").get(f.target.id)?.n, 0);
  } finally {
    db.exec("DROP TRIGGER fail_filing");
  }
  const id = await f.file();
  db.exec("CREATE TEMP TRIGGER fail_goal BEFORE UPDATE ON session_goals BEGIN SELECT RAISE(ABORT, 'fixture Goal failure'); END");
  try {
    const logged = t.mock.method(console, "error", () => {});
    assert.equal((await f.answer(id, ["confirm"], f.click(id))).status, 500);
    logged.mock.restore();
    assert.match(String(logged.mock.calls[0]?.arguments[0]), /fixture Goal failure/);
    assert.equal(loadReview(id)?.status, "pending");
    assert.equal(f.registry.getReview(id)?.status, "pending");
    assert.deepEqual(getSessionGoal(f.original.noteKey), f.original);
    assert.deepEqual(f.registry.getGoal(f.target.id), f.original);
  } finally {
    db.exec("DROP TRIGGER fail_goal");
  }
  assert.equal((await f.answer(id, ["confirm"], f.click(id))).status, 200);
  assert.equal((await f.answer(id, ["confirm"], f.click(id))).status, 409);
  assert.equal(loadReview(id)?.resolvedBy, "human");
  assert.equal(getSessionGoal(f.original.noteKey)?.promptRevision, 2);
});
