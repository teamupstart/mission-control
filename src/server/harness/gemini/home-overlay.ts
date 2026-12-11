import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { syncOverlaySkillsFolder } from "../../skills/overlay-skills.ts";
import { geminiCliHome } from "./settings-path.ts";

// A launch's private `GEMINI_CLI_HOME`: the channel that carries the operator's standing
// instructions to a dispatched Gemini CLI out of band, beside every `GEMINI.md` it already loads,
// and, for a terminal launch, the channel that carries Mission's MCP server to that launch alone.
//
// Gemini CLI 0.72.1 has no ACP field for system text: `session/new` takes `cwd` and `mcpServers`
// only. `GEMINI_SYSTEM_MD` replaces the base prompt with a file, which would freeze a prompt that
// Gemini computes per approval mode and model. What Gemini does read from the home is its global
// memory file, `<GEMINI_CLI_HOME>/.gemini/GEMINI.md`, into the system instruction of every
// request. So the overlay is the operator's `.gemini` with one file changed: every entry is
// linked back to the operator's own (credentials, chats, skills, extensions, trusted folders,
// settings), and the global memory file is the operator's text followed by the standing block.
//
// Measured against `@google/gemini-cli@0.72.1` with the model endpoint pointed at a loopback stub
// (`GOOGLE_GEMINI_BASE_URL`), so no request left the machine: under an overlay the request
// carried the repository's `GEMINI.md`, the operator's global memory and the standing block, and
// the chat was written under the operator's own `~/.gemini/tmp`, where the transcript reader and
// the usage poller look for it. A repository's `GEMINI.md` is read from the workspace, never
// from the home, so the overlay cannot change or hide one.
//
// A terminal launch has no `session/new` to pass servers in, and a launch-scoped system defaults
// file is skipped unless root owns its directory. So for a terminal launch the overlay's
// `settings.json` is a COPY of the operator's with Mission's server written under its name,
// replacing a same-name machine registration for this launch only. Measured on 0.72.1 with
// `scripts/probe-gemini-harness.ts --phase3` (`terminal.launchOverlaySettings`): the server
// starts under `--skip-trust` and receives the explicit environment it is declared with.
//
// A Resident with a pinned MCP set (`HARNESS_CAPABILITIES.gemini.mcpSelection`) gets an overlay
// whose `settings.json` copy has NO MCP configuration (`mcpServers` and `mcp` removed) and no
// `extensions` link, since an extension can declare servers. Its pinned set then arrives in ACP
// `session/new` alone, `--allowed-mcp-server-names` keeps any other layer's servers from
// starting, and `resident-mcp.ts` refuses a launch where another layer declares an allowed name.
// The same copy carries the native compaction backstop, `model.compressionThreshold`.
//
// What does not flow back: a file Gemini replaces by renaming a new one over it (its project
// registry, its own settings edits) lands in the overlay and is discarded with it. Chats are
// found by their `.project_root` marker, not by that registry, so none goes missing.
//
// A launch that carries a session skill folder (`session-scoped-skills`, `SessionSkillsSpec`
// `home-overlay`) gets a REAL `.gemini/skills` in place of the link to the operator's: Gemini
// 0.72.1 reads `SKILL.md` and `*/SKILL.md` under each skills root and nothing deeper, so the
// session's copies can only reach it as entries of a root it already reads. That folder holds a
// link to each of the operator's own entries and one to each of the folder's `mission-<id>`
// copies (`skills/overlay-skills.ts`), and a skills change refreshes it for a running terminal
// session before `/skills reload` is typed. Something the operator adds to `~/.gemini/skills` by
// hand appears at the next skills change or launch; a skill Gemini installs while the session
// runs lands in the overlay and is discarded with it. `.agents` stays linked to the operator's.

/** The overlay's directory inside a launch's disposable state home. */
export const GEMINI_HOME_OVERLAY_DIR = "gemini-home";

/** Gemini CLI's global memory file name when the settings name none. */
const DEFAULT_CONTEXT_FILE = "GEMINI.md";

/** The operator's Gemini CLI home, by the one rule in `settings-path.ts`. */
export function operatorGeminiHome(env: NodeJS.ProcessEnv = process.env): string {
  return geminiCliHome(env);
}

