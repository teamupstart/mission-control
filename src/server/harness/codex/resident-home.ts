import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { MissionMcpDescriptor } from "../../mission-mcp.ts";
import type { ResidentMcpEntry } from "../types.ts";

// A resident run's private `CODEX_HOME`: the measured Codex control that starts exactly the
// run's MCP snapshot (`HARNESS_CAPABILITIES.codex.mcpSelection`).
//
// The overlay links every entry of the operator's Codex home back to it - authentication, the
// session files Mission Control reads, instructions, rules, state - except `config.toml`, which
// it generates on every start: the operator's configuration with every MCP server statement
// removed, then the snapshot's servers. The native MCP table is never copied, rendered or
// logged, and the generated file holds no secret: secret-bearing servers are launcher entries.
//
// The SDK bounds project discovery to the resident workspace with project_root_markers=[],
// so the operator's home cannot merge back in from an ancestor. An overlay alone is not an
// exact set: Codex still merges the workspace's `.codex/config.toml` and any system or managed
// configuration, so every start is verified against `config/read`'s layers before a thread
// loads a server (`codexResidentMcpVerdict`).

/** The operator's Codex home, as the daemon sees it. */
export function operatorCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || join(homedir(), ".codex");
}

// ---- removing MCP statements from TOML without re-serializing it ----

class TomlScanError extends Error {}

/** The decoded segments of a TOML key starting at `i`, and where the key ends. */
function readKey(text: string, start: number, stop: (ch: string) => boolean): { path: string[]; end: number } {
  const path: string[] = [];
  let i = start;
  const skipSpace = (): void => {
    while (text[i] === " " || text[i] === "\t") i++;
  };
  skipSpace();
  for (;;) {
    const ch = text[i];
    if (ch === '"') {
      let out = "";
      i++;
      while (text[i] !== '"') {
        if (i >= text.length || text[i] === "\n") throw new TomlScanError("unterminated key");
        if (text[i] === "\\") {
          const esc = text[i + 1];
          const map: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
          if (esc && esc in map) {
            out += map[esc];
            i += 2;
          } else if (esc === "u" || esc === "U") {
            const length = esc === "u" ? 4 : 8;
            out += String.fromCodePoint(Number.parseInt(text.slice(i + 2, i + 2 + length), 16));
            i += 2 + length;
          } else throw new TomlScanError("bad escape in key");
        } else out += text[i++];
      }
      i++;
      path.push(out);
    } else if (ch === "'") {
      const close = text.indexOf("'", i + 1);
      if (close < 0) throw new TomlScanError("unterminated key");
      path.push(text.slice(i + 1, close));
      i = close + 1;
    } else {
      const begin = i;
      while (i < text.length && /[A-Za-z0-9_-]/.test(text[i]!)) i++;
      if (i === begin) throw new TomlScanError("empty key");
      path.push(text.slice(begin, i));
    }
    skipSpace();
    if (text[i] === ".") {
      i++;
      skipSpace();
      continue;
    }
    if (!stop(text[i] ?? "")) throw new TomlScanError("unexpected character after key");
    return { path, end: i };
  }
}

/** Skip one TOML value starting at `i`; returns the index just after it. */
function skipValue(text: string, start: number): number {
  let i = start;
  const ch = text[i];
  if (text.startsWith('"""', i) || text.startsWith("'''", i)) {
    const quote = text.slice(i, i + 3);
    i += 3;
    for (;;) {
      if (i >= text.length) throw new TomlScanError("unterminated string");
      if (quote === '"""' && text[i] === "\\") {
        i += 2;
        continue;
      }
      if (text.startsWith(quote, i)) {
        i += 3;
        // Up to two more quote characters belong to the string's content.
        for (let extra = 0; extra < 2 && text[i] === quote[0]; extra++) i++;
        return i;
      }
      i++;
    }
  }
  if (ch === '"') {
    i++;
    while (text[i] !== '"') {
      if (i >= text.length || text[i] === "\n") throw new TomlScanError("unterminated string");
      i += text[i] === "\\" ? 2 : 1;
    }
    return i + 1;
  }
  if (ch === "'") {
    const close = text.indexOf("'", i + 1);
    if (close < 0 || text.slice(i, close).includes("\n")) throw new TomlScanError("unterminated string");
    return close + 1;
  }
  if (ch === "[" || ch === "{") {
    const closer = ch === "[" ? "]" : "}";
    i++;
    for (;;) {
      while (i < text.length && /[\s,]/.test(text[i]!)) i++;
      if (text[i] === "#") {
        while (i < text.length && text[i] !== "\n") i++;
        continue;
      }
      if (text[i] === closer) return i + 1;
      if (i >= text.length) throw new TomlScanError("unterminated array or table");
      if (closer === "}") {
        const key = readKey(text, i, (c) => c === "=");
        i = key.end + 1;
        while (text[i] === " " || text[i] === "\t") i++;
      }
      i = skipValue(text, i);
    }
  }
  // A bare scalar: number, boolean or date-time, up to a delimiter.
  while (i < text.length && !/[,\]}\n#]/.test(text[i]!)) i++;
  return i;
}

