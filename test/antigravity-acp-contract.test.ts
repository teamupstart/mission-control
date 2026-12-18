import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ACP_METHODS,
  ACP_PROTOCOL_VERSION,
  type AcpInitializeResponse,
  type AcpNewSessionResponse,
  type AcpPermissionOptionKind,
  type AcpPromptResponse,
  type AcpPromptUsage,
  type AcpRequestPermissionParams,
  type AcpSessionNotification,
  type AcpSessionUpdate,
  type AcpStopReason,
  type AcpToolCallStatus,
  type AcpToolKind,
} from "../src/server/harness/gemini/acp-protocol.ts";
import { tempDir } from "./temp-root.mjs";

// What is at stake: Phases 3, 5 and 6 of the Gemini-on-Antigravity plan build the agy driver,
// its quota and its offline runner against these frames instead of against help text. They were
// recorded once from a real, signed-in agy 1.5.28 by `scripts/probe-antigravity.ts`. This test
// pins every shape those phases rely on, typed through the ACP vocabulary the shipped driver
// already speaks (`acp-protocol.ts`), so a re-recording against a newer agy that moves a field
// fails here, by name, before a driver reads it wrong. It also drives `e2e/fixtures/fake-agy.mjs`
// against the same recording, so the browser suite's stand-in cannot drift from the real agy.

const FIXTURE = join(import.meta.dirname, "fixtures/antigravity/acp/probe-1.5.28.jsonl");
const FAKE_AGY = fileURLToPath(new URL("../e2e/fixtures/fake-agy.mjs", import.meta.url));

type Frame = Record<string, unknown>;
interface ProbeRecord {
  step: string;
  proc?: string;
  dir: "out" | "in" | "stderr" | "cli" | "file" | "check";
  frame: Frame;
}

const RAW = readFileSync(FIXTURE, "utf8");
const RECORDS: ProbeRecord[] = RAW.trim()
  .split("\n")
  .map((line) => JSON.parse(line) as ProbeRecord);

/** The result agy sent for the first request of `method` recorded under `step`. */
function resultOf<T>(step: string, method: string, proc = "A"): T {
  const out = RECORDS.find((r) => r.step === step && r.proc === proc && r.dir === "out" && r.frame.method === method);
  assert.ok(out, `the fixture records no ${method} under ${step}`);
  const reply = RECORDS.find(
    (r) => r.proc === proc && r.dir === "in" && r.frame.id === out.frame.id && r.frame.method === undefined,
  );
  assert.ok(reply, `the fixture records no reply to ${method} under ${step}`);
  return (reply.frame.result ?? { error: reply.frame.error }) as T;
}

function updatesOf(step: string): AcpSessionUpdate[] {
  return RECORDS.filter((r) => r.step === step && r.dir === "in" && r.frame.method === ACP_METHODS.sessionUpdate).map(
    (r) => (r.frame.params as AcpSessionNotification).update,
  );
}

const cliOf = (step: string) => {
  const hit = RECORDS.find((r) => r.step === step && r.dir === "cli");
  assert.ok(hit, `the fixture records no ${step} command`);
  return hit.frame as { argv: string[]; exitCode: number; stdout: unknown; stderr: string; stdin: string | null };
};

const checkOf = (id: string) => {
  const hit = RECORDS.find((r) => r.dir === "check" && r.step === id);
  assert.ok(hit, `the fixture records no ${id} check`);
  return hit.frame as { ok: boolean | null; detail: string };
};

// What this recording was taken against. A re-recording on another agy release or another
// account changes these values, not the shapes asserted below, so they are read from the
// recording itself and `FIXTURE` is the only line a re-recording edits.
const RECORDED_VERSION = String(cliOf("version").stdout).trim();
const PROBE_MODEL = (RECORDS.find((r) => r.step === "session/set_model" && r.dir === "out")!.frame.params as { modelId: string }).modelId;
// The probe sends a quota-refusal turn only when the account's Gemini weekly bucket is empty.
const QUOTA_REFUSAL_RECORDED = RECORDS.some((r) => r.step === "prompt-quota-refusal");
const NO_QUOTA_REFUSAL = QUOTA_REFUSAL_RECORDED ? false : "this recording's account had Gemini quota left, so the probe sent no refusal turn";

