import assert from "node:assert/strict";
import test from "node:test";
import { claudeContextFit, claudeSdkSpec } from "../src/server/harness/claude/sdk.ts";
import type { ClaudeSdkContextUsage } from "../src/server/harness/claude/sdk-types.ts";
import type { SdkContextPreflight, SdkEvent, SdkLaunchOptions } from "../src/server/harness/types.ts";
import { codexTurnFailure } from "../src/server/harness/codex/sdk.ts";
import { LiveRun, LiveRunDraining } from "../src/server/live-run.ts";
import { isContextExhaustion, isPromptOverflow, isUsageExhaustion } from "../src/server/llm/provider-failure.ts";
import { estimatedContextDecision, estimatedContextFit, missionOnlyResidentMcp } from "../src/server/residents/launch.ts";
import { turnContextNotice } from "../src/server/registry.ts";
import { defaultWindowForModel } from "../src/shared/model.ts";
import {
  connectorsDroppedMessage,
  contextFits,
  launchRefusedMessage,
  preflightOutcome,
  providerOverflowFigures,
  turnOverflowMessage,
  type ContextFit,
} from "../src/shared/context-fit.ts";

// The start preflight and the per-turn overflow explanation (docs/residents.md#when-a-launch-would-not-fit),
// on a scripted Claude Code transport fed the frames and the context breakdown the real CLI produced
// for a 1,500-tool connector loaded on every request (`.evidence/repro-prompt-too-long.log`).

/** The refusal an estimating harness's preflight gives a launch with no MCP set of its own, or null. */
function estimatedRefusal(agent: "claude" | "codex" | "gemini", preflight: SdkContextPreflight | undefined, model: string, standingInstructions: string | null): string | null {
  const decision = estimatedContextDecision({ agent, preflight, model, standingInstructions, missionServer: null, residentMcp: null });
  return decision.kind === "refuse" ? decision.message : null;
}

const COPILOT_PLACE = { name: "Copilot", mcpCard: "Residents → Copilot → MCP servers", relaunch: "restart Copilot" };
const SIDEKICK_PLACE = { name: "Sidekick", mcpCard: "the Sidekick profile's MCP servers card", relaunch: "launch it again" };

/** Claude Code's summary breakdown, shaped as it reported it before any turn. */
function usage(over: { connectorTokens?: Record<string, number>; deferred?: Record<string, number>; window?: number; messages?: number } = {}): ClaudeSdkContextUsage {
  const connectors = over.connectorTokens ?? {};
  const deferred = over.deferred ?? {};
  const mcp = Object.values(connectors).reduce((sum, tokens) => sum + tokens, 0) + 2_000;
  const window = over.window ?? 1_000_000;
  return {
    model: "claude-sonnet-5-5",
    maxTokens: window,
    rawMaxTokens: window,
    categories: [
      { id: "system_prompt", name: "System prompt", tokens: 4_000, color: "", kind: "used" },
      { id: "system_tools", name: "System tools", tokens: 976, color: "", kind: "used" },
      { id: "mcp_tools", name: "MCP tools", tokens: mcp, color: "", kind: "used" },
      { id: "mcp_tools_deferred", name: "MCP tools (deferred)", tokens: 9_000, color: "", kind: "deferred" },
      ...(over.messages ? [{ id: "messages" as const, name: "Messages", tokens: over.messages, color: "", kind: "used" as const }] : []),
      { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 33_000, color: "", kind: "buffer" },
      { id: "free_space", name: "Free space", tokens: 0, color: "", kind: "free" },
    ],
    mcpTools: [
      // Mission Control's own server, which a measurement never names as a connector.
      { name: "mcp__mission-control__get_guidance", serverName: "mission-control", tokens: 2_000, isLoaded: true },
      ...Object.entries(connectors).map(([server, tokens]) => ({ name: `mcp__${server}__tool`, serverName: server.replace(/[^a-zA-Z0-9_-]/g, "_"), tokens, isLoaded: true })),
      ...Object.entries(deferred).map(([server, tokens]) => ({ name: `mcp__${server}__tool`, serverName: server, tokens, isLoaded: false })),
    ],
    mcpInstructions: [],
    systemPromptSections: [],
  };
}

type Message = Record<string, unknown>;

/** A scripted Claude Code query: records its options, plays the frames it is given. */
class ScriptedQuery {
  private queue: Message[] = [];
  private waiting: ((value: IteratorResult<Message>) => void) | null = null;
  done = false;
  statusReads = 0;
  /** The turns the CLI was handed, in order. */
  readonly turns: unknown[] = [];
  constructor(
    readonly options: Record<string, unknown>,
    private readonly report: () => ClaudeSdkContextUsage | null,
    private readonly statuses: () => Array<{ name: string; status: string }>,
  ) {}
  emit(message: Message) {
    const waiter = this.waiting;
    if (waiter) { this.waiting = null; waiter({ value: message, done: false }); } else this.queue.push(message);
  }
  end() {
    this.done = true;
    const waiter = this.waiting;
    if (waiter) { this.waiting = null; waiter({ value: undefined as never, done: true }); }
  }
  [Symbol.asyncIterator]() {
    return {
      next: async (): Promise<IteratorResult<Message>> => {
        const next = this.queue.shift();
        if (next) return { value: next, done: false };
        if (this.done) return { value: undefined as never, done: true };
        return new Promise((resolve) => { this.waiting = resolve; });
      },
    };
  }
  async return() { this.end(); return { value: undefined, done: true as const }; }
  async interrupt() { return undefined; }
  async setPermissionMode() {}
  async applyFlagSettings() {}
  async setModel() {}
  async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() { return {} as never; }
  async mcpServerStatus() { this.statusReads += 1; return this.statuses(); }
  /** Remote Control requests, for the preflight restart's re-enable. */
  readonly remoteCalls: Array<{ enabled: boolean; opts?: { reattachSessionId?: string } }> = [];
  async enableRemoteControl(enabled: boolean, _name?: string, opts?: { reattachSessionId?: string }) {
    this.remoteCalls.push({ enabled, ...(opts ? { opts } : {}) });
    return { session_url: "https://claude.ai/code/session_preflight", bridge_session_id: opts?.reattachSessionId ?? "cse_new" };
  }
  async getContextUsage() {
    const report = this.report();
    if (!report) throw new Error("no breakdown");
    return report;
  }
}

/** Mission Control's server plus the operator's native servers, as Claude Code reports them. */
function nativeStatuses(options: Record<string, unknown>, native: string[]) {
  const listed = Object.keys((options.mcpServers as Record<string, unknown> | undefined) ?? {});
  const strict = options.strictMcpConfig === true;
  return [...listed, ...(strict ? [] : native)].map((name) => ({ name, status: "connected" }));
}

function harness(input: {
  /** The breakdown each start reports, by start index. */
  report: (start: number, options: Record<string, unknown>) => ClaudeSdkContextUsage | null;
  native?: string[];
}) {
  const starts: ScriptedQuery[] = [];
  const spec = claudeSdkSpec({
    executable: async () => "/fake/claude",
    residentAuthOutcomeMs: 50,
    contextPreflightSettleMs: 200,
    env: () => ({ PATH: "/usr/bin" }),
    query: async ({ prompt, options }) => {
      const index = starts.length;
      const query = new ScriptedQuery(options as never, () => input.report(index, options as never), () => nativeStatuses(options as never, input.native ?? []));
      starts.push(query);
      void (async () => { for await (const turn of prompt as AsyncIterable<{ message: { content: unknown } }>) query.turns.push(turn.message.content); })();
      return query as never;
    },
  });
  return { spec, starts };
}

function launchOptions(preflight: SdkContextPreflight | undefined, over: Partial<SdkLaunchOptions> = {}): SdkLaunchOptions {
  return {
    cwd: "/tmp", stateHome: "/tmp/state", prompt: "", model: "claude-sonnet-5-5", effort: null, permissionMode: null,
    mcp: { serverName: "mission-control", command: process.execPath, args: ["/mission.mjs"], env: {} },
    extraDirs: [], standingInstructions: "## Resident role: Copilot", standingInstructionsPrompt: "", resume: null,
    ...(preflight ? { contextPreflight: preflight } : {}),
    ...over,
  } as SdkLaunchOptions;
}

async function nextEvent(events: AsyncIterable<SdkEvent>, kind: SdkEvent["kind"]): Promise<SdkEvent> {
  for await (const event of events) if (event.kind === kind) return event;
  throw new Error(`no ${kind} event`);
}

const LARGE = { "claude.ai Datadog": 700_000, Vercel: 250_000, "claude.ai Slack": 120_000, Linear: 30_000 };

test("claudeContextFit counts what is sent before the conversation, names servers as their status does, and leaves Mission Control's own out", async () => {
  const query = new ScriptedQuery({}, () => usage({ connectorTokens: LARGE, deferred: { Notion: 50_000 } }),
    () => [{ name: "mission-control", status: "connected" }, ...Object.keys(LARGE).map((name) => ({ name, status: "connected" })), { name: "Figma", status: "pending" }]);
  const fit = await claudeContextFit(query as never, { settleMs: 0, missionServer: "mission-control", instructions: "x".repeat(300) });
  assert.ok(fit);
  assert.equal(fit.source, "harness");
  assert.equal(fit.window, 1_000_000);
  assert.equal(fit.fixedTokens, 4_000 + 976 + 1_100_000 + 2_000, "deferred tool schemas are not in use and are not counted");
  assert.equal(fit.conversationTokens, 0);
  assert.deepEqual(fit.connectors.map((share) => share.name), ["claude.ai Datadog", "Vercel", "claude.ai Slack", "Linear"],
    "largest first, by the name the status reports rather than Claude Code's normalized one");
  assert.deepEqual(fit.pendingConnectors, ["Figma"]);
  assert.equal(fit.instructionsTokens, 100);
  assert.equal(contextFits(fit), false);
});

