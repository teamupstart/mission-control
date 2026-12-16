import { ResumeDeferred } from "../restore-deferred.ts";
import { configuredDeveloperInstructions, requireCodexInputTools } from "./input-config.ts";
import { MISSION_MCP_ALLOWED_CALLS_ENV, parseMissionMcpAllowedCalls } from "@shared/mission-mcp-calls.ts";
import { injectionFingerprint } from "../../injections.ts";
import { appendBeforeRequestLine } from "@shared/voice-direct-answers.ts";
import { codexResidentCompactionLimit } from "./compaction.ts";
import { CompactionCompletion } from "../compaction.ts";
import type { ThreadCompactStartParams, ThreadCompactStartResponse } from "./app-server/protocol.ts";
import { randomUUID } from "node:crypto";
import type {
  PaneOption,
  PermissionMode,
  SdkSendDisposition,
  SessionRequestQuestion,
  ThinkingLevel,
} from "@shared/types.ts";
import { opensPullRequest, pullRequestEdit, pullRequestUrlsIn } from "@shared/pr-command.mjs";
import { checkPullRequestEdit } from "@shared/hook-bridge.mjs";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import { operatorInputGuidance } from "../../ask-channel-prompt.ts";
import type { StandingInstructionsMechanism } from "@shared/standing-instructions.ts";
import { CodexSubagents } from "./subagents.ts";
import { SubagentEmitter } from "../../sdk/subagent-emitter.ts";
import { EventStream } from "../../sdk/event-stream.ts";
import type {
  SdkEvent,
  SdkLaunchOptions,
  LaunchedSdkSession,
  SdkSessionHandle,
  SdkSpec,
  SdkTurn,
  SdkTurnFailure,
  SdkUsage,
  SessionRequest,
  SessionRequestAnswer,
} from "../types.ts";
import { AppServerClient } from "./app-server/client.ts";
import { isPromptOverflow, isProviderCapacityMessage, isUsageExhaustion } from "../../llm/provider-failure.ts";
import { providerOverflowFigures, turnOverflowMessage } from "@shared/context-fit.ts";
import type {
  AskForApproval,
  ApprovalsReviewer,
  CommandExecutionApprovalDecision,
  CommandExecutionRequestApprovalParams,
  ErrorNotification,
  FileChangeApprovalDecision,
  FileChangeRequestApprovalParams,
  FileUpdateChange,
  InitializeParams,
  InitializeResponse,
  ItemCompletedNotification,
  ItemStartedNotification,
  RequestId,
  SandboxMode,
  SandboxPolicy,
  SkillsExtraRootsSetParams,
  SkillsExtraRootsSetResponse,
  ThreadItem,
  ThreadResumeParams,
  ThreadStartedNotification,
  ThreadResumeResponse,
  ThreadStartParams,
  ThreadStartResponse,
  ThreadStatus,
  ThreadStatusChangedNotification,
  ThreadTokenUsageUpdatedNotification,
  ToolRequestUserInputParams,
  ToolRequestUserInputResponse,
  TurnCompletedNotification,
  TurnError,
  TurnStartParams,
  TurnStartResponse,
  TurnSteerParams,
  TurnSteerResponse,
  TurnStartedNotification,
  UserInput,
} from "./app-server/protocol.ts";
import { defaultCodexSdkDeps, type CodexSdkDeps } from "./sdk-deps.ts";
import {
  codexNativeResidentMcpArgs,
  checkCodexNativeResidentMcp,
  codexResidentMcpVerdict,
  operatorRolloutPath,
  prepareResidentCodexHome,
} from "./resident-home.ts";

// Codex, driven EMBEDDED - `codex app-server` JSON-RPC behind `SdkSpec` (C10).
//
// The second driver, and the one that proves the seam: nothing above `SdkSessionHandle`
// gained an arm for it. Approvals that a pane could only show as a numbered screen arrive
// here as answerable requests with correlation ids, and the supervisor, the registry and
// the answer routes are the same ones Claude's driver already uses.
//
// ## What this module is allowed to know
//
// The app-server vocabulary stops here and in `app-server/`. Everything above speaks
// `SdkEvent` and `SessionRequest`. The READ path is untouched and keeps working for free:
// `thread/start` hands back the rollout it is about to write, so `bound` carries a real
// `transcriptPath`, and `codexTranscript.locate` / `codexUsage` go on reading the same
// `~/.codex/sessions/…` file they read for a pane-backed session (C5). A dispatched
// terminal Codex still takes `prepareCodexLaunch`'s launch-scoped hook overrides; an
// embedded one takes none, because the event stream supersedes them.
//
// ## The seam
//
// `CodexSdkDeps.connect` is this file's `PaneDeps.pane`: a test hands back a transport
// over scripted frames and drives the REAL client, the REAL projections and the REAL
// answer mapping with no `codex` on the machine. `sdk-deps.ts` is the only module that
// spawns one.

/**
 * A command or file-change approval, as three rows.
 *
 * The same three labels Claude's driver uses, and deliberately: `/select-option` echoes
 * the label back and both runtimes verify it with `optionRowMiss`, so a human answering an
 * approval and a human answering a permission prompt are doing the same thing on the same
 * card. Changing a spelling invalidates an ask already on someone's screen (a 409, and
 * they click again) so they are named once, here.
 */
const ACCEPT_LABEL = "Yes";
const ACCEPT_ALWAYS_LABEL = "Yes, and don't ask again";
const DECLINE_LABEL = "No";
const FINAL_ANSWER_COMPLETION_GRACE_MS = 250;

/**
 * The launch-scoped appendix that keeps a requested choice inside Mission Control.
 *
 * This is a developer instruction rather than `baseInstructions`: the latter replaces
 * Codex's model-specific base prompt. The app-server also treats a request-level developer
 * instruction as an override, not an append, so launch reads and preserves the effective
 * configured value before adding this text below.
 */
const MISSION_CONTROL_REVIEW_INSTRUCTION = operatorInputGuidance();

/**
 * What a `permissionMode` MEANS to the app-server, and the exact inverse of what
 * `parseRolloutPermissionModeRead` (`rollout.ts`) reads back out of a rollout.
 *
 * That round trip is the point, and it is what makes this table checkable rather than
 * asserted: the card's mode chip is rendered from the rollout's `turn_context`, so a
 * posture written here that the reader cannot map back is a session whose chip goes blank
 * or, worse, reads as a mode nobody selected. `codex-sdk-modes.test.ts` drives one against
 * the other.
 *
 * `approvalsReviewer` is on this table because Codex's own four profiles are not
 * distinguishable without it: `askForApproval` and `approveForMe` are the SAME sandbox and
 * the SAME approval policy, and the only thing that separates them - in the menu, and in
 * the reader - is who the approval is routed to. Leaving it unset would make "Approve for
 * me" a row that silently applies whatever `~/.codex/config.toml` already said, which is
 * the class of lie `pastePlaceholder: null` exists to prevent.
 *
 * The phase plan proposed `never` + `workspace-write` for `approveForMe`; the repository's
 * measured reader says otherwise, and the reader wins - it was written against a real
 * rollout from codex-cli 0.145.0 and it is what the dashboard actually renders.
 */
export interface CodexPosture {
  sandbox: SandboxMode;
  approvalPolicy: AskForApproval;
  approvalsReviewer: ApprovalsReviewer;
}