// Every `sessionUpdate` kind the shipped ACP vocabulary names. `satisfies` makes a kind that
// leaves the union a compile error, so this list and `acp-protocol.ts` cannot disagree.
const KNOWN_UPDATES = [
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
  "current_mode_update",
  "usage_update",
  "available_commands_update",
  "session_info_update",
  "config_option_update",
] as const satisfies ReadonlyArray<AcpSessionUpdate["sessionUpdate"]>;
const TOOL_KINDS = ["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"] as const satisfies readonly AcpToolKind[];
const TOOL_STATUSES = ["pending", "in_progress", "completed", "failed"] as const satisfies readonly AcpToolCallStatus[];
const STOP_REASONS = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"] as const satisfies readonly AcpStopReason[];
const PERMISSION_KINDS = ["allow_once", "allow_always", "reject_once", "reject_always"] as const satisfies readonly AcpPermissionOptionKind[];
const USAGE_KEYS = ["inputTokens", "outputTokens", "cachedReadTokens", "thoughtTokens", "totalTokens"] as const satisfies ReadonlyArray<keyof AcpPromptUsage>;

test("the recording holds no token, email or home path", () => {
  const home = homedir();
  assert.ok(!RAW.includes(home), "the operator's home directory leaked");
  assert.doesNotMatch(RAW, /\/Users\/[A-Za-z]|\/home\/[a-z]|\/private\/var\/folders|\/var\/folders/);
  assert.doesNotMatch(RAW, /[\w.+-]+@[\w-]+\.(com|org|net|dev|io)\b/);
  assert.doesNotMatch(RAW, /ya29\.|AIza[0-9A-Za-z_-]{20}|GOCSPX-|Bearer [\w.-]{10}/);
  // Other agy conversations the operator has are reduced to a placeholder.
  const listed = resultOf<{ sessions: Array<{ sessionId: string; title: string; cwd: string }> }>("session/list", "session/list");
  for (const s of listed.sessions.filter((s) => s.sessionId === "<other-conversation>")) {
    assert.equal(s.title, "<other-conversation>");
    assert.equal(s.cwd, "<other-conversation>");
  }
});

test("the recording was taken from a green probe run", () => {
  const failed = RECORDS.filter((r) => r.dir === "check" && r.frame.ok === false).map((r) => r.step);
  assert.deepEqual(failed, []);
  // `autoReview` is a measurement, not a check: advertised in initialize, never emitted in this
  // run, even for a deletion in `auto` (see spike-findings.md).
  assert.match(checkOf("auto-review-meta").detail, /^0 frames carry autoReview/);
  assert.match(RECORDED_VERSION, /^\d+\.\d+\.\d+$/);
  assert.ok(FIXTURE.endsWith(`probe-${RECORDED_VERSION}.jsonl`), "the fixture is named for the agy version it recorded");
});

test("initialize: protocol 1, the session capabilities and _meta.antigravity later phases use", () => {
  const init = resultOf<AcpInitializeResponse & Frame>("initialize", ACP_METHODS.initialize);
  assert.equal(init.protocolVersion, ACP_PROTOCOL_VERSION);
  assert.equal(init.agentCapabilities?.loadSession, true);
  const caps = init.agentCapabilities as Frame;
  assert.deepEqual(Object.keys(caps.sessionCapabilities as Frame).sort(), ["additionalDirectories", "close", "fork", "list", "load", "resume"]);
  assert.deepEqual(init.agentCapabilities?.mcpCapabilities, { http: true });
  assert.deepEqual((caps._meta as Frame).antigravity, { tier: true, systemPrompt: { append: true }, autoReview: true });
  // The four sign-in methods (D2). None is selected over ACP: the login is agy's own.
  assert.deepEqual(
    (init.authMethods as Array<{ id: string }>).map((m) => m.id),
    ["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"],
  );
  assert.deepEqual(init.agentInfo, { name: "Antigravity ACP Server", version: RECORDED_VERSION });
});