test("claudeContextFit waits for servers still connecting before it measures", async () => {
  let reads = 0;
  const query = new ScriptedQuery({}, () => usage({ connectorTokens: LARGE }), () => {
    reads += 1;
    return [{ name: "claude.ai Datadog", status: reads < 3 ? "pending" : "connected" }];
  });
  const fit = await claudeContextFit(query as never, { settleMs: 5_000, missionServer: null, instructions: null });
  assert.ok(reads >= 3, `status was read ${reads} times`);
  assert.deepEqual(fit?.pendingConnectors, []);
});

test("a server still connecting when Claude Code measures is not taken to fit: Sidekick is refused naming it, Copilot starts with Mission Control's tools only", async () => {
  const launchWith = (onOverflow: "refuse" | "mission-only", place = SIDEKICK_PLACE) => {
    const starts: ScriptedQuery[] = [];
    const spec = claudeSdkSpec({
      executable: async () => "/fake/claude",
      residentAuthOutcomeMs: 50,
      contextPreflightSettleMs: 200,
      env: () => ({ PATH: "/usr/bin" }),
      query: async ({ prompt, options }) => {
        const strict = (options as { strictMcpConfig?: boolean }).strictMcpConfig === true;
        // Measured well inside the window, while Datadog never finishes connecting.
        const query = new ScriptedQuery(options as never, () => usage({ connectorTokens: { Linear: 30_000 } }), () => [
          { name: "mission-control", status: "connected" },
          ...(strict ? [] : [{ name: "Linear", status: "connected" }, { name: "claude.ai Datadog", status: "pending", tools: [] }]),
        ]);
        starts.push(query);
        void (async () => { for await (const turn of prompt as AsyncIterable<{ message: { content: unknown } }>) query.turns.push(turn.message.content); })();
        return query as never;
      },
    });
    return { starts, launched: spec.launch(launchOptions({ onOverflow, place })) };
  };
  const sidekick = launchWith("refuse");
  const message = await sidekick.launched.then(() => null, (error: Error) => error.message);
  assert.equal(message, "Sidekick did not start. claude.ai Datadog was still connecting when Claude Code measured its first request, so Mission Control could not check that it fits in "
    + `Sonnet 5.5's context window of ${defaultWindowForModel("claude-sonnet-5-5").toLocaleString("en-US")} tokens: its tools were not counted. `
    + "Launch it again once they have connected, or under the Sidekick profile's MCP servers card, choose Pinned at launch and select only the servers it needs.");
  assert.equal(sidekick.starts.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sidekick.starts[0]!.turns, [], "never sent a turn");
  const copilot = launchWith("mission-only", COPILOT_PLACE);
  const handle = await copilot.launched;
  assert.equal(copilot.starts.length, 2, "started again with Mission Control's server alone");
  assert.equal(copilot.starts[1]!.options.strictMcpConfig, true);
  const event = await nextEvent(handle.events, "context_notice");
  assert.ok(event.kind === "context_notice" && event.notice?.kind === "connectors_dropped");
  assert.match(event.notice.message, /^Copilot started with Mission Control's tools only\. claude\.ai Datadog was still connecting .* Restart Copilot once they have connected, or under Residents → Copilot → MCP servers, choose Pinned at launch/);
  await handle.stop();
});

test("a status read that fails after the MCP check passed leaves the measurement unresolved: Sidekick is refused, Copilot starts with Mission Control's tools only", async () => {
  const residentMcp = { nativeSources: "all", names: [], forStart: () => [], prepareStart: () => ({ entries: [], issue() {}, revoke() {} }), preview: () => [], privateDir: "/runs/unread" };
  const launchWith = (onOverflow: "refuse" | "mission-only", place = SIDEKICK_PLACE, over: Partial<SdkLaunchOptions> = { residentMcp: residentMcp as never }) => {
    const starts: ScriptedQuery[] = [];
    const spec = claudeSdkSpec({
      executable: async () => "/fake/claude",
      residentAuthOutcomeMs: 50,
      contextPreflightSettleMs: 200,
      env: () => ({ PATH: "/usr/bin" }),
      query: async ({ prompt, options }) => {
        const strict = (options as { strictMcpConfig?: boolean }).strictMcpConfig === true;
        // The breakdown measures well inside the window. The resident's MCP check reads the status
        // and passes; every later read fails, as a status control that times out would.
        const query: ScriptedQuery = new ScriptedQuery(options as never, () => usage({ connectorTokens: {} }), () => {
          if (!strict && query.statusReads > 1) throw new Error("mcp_status timed out");
          return [{ name: "mission-control", status: "connected" }];
        });
        starts.push(query);
        void (async () => { for await (const turn of prompt as AsyncIterable<{ message: { content: unknown } }>) query.turns.push(turn.message.content); })();
        return query as never;
      },
    });
    return { starts, launched: spec.launch(launchOptions({ onOverflow, place }, over)) };
  };
  const sidekick = launchWith("refuse");
  const message = await sidekick.launched.then(() => null, (error: Error) => error.message);
  assert.equal(message, "Sidekick did not start. Claude Code did not report its MCP servers' status when it measured its first request, so Mission Control could not tell whether any were still connecting, with their tools left out, and could not check that it fits in "
    + `Sonnet 5.5's context window of ${defaultWindowForModel("claude-sonnet-5-5").toLocaleString("en-US")} tokens. `
    + "Launch it again, or under the Sidekick profile's MCP servers card, choose Pinned at launch and select only the servers it needs.");
  assert.ok(sidekick.starts[0]!.statusReads > 1, "the MCP check read the status before the preflight's read failed");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sidekick.starts[0]!.turns, [], "never sent a turn");
  // Copilot starts again with Mission Control's server alone, which carries nothing to miss.
  const copilot = launchWith("mission-only", COPILOT_PLACE);
  const handle = await copilot.launched;
  assert.equal(copilot.starts.length, 2);
  assert.equal(copilot.starts[1]!.options.strictMcpConfig, true);
  const event = await nextEvent(handle.events, "context_notice");
  assert.ok(event.kind === "context_notice" && event.notice?.kind === "connectors_dropped");
  assert.match(event.notice.message, /^Copilot started with Mission Control's tools only\. Claude Code did not report its MCP servers' status .* Restart Copilot, or under Residents → Copilot → MCP servers, choose Pinned at launch/);
  await handle.stop();
  // A start that can carry no other server has nothing to miss: the same failed read starts it.
  const alone = launchWith("refuse", SIDEKICK_PLACE, {});
  await (await alone.launched).stop();
});

