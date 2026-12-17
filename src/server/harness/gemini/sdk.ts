import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import type { PaneOption, PermissionMode, SdkSendDisposition, ThinkingLevel } from "@shared/types.ts";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import { agyBilling, type AgyBilling } from "./pricing.ts";
import { opensPullRequest, pullRequestUrlsIn } from "@shared/pr-command.mjs";
import { pullRequestEditRefusal } from "@shared/hook-bridge.mjs";
import { injectionFingerprint } from "../../injections.ts";
import { transcriptSnapshot } from "../../transcript-boundary.ts";
import { OPERATOR_INPUT_TOOLS, operatorInputGuidance } from "../../ask-channel-prompt.ts";
import { appendBeforeRequestLine } from "@shared/voice-direct-answers.ts";
import { AGY_UPDATE_COMMAND } from "../../agy/version.ts";
import { EventStream } from "../../sdk/event-stream.ts";
import { AppServerClient, AppServerError, AppServerRequestTimeoutError } from "../codex/app-server/client.ts";
import type { RequestId } from "../codex/app-server/protocol.ts";
import type {
  LaunchedSdkSession,
  SdkEvent,
  SdkLaunchOptions,
  SdkModelSelection,
  SdkModelSelector,
  SdkSessionHandle,
  SdkSpec,
  SdkTurn,
  SdkTurnLifecycle,
  SdkUsage,
  SessionRequest,
  SessionRequestAnswer,
} from "../types.ts";
import {
  ACP_METHODS,
  ACP_PROTOCOL_VERSION,
  type AcpAutoReview,
  type AcpConfigResponse,
  type AcpContentBlock,
  type AcpInitializeParams,
  type AcpInitializeResponse,
  type AcpLoadSessionResponse,
  type AcpNewSessionResponse,
  type AcpPermissionOption,
  type AcpPromptResponse,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResponse,
  type AcpSessionModes,
  type AcpSessionNotification,
  type AcpMcpServer,
  type AcpToolCall,
  type AcpToolKind,
} from "./acp-protocol.ts";
import {
  classifyGeminiFailure,
  geminiFailureRemedy,
  geminiLaunchError,
  isAgyQuotaRefusal,
  redactGeminiDetail,
  type GeminiFailure,
} from "./auth-diagnosis.ts";
import { defaultGeminiSdkDeps, type GeminiSdkDeps } from "./sdk-deps.ts";
import { agySessionParams, prepareGeminiAcpLaunch, type GeminiAcpLaunch } from "./acp-launch.ts";
import { prepareAgyGeminiDir } from "./agy-home.ts";
import { GEMINI_PRICE_VERSION, estimateGeminiCostUsd } from "@shared/gemini-pricing.ts";
import { geminiResidentAcpServers, geminiUnsupportedRemoteServers } from "./resident-mcp.ts";
import { agyContextWindowSize } from "./meta.ts";
import { isPromptOverflow } from "../../llm/provider-failure.ts";
import { providerOverflowFigures, turnOverflowMessage } from "@shared/context-fit.ts";
import { CompactionCompletion, type CompactionResult } from "../compaction.ts";
import type { StandingInstructionsMechanism } from "@shared/standing-instructions.ts";
import { agyTranscriptPath } from "./transcript.ts";

// Gemini, driven EMBEDDED - the Antigravity CLI's `agy acp --disable-telemetry` over the Agent
// Client Protocol behind `SdkSpec`. The one Gemini engine (decisions D1 and D10): the Gemini CLI
// driver this replaced is gone, with no switch back.
//
// It reuses the Codex driver's protocol-agnostic client (`AppServerClient`) and the
// `AppServerTransport` seam, because ACP over stdio is line-framed JSON-RPC 2.0 and a second
// client would only be a second place for framing bugs to live. What ACP MEANS stays here;
// `acp-protocol.ts` holds its vocabulary.
//
// ## What was measured, and what it decided
//
// Against agy 1.5.28 (`scripts/probe-antigravity.ts`, recorded in
// `test/fixtures/antigravity/acp/probe-1.5.28.jsonl`, explained in
// `docs/plans/gemini-antigravity-migration/spike-findings.md`):
//
//  - `session/prompt` answers only when the WHOLE turn is over. There is no acceptance frame,
//    so a turn counts as accepted at the first sign of the agent working on it - a streamed
//    chunk, a tool call, a permission ask - or at its response, whichever comes first.
//  - A second `session/prompt` while one is running would cut into it, and agy has no
//    steering, so a message that arrives mid-turn is held in this driver's own FIFO and
//    reported `queued`; each queued turn later produces its own `turn_done`.
//  - `session/resume` reopens a conversation in a new process WITHOUT replaying it, and both it
//    and `session/load` come back on the account's DEFAULT model, so the driver selects the
//    session's model again after either (answer 10).
//  - Permission asks offer exactly `allow_once` and `reject_once`, with string JSON-RPC ids
//    (answer 4). Mission MCP calls arrive as agy's own `call_mcp_tool` and ask in `default`
//    mode (answer 19); the operator-input tools are answered here, without a card.
//  - `PromptResponse.usage` carries the turn's tokens, non-overlapping, on every model turn; a
//    quota refusal streams a warning as its reply and carries none (answers 14 and 15). Tokens
//    reach `usage_ledger` from here, as a turn identity and a per-model breakdown.
//  - In `auto`, agy can run calls without asking. In 1.5.30, a scratch Ask rule produced an
//    `autoReview` escalation at both the tool update and permission request, even in Auto.
//
// Mission's MCP server, a Resident's pinned set, the secondary worktrees of a multi-repo task
// and the standing instructions all ride each session's parameters (`acp-launch.ts`): nothing is
// written to agy's settings (D4). A Resident's isolation and a session skill folder need a
// private `--gemini-dir` (`agy-home.ts`). `compact` asks for a summary, starts a NEW `agy acp`
// process with fresh credentials, opens a session there seeded with the summary, and closes the
// old process with every server it started.

/** The rows an approval offers - the same spellings the Claude and Codex drivers use. */
const ACCEPT_LABEL = "Yes";
const ACCEPT_ALWAYS_LABEL = "Yes, and don't ask again";
const DECLINE_LABEL = "No";

/** How long an activity line may be. `Session.activity` renders on one line everywhere. */
const ACTIVITY_CAP = 120;
/** How long the prompt of an approval card may be. */
const APPROVAL_PROMPT_CAP = 2000;
/** Tool calls remembered for activity lines and PR evidence. A turn rarely runs dozens. */
const TOOL_CALL_CAP = 256;
/** How much of a turn's reply is kept to recognise agy's quota refusal. */
const REPLY_PREFIX_CAP = 1024;
/** How long `session/close` may take before a stop goes on without it. */
const CLOSE_SESSION_TIMEOUT_MS = 2000;
/** Grace period for the optional config_option_update following a successful local set_model. */
const MODEL_OPTIONS_TIMEOUT_MS = 500;
/** Time to receive the response to an ACP mode write. */
const MODE_REQUEST_TIMEOUT_MS = 2000;
/** Time to receive agy's effective mode after an empty set_mode acknowledgement. */
const MODE_REPORT_TIMEOUT_MS = 1000;

/** The client we identify as on the wire. */
export const GEMINI_CLIENT_INFO = { name: "mission-control", title: "Mission Control", version: "1" };

/** agy's own tool for calling a client-provided MCP tool (spike answer 19). */
const AGY_MCP_TOOL = "call_mcp_tool";

/** Image types agy accepts inline, mapped from the upload's extension. */
const IMAGE_MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/**
 * Mission Control's permission modes as agy's ACP session modes (spike answer 5: `default`,
 * `accept-edits`, `auto`, `plan`). `bypassPermissions` has no ACP mode: it is agy's
 * `--dangerously-skip-permissions` launch flag (`acp-launch.ts`), so it maps to nothing here and
 * cannot be entered or left on a running session. A mode outside this table (a Claude-only
 * `dontAsk`, a Codex profile) maps to nothing and leaves agy's own default standing.
 */
const ACP_MODES = {
  default: "default",
  acceptEdits: "accept-edits",
  plan: "plan",
  auto: "auto",
} as const satisfies Partial<Record<PermissionMode, string>>;

/** How much each ACP mode lets the agent do without asking. Lower is more restrictive. */
const MODE_PERMISSIVENESS: Readonly<Record<string, number>> = { plan: 0, default: 1, "accept-edits": 2, auto: 3 };

const MODE_LABELS: Readonly<Record<string, string>> = {
  default: "Default",
  "accept-edits": "Accept edits",
  plan: "Plan",
  auto: "Auto",
};

/** The settled card's line for the calls a turn ran without asking, or null when there were none. */
function autoApprovedNote(titles: readonly string[]): string | null {
  if (titles.length === 0) return null;
  const shown = titles.slice(0, 2).join("; ");
  return clip(`agy auto-approved ${titles.length === 1 ? "1 call" : `${titles.length} calls`}: ${shown}${titles.length > 2 ? "; …" : ""}`);
}

/** The ACP mode id for a permission mode, or null when agy has none. */
export function geminiAcpMode(mode: PermissionMode | null): string | null {
  if (!mode) return null;
  return (ACP_MODES as Partial<Record<PermissionMode, string>>)[mode] ?? null;
}

function permissionModeFromAcp(modeId: string | null): PermissionMode | undefined {
  return (Object.keys(ACP_MODES) as (keyof typeof ACP_MODES)[]).find((mode) => ACP_MODES[mode] === modeId);
}

function clip(text: string, cap = ACTIVITY_CAP): string | null {
  const one = text.replace(/\s+/g, " ").trim();
  if (!one) return null;
  return one.length > cap ? `${one.slice(0, cap - 1)}…` : one;
}

const TOOL_VERBS: Readonly<Record<AcpToolKind, string | null>> = {
  read: "Reading",
  edit: "Editing",
  delete: "Deleting",
  move: "Moving",
  search: "Searching",
  execute: "Running",
  think: "Thinking",
  fetch: "Fetching",
  switch_mode: "Switching mode",
  other: null,
};

/** The ticker line for a tool call: what this session is doing right now. */
export function toolActivity(call: Pick<AcpToolCall, "title" | "kind">): string | null {
  const verb = call.kind ? TOOL_VERBS[call.kind] ?? null : null;
  const title = call.title?.trim() ?? "";
  if (verb && title) return clip(`${verb}: ${title}`);
  return clip(title) ?? verb;
}

/** The ticker line for a thought. A thought that opens with `**subject**` shows the subject. */
export function thoughtActivity(text: string): string {
  const subject = /^\s*\*\*(.+?)\*\*/.exec(text)?.[1]?.trim();
  return clip(subject ? `Thinking: ${subject}` : "Thinking") ?? "Thinking";
}

function tokens(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/**
 * A turn's usage, for the card's chip and, with a `turnId`, for `usage_ledger`.
 *
 * agy's counts already follow the ledger's non-overlapping convention (spike answer 14): input
 * EXCLUDES cached reads and writes, and output carries any thinking tokens, which are also
 * reported as `reasoningOutput`. Only an explicitly metered session gets a Standard API
 * estimate. Cache writes are billed as prompt input. A refusal without usage writes no row.
 */
export function usageFrom(
  response: AcpPromptResponse, modelId: string | null, turnId?: string, billing: AgyBilling = "unknown",
): SdkUsage | null {
  const usage = response.usage;
  if (!usage || typeof usage !== "object") return null;
  const input = tokens(usage.inputTokens);
  const output = tokens(usage.outputTokens);
  const cacheRead = tokens(usage.cachedReadTokens);
  const cacheWrite = tokens(usage.cachedWriteTokens);
  const reasoningOutput = tokens(usage.thoughtTokens);
  if (input + output + cacheRead + cacheWrite === 0) return null;
  const costUsd = billing === "api" ? estimateGeminiCostUsd(modelId, { input: input + cacheWrite, cacheRead, output }) : null;
  const apiEquivalent = costUsd === null ? {} : { apiEquivalent: { costUsd, pricingVersion: GEMINI_PRICE_VERSION } };
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoningOutput,
    modelId,
    costUsd,
    ...(billing === "quota-only" ? { quotaOnly: true as const } : {}),
    ...(turnId
      ? {
          turnId,
          models: [{ modelId: modelId ?? "", input, output, reasoningOutput, cacheRead, cacheWrite, reportedCostUsd: null, ...apiEquivalent }],
        }
      : {}),
  };
}

