import { ResumeDeferred } from "../src/server/harness/restore-deferred.ts";
import { operatorInputGuidance } from "../src/server/ask-channel-prompt.ts";
import { MISSION_MCP_ALLOWED_CALLS_ENV } from "../src/shared/mission-mcp-calls.ts";
import { withRequestLine, parseRequestLine, withoutRequestLine } from "../src/shared/voice-direct-answers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  CODEX_SYSTEM_SANDBOX_FEATURES_OFF,
  codexSdkSpec,
  commandApprovalPrompt,
  fileChangeSummary,
  itemActivity,
  turnInput,
  userInputQuestions,
} from "../src/server/harness/codex/sdk.ts";
import { defaultCodexSdkDeps, readFrames, spawnAppServer } from "../src/server/harness/codex/sdk-deps.ts";
import { executableLocator } from "../src/server/executables/locator.ts";
import { driverDialog } from "../src/server/sdk/dialog.ts";
import type { AppServerTransport } from "../src/server/harness/codex/app-server/client.ts";
import type { SdkEvent, LaunchedSdkSession } from "../src/server/harness/types.ts";
import { CodexSubagents } from "../src/server/harness/codex/subagents.ts";
import { CompactionError } from "../src/server/harness/compaction.ts";
import { LiveRun, LiveRunDraining, watchLiveRun } from "../src/server/live-run.ts";
import { tempDir } from "./temp-root.mjs";
import { deferred } from "./helpers/deferred.ts";
import { prEditHookFixture } from "./helpers/pr-edit-hook-fixture.ts";
import { settledIdle } from "../src/shared/session.ts";

// What is at stake: this adapter is the only thing standing between `codex app-server` and
// every surface in the app, and three of its decisions are the difference between an
// embedded Codex session that works and one that silently does not.
//
// A turn delivered with `turn/start` while another is running is ACCEPTED by the server,
// handed a fresh turn id, and then never run - so a `send` that chose wrongly would report
// success for a message the agent never reads. An approval answered against the wrong row
// tells the agent yes when a human clicked No. And a `clearContext` that did not re-bind
// would strand the card's note, queue, goal and work episode on a dead thread id.
//
// Everything below drives the REAL client, the REAL projections and the REAL answer mapping
// over scripted JSON-RPC frames - the `PaneDeps.pane` pattern applied to a subprocess - so
// no `codex` binary is involved. The frames themselves are copied from a live capture
// against codex-cli 0.145.0 (see `docs/plans/agent-sdk-sessions/phase-4-codex-driver.md`).

/**
 * A hand-driven app-server: every frame we send is recorded, and the test decides what
 * comes back.
 *
 * Responses are keyed by METHOD rather than by id, because that is what a test wants to
 * say ("thread/start answers with this thread"), and the client's id correlation is one of
 * the things under test - a fake that echoed ids from a different source would hide a
 * mismatch rather than catch it.
 */
const NO_REPLY = Symbol("no reply");
class FakeServer implements AppServerTransport {
  readonly sent: Array<Record<string, unknown>> = [];
  pid = 4242;
  closed = false;
  private queued: unknown[] = [];
  private waiting: ((m: IteratorResult<unknown>) => void) | null = null;
  private ended = false;

  constructor(private readonly replies: Record<string, unknown | ((params: unknown) => unknown)>) {}

  send(frame: unknown): void {
    const msg = frame as Record<string, unknown>;
    this.sent.push(msg);
    const method = typeof msg.method === "string" ? msg.method : null;
    if (!method || msg.id === undefined) return;
    const reply = this.replies[method];
    if (reply === undefined) {
      this.push({ id: msg.id, error: { code: -32601, message: `no fake reply for ${method}` } });
      return;
    }
    const result = typeof reply === "function" ? (reply as (p: unknown) => unknown)(msg.params) : reply;
    if (result === NO_REPLY) return; // a request the server accepts and never answers
    this.push({ id: msg.id, result });
  }

  /** A frame from the server: a notification, or a request for us to answer. */
  push(frame: unknown): void {
    if (this.ended) return;
    const waiter = this.waiting;
    if (waiter) {
      this.waiting = null;
      waiter({ value: frame, done: false });
      return;
    }
    this.queued.push(frame);
  }

  notify(method: string, params: unknown): void {
    this.push({ method, params });
  }

  end(): void {
    this.ended = true;
    const waiter = this.waiting;
    if (waiter) {
      this.waiting = null;
      waiter({ value: undefined, done: true });
    }
  }

  get frames(): AsyncIterable<unknown> {
    return this.readFrames();
  }

  private async *readFrames(): AsyncIterableIterator<unknown> {
    for (;;) {
      const next = this.queued.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.ended) return;
      const m = await new Promise<IteratorResult<unknown>>((r) => {
        this.waiting = r;
      });
      if (m.done) return;
      yield m.value;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.end();
  }

  /** Every request frame for one method, in order. */
  calls(method: string): Array<Record<string, unknown>> {
    return this.sent.filter((f) => f.method === method);
  }

  /** The one response we wrote for a server-to-client request id. */
  responseTo(id: number): Record<string, unknown> | undefined {
    return this.sent.find((f) => f.id === id && f.method === undefined);
  }
}

const THREAD = {
  id: "019f9b12-6914-7472-9771-7a5ed58d0163",
  path: "/Users/x/.codex/sessions/2026/07/25/rollout-2026-07-25T16-58-22-019f9b12.jsonl",
};

const SECOND_THREAD = {
  id: "019f9b1f-bdda-7190-b53a-a3318a3bb538",
  path: "/Users/x/.codex/sessions/2026/07/25/rollout-2026-07-25T17-12-56-019f9b1f.jsonl",
};

function threadResponse(thread: { id: string; path: string }, sandbox = "workspaceWrite") {
  return {
    thread: { ...thread, status: { type: "idle" }, turns: [] },
    model: "gpt-5.6-sol",
    modelProvider: "openai",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: { type: sandbox, writableRoots: [], networkAccess: false },
    reasoningEffort: "high",
  };
}

function defaultReplies(overrides: Record<string, unknown> = {}) {
  let turns = 0;
  return {
    initialize: { userAgent: "codex/0.145.0", codexHome: "/Users/x/.codex" },
    "config/read": { config: { developer_instructions: null }, origins: {} },
    "thread/start": threadResponse(THREAD),
    "thread/resume": threadResponse(THREAD),
    "turn/start": () => ({ turn: { id: `turn-${++turns}`, status: "inProgress" } }),
    "turn/steer": () => ({ turnId: `turn-${turns}` }),
    "turn/interrupt": {},
    ...overrides,
  };
}

/** Launch a session on a scripted server and start collecting its events. */
async function launch(
  server: AppServerTransport,
  opts: Partial<Parameters<ReturnType<typeof codexSdkSpec>["launch"]>[0]> = {},
  connectArgs?: string[][],
): Promise<{ handle: LaunchedSdkSession; events: SdkEvent[]; drained: Promise<void> }> {
  const spec = codexSdkSpec({ connect: async (args) => { connectArgs?.push([...args]); return server; } });
  const handle = await spec.launch({
    cwd: "/work/repo",
    stateHome: "/tmp/mission-sdk-state",
    prompt: "do the thing",
    model: null,
    effort: null,
    permissionMode: null,
    mcp: null,
    extraDirs: [],
    standingInstructions: "",
    standingInstructionsPrompt: "",
    resume: null,
    ...opts,
  });
  const events: SdkEvent[] = [];
  const drained = (async () => {
    for await (const evt of handle.events) events.push(evt);
  })();
  return { handle, events, drained };
}

/** Let queued microtasks and the event pump settle. */
const settle = () => new Promise((r) => setTimeout(r, 5));

test("expiry during Codex thread startup closes the transport without submitting turn one", async () => {
  let now = 0;
  const run = new LiveRun(1000, () => now);
  const server = new FakeServer(defaultReplies({
    "thread/start": () => {
      now = 1000;
      return threadResponse(THREAD);
    },
  }));
  await assert.rejects(launch(server, { assertCanStart: () => run.assertCanStart() }), LiveRunDraining);
  assert.equal(server.calls("thread/start").length, 1);
  assert.equal(server.calls("turn/start").length, 0);
  assert.equal(server.closed, true);
});

test("Codex checks admission before writing a start or steer request", async (t) => {
  const server = new FakeServer(defaultReplies());
  const { handle, drained } = await launch(server, { prompt: "" });
  t.after(async () => { await handle.stop(); await drained; });
  const started = new LiveRun(1000, () => 1000, 0);
  const assertCanSubmit = () => started.assertCanStart();
  await assert.rejects(handle.sendIfIdle({ text: "must not start" }, assertCanSubmit), LiveRunDraining);
  assert.equal(server.calls("turn/start").length, 0);
  assert.equal(await handle.send({ text: "admitted earlier" }), "started");
  await assert.rejects(handle.send({ text: "must not steer" }, assertCanSubmit), LiveRunDraining);
  assert.equal(server.calls("turn/start").length, 1, "the accepted turn is left active");
  assert.equal(server.calls("turn/steer").length, 0);
});

test("Codex stray activity cannot strand a completed workflow repair or its follow-up", async (t) => {
  const { HARNESSES } = await import("../src/server/harness/index.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
  const { getSdkSession } = await import("../src/server/sdk/store.ts");
  const server = new FakeServer(defaultReplies({ "skills/extraRoots/set": {} }));
  server.pid = 0;
  const production = HARNESSES.codex.sdk;
  HARNESSES.codex.sdk = codexSdkSpec({ connect: async () => server });
  t.after(() => { HARNESSES.codex.sdk = production; });
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry);
  t.after(() => supervisor.stopAll());
  const { id } = await supervisor.start({
    agent: "codex", name: "Preflight repair", cwd: tempDir("codex-repair-"),
    prompt: "initial draft", model: null, effort: null, permissionMode: null, mcp: null, taskId: null,
  });
  const threadId = THREAD.id;
  const complete = async (turnId: string) => {
    server.notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
    await settle();
    const card = registry.getSession(id)!;
    assert.equal(card.workCycle?.active, false);
    assert.equal(card.state, "idle");
    assert.equal(getSdkSession(id)?.turnInProgress, false);
    assert.equal(supervisor.hasOutstandingTurn(id), false);
    assert.equal(settledIdle(card, card.lastActivity! + 9_999, 10_000), false);
    assert.equal(settledIdle(card, card.lastActivity! + 10_000, 10_000), true);
  };
  await complete("turn-1");
  server.notify("thread/status/changed", { threadId, status: { type: "active", activeFlags: [] } });
  server.notify("thread/status/changed", { threadId, status: { type: "idle" } });
  await settle();
  assert.equal(supervisor.hasOutstandingTurn(id), false, "unpaired status must not reserve a turn");
  assert.equal(await supervisor.send(id, { text: "repair draft" }), "started");
  await complete("turn-2");
  server.notify("error", { threadId, turnId: "turn-2", error: { message: "late" }, willRetry: false });
  server.notify("error", { threadId: "child", turnId: "child-turn", error: { message: "child" } });
  server.notify("turn/started", { threadId, turn: { id: "turn-2" } });
  await settle();
  assert.equal(supervisor.hasOutstandingTurn(id), false, "late frames must not restart completed work");
  assert.equal(await supervisor.send(id, { text: "follow-up" }), "started");
  await complete("turn-3");
  assert.equal(await supervisor.interrupt(id), "idle");
});

test("Codex confirms only the latest drained completion and invalidates it on rebind", async t => {
  let starts = 0;
  const server = new FakeServer(defaultReplies({
    "thread/start": () => threadResponse(++starts === 1 ? THREAD : SECOND_THREAD),
  }));
  const { handle, events, drained } = await launch(server);
  t.after(async () => { await handle.stop(); await drained; });
  const finish = async (id: string) => {
    server.notify("turn/completed", { threadId: THREAD.id, turn: { id } });
    await settle();
    return events.filter(event => event.kind === "turn_done").at(-1)!;
  };
  const first = await finish("turn-1");
  assert.equal(handle.isDrainedAfter?.(first), true);
  await handle.send({ text: "next turn" });
  assert.equal(handle.isDrainedAfter?.(first), false);
  const second = await finish("turn-2");
  assert.equal(handle.isDrainedAfter?.(first), false);
  assert.equal(handle.isDrainedAfter?.(second), true);

  await handle.clearContext!();
  await settle();
  assert.equal(events.filter(event => event.kind === "bound").at(-1)?.agentSessionId, SECOND_THREAD.id);
  assert.equal(handle.hasActiveTurn, false);
  assert.equal(handle.isDrainedAfter?.(second), false, "the idle replacement never owned this completion");
});

test("an active Codex turn takes errors only from its own thread and turn", async t => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  t.after(async () => { await handle.stop(); await drained; });
  const threadId = THREAD.id;
  const turnId = "turn-1";
  const message = "Selected model is at capacity.";
  server.notify("thread/status/changed", { threadId, status: { type: "active", activeFlags: [] } });
  server.notify("error", {
    threadId, turnId, willRetry: false, error: { message, codexErrorInfo: "serverOverloaded", additionalDetails: null },
  });
  await settle();
  assert.equal(handle.hasActiveTurn, true);
  assert.equal(events.filter(event => event.kind === "state").at(-1)?.activity, message);

  // Vary one id at a time. Neither error may replace the held failure or update the ticker.
  const before = events.length;
  const error = { message: "Unrelated failure", codexErrorInfo: "badRequest", additionalDetails: null };
  server.notify("error", { threadId: SECOND_THREAD.id, turnId, willRetry: false, error });
  server.notify("error", { threadId, turnId: "older-turn", willRetry: false, error });
  // An idle backstop supplies no final error of its own, so the held error decides.
  server.notify("thread/status/changed", { threadId, status: { type: "idle" } });
  await settle();
  assert.deepEqual(events.slice(before).filter(event => event.kind === "state"), []);
  assert.deepEqual(events.filter(event => event.kind === "turn_done").map(event => event.failure),
    [{ kind: "capacity", message }]);
});

test("a Codex seed completed before its start response does not keep timed shutdown draining", async (t) => {
  const { HARNESSES } = await import("../src/server/harness/index.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
  const { getSdkSession } = await import("../src/server/sdk/store.ts");
  const server = new FakeServer(defaultReplies({
    "turn/start": () => {
      const turn = { id: "early-finish" };
      server.notify("turn/started", { threadId: THREAD.id, turn });
      server.notify("thread/status/changed", { threadId: THREAD.id, status: { type: "active", activeFlags: [] } });
      server.notify("turn/completed", { threadId: THREAD.id, turn: { ...turn, status: "completed" } });
      return { turn: { ...turn, status: "inProgress" } };
    },
  }));
  server.pid = 0;
  const production = HARNESSES.codex.sdk;
  HARNESSES.codex.sdk = codexSdkSpec({ connect: async () => server });
  t.after(() => { HARNESSES.codex.sdk = production; });
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry);
  t.after(() => supervisor.stopAll());
  const session = await supervisor.start({
    agent: "codex", name: "Finish before acknowledgement", cwd: tempDir("codex-fast-seed-"),
    prompt: "work once", model: null, effort: null, permissionMode: null, mcp: null, taskId: null,
  });
  await settle();
  assert.equal(supervisor.handleFor(session.id)?.hasActiveTurn, false);
  assert.equal(registry.getSession(session.id)?.state, "idle");
  assert.equal(getSdkSession(session.id)?.turnInProgress, false);
  assert.equal(supervisor.hasInFlightWork(), false);

  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 0;
  const timedRun = new LiveRun(1000, () => now);
  let shutdowns = 0;
  const unwatch = watchLiveRun(timedRun, () => supervisor.hasInFlightWork(), () => { shutdowns++; }, () => {});
  t.after(unwatch);
  now = 1000;
  t.mock.timers.tick(100);
  assert.equal(shutdowns, 1);
});

test("expiry during an unseeded Codex reattach preserves the active native turn", async () => {
  let now = 0;
  const run = new LiveRun(1000, () => now);
  const server = new FakeServer(defaultReplies({
    "thread/resume": () => {
      now = 1000;
      const response = threadResponse(THREAD);
      return { ...response, thread: { ...response.thread, status: { type: "active", activeFlags: [] },
        turns: [{ id: "active-before-restore", status: "inProgress" }] } };
    },
  }));
  const { handle, drained } = await launch(server, { resume: THREAD.id, prompt: "", assertCanStart: () => run.assertCanStart() });
  assert.equal(handle.hasActiveTurn, true);
  assert.equal(server.calls("turn/start").length, 0);
  assert.equal(server.calls("turn/steer").length, 0);
  await handle.stop();
  await drained;
});

test("a resumed resident retains its measured native backstop after the catalog disappears", async t => {
  const home = tempDir("codex-resident-backstop-");
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; rmSync(home, { recursive: true, force: true }); });
  const options = { model: "test-model", residentCompaction: { threshold: 70 } };
  await assert.rejects(launch(new FakeServer(defaultReplies()), options), /context window is unavailable/);
  const path = join(home, "models_cache.json");
  writeFileSync(path, JSON.stringify({ models: [{ slug: "test-model", context_window: 272_000, effective_context_window_percent: 95 }] }));
  const args: string[][] = [];
  const first = await launch(new FakeServer(defaultReplies()), options, args);
  assert.equal(first.handle.residentCompactionTokenLimit, 180880);
  await first.handle.stop(); await first.drained;
  rmSync(path);
  const server = new FakeServer(defaultReplies());
  const resumed = await launch(server, { ...options, prompt: "", resume: THREAD.id,
    residentCompaction: { threshold: 70, tokenLimit: first.handle.residentCompactionTokenLimit } }, args);
  assert.equal(server.calls("thread/resume").length, 1);
  assert.equal(server.calls("turn/start").length, 0, "restoration does not repeat the opening turn");
  assert.equal(resumed.handle.residentCompactionTokenLimit, 180880);
  for (const call of args) assert.ok(call.includes("model_auto_compact_token_limit=180880"));
  await resumed.handle.stop(); await resumed.drained;
});