export const CODEX_POSTURES = {
  readOnly: { sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user" },
  askForApproval: {
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  },
  approveForMe: {
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
  },
  fullAccess: {
    sandbox: "danger-full-access",
    approvalPolicy: "never",
    approvalsReviewer: "user",
  },
} as const satisfies Partial<Record<PermissionMode, CodexPosture>>;

/**
 * The posture for a mode, or null when this build has nothing to say about it.
 *
 * Null is what a launch with no `permissionMode` gets too, and both mean the same thing:
 * send NO overrides and let the operator's own `~/.codex/config.toml` decide, which is
 * byte-identical to what a terminal dispatch with auto mode off produces. A Claude mode
 * arriving here (they share one `PermissionMode` union) is not translated into the nearest
 * Codex profile - a mode nobody picked is worse than the operator's own default.
 */
export function codexPosture(mode: PermissionMode | null): CodexPosture | null {
  if (!mode) return null;
  return (CODEX_POSTURES as Partial<Record<PermissionMode, CodexPosture>>)[mode] ?? null;
}

/**
 * A system resident's posture on its fallback (`SdkLaunchOptions.systemSandbox`): read-only, and
 * approvals `never`, so no command can be approved out of the sandbox, by anyone. Not one of the
 * operator's permission modes, and no mode change reaches it.
 */
export const CODEX_SYSTEM_SANDBOX_POSTURE = {
  sandbox: "read-only",
  approvalPolicy: "never",
  approvalsReviewer: "user",
} as const satisfies CodexPosture;

/** The posture a launch configuration runs under: the system sandbox's, or its permission mode's. */
function launchPosture(config: Pick<LaunchConfig, "permissionMode" | "systemSandbox">): CodexPosture | null {
  return config.systemSandbox ? CODEX_SYSTEM_SANDBOX_POSTURE : codexPosture(config.permissionMode);
}

/**
 * Codex features that reach outside a read-only sandbox by their own design: connected apps and
 * plugins, the browser, computer use, local automation, and sub-agents whose tool calls this
 * session does not see. A system resident's fallback starts with every one of them off, through
 * process flags, so `config/read` and every thread the app-server opens share the same switch.
 * A name an older Codex does not know is ignored, and so is the tool it would have named.
 */
export const CODEX_SYSTEM_SANDBOX_FEATURES_OFF = [
  "apps",
  "plugins",
  "remote_plugin",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "in_app_browser",
  "computer_use",
  "in_app_local_automation",
  "multi_agent",
  "multi_agent_v2",
] as const;

/** The process flags that switch those features and web search off. */
export function codexSystemSandboxArgs(): string[] {
  return [...CODEX_SYSTEM_SANDBOX_FEATURES_OFF.flatMap((name) => ["-c", `features.${name}=false`]), "-c", 'web_search="disabled"'];
}

/**
 * Why Codex's effective configuration still offers a tool that reaches outside the sandbox, or
 * null when every feature above reads off and web search is disabled. Read before the thread
 * opens, so the boundary rests on what Codex applied rather than on the flags that asked for it.
 */
export function codexSystemSandboxConfigProblem(read: unknown): string | null {
  const config = typeof read === "object" && read !== null && "config" in read ? (read as { config: unknown }).config : null;
  if (typeof config !== "object" || config === null) return "Codex did not report its configuration, so the fallback's tools outside the sandbox cannot be confirmed off";
  const { features, web_search: webSearch } = config as { features?: unknown; web_search?: unknown };
  const on = CODEX_SYSTEM_SANDBOX_FEATURES_OFF.filter((name) => typeof features !== "object" || features === null || (features as Record<string, unknown>)[name] !== false);
  if (on.length > 0) return `Codex kept ${on.join(", ")} on, which reach outside the fallback's read-only sandbox`;
  if (webSearch !== "disabled") return "Codex kept web search on, which reaches outside the fallback's read-only sandbox";
  return null;
}

/**
 * Why a tool item a system resident's fallback started reaches outside its sandbox, or null when
 * it stays inside: a shell command or file change the sandbox holds, or a call to Mission
 * Control's own server. The backstop behind `CODEX_SYSTEM_SANDBOX_FEATURES_OFF`: an item it
 * names ends the session, on any turn.
 */
export function codexSystemSandboxItemProblem(item: ThreadItem, missionServer: string): string | null {
  switch (item.type) {
    case "mcpToolCall":
      return item.server === missionServer ? null : `the MCP server ${item.server}`;
    case "dynamicToolCall":
      return `the tool ${item.namespace ? `${item.namespace}.` : ""}${item.tool}`;
    case "webSearch":
      return "web search";
    case "collabAgentToolCall":
      return "a sub-agent";
    default:
      return null;
  }
}

/**
 * Why a thread's reported sandbox is not a system resident's, or null when it is read-only with no
 * network. Read off the thread Codex opened, so the boundary rests on what Codex applied rather
 * than on what was asked for.
 */
export function codexSystemSandboxProblem(policy: SandboxPolicy | null | undefined): string | null {
  if (policy?.type === "readOnly" && policy.networkAccess === false) return null;
  const reported = !policy ? "no sandbox" : policy.type === "readOnly" ? "a read-only sandbox with network access" : `the ${policy.type} sandbox`;
  return `Codex opened this system resident's thread in ${reported}, not a read-only sandbox with no network, so it was not started`;
}

/**
 * The flags that re-assert `mode`'s posture on a `codex resume` argv, or nothing when the
 * mode is null or not one of Codex's own profiles (a Claude mode arriving through the
 * shared union takes the same no-overrides exit `codexPosture` gives every caller).
 *
 * Measured against codex-cli 0.145.0: `codex resume --help` documents `-s, --sandbox` and
 * `-a, --ask-for-approval` on the subcommand, and `approvals_reviewer` is a top-level
 * `config.toml` key (it is also the rollout `turn_context` field `rollout.ts` reads the
 * mode back from), so the reviewer rides as a `-c` override - no dedicated flag exists.
 *
 * The reviewer cannot be dropped even when it is `user`, the config default:
 * `askForApproval` and `approveForMe` are the SAME sandbox and the SAME approval policy,
 * and the reviewer is the only thing separating them - see the `CODEX_POSTURES` note. An
 * operator whose `~/.codex/config.toml` names `auto_review` would otherwise reopen an
 * `askForApproval` session as `approveForMe` without anyone choosing that.
 *
 * Read off the TABLE rather than through `codexPosture`, deliberately: that accessor
 * widens to the protocol's `AskForApproval`, which admits a granular object form the flag
 * cannot spell, while the table is known to hold only the three string policies the CLI
 * documents as choices.
 */
export function codexResumeModeArgs(mode: PermissionMode | null): string[] {
  if (!mode || !(mode in CODEX_POSTURES)) return [];
  const posture = CODEX_POSTURES[mode as keyof typeof CODEX_POSTURES];
  return [
    "--sandbox",
    posture.sandbox,
    "--ask-for-approval",
    posture.approvalPolicy,
    "-c",
    `approvals_reviewer="${posture.approvalsReviewer}"`,
  ];
}

/**
 * The `SandboxMode` a resolved `SandboxPolicy` corresponds to, or null when it is one this
 * table has no name for.
 *
 * Two spellings of one idea, and both are the vendor's: a thread is CREATED with a
 * kebab-case `SandboxMode` and REPORTS back a camelCase `SandboxPolicy` carrying the
 * settings that mode resolved to. Null for `externalSandbox`, which has no creation-time
 * counterpart at all - and null is load-bearing rather than tidy, because this answer is
 * what `setPermissionMode` compares against before claiming a mode change is possible.
 */
export function sandboxModeOf(policy: SandboxPolicy | null | undefined): SandboxMode | null {
  switch (policy?.type) {
    case "readOnly":
      return "read-only";
    case "workspaceWrite":
      return "workspace-write";
    case "dangerFullAccess":
      return "danger-full-access";
    default:
      return null;
  }
}

/**
 * Our `ThinkingLevel` as Codex's `model_reasoning_effort` token.
 *
 * Identity for every level the selected model offers. `levelsFor` in
 * `@shared/harness-capabilities.ts` is the single capability gate; this conversion does not
 * invent a second list that can disagree with it.
 */
export function codexEffort(effort: ThinkingLevel | null): string | null {
  return effort;
}

/**
 * The client we identify as on the wire. Codex records it as the rollout's `originator`.
 *
 * Exported for `./model-catalog.ts`, the other module that opens an app-server connection.
 * One identity for one app: a probe that introduced itself differently would show up in
 * Codex's own records as a second client, which is not what it is.
 */
export const CLIENT_INFO = { name: "mission-control", title: "Mission Control", version: "1" };

/**
 * Notification methods we ask the server never to send.
 *
 * Every one of these is a per-token or per-chunk delta, or a payload we have no reader
 * for, on a stream this process parses line by line. `turn/moderationMetadata` alone is
 * several kilobytes of scores per turn. Opting out is not an optimisation we invented: it
 * is the capability the handshake offers for exactly this, and the frames we DO read
 * (items, turns, thread status, token usage) are complete without them.
 */
const MUTED_NOTIFICATIONS = [
  "item/agentMessage/delta",
  "item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/plan/delta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/mcpToolCall/progress",
  "command/exec/outputDelta",
  "process/outputDelta",
  "turn/moderationMetadata",
  "rawResponse/completed",
  "rawResponseItem/completed",
];

/** How long an activity line may be. `Session.activity` renders on one line in every layout. */
const ACTIVITY_CAP = 120;

/**
 * How much thread bookkeeping one session keeps, and why forgetting the rest is SAFE.
 *
 * Both collections would otherwise grow for the life of a card: every `/clear` retires
 * another root, and every collaboration frame can name another child. Neither is large, but
 * neither has an end either, and a long-lived session is exactly the one that accumulates
 * them.
 *
 * Bounding is only safe because BOTH degradations fall the safe way, which is a property of
 * `isOwnTree` being a positive test rather than the negation of `isRetired`:
 *
 *  - forget a RETIRED root, and a late frame from it is admitted for DISPLAY again - a
 *    stale activity line on a card, and nothing more;
 *  - forget a PARENT edge, and `rootOf` answers with the thread itself, so `isOwnTree`
 *    stops proving ownership and PR attribution SUPPRESSES rather than misfires.
 *
 * So the eviction can cost a wrong ticker line and can never cost a pull request adopted
 * onto the wrong task. The caps are generous against the real numbers - a session with
 * sixty-four context clears, or five hundred live subagents, is far outside anything the
 * dashboard produces - so in practice nothing is forgotten at all.
 */
const RETIRED_THREAD_CAP = 64;
const COMPLETED_TURN_CAP = 64;
const THREAD_PARENT_CAP = 512;

/** Insert, then drop the oldest entries past `cap`. Insertion order is Map/Set order. */
function capped<K, V>(map: Map<K, V>, cap: number): void {
  while (map.size > cap) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

/** A server-to-client request we are holding open, and how to answer it. */
interface Pending {
  request: SessionRequest;
  /** The JSON-RPC id to respond to. */
  id: RequestId;
  kind: "commandExecution" | "fileChange" | "userInput";
  threadId: string | null;
  /**
   * For a form: the question ids, so an answer keyed by TEXT maps back to them.
   *
   * Text-keyed, and safe to be: `userInputQuestions` refuses a payload whose questions
   * share a text before this map is built, so no id here can be overwritten by another.
   * Without that refusal the later id would silently replace the earlier one and the
   * response would answer one question twice while omitting the other.
   */
  questionIds?: Map<string, string>;
  fileChangeItemId?: string;
}

/** What a launch was configured with, kept so `clearContext` can start an identical thread. */
interface LaunchConfig {
  residentWorkspace?: { roots: readonly string[]; enforce: boolean };
  residentCompactionTokenLimit?: number;
  cwd: string;
  model: string | null;
  effort: ThinkingLevel | null;
  permissionMode: PermissionMode | null;
  developerInstructions: string | null;
  /** A system resident on its fallback: read-only, approvals never, checked on every bind. */
  systemSandbox?: true;
  /** The Mission MCP server a system sandbox may still call; every other tool server ends it. */
  missionServer?: string;
}

/**
 * One embedded Codex session: one `codex app-server` connection, one thread.
 *
 * Everything the supervisor can do to it is a method on `SdkSessionHandle`; everything it
 * learns arrives on `events`.
 */
class CodexSdkSession implements SdkSessionHandle {
  acceptedPromptFingerprint: string | null = null;
  /**
   * How this launch actually carried the operator's standing instructions, when it is not
   * what was asked for. Set once, during launch, before the handle is returned.
   */
  standingInstructionsMechanism?: StandingInstructionsMechanism;
  /**
   * Maps a rollout path Codex reports through a resident's overlay home back to the operator's
   * home, where the file really is and outlives the overlay. Identity for every other launch.
   */
  rolloutPath: (path: string) => string = (path) => path;
  private readonly out = new EventStream();
  private readonly subagents = new CodexSubagents();
  private readonly subagentEvents = new SubagentEmitter((summary) => this.out.emit({ kind: "subagents", subagents: summary }));
  private readonly pending = new Map<string, Pending>();
  private readonly checkingEditRequests = new Set<RequestId>();
  private readonly fileChanges = new Map<
    string,
    { threadId: string | null; changes: readonly FileUpdateChange[] }
  >();
  /** Retired roots, newest last. Bounded - see `RETIRED_THREAD_CAP`. */
  private readonly retiredThreads = new Map<string, true>();
  /**
   * Who each thread on this connection descends from, learned as the server mentions it.
   *
   * A connection is per session, but it does not carry ONE thread: `clearContext` leaves an
   * abandoned root behind, and a collaboration mode spawns subagent threads under whichever
   * root is running. So "is this frame mine?" is a question about a TREE, and answering it
   * with a bare id was the hole the Inspector found on #260 - a retired root's subagent is
   * not itself retired, so its late `gh pr create` completion reached the replacement card
   * and would have attached the old thread's pull request to the new session's task.
   *
   * Parentage is never guessed. It is recorded from the two places the server states it:
   * `thread/started`, whose `Thread` carries `parentThreadId`, and the `subAgentActivity` /
   * `collabAgentToolCall` items a PARENT emits about the children it spawned.
   */
  private readonly threadParents = new Map<string, string>();
  private threadId: string | null = null;
  /**
   * The turn the server says is running, or null when the thread is idle.
   *
   * This is the whole of the send decision, and it is measured rather than assumed:
   * `turn/start` on a thread that is already running ACCEPTS, returns a fresh turn id, and
   * then never starts it - no `turn/started`, no `turn/completed`, nothing. That is the
   * "probably landed" delivery the acked send exists to remove, so it must never happen:
   * while this is set, a turn is delivered by `turn/steer`, which takes the active turn id
   * as a precondition and FAILS if it has moved.
   */
  private activeTurnId: string | null = null;
  /** A completed turn's delayed start response must not make it active again. */
  private readonly completedTurns = new Map<string, true>();
  /** The turn paired with the latest `thread/status: active` notification. */
  private statusActiveTurnId: string | null = null;
  /** The most recent per-turn token usage, reported with `turn_done`. */
  private lastUsage: SdkUsage | null = null;
  /** A short backstop when a final answer is not followed by either lifecycle frame. */
  private finalAnswerCompletion: ReturnType<typeof setTimeout> | null = null;
  /**
   * A retryable provider failure an `error` notification announced for a turn, held until
   * that turn closes. `turn/completed` carries the same error and wins; this is what still
   * reports it when the turn closes through the idle-status or final-answer backstops.
   */
  private turnFailure: { turnId: string; failure: SdkTurnFailure } | null = null;
  private modelId: string | null = null;
  /**
   * The sandbox the RUNNING thread resolved to, read off its own start response.
   *
   * Read back rather than assumed, because the two cases where they differ are the ones
   * that matter: a launch with no `permissionMode` sends no sandbox at all and inherits
   * whatever `~/.codex/config.toml` says, and a resumed thread carries the sandbox it was
   * created with. `setPermissionMode` compares against THIS, so it refuses on what the
   * agent is actually running under rather than on what we last asked for.
   */
  private appliedSandbox: SandboxMode | null = null;
  private workspaceVerified = false;
  get residentWorkspaceApplied(): boolean {
    return !this.stopped && this.workspaceVerified && this.appliedSandbox === "workspace-write"
      && this.config.permissionMode === "approveForMe";
  }
  private stopped = false;
  /** Why a system sandbox ended its own session, reported as the exit reason. */
  private boundaryBreach: string | null = null;

  constructor(
    private readonly client: AppServerClient,
    private config: LaunchConfig,
  ) {}

  get events(): AsyncIterable<SdkEvent> {
    return this.out;
  }

  get residentCompactionTokenLimit(): number | undefined {
    return this.config.residentCompactionTokenLimit;
  }

  get runtimeClosed(): Promise<void> | undefined { return this.client.runtimeClosed; }

  get hasActiveTurn(): boolean {
    return this.activeTurnId !== null;
  }

  get recoveryProcessId(): number | null {
    return this.client.pid;
  }

  // ---- delivery ----------------------------------------------------------------------

  /**
   * Deliver a turn, and resolve only when the server has ACCEPTED it.
   *
   * Both arms are acked by a JSON-RPC response, which is what an embedded send buys over a
   * paste: there is no settle window, no placeholder to read back, and a rejection is
   * positive evidence that nothing landed. A steer whose `expectedTurnId` no longer matches
   * comes back as an error and rejects here - the turn moved under the caller, exactly the
   * 409 a re-read pane menu produces.
   */
  async send(turn: SdkTurn, assertCanSubmit?: () => void): Promise<SdkSendDisposition> {
    const threadId = this.requireThread();
    const finished = this.subagents.finishedRuns();
    const input = turnInput(turn);
    const active = this.activeTurnId;
    if (active) {
      const params: TurnSteerParams = { threadId, input, expectedTurnId: active,
        ...(turn.clientMessageId && { clientUserMessageId: turn.clientMessageId }) };
      assertCanSubmit?.();
      await this.client.request<TurnSteerResponse>("turn/steer", params);
      this.foldSubagents(finished);
      return "steered";
    }
    await this.startTurn(threadId, input, turn.clientMessageId, assertCanSubmit);
    this.foldSubagents(finished);
    return "started";
  }

  private foldSubagents(runs: ReadonlyMap<string, number>): void {
    this.subagents.fold(runs);
    this.subagentEvents.update(this.subagents.summary());
  }

  private readonly compaction = new CompactionCompletion();
  private compactContext: { tokens: number; window: number | null } | null = null;
  compact = async (_focus: string) => {
    this.requireLive();
    if (this.activeTurnId !== null) throw new Error("Cannot compact a busy session.");
    const threadId = this.requireThread();
    const completed = this.compaction.begin(() => this.interrupt());
    this.compactContext = null;
    // Not awaited: a start request that never answers must still let the stall bound reject
    // the operation the caller is waiting on, rather than hang the caller before it gets it.
    void this.client.request<ThreadCompactStartResponse>("thread/compact/start", {
      threadId,
    } satisfies ThreadCompactStartParams).catch((error: unknown) => this.compaction.fail(String(error)));
    return completed;
  };

  async sendIfIdle(turn: SdkTurn, assertCanSubmit?: () => void): Promise<"started" | null> {
    const threadId = this.requireThread();
    if (this.activeTurnId) return null;
    const finished = this.subagents.finishedRuns();
    await this.startTurn(threadId, turnInput(turn), turn.clientMessageId, assertCanSubmit);
    this.foldSubagents(finished);
    return "started";
  }

  /**
   * Begin a turn, carrying whatever overrides the operator has changed since the last one.
   *
   * Model, effort, approval policy and reviewer ride on EVERY turn rather than only the one
   * after a change, because the app-server's own wording for these fields is "for this turn
   * and subsequent turns" - which makes them thread state we are re-asserting, not a diff
   * we have to remember having applied. A restart's `thread/resume` re-asserts them here
   * too, on the first turn after it.
   *
   * The SANDBOX is deliberately not among them. `turn/start` takes a fully resolved
   * `SandboxPolicy` - writable roots, network access, tmpdir exclusions - not the
   * `SandboxMode` a thread is created with, and every one of those fields comes from the
   * operator's own config. Synthesising them here would quietly replace their sandbox with
   * one this file invented. See `setPermissionMode` for what that costs and why it is the
   * right trade.
   */
  private async startTurn(threadId: string, input: UserInput[], clientUserMessageId?: string, assertCanSubmit?: () => void): Promise<void> {
    const posture = launchPosture(this.config);
    const effort = codexEffort(this.config.effort);
    const params: TurnStartParams = {
      ...(clientUserMessageId && { clientUserMessageId }),
      threadId,
      input,
      ...(this.config.model ? { model: this.config.model } : {}),
      ...(effort ? { effort } : {}),
      ...(posture
        ? {
            approvalPolicy: posture.approvalPolicy,
            approvalsReviewer: posture.approvalsReviewer,
          }
        : {}),
    };
    assertCanSubmit?.();
    const started = await this.client.request<TurnStartResponse>("turn/start", params);
    if (this.completedTurns.has(started.turn.id)) return;
    // Recorded from the RESPONSE as well as from `turn/started`, so a second `send` racing
    // the notification cannot see an idle thread and start a turn that never runs.
    // Notifications can also overtake the response. Preserve state if `turn/started` and
    // its active status already paired this exact turn; only a response that replaces a
    // different active turn may clear the old pairing and usage.
    if (this.activeTurnId !== started.turn.id) {
      this.lastUsage = null;
      this.statusActiveTurnId = null;
    }
    this.activeTurnId = started.turn.id;
    this.out.emit({ kind: "state", state: "working", activity: null });
  }

  async interrupt(): Promise<void> {
    const threadId = this.threadId;
    const turnId = this.activeTurnId;
    // Nothing running is not a failure: the pane path's Escape is a no-op on an idle
    // composer too, and a caller interrupting a session that just finished must not see an
    // error for having been a moment late.
    if (!threadId || !turnId) return;
    await this.client.request("turn/interrupt", { threadId, turnId });
  }

  // ---- controls ----------------------------------------------------------------------

  /**
   * Change the posture the next turn runs under - as far as this transport can.
   *
   * Two measured limits, and the refusal below is the second of them.
   *
   * The approval policy and the reviewer are per-TURN overrides, so a change lands on the
   * next `turn/start` rather than instantly. The rollout's next `turn_context` is the
   * observation that publishes the change to the card; accepting it here only schedules
   * the override and persists what a restart must re-assert.
   *
   * The SANDBOX is fixed for the life of a thread. `thread/resume` looks like the way to
   * change it and is not: against codex-cli 0.145.0, resuming a thread this connection is
   * already running REJOINS it and reports back the ORIGINAL sandbox, silently ignoring the
   * override - so a driver that used it would report a mode change that never happened,
   * which is exactly the lie `pastePlaceholder: null` exists to prevent. A mode whose
   * sandbox differs from the running thread's is therefore REFUSED. A next-thread posture
   * is not retained because it would be invisible until it took effect. Refusing beats
   * declaring the whole capability null:
   * two of Codex's four profiles differ only in who reviews approvals, and those changes
   * are real, immediate on the next turn, and visible on the chip.
   */
  setPermissionMode = async (mode: PermissionMode): Promise<void> => {
    if (this.config.systemSandbox) throw new Error("A system resident's sandbox and approvals are fixed: no permission mode applies to it");
    const posture = codexPosture(mode);
    if (!posture) throw new Error(`Codex has no permission profile called "${mode}"`);
    this.requireLive();
    const running = this.appliedSandbox;
    if (running !== posture.sandbox) {
      throw new Error(
        `this thread runs in the ${running ?? "current"} sandbox and Codex cannot move a ` +
          `running thread to ${posture.sandbox} - continue in a terminal and use /permissions`,
      );
    }
    this.config = { ...this.config, permissionMode: mode };
  };

  setEffort = async (effort: ThinkingLevel): Promise<void> => {
    this.requireLive();
    this.config = { ...this.config, effort };
  };

  setModel = async (model: string): Promise<void> => {
    this.requireLive();
    this.config = { ...this.config, model };
  };

  /**
   * Clear the conversation: a NEW thread on the same connection, and a new identity for it.
   *
   * The consequence is the one the pane path's `/clear` already has - Codex mints a new
   * thread id and a new rollout on the same card - and it reaches the dashboard through the
   * same door: the `bound` event re-fires, and the registry's rebind moves the note, queue,
   * goal and work episode onto the new key. The old thread is left alone rather than
   * archived, exactly as a `/clear` leaves the old rollout on disk.
   */
  clearContext = async (): Promise<void> => {
    this.requireLive();
    const retiring = this.requireThread();
    // The old thread is ABANDONED, not archived - so anything still running on it has to be
    // stopped first, or a turn nobody can see any more goes on spending tokens against a
    // conversation the operator just cleared. `/clear` on a pane costs the current turn too.
    //
    // A turn can finish between `interrupt` reading `activeTurnId` and the server handling
    // the call, and Codex rejects an interrupt naming a turn that has already completed.
    // That is a RACE, not a failure, and letting it escape made Clear fail on a session
    // that had just gone idle - the one moment an operator is most likely to press it.
    //
    // So the rejection is re-examined rather than swallowed: yield once to let the frame
    // pump apply whatever it has already read, and continue only if the turn is genuinely
    // gone. A still-active turn rethrows, because abandoning a thread with work running on
    // it is exactly what the interrupt above exists to prevent. Yielding too early costs
    // nothing new - the clear is refused and the operator presses again, which is the
    // behaviour this replaces - so the safe direction is the default one.
    try {
      await this.interrupt();
    } catch (err) {
      await new Promise((resolve) => setImmediate(resolve));
      if (this.activeTurnId !== null) throw err;
    }
    const started = await this.client.request<ThreadStartResponse>("thread/start", {
      ...threadStartParams(this.config),
      // Codex's own word for this case, so its analytics record a cleared context rather
      // than a second unexplained startup on one connection.
      sessionStartSource: "clear",
    } satisfies ThreadStartParams);
    this.retireThread(retiring);
    this.subagents.clear();
    this.subagentEvents.update(null);
    this.activeTurnId = null;
    this.lastUsage = null;
    this.bind(started, true);
  };

  /**
   * Record that the standing instructions rode turn one because this connection's
   * `config/read` could not be used. Called during launch only, before the handle escapes.
   */
  markStandingInstructionsPrefixed(): void {
    this.standingInstructionsMechanism = "prompt-prefix";
  }

  async stop(): Promise<void> {
    this.compaction.fail("Session stopped during compaction.");
    if (this.stopped) return;
    this.stopped = true;
    this.subagentEvents.dispose();
    try {
      await this.interrupt();
    } catch {
      // A turn that ended between the read and the call reports an error on some builds.
      // Closing the connection below is what actually ends the session.
    }
    // Whatever is still parked is abandoned CLOSED - a cancel, which is the decision that
    // cannot be mistaken for approval. Without it the server shuts down holding a request
    // it will never get an answer to.
    this.cancelPending();
    await this.client.close();
  }

  // ---- answering ---------------------------------------------------------------------

  /**
   * Answer a pending request.
   *
   * Refuses an id it is not holding rather than resolving something else, and refuses a
   * LABEL that does not name the row it claims - the same `optionRowMiss` rule the pane
   * walk applies before its Enter, for the same reason: a number is a position on a list
   * the caller may have re-read since, and answering the wrong row of an approval is how an
   * agent gets told to do something nobody approved.
   */
  async answer(requestId: string, answer: SessionRequestAnswer): Promise<void> {
    const held = this.pending.get(requestId);
    if (!held) throw new Error(`no pending request ${requestId} on this session`);
    const result = this.resultFor(held, answer);
    this.client.respond(held.id, result);
    this.forgetPending(requestId, held);
  }

  private resultFor(held: Pending, answer: SessionRequestAnswer): unknown {
    if (held.kind === "userInput") return this.userInputResult(held, answer);
    if (answer.kind !== "option") {
      throw new Error("an approval is answered by choosing one of its rows");
    }
    const row = held.request.options.find((o) => o.number === answer.number);
    if (!row) throw new Error(`this request has no option ${answer.number}`);
    if (row.label !== answer.label) {
      throw new Error(
        `option ${answer.number} on this request is "${row.label}", not "${answer.label}"`,
      );
    }
    const decision = approvalDecision(row.label);
    return held.kind === "commandExecution"
      ? { decision: decision satisfies CommandExecutionApprovalDecision }
      : { decision: decision satisfies FileChangeApprovalDecision };
  }

  /**
   * A `request_user_input` answer, keyed back to the ids the tool asked under.
   *
   * The card and every route speak in question TEXT (that is what `SessionRequestQuestion`
   * carries and what a human read), and Codex answers by question ID. The map is built when
   * the request is projected, so the translation cannot drift from the card that was shown.
   */
  private userInputResult(held: Pending, answer: SessionRequestAnswer): ToolRequestUserInputResponse {
    const ids = held.questionIds ?? new Map<string, string>();
    const questions = held.request.questions ?? [];
    const answers: ToolRequestUserInputResponse["answers"] = {};
    const record = (question: string, labels: readonly string[]): void => {
      const id = ids.get(question);
      if (!id) throw new Error(`this request has no question "${question}"`);
      if (id in answers) {
        throw new Error(`"${question}" was answered twice - send one entry per question`);
      }
      answers[id] = { answers: [...labels] };
    };
    if (answer.kind === "option") {
      // A single ask, answered row by row. Its rows ARE that question's options, so the
      // row's label is the answer verbatim - the same shape Claude's driver produces.
      const row = held.request.options.find((o) => o.number === answer.number);
      if (!row) throw new Error(`this request has no option ${answer.number}`);
      if (row.label !== answer.label) {
        throw new Error(
          `option ${answer.number} on this request is "${row.label}", not "${answer.label}"`,
        );
      }
      const question = questions[0];
      if (!question) throw new Error("this request is not a question");
      record(question.question, [row.label]);
      return { answers };
    }
    if (answer.kind === "text") {
      const question = questions[0];
      if (!question) throw new Error("this request is not a question");
      record(question.question, [answer.text]);
      return { answers };
    }
    for (const one of answer.answers) {
      const question = questions.find((q) => q.question === one.question);
      if (!question) throw new Error(`this form has no question "${one.question}"`);
      const typed = one.text?.trim() ?? "";
      if (typed && one.labels.length > 0) {
        throw new Error(
          `"${one.question}" has both a chosen option and custom text - send one or the other`,
        );
      }
      if (!typed && one.labels.length === 0) throw new Error(`"${one.question}" was not answered`);
      if (!question.multiSelect && one.labels.length > 1) {
        throw new Error(`"${one.question}" takes one answer, not ${one.labels.length}`);
      }
      for (const label of one.labels) {
        if (!question.options.some((o) => o.label === label)) {
          throw new Error(`"${label}" is not an option for "${one.question}"`);
        }
      }
      record(one.question, typed ? [typed] : one.labels);
    }
    for (const question of questions) {
      const id = ids.get(question.question);
      if (!id || !(id in answers)) throw new Error(`"${question.question}" was not answered`);
    }
    return { answers };
  }

  // ---- wiring, called only by `launch` -----------------------------------------------

  /** Record the thread we are driving and tell the daemon who it is. */
  bind(thread: ThreadStartResponse | ThreadResumeResponse, cleared = false): void {
    if (this.config.systemSandbox) {
      if (thread.approvalPolicy !== "never") throw new Error("Codex did not keep the system resident's approval policy at never.");
      const problem = codexSystemSandboxProblem(thread.sandbox);
      if (problem) throw new Error(problem);
    }
    this.appliedSandbox = null;
    this.workspaceVerified = false;
    if (this.config.residentWorkspace) {
      const { roots, enforce } = this.config.residentWorkspace;
      // Validate the applied policy before turn/start. Managed settings may
      // override a requested sandbox or route approvals to another reviewer.
      const sandbox = thread.sandbox;
      if (sandbox?.type !== "workspaceWrite" || sandbox.networkAccess !== false
        || !Array.isArray(sandbox.writableRoots) || sandbox.writableRoots.some(root => !roots.includes(root))
        || roots.slice(1).some(root => !sandbox.writableRoots.some(path => path === root))) {
        if (enforce) throw new Error("Codex could not confirm workspace-only writes and restricted network. Check sandbox_workspace_write and the resident's attached directories.");
      } else if (thread.approvalPolicy !== CODEX_POSTURES.approveForMe.approvalPolicy
        || thread.approvalsReviewer !== CODEX_POSTURES.approveForMe.approvalsReviewer) {
        if (enforce) throw new Error("Codex could not confirm on-request automatic review. Restore Approve for me before moving.");
      } else {
        this.workspaceVerified = true;
      }
    }
    const activeTurn = [...thread.thread.turns]
      .reverse()
      .find((turn) => turn.status === "inProgress");
    if (thread.thread.status.type === "active" && !activeTurn) {
      throw new Error(`Codex reported active thread ${thread.thread.id} without an active turn`);
    }
    this.threadId = thread.thread.id;
    this.activeTurnId = activeTurn?.id ?? null;
    this.statusActiveTurnId = thread.thread.status.type === "active" ? this.activeTurnId : null;
    this.lastUsage = null;
    this.modelId = thread.model || null;
    this.appliedSandbox = sandboxModeOf(thread.sandbox);
    this.out.emit({
      kind: "bound",
      agentSessionId: thread.thread.id,
      // The rollout, reported rather than derived: `thread/start` hands back the exact path
      // it is about to write, which is what keeps `codexTranscript` and `codexUsage`
      // working on an embedded session with no arm of their own.
      transcriptPath: thread.thread.path ? this.rolloutPath(thread.thread.path) : thread.thread.path,
      modelId: this.modelId,
      pid: this.client.pid,
      ...(cleared ? { cleared: true as const } : {}),
    });
    this.publishThreadStatus(thread.thread.status);
  }

  /**
   * Turn one, queued as a real turn so `activeTurnId` is set before anything else runs.
   *
   * Through the same decision `send` makes, because a RESUME can bind a thread whose turn is
   * still running (`bind`), and `turn/start` on a running thread is accepted and never runs
   * (see `activeTurnId`) - a fallback seeded that way would be lost while launch reported
   * success. Steering the live turn is acknowledged before this resolves, so what was seeded
   * has reached the agent by the time launch returns. A fresh launch has no active turn and
   * starts one, as it always did.
   */
  async seed(prompt: string): Promise<void> {
    const threadId = this.requireThread();
    const input: UserInput[] = [{ type: "text", text: prompt, text_elements: [] }];
    const active = this.activeTurnId;
    if (active) {
      const params: TurnSteerParams = { threadId, input, expectedTurnId: active };
      await this.client.request<TurnSteerResponse>("turn/steer", params);
    } else {
      await this.startTurn(threadId, input);
    }
    this.acceptedPromptFingerprint = injectionFingerprint(prompt);
  }

  /**
   * A server-to-client request: the whole reason this transport was chosen.
   *
   * A projection that throws is answered with an ERROR rather than allowed to escape. The
   * agent is blocked until this settles, so an exception propagating out of the frame pump
   * would take the whole session down AND leave the turn hanging - two failures for one
   * unexpected payload, on a protocol whose own docs call several of these params unstable.
   */
  onRequest = async (method: string, id: RequestId, params: unknown): Promise<void> => {
    const threadId = frameThreadId(params);
    const kind = pendingKind(method);
    // A retired TREE, not just the retired root: a subagent of the thread we abandoned is
    // asking on behalf of a conversation nobody is looking at any more, so it is answered
    // closed rather than put on the replacement card.
    if (this.isRetired(threadId) && kind) {
      this.client.respond(id, cancelResponse(kind));
      return;
    }
    if (method === "item/commandExecution/requestApproval") {
      const approval = params as CommandExecutionRequestApprovalParams | null;
      // Keep the full shell command when Codex wraps it. Parsed actions can omit directory changes.
      const command = approval?.command;
      const shellBody = typeof command === "string" ? /^(?:\/bin\/)?(?:zsh|bash|sh) -lc "([\s\S]*)"$/.exec(command)?.[1] : undefined;
      let edit = pullRequestEdit(shellBody ?? command);
      if (!edit && Array.isArray(approval?.commandActions)) {
        const parsedEdit = pullRequestEdit(approval.commandActions.map(action => action?.command).join("\n"));
        if (parsedEdit) edit = { ...parsedEdit, checkout: null };
      }
      if (edit && this.threadId) {
        // Subagents have their own turn ids. Their approvals are bounded by the parent turn.
        const originatingTurn = threadId === this.threadId ? (approval?.turnId ?? this.activeTurnId) : this.activeTurnId;
        if (this.stopped || this.activeTurnId !== originatingTurn) {
          this.client.respond(id, cancelResponse("commandExecution"));
          return;
        }
        this.checkingEditRequests.add(id);
        const refusal = await checkPullRequestEdit(edit, "codex", this.threadId, approval?.cwd ?? this.config.cwd);
        // Auto-review can settle the request before it has an approval card.
        if (!this.checkingEditRequests.delete(id)) return;
        if (this.stopped || this.isRetired(threadId) || this.activeTurnId !== originatingTurn) {
          this.client.respond(id, cancelResponse("commandExecution"));
          return;
        }
        if (refusal) {
          this.client.respondError(id, -32000, refusal);
          return;
        }
      }
    }
    let projected: Pending | null = null;
    try {
      projected = this.project(method, id, params);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.client.respondError(id, -32602, `Mission Control could not read ${method}: ${why}`);
      return;
    }
    if (!projected) {
      // A request kind this build has no card for. Refused rather than left hanging, for
      // the same reason: an error the agent can read beats a turn that never moves again.
      this.client.respondError(id, -32601, `Mission Control cannot answer ${method}`);
      return;
    }
    this.pending.set(projected.request.id, projected);
    this.out.emit({ kind: "request", request: projected.request });
  };

  private project(method: string, id: RequestId, params: unknown): Pending | null {
    const key = randomUUID();
    if (method === "item/commandExecution/requestApproval") {
      const p = params as CommandExecutionRequestApprovalParams;
      return {
        id,
        kind: "commandExecution",
        threadId: frameThreadId(p),
        request: {
          id: key,
          kind: "approval",
          prompt: commandApprovalPrompt(p),
          options: approvalRows(),
        },
      };
    }
    if (method === "item/fileChange/requestApproval") {
      const p = params as FileChangeRequestApprovalParams;
      const reason = p.reason?.trim() || "Codex wants to apply a file change.";
      const retained = this.fileChanges.get(p.itemId);
      const changes = fileChangeSummary(
        retained?.threadId === frameThreadId(p) ? retained.changes : undefined,
      );
      const detail = changes ? `\n\nChanges: ${changes}` : "";
      const grant = p.grantRoot ? `\n\nIt is asking to write under ${p.grantRoot}.` : "";
      return {
        id,
        kind: "fileChange",
        threadId: frameThreadId(p),
        fileChangeItemId: p.itemId,
        request: {
          id: key,
          kind: "approval",
          prompt: `${reason}${detail}${grant}`,
          options: approvalRows(),
        },
      };
    }
    if (method === "item/tool/requestUserInput") {
      const p = params as ToolRequestUserInputParams;
      const questions = userInputQuestions(p);
      if (questions.length === 0) return null;
      const questionIds = new Map<string, string>();
      for (const q of p.questions) if (q.question) questionIds.set(q.question.trim(), q.id);
      return {
        id,
        kind: "userInput",
        threadId: frameThreadId(p),
        questionIds,
        request: {
          id: key,
          kind: "question",
          // The card draws the questions; the prompt is the heading above them, and for a
          // single ask it IS the question, so nothing is said twice.
          prompt: questions.length === 1 ? questions[0]!.question : "Codex has some questions.",
          options: questions.length === 1 ? questions[0]!.options : [],
          questions,
        },
      };
    }
    return null;
  }

  /**
   * Everything the server volunteers. Silence about a method is a method we do not read.
   *
   * Guarded for the reason `onRequest` is, minus the hanging turn: a notification whose
   * shape this build did not expect is worth a line in the log, never a dead card. The
   * events that decide a session's LIFECYCLE do not come from here, so dropping one costs
   * an activity line rather than an eviction.
   */
  onNotification = (method: string, params: unknown): void => {
    try {
      this.consume(method, params);
    } catch (err) {
      console.warn(
        `[sdk] codex ${method} could not be read:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  private consume(method: string, params: unknown): void {
    const threadId = frameThreadId(params);
    // Learned BEFORE the retirement test, so a child announced by a retired root is already
    // attached to that root the first time it is asked about.
    this.learnThreadTree(method, params, threadId);
    if (this.isRetired(threadId)) return;
    this.subagents.observe(method, params, (id) => id !== this.threadId && this.isOwnTree(id) && !this.isRetired(id), Date.now());
    this.subagentEvents.update(this.subagents.summary());
    switch (method) {
      case "turn/started": {
        if (!this.isCurrentThread(params)) return;
        const turnId = (params as TurnStartedNotification).turn.id;
        if (this.activeTurnId !== turnId) {
          this.lastUsage = null;
          this.statusActiveTurnId = null;
          this.turnFailure = null;
        }
        this.activeTurnId = turnId;
        this.out.emit({ kind: "state", state: "working", activity: null });
        return;
      }
      case "turn/completed": {
        if (!this.isCurrentThread(params)) return;
        const turn = (params as TurnCompletedNotification).turn;
        // The turn's own status and final error are authoritative: only a FAILED turn can owe
        // a retry, an interrupted one never does, and a final error that is not capacity wins
        // over an earlier capacity notice. The held `error` frame fills in only when the
        // completed turn carries no error at all.
        let failure: SdkTurnFailure | null | undefined = null;
        if (turn.status === "failed") {
          failure = turn.error
            ? codexTurnFailure(turn.error, this.modelId) ?? codexFailedTurn(turn.error)
            // No error of its own: the held `error` frame decides, and without one it still failed.
            : this.turnFailure?.turnId === turn.id ? undefined : codexFailedTurn(null);
        }
        this.finishTurn(turn.id, failure);
        return;
      }
      case "thread/status/changed": {
        if (!this.isCurrentThread(params)) return;
        const status = (params as ThreadStatusChangedNotification).status;
        // Status notifications carry no turn id, so an idle can finish only the turn paired
        // with the preceding active status. A final-answer fallback clears that pairing;
        // if its delayed idle arrives after the next `turn/start` response but before the
        // next active status, it has no turn to finish. The next turn's own active -> idle
        // pair still remains a valid backstop when `turn/completed` is missing.
        if (status.type === "idle") {
          const pairedTurnId = this.statusActiveTurnId;
          this.statusActiveTurnId = null;
          this.finishTurn(pairedTurnId);
        } else if (status.type === "active") {
          this.statusActiveTurnId = this.activeTurnId;
          this.out.emit({ kind: "state", state: "working", activity: null });
        }
        return;
      }
      case "item/started":
      case "item/completed": {
        const item = (params as ItemStartedNotification | ItemCompletedNotification).item;
        if (method === "item/started" && this.config.systemSandbox && !this.boundaryBreach) {
          const outside = codexSystemSandboxItemProblem(item, this.config.missionServer ?? "");
          if (outside) {
            this.boundaryBreach = `A system resident's sandboxed fallback started ${outside}, which reaches outside its sandbox; the session was stopped.`;
            console.error(`[sdk] ${this.boundaryBreach}`);
            void this.stop().catch(() => {});
            return;
          }
        }
        if (method === "item/completed" && item.type === "contextCompaction" && this.isCurrentThread(params)) {
          this.compaction.observe(this.compactContext?.tokens ?? null, this.compactContext?.window ?? null);
          // Every compaction, requested or the native backstop's: the history is a summary now.
          this.out.emit({ kind: "compacted" });
        }
        if (item.type === "fileChange") {
          if (method === "item/started") {
            this.fileChanges.set(item.id, { threadId, changes: item.changes });
          } else if (this.fileChanges.get(item.id)?.threadId === threadId) {
            this.fileChanges.delete(item.id);
          }
        }
        const activity = itemActivity(item);
        if (activity && this.activeTurnId) {
          this.out.emit({ kind: "state", state: "working", activity });
        }
        if (method === "item/completed") {
          this.notePullRequest(item, threadId);
          // `final_answer` is Codex's own declaration that the root turn is over. Normally
          // `turn/completed` and an idle thread-status notification follow it, but treating
          // either of those as the only completion signal leaves a durable turn wedged when
          // app-server drops both: the transcript has a final response while the card stays
          // working, and every human message remains queued. Give the ordinary lifecycle
          // and trailing usage frame a brief head start, then finish through the same
          // idempotent gate if they never arrive.
          if (
            this.isCurrentThread(params) &&
            item.type === "agentMessage" &&
            item.phase === "final_answer"
          ) {
            this.scheduleFinalAnswerCompletion((params as ItemCompletedNotification).turnId);
          }
        }
        return;
      }
      case "thread/tokenUsage/updated": {
        if (!this.isCurrentThread(params)) return;
        const tokenUsage = (params as ThreadTokenUsageUpdatedNotification).tokenUsage;
        const usage = tokenUsage.last;
        this.compactContext = { tokens: usage.totalTokens, window: tokenUsage.modelContextWindow };
        this.lastUsage = {
          input: usage.inputTokens,
          output: usage.outputTokens,
          cacheRead: usage.cachedInputTokens,
          cacheWrite: usage.cacheWriteInputTokens,
          reasoningOutput: usage.reasoningOutputTokens,
          modelId: this.modelId,
          // Codex reports tokens, never money. Null rather than a figure computed here:
          // `codexPricing` owns that conversion for the ledger, and a second one would be
          // a second answer that agrees only by luck.
          costUsd: null,
        };
        return;
      }
      case "serverRequest/resolved": {
        // The server settled a request without us - an auto-review approved it, or the turn
        // that raised it was interrupted. The card has to lose the ask either way.
        const resolved = params as { requestId?: RequestId };
        if (resolved.requestId !== undefined) this.checkingEditRequests.delete(resolved.requestId);
        for (const [key, held] of this.pending) {
          if (held.id !== resolved.requestId) continue;
          this.forgetPending(key, held);
        }
        return;
      }
      case "error": {
        const err = params as ErrorNotification;
        const message = err.error?.message?.trim();
        const failure = err.willRetry ? null : codexTurnFailure(err.error, this.modelId) ?? codexFailedTurn(err.error);
        if (failure && this.isCurrentThread(params) && err.turnId) {
          this.turnFailure = { turnId: err.turnId, failure };
        }
        if (message) {
          this.out.emit({ kind: "state", state: "working", activity: clip(message) });
        }
        return;
      }
      default:
        return;
    }
  }

  private isCurrentThread(params: unknown): boolean {
    if (!params || typeof params !== "object") return false;
    return (params as { threadId?: unknown }).threadId === this.threadId;
  }

  private publishThreadStatus(status: ThreadStatus): void {
    this.out.emit({
      kind: "state",
      state: status.type === "active" ? "working" : "idle",
      activity: null,
    });
  }

  private cancelPending(): void {
    for (const [key, held] of this.pending) {
      this.client.respond(held.id, cancelResponse(held.kind));
      this.forgetPending(key, held);
    }
  }

  private forgetPending(key: string, held: Pending): void {
    this.pending.delete(key);
    if (
      held.fileChangeItemId &&
      this.fileChanges.get(held.fileChangeItemId)?.threadId === held.threadId
    ) {
      this.fileChanges.delete(held.fileChangeItemId);
    }
    this.out.emit({ kind: "request_resolved", requestId: key });
  }

  private retireThread(threadId: string): void {
    this.retiredThreads.set(threadId, true);
    capped(this.retiredThreads, RETIRED_THREAD_CAP);
    for (const [itemId, retained] of this.fileChanges) {
      if (this.isRetired(retained.threadId)) this.fileChanges.delete(itemId);
    }
    for (const [key, held] of this.pending) {
      if (!this.isRetired(held.threadId)) continue;
      this.client.respond(held.id, cancelResponse(held.kind));
      this.forgetPending(key, held);
    }
  }

  /**
   * Record whatever this frame says about who descends from whom.
   *
   * Three statements, all the server's own - nothing here infers an edge from adjacency:
   * `thread/started` carries the new thread's `parentThreadId`, and a parent's own
   * `subAgentActivity` / `collabAgentToolCall` items name the threads it spawned. Reading
   * them is what lets `rootOf` answer for a subagent at all; without it every child looks
   * like a root of its own and a retired tree keeps leaking frames.
   */
  private learnThreadTree(method: string, params: unknown, threadId: string | null): void {
    if (method === "thread/started") {
      const thread = (params as ThreadStartedNotification).thread;
      this.noteThreadParent(thread?.id ?? null, thread?.parentThreadId ?? null);
      return;
    }
    if (method !== "item/started" && method !== "item/completed") return;
    const item = (params as ItemStartedNotification | ItemCompletedNotification).item;
    if (!item) return;
    if (item.type === "subAgentActivity") {
      this.noteThreadParent(item.agentThreadId, threadId);
      return;
    }
    if (item.type === "collabAgentToolCall") {
      // The sender is the parent even when the frame arrived on another thread's stream.
      for (const child of item.receiverThreadIds ?? []) {
        this.noteThreadParent(child, item.senderThreadId ?? threadId);
      }
    }
  }

  /** Remember a parent -> child edge the server just stated. Self-edges are ignored. */
  private noteThreadParent(child: string | null, parent: string | null): void {
    if (!child || !parent || child === parent) return;
    this.threadParents.set(child, parent);
    capped(this.threadParents, THREAD_PARENT_CAP);
  }

  /**
   * The root this thread descends from, or null when we were told nothing about it.
   *
   * Bounded by the size of the map rather than trusting the server's edges to be acyclic:
   * this runs on every frame, and a cycle would otherwise hang the pump.
   */
  private rootOf(threadId: string | null): string | null {
    if (!threadId) return null;
    let current = threadId;
    for (let hops = 0; hops <= this.threadParents.size; hops++) {
      const parent = this.threadParents.get(current);
      if (!parent) return current;
      current = parent;
    }
    return current;
  }

  /** Whether this frame belongs to a tree we have abandoned. */
  private isRetired(threadId: string | null): boolean {
    if (!threadId) return false;
    const root = this.rootOf(threadId);
    return this.retiredThreads.has(threadId) || (root !== null && this.retiredThreads.has(root));
  }

  /**
   * Whether this thread is PROVABLY part of the tree the card is bound to.
   *
   * The positive counterpart of `isRetired`, and the two are deliberately not each other's
   * negation. `isRetired` decides what to DISPLAY, so it fails open: a thread we know
   * nothing about is admitted, because dropping it would silently lose a legitimate
   * subagent's activity and asks, which the phase plan asks us to project.
   *
   * This one decides PR AUTHORSHIP, so it fails closed. A pull request adopted from the
   * wrong session is the Inspector commenting on a stranger's PR under the operator's
   * GitHub identity - the failure `adoptPr`'s whole two-signal rule exists to prevent - and
   * AGENTS.md prices the asymmetry explicitly: a false negative costs one uninspected pull
   * request, a false positive writes to somebody else's. So an unknown thread proves
   * nothing and is refused here even though it is shown above.
   */
  private isOwnTree(threadId: string | null): boolean {
    if (!threadId || !this.threadId) return false;
    return threadId === this.threadId || this.rootOf(threadId) === this.threadId;
  }

  /** Close out a turn exactly once, whichever notification told us about it first. */
  private finishTurn(turnId: string | null, reported?: SdkTurnFailure | null): boolean {
    if (!turnId || this.activeTurnId !== turnId) return false;
    // `undefined` means the closing frame said nothing about failure, so the `error`
    // notification held for this turn decides; `null` means it said the turn did not fail.
    const failure = reported !== undefined
      ? reported
      : (this.turnFailure?.turnId === turnId ? this.turnFailure.failure : null);
    this.turnFailure = null;
    if (this.finalAnswerCompletion) {
      clearTimeout(this.finalAnswerCompletion);
      this.finalAnswerCompletion = null;
    }
    if (this.statusActiveTurnId === turnId) this.statusActiveTurnId = null;
    this.completedTurns.set(turnId, true);
    capped(this.completedTurns, COMPLETED_TURN_CAP);
    this.activeTurnId = null;
    this.out.emit({ kind: "turn_done", usage: this.lastUsage, ...(failure ? { failure } : {}) });
    this.compaction.finish();
    return true;
  }

  private scheduleFinalAnswerCompletion(turnId: string): void {
    if (this.activeTurnId !== turnId) return;
    if (this.finalAnswerCompletion) clearTimeout(this.finalAnswerCompletion);
    const timer = setTimeout(() => {
      if (this.finalAnswerCompletion !== timer) return;
      this.finalAnswerCompletion = null;
      this.finishTurn(turnId);
    }, FINAL_ANSWER_COMPLETION_GRACE_MS);
    this.finalAnswerCompletion = timer;
  }

  /**
   * PR authorship, off the command stream - the same two-signal rule the hook bridge applies.
   *
   * Codex reports the command and its output on ONE completed item, so there is no pending
   * map to keep: `opensPullRequest` is the strict half (`adoptPr` accepts nothing weaker)
   * and the URL is what there is to adopt. `commandActions` is checked as well as `command`
   * because Codex wraps most commands in `/bin/zsh -lc "…"` and the parsed action is where
   * the bare `gh pr create` actually appears.
   */
  private notePullRequest(item: ThreadItem, threadId: string | null): void {
    if (item.type !== "commandExecution") return;
    // The THIRD signal, and the one this driver has to supply that a hook never did: which
    // conversation opened it. `isOwnTree` is a positive proof rather than the absence of a
    // retirement, so a completion from a thread whose parentage the server never stated -
    // the exact frame that reached the replacement card on #260 - proves nothing and is
    // dropped. See `isOwnTree` for why this one fails closed while display does not.
    if (!this.isOwnTree(threadId)) return;
    const opened =
      opensPullRequest(item.command) ||
      item.commandActions.some((a) => opensPullRequest((a as { command?: unknown }).command));
    if (!opened) return;
    // Every url the item printed, not the first: one command can open a pull request in each
    // of a multi-repo task's repositories, and the rest were being dropped here.
    const urls = pullRequestUrlsIn(item.aggregatedOutput ?? "");
    if (urls.length > 0) this.out.emit({ kind: "pr_created", urls });
  }

  /**
   * Pump the connection, then say why it ended.
   *
   * Every exit converges here, because the supervisor's eviction hangs off `exited` and a
   * stream that simply stopped would leave a card whose Send button lies. `resumable` is
   * the useful part: a thread we learned the id of can be picked up by the next daemon.
   */
  async pump(): Promise<void> {
    let reason = "the session ended";
    try {
      await this.client.pump();
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err);
    } finally {
      if (this.boundaryBreach) reason = this.boundaryBreach;
      this.subagentEvents.dispose();
      this.compaction.fail(reason);
      this.stopped = true;
      for (const [key, held] of this.pending) {
        this.forgetPending(key, held);
      }
      this.fileChanges.clear();
      this.out.emit({ kind: "exited", reason, resumable: this.threadId !== null });
      this.out.end();
    }
  }

  private requireThread(): string {
    this.requireLive();
    if (!this.threadId) throw new Error("this session has no thread yet");
    return this.threadId;
  }

  private requireLive(): void {
    if (this.stopped) throw new Error("this session's driver has stopped");
  }
}

