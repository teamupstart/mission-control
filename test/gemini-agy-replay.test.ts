import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// agy keeps its store under `$HOME/.gemini`; point it at a fixture before anything resolves it.
const HOME = tempDir("gemini-agy-replay-home-");
process.env.HOME = HOME;
mkdirSync(join(HOME, ".gemini", "antigravity-cli"), { recursive: true });

const { geminiSdkSpec } = await import("../src/server/harness/gemini/sdk.ts");
const { operatorInputGuidance } = await import("../src/server/ask-channel-prompt.ts");
type AppServerTransport = import("../src/server/harness/codex/app-server/client.ts").AppServerTransport;
type SdkEvent = import("../src/server/harness/types.ts").SdkEvent;
type LaunchedSdkSession = import("../src/server/harness/types.ts").LaunchedSdkSession;
type SdkLaunchOptions = import("../src/server/harness/types.ts").SdkLaunchOptions;

// The REAL driver against the session recorded from agy 1.5.28 by `scripts/probe-antigravity.ts`
// (`test/fixtures/antigravity/acp/probe-1.5.28.jsonl`), frame for frame. The replay answers each
// request the driver makes with what agy answered the probe, streams what agy streamed, and
// holds every recorded client frame - a permission answer, a cancel - until the driver sends
// it, then checks it against the recording. So a driver that answers an ask with the wrong
// option, or never cancels, stalls or fails here exactly as it would against agy.

type Recorded = { step: string; proc?: string; dir: "in" | "out"; frame: Record<string, unknown> };

