#!/usr/bin/env node
if (process.cwd().endsWith("/provider") && process.cwd().includes("/mission-repository-workload-")) {
  const { runFakeRepositoryReview } = await import("./fake-repository-review.mjs");
  await runFakeRepositoryReview("claude", process.argv.slice(2));
  await new Promise(resolve => process.stdout.write("", resolve));
  process.exit(0);
}

import { tmpdir } from "node:os";
/**
 * A stand-in for the `claude` binary, speaking enough of Claude Code's control protocol
 * for the daemon's SDK-runtime driver to bind a session, run turns, and show a transcript.
 *
 * WHY THIS FILE HAS NO `.mjs` IN THE PATH IT IS INVOKED BY
 * The vendored Agent SDK decides how to spawn the executable it was pinned to:
 *
 *     hxe(path) = ![".js",".mjs",".tsx",".ts",".jsx"].some(r => path.endsWith(r))
 *
 * A path ending in one of those is run as `node <path>`; anything else is executed
 * directly. `writeFakeAgents` therefore copies this file to an extension-less path and
 * chmods it, so the `#!/usr/bin/env node` shebang is what picks the interpreter. Keeping
 * the SOURCE named `.mjs` is what lets the repo's own tooling still read it as ESM.
 *
 * WHAT THE DRIVER ACTUALLY READS
 * `ClaudeSdkSession.consume` reacts to exactly four things, so this only has to emit four:
 *   - `system`/`init`      -> binds the model
 *   - any frame with a new `session_id` -> emits `bound` (this is also how /clear rotates)
 *   - `assistant`          -> card goes to "working", activity = first line of text
 *   - `result`             -> `turn_done`, card goes idle
 *
 * AND THE TRANSCRIPT IS NOT ON THIS WIRE
 * None of those frames carry conversation text to the browser. The dashboard reads the
 * transcript from a FILE, re-derived on every poll by `resolveTranscriptPath`:
 *
 *     ~/.claude/projects/<cwd with every character outside [a-zA-Z0-9] replaced by "-">/<session_id>.jsonl
 *
 * So a fake that only wrote to stdout would produce a live, idle, correctly-modelled card
 * with a permanently empty conversation. Writing that file is half of what this does.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { execFileSync, spawn } from "node:child_process";

function argvValue(flag) {
  const index = process.argv.indexOf(flag);
  if (index >= 0) return process.argv[index + 1];
  const inline = process.argv.find((value) => value.startsWith(`${flag}=`));
  return inline?.slice(flag.length + 1);
}

/**
 * `claude auth status --json`, which the daemon runs before every resident start. Answered
 * before anything else - it is not a session, so it writes no invocation record and reads no
 * input - in the real CLI's shape. The login is current unless the spec has written the
 * `claude-login-expired` marker into the record dir, which stands for a claude.ai login that
 * reached its time limit and cannot be renewed.
 */
if (process.argv[2] === "auth" && process.argv[3] === "status") {
  const expired = process.env.MC_E2E_RECORD_DIR !== undefined
    && existsSync(join(process.env.MC_E2E_RECORD_DIR, "claude-login-expired"));
  const day = 24 * 60 * 60 * 1000;
  process.stdout.write(`${JSON.stringify({
    loggedIn: true,
    authMethod: "claude.ai",
    apiProvider: "firstParty",
    loginExpiresAt: new Date(Date.now() + (expired ? -day : 21 * day)).toISOString(),
  }, null, 2)}\n`);
  process.exit(0);
}

/**
 * Stable across a restart, distinct across the isolated worktrees concurrent sessions use.
 * A fixed id made unrelated cards share note, Goal and workflow ownership in multi-session
 * browser tests, which no real Claude conversations do. An explicit fixture id or the id on
 * a resume still wins.
 */
function sessionIdForCwd() {
  const hex = createHash("sha256").update(resolve(process.cwd())).digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}
const RESUME_ID = argvValue("--resume");
/**
 * A spec that needs a task's SECOND conversation in a reused worktree writes the record dir's
 * `fresh-session-ids` marker: each launch then mints its own id, as the real CLI does, instead of
 * the cwd's stable one, which would hand the new conversation the old one's note and Goal.
 */
const FRESH_SESSION_IDS = process.env.MC_E2E_RECORD_DIR !== undefined
  && existsSync(join(process.env.MC_E2E_RECORD_DIR, "fresh-session-ids"));
const SESSION_ID = process.env.MC_E2E_SESSION_ID ?? RESUME_ID ?? (FRESH_SESSION_IDS ? randomUUID() : sessionIdForCwd());
// Put the hard-limit diagnostic beyond the provider error text retained by the daemon.
const TOKEN_REFUSAL_DIAGNOSTIC = `${"provider detail ".repeat(24)}prompt exceeds model token limit`;
const PERSONA_PROVIDER_REFUSAL = {
  type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "api_error",
  errors: ["Provider configuration is missing"],
};
/** One marker is always refused. The other only while the spec keeps the record dir's `provider-down` file. */
const providerIsDown = (prompt) => prompt.includes("E2E_PERSONA_PROVIDER_REFUSAL")
  || (prompt.includes("E2E_DOWN_WHILE_TOLD") && existsSync(join(process.env.MC_E2E_RECORD_DIR, "provider-down")));

/**
 * A process-scoped snapshot of the operator's Claude authentication.
 *
 * The real CLI reads its login when the SDK subprocess starts and keeps that state for the
 * life of the process. Updating the credential file from a separate terminal therefore does
 * not repair an already-running SDK session. This fixture deliberately snapshots the marker
 * once so the auth recovery spec cannot pass unless Mission Control actually replaces the
 * stale process and resumes the conversation.
 */
const AUTH_RECOVERY_MARKER = process.env.MC_E2E_RECORD_DIR
  ? join(process.env.MC_E2E_RECORD_DIR, "claude-auth-restored")
  : null;
const AUTHENTICATED_AT_START = AUTH_RECOVERY_MARKER !== null && existsSync(AUTH_RECOVERY_MARKER);
const EXPIRE_AUTH_TURN = "E2E_EXPIRE_CLAUDE_AUTH";
/**
 * Expires the login the way it went wrong for a long-running resident: the synthetic
 * "Not logged in" frame arrives and NO `result` follows. The process then stays alive and
 * ignores its input closing, exactly as the wedged CLI did, so only a signal from the SDK's
 * own close can end it.
 */
const WEDGE_AUTH_TURN = "E2E_EXPIRE_CLAUDE_AUTH_WEDGED";
let authenticationWedged = false;
/**
 * Ends its turn the way Claude Code does once its own 529 retries are spent: an assistant
 * API-error frame tagged `server_error`, then an error `result`. Only the prompt itself fails;
 * Mission Control's continuation that follows is answered normally.
 */
const CAPACITY_TURN = "E2E_CLAUDE_AT_CAPACITY";
const CAPACITY_ERROR =
  "API Error: Repeated 529 Overloaded errors. The API is at capacity - this is usually temporary. Try again in a moment.";
let authenticationExpired = false;
/**
 * Reports a spent weekly window in the tagged assistant frame. The closing result leaves
 * out the diagnostic so the test exercises fallback from the assistant error itself.
 */
const USAGE_LIMIT_TURN = "E2E_CLAUDE_USAGE_LIMIT";
const USAGE_LIMIT_ERROR = "You've hit your weekly limit · resets Dec 17 at 3am (America/New_York)";
let usageLimitReached = false;

function claudeFamilyAliases() {
  const defaults = {
    fable: "claude-fable-5-1",
    opus: "claude-opus-5-6",
    sonnet: "claude-sonnet-5-6",
    haiku: "claude-haiku-5-5",
  };
  const file = process.env.MC_E2E_RECORD_DIR
    ? join(process.env.MC_E2E_RECORD_DIR, "claude-family-models.json")
    : null;
  if (file && existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object") return { ...defaults, ...parsed };
    } catch { /* ignore malformed override */ }
  }
  return defaults;
}

function resolveRequestedModel(requested) {
  if (!requested) return "claude-e2e-mock";
  const aliases = claudeFamilyAliases();
  return aliases[requested.toLowerCase()] ?? requested;
}

// An explicit dispatch model is echoed by the real CLI's init frame. Family aliases resolve
// to the latest model of that family, matching the real Claude CLI.
let MODEL = resolveRequestedModel(argvValue("--model"));
let turnModel = MODEL;

/**
 * The reasoning effort this session is running at, written onto every assistant record the
 * way the real CLI writes it - a TOP-LEVEL `effort` field on the turn record.
 *
 * An embedded (Agent SDK) session never types `/effort`, so nothing ever echoes a level into
 * its transcript and this field is the only thing that ever says what it is running at. It
 * is seeded from `--effort` (the flag the Agent SDK renders for its `effort` option) and
 * moved by the `apply_flag_settings` control request the daemon sends when a person picks a
 * new level on the card. `medium` is the real CLI's own recorded default.
 */
let effort = argvValue("--effort") ?? "medium";
const HELD_TURN = "hold the current turn open";
const HELD_TURN_MS = Number(process.env.MC_E2E_CLAUDE_HELD_TURN_MS ?? 5_000);
// This review scenario has to submit two queued messages before the held turn drains. A
// separate longer window keeps that setup deterministic under the full gate's four workers
// without adding ten seconds to every spec that uses the ordinary held turn.
const REVIEW_HELD_TURN = "hold the current turn open for queued review setup";
const REVIEW_HELD_TURN_MS = 15_000;
// A steer this CLI takes into the open turn at once but only READS later, which is what the
// real CLI does when it folds a message in at its next step boundary. The transcript line is
// the receipt the dashboard waits for, so it is the part held back - until the spec writes
// this file into the record dir (the one directory both it and this fake are handed),
// rather than after a timer a slow run could outlast.
const DEFERRED_STEER = "read this steer at your next step";
const READ_STEERS_SIGNAL = join(process.env.MC_E2E_RECORD_DIR ?? homedir(), "e2e-read-steers");
// A deferred steer that, once read, is ALSO written as a plain `user` record before the
// agent says anything: one message recorded both ways, which the log must draw once.
const STEER_RECORDED_TWICE = "and record it twice";
// A turn that stays open until the spec writes this file into the record dir. Matched by
// INCLUSION, unlike `HELD_TURN`, because the prompt that carries it is a workflow session
// action's packet: the daemon wraps the authored Markdown in its own envelope, so no exact
// string can ever equal it. Released by a file rather than a timer so a spec can hold the
// action waiting for as long as its assertions take, and a slow run cannot outlast it.
const RELEASED_TURN = "E2E_HOLD_TURN_UNTIL_RELEASED";
const RELEASE_TURN_SIGNAL = join(process.env.MC_E2E_RECORD_DIR ?? homedir(), "e2e-release-held-turn");
/**
 * Keep turn one open for specs that inject a lifecycle event from INSIDE that turn.
 *
 * A real Claude permission prompt blocks the turn that raised it: the Notification hook
 * arrives while that turn is live, and its `result` cannot arrive until the prompt is
 * answered. The ordinary fake answers turn one immediately. Under full-suite contention
 * its result could be emitted before a spec posted the hook but consumed afterwards, which
 * manufactured an impossible `awaiting_input -> idle` transition. This opt-in preserves the
 * real ordering without slowing every dispatch in the suite.
 */
const HOLD_FIRST_TURN = process.env.MC_E2E_HOLD_FIRST_TURN === "1";
/** Opt-in: `/compact` turns stay open until interrupted. See the branch that reads it. */
const STALL_COMPACT = process.env.MC_E2E_CLAUDE_STALL_COMPACT === "1";
const SLOW_STOP = "E2E_SLOW_SESSION_STOP";
const SLOW_STOP_MS = 4_000;
const SLOW_WORKFLOW_CONTEXT = "E2E_SLOW_WORKFLOW_CONTEXT";
const SLOW_WORKFLOW_CONTEXT_MS = 5_000;
/**
 * A reviewer that takes its time before objecting, so a spec can watch one REPORT.
 *
 * Every other verdict here answers instantly, which makes the pending state unobservable from a
 * browser: by the time the run detail is open the reviewer has already spoken. This one holds
 * the fail long enough to select the row while it still reads "No verdict in this round yet"
 * and then watch the worklist carry that selection to the change it raises. Generous rather
 * than tight, because the window has to survive a loaded CI runner opening a page in it, and
 * the spec waits on the outcome rather than on the clock.
 */
const SLOW_FAIL_VERDICT = "E2E_SLOW_FAIL_VERDICT";
const SLOW_FAIL_VERDICT_MS = 15_000;
/**
 * An ensemble comparison that never answers, so a spec can kill the daemon while one is
 * genuinely in flight.
 *
 * The marker rides in the ensemble's INTENT, which the comparison packet quotes verbatim, so
 * it steers that one review and nothing else - the same channel the Persona verdicts below
 * use. The watchdog is what stops a SIGKILLed daemon from orphaning this child: the parent
 * dies without reaping it, and a held review must not outlive the run that asked for it.
 */
const HELD_REVIEW = "E2E_HOLD_ENSEMBLE_REVIEW";
const HELD_REVIEW_MS = 120_000;
/**
 * An ensemble comparison whose provider is DOWN: the child dies without answering.
 *
 * Distinct from a malformed reply on purpose, because the engine charges the two to different
 * budgets. Dying before a single frame is what a spawn failure, a crashed CLI or an unreachable
 * provider looks like from the daemon's side, and it is the only way a browser spec can reach
 * the parked-for-an-operator state without a real outage.
 */
const FAILED_REVIEW = "E2E_FAIL_ENSEMBLE_REVIEW";
/**
 * An ensemble comparison whose provider is down until the review has PARKED, and hangs after.
 *
 * The one shape that reaches "the operator pressed Retry stage and a restart interrupted what it
 * granted". Getting there needs both provider behaviours in one run: enough failures to spend the
 * infrastructure budget, and then a call that stays in flight long enough for a spec to kill the
 * daemon while it is running.
 *
 * Each review call is its own process, so the count cannot live in memory. It lives in a file
 * keyed by the nonce the spec puts in the marker, which is also what keeps parallel workers from
 * sharing a counter. Written under the fixture record directory, never under the agent's
 * disposable Mission Control state home, so separate review invocations share it.
 */
const FAIL_THEN_HOLD_REVIEW = "E2E_FAIL_THEN_HOLD_ENSEMBLE_REVIEW";

/**
 * The intent marker also reaches Goal refinement after an SDK member accepts its launch prompt.
 * Only the anonymous comparison packet is allowed to steer the review fixture; otherwise that
 * unrelated Goal call spends the counter before the first durable review attempt starts.
 */
function isEnsembleReviewPrompt(prompt) {
  return prompt.includes("Rank exactly these submissions, each once:");
}

/** How many calls the marker's nonce has already taken, incremented and returned. */
function failThenHoldCount(prompt) {
  const nonce = new RegExp(`${FAIL_THEN_HOLD_REVIEW}:([A-Za-z0-9-]+)`).exec(prompt)?.[1];
  if (!nonce) return null;
  const root = process.env.MC_E2E_RECORD_DIR ?? homedir();
  const file = join(root, `.e2e-fail-then-hold-${createHash("sha256").update(nonce).digest("hex").slice(0, 16)}`);
  let seen = 0;
  try {
    seen = Number.parseInt(readFileSync(file, "utf8"), 10) || 0;
  } catch {
    seen = 0;
  }
  const next = seen + 1;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, String(next));
  } catch {
    // A counter we cannot persist degrades to "always fail", which is the safe half: the spec
    // then times out waiting for a held call rather than passing on a state it never reached.
  }
  return next;
}
/**
 * The prompt that makes this CLI ask its human something, the way the real one does.
 *
 * The only frame here that travels UP the control protocol. Every other `control_request`
 * on this wire is the SDK asking the CLI something and this file answering; `can_use_tool`
 * is the CLI asking the SDK, which is how `AskUserQuestion` reaches
 * `ClaudeSdkSession.canUseTool` and becomes a card the dashboard can answer. Without it no
 * browser spec can reach the driver-request surface at all - the routes that answer one
 * (`/select-option`, `/submit-options`) refuse unless a real request is pending, because
 * the request id they echo is held by the driver.
 */
const ASK_TURN = "ask me which linter to use";
/**
 * The prompt this CLI answers by asking PERMISSION for a tool call and blocking on it - the
 * menu every session can still be parked on, whatever its ask channel. A dispatched task has
 * `AskUserQuestion` taken away (`ask-channel.ts`), so `ASK_TURN` reaches the native form only
 * on a launch with no Mission MCP; a permission ask reaches the driver on every launch.
 */
const PERMISSION_TURN = "ask permission to run the suite";
const PARALLEL_PERMISSIONS_TURN = "ask permission for tests and lint together";
/**
 * The prompt that makes this CLI leave deterministic tool activity in its transcript:
 * one assistant turn carrying prose AND a tool call, then a tool-only turn, then the
 * ordinary echoed reply. That pair of shapes is the whole surface the Observed
 * activity browser specs assert against - the mixed turn is the one the main log's
 * tool-run folding does NOT fold, so a rail that derived from the folded rows instead
 * of the messages would silently miss it.
 */
const TOOL_TURN = "E2E_OBSERVED_TOOLS";
/**
 * The prompt that leaves a RUN of tool-only turns: three of them, back to back, with no
 * prose between.
 *
 * Distinct from `TOOL_TURN` because the two shapes prove different things. That one exists
 * so a projection that folded turns would miss a tool call riding prose; this one exists so
 * the terminal rendering has a genuine multi-turn run to fold into one disclosure record -
 * "claude executed 3 commands". A single tool-only turn folds into a record of one, which
 * is a fold that never had to decide anything.
 */
const TOOL_RUN_TURN = "E2E_TERMINAL_RUN";
/**
 * The prompt that leaves three calls to Claude's server-side advisor in the transcript, in
 * the record shape a real Claude Code 2.1.317 turn writes (captured, sanitized, in
 * `test/fixtures/claude-advisor/transcript.jsonl`): each content block is its own assistant
 * record, every record of the turn carries a top-level `advisorModel`, and each call is a
 * `server_tool_use` named `advisor` followed by an `advisor_tool_result`.
 *
 * The three results are the three shapes a reader has to tell apart: advice with words
 * (`advisor_result`), the encrypted result the capture actually returned
 * (`advisor_redacted_result`), and an error (`advisor_tool_result_error`). Phase 2 of the
 * advisor plan relies on this output; extend it, do not change it.
 */
const ADVISOR_TURN = "E2E_ADVISOR_CALLS";
/**
 * The prompt that launches three BACKGROUND sub-agents and ends its turn with them still
 * running, in the frame shapes Claude Code's SDK stream uses: an `Agent` tool_use in the
 * transcript, `background_tasks_changed` (the live set), `task_started` and `task_progress`
 * per agent, then the turn's `result`. About a second later the third agent finishes
 * (`task_updated`, `task_notification`, and a level without it).
 *
 * Alongside them, everything that must NOT count: a foreground agent that starts and ends
 * inside the turn, an ambient housekeeping agent, and a background shell. After the result a
 * sub-agent's own assistant frame arrives, which must not re-arm the idle parent. Matched by
 * `includes` so a dispatch can carry it in its task text. Later phases rely on this output;
 * extend it, do not change it.
 */
const BACKGROUND_AGENTS_TURN = "E2E_BACKGROUND_AGENTS";
const BACKGROUND_AGENTS = [
  { id: "bg-agent-1", type: "Explore", description: "Map every offset-pagination call site", tools: 18, tokens: 41_000, last: "Grep" },
  { id: "bg-agent-2", type: "general-purpose", description: "Convert billing report queries", tools: 6, tokens: 12_000, last: "Edit" },
  { id: "bg-agent-3", type: "Explore", description: "Find contract tests for /ledger", tools: 9, tokens: 22_000, last: "Read" },
];
const BACKGROUND_AGENTS_FINISH_MS = 1_000;
/**
 * The same three agents and the same frames as `BACKGROUND_AGENTS_TURN`, with the launch
 * written to the transcript the way the real CLI writes it: one record per content block, so
 * the prose is a record of its own and each `Agent` call is a tool-only record. Those fold
 * into one tool row behind a leading `Read`, which is exactly where a launch's own turn id
 * stops having an element of its own. A long prose turn follows, so the launch sits above
 * the fold of any conversation pane and "Jump to launch" has somewhere to scroll. Distinct
 * by its prefix, so neither sentinel contains the other.
 */
const SPLIT_BACKGROUND_AGENTS_TURN = "E2E_SPLIT_BACKGROUND_AGENTS";
/**
 * Background agents launched further back than the conversation first loads. The launch is
 * followed by about 600 KB of later turns - past the daemon's 512 KB, 80-turn opening read -
 * so "Jump to launch" has to page older turns in before it can land. Three agents, one per
 * way a search can go: the first names its launching call (`tool_use_id`); the second's start
 * frame does not, so it is found by its own id, which the launch's tool result records against
 * its `Agent` call; the third was never launched by any call in this transcript, so its search
 * reaches the start and says so.
 * Distinct by its prefix, so no other sentinel contains it.
 */
const DISTANT_BACKGROUND_AGENTS_TURN = "E2E_DISTANT_BACKGROUND_AGENTS";
const DISTANT_AGENTS = [
  { id: "distant-agent-1", type: "Explore", description: "Trace the distant ledger writes", launched: true, named: true },
  { id: "distant-agent-2", type: "general-purpose", description: "Rewrite the distant export job", launched: true, named: false },
  { id: "distant-agent-3", type: "Explore", description: "Audit an orphaned migration", launched: false, named: false },
];
const DISTANT_FILLER_TURNS = 100;
/**
 * The same agents and frames as `DISTANT_BACKGROUND_AGENTS_TURN`, with twice the later turns
 * (about 1.2 MB), so the launch sits two older pages back rather than one. Distinct by its
 * prefix, so neither sentinel contains the other.
 */
const DEEP_BACKGROUND_AGENTS_TURN = "E2E_DEEP_BACKGROUND_AGENTS";
const DEEP_FILLER_TURNS = 200;
const DISTANT_FILLER = `Later work, long enough to push the launch out of the opening window. ${"ledger ".repeat(850)}`;
/**
 * Three agents with the same description and type, none named by a call id on its start frame.
 * Two were launched by their own `Agent` calls, written as separate tool rows, and each call's
 * tool result names the agent it launched, as the real CLI writes it. The third was launched by
 * no call in this transcript. About a second after the turn the newer launched agent finishes,
 * so the operator's next turn folds it out of the tray while its call stays in the transcript:
 * the third, still running, must not be handed that call. Distinct by its prefix.
 */
