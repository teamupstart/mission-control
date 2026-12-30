import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { claudeTurnEnd } from "../src/server/harness/claude/transcript.ts";
import { codexTurnEnd } from "../src/server/harness/codex/transcript.ts";
import { HARNESSES } from "../src/server/harness/index.ts";
import { piTurnEnd } from "../src/server/harness/pi/transcript.ts";
import { tempDir } from "./temp-root.mjs";

// How each agent writes the end of a turn. The shapes are the ones recorded on a real machine, with
// the words of the conversation left out.

const at = "2026-12-20T10:00:00.000Z";
const line = (record: object): string => JSON.stringify({ timestamp: at, ...record });
const claude = (type: "user" | "assistant", text: string, over: object = {}, message: object = {}): string =>
  line({ type, ...over, message: { role: type, content: [{ type: "text", text }], ...message } });
const finished = claude("assistant", "Done.", {}, { stop_reason: "end_turn" });
const event = (payload: object): string => line({ type: "event_msg", payload });
const pi = (message: object): string => line({ type: "message", message });

test("Claude Code marks a turn that stopped on a usage limit or an error", () => {
  const limit = claude("assistant", "You've hit your weekly limit · resets 3am (America/New_York)",
    { isApiErrorMessage: true, error: "rate_limit", apiErrorStatus: 429 }, { stop_reason: "stop_sequence" });
  const end = claudeTurnEnd([finished, claude("user", "Go on"), limit]);
  assert.deepEqual([end?.failure?.kind, end?.stopped, end?.at], ["exhausted", false, Date.parse(at)]);
  const failure = (text: string) => claudeTurnEnd([claude("assistant", text, { isApiErrorMessage: true }, { stop_reason: "stop_sequence" })])?.failure?.kind;
  assert.equal(failure("Prompt is too long"), "context_overflow");
  assert.equal(failure("Repeated 529 Overloaded errors"), "capacity");
  assert.equal(failure("API Error: Connection error."), "failed");
});

test("Claude Code's normal, stopped and open turns are told apart, without its sub-agents", () => {
  assert.deepEqual(claudeTurnEnd([finished]), { failure: null, stopped: false, at: Date.parse(at) });
  assert.equal(claudeTurnEnd([finished, claude("user", "[Request interrupted by user]")])?.stopped, true);
  assert.equal(claudeTurnEnd([finished, claude("user", "And now this")]), null);
  assert.equal(claudeTurnEnd([finished, claude("assistant", "", {}, { stop_reason: "tool_use" })]), null);
  assert.equal(claudeTurnEnd([finished, claude("assistant", "Overloaded", { isApiErrorMessage: true, isSidechain: true })])?.failure, null);
  assert.equal(claudeTurnEnd([]), null);
});

test("Codex puts an error on a completion only when the turn failed", () => {
  const complete = (over: object = {}) => codexTurnEnd([event({ type: "task_started" }), event({ type: "task_complete", turn_id: "t", ...over })]);
  assert.equal(complete({ last_agent_message: null })?.failure, null, "a completion without a last message is normal");
  assert.equal(complete({ error: { message: "You've hit your usage limit.", codex_error_info: "usage_limit_exceeded" } })?.failure?.kind, "exhausted");
  assert.equal(complete({ error: { message: "Too big", codex_error_info: "context_window_exceeded" } })?.failure?.kind, "context_overflow");
  assert.equal(complete({ error: { message: "Selected model is at capacity.", codex_error_info: "server_overloaded" } })?.failure?.kind, "capacity");
  assert.deepEqual(complete({ error: { message: "Guardian needs compaction", codex_error_info: "other" } })?.failure, { kind: "failed", message: "Guardian needs compaction" });
  assert.equal(codexTurnEnd([event({ type: "turn_aborted", reason: "interrupted" })])?.stopped, true);
  assert.equal(codexTurnEnd([event({ type: "task_complete" }), event({ type: "task_started" })]), null);
});

test("pi writes the end of a turn as its last message's stop reason", () => {
  const end = (stopReason: string, errorMessage?: string) => piTurnEnd([pi({ role: "assistant", stopReason, ...(errorMessage ? { errorMessage } : {}) })]);
  assert.equal(end("stop")?.failure, null);
  assert.equal(end("aborted")?.stopped, true);
  assert.equal(end("error", "You have hit your usage limit.")?.failure?.kind, "exhausted");
  assert.equal(end("toolUse"), null);
});

test("a harness that can't tell says so, and the others read the end of a file", () => {
  assert.equal(HARNESSES.gemini.transcript?.turnEnd, null);
  const path = join(tempDir("turn-end-"), "session.jsonl");
  writeFileSync(path, `${finished}\n`);
  assert.equal(HARNESSES.claude.transcript?.turnEnd?.(path)?.failure, null);
  for (const agent of ["claude", "codex", "pi"] as const) assert.ok(HARNESSES[agent].transcript?.turnEnd, agent);
});
