import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { deferred } from "./helpers/deferred.ts";
import { prEditHookFixture } from "./helpers/pr-edit-hook-fixture.ts";
import { MISSION_TEST_MCP_DEPS } from "./helpers/mission-mcp-deps.ts";
import { operatorInputGuidance } from "../src/server/ask-channel-prompt.ts";
import { parseRequestLine, withRequestLine } from "../src/shared/voice-direct-answers.ts";

// agy keeps everything under `$HOME/.gemini` (`agyGeminiDir`): its conversation store, its
// transcripts, its skills and its MCP config. Point HOME at a fixture before anything resolves
// it, so no test reads or writes the host's own `~/.gemini`. The store exists, as it does on a
// machine where agy has run, because a private `--gemini-dir` links back to it.
const HOME = tempDir("gemini-sdk-home-");
process.env.HOME = HOME;
mkdirSync(join(HOME, ".gemini", "antigravity-cli"), { recursive: true });

const {
  autoReviewApproved,
  geminiAcpMode,
  geminiSdkSpec,
  permissionPrompt,
  permissionRows,
  thoughtActivity,
  toolActivity,
  usageFrom,
} = await import("../src/server/harness/gemini/sdk.ts");
const { HARNESSES } = await import("../src/server/harness/index.ts");
const { EventStream } = await import("../src/server/sdk/event-stream.ts");
const { GEMINI_PRICE_VERSION, estimateGeminiCostUsd } = await import("../src/shared/gemini-pricing.ts");
const { agyContextWindowSize, agyStep, computeAgyRuntimeMeta } = await import("../src/server/harness/gemini/meta.ts");
const { agyTranscriptPath, parseAgyRecord } = await import("../src/server/harness/gemini/transcript.ts");
const { AGY_GEMINI_DIR } = await import("../src/server/harness/gemini/agy-home.ts");
const { HARNESS_CAPABILITIES } = await import("../src/shared/harness-capabilities.ts");
const { DEFAULT_HARNESSES_SESSION_RUNTIMES } = await import("../src/shared/protocol.ts");
const {
  AGY_NOT_INSTALLED_REMEDY,
  AGY_SIGNED_OUT_REMEDY,
  AGY_TOO_OLD_REMEDY,
  GeminiInteractivePromptError,
  classifyGeminiFailure,
  geminiLaunchError,
} = await import("../src/server/harness/gemini/auth-diagnosis.ts");
const { AgyNotInstalledError } = await import("../src/server/harness/gemini/auth-diagnosis.ts");
const { AgyVersionError } = await import("../src/server/agy/version.ts");
const { OPERATOR_INPUT_TOOLS } = await import("../src/server/ask-channel-prompt.ts");
const { AppServerClient, AppServerError } = await import("../src/server/harness/codex/app-server/client.ts");
type AppServerTransport = import("../src/server/harness/codex/app-server/client.ts").AppServerTransport;
type AcpInitializeResponse = import("../src/server/harness/gemini/acp-protocol.ts").AcpInitializeResponse;
type SdkEvent = import("../src/server/harness/types.ts").SdkEvent;
type LaunchedSdkSession = import("../src/server/harness/types.ts").LaunchedSdkSession;
type SdkLaunchOptions = import("../src/server/harness/types.ts").SdkLaunchOptions;

// What is at stake: this driver is the only thing between `agy acp` and every surface that
// shows or steers an embedded Gemini session. Three of its decisions decide whether such a
// session works at all. A second `session/prompt` cuts into the running one, so a send that
// forwarded mid-turn would cancel the work it was meant to follow. A permission row mapped to
// the wrong option tells agy yes when a human clicked No. And `session/load` replays the whole
// conversation as updates, which a driver that took them for work would show as a turn nobody
// started.
//
// Everything below drives the REAL client and the REAL driver over scripted JSON-RPC frames: no
// `agy` binary, no model tokens. Frame shapes are the ones recorded against agy 1.5.28 in
// `test/fixtures/antigravity/acp/probe-1.5.28.jsonl` (`gemini-agy-replay.test.ts` replays that
// recording step by step).

const HOLD = Symbol("hold");
const CONFIRM_MODE = Symbol("confirm mode");

class Fail {
  constructor(
    readonly code: number,
    readonly message: string,
    readonly data?: unknown,
  ) {}
}

type Reply = unknown | ((params: Record<string, unknown>, id: number) => unknown);

/** A hand-driven `agy acp`: every frame we send is recorded; the test decides the rest. */
class FakeAcp implements AppServerTransport {
  readLoginBilling?: () => Promise<"api" | "unknown">;
  readonly sent: Array<Record<string, unknown>> = [];
  pid = 5151;
  closed = false;
  /** `session/prompt` ids held open, oldest first. */
  readonly prompts: number[] = [];
  private queued: unknown[] = [];
  private waiting: ((m: IteratorResult<unknown>) => void) | null = null;
  private ended = false;
  private broken: Error | null = null;
  /** agy numbers its own requests as strings: "1", "2", ... (spike answer 4). */
  private nextServerId = 1;

  constructor(readonly replies: Record<string, Reply>) {}

  send(frame: unknown): void {
    const msg = frame as Record<string, unknown>;
    this.sent.push(msg);
    const method = typeof msg.method === "string" ? msg.method : null;
    if (!method || msg.id === undefined) return;
    const id = msg.id as number;
    const reply = this.replies[method];
    if (reply === undefined) {
      this.push({ jsonrpc: "2.0", id, error: { code: -32601, message: `no fake reply for ${method}` } });
      return;
    }
    const result =
      typeof reply === "function"
        ? (reply as (p: Record<string, unknown>, id: number) => unknown)((msg.params ?? {}) as Record<string, unknown>, id)
        : reply;
    if (result === HOLD) {
      if (method === "session/prompt") this.prompts.push(id);
      return;
    }
    if (result === CONFIRM_MODE) {
      const { sessionId, modeId } = msg.params as { sessionId: string; modeId: string };
      this.answer(id, {});
      this.update(sessionId, { sessionUpdate: "current_mode_update", currentModeId: modeId });
      return;
    }
    this.answer(id, result);
  }

  answer(id: number, result: unknown): void {
    if (result instanceof Fail) {
      this.push({
        jsonrpc: "2.0",
        id,
        error: { code: result.code, message: result.message, ...(result.data ? { data: result.data } : {}) },
      });
    } else {
      this.push({ jsonrpc: "2.0", id, result });
    }
  }

  /** End the oldest open prompt. */
  finishPrompt(result: unknown = { stopReason: "end_turn" }): void {
    const id = this.prompts.shift();
    assert.notEqual(id, undefined, "no prompt is open");
    this.answer(id!, result);
  }

  update(sessionId: string, update: Record<string, unknown>): void {
    this.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  }

  /** A server-to-client request; returns its (string) id. */
  request(method: string, params: unknown): string {
    const id = String(this.nextServerId++);
    this.push({ jsonrpc: "2.0", id, method, params });
    return id;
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

  end(): void {
    this.ended = true;
    const waiter = this.waiting;
    if (waiter) {
      this.waiting = null;
      waiter({ value: undefined, done: true });
    }
  }

  /** Fail the frame stream the way `readFrames` does on an oversized or unreadable frame. */
  break(err: Error): void {
    this.broken = err;
    const waiter = this.waiting;
    if (waiter) {
      this.waiting = null;
      waiter({ value: undefined, done: false });
    }
  }

  get frames(): AsyncIterable<unknown> {
    return this.read();
  }

  private async *read(): AsyncIterableIterator<unknown> {
    for (;;) {
      if (this.broken) throw this.broken;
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
      if (this.broken) throw this.broken;
      yield m.value;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.end();
  }

  calls(method: string): Array<Record<string, unknown>> {
    return this.sent.filter((f) => f.method === method);
  }

  responseTo(id: string | number): Record<string, unknown> | undefined {
    return this.sent.find((f) => f.id === id && f.method === undefined);
  }
}

const SESSION = "53d7460c-1275-4e55-9dfb-433d8701b402";
const SECOND = "7a0e0c1d-9b3a-4c9e-8a51-1f2b3c4d5e6f";
const FORKED = "03d3927f-d678-410a-975b-9165e3b82f93";

type Recorded = { step: string; proc?: string; dir: string; frame: Record<string, unknown> };

/** The recorded 1.5.28 session, read from the fixture rather than retyped. */
const RECORDED = readFileSync(join(import.meta.dirname, "fixtures/antigravity/acp/probe-1.5.28.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Recorded)
  .filter((r) => r.frame?.jsonrpc === "2.0");

function recordedResult(method: string): Record<string, unknown> {
  const out = RECORDED.find((r) => r.dir === "out" && r.frame.method === method);
  assert.ok(out, `the fixture records no ${method}`);
  const reply = RECORDED.find((r) => r.dir === "in" && r.proc === out!.proc && r.frame.id === out!.frame.id && !("method" in r.frame));
  assert.ok(reply && "result" in reply.frame, `the fixture records no result for ${method}`);
  return reply!.frame.result as Record<string, unknown>;
}

const INIT = recordedResult("initialize") as AcpInitializeResponse;
const RECORDED_NEW_SESSION = recordedResult("session/new");
// The scripted set_mode cases exercise the legacy path without an advertised mode option.
const NEW_SESSION: Record<string, unknown> = {
  ...RECORDED_NEW_SESSION,
  configOptions: (RECORDED_NEW_SESSION.configOptions as Array<{ id: string }>).filter(option => option.id !== "mode"),
};
const RECORDED_MODEL = (NEW_SESSION.models as { currentModelId: string }).currentModelId;
const RECORDED_BASE_MODEL = (NEW_SESSION.configOptions as Array<{ id: string; currentValue?: string }>).find(o => o.id === "model")!.currentValue!;
const ALL_SESSION_CAPS = (INIT.agentCapabilities as { sessionCapabilities: Record<string, unknown> }).sessionCapabilities;

/** The recorded handshake, with only the named session capabilities (and `extra`) advertised. */
function initWith(sessionCapabilities: string[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...INIT,
    agentCapabilities: {
      ...(INIT.agentCapabilities as object),
      sessionCapabilities: Object.fromEntries(Object.entries(ALL_SESSION_CAPS).filter(([name]) => sessionCapabilities.includes(name))),
      ...extra,
    },
  };
}

/** agy's recorded quota refusal, streamed in place of a reply. */
const QUOTA_TEXT = (() => {
  const chunk = RECORDED.find((r) => r.step === "prompt-quota-refusal" && r.frame.method === "session/update");
  return ((chunk!.frame.params as { update: { content: { text: string } } }).update.content.text);
})();

/** What 1.5.28 offers on every ask (spike answer 4). */
const AGY_OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

/** An agy that offers `session/load` but not `session/resume`. */
const LOAD_ONLY = initWith(["close", "load", "list", "additionalDirectories", "fork"]);

function replies(overrides: Record<string, Reply> = {}): Record<string, Reply> {
  let sessions = 0;
  return {
    initialize: INIT,
    "session/new": () => ({ ...NEW_SESSION, sessionId: sessions++ === 0 ? SESSION : SECOND }),
    "session/load": { modes: NEW_SESSION.modes, models: NEW_SESSION.models },
    "session/resume": (p: Record<string, unknown>) => ({ sessionId: p.sessionId, modes: NEW_SESSION.modes, models: NEW_SESSION.models }),
    "session/fork": { ...NEW_SESSION, sessionId: FORKED },
    "session/close": {},
    "session/set_mode": CONFIRM_MODE,
    "session/set_model": {},
    "session/prompt": HOLD,
    ...overrides,
  };
}

/** Mission's MCP descriptor, and the same server as `session/new` takes it. */
const MISSION = { serverName: "mission-control", command: "node", args: ["mission-mcp.mjs"], env: { MISSION_PORT: "1" } };
const MISSION_ACP = { name: "mission-control", command: "node", args: ["mission-mcp.mjs"], env: [{ name: "MISSION_PORT", value: "1" }] };

const BASE_OPTIONS: SdkLaunchOptions = {
  cwd: "/work/repo",
  stateHome: "/tmp/mission-sdk-state",
  prompt: "",
  model: null,
  effort: null,
  permissionMode: null,
  mcp: null,
  extraDirs: [],
  standingInstructions: "",
  standingInstructionsPrompt: "",
  resume: null,
};

type Connected = { args: string[]; options: Record<string, unknown> | undefined };

/** Launch on a scripted server and collect its events and the argv it was started with. */
async function launch(
  server: FakeAcp,
  opts: Partial<SdkLaunchOptions> = {},
): Promise<{ handle: LaunchedSdkSession; events: SdkEvent[]; drained: Promise<void>; connected: Connected }> {
  const connected: Connected = { args: [], options: undefined };
  const spec = geminiSdkSpec({
    connect: async (args, _cwd, _home, options) => {
      connected.args = [...args];
      connected.options = options as Record<string, unknown> | undefined;
      return server;
    },
  });
  const handle = await spec.launch({ ...BASE_OPTIONS, ...opts });
  const events: SdkEvent[] = [];
  const drained = (async () => {
    for await (const evt of handle.events) events.push(evt);
  })();
  return { handle, events, drained, connected };
}

function changeModel(handle: LaunchedSdkSession, model: string) {
  assert.equal(handle.setModel, null, "Gemini only offers scoped model changes");
  return handle.withModelChange!(select => select(model));
}

/** Let the pump and listeners run until `ready` holds. */
async function until(ready: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (ready()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const kinds = (events: SdkEvent[], kind: SdkEvent["kind"]) => events.filter((e) => e.kind === kind);
const states = (events: SdkEvent[]) => events.filter((e): e is Extract<SdkEvent, { kind: "state" }> => e.kind === "state");
const settledWith = (events: SdkEvent[], activity: RegExp) =>
  states(events).some((e) => e.state === "idle" && activity.test(e.activity ?? ""));

/** A prompt reply that shows the agent working (so the send is accepted) and stays open. */
const acceptAndHold = (server: () => FakeAcp) => (p: Record<string, unknown>) => {
  server().update(p.sessionId as string, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "On it." },
  });
  return HOLD;
};

type Forkable = { fork(): Promise<string> };

// ---- launch ----------------------------------------------------------------------------

test("a fresh launch handshakes, opens a session, applies the model and mode, and binds it", async () => {
  const stateHome = tempDir("gemini-sdk-fresh-");
  const server = new FakeAcp(replies());
  const { handle, events, connected } = await launch(server, { stateHome, model: "gemini-4-carbon", permissionMode: "acceptEdits" });

  const init = server.calls("initialize")[0]!.params as Record<string, unknown>;
  assert.equal(init.protocolVersion, 1);
  assert.deepEqual(init.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  // The bare agent: nothing on the argv, nothing in the session but its folder.
  assert.deepEqual(connected.args, []);
  assert.equal(connected.options?.env, undefined, "agy's environment gains nothing from Mission Control");
  assert.deepEqual(server.calls("session/new")[0]!.params, { cwd: "/work/repo", mcpServers: [] });
  assert.deepEqual(server.calls("session/set_model")[0]!.params, { sessionId: SESSION, modelId: "gemini-4-carbon" });
  assert.deepEqual(server.calls("session/set_mode")[0]!.params, { sessionId: SESSION, modeId: "accept-edits" });
  assert.equal(server.calls("session/prompt").length, 0, "no intent, no turn");
  // No private gemini dir: the launch runs on the operator's own agy configuration.
  assert.equal(existsSync(join(stateHome, AGY_GEMINI_DIR)), false);

  await until(() => kinds(events, "bound").length === 1, "bound");
  const bound = kinds(events, "bound")[0] as Extract<SdkEvent, { kind: "bound" }>;
  assert.equal(bound.agentSessionId, SESSION);
  assert.equal(bound.modelId, "gemini-4-carbon");
  assert.equal(bound.pid, 5151);
  // A new conversation has no transcript until its first turn; the locator finds it later.
  assert.equal(bound.transcriptPath, null);
  assert.equal(handle.recoveryProcessId, 5151);
});

test("with no model chosen, the card names the base model and default effort agy opened the session on", async () => {
  const server = new FakeAcp(replies());
  const { events } = await launch(server);
  await until(() => kinds(events, "bound").length === 1, "bound");
  assert.equal(server.calls("session/set_model").length, 0);
  const bound = kinds(events, "bound")[0] as Extract<SdkEvent, { kind: "bound" }>;
  assert.equal(bound.modelId, RECORDED_BASE_MODEL);
  assert.equal(bound.effort, "high");
});

test("reselecting Neon on resume discards the pre-selection effort even without an options update", async () => {
  const model = "gemini-4-neon-high";
  const server = new FakeAcp(replies({
    "session/resume": {
      sessionId: SESSION, models: { currentModelId: model },
      configOptions: [{ id: "thought_level", currentValue: "low" }],
    },
    "session/set_config_option": ({ value }: Record<string, unknown>) => ({
      configOptions: [{ id: "thought_level", currentValue: value === "medium" ? "low" : value }],
    }),
  }));
  const { handle, events } = await launch(server, { model, resume: SESSION });
  try {
    await until(() => kinds(events, "bound").length === 1, "bound");
    assert.equal(events.find(e => e.kind === "bound")?.effort, "high");
    await assert.rejects(handle.setEffort!("medium"), /did not confirm medium effort/);
    assert.deepEqual(server.calls("session/set_config_option").map(m => m.params),
      ["medium", "high"].map(value => ({ sessionId: SESSION, configId: "thought_level", value })));
  } finally {
    await handle.stop();
  }
});

for (const explicit of [false, true]) {
  test(`suffixless Neon keeps the ACP-reported effort when ${explicit ? "explicitly selected" : "chosen by agy"}`, async () => {
    const server = new FakeAcp(replies({
      "session/new": {
        ...NEW_SESSION,
        sessionId: SESSION,
        models: { currentModelId: "gemini-4-neon" },
        configOptions: [{ id: "thought_level", currentValue: "medium" }],
      },
    }));
    server.replies["session/set_model"] = { configOptions: [{ id: "thought_level", currentValue: "medium" }] };
    const { handle, events } = await launch(server, { model: explicit ? "gemini-4-neon" : null });
    try {
      await until(() => kinds(events, "bound").length === 1, "bound");
      const bound = events.find(e => e.kind === "bound");
      assert.equal(bound?.modelId, "gemini-4-neon");
      assert.equal(bound?.effort, "medium");
      assert.equal(server.calls("session/set_model").length, explicit ? 1 : 0);
      assert.equal(server.calls("session/set_config_option").length, 0);
      // A clamped first write must restore the reported level even without a model suffix.
      server.replies["session/set_config_option"] = ({ value }: Record<string, unknown>) => ({
        configOptions: [{ id: "thought_level", currentValue: value === "high" ? "low" : value }],
      });
      await assert.rejects(handle.setEffort!("high"), /did not confirm high effort/);
      assert.deepEqual(server.calls("session/set_config_option").map(m => m.params),
        ["high", "medium"].map(value => ({ sessionId: SESSION, configId: "thought_level", value })));
    } finally {
      await handle.stop();
    }
  });
}

test("turn one is awaited to acceptance and fingerprinted", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle } = await launch(server, { prompt: "fix the flaky test" });
  const prompt = server.calls("session/prompt")[0]!.params as Record<string, unknown>;
  assert.deepEqual(prompt, { sessionId: SESSION, prompt: [{ type: "text", text: "fix the flaky test" }] });
  assert.ok(handle.acceptedPromptFingerprint);
});

test("standing instructions ride agy's system-prompt append on every session, never turn one", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle } = await launch(server, {
    prompt: "fix the flaky test",
    standingInstructions: "Always run the linter.",
    standingInstructionsPrompt: "Always run the linter.\n\nfix the flaky test",
  });
  const expected = {
    cwd: "/work/repo",
    mcpServers: [],
    _meta: { antigravity: { systemPrompt: { append: "Always run the linter." } } },
  };
  assert.deepEqual(server.calls("session/new")[0]!.params, expected);
  const prompt = server.calls("session/prompt")[0]!.params as Record<string, unknown>;
  assert.deepEqual(prompt, { sessionId: SESSION, prompt: [{ type: "text", text: "fix the flaky test" }] });
  assert.equal(handle.standingInstructionsMechanism, "agy-system-prompt-append");
  // A cleared conversation is a new session, and carries the block again.
  server.finishPrompt();
  await handle.clearContext!();
  assert.deepEqual(server.calls("session/new")[1]!.params, expected);

  // A resume reopens with the block and sends nothing: the intent is already in the history.
  const resumed = new FakeAcp(replies());
  const reopened = await launch(resumed, {
    resume: SESSION,
    standingInstructions: "Always run the linter.",
    standingInstructionsPrompt: "Always run the linter.",
  });
  assert.deepEqual(resumed.calls("session/resume")[0]!.params, { sessionId: SESSION, ...expected });
  assert.equal(resumed.calls("session/prompt").length, 0);
  assert.equal(reopened.handle.standingInstructionsMechanism, "agy-system-prompt-append");
});

function withoutStandingAppend(init: AcpInitializeResponse): AcpInitializeResponse {
  return { ...init, agentCapabilities: { ...init.agentCapabilities, _meta: { antigravity: { tier: true } } } };
}

test("an agy that does not advertise the system-prompt append gets the caller's prose in turn one", async () => {
  const noAppend = withoutStandingAppend(INIT);
  let server!: FakeAcp;
  server = new FakeAcp(replies({ initialize: noAppend, "session/prompt": acceptAndHold(() => server) }));
  const { handle } = await launch(server, {
    prompt: "fix the flaky test",
    standingInstructions: "Always run the linter.",
    standingInstructionsPrompt: "Always run the linter.\n\nfix the flaky test",
  });
  // The block would be dropped silently, so it is not sent there at all.
  assert.deepEqual(server.calls("session/new")[0]!.params, { cwd: "/work/repo", mcpServers: [] });
  const prompt = server.calls("session/prompt")[0]!.params as { prompt: Array<{ text: string }> };
  assert.equal(prompt.prompt[0]!.text, "Always run the linter.\n\nfix the flaky test");
  assert.equal(handle.standingInstructionsMechanism, "prompt-prefix");
  assert.equal(handle.acceptedPromptText, "Always run the linter.\n\nfix the flaky test");

  // On a resume the block alone is sent, since nothing else would carry it.
  let resumed!: FakeAcp;
  resumed = new FakeAcp(replies({ initialize: noAppend, "session/prompt": acceptAndHold(() => resumed) }));
  await launch(resumed, { resume: SESSION, standingInstructions: "Always run the linter.", standingInstructionsPrompt: "Always run the linter." });
  assert.deepEqual(resumed.calls("session/resume")[0]!.params, { sessionId: SESSION, cwd: "/work/repo", mcpServers: [] });
  assert.equal((resumed.calls("session/prompt")[0]!.params as { prompt: Array<{ text: string }> }).prompt[0]!.text, "Always run the linter.");
});

test("an MCP-enabled agy without system-prompt append gets operatorInputGuidance once ahead of the intact request line on turn one", async () => {
  const noAppend = withoutStandingAppend(INIT);
  const reqId = "11111111-1111-4111-8111-111111111111";
  const promptWithRequestLine = withRequestLine("fix the flaky test", reqId, { explicit: true, covers: true });
  const guidance = operatorInputGuidance();

  // With standing instructions present (standingMechanism === "prompt-prefix").
  let withStanding!: FakeAcp;
  withStanding = new FakeAcp(replies({ initialize: noAppend, "session/prompt": acceptAndHold(() => withStanding) }));
  const firstRun = await launch(withStanding, {
    mcp: MISSION as never,
    prompt: promptWithRequestLine,
    standingInstructions: "Always run the linter.",
    standingInstructionsPrompt: `Always run the linter.\n\n${promptWithRequestLine}`,
  });
  assert.equal((withStanding.calls("session/new")[0]!.params as Record<string, unknown>)._meta, undefined);
  const firstPrompt = (withStanding.calls("session/prompt")[0]!.params as { prompt: Array<{ text: string }> }).prompt[0]!.text;
  const parsedFirst = parseRequestLine(firstPrompt);
  assert.ok(parsedFirst, "request line remains intact at the end of turn one");
  assert.equal(parsedFirst.requestId, reqId);
  assert.equal(parsedFirst.words, `Always run the linter.\n\nfix the flaky test\n\n${guidance}`);
  assert.equal(firstRun.handle.acceptedPromptText, firstPrompt);
  await firstRun.handle.stop();

  // Without standing instructions (baseTurnOne comes directly from opts.prompt).
  let withoutStanding!: FakeAcp;
  withoutStanding = new FakeAcp(replies({ initialize: noAppend, "session/prompt": acceptAndHold(() => withoutStanding) }));
  const secondRun = await launch(withoutStanding, {
    mcp: MISSION as never,
    prompt: promptWithRequestLine,
    standingInstructions: "",
    standingInstructionsPrompt: "",
  });
  assert.equal((withoutStanding.calls("session/new")[0]!.params as Record<string, unknown>)._meta, undefined);
  const secondPrompt = (withoutStanding.calls("session/prompt")[0]!.params as { prompt: Array<{ text: string }> }).prompt[0]!.text;
  const parsedSecond = parseRequestLine(secondPrompt);
  assert.ok(parsedSecond, "request line remains intact without standing instructions");
  assert.equal(parsedSecond.requestId, reqId);
  assert.equal(parsedSecond.words, `fix the flaky test\n\n${guidance}`);
  assert.equal(secondRun.handle.acceptedPromptText, secondPrompt);
  await secondRun.handle.stop();
});

test("an MCP-enabled agy with system-prompt append receives both operatorInputGuidance and standing instructions in order while keeping turn one intact", async () => {
  const standing = "Always run the linter.";
  const prompt = "fix the flaky test";
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle } = await launch(server, {
    mcp: MISSION as never,
    prompt,
    standingInstructions: standing,
    standingInstructionsPrompt: `${standing}\n\n${prompt}`,
  });
  const sessionNew = server.calls("session/new")[0]!.params as {
    _meta?: { antigravity?: { systemPrompt?: { append?: string } } };
  };
  assert.equal(
    sessionNew._meta?.antigravity?.systemPrompt?.append,
    `${operatorInputGuidance()}\n\n${standing}`,
  );
  const firstPrompt = (server.calls("session/prompt")[0]!.params as { prompt: Array<{ text: string }> }).prompt[0]!.text;
  assert.equal(firstPrompt, prompt);
  assert.equal(handle.standingInstructionsMechanism, "agy-system-prompt-append");
  await handle.stop();
});

test("a cleared conversation retries the standing instructions with its first accepted turn", async () => {
  const standing = "Always run the linter.";
  let attempts = 0;
  const server = new FakeAcp(replies({
    initialize: withoutStandingAppend(INIT),
    "session/new": () => ({ ...NEW_SESSION, sessionId: attempts++ === 0 ? SESSION : SECOND }),
    "session/prompt": (params: unknown) => {
      const text = (params as { prompt: Array<{ text: string }> }).prompt.at(-1)?.text;
      return text === "refuse" ? new Fail(-32603, "refused before acceptance") : { stopReason: "end_turn" };
    },
  }));
  const { handle, events } = await launch(server, {
    standingInstructions: standing,
    standingInstructionsPrompt: standing,
  });
  await until(() => kinds(events, "turn_done").length === 1, "initial standing instructions");
  await handle.clearContext!();
  assert.equal(server.calls("session/prompt").length, 1, "clear starts no turn by itself");
  await assert.rejects(handle.send({ text: "refuse" }), /refused before acceptance/);
  await handle.send({ text: "first accepted" });
  await until(() => kinds(events, "turn_done").length === 2, "first accepted turn");
  await handle.send({ text: "second accepted" });
  const prompts = server.calls("session/prompt").slice(1).map((call) =>
    (call.params as { prompt: Array<{ text: string }> }).prompt.map((block) => block.text));
  assert.deepEqual(prompts, [[standing, "refuse"], [standing, "first accepted"], ["second accepted"]]);
  await handle.stop();
});

test("Mission's MCP server and secondary worktrees ride every session's parameters, not agy's argv", async () => {
  const server = new FakeAcp(replies());
  const { handle, connected } = await launch(server, { mcp: MISSION as never, extraDirs: ["/work/second"] });
  const expected = {
    cwd: "/work/repo",
    mcpServers: [MISSION_ACP],
    additionalDirectories: ["/work/second"],
    _meta: { antigravity: { systemPrompt: { append: operatorInputGuidance() } } },
  };
  assert.deepEqual(server.calls("session/new")[0]!.params, expected);
  assert.deepEqual(connected.args, [], "no flag, and nothing written to agy's settings");
  await handle.clearContext!();
  assert.deepEqual(server.calls("session/new")[1]!.params, expected);

  const resumed = new FakeAcp(replies());
  await launch(resumed, { mcp: MISSION as never, extraDirs: ["/work/second"], resume: SESSION });
  assert.deepEqual(resumed.calls("session/resume")[0]!.params, { sessionId: SESSION, ...expected });
});

test("bypass is agy's launch flag, never a session mode, and cannot be entered or left live", async () => {
  const server = new FakeAcp(replies());
  const { handle, connected } = await launch(server, { permissionMode: "bypassPermissions" });
  assert.deepEqual(connected.args, ["--dangerously-skip-permissions"]);
  assert.equal(server.calls("session/set_mode").length, 0, "there is no ACP mode to switch to");
  await assert.rejects(handle.setPermissionMode!("default"), /skips permission prompts only from launch/);

  const plain = new FakeAcp(replies());
  const other = await launch(plain);
  assert.deepEqual(other.connected.args, []);
  await assert.rejects(other.handle.setPermissionMode!("bypassPermissions"), /skips permission prompts only from launch/);
  assert.equal(plain.calls("session/set_mode").length, 0);
});

