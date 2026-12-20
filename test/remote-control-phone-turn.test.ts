import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import * as db from "../src/server/db.ts";
import { claudeSdkSpec } from "../src/server/harness/claude/sdk.ts";
import { RemoteTurnTracker } from "../src/server/harness/claude/remote-turn.ts";
import { toMessage } from "../src/server/harness/claude/transcript.ts";
import type { ClaudeSdkDeps, ClaudeSdkMessage, ClaudeSdkUserMessage } from "../src/server/harness/claude/sdk-types.ts";
import type { SdkEvent, SdkLaunchOptions, SdkSessionHandle } from "../src/server/harness/types.ts";
import { operatorTurn, type TranscriptMessage } from "../src/shared/types.ts";
import { REMOTE_CONTROL_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { remoteTurnTag } from "../src/shared/remote-control.ts";
import { tempDir } from "./temp-root.mjs";

// A prompt the operator types on the phone or claude.ai/code into a Remote Control session
// (docs/plans/remote-control-sdk-sessions, Phase 4; plan section 4, "the one rule"): told apart
// from Mission Control's own frames, paired with its text, tagged in the transcript, and counted
// as the operator's own steering by Goal and Foreman. Scripted frames and rows only: no `claude`
// binary, no claude.ai account, no model tokens.

type RemoteTurnEvent = Extract<SdkEvent, { kind: "remote_turn" }>;

const PHONE_ROW = (uuid: string, text: string, platform = "android") => ({
  parentUuid: null, isSidechain: false, promptId: `prompt-${uuid}`, type: "user", uuid,
  timestamp: "2026-12-19T20:54:34.986Z", origin: { kind: "human" }, promptSource: "sdk",
  queueSkipSlashCommands: true, turnOrigin: "human", turnPromptId: `prompt-${uuid}`, clientPlatform: platform,
  turnAttributionKey: uuid, userType: "external", entrypoint: "sdk-ts", message: { role: "user", content: [{ type: "text", text }] },
});

const HOST_ROW = (uuid: string, text: string) => ({
  parentUuid: null, isSidechain: false, promptId: `prompt-${uuid}`, type: "user", uuid,
  timestamp: "2026-12-19T20:51:55.000Z", turnOrigin: "sdk", rowSource: "local", turnAttributionKey: uuid,
  message: { role: "user", content: text },
});

const lifecycle = (commandUuid: string, state: string): ClaudeSdkMessage =>
  ({ type: "command_lifecycle", command_uuid: commandUuid, state, uuid: `frame-${state}-${commandUuid}`, session_id: "conv-phone" });

// ---- the transcript row ---------------------------------------------------------------------

test("a phone prompt's row reads as the operator's Remote Control turn, with its device; the host's own row does not", () => {
  const phone = toMessage(PHONE_ROW("cmd-1", "Reply with pong"));
  assert.equal(phone?.origin, "remote");
  assert.equal(phone?.clientPlatform, "android");
  assert.equal(phone?.text, "Reply with pong");
  assert.ok(phone && operatorTurn(phone), "a phone prompt is the operator's own steering");
  assert.equal(remoteTurnTag(phone?.clientPlatform), "via Remote Control (Android)");
  assert.equal(remoteTurnTag("ios"), "via Remote Control (iOS)");
  assert.equal(remoteTurnTag(undefined), "via Remote Control");
  // Only the lookup's own names: an inherited key reads as the platform's own word, capitalized.
  assert.equal(remoteTurnTag("__proto__"), "via Remote Control (__proto__)");
  assert.equal(remoteTurnTag("constructor"), "via Remote Control (Constructor)");

  // Mission Control's own sends carry a `turnAttributionKey` too: that alone says nothing.
  const host = toMessage(HOST_ROW("cmd-2", "do the thing"));
  assert.equal(host?.origin, undefined);
  assert.equal(host?.clientPlatform, undefined);
});

test("a phone prompt taken into a running turn as a queued command is kept and tagged, never dropped as a peer's", () => {
  const queued = toMessage({
    type: "attachment", uuid: "queued-1", isSidechain: false, timestamp: "2026-12-19T20:55:00.000Z", clientPlatform: "android",
    attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, prompt: "also check the tests" },
  });
  assert.equal(queued?.origin, "remote");
  assert.equal(queued?.text, "also check the tests");
  // A peer agent's queued message is still not the operator's.
  assert.equal(toMessage({
    type: "attachment", uuid: "queued-2", isSidechain: false, timestamp: "2026-12-19T20:55:00.000Z",
    attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "peer", name: "other" }, prompt: "hello" },
  }), null);
});

