import { join } from "node:path";
import { z } from "zod";
import { OPERATOR_INPUT_TOOLS } from "../../ask-channel-prompt.ts";

const toolNames = z.array(z.string()).max(4096);
const filters = z.object({
  enabled: z.boolean().nullable().optional(),
  enabled_tools: toolNames.nullable().optional(),
  disabled_tools: toolNames.nullable().optional(),
  default_tools_approval_mode: z.string().nullable().optional(),
  tools: z.object({}).catchall(z.object({ approval_mode: z.string().nullable().optional() })).nullable().optional(),
});
const mcpServers = z.record(z.string(), z.unknown()).nullable().optional();
const effectiveConfig = z.object({ config: z.object({
  mcp_servers: mcpServers,
  approval_policy: z.unknown().optional(),
  sandbox_mode: z.unknown().optional(),
  default_permissions: z.unknown().optional(),
  features: z.unknown().optional(),
}) });
const configLayers = z.object({ layers: z.array(z.object({
  name: z.object({ type: z.string(), dotCodexFolder: z.string().optional() }),
  disabledReason: z.string().nullable().optional(),
  config: z.record(z.string(), z.unknown()),
})) });
const hooksDisabled = z.object({ hooks: z.literal(false) });

/** The TUI can reload project config after the folder-trust prompt. */
function requireStableCodexTerminalConfig(result: unknown, serverName: string, reliesOnFullAccess: boolean): void {
  const parsed = configLayers.safeParse(result);
  if (!parsed.success) throw new Error("Codex did not report its configuration layers, so folder trust cannot be checked.");
  for (const layer of parsed.data.layers) {
    if (layer.name.type !== "project" || !layer.disabledReason) continue;
    const servers = mcpServers.safeParse(layer.config.mcp_servers);
    const affectsPermissions = reliesOnFullAccess && ["approval_policy", "sandbox_mode", "default_permissions"]
      .some(key => Object.hasOwn(layer.config, key));
    if (!affectsPermissions && !hooksDisabled.safeParse(layer.config.features).success
      && servers.success && !Object.hasOwn(servers.data ?? {}, serverName)) continue;
    const file = layer.name.dotCodexFolder ? join(layer.name.dotCodexFolder, "config.toml") : "project .codex/config.toml";
    throw new Error(`Codex folder trust disables ${file}, which can change operator input routing when loaded. ${layer.disabledReason} Resolve the project configuration before retrying dispatch.`);
  }
}

/** Check Codex's merged configuration while leaving the operator's filters intact. */
export function requireCodexInputTools(
  result: unknown,
  serverName: string,
  options?: { auto: boolean } | { systemTools: readonly string[] },
): void {
  const parsed = effectiveConfig.safeParse(result);
  if (!parsed.success) throw new Error("Codex did not report its effective MCP configuration.");
  const config = parsed.data.config;
  const entry = config.mcp_servers?.[serverName];
  const server = filters.safeParse(entry === undefined ? {} : entry);
  const path = `mcp_servers.${serverName}`;
  if (!server.success) throw new Error(`Codex reported invalid tool filters for ${path}.`);
  const { enabled, enabled_tools, disabled_tools } = server.data;
  // A restricted system server offers its own list (including request_input,
  // excluding plan decisions). Its sandbox cannot prompt for missing approvals.
  const systemTools = options && "systemTools" in options ? options.systemTools : null;
  const conflicts = [
    ...(enabled === false ? [`${path}.enabled disables the server`] : []),
    ...(systemTools ?? OPERATOR_INPUT_TOOLS).flatMap((tool) => [
      ...(enabled_tools && !enabled_tools.includes(tool) ? [`${path}.enabled_tools excludes ${tool}`] : []),
      ...(disabled_tools?.includes(tool) ? [`${path}.disabled_tools disables ${tool}`] : []),
    ]),
  ];
  if (conflicts.length) {
    const action = systemTools ? "run Copilot's Mission Control tools" : "route operator input";
    throw new Error(`Codex cannot ${action} because ${conflicts.join(", ")}. Update the effective Codex configuration and retry.`);
  }
  if (systemTools) {
    const blocked = systemTools.filter(tool => server.data.tools?.[tool]?.approval_mode !== "approve");
    if (blocked.length) throw new Error(`Codex did not apply Copilot's per-tool approvals for ${blocked.join(", ")}. Check the effective Codex configuration and retry.`);
  }
  if (options && "auto" in options) {
    if (hooksDisabled.safeParse(config.features).success) {
      throw new Error("Codex has disabled hooks. Enable Codex hooks so terminal dispatch can route questions to the Attention inbox.");
    }
    const unapproved = OPERATOR_INPUT_TOOLS.filter(tool =>
      (server.data.tools?.[tool]?.approval_mode ?? server.data.default_tools_approval_mode ?? "auto") !== "approve");
    // Codex auto-approves MCP prompts under Full Access with approvals set to Never.
    // Dispatch Auto replaces that posture with workspace-write and on-request.
    const fullAccess = !options.auto && config.approval_policy === "never"
      && (config.default_permissions == null
        ? config.sandbox_mode === "danger-full-access"
        : config.default_permissions === ":danger-full-access");
    if (unapproved.length && !fullAccess) {
      const settings = unapproved.map(tool => `${path}.tools.${tool}.approval_mode = "approve"`).join(", ");
      throw new Error(`Codex requires native approval for ${unapproved.join(", ")} before they can reach Attention inbox. Set ${settings} in the effective Codex configuration and retry.`);
    }
    requireStableCodexTerminalConfig(result, serverName, unapproved.length > 0);
  }
}

/** Parse at the app-server boundary: undefined means unsafe to override, null means absent. */
export function configuredDeveloperInstructions(result: unknown): string | null | undefined {
  if (typeof result !== "object" || result === null || !("config" in result)) return undefined;
  const config = (result as { config?: unknown }).config;
  if (typeof config !== "object" || config === null) return undefined;
  const value = (config as { developer_instructions?: unknown }).developer_instructions;
  if (value !== undefined && value !== null && typeof value !== "string") return undefined;
  return typeof value === "string" && value.length > 0 ? value : null;
}