/** Why a turn stopped short, in the words a card can show, or null for an ordinary end. */
function stopNote(reason: AcpPromptResponse["stopReason"]): string | null {
  switch (reason) {
    case "max_tokens":
      return "agy stopped: the conversation reached its context limit";
    case "max_turn_requests":
      return "agy stopped: the turn reached its request limit";
    case "refusal":
      return "agy stopped: the model declined to continue";
    default:
      return null;
  }
}

/** The session-scoped "always" option, never one that saves a rule for every future session. */
function sessionAllowOption(options: readonly AcpPermissionOption[]): AcpPermissionOption | null {
  const always = options.filter((o) => o.kind === "allow_always" && !o.optionId.endsWith("_and_save"));
  return always[0] ?? null;
}

const ASK_HEADINGS: Readonly<Record<AcpToolKind, string>> = {
  read: "Gemini wants to read a file.",
  edit: "Gemini wants to edit a file.",
  delete: "Gemini wants to delete a file.",
  move: "Gemini wants to move a file.",
  search: "Gemini wants to search.",
  execute: "Gemini wants to run a command.",
  think: "Gemini wants to use a tool.",
  fetch: "Gemini wants to fetch from the web.",
  switch_mode: "Gemini wants to change its approval mode.",
  other: "Gemini wants to use a tool.",
};

/** The MCP server and tool an agy `call_mcp_tool` call names, or null for any other call. */
export function agyMcpCall(call: Pick<AcpToolCall, "name" | "args" | "rawInput" | "title">): { server: string; tool: string } | null {
  const args = (call.args && typeof call.args === "object" ? call.args : null)
    ?? (call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput) ? call.rawInput as Record<string, unknown> : null);
  const named = call.name === AGY_MCP_TOOL || /^MCP Tool\b/.test(call.title ?? "");
  if (!named || !args) return null;
  const server = typeof args.ServerName === "string" ? args.ServerName : "";
  const tool = typeof args.ToolName === "string" ? args.ToolName : "";
  return server && tool ? { server, tool } : null;
}

/** What a human is being asked to approve, in the words agy's own prompt would use. */
export function permissionPrompt(call: AcpToolCall, reviewNotice?: string): string {
  const mcp = agyMcpCall(call);
  const parts = [mcp ? `Gemini wants to use the MCP tool ${mcp.tool} from ${mcp.server}.` : ASK_HEADINGS[call.kind ?? "other"] ?? ASK_HEADINGS.other];
  if (reviewNotice) parts.push(reviewNotice);
  const title = call.title?.trim();
  if (title && !mcp) parts.push(title);
  const paths = (call.locations ?? []).map((l) => l?.path).filter((p): p is string => typeof p === "string" && !!p);
  const diffs: string[] = [];
  const notes: string[] = [];
  for (const block of call.content ?? []) {
    if (block?.type === "diff" && typeof block.path === "string") {
      const kind = !block.oldText ? "add" : block.newText === "" ? "delete" : "modify";
      diffs.push(`${kind} ${block.path}`);
    } else if (block?.type === "content" && typeof block.content?.text === "string" && block.content.text.trim()) {
      notes.push(block.content.text.trim());
    }
  }
  if (diffs.length) parts.push(`Changes: ${diffs.slice(0, 8).join("; ")}`);
  else if (paths.length) parts.push(`In: ${[...new Set(paths)].slice(0, 4).join(", ")}`);
  if (notes.length) parts.push(notes.join("\n"));
  const prompt = parts.join("\n\n");
  return prompt.length > APPROVAL_PROMPT_CAP ? `${prompt.slice(0, APPROVAL_PROMPT_CAP - 1)}…` : prompt;
}

interface AutoReviewEscalation {
  rule: string | null;
  explanation: string | null;
}

function readAutoReviewEscalation(review: AcpAutoReview | boolean | null | undefined): AutoReviewEscalation | undefined {
  if (!review || typeof review !== "object" || review.decision !== "escalated") return undefined;
  const trigger = review.trigger;
  const detail = typeof trigger?.detail === "string" ? clip(trigger.detail, 160) : null;
  const reason = typeof review.reason === "string" ? clip(review.reason, 240) : null;
  const rule = trigger?.type === "effective_grant" ? detail : null;
  return { rule, explanation: reason ?? (rule ? null : detail) };
}

function autoReviewNotice(
  request: AcpRequestPermissionParams,
  currentModeId: string | null,
  earlier: AutoReviewEscalation | undefined,
): string | undefined {
  const fromRequest = readAutoReviewEscalation(request._meta?.antigravity?.autoReview);
  const fromToolCall = readAutoReviewEscalation(request.toolCall._meta?.antigravity?.autoReview);
  if (fromRequest || fromToolCall || earlier) {
    const heading = "Antigravity Auto escalated this request for manual review.";
    const rule = fromRequest?.rule ?? fromToolCall?.rule ?? earlier?.rule;
    if (rule) return `${heading} The Antigravity permission rule ${rule} requires approval.`;
    const explanation = fromRequest?.explanation ?? fromToolCall?.explanation ?? earlier?.explanation;
    return explanation ? `${heading} ${explanation}` : heading;
  }
  if (currentModeId === "auto") {
    return "Antigravity requested manual review while Auto was active. Review the action before allowing it.";
  }
  return undefined;
}

/**
 * A permission ask as the rows a card offers, and which agy option each row selects.
 *
 * "No" is always offered. When agy listed no reject option it maps to `cancelled`, which agy
 * treats exactly as its own reject: a refusal must always be possible, and an ask nobody
 * answered must never read as approval. agy 1.5.28 offers no "always" option (answer 4); one a
 * later build adds is offered only when it is session-scoped.
 */
export function permissionRows(options: readonly AcpPermissionOption[]): {
  rows: PaneOption[];
  choices: Map<string, string | null>;
} {
  const rows: PaneOption[] = [];
  const choices = new Map<string, string | null>();
  const once = options.find((o) => o.kind === "allow_once");
  if (once) {
    rows.push({ number: rows.length + 1, label: ACCEPT_LABEL });
    choices.set(ACCEPT_LABEL, once.optionId);
  }
  const always = sessionAllowOption(options);
  if (always) {
    rows.push({ number: rows.length + 1, label: ACCEPT_ALWAYS_LABEL, detail: always.name });
    choices.set(ACCEPT_ALWAYS_LABEL, always.optionId);
  }
  const reject = options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always");
  rows.push({ number: rows.length + 1, label: DECLINE_LABEL });
  choices.set(DECLINE_LABEL, reject?.optionId ?? null);
  return { rows, choices };
}

/**
 * Whether agy's own auto review marked this call approved. The shape is documented, not
 * measured (spike answer 6): a bare `true`, or an object whose `approved` or `decision` says so.
 */
export function autoReviewApproved(call: Pick<AcpToolCall, "_meta">): boolean {
  const review = call._meta?.antigravity?.autoReview;
  if (review === true) return true;
  if (!review || typeof review !== "object") return false;
  if (review.approved === true) return true;
  return typeof review.decision === "string" && /^(?:allow|approve|accept)/i.test(review.decision);
}

/** Read one upload into an ACP image block, or refuse it by name rather than silently. */
async function imageBlock(path: string, mediaType: string | null): Promise<AcpContentBlock> {
  const type = mediaType ?? IMAGE_MEDIA_TYPES[extname(path).toLowerCase()] ?? null;
  if (!type || !type.startsWith("image/")) throw new Error(`agy cannot tell what kind of image ${path} is`);
  return { type: "image", data: (await readFile(path)).toString("base64"), mimeType: type };
}

/** A permission ask this session is holding open. */
interface PendingAsk {
  request: SessionRequest;
  id: RequestId;
  sessionId: string;
  choices: Map<string, string | null>;
}

/** The turn agy is running for us, from `session/prompt` to its response. */
interface ActiveTurn {
  sessionId: string;
  fingerprint: string | null;
  accepted: boolean;
  /** True only once agy positively accepted or answered this turn (not a pre-accept failure). */
  delivered: boolean;
  /** Set by `interrupt`: an ask still in transit for this turn is answered `cancelled`. */
  cancelling: boolean;
  accept(delivered?: boolean): void;
  billing: AgyBilling;
  /** The model selected when the prompt was sent, used to price its usage. */
  modelId: string | null;
  /** The start of the reply, where agy emits its quota warning (spike answer 15). */
  replyPrefix: string;
  /** agy's `messageId` of the newest reply chunk (`step-N`), the turn's ledger identity. */
  lastMessageId: string | null;
  /** Tool calls that asked permission this turn: a call that ran without asking was auto-approved. */
  asked: Set<string>;
  /** Titles of calls `auto` mode, or agy's own auto review, approved without an ask. */
  autoApproved: string[];
  /** The agent's reply text, collected only for a turn this driver reads itself (compaction). */
  chunks?: string[];
  /** Called once when the turn ends, after its `turn_done`. */
  done?: (response: AcpPromptResponse | null, failure: GeminiFailure | null) => void;
  /** Caller-provided boundary hooks for durable single-turn transcript attribution. */
  lifecycle?: SdkTurnLifecycle;
}

interface QueuedGeminiTurn {
  blocks: AcpContentBlock[];
  fingerprint: string | null;
  lifecycle?: SdkTurnLifecycle;
}

interface LaunchConfig {
  cwd: string;
  model: string | null;
  effort: ThinkingLevel | null;
  billing: AgyBilling;
  readLoginBilling?: () => Promise<AgyBilling>;
  defaultEffort: ThinkingLevel | null;
  /** Model ids selected in this conversation. ACP updates can omit the variant suffix. */
  selectedModels: Set<string>;
  permissionMode: PermissionMode | null;
  imagesAccepted: boolean;
  /**
   * Mission's server and a Resident's pinned set for the conversation this handle serves.
   * Every new conversation, including a fork, receives its own single-use tickets.
   */
  mcpServers: AcpMcpServer[];
  /** The secondary worktrees and the standing instructions every session of this launch carries. */
  launch: Pick<GeminiAcpLaunch, "additionalDirectories" | "sessionMeta">;
  /** Used in a new conversation's first turn when the process cannot append a system prompt. */
  standingInstructions: string;
  /** Mission's MCP server name, whose `autoAllowTools` run without an approval card. */
  missionServer: string | null;
  /** The operator-input tools and this launch's preapproved Mission tools. */
  autoAllowTools: ReadonlySet<string>;
  /** What this process's `initialize` advertised. */
  capabilities: { resume: boolean; close: boolean; fork: boolean };
}

/** What one process's `initialize` says this driver may use. */
function sessionCapabilities(init: AcpInitializeResponse): LaunchConfig["capabilities"] {
  const caps = init.agentCapabilities?.sessionCapabilities;
  const offered = (value: unknown): boolean => value === true || (!!value && typeof value === "object");
  return { resume: offered(caps?.resume), close: offered(caps?.close), fork: offered(caps?.fork) };
}

/** A successful write can change agy's active level even when it did not honor the request. */
class UnconfirmedEffortError extends Error {}
class UnconfirmedModeError extends Error {}

function modeConfigOption(reply: AcpConfigResponse | undefined) {
  return Array.isArray(reply?.configOptions) ? reply.configOptions.find(option => option?.id === "mode") : undefined;
}

/** The RPC succeeded but agy reports a different model. The previous selection is no longer safe. */
class ModelConflictError extends Error {}

/** Read the actual ACP selection, including defaults not encoded in a suffixed model id. */
function thoughtLevel(reply: AcpConfigResponse): ThinkingLevel | null {
  if (!Array.isArray(reply?.configOptions)) return null;
  const value = reply.configOptions.find(option => option?.id === "thought_level")?.currentValue;
  return capabilitiesFor("gemini").effort?.levels.find(level => level === value) ?? null;
}

function modelEffort(model: string | null): ThinkingLevel | null {
  return capabilitiesFor("gemini").effort?.levels.find(level => model?.endsWith(`-${level}`)) ?? null;
}

