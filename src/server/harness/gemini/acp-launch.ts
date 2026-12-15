import type { PermissionMode } from "@shared/types.ts";
import type { MissionMcpDescriptor } from "../../mission-mcp.ts";
import type { AcpAntigravitySessionMeta, AcpMcpServer, AcpStdioMcpServer } from "./acp-protocol.ts";

// What one Gemini launch adds to `agy acp --disable-telemetry` and its sessions, beyond the bare
// agent. Launches write nothing into agy's settings or the operator's `~/.gemini`; opting into
// default Mission Control MCP trust is an explicit Setup action (`src/server/setup/mcp-trust.ts`)
// that adds `mcp(mission-control/*)` to `~/.gemini/antigravity-cli/settings.json`.
//
// Measured on agy 1.5.28 (`spike-findings.md`):
//
//  - `session/new`, `session/load`, `session/resume` and `session/fork` take `mcpServers`; agy
//    starts each stdio server at `session/new`, before any turn (answer 2), and the model calls
//    its tools through agy's own `call_mcp_tool` tool (answer 19). In `default` mode every such
//    call asks permission, so the driver answers the operator-input tools' asks itself - the
//    move Claude's ask channel makes with `--allowed-tools` (`sdk.ts`, `missionAutoAllow`).
//  - `session/new` takes `additionalDirectories` for further workspace roots (answer 2), which is
//    where a multi-repo task's secondary worktrees go.
//  - `_meta.antigravity.systemPrompt.append` on `session/new` is appended to agy's own system
//    prompt and takes effect (answer 17): the channel for standing instructions.
//  - agy's ACP modes are `default`, `accept-edits`, `auto` and `plan` (answer 5). There is no
//    bypass mode over ACP; `--dangerously-skip-permissions` is a launch flag (scout T6).

/** agy's launch flag for running with no permission prompts at all. */
export const AGY_SKIP_PERMISSIONS_FLAG = "--dangerously-skip-permissions";

/** agy's launch flag for a private gemini dir (`agy-home.ts`). */
export const AGY_GEMINI_DIR_FLAG = "--gemini-dir";

export interface GeminiAcpLaunch {
  /** Argv for `agy`, after `acp --disable-telemetry`. */
  args: string[];
  /** Mission's server, passed in every `session/new`, `load`, `resume` and `fork`. */
  mcpServers: AcpStdioMcpServer[];
  /** Secondary worktrees, passed as `additionalDirectories` on every session this launch opens. */
  additionalDirectories: string[];
  /** The standing instructions, as agy's system-prompt append; absent when there are none. */
  sessionMeta: AcpAntigravitySessionMeta | undefined;
}

/** Mission's descriptor as the ACP stdio server shape, or nothing when there is none. */
export function geminiAcpMcpServers(descriptor: MissionMcpDescriptor | null): AcpStdioMcpServer[] {
  if (!descriptor) return [];
  return [
    {
      name: descriptor.serverName,
      command: descriptor.command,
      args: [...descriptor.args],
      env: Object.entries(descriptor.env).map(([name, value]) => ({ name, value })),
    },
  ];
}

/** The standing instructions as agy's `_meta` extension, or undefined when there are none. */
export function agySystemPromptMeta(standingInstructions: string | null | undefined): AcpAntigravitySessionMeta | undefined {
  const append = standingInstructions?.trim() ?? "";
  return append ? { antigravity: { systemPrompt: { append } } } : undefined;
}

/**
 * The `session/new`-shaped parameters every session of one launch carries. Fresh arrays per
 * call, so a caller that edits one cannot reach another session's.
 */
export function agySessionParams(
  launch: Pick<GeminiAcpLaunch, "additionalDirectories" | "sessionMeta">,
  cwd: string,
  mcpServers: readonly AcpMcpServer[],
): { cwd: string; mcpServers: AcpMcpServer[]; additionalDirectories?: string[]; _meta?: AcpAntigravitySessionMeta } {
  return {
    cwd,
    mcpServers: [...mcpServers],
    ...(launch.additionalDirectories.length > 0 ? { additionalDirectories: [...launch.additionalDirectories] } : {}),
    ...(launch.sessionMeta ? { _meta: launch.sessionMeta } : {}),
  };
}

/**
 * Everything one launch adds to `agy acp --disable-telemetry`.
 *
 * With no descriptor, no standing instructions, no extra directories, no private dir and no
 * bypass, the launch is the bare agent with nothing added.
 */
export function prepareGeminiAcpLaunch(input: {
  mcp: MissionMcpDescriptor | null;
  extraDirs: readonly string[];
  standingInstructions?: string | null;
  permissionMode?: PermissionMode | null;
  /** A private gemini dir (`prepareAgyGeminiDir`), or null to run on the operator's own. */
  geminiDir?: string | null;
}): GeminiAcpLaunch {
  const args: string[] = [];
  if (input.geminiDir) args.push(AGY_GEMINI_DIR_FLAG, input.geminiDir);
  if (input.permissionMode === "bypassPermissions") args.push(AGY_SKIP_PERMISSIONS_FLAG);
  return {
    args,
    mcpServers: geminiAcpMcpServers(input.mcp),
    additionalDirectories: [...input.extraDirs],
    sessionMeta: agySystemPromptMeta(input.standingInstructions),
  };
}
