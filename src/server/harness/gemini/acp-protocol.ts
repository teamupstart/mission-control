// The Agent Client Protocol (ACP) as the Antigravity CLI (`agy acp`) speaks it - the narrow
// slice the embedded Gemini driver reads and writes, and nothing else.
//
// Hand-written rather than imported from `@agentclientprotocol/sdk`, and measured rather than
// copied from the specification: the stable v1 schema in that package does not carry fields agy
// actually sends and this driver depends on (`PromptResponse.usage`, `session/set_model`,
// `session/resume`, `session/fork`, `session/close` and agy's `_meta.antigravity`), and taking
// the package for its types alone would add a 5 MB dependency to stand behind a few dozen lines.
// The shapes below were recorded from agy 1.5.28 (protocol version 1) by
// `scripts/probe-antigravity.ts`; the recording lives at
// `test/fixtures/antigravity/acp/probe-1.5.28.jsonl`, `test/antigravity-acp-contract.test.ts`
// pins it, and `docs/plans/gemini-antigravity-migration/spike-findings.md` explains it.
//
// Every field is optional where the agent may omit it, because a frame this build does not
// fully understand must degrade to a missing activity line rather than a dead session.

/** The ACP major version this driver speaks. agy 1.5.28 answers `initialize` with 1. */
export const ACP_PROTOCOL_VERSION = 1;

export const ACP_METHODS = {
  initialize: "initialize",
  sessionNew: "session/new",
  sessionLoad: "session/load",
  /** Reopen a saved conversation WITHOUT replaying it (agy `sessionCapabilities.resume`). */
  sessionResume: "session/resume",
  /** A new conversation continuing a copy of an existing one (`sessionCapabilities.fork`). */
  sessionFork: "session/fork",
  /** End a conversation this process serves (`sessionCapabilities.close`). */
  sessionClose: "session/close",
  sessionPrompt: "session/prompt",
  sessionCancel: "session/cancel",
  sessionSetMode: "session/set_mode",
  sessionSetModel: "session/set_model",
  sessionSetConfigOption: "session/set_config_option",
  /** Agent -> client notification. */
  sessionUpdate: "session/update",
  /** Agent -> client request. */
  requestPermission: "session/request_permission",
} as const;

export interface AcpInitializeParams {
  protocolVersion: number;
  clientCapabilities: {
    fs: { readTextFile: boolean; writeTextFile: boolean };
    terminal: boolean;
  };
  clientInfo: { name: string; title: string; version: string };
}

/** A session capability agy advertises: present (an object) means offered. */
type AcpCapabilityFlag = Record<string, unknown> | boolean;

/** agy's own extensions, advertised under `agentCapabilities._meta.antigravity` (spike answer 1). */
export interface AcpAntigravityCapabilities {
  /** `session/new` and friends answer with the account's tier (`_meta.antigravity.tier`). */
  tier?: boolean;
  /** `session/new` takes `_meta.antigravity.systemPrompt.append` (spike answer 17). */
  systemPrompt?: { append?: boolean };
  /** Tool calls auto review escalates carry `_meta.antigravity.autoReview` (spike answer 6). */
  autoReview?: boolean;
}

export interface AcpInitializeResponse {
  protocolVersion?: number;
  agentInfo?: { name?: string; title?: string; version?: string };
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    /** The remote transports `session/new` accepts beyond stdio. agy 1.5.28: `http` only. */
    mcpCapabilities?: { http?: boolean; sse?: boolean };
    /** agy 1.5.28: resume, close, load, list, additionalDirectories and fork. */
    sessionCapabilities?: {
      resume?: AcpCapabilityFlag;
      close?: AcpCapabilityFlag;
      load?: AcpCapabilityFlag;
      list?: AcpCapabilityFlag;
      additionalDirectories?: AcpCapabilityFlag;
      fork?: AcpCapabilityFlag;
    };
    _meta?: { antigravity?: AcpAntigravityCapabilities } | null;
  };
  /**
   * The sign-in methods agy accepts: `oauth-personal`, `oauth-business`, `gemini-api-key` and
   * `agent-platform`. agy chooses one at launch from its own settings and environment, so the
   * client never calls `authenticate` (spike answer 21).
   */
  authMethods?: Array<{ id: string; name?: string; description?: string }>;
}

