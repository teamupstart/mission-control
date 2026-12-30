import type { NamedAgentEnvironment } from "../../executables/named-variable.ts";
import type { ThinkingLevel } from "@shared/types.ts";

// The slice of `@anthropic-ai/claude-agent-sdk` this driver actually speaks.
//
// Structural, and declared HERE rather than imported from the vendor package, for three
// reasons that are all the same reason - the seam has to be reachable without the vendor:
//
//  - a test builds a `ClaudeSdkDeps` by hand and drives the REAL adapter on a scripted
//    message stream (the `PaneDeps.pane` pattern). Typed against the vendor's `Query`, a
//    fake would have to implement thirty control methods this driver never calls.
//  - the vendor's `sdk.d.ts` is 7,000 lines and its `SDKMessage` union has forty members;
//    pulling that into the type graph of every module that transitively reaches the harness
//    registry costs typecheck time for a surface we use ten fields of.
//  - it names, in one place, exactly what we depend on. When the SDK moves - and its
//    surface has moved before - the compile error lands in `sdk-deps.ts`, the one module
//    that adapts the vendor to this shape, instead of scattering through the driver.
//
// This is NOT a re-declaration of the vendor's types as truth: `sdk-deps.ts` assigns the
// real `query` to `ClaudeSdkDeps["query"]`, so anything here that stops matching the
// installed package fails typecheck there.

/** A user turn as the streaming-input protocol carries it. */
export interface ClaudeSdkUserMessage {
  uuid?: string;
  type: "user";
  message: { role: "user"; content: unknown };
  parent_tool_use_id: string | null;
  session_id?: string;
}

/**
 * One message off the output stream, narrowed to what the driver reads.
 *
 * `session_id` is on every frame and is the whole of how a `/clear` rotation is noticed:
 * the CLI mints a new id and reports it on the next ordinary message rather than on a
 * second `init`.
 */
export interface ClaudeSdkMessage {
  type: string;
  subtype?: string;
  session_id?: string;
  [key: string]: unknown;
}

/** One claude.ai plan window returned by the SDK's structured `/usage` control. */
export interface ClaudeSdkUsageWindow {
  /** Percentage used, 0-100. */
  utilization: number | null;
  /** ISO 8601 reset instant. */
  resets_at: string | null;
}

/**
 * The slice of the SDK's experimental structured `/usage` response this driver reads.
 *
 * Session cost deliberately stays out of this shape: OTel is Claude's one ledger writer.
 * This control exists solely for the two plan windows unavailable through OTel.
 */
export interface ClaudeSdkUsageResponse {
  rate_limits_available: boolean;
  rate_limits: {
    five_hour?: ClaudeSdkUsageWindow | null;
    seven_day?: ClaudeSdkUsageWindow | null;
  } | null;
}

/** What `canUseTool` may hand back. Mirrors the vendor's `PermissionResult`. */
export type ClaudeSdkPermissionResult =
  | {
      behavior: "allow";
      updatedInput?: Record<string, unknown>;
      updatedPermissions?: ClaudeSdkPermissionUpdate[];
    }
  | { behavior: "deny"; message: string; interrupt?: boolean };

/**
 * A permission rule the CLI suggests persisting - what "don't ask again" would actually do.
 *
 * Opaque on purpose. The driver never reads inside one; it hands the set back verbatim when
 * the human picks the always-allow row, which is the only correct thing to do with a rule
 * set the CLI composed for this exact tool call.
 */
export type ClaudeSdkPermissionUpdate = Record<string, unknown>;

/**
 * What an interrupt reports back: the uuids of async user messages that survived it.
 *
 * Optional, and both halves of that are load-bearing. The field rides the CLI's
 * `interrupt_receipt_v1` capability, so an older CLI answers with an empty success payload
 * and there is nothing to read. And Mission Control never builds a driver-side queue - its
 * two send paths are the supervisor's serialized `send` (whose mid-turn deliveries steer
 * into the active turn) and `sendWhenIdle` (which only ever delivers to an idle session),
 * with everything else waiting in the daemon's own durable outbox. So a non-empty list is
 * not a case to handle, it is a surprise: something put work into the driver's queue that
 * this daemon does not know about. The adapter logs it and acts on nothing.
 *
 * `cancel_queued`, the wire flag that would have emptied that queue, is unreachable from
 * here in any case: the pinned SDK declares `interrupt()` with no parameters.
 */
export interface ClaudeSdkInterruptReceipt {
  still_queued?: string[];
}