const RECORDED = readFileSync(join(import.meta.dirname, "fixtures/antigravity/acp/probe-1.5.28.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Recorded)
  .filter((r) => r.frame?.jsonrpc === "2.0" && (r.dir === "in" || r.dir === "out"));

/** The probe's working folder, as the recording spells it. */
const ROOT = "<probe-root>";
/** The conversation the probe opened on process A and reopened on process B. */
const SESSION = "c74bb732-0d41-4e0e-8246-2c84dcf036e8";

const isRequest = (f: Record<string, unknown>) => typeof f.method === "string" && f.id !== undefined;
const isNotification = (f: Record<string, unknown>) => typeof f.method === "string" && f.id === undefined;

/**
 * One recorded `agy acp` process, replayed. `play` names the recorded steps the test expects
 * the driver to walk, in order; each request the driver sends is matched to the next recorded
 * request of the same method in the current or next planned step. A request no planned step
 * records is answered from `fallback`, or refused and counted as a mismatch.
 */
class Replay implements AppServerTransport {
  readonly sent: Array<Record<string, unknown>> = [];
  readonly mismatches: string[] = [];
  /** Every driver request matched to the recorded one, for the test to compare. */
  readonly matched: Array<{ step: string; recorded: Record<string, unknown>; driver: Record<string, unknown> }> = [];
  pid = 7171;
  closed = false;
  private readonly recording: Recorded[];
  private cursor = 0;
  private active: string | null = null;
  private readonly planned: string[] = [];
  private readonly ids = new Map<unknown, unknown>();
  /** Client frames the driver sent that the recording has not reached yet. */
  private readonly unread: Array<Record<string, unknown>> = [];
  private queued: unknown[] = [];
  private waiting: ((m: IteratorResult<unknown>) => void) | null = null;
  private ended = false;

  constructor(
    proc: string,
    private readonly fallback: Record<string, unknown> = {},
    private readonly rewrite: (r: Recorded) => Record<string, unknown> = (r) => r.frame,
  ) {
    this.recording = RECORDED.filter((r) => r.proc === proc);
  }

  play(...steps: string[]): this {
    this.planned.push(...steps);
    return this;
  }

  /** The recorded and the driver's frame for the request matched in `step`. */
  pair(step: string, method: string): { recorded: Record<string, unknown>; driver: Record<string, unknown> } {
    const hit = this.matched.find((m) => m.step === step && m.recorded.method === method);
    assert.ok(hit, `the driver sent no ${method} in ${step}`);
    return hit!;
  }

  /** Whether the recording of every planned step has been played to its end. */
  get done(): boolean {
    return this.planned.length === 0 && !this.recording.slice(this.cursor).some((r) => r.step === this.active);
  }

  send(frame: unknown): void {
    const msg = frame as Record<string, unknown>;
    this.sent.push(msg);
    if (isRequest(msg)) this.onRequest(msg);
    else this.unread.push(msg);
    this.pump();
  }

  private onRequest(msg: Record<string, unknown>): void {
    const find = (step: string | null) =>
      step === null ? -1 : this.recording.findIndex((r, i) => i >= this.cursor && r.step === step && r.dir === "out" && r.frame.method === msg.method);
    let at = find(this.active);
    if (at < 0 && this.planned.length > 0) {
      at = find(this.planned[0]!);
      if (at >= 0) this.active = this.planned.shift()!;
    }
    if (at < 0) {
      const method = msg.method as string;
      if (method in this.fallback) {
        this.push({ jsonrpc: "2.0", id: msg.id, result: this.fallback[method] });
      } else {
        this.mismatches.push(`unrecorded ${method}`);
        this.push({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `the recording has no ${method} here` } });
      }
      return;
    }
    const recorded = this.recording[at]!;
    this.ids.set(recorded.frame.id, msg.id);
    this.matched.push({ step: recorded.step, recorded: recorded.frame, driver: msg });
    this.cursor = at + 1;
  }

  /** Play the active step forward until it needs something from the driver. */
  private pump(): void {
    while (this.cursor < this.recording.length && this.recording[this.cursor]!.step === this.active) {
      const r = this.recording[this.cursor]!;
      if (r.dir === "in") {
        const frame = this.rewrite(r);
        // A response to a client request goes to the id the driver used; agy's own ids are kept.
        if (!isRequest(frame) && !isNotification(frame)) {
          assert.ok(this.ids.has(frame.id), `the recording answers ${String(frame.id)}, which the driver never asked`);
          this.push({ ...frame, id: this.ids.get(frame.id) });
        } else {
          this.push(frame);
        }
        this.cursor++;
        continue;
      }
      // A recorded client request: wait for the driver to make it.
      if (isRequest(r.frame)) return;
      // A recorded client notification or answer: wait for the driver to send it, then compare.
      const at = this.unread.findIndex((f) =>
        isNotification(r.frame) ? f.method === r.frame.method : f.id === r.frame.id && !("method" in f));
      if (at < 0) return;
      const [sent] = this.unread.splice(at, 1);
      const expected = isNotification(r.frame) ? r.frame.params : r.frame.result;
      const actual = isNotification(r.frame) ? sent!.params : sent!.result;
      try {
        assert.deepEqual(actual, expected);
      } catch {
        this.mismatches.push(`${r.step}: sent ${JSON.stringify(actual)}, agy got ${JSON.stringify(expected)}`);
      }
      this.cursor++;
    }
  }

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

  get frames(): AsyncIterable<unknown> {
    return this.read();
  }

  private async *read(): AsyncIterableIterator<unknown> {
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
    this.ended = true;
    const waiter = this.waiting;
    if (waiter) {
      this.waiting = null;
      waiter({ value: undefined, done: true });
    }
  }

  calls(method: string): Array<Record<string, unknown>> {
    return this.sent.filter((f) => f.method === method);
  }
}

/** The client request `method` the probe sent in `step` on `proc`. */
function recorded(step: string, method: string, proc = "A"): Record<string, unknown> {
  const hit = RECORDED.find((r) => r.proc === proc && r.step === step && r.dir === "out" && r.frame.method === method);
  assert.ok(hit, `the recording has no ${method} in ${step}`);
  return hit!.frame;
}

/** The text the probe sent as the prompt of `step`. */
const promptText = (step: string) =>
  (recorded(step, "session/prompt").params as { prompt: Array<{ text: string }> }).prompt[0]!.text;

/** The recorded result of the prompt of `step`. */
function promptResult(step: string): { stopReason: string; usage?: Record<string, number> } {
  const id = recorded(step, "session/prompt").id;
  const hit = RECORDED.find((r) => r.proc === "A" && r.step === step && r.dir === "in" && r.frame.id === id && "result" in r.frame);
  return hit!.frame.result as { stopReason: string; usage?: Record<string, number> };
}

const NEW_PARAMS = recorded("session/new", "session/new").params as {
  mcpServers: Array<{ name: string; command: string; args: string[] }>;
  _meta: { antigravity: { systemPrompt: { append: string } } };
};
/** The probe's echo server, as the descriptor Mission's own server would arrive in. */
const PROBE_MCP = { serverName: NEW_PARAMS.mcpServers[0]!.name, command: NEW_PARAMS.mcpServers[0]!.command, args: NEW_PARAMS.mcpServers[0]!.args, env: {} };
const STANDING = NEW_PARAMS._meta.antigravity.systemPrompt.append;

const A_OPTIONS: SdkLaunchOptions = {
  cwd: `${ROOT}/work`,
  stateHome: "/tmp/mission-agy-replay-state",
  prompt: "",
  model: null,
  effort: null,
  permissionMode: null,
  mcp: PROBE_MCP as never,
  extraDirs: [`${ROOT}/extra`],
  standingInstructions: STANDING,
  standingInstructionsPrompt: STANDING,
  resume: null,
  // The probe's echo tool stands in for an operator-input tool the launch allows without a card.
  preapprovedMissionTools: ["echo"],
};

async function until(ready: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (ready()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const kinds = (events: SdkEvent[], kind: SdkEvent["kind"]) => events.filter((e) => e.kind === kind);
const settled = (events: SdkEvent[]) =>
  events.filter((e): e is Extract<SdkEvent, { kind: "state" }> => e.kind === "state" && e.state === "idle").at(-1)?.activity ?? null;

async function launchOn(replay: Replay, opts: SdkLaunchOptions): Promise<{ handle: LaunchedSdkSession; events: SdkEvent[]; drained: Promise<void> }> {
  const handle = await geminiSdkSpec({ connect: async () => replay }).launch(opts);
  const events: SdkEvent[] = [];
  const drained = (async () => {
    for await (const evt of handle.events) events.push(evt);
  })();
  return { handle, events, drained };
}

/** Process A, launched as the probe launched it, ready to play `steps`. */
async function launchA(...steps: string[]) {
  const replay = new Replay("A", { "session/close": {} }).play("initialize", "session/new", ...steps);
  return { replay, ...(await launchOn(replay, A_OPTIONS)) };
}

/** Run one recorded turn to its end. */
async function turn(handle: LaunchedSdkSession, events: SdkEvent[], step: string): Promise<Extract<SdkEvent, { kind: "turn_done" }>> {
  const before = kinds(events, "turn_done").length;
  assert.equal(await handle.send({ text: promptText(step) }), "started");
  await until(() => kinds(events, "turn_done").length === before + 1, `the ${step} turn_done`);
  return kinds(events, "turn_done").at(-1) as Extract<SdkEvent, { kind: "turn_done" }>;
}

// ---- process A --------------------------------------------------------------------------

test("the launch handshakes and opens the session exactly as the probe did", async () => {
  const { replay, handle, events } = await launchA();
  const opened = replay.pair("session/new", "session/new");
  const recordedParams = opened.recorded.params as typeof NEW_PARAMS;
  assert.deepEqual(opened.driver.params, {
    ...recordedParams,
    _meta: {
      ...recordedParams._meta,
      antigravity: {
        ...recordedParams._meta.antigravity,
        systemPrompt: {
          append: `${operatorInputGuidance()}\n\n${recordedParams._meta.antigravity.systemPrompt.append}`,
        },
      },
    },
  });
  assert.equal((replay.pair("initialize", "initialize").driver.params as { protocolVersion: number }).protocolVersion, 1);
  assert.equal(handle.standingInstructionsMechanism, "agy-system-prompt-append");
  await until(() => kinds(events, "bound").length === 1, "bound");
  const bound = kinds(events, "bound")[0] as Extract<SdkEvent, { kind: "bound" }>;
  assert.equal(bound.agentSessionId, SESSION);
  assert.equal(bound.modelId, "gemini-4-neon");
  assert.equal(bound.effort, "high");
  assert.deepEqual(replay.mismatches, []);
  await handle.stop();
});

test("the recorded quota refusal ends the turn with no usage and names the quota", async () => {
  const { replay, handle, events } = await launchA("prompt-quota-refusal");
  const done = await turn(handle, events, "prompt-quota-refusal");
  const sent = replay.pair("prompt-quota-refusal", "session/prompt");
  assert.deepEqual(sent.driver.params, sent.recorded.params);
  assert.equal(done.usage, null);
  // Not capacity, which a retry could answer, but not a clean end either (`failed`).
  assert.equal(done.failure?.kind, "failed");
  assert.match(done.failure?.message ?? "", /^agy: .*Individual quota reached/);
  await until(() => /^agy: .*Individual quota reached/.test(settled(events) ?? ""), "the quota sentence");
  assert.deepEqual(replay.mismatches, []);
  await handle.stop();
});

test("the recorded streamed turn reaches the ledger under agy's step id, its counts unchanged", async () => {
  const { replay, handle, events } = await launchA("prompt-stream");
  const done = await turn(handle, events, "prompt-stream");
  const usage = promptResult("prompt-stream").usage!;
  assert.equal(done.usage?.turnId, `${SESSION}:step-3`);
  assert.equal(done.usage?.quotaOnly, true);
  assert.equal(done.usage?.costUsd, null);
  assert.equal(done.usage?.input, usage.inputTokens);
  assert.equal(done.usage?.cacheRead, usage.cachedReadTokens);
  assert.equal(done.usage?.output, usage.outputTokens);
  assert.equal(done.usage!.input + done.usage!.cacheRead + done.usage!.cacheWrite + done.usage!.output, usage.totalTokens);
  assert.equal(done.usage?.models?.[0]?.modelId, "gemini-4-neon");
  assert.deepEqual(replay.mismatches, []);
  await handle.stop();
});

test("the recorded asks: No answers agy's deny option and Yes its allow option", async () => {
  const { replay, handle, events } = await launchA("prompt-permission-reject", "prompt-permission-allow");
  for (const [step, label, number, file] of [
    ["prompt-permission-reject", "No", 2, "reject.txt"],
    ["prompt-permission-allow", "Yes", 1, "allow.txt"],
  ] as const) {
    const before = kinds(events, "turn_done").length;
    const asked = kinds(events, "request").length;
    assert.equal(await handle.send({ text: promptText(step) }), "started");
    await until(() => kinds(events, "request").length === asked + 1, `the ${step} ask`);
    const request = (kinds(events, "request").at(-1) as Extract<SdkEvent, { kind: "request" }>).request;
    assert.deepEqual(request.options.map((o) => o.label), ["Yes", "No"]);
    assert.match(request.prompt, new RegExp(`^Gemini wants to edit a file\\.\\n\\nFile ${file.replace(".", "\\.")}\\n\\nChanges: add `));
    await handle.answer(request.id, { kind: "option", number, label });
    // The replay holds the rest of the turn until the answer matches agy's recorded one.
    await until(() => kinds(events, "turn_done").length === before + 1, `the ${step} turn_done`);
  }
  assert.deepEqual(replay.mismatches, []);
  assert.equal(replay.done, true);
  await handle.stop();
});

test("the advertised mode option confirms Auto before the recorded Auto turn starts", async () => {
  // The 1.5.28 turn fixture used set_mode. The 1.5.30 probe measured a correlated
  // config reply with this shape before any prompt or mode notification.
  const replay = new Replay("A", {
    "session/set_config_option": { configOptions: [{ id: "mode", currentValue: "auto" }] },
    "session/close": {},
  }).play("initialize", "session/new", "prompt-auto-review");
  const { handle, events } = await launchOn(replay, A_OPTIONS);
  assert.equal(await handle.setPermissionMode!("auto"), "reported");
  assert.deepEqual(replay.calls("session/set_config_option")[0]?.params, {
    sessionId: SESSION, configId: "mode", value: "auto",
  });
  assert.equal(replay.calls("session/set_mode").length, 0);
  assert.equal(replay.calls("session/prompt").length, 0);
  await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "auto", "Auto from the config reply");
  const done = await turn(handle, events, "prompt-auto-review");
  assert.ok(done.usage);
  assert.equal(kinds(events, "request").length, 0);
  assert.ok(events.some((e) => e.kind === "state" && e.activity === "Running: rm allow.txt"));
  await until(() => settled(events) === "agy auto-approved 1 call: rm allow.txt", "the auto-approved note");
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "auto" });
  assert.deepEqual(replay.mismatches, []);
  await handle.stop();
});

