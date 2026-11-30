import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  claudeAuthProblem,
  claudeAuthStatusProblem,
  CLAUDE_CREDENTIAL_REMEDY,
  CLAUDE_AUTH_STATUS_TIMEOUT_MS,
  CLAUDE_LOGIN_REMEDY,
  isClaudeAuthFailureText,
  readClaudeAuthProblem,
} from "../src/server/harness/claude/auth-diagnosis.ts";
import { claudeSdkSpec } from "../src/server/harness/claude/sdk.ts";
import type { ClaudeSdkDeps } from "../src/server/harness/claude/sdk-types.ts";
import type { ResidentMcpLaunch, SdkLaunchOptions } from "../src/server/harness/types.ts";
import { tempDir } from "./temp-root.mjs";

// A resident whose Claude Code login has expired never initializes far enough to report its MCP
// servers, so the MCP check used to blame whichever server it looked for first. The launch must
// report the login and how to sign in again instead, and keep the MCP reason when the login is
// fine.

const root = tempDir("mission-claude-auth-diagnosis-");
after(() => rmSync(root, { recursive: true, force: true }));

const EXPIRED_TEXT =
  "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs";

function resident(names: string[]): ResidentMcpLaunch {
  const built = () => names.map((name) => ({ name, options: {}, shape: "stdio" as const, command: "s", args: [], env: {} }));
  return {
    nativeSources: "pinned",
    names,
    privateDir: join(root, `private-${Math.random().toString(36).slice(2)}`),
    forStart: built,
    prepareStart: () => ({ entries: built(), issue: () => {}, revoke: () => {} }),
    preview: built,
  } as ResidentMcpLaunch;
}

function sdkOptions(over: Partial<SdkLaunchOptions> = {}): SdkLaunchOptions {
  return {
    cwd: "/wt", stateHome: "/tmp/state", prompt: "go", model: null, effort: null, permissionMode: null,
    mcp: { serverName: "mission-control", command: "/usr/bin/node", args: ["/mcp.mjs"], env: { MISSION_PORT: "1" } },
    extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "", resume: null,
    residentMcp: resident(["linear"]),
    ...over,
  };
}

/**
 * A scripted query: yields `frames`, then stays open until `return()`. Its server status is
 * answered after the frames have been read, the order a real failing start produces them in.
 */
function scriptedQuery(
  frames: Array<Record<string, unknown>>,
  statuses: Array<{ name: string; status: string }>,
  thrown: Error | null = null,
) {
  let release: () => void = () => {};
  const closed = new Promise<void>((resolve) => { release = resolve; });
  const queue = [...frames];
  return {
    [Symbol.asyncIterator]() {
      return {
        next: async () => {
          const frame = queue.shift();
          if (frame) return { value: frame, done: false as const };
          if (thrown) throw thrown;
          await closed;
          return { value: undefined, done: true as const };
        },
      };
    },
    async return() { release(); return { value: undefined, done: true as const }; },
    async interrupt() { return undefined; },
    async setPermissionMode() {},
    async applyFlagSettings() {},
    async setModel() {},
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() { return {} as never; },
    async mcpServerStatus() {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return statuses;
    },
  };
}

function spec(query: ReturnType<typeof scriptedQuery>, authProblem?: ClaudeSdkDeps["authProblem"], order: string[] = []) {
  return claudeSdkSpec({
    executable: async () => "/fake/claude",
    residentAuthOutcomeMs: 50,
    env: () => ({ PATH: "/usr/bin", CLAUDE_CONFIG_DIR: "/fake/config" }),
    query: async () => {
      order.push("query");
      return {
        ...query,
        mcpServerStatus: async () => { order.push("mcp"); return query.mcpServerStatus(); },
      } as never;
    },
    ...(authProblem ? { authProblem: async (...args: Parameters<NonNullable<ClaudeSdkDeps["authProblem"]>>) => { order.push("auth"); return authProblem(...args); } } : {}),
  });
}