/** A stdio MCP server, the one transport every ACP agent must accept. */
export interface AcpStdioMcpServer {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

/** A remote MCP server, accepted when `initialize` advertises the transport. */
export interface AcpRemoteMcpServer {
  type: "http" | "sse";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export type AcpMcpServer = AcpStdioMcpServer | AcpRemoteMcpServer;

/** What Mission Control adds to a session through agy's `_meta` extension point. */
export interface AcpAntigravitySessionMeta {
  antigravity?: {
    /** Appended to agy's own system prompt for this session (spike answer 17). */
    systemPrompt?: { append: string };
  };
}

export interface AcpNewSessionParams {
  cwd: string;
  mcpServers: AcpMcpServer[];
  /** Further workspace roots, for the secondary worktrees of a multi-repo task. */
  additionalDirectories?: string[];
  _meta?: AcpAntigravitySessionMeta;
}

/** `session/load`, `session/resume` and `session/fork` name the conversation they act on. */
export interface AcpLoadSessionParams extends AcpNewSessionParams {
  sessionId: string;
}

export interface AcpSessionMode {
  id: string;
  name?: string;
  description?: string;
}

export interface AcpSessionModes {
  availableModes?: AcpSessionMode[];
  currentModeId?: string;
}

export interface AcpSessionModels {
  availableModels?: Array<{ modelId: string; name?: string }>;
  currentModelId?: string;
}

/** The account's plan (spike answer 22). API-key and ADC sessions can omit it. */
export interface AcpAntigravityTier {
  name?: string;
  id?: string;
  upgradeUri?: string;
}

export interface AcpConfigResponse {
  configOptions?: Array<{ id: string; currentValue?: string }>;
}

export interface AcpNewSessionResponse extends AcpConfigResponse {
  sessionId: string;
  modes?: AcpSessionModes | null;
  models?: AcpSessionModels | null;
  _meta?: { antigravity?: { tier?: AcpAntigravityTier } } | null;
}

/**
 * `session/load`, `session/resume` and `session/fork` answer with the same shape. agy names the
 * session on all three (spike answers 10 and 11), but a client must not depend on it for load.
 */
export type AcpLoadSessionResponse = Omit<AcpNewSessionResponse, "sessionId"> & { sessionId?: string };

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; uri?: string };

export interface AcpPromptParams {
  sessionId: string;
  prompt: AcpContentBlock[];
}

export type AcpStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

/**
 * Per-turn token counts, summed over every model request the turn made.
 *
 * agy's counts DO NOT OVERLAP (spike answer 14): `totalTokens = inputTokens + cachedReadTokens +
 * cachedWriteTokens + outputTokens` held on every measured turn, so `inputTokens` EXCLUDES cached
 * tokens - unlike the Gemini CLI, whose `inputTokens` included them. They are already the
 * ledger's convention and are never passed through a cache subtraction.
 */
export interface AcpPromptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

/**
 * The end of a turn. `usage` may be absent on ANY stop reason: agy's quota refusal ends
 * `end_turn` with none (spike answer 15).
 */
export interface AcpPromptResponse {
  stopReason: AcpStopReason;
  usage?: AcpPromptUsage | null;
}

export type AcpToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

export type AcpToolCallStatus = "pending" | "in_progress" | "completed" | "failed";

export type AcpToolCallContent =
  | { type: "content"; content: { type: string; text?: string } }
  | { type: "diff"; path: string; oldText?: string | null; newText: string }
  | { type: "terminal"; terminalId: string };

/**
 * agy's marker on a call its `auto` mode reviewed (spike answer 6). Advertised in `initialize`
 * and observed in agy 1.5.30 on a pending tool update and on the permission request itself.
 */
export interface AcpAutoReview {
  decision?: string;
  approved?: boolean;
  reason?: string;
  mode?: string;
  trigger?: { type?: string; detail?: string };
}

type AcpToolMeta = { antigravity?: { autoReview?: AcpAutoReview | boolean | null } | null };

export interface AcpToolCall {
  toolCallId: string;
  title?: string;
  kind?: AcpToolKind;
  status?: AcpToolCallStatus;
  content?: AcpToolCallContent[] | null;
  locations?: Array<{ path: string; line?: number | null }> | null;
  /** agy's own tool name, such as `write_file` or `call_mcp_tool`. */
  name?: string;
  /** The tool's arguments. For `call_mcp_tool`: `{ ServerName, ToolName, Arguments }`. */
  args?: Record<string, unknown> | null;
  rawInput?: unknown;
  _meta?: AcpToolMeta | null;
}

export type AcpSessionUpdate =
  | { sessionUpdate: "user_message_chunk"; content: AcpContentBlock }
  | { sessionUpdate: "agent_message_chunk"; content: AcpContentBlock; messageId?: string }
  | { sessionUpdate: "agent_thought_chunk"; content: AcpContentBlock }
  | ({ sessionUpdate: "tool_call" } & AcpToolCall)
  | ({ sessionUpdate: "tool_call_update" } & AcpToolCall)
  | { sessionUpdate: "plan"; entries?: unknown[] }
  | { sessionUpdate: "current_mode_update"; currentModeId: string }
  | { sessionUpdate: "usage_update"; used?: number; size?: number }
  | { sessionUpdate: "available_commands_update" }
  | { sessionUpdate: "session_info_update"; title?: string }
  | ({ sessionUpdate: "config_option_update" } & AcpConfigResponse);

export interface AcpSessionNotification {
  sessionId: string;
  update: AcpSessionUpdate;
}

export type AcpPermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always";

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: AcpPermissionOptionKind;
}

export interface AcpRequestPermissionParams {
  sessionId: string;
  options: AcpPermissionOption[];
  toolCall: AcpToolCall;
  _meta?: AcpToolMeta | null;
}

/**
 * The answer to `session/request_permission`.
 *
 * `cancelled` is not a refusal the operator chose: ACP requires the client to answer every
 * outstanding permission request this way once it cancels the turn, and the agent treats it
 * exactly as it treats its own Reject row. That is the property every teardown path here
 * relies on - an ask nobody answered must never read as approval.
 */
export type AcpRequestPermissionResponse = {
  outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
};
