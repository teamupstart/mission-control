import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applyEdits, modify, parse as parseJson } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { boundedRecord } from "@shared/zod-shapes.ts";

import type { SetupServicePrerequisite, SetupStatus } from "@shared/setup-catalog.ts";
import { claudeSettingsPath } from "@shared/claude-settings.ts";
import { publishIntegrationText } from "../../main/migration-integration-file.ts";
import { agyGeminiDir } from "../harness/gemini/transcript.ts";
import type { TerminalResult } from "../terminal/types.ts";

type TrustAgent = "claude" | "codex" | "gemini";
export const CLAUDE_MCP_ALLOW = "mcp__mission-control__*";
/** Scoped Antigravity CLI rule allowing Mission Control's per-session MCP server alone. */
export const GEMINI_MCP_ALLOW = "mcp(mission-control/*)";
const APPROVAL_KEY = "default_tools_approval_mode";
export const MCP_TRUST_COLLECTION_MAX = 10_000;
const PermissionsSettings = z.object({
  permissions: z.object({
    allow: z.array(z.string()).max(MCP_TRUST_COLLECTION_MAX).optional(),
    ask: z.array(z.string()).max(MCP_TRUST_COLLECTION_MAX).optional(),
    deny: z.array(z.string()).max(MCP_TRUST_COLLECTION_MAX).optional(),
  }).passthrough().optional(),
}).passthrough();
const CodexSettings = z.object({
  mcp_servers: boundedRecord(z.string(), z.object({
    command: z.string().optional(),
    url: z.string().optional(),
    default_tools_approval_mode: z.enum(["auto", "prompt", "writes", "approve"]).optional(),
  }).passthrough(), MCP_TRUST_COLLECTION_MAX).optional(),
}).passthrough();

export function mcpTrustPath(agent: TrustAgent): string {
  // oxlint-disable-next-line repository/agent-comparison -- The trust adapter selects the native settings path.
  if (agent === "claude") {
    return process.env.CLAUDE_SETTINGS_PATH ?? (process.env.CLAUDE_CONFIG_DIR
      ? join(process.env.CLAUDE_CONFIG_DIR, "settings.json") : claudeSettingsPath());
  }
  // oxlint-disable-next-line repository/agent-comparison -- The trust adapter selects the native settings path.
  if (agent === "gemini") {
    return join(agyGeminiDir(), "antigravity-cli", "settings.json");
  }
  return join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
}

function claudeConfig(text: string) {
  const errors: unknown[] = [];
  const parsed: unknown = parseJson(text.trim() ? text : "{}", errors as never[], { allowTrailingComma: true });
  const result = PermissionsSettings.safeParse(parsed);
  if (errors.length || !result.success) throw new Error("Invalid Claude settings JSON/JSONC or permissions shape. Fix the file and retry.");
  return result.data;
}

/**
 * Antigravity CLI parses `~/.gemini/antigravity-cli/settings.json` as strict JSON (measured on
 * agy 1.5.30: JSONC comments or trailing commas make agy reject the file on startup).
 */
function geminiConfig(text: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.trim() ? text : "{}");
  } catch {
    throw new Error("Invalid Gemini (Antigravity) settings JSON or permissions shape. Fix the file and retry.");
  }
  const result = PermissionsSettings.safeParse(parsed);
  if (!result.success) throw new Error("Invalid Gemini (Antigravity) settings JSON or permissions shape. Fix the file and retry.");
  return result.data;
}

function appendJsonAllowRule(
  original: string,
  allowRule: string,
  parse: (text: string) => z.infer<typeof PermissionsSettings>,
): string {
  const settings = parse(original);
  const source = original.trim() ? original : "{}";
  const formattingOptions = {
    insertSpaces: !/^\t/m.test(source),
    tabSize: /\n( +)\S/.exec(source)?.[1]?.length ?? 2,
    eol: original.includes("\r\n") ? "\r\n" : "\n",
  };
  const result = applyEdits(source, settings.permissions?.allow
    ? modify(source, ["permissions", "allow", -1], allowRule, { isArrayInsertion: true, formattingOptions })
    : modify(source, ["permissions", "allow"], [allowRule], { formattingOptions }));
  parse(result);
  return result;
}

export const CODEX_MCP_NOT_REGISTERED = "Mission Control MCP is not registered in Codex yet. Choose Install Claude integrations, which registers it with Codex too, then trust it.";
/** A table that exists but cannot launch. The installer preserves any existing table, so only a hand edit fixes it. */
export const CODEX_MCP_UNUSABLE = "Codex has a [mcp_servers.mission-control] table it cannot launch. In config.toml, give it a command or url and remove enabled = false if it is there, then trust it.";

/** Trust edits an existing server table; it never invents the registration it would trust. */
class MissingRegistrationError extends Error {
  readonly prerequisite: SetupServicePrerequisite = "mission-integrations";
  constructor(message = CODEX_MCP_NOT_REGISTERED) { super(message); }
}

type CodexConfig = z.infer<typeof CodexSettings>;

/**
 * The Mission Control server table, only when it is a registration Codex will launch: it has a
 * `command` or `url`, and it is not switched off. Codex skips an entry with `enabled = false`,
 * so trusting one would report Ready for tools no session can reach. Read through the
 * passthrough rather than the schema so an unexpected `enabled` value never makes an otherwise
 * readable config invalid; only the literal `false` disables (Codex treats absent as enabled).
 */
function registeredCodexServer(config: CodexConfig) {
  const server = config.mcp_servers?.["mission-control"];
  if (!server || !(server.command || server.url)) return null;
  return (server as { enabled?: unknown }).enabled === false ? null : server;
}