/** The three rows an approval offers, in the order every other ask uses them. */
function approvalRows(): PaneOption[] {
  return [
    { number: 1, label: ACCEPT_LABEL },
    {
      number: 2,
      label: ACCEPT_ALWAYS_LABEL,
      detail: "Allow this, and stop asking for the rest of this session",
    },
    { number: 3, label: DECLINE_LABEL },
  ];
}

/** Which decision a row means. Shared by both approval kinds - the tokens are the same. */
function approvalDecision(label: string): "accept" | "acceptForSession" | "decline" {
  if (label === ACCEPT_ALWAYS_LABEL) return "acceptForSession";
  if (label === DECLINE_LABEL) return "decline";
  return "accept";
}

/**
 * How an abandoned request is answered.
 *
 * `cancel` rather than `decline`: the session is going away, so this is not the operator
 * refusing anything - but it is still a NEGATIVE answer, because an ask nobody answered
 * must never read as approval.
 */
function cancelResponse(kind: Pending["kind"]): unknown {
  return kind === "userInput" ? ({ answers: {} } satisfies ToolRequestUserInputResponse) : { decision: "cancel" };
}

function pendingKind(method: string): Pending["kind"] | null {
  if (method === "item/commandExecution/requestApproval") return "commandExecution";
  if (method === "item/fileChange/requestApproval") return "fileChange";
  if (method === "item/tool/requestUserInput") return "userInput";
  return null;
}