test("a session skill folder gets a private --gemini-dir that links agy's store back to the operator's", async () => {
  const stateHome = tempDir("gemini-sdk-skills-");
  const folder = join(tempDir("gemini-sdk-skills-bundle-"), "gemini");
  mkdirSync(join(folder, "mission-alpha"), { recursive: true });
  writeFileSync(join(folder, "mission-alpha", "SKILL.md"), "---\nname: alpha\ndescription: a\n---\n");
  const operatorSkills = join(HOME, ".gemini", "skills");
  mkdirSync(join(operatorSkills, "operator-own"), { recursive: true });
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, connected } = await launch(server, { stateHome, prompt: "fix the flaky test", sessionSkillsDir: folder });

  const dir = join(stateHome, AGY_GEMINI_DIR);
  assert.deepEqual(connected.args, ["--gemini-dir", dir]);
  const skills = join(dir, "skills");
  assert.deepEqual(readdirSync(skills).sort(), ["mission-alpha", "operator-own"]);
  assert.match(readFileSync(join(skills, "mission-alpha", "SKILL.md"), "utf8"), /name: alpha/);
  // The conversation lands in the operator's own store, where a later launch resumes it.
  assert.equal(lstatSync(join(dir, "antigravity-cli")).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(dir, "antigravity-cli")), join(HOME, ".gemini", "antigravity-cli"));
  // The operator's own folder gained nothing.
  assert.deepEqual(readdirSync(operatorSkills), ["operator-own"]);
  // No standing block was carried, so none is claimed.
  assert.equal(handle.standingInstructionsMechanism, undefined);
});

test("a session skill folder whose private dir cannot be written fails the launch before agy starts", async () => {
  // The caller counted the folder as delivered (required skills included), so starting without
  // it would hand the agent none of them.
  const blocked = join(tempDir("gemini-sdk-skills-blocked-"), "not-a-dir");
  writeFileSync(blocked, "");
  const folder = tempDir("gemini-sdk-skills-folder-");
  let connected = false;
  const spec = geminiSdkSpec({ connect: async () => { connected = true; return new FakeAcp(replies()); } });
  await assert.rejects(
    spec.launch({ ...BASE_OPTIONS, stateHome: blocked, prompt: "fix the flaky test", sessionSkillsDir: folder }),
    /private configuration could not be written, so this session's skill folder cannot reach it/,
  );
  assert.equal(connected, false, "no agy process starts");

  // An agy that has never run here has no store to link: a conversation born in the private dir
  // would be deleted with it.
  const fresh = tempDir("gemini-sdk-no-agy-home-");
  process.env.HOME = fresh;
  try {
    await assert.rejects(
      spec.launch({ ...BASE_OPTIONS, stateHome: tempDir("gemini-sdk-no-agy-state-"), sessionSkillsDir: folder }),
      /agy has not run on this machine yet/,
    );
    assert.equal(connected, false);
    assert.equal(existsSync(join(fresh, ".gemini")), false, "nothing was created in the operator's home");
  } finally {
    process.env.HOME = HOME;
  }
});

test("a launch whose intent agy refused fails, redacted, with the sign-in remedy, and reaps the child", async () => {
  const server = new FakeAcp(
    replies({
      "session/prompt": new Fail(-32000, "Authentication required: API key AIzaSyA1234567890abcdefghijklmnopqrstuv not valid"),
    }),
  );
  await assert.rejects(launch(server, { prompt: "do it" }), (err: Error) => {
    assert.doesNotMatch(err.message, /AIza/);
    assert.match(err.message, /Authentication required/);
    assert.ok(err.message.includes(AGY_SIGNED_OUT_REMEDY), err.message);
    return true;
  });
  assert.equal(server.closed, true);
});

test("an agy that is missing or too old fails the launch with the install or update step", async () => {
  for (const [error, remedy] of [
    [new AgyNotInstalledError(), AGY_NOT_INSTALLED_REMEDY],
    [new AgyVersionError("too-old", "1.4.0"), AGY_TOO_OLD_REMEDY],
  ] as const) {
    const spec = geminiSdkSpec({ connect: async () => { throw error; } });
    await assert.rejects(spec.launch(BASE_OPTIONS), (err: Error) => {
      assert.ok(err.message.includes(remedy), err.message);
      assert.equal(classifyGeminiFailure(err).kind, error instanceof AgyNotInstalledError ? "not-installed" : "too-old");
      return true;
    });
  }
});

test("an `initialize` that speaks another protocol version is refused by name", async () => {
  const server = new FakeAcp(replies({ initialize: { ...INIT, protocolVersion: 2 } }));
  await assert.rejects(launch(server), /Agent Client Protocol version 2/);
  assert.equal(server.closed, true);
});

// ---- a Resident's pinned MCP set and compaction ------------------------------------------

type ResidentMcpLaunch = import("../src/server/harness/types.ts").ResidentMcpLaunch;
type ResidentMcpEntry = import("../src/server/harness/types.ts").ResidentMcpEntry;

/** A pinned set of one stdio and one SSE server, counting the credentials each start mints. */
function pinned(nativeSources: "pinned" | "all" = "pinned"): ResidentMcpLaunch & { starts: number } {
  const entries = (credential: string): ResidentMcpEntry[] => [
    { name: "snap", options: {}, shape: "launcher", command: "node", args: ["launcher.mjs", "--credential", credential], env: {} },
    { name: "remote", options: {}, shape: "http", transport: "sse", url: "https://mcp.example/sse", headers: { "X-Plain": "visible" } },
  ];
  const launch = {
    starts: 0,
    nativeSources,
    names: ["snap", "remote"],
    forStart: () => {
      launch.starts++;
      return entries(launch.starts === 1 ? "/run/cred.json" : `/run/cred-${launch.starts}.json`);
    },
    prepareStart: () => ({ entries: entries("/run/cred.json"), issue: () => {}, revoke: () => {} }),
    preview: () => entries("<preview>"),
    privateDir: tempDir("gemini-resident-private-"),
  };
  return launch;
}

/** Launch on a sequence of scripted processes, one per start, recording each start's argv. */
async function launchOn(servers: Array<FakeAcp | Promise<FakeAcp>>, opts: Partial<SdkLaunchOptions> = {}) {
  const starts: Array<{ args: string[] }> = [];
  const stateHome = tempDir("gemini-resident-state-");
  const spec = geminiSdkSpec({
    connect: async (args) => {
      starts.push({ args: [...args] });
      const next = servers[starts.length - 1];
      assert.ok(next, "no scripted process left for this start");
      return await next;
    },
  });
  const handle = await spec.launch({
    ...BASE_OPTIONS,
    cwd: tempDir("gemini-resident-work-"),
    stateHome,
    model: "gemini-4-neon-high",
    mcp: MISSION,
    ...opts,
  });
  const events: SdkEvent[] = [];
  const drained = (async () => {
    for await (const evt of handle.events) events.push(evt);
  })();
  return { handle, events, drained, starts, stateHome };
}

const REMOTE_INIT = { ...INIT, agentCapabilities: { ...(INIT.agentCapabilities as object), mcpCapabilities: { http: true, sse: true } } };

test("a resident's pinned set rides session/new beside Mission's server, on a private dir without the operator's servers", async () => {
  const operatorConfig = join(HOME, ".gemini", "config");
  mkdirSync(operatorConfig, { recursive: true });
  writeFileSync(join(operatorConfig, "mcp_config.json"), JSON.stringify({ mcpServers: { snap: { command: "native-snap" } } }));
  writeFileSync(join(operatorConfig, "settings.json"), "{}");
  try {
    const residentMcp = pinned();
    const server = new FakeAcp(replies({ initialize: REMOTE_INIT }));
    const { handle, starts, stateHome } = await launchOn([server], { residentMcp });
    const dir = join(stateHome, AGY_GEMINI_DIR);
    assert.deepEqual(starts[0]!.args, ["--gemini-dir", dir]);
    // The operator's other config is linked; their MCP servers are not there at all.
    assert.deepEqual(readdirSync(join(dir, "config")), ["settings.json"]);
    assert.equal(readlinkSync(join(dir, "config", "settings.json")), join(operatorConfig, "settings.json"));
    // The operator's own file is untouched.
    assert.match(readFileSync(join(operatorConfig, "mcp_config.json"), "utf8"), /native-snap/);
    const created = server.calls("session/new")[0]!.params as { mcpServers: unknown[] };
    assert.deepEqual(created.mcpServers, [
      MISSION_ACP,
      { name: "snap", command: "node", args: ["launcher.mjs", "--credential", "/run/cred.json"], env: [] },
      { type: "sse", name: "remote", url: "https://mcp.example/sse", headers: [{ name: "X-Plain", value: "visible" }] },
    ]);
    assert.equal(residentMcp.starts, 1, "one start, one set of credentials");
    await handle.stop();
  } finally {
    rmSync(operatorConfig, { recursive: true, force: true });
  }
});

test("a resident on all native sources, or with a remote server this agy cannot take, is refused", async () => {
  const spec = geminiSdkSpec({ connect: async () => new FakeAcp(replies()) });
  const base = { ...BASE_OPTIONS, cwd: tempDir("gemini-resident-work-"), mcp: MISSION };
  await assert.rejects(
    spec.launch({ ...base, stateHome: tempDir("gemini-resident-state-"), residentMcp: pinned("all") }),
    /cannot start a resident on all of its native MCP sources/,
  );
  // The recorded handshake advertises HTTP only; the pinned set needs SSE.
  const residentMcp = pinned();
  const server = new FakeAcp(replies());
  await assert.rejects(
    geminiSdkSpec({ connect: async () => server }).launch({ ...base, stateHome: tempDir("gemini-resident-state-"), residentMcp }),
    /cannot connect to the resident's remote MCP server remote/,
  );
  assert.equal(residentMcp.starts, 0, "no credential is minted for a launch that cannot use it");
  assert.equal(server.closed, true);
});

/** A prompt reply that streams `text` and ends the turn. */
const answerWith = (server: () => FakeAcp, text: string, usage?: Record<string, number>, messageId?: string) => (p: Record<string, unknown>) => {
  server().update(p.sessionId as string, { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
  return { stopReason: "end_turn", usage };
};

test("compaction keeps confirmed effort and switches from a Google quota-only summary to a paid seed and follow-up", async () => {
  let first!: FakeAcp;
  let second!: FakeAcp;
  first = new FakeAcp(replies({
    initialize: REMOTE_INIT,
    "session/set_config_option": ({ value }: Record<string, unknown>) => ({
      configOptions: [{ id: "thought_level", currentValue: value }],
    }),
    "session/prompt": answerWith(() => first, "SUMMARY: ship the parser.", { inputTokens: 90_000, outputTokens: 400 }, "step-1"),
  }));
  const seedUsage = { inputTokens: 1_200, outputTokens: 30, cachedReadTokens: 200, cachedWriteTokens: 50 };
  let effort = "";
  const promptEfforts: string[] = [];
  second = new FakeAcp(replies({
    initialize: REMOTE_INIT,
    "session/new": { ...NEW_SESSION, sessionId: SECOND, _meta: undefined },
    "session/set_model": () => {
      effort = "high";
      return {};
    },
    "session/set_config_option": HOLD,
    "session/prompt": (params: Record<string, unknown>) => {
      promptEfforts.push(effort);
      // Step IDs start over in the new conversation.
      return promptEfforts.length === 1
        ? answerWith(() => second, "Understood.", seedUsage, "step-1")(params)
        : answerWith(() => second, "Done.", { inputTokens: 400, outputTokens: 10 }, "step-2")(params);
    },
  }));
  second.pid = 6262;
  let paidChecks = 0;
  second.readLoginBilling = async () => {
    paidChecks++;
    return "api";
  };
  const residentMcp = pinned();
  const { handle, events, starts } = await launchOn([first, second], { residentMcp });

  await handle.setEffort!("low");
  const compacted = handle.compact!("Keep the release plan.");
  await until(() => second.calls("session/set_config_option").length === 1, "replacement effort request");
  const request = second.calls("session/set_config_option")[0]!;
  assert.deepEqual(request.params, { sessionId: SECOND, configId: "thought_level", value: "low" });
  assert.equal(second.calls("session/prompt").length, 0, "the seed waits for effort confirmation");
  effort = (request.params as { value: string }).value;
  second.answer(request.id as number, { configOptions: [{ id: "thought_level", currentValue: effort }] });
  const result = await compacted;
  assert.equal(paidChecks, 1, "the tierless replacement checks its own login");
  assert.deepEqual(result, {
    contextTokens: 1_200 + 200 + 50 + 30,
    contextWindow: agyContextWindowSize("gemini-4-neon-high"),
  });

  const asked = (first.calls("session/prompt")[0]!.params as { prompt: Array<{ text: string }> }).prompt[0]!.text;
  assert.match(asked, /compacting this conversation/);
  assert.match(asked, /Focus: Keep the release plan\./);
  const seeded = (second.calls("session/prompt")[0]!.params as { prompt: Array<{ text: string }> }).prompt[0]!.text;
  assert.match(seeded, /SUMMARY: ship the parser\./);
  assert.deepEqual(promptEfforts, ["low"]);
  // A second process with the same argv, and fresh credentials for it.
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1], starts[0]);
  assert.equal(residentMcp.starts, 2);
  assert.deepEqual(second.calls("session/set_model").at(-1)!.params, { sessionId: SECOND, modelId: "gemini-4-neon-high" });
  // The old process, and every server it started, is gone; the session is not.
  assert.equal(first.closed, true);
  await until(() => kinds(events, "compacted").length === 1, "compacted");
  const rebound = kinds(events, "bound").at(-1) as Extract<SdkEvent, { kind: "bound" }>;
  assert.equal(rebound.agentSessionId, SECOND);
  assert.equal(rebound.effort, "low");
  assert.equal(rebound.cleared, undefined, "a compaction keeps the card's note, queue and goal");
  await until(() => kinds(events, "turn_done").length === 2, "the summary's and the seed's turn ends");
  assert.equal(kinds(events, "exited").length, 0);
  assert.equal(handle.recoveryProcessId, 6262);
  // Work continues on the new process.
  await handle.send({ text: "next iteration" });
  assert.deepEqual(second.calls("session/prompt")[1]!.params, {
    sessionId: SECOND, prompt: [{ type: "text", text: "next iteration" }],
  });
  assert.deepEqual(promptEfforts, ["low", "low"]);
  assert.equal(first.calls("session/prompt").length, 1);
  await until(() => kinds(events, "turn_done").length === 3, "the replacement's follow-up turn");
  const [summary, seed, followUp] = events.filter(e => e.kind === "turn_done").map(e => e.usage);
  assert.equal(summary?.turnId, `${SESSION}:step-1`);
  assert.equal(summary?.quotaOnly, true);
  assert.equal(summary?.costUsd, null);
  assert.equal(summary?.models?.[0]?.apiEquivalent, undefined);
  // Neon bills cache writes as input and cache reads at the discounted rate.
  const seedCost = ((1_200 + 50) * 3 + 200 * 0.15 + 30 * 15) / 1_000_000;
  const followUpCost = (400 * 3 + 10 * 15) / 1_000_000;
  for (const [usage, step, costUsd] of [[seed, "step-1", seedCost], [followUp, "step-2", followUpCost]] as const) {
    assert.equal(usage?.turnId, `${SECOND}:${step}`);
    assert.equal(usage?.quotaOnly, undefined);
    assert.equal(usage?.costUsd, costUsd);
    assert.deepEqual(usage?.models?.[0]?.apiEquivalent, { costUsd, pricingVersion: GEMINI_PRICE_VERSION });
  }
  await handle.stop();
});

test("compaction seeds the summary with standing instructions when the replacement lacks append", async () => {
  const standing = "Always run the linter.";
  let first!: FakeAcp;
  let second!: FakeAcp;
  first = new FakeAcp(replies({
    "session/prompt": answerWith(() => first, "SUMMARY", { inputTokens: 10, outputTokens: 1 }),
  }));
  second = new FakeAcp(replies({
    initialize: withoutStandingAppend(INIT),
    "session/new": { ...NEW_SESSION, sessionId: SECOND },
    "session/prompt": answerWith(() => second, "acknowledged", { inputTokens: 10, outputTokens: 1 }),
  }));
  const { handle } = await launchOn([first, second], { standingInstructions: standing });
  await handle.compact!("");
  assert.equal((second.calls("session/new")[0]!.params as Record<string, unknown>)._meta, undefined);
  const seed = second.calls("session/prompt")[0]!.params as { prompt: Array<{ text: string }> };
  assert.equal(seed.prompt[0]?.text, `${operatorInputGuidance()}\n\n${standing}`);
  assert.match(seed.prompt[1]!.text, /SUMMARY/);
  await handle.stop();
});

test("a message sent while a compaction runs is queued and runs in the compacted session", async () => {
  let first!: FakeAcp;
  let second!: FakeAcp;
  first = new FakeAcp(replies({
    "session/prompt": (p: Record<string, unknown>) => {
      first.update(p.sessionId as string, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SUMMARY" } });
      return HOLD;
    },
  }));
  second = new FakeAcp(replies({
    "session/new": { ...NEW_SESSION, sessionId: SECOND },
    "session/prompt": answerWith(() => second, "ok", { inputTokens: 10, outputTokens: 1 }),
  }));
  const { handle } = await launchOn([first, second], {});
  const compacted = handle.compact!("");
  await until(() => first.prompts.length === 1, "the summary turn");
  assert.equal(await handle.send({ text: "while compacting" }), "queued");
  first.finishPrompt({ stopReason: "end_turn" });
  await compacted;
  await until(() => second.calls("session/prompt").length === 2, "the queued message");
  const texts = second.calls("session/prompt").map((c) => (c.params as { prompt: Array<{ text: string }> }).prompt.at(-1)!.text);
  assert.match(texts[0]!, /SUMMARY/);
  assert.equal(texts[1], "while compacting");
  assert.equal(first.calls("session/prompt").length, 1, "nothing reached the process being replaced");
  await handle.stop();
});

test("a compaction whose summary turn fails leaves the session where it was", async () => {
  let first!: FakeAcp;
  first = new FakeAcp(replies({ "session/prompt": new Fail(-32603, "Internal error", { details: "boom" }) }));
  const { handle, events, starts } = await launchOn([first], {});
  await assert.rejects(handle.compact!("focus"), /agy: boom/);
  assert.equal(starts.length, 1);
  assert.equal(first.closed, false);
  assert.equal(kinds(events, "compacted").length, 0);
  await handle.stop();
});

test("a summary agy cut off at its token limit is refused before any new process starts", async () => {
  let first!: FakeAcp;
  first = new FakeAcp(replies({
    "session/prompt": (p: Record<string, unknown>) => {
      first.update(p.sessionId as string, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SUMMARY: half of" } });
      return { stopReason: "max_tokens" };
    },
  }));
  const { handle, events, starts } = await launchOn([first], {});
  await assert.rejects(handle.compact!("focus"), /did not finish the summary \(max_tokens\)/);
  assert.equal(starts.length, 1);
  assert.equal(first.closed, false);
  assert.equal(kinds(events, "compacted").length, 0);
  await handle.stop();
});

test("agy's quota refusal preserves the existing conversation even if it reports usage", async () => {
  for (const usage of [undefined, { inputTokens: 10, outputTokens: 1 }]) {
    let first!: FakeAcp;
    first = new FakeAcp(replies({
      "session/prompt": answerWith(() => first, QUOTA_TEXT, usage),
    }));
    const { handle, starts } = await launchOn([first], {});
    await assert.rejects(handle.compact!("focus"), /agy: .*Individual quota reached/);
    assert.equal(starts.length, 1);
    assert.equal(first.closed, false);
    await handle.stop();
  }
});

test("a completed summary can mention a quota warning without refusing compaction", async () => {
  let first!: FakeAcp;
  let second!: FakeAcp;
  first = new FakeAcp(replies({
    "session/prompt": answerWith(() => first, `Earlier agy replied "${QUOTA_TEXT.trim()}". Continue from the patch.`, {
      inputTokens: 10, outputTokens: 1,
    }),
  }));
  second = new FakeAcp(replies({
    "session/new": { ...NEW_SESSION, sessionId: SECOND },
    "session/prompt": answerWith(() => second, "acknowledged", { inputTokens: 10, outputTokens: 1 }),
  }));
  const { handle } = await launchOn([first, second], {});
  await handle.compact!("focus");
  const seed = second.calls("session/prompt")[0]!.params as { prompt: Array<{ text: string }> };
  assert.match(seed.prompt[0]!.text, /Continue from the patch/);
  await handle.stop();
});

test("a summary turn's capacity failure fails the compaction and arms no ordinary retry", async () => {
  const first = new FakeAcp(replies({ "session/prompt": new Fail(429, "Rate limit exceeded. Try again later.") }));
  const { handle, events, starts } = await launchOn([first], {});
  await assert.rejects(handle.compact!("focus"), /Rate limit exceeded/);
  await until(() => kinds(events, "turn_done").length === 1, "the summary's turn_done");
  const done = kinds(events, "turn_done")[0] as Extract<SdkEvent, { kind: "turn_done" }>;
  assert.equal(done.failure, undefined, "the supervisor's capacity continuation is not armed for a maintenance turn");
  assert.equal(starts.length, 1);
  await handle.stop();
});

test("compaction skips the seed and keeps the original conversation when the replacement process rejects effort", async () => {
  let first!: FakeAcp;
  let effort = "";
  const promptEfforts: string[] = [];
  first = new FakeAcp(replies({
    initialize: REMOTE_INIT,
    "session/set_model": () => {
      effort = "high";
      return {};
    },
    "session/set_config_option": ({ value }: Record<string, unknown>) => {
      effort = String(value);
      return { configOptions: [{ id: "thought_level", currentValue: effort }] };
    },
    "session/prompt": (params: Record<string, unknown>) => {
      promptEfforts.push(effort);
      const text = promptEfforts.length === 1 ? "SUMMARY: ship the parser." : "Continuing the release.";
      return answerWith(() => first, text, { inputTokens: 10, outputTokens: 3 })(params);
    },
  }));
  const second = new FakeAcp(replies({
    initialize: REMOTE_INIT,
    "session/new": { ...NEW_SESSION, sessionId: SECOND },
    "session/set_config_option": new Fail(-32602, "Replacement effort unavailable"),
    "session/prompt": new Fail(-32603, "Unexpected seed prompt"),
  }));
  const { handle, events } = await launchOn([first, second], { residentMcp: pinned(), effort: "low" });
  try {
    await assert.rejects(handle.compact!("focus"), /agy could not set low effort: Replacement effort unavailable/);
    assert.deepEqual(second.calls("session/set_config_option").map(m => m.params), [
      { sessionId: SECOND, configId: "thought_level", value: "low" },
    ]);
    assert.equal(second.calls("session/prompt").length, 0);
    assert.equal(second.closed, true);
    assert.equal(first.closed, false);

    await handle.send({ text: "carry on" });
    await until(() => kinds(events, "turn_done").length === 2, "summary and follow-up on the original process");
    assert.deepEqual(first.calls("session/prompt")[1]!.params, {
      sessionId: SESSION, prompt: [{ type: "text", text: "carry on" }],
    });
    assert.deepEqual(promptEfforts, ["low", "low"]);
    const followUp = events.filter(e => e.kind === "turn_done")[1]!;
    assert.equal(followUp.failure, undefined);
    assert.equal(followUp.usage?.output, 3);
    assert.equal(kinds(events, "compacted").length, 0);
    assert.deepEqual(events.filter(e => e.kind === "bound").map(e => [e.agentSessionId, e.effort]), [[SESSION, "low"]]);
  } finally {
    await handle.stop();
  }
});

test("compaction restores the original Google conversation and quota-only billing when the paid replacement refuses its seed", async () => {
  let first!: FakeAcp;
  first = new FakeAcp(replies({
    initialize: REMOTE_INIT,
    "session/prompt": answerWith(() => first, "SUMMARY: ship the parser.", { inputTokens: 90_000, outputTokens: 400 }, "step-1"),
  }));
  const steps: string[] = [];
  const second = new FakeAcp(replies({
    initialize: REMOTE_INIT,
    "session/new": { ...NEW_SESSION, sessionId: SECOND, _meta: undefined },
    "session/prompt": () => {
      steps.push("reject seed");
      return new Fail(-32603, "Internal error", { details: "seed refused" });
    },
  }));
  second.readLoginBilling = async () => {
    steps.push("paid login");
    return "api";
  };
  const { handle, events } = await launchOn([first, second], { residentMcp: pinned() });
  try {
    await assert.rejects(handle.compact!("focus"), /seed refused/);
    assert.deepEqual(steps, ["paid login", "reject seed"]);
    assert.equal(first.closed, false, "the original process is still the session's");
    assert.equal(second.closed, true, "the refused candidate and its servers are gone");
    assert.equal(kinds(events, "compacted").length, 0);
    assert.deepEqual(events.filter(e => e.kind === "bound").map(e => e.agentSessionId), [SESSION]);

    first.replies["session/prompt"] = answerWith(() => first, "Continuing.", { inputTokens: 400, outputTokens: 10 }, "step-2");
    await handle.send({ text: "carry on" });
    await until(() => kinds(events, "turn_done").length === 2, "summary and follow-up after seed refusal");
    assert.equal(first.calls("session/prompt").length, 2);
    assert.deepEqual(first.calls("session/prompt")[1]!.params, {
      sessionId: SESSION, prompt: [{ type: "text", text: "carry on" }],
    });
    const [summary, followUp] = events.filter(e => e.kind === "turn_done").map(e => e.usage);
    assert.equal(summary?.turnId, `${SESSION}:step-1`);
    assert.equal(summary?.quotaOnly, true);
    assert.equal(followUp?.turnId, `${SESSION}:step-2`);
    assert.equal(followUp?.quotaOnly, true);
    assert.equal(followUp?.costUsd, null);
    assert.equal(followUp?.models?.[0]?.modelId, "gemini-4-neon-high");
    assert.equal(followUp?.models?.[0]?.apiEquivalent, undefined);
  } finally {
    await handle.stop();
  }
});

test("a compaction whose new process never answers is closed when it stalls, and queued work runs", async () => {
  process.env.MISSION_RESIDENT_COMPACTION_STALL_MS = "100";
  try {
    let first!: FakeAcp;
    first = new FakeAcp(replies({
      initialize: REMOTE_INIT,
      "session/prompt": answerWith(() => first, "SUMMARY", { inputTokens: 10, outputTokens: 1 }),
    }));
    const second = new FakeAcp(replies({ initialize: REMOTE_INIT, "session/new": HOLD }));
    const { handle } = await launchOn([first, second], { residentMcp: pinned() });
    const compacted = handle.compact!("focus");
    await until(() => second.calls("session/new").length === 1, "the candidate's session/new");
    assert.equal(await handle.send({ text: "queued behind it" }), "queued");
    await assert.rejects(compacted, /made no progress/);
    assert.equal(second.closed, true);
    assert.equal(first.closed, false);
    await until(() => first.calls("session/prompt").length === 2, "the queued message on the original process");
    await handle.stop();
  } finally {
    delete process.env.MISSION_RESIDENT_COMPACTION_STALL_MS;
  }
});

test("a stall while the new process is still starting discards it once it starts, and queued work runs", async () => {
  process.env.MISSION_RESIDENT_COMPACTION_STALL_MS = "100";
  try {
    let first!: FakeAcp;
    first = new FakeAcp(replies({
      initialize: REMOTE_INIT,
      "session/prompt": answerWith(() => first, "SUMMARY", { inputTokens: 10, outputTokens: 1 }),
    }));
    const second = new FakeAcp(replies({ initialize: REMOTE_INIT, "session/new": { ...NEW_SESSION, sessionId: SECOND } }));
    let startSecond!: (acp: FakeAcp) => void;
    const slow = new Promise<FakeAcp>((resolve) => { startSecond = resolve; });
    const { handle, starts } = await launchOn([first, slow], { residentMcp: pinned() });
    const compacted = handle.compact!("focus");
    await until(() => starts.length === 2, "the candidate's start");
    assert.equal(await handle.send({ text: "queued behind it" }), "queued");
    // The stall fires with no candidate to close; the candidate arrives only afterwards.
    await new Promise((resolve) => setTimeout(resolve, 300));
    startSecond(second);
    await assert.rejects(compacted, /made no progress/);
    assert.equal(second.calls("session/new").length, 0, "the late candidate is never given a session");
    assert.equal(second.closed, true, "and is closed");
    assert.equal(first.closed, false);
    await until(() => first.calls("session/prompt").length === 2, "the queued message on the original process");
    await handle.stop();
  } finally {
    delete process.env.MISSION_RESIDENT_COMPACTION_STALL_MS;
  }
});

test("a stop while the new process is still being configured closes both processes", async () => {
  let first!: FakeAcp;
  first = new FakeAcp(replies({
    initialize: REMOTE_INIT,
    "session/prompt": answerWith(() => first, "SUMMARY", { inputTokens: 10, outputTokens: 1 }),
  }));
  const second = new FakeAcp(replies({
    initialize: REMOTE_INIT,
    "session/new": { ...NEW_SESSION, sessionId: SECOND },
    "session/set_model": HOLD,
  }));
  const { handle, events, drained } = await launchOn([first, second], { residentMcp: pinned() });
  const compacted = handle.compact!("focus");
  await until(() => second.calls("session/set_model").length === 1, "the candidate's configuration");
  await handle.stop();
  await assert.rejects(compacted);
  assert.equal(first.closed, true, "the old process is not put back after the stop");
  assert.equal(second.closed, true);
  await drained;
  assert.equal(kinds(events, "exited").length, 1);
});

test("a resident's clear starts a new process, since its credentials served the old session", async () => {
  const first = new FakeAcp(replies({ initialize: REMOTE_INIT }));
  const second = new FakeAcp(replies({ initialize: REMOTE_INIT, "session/new": { ...NEW_SESSION, sessionId: SECOND } }));
  const residentMcp = pinned();
  const { handle, events } = await launchOn([first, second], { residentMcp });
  await handle.clearContext!();
  assert.equal(residentMcp.starts, 2);
  assert.equal(first.closed, true);
  assert.equal(first.calls("session/new").length, 1);
  await until(() => kinds(events, "bound").length === 2, "the rebind");
  const rebound = kinds(events, "bound").at(-1) as Extract<SdkEvent, { kind: "bound" }>;
  assert.equal(rebound.cleared, true);
  assert.equal(kinds(events, "exited").length, 0);
  await handle.stop();
});

test("a failed process replacement restores the original session's mode confirmation requirement", async (t) => {
  const first: FakeAcp = new FakeAcp(replies({
    initialize: REMOTE_INIT,
    "session/set_mode": ({ modeId }: Record<string, unknown>) => {
      if (modeId === "plan") return CONFIRM_MODE;
      first.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "plan" });
      return {};
    },
    "session/set_config_option": { configOptions: [{ id: "mode", currentValue: "auto" }] },
  }));
  const second = new FakeAcp(replies({
    initialize: REMOTE_INIT,
    "session/new": { ...NEW_SESSION, sessionId: SECOND },
    "session/set_mode": new Fail(-32602, "Plan mode is unavailable"),
  }));
  const { handle, events, starts } = await launchOn([first, second], { residentMcp: pinned(), permissionMode: "plan" });
  t.after(() => handle.stop());
  await assert.rejects(handle.setPermissionMode!("auto"), /Antigravity reported Plan instead of Auto/);
  await assert.rejects(handle.clearContext!(), /Plan approvals/);
  assert.equal(starts.length, 2);
  assert.equal(first.closed, false);
  assert.equal(second.closed, true);
  assert.equal(kinds(events, "bound").length, 1);
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "plan" });
  await assert.rejects(handle.setPermissionMode!("plan"), /Antigravity reported Auto instead of Plan/);
  assert.deepEqual(first.calls("session/set_config_option").map(call => call.params), [
    { sessionId: SESSION, configId: "mode", value: "plan" },
  ]);
  await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "auto", "the restored session's correlated reply");
});

