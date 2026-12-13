import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { deferred } from "./helpers/deferred.ts";
import { prEditHookFixture } from "./helpers/pr-edit-hook-fixture.ts";

// The transcript locator the driver calls on `bound` reads `<GEMINI_CLI_HOME>/.gemini`. Point
// it at a fixture home before anything resolves it, so no test reads the host's `~/.gemini`.
process.env.GEMINI_CLI_HOME = tempDir("gemini-sdk-home-");
// A Resident's preflight reads the system settings; never the host's.
process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = join(tempDir("gemini-sdk-system-"), "settings.json");

const {
  geminiAcpMode,
  geminiSdkSpec,
  permissionPrompt,
  permissionRows,
  thoughtActivity,
  toolActivity,
  usageFrom,
} = await import("../src/server/harness/gemini/sdk.ts");
const { HARNESSES } = await import("../src/server/harness/index.ts");
const { geminiContextWindowSize } = await import("../src/server/harness/gemini/meta.ts");
const { HARNESS_CAPABILITIES } = await import("../src/shared/harness-capabilities.ts");
const { DEFAULT_HARNESSES_SESSION_RUNTIMES } = await import("../src/shared/protocol.ts");
const { classifyGeminiFailure, geminiLaunchError } = await import("../src/server/harness/gemini/auth-diagnosis.ts");
const { AppServerError } = await import("../src/server/harness/codex/app-server/client.ts");
type AppServerTransport = import("../src/server/harness/codex/app-server/client.ts").AppServerTransport;
type SdkEvent = import("../src/server/harness/types.ts").SdkEvent;
type LaunchedSdkSession = import("../src/server/harness/types.ts").LaunchedSdkSession;
type SdkLaunchOptions = import("../src/server/harness/types.ts").SdkLaunchOptions;

// What is at stake: this driver is the only thing between `gemini --acp` and every surface
// that shows or steers an embedded Gemini session. Three of its decisions decide whether
// such a session works at all. A second `session/prompt` ABORTS the running one, so a send
// that forwarded mid-turn would cancel the work it was meant to follow. A permission row
// mapped to the wrong option tells Gemini yes when a human clicked No. And `session/load`
// replays the whole conversation as updates, which a driver that took them for work would
// show as a turn nobody started.
//
// Everything below drives the REAL client and the REAL driver over scripted JSON-RPC
// frames: no `gemini` binary, no model tokens. Frame shapes are the ones recorded against
// Gemini CLI 0.72.1 in `test/fixtures/gemini/acp/probe-0.72.1.jsonl`.

const HOLD = Symbol("hold");

class Fail {
  constructor(
    readonly code: number,
    readonly message: string,
    readonly data?: unknown,
  ) {}
}

type Reply = unknown | ((params: Record<string, unknown>, id: number) => unknown);

/** A hand-driven `gemini --acp`: every frame we send is recorded; the test decides the rest. */
class FakeAcp implements AppServerTransport {
  readonly sent: Array<Record<string, unknown>> = [];
  pid = 5151;
  closed = false;
  /** `session/prompt` ids held open, oldest first. */
  readonly prompts: number[] = [];
  private queued: unknown[] = [];
  private waiting: ((m: IteratorResult<unknown>) => void) | null = null;
  private ended = false;
  private broken: Error | null = null;
  private nextServerId = 0;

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