/**
 * The capacity failure a Codex turn error describes, or null.
 *
 * `serverOverloaded` is the structured answer, and the one the 0.15x builds attach to
 * "Selected model is at capacity. Please try a different model." The wording check covers a
 * build that reports the same failure as `other` or with no info at all.
 */
export function codexCapacityFailure(error: TurnError | null | undefined): SdkTurnFailure | null {
  if (!error) return null;
  // Classify what Codex actually said. The stand-in sentence is only for the card, once the
  // structured code has already established capacity; an empty message proves nothing.
  const said = error.message?.trim() ?? "";
  if (error.codexErrorInfo === "serverOverloaded" || (said && isProviderCapacityMessage(said))) {
    return { kind: "capacity", message: said || "Selected model is at capacity." };
  }
  return null;
}

/** Codex's structured answers for an account out of usage, as opposed to one conversation's context. */
const CODEX_USAGE_EXHAUSTED = new Set([
  "usageLimitExceeded",
  "sessionBudgetExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
]);

/**
 * The usage exhaustion a Codex turn error describes, or null: a structured spend or usage limit,
 * or a message `isUsageExhaustion` reads as the account out of usage.
 * A context-window overflow is never usage exhaustion.
 */
export function codexExhaustionFailure(error: TurnError | null | undefined): SdkTurnFailure | null {
  if (!error) return null;
  const said = error.message?.trim() ?? "";
  const info = typeof error.codexErrorInfo === "string" ? error.codexErrorInfo : null;
  if (info === "contextWindowExceeded") return null;
  if ((info && CODEX_USAGE_EXHAUSTED.has(info)) || (said && isUsageExhaustion(said))) {
    return { kind: "exhausted", message: said || "Codex usage limit reached." };
  }
  return null;
}