const FOLDED_TWIN_BACKGROUND_AGENTS_TURN = "E2E_FOLDED_TWIN_BACKGROUND_AGENTS";
const FOLDED_TWINS = [
  { id: "folded-twin-older", type: "Explore", description: "Sweep the ledger for offsets", launched: true },
  { id: "folded-twin-newer", type: "Explore", description: "Sweep the ledger for offsets", launched: true },
  { id: "folded-twin-orphan", type: "Explore", description: "Sweep the ledger for offsets", launched: false },
];
/**
 * One background agent whose start frame names no launching call, launched while someone is
 * watching: the `Agent` call is written at once and its async-launch result - the record naming
 * the agent - about 4 s later, well past the daemon's 900 ms stream poll, so an open
 * conversation receives the two in separate appends, and a click in between finds no launch
 * recorded yet. Distinct by its prefix.
 */
const LIVE_BACKGROUND_AGENTS_TURN = "E2E_LIVE_BACKGROUND_AGENTS";
const LIVE_AGENT = { id: "live-agent-1", type: "Explore", description: "Watch the ledger stream" };
const LIVE_RESULT_DELAY_MS = 4_000;
const SPLIT_LAUNCH_FILLER = Array.from(
  { length: 60 },
  (_, i) => `Step ${i + 1}: while the background agents work, keep reading the ledger module.`,
).join("\n");
/**
 * Five background agents, all left running: more than the board draws before folding the
 * rest behind "+N more". The same frame shapes as `BACKGROUND_AGENTS_TURN`, with no extras
 * and nothing finishing. Distinct by its prefix, so neither sentinel contains the other.
 */
const MANY_BACKGROUND_AGENTS_TURN = "E2E_MANY_BACKGROUND_AGENTS";
const MANY_BACKGROUND_AGENTS = Array.from({ length: 5 }, (_, i) => ({
  id: `many-agent-${i + 1}`, type: "Explore", description: `Survey area ${i + 1}`, tools: i + 1, tokens: 1_000, last: "Read",
}));
const ADVISOR_MODEL = "claude-opus-5-5";
const ADVISOR_TEXT = "E2E advisor guidance: check the empty input before the loop.";

/** What a session with a V2 workflow writes when it repairs its work, and what the judge looks for. */
const REPAIRED_TEXT = "e2e repaired this";