test("the plain messages name the cause, the largest connectors and the fix", () => {
  const fit: ContextFit = {
    source: "harness", model: "claude-sonnet-5-5", window: 1_000_000, fixedTokens: 1_106_976, conversationTokens: 0,
    connectors: Object.entries(LARGE).map(([name, tokens]) => ({ name, tokens })), instructionsTokens: 12_000, pendingConnectors: [],
  };
  const dropped = connectorsDroppedMessage(fit, COPILOT_PLACE);
  assert.match(dropped, /^Copilot started with Mission Control's tools only: its connectors would not fit in the context window \(about 1,106,976 tokens against Sonnet 5\.5's limit of 1,000,000\)\./);
  assert.match(dropped, /claude\.ai Datadog, Vercel and claude\.ai Slack are the largest of 4\./);
  assert.match(dropped, /Under Residents → Copilot → MCP servers, choose Pinned at launch .* or turn off alwaysLoad in those servers' own configuration .* then restart Copilot\.$/);
  const refused = launchRefusedMessage(fit, SIDEKICK_PLACE);
  assert.match(refused, /^Sidekick did not start: its first request would not fit/);
  assert.match(refused, /Under the Sidekick profile's MCP servers card, .* then launch it again\.$/);
  // Instructions as the cause, when connectors are not.
  const wordy = launchRefusedMessage({ ...fit, connectors: [], fixedTokens: 1_100_000, instructionsTokens: 1_090_000 }, SIDEKICK_PLACE);
  assert.match(wordy, /Its standing instructions are the largest part, about 1,090,000 tokens\. Shorten the profile or run instructions, then launch it again\./);
});

test("providerOverflowFigures reads Claude Code's, the API's and Gemini's wording", () => {
  assert.deepEqual(providerOverflowFigures("Prompt is too long · the request is ~1080117 tokens (limit 1000000) but this conversation is only ~273 tokens — the rest is system prompt"),
    { requestTokens: 1_080_117, limitTokens: 1_000_000, conversationTokens: 273 });
  assert.deepEqual(providerOverflowFigures("prompt is too long: 210000 tokens > 200000 maximum"), { requestTokens: 210_000, limitTokens: 200_000, conversationTokens: null });
  assert.deepEqual(providerOverflowFigures("The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)"),
    { requestTokens: 1_196_265, limitTokens: 1_048_575, conversationTokens: null });
  assert.equal(providerOverflowFigures("Prompt is too long"), null);
});

test("a system resident whose connectors would not fit starts again with Mission Control's server alone, and says why", async () => {
  const { spec, starts } = harness({
    native: Object.keys(LARGE),
    // The first start carries the operator's connectors; the restart has Mission Control's alone.
    report: (start) => start === 0 ? usage({ connectorTokens: LARGE }) : usage(),
  });
  const handle = await spec.launch(launchOptions({ onOverflow: "mission-only", place: COPILOT_PLACE }, { prompt: "Begin your standing task." }));
  assert.equal(starts.length, 2, "one restart");
  await new Promise((resolve) => setImmediate(resolve));
  // The opening waits for the check: it never reaches the request that would not fit, and the
  // restart carries it.
  assert.deepEqual(starts[0]!.turns, []);
  assert.deepEqual(starts[1]!.turns, ["Begin your standing task."]);
  assert.equal(starts[0]!.done, true, "the start that would not fit was closed");
  const restart = starts[1]!.options;
  assert.deepEqual(Object.keys(restart.mcpServers as object), ["mission-control"]);
  assert.equal(restart.strictMcpConfig, true, "no native configuration is read");
  assert.equal((restart.settings as { disableClaudeAiConnectors?: boolean }).disableClaudeAiConnectors, true, "and no claude.ai connector");
  const event = await nextEvent(handle.events, "context_notice");
  assert.ok(event.kind === "context_notice" && event.notice);
  assert.equal(event.notice.kind, "connectors_dropped");
  assert.match(event.notice.message, /^Copilot started with Mission Control's tools only/);
  assert.match(event.notice.message, /claude\.ai Datadog, Vercel and claude\.ai Slack are the largest/);
  await handle.stop();
});

test("Remote Control is re-enabled on the start that passed the preflight, never on the start it replaced", async () => {
  const { spec, starts } = harness({
    native: Object.keys(LARGE),
    report: (start) => start === 0 ? usage({ connectorTokens: LARGE }) : usage(),
  });
  const handle = await spec.launch(launchOptions({ onOverflow: "mission-only", place: COPILOT_PLACE }, {
    resume: "conversation-remote", remoteControl: { wanted: true, bridgeId: "cse_kept", name: "Copilot" },
  }));
  assert.equal(starts.length, 2, "one restart");
  for (let i = 0; i < 20 && starts[1]!.remoteCalls.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(starts[0]!.remoteCalls, [], "the start that would not fit is never asked");
  assert.deepEqual(starts[1]!.remoteCalls.map((call) => call.opts?.reattachSessionId), ["cse_kept"]);
  await handle.stop();
});

for (const wouldFit of [true, false]) {
  test(`live expiry during Claude context preflight prevents ${wouldFit ? "the held opening turn" : "the connector-free restart"}`, async () => {
    let now = 0;
    const run = new LiveRun(1000, () => now);
    const { spec, starts } = harness({
      native: Object.keys(LARGE),
      report: (start) => {
        now = 1000;
        return wouldFit || start > 0 ? usage() : usage({ connectorTokens: LARGE });
      },
    });
    await assert.rejects(spec.launch(launchOptions({ onOverflow: "mission-only", place: COPILOT_PLACE }, {
      prompt: "Begin your standing task.",
      assertCanStart: () => run.assertCanStart(),
    })), LiveRunDraining);
    assert.equal(starts.length, 1, "no second runtime started");
    assert.deepEqual(starts[0]!.turns, [], "the preflight query received no turn");
    assert.equal(starts[0]!.done, true, "the preflight query was closed");
  });
}

test("an ordinary resident whose request would not fit does not start, and its reason names the same facts", async () => {
  const { spec, starts } = harness({ native: Object.keys(LARGE), report: () => usage({ connectorTokens: LARGE }) });
  await assert.rejects(spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE })),
    /^Error: Sidekick did not start: its first request would not fit in the context window \(about 1,106,976 tokens .*claude\.ai Datadog, Vercel and claude\.ai Slack are the largest.*then launch it again\.$/);
  assert.equal(starts.length, 1, "never restarted without its connectors");
  assert.equal(starts[0]!.done, true);
});

test("a system resident that does not fit even with Mission Control's server alone does not start", async () => {
  // The first start's connectors are what does not fit, so it starts again without them. The
  // replacement no longer carries them, but is measured again on its own, and the conversation it
  // resumes reads larger than the first breakdown said: it is refused, not started.
  const { spec, starts } = harness({
    native: Object.keys(LARGE),
    report: (start) => start === 0 ? usage({ connectorTokens: LARGE, messages: 300_000 }) : usage({ messages: 999_500 }),
  });
  await assert.rejects(spec.launch(launchOptions({ onOverflow: "mission-only", place: COPILOT_PLACE }, { resume: "conversation-grew" })),
    /^Error: Copilot did not start: .*The conversation itself is the largest part/);
  assert.equal(starts.length, 2);
  assert.equal(starts[1]!.options.strictMcpConfig, true, "the replacement carried Mission Control's server alone");
});

test("a launch that fits starts once, whole, and one Claude Code cannot measure is estimated and starts when the estimate fits", async () => {
  const fits = harness({ native: ["Linear"], report: () => usage({ connectorTokens: { Linear: 30_000 } }) });
  const handle = await fits.spec.launch(launchOptions({ onOverflow: "mission-only", place: COPILOT_PLACE }));
  assert.equal(fits.starts.length, 1);
  const event = await nextEvent(handle.events, "context_notice");
  assert.ok(event.kind === "context_notice");
  assert.equal(event.notice, null);
  await handle.stop();
  const blind = harness({ report: () => null });
  const unmeasured = await blind.spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE }));
  assert.equal(blind.starts.length, 1);
  await unmeasured.stop();
});

test("when Claude Code cannot report its breakdown, the documented estimate decides: refused, or Mission Control's server alone, or a resume counted from its transcript", async () => {
  const window = defaultWindowForModel("claude-sonnet-5-5");
  // Claude Code's documented base is 13,000 tokens; these instructions take the start past the window.
  const tooLong = "x".repeat((window - 13_000 + 1_000) * 3);
  const blind = harness({ report: () => null });
  await assert.rejects(blind.spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE }, { standingInstructions: tooLong })),
    /^Error: Sidekick did not start: .*Its standing instructions are the largest part.*Shorten the profile or run instructions, then launch it again\.$/);
  assert.equal(blind.starts.length, 1, "never started into a refused turn");

  // Instructions that fit with Mission Control's entry alone, and 20 named servers that tip it over.
  const tight = "x".repeat((window - 13_000 - 1_000) * 3);
  const servers = Array.from({ length: 20 }, (_, index) => "server-" + index);
  const residentMcp = { nativeSources: "all", names: servers, forStart: () => [], prepareStart: () => ({ entries: [], issue() {}, revoke() {} }), preview: () => [], privateDir: "/runs/blind" };
  const copilot = harness({ native: servers, report: () => null });
  const handle = await copilot.spec.launch(launchOptions({ onOverflow: "mission-only", place: COPILOT_PLACE }, { standingInstructions: tight, residentMcp: residentMcp as never }));
  assert.equal(copilot.starts.length, 2, "restarted with Mission Control's server alone");
  assert.deepEqual(Object.keys(copilot.starts[1]!.options.mcpServers as object), ["mission-control"]);
  const event = await nextEvent(handle.events, "context_notice");
  assert.ok(event.kind === "context_notice" && event.notice?.kind === "connectors_dropped");
  assert.match(event.notice.message, /server-\d+, server-\d+ and server-\d+ are the largest of 20/);
  assert.doesNotMatch(event.notice.message, /mission-control/);
  await handle.stop();

  // A resume whose transcript recorded a request past the window, with nothing measured: refused.
  const resumed = harness({ report: () => null });
  await assert.rejects(resumed.spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE, resumedRequestTokens: window + 100_000 }, { resume: "conversation-old" })),
    /^Error: Sidekick did not start: .*The conversation itself is the largest part/);
  // An answered conversation whose transcript could not be read: its size is unknown, not empty.
  // Copilot is refused too, without a restart: dropping connectors does not shrink a conversation.
  const unread = harness({ report: () => null });
  await assert.rejects(unread.spec.launch(launchOptions({ onOverflow: "mission-only", place: COPILOT_PLACE, resumedRequestTokens: null, resumedUnreadable: true }, { resume: "conversation-lost" })),
    /^Error: Copilot did not start\. It resumes a conversation that has answered turns, but the harness's transcript of it could not be found or read, .* End this run and restart Copilot to start a new conversation\.$/);
  assert.equal(unread.starts.length, 1, "not restarted without connectors");
});

