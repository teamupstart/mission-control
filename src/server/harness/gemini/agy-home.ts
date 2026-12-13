import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { syncOverlaySkillsFolder } from "../../skills/overlay-skills.ts";
import { agyGeminiDir } from "./transcript.ts";

// A launch's private `--gemini-dir`: the one way to start an agy session WITHOUT the operator's
// own MCP servers, and the way a session's own skill folder reaches agy.
//
// Measured on agy 1.5.28 (spike answers 18 and 20): agy loads the servers in
// `<gemini dir>/config/mcp_config.json` into EVERY ACP session, beside the ones `session/new`
// passes, and neither `--include-default-customizations=false` nor `--process-per-session` keeps
// them out. Under `--gemini-dir X` they come from `X/config/mcp_config.json` instead, and agy still
// signs in (its login is in the keychain). But `--gemini-dir` also moves agy's settings, its
// conversations and transcripts (`X/antigravity-cli/`) and its user skills (`X/skills`).
//
// So the private dir is the operator's `~/.gemini` with exactly what this launch must change
// replaced, and everything else LINKED back - the same shape the Gemini CLI home overlay had:
//
//  - `config` is a real folder linking each of the operator's entries except `mcp_config.json`,
//    when the launch is a Resident whose pinned set must be the only servers it sees;
//  - `skills` is a real folder linking each of the operator's skills plus this session's own
//    `mission-<id>` copies (`skills/overlay-skills.ts`), when the launch carries a session skill
//    folder;
//  - `antigravity-cli` is linked, so the conversation, its transcript and agy's MCP schema cache
//    land in the operator's own store, where `geminiTranscript` reads them and where any later
//    launch - with or without a private dir - resumes them.
//
// Mission Control writes nothing in the operator's `~/.gemini` here (decision D4): only links in
// a folder of its own, inside the launch's disposable state home.

/** The private dir's folder inside a launch's state home. */
export const AGY_GEMINI_DIR = "agy-gemini-dir";

/** agy's file of user MCP servers, inside `config` (spike answer 18). */
export const AGY_MCP_CONFIG_FILE = "mcp_config.json";

/** The operator's agy MCP config: `~/.gemini/config/mcp_config.json`. Read-only here. */
export function agyMcpConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(agyGeminiDir(env), "config", AGY_MCP_CONFIG_FILE);
}

/** Point `path` at `target`, replacing a stale link or file. A real folder is left to the caller. */
function link(target: string, path: string): void {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() && readlinkSync(path) === target) return;
    if (stat.isDirectory() && !stat.isSymbolicLink()) rmSync(path, { recursive: true, force: true });
    else rmSync(path, { force: true });
  } catch {
    // Absent: link it below.
  }
  symlinkSync(target, path);
}

/** Make `folder` a real folder (replacing a link an earlier launch left there). */
function realFolder(folder: string): void {
  try {
    if (lstatSync(folder).isSymbolicLink()) rmSync(folder, { force: true });
  } catch {
    // Absent.
  }
  mkdirSync(folder, { recursive: true, mode: 0o700 });
}

/**
 * Build the private dir in `stateHome` and return its path, for `--gemini-dir`. Throws when it
 * cannot be written, or when agy has never run on this machine: without the operator's
 * `antigravity-cli` store to link, the conversation would be born inside a folder that is
 * deleted with the launch, and could never be resumed.
 */
export function prepareAgyGeminiDir(input: {
  stateHome: string;
  /** A Resident's pinned set: the operator's `mcp_config.json` is left out. */
  isolateMcp: boolean;
  /** This session's skill folder (Gemini's layout root), or null for the operator's skills alone. */
  sessionSkills: string | null;
  baseEnv?: NodeJS.ProcessEnv;
}): string {
  const operatorDir = agyGeminiDir(input.baseEnv);
  if (!existsSync(join(operatorDir, "antigravity-cli"))) {
    throw new Error(`agy has not run on this machine yet (${join(operatorDir, "antigravity-cli")} is missing). Sign in to Antigravity with \`agy acp --login\` in a terminal, then try again`);
  }
  const dir = join(input.stateHome, AGY_GEMINI_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(operatorDir)) {
    if (entry === "skills" || entry === "config") continue;
    link(join(operatorDir, entry), join(dir, entry));
  }
  const operatorConfig = join(operatorDir, "config");
  if (input.isolateMcp) {
    const config = join(dir, "config");
    realFolder(config);
    const wanted = new Set<string>();
    if (existsSync(operatorConfig)) {
      for (const entry of readdirSync(operatorConfig)) {
        if (entry === AGY_MCP_CONFIG_FILE) continue;
        wanted.add(entry);
        link(join(operatorConfig, entry), join(config, entry));
      }
    }
    // A link an earlier launch left for an entry the operator has since removed, and above all a
    // link to the operator's MCP config, never survive into an isolated launch.
    for (const entry of readdirSync(config)) {
      if (wanted.has(entry)) continue;
      const path = join(config, entry);
      if (entry === AGY_MCP_CONFIG_FILE || lstatSync(path).isSymbolicLink()) rmSync(path, { recursive: true, force: true });
    }
  } else if (existsSync(operatorConfig)) {
    link(operatorConfig, join(dir, "config"));
  } else {
    rmSync(join(dir, "config"), { recursive: true, force: true });
  }
  const operatorSkills = join(operatorDir, "skills");
  if (input.sessionSkills) {
    syncOverlaySkillsFolder(join(dir, "skills"), operatorSkills, input.sessionSkills);
  } else {
    // Linked even when absent: enabling a skill later creates the operator's folder.
    link(operatorSkills, join(dir, "skills"));
  }
  return dir;
}

/**
 * A skills change for a running session launched from `stateHome`: bring its private dir's
 * `skills` in line with the operator's folder and `sessionSkills`. False when that launch built
 * no such folder. agy reads skills at session start, so the change reaches the session at its
 * next launch or resume.
 */
export function refreshAgySessionSkills(
  stateHome: string,
  sessionSkills: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): boolean {
  const folder = join(stateHome, AGY_GEMINI_DIR, "skills");
  try {
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  syncOverlaySkillsFolder(folder, join(agyGeminiDir(baseEnv), "skills"), sessionSkills);
  return true;
}
