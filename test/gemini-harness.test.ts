import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { geminiDetect } from "../src/server/harness/gemini/detect.ts";
import { AGY_SHIPPED_MODELS, discoverAgyModels, parseAgyModels } from "../src/server/harness/gemini/model-catalog.ts";
import {
  agyContextWindowSize,
  agyPassiveRead,
  agyTranscriptPath,
  agyUserText,
  geminiTranscript,
  locateAgyTranscript,
  parseAgyMessages,
} from "../src/server/harness/gemini/transcript.ts";
import { HARNESSES } from "../src/server/harness/index.ts";
import { observedActivity } from "../src/web/lib/conversation-activity.ts";
import {
  capabilitiesFor,
  harnessUnavailableWhy,
  normalizeHarnessModelSelection,
  pickableAgentTypes,
  portableEffortLevels,
  resolveSessionRuntime,
  visibleAgentTypes,
} from "../src/shared/harness-capabilities.ts";
import { AGENT_IDENTITY } from "../src/shared/agent.ts";
import { GEMINI_INTEGRATION_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { STANDING_INSTRUCTIONS_MECHANISMS } from "../src/shared/standing-instructions.ts";
import { EXECUTABLE_IDS } from "../src/shared/executables.ts";

// The Gemini harness on Google's Antigravity CLI (`agy acp`): its transcript reader over agy's
// own `transcript.jsonl` (spike answer 16), the passive poller, detection, the `agy models`
// catalog and the capability entry. Fixture files only: the host's `~/.gemini` is never read.

const root = tempDir("mission-gemini-harness-");
after(() => rmSync(root, { recursive: true, force: true }));

const AT = (second: number) => new Date(Date.UTC(2026, 11, 10, 9, 0, second)).toISOString();

/** agy's transcript lines, in the shapes 1.5.28 writes. */
function step(index: number, type: string, fields: Record<string, unknown> = {}): string {
  return JSON.stringify({ step_index: index, source: type === "USER_INPUT" ? "USER" : "MODEL", type, status: "DONE", created_at: AT(index), ...fields });
}

const TRANSCRIPT = [
  step(0, "USER_INPUT", { content: "<USER_REQUEST>\nFix health.ts\n</USER_REQUEST>\n<ADDITIONAL_METADATA>local time</ADDITIONAL_METADATA>" }),
  step(1, "PLANNER_RESPONSE", {
    model: "gemini-4-neon-high", input_tokens: 2000, cache_read_tokens: 8000, output_tokens: 40,
    tool_calls: [{ name: "view_file", args: { AbsolutePath: JSON.stringify("/repo/health.ts") } }],
  }),
  step(2, "GENERIC", { content: "file contents" }),
  step(3, "PLANNER_RESPONSE", { model: "gemini-4-neon-high", input_tokens: 2100, cache_read_tokens: 9000, output_tokens: 60, content: "Fixed the health check." }),
  step(4, "USER_INPUT", { content: "<USER_REQUEST>\nNow add a test\n</USER_REQUEST>" }),
  step(5, "PLANNER_RESPONSE", { model: "gemini-4-neon-high", status: "CANCELED", content: "Writing" }),
  JSON.stringify({ kind: "something agy adds later" }),
].join("\n") + "\n";

function transcriptFile(name: string, contents = TRANSCRIPT): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "transcript.jsonl");
  writeFileSync(path, contents);
  return path;
}

test("one locator: the conversation id names agy's transcript file, and only once it exists", () => {
  const geminiDir = join(root, "locate", ".gemini");
  const path = agyTranscriptPath("conv-1", geminiDir);
  assert.equal(path, join(geminiDir, "antigravity-cli", "brain", "conv-1", ".system_generated", "logs", "transcript.jsonl"));
  assert.equal(locateAgyTranscript({ agentSessionId: "conv-1", transcriptPath: null }, geminiDir), null, "a new conversation has none yet");
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "");
  assert.equal(locateAgyTranscript({ agentSessionId: "conv-1", transcriptPath: null }, geminiDir), path);
  // A stored path wins; an id that could climb out of the store is refused.
  const stored = transcriptFile("stored");
  assert.equal(locateAgyTranscript({ agentSessionId: "conv-1", transcriptPath: stored }, geminiDir), stored);
  assert.equal(locateAgyTranscript({ agentSessionId: "../conv-1", transcriptPath: null }, geminiDir), null);
  assert.equal(geminiTranscript.retain, null);
});

test("the operator's words are read out of agy's USER_REQUEST wrapper", () => {
  assert.equal(agyUserText("<USER_REQUEST>\nHello\n</USER_REQUEST>\n<META>x</META>"), "Hello");
  assert.equal(agyUserText("plain"), "plain");
});