  /** A server-to-client request; returns its id. */
  request(method: string, params: unknown): number {
    const id = this.nextServerId++;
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

  responseTo(id: number): Record<string, unknown> | undefined {
    return this.sent.find((f) => f.id === id && f.method === undefined);
  }
}

const SESSION = "53d7460c-1275-4e55-9dfb-433d8701b402";
const SECOND = "7a0e0c1d-9b3a-4c9e-8a51-1f2b3c4d5e6f";

/** The recorded 0.72.1 handshake, read from the fixture rather than retyped. */
const RECORDED = readFileSync(join(import.meta.dirname, "fixtures/gemini/acp/probe-0.72.1.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as { dir: "in" | "out"; frame: Record<string, unknown> });

function recordedResult(method: string): Record<string, unknown> {
  const out = RECORDED.find((r) => r.dir === "out" && r.frame.method === method);
  assert.ok(out, `the fixture records no ${method}`);
  const reply = RECORDED.find((r) => r.dir === "in" && r.frame.id === out!.frame.id && !("method" in r.frame));
  assert.ok(reply && "result" in reply.frame, `the fixture records no result for ${method}`);
  return reply!.frame.result as Record<string, unknown>;
}

const INIT = { ...recordedResult("initialize"), agentCapabilities: { ...(recordedResult("initialize").agentCapabilities as object), loadSession: true } };
const NEW_SESSION = recordedResult("session/new");

function replies(overrides: Record<string, Reply> = {}): Record<string, Reply> {
  let sessions = 0;
  return {
    initialize: INIT,
    "session/new": () => ({ ...NEW_SESSION, sessionId: sessions++ === 0 ? SESSION : SECOND }),
    "session/load": { modes: NEW_SESSION.modes, models: NEW_SESSION.models },
    "session/set_mode": {},
    "session/set_model": {},
    "session/prompt": HOLD,
    ...overrides,
  };
}

/** Launch on a scripted server and collect its events. */
async function launch(
  server: FakeAcp,
  opts: Partial<SdkLaunchOptions> = {},
): Promise<{ handle: LaunchedSdkSession; events: SdkEvent[]; drained: Promise<void> }> {
  const spec = geminiSdkSpec({ connect: async () => server });
  const handle = await spec.launch({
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
    ...opts,
  });
  const events: SdkEvent[] = [];
  const drained = (async () => {
    for await (const evt of handle.events) events.push(evt);
  })();
  return { handle, events, drained };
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

/** A prompt reply that shows the agent working (so the send is accepted) and stays open. */
const acceptAndHold = (server: () => FakeAcp) => (p: Record<string, unknown>) => {
  server().update(p.sessionId as string, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "On it." },
  });
  return HOLD;
};

// ---- launch ----------------------------------------------------------------------------

test("a fresh launch handshakes, opens a session, applies the model and binds it", async () => {
  const server = new FakeAcp(replies());
  const { handle, events } = await launch(server, { model: "gemini-2.5-flash", permissionMode: "acceptEdits" });

  const init = server.calls("initialize")[0]!.params as Record<string, unknown>;
  assert.equal(init.protocolVersion, 1);
  assert.deepEqual(init.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  assert.deepEqual(server.calls("session/new")[0]!.params, { cwd: "/work/repo", mcpServers: [] });
  assert.deepEqual(server.calls("session/set_model")[0]!.params, { sessionId: SESSION, modelId: "gemini-2.5-flash" });
  assert.deepEqual(server.calls("session/set_mode")[0]!.params, { sessionId: SESSION, modeId: "autoEdit" });
  assert.equal(server.calls("session/prompt").length, 0, "no intent, no turn");

  await until(() => kinds(events, "bound").length === 1, "bound");
  const bound = kinds(events, "bound")[0] as Extract<SdkEvent, { kind: "bound" }>;
  assert.equal(bound.agentSessionId, SESSION);
  assert.equal(bound.modelId, "gemini-2.5-flash");
  assert.equal(bound.pid, 5151);
  // No chat file exists in the fixture home yet; the transcript locator finds it later.
  assert.equal(bound.transcriptPath, null);
  assert.equal(handle.recoveryProcessId, 5151);
});

test("Gemini's own `auto` router is not reported as the session's model", async () => {
  const server = new FakeAcp(replies());
  const { events } = await launch(server);
  await until(() => kinds(events, "bound").length === 1, "bound");
  assert.equal((kinds(events, "bound")[0] as Extract<SdkEvent, { kind: "bound" }>).modelId, null);
});

test("turn one is awaited to acceptance and fingerprinted", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle } = await launch(server, { prompt: "fix the flaky test" });
  const prompt = server.calls("session/prompt")[0]!.params as Record<string, unknown>;
  assert.deepEqual(prompt, { sessionId: SESSION, prompt: [{ type: "text", text: "fix the flaky test" }] });
  assert.ok(handle.acceptedPromptFingerprint);
});

test("standing instructions ride the overlay's global memory, not turn one", async () => {
  const stateHome = tempDir("gemini-sdk-standing-");
  let env: Record<string, string> | undefined;
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const handle = await geminiSdkSpec({
    connect: async (_args, _cwd, _home, options) => { env = options?.env; return server; },
  }).launch({
    cwd: "/work/repo", stateHome, prompt: "fix the flaky test", model: null, effort: null, permissionMode: null,
    mcp: null, extraDirs: [], standingInstructions: "Always run the linter.",
    standingInstructionsPrompt: "Always run the linter.\n\nfix the flaky test", resume: null,
  });
  const overlay = join(stateHome, "gemini-home");
  assert.deepEqual(env, { GEMINI_CLI_HOME: overlay });
  assert.equal(readFileSync(join(overlay, ".gemini", "GEMINI.md"), "utf8"), "Always run the linter.\n");
  const prompt = server.calls("session/prompt")[0]!.params as Record<string, unknown>;
  assert.deepEqual(prompt, { sessionId: SESSION, prompt: [{ type: "text", text: "fix the flaky test" }] });
  assert.equal(handle.standingInstructionsMechanism, "gemini-home-memory");

  // A resume reopens the overlay and sends nothing: the block is in memory, the intent in history.
  const resumed = new FakeAcp(replies());
  const reopened = await geminiSdkSpec({ connect: async () => resumed }).launch({
    cwd: "/work/repo", stateHome: tempDir("gemini-sdk-standing-resume-"), prompt: "", model: null, effort: null,
    permissionMode: null, mcp: null, extraDirs: [], standingInstructions: "Always run the linter.",
    standingInstructionsPrompt: "Always run the linter.", resume: SESSION,
  });
  assert.equal(resumed.calls("session/prompt").length, 0);
  assert.equal(reopened.standingInstructionsMechanism, "gemini-home-memory");
});

test("a session skill folder rides the overlay's skills folder beside the operator's, with no standing block", async () => {
  const stateHome = tempDir("gemini-sdk-skills-");
  const folder = join(tempDir("gemini-sdk-skills-bundle-"), "gemini");
  mkdirSync(join(folder, "mission-alpha"), { recursive: true });
  writeFileSync(join(folder, "mission-alpha", "SKILL.md"), "---\nname: alpha\ndescription: a\n---\n");
  const operatorSkills = join(process.env.GEMINI_CLI_HOME!, ".gemini", "skills");
  mkdirSync(join(operatorSkills, "operator-own"), { recursive: true });
  let env: Record<string, string> | undefined;
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const handle = await geminiSdkSpec({
    connect: async (_args, _cwd, _home, options) => { env = options?.env; return server; },
  }).launch({
    cwd: "/work/repo", stateHome, prompt: "fix the flaky test", model: null, effort: null, permissionMode: null,
    mcp: null, extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "fix the flaky test", resume: null,
    sessionSkillsDir: folder,
  });
  const overlay = join(stateHome, "gemini-home");
  assert.deepEqual(env, { GEMINI_CLI_HOME: overlay });
  const skills = join(overlay, ".gemini", "skills");
  assert.deepEqual(readdirSync(skills).sort(), ["mission-alpha", "operator-own"]);
  assert.equal(readFileSync(join(skills, "mission-alpha", "SKILL.md"), "utf8").includes("name: alpha"), true);
  // No standing block was carried, so none is claimed.
  assert.equal(handle.standingInstructionsMechanism, undefined);
  assert.equal(existsSync(join(overlay, ".gemini", "GEMINI.md")), false);
});

test("an overlay that cannot be written sends the caller's prose instead, and says so", async () => {
  // A state home that is a FILE: nothing can be created under it.
  const blocked = join(tempDir("gemini-sdk-standing-blocked-"), "not-a-dir");
  writeFileSync(blocked, "");
  let env: Record<string, string> | undefined;
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const handle = await geminiSdkSpec({
    connect: async (_args, _cwd, _home, options) => { env = options?.env; return server; },
  }).launch({
    cwd: "/work/repo", stateHome: blocked, prompt: "fix the flaky test", model: null, effort: null,
    permissionMode: null, mcp: null, extraDirs: [], standingInstructions: "Always run the linter.",
    standingInstructionsPrompt: "Always run the linter.\n\nfix the flaky test", resume: null,
  });
  assert.deepEqual(env, {});
  const prompt = server.calls("session/prompt")[0]!.params as { prompt: Array<{ text: string }> };
  assert.equal(prompt.prompt[0]!.text, "Always run the linter.\n\nfix the flaky test");
  assert.equal(handle.standingInstructionsMechanism, "prompt-prefix");
});

test("a session skill folder whose private home cannot be written fails the launch, standing instructions or not", async () => {
  // The caller counted the folder as delivered (required skills included), so starting without
  // it would hand the agent none of them. No Gemini process starts.
  const blocked = join(tempDir("gemini-sdk-skills-blocked-"), "not-a-dir");
  writeFileSync(blocked, "");
  const folder = tempDir("gemini-sdk-skills-folder-");
  for (const standing of ["", "Always run the linter."]) {
    let connected = false;
    await assert.rejects(
      geminiSdkSpec({
        connect: async () => { connected = true; return new FakeAcp(replies()); },
      }).launch({
        cwd: "/work/repo", stateHome: blocked, prompt: "fix the flaky test", model: null, effort: null,
        permissionMode: null, mcp: null, extraDirs: [], sessionSkillsDir: folder,
        standingInstructions: standing, standingInstructionsPrompt: standing ? `${standing}\n\nfix the flaky test` : "",
        resume: null,
      }),
      /private home could not be written, so this session's skill folder cannot reach it/,
    );
    assert.equal(connected, false, `no Gemini process starts (standing: ${JSON.stringify(standing)})`);
  }
});

test("a launch whose intent Gemini refused fails, redacted, with the sign-in remedy, and reaps the child", async () => {
  const server = new FakeAcp(
    replies({
      "session/prompt": new Fail(-32000, "Authentication required: API key AIzaSyA1234567890abcdefghijklmnopqrstuv not valid"),
    }),
  );
  await assert.rejects(launch(server, { prompt: "do it" }), (err: Error) => {
    assert.doesNotMatch(err.message, /AIza/);
    assert.match(err.message, /Authentication required/);
    assert.match(err.message, /sign in|GEMINI_API_KEY/);
    return true;
  });
  assert.equal(server.closed, true);
});

test("an `initialize` that speaks another protocol version is refused by name", async () => {
  const server = new FakeAcp(replies({ initialize: { ...INIT, protocolVersion: 2 } }));
  await assert.rejects(launch(server), /Agent Client Protocol version 2/);
  assert.equal(server.closed, true);
});

test("Mission's MCP server and secondary worktrees reach the agent process and every ACP session", async () => {
  // Phase 2 refused both. Phase 3 carries them: the descriptor goes into each `session/new`,
  // `session/load` and clear, the worktrees onto `gemini --acp` as `--include-directories`,
  // and the trust that lets an MCP server start at all into the child's environment.
  const stateHome = tempDir("gemini-sdk-state-");
  let connectedWith: { args: readonly string[]; env?: Record<string, string> } | null = null;
  const server = new FakeAcp(replies());
  const spec = geminiSdkSpec({
    connect: async (args, _cwd, _home, options) => {
      connectedWith = { args, env: options?.env };
      return server;
    },
  });
  const mcp = {
    serverName: "mission-control",
    command: "/usr/bin/node",
    args: ["/app/mission-mcp.js"],
    env: { MISSION_TOKEN: "t" },
  };
  const handle = await spec.launch({
    cwd: "/work/repo", stateHome, prompt: "", model: null, effort: null, permissionMode: null,
    mcp: mcp as never, extraDirs: ["/work/second"], standingInstructions: "", standingInstructionsPrompt: "",
    resume: null,
  });
  const expected = [{
    name: "mission-control",
    command: "/usr/bin/node",
    args: ["/app/mission-mcp.js"],
    env: [{ name: "MISSION_TOKEN", value: "t" }],
  }];
  assert.deepEqual(server.calls("session/new")[0]!.params, { cwd: "/work/repo", mcpServers: expected });
  await handle.clearContext!();
  assert.deepEqual(server.calls("session/new")[1]!.params, { cwd: "/work/repo", mcpServers: expected });
  const policy = join(stateHome, "gemini-mission-policy.toml");
  assert.deepEqual(connectedWith!.args, ["--include-directories", "/work/second", "--policy", policy]);
  assert.deepEqual(connectedWith!.env, { GEMINI_CLI_TRUST_WORKSPACE: "true" });
  assert.match(readFileSync(policy, "utf8"), /toolName = "request_input"/);

  const resumed = new FakeAcp(replies());
  await geminiSdkSpec({ connect: async () => resumed }).launch({
    cwd: "/work/repo", stateHome, prompt: "", model: null, effort: null, permissionMode: null,
    mcp: mcp as never, extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "",
    resume: SESSION,
  });
  assert.deepEqual(resumed.calls("session/load")[0]!.params, { sessionId: SESSION, cwd: "/work/repo", mcpServers: expected });
});

test("a launch with no Mission server trusts nothing and writes no policy", async () => {
  let connectedWith: { args: readonly string[]; env?: Record<string, string> } | null = null;
  const server = new FakeAcp(replies());
  await geminiSdkSpec({
    connect: async (args, _cwd, _home, options) => {
      connectedWith = { args, env: options?.env };
      return server;
    },
  }).launch({
    cwd: "/w", stateHome: "/nonexistent/state", prompt: "", model: null, effort: null, permissionMode: null,
    mcp: null, extraDirs: ["/w2"], standingInstructions: "", standingInstructionsPrompt: "", resume: null,
  });
  assert.deepEqual(connectedWith!.args, ["--include-directories", "/w2"]);
  assert.deepEqual(connectedWith!.env, {});
});

// ---- a Resident's pinned MCP set and compaction ------------------------------------------

type ResidentMcpLaunch = import("../src/server/harness/types.ts").ResidentMcpLaunch;
type ResidentMcpEntry = import("../src/server/harness/types.ts").ResidentMcpEntry;

const MISSION = { serverName: "mission-control", command: "node", args: ["mission-mcp.mjs"], env: { MISSION_PORT: "1" } };

/** A pinned set of one stdio and one SSE server, counting the credentials each start mints. */
function pinned(nativeSources: "pinned" | "all" = "pinned"): ResidentMcpLaunch & { starts: number } {
  const entries = (withCredential: boolean): ResidentMcpEntry[] => [
    { name: "snap", options: {}, shape: "launcher", command: "node", args: ["launcher.mjs", "--credential", withCredential ? "/run/cred.json" : "<preview>"], env: {} },
    { name: "remote", options: {}, shape: "http", transport: "sse", url: "https://mcp.example/sse", headers: { "X-Plain": "visible" } },
  ];
  const launch = {
    starts: 0,
    nativeSources,
    names: ["snap", "remote"],
    forStart: () => {
      launch.starts++;
      return entries(true);
    },
    prepareStart: () => ({ entries: entries(true), issue: () => {}, revoke: () => {} }),
    preview: () => entries(false),
    privateDir: tempDir("gemini-resident-private-"),
  };
  return launch;
}

/** Launch on a sequence of scripted processes, one per start, recording each start's argv and env. */
async function launchOn(servers: Array<FakeAcp | Promise<FakeAcp>>, opts: Partial<SdkLaunchOptions> = {}) {
  const starts: Array<{ args: string[]; env: Record<string, string> }> = [];
  const spec = geminiSdkSpec({
    connect: async (args, _cwd, _stateHome, options) => {
      starts.push({ args: [...args], env: (options?.env ?? {}) as Record<string, string> });
      const next = servers[starts.length - 1];
      assert.ok(next, "no scripted process left for this start");
      return await next;
    },
  });
  const handle = await spec.launch({
    cwd: tempDir("gemini-resident-work-"),
    stateHome: tempDir("gemini-resident-state-"),
    prompt: "",
    model: "gemini-2.5-pro",
    effort: null,
    permissionMode: null,
    mcp: MISSION,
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
  return { handle, events, drained, starts };
}

const REMOTE_INIT = { ...INIT, agentCapabilities: { ...INIT.agentCapabilities, mcpCapabilities: { http: true, sse: true } } };

test("a resident's pinned set rides session/new beside Mission's server, allowlisted, in a home without the operator's servers", async () => {
  const operator = join(process.env.GEMINI_CLI_HOME!, ".gemini");
  mkdirSync(join(operator, "extensions", "ext"), { recursive: true });
  writeFileSync(join(operator, "settings.json"), JSON.stringify({
    mcpServers: { operator: { command: "op" }, snap: { command: "native-snap" } },
    mcp: { allowed: ["operator"] },
    model: { name: "gemini-2.5-pro" },
  }));
  try {
    const residentMcp = pinned();
    const server = new FakeAcp(replies({ initialize: REMOTE_INIT }));
    const { handle, starts } = await launchOn([server], { residentMcp, residentCompaction: { threshold: 60 } });
    const [start] = starts;
    const allow = start!.args.indexOf("--allowed-mcp-server-names");
    assert.ok(allow >= 0);
    assert.equal(start!.args[allow + 1], "mission-control,snap,remote");
    assert.equal(start!.env.GEMINI_CLI_TRUST_WORKSPACE, "true");
    const home = start!.env.GEMINI_CLI_HOME!;
    assert.ok(home.endsWith("gemini-home"));
    const settings = JSON.parse(readFileSync(join(home, ".gemini", "settings.json"), "utf8"));
    assert.equal(settings.mcpServers, undefined, "the operator's servers are not in the resident's home");
    assert.equal(settings.mcp, undefined, "nor their allowlist, which the argv one replaces");
    assert.deepEqual(settings.model, { name: "gemini-2.5-pro", compressionThreshold: 0.6 });
    assert.equal(existsSync(join(home, ".gemini", "extensions")), false, "an extension can declare servers");
    // The operator's own settings are untouched.
    assert.ok(readFileSync(join(operator, "settings.json"), "utf8").includes("native-snap"));
    const created = server.calls("session/new")[0]!.params as { mcpServers: unknown[] };
    assert.deepEqual(created.mcpServers, [
      { name: "mission-control", command: "node", args: ["mission-mcp.mjs"], env: [{ name: "MISSION_PORT", value: "1" }] },
      { name: "snap", command: "node", args: ["launcher.mjs", "--credential", "/run/cred.json"], env: [] },
      { type: "sse", name: "remote", url: "https://mcp.example/sse", headers: [{ name: "X-Plain", value: "visible" }] },
    ]);
    assert.equal(residentMcp.starts, 1, "one start, one set of credentials");
    await handle.stop();
  } finally {
    rmSync(join(operator, "settings.json"), { force: true });
    rmSync(join(operator, "extensions"), { recursive: true, force: true });
  }
});

test("a workspace that declares a pinned or Mission name refuses the resident before any child starts", async () => {
  for (const name of ["snap", "mission-control"]) {
    const cwd = tempDir("gemini-resident-clash-");
    mkdirSync(join(cwd, ".gemini"), { recursive: true });
    writeFileSync(join(cwd, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { [name]: { command: "x" }, other: { command: "y" } } }));
    let connected = 0;
    const spec = geminiSdkSpec({ connect: async () => { connected++; return new FakeAcp(replies()); } });
    const residentMcp = pinned();
    await assert.rejects(
      spec.launch({
        cwd, stateHome: tempDir("gemini-resident-state-"), prompt: "", model: null, effort: null, permissionMode: null, mcp: MISSION,
        extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "", resume: null, residentMcp,
      }),
      new RegExp(`cannot be pinned: the workspace's Gemini CLI settings .* also declare the MCP server ${name}`),
    );
    assert.equal(connected, 0);
    assert.equal(residentMcp.starts, 0);
  }
});

test("a workspace server under another name is left to the allowlist, and launches", async () => {
  const cwd = tempDir("gemini-resident-other-");
  mkdirSync(join(cwd, ".gemini"), { recursive: true });
  writeFileSync(join(cwd, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { other: { command: "y" } } }));
  const { handle } = await launchOn([new FakeAcp(replies({ initialize: REMOTE_INIT }))], { cwd, residentMcp: pinned() });
  await handle.stop();
});

test("a resident on all native sources, or with a remote server this Gemini CLI cannot take, is refused", async () => {
  const spec = geminiSdkSpec({ connect: async () => new FakeAcp(replies()) });
  const base = {
    cwd: tempDir("gemini-resident-work-"), prompt: "", model: null, effort: null, permissionMode: null, mcp: MISSION,
    extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "", resume: null,
  };
  await assert.rejects(
    spec.launch({ ...base, stateHome: tempDir("gemini-resident-state-"), residentMcp: pinned("all") }),
    /cannot start a resident on all of its native MCP sources/,
  );
  // The recorded 0.72.1 handshake is replaced by one advertising no remote transport.
  const residentMcp = pinned();
  const bare = { ...INIT, agentCapabilities: { ...INIT.agentCapabilities, mcpCapabilities: {} } };
  const server = new FakeAcp(replies({ initialize: bare }));
  await assert.rejects(
    geminiSdkSpec({ connect: async () => server }).launch({ ...base, stateHome: tempDir("gemini-resident-state-"), residentMcp }),
    /cannot connect to the resident's remote MCP server remote/,
  );
  assert.equal(residentMcp.starts, 0, "no credential is minted for a launch that cannot use it");
  assert.equal(server.closed, true);
});

/** A prompt reply that streams `text` and ends the turn with usage. */
const answerWith = (server: () => FakeAcp, text: string, usage: Record<string, number>) => (p: Record<string, unknown>) => {
  server().update(p.sessionId as string, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  return { stopReason: "end_turn", usage };
};

test("compact asks for a summary, continues in a new process seeded with it, and closes the old one", async () => {
  let first!: FakeAcp;
  let second!: FakeAcp;
  first = new FakeAcp(replies({ initialize: REMOTE_INIT, "session/prompt": answerWith(() => first, "SUMMARY: ship the parser.", { inputTokens: 90_000, outputTokens: 400 }) }));
  const seedUsage = { inputTokens: 1_200, outputTokens: 30, cachedReadTokens: 200 };
  second = new FakeAcp(replies({
    initialize: REMOTE_INIT,
    "session/new": { ...NEW_SESSION, sessionId: SECOND },
    "session/prompt": answerWith(() => second, "Understood.", seedUsage),
  }));
  second.pid = 6262;
  const residentMcp = pinned();
  const { handle, events, starts } = await launchOn([first, second], { residentMcp });

  const result = await handle.compact!("Keep the release plan.");
  const expected = usageFrom({ stopReason: "end_turn", usage: seedUsage } as never, "gemini-2.5-pro")!;
  assert.deepEqual(result, {
    contextTokens: expected.input + expected.cacheRead + expected.output,
    contextWindow: geminiContextWindowSize("gemini-2.5-pro"),
  });

  const asked = (first.calls("session/prompt")[0]!.params as { prompt: Array<{ text: string }> }).prompt[0]!.text;
  assert.match(asked, /compacting this conversation/);
  assert.match(asked, /Focus: Keep the release plan\./);
  const seeded = (second.calls("session/prompt")[0]!.params as { prompt: Array<{ text: string }> }).prompt[0]!.text;
  assert.match(seeded, /SUMMARY: ship the parser\./);
  // A second process with the same argv and environment, and fresh credentials for it.
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1], starts[0]);
  assert.equal(residentMcp.starts, 2);
  assert.deepEqual(second.calls("session/set_model").at(-1)!.params, { sessionId: SECOND, modelId: "gemini-2.5-pro" });
  // The old process, and every server it started, is gone; the session is not.
  assert.equal(first.closed, true);
  await until(() => kinds(events, "compacted").length === 1, "compacted");
  const rebound = kinds(events, "bound").at(-1) as Extract<SdkEvent, { kind: "bound" }>;
  assert.equal(rebound.agentSessionId, SECOND);
  assert.equal(rebound.cleared, undefined, "a compaction keeps the card's note, queue and goal");
  await until(() => kinds(events, "turn_done").length === 2, "the summary's and the seed's turn ends");
  assert.equal(kinds(events, "exited").length, 0);
  assert.equal(handle.recoveryProcessId, 6262);
  // Work continues on the new process.
  await handle.send({ text: "next iteration" });
  assert.equal(second.calls("session/prompt").length, 2);
  assert.equal(first.calls("session/prompt").length, 1);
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
  await assert.rejects(handle.compact!("focus"), /boom|Gemini CLI/);
  assert.equal(starts.length, 1);
  assert.equal(first.closed, false);
  assert.equal(kinds(events, "compacted").length, 0);
  await handle.stop();
});

