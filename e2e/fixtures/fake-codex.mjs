#!/usr/bin/env node
if (process.env.CODEX_HOME?.endsWith("/credentials") && process.env.CODEX_HOME.includes("/mission-repository-workload-")) {
  const { runFakeRepositoryReview } = await import("./fake-repository-review.mjs");
  await runFakeRepositoryReview("codex", process.argv.slice(2));
  await new Promise(resolve => process.stdout.write("", resolve));
  process.exit(0);
}

/**
 * A stand-in for the `codex` binary, speaking enough of `codex app-server` for the daemon's
 * Codex SDK driver to bind a thread, run turns, and go idle.
 *
 * The Codex sibling of `fake-claude.mjs`, and it exists for the same reason: nothing in
 * `src/` talks to a model API directly, so redirecting the binary is the whole cost dam.
 * `spawnAppServer` runs `<bin> app-server [...-c overrides]`, which is why the first argv
 * word is asserted below rather than assumed.
 *
 * WHY THIS FILE IS NOT `.mjs` AT THE PATH IT RUNS FROM
 * Unlike the Claude fake, nothing here re-spawns through the vendored SDK's extension
 * sniffing - `spawnAppServer` execs the resolved path directly. `writeFakeAgents` still
 * copies it to an extension-less path for symmetry with its sibling, and the shebang picks
 * the interpreter either way.
 *
 * THE TWO WIRES
 * 1. CONTROL: JSON-RPC 2.0 over stdio, one JSON object per line, both directions
 *    (`src/server/harness/codex/sdk-deps.ts`). `AppServerClient` correlates on `id`, and it
 *    does not require the server to echo `jsonrpc`, though this writes it anyway.
 * 2. TRANSCRIPT: the conversation the dashboard renders is NOT on that wire. It is the
 *    rollout JSONL this file writes, whose path is handed back from `thread/start` as
 *    `thread.path` and reaches the card through the driver's `bound` event. A fake that
 *    only answered the control wire would produce a live, correctly-modelled, permanently
 *    empty conversation - so writing that file is half of what this does.
 *
 * WHAT THE DRIVER ACTUALLY READS
 *   - `initialize`            -> handshake, result ignored
 *   - `thread/start`          -> binds: thread.id becomes agentSessionId, thread.path the rollout
 *   - `turn/start`            -> the response's turn.id is recorded BEFORE its root-turn notifications
 *   - `turn/started`          -> card goes working
 *   - `turn/completed`        -> `turn_done`, card goes idle
 *   - `thread/status/changed` -> the idle backstop, redundant with turn/completed by design
 * Every notification is matched on `params.threadId` (`isCurrentThread`), so all of them
 * carry it.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fixtureSplitAnswer } from "./voice-split-answer.ts";

/** Stable per fake process, so one spec can hold two independent Codex sessions at once. */
const DEFAULT_THREAD_ID = `01999999-0000-7000-8000-${String(process.pid).padStart(12, "0").slice(-12)}`;
const THREAD_ID = process.env.MC_E2E_CODEX_THREAD_ID ?? DEFAULT_THREAD_ID;
const MODEL = "gpt-5-codex-e2e-mock";
const HELD_TURN = "hold the current turn open";
const FINAL_ANSWER_HELD_TURN = "hold the current turn open and finish with only a final answer";
/**
 * How long `HELD_TURN` keeps a turn open.
 *
 * Overridable because one spec needs a genuinely long working stretch: proving a pending
 * reasoning effort survives the ACTIVE turn's own metadata means watching several rollout
 * refreshes go by while that turn is still running, and five seconds is not enough room to
 * see three of them and still finish. Every other spec keeps the shipped value.
 */
const HELD_TURN_MS = Number(process.env.MC_E2E_CODEX_HELD_TURN_MS ?? 5_000);
/** A longer hold, for a spec that queues two messages behind a busy turn. */
const REVIEW_HELD_TURN = "hold the current turn open for queued review setup";
const REVIEW_HELD_TURN_MS = 15_000;
/** A restart spec can hold thread/resume until it creates this file. Unset, resume is immediate. */
const RESUME_RELEASE_FILE = process.env.MC_E2E_CODEX_RESUME_RELEASE_FILE;
/**
 * The reasoning effort this Codex records in its rollout, or unset for the default fake.
 *
 * Everything this flag turns on is a rollout record real Codex always writes and this fake
 * did not: a `turn_context` per turn (model + effort + an ISO timestamp, which is the
 * `effortRevision` the daemon orders reads by) and `token_count` events while a turn runs.
 * It is a FLAG rather than the default because those two records are exactly what makes a
 * card grow a model pill, an effort chip and a context meter - so switching them on for
 * every spec would change what every other spec's session looks like. Off, this file writes
 * the same bytes it always did.
 */
const RECORDED_EFFORT = process.env.MC_E2E_CODEX_EFFORT ?? null;
/**
 * Write prose as `item_completed` records rather than `user_message` / `agent_message`.
 *
 * Codex CLI 0.153.4 moved the rollout records that carry a conversation. A top-level
 * thread no longer writes `event_msg/user_message` and `event_msg/agent_message`; it writes
 * `event_msg/item_completed` carrying an `item` whose `type` is `UserMessage` or
 * `AgentMessage`. Its tool calls are UNCHANGED - still `response_item/custom_tool_call` -
 * which is what made the regression this flag exists for so confusing to meet: a session
 * rendered its run of commands and nothing else, because only the prose records had moved.
 *
 * A FLAG rather than the default, and it will stay one, because both shapes are live in the
 * SAME CLI version: 0.153.4 still writes the old records for a subagent thread (measured
 * against `~/.codex/sessions` - `thread_source: guardian_review`), so a reader that handles
 * only the new names is the same bug facing the other way. Off, this file writes the bytes
 * it always did, and every other spec keeps covering the old shape for real.
 */
const ITEM_EVENTS = process.env.MC_E2E_CODEX_ITEM_EVENTS === "1";
const CONTEXT_WINDOW = 272_000;
const LATE_CHILD_THREAD_ID = `01999999-1111-7000-8000-${String(process.pid).padStart(12, "0").slice(-12)}`;
const SEE_WORK_TOUR_MARKER = "[Mission Control See the work tour demo]";
/**
 * The prompt that leaves a RUN of executed commands in the rollout.
 *
 * Deliberately the same constant `fake-claude.mjs` answers, because the claim the terminal
 * rendering makes is agent-independent: a stretch of commands is ONE record whoever ran them.
 * One probe, two harnesses, and a spec that can assert the same three commands on both.
 *
 * The records are the shape a real rollout writes, which is the part that matters - measured
 * against `~/.codex/sessions`, a working stretch reads:
 *
 *   event_msg/agent_message          <- the preamble prose
 *   response_item/custom_tool_call   <- the commands, as their OWN records
 *   response_item/custom_tool_call_output
 *   response_item/reasoning
 *   response_item/custom_tool_call
 *
 * so the `reasoning` and `custom_tool_call_output` records are written here too. They carry no
 * message and must not break the run apart; a fake that omitted them could not tell a reader
 * that folds correctly from one that only looks like it does.
 */