/** The live query object, narrowed to the controls this driver drives. */
export interface ClaudeSdkQuery extends AsyncIterable<ClaudeSdkMessage> {
  /** Live get_settings control. Older transports may lack it. */
  getSettings?(): Promise<{ effective?: { sandbox?: unknown }; errors?: unknown[] }>;
  listPermissionRules?(): Promise<import("@anthropic-ai/claude-agent-sdk").SDKControlListPermissionRulesResponse>;
  /** Exact local child launched by sdk-deps; absent on non-process test transports. */
  readonly recoveryProcessId?: number | null;
  readonly runtimeClosed?: Promise<void>;
  /** Close the streaming query and wait for its subprocess-backed transport to drain. */
  return(value: void | PromiseLike<void>): Promise<IteratorResult<ClaudeSdkMessage, void>>;
  interrupt(): Promise<ClaudeSdkInterruptReceipt | undefined>;
  setPermissionMode(mode: string): Promise<void | { mode?: string }>;
  applyFlagSettings(settings: { effortLevel?: ThinkingLevel | null }): Promise<void>;
  setModel(model?: string): Promise<void>;
  /**
   * Structured plan usage behind `/usage`.
   *
   * Experimental upstream, so the adapter treats every failure as "not told" and never
   * lets this live gauge affect the session lifecycle.
   */
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(): Promise<ClaudeSdkUsageResponse>;
  /** The MCP servers this query configured, by name. Absent on scripted test transports. */
  mcpServerStatus?(): Promise<ClaudeSdkMcpStatus[]>;
  /**
   * Claude Code's own breakdown of the request it would send, as `/context` shows it. `summary`
   * counts locally, with no token-count call. Absent on scripted test transports and older CLIs.
   */
  getContextUsage?(opts?: { detail?: "summary" | "full" }): Promise<ClaudeSdkContextUsage>;
  /**
   * Remote Control: make this session reachable from claude.ai/code and the Claude phone app.
   * Undeclared in the vendor's `sdk.d.ts` (anthropics/claude-agent-sdk-typescript#460), so typed
   * here and detected with `typeof` at each call, never by version. Absent on scripted test
   * transports. `test/claude-sdk-remote-control-contract.test.ts` fails when an installed SDK
   * drops it. Delete this member once the vendor declares it.
   */
  enableRemoteControl?(
    enabled: boolean,
    name?: string,
    opts?: { reattachSessionId?: string; keepSessionOnExit?: boolean },
  ): Promise<ClaudeSdkRemoteControlResponse>;
}

/**
 * The fields of the CLI's `remote_control` answer this driver reads. `session_url` is private
 * (`SessionRemoteControl.url`); `bridge_session_id` (`cse_...`) is what a later Query reattaches.
 * `connect_url`, `environment_id` and `bridge_epoch` are also sent and ignored.
 */
export interface ClaudeSdkRemoteControlResponse {
  session_url?: string;
  bridge_session_id?: string;
  keeps_session_on_exit?: boolean;
  [key: string]: unknown;
}

/**
 * One server as Claude Code's `mcp_status` reports it: the fields the resident checks and the
 * start preflight's fallback estimate read. `tools` (names and descriptions, no schemas) arrive
 * once it is connected; `config` is its configuration, `alwaysLoad` included.
 */
export interface ClaudeSdkMcpStatus {
  name: string;
  status: string;
  tools?: Array<{ name: string; description?: string }>;
  config?: { alwaysLoad?: boolean } & Record<string, unknown>;
}

/** The fields of Claude Code's context breakdown the start preflight reads. */
export type ClaudeSdkContextUsage = Pick<
  import("@anthropic-ai/claude-agent-sdk").SDKControlGetContextUsageResponse,
  "categories" | "maxTokens" | "rawMaxTokens" | "model" | "mcpTools" | "mcpInstructions" | "systemPromptSections"
>;

/**
 * The permission modes Claude Code itself has.
 *
 * A strict subset of our `PermissionMode` union, which also carries Codex's four profiles:
 * `askForApproval` is not a thing this CLI can be asked for, and the SDK validates the
 * value, so a mode that leaked through would fail the launch for a reason no operator
 * typed. `sdkPermissionMode` is the narrowing gate.
 */
export type ClaudeSdkPermissionMode =
  | "default"
  | "acceptEdits"
  | "bypassPermissions"
  | "plan"
  | "dontAsk"
  | "auto";