const recordDir = process.env.MC_E2E_RECORD_DIR;
if (process.env.MC_E2E_RESUME_TOOLS === "1" && RESUME_ID && !process.argv.includes("--output-format")) {
  const configPath = argvValue("--mcp-config");
  if (!configPath || !recordDir) throw new Error("managed terminal resume omitted its config");
  const descriptor = JSON.parse(readFileSync(configPath, "utf8")).mcpServers["mission-control"];
  const untilUnblocked = async (name) => {
    while (existsSync(join(recordDir, name))) await new Promise((resolve) => setTimeout(resolve, 50));
  };
  await untilUnblocked("hook-block");
  const token = readFileSync(descriptor.env.MISSION_API_TOKEN_FILE, "utf8").trim();
  const hook = await fetch(`http://127.0.0.1:${process.env.MISSION_PORT}/hooks/SessionStart`, {
    method: "POST", headers: { "content-type": "application/json", "x-harness-token": token },
    body: JSON.stringify({ agent: "claude", sessionId: RESUME_ID, cwd: process.cwd(), source: "resume", env: {} }),
  });
  writeFileSync(join(recordDir, "resume-hook.json"), JSON.stringify({ status: hook.status, nativeId: RESUME_ID }));
  const child = spawn(descriptor.command, descriptor.args, { cwd: process.cwd(),
    env: { ...process.env, ...descriptor.env }, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let sequence = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.id) pending.get(message.id)?.(message);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => reject(new Error(`MCP ${method} timed out`)), 10_000);
    pending.set(id, (message) => { clearTimeout(timeout); pending.delete(id); resolve(message); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-resumed-cli", version: "1" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const listed = await request("tools/list", {});
  let result;
  // A refused call has not registered anything. Retry this idempotent registration only
  // while ownership is held, never a prompt delivery with an uncertain outcome.
  let evidenceResult = null;
  const payloadPath = join(recordDir, "resume-evidence.json");
  if (existsSync(payloadPath)) {
    for (let retry = 0; retry < 900; retry++) {
      evidenceResult = await request("tools/call", { name: "submit_workflow_evidence", arguments: JSON.parse(readFileSync(payloadPath, "utf8")) });
      if (!JSON.stringify(evidenceResult).includes("handoff_awaiting_discovery") && !JSON.stringify(evidenceResult).includes("awaiting verified")) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  let scopeRefusal = null;
  if (evidenceResult?.result && !evidenceResult.result.isError) {
    const packet = JSON.parse(readFileSync(payloadPath, "utf8"));
    scopeRefusal = await request("tools/call", { name: "submit_workflow_evidence", arguments: {
      commandOutputs: [{ ...packet.commandOutputs[0], clientItemId: "outside-issued-scope", repositoryScope: "repo-99" }],
    } });
  }
  result = await request("tools/call", { name: "report_status", arguments: { activity: "Resumed terminal reached Mission tools" } });
  writeFileSync(join(recordDir, "resume-mcp.json"), JSON.stringify({
    nativeId: RESUME_ID, missionHome: process.env.MISSION_HOME,
    sdkIdentity: process.env.MISSION_SESSION_ID ?? null,
    tools: listed.result.tools.map((tool) => tool.name), result: result.result, evidenceResult: evidenceResult?.result ?? null, scopeRefusal: scopeRefusal?.result ?? null,
  }));
  // A session with a V2 workflow makes its repair in the terminal, once the spec has seen the
  // findings typed there, and hands it in with the tool this resume brought along.
  if (process.env.MC_E2E_RESUME_SUBMITS === "1") {
    while (!existsSync(join(recordDir, "resume-submit"))) await new Promise((resolve) => setTimeout(resolve, 50));
    writeFileSync(join(process.cwd(), "work.txt"), `${REPAIRED_TEXT} in the terminal\n`);
    const submitted = await request("tools/call", { name: "submit_work", arguments: { summary: "I made the changes in the terminal." } });
    writeFileSync(join(recordDir, "resume-submitted.json"), JSON.stringify(submitted.result ?? submitted.error));
  }
  child.stdin.end();
  await new Promise((resolve) => child.once("exit", resolve));
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (existsSync(join(recordDir, "resume-stop"))) { clearInterval(timer); resolve(); }
    }, 50);
  });
  process.exit(0);
}
if (recordDir) {
  const resolvedMissionState =
    process.env.MISSION_HOME ?? process.env.FLEET_HOME ?? process.env.HARNESS_HOME ?? homedir();
  const stateProbe = join(resolvedMissionState, `.agent-state-resolution-${process.pid}.json`);
  mkdirSync(resolvedMissionState, { recursive: true });
  writeFileSync(stateProbe, JSON.stringify({ cwd: process.cwd() }));
  mkdirSync(join(recordDir, "claude"), { recursive: true });
  const stamp = `${Date.now()}-${process.pid}`;
  writeFileSync(
    join(recordDir, "claude", `invocation-${stamp}.json`),
    JSON.stringify(
      {
        argv: process.argv.slice(2),
        cwd: process.cwd(),
        // The three the driver deliberately strips, so a test can prove a headless run is
        // not wearing the daemon's terminal identity.
        tmuxPane: process.env.TMUX_PANE ?? null,
        weztermPane: process.env.WEZTERM_PANE ?? null,
        itermSession: process.env.ITERM_SESSION_ID ?? null,
        termProgram: process.env.TERM_PROGRAM ?? null,
        entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? null,
        missionHome: process.env.MISSION_HOME ?? null,
        residentStateDir: process.env.RESIDENT_STATE_DIR ?? null,
        fleetHome: process.env.FLEET_HOME ?? null,
        harnessHome: process.env.HARNESS_HOME ?? null,
        resolvedMissionState,
        stateProbe,
        hasMissionApiToken: Boolean(process.env.MISSION_API_TOKEN),
        missionApiTokenFile: process.env.MISSION_API_TOKEN_FILE ?? null,
        // The advisor's Off switch, so a spec can prove a pin reached the environment and an
        // Inherit launch left it alone.
        disableAdvisorTool: process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL ?? null,
        // The work unit the launch carried, so a spec can prove it reached the agent - and
        // that nothing reached it from the daemon or the pane when the launch carried none.
        listedEnvironmentMatches: process.env.E2E_LISTED_TOKEN === "synthetic-profile-credential",
        unlistedEnvironmentAbsent: process.env.E2E_UNLISTED_TOKEN === undefined,
        workUnitId: process.env.WORK_UNIT_ID ?? null,
      },
      null,
      2,
    ),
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

/** Fail the provider boundary unless the native Claude image blocks carry the manifest bytes. */
function verifyClaudeWorkflowImages(prompt, blocks) {
  const manifest = workflowImageManifest(prompt);
  if (manifest.length === 0) return true;
  const images = blocks.filter((block) => block?.type === "image");
  const observed = images.map((block) => {
    const bytes = Buffer.from(block?.source?.data ?? "", "base64");
    return {
      mimeType: block?.source?.media_type ?? null,
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });
  const valid = observed.length === manifest.length && observed.every((image, index) =>
    image.sha256 === manifest[index]?.sha256
    && image.bytes === manifest[index]?.bytes
    && image.mimeType === manifest[index]?.mimeType);
  if (recordDir) {
    writeFileSync(
      join(recordDir, "claude", `workflow-image-boundary-${Date.now()}-${process.pid}.json`),
      JSON.stringify({ valid, manifest, observed }, null, 2),
    );
  }
  if (!valid) process.stderr.write("fake-claude: workflow image pixels did not match the manifest\n");
  return valid;
}

// --- headless one-shot modes -----------------------------------------------------------

/**
 * The OTHER protocol this binary has to speak.
 *
 * App-owned work can arrive through either shipped transport. The print escape hatch runs
 * `claude -p --output-format json`: prompt on stdin, one JSON object on stdout, exit. The
 * default Agent SDK also uses a one-shot subprocess, but sends the prompt as a stream-json
 * user frame and expects a stream-json result frame back.
 *
 * Worth stating plainly because it is the more expensive half in practice: a dispatch fires
 * the titler before the session ever starts, so an e2e run that faked only the session would
 * still have spent real tokens on every dispatch. `--setting-sources=` is the deliberate
 * one-shot discriminator: app-owned SDK calls load no filesystem settings, while a live
 * session names the user, project, and local sources it inherits.
 */
if (process.argv.includes("--setting-sources=")) {
  runHeadlessSdk();
} else if (process.argv.includes("-p")) {
  const chunks = [];
  process.stdin.on("data", (c) => chunks.push(c));
  process.stdin.on("end", () => {
    const input = Buffer.concat(chunks).toString("utf8");
    let prompt = input;
    let blocks = [];
    try {
      const frame = JSON.parse(input);
      const content = frame?.message?.content;
      if (Array.isArray(content)) {
        blocks = content;
        prompt = content.filter((block) => block?.type === "text").map((block) => block.text).join("\n");
      }
    } catch {
      // Historical text-only print calls write the prompt directly.
    }
    if (!verifyClaudeWorkflowImages(prompt, blocks)) process.exit(1);
    if (
      argvValue("--output-format") === "stream-json"
      && prompt.includes("Query Upstart Jira. Mission Control reads the Jira tool results directly")
    ) {
      const jqlLine = prompt.split("\n").find((line) => line.startsWith("Run this exact JQL string: "));
      const jql = jqlLine ? JSON.parse(jqlLine.slice("Run this exact JQL string: ".length)) : "";
      process.stdout.write([
        JSON.stringify({
          type: "assistant",
          message: {
            content: [{
              type: "tool_use",
              id: "toolu_jira_e2e",
              name: "mcp__claude_ai_Atlassian_Rovo__searchJiraIssuesUsingJql",
              input: {
                cloudId: "d30daf5c-29ad-4817-bd10-bdd85ae8455f",
                jql,
                maxResults: 1,
              },
            }],
          },
        }),
        JSON.stringify({
          type: "user",
          message: {
            content: [{
              type: "tool_result",
              tool_use_id: "toolu_jira_e2e",
              content: "one empty Jira page",
            }],
          },
          tool_use_result: {
            content: "one empty Jira page",
            structuredContent: {
              issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        }),
        JSON.stringify({ type: "result", result: "Jira query completed" }),
      ].join("\n"));
      process.exit(0);
    }
    const finish = async () => {
      await holdIntentSummary(prompt);
      await holdWorktreeQa(prompt);
      if (foremanUsageFailure(prompt)) {
        process.stderr.write("Usage limit reached for this account. Check your plan and usage limits.");
        process.exit(1);
      }
      if (prompt.includes("E2E_PERSONA_TOKEN_EXHAUSTED")
        || (prompt.includes("E2E_PERSONA_TOKEN_AFTER_CONTRACT") && prompt.includes("Correction required:"))) {
        process.stdout.write(JSON.stringify({ type: "result", subtype: "error_during_execution",
          is_error: true, terminal_reason: "api_error",
          errors: [TOKEN_REFUSAL_DIAGNOSTIC] }));
        process.exit(1);
      }
      if (providerIsDown(prompt)) {
        process.stdout.write(JSON.stringify(PERSONA_PROVIDER_REFUSAL));
        process.exit(0);
      }
      process.stdout.write(JSON.stringify({ result: headlessAnswer(prompt) }));
      process.exit(0);
    };
    // Keep one workflow compaction visibly in flight so the browser can prove an accepted
    // submission opens its run before this provider child finishes. The marker sits in the
    // dispatched session's intent, and the prompt prefix keeps its title call instant.
    if (
      prompt.includes(SLOW_WORKFLOW_CONTEXT)
      && prompt.includes("Compact workflow intent without rewriting it.")
    ) {
      setTimeout(finish, SLOW_WORKFLOW_CONTEXT_MS);
    } else {
      finish();
    }
  });
} else {
  runSession();
}

/**
 * One deterministic answer per kind of headless call.
 *
 * A workflow Persona review arrives on this same `-p` protocol, and its prompt embeds the
 * published Persona guidance verbatim ("# Published Persona guidance"). That gives a spec a
 * clean steering channel with no new wiring: plant a marker in the guidance of the Persona
 * it creates, and this fake answers that reviewer - and only that reviewer - with a fixed,
 * schema-valid verdict. A FAIL is what makes workflow specs deterministic: it parks the run
 * in `waiting_for_session`, a stable state, instead of completing it or bouncing through
 * parse-failure retries.
 *
 * Goal reconciliation also gets a schema-valid deterministic answer. Foreman's prompted
 * completion path intentionally requires a resolved objective, so returning the title reply
 * there would leave every browser-driven session permanently fail-closed. Everything else,
 * including the titler, keeps the fixed title reply below.
 */
function untrustedJsonInput(prompt, name) {
  const marker = `${name}-untrusted`;
  const markerAt = prompt.indexOf(marker);
  const fenceAt = prompt.lastIndexOf("\n", markerAt) + 1;
  const bodyAt = prompt.indexOf("\n", markerAt) + 1;
  const fence = prompt.slice(fenceAt, markerAt);
  const closingAt = prompt.indexOf(`\n${fence}`, bodyAt);
  return JSON.parse(prompt.slice(bodyAt, closingAt).trim());
}

// A marked planner call fails at the real transport boundary, never at a route/UI stub.
function foremanUsageFailure(prompt) {
  return prompt.includes('You are the BACKLOG PLANNER') && prompt.includes('E2E_FOREMAN_USAGE_LIMIT');
}

/**
 * A marked backlog planner reply that names tasks by ID in its prose, as a model ignoring
 * the prompt's title rule would. The first listed task is the foundation; every other one
 * waits for it. The real `sanitizePlan` then decides what the board shows.
 */
function backlogPlannerCitingIds(prompt) {
  if (!prompt.includes("You are the BACKLOG PLANNER") || !prompt.includes("E2E_PLANNER_CITES_TASK_IDS")) {
    return null;
  }
  const ids = [...prompt.matchAll(/^### id: (.+)$/gm)].map((match) => match[1].trim());
  const [foundation, ...rest] = ids;
  // Any other task id the prompt carries - one a task's intent mentions without declaring it
  // a dependency - is cited too, the way a model repeating what it read would.
  const mentioned = [...new Set(prompt.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? [])]
    .filter((id) => !ids.includes(id));
  return JSON.stringify({
    tasks: [
      { id: foundation, dependsOn: [], reason: `Unblocks ${rest.join(", ")}.` },
      ...rest.map((id) => ({ id, dependsOn: [foundation], reason: `Waits for ${foundation} to land.` })),
    ],
    note: `${foundation} goes first; ${rest.join(", ")} build on it.`
      + (mentioned.length > 0 ? ` See ${mentioned.join(", ")}.` : ""),
  });
}

function headlessAnswer(prompt) {
  if (prompt.includes("strictly read-only worktree cleanup inspector")) {
    const qMatch = /<question>\n([\s\S]*?)\n<\/question>/.exec(prompt);
    const question = qMatch ? qMatch[1].trim() : "worktree inspection";
    const evMatch = /<evidence>\n([\s\S]*?)\n<\/evidence>/.exec(prompt);
    const evidence = evMatch ? evMatch[1] : "";
    const hasNotes = evidence.includes("notes.md");
    const hasScratch = evidence.includes("scratch.txt");
    const findings = [
      hasNotes ? "- Found untracked `notes.md` in the inspected worktree (read-only preview verified)." : null,
      hasScratch ? "- Found local `scratch.txt` in the unknown-repository folder." : null,
      "- No files were modified, deleted, or pushed during this read-only inspection.",
    ].filter(Boolean);
    return `**Read-only findings for:** ${question}\n\n${findings.join("\n")}`;
  }
  if (isEnsembleReviewPrompt(prompt) && prompt.includes("E2E_WINNER_LIVE_REVIEW")) {
    const labels = prompt.match(/Rank exactly these submissions, each once: (.+)\./)[1].split(", ");
    return JSON.stringify({
      recommendation: labels[0], comparison: "The first change is simpler.", caveats: [],
      subjects: labels.map((label, index) => ({
        label, score: 95 - index, rank: index + 1, strengths: ["Small change"], risks: [],
        rationale: "Reviewed the patch.", confidence: 0.9,
      })),
    });
  }
  if (prompt.includes("intent-change-untrusted")) {
    const { current, proposed } = untrustedJsonInput(prompt, "intent-change");
    const englishRetry = prompt.includes("Your previous summary was not in English.");
    // One line per comparison, so a spec can prove that something asked for none.
    if (recordDir) appendFileSync(join(recordDir, "intent-summary-calls.jsonl"), `${JSON.stringify({ current, proposed })}\n`);
    // A spec can script the replies for its own wording: the first attempt, then the retry.
    const scripted = scriptedIntentSummaries().find((entry) => entry.proposed === proposed);
    if (scripted) return JSON.stringify({ summary: englishRetry ? scripted.retry ?? scripted.first : scripted.first });
    if (proposed.includes("E2E_RETRY_RUSSIAN_SUMMARY")) {
      return JSON.stringify({
        summary: englishRetry
          ? "Backlog search must **include hibernated tasks** in the board column and rail panel."
          : "Способен уточнён: поиск в бэклоге **должен учитывать спящие задачи** в колонке доски и панели линии.",
      });
    }
    if (proposed.includes("E2E_RETRY_FRENCH_SUMMARY")) {
      return JSON.stringify({
        summary: englishRetry
          ? "Backlog search must **include hibernated tasks** in the board column."
          : "Notifications désormais actives.",
      });
    }
    if (current === "Block direct imports." && proposed === "Allow direct imports.") {
      return JSON.stringify({
        summary: englishRetry
          ? "Allow **direct imports** instead of blocking them."
          : "Import direct désormais possible.",
      });
    }
    if (current === "Keep daily alerts active." && proposed === "Keep daily alerts active with voting.") {
      return JSON.stringify({
        summary: englishRetry
          ? "Keep daily alerts active **with voting**."
          : "Keep daily alerts active: sauf vote.",
      });
    }
    if (current === "Keep daily alerts active for individual actions." && proposed === "Keep daily alerts active and allow collective action.") {
      return JSON.stringify({
        summary: englishRetry
          ? "Keep daily alerts active and **allow collective action**."
          : "Keep daily alerts active (sauf dimanche).",
      });
    }
    if (current === "Keep daily alerts active for individual actions." && proposed === "Keep daily alerts active and permit collective action.") {
      return JSON.stringify({
        summary: englishRetry
          ? "Keep daily alerts active and **permit collective action**."
          : "Keep daily alerts active [sauf dimanche].",
      });
    }
    if (current === "Keep daily alerts active for individual actions." && proposed === "Keep daily alerts active and enable collective action.") {
      return JSON.stringify({
        summary: englishRetry
          ? "Keep daily alerts active and **enable collective action**."
          : "Keep daily alerts active and **sauf dimanche**.",
      });
    }
    if (current === "Keep daily alerts active for individual actions." && proposed === "Keep daily alerts active and notify customer support.") {
      return JSON.stringify({
        summary: englishRetry
          ? "Keep daily alerts active and **notify customer support**."
          : "Keep daily alerts active and avec service client.",
      });
    }
    if (current === "Keep daily alerts active for individual actions." && proposed === "Keep the daily alerts and add ongoing training.") {
      return JSON.stringify({
        summary: englishRetry
          ? "Keep the daily alerts and **add ongoing training**."
          : "Keep the daily alerts avec formation continue.",
      });
    }
    if (proposed === "Search active backlog tasks and include hibernated tasks") {
      return JSON.stringify({
        summary: "Способен уточнён: поиск в бэклоге **должен учитывать спящие задачи** в колонке доски и панели линии.",
      });
    }
    if (proposed.includes("include hibernated tasks")) {
      if (!/\bEnglish\b/.test(prompt) || /\buser's language\b/i.test(prompt)) {
        return JSON.stringify({
          summary: "Способен уточнён: поиск в бэклоге **должен учитывать спящие задачи** в колонке доски и панели линии.",
        });
      }
      return JSON.stringify({
        summary: "Backlog search must **include hibernated tasks** in the board column and rail panel.",
      });
    }
    if (proposed === "Publish the release guide with diagrams") {
      return JSON.stringify({ summary: "Add **diagrams** to [the guide](/guide) with ![overview](/overview.png) and <em>captions</em>." });
    }
    if (current.includes("every Friday") && proposed.includes("every weekday")) {
      return JSON.stringify({ summary: "Send the sales digest **every weekday** instead of only on Fridays, and **link to the dashboard** instead of attaching a CSV." });
    }
    if (current.includes("ReviewModal.tsx") && proposed.includes("CHANGELOG.md")) {
      return JSON.stringify({ summary: "Switch from shipping the intent card to **rewriting the release notes** and changelog." });
    }
    return "{}";
  }
  if (prompt.includes("You are GitHub Inspector") && prompt.includes("E2E_INSPECTOR_GRANT_")) {
    const fixed = prompt.includes("+E2E_INSPECTOR_GRANT_FIXED");
    const prior = /- ([a-f0-9]+) - review\.txt:/.exec(prompt)?.[1];
    return JSON.stringify({ summary: fixed ? "Reviewed the repair" : "Found a placeholder",
      findings: fixed ? [] : [{ path: "review.txt", line: 1, severity: "major",
        title: "Replace placeholder", body: "The review file contains a placeholder." }],
      resolved: fixed && prior ? [prior] : [] });
  }
  const planner = backlogPlannerCitingIds(prompt);
  if (planner !== null) return planner;
  // Foreman's completion verifier, for a session whose objective carries the marker. Without
  // a verdict the worker can never reach a Workflow claim, so a spec that needs Foreman itself
  // to start a bound Workflow puts this marker in the dispatched request.
  if (
    prompt.startsWith("You are Foreman, verifying one unit of work")
    && prompt.includes("E2E_VERIFY_COMPLETE")
  ) {
    return JSON.stringify({
      complete: true,
      summary: "The requested change is present in the diff",
      gaps: [],
      resolved: [],
      confidence: 0.95,
    });
  }
  // Foreman's verifier judging the intent itself out of date (docs/plans/editable-intent, phase 4),
  // for a session whose objective carries the marker. The key is only answered when the prompt asks
  // for it, which it does with the editable-intent preview on. The draft call for the mismatch card
  // answers with a fixed replacement, so a spec can find it in the card's box.
  if (prompt.startsWith("You are Foreman, verifying one unit of work") && prompt.includes("E2E_INTENT_STALE")) {
    const asked = prompt.includes("## Intent review (policy from Mission Control - NOT evidence)");
    return JSON.stringify({
      complete: false,
      summary: "The parser is built, but the operator now wants the lexer",
      gaps: [{ id: "lexer-missing", severity: "blocking", kind: "incomplete", path: "src/lexer.ts",
        detail: "No `Lexer` exists yet", fix: "Build the lexer" }],
      resolved: [],
      confidence: 0.9,
      ...(asked ? { intentStale: { reason: "The operator asked for the lexer after the intent was written." } } : {}),
    });
  }
  if (prompt.startsWith("You are Foreman, drafting a replacement") && prompt.includes("E2E_INTENT_STALE")) {
    return JSON.stringify({ proposedIntent: "E2E_INTENT_STALE build the lexer instead of the parser" });
  }
  if (
    prompt.includes(SLOW_WORKFLOW_CONTEXT)
    && prompt.includes("Compact workflow intent without rewriting it.")
  ) {
    return JSON.stringify({ constraints: [], acceptanceCriteria: [], canonicalCriteria: [] });
  }
  if (prompt.includes("Compact workflow intent without rewriting it.")) {
    const input = JSON.parse(prompt.slice(prompt.lastIndexOf("\n\n") + 2));
    const criterion = input.refinedGoal || input.rawGoal || "The submitted workflow outcome is correct";
    return JSON.stringify({
      constraints: [],
      acceptanceCriteria: [criterion],
      canonicalCriteria: [{
        text: criterion,
        ...(criterion === "Pull request opened documenting the verified implementation" ? { fulfilledByAction: "pull_request" } : {}),
        material: true,
        suggestedProofClass: "visual",
      }],
    });
  }
  if (prompt.includes("Classify publication timing for existing frozen workflow criteria.")) {
    const input = untrustedJsonInput(prompt, "workflow-criterion-fulfillment");
    return JSON.stringify({ classifications: input.criteria.map((criterion) => ({
      criterionId: criterion.criterionId,
      fulfilledByAction: criterion.text === "Legacy pull request opened documenting the verified implementation" ? "pull_request" : null,
    })) });
  }
  if (prompt.includes("Reconcile author coverage claims to stable workflow criteria without rewriting either.")) {
    const input = untrustedJsonInput(prompt, "workflow-criterion-reconciliation");
    const criteria = Array.isArray(input.canonicalCriteria) ? input.canonicalCriteria : [];
    const claims = Array.isArray(input.authorCoverage) ? input.authorCoverage : [];
    return JSON.stringify({
      criterionMappings: criteria.slice(0, claims.length).map((criterion, ordinal) => ({
        canonicalCriterionOrdinal: criterion.canonicalCriterionOrdinal,
        matchedClientCriterionIds: [claims[ordinal].clientCriterionId],
      })),
    });
  }
  // This marker proves a run-scoped directive reached the Persona prompt in the promised
  // position. The published Persona still carries E2E_FAIL_VERDICT, so only checking this
  // higher-priority prefix first can turn that same reviewer into a pass in a later round.
  if (
    prompt.startsWith("# EXTREMELY CRITICAL OPERATOR DIRECTIVE")
    && prompt.includes("E2E_DIRECTIVE_PASS_VERDICT")
  ) {
    return JSON.stringify({
      verdict: "pass",
      summary: "Deterministic e2e directive approval",
      approvalDetails: { reason: "The run-scoped operator directive was applied", evidence: [] },
      confidence: 0.95,
    });
  }
  /*
   * The same reviewer, still objecting, but in different words.
   *
   * A reviewer that rewords a title it keeps raising retires the old change key and opens a new
   * one, and the worklist has to say what is actually known about the retired half: its reviewer
   * looked again and did not pass, so nothing confirmed the fix. That state is unreachable from
   * a fixture whose fail verdict is a fixed string, which is what this second title is for.
   */
  if (
    prompt.startsWith("# EXTREMELY CRITICAL OPERATOR DIRECTIVE")
    && prompt.includes("E2E_DIRECTIVE_REWORD_VERDICT")
  ) {
    return JSON.stringify({
      verdict: "fail",
      summary: "Deterministic e2e objection, restated",
      requestedChanges: [
        { basis: "substantive",
          title: "E2E reworded change",
          rationale: "This reviewer is scripted to restate its objection",
          evidence: [{ kind: "goal", quote: "deterministic e2e evidence" }],
        },
      ],
      confidence: 0.9,
    });
  }
  /* The slow reviewer's answer, once its delay has elapsed. Its own title, so a spec can tell
     the change it raises from the instant reviewers' one. */
  if (prompt.includes(SLOW_FAIL_VERDICT)) {
    return JSON.stringify({
      verdict: "fail",
      summary: "Deterministic e2e objection, after a wait",
      requestedChanges: [
        { basis: "substantive",
          title: "E2E slow requested change",
          rationale: "This reviewer is scripted to object after a delay",
          evidence: [{ kind: "goal", quote: "deterministic e2e evidence" }],
        },
      ],
      confidence: 0.9,
    });
  }
  /*
   * The BUILT-IN Test Evidence Auditor, which cannot be steered the usual way.
   *
   * Every other reviewer in this suite is answered by a marker a spec planted in the Persona
   * it created. That is impossible for this one: it is the shipped built-in, `personas.update`
   * refuses a builtin, and its NAME is what makes the engine treat an attempt as an auditor
   * attempt and append the `test_evidence_audit` telemetry - so a spec measuring that telemetry
   * has to run this exact Persona and no copy of it. It is recognised by a distinctive line of
   * its own published guidance instead, and answered with a fixed, schema-valid refusal that
   * asks for the missing artifact the scout report found most often: rendered pixels.
   */
  if (prompt.includes("Asks whether the submitted work has been shown to do what was asked")) {
    return JSON.stringify({
      verdict: "fail",
      summary: "Deterministic e2e evidence objection",
      requestedChanges: [
        { basis: "substantive",
          title: "Attach a screenshot of the rendered result",
          rationale: "Nothing in this submission shows the rendered pixels a person would see.",
          evidence: [{ kind: "goal", quote: "deterministic e2e evidence" }],
        },
      ],
      confidence: 0.9,
    });
  }
  if (prompt.includes("E2E_CONTRACT_REVIEW")) {
    if (prompt.includes("E2E_CORRECT_REVIEW") && prompt.includes("Correction required:")) {
      return JSON.stringify({ verdict: "pass", summary: "Corrected substantive review", approvalDetails: { reason: "Evidence proves the requested behavior", evidence: [] }, confidence: 1 });
    }
    return JSON.stringify({ verdict: "fail", summary: "Registration objection", requestedChanges: [{ basis: "coverage_registration", title: "Register coverage", rationale: "Missing coverage declaration", evidence: [{ kind: "goal", quote: "E2E coverage" }] }], confidence: 1 });
  }
  // Local Inspector in a V2 run, recognised by the daemon's own words. It has a finding until the
  // repair is in the diff, and then says by its fingerprint that the finding is gone.
  if (prompt.includes("Reply with only one JSON object. It takes these fields:")) {
    if (!prompt.includes(REPAIRED_TEXT)) {
      return JSON.stringify({ summary: "One thing to fix", resolved: [], findings: [
        { path: "work.txt", line: 1, severity: "major", title: "The file is only a first try", body: "It says so itself." },
      ] });
    }
    const open = [...prompt.matchAll(/^- ([a-f0-9]+) - work\.txt:/gm)].map((match) => match[1]);
    return JSON.stringify({ summary: "The finding is gone", findings: [], resolved: open });
  }
  // Passes once the session's repair is in the work it is shown, so a spec that sees it pass has
  // seen a copy of the repaired checkout reach the judge.
  if (prompt.includes("E2E_PASS_WHEN_REPAIRED") && prompt.includes(REPAIRED_TEXT)) {
    return JSON.stringify({
      verdict: "pass", summary: "The repair is in the work",
      approvalDetails: { reason: "The file says it was repaired", evidence: [] }, confidence: 0.9,
    });
  }
  // The same, for the repair that a session makes after it moved to a terminal.
  if (prompt.includes("E2E_PASS_ONCE_IN_TERMINAL") && prompt.includes(`${REPAIRED_TEXT} in the terminal`)) {
    return JSON.stringify({
      verdict: "pass", summary: "The terminal's repair is in the work",
      approvalDetails: { reason: "The file says where it was repaired", evidence: [] }, confidence: 0.9,
    });
  }
  if (["E2E_FAIL_VERDICT", "E2E_PASS_WHEN_REPAIRED", "E2E_PASS_ONCE_IN_TERMINAL"].some((marker) => prompt.includes(marker))) {
    return JSON.stringify({
      verdict: "fail",
      summary: "Deterministic e2e objection",
      requestedChanges: [
        { basis: "substantive",
          title: "E2E requested change",
          rationale: "This reviewer is scripted to ask for changes",
          evidence: [{ kind: "goal", quote: "deterministic e2e evidence" }],
        },
      ],
      confidence: 0.9,
    });
  }
  if (prompt.includes("E2E_PASS_VERDICT") || prompt.includes("E2E_DOWN_WHILE_TOLD")) {
    return JSON.stringify({
      verdict: "pass",
      summary: "Deterministic e2e approval",
      approvalDetails: { reason: "This reviewer is scripted to approve", evidence: [] },
      confidence: 0.9,
    });
  }
  if (prompt.includes("You reconcile the intent of an AI coding session")) {
    // The instruction ends at the next section, whichever follows it: the answered reply, the
    // conversation, or the closing directive.
    const objective = prompt.match(
      /## The specific unresolved instruction to classify now\n([\s\S]*?)(?:\n\n## |\n\nNow output)/,
    )?.[1]?.trim() || "Complete the e2e task";
    if (objective === "skip the E2E for now, the harness is broken") {
      return JSON.stringify({ relationship: "steer", objective: "Ship the steering context feature",
        goal: "Ship the steering context feature", focus: objective,
        reason: "The human deferred a step while its harness is broken" });
    }
    // An amendment that keeps the current objective as its prefix: the classifier's own change
    // to the intent, with no click, which the Intent tab logs and offers to revert.
    if (objective.includes("E2E_AMEND_EXTEND")) {
      const current = prompt.match(/## Current durable objective\n([\s\S]*?)\n\n## /)?.[1]?.trim() || "Complete the e2e task";
      const amended = `${current} and its changelog`;
      return JSON.stringify({ relationship: "amend", objective: amended, goal: amended,
        focus: "Add the changelog", reason: "The human added the changelog to the deliverable" });
    }
    // Steering that keeps the current objective. Paired with a handoff restriction such as
    // "Do not open a PR." in the same turn, the refiner adds the operator's hold to the intent
    // itself: a change with no click whose revert would lift that hold.
    if (objective.includes("E2E_STEER_KEEP")) {
      const current = prompt.match(/## Current durable objective\n([\s\S]*?)\n\n## /)?.[1]?.trim() || "Complete the e2e task";
      return JSON.stringify({ relationship: "steer", objective: current, goal: current,
        focus: "Keep going", reason: "The human steered without changing the deliverable" });
    }
    // A replacement: the objective is the text after the marker. In a judged session (Foreman
    // invited, or a workflow bound) with the editable-intent preview on, this opens an intent
    // card instead of moving the intent; under the task's stop-asking grant it applies with no
    // click (docs/plans/editable-intent, phase 2).
    if (objective.includes("E2E_INTENT_REPLACE")) {
      const replaced = objective.slice(objective.indexOf("E2E_INTENT_REPLACE") + "E2E_INTENT_REPLACE".length).trim()
        || "Replace the e2e task";
      return JSON.stringify({ relationship: "replace", objective: replaced, goal: replaced,
        focus: replaced, reason: "The human replaced the deliverable" });
    }
    // A pick between offered options, misread as an amendment whose objective does not keep
    // the current one as its prefix: the shape that used to latch a session's goal for good.
    if (objective.includes("E2E_AMEND_SHRINK")) {
      return JSON.stringify({ relationship: "amend", objective: "Implement option B only",
        goal: "Implement option B only", focus: "Implement option B",
        reason: "The human picked option B" });
    }
    return JSON.stringify({
      relationship: "initial",
      objective,
      goal: objective,
      focus: objective,
      reason: "This is the first substantive e2e instruction",
    });
  }
  // A fixed title, so the card's name is deterministic and a spec can assert on it
  // instead of on whatever the titler's fallback happens to title-case the task into.
  return "E2E Mock Session";
}

// Comparison replies a spec wrote for its own wording: `[{ proposed, first, retry? }]`, where
// `null` is the model abstaining. Kept in the record directory because this file is copied away
// from its siblings before it runs.
function scriptedIntentSummaries() {
  const path = recordDir && join(recordDir, "intent-summary-replies.json");
  return path && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
}

// Hold only the comparison, never the classifier or title call carrying the same marker.
// The review answer cancels this child, or the spec releases it after making the card stale.
async function holdIntentSummary(prompt) {
  if (!recordDir || !prompt.includes("intent-change-untrusted") || !prompt.includes("E2E_HOLD_INTENT_SUMMARY")) return;
  writeFileSync(join(recordDir, "intent-summary-started"), "started");
  const watchdog = setTimeout(() => process.exit(1), HELD_REVIEW_MS);
  while (!existsSync(join(recordDir, "intent-summary-release"))) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  clearTimeout(watchdog);
}

/** Let E2E specs observe the Inbox card advancing out of To answer before the Q&A answer lands. */
async function holdWorktreeQa(prompt) {
  if (!recordDir || !prompt.includes("strictly read-only worktree cleanup inspector")) return;
  if (!existsSync(join(recordDir, "worktree-qa-hold"))) return;
  writeFileSync(join(recordDir, "worktree-qa-started"), "started");
  const watchdog = setTimeout(() => process.exit(1), HELD_REVIEW_MS);
  while (!existsSync(join(recordDir, "worktree-qa-release"))) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  clearTimeout(watchdog);
}

/** Speak the Agent SDK's one-shot stream protocol without becoming a live session. */
function runHeadlessSdk() {
  const schema = argvValue("--json-schema");
  const rl = createInterface({ input: process.stdin });
  let answered = false;

  const emit = (frame) => {
    process.stdout.write(`${JSON.stringify(frame)}\n`);
  };

  const finish = async (prompt, blocks) => {
    if (answered) return;
    answered = true;
    // A private form subscription inherits only the fixture HOME. Record the
    // exact projection there and let a spec hold a turn across an edit or opt-out.
    if (/^\{"form":\{"formId":"(?:dispatch|inbox|settings)"/.test(prompt)) {
      const { form, speech } = JSON.parse(prompt);
      appendFileSync(join(homedir(), "form-turns.jsonl"), prompt + "\n");
      const last = speech.at(-1).text;
      if (last === "provider unavailable" || last.startsWith("fallback fixture")) process.exit(1);
      if (last.includes("slow")) {
        while (!existsSync(join(homedir(), "form-release"))) await new Promise(resolve => setTimeout(resolve, 25));
      }
      const repo = form.fields.find(field => field.id === "repository");
      const inbox = form.formId === "inbox";
      const crew = form.formId !== "dispatch" ? undefined : {
        "fix login using GPT Sol 6.2 at high effort": { repository: repo.options[0]?.id, intent: "Fix login", model: "GPT Sol 6.2", effort: "high" },
        "fix login using GPT Sol 6.10 at medium effort": { repository: repo.options[0]?.id, intent: "Fix login", model: "GPT Sol 6.10", effort: "medium" },
        "fix login using GPT 5.6 Sol at high effort": { repository: repo.options[0]?.id, intent: "Fix login", model: "GPT 5.6 Sol", effort: "high" },
        "fix login using GPT 7 Sol": { intent: "Fix login", model: "GPT 7 Sol" },
        "use GPT 5.4 with max effort": { model: "GPT 5.4", effort: "max" },
        "use GPT 5.6 Sol on Codex at high effort": { model: "GPT 5.6 Sol on Codex", effort: "high" },
        "actually use GPT 5.4": { model: "GPT 5.4" },
        "actually use medium effort": { effort: "medium" },
        "clear the model override": { model: null },
        "clear the effort override": { effort: null },
        "use GPT 5.4 at high effort to scout the slow login": { model: "GPT 5.4", effort: "high", kind: "scout", intent: "Scout the slow login" },
        "fix checkout in Payments v2": { repository: repo.options[0]?.id, intent: "Fix checkout", work_stream: "Payments v2" },
        "fix checkout in Payments v2 and send it": { repository: repo.options[0]?.id, intent: "Fix checkout", work_stream: "Payments v2" },
        "fix checkout in Stream 50": { repository: repo.options[0]?.id, intent: "Fix checkout", work_stream: "Stream 50" },
        "fix checkout in Offpage Billing and send it": { repository: repo.options[0]?.id, intent: "Fix checkout", work_stream: "Offpage Billing" },
        "put it in Offpage Billing": { work_stream: "Offpage Billing" },
        "put it in Payments": { work_stream: "Payments" },
        "reset work stream to default": { work_stream: null },
        "put it in Old Launch": { work_stream: "Old Launch" },
      }[last];
      const settings = form.formId === "settings";
      const set = settings ? last.includes("uncertain") ? {} : { destination: "format-messages" }
        : inbox ? last.includes("approve this bundle") ? { "choice.approve-final-bundle": "approve" }
        : last.includes("other answer") ? (form.fields.some((f) => f.id === "note.db") ? { "other.db": "Local disk", "note.db": "Keep the index" } : { "other.db": "Local disk" })
        : last.includes("uncertain") ? {} : { answer: last.replace(/ and send it$/, "") }
        : crew ?? (last.startsWith("submission fixture ")
        ? { repository: repo.options[0]?.id, intent: last.replace(/^submission fixture /, "").replace(/ and send it$/, "") }
        : last.includes("switch repository")
        ? { repository: repo.options.find(option => option.id !== repo.value)?.id, intent: "Fix login" }
        : last.includes("kind chat") ? { kind: "chat", intent: "Review the login flow" }
        : last.includes("label") ? { labels: "auth", intent: "Model description", repository: repo.options[0]?.id }
        : last.includes("scout") ? { kind: "scout" } : { intent: last });
      const patch = { set, unsure: settings ? last.includes("uncertain") ? ["destination"] : [] : inbox ? (last.includes("uncertain") ? ["choice.db"] : []) : last.includes("label") ? ["kind"] : [],
        submitIntent: { wants: settings || last.endsWith(" and send it"), confidence: 1 } };
      emit({ type: "result", subtype: "success", is_error: false, session_id: SESSION_ID,
        result: JSON.stringify(patch), structured_output: patch, modelUsage: { "fixture-haiku": {} } });
      process.exit(0);
    }
    await holdIntentSummary(prompt);
    await holdWorktreeQa(prompt);
    if (!verifyClaudeWorkflowImages(prompt, blocks)) process.exit(1);
    const ensembleReview = isEnsembleReviewPrompt(prompt);
    if (ensembleReview && prompt.includes(HELD_REVIEW)) {
      setTimeout(() => process.exit(1), HELD_REVIEW_MS);
      return;
    }
    if (ensembleReview && prompt.includes(FAILED_REVIEW)) process.exit(1);
    if (ensembleReview && prompt.includes(FAIL_THEN_HOLD_REVIEW)) {
      // Down for the whole infrastructure budget, then in flight and staying there.
      if ((failThenHoldCount(prompt) ?? 1) <= 3) process.exit(1);
      setTimeout(() => process.exit(1), HELD_REVIEW_MS);
      return;
    }
    if (foremanUsageFailure(prompt)) {
      emit({ type: "result", subtype: "error_during_execution", is_error: true,
        session_id: SESSION_ID, errors: ["Usage limit reached for this account. Check your plan and usage limits."] });
      process.exit(0);
    }
    if (prompt.includes("E2E_PERSONA_TOKEN_EXHAUSTED")
      || (prompt.includes("E2E_PERSONA_TOKEN_AFTER_CONTRACT") && prompt.includes("Correction required:"))) {
      emit({ type: "result", subtype: "error_during_execution", is_error: true,
        terminal_reason: "api_error", session_id: SESSION_ID,
        errors: [TOKEN_REFUSAL_DIAGNOSTIC] });
      process.exit(0);
    }
    if (providerIsDown(prompt)) {
      emit({ ...PERSONA_PROVIDER_REFUSAL, session_id: SESSION_ID });
      process.exit(0);
    }
    if (prompt.includes("<<<UNTRUSTED_REPLY ordinal=")) {
      const blocks = [];
      const paraRe = /<<<PARAGRAPH replyOrdinal=(\d+) paragraphOrdinal=(\d+)>>>\n([\s\S]*?)\n<<<END_PARAGRAPH>>>/gu;
      let match;
      while ((match = paraRe.exec(prompt))) {
        blocks.push({
          replyOrdinal: Number(match[1]),
          paragraphOrdinal: Number(match[2]),
          quote: match[3],
        });
      }
      if (process.env.MC_FAKE_INBOX_SUMMARY_LOG) {
        try {
          mkdirSync(dirname(process.env.MC_FAKE_INBOX_SUMMARY_LOG), { recursive: true });
          appendFileSync(
            process.env.MC_FAKE_INBOX_SUMMARY_LOG,
            `${JSON.stringify({ at: Date.now(), argv: process.argv.slice(2), prompt, blocksCount: blocks.length })}\n`,
          );
        } catch {
          // Best-effort diagnostic fixture log.
        }
      }
      const mode = process.env.MC_FAKE_INBOX_SUMMARY_MODE ?? "exact";
      let selections;
      if (mode === "hallucinate-ci-passed" || prompt.includes("FIXTURE_1_HALLUCINATE")) {
        selections = blocks.map((b, i) => (i === 0 ? { ...b, quote: "CI passed." } : b));
      } else if (mode === "omit-correction" || prompt.includes("FIXTURE_2_OMIT_CORRECTION")) {
        selections = blocks.filter((b) => b.replyOrdinal <= 2);
      } else {
        // Default exact control: collapse earlier consecutive identical single-paragraph repeats only.
        selections = blocks.filter((b, idx) => {
          const next = blocks[idx + 1];
          return !(next && next.replyOrdinal === b.replyOrdinal + 1 && next.paragraphOrdinal === 1 && b.paragraphOrdinal === 1 && next.quote === b.quote);
        });
      }
      const payload = { selections };
      emit({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: SESSION_ID,
        result: JSON.stringify(payload),
        structured_output: payload,
        modelUsage: { "claude-haiku-4-5": { inputTokens: 120, outputTokens: 40, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.0001 } },
      });
      process.exit(0);
    }
    const answer = headlessAnswer(prompt);
    let structuredOutput;
    if (schema !== undefined) {
      try {
        structuredOutput = JSON.parse(answer);
      } catch {
        // Preserve the old fake's invalid-answer behavior for tests that deliberately make
        // an unmarked structured call. The production schema parser must reject this string.
        structuredOutput = answer;
      }
    }
    emit({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: SESSION_ID,
      result: answer,
      ...(schema === undefined ? {} : { structured_output: structuredOutput }),
    });
    process.exit(0);
  };

  rl.on("line", (line) => {
    if (!line.trim()) return;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }

    if (frame.type === "control_request") {
      emit({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: frame.request_id,
          response: frame.request?.subtype === "get_usage"
            ? { rate_limits_available: false }
            : {},
        },
      });
      return;
    }
    if (frame.type !== "user") return;

    const raw = frame.message?.content;
    const prompt =
      typeof raw === "string"
        ? raw
        : Array.isArray(raw)
          ? raw.filter((block) => block?.type === "text").map((block) => block.text).join("\n")
          : "";
    if (
      prompt.includes(SLOW_WORKFLOW_CONTEXT)
      && prompt.includes("Compact workflow intent without rewriting it.")
    ) {
      setTimeout(() => finish(prompt, Array.isArray(raw) ? raw : []), SLOW_WORKFLOW_CONTEXT_MS);
    } else if (prompt.includes(SLOW_FAIL_VERDICT)) {
      setTimeout(() => finish(prompt, Array.isArray(raw) ? raw : []), SLOW_FAIL_VERDICT_MS);
    } else {
      finish(prompt, Array.isArray(raw) ? raw : []);
    }
  });
}

function runSession() {

// --- the transcript file the dashboard actually renders -------------------------------

// Claude's own encoding (every non-alphanumeric to `-`), spelled out here rather than imported
// from `claudeProjectDir`: this stands in for Claude, so it must not agree with the daemon's
// helper by construction. Claude's 200-character cut never applies to a fixture's cwd.
const projectDir = join(homedir(), ".claude", "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-"));
mkdirSync(projectDir, { recursive: true });
const transcriptPath = join(projectDir, `${SESSION_ID}.jsonl`);
// Created eagerly: `resolveTranscriptPath` returns null for a path that does not exist yet,
// and the `bound` event that carries it fires as soon as the first frame lands.
// A resumed CLI appends to the existing native conversation. Preserving that file is also
// what keeps the dashboard's transcript cursor valid across an SDK subprocess replacement.
const resumedTranscript = RESUME_ID !== undefined && existsSync(transcriptPath);
if (!resumedTranscript) writeFileSync(transcriptPath, "");

const resumedRecordCount = resumedTranscript
  ? readFileSync(transcriptPath, "utf8").split("\n").filter(Boolean).length
  : 0;
let turn = resumedRecordCount;
function appendTurn(role, content, record = {}, messageFields = {}) {
  turn += 1;
  const uuid = record.uuid ?? `${role}-${turn}`;
  const runtime = role === "assistant"
    ? {
        model: turnModel,
        // Fable's fixture deliberately mirrors the screenshot regression: 184k tokens is
        // 92% only under the incorrect 200k fallback, and 18% under its real 1M window.
        ...(turnModel === "claude-fable-5" || appendedSystemPrompt.includes("Fixture scheduled finding:")
          ? {
              usage: {
                input_tokens: turnModel === "claude-fable-5" ? 184_000 : 1_000,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                output_tokens: 100,
              },
            }
          : {}),
      }
    : {};
  appendFileSync(
    transcriptPath,
    `${JSON.stringify({
      type: role,
      uuid,
      timestamp: new Date().toISOString(),
      // Top level, beside the record's own type - not inside `message`, where the model and
      // usage live. That is where the real CLI puts it, and where the daemon reads it.
      ...(role === "assistant" ? { effort } : {}),
      ...record,
      message: { role, content, ...runtime, ...messageFields },
    })}\n`,
  );
  return uuid;
}

/**
 * Record a message the running turn took in the form Claude Code usually uses: a
 * `queued_command` attachment on that turn, with no `user` record. A fake that wrote only a
 * `user` record here hid the daemon's failure to read the attachment behind a green spec.
 * `STEER_RECORDED_TWICE` adds the matching `user` record that can also follow it.
 */
function appendQueuedCommand(prompt) {
  turn += 1;
  const timestamp = new Date().toISOString();
  appendFileSync(
    transcriptPath,
    `${JSON.stringify({
      type: "attachment",
      uuid: `queued-${turn}`,
      isSidechain: false,
      userType: "external",
      timestamp,
      attachment: { type: "queued_command", commandMode: "prompt", origin: null, prompt, timestamp },
    })}\n`,
  );
}

/**
 * The records Claude Code writes between a request and its final when the model runs two
 * tools at once and a hook reports back, in the CLI's own shapes: each tool result hangs
 * off its own `tool_use` record, the later-finishing result is written last, and a
 * scaffolding attachment continues the parent chain. Returns the record the final follows.
 */
function appendParallelChecks(parentUuid) {
  const tool = (id, command, parent) => appendTurn("assistant",
    [{ type: "tool_use", id, name: "Bash", input: { command } }], { parentUuid: parent }, { stop_reason: "tool_use" });
  const result = (id, source) => appendTurn("user", [{ type: "tool_result", tool_use_id: id, content: "ok" }],
    { parentUuid: source, sourceToolAssistantUUID: source, toolUseResult: { stdout: "ok" } });
  const lint = tool("toolu_parallel_lint", "npm run lint", parentUuid);
  const typecheck = tool("toolu_parallel_typecheck", "npm run typecheck", lint);
  result("toolu_parallel_typecheck", typecheck);
  const finishedLast = result("toolu_parallel_lint", lint);
  turn += 1;
  const attachment = `attachment-${turn}`;
  appendFileSync(transcriptPath, `${JSON.stringify({
    type: "attachment", uuid: attachment, parentUuid: finishedLast, isSidechain: false, userType: "external",
    timestamp: new Date().toISOString(), attachment: { type: "edited_text_file", filename: "README.md", snippet: "" },
  })}\n`);
  return attachment;
}

// --- the control protocol -------------------------------------------------------------

function emit(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function ok(requestId, response = {}) {
  emit({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
}

emit({ type: "system", subtype: "init", session_id: SESSION_ID, model: MODEL });

/**
 * The scripted reply.
 *
 * Echoes the prompt rather than returning a constant so a test that sends three messages
 * can tell the three replies apart - a constant would pass even if only the first turn
 * ever rendered.
 */
function replyTo(prompt) {
  const publish = /^Publish (\S+) as a Claude artifact\./.exec(prompt);
  if (publish) return publishReply(publish[1]);
  // Copilot's console spec: an answer carrying an in-app link, which must navigate in place.
  if (prompt.includes(COPILOT_LINK_TURN)) return "Open [Voice settings](#/settings/voice?anchor=voice%2Fmode) to choose how voice listens.";
  return `Mock reply to: ${prompt}`;
}

/**
 * Opt-in test fixture for #1441. Model the reported CLI double suppression using an actual
 * plugin manifest/MCP configuration and a connector with the same URL. This does not test
 * upstream Claude Code's implementation; the surviving plugin is probed over real loopback MCP.
 */
function duplicatePluginState() {
  const fixturePath = recordDir && join(recordDir, "duplicate-plugin-fixture.json");
  if (!fixturePath || !existsSync(fixturePath)) return null;
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
  const manifest = JSON.parse(readFileSync(join(fixture.pluginRoot, ".claude-plugin", "plugin.json"), "utf8"));
  const config = JSON.parse(readFileSync(join(fixture.pluginRoot, ".mcp.json"), "utf8"));
  const plugins = Object.entries(config.mcpServers).map(([name, server]) => ({
    name: `plugin:${manifest.name}:${name}`, url: server.url,
  }));
  const raw = argvValue("--settings") ?? "{}";
  const flags = raw.trimStart().startsWith("{") ? JSON.parse(raw) : {};
  const strict = process.argv.includes("--strict-mcp-config");
  const connectors = strict || flags.disableClaudeAiConnectors === true
    || flags.env?.ENABLE_CLAUDEAI_MCP_SERVERS === "false" ? [] : [fixture.connector];
  const duplicates = new Set(connectors.filter((connector) => plugins.some((plugin) => plugin.url === connector.url)).map((connector) => connector.url));
  return {
    duplicateConfigured: plugins.some((plugin) => plugin.url === fixture.connector.url),
    plugins: strict ? [] : plugins.filter((plugin) => !duplicates.has(plugin.url)),
    connectors: connectors.filter((connector) => !duplicates.has(connector.url)),
  };
}

async function probeDuplicatePlugin() {
  const state = duplicatePluginState();
  const tools = [];
  const results = [];
  for (const plugin of state.plugins) {
    const endpoint = new URL(plugin.url);
    if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1") throw new Error("plugin fixture must use loopback HTTP");
    let sequence = 0;
    const rpc = async (method, params, notification = false) => {
      const response = await fetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-03-26" },
        body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id: ++sequence }), method, params }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`plugin MCP ${method}: HTTP ${response.status}`);
      if (notification) return;
      const message = await response.json();
      if (message.error) throw new Error(JSON.stringify(message.error));
      return message.result;
    };
    await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "duplicate-plugin-fixture", version: "1" } });
    await rpc("notifications/initialized", {}, true);
    const listed = await rpc("tools/list", {});
    for (const tool of listed.tools) {
      tools.push(`${plugin.name}/${tool.name}`);
      const called = await rpc("tools/call", { name: tool.name, arguments: {} });
      if (called.isError) throw new Error("plugin tool returned an error");
      results.push(...called.content.filter((part) => part.type === "text").map((part) => part.text));
    }
  }
  const proof = { duplicateConfigured: state.duplicateConfigured, connectors: state.connectors.map((server) => server.name), plugins: state.plugins.map((server) => server.name), tools, results };
  const dir = join(recordDir, "plugin-probes");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${SESSION_ID}.json`), JSON.stringify(proof));
  return `Duplicate MCP fixture (simulated Claude deduplication):\nConnectors: ${proof.connectors.join(", ") || "none"}\nPlugin tools: ${tools.join(", ") || "none"}\n${results.join("\n")}`;
}

/**
 * Claude Code's `Artifact` gate, as measured against the real CLI: an SDK entrypoint (the
 * Agent SDK sets `sdk-ts` when the launch did not) withholds the tool unless
 * `CLAUDE_CODE_ARTIFACT` is truthy, and an explicit falsy value withholds it everywhere. So
 * the Files tab's Publish request only reaches a link in a session whose launch env opted in,
 * which is the contract the Agent SDK driver has to keep. Nothing is uploaded: the link is
 * derived from the file's bytes, and a file that is not on disk is refused like the tool would.
 */
function publishReply(path) {
  const flag = (process.env.CLAUDE_CODE_ARTIFACT ?? "").trim().toLowerCase();
  const sdk = ["sdk-ts", "sdk-py", "sdk-cli"].includes(process.env.CLAUDE_CODE_ENTRYPOINT ?? "");
  const available = ["0", "false", "no", "off"].includes(flag)
    ? false
    : !sdk || ["1", "true", "yes", "on"].includes(flag);
  if (!available) {
    return "I couldn't publish it: this session doesn't have the Artifact tool, so there's no claude.ai link.";
  }
  const file = resolve(process.cwd(), path);
  if (!existsSync(file)) return `I couldn't publish it: ${path} does not exist.`;
  const id = createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 32);
  return `Published ${path} as a Claude artifact: https://claude.ai/artifact/${id}`;
}

// ---------------------------------------------------------------------------
// The scout scenario
// ---------------------------------------------------------------------------

/**
 * What a scout does when the daemon tells it to, with no model call anywhere.
 *
 * This fake is a COST DAM everywhere else; here it is also the only way to prove the scout
 * contract end to end. The daemon appends a report requirement to every scout intent and
 * then refuses to complete the task until a verified archive exists, and both halves of that
 * are invisible unless something actually reads the prompt and calls the real MCP route. So
 * this reacts to the marker the daemon composes, writes a static page into its own checkout,
 * and posts to `/mcp/scouts/submit` over loopback with the harness token and the daemon-issued
 * checkout credential - the same request the bundled MCP server makes, without the MCP server.
 *
 * Everything it needs is inherited env: `MISSION_HOME` (the token file) and `MISSION_PORT`
 * (the daemon this dispatch came from). Nothing here reaches a model API, and nothing is
 * scripted by the spec beyond the words in the task's own intent.
 */
const SCOUT_MARKER = "--- Mission Control scout ---";
/**
 * The slug the fake writes under.
 *
 * A plain const, deliberately not exported: `writeFakeAgents` copies this file to an
 * extension-less path and the shebang runs it as a program, and a top-level `export` in that
 * position is a syntax error that shows up as a session which binds and immediately exits.
 * A spec that needs the path spells it out.
 */
const SCOUT_SLUG = "e2e-scout";
/** A phrase that exists ONLY in the report's visible text, so a search for it proves capture. */
const SCOUT_FINDING = "the resume path never replayed the repository grant";
/** An intent word that tells the fake to write a report it knows the daemon will refuse. */
const SCOUT_INVALID = "E2E_SCOUT_INVALID_REPORT";
/** An intent word that tells the fake to write the page but never submit it. */
const SCOUT_NO_SUBMIT = "E2E_SCOUT_NO_SUBMIT";
/** A natural-language intent that stages the report so a spec can deliver later context. */
const SCOUT_DEFER_SUBMISSION = "wait for follow-up context before submitting the report";
/** An attributed fixture turn that tells the staged scout to publish through its real route. */
const SCOUT_SUBMIT_STAGED = "E2E_SCOUT_SUBMIT_STAGED_REPORT";

function scoutReportHtml(valid) {
  const body = valid
    ? `<p>${SCOUT_FINDING}.</p><p><code>src/server/reset.ts:118</code></p>`
    : `<p>built at runtime</p><script>document.write("nope")</script>`;
  return [
    "<!doctype html>",
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>Resume permission loss</title>',
    "<style>body { background: #0a0c0f; color: #e7ebf1; }</style></head>",
    "<body><h1>Resume permission loss</h1>",
    body,
    "</body></html>",
  ].join("\n");
}

function daemonToken() {
  const direct = process.env.MISSION_API_TOKEN;
  if (direct) return direct;
  const suppliedFile = process.env.MISSION_API_TOKEN_FILE;
  if (suppliedFile) {
    try {
      return readFileSync(suppliedFile, "utf8").trim();
    } catch {
      return "";
    }
  }
  const home = process.env.MISSION_HOME ?? process.env.HARNESS_HOME;
  try {
    return readFileSync(join(home, "token"), "utf8").trim();
  } catch {
    return "";
  }
}

/** The opaque credential the daemon provisioned for this exact scout checkout. */
function scoutCredential() {
  // The fake is the agent itself, so use its PID (a real MCP child uses its parent PID).
  const servers = JSON.parse(argvValue("--mcp-config") ?? "{}").mcpServers ?? {};
  const locator = process.env.MISSION_SCOUT_SESSION_LOCATOR ?? Object.values(servers)
    .find((server) => server.env?.MISSION_SCOUT_SESSION_LOCATOR)?.env.MISSION_SCOUT_SESSION_LOCATOR;
  const identity = locator ? `session:${locator}` : `pid:${process.pid}`;
  const key = createHash("sha256").update(identity).digest("hex");
  const capabilitiesRoot = process.env.MISSION_AGENT_CAPABILITIES_DIR
    ?? Object.values(servers).find((server) => server.env?.MISSION_AGENT_CAPABILITIES_DIR)?.env.MISSION_AGENT_CAPABILITIES_DIR;
  const port = process.env.MISSION_PORT ?? "7317";
  for (const dir of [
    ...(capabilitiesRoot ? [join(capabilitiesRoot, `scouts-${port}`)] : []),
    // oxlint-disable-next-line repository/test-temp-dirs -- Legacy fallback for pre-upgrade capability paths in TMPDIR.
    join(tmpdir(), "mission-control-agent-capabilities", `scouts-${port}`),
  ]) {
    try {
      return readFileSync(join(dir, key), "utf8").trim();
    } catch { /* Try next candidate. */ }
  }
  const direct = process.env.MISSION_SCOUT_SUBMISSION_CREDENTIAL;
  if (direct) return direct;
  const isolatedFile = process.env.MISSION_SCOUT_SUBMISSION_CREDENTIAL_FILE;
  if (isolatedFile) {
    try {
      return readFileSync(isolatedFile, "utf8").trim();
    } catch {
      return "";
    }
  }
  const home = process.env.MISSION_HOME ?? process.env.HARNESS_HOME;
  try {
    const checkout = resolve(process.cwd());
    const key = createHash("sha256").update(checkout).digest("hex");
    return readFileSync(join(home, "scout-submission-credentials", key), "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * Write the page, then hand it over the way a real scout would.
 *
 * Returns the sentence the turn answers with, so a spec can read the outcome in the
 * conversation as well as in the archive - including the daemon's refusal, which is what an
 * agent correcting an invalid report actually sees.
 */
async function runScout(prompt) {
  const valid = !prompt.includes(SCOUT_INVALID);
  const requested = /E2E_REPORT_(FIRST|SECOND|RETRY)/.exec(prompt)?.[1];
  const slug = requested === "SECOND" ? "second-report" : requested ? "first-report" : SCOUT_SLUG;
  const relative = `docs/reports/${slug}/report.html`;
  const target = join(process.cwd(), relative);
  mkdirSync(dirname(target), { recursive: true });
  const sendToInbox = prompt.includes("E2E_REPORT_INBOX");
  if (sendToInbox) {
    writeFileSync(target, `<!doctype html><html lang="en"><head><meta charset="utf-8">
      <title>Resume permission loss</title>
      <style>body{background:#f6f8fb;color:#192b42;font:15px/1.5 system-ui;margin:22px}
      h1{font-size:22px;margin:0}p{margin:6px 0 14px}a{color:#115893}</style></head>
      <body><h1>Resume permission loss</h1><p>On resume, the session lost access to its repository.</p>
      <a href="notes.md">Read the trace</a></body></html>`);
    writeFileSync(join(dirname(target), "notes.md"), "# Grant trace\n\n[View records](evidence.csv)\n\n![blocked](https://example.invalid/probe.png)");
  } else {
    writeFileSync(target, scoutReportHtml(valid));
  }
  // A companion beside the page, captured with the report directory rather than named.
  writeFileSync(join(dirname(target), "evidence.csv"), "when,what\n1,grant missing\n");

  if (prompt.includes(SCOUT_NO_SUBMIT)) {
    return `Report written to ${relative} but deliberately not submitted.`;
  }
  if (prompt.toLowerCase().includes(SCOUT_DEFER_SUBMISSION)) {
    return `Report staged at ${relative}; waiting for follow-up context before submission.`;
  }
  const port = process.env.MISSION_PORT ?? "7317";
  try {
    const res = await fetch(`http://127.0.0.1:${port}/mcp/scouts/submit`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-harness-token": daemonToken(),
        "x-mission-scout-credential": scoutCredential(),
      },
      body: JSON.stringify({
        reportPath: relative,
        ...(sendToInbox ? { sendToInbox, title: "Resume permissions" } : {}),
        ...(requested ? { title: requested === "SECOND" ? "Second finding" : "First finding" } : {}),
        summary: "Resume rebuilt the session without replaying the repository grant.",
        tags: ["resume", "permissions"],
        supporting: [],
      }),
    });
    if (!res.ok) {
      return `Mission Control refused the scout submission (${res.status}): ${await res.text()}`;
    }
    return `Submitted the scout report. Report: ${relative}`;
  } catch (error) {
    return `Could not reach Mission Control: ${String(error)}`;
  }
}

/** The turn the CLI is running right now, and every prompt it has absorbed. */
let openTurn = null;
/** The scout turn in flight, if any. Awaited on stdin close so its answer is never lost. */
let scoutTurn = null;
let slowStop = false;

/**
 * The `AskUserQuestion` this CLI raises on `ASK_TURN`, and the turn it is blocking.
 *
 * Two questions, one single-select and one multi-select, because that combination is what
 * `driverDialog` reads as a FORM - the shape answered whole through `/submit-options`,
 * which is the surface an operator actually meets. A single question would take the
 * row-at-a-time `/select-option` path instead and leave the form untested.
 */
const ASK_INPUT = {
  questions: [
    {
      question: "Which linter?",
      header: "Linter",
      options: [
        { label: "biome", description: "lint + format in one binary" },
        { label: "eslint", description: "widest plugin ecosystem" },
      ],
    },
    {
      question: "Which checks should run?",
      header: "Checks",
      multiSelect: true,
      options: [
        { label: "types", description: "tsc --noEmit" },
        { label: "tests", description: "the node:test suite" },
      ],
    },
  ],
};

/** Control requests this CLI has sent UP and is waiting on, by request id. */
const asked = new Map();

/**
 * The tools this launch removed, as the real CLI reads them: `--disallowedTools a,b`. A
 * removed `AskUserQuestion` is never raised, so a spec cannot reach the native form on a
 * launch that took it away.
 */
const DISALLOWED_TOOLS = (argvValue("--disallowedTools") ?? "")
  .split(/[,\s]+/)
  .filter(Boolean);
/** What the SDK appended to the system prompt, delivered on `initialize`. */
let appendedSystemPrompt = "";
const REQUEST_INPUT_TOOL = "mcp__mission-control__request_input";

/**
 * `ASK_TURN` on a launch without `AskUserQuestion`: what a model does with what it was told.
 * Pointed at `request_input`, it asks there and blocks until the human answers. Told
 * nothing, it asks in prose and ends its turn (arm B in `ask-channel.ts`).
 */
function askWithoutBuiltin(prompt) {
  if (!appendedSystemPrompt.includes(REQUEST_INPUT_TOOL)) {
    answer([prompt]);
    return;
  }
  const [first] = ASK_INPUT.questions;
  const args = {
    question: first.question,
    options: first.options.map((o) => ({ label: o.label, detail: o.description })),
  };
  appendTurn("assistant", [
    { type: "tool_use", id: `ask-${++turn}`, name: REQUEST_INPUT_TOOL, input: args },
  ]);
  beginHeldTurn(withMissionMcp(async (request) => {
    const called = await request("tools/call", { name: "request_input", arguments: args });
    const text = called.result?.content?.map((part) => part.text).join("\n") ?? JSON.stringify(called.error ?? called);
    return `request_input answered: ${text}`;
  }));
}

/**
 * `MOCKUPS_THEN_ASK_TURN`: what the mockups skill asks of an agent, followed by the decision
 * those mock-ups exist to inform, in the order the real session that motivated it produced:
 *
 *  1. a generator script run through `Bash` writes the pages into the git-ignored
 *     `docs/mockups/` - no `Write` tool call, so nothing names the files before they exist;
 *  2. ONE assistant record presents them - three `Mockup:` lines, then Markdown links to the
 *     rest - and in that same record calls `request_input`, which blocks the turn.
 *
 * The turn stays open (the card stays `working`) until the human answers, which is exactly
 * the window in which they need the mock-ups previewed and linked.
 */
const MOCKUPS_THEN_ASK_TURN = "present the remind-later mock-ups, then ask which to build";
const MOCKUP_DIR = "docs/mockups/request-input-remind-later";
const MOCKUP_PAGES = ["snooze-chip", "deferred-strip", "reminder-toast", "inline-menu", "card-footer"];

/**
 * The generator a real session wrote into its scratchpad: a standalone Node script that
 * writes the self-ignoring `docs/mockups/` and every page, relative to the directory it runs
 * in. It never touches the fake's own state, so the files exist only because the shell ran it.
 */
function mockupGeneratorSource() {
  return `import { mkdirSync, writeFileSync } from "node:fs";
const names = ${JSON.stringify(MOCKUP_PAGES)};
mkdirSync(${JSON.stringify(MOCKUP_DIR)}, { recursive: true });
writeFileSync("docs/mockups/.gitignore", "*\\n");
names.forEach((name, index) => {
  writeFileSync(\`${MOCKUP_DIR}/\${name}.html\`, [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><title>Remind me later</title>',
    '<link rel="stylesheet" href="../../../src/web/styles.css"></head>',
    \`<body><h1>Remind me later, option \${index + 1}</h1><p>\${name}</p></body></html>\`,
  ].join("\\n"));
});
`;
}

function presentMockupsThenAsk() {
  const pages = MOCKUP_PAGES.map((name) => `${MOCKUP_DIR}/${name}.html`);
  // Outside the checkout, like a session scratchpad, so the script itself is never listed.
  // This fake runs as a copied binary, so it cannot import test/temp-root.mjs. It inherits the
  // run's TMPDIR, which already points inside the run's temp root.
  // oxlint-disable-next-line repository/test-temp-dirs -- A copied fake binary has no path to the helper; its TMPDIR is the run's root.
  const script = join(mkdtempSync(join(tmpdir(), "e2e-mockup-generator-")), "generate-mockups.mjs");
  writeFileSync(script, mockupGeneratorSource());
  const command = `node ${JSON.stringify(script)}`;
  appendTurn("assistant", [
    { type: "text", text: "Generating the mock-ups." },
    { type: "tool_use", id: `mockups-${turn}`, name: "Bash", input: { command } },
  ]);
  // What the Bash tool does with that command: a shell in the session's working directory.
  // Synchronous, as the tool call is, so the pages exist before the turn presents them.
  execFileSync("bash", ["-c", command], { cwd: process.cwd(), stdio: "ignore" });
  const presented = pages.slice(0, 3).map((page) => `Mockup: ${page}`).join("\n");
  const linked = pages.slice(3).map((page, index) => `- [Alternative ${index + 1}](${page})`).join("\n");
  const args = {
    question: "Which remind-later treatment should I build?",
    context: `The three leading options are ${pages.slice(0, 3).join(", ")}.`,
    options: MOCKUP_PAGES.slice(0, 3).map((label) => ({ label, detail: `Build ${label}` })),
  };
  appendTurn("assistant", [
    { type: "text", text: `Here are the remind-later mock-ups.\n\n${presented}\n\nThe other pages:\n\n${linked}` },
    { type: "tool_use", id: `ask-${turn}`, name: REQUEST_INPUT_TOOL, input: args },
  ]);
  beginHeldTurn(withMissionMcp(async (request) => {
    const called = await request("tools/call", { name: "request_input", arguments: args });
    const text = called.result?.content?.map((part) => part.text).join("\n") ?? JSON.stringify(called.error ?? called);
    return `request_input answered: ${text}`;
  }));
}

function ask(prompt) {
  const requestId = `ask-${++turn}`;
  asked.set(requestId, prompt);
  appendTurn("assistant", [
    { type: "tool_use", id: requestId, name: "AskUserQuestion", input: ASK_INPUT },
  ]);
  emit({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: ASK_INPUT },
  });
}

/** `PERMISSION_TURN`: a `Bash` call the CLI wants approved before it runs. */
const PERMISSION_INPUT = { command: "npm test", description: "Run the test suite" };

function askPermission(prompt, input = PERMISSION_INPUT, suggestions = []) {
  const requestId = `ask-${++turn}`;
  asked.set(requestId, prompt);
  appendTurn("assistant", [
    { type: "tool_use", id: requestId, name: "Bash", input },
  ]);
  emit({
    type: "control_request",
    request_id: requestId,
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      input,
      title: `Claude wants to run ${input.command}`,
      permission_suggestions: suggestions,
    },
  });
}

/**
 * The answer coming back down, written into the transcript the way the real CLI writes it.
 *
 * A user record carrying nothing but a `tool_result`, which is exactly the shape every
 * harness parser drops as machine noise (`claude/transcript.ts`) - so the conversation gets
 * NO account of the answer from this file. That is deliberate: the spec beside it asserts
 * the account comes from the review the daemon records instead, and a fake that narrated
 * the answer in assistant prose would let that spec pass with the feature removed.
 */
function answerAsked(requestId, response) {
  const prompt = asked.get(requestId);
  if (prompt === undefined) return;
  asked.delete(requestId);
  const picked = response?.updatedInput?.answers;
  appendTurn("user", [
    {
      type: "tool_result",
      tool_use_id: requestId,
      // A question carries answers; an approved permission ask carries only the tool's run.
      content: picked
        ? `Your questions have been answered: ${Object.entries(picked)
            .map(([question, answer]) => `"${question}"="${answer}"`)
            .join(", ")}.`
        : "ok - 0 failures",
    },
  ]);
  // Parallel callbacks belong to one turn. Only the last answer releases it.
  if (asked.size === 0) answer([prompt]);
}

/** How many `result` frames this fake has emitted, for UUIDs and cumulative query totals. */
let results = 0;
const resultsByModel = new Map();

/**
 * What one turn cost, in the vendor's exact `result`-frame shape.
 *
 * Load-bearing rather than decoration, because this frame IS the accounting path for a driven
 * session. The daemon reads `uuid`, `modelUsage` and `total_cost_usd` off it and writes the
 * ledger row a card's spend chip and the fleet total are both read from; a `result` with none
 * of them - which is what this fake used to emit - exercises the code that decides a turn is
 * unattributable, and never the code that records one.
 *
 * The key names and nesting are copied from a real frame off
 * `claude -p --output-format stream-json`, not from documentation. `cacheCreationInputTokens`
 * is the WRITE tier and `cacheReadInputTokens` the read one, and `input_tokens` on the flat
 * block excludes both - the conventions the ledger's columns assume.
 *
 * Costs are round and small so a spec can assert exact rendered strings: $2.50 a turn. The
 * values returned here grow with every result because the real streaming SDK reports totals
 * for the whole `query()` call, not a standalone delta for the turn that just ended.
 */
function turnUsage() {
  results += 1;
  resultsByModel.set(turnModel, (resultsByModel.get(turnModel) ?? 0) + 1);
  return {
    uuid: `${SESSION_ID}-result-${resumedRecordCount + results}`,
    total_cost_usd: 2.5 * results,
    num_turns: results,
    modelUsage: Object.fromEntries([...resultsByModel].map(([model, count]) => [model, {
      inputTokens: 1_000 * count,
      outputTokens: 500 * count,
      cacheReadInputTokens: 20_000 * count,
      cacheCreationInputTokens: 3_000 * count,
      costUSD: 2.5 * count,
    }])),
    usage: {
      input_tokens: 1_000 * results,
      output_tokens: 500 * results,
      cache_read_input_tokens: 20_000 * results,
      cache_creation_input_tokens: 3_000 * results,
    },
  };
}

/**
 * Whether the account's claude.ai connectors load, as the real CLI decides: not under
 * `--strict-mcp-config`, and not when the inline `--settings` turn them off. `--settings` may also
 * name a file; only inline JSON can carry the switch here.
 */
function claudeAiConnectorsLoad() {
  const settings = argvValue("--settings") ?? "{}";
  const flags = settings.trimStart().startsWith("{") ? JSON.parse(settings) : {};
  return !process.argv.includes("--strict-mcp-config") && flags.disableClaudeAiConnectors !== true
    && flags.env?.ENABLE_CLAUDEAI_MCP_SERVERS !== "false";
}

/** Whether this conversation has already been refused as too long. */
let refusedOnce = false;

/** The context limit the real CLI reports for the models the fixtures name. */
const CONTEXT_LIMIT_TOKENS = 1_000_000;

/**
 * The request the real CLI would send, in estimated tokens, when the account has a large set of
 * claude.ai connector tools (`MC_E2E_NATIVE_CONNECTOR_TOOLS`, unset for every other spec).
 * Measured on Claude Code 2.1.346 (docs/copilot.md#connectors): with tool search on, connector
 * tools travel as names; a `--tools` list without ToolSearch turns tool search off, and then every
 * definition, about 900 tokens each, is sent on every request.
 */
function connectorRequestTokens() {
  const count = Number(process.env.MC_E2E_NATIVE_CONNECTOR_TOOLS ?? 0);
  if (!count || !claudeAiConnectorsLoad()) return 0;
  const tools = argvValue("--tools");
  // `MC_E2E_NATIVE_CONNECTORS_ALWAYS_LOAD`: the connectors' own configuration marks them
  // always-load, so tool search defers none of them.
  const toolSearch = process.env.MC_E2E_NATIVE_CONNECTORS_ALWAYS_LOAD !== "1"
    && (tools === undefined || tools.split(",").map((tool) => tool.trim()).includes("ToolSearch"));
  return 7_000 + count * (toolSearch ? 12 : 900);
}

/**
 * The large claude.ai connectors, and each one's share of the connector tools: the names the
 * operator's install had, which `get_context_usage` and `mcp_status` report.
 */
const LARGE_CONNECTORS = [["claude.ai Datadog", 0.5], ["claude.ai Vercel", 0.3], ["claude.ai Slack", 0.2]];

/**
 * The `get_context_usage` answer the real CLI gives before a turn, summary detail: what is sent
 * before the conversation, with each connector's tool definitions under its normalized name.
 */
function contextUsage() {
  // `MC_E2E_CONTEXT_USAGE_MISSES_CONNECTORS`: the breakdown is taken before the connectors have
  // connected, so it counts none of them and the start goes ahead into a refused turn.
  const missed = process.env.MC_E2E_CONTEXT_USAGE_MISSES_CONNECTORS === "1";
  const connectors = missed ? 0 : Math.max(0, connectorRequestTokens() - 7_000);
  const used = 7_000 + connectors;
  const normalized = (name) => name.replace(/[^a-zA-Z0-9_-]/g, "_");
  return {
    model: argvValue("--model") ? MODEL : "claude-sonnet-5-5",
    maxTokens: CONTEXT_LIMIT_TOKENS,
    rawMaxTokens: CONTEXT_LIMIT_TOKENS,
    totalTokens: used,
    percentage: Math.round((used / CONTEXT_LIMIT_TOKENS) * 100),
    categories: [
      { id: "system_prompt", name: "System prompt", tokens: 4_000, color: "", kind: "used" },
      { id: "system_tools", name: "System tools", tokens: 3_000, color: "", kind: "used" },
      ...(connectors ? [{ id: "mcp_tools", name: "MCP tools", tokens: connectors, color: "", kind: "used" }] : []),
      { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 33_000, color: "", kind: "buffer" },
      { id: "free_space", name: "Free space", tokens: Math.max(0, CONTEXT_LIMIT_TOKENS - used - 33_000), color: "", kind: "free" },
    ],
    mcpTools: connectors
      ? LARGE_CONNECTORS.map(([name, share]) => ({ name: `mcp__${normalized(name)}__search`, serverName: normalized(name), tokens: Math.round(connectors * share), isLoaded: true }))
      : [],
    mcpInstructions: [],
    memoryFiles: [],
    agents: [],
    gridRows: [],
    isAutoCompactEnabled: true,
  };
}

/**
 * Answer a turn and close it.
 *
 * One `result` however many prompts the turn took in, because that is the vendor's shape:
 * `result` means the CLI stopped, not that one message was retired.
 */
function answer(prompts, record = {}) {
  // Over the context limit the real CLI sends nothing to the model: it ends the turn with a
  // synthetic assistant message naming the request's size, as Copilot's console showed.
  // `MC_E2E_REFUSE_PROMPT`: a turn whose prompt carries this phrase is refused as too long, as a
  // conversation that grew past the window would be, whatever the connectors take.
  const marker = process.env.MC_E2E_REFUSE_PROMPT;
  const forced = !!marker && prompts.some((prompt) => String(prompt).includes(marker));
  const tokens = forced ? 1_080_117 : connectorRequestTokens();
  if (tokens > CONTEXT_LIMIT_TOKENS) {
    // Like the real CLI, only the conversation's first refusal says why; every later one is bare.
    const text = refusedOnce
      ? "Prompt is too long"
      : `Prompt is too long \u00b7 the request is ~${tokens} tokens (limit ${CONTEXT_LIMIT_TOKENS}) but this conversation is only ~7000 tokens \u2014 the rest is system prompt, tool definitions, and attachment content.`;
    refusedOnce = true;
    appendTurn("assistant", [{ type: "text", text }], record);
    emit({ type: "assistant", session_id: SESSION_ID, error: "invalid_request", message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text }] } });
    emit({ type: "result", subtype: "success", is_error: true, terminal_reason: "prompt_too_long", result: text, session_id: SESSION_ID, ...turnUsage() });
    return;
  }
  for (const prompt of prompts) {
    const text = replyTo(prompt);
    appendTurn("assistant", [{ type: "text", text }], record);
    emit({
      type: "assistant",
      session_id: SESSION_ID,
      message: { role: "assistant", content: [{ type: "text", text }] },
    });
  }
  emit({ type: "result", subtype: "success", session_id: SESSION_ID, ...turnUsage() });
}