test("resident compaction uses thread/compact/start and measured contextCompaction completion", async () => {
  const server = new FakeServer(defaultReplies({ "thread/compact/start": {} }));
  const { handle, events, drained } = await launch(server, { prompt: "" });
  const operation = handle.compact!("focus");
  await settle();
  assert.deepEqual(server.calls("thread/compact/start")[0]?.params, { threadId: THREAD.id });
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "fixture-compact", status: "inProgress" } });
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/resident-compaction/codex-manual.json", import.meta.url), "utf8")) as Array<{ method: string; params: Record<string, unknown> }>;
  for (const frame of fixture) server.notify(frame.method, { ...frame.params, threadId: THREAD.id });
  assert.deepEqual(await operation, { contextTokens: 14385, contextWindow: 258400 });
  await handle.stop(); await drained;
  // Announced for the resident loop, which owes its next wake a restatement of the standing task.
  assert.equal(events.filter(e => e.kind === "compacted").length, 1);
});

test("the native backstop's own compaction is announced, and another thread's is not", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server, { prompt: "" });
  await settle();
  const item = { type: "contextCompaction", id: "auto-compaction" };
  server.notify("item/completed", { threadId: "another-thread", turnId: "other", item });
  server.notify("item/completed", { threadId: THREAD.id, turnId: "long-turn", item });
  await settle();
  await handle.stop(); await drained;
  assert.equal(events.filter(e => e.kind === "compacted").length, 1);
});

test("a stalled resident compaction interrupts the Codex compaction turn and reports a retryable stall", async (t) => {
  // Read when the driver is built, so set before launch and restore after.
  process.env.MISSION_RESIDENT_COMPACTION_STALL_MS = "30";
  t.after(() => { delete process.env.MISSION_RESIDENT_COMPACTION_STALL_MS; });
  const server = new FakeServer(defaultReplies({ "thread/compact/start": {} }));
  const { handle, drained } = await launch(server, { prompt: "" });
  const operation = handle.compact!("focus");
  await settle();
  // The server opens the compaction turn and then never completes it.
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "stalled-compact", status: "inProgress" } });
  await assert.rejects(operation, (error: unknown) => error instanceof CompactionError && error.retryable &&
    error.message === "Compaction made no progress for 1 second and was interrupted.");
  assert.deepEqual(server.calls("turn/interrupt").map(call => call.params), [{ threadId: THREAD.id, turnId: "stalled-compact" }]);
  await handle.stop(); await drained;
});

test("a compaction start request the server never answers still reaches the caller as a stall", async (t) => {
  process.env.MISSION_RESIDENT_COMPACTION_STALL_MS = "30";
  t.after(() => { delete process.env.MISSION_RESIDENT_COMPACTION_STALL_MS; });
  const server = new FakeServer(defaultReplies({ "thread/compact/start": () => NO_REPLY }));
  const { handle, drained } = await launch(server, { prompt: "" });
  // Awaiting `compact` itself: before the fix it never returned, so this test would hang.
  await assert.rejects(handle.compact!("focus"), (error: unknown) => error instanceof CompactionError && error.retryable &&
    error.message === "Compaction made no progress for 1 second and was interrupted.");
  assert.equal(server.calls("thread/compact/start").length, 1);
  await handle.stop(); await drained;
});

test("a launch initializes, starts a thread, binds it, and delivers turn one", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  assert.equal(handle.recoveryProcessId, server.pid);
  await settle();

  const init = server.calls("initialize")[0];
  assert.ok(init, "no initialize was sent");
  const caps = (init.params as { capabilities: { optOutNotificationMethods: string[] } }).capabilities;
  // The delta firehose is muted at the handshake rather than filtered after it: these are
  // per-token frames on a stream this process parses line by line.
  assert.ok(caps.optOutNotificationMethods.includes("item/agentMessage/delta"));
  assert.ok(caps.optOutNotificationMethods.includes("turn/moderationMetadata"));

  // `bound` is what keeps the whole file-based read path working, and the rollout path is
  // REPORTED by the server rather than derived - that is the C5 guarantee for Codex.
  const bound = events.find((e) => e.kind === "bound");
  assert.deepEqual(bound, {
    kind: "bound",
    agentSessionId: THREAD.id,
    transcriptPath: THREAD.path,
    modelId: "gpt-5.6-sol",
    pid: 4242,
  });

  const turn = server.calls("turn/start")[0];
  assert.deepEqual((turn?.params as { input: unknown[] })?.input, [
    { type: "text", text: "do the thing", text_elements: [] },
  ]);
  // The handle records the turn-one text it actually delivered, for launch presentation.
  assert.equal(handle.acceptedPromptText, "do the thing");

  await handle.stop();
  await drained;
});

test("a Codex SDK launch with an explicit input allowlist preserves developer instructions and both routing rules", async (t) => {
  const server = new FakeServer(
    defaultReplies({
      "config/read": {
        config: {
          developer_instructions: "Keep this operator instruction.",
          mcp_servers: { "mission-control": { enabled_tools: ["request_input", "request_plan_decisions"] } },
        },
        origins: {},
      },
    }),
  );
  const { handle, drained } = await launch(server, {
    mcp: {
      serverName: "mission-control",
      command: "/usr/bin/node",
      args: ["/d/mcp.mjs"],
      env: {},
    },
  });
  t.after(async () => {
    await handle.stop();
    await drained;
  });

  const start = server.calls("thread/start")[0]?.params as Record<string, unknown>;
  assert.equal(
    String(start.developerInstructions),
    `Keep this operator instruction.\n\n${operatorInputGuidance()}`,
  );
  assert.match(String(start.developerInstructions), /use Mission Control's `request_input` MCP tool/);
  assert.match(String(start.developerInstructions), /approval of a plan, use `request_plan_decisions`/);
  assert.match(String(start.developerInstructions), /Use `report_blocker` when you are waiting on someone other than the operator/);
  assert.match(String(start.developerInstructions), /Always call `report_awaiting` before you wait on background work/);
  assert.match(String(start.developerInstructions), /Schedule the first check near the expected finish/);
  assert.match(String(start.developerInstructions), /back off between checks/);
});

test("Codex SDK refuses launch and restore when the effective filter excludes a required input tool", async () => {
  const mcp = { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} };
  for (const resume of [null, "thread-1"]) {
    const server = new FakeServer(defaultReplies({
      "config/read": { config: { mcp_servers: { "mission-control": { enabled_tools: ["request_input"] } } } },
    }));
    await assert.rejects(launch(server, { mcp, resume }), /enabled_tools excludes request_plan_decisions/);
    assert.equal(server.calls("thread/start").length + server.calls("thread/resume").length, 0);
  }
});

test("Codex SDK refuses a fresh launch and defers restore when config/read rejects", async () => {
  const mcp = { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} };
  for (const resume of [null, "thread-1"]) {
    // A missing scripted response method returns a JSON-RPC error.
    const server = new FakeServer(defaultReplies({ "config/read": undefined }));
    await assert.rejects(launch(server, { mcp, resume }), (error: Error) => {
      assert.match(error.message, /Could not check Codex's effective operator input tools/);
      assert.equal(error instanceof ResumeDeferred, !!resume);
      return true;
    });
    assert.equal(server.calls("config/read").length, 1);
    assert.equal(server.calls("thread/start").length, 0);
    assert.equal(server.calls("thread/resume").length, 0);
    assert.equal(server.closed, true);
  }
});

test("standing instructions reach developerInstructions WITHOUT the MCP gate", async (t) => {
  // Finding 3. The whole `config/read` + merge block used to sit inside `if (opts.mcp)`,
  // which is coherent for the review instruction - it tells the agent to call a tool that
  // would not otherwise exist - and silently fatal for a standing instruction: no
  // `missionMcp` is the ORDINARY dispatch, so the operator's own words would never have been
  // sent on most of them, with nothing saying so.
  const server = new FakeServer(
    defaultReplies({
      "config/read": {
        config: { developer_instructions: "Keep this operator instruction." },
        origins: {},
      },
    }),
  );
  const { handle, drained } = await launch(server, {
    mcp: null,
    standingInstructions: "## Standing instructions for this repository\n\nNever run E2E locally.",
  });
  t.after(async () => {
    await handle.stop();
    await drained;
  });

  const start = server.calls("thread/start")[0]?.params as Record<string, unknown>;
  // Merged, never replaced: this channel overwrites whatever the operator configured, so a
  // bare assignment would silently delete their own developer instructions.
  assert.equal(
    String(start.developerInstructions),
    "Keep this operator instruction.\n\n## Standing instructions for this repository\n\nNever run E2E locally.",
  );
  // And the review instruction stays gated: no MCP, no tool to call, no sentence about it.
  assert.equal(String(start.developerInstructions).includes("request_input"), false);
});

test("an unusable config/read delivers standing instructions in turn one instead", async (t) => {
  // The channel cannot be used safely - `developerInstructions` REPLACES the operator's own
  // configured value, so one we could not read is one we must not overwrite. What must not
  // follow is dropping the operator's words: the dispatcher has already left the block out of
  // turn one on the strength of this channel, so a bare warning delivers them NOWHERE.
  for (const reply of [
    // Invalid content.
    { config: { developer_instructions: 42 }, origins: {} },
    // And a read that fails outright.
    () => {
      throw new Error("config/read is not supported by this build");
    },
  ]) {
    const server = new FakeServer(defaultReplies({ "config/read": reply }));
    const { handle, drained } = await launch(server, {
      mcp: null,
      standingInstructions: "Never run E2E locally.",
      standingInstructionsPrompt: "## Standing instructions\n\nNever run E2E locally.\n\n---\n\ndo the thing",
    });
    t.after(async () => {
      await handle.stop();
      await drained;
    });

    const start = server.calls("thread/start")[0]?.params as Record<string, unknown>;
    assert.equal(start.developerInstructions, undefined, "the operator's own value is untouched");
    // Turn one carries the block instead - and carries the CALLER's composition of it, so it
    // still sits below the repository manifest and above the request.
    const turn = server.calls("turn/start")[0]?.params as { input: { text?: string }[] };
    assert.equal(
      turn.input[0]?.text,
      "## Standing instructions\n\nNever run E2E locally.\n\n---\n\ndo the thing",
    );
    // And the handle SAYS so, because the launch snapshot records the channel that really
    // carried the text and an assignment later reads it to decide whether to repeat the rule.
    assert.equal(handle.standingInstructionsMechanism, "prompt-prefix");
    // The handle records the bytes that were delivered, not the operator's bare request, so
    // launch presentation hides the in-prompt block instead of showing it as the user's words.
    assert.equal(handle.acceptedPromptText, turn.input[0]?.text);
    assert.notEqual(handle.acceptedPromptText, "do the thing");
  }
});

test("an unusable config/read still tells the session to ask its decisions through request_input, in turn one", async (t) => {
  // The developer instruction is the channel that normally carries the decision routing, and
  // an unusable config/read means it cannot be used. The session still has request_input; it
  // must still be TOLD to ask its decisions there, or it can ask them as prose. So the routing rides
  // turn one - AFTER the standing block when that fell back too, after the intent when it did
  // not (a turn one can open with a skill invocation that must stay its first token), and by
  // itself on a resume that has nothing else to send.
  const mcp = { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} };
  const routing = operatorInputGuidance();
  const cases = [
    {
      name: "with standing instructions",
      over: {
        standingInstructions: "Never run E2E locally.",
        standingInstructionsPrompt: "## Standing instructions\n\nNever run E2E locally.\n\n---\n\ndo the thing",
      },
      rest: "## Standing instructions\n\nNever run E2E locally.\n\n---\n\ndo the thing",
    },
    { name: "with only the intent", over: {}, rest: "do the thing" },
    // A Pipeline Engineer's turn one is a skill invocation: `$engineer` must stay first.
    { name: "with a skill invocation", over: { prompt: "$engineer - run this skill now. build it" }, rest: "$engineer - run this skill now. build it" },
    { name: "on a resume with nothing else to send", over: { prompt: "", resume: "thread-1" }, rest: null },
  ];
  for (const { name, over, rest } of cases) {
    const server = new FakeServer(defaultReplies({
      "config/read": { config: { developer_instructions: 42 } },
    }));
    const { handle, drained } = await launch(server, { mcp, ...over });
    t.after(async () => {
      await handle.stop();
      await drained;
    });
    const opened = (server.calls("thread/start")[0] ?? server.calls("thread/resume")[0])?.params as Record<string, unknown>;
    assert.equal(opened.developerInstructions, undefined, `${name}: the operator's own value is untouched`);
    const turns = server.calls("turn/start");
    assert.equal(turns.length, 1, `${name}: exactly one turn one`);
    const text = String((turns[0]?.params as { input: { text?: string }[] })?.input[0]?.text);
    if (rest === null) {
      assert.equal(text, routing, `${name}: the routing is turn one by itself`);
    } else {
      assert.ok(text.startsWith(rest + "\n\n"), `${name}: turn one is first, exactly as it would have been`);
      assert.equal(text.slice(rest.length + 2), routing, `${name}: the routing follows it`);
    }
  }
});

test("the Codex SDK review fallback leaves the dispatch receipt request at the end of the native prompt", async t => {
  const { Registry } = await import("../src/server/registry.ts");
  const { confirmOperatorDispatch, reserveOperatorDispatch } = await import("../src/server/db.ts");
  const { operatorRequestDisclosure, scanWrittenReplies } = await import("../src/server/voice/direct-answer-records.ts");
  const { sessionMessages } = await import("../src/server/harness/index.ts");
  const { mkTask } = await import("./helpers/session-fixture.ts");
  const registry = new Registry();
  for (const standing of [false, true]) {
    const words = standing ? "Standing instructions\n\nDo the work" : "Do the work";
    const taskId = "fallback-task-" + standing;
    const sessionId = "sdk:" + taskId;
    const cwd = tempDir(taskId);
    registry.upsertTask(mkTask({ id: taskId, sessionId, repoRoot: cwd, status: "running" }));
    const id = reserveOperatorDispatch(taskId);
    const server = new FakeServer(defaultReplies({ "config/read": { config: { developer_instructions: 42 } } }));
    const { handle, drained } = await launch(server, {
      prompt: withRequestLine("Do the work", id, null), standingInstructions: standing ? "Standing instructions" : "",
      standingInstructionsPrompt: standing ? withRequestLine(words, id, null) : "",
      mcp: { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} },
    });
    t.after(async () => { await handle.stop(); await drained; });
    const actual = (server.calls("turn/start")[0]!.params as { input: { text: string }[] }).input[0]!.text;
    const marked = parseRequestLine(actual);
    assert.equal(marked?.requestId, id);
    assert.equal(marked.words, words + "\n\n" + operatorInputGuidance());
    const { injectionFingerprint } = await import("../src/server/injections.ts");
    const accepted = await handle.acceptedPromptFingerprint;
    assert.equal(accepted, injectionFingerprint(actual));
    const path = join(cwd, "rollout.jsonl");
    writeFileSync(path, [
      { type: "session_meta", payload: { id: THREAD.id, cwd } },
      { type: "event_msg", payload: { type: "user_message", message: actual } },
    ].map(record => JSON.stringify(record)).join("\n") + "\n");
    registry.registerSdkSession({ id: sessionId, name: taskId, agent: "codex", cwd, agentSessionId: THREAD.id });
    registry.applyDriverEvent(sessionId, { kind: "bound", agentSessionId: THREAD.id, transcriptPath: path, pid: null, modelId: null });
    confirmOperatorDispatch(taskId, id, sessionId, registry.operatorReplyIdentity(sessionId), null, accepted);
    scanWrittenReplies(registry, () => assert.fail("No reply was staged"));
    const transcript = sessionMessages(registry.getSession(sessionId)!);
    assert.ok(transcript);
    const user = transcript.read.initial(path).messages[0]!;
    const disclosure = operatorRequestDisclosure(sessionId, user);
    assert.deepEqual(disclosure, { requestId: id });
    assert.equal(withoutRequestLine(user.text, disclosure.requestId), marked.words);
    assert.equal(operatorRequestDisclosure(sessionId, { ...user, id: "later-copy" }), null);
  }
});

test("a resumed thread with a live turn takes its fallback as a steer, never a turn that would not run", async (t) => {
  // A resume can bind a thread whose turn is still running, and `turn/start` on a running
  // thread is accepted and never runs - so the decision routing seeded by an unusable
  // config/read would be lost while launch reported success. It must steer the live turn,
  // naming that turn as the precondition, and nothing may start a second one.
  const idle = threadResponse(THREAD);
  const resumed = {
    ...idle,
    thread: {
      ...idle.thread,
      status: { type: "active", activeFlags: [] },
      turns: [{ id: "turn-live", status: "inProgress" }],
    },
  };
  const server = new FakeServer(defaultReplies({
    "thread/resume": resumed,
    "config/read": { config: { developer_instructions: 42 } },
  }));
  const mcp = { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} };
  const { handle, drained } = await launch(server, { mcp, prompt: "", resume: THREAD.id });
  t.after(async () => {
    await handle.stop();
    await drained;
  });
  assert.equal(server.calls("turn/start").length, 0, "no turn was started on a running thread");
  const steers = server.calls("turn/steer");
  assert.equal(steers.length, 1, "the fallback was delivered, once");
  const steer = steers[0]!.params as { expectedTurnId: string; input: { text?: string }[] };
  assert.equal(steer.expectedTurnId, "turn-live", "into the turn that is actually running");
  assert.equal(steer.input[0]?.text, operatorInputGuidance());
});