/**
 * A Codex turn refused as larger than the model's context window, or null: the structured
 * `contextWindowExceeded`, or wording `isPromptOverflow` reads as one ("Codex ran out of room in
 * the model's context window"). Codex sends no MCP tool definitions up front, so the conversation
 * is what grew; the message says so in plain words on every such turn.
 */
export function codexOverflowFailure(error: TurnError | null | undefined, model: string | null = null): SdkTurnFailure | null {
  if (!error) return null;
  const said = error.message?.trim() ?? "";
  const info = typeof error.codexErrorInfo === "string" ? error.codexErrorInfo : null;
  if (info !== "contextWindowExceeded" && !(said && isPromptOverflow(said, info))) return null;
  return { kind: "context_overflow", message: turnOverflowMessage({ fit: null, figures: providerOverflowFigures(said), model }) };
}

/** What a Codex turn error lets the daemon act on: capacity first, then usage exhaustion, then an overflow. */
export function codexTurnFailure(error: TurnError | null | undefined, model: string | null = null): SdkTurnFailure | null {
  return codexCapacityFailure(error) ?? codexExhaustionFailure(error) ?? codexOverflowFailure(error, model);
}

/** A failed turn no kind above names: still unsuccessful, in Codex's own words when it gave some. */
function codexFailedTurn(error: TurnError | null | undefined): SdkTurnFailure {
  return { kind: "failed", message: clip(error?.message?.trim() || "") ?? "Codex ended the turn with an error." };
}