test("the recorded Mission MCP call is allowed without a card, as agy's allow option", async () => {
  const { replay, handle, events } = await launchA("prompt-mcp");
  const done = await turn(handle, events, "prompt-mcp");
  assert.ok(done.usage);
  assert.equal(kinds(events, "request").length, 0, "no approval card for an operator-input tool");
  assert.deepEqual(replay.mismatches, []);
  assert.equal(replay.done, true);
  await handle.stop();
});

test("the recorded cancel: interrupt sends session/cancel, and the cancelled turn's tokens are kept", async () => {
  const { replay, handle, events } = await launchA("prompt-cancel");
  assert.equal(await handle.send({ text: promptText("prompt-cancel") }), "started");
  await handle.interrupt();
  await until(() => kinds(events, "turn_done").length === 1, "the cancelled turn_done");
  const done = kinds(events, "turn_done")[0] as Extract<SdkEvent, { kind: "turn_done" }>;
  assert.equal(done.usage?.input, promptResult("prompt-cancel").usage!.inputTokens);
  assert.deepEqual(replay.calls("session/cancel").map((c) => c.params), [{ sessionId: SESSION }]);
  assert.deepEqual(replay.mismatches, []);
  assert.equal(replay.done, true);
  await handle.stop();
});

test("the recorded fork returns the new conversation and closes it as the probe did", async () => {
  const { replay, handle } = await launchA("session/fork", "session/close");
  const forked = await (handle as unknown as { fork(): Promise<string> }).fork();
  assert.equal(forked, "03d3927f-d678-410a-975b-9165e3b82f93");
  assert.equal((replay.pair("session/fork", "session/fork").driver.params as { sessionId: string }).sessionId, SESSION);
  await until(() => replay.done, "the fork's close");
  const closed = replay.pair("session/close", "session/close");
  assert.deepEqual(closed.driver.params, closed.recorded.params);
  assert.deepEqual(replay.mismatches, []);
  await handle.stop();
});