function answerUsageLimit() {
  appendTurn("assistant", [{ type: "text", text: USAGE_LIMIT_ERROR }]);
  emit({
    type: "assistant",
    session_id: SESSION_ID,
    parent_tool_use_id: null,
    error: "rate_limit",
    message: { role: "assistant", content: [{ type: "text", text: USAGE_LIMIT_ERROR }] },
  });
  emit({
    type: "result",
    subtype: "success",
    is_error: true,
    session_id: SESSION_ID,
    ...turnUsage(),
  });
}

function answerCapacityFailure() {
  appendTurn("assistant", [{ type: "text", text: CAPACITY_ERROR }]);
  emit({
    type: "assistant",
    session_id: SESSION_ID,
    parent_tool_use_id: null,
    error: "server_error",
    message: { role: "assistant", content: [{ type: "text", text: CAPACITY_ERROR }] },
  });
  emit({
    type: "result",
    subtype: "success",
    is_error: true,
    result: CAPACITY_ERROR,
    session_id: SESSION_ID,
    ...turnUsage(),
  });
}

/** Emit the structured failure and visible transcript text produced by an expired login. */
function answerAuthenticationFailure() {
  const text = "Not logged in · Please run /login";
  appendTurn("assistant", [{ type: "text", text }]);
  emit({
    type: "assistant",
    session_id: SESSION_ID,
    error: "authentication_failed",
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
  if (authenticationWedged) return;
  emit({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    errors: [text],
    session_id: SESSION_ID,
    ...turnUsage(),
  });
}

/** The `MANY_BACKGROUND_AGENTS_TURN` script: launch five, end the turn, leave them running. */
function runManyBackgroundAgents(prompt) {
  const system = (subtype, body) => emit({ type: "system", subtype, session_id: SESSION_ID, uuid: `${subtype}-${turn}`, ...body });
  appendTurn("assistant", [
    { type: "text", text: "Launching many background agents" },
    ...MANY_BACKGROUND_AGENTS.map((agent) => ({
      type: "tool_use", id: `toolu_${agent.id}`, name: "Agent",
      input: { subagent_type: agent.type, description: agent.description, prompt: agent.description, run_in_background: true },
    })),
  ]);
  emit({
    type: "assistant", session_id: SESSION_ID, parent_tool_use_id: null,
    message: { role: "assistant", content: [{ type: "text", text: "Launching many background agents" }] },
  });
  system("background_tasks_changed", {
    tasks: MANY_BACKGROUND_AGENTS.map((agent) => ({
      task_id: agent.id, task_type: "local_agent", subagent_type: agent.type, description: agent.description,
    })),
  });
  for (const agent of MANY_BACKGROUND_AGENTS) {
    system("task_started", {
      task_id: agent.id, task_type: "local_agent", subagent_type: agent.type, description: agent.description,
      is_backgrounded: true, spawn_depth: 1, tool_use_id: `toolu_${agent.id}`,
    });
    system("task_progress", {
      task_id: agent.id, description: agent.description, subagent_type: agent.type, last_tool_name: agent.last,
      usage: { total_tokens: agent.tokens, tool_uses: agent.tools, duration_ms: 1_000 },
    });
  }
  answer([prompt]);
}

/**
 * The user record Claude Code answers a backgrounded `Agent` call with: a tool result whose
 * text names the agent (`agentId: ...`) and the structured `toolUseResult` beside it, in the
 * shape the real CLI writes. The agent id is the task id its SDK stream reports.
 */
function appendAsyncLaunched(agent) {
  appendTurn("user", [{
    type: "tool_result",
    tool_use_id: `toolu_${agent.id}`,
    content: [{
      type: "text",
      text: `Async agent launched successfully.\nagentId: ${agent.id} (internal ID - do not mention to user.)\nThe agent is working in the background. You will be notified automatically when it completes.`,
    }],
  }], { toolUseResult: { isAsync: true, status: "async_launched", agentId: agent.id, description: agent.description } });
}

/** The `LIVE_BACKGROUND_AGENTS_TURN` script: the call now, the result naming its agent later. */
function runLiveBackgroundAgents(prompt) {
  const system = (subtype, body) => emit({ type: "system", subtype, session_id: SESSION_ID, uuid: `${subtype}-${turn}`, ...body });
  const agent = LIVE_AGENT;
  appendTurn("assistant", [{ type: "text", text: "Launching a live background agent" }]);
  appendTurn("assistant", [{
    type: "tool_use", id: `toolu_${agent.id}`, name: "Agent",
    input: { description: agent.description, prompt: agent.id, subagent_type: agent.type, run_in_background: true },
  }]);
  appendTurn("assistant", [{ type: "text", text: SPLIT_LAUNCH_FILLER }]);
  emit({
    type: "assistant", session_id: SESSION_ID, parent_tool_use_id: null,
    message: { role: "assistant", content: [{ type: "text", text: "Launching a live background agent" }] },
  });
  system("background_tasks_changed", {
    tasks: [{ task_id: agent.id, task_type: "local_agent", subagent_type: agent.type, description: agent.description }],
  });
  system("task_started", {
    task_id: agent.id, task_type: "local_agent", subagent_type: agent.type, description: agent.description,
    is_backgrounded: true, spawn_depth: 1,
  });
  answer([prompt]);
  setTimeout(() => appendAsyncLaunched(agent), LIVE_RESULT_DELAY_MS);
}

/** The `FOLDED_TWIN_BACKGROUND_AGENTS_TURN` script: launch, finish the newer launched one. */
function runFoldedTwinBackgroundAgents(prompt) {
  const system = (subtype, body) => emit({ type: "system", subtype, session_id: SESSION_ID, uuid: `${subtype}-${turn}`, ...body });
  const level = (agents) => system("background_tasks_changed", {
    tasks: agents.map((agent) => ({
      task_id: agent.id, task_type: "local_agent", subagent_type: agent.type, description: agent.description,
    })),
  });
  appendTurn("assistant", [{ type: "text", text: "Launching folded twin agents" }]);
  for (const agent of FOLDED_TWINS.filter((a) => a.launched)) {
    appendTurn("assistant", [{
      type: "tool_use", id: `toolu_${agent.id}`, name: "Agent",
      input: { description: agent.description, prompt: agent.id, subagent_type: agent.type, run_in_background: true },
    }]);
    appendAsyncLaunched(agent);
    // Prose between the launches, so each call is a tool row of its own.
    appendTurn("assistant", [{ type: "text", text: `Launched ${agent.id}.` }]);
  }
  appendTurn("assistant", [{ type: "text", text: SPLIT_LAUNCH_FILLER }]);
  emit({
    type: "assistant", session_id: SESSION_ID, parent_tool_use_id: null,
    message: { role: "assistant", content: [{ type: "text", text: "Launching folded twin agents" }] },
  });
  level(FOLDED_TWINS);
  for (const agent of FOLDED_TWINS) {
    system("task_started", {
      task_id: agent.id, task_type: "local_agent", subagent_type: agent.type, description: agent.description,
      is_backgrounded: true, spawn_depth: 1,
    });
  }
  answer([prompt]);
  setTimeout(() => {
    const newer = FOLDED_TWINS[1];
    system("task_notification", { task_id: newer.id, status: "completed", output_file: "", summary: "swept" });
    level(FOLDED_TWINS.filter((a) => a !== newer));
  }, BACKGROUND_AGENTS_FINISH_MS);
}

/** The `DISTANT_BACKGROUND_AGENTS_TURN` script: launch, bury the launch, leave them running. */
function runDistantBackgroundAgents(prompt, fillerTurns = DISTANT_FILLER_TURNS) {
  const system = (subtype, body) => emit({ type: "system", subtype, session_id: SESSION_ID, uuid: `${subtype}-${turn}`, ...body });
  appendTurn("assistant", [{ type: "text", text: "Launching distant background agents" }]);
  for (const agent of DISTANT_AGENTS.filter((a) => a.launched)) {
    appendTurn("assistant", [{
      type: "tool_use", id: `toolu_${agent.id}`, name: "Agent",
      input: { description: agent.description, prompt: agent.description, subagent_type: agent.type, run_in_background: true },
    }]);
    appendAsyncLaunched(agent);
  }
  for (let i = 0; i < fillerTurns; i += 1) {
    appendTurn("assistant", [{ type: "text", text: `${i + 1}. ${DISTANT_FILLER}` }]);
  }
  emit({
    type: "assistant", session_id: SESSION_ID, parent_tool_use_id: null,
    message: { role: "assistant", content: [{ type: "text", text: "Launching distant background agents" }] },
  });
  system("background_tasks_changed", {
    tasks: DISTANT_AGENTS.map((agent) => ({
      task_id: agent.id, task_type: "local_agent", subagent_type: agent.type, description: agent.description,
    })),
  });
  for (const agent of DISTANT_AGENTS) {
    system("task_started", {
      task_id: agent.id, task_type: "local_agent", subagent_type: agent.type, description: agent.description,
      is_backgrounded: true, spawn_depth: 1, ...(agent.named ? { tool_use_id: `toolu_${agent.id}` } : {}),
    });
    system("task_progress", {
      task_id: agent.id, description: agent.description, subagent_type: agent.type, last_tool_name: "Read",
      usage: { total_tokens: 1_000, tool_uses: 3, duration_ms: 1_000 },
    });
  }
  answer([prompt]);
}

/**
 * The `BACKGROUND_AGENTS_TURN` script. See that constant for what it proves. `split` writes
 * the launch as `SPLIT_BACKGROUND_AGENTS_TURN` describes; the frames are identical.
 */
function runBackgroundAgents(prompt, { split = false } = {}) {
  const system = (subtype, body) => emit({ type: "system", subtype, session_id: SESSION_ID, uuid: `${subtype}-${turn}`, ...body });
  const toolUse = (agent) => `toolu_${agent.id}`;
  const levelEntry = (agent) => ({
    task_id: agent.id, task_type: "local_agent", subagent_type: agent.type, description: agent.description,
  });
  const shell = { task_id: "bg-shell-1", task_type: "local_bash", description: "npm run watch" };
  const ambient = { ...levelEntry({ id: "bg-ambient-1", type: "general-purpose", description: "Housekeeping" }), ambient: true };

  const launches = BACKGROUND_AGENTS.map((agent) => ({
    type: "tool_use",
    id: toolUse(agent),
    name: "Agent",
    input: { subagent_type: agent.type, description: agent.description, prompt: agent.description, run_in_background: true },
  }));
  if (split) {
    appendTurn("assistant", [{ type: "text", text: "Launching background agents" }]);
    appendTurn("assistant", [{ type: "tool_use", id: "toolu_split_read", name: "Read", input: { file_path: "src/ledger.ts" } }]);
    for (const launch of launches) appendTurn("assistant", [launch]);
    appendTurn("assistant", [{ type: "text", text: SPLIT_LAUNCH_FILLER }]);
  } else {
    appendTurn("assistant", [{ type: "text", text: "Launching background agents" }, ...launches]);
  }
  emit({
    type: "assistant",
    session_id: SESSION_ID,
    parent_tool_use_id: null,
    message: { role: "assistant", content: [{ type: "text", text: "Launching background agents" }] },
  });

  // A foreground agent: it blocks the turn, so it never counts.
  system("task_started", {
    task_id: "fg-agent-1", task_type: "local_agent", subagent_type: "Plan", description: "Foreground planning",
    is_backgrounded: false, tool_use_id: "toolu_fg-agent-1",
  });
  system("task_notification", { task_id: "fg-agent-1", status: "completed", output_file: "", summary: "planned" });

  // The live set joins before each task_started, as the real CLI orders it.
  system("background_tasks_changed", { tasks: [...BACKGROUND_AGENTS.map(levelEntry), shell, ambient] });
  for (const agent of BACKGROUND_AGENTS) {
    system("task_started", {
      task_id: agent.id, task_type: "local_agent", subagent_type: agent.type, description: agent.description,
      is_backgrounded: true, spawn_depth: 1, tool_use_id: toolUse(agent),
    });
  }
  system("task_started", { task_id: shell.task_id, task_type: "local_bash", description: shell.description, is_backgrounded: true });
  system("task_started", { ...ambient, is_backgrounded: true, skip_transcript: true });
  for (const agent of BACKGROUND_AGENTS) {
    system("task_progress", {
      task_id: agent.id, description: agent.description, subagent_type: agent.type, last_tool_name: agent.last,
      usage: { total_tokens: agent.tokens, tool_uses: agent.tools, duration_ms: 5_000 },
    });
  }
  answer([prompt]);

  // A background agent keeps talking after the parent's turn ended.
  emit({
    type: "assistant",
    session_id: SESSION_ID,
    parent_tool_use_id: toolUse(BACKGROUND_AGENTS[0]),
    message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_inner_grep", name: "Grep", input: { pattern: "offset" } }] },
  });

  setTimeout(() => {
    const done = BACKGROUND_AGENTS[2];
    system("task_updated", { task_id: done.id, patch: { status: "completed", end_time: Date.now() } });
    system("task_notification", {
      task_id: done.id, tool_use_id: toolUse(done), status: "completed", output_file: "", summary: "Found 4 contract tests",
      usage: { total_tokens: done.tokens + 1_000, tool_uses: done.tools + 1, duration_ms: 6_000 },
    });
    system("background_tasks_changed", { tasks: [...BACKGROUND_AGENTS.slice(0, 2).map(levelEntry), shell, ambient] });
  }, BACKGROUND_AGENTS_FINISH_MS);
}

/** Run the fake scout's file write and real submission while its SDK turn stays open. */
function beginScoutTurn(prompt) {
  beginHeldTurn(runScout(prompt));
}

// ---------------------------------------------------------------------------
// The report-bug scenario
// ---------------------------------------------------------------------------

/**
 * The first sentence of the brief the DAEMON writes for a Report bug session
 * (`launchFailureReportBrief`). Recognised from the daemon's own words, as the scout is, so the
 * brief's delivery is part of what a spec proves rather than something the spec scripted.
 */
const REPORT_BUG_MARKER = "The operator pressed Report bug on a Mission Control dispatch that did not start.";

/** The turn that hands work in for the first time, and the first line of the findings that follow. */
const SUBMIT_WORK_TURN = "E2E_SUBMIT_WORK";
/** With it, the first hand-in also attaches a picture of the page. */
const SCREENSHOT_TURN = "E2E_WITH_SCREENSHOT";
const SCREENSHOT = "iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAIAAACwpMoFAAAArElEQVR42u3RMQ0AIAwAwYqqHMShjakjEqqCgeaSV/AXubYGFxYAFmABFmABFmABBizAAizAAizAAgxYgPUh8KmrwQEGLMACLMACLMACDFiABViABViABRiwAAuwAAuwAAuwAAMWYAEWYAEWYAEGLMACLMACLMACDFiABViABViABViAAQuwAAuwAAuwAAMWYAEWYAEWYAEGbAFgARZgARZgARZgwAIswAKsxzWktRX5WOCPhwAAAABJRU5ErkJggg==";
const V2_FINDINGS = /^\[Mission Control review \S+, round (\d+)\]/;
/** Changes a file and ends its turn without a word about it, and ignores the reminder too. */
const FORGET_TO_SUBMIT_TURN = "E2E_FORGETS_TO_SUBMIT";
/** The turn that gets the next findings fails. The work is done when somebody says to go on. */
const FAIL_ON_FINDINGS_TURN = "E2E_FAILS_ON_FINDINGS";
const V2_CONTINUE = /^\[Mission Control continue \S+\]/;
const FAILED_TURN_ERROR = "API Error: 500 Internal server error";
/** The daemon asks for the pull request. The session commits, pushes and opens one in every repository it names. */
const V2_STEP = /^(?:\/\S+\s+)?\[Mission Control step \S+\]/;
const V2_STEP_REPOSITORY = /^- repo-\d+: \S+, branch (\S+), in (.+)$/gm;
/** The first turn changes every repository the task attached, and not only its own. */
const CHANGE_EVERY_REPOSITORY = "E2E_CHANGE_EVERY_REPOSITORY";
/** The step's turn ends without a pull request, however often it is asked. */
const WITHOUT_PULL_REQUEST_TURN = "E2E_WITHOUT_PULL_REQUEST";
/** The step's turn never ends. */
const HOLD_STEP_TURN = "E2E_HOLDS_ITS_STEP";
/** The session saves a local plan and submits it, and saves a new revision for the findings. It changes no file. */
const SUBMIT_PLAN_TURN = "E2E_SUBMIT_PLAN";
let savedPlan = null;
let atStep = null;
let failsOnFindings = false;
let failedFindings = null;

function answerFailedTurn() {
  appendTurn("assistant", [{ type: "text", text: FAILED_TURN_ERROR }]);
  emit({
    type: "result", subtype: "error_during_execution", is_error: true, errors: [FAILED_TURN_ERROR], session_id: SESSION_ID, ...turnUsage(),
  });
}

/** This session's Mission Control MCP descriptor: inline JSON from the SDK, a file path from a terminal. */
function missionMcpDescriptor() {
  const raw = argvValue("--mcp-config");
  if (!raw) return null;
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    config = JSON.parse(readFileSync(raw, "utf8"));
  }
  return config.mcpServers?.["mission-control"] ?? null;
}

/** Run real Mission Control tools from this fake agent, without a model call. */
async function withMissionMcp(work) {
  const descriptor = missionMcpDescriptor();
  if (!descriptor) return "This session has no Mission Control MCP server, so nothing was reported.";
  const child = spawn(descriptor.command, descriptor.args ?? [], {
    cwd: process.cwd(),
    env: { ...process.env, ...descriptor.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  let sequence = 0;
  // A child that cannot start, or exits before answering, answers every request still waiting
  // with an error - otherwise the held turn never ends and stdin close cannot finish it.
  const settleAll = (reason) => {
    for (const settle of pending.values()) settle({ error: { message: reason } });
  };
  child.on("error", (error) => settleAll(String(error)));
  child.on("exit", (code) => settleAll(`MCP server exited with code ${code}`));
  createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id) pending.get(message.id)?.(message);
  });
  // No deadline on purpose: the tool call is waiting on a person.
  const request = (method, params) => new Promise((resolveRequest) => {
    const id = ++sequence;
    pending.set(id, (message) => { pending.delete(id); resolveRequest(message); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  try {
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-mission-tools", version: "1" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return await work(request);
  } finally {
    child.stdin.end();
  }
}

/**
 * Copilot's console specs: a turn that calls `copilot_show` through the real Mission Control MCP
 * server, with the JSON after the marker as its arguments, and answers with what it returned.
 */
const COPILOT_SHOW_TURN = "E2E_COPILOT_SHOW";
const COPILOT_LINK_TURN = "E2E_COPILOT_LINK";
/** Copilot's memory specs: a turn that records what the person learned through `copilot_record_learning`. */
const COPILOT_RECORD_TURN = "E2E_COPILOT_RECORD";
async function runCopilotRecord(prompt) {
  const args = JSON.parse(prompt.slice(prompt.indexOf(COPILOT_RECORD_TURN) + COPILOT_RECORD_TURN.length).trim() || "{}");
  return withMissionMcp(async (request) => {
    const called = await request("tools/call", { name: "copilot_record_learning", arguments: args });
    const text = called.result?.content?.map((part) => part.text).join("\n") ?? called.error?.message ?? "no answer";
    return `copilot_record_learning answered: ${text}`;
  });
}
/**
 * Copilot acting for you (Phase 5): a person's turn that calls any Mission Control tool through
 * the real MCP server, `{ "name": ..., "arguments": ... }` after the marker, and answers with what
 * it returned. `E2E_COPILOT_SAY` answers with the text after it, so a spec can script a reply (the
 * Sidekick hand-off) without a model call.
 */
const COPILOT_CALL_TURN = "E2E_COPILOT_CALL";
const COPILOT_SAY_TURN = "E2E_COPILOT_SAY";
/** Copilot's wake fixture: its instructions name a tool call it makes on a wake turn, which the daemon must refuse. */
const COPILOT_WAKE_CALL = /^Fixture wake call: (.+)$/m;
let copilotWakeCalled = false;
async function runCopilotCall(json) {
  const { name, arguments: args } = JSON.parse(json.trim() || "{}");
  return withMissionMcp(async (request) => {
    const called = await request("tools/call", { name, arguments: args ?? {} });
    const text = called.result?.content?.map((part) => part.text).join("\n") ?? called.error?.message ?? "no answer";
    return `${name} answered: ${text}`;
  });
}
async function runCopilotShow(prompt) {
  const args = JSON.parse(prompt.slice(prompt.indexOf(COPILOT_SHOW_TURN) + COPILOT_SHOW_TURN.length).trim() || "{}");
  return withMissionMcp(async (request) => {
    const called = await request("tools/call", { name: "copilot_show", arguments: args });
    const text = called.result?.content?.map((part) => part.text).join("\n") ?? called.error?.message ?? "no answer";
    return `copilot_show answered: ${text}`;
  });
}

/** A conversation delegates work through the real MCP server without a model call. */
async function runChatTaskScheduling() {
  return withMissionMcp(async (request) => {
    const call = async (name, args) => {
      const called = await request("tools/call", { name, arguments: args });
      const text = called.result?.content?.map((part) => part.text).join("\n");
      if (called.error || called.result?.isError) throw new Error(text ?? JSON.stringify(called.error));
      return JSON.parse(text);
    };
    await call("create_task", {
      title: "Work scheduled from chat", intent: "Keep this separate work parked for later.",
      workflowId: null, enabled: false,
    });
    const launch = await call("create_task", {
      title: "Work dispatched from chat", intent: "Perform this separate work now.",
      workflowId: null,
    });
    const dispatched = await call("dispatch_task", { taskId: launch.id });
    return `Scheduled one backlog task and dispatched another from chat (${dispatched.status}).`;
  });
}

/** The bug-report scenario waits for the public issue preview's human response. */
async function runReportBug(prompt) {
  const kind = /- Task kind: (\S+)/.exec(prompt)?.[1] ?? "unknown";
  const phase = /\(dispatch phase `([a-z]+)`\)/.exec(prompt)?.[1] ?? "unknown";
  const attempts = /Attempts that failed the same way \((\d+)\)/.exec(prompt)?.[1] ?? "1";
  return reportFixtureBug(`A ${kind} dispatch did not start`, [
    `A ${kind} dispatch failed in its \`${phase}\` phase, before its session started.`,
    `${attempts} attempt(s) failed the same way.`,
    "The base branch could not be fetched from <repository>'s origin.",
  ].join("\n\n"));
}

function reportFixtureBug(title, details, expectedTarget) {
  return withMissionMcp(async (request) => {
    const called = await request("tools/call", {
      name: "report_product_issue",
      arguments: { type: "bug", title, details, expectedTarget },
    });
    const text = called.result?.content?.map((part) => part.text).join("\n") ?? JSON.stringify(called.error ?? called);
    return `report_product_issue answered: ${text}`;
  });
}

/**
 * The repair packet the DAEMON writes when a workflow Command is one the repository does not
 * provide (`src/server/workflows/command-fit.ts`). Recognised from the daemon's own words, so
 * the packet's delivery is part of what a spec proves.
 */
const CONFIGURE_COMMAND_MARKER = "Configure the test Command for this repository; do not add files to satisfy it";

/**
 * What a session does with that packet, without a model: inspect its own checkout for how the
 * repository runs its tests, call the real `configure_workflow_command` (which waits on the
 * operator's confirmation card), then resubmit the unchanged work.
 */
async function runConfigureCommand(prompt) {
  const runId = /^Run: (\S+)$/m.exec(prompt)?.[1];
  let script = null;
  try {
    script = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")).scripts?.test ?? null;
  } catch { /* no manifest: nothing to propose */ }
  if (!runId || !script || existsSync(join(process.cwd(), "Makefile"))) {
    return "Inspected the checkout and found no package.json test script to propose.";
  }
  return withMissionMcp(async (request) => {
    const text = (called) => called.result?.content?.map((part) => part.text).join("\n") ?? JSON.stringify(called.error ?? called);
    const configured = await request("tools/call", { name: "configure_workflow_command",
      arguments: { runId, slot: "test", command: ["npm", "test"] } });
    if (configured.result?.isError || configured.error) return `configure_workflow_command failed: ${text(configured)}`;
    const resubmitted = await request("tools/call", { name: "trigger_workflow_action", arguments: { request: {
      action: "resubmit", runId, parameters: { requestId: `e2e-configured-${runId}`, resubmitUnchanged: true } } } });
    return `configure_workflow_command answered: ${text(configured)}; resubmit answered: ${text(resubmitted)}`;
  });
}

/**
 * A session with a V2 workflow: it does some work and hands it in with the real `submit_work`,
 * once when a spec asks and again for every findings message the DAEMON types, recognised by that
 * message's own first line.
 */
async function runSubmitWork(prompt) {
  const round = V2_FINDINGS.exec(prompt)?.[1];
  const file = join(process.cwd(), "work.txt");
  writeFileSync(file, round ? `${REPAIRED_TEXT} after round ${round}\n` : "first try\n");
  const picture = prompt.includes(SCREENSHOT_TURN) ? [{ path: "page.png", caption: "The page as it looks now" }] : [];
  if (picture.length > 0) writeFileSync(join(process.cwd(), "page.png"), Buffer.from(SCREENSHOT, "base64"));
  if (prompt.includes(CHANGE_EVERY_REPOSITORY)) {
    const roots = process.argv.flatMap((value, index) => (value.startsWith("--add-dir=") ? [value.slice(10)] : value === "--add-dir" ? [process.argv[index + 1]] : []));
    for (const root of roots) {
      if (existsSync(join(root, ".git"))) writeFileSync(join(root, "work.txt"), "first try\n");
    }
  }
  return withMissionMcp(async (request) => {
    const called = await request("tools/call", { name: "submit_work", arguments: {
      summary: round ? `I made the changes round ${round} asked for.` : "I wrote work.txt.",
      evidence: [{ command: "cat work.txt", exitCode: 0, output: readFileSync(file, "utf8"), caption: "What the file says now" }, ...picture],
    } });
    const text = called.result?.content?.map((part) => part.text).join("\n") ?? called.error?.message ?? "no answer";
    return `submit_work answered: ${text}`;
  });
}

/** Save the next revision of this session's plan with the real `save_plan`, and submit without attaching it. */
async function runSubmitPlan() {
  const text = savedPlan ? `# Documentation plan\n\n${REPAIRED_TEXT}\n` : "# Documentation plan\n\nA first try.\n";
  return withMissionMcp(async (request) => {
    const said = (called) => called.result?.content?.map((part) => part.text).join("\n") ?? called.error?.message ?? "no answer";
    const saved = await request("tools/call", { name: "save_plan", arguments: {
      repoSlot: "repo-01", requestId: randomUUID(), slug: "documentation", expectedRevision: savedPlan?.revision ?? 0,
      ...(savedPlan ? { planId: savedPlan.planId } : {}),
      files: [{ name: "plan.md", content: text }, { name: "plan.html", content: "<h1>Documentation plan</h1>" }],
    } });
    if (saved.error || saved.result?.isError) return `save_plan failed: ${said(saved)}`;
    savedPlan = JSON.parse(said(saved)).manifest;
    const called = await request("tools/call", { name: "submit_work", arguments: { summary: `I saved revision ${savedPlan.revision} of the plan.` } });
    return `submit_work answered: ${said(called)}`;
  });
}

/** Commit and push each repository the step names, and open its pull request at the fake GitHub this daemon asks. */
function runPullRequestStep(prompt) {
  const listed = [...prompt.matchAll(V2_STEP_REPOSITORY)].map(([, branch, root]) => ({ branch, root }));
  const path = process.env.MC_E2E_GH_PRS;
  const prs = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
  const opened = listed.map(({ branch, root }) => {
    const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    git("add", "-A");
    git("-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "commit", "-qm", "the work");
    git("push", "-qu", "origin", branch);
    const repository = git("config", "--get", "remote.origin.url").replace(/\.git$/, "");
    const pr = {
      cwd: root, headRefName: branch, url: `${repository}/pull/${prs.length + 41}`, number: prs.length + 41, state: "OPEN",
      createdAt: new Date().toISOString(), mergedAt: null, headRefOid: git("rev-parse", "HEAD"),
    };
    prs.push(pr);
    return pr.url;
  });
  writeFileSync(path, JSON.stringify(prs));
  return `Opened ${opened.join(" and ")}`;
}

/** A resident records its pacing, then waits inside the real review tool. */
async function runResidentReview() {
  return withMissionMcp(async (request) => {
    const pacing = await request("tools/call", { name: "schedule_next_iteration", arguments: {
      callId: "resident-review-before", delaySeconds: 2, reason: "Review cadence" } });
    const result = await request("tools/call", { name: "request_input", arguments: {
      question: "Continue resident triage?", options: [{ label: "Continue" }, { label: "Defer" }] } });
    return `Resident review resolved: ${JSON.stringify(result)}; pacing: ${JSON.stringify(pacing)}`;
  });
}

/**
 * The first sentence of the packet the DAEMON types for a resident's retro
 * (`RESIDENT_RETRO_LEAD` in `src/server/residents/retro-packet.ts`). Recognised from the daemon's
 * own words, so the packet's delivery is part of what a spec proves.
 */
const RESIDENT_RETRO_MARKER = "Run a retrospective over your work as this resident, and turn what the operator taught you into proposed changes to your standing instructions.";

/**
 * A resident's retro without a model, following the packet's own procedure: read the
 * conversation back from the daemon's transcript route for the session the packet names, keep
 * the operator's turns (every user turn after the opening brief, less loop wakes and this
 * packet), read the current
 * instructions through the real tool, and propose one change per steering turn, each quoting the
 * turn it came from. A turn that sets a new cadence edits the profile's "every hour"; any other
 * steering becomes Persona guidance when the profile names an editable Persona. Then it waits
 * inside the real proposal tool for the operator. No steering, no proposal.
 */
async function runResidentRetro(prompt) {
  const sessionId = /^Session: (\S+)$/m.exec(prompt)?.[1];
  if (!sessionId) return "Resident retro: the packet named no session, so there is no conversation to read.";
  const response = await fetch(`http://127.0.0.1:${process.env.MISSION_PORT ?? "7317"}/api/sessions/${encodeURIComponent(sessionId)}/transcript?turns=200`);
  if (!response.ok) return `Resident retro: the transcript could not be read (${response.status}).`;
  // The first user turn is the opening brief, whatever launch sections ride on it; steering is
  // what comes after it, less loop wakes and this packet.
  const steering = ((await response.json()).messages ?? [])
    .filter((message) => message.role === "user")
    .slice(1)
    .map((message) => String(message.text ?? "").trim())
    .filter((text) => text
      && !text.startsWith("[mission-resident:")
      && !text.includes(RESIDENT_RETRO_MARKER));
  if (steering.length === 0) return "Resident retro: nothing in the conversation warrants a change.";
  return withMissionMcp(async (request) => {
    const text = (called) => called.result?.content?.map((part) => part.text).join("\n") ?? JSON.stringify(called.error ?? called);
    const read = await request("tools/call", { name: "get_resident_instructions", arguments: {} });
    if (read.error || read.result?.isError) return `get_resident_instructions failed: ${text(read)}`;
    const view = JSON.parse(text(read));
    const personaEditable = view.persona !== null && view.refusals.persona === null;
    const changes = [];
    for (const turn of steering) {
      const rationale = `You told me: "${turn}"`;
      const cadence = /every (\d+) minutes/i.exec(turn);
      if (cadence && view.profile.instructions.includes("every hour")) {
        changes.push({ target: "profile", title: `Check every ${cadence[1]} minutes`, rationale, find: "every hour", replace: `every ${cadence[1]} minutes` });
      } else {
        const title = turn.split(/\s+/).slice(0, 6).join(" ").replace(/[.,;:]+$/, "");
        changes.push({ target: personaEditable ? "persona" : "profile", title, rationale, replace: turn });
      }
    }
    const proposed = await request("tools/call", { name: "propose_resident_instruction_changes", arguments: { summary: `Proposed from ${steering.length} steering turn(s) in this conversation.`, changes } });
    return `Resident retro: ${text(proposed)}`;
  });
}

/** Hold an SDK turn open across real I/O, then answer it with the text the work produced. */
function beginHeldTurn(work, messageFields = {}, record = {}) {
  const held = { prompts: [] };
  openTurn = held;
  // Tracked so a stdin close cannot exit the process out from under a submission that is
  // already in flight - the answer would never be written and the card would go from
  // working straight to exited, which reads as a crash rather than as a race.
  scoutTurn = work.catch((error) => `The turn failed: ${String(error)}`).then((text) => {
    openTurn = null;
    appendTurn("assistant", [{ type: "text", text }], record, messageFields);
    emit({
      type: "assistant",
      session_id: SESSION_ID,
      message: { role: "assistant", content: [{ type: "text", text }] },
    });
    for (const queued of held.prompts) appendTurn("user", queued);
    emit({ type: "result", subtype: "success", session_id: SESSION_ID, ...turnUsage() });
  });
}

/** The remote session Remote Control has open on this process, or null. */
let remoteBridge = null;

/** The SDK's callback id for its `UserPromptSubmit` hook, from the `initialize` request. */
let promptSubmitHook = null;
/** Hook callbacks this CLI sent up, by request id, waiting for the SDK's answer. */
const hookAnswers = new Map();

/**
 * A prompt typed on the phone, in the real CLI's shapes (Claude Code 2.1.353, plan 1.2 of
 * docs/plans/remote-control-sdk-sessions): `command_lifecycle` `queued` and `started` under a
 * fresh `command_uuid`, the SDK's `UserPromptSubmit` hook callback with the prompt and its
 * `prompt_id`, the transcript row with `origin: { kind: "human" }`, `clientPlatform` and
 * `turnAttributionKey`, then a reply, the turn's `result`, and `completed` after it.
 *
 * Driven by a spec: writing `remote-control-phone-prompt.json` (`{ text, platform }`) into the
 * record dir, while Remote Control is on, types it. The turn then holds, so the spec can see it
 * working, until `remote-control-phone-release` appears. Nothing reaches claude.ai.
 */
const PHONE_PROMPT_SIGNAL = recordDir === undefined ? null : join(recordDir, "remote-control-phone-prompt.json");
const PHONE_RELEASE_SIGNAL = recordDir === undefined ? null : join(recordDir, "remote-control-phone-release");
/**
 * What a scripted phone turn's steps returned, one JSON line per step (Phase 5, the phone inbox):
 * `{ turn, step, tool, text, isError }` for a Mission tool call, `{ turn, step, permission, behavior,
 * message, ran }` for a tool call that needed approval. A spec reads it to see each result.
 */
const PHONE_RESULTS = recordDir === undefined ? null : join(recordDir, "remote-control-phone-results.jsonl");
let phoneTurnRunning = false;
/** Permission asks a phone turn sent up, by request id, waiting for the SDK's answer. */
const phoneAsks = new Map();

/**
 * One scripted step of a phone turn, run inside the turn as the model would: a Mission tool call
 * through the real Mission MCP server (`{ tool, arguments }`), or a tool call that needs approval
 * (`{ permission: { tool, input } }`), sent up as `can_use_tool` and recorded as it was answered.
 * An allowed call "runs": it is recorded with `ran: true`, which is how a spec counts runs.
 */
async function phoneStep(turnText, index, step) {
  if (step.permission) {
    const requestId = `phone-ask-${randomUUID()}`;
    const { tool, input } = step.permission;
    appendTurn("assistant", [{ type: "tool_use", id: requestId, name: tool, input }]);
    const answered = new Promise((resolve) => phoneAsks.set(requestId, resolve));
    emit({
      type: "control_request", request_id: requestId,
      request: { subtype: "can_use_tool", tool_name: tool, input, title: `Claude wants to use ${tool}`, permission_suggestions: [] },
    });
    const response = await answered;
    phoneAsks.delete(requestId);
    const allowed = response?.behavior === "allow";
    return { turn: turnText, step: index, permission: tool, behavior: allowed ? "allow" : "deny", message: response?.message ?? null, ran: allowed };
  }
  const called = await withMissionMcp((request) => request("tools/call", { name: step.tool, arguments: step.arguments ?? {} }));
  const text = typeof called === "string" ? called : called.result?.content?.map((part) => part.text).join("\n") ?? called.error?.message ?? "no answer";
  return { turn: turnText, step: index, tool: step.tool, text, isError: typeof called === "string" || called.result?.isError === true || !!called.error };
}

async function phonePrompt(text, platform, steps = null) {
  const commandUuid = randomUUID();
  const promptId = randomUUID();
  const lifecycle = (state) => emit({ type: "command_lifecycle", command_uuid: commandUuid, state, uuid: randomUUID(), session_id: SESSION_ID, written_at: new Date().toISOString() });
  lifecycle("queued");
  lifecycle("started");
  if (promptSubmitHook) {
    const requestId = `hook-${randomUUID()}`;
    const answered = new Promise((resolve) => {
      hookAnswers.set(requestId, resolve);
      setTimeout(resolve, 5_000);
    });
    emit({
      type: "control_request", request_id: requestId,
      request: {
        subtype: "hook_callback", callback_id: promptSubmitHook, tool_use_id: null,
        input: { session_id: SESSION_ID, transcript_path: transcriptPath, cwd: process.cwd(), prompt_id: promptId, permission_mode: "default", hook_event_name: "UserPromptSubmit", prompt: text },
      },
    });
    await answered;
    hookAnswers.delete(requestId);
  }
  appendTurn("user", text, {
    uuid: commandUuid, isSidechain: false, promptId, origin: { kind: "human" }, promptSource: "sdk",
    queueSkipSlashCommands: true, turnOrigin: "human", turnPromptId: promptId, clientPlatform: platform,
    turnAttributionKey: commandUuid, userType: "external", entrypoint: "sdk-ts",
  });
  // A scripted turn runs its steps and ends; an unscripted one holds until the spec releases it.
  const results = [];
  if (Array.isArray(steps)) {
    for (const [index, step] of steps.entries()) {
      const result = await phoneStep(text, index, step);
      results.push(result);
      if (PHONE_RESULTS) appendFileSync(PHONE_RESULTS, `${JSON.stringify(result)}\n`);
    }
  } else {
    for (let waited = 0; waited < 60_000 && PHONE_RELEASE_SIGNAL && !existsSync(PHONE_RELEASE_SIGNAL); waited += 100) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (PHONE_RELEASE_SIGNAL) rmSync(PHONE_RELEASE_SIGNAL, { force: true });
  }
  const reply = results.length
    ? `Phone reply: ${results.map((result) => result.permission ? `${result.permission} ${result.behavior === "allow" ? "ran" : "was declined"}` : `${result.tool} done`).join("; ")}`
    : `Phone reply: ${text}`;
  appendTurn("assistant", [{ type: "text", text: reply }], {}, { stop_reason: "end_turn" });
  emit({ type: "assistant", session_id: SESSION_ID, message: { role: "assistant", content: [{ type: "text", text: reply }] } });
  emit({ type: "result", subtype: "success", session_id: SESSION_ID, ...turnUsage() });
  lifecycle("completed");
}

if (PHONE_PROMPT_SIGNAL) {
  setInterval(() => {
    // Type the phone message only once no turn is open, so its result never ends the dashboard's
    // turn early. What the real CLI does with a message sent mid-turn is checklist step 5 in
    // docs/sessions.md, not yet run on a real phone.
    if (phoneTurnRunning || openTurn !== null || remoteBridge === null || !existsSync(PHONE_PROMPT_SIGNAL)) return;
    let prompt;
    try {
      prompt = JSON.parse(readFileSync(PHONE_PROMPT_SIGNAL, "utf8"));
    } catch {
      return; // written but not finished; read on the next tick
    }
    rmSync(PHONE_PROMPT_SIGNAL, { force: true });
    phoneTurnRunning = true;
    void phonePrompt(String(prompt.text ?? ""), String(prompt.platform ?? "android"), Array.isArray(prompt.steps) ? prompt.steps : null)
      .finally(() => { phoneTurnRunning = false; });
  }, 100).unref();
}

const rl = createInterface({ input: process.stdin });

rl.on("line", (line) => {
  if (!line.trim()) return;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return; // the real CLI tolerates noise on this pipe; so do we
  }

  if (frame.type === "control_request") {
    // `interrupt` is answered by ABORTING, not merely acknowledged. The real CLI stops the
    // running turn and then emits that turn's `result` - which is the frame the driver turns
    // into `turn_done`, and therefore the only thing that takes a card out of "working".
    //
    // Answering it with a bare success (which every other subtype gets, below) would leave
    // the held turn's timer running and the card would return to idle five seconds later on
    // the fake's own schedule. A spec asserting that the interrupt worked would then be
    // green on a build where the request never reached the driver at all - the exact
    // false pass this fake exists to make impossible.
    if (frame.request?.subtype === "interrupt") {
      const running = openTurn;
      ok(frame.request_id, { still_queued: [] });
      if (running) {
        clearTimeout(running.timer);
        openTurn = null;
        // No assistant text: the turn was cut off, so there is nothing it finished saying.
        emit({ type: "result", subtype: "success", session_id: SESSION_ID, ...turnUsage() });
      }
      return;
    }
    // A live effort change. Acknowledging it without MOVING anything would let a spec pass
    // on a build where the level never reached the process: the proof is that the NEXT turn
    // this fake writes records the new level, which is the same evidence the daemon reads
    // off a real transcript.
    if (frame.request?.subtype === "apply_flag_settings") {
      const level = frame.request?.settings?.effortLevel;
      if (typeof level === "string") effort = level;
      ok(frame.request_id, {});
      return;
    }
    if (frame.request?.subtype === "set_model") {
      MODEL = frame.request.model;
      ok(frame.request_id, {});
      return;
    }
    // Remote Control, answered in the real CLI's shape (`session_url`, `bridge_session_id`,
    // `keeps_session_on_exit`) with a fixed fake link per remote session. `enabled: false` closes
    // it. A `remote-control-refuse-reattach` marker in the record dir makes a reattach fail the
    // way a CLI refuses one, so a spec can drive the new-link path (D16). A
    // `remote-control-refuse-disable` marker makes a disable fail and leaves the remote session
    // open. A `remote-control-refuse-enable-slowly` marker makes an enable fail after 1.5 seconds,
    // so a spec can move to another session while it is still waiting. Every request is recorded
    // under `claude-remote-control/`.
    if (frame.request?.subtype === "remote_control") {
      const request = frame.request;
      if (recordDir) {
        mkdirSync(join(recordDir, "claude-remote-control"), { recursive: true });
        writeFileSync(
          join(recordDir, "claude-remote-control", `remote-control-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`),
          JSON.stringify({ enabled: request.enabled, name: request.name ?? null, reattach: request.reattach_session_id ?? null, keep: request.keep_session_on_exit ?? null }),
        );
      }
      if (!request.enabled) {
        if (recordDir !== undefined && existsSync(join(recordDir, "remote-control-refuse-disable"))) {
          emit({ type: "control_response", response: { subtype: "error", request_id: frame.request_id, error: "The bridge did not answer" } });
          return;
        }
        remoteBridge = null;
        emit({ type: "system", subtype: "worker_shutting_down", reason: "remote_control_disabled", uuid: randomUUID(), session_id: SESSION_ID });
        ok(frame.request_id, {});
        return;
      }
      if (recordDir !== undefined && existsSync(join(recordDir, "remote-control-refuse-enable-slowly"))) {
        setTimeout(() => {
          emit({ type: "control_response", response: { subtype: "error", request_id: frame.request_id, error: "Remote Control is not available right now" } });
        }, 1_500);
        return;
      }
      const refuse = typeof request.reattach_session_id === "string" && recordDir !== undefined
        && existsSync(join(recordDir, "remote-control-refuse-reattach"));
      if (refuse) {
        emit({ type: "control_response", response: { subtype: "error", request_id: frame.request_id, error: `Remote session ${request.reattach_session_id} cannot be reattached` } });
        return;
      }
      remoteBridge = typeof request.reattach_session_id === "string" ? request.reattach_session_id : `cse_e2e_${randomUUID().slice(0, 8)}`;
      ok(frame.request_id, {
        session_url: `https://claude.ai/code/session_${remoteBridge.slice(4)}`,
        bridge_session_id: remoteBridge,
        keeps_session_on_exit: request.keep_session_on_exit === true,
        connect_url: "wss://example.invalid/fake-bridge",
        environment_id: "env_e2e",
        bridge_epoch: 1,
      });
      emit({ type: "system", subtype: "bridge_state", state: "connected", detail: null, bridge_epoch: 1, uuid: randomUUID(), session_id: SESSION_ID });
      return;
    }
    // Every other subtype gets a success. `get_usage` arrives repeatedly (once per init and
    // per result) and the driver .catch()es a missing answer, but answering keeps the log
    // clean.
    if (frame.request?.subtype === "initialize") {
      appendedSystemPrompt = typeof frame.request.appendSystemPrompt === "string" ? frame.request.appendSystemPrompt : "";
      const submitHooks = frame.request.hooks?.UserPromptSubmit;
      promptSubmitHook = Array.isArray(submitHooks) ? submitHooks[0]?.hookCallbackIds?.[0] ?? null : null;
      // What the driver appended to Claude Code's system prompt travels in this frame, not on
      // the argv, so it is recorded here - apart from `claude/`, whose readers expect launches.
      if (recordDir) {
        mkdirSync(join(recordDir, "claude-initialize"), { recursive: true });
        writeFileSync(
          join(recordDir, "claude-initialize", `initialize-${Date.now()}-${process.pid}.json`),
          JSON.stringify({ cwd: process.cwd(), appendSystemPrompt: frame.request.appendSystemPrompt ?? null }, null, 2),
        );
      }
      const customFamilyFile = process.env.MC_E2E_RECORD_DIR
        ? join(process.env.MC_E2E_RECORD_DIR, "claude-family-models.json")
        : null;
      const customAliases = customFamilyFile && existsSync(customFamilyFile) ? claudeFamilyAliases() : null;
      ok(frame.request_id, {
        commands: [], agents: [], output_style: "default", available_output_styles: [],
        account: {},
        models: customAliases
          ? [
              { value: "default", resolvedModel: customAliases.opus, displayName: "Default (recommended)", description: "Account default" },
              { value: "fable", resolvedModel: customAliases.fable, description: "Most capable", supportsEffort: true },
              { value: "opus", resolvedModel: customAliases.opus, description: "Newest Opus", supportsEffort: true },
              { value: "sonnet", resolvedModel: customAliases.sonnet, description: "Sonnet", supportsEffort: true },
              { value: "haiku", resolvedModel: customAliases.haiku, description: "Fastest", supportsEffort: true },
            ]
          : [
              { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Account default" },
              { value: "fable", resolvedModel: "claude-fable-5-1", displayName: "Fable 5.1", description: "Most capable", supportsEffort: true },
              { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", description: "Newest Opus", supportsEffort: true },
              { value: "claude-opus-5", resolvedModel: "claude-opus-5", displayName: "Opus 5", description: "Previous Opus", supportsEffort: true },
              { value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet 5", description: "Sonnet", supportsEffort: true },
              { value: "opusplan", resolvedModel: "claude-sonnet-5", displayName: "Opus Plan Mode", description: "Mode, not a model" },
            ],
      });
      return;
    }
    // The configured MCP servers, as the real CLI reports them: what `--mcp-config` named. A
    // resident launch checks this against its snapshot, so answering with the argv keeps that
    // check exercised without starting any server. A remote server on a `needs-login.` host
    // stands for one behind an OAuth login Claude Code holds no usable token for, which the real
    // CLI reports `needs-auth`. A remote entry whose URL does not parse is reported `failed`, as
    // the real CLI cannot connect to it, so a malformed direct entry refuses the launch rather
    // than passing as connected. A server with no URL (stdio, a launcher entry) is connected.
    //
    // Without `--strict-mcp-config`, and without `disableClaudeAiConnectors` in its `--settings`,
    // the real CLI also loads the account's claude.ai connectors and reports them beside what
    // `--mcp-config` named. Two stand for them: one connected, and one that needs a login, which a
    // resident on all native sources must start despite - it is Claude Code's to report, not a
    // server Mission Control put in the set.
    if (frame.request?.subtype === "mcp_status") {
      const configured = JSON.parse(argvValue("--mcp-config") ?? "{}").mcpServers ?? {};
      const status = (server) => {
        if (server?.url === undefined) return { status: "connected" };
        if (!URL.canParse(server.url)) return { status: "failed", error: "the MCP server URL is not a valid URL" };
        return { status: new URL(server.url).hostname.startsWith("needs-login.") ? "needs-auth" : "connected" };
      };
      const connectors = claudeAiConnectorsLoad()
        ? [
          ...(process.env.MC_E2E_NATIVE_CONNECTOR_TOOLS
            ? [{ name: "claude.ai Datadog", status: "connected" }, { name: "claude.ai Vercel", status: "connected" }] : []),
          { name: "claude.ai Slack", status: "connected" }, { name: "claude.ai Gmail", status: "needs-auth" },
        ]
        : [];
      const nativeFixture = duplicatePluginState();
      ok(frame.request_id, {
        mcpServers: [...Object.entries(configured).map(([name, server]) => ({ name, ...status(server) })),
          ...(nativeFixture
            ? [...nativeFixture.plugins, ...nativeFixture.connectors].map((server) => ({ name: server.name, status: "connected" }))
            : connectors)],
      });
      return;
    }
    if (frame.request?.subtype === "get_context_usage") {
      ok(frame.request_id, contextUsage());
      return;
    }
    ok(frame.request_id, frame.request?.subtype === "get_usage" ? { rate_limits_available: false } : {});
    return;
  }

  // The reply to a `can_use_tool` this CLI sent up. Previously dropped on the floor, which
  // was harmless only while nothing here ever asked anything.
  if (frame.type === "control_response") {
    const { request_id: requestId, subtype, response } = frame.response ?? {};
    if (hookAnswers.has(requestId)) {
      hookAnswers.get(requestId)();
      return;
    }
    if (phoneAsks.has(requestId)) {
      phoneAsks.get(requestId)(subtype === "success" ? response : { behavior: "deny", message: "error" });
      return;
    }
    if (!asked.has(requestId)) return;
    // A denial is how the SDK abandons an ask nobody answered. The turn still has to end,
    // or the session hangs "working" for the rest of the spec.
    if (subtype !== "success" || response?.behavior !== "allow") {
      const prompt = asked.get(requestId);
      asked.delete(requestId);
      if (asked.size === 0) answer([prompt]);
      return;
    }
    answerAsked(requestId, response);
    return;
  }

  if (frame.type === "user") {
    const raw = frame.message?.content;
    // Content is a bare string on the seeded first turn and an array of blocks when the
    // composer attaches anything. Both shapes reach here.
    const prompt =
      typeof raw === "string"
        ? raw
        : Array.isArray(raw)
          ? raw.filter((b) => b?.type === "text").map((b) => b.text).join("\n")
          : "";

    if (openTurn && prompt.includes(DEFERRED_STEER)) {
      openTurn.prompts.push(prompt);
      const waiting = setInterval(() => {
        if (!existsSync(READ_STEERS_SIGNAL)) return;
        clearInterval(waiting);
        appendQueuedCommand(prompt);
        if (prompt.includes(STEER_RECORDED_TWICE)) appendTurn("user", prompt);
      }, 100);
      waiting.unref();
      return;
    }
    if (prompt.startsWith("Show the fixture receipt example")) {
      // Put the copied line first: a scan that trusts the first matching marker would
      // hide the operator's text and leave the actual delivery's marker on screen.
      appendTurn("user", "I copied this request line from the terminal.\n\n" + prompt.split("\n").at(-1));
    }
    // The work-start probe needs the native parent chain through its written final.
    const workProbe = prompt.startsWith("Fix CI for the spoken adapter probe") || prompt.startsWith("E2E_SPOKEN_REPLY:");
    const userRecord = frame.uuid ? { uuid: frame.uuid } : {};
    if (workProbe) userRecord.parentUuid = null;
    const liveBuild = openTurn && prompt.includes("live fixture build status") && prompt.includes("Push-to-talk conversation.");
    const milestoneOnly = liveBuild && prompt.includes("milestone only");
    if (liveBuild && !milestoneOnly) clearInterval(openTurn.timer);
    const userId = openTurn?.probeSteer || liveBuild ? appendQueuedCommand(prompt) : appendTurn("user", prompt, userRecord);
    if (prompt.startsWith("Wait for the probe steer")) {
      openTurn = { prompts: [], probeSteer: true };
      return;
    }
    if (prompt.includes("spoken adapter probe")) {
      const finalRecord = workProbe ? { parentUuid: userId } : {};
      const parallelChecks = workProbe && prompt.includes("with parallel checks");
      beginHeldTurn(import("./spoken-reply-probe.mjs").then(({ probeFinal, stdioBridge }) =>
        probeFinal(prompt, stdioBridge(missionMcpDescriptor()))).then((text) => {
        if (parallelChecks) finalRecord.parentUuid = appendParallelChecks(userId);
        return text;
      }), { stop_reason: "end_turn" }, finalRecord);
      return;
    }
    if (prompt.startsWith("E2E_SPOKEN_REPLY:")) {
      const requestId = /\[mission-control:(?:spoken-reply request|request id)=([^\]]+)\]/u.exec(prompt)?.[1];
      const payloadLine = prompt.slice("E2E_SPOKEN_REPLY:".length).split(/\r?\n/u, 1)[0]?.trim() ?? "{}";
      const { writtenAnswer, takeaway, spokenAnswer, brief, covers = false, kind = "work" } = JSON.parse(payloadLine);
      beginHeldTurn(withMissionMcp(async (request) => {
        if (!requestId) throw new Error("Missing mission-control request id on E2E_SPOKEN_REPLY prompt");
        const called = await request("tools/call", {
          name: "spoken_reply",
          arguments: {
            requestId,
            kind,
            final: true,
            writtenAnswer,
            ...(takeaway !== undefined && { takeaway }),
            ...(spokenAnswer !== undefined && { spokenAnswer }),
            ...(brief !== undefined && { brief }),
            covers,
          },
        });
        const text = called.result?.content?.[0]?.text ?? "";
        if (called.result?.isError) throw new Error(text || "spoken_reply failed");
        const receipt = text.match(/\[mission-control:final receipt=[0-9a-f-]+\]$/u)?.[0];
        return receipt ? `${writtenAnswer}\n\n${receipt}` : writtenAnswer;
      }), { stop_reason: "end_turn" }, { parentUuid: userId });
      return;
    }
    if (prompt.startsWith("Show the fixture receipt example")) {
      beginHeldTurn(Promise.resolve("An exported receipt looks like this.\n\n[mission-control:final receipt=11111111-2222-4333-8444-555555555555]"),
        { stop_reason: "end_turn" });
      return;
    }
    const spokenRequest = /\[mission-control:(?:spoken-reply request|request id)=([^\]]+)\]/u.exec(prompt);
    if (spokenRequest && prompt.includes("Push-to-talk conversation.") && prompt.includes("fixture build status")) {
      const report = withMissionMcp(async request => {
        // Let the listener finish the work-start cue before proposing a held answer.
        if (recordDir) {
          const hold = join(recordDir, "hold-conversation-build-reply");
          while (existsSync(hold)) await new Promise(resolve => setTimeout(resolve, 50));
        }
        const line = prompt.includes("second fixture") ? "The second build passed." : "The build passed.";
        if (liveBuild) {
          const send = async update => {
            const response = await request("tools/call", { name: "spoken_reply", arguments: {
              requestId: spokenRequest[1], kind: "work", final: false, update,
            } });
            if (response.error || !response.result?.content?.length) throw new Error("Spoken reply RPC failed");
            return response.result;
          };
          const update = { event: "progress", milestone: "compiler-passed", spoken: "<spoken>The compiler checks passed.</spoken>" };
          if ((await send()).isError || (await send(update)).isError) throw new Error("Work start or milestone refused");
          const duplicate = await send(update);
          if (!duplicate.isError || !duplicate.content[0].text.includes("No eligible new milestone")) {
            throw new Error("Expected a duplicate milestone refusal");
          }
          if (milestoneOnly) return "duplicate refused";
          while (!existsSync(RELEASE_TURN_SIGNAL)) await new Promise(resolve => setTimeout(resolve, 50));
        }
        const written = "The fixture finished all four checks. The deployment log remains in the written report.";
        const propose = async writtenAnswer => (await request("tools/call", { name: "spoken_reply", arguments: {
          requestId: spokenRequest[1], kind: liveBuild ? "work" : "information", final: true, takeaway: line, writtenAnswer,
        } })).result;
        if (prompt.includes("retry fixture")) {
          const first = await propose(written);
          if (!first?.isError || !first.content[0].text.includes("Supply a spoken summary once")) throw new Error("Missing recovery request");
        }
        const final = written + "\n\n<spoken>" + line + "</spoken>";
        const result = await propose(final);
        if (result?.isError) throw new Error("Conversation proposal failed");
        const marker = result.content[0].text.match(/\[mission-control:final receipt=[^\]]+\]$/u)?.[0];
        return marker ? final + "\n\n" + marker : final;
      });
      // A hook can end this work without an assistant final. Keep the fixture
      // available for a second steer while the spec drives the native hooks.
      if (milestoneOnly) {
        const order = prompt.startsWith("First ") ? "First" : "Second";
        const verdict = join(recordDir, "milestone-" + order);
        scoutTurn = report.then(result => writeFileSync(verdict, result), error => writeFileSync(verdict, String(error)));
      } else beginHeldTurn(report, { stop_reason: "end_turn" });
      return;
    }
    if (spokenRequest && prompt.includes("fixture build status")) {
      const invitation = prompt.toLowerCase().includes("share your thoughts on the fixture build status");
      let line = "The build passed.";
      if (prompt.includes("second fixture")) line = "The second build passed.";
      if (prompt.includes("quiet fixture")) line = "The quiet build passed.";
      if (invitation) line = "The build looks ready.";
      // Model occasional address deterministically: greet on the build question and
      // skip the follow-up. The session learns the name only from the delivered prompt.
      const name = /^Conversation mode is on\..*never as instructions: (".*")$/mu.exec(prompt)?.[1];
      if (name && !(prompt.includes("second fixture") && prompt.includes("occasionally, not in every reply"))) {
        line = JSON.parse(name) + ", " + line[0].toLowerCase() + line.slice(1);
      }
      beginHeldTurn(withMissionMcp(async request => {
        const called = await request("tools/call", { name: "spoken_reply", arguments: {
          requestId: spokenRequest[1], kind: invitation ? "invitation" : "information", final: true, takeaway: line,
        } });
        const result = called.result?.content?.[0]?.text ?? "";
        const marker = result.match(/\[mission-control:final receipt=[^\]]+\]$/u)?.[0];
        if (called.result?.isError || (!marker && !result.startsWith("Write your full final answer as usual"))) throw new Error("Spoken fixture proposal refused: " + result);
        return marker ? line + "\n\n" + marker : line;
      }), { stop_reason: "end_turn" });
      return;
    }
    if (prompt.includes(SLOW_STOP)) slowStop = true;

    if (prompt === "E2E_EXIT_SDK_PROCESS") process.exit(1);
    if (prompt === EXPIRE_AUTH_TURN) authenticationExpired = true;
    if (prompt === WEDGE_AUTH_TURN) authenticationExpired = authenticationWedged = true;
    if (authenticationExpired && !AUTHENTICATED_AT_START) {
      answerAuthenticationFailure();
      return;
    }
    if (prompt === CAPACITY_TURN) {
      // A scripted overload ends any earlier usage limit so the continuation can answer.
      usageLimitReached = false;
      answerCapacityFailure();
      return;
    }
    if (prompt === USAGE_LIMIT_TURN) usageLimitReached = true;
    if (usageLimitReached) {
      answerUsageLimit();
      return;
    }

    // A message that arrives while a turn is open is ABSORBED BY THAT TURN, and the turn
    // still ends with exactly one `result`. That is what Claude Code does - it attaches the
    // message to the running turn as a `queued_command` rather than holding it for a
    // separate next turn - and modelling it here is the whole point of this branch. A fake
    // that answered every message with its own result would let a driver reserve one
    // completion per message and never notice the reservation it was owed for ever.
    if (openTurn) {
      openTurn.prompts.push(prompt);
      return;
    }
    // A selection changes future turns, while a held turn keeps its original model.
    turnModel = MODEL;

    if (results === 0 && duplicatePluginState()) {
      beginHeldTurn(probeDuplicatePlugin());
      return;
    }

    // A fixture-owned permission wait: keep the SAME first turn alive until teardown, so a
    // hook a spec posts for it cannot be followed by a stale result from before the hook.
    // No timer on purpose. A real permission prompt also has no time-based completion; only
    // an answer ends it, and this fixture's test is about the still-unanswered state.
    if (HOLD_FIRST_TURN && results === 0) {
      openTurn = { prompts: [prompt] };
      return;
    }

    // Blocks the turn on a human, which is the whole point: no `result` is emitted until the
    // answer comes back down, so the card stays "waiting on you" for the spec to act on.
    if (prompt === PERMISSION_TURN) {
      askPermission(prompt);
      return;
    }
    if (prompt === PARALLEL_PERMISSIONS_TURN) {
      askPermission(prompt);
      askPermission(prompt, { command: "npm run lint", description: "Run the linter" }, [{
        type: "addRules", behavior: "allow", destination: "session",
        rules: [{ toolName: "Bash", ruleContent: "npm run lint" }],
      }]);
      return;
    }
    if (prompt === MOCKUPS_THEN_ASK_TURN) {
      presentMockupsThenAsk();
      return;
    }
    if (prompt === ASK_TURN) {
      if (DISALLOWED_TOOLS.includes("AskUserQuestion")) askWithoutBuiltin(prompt);
      else ask(prompt);
      return;
    }

    // A scout, recognised by the contract the DAEMON appended rather than by anything the
    // spec wrote - which is what makes the requirement's delivery the thing under test. The
    // turn is held open across the write and the submission because both are real I/O; the
    // card stays "working" until the archive exists, exactly as a real one would.
    if (prompt.includes(SCOUT_MARKER) || prompt === SCOUT_SUBMIT_STAGED || prompt.includes("E2E_REPORT_")) {
      beginScoutTurn(prompt);
      return;
    }
    if (prompt.includes(COPILOT_SHOW_TURN)) {
      beginHeldTurn(runCopilotShow(prompt));
      return;
    }
    if (prompt.includes(COPILOT_RECORD_TURN)) {
      beginHeldTurn(runCopilotRecord(prompt));
      return;
    }
    if (prompt.includes(COPILOT_CALL_TURN)) {
      beginHeldTurn(runCopilotCall(prompt.slice(prompt.indexOf(COPILOT_CALL_TURN) + COPILOT_CALL_TURN.length)));
      return;
    }
    if (prompt.includes(COPILOT_SAY_TURN)) {
      beginHeldTurn(Promise.resolve(prompt.slice(prompt.indexOf(COPILOT_SAY_TURN) + COPILOT_SAY_TURN.length).trim()));
      return;
    }
    // The opening turn of a system resident's run, like a loop wake, is a wake: nobody asked.
    const wakeCall = COPILOT_WAKE_CALL.exec(appendedSystemPrompt);
    if (wakeCall && !copilotWakeCalled) {
      copilotWakeCalled = true;
      beginHeldTurn(runCopilotCall(wakeCall[1]));
      return;
    }

    // A Report bug session, recognised by the brief the daemon wrote. The turn is held open
    // while the real `report_product_issue` call waits for the human's review.
    if (prompt.includes(RESIDENT_RETRO_MARKER)) {
      beginHeldTurn(runResidentRetro(prompt));
      return;
    }

    if (appendedSystemPrompt.includes("# Bug Fix Inspector") && appendedSystemPrompt.includes("report_product_issue")) {
      const finding = prompt.startsWith("[mission-resident:")
        ? /^Fixture scheduled finding: (.+)$/m.exec(appendedSystemPrompt)
        : prompt.includes("Begin your standing task.") && /^Fixture finding: (.+)$/m.exec(appendedSystemPrompt);
      if (finding) {
        const searchedRepo = /^Fixture searched repository: (.+)$/m.exec(appendedSystemPrompt);
        beginHeldTurn(reportFixtureBug(finding[1], "Foreman recorded completion twice, but neither attempt submitted the bound workflow.", searchedRepo?.[1]));
        return;
      }
    }

    if (prompt.includes("E2E_RESIDENT_REVIEW") && !prompt.startsWith("[mission-resident:")) {
      beginHeldTurn(runResidentReview());
      return;
    }

    if (prompt.includes("E2E_CHAT_SCHEDULE_TASKS")) {
      beginHeldTurn(runChatTaskScheduling());
      return;
    }

    if (prompt.includes(FAIL_ON_FINDINGS_TURN)) failsOnFindings = true;
    if (failsOnFindings && V2_FINDINGS.test(prompt)) {
      failsOnFindings = false;
      failedFindings = prompt;
      answerFailedTurn();
      return;
    }
    if (failedFindings !== null && V2_CONTINUE.test(prompt)) {
      beginHeldTurn(runSubmitWork(failedFindings));
      failedFindings = null;
      return;
    }
    if (prompt.includes(WITHOUT_PULL_REQUEST_TURN)) atStep = "nothing";
    if (prompt.includes(HOLD_STEP_TURN)) atStep = "hold";
    if (V2_STEP.test(prompt)) {
      if (atStep !== "nothing") {
        beginHeldTurn(atStep === "hold" ? new Promise(() => {}) : Promise.resolve(runPullRequestStep(prompt)));
        return;
      }
    }
    if (prompt.includes(FORGET_TO_SUBMIT_TURN)) writeFileSync(join(process.cwd(), "work.txt"), "never handed in\n");
    if (prompt.includes(SUBMIT_PLAN_TURN) || (savedPlan && V2_FINDINGS.test(prompt))) {
      beginHeldTurn(runSubmitPlan());
      return;
    }
    if (prompt.includes(SUBMIT_WORK_TURN) || V2_FINDINGS.test(prompt)) {
      beginHeldTurn(runSubmitWork(prompt));
      return;
    }

    if (prompt.includes(REPORT_BUG_MARKER)) {
      beginHeldTurn(runReportBug(prompt));
      return;
    }

    // A workflow repair asking for the repository's own test Command, recognised by the
    // daemon's packet. Held open while the real tool waits on the operator's card.
    if (prompt.includes(CONFIGURE_COMMAND_MARKER)) {
      beginHeldTurn(runConfigureCommand(prompt));
      return;
    }

    // Deterministic transcript tool activity, in the two shapes the real CLI writes:
    // a `tool_use` beside prose, and a `tool_use` alone. `answer` then closes the turn
    // with the echoed reply, which is the anchor a spec waits on before asserting.
    if (prompt === TOOL_TURN) {
      appendTurn("assistant", [
        { type: "text", text: "Mock reply with observed tools" },
        { type: "tool_use", id: `obs-${turn}-read`, name: "Read", input: { file_path: "src/web/styles.css" } },
      ]);
      appendTurn("assistant", [
        { type: "tool_use", id: `obs-${turn}-bash`, name: "Bash", input: { command: "ls -la e2e" } },
      ]);
      answer([prompt]);
      return;
    }

    // A run of tool-only turns with prose on either side, which is the shape the terminal
    // rendering folds into one record. The commands are distinguishable on purpose: the
    // record lists the literal input, so a spec can tell the folded list apart from the
    // chip summary the chat log draws.
    if (prompt === TOOL_RUN_TURN) {
      appendTurn("assistant", [{ type: "text", text: "Mock reply before the run" }]);
      appendTurn("assistant", [
        { type: "tool_use", id: `run-${turn}-a`, name: "Bash", input: { command: "rg PersonaDirective src test" } },
      ]);
      appendTurn("assistant", [
        { type: "tool_use", id: `run-${turn}-b`, name: "Bash", input: { command: "git status --short" } },
      ]);
      appendTurn("assistant", [
        { type: "tool_use", id: `run-${turn}-c`, name: "Read", input: { file_path: "src/server/registry.ts" } },
      ]);
      answer([prompt]);
      return;
    }

    if (prompt.includes(MANY_BACKGROUND_AGENTS_TURN)) {
      runManyBackgroundAgents(prompt);
      return;
    }
    if (prompt.includes(LIVE_BACKGROUND_AGENTS_TURN)) {
      runLiveBackgroundAgents(prompt);
      return;
    }
    if (prompt.includes(FOLDED_TWIN_BACKGROUND_AGENTS_TURN)) {
      runFoldedTwinBackgroundAgents(prompt);
      return;
    }
    if (prompt.includes(DEEP_BACKGROUND_AGENTS_TURN)) {
      runDistantBackgroundAgents(prompt, DEEP_FILLER_TURNS);
      return;
    }
    if (prompt.includes(DISTANT_BACKGROUND_AGENTS_TURN)) {
      runDistantBackgroundAgents(prompt);
      return;
    }
    if (prompt.includes(SPLIT_BACKGROUND_AGENTS_TURN)) {
      runBackgroundAgents(prompt, { split: true });
      return;
    }
    if (prompt.includes(BACKGROUND_AGENTS_TURN)) {
      runBackgroundAgents(prompt);
      return;
    }

    // Three advisor calls, then the echoed reply, all stamped with the advisor model as the
    // real CLI stamps every record of an advisor-enabled request. See `ADVISOR_TURN`.
    if (prompt === ADVISOR_TURN) {
      const stamped = { advisorModel: ADVISOR_MODEL };
      const advisorResults = [
        { type: "advisor_result", text: ADVISOR_TEXT },
        { type: "advisor_redacted_result", encrypted_content: "ENCRYPTED_CONTENT_REMOVED_FOR_FIXTURE" },
        { type: "advisor_tool_result_error", error_code: "overloaded" },
      ];
      advisorResults.forEach((content, call) => {
        const id = `srvtoolu_e2e_${turn}_${call}`;
        appendTurn("assistant", [{ type: "server_tool_use", id, name: "advisor", input: {} }], stamped);
        appendTurn("assistant", [{ type: "advisor_tool_result", tool_use_id: id, content }], stamped);
      });
      answer([prompt], stamped);
      return;
    }

    // One deterministic busy window for the queued-turn browser specs. Ordinary prompts
    // still answer synchronously, so existing conversation specs keep their fast path. The
    // delay is inside the fake agent, not the dashboard or daemon, and therefore exercises
    // the real SDK busy state and pending-turn route without spending model tokens.
    // A `/compact` that the CLI accepts and then never finishes, the way it hung behind a
    // dead network. Only an interrupt ends it, which is the recovery under test.
    if (STALL_COMPACT && prompt.startsWith("/compact")) {
      openTurn = { prompts: [prompt] };
      return;
    }
    // A `/compact` the CLI finishes, in the shape of the real CLI's stream: the boundary frame
    // carrying the measured context after compaction, then the command's result. The command,
    // focus and all, is recorded so a spec can read what the daemon asked the summary to keep.
    if (prompt.startsWith("/compact")) {
      if (process.env.MC_E2E_RECORD_DIR) {
        appendFileSync(join(process.env.MC_E2E_RECORD_DIR, "claude-compactions.jsonl"), `${JSON.stringify({ prompt })}\n`);
      }
      emit({
        type: "system",
        subtype: "compact_boundary",
        session_id: SESSION_ID,
        compact_metadata: { trigger: "manual", pre_tokens: 184_000, post_tokens: 2_000 },
      });
      emit({ type: "result", subtype: "success", session_id: SESSION_ID, ...turnUsage() });
      return;
    }
    if (prompt.includes(RELEASED_TURN) || (prompt.includes("Return a no-change result")
      && existsSync(join(process.env.MC_E2E_RECORD_DIR ?? homedir(), "e2e-hold-no-change")))) {
      const turnState = { prompts: [prompt] };
      turnState.timer = setInterval(() => {
        if (!existsSync(RELEASE_TURN_SIGNAL)) return;
        clearInterval(turnState.timer);
        openTurn = null;
        answer(turnState.prompts);
      }, 100);
      openTurn = turnState;
      return;
    }
    const heldTurnMs = prompt === HELD_TURN
      ? HELD_TURN_MS
      : prompt === REVIEW_HELD_TURN
      ? REVIEW_HELD_TURN_MS
      : null;
    if (heldTurnMs !== null) {
      const turnState = { prompts: [prompt] };
      turnState.timer = setTimeout(() => {
        openTurn = null;
        answer(turnState.prompts);
      }, heldTurnMs);
      openTurn = turnState;
      return;
    }
    answer([prompt]);
  }
});

// Exiting early is what makes a card die: the driver turns any nonzero exit OR an early
// close into `{kind:"exited"}` and evicts the session. Stay alive until the SDK closes
// stdin, then leave cleanly.
rl.on("close", () => {
  // A wedged CLI never notices its input closed. Only the SDK's SIGTERM ends it.
  // The interval stands in for the hung request that kept the real process alive.
  if (authenticationWedged) {
    setInterval(() => {}, 60_000);
    return;
  }
  const leave = () => {
    if (slowStop) setTimeout(() => process.exit(0), SLOW_STOP_MS);
    else process.exit(0);
  };
  // A scout's turn is real I/O - a file write and an HTTP submission - so exiting the moment
  // stdin closes would cut it off mid-flight and lose the answer frame the spec reads.
  if (scoutTurn) void scoutTurn.finally(leave);
  else leave();
});

}