// ---- the readers that count the operator ------------------------------------------------------

test("Goal and Foreman readers count a Remote Control turn as the operator's own words", async () => {
  const { answeredReply } = await import("../src/server/goal/prompt.ts");
  const { recentOperatorMessages } = await import("../src/server/foreman/intent-draft.ts");
  const { verifierTranscript } = await import("../src/server/foreman/verifier-transcript.ts");
  const remote: TranscriptMessage = { id: "r1", role: "user", text: "ship it after the tests pass", tools: [], ts: 1, origin: "remote", clientPlatform: "android" };
  const reply: TranscriptMessage = { id: "a1", role: "assistant", text: "Shipping after the tests.", tools: [], ts: 2 };
  const foreman: TranscriptMessage = { id: "f1", role: "user", text: "stop and summarise", tools: [], ts: 3, origin: "foreman" };
  assert.equal(operatorTurn(remote), true);
  assert.equal(operatorTurn(foreman), false);
  assert.equal(operatorTurn({ ...remote, originUnresolved: true }), false);
  // Goal pairs an instruction with the agent message it answered: the phone instruction counts.
  assert.equal(answeredReply({ messages: [reply, remote] } as never, "ship it after the tests pass")?.text, "Shipping after the tests.",
    "Goal reads the phone instruction as the operator answering the agent");
  assert.equal(answeredReply({ messages: [reply, { ...remote, origin: "foreman" }] } as never, "ship it after the tests pass")?.unavailable,
    "outside the window", "a machine turn with the same words is not the operator's");
  assert.deepEqual(recentOperatorMessages([remote, reply, foreman]), ["ship it after the tests pass"], "Foreman's intent draft reads the phone instruction");
  const verifier = verifierTranscript([remote, reply, foreman]).text;
  assert.ok(verifier.includes("ship it after the tests pass"), "Foreman's verifier keeps the phone instruction as the operator's");
});

// ---- the tracker ----------------------------------------------------------------------------

function tracker(transcript: string | null) {
  const events: RemoteTurnEvent[] = [];
  let clock = 1_000;
  const remote = new RemoteTurnTracker({ emit: (event) => events.push(event), transcriptPath: () => transcript, now: () => clock++, confirmDelaysMs: [0, 5] });
  return { remote, events };
}

const settleConfirm = () => new Promise((resolve) => setTimeout(resolve, 30));
// Read through a call, so an assertion on one read does not narrow the next.
const remoteTurnOf = (handle: SdkSessionHandle) => handle.currentRemoteTurn ?? null;

test("own ids are ignored; an unknown command starts a remote turn, pairs the hook text, and ends confirmed by its row", async () => {
  const dir = tempDir("remote-turn-");
  const file = join(dir, "conv.jsonl");
  const { remote, events } = tracker(file);
  remote.noteSent("ours-1");
  assert.equal(remote.observe(lifecycle("ours-1", "queued")), false);
  assert.equal(remote.observe(lifecycle("ours-1", "started")), false);
  assert.equal(events.length, 0, "Mission Control's own frame is never a remote turn");

  assert.equal(remote.observe(lifecycle("cmd-1", "queued")), false);
  assert.equal(remote.observe(lifecycle("cmd-1", "started")), true);
  assert.deepEqual(remote.current, { commandUuid: "cmd-1", promptId: null, text: null, clientPlatform: null, startedAt: 1_000 });
  remote.promptSubmitted({ prompt: "Reply with pong", prompt_id: "prompt-cmd-1" });
  assert.equal(remote.current?.text, "Reply with pong");
  // A second hook in the same turn (the host steering) does not replace the phone's words.
  remote.promptSubmitted({ prompt: "dashboard steer", prompt_id: "other" });
  assert.equal(remote.current?.text, "Reply with pong");

  writeFileSync(file, `${JSON.stringify(HOST_ROW("ours-1", "do the thing"))}\n${JSON.stringify(PHONE_ROW("cmd-1", "Reply with pong"))}\n`);
  remote.end();
  assert.equal(remote.current, null, "the result ends it at once");
  await settleConfirm();
  assert.deepEqual(events.map((event) => [event.text, event.endedAt !== undefined]), [[null, false], ["Reply with pong", false], ["Reply with pong", true]]);
  const last = events.at(-1);
  assert.deepEqual({ clientPlatform: last?.clientPlatform, promptId: last?.promptId }, { clientPlatform: "android", promptId: "prompt-cmd-1" });
});

