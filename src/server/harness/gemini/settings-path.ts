import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The user settings file Gemini CLI reads: `$GEMINI_CLI_HOME/.gemini/settings.json`, or the
 * same under the home directory. Measured against 0.72.1, `gemini mcp add -s user` writes here.
 */
export function geminiUserSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.GEMINI_CLI_HOME || homedir(), ".gemini", "settings.json");
}
