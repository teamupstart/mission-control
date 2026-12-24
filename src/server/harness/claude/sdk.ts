import { injectionFingerprint } from "../../injections.ts";
import { LiveRunDraining } from "../../live-run.ts";
import { cumulativeUsageBaseline, cumulativeUsageDelta as claudeUsageDelta } from "../../sdk/cumulative-usage.ts";
export { cumulativeUsageDelta as claudeUsageDelta } from "../../sdk/cumulative-usage.ts";
import { resolveTranscriptPath } from "./transcript.ts";
import { RemoteTurnTracker } from "./remote-turn.ts";
import { CompactionCompletion } from "../compaction.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { defaultWindowForModel } from "@shared/model.ts";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  PaneOption,
  PermissionMode,
  RateLimits,
  RateLimitWindow,
  SdkSendDisposition,
  SessionRequestQuestion,
  ThinkingLevel,
} from "@shared/types.ts";
import { opensPullRequest, pullRequestUrlsIn } from "@shared/pr-command.mjs";
import { pullRequestEditRefusal } from "@shared/hook-bridge.mjs";
import { REMOTE_INBOX_TOOLS, remoteApprovalRelay } from "@shared/remote-inbox.ts";
import type {
  SdkEvent,
  ResidentMcpEntry,
  SdkLaunchOptions,
  LaunchedSdkSession,
  RemoteApprovalGate,
  SdkRemoteControlResult,
  SdkRemoteTurn,
  SdkSessionHandle,
  SdkSpec,
  SdkTurn,
  SdkTurnFailure,
  SdkUsage,
  SessionRequest,
  SessionRequestAnswer,
} from "../types.ts";
import { claudeProviderFailure, isContextExhaustion, isPromptOverflow, isProviderCapacityMessage, isUsageExhaustion } from "../../llm/provider-failure.ts";
import {
  estimateRequestFit,
  preflightOutcome,
  toolNameTokens,
  withOpening,
  providerOverflowFigures,
  turnOverflowMessage,
  type ContextFit,
  type UnmeasuredConnector,
  type ContextFixPlace,
  type ProviderOverflowFigures,
} from "@shared/context-fit.ts";
import { estimateCopilotTokens } from "@shared/copilot.ts";
import type { SessionContextNotice } from "@shared/types.ts";
import type { LlmSpendModelUsage } from "@shared/llm-spend.ts";
import { claudeEnvelopeModels, claudeEnvelopeTurnId } from "./envelope.ts";
import type {
  ClaudeSdkContextUsage,
  ClaudeSdkMcpStatus,
  ClaudeSdkDeps,
  ClaudeSdkQuery,
  ClaudeSdkQueryOptions,
  ClaudeSdkMessage,
  ClaudeSdkPermissionMode,
  ClaudeSdkPermissionResult,
  ClaudeSdkPermissionUpdate,
  ClaudeSdkRemoteControlResponse,
  ClaudeSdkUsageResponse,
  ClaudeSdkUsageWindow,
  ClaudeSdkUserMessage,
} from "./sdk-types.ts";
import { defaultClaudeSdkDeps } from "./sdk-deps.ts";
import {
  REMOTE_CONTROL_SDK_MISSING,
  REMOTE_CONTROL_TIMEOUT_MESSAGE,
  REMOTE_CONTROL_TIMEOUT_MS,
} from "@shared/remote-control.ts";
import { boundedAuthDetail, claudeAuthProblem, isClaudeAuthFailureText } from "./auth-diagnosis.ts";
import { withAgentTraceContext } from "../../agent-trace-context.ts";
import { withWorkUnit } from "../../agent-work-unit.ts";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import { CLAUDE_PROJECTS_DIR } from "./project-dir.ts";
import { EventStream } from "../../sdk/event-stream.ts";
import { remoteControlGuidance, sdkAskChannel } from "../../ask-channel-prompt.ts";
import { SubagentEmitter } from "../../sdk/subagent-emitter.ts";
import {
  claudeSubagentSummary,
  emptyClaudeSubagents,
  foldClaudeSubagents,
  isClaudeSubagentFrame,
  observeClaudeSubagentFrame,
  type ClaudeSubagentState,
} from "./subagents.ts";

// Claude Code, driven EMBEDDED - the `@anthropic-ai/claude-agent-sdk` behind `SdkSpec`.
//
// This is the write path and the state path for a session the daemon RUNS. The read path
// is untouched: the subprocess writes the same `~/.claude/projects/<cwd>/<id>.jsonl` the
// interactive CLI writes, so `claudeTranscript` and the transcript SSE stream keep working
// through `transcriptPath` with no arm of their own. That is the whole reason `bound` carries
// a path at all.
//
// ## What this module is allowed to know
//
// The SDK's vocabulary stops here. Everything above `SdkSessionHandle` speaks `SdkEvent`
// and `SessionRequest`, which is what lets the supervisor, the registry and the routes stay
// harness-neutral - the same split `transcript.ts` makes between "which file" and "what a
// line means". A second driver (Codex's app-server, pi's JSONL) is another module of this
// shape, not a branch inside this one.
//
// ## The seam
//
// `ClaudeSdkDeps.query` is this file's `PaneDeps.pane`: a factory a test replaces with a
// scripted message stream, so the REAL adapter - every projection, every answer mapping,
// the pending-request bookkeeping - is exercised without a `claude` binary on the machine.
// The default (`sdk-deps.ts`) is the only place that imports the vendor package, so a test
// never pays its 4MB load either.

/**
 * A permission ask, as three rows.
 *
 * These labels are the wire contract of the answer: `/select-option` echoes the label back
 * and the supervisor verifies it with the same `optionRowMiss` rule the pane path uses, so
 * changing a spelling here invalidates an ask that is already on someone's screen. That is
 * survivable (the answer is refused with a 409 and the human clicks again) but it is not
 * free, so they are named once, here.
 */
const ALLOW_LABEL = "Yes";
const ALLOW_ALWAYS_LABEL = "Yes, and don't ask again";
const DENY_LABEL = "No";

/** The plan-approval rows. `ExitPlanMode` is a permission ask with a different question. */
const PLAN_APPROVE_LABEL = "Yes, proceed";
const PLAN_KEEP_LABEL = "No, keep planning";

/**
 * The tools whose permission callback is NOT a permission question.
 *
 * `AskUserQuestion` is the agent asking its human something, and `ExitPlanMode` is it
 * asking to start work - both arrive through `canUseTool` because that is the only channel
 * the SDK has, and both would read as "Claude wants to use a tool" if this file did not
 * say otherwise.
 */
const ASK_USER_QUESTION = "AskUserQuestion";
const EXIT_PLAN_MODE = "ExitPlanMode";

function sdkUsageWindow(window: ClaudeSdkUsageWindow | null | undefined): RateLimitWindow | null {
  if (
    !window ||
    typeof window.utilization !== "number" ||
    !Number.isFinite(window.utilization) ||
    window.utilization < 0 ||
    window.utilization > 100 ||
    typeof window.resets_at !== "string"
  ) return null;
  const resetMs = Date.parse(window.resets_at);
  if (!Number.isFinite(resetMs)) return null;
  return {
    usedPercentage: window.utilization,
    resetsAt: Math.floor(resetMs / 1000),
  };
}

/** Structured SDK `/usage` response -> the same two-window shape statusLine reports. */
export function claudeSdkRateLimits(
  usage: ClaudeSdkUsageResponse,
  now = Date.now(),
): RateLimits | null {
  if (!usage.rate_limits_available || !usage.rate_limits) return null;
  const fiveHour = sdkUsageWindow(usage.rate_limits.five_hour);
  // A seven-day-only reading tells the registry the account has no five-hour limit, so a
  // five-hour window that is present but unreadable rejects the whole reading instead.
  if (usage.rate_limits.five_hour != null && !fiveHour) return null;
  const sevenDay = sdkUsageWindow(usage.rate_limits.seven_day);
  if (!fiveHour && !sevenDay) return null;
  return { fiveHour, sevenDay, updatedAt: now };
}

/**
 * The permission modes this driver can ask the SDK for.
 *
 * Claude's six, and not the four Codex profiles that share our `PermissionMode` union: a
 * mode this CLI has never heard of is dropped rather than passed through, because the SDK
 * validates the value and a rejected launch is a dispatch that fails for a reason no
 * operator typed. Spelled as Claude's OWN tokens, which is why `default` is `default` here
 * and `manual` in `PermissionModeSpec.launchArgs` - the flag and the control protocol
 * disagree about that one word, and both spellings are the vendor's.
 */
const SDK_PERMISSION_MODES: readonly ClaudeSdkPermissionMode[] = [
  "default",
  "acceptEdits",
  "bypassPermissions",
  "plan",
  "dontAsk",
  "auto",
];

export function sdkPermissionMode(mode: PermissionMode | null): ClaudeSdkPermissionMode | null {
  const known = SDK_PERMISSION_MODES.find((m) => m === mode);
  return known ?? null;
}

/**
 * Where a bound session's transcript is, derived rather than reported.
 *
 * The SDK does not hand back the path it writes, so this reconstructs Claude's documented
 * layout - the same derivation `resolveTranscriptPath` falls back to for a session whose
 * hook predates transcript reporting. It is a DERIVATION, so it returns null when the file
 * is not there yet rather than a path that might never exist: `resolveTranscriptPath` will
 * find it from `agentSessionId` on the next read either way, and a wrong path recorded on
 * the session is one the fallback can never correct.
 */
export function claudeSdkTranscriptPath(
  cwd: string,
  agentSessionId: string,
  projectsDir: string = CLAUDE_PROJECTS_DIR,
): string | null {
  return resolveTranscriptPath({ cwd, agentSessionId, transcriptPath: null }, projectsDir);
}

/**
 * A pending `canUseTool` call: the rows we showed, and the resolver holding the tool.
 *
 * Held rather than answered inline because that IS the feature - the SDK blocks the agent
 * until this promise settles, which is what turns "a menu is on a screen somewhere" into
 * "the turn is waiting for a human". Nothing times it out: a permission prompt has no park
 * deadline in the CLI either, and inventing one here would resume an agent on a decision
 * nobody made.
 */
interface Pending {
  request: SessionRequest;
  /** The tool's own input, so a question answer can be returned as `updatedInput`. */
  input: Record<string, unknown>;
  /** `suggestions` from the SDK - what "don't ask again" would actually persist. */
  suggestions: readonly ClaudeSdkPermissionUpdate[];
  resolve: (result: ClaudeSdkPermissionResult) => void;
}

/** Turn one `AskUserQuestion` input into the questions a card can draw. */
export function askUserQuestions(input: Record<string, unknown>): SessionRequestQuestion[] {
  const raw = Array.isArray(input.questions) ? input.questions : [];
  const out: SessionRequestQuestion[] = [];
  for (const q of raw) {
    if (!q || typeof q !== "object") continue;
    const rec = q as Record<string, unknown>;
    const question = typeof rec.question === "string" ? rec.question : "";
    if (!question) continue;
    const options: PaneOption[] = [];
    for (const o of Array.isArray(rec.options) ? rec.options : []) {
      if (!o || typeof o !== "object") continue;
      const orec = o as Record<string, unknown>;
      const label = typeof orec.label === "string" ? orec.label.trim() : "";
      if (!label) continue;
      const detail = typeof orec.description === "string" ? orec.description.trim() : "";
      options.push({ number: options.length + 1, label, ...(detail ? { detail } : {}) });
    }
    if (options.length === 0) continue;
    out.push({
      question,
      ...(typeof rec.header === "string" && rec.header ? { header: rec.header } : {}),
      options,
      ...(rec.multiSelect === true ? { multiSelect: true } : {}),
    });
  }
  return out;
}

/**
 * The sentence a permission ask leads with.
 *
 * The bridge's own `title` when it rendered one ("Claude wants to read foo.txt"), because
 * it is the sentence the interactive CLI would have shown and this card is standing in for
 * that screen. Reconstructed from the tool name only when it did not - never from the raw
 * input, which for a `Write` is a whole file body.
 */
export function permissionPrompt(
  toolName: string,
  input: Record<string, unknown>,
  meta: { title?: string; description?: string },
): string {
  const head = meta.title?.trim() || `Claude wants to use ${toolName}`;
  const command = typeof input.command === "string" ? input.command.trim() : "";
  const detail = meta.description?.trim() || command;
  return detail ? `${head}\n\n${detail}` : head;
}

/**
 * A `content` block list for a turn: the text, then one image block per attachment.
 *
 * Base64 rather than a path, because the subprocess is handed the CONTENT: an upload lives
 * under the daemon's state dir and a sandboxed agent has no reason to be able to read it.
 * An attachment we cannot read is dropped with a warning rather than failing the send - the
 * text is the turn, and a missing screenshot must not swallow it.
 */