// ---- approval modes --------------------------------------------------------------------

const UNAVAILABLE = new Fail(-32603, "Internal error", { details: "That mode is unavailable here." });

test("the opening prompt waits for agy to confirm Auto, without launching in bypass", async (t) => {
  const server = new FakeAcp(replies({
    "session/set_mode": HOLD,
    "session/prompt": { stopReason: "end_turn" },
  }));
  t.after(() => server.close());
  const opening = launch(server, { permissionMode: "auto", prompt: "Check the worktree" });
  // Observe a launch failure even if an assertion fails before we release the mode reply.
  void opening.catch(() => {});

  await until(() => server.calls("session/set_mode").length === 1, "the Auto request");
  const mode = server.calls("session/set_mode")[0]!;
  assert.deepEqual(mode.params, { sessionId: SESSION, modeId: "auto" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(server.calls("session/prompt").length, 0, "a sent request is not an acknowledgement");

  server.answer(mode.id as number, {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(server.calls("session/prompt").length, 0, "an empty acknowledgement does not confirm the mode");
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
  const { handle, connected } = await opening;
  assert.deepEqual(connected.args, []);
  assert.deepEqual(server.calls("session/prompt").map((call) => call.params), [
    { sessionId: SESSION, prompt: [{ type: "text", text: "Check the worktree" }] },
  ]);
  await handle.stop();
});

test("Auto refused at launch keeps Default for the opening turn and reports the reason when it settles", async (t) => {
  for (const [label, overrides] of [
    ["refused by set_mode", { "session/set_mode": UNAVAILABLE }],
    [
      "not offered",
      {
        "session/new": {
          ...NEW_SESSION,
          sessionId: SESSION,
          modes: {
            currentModeId: "default",
            availableModes: (NEW_SESSION.modes as { availableModes: Array<{ id: string }> }).availableModes.filter((m) => m.id !== "auto"),
          },
        },
      },
    ],
  ] as const) {
    await t.test(label, async () => {
      const server = new FakeAcp(replies(overrides as Record<string, Reply>));
      server.replies["session/prompt"] = acceptAndHold(() => server);
      const { handle, events, connected } = await launch(server, { permissionMode: "auto", prompt: "go" });
      try {
        assert.deepEqual(connected.args, []);
        assert.deepEqual(server.calls("session/set_mode").map((call) => call.params),
          label === "not offered" ? [] : [{ sessionId: SESSION, modeId: "auto" }]);
        assert.equal(server.calls("session/prompt").length, 1);
        await until(() => kinds(events, "bound").length === 1, "the bound mode");
        assert.equal(events.find((event) => event.kind === "bound")?.permissionMode, "default");
        await until(() => kinds(events, "permission_mode").length === 1, "the reported fallback mode");
        assert.deepEqual(kinds(events, "permission_mode"), [{ kind: "permission_mode", mode: "default" }]);
        assert.equal(settledWith(events, /kept/), false);
        assert.equal(kinds(events, "permission_mode_fallback").length, 0);
        server.finishPrompt();
        const notice = label === "not offered"
          ? /^agy kept Default approvals instead of Auto: .*does not offer that mode here/
          : /^agy kept Default approvals instead of Auto: .*unavailable here/;
        await until(() => settledWith(events, notice), "the approval mode notice");
        assert.match(events.find((event) => event.kind === "permission_mode_fallback")?.message ?? "", notice);
      } finally {
        await handle.stop();
      }
    });
  }
});

test("Auto refusal with an unknown starting mode fails before the opening prompt", async (t) => {
  const server = new FakeAcp(replies({
    "session/new": {
      ...NEW_SESSION,
      sessionId: SESSION,
      modes: { ...(NEW_SESSION.modes as object), currentModeId: "future-mode" },
    },
    "session/set_mode": UNAVAILABLE,
    "session/prompt": { stopReason: "end_turn" },
  }));
  t.after(() => server.close());

  await assert.rejects(
    launch(server, { permissionMode: "auto", prompt: "Check the worktree" }),
    /could not switch this session to Auto approvals: That mode is unavailable here/,
  );
  assert.deepEqual(server.calls("session/set_mode").map((call) => call.params), [{ sessionId: SESSION, modeId: "auto" }]);
  assert.equal(server.calls("session/prompt").length, 0);
  assert.equal(server.closed, true);
});

test("a refused mode that would leave the session LESS restrictive fails the launch", async () => {
  const server = new FakeAcp(replies({ "session/set_mode": UNAVAILABLE }));
  await assert.rejects(launch(server, { permissionMode: "plan", prompt: "Review the worktree" }), /could not switch this session to Plan approvals/);
  assert.equal(server.calls("session/prompt").length, 0);
  assert.equal(server.closed, true);
});

test("a live mode change maps onto agy's modes and never degrades: a refusal reaches the operator", async () => {
  const server = new FakeAcp(replies());
  const { handle } = await launch(server);
  for (const [mode, modeId] of [["acceptEdits", "accept-edits"], ["plan", "plan"], ["auto", "auto"], ["default", "default"]] as const) {
    await handle.setPermissionMode!(mode);
    assert.deepEqual(server.calls("session/set_mode").at(-1)!.params, { sessionId: SESSION, modeId });
  }
  server.replies["session/set_config_option"] = UNAVAILABLE;
  await assert.rejects(handle.setPermissionMode!("acceptEdits"), /refused Accept edits approvals: That mode is unavailable here/);
  assert.deepEqual(server.calls("session/set_config_option")[0]?.params, {
    sessionId: SESSION, configId: "mode", value: "accept-edits",
  });
  await assert.rejects(handle.setPermissionMode!("dontAsk" as never), /no approval mode/);
  await assert.rejects(handle.setPermissionMode!("bypassPermissions"), /only from launch/);
});

test("a live mode change tracks later mode notifications only for the bound conversation", async () => {
  const server = new FakeAcp(replies());
  const { handle, events } = await launch(server);
  await handle.setPermissionMode!("auto");
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
  server.update("different-session", { sessionUpdate: "current_mode_update", currentModeId: "plan" });
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "accept-edits" });
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "custom-policy" });
  await until(() => kinds(events, "permission_mode").length === 4, "agy's effective mode clears");
  assert.deepEqual(kinds(events, "permission_mode"), [
    { kind: "permission_mode", mode: "default" },
    { kind: "permission_mode", mode: "auto" },
    { kind: "permission_mode", mode: "acceptEdits" },
    { kind: "permission_mode", mode: null },
  ]);
});

test("a live mode report during launch configuration supersedes the open reply", async (t) => {
  const billingRead = deferred();
  const finishBilling = deferred();
  const server = new FakeAcp(replies({
    "session/new": {
      ...NEW_SESSION, sessionId: SESSION, _meta: undefined,
      configOptions: [{ id: "mode", currentValue: "auto" }],
    },
    "session/set_config_option": HOLD,
  }));
  server.readLoginBilling = async () => {
    billingRead.resolve();
    await finishBilling.promise;
    return "unknown";
  };
  t.after(() => server.close());
  const opening = launch(server, { permissionMode: "auto" });
  await billingRead.promise;
  server.update(SESSION, {
    sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "plan" }],
  });
  await new Promise(resolve => setImmediate(resolve));
  finishBilling.resolve();
  await until(() => server.calls("session/set_config_option").length === 1, "Auto checked against the updated Plan mode");
  const call = server.calls("session/set_config_option")[0]!;
  assert.deepEqual(call.params, { sessionId: SESSION, configId: "mode", value: "auto" });
  assert.equal(await Promise.race([opening, new Promise(resolve => setImmediate(() => resolve("waiting")))]), "waiting");
  server.answer(call.id as number, { configOptions: [{ id: "mode", currentValue: "plan" }] });
  const { events } = await opening;
  await until(() => kinds(events, "permission_mode").length === 1, "the bound mode");
  assert.equal(kinds(events, "bound").length, 1);
  assert.deepEqual(kinds(events, "permission_mode"), [{ kind: "permission_mode", mode: "plan" }]);
});

test("reselecting confirmed Auto on a legacy session needs no ACP write", async (t) => {
  const server = new FakeAcp(replies());
  const { handle, events } = await launch(server);
  t.after(() => handle.stop());
  assert.equal(await handle.setPermissionMode!("auto"), "reported");
  await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "auto", "confirmed Auto");
  assert.equal(await handle.setPermissionMode!("auto"), "reported");
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "auto" });
  assert.deepEqual(server.calls("session/set_mode").map(call => call.params), [{ sessionId: SESSION, modeId: "auto" }]);
  assert.equal(server.calls("session/set_config_option").length, 0);
});

test("a duplicate Auto report cannot confirm a legacy selection after switching away", async (t) => {
  const staleAuto = { sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "auto" }] };
  let autoWrites = 0;
  const server: FakeAcp = new FakeAcp(replies({
    "session/set_mode": ({ modeId }: Record<string, unknown>, id: number) => {
      if (modeId !== "auto" || ++autoWrites === 1) return CONFIRM_MODE;
      server.answer(id, {});
      server.update(SESSION, staleAuto);
      return HOLD;
    },
    "session/set_config_option": () => {
      server.update(SESSION, staleAuto);
      return new Fail(-32601, "Method not found");
    },
  }));
  const { handle, events } = await launch(server);
  t.after(() => handle.stop());
  assert.equal(await handle.setPermissionMode!("auto"), "reported");
  assert.equal(await handle.setPermissionMode!("plan"), "reported");
  await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "plan", "confirmed Plan");
  const beforeRetry = events.length;

  const recovery = /Start a new Gemini session in the mode you need/;
  await assert.rejects(handle.setPermissionMode!("auto"), recovery);
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(kinds(events.slice(beforeRetry), "permission_mode"), [{ kind: "permission_mode", mode: null }]);
  await assert.rejects(handle.setPermissionMode!("auto"), recovery);

  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "plan" });
  await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "plan", "the latest confirmed Plan is visible again");
  assert.equal(await handle.setPermissionMode!("plan"), "reported");
  assert.deepEqual(server.calls("session/set_mode").map(call => call.params), [
    { sessionId: SESSION, modeId: "auto" },
    { sessionId: SESSION, modeId: "plan" },
  ]);
  assert.deepEqual(server.calls("session/set_config_option").map(call => call.params), [
    { sessionId: SESSION, configId: "mode", value: "auto" },
    { sessionId: SESSION, configId: "mode", value: "auto" },
  ]);
});

for (const update of [
  { sessionUpdate: "current_mode_update", currentModeId: "plan" },
  { sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "plan" }] },
]) {
  test(`a conflicting ${update.sessionUpdate} received after the correlated reply keeps the later mode`, async (t) => {
    const server = new FakeAcp(replies({
      "session/new": { ...RECORDED_NEW_SESSION, sessionId: SESSION },
      "session/set_config_option": HOLD,
    }));
    const { handle, events } = await launch(server);
    t.after(() => handle.stop());
    const request = AppServerClient.prototype.request;
    t.mock.method(AppServerClient.prototype, "request", function (
      this: InstanceType<typeof AppServerClient>,
      ...args: Parameters<typeof request>
    ) {
      const reply = request.apply(this, args);
      if (args[0] !== "session/set_config_option") return reply;
      return reply.then(async result => {
        // Let both frames reach the driver before the awaiting mode switch resumes.
        await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "plan", "the later Plan notification");
        return result;
      });
    });
    const change = handle.setPermissionMode!("auto");
    const refused = assert.rejects(change, /Antigravity reported Plan instead of Auto/);
    await until(() => server.calls("session/set_config_option").length === 1, "the mode configuration write");
    const call = server.calls("session/set_config_option")[0]!;
    server.answer(call.id as number, { configOptions: [{ id: "mode", currentValue: "auto" }] });
    server.update(SESSION, update);
    await refused;
    assert.deepEqual(kinds(events, "permission_mode").slice(-2), [
      { kind: "permission_mode", mode: "auto" },
      { kind: "permission_mode", mode: "plan" },
    ]);
  });
}

for (const [requested, requestedLabel, observed, observedLabel] of [
  ["auto", "Auto", "plan", "Plan"],
  ["plan", "Plan", "auto", "Auto"],
] as const) {
  test(`a live request for ${requestedLabel} fails when agy reports ${observedLabel} before acknowledging it`, async () => {
    const server = new FakeAcp(replies({ "session/set_mode": HOLD }));
    const { handle, events } = await launch(server);
    const changing = handle.setPermissionMode!(requested);
    const call = server.calls("session/set_mode")[0]!;
    assert.deepEqual(call.params, { sessionId: SESSION, modeId: requested });
    server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: observed });
    await until(() => kinds(events, "permission_mode").length === 2, `${observedLabel} reported before the response`);
    server.answer(call.id as number, {});
    await assert.rejects(changing, new RegExp(`Antigravity reported ${observedLabel} instead of ${requestedLabel}`));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(kinds(events, "permission_mode"), [
      { kind: "permission_mode", mode: "default" },
      { kind: "permission_mode", mode: observed },
    ]);
  });
}

test("a live Plan request waits for the mode report after acknowledgement and refuses Auto", async () => {
  const server = new FakeAcp(replies({ "session/set_mode": HOLD }));
  const { handle, events } = await launch(server);
  const changing = handle.setPermissionMode!("plan");
  const observed = changing.then(() => "applied", () => "refused");
  server.answer(server.calls("session/set_mode")[0]!.id as number, {});
  // Let the RPC acknowledgement reach the driver before sending the independent mode report.
  const afterAck = await Promise.race([observed, new Promise(resolve => setImmediate(() => resolve("waiting")))]);
  assert.equal(afterAck, "waiting");
  assert.deepEqual(kinds(events, "permission_mode"), [{ kind: "permission_mode", mode: "default" }]);
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "accept-edits" });
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
  await assert.rejects(changing, /Antigravity reported Auto instead of Plan/);
  await until(() => kinds(events, "permission_mode").length === 3, "the observed Auto mode");
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "auto" });
});

for (const report of [
  { sessionUpdate: "current_mode_update", currentModeId: "plan" },
  { sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "plan" }] },
]) {
  test(`a matching ${report.sessionUpdate} alone completes a legacy switch after an empty acknowledgement`, async (t) => {
    const server = new FakeAcp(replies({ "session/set_mode": HOLD }));
    const { handle, events } = await launch(server);
    t.after(() => handle.stop());
    const changing = handle.setPermissionMode!("plan");
    server.answer(server.calls("session/set_mode")[0]!.id as number, {});
    const afterAck = await Promise.race([changing, new Promise(resolve => setImmediate(() => resolve("waiting")))]);
    assert.equal(afterAck, "waiting");
    assert.deepEqual(kinds(events, "permission_mode"), [{ kind: "permission_mode", mode: "default" }]);
    server.update(SESSION, report);
    assert.equal(await changing, "reported");
    await until(() => kinds(events, "permission_mode").length === 2, "the observed Plan mode");
    assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "plan" });
  });
}

test("a matching Auto report before the legacy acknowledgement confirms the switch once acknowledged", async (t) => {
  const server = new FakeAcp(replies({ "session/set_mode": HOLD }));
  const { handle, events } = await launch(server);
  t.after(() => handle.stop());
  const changing = handle.setPermissionMode!("auto");
  const call = server.calls("session/set_mode")[0]!;
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
  await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "auto", "Auto reported before the response");
  const settledOrWaiting = () => Promise.race([changing, new Promise(resolve => setImmediate(() => resolve("waiting")))]);
  assert.equal(await settledOrWaiting(), "waiting");

  server.answer(call.id as number, {});
  assert.equal(await settledOrWaiting(), "reported");
  assert.equal(await handle.setPermissionMode!("auto"), "reported");
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "auto" });
  assert.deepEqual(server.calls("session/set_mode").map(write => write.params), [{ sessionId: SESSION, modeId: "auto" }]);
  assert.equal(server.calls("session/set_config_option").length, 0);
});

test("a delayed Auto report after a timeout does not decide the next Plan switch", async () => {
  const server = new FakeAcp(replies({ "session/set_mode": {}, "session/set_config_option": HOLD }));
  const { handle, events } = await launch(server);
  await assert.rejects(handle.setPermissionMode!("auto"), /Antigravity did not report the active mode/);
  const changing = handle.setPermissionMode!("plan");
  const outcome = changing.then(() => "applied", () => "refused");
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
  const barrier = server.request("test/barrier", {});
  await until(() => server.responseTo(barrier) !== undefined, "the delayed Auto report reached the driver");
  assert.equal(handle.getEffectivePermissionMode?.(), null);
  const afterAuto = await Promise.race([outcome, new Promise(resolve => setImmediate(() => resolve("waiting")))]);
  assert.equal(afterAuto, "waiting");
  const configCall = server.calls("session/set_config_option")[0]!;
  assert.deepEqual(configCall.params, { sessionId: SESSION, configId: "mode", value: "plan" });
  server.answer(configCall.id as number, { configOptions: [{ id: "mode", currentValue: "plan" }] });
  assert.equal(await changing, "reported");
  await until(() => kinds(events, "permission_mode").length === 3, "the observed Plan mode");
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "plan" });
});

test("returning to a previously confirmed mode after an unconfirmed switch still requires an ACP write", async () => {
  const server = new FakeAcp(replies({
    "session/set_config_option": { configOptions: [{ id: "mode", currentValue: "plan" }] },
  }));
  const { handle, events } = await launch(server);
  assert.equal(await handle.setPermissionMode!("auto"), "reported");
  await until(() => kinds(events, "permission_mode").length === 2, "the original Auto confirmation");
  server.replies["session/set_mode"] = () => {
    server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
    return {};
  };
  await assert.rejects(handle.setPermissionMode!("plan"), /Antigravity reported Auto instead of Plan/);
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "auto" });
  await assert.rejects(handle.setPermissionMode!("auto"), /Antigravity reported Plan instead of Auto/);
  assert.deepEqual(server.calls("session/set_config_option")[0]?.params, {
    sessionId: SESSION, configId: "mode", value: "auto",
  });
  await until(() => kinds(events, "permission_mode").length === 3, "Plan reported in the correlated response");
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "plan" });
});

test("a live switch without a mode report fails and clears the effective mode until a report arrives", async () => {
  const server = new FakeAcp(replies({ "session/set_mode": {} }));
  const { handle, events } = await launch(server);
  const changing = handle.setPermissionMode!("plan");
  server.update("different-session", { sessionUpdate: "current_mode_update", currentModeId: "plan" });
  await assert.rejects(changing, /Antigravity did not report the active mode after the change/);
  await until(() => kinds(events, "permission_mode").length === 2, "the effective mode becomes unknown");
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: null });
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
  await until(() => kinds(events, "permission_mode").length === 3, "the late runtime report");
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "auto" });
});

for (const confirmed of [true, false]) {
  test(`a same-mode retry ${confirmed ? "uses the mode in its own response" : "fails without a mode in its own response"}`, async () => {
    const server = new FakeAcp(replies({
      "session/set_mode": {},
      "session/set_config_option": confirmed ? { configOptions: [{ id: "mode", currentValue: "auto" }] } : {},
    }));
    const { handle, events } = await launch(server);
    await assert.rejects(handle.setPermissionMode!("auto"), /Antigravity did not report the active mode/);
    await until(() => kinds(events, "permission_mode").length === 2, "the unconfirmed first switch");
    if (confirmed) {
      assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: null });
      assert.equal(await handle.setPermissionMode!("auto"), "reported");
      await until(() => kinds(events, "permission_mode").length === 3, "Auto reported in the retry response alone");
      assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "auto" });
    } else {
      server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
      await until(() => kinds(events, "permission_mode").length === 3, "a late Auto report visible before the retry");
      await assert.rejects(handle.setPermissionMode!("auto"), /Antigravity did not confirm the active mode in its response/);
      await until(() => kinds(events, "permission_mode").length === 4, "the unconfirmed retry clears the old Auto observation");
      assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: null });
    }
    assert.equal(server.calls("session/set_mode").length, 1);
    assert.deepEqual(server.calls("session/set_config_option")[0]?.params, {
      sessionId: SESSION, configId: "mode", value: "auto",
    });
  });
}

test("a timed-out mode RPC requires confirmation on retry and projects Plan from the response alone", { timeout: 5000 }, async () => {
  const server = new FakeAcp(replies({
    "session/set_mode": HOLD,
    "session/set_config_option": { configOptions: [{ id: "mode", currentValue: "plan" }] },
  }));
  const { handle, events } = await launch(server);
  await assert.rejects(handle.setPermissionMode!("auto"), /Antigravity did not acknowledge the mode change/);
  await until(() => kinds(events, "permission_mode").length === 2, "the timed-out write clears the active mode");
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: null });
  server.answer(server.calls("session/set_mode")[0]!.id as number, {});
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
  await until(() => kinds(events, "permission_mode").length === 3, "the late Auto report");
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "auto" });
  await assert.rejects(handle.setPermissionMode!("auto"), /Antigravity reported Plan instead of Auto/);
  assert.equal(server.calls("session/set_mode").length, 1);
  assert.deepEqual(server.calls("session/set_config_option")[0]?.params, {
    sessionId: SESSION, configId: "mode", value: "auto",
  });
  await until(() => kinds(events, "permission_mode").length === 4, "the correlated Plan response updates the card");
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "plan" });
});

for (const [label, legacyReply, refusal] of [
  ["an RPC timeout", HOLD, /Antigravity did not acknowledge the mode change/],
  ["a report timeout", {}, /Antigravity did not report the active mode/],
] as const) {
  test(`a legacy Auto notification after ${label} cannot overwrite confirmed Plan`, { timeout: 5000 }, async (t) => {
    const server = new FakeAcp(replies({
      "session/set_mode": legacyReply,
      "session/set_config_option": { configOptions: [{ id: "mode", currentValue: "plan" }] },
    }));
    const { handle, events } = await launch(server);
    t.after(() => handle.stop());
    await assert.rejects(handle.setPermissionMode!("auto"), refusal);
    assert.equal(await handle.setPermissionMode!("plan"), "reported");
    await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "plan", "Plan confirmed by its reply");
    const beforeLateReport = events.length;

    server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
    server.update(SESSION, {
      sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "auto" }],
    });
    const barrier = server.request("test/barrier", {});
    await until(() => server.responseTo(barrier) !== undefined, "the pump processed both late notifications");
    assert.deepEqual(kinds(events.slice(beforeLateReport), "permission_mode"), [{ kind: "permission_mode", mode: null }]);
  });
}

for (const report of [
  { sessionUpdate: "current_mode_update", currentModeId: "auto" },
  { sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "auto" }] },
]) {
  for (const outcome of ["successful", "timed-out", "conflicting"] as const) {
    test(`a late ${report.sessionUpdate} from a ${outcome} config write cannot restore Auto after Plan`, { timeout: 5000 }, async (t) => {
      const server = new FakeAcp(replies({
        "session/new": { ...RECORDED_NEW_SESSION, sessionId: SESSION },
        "session/set_config_option": ({ value }: Record<string, unknown>) =>
          value === "auto" && outcome === "timed-out"
            ? HOLD
            : { configOptions: [{ id: "mode", currentValue: outcome === "conflicting" ? "plan" : value }] },
      }));
      const { handle, events } = await launch(server);
      t.after(() => handle.stop());
      const auto = handle.setPermissionMode!("auto");
      if (outcome === "timed-out") {
        await assert.rejects(auto, /Antigravity did not acknowledge the mode change/);
      } else if (outcome === "conflicting") {
        await assert.rejects(auto, /Antigravity reported Plan instead of Auto/);
      } else {
        assert.equal(await auto, "reported");
      }
      if (outcome !== "conflicting") assert.equal(await handle.setPermissionMode!("plan"), "reported");
      await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "plan", "Plan confirmed by its reply");
      const beforeLateReport = events.length;

      server.update(SESSION, report);
      const barrier = server.request("test/barrier", {});
      await until(() => server.responseTo(barrier) !== undefined, "the pump processed the late notification");
      assert.deepEqual(kinds(events.slice(beforeLateReport), "permission_mode"), [{ kind: "permission_mode", mode: null }]);
      const requested = outcome === "conflicting" ? ["auto"] : ["auto", "plan"];
      assert.deepEqual(server.calls("session/set_config_option").map(write => write.params),
        requested.map(value => ({ sessionId: SESSION, configId: "mode", value })));
      assert.equal(server.calls("session/set_mode").length, 0);
    });
  }
}

for (const report of [
  { sessionUpdate: "current_mode_update", currentModeId: "plan" },
  { sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "plan" }] },
]) {
  test(`a delayed ${report.sessionUpdate} from a conflicting reply cannot restore its reported Plan over Accept edits`, async (t) => {
    const server = new FakeAcp(replies({
      "session/new": { ...RECORDED_NEW_SESSION, sessionId: SESSION },
      "session/set_config_option": ({ value }: Record<string, unknown>) => ({
        configOptions: [{ id: "mode", currentValue: value === "auto" ? "plan" : value }],
      }),
    }));
    const { handle, events } = await launch(server);
    t.after(() => handle.stop());
    await assert.rejects(handle.setPermissionMode!("auto"), /Antigravity reported Plan instead of Auto/);
    await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "plan", "the conflicting reply's Plan mode");
    assert.equal(await handle.setPermissionMode!("acceptEdits"), "reported");
    await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "acceptEdits", "confirmed Accept edits");
    const beforeLateReport = events.length;

    server.update(SESSION, report);
    const barrier = server.request("test/barrier", {});
    await until(() => server.responseTo(barrier) !== undefined, "the pump processed the superseded Plan report");
    assert.deepEqual(kinds(events.slice(beforeLateReport), "permission_mode"), [{ kind: "permission_mode", mode: null }]);
  });
}

for (const [outcome, error, echo] of [
  ["times out", /Antigravity did not acknowledge the mode change/, { sessionUpdate: "current_mode_update", currentModeId: "auto" }],
  [
    "returns an empty reply",
    /Antigravity did not confirm the active mode in its response/,
    { sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "auto" }] },
  ],
] as const) {
  test(`an old Auto echo does not keep Auto displayed when the Plan config write ${outcome}`, { timeout: 5000 }, async (t) => {
    const server = new FakeAcp(replies({
      "session/new": { ...RECORDED_NEW_SESSION, sessionId: SESSION },
      "session/set_config_option": ({ value }: Record<string, unknown>) =>
        value === "plan" ? HOLD : { configOptions: [{ id: "mode", currentValue: value }] },
    }));
    const { handle, events } = await launch(server);
    t.after(() => handle.stop());
    assert.equal(await handle.setPermissionMode!("auto"), "reported");
    await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "auto", "Auto confirmed by its reply");

    const refused = assert.rejects(handle.setPermissionMode!("plan"), error);
    const request = server.calls("session/set_config_option")[1]!;
    assert.deepEqual(request.params, { sessionId: SESSION, configId: "mode", value: "plan" });
    server.update(SESSION, echo);
    const barrier = server.request("test/barrier", {});
    await until(() => server.responseTo(barrier) !== undefined, "the pump processed the echo before the Plan reply");
    assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "auto" });
    if (outcome === "returns an empty reply") server.answer(request.id as number, {});
    await refused;
    await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === null, "unknown mode after the unconfirmed Plan write");
  });
}

test("a late echo of the opening Auto mode cannot restore it after an unconfirmed Plan write", async (t) => {
  const server = new FakeAcp(replies({
    "session/new": {
      ...RECORDED_NEW_SESSION, sessionId: SESSION,
      configOptions: [{ id: "mode", currentValue: "auto" }],
    },
    "session/set_config_option": {},
  }));
  const { handle, events } = await launch(server);
  t.after(() => handle.stop());
  await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "auto", "Auto from the opening reply");
  assert.equal(server.calls("session/set_config_option").length, 0);

  await assert.rejects(handle.setPermissionMode!("plan"), /Antigravity did not confirm the active mode in its response/);
  await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === null, "unknown mode after the failed write");
  const beforeLateEcho = events.length;
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
  server.update(SESSION, { sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "auto" }] });
  const barrier = server.request("test/barrier", {});
  await until(() => server.responseTo(barrier) !== undefined, "the pump processed both echoes of the opening mode");
  assert.deepEqual(kinds(events.slice(beforeLateEcho), "permission_mode"), []);
});

test("an echo of the last confirmed mode cannot survive an unconfirmed config write from an unknown mode", async (t) => {
  let autoWrites = 0;
  const server = new FakeAcp(replies({
    "session/new": { ...RECORDED_NEW_SESSION, sessionId: SESSION },
    "session/set_config_option": ({ value }: Record<string, unknown>) =>
      value === "auto" && ++autoWrites === 2 ? HOLD : { configOptions: [{ id: "mode", currentValue: value }] },
  }));
  const { handle, events } = await launch(server);
  t.after(() => handle.stop());
  assert.equal(await handle.setPermissionMode!("auto"), "reported");
  assert.equal(await handle.setPermissionMode!("plan"), "reported");
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
  await until(() => events.findLast(event => event.kind === "permission_mode")?.mode === null, "the superseded Auto report cleared Plan");

  const refused = assert.rejects(handle.setPermissionMode!("auto"), /Antigravity did not confirm the active mode in its response/);
  const pending = server.calls("session/set_config_option").at(-1)!;
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "plan" });
  server.answer(pending.id as number, {});
  await refused;
  assert.equal(handle.getEffectivePermissionMode?.(), null);

  assert.equal(await handle.setPermissionMode!("auto"), "reported");
  assert.equal(handle.getEffectivePermissionMode?.(), "auto");
});