const isMcp = (path: readonly string[]): boolean => path[0] === "mcp_servers";

/**
 * The same TOML with every statement that defines an MCP server removed: a `[mcp_servers...]`
 * table and everything under it, a root `mcp_servers = {...}` or `mcp_servers.x.y = ...` key,
 * and the same under `[mcp_servers]`. Every other byte is kept as written, so number types,
 * dates and comments survive exactly - nothing is re-serialized.
 *
 * Throws on TOML this scanner cannot follow; the launch then fails rather than guessing. What
 * it produces is checked by Codex itself before any server loads (`codexResidentMcpVerdict`).
 */
export function stripMcpServers(text: string, onKey?: (path: readonly string[]) => void): string {
  let out = "";
  let i = 0;
  let table: string[] = [];
  while (i < text.length) {
    const lineStart = i;
    while (text[i] === " " || text[i] === "\t" || text[i] === "\r") i++;
    const ch = text[i];
    if (ch === "\n" || ch === undefined) {
      out += text.slice(lineStart, i + 1);
      i++;
      continue;
    }
    if (ch === "#") {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end + 1;
      if (!isMcp(table)) out += text.slice(lineStart, stop);
      i = stop;
      continue;
    }
    let end: number;
    let drop: boolean;
    if (ch === "[") {
      const array = text[i + 1] === "[";
      const key = readKey(text, i + (array ? 2 : 1), (c) => c === "]");
      end = key.end + (array ? 2 : 1);
      if (array && text[key.end + 1] !== "]") throw new TomlScanError("unterminated table header");
      table = key.path;
      drop = isMcp(table);
    } else {
      const key = readKey(text, i, (c) => c === "=");
      let at = key.end + 1;
      while (text[at] === " " || text[at] === "\t") at++;
      end = skipValue(text, at);
      const path = [...table, ...key.path];
      onKey?.(path);
      drop = isMcp(path);
    }
    // The rest of the line: whitespace and an optional comment.
    while (text[end] === " " || text[end] === "\t" || text[end] === "\r") end++;
    if (text[end] === "#") while (end < text.length && text[end] !== "\n") end++;
    if (end < text.length && text[end] !== "\n") throw new TomlScanError("unexpected text after a statement");
    const stop = end < text.length ? end + 1 : end;
    if (!drop) out += text.slice(lineStart, stop);
    i = stop;
  }
  return out;
}

// ---- serializing the snapshot's servers ----

/** A TOML basic string. JSON's escapes are TOML's for every string a server definition holds. */
function str(value: string): string {
  return JSON.stringify(value);
}

function num(value: number): string {
  if (!Number.isFinite(value)) throw new Error("a timeout must be finite");
  return String(value);
}

function inlineTable(values: Record<string, string>): string {
  return `{ ${Object.entries(values).map(([key, value]) => `${str(key)} = ${str(value)}`).join(", ")} }`;
}

/**
 * The snapshot's servers as TOML tables, each under a QUOTED key, so `foo.bar` stays one server.
 * Never string interpolation of a name into a dotted path.
 */
export function residentMcpToml(entries: readonly ResidentMcpEntry[], disabled: readonly string[] = []): string {
  const blocks = entries.map((entry) => [`[mcp_servers.${str(entry.name)}]`, ...residentMcpFields(entry)].join("\n"));
  // A server another configuration layer defines, switched off from this layer. Codex merges
  // layers field by field, so this holds unless that layer sets `enabled` itself, which the
  // verification after it refuses.
  for (const name of disabled) blocks.push(`[mcp_servers.${str(name)}]\nenabled = false`);
  return blocks.length > 0 ? `${blocks.join("\n\n")}\n` : "";
}