test("session/new: agy's mode ids, model list, effort option and sign-in tier", () => {
  const sent = RECORDS.find((r) => r.step === "session/new" && r.dir === "out")!.frame.params as Frame;
  // The request shape Phase 3 sends: stdio MCP server, additionalDirectories, system-prompt append.
  assert.ok(Array.isArray(sent.additionalDirectories));
  assert.match(String(((sent._meta as Frame).antigravity as { systemPrompt: { append: string } }).systemPrompt.append), /PROBE-/);

  const created = resultOf<AcpNewSessionResponse & Frame>("session/new", ACP_METHODS.sessionNew);
  assert.equal(typeof created.sessionId, "string");
  assert.deepEqual(created.modes?.availableModes?.map((m) => m.id), ["default", "accept-edits", "auto", "plan"]);
  assert.equal(created.modes?.currentModeId, "default");
  assert.ok(created.models?.availableModels?.some((m) => m.modelId === PROBE_MODEL));
  assert.ok(created.models?.availableModels?.some((m) => m.modelId.startsWith("gemini-4-")));
  const options = created.configOptions as Array<{ id: string; options: Array<{ value: string }> }>;
  assert.deepEqual(options.map((o) => o.id), ["model", "thought_level", "mode"]);
  assert.deepEqual(options.find((o) => o.id === "thought_level")!.options.map((o) => o.value), ["low", "medium", "high", "xhigh"]);
  // The sign-in signal Phase 5 reads: the plan tier, on every session result. Its values are
  // the recording account's (spike-findings.md names them); the shape is agy's.
  const tier = ((created._meta as Frame).antigravity as { tier: Record<string, unknown> }).tier;
  assert.deepEqual(Object.keys((created._meta as Frame).antigravity as Frame), ["tier"]);
  assert.deepEqual(Object.keys(tier).sort(), ["id", "name", "upgradeUri"]);
  for (const value of Object.values(tier)) assert.equal(typeof value, "string");
  assert.match(String(cliOf("login-status").stdout), /\(Google OAuth\)/);
});

test("every recorded session/update is a kind the ACP vocabulary already names", () => {
  const kinds = new Set(RECORDS.filter((r) => r.frame.method === ACP_METHODS.sessionUpdate).map((r) => (r.frame.params as AcpSessionNotification).update.sessionUpdate));
  for (const kind of kinds) assert.ok((KNOWN_UPDATES as readonly string[]).includes(kind), `unknown sessionUpdate ${kind}`);
  assert.ok(kinds.has("tool_call") && kinds.has("tool_call_update") && kinds.has("agent_message_chunk"));
});

test("set_mode echoes current_mode_update; set_config_option sets effort per session", () => {
  for (const modeId of ["accept-edits", "plan", "auto", "default"]) {
    assert.deepEqual(resultOf(`session/set_mode:${modeId}`, ACP_METHODS.sessionSetMode), {});
    assert.ok(updatesOf(`session/set_mode:${modeId}`).some((u) => u.sessionUpdate === "current_mode_update" && u.currentModeId === modeId));
  }
  assert.deepEqual(resultOf("session/set_model", ACP_METHODS.sessionSetModel), {});
  const effort = resultOf<{ configOptions: Array<{ id: string; currentValue: string }> }>("session/set_config_option", "session/set_config_option");
  assert.equal(effort.configOptions.find((o) => o.id === "thought_level")!.currentValue, "low");
});

test("a turn streams agent_message_chunk, honours systemPrompt.append and reports usage", () => {
  const response = resultOf<AcpPromptResponse>("prompt-stream", ACP_METHODS.sessionPrompt);
  assert.equal(response.stopReason, "end_turn");
  const usage = response.usage as Record<string, number>;
  for (const key of USAGE_KEYS) assert.equal(typeof usage[key], "number", `usage.${key}`);
  // agy adds one counter the vocabulary does not name yet; Phase 3 types it.
  assert.deepEqual(Object.keys(usage).filter((k) => !(USAGE_KEYS as readonly string[]).includes(k)), ["cachedWriteTokens"]);
  const chunks = updatesOf("prompt-stream").filter((u) => u.sessionUpdate === "agent_message_chunk");
  assert.ok(chunks.length > 0);
  for (const chunk of chunks) assert.match(String((chunk as Frame).messageId), /^step-\d+$/);
  const marker = /PROBE-[0-9A-F]{6}/.exec(
    String((((RECORDS.find((r) => r.step === "session/new" && r.dir === "out")!.frame.params as Frame)._meta as Frame).antigravity as { systemPrompt: { append: string } }).systemPrompt.append),
  )![0];
  assert.ok(chunks.map((c) => ("content" in c && c.content.type === "text" ? c.content.text : "")).join("").includes(marker));
});