test("messages: prompts, replies, decoded tool calls and an interrupt; tool results and unknown lines are skipped", () => {
  const messages = parseAgyMessages(TRANSCRIPT.trim().split("\n").map((line) => JSON.parse(line)));
  assert.deepEqual(messages.map((m) => [m.id, m.role, m.text]), [
    ["step-0", "user", "Fix health.ts"],
    ["step-1", "assistant", ""],
    ["step-3", "assistant", "Fixed the health check."],
    ["step-4", "user", "Now add a test"],
    ["step-5", "assistant", "Writing"],
    ["interrupt:step-5", "user", "[Request interrupted by user]"],
  ]);
  assert.deepEqual(messages[1]!.tools, [{ name: "view_file", input: JSON.stringify({ AbsolutePath: "/repo/health.ts" }) }]);
  assert.equal(messages[0]!.ts, Date.parse(AT(0)));
});

test("the activity rail lists every agy tool call from the transcript, with the target it acted on", () => {
  // The recorded 1.5.28 transcript sample: a denied write, an allowed write and a shell command,
  // each a PLANNER_RESPONSE `tool_calls` entry with JSON-encoded arguments, then a GENERIC result.
  const sample = readFileSync(join(import.meta.dirname, "fixtures/antigravity/acp/probe-1.5.28.jsonl"), "utf8")
    .split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as { step: string; frame: { sample?: unknown[] } })
    .find((record) => record.step === "transcript")!.frame.sample!;
  const rows = observedActivity(parseAgyMessages(sample));
  assert.deepEqual(rows.map((row) => [row.key, row.name, row.detail]), [
    // The sample's paths are redacted to `<probe-root>/...`, which is not absolute, so the chip
    // keeps the whole path; an absolute path chips its file name (below).
    ["step-5:0", "write_file", "<probe-root>/work/reject.txt"],
    ["step-8:0", "write_file", "<probe-root>/work/allow.txt"],
    ["step-12:0", "run_command", "rm"],
  ]);
  assert.equal(rows[2]!.title, "rm allow.txt");
  assert.equal(rows[0]!.ts, Date.parse("2026-12-10T15:20:54Z"));
  // A file view chips its file name.
  const view = observedActivity(parseAgyMessages(TRANSCRIPT.trim().split("\n").map((line) => JSON.parse(line))));
  assert.deepEqual(view.map((row) => [row.name, row.detail]), [["view_file", "health.ts"]]);
});

test("an agy MCP call renders under its server and tool, with the tool's own arguments", () => {
  const messages = parseAgyMessages([JSON.parse(step(1, "PLANNER_RESPONSE", {
    model: "gemini-4-neon-high",
    tool_calls: [{ name: "call_mcp_tool", args: {
      ServerName: JSON.stringify("mission-control"),
      ToolName: JSON.stringify("request_input"),
      Arguments: JSON.stringify({ question: "Which schema?" }),
    } }],
  }))]);
  assert.deepEqual(messages[0]!.tools, [{ name: "mcp__mission-control__request_input", input: JSON.stringify({ question: "Which schema?" }) }]);
  assert.deepEqual(observedActivity(messages).map((row) => row.name), ["mission-control:request_input"]);
  // Without a server and tool name it stays agy's own call, never a guessed name.
  const bare = parseAgyMessages([JSON.parse(step(2, "PLANNER_RESPONSE", { tool_calls: [{ name: "call_mcp_tool", args: {} }] }))]);
  assert.deepEqual(bare[0]!.tools, [{ name: "call_mcp_tool" }]);
});

test("the transcript reader pages forward and back across a line boundary, and reads appended turns", () => {
  const path = transcriptFile("paging");
  const reader = geminiTranscript.messages!;
  const initial = reader.initial(path);
  assert.equal(initial.atStart, true);
  assert.deepEqual(initial.messages.map((m) => m.id), ["step-0", "step-1", "step-3", "step-4", "step-5", "interrupt:step-5"]);

  const split = Buffer.byteLength(TRANSCRIPT.slice(0, TRANSCRIPT.indexOf('{"step_index":4')), "utf8");
  const before = reader.before(path, split, 10);
  assert.equal(before.atStart, true);
  assert.deepEqual(before.messages.map((m) => m.id), ["step-0", "step-1", "step-3"]);
  const after = reader.after(path, split, 10);
  assert.equal(after.atEnd, true);
  assert.deepEqual(after.messages.map((m) => m.id), ["step-4", "step-5", "interrupt:step-5"]);

  const size = reader.size(path)!;
  appendFileSync(path, step(6, "PLANNER_RESPONSE", { content: "Done." }) + "\n");
  assert.deepEqual(reader.since(path, size).messages.map((m) => m.text), ["Done."]);
});