const TOOL_RUN_TURN = "E2E_TERMINAL_RUN";
/**
 * The commands the run executes, as Codex really records them.
 *
 * Not a bare command string: the `exec` tool takes a freeform script, so the command sits
 * inside a `tools.exec_command({...})` call, and in the object-literal form (unquoted key)
 * that a rollout actually contains. Reading the command back out of this wrapper is the other
 * half of what the terminal record has to get right - a fake that passed `{"command": "..."}`
 * would prove nothing, because that shape already worked.
 */
const RUN_COMMANDS = [
  "rg PersonaDirective src test",
  "git status --short",
  "sed -n '1,40p' src/server/registry.ts",
];

/** The prompt whose turn emits a lifecycle-only failure: `task_complete.error`, no agent message. */
const FAILING_TURN = "E2E_CODEX_TURN_FAILS";
const FAILURE_SENTENCE =
  "The 'gpt-6-e2e' model requires a newer version of Codex. Please upgrade and try again.";

const recordDir = process.env.MC_E2E_RECORD_DIR;
if (recordDir) {
  mkdirSync(join(recordDir, "codex"), { recursive: true });
  writeFileSync(
    join(recordDir, "codex", `invocation-${Date.now()}-${process.pid}.json`),
    JSON.stringify({
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      residentStateDir: process.env.RESIDENT_STATE_DIR ?? null,
      // The variable a real `codex app-server` turns into the header of an MCP server whose
      // config maps one to it (`env_http_headers`).
      listedEnvironmentMatches: process.env.E2E_LISTED_TOKEN === "synthetic-profile-credential",
      unlistedEnvironmentAbsent: process.env.E2E_UNLISTED_TOKEN === undefined,
      workUnitId: process.env.WORK_UNIT_ID ?? null,
      // The home it was started with: a session-scoped skills launch names its private one.
      codexHome: process.env.CODEX_HOME ?? null,
      codexSqliteHome: process.env.CODEX_SQLITE_HOME ?? null,
    }, null, 2),
  );
}

/** Set once this app-server has opened a thread, so a later call can say what preceded it. */
let threadOpened = false;

function recordResumePhase(phase) {
  if (!recordDir) return;
  writeFileSync(
    join(recordDir, "codex", `resume-${phase}.json`),
    JSON.stringify({ phase, threadId: THREAD_ID, at: Date.now() }, null, 2),
  );
}

/**
 * The rows `model/list` answers with, shaped as codex-cli 0.146.0 returns them.
 *
 * Deliberately includes the current default plus two discovered-only fixtures and a hidden
 * row. `gpt-5.4` and `gpt-5.4-mini` are the two
 * models the discovery fixture offers that Mission Control's shipped catalog does not. That
 * is the gap live discovery exists to close, so a spec that finds them in the picker has
 * proved the list came from here rather than from `MODEL_CATALOG`.
 */
const CATALOG_ROWS = [
  // Opt-in discovery row: profile tests must see an unpriced normal choice before selection.
  ...(process.env.MC_E2E_CODEX_UNPRICED_CATALOG === "1"
    ? [["gpt-e2e-unpriced-live", "Unpriced live model", "Discovered test model.", false]]
    : []),
  ["gpt-6-astra", "GPT-6-Astra", "Our most capable model for complex, demanding work.", false],
  ["gpt-6.1-terra", "GPT-6.1 Terra", "Balanced agentic work.", false],
  ["gpt-6-sol", "GPT-6-Sol", "Strong model for complex coding and agentic workflows.", false],
  ["gpt-6-luna", "GPT-6-Luna", "Efficient model for focused tasks.", false],
  ["gpt-5.6-sol", "GPT-5.6-Sol", "Reliable agentic workhorse for everyday tasks.", false],
  ["gpt-5.6-terra", "GPT-5.6-Terra", "Balanced agentic coding model.", false],
  ["gpt-5.6-luna", "GPT-5.6-Luna", "Fast and affordable agentic coding model.", false],
  ["gpt-5.5", "GPT-5.5", "Proven previous-generation model.", false],
  ["gpt-5.4", "GPT-5.4", "Strong model for everyday coding.", false],
  ["gpt-5.4-mini", "GPT-5.4-Mini", "Small, fast, and cost-efficient model.", false],
  ["gpt-5.6-e2e-hidden", "GPT-5.6 Hidden", "Never offered in a picker.", true],
];

function catalogRow([id, displayName, description, hidden]) {
  return {
    id,
    model: id,
    upgrade: null,
    upgradeInfo: null,
    availabilityNux: null,
    displayName,
    description,
    hidden,
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
      { reasoningEffort: "medium", description: "Balances speed and reasoning depth" },
    ],
    defaultReasoningEffort: "medium",
    inputModalities: ["text", "image"],
    supportsPersonality: false,
    additionalSpeedTiers: [],
    serviceTiers: [],
    defaultServiceTier: null,
    isDefault: id === "gpt-6-astra",
  };
}

const NEW_SOL_ROWS = [
  ["gpt-6.10-sol", "GPT-6.10 Sol", "Newest visible Sol.", false],
  ["gpt-6.2-sol", "GPT-6.2 Sol", "Previous Sol.", false],
  ["gpt-7-sol", "GPT-7 Sol", "Hidden successor.", true],
];

/**
 * Whether the next catalog probe succeeds, read per request from a control file.
 *
 * A file rather than an env var so a spec can change it and restart the daemon, exactly as
 * the Pi fake does. A missing control is a FAILURE: an accidentally unconfigured fixture
 * must not read as a working provider boundary.
 */
function catalogMode() {
  try {
    return readFileSync(process.env.MC_E2E_CODEX_CATALOG_CONTROL, "utf8").trim();
  } catch {
    return "failure";
  }
}

/** The catalog probe's own record, kept apart from session invocations. */
function recordCatalogProbe(params) {
  if (!recordDir) return;
  mkdirSync(join(recordDir, "codex-models"), { recursive: true });
  writeFileSync(
    join(recordDir, "codex-models", `probe-${Date.now()}-${process.pid}.json`),
    JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), params }, null, 2),
  );
}