test("closing the ACP connection rejects a pending mode config request before its deadline", { timeout: 1000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const server = new FakeAcp(replies({ "session/set_config_option": HOLD }));
  const client = new AppServerClient(server, { request() {}, notification() {} }, "agy");
  const pumping = client.pump();
  const params = { sessionId: SESSION, configId: "mode", value: "auto" };
  const rejected = assert.rejects(client.request("session/set_config_option", params, { timeoutMs: 30_000 }), {
    message: "the agy connection ended during session/set_config_option",
  });
  assert.deepEqual(server.calls("session/set_config_option").map(call => call.params), [params]);
  assert.equal(client.ended, false);
  await server.close();
  await rejected;
  await pumping;
  assert.equal(client.ended, true);
});

for (const [description, method, lateReply, invalidates] of [
  ["config reply reporting Auto", "session/set_config_option", { configOptions: [{ id: "mode", currentValue: "auto" }] }, true],
  ["empty legacy acknowledgement", "session/set_mode", {}, true],
  ["config reply reporting Plan", "session/set_config_option", { configOptions: [{ id: "mode", currentValue: "plan" }] }, false],
  ["explicit ACP refusal", "session/set_config_option", new Fail(-32602, "Mode unavailable"), false],
] as const) {
  test(`a late ${description} from a timed-out Auto write ${invalidates ? "clears" : "preserves"} confirmed Plan`, { timeout: 5000 }, async (t) => {
    const server = new FakeAcp(replies({
      "session/new": { ...(method === "session/set_mode" ? NEW_SESSION : RECORDED_NEW_SESSION), sessionId: SESSION },
      "session/set_mode": HOLD,
      "session/set_config_option": ({ value }: Record<string, unknown>) =>
        value === "auto" ? HOLD : { configOptions: [{ id: "mode", currentValue: value }] },
    }));
    const { handle, events } = await launch(server);
    t.after(() => handle.stop());
    await assert.rejects(handle.setPermissionMode!("auto"), /Antigravity did not acknowledge the mode change/);
    const expired = server.calls(method)[0]!;

    assert.equal(await handle.setPermissionMode!("plan"), "reported");
    await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "plan", "confirmed Plan");
    const beforeLateReply = events.length;

    server.answer(expired.id as number, lateReply);
    const barrier = server.request("test/barrier", {});
    await until(() => server.responseTo(barrier) !== undefined, "the pump processed the expired reply");
    assert.deepEqual(kinds(events.slice(beforeLateReply), "permission_mode"),
      invalidates ? [{ kind: "permission_mode", mode: null }] : []);
    if (invalidates) {
      server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "plan" });
      const echo = server.request("test/barrier", {});
      await until(() => server.responseTo(echo) !== undefined, "the pump processed the uncorrelated Plan echo");
      assert.deepEqual(kinds(events.slice(beforeLateReply), "permission_mode"), [{ kind: "permission_mode", mode: null }]);
      assert.equal(await handle.setPermissionMode!("plan"), "reported");
      await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "plan", "Plan reconfirmed by a fresh write");
    }
  });
}

test("a late reply while a clear is provisional invalidates the restored conversation's mode", { timeout: 5000 }, async (t) => {
  const server = new FakeAcp(replies({
    "session/new": { ...RECORDED_NEW_SESSION, sessionId: SESSION },
    "session/set_config_option": ({ sessionId, value }: Record<string, unknown>) =>
      sessionId === SECOND || value === "auto" ? HOLD : { configOptions: [{ id: "mode", currentValue: value }] },
  }));
  const { handle, events } = await launch(server);
  t.after(() => handle.stop());
  await assert.rejects(handle.setPermissionMode!("auto"), /Antigravity did not acknowledge the mode change/);
  const expired = server.calls("session/set_config_option")[0]!;
  assert.equal(await handle.setPermissionMode!("plan"), "reported");
  server.replies["session/new"] = { ...RECORDED_NEW_SESSION, sessionId: SECOND };

  const cleared = assert.rejects(handle.clearContext!(), /Plan approvals/);
  await until(() => server.calls("session/set_config_option").length === 3, "the provisional conversation requested Plan");
  const candidate = server.calls("session/set_config_option")[2]!;
  server.answer(expired.id as number, { configOptions: [{ id: "mode", currentValue: "auto" }] });
  server.answer(candidate.id as number, new Fail(-32602, "Plan is unavailable"));
  await cleared;

  assert.equal(handle.getEffectivePermissionMode?.(), null);
  assert.equal(kinds(events, "bound").length, 1);
  await until(() => events.findLast(event => event.kind === "permission_mode")?.mode === null, "the restored session projects unknown mode");
});

test("a legacy runtime that cannot confirm a retry directs the operator to a fresh session", async (t) => {
  const unsupported = new Fail(-32601, "Method not found");
  const server = new FakeAcp(replies({
    "session/set_mode": {},
    "session/set_config_option": unsupported,
  }));
  const { handle, events } = await launch(server);
  t.after(() => handle.stop());
  await assert.rejects(handle.setPermissionMode!("auto"), /Antigravity did not report the active mode/);
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
  await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "auto", "the late Auto observation");

  const recovery = /Start a new Gemini session in the mode you need.*agy update/;
  await assert.rejects(handle.setPermissionMode!("auto"), recovery);
  await assert.rejects(handle.setPermissionMode!("plan"), recovery);
  assert.deepEqual(server.calls("session/set_mode").map(call => call.params), [{ sessionId: SESSION, modeId: "auto" }]);
  assert.deepEqual(server.calls("session/set_config_option").map(call => call.params), [
    { sessionId: SESSION, configId: "mode", value: "auto" },
    { sessionId: SESSION, configId: "mode", value: "plan" },
  ]);
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "auto" });

  const fresh = new FakeAcp(replies({
    "session/new": { ...NEW_SESSION, sessionId: SECOND },
    "session/set_config_option": unsupported,
  }));
  const restarted = await launch(fresh, { permissionMode: "plan" });
  t.after(() => restarted.handle.stop());
  await until(() => restarted.events.some(e => e.kind === "permission_mode" && e.mode === "plan"), "confirmed Plan on the new session");
  assert.deepEqual(fresh.calls("session/set_mode").map(call => call.params), [{ sessionId: SECOND, modeId: "plan" }]);
  assert.equal(fresh.calls("session/set_config_option").length, 0);
});

for (const [mode, update] of [
  ["plan", { sessionUpdate: "current_mode_update", currentModeId: "plan" }],
  [null, { sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "auto" }] }],
] as const) {
  test(`a ${update.sessionUpdate} ${mode ? "shows an unrelated mode" : "cannot restore the unresolved mode"} during a retry that returns an empty reply`, async (t) => {
    const server: FakeAcp = new FakeAcp(replies({
      "session/set_mode": {},
      "session/set_config_option": () => {
        server.update(SESSION, update);
        return {};
      },
    }));
    const { handle, events } = await launch(server);
    t.after(() => handle.stop());
    await assert.rejects(handle.setPermissionMode!("auto"), /Antigravity did not report the active mode/);
    await assert.rejects(handle.setPermissionMode!("auto"), /Antigravity did not confirm the active mode in its response/);
    assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode });
  });
}

test("a delayed Plan report from a timed-out legacy write cannot establish the mode during a correlated Auto write", { timeout: 5000 }, async (t) => {
  const server = new FakeAcp(replies({
    "session/set_mode": HOLD,
    "session/set_config_option": HOLD,
  }));
  const { handle, events } = await launch(server);
  t.after(() => handle.stop());
  await assert.rejects(handle.setPermissionMode!("plan"), /Antigravity did not acknowledge the mode change/);
  assert.equal(handle.getEffectivePermissionMode?.(), null);

  const beforeRetry = events.length;
  const retry = assert.rejects(handle.setPermissionMode!("auto"), /Antigravity did not confirm the active mode in its response/);
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "plan" });
  server.answer(server.calls("session/set_config_option").at(-1)!.id as number, {});
  await retry;
  assert.equal(handle.getEffectivePermissionMode?.(), null);
  assert.deepEqual(kinds(events.slice(beforeRetry), "permission_mode"), []);

  const recover = handle.setPermissionMode!("auto");
  server.answer(server.calls("session/set_config_option").at(-1)!.id as number, {
    configOptions: [{ id: "mode", currentValue: "auto" }],
  });
  assert.equal(await recover, "reported");
  assert.equal(handle.getEffectivePermissionMode?.(), "auto");
});

test("launch refuses a less restrictive mode reported before the acknowledgement", async () => {
  const server: FakeAcp = new FakeAcp(replies({
    "session/set_mode": () => {
      server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "default" });
      return {};
    },
  }));
  await assert.rejects(launch(server, { permissionMode: "plan" }), /could not switch this session to Plan approvals/);
  assert.equal(server.closed, true);
});

test("launch closes without binding when Plan is acknowledged without a mode report", async (t) => {
  const server = new FakeAcp(replies({ "session/set_mode": {} }));
  const emit = t.mock.method(EventStream.prototype, "emit");
  await assert.rejects(launch(server, { permissionMode: "plan" }), /Plan approvals: Antigravity did not report the active mode/);
  assert.deepEqual(server.calls("session/set_mode")[0]?.params, { sessionId: SESSION, modeId: "plan" });
  assert.equal(server.closed, true);
  assert.ok(!emit.mock.calls.some(({ arguments: [event] }) => event.kind === "bound"));
});

test("a same-mode retry after a launch fallback also requires confirmation in its own response", async () => {
  const server: FakeAcp = new FakeAcp(replies({
    "session/set_mode": () => {
      server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "default" });
      return {};
    },
    "session/set_config_option": { configOptions: [{ id: "mode", currentValue: "auto" }] },
  }));
  const { handle, events } = await launch(server, { permissionMode: "auto" });
  await until(() => kinds(events, "permission_mode").length === 1, "the stricter launch mode");
  assert.deepEqual(kinds(events, "permission_mode")[0], { kind: "permission_mode", mode: "default" });
  assert.equal(await handle.setPermissionMode!("auto"), "reported");
  assert.deepEqual(server.calls("session/set_config_option")[0]?.params, {
    sessionId: SESSION, configId: "mode", value: "auto",
  });
});

// ---- resume ----------------------------------------------------------------------------

test("a resume uses session/resume where agy offers it, selects the model again, and binds the transcript", async () => {
  const THIRD = "c74bb732-0d41-4e0e-8246-2c84dcf036e8";
  const transcript = agyTranscriptPath(THIRD);
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, "");
  const server = new FakeAcp(replies());
  const { events } = await launch(server, { resume: THIRD, model: "gemini-4-carbon", permissionMode: "plan" });
  assert.deepEqual(server.calls("session/resume")[0]!.params, { sessionId: THIRD, cwd: "/work/repo", mcpServers: [] });
  assert.equal(server.calls("session/load").length, 0);
  assert.equal(server.calls("session/new").length, 0);
  // agy reopens on the account's default model, not the session's.
  assert.deepEqual(server.calls("session/set_model")[0]!.params, { sessionId: THIRD, modelId: "gemini-4-carbon" });
  assert.deepEqual(server.calls("session/set_mode")[0]!.params, { sessionId: THIRD, modeId: "plan" });
  assert.equal(server.calls("session/prompt").length, 0, "a resume sends no intent");
  await until(() => kinds(events, "bound").length === 1, "bound");
  const bound = kinds(events, "bound")[0] as Extract<SdkEvent, { kind: "bound" }>;
  assert.equal(bound.agentSessionId, THIRD);
  assert.equal(bound.transcriptPath, transcript);
});

test("without session/resume, a resume reopens with session/load and ignores the history it replays", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(
    replies({
      initialize: LOAD_ONLY,
      "session/load": (p: Record<string, unknown>) => {
        // History, replayed before the response, exactly as 1.5.28 does it.
        server.update(p.sessionId as string, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "earlier ask" } });
        server.update(p.sessionId as string, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "**Old thought**\nx" } });
        server.update(p.sessionId as string, { sessionUpdate: "agent_message_chunk", messageId: "step-3", content: { type: "text", text: "earlier answer" } });
        server.update(p.sessionId as string, { sessionUpdate: "tool_call", toolCallId: "old-1", title: "ls", kind: "execute", status: "completed" });
        return { sessionId: p.sessionId, modes: NEW_SESSION.modes, models: NEW_SESSION.models };
      },
    }),
  );
  const { events } = await launch(server, { resume: SESSION, model: "gemini-4-carbon" });
  assert.deepEqual(server.calls("session/load")[0]!.params, { sessionId: SESSION, cwd: "/work/repo", mcpServers: [] });
  assert.equal(server.calls("session/resume").length, 0);
  assert.equal(server.calls("session/new").length, 0);
  assert.deepEqual(server.calls("session/set_model")[0]!.params, { sessionId: SESSION, modelId: "gemini-4-carbon" });
  assert.equal(server.calls("session/prompt").length, 0, "a resume sends no intent");
  await until(() => kinds(events, "bound").length === 1, "bound");
  assert.equal((kinds(events, "bound")[0] as Extract<SdkEvent, { kind: "bound" }>).agentSessionId, SESSION);
  assert.deepEqual(states(events).map((s) => s.state), ["idle"], "replayed history is not work");
  assert.equal(kinds(events, "turn_done").length, 0);
});

test("a resume refused for want of a sign-in names the sign-in remedy", async () => {
  const server = new FakeAcp(replies({ "session/resume": new Fail(-32000, "Authentication required") }));
  await assert.rejects(launch(server, { resume: SESSION }), (err: Error) => {
    assert.match(err.message, /could not reopen conversation/);
    assert.ok(err.message.includes(AGY_SIGNED_OUT_REMEDY), err.message);
    assert.doesNotMatch(err.message, /\.\./);
    return true;
  });
  assert.equal(server.closed, true);
});

test("an agy that can neither resume nor load refuses a resume before trying", async () => {
  const server = new FakeAcp(replies({ initialize: { ...INIT, agentCapabilities: { loadSession: false } } }));
  await assert.rejects(launch(server, { resume: SESSION }), /cannot reopen a saved conversation/);
  assert.equal(server.calls("session/load").length, 0);
  assert.equal(server.calls("session/resume").length, 0);
});

// ---- fork, stop and close ----------------------------------------------------------------

test("fork opens a copy with this launch's servers, returns its id, and closes it here", async () => {
  const server = new FakeAcp(replies());
  const { handle, events } = await launch(server, { mcp: MISSION as never, extraDirs: ["/work/second"] });
  await until(() => kinds(events, "bound").length === 1, "bound");
  assert.equal(await (handle as unknown as Forkable).fork(), FORKED);
  assert.deepEqual(server.calls("session/fork")[0]!.params, {
    sessionId: SESSION,
    cwd: "/work/repo",
    mcpServers: [MISSION_ACP],
    additionalDirectories: ["/work/second"],
    _meta: { antigravity: { systemPrompt: { append: operatorInputGuidance() } } },
  });
  await until(() => server.calls("session/close").length === 1, "the fork's close");
  assert.deepEqual(server.calls("session/close")[0]!.params, { sessionId: FORKED });
  // This card stays on its own conversation; the fork's frames belong to nobody here.
  assert.equal(kinds(events, "bound").length, 1);
  const before = events.length;
  server.update(FORKED, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(events.length, before);

  const noFork = new FakeAcp(replies({ initialize: initWith(["resume", "close", "load"]) }));
  const other = await launch(noFork);
  await assert.rejects((other.handle as unknown as Forkable).fork(), /cannot fork a conversation/);
  assert.equal(noFork.calls("session/fork").length, 0);
});

test("a Resident fork receives fresh MCP tickets and leaves the source conversation open", async () => {
  const server = new FakeAcp(replies({ initialize: REMOTE_INIT, "session/prompt": { stopReason: "end_turn" } }));
  const residentMcp = pinned();
  const { handle } = await launchOn([server], { residentMcp });
  assert.equal(await (handle as unknown as Forkable).fork(), FORKED);
  const source = server.calls("session/new")[0]!.params as { mcpServers: Array<{ name: string; args?: string[] }> };
  const fork = server.calls("session/fork")[0]!.params as typeof source & { sessionId: string };
  assert.equal(fork.sessionId, SESSION);
  assert.deepEqual(fork.mcpServers.map((item) => item.name), source.mcpServers.map((item) => item.name));
  assert.equal(source.mcpServers[1]?.args?.at(-1), "/run/cred.json");
  assert.equal(fork.mcpServers[1]?.args?.at(-1), "/run/cred-2.json");
  assert.equal(residentMcp.starts, 2);
  await until(() => server.calls("session/close").length === 1, "the fork's close");
  assert.deepEqual(server.calls("session/close")[0]!.params, { sessionId: FORKED });
  await handle.send({ text: "continue the original" });
  assert.equal((server.calls("session/prompt")[0]!.params as { sessionId: string }).sessionId, SESSION);
  await handle.stop();
});

test("stop on an idle session closes the conversation, then the connection", async () => {
  const server = new FakeAcp(replies());
  const { handle, drained } = await launch(server);
  await handle.stop();
  await drained;
  assert.deepEqual(server.calls("session/close").map((c) => c.params), [{ sessionId: SESSION }]);
  assert.equal(server.calls("session/cancel").length, 0);
  assert.equal(server.closed, true);

  // An agy that does not offer close is simply disconnected.
  const noClose = new FakeAcp(replies({ initialize: initWith(["resume", "load", "fork"]) }));
  const other = await launch(noClose);
  await other.handle.stop();
  await other.drained;
  assert.equal(noClose.calls("session/close").length, 0);
  assert.equal(noClose.closed, true);
});

test("stop cancels the running turn, closes the connection and refuses later sends", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, drained } = await launch(server);
  await handle.send({ text: "go" });
  await handle.stop();
  await drained;
  assert.equal(server.closed, true);
  assert.deepEqual(server.calls("session/cancel").map((c) => c.params), [{ sessionId: SESSION }]);
  assert.equal(server.calls("session/close").length, 0, "a conversation still running is not closed under it");
  await assert.rejects(handle.send({ text: "again" }), /stopped/);
});

// ---- streaming -------------------------------------------------------------------------

test("chunks, thoughts and tool calls become the card's activity, and the turn's usage its ledger row", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events } = await launch(server);
  assert.equal(await handle.send({ text: "go" }), "started");
  server.update(SESSION, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "**Reading the config**\nLooking at it" } });
  server.update(SESSION, { sessionUpdate: "tool_call", toolCallId: "t1", title: "src/app.ts", kind: "read", status: "pending" });
  server.update(SESSION, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
  server.update(SESSION, { sessionUpdate: "agent_message_chunk", messageId: "step-3", content: { type: "text", text: "Done." } });
  server.update(SESSION, { sessionUpdate: "usage_update", used: 1000, size: 1_000_000 });
  await until(() => states(events).some((e) => e.activity === "Reading: src/app.ts"), "tool activity");
  const activities = states(events).map((e) => e.activity);
  assert.ok(activities.includes("Responding"));
  assert.ok(activities.includes("Thinking: Reading the config"));

  server.finishPrompt({
    stopReason: "end_turn",
    usage: { inputTokens: 1200, outputTokens: 300, cachedReadTokens: 200, cachedWriteTokens: 10, thoughtTokens: 50, totalTokens: 1710 },
  });
  await until(() => kinds(events, "turn_done").length === 1, "turn_done");
  const done = kinds(events, "turn_done")[0] as Extract<SdkEvent, { kind: "turn_done" }>;
  // agy's counts are already non-overlapping: nothing is subtracted, and they sum to its total.
  assert.deepEqual(done.usage, {
    input: 1200,
    output: 300,
    cacheRead: 200,
    cacheWrite: 10,
    reasoningOutput: 50,
    modelId: RECORDED_BASE_MODEL,
    // The recording's Google AI Pro tier spends quota, even on a model with a known price.
    costUsd: null,
    quotaOnly: true,
    turnId: `${SESSION}:step-3`,
    models: [{
      modelId: RECORDED_BASE_MODEL,
      input: 1200,
      output: 300,
      reasoningOutput: 50,
      cacheRead: 200,
      cacheWrite: 10,
      reportedCostUsd: null,
    }],
  });
  assert.equal(done.failure, undefined);
  await until(() => events.at(-1)?.kind === "state" && (events.at(-1) as { state: string }).state === "idle", "idle");
});

test("Vertex pricing on resume does not carry over when the next login check fails", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({
    "session/resume": { ...NEW_SESSION, sessionId: SESSION, _meta: undefined },
    "session/new": { ...NEW_SESSION, sessionId: SECOND, _meta: undefined },
    "session/prompt": answerWith(() => server, "ok", { inputTokens: 400, outputTokens: 10 }),
  }));
  let checks = 0;
  server.readLoginBilling = async () => {
    if (++checks === 1) return "api";
    throw new Error("login status unavailable");
  };
  const model = "gemini-4-neon-high";
  const { handle, events } = await launch(server, { resume: SESSION, model });
  await handle.send({ text: "resumed" });
  await until(() => kinds(events, "turn_done").length === 1, "resumed turn");
  await handle.clearContext!();
  await handle.send({ text: "fresh" });
  await until(() => kinds(events, "turn_done").length === 2, "fresh turn");
  const [paid, unknown] = kinds(events, "turn_done").map(e => (e as Extract<SdkEvent, { kind: "turn_done" }>).usage);
  assert.equal(paid?.costUsd, estimateGeminiCostUsd(model, { input: 400, cacheRead: 0, output: 10 }));
  assert.equal(unknown?.input, 400);
  assert.equal(unknown?.costUsd, null);
  assert.equal(unknown?.quotaOnly, undefined);
  assert.equal(checks, 2);
  await handle.stop();
});

test("a live model change prices each prompt at the model selected when it started", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({
    "session/new": { ...NEW_SESSION, sessionId: SESSION, _meta: undefined },
    "session/prompt": acceptAndHold(() => server),
  }));
  server.readLoginBilling = async () => "api";
  const firstModel = "gemini-4-neon-high";
  const nextModel = "gemini-4-carbon-medium";
  const { handle, events } = await launch(server, { model: firstModel });
  assert.equal(await handle.send({ text: "first" }), "started");
  await changeModel(handle, nextModel);
  assert.equal(await handle.send({ text: "next" }), "queued");
  const response = { stopReason: "end_turn", usage: { inputTokens: 400_000, outputTokens: 100 } };
  server.finishPrompt(response);
  await until(() => server.prompts.length === 1, "queued prompt");
  server.finishPrompt(response);
  await until(() => kinds(events, "turn_done").length === 2, "both turn outcomes");
  const usage = kinds(events, "turn_done").map((e) => (e as Extract<SdkEvent, { kind: "turn_done" }>).usage);
  assert.deepEqual(usage.map((row) => [row?.modelId, row?.costUsd]), [firstModel, nextModel].map((modelId) =>
    [modelId, estimateGeminiCostUsd(modelId, { input: 400_000, cacheRead: 0, output: 100 })]));
  await handle.stop();
});

test("a turn that streamed no reply still gets a turn identity of its own", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({
    "session/prompt": (p: Record<string, unknown>) => {
      server.update(p.sessionId as string, { sessionUpdate: "tool_call", toolCallId: "t", title: "ls", kind: "execute", status: "completed" });
      return { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 1 } };
    },
  }));
  const { handle, events } = await launch(server);
  await handle.send({ text: "a" });
  await handle.send({ text: "b" });
  await until(() => kinds(events, "turn_done").length === 2, "both turns");
  const ids = kinds(events, "turn_done").map((e) => (e as Extract<SdkEvent, { kind: "turn_done" }>).usage!.turnId!);
  for (const id of ids) assert.match(id, new RegExp(`^${SESSION}:[0-9a-f-]{36}$`));
  assert.notEqual(ids[0], ids[1]);
});

test("a quota refusal ends the turn with no usage row and names the quota on the card", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({
    "session/prompt": (p: Record<string, unknown>) => {
      server.update(p.sessionId as string, { sessionUpdate: "agent_message_chunk", messageId: "step-1", content: { type: "text", text: QUOTA_TEXT } });
      return { stopReason: "end_turn" };
    },
  }));
  const { handle, events } = await launch(server);
  assert.equal(await handle.send({ text: "ok" }), "started");
  await until(() => kinds(events, "turn_done").length === 1, "turn_done");
  const done = kinds(events, "turn_done")[0] as Extract<SdkEvent, { kind: "turn_done" }>;
  assert.equal(done.usage, null, "a refused turn spent nothing");
  // Not a capacity failure, since retrying cannot help, but not a clean turn either.
  assert.equal(done.failure?.kind, "failed", "not a capacity failure: retrying cannot help");
  assert.match(done.failure?.message ?? "", /^agy: .*Individual quota reached/);
  await until(() => settledWith(events, /^agy: .*Individual quota reached/), "the quota sentence");
  assert.equal(classifyGeminiFailure(new Error(QUOTA_TEXT)).kind, "quota");
});

test("a `gh pr create` whose output names a pull request reports it", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events } = await launch(server);
  await handle.send({ text: "open the PR" });
  server.update(SESSION, { sessionUpdate: "tool_call", toolCallId: "pr", title: "gh pr create --fill", kind: "execute", status: "in_progress" });
  server.update(SESSION, {
    sessionUpdate: "tool_call_update",
    toolCallId: "pr",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "https://github.com/acme/widgets/pull/42\n" } }],
  });
  // A command that is not `gh pr create` never counts, whatever it printed.
  server.update(SESSION, { sessionUpdate: "tool_call", toolCallId: "cat", title: "cat notes.md", kind: "execute", status: "in_progress" });
  server.update(SESSION, {
    sessionUpdate: "tool_call_update",
    toolCallId: "cat",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "https://github.com/acme/widgets/pull/7" } }],
  });
  await until(() => kinds(events, "pr_created").length === 1, "pr_created");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(kinds(events, "pr_created"), [{ kind: "pr_created", urls: ["https://github.com/acme/widgets/pull/42"] }]);
});

test("frames for another session, or before any turn, move nothing", async () => {
  const server = new FakeAcp(replies());
  const { events } = await launch(server);
  await until(() => kinds(events, "bound").length === 1, "bound");
  const before = events.length;
  server.update("someone-else", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } });
  server.update(SESSION, { sessionUpdate: "available_commands_update", availableCommands: [] });
  server.update(SESSION, { sessionUpdate: "config_option_update", configOptions: [] });
  server.update(SESSION, { sessionUpdate: "usage_update", used: 10, size: 100 });
  server.update(SESSION, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "stray" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(events.length, before);
});

// ---- auto mode and agy's auto review -----------------------------------------------------

test("a call auto mode runs without asking is marked Auto-approved, and the settled turn counts it", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events } = await launch(server, { permissionMode: "auto" });
  assert.deepEqual(server.calls("session/set_mode")[0]!.params, { sessionId: SESSION, modeId: "auto" });
  await handle.send({ text: "clean up" });
  // As 1.5.28 records it: `run_command`, no ask, completed.
  server.update(SESSION, { sessionUpdate: "tool_call", toolCallId: "r1", name: "run_command", title: "rm allow.txt", kind: "execute", status: "in_progress" });
  await until(() => states(events).some((e) => e.activity === "Running: rm allow.txt"), "the command activity");
  assert.ok(!states(events).some((e) => e.activity === "Auto-approved: Running: rm allow.txt"));
  server.update(SESSION, { sessionUpdate: "tool_call_update", toolCallId: "r1", title: "rm allow.txt", kind: "execute", status: "completed" });
  // A call the operator approved is theirs, not agy's.
  server.request("session/request_permission", {
    sessionId: SESSION,
    toolCall: { toolCallId: "r2", title: "git push", kind: "execute", status: "pending" },
    options: AGY_OPTIONS,
  });
  await until(() => kinds(events, "request").length === 1, "the ask");
  const request = (kinds(events, "request")[0] as Extract<SdkEvent, { kind: "request" }>).request;
  assert.match(request.prompt, /Antigravity requested manual review while Auto was active/);
  await handle.answer(request.id, { kind: "option", number: 1, label: "Yes" });
  server.update(SESSION, { sessionUpdate: "tool_call_update", toolCallId: "r2", title: "git push", kind: "execute", status: "in_progress" });
  await until(() => states(events).some((e) => e.activity === "Running: git push"), "the operator-approved activity");
  assert.ok(!states(events).some((e) => e.activity === "Auto-approved: Running: git push"));
  server.update(SESSION, { sessionUpdate: "tool_call_update", toolCallId: "r2", title: "git push", kind: "execute", status: "completed" });
  server.finishPrompt();
  await until(() => settledWith(events, /./), "the settled turn");
  assert.equal(states(events).at(-1)!.activity, "agy auto-approved 1 call: rm allow.txt");
});

test("a command agy escalates after a live switch to Auto waits for the operator", async () => {
  const server: FakeAcp = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events } = await launch(server);
  await handle.setPermissionMode!("auto");
  // agy 1.5.30 answers {} first, then publishes the effective mode.
  server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
  await handle.send({ text: "Run printf probe-ok" });
  const title = `printf probe-ok # ${"scratch ".repeat(300)}`;
  const toolCall = { toolCallId: "printf", kind: "execute", name: "run_command", title };
  server.update(SESSION, { sessionUpdate: "tool_call", ...toolCall, status: "in_progress" });
  const id = server.request("session/request_permission", {
    sessionId: SESSION,
    toolCall: { ...toolCall, status: "pending" },
    _meta: { antigravity: { autoReview: { decision: "escalated", mode: "auto", trigger: { type: "effective_grant", detail: "command(printf)" } } } },
    options: AGY_OPTIONS,
  });
  await until(() => kinds(events, "request").length === 1, "the runtime escalation");
  const { request } = kinds(events, "request")[0] as Extract<SdkEvent, { kind: "request" }>;
  assert.match(request.prompt, /Antigravity Auto escalated this request for manual review/);
  assert.match(request.prompt, /permission rule command\(printf\)/);
  assert.match(request.prompt, /printf probe-ok/);
  assert.ok(request.prompt.length < title.length);
  assert.ok(request.prompt.endsWith("…"));
  assert.equal(server.responseTo(id), undefined);
  assert.ok(!states(events).some(e => e.activity?.startsWith("Auto-approved")));
  await handle.setPermissionMode!("default");
  assert.equal(server.responseTo(id), undefined, "a mode change does not answer a pending request");
  await handle.answer(request.id, { kind: "option", number: 2, label: "No" });
  assert.deepEqual(server.responseTo(id)?.result, { outcome: { outcome: "selected", optionId: "deny" } });
  server.finishPrompt();
  await until(() => kinds(events, "turn_done").length === 1, "the turn ended");
});