test("every turn Claude Code refuses as too long carries the plain explanation, not only the first", async () => {
  const fits = { ...usage({ connectorTokens: { Linear: 30_000 } }) };
  const { spec, starts } = harness({ native: ["Linear"], report: () => fits });
  const handle = await spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE }, { prompt: "Begin your standing task." }));
  const query = starts[0]!;
  const first = "Prompt is too long · the request is ~1080117 tokens (limit 1000000) but this conversation is only ~273 tokens — the rest is system prompt, tool definitions, and attachment content. A single-exchange conversation cannot be compacted; reduce attached files/tools or start with less context.";
  const failures: string[] = [];
  for (const text of [first, "Prompt is too long", "Prompt is too long"]) {
    query.emit({ type: "assistant", session_id: "conversation", error: "invalid_request", message: { role: "assistant", content: [{ type: "text", text }] } });
    query.emit({ type: "result", subtype: "success", is_error: true, terminal_reason: "prompt_too_long", session_id: "conversation", result: text, uuid: `r${failures.length}` });
    const done = await nextEvent(handle.events, "turn_done");
    assert.ok(done.kind === "turn_done" && done.failure?.kind === "context_overflow", JSON.stringify(done));
    failures.push(done.failure.message);
  }
  for (const message of failures) {
    assert.doesNotMatch(message, /^Prompt is too long/);
    assert.match(message, /^This turn stopped: the request was about 1,080,117 tokens against Sonnet 5\.5's limit of 1,000,000, and only about 273 of them are the conversation\./);
    assert.match(message, /The rest is the system prompt, instructions and tool definitions\. Remove MCP servers it does not need under the Sidekick profile's MCP servers card, then launch it again\.$/);
    // The preflight's measurement (37K) is far below the provider's count, so it names nothing.
    assert.doesNotMatch(message, /Linear/);
  }
  assert.equal(failures[1], failures[2], "the bare refusals read the same as each other");
  await handle.stop();
});

test("Codex, Gemini and Pi wording, and Codex's structured code, map to a prompt overflow; an output cap and a usage limit do not", () => {
  const codex = codexTurnFailure({ message: "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.", codexErrorInfo: "contextWindowExceeded", additionalDetails: null, misalignment: null } as never, "gpt-6.1-terra");
  assert.equal(codex?.kind, "context_overflow");
  assert.match(codex!.message, /^This turn stopped: it is larger than GPT-6\.1 Terra's context window\. Compact the conversation or start a new one/);
  assert.equal(codexTurnFailure({ message: "Your input exceeds the context window of this model.", codexErrorInfo: "other", additionalDetails: null, misalignment: null } as never)?.kind, "context_overflow");
  assert.equal(codexTurnFailure({ message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null, misalignment: null } as never)?.kind, "exhausted");
  for (const text of [
    "Prompt is too long",
    "prompt is too long: 210000 tokens > 200000 maximum",
    "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)",
    "input token count exceeds the maximum",
    "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
    "context_length_exceeded",
  ]) assert.equal(isPromptOverflow(text), true, text);
  assert.equal(isPromptOverflow("Claude max_output_tokens (max_output_tokens)", "max_output_tokens"), false);
  assert.equal(isPromptOverflow("You've hit your weekly limit"), false);
  // An overflow is never usage exhaustion, so it never moves a resident to its fallback.
  assert.equal(isUsageExhaustion("Prompt is too long", "prompt_too_long"), false);
  assert.equal(isContextExhaustion("Prompt is too long"), true);
});

test("a turn notice replaces the last one on every refusal, clears on a turn that fits, and outlasts a turn that failed for another reason", () => {
  const one = turnContextNotice({ kind: "context_overflow", message: "one" }, 1, undefined);
  assert.deepEqual(one, { kind: "turn_overflow", message: "one", at: 1 });
  const two = turnContextNotice({ kind: "context_overflow", message: "two" }, 2, one);
  assert.deepEqual(two, { kind: "turn_overflow", message: "two", at: 2 });
  // Capacity or usage proves nothing about the size: the explanation stays, as the pause does.
  assert.equal(turnContextNotice({ kind: "capacity", message: "busy" }, 3, two), two);
  assert.equal(turnContextNotice({ kind: "exhausted", message: "out of usage" }, 3, two), two);
  assert.equal(turnContextNotice({ kind: "failed", message: "Pi turn failed: model access denied" }, 3, two), two);
  assert.equal(turnContextNotice({ kind: "capacity", message: "busy" }, 3, undefined), undefined);
  // A clean turn fits again: cleared.
  assert.equal(turnContextNotice(null, 4, two), undefined);
});

test("the start's connectors notice stands for the whole start, beside every refused turn's notice and after a turn that fits", async () => {
  const { Registry } = await import("../src/server/registry.ts");
  const registry = new Registry();
  const id = "sdk:copilot-notices";
  registry.registerSdkSession({ id, agent: "claude", name: "Copilot", cwd: "/tmp", permissionMode: null, taskId: null });
  const dropped = { kind: "connectors_dropped" as const, message: "Copilot started with Mission Control's tools only: its connectors would not fit.", at: 1 };
  registry.applyDriverEvent(id, { kind: "context_notice", notice: dropped });
  assert.deepEqual(registry.getSession(id)?.connectorsNotice, dropped);
  assert.equal(registry.getSession(id)?.contextNotice, undefined);
  // A refused turn adds its own notice; the start's stays.
  registry.applyDriverEvent(id, { kind: "turn_done", usage: null, failure: { kind: "context_overflow", message: "This turn stopped: one." } });
  assert.equal(registry.getSession(id)?.contextNotice?.message, "This turn stopped: one.");
  assert.deepEqual(registry.getSession(id)?.connectorsNotice, dropped);
  // The late measurement's richer turn notice replaces the turn notice only.
  registry.applyDriverEvent(id, { kind: "context_notice", notice: { kind: "turn_overflow", message: "This turn stopped: named.", at: 2 } });
  assert.equal(registry.getSession(id)?.contextNotice?.message, "This turn stopped: named.");
  assert.deepEqual(registry.getSession(id)?.connectorsNotice, dropped);
  // A turn that failed for capacity shows nothing about the size: the explanation stays.
  registry.applyDriverEvent(id, { kind: "turn_done", usage: null, failure: { kind: "capacity", message: "overloaded" } });
  assert.equal(registry.getSession(id)?.contextNotice?.message, "This turn stopped: named.");
  registry.applyDriverEvent(id, { kind: "turn_done", usage: null, failure: { kind: "failed", message: "agy: backend unavailable" } });
  assert.equal(registry.getSession(id)?.contextNotice?.message, "This turn stopped: named.");
  // A turn that fits clears the turn notice and leaves the start's: Copilot is still without connectors.
  registry.applyDriverEvent(id, { kind: "turn_done", usage: null });
  assert.equal(registry.getSession(id)?.contextNotice, undefined);
  assert.deepEqual(registry.getSession(id)?.connectorsNotice, dropped);
  // Only a start that reports itself whole clears it.
  registry.applyDriverEvent(id, { kind: "context_notice", notice: null });
  assert.equal(registry.getSession(id)?.connectorsNotice, undefined);
});

test("an estimating harness refuses a resident whose standing instructions alone overflow its window, and only a resident", () => {
  const place = SIDEKICK_PLACE;
  assert.equal(estimatedRefusal("codex", { onOverflow: "refuse", place }, "gpt-6.1-terra", "short"), null);
  const huge = "x".repeat(3_100_000);
  assert.match(estimatedRefusal("codex", { onOverflow: "refuse", place }, "gpt-6.1-terra", huge) ?? "",
    /^Sidekick did not start: .*Its standing instructions are the largest part/);
  assert.equal(estimatedRefusal("codex", undefined, "gpt-6.1-terra", huge), null, "not a resident");
  assert.equal(estimatedRefusal("claude", { onOverflow: "refuse", place }, "claude-sonnet-5-5", huge), null, "Claude Code measures itself");
});

test("turnOverflowMessage with a measurement names the connectors behind a bare refusal", () => {
  const fit: ContextFit = {
    source: "harness", model: "claude-sonnet-5-5", window: 1_000_000, fixedTokens: 1_106_976, conversationTokens: 0,
    connectors: Object.entries(LARGE).map(([name, tokens]) => ({ name, tokens })), instructionsTokens: null, pendingConnectors: [],
  };
  const message = turnOverflowMessage({ fit, figures: null, model: null, place: COPILOT_PLACE });
  assert.match(message, /^This turn stopped: it measured about 1,106,976 tokens against Sonnet 5\.5's limit of 1,000,000\. Its connectors' tool definitions take about 1,100,000 tokens: claude\.ai Datadog, Vercel and claude\.ai Slack are the largest of 4\./);
});

test("a session no resident profile owns is told to change its harness's MCP configuration, not a profile card", () => {
  const message = turnOverflowMessage({ fit: null, figures: providerOverflowFigures("prompt is too long: 1080117 tokens > 1000000 maximum"), model: "claude-opus-5-5" });
  assert.equal(message, "This turn stopped: the request was about 1,080,117 tokens against Opus 5.5's limit of 1,000,000. Compact the conversation or start a new one. If it still does not fit, remove MCP servers or connectors it does not need from its harness's MCP configuration.");
});

test("a request fits while the whole of it stays below the window; the room a harness keeps for compaction refuses nothing", () => {
  const at = (fixedTokens: number): ContextFit => ({
    source: "harness", model: "claude-sonnet-5-5", window: 1_000_000, fixedTokens, conversationTokens: 0,
    connectors: [], instructionsTokens: null, pendingConnectors: [],
  });
  assert.equal(contextFits(at(999_999)), true, "one token below the window");
  assert.equal(contextFits(at(1_000_000)), false, "exactly the window");
  assert.equal(contextFits(at(1_000_001)), false, "one token above");
  // 970,000 fixed and a 1,000-token opening is a 971,000-token request the model takes, even with
  // Claude Code's 33,000-token compaction buffer: it fits.
  assert.equal(contextFits({ ...at(970_000), conversationTokens: 1_000 }), true);
  // A resumed conversation counts toward the window with the fixed part.
  assert.equal(contextFits({ ...at(10_000), conversationTokens: 989_999 }), true);
  assert.equal(contextFits({ ...at(10_000), conversationTokens: 990_000 }), false, "the whole request at the window");
  assert.equal(contextFits({ ...at(10_000), conversationTokens: 2_000_000 }), false);
});

test("a resume is measured like a launch: it fits and resumes once, Copilot resumes with Mission Control's server alone, another resident is refused", async () => {
  const fits = harness({ native: ["Linear"], report: () => usage({ connectorTokens: { Linear: 30_000 }, messages: 400_000 }) });
  const resumed = await fits.spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE }, { resume: "conversation-1" }));
  assert.equal(fits.starts.length, 1);
  assert.equal(fits.starts[0]!.options.resume, "conversation-1");
  await resumed.stop();

  // The same 400,000-token conversation in both breakdowns: only the connectors are gone.
  const copilot = harness({
    native: Object.keys(LARGE),
    report: (start) => start === 0 ? usage({ connectorTokens: LARGE, messages: 400_000 }) : usage({ messages: 400_000 }),
  });
  const handle = await copilot.spec.launch(launchOptions({ onOverflow: "mission-only", place: COPILOT_PLACE }, { resume: "conversation-2" }));
  assert.equal(copilot.starts.length, 2);
  assert.equal(copilot.starts[1]!.options.resume, "conversation-2", "the same conversation, resumed without its connectors");
  assert.deepEqual(Object.keys(copilot.starts[1]!.options.mcpServers as object), ["mission-control"]);
  assert.equal(copilot.starts[1]!.options.strictMcpConfig, true);
  const event = await nextEvent(handle.events, "context_notice");
  assert.ok(event.kind === "context_notice" && event.notice?.kind === "connectors_dropped");
  await handle.stop();

  const sidekick = harness({ native: Object.keys(LARGE), report: () => usage({ connectorTokens: LARGE }) });
  await assert.rejects(sidekick.spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE }, { resume: "conversation-3" })),
    /^Error: Sidekick did not start: .*claude\.ai Datadog, Vercel and claude\.ai Slack are the largest.*then launch it again\.$/);
  assert.equal(sidekick.starts.length, 1, "never resumed without its connectors");
});