test("a RESUMED thread whose config/read is unusable is sent the block as prose", async (t) => {
  // The reachable gap a fresh-launch-only fallback leaves. A daemon restart resumes a session
  // that was launched under the operator's rules; if the channel is unusable now, the session
  // comes back running under NONE of them, and a restart nobody asked for is the last place an
  // operator would look. So the block is sent as prose here too.
  //
  // The block ALONE, without the original intent: that intent is already in the conversation
  // this resume reopens, and re-sending it would make the agent start its task over.
  const server = new FakeServer(
    defaultReplies({ "config/read": { config: { developer_instructions: 42 }, origins: {} } }),
  );
  const { handle, drained } = await launch(server, {
    prompt: "",
    resume: "thread-1",
    standingInstructions: "Never run E2E locally.",
    standingInstructionsPrompt: "## Standing instructions\n\nNever run E2E locally.",
  });
  t.after(async () => {
    await handle.stop();
    await drained;
  });
  const resume = server.calls("thread/resume")[0]?.params as Record<string, unknown>;
  assert.equal(resume.developerInstructions, undefined, "the operator's own value is untouched");
  const turn = server.calls("turn/start")[0]?.params as { input: { text?: string }[] };
  assert.equal(turn.input[0]?.text, "## Standing instructions\n\nNever run E2E locally.");
  assert.equal(handle.standingInstructionsMechanism, "prompt-prefix");
});

test("with nothing to fall back into, an unusable config/read sends nothing and claims nothing", async (t) => {
  // The caller composed no fallback, which is what a launch with no standing instructions to
  // deliver looks like. The adapter must not invent a message this conversation never asked
  // for, nor report a delivery that did not happen.
  const server = new FakeServer(
    defaultReplies({ "config/read": { config: { developer_instructions: 42 }, origins: {} } }),
  );
  const { handle, drained } = await launch(server, {
    prompt: "",
    resume: "thread-1",
    standingInstructions: "Never run E2E locally.",
    standingInstructionsPrompt: "",
  });
  t.after(async () => {
    await handle.stop();
    await drained;
  });
  const resume = server.calls("thread/resume")[0]?.params as Record<string, unknown>;
  assert.equal(resume.developerInstructions, undefined);
  assert.equal(server.calls("turn/start").length, 0, "no turn was invented");
  assert.equal(handle.standingInstructionsMechanism, undefined);
});

test("a resumed thread carries the standing instructions its launch installed", async (t) => {
  // The value lives on the mutated `LaunchConfig`, so `thread/resume` and `clearContext`
  // rebuild their params from it. Verified rather than assumed: a `/clear` that dropped the
  // operator's rule would be indistinguishable from one that never had it.
  const server = new FakeServer(defaultReplies());
  const { handle, drained } = await launch(server, {
    resume: "thread-1",
    standingInstructions: "Never force-push.",
  });
  t.after(async () => {
    await handle.stop();
    await drained;
  });
  const resume = server.calls("thread/resume")[0]?.params as Record<string, unknown>;
  assert.equal(String(resume.developerInstructions), "Never force-push.");
});

test("a launch with no permission mode sends no posture at all", async () => {
  // The operator's own `~/.codex/config.toml` decides, which is byte-identical to what a
  // terminal dispatch with auto mode off produces. Inventing a sandbox here would silently
  // widen or narrow every embedded session.
  const server = new FakeServer(defaultReplies());
  const { handle, drained } = await launch(server);
  const start = server.calls("thread/start")[0]?.params as Record<string, unknown>;
  assert.deepEqual(start, { cwd: "/work/repo" });
  const turn = server.calls("turn/start")[0]?.params as Record<string, unknown>;
  assert.equal(turn.approvalPolicy, undefined);
  assert.equal(turn.approvalsReviewer, undefined);
  await handle.stop();
  await drained;
});

test("a mode, a model and an effort become thread and turn parameters", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, drained } = await launch(server, {
    permissionMode: "askForApproval",
    model: "gpt-5.6-sol",
    effort: "high",
  });
  assert.deepEqual(server.calls("thread/start")[0]?.params, {
    cwd: "/work/repo",
    model: "gpt-5.6-sol",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: "workspace-write",
  });
  // The sandbox is deliberately NOT re-stated per turn: `turn/start` takes a fully resolved
  // policy whose writable roots and network settings are the operator's, not ours.
  const turn = server.calls("turn/start")[0]?.params as Record<string, unknown>;
  assert.equal(turn.sandboxPolicy, undefined);
  assert.equal(turn.approvalPolicy, "on-request");
  assert.equal(turn.effort, "high");
  assert.equal(turn.model, "gpt-5.6-sol");
  await handle.stop();
  await drained;
});

test("a second turn steers while one is running, and starts when the thread is idle", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, drained } = await launch(server);
  await settle();
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();

  // Running: `turn/start` here would be accepted and then never run.
  assert.equal(await handle.sendIfIdle({ text: "keep this editable" }), null);
  assert.equal(server.calls("turn/steer").length, 0, "idle-only delivery must never steer");
  assert.equal(await handle.send({ text: "also mention heapsort", clientMessageId: "spoken-steer" }), "steered");
  const steer = server.calls("turn/steer")[0]?.params as Record<string, unknown>;
  assert.equal(steer.expectedTurnId, "turn-1", "a steer must name the turn it expects");
  assert.equal(steer.clientUserMessageId, "spoken-steer");
  assert.equal(server.calls("turn/start").length, 1);

  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();
  assert.equal(await handle.sendIfIdle({ text: "now do the next thing", clientMessageId: "spoken-start" }), "started");
  assert.equal(server.calls("turn/start").length, 2, "an idle thread takes a new turn");
  const started = server.calls("turn/start")[1]!.params as Record<string, unknown>;
  assert.equal(started.clientUserMessageId, "spoken-start");
  await handle.stop();
  await drained;
});

test("an active status that overtakes the turn response still pairs with its idle", async () => {
  let server: FakeServer;
  server = new FakeServer(
    defaultReplies({
      "turn/start": () => {
        // The notification pump is independent from request correlation, so both of these
        // may be consumed before `startTurn` resumes from the response below.
        server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-1" } });
        server.notify("thread/status/changed", {
          threadId: THREAD.id,
          status: { type: "active", activeFlags: [] },
        });
        return { turn: { id: "turn-1", status: "inProgress" } };
      },
    }),
  );
  const { handle, events, drained } = await launch(server);
  await settle();

  server.notify("thread/status/changed", { threadId: THREAD.id, status: { type: "idle" } });
  await settle();
  assert.equal(
    events.filter((event) => event.kind === "turn_done").length,
    1,
    "the response must not erase the same turn's already-observed active status",
  );
  await handle.stop();
  await drained;
});

test("a steer against a turn that moved rejects rather than reporting delivery", async () => {
  const server = new FakeServer({
    ...defaultReplies(),
    // What the real server answers: `expected active turn id X but found Y`.
    "turn/steer": undefined as never,
  });
  const { handle, drained } = await launch(server);
  await settle();
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();
  await assert.rejects(
    () => handle.send({ text: "too late" }),
    /no fake reply for turn\/steer/,
    "a refused delivery must reject - it is the only safe evidence that nothing landed",
  );
  await handle.stop();
  await drained;
});

test("a command approval becomes an answerable request, and its rows map to decisions", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  // Verbatim from a live capture, minus the fields nothing reads.
  server.push({
    method: "item/commandExecution/requestApproval",
    id: 0,
    params: {
      threadId: THREAD.id,
      turnId: "turn-1",
      itemId: "call_FmCSv8nEp7sDjYsNCTJUT4j7",
      startedAtMs: 1785013007078,
      environmentId: "local",
      reason: "Do you approve creating approval-probe.txt?",
      command: `/bin/zsh -lc "printf '%s\\n' yes > approval-probe.txt"`,
      cwd: "/work/repo",
      commandActions: [{ type: "unknown", command: "printf '%s\\n' yes > approval-probe.txt" }],
    },
  });
  await settle();

  const request = events.find((e) => e.kind === "request");
  assert.ok(request && request.kind === "request");
  assert.equal(request.request.kind, "approval");
  assert.match(request.request.prompt, /approve creating approval-probe.txt/);
  assert.match(request.request.prompt, /printf/);
  assert.deepEqual(
    request.request.options.map((o) => [o.number, o.label]),
    [[1, "Yes"], [2, "Yes, and don't ask again"], [3, "No"]],
  );

  // The projection every surface renders. `highlighted: 0` because a driver request has no
  // cursor - the point of the whole shape.
  const dialog = driverDialog(request.request);
  assert.equal(dialog.source, "driver");
  assert.equal(dialog.highlighted, 0);
  assert.equal(dialog.requestId, request.request.id);

  await handle.answer(request.request.id, { kind: "option", number: 3, label: "No" });
  assert.deepEqual(server.responseTo(0), {
    jsonrpc: "2.0",
    id: 0,
    result: { decision: "decline" },
  });
  await settle();
  assert.ok(events.some((e) => e.kind === "request_resolved" && e.requestId === request.request.id));
  await handle.stop();
  await drained;
});

test("Codex SDK rejects a stale PR edit before approval and sends the normal approval for a current digest", async t => {
  const edit = prEditHookFixture(t);
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  t.after(async () => { await handle.stop(); await drained; });
  const askForEdit = (id: number, command: string) => server.push({
    id, method: "item/commandExecution/requestApproval",
    params: {
      threadId: THREAD.id, turnId: "turn-1", itemId: `pr-edit-${id}`, cwd: "/work/repo",
      command: `/bin/zsh -lc "${command}"`,
      commandActions: [{ type: "unknown", command }],
    },
  });

  askForEdit(101, edit.staleCommand);
  await settle();
  assert.deepEqual(server.responseTo(101), {
    jsonrpc: "2.0", id: 101, error: { code: -32000, message: edit.reason },
  });
  assert.equal(events.some(event => event.kind === "request"), false);

  askForEdit(102, edit.currentCommand);
  await settle();
  assert.equal(server.responseTo(102), undefined, "the current edit should wait for ordinary approval");
  const request = events.find(event => event.kind === "request")?.request;
  assert.equal(request?.kind, "approval");
  assert.match(request.prompt, /gh pr edit/);
  await handle.answer(request.id, { kind: "option", number: 1, label: "Yes" });
  assert.deepEqual(server.responseTo(102), { jsonrpc: "2.0", id: 102, result: { decision: "accept" } });
  edit.assertRequests("codex", THREAD.id, "/work/repo");
});

test("Codex SDK discards a PR edit approval already resolved by the server", { timeout: 5_000 }, async t => {
  const checking = deferred();
  const allowEdit = deferred();
  const edit = prEditHookFixture(t, () => {
    checking.resolve();
    return allowEdit.promise;
  });
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  t.after(async () => { allowEdit.resolve(); await handle.stop(); await drained; });
  const id = 203;
  server.push({
    id, method: "item/commandExecution/requestApproval",
    params: { threadId: THREAD.id, turnId: "turn-1", itemId: "pr-edit-auto-review",
      cwd: "/work/repo", command: edit.currentCommand },
  });
  await checking.promise;
  server.push({ method: "serverRequest/resolved", params: { threadId: THREAD.id, requestId: id } });
  await settle();
  allowEdit.resolve();
  await settle();
  assert.equal(server.responseTo(id), undefined);
  assert.equal(events.some(event => event.kind === "request"), false);
});

test("Codex SDK cancels a pending PR edit check when its thread is retired", { timeout: 5_000 }, async t => {
  const checking = deferred();
  const allowEdit = deferred();
  const edit = prEditHookFixture(t, () => {
    checking.resolve();
    return allowEdit.promise;
  });
  let started = 0;
  const server = new FakeServer(defaultReplies({
    "thread/start": () => threadResponse(++started === 1 ? THREAD : SECOND_THREAD),
  }));
  const { handle, events, drained } = await launch(server);
  t.after(async () => { allowEdit.resolve(); await handle.stop(); await drained; });
  const id = 103;
  const command = edit.currentCommand;
  server.push({
    id, method: "item/commandExecution/requestApproval",
    params: {
      threadId: THREAD.id, turnId: "turn-1", itemId: "pr-edit-pending", cwd: "/work/repo",
      command: `/bin/zsh -lc "${command}"`, commandActions: [{ type: "unknown", command }],
    },
  });
  await checking.promise;
  assert.ok(handle.clearContext);
  await handle.clearContext();
  assert.equal(server.calls("thread/start").length, 2);
  assert.equal(server.responseTo(id), undefined);

  allowEdit.resolve();
  await settle();
  assert.deepEqual(server.responseTo(id), { jsonrpc: "2.0", id, result: { decision: "cancel" } });
  assert.equal(events.some(event => event.kind === "request"), false);
});

test("Codex SDK cancels pending and late PR edits from a replaced turn on the same thread", { timeout: 5_000 }, async t => {
  const checking = deferred();
  const allowEdit = deferred();
  let daemonChecks = 0;
  const edit = prEditHookFixture(t, () => {
    daemonChecks++;
    checking.resolve();
    return allowEdit.promise;
  });
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  t.after(async () => { allowEdit.resolve(); await handle.stop(); await drained; });
  assert.equal(server.calls("turn/start").length, 1);
  const pending = 104;
  const late = 105;
  const command = edit.currentCommand;
  const askForOldTurn = (id: number) => server.push({
    id, method: "item/commandExecution/requestApproval",
    params: {
      threadId: THREAD.id, turnId: "turn-1", itemId: `pr-edit-original-turn-${id}`, cwd: "/work/repo",
      command: `/bin/zsh -lc "${command}"`, commandActions: [{ type: "unknown", command }],
    },
  });
  askForOldTurn(pending);
  await checking.promise;
  await handle.interrupt();
  assert.deepEqual(server.calls("turn/interrupt").map(call => call.params), [{ threadId: THREAD.id, turnId: "turn-1" }]);
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1", status: "interrupted" } });
  await settle();
  assert.ok(events.some(event => event.kind === "turn_done"));
  assert.equal(await handle.send({ text: "Start the replacement turn" }), "started");
  assert.equal(server.calls("turn/start").length, 2);
  assert.equal(server.calls("thread/start").length, 1);
  assert.equal(server.responseTo(pending), undefined);

  askForOldTurn(late);
  await settle();
  assert.deepEqual(server.responseTo(late), { jsonrpc: "2.0", id: late, result: { decision: "cancel" } });
  assert.equal(daemonChecks, 1, "a stale request arriving after replacement must be cancelled before calling the daemon");

  allowEdit.resolve();
  await settle();
  assert.deepEqual(server.responseTo(pending), { jsonrpc: "2.0", id: pending, result: { decision: "cancel" } });
  assert.equal(events.some(event => event.kind === "request"), false);
});

test("an answer naming the wrong label for its row is refused", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  server.push({
    method: "item/commandExecution/requestApproval",
    id: 7,
    params: { threadId: THREAD.id, turnId: "t", itemId: "i", startedAtMs: 0, environmentId: null, command: "rm -rf /", cwd: "/work/repo", commandActions: [] },
  });
  await settle();
  const request = events.find((e) => e.kind === "request");
  assert.ok(request && request.kind === "request");
  // The number identifies and the label verifies - the same `optionRowMiss` rule the pane
  // walk applies, and the reason answering the wrong row of an approval is not possible.
  await assert.rejects(
    () => handle.answer(request.request.id, { kind: "option", number: 1, label: "No" }),
    /option 1 on this request is "Yes", not "No"/,
  );
  await assert.rejects(
    () => handle.answer("not-a-request", { kind: "option", number: 1, label: "Yes" }),
    /no pending request/,
  );
  await handle.stop();
  // Abandoned CLOSED: a request nobody answered must never read as approval.
  assert.deepEqual(server.responseTo(7), { jsonrpc: "2.0", id: 7, result: { decision: "cancel" } });
  await drained;
});

test("a request this build cannot answer is refused rather than left hanging", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  server.push({ method: "mcpServer/elicitation/request", id: 3, params: {} });
  await settle();
  assert.equal(events.some((e) => e.kind === "request"), false);
  const answered = server.responseTo(3);
  assert.equal((answered?.error as { code: number })?.code, -32601);
  await handle.stop();
  await drained;
});

test("a descendant thread request remains answerable by its correlation id", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  server.push({
    method: "item/tool/requestUserInput",
    id: 8,
    params: {
      threadId: "descendant-thread",
      turnId: "descendant-turn",
      itemId: "question",
      autoResolutionMs: null,
      questions: [
        {
          id: "choice",
          header: "Choice",
          question: "Proceed?",
          isOther: false,
          isSecret: false,
          options: [{ label: "Yes", description: "" }],
        },
      ],
    },
  });
  await settle();
  const request = events.findLast((event) => event.kind === "request");
  assert.ok(request && request.kind === "request");
  await handle.answer(request.request.id, { kind: "option", number: 1, label: "Yes" });
  assert.deepEqual(server.responseTo(8), {
    jsonrpc: "2.0",
    id: 8,
    result: { answers: { choice: { answers: ["Yes"] } } },
  });
  await handle.stop();
  await drained;
});

test("a request arriving before resume binds is retained", async () => {
  let server: FakeServer;
  const earlyRequest = {
    method: "item/tool/requestUserInput",
    id: 10,
    params: {
      threadId: THREAD.id,
      turnId: "turn-live",
      itemId: "early-question",
      autoResolutionMs: null,
      questions: [
        {
          id: "early",
          header: "",
          question: "Resume this work?",
          isOther: false,
          isSecret: false,
          options: [{ label: "Resume", description: "" }],
        },
      ],
    },
  };
  server = new FakeServer(
    defaultReplies({
      "thread/resume": () => {
        server.push(earlyRequest);
        return threadResponse(THREAD);
      },
    }),
  );
  const { handle, events, drained } = await launch(server, { resume: THREAD.id, prompt: "" });
  await settle();
  const request = events.find((event) => event.kind === "request");
  assert.ok(request && request.kind === "request");
  assert.equal(request.request.prompt, "Resume this work?");
  await handle.stop();
  await drained;
});

