import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

// An MDM profile on macOS writes a coding agent's managed policy here, and the agent applies it
// ahead of every user or project setting, so a test that runs the real agent under a private
// CLAUDE_CONFIG_DIR or CODEX_HOME cannot override it. These readers say when such a policy is in
// force so the test skips with that reason rather than failing on a machine it cannot control.
// Neither ever returns a policy value: only which key is in force.
const MANAGED_PREFERENCES = "/Library/Managed Preferences";

function managedPreferences(domain: string): Record<string, unknown> | null {
  if (process.platform !== "darwin") return null;
  const path = join(MANAGED_PREFERENCES, `${domain}.plist`);
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", path], { encoding: "utf8" }));
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * Why this Mac's managed Claude Code policy keeps the stdio MCP server `name`, launched as
 * `command`, from loading, or null. A managed `allowedMcpServers` list admits a stdio server
 * through a `serverCommand` entry equal to its exact command and arguments, or, only while the list
 * has no `serverCommand` entry at all, through a `serverName` entry equal to its name. A list of
 * remote URLs alone drops every stdio server the test supplies.
 */
export function managedClaudeDropsStdioServer(name: string, command: readonly string[]): string | null {
  const allowed = managedPreferences("com.anthropic.claudecode")?.allowedMcpServers;
  if (!Array.isArray(allowed)) return null;
  const entries = allowed.filter((entry: unknown): entry is Record<string, unknown> => entry !== null && typeof entry === "object");
  const commands = entries.filter((entry) => "serverCommand" in entry).map((entry) => entry.serverCommand);
  const admits = commands.length > 0
    ? commands.some((listed) => Array.isArray(listed) && listed.length === command.length && listed.every((part, i) => part === command[i]))
    : entries.some((entry) => entry.serverName === name);
  if (admits) return null;
  return `this Mac's managed Claude Code policy sets allowedMcpServers without a stdio entry for ${name}, `
    + "and managed policy outranks the test's private CLAUDE_CONFIG_DIR";
}

/**
 * Why this Mac's managed Codex configuration keeps web search on, or null. Mission Control's
 * fallback launch turns web search off and refuses to start when Codex reports it still on.
 */
export function managedCodexKeepsWebSearch(): string | null {
  const encoded = managedPreferences("com.openai.codex")?.config_toml_base64;
  if (typeof encoded !== "string") return null;
  const setting = Buffer.from(encoded, "base64").toString("utf8").split("\n")
    .find((line) => /^\s*web_search\s*=/.test(line));
  // The assigned value only: a trailing comment that mentions "disabled" changes nothing.
  if (setting === undefined || /^\s*web_search\s*=\s*["']disabled["']/.test(setting)) return null;
  return "this Mac's managed Codex configuration sets web_search, "
    + "and managed configuration outranks the test's private CODEX_HOME";
}