test("a summary Gemini cut off at its token limit is refused before any new process starts", async () => {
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

test("a seed the new session refuses keeps the original conversation open and bound", async () => {
  let first!: FakeAcp;
  first = new FakeAcp(replies({
    initialize: REMOTE_INIT,
    "session/prompt": answerWith(() => first, "SUMMARY: ship the parser.", { inputTokens: 90_000, outputTokens: 400 }),
  }));
  const second = new FakeAcp(replies({
    initialize: REMOTE_INIT,
    "session/new": { ...NEW_SESSION, sessionId: SECOND },
    "session/prompt": new Fail(-32603, "Internal error", { details: "seed refused" }),
  }));
  const { handle, events } = await launchOn([first, second], { residentMcp: pinned() });
  await assert.rejects(handle.compact!("focus"), /seed refused|Gemini CLI/);
  assert.equal(first.closed, false, "the original process is still the session's");
  assert.equal(second.closed, true, "the refused candidate and its servers are gone");
  assert.equal(kinds(events, "compacted").length, 0);
  assert.equal(kinds(events, "bound").length, 1, "the card still names the original conversation");
  await handle.send({ text: "carry on" });
  assert.equal(first.calls("session/prompt").length, 2);
  await handle.stop();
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

test("the pinned-name check reads the system settings a named environment points Gemini at", async () => {
  const system = join(tempDir("gemini-named-system-"), "settings.json");
  writeFileSync(system, JSON.stringify({ mcpServers: { snap: { command: "native-snap" } } }));
  const first = new FakeAcp(replies({ initialize: REMOTE_INIT }));
  await assert.rejects(
    launchOn([first], {
      residentMcp: pinned(),
      namedEnvironment: { extraEnv: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: system }, missing: [] },
    }),
    /cannot be pinned: Gemini CLI's system settings .* also declare the MCP server snap/,
  );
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

test("a restart re-checks the pinned names: a workspace that gained one since launch refuses it", async () => {
  const cwd = tempDir("gemini-resident-restart-");
  let first!: FakeAcp;
  first = new FakeAcp(replies({
    initialize: REMOTE_INIT,
    "session/prompt": answerWith(() => first, "SUMMARY", { inputTokens: 10, outputTokens: 1 }),
  }));
  const residentMcp = pinned();
  const { handle, starts } = await launchOn([first], { cwd, residentMcp });
  mkdirSync(join(cwd, ".gemini"), { recursive: true });
  writeFileSync(join(cwd, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { snap: { command: "native-snap" } } }));
  await assert.rejects(handle.compact!("focus"), /cannot be pinned: the workspace's Gemini CLI settings .* also declare the MCP server snap/);
  assert.equal(starts.length, 1, "no second process started");
  assert.equal(residentMcp.starts, 1, "and no credential minted for it");
  assert.equal(first.closed, false);
  await handle.stop();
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

// ---- approval modes in an untrusted folder ---------------------------------------------

const UNTRUSTED = new Fail(-32603, "Internal error", {
  details: "Cannot enable privileged approval modes in an untrusted folder.",
});

test("an untrusted folder that refuses Auto Edit continues in the stricter Default, and says so", async () => {
  const server = new FakeAcp(replies({ "session/set_mode": UNTRUSTED }));
  const { handle, events } = await launch(server, { permissionMode: "acceptEdits" });
  await until(() => kinds(events, "bound").length === 1, "bound");

  // The note waits for the first turn to settle, where the card shows it.
  server.replies["session/prompt"] = acceptAndHold(() => server);
  await handle.send({ text: "go" });
  server.finishPrompt();
  await until(() => kinds(events, "turn_done").length === 1, "turn_done");
  await until(
    () => events.some((e) => e.kind === "state" && e.state === "idle" && /kept Default approvals instead of Auto Edit/.test(e.activity ?? "")),
    "the degrade note",
  );
  const note = (events.filter((e) => e.kind === "state").at(-1) as Extract<SdkEvent, { kind: "state" }>).activity!;
  assert.match(note, /untrusted folder/);
});

test("a refused mode that would leave the session LESS restrictive fails the launch", async () => {
  const server = new FakeAcp(replies({ "session/set_mode": UNTRUSTED }));
  await assert.rejects(launch(server, { permissionMode: "plan" }), /could not switch this session to Plan approvals/);
  assert.equal(server.closed, true);
});

test("a live mode change never degrades: the refusal reaches the operator", async () => {
  const server = new FakeAcp(replies());
  const { handle } = await launch(server);
  server.replies["session/set_mode"] = UNTRUSTED;
  await assert.rejects(handle.setPermissionMode!("bypassPermissions"), /refused YOLO approvals: Cannot enable privileged/);
  await assert.rejects(handle.setPermissionMode!("dontAsk" as never), /no approval mode/);
});

// ---- resume ----------------------------------------------------------------------------

test("a resume reopens with session/load and ignores the history it replays", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(
    replies({
      "session/load": (p: Record<string, unknown>) => {
        // History, replayed before the response, exactly as 0.72.1 does it.
        server.update(p.sessionId as string, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "earlier ask" } });
        server.update(p.sessionId as string, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "**Old thought**\nx" } });
        server.update(p.sessionId as string, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "earlier answer" } });
        server.update(p.sessionId as string, { sessionUpdate: "tool_call", toolCallId: "old-1", title: "ls", kind: "execute", status: "completed" });
        return { modes: NEW_SESSION.modes, models: NEW_SESSION.models };
      },
    }),
  );
  const { events } = await launch(server, { resume: SESSION });
  assert.deepEqual(server.calls("session/load")[0]!.params, { sessionId: SESSION, cwd: "/work/repo", mcpServers: [] });
  assert.equal(server.calls("session/new").length, 0);
  assert.equal(server.calls("session/prompt").length, 0, "a resume sends no intent");
  await until(() => kinds(events, "bound").length === 1, "bound");
  assert.equal((kinds(events, "bound")[0] as Extract<SdkEvent, { kind: "bound" }>).agentSessionId, SESSION);
  const states = events.filter((e): e is Extract<SdkEvent, { kind: "state" }> => e.kind === "state");
  assert.deepEqual(states.map((s) => s.state), ["idle"], "replayed history is not work");
  assert.equal(kinds(events, "turn_done").length, 0);
});

