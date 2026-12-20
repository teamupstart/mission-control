import assert from "node:assert/strict";
import test from "node:test";

import { claudeSdkSpec } from "../src/server/harness/claude/sdk.ts";
import type {
  ClaudeSdkDeps,
  ClaudeSdkMessage,
  ClaudeSdkRemoteControlResponse,
  ClaudeSdkUserMessage,
} from "../src/server/harness/claude/sdk-types.ts";
import type { SdkEvent, SdkLaunchOptions } from "../src/server/harness/types.ts";
import { REMOTE_CONTROL_SDK_MISSING, REMOTE_CONTROL_TIMEOUT_MESSAGE } from "../src/shared/remote-control.ts";

// Remote Control on the Claude Agent SDK driver (`ClaudeSdkSession.setRemoteControl`), driven on
// scripted queries with no `claude` binary and no claude.ai account. What is at stake: the operator
// turns it on once and it must survive every new query of the session (D5), a refused reattach
// must fall back to a new link and say so once (D16), and the private link must never reach a log.

type RemoteCall = { enabled: boolean; name?: string; opts?: { reattachSessionId?: string; keepSessionOnExit?: boolean } };
type RemoteAnswer = (call: RemoteCall, index: number) => Promise<ClaudeSdkRemoteControlResponse>;

/** A hand-driven query with `enableRemoteControl`, which records each call and answers by script. */
class RemoteQuery {
  readonly remoteCalls: RemoteCall[] = [];
  readonly turns: ClaudeSdkUserMessage[] = [];
  private queue: ClaudeSdkMessage[] = [];
  private waiting: ((value: IteratorResult<ClaudeSdkMessage>) => void) | null = null;
  private done = false;
  enableRemoteControl?: (enabled: boolean, name?: string, opts?: RemoteCall["opts"]) => Promise<ClaudeSdkRemoteControlResponse>;

  constructor(answer: RemoteAnswer | null) {
    if (answer) {
      this.enableRemoteControl = async (enabled, name, opts) => {
        const call = { enabled, ...(name === undefined ? {} : { name }), ...(opts ? { opts } : {}) };
        this.remoteCalls.push(call);
        return answer(call, this.remoteCalls.length - 1);
      };
    }
  }

  emit(message: ClaudeSdkMessage): void {
    const waiter = this.waiting;
    if (waiter) { this.waiting = null; waiter({ value: message, done: false }); } else this.queue.push(message);
  }

  end(): void {
    this.done = true;
    const waiter = this.waiting;
    if (waiter) { this.waiting = null; waiter({ value: undefined as never, done: true }); }
  }

  [Symbol.asyncIterator](): AsyncIterator<ClaudeSdkMessage> {
    return {
      next: async () => {
        const next = this.queue.shift();
        if (next) return { value: next, done: false };
        if (this.done) return { value: undefined as never, done: true };
        return new Promise((resolve) => { this.waiting = resolve; });
      },
    };
  }

  async return(): Promise<IteratorResult<ClaudeSdkMessage, void>> { this.end(); return { value: undefined, done: true }; }
  async interrupt() { return undefined; }
  async setPermissionMode() {}
  async applyFlagSettings() {}
  async setModel() {}
  async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() { return { rate_limits_available: false, rate_limits: null }; }
}

const LINK = (n: number) => `https://claude.ai/code/session_fixture_${n}`;

/** The CLI's answer when it opened remote session `cse_<n>`. */
const opened = (n: number): ClaudeSdkRemoteControlResponse => ({
  session_url: LINK(n),
  bridge_session_id: `cse_${n}`,
  keeps_session_on_exit: true,
  connect_url: "wss://ignored",
  environment_id: "env_ignored",
  bridge_epoch: 1,
});

/** A spec whose every query answers Remote Control through `answer`; `starts` grows per query. */
function harness(answer: RemoteAnswer | null, over: Partial<ClaudeSdkDeps> = {}) {
  const starts: RemoteQuery[] = [];
  const deps: ClaudeSdkDeps = {
    executable: async () => "/fake/bin/claude",
    env: () => ({ PATH: "/usr/bin" }),
    query: async ({ prompt }) => {
      const query = new RemoteQuery(answer);
      starts.push(query);
      void (async () => {
        for await (const turn of prompt) query.turns.push(turn);
        query.end();
      })();
      return query as never;
    },
    ...over,
  };
  return { spec: claudeSdkSpec(deps), starts };
}