function workflowImageManifest(prompt) {
  const lines = prompt.split("\n");
  const start = lines.findIndex((line) => /^`{3,}workflow-image-manifest-untrusted$/.test(line));
  if (start < 0) return [];
  const fence = lines[start].match(/^`+/)?.[0] ?? "```";
  const end = lines.indexOf(fence, start + 1);
  if (end < 0) return [];
  try {
    const parsed = JSON.parse(lines.slice(start + 1, end).join("\n"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Identify the MIME from the pixels Codex received, independently of the prompt manifest. */
function rasterMimeType(bytes) {
  const ascii = (offset, value) => bytes.subarray(offset, offset + value.length).toString("ascii") === value;
  if (
    bytes.length >= 8
    && bytes[0] === 0x89
    && ascii(1, "PNG\r\n\x1a\n")
  ) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  return null;
}

/**
 * The voice-routing job (voice Phase 4): every question answered, deterministically. A split
 * question is "split" when the speech turns to the second name with a comma ("…, and Alice,
 * review the PR"), else "mention"; any other question is "not sure".
 */
function voiceRoutingAnswer(prompt) {
  const answers = {};
  const speech = new Map();
  for (const [, names, text] of prompt.matchAll(/^Speech for (q\d+(?:, q\d+)*): (".*")$/gm)) {
    for (const id of names.split(", ")) speech.set(id, JSON.parse(text));
  }
  for (const block of prompt.split(/\n(?=Question q\d+ \()/)) {
    const head = /^Question (q\d+) \((who|split|option)\):/m.exec(block);
    if (!head) continue;
    const text = speech.get(head[1]) ?? "";
    const choice = head[2] === "split" ? fixtureSplitAnswer(block, text, prompt, head[1]) : "not sure";
    answers[head[1]] = { choice, confidence: choice === "not sure" ? 0 : 0.99 };
  }
  return JSON.stringify({ answers });
}

function codexWorkflowAnswer(prompt) {
  if (prompt.includes("You settle doubts in voice commands")) return voiceRoutingAnswer(prompt);
  if (process.env.MC_E2E_BACKGROUND_EFFORT === "1" && prompt.startsWith("You name coding tasks")) {
    return JSON.stringify({ title: "Verify background reasoning" });
  }
  if (prompt.includes("E2E_FAIL_VERDICT")) {
    return JSON.stringify({
      verdict: "fail",
      summary: "Deterministic Codex e2e objection",
      requestedChanges: [{
        basis: "substantive",
        title: "E2E Codex requested change",
        rationale: "This Codex reviewer is scripted to object",
        evidence: [{ kind: "goal", quote: "deterministic e2e evidence" }],
      }],
      confidence: 0.9,
    });
  }
  if (prompt.includes("E2E_PASS_VERDICT")) {
    return JSON.stringify({
      verdict: "pass",
      summary: "Deterministic Codex e2e approval",
      approvalDetails: { reason: "This Codex reviewer received native image pixels", evidence: [] },
      confidence: 0.9,
    });
  }
  return "E2E Codex Mock";
}

/**
 * `codex login status`, which the daemon runs before a resident launch on Codex. With the spec's
 * `codex-logged-out` marker in the record dir it answers as the real CLI does when signed out.
 * Without it the fake keeps its old answer (an unexpected-arguments failure below), which the
 * daemon reads as "cannot tell" and never as signed out, so no other spec changes.
 */
if (process.argv[2] === "login" && process.argv[3] === "status"
    && recordDir !== undefined && existsSync(join(recordDir, "codex-logged-out"))) {
  process.stderr.write("Not logged in\n");
  process.exit(1);
}

// One opt-in private form fallback. All other specs keep the usual failed probe.
if (existsSync(join(homedir(), "form-fallback"))) {
  if (process.argv[2] === "login" && process.argv[3] === "status") {
    process.stdout.write("Logged in using ChatGPT\n");
    process.exit(0);
  }
  if (process.argv.slice(2).join(" ") === "debug models --bundled") {
    process.stdout.write(JSON.stringify({ models: [{ slug: "gpt-6-luna" }] }));
    process.exit(0);
  }
}

/** The workflow provider path is `codex exec --image ... -`, not the live app-server wire. */
if (process.argv[2] === "exec") {
  await new Promise((done) => {
    const imagePaths = [];
    for (let index = 3; index < process.argv.length; index++) {
      if (process.argv[index] === "--image" && process.argv[index + 1]) {
        imagePaths.push(process.argv[++index]);
      }
    }
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", async () => {
      const prompt = Buffer.concat(chunks).toString("utf8");
      if (prompt.includes("E2E_PERSONA_CONNECTION_LOST")) {
        process.stdout.write(JSON.stringify({ type: "turn.failed", error: { message: "Connection reset: fixture provider" } }) + "\n");
        process.exitCode = 1;
        done();
        return;
      }
      if (prompt.includes("fallback fixture") && existsSync(join(homedir(), "form-fallback"))) {
        writeFileSync(join(homedir(), "form-codex-turn"), prompt);
        while (!existsSync(join(homedir(), "form-release"))) await new Promise(resolve => setTimeout(resolve, 25));
        const text = JSON.stringify({ set: { intent: "Old draft", labels: "auth" }, unsure: [],
          submitIntent: { wants: false, confidence: 0 } });
        for (const frame of [{ type: "thread.started", thread_id: THREAD_ID },
          { type: "item.completed", item: { type: "agent_message", text } },
          { type: "turn.completed", usage: { input_tokens: 12, output_tokens: 7 } }]) {
          process.stdout.write(JSON.stringify(frame) + "\n");
        }
        done();
        return;
      }
      const manifest = workflowImageManifest(prompt);
      const observed = imagePaths.map((path) => {
        const bytes = readFileSync(path);
        return {
          mimeType: rasterMimeType(bytes),
          bytes: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        };
      });
      const valid = manifest.length === observed.length && observed.every((image, index) =>
        image.bytes === manifest[index]?.bytes
        && image.sha256 === manifest[index]?.sha256
        && image.mimeType === manifest[index]?.mimeType);
      if (recordDir && manifest.length > 0) {
        writeFileSync(
          join(recordDir, "codex", `workflow-image-boundary-${Date.now()}-${process.pid}.json`),
          JSON.stringify({ valid, manifest, observed, imagePathCount: imagePaths.length }, null, 2),
        );
      }
      if (!valid) {
        process.stderr.write("fake-codex: workflow image bytes did not match --image inputs (MIME or digest)\n");
        process.exitCode = 1;
        done();
        return;
      }
      process.stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: "fake-workflow-codex" })}\n`);
      process.stdout.write(`${JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: codexWorkflowAnswer(prompt) },
      })}\n`);
      process.stdout.write(`${JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 120, cached_input_tokens: 0, output_tokens: 40 },
      })}\n`);
      done();
    });
    process.stdin.resume();
  });
  process.exit(process.exitCode ?? 0);
}

if (process.env.MC_E2E_CODEX_OAUTH_MCP === "1" && process.argv.slice(2).join(" ") === "mcp list --json") {
  process.stdout.write(JSON.stringify([{ name: "glean", auth_status: "o_auth" }]));
  process.exit(0);
}

// `spawnAppServer` is the only caller and it always leads with this word. Failing loudly
// here is what stops a future launch-path change from being absorbed as a silent no-op.
/**
 * The `features.<name>` and `web_search` launch flags, as the real app-server reports them in its
 * effective configuration: a system resident's sandboxed fallback checks they took hold.
 */
function sessionFlagConfig() {
  const features = {};
  const tools = {};
  let webSearch;
  const argv = process.argv.slice(2);
  for (let index = 0; index < argv.length - 1; index++) {
    if (argv[index] !== "-c") continue;
    const flag = argv[index + 1];
    const feature = /^features\.([A-Za-z0-9_]+)=(true|false)$/.exec(flag);
    if (feature) features[feature[1]] = feature[2] === "true";
    const approval = /^mcp_servers\.mission-control\.tools\.(\w+)\.approval_mode="approve"$/.exec(flag);
    if (approval) tools[approval[1]] = { approval_mode: "approve" };
    const search = /^web_search="([a-z]+)"$/.exec(flag);
    if (search) webSearch = search[1];
  }
  return {
    ...(Object.keys(features).length > 0 ? { features } : {}),
    ...(Object.keys(tools).length ? { mcp_servers: { "mission-control": { tools } } } : {}),
    ...(webSearch ? { web_search: webSearch } : {}),
  };
}

if (process.argv[2] !== "app-server") {
  process.stderr.write(`fake-codex: expected "app-server", got ${JSON.stringify(process.argv.slice(2))}\n`);
  process.exit(1);
}

// --- the rollout the dashboard actually renders ---------------------------------------

// HOME is the isolated daemon home under this suite (see `fixtures/daemon.ts`), so this is
// the real `~/.codex/sessions/...` layout without touching an operator's own.
const now = new Date();
const stamp = now.toISOString().replace(/[:.]/g, "-");
const rolloutDir = join(
  homedir(),
  ".codex",
  "sessions",
  String(now.getUTCFullYear()),
  String(now.getUTCMonth() + 1).padStart(2, "0"),
  String(now.getUTCDate()).padStart(2, "0"),
);
mkdirSync(rolloutDir, { recursive: true });
const rolloutPath = join(rolloutDir, `rollout-${stamp}-${THREAD_ID}.jsonl`);

/**
 * The head line every Codex reader keys on.
 *
 * `codexTranscript.locate` trusts a driver-reported `transcriptPath` only after
 * `rolloutBelongsToSession` re-reads this record and finds BOTH the cwd and the session id
 * matching the card. Written before `thread/start` answers, because the `bound` event that
 * carries the path is processed the moment it does.
 */
writeFileSync(
  rolloutPath,
  `${JSON.stringify({
    timestamp: now.toISOString(),
    type: "session_meta",
    payload: {
      id: THREAD_ID,
      timestamp: now.toISOString(),
      cwd: process.cwd(),
      source: "app-server",
      thread_source: "user",
      cli_version: "e2e-mock",
    },
  })}\n`,
);

function appendRolloutEvent(payload) {
  appendFileSync(
    rolloutPath,
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      type: "event_msg",
      payload,
    })}\n`,
  );
}