test("permission requests: string ids, allow/deny options, the tool call they gate", () => {
  for (const step of ["prompt-permission-reject", "prompt-permission-allow", "prompt-mcp"]) {
    const ask = RECORDS.find((r) => r.step === step && r.dir === "in" && r.frame.method === ACP_METHODS.requestPermission);
    assert.ok(ask, `${step} asked for permission`);
    // agy numbers its own requests with strings; the answer must echo the string.
    assert.equal(typeof ask.frame.id, "string");
    const answer = RECORDS.find((r) => r.step === step && r.dir === "out" && r.frame.id === ask.frame.id);
    assert.ok(answer, `${step} answered`);
    const params = ask.frame.params as AcpRequestPermissionParams;
    assert.deepEqual(params.options, [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ]);
    for (const option of params.options) assert.ok((PERMISSION_KINDS as readonly string[]).includes(option.kind));
    assert.equal(typeof params.toolCall.toolCallId, "string");
    assert.ok((TOOL_KINDS as readonly string[]).includes(params.toolCall.kind!));
  }
  const rejected = updatesOf("prompt-permission-reject").filter((u) => u.sessionUpdate === "tool_call_update");
  assert.equal(rejected.at(-1)?.status, "failed");
  const allowed = updatesOf("prompt-permission-allow").filter((u) => u.sessionUpdate === "tool_call_update");
  assert.equal(allowed.at(-1)?.status, "completed");
});

