import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import { applyEdits, modify, parse as parseJson } from "jsonc-parser";
import { publishIntegrationText } from "../../../main/migration-integration-file.ts";
import { savedAgentVariable } from "../../agent-environment.ts";
import { claudeUserConfigPath } from "../../residents/mcp-catalog.ts";

// One trust record in Claude Code's user config, for the folder that holds every session skill
// bundle, so a terminal session started with `--add-dir <bundle>/claude` loads its skills
// without stopping on "Adding a new directory ... one you trust?".
//
// Measured against Claude Code 2.1.341: that question is asked for every `--add-dir` folder the
// session has not worked in, its answer lasts for the one session, and it is NOT asked when an
// ancestor of the folder is a trusted project (`projects[<path>].hasTrustDialogAccepted`, the
// record Claude writes when a person accepts its own folder-trust dialog). The operator approved
// recording it for `<state>/session-skills`, which holds only Mission Control's copies of its own
// catalog skills - the same skills it already links into `~/.claude/skills`.
//
// Never answers a dialog: it writes the record before the agent starts, or writes nothing.

let trusted: string | null = null;

/** Where the record goes, honouring `CLAUDE_CONFIG_DIR` as Claude Code does. */
export function claudeConfigPath(): string {
  return claudeUserConfigPath();
}

/**
 * The config a terminal Claude that Mission Control is about to launch will read. When
 * `CLAUDE_CONFIG_DIR` is a saved agent environment name, the launch hands the agent the value
 * that selection resolves to, which can come from the login shell rather than the daemon, so
 * the record must go there. A value that cannot be read is a problem, never a guess: trust
 * written to the wrong file would leave the launch stopped on Claude's question.
 */
export async function claudeLaunchConfigPath(
  saved: (name: string) => ReturnType<typeof savedAgentVariable> = savedAgentVariable,
): Promise<{ configPath: string } | { problem: string }> {
  const named = await saved("CLAUDE_CONFIG_DIR");
  if (!named.saved) return { configPath: claudeConfigPath() };
  if (named.unread) {
    return { problem: "CLAUDE_CONFIG_DIR is a saved agent environment name and the login shell could not be read, so the launched Claude's config is unknown" };
  }
  return { configPath: claudeUserConfigPath({ ...process.env, CLAUDE_CONFIG_DIR: named.value ?? "" }) };
}

function insideTemp(path: string): boolean {
  const temp = (() => {
    try { return realpathSync(tmpdir()); } catch { return resolve(tmpdir()); }
  })();
  const target = (() => {
    try { return realpathSync(path); } catch { return resolve(path); }
  })();
  return target === temp || target.startsWith(`${temp}${sep}`) || resolve(path).startsWith(`${resolve(tmpdir())}${sep}`);
}

/**
 * Record `root` as a trusted Claude project, once per process and only when it is not already.
 * Returns a problem to log, or null. A missing config file is left alone: Claude Code has never
 * run for this account, and its first run asks its own questions anyway.
 */
export function trustClaudeSessionSkillsRoot(root: string, configPath = claudeConfigPath()): string | null {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const key = realpathSync(root);
  if (trusted === `${configPath}\0${key}`) return null;
  // The suite must never edit the operator's real Claude config; a fixture names its own.
  if (process.env.NODE_TEST_CONTEXT && !insideTemp(configPath)) {
    return `refusing to record Claude folder trust in ${configPath} under the test runner`;
  }
  if (!existsSync(configPath)) return `${configPath} does not exist yet, so ${key} was not recorded as trusted`;
  try {
    const original = readFileSync(configPath, "utf8");
    const parsed = parseJson(original) as { projects?: Record<string, { hasTrustDialogAccepted?: unknown }> } | undefined;
    if (parsed?.projects?.[key]?.hasTrustDialogAccepted !== true) {
      const edits = modify(original, ["projects", key, "hasTrustDialogAccepted"], true, {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
      });
      publishIntegrationText(configPath, randomBytes(32).toString("hex"), original, applyEdits(original, edits));
    }
    trusted = `${configPath}\0${key}`;
    return null;
  } catch (err) {
    return `couldn't record ${key} as a trusted Claude folder in ${configPath}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** For tests: forget the once-per-process memo. */
export function resetClaudeSessionSkillsTrust(): void {
  trusted = null;
}