function launchOptions(over: Partial<SdkLaunchOptions> = {}): SdkLaunchOptions {
  return {
    cwd: "/wt/remote", stateHome: "/tmp/mission-sdk-state", prompt: "do the thing", model: null, effort: null,
    permissionMode: null, mcp: { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} },
    extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "", resume: null, ...over,
  } as SdkLaunchOptions;
}

/** Every `remote_control` event until `until` matches one. */
async function remoteEvents(events: AsyncIterable<SdkEvent>, until: (event: SdkEvent & { kind: "remote_control" }) => boolean) {
  const seen: Array<SdkEvent & { kind: "remote_control" }> = [];
  for await (const event of events) {
    if (event.kind !== "remote_control") continue;
    seen.push(event);
    if (until(event)) return seen;
  }
  return seen;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Capture every console line written while `run` runs, so a test can prove the link never reached one. */
async function captureConsole<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const level of ["log", "warn", "error", "info"] as const) {
    console[level] = (...args: unknown[]) => { lines.push(args.map((arg) => (arg instanceof Error ? arg.stack ?? arg.message : typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ")); };
  }
  try {
    return { result: await run(), lines };
  } finally {
    Object.assign(console, saved);
  }
}

test("enable asks the live query to keep its remote session, reports connecting then on with the link, and disable turns it off", async () => {
  const { spec, starts } = harness(async (call) => (call.enabled ? opened(1) : {}));
  const handle = await spec.launch(launchOptions());
  const { result, lines } = await captureConsole(() => handle.setRemoteControl!(true, "Nova · Fix login"));
  assert.deepEqual(result, { state: "on", url: LINK(1), bridgeId: "cse_1" });
  assert.deepEqual(starts[0]!.remoteCalls, [{ enabled: true, name: "Nova · Fix login", opts: { keepSessionOnExit: true } }]);
  const events = await remoteEvents(handle.events, (event) => event.state === "on");
  assert.deepEqual(events.map((event) => event.state), ["connecting", "on"]);
  assert.equal(events[1]!.url, LINK(1));
  assert.equal(events[1]!.bridgeId, "cse_1");
  assert.equal(events[1]!.moved, undefined);
  assert.ok(lines.some((line) => line.includes("Remote Control on")), "the change is logged");
  assert.ok(lines.every((line) => !line.includes("claude.ai/code")), `the link never reaches a log: ${lines.join(" | ")}`);

  assert.deepEqual(await handle.setRemoteControl!(false, "Nova · Fix login"), { state: "off" });
  assert.deepEqual(starts[0]!.remoteCalls.at(-1), { enabled: false });
  assert.deepEqual((await remoteEvents(handle.events, (event) => event.state === "off")).map((event) => event.state), ["off"]);

  // A disable forgets the remote session: the next enable makes a new link, never a reattach.
  await handle.setRemoteControl!(true, "Nova · Fix login");
  assert.deepEqual(starts[0]!.remoteCalls.at(-1)?.opts, { keepSessionOnExit: true });
  await handle.stop();
});

test("a relaunch seeded with the stored remote session reattaches it on its first query, with no confirmation", async () => {
  const { spec, starts } = harness(async (call) => (call.opts?.reattachSessionId === "cse_7" ? opened(7) : opened(99)));
  const handle = await spec.launch(launchOptions({ prompt: "", resume: "conv-1", remoteControl: { wanted: true, bridgeId: "cse_7", name: "Nova · Fix login" } }));
  const events = await remoteEvents(handle.events, (event) => event.state === "on");
  assert.deepEqual(starts[0]!.remoteCalls, [{ enabled: true, name: "Nova · Fix login", opts: { keepSessionOnExit: true, reattachSessionId: "cse_7" } }]);
  assert.equal(events.at(-1)!.url, LINK(7));
  assert.equal(events.at(-1)!.moved, undefined, "the same remote session came back");
  await handle.stop();
});

test("a relaunch with no stored name still sends the reattach options in their own argument", async () => {
  const { spec, starts } = harness(async (call) => (call.opts?.reattachSessionId === "cse_8" ? opened(8) : opened(99)));
  const handle = await spec.launch(launchOptions({ prompt: "", resume: "conv-1", remoteControl: { wanted: true, bridgeId: "cse_8" } }));
  const events = await remoteEvents(handle.events, (event) => event.state === "on");
  assert.equal(events.at(-1)!.url, LINK(8), "the stored remote session was reattached, not replaced");
  // No name, and the options in the third argument: a shifted call would read them as the name.
  assert.deepEqual(starts[0]!.remoteCalls, [{ enabled: true, opts: { keepSessionOnExit: true, reattachSessionId: "cse_8" } }]);
  await handle.stop();
});

test("a refused reattach starts a new remote session, stores its id and link, and says moved exactly once", async () => {
  const { spec, starts } = harness(async (call) => {
    if (call.opts?.reattachSessionId) throw new Error("Remote session cse_7 is no longer available");
    return opened(8);
  });
  const handle = await spec.launch(launchOptions({ prompt: "", resume: "conv-1", remoteControl: { wanted: true, bridgeId: "cse_7", name: "Nova" } }));
  const events = await remoteEvents(handle.events, (event) => event.state === "on" || event.state === "error");
  assert.deepEqual(starts[0]!.remoteCalls.map((call) => call.opts), [
    { keepSessionOnExit: true, reattachSessionId: "cse_7" },
    { keepSessionOnExit: true },
  ]);
  assert.deepEqual(events.map((event) => event.state), ["connecting", "on"]);
  assert.equal(events[1]!.moved, true);
  assert.equal(events[1]!.bridgeId, "cse_8");
  assert.equal(events[1]!.url, LINK(8));
  await handle.stop();
});

test("every new query of the same session reattaches: authentication recovery re-enables on the replacement process", async () => {
  const { spec, starts } = harness(async (call) => (call.enabled ? opened(3) : {}));
  const handle = await spec.launch(launchOptions());
  starts[0]!.emit({ type: "system", subtype: "init", session_id: "agent-rc", model: "claude-opus-5" });
  await handle.setRemoteControl!(true, "Nova");
  // A lost login ends the turn; the next send replaces the process and resumes the conversation.
  starts[0]!.emit({ type: "assistant", session_id: "agent-rc", error: "authentication_failed", message: { role: "assistant", content: [] } });
  starts[0]!.emit({ type: "result", subtype: "error_during_execution", session_id: "agent-rc", errors: ["Not logged in"] });
  for await (const event of handle.events) if (event.kind === "turn_done") break;
  await handle.sendIfIdle({ text: "continue" });
  for (let i = 0; i < 20 && (starts[1]?.remoteCalls.length ?? 0) === 0; i++) await settle();
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1]!.remoteCalls, [{ enabled: true, name: "Nova", opts: { keepSessionOnExit: true, reattachSessionId: "cse_3" } }]);
  await handle.stop();
});

test("an SDK without enableRemoteControl is refused in plain words and draws no state", async () => {
  const { spec } = harness(null);
  const handle = await spec.launch(launchOptions());
  await assert.rejects(handle.setRemoteControl!(true, "Nova"), { message: REMOTE_CONTROL_SDK_MISSING });
  // A relaunch that wanted it says so on the card rather than pretending it is on.
  const { spec: relaunched } = harness(null);
  const resumed = await relaunched.launch(launchOptions({ prompt: "", resume: "c", remoteControl: { wanted: true, bridgeId: "cse_1" } }));
  const events = await remoteEvents(resumed.events, (event) => event.state === "error");
  assert.deepEqual(events.map((event) => [event.state, event.error]), [["error", REMOTE_CONTROL_SDK_MISSING]]);
  await handle.stop();
  await resumed.stop();
});

test("an enable that does not answer in time is an error with the timeout sentence, and never falls back to a new link", async () => {
  const { spec, starts } = harness(() => new Promise(() => {}), { remoteControlTimeoutMs: 30 });
  const handle = await spec.launch(launchOptions({ prompt: "", resume: "c", remoteControl: { wanted: true, bridgeId: "cse_4" } }));
  const events = await remoteEvents(handle.events, (event) => event.state === "error");
  assert.equal(events.at(-1)!.error, REMOTE_CONTROL_TIMEOUT_MESSAGE);
  assert.equal(starts[0]!.remoteCalls.length, 1, "a slow reattach is not a refused one");
  await assert.rejects(handle.setRemoteControl!(true, "Nova"), { message: REMOTE_CONTROL_TIMEOUT_MESSAGE });
  await handle.stop();
});

test("the CLI's refusal reaches the error state verbatim and is never retried on its own", async () => {
  const refusal = "Remote Control is not enabled for your organization. Ask an admin to turn it on in claude.ai settings.";
  const { spec, starts } = harness(async () => { throw new Error(refusal); });
  const handle = await spec.launch(launchOptions());
  await assert.rejects(handle.setRemoteControl!(true, "Nova"), { message: refusal });
  const events = await remoteEvents(handle.events, (event) => event.state === "error");
  assert.deepEqual(events.map((event) => [event.state, event.error ?? null]), [["connecting", null], ["error", refusal]]);
  assert.equal(starts[0]!.remoteCalls.length, 1);
  await handle.stop();
});

test("the bridge's own frames move the state while it is wanted, and a remote disable reads as off", async () => {
  const { spec, starts } = harness(async () => opened(5));
  const handle = await spec.launch(launchOptions());
  await handle.setRemoteControl!(true, "Nova");
  await remoteEvents(handle.events, (event) => event.state === "on");
  const query = starts[0]!;
  query.emit({ type: "system", subtype: "bridge_state", state: "reconnecting", session_id: "s" });
  query.emit({ type: "system", subtype: "bridge_state", state: "connected", session_id: "s" });
  query.emit({ type: "system", subtype: "bridge_state", state: "failed", detail: "The bridge lost its credentials", session_id: "s" });
  query.emit({ type: "system", subtype: "worker_shutting_down", reason: "remote_control_disabled", session_id: "s" });
  const events = await remoteEvents(handle.events, (event) => event.state === "off");
  assert.deepEqual(events.map((event) => [event.state, event.url ?? event.error ?? null]), [
    ["connecting", null],
    ["on", LINK(5)],
    ["error", "The bridge lost its credentials"],
    ["off", null],
  ]);
  await handle.stop();
});

test("an operator disable that lands while a reattach is in flight wins", async () => {
  let release: (value: ClaudeSdkRemoteControlResponse) => void = () => {};
  const { spec, starts } = harness((call) => (call.enabled ? new Promise((resolve) => { release = resolve; }) : Promise.resolve({})));
  const handle = await spec.launch(launchOptions({ prompt: "", resume: "c", remoteControl: { wanted: true, bridgeId: "cse_2" } }));
  for (let i = 0; i < 20 && starts[0]!.remoteCalls.length === 0; i++) await settle();
  await handle.setRemoteControl!(false, "Nova");
  release(opened(2));
  for (let i = 0; i < 5; i++) await settle();
  await handle.stop();
  // Every event through the late answer and the stop, so a trailing `on` cannot hide after `off`.
  const events = await remoteEvents(handle.events, () => false);
  assert.deepEqual(events.map((event) => event.state), ["connecting", "off"], "the late answer is dropped");
});

test("an enable the CLI answers after it timed out is closed, never left open unseen", async () => {
  let release: (value: ClaudeSdkRemoteControlResponse) => void = () => {};
  const { spec, starts } = harness((call) => (call.enabled ? new Promise((resolve) => { release = resolve; }) : Promise.resolve({})), { remoteControlTimeoutMs: 30 });
  const handle = await spec.launch(launchOptions());
  await assert.rejects(handle.setRemoteControl!(true, "Nova"), { message: REMOTE_CONTROL_TIMEOUT_MESSAGE });
  release(opened(8));
  for (let i = 0; i < 20 && starts[0]!.remoteCalls.length < 2; i++) await settle();
  assert.deepEqual(starts[0]!.remoteCalls.map((call) => call.enabled), [true, false], "the late remote session is turned off");
  await handle.stop();
  const events = await remoteEvents(handle.events, () => false);
  assert.ok(events.every((event) => event.state !== "on"), "the operator was told it failed, and it never reads as on");
});

test("a re-enable that answers after it timed out is adopted while it is still wanted", async () => {
  let release: (value: ClaudeSdkRemoteControlResponse) => void = () => {};
  const { spec, starts } = harness((call) => (call.enabled ? new Promise((resolve) => { release = resolve; }) : Promise.resolve({})), { remoteControlTimeoutMs: 30 });
  const handle = await spec.launch(launchOptions({ prompt: "", resume: "c", remoteControl: { wanted: true, bridgeId: "cse_9" } }));
  const failed = await remoteEvents(handle.events, (event) => event.state === "error");
  assert.equal(failed.at(-1)!.error, REMOTE_CONTROL_TIMEOUT_MESSAGE);
  release(opened(9));
  const adopted = await remoteEvents(handle.events, (event) => event.state === "on");
  assert.deepEqual([adopted.at(-1)!.bridgeId, adopted.at(-1)!.url], ["cse_9", LINK(9)]);
  assert.deepEqual(starts[0]!.remoteCalls.map((call) => call.enabled), [true], "nothing turns the wanted session off");
  assert.equal(adopted.at(-1)!.moved, undefined, "the same remote session came back");
  await handle.stop();
});

test("a re-enable that answers after its remote session moved to a resident's replacement run leaves it open", async () => {
  let release: (value: ClaudeSdkRemoteControlResponse) => void = () => {};
  const { spec, starts } = harness((call) => (call.enabled ? new Promise((resolve) => { release = resolve; }) : Promise.resolve({})), { remoteControlTimeoutMs: 30 });
  const handle = await spec.launch(launchOptions({ prompt: "", resume: "c", remoteControl: { wanted: true, bridgeId: "cse_12" } }));
  await remoteEvents(handle.events, (event) => event.state === "error");
  // The replacement reattached cse_12, so this session lets go of it (Phase 6).
  handle.releaseRemoteControl!("cse_12");
  release(opened(12));
  for (let i = 0; i < 20; i++) await settle();
  assert.deepEqual(starts[0]!.remoteCalls.map((call) => call.enabled), [true], "the replacement's remote session is never closed from here");
  await handle.stop();
});

test("a released session still closes a late remote session that was never handed over", async () => {
  let release: (value: ClaudeSdkRemoteControlResponse) => void = () => {};
  const { spec, starts } = harness((call) => (call.enabled ? new Promise((resolve) => { release = resolve; }) : Promise.resolve({})), { remoteControlTimeoutMs: 30 });
  const handle = await spec.launch(launchOptions({ prompt: "", resume: "c", remoteControl: { wanted: true, bridgeId: "cse_13" } }));
  await remoteEvents(handle.events, (event) => event.state === "error");
  handle.releaseRemoteControl!("cse_13");
  // The CLI answered on a different remote session, which nobody took over: it is closed.
  release(opened(14));
  for (let i = 0; i < 20 && starts[0]!.remoteCalls.length < 2; i++) await settle();
  assert.deepEqual(starts[0]!.remoteCalls.map((call) => call.enabled), [true, false]);
  await handle.stop();
});

test("a fallback after a refused reattach that answers after it timed out is adopted as moved (D16)", async () => {
  let release: (value: ClaudeSdkRemoteControlResponse) => void = () => {};
  const { spec, starts } = harness((call) => {
    if (call.opts?.reattachSessionId) return Promise.reject(new Error("Remote session cse_10 cannot be reattached"));
    return new Promise((resolve) => { release = resolve; });
  }, { remoteControlTimeoutMs: 30 });
  const handle = await spec.launch(launchOptions({ prompt: "", resume: "c", remoteControl: { wanted: true, bridgeId: "cse_10" } }));
  const failed = await remoteEvents(handle.events, (event) => event.state === "error");
  assert.equal(failed.at(-1)!.error, REMOTE_CONTROL_TIMEOUT_MESSAGE);
  assert.equal(starts[0]!.remoteCalls.length, 2, "the reattach was refused and the fallback sent");
  release(opened(11));
  const adopted = await remoteEvents(handle.events, (event) => event.state === "on");
  assert.deepEqual([adopted.at(-1)!.bridgeId, adopted.at(-1)!.moved], ["cse_11", true]);
  await handle.stop();
});

test("a disable the CLI does not accept keeps Remote Control wanted, and the next disable asks the CLI again", async () => {
  let failDisable = true;
  const { spec, starts } = harness(async (call) => {
    if (call.enabled) return opened(6);
    if (failDisable) throw new Error("The bridge did not answer");
    return {};
  });
  const handle = await spec.launch(launchOptions());
  await handle.setRemoteControl!(true, "Nova");
  await assert.rejects(handle.setRemoteControl!(false, "Nova"), { message: "The bridge did not answer" });
  // Turn off again: the CLI is asked, not skipped, and only its answer reads as off.
  failDisable = false;
  assert.deepEqual(await handle.setRemoteControl!(false, "Nova"), { state: "off" });
  assert.deepEqual(starts[0]!.remoteCalls.map((call) => call.enabled), [true, false, false]);
  // The refused disable changed no state: the session read on until the CLI accepted the off.
  const events = await remoteEvents(handle.events, (event) => event.state === "off");
  assert.deepEqual(events.map((event) => event.state), ["connecting", "on", "off"]);
  await handle.stop();
});

test("a refused enable is not wanted: the next query does not turn it on without the operator", async () => {
  let refuse = true;
  const { spec, starts } = harness(async (call) => {
    if (call.enabled && refuse) throw new Error("Remote Control is not available right now");
    return call.enabled ? opened(7) : {};
  });
  const handle = await spec.launch(launchOptions());
  starts[0]!.emit({ type: "system", subtype: "init", session_id: "agent-rc", model: "claude-opus-5" });
  await assert.rejects(handle.setRemoteControl!(true, "Nova"), { message: "Remote Control is not available right now" });
  refuse = false;
  // A lost login replaces the process; the replacement must not re-enable what the CLI refused.
  starts[0]!.emit({ type: "assistant", session_id: "agent-rc", error: "authentication_failed", message: { role: "assistant", content: [] } });
  starts[0]!.emit({ type: "result", subtype: "error_during_execution", session_id: "agent-rc", errors: ["Not logged in"] });
  for await (const event of handle.events) if (event.kind === "turn_done") break;
  await handle.sendIfIdle({ text: "continue" });
  for (let i = 0; i < 20 && starts.length < 2; i++) await settle();
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1]!.remoteCalls, [], "nothing re-enabled on the replacement query");
  await handle.stop();
});