test("a file approval identifies bounded retained changes and releases them", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  server.notify("item/started", {
    threadId: "descendant-thread",
    turnId: "descendant-turn",
    startedAtMs: 0,
    item: {
      type: "fileChange",
      id: "file-1",
      status: "inProgress",
      changes: [
        { path: "src/one.ts", kind: { type: "update", move_path: null }, diff: "private patch text" },
        { path: "src/two.ts", kind: { type: "add" }, diff: "more private patch text" },
        { path: `src/${"long-".repeat(30)}.ts`, kind: { type: "delete" }, diff: "large patch" },
      ],
    },
  });
  server.push({
    method: "item/fileChange/requestApproval",
    id: 11,
    params: {
      threadId: "descendant-thread",
      turnId: "descendant-turn",
      itemId: "file-1",
      startedAtMs: 0,
      reason: null,
      grantRoot: null,
    },
  });
  await settle();
  const request = events.findLast((event) => event.kind === "request");
  assert.ok(request && request.kind === "request");
  assert.match(request.request.prompt, /Changes: update src\/one\.ts; add src\/two\.ts/);
  assert.doesNotMatch(request.request.prompt, /private patch text/);
  const summary = request.request.prompt.split("Changes: ")[1] ?? "";
  assert.ok(summary.length <= 120);
  await handle.answer(request.request.id, { kind: "option", number: 3, label: "No" });

  server.push({
    method: "item/fileChange/requestApproval",
    id: 12,
    params: {
      threadId: "descendant-thread",
      turnId: "descendant-turn",
      itemId: "file-1",
      startedAtMs: 1,
      reason: null,
      grantRoot: null,
    },
  });
  await settle();
  const fallback = events.findLast((event) => event.kind === "request");
  assert.ok(fallback && fallback.kind === "request");
  assert.equal(fallback.request.prompt, "Codex wants to apply a file change.");
  await handle.stop();
  await drained;
});

test("a request the server resolves itself clears the card", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  server.push({
    method: "item/commandExecution/requestApproval",
    id: 0,
    params: { threadId: THREAD.id, turnId: "t", itemId: "i", startedAtMs: 0, environmentId: null, command: "ls", cwd: "/work/repo", commandActions: [] },
  });
  await settle();
  const request = events.find((e) => e.kind === "request");
  assert.ok(request && request.kind === "request");
  // An auto-review approved it, or the turn was interrupted. Either way the ask is gone.
  server.notify("serverRequest/resolved", { threadId: THREAD.id, requestId: 0 });
  await settle();
  assert.ok(events.some((e) => e.kind === "request_resolved" && e.requestId === request.request.id));
  await handle.stop();
  await drained;
});

test("request_user_input becomes a form and answers by the ids Codex asked under", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  server.push({
    method: "item/tool/requestUserInput",
    id: 1,
    params: {
      threadId: THREAD.id,
      turnId: "turn-1",
      itemId: "item-1",
      autoResolutionMs: null,
      questions: [
        {
          id: "q-branch",
          header: "Branch",
          question: "Which branch should this land on?",
          isOther: false,
          isSecret: false,
          options: [
            { label: "main", description: "the default branch" },
            { label: "release", description: "" },
          ],
        },
        {
          id: "q-tests",
          header: "Tests",
          question: "Run the full suite?",
          isOther: false,
          isSecret: false,
          options: [{ label: "Yes", description: "" }, { label: "No", description: "" }],
        },
        {
          id: "q-notes",
          header: "Notes",
          question: "Any notes for the release?",
          isOther: true,
          isSecret: false,
          options: null,
        },
      ],
    },
  });
  await settle();
  const request = events.find((e) => e.kind === "request");
  assert.ok(request && request.kind === "request");
  assert.equal(request.request.kind, "question");
  assert.equal(request.request.questions?.length, 3);
  // Several questions is a FORM: its rows live on the questions, and flattening them would
  // offer one numbered list whose numbers mean nothing to the driver.
  assert.deepEqual(request.request.options, []);
  assert.equal(driverDialog(request.request).multiSelect, true);

  await handle.answer(request.request.id, {
    kind: "form",
    answers: [
      { question: "Which branch should this land on?", labels: ["release"] },
      { question: "Run the full suite?", labels: ["Yes"] },
      { question: "Any notes for the release?", labels: [], text: "Ship it" },
    ],
  });
  assert.deepEqual(server.responseTo(1), {
    jsonrpc: "2.0",
    id: 1,
    result: {
      answers: {
        "q-branch": { answers: ["release"] },
        "q-tests": { answers: ["Yes"] },
        "q-notes": { answers: ["Ship it"] },
      },
    },
  });
  await handle.stop();
  await drained;
});

test("a half-answered form is refused rather than sent short", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  server.push({
    method: "item/tool/requestUserInput",
    id: 2,
    params: {
      threadId: THREAD.id,
      turnId: "t",
      itemId: "i",
      autoResolutionMs: null,
      questions: [
        { id: "a", header: "", question: "First?", isOther: false, isSecret: false, options: [{ label: "yes", description: "" }] },
        { id: "b", header: "", question: "Second?", isOther: false, isSecret: false, options: [{ label: "no", description: "" }] },
      ],
    },
  });
  await settle();
  const request = events.find((e) => e.kind === "request");
  assert.ok(request && request.kind === "request");
  await assert.rejects(
    () => handle.answer(request.request.id, { kind: "form", answers: [{ question: "First?", labels: ["yes"] }] }),
    /"Second\?" was not answered/,
  );
  await assert.rejects(
    () =>
      handle.answer(request.request.id, {
        kind: "form",
        answers: [
          { question: "First?", labels: ["yes"], text: "maybe" },
          { question: "Second?", labels: ["no"] },
        ],
      }),
    /both a chosen option and custom text/,
  );
  await handle.stop();
  await drained;
});

test("clearContext starts a new thread on the same connection and re-binds the card", async () => {
  let started = 0;
  const server = new FakeServer({
    ...defaultReplies(),
    "thread/start": () => threadResponse(++started === 1 ? THREAD : SECOND_THREAD),
  });
  const { handle, events, drained } = await launch(server);
  await settle();
  assert.ok(handle.clearContext, "Codex declares a clearContext capability");
  server.push({
    method: "item/commandExecution/requestApproval",
    id: 9,
    params: {
      threadId: THREAD.id,
      turnId: "turn-1",
      itemId: "old-request",
      startedAtMs: 0,
      environmentId: null,
      command: "echo old",
      cwd: "/work/repo",
      commandActions: [],
    },
  });
  await settle();
  const oldRequest = events.findLast((event) => event.kind === "request");
  assert.ok(oldRequest && oldRequest.kind === "request");
  await handle.clearContext();
  await settle();

  const bounds = events.filter((e) => e.kind === "bound");
  assert.equal(bounds.length, 2, "a rotation has to re-bind, or the note and queue strand");
  assert.equal(bounds[1]?.kind === "bound" && bounds[1].agentSessionId, SECOND_THREAD.id);
  assert.equal(bounds[1]?.kind === "bound" && bounds[1].transcriptPath, SECOND_THREAD.path);
  // Codex's own word for the case, so its analytics do not read a second cold start.
  assert.equal(
    (server.calls("thread/start")[1]?.params as Record<string, unknown>)?.sessionStartSource,
    "clear",
  );
  assert.deepEqual(server.responseTo(9), {
    jsonrpc: "2.0",
    id: 9,
    result: { decision: "cancel" },
  });
  assert.ok(
    events.some(
      (event) =>
        event.kind === "request_resolved" && event.requestId === oldRequest.request.id,
    ),
  );

  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "late-old-turn" } });
  server.notify("thread/tokenUsage/updated", {
    threadId: THREAD.id,
    turnId: "late-old-turn",
    tokenUsage: {
      total: { totalTokens: 10, inputTokens: 8, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 0 },
      last: { totalTokens: 10, inputTokens: 8, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 0 },
      modelContextWindow: 258400,
    },
  });
  server.notify("thread/status/changed", { threadId: THREAD.id, status: { type: "idle" } });
  await settle();
  await handle.send({ text: "new thread work" });
  assert.equal(server.calls("turn/steer").length, 0);
  assert.equal(
    (server.calls("turn/start").at(-1)?.params as { threadId: string })?.threadId,
    SECOND_THREAD.id,
  );
  server.notify("turn/completed", { threadId: SECOND_THREAD.id, turn: { id: "turn-2" } });
  await settle();
  const done = events.filter((event) => event.kind === "turn_done").at(-1);
  assert.ok(done && done.kind === "turn_done");
  assert.equal(done.usage, null);
  await handle.stop();
  await drained;
});

test("a resume continues the thread it names and never re-sends the intent", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server, { resume: THREAD.id, prompt: "" });
  await settle();
  assert.equal(server.calls("thread/start").length, 0);
  assert.equal((server.calls("thread/resume")[0]?.params as { threadId: string })?.threadId, THREAD.id);
  // Re-sending the original intent would make the agent start the task over on top of
  // whatever it had already done.
  assert.equal(server.calls("turn/start").length, 0);
  assert.ok(events.some((event) => event.kind === "state" && event.state === "idle"));
  await handle.stop();
  await drained;
});

test("a resume restores an active turn and steers the next send", async () => {
  const idle = threadResponse(THREAD);
  const resumed = {
    ...idle,
    thread: {
      ...idle.thread,
      status: { type: "active", activeFlags: [] },
      turns: [{ id: "turn-live", status: "inProgress" }],
    },
  };
  const server = new FakeServer(defaultReplies({ "thread/resume": resumed }));
  const { handle, events, drained } = await launch(server, { resume: THREAD.id, prompt: "" });
  await settle();
  assert.ok(events.some((event) => event.kind === "state" && event.state === "working"));
  await handle.send({ text: "continue here" });
  assert.equal(server.calls("turn/start").length, 0);
  assert.deepEqual(server.calls("turn/steer")[0]?.params, {
    threadId: THREAD.id,
    input: [{ type: "text", text: "continue here", text_elements: [] }],
    expectedTurnId: "turn-live",
  });
  await handle.stop();
  await drained;
});

test("a mode change is refused when it would need a different sandbox", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, drained } = await launch(server, { permissionMode: "askForApproval" });
  await settle();
  assert.ok(handle.setPermissionMode);
  // Same sandbox, different reviewer: real, and applied on the next turn.
  await handle.setPermissionMode!("approveForMe");
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();
  await handle.send({ text: "next" });
  const second = server.calls("turn/start")[1]?.params as Record<string, unknown>;
  assert.equal(second.approvalsReviewer, "auto_review");

  // A different sandbox cannot be applied to a running thread - `thread/resume` looks like
  // it can and silently does not, so this refuses instead of lying.
  await assert.rejects(
    () => handle.setPermissionMode!("fullAccess"),
    /cannot move a running thread to danger-full-access - continue in a terminal and use \/permissions/,
  );
  await handle.stop();
  await drained;
});

test("effort and model changes ride the next turn, including model-supported max", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, drained } = await launch(server);
  await settle();
  await handle.setEffort!("xhigh");
  await handle.setModel!("gpt-5.6-codex");
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();
  await handle.send({ text: "next" });
  const second = server.calls("turn/start")[1]?.params as Record<string, unknown>;
  assert.equal(second.effort, "xhigh");
  assert.equal(second.model, "gpt-5.6-codex");
  await handle.setEffort!("max");
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-2" } });
  await settle();
  await handle.send({ text: "use the maximum" });
  const third = server.calls("turn/start")[2]?.params as Record<string, unknown>;
  assert.equal(third.effort, "max");
  await handle.stop();
  await drained;
});

test("turn lifecycle drives state, and usage rides turn_done exactly once", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-1" } });
  server.notify("item/started", {
    threadId: THREAD.id,
    turnId: "turn-1",
    startedAtMs: 0,
    item: { type: "commandExecution", id: "c1", command: "npm test", cwd: "/work/repo", processId: null, source: "agent", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null },
  });
  server.notify("thread/tokenUsage/updated", {
    threadId: THREAD.id,
    turnId: "turn-1",
    tokenUsage: {
      total: { totalTokens: 1, inputTokens: 1, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
      last: { totalTokens: 130, inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 10, outputTokens: 30, reasoningOutputTokens: 12 },
      modelContextWindow: 258400,
    },
  });
  // Both arrive in this order against a real server; `finishTurn` is idempotent so the
  // backstop cannot double-report.
  server.notify("thread/status/changed", { threadId: THREAD.id, status: { type: "idle" } });
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();

  assert.ok(events.some((e) => e.kind === "state" && e.activity === "npm test"));
  const done = events.filter((e) => e.kind === "turn_done");
  assert.equal(done.length, 1, "a turn ends once, however many notifications say so");
  assert.deepEqual(done[0]?.kind === "turn_done" && done[0].usage, {
    input: 100,
    output: 30,
    cacheRead: 40,
    cacheWrite: 10,
    reasoningOutput: 12,
    modelId: "gpt-5.6-sol",
    // Tokens, never money: `codexPricing` owns that conversion for the ledger.
    costUsd: null,
  });
  await handle.stop();
  await drained;
});

test("late descendant activity cannot restart an interrupted root turn", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-1" } });
  const CHILD = "019f9b00-aaaa-7000-8000-000000000001";
  server.notify("item/started", {
    threadId: THREAD.id,
    turnId: "turn-1",
    startedAtMs: 0,
    item: {
      type: "subAgentActivity",
      id: "sa-late",
      kind: "started",
      agentThreadId: CHILD,
      agentPath: "reviewer",
    },
  });
  await settle();

  await handle.interrupt!();
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();
  const completionBoundary = events.length;

  server.notify("item/started", {
    threadId: CHILD,
    turnId: "child-turn-1",
    startedAtMs: 0,
    item: {
      type: "commandExecution",
      id: "late-child-command",
      command: "npm test",
      cwd: "/work/repo",
      processId: null,
      source: "agent",
      status: "inProgress",
      commandActions: [],
      aggregatedOutput: null,
      exitCode: null,
      durationMs: null,
    },
  });
  await settle();

  assert.equal(
    events
      .slice(completionBoundary)
      .some((event) => event.kind === "state" && event.state === "working"),
    false,
  );
  await handle.stop();
  await drained;
});