test("a permission request overrides an earlier Auto-approved marker for the same call", async () => {
  const server: FakeAcp = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events } = await launch(server, { permissionMode: "auto" });
  await handle.send({ text: "Run printf probe-ok" });
  const toolCall = { toolCallId: "printf", kind: "execute", title: "printf probe-ok" };
  server.update(SESSION, {
    sessionUpdate: "tool_call", ...toolCall, status: "in_progress",
    _meta: { antigravity: { autoReview: { decision: "approve" } } },
  });
  await until(() => states(events).some(e => e.activity === "Auto-approved: Running: printf probe-ok"), "the explicit marker");
  const id = server.request("session/request_permission", {
    sessionId: SESSION,
    toolCall: { ...toolCall, status: "pending" },
    options: AGY_OPTIONS,
  });
  await until(() => kinds(events, "request").length === 1, "the later permission request");
  const { request } = kinds(events, "request")[0] as Extract<SdkEvent, { kind: "request" }>;
  assert.equal(server.responseTo(id), undefined);
  await handle.answer(request.id, { kind: "option", number: 1, label: "Yes" });
  assert.deepEqual(server.responseTo(id)?.result, { outcome: { outcome: "selected", optionId: "allow" } });
  const continuing = events.length;
  server.update(SESSION, { sessionUpdate: "tool_call_update", ...toolCall, status: "in_progress" });
  await until(() => states(events.slice(continuing)).some(e => e.activity === "Running: printf probe-ok"), "ordinary activity after Yes");
  server.update(SESSION, { sessionUpdate: "tool_call_update", ...toolCall, status: "completed" });
  server.finishPrompt();
  await until(() => states(events.slice(continuing)).at(-1)?.state === "idle", "the settled turn");
  assert.equal(states(events).at(-1)?.activity, null);
});

test("partial and generic tool updates preserve the matching Ask rule across a mode change", async () => {
  const server: FakeAcp = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events } = await launch(server, { permissionMode: "auto" });
  await handle.send({ text: "Run printf probe-ok" });
  const toolCall = { toolCallId: "printf", kind: "execute", title: "printf probe-ok" };
  server.update(SESSION, {
    sessionUpdate: "tool_call_update", ...toolCall, status: "pending",
    _meta: { antigravity: { autoReview: { decision: "escalated", trigger: { type: "effective_grant", detail: "command(printf)" } } } },
  });
  server.update(SESSION, {
    sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: "pending",
    _meta: { antigravity: { autoReview: { decision: "escalated" } } },
  });
  server.update(SESSION, {
    sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: "pending",
    _meta: { antigravity: { autoReview: { decision: "escalated", reason: "Manual review is required." } } },
  });
  server.update(SESSION, {
    sessionUpdate: "tool_call_update", toolCallId: "other", kind: "execute", title: "pwd", status: "pending",
    _meta: { antigravity: { autoReview: { decision: "escalated", trigger: { type: "effective_grant", detail: "command(pwd)" } } } },
  });
  await handle.setPermissionMode!("default");
  const id = server.request("session/request_permission", {
    sessionId: SESSION,
    toolCall: { ...toolCall, status: "pending" },
    _meta: { antigravity: { autoReview: { decision: "escalated" } } },
    options: AGY_OPTIONS,
  });
  await until(() => kinds(events, "request").length === 1, "the runtime escalation from the tool update");
  const { request } = kinds(events, "request")[0] as Extract<SdkEvent, { kind: "request" }>;
  assert.match(request.prompt, /Antigravity Auto escalated this request for manual review/);
  assert.match(request.prompt, /permission rule command\(printf\)/);
  assert.doesNotMatch(request.prompt, /command\(pwd\)/);
  assert.equal(server.responseTo(id), undefined);
  await handle.answer(request.id, { kind: "option", number: 2, label: "No" });
  assert.deepEqual(server.responseTo(id)?.result, { outcome: { outcome: "selected", optionId: "deny" } });
  server.finishPrompt();
});

const commandReviewPolicy = "This workspace has a command review policy.";
const sandboxReview = "Review is required outside the workspace sandbox.";
for (const [description, topLevelReason, nestedReason] of [
  ["the top-level permission explanation takes precedence over the same tool's earlier update", commandReviewPolicy, undefined],
  ["the nested permission explanation takes precedence over the same tool's earlier update", undefined, sandboxReview],
  ["the top-level permission explanation takes precedence over the nested explanation", commandReviewPolicy, sandboxReview],
] as const) {
  test(description, async () => {
    const server: FakeAcp = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
    const { handle, events } = await launch(server, { permissionMode: "auto" });
    await handle.send({ text: "Check the workspace" });
    const toolCall = { toolCallId: "pwd", kind: "execute", title: "pwd", status: "pending" };
    const earlier = "The terminal sandbox requires a decision.";
    server.update(SESSION, {
      sessionUpdate: "tool_call_update", ...toolCall,
      _meta: { antigravity: { autoReview: { decision: "escalated", reason: earlier } } },
    });
    const id = server.request("session/request_permission", {
      sessionId: SESSION,
      toolCall: nestedReason
        ? { ...toolCall, _meta: { antigravity: { autoReview: { decision: "escalated", reason: nestedReason } } } }
        : toolCall,
      _meta: { antigravity: { autoReview: { decision: "escalated", ...(topLevelReason ? { reason: topLevelReason } : {}) } } },
      options: AGY_OPTIONS,
    });
    await until(() => kinds(events, "request").length === 1, "the competing escalation explanations");
    const { request } = kinds(events, "request")[0] as Extract<SdkEvent, { kind: "request" }>;
    const expected = topLevelReason ?? nestedReason;
    assert.ok(expected && request.prompt.includes(expected));
    if (topLevelReason && nestedReason) assert.ok(!request.prompt.includes(nestedReason));
    assert.ok(!request.prompt.includes(earlier));
    assert.equal(server.responseTo(id), undefined);
    await handle.answer(request.id, { kind: "option", number: 2, label: "No" });
    assert.deepEqual(server.responseTo(id)?.result, { outcome: { outcome: "selected", optionId: "deny" } });
    server.finishPrompt();
  });
}

for (const [description, explanation, expected] of [
  ["a reason", { reason: "The command requires review outside the workspace sandbox." }, "The command requires review outside the workspace sandbox."],
  ["only a trigger detail", { trigger: { type: "sandbox", detail: "The terminal sandbox requires manual review." } }, "The terminal sandbox requires manual review."],
  ["no explanation fields", {}, ""],
] as const) {
  test(`a tool-call escalation reports its heading with ${description}`, async () => {
    const server: FakeAcp = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
    const { handle, events } = await launch(server);
    await handle.send({ text: "Check the workspace" });
    const id = server.request("session/request_permission", {
      sessionId: SESSION,
      toolCall: {
        toolCallId: "reviewed-command",
        kind: "execute",
        title: "pwd",
        status: "pending",
        _meta: { antigravity: { autoReview: { decision: "escalated", ...explanation } } },
      },
      options: AGY_OPTIONS,
    });
    await until(() => kinds(events, "request").length === 1, "the tool-call escalation");
    const { request } = kinds(events, "request")[0] as Extract<SdkEvent, { kind: "request" }>;
    const notice = `Antigravity Auto escalated this request for manual review. ${expected}`.trim();
    assert.equal(request.prompt, `Gemini wants to run a command.\n\n${notice}\n\npwd`);
    assert.equal(server.responseTo(id), undefined);
    await handle.answer(request.id, { kind: "option", number: 2, label: "No" });
    assert.deepEqual(server.responseTo(id)?.result, { outcome: { outcome: "selected", optionId: "deny" } });
    server.finishPrompt();
  });
}

test("a completed call is counted under the mode it started in across live switches", async () => {
  const server: FakeAcp = new FakeAcp(replies({
    "session/prompt": acceptAndHold(() => server),
    "session/set_config_option": { configOptions: [{ id: "mode", currentValue: "auto" }] },
  }));
  const { handle, events } = await launch(server, { permissionMode: "auto" });
  await handle.send({ text: "Check the workspace twice" });
  const inAuto = { toolCallId: "in-auto", title: "printf auto", kind: "execute" };
  const inDefault = { toolCallId: "in-default", title: "printf default", kind: "execute" };
  server.update(SESSION, { sessionUpdate: "tool_call", ...inAuto, status: "in_progress" });
  await until(() => states(events).some(e => e.activity === "Running: printf auto"), "the call started in Auto");
  await handle.setPermissionMode!("default");
  server.update(SESSION, { sessionUpdate: "tool_call_update", ...inAuto, status: "completed" });
  server.update(SESSION, { sessionUpdate: "tool_call", ...inDefault, status: "in_progress" });
  await until(() => states(events).some(e => e.activity === "Running: printf default"), "the call started in Default");
  await handle.setPermissionMode!("auto");
  assert.deepEqual(server.calls("session/set_config_option")[0]?.params, {
    sessionId: SESSION, configId: "mode", value: "auto",
  });
  server.update(SESSION, { sessionUpdate: "tool_call_update", ...inDefault, status: "completed" });
  server.finishPrompt();
  await until(() => settledWith(events, /./), "the settled turn");
  assert.equal(states(events).at(-1)!.activity, "agy auto-approved 1 call: printf auto");
});

test("agy's autoReview marker marks a call Auto-approved in any mode", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events } = await launch(server);
  await handle.send({ text: "test it" });
  server.update(SESSION, {
    sessionUpdate: "tool_call",
    toolCallId: "a1",
    title: "npm test",
    kind: "execute",
    status: "in_progress",
    _meta: { antigravity: { autoReview: { decision: "approve" } } },
  });
  await until(() => states(events).some((e) => e.activity === "Auto-approved: Running: npm test"), "the marker");
  server.update(SESSION, { sessionUpdate: "tool_call_update", toolCallId: "a1", status: "completed" });
  // In default mode, a call that ran without an ask and without the marker is not counted.
  server.update(SESSION, { sessionUpdate: "tool_call", toolCallId: "a2", title: "src/app.ts", kind: "read", status: "completed" });
  server.finishPrompt();
  await until(() => settledWith(events, /./), "the settled turn");
  assert.equal(states(events).at(-1)!.activity, "agy auto-approved 1 call: npm test");
});

test("the autoReview marker is read in each documented shape", () => {
  const meta = (autoReview: unknown) => ({ _meta: { antigravity: { autoReview } } }) as never;
  assert.equal(autoReviewApproved(meta(true)), true);
  assert.equal(autoReviewApproved(meta({ approved: true })), true);
  assert.equal(autoReviewApproved(meta({ decision: "allow_once" })), true);
  assert.equal(autoReviewApproved(meta({ decision: "Accepted" })), true);
  assert.equal(autoReviewApproved(meta({ decision: "deny" })), false);
  assert.equal(autoReviewApproved(meta(false)), false);
  assert.equal(autoReviewApproved({} as never), false);
});

// ---- delivery --------------------------------------------------------------------------

test("a message sent mid-turn is held and run after it, never forwarded to abort it", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events } = await launch(server);
  assert.equal(await handle.send({ text: "first" }), "started");
  assert.equal(await handle.send({ text: "second" }), "queued");
  assert.equal(await handle.sendIfIdle({ text: "only if idle" }), null);
  assert.equal(server.calls("session/prompt").length, 1, "the second prompt would cut into the first");

  server.finishPrompt();
  await until(() => server.calls("session/prompt").length === 2, "the queued turn");
  assert.deepEqual((server.calls("session/prompt")[1]!.params as { prompt: unknown }).prompt, [{ type: "text", text: "second" }]);
  assert.equal(kinds(events, "turn_done").length, 1);
  server.finishPrompt();
  await until(() => kinds(events, "turn_done").length === 2, "the queued turn's own turn_done");
  assert.equal(await handle.sendIfIdle({ text: "now idle" }), "started");
});

test("a direct send agy refuses before working on it rejects and owes no turn_done", async () => {
  const server = new FakeAcp(replies({ "session/prompt": new Fail(-32603, "Internal error", { details: "boom" }) }));
  const { handle, events } = await launch(server);
  await assert.rejects(handle.send({ text: "go" }), /agy: boom/);
  await new Promise((r) => setImmediate(r));
  assert.equal(kinds(events, "turn_done").length, 0);
});

test("a message queued behind a direct send that then fails still runs, and the card takes more", async () => {
  let server!: FakeAcp;
  let prompts = 0;
  // The first two prompts stay silent; the third shows work, so the closing send is accepted.
  const acceptThird = acceptAndHold(() => server);
  server = new FakeAcp(replies({ "session/prompt": (p: Record<string, unknown>) => (++prompts === 3 ? acceptThird(p) : HOLD) }));
  const { handle, events } = await launch(server);
  // agy has shown nothing yet, so the first send is still unaccepted when the second arrives.
  const first = handle.send({ text: "first" });
  await until(() => server.prompts.length === 1, "the first prompt");
  assert.equal(await handle.send({ text: "second" }), "queued");

  server.answer(server.prompts.shift()!, new Fail(-32603, "Internal error", { details: "boom" }));
  await assert.rejects(first, /agy: boom/);
  await until(() => server.calls("session/prompt").length === 2, "the queued turn to start");
  assert.deepEqual((server.calls("session/prompt")[1]!.params as { prompt: unknown }).prompt, [{ type: "text", text: "second" }]);

  server.finishPrompt();
  await until(() => kinds(events, "turn_done").length === 1, "the queued turn's turn_done");
  assert.equal(await handle.sendIfIdle({ text: "now idle" }), "started");
});

test("a capacity failure is accepted and ends as a capacity turn_done for the retry backstop", async () => {
  const server = new FakeAcp(replies({ "session/prompt": new Fail(429, "Rate limit exceeded. Try again later.") }));
  const { handle, events } = await launch(server);
  assert.equal(await handle.send({ text: "go" }), "started");
  await until(() => kinds(events, "turn_done").length === 1, "turn_done");
  const done = kinds(events, "turn_done")[0] as Extract<SdkEvent, { kind: "turn_done" }>;
  assert.equal(done.failure?.kind, "capacity");
  assert.match(done.failure!.message, /Rate limit exceeded/);
});

test("a request refused as too long ends every such turn with a plain context_overflow, never a rejected send", async () => {
  // Google's own words, as agy passes them on in the JSON-RPC error's details.
  const refusal = "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)";
  const server = new FakeAcp(replies({ "session/prompt": new Fail(400, "Bad Request", { details: refusal }) }));
  const { handle, events } = await launch(server);
  for (const [index, text] of ["go", "what do you mean?"].entries()) {
    // Accepted, not rejected: the outbox counts it delivered and never sends it again.
    assert.equal(await handle.sendIfIdle({ text }), "started");
    await until(() => kinds(events, "turn_done").length === index + 1, `turn_done ${index + 1}`);
    const done = kinds(events, "turn_done")[index] as Extract<SdkEvent, { kind: "turn_done" }>;
    assert.equal(done.failure?.kind, "context_overflow", JSON.stringify(done.failure));
    assert.match(done.failure!.message, /^This turn stopped: the request was about 1,196,265 tokens against .*limit of 1,048,575\. Compact the conversation or start a new one\./);
  }
  assert.equal(server.calls("session/prompt").length, 2, "each refused turn was sent once");
});

test("a turn that fails for another reason after one refused as too long ends as failed, not clean", async () => {
  const refusal = "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)";
  let prompts = 0;
  let server!: FakeAcp;
  // The second prompt is accepted (agy streams a reply), then fails for an ordinary reason.
  server = new FakeAcp(replies({
    "session/prompt": (p: Record<string, unknown>) => (prompts += 1) === 1 ? new Fail(400, "Bad Request", { details: refusal }) : acceptAndHold(() => server)(p),
  }));
  const { handle, events } = await launch(server);
  assert.equal(await handle.sendIfIdle({ text: "go" }), "started");
  await until(() => kinds(events, "turn_done").length === 1, "turn_done 1");
  assert.equal((kinds(events, "turn_done")[0] as Extract<SdkEvent, { kind: "turn_done" }>).failure?.kind, "context_overflow");
  assert.equal(await handle.sendIfIdle({ text: "again" }), "started");
  server.answer(server.prompts.shift()!, new Fail(500, "Internal error", { details: "backend unavailable" }));
  await until(() => kinds(events, "turn_done").length === 2, "turn_done 2");
  const done = kinds(events, "turn_done")[1] as Extract<SdkEvent, { kind: "turn_done" }>;
  // Neither capacity nor too long, and not a clean end: the overflow's notice and pause stand.
  assert.equal(done.failure?.kind, "failed", JSON.stringify(done.failure));
  assert.match(done.failure!.message, /^agy: /);
});

test("images travel as base64 blocks ahead of the text, when agy accepts them", async () => {
  const dir = tempDir("gemini-sdk-img-");
  const png = join(dir, "shot.png");
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  let server!: FakeAcp;
  // The recorded handshake advertises images.
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle } = await launch(server);
  await handle.send({ text: "what is this", images: [{ path: png, mediaType: null }] } as never);
  assert.deepEqual((server.calls("session/prompt")[0]!.params as { prompt: unknown }).prompt, [
    { type: "image", data: "iVBORw==", mimeType: "image/png" },
    { type: "text", text: "what is this" },
  ]);

  // An image-only message sends the image alone: an empty text block is not a valid prompt part.
  const only = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => only) }));
  const o = await launch(only);
  await o.handle.send({ text: "", images: [{ path: png, mediaType: null }] } as never);
  assert.deepEqual((only.calls("session/prompt")[0]!.params as { prompt: unknown }).prompt, [
    { type: "image", data: "iVBORw==", mimeType: "image/png" },
  ]);

  const blind = new FakeAcp(replies({ initialize: { ...INIT, agentCapabilities: { promptCapabilities: { image: false } } } }));
  const b = await launch(blind);
  await assert.rejects(b.handle.send({ text: "x", images: [{ path: png, mediaType: null }] } as never), /does not accept images in a prompt, so the screenshot was not sent\. Edit the message to remove it\./);
});

// ---- permissions -----------------------------------------------------------------------

test("Antigravity rejects a stale PR edit before approval and uses the command checkout for current edits", async t => {
  const edit = prEditHookFixture(t);
  const server = new FakeAcp(replies());
  const { handle, events, drained } = await launch(server);
  t.after(async () => { await handle.stop(); await drained; });
  const askForEdit = (toolCallId: string, command: string) => server.request("session/request_permission", {
    sessionId: SESSION, options: AGY_OPTIONS,
    toolCall: { toolCallId, name: "run_command", title: "Update the review title", kind: "execute",
      status: "pending", rawInput: { CommandLine: command, Cwd: "/work/second" } },
  });

  const stale = askForEdit("stale", edit.staleCommand);
  await until(() => server.responseTo(stale) !== undefined, "the stale PR edit refusal");
  assert.deepEqual(server.responseTo(stale), {
    jsonrpc: "2.0", id: stale, error: { code: -32000, message: edit.reason },
  });
  assert.equal(events.some(event => event.kind === "request"), false);

  const current = askForEdit("current", edit.currentCommand);
  await until(() => events.some(event => event.kind === "request"), "ordinary approval for the current PR edit");
  const request = events.find(event => event.kind === "request")?.request;
  assert.equal(request?.kind, "approval");
  assert.match(request.prompt, /Update the review title/);
  assert.equal(server.responseTo(current), undefined, "the current edit should wait for ordinary approval");
  await handle.answer(request.id, { kind: "option", number: 1, label: "Yes" });
  assert.deepEqual(server.responseTo(current), {
    jsonrpc: "2.0", id: current, result: { outcome: { outcome: "selected", optionId: "allow" } },
  });
  edit.assertRequests("gemini", SESSION, "/work/second");
});

test("Gemini SDK cancels a pending PR edit check when its turn is interrupted", { timeout: 5_000 }, async t => {
  const checking = deferred();
  const allowEdit = deferred();
  const edit = prEditHookFixture(t, () => {
    checking.resolve();
    return allowEdit.promise;
  });
  const server: FakeAcp = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events, drained } = await launch(server);
  t.after(async () => { allowEdit.resolve(); await handle.stop(); await drained; });
  assert.equal(await handle.send({ text: "Update the pull request" }), "started");
  const id = server.request("session/request_permission", {
    sessionId: SESSION, options: AGY_OPTIONS,
    toolCall: { toolCallId: "pr-edit-pending", name: "run_command", title: "Update the review title", kind: "execute",
      status: "pending", rawInput: { CommandLine: edit.currentCommand, Cwd: "/work/repo" } },
  });
  await checking.promise;
  await handle.interrupt();
  assert.deepEqual(server.calls("session/cancel").map(call => call.params), [{ sessionId: SESSION }]);
  assert.equal(server.responseTo(id), undefined);
  server.finishPrompt({ stopReason: "cancelled" });
  await until(() => kinds(events, "turn_done").length === 1, "the interrupted turn's turn_done");
  assert.equal(await handle.send({ text: "Start a new turn" }), "started");

  allowEdit.resolve();
  await until(() => server.responseTo(id) !== undefined || kinds(events, "request").length > 0, "the pending edit's outcome");
  assert.deepEqual(server.responseTo(id), { jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
  assert.equal(kinds(events, "request").length, 0);
});

test("Antigravity never answers a pending PR edit on a replacement connection", { timeout: 5_000 }, async t => {
  const checking = deferred();
  const allowEdit = deferred();
  const edit = prEditHookFixture(t, () => {
    checking.resolve();
    return allowEdit.promise;
  });
  const original = new FakeAcp(replies({ initialize: REMOTE_INIT }));
  const replacement = new FakeAcp(replies({ initialize: REMOTE_INIT, "session/new": { sessionId: SECOND } }));
  const { handle, events, drained } = await launchOn([original, replacement], { residentMcp: pinned() });
  t.after(async () => { allowEdit.resolve(); await handle.stop(); await drained; });
  const id = original.request("session/request_permission", {
    sessionId: SESSION, options: AGY_OPTIONS,
    toolCall: { toolCallId: "pending-on-old-connection", name: "run_command", kind: "execute",
      status: "pending", rawInput: { CommandLine: edit.currentCommand, Cwd: "/work/repo" } },
  });
  await checking.promise;
  assert.ok(handle.clearContext);
  await handle.clearContext();
  allowEdit.resolve();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(replacement.responseTo(id), undefined);
  assert.equal(kinds(events, "request").length, 0);
});

function ask(server: FakeAcp, sessionId = SESSION, options: unknown[] = AGY_OPTIONS): string {
  return server.request("session/request_permission", {
    sessionId,
    toolCall: {
      sessionUpdate: "tool_call",
      toolCallId: "w1",
      name: "write_file",
      title: "File app.ts",
      kind: "edit",
      status: "pending",
      content: [{ type: "diff", path: "src/app.ts", oldText: "a", newText: "b" }],
      locations: [{ path: "src/app.ts" }],
    },
    options,
  });
}

async function askedSession(opts: Partial<SdkLaunchOptions> = {}) {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": () => HOLD }));
  const run = await launch(server, opts);
  // The ask is the first sign of the agent working, so it is what accepts the send.
  const sending = run.handle.send({ text: "edit it" });
  await until(() => server.prompts.length === 1, "the prompt");
  return { server, ...run, sending };
}

for (const [label, number, optionId] of [
  ["Yes", 1, "allow"],
  ["No", 2, "deny"],
] as const) {
  test(`a permission ask answered "${label}" selects agy's ${optionId} option under its string id`, async () => {
    const { server, handle, events, sending } = await askedSession();
    const id = ask(server);
    assert.equal(await sending, "started");
    await until(() => kinds(events, "request").length === 1, "request");
    const request = (kinds(events, "request")[0] as Extract<SdkEvent, { kind: "request" }>).request;
    assert.deepEqual(request.options.map((o) => o.label), ["Yes", "No"]);
    assert.match(request.prompt, /^Gemini wants to edit a file\.\n\nFile app\.ts\n\nChanges: modify src\/app\.ts/);
    assert.ok(states(events).some((e) => e.activity === "Waiting for approval: File app.ts"));

    await handle.answer(request.id, { kind: "option", number, label });
    assert.deepEqual(server.responseTo(id), { jsonrpc: "2.0", id, result: { outcome: { outcome: "selected", optionId } } });
    await until(() => kinds(events, "request_resolved").length === 1, "request_resolved");
    assert.deepEqual(kinds(events, "request_resolved"), [{ kind: "request_resolved", requestId: request.id }]);
  });
}

test("Mission's operator-input tools, and the launch's preapproved ones, are allowed without a card", async () => {
  const mcpCall = (server: string, tool: string, toolCallId: string) => ({
    sessionUpdate: "tool_call",
    toolCallId,
    name: "call_mcp_tool",
    args: { Arguments: {}, ServerName: server, ToolName: tool },
    rawInput: { Arguments: {}, ServerName: server, ToolName: tool },
    status: "pending",
    kind: "execute",
    title: `MCP Tool ${tool}`,
  });
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events } = await launch(server, { mcp: MISSION as never, preapprovedMissionTools: ["create_task"] });
  assert.equal(await handle.send({ text: "ask the operator" }), "started");
  const allowed = [...OPERATOR_INPUT_TOOLS, "create_task"].map((tool, i) =>
    server.request("session/request_permission", { sessionId: SESSION, toolCall: mcpCall("mission-control", tool, `m${i}`), options: AGY_OPTIONS }));
  for (const id of allowed) {
    await until(() => server.responseTo(id) !== undefined, `the answer to ${id}`);
    assert.deepEqual(server.responseTo(id), { jsonrpc: "2.0", id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
  }
  assert.equal(kinds(events, "request").length, 0);

  // Another server's tool of the same name, and a Mission tool nobody preapproved, still ask.
  server.request("session/request_permission", { sessionId: SESSION, toolCall: mcpCall("probe-echo", "request_input", "f1"), options: AGY_OPTIONS });
  server.request("session/request_permission", { sessionId: SESSION, toolCall: mcpCall("mission-control", "delete_task", "f2"), options: AGY_OPTIONS });
  await until(() => kinds(events, "request").length === 2, "the two asks");
  const prompts = kinds(events, "request").map((e) => (e as Extract<SdkEvent, { kind: "request" }>).request.prompt);
  assert.deepEqual(prompts, [
    "Gemini wants to use the MCP tool request_input from probe-echo.",
    "Gemini wants to use the MCP tool delete_task from mission-control.",
  ]);
});

test("reproduces the Assess Shared Worktree Access create_task ask and handles native agy MCP trust cleanly", async () => {
  const createTaskCall = (server: string, toolCallId: string) => ({
    toolCallId,
    name: "call_mcp_tool",
    args: {
      ServerName: server,
      ToolName: "create_task",
      Arguments: { title: "Shared Materialized View for Persona Judges", intent: "Phase 1" },
    },
    rawInput: {
      ServerName: server,
      ToolName: "create_task",
      Arguments: { title: "Shared Materialized View for Persona Judges", intent: "Phase 1" },
    },
    kind: "execute" as const,
    title: "MCP Tool create_task",
  });

  // 1. Untrusted (or explicit `ask` rule): agy sends session/request_permission for create_task
  //    and Mission Control surfaces the exact observed prompt without silently bypassing it.
  {
    let server!: FakeAcp;
    server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
    const { handle, events } = await launch(server, { mcp: MISSION as never });
    assert.equal(await handle.send({ text: "Phase Assess Shared Worktree Access for Persona Judges" }), "started");
    const askId = server.request("session/request_permission", {
      sessionId: SESSION,
      toolCall: { sessionUpdate: "tool_call", ...createTaskCall("mission-control", "t-ask"), status: "pending" },
      options: AGY_OPTIONS,
    });
    await until(() => kinds(events, "request").length === 1, "create_task permission ask");
    const request = (kinds(events, "request")[0] as Extract<SdkEvent, { kind: "request" }>).request;
    assert.equal(request.prompt, "Gemini wants to use the MCP tool create_task from mission-control.");
    await handle.answer(request.id, { kind: "option", number: 1, label: "Yes" });
    assert.deepEqual(server.responseTo(askId), { jsonrpc: "2.0", id: askId, result: { outcome: { outcome: "selected", optionId: "allow" } } });
  }

  // 2. Trusted natively by agy (`mcp(mission-control/*)` in ~/.gemini/antigravity-cli/settings.json):
  //    agy executes create_task directly with no permission request. `SdkEvent` intentionally has
  //    no tool-output/receipt variant (embedded drivers surface live tool execution through `state`
  //    activity and read tool history from `transcript.jsonl`, while `onToolCall` reads `content`
  //    only for `gh pr create` URLs). Verify the running->completed activity transition, zero
  //    permission requests, zero false `pr_created` events, no spurious auto-mode note in default
  //    mode, and transcript decoding of the completed `call_mcp_tool` step.
  {
    let server!: FakeAcp;
    server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
    const { handle, events } = await launch(server, { mcp: MISSION as never });
    assert.equal(await handle.send({ text: "Create phase 1 task" }), "started");
    const trusted = createTaskCall("mission-control", "t-trusted");
    server.update(SESSION, { sessionUpdate: "tool_call", ...trusted, status: "in_progress" });
    await until(
      () => states(events).at(-1)?.state === "working" && states(events).at(-1)?.activity === "Running: MCP Tool create_task",
      "trusted create_task running activity",
    );
    assert.equal(kinds(events, "request").length, 0);
    server.update(SESSION, {
      sessionUpdate: "tool_call_update",
      ...trusted,
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: '{"id":"task-1"}' } }],
    });
    await until(
      () => states(events).at(-1)?.state === "working" && states(events).at(-1)?.activity === null,
      "trusted create_task completion clears activity",
    );
    assert.equal(kinds(events, "request").length, 0);
    assert.equal(kinds(events, "pr_created").length, 0);
    server.request("session/request_permission", {
      sessionId: SESSION,
      toolCall: { sessionUpdate: "tool_call", ...createTaskCall("other-server", "t-other"), status: "pending" },
      options: AGY_OPTIONS,
    });
    await until(() => kinds(events, "request").length === 1, "unrelated server still asks");
    const otherReq = (kinds(events, "request")[0] as Extract<SdkEvent, { kind: "request" }>).request;
    assert.equal(otherReq.prompt, "Gemini wants to use the MCP tool create_task from other-server.");
    await handle.answer(otherReq.id, { kind: "option", number: 2, label: "No" });
    server.finishPrompt({ stopReason: "end_turn" });
    await until(() => kinds(events, "turn_done").length === 1, "turn done");
    await until(() => states(events).at(-1)?.state === "idle", "settled idle");
    assert.equal(states(events).at(-1)?.activity ?? null, null, "user-allowlisted MCP call in default mode should not emit an auto-mode note");

    // Transcript history decodes `call_mcp_tool` for `mission-control:create_task` with its inner args.
    const decoded = parseAgyRecord({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-14T21:00:00Z",
      tool_calls: [{
        name: "call_mcp_tool",
        args: {
          ServerName: JSON.stringify("mission-control"),
          ToolName: JSON.stringify("create_task"),
          Arguments: JSON.stringify({ title: "Shared Materialized View for Persona Judges", intent: "Phase 1" }),
        },
      }],
    });
    assert.equal(decoded.length, 1);
    assert.deepEqual(decoded[0]?.tools, [{
      name: "mcp__mission-control__create_task",
      input: JSON.stringify({ title: "Shared Materialized View for Persona Judges", intent: "Phase 1" }),
    }]);
  }
});