/** The first `context.fileName` the operator's settings name, which is the global memory file. */
function globalContextFile(settingsPath: string): string {
  let text: string;
  try {
    text = readFileSync(settingsPath, "utf8");
  } catch {
    return DEFAULT_CONTEXT_FILE;
  }
  const value: unknown = parseJsonc(text, [], { allowTrailingComma: true });
  const context = value && typeof value === "object" && !Array.isArray(value)
    ? (value as { context?: unknown }).context
    : undefined;
  const fileName = context && typeof context === "object" ? (context as { fileName?: unknown }).fileName : undefined;
  const first = Array.isArray(fileName) ? fileName[0] : fileName;
  // A bare file name only: anything else is not a name Gemini reads from the home directory.
  return typeof first === "string" && first.length > 0 && !/[/\\]/.test(first) ? first : DEFAULT_CONTEXT_FILE;
}

/**
 * Point `path` at the operator's `target`. A state home outlives one launch (a resume reuses
 * it), and the previous launch may have generated this file instead, so a stale generated file
 * or a link elsewhere is replaced. A link already pointing at the target is kept.
 */
function link(target: string, path: string): void {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() && readlinkSync(path) === target) return;
    if (stat.isDirectory() && !stat.isSymbolicLink()) return;
    rmSync(path, { force: true });
  } catch {
    // Absent: link it below.
  }
  symlinkSync(target, path);
}

/**
 * Write a generated file in place of whatever is there. Never THROUGH it: a previous launch from
 * the same state home may have left a link to the operator's own file at this path, and writing
 * through that link would overwrite the operator's configuration.
 */
function writeGenerated(path: string, content: string): void {
  rmSync(path, { force: true });
  writeFileSync(path, content, { mode: 0o600, flag: "wx" });
}

/** An MCP server as Gemini CLI's `settings.json` declares one. */
export interface GeminiSettingsMcpServer {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** The operator's settings as an object, or an error naming why it cannot be copied. */
function readOperatorSettings(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    // Only an absent file is no settings. One that exists but cannot be read is the operator's
    // configuration all the same, and a launch without it would run on settings nobody chose.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Gemini CLI's settings at ${path} could not be read: ${(error as Error).message}`, { cause: error });
  }
  const errors: ParseError[] = [];
  const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Gemini CLI's settings at ${path} could not be read as JSON`);
  }
  return value as Record<string, unknown>;
}

/**
 * Build the overlay in `stateHome` and return the environment that points Gemini CLI at it.
 *
 * `standingInstructions` is the composed block, appended after the operator's own global memory
 * with a blank line between; empty leaves the operator's memory file linked as it is.
 * `mcpServers` are written into a copy of the operator's settings under their names; omitted,
 * the settings stay linked. Throws when the overlay cannot be written.
 */