const EXPIRED_STATUS = "Claude Code's login reached its time limit at 2026-11-29T00:00:00.000Z and cannot be renewed";
const EXPIRED_REFUSAL = new RegExp(
  `^Error: this resident's Claude Code session cannot authenticate to Claude: Claude Code's login reached its time limit at 2026-11-29T00:00:00\\.000Z and cannot be renewed\\. ${escape(CLAUDE_LOGIN_REMEDY)}$`,
);

const authFailedAssistant = {
  type: "assistant", session_id: "s-1", parent_tool_use_id: null, error: "authentication_failed",
  message: { content: [{ type: "text", text: EXPIRED_TEXT }] },
};
const authFailedFrames = [
  { type: "system", subtype: "init", session_id: "s-1", model: "claude-opus-5-5" },
  authFailedAssistant,
  { type: "result", subtype: "success", session_id: "s-1", is_error: true, terminal_reason: "api_error", result: EXPIRED_TEXT },
];

test("a resident whose stream reports an expired login is refused with the login error, not an MCP one", async () => {
  // The issue's shape: the unauthenticated process reported none of the resident's servers.
  const launch = spec(scriptedQuery(authFailedFrames, [])).launch(sdkOptions());
  await assert.rejects(launch, (error: Error) => {
    assert.equal(
      error.message,
      `this resident's Claude Code session cannot authenticate to Claude: ${EXPIRED_TEXT}`,
    );
    assert.doesNotMatch(error.message, /MCP server/);
    return true;
  });
});

test("an assistant authentication_failed frame alone names the login, ahead of servers still pending", async () => {
  // No `result` follows, and the servers never settle: the old check would have waited out its
  // 60 second window and then blamed `linear`. The login is read before each server reading.
  const started = Date.now();
  const pending = [{ name: "mission-control", status: "connected" }, { name: "linear", status: "pending" }];
  await assert.rejects(spec(scriptedQuery([authFailedAssistant], pending)).launch(sdkOptions()), (error: Error) => {
    assert.equal(error.message, `this resident's Claude Code session cannot authenticate to Claude: ${EXPIRED_TEXT}`);
    return true;
  });
  assert.ok(Date.now() - started < 5_000, "refused on the first reading, not at the MCP deadline");
});

test("an authentication error thrown by the query stream names the login, not an MCP server", async () => {
  // The SDK can end the stream by throwing - a CLI that exited on its login - with no frame at all.
  const thrown = new Error("Claude Code process exited with code 1: Failed to authenticate. OAuth token has expired");
  await assert.rejects(spec(scriptedQuery([], [], thrown)).launch(sdkOptions()), (error: Error) => {
    assert.equal(
      error.message,
      `this resident's Claude Code session cannot authenticate to Claude: Claude Code process exited with code 1: Failed to authenticate. OAuth token has expired. ${CLAUDE_CREDENTIAL_REMEDY}`,
    );
    assert.doesNotMatch(error.message, /MCP server/);
    return true;
  });
  // A stream that throws for any other reason keeps the MCP check's own reason.
  await assert.rejects(
    spec(scriptedQuery([], [], new Error("Claude Code process exited with code 1"))).launch(sdkOptions()),
    /^Error: this resident's Claude Code session did not configure its MCP server linear$/,
  );
});

test("a resident whose API key is rejected is not told to sign in to claude.ai", async () => {
  // A resident on ANTHROPIC_API_KEY: `claude auth status` has no login lifetime to judge, and
  // the process reports the rejected key itself, with no servers.
  const frames = [{
    type: "assistant", session_id: "s-key", parent_tool_use_id: null, error: "authentication_failed",
    message: { content: [{ type: "text", text: "Invalid API key · Fix external API key" }] },
  }];
  await assert.rejects(spec(scriptedQuery(frames, []), async () => null).launch(sdkOptions()), (error: Error) => {
    assert.equal(
      error.message,
      `this resident's Claude Code session cannot authenticate to Claude: Invalid API key · Fix external API key. ${CLAUDE_CREDENTIAL_REMEDY}`,
    );
    assert.doesNotMatch(error.message, /setup-token|CLAUDE_CODE_OAUTH_TOKEN|MCP server/);
    return true;
  });
});