/** The options this driver passes to `query()`. */
export interface ClaudeSdkQueryOptions {
  abortController?: AbortController;
  persistSession?: boolean;
  cwd: string;
  pathToClaudeCodeExecutable: string;
  env: Record<string, string | undefined>;
  model?: string;
  effort?: ThinkingLevel;
  permissionMode?: ClaudeSdkPermissionMode;
  sandbox?: {
    enabled: true;
    failIfUnavailable: true;
    autoAllowBashIfSandboxed: false;
    allowUnsandboxedCommands: false;
    excludedCommands: string[];
    network: { allowedDomains: string[]; strictAllowlist: true };
    filesystem: { allowWrite: string[] };
  };
  /**
   * Whether `bypassPermissions` may be REACHED by this session - not whether it is entered.
   *
   * Compiles to `--allow-dangerously-skip-permissions` ("enable bypassing all permission
   * checks as an option, without it being enabled by default"), which is a different flag
   * from `--dangerously-skip-permissions` ("bypass all permission checks"). `permissionMode`
   * still decides what the session actually does.
   *
   * Not optional in practice: the driver always sends it, because the live mode chip can
   * switch a running session into bypass and the vendor's `setPermissionMode` has no
   * parameter for this. Launch is the only moment it can be declared.
   */
  allowDangerouslySkipPermissions?: boolean;
  /**
   * Absolute paths this session may work in BESIDES `cwd` - the secondary worktrees of a
   * multi-repo task. Absent on an ordinary launch rather than sent empty, so a single-repo
   * session's options object is exactly what it was before this existed.
   *
   * Launch-time only. The vendor's runtime `addDirectories` control request requires its
   * argument to be a strict subdirectory of `cwd` or of a directory named here, so a
   * sibling checkout cannot be added to a session that did not start with it.
   */
  additionalDirectories?: string[];
  /**
   * The operator's repository standing instructions, APPENDED to Claude Code's own prompt.
   *
   * Typed as the preset object only, deliberately. The vendor also accepts a bare `string`
   * here, and that form REPLACES Claude Code's system prompt - which would make an embedded
   * session a different agent from the dispatched pane running the same task. Narrowing the
   * type is how that stays impossible to reach by accident rather than by convention.
   *
   * Absent on a launch with nothing to send, rather than sent with an empty `append`.
   */
  systemPrompt?: {
    type: "preset";
    preset: "claude_code";
    append?: string;
    excludeDynamicSections?: boolean;
  };
  sessionId?: string;
  resume?: string;
  /**
   * Tool rules the CLI auto-approves (`--allowedTools`). Adds approval, never narrows the
   * toolset. The ask channel pre-approves `request_input` on every launch (`sdkAskChannel`),
   * so calling it raises no permission ask.
   */
  allowedTools?: string[];
  /** Tools removed from the session (`--disallowedTools`); the ask channel removes `AskUserQuestion`. */
  disallowedTools?: string[];
  /**
   * The built-in tools the session keeps (`--tools`); every other built-in is removed from the
   * model. Absent keeps Claude Code's default set. MCP tools are not in this list: a system
   * resident's are its pinned snapshot (`strictMcpConfig`) and the daemon gate.
   */
  tools?: string[];
  mcpServers?: Record<string, unknown>;
  /**
   * Only `mcpServers` - no user, local, project or plugin MCP configuration. Set for a resident
   * run, whose set is its snapshot (`--strict-mcp-config`); absent on every other launch,
   * including a resident whose profile imports all native sources.
   */
  strictMcpConfig?: boolean;
  /**
   * Launch-scoped flag settings, merged over the operator's. A pinned resident run sets
   * `disableClaudeAiConnectors`, so claude.ai's cloud connectors cannot join its MCP set; a
   * task's advisor pin sets `advisorModel`. One object carries both when both apply.
   */
  settings?: { disableClaudeAiConnectors?: boolean; disableAllHooks?: boolean; env?: Record<string, string>; advisorModel?: string; autoMemoryDirectory?: string; autoMemoryEnabled?: boolean };
  canUseTool: (
    toolName: string,
    input: Record<string, unknown>,
    options: {
      suggestions?: ClaudeSdkPermissionUpdate[];
      title?: string;
      description?: string;
      requestId: string;
      signal: AbortSignal;
    },
  ) => Promise<ClaudeSdkPermissionResult>;
  hooks: Record<string, unknown>;
  /** Which of the operator's settings layers the embedded session loads. */
  settingSources: ("user" | "project" | "local")[];
  includePartialMessages: boolean;
}

/**
 * The smaller options surface used by one fresh query. Calls are tool-less by default;
 * a validated grant may populate tools and inline deny settings.
 */