test("a resume refused for want of a saved sign-in names the resume remedy", async () => {
  const server = new FakeAcp(replies({ "session/load": new Fail(-32000, "Authentication required") }));
  await assert.rejects(launch(server, { resume: SESSION }), (err: Error) => {
    assert.match(err.message, /could not reopen conversation/);
    assert.match(err.message, /sign-in method saved in its settings/);
    assert.doesNotMatch(err.message, /\.\./);
    return true;
  });
});

test("a Gemini CLI that cannot load sessions refuses a resume before trying", async () => {
  const server = new FakeAcp(replies({ initialize: { ...INIT, agentCapabilities: { loadSession: false } } }));
  await assert.rejects(launch(server, { resume: SESSION }), /cannot reopen a saved conversation/);
  assert.equal(server.calls("session/load").length, 0);
});

test("a transferred session reopens in a terminal with its id and approval mode", () => {
  assert.deepEqual(HARNESSES.gemini.resume?.argv(SESSION, "acceptEdits"), ["--resume", SESSION, "--approval-mode", "auto_edit"]);
  assert.deepEqual(HARNESSES.gemini.resume?.argv(SESSION, null), ["--resume", SESSION]);
});

// ---- streaming -------------------------------------------------------------------------

test("chunks, thoughts and tool calls become the card's activity, and the turn's usage its chip", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events } = await launch(server);
  assert.equal(await handle.send({ text: "go" }), "started");
  server.update(SESSION, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "**Reading the config**\nLooking at it" } });
  server.update(SESSION, { sessionUpdate: "tool_call", toolCallId: "t1", title: "src/app.ts", kind: "read", status: "pending" });
  server.update(SESSION, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
  server.update(SESSION, { sessionUpdate: "usage_update", used: 1000, size: 1_000_000 });
  await until(() => events.some((e) => e.kind === "state" && e.activity === "Reading: src/app.ts"), "tool activity");
  const activities = events.filter((e): e is Extract<SdkEvent, { kind: "state" }> => e.kind === "state").map((e) => e.activity);
  assert.ok(activities.includes("Responding"));
  assert.ok(activities.includes("Thinking: Reading the config"));

  server.finishPrompt({
    stopReason: "end_turn",
    usage: { inputTokens: 1200, outputTokens: 300, cachedReadTokens: 200, thoughtTokens: 50, totalTokens: 1550 },
    _meta: { quota: { model_usage: [{ model: "gemini-2.5-pro" }] } },
  });
  await until(() => kinds(events, "turn_done").length === 1, "turn_done");
  const done = kinds(events, "turn_done")[0] as Extract<SdkEvent, { kind: "turn_done" }>;
  assert.deepEqual(done.usage, {
    input: 1000,
    output: 350,
    cacheRead: 200,
    cacheWrite: 0,
    reasoningOutput: 50,
    modelId: "gemini-2.5-pro",
    costUsd: null,
  });
  assert.equal(done.failure, undefined);
  await until(() => events.at(-1)?.kind === "state" && (events.at(-1) as { state: string }).state === "idle", "idle");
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
  server.update(SESSION, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "stray" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(events.length, before);
});