function residentMcpFields(entry: ResidentMcpEntry): string[] {
  const fields: string[] = [];
  if (entry.shape === "http") {
    fields.push(`url = ${str(entry.url)}`);
    if (Object.keys(entry.headers).length > 0) fields.push(`http_headers = ${inlineTable(entry.headers)}`);
  } else {
    fields.push(`command = ${str(entry.command)}`);
    fields.push(`args = [${entry.args.map(str).join(", ")}]`);
    fields.push(`env = ${inlineTable(entry.env)}`);
  }
  const codex = entry.options.codex;
  if (codex?.startupTimeoutSec !== undefined) fields.push(`startup_timeout_sec = ${num(codex.startupTimeoutSec)}`);
  if (codex?.toolTimeoutSec !== undefined) fields.push(`tool_timeout_sec = ${num(codex.toolTimeoutSec)}`);
  if (codex?.enabledTools) fields.push(`enabled_tools = [${codex.enabledTools.map(str).join(", ")}]`);
  if (codex?.disabledTools) fields.push(`disabled_tools = [${codex.disabledTools.map(str).join(", ")}]`);
  return fields;
}

/** Codex merges this table into the native configuration. Quoted keys preserve dotted names. */
export function codexNativeResidentMcpArgs(entries: readonly ResidentMcpEntry[], mission: MissionMcpDescriptor | null): string[] {
  // A table override replaces earlier dotted flags in the same CLI layer. Render every
  // launch-owned server together so the native Setup entry cannot supply Mission's argv.
  const managed: ResidentMcpEntry[] = mission
    ? [{ ...mission, name: mission.serverName, shape: "stdio", options: {} }, ...entries]
    : [...entries];
  if (managed.length === 0) return [];
  const servers = managed.map((entry) => `${str(entry.name)} = { ${residentMcpFields(entry).join(", ")}, required = true }`);
  return ["-c", `mcp_servers={ ${servers.join(", ")} }`];
}

// ---- the overlay directory ----

/** Entries of the operator's home the overlay never links: it generates its own. */
const GENERATED = new Set(["config.toml"]);