test("a stream auth failure that carries a credential is redacted and bounded before it reaches the operator", async () => {
  const providerKey = `sk-ant-api03-${"k".repeat(40)}`;
  const bearer = "opaque-bearer-fixture-value-123";
  const text = `Failed to authenticate. API Error: 401 Authorization: Bearer ${bearer} rejected key ${providerKey} ${"provider detail ".repeat(60)}`;
  const frames = [{
    type: "assistant", session_id: "s-secret", parent_tool_use_id: null, error: "authentication_failed",
    message: { content: [{ type: "text", text }] },
  }];
  await assert.rejects(spec(scriptedQuery(frames, [])).launch(sdkOptions()), (error: Error) => {
    assert.doesNotMatch(error.message, new RegExp(`${providerKey}|${bearer}`), "no credential reaches the refusal");
    assert.match(error.message, /Bearer \[redacted\] rejected key \[redacted\]/);
    const prefix = "this resident's Claude Code session cannot authenticate to Claude: ";
    assert.ok(error.message.startsWith(prefix));
    const detail = error.message.slice(prefix.length, error.message.length - `. ${CLAUDE_CREDENTIAL_REMEDY}`.length);
    assert.ok(text.length > 1_000, "the source text is far over the bound");
    assert.ok(detail.length <= 400, `the reported detail is ${detail.length} characters, over the 400 bound`);
    assert.ok(detail.endsWith("…"), "a truncated detail says it was cut");
    assert.ok(error.message.endsWith(CLAUDE_CREDENTIAL_REMEDY), "the remedy survives the truncation");
    return true;
  });
});

test("an error result alone is enough to name the login", async () => {
  const frames = [{ type: "result", subtype: "success", session_id: "s-2", is_error: true, terminal_reason: "api_error", result: "Not logged in · Please run /login" }];
  const missingMission = [{ name: "linear", status: "connected" }];
  await assert.rejects(
    spec(scriptedQuery(frames, missingMission)).launch(sdkOptions()),
    new RegExp(`^Error: this resident's Claude Code session cannot authenticate to Claude: Not logged in · Please run /login\\. ${escape(CLAUDE_CREDENTIAL_REMEDY)}$`),
  );
});

test("`claude auth status` refuses an expired login on launch and resume before the process or its MCP check starts", async () => {
  for (const over of [{}, { prompt: undefined, resume: "s-3" }] satisfies Array<Partial<SdkLaunchOptions>>) {
    const asked: Array<{ executable: string; env: Record<string, string | undefined>; cwd?: string }> = [];
    const order: string[] = [];
    const authProblem: ClaudeSdkDeps["authProblem"] = async (executable, env, cwd) => {
      asked.push({ executable, env, cwd });
      return EXPIRED_STATUS;
    };
    await assert.rejects(spec(scriptedQuery([], []), authProblem, order).launch(sdkOptions(over)), EXPIRED_REFUSAL);
    assert.deepEqual(order, ["auth"], "no Claude process and no MCP reading after the login is refused");
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.executable, "/fake/claude");
    assert.equal(asked[0]!.env.CLAUDE_CONFIG_DIR, "/fake/config", "the session's own environment selects the login");
    assert.equal(asked[0]!.cwd, "/wt");
  }
});

test("a working login is checked first, and the MCP check then runs and keeps its own reason", async () => {
  const authProblem: ClaudeSdkDeps["authProblem"] = async () => null;
  const order: string[] = [];
  await assert.rejects(
    spec(scriptedQuery([], [{ name: "mission-control", status: "connected" }]), authProblem, order).launch(sdkOptions()),
    /^Error: this resident's Claude Code session did not configure its MCP server linear$/,
  );
  assert.deepEqual(order, ["auth", "query", "mcp"]);
  // A status that cannot be read is no verdict: the MCP check still decides.
  await assert.rejects(
    spec(scriptedQuery([], [{ name: "mission-control", status: "connected" }, { name: "linear", status: "failed" }]), async () => { throw new Error("spawn failed"); }).launch(sdkOptions()),
    /^Error: this resident's Claude Code session could not connect to its MCP server linear$/,
  );
  const healthyOrder: string[] = [];
  const healthy = await spec(
    scriptedQuery([], [{ name: "mission-control", status: "connected" }, { name: "linear", status: "connected" }]),
    authProblem,
    healthyOrder,
  ).launch(sdkOptions());
  await healthy.stop();
  assert.deepEqual(healthyOrder, ["auth", "query", "mcp"]);
  // A session that is not a resident has no MCP set to confirm and is not preflighted.
  const plainOrder: string[] = [];
  const plain = await spec(scriptedQuery([], []), authProblem, plainOrder).launch(sdkOptions({ residentMcp: undefined }));
  await plain.stop();
  assert.deepEqual(plainOrder, ["query"]);
});