function modelFamily(model: string): string {
  const suffix = modelEffort(model);
  return suffix ? model.slice(0, -suffix.length - 1) : model;
}

function configuredModel(reply: AcpConfigResponse): string | undefined {
  if (!Array.isArray(reply?.configOptions)) return undefined;
  return reply.configOptions.find(option => option?.id === "model")?.currentValue;
}

function checkModelReply(reply: AcpConfigResponse, requested: string): string | undefined {
  const active = configuredModel(reply);
  if (active && active !== requested && active !== modelFamily(requested)) {
    throw new ModelConflictError(`agy reported ${active} while Mission Control expected ${requested}.`);
  }
  return active;
}

function supportsStandingAppend(init: AcpInitializeResponse): boolean {
  return init.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
}

/** One running `agy acp`, initialized and pumping. */
export interface GeminiProcess {
  client: AppServerClient;
  pumping: Promise<void>;
  init: AcpInitializeResponse;
  readLoginBilling?: () => Promise<AgyBilling>;
}

/** How a session starts a replacement process, and what each start registers. */
interface GeminiRestart {
  start(): Promise<GeminiProcess>;
  /** Mint a fresh set of the pinned MCP entries immediately before opening a conversation. */
  mcpServers(init: AcpInitializeResponse): AcpMcpServer[];
  /** A Resident's launcher credentials are consumed when its session starts. */
  everyNewSession: boolean;
}

/** The turn that asks agy for the summary a compacted session continues from. */
export function geminiCompactionPrompt(focus: string): string {
  return [
    "Mission Control is compacting this conversation. A new session will continue from your summary alone.",
    "Write that summary now: the goal, the decisions made and why, the current state of the work, the files, commands and identifiers that matter, open questions, and the next step.",
    focus.trim() ? `Focus: ${focus.trim()}` : "",
    "Reply with the summary only. Do not run any tool.",
  ].filter(Boolean).join("\n\n");
}

/** Turn one of a compacted session. */
export function geminiCompactedSeed(summary: string): string {
  return [
    "This session continues an earlier conversation that Mission Control compacted. Its summary:",
    summary.trim(),
    "Reply only that you have the context. The next message continues the work.",
  ].join("\n\n");
}

interface GeminiModeState {
  current: string | null;
  confirmed: string | null;
  targets: Set<string>;
  unconfirmedTargets: Set<string>;
}

/**
 * One embedded Gemini session: one `agy acp` process, one ACP session at a time.
 *
 * Everything the supervisor can do to it is a method on `SdkSessionHandle`; everything it
 * learns arrives on `events`.
 */
class GeminiSdkSession implements SdkSessionHandle {
  acceptedPromptFingerprint: string | null = null;
  /** The channel the standing instructions actually took, when the launch carried any. */
  standingInstructionsMechanism?: StandingInstructionsMechanism;
  private readonly out = new EventStream();
  private readonly pending = new Map<string, PendingAsk>();
  /** Turns accepted while another was running, oldest first. Each owes one `turn_done`. */
  private readonly queue: QueuedGeminiTurn[] = [];
  /** Per ACP session, bounded LRU FIFO dispatch count and initial transcript baseline per prompt fingerprint. */
  private static readonly MAX_DISPATCHED_FINGERPRINTS_PER_SESSION = 512;
  private readonly dispatchedBySession = new Map<
    string,
    Map<string, { count: number; firstOffset: number | null; firstFileId: string | null }>
  >();
  private readonly tools = new Map<string, {
    title: string;
    kind: AcpToolKind | undefined;
    autoApproved: boolean;
    startedInAuto: boolean;
    escalation?: AutoReviewEscalation;
  }>();
  /** ACP sessions this process abandoned to a clear. Their late frames belong to nobody. */
  private readonly retired = new Set<string>();
  private sessionId: string | null = null;
  private turn: ActiveTurn | null = null;
  /** True while `session/load` replays history, which is not work. */
  private loading = false;
  private pendingStandingInstructions = "";
  private clearing = false;
  private stopped = false;
  private modelId: string | null = null;
  /** One control owns delivery through selection, persistence and any rollback. */
  private controlActive = false;
  private recoveryError: Error | null = null;
  private modelOptions: ((reply: AcpConfigResponse) => void) | null = null;
  private requiresModeResponse = false;
  /** Prior writes can still produce notifications without a matching request id. */
  private modeWrites: GeminiModeState = {
    current: null,
    targets: new Set(),
    unconfirmedTargets: new Set(),
    confirmed: null,
  };
  private onModeReport: ((modeId: string) => void) | null = null;
  private boundSessionId: string | null = null;
  private boundModeState: GeminiModeState | null = null;
  private activity: string | null = null;
  /** A launch-time explanation, shown the first time the card settles. */
  private notice: string | null = null;
  private published: { state: "working" | "idle"; activity: string | null } | null = null;
  private readonly compaction = new CompactionCompletion();
  private compacting = false;
  /** A replacement process started but not yet swapped in, so a stop can close it too. */
  private incoming: GeminiProcess | null = null;
  /**
   * The process a pending swap replaces, while the candidate is being configured and seeded. Kept
   * open, and closed by `stop`, until the swap commits; restored only if it fails before a stop.
   */
  private provisional: { client: AppServerClient; pumping: Promise<void> } | null = null;

  constructor(
    private client: AppServerClient,
    private pumping: Promise<void>,
    private config: LaunchConfig,
    private init: AcpInitializeResponse,
    private readonly restart: GeminiRestart | null = null,
  ) {}

  /** Whether frames from this client are this session's. A replaced process's are nobody's. */
  serves(client: AppServerClient): boolean {
    return client === this.client;
  }

  get events(): AsyncIterable<SdkEvent> {
    return this.out;
  }

  get runtimeClosed(): Promise<void> | undefined {
    return this.client.runtimeClosed;
  }

  get recoveryProcessId(): number | null {
    return this.client.pid;
  }

  // ---- startup, called only by `launch` ------------------------------------------------

  /** The parameters every session this launch opens carries. */
  private sessionParams(mcpServers = this.config.mcpServers, init = this.init): ReturnType<typeof agySessionParams> {
    const launch = this.config.launch;
    return agySessionParams(
      supportsStandingAppend(init) ? launch : { ...launch, sessionMeta: undefined },
      this.config.cwd,
      mcpServers,
    );
  }

  private standingInstructionsForNextTurn(): string {
    return supportsStandingAppend(this.init) ? "" : this.config.standingInstructions;
  }

  async open(resume: string | null): Promise<void> {
    if (resume) {
      // `session/resume` where agy offers it: it reopens WITHOUT replaying the history (spike
      // answer 10). `session/load` otherwise, bound BEFORE the call so the history it replays
      // is recognised as ours and ignored.
      const method = this.config.capabilities.resume ? ACP_METHODS.sessionResume : ACP_METHODS.sessionLoad;
      this.sessionId = resume;
      this.loading = method === ACP_METHODS.sessionLoad;
      let loaded: AcpLoadSessionResponse;
      try {
        loaded = await this.client.request<AcpLoadSessionResponse>(method, { sessionId: resume, ...this.sessionParams() });
      } catch (err) {
        throw geminiLaunchError(`reopen conversation ${resume}`, err);
      } finally {
        this.loading = false;
      }
      // agy reopens on the account's default model, not the session's: select it again.
      await this.configure(loaded);
      return;
    }
    let created: AcpNewSessionResponse;
    try {
      created = await this.client.request<AcpNewSessionResponse>(ACP_METHODS.sessionNew, this.sessionParams());
    } catch (err) {
      throw geminiLaunchError("start a session", err);
    }
    if (!created || typeof created.sessionId !== "string" || !created.sessionId) {
      throw new Error("agy started a session without naming it");
    }
    this.sessionId = created.sessionId;
    await this.configure(created);
  }