test("an estimating harness counts its own base and each named MCP server, not only the instructions", () => {
  const fit = estimatedContextFit("codex", "gpt-6.1-terra", "x".repeat(3_000), ["mission-control", "linear", "linear"]);
  assert.equal(fit.source, "estimate");
  assert.equal(fit.fixedTokens, 8_000 + 1_000 + 2 * 100, "base, instructions at three bytes a token, one entry per distinct server");
  assert.deepEqual(fit.connectors.map((share) => share.name), ["linear", "mission-control"], "largest first, then by name");
  const gemini = estimatedContextFit("gemini", "gemini-4-pro", null, []);
  assert.equal(gemini.fixedTokens, 17_500);
  // The base counts: instructions that alone would fit are refused once it is added.
  const window = defaultWindowForModel("gpt-6.1-terra");
  const justUnder = "x".repeat((window - 4_000) * 3);
  assert.equal(estimatedContextFit("codex", "gpt-6.1-terra", justUnder).instructionsTokens! < window, true);
  assert.match(estimatedRefusal("codex", { onOverflow: "refuse", place: SIDEKICK_PLACE }, "gpt-6.1-terra", justUnder) ?? "", /^Sidekick did not start/);
});

test("a resumed conversation too large on its own is refused, and Copilot is not restarted without connectors that are not the cause", async () => {
  const sidekick = harness({ native: ["Linear"], report: () => usage({ connectorTokens: { Linear: 30_000 }, messages: 1_200_000 }) });
  await assert.rejects(sidekick.spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE }, { resume: "conversation-big" })),
    /^Error: Sidekick did not start: .*about 1,236,976 tokens.*The conversation itself is the largest part, about 1,200,000 tokens\. Compact the conversation or start a new one\.$/);
  const copilot = harness({ native: ["Linear"], report: () => usage({ connectorTokens: { Linear: 30_000 }, messages: 1_200_000 }) });
  await assert.rejects(copilot.spec.launch(launchOptions({ onOverflow: "mission-only", place: COPILOT_PLACE }, { resume: "conversation-big" })), /^Error: Copilot did not start/);
  assert.equal(copilot.starts.length, 1, "dropping its connectors would not have helped, so it was not tried");
});

test("claudeContextFit attributes each server's MCP instructions to that server, named as its status names it", async () => {
  const report = { ...usage({ connectorTokens: { "claude.ai Datadog": 600_000 } }), mcpInstructions: [
    { serverName: "claude.ai Datadog", tokens: 40_000 },
    // A server that sends instructions and no eager tools still takes its share of the request.
    { serverName: "Runbooks", tokens: 25_000 },
    { serverName: "mission-control", tokens: 1_000 },
  ] };
  const query = new ScriptedQuery({}, () => report, () => [
    { name: "claude.ai Datadog", status: "connected" }, { name: "Runbooks", status: "connected" }, { name: "mission-control", status: "connected" },
  ]);
  const fit = await claudeContextFit(query as never, { settleMs: 0, missionServer: "mission-control", instructions: null });
  assert.deepEqual(fit?.connectors, [{ name: "claude.ai Datadog", tokens: 640_000 }, { name: "Runbooks", tokens: 25_000 }]);
});

/** An ordinary session whose post-refusal measurement waits for the test: started, then released. */
function heldMeasurement(later?: Record<string, number>) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const reading = new Promise<void>((resolve) => { started = resolve; });
  let finished!: () => void;
  const read = new Promise<void>((resolve) => { finished = resolve; });
  // Mission Control's own server is in the request and in the status, and is never named. Reads
  // after the first report `later` when given, so a test can tell which read produced a notice.
  const tokens = { ...LARGE, "mission-control": 900_000 };
  let reads = 0;
  const starts: ScriptedQuery[] = [];
  const spec = claudeSdkSpec({
    executable: async () => "/fake/claude",
    residentAuthOutcomeMs: 50,
    env: () => ({ PATH: "/usr/bin" }),
    query: async ({ prompt, options }) => {
      const query = new ScriptedQuery(options as never, () => usage({ connectorTokens: reads > 1 && later ? later : tokens }),
        () => [...new Set([...Object.keys(tokens), ...Object.keys(later ?? {})])].map((name) => ({ name, status: "connected" })));
      const measure = query.getContextUsage.bind(query);
      query.getContextUsage = async () => {
        reads += 1;
        started();
        await held;
        try { return await measure(); } finally { finished(); }
      };
      starts.push(query);
      void (async () => { for await (const turn of prompt as AsyncIterable<{ message: { content: unknown } }>) query.turns.push(turn.message.content); })();
      return query as never;
    },
  });
  return { spec, starts, release, reading, read };
}

const settled = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

test("a refused turn's late measurement does not bring back a notice a later turn that fit has cleared, and does publish when no turn ended since", async () => {
  for (const laterTurnFits of [true, false]) {
    const { spec, starts, release, reading, read } = heldMeasurement();
    // No preflight: an ordinary session, measured after each refusal.
    const handle = await spec.launch(launchOptions(undefined, { prompt: "go" }));
    const query = starts[0]!;
    const events: SdkEvent[] = [];
    void (async () => { for await (const event of handle.events) events.push(event); })();
    query.emit({ type: "result", subtype: "success", is_error: true, terminal_reason: "prompt_too_long", session_id: "conversation", result: "Prompt is too long", uuid: "refused" });
    // The measurement has really begun before anything else happens.
    await reading;
    if (laterTurnFits) {
      // The next turn fits while the measurement is still out.
      query.emit({ type: "result", subtype: "success", is_error: false, session_id: "conversation", result: "Done.", uuid: "fits" });
      await settled();
    }
    release();
    await read;
    await settled();
    const done = events.filter((event) => event.kind === "turn_done");
    assert.equal(done.length, laterTurnFits ? 2 : 1);
    assert.equal(done[0]!.kind === "turn_done" && done[0]!.failure?.kind, "context_overflow");
    const notices = events.filter((event) => event.kind === "context_notice");
    if (laterTurnFits) {
      assert.equal(done[1]!.kind === "turn_done" && done[1]!.failure, undefined);
      assert.deepEqual(notices, [], "the stale measurement posted nothing");
    } else {
      // The control: the same measurement, with no newer turn, names what is large.
      assert.equal(notices.length, 1);
      const notice = notices[0]!.kind === "context_notice" ? notices[0]!.notice : null;
      assert.equal(notice?.kind, "turn_overflow");
      assert.match(notice?.message ?? "", /claude\.ai Datadog, Vercel and claude\.ai Slack are the largest/);
      assert.doesNotMatch(notice?.message ?? "", /mission-control/, "Mission Control's own server is never named as one to remove");
    }
    await handle.stop();
  }
});