type Frame = Record<string, unknown>;
const HEALTHY = [{ name: "mission-control", status: "connected" }, { name: "linear", status: "connected" }];

/** A query a test feeds frame by frame, as a live Claude process would produce them. */
class ControlledQuery {
  private queue: Frame[] = [];
  private waiting: { resolve: (result: IteratorResult<Frame>) => void; reject: (error: Error) => void } | null = null;
  private failure: Error | null = null;
  done = false;
  emit(frame: Frame) {
    const waiter = this.waiting;
    if (waiter) { this.waiting = null; waiter.resolve({ value: frame, done: false }); } else this.queue.push(frame);
  }
  end() {
    this.done = true;
    const waiter = this.waiting;
    if (waiter) { this.waiting = null; waiter.resolve({ value: undefined as never, done: true }); }
  }
  /** The SDK ending the stream by throwing, as it does when the CLI process exits. */
  fail(error: Error) {
    this.failure = error;
    const waiter = this.waiting;
    if (waiter) { this.waiting = null; waiter.reject(error); }
  }
  [Symbol.asyncIterator]() {
    return {
      next: async (): Promise<IteratorResult<Frame>> => {
        const next = this.queue.shift();
        if (next) return { value: next, done: false };
        if (this.failure) throw this.failure;
        if (this.done) return { value: undefined as never, done: true };
        return new Promise((resolve, reject) => { this.waiting = { resolve, reject }; });
      },
    };
  }
  async return() { this.end(); return { value: undefined, done: true as const }; }
  async interrupt() { return undefined; }
  async setPermissionMode() {}
  async applyFlagSettings() {}
  async setModel() {}
  async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() { return {} as never; }
  constructor(private readonly statuses: Array<{ name: string; status: string }> = HEALTHY) {}
  async mcpServerStatus() {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return this.statuses;
  }
}

test("the relaunch after a lost login is refused with the login error before a replacement starts", async () => {
  const starts: ControlledQuery[] = [];
  let login: string | null = null;
  const order: string[] = [];
  const driver = claudeSdkSpec({
    executable: async () => "/fake/claude",
    residentAuthOutcomeMs: 50,
    env: () => ({ PATH: "/usr/bin" }),
    authFailureTurnGraceMs: 20,
    authRecoveryDrainMs: 20,
    authProblem: async () => { order.push("auth"); return login; },
    query: async ({ prompt }) => {
      order.push("query");
      const query = new ControlledQuery();
      starts.push(query);
      void (async () => { for await (const _turn of prompt) { /* accepted */ } query.end(); })();
      return query as never;
    },
  });
  const handle = await driver.launch(sdkOptions());
  assert.deepEqual(order, ["auth", "query"], "the first start's login was fine");
  const until = async (stop: (event: { kind: string }) => boolean) => {
    for await (const event of handle.events) if (stop(event as never)) break;
  };
  starts[0]!.emit({ type: "system", subtype: "init", session_id: "relaunch-conversation", model: "claude-opus-5-5" });
  await until((event) => event.kind === "bound");
  // The login expires mid-session; the turn fails, and the next send relaunches the process.
  login = EXPIRED_STATUS;
  starts[0]!.emit({ ...authFailedAssistant, session_id: "relaunch-conversation" });
  starts[0]!.emit({ type: "result", subtype: "success", session_id: "relaunch-conversation", is_error: true, terminal_reason: "api_error", result: EXPIRED_TEXT, uuid: "auth-failure" });
  await until((event) => event.kind === "turn_done");
  await assert.rejects(handle.sendIfIdle({ text: "continue" }), EXPIRED_REFUSAL);
  assert.equal(starts.length, 1, "no replacement process was started without a usable login");
  assert.deepEqual(order, ["auth", "query", "auth"]);
  await handle.stop();
});