test("an answer naming the wrong row is refused rather than guessed", async () => {
  const { server, handle, events } = await askedSession();
  ask(server);
  await until(() => kinds(events, "request").length === 1, "request");
  const request = (kinds(events, "request")[0] as Extract<SdkEvent, { kind: "request" }>).request;
  await assert.rejects(handle.answer(request.id, { kind: "option", number: 1, label: "No" }), /is "Yes", not "No"/);
  await assert.rejects(handle.answer(request.id, { kind: "text", text: "no thanks" }), /choosing one of its rows/);
  await assert.rejects(handle.answer("nope", { kind: "option", number: 1, label: "Yes" }), /no pending request/);
});

test("interrupt cancels the turn and answers every open ask cancelled first", async () => {
  const { server, handle, events } = await askedSession();
  const id = ask(server);
  await until(() => kinds(events, "request").length === 1, "request");
  await handle.interrupt();
  assert.deepEqual(server.responseTo(id), { jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
  assert.deepEqual(server.calls("session/cancel").map((c) => c.params), [{ sessionId: SESSION }]);
  await until(() => kinds(events, "request_resolved").length === 1, "request_resolved");
  server.finishPrompt({ stopReason: "cancelled", usage: { inputTokens: 132, outputTokens: 118, cachedReadTokens: 18784 } });
  await until(() => kinds(events, "turn_done").length === 1, "turn_done");
  // A cancelled turn still spent tokens, and they are recorded.
  assert.equal((kinds(events, "turn_done")[0] as Extract<SdkEvent, { kind: "turn_done" }>).usage?.input, 132);
});

test("an ask still in transit when the operator interrupts is answered cancelled and never shown", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events } = await launch(server);
  assert.equal(await handle.send({ text: "go" }), "started");
  await handle.interrupt();
  // agy wrote this before it read the cancel.
  const id = ask(server);
  await until(() => server.responseTo(id) !== undefined, "the late ask's answer");
  assert.deepEqual(server.responseTo(id), { jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
  assert.equal(kinds(events, "request").length, 0);
  server.finishPrompt({ stopReason: "cancelled" });
  await until(() => kinds(events, "turn_done").length === 1, "turn_done");
  // The next turn's asks are shown again.
  assert.equal(await handle.send({ text: "again" }), "started");
  ask(server);
  await until(() => kinds(events, "request").length === 1, "the next turn's ask");
});

test("an ask's rows: No is always offered, and only a session-scoped always option is", () => {
  const bare = permissionRows([{ optionId: "allow", name: "Allow", kind: "allow_once" }]);
  assert.deepEqual(bare.rows.map((r) => r.label), ["Yes", "No"]);
  assert.equal(bare.choices.get("No"), null, "answered cancelled");
  // A later build that adds "always" options: the session-scoped one only, never the saved rule.
  const later = permissionRows([
    { optionId: "allow_always_and_save", name: "Allow for all future sessions", kind: "allow_always" },
    { optionId: "allow_always", name: "Allow for this session", kind: "allow_always" },
    ...AGY_OPTIONS as never[],
  ]);
  assert.deepEqual(later.rows.map((r) => r.label), ["Yes", "Yes, and don't ask again", "No"]);
  assert.equal(later.rows[1]!.detail, "Allow for this session");
  assert.equal(later.choices.get("Yes, and don't ask again"), "allow_always");
  assert.equal(later.choices.get("No"), "deny");
});

test("an ask for a session this card is not bound to is cancelled, not shown", async () => {
  const server = new FakeAcp(replies());
  const { events } = await launch(server);
  const id = ask(server, "someone-else");
  await until(() => server.responseTo(id) !== undefined, "the refusal");
  assert.deepEqual(server.responseTo(id), { jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
  assert.equal(kinds(events, "request").length, 0);
  const fs = server.request("fs/read_text_file", { path: "/etc/passwd" });
  await until(() => server.responseTo(fs) !== undefined, "the fs refusal");
  assert.equal((server.responseTo(fs)!.error as { code: number }).code, -32601);
});

// ---- clear and exit --------------------------------------------------------------------

test("clearContext opens a new ACP session, reapplies the launch settings, closes the old one and rebinds as cleared", async () => {
  const server = new FakeAcp(replies());
  const { handle, events } = await launch(server, { model: "gemini-4-carbon", permissionMode: "plan" });
  await handle.clearContext!();
  assert.equal(server.calls("session/new").length, 2);
  assert.deepEqual(server.calls("session/set_model").at(-1)!.params, { sessionId: SECOND, modelId: "gemini-4-carbon" });
  assert.deepEqual(server.calls("session/set_mode").at(-1)!.params, { sessionId: SECOND, modeId: "plan" });
  await until(() => server.calls("session/close").length === 1, "the old conversation's close");
  assert.deepEqual(server.calls("session/close")[0]!.params, { sessionId: SESSION });
  await until(() => kinds(events, "bound").length === 2, "the rebind");
  const rebind = kinds(events, "bound").at(-1) as Extract<SdkEvent, { kind: "bound" }>;
  assert.equal(rebind.agentSessionId, SECOND);
  assert.equal(rebind.cleared, true);
  // The old conversation's late frames belong to nobody now.
  const before = events.length;
  server.update(SESSION, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(events.length, before);
});

test("a clear whose replacement refuses Plan preserves the original conversation's mode confirmation requirement", async () => {
  let server!: FakeAcp;
  const noPlan = new Fail(-32603, "Internal error", { details: "Plan mode is unavailable here." });
  server = new FakeAcp(replies({
    "session/set_mode": ({ sessionId, modeId }: Record<string, unknown>) => {
      if (sessionId === SECOND) return noPlan;
      if (modeId === "auto") {
        server.update(SESSION, { sessionUpdate: "current_mode_update", currentModeId: "plan" });
        return {};
      }
      return CONFIRM_MODE;
    },
    "session/set_config_option": { configOptions: [{ id: "mode", currentValue: "auto" }] },
    "session/prompt": acceptAndHold(() => server),
  }));
  const { handle, events } = await launch(server, { permissionMode: "plan" });
  await assert.rejects(handle.setPermissionMode!("auto"), /Antigravity reported Plan instead of Auto/);
  await assert.rejects(handle.clearContext!(), /Plan approvals/);
  assert.equal(kinds(events, "bound").length, 1, "the card still names the old conversation");
  assert.deepEqual(kinds(events, "permission_mode").at(-1), { kind: "permission_mode", mode: "plan" });
  await assert.rejects(handle.setPermissionMode!("plan"), /Antigravity reported Auto instead of Plan/);
  assert.deepEqual(server.calls("session/set_config_option").at(-1)?.params, {
    sessionId: SESSION, configId: "mode", value: "plan",
  });
  await until(() => events.findLast(e => e.kind === "permission_mode")?.mode === "auto", "the original conversation's correlated reply");
  assert.equal(await handle.send({ text: "still here" }), "started");
  assert.equal((server.calls("session/prompt").at(-1)!.params as { sessionId: string }).sessionId, SESSION);
  // The refused replacement is retired: its frames move nothing.
  await new Promise((r) => setTimeout(r, 10));
  const before = events.length;
  server.update(SECOND, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "stray" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(events.length, before);
});

test("Clear Context switches from Google quota-only billing to the paid replacement's first turn", async () => {
  const server = new FakeAcp(replies());
  // Both conversations start at step-1, so only the conversation ID distinguishes their turns.
  server.replies["session/prompt"] = answerWith(() => server, "ok", { inputTokens: 400, outputTokens: 10 }, "step-1");
  let paidChecks = 0;
  server.readLoginBilling = async () => {
    paidChecks++;
    return "api";
  };
  const { handle, events } = await launch(server, { model: "gemini-4-neon-high" });
  try {
    await handle.send({ text: "before clear" });
    await until(() => kinds(events, "turn_done").length === 1, "original Google turn");
    assert.equal(paidChecks, 0);

    server.replies["session/new"] = { ...NEW_SESSION, sessionId: SECOND, _meta: undefined };
    await handle.clearContext!();
    assert.equal(paidChecks, 1);
    await handle.send({ text: "after clear" });
    await until(() => kinds(events, "turn_done").length === 2, "first paid replacement turn");
    assert.deepEqual(server.calls("session/prompt")[1]!.params, {
      sessionId: SECOND, prompt: [{ type: "text", text: "after clear" }],
    });
    const [original, paid] = events.filter(e => e.kind === "turn_done").map(e => e.usage);
    assert.equal(original?.turnId, `${SESSION}:step-1`);
    assert.equal(original?.quotaOnly, true);
    assert.equal(original?.costUsd, null);
    assert.equal(original?.models?.[0]?.apiEquivalent, undefined);
    const costUsd = (400 * 3 + 10 * 15) / 1_000_000;
    assert.equal(paid?.turnId, `${SECOND}:step-1`);
    assert.equal(paid?.quotaOnly, undefined);
    assert.equal(paid?.costUsd, costUsd);
    assert.deepEqual(paid?.models?.[0]?.apiEquivalent, { costUsd, pricingVersion: GEMINI_PRICE_VERSION });
  } finally {
    await handle.stop();
  }
});

test("Clear Context preserves Google quota-only billing when the paid replacement rejects Plan approvals", async () => {
  const server = new FakeAcp(replies({
    "session/prompt": { stopReason: "end_turn", usage: { inputTokens: 400, outputTokens: 10 } },
  }));
  // Only the replacement lacks the recorded Google tier and needs a login check.
  const steps: string[] = [];
  server.readLoginBilling = async () => {
    steps.push("paid login");
    return "api";
  };
  const { handle, events } = await launch(server, { model: "gemini-4-neon-high", permissionMode: "plan" });
  try {
    await handle.send({ text: "before clear" });
    await until(() => kinds(events, "turn_done").length === 1, "original Google turn");
    assert.equal(steps.length, 0);
    server.replies["session/new"] = { ...NEW_SESSION, sessionId: SECOND, _meta: undefined };
    server.replies["session/set_mode"] = () => {
      steps.push("reject mode");
      return new Fail(-32602, "Replacement plan mode unavailable");
    };
    await assert.rejects(handle.clearContext!(), /Plan approvals: Replacement plan mode unavailable/);
    assert.deepEqual(steps, ["paid login", "reject mode"]);
    assert.deepEqual(server.calls("session/set_mode").at(-1)!.params, { sessionId: SECOND, modeId: "plan" });

    await handle.send({ text: "after failed clear" });
    await until(() => kinds(events, "turn_done").length === 2, "original conversation after failed clear");
    assert.deepEqual(events.filter(e => e.kind === "bound").map(e => e.agentSessionId), [SESSION]);
    assert.deepEqual(server.calls("session/prompt").map(m => m.params), ["before clear", "after failed clear"].map(text =>
      ({ sessionId: SESSION, prompt: [{ type: "text", text }] })));
    for (const { usage } of events.filter(e => e.kind === "turn_done")) {
      assert.ok(usage);
      assert.ok(usage.turnId?.startsWith(`${SESSION}:`));
      assert.equal(usage.quotaOnly, true);
      assert.equal(usage.costUsd, null);
      assert.equal(usage.models?.[0]?.apiEquivalent, undefined);
    }
  } finally {
    await handle.stop();
  }
});

test("a clear that fails after the running turn ended still runs what was queued behind it", async () => {
  let server!: FakeAcp;
  let opened = 0;
  server = new FakeAcp(replies({
    "session/new": () => (opened++ === 0 ? { ...NEW_SESSION, sessionId: SESSION } : HOLD),
    "session/prompt": acceptAndHold(() => server),
  }));
  const { handle, events } = await launch(server);
  assert.equal(await handle.send({ text: "first" }), "started");
  assert.equal(await handle.send({ text: "second" }), "queued");
  const clearing = handle.clearContext!();
  await until(() => server.calls("session/new").length === 2, "the replacement session/new");
  // The interrupted turn ends while the clear is still waiting on agy.
  server.finishPrompt({ stopReason: "cancelled" });
  await until(() => kinds(events, "turn_done").length === 1, "the interrupted turn's turn_done");
  assert.equal(server.calls("session/prompt").length, 1, "nothing runs mid-clear");
  server.answer(server.calls("session/new").at(-1)!.id as number, new Fail(-32603, "Internal error", { details: "no more sessions" }));
  await assert.rejects(clearing, /no more sessions/);
  await until(() => server.calls("session/prompt").length === 2, "the queued turn");
  const queued = server.calls("session/prompt")[1]!.params as { sessionId: string; prompt: unknown };
  assert.equal(queued.sessionId, SESSION);
  assert.deepEqual(queued.prompt, [{ type: "text", text: "second" }]);
});

test("a message queued when the stream fails is never reported complete", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events, drained } = await launch(server);
  assert.equal(await handle.send({ text: "running" }), "started");
  assert.equal(await handle.send({ text: "queued" }), "queued");
  server.break(new Error("agy sent one message longer than 64 MiB, which is more than this daemon can hold as a single string."));
  await drained;
  assert.equal(server.calls("session/prompt").length, 1, "agy never received the queued message");
  // Only the running turn ends; the queued one leaves with the session, not as finished work.
  assert.equal(kinds(events, "turn_done").length, 1);
  assert.equal(events.at(-1)!.kind, "exited");
});

test("a stream that fails on a frame closes the child before it reports the exit", async () => {
  const server = new FakeAcp(replies());
  const { events, drained } = await launch(server);
  server.break(new Error("agy sent one message longer than 64 MiB, which is more than this daemon can hold as a single string."));
  await drained;
  assert.equal(server.closed, true, "a child that outlives its stream has nobody left to stop it");
  const exited = events.at(-1) as Extract<SdkEvent, { kind: "exited" }>;
  assert.equal(exited.kind, "exited");
  assert.match(exited.reason, /longer than 64 MiB/);
});

test("an agy that never answers initialize fails the launch and is closed", async () => {
  const server = new FakeAcp(replies({ initialize: HOLD }));
  const spec = geminiSdkSpec({ connect: async () => server, initializeTimeoutMs: 20 });
  await assert.rejects(
    spec.launch(BASE_OPTIONS),
    /could not start its Agent Client Protocol server: it did not answer initialize within/,
  );
  assert.equal(server.closed, true);
  assert.equal(server.calls("session/new").length, 0);
});

test("the child going away ends the stream with a resumable exit and clears open asks", async () => {
  const { server, events, drained } = await askedSession();
  ask(server);
  await until(() => kinds(events, "request").length === 1, "request");
  server.end();
  await drained;
  assert.equal(kinds(events, "request_resolved").length, 1);
  const exited = events.at(-1) as Extract<SdkEvent, { kind: "exited" }>;
  assert.equal(exited.kind, "exited");
  assert.equal(exited.resumable, true);
});

// ---- pure projections ------------------------------------------------------------------

test("permission modes map onto agy's ACP mode ids, and bypass onto none", () => {
  assert.equal(geminiAcpMode("default"), "default");
  assert.equal(geminiAcpMode("acceptEdits"), "accept-edits");
  assert.equal(geminiAcpMode("plan"), "plan");
  assert.equal(geminiAcpMode("auto"), "auto");
  assert.equal(geminiAcpMode("bypassPermissions"), null);
  assert.equal(geminiAcpMode(null), null);
  // The recorded session lists every mode the table targets.
  const listed = (NEW_SESSION.modes as { availableModes: Array<{ id: string }> }).availableModes.map((m) => m.id);
  for (const mode of ["default", "acceptEdits", "plan", "auto"] as const) {
    assert.ok(listed.includes(geminiAcpMode(mode)!), `${mode} has no recorded ACP mode`);
  }
});

test("activity lines are one clipped line", () => {
  assert.equal(toolActivity({ title: "npm test", kind: "execute" }), "Running: npm test");
  assert.equal(toolActivity({ title: "", kind: "search" }), "Searching");
  assert.equal(toolActivity({ title: "x".repeat(300), kind: "other" })!.length, 120);
  assert.equal(thoughtActivity("**Checking the tests**\nmore"), "Thinking: Checking the tests");
  assert.equal(thoughtActivity("no subject"), "Thinking");
});

test("usage is taken as agy reports it, non-overlapping, and a turn without usage writes no row", () => {
  assert.equal(usageFrom({ stopReason: "end_turn" }, "m"), null);
  assert.equal(usageFrom({ stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }, "m"), null);
  assert.equal(usageFrom({ stopReason: "end_turn", usage: { inputTokens: -4, outputTokens: Number.NaN } } as never, "m"), null);
  // A turn served entirely from the cache is still a turn.
  assert.equal(usageFrom({ stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 5 } } as never, "m")!.cacheRead, 5);
  // Without a turn id it is the card's chip only, with no ledger row.
  const chip = usageFrom({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }, null)!;
  assert.equal(chip.modelId, null);
  assert.equal(chip.turnId, undefined);
  assert.equal(chip.models, undefined);
  // The recorded turn: input excludes the cache, and the parts sum to agy's own total.
  const recorded = RECORDED.find((r) => r.step === "prompt-stream" && r.dir === "in" && "result" in r.frame)!.frame.result as never;
  const usage = usageFrom(recorded, RECORDED_MODEL, "s:step-3", "api")!;
  const total = ((recorded as { usage: { totalTokens: number } }).usage).totalTokens;
  assert.equal(usage.input + usage.cacheRead + usage.cacheWrite + usage.output, total);
  assert.equal(usage.turnId, "s:step-3");
  assert.deepEqual(usage.models, [{
    modelId: RECORDED_MODEL,
    input: usage.input,
    output: usage.output,
    reasoningOutput: usage.reasoningOutput,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    reportedCostUsd: null,
    apiEquivalent: { costUsd: usage.costUsd!, pricingVersion: GEMINI_PRICE_VERSION },
  }]);
});

test("a permission prompt names the command or the MCP tool, and stays bounded", () => {
  const prompt = permissionPrompt({ toolCallId: "c", title: "rm -rf build", kind: "execute", content: [{ type: "content", content: { type: "text", text: "y".repeat(5000) } }] });
  assert.match(prompt, /^Gemini wants to run a command\.\n\nrm -rf build/);
  assert.equal(prompt.length, 2000);
  const mcp = permissionPrompt({
    toolCallId: "m",
    name: "call_mcp_tool",
    title: "MCP Tool echo",
    kind: "execute",
    args: { Arguments: { text: "ping" }, ServerName: "probe-echo", ToolName: "echo" },
  } as never);
  assert.equal(mcp, "Gemini wants to use the MCP tool echo from probe-echo.");
});

test("failures are classified into agy's kinds, keeping Phase 1's, and redacted", () => {
  assert.equal(classifyGeminiFailure(new AppServerError(429, "Rate limit exceeded. Try again later.")).kind, "capacity");
  assert.equal(classifyGeminiFailure(new AppServerError(-32000, "Authentication required")).kind, "signed-out");
  assert.equal(classifyGeminiFailure(new Error("not logged in")).kind, "signed-out");
  assert.equal(classifyGeminiFailure(new AgyNotInstalledError()).kind, "not-installed");
  assert.equal(classifyGeminiFailure(new AgyVersionError("too-old", "1.4.0")).kind, "too-old");
  assert.equal(classifyGeminiFailure(new Error("wrapped", { cause: new AgyVersionError("too-old", "1.4.0") })).kind, "too-old");
  assert.equal(classifyGeminiFailure(new Error(QUOTA_TEXT)).kind, "quota");
  assert.equal(classifyGeminiFailure(new AppServerError(-32603, "RESOURCE_EXHAUSTED")).kind, "capacity");
  assert.equal(classifyGeminiFailure(new AppServerError(503, "RESOURCE_EXHAUSTED: model is overloaded")).kind, "capacity");
  assert.equal(classifyGeminiFailure(new AppServerError(429, "RESOURCE_EXHAUSTED: quota exceeded")).kind, "quota");
  assert.equal(classifyGeminiFailure(new GeminiInteractivePromptError()).kind, "interactive-prompt");
  assert.equal(classifyGeminiFailure(new AppServerError(-32000, "IneligibleTierError: not eligible")).kind, "unsupported-account");
  const other = classifyGeminiFailure(new AppServerError(-32603, "Internal error", { details: "Session not found" }));
  assert.equal(other.kind, "other");
  assert.match(other.message, /Session not found/);
  const leaked = classifyGeminiFailure(new Error("bad request https://x/v1?key=AIzaSyA1234567890abcdefghijklmnopqrstuv Bearer ya29.secret"));
  assert.doesNotMatch(leaked.message, /AIza|ya29/);
  assert.doesNotMatch(geminiLaunchError("start", new Error("ended.")).message, /\.\./);
  assert.ok(geminiLaunchError("start", new AgyNotInstalledError()).message.includes(AGY_NOT_INSTALLED_REMEDY));
});

test("the embedded runtime, its interrupt, its Work Queue and its default land together, SDK only", () => {
  const caps = HARNESS_CAPABILITIES.gemini;
  assert.deepEqual(caps.runtimes, ["sdk"]);
  assert.ok(caps.interrupt?.runtimes.includes("sdk"));
  assert.ok(caps.workQueue);
  assert.equal(HARNESSES.gemini.sdk?.answersRequests, true);
  assert.equal(DEFAULT_HARNESSES_SESSION_RUNTIMES.gemini, "sdk");
  // Still a preview harness: nothing above is offered while the flag is off.
  assert.equal(caps.previewFlag, "gemini-integration");
});

test("agy applies effort after model selection on launch, resume, live changes and clear", async () => {
  for (const resume of [null, SESSION]) {
    const server = new FakeAcp(replies({
      ...(resume ? { "session/new": { ...NEW_SESSION, sessionId: SECOND } } : {}),
      "session/set_config_option": ({ value }: Record<string, unknown>) => ({
        configOptions: [{ id: "thought_level", currentValue: value }],
      }),
    }));
    const { handle, connected } = await launch(server, { resume, model: "gemini-4-neon-high", effort: "medium" });
    assert.ok(!connected.args.includes("--effort"), "agy acp has no effort flag");
    await handle.setEffort!("low");
    await changeModel(handle, "gemini-4-carbon-medium");
    await handle.clearContext!();
    const writes = server.sent.filter(m => m.method === "session/set_model" || m.method === "session/set_config_option");
    assert.deepEqual(writes.map(m => (m.params as { value?: string }).value ?? "model"),
      ["model", "medium", "low", "model", "low", "model", "low"]);
    assert.deepEqual(writes[1]!.params, { sessionId: SESSION, configId: "thought_level", value: "medium" });
    assert.deepEqual(writes.at(-1)!.params, { sessionId: SECOND, configId: "thought_level", value: "low" });
    await handle.stop();
  }
});

for (const { startup, resume, initialize } of [
  { startup: "session/new", resume: null, initialize: INIT },
  { startup: "session/resume", resume: SECOND, initialize: INIT },
  { startup: "session/load", resume: SECOND, initialize: LOAD_ONLY },
]) {
  test(`${startup} reports rejected effort after model selection without binding or prompting`, async (t) => {
    // A rejected launch returns no handle, so observe the driver's events before launch.
    const emit = t.mock.method(EventStream.prototype, "emit");
    const server = new FakeAcp(replies({
      initialize,
      "session/set_config_option": new Fail(-32602, "Low effort unavailable"),
      "session/prompt": new Fail(-32603, "Unexpected startup prompt"),
    }));
    const model = "gemini-4-neon-high";
    await assert.rejects(
      launch(server, { resume, model, effort: "low", prompt: "start work" }),
      /agy could not set low effort: Low effort unavailable/,
    );
    const sessionId = resume ?? SESSION;
    const calls = server.sent.filter(m => typeof m.method === "string" && m.method.startsWith("session/"));
    assert.deepEqual(calls.map(m => m.method), [startup, "session/set_model", "session/set_config_option"]);
    assert.deepEqual(calls[1]!.params, { sessionId, modelId: model });
    assert.deepEqual(calls[2]!.params, { sessionId, configId: "thought_level", value: "low" });
    assert.equal(server.calls("session/prompt").length, 0);
    assert.equal(server.closed, true);
    const events = emit.mock.calls.map(call => call.arguments[0]);
    assert.equal(kinds(events, "bound").length, 0);
    assert.equal(kinds(events, "exited").length, 1);
  });
}

test("Clear Context keeps the original conversation and effort when agy rejects effort on the replacement", async () => {
  const levels = new Map<string, string>();
  const prompts: Array<{ sessionId: string; effort: string | undefined }> = [];
  const server = new FakeAcp(replies({
    "session/set_model": ({ sessionId }: Record<string, unknown>) => {
      levels.set(String(sessionId), "high");
      return {};
    },
    "session/set_config_option": ({ sessionId, value }: Record<string, unknown>) => {
      if (sessionId === SECOND) return new Fail(-32602, "Replacement effort unavailable");
      levels.set(String(sessionId), String(value));
      return { configOptions: [{ id: "thought_level", currentValue: value }] };
    },
    "session/prompt": ({ sessionId }: Record<string, unknown>) => {
      prompts.push({ sessionId: String(sessionId), effort: levels.get(String(sessionId)) });
      return { stopReason: "end_turn" };
    },
  }));
  const { handle, events } = await launch(server, { model: "gemini-4-neon-high", effort: "low" });
  try {
    await assert.rejects(handle.clearContext!(), /agy could not set low effort: Replacement effort unavailable/);
    assert.deepEqual(server.calls("session/set_config_option").map(m => m.params),
      [SESSION, SECOND].map(sessionId => ({ sessionId, configId: "thought_level", value: "low" })));
    assert.equal(await handle.send({ text: "continue after failed clear" }), "started");
    await until(() => kinds(events, "turn_done").length === 1, "prompt after rejected clear");
    assert.deepEqual(prompts, [{ sessionId: SESSION, effort: "low" }]);
    assert.deepEqual(events.filter(e => e.kind === "bound").map(e => [e.agentSessionId, e.effort]), [[SESSION, "low"]]);
  } finally {
    await handle.stop();
  }
});

test("Neon xhigh rejects Carbon before sending a model switch to agy", async () => {
  const server = new FakeAcp(replies({
    "session/set_config_option": { configOptions: [{ id: "thought_level", currentValue: "xhigh" }] },
  }));
  const { handle } = await launch(server, { model: "gemini-4-neon-high", effort: "xhigh" });
  try {
    await assert.rejects(changeModel(handle, "gemini-4-carbon-medium"), /does not offer xhigh/);
    assert.deepEqual(server.calls("session/set_model").map(m => m.params), [
      { sessionId: SESSION, modelId: "gemini-4-neon-high" },
    ]);
    assert.equal(server.calls("session/set_config_option").length, 1);
  } finally {
    await handle.stop();
  }
});

async function launchForModelSwitch(effort: "low" | null = "low") {
  const neon = "gemini-4-neon-high";
  const carbon = "gemini-4-carbon-medium";
  const active = { model: "", effort: "" };
  const prompts: Array<{ model: string; effort: string }> = [];
  const server = new FakeAcp(replies({
    "session/set_model": ({ modelId }: Record<string, unknown>) => {
      active.model = String(modelId);
      active.effort = active.model === neon ? "high" : "medium";
      return {};
    },
    "session/set_config_option": ({ value }: Record<string, unknown>) => {
      // Carbon silently keeps its default. Re-selecting Neon also resets the level.
      if (active.model === neon) active.effort = String(value);
      return { configOptions: [{ id: "thought_level", currentValue: active.effort }] };
    },
    "session/prompt": () => {
      prompts.push({ ...active });
      return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } };
    },
  }));
  const { handle, events } = await launch(server, { model: neon, effort });
  return { handle, events, server, active, prompts, neon, carbon };
}

test("a late Neon Medium update cannot settle Neon High or change the effort restored after a clamp", async () => {
  const high = "gemini-4-neon-high";
  const server = new FakeAcp(replies({ "session/prompt": { stopReason: "end_turn" } }));
  // The first selection gets only the empty RPC reply. Its notification arrives during the next one.
  const { handle, events } = await launch(server, { model: "gemini-4-neon-medium" });
  const notify = (level: string) => server.update(SESSION, {
    sessionUpdate: "config_option_update",
    configOptions: [{ id: "model", currentValue: "gemini-4-neon" }, { id: "thought_level", currentValue: level }],
  });
  try {
    server.replies["session/set_model"] = HOLD;
    const selection = changeModel(handle, high);
    await until(() => server.calls("session/set_model").length === 2, "select Neon High");
    assert.equal(await handle.send({ text: "waiting for high" }), "queued");
    notify("medium");
    server.answer(server.calls("session/set_model")[1]!.id as number, {});
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(server.calls("session/prompt").length, 0, "the late Medium update must not release work");
    notify("high");
    assert.deepEqual(await selection, { modelId: high, effort: "high" });
    await until(() => kinds(events, "turn_done").length === 1, "queued prompt on Neon High");
    assert.equal(server.calls("session/prompt").length, 1);

    server.replies["session/set_config_option"] = ({ value }: Record<string, unknown>) => ({
      configOptions: [{ id: "thought_level", currentValue: value === "low" ? "medium" : value }],
    });
    await assert.rejects(handle.setEffort!("low"), /did not confirm low effort/);
    assert.deepEqual(server.calls("session/set_config_option").map(m => m.params),
      ["low", "high"].map(value => ({ sessionId: SESSION, configId: "thought_level", value })));
  } finally {
    await handle.stop();
  }
});

for (const reselect of [false, true]) {
  test(reselect
    ? "returning to suffixless Neon ignores a delayed Medium update and restores the newly confirmed High"
    : "switching from Neon High to suffixless Neon confirms Medium and restores it after a clamp", async () => {
    const neon = "gemini-4-neon";
    const current = reselect ? "high" : "medium";
    const options = (level: string) => [
      { id: "model", currentValue: neon }, { id: "thought_level", currentValue: level },
    ];
    const prompts: string[] = [];
    let active = current;
    const server = new FakeAcp(replies({
      "session/set_config_option": HOLD,
      "session/prompt": () => {
        prompts.push(active);
        return { stopReason: "end_turn" };
      },
    }));
    // No notification for the initial selection until we are selecting Neon again.
    const { handle, events } = await launch(server, { model: reselect ? neon : "gemini-4-neon-high" });
    try {
      if (reselect) {
        server.replies["session/set_model"] = { configOptions: [{ id: "thought_level", currentValue: "medium" }] };
        await changeModel(handle, "gemini-4-carbon-medium");
      }
      server.replies["session/set_model"] = HOLD;
      const selection = changeModel(handle, neon);
      await until(() => server.calls("session/set_model").length === (reselect ? 3 : 2), "select suffixless Neon");
      const request = server.calls("session/set_model").at(-1)!;
      assert.equal(await handle.send({ text: "waiting" }), "queued");
      server.update(SESSION, { sessionUpdate: "config_option_update", configOptions: options(reselect ? "medium" : "high") });
      server.answer(request.id as number, {});
      server.update(SESSION, { sessionUpdate: "config_option_update", configOptions: options(current) });
      await until(() => server.calls("session/set_config_option").length === 1, "request-specific model confirmation");
      const confirmation = server.calls("session/set_config_option")[0]!;
      assert.deepEqual(confirmation.params, { sessionId: SESSION, configId: "model", value: neon });
      assert.equal(server.calls("session/prompt").length, 0);
      server.answer(confirmation.id as number, { configOptions: options(current) });
      assert.deepEqual(await selection, { modelId: neon, effort: current });
      await until(() => kinds(events, "turn_done").length === 1, "queued turn on confirmed Neon");

      server.replies["session/set_config_option"] = ({ value }: Record<string, unknown>) => {
        active = value === "xhigh" ? "low" : String(value);
        return { configOptions: options(active) };
      };
      await assert.rejects(handle.setEffort!("xhigh"), /did not confirm xhigh effort/);
      assert.deepEqual(server.calls("session/set_config_option").slice(1).map(m => m.params),
        ["xhigh", current].map(value => ({ sessionId: SESSION, configId: "thought_level", value })));
      await handle.send({ text: "after clamp" });
      await until(() => kinds(events, "turn_done").length === 2, "turn at restored effort");
      assert.deepEqual(prompts, [current, current]);
    } finally {
      await handle.stop();
    }
  });
}

test("a model selector cannot change agy outside its delivery scope", async () => {
  const server = new FakeAcp(replies());
  const { handle } = await launch(server);
  try {
    const expired = await handle.withModelChange!(async select => {
      await assert.rejects(handle.withModelChange!(async () => {}), /already in progress/);
      return select;
    });
    await handle.withModelChange!(async () => {
      await assert.rejects(expired("gemini-4-neon-high"), /already finished/);
    });
    assert.equal(server.calls("session/set_model").length, 0);
  } finally {
    await handle.stop();
  }
});

for (const exit of ["returns", "throws"] as const) {
  test(`a model scope waits for an outstanding selection when its callback ${exit} early`, async () => {
    const server = new FakeAcp(replies({ "session/set_model": HOLD, "session/prompt": { stopReason: "end_turn" } }));
    const { handle, events } = await launch(server);
    const carbon = "gemini-4-carbon-medium";
    try {
      let settled = false;
      const scope = handle.withModelChange!(async select => {
        void select(carbon);
        if (exit === "throws") throw new Error("callback failed");
        return "done";
      }).catch((err: Error) => err.message).finally(() => { settled = true; });
      await until(() => server.calls("session/set_model").length === 1, "outstanding selection");
      assert.equal(await handle.send({ text: "queued" }), "queued");
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(settled, false);
      await assert.rejects(handle.withModelChange!(async () => {}), /already in progress/);
      assert.equal(server.calls("session/prompt").length, 0);
      server.answer(server.calls("session/set_model")[0]!.id as number, {
        configOptions: [{ id: "thought_level", currentValue: "medium" }],
      });
      assert.equal(await scope, exit === "throws" ? "callback failed" : "done");
      await until(() => kinds(events, "turn_done").length === 1, "delivery after the scope settles");
      assert.equal(server.calls("session/prompt").length, 1);
    } finally {
      await handle.stop();
    }
  });
}

test("a model scope retains a detached rejection that settles before its callback returns", async () => {
  const server = new FakeAcp(replies({ "session/set_model": new Fail(-32602, "Carbon unavailable") }));
  const { handle } = await launch(server);
  try {
    await assert.rejects(handle.withModelChange!(async select => {
      void select("gemini-4-carbon-medium");
      await new Promise<void>(resolve => setImmediate(resolve));
    }), /Carbon unavailable/);

    const neon = "gemini-4-neon-high";
    const result = await handle.withModelChange!(async select => {
      await assert.rejects(select("gemini-4-carbon-medium"), /Carbon unavailable/);
      server.replies["session/set_model"] = { configOptions: [{ id: "thought_level", currentValue: "high" }] };
      return select(neon);
    });
    assert.deepEqual(result, { modelId: neon, effort: "high" });
  } finally {
    await handle.stop();
  }
});

test("a model scope rejects overlapping selections and reports a detached selection failure", async () => {
  const server = new FakeAcp(replies({ "session/set_model": HOLD }));
  const { handle } = await launch(server);
  try {
    const scope = handle.withModelChange!(async select => {
      void select("gemini-4-carbon-medium");
      await assert.rejects(select("gemini-4-neon-high"), /selection is already in progress/);
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    const requests = server.calls("session/set_model");
    assert.equal(requests.length, 1);
    server.answer(requests[0]!.id as number, new Fail(-32602, "Carbon unavailable"));
    await assert.rejects(scope, /Carbon unavailable/);
    await handle.withModelChange!(async () => {});
  } finally {
    await handle.stop();
  }
});

test("unconfirmed suffixless reselection leaves effort unknown even with a delayed level", async () => {
  const neon = "gemini-4-neon";
  const server = new FakeAcp(replies({
    "session/set_model": { configOptions: [{ id: "thought_level", currentValue: "medium" }] },
  }));
  const { handle } = await launch(server, { model: neon });
  try {
    server.replies["session/set_model"] = {};
    for (const reply of [new Fail(-32602, "unsupported"), { configOptions: [
      { id: "thought_level", currentValue: "high" },
    ] }]) {
      server.replies["session/set_config_option"] = () => {
        server.update(SESSION, { sessionUpdate: "config_option_update", configOptions: [
          { id: "model", currentValue: neon }, { id: "thought_level", currentValue: "medium" },
        ] });
        return reply;
      };
      assert.deepEqual(await changeModel(handle, neon), { modelId: neon, effort: null });
    }
    assert.equal(server.calls("session/set_config_option").length, 2);
  } finally {
    await handle.stop();
  }
});

for (const restore of [true, false]) {
  test(`a conflicting Carbon reply never publishes or saves suffixless Neon and holds delivery until ${restore ? "restoration" : "recovery"}`, async t => {
    const { Registry } = await import("../src/server/registry.ts");
    const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
    const { getSdkSession } = await import("../src/server/sdk/store.ts");
    const high = "gemini-4-neon-high";
    const neon = "gemini-4-neon";
    const hydrogen = "gemini-4-hydrogen-low";
    const registry = new Registry();
    const driverEvents = t.mock.method(registry, "applyDriverEvent");
    const published: (string | null)[] = [];
    registry.subscribe(event => {
      if (event.type === "session_upsert") published.push(event.session.meta?.modelId ?? null);
    });
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const options = (model: string, level: string) => ({ configOptions: [
      { id: "model", currentValue: model }, { id: "thought_level", currentValue: level },
    ] });
    const server = new FakeAcp(replies({
      "session/set_model": options(neon, "high"),
      "session/set_config_option": HOLD,
    }));
    t.mock.method(HARNESSES.gemini.sdk!, "launch", geminiSdkSpec({ connect: async () => server }).launch);
    t.after(() => supervisor.stopAll());
    const { id } = await supervisor.start({
      agent: "gemini", name: "Conflicting model", cwd: HOME, prompt: "", taskId: null,
      model: high, effort: null, permissionMode: null, mcp: null,
    });
    await until(() => registry.getSession(id)?.meta?.modelId === high, "initial Neon High");
    server.replies["session/prompt"] = acceptAndHold(() => server);
    assert.equal(await supervisor.send(id, { text: "first" }), "started");
    assert.equal(await supervisor.send(id, { text: "queued" }), "queued");
    let active = "gemini-4-carbon";
    const delivered: string[] = [];
    server.replies["session/prompt"] = () => {
      delivered.push(active);
      return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } };
    };
    server.replies["session/set_model"] = {};
    const selection = supervisor.setModel(id, neon).then(() => "accepted", (err: Error) => err.message);
    await until(() => server.calls("session/set_config_option").length === 1, "confirm suffixless Neon");
    server.finishPrompt();
    server.replies["session/set_model"] = HOLD;
    server.answer(server.calls("session/set_config_option")[0]!.id as number, options(active, "medium"));
    await until(() => server.calls("session/set_model").length === 3, "restore after conflicting model confirmation");
    const rollback = server.calls("session/set_model")[2]!;
    assert.deepEqual(rollback.params, { sessionId: SESSION, modelId: high });
    assert.deepEqual(delivered, []);
    if (restore) active = high;
    server.answer(rollback.id as number, restore ? options(neon, "high") : new Fail(-32602, "Neon unavailable"));
    assert.match(await selection, restore ? /gemini-4-carbon.*gemini-4-neon/i : /could not restore.*select a model again/i);
    assert.equal(getSdkSession(id)?.model, high);
    assert.equal(registry.getSession(id)?.meta?.modelId, high);
    assert.ok(!published.includes(neon));
    if (!restore) {
      await assert.rejects(supervisor.send(id, { text: "blocked" }), /select a model again/i);
      assert.deepEqual(delivered, []);
      server.replies["session/set_model"] = () => {
        active = hydrogen;
        return options("gemini-4-hydrogen", "low");
      };
      await supervisor.setModel(id, hydrogen);
    }
    await until(() => !getSdkSession(id)?.turnInProgress, "queued turn settled");
    const expected = restore ? high : hydrogen;
    assert.deepEqual(delivered, [expected]);
    assert.deepEqual(server.calls("session/prompt").at(-1)?.params, { sessionId: SESSION, prompt: [{ type: "text", text: "queued" }] });
    const turns = driverEvents.mock.calls.map(call => call.arguments[1]).filter(event => event.kind === "turn_done");
    assert.equal(turns.at(-1)?.usage?.modelId, expected);
    assert.equal(getSdkSession(id)?.model, expected);
    assert.equal(registry.getSession(id)?.meta?.modelId, expected);
  });
}

for (const outcome of ["saved", "restored", "restoration refused"] as const) {
  test(`Gemini waits for the supervisor to settle the model before delivering queued work: ${outcome}`, async (t) => {
    const { openDb } = await import("../src/server/db.ts");
    const { Registry } = await import("../src/server/registry.ts");
    const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
    const { getSdkSession } = await import("../src/server/sdk/store.ts");
    const neon = "gemini-4-neon";
    const carbon = "gemini-4-carbon-medium";
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const server = new FakeAcp(replies());
    const sdk = geminiSdkSpec({ connect: async () => server });
    t.mock.method(HARNESSES.gemini.sdk!, "launch", sdk.launch);
    t.after(() => supervisor.stopAll());
    const options = (model: string, level: string) => [
      { id: "model", currentValue: model }, { id: "thought_level", currentValue: level },
    ];
    server.replies["session/set_model"] = { configOptions: options(neon, "medium") };
    const { id } = await supervisor.start({
      agent: "gemini", name: "Model change", cwd: HOME, prompt: "", taskId: null,
      model: neon, effort: null, permissionMode: null, mcp: null,
    });
    await until(() => registry.getSession(id)?.meta?.thinkingLevel === "medium", "initial Neon effort");
    if (outcome !== "saved") {
      openDb().exec(`CREATE TEMP TRIGGER refuse_carbon BEFORE UPDATE OF model ON sdk_sessions
        WHEN NEW.model = 'gemini-4-carbon-medium' BEGIN SELECT RAISE(FAIL, 'disk full'); END;`);
      t.after(() => { openDb().exec("DROP TRIGGER IF EXISTS refuse_carbon"); });
    }

    // The first turn finishes while the model is changing. The second is already in the driver's FIFO.
    server.replies["session/prompt"] = acceptAndHold(() => server);
    assert.equal(await supervisor.send(id, { text: "first" }), "started");
    assert.equal(await supervisor.send(id, { text: "queued" }), "queued");
    const delivered: unknown[] = [];
    server.replies["session/prompt"] = (params: Record<string, unknown>) => {
      const meta = registry.getSession(id)?.meta;
      delivered.push({ params, saved: getSdkSession(id)?.model, model: meta?.modelId, effort: meta?.thinkingLevel });
      return { stopReason: "end_turn" };
    };
    server.replies["session/set_model"] = HOLD;
    const change = supervisor.setModel(id, carbon);
    const settled = outcome === "saved" ? change : assert.rejects(change, outcome === "restored"
      ? /could not be saved.*previous model was restored/i
      : /could not be saved.*previous model could not be restored/i);
    const selections = () => server.calls("session/set_model");
    await until(() => selections().length === 2, "select Carbon");
    assert.deepEqual(selections()[1]!.params, { sessionId: SESSION, modelId: carbon });
    server.finishPrompt();
    server.answer(selections()[1]!.id as number, {});
    // Ignore a stale Neon update. Carbon's reported level takes precedence over its suffix.
    server.update(SESSION, { sessionUpdate: "config_option_update", configOptions: options(neon, "medium") });
    server.update(SESSION, { sessionUpdate: "config_option_update", configOptions: options("gemini-4-carbon", "low") });
    if (outcome !== "saved") {
      await until(() => selections().length === 3, "restore Neon");
      assert.deepEqual(selections()[2]!.params, { sessionId: SESSION, modelId: neon });
      assert.deepEqual(delivered, []);
      if (outcome === "restored") {
        server.replies["session/set_config_option"] = { configOptions: options(neon, "high") };
        server.update(SESSION, { sessionUpdate: "config_option_update", configOptions: options(neon, "high") });
        server.answer(selections()[2]!.id as number, {});
      } else {
        server.answer(selections()[2]!.id as number, new Fail(-32602, "Neon unavailable"));
      }
    }
    await settled;
    await until(() => !getSdkSession(id)?.turnInProgress, "queued turn settled");
    assert.deepEqual(delivered, [{
      params: { sessionId: SESSION, prompt: [{ type: "text", text: "queued" }] },
      saved: outcome === "saved" ? carbon : neon,
      model: outcome === "restored" ? neon : carbon,
      effort: outcome === "restored" ? "high" : "low",
    }]);
    assert.equal(getSdkSession(id)?.effort, null, "a reported default is not a restart override");
  });
}

for (const control of ["model switch", "live effort change"] as const) {
  test(`a matching effort on the wrong model during a ${control} holds queued work until Neon and low are restored`, async () => {
    const { handle, events, server, active, prompts, neon, carbon } = await launchForModelSwitch();
    try {
      server.replies["session/set_config_option"] = HOLD;
      const switching = control === "model switch";
      const change = switching ? changeModel(handle, carbon) : handle.setEffort!("medium");
      const result = change.then(() => "accepted", (err: Error) => err.message);
      const writes = () => server.calls("session/set_config_option");
      await until(() => writes().length === 2, "effort write");
      const requested = switching ? "low" : "medium";
      assert.deepEqual(writes()[1]!.params, { sessionId: SESSION, configId: "thought_level", value: requested });
      assert.equal(await handle.send({ text: "waiting for the correct model" }), "queued");
      active.model = switching ? neon : carbon;
      active.effort = requested;
      server.answer(writes()[1]!.id as number, { configOptions: [
        { id: "model", currentValue: switching ? "gemini-4-neon" : "gemini-4-carbon" },
        { id: "thought_level", currentValue: requested },
      ] });
      await until(() => writes().length === 3, "restore low on Neon");
      assert.deepEqual(server.calls("session/set_model").at(-1)!.params, { sessionId: SESSION, modelId: neon });
      assert.deepEqual(writes()[2]!.params, { sessionId: SESSION, configId: "thought_level", value: "low" });
      assert.deepEqual(prompts, []);
      active.effort = "low";
      server.answer(writes()[2]!.id as number, { configOptions: [
        { id: "model", currentValue: "gemini-4-neon" }, { id: "thought_level", currentValue: "low" },
      ] });
      assert.match(await result, /previous model was restored/i);
      await until(() => kinds(events, "turn_done").length === 1, "queued turn on Neon");
      assert.deepEqual(prompts, [{ model: neon, effort: "low" }]);
      assert.equal(events.find(e => e.kind === "turn_done")?.usage?.modelId, neon);
    } finally {
      await handle.stop();
    }
  });
}

test("a successful model switch declines idle-only delivery and runs queued work once after effort confirmation", async () => {
  const { handle, events, server, active, prompts, carbon } = await launchForModelSwitch();
  try {
    server.replies["session/set_config_option"] = HOLD;
    const switched = changeModel(handle, carbon);
    await until(() => server.calls("session/set_config_option").length === 2, "Carbon effort request");
    const request = server.calls("session/set_config_option")[1]!;
    assert.deepEqual(request.params, { sessionId: SESSION, configId: "thought_level", value: "low" });
    assert.deepEqual(active, { model: carbon, effort: "medium" });
    await assert.rejects(handle.setEffort!("high"), /already in progress/);
    assert.equal(server.calls("session/set_config_option").length, 2);
    assert.equal(await handle.sendIfIdle!({ text: "idle-only during the switch" }), null);
    const text = "queued while Carbon confirms effort";
    assert.equal(await handle.send({ text }), "queued");
    assert.equal(server.calls("session/prompt").length, 0);

    active.effort = "low";
    server.answer(request.id as number, { configOptions: [{ id: "thought_level", currentValue: active.effort }] });
    await switched;
    await until(() => kinds(events, "turn_done").length === 1, "queued prompt after Carbon confirms low effort");
    assert.deepEqual(server.calls("session/prompt").map(m => m.params), [
      { sessionId: SESSION, prompt: [{ type: "text", text }] },
    ]);
    assert.deepEqual(prompts, [{ model: carbon, effort: "low" }]);
    assert.equal(events.find(e => e.kind === "turn_done")?.usage?.modelId, carbon);
  } finally {
    await handle.stop();
  }
});

test("a rejected model switch releases queued work exactly once on the original model and effort", async () => {
  const { handle, events, server, prompts, neon, carbon } = await launchForModelSwitch();
  try {
    const selectModel = server.replies["session/set_model"];
    server.replies["session/set_model"] = HOLD;
    const rejected = assert.rejects(changeModel(handle, carbon), /agy could not select gemini-4-carbon-medium: Carbon unavailable/);
    await until(() => server.calls("session/set_model").length === 2, "pending Carbon selection");
    const selection = server.calls("session/set_model")[1]!;
    assert.deepEqual(selection.params, { sessionId: SESSION, modelId: carbon });
    const text = "queued during selection";
    assert.equal(await handle.send({ text }), "queued");
    assert.equal(server.calls("session/prompt").length, 0);

    server.replies["session/set_model"] = selectModel;
    server.answer(selection.id as number, new Fail(-32602, "Carbon unavailable"));
    await rejected;
    await until(() => kinds(events, "turn_done").length === 1, "queued prompt after rejected selection");
    assert.deepEqual(server.calls("session/set_model").map(m => m.params), [neon, carbon].map(modelId =>
      ({ sessionId: SESSION, modelId })));
    assert.deepEqual(server.calls("session/prompt").map(m => m.params), [
      { sessionId: SESSION, prompt: [{ type: "text", text }] },
    ]);
    assert.deepEqual(prompts, [{ model: neon, effort: "low" }]);
    assert.equal(events.find(e => e.kind === "turn_done")?.usage?.modelId, neon);
  } finally {
    await handle.stop();
  }
});

test("failed effort confirmation on a model switch releases queued work only after rollback confirms the original effort", async () => {
  const { handle, events, server, active, prompts, neon, carbon } = await launchForModelSwitch();
  try {
    server.replies["session/set_config_option"] = () => active.model === carbon
      ? { configOptions: [{ id: "thought_level", currentValue: active.effort }] }
      : HOLD;
    const rejected = assert.rejects(changeModel(handle, carbon), /agy did not confirm low effort for this model/);
    await until(() => server.calls("session/set_config_option").length === 3, "Neon rollback effort request");
    const restoration = server.calls("session/set_config_option")[2]!;
    assert.deepEqual(server.calls("session/set_model").map(m => m.params), [neon, carbon, neon].map(modelId =>
      ({ sessionId: SESSION, modelId })));
    assert.deepEqual(active, { model: neon, effort: "high" });
    assert.deepEqual(restoration.params, { sessionId: SESSION, configId: "thought_level", value: "low" });
    const text = "queued during rollback";
    assert.equal(await handle.send({ text }), "queued");
    assert.equal(server.calls("session/prompt").length, 0);

    active.effort = "low";
    server.answer(restoration.id as number, { configOptions: [{ id: "thought_level", currentValue: active.effort }] });
    await rejected;
    await until(() => kinds(events, "turn_done").length === 1, "queued prompt after rollback");
    assert.deepEqual(server.calls("session/prompt").map(m => m.params), [
      { sessionId: SESSION, prompt: [{ type: "text", text }] },
    ]);
    assert.deepEqual(prompts, [{ model: neon, effort: "low" }]);
    const done = events.find(e => e.kind === "turn_done");
    assert.equal(done?.usage?.modelId, neon);

    assert.equal(await handle.send({ text: "continue" }), "started");
    await until(() => kinds(events, "turn_done").length === 2, "fresh prompt after rollback");
    assert.deepEqual(prompts, [{ model: neon, effort: "low" }, { model: neon, effort: "low" }]);
  } finally {
    await handle.stop();
  }
});

async function checkRejectedRestoration(reject: "model" | "effort" | "conflicting model") {
  const neon = "gemini-4-neon-high";
  const carbon = "gemini-4-carbon-medium";
  const hydrogen = "gemini-4-hydrogen-high";
  let model = "";
  let effort = "";
  const prompts: string[] = [];
  const server = new FakeAcp(replies({
    "session/set_model": ({ modelId }: Record<string, unknown>) => {
      if (reject === "model" && model === carbon && modelId === neon) return HOLD;
      if (modelId === "gemini-4-neon-medium") return new Fail(-32602, "Neon still unavailable");
      model = String(modelId);
      effort = model === carbon ? "medium" : "high";
      return {};
    },
    "session/set_config_option": ({ value }: Record<string, unknown>) => {
      effort = String(value);
      return { configOptions: [{ id: "thought_level", currentValue: effort }] };
    },
    "session/prompt": () => {
      prompts.push(`${model} ${effort}`);
      return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } };
    },
  }));
  const { handle, events } = await launch(server, { model: neon, effort: "low" });
  try {
    assert.equal(effort, "low");
    // Carbon keeps its default. Hold subsequent effort writes until the test answers them.
    server.replies["session/set_config_option"] = () => model === carbon
      ? { configOptions: [{ id: "thought_level", currentValue: effort }] }
      : HOLD;
    const low = { sessionId: SESSION, configId: "thought_level", value: "low" };
    const rejected = assert.rejects(changeModel(handle, carbon), /could not restore.*select a model again/i);
    const method = reject === "model" ? "session/set_model" : "session/set_config_option";
    await until(() => server.calls(method).length === 3, "restoration request");
    const restoration = server.calls(method)[2]!;
    if (reject !== "model") {
      assert.equal(model, neon);
      assert.equal(effort, "high", "restoring Neon reset effort to its default");
      assert.deepEqual(restoration.params, low);
    }
    assert.equal(await handle.send({ text: "queued during restoration" }), "queued");
    if (reject === "conflicting model") {
      model = carbon;
      effort = low.value;
      server.answer(restoration.id as number, { configOptions: [
        { id: "model", currentValue: "gemini-4-carbon" }, { id: "thought_level", currentValue: effort },
      ] });
    } else {
      server.answer(restoration.id as number, new Fail(-32602, reject === "model" ? "Neon unavailable" : "Low effort unavailable"));
    }
    await rejected;
    assert.deepEqual(server.calls("session/set_model").map(m => m.params), [neon, carbon, neon].map(modelId =>
      ({ sessionId: SESSION, modelId })));
    const remainingModel = reject === "effort" ? neon : carbon;
    assert.equal(model, remainingModel);
    await assert.rejects(handle.send({ text: "blocked" }), /select a model again/i);
    await assert.rejects(handle.sendIfIdle!({ text: "also blocked" }), /select a model again/i);
    assert.deepEqual(prompts, []);
    assert.equal(kinds(events, "turn_done").length, 0);

    // A rejected retry must preserve the previous recovery error through setModel's drain.
    await assert.rejects(changeModel(handle, "gemini-4-neon-medium"), /could not select gemini-4-neon-medium/);
    assert.equal(model, remainingModel);
    await assert.rejects(handle.send({ text: "still blocked" }), /could not restore.*select a model again/i);
    await assert.rejects(handle.sendIfIdle({ text: "still blocked when idle" }), /could not restore.*select a model again/i);
    assert.equal(server.calls("session/prompt").length, 0);
    assert.equal(kinds(events, "turn_done").length, 0);

    const writes = server.calls("session/set_config_option").length;
    const recovery = changeModel(handle, hydrogen);
    await until(() => server.calls("session/set_config_option").length === writes + 1, "recovery effort request");
    const request = server.calls("session/set_config_option")[writes]!;
    assert.equal(model, hydrogen);
    assert.equal(effort, "high");
    assert.deepEqual(request.params, low);
    assert.equal(server.calls("session/prompt").length, 0, "model selection alone cannot release queued work");
    effort = low.value;
    server.answer(request.id as number, { configOptions: [{ id: "thought_level", currentValue: effort }] });
    await recovery;
    await until(() => kinds(events, "turn_done").length === 1, "queued prompt after model recovery");
    assert.deepEqual(server.calls("session/prompt").map(m => m.params), [
      { sessionId: SESSION, prompt: [{ type: "text", text: "queued during restoration" }] },
    ]);
    assert.deepEqual(prompts, [`${hydrogen} low`]);
    assert.equal(events.find(e => e.kind === "turn_done")?.usage?.modelId, hydrogen);
  } finally {
    await handle.stop();
  }
}