test("tool calls carry ACP fields plus agy's own name, args and rawInput", () => {
  const calls = RECORDS.filter((r) => r.frame.method === ACP_METHODS.sessionUpdate)
    .map((r) => (r.frame.params as AcpSessionNotification).update)
    .filter((u) => u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update");
  assert.ok(calls.length > 0);
  for (const call of calls) {
    // agy adds `name` beside the ACP fields, which the vocabulary does not declare.
    const c = call as typeof call & { name?: unknown };
    assert.equal(typeof c.toolCallId, "string");
    assert.ok((TOOL_STATUSES as readonly string[]).includes(c.status!), `status ${String(c.status)}`);
    assert.ok((TOOL_KINDS as readonly string[]).includes(c.kind!), `kind ${String(c.kind)}`);
    assert.equal(typeof c.name, "string");
  }
});

test("client MCP servers start at session/new and are called through call_mcp_tool", () => {
  assert.equal(checkOf("mcp-client-server-started").ok, true);
  assert.equal(checkOf("mcp-tool-called").ok, true);
  const call = updatesOf("prompt-mcp").find((u) => u.sessionUpdate === "tool_call" && (u as unknown as Frame).name === "call_mcp_tool") as unknown as Frame | undefined;
  assert.ok(call);
  assert.deepEqual(call.args, { Arguments: { text: "ping" }, ServerName: "probe-echo", ToolName: "echo" });
  assert.equal(call.kind, "execute");
});

test("the operator's mcp_config.json loads into every ACP session, and no flag keeps it out", () => {
  for (const proc of ["C1", "C2", "C3"]) {
    const check = checkOf(`config-mcp-${proc}`);
    assert.equal(check.ok, true);
    assert.match(check.detail, /signed-in session true/);
    assert.match(check.detail, /config server started true/);
  }
});

test("cancel ends the turn as cancelled, with usage", () => {
  const cancelled = resultOf<AcpPromptResponse>("prompt-cancel", ACP_METHODS.sessionPrompt);
  assert.equal(cancelled.stopReason, "cancelled");
  assert.ok((STOP_REASONS as readonly string[]).includes(cancelled.stopReason));
  assert.equal(typeof cancelled.usage?.totalTokens, "number");
});

test("a quota refusal is a streamed warning on an end_turn with no usage, not an error", { skip: NO_QUOTA_REFUSAL }, () => {
  const refused = resultOf<AcpPromptResponse>("prompt-quota-refusal", ACP_METHODS.sessionPrompt);
  assert.deepEqual(refused, { stopReason: "end_turn" });
  const warning = updatesOf("prompt-quota-refusal").find((u) => u.sessionUpdate === "agent_message_chunk");
  assert.ok(warning && "content" in warning && warning.content.type === "text");
  assert.match(warning.content.text, /Individual quota reached/);
});

test("fork, close, resume and load after a restart; an unknown session is -32002", () => {
  const forked = resultOf<AcpNewSessionResponse>("session/fork", "session/fork");
  const original = resultOf<AcpNewSessionResponse>("session/new", ACP_METHODS.sessionNew);
  assert.notEqual(forked.sessionId, original.sessionId);
  // A fork keeps the session's model.
  assert.equal(forked.models?.currentModelId, PROBE_MODEL);
  assert.deepEqual(resultOf("session/close", "session/close"), {});

  const resumed = resultOf<AcpNewSessionResponse>("session/resume", "session/resume", "B");
  const loaded = resultOf<AcpNewSessionResponse>("session/load", ACP_METHODS.sessionLoad, "B");
  assert.equal(resumed.sessionId, original.sessionId);
  assert.equal(loaded.sessionId, original.sessionId);
  // After a restart agy answers with the account default model, not the session's: the driver
  // must send session/set_model again after load or resume.
  assert.equal(resumed.models?.currentModelId, original.models?.currentModelId);
  assert.equal(loaded.models?.currentModelId, original.models?.currentModelId);
  // resume restores without replay; load replays the history before it answers.
  const replayed = (step: string) =>
    RECORDS.filter((r) => r.step === step && r.proc === "B" && r.frame.method === ACP_METHODS.sessionUpdate)
      .map((r) => (r.frame.params as AcpSessionNotification).update.sessionUpdate)
      .filter((k) => k === "user_message_chunk" || k === "agent_message_chunk" || k === "tool_call");
  assert.deepEqual(replayed("session/resume"), []);
  assert.ok(replayed("session/load").includes("user_message_chunk"));

  const missing = resultOf<{ error: { code: number; message: string } }>("session/load-missing", ACP_METHODS.sessionLoad, "B");
  assert.equal(missing.error.code, -32002);
  assert.match(missing.error.message, /^Session not found: /);
});

test("agy's transcript holds per-step tokens and the model, in a line format a reader can parse", () => {
  const transcript = RECORDS.find((r) => r.step === "transcript" && r.dir === "file")!.frame as {
    path: string;
    shapes: Record<string, string[]>;
    sample: Array<Record<string, unknown>>;
  };
  assert.equal(transcript.path, "<home>/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript.jsonl");
  assert.deepEqual(Object.keys(transcript.shapes).sort(), ["GENERIC", "PLANNER_RESPONSE", "USER_INPUT"]);
  const fullTranscript = RECORDS.find((r) => r.step === "transcript-full" && r.dir === "file")!.frame as {
    path: string;
    shapes: Record<string, string[]>;
  };
  assert.equal(fullTranscript.path, "<home>/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript_full.jsonl");
  assert.deepEqual(Object.keys(fullTranscript.shapes).sort(), ["GENERIC", "PLANNER_RESPONSE", "USER_INPUT"]);
  const planner = transcript.sample.find((l) => l.type === "PLANNER_RESPONSE" && l.model === PROBE_MODEL);
  assert.ok(planner);
  for (const key of ["input_tokens", "output_tokens", "cache_read_tokens", "step_index", "created_at"]) {
    assert.ok(key in planner, `PLANNER_RESPONSE.${key}`);
  }
  assert.match(String(transcript.sample.find((l) => l.type === "USER_INPUT")!.content), /^<USER_REQUEST>\n/);
});

test("agy -p: prompt as the flag's value, a JSON envelope, no --disable-telemetry, stream-json stdin shape", () => {
  const printed = cliOf("print-json");
  assert.equal(printed.exitCode, 0);
  const envelope = printed.stdout as Record<string, unknown>;
  assert.deepEqual(Object.keys(envelope), ["conversation_id", "status", "response", "duration_seconds", "num_turns", "usage"]);
  assert.equal(envelope.status, "SUCCESS");
  assert.deepEqual(Object.keys(envelope.usage as Frame), ["input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens", "total_tokens"]);
  assert.equal(printed.stdin, null);

  const telemetry = cliOf("print-disable-telemetry");
  assert.equal(telemetry.exitCode, 2);
  assert.match(telemetry.stderr, /flags provided but not defined: -disable-telemetry/);

  const stdin = cliOf("print-stdin-shape");
  assert.equal(stdin.stdin, '{"event":"user","message":{"content":"/model"}}\n');
  assert.match(String(stdin.stdout), /"event":"init"/);
  assert.match(String(stdin.stdout), /answered by the CLI itself/);
});

test("agy usage --json and /skills: the quota groups and the user skills directories", () => {
  const usage = cliOf("usage-json").stdout as { command: { data: { groups: Array<{ name: string; buckets: Array<{ id: string; window: string }> }> } } };
  const groups = usage.command.data.groups;
  assert.deepEqual(groups.map((g) => g.name), ["Gemini Models", "Claude and GPT models"]);
  assert.deepEqual(groups[0]!.buckets.map((b) => [b.id, b.window]), [["gemini-weekly", "weekly"], ["gemini-5h", "5h"]]);
  const skills = cliOf("skills").stdout as { skillDirectories: Record<string, number> };
  assert.ok("<home>/.gemini/skills" in skills.skillDirectories);
  assert.ok("<home>/.agents/skills" in skills.skillDirectories);
});

// ---------------------------------------------------------------------------------------------
// The fake agy, driven against the same recording.

class FakeAgy {
  private nextId = 0;
  readonly frames: Frame[] = [];
  private readonly waiting = new Map<number, { resolve: (frame: Frame) => void; reject: (error: Error) => void }>();
  private readonly child;
  /** Settles once the child has gone, whether it exited, failed to spawn or was killed. */
  private readonly exited: Promise<void>;
  onRequest: (frame: Frame) => unknown = () => ({ outcome: { outcome: "cancelled" } });

  constructor(home: string, cwd: string, env: NodeJS.ProcessEnv = {}) {
    this.child = spawn(process.execPath, [FAKE_AGY, "acp", "--disable-telemetry", "--gemini-dir", join(home, ".gemini")], {
      cwd,
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, MC_E2E_RECORD_DIR: "", ...env },
    });
    this.exited = new Promise((resolve) => {
      const gone = (reason: string) => {
        for (const wait of this.waiting.values()) wait.reject(new Error(`fake-agy ${reason} before replying`));
        this.waiting.clear();
        resolve();
      };
      this.child.once("exit", (code, signal) => gone(`exited (${code ?? signal})`));
      this.child.once("error", (error) => gone(`failed: ${error.message}`));
    });
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      const frame = JSON.parse(line) as Frame;
      this.frames.push(frame);
      if (typeof frame.method === "string" && frame.id !== undefined) {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: this.onRequest(frame) })}\n`);
      } else if (typeof frame.id === "number") {
        this.waiting.get(frame.id)?.resolve(frame);
      }
    });
  }

  request(method: string, params: unknown, timeoutMs = 10_000): Promise<Frame> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`fake-agy sent no reply to ${method} within ${timeoutMs} ms`));
      }, timeoutMs);
      const settle = () => {
        clearTimeout(timer);
        this.waiting.delete(id);
      };
      this.waiting.set(id, {
        resolve: (frame) => (settle(), resolve(frame)),
        reject: (error) => (settle(), reject(error)),
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params: unknown): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  /** Ends stdin and waits for the child, killing it if it has not gone within `timeoutMs`. */
  async close(timeoutMs = 5_000): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.stdin.end();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), timeoutMs)));
    if ((await Promise.race([this.exited, deadline])) === "late") {
      this.child.kill("SIGKILL");
      await this.exited;
    }
    clearTimeout(timer);
  }
}

const keys = (value: unknown) => Object.keys(value as Frame).sort();

test("fake-agy answers with the recorded shapes and runs AGY_ASK, SLOWLY and load", async () => {
  const home = tempDir("fake-agy-home-");
  const work = tempDir("fake-agy-work-");
  const fake = new FakeAgy(home, work);
  try {
    const init = (await fake.request("initialize", {})).result as Frame;
    const recordedInit = resultOf<Frame>("initialize", ACP_METHODS.initialize);
    assert.deepEqual(keys(init), keys(recordedInit));
    assert.deepEqual(init.authMethods, recordedInit.authMethods);
    assert.deepEqual(
      ((init.agentCapabilities as Frame)._meta as Frame),
      ((recordedInit.agentCapabilities as Frame)._meta as Frame),
    );
    assert.deepEqual(keys((init.agentCapabilities as Frame).sessionCapabilities), keys((recordedInit.agentCapabilities as Frame).sessionCapabilities));

    const created = (await fake.request("session/new", { cwd: work, mcpServers: [], additionalDirectories: [] })).result as AcpNewSessionResponse & Frame;
    const recordedNew = resultOf<Frame>("session/new", ACP_METHODS.sessionNew);
    assert.deepEqual(keys(created), keys(recordedNew));
    assert.deepEqual(created.modes, recordedNew.modes);
    assert.deepEqual(created._meta, recordedNew._meta);
    const sessionId = created.sessionId;

    // AGY_ASK: a string-id permission request with the recorded options, then the write.
    fake.onRequest = (frame) => {
      assert.equal(typeof frame.id, "string");
      const recordedAsk = RECORDS.find((r) => r.step === "prompt-permission-allow" && r.frame.method === ACP_METHODS.requestPermission)!;
      assert.deepEqual((frame.params as Frame).options, (recordedAsk.frame.params as Frame).options);
      return { outcome: { outcome: "selected", optionId: "allow" } };
    };
    const asked = (await fake.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "AGY_ASK" }] })).result as AcpPromptResponse;
    assert.equal(asked.stopReason, "end_turn");
    assert.deepEqual(keys(asked.usage), keys(resultOf<AcpPromptResponse>("prompt-stream", ACP_METHODS.sessionPrompt).usage));
    assert.ok(existsSync(join(work, "NOTES.md")));

    // SLOWLY: held open until session/cancel, then cancelled.
    const slow = fake.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "SLOWLY" }] });
    for (let i = 0; i < 200 && !fake.frames.some((f) => JSON.stringify(f).includes("Working slowly")); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    fake.notify("session/cancel", { sessionId });
    assert.equal(((await slow).result as AcpPromptResponse).stopReason, "cancelled");

    // AGY_QUOTA: the measured refusal shape, a warning streamed as reply text on an end_turn
    // with no usage. The countdown in the warning varies by recording, so only its lead is pinned.
    const beforeQuota = fake.frames.length;
    const quota = (await fake.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "AGY_QUOTA" }] })).result;
    assert.deepEqual(quota, { stopReason: "end_turn" });
    if (QUOTA_REFUSAL_RECORDED) assert.deepEqual(quota, resultOf("prompt-quota-refusal", ACP_METHODS.sessionPrompt));
    const warned = fake.frames.slice(beforeQuota).some((f) => {
      if (f.method !== ACP_METHODS.sessionUpdate) return false;
      const update = (f.params as AcpSessionNotification).update;
      return update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" && /Individual quota reached/.test(update.content.text);
    });
    assert.ok(warned, "AGY_QUOTA streams the quota warning as an agent_message_chunk");

    // load replays from the transcript; an unknown id is the recorded -32002.
    const before = fake.frames.length;
    const loaded = (await fake.request("session/load", { sessionId, cwd: work, mcpServers: [] })).result as Frame;
    assert.equal(loaded.sessionId, sessionId);
    assert.ok(fake.frames.slice(before).some((f) => JSON.stringify(f).includes("user_message_chunk")));
    const missing = (await fake.request("session/load", { sessionId: "nope", cwd: work, mcpServers: [] })).error as Frame;
    assert.equal(missing.code, -32002);
  } finally {
    await fake.close();
  }
});

// A stand-in for the Mission Control MCP server AGY_MCP starts: it answers initialize and
// tools/call ("ok"), answers initialize with an error ("error"), or never answers ("silent").
// It records its pid so the test can check the fake stopped it. Like a real server it exits when
// its stdin closes, except "silent", which only a kill stops.
const STUB_MCP = `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [mode, pidFile] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid));
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
const input = createInterface({ input: process.stdin });
if (mode !== "silent") input.on("close", () => process.exit(0));
input.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined || mode === "silent") return;
  if (msg.method === "initialize") {
    if (mode === "error") send({ id: msg.id, error: { code: -32603, message: "stub refused initialize" } });
    else send({ id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } } });
  } else if (msg.method === "tools/call") {
    send({ id: msg.id, result: { content: [{ type: "text", text: "stub answered v2" }] } });
  }
});
setInterval(() => {}, 1000);
`;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

for (const [mode, expected] of [
  ["ok", /^request_input answered: stub answered v2/],
  ["error", /^request_input answered: The Mission Control MCP server failed to start: stub refused initialize\./],
  ["silent", /^request_input answered: The Mission Control MCP server failed to start: no initialize reply within 300 ms\./],
] as const) {
  test(`fake-agy AGY_MCP with an MCP server that ${mode === "ok" ? "answers" : mode === "error" ? "refuses initialize" : "never answers"} ends the turn and stops the server`, async () => {
    const home = tempDir("fake-agy-mcp-home-");
    const work = tempDir("fake-agy-mcp-work-");
    const stub = join(home, "stub-mcp.mjs");
    const pidFile = join(home, "stub.pid");
    writeFileSync(stub, STUB_MCP);
    const fake = new FakeAgy(home, work, { FAKE_AGY_MCP_INIT_TIMEOUT_MS: "300" });
    try {
      const mcpServers = [{ name: "mission-control", command: process.execPath, args: [stub, mode, pidFile], env: [] }];
      const { sessionId } = (await fake.request("session/new", { cwd: work, mcpServers, additionalDirectories: [] })).result as AcpNewSessionResponse;
      // In default mode agy 1.5.28 asks before every MCP call, naming `call_mcp_tool`.
      const asks: Frame[] = [];
      fake.onRequest = (frame) => {
        asks.push(frame);
        return { outcome: { outcome: "selected", optionId: "allow" } };
      };
      const before = fake.frames.length;
      const turn = (await fake.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "AGY_MCP" }] }, 5_000)).result as AcpPromptResponse;
      assert.equal(turn.stopReason, "end_turn");
      assert.equal(asks.length, 1);
      const askedCall = (asks[0]!.params as Frame).toolCall as Frame;
      assert.equal(askedCall.name, "call_mcp_tool");
      assert.deepEqual(((askedCall.rawInput as Frame).ToolName), "request_input");
      const replyText = fake.frames
        .slice(before)
        .map((f) => (f.params as AcpSessionNotification | undefined)?.update)
        .filter((u): u is Extract<AcpSessionUpdate, { sessionUpdate: "agent_message_chunk" }> => u?.sessionUpdate === "agent_message_chunk")
        .map((u) => (u.content.type === "text" ? u.content.text : ""))
        .join("");
      assert.match(replyText, expected);
      const pid = Number(readFileSync(pidFile, "utf8"));
      for (let i = 0; i < 100 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      const stopped = !alive(pid);
      if (!stopped) process.kill(pid, "SIGKILL");
      assert.ok(stopped, "the fake stopped the MCP server when the tool call ended");
    } finally {
      await fake.close();
    }
  });
}

test("fake-agy AGY_AUTO asks before its command in default mode and runs it unasked in auto mode", async () => {
  const home = tempDir("fake-agy-auto-home-");
  const work = tempDir("fake-agy-auto-work-");
  const fake = new FakeAgy(home, work);
  try {
    const { sessionId } = (await fake.request("session/new", { cwd: work, mcpServers: [], additionalDirectories: [] })).result as AcpNewSessionResponse;
    const asks: Frame[] = [];
    fake.onRequest = (frame) => {
      asks.push(frame);
      return { outcome: { outcome: "selected", optionId: "allow" } };
    };
    await fake.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "AGY_AUTO" }] });
    assert.equal(asks.length, 1, "default mode asks");
    await fake.request("session/set_mode", { sessionId, modeId: "auto" });
    const before = fake.frames.length;
    const turn = (await fake.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "AGY_AUTO" }] })).result as AcpPromptResponse;
    assert.equal(turn.stopReason, "end_turn");
    assert.equal(asks.length, 1, "auto mode runs the command without asking");
    assert.ok(fake.frames.slice(before).some((f) => JSON.stringify(f).includes("agy ran git status in auto mode.")));
  } finally {
    await fake.close();
  }
});

test("fake-agy -p answers with the recorded print-mode envelope", async () => {
  const work = tempDir("fake-agy-print-");
  const child = spawn(process.execPath, [FAKE_AGY, "--output-format", "json", "--model", "gemini-4-neon-low", "-p", "You name coding tasks"], {
    cwd: work,
    env: { ...process.env, MC_E2E_RECORD_DIR: "" },
  });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  await new Promise((resolve) => child.once("exit", resolve));
  const envelope = JSON.parse(out) as Frame;
  const recorded = cliOf("print-json").stdout as Frame;
  assert.deepEqual(Object.keys(envelope), Object.keys(recorded));
  assert.deepEqual(Object.keys(envelope.usage as Frame), Object.keys(recorded.usage as Frame));
  assert.deepEqual(JSON.parse(String(envelope.response)), { title: "Gemini Named This Task" });
});

test("fake-agy -p rejects --disable-telemetry with the recorded exit code and message", async () => {
  const work = tempDir("fake-agy-print-telemetry-");
  const child = spawn(process.execPath, [FAKE_AGY, "-p", "/model", "--output-format", "json", "--disable-telemetry"], {
    cwd: work,
    env: { ...process.env, MC_E2E_RECORD_DIR: "" },
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  const code = await new Promise((resolve) => child.once("exit", resolve));
  const recorded = cliOf("print-disable-telemetry");
  assert.equal(code, recorded.exitCode);
  assert.equal(out, recorded.stdout);
  assert.equal(err.split("\n")[0], recorded.stderr.split("\n")[0]);
});