// ---- process B: after a restart ------------------------------------------------------------

const B_OPTIONS: SdkLaunchOptions = {
  ...A_OPTIONS,
  mcp: null,
  extraDirs: [],
  standingInstructions: "",
  standingInstructionsPrompt: "",
  preapprovedMissionTools: [],
  model: "gemini-4-carbon",
  resume: SESSION,
};

/** Process B's handshake without `session/resume`, as an agy that offers only `session/load`. */
function withoutResume(r: Recorded): Record<string, unknown> {
  if (r.step !== "initialize" || !("result" in r.frame)) return r.frame;
  const result = r.frame.result as { agentCapabilities: { sessionCapabilities: Record<string, unknown> } };
  const sessionCapabilities = Object.fromEntries(Object.entries(result.agentCapabilities.sessionCapabilities).filter(([name]) => name !== "resume"));
  return { ...r.frame, result: { ...result, agentCapabilities: { ...result.agentCapabilities, sessionCapabilities } } };
}

test("after a restart the conversation reopens with session/resume, the model is selected again, and stop closes it", async () => {
  const replay = new Replay("B", { "session/set_model": {} }).play("initialize", "session/resume", "session/close-resumed");
  const { handle, events } = await launchOn(replay, B_OPTIONS);
  const resumed = replay.pair("session/resume", "session/resume");
  assert.deepEqual(resumed.driver.params, resumed.recorded.params);
  assert.deepEqual(replay.calls("session/set_model").map((c) => c.params), [{ sessionId: SESSION, modelId: "gemini-4-carbon" }]);
  await until(() => kinds(events, "bound").length === 1, "bound");
  await handle.stop();
  const closed = replay.pair("session/close-resumed", "session/close");
  assert.deepEqual(closed.driver.params, closed.recorded.params);
  assert.deepEqual(replay.mismatches, []);
});

