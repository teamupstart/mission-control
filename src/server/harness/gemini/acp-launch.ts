import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import { OPERATOR_INPUT_TOOLS } from "../../ask-channel-prompt.ts";
import type { MissionMcpDescriptor } from "../../mission-mcp.ts";
import type { AcpStdioMcpServer } from "./acp-protocol.ts";
import { geminiMissionServerProblem, geminiSystemDefaultsPath, geminiSystemSettingsPath } from "./resident-mcp.ts";
import { geminiUserSettingsPath } from "./settings-path.ts";

// What one embedded Gemini launch adds to the `gemini --acp` process and its sessions, beyond
// the bare agent: Mission's MCP server, the trust that lets it start, the policy that lets its
// question tools run without a prompt, and the secondary worktrees of a multi-repo task.
//
// Every fact here was measured against `@google/gemini-cli@0.72.1` by
// `scripts/probe-gemini-harness.ts --phase3`, which drives a real `gemini --acp` in a temporary
// home with a placeholder API key, so no model is ever called:
//
//  - `session/new` and `session/load` take `mcpServers`; Gemini CLI merges them over the
//    servers its settings files declare, by name, for that session only.
//  - In a folder Gemini CLI does not trust, NO MCP server starts - not a settings server and
//    not one passed in `session/new`. `GEMINI_CLI_TRUST_WORKSPACE=true` trusts the launch's
//    workspace for that process alone and writes nothing to `trustedFolders.json`.
//  - ACP has no field for extra workspace roots, but every session builds its workspace from
//    the agent process's own argv, so `--include-directories` on `gemini --acp` reaches them.
//  - A `--policy` file is a user-tier policy and is read from wherever it is, unlike the system
//    settings and admin policy files, which are skipped unless root owns their directory.
//    `--policy` REPLACES the `policyPaths` setting, so the operator's own are passed along.

/** Gemini CLI's documented switch for trusting the current workspace for one process. */
export const GEMINI_TRUST_WORKSPACE_ENV = "GEMINI_CLI_TRUST_WORKSPACE";

/** The file a launch's policy is written to, inside its disposable state home. */
export const GEMINI_MISSION_POLICY_FILE = "gemini-mission-policy.toml";

/** Gemini CLI's built-in question tool, which Mission's `request_input` replaces. */
const GEMINI_ASK_USER_TOOL = "ask_user";