  /** agy answers set_model with {} and sends the selected options in a separate update.
   * Listen before sending because either frame can arrive first. */
  private async selectModel(model: string): Promise<ThinkingLevel | null> {
    const sessionId = this.requireSession();
    const suffix = modelEffort(model);
    const base = modelFamily(model);
    // A notification can outlive its request. Neither a reused id nor a shared
    // family id identifies which selection produced it.
    const repeated = this.config.selectedModels.has(model);
    const ambiguous = [...this.config.selectedModels].some(id => modelFamily(id) === base);
    const options = new Promise<ThinkingLevel>((resolve) => {
      this.modelOptions = (reply) => {
        const level = thoughtLevel(reply);
        if (!level) return;
        const selected = configuredModel(reply);
        if (selected === base ? !ambiguous : selected === model && !repeated) resolve(level);
      };
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      const reply = await this.client.request<AcpConfigResponse>(ACP_METHODS.sessionSetModel, { sessionId, modelId: model });
      this.config.selectedModels.add(model);
      checkModelReply(reply, model);
      // An explicit override gets its own confirmation immediately after selection.
      if (this.config.effort) return suffix;
      const reported = thoughtLevel(reply);
      if (reported) return reported;
      if (!suffix && ambiguous) {
        // agy 1.5.30 echoes the active options in the response to setting the
        // same base model. Only do this for a suffixless id, so the write
        // cannot drop a requested variant. The RPC id ties it to this switch.
        const confirmed = await this.client.request<AcpConfigResponse>(ACP_METHODS.sessionSetConfigOption, {
          sessionId, configId: "model", value: model,
        }).catch(() => null);
        // set_model already succeeded. If confirmation is unavailable, leave
        // the effort unchecked instead of trusting a delayed notification.
        return confirmed && checkModelReply(confirmed, model) ? thoughtLevel(confirmed) : null;
      }
      const fallback = new Promise<ThinkingLevel | null>((resolve) => {
        // Even reselecting the same model resets its effort. Only the selected
        // variant's default is usable when no post-selection update arrives.
        timer = setTimeout(() => resolve(suffix), MODEL_OPTIONS_TIMEOUT_MS);
      });
      return await Promise.race([options, fallback]);
    } finally {
      clearTimeout(timer);
      this.modelOptions = null;
    }
  }

  /** Model selection resets thought_level, including after resume. Set the override last. */
  private async configure(opened: AcpLoadSessionResponse): Promise<void> {
    const modes = opened?.modes ?? null;
    const modeOption = modeConfigOption(opened);
    // Seed the new conversation before the model and billing work can yield to live updates.
    this.requiresModeResponse = modeOption !== undefined;
    this.modeWrites = {
      current: modeOption?.currentValue || modes?.currentModeId || null,
      targets: new Set(),
      unconfirmedTargets: new Set(),
      confirmed: null,
    };
    const rawCurrentModel = opened?.models?.currentModelId ?? null;
    const currentModel = configuredModel(opened)
      ?? (rawCurrentModel ? modelFamily(rawCurrentModel) : null);
    let defaultEffort: ThinkingLevel | null;
    this.config = { ...this.config, selectedModels: new Set() };
    if (this.config.model) {
      try {
        defaultEffort = await this.selectModel(this.config.model);
      } catch (err) {
        // Rejected rather than degraded: a card that says one model while another answers is
        // the outcome `SdkSpec.launch` forbids.
        throw geminiLaunchError(`select the model ${this.config.model}`, err);
      }
      this.modelId = this.config.model;
    } else {
      defaultEffort = thoughtLevel(opened) ?? modelEffort(rawCurrentModel);
      this.modelId = currentModel || null;
      if (currentModel) this.config.selectedModels.add(currentModel);
    }
    if (this.config.effort) await this.applyEffort(this.config.effort, this.modelId);
    this.config = {
      ...this.config,
      billing: await agyBilling(opened?._meta?.antigravity?.tier, this.config.readLoginBilling),
      defaultEffort,
    };
    await this.applyMode(this.config.permissionMode, modes);
  }

  /**
   * Put the session in the requested approval mode - or explain, on the card, why not.
   *
   * A refusal that leaves the session MORE restrictive than asked continues in agy's mode and
   * says so - every tool agy would have auto-approved is then asked in the Attention Inbox
   * instead, which is the direction no operator is surprised by. A refusal that would leave it
   * LESS restrictive (plan mode unavailable, so it would run in default) rejects the launch,
   * because a read-only session that can write is not a degradation.
   */
  private async applyMode(requested: PermissionMode | null, modes: AcpSessionModes | null): Promise<void> {
    const target = geminiAcpMode(requested);
    if (!target || this.currentModeId === target) return;
    const available = modes?.availableModes?.map((m) => m.id) ?? null;
    let refusal: string | null = null;
    if (available && !available.includes(target)) {
      refusal = "this agy does not offer that mode here";
    } else {
      try {
        const confirmed = await this.selectMode(target);
        if (confirmed === target && this.currentModeId === target) return;
        refusal = "agy reported a different active mode";
      } catch (err) {
        refusal = classifyGeminiFailure(err).message;
      }
    }
    const current = this.currentModeId;
    const wanted = MODE_LABELS[target] ?? target;
    if (current && Object.hasOwn(MODE_PERMISSIVENESS, current) && MODE_PERMISSIVENESS[current]! <= MODE_PERMISSIVENESS[target]!) {
      this.notice = clip(`agy kept ${MODE_LABELS[current] ?? current} approvals instead of ${wanted}: ${refusal}`, 300);
      console.warn(`[sdk] gemini ${this.notice}`);
      return;
    }
    throw new Error(`agy could not switch this session to ${wanted} approvals: ${refusal}`);
  }

  private async selectMode(target: string): Promise<string | null> {
    const sessionId = this.requireSession();
    if (this.onModeReport) throw new Error("An Antigravity mode change is already in progress.");
    const writes = this.modeWrites;
    const previouslyWritten = writes.targets.has(target);
    if (!this.requiresModeResponse && this.currentModeId === target &&
        (!previouslyWritten || this.modeWrites.confirmed === target)) return target;
    // Even a confirmed legacy write can leave a duplicate notification in flight.
    const requiresModeResponse = this.requiresModeResponse || previouslyWritten;
    const modeBeforeWrite = this.currentModeId ?? writes.confirmed;
    let acknowledged = false;
    let sawReport = false;
    const confirmLegacyMode = () => {
      writes.targets.add(target);
      writes.confirmed = target;
    };
    const onLateResult = (reply: AcpConfigResponse) => {
      if (this.stopped || this.retired.has(sessionId)) return;
      const lastMode = writes.current ?? writes.confirmed;
      const reportedMode = modeConfigOption(reply)?.currentValue;
      if (lastMode === null || lastMode === reportedMode) return;
      // The expired write may have taken effect after a later selection. Its reply
      // cannot confirm a selection, and echoes of either mode cannot settle the conflict.
      writes.targets.add(lastMode);
      writes.targets.add(target);
      if (typeof reportedMode === "string" && Object.hasOwn(MODE_LABELS, reportedMode)) {
        writes.targets.add(reportedMode);
      }
      this.observeMode(null, { conversation: writes });
    };
    // Mode notifications carry no RPC id. A different mode can be an earlier switch's
    // delayed report, so wait for the requested mode or use the latest report at the deadline.
    const reported = new Promise<void>(resolve => {
      this.onModeReport = modeId => {
        sawReport = true;
        if (acknowledged && modeId === target) {
          confirmLegacyMode();
          resolve();
        }
      };
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      if (requiresModeResponse) {
        // The mode config option reports the effective selection in this request's reply.
        // While the new write is pending, reports from any unresolved write can be echoes.
        for (const pending of writes.unconfirmedTargets) writes.targets.add(pending);
        writes.unconfirmedTargets.clear();
        let confirmed: string | null = null;
        await this.client.request<AcpConfigResponse>(ACP_METHODS.sessionSetConfigOption, {
          sessionId, configId: "mode", value: target,
        }, {
          timeoutMs: MODE_REQUEST_TIMEOUT_MS,
          onLateResult,
          onResult: reply => {
            const modeId = modeConfigOption(reply)?.currentValue;
            if (typeof modeId !== "string" || !modeId) {
              throw new UnconfirmedModeError("Antigravity did not confirm the active mode in its response.");
            }
            writes.targets.add(target);
            // agy can also notify the effective mode returned by a conflicting reply.
            if (Object.hasOwn(MODE_LABELS, modeId)) writes.targets.add(modeId);
            confirmed = modeId;
            this.observeMode(modeId);
            writes.confirmed = modeId;
          },
        });
        return confirmed;
      }
      await this.client.request(ACP_METHODS.sessionSetMode, { sessionId, modeId: target }, {
        timeoutMs: MODE_REQUEST_TIMEOUT_MS,
        onLateResult,
      });
      acknowledged = true;
      if (sawReport && this.currentModeId === target) {
        confirmLegacyMode();
        return target;
      }
      const deadline = new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => {
          this.requiresModeResponse = true;
          this.modeWrites.unconfirmedTargets.add(target);
          if (sawReport) {
            resolve();
            return;
          }
          reject(new UnconfirmedModeError("Antigravity did not report the active mode after the change."));
        }, MODE_REPORT_TIMEOUT_MS);
      });
      await Promise.race([reported, deadline]);
      return this.currentModeId;
    } catch (err) {
      if (requiresModeResponse && err instanceof AppServerError && err.code === -32601) {
        // A legacy peer cannot correlate a late mode notification with this write.
        throw new UnconfirmedModeError(
          `Antigravity does not support confirming this mode change. Start a new Gemini session in the mode you need. To update Antigravity first, run ${AGY_UPDATE_COMMAND}.`,
          { cause: err },
        );
      }
      // An explicit ACP refusal leaves the last observation valid. An unanswered
      // or unconfirmed write may have changed the mode without reporting the result.
      if (!(err instanceof AppServerError)) {
        this.requiresModeResponse = true;
        this.modeWrites.unconfirmedTargets.add(target);
        // An echo of the pre-write mode cannot tell us whether config changed it.
        if (requiresModeResponse && modeBeforeWrite !== null && Object.hasOwn(MODE_LABELS, modeBeforeWrite)) {
          this.modeWrites.targets.add(modeBeforeWrite);
        }
        if (!sawReport || (requiresModeResponse && this.currentModeId === modeBeforeWrite)) {
          this.observeMode(null);
        }
      }
      if (err instanceof AppServerRequestTimeoutError) {
        throw new UnconfirmedModeError("Antigravity did not acknowledge the mode change.", { cause: err });
      }
      throw err;
    } finally {
      clearTimeout(timer);
      this.onModeReport = null;
    }
  }

  private get currentModeId(): string | null {
    return this.modeWrites.current;
  }

  private observeMode(modeId: string | null, options?: {
    preserveConfirmation?: true;
    conversation?: GeminiModeState;
  }): void {
    const writes = options?.conversation ?? this.modeWrites;
    if (!options?.preserveConfirmation && modeId !== writes.confirmed) writes.confirmed = null;
    if (modeId === writes.current) return;
    writes.current = modeId;
    if (writes === this.modeWrites && this.boundSessionId === this.sessionId) this.publishMode();
  }

  getEffectivePermissionMode = (): PermissionMode | null => {
    return this.config.permissionMode === "bypassPermissions"
      ? "bypassPermissions"
      : permissionModeFromAcp((this.boundModeState ?? this.modeWrites).current) ?? null;
  };

  private publishMode(): void {
    this.out.emit({ kind: "permission_mode", mode: this.getEffectivePermissionMode() });
  }

  /** Tell the daemon which agy conversation this card is. */
  bind(cleared = false): void {
    const sessionId = this.requireSession();
    this.boundSessionId = sessionId;
    this.boundModeState = this.modeWrites;
    this.recoveryError = null;
    const transcript = agyTranscriptPath(sessionId);
    const permissionMode = geminiAcpMode(this.config.permissionMode)
      ? permissionModeFromAcp(this.currentModeId)
      : undefined;
    this.out.emit({
      kind: "bound",
      agentSessionId: sessionId,
      ...(permissionMode && { permissionMode }),
      // agy writes the transcript at a path its conversation id decides (`transcript.ts`), but a
      // new session has none until its first turn - so this is the file when it already exists
      // (a resume) and null otherwise, where `geminiTranscript.locate` finds it by the same id.
      transcriptPath: existsSync(transcript) ? transcript : null,
      modelId: this.modelId,
      effort: this.config.effort ?? this.config.defaultEffort,
      pid: this.client.pid,
      ...(cleared ? { cleared: true as const } : {}),
    });
    this.publishMode();
    this.publish(this.turn ? "working" : "idle");
  }

  /** Turn one, awaited to its acceptance so a refused intent fails the launch. */
  async seed(prompt: string): Promise<void> {
    const fingerprint = injectionFingerprint(prompt);
    await this.startTurn([{ type: "text", text: prompt }], false, undefined, undefined, fingerprint);
    this.acceptedPromptFingerprint = fingerprint;
  }

  // ---- delivery ------------------------------------------------------------------------

  /**
   * Deliver a turn, and say what agy will do with it.
   *
   * `queued` rather than `steered` while a turn is running, and the difference is the
   * supervisor's to act on: a queued turn keeps its completion reservation, because it will
   * end in a `turn_done` of its own. Sending it on to agy instead would cut into the running
   * turn: ACP has one prompt in flight per session.
   */
  async send(turn: SdkTurn): Promise<SdkSendDisposition> {
    this.requireSession();
    const blocks = await this.blocks(turn);
    this.requireSession();
    const fingerprint = turn.text ? injectionFingerprint(turn.text) : null;
    if (this.busyForTurn()) {
      this.queue.push({ blocks, fingerprint, lifecycle: turn.turnLifecycle });
      return "queued";
    }
    await this.startTurn(blocks, false, undefined, turn.turnLifecycle, fingerprint);
    return "started";
  }

  /** Start a turn only while agy is positively idle, and deliver nothing otherwise. */
  async sendIfIdle(turn: SdkTurn): Promise<"started" | null> {
    this.requireSession();
    if (this.busyForTurn()) return null;
    const blocks = await this.blocks(turn);
    if (this.busyForTurn()) return null;
    const fingerprint = turn.text ? injectionFingerprint(turn.text) : null;
    await this.startTurn(blocks, false, undefined, turn.turnLifecycle, fingerprint);
    return "started";
  }

  /** A failed rollback needs a new selection before we can accept any more work. */
  private busyForTurn(): boolean {
    if (this.recoveryError) throw this.recoveryError;
    return this.controlActive || this.turn !== null || this.clearing || this.compacting || this.queue.length > 0;
  }

  private async blocks(turn: SdkTurn): Promise<AcpContentBlock[]> {
    const images = turn.images ?? [];
    if (images.length && !this.config.imagesAccepted) {
      throw new Error("this agy does not accept images in a prompt");
    }
    const encoded = await Promise.all(images.map((image) => imageBlock(image.path, image.mediaType)));
    // Text last, as the composer sends a pasted image followed by the sentence about it.
    return [...encoded, { type: "text", text: turn.text }];
  }

  /**
   * Hand a prompt to agy, resolving when it has visibly ACCEPTED it.
   *
   * A direct turn that fails before agy shows any sign of working on it REJECTS: nothing
   * ran, and the supervisor retires its reservation on the rejection, so no `turn_done` is owed.
   * The one exception is capacity - agy's own retries are spent and the work is
   * unfinished - which resolves and then reports a capacity `turn_done`, so the supervisor's
   * retry backstop takes it from there. A QUEUED turn was already acknowledged as `queued`, so
   * every way it can end is a `turn_done`.
   */
  private startTurn(
    blocks: AcpContentBlock[],
    queued: boolean,
    read?: Pick<ActiveTurn, "chunks" | "done">,
    lifecycle?: SdkTurnLifecycle,
    fingerprint: string | null = null,
  ): Promise<void> {
    const sessionId = this.requireSession();
    let resolveAccepted!: () => void;
    let rejectAccepted!: (err: Error) => void;
    const accepted = new Promise<void>((resolve, reject) => {
      resolveAccepted = resolve;
      rejectAccepted = reject;
    });
    const standing = this.pendingStandingInstructions;
    const prompt: AcpContentBlock[] = standing ? [{ type: "text", text: standing }, ...blocks] : blocks;
    const sessionCounts = this.dispatchedBySession.get(sessionId)
      ?? new Map<string, { count: number; firstOffset: number | null; firstFileId: string | null }>();
    if (!this.dispatchedBySession.has(sessionId)) this.dispatchedBySession.set(sessionId, sessionCounts);
    const existing = fingerprint ? sessionCounts.get(fingerprint) : undefined;
    let priorSameFingerprint = 0;
    let priorStartOffset: number | null = null;
    let priorStartFileId: string | null = null;
    if (fingerprint) {
      if (existing) {
        priorSameFingerprint = existing.count;
        priorStartOffset = existing.firstOffset;
        priorStartFileId = existing.firstFileId;
      } else {
        const transcript = agyTranscriptPath(sessionId);
        const snap = transcriptSnapshot(transcript);
        priorStartOffset = snap ? snap.size : (existsSync(transcript) ? null : 0);
        priorStartFileId = snap?.fileId ?? null;
      }
    }
    const decrementCount = (): void => {
      if (!counted || !fingerprint) return;
      counted = false;
      const entry = sessionCounts.get(fingerprint);
      if (!entry) return;
      if (entry.count > 1) entry.count -= 1;
      else sessionCounts.delete(fingerprint);
    };
    let counted = false;
    const active: ActiveTurn = {
      sessionId,
      fingerprint,
      accepted: false,
      delivered: false,
      cancelling: false,
      modelId: this.modelId,
      billing: this.config.billing,
      replyPrefix: "",
      lastMessageId: null,
      asked: new Set(),
      autoApproved: [],
      ...read,
      lifecycle,
      accept: (delivered = true) => {
        if (active.accepted) return;
        if (standing && delivered && this.sessionId === sessionId) this.pendingStandingInstructions = "";
        active.accepted = true;
        active.delivered = delivered;
        if (!delivered) decrementCount();
        if (delivered) {
          try {
            lifecycle?.onSettled?.("accepted", true);
          } catch (err) {
            console.error(
              `[gemini-sdk] turn attribution callback failed (phase=accepted, session=${sessionId}):`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
        resolveAccepted();
      },
    };
    this.turn = active;
    this.activity = null;
    this.publish("working");
    if (fingerprint) {
      if (existing) {
        existing.count += 1;
        sessionCounts.delete(fingerprint);
        sessionCounts.set(fingerprint, existing);
      } else {
        sessionCounts.set(fingerprint, { count: 1, firstOffset: priorStartOffset, firstFileId: priorStartFileId });
      }
      if (sessionCounts.size > GeminiSdkSession.MAX_DISPATCHED_FINGERPRINTS_PER_SESSION) {
        const pinned = new Set<string>([fingerprint]);
        for (const queuedTurn of this.queue) {
          if (queuedTurn.fingerprint) pinned.add(queuedTurn.fingerprint);
        }
        for (const key of sessionCounts.keys()) {
          if (sessionCounts.size <= GeminiSdkSession.MAX_DISPATCHED_FINGERPRINTS_PER_SESSION) break;
          if (pinned.has(key)) continue;
          sessionCounts.delete(key);
        }
      }
      counted = true;
    }
    try {
      lifecycle?.beforeStart?.({ priorSameFingerprint, priorStartOffset, priorStartFileId });
    } catch (err) {
      console.error(
        `[gemini-sdk] turn attribution callback failed (phase=beforeStart, session=${sessionId}):`,
        err instanceof Error ? err.message : String(err),
      );
    }
    this.client
      .request<AcpPromptResponse>(ACP_METHODS.sessionPrompt, { sessionId, prompt })
      .then(
        (response) => {
          active.accept();
          this.finishTurn(active, response, null);
        },
        (err: unknown) => {
          const failure = classifyGeminiFailure(err);
          // A request refused as too long ends as a turn, so its plain explanation reaches the
          // card and the inbox on every refusal, rather than only failing the one send.
          const overflow = isPromptOverflow(failure.message);
          if (!active.accepted && !queued && failure.kind !== "capacity" && !overflow && this.turn === active) {
            decrementCount();
            this.turn = null;
            rejectAccepted(new Error(failureSentence(failure), { cause: err }));
            // A message sent while this one was still unaccepted was acknowledged as `queued`;
            // it runs now, or the session settles idle.
            this.drain();
            return;
          }
          active.accept(false);
          this.finishTurn(active, null, failure);
        },
      );
    return accepted;
  }

  /** Close out a turn exactly once, then start whatever was queued behind it. */
  private finishTurn(active: ActiveTurn, response: AcpPromptResponse | null, reported: GeminiFailure | null): void {
    if (this.turn !== active) return;
    let failure = reported;
    this.turn = null;
    this.tools.clear();
    // An ask can only outlive its turn if agy abandoned it; never leave it on a card.
    this.cancelPending(active.sessionId);
    // The turn's ledger identity: agy's own step id for the reply, which no other turn of this
    // conversation shares, or a fresh one when the turn streamed no reply.
    const turnId = `${active.sessionId}:${active.lastMessageId ?? randomUUID()}`;
    const usage = response ? usageFrom(response, active.modelId, turnId, active.billing) : null;
    if (!failure && response && isAgyQuotaRefusal(active.replyPrefix)) {
      failure = { kind: "quota", message: redactGeminiDetail(active.replyPrefix), code: null };
    }
    // A maintenance turn this driver reads itself (`done`) reports its failure to its own caller:
    // a capacity failure here must not arm the supervisor's ordinary continuation as well.
    const capacity = failure?.kind === "capacity" && !active.done;
    const overflow = failure && failure.kind !== "capacity" && !active.done
      && isPromptOverflow(failure.message)
      ? { kind: "context_overflow" as const, message: turnOverflowMessage({ fit: null, figures: providerOverflowFigures(failure.message), model: active.modelId }) }
      : null;
    // Any other failure of an ordinary turn still ends it unsuccessfully (`failed`).
    const failed = failure && !capacity && !overflow && !active.done ? clip(failureSentence(failure), 300) : null;
    this.out.emit({
      kind: "turn_done",
      usage,
      ...(capacity && failure ? { failure: { kind: "capacity" as const, message: failure.message } } : {}),
      ...(overflow ? { failure: overflow } : {}),
      ...(failed ? { failure: { kind: "failed" as const, message: failed } } : {}),
    });
    const notice = this.notice;
    this.notice = null;
    if (notice) this.out.emit({ kind: "permission_mode_fallback", message: notice });
    if (overflow) this.activity = null;
    else if (failure && failure.kind !== "capacity") this.activity = clip(failureSentence(failure), 300);
    else {
      this.activity = (response ? stopNote(response.stopReason) : null)
        ?? autoApprovedNote(active.autoApproved)
        ?? notice;
    }
    active.done?.(response, failure);
    try {
      active.lifecycle?.onSettled?.("finished", active.delivered);
    } catch (err) {
      console.error(
        `[gemini-sdk] turn attribution callback failed (phase=finished, session=${active.sessionId}):`,
        err instanceof Error ? err.message : String(err),
      );
    }
    this.drain();
  }

  /** Run one turn this driver reads itself, to its end. Rejects only when it never started. */
  private runTurn(text: string): Promise<{ response: AcpPromptResponse | null; failure: GeminiFailure | null; text: string }> {
    return new Promise((resolve, reject) => {
      const chunks: string[] = [];
      this.startTurn([{ type: "text", text }], false, {
        chunks,
        done: (response, failure) => resolve({ response, failure, text: chunks.join("") }),
      }).catch(reject);
    });
  }

  /** Start the next queued turn, or settle idle when there is none. */
  private drain(): void {
    // `ended` as well as `stopped`: when the stream fails, the running turn's rejection settles
    // BEFORE `pump` marks the driver stopped, and a queued message started then would fail at
    // once and be reported finished though agy never received it. It leaves with the
    // session's `exited` instead.
    if (this.turn || this.clearing || this.compacting || this.stopped || this.client.ended || this.recoveryError || this.controlActive) return;
    const next = this.queue.shift();
    if (!next) {
      this.publish("idle");
      return;
    }
    // Acknowledged as `queued` already; its end is reported as a `turn_done` either way.
    void this.startTurn(next.blocks, true, undefined, next.lifecycle, next.fingerprint).catch(() => {});
  }

  // ---- controls ------------------------------------------------------------------------

  /**
   * Cancel the running turn. ACP's `session/cancel` is a notification; agy answers the
   * outstanding `session/prompt` with `stopReason: "cancelled"`, which ends the turn through
   * the ordinary path. Every open permission ask is answered `cancelled` first, as ACP
   * requires of a client that cancels. Turns queued behind it are kept - they were accepted.
   */
  async interrupt(): Promise<void> {
    if (this.stopped || !this.turn) return;
    const sessionId = this.turn.sessionId;
    // An ask agy wrote before it read the cancel is still on its way here; it belongs
    // to a turn the operator just stopped, so it is answered `cancelled` rather than shown.
    this.turn.cancelling = true;
    this.cancelPending(sessionId);
    this.client.notify(ACP_METHODS.sessionCancel, { sessionId });
  }

  setPermissionMode = async (mode: PermissionMode): Promise<"reported"> => {
    // agy skips permissions only from launch (`--dangerously-skip-permissions`), for the whole
    // process: a running session can neither enter that mode nor leave it.
    if (mode === "bypassPermissions" || this.config.permissionMode === "bypassPermissions") {
      throw new Error("agy skips permission prompts only from launch. Start a new session in the mode you want");
    }
    const target = geminiAcpMode(mode);
    if (!target) throw new Error(`agy has no approval mode for "${mode}"`);
    let confirmed: string | null;
    try {
      confirmed = await this.selectMode(target);
    } catch (err) {
      if (err instanceof UnconfirmedModeError) throw err;
      // Live changes never degrade: the operator is looking at the chip they just changed.
      throw new Error(`agy refused ${MODE_LABELS[target] ?? target} approvals: ${classifyGeminiFailure(err).message}`, { cause: err });
    }
    const current = confirmed === target ? this.currentModeId : confirmed;
    if (current !== target) {
      const observed = current ? MODE_LABELS[current] ?? current : "an unknown mode";
      throw new Error(`Antigravity reported ${observed} instead of ${MODE_LABELS[target] ?? target}.`);
    }
    this.config = { ...this.config, permissionMode: mode };
    this.notice = null;
    return "reported";
  };

  private beginControlChange(): Disposable {
    if (this.controlActive) throw new Error("A model or effort change is already in progress.");
    this.controlActive = true;
    return { [Symbol.dispose]: () => {
      this.controlActive = false;
      this.drain();
    } };
  }

  private async applyEffort(level: ThinkingLevel, model: string | null): Promise<void> {
    const sessionId = this.requireSession();
    let reply: AcpConfigResponse;
    try {
      reply = await this.client.request<AcpConfigResponse>(ACP_METHODS.sessionSetConfigOption, {
        sessionId, configId: "thought_level", value: level,
      });
    } catch (err) {
      throw new Error(`agy could not set ${level} effort: ${classifyGeminiFailure(err).message}`, { cause: err });
    }
    if (model) checkModelReply(reply, model);
    if (thoughtLevel(reply) !== level) throw new UnconfirmedEffortError(`agy did not confirm ${level} effort for this model`);
  }

  setEffort = async (effort: ThinkingLevel): Promise<void> => {
    if (this.recoveryError) throw this.recoveryError;
    using _control = this.beginControlChange();
    try {
      await this.applyEffort(effort, this.modelId);
      this.config = { ...this.config, effort };
    } catch (err) {
      if (err instanceof ModelConflictError) await this.restoreModel(err);
      if (!(err instanceof UnconfirmedEffortError)) throw err;
      // A clamped write may have changed the live session. Confirm the previous
      // level before any queued prompt can use it, just as on a model rollback.
      const previous = this.config.effort ?? this.config.defaultEffort;
      try {
        if (!previous) throw err;
        await this.applyEffort(previous, this.modelId);
      } catch (cause) {
        this.recoveryError = new Error(
          `${err.message} and could not restore the previous effort. Select a model again to continue.`,
          { cause },
        );
        throw this.recoveryError;
      }
      throw err;
    }
  };

  readonly setModel = null;

  async withModelChange<T>(change: (select: SdkModelSelector) => Promise<T>): Promise<T> {
    using _control = this.beginControlChange();
    let open = true;
    let selecting = false;
    let latest: Promise<SdkModelSelection> | undefined;
    const select: SdkModelSelector = model => {
      if (!open) return Promise.reject(new Error("This model change has already finished."));
      if (selecting) return Promise.reject(new Error("A model selection is already in progress."));
      selecting = true;
      latest = this.changeModel(model);
      // Allow a retry when the write settles, but only a retry can replace its result.
      const settled = () => { selecting = false; };
      void latest.then(settled, settled);
      return latest;
    };
    try {
      const result = await change(select);
      open = false;
      if (latest) await latest;
      return result;
    } finally {
      // A callback may throw before awaiting selection. Stop admitting new
      // requests, but keep the queue held until selection and any rollback finish.
      open = false;
      if (selecting) await latest?.catch(() => {});
    }
  }

  private async changeModel(model: string): Promise<SdkModelSelection> {
    if (this.config.effort && !capabilitiesFor("gemini").effort?.levelsFor(model).includes(this.config.effort)) {
      throw new Error(`Choose a lower effort before switching models. ${model} does not offer ${this.config.effort}.`);
    }
    let selected = false;
    try {
      const defaultEffort = await this.selectModel(model);
      selected = true;
      if (this.config.effort) await this.applyEffort(this.config.effort, model);
      this.config = { ...this.config, model, defaultEffort };
      this.modelId = model;
      this.recoveryError = null;
      return { modelId: model, effort: this.config.effort ?? defaultEffort };
    } catch (err) {
      if (!selected && !(err instanceof ModelConflictError)) {
        throw new Error(`agy could not select ${model}: ${classifyGeminiFailure(err).message}`, { cause: err });
      }
      return this.restoreModel(err);
    }
  }

  private async restoreModel(err: unknown): Promise<never> {
    try {
      if (!this.modelId) throw err;
      const restored = await this.selectModel(this.modelId);
      const previousEffort = this.config.effort ?? this.config.defaultEffort;
      if (previousEffort && (this.config.effort || previousEffort !== restored)) {
        await this.applyEffort(previousEffort, this.modelId);
      }
      this.recoveryError = null;
    } catch (cause) {
      this.recoveryError = new Error(
        "agy could not restore the previous model and effort. Select a model again to continue.",
        { cause },
      );
      throw this.recoveryError;
    }
    if (err instanceof ModelConflictError) {
      throw new Error(`${err.message} The previous model was restored.`, { cause: err });
    }
    throw err;
  }

  /**
   * Clear the conversation: a NEW ACP session on the same process, and a new identity for it.
   *
   * The consequence `/clear` has in a terminal - a new session id and a new chat file - reaching
   * the dashboard through the same door: `bound` re-fires with `cleared`, and the registry moves
   * the note, queue, goal and work episode onto the new key. The running turn is cancelled first
   * so it stops spending tokens on a conversation nobody can see; its own `turn_done` still
   * arrives, and turns queued behind it run in the new conversation.
   */
  clearContext = async (): Promise<void> => {
    const retiring = this.requireSession();
    this.clearing = true;
    if (this.restart?.everyNewSession) {
      // A pinned set's credentials served the session being cleared; a new one needs a process.
      try {
        await this.interrupt();
        await this.replaceProcess(null, () => false);
        this.bind(true);
      } finally {
        this.clearing = false;
        // As below: whether or not the clear took, messages queued behind it were acknowledged.
        this.drain();
      }
      return;
    }
    try {
      await this.interrupt();
      let created: AcpNewSessionResponse;
      try {
        created = await this.client.request<AcpNewSessionResponse>(ACP_METHODS.sessionNew, this.sessionParams());
      } catch (err) {
        throw geminiLaunchError("start a fresh session", err);
      }
      if (!created?.sessionId) throw new Error("agy started a session without naming it");
      // `configure` addresses `this.sessionId`, so the replacement is installed for it - but
      // committed only once it has the launch's model and mode. A refusal puts the old
      // conversation back exactly as it was and retires the replacement instead: the card
      // still names the old one, so the next prompt must go there, in its own mode.
      const modeBeforeClear = this.currentModeId;
      const kept = {
        sessionId: retiring, config: this.config, modelId: this.modelId,
        requiresModeResponse: this.requiresModeResponse, modeWrites: this.modeWrites, notice: this.notice,
      };
      this.sessionId = created.sessionId;
      try {
        await this.configure(created);
      } catch (err) {
        Object.assign(this, kept);
        if (this.currentModeId !== modeBeforeClear) this.publishMode();
        this.retired.add(created.sessionId);
        this.dispatchedBySession.delete(created.sessionId);
        throw err;
      }
      this.retired.add(retiring);
      this.dispatchedBySession.delete(retiring);
      this.cancelPending(retiring);
      this.tools.clear();
      // The cleared conversation stays resumable; closing it frees what agy holds for it.
      void this.closeSession(this.client, retiring);
      this.pendingStandingInstructions = this.standingInstructionsForNextTurn();
      this.bind(true);
    } finally {
      this.clearing = false;
      // Whether or not the clear took: a turn that ended meanwhile left its queue parked on
      // `clearing`, and those messages were acknowledged.
      this.drain();
    }
  };

  /**
   * Compact between Resident iterations: a summary turn, then a new process and session seeded
   * with it. Resolves with the new session's measured context once the seed turn has run.
   *
   * The session's identity changes (`bound` without `cleared`, so the registry carries the note,
   * queue and goal across) and `compacted` says its history is a summary now. Turns that arrive
   * meanwhile are queued, and run in the compacted session.
   */
  compact = (focus: string): Promise<CompactionResult> => {
    this.requireSession();
    if (this.busyForTurn()) return Promise.reject(new Error("Cannot compact a busy session."));
    if (!this.restart) return Promise.reject(new Error("This Gemini session cannot start the new process a compaction needs."));
    let abandoned = false;
    let run: Promise<void> = Promise.resolve();
    const completed = this.compaction.begin(async () => {
      abandoned = true;
      // A candidate that never answers has no turn to interrupt: close it, so its pending
      // `session/new`, configuration or seed rejects and the swap rolls back.
      const candidate = this.incoming?.client ?? (this.provisional ? this.client : null);
      if (candidate) await candidate.close().catch(() => {});
      await this.interrupt();
      await run.catch(() => {});
    });
    this.compacting = true;
    run = this.runCompaction(focus, () => abandoned);
    void run
      .then(
        () => this.compaction.finish(),
        (err: unknown) => this.compaction.fail(err instanceof Error ? err.message : String(err)),
      )
      .finally(() => {
        this.compacting = false;
        if (!this.stopped) this.drain();
      });
    return completed;
  };

  private async runCompaction(focus: string, abandoned: () => boolean): Promise<void> {
    const summary = await this.runTurn(geminiCompactionPrompt(focus));
    if (abandoned() || this.stopped) throw new Error("Compaction was interrupted.");
    if (summary.failure) throw new Error(failureSentence(summary.failure));
    // Only a summary agy finished: one cut off at its token limit (or refused) streams text and
    // ends without an error, and would replace the conversation with part of it.
    const stopReason = summary.response?.stopReason ?? null;
    if (stopReason !== "end_turn") {
      throw new Error(`agy did not finish the summary (${stopReason ?? "no stop reason"}), so the conversation was kept as it was.`);
    }
    const text = summary.text.trim();
    if (!text) throw new Error("agy returned no summary to compact into.");
    // Seeded BEFORE the swap commits: until the new session has accepted the summary, the
    // original conversation stays open and is what a failure leaves the session on.
    const seeded = await this.replaceProcess(geminiCompactedSeed(text), abandoned);
    this.bind();
    this.out.emit({ kind: "compacted" });
    const usage = seeded?.response ? usageFrom(seeded.response, this.modelId) : null;
    this.compaction.observe(usage ? usage.input + usage.cacheRead + usage.cacheWrite + usage.output : null, agyContextWindowSize(this.modelId));
  }

  /**
   * Move this session onto a NEW `agy acp` process with a new conversation, then close the
   * old process and every MCP server it started.
   *
   * The swap is provisional until it commits: the candidate is opened, configured and, when a
   * `seed` is given, has run that turn to its end, while the old process stays open. Any failure
   * before the commit closes the candidate and puts the session back on the old process exactly as
   * it was, unless the driver stopped meanwhile, in which case `stop` closes both. Resolves with
   * the seed turn, or null when there was none.
   */
  private async replaceProcess(
    seed: string | null,
    abandoned: () => boolean,
  ): Promise<{ response: AcpPromptResponse | null } | null> {
    const restart = this.restart;
    if (!restart) throw new Error("This Gemini session cannot start a new process.");
    const next = await restart.start();
    this.incoming = next;
    const discard = async (): Promise<void> => {
      if (this.incoming === next) this.incoming = null;
      await next.client.close().catch(() => {});
      await next.pumping.catch(() => {});
    };
    let created: AcpNewSessionResponse;
    let mcpServers: AcpMcpServer[];
    // A stall can fire while `start()` is still pending, when there is no candidate yet for it to
    // close; checked again here so a candidate started after it is discarded, never kept waiting.
    const halted = (): void => {
      if (this.stopped) throw new Error("this Gemini session's driver has stopped");
      if (abandoned()) throw new Error("Compaction was interrupted.");
    };
    try {
      halted();
      mcpServers = restart.mcpServers(next.init);
      created = await next.client.request<AcpNewSessionResponse>(ACP_METHODS.sessionNew, this.sessionParams(mcpServers, next.init));
      if (!created || typeof created.sessionId !== "string" || !created.sessionId) {
        throw new Error("agy started a session without naming it");
      }
      halted();
    } catch (err) {
      await discard();
      throw geminiLaunchError("start a fresh session", err);
    }
    const old = {
      client: this.client,
      pumping: this.pumping,
      sessionId: this.sessionId,
      config: this.config,
      init: this.init,
      pendingStandingInstructions: this.pendingStandingInstructions,
      modelId: this.modelId,
      currentModeId: this.currentModeId,
      requiresModeResponse: this.requiresModeResponse,
      modeWrites: this.modeWrites,
      notice: this.notice,
    };
    // Answered on the process that asked, before it stops being this session's.
    if (old.sessionId) this.cancelPending(old.sessionId);
    this.provisional = { client: old.client, pumping: old.pumping };
    this.client = next.client;
    this.pumping = next.pumping;
    this.incoming = null;
    this.config = {
      ...this.config,
      mcpServers,
      readLoginBilling: next.readLoginBilling,
      imagesAccepted: next.init.agentCapabilities?.promptCapabilities?.image === true,
      capabilities: sessionCapabilities(next.init),
    };
    this.sessionId = created.sessionId;
    this.init = next.init;
    this.pendingStandingInstructions = this.standingInstructionsForNextTurn();
    this.tools.clear();
    let seeded: { response: AcpPromptResponse | null } | null = null;
    try {
      await this.configure(created);
      if (seed !== null) {
        const turn = await this.runTurn(seed);
        if (turn.failure) throw new Error(failureSentence(turn.failure));
        seeded = { response: turn.response };
      }
      halted();
    } catch (err) {
      this.provisional = null;
      this.retired.add(created.sessionId);
      this.dispatchedBySession.delete(created.sessionId);
      // After a stop the old process is `stop`'s to close; putting it back would leave it running.
      if (!this.stopped) {
        this.client = old.client;
        this.pumping = old.pumping;
        this.config = old.config;
        this.init = old.init;
        this.pendingStandingInstructions = old.pendingStandingInstructions;
        this.sessionId = old.sessionId;
        this.modelId = old.modelId;
        this.requiresModeResponse = old.requiresModeResponse;
        this.modeWrites = old.modeWrites;
        if (this.currentModeId !== old.currentModeId) this.publishMode();
        this.notice = old.notice;
        this.tools.clear();
      }
      await next.client.close().catch(() => {});
      await next.pumping.catch(() => {});
      throw err;
    }
    this.provisional = null;
    if (old.sessionId) {
      this.retired.add(old.sessionId);
      this.dispatchedBySession.delete(old.sessionId);
    }
    await old.client.close().catch(() => {});
    return seeded;
  }

  async answer(requestId: string, answer: SessionRequestAnswer): Promise<void> {
    const held = this.pending.get(requestId);
    if (!held) throw new Error(`no pending request ${requestId} on this session`);
    if (answer.kind !== "option") throw new Error("an approval is answered by choosing one of its rows");
    const row = held.request.options.find((o) => o.number === answer.number);
    if (!row) throw new Error(`this request has no option ${answer.number}`);
    if (row.label !== answer.label) {
      throw new Error(`option ${answer.number} on this request is "${row.label}", not "${answer.label}"`);
    }
    const optionId = held.choices.get(row.label) ?? null;
    const result: AcpRequestPermissionResponse = {
      outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" },
    };
    this.client.respond(held.id, result);
    this.forget(requestId);
    if (this.turn) {
      this.activity = null;
      this.publish("working");
    }
  }

  /**
   * Fork the conversation: a NEW agy conversation continuing a copy of this one's history, with
   * this one's model (spike answer 11), opened on this process with fresh MCP credentials. This
   * session stays on its own conversation; the fork's id is returned for the caller to resume.
   */
  async fork(): Promise<string> {
    const sessionId = this.requireSession();
    if (!this.config.capabilities.fork) throw new Error("this agy cannot fork a conversation");
    const client = this.client;
    let forked: AcpLoadSessionResponse;
    try {
      // The fork can start its own MCP servers. The source session keeps its servers, while
      // the fork receives fresh tickets from the same Resident snapshot.
      const mcpServers = this.restart?.everyNewSession ? this.restart.mcpServers(this.init) : this.config.mcpServers;
      forked = await client.request<AcpLoadSessionResponse>(ACP_METHODS.sessionFork, {
        sessionId,
        ...this.sessionParams(mcpServers),
      });
    } catch (err) {
      throw geminiLaunchError(`fork conversation ${sessionId}`, err);
    }
    if (!forked || typeof forked.sessionId !== "string" || !forked.sessionId) throw new Error("agy forked a conversation without naming it");
    // A fork served from this process is not this card's conversation; its frames belong to nobody here.
    this.retired.add(forked.sessionId);
    void this.closeSession(client, forked.sessionId);
    return forked.sessionId;
  }

  /**
   * `session/close` on a conversation `client` serves, where agy offers it: agy releases what
   * it holds for the conversation, which stays resumable (spike answer 12). Best effort and
   * bounded - a stop or a clear never waits on it.
   */
  private async closeSession(client: AppServerClient, sessionId: string): Promise<void> {
    if (!this.config.capabilities.close || client.ended) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        client.request(ACP_METHODS.sessionClose, { sessionId }),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, CLOSE_SESSION_TIMEOUT_MS); }),
      ]);
    } catch {
      // Closing is a courtesy; the process ending releases everything anyway.
    } finally {
      clearTimeout(timer);
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.dispatchedBySession.clear();
    if (this.queue.length) {
      // Held only in this process: agy never received them, and nothing else will.
      console.warn(`[sdk] gemini stopped with ${this.queue.length} queued message(s) agy never received`);
    }
    this.queue.length = 0;
    this.cancelPending(null);
    if (this.turn) this.client.notify(ACP_METHODS.sessionCancel, { sessionId: this.turn.sessionId });
    this.compaction.fail("Session stopped during compaction.");
    const incoming = this.incoming;
    this.incoming = null;
    if (incoming) await incoming.client.close().catch(() => {});
    // A swap still pending holds two processes; both are this session's to stop.
    const provisional = this.provisional;
    this.provisional = null;
    if (provisional) await provisional.client.close().catch(() => {});
    // Close the conversation first, while nothing is running in it, then end the connection,
    // which is agy's graceful stop; the pump reports `exited`.
    if (!this.turn && this.sessionId) await this.closeSession(this.client, this.sessionId);
    await this.client.close();
  }

  // ---- what the agent sends ------------------------------------------------------------

  /**
   * A server-to-client request. Only permission asks are answerable: this client advertises
   * no file system and no terminal, so anything else is refused by name rather than left
   * hanging - an error the agent can read beats a turn that never moves again.
   */
  onRequest = async (method: string, id: RequestId, params: unknown): Promise<void> => {
    if (method !== ACP_METHODS.requestPermission) {
      this.client.respondError(id, -32601, `Mission Control does not provide ${method}`);
      return;
    }
    const p = params as AcpRequestPermissionParams | undefined;
    const turn = this.turn;
    const cancelled: AcpRequestPermissionResponse = { outcome: { outcome: "cancelled" } };
    if (!p || typeof p.sessionId !== "string" || p.sessionId !== this.sessionId || this.stopped || !p.toolCall
      || turn?.cancelling) {
      // A retired conversation, one this card never bound, or a turn already interrupted:
      // nobody is waiting to answer it.
      this.client.respond(id, cancelled);
      return;
    }
    const modeAtRequest = this.currentModeId;
    const earlierEscalation = this.tools.get(p.toolCall.toolCallId)?.escalation;
    if (typeof p.toolCall.toolCallId === "string") turn?.asked.add(p.toolCall.toolCallId);
    const raw = p.toolCall.rawInput as { CommandLine?: unknown; Cwd?: unknown } | undefined;
    const command = typeof raw?.CommandLine === "string" ? raw.CommandLine : p.toolCall.title;
    const cwd = typeof raw?.Cwd === "string" ? resolve(this.config.cwd, raw.Cwd) : this.config.cwd;
    const edit = p.toolCall.kind === "execute" ? pullRequestEditRefusal(command, "gemini", p.sessionId, cwd) : null;
    if (edit) {
      const client = this.client;
      const refusal = await edit;
      if (client !== this.client || p.sessionId !== this.sessionId || this.stopped || this.turn !== turn || turn?.cancelling) {
        client.respond(id, cancelled);
        return;
      }
      if (refusal) {
        client.respondError(id, -32000, refusal);
        return;
      }
    }
    let rows: ReturnType<typeof permissionRows>;
    let prompt: string;
    try {
      rows = permissionRows(Array.isArray(p.options) ? p.options : []);
      prompt = permissionPrompt(p.toolCall, autoReviewNotice(p, modeAtRequest, earlierEscalation));
    } catch (err) {
      this.client.respondError(id, -32602, `Mission Control could not read this permission request: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.turn?.accept();
    // Mission's operator-input tools run without a card in front of the question they ask, as
    // Claude's ask channel allows them: the question itself is what reaches the Inbox.
    const mcp = agyMcpCall(p.toolCall);
    if (mcp && mcp.server === this.config.missionServer && this.config.autoAllowTools.has(mcp.tool)) {
      const allow = (Array.isArray(p.options) ? p.options : []).find((o) => o?.kind === "allow_once");
      if (allow) {
        this.client.respond(id, { outcome: { outcome: "selected", optionId: allow.optionId } } satisfies AcpRequestPermissionResponse);
        return;
      }
    }
    const key = randomUUID();
    const request: SessionRequest = { id: key, kind: "approval", prompt, options: rows.rows };
    this.pending.set(key, { request, id, sessionId: p.sessionId, choices: rows.choices });
    this.out.emit({ kind: "request", request });
    this.activity = clip(`Waiting for approval: ${p.toolCall.title ?? "a tool"}`);
    this.publish("working");
  };

  /** Everything the agent volunteers. Guarded: a frame this build did not expect costs a line. */
  onNotification = (method: string, params: unknown): void => {
    if (method !== ACP_METHODS.sessionUpdate) return;
    try {
      this.consume(params as AcpSessionNotification);
    } catch (err) {
      console.warn(`[sdk] gemini session/update could not be read:`, err instanceof Error ? err.message : String(err));
    }
  };

  private consume(note: AcpSessionNotification): void {
    if (!note || note.sessionId !== this.sessionId || this.retired.has(note.sessionId)) return;
    const update = note.update;
    if (!update || this.loading) return;
    switch (update.sessionUpdate) {
      case "current_mode_update":
      case "config_option_update": {
        const modeId = update.sessionUpdate === "current_mode_update"
          ? update.currentModeId
          : modeConfigOption(update)?.currentValue;
        if (typeof modeId === "string" && this.modeWrites.targets.has(modeId) &&
            modeId !== this.modeWrites.confirmed) {
          // This may echo an earlier write. A correlated reply can establish a return to that mode.
          this.observeMode(null, { preserveConfirmation: true });
        } else if (typeof modeId === "string") {
          this.observeMode(modeId);
          this.onModeReport?.(modeId);
        }
        if (update.sessionUpdate === "config_option_update") this.modelOptions?.(update);
        return;
      }
      case "available_commands_update":
      case "session_info_update":
      case "user_message_chunk":
        return;
      default:
        break;
    }
    // Everything below is the agent working on a turn. Without one this is a stray frame
    // (agy emits none outside a prompt), and it must not move a parked card.
    const turn = this.turn;
    if (!turn || turn.sessionId !== note.sessionId) return;
    turn.accept();
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content?.type === "text") {
          turn.chunks?.push(update.content.text);
          if (turn.replyPrefix.length < REPLY_PREFIX_CAP) {
            turn.replyPrefix += update.content.text.slice(0, REPLY_PREFIX_CAP - turn.replyPrefix.length);
          }
        }
        if (typeof update.messageId === "string" && update.messageId) turn.lastMessageId = update.messageId;
        this.activity = "Responding";
        break;
      case "agent_thought_chunk":
        this.activity = thoughtActivity(update.content?.type === "text" ? update.content.text : "");
        break;
      case "plan":
        this.activity = "Planning";
        break;
      case "tool_call":
      case "tool_call_update":
        this.onToolCall(update, turn);
        break;
      case "usage_update":
        return;
    }
    this.publish("working");
  }

  private onToolCall(call: AcpToolCall & { sessionUpdate: "tool_call" | "tool_call_update" }, turn: ActiveTurn): void {
    if (typeof call.toolCallId !== "string") return;
    const known = this.tools.get(call.toolCallId);
    const title = call.title?.trim() || known?.title || "";
    const kind = call.kind ?? known?.kind;
    // agy can report in_progress before a request. Only infer approval for an Auto call
    // once it completes without asking. While it runs, require an explicit approval marker.
    const reviewed = autoReviewApproved(call) || known?.autoApproved === true;
    const startedInAuto = known?.startedInAuto ?? this.currentModeId === "auto";
    const escalation = readAutoReviewEscalation(call._meta?.antigravity?.autoReview);
    const previousEscalation = known?.escalation;
    const asked = turn.asked.has(call.toolCallId);
    if (!known && this.tools.size >= TOOL_CALL_CAP) this.tools.delete(this.tools.keys().next().value!);
    this.tools.set(call.toolCallId, {
      title, kind, autoApproved: reviewed, startedInAuto,
      escalation: escalation ? {
        rule: escalation.rule ?? previousEscalation?.rule ?? null,
        explanation: escalation.explanation ?? previousEscalation?.explanation ?? null,
      } : previousEscalation,
    });
    if (call.status === "completed" || call.status === "failed") {
      if (call.status === "completed") {
        this.notePullRequest(title, kind, call);
        if (!asked && (reviewed || startedInAuto) && turn.autoApproved.length < TOOL_CALL_CAP) {
          turn.autoApproved.push(title || "a tool");
        }
      }
      this.tools.delete(call.toolCallId);
      this.activity = null;
      return;
    }
    const doing = toolActivity({ title, kind });
    this.activity = reviewed && !asked && call.status !== "pending" ? clip(`Auto-approved: ${doing ?? "a tool"}`) : doing;
  }

  /**
   * PR authorship off the tool stream - the same two-signal rule the hook bridges apply. The
   * command (a shell tool's title IS its command line) must be a strict `gh pr create`, and
   * the URL must appear in what that command printed. Every URL, because one command can open
   * one pull request per repository a multi-repo task attached.
   */
  private notePullRequest(title: string, kind: AcpToolKind | undefined, call: AcpToolCall): void {
    if (kind !== "execute" || !opensPullRequest(title)) return;
    const printed = (call.content ?? [])
      .map((block) => (block?.type === "content" && typeof block.content?.text === "string" ? block.content.text : ""))
      .join("\n");
    const urls = pullRequestUrlsIn(printed);
    if (urls.length) this.out.emit({ kind: "pr_created", urls });
  }

  // ---- bookkeeping ---------------------------------------------------------------------

  /** Answer every open ask `cancelled` - for one ACP session, or all of them. */
  private cancelPending(sessionId: string | null): void {
    for (const [key, held] of this.pending) {
      if (sessionId !== null && held.sessionId !== sessionId) continue;
      this.client.respond(held.id, { outcome: { outcome: "cancelled" } });
      this.forget(key);
    }
  }

  private forget(key: string): void {
    if (!this.pending.delete(key)) return;
    this.out.emit({ kind: "request_resolved", requestId: key });
  }

  /** Publish a state only when it says something the last one did not. */
  private publish(state: "working" | "idle"): void {
    const next = { state, activity: this.activity };
    if (this.published && this.published.state === next.state && this.published.activity === next.activity) return;
    this.published = next;
    this.out.emit({ kind: "state", state, activity: this.activity });
  }

  /**
   * Pump the connection, then say why it ended. Every exit converges here: the supervisor's
   * eviction hangs off `exited`, and a stream that simply stopped would leave a card whose
   * Send button lies. Resumable whenever agy named the conversation.
   */
  async pump(): Promise<void> {
    let reason = "the session ended";
    try {
      // A replaced process ends by design; only the current one's end is the session's.
      for (;;) {
        const client = this.client;
        let failure: unknown = null;
        try {
          await this.pumping;
        } catch (err) {
          failure = err;
        }
        if (client !== this.client) continue;
        if (failure) {
          reason = classifyGeminiFailure(failure).message;
          // A framing failure ends the stream while the child may live on, and once `exited` is
          // out the supervisor holds no handle that could stop it. Close it here, first.
          await client.close().catch((closeErr: unknown) => {
            console.warn(`[sdk] gemini could not close after its stream failed:`, closeErr instanceof Error ? closeErr.message : String(closeErr));
          });
        }
        break;
      }
    } finally {
      this.compaction.fail("The agy process ended during compaction.");
      this.stopped = true;
      this.queue.length = 0;
      for (const key of this.pending.keys()) this.forget(key);
      this.out.emit({ kind: "exited", reason, resumable: this.sessionId !== null });
      this.out.end();
    }
  }

  private requireSession(): string {
    if (this.stopped) throw new Error("this Gemini session's driver has stopped");
    if (!this.sessionId) throw new Error("this Gemini session has not started yet");
    return this.sessionId;
  }
}

/**
 * How long `agy acp` may take to answer `initialize`.
 *
 * Only the handshake is bounded. The shared client sets no deadline on any request, because a
 * prompt can honestly run for as long as its work takes; but `initialize` asks for nothing but
 * the agent's capabilities, and until it answers there is no handle the supervisor could stop,
 * so an agent that lives on without answering would hold the launch for ever. A minute covers
 * a cold Node start on a loaded machine many times over.
 */
export const ACP_INITIALIZE_TIMEOUT_MS = 60_000;

/** `work`, or a rejection naming the handshake once `ms` passes. The caller closes the child. */
async function withinStartup<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`it did not answer initialize within ${Math.round(ms / 1000)} s`)), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** The card's sentence for a failure, with the remedy when there is one. */
function failureSentence(failure: GeminiFailure): string {
  const base = `agy: ${failure.message.replace(/[.\s]+$/, "")}`;
  const remedy = geminiFailureRemedy(failure.kind);
  return remedy ? `${base}. ${remedy}.` : base;
}

/**
 * The Gemini harness's `SdkSpec`: start (or resume) an embedded session on `agy acp`.
 *
 * `deps` is the transport seam - a test hands in scripted frames and drives this exact code
 * with no `agy` on the machine. Production takes the default, which is the only module that
 * spawns a subprocess.
 *
 * `answersRequests: true`: every tool, command and file permission agy asks arrives as a
 * correlated `session/request_permission` the Attention Inbox and Foreman can answer.
 */
export function geminiSdkSpec(deps: GeminiSdkDeps = defaultGeminiSdkDeps): SdkSpec {
  return {
    answersRequests: true,
    confirmStartedTranscriptTurn: true,
    async launch(opts: SdkLaunchOptions): Promise<LaunchedSdkSession> {
      // A Resident's pinned set (`mcpSelection`, mechanism `agy-gemini-dir`). Only the pinned
      // form: there is no measured way to start a resident on all of agy's native sources.
      const resident = opts.residentMcp ?? null;
      if (resident && resident.nativeSources !== "pinned") {
        throw new Error("agy cannot start a resident on all of its native MCP sources");
      }
      const missionServer = opts.mcp?.serverName ?? null;
      // A private `--gemini-dir` (`agy-home.ts`) only when the launch needs one: a Resident, so
      // the operator's own agy MCP servers stay out, or a session skill folder, which agy reads
      // only from a skills folder of its gemini dir. Every other launch runs on the operator's
      // own agy configuration, untouched. The dir links agy's conversation store back to the
      // operator's, so a resume from a launch with or without one finds the conversation.
      const sessionSkills = opts.sessionSkillsDir ?? null;
      let geminiDir: string | null = null;
      if (resident || sessionSkills) {
        try {
          geminiDir = prepareAgyGeminiDir({ stateHome: opts.stateHome, isolateMcp: resident !== null, sessionSkills });
        } catch (err) {
          const why = err instanceof Error ? err.message : String(err);
          if (resident) throw new Error(`agy's private configuration for this resident could not be written: ${why}`, { cause: err });
          throw new Error(`agy's private configuration could not be written, so this session's skill folder cannot reach it: ${why}`, { cause: err });
        }
      }
      // Shared Mission Control operator-input guidance (when the Mission MCP server is attached)
      // and standing instructions ride agy's system-prompt append whenever agy advertises append
      // support (spike answer 17); when append is unavailable, turn one falls back to carrying
      // them ahead of any trailing request line.
      const standing = opts.standingInstructions.trim();
      const missionGuidance = opts.mcp ? operatorInputGuidance() : "";
      const systemPromptAppend = [missionGuidance, standing].filter(Boolean).join("\n\n");
      const launch = prepareGeminiAcpLaunch({
        mcp: opts.mcp,
        extraDirs: opts.extraDirs,
        standingInstructions: systemPromptAppend,
        permissionMode: opts.permissionMode,
        geminiDir,
      });
      let session: GeminiSdkSession | null = null;
      // One `agy acp`, initialized. The launch starts one; a compaction, and a Resident's clear,
      // start another with the same argv and environment.
      const start = async (): Promise<GeminiProcess> => {
        // A missing or too-old `agy` is refused here (`agyExecutable`); classified, so the card
        // names the install or update step rather than the bare error.
        const transport = await deps.connect(launch.args, opts.cwd, opts.stateHome, {
          ...(opts.childOwner ? { childOwner: opts.childOwner } : {}),
          ...(opts.namedEnvironment ? { namedEnvironment: opts.namedEnvironment } : {}),
          traceContext: opts.traceContext ?? null,
          workUnitId: opts.workUnitId ?? null,
        }).catch((err: unknown) => {
          throw geminiLaunchError("start", err);
        });
        const client: AppServerClient = new AppServerClient(
          transport,
          {
            request: (method, id, params) => {
              if (session?.serves(client)) session.onRequest(method, id, params);
              else client.respondError(id, -32601, `Mission Control is not ready for ${method}`);
            },
            notification: (method, params) => {
              if (session?.serves(client)) session.onNotification(method, params);
            },
          },
          "agy",
        );
        // Pumped BEFORE the handshake, because the handshake's own response arrives on it.
        const pumping = client.pump();
        // A stream that fails during the handshake (an interactive login prompt, a refused
        // exec) rejects `pumping` before anything awaits it. The handshake's own waiter carries
        // that failure to the launch, and every later `await pumping` still sees it; this only
        // keeps the daemon from reporting it as an unhandled rejection in between.
        pumping.catch(() => {});
        try {
          const params: AcpInitializeParams = {
            protocolVersion: ACP_PROTOCOL_VERSION,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            clientInfo: GEMINI_CLIENT_INFO,
          };
          let init: AcpInitializeResponse;
          try {
            init = await withinStartup(
              client.request<AcpInitializeResponse>(ACP_METHODS.initialize, params),
              deps.initializeTimeoutMs ?? ACP_INITIALIZE_TIMEOUT_MS,
            );
          } catch (err) {
            throw geminiLaunchError("start its Agent Client Protocol server", err);
          }
          if (init?.protocolVersion !== ACP_PROTOCOL_VERSION) {
            throw new Error(
              `agy speaks Agent Client Protocol version ${String(init?.protocolVersion)}, and Mission Control speaks version ${ACP_PROTOCOL_VERSION}`,
            );
          }
          return { client, pumping, init, readLoginBilling: transport.readLoginBilling };
        } catch (err) {
          await client.close().catch(() => {});
          await pumping.catch(() => {});
          throw err;
        }
      };
      // Checked against what this process advertises before any credential is minted; then
      // this start's credentials, immediately before the session that loads them.
      const mcpServers = (init: AcpInitializeResponse): AcpMcpServer[] => {
        if (!resident) return launch.mcpServers;
        const unsupported = geminiUnsupportedRemoteServers(resident.preview(), init.agentCapabilities?.mcpCapabilities);
        if (unsupported.length > 0) {
          throw new Error(`this agy cannot connect to the resident's remote MCP server ${unsupported[0]} over Agent Client Protocol`);
        }
        return [...launch.mcpServers, ...geminiResidentAcpServers(resident.forStart())];
      };
      const first = await start();
      // An agy that does not advertise the append would drop the block silently; the caller's
      // prose goes in turn one instead, and the card records that channel.
      const appends = supportsStandingAppend(first.init);
      const standingMechanism: StandingInstructionsMechanism | null = standing
        ? appends ? "agy-system-prompt-append" : "prompt-prefix"
        : null;
      const config: LaunchConfig = {
        cwd: opts.cwd,
        model: opts.model,
        effort: opts.effort,
        billing: "unknown",
        readLoginBilling: first.readLoginBilling,
        defaultEffort: null,
        selectedModels: new Set(),
        permissionMode: opts.permissionMode,
        imagesAccepted: first.init.agentCapabilities?.promptCapabilities?.image === true,
        mcpServers: [],
        launch,
        standingInstructions: systemPromptAppend,
        missionServer,
        autoAllowTools: new Set([...OPERATOR_INPUT_TOOLS, ...(opts.preapprovedMissionTools ?? [])]),
        capabilities: sessionCapabilities(first.init),
      };
      session = new GeminiSdkSession(first.client, first.pumping, config, first.init, { start, mcpServers, everyNewSession: resident !== null });
      if (standingMechanism) session.standingInstructionsMechanism = standingMechanism;
      const pump = session.pump();
      try {
        if (opts.resume && first.init.agentCapabilities?.loadSession !== true && !config.capabilities.resume) {
          throw new Error("this agy cannot reopen a saved conversation over the Agent Client Protocol");
        }
        config.mcpServers = mcpServers(first.init);
        await session.open(opts.resume);
        session.bind();
        // Turn one, awaited to acceptance: a dispatch whose intent agy never took must FAIL
        // rather than come back as a card sitting idle with its task marked running. A resume
        // sends no intent - the conversation already holds it, and the standing instructions
        // ride the resume's system-prompt append. Only when the append is unavailable is the
        // caller's prose sent: turn one with the block composed in, or the block alone on a resume.
        const baseTurnOne = standingMechanism === "prompt-prefix" ? opts.standingInstructionsPrompt : opts.prompt;
        const turnOne = !appends && missionGuidance && baseTurnOne
          ? appendBeforeRequestLine(baseTurnOne, missionGuidance)
          : baseTurnOne;
        if (turnOne) await session.seed(turnOne);
      } catch (err) {
        // Nothing above is durable yet - no row, no card - so the subprocess is all there is.
        await first.client.close().catch(() => {});
        await pump.catch(() => {});
        throw err;
      }
      void pump.catch((err) => console.error(`[sdk] gemini acp pump failed:`, err));
      return session;
    },
  };
}

/** The shipped driver. See `HARNESSES.gemini.sdk`. */
export const geminiSdk: SdkSpec = geminiSdkSpec();