test("without session/resume the conversation reopens with session/load, and its replayed history is not work", async () => {
  const replay = new Replay("B", { "session/set_model": {} }, withoutResume).play("initialize", "session/load", "session/close-loaded");
  const { handle, events } = await launchOn(replay, B_OPTIONS);
  const loaded = replay.pair("session/load", "session/load");
  assert.deepEqual(loaded.driver.params, loaded.recorded.params);
  assert.equal(replay.calls("session/resume").length, 0);
  assert.deepEqual(replay.calls("session/set_model").map((c) => c.params), [{ sessionId: SESSION, modelId: "gemini-4-carbon" }]);
  await until(() => kinds(events, "bound").length === 1, "bound");
  // The history includes the recorded quota warning, tool calls and replies: none of it moves the card.
  assert.deepEqual(events.filter((e) => e.kind === "state").map((e) => (e as { state: string }).state), ["idle"]);
  assert.equal(kinds(events, "turn_done").length, 0);
  await handle.stop();
  const closed = replay.pair("session/close-loaded", "session/close");
  assert.deepEqual(closed.driver.params, closed.recorded.params);
  assert.deepEqual(replay.mismatches, []);
});

test("a conversation agy no longer has fails the resume by name", async () => {
  const missing = (recorded("session/load-missing", "session/load", "B").params as { sessionId: string }).sessionId;
  const replay = new Replay("B", {}, withoutResume).play("initialize", "session/load-missing");
  await assert.rejects(
    launchOn(replay, { ...B_OPTIONS, model: null, resume: missing }),
    new RegExp(`could not reopen conversation ${missing}: Session not found`),
  );
  assert.equal(replay.closed, true);
  assert.deepEqual(replay.mismatches, []);
});

test("the recorded agy thought_level request and confirmation match the session's live effort control", async () => {
  const { replay, handle } = await launchA("session/set_model", "session/set_config_option");
  await handle.withModelChange!(select => select("claude-sonnet-5-5-low"));
  await handle.setEffort!("low");
  const sent = replay.pair("session/set_config_option", "session/set_config_option");
  assert.deepEqual(sent.driver.params, sent.recorded.params);
  assert.deepEqual(replay.mismatches, []);
  await handle.stop();
});