test("the passive read takes the model and non-overlapping context use from the newest model response", () => {
  const path = transcriptFile("passive", TRANSCRIPT.split("\n").slice(0, 4).join("\n") + "\n");
  const { meta, activity } = agyPassiveRead(path);
  assert.equal(meta?.modelId, "gemini-4-neon");
  // agy's input excludes cached reads, so the context in use is their sum.
  assert.equal(meta?.contextTokens, 2100 + 9000);
  assert.equal(meta?.contextWindow, 1_048_576);
  assert.equal(activity?.state, "idle", "a plain reply ends the turn");
});

test("activity: a prompt or a tool call is work, a cancelled step is not", () => {
  const working = transcriptFile("working", TRANSCRIPT.split("\n").slice(0, 2).join("\n") + "\n");
  assert.equal(agyPassiveRead(working).activity?.state, "working");
  const prompt = transcriptFile("prompt", TRANSCRIPT.split("\n").slice(0, 5).join("\n") + "\n");
  assert.equal(agyPassiveRead(prompt).activity?.state, "working");
  const cancelled = transcriptFile("cancelled");
  assert.equal(agyPassiveRead(cancelled).activity?.state, "idle");
});

test("agy's context windows: 1,048,576 for Gemini, 1,000,000 for Claude through agy", () => {
  assert.equal(agyContextWindowSize("gemini-4-neon-high"), 1_048_576);
  assert.equal(agyContextWindowSize("claude-sonnet-5-5-medium"), 1_000_000);
});

test("detection recognises agy and treats its own subcommands as background", () => {
  assert.deepEqual(geminiDetect.commands, ["agy"]);
  for (const sub of ["acp", "models", "usage", "login", "update"]) {
    assert.ok(geminiDetect.background?.subcommands?.includes(sub), sub);
  }
});

test("the model catalog reads `agy models` and collapses effort-suffixed rows into base models", () => {
  const stdout = [
    "Fetching available models...",
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
    "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
    "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
    "not a row",
    "",
  ].join("\n");
  assert.deepEqual(parseAgyModels(stdout).map((c) => [c.id, c.label, c.contextWindow]), [
    ["gemini-4-neon", "Gemini 4 Neon", 1_048_576],
    ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)", 1_048_576],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5", 1_000_000],
  ]);
  assert.equal(HARNESSES.gemini.models.shipped, AGY_SHIPPED_MODELS);
  assert.ok(AGY_SHIPPED_MODELS.every((model) => !model.id.startsWith("gemini-2")), "shipped ids are agy's, not Gemini CLI's");
  assert.ok(
    AGY_SHIPPED_MODELS.every((model) => !/-(?:low|medium|high|xhigh|max)$/i.test(model.id)),
    "shipped agy ids do not embed effort suffixes",
  );
});

test("discoverAgyModels: signed out -> unavailable, listed -> deduplicated choices, missing or slow -> failure", async () => {
  const ok = { stderr: "", outcomeUnknown: false, overflowed: false };
  const listed = await discoverAgyModels("agy", {
    resolve: async () => "/bin/agy",
    exec: async (_bin, args) => {
      assert.deepEqual(args, ["models"]);
      return { ...ok, stdout: "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\n", code: 0 };
    },
  });
  assert.equal(listed.ok, true);
  if (listed.ok) assert.deepEqual(listed.choices.map((c) => [c.id, c.label]), [["gemini-4-neon", "Gemini 4 Neon"]]);

  const signedOut = await discoverAgyModels("agy", {
    resolve: async () => "/bin/agy",
    exec: async () => ({ ...ok, stdout: "", stderr: "Not signed in. Run agy acp --login", code: 1 }),
  });
  assert.deepEqual(signedOut, { ok: false, problem: "unavailable" });
  assert.deepEqual(await discoverAgyModels("agy", { resolve: async () => null }), { ok: false, problem: "process_failed" });
  const slow = await discoverAgyModels("agy", {
    resolve: async () => "/bin/agy",
    exec: async () => ({ ...ok, stdout: "", code: 124, outcomeUnknown: true }),
  });
  assert.deepEqual(slow, { ok: false, problem: "timeout" });
});