/** Distinguishes one `item_completed` item from the next, as a real rollout's ids do. */
let itemSeq = 0;

/**
 * One prose record, in whichever of Codex's two shapes `ITEM_EVENTS` selects.
 *
 * The content element's `type` really does differ in case between the two items -
 * `AgentMessage` writes `Text`, `UserMessage` writes `text` - so both are reproduced
 * verbatim here. A fake that spelled them alike would let a reader that gates on the
 * element type pass, and real Codex would still drop half the conversation.
 */
function appendRollout(type, message) {
  if (!ITEM_EVENTS) {
    appendRolloutEvent({ type, message });
    return;
  }
  const agent = type === "agent_message";
  appendRolloutEvent({
    type: "item_completed",
    thread_id: THREAD_ID,
    item: agent
      ? {
          type: "AgentMessage",
          id: `msg-${THREAD_ID}-${itemSeq++}`,
          content: [{ type: "Text", text: message }],
          phase: "commentary",
        }
      : {
          type: "UserMessage",
          id: `um-${THREAD_ID}-${itemSeq++}`,
          content: [{ type: "text", text: message, text_elements: [] }],
        },
  });
}

/**
 * The record `parseRolloutMeta` reads a model, an effort and an effort REVISION off.
 *
 * Codex appends one per turn, which is what makes "has a turn started since?" answerable at
 * all: its `timestamp` is the only ordering token the daemon has, and a turn already running
 * never gets a second one. Written at the top of each turn, from the effort that turn was
 * STARTED with - `turn/steer` carries no effort, so a steered follow-up leaves this alone.
 */
function appendTurnContext(effort, model) {
  appendFileSync(
    rolloutPath,
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      type: "turn_context",
      payload: { cwd: process.cwd(), model, effort, summary: "auto" },
    })}\n`,
  );
}

/**
 * The usage record a running turn keeps appending.
 *
 * The reason this fake writes it at all: it moves `SessionMeta.updatedAt` and the context
 * meter WITHOUT a new `turn_context` behind it, which is precisely the refresh that used to
 * throw away a pending effort selection. A spec cannot meet that case without these.
 */
function appendTokenCount(tokens) {
  appendFileSync(
    rolloutPath,
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { total_tokens: tokens },
          model_context_window: CONTEXT_WINDOW,
        },
      },
    })}\n`,
  );
}

/** One `response_item` record, the envelope every non-`event_msg` rollout record wears. */
function appendItem(payload) {
  appendFileSync(
    rolloutPath,
    `${JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload })}\n`,
  );
}

/**
 * One executed command, with the records a real rollout surrounds it with.
 *
 * The reasoning record leads and the output record trails, which is the order Codex writes and
 * the order that matters here: both sit BETWEEN two commands of the same run.
 */
