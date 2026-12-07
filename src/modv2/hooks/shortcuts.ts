import type { EngineInterface } from "claude-code";
import { boundChords } from "@shared/headless-shortcuts.ts";

/**
 * The chords the person bound the mod's shortcut commands to, read from Claude Code's keybindings
 * file (`$CLAUDE_CONFIG_DIR/keybindings.json`, else `~/.claude/keybindings.json`). `mctl setup`
 * writes them there; the person may have moved any of them. A file that is missing or unreadable
 * reads as nothing bound, which the cheat sheet says and names `mctl setup` for.
 *
 * Every function handed `$` is declared at the top of the module: the engine follows `$` through the
 * source statically.
 */
export async function readBoundChords($: EngineInterface): Promise<Map<string, string>> {
  const [configDir, home] = await Promise.all([$.env.get("CLAUDE_CONFIG_DIR"), $.env.get("HOME")]);
  const dir = configDir?.trim() || (home ? `${home}/.claude` : null);
  if (!dir) return new Map();
  try {
    return boundChords(JSON.parse(await $.fs.read(`${dir}/keybindings.json`)));
  } catch {
    return new Map();
  }
}