function frameThreadId(params: unknown): string | null {
  if (!params || typeof params !== "object") return null;
  const threadId = (params as { threadId?: unknown }).threadId;
  return typeof threadId === "string" ? threadId : null;
}

/** What a human is being asked to approve, in the words the interactive TUI would use. */
export function commandApprovalPrompt(p: CommandExecutionRequestApprovalParams): string {
  const head = p.reason?.trim() || "Codex wants to run a command.";
  const command = p.command?.trim();
  const where = p.cwd ? `\nin ${p.cwd}` : "";
  return command ? `${head}\n\n${command}${where}` : head;
}

export function fileChangeSummary(
  changes: readonly FileUpdateChange[] | undefined,
): string | null {
  if (!changes?.length) return null;
  return clip(
    changes
      .map((change) => {
        const moved =
          change.kind.type === "update" && change.kind.move_path
            ? ` -> ${change.kind.move_path}`
            : "";
        return `${change.kind.type} ${change.path}${moved}`;
      })
      .join("; "),
  );
}

/** One `request_user_input` payload as the questions a card can draw. */
export function userInputQuestions(p: ToolRequestUserInputParams): SessionRequestQuestion[] {
  const out: SessionRequestQuestion[] = [];
  for (const q of Array.isArray(p.questions) ? p.questions : []) {
    const question = typeof q.question === "string" ? q.question.trim() : "";
    if (!question) continue;
    // The shared form has no secret-input field. Refuse explicitly instead of rendering a
    // secret question as ordinary dashboard text.
    if (q.isSecret) throw new Error(`secret question "${question}" cannot be shown safely`);
    const options: PaneOption[] = [];
    for (const o of q.options ?? []) {
      const label = typeof o.label === "string" ? o.label.trim() : "";
      if (!label) continue;
      const detail = typeof o.description === "string" ? o.description.trim() : "";
      options.push({ number: options.length + 1, label, ...(detail ? { detail } : {}) });
    }
    // A question is IDENTIFIED BY ITS TEXT everywhere above this driver: `questions` is
    // keyed by it in `SessionRequestQuestion`, `/submit-options` matches on it, and
    // `driverFormAnswer` (`sdk/answer.ts`) refuses a second entry naming the same text. That
    // is C3's grammar and phase 4 does not get to change it - so two of Codex's questions
    // sharing a text are not something this projection can carry. Silently keeping one is
    // the worst option available: the human answers a form that looks complete and the
    // response omits a question, which leaves the agent blocked on an ask nobody can see.
    //
    // So refuse the request, naming the collision. The turn ends with an error Codex can
    // read and re-ask differently, which is the only outcome here that does not strand it.
    if (out.some((prior) => prior.question === question)) {
      throw new Error(
        `two questions share the text "${question}", which this form cannot tell apart`,
      );
    }
    out.push({
      question,
      ...(q.header ? { header: q.header } : {}),
      options,
    });
  }
  return out;
}