test("the row's text wins for the ending while the running turn kept the hook's text", async () => {
  const dir = tempDir("remote-turn-");
  const file = join(dir, "conv.jsonl");
  const { remote, events } = tracker(file);
  remote.observe(lifecycle("cmd-2", "started"));
  remote.promptSubmitted({ prompt: "hook words", prompt_id: "p-2" });
  assert.equal(remote.current?.text, "hook words");
  writeFileSync(file, `${JSON.stringify(PHONE_ROW("cmd-2", "row words", "ios"))}\n`);
  remote.end();
  await settleConfirm();
  assert.deepEqual(events.filter((event) => event.endedAt === undefined).map((event) => event.text), [null, "hook words"]);
  const ended = events.at(-1)!;
  assert.equal(ended.text, "row words");
  assert.equal(ended.clientPlatform, "ios");
});

test("with no prompt hook the row still confirms the turn; with no row the ending still comes, with the hook's text", async () => {
  const dir = tempDir("remote-turn-");
  const file = join(dir, "conv.jsonl");
  writeFileSync(file, `${JSON.stringify(PHONE_ROW("cmd-3", "no hook here"))}\n`);
  const confirmed = tracker(file);
  confirmed.remote.observe(lifecycle("cmd-3", "started"));
  assert.equal(confirmed.remote.current?.text, null, "the text stays unknown while the turn runs");
  confirmed.remote.end();
  await settleConfirm();
  assert.equal(confirmed.events.at(-1)?.text, "no hook here");
  assert.equal(confirmed.events.at(-1)?.clientPlatform, "android");

  const missing = tracker(join(dir, "absent.jsonl"));
  missing.remote.observe(lifecycle("cmd-4", "started"));
  missing.remote.promptSubmitted({ prompt: "only the hook saw this", prompt_id: "p-4" });
  missing.remote.end();
  await settleConfirm();
  const ended = missing.events.at(-1)!;
  assert.ok(ended.endedAt !== undefined, "the ending is never withheld waiting for a row");
  assert.equal(ended.text, "only the hook saw this");
  assert.equal(ended.clientPlatform, null);

  // A row that says the host typed it was never a phone prompt: nothing to capture.
  writeFileSync(file, `${JSON.stringify(HOST_ROW("cmd-5", "host words"))}\n`);
  const host = tracker(file);
  host.remote.observe(lifecycle("cmd-5", "started"));
  host.remote.promptSubmitted({ prompt: "host words", prompt_id: "p-5" });
  host.remote.end();
  await settleConfirm();
  assert.equal(host.events.at(-1)?.text, null);
});

test("a second phone message started before the first turn ended takes over, and reset ends a turn at once", () => {
  const { remote, events } = tracker(null);
  remote.observe(lifecycle("cmd-a", "started"));
  remote.observe(lifecycle("cmd-b", "started"));
  assert.equal(remote.current?.commandUuid, "cmd-b");
  remote.reset();
  assert.equal(remote.current, null);
  const ended = events.filter((event) => event.endedAt !== undefined);
  assert.ok(ended.some((event) => event.commandUuid === "cmd-b"), "reset emits the ending synchronously");
});

test("endings leave in the order the turns started, even when the later row is read first", async () => {
  const dir = tempDir("remote-turn-");
  const file = join(dir, "conv.jsonl");
  const events: RemoteTurnEvent[] = [];
  const remote = new RemoteTurnTracker({ emit: (event) => events.push(event), transcriptPath: () => file, confirmDelaysMs: [0, 25] });
  // Only the second message's row is written at first: its read finishes before the first's.
  writeFileSync(file, `${JSON.stringify(PHONE_ROW("cmd-late", "second words"))}\n`);
  remote.observe(lifecycle("cmd-early", "started"));
  remote.observe(lifecycle("cmd-late", "started"));
  remote.end();
  writeFileSync(file, `${JSON.stringify(PHONE_ROW("cmd-late", "second words"))}\n${JSON.stringify(PHONE_ROW("cmd-early", "first words"))}\n`);
  await settleConfirm();
  await settleConfirm();
  assert.deepEqual(events.filter((event) => event.endedAt !== undefined).map((event) => [event.commandUuid, event.text]),
    [["cmd-early", "first words"], ["cmd-late", "second words"]]);
});