function writePrivate(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * The operator's configuration, stripped of MCP servers, then the run's.
 *
 * Codex keeps its databases in `CODEX_HOME` unless `sqlite_home` says otherwise, and a database
 * it cannot find through a link it creates in the overlay - where it would be lost with the run
 * and split from every other session's state. So the overlay points `sqlite_home` at the
 * operator's home whenever the operator has not chosen one.
 */
export function residentCodexConfig(
  operatorConfig: string | null,
  entries: readonly ResidentMcpEntry[],
  disabled: readonly string[],
  operatorHome: string,
): string {
  let sqliteHome = false;
  const stripped = operatorConfig === null
    ? ""
    : stripMcpServers(operatorConfig, (path) => {
        if (path.length === 1 && path[0] === "sqlite_home") sqliteHome = true;
      });
  const base = sqliteHome ? stripped : `sqlite_home = ${str(operatorHome)}\n${stripped}`;
  const servers = residentMcpToml(entries, disabled);
  if (!servers) return base;
  return `${base}${base && !base.endsWith("\n") ? "\n" : ""}\n# Mission Control resident MCP servers.\n${servers}`;
}

/**
 * What a `CODEX_HOME` overlay owns itself instead of linking back to the operator's home.
 *
 * - `resident`: its `config.toml`, generated per start with the run's MCP snapshot.
 * - `session-skills`: its `skills` folder, a real folder holding links to each of the
 *   operator's own skills beside the session's copies. Everything else is linked unchanged,
 *   `config.toml` and `auth.json` included.
 */
export type CodexHomeOverlayMode = "resident" | "session-skills";

const OWNED: Record<CodexHomeOverlayMode, ReadonlySet<string>> = {
  resident: GENERATED,
  "session-skills": new Set(["skills"]),
};

/** Point `link` at `target`, replacing whatever stands there unless it already does. */
function relink(link: string, target: string): void {
  let current: string | null = null;
  try {
    current = lstatSync(link).isSymbolicLink() ? readlinkSync(link) : "";
  } catch {
    current = null;
  }
  if (current === target) return;
  // A real file Codex created in the overlay before the operator's home had it: keep the
  // operator's copy, which is the one every other session reads.
  if (current !== null) rmSync(link, { recursive: true, force: true });
  symlinkSync(target, link);
}

/** Remove the links in `dir` that `keep` does not name. Never a real file or folder. */
function unlinkOthers(dir: string, keep: (name: string) => boolean): void {
  for (const name of readdirSync(dir)) {
    if (keep(name)) continue;
    const link = join(dir, name);
    if (lstatSync(link).isSymbolicLink()) unlinkSync(link);
  }
}

/**
 * The shared half of every Codex home overlay: link each entry of the operator's home into
 * `overlay`, except the ones `mode` owns (`OWNED`), and drop links to entries that have gone.
 * Writes only inside `overlay`. Idempotent, so a refresh links what appeared since.
 */
export function linkCodexHomeOverlay(overlay: string, operator: string, mode: CodexHomeOverlayMode): void {
  const owned = OWNED[mode];
  mkdirSync(overlay, { recursive: true, mode: 0o700 });
  const wanted = new Set<string>();
  for (const name of readdirSync(operator)) {
    if (owned.has(name)) continue;
    wanted.add(name);
    relink(join(overlay, name), join(operator, name));
  }
  unlinkOthers(overlay, (name) => owned.has(name) || wanted.has(name));
}

/**
 * The `session-skills` overlay's own `skills` folder: a link to each of the operator's skills,
 * `.system` included, beside the copies the session skill bundle keeps there. Only a name the
 * bundle holds a copy under (a real folder here, never a link) is left unlinked, so an operator
 * skill named like one of ours (`mission-` or `fleet-`) with no copy still loads, as it would
 * without the overlay.
 */
export function linkCodexSessionSkills(skillsDir: string, operator: string): void {
  try {
    if (lstatSync(skillsDir).isSymbolicLink()) unlinkSync(skillsDir);
  } catch {
    // Absent: made below.
  }
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  const source = join(operator, "skills");
  let names: string[] = [];
  try {
    if (statSync(source).isDirectory()) names = readdirSync(source);
  } catch {
    // The operator has no skills of their own.
  }
  const copies = new Set(readdirSync(skillsDir).filter((name) => !lstatSync(join(skillsDir, name)).isSymbolicLink()));
  const wanted = new Set(names.filter((name) => !copies.has(name)));
  for (const name of wanted) relink(join(skillsDir, name), join(source, name));
  unlinkOthers(skillsDir, (name) => wanted.has(name));
}

/**
 * Build or refresh the overlay at `overlay` and write its `config.toml`. Called on every start,
 * so a native entry added since the last one is linked and the configuration is regenerated
 * from the operator's file as it is now - never its MCP table, which is the snapshot's alone.
 */
export function prepareResidentCodexHome(input: {
  overlay: string;
  entries: readonly ResidentMcpEntry[];
  disabled?: readonly string[];
  operatorHome?: string;
}): string {
  const operator = input.operatorHome ?? operatorCodexHome();
  mkdirSync(input.overlay, { recursive: true, mode: 0o700 });
  // The rollouts Mission Control reads live in the operator's home; create the directory there
  // first so Codex writes through the link rather than into the overlay.
  mkdirSync(join(operator, "sessions"), { recursive: true });
  linkCodexHomeOverlay(input.overlay, operator, "resident");
  const configPath = join(operator, "config.toml");
  const operatorConfig = existsSync(configPath) ? readFileSync(configPath, "utf8") : null;
  const overlayConfig = join(input.overlay, "config.toml");
  let generated: string;
  try {
    generated = residentCodexConfig(operatorConfig, input.entries, input.disabled ?? [], operator);
  } catch (error) {
    if (!(error instanceof TomlScanError)) throw error;
    throw new Error(`could not read ${configPath} to leave its MCP servers out of the resident's configuration (${error.message})`);
  }
  writePrivate(overlayConfig, generated);
  return overlayConfig;
}

/**
 * Map a rollout path Codex reported through the overlay back to the operator's home, where the
 * linked `sessions` directory really is. The overlay is removed with the run; the rollout is not.
 */
export function operatorRolloutPath(path: string | null | undefined, overlay: string, operatorHome = operatorCodexHome()): string | null | undefined {
  if (!path || !path.startsWith(`${overlay}/`)) return path;
  return join(operatorHome, path.slice(overlay.length + 1));
}

// ---- verifying what Codex will load, before it loads anything ----

export type CodexResidentMcpVerdict =
  | { kind: "exact" }
  /** Servers only another layer defines: switch them off in the overlay and verify again. */
  | { kind: "disable"; names: string[] }
  | { kind: "refuse"; reason: string };

function plain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function layerLabel(name: unknown): string {
  if (!plain(name)) return "a configuration layer";
  const where = typeof name.file === "string" ? name.file : typeof name.dotCodexFolder === "string" ? name.dotCodexFolder : null;
  return where ? `the ${String(name.type)} configuration ${where}` : `the ${String(name.type)} configuration`;
}

/**
 * The first field of a user-layer `mcp_servers.<mission>` table the launch flags cannot make
 * harmless, as its TOML key path, or null when the whole table is safe beside them.
 *
 * Codex merges a server's tables field by field, and the flags supply `command`, `args`, every
 * `env` key the descriptor carries, and `required`. Anything else in the user table survives the
 * merge, so only what Mission Control's own setup writes is tolerated, at the value it writes:
 *
 * - `env.ELECTRON_RUN_AS_NODE = "1"`, which Install Claude integrations writes for the packaged
 *   app's runtime. A packaged daemon's descriptor carries it already; a daemon under real
 *   `node` does not, and node ignores it.
 * - `default_tools_approval_mode = "approve"`, which the Setup trust action writes. It is the
 *   operator's own trust in these tools, not a transport or a launch option.
 *
 * Any other field - a `url`, `enabled`, `cwd`, per-tool overrides, an env key the flags do not
 * replace, or another approval value - would change what starts or how it behaves.
 */
function missionUserFieldConflict(server: unknown, mission: MissionMcpDescriptor): string | null {
  const prefix = `mcp_servers.${mission.serverName}`;
  if (!plain(server)) return prefix;
  for (const [key, value] of Object.entries(server)) {
    if (key === "command" || key === "args") continue;
    if (key === "default_tools_approval_mode" && value === "approve") continue;
    if (key !== "env") return `${prefix}.${key}`;
    if (!plain(value)) return `${prefix}.env`;
    for (const [name, setting] of Object.entries(value)) {
      if (Object.hasOwn(mission.env, name)) continue;
      if (name === "ELECTRON_RUN_AS_NODE" && setting === "1") continue;
      return `${prefix}.env.${name}`;
    }
  }
  return null;
}

/** Validate our registrations and record the active layer versions around native startup. */
export function checkCodexNativeResidentMcp(
  result: unknown,
  customNames: readonly string[],
  mission: MissionMcpDescriptor | null,
): { ok: true; layerVersions: string } | { ok: false; reason: string } {
  if (!plain(result) || !plain(result.config) || !Array.isArray(result.layers)) {
    return { ok: false, reason: "Codex did not report its configuration layers" };
  }
  const custom = new Set(customNames.map((name) => name.toLowerCase()));
  let overrides: Record<string, unknown> = {};
  const activeLayers: Array<[Record<string, unknown>, string]> = [];
  for (const layer of result.layers) {
    if (!plain(layer) || !plain(layer.name)) continue;
    if (typeof layer.disabledReason === "string" && layer.disabledReason.length > 0) continue;
    if (typeof layer.version !== "string" || !layer.version) {
      return { ok: false, reason: "Codex did not report its active configuration layer versions" };
    }
    activeLayers.push([layer.name, layer.version]);
    if (!plain(layer.config) || !plain(layer.config.mcp_servers)) continue;
    if (layer.name.type === "sessionFlags") {
      overrides = layer.config.mcp_servers;
      continue;
    }
    for (const [name, server] of Object.entries(layer.config.mcp_servers)) {
      if (custom.has(name.toLowerCase())) {
        return { ok: false, reason: `${layerLabel(layer.name)} already defines the custom MCP server ${name}; rename one of them` };
      }
      if (name !== mission?.serverName) continue;
      // Setup's user registration can coexist with the launch flags; no other layer's can.
      if (layer.name.type !== "user") {
        return { ok: false, reason: `${layerLabel(layer.name)} also defines Mission Control's own MCP server ${name}; remove it there to launch this resident` };
      }
      const field = missionUserFieldConflict(server, mission);
      if (field) {
        return { ok: false, reason: `${layerLabel(layer.name)} sets ${field}, which a resident launch cannot override for Mission Control's own MCP server; remove it there to launch this resident` };
      }
    }
  }
  const effective = plain(result.config.mcp_servers) ? result.config.mcp_servers : {};
  for (const name of mission ? [...customNames, mission.serverName] : customNames) {
    const server = effective[name];
    const override = overrides[name];
    if (!plain(override) || override.required !== true || !plain(server) || server.enabled === false) {
      return { ok: false, reason: `Codex did not load the launch registration for MCP server ${name}` };
    }
  }
  return { ok: true, layerVersions: JSON.stringify(activeLayers) };
}

/**
 * Decide, from `config/read` with `includeLayers`, whether this start will load exactly the
 * run's servers plus Mission Control's own.
 *
 * - Disabled layers are diagnostic only; Codex excludes them from the effective config.
 * - The overlay's user layer must hold exactly the snapshot (and any switched-off names).
 * - A server only another layer defines (a trusted project, the system or managed
 *   configuration) is switched off from the overlay - `disable` - and verified again.
 * - Another layer that adds a field to a snapshot server, or enables a server the overlay
 *   switched off, refuses the start, naming the layer: its definition would no longer be the
 *   snapshot's, and nothing can remove a field another layer sets.
 * - Mission Control's own server rides the session flags, as on every Codex launch, and only
 *   there: another layer that defines it - to switch it off or add a field - refuses the start.
 */
export function codexResidentMcpVerdict(
  result: unknown,
  input: { overlayConfig: string; names: readonly string[]; disabled: readonly string[]; missionServer: string },
): CodexResidentMcpVerdict {
  if (!plain(result) || !plain(result.config) || !Array.isArray(result.layers)) {
    return { kind: "refuse", reason: "Codex did not report its configuration layers, so the resident's MCP servers cannot be verified" };
  }
  const expected = new Set(input.names);
  const disabled = new Set(input.disabled);
  let user: Record<string, unknown> | null = null;
  const foreign = new Map<string, string>();
  for (const layer of result.layers) {
    if (!plain(layer) || !plain(layer.name)) continue;
    // includeLayers reports untrusted project files for diagnostics, but their tables do
    // not merge. Every active layer still has to pass the checks below.
    if (typeof layer.disabledReason === "string" && layer.disabledReason.length > 0) continue;
    const servers = plain(layer.config) && plain(layer.config.mcp_servers) ? layer.config.mcp_servers : {};
    if (layer.name.type === "user" && layer.name.file === input.overlayConfig) {
      user = servers;
      continue;
    }
    if (layer.name.type === "sessionFlags") {
      const extra = Object.keys(servers).find((name) => name !== input.missionServer);
      if (extra) return { kind: "refuse", reason: `the launch flags define an MCP server ${extra} outside the resident's snapshot` };
      continue;
    }
    for (const name of Object.keys(servers)) {
      if (input.missionServer && name === input.missionServer) {
        return { kind: "refuse", reason: `${layerLabel(layer.name)} also defines Mission Control's own MCP server ${name}; remove it there to launch this resident` };
      }
      if (expected.has(name)) {
        return { kind: "refuse", reason: `${layerLabel(layer.name)} also defines the resident's MCP server ${name}; remove it there to launch this resident` };
      }
      foreign.set(name, layerLabel(layer.name));
    }
  }
  if (!user) return { kind: "refuse", reason: "Codex did not load the resident's generated configuration" };
  const userNames = Object.keys(user);
  const unexpected = userNames.find((name) => !expected.has(name) && !disabled.has(name));
  if (unexpected) return { kind: "refuse", reason: `the generated configuration still defines ${unexpected}` };
  const missing = input.names.find((name) => !userNames.includes(name));
  if (missing) return { kind: "refuse", reason: `the generated configuration does not define ${missing}` };
  const effective = plain(result.config.mcp_servers) ? result.config.mcp_servers : {};
  const pending: string[] = [];
  for (const [name, layer] of foreign) {
    if (!disabled.has(name)) {
      pending.push(name);
      continue;
    }
    const server = effective[name];
    if (plain(server) && server.enabled !== false) {
      return { kind: "refuse", reason: `${layer} enables the MCP server ${name} itself, so a resident cannot leave it out` };
    }
  }
  if (pending.length > 0) return { kind: "disable", names: pending };
  if (input.missionServer) {
    const mission = effective[input.missionServer];
    if (!plain(mission) || mission.enabled === false) {
      return { kind: "refuse", reason: `Codex would not start Mission Control's own MCP server ${input.missionServer}` };
    }
  }
  for (const name of Object.keys(effective)) {
    const server = effective[name];
    if (name === input.missionServer || expected.has(name)) continue;
    if (plain(server) && server.enabled === false) continue;
    return { kind: "refuse", reason: `Codex would also start the MCP server ${name}` };
  }
  return { kind: "exact" };
}