test("a disable that arrives while another is still unanswered asks the CLI itself, never reading the cleared state as off", async () => {
  let failFirst: (error: Error) => void = () => {};
  let disables = 0;
  const { spec, starts } = harness((call) => {
    if (call.enabled) return Promise.resolve(opened(12));
    disables += 1;
    return disables === 1 ? new Promise((_, reject) => { failFirst = reject; }) : Promise.resolve({});
  });
  const handle = await spec.launch(launchOptions());
  await handle.setRemoteControl!(true, "Nova");
  // The operator's off is still waiting on the CLI when the session ends.
  const operatorOff = handle.setRemoteControl!(false, "Nova");
  for (let i = 0; i < 5; i++) await settle();
  assert.deepEqual(await handle.setRemoteControl!(false, "Nova"), { state: "off" });
  assert.deepEqual(starts[0]!.remoteCalls.map((call) => call.enabled), [true, false, false], "the second off was sent, not assumed");
  failFirst(new Error("The bridge did not answer"));
  await assert.rejects(operatorOff, { message: "The bridge did not answer" });
  // The refusal leaves the next off asking the CLI again.
  assert.deepEqual(await handle.setRemoteControl!(false, "Nova"), { state: "off" });
  assert.equal(starts[0]!.remoteCalls.length, 4);
  await handle.stop();
});