function appendCommand(turnId, index, command) {
  const callId = `call-${turnId}-${index}`;
  appendItem({ type: "reasoning", summary: [], content: [] });
  appendItem({
    type: "custom_tool_call",
    call_id: callId,
    name: "exec",
    arguments: `const r = await tools.exec_command({\n  cmd: ${JSON.stringify(command)},\n  workdir: ${JSON.stringify(process.cwd())},\n});\ntext(r.output);\n`,
  });
  appendItem({ type: "custom_tool_call_output", call_id: callId, output: "mock output" });
}

// --- the control wire -----------------------------------------------------------------

function write(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

const respond = (id, result) => write({ jsonrpc: "2.0", id, result });
const respondError = (id, code, message) => write({ jsonrpc: "2.0", id, error: { code, message } });
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });

/** A Turn, in the shape `TurnStartedNotification` and `TurnCompletedNotification` carry. */
const turnOf = (id, status) => ({ id, items: [], itemsView: "full", status });

/**
 * The sandbox policy a thread reports for the mode it was opened with, as the real app-server
 * answers: a `read-only` thread reports no network, and a thread opened with no mode the
 * operator's default (`workspaceWrite` here). Copilot's fallback refuses any other answer.
 */
function reportedSandbox(mode) {
  if (mode === "read-only") return { type: "readOnly", networkAccess: false };
  if (mode === "danger-full-access") return { type: "dangerFullAccess" };
  if (mode === "workspace-write") {
    const key = "sandbox_workspace_write.writable_roots=";
    const roots = process.argv.find(arg => arg.startsWith(key))?.slice(key.length);
    return { type: "workspaceWrite", networkAccess: false, writableRoots: JSON.parse(roots ?? "[]") };
  }
  return { type: "workspaceWrite" };
}

function thread(status) {
  return {
    id: THREAD_ID,
    sessionId: THREAD_ID,
    forkedFromId: null,
    parentThreadId: null,
    preview: "",
    ephemeral: false,
    modelProvider: "openai",
    createdAt: Math.floor(Date.now() / 1000),
    updatedAt: Math.floor(Date.now() / 1000),
    recencyAt: null,
    status,
    path: rolloutPath,
    cwd: process.cwd(),
    cliVersion: "e2e-mock",
    source: "appServer",
    threadSource: "user",
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    title: null,
    turns: [],
  };
}

/**
 * The scripted reply, echoing its prompt so a spec sending several messages can tell the
 * replies apart - a constant would pass even if only the first turn ever rendered.
 */
const replyTo = (prompt) => `Mock reply to: ${prompt}`;

let turnSeq = 0;
/** The turn being held open, if any, and every prompt it has absorbed. */
let openTurn = null;

const textOf = (input) =>
  (Array.isArray(input) ? input : [])
    .filter((part) => part?.type === "text")
    .map((part) => part.text)
    .join("\n");

