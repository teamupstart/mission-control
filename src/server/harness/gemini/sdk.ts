import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { PaneOption, PermissionMode, SdkSendDisposition } from "@shared/types.ts";
import { normalizeGeminiTokenUsage } from "@shared/gemini-pricing.ts";
import { opensPullRequest, pullRequestUrlsIn } from "@shared/pr-command.mjs";
import { pullRequestEditRefusal } from "@shared/hook-bridge.mjs";
import { injectionFingerprint } from "../../injections.ts";
import { EventStream } from "../../sdk/event-stream.ts";
import { AppServerClient } from "../codex/app-server/client.ts";
import type { RequestId } from "../codex/app-server/protocol.ts";
import type {
  LaunchedSdkSession,
  SdkEvent,
  SdkLaunchOptions,
  SdkSessionHandle,
  SdkSpec,
  SdkTurn,
  SdkUsage,
  SessionRequest,
  SessionRequestAnswer,
} from "../types.ts";
import {
  ACP_METHODS,
  ACP_PROTOCOL_VERSION,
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
import { classifyGeminiFailure, geminiFailureRemedy, geminiLaunchError, type GeminiFailure } from "./auth-diagnosis.ts";
import { defaultGeminiSdkDeps, geminiAcpEnv, type GeminiSdkDeps } from "./sdk-deps.ts";
import { GEMINI_TRUST_WORKSPACE_ENV, prepareGeminiAcpLaunch } from "./acp-launch.ts";
import { prepareGeminiHomeOverlay } from "./home-overlay.ts";
import {
  geminiResidentAcpServers,
  geminiResidentAllowlistArgs,
  geminiResidentMcpProblem,
  geminiUnsupportedRemoteServers,
} from "./resident-mcp.ts";
import { geminiContextWindowSize } from "./meta.ts";
import { CompactionCompletion, type CompactionResult } from "../compaction.ts";
import type { StandingInstructionsMechanism } from "@shared/standing-instructions.ts";
import { locateGeminiTranscriptByConversation } from "./transcript.ts";

// Gemini CLI, driven EMBEDDED - `gemini --acp` over the Agent Client Protocol behind `SdkSpec`.
//
// The fourth driver, and the second over a JSON-RPC subprocess: it reuses the Codex driver's
// protocol-agnostic client (`AppServerClient`) and the `AppServerTransport` seam, because ACP
// over stdio is line-framed JSON-RPC 2.0 and a second client would only be a second place for
// framing bugs to live. What ACP MEANS stays here; `acp-protocol.ts` holds its vocabulary.
//
// ## What was measured, and what it decided
//
// Against `@google/gemini-cli@0.72.1` (`scripts/probe-gemini-harness.ts --acp`, recorded in
// `test/fixtures/gemini/acp/probe-0.72.1.jsonl`, plus a reading of its bundled ACP agent):
//
//  - `session/prompt` answers only when the WHOLE turn is over. There is no acceptance frame,
//    so a turn counts as accepted at the first sign of the agent working on it - a streamed
//    chunk, a tool call, a permission ask - or at its response, whichever comes first.
//  - A second `session/prompt` while one is running ABORTS the running one. Gemini has no
//    steering, so a message that arrives mid-turn is held in this driver's own FIFO and
//    reported `queued`; each queued turn later produces its own `turn_done`.
//  - `session/load` replays the conversation as `session/update` frames before it answers.
//    Those are history, not work, and are ignored.
//  - `session/set_mode` refuses `autoEdit` / `yolo` in a folder Gemini CLI does not trust
//    ("Cannot enable privileged approval modes in an untrusted folder"). See `applyMode`.
//  - Gemini CLI writes the same `~/.gemini/tmp/<project>/chats/` file in this mode that its
//    terminal UI writes, so `geminiTranscript` reads an embedded session's turns with no arm
//    of its own, and `gemini --resume <sessionId>` reopens it in a terminal.
//
// Mission's MCP server reaches each session through `session/new` / `session/load`
// `mcpServers`, and a multi-repository task's secondary worktrees through
// `--include-directories` on the agent process (`acp-launch.ts`). Standing instructions ride the
// global memory file of a launch-private home (`home-overlay.ts`), because `GEMINI_SYSTEM_MD`
// REPLACES Gemini CLI's whole system prompt rather than appending to it. Usage reaches
// `usage_ledger` through the chat file Gemini CLI writes (`geminiUsage`), never through this
// driver.
//
// A Resident's pinned MCP set rides `session/new` too, in a home that declares none of the
// operator's servers, under an allowlist of exactly those names (`resident-mcp.ts`). ACP has no
// compaction request and no way to close a session - an abandoned session keeps its MCP servers
// running, and a launcher entry's credential is single-use - so `compact` asks for a summary,
// starts a NEW `gemini --acp` process with fresh credentials, opens a session there seeded with
// the summary, and closes the old process with every server it started.

/** The three rows an approval offers - the same spellings the Claude and Codex drivers use. */
const ACCEPT_LABEL = "Yes";
const ACCEPT_ALWAYS_LABEL = "Yes, and don't ask again";
const DECLINE_LABEL = "No";

/** How long an activity line may be. `Session.activity` renders on one line everywhere. */
const ACTIVITY_CAP = 120;
/** How long the prompt of an approval card may be. */
const APPROVAL_PROMPT_CAP = 2000;
/** Tool calls remembered for activity lines and PR evidence. A turn rarely runs dozens. */
const TOOL_CALL_CAP = 256;

/** The client we identify as on the wire. */
export const GEMINI_CLIENT_INFO = { name: "mission-control", title: "Mission Control", version: "1" };

/** Image types Gemini accepts inline, mapped from the upload's extension. */
const IMAGE_MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/**
 * Mission Control's permission modes as Gemini CLI's ACP session modes.
 *
 * The same four the terminal path spells as `--approval-mode` (`default`, `auto_edit`, `plan`,
 * `yolo`), in ACP's own camel-cased ids - measured: `session/new` lists `default`, `autoEdit`,
 * `yolo` and, where plan mode is enabled, `plan`. A mode outside this table (a Claude-only
 * `dontAsk`, a Codex profile) maps to nothing and leaves Gemini CLI's own default standing.
 */
const ACP_MODES = {
  default: "default",
  acceptEdits: "autoEdit",
  plan: "plan",
  bypassPermissions: "yolo",
} as const satisfies Partial<Record<PermissionMode, string>>;

/** How much each ACP mode lets the agent do without asking. Lower is more restrictive. */
const MODE_PERMISSIVENESS: Readonly<Record<string, number>> = { plan: 0, default: 1, autoEdit: 2, yolo: 3 };

const MODE_LABELS: Readonly<Record<string, string>> = {
  default: "Default",
  autoEdit: "Auto Edit",
  plan: "Plan",
  yolo: "YOLO",
};

/** The ACP mode id for a permission mode, or null when Gemini has none. */
export function geminiAcpMode(mode: PermissionMode | null): string | null {
  if (!mode) return null;
  return (ACP_MODES as Partial<Record<PermissionMode, string>>)[mode] ?? null;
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

/**
 * The ticker line for a thought. Gemini CLI renders each thought as `**subject**\ndescription`;
 * the subject is the one-line summary the terminal UI shows too.
 */
export function thoughtActivity(text: string): string {
  const subject = /^\s*\*\*(.+?)\*\*/.exec(text)?.[1]?.trim();
  return clip(subject ? `Thinking: ${subject}` : "Thinking") ?? "Thinking";
}

/**
 * A turn's usage, flattened for the card's chip.
 *
 * Through `normalizeGeminiTokenUsage`, the one place Gemini token fields become the ledger's
 * non-overlapping convention: input EXCLUDES cached reads, output INCLUDES thinking tokens.
 * No `turnId` and no `models`, which keeps this out of `usage_ledger`: the chat file Gemini CLI
 * writes in this mode records every request's tokens, and `geminiUsage` is the one writer that
 * bills them, for this runtime and the terminal alike (cross-phase contract 5). Reporting them
 * here as well would count every turn twice. `costUsd` is null because Gemini CLI reports
 * tokens, not money.
 */
export function usageFrom(response: AcpPromptResponse, fallbackModel: string | null): SdkUsage | null {
  const usage = response.usage;
  if (!usage) return null;
  const split = normalizeGeminiTokenUsage({
    promptTokenCount: usage.inputTokens ?? 0,
    candidatesTokenCount: usage.outputTokens ?? 0,
    cachedContentTokenCount: usage.cachedReadTokens ?? 0,
    thoughtsTokenCount: usage.thoughtTokens ?? 0,
  });
  if (!split) return null;
  return {
    input: split.input,
    output: split.output,
    cacheRead: split.cacheRead,
    cacheWrite: 0,
    reasoningOutput: split.reasoningOutput,
    modelId: servedModel(response) ?? fallbackModel,
    costUsd: null,
  };
}

/** The one model a turn was served by, when Gemini CLI's quota metadata names exactly one. */
function servedModel(response: AcpPromptResponse): string | null {
  const models = new Set(
    (response._meta?.quota?.model_usage ?? [])
      .map((entry) => (typeof entry?.model === "string" ? entry.model.trim() : ""))
      .filter(Boolean),
  );
  return models.size === 1 ? [...models][0]! : null;
}

/** Why a turn stopped short, in the words a card can show, or null for an ordinary end. */
function stopNote(reason: AcpPromptResponse["stopReason"]): string | null {
  switch (reason) {
    case "max_tokens":
      return "Gemini CLI stopped: the conversation reached its context limit";
    case "max_turn_requests":
      return "Gemini CLI stopped: the turn reached its request limit or a loop was detected";
    case "refusal":
      return "Gemini CLI stopped: the model declined to continue";
    default:
      return null;
  }
}

/** The session-scoped "always" option, never one that saves a rule for every future session. */
function sessionAllowOption(options: readonly AcpPermissionOption[]): AcpPermissionOption | null {
  const always = options.filter((o) => o.kind === "allow_always" && !o.optionId.endsWith("_and_save"));
  return (
    always.find((o) => o.optionId === "proceed_always") ??
    always.find((o) => o.optionId === "proceed_always_tool") ??
    always[0] ??
    null
  );
}

const ASK_HEADINGS: Readonly<Record<AcpToolKind, string>> = {
  read: "Gemini CLI wants to read a file.",
  edit: "Gemini CLI wants to edit a file.",
  delete: "Gemini CLI wants to delete a file.",
  move: "Gemini CLI wants to move a file.",
  search: "Gemini CLI wants to search.",
  execute: "Gemini CLI wants to run a command.",
  think: "Gemini CLI wants to use a tool.",
  fetch: "Gemini CLI wants to fetch from the web.",
  switch_mode: "Gemini CLI wants to change its approval mode.",
  other: "Gemini CLI wants to use a tool.",
};

/** What a human is being asked to approve, in the words Gemini CLI's own prompt would use. */
export function permissionPrompt(call: AcpToolCall): string {
  const parts = [ASK_HEADINGS[call.kind ?? "other"] ?? ASK_HEADINGS.other];
  const title = call.title?.trim();
  if (title) parts.push(title);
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

/**
 * A permission ask as the rows a card offers, and which Gemini option each row selects.
 *
 * "No" is always offered. When Gemini CLI listed no reject option it maps to `cancelled`,
 * which Gemini treats exactly as its own Reject: a refusal must always be possible, and an
 * ask nobody answered must never read as approval.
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

/** Read one upload into an ACP image block, or refuse it by name rather than silently. */
async function imageBlock(path: string, mediaType: string | null): Promise<AcpContentBlock> {
  const type = mediaType ?? IMAGE_MEDIA_TYPES[extname(path).toLowerCase()] ?? null;
  if (!type || !type.startsWith("image/")) throw new Error(`Gemini CLI cannot tell what kind of image ${path} is`);
  return { type: "image", data: (await readFile(path)).toString("base64"), mimeType: type };
}

/** A permission ask this session is holding open. */
interface PendingAsk {
  request: SessionRequest;
  id: RequestId;
  sessionId: string;
  choices: Map<string, string | null>;
}

/** The turn Gemini CLI is running for us, from `session/prompt` to its response. */
interface ActiveTurn {
  sessionId: string;
  accepted: boolean;
  /** Set by `interrupt`: an ask still in transit for this turn is answered `cancelled`. */
  cancelling: boolean;
  accept(): void;
  /** The agent's reply text, collected only for a turn this driver reads itself (compaction). */
  chunks?: string[];
  /** Called once when the turn ends, after its `turn_done`. */
  done?: (response: AcpPromptResponse | null, failure: GeminiFailure | null) => void;
}

interface LaunchConfig {
  cwd: string;
  model: string | null;
  permissionMode: PermissionMode | null;
  imagesAccepted: boolean;
  /**
   * Mission's server and a Resident's pinned set, registered on every session this process
   * opens. Rebuilt for each process start, because a pinned launcher credential is single-use.
   */
  mcpServers: AcpMcpServer[];
}

/** One running `gemini --acp`, initialized and pumping. */
export interface GeminiProcess {
  client: AppServerClient;
  pumping: Promise<void>;
  init: AcpInitializeResponse;
}

/** How a session starts a replacement process, and what each start registers. */
interface GeminiRestart {
  start(): Promise<GeminiProcess>;
  /** This start's MCP servers. Mints a pinned set's credentials, so call it once per start. */
  mcpServers(init: AcpInitializeResponse): AcpMcpServer[];
  /** A Resident's launcher credentials cannot serve a second session on one process. */
  everyNewSession: boolean;
}

/** The turn that asks Gemini CLI for the summary a compacted session continues from. */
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

/**
 * One embedded Gemini session: one `gemini --acp` process, one ACP session at a time.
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
  private readonly queue: AcpContentBlock[][] = [];
  private readonly tools = new Map<string, { title: string; kind: AcpToolKind | undefined }>();
  /** ACP sessions this process abandoned to a clear. Their late frames belong to nobody. */
  private readonly retired = new Set<string>();
  private sessionId: string | null = null;
  private turn: ActiveTurn | null = null;
  /** True while `session/load` replays history, which is not work. */
  private loading = false;
  private clearing = false;
  private stopped = false;
  private modelId: string | null = null;
  private currentModeId: string | null = null;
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

  async open(resume: string | null): Promise<void> {
    if (resume) {
      // Bound BEFORE the call, so the history it replays is recognised as ours and ignored.
      this.sessionId = resume;
      this.loading = true;
      let loaded: AcpLoadSessionResponse;
      try {
        loaded = await this.client.request<AcpLoadSessionResponse>(ACP_METHODS.sessionLoad, {
          sessionId: resume,
          cwd: this.config.cwd,
          mcpServers: this.config.mcpServers,
        });
      } catch (err) {
        throw geminiLaunchError(`reopen conversation ${resume}`, err, true);
      } finally {
        this.loading = false;
      }
      await this.configure(loaded?.modes ?? null, loaded?.models?.currentModelId ?? null);
      return;
    }
    let created: AcpNewSessionResponse;
    try {
      created = await this.client.request<AcpNewSessionResponse>(ACP_METHODS.sessionNew, {
        cwd: this.config.cwd,
        mcpServers: this.config.mcpServers,
      });
    } catch (err) {
      throw geminiLaunchError("start a session", err);
    }
    if (!created || typeof created.sessionId !== "string" || !created.sessionId) {
      throw new Error("Gemini CLI started a session without naming it");
    }
    this.sessionId = created.sessionId;
    await this.configure(created.modes ?? null, created.models?.currentModelId ?? null);
  }

  /** Apply the launch's model and approval mode to the session just opened. */
  private async configure(modes: AcpSessionModes | null, currentModel: string | null): Promise<void> {
    const sessionId = this.requireSession();
    if (this.config.model) {
      try {
        await this.client.request(ACP_METHODS.sessionSetModel, { sessionId, modelId: this.config.model });
      } catch (err) {
        // Rejected rather than degraded: a card that says one model while another answers is
        // the outcome `SdkSpec.launch` forbids.
        throw geminiLaunchError(`select the model ${this.config.model}`, err);
      }
      this.modelId = this.config.model;
    } else {
      // `auto` is Gemini CLI's router, not a model - the transcript names the one it chose.
      this.modelId = currentModel && currentModel !== "auto" ? currentModel : null;
    }
    this.currentModeId = modes?.currentModeId ?? null;
    await this.applyMode(this.config.permissionMode, modes);
  }

  /**
   * Put the session in the requested approval mode - or explain, on the card, why not.
   *
   * Gemini CLI refuses `autoEdit` and `yolo` in a folder it has not been told to trust, and a
   * dispatched worktree is a new folder. Failing the launch there would make every default
   * dispatch fail, so a refusal that leaves the session MORE restrictive than asked continues
   * in Gemini's mode and says so - every tool Gemini would have auto-approved is then asked in
   * the Attention Inbox instead, which is the direction no operator is surprised by. A refusal
   * that would leave it LESS restrictive (plan mode unavailable, so it would run in default)
   * rejects the launch, because a read-only session that can write is not a degradation.
   */
  private async applyMode(requested: PermissionMode | null, modes: AcpSessionModes | null): Promise<void> {
    const target = geminiAcpMode(requested);
    if (!target || this.currentModeId === target) return;
    const sessionId = this.requireSession();
    const available = modes?.availableModes?.map((m) => m.id) ?? null;
    let refusal: string | null = null;
    if (available && !available.includes(target)) {
      refusal = "this Gemini CLI does not offer that mode here";
    } else {
      try {
        await this.client.request(ACP_METHODS.sessionSetMode, { sessionId, modeId: target });
        this.currentModeId = target;
        return;
      } catch (err) {
        refusal = classifyGeminiFailure(err).message;
      }
    }
    const current = this.currentModeId;
    const wanted = MODE_LABELS[target] ?? target;
    if (current && current in MODE_PERMISSIVENESS && MODE_PERMISSIVENESS[current]! <= MODE_PERMISSIVENESS[target]!) {
      this.notice = clip(`Gemini CLI kept ${MODE_LABELS[current] ?? current} approvals instead of ${wanted}: ${refusal}`, 300);
      console.warn(`[sdk] gemini ${this.notice}`);
      return;
    }
    throw new Error(`Gemini CLI could not switch this session to ${wanted} approvals: ${refusal}`);
  }

  /** Tell the daemon which Gemini conversation this card is. */
  bind(cleared = false): void {
    const sessionId = this.requireSession();
    this.out.emit({
      kind: "bound",
      agentSessionId: sessionId,
      // Gemini CLI does not report the chat file, and a new session has none until its first
      // message - so this is the file when it already exists (a resume) and null otherwise,
      // where `geminiTranscript.locate` finds it later by this same session id.
      transcriptPath: locateGeminiTranscriptByConversation({ cwd: this.config.cwd, agentSessionId: sessionId }),
      modelId: this.modelId,
      pid: this.client.pid,
      ...(cleared ? { cleared: true as const } : {}),
    });
    this.publish(this.turn ? "working" : "idle");
  }

  /** Turn one, awaited to its acceptance so a refused intent fails the launch. */
  async seed(prompt: string): Promise<void> {
    await this.startTurn([{ type: "text", text: prompt }], false);
    this.acceptedPromptFingerprint = injectionFingerprint(prompt);
  }

  // ---- delivery ------------------------------------------------------------------------

  /**
   * Deliver a turn, and say what Gemini CLI will do with it.
   *
   * `queued` rather than `steered` while a turn is running, and the difference is the
   * supervisor's to act on: a queued turn keeps its completion reservation, because it will
   * end in a `turn_done` of its own. Sending it on to Gemini CLI instead would CANCEL the
   * running turn - ACP's `session/prompt` aborts whatever prompt is in flight.
   */
  async send(turn: SdkTurn): Promise<SdkSendDisposition> {
    this.requireSession();
    const blocks = await this.blocks(turn);
    this.requireSession();
    if (this.busy()) {
      this.queue.push(blocks);
      return "queued";
    }
    await this.startTurn(blocks, false);
    return "started";
  }

  /** Start a turn only while Gemini CLI is positively idle, and deliver nothing otherwise. */
  async sendIfIdle(turn: SdkTurn): Promise<"started" | null> {
    this.requireSession();
    if (this.busy()) return null;
    const blocks = await this.blocks(turn);
    if (this.busy()) return null;
    await this.startTurn(blocks, false);
    return "started";
  }

  private busy(): boolean {
    return this.turn !== null || this.clearing || this.compacting || this.queue.length > 0;
  }

  private async blocks(turn: SdkTurn): Promise<AcpContentBlock[]> {
    const images = turn.images ?? [];
    if (images.length && !this.config.imagesAccepted) {
      throw new Error("this Gemini CLI does not accept images in a prompt");
    }
    const encoded = await Promise.all(images.map((image) => imageBlock(image.path, image.mediaType)));
    // Text last, as the composer sends a pasted image followed by the sentence about it.
    return [...encoded, { type: "text", text: turn.text }];
  }

  /**
   * Hand a prompt to Gemini CLI, resolving when it has visibly ACCEPTED it.
   *
   * A direct turn that fails before Gemini CLI shows any sign of working on it REJECTS: nothing
   * ran, and the supervisor retires its reservation on the rejection, so no `turn_done` is owed.
   * The one exception is capacity - Gemini CLI's own retries are spent and the work is
   * unfinished - which resolves and then reports a capacity `turn_done`, so the supervisor's
   * retry backstop takes it from there. A QUEUED turn was already acknowledged as `queued`, so
   * every way it can end is a `turn_done`.
   */
  private startTurn(blocks: AcpContentBlock[], queued: boolean, read?: Pick<ActiveTurn, "chunks" | "done">): Promise<void> {
    const sessionId = this.requireSession();
    let resolveAccepted!: () => void;
    let rejectAccepted!: (err: Error) => void;
    const accepted = new Promise<void>((resolve, reject) => {
      resolveAccepted = resolve;
      rejectAccepted = reject;
    });
    const active: ActiveTurn = {
      sessionId,
      accepted: false,
      cancelling: false,
      ...read,
      accept() {
        if (active.accepted) return;
        active.accepted = true;
        resolveAccepted();
      },
    };
    this.turn = active;
    this.activity = null;
    this.publish("working");
    this.client
      .request<AcpPromptResponse>(ACP_METHODS.sessionPrompt, { sessionId, prompt: blocks })
      .then(
        (response) => {
          active.accept();
          this.finishTurn(active, response, null);
        },
        (err: unknown) => {
          const failure = classifyGeminiFailure(err);
          if (!active.accepted && !queued && failure.kind !== "capacity" && this.turn === active) {
            this.turn = null;
            rejectAccepted(new Error(failureSentence(failure), { cause: err }));
            // A message sent while this one was still unaccepted was acknowledged as `queued`;
            // it runs now, or the session settles idle.
            this.drain();
            return;
          }
          active.accept();
          this.finishTurn(active, null, failure);
        },
      );
    return accepted;
  }

  /** Close out a turn exactly once, then start whatever was queued behind it. */
  private finishTurn(active: ActiveTurn, response: AcpPromptResponse | null, failure: GeminiFailure | null): void {
    if (this.turn !== active) return;
    this.turn = null;
    this.tools.clear();
    // An ask can only outlive its turn if Gemini CLI abandoned it; never leave it on a card.
    this.cancelPending(active.sessionId);
    const usage = response ? usageFrom(response, this.modelId) : null;
    if (usage?.modelId) this.modelId = usage.modelId;
    // A maintenance turn this driver reads itself (`done`) reports its failure to its own caller:
    // a capacity failure here must not arm the supervisor's ordinary continuation as well.
    const capacity = failure?.kind === "capacity" && !active.done;
    this.out.emit({
      kind: "turn_done",
      usage,
      ...(capacity ? { failure: { kind: "capacity" as const, message: failure.message } } : {}),
    });
    if (failure && failure.kind !== "capacity") this.activity = clip(failureSentence(failure), 300);
    else this.activity = (response ? stopNote(response.stopReason) : null) ?? this.takeNotice();
    active.done?.(response, failure);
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
    // once and be reported finished though Gemini CLI never received it. It leaves with the
    // session's `exited` instead.
    if (this.turn || this.clearing || this.compacting || this.stopped || this.client.ended) return;
    const next = this.queue.shift();
    if (!next) {
      this.publish("idle");
      return;
    }
    // Acknowledged as `queued` already; its end is reported as a `turn_done` either way.
    void this.startTurn(next, true).catch(() => {});
  }

  private takeNotice(): string | null {
    const notice = this.notice;
    this.notice = null;
    return notice;
  }

  // ---- controls ------------------------------------------------------------------------

  /**
   * Cancel the running turn. ACP's `session/cancel` is a notification; Gemini CLI answers the
   * outstanding `session/prompt` with `stopReason: "cancelled"`, which ends the turn through
   * the ordinary path. Every open permission ask is answered `cancelled` first, as ACP
   * requires of a client that cancels. Turns queued behind it are kept - they were accepted.
   */
  async interrupt(): Promise<void> {
    if (this.stopped || !this.turn) return;
    const sessionId = this.turn.sessionId;
    // An ask Gemini CLI wrote before it read the cancel is still on its way here; it belongs
    // to a turn the operator just stopped, so it is answered `cancelled` rather than shown.
    this.turn.cancelling = true;
    this.cancelPending(sessionId);
    this.client.notify(ACP_METHODS.sessionCancel, { sessionId });
  }

  setPermissionMode = async (mode: PermissionMode): Promise<void> => {
    const target = geminiAcpMode(mode);
    if (!target) throw new Error(`Gemini CLI has no approval mode for "${mode}"`);
    const sessionId = this.requireSession();
    try {
      await this.client.request(ACP_METHODS.sessionSetMode, { sessionId, modeId: target });
    } catch (err) {
      // Live changes never degrade: the operator is looking at the chip they just changed.
      throw new Error(`Gemini CLI refused ${MODE_LABELS[target] ?? target} approvals: ${classifyGeminiFailure(err).message}`, { cause: err });
    }
    this.currentModeId = target;
    this.config = { ...this.config, permissionMode: mode };
  };

  /** Gemini CLI has no reasoning-effort control (`effort: null`), so there is nothing to set. */
  setEffort: null = null;

  setModel = async (model: string): Promise<void> => {
    const sessionId = this.requireSession();
    try {
      await this.client.request(ACP_METHODS.sessionSetModel, { sessionId, modelId: model });
    } catch (err) {
      throw new Error(`Gemini CLI could not select ${model}: ${classifyGeminiFailure(err).message}`, { cause: err });
    }
    this.config = { ...this.config, model };
    this.modelId = model;
  };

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
        created = await this.client.request<AcpNewSessionResponse>(ACP_METHODS.sessionNew, {
          cwd: this.config.cwd,
          mcpServers: this.config.mcpServers,
        });
      } catch (err) {
        throw geminiLaunchError("start a fresh session", err);
      }
      if (!created?.sessionId) throw new Error("Gemini CLI started a session without naming it");
      // `configure` addresses `this.sessionId`, so the replacement is installed for it - but
      // committed only once it has the launch's model and mode. A refusal puts the old
      // conversation back exactly as it was and retires the replacement instead: the card
      // still names the old one, so the next prompt must go there, in its own mode.
      const kept = { sessionId: retiring, modelId: this.modelId, currentModeId: this.currentModeId, notice: this.notice };
      this.sessionId = created.sessionId;
      try {
        await this.configure(created.modes ?? null, created.models?.currentModelId ?? null);
      } catch (err) {
        Object.assign(this, kept);
        this.retired.add(created.sessionId);
        throw err;
      }
      this.retired.add(retiring);
      this.cancelPending(retiring);
      this.tools.clear();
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
    if (this.busy()) return Promise.reject(new Error("Cannot compact a busy session."));
    if (!this.restart) return Promise.reject(new Error("This Gemini CLI session cannot start the new process a compaction needs."));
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
    // Only a summary Gemini finished: one cut off at its token limit (or refused) streams text and
    // ends without an error, and would replace the conversation with part of it.
    const stopReason = summary.response?.stopReason ?? null;
    if (stopReason !== "end_turn") {
      throw new Error(`Gemini CLI did not finish the summary (${stopReason ?? "no stop reason"}), so the conversation was kept as it was.`);
    }
    const text = summary.text.trim();
    if (!text) throw new Error("Gemini CLI returned no summary to compact into.");
    // Seeded BEFORE the swap commits: until the new session has accepted the summary, the
    // original conversation stays open and is what a failure leaves the session on.
    const seeded = await this.replaceProcess(geminiCompactedSeed(text), abandoned);
    this.bind();
    this.out.emit({ kind: "compacted" });
    const usage = seeded?.response ? usageFrom(seeded.response, this.modelId) : null;
    this.compaction.observe(usage ? usage.input + usage.cacheRead + usage.output : null, geminiContextWindowSize(this.modelId));
  }

  /**
   * Move this session onto a NEW `gemini --acp` process with a new conversation, then close the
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
    if (!restart) throw new Error("This Gemini CLI session cannot start a new process.");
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
      if (this.stopped) throw new Error("this Gemini CLI session's driver has stopped");
      if (abandoned()) throw new Error("Compaction was interrupted.");
    };
    try {
      halted();
      mcpServers = restart.mcpServers(next.init);
      created = await next.client.request<AcpNewSessionResponse>(ACP_METHODS.sessionNew, { cwd: this.config.cwd, mcpServers });
      if (!created || typeof created.sessionId !== "string" || !created.sessionId) {
        throw new Error("Gemini CLI started a session without naming it");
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
      modelId: this.modelId,
      currentModeId: this.currentModeId,
      notice: this.notice,
    };
    // Answered on the process that asked, before it stops being this session's.
    if (old.sessionId) this.cancelPending(old.sessionId);
    this.provisional = { client: old.client, pumping: old.pumping };
    this.client = next.client;
    this.pumping = next.pumping;
    this.incoming = null;
    this.config = { ...this.config, mcpServers, imagesAccepted: next.init.agentCapabilities?.promptCapabilities?.image === true };
    this.sessionId = created.sessionId;
    this.tools.clear();
    let seeded: { response: AcpPromptResponse | null } | null = null;
    try {
      await this.configure(created.modes ?? null, created.models?.currentModelId ?? null);
      if (seed !== null) {
        const turn = await this.runTurn(seed);
        if (turn.failure) throw new Error(failureSentence(turn.failure));
        seeded = { response: turn.response };
      }
      halted();
    } catch (err) {
      this.provisional = null;
      this.retired.add(created.sessionId);
      // After a stop the old process is `stop`'s to close; putting it back would leave it running.
      if (!this.stopped) {
        this.client = old.client;
        this.pumping = old.pumping;
        this.config = old.config;
        this.sessionId = old.sessionId;
        this.modelId = old.modelId;
        this.currentModeId = old.currentModeId;
        this.notice = old.notice;
        this.tools.clear();
      }
      await next.client.close().catch(() => {});
      await next.pumping.catch(() => {});
      throw err;
    }
    this.provisional = null;
    if (old.sessionId) this.retired.add(old.sessionId);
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

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.queue.length) {
      // Held only in this process: Gemini CLI never received them, and nothing else will.
      console.warn(`[sdk] gemini stopped with ${this.queue.length} queued message(s) Gemini CLI never received`);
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
    // Ending the connection is Gemini CLI's graceful stop; the pump reports `exited`.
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
    const edit = p.toolCall.kind === "execute"
      ? pullRequestEditRefusal(p.toolCall.title, "gemini", p.sessionId, this.config.cwd) : null;
    if (edit) {
      const refusal = await edit;
      if (p.sessionId !== this.sessionId || this.stopped || this.turn !== turn || turn?.cancelling) {
        this.client.respond(id, cancelled);
        return;
      }
      if (refusal) {
        this.client.respondError(id, -32000, refusal);
        return;
      }
    }
    let rows: ReturnType<typeof permissionRows>;
    let prompt: string;
    try {
      rows = permissionRows(Array.isArray(p.options) ? p.options : []);
      prompt = permissionPrompt(p.toolCall);
    } catch (err) {
      this.client.respondError(id, -32602, `Mission Control could not read this permission request: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.turn?.accept();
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
        if (typeof update.currentModeId === "string") this.currentModeId = update.currentModeId;
        return;
      case "available_commands_update":
      case "session_info_update":
      case "config_option_update":
      case "user_message_chunk":
        return;
      default:
        break;
    }
    // Everything below is the agent working on a turn. Without one this is a stray frame
    // (Gemini CLI emits none outside a prompt), and it must not move a parked card.
    const turn = this.turn;
    if (!turn || turn.sessionId !== note.sessionId) return;
    turn.accept();
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (turn.chunks && update.content?.type === "text") turn.chunks.push(update.content.text);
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
        this.onToolCall(update);
        break;
      case "usage_update":
        return;
    }
    this.publish("working");
  }

  private onToolCall(call: AcpToolCall & { sessionUpdate: "tool_call" | "tool_call_update" }): void {
    if (typeof call.toolCallId !== "string") return;
    const known = this.tools.get(call.toolCallId);
    const title = call.title?.trim() || known?.title || "";
    const kind = call.kind ?? known?.kind;
    if (!known && this.tools.size >= TOOL_CALL_CAP) this.tools.delete(this.tools.keys().next().value!);
    this.tools.set(call.toolCallId, { title, kind });
    if (call.status === "completed" || call.status === "failed") {
      if (call.status === "completed") this.notePullRequest(title, kind, call);
      this.tools.delete(call.toolCallId);
      this.activity = null;
      return;
    }
    this.activity = toolActivity({ title, kind });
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
   * Send button lies. Resumable whenever Gemini CLI named the conversation.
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
      this.compaction.fail("The Gemini CLI process ended during compaction.");
      this.stopped = true;
      this.queue.length = 0;
      for (const key of this.pending.keys()) this.forget(key);
      this.out.emit({ kind: "exited", reason, resumable: this.sessionId !== null });
      this.out.end();
    }
  }

  private requireSession(): string {
    if (this.stopped) throw new Error("this Gemini CLI session's driver has stopped");
    if (!this.sessionId) throw new Error("this Gemini CLI session has not started yet");
    return this.sessionId;
  }
}

/**
 * How long `gemini --acp` may take to answer `initialize`.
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
  const base = `Gemini CLI: ${failure.message.replace(/[.\s]+$/, "")}`;
  const remedy = geminiFailureRemedy(failure.kind);
  return remedy ? `${base}. ${remedy}.` : base;
}

/**
 * Gemini CLI's `SdkSpec`: start (or resume) an embedded session.
 *
 * `deps` is the transport seam - a test hands in scripted frames and drives this exact code
 * with no `gemini` on the machine. Production takes the default, which is the only module
 * that spawns a subprocess.
 *
 * `answersRequests: true`: every tool, command and file permission Gemini CLI asks arrives as
 * a correlated `session/request_permission` the Attention Inbox and Foreman can answer.
 */
export function geminiSdkSpec(deps: GeminiSdkDeps = defaultGeminiSdkDeps): SdkSpec {
  return {
    answersRequests: true,
    async launch(opts: SdkLaunchOptions): Promise<LaunchedSdkSession> {
      // A Resident's pinned set (`mcpSelection`, mechanism `gemini-home-overlay`). Only the pinned
      // form: Gemini CLI has no measured way to start a resident on all of its native sources.
      const resident = opts.residentMcp ?? null;
      if (resident && resident.nativeSources !== "pinned") {
        throw new Error("Gemini CLI cannot start a resident on all of its native MCP sources");
      }
      const missionServer = opts.mcp?.serverName ?? null;
      // The environment the agent itself starts with, named values included, so the settings
      // layers checked and read here are the ones Gemini CLI will load (a named
      // `GEMINI_CLI_SYSTEM_SETTINGS_PATH`, for one).
      const agentEnv = geminiAcpEnv(process.env, opts.cwd, opts.stateHome, null, null, opts.namedEnvironment);
      if (resident) {
        const problem = geminiResidentMcpProblem({ cwd: opts.cwd, missionServer, names: resident.names, env: agentEnv });
        if (problem) throw new Error(`this resident's MCP servers cannot be pinned: ${problem}`);
      }
      // The native backstop: Gemini CLI's own compression, at the profile's threshold.
      const compressionThreshold = opts.residentCompaction ? opts.residentCompaction.threshold / 100 : null;
      const launch = prepareGeminiAcpLaunch({
        cwd: opts.cwd,
        stateHome: opts.stateHome,
        mcp: opts.mcp,
        extraDirs: opts.extraDirs,
        baseEnv: agentEnv,
      });
      // The private home carries the standing instructions in its global memory file, for a
      // Resident the settings copy without the operator's servers and with the backstop, and the
      // session's skill folder (`sessionSkills`, `home-overlay`) in its `.gemini/skills`. A
      // standing-only overlay that cannot be written falls back to the prose the caller composed,
      // and says so. One carrying a Resident's set or a skill folder cannot: without it the set is
      // not pinned, and the folder the caller already counted as delivered (required skills
      // included, `undeliveredSkillProblem`) would never reach the agent, so the launch fails as
      // a terminal launch does. ACP has no `/skills reload`, so the folder is read at launch,
      // relaunch and restore, each of which rebuilds this home.
      let standingMechanism: StandingInstructionsMechanism | undefined;
      let overlayEnv: Record<string, string> = {};
      const residentOverlay = resident !== null || compressionThreshold !== null;
      const sessionSkills = opts.sessionSkillsDir ?? null;
      if (opts.standingInstructions || residentOverlay || sessionSkills) {
        try {
          overlayEnv = prepareGeminiHomeOverlay({
            stateHome: opts.stateHome,
            standingInstructions: opts.standingInstructions,
            isolateMcp: resident !== null,
            compressionThreshold,
            sessionSkills,
          }).env;
          if (opts.standingInstructions) standingMechanism = "gemini-home-memory";
        } catch (err) {
          if (residentOverlay) throw new Error(`Gemini CLI's private home for this resident could not be written: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
          if (sessionSkills) throw new Error(`Gemini CLI's private home could not be written, so this session's skill folder cannot reach it: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
          console.warn("[sdk] gemini private home unavailable; standing instructions go as prose:", err);
          standingMechanism = "prompt-prefix";
        }
      }
      const args = resident ? [...launch.args, ...geminiResidentAllowlistArgs(missionServer, resident.names)] : launch.args;
      // An ACP server starts only in a trusted folder; a Resident's pinned set needs it even
      // when it carries no Mission server.
      const env = { ...launch.env, ...overlayEnv, ...(resident ? { [GEMINI_TRUST_WORKSPACE_ENV]: "true" } : {}) };
      let session: GeminiSdkSession | null = null;
      // One `gemini --acp`, initialized. The launch starts one; a compaction, and a Resident's
      // clear, start another with the same argv and environment.
      const start = async (): Promise<GeminiProcess> => {
        // Every start, not only the launch's: a compaction or a Resident's clear starts a new
        // process, and a workspace that gained a pinned server's name since would start it too.
        if (resident) {
          const problem = geminiResidentMcpProblem({ cwd: opts.cwd, missionServer, names: resident.names, env: agentEnv });
          if (problem) throw new Error(`this resident's MCP servers cannot be pinned: ${problem}`);
        }
        const transport = await deps.connect(args, opts.cwd, opts.stateHome, {
          ...(opts.childOwner ? { childOwner: opts.childOwner } : {}),
          ...(opts.namedEnvironment ? { namedEnvironment: opts.namedEnvironment } : {}),
          traceContext: opts.traceContext ?? null,
          workUnitId: opts.workUnitId ?? null,
          env,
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
          "Gemini CLI",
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
              `Gemini CLI speaks Agent Client Protocol version ${String(init?.protocolVersion)}, and Mission Control speaks version ${ACP_PROTOCOL_VERSION}`,
            );
          }
          return { client, pumping, init };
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
          throw new Error(`this Gemini CLI cannot connect to the resident's remote MCP server ${unsupported[0]} over Agent Client Protocol`);
        }
        return [...launch.mcpServers, ...geminiResidentAcpServers(resident.forStart())];
      };
      const first = await start();
      const config: LaunchConfig = {
        cwd: opts.cwd,
        model: opts.model,
        permissionMode: opts.permissionMode,
        imagesAccepted: first.init.agentCapabilities?.promptCapabilities?.image === true,
        mcpServers: [],
      };
      session = new GeminiSdkSession(first.client, first.pumping, config, { start, mcpServers, everyNewSession: resident !== null });
      if (standingMechanism) session.standingInstructionsMechanism = standingMechanism;
      const pump = session.pump();
      try {
        if (opts.resume && first.init.agentCapabilities?.loadSession !== true) {
          throw new Error("this Gemini CLI cannot reopen a saved conversation over the Agent Client Protocol");
        }
        config.mcpServers = mcpServers(first.init);
        await session.open(opts.resume);
        session.bind();
        // Turn one, awaited to acceptance: a dispatch whose intent Gemini never took must FAIL
        // rather than come back as a card sitting idle with its task marked running. A resume
        // sends no intent - the conversation already holds it. The standing block is in the
        // overlay's memory when that channel held; only when it fell back is the caller's prose
        // sent instead: turn one with the block composed in, or the block alone on a resume.
        const turnOne = standingMechanism === "prompt-prefix" ? opts.standingInstructionsPrompt : opts.prompt;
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