test("Gemini is SDK-only on agy: no terminal runtime, no hooks, no terminal resume, no chat-file usage", () => {
  const caps = capabilitiesFor("gemini");
  assert.deepEqual(caps.runtimes, ["sdk"]);
  assert.deepEqual(caps.interrupt?.runtimes, ["sdk"]);
  assert.equal(caps.resumes, false, "no command-line resume: agy reopens a conversation through the driver, never in a terminal");
  assert.equal(caps.mcp, null, "no `gemini mcp add` integration");
  assert.deepEqual(caps.standingInstructions?.outOfBand, { sdk: "agy-system-prompt-append" });
  assert.deepEqual(caps.permissionModes?.pickable, ["default", "acceptEdits", "plan", "auto", "bypassPermissions"]);
  assert.deepEqual(caps.multiRepoDispatch, { kind: "session-field", field: "additionalDirectories", sdk: true });
  assert.equal(HARNESSES.gemini.hooks, null);
  assert.equal(HARNESSES.gemini.tui, null);
  assert.equal(HARNESSES.gemini.resume, null);
  assert.equal(HARNESSES.gemini.usage, null);
  assert.equal(HARNESSES.gemini.sdk?.answersRequests, true);
  assert.equal(AGENT_IDENTITY.gemini.label, "Gemini (Antigravity)");
});

test("a saved terminal runtime for Gemini is read as sdk, and says so", () => {
  assert.deepEqual(resolveSessionRuntime("gemini", "terminal"), { runtime: "sdk", unknown: null, unsupported: "terminal" });
  assert.deepEqual(resolveSessionRuntime("gemini", "sdk"), { runtime: "sdk", unknown: null, unsupported: null });
  assert.deepEqual(resolveSessionRuntime("gemini", "nonsense"), { runtime: "sdk", unknown: "nonsense", unsupported: null });
  // Every other harness still falls back to its terminal.
  assert.equal(resolveSessionRuntime("claude", "nonsense").runtime, "terminal");
});

test("persisted ids stay: the retired standing mechanism and the gemini executable are kept, the new one appended", () => {
  const mechanisms = STANDING_INSTRUCTIONS_MECHANISMS as readonly string[];
  assert.ok(mechanisms.includes("gemini-home-memory"));
  assert.equal(mechanisms.at(-1), "agy-system-prompt-append");
  assert.ok((EXECUTABLE_IDS as readonly string[]).includes("gemini"));
  assert.ok((EXECUTABLE_IDS as readonly string[]).includes("agy"));
});

test("preview flag capability gate hides Gemini when off and retains saved values cleanly", () => {
  assert.equal(capabilitiesFor("gemini").previewFlag, GEMINI_INTEGRATION_FLAG_ID);
  assert.equal(capabilitiesFor("claude").previewFlag, null);
  assert.equal(visibleAgentTypes(false).includes("gemini"), false);
  assert.equal(visibleAgentTypes(true).includes("gemini"), true);
  assert.equal(pickableAgentTypes(false, "gemini").includes("gemini"), true);
  assert.equal(pickableAgentTypes(false, "claude").includes("gemini"), false);
  assert.match(harnessUnavailableWhy("gemini", false) ?? "", /gemini-integration/);
  assert.equal(harnessUnavailableWhy("gemini", true), null);
  assert.deepEqual(portableEffortLevels(visibleAgentTypes(false)), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(portableEffortLevels(visibleAgentTypes(true)), ["low", "medium", "high"]);
});

test("agy offers xhigh on Neon and Hydrogen, no effort on Orchestrator, and common levels elsewhere", () => {
  const effort = capabilitiesFor("gemini").effort!;
  assert.deepEqual(effort.launchArgs("high"), []);
  for (const model of ["gemini-4-neon", "gemini-4-neon-low", "gemini-4-hydrogen", "gemini-4-hydrogen-high"]) {
    assert.deepEqual(effort.levelsFor(model), ["low", "medium", "high", "xhigh"]);
  }
  for (const model of [null, "gemini-4-carbon", "gemini-4-carbon-medium", "claude-sonnet-5-5", "claude-sonnet-5-5-low"]) {
    assert.deepEqual(effort.levelsFor(model), ["low", "medium", "high"]);
  }
  for (const model of ["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator-argon"]) {
    assert.deepEqual(effort.levelsFor(model), []);
  }
});

test("normalizeHarnessModelSelection splits legacy effort-suffixed Gemini ids without overriding explicit effort", () => {
  assert.deepEqual(normalizeHarnessModelSelection("gemini", "gemini-4-neon-high", null), {
    model: "gemini-4-neon",
    effort: "high",
  });
  assert.deepEqual(normalizeHarnessModelSelection("gemini", "gemini-4-neon-high", "low"), {
    model: "gemini-4-neon",
    effort: "low",
  });
  assert.deepEqual(normalizeHarnessModelSelection("gemini", "gemini-4-carbon-xhigh", null), {
    model: "gemini-4-carbon",
    effort: null,
  });
  assert.deepEqual(normalizeHarnessModelSelection("gemini", "gemini-pro-orchestrator-neon", null), {
    model: "gemini-pro-orchestrator-neon",
    effort: null,
  });
  assert.deepEqual(normalizeHarnessModelSelection("claude", "claude-opus-5-5", "high"), {
    model: "claude-opus-5-5",
    effort: "high",
  });
});