test("`claude auth status` readings: signed out, expired, current and unreadable", () => {
  const now = Date.parse("2026-11-30T12:00:00.000Z");
  assert.equal(claudeAuthStatusProblem(JSON.stringify({ loggedIn: false }), now), "Claude Code is not signed in");
  assert.equal(
    claudeAuthStatusProblem(JSON.stringify({ loggedIn: true, loginExpiresAt: "2026-11-29T13:29:29.216Z" }), now),
    "Claude Code's login reached its time limit at 2026-11-29T13:29:29.216Z and cannot be renewed",
  );
  assert.equal(
    claudeAuthStatusProblem(JSON.stringify({ loggedIn: true, loginExpiresAt: "2026-11-30T12:00:00.000Z" }), now),
    "Claude Code's login reached its time limit at 2026-11-30T12:00:00.000Z and cannot be renewed",
    "a login whose limit is exactly now is already expired",
  );
  assert.equal(claudeAuthStatusProblem(JSON.stringify({ loggedIn: true, loginExpiresAt: "2026-11-30T12:00:00.001Z" }), now), null);
  assert.equal(claudeAuthStatusProblem(JSON.stringify({ loggedIn: true, loginExpiresAt: "2026-12-21T13:29:29.216Z" }), now), null);
  // What `claude auth status` reports for a token or key in the environment: no login lifetime.
  assert.equal(claudeAuthStatusProblem(JSON.stringify({ loggedIn: true, authMethod: "oauth_token", loginExpiresAt: null }), now), null);
  assert.equal(claudeAuthStatusProblem(JSON.stringify({ loggedIn: true, authMethod: "oauth_token" }), now), null);
  assert.equal(claudeAuthStatusProblem("not json", now), null);
  assert.equal(claudeAuthStatusProblem(JSON.stringify({ loggedIn: true, loginExpiresAt: "soon" }), now), null);
});

test("the refusal adds the remedy only when Claude Code's own text lacks it", () => {
  // `claude auth status` judged the claude.ai login itself, so signing in again is the fix.
  assert.equal(claudeAuthProblem("Claude Code is not signed in", "login-status"), `cannot authenticate to Claude: Claude Code is not signed in. ${CLAUDE_LOGIN_REMEDY}`);
  // The process's own text does not say which credential failed, so the advice covers each.
  assert.equal(claudeAuthProblem("Not logged in.", "session-output"), `cannot authenticate to Claude: Not logged in. ${CLAUDE_CREDENTIAL_REMEDY}`);
  assert.equal(claudeAuthProblem("Invalid API key", "session-output"), `cannot authenticate to Claude: Invalid API key. ${CLAUDE_CREDENTIAL_REMEDY}`);
  // Claude Code's own remedy is never repeated, whichever the source.
  assert.equal(claudeAuthProblem(EXPIRED_TEXT, "session-output"), `cannot authenticate to Claude: ${EXPIRED_TEXT}`);
  assert.equal(claudeAuthProblem(EXPIRED_TEXT, "login-status"), `cannot authenticate to Claude: ${EXPIRED_TEXT}`);
  assert.equal(isClaudeAuthFailureText(EXPIRED_TEXT), true);
  assert.equal(isClaudeAuthFailureText("API Error: 401 {\"type\":\"authentication_error\"}"), true);
  assert.equal(isClaudeAuthFailureText("could not connect to its MCP server linear"), false);
});