export interface ClaudeSdkOneShotQueryOptions {
  persistSession?: false;
  extraArgs?: Record<string, string | null>;
  resume?: string;
  cwd: string;
  /** Further directories a granted read may reach. */
  additionalDirectories?: string[];
  pathToClaudeCodeExecutable: string;
  env: Record<string, string | undefined>;
  abortController: AbortController;
  tools: string[];
  /**
   * Inline flag settings. Optional only for the no-turn model-catalog probe, which shares
   * this shape; every one-shot sends connector and MCP denials plus any grant's path rules.
   */
  settings?: string;
  settingSources: ("user" | "project" | "local")[];
  /** Admit only `mcpServers`; a one-shot passes none, so no MCP server loads. */
  strictMcpConfig?: boolean;
  /**
   * Optional because a granted review takes as many turns as its tool results need, so it
   * sends no cap at all. The capped runs are not all worth the same number: a schema run
   * has to pay for the `StructuredOutput` enforcement and one Ajv revalidation on top of
   * its answer. `llm/claude-sdk.ts` derives each figure.
   */
  maxTurns?: number;
  model?: string;
  /** The SDK's own `effort` option; omitted for the provider default. */
  effort?: ThinkingLevel;
  maxBudgetUsd?: number;
  outputFormat?: { type: "json_schema"; schema: Record<string, unknown> };
  stderr?: (data: string) => void;
}

/**
 * The transport seam: how a session is started, where the binary is, and what env it gets.
 *
 * The direct analogue of `PaneDeps` on the terminal axis - a test swaps the whole thing for
 * scripted frames and exercises the real projections. `query` is async only so the default
 * can load the 4MB vendor bundle lazily; nothing about the protocol needs it.
 */
export interface ClaudeSdkDeps {
  /** A failed constructor reports outstanding child lifetimes separately from its rejection. */
  query(params: {
    assertCanStart?: () => void;
    childOwner?: import("../types.ts").SdkChildOwner;
    /** Start the CLI path as a script on this runtime: the voice practice agent. */
    scriptedRuntime?: import("../types.ts").ScriptedAgentLaunch["runtime"];
    onFailedStartClosure?: (closed: Promise<void>) => void;
    prompt: AsyncIterable<ClaudeSdkUserMessage>;
    options: ClaudeSdkQueryOptions;
  }): Promise<ClaudeSdkQuery>;
  /** The absolute `claude` path to pin the subprocess to. Rejects when it cannot be found. */
  executable(): Promise<string>;
  /** The subprocess environment. See `sdkSubprocessEnv` for what it subtracts and why. */
  env(cwd?: string, stateHome?: string, namedEnvironment?: NamedAgentEnvironment): Record<string, string | undefined>;
  /** How long a resident's start waits to confirm its MCP servers. Production uses the default. */
  residentMcpSettleMs?: number;
  /** How long the start preflight waits for servers still connecting before it measures. */
  contextPreflightSettleMs?: number;
  /** How long one context-breakdown read may take before it is retried, then estimated. */
  contextUsageReadMs?: number;
  /**
   * How long a resident start that is about to be refused waits for its process to report how its
   * start went, so a late authentication failure is named instead of a server. Production uses the
   * default.
   */
  residentAuthOutcomeMs?: number;
  /**
   * What is wrong with the `claude` login under this environment, or null when nothing is or
   * it cannot be told. Asked before every resident start - launch, resume, and the relaunch after
   * a lost login - ahead of its Claude Code process and its MCP check, so an expired login is
   * refused as itself rather than as a server that never appeared. Absent: no preflight is run.
   */
  authProblem?(executable: string, env: Record<string, string | undefined>, cwd?: string): Promise<string | null>;
  /**
   * How long an `authentication_failed` frame may wait for the `result` that normally
   * closes its turn before the driver closes the turn itself. Production uses the default.
   */
  authFailureTurnGraceMs?: number;
  /**
   * How long authentication recovery waits for the stale subprocess to drain after its
   * input closes, and again after `return()` asks it to stop. Production uses the default.
   */
  authRecoveryDrainMs?: number;
  /** How long one Remote Control enable may take before it is reported as an error. Production uses 60 s. */
  remoteControlTimeoutMs?: number;
}

/** A one-shot only needs to consume frames; it drives none of the live query controls. */
export interface ClaudeSdkOneShotQuery extends AsyncIterable<ClaudeSdkMessage> {}

/** The same vendor seam, narrowed to the one-shot call shape. */
export interface ClaudeSdkOneShotDeps {
  query(params: {
    assertCanStart?: () => void;
    prompt: string | AsyncIterable<ClaudeSdkUserMessage>;
    options: ClaudeSdkOneShotQueryOptions;
  }): Promise<ClaudeSdkOneShotQuery>;
  executable(): Promise<string>;
  env(cwd?: string): Record<string, string | undefined>;
}