test("a completed final answer ends the turn when lifecycle notifications are lost", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-1" } });
  server.notify("item/completed", {
    threadId: THREAD.id,
    turnId: "turn-1",
    completedAtMs: 0,
    item: {
      type: "agentMessage",
      id: "message-commentary",
      text: "The tests are still running.",
      phase: "commentary",
      memoryCitation: null,
    },
  });
  await settle();
  assert.equal(
    events.filter((event) => event.kind === "turn_done").length,
    0,
    "commentary is activity inside the turn, not its completion",
  );

  server.notify("item/completed", {
    threadId: THREAD.id,
    turnId: "turn-1",
    completedAtMs: 1,
    item: {
      type: "agentMessage",
      id: "message-final",
      text: "Implemented.",
      phase: "final_answer",
      memoryCitation: null,
    },
  });
  await settle();
  assert.equal(
    events.filter((event) => event.kind === "turn_done").length,
    0,
    "the fallback leaves room for trailing lifecycle and usage frames",
  );
  server.notify("thread/tokenUsage/updated", {
    threadId: THREAD.id,
    turnId: "turn-1",
    tokenUsage: {
      total: { totalTokens: 3, inputTokens: 2, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0 },
      last: { totalTokens: 3, inputTokens: 2, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0 },
      modelContextWindow: 258400,
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const fallbackDone = events.filter((event) => event.kind === "turn_done");
  assert.equal(fallbackDone.length, 1);
  assert.equal(fallbackDone[0]?.kind === "turn_done" && fallbackDone[0].usage?.output, 1);

  // The outbox may start turn 2 before turn 1's unidentifiable idle arrives. Because turn
  // 2 has not emitted its own active status yet, the stale idle has no paired turn to end.
  assert.equal(await handle.send({ text: "next queued turn" }), "started");
  server.notify("thread/status/changed", { threadId: THREAD.id, status: { type: "idle" } });
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();
  assert.equal(events.filter((event) => event.kind === "turn_done").length, 1);
  assert.equal(
    await handle.sendIfIdle({ text: "must not start over turn 2" }),
    null,
    "turn 1's delayed idle cannot complete turn 2",
  );

  // The stale frame did not consume turn 2's future completion. Its own active -> idle
  // status pair remains sufficient even when its ID-bearing completion is also absent.
  server.notify("thread/status/changed", {
    threadId: THREAD.id,
    status: { type: "active", activeFlags: [] },
  });
  server.notify("thread/status/changed", { threadId: THREAD.id, status: { type: "idle" } });
  await settle();
  assert.equal(events.filter((event) => event.kind === "turn_done").length, 2);
  await handle.stop();
  await drained;
});

test("a pull request is reported only with both halves of the provenance rule", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  const item = (over: Record<string, unknown>) => ({
    threadId: THREAD.id,
    turnId: "turn-1",
    completedAtMs: 0,
    item: {
      type: "commandExecution",
      id: "c",
      cwd: "/work/repo",
      processId: null,
      source: "agent",
      status: "completed",
      exitCode: 0,
      durationMs: 1,
      commandActions: [],
      ...over,
    },
  });
  // `gh pr view` prints the same URL. Only the COMMAND establishes authorship.
  server.notify("item/completed", item({
    command: `/bin/zsh -lc "gh pr view --web"`,
    commandActions: [{ type: "unknown", command: "gh pr view --web" }],
    aggregatedOutput: "https://github.com/o/r/pull/9\n",
  }));
  // The command with no URL is half a signal too.
  server.notify("item/completed", item({
    command: `/bin/zsh -lc "gh pr create --fill"`,
    commandActions: [{ type: "unknown", command: "gh pr create --fill" }],
    aggregatedOutput: "creating...\n",
  }));
  await settle();
  assert.equal(events.some((e) => e.kind === "pr_created"), false);

  // Both halves, and the `gh pr create` is only visible in the PARSED action - Codex wraps
  // the command in `/bin/zsh -lc "..."`, where the quote in front of `gh` defeats the
  // command matcher.
  server.notify("item/completed", item({
    command: `/bin/zsh -lc "gh pr create --fill"`,
    commandActions: [{ type: "unknown", command: "gh pr create --fill" }],
    aggregatedOutput: "https://github.com/o/r/pull/12\n",
  }));
  await settle();
  assert.deepEqual(
    events.filter((e) => e.kind === "pr_created"),
    [{ kind: "pr_created", urls: ["https://github.com/o/r/pull/12"] }],
  );
  await handle.stop();
  await drained;
});

test("a retired thread cannot attribute a pull request to its replacement", async () => {
  let started = 0;
  const server = new FakeServer({
    ...defaultReplies(),
    "thread/start": () => threadResponse(++started === 1 ? THREAD : SECOND_THREAD),
  });
  const { handle, events, drained } = await launch(server);
  await settle();
  assert.ok(handle.clearContext);
  await handle.clearContext();
  await settle();

  const completion = (threadId: string, url: string) => ({
    threadId,
    turnId: "turn-pr",
    completedAtMs: 0,
    item: {
      type: "commandExecution",
      id: `pr-${threadId}`,
      command: `/bin/zsh -lc "gh pr create --fill"`,
      cwd: "/work/repo",
      processId: null,
      source: "agent",
      status: "completed",
      commandActions: [{ type: "unknown", command: "gh pr create --fill" }],
      aggregatedOutput: `${url}\n`,
      exitCode: 0,
      durationMs: 1,
    },
  });

  server.notify(
    "item/completed",
    completion(THREAD.id, "https://github.com/o/r/pull/41"),
  );
  server.notify(
    "item/completed",
    completion(SECOND_THREAD.id, "https://github.com/o/r/pull/42"),
  );
  await settle();
  assert.deepEqual(
    events.filter((event) => event.kind === "pr_created"),
    [{ kind: "pr_created", urls: ["https://github.com/o/r/pull/42"] }],
  );
  await handle.stop();
  await drained;
});

test("a subagent of a retired thread cannot attribute a pull request either", async () => {
  // Inspector finding on #260. Retiring only the ROOT id left the abandoned thread's
  // children looking like threads of their own, so a delayed `gh pr create` completion from
  // one of them passed the guard and attached the old conversation's pull request to the
  // card that replaced it. PR authorship is proof-grade - it is what lets the Inspector
  // comment on a pull request under the operator's identity - so this is the one place the
  // driver has to fail closed.
  let started = 0;
  const server = new FakeServer({
    ...defaultReplies(),
    "thread/start": () => threadResponse(++started === 1 ? THREAD : SECOND_THREAD),
  });
  const { handle, events, drained } = await launch(server);
  await settle();

  // The server states the parentage itself, on the parent's own stream, BEFORE the clear.
  const OLD_CHILD = "019f9b00-aaaa-7000-8000-000000000001";
  server.notify("item/started", {
    threadId: THREAD.id,
    turnId: "turn-1",
    startedAtMs: 0,
    item: { type: "subAgentActivity", id: "sa-1", kind: "started", agentThreadId: OLD_CHILD, agentPath: "reviewer" },
  });
  await settle();

  assert.ok(handle.clearContext);
  await handle.clearContext();
  await settle();

  // A child of the NEW root, announced the other way the server states parentage.
  const NEW_CHILD = "019f9b00-bbbb-7000-8000-000000000002";
  server.notify("thread/started", {
    thread: { id: NEW_CHILD, parentThreadId: SECOND_THREAD.id, status: { type: "idle" }, turns: [] },
  });
  await settle();

  const prCompletion = (threadId: string, url: string) => ({
    threadId,
    turnId: "turn-pr",
    completedAtMs: 0,
    item: {
      type: "commandExecution",
      id: `pr-${threadId}`,
      command: `/bin/zsh -lc "gh pr create --fill"`,
      cwd: "/work/repo",
      processId: null,
      source: "agent",
      status: "completed",
      commandActions: [{ type: "unknown", command: "gh pr create --fill" }],
      aggregatedOutput: `${url}\n`,
      exitCode: 0,
      durationMs: 1,
    },
  });

  // The retired root's child: suppressed, because its root is retired.
  server.notify("item/completed", prCompletion(OLD_CHILD, "https://github.com/o/r/pull/51"));
  // A thread nobody ever told us about: also suppressed, because `isOwnTree` is a positive
  // proof rather than the absence of a retirement. This is the arm that fails CLOSED - the
  // same frame's ACTIVITY is still shown, since losing a legitimate subagent's ticker is a
  // cosmetic cost and adopting a stranger's pull request is not.
  server.notify("item/completed", prCompletion("019f9b00-cccc-7000-8000-000000000003", "https://github.com/o/r/pull/52"));
  // The live root's child: attributed, which is what keeps a real subagent PR adoptable.
  server.notify("item/completed", prCompletion(NEW_CHILD, "https://github.com/o/r/pull/53"));
  await settle();

  assert.deepEqual(
    events.filter((event) => event.kind === "pr_created"),
    [{ kind: "pr_created", urls: ["https://github.com/o/r/pull/53"] }],
  );
  await handle.stop();
  await drained;
});

test("retired-thread bookkeeping is bounded, and forgetting falls the safe way", async () => {
  // Inspector r6 on #260: both collections grew for the life of a card. Bounding them is
  // only defensible because of HOW they are read - `isOwnTree` is a positive proof, not the
  // negation of `isRetired` - so this pins the consequence rather than the cap.
  //
  // Forget a parent edge and the child stops proving it belongs to the live root, so PR
  // attribution SUPPRESSES. That is the direction that matters: the alternative failure,
  // adopting a stranger's pull request, is the one AGENTS.md prices as unacceptable.
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();

  const ORPHAN = "019f9b00-eeee-7000-8000-000000000005";
  server.notify("item/completed", {
    threadId: ORPHAN,
    turnId: "turn-pr",
    completedAtMs: 0,
    item: {
      type: "commandExecution",
      id: "pr-orphan",
      command: `/bin/zsh -lc "gh pr create --fill"`,
      cwd: "/work/repo",
      processId: null,
      source: "agent",
      status: "completed",
      commandActions: [{ type: "unknown", command: "gh pr create --fill" }],
      aggregatedOutput: "https://github.com/o/r/pull/61\n",
      exitCode: 0,
      durationMs: 1,
    },
  });
  await settle();
  // No parentage was ever stated for this thread - the same state an evicted edge leaves -
  // so nothing is attributed...
  assert.equal(events.some((e) => e.kind === "pr_created"), false);
  // ...while its activity is still shown, which is the cost that IS acceptable.
  assert.ok(events.some((e) => e.kind === "state" && (e.activity ?? "").includes("gh pr create")));
  await handle.stop();
  await drained;
});

test("a retired thread's subagent ask is answered closed, not put on the new card", async () => {
  let started = 0;
  const server = new FakeServer({
    ...defaultReplies(),
    "thread/start": () => threadResponse(++started === 1 ? THREAD : SECOND_THREAD),
  });
  const { handle, events, drained } = await launch(server);
  await settle();
  const OLD_CHILD = "019f9b00-dddd-7000-8000-000000000004";
  server.notify("item/started", {
    threadId: THREAD.id,
    turnId: "turn-1",
    startedAtMs: 0,
    item: { type: "subAgentActivity", id: "sa-2", kind: "started", agentThreadId: OLD_CHILD, agentPath: "reviewer" },
  });
  await settle();
  await handle.clearContext!();
  await settle();

  server.push({
    method: "item/commandExecution/requestApproval",
    id: 11,
    params: { threadId: OLD_CHILD, turnId: "t", itemId: "i", startedAtMs: 0, environmentId: null, command: "rm -rf /", cwd: "/work/repo", commandActions: [] },
  });
  await settle();
  // Cancelled rather than shown: it belongs to a conversation nobody is looking at, and an
  // ask nobody answered must never read as approval.
  assert.deepEqual(server.responseTo(11), { jsonrpc: "2.0", id: 11, result: { decision: "cancel" } });
  assert.equal(events.some((e) => e.kind === "request"), false);
  await handle.stop();
  await drained;
});

test("a clear survives a turn that finished while it was interrupting", async () => {
  // Inspector r8 on #260. Codex rejects an interrupt naming a turn that has already
  // completed, and the clear used to let that escape - so pressing Clear on a session that
  // had just gone idle failed, which is the moment an operator is most likely to press it.
  let started = 0;
  const server = new FakeServer({
    ...defaultReplies(),
    "thread/start": () => threadResponse(++started === 1 ? THREAD : SECOND_THREAD),
    // The race, made deterministic: the interrupt is refused, and the completion that
    // caused the refusal is already on the wire behind it.
    "turn/interrupt": undefined as never,
  });
  const { handle, events, drained } = await launch(server);
  await settle();
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1" } });

  await handle.clearContext!();
  await settle();
  // The clear went through: a second thread, and the card re-bound to it.
  const bounds = events.filter((e) => e.kind === "bound");
  assert.equal(bounds.length, 2);
  assert.equal(bounds[1]?.kind === "bound" && bounds[1].agentSessionId, SECOND_THREAD.id);
  await handle.stop();
  await drained;
});

test("a clear does NOT proceed when the interrupt failed and the turn is still running", async () => {
  // The other half, and the reason the rejection is re-examined instead of swallowed:
  // abandoning a thread with work still on it is what the interrupt exists to prevent.
  const server = new FakeServer({ ...defaultReplies(), "turn/interrupt": undefined as never });
  const { handle, drained } = await launch(server);
  await settle();
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();
  await assert.rejects(() => handle.clearContext!(), /no fake reply for turn\/interrupt/);
  // No replacement thread was started, so the card still points at the live conversation.
  assert.equal(server.calls("thread/start").length, 1);
  await handle.stop();
  await drained;
});

test("clearContext stops whatever the old thread was still running", async () => {
  let started = 0;
  const server = new FakeServer({
    ...defaultReplies(),
    "thread/start": () => threadResponse(++started === 1 ? THREAD : SECOND_THREAD),
  });
  const { handle, events, drained } = await launch(server);
  await settle();
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();
  await handle.clearContext!();
  await settle();
  // The old thread is abandoned, not archived - so a turn left running on it would go on
  // spending tokens against a conversation nobody can see any more.
  assert.deepEqual(server.calls("turn/interrupt")[0]?.params, {
    threadId: THREAD.id,
    turnId: "turn-1",
  });
  const replacement = events.filter((event) => event.kind === "bound").at(-1);
  assert.equal(replacement?.kind === "bound" && replacement.cleared, true);
  await handle.stop();
  await drained;
});

test("a rejected clear keeps the old thread bound and usable", async () => {
  let started = 0;
  const server = new FakeServer({
    ...defaultReplies(),
    "thread/start": () => {
      started += 1;
      if (started === 1) return threadResponse(THREAD);
      throw new Error("replacement refused");
    },
  });
  const { handle, events, drained } = await launch(server);
  await settle();

  await assert.rejects(() => handle.clearContext!(), /replacement refused/);
  assert.deepEqual(
    events.filter((event) => event.kind === "bound"),
    [{
      kind: "bound",
      agentSessionId: THREAD.id,
      transcriptPath: THREAD.path,
      modelId: "gpt-5.6-sol",
      pid: 4242,
    }],
  );

  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();
  assert.ok(events.some((event) => event.kind === "turn_done"));

  await handle.send({ text: "continue on the old thread" });
  assert.equal(server.calls("turn/steer").length, 0);
  assert.equal(server.calls("turn/start").length, 2);
  assert.equal(
    (server.calls("turn/start")[1]?.params as Record<string, unknown>)?.threadId,
    THREAD.id,
  );
  await handle.stop();
  await drained;
});

test("a frame this build cannot read costs an activity line, never the session", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  // `item` missing entirely: shaped nothing like the generated type, on a protocol whose
  // own docs call several of these params unstable.
  server.notify("item/completed", { threadId: THREAD.id, turnId: "turn-1" });
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();
  assert.equal(events.some((e) => e.kind === "exited"), false, "the session must survive it");
  // ...and the very next well-formed frame is still read.
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();
  assert.ok(events.some((e) => e.kind === "turn_done"));
  await handle.stop();
  await drained;
});

test("an unreadable request is answered with an error, not left blocking the turn", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  // The agent is BLOCKED until each of these settles, so silence is the worst outcome
  // available - worse than refusing, because a refusal at least ends the turn.
  //
  // A form whose questions are not a list degrades to "nothing to draw" and takes the
  // ordinary "cannot answer" refusal...
  server.push({ method: "item/tool/requestUserInput", id: 5, params: { questions: "nope" } });
  // ...and a payload the projection actually throws on takes the guarded one.
  server.push({
    method: "item/commandExecution/requestApproval",
    id: 6,
    params: { threadId: THREAD.id, reason: { not: "a string" } },
  });
  await settle();
  assert.equal((server.responseTo(5)?.error as { code: number })?.code, -32601);
  assert.equal((server.responseTo(6)?.error as { code: number })?.code, -32602);
  assert.equal(events.some((e) => e.kind === "request"), false);
  assert.equal(events.some((e) => e.kind === "exited"), false);
  await handle.stop();
  await drained;
});

test("the connection ending is an exit the supervisor can evict on", async () => {
  const server = new FakeServer(defaultReplies());
  const { events, drained } = await launch(server);
  await settle();
  server.end();
  await drained;
  const exited = events.at(-1);
  assert.equal(exited?.kind, "exited");
  // A thread we learned the id of can be picked up by the next daemon; one that never bound
  // has nothing to continue.
  assert.equal(exited?.kind === "exited" && exited.resumable, true);
});

test("a launch whose handshake fails throws and leaves no subprocess behind", async () => {
  const server = new FakeServer({});
  const spec = codexSdkSpec({ connect: async () => server });
  await assert.rejects(
    () =>
      spec.launch({
        cwd: "/work/repo",
        stateHome: "/tmp/mission-sdk-state",
        prompt: "go",
        model: null,
        effort: null,
        permissionMode: null,
        mcp: null,
        extraDirs: [],
        standingInstructions: "",
    standingInstructionsPrompt: "",
    resume: null,
      }),
    /no fake reply for initialize/,
  );
  // `SdkSpec.launch` rejects rather than degrades, and nothing durable exists yet - so the
  // only thing to unwind is the connection.
  assert.equal(server.closed, true);
});

test("stop interrupts a live turn before it closes the connection", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, drained } = await launch(server);
  await settle();
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();
  await handle.stop();
  await drained;
  assert.deepEqual(server.calls("turn/interrupt")[0]?.params, {
    threadId: THREAD.id,
    turnId: "turn-1",
  });
  assert.equal(server.closed, true);
});

test("the MCP descriptor becomes launch-scoped config, all three keys or none", async () => {
  const server = new FakeServer(defaultReplies());
  let args: readonly string[] = [];
  const spec = codexSdkSpec({
    connect: async (a) => {
      args = a;
      return server;
    },
  });
  const handle = await spec.launch({
    cwd: "/work/repo",
    stateHome: "/tmp/mission-sdk-state",
    prompt: "",
    model: null,
    effort: null,
    permissionMode: null,
    mcp: { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} },
    extraDirs: [],
    standingInstructions: "",
    standingInstructionsPrompt: "",
    resume: null,
  });
  // Rendered by `mission-mcp.ts`, not composed here: one descriptor, whichever launch
  // grammar the harness speaks.
  assert.deepEqual(args, [
    "-c", 'mcp_servers.mission-control.command="/usr/bin/node"',
    "-c", 'mcp_servers.mission-control.args=["/d/mcp.mjs"]',
    "-c", "mcp_servers.mission-control.env={}",
  ]);
  await handle.stop();
});

test("an SDK launch passes no otel config, so a managed Codex policy keeps routing telemetry", async () => {
  for (const mcp of [null, { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} }]) {
    const server = new FakeServer(defaultReplies());
    let args: readonly string[] = [];
    const spec = codexSdkSpec({
      connect: async (a) => {
        args = a;
        return server;
      },
    });
    const handle = await spec.launch({
      cwd: "/work/repo",
      stateHome: "/tmp/mission-sdk-state",
      prompt: "",
      model: null,
      effort: null,
      permissionMode: null,
      mcp,
      extraDirs: ["/work/other"],
      standingInstructions: "",
      standingInstructionsPrompt: "",
      resume: null,
    });
    // Config overrides beat managed config.toml regardless of the option spelling.
    const overrides = args.flatMap((arg, i) => {
      if (arg === "-c" || arg === "--config") return [args[i + 1] ?? ""];
      if (arg.startsWith("--config=")) return [arg.slice("--config=".length)];
      if (arg.startsWith("-c")) return [arg.slice(2)];
      return [];
    });
    assert.deepEqual(overrides.filter((value) => /^\s*otel\b/.test(value)), []);
    await handle.stop();
  }
});

test("the shipped app-server wrapper adds no config after the launch argument check", async (t) => {
  t.mock.method(executableLocator, "resolve", async () => ({
    id: "codex" as const, path: "/fake/bin/codex", source: "inherited-path" as const,
    sourceDetail: "test fixture", generation: 1, refreshedAt: new Date(0).toISOString(), env: {},
  }));
  const stopped = new Error("stop at spawn, without executing an agent");
  let argv: readonly string[] | undefined;
  const spawn = t.mock.method(childProcess, "spawn", (_executable: string, args: readonly string[]) => {
    argv = args;
    throw stopped;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });

  const args = ["-c", 'mcp_servers.mission-control.command="/usr/bin/node"'];
  await assert.rejects(() => defaultCodexSdkDeps.connect(args, "/work/repo", "/tmp/mission-sdk-state"),
    (error) => error === stopped);
  assert.deepEqual(argv, ["app-server", ...args]);
});

// ---- the pure projections, on their own ------------------------------------------------