test("an estimating harness starts a system resident with Mission Control's server alone when its servers are what does not fit", () => {
  const window = defaultWindowForModel("gpt-6.1-terra");
  // Base 8,000, these instructions and Mission Control's own entry fit; ten more servers do not.
  const standing = "x".repeat((window - 8_000 - 500) * 3);
  const servers = Array.from({ length: 10 }, (_, index) => "server-" + index);
  const original = { nativeSources: "all", names: servers, forStart: () => assert.fail("never started"), prepareStart: () => assert.fail("never started"), preview: () => [], privateDir: "/runs/r1/mcp" };
  const decide = (onOverflow: "mission-only" | "refuse") => estimatedContextDecision({
    agent: "codex", preflight: { onOverflow, place: onOverflow === "mission-only" ? COPILOT_PLACE : SIDEKICK_PLACE }, model: "gpt-6.1-terra",
    standingInstructions: standing, missionServer: "mission-control", residentMcp: original as never, now: 5,
  });
  const copilot = decide("mission-only");
  assert.equal(copilot.kind, "mission-only");
  if (copilot.kind !== "mission-only") return;
  assert.equal(copilot.residentMcp.nativeSources, "pinned", "the harness reads none of its own configuration");
  assert.deepEqual(copilot.residentMcp.names, []);
  assert.deepEqual(copilot.residentMcp.forStart(), []);
  assert.equal(copilot.residentMcp.privateDir, "/runs/r1/mcp");
  assert.equal(copilot.notice.kind, "connectors_dropped");
  assert.match(copilot.notice.message, /^Copilot started with Mission Control's tools only/);
  assert.doesNotMatch(copilot.notice.message, /mission-control/, "Mission Control's own server is never named as a connector");
  const sidekick = decide("refuse");
  assert.equal(sidekick.kind, "refuse");
  assert.match(sidekick.kind === "refuse" ? sidekick.message : "", /^Sidekick did not start/);
  assert.deepEqual(missionOnlyResidentMcp(original as never).prepareStart().entries, []);
});

test("MCP server instructions count toward the request: they can tip a start that otherwise fits over the window", async () => {
  // Without instructions: about 937,000 tokens, which fits a 1,000,000 window.
  const base = usage({ connectorTokens: { "claude.ai Datadog": 930_000 } });
  const withInstructions = (tokens: number): ClaudeSdkContextUsage => ({
    ...base,
    categories: [...base.categories, { id: "mcp_instructions", name: "MCP instructions", tokens, color: "", kind: "used" }],
    mcpInstructions: [{ serverName: "Runbooks", tokens }],
  });
  const fits = harness({ native: ["claude.ai Datadog", "Runbooks"], report: () => withInstructions(0) });
  const started = await fits.spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE }));
  assert.equal(fits.starts.length, 1);
  await started.stop();
  const tipped = harness({ native: ["claude.ai Datadog", "Runbooks"], report: () => withInstructions(70_000) });
  await assert.rejects(tipped.spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE })),
    /^Error: Sidekick did not start: its first request would not fit in the context window \(about 1,006,976 tokens .*claude\.ai Datadog and Runbooks are the largest\./);
  const fit = await claudeContextFit(tipped.starts[0] as never, { settleMs: 0, missionServer: "mission-control", instructions: null });
  assert.equal(fit?.fixedTokens, 1_006_976, "the instructions are in the request's size, not only in a server's share");
  assert.equal(contextFits(fit!), false);
});

test("an estimating harness counts a resumed conversation: one that outgrew the window is refused, and dropping servers is not tried for it", () => {
  const preflight = (onOverflow: "mission-only" | "refuse") => ({ onOverflow, place: onOverflow === "mission-only" ? COPILOT_PLACE : SIDEKICK_PLACE });
  const residentMcp = { nativeSources: "all", names: ["linear"], forStart: () => [], prepareStart: () => ({ entries: [], issue() {}, revoke() {} }), preview: () => [], privateDir: "/runs/r/mcp" };
  // The last request was sent with the same fixed part as today's start, as its start recorded.
  const fixed = estimatedContextFit("codex", "gpt-6.1-terra", "x".repeat(3_000), ["mission-control", "linear"]).fixedTokens;
  const decide = (onOverflow: "mission-only" | "refuse", resumedRequestTokens: number | null) => estimatedContextDecision({
    agent: "codex", preflight: preflight(onOverflow), model: "gpt-6.1-terra", standingInstructions: "x".repeat(3_000),
    missionServer: "mission-control", residentMcp: residentMcp as never, resumedRequestTokens, resumedFixedTokens: fixed,
  });
  const window = defaultWindowForModel("gpt-6.1-terra");
  assert.equal(decide("refuse", null).kind, "fits", "a fresh start carries no conversation");
  assert.equal(decide("refuse", window - 1).kind, "fits", "a resumed request inside the window, compaction's to shrink");
  const refused = decide("refuse", window + 50_000);
  assert.equal(refused.kind, "refuse");
  assert.match(refused.kind === "refuse" ? refused.message : "", /The conversation itself is the largest part.*Compact the conversation or start a new one\.$/);
  assert.equal(decide("mission-only", window + 50_000).kind, "refuse", "Mission Control's server alone would not shrink the conversation");
  // The fit read from that last request: what it held beyond the fixed part it was sent with is
  // the conversation. With no record of that part, nothing is taken off: it all counts.
  const fit = estimatedContextFit("codex", "gpt-6.1-terra", "x".repeat(3_000), ["mission-control"], 500_000, "mission-control", 9_000);
  assert.equal(fit.conversationTokens, 500_000 - 9_000);
  assert.equal(estimatedContextFit("codex", "gpt-6.1-terra", "x".repeat(3_000), ["mission-control"], 500_000).conversationTokens, 500_000);
});

test("with no breakdown, connectors whose tools Claude Code cannot size are never taken to fit: Sidekick is refused and Copilot starts with Mission Control's tools only, whatever the guess would have said", async () => {
  const fixtureTools = (count: number) => Array.from({ length: count }, (_, index) => ({
    name: "fixture_tool_" + String(index).padStart(4, "0"),
    description: "Query fixture resource family " + index + ". Returns a paginated list of matching records with their metadata, owners and tags.",
  }));
  type Status = { name: string; status: string; tools?: Array<{ name: string; description?: string }>; config?: { alwaysLoad?: boolean } };
  const launchWith = async (others: Status[], onOverflow: "refuse" | "mission-only", place = SIDEKICK_PLACE) => {
    const starts: ScriptedQuery[] = [];
    const spec = claudeSdkSpec({
      executable: async () => "/fake/claude",
      residentAuthOutcomeMs: 50,
      contextPreflightSettleMs: 200,
      env: () => ({ PATH: "/usr/bin" }),
      query: async ({ prompt, options }) => {
        const strict = (options as { strictMcpConfig?: boolean }).strictMcpConfig === true;
        // No breakdown at all, as an older Claude Code: only the status reply.
        const query = new ScriptedQuery(options as never, () => null, () => [
          { name: "mission-control", status: "connected" },
          ...(strict ? [] : others),
        ]);
        Object.defineProperty(query, "getContextUsage", { value: undefined });
        starts.push(query);
        void (async () => { for await (const turn of prompt as AsyncIterable<{ message: { content: unknown } }>) query.turns.push(turn.message.content); })();
        return query as never;
      },
    });
    return { starts, launched: spec.launch(launchOptions({ onOverflow, place })) };
  };
  const refusal = (launched: Promise<unknown>) => launched.then(() => null, (error: Error) => error.message);
  const datadog = (count: number, alwaysLoad: boolean): Status => ({ name: "claude.ai Datadog", status: "connected", tools: fixtureTools(count), config: { alwaysLoad } });

  // Each of these is well inside the window on what is known to be sent, its tool names (about
  // 21,000 for 3,000 tools). Their schemas are unknown, so none is taken to fit: always-load or
  // deferred, large or small, Sidekick is refused before its first turn, naming the servers.
  for (const [count, alwaysLoad] of [[3000, true], [3000, false], [500, false]] as const) {
    const sidekick = await launchWith([datadog(count, alwaysLoad), { name: "Vercel", status: "connected", tools: fixtureTools(88) }, { name: "Slack", status: "pending" }], "refuse");
    const message = await refusal(sidekick.launched);
    assert.equal(message, "Sidekick did not start. Claude Code did not report the size of its first request, so Mission Control could not check that it fits in Sonnet 5.5's context window of "
      + `${defaultWindowForModel("claude-sonnet-5-5").toLocaleString("en-US")} tokens: the tool definitions of its MCP servers besides Mission Control's, claude.ai Datadog (${count.toLocaleString("en-US")} tools), Vercel (88 tools) and Slack, cannot be sized without it. `
      + "Update Claude Code so it reports the size of its request, or under the Sidekick profile's MCP servers card, choose Pinned at launch and select only the servers it needs, then launch it again.");
    assert.doesNotMatch(message ?? "", /up to|might|would not fit/, "no guessed size is stated");
    assert.equal(sidekick.starts.length, 1, "never started into a refused turn");
  }

  // Copilot in the same place starts with Mission Control's tools only, and its notice says why.
  const copilot = await launchWith([datadog(500, false)], "mission-only", COPILOT_PLACE);
  const started = await copilot.launched;
  assert.equal(copilot.starts.length, 2);
  assert.equal(copilot.starts[1]!.options.strictMcpConfig, true);
  const event = await nextEvent(started.events, "context_notice");
  assert.ok(event.kind === "context_notice" && event.notice?.kind === "connectors_dropped");
  assert.match(event.notice.message, /^Copilot started with Mission Control's tools only\. Claude Code did not report the size of its request, .*claude\.ai Datadog \(500 tools\), cannot be sized without it\. Update Claude Code so it reports the size of its request, or under Residents → Copilot → MCP servers, choose Pinned at launch and select only the servers it needs, then restart Copilot\.$/);
  await started.stop();

  // Names alone already past the window: a plain "would not fit", as any measured overflow.
  const huge = await launchWith([datadog(3000, true), ...Array.from({ length: 60 }, (_, index) => ({ ...datadog(3000, false), name: "connector-" + index }))], "refuse");
  assert.match(await refusal(huge.launched) ?? "", /^Sidekick did not start: its first request would not fit in the context window \(about 1,[\d,]+ tokens against .*\)\. Its connectors' tool definitions take about [\d,]+ tokens: .* are the largest of 61\./);

  // Still connecting, it is unresolved even though it lists no tools yet.
  const connecting = await launchWith([{ name: "Figma", status: "pending", tools: [] }], "refuse");
  assert.match(await refusal(connecting.launched) ?? "", /^Sidekick did not start\. Claude Code did not report the size of its first request, .*servers besides Mission Control's, Figma, cannot be sized without it\./);

  // A server that listed no tools sends none, and one that failed to connect sends nothing: the
  // estimate decides on what it knows, and the start goes ahead.
  const quiet = await launchWith([{ name: "Empty", status: "connected", tools: [] }, { name: "Broken", status: "failed" }], "refuse");
  await (await quiet.launched).stop();
});

test("the opening message is part of the first request: one that takes it past the window is refused before it is sent", async () => {
  const window = defaultWindowForModel("claude-sonnet-5-5");
  // The start alone fits easily; the opening message held for it does not.
  const opening = "x".repeat(window * 3);
  const sidekick = harness({ native: ["Linear"], report: () => usage({ connectorTokens: { Linear: 30_000 } }) });
  await assert.rejects(sidekick.spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE }, { prompt: opening })),
    /^Error: Sidekick did not start: .*Its opening message is the largest part, about 1,000,000 tokens\. Shorten the opening message, then launch it again\.$/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sidekick.starts[0]!.turns, [], "the opening was held and never reached the request that would not fit");
  // Copilot is not restarted without connectors for it: they are not what does not fit.
  const copilot = harness({ native: ["Linear"], report: () => usage({ connectorTokens: { Linear: 30_000 } }) });
  await assert.rejects(copilot.spec.launch(launchOptions({ onOverflow: "mission-only", place: COPILOT_PLACE }, { prompt: opening })), /^Error: Copilot did not start/);
  assert.equal(copilot.starts.length, 1);
  // A resume sends no opening, so the same prompt is not counted there.
  const resumed = harness({ native: ["Linear"], report: () => usage({ connectorTokens: { Linear: 30_000 } }) });
  const handle = await resumed.spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE }, { prompt: opening, resume: "conversation-r" }));
  await handle.stop();
  // An ordinary opening still starts, and is sent once the check passes.
  const ordinary = harness({ native: ["Linear"], report: () => usage({ connectorTokens: { Linear: 30_000 } }) });
  const started = await ordinary.spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE }, { prompt: "Begin your standing task." }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ordinary.starts[0]!.turns, ["Begin your standing task."]);
  await started.stop();
});