test("reset emits a turn still being confirmed, once", async () => {
  const { remote, events } = tracker(null);
  remote.observe(lifecycle("cmd-c", "started"));
  remote.promptSubmitted({ prompt: "hook words", prompt_id: "p-c" });
  remote.end();
  remote.reset();
  await settleConfirm();
  assert.deepEqual(events.filter((event) => event.endedAt !== undefined).map((event) => [event.commandUuid, event.text]),
    [["cmd-c", "hook words"]], "the stop ends it with the hook's text, and the read that finishes later adds nothing");
});

// ---- the driver ------------------------------------------------------------------------------

/** A hand-driven query that records its turns and the launch options (for the hooks). */
class PhoneQuery {
  readonly turns: ClaudeSdkUserMessage[] = [];
  private queue: ClaudeSdkMessage[] = [];
  private waiting: ((value: IteratorResult<ClaudeSdkMessage>) => void) | null = null;
  private done = false;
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

function launchOptions(over: Partial<SdkLaunchOptions> = {}): SdkLaunchOptions {
  return {
    cwd: "/wt/phone", stateHome: "/tmp/mission-sdk-state", prompt: "do the thing", model: null, effort: null,
    permissionMode: null, mcp: { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} },
    extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "", resume: null, ...over,
  } as SdkLaunchOptions;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("the driver: its own frames never start a remote turn; a phone command works the card, pairs the hook, and ends on result", async () => {
  const starts: PhoneQuery[] = [];
  let hooks: Record<string, Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>> = {};
  const deps: ClaudeSdkDeps = {
    executable: async () => "/fake/bin/claude",
    env: () => ({ PATH: "/usr/bin" }),
    query: async ({ prompt, options }) => {
      hooks = (options as { hooks: typeof hooks }).hooks;
      const query = new PhoneQuery();
      starts.push(query);
      void (async () => { for await (const turn of prompt) query.turns.push(turn); query.end(); })();
      return query as never;
    },
  };
  const handle = await claudeSdkSpec(deps).launch(launchOptions());
  const seen: SdkEvent[] = [];
  void (async () => { for await (const event of handle.events) seen.push(event); })();
  const query = starts[0]!;
  query.emit({ type: "system", subtype: "init", session_id: "conv-phone", model: "claude-opus-5-5" });
  query.emit({ type: "result", subtype: "success", session_id: "conv-phone" });
  await tick();

  // The opening and every send carry an id the driver remembers.
  await handle.send({ text: "dashboard turn", clientMessageId: "client-1" });
  await tick();
  const [opening, sent] = query.turns;
  assert.ok(opening?.uuid, "the opening frame carries an id");
  assert.equal(sent?.uuid, "client-1");
  query.emit(lifecycle(opening!.uuid!, "started"));
  query.emit(lifecycle("client-1", "started"));
  query.emit({ type: "result", subtype: "success", session_id: "conv-phone" });
  await tick();
  assert.equal(seen.filter((event) => event.kind === "remote_turn").length, 0);
  assert.equal(remoteTurnOf(handle), null);

  // A phone message: working at once, its text from the prompt hook, over at the result.
  const working = seen.length;
  query.emit(lifecycle("phone-1", "queued"));
  query.emit(lifecycle("phone-1", "started"));
  await tick();
  assert.equal(remoteTurnOf(handle)?.commandUuid, "phone-1");
  assert.ok(seen.slice(working).some((event) => event.kind === "state" && event.state === "working"), "the card works while the phone turn runs");
  await hooks.UserPromptSubmit![0]!.hooks[0]!({ hook_event_name: "UserPromptSubmit", prompt: "Reply with pong", prompt_id: "prompt-phone-1" });
  assert.equal(remoteTurnOf(handle)?.text, "Reply with pong");
  query.emit({ type: "assistant", session_id: "conv-phone", message: { role: "assistant", content: [{ type: "text", text: "pong" }] } });
  query.emit({ type: "result", subtype: "success", session_id: "conv-phone" });
  query.emit(lifecycle("phone-1", "completed"));
  await tick();
  assert.equal(remoteTurnOf(handle), null);
  for (let i = 0; i < 50 && !seen.some((event) => event.kind === "remote_turn" && event.endedAt !== undefined); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  const turns = seen.filter((event): event is RemoteTurnEvent => event.kind === "remote_turn");
  assert.deepEqual(turns.map((event) => [event.commandUuid, event.text, event.endedAt !== undefined]), [
    ["phone-1", null, false], ["phone-1", "Reply with pong", false], ["phone-1", "Reply with pong", true],
  ]);
  assert.ok(seen.some((event) => event.kind === "turn_done"), "the result closes the turn the usual way");
  await handle.stop();
});

test("the driver: a phone message during a running dashboard turn is the current remote turn until that turn's result", async () => {
  const starts: PhoneQuery[] = [];
  const deps: ClaudeSdkDeps = {
    executable: async () => "/fake/bin/claude",
    env: () => ({ PATH: "/usr/bin" }),
    query: async ({ prompt }) => {
      const query = new PhoneQuery();
      starts.push(query);
      void (async () => { for await (const turn of prompt) query.turns.push(turn); query.end(); })();
      return query as never;
    },
  };
  const handle = await claudeSdkSpec(deps).launch(launchOptions());
  void (async () => { for await (const _event of handle.events) { /* drained */ } })();
  const query = starts[0]!;
  query.emit({ type: "system", subtype: "init", session_id: "conv-mid", model: "claude-opus-5-5" });
  query.emit({ type: "assistant", session_id: "conv-mid", message: { role: "assistant", content: [{ type: "text", text: "working" }] } });
  query.emit(lifecycle("phone-mid", "queued"));
  query.emit(lifecycle("phone-mid", "started"));
  await tick();
  assert.equal(remoteTurnOf(handle)?.commandUuid, "phone-mid");
  query.emit({ type: "result", subtype: "success", session_id: "conv-mid" });
  await tick();
  assert.equal(remoteTurnOf(handle), null);
  await handle.stop();
});

test("the driver: stopping during a phone turn, or while its row is read, still emits its ending before exited", async () => {
  for (const ended of [false, true]) {
    const starts: PhoneQuery[] = [];
    let hooks: Record<string, Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>> = {};
    const deps: ClaudeSdkDeps = {
      executable: async () => "/fake/bin/claude",
      env: () => ({ PATH: "/usr/bin" }),
      query: async ({ prompt, options }) => {
        hooks = (options as { hooks: typeof hooks }).hooks;
        const query = new PhoneQuery();
        starts.push(query);
        void (async () => { for await (const turn of prompt) query.turns.push(turn); query.end(); })();
        return query as never;
      },
    };
    const handle = await claudeSdkSpec(deps).launch(launchOptions());
    const seen: SdkEvent[] = [];
    const drained = (async () => { for await (const event of handle.events) seen.push(event); })();
    const query = starts[0]!;
    query.emit({ type: "system", subtype: "init", session_id: "conv-stop", model: "claude-opus-5-5" });
    query.emit({ type: "result", subtype: "success", session_id: "conv-stop" });
    query.emit(lifecycle("phone-stop", "started"));
    await tick();
    await hooks.UserPromptSubmit![0]!.hooks[0]!({ hook_event_name: "UserPromptSubmit", prompt: "stop words", prompt_id: "p-stop" });
    // `result` starts the row read; the stop lands before it finishes.
    if (ended) query.emit({ type: "result", subtype: "success", session_id: "conv-stop" });
    await tick();
    await handle.stop();
    await drained;
    const endings = seen.filter((event): event is RemoteTurnEvent => event.kind === "remote_turn" && event.endedAt !== undefined);
    assert.deepEqual(endings.map((event) => [event.commandUuid, event.text]), [["phone-stop", "stop words"]], ended ? "while confirming" : "while running");
    const exited = seen.findIndex((event) => event.kind === "exited");
    assert.ok(exited === -1 || seen.indexOf(endings[0]!) < exited, "the ending precedes exited");
  }
});

// ---- the registry ----------------------------------------------------------------------------

async function registryWithSdkSession(id: string, agentSessionId: string) {
  const { Registry } = await import("../src/server/registry.ts");
  const registry = new Registry();
  registry.registerSdkSession({ id, agent: "claude", name: "Phone", cwd: "/tmp/phone", agentSessionId });
  return registry;
}

const remoteTurn = (over: Partial<RemoteTurnEvent> = {}): RemoteTurnEvent => ({
  kind: "remote_turn", commandUuid: "cmd-r", promptId: null, text: null, clientPlatform: null, startedAt: 5, ...over,
});

const hook = (sessionId: string, prompt: string, promptId?: string) => ({
  agent: "claude" as const, event: "UserPromptSubmit", sessionId, cwd: "/tmp/phone", transcriptPath: null, prompt,
  ...(promptId ? { promptId } : {}), env: {},
});

test("the registry keeps the current remote turn from its start to its own ending, and captures the prompt once, as the operator's", async () => {
  const id = "sdk:phone-registry";
  const registry = await registryWithSdkSession(id, "conv-registry");
  assert.equal(registry.currentRemoteTurn(id), null);
  registry.applyDriverEvent(id, remoteTurn());
  assert.equal(registry.currentRemoteTurn(id)?.text, null);
  registry.applyDriverEvent(id, remoteTurn({ text: "hook words", promptId: "p-r" }));
  assert.deepEqual(registry.currentRemoteTurn(id), { commandUuid: "cmd-r", promptId: "p-r", text: "hook words", clientPlatform: null, startedAt: 5 });
  // The operator's own settings hook reports the same prompt: the remote turn will capture it.
  registry.applyHook(hook("conv-registry", "hook words", "p-r") as never);
  assert.equal(registry.getGoal(id)?.promptRevision ?? 0, 0, "the settings hook did not capture the phone prompt");
  // An ending for an older command never clears a newer turn.
  registry.applyDriverEvent(id, remoteTurn({ commandUuid: "cmd-old", endedAt: 6 }));
  assert.equal(registry.currentRemoteTurn(id)?.commandUuid, "cmd-r");
  registry.applyDriverEvent(id, remoteTurn({ text: "row words", promptId: "p-r", clientPlatform: "android", endedAt: 7 }));
  assert.equal(registry.currentRemoteTurn(id), null);
  const goal = registry.getGoal(id);
  assert.equal(goal?.promptRevision, 1, "captured exactly once");
  assert.equal(goal?.prompt, "row words", "the transcript's words win for Goal");
  assert.equal(goal?.latestPromptAcceptedAt, 5, "accepted when the phone message started, so its reply context is found");
  assert.equal(goal?.pendingPrompts.at(-1)?.acceptedAt, 5);
});

test("the settings hook that captured a phone prompt first is not followed by a second capture; an old bridge without prompt_id is deduped by text", async () => {
  const id = "sdk:phone-dedupe";
  const registry = await registryWithSdkSession(id, "conv-dedupe");
  registry.applyDriverEvent(id, remoteTurn({ commandUuid: "cmd-d" }));
  // The hook beat the driver's pairing: it is the operator's prompt either way, captured here.
  registry.applyHook(hook("conv-dedupe", "first words", "p-d") as never);
  assert.equal(registry.getGoal(id)?.promptRevision, 1);
  registry.applyDriverEvent(id, remoteTurn({ commandUuid: "cmd-d", text: "first words", promptId: "p-d", endedAt: 9 }));
  assert.equal(registry.getGoal(id)?.promptRevision, 1, "not captured a second time");

  registry.applyDriverEvent(id, remoteTurn({ commandUuid: "cmd-e", text: "second words", promptId: "p-e" }));
  registry.applyHook(hook("conv-dedupe", "second words") as never);
  assert.equal(registry.getGoal(id)?.promptRevision, 1, "an old bridge's hook for the running phone prompt is skipped");
  registry.applyDriverEvent(id, remoteTurn({ commandUuid: "cmd-e", text: "second words", promptId: "p-e", endedAt: 10 }));
  assert.equal(registry.getGoal(id)?.promptRevision, 2);
  assert.equal(registry.getGoal(id)?.prompt, "second words");
});

test("an exited session forgets its remote turn", async () => {
  const id = "sdk:phone-exit";
  const registry = await registryWithSdkSession(id, "conv-exit");
  registry.applyDriverEvent(id, remoteTurn({ commandUuid: "cmd-x" }));
  registry.applyDriverEvent(id, { kind: "exited", reason: "done", resumable: false });
  assert.equal(registry.currentRemoteTurn(id), null);
});

// ---- the transcript projection --------------------------------------------------------------

test("the dashboard projection keeps the tag with the preview on and reads it as the operator's plain turn with it off", async () => {
  const { attributeTranscript } = await import("../src/server/transcript-attribution.ts");
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const phone = toMessage(PHONE_ROW("cmd-p", "check the build"))!;
  applyFeatureFlagIntent({ kind: "flag", id: REMOTE_CONTROL_FLAG_ID, enabled: true });
  const [on] = attributeTranscript("sdk:projection", [phone]);
  assert.equal(on?.origin, "remote");
  assert.equal(on?.clientPlatform, "android");
  applyFeatureFlagIntent({ kind: "flag", id: REMOTE_CONTROL_FLAG_ID, enabled: false });
  const [off] = attributeTranscript("sdk:projection", [phone]);
  assert.equal(off?.origin, undefined);
  assert.equal(off?.clientPlatform, undefined);
  assert.equal(off?.text, "check the build");
  db.closeDb();
});