test("an approval prompt leads with the reason and shows what is being run", () => {
  assert.equal(
    commandApprovalPrompt({
      kind: "command", threadId: "t", turnId: "u", itemId: "i", startedAtMs: 0, environmentId: "local",
      reason: "Allow me to create the file?", command: "printf yes > f", cwd: "/work/repo",
    }),
    "Allow me to create the file?\n\nprintf yes > f\nin /work/repo",
  );
  // A human shown only "Yes" / "No" has not been shown what they are approving, so there is
  // always a sentence even when the agent gave no reason.
  assert.equal(
    commandApprovalPrompt({
      kind: "command", threadId: "t", turnId: "u", itemId: "i", startedAtMs: 0, environmentId: null,
    }),
    "Codex wants to run a command.",
  );
});

test("a question with no options remains available for a custom answer", () => {
  const questions = userInputQuestions({
    threadId: "t", turnId: "u", itemId: "i", autoResolutionMs: null, isBlocking: true,
    questions: [
      { id: "a", header: "H", question: "Pick one", isOther: false, isSecret: false, options: [{ label: "x", description: "why x" }] },
      { id: "b", header: "", question: "Free text", isOther: true, isSecret: false, options: null },
    ],
  });
  assert.deepEqual(questions, [
    {
      question: "Pick one",
      header: "H",
      options: [{ number: 1, label: "x", detail: "why x" }],
    },
    {
      question: "Free text",
      options: [],
    },
  ]);
});

test("two questions sharing a text are refused rather than silently collapsed", async () => {
  // Inspector finding on #260. A question is identified by its TEXT the whole way up -
  // SessionRequestQuestion, /submit-options, and driverFormAnswer, which refuses a second
  // entry naming the same text. So two Codex questions with one text cannot be carried:
  // keeping either would leave the response answering one id twice and omitting the other,
  // and the agent blocked on an ask the human already believes they completed.
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  server.push({
    method: "item/tool/requestUserInput",
    id: 13,
    params: {
      threadId: THREAD.id,
      turnId: "turn-1",
      itemId: "dupes",
      autoResolutionMs: null,
      questions: [
        { id: "q-a", header: "First", question: "Which branch?", isOther: false, isSecret: false, options: [{ label: "main", description: "" }] },
        { id: "q-b", header: "Second", question: "Which branch?", isOther: false, isSecret: false, options: [{ label: "release", description: "" }] },
      ],
    },
  });
  await settle();
  // No card, and - the part that matters - no silence either: the turn ends with an error
  // Codex can read and re-ask differently.
  assert.equal(events.some((event) => event.kind === "request"), false);
  const refusal = server.responseTo(13);
  assert.equal((refusal?.error as { code: number })?.code, -32602);
  assert.match((refusal?.error as { message: string })?.message, /share the text "Which branch\?"/);
  await handle.stop();
  await drained;
});

test("a secret question is refused explicitly instead of rendered as ordinary text", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  server.push({
    method: "item/tool/requestUserInput",
    id: 12,
    params: {
      threadId: THREAD.id,
      turnId: "turn-1",
      itemId: "secret",
      autoResolutionMs: null,
      questions: [
        {
          id: "password",
          header: "Credential",
          question: "Enter the deployment password",
          isOther: true,
          isSecret: true,
          options: null,
        },
      ],
    },
  });
  await settle();
  assert.equal(events.some((event) => event.kind === "request"), false);
  const response = server.responseTo(12);
  assert.equal((response?.error as { code: number })?.code, -32602);
  assert.match(
    (response?.error as { message: string })?.message,
    /secret question "Enter the deployment password" cannot be shown safely/,
  );
  await handle.stop();
  await drained;
});

test("Codex frame EOF ends the session but closure evidence waits for child close", {timeout: 10_000}, async t => {
  const cwd = tempDir("codex-child-close-");
  // Node runs cwd/app-server with the same argv as the production transport. Keep
  // stdin open after closing stdout so the driver can observe EOF on a live process.
  writeFileSync(join(cwd, "app-server"), `
    const {createInterface} = require("node:readline");
    const {writeSync, closeSync} = require("node:fs");
    const replies = ${JSON.stringify(defaultReplies())};
    createInterface({input: process.stdin}).on("line", line => {
      const {id, method} = JSON.parse(line);
      if (method === "fixture/end-frames") closeSync(1);
      else if (id !== undefined) writeSync(1, JSON.stringify({jsonrpc: "2.0", id, result: replies[method]}) + "\\n");
    });
  `);
  const transport = spawnAppServer(process.execPath, [], cwd, {});
  t.after(() => transport.close());
  const {handle, events, drained} = await launch(transport, {cwd, prompt: ""});
  const proof = handle.runtimeClosed;
  assert.ok(proof);
  let closed = false;
  void proof.then(() => { closed = true; });
  transport.send({method: "fixture/end-frames"});
  await drained;
  assert.equal(events.at(-1)?.kind, "exited");
  process.kill(transport.pid!, 0);
  assert.equal(closed, false);
  await transport.close();
  await proof;
  assert.equal(closed, true);
});

test("a subprocess spawn error rejects launch with its diagnostic", async () => {
  const missing = `${process.cwd()}/missing-codex-app-server-binary`;
  const spec = codexSdkSpec({
    connect: async (args, cwd) => spawnAppServer(missing, args, cwd, process.env),
  });
  await assert.rejects(
    () =>
      spec.launch({
        cwd: process.cwd(),
        stateHome: "/tmp/mission-sdk-state",
        prompt: "do the thing",
        model: null,
        effort: null,
        permissionMode: null,
        mcp: null,
        extraDirs: [],
        standingInstructions: "",
    standingInstructionsPrompt: "",
    resume: null,
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /ENOENT/);
      assert.match(err.message, /missing-codex-app-server-binary/);
      return true;
    },
  );
});

test("a tracked app-server reports the executable when its interpreter is missing", async () => {
  const cwd = tempDir("codex-invalid-interpreter-");
  const executable = join(cwd, "codex");
  writeFileSync(executable, "#!/missing-codex-interpreter\n", {mode: 0o755});
  const transport = spawnAppServer(executable, [], cwd, process.env, {driverInstance: "fixture", record: () => () => {}});
  await assert.rejects(() => launch(transport, {cwd}),
    (error: Error) => error.message.includes(executable) && error.message.includes("interpreter not found"));
  await transport.runtimeClosed;
});

test("a rejected tracked launch reports its exit diagnostic when initialize loses the input pipe", {timeout: 10_000}, async t => {
  const cwd = tempDir("codex-closed-input-");
  const executable = join(cwd, "codex");
  writeFileSync(executable, '#!/bin/sh\nexec 0<&-\n: > ready\nwhile [ ! -f finish ]; do sleep 0.01; done\nexit 127\n', {mode: 0o755});
  const transport = spawnAppServer(executable, [], cwd, process.env, {driverInstance: "fixture", record: () => () => {}});
  const finish = () => writeFileSync(join(cwd, "finish"), "");
  t.after(async () => { finish(); await transport.close(); });
  while (!existsSync(join(cwd, "ready"))) await settle();
  const rejected = assert.rejects(() => launch(transport, {cwd}),
    (error: Error) => error.message.includes(executable) && error.message.includes("interpreter not found"));
  finish();
  await rejected;
  await transport.runtimeClosed;
});

test("JSONL framing preserves a UTF-8 code point split across chunks", async () => {
  const encoded = Buffer.from('{"text":"café"}\n');
  const split = encoded.indexOf(0xc3) + 1;
  const frames: unknown[] = [];
  for await (const frame of readFrames(
    { stdout: Readable.from([encoded.subarray(0, split), encoded.subarray(split)]) },
    { error: null },
  )) {
    frames.push(frame);
  }
  assert.deepEqual(frames, [{ text: "café" }]);
});

async function framesOf(chunks: Iterable<Buffer> | AsyncIterable<Buffer>, maxFrameChars?: number): Promise<unknown[]> {
  const frames: unknown[] = [];
  for await (const frame of readFrames({ stdout: Readable.from(chunks) }, { error: null }, maxFrameChars)) {
    frames.push(frame);
  }
  return frames;
}

test("JSONL framing reassembles frames however the bytes are chunked", async () => {
  const stream = [
    '{"id":1}\n{"id":2}\n',
    "\n   \n",
    "not json at all\n",
    '{"id":3,"pad":"',
    "x".repeat(40),
    "y".repeat(40),
    '"}',
    "\n",
    '{"id":4}\r\n',
    '{"id":5,"unfinished":',
  ].join("");
  const whole = Buffer.from(stream);
  const expected = [{ id: 1 }, { id: 2 }, { id: 3, pad: `${"x".repeat(40)}${"y".repeat(40)}` }, { id: 4 }];
  // The same bytes cut into every chunk size from one byte up, so a boundary lands on every
  // position: inside a frame, on a newline, and just after one.
  for (const size of [1, 2, 3, 7, 16, 64, whole.length]) {
    const chunks: Buffer[] = [];
    for (let at = 0; at < whole.length; at += size) chunks.push(whole.subarray(at, at + size));
    assert.deepEqual(await framesOf(chunks), expected, `chunk size ${size}`);
  }
});

test("JSONL framing holds a frame of exactly the ceiling and refuses one char past it", async () => {
  const frameOf = (chars: number): string => `{"r":"${"x".repeat(chars - 8)}"}`;
  const limit = 4 * 1024 * 1024;
  const exact = frameOf(limit);
  assert.equal(exact.length, limit);
  const accepted = await framesOf([Buffer.from(`${exact}\n`)], limit);
  assert.equal((accepted[0] as { r: string }).r.length, limit - 8);

  await assert.rejects(framesOf([Buffer.from(`${frameOf(limit + 1)}\n`)], limit), /longer than 4 MiB/);
});

test("JSONL framing names an oversized frame instead of surfacing the engine's string error", async () => {
  const limit = 4 * 1024 * 1024;
  const huge = Buffer.alloc(64 * 1024, "x");
  const delivered: unknown[] = [];
  async function* stream(): AsyncGenerator<Buffer> {
    yield Buffer.from('{"id":"before"}\n{"r":"');
    for (let sent = 0; sent <= limit; sent += huge.length) yield huge;
    yield Buffer.from('"}\n{"id":"after"}\n');
  }
  await assert.rejects(
    async () => {
      for await (const frame of readFrames({ stdout: Readable.from(stream()) }, { error: null }, limit)) {
        delivered.push(frame);
      }
    },
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(!(err instanceof RangeError), "the engine's own RangeError must not be what the operator reads");
      assert.doesNotMatch(err.message, /Invalid string length/);
      assert.match(err.message, /longer than 4 MiB/);
      assert.match(err.message, /history/);
      return true;
    },
  );
  assert.deepEqual(delivered, [{ id: "before" }], "frames that finished before the oversized one are still delivered");
});

test("JSONL framing reads one very large frame in linear time", async () => {
  // Searching the whole unfinished line again for every chunk is quadratic in the frame: this
  // one took about 3.5 seconds that way and takes about 50 ms now. The bound is 30x the
  // current cost so a slow runner does not flake it, and under the quadratic cost even on a
  // fast one, so the regression cannot pass it. A functional test cannot see this: the
  // quadratic reader returns the same frames, only later.
  const chunk = Buffer.alloc(64 * 1024, "x");
  const chunks = 1024;
  async function* stream(): AsyncGenerator<Buffer> {
    yield Buffer.from('{"r":"');
    for (let at = 0; at < chunks; at++) yield chunk;
    yield Buffer.from('"}\n');
  }
  const startedAt = performance.now();
  const frames = await framesOf(stream());
  const elapsedMs = performance.now() - startedAt;
  assert.equal(frames.length, 1);
  assert.equal((frames[0] as { r: string }).r.length, chunk.length * chunks);
  assert.ok(elapsedMs < 1500, `64 MiB frame took ${Math.round(elapsedMs)} ms`);
});

test("file change summaries name kinds and moved paths without patch text", () => {
  const summary = fileChangeSummary([
    {
      path: "src/old.ts",
      kind: { type: "update", move_path: "src/new.ts" },
      diff: "do not include this",
    },
  ]);
  assert.equal(summary, "update src/old.ts -> src/new.ts");
});

test("the activity line says what the session is doing, on one line", () => {
  assert.equal(
    itemActivity({ type: "commandExecution", id: "c", pluginId: null, scriptPath: null, command: "npm test\n  --watch", cwd: "/", processId: null, source: "agent", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null }),
    "npm test --watch",
  );
  assert.equal(
    itemActivity({ type: "agentMessage", moderation: null, id: "m", text: "\nI'll run that.\nThen report.", phase: null, memoryCitation: null, delivery: null, questions: null }),
    "I'll run that.",
  );
  assert.equal(itemActivity({ type: "reasoning", id: "r", summary: [], content: [] }), "Thinking");
  assert.equal(itemActivity({ type: "userMessage", id: "u", clientId: null, content: [] }), null);
});

test("an image rides as a local path, and the text follows it", () => {
  // The app-server runs on this machine under this daemon, so there is nothing to base64.
  assert.deepEqual(turnInput({ text: "what is wrong here?", images: [{ path: "/state/up/1.png", mediaType: "image/png" }] }), [
    { type: "localImage", path: "/state/up/1.png" },
    { type: "text", text: "what is wrong here?", text_elements: [] },
  ]);
});

test("every turn Codex fails as larger than the context window ends with a plain context_overflow, on turn/completed or on its error frame alone", async () => {
  const server = new FakeServer(defaultReplies());
  const { events } = await launch(server);
  await settle();
  const ranOut = "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.";
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-1" } });
  server.notify("turn/completed", {
    threadId: THREAD.id,
    turn: { id: "turn-1", status: "failed", error: { message: ranOut, codexErrorInfo: "contextWindowExceeded", additionalDetails: null } },
  });
  // The second refusal arrives as an error frame on a turn that then closes without its own error.
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-2" } });
  server.notify("error", {
    threadId: THREAD.id, turnId: "turn-2", willRetry: false,
    error: { message: ranOut, codexErrorInfo: "contextWindowExceeded", additionalDetails: null },
  });
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-2", status: "failed", error: null } });
  await settle();
  const done = events.filter((e) => e.kind === "turn_done");
  assert.equal(done.length, 2);
  for (const event of done) {
    assert.ok(event.kind === "turn_done" && event.failure?.kind === "context_overflow", JSON.stringify(event));
    assert.match(event.failure.message, /^This turn stopped: it is larger than .*context window\. Compact the conversation or start a new one\./);
    assert.doesNotMatch(event.failure.message, /ran out of room/);
  }
});

test("a turn Codex failed at capacity reports the failure on turn_done; another failure ends it as failed, never capacity", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  const capacity = "Selected model is at capacity. Please try a different model.";

  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-1" } });
  server.notify("turn/completed", {
    threadId: THREAD.id,
    turn: { id: "turn-1", status: "failed", error: { message: capacity, codexErrorInfo: "serverOverloaded", additionalDetails: null } },
  });
  // A failure Codex will retry itself, then an interrupted turn: neither owes a retry here.
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-2" } });
  server.notify("error", {
    threadId: THREAD.id,
    turnId: "turn-2",
    willRetry: true,
    error: { message: capacity, codexErrorInfo: "serverOverloaded", additionalDetails: null },
  });
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-2", status: "interrupted", error: null } });
  // The backstop path: the `error` frame alone carries the failure when the turn closes idle.
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-3" } });
  server.notify("thread/status/changed", { threadId: THREAD.id, status: { type: "active", activeFlags: [] } });
  server.notify("error", {
    threadId: THREAD.id,
    turnId: "turn-3",
    willRetry: false,
    error: { message: capacity, codexErrorInfo: "serverOverloaded", additionalDetails: null },
  });
  server.notify("thread/status/changed", { threadId: THREAD.id, status: { type: "idle" } });
  // A turn that failed for another reason owes no retry: only capacity is retried.
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-4" } });
  server.notify("turn/completed", {
    threadId: THREAD.id,
    turn: { id: "turn-4", status: "failed", error: { message: "Your access token could not be refreshed.", codexErrorInfo: "unauthorized", additionalDetails: null } },
  });
  // An earlier capacity notice does not outlive a final error that says something else...
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-5" } });
  server.notify("error", {
    threadId: THREAD.id,
    turnId: "turn-5",
    willRetry: false,
    error: { message: capacity, codexErrorInfo: "serverOverloaded", additionalDetails: null },
  });
  server.notify("turn/completed", {
    threadId: THREAD.id,
    turn: { id: "turn-5", status: "failed", error: { message: "Bad request.", codexErrorInfo: "badRequest", additionalDetails: null } },
  });
  // A failure with no message is not capacity unless Codex's own code says so.
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-7" } });
  server.notify("turn/completed", {
    threadId: THREAD.id,
    turn: { id: "turn-7", status: "failed", error: { message: "", codexErrorInfo: "internalServerError", additionalDetails: null } },
  });
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-8" } });
  server.notify("turn/completed", {
    threadId: THREAD.id,
    turn: { id: "turn-8", status: "failed", error: { message: "", codexErrorInfo: "serverOverloaded", additionalDetails: null } },
  });
  // ...but fills in for a failed turn that completed without a final error.
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-6" } });
  server.notify("error", {
    threadId: THREAD.id,
    turnId: "turn-6",
    willRetry: false,
    error: { message: capacity, codexErrorInfo: "serverOverloaded", additionalDetails: null },
  });
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-6", status: "failed", error: null } });
  await settle();

  const done = events.filter((e) => e.kind === "turn_done");
  assert.deepEqual(
    done.map((e) => e.kind === "turn_done" ? e.failure ?? null : null),
    [
      { kind: "capacity", message: capacity },
      null,
      { kind: "capacity", message: capacity },
      // Failed for another reason: unsuccessful, so a turn notice and an overflow pause stand,
      // but nothing a capacity retry answers.
      { kind: "failed", message: "Your access token could not be refreshed." },
      { kind: "failed", message: "Bad request." },
      { kind: "failed", message: "Codex ended the turn with an error." },
      { kind: "capacity", message: "Selected model is at capacity." },
      { kind: "capacity", message: capacity },
    ],
  );
  await handle.stop();
  await drained;
});