function runTurn(turnId, input, effort, model) {
  const prompt = textOf(input);

  // Ahead of the user message, as Codex writes it: the turn's context is established
  // before its first item. `effort` is what THIS turn was started with, so a level chosen
  // while the previous turn was running first appears here.
  if (RECORDED_EFFORT) appendTurnContext(effort ?? RECORDED_EFFORT, model);
  if (prompt.includes("spoken adapter probe") || prompt.startsWith("Wait for the probe steer")) {
    appendRolloutEvent({ type: "task_started", turn_id: turnId });
  }
  appendRollout("user_message", prompt);
  notify("turn/started", { threadId: THREAD_ID, turn: turnOf(turnId, "inProgress") });
  notify("thread/status/changed", {
    threadId: THREAD_ID,
    status: { type: "active", activeFlags: [] },
  });

  const finish = (prompts, finalAnswerOnly = false, interrupted = false) => {
    clearInterval(openTurn?.usage);
    openTurn = null;
    for (const answered of prompts) appendRollout("agent_message", replyTo(answered));
    if (finalAnswerOnly) {
      // The production regression: app-server delivered the final response but neither of
      // its redundant lifecycle notifications reached Mission Control. `final_answer` is
      // itself a root-turn completion signal, so the driver must release the outbox from
      // this frame alone.
      notify("item/completed", {
        threadId: THREAD_ID,
        turnId,
        completedAtMs: Date.now(),
        item: {
          type: "agentMessage",
          id: `message-${turnId}`,
          text: replyTo(prompts.at(-1)),
          phase: "final_answer",
          memoryCitation: null,
        },
      });
      return;
    }
    if (interrupted) {
      // Real Codex writes lifecycle only for an interrupt. There is deliberately no
      // user_message beside this record: the product's transcript adapter is responsible
      // for projecting it into the same visible marker Claude writes itself.
      appendRolloutEvent({
        type: "turn_aborted",
        turn_id: turnId,
        reason: "interrupted",
        completed_at: Math.floor(Date.now() / 1000),
      });
    }
    // ONE completion, however many prompts the turn absorbed - a steer joins the turn that
    // is running rather than creating another completion to wait for.
    notify("turn/completed", {
      threadId: THREAD_ID,
      turn: turnOf(turnId, interrupted ? "interrupted" : "completed"),
    });
    // The backstop the driver deliberately keeps: both fire today, in this order, and
    // `finishTurn` is idempotent.
    notify("thread/status/changed", { threadId: THREAD_ID, status: { type: "idle" } });
  };
  // Use the actual launch registration and stdio server, never a direct daemon request.
  if (prompt.startsWith("E2E_COPILOT_CALL ")) {
    void (async () => {
      const { codexDescriptor, stdioBridge } = await import("./spoken-reply-probe.mjs");
      const { name, arguments: args } = JSON.parse(prompt.slice("E2E_COPILOT_CALL ".length));
      const descriptor = codexDescriptor();
      if (descriptor.tools?.[name]?.approval_mode !== "approve") throw Error("Missing per-tool approval");
      const bridge = await stdioBridge(descriptor, name)();
      try {
        const result = JSON.parse(await bridge.call(args));
        appendRollout("agent_message", `Filed ${result.title} in the ${result.status}.`);
      } finally {
        await bridge.close();
      }
    })().catch(error => appendRollout("agent_message", "MCP call failed: " + error.message)).finally(() => finish([]));
    return;
  }
  const probeReply = (words, waitForInput) => {
    void (async () => {
      const { probeFinal, stdioBridge, codexDescriptor } = await import("./spoken-reply-probe.mjs");
      const text = await probeFinal(words, stdioBridge(codexDescriptor()), waitForInput);
      appendRolloutEvent({ type: "agent_message", message: text });
      appendRolloutEvent({ type: "task_complete", turn_id: turnId, last_agent_message: text });
      finish([]);
    })().catch(error => { appendRollout("agent_message", "Probe failed: " + error.message); finish([]); });
  };
  if (prompt.startsWith("Hold the spoken adapter probe")) {
    const input = Promise.withResolvers();
    const buffered = prompt.includes("with the next steer buffered");
    openTurn = { prompts: [], probeReply: buffered ? undefined : () => input.resolve() };
    probeReply(prompt, async instruction => {
      // The spec waits for this file to exist and reads it at once. Rename a finished file into
      // place so it never sees the empty file a plain write creates before its content lands.
      const recorded = join(recordDir, "codex", "before-late-steer.txt");
      writeFileSync(recorded + ".tmp", instruction);
      renameSync(recorded + ".tmp", recorded);
      if (buffered) {
        // The app-server records and acknowledges turn/steer normally. This inference
        // finishes using only its original input once the test observes that delivery.
        while (!existsSync(join(recordDir, "codex", "release-first-final"))) {
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        return false;
      }
      await input.promise;
      return true;
    });
    return;
  }
  if (prompt.startsWith("Wait for the probe steer")) {
    openTurn = { prompts: [], probeReply };
    return;
  }
  if (prompt.includes("spoken adapter probe")) {
    probeReply(prompt);
    return;
  }


  if (prompt.includes("E2E_CODEX_BACKGROUND_AGENTS")) {
    const children = ["e2e-scout", "e2e-reviewer"];
    for (const [index, child] of children.entries()) {
      notify("item/completed", { threadId: THREAD_ID, turnId, completedAtMs: Date.now(), item: {
        type: "collabAgentToolCall", id: `spawn-${child}`, tool: "spawnAgent", status: "completed",
        senderThreadId: THREAD_ID, receiverThreadIds: [child],
        prompt: index === 0 ? "Map the ledger" : "Review ledger tests", agentsStates: {},
      } });
      notify("thread/started", { thread: { ...thread(), id: child, parentThreadId: THREAD_ID,
        agentRole: index === 0 ? "explorer" : "reviewer", preview: "" } });
    }
    finish([prompt]);
    setTimeout(() => notify("item/completed", { threadId: THREAD_ID, turnId, completedAtMs: Date.now(), item: {
      type: "subAgentActivity", id: "review-done", kind: "completed",
      agentThreadId: children[1], agentPath: "/reviewer",
    } }), 1500);
    return;
  }

  if (prompt === FAILING_TURN) {
    appendRolloutEvent({
      type: "task_complete",
      turn_id: turnId,
      last_agent_message: null,
      error: {
        message: JSON.stringify({
          type: "error",
          status: 400,
          error: { type: "invalid_request_error", message: FAILURE_SENTENCE },
        }),
        codex_error_info: "other",
      },
    });
    // No prompts, so no `agent_message`. A failed turn still returns the session to idle.
    finish([]);
    return;
  }

  // A preamble, then a run of commands, then the echoed reply - the shape a real working
  // stretch has. The reply is written last for the same reason it is on the Claude side: its
  // arrival is what tells a spec the records above it have already reached the browser.
  if (prompt === TOOL_RUN_TURN) {
    appendRollout("agent_message", "Mock reply before the run");
    RUN_COMMANDS.forEach((command, index) => appendCommand(turnId, index, command));
    finish([prompt]);
    return;
  }

  // One deterministic busy window, the same contract `fake-claude.mjs` offers, so the
  // queued-turn specs can meet a genuinely busy driver on either harness. Ordinary prompts
  // still answer synchronously and keep every other spec's fast path.
  if (prompt === HELD_TURN) {
    const turnState = { prompts: [prompt] };
    notify("item/started", {
      threadId: THREAD_ID,
      turnId,
      startedAtMs: Date.now(),
      item: {
        type: "subAgentActivity",
        id: `subagent-${turnId}`,
        kind: "started",
        agentThreadId: LATE_CHILD_THREAD_ID,
        agentPath: "reviewer",
      },
    });
    // The running turn's own metadata, refreshing under a card that must not lose a
    // pending effort to it. Deliberately faster than the daemon's poll, so a spec sees
    // several distinct reads rather than one.
    if (RECORDED_EFFORT) {
      let used = 20_000;
      turnState.usage = setInterval(() => appendTokenCount((used += 9_000)), 700);
      turnState.usage.unref?.();
    }
    // The cancel handle and the completion the interrupt has to emit, held on the turn so
    // `turn/interrupt` can end it the way the real app-server does. Acknowledging that RPC
    // without ending the turn would leave the card working until this timer fired anyway,
    // and a spec asserting the interrupt landed would pass on a build where it never
    // reached the driver.
    turnState.timer = setTimeout(() => finish(turnState.prompts), HELD_TURN_MS);
    turnState.interrupt = () => {
      clearTimeout(turnState.timer);
      clearInterval(turnState.usage);
      // No agent message: the turn was cut off, so it never finished saying anything.
      finish([], false, true);
      setImmediate(() => {
        notify("item/started", {
          threadId: LATE_CHILD_THREAD_ID,
          turnId: `child-${turnId}`,
          startedAtMs: Date.now(),
          item: {
            type: "commandExecution",
            id: `late-child-command-${turnId}`,
            command: "npm test",
            cwd: process.cwd(),
            processId: null,
            source: "agent",
            status: "inProgress",
            commandActions: [],
            aggregatedOutput: null,
            exitCode: null,
            durationMs: null,
          },
        });
        if (recordDir) {
          writeFileSync(
            join(recordDir, "codex", `late-descendant-${Date.now()}-${process.pid}.json`),
            JSON.stringify({ threadId: LATE_CHILD_THREAD_ID, turnId }, null, 2),
          );
        }
      });
    };
    openTurn = turnState;
    return;
  }
  // The product-tour task asks a real model to pause before opening Mission Control's MCP
  // review channel. The browser spec posts the identical review-channel payload directly,
  // as the MCP bundle itself does, while this cost-free fake holds the agent lifecycle in a
  // genuine Working state long enough for the Board stop to observe it. Resolution and this
  // timer then converge on Idle without any model tokens.
  if (prompt.includes(SEE_WORK_TOUR_MARKER)) {
    const turnState = { prompts: [prompt] };
    turnState.timer = setTimeout(() => finish(turnState.prompts), HELD_TURN_MS);
    turnState.interrupt = () => {
      clearTimeout(turnState.timer);
      finish([], false, true);
    };
    openTurn = turnState;
    return;
  }
  if (prompt === FINAL_ANSWER_HELD_TURN) {
    const turnState = { prompts: [prompt] };
    openTurn = turnState;
    setTimeout(() => finish(turnState.prompts, true), HELD_TURN_MS);
    return;
  }
  // The longer busy window `fake-claude.mjs` keeps for the same prompt: long enough to queue
  // two messages under contention before the turn ends.
  if (prompt === REVIEW_HELD_TURN) {
    const turnState = { prompts: [prompt] };
    turnState.timer = setTimeout(() => finish(turnState.prompts), REVIEW_HELD_TURN_MS);
    turnState.interrupt = () => {
      clearTimeout(turnState.timer);
      finish([], false, true);
    };
    openTurn = turnState;
    return;
  }
  // Codex's own question tool, blocking the turn on a human: the native driver form, which a
  // dispatched Claude task no longer reaches (it asks through `request_input`), so this is
  // the harness that keeps the form reachable in a browser spec.
  if (prompt === ASK_TURN) {
    const requestId = `ask-${turnId}`;
    const turnState = { prompts: [prompt] };
    turnState.interrupt = () => {
      asked.delete(requestId);
      finish([], false, true);
    };
    openTurn = turnState;
    asked.set(requestId, () => {
      asked.delete(requestId);
      // No narration of the answer: the conversation's account of it must come from the
      // review the daemon records, not from this fake's prose.
      finish(turnState.prompts);
    });
    write({
      jsonrpc: "2.0",
      id: requestId,
      method: "item/tool/requestUserInput",
      params: {
        threadId: THREAD_ID,
        turnId,
        itemId: `ask-item-${turnId}`,
        questions: ASK_QUESTIONS,
        isBlocking: true,
        autoResolutionMs: null,
      },
    });
    return;
  }
  finish([prompt]);
}

/**
 * The prompt this app-server answers by asking the operator through `request_user_input` and
 * blocking until they answer - the same prompt and the same two questions `fake-claude.mjs`
 * raises with `AskUserQuestion`, so a spec reads the same form on either harness. Codex's tool
 * has no multi-select, so both questions take one answer (or custom text).
 */
const ASK_TURN = "ask me which linter to use";
const ASK_QUESTIONS = [
  {
    id: "linter",
    header: "Linter",
    question: "Which linter?",
    isOther: true,
    isSecret: false,
    options: [
      { label: "biome", description: "lint + format in one binary" },
      { label: "eslint", description: "widest plugin ecosystem" },
    ],
  },
  {
    id: "checks",
    header: "Checks",
    question: "Which checks should run?",
    isOther: true,
    isSecret: false,
    options: [
      { label: "types", description: "tsc --noEmit" },
      { label: "tests", description: "the node:test suite" },
    ],
  },
];
let configuredResidentMcp = null;
let appClientName;
/** Server requests this app-server sent and is waiting on, by request id: what to do on the answer. */
const asked = new Map();

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return; // the real server tolerates noise on this pipe; so do we
  }
  const { id, method, params } = frame ?? {};
  // The client's response to a request this server sent (`request_user_input`): no method,
  // an id we issued, and a result or an error. Either one resolves the ask.
  if (method === undefined && id !== undefined && asked.has(id)) {
    asked.get(id)();
    return;
  }
  if (typeof method !== "string" || id === undefined) return;

  switch (method) {
    case "initialize":
      appClientName = params?.clientInfo?.name;
      respond(id, { userAgent: "fake-codex/e2e" });
      return;
    case "model/list": {
      // The catalog probe. It arrives on the same connection a session would use, so the
      // fake answers it here rather than refusing non-session argv the way the Pi fake can.
      recordCatalogProbe(params ?? null);
      const mode = catalogMode();
      if (mode !== "success" && mode !== "new-sol") {
        respondError(id, -32000, "fake-codex: scripted catalog failure");
        return;
      }
      const rows = mode === "new-sol" ? [...CATALOG_ROWS, ...NEW_SOL_ROWS] : CATALOG_ROWS;
      respond(id, { data: rows.map(catalogRow), nextCursor: null });
      return;
    }
    case "config/read": {
      // The layered read a resident launch verifies its MCP set against. Answered the way the
      // real server does: the launch flags' servers, and the user layer from `CODEX_HOME`'s
      // `config.toml` - which for a resident is its generated overlay. Only the server NAMES are
      // read, from the quoted table headers the overlay writes. A plain read answers the way a
      // real app-server with no configured developer instructions does - a config carrying
      // `developer_instructions: null` - so the launch's developer-instruction channel is
      // usable. An empty `{}` reads as an UNUSABLE channel, which would push every launch's
      // decision routing into turn one and change prompts the fake matches exactly.
      if (!params?.includeLayers || appClientName === "mission_control_dispatch") {
        respond(id, { config: { developer_instructions: null, mcp_servers: { "mission-control": { default_tools_approval_mode: "approve" } }, ...sessionFlagConfig() }, origins: {}, layers: params?.includeLayers ? [] : null });
        return;
      }
      const file = join(process.env.CODEX_HOME || join(process.env.HOME, ".codex"), "config.toml");
      let text = "";
      try {
        if (file) text = readFileSync(file, "utf8");
      } catch {
        // No configuration file: an empty user layer.
      }
      const user = {};
      for (const match of text.matchAll(/^\[mcp_servers\.("(?:[^"\\]|\\.)*"|[A-Za-z0-9_-]+)\]\s*$/gm)) {
        user[match[1].startsWith('"') ? JSON.parse(match[1]) : match[1]] = {};
      }
      // The resident inheritance regression reads the raw operator table for its catalog.
      // The generated overlay has launcher entries instead, with no env_vars reference.
      if (user.node_repl && text.includes('env_vars = ["MC_E2E_NODE_REPL_TOKEN"]')) {
        user.node_repl = { command: "native-repl", env_vars: ["MC_E2E_NODE_REPL_TOKEN"] };
      }
      if (Object.hasOwn(user, "glean") && process.env.MC_E2E_CODEX_OAUTH_MCP === "1") {
        user.glean = { url: "https://glean.example.test/mcp" };
      }
      const flags = {};
      for (const arg of process.argv) {
        const flag = /^mcp_servers\.([A-Za-z0-9_-]+)\.command=/.exec(arg);
        if (flag) flags[flag[1]] = {};
        if (arg.startsWith("mcp_servers={")) {
          for (const match of arg.matchAll(/("(?:[^"\\]|\\.)*")\s*=\s*\{/g)) flags[JSON.parse(match[1])] = { required: true };
        }
      }
      // Native Codex searches ancestors unless project_root_markers=[] bounds discovery
      // to cwd. The operator home is excluded only when it is the actual CODEX_HOME.
      const homeProject = process.env.MC_E2E_CODEX_ACTIVE_HOME_LAYER === "1"
        && file !== join(process.env.HOME, ".codex", "config.toml")
        && !process.argv.includes("project_root_markers=[]")
        ? { "mission-control": { command: "native-mission" }, node_repl: { command: "native-repl", env_vars: ["NATIVE_TOKEN"] } }
        : null;
      const configured = { ...user, ...homeProject, ...flags };
      if (process.env.MC_E2E_CODEX_OAUTH_MCP === "1") {
        configuredResidentMcp = { file, names: Object.keys(configured).sort() };
      }
      respond(id, {
        config: { mcp_servers: configured },
        origins: {},
        layers: [
          { name: { type: "sessionFlags" }, version: "flags", config: { mcp_servers: flags } },
          { name: { type: "user", file, profile: null }, version: createHash("sha256").update(text).digest("hex"), config: { mcp_servers: user } },
          ...(homeProject ? [{
            name: { type: "project", dotCodexFolder: join(process.env.HOME, ".codex") },
            version: "home-project",
            config: { mcp_servers: homeProject },
          }] : []),
        ],
      });
      return;
    }
    case "skills/extraRoots/set":
      // A session's private skill folder, added as a skill root. Recorded with whether a thread
      // was already open: the driver must add it before `thread/start` or `thread/resume`.
      if (recordDir) {
        writeFileSync(
          join(recordDir, "codex", `skills-extra-roots-${Date.now()}-${process.pid}.json`),
          JSON.stringify({ extraRoots: params?.extraRoots ?? null, threadOpened, codexHome: process.env.CODEX_HOME ?? null }, null, 2),
        );
      }
      respond(id, {});
      return;
    case "thread/start":
      threadOpened = true;
      if (recordDir && configuredResidentMcp) {
        writeFileSync(join(recordDir, "codex", `resident-mcp-${process.pid}.json`), JSON.stringify(configuredResidentMcp));
      }
      respond(id, {
        thread: thread({ type: "idle" }),
        // The model the thread was started on, as the real app-server answers: the requested
        // one, or its own default. Answering the default regardless contradicted the rollout's
        // `turn_context`, and whichever of the two reached the session last decided which
        // model it showed - a race that read as the daemon dropping a dispatched model.
        model: params?.model ?? MODEL,
        modelProvider: "openai",
        serviceTier: null,
        cwd: process.cwd(),
        instructionSources: [],
        approvalPolicy: params?.approvalPolicy ?? "onRequest",
        approvalsReviewer: params?.approvalsReviewer ?? "user",
        sandbox: reportedSandbox(params?.sandbox),
        reasoningEffort: RECORDED_EFFORT,
      });
      return;
    case "thread/resume": {
      threadOpened = true;
      recordResumePhase("started");
      const finishResume = () => {
        respond(id, {
          thread: thread({ type: "idle" }),
          model: params?.model ?? MODEL,
          modelProvider: "openai",
          serviceTier: null,
          cwd: process.cwd(),
          instructionSources: [],
          approvalPolicy: params?.approvalPolicy ?? "onRequest",
          approvalsReviewer: params?.approvalsReviewer ?? "user",
          sandbox: reportedSandbox(params?.sandbox),
          reasoningEffort: RECORDED_EFFORT,
        });
        recordResumePhase("completed");
      };
      if (!RESUME_RELEASE_FILE) {
        finishResume();
        return;
      }
      const poll = setInterval(() => {
        if (!existsSync(RESUME_RELEASE_FILE)) return;
        clearInterval(poll);
        finishResume();
      }, 25);
      // If the daemon closes stdin during teardown, the gate must not keep the fake alive.
      poll.unref();
      return;
    }
    case "turn/start": {
      const turnId = `turn-${++turnSeq}`;
      // Independent children can resume and finish before this send is acknowledged.
      if (textOf(params?.input) === "restart the reviewer before acknowledging this send") {
        for (const status of ["running", "completed"]) {
          notify("item/completed", { threadId: THREAD_ID, turnId, item: {
            type: "collabAgentToolCall", id: `review-${status}-${turnId}`, tool: "resumeAgent", status: "completed",
            senderThreadId: THREAD_ID, receiverThreadIds: ["e2e-reviewer"],
            agentsStates: { "e2e-reviewer": { status, message: status === "completed" ? "New review result" : null } },
          } });
        }
      }
      // Answered BEFORE this turn's own notifications are written, and those frames are
      // deferred a tick behind it. The driver records `activeTurnId` from this response as
      // well as from `turn/started`, so a `turn/completed` that overtook the response would
      // be matched against a turn the driver has not adopted yet - and the response would
      // then re-adopt an already-finished turn and leave the card working for ever. The
      // real server cannot invert these two; neither may this.
      respond(id, { turn: turnOf(turnId, "inProgress") });
      const effort = params?.effort ?? null;
      setImmediate(() => runTurn(turnId, params?.input, effort, params?.model ?? MODEL));
      return;
    }
    case "turn/steer": {
      // A steer joins the turn already running: its text is answered by that turn, and no
      // second `turn/completed` is ever sent for it. A fake that completed a steer
      // separately would hand the driver an extra completion and hide the accounting bug
      // this pair of harnesses exists to keep honest.
      if (openTurn) {
        const prompt = textOf(params?.input);
        openTurn.prompts.push(prompt);
        // Record acceptance while the original turn is still running, as the live
        // rollout does. A steering spec must not have to wait for the final answer.
        appendRollout("user_message", prompt);
        openTurn.probeReply?.(prompt);
      }
      respond(id, {});
      return;
    }
    case "turn/interrupt": {
      // Ends the running turn rather than merely acknowledging it - see the held-turn branch
      // in `runTurn` for why an acknowledgement alone would let a spec pass for the wrong
      // reason. A late interrupt (nothing running) is a plain success, which is what the
      // driver's own early return already assumes.
      const running = openTurn;
      respond(id, {});
      running?.interrupt?.();
      return;
    }
    default:
      // Unknown methods get an empty result rather than an error: this fake implements the
      // frames the driver needs, and a refusal would turn an unrelated future call into a
      // session-killing rejection.
      respond(id, {});
  }
});

// Closing stdin is `spawnAppServer`'s graceful stop. Leaving on it is what keeps the card
// alive until the daemon says otherwise - an early exit reads as a crashed driver.
process.stdin.on("close", () => process.exit(0));