test("the default reader runs `claude auth status --json` under the given environment, even on a non-zero exit, without waiting on stdin", async () => {
  const fake = join(root, "fake-claude.sh");
  writeFileSync(
    fake,
    [
      "#!/bin/sh",
      'if [ "$1 $2 $3" != "auth status --json" ]; then echo "unexpected args: $*" >&2; exit 2; fi',
      // Reads its input to the end first, as a wrapper might: the reader closes stdin, so this returns.
      "cat > /dev/null",
      'if [ "$FAKE_LOGIN" = "expired" ]; then echo \'{"loggedIn":true,"loginExpiresAt":"2020-01-01T00:00:00.000Z"}\'; exit 0; fi',
      "echo '{\"loggedIn\":false}'",
      "exit 1",
      "",
    ].join("\n"),
  );
  chmodSync(fake, 0o755);
  const base = { PATH: process.env.PATH };
  assert.equal(
    await readClaudeAuthProblem(fake, { ...base, FAKE_LOGIN: "expired" }),
    "Claude Code's login reached its time limit at 2020-01-01T00:00:00.000Z and cannot be renewed",
  );
  const started = Date.now();
  assert.equal(await readClaudeAuthProblem(fake, base), "Claude Code is not signed in");
  assert.ok(Date.now() - started < 4_000, "answered at once, not at the 5 second bound");
  assert.equal(await readClaudeAuthProblem(join(root, "missing-claude"), base), null);
});

test("a replacement process that reports its own auth failure is refused with the login error, not an MCP one", async () => {
  // `claude auth status` sees nothing wrong - unreadable, or the login lapsed after it ran - but
  // the replacement process cannot authenticate and reports none of its servers.
  const starts: ControlledQuery[] = [];
  const driver = claudeSdkSpec({
    executable: async () => "/fake/claude",
    env: () => ({ PATH: "/usr/bin" }),
    authFailureTurnGraceMs: 20,
    authRecoveryDrainMs: 20,
    residentAuthOutcomeMs: 5_000,
    authProblem: async () => null,
    query: async ({ prompt }) => {
      const replacement = starts.length > 0;
      const query = new ControlledQuery(replacement ? [] : HEALTHY);
      // The replacement reports no servers first; its auth failure frame lands only afterwards.
      if (replacement) setTimeout(() => query.emit({ ...authFailedAssistant, session_id: "relaunch-conversation" }), 150);
      starts.push(query);
      void (async () => { for await (const _turn of prompt) { /* accepted */ } query.end(); })();
      return query as never;
    },
  });
  const handle = await driver.launch(sdkOptions());
  const exits: string[] = [];
  const until = async (stop: (event: { kind: string; reason?: string }) => boolean) => {
    for await (const event of handle.events) {
      if (event.kind === "exited") exits.push((event as { reason: string }).reason);
      if (stop(event as never)) break;
    }
  };
  starts[0]!.emit({ type: "system", subtype: "init", session_id: "relaunch-conversation", model: "claude-opus-5-5" });
  await until((event) => event.kind === "bound");
  starts[0]!.emit({ ...authFailedAssistant, session_id: "relaunch-conversation" });
  starts[0]!.emit({ type: "result", subtype: "success", session_id: "relaunch-conversation", is_error: true, terminal_reason: "api_error", result: EXPIRED_TEXT, uuid: "auth-failure" });
  await until((event) => event.kind === "turn_done");
  const refusal = `this resident's Claude Code session cannot authenticate to Claude: ${EXPIRED_TEXT}`;
  await assert.rejects(handle.sendIfIdle({ text: "continue" }), (error: Error) => {
    assert.equal(error.message, refusal);
    assert.doesNotMatch(error.message, /MCP server/);
    return true;
  });
  assert.equal(starts.length, 2, "the replacement was started and checked");
  assert.equal(starts[1]!.done, true, "the refused replacement was closed");
  // The session ends with the refusal itself, not a generic reason from the closed stream.
  await until((event) => event.kind === "exited");
  assert.deepEqual(exits, [refusal]);
});

/** A resident launch whose process the test drives, with a real wait for its start outcome. */
function lateSpec(query: ControlledQuery, outcomeMs = 5_000) {
  return claudeSdkSpec({
    executable: async () => "/fake/claude",
    env: () => ({ PATH: "/usr/bin" }),
    residentAuthOutcomeMs: outcomeMs,
    authProblem: async () => null,
    query: async () => query as never,
  });
}