test("when agy rejects model restoration and a recovery selection, queued work runs once on the confirmed model",
  () => checkRejectedRestoration("model"));

test("when agy restores the model but rejects its effort, queued work waits for confirmed model and effort",
  () => checkRejectedRestoration("effort"));

test("a matching effort on the wrong model during restoration blocks queued work until recovery",
  () => checkRejectedRestoration("conflicting model"));

test("a successful live effort change runs the queued prompt once at the newly confirmed effort", async () => {
  const { handle, events, server, active, prompts, neon } = await launchForModelSwitch();
  try {
    server.replies["session/set_config_option"] = HOLD;
    const change = handle.setEffort!("medium");
    await until(() => server.calls("session/set_config_option").length === 2, "live effort request");
    const request = server.calls("session/set_config_option")[1]!;
    assert.deepEqual(request.params, { sessionId: SESSION, configId: "thought_level", value: "medium" });
    assert.equal(active.effort, "low");
    await assert.rejects(changeModel(handle, "gemini-4-carbon-medium"), /already in progress/);
    await assert.rejects(handle.setEffort!("high"), /already in progress/);
    assert.equal(server.calls("session/set_model").length, 1);
    assert.equal(server.calls("session/set_config_option").length, 2);
    assert.equal(await handle.sendIfIdle!({ text: "idle only" }), null);
    const text = "queued while agy confirms medium effort";
    assert.equal(await handle.send({ text }), "queued");
    assert.equal(server.calls("session/prompt").length, 0);

    active.effort = "medium";
    server.answer(request.id as number, { configOptions: [{ id: "thought_level", currentValue: active.effort }] });
    await change;
    await until(() => kinds(events, "turn_done").length === 1, "queued prompt after live effort confirmation");
    assert.deepEqual(server.calls("session/prompt").map(m => m.params), [
      { sessionId: SESSION, prompt: [{ type: "text", text }] },
    ]);
    assert.deepEqual(prompts, [{ model: neon, effort: "medium" }]);
  } finally {
    await handle.stop();
  }
});

test("an ACP rejection of a live effort change surfaces the reason and releases the queued prompt once at low effort", async () => {
  let effort = "";
  const prompts: string[] = [];
  const server = new FakeAcp(replies({
    "session/set_model": () => {
      effort = "high";
      return {};
    },
    "session/set_config_option": ({ value }: Record<string, unknown>) => {
      if (value === "high") return HOLD;
      effort = String(value);
      return { configOptions: [{ id: "thought_level", currentValue: effort }] };
    },
    "session/prompt": () => {
      prompts.push(effort);
      return { stopReason: "end_turn" };
    },
  }));
  const { handle, events } = await launch(server, { model: "gemini-4-neon-high", effort: "low" });
  try {
    const rejected = assert.rejects(handle.setEffort!("high"), /agy could not set high effort: High effort unavailable/);
    await until(() => server.calls("session/set_config_option").length === 2, "live high effort request");
    const request = server.calls("session/set_config_option")[1]!;
    assert.deepEqual(request.params, { sessionId: SESSION, configId: "thought_level", value: "high" });
    const text = "queued while high effort is pending";
    assert.equal(await handle.send({ text }), "queued");
    assert.equal(server.calls("session/prompt").length, 0);

    server.answer(request.id as number, new Fail(-32602, "High effort unavailable"));
    await rejected;
    await until(() => kinds(events, "turn_done").length === 1, "queued prompt after effort rejection");
    assert.deepEqual(server.calls("session/prompt").map(m => m.params), [
      { sessionId: SESSION, prompt: [{ type: "text", text }] },
    ]);
    assert.deepEqual(prompts, ["low"]);
    await handle.send({ text: "after rejection" });
    assert.deepEqual(prompts, ["low", "low"]);
    // A model selection forces the driver to reapply its saved choice.
    await changeModel(handle, "gemini-4-carbon-high");
    await handle.send({ text: "after reapplication" });
    assert.deepEqual(prompts, ["low", "low", "low"]);
    assert.deepEqual(server.calls("session/set_config_option").map(m => m.params),
      ["low", "high", "low"].map(value => ({ sessionId: SESSION, configId: "thought_level", value })));
  } finally {
    await handle.stop();
  }
});