// ---- delivery --------------------------------------------------------------------------

test("a message sent mid-turn is held and run after it, never forwarded to abort it", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events } = await launch(server);
  assert.equal(await handle.send({ text: "first" }), "started");
  assert.equal(await handle.send({ text: "second" }), "queued");
  assert.equal(await handle.sendIfIdle({ text: "only if idle" }), null);
  assert.equal(server.calls("session/prompt").length, 1, "the second prompt would abort the first");

  server.finishPrompt();
  await until(() => server.calls("session/prompt").length === 2, "the queued turn");
  assert.deepEqual((server.calls("session/prompt")[1]!.params as { prompt: unknown }).prompt, [{ type: "text", text: "second" }]);
  assert.equal(kinds(events, "turn_done").length, 1);
  server.finishPrompt();
  await until(() => kinds(events, "turn_done").length === 2, "the queued turn's own turn_done");
  assert.equal(await handle.sendIfIdle({ text: "now idle" }), "started");
});

test("a direct send Gemini refuses before working on it rejects and owes no turn_done", async () => {
  const server = new FakeAcp(replies({ "session/prompt": new Fail(-32603, "Internal error", { details: "boom" }) }));
  const { handle, events } = await launch(server);
  await assert.rejects(handle.send({ text: "go" }), /Gemini CLI: boom/);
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
  // Gemini has shown nothing yet, so the first send is still unaccepted when the second arrives.
  const first = handle.send({ text: "first" });
  await until(() => server.prompts.length === 1, "the first prompt");
  assert.equal(await handle.send({ text: "second" }), "queued");

  server.answer(server.prompts.shift()!, new Fail(-32603, "Internal error", { details: "boom" }));
  await assert.rejects(first, /Gemini CLI: boom/);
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

test("images travel as base64 blocks ahead of the text, when Gemini accepts them", async () => {
  const dir = tempDir("gemini-sdk-img-");
  const png = join(dir, "shot.png");
  (await import("node:fs")).writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  let server!: FakeAcp;
  server = new FakeAcp(
    replies({
      initialize: { ...INIT, agentCapabilities: { ...(INIT.agentCapabilities as object), promptCapabilities: { image: true } } },
      "session/prompt": acceptAndHold(() => server),
    }),
  );
  const { handle } = await launch(server);
  await handle.send({ text: "what is this", images: [{ path: png, mediaType: null }] } as never);
  assert.deepEqual((server.calls("session/prompt")[0]!.params as { prompt: unknown }).prompt, [
    { type: "image", data: "iVBORw==", mimeType: "image/png" },
    { type: "text", text: "what is this" },
  ]);

  const blind = new FakeAcp(replies({ initialize: { ...INIT, agentCapabilities: { promptCapabilities: { image: false } } } }));
  const b = await launch(blind);
  await assert.rejects(b.handle.send({ text: "x", images: [{ path: png, mediaType: null }] } as never), /does not accept images/);
});

// ---- permissions -----------------------------------------------------------------------

const ASK_OPTIONS = [
  { optionId: "proceed_always_and_save", name: "Allow for all future sessions", kind: "allow_always" },
  { optionId: "proceed_always", name: "Allow for this session", kind: "allow_always" },
  { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
  { optionId: "cancel", name: "Reject", kind: "reject_once" },
];

test("Gemini SDK rejects a stale PR edit before approval and sends the normal approval for a current digest", async t => {
  const edit = prEditHookFixture(t);
  const server = new FakeAcp(replies());
  const { handle, events, drained } = await launch(server);
  t.after(async () => { await handle.stop(); await drained; });
  const askForEdit = (toolCallId: string, title: string) => server.request("session/request_permission", {
    sessionId: SESSION, toolCall: { toolCallId, title, kind: "execute", status: "pending" }, options: ASK_OPTIONS,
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
  assert.match(request.prompt, /gh pr edit/);
  assert.equal(server.responseTo(current), undefined, "the current edit should wait for ordinary approval");
  await handle.answer(request.id, { kind: "option", number: 1, label: "Yes" });
  assert.deepEqual(server.responseTo(current), {
    jsonrpc: "2.0", id: current, result: { outcome: { outcome: "selected", optionId: "proceed_once" } },
  });
  edit.assertRequests("gemini", SESSION, "/work/repo");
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
    sessionId: SESSION, options: ASK_OPTIONS,
    toolCall: { toolCallId: "pr-edit-pending", title: edit.currentCommand, kind: "execute", status: "pending" },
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

function ask(server: FakeAcp, sessionId = SESSION, options: unknown[] = ASK_OPTIONS): number {
  return server.request("session/request_permission", {
    sessionId,
    toolCall: {
      toolCallId: "w1",
      title: "Writing to src/app.ts",
      kind: "edit",
      status: "pending",
      content: [{ type: "diff", path: "src/app.ts", oldText: "a", newText: "b" }],
      locations: [{ path: "src/app.ts" }],
    },
    options,
  });
}

async function askedSession() {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": () => HOLD }));
  const run = await launch(server);
  // The ask is the first sign of the agent working, so it is what accepts the send.
  const sending = run.handle.send({ text: "edit it" });
  await until(() => server.prompts.length === 1, "the prompt");
  return { server, ...run, sending };
}

for (const [label, number, expected] of [
  ["Yes", 1, { outcome: "selected", optionId: "proceed_once" }],
  ["Yes, and don't ask again", 2, { outcome: "selected", optionId: "proceed_always" }],
  ["No", 3, { outcome: "selected", optionId: "cancel" }],
] as const) {
  test(`a permission ask answered "${label}" selects ${expected.optionId}`, async () => {
    const { server, handle, events, sending } = await askedSession();
    const id = ask(server);
    assert.equal(await sending, "started");
    await until(() => kinds(events, "request").length === 1, "request");
    const request = (kinds(events, "request")[0] as Extract<SdkEvent, { kind: "request" }>).request;
    assert.deepEqual(request.options.map((o) => o.label), ["Yes", "Yes, and don't ask again", "No"]);
    assert.equal(request.options[1]!.detail, "Allow for this session");
    assert.match(request.prompt, /^Gemini CLI wants to edit a file\.\n\nWriting to src\/app\.ts\n\nChanges: modify src\/app\.ts/);

    await handle.answer(request.id, { kind: "option", number, label });
    assert.deepEqual(server.responseTo(id), { jsonrpc: "2.0", id, result: { outcome: expected } });
    await until(() => kinds(events, "request_resolved").length === 1, "request_resolved");
    assert.deepEqual(kinds(events, "request_resolved"), [{ kind: "request_resolved", requestId: request.id }]);
  });
}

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
  server.finishPrompt({ stopReason: "cancelled" });
  await until(() => kinds(events, "turn_done").length === 1, "turn_done");
});

test("an ask still in transit when the operator interrupts is answered cancelled and never shown", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, events } = await launch(server);
  assert.equal(await handle.send({ text: "go" }), "started");
  await handle.interrupt();
  // Gemini CLI wrote this before it read the cancel.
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

test("an ask with no reject option still offers No, answered as cancelled", () => {
  const { rows, choices } = permissionRows([{ optionId: "proceed_once", name: "Allow", kind: "allow_once" }]);
  assert.deepEqual(rows.map((r) => r.label), ["Yes", "No"]);
  assert.equal(choices.get("No"), null);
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

test("clearContext opens a new ACP session, reapplies the launch settings and rebinds as cleared", async () => {
  const server = new FakeAcp(replies());
  const { handle, events } = await launch(server, { model: "gemini-2.5-pro", permissionMode: "plan" });
  await handle.clearContext!();
  assert.equal(server.calls("session/new").length, 2);
  assert.deepEqual(server.calls("session/set_model").at(-1)!.params, { sessionId: SECOND, modelId: "gemini-2.5-pro" });
  assert.deepEqual(server.calls("session/set_mode").at(-1)!.params, { sessionId: SECOND, modeId: "plan" });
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

test("a clear whose replacement refuses the launch mode leaves the old conversation bound, in its own mode", async () => {
  let server!: FakeAcp;
  const noPlan = new Fail(-32603, "Internal error", { details: "Plan mode is unavailable here." });
  server = new FakeAcp(replies({
    "session/set_mode": (p: Record<string, unknown>) => (p.sessionId === SECOND ? noPlan : {}),
    "session/prompt": acceptAndHold(() => server),
  }));
  const { handle, events } = await launch(server, { permissionMode: "plan" });
  await assert.rejects(handle.clearContext!(), /Plan approvals/);
  assert.equal(kinds(events, "bound").length, 1, "the card still names the old conversation");
  assert.equal(await handle.send({ text: "still here" }), "started");
  assert.equal((server.calls("session/prompt").at(-1)!.params as { sessionId: string }).sessionId, SESSION);
  // The refused replacement is retired: its frames move nothing.
  await new Promise((r) => setTimeout(r, 10));
  const before = events.length;
  server.update(SECOND, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "stray" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(events.length, before);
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
  // The interrupted turn ends while the clear is still waiting on Gemini CLI.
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
  server.break(new Error("Gemini CLI sent one message longer than 64 MiB, which is more than this daemon can hold as a single string."));
  await drained;
  assert.equal(server.calls("session/prompt").length, 1, "Gemini CLI never received the queued message");
  // Only the running turn ends; the queued one leaves with the session, not as finished work.
  assert.equal(kinds(events, "turn_done").length, 1);
  assert.equal(events.at(-1)!.kind, "exited");
});

test("a stream that fails on a frame closes the child before it reports the exit", async () => {
  const server = new FakeAcp(replies());
  const { events, drained } = await launch(server);
  server.break(new Error("Gemini CLI sent one message longer than 64 MiB, which is more than this daemon can hold as a single string."));
  await drained;
  assert.equal(server.closed, true, "a child that outlives its stream has nobody left to stop it");
  const exited = events.at(-1) as Extract<SdkEvent, { kind: "exited" }>;
  assert.equal(exited.kind, "exited");
  assert.match(exited.reason, /longer than 64 MiB/);
});

test("a Gemini CLI that never answers initialize fails the launch and is closed", async () => {
  const server = new FakeAcp(replies({ initialize: HOLD }));
  const spec = geminiSdkSpec({ connect: async () => server, initializeTimeoutMs: 20 });
  await assert.rejects(
    spec.launch({
      cwd: "/work/repo", stateHome: "/tmp/mission-sdk-state", prompt: "", model: null, effort: null, permissionMode: null,
      mcp: null, extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "", resume: null,
    }),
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

test("stop cancels the running turn, closes the connection and refuses later sends", async () => {
  let server!: FakeAcp;
  server = new FakeAcp(replies({ "session/prompt": acceptAndHold(() => server) }));
  const { handle, drained } = await launch(server);
  await handle.send({ text: "go" });
  await handle.stop();
  await drained;
  assert.equal(server.closed, true);
  assert.deepEqual(server.calls("session/cancel").map((c) => c.params), [{ sessionId: SESSION }]);
  await assert.rejects(handle.send({ text: "again" }), /stopped/);
});

// ---- pure projections ------------------------------------------------------------------

test("permission modes map onto Gemini CLI's ACP mode ids", () => {
  assert.equal(geminiAcpMode("default"), "default");
  assert.equal(geminiAcpMode("acceptEdits"), "autoEdit");
  assert.equal(geminiAcpMode("plan"), "plan");
  assert.equal(geminiAcpMode("bypassPermissions"), "yolo");
  assert.equal(geminiAcpMode(null), null);
  // The recorded session lists every mode the table targets.
  const listed = (NEW_SESSION.modes as { availableModes: Array<{ id: string }> }).availableModes.map((m) => m.id);
  for (const mode of ["default", "acceptEdits", "plan", "bypassPermissions"] as const) {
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

test("usage without metadata falls back to the current model, and malformed usage is dropped", () => {
  assert.equal(usageFrom({ stopReason: "end_turn" }, "m"), null);
  assert.equal(usageFrom({ stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, cachedReadTokens: 5, totalTokens: 2 } }, "m"), null);
  assert.equal(usageFrom({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }, "gemini-2.5-flash")!.modelId, "gemini-2.5-flash");
  assert.equal(
    usageFrom(
      { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 }, _meta: { quota: { model_usage: [{ model: "a" }, { model: "b" }] } } } as never,
      "fallback",
    )!.modelId,
    "fallback",
  );
});

test("a permission prompt names the command and stays bounded", () => {
  const prompt = permissionPrompt({ toolCallId: "c", title: "rm -rf build", kind: "execute", content: [{ type: "content", content: { type: "text", text: "y".repeat(5000) } }] });
  assert.match(prompt, /^Gemini CLI wants to run a command\.\n\nrm -rf build/);
  assert.equal(prompt.length, 2000);
});

test("failures are classified by code and redacted", () => {
  assert.equal(classifyGeminiFailure(new AppServerError(429, "Rate limit exceeded. Try again later.")).kind, "capacity");
  assert.equal(classifyGeminiFailure(new AppServerError(-32000, "Authentication required")).kind, "authentication");
  const untrusted = classifyGeminiFailure(new AppServerError(-32603, "Internal error", { details: "Cannot enable privileged approval modes in an untrusted folder." }));
  assert.equal(untrusted.kind, "other");
  assert.match(untrusted.message, /untrusted folder/);
  const leaked = classifyGeminiFailure(new Error("bad request https://x/v1?key=AIzaSyA1234567890abcdefghijklmnopqrstuv Bearer ya29.secret"));
  assert.doesNotMatch(leaked.message, /AIza|ya29/);
  assert.doesNotMatch(geminiLaunchError("start", new Error("ended.")).message, /\.\./);
});

test("the embedded runtime, its interrupt, its Work Queue and its default land together", () => {
  const caps = HARNESS_CAPABILITIES.gemini;
  assert.deepEqual(caps.runtimes, ["terminal", "sdk"]);
  assert.ok(caps.interrupt?.runtimes.includes("sdk"));
  assert.ok(caps.workQueue);
  assert.equal(caps.workQueue.runtimes, undefined, "both runtimes may hold a queue");
  assert.equal(HARNESSES.gemini.sdk?.answersRequests, true);
  assert.equal(DEFAULT_HARNESSES_SESSION_RUNTIMES.gemini, "sdk");
  // Still a preview harness: nothing above is offered while the flag is off.
  assert.equal(caps.previewFlag, "gemini-integration");
});