function collabFrame(id: string, children: string[], patch: Record<string, unknown> = {}) {
  return {
    threadId: THREAD.id, turnId: "turn-1",
    item: { type: "collabAgentToolCall", id, tool: "spawnAgent", status: "completed",
      senderThreadId: THREAD.id, receiverThreadIds: children, prompt: "Map the ledger",
      agentsStates: {}, ...patch },
  };
}

const latestSubagents = (events: SdkEvent[]) => events.filter((e) => e.kind === "subagents").at(-1)?.subagents;

test("Codex background children survive parent completion, hide for overlapping waits, and retain source detail", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  server.notify("item/completed", collabFrame("spawn", ["child-a", "child-b"]));
  server.notify("thread/started", { thread: { id: "child-a", parentThreadId: THREAD.id, agentRole: "explorer", preview: "Map the ledger" } });
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1", status: "completed" } });
  await settle();
  assert.equal(latestSubagents(events)?.agents.length, 2);
  assert.equal(latestSubagents(events)?.agents[0]?.type, "explorer");
  assert.equal(latestSubagents(events)?.agents[0]?.description, "Map the ledger");
  for (const key of ["tokens", "toolUses", "lastTool", "launchTurnId"] as const) {
    assert.equal(latestSubagents(events)?.agents[0]?.[key], null);
  }
  const startedAt = latestSubagents(events)!.agents[0]!.startedAt;
  for (const id of ["wait-1", "wait-2"]) {
    server.notify("item/started", collabFrame(id, ["child-a"], { tool: "wait", status: "inProgress" }));
  }
  await settle();
  assert.deepEqual(latestSubagents(events)?.agents.map((a) => a.id), ["child-b"]);
  server.notify("item/completed", collabFrame("wait-1", ["child-a"], { tool: "wait" }));
  await settle();
  assert.equal(latestSubagents(events)?.agents.length, 1, "the other wait still hides its child");
  server.notify("item/completed", collabFrame("wait-2", ["child-a"], { tool: "wait" }));
  await settle();
  assert.equal(latestSubagents(events)?.agents[0]?.startedAt, startedAt);
  assert.equal(latestSubagents(events)?.agents.length, 2);
  await handle.stop(); await drained;
});

test("Codex source endings map honestly, repeated completions stay folded, and resume starts a new clock", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  const states = { done: "completed", failed: "errored", interrupted: "interrupted", closed: "shutdown", missing: "notFound" };
  server.notify("item/completed", collabFrame("spawn", Object.keys(states)));
  for (const [id, status] of Object.entries(states)) {
    server.notify("item/completed", collabFrame(`state-${id}`, [id], { tool: "listAgents", agentsStates: { [id]: { status, message: `${id} result` } } }));
  }
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1", status: "completed" } });
  await settle();
  assert.deepEqual(Object.fromEntries(latestSubagents(events)!.agents.map((a) => [a.id, a.state])), {
    done: "completed", failed: "failed", interrupted: "stopped", closed: "stopped", missing: "running",
  });
  assert.equal(latestSubagents(events)!.agents.find((a) => a.id === "done")!.summary, "done result");
  const oldStart = latestSubagents(events)!.agents.find((a) => a.id === "done")!.startedAt;
  await handle.sendIfIdle({ text: "continue" });
  await settle();
  assert.equal(latestSubagents(events)?.finishedFolded, 4);
  server.notify("item/completed", collabFrame("repeat", ["done"], { tool: "wait", agentsStates: { done: { status: "completed", message: "done result" } } }));
  await settle();
  assert.deepEqual(latestSubagents(events)?.agents.map((a) => a.id), ["missing"]);
  server.notify("item/completed", collabFrame("resume", ["done"], { tool: "resumeAgent", agentsStates: { done: { status: "running", message: null } } }));
  await settle();
  assert.ok(latestSubagents(events)!.agents.find((a) => a.id === "done")!.startedAt > oldStart);
  assert.equal(latestSubagents(events)!.agents.find((a) => a.id === "done")!.endedAt, null);
  const resumed = latestSubagents(events)!;
  assert.deepEqual({
    summary: resumed.agents.find((a) => a.id === "done")!.summary,
    finishedFolded: resumed.finishedFolded,
  }, { summary: null, finishedFolded: 3 }, "a resumed child no longer contributes its previous result or finished count");
  server.notify("item/completed", collabFrame("resume-again", ["done"], { tool: "resumeAgent", agentsStates: { done: { status: "running", message: null } } }));
  await settle();
  assert.equal(latestSubagents(events)?.finishedFolded, 3, "repeated running status must not decrement again");
  await handle.stop(); await drained;
});

test("Codex summaries ignore foreign and retired trees and clear with context", async () => {
  let starts = 0;
  const server = new FakeServer(defaultReplies({ "thread/start": () => threadResponse(starts++ ? SECOND_THREAD : THREAD) }));
  const { handle, events, drained } = await launch(server);
  server.notify("thread/started", { thread: { id: "foreign-child", parentThreadId: "foreign-root" } });
  server.notify("thread/started", { thread: { id: "own-child", parentThreadId: THREAD.id, agentNickname: "Scout", preview: "Scout files" } });
  await settle();
  assert.deepEqual(latestSubagents(events)?.agents.map((a) => a.id), ["own-child"]);
  await handle.clearContext!();
  await settle();
  assert.equal(latestSubagents(events), null);
  server.notify("thread/started", { thread: { id: "late-child", parentThreadId: THREAD.id } });
  server.notify("item/completed", collabFrame("late-spawn", ["late-spawn-child"]));
  await settle();
  assert.equal(latestSubagents(events), null);
  await handle.stop(); await drained;
});

test("Codex activity items and interrupted waits project without rearming an idle parent", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  const activity = (kind: string) => ({ threadId: THREAD.id, turnId: "turn-1", item: {
    type: "subAgentActivity", id: `activity-${kind}`, kind, agentThreadId: "child", agentPath: "/scout",
  } });
  server.notify("item/started", activity("started"));
  server.notify("item/started", collabFrame("wait", ["child"], { tool: "wait", status: "inProgress" }));
  await settle();
  assert.equal(latestSubagents(events), null);
  server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1", status: "interrupted" } });
  await settle();
  assert.equal(latestSubagents(events)?.agents[0]?.state, "running");
  const boundary = events.length;
  server.notify("item/completed", activity("interrupted"));
  await settle();
  assert.equal(latestSubagents(events)?.agents[0]?.state, "stopped");
  assert.equal(events.slice(boundary).some((e) => e.kind === "state" && e.state === "working"), false);
  // An unsolicited parent turn is not an accepted operator send.
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "auto-turn", status: "inProgress" } });
  await settle();
  assert.equal(latestSubagents(events)?.agents[0]?.state, "stopped");
  await handle.send({ text: "continue" });
  await settle();
  assert.equal(latestSubagents(events), null);
  await handle.stop(); await drained;
});

test("Codex summary caps the wire at twelve, keeps running first, and folds overflow completions", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  const ids = Array.from({ length: 14 }, (_, i) => `child-${i}`);
  server.notify("item/completed", collabFrame("spawn", ids));
  await settle();
  assert.equal(latestSubagents(events)?.agents.length, 12);
  server.notify("item/completed", collabFrame("done", [ids[0]!], { tool: "wait", agentsStates: { [ids[0]!]: { status: "completed", message: null } } }));
  await settle();
  assert.equal(latestSubagents(events)?.agents.length, 12);
  assert.ok(latestSubagents(events)?.agents.every((a) => a.state === "running"));
  assert.equal(latestSubagents(events)?.finishedFolded, 1);
  await handle.stop(); await drained;
});

test("Codex refuses to fold on a rejected send or a busy sendIfIdle", async () => {
  const server = new FakeServer(defaultReplies({ "turn/steer": undefined }));
  const { handle, events, drained } = await launch(server);
  server.notify("item/completed", collabFrame("spawn", ["child"]));
  server.notify("item/completed", collabFrame("done", ["child"], { tool: "wait", agentsStates: { child: { status: "completed", message: null } } }));
  await settle();
  assert.equal(await handle.sendIfIdle({ text: "busy" }), null);
  await assert.rejects(handle.send({ text: "refused" }), /no fake reply/);
  await settle();
  assert.equal(latestSubagents(events)?.agents[0]?.state, "completed");
  assert.equal(latestSubagents(events)?.finishedFolded, 0);
  await handle.stop(); await drained;
});

for (const delivery of ["send", "sendIfIdle"] as const) {
  test(`Codex ${delivery} preserves completed children when an idle turn/start is rejected`, async (t) => {
    const replies: Record<string, unknown> = defaultReplies();
    const server = new FakeServer(replies);
    const { handle, events, drained } = await launch(server);
    t.after(async () => { await handle.stop(); await drained; });
    server.notify("item/completed", collabFrame("spawn", ["done", "running"]));
    server.notify("item/completed", collabFrame("done", ["done"], {
      tool: "wait", agentsStates: { done: { status: "completed", message: "child result" } },
    }));
    server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1", status: "completed" } });
    await settle();
    const before = latestSubagents(events)!;
    assert.equal(before.agents.find((agent) => agent.id === "done")?.state, "completed");
    assert.equal(before.finishedFolded, 0);

    // Reject the next start after launch succeeded and the parent returned to idle.
    replies["turn/start"] = undefined;
    await assert.rejects(handle[delivery]({ text: "refused" }), /no fake reply for turn\/start/);
    await settle();
    assert.equal(server.calls("turn/start").length, 2, "the idle send reached turn/start");
    assert.equal(server.calls("turn/steer").length, 0);
    const after = latestSubagents(events)!;
    assert.equal(after.agents.find((agent) => agent.id === "done")?.summary, "child result");
    assert.equal(after.finishedFolded, 0, "a rejected start cannot fold a completed child");
    assert.deepEqual(after, before);
  });
}

test("Codex bounds retained child identities and outstanding waits independently of the wire cap", () => {
  const children = new CodexSubagents();
  for (let i = 0; i < 514; i++) {
    children.observe("thread/started", { thread: { id: `child-${i}` } }, () => true, i);
  }
  assert.equal(children.summary()?.agents[0]?.id, "child-2", "oldest bookkeeping is forgotten past 512");
  assert.equal(children.summary()?.agents.length, 12);

  const waits = new CodexSubagents();
  waits.observe("thread/started", { thread: { id: "child" } }, () => true, 1);
  for (let i = 0; i < 513; i++) {
    waits.observe("item/started", collabFrame(`wait-${i}`, ["child"], { tool: "wait", status: "inProgress" }), () => true, 2);
  }
  assert.equal(waits.summary(), null);
  for (let i = 1; i < 513; i++) {
    waits.observe("item/completed", collabFrame(`wait-${i}`, ["child"], { tool: "wait" }), () => true, 3);
  }
  assert.equal(waits.summary()?.agents[0]?.id, "child", "the oldest wait was evicted, not retained forever");
});

test("Codex preserves a completion arriving during a send acknowledgement for the operator to see", async () => {
  const server = new FakeServer(defaultReplies({ "turn/steer": NO_REPLY }));
  const { handle, events, drained } = await launch(server);
  server.notify("item/completed", collabFrame("spawn", ["child"]));
  await settle();
  const send = handle.send({ text: "keep going" });
  server.notify("item/completed", collabFrame("done", ["child"], { tool: "wait", agentsStates: { child: { status: "completed", message: null } } }));
  await settle();
  server.push({ id: server.calls("turn/steer").at(-1)!.id, result: {} });
  await send;
  await settle();
  assert.equal(latestSubagents(events)?.agents[0]?.state, "completed");
  assert.equal(latestSubagents(events)?.finishedFolded, 0);
  await handle.stop(); await drained;
});

for (const delivery of ["steer", "start", "sendIfIdle"] as const) {
  test(`Codex preserves a restarted child's new completion during ${delivery} acknowledgement`, async (t) => {
    let starts = 0;
    const server = new FakeServer(defaultReplies({
      "turn/start": () => ++starts === 1 ? { turn: { id: "turn-1", status: "inProgress" } } : NO_REPLY,
      "turn/steer": NO_REPLY,
    }));
    const { handle, events, drained } = await launch(server);
    t.after(async () => { await handle.stop(); await drained; });
    const report = (id: string, status: string, message: string | null) => server.notify("item/completed",
      collabFrame(`report-${id}-${status}`, [id], { tool: "resumeAgent", agentsStates: { [id]: { status, message } } }));
    server.notify("item/completed", collabFrame("spawn", ["restarted", "stable", "running"]));
    report("restarted", "completed", "old result");
    report("stable", "completed", "stable result");
    if (delivery !== "steer") {
      server.notify("turn/completed", { threadId: THREAD.id, turn: { id: "turn-1", status: "completed" } });
    }
    await settle();

    const send = delivery === "sendIfIdle" ? handle.sendIfIdle({ text: "continue" }) : handle.send({ text: "continue" });
    report("restarted", "running", null);
    report("restarted", "completed", "new result");
    report("stable", "completed", "stable result"); // A repeated report still belongs to the snapshotted run.
    await settle();
    const method = delivery === "steer" ? "turn/steer" : "turn/start";
    server.push({ id: server.calls(method).at(-1)!.id, result: delivery === "steer"
      ? { turnId: "turn-1" } : { turn: { id: "turn-2", status: "inProgress" } } });
    await send;
    await settle();
    const summary = latestSubagents(events)!;
    assert.equal(summary.agents.find((a) => a.id === "restarted")?.summary, "new result");
    assert.equal(summary.agents.some((a) => a.id === "stable"), false);
    assert.equal(summary.finishedFolded, 1, "only the unchanged completion folds");

    const next = handle.send({ text: "reviewed the new result" });
    await settle();
    server.push({ id: server.calls("turn/steer").at(-1)!.id, result: {} });
    await next;
    await settle();
    assert.deepEqual(latestSubagents(events)?.agents.map((a) => a.id), ["running"]);
    assert.equal(latestSubagents(events)?.finishedFolded, 2, "the new completion folds on the following send");
  });
}

test("Codex fold snapshots distinguish runs with identical clocks and identities reused after clear", () => {
  for (const clear of [false, true]) {
    const children = new CodexSubagents();
    const report = (status: string, message: string | null) => children.observe("item/completed",
      collabFrame(`report-${status}`, ["child"], { tool: "resumeAgent", agentsStates: { child: { status, message } } }),
      () => true, 1);
    report("completed", "old result");
    const beforeSend = children.finishedRuns();
    if (clear) children.clear();
    report("running", null);
    report("completed", "new result");
    children.fold(beforeSend);
    assert.equal(children.summary()?.agents[0]?.summary, "new result");
    children.fold(children.finishedRuns());
    assert.equal(children.summary(), null, "the following send folds the new result");
  }
});

test("a resumed Codex identity whose folded count was cleared cannot subtract another child's finish", () => {
  const children = new CodexSubagents();
  const report = (id: string, status: string, message: string | null = null) => {
    children.observe("item/completed", collabFrame(`report-${id}`, [id], {
      tool: "resumeAgent", agentsStates: { [id]: { status, message } },
    }), () => true, 1);
  };
  report("old", "completed", "old result");
  children.fold(children.finishedRuns());
  assert.equal(children.summary(), null, "folding the last finished child clears the count");
  report("running", "running");
  report("recent", "completed", "recent result");
  children.fold(children.finishedRuns());
  assert.equal(children.summary()?.finishedFolded, 1);
  report("old", "running");
  assert.equal(children.summary()?.finishedFolded, 1, "only the recent child's finish is still counted");
  assert.equal(children.summary()?.agents.find((a) => a.id === "old")?.summary, null);
  report("recent", "running", "new run detail");
  assert.equal(children.summary()?.finishedFolded, 0);
  assert.equal(children.summary()?.agents.find((a) => a.id === "recent")?.summary, "new run detail");
});

for (const removal of ["cap eviction", "ownership pruning"] as const) {
  test(`Codex ${removal} removes only the forgotten child's folded contribution`, () => {
    const children = new CodexSubagents();
    const report = (id: string, status: string) => children.observe("item/completed",
      collabFrame(`report-${id}`, [id], { tool: "resumeAgent", agentsStates: { [id]: { status, message: null } } }),
      () => true, 1);
    report("forgotten", "completed");
    report("retained", "completed");
    report("running", "running");
    children.fold(children.finishedRuns());
    assert.equal(children.summary()?.finishedFolded, 2);

    if (removal === "cap eviction") {
      for (let i = 0; i < 510; i++) report(`extra-${i}`, "running");
    } else {
      children.observe("unrelated", {}, (id) => id !== "forgotten", 2);
    }
    assert.equal(children.summary()?.finishedFolded, 1, "the retained child's finish still counts");
    // Drop cap-test filler so the returning child's row fits inside the wire limit.
    children.observe("unrelated", {}, (id) => id === "retained" || id === "running", 3);
    report("forgotten", "running");
    const summary = children.summary()!;
    assert.equal(summary.agents.find((a) => a.id === "forgotten")?.state, "running");
    assert.equal(summary.finishedFolded, 1, "the returning child is not counted as both running and finished");
  });
}

test("two accepted operator steers have distinct request IDs but share the native final's turn", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, drained } = await launch(server);
  await settle();
  server.notify("turn/started", { threadId: THREAD.id, turn: { id: "turn-1" } });
  await settle();
  try {
    assert.equal(await handle.send({ text: "Fix CI", clientMessageId: "work-request" }), "steered");
    assert.equal(await handle.send({ text: "Did CI pass?", clientMessageId: "question-request" }), "steered");
    const deliveries = server.calls("turn/steer").map(call => call.params as Record<string, unknown>);
    assert.deepEqual(deliveries.map(call => [call.expectedTurnId, call.clientUserMessageId]), [
      ["turn-1", "work-request"], ["turn-1", "question-request"],
    ]);
    // The app-server final identifies a thread, turn and assistant item. Neither steer owns
    // that final on those keys alone. The written receipt is a separate protocol choice.
    const final = { threadId: THREAD.id, turnId: "turn-1",
      item: { type: "agentMessage", id: "answer-item", phase: "final_answer", text: "CI passed." } };
    server.notify("item/completed", final);
    await settle();
    assert.equal(deliveries.filter(call => call.threadId === final.threadId && call.expectedTurnId === final.turnId).length, 2);
  } finally {
    await handle.stop();
    await drained;
  }
});