test("an auth failure frame that lands after the servers were read still names the login, on launch", async () => {
  // The process reports none of its servers at 20 ms and only then its auth failure, at 150 ms.
  const query = new ControlledQuery([]);
  setTimeout(() => query.emit(authFailedAssistant), 150);
  const started = Date.now();
  await assert.rejects(lateSpec(query).launch(sdkOptions()), (error: Error) => {
    assert.equal(error.message, `this resident's Claude Code session cannot authenticate to Claude: ${EXPIRED_TEXT}`);
    return true;
  });
  assert.ok(Date.now() - started < 2_000, "the refusal waited for the frame, not for the whole bound");
  assert.equal(query.done, true, "the refused process was closed");
});

test("a resumed process that exits on its login after the servers were read names the login", async () => {
  // A resume sends no prompt, so the only word the process gives is its stream ending.
  const query = new ControlledQuery([]);
  setTimeout(() => query.fail(new Error("Claude Code process exited with code 1: Failed to authenticate. OAuth token has expired")), 150);
  await assert.rejects(
    lateSpec(query).launch(sdkOptions({ prompt: undefined, resume: "s-late" })),
    new RegExp(`^Error: this resident's Claude Code session cannot authenticate to Claude: Claude Code process exited with code 1: Failed to authenticate\\. OAuth token has expired\\. ${escape(CLAUDE_CREDENTIAL_REMEDY)}$`),
  );
});

test("a refusal waits for the start outcome only as long as it must", async () => {
  // A process that answers healthily proves its login: the server reason stands, without the wait.
  const answering = new ControlledQuery([{ name: "mission-control", status: "connected" }]);
  setTimeout(() => answering.emit({ type: "assistant", session_id: "s-ok", parent_tool_use_id: null, message: { content: [{ type: "text", text: "working" }] } }), 50);
  let started = Date.now();
  await assert.rejects(lateSpec(answering).launch(sdkOptions()), /^Error: this resident's Claude Code session did not configure its MCP server linear$/);
  assert.ok(Date.now() - started < 2_000, "a healthy answer ends the wait");
  // A process that says nothing at all is refused for its server once the bound has passed.
  const silent = new ControlledQuery([{ name: "mission-control", status: "connected" }]);
  started = Date.now();
  await assert.rejects(lateSpec(silent, 300).launch(sdkOptions()), /^Error: this resident's Claude Code session did not configure its MCP server linear$/);
  const waited = Date.now() - started;
  assert.ok(waited >= 300 && waited < 2_000, `waited ${waited} ms, the bound and no more`);
});

test("a `claude auth status` that hangs is abandoned at its bound, and the start goes on to its MCP check", async () => {
  // A wrapper or build that never answers: the reader must give up, not hold the resident's start.
  const stalled = join(root, "stalled-claude.sh");
  writeFileSync(stalled, ["#!/bin/sh", "exec sleep 30", ""].join("\n"));
  chmodSync(stalled, 0o755);
  let started = Date.now();
  assert.equal(await readClaudeAuthProblem(stalled, { PATH: process.env.PATH }, undefined, 300), null, "no answer is no verdict");
  const waited = Date.now() - started;
  assert.ok(waited >= 250 && waited < 3_000, `the reader returned after ${waited} ms, not at its bound`);
  assert.equal(CLAUDE_AUTH_STATUS_TIMEOUT_MS, 5_000, "production waits at most five seconds");

  // Wired as the driver's preflight, the stalled status lets the start through to the MCP check.
  const order: string[] = [];
  started = Date.now();
  const handle = await spec(
    scriptedQuery([], [{ name: "mission-control", status: "connected" }, { name: "linear", status: "connected" }]),
    (_executable, env, cwd) => readClaudeAuthProblem(stalled, env, cwd, 300),
    order,
  ).launch(sdkOptions());
  await handle.stop();
  assert.deepEqual(order, ["auth", "query", "mcp"], "the start went on past the stalled status to its MCP check");
  assert.ok(Date.now() - started < 3_000, "the stalled status held the start only for its bound");
});

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