export interface GeminiAcpLaunch {
  /** Argv for `gemini --acp`, after `--acp`. */
  args: string[];
  /** Environment added to the agent process. */
  env: Record<string, string>;
  /** Passed in every `session/new` and `session/load` this process serves. */
  mcpServers: AcpStdioMcpServer[];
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

/** One TOML basic string. JSON's escapes are TOML's for every character a name can carry. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * The policy a launch carrying Mission's server runs under: the operator-input tools run
 * without an approval card in front of the question they ask, and Gemini's own `ask_user` is
 * denied so a question reaches the Attention Inbox instead of a prompt nobody can see. The same
 * two moves Claude's ask channel makes with `--allowed-tools` and `--disallowed-tools`; every
 * other Mission tool still asks.
 */
export function geminiMissionPolicyToml(serverName: string): string {
  const rules = OPERATOR_INPUT_TOOLS.map((tool) =>
    [
      "[[rule]]",
      `mcpName = ${tomlString(serverName)}`,
      `toolName = ${tomlString(tool)}`,
      'decision = "allow"',
      "priority = 900",
    ].join("\n"),
  );
  rules.push(
    ["[[rule]]", `toolName = ${tomlString(GEMINI_ASK_USER_TOOL)}`, 'decision = "deny"', "priority = 900"].join("\n"),
  );
  return `# Written by Mission Control for one Gemini CLI launch.\n${rules.join("\n\n")}\n`;
}

/** `policyPaths` from one Gemini settings file, or none when it is absent or unreadable. */
function settingsPolicyPaths(path: string): string[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const value: unknown = parseJsonc(text, [], { allowTrailingComma: true });
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const paths = (value as { policyPaths?: unknown }).policyPaths;
  return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string" && p.length > 0) : [];
}

/** Gemini CLI's argv spelling of the same trust, for a launch whose environment it cannot set. */
export const GEMINI_SKIP_TRUST_FLAG = "--skip-trust";

/**
 * The `--policy` arguments for a launch carrying Mission's server: the launch's own policy file,
 * written into its state home, followed by the operator's `policyPaths` from every settings layer
 * (system defaults, user, workspace, system), which `--policy` would otherwise replace. Shared by the embedded and terminal launches.
 */
export function geminiMissionPolicyArgs(input: {
  cwd: string;
  stateHome: string;
  serverName: string;
  baseEnv?: NodeJS.ProcessEnv;
}): string[] {
  mkdirSync(input.stateHome, { recursive: true, mode: 0o700 });
  const policyPath = join(input.stateHome, GEMINI_MISSION_POLICY_FILE);
  writeFileSync(policyPath, geminiMissionPolicyToml(input.serverName), { mode: 0o600 });
  // Every layer Gemini CLI merges `policyPaths` from, lowest first: system defaults, the user,
  // the workspace, then system settings. A rule set only at the system level still applies.
  const inherited = [
    ...settingsPolicyPaths(resolve(input.cwd, geminiSystemDefaultsPath(input.baseEnv))),
    ...settingsPolicyPaths(geminiUserSettingsPath(input.baseEnv)),
    ...settingsPolicyPaths(join(input.cwd, ".gemini", "settings.json")),
    ...settingsPolicyPaths(resolve(input.cwd, geminiSystemSettingsPath(input.baseEnv))),
  ];
  // `--policy` splits its value on commas, so a path holding one would arrive as two paths that
  // do not exist - and the operator's rules in it would silently stop applying. Refused instead.
  const unsplittable = inherited.find((path) => path.includes(","));
  if (unsplittable) {
    throw new Error(
      `Gemini CLI's policyPaths setting names ${unsplittable}, which contains a comma, so Mission Control cannot pass it to the launch with --policy. Rename the policy file or directory and try again.`,
    );
  }
  return [policyPath, ...new Set(inherited)].flatMap((path) => ["--policy", path]);
}

/**
 * Everything one embedded launch adds to `gemini --acp`.
 *
 * With no descriptor the launch registers nothing, trusts nothing and writes no policy - the
 * Phase 2 launch, byte for byte - and only the directory grant remains.
 */
export function prepareGeminiAcpLaunch(input: {
  cwd: string;
  stateHome: string;
  mcp: MissionMcpDescriptor | null;
  extraDirs: readonly string[];
  baseEnv?: NodeJS.ProcessEnv;
}): GeminiAcpLaunch {
  const multiRepo = capabilitiesFor("gemini").multiRepoDispatch;
  const dirArgs = input.extraDirs.length > 0 && multiRepo?.kind === "flags" ? multiRepo.launchArgs(input.extraDirs) : [];
  const mcpServers = geminiAcpMcpServers(input.mcp);
  if (!input.mcp) return { args: dirArgs, env: {}, mcpServers };
  const clash = geminiMissionServerProblem({ cwd: input.cwd, serverName: input.mcp.serverName, env: input.baseEnv });
  if (clash) throw new Error(`Gemini CLI would not run Mission Control's own MCP server: ${clash}`);
  const policyArgs = geminiMissionPolicyArgs({
    cwd: input.cwd,
    stateHome: input.stateHome,
    serverName: input.mcp.serverName,
    baseEnv: input.baseEnv,
  });
  return {
    args: [...dirArgs, ...policyArgs],
    env: { [GEMINI_TRUST_WORKSPACE_ENV]: "true" },
    mcpServers,
  };
}