// Session-scoped skills (`HARNESS_CAPABILITIES.codex.sessionSkills.delivery.sdk`): the session's
// private skill folder is one more skill root of its own app-server, added after `initialize`
// and before a thread opens, so turn one already sees the skills.
for (const resume of [null, THREAD.id] as const) {
  const opens = resume ? "thread/resume" : "thread/start";
  test(`a session skill folder is added as a skill root after initialize and before ${opens}`, async () => {
    const server = new FakeServer(defaultReplies({ "skills/extraRoots/set": {} }));
    const root = "/state/session-skills/codex-sdk-1/codex/skills";
    const { handle, drained } = await launch(server, { sessionSkillsDir: root, resume, prompt: resume ? "" : "do the thing" });
    const order = server.sent.map((frame) => frame.method).filter((method) =>
      method === "initialize" || method === "skills/extraRoots/set" || method === opens);
    assert.deepEqual(order, ["initialize", "skills/extraRoots/set", opens]);
    assert.deepEqual(server.calls("skills/extraRoots/set")[0]?.params, { extraRoots: [root] });
    await handle.stop();
    await drained;
  });
}

test("a launch without a session skill folder adds no skill root", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, drained } = await launch(server, { sessionSkillsDir: null });
  assert.equal(server.calls("skills/extraRoots/set").length, 0);
  assert.equal(server.calls("thread/start").length, 1);
  await handle.stop();
  await drained;
});

test("an app-server that refuses the skill root reports it, then starts the session without it", async (t) => {
  const warned: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warned.push(args); });
  const refused: string[] = [];
  // No reply for the method: the fake answers "method not found", as an older app-server would.
  const server = new FakeServer(defaultReplies());
  const { handle, drained } = await launch(server, {
    sessionSkillsDir: "/state/session-skills/x/codex/skills",
    sessionSkillsRefused: (reason) => {
      // Reported before any thread opens, so the caller can withdraw the folder first.
      assert.equal(server.calls("thread/start").length, 0);
      refused.push(reason);
    },
  });
  assert.equal(server.calls("skills/extraRoots/set").length, 1);
  assert.equal(refused.length, 1);
  assert.match(refused[0]!, /did not accept the session skill folder \/state\/session-skills\/x\/codex\/skills/);
  assert.equal(server.calls("thread/start").length, 1);
  assert.equal(server.calls("turn/start").length, 1);
  assert.match(String(warned[0]?.[0] ?? ""), /did not accept the session skill folder/);
  await handle.stop();
  await drained;
});

test("a refused skill root ends the launch when the caller says the session needs it", async (t) => {
  t.mock.method(console, "warn", () => {});
  const server = new FakeServer(defaultReplies());
  await assert.rejects(launch(server, {
    sessionSkillsDir: "/state/session-skills/x/codex/skills",
    sessionSkillsRefused: () => { throw new Error("requires the planner skill"); },
  }), /requires the planner skill/);
  assert.equal(server.calls("thread/start").length, 0);
  assert.equal(server.calls("turn/start").length, 0);
});

test("an accepted skill root is never reported as refused", async () => {
  const server = new FakeServer(defaultReplies({ "skills/extraRoots/set": {} }));
  let refused = 0;
  const { handle, drained } = await launch(server, {
    sessionSkillsDir: "/state/session-skills/x/codex/skills",
    sessionSkillsRefused: () => { refused += 1; },
  });
  assert.equal(refused, 0);
  await handle.stop();
  await drained;
});

// ---- a system resident on its fallback (Phase 5 of `docs/plans/copilot/`) ----

/** A thread response reporting `sandbox` exactly as given. */
function threadWithSandbox(sandbox: unknown) {
  return { ...threadResponse(THREAD), approvalPolicy: "never", sandbox };
}

/** The effective configuration Codex reports once the sandbox flags applied, with `features` merged over it. */
function sandboxedConfig(features: Record<string, unknown> = {}, webSearch: unknown = "disabled") {
  const off = Object.fromEntries(CODEX_SYSTEM_SANDBOX_FEATURES_OFF.map((name) => [name, false]));
  return { config: { developer_instructions: null, features: { ...off, ...features }, web_search: webSearch }, origins: {} };
}

/** Replies for a system sandbox whose thread opens read-only with no network. */
function sandboxReplies(overrides: Record<string, unknown> = {}) {
  const readOnly = threadWithSandbox({ type: "readOnly", networkAccess: false });
  return defaultReplies({ "config/read": sandboxedConfig(), "thread/start": readOnly, "thread/resume": readOnly, ...overrides });
}

test("a system sandbox requires effective per-tool approvals and refuses disabled Mission tools", async () => {
  const { requireCodexInputTools } = await import("../src/server/harness/codex/input-config.ts");
  const systemTools = ["create_task", "request_input", "spoken_reply"];
  const tools = Object.fromEntries(systemTools.map(name => [name, { approval_mode: "approve" }]));
  const check = (server: object) => requireCodexInputTools(
    { config: { mcp_servers: { "mission-control": server } } }, "mission-control", { systemTools },
  );
  check({ tools, enabled_tools: systemTools });
  assert.throws(() => check({ default_tools_approval_mode: "approve" }), /create_task, request_input, spoken_reply/);
  assert.throws(() => check({ tools, disabled_tools: ["create_task"] }), /disables create_task/);
  assert.throws(() => check({ tools: { ...tools, spoken_reply: { approval_mode: "prompt" } } }), /per-tool approvals for spoken_reply/);
});

const restrictedCalls = ["create_task", "request_input", "spoken_reply"];
for (const [problem, refusal, approvals = restrictedCalls] of [
  ["a nonempty connector snapshot", /requires a Mission-only MCP snapshot/],
  ["an empty approval list", /approvals must be restricted to its Mission Control tools/, []],
  ["an approval outside the restricted calls", /approvals must be restricted to its Mission Control tools/, [...restrictedCalls, "request_plan_decisions"]],
  ["a missing effective approval", /did not apply Copilot's per-tool approvals for create_task/],
] as const) {
  test(`the Codex adapter refuses ${problem} before opening a system thread`, async t => {
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = tempDir("codex-operator-");
    t.after(() => {
      if (previous === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
    });
    const missing = problem === "a missing effective approval";
    const tools = Object.fromEntries(restrictedCalls.filter(tool => !missing || tool !== "create_task")
      .map(tool => [tool, { approval_mode: "approve" }]));
    const config = { ...sandboxedConfig().config, mcp_servers: { "mission-control": { tools } } };
    const server = new FakeServer(sandboxReplies({ "config/read": { config, origins: {} } }));
    await assert.rejects(launch(server, {
      systemSandbox: true,
      residentMcp: {
        nativeSources: "pinned", privateDir: tempDir("codex-restricted-"),
        names: problem === "a nonempty connector snapshot" ? ["external"] : [],
        preview: () => [], forStart: () => [], prepareStart: () => assert.fail("unexpected native launch"),
      },
      mcp: {
        serverName: "mission-control", command: process.execPath, args: ["mcp.mjs"],
        env: { [MISSION_MCP_ALLOWED_CALLS_ENV]: restrictedCalls.join(",") },
      },
      preapprovedMissionTools: approvals,
    }), refusal);
    assert.equal(server.calls("config/read").length, missing ? 1 : 0);
    assert.equal(server.calls("thread/start").length, 0);
    assert.equal(server.calls("thread/resume").length, 0);
  });
}

test("Copilot resume applies and verifies exactly its Mission tool approvals before reopening the existing thread", async t => {
  const { COPILOT_MISSION_MCP_TOOLS, copilotRequirementTools } = await import("../src/server/mission-mcp.ts");
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = tempDir("codex-operator-");
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  });
  const privateDir = tempDir("codex-resume-");
  const approvals = copilotRequirementTools();
  const options = {
    systemSandbox: true as const, resume: THREAD.id, prompt: "",
    residentMcp: {
      nativeSources: "pinned" as const, privateDir, names: [],
      preview: () => [], forStart: () => [], prepareStart: () => assert.fail("unexpected native launch"),
    },
    mcp: {
      serverName: "mission-control", command: process.execPath, args: ["mcp.mjs"],
      env: { [MISSION_MCP_ALLOWED_CALLS_ENV]: COPILOT_MISSION_MCP_TOOLS.join(",") },
    },
    preapprovedMissionTools: approvals,
  };
  const serverWithApprovals = (effective: readonly string[]) => {
    const tools = Object.fromEntries(effective.map(tool => [tool, { approval_mode: "approve" }]));
    const mcp_servers = { "mission-control": { required: true, tools } };
    return new FakeServer(sandboxReplies({
      "config/read": {
        config: { ...sandboxedConfig().config, mcp_servers }, origins: {},
        layers: [
          { name: { type: "user", file: join(privateDir, "codex-home/config.toml") }, config: {} },
          { name: { type: "sessionFlags" }, config: { mcp_servers } },
        ],
      },
    }));
  };

  // A sandbox or snapshot read alone must not let a missing tool approval through.
  const incomplete = serverWithApprovals(approvals.filter(tool => tool !== "create_task"));
  await assert.rejects(launch(incomplete, options), /per-tool approvals for create_task/);
  assert.equal(incomplete.calls("thread/resume").length, 0);
  assert.equal(incomplete.calls("thread/start").length, 0);

  const server = serverWithApprovals(approvals);
  const connections: string[][] = [];
  const { handle, events, drained } = await launch(server, options, connections);
  await handle.stop();
  await drained;
  assert.equal(connections.length, 1);
  const args = connections[0]!;
  assert.deepEqual(args.flatMap((arg, i) => arg.includes("approval_mode") ? [args[i - 1], arg] : []),
    approvals.flatMap(tool => ["-c", `mcp_servers.mission-control.tools.${tool}.approval_mode="approve"`]));
  const reads = server.calls("config/read");
  const resumes = server.calls("thread/resume");
  assert.equal(resumes.length, 1);
  assert.ok(reads.length > 0 && server.sent.indexOf(reads.at(-1)!) < server.sent.indexOf(resumes[0]!));
  assert.equal((resumes[0]!.params as { threadId: string }).threadId, THREAD.id);
  assert.equal(server.calls("thread/start").length, 0);
  assert.deepEqual(events.filter(event => event.kind === "bound").map(event => event.agentSessionId), [THREAD.id]);
});

test("a system sandbox refuses a weaker approval policy at launch and resume", async () => {
  for (const resume of [null, THREAD.id]) {
    const thread = { ...threadWithSandbox({ type: "readOnly", networkAccess: false }), approvalPolicy: "on-request" };
    const server = new FakeServer(sandboxReplies({ "thread/start": thread, "thread/resume": thread }));
    await assert.rejects(launch(server, { systemSandbox: true, resume }), /approval policy at never/);
    assert.equal(server.calls("turn/start").length, 0);
  }
});

test("a system sandbox launch opens a read-only thread with approvals never, and every turn re-asserts them", async () => {
  const server = new FakeServer(sandboxReplies());
  // A permission mode alongside it is ignored: the system resident's posture is fixed.
  const { handle, drained } = await launch(server, { systemSandbox: true, permissionMode: "fullAccess" });
  assert.deepEqual(server.calls("thread/start")[0]?.params, {
    cwd: "/work/repo",
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandbox: "read-only",
  });
  const turn = server.calls("turn/start")[0]?.params as Record<string, unknown>;
  assert.equal(turn.approvalPolicy, "never");
  // No permission mode reaches it, whatever its sandbox.
  await settle();
  await assert.rejects(() => handle.setPermissionMode!("readOnly"), /sandbox and approvals are fixed/);
  await handle.stop();
  await drained;
});

test("a system sandbox resume re-asserts the posture on the resumed thread", async () => {
  const server = new FakeServer(sandboxReplies());
  const { handle, drained } = await launch(server, { systemSandbox: true, resume: THREAD.id, prompt: "" });
  const resumed = server.calls("thread/resume")[0]?.params as Record<string, unknown>;
  assert.equal(resumed.sandbox, "read-only");
  assert.equal(resumed.approvalPolicy, "never");
  await handle.stop();
  await drained;
});

test("a system sandbox launch is refused when Codex reports any sandbox but read-only with no network", async () => {
  for (const [reported, words] of [
    [{ type: "readOnly", networkAccess: true }, /a read-only sandbox with network access/],
    [{ type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }, /the workspaceWrite sandbox/],
    [{ type: "dangerFullAccess" }, /the dangerFullAccess sandbox/],
    [null, /no sandbox/],
  ] as const) {
    const server = new FakeServer(sandboxReplies({ "thread/start": threadWithSandbox(reported) }));
    await assert.rejects(() => launch(server, { systemSandbox: true }), words);
    // Refused before turn one: nothing ran in the wrong sandbox.
    assert.equal(server.calls("turn/start").length, 0);
  }
});

test("a system sandbox launch switches off every tool that reaches outside the sandbox, and only a system sandbox does", async () => {
  const args: string[][] = [];
  const { handle, drained } = await launch(new FakeServer(sandboxReplies()), { systemSandbox: true }, args);
  const flags = args[0] ?? [];
  for (const name of ["apps", "plugins", "browser_use", "browser_use_external", "in_app_browser", "computer_use", "multi_agent"]) {
    assert.ok(flags.includes(`features.${name}=false`), `${name} is switched off`);
  }
  assert.ok(flags.includes('web_search="disabled"'));
  await handle.stop();
  await drained;

  const ordinary: string[][] = [];
  const other = await launch(new FakeServer(defaultReplies()), {}, ordinary);
  assert.equal((ordinary[0] ?? []).some((flag) => flag.startsWith("features.") || flag.startsWith("web_search")), false);
  await other.handle.stop();
  await other.drained;
});

test("a system sandbox launch is refused before its thread opens when Codex keeps a tool outside the sandbox on", async () => {
  for (const [config, words] of [
    [sandboxedConfig({ computer_use: true }), /Codex kept computer_use on/],
    [sandboxedConfig({ browser_use: undefined, in_app_browser: true }), /Codex kept browser_use, in_app_browser on/],
    [sandboxedConfig({}, "live"), /Codex kept web search on/],
    [{ config: { developer_instructions: null }, origins: {} }, /Codex kept apps, plugins/],
  ] as const) {
    const server = new FakeServer(sandboxReplies({ "config/read": config }));
    await assert.rejects(() => launch(server, { systemSandbox: true }), words);
    // Refused before any thread exists to offer the tool.
    assert.equal(server.calls("thread/start").length, 0);
    assert.equal(server.calls("turn/start").length, 0);
  }
});

test("a system sandbox stops its session when a tool outside the sandbox starts anyway, on any turn", async () => {
  const mcp = { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} };
  const outside = [
    [{ type: "mcpToolCall", id: "i1", server: "browser", tool: "click", status: "inProgress", arguments: {} }, /started the MCP server browser/],
    [{ type: "dynamicToolCall", id: "i2", namespace: "computer", tool: "type", arguments: {}, status: "inProgress", contentItems: [] }, /started the tool computer\.type/],
    [{ type: "webSearch", id: "i3", query: "x", action: null }, /started web search/],
    [{ type: "collabAgentToolCall", id: "i4" }, /started a sub-agent/],
  ] as const;
  for (const [item, words] of outside) {
    const server = new FakeServer(sandboxReplies());
    const { events, drained } = await launch(server, { systemSandbox: true, mcp });
    await settle();
    server.notify("item/started", { threadId: THREAD.id, turnId: "turn-1", startedAtMs: 0, item });
    await drained;
    const exited = events.at(-1);
    assert.equal(exited?.kind, "exited");
    assert.match(exited?.kind === "exited" ? exited.reason : "", words);
    assert.equal(server.calls("turn/interrupt").length, 1, "the running turn is interrupted");
  }

  // Inside the sandbox: Mission Control's own server and a shell command the sandbox holds.
  const server = new FakeServer(sandboxReplies());
  const { handle, events, drained } = await launch(server, { systemSandbox: true, mcp });
  await settle();
  server.notify("item/started", { threadId: THREAD.id, turnId: "turn-1", startedAtMs: 0, item: { type: "mcpToolCall", id: "m1", server: "mission-control", tool: "list_tasks", status: "inProgress", arguments: {} } });
  server.notify("item/started", { threadId: THREAD.id, turnId: "turn-1", startedAtMs: 0, item: { type: "commandExecution", id: "c1", command: "ls", cwd: "/work/repo", processId: null, source: "agent", status: "inProgress", commandActions: [] } });
  await settle();
  assert.equal(events.some((e) => e.kind === "exited"), false, "the session keeps running");
  await handle.stop();
  await drained;
});

test("an ordinary Codex session is not stopped by a tool that reaches outside a sandbox", async () => {
  const server = new FakeServer(defaultReplies());
  const { handle, events, drained } = await launch(server);
  await settle();
  server.notify("item/started", { threadId: THREAD.id, turnId: "turn-1", startedAtMs: 0, item: { type: "webSearch", id: "w1", query: "x", action: null } });
  await settle();
  assert.equal(events.some((e) => e.kind === "exited"), false);
  await handle.stop();
  await drained;
});

test("scoped opening binds Codex without starting its first turn", async () => {
  const server = new FakeServer(defaultReplies());
  const held: string[] = [];
  const { handle, events, drained } = await launch(server, { deferResidentOpening: text => { held.push(text); } });
  assert.equal(server.calls("turn/start").length, 0);
  assert.deepEqual(held, ["do the thing"]);
  await handle.stop();
  await drained;
  assert.ok(events.some(e => e.kind === "bound"));
});