export function prepareGeminiHomeOverlay(input: {
  stateHome: string;
  standingInstructions?: string;
  mcpServers?: Record<string, GeminiSettingsMcpServer>;
  /** A pinned Resident: the copy declares no MCP server of the operator's and links no extension. */
  isolateMcp?: boolean;
  /** Gemini CLI's own compression point, as a fraction of the model's window. */
  compressionThreshold?: number | null;
  /**
   * This session's skill folder (`skills/session-bundle.ts`, Gemini's layout root), whose
   * `mission-<id>` copies join the operator's entries in a real `.gemini/skills`. Absent or null
   * links the operator's folder whole, as before.
   */
  sessionSkills?: string | null;
  baseEnv?: NodeJS.ProcessEnv;
}): { home: string; env: { GEMINI_CLI_HOME: string } } {
  const operatorHome = operatorGeminiHome(input.baseEnv);
  const operatorDir = join(operatorHome, ".gemini");
  // The chat store must be the operator's own, so the transcript reader and the usage poller
  // find this session's chat where they find every other one. Created here when Gemini has
  // never run on this machine, so it is linked rather than born inside the overlay.
  mkdirSync(join(operatorDir, "tmp"), { recursive: true });
  const home = join(input.stateHome, GEMINI_HOME_OVERLAY_DIR);
  const dir = join(home, ".gemini");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const settingsPath = join(operatorDir, "settings.json");
  const contextFile = globalContextFile(settingsPath);
  const standing = input.standingInstructions?.trim() ?? "";
  const servers = input.mcpServers && Object.keys(input.mcpServers).length > 0 ? input.mcpServers : null;
  const isolate = input.isolateMcp === true;
  const threshold = input.compressionThreshold ?? null;
  if (threshold !== null && !(threshold > 0 && threshold < 1)) throw new Error("Gemini CLI's compression threshold must be between 0 and 1");
  // Read before anything is written, so an unreadable settings file refuses a clean overlay.
  const settings = servers || isolate || threshold !== null ? readOperatorSettings(settingsPath) : null;
  for (const entry of readdirSync(operatorDir)) {
    if (standing && entry === contextFile) continue;
    if (settings && entry === "settings.json") continue;
    if (isolate && entry === "extensions") continue;
    if (entry === "skills") continue;
    link(join(operatorDir, entry), join(dir, entry));
  }
  // What an earlier launch from this state home left that this one must not carry: its
  // generated files where the operator has none now, and the extensions an isolated launch drops.
  if (isolate) rmSync(join(dir, "extensions"), { force: true, recursive: true });
  if (!standing && !existsSync(join(operatorDir, contextFile))) rmSync(join(dir, contextFile), { force: true });
  if (!settings && !existsSync(settingsPath)) rmSync(join(dir, "settings.json"), { force: true });
  // Both skill directories Gemini reads, linked even when absent at launch: enabling skills later
  // creates them in the operator's home, and `/skills reload` must find them through this one.
  // Gemini also reads `<home>/.agents/skills`, the directory Codex shares. With a session skill
  // folder, `.gemini/skills` is instead a real folder mirroring the operator's, plus its copies.
  if (input.sessionSkills) {
    syncOverlaySkillsFolder(join(dir, "skills"), join(operatorDir, "skills"), input.sessionSkills);
  } else {
    // An earlier launch from this state home may have made the real folder: it is the overlay's
    // own, holding links, and this launch carries no copies for it to show.
    try {
      const stat = lstatSync(join(dir, "skills"));
      if (stat.isDirectory() && !stat.isSymbolicLink()) rmSync(join(dir, "skills"), { recursive: true, force: true });
    } catch {
      // Absent: linked below.
    }
    link(join(operatorDir, "skills"), join(dir, "skills"));
  }
  link(join(operatorHome, ".agents"), join(home, ".agents"));
  if (standing) {
    const operatorMemory = existsSync(join(operatorDir, contextFile))
      ? readFileSync(join(operatorDir, contextFile), "utf8").trimEnd()
      : "";
    const memory = [operatorMemory, standing].filter((part) => part.length > 0).join("\n\n");
    writeGenerated(join(dir, contextFile), `${memory}\n`);
  }
  if (settings) {
    const copy: Record<string, unknown> = { ...settings };
    if (isolate) {
      delete copy.mcpServers;
      delete copy.mcp;
    }
    if (servers) {
      const existing = copy.mcpServers && typeof copy.mcpServers === "object" && !Array.isArray(copy.mcpServers)
        ? (copy.mcpServers as Record<string, unknown>)
        : {};
      copy.mcpServers = { ...existing, ...servers };
    }
    if (threshold !== null) {
      const model = copy.model && typeof copy.model === "object" && !Array.isArray(copy.model) ? copy.model as Record<string, unknown> : {};
      copy.model = { ...model, compressionThreshold: threshold };
    }
    // A server's environment can carry the loopback credential's path: owner-only, like the
    // rest of the launch's state home.
    writeGenerated(join(dir, "settings.json"), `${JSON.stringify(copy, null, 2)}\n`);
  }
  return { home, env: { GEMINI_CLI_HOME: home } };
}

/**
 * A skills change for a running terminal session launched from `stateHome`: bring its overlay's
 * `.gemini/skills` in line with the operator's folder and `sessionSkills`, so the `/skills
 * reload` the reload loop types next finds both. False when that launch built no such folder.
 */
export function refreshGeminiOverlaySkills(
  stateHome: string,
  sessionSkills: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): boolean {
  const folder = join(stateHome, GEMINI_HOME_OVERLAY_DIR, ".gemini", "skills");
  try {
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  syncOverlaySkillsFolder(folder, join(operatorGeminiHome(baseEnv), ".gemini", "skills"), sessionSkills);
  return true;
}