test("agy cannot silently clamp live effort: the next prompt waits for confirmed low effort", async () => {
  const { handle, events, server, active, prompts, neon } = await launchForModelSwitch();
  try {
    assert.equal(active.effort, "low");
    server.replies["session/set_config_option"] = ({ value }: Record<string, unknown>) => {
      if (value !== "high") return HOLD;
      active.effort = "medium";
      return { configOptions: [{ id: "thought_level", currentValue: active.effort }] };
    };
    const rejected = assert.rejects(handle.setEffort!("high"), /did not confirm high effort/);
    await until(() => server.calls("session/set_config_option").length === 3, "restore low after clamp");
    const restore = server.calls("session/set_config_option")[2]!;
    assert.deepEqual(restore.params, { sessionId: SESSION, configId: "thought_level", value: "low" });
    assert.equal(active.effort, "medium");
    assert.equal(await handle.sendIfIdle!({ text: "idle only" }), null);
    assert.equal(await handle.send({ text: "during restoration" }), "queued");
    assert.deepEqual(prompts, []);

    active.effort = "low";
    server.answer(restore.id as number, { configOptions: [{ id: "thought_level", currentValue: active.effort }] });
    await rejected;
    await until(() => kinds(events, "turn_done").length === 1, "queued prompt after effort restoration");
    assert.deepEqual(prompts, [{ model: neon, effort: "low" }]);
    await handle.send({ text: "after the clamp" });
    assert.deepEqual(prompts, [{ model: neon, effort: "low" }, { model: neon, effort: "low" }]);
  } finally {
    await handle.stop();
  }
});

test("a clamped first effort change restores the current model's default after a switch", async () => {
  const { handle, server, active, prompts, carbon } = await launchForModelSwitch(null);
  try {
    await changeModel(handle, carbon);
    assert.equal(active.effort, "medium");
    server.replies["session/set_config_option"] = ({ value }: Record<string, unknown>) => {
      active.effort = value === "high" ? "low" : String(value);
      return { configOptions: [{ id: "thought_level", currentValue: active.effort }] };
    };
    await assert.rejects(handle.setEffort!("high"), /did not confirm high effort/);
    await handle.send({ text: "after the clamp" });
    assert.deepEqual(prompts, [{ model: carbon, effort: "medium" }]);
  } finally {
    await handle.stop();
  }
});

test("a live effort clamp with no known previous level holds queued work until a model supplies its default", async () => {
  const carbon = "gemini-4-carbon-medium";
  const active = { model: "gemini-4-neon", effort: null as string | null };
  const prompts: Array<typeof active> = [];
  const server = new FakeAcp(replies({
    "session/new": { ...NEW_SESSION, sessionId: SESSION, models: { currentModelId: active.model }, configOptions: [] },
    "session/set_config_option": HOLD,
    "session/set_model": HOLD,
    "session/prompt": () => {
      prompts.push({ ...active });
      return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } };
    },
  }));
  const { handle, events } = await launch(server);
  try {
    await until(() => kinds(events, "bound").length === 1, "bound without a reported effort");
    assert.equal(events.find(e => e.kind === "bound")?.effort, null);
    const rejected = assert.rejects(handle.setEffort!("high"), /did not confirm high effort.*select a model again/i);
    await until(() => server.calls("session/set_config_option").length === 1, "first effort request");
    const request = server.calls("session/set_config_option")[0]!;
    assert.deepEqual(request.params, { sessionId: SESSION, configId: "thought_level", value: "high" });
    const text = "queued before the clamp";
    assert.equal(await handle.send({ text }), "queued");
    assert.equal(server.calls("session/prompt").length, 0);

    active.effort = "low";
    server.replies["session/set_config_option"] = new Fail(-32602, "No override expected");
    server.answer(request.id as number, { configOptions: [{ id: "thought_level", currentValue: active.effort }] });
    await rejected;
    await assert.rejects(handle.send({ text: "blocked" }), /select a model again/i);
    assert.equal(server.calls("session/set_config_option").length, 1, "no previous level to restore");
    assert.equal(server.calls("session/prompt").length, 0);

    const recovery = changeModel(handle, carbon);
    await until(() => server.calls("session/set_model").length === 1, "recovery model request");
    const selection = server.calls("session/set_model")[0]!;
    assert.deepEqual(selection.params, { sessionId: SESSION, modelId: carbon });
    assert.equal(server.calls("session/prompt").length, 0);
    active.model = carbon;
    active.effort = "medium";
    server.answer(selection.id as number, {});
    await recovery;
    await until(() => kinds(events, "turn_done").length === 1, "queued prompt at Carbon's default");
    assert.equal(server.calls("session/set_config_option").length, 1, "the clamped request was never saved");
    assert.deepEqual(server.calls("session/prompt").map(m => m.params), [
      { sessionId: SESSION, prompt: [{ type: "text", text }] },
    ]);
    assert.deepEqual(prompts, [{ model: carbon, effort: "medium" }]);
    assert.equal(events.find(e => e.kind === "turn_done")?.usage?.modelId, carbon);
  } finally {
    await handle.stop();
  }
});

test("failed live effort restoration preserves queued work until model reselection confirms the saved effort", async () => {
  const { handle, events, server, active, prompts, neon } = await launchForModelSwitch();
  try {
    server.replies["session/set_config_option"] = ({ value }: Record<string, unknown>) => {
      if (value !== "high") return HOLD;
      active.effort = "medium";
      return { configOptions: [{ id: "thought_level", currentValue: active.effort }] };
    };
    const low = { sessionId: SESSION, configId: "thought_level", value: "low" };
    const rejected = assert.rejects(handle.setEffort!("high"), /did not confirm high effort.*select a model again/i);
    await until(() => server.calls("session/set_config_option").length === 3, "live effort restoration");
    const restore = server.calls("session/set_config_option")[2]!;
    assert.deepEqual(restore.params, low);
    assert.equal(active.effort, "medium");
    const text = "queued during failed live effort restoration";
    assert.equal(await handle.send({ text }), "queued");
    assert.equal(server.calls("session/prompt").length, 0);

    server.answer(restore.id as number, { configOptions: [{ id: "thought_level", currentValue: active.effort }] });
    await rejected;
    await assert.rejects(handle.send({ text: "blocked" }), /select a model again/i);
    await assert.rejects(handle.sendIfIdle!({ text: "also blocked" }), /select a model again/i);
    assert.equal(server.calls("session/prompt").length, 0);

    const recovery = changeModel(handle, neon);
    await until(() => server.calls("session/set_config_option").length === 4, "reapply low after reselection");
    const retry = server.calls("session/set_config_option")[3]!;
    assert.deepEqual(retry.params, low);
    assert.equal(active.effort, "high");
    assert.equal(server.calls("session/prompt").length, 0, "the model default must not release queued work");
    active.effort = "low";
    server.answer(retry.id as number, { configOptions: [{ id: "thought_level", currentValue: active.effort }] });
    await recovery;
    await until(() => kinds(events, "turn_done").length === 1, "original queued prompt after recovery");
    assert.deepEqual(server.calls("session/prompt").map(m => m.params), [
      { sessionId: SESSION, prompt: [{ type: "text", text }] },
    ]);
    assert.deepEqual(prompts, [{ model: neon, effort: "low" }]);
    await handle.send({ text: "after recovery" });
    assert.deepEqual(prompts, [{ model: neon, effort: "low" }, { model: neon, effort: "low" }]);
  } finally {
    await handle.stop();
  }
});

test("agy's newest response reports its own output apart from what occupied the window, for a resume to count both", () => {
  const step = agyStep({ type: "PLANNER_RESPONSE", step_index: 1, status: "DONE", model: "gemini-3.1-pro", input_tokens: 900_000, cache_read_tokens: 50_000, output_tokens: 30_000 });
  assert.ok(step);
  const meta = computeAgyRuntimeMeta([step]);
  assert.equal(meta?.contextTokens, 950_000, "input and cache, as the window share reads it");
  assert.equal(meta?.responseTokens, 30_000, "the response the next request carries");
});

test("queued Gemini turns invoke turnLifecycle beforeStart and onSettled with real transcript baseline, fileId reuse, and pre-accept rejection", async () => {
  const { appendFileSync, rmSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const { transcriptSnapshot } = await import("../src/server/transcript-boundary.ts");
  const transcriptFile = agyTranscriptPath(SESSION);
  mkdirSync(dirname(transcriptFile), { recursive: true });
  writeFileSync(
    transcriptFile,
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-16T00:00:00Z",
      content: "<USER_REQUEST>\nOpening ask before queued workflow turns\n</USER_REQUEST>",
    }) + "\n",
  );
  const baseline = transcriptSnapshot(transcriptFile)!;
  assert.ok(baseline && baseline.size > 0 && baseline.fileId, "seeded transcript must have nonzero offset and fileId");

  const trace: string[] = [];
  const seenFileIds: Array<string | null | undefined> = [];
  let promptSeq = 0;
  let server!: FakeAcp;
  server = new FakeAcp(replies({
    "session/prompt": (params: Record<string, unknown>) => {
      promptSeq += 1;
      trace.push(`prompt:${promptSeq}`);
      // Reject the 3rd prompt (queued wfRejected) before acceptance.
      if (promptSeq === 3) return new Fail(-32603, "refused before acceptance");
      return acceptAndHold(() => server)(params);
    },
  }));
  const { handle, events } = await launch(server);
  try {
    assert.equal(await handle.send({ text: "active" }), "started");
    assert.equal(await handle.send({
      text: "same text",
      turnLifecycle: {
        beforeStart: (dispatch) => {
          seenFileIds.push(dispatch?.priorStartFileId);
          trace.push(`wf1:beforeStart:${dispatch?.priorSameFingerprint}:${dispatch?.priorStartOffset}`);
        },
        onSettled: (phase, delivered) => { trace.push(`wf1:onSettled:${phase}:${delivered}`); },
      },
    }), "queued");
    // Queued workflow turn that FakeAcp rejects before acceptance.
    assert.equal(await handle.send({
      text: "same text",
      turnLifecycle: {
        beforeStart: (dispatch) => {
          seenFileIds.push(dispatch?.priorStartFileId);
          trace.push(`wfRejected:beforeStart:${dispatch?.priorSameFingerprint}:${dispatch?.priorStartOffset}`);
        },
        onSettled: (phase, delivered) => { trace.push(`wfRejected:onSettled:${phase}:${delivered}`); },
      },
    }), "queued");
    // Competing operator send with identical text queued right behind wfRejected.
    assert.equal(await handle.send({ text: "same text" }), "queued");
    // Second accepted workflow turn with the same text queued behind the operator turn.
    assert.equal(await handle.send({
      text: "same text",
      turnLifecycle: {
        beforeStart: (dispatch) => {
          seenFileIds.push(dispatch?.priorStartFileId);
          trace.push(`wf2:beforeStart:${dispatch?.priorSameFingerprint}:${dispatch?.priorStartOffset}`);
        },
        onSettled: (phase, delivered) => { trace.push(`wf2:onSettled:${phase}:${delivered}`); },
      },
    }), "queued");
    assert.deepEqual(trace, ["prompt:1"], "queued workflow lifecycle must not fire while the earlier turn is active");

    // Finish active -> wf1 starts (priorSameFingerprint: 0, nonzero baseline offset & fileId).
    server.finishPrompt();
    await until(() => server.calls("session/prompt").length === 2, "queued wf1 dispatched");
    await until(() => trace.includes("wf1:onSettled:accepted:true"), "wf1 accepted");
    assert.equal(server.calls("session/prompt").length, 2, "next queued turn must wait until wf1 finishes");

    // Grow the transcript file BEFORE wfRejected and wf2 start so reuse of original baseline is proven.
    appendFileSync(
      transcriptFile,
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-16T00:00:01Z",
        content: "Transcript grew after wf1 baseline was sampled",
      }) + "\n",
    );
    const grown = transcriptSnapshot(transcriptFile)!;
    assert.ok(grown.size > baseline.size, "transcript must grow past initial baseline");

    // Finish wf1 -> wfRejected dispatches, fails before acceptance (no accepted callback, finished:false),
    // decrements priorSameFingerprint, and drain() dispatches operator prompt:4 next.
    server.finishPrompt();
    await until(() => server.calls("session/prompt").length === 4, "operator prompt dispatched after wfRejected");

    // Finish operator -> wf2 starts with priorSameFingerprint: 2 (wf1 + operator, NOT wfRejected)
    // and STILL reports the original nonzero baseline offset and fileId despite file growth.
    server.finishPrompt();
    await until(() => server.calls("session/prompt").length === 5, "wf2 dispatched after operator");
    await until(() => trace.includes("wf2:onSettled:accepted:true"), "wf2 accepted");
    server.finishPrompt();
    await until(() => kinds(events, "turn_done").length === 5, "all five turns done");

    assert.deepEqual(seenFileIds, [baseline.fileId, baseline.fileId, baseline.fileId]);
    assert.deepEqual(trace, [
      "prompt:1",
      `wf1:beforeStart:0:${baseline.size}`,
      "prompt:2",
      "wf1:onSettled:accepted:true",
      "wf1:onSettled:finished:true",
      `wfRejected:beforeStart:1:${baseline.size}`,
      "prompt:3",
      "wfRejected:onSettled:finished:false",
      "prompt:4",
      `wf2:beforeStart:2:${baseline.size}`,
      "prompt:5",
      "wf2:onSettled:accepted:true",
      "wf2:onSettled:finished:true",
    ]);
  } finally {
    await handle.stop();
    rmSync(transcriptFile, { force: true });
  }
});

test("queued Gemini workflow packet through real driver and WorkflowManager persists durable anchor and excludes only the workflow turn in frozen capture", async () => {
  const { appendFileSync } = await import("node:fs");
  const { openDb } = await import("../src/server/db.ts");
  const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
  const { WorkflowStore } = await import("../src/server/workflows/store.ts");
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const { runtimePromptInjector } = await import("../src/server/sdk/deliver.ts");
  const {
    clearResolvedPendingTurnCache,
    readWorkflowContextRaw,
    readWorkflowIntentSnapshot,
  } = await import("../src/server/workflows/context.ts");
  const { forgetInjections } = await import("../src/server/injections.ts");
  const { forgetDeliveryBindingState } = await import("../src/server/delivery-binding.ts");
  const { transcriptSnapshot } = await import("../src/server/transcript-boundary.ts");
  const { WorkflowContextSnapshotSchema } = await import("../src/shared/protocol.ts");
  const { FIXTURE_RUN_INTENT } = await import("./helpers/workflow-run-intent.ts");
  const { seedGitRepo } = await import("./helpers/git-fixture.ts");

  const repo = tempDir("gemini-driver-wf-e2e-repo-");
  seedGitRepo(repo, { branch: "main" });
  const transcriptFile = agyTranscriptPath(SESSION);
  mkdirSync(dirname(transcriptFile), { recursive: true });
  const nowSec = Math.floor(Date.now() / 1000) * 1000;
  const iso = (offsetSec: number) => new Date(nowSec + offsetSec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const packet = "Workflow review failed. Fix the bug.";

  writeFileSync(
    transcriptFile,
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: iso(-10),
      content: "<USER_REQUEST>\nOpening ask before real Gemini driver integration\n</USER_REQUEST>",
    }) + "\n",
  );
  const baseline = transcriptSnapshot(transcriptFile)!;
  assert.ok(baseline && baseline.size > 0 && baseline.fileId, "seeded transcript must have nonzero offset and fileId");

  let server!: FakeAcp;
  server = new FakeAcp(replies({
    "session/prompt": (params: Record<string, unknown>) => acceptAndHold(() => server)(params),
  }));
  const { handle, events } = await launch(server);
  const db = openDb();
  const store = new WorkflowStore(db);
  const registry = new Registry();
  const sessionId = "sdk:gemini-driver-wf-e2e";
  const bindingId = "binding-gemini-driver-wf-e2e";
  const runId = "run-gemini-driver-wf-e2e";
  registry.registerSdkSession({
    id: sessionId,
    agent: "gemini",
    name: "gemini-driver-wf-e2e",
    cwd: repo,
    gitRoot: repo,
    repoRoot: repo,
  });
  registry.applyDriverEvent(sessionId, {
    kind: "bound",
    agentSessionId: SESSION,
    transcriptPath: transcriptFile,
    modelId: null,
    pid: null,
  });
  const liveSession = registry.getSession(sessionId)!;
  const sessionNoteKey = noteKeyFor(liveSession);

  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repo] });
  const seededBinding = store.insertBinding({
    id: bindingId,
    workflowVersionId: "wf-gemini-driver-e2e@1",
    noteKey: sessionNoteKey,
    sessionId,
    sessionAgent: "gemini",
    sessionName: "gemini-driver-wf-e2e",
    sessionCwd: repo,
    sessionRepoRoot: repo,
    triggerMode: "manual",
    deliveryMode: "live",
    maxRepairRounds: 2,
    now: 1,
  });
  store.createInitialSubmission(
    {
      id: runId,
      binding: seededBinding,
      intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual",
      triggerKey: `manual:${bindingId}`,
      now: 2,
    },
    {
      id: "submission-gemini-driver-wf-e2e",
      triggerSource: "manual",
      triggerKey: `manual:${bindingId}`,
      context: {},
      evidence: {},
      now: 2,
    },
  );
  const delivery = store.prepareDelivery({
    id: "del-gemini-driver-wf-e2e",
    runId,
    submissionId: "submission-gemini-driver-wf-e2e",
    kind: "persona_feedback",
    sessionId,
    noteKey: sessionNoteKey,
    payload: packet,
    payloadSha256: "f".repeat(64),
  }).delivery;
  store.setDeliveryState(delivery.id, "refused", "ready_for_sdk_retry", 4);

  const supervisor = {
    async send(
      id: string,
      turn: import("../src/server/harness/types.ts").SdkTurn,
      beforeSend?: () => string | null,
    ) {
      assert.equal(id, sessionId);
      assert.equal(beforeSend?.(), null);
      return await handle.send(turn);
    },
  } as unknown as import("../src/server/sdk/supervisor.ts").SdkSupervisor;
  const manager = new WorkflowManager(registry, store, {
    inject: runtimePromptInjector(supervisor),
  });
  clearResolvedPendingTurnCache();
  try {
    // 1) Start an active turn so subsequent sends queue in the real Gemini driver.
    assert.equal(await handle.send({ text: "active turn" }), "started");

    // 2) Operator queues an identical prompt ahead of the workflow packet.
    assert.equal(await handle.send({ text: packet }), "queued");

    // 3) WorkflowManager sends the queued workflow packet through the real Gemini driver.
    const res = await manager.retryDelivery(delivery.id, {
      requestId: "req-gemini-driver-wf-e2e",
      expectedSessionId: sessionId,
      expectedNoteKey: sessionNoteKey,
    }, 10);
    assert.equal(res.ok && res.value.state, "delivered");

    // 4) Finish active turn -> real driver dispatches the earlier identical operator prompt (prompt:2).
    server.finishPrompt();
    await until(() => server.calls("session/prompt").length === 2, "operator prompt dispatched");

    // 5) Finish operator prompt (still buffered on disk!) -> real driver dispatches queued workflow
    //    packet (prompt:3) and fires WorkflowManager's real turnLifecycle.beforeStart with
    //    priorSameFingerprint=1 and baseline offset/fileId.
    server.finishPrompt();
    await until(() => server.calls("session/prompt").length === 3, "queued workflow packet dispatched");

    // 6) Flush BOTH distinct USER_INPUT records to the real transcript file before workflow finishes.
    const flushIso = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    appendFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", created_at: flushIso, content: `<USER_REQUEST>\n${packet}\n</USER_REQUEST>` }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: flushIso, content: "Handled earlier identical operator turn" }),
        JSON.stringify({ step_index: 3, type: "USER_INPUT", status: "DONE", created_at: flushIso, content: `<USER_REQUEST>\n${packet}\n</USER_REQUEST>` }),
        JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", created_at: flushIso, content: "Handled queued workflow packet" }),
      ].join("\n") + "\n",
    );

    // 7) Finish workflow prompt -> real driver fires turnLifecycle.onSettled("finished", true),
    //    settling the durable turn anchor in SQLite.
    server.finishPrompt();
    await until(() => kinds(events, "turn_done").length === 3, "all three turns finished");
    await until(
      () => new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, sessionNoteKey)[0]?.turn?.id === "step-3",
      "persisted durable turn anchor settled to step-3",
    );
    await manager.stop();

    // 8) Clear ALL in-memory attribution and verify from persisted SQLite anchor alone.
    forgetInjections(sessionId);
    forgetDeliveryBindingState();
    clearResolvedPendingTurnCache();

    const anchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, sessionNoteKey);
    assert.equal(anchors.length, 1);
    assert.equal(anchors[0]?.turn?.id, "step-3", "persisted anchor must durably identify workflow turn step-3");
    assert.equal(anchors[0]?.turn?.fileId, baseline.fileId, "persisted anchor must record the transcript fileId");

    const binding = store.getBinding(bindingId)!;
    const liveIntent = readWorkflowIntentSnapshot(registry, binding, anchors)!;
    assert.deepEqual(
      liveIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-0", "step-1"],
      "live intent must preserve the earlier identical operator turn (step-1) and exclude workflow turn (step-3)",
    );

    const captured = await readWorkflowContextRaw(registry, binding, [], anchors);
    const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
    assert.deepEqual(
      parsed.humanDecisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-0", "step-1"],
      "frozen humanDecisions must preserve the earlier identical operator turn (step-1) and exclude workflow turn (step-3)",
    );
    assert.deepEqual(
      parsed.evidence.transcript.map((t) => ({ role: t.role, content: t.content })),
      [
        { role: "user", content: "Opening ask before real Gemini driver integration" },
        { role: "user", content: packet },
        { role: "assistant", content: "Handled earlier identical operator turn" },
        { role: "assistant", content: "Handled queued workflow packet" },
      ],
      "frozen evidence.transcript must retain the operator turn (step-1) and exclude only the workflow turn (step-3)",
    );
  } finally {
    await manager.stop();
    await handle.stop();
    clearResolvedPendingTurnCache();
    forgetInjections(sessionId);
    forgetDeliveryBindingState();
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: [] });
    rmSync(transcriptFile, { force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("queued Gemini workflow packet creating the transcript after dispatch persists durable anchor and retains a later identical operator turn", async () => {
  const { appendFileSync } = await import("node:fs");
  const { openDb } = await import("../src/server/db.ts");
  const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
  const { WorkflowStore } = await import("../src/server/workflows/store.ts");
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const { runtimePromptInjector } = await import("../src/server/sdk/deliver.ts");
  const {
    clearResolvedPendingTurnCache,
    readWorkflowContextRaw,
    readWorkflowIntentSnapshot,
  } = await import("../src/server/workflows/context.ts");
  const { forgetInjections } = await import("../src/server/injections.ts");
  const { forgetDeliveryBindingState } = await import("../src/server/delivery-binding.ts");
  const { transcriptSnapshot } = await import("../src/server/transcript-boundary.ts");
  const { WorkflowContextSnapshotSchema } = await import("../src/shared/protocol.ts");
  const { FIXTURE_RUN_INTENT } = await import("./helpers/workflow-run-intent.ts");
  const { seedGitRepo } = await import("./helpers/git-fixture.ts");

  const repo = tempDir("gemini-driver-missing-file-repo-");
  seedGitRepo(repo, { branch: "main" });
  const transcriptFile = agyTranscriptPath(SECOND);
  rmSync(transcriptFile, { force: true });
  assert.equal(existsSync(transcriptFile), false, "fixture must begin without a transcript file");
  const packet = "Workflow review failed. Fix the bug.";

  let server!: FakeAcp;
  server = new FakeAcp(replies({
    "session/new": { ...NEW_SESSION, sessionId: SECOND },
    "session/prompt": (params: Record<string, unknown>) => acceptAndHold(() => server)(params),
  }));
  const { handle, events } = await launch(server);
  const db = openDb();
  const store = new WorkflowStore(db);
  const registry = new Registry();
  const sessionId = "sdk:gemini-driver-missing-file";
  const bindingId = "binding-gemini-driver-missing-file";
  const runId = "run-gemini-driver-missing-file";
  registry.registerSdkSession({
    id: sessionId,
    agent: "gemini",
    name: "gemini-driver-missing-file",
    cwd: repo,
    gitRoot: repo,
    repoRoot: repo,
  });
  registry.applyDriverEvent(sessionId, {
    kind: "bound",
    agentSessionId: SECOND,
    transcriptPath: null,
    modelId: null,
    pid: null,
  });
  const liveSession = registry.getSession(sessionId)!;
  const sessionNoteKey = noteKeyFor(liveSession);

  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [repo] });
  const seededBinding = store.insertBinding({
    id: bindingId,
    workflowVersionId: "wf-gemini-driver-missing-file@1",
    noteKey: sessionNoteKey,
    sessionId,
    sessionAgent: "gemini",
    sessionName: "gemini-driver-missing-file",
    sessionCwd: repo,
    sessionRepoRoot: repo,
    triggerMode: "manual",
    deliveryMode: "live",
    maxRepairRounds: 2,
    now: 1,
  });
  store.createInitialSubmission(
    {
      id: runId,
      binding: seededBinding,
      intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual",
      triggerKey: `manual:${bindingId}`,
      now: 2,
    },
    {
      id: "submission-gemini-driver-missing-file",
      triggerSource: "manual",
      triggerKey: `manual:${bindingId}`,
      context: {},
      evidence: {},
      now: 2,
    },
  );
  const delivery = store.prepareDelivery({
    id: "del-gemini-driver-missing-file",
    runId,
    submissionId: "submission-gemini-driver-missing-file",
    kind: "persona_feedback",
    sessionId,
    noteKey: sessionNoteKey,
    payload: packet,
    payloadSha256: "d".repeat(64),
  }).delivery;
  store.setDeliveryState(delivery.id, "refused", "ready_for_sdk_retry", 4);

  const supervisor = {
    async send(
      id: string,
      turn: import("../src/server/harness/types.ts").SdkTurn,
      beforeSend?: () => string | null,
    ) {
      assert.equal(id, sessionId);
      assert.equal(beforeSend?.(), null);
      return await handle.send(turn);
    },
  } as unknown as import("../src/server/sdk/supervisor.ts").SdkSupervisor;
  const manager = new WorkflowManager(registry, store, {
    inject: runtimePromptInjector(supervisor),
  });
  clearResolvedPendingTurnCache();
  try {
    // 1) Start an active turn and queue the workflow packet before any transcript exists.
    assert.equal(await handle.send({ text: "active turn before transcript exists" }), "started");
    const res = await manager.retryDelivery(delivery.id, {
      requestId: "req-gemini-driver-missing-file",
      expectedSessionId: sessionId,
      expectedNoteKey: sessionNoteKey,
    }, 10);
    assert.equal(res.ok && res.value.state, "delivered");

    // 2) Finish active turn -> real Gemini driver dispatches queued workflow packet (prompt:2)
    //    with priorStartOffset=0, priorStartFileId=null while the transcript still does not exist.
    server.finishPrompt();
    await until(() => server.calls("session/prompt").length === 2, "queued workflow packet dispatched without transcript");
    assert.equal(existsSync(transcriptFile), false, "transcript still absent at dispatch");

    // 3) The accepted workflow packet creates the transcript on disk with step-0.
    mkdirSync(dirname(transcriptFile), { recursive: true });
    const createIso = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: createIso, content: `<USER_REQUEST>\n${packet}\n</USER_REQUEST>` }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: createIso, content: "Handled workflow packet that created transcript" }),
      ].join("\n") + "\n",
    );
    const createdSnap = transcriptSnapshot(transcriptFile)!;
    assert.ok(createdSnap?.fileId, "newly created transcript must have a fileId");

    // 4) Finish the workflow prompt -> manager materializes offset-0 boundary and confirms step-0.
    server.finishPrompt();
    await until(() => kinds(events, "turn_done").length === 2, "both turns finished");
    await until(
      () => new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, sessionNoteKey)[0]?.turn?.id === "step-0",
      "persisted durable turn anchor settled to step-0",
    );
    await manager.stop();

    // 5) Append a later identical operator turn after the workflow packet settled.
    const laterIso = new Date((Math.floor(Date.now() / 1000) + 1) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    appendFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 2, type: "USER_INPUT", status: "DONE", created_at: laterIso, content: `<USER_REQUEST>\n${packet}\n</USER_REQUEST>` }),
        JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", created_at: laterIso, content: "Handled later identical operator turn" }),
      ].join("\n") + "\n",
    );

    // 6) Clear all in-memory attribution and verify from the persisted SQLite anchor alone.
    forgetInjections(sessionId);
    forgetDeliveryBindingState();
    clearResolvedPendingTurnCache();

    const anchors = new WorkflowStore(db).listDeliveredTranscriptAnchors(sessionId, sessionNoteKey);
    assert.equal(anchors.length, 1);
    assert.equal(anchors[0]?.turn?.id, "step-0", "persisted anchor must durably identify workflow turn step-0");
    assert.equal(anchors[0]?.turn?.fileId, createdSnap.fileId, "persisted anchor must record created transcript fileId");

    const binding = store.getBinding(bindingId)!;
    const liveIntent = readWorkflowIntentSnapshot(registry, binding, anchors)!;
    assert.deepEqual(
      liveIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-2"],
      "live intent must exclude the workflow packet (step-0) and retain the later identical operator turn (step-2)",
    );

    const captured = await readWorkflowContextRaw(registry, binding, [], anchors);
    const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
    assert.deepEqual(
      parsed.humanDecisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-2"],
      "frozen humanDecisions must exclude the workflow packet (step-0) and retain the later identical operator turn (step-2)",
    );
    assert.deepEqual(
      parsed.evidence.transcript.map((t) => ({ role: t.role, content: t.content })),
      [
        { role: "assistant", content: "Handled workflow packet that created transcript" },
        { role: "user", content: packet },
        { role: "assistant", content: "Handled later identical operator turn" },
      ],
      "frozen evidence.transcript must exclude workflow step-0 and retain the later identical operator turn (step-2)",
    );
  } finally {
    await manager.stop();
    await handle.stop();
    clearResolvedPendingTurnCache();
    forgetInjections(sessionId);
    forgetDeliveryBindingState();
    setWorkflowPolicy({ liveEnabled: false, repoAllowlist: [] });
    rmSync(transcriptFile, { force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