test("an estimating harness refuses a resume whose answered conversation has no readable record, Copilot included", () => {
  const decide = (onOverflow: "refuse" | "mission-only", resumedUnreadable: boolean) => estimatedContextDecision({
    agent: "codex", preflight: { onOverflow, place: onOverflow === "refuse" ? SIDEKICK_PLACE : COPILOT_PLACE }, model: "gpt-6.1-terra",
    standingInstructions: "x".repeat(3_000), missionServer: "mission-control",
    residentMcp: { nativeSources: "all", names: ["Linear"], forStart: () => [], prepareStart: () => ({ entries: [], issue() {}, revoke() {} }), preview: () => [], privateDir: "/runs/r" } as never,
    resumedRequestTokens: null, resumedUnreadable,
  });
  assert.equal(decide("refuse", false).kind, "fits", "no answered turn: an empty conversation");
  const sidekick = decide("refuse", true);
  assert.equal(sidekick.kind, "refuse");
  assert.match(sidekick.kind === "refuse" ? sidekick.message : "", /^Sidekick did not start\. It resumes a conversation that has answered turns, .*End this run and launch it again to start a new conversation\.$/);
  assert.equal(decide("mission-only", true).kind, "refuse", "Mission Control's server alone would not settle the conversation's size");
});

test("an estimating harness counts the opening message too", () => {
  const window = defaultWindowForModel("gpt-6.1-terra");
  const decide = (openingPrompt: string | null) => estimatedContextDecision({
    agent: "codex", preflight: { onOverflow: "refuse", place: SIDEKICK_PLACE }, model: "gpt-6.1-terra",
    standingInstructions: "x".repeat(3_000), missionServer: "mission-control", residentMcp: null, openingPrompt,
  });
  assert.equal(decide("Begin your standing task.").kind, "fits");
  const refused = decide("x".repeat(window * 3));
  assert.equal(refused.kind, "refuse");
  assert.match(refused.kind === "refuse" ? refused.message : "", /Its opening message is the largest part.*Shorten the opening message, then launch it again\.$/);
});

test("a resume takes the conversation off its last request by the fixed part that request was sent with, not today's", () => {
  const window = defaultWindowForModel("gpt-6.1-terra");
  // Today's start is about 800,000 before any conversation; the last request was 500,000 of which
  // only 10,000 was fixed, so about 490,000 is conversation and today's request is about 1,290,000.
  const standing = "x".repeat((800_000 - 8_000) * 3);
  const decide = (resumedFixedTokens: number | null) => estimatedContextDecision({
    agent: "codex", preflight: { onOverflow: "refuse", place: SIDEKICK_PLACE }, model: "gpt-6.1-terra",
    standingInstructions: standing, missionServer: null, residentMcp: null,
    resumedRequestTokens: 500_000, resumedFixedTokens,
  });
  const refused = decide(10_000);
  assert.equal(refused.kind, "refuse");
  assert.match(refused.kind === "refuse" ? refused.message : "", /about 1,290,000 tokens against .*'s limit of 1,000,000/);
  assert.equal(window, 1_000_000);
  // A start that recorded no fixed part, from before it was kept, takes nothing off: today's
  // 800,000 must not erase a 490,000-token conversation. The whole request counts, and is refused.
  const legacy = decide(null);
  assert.equal(legacy.kind, "refuse");
  assert.match(legacy.kind === "refuse" ? legacy.message : "", /about 1,300,000 tokens against /);
  // The fit the decision reports says what it counted before any conversation, to be recorded for the next resume.
  const fits = estimatedContextDecision({
    agent: "codex", preflight: { onOverflow: "refuse", place: SIDEKICK_PLACE }, model: "gpt-6.1-terra",
    standingInstructions: "x".repeat(3_000), missionServer: "mission-control", residentMcp: null,
  });
  assert.deepEqual(fits, { kind: "fits", fixedTokens: 8_000 + 1_000 + 100 });
});

test("a breakdown read that fails once is read again before the estimate stands in", async () => {
  let reads = 0;
  const { spec, starts } = harness({
    native: ["Linear"],
    report: () => (reads += 1) === 1 ? null : usage({ connectorTokens: { Linear: 30_000 } }),
  });
  const handle = await spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE }));
  assert.equal(reads, 2, "read again after the failure");
  assert.equal(starts.length, 1);
  const event = await nextEvent(handle.events, "context_notice");
  assert.ok(event.kind === "context_notice");
  assert.equal(event.notice, null, "measured, and fits");
  await handle.stop();
});

test("a breakdown read that never answers is given up after its deadline, and the estimate decides", async () => {
  const starts: ScriptedQuery[] = [];
  const spec = claudeSdkSpec({
    executable: async () => "/fake/claude",
    residentAuthOutcomeMs: 50,
    contextPreflightSettleMs: 50,
    contextUsageReadMs: 30,
    env: () => ({ PATH: "/usr/bin" }),
    query: async ({ prompt, options }) => {
      const query = new ScriptedQuery(options as never, () => null, () => [{ name: "mission-control", status: "connected" }, { name: "Linear", status: "connected" }]);
      // A live CLI that stopped answering this control: the read never settles.
      query.getContextUsage = () => new Promise<never>(() => {});
      starts.push(query);
      void (async () => { for await (const turn of prompt as AsyncIterable<{ message: { content: unknown } }>) query.turns.push(turn.message.content); })();
      return query as never;
    },
  });
  const began = Date.now();
  // The read never settles and the driver's deadline timer is unref'd: a referenced timer keeps
  // the test process alive until the deadline path has decided.
  const alive = setInterval(() => {}, 1_000);
  try {
    await assert.rejects(spec.launch(launchOptions({ onOverflow: "refuse", place: SIDEKICK_PLACE })),
      /^Error: Sidekick did not start\. Claude Code did not report the size of its first request, .*Linear, cannot be sized without it\./);
  } finally {
    clearInterval(alive);
  }
  assert.ok(Date.now() - began < 5_000, "the start was not held by the unanswered read");
  assert.equal(starts.length, 1);
});

test("a turn Claude Code closes on blocking_limit with only its errors list is still a refused turn, explained", async () => {
  const { spec, starts } = harness({ native: ["Linear"], report: () => usage({ connectorTokens: { Linear: 30_000 } }) });
  const handle = await spec.launch(launchOptions(undefined, { prompt: "go" }));
  const events: SdkEvent[] = [];
  void (async () => { for await (const event of handle.events) events.push(event); })();
  starts[0]!.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "blocking_limit", errors: ["Prompt is too long"], session_id: "conversation", uuid: "refused" });
  await new Promise((resolve) => setImmediate(resolve));
  const done = events.find((event) => event.kind === "turn_done");
  assert.ok(done?.kind === "turn_done" && done.failure?.kind === "context_overflow", JSON.stringify(done));
  assert.match(done.failure.message, /^This turn stopped: /);
  await handle.stop();
});