function turnContent(turn: SdkTurn): unknown {
  const images = turn.images ?? [];
  if (images.length === 0) return turn.text;
  const blocks: unknown[] = [];
  for (const image of images) {
    try {
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: image.mediaType ?? "image/png",
          data: readFileSync(image.path).toString("base64"),
        },
      });
    } catch (err) {
      console.warn(
        `[sdk] could not attach ${image.path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // Text last, mirroring how the interactive composer sends a pasted image followed by the
  // sentence about it - the model reads the instruction after the thing it refers to.
  // An image-only message has no words, and the API refuses an empty text block.
  if (turn.text.trim()) blocks.push({ type: "text", text: turn.text });
  return blocks;
}

/**
 * An async queue of user messages: the streaming-input side of a live session.
 *
 * `query()` takes an `AsyncIterable`, and a session that accepts follow-up turns is one
 * whose iterable never ends until we end it. This is that iterable - a mailbox, not a
 * generator over a fixed list - and `push` accepting the message without throwing is what
 * makes `send()` an ACK rather than a hope. Acceptance while a turn is active means FIFO
 * queueing, which `send()` now reports instead of pretending it is already a transcript turn.
 */
class TurnStream {
  private queued: ClaudeSdkUserMessage[] = [];
  private waiting: ((m: IteratorResult<ClaudeSdkUserMessage>) => void) | null = null;
  private closed = false;

  push(message: ClaudeSdkUserMessage): void {
    if (this.closed) throw new Error("this session's input stream is closed");
    const waiter = this.waiting;
    if (waiter) {
      this.waiting = null;
      waiter({ value: message, done: false });
      return;
    }
    this.queued.push(message);
  }

  /** Whether a pushed message is still waiting for the CLI to read it. */
  hasQueued(): boolean {
    return this.queued.length > 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const waiter = this.waiting;
    if (waiter) {
      this.waiting = null;
      waiter({ value: undefined as never, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<ClaudeSdkUserMessage> {
    for (;;) {
      const next = this.queued.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.closed) return;
      const message = await new Promise<IteratorResult<ClaudeSdkUserMessage>>((resolve) => {
        this.waiting = resolve;
      });
      if (message.done) return;
      yield message.value;
    }
  }
}

/**
 * One embedded Claude session.
 *
 * Everything the supervisor can do to it is a method on `SdkSessionHandle`; everything it
 * learns arrives on `events`. The class exists rather than a closure because the pending
 * request map, the turn stream and the query object all have to outlive `launch()`.
 */
class ClaudeSdkSession implements SdkSessionHandle {
  acceptedPromptFingerprint: string | null = null;
  private readonly pending = new Map<string, Pending>();
  private readonly out = new EventStream();
  private turns = new TurnStream();
  private query: ClaudeSdkQuery | null = null;
  private latestQueryStart?: Promise<ClaudeSdkQuery | null>;
  private priorQueryClosure: Promise<void> | undefined = Promise.resolve();
  private queryPump: Promise<void> | null = null;
  /** The current query ended after an auth failure but remains the stale recovery source. */
  private queryEnded = false;
  private relaunch: (
    prompt: AsyncIterable<ClaudeSdkUserMessage>,
    resume: string,
    modelOverride: string | null,
    onFailedStartClosure: (closed: Promise<void>) => void,
  ) => Promise<ClaudeSdkQuery> = async () => {
    throw new Error("this Claude SDK session cannot be relaunched");
  };
  /** The stale process being drained before a fresh one resumes this conversation. */
  private recoveringQuery: ClaudeSdkQuery | null = null;
  /** Set by the provider's structured failure and spent by the next accepted user turn. */
  private authenticationFailed = false;
  /** One shared replacement boundary for every send that arrives while credentials reload. */
  private authenticationRecovery: Promise<void> | null = null;
  private agentSessionId: string | null = null;
  /** The actual model reported by Claude's init frame, retained across a /clear rebind. */
  private modelId: string | null = null;
  /** An accepted live selection must outlive the query, independently of init metadata. */
  private modelOverride: string | null = null;
  /**
   * The preceding conversation-to-date usage snapshot, used to recover one turn's delta.
   *
   * Claude's streaming-input SDK keeps one `query()` alive across turns. Every `result`
   * repeats the totals for that conversation, so sending those snapshots straight to the
   * append-only ledger makes turn two include turn one again, turn three include both, and
   * so on. Retaining the last snapshot here keeps that vendor-specific counter behavior at
   * the adapter boundary for live deltas. The Registry also receives the raw snapshot
   * so its atomic ledger checkpoint can account across driver and daemon replacements.
   */
  private cumulativeUsage: SdkUsage | null = null;
  /**
   * Tool ids whose Bash input opened a pull request, awaiting the URL its output prints.
   *
   * Two halves of one fact, and both are required: the COMMAND is the authorship evidence
   * `adoptPr` accepts (`prUrl` alone is what `gh pr view` also trips), and the URL is what
   * there is to adopt. Keyed by tool id so a `gh pr create` and an unrelated `gh pr view`
   * in the same turn cannot lend each other their halves.
   */
  private readonly prPending = new Set<string>();
  /** Asked before every tool call (`SdkLaunchOptions.refuseToolCall`); set once at launch. */
  refuseToolCall: ((toolName: string) => string | null) | null = null;
  /** The phone inbox's approval gate (`SdkLaunchOptions.remoteApprovals`); set once at launch. */
  remoteApprovals: RemoteApprovalGate | null = null;
  /** Armed by `clearContext`, spent by the next `bind` - see both for why it must exist. */
  private clearing = false;
  /**
   * Whether the CLI is running a turn right now.
   *
   * Deliberately a boolean rather than a count of turns owed a `result`. Claude Code does
   * not hold a mid-turn message for a separate next turn: it folds it into the turn already
   * running, as a `queued_command` attachment on that turn, and emits ONE `result` for the
   * whole thing. A counter that reserved a completion per accepted message therefore drifted
   * up by one every time a message arrived mid-turn and never came back down - which wedged
   * `sendIfIdle` closed for the life of the session, so Mission Control's outbox released
   * every human message with "The agent became busy before delivery" against a session that
   * had been idle for hours.
   *
   * With one bit there is nothing to drift. Both edges are OBSERVATIONS of the vendor stream
   * rather than predictions about it: a `result` frame means the CLI stopped, and an
   * `assistant` frame means it is going again. That second edge is what makes the value
   * self-correcting - a turn we failed to notice starting re-arms this on its first frame,
   * where the old counter had no path back to zero at all.
   */
  private turnActive = false;
  /**
   * The capacity failure the running turn's own API-error message reported, held until the
   * `result` that closes the turn. Claude Code reports the error on an assistant frame and
   * closes the turn on the next `result`, so the two have to be joined here.
   */
  private turnFailure: SdkTurnFailure | null = null;
  /**
   * The latest measurement of this session's request (`claudeContextFit`): taken by the start
   * preflight, or after a turn the provider refused when no preflight ran. Read by every refused
   * turn's message, because Claude Code explains only the first refusal of a conversation.
   */
  contextFit: ContextFit | null = null;
  /** Where the operator fixes an overflow, from the launch's preflight. */
  contextPlace: ContextFixPlace | null = null;
  /**
   * Mission Control's own server for this launch, left out of the connectors every measurement
   * names (`claudeContextFit`): its tokens count, but it is never advice to remove.
   */
  missionServer: string | null = null;
  /** The standing instructions this launch carries, so a measurement can name their share. */
  standingInstructions: string | null = null;
  /** Whether the launch's opening has been handed to the CLI, so a later check never adds it twice. */
  openingSent = false;
  /** The figures the first refusal of this conversation spelled out, for the bare ones after it. */
  private overflowFigures: ProviderOverflowFigures | null = null;
  /** Turns handed to the CLI so far, the opening included. */
  private turnsGiven = 0;
  /** A measurement after a refused turn is already on its way. */
  private overflowMeasuring = false;
  /**
   * A refusal that ended while a measurement was out, by the turn count it ended at: measured
   * once that one settles, only if it is still the latest turn.
   */
  private overflowMeasureAgain: number | null = null;
  /** Turns the CLI has closed, so a late measurement can tell whether a turn ended since. */
  private turnsEnded = 0;
  /**
   * Set once the start preflight restarted this session with Mission Control's server alone,
   * and held by every relaunch of it: a system resident whose connectors would not fit.
   */
  missionOnly = false;
  /** The notice that restart reported, re-sent by every later start of the session. */
  droppedNotice: SessionContextNotice | null = null;
  /** What the latest start's preflight counted as sent before any conversation. */
  contextFixedTokens: number | undefined = undefined;
  /** Serialize the experimental control so a slow older reading cannot land after a newer one. */
  private rateLimitRefresh: Promise<void> = Promise.resolve();
  /**
   * What the operator asked of Remote Control, held across every query this session object owns
   * (`remoteControlStarted` re-enables on each), and seeded by a relaunch (`restoreRemoteControl`). `bridgeId` is
   * the remote session a later query reattaches; `url` is the operator's private link.
   */
  private remote: { wanted: boolean; name: string; bridgeId: string | null; url: string | null } = {
    wanted: false, name: "", bridgeId: null, url: null,
  };
  /** Bumped by every operator change, so the answer to an earlier request never overrides a later one. */
  private remoteGeneration = 0;
  /**
   * Set when the last operator request failed or timed out, so this object cannot know whether the
   * CLI holds a remote session open; the next disable then asks the CLI rather than assuming off.
   */
  private remoteUncertain = false;
  /**
   * Disables sent and not yet answered. A disable that arrives meanwhile (a session end over an
   * operator's off) asks the CLI itself rather than reading the cleared state as already off.
   */
  private remoteClosing = 0;
  /**
   * Remote sessions this object let go of to a resident's replacement run (`releaseRemoteControl`).
   * A late answer to an enable of this object's on one of them leaves it open: it is not this
   * session's to close.
   */
  private transferredBridges = new Set<string>();
  /** How long one enable may take (`ClaudeSdkDeps.remoteControlTimeoutMs`). */
  remoteControlTimeoutMs = REMOTE_CONTROL_TIMEOUT_MS;
  /**
   * Which turns a Remote Control prompt started (plan section 4): every frame this driver writes
   * is recorded in it, so a `command_lifecycle` frame naming any other command is the phone's.
   */
  private readonly remoteTurns = new RemoteTurnTracker({
    emit: (event) => { if (!this.stopped) this.out.emit(event); },
    transcriptPath: () => this.agentSessionId ? claudeSdkTranscriptPath(this.cwd, this.agentSessionId) : null,
  });
  private stopped = false;
  /**
   * This CLI process's background sub-agents, and the coalescing door their summary leaves
   * through. Per process: the CLI's live task set starts empty whenever it (re)starts.
   */
  private subagents: ClaudeSubagentState = emptyClaudeSubagents();
  private readonly subagentEvents = new SubagentEmitter((subagents) =>
    this.out.emit({ kind: "subagents", subagents }),
  );

  /**
   * Closes the turn an `authentication_failed` frame opened when no `result` follows it.
   * Armed by that frame; disarmed by the turn's `result`, a later healthy frame, or the end.
   */
  private authenticationStall: ReturnType<typeof setTimeout> | null = null;
  /**
   * The query whose auth-failed turn the driver closed itself. Its late `result`, if one
   * ever comes, describes a turn already reported done and must not be reported again.
   */
  private authenticationClosedTurn: ClaudeSdkQuery | null = null;
  /**
   * What each process's own stream said when it could not authenticate, by query. Read by the
   * start check, whose MCP verdict would otherwise blame a server an unauthenticated process
   * never got far enough to report. Kept per query so a replacement is judged on its own
   * output, never on the failure that caused it to be started.
   */
  private readonly startAuthFailures = new WeakMap<ClaudeSdkQuery, string>();
  /**
   * Settles, per query, once its process has said how its first turn went: an authentication
   * failure, a healthy assistant answer, a `result`, or the end of its stream. A start check about
   * to refuse waits on this, bounded, so a failure frame that lands after the servers were read
   * still names the login.
   */
  private readonly startOutcomes = new WeakMap<ClaudeSdkQuery, { settled: Promise<void>; settle: () => void }>();
  /** The check every start of this session is held to (`configureStartCheck`), or none. */
  private startCheck: ((query: ClaudeSdkQuery, observed: ClaudeStartObservation) => Promise<void>) | null = null;

  constructor(
    private readonly cwd: string,
    private readonly resumedConversation: string | null,
    private readonly authTiming: ClaudeAuthTiming = DEFAULT_AUTH_TIMING,
  ) {}

  /** Note the first authentication failure a process reported about itself. */
  private noteStartAuthFailure(query: ClaudeSdkQuery, text: string): void {
    if (!this.startAuthFailures.has(query)) {
      this.startAuthFailures.set(query, boundedAuthDetail(text) || "Claude Code could not authenticate");
    }
    this.settleStartOutcome(query);
  }

  private startOutcome(query: ClaudeSdkQuery): { settled: Promise<void>; settle: () => void } {
    let outcome = this.startOutcomes.get(query);
    if (!outcome) {
      let settle: () => void = () => {};
      const settled = new Promise<void>((resolve) => { settle = resolve; });
      outcome = { settled, settle };
      this.startOutcomes.set(query, outcome);
    }
    return outcome;
  }

  private settleStartOutcome(query: ClaudeSdkQuery): void {
    this.startOutcome(query).settle();
  }

  /** Hold every start of this session - the launch and each relaunch - to `check`. */
  configureStartCheck(check: (query: ClaudeSdkQuery, observed: ClaudeStartObservation) => Promise<void>): void {
    this.startCheck = check;
  }

  /**
   * Run the start check on a query that is already attached, so its pump is reading the
   * process's own output and the check can see an authentication failure in it. A refusal ends
   * the session with the check's reason BEFORE the process is closed: closing first would let the
   * pump end the session with a generic reason of its own. A replacement recovery may retain
   * a drain-refused query for daemon shutdown; an initial unadopted launch still closes it.
   */
  async checkStart(query: ClaudeSdkQuery, retainOnDrain = false): Promise<void> {
    if (!this.startCheck) return;
    try {
      await this.startCheck(query, {
        authFailure: () => this.startAuthFailures.get(query) ?? null,
        outcome: this.startOutcome(query).settled,
      });
    } catch (error) {
      // Timed refusal ends admission, not ownership. Shutdown still owns this query.
      if (retainOnDrain && error instanceof LiveRunDraining) throw error;
      this.finish(error instanceof Error ? error.message : String(error));
      await query.return(undefined).catch(() => {});
      throw error;
    }
  }

  get runtimeClosed(): Promise<void> | undefined {
    if (!this.stopped || !this.priorQueryClosure || !this.latestQueryStart) return undefined;
    // Stop can win while a replacement is starting. The start promise also waits
    // for children abandoned by a rejected constructor before it supplies closure.
    const latestClosed = this.latestQueryStart.then(query => {
      if (!query) return;
      const closed = query.runtimeClosed;
      if (!closed) throw new Error("Claude query has no runtime closure evidence");
      return closed;
    });
    return Promise.all([this.priorQueryClosure, latestClosed]).then(() => {});
  }

  get recoveryProcessId(): number | null {
    return this.authenticationRecovery ? null : this.query?.recoveryProcessId ?? null;
  }

  get events(): AsyncIterable<SdkEvent> {
    return this.out;
  }

  /**
   * Hand a turn to the CLI, and say what it did with it.
   *
   * `steered` rather than `queued` when a turn is already running, because that is what
   * Claude Code actually does with the message - the same thing Codex reports for
   * `turn/steer`. The distinction is not cosmetic: the supervisor releases its pessimistic
   * one-completion reservation on `steered` and holds it on `queued`, so calling a steer a
   * queue leaves the supervisor waiting for a second `result` the CLI will never send.
   */
  async send(turn: SdkTurn, assertCanSubmit?: () => void): Promise<SdkSendDisposition> {
    if (this.stopped) throw new Error("this session's driver has stopped");
    await this.recoverIfAuthenticationFailed();
    const steering = this.turnActive;
    this.acceptTurn(turn, assertCanSubmit);
    return steering ? "steered" : "started";
  }

  private readonly compaction = new CompactionCompletion();
  compact = async (focus: string) => {
    if (this.turnActive) throw new Error("Cannot compact a busy session.");
    const completed = this.compaction.begin(() => this.interrupt());
    // Not awaited, for the same reason as Codex: acceptance that never settles must not keep
    // the stall bound's rejection from the caller.
    void this.sendIfIdle({ text: `/compact ${focus}`.trim() }).then(
      (accepted) => { if (!accepted) this.compaction.fail("The driver refused compaction while busy."); },
      (error: unknown) => this.compaction.fail(String(error)),
    );
    return completed;
  };

  async sendIfIdle(turn: SdkTurn, assertCanSubmit?: () => void): Promise<"started" | null> {
    if (this.stopped) throw new Error("this session's driver has stopped");
    await this.recoverIfAuthenticationFailed();
    if (this.turnActive) return null;
    this.acceptTurn(turn, assertCanSubmit);
    return "started";
  }

  /** Join or begin the sole process replacement caused by the current auth failure. */
  private async recoverIfAuthenticationFailed(): Promise<void> {
    let recovery = this.authenticationRecovery;
    if (!recovery) {
      if (!this.authenticationFailed) return;
      recovery = this.recoverAuthentication();
      this.authenticationRecovery = recovery;
    }
    try {
      await recovery;
    } finally {
      if (this.authenticationRecovery === recovery) this.authenticationRecovery = null;
    }
  }

  /**
   * Replace only the Claude subprocess after an authentication failure.
   *
   * Claude loads its account credentials when the process starts. A `/login` completed in
   * another terminal updates those credentials on disk, but the streaming SDK query keeps
   * the old process alive and therefore keeps the stale account state. Close that process's
   * input, wait until it has released the conversation file, then resume the SAME native
   * conversation. One failed process causes one shared relaunch, and callers that overlap
   * join that boundary before normal started/steered/idle dispatch resumes. If the operator
   * has not logged in yet, the replacement reports authentication failure again and the
   * following turn may retry without an automatic loop.
   */
  private async recoverAuthentication(): Promise<void> {
    const stale = this.requireQuery();
    const draining = this.queryPump;
    if (!this.agentSessionId) {
      const reason = "Claude authentication failed before this conversation could be resumed";
      this.finish(reason);
      throw new Error(reason);
    }

    this.recoveringQuery = stale;
    this.disarmAuthenticationStall();
    this.turns.close();
    // Closing the input is the polite ending, and the one that lets a CLI still finishing up
    // release the conversation file itself. A process that has stopped making progress - the
    // reason this recovery exists - may never act on it, so the wait is bounded and the SDK
    // is then asked to stop the subprocess outright.
    if (!(await settlesWithin(draining, this.authTiming.drainMs))) {
      console.warn(
        `[claude-sdk] stale process for ${this.agentSessionId} did not exit after its input closed; stopping it`,
      );
      // Deferred so a transport that throws synchronously (already torn down) counts as
      // settled instead of escaping and aborting the relaunch this recovery exists for.
      await settlesWithin(Promise.resolve().then(() => stale.return(undefined)), this.authTiming.drainMs);
      if (!(await settlesWithin(draining, this.authTiming.drainMs))) {
        console.warn(`[claude-sdk] stale process for ${this.agentSessionId} has not drained; resuming anyway`);
      }
    }
    if (this.stopped) throw new Error("this session's driver has stopped");

    this.turns = new TurnStream();
    this.authenticationFailed = false;
    this.turnActive = false;
    // The stale process's turn is over, a Remote Control one included.
    this.remoteTurns.reset();
    // Resuming the same conversation retains its cumulative counters and baseline.
    try {
      const staleClosure = stale.runtimeClosed;
      this.priorQueryClosure = this.priorQueryClosure && staleClosure
        ? Promise.all([this.priorQueryClosure, staleClosure]).then(() => {})
        : undefined;
      let failedClosure: Promise<void> | undefined;
      const start = this.relaunch(this.turns, this.agentSessionId, this.modelOverride, closed => { failedClosure = closed; });
      this.latestQueryStart = start.catch(async () => { await failedClosure; return null; });
      const fresh = await start;
      if (this.stopped) {
        await fresh.return(undefined);
        throw new Error("this session's driver has stopped");
      }
      // The replacement process starts with no live tasks; the stale one's agents died with it.
      // Reset only now, in the same synchronous step as `attach`: until then the stale process
      // is still the attached query and its pump keeps feeding task frames, which would refill
      // a summary cleared any earlier.
      this.setSubagents(emptyClaudeSubagents());
      this.attach(fresh);
      // Attached first, so the replacement's own output - an authentication failure included -
      // is read while it is checked, exactly as the first start's is.
      await this.checkStart(fresh, true);
      // A new process has no Remote Control of its own: reattach the remote session (D5).
      this.remoteControlStarted();
    } catch (error) {
      if (error instanceof LiveRunDraining) {
        // No new turn was accepted. Keep the query owned, including an already-started
        // replacement, so daemon shutdown suspends rather than evicts the conversation.
        this.authenticationFailed = true;
      } else {
        this.finish(error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  }

  private acceptTurn(turn: SdkTurn, assertCanSubmit?: () => void): void {
    // Every frame carries an id this driver knows, so the CLI's lifecycle frames for it are never
    // read as a Remote Control prompt (`remoteTurns`).
    const uuid = turn.clientMessageId ?? randomUUID();
    const message: ClaudeSdkUserMessage = {
      type: "user",
      message: { role: "user", content: turnContent(turn) },
      uuid,
      parent_tool_use_id: null,
      ...(this.agentSessionId ? { session_id: this.agentSessionId } : {}),
    };
    assertCanSubmit?.();
    this.turnsGiven += 1;
    this.remoteTurns.noteSent(uuid);
    this.turns.push(message);
    this.turnActive = true;
    // Accepting a turn IS the transition to working, and saying so here rather than waiting
    // for the first assistant frame is what keeps the card honest during the seconds a
    // model spends thinking before it emits anything. `turn_done` is the other end.
    this.out.emit({ kind: "state", state: "working", activity: null });
    // The operator's turn, specifically: a finished agent's own notification can start a
    // parent turn by itself, and folding there would hide a result nobody has seen yet.
    this.setSubagents(foldClaudeSubagents(this.subagents));
  }

  private setSubagents(next: ClaudeSubagentState): void {
    if (next === this.subagents) return;
    this.subagents = next;
    this.subagentEvents.update(claudeSubagentSummary(next));
  }

  async interrupt(): Promise<void> {
    const receipt = await this.query?.interrupt();
    // Reported, never acted on - see `ClaudeSdkInterruptReceipt`. Nothing in this daemon
    // puts work into the CLI's own queue, so a survivor here means something did, and the
    // operator who pressed stop is about to watch it start anyway.
    const stillQueued = receipt?.still_queued ?? [];
    if (stillQueued.length > 0) {
      console.warn(
        `[claude-sdk] interrupt left ${stillQueued.length} queued command(s) on ${this.agentSessionId ?? "an unbound session"}: ${stillQueued.join(", ")}`,
      );
    }
  }

  /**
   * Resolve the callback a pending request is holding.
   *
   * Refuses an unknown id rather than resolving something else, and refuses a LABEL that
   * does not match the row it names - the same `optionRowMiss` rule the pane walk applies
   * before its Enter, and for the same reason: a number is a position on a list the caller
   * may have re-read since, and answering the wrong row of a permission prompt is how an
   * agent gets told to do something nobody approved.
   */
  async answer(requestId: string, answer: SessionRequestAnswer): Promise<void> {
    const held = this.pending.get(requestId);
    if (!held) throw new Error(`no pending request ${requestId} on this session`);
    const result = this.resultFor(held, answer);
    this.pending.delete(requestId);
    held.resolve(result);
    this.out.emit({ kind: "request_resolved", requestId });
  }

  private resultFor(held: Pending, answer: SessionRequestAnswer): ClaudeSdkPermissionResult {
    if (answer.kind === "text") {
      // Prose on a permission ask is a deny WITH a message, which the pane path cannot
      // express at all: a menu has no free-text row, so a human with a reason had to pick
      // "No" and then type into the composer afterwards.
      return { behavior: "deny", message: answer.text };
    }
    if (answer.kind === "form") {
      const questions = held.request.questions ?? [];
      if (questions.length === 0) throw new Error("this request is not a form");
      const answers: Record<string, string> = {};
      for (const one of answer.answers) {
        const question = questions.find((q) => q.question === one.question);
        if (!question) throw new Error(`this form has no question "${one.question}"`);
        for (const label of one.labels) {
          if (!question.options.some((o) => o.label === label)) {
            throw new Error(`"${label}" is not an option for "${one.question}"`);
          }
        }
        if (!one.text && one.labels.length === 0) {
          throw new Error(`"${one.question}" was not answered`);
        }
        if (!question.multiSelect && one.labels.length > 1) {
          throw new Error(`"${one.question}" takes one answer, not ${one.labels.length}`);
        }
        // The tool's own encoding: one string per question, several labels comma-joined.
        // Free text stands in FOR a label when the human typed instead of picking, which
        // is a shape the pane form has to refuse.
        //
        // Both at once is refused rather than reconciled, and this is the last line of
        // defence for it (the route checks the same thing against the card the operator
        // was shown). One string per question means one of them would have to be dropped,
        // and a dropped selection is the agent being told something other than what was
        // clicked - the exact failure the structured ask replaced.
        const typed = one.text?.trim() ?? "";
        if (typed && one.labels.length > 0) {
          throw new Error(
            `"${one.question}" has both a chosen option and custom text - send one or the other`,
          );
        }
        // One entry per question, checked HERE too because this map is where a duplicate
        // would do its damage: the second write silently replaces the first, so an answer
        // the caller sent would never reach Claude. The route refuses this against the card
        // the operator saw; this refuses it against the request being answered.
        if (one.question in answers) {
          throw new Error(`"${one.question}" was answered twice - send one entry per question`);
        }
        answers[one.question] = typed || one.labels.join(", ");
      }
      for (const question of questions) {
        if (!(question.question in answers)) {
          throw new Error(`"${question.question}" was not answered`);
        }
      }
      return {
        behavior: "allow",
        updatedInput: { ...held.input, answers },
      };
    }

    const row = held.request.options.find((o) => o.number === answer.number);
    if (!row) throw new Error(`this request has no option ${answer.number}`);
    if (row.label !== answer.label) {
      throw new Error(
        `option ${answer.number} on this request is "${row.label}", not "${answer.label}"`,
      );
    }
    if (held.request.kind === "question") {
      // A single-question ask still answers through the tool's `answers` map - the option
      // rows ARE that question's options, so the row's label is the answer verbatim.
      const question = held.request.questions?.[0];
      if (!question) throw new Error("this request is not a question");
      return {
        behavior: "allow",
        updatedInput: { ...held.input, answers: { [question.question]: row.label } },
      };
    }
    if (row.label === DENY_LABEL || row.label === PLAN_KEEP_LABEL) {
      return { behavior: "deny", message: `The operator answered "${row.label}".` };
    }
    if (row.label === ALLOW_ALWAYS_LABEL) {
      // The suggestions ARE what "don't ask again" means - the CLI's own rule set for this
      // exact tool call. Returning them is how the answer persists past this one prompt.
      return { behavior: "allow", updatedPermissions: [...held.suggestions] };
    }
    return { behavior: "allow" };
  }

  setPermissionMode = async (mode: PermissionMode): Promise<void> => {
    const value = sdkPermissionMode(mode);
    if (!value) throw new Error(`Claude has no permission mode called "${mode}"`);
    await this.requireQuery().setPermissionMode(value);
  };

  setEffort = async (effort: ThinkingLevel): Promise<void> => {
    await this.requireQuery().applyFlagSettings({ effortLevel: effort });
  };

  setModel = async (model: string): Promise<void> => {
    await this.requireQuery().setModel(model);
    this.modelOverride = model;
    this.modelId = model;
  };

  /**
   * Turn Remote Control on or off on the live query (`SdkSessionHandle.setRemoteControl`).
   *
   * An enable is kept: every later query of this session object re-enables it with the same
   * remote session (`attach`), and the supervisor seeds the next object with it. A disable clears
   * the bridge id, so the next enable makes a new link; nothing relies on reattaching a disabled
   * remote session.
   */
  setRemoteControl = async (enabled: boolean, name: string): Promise<SdkRemoteControlResult> => {
    const query = this.requireQuery();
    const generation = ++this.remoteGeneration;
    // What stands if the CLI does not accept this change: the caller persists nothing on a
    // failure, so this object must go back to what the stored row still says.
    const before = this.remote;
    if (!enabled) {
      const askCli = before.wanted || this.remoteKnownOn() || this.remoteClosing > 0;
      // Cleared before the call so an enable still connecting reads as overtaken (`stale`).
      this.remote = { wanted: false, name: before.name, bridgeId: null, url: null };
      if (typeof query.enableRemoteControl === "function" && askCli) {
        this.remoteClosing += 1;
        try {
          await this.callRemoteControl(query, false);
          this.remoteUncertain = false;
        } catch (error) {
          if (generation === this.remoteGeneration) {
            // The CLI was not told: keep what was asked for, so a retry asks it again rather
            // than reporting off over a remote session that may still be open. No state event:
            // the session's Remote Control is what it was, and the refusal goes to the caller.
            this.remote = before;
            this.remoteUncertain = true;
          } else if (!this.remote.wanted) {
            // Overtaken by a later request, which owns the state; while that is an off, the
            // CLI's refusal here still means a remote session may be open.
            this.remoteUncertain = true;
          }
          throw error;
        } finally {
          this.remoteClosing -= 1;
        }
      }
      if (generation === this.remoteGeneration) this.out.emit({ kind: "remote_control", state: "off" });
      return { state: "off" };
    }
    if (typeof query.enableRemoteControl !== "function") throw new Error(REMOTE_CONTROL_SDK_MISSING);
    this.remote = { ...before, wanted: true, name };
    try {
      return await this.enableRemoteControlOn(query, generation);
    } catch (error) {
      if (generation === this.remoteGeneration) {
        // A refused or unanswered enable is not wanted: the next query must not turn it on
        // without the operator's confirmation. A timed-out request may still open a remote
        // session, so the next disable asks the CLI.
        this.remote = before;
        this.remoteUncertain = true;
      }
      throw error;
    }
  };

  /**
   * Seed what a previous run of this session asked for, before the first query is attached, so
   * `attach` re-enables it (reattaching `bridgeId`) with no confirmation (D5, D18).
   */
  restoreRemoteControl(wanted: { wanted: boolean; bridgeId?: string; name?: string }): void {
    if (!wanted.wanted) return;
    this.remote = { wanted: true, name: wanted.name ?? "", bridgeId: wanted.bridgeId ?? null, url: null };
  }

  /**
   * Let go of the remote session without telling the CLI: a resident's replacement run reattached
   * it (`SdkSessionHandle.releaseRemoteControl`). Nothing is closed, so the replacement keeps it,
   * and this session neither re-enables it on a later query nor closes it when it ends. Its own
   * Remote Control reads off; turning it on again starts a new remote session.
   */
  releaseRemoteControl = (bridgeId: string): void => {
    this.transferredBridges.add(bridgeId);
    // A request still in flight on this session is overtaken, so it reports nothing as on.
    this.remoteGeneration += 1;
    this.remote = { wanted: false, name: this.remote.name, bridgeId: null, url: null };
    this.remoteUncertain = false;
    this.out.emit({ kind: "remote_control", state: "off" });
  };

  get remoteControlAvailable(): boolean {
    return typeof this.query?.enableRemoteControl === "function";
  }

  /** The Remote Control turn running now (`SdkSessionHandle.currentRemoteTurn`), or null. */
  get currentRemoteTurn(): SdkRemoteTurn | null {
    return this.remoteTurns.current;
  }

  /** Whether a remote session may be open: the last answer left one, or the last request failed. */
  private remoteKnownOn(): boolean {
    return this.remoteUncertain || this.remote.url !== null || this.remote.bridgeId !== null;
  }

  /**
   * One control request, bounded: a CLI that never answers must not hold the caller forever. The
   * SDK takes no abort signal, so a request that timed out is still pending; `onLate` is handed
   * its answer if one ever arrives.
   */
  private async callRemoteControl(
    query: ClaudeSdkQuery,
    enabled: boolean,
    name?: string,
    opts?: { reattachSessionId?: string; keepSessionOnExit?: boolean },
    onLate?: (answer: ClaudeSdkRemoteControlResponse) => void,
  ): Promise<ClaudeSdkRemoteControlResponse> {
    const call = query.enableRemoteControl;
    if (typeof call !== "function") throw new Error(REMOTE_CONTROL_SDK_MISSING);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new RemoteControlTimeout()), this.remoteControlTimeoutMs);
      timer.unref?.();
    });
    try {
      // Positional: an absent name with opts must still hold the name slot, or opts would be read as the name.
      const args: [boolean, string?, { reattachSessionId?: string; keepSessionOnExit?: boolean }?] =
        opts ? [enabled, name, opts] : name === undefined ? [enabled] : [enabled, name];
      const pending = Promise.resolve(call.call(query, ...args));
      const answer = await Promise.race([pending, timeout]).catch((error: unknown) => {
        if (error instanceof RemoteControlTimeout && onLate) {
          pending.then((late) => onLate(late && typeof late === "object" ? late : {}), () => {});
        }
        throw error;
      });
      return answer && typeof answer === "object" ? answer : {};
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Enable on `query`, reattaching the known remote session when there is one. A refused reattach
   * starts a new remote session and reports it as moved (D16). A timeout is reported as itself and
   * never falls back, since the first request may still be connecting. Results that arrive after
   * the query was replaced, the session stopped, or the operator changed their mind are dropped.
   */
  private async enableRemoteControlOn(query: ClaudeSdkQuery, generation: number): Promise<SdkRemoteControlResult> {
    const stale = () => this.stopped || this.query !== query || generation !== this.remoteGeneration || !this.remote.wanted;
    const reattach = this.remote.bridgeId;
    const name = this.remote.name || undefined;
    const late = (answer: ClaudeSdkRemoteControlResponse) => this.settleLateEnable(query, generation, reattach, answer);
    this.out.emit({ kind: "remote_control", state: "connecting" });
    try {
      let answer: ClaudeSdkRemoteControlResponse;
      try {
        answer = await this.callRemoteControl(query, true, name, {
          keepSessionOnExit: true,
          ...(reattach ? { reattachSessionId: reattach } : {}),
        }, late);
      } catch (error) {
        if (!reattach || error instanceof RemoteControlTimeout || stale()) throw error;
        console.warn(`[claude-sdk] Remote Control could not reattach for ${this.agentSessionId ?? "a new session"}; starting a new remote session`);
        answer = await this.callRemoteControl(query, true, name, { keepSessionOnExit: true }, late);
      }
      const url = typeof answer.session_url === "string" && answer.session_url ? answer.session_url : null;
      const bridgeId = typeof answer.bridge_session_id === "string" && answer.bridge_session_id ? answer.bridge_session_id : null;
      // A disable that overtook this enable wins: the caller must not persist it as on.
      if (stale()) return this.remote.wanted && generation === this.remoteGeneration ? { state: "on", url, bridgeId } : { state: "off" };
      const moved = reattach !== null && bridgeId !== reattach;
      this.remote = { ...this.remote, bridgeId, url };
      this.remoteUncertain = false;
      this.out.emit({
        kind: "remote_control",
        state: "on",
        ...(url ? { url } : {}),
        ...(bridgeId ? { bridgeId } : {}),
        ...(moved ? { moved: true as const } : {}),
      });
      // Never the link: it is the operator's alone (`SessionRemoteControl.url`).
      console.log(`[claude-sdk] Remote Control on for ${this.agentSessionId ?? "a new session"}${moved ? " (new remote session)" : ""}`);
      return { state: "on", url, bridgeId };
    } catch (error) {
      if (!stale()) this.out.emit({ kind: "remote_control", state: "error", error: remoteControlError(error) });
      throw error;
    }
  }

  /**
   * An enable the CLI answered after this object stopped waiting for it. A remote session it opened
   * must never stay open unknown to Mission Control: while that same request is still what is
   * wanted it is adopted (and reported, so the supervisor keeps it); otherwise it is closed. With
   * the query gone there is nothing left to tell, so the next disable asks the CLI.
   */
  private settleLateEnable(
    query: ClaudeSdkQuery,
    generation: number,
    reattach: string | null,
    answer: ClaudeSdkRemoteControlResponse,
  ): void {
    const url = typeof answer.session_url === "string" && answer.session_url ? answer.session_url : null;
    const bridgeId = typeof answer.bridge_session_id === "string" && answer.bridge_session_id ? answer.bridge_session_id : null;
    if (!url && !bridgeId) return;
    if (this.stopped || this.query !== query) {
      this.remoteUncertain = true;
      return;
    }
    if (generation === this.remoteGeneration && this.remote.wanted) {
      // The same comparison as an answer in time: a fallback after a refused reattach moved it (D16).
      const moved = reattach !== null && bridgeId !== reattach;
      this.remote = { ...this.remote, bridgeId, url };
      this.remoteUncertain = false;
      this.out.emit({
        kind: "remote_control",
        state: "on",
        ...(url ? { url } : {}),
        ...(bridgeId ? { bridgeId } : {}),
        ...(moved ? { moved: true as const } : {}),
      });
      return;
    }
    if (this.remote.wanted) return; // A newer enable owns the remote session now.
    // Handed to a resident's replacement run, which reattached it: closing it here would close theirs.
    if (bridgeId && this.transferredBridges.has(bridgeId)) {
      console.log(`[claude-sdk] Remote Control answered after it timed out for ${this.agentSessionId ?? "a new session"}; its remote session belongs to the replacement run, so it stays open`);
      return;
    }
    console.warn(`[claude-sdk] Remote Control answered after it timed out for ${this.agentSessionId ?? "a new session"}; turning it off`);
    this.callRemoteControl(query, false).catch(() => { this.remoteUncertain = true; });
  }

  /** Re-enable on a query this object just attached, when the operator wants Remote Control on. */
  private resumeRemoteControl(query: ClaudeSdkQuery): void {
    if (!this.remote.wanted) return;
    if (typeof query.enableRemoteControl !== "function") {
      this.out.emit({ kind: "remote_control", state: "error", error: REMOTE_CONTROL_SDK_MISSING });
      return;
    }
    // Errors are reported on the event stream; nothing waits on an automatic re-enable.
    void this.enableRemoteControlOn(query, this.remoteGeneration).catch(() => {});
  }

  /**
   * The CLI's own Remote Control frames, while the operator wants it on: the bridge losing or
   * regaining its connection, failing, or being shut down. `wanted` is unchanged, so the next
   * query re-enables whatever these say.
   */
  private observeRemoteControlFrame(message: ClaudeSdkMessage): void {
    if (message.type !== "system" || !this.remote.wanted || this.remote.url === null) return;
    if (message.subtype === "bridge_state") {
      const state = typeof message.state === "string" ? message.state : "";
      if (state === "ready" || state === "connected") {
        this.out.emit({ kind: "remote_control", state: "on", url: this.remote.url, ...(this.remote.bridgeId ? { bridgeId: this.remote.bridgeId } : {}) });
      } else if (state === "failed" || state === "policy_disabled") {
        const detail = typeof message.detail === "string" && message.detail.trim() ? message.detail.trim() : `Remote Control ${state.replace("_", " ")}`;
        this.out.emit({ kind: "remote_control", state: "error", error: detail });
      } else if (state) {
        this.out.emit({ kind: "remote_control", state: "connecting" });
      }
    } else if (message.subtype === "worker_shutting_down" && message.reason === "remote_control_disabled") {
      this.remote = { ...this.remote, url: null };
      this.out.emit({ kind: "remote_control", state: "off" });
    }
  }

  /**
   * Clear the conversation, and expect a new identity for it.
   *
   * `/clear` is a user message here rather than a keystroke, but the consequence is the
   * one the pane path already has: Claude mints a NEW session id on the same card. The
   * `bound` event that re-fires when the next message carries it is what moves the note,
   * queue, goal and work episode onto the new key - the same rebind a hook drives today.
   *
   * The latch is what makes that `bound` say WHICH KIND of rotation it is. Nothing
   * downstream can tell a cleared identity from an ordinary one by looking at it, and the
   * difference decides whether a reset's pre-armed work episode transfers or times out -
   * so the only party that knows (this one, which just issued the command) has to say. It
   * is armed here and spent by the FIRST rotation after it, because that is the one the
   * command caused; a later rotation is some other event and must not inherit the claim.
   */
  clearContext = async (): Promise<void> => {
    this.clearing = true;
    try {
      await this.send({ text: "/clear" });
    } catch (err) {
      // The command never went, so no rotation is coming and the latch would sit armed
      // waiting to mislabel whatever arrives next.
      this.clearing = false;
      throw err;
    }
  };

  async stop(): Promise<void> {
    if (this.stopped) return;
    if (!this.query || this.queryEnded) {
      this.finish("Mission Control stopped this session.");
      return;
    }
    // A Remote Control turn's ending, and any still being confirmed, must leave before `stopped`
    // silences the driver's events.
    this.remoteTurns.reset();
    this.stopped = true;
    // Deny what is still parked BEFORE closing the input, or the CLI shuts down with a
    // control request it will never get an answer to and the subprocess hangs on exit.
    for (const [id, held] of this.pending) {
      held.resolve({ behavior: "deny", message: "Mission Control stopped this session." });
      this.out.emit({ kind: "request_resolved", requestId: id });
    }
    this.pending.clear();
    try {
      await this.query?.interrupt();
    } catch {
      // An interrupt on a session that is not mid-turn is a no-op that some CLI versions
      // report as an error. Closing the input below is what actually ends it.
    }
    this.turns.close();
  }

  private requireQuery(): ClaudeSdkQuery {
    if (!this.query || this.stopped) throw new Error("this session's driver has stopped");
    return this.query;
  }

  /**
   * Reacquire the account's live plan windows from the pane-less SDK session.
   *
   * Refresh on init and after each result so a saved Registry reading is replaced when
   * live usage is available. This control is experimental upstream; failure keeps the
   * saved reading and must never end or degrade the conversation it observes.
   */
  private refreshRateLimits(): void {
    const query = this.query;
    if (!query) return;
    this.rateLimitRefresh = this.rateLimitRefresh
      .then(async () => {
        if (this.stopped || this.query !== query) return;
        const usage =
          await query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET();
        const rateLimits = claudeSdkRateLimits(usage);
        if (rateLimits && !this.stopped && this.query === query) {
          this.out.emit({ kind: "rate_limits", rateLimits });
        }
      })
      .catch(() => {
        // Live enrichment only. An older CLI or a transient usage-endpoint failure leaves
        // the last Registry reading in place and must not interfere with the agent's turn.
      });
  }

  // ---- wiring, called only by `launch` ----------------------------------------------

  /** The first turn, queued before the query starts consuming - it is turn one by construction. */
  seed(prompt: string): void {
    this.turnsGiven += 1;
    this.openingSent = true;
    const uuid = randomUUID();
    this.remoteTurns.noteSent(uuid);
    this.turns.push({
      type: "user",
      message: { role: "user", content: prompt },
      uuid,
      parent_tool_use_id: null,
    });
    this.acceptedPromptFingerprint = injectionFingerprint(prompt);
    this.turnActive = true;
    this.out.emit({ kind: "state", state: "working", activity: null });
  }

  input(): AsyncIterable<ClaudeSdkUserMessage> {
    return this.turns;
  }

  configureRelaunch(
    relaunch: (
      prompt: AsyncIterable<ClaudeSdkUserMessage>,
      resume: string,
      modelOverride: string | null,
      onFailedStartClosure: (closed: Promise<void>) => void,
    ) => Promise<ClaudeSdkQuery>,
  ): void {
    this.relaunch = relaunch;
  }

  attach(query: ClaudeSdkQuery): void {
    this.latestQueryStart = Promise.resolve(query);
    this.query = query;
    this.queryEnded = false;
    this.authenticationClosedTurn = null;
    const pump = this.pump(query);
    this.queryPump = pump;
    void pump.catch((error) => {
      console.error("[claude-sdk] detached query pump failed:", error);
    });
  }


  /**
   * Re-enable Remote Control on the query that just passed its start check: the first launch
   * (`launch`, after any preflight restart `replaceUntouched` made) and every relaunch after a lost
   * login (`recoverAuthentication`). After the check rather than in `attach`, so a start the check
   * replaces is never asked first.
   */
  remoteControlStarted(): void {
    const query = this.query;
    if (query && !this.stopped && !this.queryEnded) this.resumeRemoteControl(query);
  }

  /**
   * The permission callback: everything the CLI cannot settle on its own arrives here.
   *
   * Three shapes out of one channel, because the SDK has one channel: an ordinary tool is
   * a permission ask, `AskUserQuestion` is a form, `ExitPlanMode` is a plan approval. The
   * returned promise is the agent's turn, held open until `answer` resolves it.
   */
  canUseTool = (
    toolName: string,
    input: Record<string, unknown>,
    options: {
      suggestions?: ClaudeSdkPermissionUpdate[];
      title?: string;
      description?: string;
      requestId: string;
      signal: AbortSignal;
    },
  ): Promise<ClaudeSdkPermissionResult> => {
    const id = options.requestId || randomUUID();
    const request = this.projectRequest(id, toolName, input, options);
    // Decline-and-relay (D22): a call the operator already allowed once runs, and one asked in a
    // Remote Control turn is filed as an inbox card and declined at once, so the phone turn is
    // never held on a prompt only the dashboard could see. Anything else is held as before.
    const relay = toolName === ASK_USER_QUESTION || options.signal.aborted ? null : this.remoteApprovals?.decide({
      toolName, input, prompt: request.prompt, remoteTurn: this.remoteTurns.current,
    }) ?? null;
    if (relay?.kind === "allow") return Promise.resolve({ behavior: "allow", updatedInput: input });
    if (relay?.kind === "relayed") return Promise.resolve({ behavior: "deny", message: remoteApprovalRelay(relay.cardId) });
    return new Promise<ClaudeSdkPermissionResult>((resolve) => {
      /**
       * Give up on this ask - and RESOLVE it, which is the part that is not optional.
       *
       * The SDK documents the consequence of not doing so: a `canUseTool` that never
       * settles sends no control response, and a permission prompt has no park deadline,
       * so the tool stays blocked for ever. Clearing the card without resolving would be
       * the worst version of that - a turn hung on a question nobody can even see any
       * more. A denial is the only safe way to abandon one: it fails CLOSED, so an ask
       * nobody answered never reads as approval.
       */
      const abandon = (why: string): void => {
        // Guarded by the delete, so this cannot double-resolve a request `stop()` or
        // `answer()` already settled - both remove their entry first.
        if (!this.pending.delete(id)) return;
        this.out.emit({ kind: "request_resolved", requestId: id });
        resolve({ behavior: "deny", message: why });
      };
      // Checked BEFORE anything is registered or announced: an already-aborted signal
      // never fires its event, so a listener alone would leave this promise pending for
      // ever and put a card up for an ask that was over before it arrived.
      if (options.signal.aborted) {
        resolve({ behavior: "deny", message: "this request was cancelled before it arrived" });
        return;
      }
      this.pending.set(id, {
        request,
        input,
        suggestions: options.suggestions ?? [],
        resolve,
      });
      // A session interrupted or torn down while the CLI was mid-request: the abort is the
      // only notice there is, and a pending row left behind would be a card showing buttons
      // that resolve nothing.
      options.signal.addEventListener(
        "abort",
        () => abandon("this request was cancelled before it was answered"),
        { once: true },
      );
      this.out.emit({ kind: "request", request });
    });
  };

  private projectRequest(
    id: string,
    toolName: string,
    input: Record<string, unknown>,
    meta: { suggestions?: ClaudeSdkPermissionUpdate[]; title?: string; description?: string },
  ): SessionRequest {
    if (toolName === ASK_USER_QUESTION) {
      const questions = askUserQuestions(input);
      if (questions.length > 0) {
        return {
          id,
          kind: "question",
          // The card draws the questions; the prompt is the heading above them, and for a
          // single ask it IS the question, so nothing is said twice.
          prompt: questions.length === 1 ? questions[0]!.question : "Claude has some questions.",
          options: questions.length === 1 ? questions[0]!.options : [],
          questions,
        };
      }
      // A malformed tool input. Falling through to the permission shape is the honest
      // degradation: the human is asked whether to allow a tool call we could not read,
      // rather than being shown an empty form that can never be submitted.
    }
    if (toolName === EXIT_PLAN_MODE) {
      const plan = typeof input.plan === "string" ? input.plan : "";
      return {
        id,
        kind: "plan",
        prompt: plan ? `Claude finished planning.\n\n${plan}` : "Claude finished planning.",
        options: [
          { number: 1, label: PLAN_APPROVE_LABEL, detail: "Approve the plan and start work" },
          { number: 2, label: PLAN_KEEP_LABEL, detail: "Send it back for more planning" },
        ],
      };
    }
    const options: PaneOption[] = [{ number: 1, label: ALLOW_LABEL }];
    if ((meta.suggestions?.length ?? 0) > 0) {
      options.push({
        number: 2,
        label: ALLOW_ALWAYS_LABEL,
        detail: "Allow this, and stop asking for the rest of this session",
      });
    }
    options.push({ number: options.length + 1, label: DENY_LABEL });
    return {
      id,
      kind: "permission",
      prompt: permissionPrompt(toolName, input, meta),
      options,
    };
  }

  /**
   * The PR-authorship hooks, in-process.
   *
   * Two events for one fact, exactly as the shell bridge does it: `PreToolUse` sees the
   * COMMAND (the strict half of the two-signal provenance rule) and `PostToolUse` sees the
   * URL the command printed. Neither alone reaches `adoptPr`; the phase file names only the
   * first, but `applyDriverEvent` ignores a `pr_created` with no url, so the pre-hook on its
   * own would be a signal nothing consumes.
   *
   * EVERY url the response carried, because one command routinely opens one pull request per
   * repository on a multi-repo task and the first-match reader left the rest unannounced.
   */
  hooks(): Record<string, unknown> {
    const pre = async (input: Record<string, unknown>): Promise<Record<string, unknown>> => {
      // A refusal is a hook deny, which Claude Code applies before any allow rule or permission
      // mode, so a pre-approved tool is refused too.
      const refusal = typeof input.tool_name === "string" ? this.refuseToolCall?.(input.tool_name) ?? null : null;
      if (refusal) {
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: refusal } };
      }
      const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
      const editRefusal = input.tool_name === "Bash"
        ? await pullRequestEditRefusal(toolInput.command, "claude", input.session_id ?? this.agentSessionId, this.cwd)
        : null;
      if (editRefusal) {
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: editRefusal } };
      }
      const toolUseId = typeof input.tool_use_id === "string" ? input.tool_use_id : null;
      if (input.tool_name === "Bash" && toolUseId && opensPullRequest(toolInput.command)) {
        this.prPending.add(toolUseId);
      }
      return {};
    };
    const post = async (input: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const toolUseId = typeof input.tool_use_id === "string" ? input.tool_use_id : null;
      if (!toolUseId || !this.prPending.delete(toolUseId)) return {};
      const response = input.tool_response;
      const text = typeof response === "string" ? response : JSON.stringify(response ?? "");
      const urls = pullRequestUrlsIn(text);
      if (urls.length > 0) this.out.emit({ kind: "pr_created", urls });
      return {};
    };
    // Every prompt the CLI takes, its own and the host's: the remote-turn tracker pairs the text
    // and `prompt_id` with a Remote Control turn that just started, and ignores the rest.
    const submit = async (input: Record<string, unknown>): Promise<Record<string, unknown>> => {
      this.remoteTurns.promptSubmitted(input);
      return {};
    };
    return {
      PreToolUse: [{ hooks: [pre] }],
      PostToolUse: [{ hooks: [post] }],
      UserPromptSubmit: [{ hooks: [submit] }],
    };
  }

  /**
   * Drive the message stream until it ends, then say why.
   *
   * Every exit converges here - a clean `result`, a thrown stream, a subprocess that died -
   * because the supervisor's eviction hangs off `exited` and a stream that simply stopped
   * would leave a card whose Send button lies. `resumable` is the useful part: a session
   * whose identity we learned can be picked up again after a restart; one that never bound
   * has nothing to resume from.
   */
  async pump(query: ClaudeSdkQuery): Promise<void> {
    this.query = query;
    let reason = "the session ended";
    try {
      for await (const message of query) {
        // Authentication recovery can resume past a stale process that never drained, so
        // this pump may outlive its query's place in the session. Once a replacement is
        // attached, nothing the stale process says describes the live conversation.
        if (this.query !== null && this.query !== query) continue;
        this.consume(message);
      }
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err);
      if (isClaudeAuthFailureText(reason)) this.noteStartAuthFailure(query, reason);
    } finally {
      // A process whose stream ended has nothing more to say about its start.
      this.settleStartOutcome(query);
      if (this.recoveringQuery === query && !this.stopped) {
        this.recoveringQuery = null;
        if (this.query === query) this.query = null;
      } else if (this.query !== null && this.query !== query && !this.stopped) {
        // A superseded stale process ending, possibly after a later recovery replaced
        // `recoveringQuery`. Its end is not this session's end.
      } else if (
        this.authenticationFailed &&
        this.agentSessionId !== null &&
        this.query === query &&
        !this.stopped
      ) {
        // Authentication can terminate the SDK stream before the operator finishes login.
        // Keep the ended query as the stale recovery source so the next turn can replace it;
        // stop() recognizes queryEnded and still emits the terminal session event directly.
        this.queryEnded = true;
      } else {
        this.finish(reason);
      }
    }
  }

  private finish(reason: string): void {
    this.disarmAuthenticationStall();
    this.subagentEvents.dispose();
    this.compaction.fail(reason);
    if (this.stopped && this.query === null) return;
    // A Remote Control turn cannot outlive the session, and its ending must precede `exited`.
    this.remoteTurns.reset();
    this.stopped = true;
    this.query = null;
    this.queryEnded = false;
    this.turns.close();
    for (const [id, held] of this.pending) {
      held.resolve({ behavior: "deny", message: "this session ended" });
      this.out.emit({ kind: "request_resolved", requestId: id });
    }
    this.pending.clear();
    this.out.emit({
      kind: "exited",
      reason,
      resumable: this.agentSessionId !== null,
    });
    this.out.end();
  }

  private consume(message: ClaudeSdkMessage): void {
    if (isClaudeSubagentFrame(message)) {
      this.setSubagents(observeClaudeSubagentFrame(this.subagents, message, Date.now()));
    }
    if (message.type === "system" && message.subtype === "compact_boundary") {
      const metadata = message.compact_metadata as { post_tokens?: number } | undefined;
      this.compaction.observe(metadata?.post_tokens ?? null, defaultWindowForModel(this.modelId));
      // Every boundary, manual or automatic: the history is a summary from here on.
      this.out.emit({ kind: "compacted" });
    }
    if (this.query) {
      const authText = claudeAuthFailureFrameText(message);
      if (authText !== null) this.noteStartAuthFailure(this.query, authText);
      // A healthy answer proves the login works; a `result` closes the turn either way.
      const answered = message.type === "assistant" && !message.parent_tool_use_id && !message.error;
      if (answered || message.type === "result") this.settleStartOutcome(this.query);
    }
    if (message.type === "assistant" && message.error === "authentication_failed") {
      this.authenticationFailed = true;
      this.armAuthenticationStall();
    } else if (
      message.type === "assistant" &&
      !message.parent_tool_use_id &&
      (this.authenticationStall || this.authenticationClosedTurn)
    ) {
      // The CLI answered again after reporting the failure, so its credentials work after
      // all: a relaunch on the next send would only interrupt a turn that is progressing.
      // Even when the stall already reported the turn done, this frame reopens it, and the
      // `result` that follows is that turn's real completion rather than a late duplicate.
      this.disarmAuthenticationStall();
      this.authenticationFailed = false;
      this.authenticationClosedTurn = null;
    }
    // The init frame is the one authoritative answer to "which model did this launch
    // actually bind?" It is especially important on resume: the durable launch request may
    // be null ("use Claude's default"), and an idle resumed transcript may contain no fresh
    // usage record for the passive poller to learn from.
    if (
      message.type === "system" &&
      message.subtype === "init" &&
      typeof message.model === "string"
    ) {
      this.modelId = message.model || null;
    }
    const initialized = message.type === "system" && message.subtype === "init";
    // Every message carries the session id, `init` first and then every frame after it -
    // and `/clear` is the case that makes the second half matter: the CLI mints a NEW id
    // and reports it on an ordinary message rather than on a second `init`. Re-binding
    // whenever it changes is what keeps the note, queue, goal and work episode following
    // the conversation instead of stranding them on a dead key.
    if (typeof message.session_id === "string") this.bind(message.session_id);
    if (initialized) this.refreshRateLimits();
    this.observeRemoteControlFrame(message);
    if (message.type === "command_lifecycle") {
      // A prompt typed on the phone or claude.ai/code started a turn this driver never sent. It is
      // a running turn like any other: working now, and `result` ends it.
      if (this.remoteTurns.observe(message)) {
        this.turnActive = true;
        this.out.emit({ kind: "state", state: "working", activity: null });
      }
      return;
    }
    if (message.type === "assistant") {
      // A sub-agent's own frame. A background agent keeps talking after the parent's turn
      // has ended, and reading its frames as the parent's would flip an idle card back to
      // working with no turn to close it. While the parent's turn runs they still describe
      // what the session is doing, so they update the line without arming anything.
      if (message.parent_tool_use_id) {
        if (!this.turnActive) return;
        this.out.emit({ kind: "state", state: "working", activity: assistantActivity(message) });
        return;
      }
      // Proof a turn is running, and the reason `turnActive` cannot get stuck on the wrong
      // value: a turn the CLI started for itself - a resumed stream, or a follow-up it chose
      // to dequeue after a `result` we had already read as the end of the work - re-arms the
      // flag here, on its own first frame, without the driver having to predict it.
      this.turnActive = true;
      const failure = claudeAssistantExhaustion(message) ?? claudeCapacityFailure(message) ?? this.assistantOverflow(message);
      if (failure) this.turnFailure = failure;
      this.out.emit({ kind: "state", state: "working", activity: assistantActivity(message) });
      return;
    }
    if (message.type === "result") {
      // Whatever closed it, the turn is over, a Remote Control one included (plan section 4).
      this.remoteTurns.end();
      this.disarmAuthenticationStall();
      if (this.authenticationClosedTurn !== null && this.authenticationClosedTurn === this.query) {
        // The late close of a turn the stall already reported done. Its usage snapshot is
        // left for the next result, which repeats the conversation totals, to account.
        this.authenticationClosedTurn = null;
        this.turnActive = false;
        this.turnFailure = null;
        return;
      }
      this.turnActive = false;
      this.turnsEnded += 1;
      const capacity = this.turnFailure?.kind === "capacity" ? this.turnFailure : null;
      const failure = this.resultOverflow(message, this.turnFailure)
        ?? claudeResultExhaustion(message, this.turnFailure) ?? capacity ?? claudeResultCapacityFailure(message)
        ?? claudeResultFailed(message);
      this.turnFailure = null;
      // A turn that ended cleanly fit: the figures an earlier refusal spelled out describe a
      // request that is gone, and a later bare refusal must not repeat them as its own.
      if (!failure) {
        this.overflowFigures = null;
        this.contextFit = null;
      }
      const cumulative = claudeTurnUsage(message, this.modelId);
      const usage = cumulative ? claudeUsageDelta(cumulative, this.cumulativeUsage) : null;
      // Advance only from a snapshot the ledger can actually accept. Otherwise a result
      // missing its UUID would be subtracted from the next identifiable one and disappear
      // from durable spend entirely. Keep last-known costs when this accepted snapshot has
      // only token counters: the next priced cumulative result must still subtract the last
      // priced total instead of treating the temporary unknown as zero.
      if (cumulative?.turnId && cumulative.models?.length) {
        this.cumulativeUsage = cumulativeUsageBaseline(cumulative, this.cumulativeUsage);
      }
      this.out.emit({
        kind: "turn_done", usage,
        ...(cumulative?.turnId && cumulative.models?.length
          ? { usageSnapshot: { usage: cumulative, resumed: this.agentSessionId === this.resumedConversation } } : {}),
        ...(failure ? { failure } : {}),
      });
      this.compaction.finish();
      this.refreshRateLimits();
      if (failure?.kind === "context_overflow") this.measureAfterOverflow();
      return;
    }
  }

  /** The plain message for a refused turn, from what this session knows of its request. */
  private overflowFailure(text: string): SdkTurnFailure {
    const figures = providerOverflowFigures(text);
    if (figures) this.overflowFigures = figures;
    return {
      kind: "context_overflow",
      message: turnOverflowMessage({ fit: this.contextFit, figures: this.overflowFigures, model: this.modelId, place: this.contextPlace }),
    };
  }

  /** Claude Code's synthetic "Prompt is too long" assistant frame, tagged `invalid_request`. */
  private assistantOverflow(message: ClaudeSdkMessage): SdkTurnFailure | null {
    if (message.error !== "invalid_request") return null;
    const text = assistantText(message);
    return isPromptOverflow(text) ? this.overflowFailure(text) : null;
  }

  /**
   * A turn closed as too long: `terminal_reason: "prompt_too_long"`, or an error result whose text
   * says so, which Claude Code can also close as `blocking_limit`.
   */
  private resultOverflow(message: ClaudeSdkMessage, assistantFailure: SdkTurnFailure | null): SdkTurnFailure | null {
    if (message.is_error !== true) return null;
    const reason = typeof message.terminal_reason === "string" ? message.terminal_reason : null;
    // The result's text, or its `errors` when it carries no result: Claude Code can close an
    // over-limit turn on `blocking_limit` with `errors: ["Prompt is too long"]` alone.
    const errors = Array.isArray(message.errors) ? message.errors.filter((value): value is string => typeof value === "string") : [];
    const text = [typeof message.result === "string" ? message.result : "", ...errors].filter(Boolean).join("; ");
    if (reason === "prompt_too_long" || isPromptOverflow(text, reason)) return this.overflowFailure(text);
    return assistantFailure?.kind === "context_overflow" ? assistantFailure : null;
  }

  /**
   * After a refused turn, measure the request now, so the card names what is large in the request
   * that was refused, not in an earlier one: a start's measurement describes the start, and a
   * conversation that grew past the window since has a different largest part. On every refusal,
   * one measurement at a time, with Mission Control's own server left out of the names.
   */
  private measureAfterOverflow(): void {
    const query = this.query;
    if (!query?.getContextUsage) return;
    // One at a time: a refusal that ends while one is out is measured once it settles.
    if (this.overflowMeasuring) {
      this.overflowMeasureAgain = this.turnsEnded;
      return;
    }
    this.overflowMeasuring = true;
    const refusedTurn = this.turnsEnded;
    const settle = () => {
      this.overflowMeasuring = false;
      const queued = this.overflowMeasureAgain;
      this.overflowMeasureAgain = null;
      // A later turn, clean or refused, has said how it went since: nothing to measure for this one.
      if (queued === null || queued !== this.turnsEnded || this.stopped) return;
      this.measureAfterOverflow();
    };
    void claudeContextFit(query, { settleMs: 0, missionServer: this.missionServer, instructions: this.standingInstructions }).then((fit) => {
      // A turn that ended while this was measured has already said how it went: one that fit
      // cleared the notice, and a later refusal is measured on its own. Either way this result
      // is stale, for the notice and for the measurement later refusals read.
      if (fit && !this.stopped && this.query === query && this.turnsEnded === refusedTurn) {
        this.contextFit = fit;
        const message = turnOverflowMessage({ fit, figures: this.overflowFigures, model: this.modelId, place: this.contextPlace });
        this.out.emit({ kind: "context_notice", notice: { kind: "turn_overflow", message, at: Date.now() } });
      }
      settle();
    }).catch((error) => {
      console.warn("[claude-sdk] could not measure a refused turn's request:", error);
      settle();
    });
  }

  /** Report what the start preflight decided. */
  emitContextNotice(notice: SessionContextNotice | null): void {
    this.out.emit({ kind: "context_notice", notice });
  }

  /** Whether this session has not been given a turn yet, so its start can be replaced unseen. */
  get untouched(): boolean {
    return this.turnsGiven === 0 && !this.turnActive && !this.turns.hasQueued();
  }

  /**
   * Replace the attached query before its first turn, with a fresh input stream: the preflight's
   * restart with Mission Control's server alone. The stale process's pump is ignored from here
   * (`pump` skips a query that is no longer attached), and it is closed.
   */
  async replaceUntouched(start: (prompt: AsyncIterable<ClaudeSdkUserMessage>) => Promise<ClaudeSdkQuery>): Promise<ClaudeSdkQuery> {
    if (!this.untouched) throw new Error("this session already has a turn, so its start cannot be replaced");
    const stale = this.query;
    // Retired before its input closes, as authentication recovery retires one (`pump`): a stale
    // process that exits while the replacement starts must not end the session. Its closure is
    // kept, so `runtimeClosed` waits for it whether or not it drains in time.
    if (stale) {
      this.recoveringQuery = stale;
      const staleClosure = stale.runtimeClosed;
      this.priorQueryClosure = this.priorQueryClosure && staleClosure
        ? Promise.all([this.priorQueryClosure, staleClosure]).then(() => {})
        : undefined;
    }
    this.turns.close();
    this.turns = new TurnStream();
    this.remoteTurns.reset();
    const fresh = await start(this.turns);
    if (this.stopped) {
      await fresh.return(undefined).catch(() => {});
      throw new Error("this session's driver has stopped");
    }
    this.attach(fresh);
    if (stale) await settlesWithin(Promise.resolve().then(() => stale.return(undefined)), this.authTiming.drainMs);
    return fresh;
  }

  private armAuthenticationStall(): void {
    this.disarmAuthenticationStall();
    const query = this.query;
    const timer = setTimeout(() => {
      if (this.authenticationStall !== timer) return;
      this.authenticationStall = null;
      if (this.stopped || this.query !== query || !this.turnActive || !this.authenticationFailed) return;
      console.warn(
        `[claude-sdk] ${this.agentSessionId ?? "an unbound session"} reported an authentication failure without closing its turn; closing it so the next turn can reload credentials`,
      );
      // The bookkeeping a `result` would have done, minus usage: the CLI reported none, and
      // the next result's cumulative totals still carry anything this turn spent.
      this.turnActive = false;
      this.turnFailure = null;
      this.authenticationClosedTurn = query;
      this.out.emit({ kind: "turn_done", usage: null });
      this.compaction.finish();
    }, this.authTiming.turnGraceMs);
    timer.unref?.();
    this.authenticationStall = timer;
  }

  private disarmAuthenticationStall(): void {
    if (this.authenticationStall) clearTimeout(this.authenticationStall);
    this.authenticationStall = null;
  }

  bindOpening(id: string): void {
    if (this.agentSessionId && this.agentSessionId !== id) throw new Error("Claude changed the handoff session before its opening turn.");
    this.bind(id);
  }

  private bind(agentSessionId: string): void {
    if (!agentSessionId || agentSessionId === this.agentSessionId) return;
    // A changed Claude identity is a new accounting window. `/clear` is the normal route,
    // and its next result starts its cumulative counters over. Forgetting the old baseline
    // is therefore as important as following the new transcript and note key below.
    if (this.agentSessionId !== null) this.cumulativeUsage = null;
    this.agentSessionId = agentSessionId;
    const cleared = this.clearing;
    this.clearing = false;
    this.out.emit({
      kind: "bound",
      agentSessionId,
      transcriptPath: claudeSdkTranscriptPath(this.cwd, agentSessionId),
      modelId: this.modelId,
      // The SDK owns its subprocess and reports no pid; the registry keeps 0, which is the
      // sentinel `signalProcess` already refuses.
      pid: null,
      ...(cleared ? { cleared: true as const } : {}),
    });
  }
}

/**
 * A `result` frame's query-to-date usage, in both display and ledger shapes.
 *
 * This function is why Claude session spend exists at all. The frame has always carried
 * `total_cost_usd`, `modelUsage` and a per-result `uuid`; the driver used to emit
 * `turn_done` with `usage: null` and drop all of it, on the premise that OpenTelemetry was
 * Claude's one ledger writer and would record the same turn independently. That premise is
 * what broke: a CLI whose metrics pipeline is inert - an export the daemon never receives,
 * for any reason, including reasons outside this repo - takes session spend to zero with no
 * error anywhere, because the only writer had silently stopped. Reading the figure off the
 * stream the driver already owns removes the dependency instead of monitoring it.
 *
 * `modelId` on the flat view is the BOUND model, not a model from the breakdown, and the two
 * genuinely differ: a turn that spent opus tokens and a haiku summarization is one card
 * showing one model, so the flat view names the conversation's model while `models` keeps
 * every id that actually served a request. The ledger reads `models`; the chip reads the rest.
 *
 * Returns null when the frame reports no usage. A frame without a UUID still returns the
 * display view, but omits the ledger view because its eventual delta cannot be deduplicated.
 */
export function claudeTurnUsage(
  message: ClaudeSdkMessage,
  boundModelId: string | null,
): SdkUsage | null {
  const envelope = message as unknown as Record<string, unknown>;
  const models = claudeEnvelopeModels(envelope, boundModelId ?? "");
  if (models.length === 0) return null;
  const turnId = claudeEnvelopeTurnId(envelope);
  const total = (key: keyof LlmSpendModelUsage): number =>
    models.reduce((sum, m) => sum + (typeof m[key] === "number" ? (m[key] as number) : 0), 0);
  // The query's cost is the envelope's own total when it reports one. Summing the per-model
  // figures is the fallback and not the default, because a model whose `costUSD` came back
  // null would silently make the sum read as a complete total that is short by one model.
  const reported = envelope.total_cost_usd;
  const costUsd =
    typeof reported === "number"
      ? reported
      : models.every((m) => m.reportedCostUsd !== null)
        ? models.reduce((sum, m) => sum + (m.reportedCostUsd ?? 0), 0)
        : null;
  return {
    input: total("input"),
    output: total("output"),
    cacheRead: total("cacheRead"),
    cacheWrite: total("cacheWrite"),
    modelId: boundModelId ?? models[0]?.modelId ?? null,
    costUsd,
    ...(turnId ? { turnId, models } : {}),
  };
}

/**
 * The ticker line for an assistant turn: what it is doing right now.
 *
 * A tool name when there is one (that is what the interactive spinner shows), else the
 * first line of prose. Never the whole message - this lands in `Session.activity`, which
 * every layout renders on one line.
 */
function assistantActivity(message: ClaudeSdkMessage): string | null {
  const content = (message as { message?: { content?: unknown } }).message?.content;
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "tool_use" && typeof rec.name === "string") return rec.name;
  }
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      const line = rec.text.split("\n").map((l) => l.trim()).find(Boolean);
      if (line) return line.slice(0, 120);
    }
  }
  return null;
}

/** The API-error categories Claude Code tags a capacity failure with. */
const CLAUDE_CAPACITY_ERRORS = new Set(["overloaded", "server_error", "rate_limit"]);

/**
 * The capacity failure a top-level assistant frame reports, or null.
 *
 * Claude Code retries a 529 on its own and, once those retries are spent, ends the turn with
 * a synthetic assistant message. Its `error` tag alone is not enough: "Repeated 529
 * Overloaded errors" is tagged `server_error` and the "Opus is experiencing high load"
 * off-switch is tagged `rate_limit`, tags that also cover failures waiting cannot fix. So
 * `overloaded` is trusted outright and the other two only when the text says capacity. A
 * subagent's error is ignored: it ends the subagent, not this turn.
 */
export function claudeCapacityFailure(message: ClaudeSdkMessage): SdkTurnFailure | null {
  if (message.type !== "assistant" || message.parent_tool_use_id) return null;
  const error = typeof message.error === "string" ? message.error : null;
  if (!error || !CLAUDE_CAPACITY_ERRORS.has(error)) return null;
  const text = assistantText(message);
  if (error === "overloaded" || isProviderCapacityMessage(text)) {
    return { kind: "capacity", message: text || "Claude's API is overloaded." };
  }
  return null;
}

/** Any other error `result`: the turn still ended unsuccessfully (`SdkTurnFailure` `failed`). */
function claudeResultFailed(message: ClaudeSdkMessage): SdkTurnFailure | null {
  if (message.is_error !== true) return null;
  const text = typeof message.result === "string" ? message.result.trim() : "";
  return { kind: "failed", message: text || "Claude Code ended the turn with an error." };
}

/** The same verdict read off an error `result`, for a stream that carried no error frame. */
function claudeResultCapacityFailure(message: ClaudeSdkMessage): SdkTurnFailure | null {
  if (message.is_error !== true || typeof message.result !== "string") return null;
  const text = message.result.trim();
  return isProviderCapacityMessage(text) ? { kind: "capacity", message: text } : null;
}

/** Some Claude Code versions put the only usage diagnostic in a tagged assistant error. */
function claudeAssistantExhaustion(message: ClaudeSdkMessage): SdkTurnFailure | null {
  if (message.error !== "rate_limit" && message.error !== "billing_error") return null;
  const text = assistantText(message);
  return isUsageExhaustion(text) && !isContextExhaustion(text) ? { kind: "exhausted", message: text } : null;
}

/** An account limit can be reported on the close itself or on its preceding assistant error. */
function claudeResultExhaustion(message: ClaudeSdkMessage, assistantFailure: SdkTurnFailure | null): SdkTurnFailure | null {
  if (message.is_error !== true) return null;
  const failure = claudeProviderFailure(message as Record<string, unknown>);
  const reason = typeof message.terminal_reason === "string" ? message.terminal_reason : null;
  const text = failure?.message ?? (typeof message.result === "string" ? message.result : "");
  // Claude Code can close an over-context turn on `blocking_limit` too.
  if (isContextExhaustion(text, reason)) return null;
  if (failure && (reason === "blocking_limit" || isUsageExhaustion(text, reason))) {
    return { kind: "exhausted", message: text };
  }
  return assistantFailure?.kind === "exhausted" ? assistantFailure : null;
}

/**
 * Claude Code's words when a frame reports that it could not authenticate, or null: the
 * `authentication_failed` assistant frame, or an error `result` whose text says so (the
 * `api_error` "Failed to authenticate" close of a turn whose login expired).
 */
function claudeAuthFailureFrameText(message: ClaudeSdkMessage): string | null {
  if (message.type === "assistant" && !message.parent_tool_use_id && message.error === "authentication_failed") {
    return assistantText(message);
  }
  if (message.type !== "result" || message.is_error !== true) return null;
  const errors = Array.isArray(message.errors) ? message.errors.filter((value): value is string => typeof value === "string") : [];
  const text = [typeof message.result === "string" ? message.result : "", ...errors].filter(Boolean).join("; ");
  return isClaudeAuthFailureText(text) ? text : null;
}

function assistantText(message: ClaudeSdkMessage): string {
  const content = (message as { message?: { content?: unknown } }).message?.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && (block as { type?: unknown }).type === "text"
      ? String((block as { text?: unknown }).text ?? "")
      : ""))
    .join("\n")
    .trim();
}

/**
 * Claude's `SdkSpec`: start (or resume) an embedded session.
 *
 * `deps` is the transport seam - a test hands in a scripted `query` and drives this exact
 * code with no `claude` on the machine. Production takes the default, which is the only
 * importer of the vendor package.
 */
/**
 * True: Claude's driver projects permission prompts, plan approvals and `AskUserQuestion`
 * into `SessionRequest`, and `answer()` resolves the callback the CLI is blocked on.
 */
const CLAUDE_ANSWERS_REQUESTS = true;

/**
 * Opt the embedded session in to Claude Code's `Artifact` tool, one of the tools that can
 * carry out the Files tab's Publish request (the prompt names no tool).
 *
 * The CLI withholds that tool from every `sdk-ts` entrypoint unless `CLAUDE_CODE_ARTIFACT`
 * is truthy (its own withheld reason is `sdk_default_off`), while an interactive pane has
 * it on by default. Without this, Publish sends an embedded session a request it cannot
 * carry out. This removes only that SDK default: an operator's own `CLAUDE_CODE_ARTIFACT`
 * is left as they set it, and `enableArtifact: false`, plan and admin policy still decide.
 */
function withArtifactTool(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return env.CLAUDE_CODE_ARTIFACT === undefined ? { ...env, CLAUDE_CODE_ARTIFACT: "1" } : env;
}

/**
 * The unchecked action stays refused; this only stops 2.1.337 failing the turn, which ends the session.
 * Set in every mode because a session can switch into `auto` after launch. An operator's value wins.
 */
function withUncheckedActionsKept(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return env.CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR === undefined
    ? { ...env, CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR: "1" }
    : env;
}

/**
 * The task's advisor pin as session environment: `off` sets the one switch that also beats
 * an inherited user setting. Inherit (`null`) and a model pin leave the env as it was.
 */
function withAdvisorEnv(
  env: Record<string, string | undefined>,
  choice: SdkLaunchOptions["advisorModel"],
): Record<string, string | undefined> {
  const extra = choice ? capabilitiesFor("claude").advisor?.launchEnv(choice) ?? {} : {};
  return Object.keys(extra).length > 0 ? { ...env, ...extra } : env;
}

/** One resident entry as Claude Code's `mcpServers` value. */
function claudeResidentServer(entry: ResidentMcpEntry): Record<string, unknown> {
  const claude = entry.options.claude ?? {};
  const options = {
    ...(claude.timeoutMs !== undefined ? { timeout: claude.timeoutMs } : {}),
    ...(claude.alwaysLoad !== undefined ? { alwaysLoad: claude.alwaysLoad } : {}),
  };
  // Type, URL and headers exactly as configured, `{}` included: Claude Code keys a stored OAuth
  // login by the name and a hash of these three, so this is how a resident finds the operator's.
  if (entry.shape === "http") return { type: entry.transport, url: entry.url, headers: entry.headers, ...options };
  return { type: "stdio", command: entry.command, args: entry.args, env: entry.env, ...options };
}

/**
 * Mission's server, and for a resident run its snapshot under `strictMcpConfig`, so the CLI
 * reads no user, local, project or plugin MCP configuration. Called once per process start,
 * because a resident's launcher entries carry that start's single-use credentials.
 *
 * A resident whose profile imports all native sources gives the pin up on purpose
 * (`allNativeSources: "lift-strict-mcp-config"`): its snapshot is rendered the same way, but
 * without strict config, so Claude Code also loads its own configuration. Cloud connectors
 * remain enabled unless the profile explicitly opts out to work around plugin deduplication.
 */
function claudeMcpOptions(opts: SdkLaunchOptions, missionOnly = false): Pick<ClaudeSdkQueryOptions, "mcpServers" | "strictMcpConfig" | "settings"> {
  // No prototype, so every server name - whatever a configuration used - is an own entry.
  const servers: Record<string, unknown> = Object.create(null);
  if (opts.mcp) {
    servers[opts.mcp.serverName] = {
      type: "stdio", command: opts.mcp.command, args: opts.mcp.args, env: opts.mcp.env,
      // A system resident keeps tool search so its connectors load on demand, which would defer
      // its own Mission tools too. They stay in the prompt instead: a wake turn refuses every
      // tool but Mission Control's own, ToolSearch included, and still has to reach them.
      ...(opts.builtinTools ? { alwaysLoad: true } : {}),
    };
  }
  if (missionOnly) {
    // The start preflight found a system resident's connectors would not fit: Mission Control's
    // own server alone, pinned, with claude.ai's cloud connectors kept out as a pinned run's are.
    return { mcpServers: servers, strictMcpConfig: true, settings: { disableClaudeAiConnectors: true } };
  }
  if (opts.residentMcp) for (const entry of opts.residentMcp.forStart()) servers[entry.name] = claudeResidentServer(entry);
  const listed = Object.keys(servers).length > 0 ? { mcpServers: servers } : {};
  if (!opts.residentMcp) return listed;
  if (opts.residentMcp.nativeSources === "all") {
    // Claude Code's asynchronous connector dedup can suppress both a plugin server and its
    // cloud counterpart. The opt-in environment switch skips that fetch without disabling
    // native plugin configuration. Flag-layer settings scope it to this run, including resume.
    return opts.residentMcp.disableClaudeAiConnectors
      ? { ...listed, settings: { env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" } } }
      : listed;
  }
  return {
    ...listed,
    strictMcpConfig: true,
    // `strictMcpConfig` names configuration files; claude.ai's cloud connectors are fetched
    // for an account instead, and this is the setting that keeps them out.
    settings: { disableClaudeAiConnectors: true },
  };
}

/**
 * `claudeMcpOptions` plus the task's advisor pin, as ONE flag-layer `settings` object.
 *
 * Both write the same option, and the SDK takes a single value for it, so a resident run
 * pinned to an advisor has to carry `disableClaudeAiConnectors` and `advisorModel` together;
 * spreading the two separately would let whichever came second erase the other. Inherit adds
 * nothing, so an unpinned launch's options are exactly what they were before the pin existed.
 */
function claudeFlagOptions(opts: SdkLaunchOptions, missionOnly = false): Pick<ClaudeSdkQueryOptions, "mcpServers" | "strictMcpConfig" | "settings"> {
  const mcp = claudeMcpOptions(opts, missionOnly);
  const advisor = opts.advisorModel ? capabilitiesFor("claude").advisor?.sdkSettings(opts.advisorModel) ?? {} : {};
  const memory = opts.residentStateDir ? { autoMemoryDirectory: opts.residentStateDir, autoMemoryEnabled: true } : {};
  if (Object.keys(advisor).length === 0 && !opts.residentStateDir) return mcp;
  return { ...mcp, settings: { ...mcp.settings, ...advisor, ...memory } };
}

/**
 * How long a resident's start waits for Claude to report its servers and for them to stop
 * pending. Long enough for a server fetched on first use, such as an `npx` package, to come up.
 */
const RESIDENT_MCP_SETTLE_MS = 60_000;

interface ClaudeAuthTiming {
  /** How long an `authentication_failed` frame waits for the `result` that closes its turn. */
  turnGraceMs: number;
  /** How long recovery waits on a stale subprocess, before and after asking it to stop. */
  drainMs: number;
}

/**
 * Claude Code normally closes an auth-failed turn with a `result` straight after the
 * synthetic "Not logged in" frame. A turn that failed while folding in a mid-turn
 * background-task notification has been seen to emit that frame and then nothing, leaving
 * the process alive and the turn open for hours - and recovery runs only on the NEXT send,
 * which an open turn holds back. The grace is far longer than the gap between the two frames
 * and far shorter than any resident pacing interval.
 */
const DEFAULT_AUTH_TIMING: ClaudeAuthTiming = { turnGraceMs: 30_000, drainMs: 10_000 };

/** Whether `promise` settled within `ms` (nothing to wait for counts). The timer never holds the daemon open. */
async function settlesWithin(promise: Promise<unknown> | null, ms: number): Promise<boolean> {
  if (!promise) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise.then(() => true, () => true), expired]);
  } finally {
    clearTimeout(timer);
  }
}
const RESIDENT_MCP_POLL_MS = 200;

/**
 * How long the start preflight waits for native servers and claude.ai connectors still connecting
 * before it measures. Claude Code connects them without blocking its start, so without the wait a
 * remote connector would be missing from the measurement and the preflight would say it fits.
 */
const CONTEXT_PREFLIGHT_SETTLE_MS = 30_000;
/** How long one reading of the servers' names may take, when the measurement waits for none. */
const CONTEXT_STATUS_READ_MS = 5_000;

/**
 * The documented estimate of a start Claude Code could not measure: its own base, the standing
 * instructions, an entry per MCP server this start names, the names of every connected server's
 * listed tools, and on a resume the conversation the transcript last recorded
 * (`SdkContextPreflight.resumedRequestTokens`).
 *
 * That is only what is known to be sent. Claude Code's MCP status lists tools without their
 * schemas, and neither it nor its `init` tool list says which tools tool search defers, so every
 * server besides Mission Control's that is connected or still connecting is `unmeasured`: a
 * floor, never shown to fit (`contextDecision`). A resident whose status could not be read at all
 * never gets here: its MCP check (`verifyResidentMcp`) refuses it first.
 */
function claudeEstimatedFit(opts: SdkLaunchOptions, missionOnly: boolean, read: readonly ClaudeSdkMcpStatus[] | null): ContextFit {
  const report = capabilitiesFor("claude").contextReport;
  const mission = opts.mcp?.serverName ?? null;
  const statuses = read ?? [];
  const others = statuses.filter((status) => status.name !== mission && (status.status === "connected" || status.status === "pending"));
  const fit = estimateRequestFit({
    baseTokens: report?.baseTokens ?? 0,
    perServerTokens: report?.perServerTokens ?? 0,
    model: opts.model ?? null,
    standingInstructions: opts.standingInstructions ?? null,
    servers: [...(mission ? [mission] : []), ...(missionOnly ? [] : opts.residentMcp?.names ?? [])],
    missionServer: mission,
    resumedRequestTokens: opts.contextPreflight?.resumedRequestTokens ?? null,
    resumedFixedTokens: opts.contextPreflight?.resumedFixedTokens ?? null,
    resumedUnreadable: opts.contextPreflight?.resumedUnreadable === true,
    harness: CLAUDE_CONTEXT_HARNESS,
    listedConnectors: others.filter((status) => status.tools)
      .map((status) => ({ name: status.name, tokens: report!.perServerTokens + toolNameTokens(status.tools!) })),
  });
  // A server that listed no tools at all sends none.
  // A connected server that listed no tools sends none; one still connecting may list them later,
  // whatever it lists now.
  const unmeasured: UnmeasuredConnector[] = others.filter((status) => status.status === "pending" || status.tools?.length !== 0)
    .map((status) => status.status === "pending"
      ? { name: status.name, tools: null, connecting: true as const }
      : { name: status.name, tools: status.tools?.length ?? null });
  return {
    ...fit,
    ...(unmeasured.length ? { unmeasured } : {}),
    ...(read === null && othersPossible(opts, missionOnly) ? { statusUnread: true as const } : {}),
  };
}

/**
 * How long one context-breakdown read may take: Claude Code counts it locally, so a read that has
 * not answered by then is a stalled control, retried and then estimated instead.
 */
const CONTEXT_USAGE_READ_MS = 15_000;

/** `promise`, or a rejection with `message` once `ms` pass. */
async function beforeDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
      timer.unref?.();
    })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** How many times the start check reads Claude Code's context breakdown before estimating instead. */
const CONTEXT_USAGE_READS = 2;
/** The pause between those reads. */
const CONTEXT_USAGE_RETRY_MS = 500;

/** The servers' statuses once none is pending, or as they stand at `settleMs`; read at least once. */
async function settledMcpStatuses(query: ClaudeSdkQuery, settleMs: number): Promise<ClaudeSdkMcpStatus[] | null> {
  // Null until one read answers: no status says nothing about which servers are connecting.
  let statuses: ClaudeSdkMcpStatus[] | null = null;
  if (!query.mcpServerStatus) return statuses;
  const settleBy = Date.now() + settleMs;
  const readBy = Date.now() + Math.max(settleMs, CONTEXT_STATUS_READ_MS);
  for (;;) {
    const answer = await statusesBefore(query, readBy);
    if (answer === "rejected" || answer === "timeout") break;
    statuses = answer;
    if (!answer.some((status) => status.status === "pending") || Date.now() + RESIDENT_MCP_POLL_MS >= settleBy) break;
    await new Promise((resolve) => setTimeout(resolve, RESIDENT_MCP_POLL_MS));
  }
  return statuses;
}

/** Claude Code's spelling of a server name inside tool names (`mcp__<name>__<tool>`). */
function normalizedMcpName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * Claude Code's own measurement of the request this query would send, or null when it cannot say
 * (`docs/residents.md#when-a-launch-would-not-fit`).
 *
 * Waits, at most `settleMs`, for every server still `pending`, then asks for the `summary`
 * breakdown, which Claude Code counts locally from each part's length without a token-count call.
 * The window is the larger of the two Claude Code reports (`rawMaxTokens`, `maxTokens`). Everything it counts as in
 * use except the conversation is the fixed part; tool definitions it defers behind tool search are
 * not in use and are not counted. MCP servers are grouped by the name their status reports, with
 * Mission Control's own server left out of the connectors it names.
 */
export async function claudeContextFit(
  query: ClaudeSdkQuery,
  input: {
    settleMs: number;
    missionServer: string | null;
    instructions: string | null;
    /**
     * Whether the start may carry servers besides Mission Control's: then a status that could not be
     * read leaves the measurement unresolved (`ContextFit.statusUnread`), since a server still
     * connecting would be missing from it.
     */
    othersPossible?: boolean;
    /** How long one breakdown read may take (`CONTEXT_USAGE_READ_MS` unless given). */
    readMs?: number;
  },
): Promise<ContextFit | null> {
  if (!query.getContextUsage) return null;
  // Read at least once, for the servers' own names, even when nothing is waited for.
  const read = await settledMcpStatuses(query, input.settleMs);
  const statuses = read ?? [];
  let usage: ClaudeSdkContextUsage | null = null;
  // Read twice before giving up: a current CLI whose one read failed would otherwise fall to the
  // estimate, which refuses an ordinary resident with connectors it cannot size.
  for (let attempt = 1; !usage && attempt <= CONTEXT_USAGE_READS; attempt += 1) {
    try {
      usage = await beforeDeadline(query.getContextUsage({ detail: "summary" }), input.readMs ?? CONTEXT_USAGE_READ_MS, "Claude Code did not answer its context breakdown in time");
    } catch (error) {
      console.warn(`[claude-sdk] could not read the session's context breakdown (attempt ${attempt} of ${CONTEXT_USAGE_READS}):`, error);
      if (attempt < CONTEXT_USAGE_READS) await new Promise((resolve) => setTimeout(resolve, CONTEXT_USAGE_RETRY_MS));
    }
  }
  if (!usage) return null;
  // The larger of the two: Claude Code describes `rawMaxTokens` as the model's own window, but the
  // `/context` twin of this answer says it may be a smaller compaction-policy window. Measuring
  // against the larger never refuses a request the model would take.
  const window = Math.max(usage.rawMaxTokens || 0, usage.maxTokens || 0);
  if (!window) return null;
  const isConversation = (category: ClaudeSdkContextUsage["categories"][number]) =>
    category.id === "messages" || (category.id === undefined && category.name === "Messages");
  const used = usage.categories.filter((category) => category.kind === "used");
  const conversationTokens = used.filter(isConversation).reduce((sum, category) => sum + category.tokens, 0);
  const fixedTokens = used.filter((category) => !isConversation(category)).reduce((sum, category) => sum + category.tokens, 0);
  const display = new Map(statuses.map((status) => [normalizedMcpName(status.name), status.name]));
  const mission = input.missionServer ? normalizedMcpName(input.missionServer) : null;
  const byServer = new Map<string, number>();
  const add = (server: string, tokens: number) => {
    const key = normalizedMcpName(server);
    if (key === mission || tokens <= 0) return;
    byServer.set(key, (byServer.get(key) ?? 0) + tokens);
  };
  for (const tool of usage.mcpTools ?? []) if (tool.isLoaded !== false) add(tool.serverName, tool.tokens);
  for (const entry of usage.mcpInstructions ?? []) add(entry.serverName, entry.tokens);
  const connectors = [...byServer].map(([key, tokens]) => ({ name: display.get(key) ?? key, tokens }))
    .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  return {
    source: "harness",
    model: usage.model || null,
    window,
    fixedTokens,
    conversationTokens,
    connectors,
    instructionsTokens: input.instructions ? estimateCopilotTokens(input.instructions) : null,
    pendingConnectors: statuses.filter((status) => status.status === "pending" && normalizedMcpName(status.name) !== mission).map((status) => status.name),
    ...(read === null && input.othersPossible ? { statusUnread: true as const } : {}),
    harness: CLAUDE_CONTEXT_HARNESS,
  };
}

/** Claude Code, as a fit names it (`ContextFit.harness`). */
const CLAUDE_CONTEXT_HARNESS = { name: AGENT_IDENTITY.claude.label, alwaysLoad: capabilitiesFor("claude").contextReport?.alwaysLoad ?? true };

/** Whether a resident's start may carry MCP servers besides Mission Control's. */
function othersPossible(opts: SdkLaunchOptions, missionOnly: boolean): boolean {
  if (missionOnly || !opts.residentMcp) return false;
  return opts.residentMcp.names.length > 0 || opts.residentMcp.nativeSources === "all";
}

/**
 * What is wrong with the servers Claude reports for a resident's start, or null. Every server in
 * the set must be configured and must not have failed, be switched off, or wait on a login: a
 * resident never runs silently without one of its servers. With `exact`, a server outside the set
 * is wrong too; a resident on all native sources has those by design, and they are not checked.
 *
 * A remote server Claude Code connects to itself presents the operator's stored OAuth login. With
 * no usable login - never signed in, or a token it could not refresh - Claude reports it
 * `needs-auth` (measured on Claude Code 2.1.317), and caches that verdict by server name alone, so
 * a later start may report it again without trying. A server behind a login that is reached through the
 * launcher's bridge instead is reported `failed`, because the bridge cannot present one.
 */
function residentMcpStatusProblem(
  statuses: ReadonlyArray<{ name: string; status: string }>,
  allowed: ReadonlySet<string>,
  exact: boolean,
): string | null {
  const extra = exact ? statuses.find((status) => !allowed.has(status.name) && status.status !== "disabled") : undefined;
  if (extra) return `configured the MCP server ${extra.name}, which is not in its snapshot`;
  const reported = new Map(statuses.map((status) => [status.name, status.status]));
  for (const name of allowed) {
    const state = reported.get(name);
    if (state === undefined) return `did not configure its MCP server ${name}`;
    if (state === "disabled") return `has its MCP server ${name} switched off`;
    if (state === "needs-auth") {
      return `cannot use its MCP server ${name}, which needs a login Claude Code does not have or could not refresh; sign in to ${name} with /mcp in Claude Code, then launch again`;
    }
    if (state === "failed") return `could not connect to its MCP server ${name}`;
  }
  return null;
}

type ResidentMcpStatuses = Array<{ name: string; status: string }>;

/** The query's server statuses, or why it gave none before the deadline. */
async function statusesBefore(query: ClaudeSdkQuery, deadline: number): Promise<ResidentMcpStatuses | "rejected" | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  const answer = await Promise.race([
    query.mcpServerStatus!().catch((): "rejected" => "rejected"),
    new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), Math.max(0, deadline - Date.now()));
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return answer;
}

/**
 * Why Claude's report does not confirm a resident's set, or null when it does. A server still
 * pending is asked about again until the deadline. Anything that leaves the set unconfirmed - no
 * status call, a rejected or unanswered one, or a server still starting at the deadline - is a
 * refusal: a resident never starts without knowing it has the servers its profile selected.
 */
async function residentMcpUnconfirmed(
  query: ClaudeSdkQuery,
  allowed: ReadonlySet<string>,
  exact: boolean,
  settleMs: number,
  observedAuth: () => string | null,
): Promise<string | null> {
  const authBefore = observedAuth();
  if (authBefore) return claudeAuthProblem(authBefore, "session-output");
  if (!query.mcpServerStatus) return "cannot report its MCP servers, so their set cannot be confirmed";
  const whole = Math.max(1, Math.round(settleMs / 1000));
  const seconds = `${whole} second${whole === 1 ? "" : "s"}`;
  const deadline = Date.now() + settleMs;
  for (;;) {
    const answer = await statusesBefore(query, deadline);
    // The login outranks whatever the servers say: a process that cannot authenticate reports
    // them missing or unanswered, which is not their fault.
    const auth = observedAuth();
    if (auth) return claudeAuthProblem(auth, "session-output");
    if (answer === "rejected") return "could not report its MCP servers, so their set cannot be confirmed";
    if (answer === "timeout") return `did not report its MCP servers within ${seconds}`;
    const problem = residentMcpStatusProblem(answer, allowed, exact);
    if (problem) return problem;
    const pending = answer.find((status) => allowed.has(status.name) && status.status === "pending");
    if (!pending) return null;
    if (Date.now() + RESIDENT_MCP_POLL_MS >= deadline) return `was still starting its MCP server ${pending.name} after ${seconds}`;
    await new Promise((resolve) => setTimeout(resolve, RESIDENT_MCP_POLL_MS));
  }
}

/**
 * Confirm the CLI configured exactly Mission's server and the run's snapshot, and that each one
 * connected - the direct check behind `strictMcpConfig`, which also covers sources no fixture can
 * reach, such as managed configuration. A start that cannot be confirmed is refused.
 *
 * A resident on all native sources is not pinned, so only what Mission Control put in its set -
 * its own server and the profile's custom servers - must connect. A native server or connector
 * that fails or waits on a login is left to Claude Code, as in a terminal session.
 *
 * A Claude Code process that cannot sign in to Claude never initializes far enough to report its
 * servers, so the server check alone would name whichever one it looked for first. The login is
 * therefore checked first: `refuseUnauthenticatedResident` before the process starts, and
 * `observedAuth` - what the process itself reported - before each reading of the servers and
 * once more before a server refusal, since its failure frame can land while a reading is out.
 *
 * A refusal waits, at most `outcomeMs`, for the process's start outcome first (see
 * `ClaudeStartObservation`), so an authentication failure reported just after the servers were
 * read still takes priority. Only a start already being refused pays that wait.
 *
 * Throws the refusal without closing the query: `ClaudeSdkSession.checkStart`, the one caller,
 * ends the session with this reason and then closes it.
 */
async function verifyResidentMcp(
  query: ClaudeSdkQuery,
  opts: SdkLaunchOptions,
  settleMs: number,
  outcomeMs: number,
  observed: ClaudeStartObservation,
): Promise<void> {
  const allowed = new Set([...(opts.residentMcp?.names ?? []), ...(opts.mcp ? [opts.mcp.serverName] : [])]);
  const exact = opts.residentMcp?.nativeSources !== "all";
  const problem = await residentMcpUnconfirmed(query, allowed, exact, settleMs, observed.authFailure);
  if (!problem) return;
  // A process that cannot authenticate can report its servers missing before its failure frame
  // arrives. Before blaming a server, wait - bounded - for the process to say how its start went.
  if (!observed.authFailure()) await settlesWithin(observed.outcome, outcomeMs);
  const auth = observed.authFailure();
  throw new Error(`${RESIDENT_SUBJECT} ${auth ? claudeAuthProblem(auth, "session-output") : problem}`);
}

const RESIDENT_SUBJECT = "this resident's Claude Code session";

/**
 * How long a refused resident start waits for its process to say how its start went before the
 * refusal blames a server. An authentication failure lands within the first API round trip.
 */
const RESIDENT_AUTH_OUTCOME_MS = 10_000;

/** What a start check can learn from the process it checks, by reading its own output. */
interface ClaudeStartObservation {
  /** Claude Code's words for why this process could not authenticate, once it has said so. */
  authFailure: () => string | null;
  /** Settles once the process failed to authenticate, answered, closed its turn, or ended. */
  outcome: Promise<void>;
}

/** The length of Claude's shorter plan window: a limit reached in it has reset this long after. */
export const CLAUDE_FIVE_HOUR_WINDOW_MS = 5 * 3_600_000;

/**
 * Until when the stored Claude plan windows block the account, in epoch ms, or null.
 *
 * Only a window that is used up blocks: the seven-day window always resets days ahead, so waiting
 * for every stored window would hold a resident on its fallback for most of a week after a
 * five-hour limit. A used-up window whose reset has already passed no longer blocks.
 *
 * `exhaustedAt` is when a turn closed on the usage limit. The stored reading changes only when a
 * window's values do, so one no newer than that cannot have seen the limit, and may be absent or
 * read below 100%. Trusting it alone would send the resident straight back to a spent account. So
 * until a newer reading decides, the account stays blocked until the stored five-hour window's
 * reset when that falls after the limit (the window it was hit in), else for a whole five-hour
 * window from it.
 */
export function claudeUsageBlockedUntil(reading: RateLimits | null, now: number, exhaustedAt: number | null = null): number | null {
  let until: number | null = null;
  for (const window of [reading?.fiveHour, reading?.sevenDay]) {
    if (!window || window.usedPercentage < 100) continue;
    const resetsAt = window.resetsAt * 1000;
    if (resetsAt > now && (until === null || resetsAt > until)) until = resetsAt;
  }
  if (exhaustedAt !== null && !(reading && reading.updatedAt > exhaustedAt)) {
    const windowReset = reading?.fiveHour ? reading.fiveHour.resetsAt * 1000 : null;
    const held = windowReset !== null && windowReset > exhaustedAt ? windowReset : exhaustedAt + CLAUDE_FIVE_HOUR_WINDOW_MS;
    if (held > now && (until === null || held > until)) until = held;
  }
  return until;
}

/**
 * Refuse a resident's start, before its Claude Code process exists, when `claude auth status`
 * under the run's own environment says the login cannot be used. Runs ahead of the MCP check on
 * every start: launch, resume, and the relaunch after a lost login. A status that cannot be read
 * is no verdict, and the start goes ahead to the checks after it.
 */
async function refuseUnauthenticatedResident(
  deps: ClaudeSdkDeps,
  executable: string,
  env: Record<string, string | undefined>,
  cwd: string,
): Promise<void> {
  if (!deps.authProblem) return;
  const problem = await deps.authProblem(executable, env, cwd).catch(() => null);
  if (problem) throw new Error(`${RESIDENT_SUBJECT} ${claudeAuthProblem(problem, "login-status")}`);
}

export function claudeSdkSpec(deps: ClaudeSdkDeps = defaultClaudeSdkDeps): SdkSpec {
  const settleMs = deps.residentMcpSettleMs ?? RESIDENT_MCP_SETTLE_MS;
  const preflightSettleMs = deps.contextPreflightSettleMs ?? CONTEXT_PREFLIGHT_SETTLE_MS;
  const outcomeMs = deps.residentAuthOutcomeMs ?? RESIDENT_AUTH_OUTCOME_MS;
  const authTiming: ClaudeAuthTiming = {
    turnGraceMs: deps.authFailureTurnGraceMs ?? DEFAULT_AUTH_TIMING.turnGraceMs,
    drainMs: deps.authRecoveryDrainMs ?? DEFAULT_AUTH_TIMING.drainMs,
  };
  return {
    clientMessageIds: true,
    answersRequests: CLAUDE_ANSWERS_REQUESTS,
    async accountProblem(): Promise<string | null> {
      if (!deps.authProblem) return null;
      let executable: string;
      try { executable = await deps.executable(); } catch { return null; }
      return deps.authProblem(executable, deps.env()).catch(() => null);
    },
    async launch(opts: SdkLaunchOptions): Promise<LaunchedSdkSession> {
      // Every decision a Claude SDK session asks goes through `request_input` - with its
      // context and per-option tradeoffs - never the built-in `AskUserQuestion`. That needs
      // the Mission Control MCP server on this very launch, so a launch without it is
      // REFUSED rather than started: keeping the built-in would let the session ask a
      // decision with no room for its context, and removing it with no replacement would
      // leave the agent no way to ask at all. Checked before anything is started.
      // A launch given the phone inbox's approval gate (Remote Control preview on) pre-approves
      // its two tools: were they asked about in a phone turn, the answer tool itself would be
      // declined and relayed, and the phone could never answer anything.
      const askChannel = sdkAskChannel(opts.mcp?.serverName ?? null, [
        ...(opts.preapprovedMissionTools ?? []),
        ...(opts.remoteApprovals ? REMOTE_INBOX_TOOLS : []),
      ]);
      if (!askChannel) {
        throw new Error(
          "Claude sessions on the Agent SDK runtime ask every decision through Mission Control's " +
            "request_input tool, but this launch was not given Mission Control's MCP server " +
            "(is the MCP bundle built? run: npm run build)",
        );
      }
      const session = new ClaudeSdkSession(opts.cwd, opts.resume, authTiming);
      if (opts.refuseToolCall) session.refuseToolCall = opts.refuseToolCall;
      if (opts.remoteApprovals) session.remoteApprovals = opts.remoteApprovals;
      if (deps.remoteControlTimeoutMs !== undefined) session.remoteControlTimeoutMs = deps.remoteControlTimeoutMs;
      if (opts.remoteControl) session.restoreRemoteControl(opts.remoteControl);
      // Turn one is queued before the query is constructed, so the first thing the CLI
      // reads is the intent - there is no separate "type the prompt" step to race.
      // Claude normally reports the conversation on turn one. Pin a fresh SDK
      // UUID instead so takeover can bind it before any work enters the stream.
      const openingId = opts.deferResidentOpening && !opts.resume ? randomUUID() : undefined;
      // A launch the start preflight measures holds its opening turn until the check passes:
      // sent first, it would reach a request that does not fit, and a restart with Mission
      // Control's server alone would start without it.
      const preflight = opts.contextPreflight;
      const holdOpening = !!preflight && !!opts.prompt && !opts.deferResidentOpening;
      if (opts.prompt && !opts.deferResidentOpening && !holdOpening) session.seed(opts.prompt);
      const permissionMode = sdkPermissionMode(opts.permissionMode);
      // The ask redirect leads and the operator's standing instructions follow, the order the
      // terminal launch joins them in (`systemPromptAppendArgs`).
      const remoteSection = opts.remoteApprovals && opts.mcp?.serverName ? remoteControlGuidance(opts.mcp.serverName) : null;
      const systemPromptAppend = [askChannel.redirect, remoteSection, opts.standingInstructions]
        .filter((part): part is string => !!part)
        .join("\n\n");
      // A voice practice task runs the scripted player instead of `claude`; every other launch
      // pins the operator's own binary.
      const executable = opts.scriptedAgent?.script ?? await deps.executable();
      const scriptedRuntime = opts.scriptedAgent?.runtime;
      // This session's trace context, which also clears any `TRACEPARENT` the daemon
      // inherited. Claude Code reads it at each interaction span in an SDK session; it
      // needs no `CLAUDE_CODE_PROPAGATE_TRACEPARENT`, which governs OUTBOUND headers.
      // And this launch's work unit, which also clears any `WORK_UNIT_ID` the daemon
      // inherited. The in-session relaunch reuses this environment, so it carries the same
      // value and is not a new decision.
      const env = withWorkUnit(
        withAgentTraceContext(
          withAdvisorEnv(withUncheckedActionsKept(withArtifactTool({ ...deps.env(opts.cwd, opts.stateHome, opts.namedEnvironment), ...(opts.residentStateDir ? { RESIDENT_STATE_DIR: opts.residentStateDir } : {}) })), opts.advisorModel),
          opts.traceContext,
        ),
        opts.workUnitId,
      );
      // A resident's login is checked before anything is started or any MCP credential issued,
      // so an expired login is reported as itself and never as a server that did not appear.
      if (opts.residentMcp) await refuseUnauthenticatedResident(deps, executable, env, opts.cwd);
      opts.assertCanStart?.();
      const options: ClaudeSdkQueryOptions = {
        cwd: opts.cwd,
        pathToClaudeCodeExecutable: executable,
        env,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.effort ? { effort: opts.effort } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        // The ask-channel redirect and the operator's repository standing instructions, as
        // a NON-DESTRUCTIVE append.
        //
        // The preset object is the only form that can do this. A bare `string` here
        // REPLACES Claude Code's own system prompt, which would turn an embedded session
        // into a different agent from the dispatched pane running the same task. Omitted
        // entirely when there is nothing to send.
        ...(systemPromptAppend
          ? {
              systemPrompt: {
                type: "preset" as const,
                preset: "claude_code" as const,
                append: systemPromptAppend,
              },
            }
          : {}),
        allowedTools: askChannel.allowedTools,
        disallowedTools: askChannel.disallowedTools,
        // A system resident keeps only the built-ins it was launched with (`builtinTools`), so
        // Bash, file edits, web fetches, subagents and skills are not offered to it at all. The
        // list carries ToolSearch: without it Claude Code turns tool search off and sends every
        // connector's full definition on every request.
        // Spread conditionally so every other session's options object is what it always was.
        ...(opts.builtinTools ? { tools: [...opts.builtinTools] } : {}),
        // The secondary worktrees of a multi-repo task. Spread conditionally so an
        // ordinary session's options object is exactly what it always was.
        //
        // Launch-time is the ONLY moment this can be said. The runtime `addDirectories`
        // control request requires its argument to be a strict subdirectory of cwd or of
        // a directory named here, so a sibling checkout is unreachable to a session that
        // did not start with it.
        //
        // This session's private skill folder rides the same option: Claude loads the
        // `.claude/skills` of every additional directory (`sessionSkills` in the capability).
        ...((opts.extraDirs.length > 0 || opts.residentStateDir || opts.sessionSkillsDir)
          ? { additionalDirectories: [
            ...opts.extraDirs,
            ...(opts.residentStateDir ? [opts.residentStateDir] : []),
            ...(opts.sessionSkillsDir ? [opts.sessionSkillsDir] : []),
          ] }
          : {}),
        // Makes `bypassPermissions` REACHABLE for this session. It does not enter it, and
        // reading it as "skip permissions" is the mistake to avoid: the CLI has two
        // separate flags, and this option compiles to the weaker one.
        //
        //   --allow-dangerously-skip-permissions  Enable bypassing all permission checks
        //                                         as an option, WITHOUT it being enabled
        //                                         by default.
        //   --dangerously-skip-permissions        Bypass all permission checks.
        //
        // The vendor bundle emits the first (`if(b)H.push("--allow-dangerously-skip-permissions")`)
        // and emits `--permission-mode` separately, so what the operator picked still decides
        // what happens. Unconditional here for the same reason it is safe: the mode is the
        // gate, this is only the permission to reach it.
        //
        // Unconditional is also the only thing that WORKS, which is the part worth keeping.
        // `bypassPermissions` is not just a launch choice - `harness-capabilities.ts` lists
        // it in `pickable` with `liveControl: { kind: "cycle" }`, so the chip can switch a
        // running session into it through `setPermissionMode`. The vendor's live setter takes
        // the mode ALONE (`sdk.d.ts:2300`), with nowhere to carry this flag, so launch is the
        // only moment it can ever be declared. Deriving it from the launch mode would leave
        // every session that started in any other mode unable to reach bypass at all.
        allowDangerouslySkipPermissions: true,
        ...(opts.resume ? { resume: opts.resume } : {}),
        ...claudeFlagOptions(opts),
        // The ask channel's allow, disallow and redirect are rendered above on every launch
        // (`sdkAskChannel`; a launch without the Mission server is refused at the top), so a
        // decision this session asks goes through `request_input` with its context and
        // tradeoffs, as on every other runtime.
        canUseTool: session.canUseTool,
        hooks: session.hooks(),
        // CLAUDE.md, skills and the operator's settings - the same sources an
        // interactive session loads. Without this the SDK starts with none of them,
        // which would make an embedded session a different agent from a dispatched pane.
        settingSources: ["user", "project", "local"],
        // Mission Control decides when a session is over (a task settles it, or a human
        // kills it). A turn ceiling here would end one mid-work with no way to say so.
        includePartialMessages: false,
      };
      session.configureRelaunch(async (prompt, resume, modelOverride, onFailedStartClosure) => {
        const { resume: _previousResume, ...base } = options;
        // The relaunch after a lost login is a start like any other: an operator who has not
        // signed in again is told so before a replacement process is started.
        if (opts.residentMcp) await refuseUnauthenticatedResident(deps, executable, env, opts.cwd);
        opts.assertCanStart?.();
        // A resident's launcher credentials are single-use and were spent by the process being
        // replaced, so the replacement mints its own.
        const fresh = await deps.query({
          childOwner: opts.childOwner,
          ...(scriptedRuntime ? { scriptedRuntime } : {}),
          assertCanStart: opts.assertCanStart,
          onFailedStartClosure,
          prompt,
          options: {
            ...base,
            ...claudeFlagOptions(opts, session.missionOnly),
            // The original options predate any accepted live model change.
            ...(modelOverride ? { model: modelOverride } : {}),
            resume,
          },
        });
        // The replacement starts its servers again, so the session holds it to the same start
        // check as the first, once it is attached; a refusal there ends the session with its reason.
        return fresh;
      });
      if (preflight) session.contextPlace = preflight.place;
      session.missionServer = opts.mcp?.serverName ?? null;
      session.standingInstructions = opts.standingInstructions ?? null;
      if (opts.residentMcp || preflight) {
        session.configureStartCheck(async (query, observed) => {
          // Started with Mission Control's server alone, the run's own snapshot is not in its set.
          if (opts.residentMcp) await verifyResidentMcp(query, session.missionOnly ? { ...opts, residentMcp: undefined } : opts, settleMs, outcomeMs, observed);
          if (!preflight) return;
          const measured = await claudeContextFit(query, {
            settleMs: preflightSettleMs,
            missionServer: opts.mcp?.serverName ?? null,
            instructions: opts.standingInstructions ?? null,
            othersPossible: othersPossible(opts, session.missionOnly),
            readMs: deps.contextUsageReadMs,
          });
          // Claude Code could not say, as an older CLI or a transport without the control cannot:
          // the documented estimate stands in (`estimateRequestFit`), from what this start names.
          // The first request also carries the opening this start holds until the check passes.
          // Only while it is still waiting: a check run again after authentication recovery
          // measures a conversation that already holds it.
          // A resume's first turn is the continuation an interrupted restore sends, if any.
          const firstTurn = opts.resume
            ? (session.untouched ? preflight.continuationPrompt ?? null : null)
            : (session.openingSent ? null : opts.prompt);
          const fit = withOpening(
            measured ?? claudeEstimatedFit(opts, session.missionOnly, await settledMcpStatuses(query, preflightSettleMs)),
            firstTurn,
          );
          session.contextFit = measured;
          // An estimate counts only what is known to be sent, so this never overstates the fixed
          // part: a resume that takes it off its last request counts the conversation in full.
          session.contextFixedTokens = fit.fixedTokens;
          const outcome = preflightOutcome(fit, { ...preflight, canDropConnectors: !session.missionOnly && session.untouched });
          if (outcome.kind === "fits") {
            // The query was admitted to measure context, not to send its held opening turn.
            const releaseOpening = holdOpening && !session.openingSent;
            if (releaseOpening) opts.assertCanStart?.();
            session.emitContextNotice(session.missionOnly ? session.droppedNotice : null);
            if (releaseOpening) session.seed(opts.prompt);
            return;
          }
          if (outcome.kind === "refuse") throw new Error(outcome.message);
          // A system resident: start again with Mission Control's own server only, for this start
          // and every resume of it, then hold the replacement to this same check.
          opts.assertCanStart?.();
          session.missionOnly = true;
          session.droppedNotice = { kind: "connectors_dropped", message: outcome.message, at: Date.now() };
          console.warn(`[claude-sdk] ${session.droppedNotice.message}`);
          const fresh = await session.replaceUntouched(prompt => deps.query({
            childOwner: opts.childOwner, ...(scriptedRuntime ? { scriptedRuntime } : {}), prompt,
            assertCanStart: opts.assertCanStart,
            options: { ...(openingId ? { ...options, sessionId: openingId } : options), ...claudeFlagOptions(opts, true) },
          }));
          await session.checkStart(fresh);
        });
      }
      const query = await deps.query({
        childOwner: opts.childOwner,
        ...(scriptedRuntime ? { scriptedRuntime } : {}),
        assertCanStart: opts.assertCanStart,
        prompt: session.input(),
        options: openingId ? { ...options, sessionId: openingId } : options,
      });
      session.attach(query);
      await session.checkStart(query);
      session.remoteControlStarted();
      if (openingId) {
        try {
          session.bindOpening(openingId);
          opts.deferResidentOpening!(opts.prompt);
        } catch (error) {
          await session.stop();
          throw error;
        }
      }
      return session;
    },
  };
}

/** The 60-second limit on one Remote Control request, told apart from the CLI's own refusals. */
class RemoteControlTimeout extends Error {
  constructor() {
    super(REMOTE_CONTROL_TIMEOUT_MESSAGE);
  }
}

/** The CLI's own message, verbatim, for the error state. Never carries the link: none is sent back on failure. */
function remoteControlError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.trim() || "Remote Control could not start.";
}

/** The shipped driver. See `HARNESSES.claude.sdk`. */
export const claudeSdk: SdkSpec = claudeSdkSpec();
