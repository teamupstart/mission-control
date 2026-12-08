// The Agent Client Protocol (ACP) as `gemini --acp` speaks it - the narrow slice the embedded
// driver reads and writes, and nothing else.
//
// Hand-written rather than imported from `@agentclientprotocol/sdk`, and measured rather than
// copied from the specification. The stable v1 schema in that package does not carry two
// fields Gemini CLI actually sends and this driver depends on (`PromptResponse.usage` and the
// `session/set_model` method, both behind its "unstable" surface), and taking the package for
// its types alone would add a 5 MB dependency to stand behind a few dozen lines. The shapes
// below were recorded from `@google/gemini-cli@0.72.1` (protocol version 1) by
// `scripts/probe-gemini-harness.ts --acp`; the recording lives at
// `test/fixtures/gemini/acp/probe-0.72.1.jsonl` and `test/gemini-sdk.test.ts` replays it.
//
// Every field is optional where the agent may omit it, because a frame this build does not
// fully understand must degrade to a missing activity line rather than a dead session.

/** The ACP major version this driver speaks. Gemini CLI 0.72.1 answers `initialize` with 1. */
export const ACP_PROTOCOL_VERSION = 1;

export const ACP_METHODS = {
  initialize: "initialize",
  sessionNew: "session/new",
  sessionLoad: "session/load",
  sessionPrompt: "session/prompt",
  sessionCancel: "session/cancel",
  sessionSetMode: "session/set_mode",
  sessionSetModel: "session/set_model",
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

export interface AcpInitializeResponse {
  protocolVersion?: number;
  agentInfo?: { name?: string; title?: string; version?: string };
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    /** The remote transports `session/new` accepts beyond stdio. */
    mcpCapabilities?: { http?: boolean; sse?: boolean };
  };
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

export interface AcpNewSessionParams {
  cwd: string;
  mcpServers: AcpMcpServer[];
}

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

export interface AcpNewSessionResponse {
  sessionId: string;
  modes?: AcpSessionModes | null;
  models?: AcpSessionModels | null;
}

/** `session/load` answers with the same shape minus the id it was given. */
export type AcpLoadSessionResponse = Omit<AcpNewSessionResponse, "sessionId">;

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
 * `inputTokens` is Gemini's `promptTokenCount` (cached tokens INCLUDED) and `outputTokens` its
 * `candidatesTokenCount` (thinking tokens EXCLUDED) - `normalizeGeminiTokenUsage` turns them
 * into the ledger's non-overlapping convention.
 */
export interface AcpPromptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface AcpPromptResponse {
  stopReason: AcpStopReason;
  usage?: AcpPromptUsage;
  _meta?: {
    quota?: {
      model_usage?: Array<{ model?: string }>;
    };
  } | null;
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

export interface AcpToolCall {
  toolCallId: string;
  title?: string;
  kind?: AcpToolKind;
  status?: AcpToolCallStatus;
  content?: AcpToolCallContent[] | null;
  locations?: Array<{ path: string; line?: number | null }> | null;
}

export type AcpSessionUpdate =
  | { sessionUpdate: "user_message_chunk"; content: AcpContentBlock }
  | { sessionUpdate: "agent_message_chunk"; content: AcpContentBlock }
  | { sessionUpdate: "agent_thought_chunk"; content: AcpContentBlock }
  | ({ sessionUpdate: "tool_call" } & AcpToolCall)
  | ({ sessionUpdate: "tool_call_update" } & AcpToolCall)
  | { sessionUpdate: "plan"; entries?: unknown[] }
  | { sessionUpdate: "current_mode_update"; currentModeId: string }
  | { sessionUpdate: "usage_update"; used?: number; size?: number }
  | { sessionUpdate: "available_commands_update" }
  | { sessionUpdate: "session_info_update" }
  | { sessionUpdate: "config_option_update" };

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
}

/**
 * The answer to `session/request_permission`.
 *
 * `cancelled` is not a refusal the operator chose: ACP requires the client to answer every
 * outstanding permission request this way once it cancels the turn, and Gemini CLI treats it
 * exactly as it treats its own Reject row. That is the property every teardown path here
 * relies on - an ask nobody answered must never read as approval.
 */
export type AcpRequestPermissionResponse = {
  outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
};