test("a start being replaced does not end the session when its stale process exits before the replacement is attached", async () => {
  const starts: ScriptedQuery[] = [];
  const spec = claudeSdkSpec({
    executable: async () => "/fake/claude",
    residentAuthOutcomeMs: 50,
    contextPreflightSettleMs: 200,
    env: () => ({ PATH: "/usr/bin" }),
    query: async ({ prompt, options }) => {
      const index = starts.length;
      // The stale start's process exits while its replacement is still starting.
      if (index === 1) {
        starts[0]!.end();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const query = new ScriptedQuery(options as never, () => index === 0 ? usage({ connectorTokens: LARGE }) : usage(), () => nativeStatuses(options as never, Object.keys(LARGE)));
      starts.push(query);
      void (async () => { for await (const turn of prompt as AsyncIterable<{ message: { content: unknown } }>) query.turns.push(turn.message.content); })();
      return query as never;
    },
  });
  const handle = await spec.launch(launchOptions({ onOverflow: "mission-only", place: COPILOT_PLACE }, { prompt: "Begin your standing task." }));
  assert.equal(starts.length, 2);
  const events: SdkEvent[] = [];
  void (async () => { for await (const event of handle.events) events.push(event); })();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(!events.some((event) => event.kind === "exited"), JSON.stringify(events.map((event) => event.kind)));
  assert.deepEqual(starts[1]!.turns, ["Begin your standing task."], "the replacement carries the opening");
  await handle.stop();
});

test("a resume refused for its size whose conversation also could not be read says both, and how to move on", () => {
  const fit: ContextFit = {
    source: "estimate", model: "gpt-6.1-terra", window: 1_000_000, fixedTokens: 1_100_000, conversationTokens: 0,
    connectors: [{ name: "Linear", tokens: 1_090_000 }], instructionsTokens: 1_000, pendingConnectors: [], conversationUnread: true,
    harness: { name: "Codex", alwaysLoad: false },
  };
  const outcome = preflightOutcome(fit, { onOverflow: "mission-only", place: COPILOT_PLACE, canDropConnectors: true });
  assert.equal(outcome.kind, "refuse", "dropping connectors would not settle a conversation of unknown size");
  assert.match(outcome.kind === "refuse" ? outcome.message : "", /^Copilot did not start: its first request would not fit in the context window .* Its conversation's size is unknown too, since the harness's transcript of it could not be found or read, so a smaller request alone will not let it resume: end this run and restart Copilot to start a new conversation\.$/);
  // A harness without alwaysLoad is never told to turn it off.
  assert.doesNotMatch(outcome.kind === "refuse" ? outcome.message : "", /alwaysLoad/);
});

test("a bare refusal never puts an earlier measurement that fit on the refused request", () => {
  const start: ContextFit = {
    source: "harness", model: "claude-sonnet-5-5", window: 1_000_000, fixedTokens: 37_000, conversationTokens: 0,
    connectors: [{ name: "Linear", tokens: 30_000 }], instructionsTokens: 1_000, pendingConnectors: [],
  };
  const message = turnOverflowMessage({ fit: start, figures: null, model: "claude-sonnet-5-5" });
  assert.match(message, /^This turn stopped: it is larger than Sonnet 5\.5's context window\. Compact the conversation or start a new one\./);
  assert.doesNotMatch(message, /37,000|Linear/, "the start's size and connectors are not this request's");
  // A measurement past the window is this request's, and still names what is large.
  const refused = turnOverflowMessage({ fit: { ...start, fixedTokens: 1_100_000, connectors: [{ name: "Linear", tokens: 1_090_000 }] }, figures: null, model: "claude-sonnet-5-5" });
  assert.match(refused, /Linear is the largest/);
});

test("a refusal that ends while an earlier one is being measured is measured once that settles, and a stale result is never kept for later refusals", async () => {
  // The second read reports a different breakdown, so the notice shows which read produced it.
  const { spec, starts, release, reading, read } = heldMeasurement({ Notion: 1_200_000 });
  const handle = await spec.launch(launchOptions(undefined, { prompt: "go" }));
  const query = starts[0]!;
  const events: SdkEvent[] = [];
  void (async () => { for await (const event of handle.events) events.push(event); })();
  const refuse = (uuid: string) => query.emit({ type: "result", subtype: "success", is_error: true, terminal_reason: "prompt_too_long", session_id: "conversation", result: "Prompt is too long", uuid });
  refuse("first");
  await reading;
  // A second refusal while the first is still being measured: the first result is stale.
  refuse("second");
  await settled();
  release();
  await read;
  await settled();
  const notices = events.filter((event) => event.kind === "context_notice");
  assert.equal(notices.length, 1, "the second refusal was measured after the first settled, and posted once");
  const posted = notices[0]!.kind === "context_notice" ? notices[0]!.notice?.message ?? "" : "";
  assert.match(posted, /Notion is the largest/, "the second read's breakdown: the first read was stale and dropped");
  assert.doesNotMatch(posted, /Datadog/);
  await handle.stop();

  // A stale result is not kept either: after a turn that fits, a bare refusal is not explained
  // with the measurement the earlier refusal's read took.
  const second = heldMeasurement();
  const other = await second.spec.launch(launchOptions(undefined, { prompt: "go" }));
  const q2 = second.starts[0]!;
  const seen: SdkEvent[] = [];
  void (async () => { for await (const event of other.events) seen.push(event); })();
  q2.emit({ type: "result", subtype: "success", is_error: true, terminal_reason: "prompt_too_long", session_id: "conversation", result: "Prompt is too long", uuid: "a" });
  await second.reading;
  q2.emit({ type: "result", subtype: "success", is_error: false, session_id: "conversation", result: "Done.", uuid: "b" });
  await settled();
  second.release();
  await second.read;
  await settled();
  q2.emit({ type: "result", subtype: "success", is_error: true, terminal_reason: "prompt_too_long", session_id: "conversation", result: "Prompt is too long", uuid: "c" });
  await settled();
  const last = seen.filter((event) => event.kind === "turn_done").at(-1);
  assert.ok(last?.kind === "turn_done" && last.failure?.kind === "context_overflow");
  assert.doesNotMatch(last.failure.message, /Datadog/, "the stale read's breakdown was not kept for this refusal");
  await other.stop();
});

test("a turn that fits clears the figures an earlier refusal spelled out, so a later bare refusal never repeats them", async () => {
  const { spec, starts } = harness({ native: ["Linear"], report: () => null });
  const handle = await spec.launch(launchOptions(undefined, { prompt: "go" }));
  const query = starts[0]!;
  const events: SdkEvent[] = [];
  void (async () => { for await (const event of handle.events) events.push(event); })();
  const long = "Prompt is too long · the request is ~1080117 tokens (limit 1000000) but this conversation is only ~273 tokens";
  query.emit({ type: "result", subtype: "success", is_error: true, terminal_reason: "prompt_too_long", session_id: "conversation", result: long, uuid: "a" });
  query.emit({ type: "result", subtype: "success", is_error: false, session_id: "conversation", result: "Done.", uuid: "b" });
  query.emit({ type: "result", subtype: "success", is_error: true, terminal_reason: "prompt_too_long", session_id: "conversation", result: "Prompt is too long", uuid: "c" });
  await settled();
  const done = events.filter((event) => event.kind === "turn_done");
  assert.equal(done.length, 3);
  assert.match(done[0]!.kind === "turn_done" ? done[0]!.failure?.message ?? "" : "", /1,080,117 tokens/);
  const third = done[2]!;
  assert.ok(third.kind === "turn_done" && third.failure?.kind === "context_overflow", "the bare refusal is still an overflow");
  assert.doesNotMatch(third.failure.message, /1,080,117/, "the earlier request's figures are not this one's");
  await handle.stop();
});

test("context wording in a provider's error is never taken for account usage exhaustion, whatever else it says", () => {
  assert.equal(isUsageExhaustion("This model's maximum context length is 200000 tokens; daily limit reached"), false);
  assert.equal(isUsageExhaustion("You've hit your weekly limit"), true, "usage wording alone still is");
});

test("a re-read queued behind a refusal never runs once a later turn has ended cleanly", async () => {
  const { spec, starts, release, reading, read } = heldMeasurement({ Notion: 1_200_000 });
  const handle = await spec.launch(launchOptions(undefined, { prompt: "go" }));
  const query = starts[0]!;
  const events: SdkEvent[] = [];
  void (async () => { for await (const event of handle.events) events.push(event); })();
  const refuse = (uuid: string) => query.emit({ type: "result", subtype: "success", is_error: true, terminal_reason: "prompt_too_long", session_id: "conversation", result: "Prompt is too long", uuid });
  refuse("first");
  await reading;
  // A second refusal queues a re-read; then a turn fits before the first read comes back.
  refuse("second");
  query.emit({ type: "result", subtype: "success", is_error: false, session_id: "conversation", result: "Done.", uuid: "fits" });
  await settled();
  release();
  await read;
  await settled();
  assert.deepEqual(events.filter((event) => event.kind === "context_notice"), [], "no Did not fit for a session whose latest turn fit");
  await handle.stop();
});