/** The ticker line for one item: what this session is doing right now. */
export function itemActivity(item: ThreadItem): string | null {
  switch (item.type) {
    case "commandExecution":
      return clip(item.command);
    case "agentMessage":
      return clip(item.text.split("\n").map((l) => l.trim()).find(Boolean) ?? "");
    case "reasoning":
      return "Thinking";
    case "fileChange":
      return "Editing files";
    case "mcpToolCall":
      return clip(`${item.server}/${item.tool}`);
    case "dynamicToolCall":
      return clip(item.tool);
    case "webSearch":
      return "Searching the web";
    case "contextCompaction":
      return "Compacting context";
    default:
      return null;
  }
}

function clip(text: string): string | null {
  const one = text.replace(/\s+/g, " ").trim();
  return one ? one.slice(0, ACTIVITY_CAP) : null;
}

/**
 * A turn's content blocks.
 *
 * An image is handed over as a LOCAL PATH rather than base64, which is the one place this
 * driver is simpler than Claude's and it is not an accident: the app-server runs on this
 * machine, under this daemon, so `localImage` points it at the upload we already wrote and
 * nothing has to encode a screenshot into a JSON frame.
 */
export function turnInput(turn: SdkTurn): UserInput[] {
  const images = (turn.images ?? []).map(
    (image): UserInput => ({ type: "localImage", path: image.path }),
  );
  // Text last, mirroring how the interactive composer sends a pasted image followed by the
  // sentence about it - the model reads the instruction after the thing it refers to.
  return [...images, { type: "text", text: turn.text, text_elements: [] }];
}

/** The `thread/start` params for a configuration. Shared by `launch` and `clearContext`. */
function threadStartParams(config: LaunchConfig): ThreadStartParams {
  const posture = launchPosture(config);
  return {
    cwd: config.cwd,
    ...(config.model ? { model: config.model } : {}),
    ...(config.developerInstructions
      ? { developerInstructions: config.developerInstructions }
      : {}),
    ...(posture
      ? {
          approvalPolicy: posture.approvalPolicy,
          approvalsReviewer: posture.approvalsReviewer,
          sandbox: posture.sandbox,
        }
      : {}),
  };
}

/**
 * Add a session's private skill folder as a skill root of its own app-server
 * (`sessionSkills.delivery.sdk`, `app-server-roots`). Measured against 0.172.0 and 0.174.0: the root is added
 * beside the default ones, and its skills are listed under their frontmatter names.
 *
 * Fails OPEN, like the rest of session skill delivery: an app-server that refuses the call starts
 * without the folder. The refusal is reported through `refused`
 * (`SdkLaunchOptions.sessionSkillsRefused`) before any thread opens, so the caller stops counting
 * the folder's skills as delivered and, when the global links were retired, writes them back and
 * tells the operator (`refusedSessionSkills`); whatever that throws ends the launch.
 */
async function addSessionSkillsRoot(
  client: AppServerClient,
  root: string,
  refused: ((reason: string) => void) | undefined,
): Promise<void> {
  try {
    await client.request<SkillsExtraRootsSetResponse>("skills/extraRoots/set", { extraRoots: [root] } satisfies SkillsExtraRootsSetParams);
  } catch (err) {
    const reason = `codex did not accept the session skill folder ${root}: ${err instanceof Error ? err.message : String(err)}`;
    console.warn(`[sdk] ${reason}; this session starts without it`);
    refused?.(reason);
  }
}

/** The narrow part of `config/read` this adapter consumes before starting a thread. */
interface ConfigReadResult {
  config: {
    developer_instructions?: string | null;
  };
}

/**
 * Codex's `SdkSpec`: start (or resume) an embedded session.
 *
 * `deps` is the transport seam - a test hands in scripted frames and drives this exact code
 * with no `codex` on the machine. Production takes the default, which is the only module
 * that spawns a subprocess.
 */
/**
 * True: command and file-change approvals and `request_user_input` all arrive as
 * server-to-client requests with correlation ids, which is the reason this transport was
 * chosen over a pane in the first place.
 */
const CODEX_ANSWERS_REQUESTS = true;