function codexConfig(text: string) {
  try { return CodexSettings.parse(parseToml(text)); }
  catch { throw new Error("Invalid Codex TOML or MCP settings shape. Fix the file and retry."); }
}

/** Only the local default is checked; higher priority policies and explicit overrides still win. */
export function hasMcpTrust(agent: TrustAgent, text: string): boolean {
  // oxlint-disable-next-line repository/agent-comparison -- The trust adapter reads the native Claude allowlist.
  if (agent === "claude") {
    return claudeConfig(text).permissions?.allow?.includes(CLAUDE_MCP_ALLOW) ?? false;
  }
  // oxlint-disable-next-line repository/agent-comparison -- The trust adapter reads the native Antigravity allowlist.
  if (agent === "gemini") {
    return geminiConfig(text).permissions?.allow?.includes(GEMINI_MCP_ALLOW) ?? false;
  }
  return registeredCodexServer(codexConfig(text))?.default_tools_approval_mode === "approve";
}

/** Preserve comments and unrelated bytes. Refuse TOML layouts we cannot edit surgically. */
export function withMcpTrust(agent: TrustAgent, original: string): string {
  if (hasMcpTrust(agent, original)) return original;
  // oxlint-disable-next-line repository/agent-comparison -- The trust adapter writes native Claude settings.
  if (agent === "claude") {
    return appendJsonAllowRule(original, CLAUDE_MCP_ALLOW, claudeConfig);
  }
  // oxlint-disable-next-line repository/agent-comparison -- The trust adapter writes native Antigravity settings.
  if (agent === "gemini") {
    return appendJsonAllowRule(original, GEMINI_MCP_ALLOW, geminiConfig);
  }
  const desired = codexConfig(original);
  const server = registeredCodexServer(desired);
  if (!server) {
    if (desired.mcp_servers?.["mission-control"]) throw new Error(CODEX_MCP_UNUSABLE);
    throw new MissingRegistrationError();
  }
  server.default_tools_approval_mode = "approve";
  const headers = [...original.matchAll(/^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:mission-control|"mission-control"|'mission-control')[ \t]*\][ \t]*(?:#[^\r\n]*)?(?=\r?$)/gm)];
  if (headers.length !== 1) throw new Error("Use a [mcp_servers.mission-control] table in Codex config.toml, then retry trust setup.");
  const header = headers[0]!;
  const start = header.index! + header[0].length;
  const next = original.slice(start).search(/^[ \t]*\[/m);
  const end = next < 0 ? original.length : start + next;
  const body = original.slice(start, end);
  const key = /^[ \t]*(?:default_tools_approval_mode|"default_tools_approval_mode"|'default_tools_approval_mode')[ \t]*=[ \t]*(?:"[^"\r\n]*"|'[^'\r\n]*')/gm;
  const matches = [...body.matchAll(key)];
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const edited = matches.length === 1
    ? body.replace(key, `${APPROVAL_KEY} = "approve"`)
    : `${eol}${APPROVAL_KEY} = "approve"${body || eol}`;
  const result = original.slice(0, start) + edited + original.slice(end);
  // A header-like line inside a multiline string must never be mistaken for a real table.
  // Full parsing also catches duplicate keys and dotted/inline layouts before publication.
  if (!isDeepStrictEqual(codexConfig(result), desired)) {
    throw new Error("Codex MCP settings use a custom TOML layout. Set default_tools_approval_mode = \"approve\" in the Mission Control server table manually.");
  }
  return result;
}

function readConfig(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

export function mcpTrustStatus(agent: TrustAgent, path = mcpTrustPath(agent)): SetupStatus {
  try {
    const text = readConfig(path);
    if (hasMcpTrust(agent, text)) {
      return { state: "satisfied", evidence: `${path}: Mission Control MCP allowed by default; explicit restrictions still apply.` };
    }
    // oxlint-disable-next-line repository/agent-comparison -- The probe inspects the Codex TOML configuration.
    const config = agent === "codex" ? codexConfig(text) : null;
    const why = config && !registeredCodexServer(config)
      ? config.mcp_servers?.["mission-control"] ? CODEX_MCP_UNUSABLE : CODEX_MCP_NOT_REGISTERED
      : "Mission Control MCP is not allowed by default in this agent's user settings.";
    return { state: "needs-setup", why, evidence: path };
  } catch (error) {
    return { state: "unknown", why: error instanceof Error ? error.message : "Could not read MCP trust settings.", evidence: path };
  }
}

export type McpTrustResult = TerminalResult & { prerequisite?: SetupServicePrerequisite };

export function enableMcpTrust(agent: TrustAgent, path = mcpTrustPath(agent)): McpTrustResult {
  try {
    const original = readConfig(path);
    const text = withMcpTrust(agent, original);
    // Reuse integration publication: private recovery copy, concurrent-edit checks and
    // atomic no-replace publication. No backup or rewrite for an already satisfied setting.
    if (text !== original) {
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error("Mission Control cannot update a symlinked settings file. Replace the symlink with a regular file, then retry.");
      }
      publishIntegrationText(path, randomBytes(32).toString("hex"), original, text);
    }
    return { ok: true, outcomeUnknown: false };
  } catch (error) {
    if (error instanceof MissingRegistrationError) {
      return { ok: false, outcomeUnknown: false, error: error.message, prerequisite: error.prerequisite };
    }
    return { ok: false, outcomeUnknown: false, error: error instanceof Error ? error.message : "Could not write MCP trust settings." };
  }
}
