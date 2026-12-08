import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The home Gemini CLI keeps `.gemini` under: `GEMINI_CLI_HOME` trimmed, with a leading `~`
 * expanded, else `HOME`, else the account's home directory.
 *
 * The one rule for it. The chat store, the model catalog, the launch overlay, the Resident MCP
 * catalog, the MCP trust row and the inherited policy lookup all derive from here, so none of
 * them can read a different settings file from the one the others write.
 */
export function geminiCliHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.GEMINI_CLI_HOME?.trim();
  if (configured) return configured.replace(/^~(?=$|[/\\])/, homedir());
  return env.HOME?.trim() || homedir();
}

/**
 * The user settings file Gemini CLI reads: `<geminiCliHome>/.gemini/settings.json`. Measured
 * against 0.72.1, `gemini mcp add -s user` writes here.
 */
export function geminiUserSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(geminiCliHome(env), ".gemini", "settings.json");
}