export function codexSdkSpec(deps: CodexSdkDeps = defaultCodexSdkDeps): SdkSpec {
  return {
    clientMessageIds: true,
    answersRequests: CODEX_ANSWERS_REQUESTS,
    async accountProblem(): Promise<string | null> {
      return deps.authProblem ? deps.authProblem().catch(() => null) : null;
    },
    async launch(opts: SdkLaunchOptions): Promise<LaunchedSdkSession> {
      // Launch-scoped `-c` config, in the SAME grammar a dispatched terminal Codex takes,
      // from the same descriptor: all three MCP keys or none is `mission-mcp.ts`'s rule and
      // it is not restated here. Hooks are deliberately absent - the event stream is a
      // strictly better version of what they reported, and `--dangerously-bypass-hook-trust`
      // is not spent on a launch that needs no hooks.
      //
      // Imported LAZILY, and only when there is a descriptor to render. `mission-mcp.ts`
      // reaches `config.ts`, which resolves the state dir at module load; a static import
      // here would put that resolution behind `harness/index.ts`, which almost every test
      // file imports - and one that sets `HARNESS_HOME` after a hoisted import of the
      // registry would then find the db already pointed at the operator's real state dir.
      // `openDb` refuses that loudly (see `db-isolation.test.ts`), which is how this was
      // caught, but the fix is to not put it there.
      const resident = opts.residentMcp ?? null;
      const native = resident?.nativeSources === "all" ? resident : null;
      const pinned = native ? null : resident;
      const args = opts.mcp && !native
        ? (await import("../../mission-mcp.ts")).codexMissionMcpArgs(opts.mcp)
        : [];
      // A pinned home strips the operator's MCP trust settings too. "never" cannot
      // prompt, so pass only the supervisor's restricted Mission tools on this launch.
      const approvals = opts.systemSandbox ? opts.preapprovedMissionTools ?? [] : [];
      if (opts.systemSandbox && (resident || approvals.length)) {
        if (!opts.mcp || !pinned || pinned.names.length) {
          throw new Error("Copilot's sandboxed fallback requires a Mission-only MCP snapshot.");
        }
        const calls = parseMissionMcpAllowedCalls(opts.mcp.env[MISSION_MCP_ALLOWED_CALLS_ENV]);
        const allowed = new Set(calls?.map(call => call.split(":")[0]));
        if (!approvals.length || approvals.some(tool => !allowed.has(tool))) {
          throw new Error("Copilot's launch approvals must be restricted to its Mission Control tools.");
        }
        const key = `mcp_servers.${opts.mcp.serverName}`;
        args.push("-c", `${key}.required=true`);
        for (const tool of approvals) args.push("-c", `${key}.tools.${tool}.approval_mode="approve"`);
      }
      // The multi-repo write grant rides the SAME `-c` channel, from the same measured
      // capability the terminal launch renders - `codex app-server` documents the identical
      // `-c <key=value>` override flag. Reusing that spelling is what keeps a Codex session
      // on the embedded runtime from being the one dispatch that silently cannot write to
      // the secondary worktrees its intent names.
      const multiRepo = capabilitiesFor("codex").multiRepoDispatch;
      const writableDirs = [...opts.extraDirs, ...(opts.residentStateDir ? [opts.residentStateDir] : [])];
      const extraDirArgs =
        writableDirs.length > 0 && multiRepo?.kind === "flags"
          ? multiRepo.launchArgs(writableDirs)
          : [];
      const compactLimit = opts.residentCompaction
        ? opts.residentCompaction.tokenLimit ?? codexResidentCompactionLimit(opts.model, opts.residentCompaction.threshold)
        : undefined;
      if (compactLimit !== undefined && (!Number.isSafeInteger(compactLimit) || compactLimit <= 0)) throw new Error("Invalid native resident compaction limit.");
      const compactArgs = compactLimit === undefined ? [] : ["-c", `model_auto_compact_token_limit=${compactLimit}`];
      // The resident cwd is its worktree root or private repository-free workspace. Bound
      // project discovery there so an ancestor's .codex cannot merge in as a project.
      // Workspace-local config still loads.
      // Use process flags so config/read, thread/start and thread/resume share the boundary.
      const residentArgs = resident ? ["-c", "project_root_markers=[]"] : [];
      const sandboxArgs = opts.systemSandbox ? codexSystemSandboxArgs() : [];
      const overlay = pinned ? `${pinned.privateDir}/codex-home` : null;
      // For the pinned set, check credential-free entries first, then mint immediately
      // before the thread loads its servers.
      const previewEntries = pinned?.preview() ?? [];
      let overlayConfig: string | null = null;
      if (overlay) overlayConfig = prepareResidentCodexHome({ overlay, entries: previewEntries });
      // Native mode keeps the operator's home so Codex can use its own configuration and
      // login store. Flags name the credential paths at spawn. Tickets start aging after preflight.
      const nativeStart = native?.prepareStart();
      const nativeArgs = nativeStart ? codexNativeResidentMcpArgs(nativeStart.entries, opts.mcp) : [];
      const transport = await deps.connect(
        [...args, ...extraDirArgs, ...compactArgs, ...residentArgs, ...sandboxArgs, ...nativeArgs],
        opts.cwd,
        opts.stateHome,
        {
          ...(opts.childOwner ? {childOwner: opts.childOwner} : {}),
          ...(opts.namedEnvironment ? { namedEnvironment: opts.namedEnvironment } : {}),
          ...(overlay ? { codexHome: overlay } : {}),
          ...(opts.residentStateDir ? { residentStateDir: opts.residentStateDir } : {}),
          traceContext: opts.traceContext ?? null,
          workUnitId: opts.workUnitId ?? null,
        },
      );
      const config: LaunchConfig = {
        ...(opts.residentWorkspace ? { residentWorkspace: { roots: [opts.cwd, ...writableDirs], enforce: opts.residentWorkspace === true } } : {}),
        residentCompactionTokenLimit: compactLimit,
        cwd: opts.cwd,
        model: opts.model,
        effort: opts.effort,
        permissionMode: opts.permissionMode,
        developerInstructions: null,
        ...(opts.systemSandbox ? { systemSandbox: true as const, missionServer: opts.mcp?.serverName ?? "" } : {}),
      };
      let session: CodexSdkSession | null = null;
      // Every server Codex reports starting is checked against the run's set: the direct
      // observation of loading, behind the configuration check. One outside it ends the
      // launch, or the session if the launch has already returned.
      const allowed = pinned ? new Set([...pinned.names, opts.mcp?.serverName ?? ""]) : null;
      let unexpectedServer: string | null = null;
      let launched = false;
      const client = new AppServerClient(transport, {
        request: (method, id, params) => session?.onRequest(method, id, params),
        notification: (method, params) => {
          if (allowed && method === "mcpServer/startupStatus/updated") {
            const name = (params as { name?: unknown } | undefined)?.name;
            if (typeof name === "string" && !allowed.has(name) && unexpectedServer === null) {
              unexpectedServer = name;
              console.error(`[sdk] codex resident started the MCP server ${name}, which is not in its snapshot; stopping it`);
              if (launched) void session?.stop().catch(() => {});
            }
          }
          session?.onNotification(method, params);
        },
      });
      session = new CodexSdkSession(client, config);
      if (overlay) session.rolloutPath = (path) => operatorRolloutPath(path, overlay) ?? path;
      // Pumped BEFORE the handshake, because the handshake's own response arrives on it.
      const pump = session.pump();
      try {
        const params: InitializeParams = {
          clientInfo: CLIENT_INFO,
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
            optOutNotificationMethods: MUTED_NOTIFICATIONS,
          },
        };
        await client.request<InitializeResponse>("initialize", params);
        // This session's private skill folder, as one more skill root of this app-server - one
        // per session, so the root reaches this session alone. Before any thread opens, so the
        // first turn already sees the skills; Codex's watcher carries later toggles.
        if (opts.sessionSkillsDir) await addSessionSkillsRoot(client, opts.sessionSkillsDir, opts.sessionSkillsRefused);
        // `developerInstructions` REPLACES whatever the operator configured, so the value
        // has to be merged rather than set - which is why this reads the config first.
        //
        // Armed by either contributor, not by `opts.mcp` alone. The review instruction
        // keeps its MCP gate, because it tells the agent to call a tool that would not
        // exist otherwise; a repository standing instruction has nothing to do with the
        // bundle, and gating it the same way would mean it was silently never sent on any
        // ordinary dispatch, which is most of them.
        const standing = opts.standingInstructions;
        // Whether the operator's standing instructions ended up riding turn one instead of
        // this channel. False for as long as the channel is still expected to work.
        let standingFellBackToPrompt = false;
        // The same for Mission Control's decision routing: every decision a task asks goes
        // through `request_input`, so an instruction this channel could not carry rides turn
        // one instead of being dropped.
        let routingFellBackToPrompt = false;
        if (opts.mcp || standing) {
          const wanted = [
            opts.mcp ? "Mission Control review routing" : null,
            standing ? "standing instructions" : null,
          ]
            .filter(Boolean)
            .join(" and ");
          // Two different failures, one handler, because the consequence is the same: this
          // channel cannot be used safely. `developerInstructions` REPLACES whatever the
          // operator configured in Codex, so a value we could not read is a value we must not
          // overwrite - sending ours alone would silently delete theirs.
          //
          // What must NOT follow from that is dropping the operator's own words on the floor.
          // The dispatcher has already chosen this out-of-band channel and therefore left the
          // block out of turn one, so a bare warning here delivers the instructions NOWHERE.
          // The fallback is the same prompt prefix the two channel-less pairs use, composed
          // by the caller so the block still lands below the repository manifest and above
          // the request. Mission Control's decision routing takes the same fallback, leading
          // turn one: a session that has `request_input` but was never told to ask its
          // decisions there could ask them as prose, outside it.
          const unusable = (why: string, detail?: unknown): void => {
            const fallback = standing && opts.standingInstructionsPrompt;
            const outcome = `${wanted} ${fallback || opts.mcp ? "was delivered in turn one instead" : "was not added"}`;
            if (fallback) standingFellBackToPrompt = true;
            if (opts.mcp) routingFellBackToPrompt = true;
            if (detail === undefined) console.warn(`[sdk] codex ${why}; ${outcome}`);
            else console.warn(`[sdk] codex ${why}; ${outcome}:`, detail);
          };
          let read: ConfigReadResult | undefined;
          try {
            read = await client.request<ConfigReadResult>("config/read", {
              cwd: opts.cwd,
              includeLayers: false,
            });
          } catch (err) {
            if (opts.mcp) {
              const Failure = opts.resume ? ResumeDeferred : Error;
              throw new Failure("Could not check Codex's effective operator input tools.", { cause: err });
            }
            unusable("config/read failed", err instanceof Error ? err.message : String(err));
          }
          if (opts.mcp) requireCodexInputTools(read, opts.mcp.serverName, approvals.length ? { systemTools: approvals } : undefined);
          if (read) {
            const configured = configuredDeveloperInstructions(read);
            if (configured === undefined) {
              unusable("config/read returned invalid developer_instructions");
            } else {
              config.developerInstructions =
                [configured, opts.mcp ? MISSION_CONTROL_REVIEW_INSTRUCTION : null, standing || null]
                  .filter((part): part is string => !!part)
                  .join("\n\n") || null;
            }
          }
        }
        // Reported on the handle so the launch snapshot records the channel that actually
        // carried the text. An assignment later reads that snapshot to decide whether the
        // rule is still installed on this process or has to be repeated in turn one, and a
        // prefix does not govern later turns.
        if (standingFellBackToPrompt) session.markStandingInstructionsPrefixed();
        if (opts.systemSandbox) {
          const problem = codexSystemSandboxConfigProblem(await client.request("config/read", { cwd: opts.cwd, includeLayers: false }));
          if (problem) throw new Error(problem);
        }
        const verifyNativeMcp = native ? async () => {
          const layers = await client.request("config/read", { cwd: opts.cwd, includeLayers: true });
          const verification = checkCodexNativeResidentMcp(layers, native.names, opts.mcp);
          if (!verification.ok) throw new Error(`this resident's native MCP servers cannot start: ${verification.reason}`);
          return verification.layerVersions;
        } : null;
        const nativeVersions = verifyNativeMcp ? await verifyNativeMcp() : null;
        if (pinned && overlay && overlayConfig) {
          // At most two reads: the second confirms the servers only another layer defines are
          // now switched off. Anything else is refused before a thread exists to load it.
          let disabled: string[] = [];
          const verify = async (): Promise<ReturnType<typeof codexResidentMcpVerdict>> =>
            codexResidentMcpVerdict(await client.request("config/read", { cwd: opts.cwd, includeLayers: true }), {
              overlayConfig,
              names: pinned.names,
              disabled,
              missionServer: opts.mcp?.serverName ?? "",
            });
          for (let attempt = 0; ; attempt++) {
            const verdict = await verify();
            if (verdict.kind === "exact") break;
            if (verdict.kind === "refuse") throw new Error(`this resident's MCP servers cannot be pinned: ${verdict.reason}`);
            if (attempt > 0) throw new Error("this resident's MCP servers cannot be pinned: Codex kept another layer's servers on");
            disabled = verdict.names;
            prepareResidentCodexHome({ overlay, entries: previewEntries, disabled });
          }
          // Now this start's credentials, and one last read of what the thread will load.
          prepareResidentCodexHome({ overlay, entries: pinned.forStart(), disabled });
          const final = await verify();
          if (final.kind !== "exact") {
            throw new Error(`this resident's MCP servers cannot be pinned: ${final.kind === "refuse" ? final.reason : "another layer changed during the start"}`);
          }
        }
        nativeStart?.issue();
        if (opts.resume) {
          const resumeParams: ThreadResumeParams = {
            threadId: opts.resume,
            ...threadStartParams(config),
          };
          session.bind(await client.request<ThreadResumeResponse>("thread/resume", resumeParams));
        } else {
          session.bind(
            await client.request<ThreadStartResponse>("thread/start", threadStartParams(config)),
          );
        }
        // Codex reads configuration again when it opens a thread. Check the registrations
        // and layer versions once more before sending the resident's first turn.
        if (verifyNativeMcp && (await verifyNativeMcp()) !== nativeVersions) {
          throw new Error("Codex configuration changed during thread startup. Launch the resident again.");
        }
        // Turn one, awaited: `SdkSpec.launch` promises a session that is running what it
        // was asked to run, and a dispatch whose intent was never accepted has to FAIL
        // rather than come back as a card sitting idle with the task marked running.
        //
        // The fallback is checked FIRST and independently of `opts.prompt`, because the case
        // that has no turn one is exactly the case that most needs it: a resume sends no
        // intent, so a resumed session whose channel is unusable would otherwise come back
        // running under none of the rules the operator wrote and running them nowhere else
        // either. On that path the caller's fallback is the block by itself, which is the
        // whole of what a resume owes - the intent is already in the conversation being
        // reopened. `standingFellBackToPrompt` is only ever true when that string is
        // non-empty, so this never seeds a turn nobody composed.
        //
        // The decision routing, when this channel could not carry it, FOLLOWS whichever turn one
        // that is - never leads it, because a turn one can open with a skill invocation (a
        // Pipeline Engineer's `$engineer ...`) that has to stay its first token. On a resume with
        // nothing else to send it is turn one by itself, for the same reason the standing block is.
        const turnOne = standingFellBackToPrompt ? opts.standingInstructionsPrompt : opts.prompt;
        const seeded = routingFellBackToPrompt ? appendBeforeRequestLine(turnOne ?? "", MISSION_CONTROL_REVIEW_INSTRUCTION) : turnOne;
        if (seeded && opts.deferResidentOpening) opts.deferResidentOpening(seeded);
        else if (seeded) {
          opts.assertCanStart?.();
          await session.seed(seeded);
        }
        if (unexpectedServer) {
          throw new Error(`this resident's Codex session started the MCP server ${unexpectedServer}, which is not in its snapshot`);
        }
        launched = true;
      } catch (err) {
        // Nothing above this line is durable yet - no row, no card, no SSE frame - so the
        // only thing to unwind is the subprocess.
        await transport.close().catch(() => {});
        await pump.catch(() => {});
        nativeStart?.revoke();
        throw err;
      }
      void pump.catch((err) => {
        console.error(`[sdk] codex app-server pump failed:`, err);
      });
      return session;
    },
  };
}

/** The shipped driver. See `HARNESSES.codex.sdk`. */
export const codexSdk: SdkSpec = codexSdkSpec();
