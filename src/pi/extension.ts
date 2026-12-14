import { operatorInputGuidance } from "../server/ask-channel-prompt.ts";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BASE_URL, envVar, readClientToken, MISSION_AGENT_SESSION_ID_ENV, MISSION_PI_DISPATCH_INSTRUCTIONS_ENV, MISSION_SESSION_ID_ENV, SCOUT_SESSION_LOCATOR_ENV,
} from "@shared/harness-runtime.mjs";
import { postHookEvent } from "@shared/hook-bridge.mjs";
import { pullRequestEdit } from "@shared/pr-command.mjs";
import type { PiApi, PiContext, PiEvent } from "./api.ts";
import { hookBody, PI_EVENTS, statusBody } from "./event-map.ts";
import { McpClient } from "./mcp-client.ts";
import { adaptTool } from "./tool-adapter.ts";
import { holdPiGeneration } from "./generation-lease.ts";
import { startHeadless, type HeadlessControl } from "./headless/index.ts";
import { OwnedRuntimeContextSchema } from "@shared/owned-runtime.ts";

declare const __MISSION_PI_PACKAGED__: boolean;

// Resolve once, before an app update can repoint Pi's discovery link. Existing Pi
// processes keep their generation, including when they start a new MCP child later.
const integrationDir = dirname(realpathSync(fileURLToPath(import.meta.url)));
export const missionControlBuild = {
  version: typeof __MISSION_PI_PACKAGED__ === "undefined" ? "source"
    : JSON.parse(readFileSync(join(integrationDir, "manifest.json"), "utf8")).buildId as string,
  mcpServerPath: join(integrationDir, "mcp-server.mjs"),
};
if (typeof __MISSION_PI_PACKAGED__ !== "undefined") holdPiGeneration(integrationDir, missionControlBuild.version);

async function daemonRequest(path: string, body?: unknown): Promise<unknown> {
  try {
    const response = await fetch(`${BASE_URL}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", "x-harness-token": readClientToken() },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(800),
    });
    return response.ok && response.status !== 204 ? await response.json() : null;
  } catch { return null; }
}

// Pi's managed sessions share a process. Bind just their bridge child to its launch, without
// changing process.env or passing the locator into the agent's shell tool.
export function managedMissionExtension(
  caller: { sessionId: string; locator: string },
  env: NodeJS.ProcessEnv,
): (pi: PiApi) => void {
  return pi => configure(pi, { ...env, [MISSION_SESSION_ID_ENV]: caller.sessionId, [SCOUT_SESSION_LOCATOR_ENV]: caller.locator });
}

export default function missionControl(pi: PiApi): void {
  // Only a session Pi loaded from the operator's extension directory can be the person's own; a
  // managed SDK session is bound through `managedMissionExtension` and never draws headless mode.
  // Registered first, so the launcher answers a prompt it takes before the lifecycle report sees it.
  const headless = startHeadless(pi);
  configure(pi, undefined, headless);
}

function configure(pi: PiApi, mcpEnv?: NodeJS.ProcessEnv, headless?: HeadlessControl): void {
  let client: McpClient | null = null;
  // Registrations belong to the extension, while adapters resolve the current session's
  // client. Pi's registerTool replaces a definition by name and refreshes its tool list;
  // use that update only when the published description or schema actually changes.
  const registeredDefinitions = new Map<string, string>();
  let statusTimestamp = 0;
  const postStatus = async (event: PiEvent, ctx: PiContext) => {
    // Several in-process selections can land in one millisecond. Ingest rejects equal
    // timestamps as stale, so preserve their order without losing the newest selection.
    statusTimestamp = Math.max(Date.now(), statusTimestamp + 1);
    await daemonRequest("/statusline", { ...statusBody(event, ctx), ts: statusTimestamp });
  };
  // Pi's tool_execution_end does not include args. Hold only active bash commands locally;
  // the wire carries PR provenance, never shell text or credentials embedded in it.
  const commands = new Map<string, string>();
  const safe = (fn: (event: PiEvent, ctx: PiContext) => Promise<unknown>) =>
    async (event: PiEvent, ctx: PiContext) => { try { return await fn(event, ctx); } catch { return undefined; } };

  pi.on("tool_call", safe(async (event, ctx) => {
    const edit = event.toolName === "bash" ? pullRequestEdit(event.input?.command) : undefined;
    if (!edit) return;
    const body = hookBody({ ...event, type: "tool_execution_start" }, ctx);
    if (!body) return;
    const decision = await postHookEvent({ ...body, pullRequestEdit: { ...edit, checkOnly: true } });
    if (decision?.decision === "block" && typeof decision.reason === "string") return { block: true, reason: decision.reason };
  }));

  for (const name of Object.keys(PI_EVENTS)) pi.on(name, safe(async (event, ctx) => {
    if (event.type === "session_shutdown") { client?.close(); client = null; commands.clear(); }
    if (event.type === "session_start") {
      client?.close();
      client = null;
      commands.clear();
    }
    if (event.type === "tool_execution_start" && event.toolName === "bash" &&
        event.toolCallId && event.args?.command) {
      commands.set(event.toolCallId, event.args.command);
    }
    // A prompt the launcher took is a task's description, not a prompt to this session.
    if (event.type === "input" && headless?.tookInput(event.text ?? "")) return { action: "handled" };
    const body = hookBody(event, ctx, event.toolCallId ? commands.get(event.toolCallId) : undefined);
    if (event.type === "tool_execution_end" && event.toolCallId) commands.delete(event.toolCallId);
    const decision = body ? await postHookEvent(body) : null;
    if (event.type === "input" && decision?.decision === "block") return { action: "handled" };
    if (body) await postStatus(event, ctx);
    if (event.type === "session_start") {
      const override = envVar("MCP_SERVER");
      const runtime = override ? undefined : OwnedRuntimeContextSchema.parse(await daemonRequest("/api/integrations/runtime"));
      const connection = new McpClient(override ?? missionControlBuild.mcpServerPath, {
        cwd: ctx.cwd,
        runtime,
        env: { ...(mcpEnv ?? process.env), [MISSION_AGENT_SESSION_ID_ENV]: ctx.sessionManager.getSessionId() },
      });
      client = connection;
      try {
        const tools = await connection.tools();
        if (client !== connection) return;
        for (const tool of tools) {
          const definition = JSON.stringify([tool.description, tool.inputSchema]);
          if (registeredDefinitions.get(tool.name) === definition) continue;
          pi.registerTool(adaptTool(tool, () => client));
          registeredDefinitions.set(tool.name, definition);
        }
      } catch { connection.close(); if (client === connection) client = null; }
    }
  }));
  for (const name of ["model_select", "thinking_level_select", "turn_end"]) pi.on(name, safe(async (event, ctx) => {
    await postStatus(event, ctx);
  }));
  const dispatchInstructions = mcpEnv ? undefined : process.env[MISSION_PI_DISPATCH_INSTRUCTIONS_ENV];
  pi.on("before_agent_start", safe(async (event, ctx) => {
    if (dispatchInstructions !== undefined) {
      return { systemPrompt: [event.systemPrompt, operatorInputGuidance(), dispatchInstructions].filter(Boolean).join("\n\n") };
    }
    if (event.systemPromptOptions?.appendSystemPrompt) return;
    const query = new URLSearchParams({ repoPath: ctx.cwd, agent: "pi", runtime: "terminal" });
    const delivery = await daemonRequest(`/api/instructions/resolved?${query}`) as { text?: string } | null;
    if (delivery?.text) return { systemPrompt: `${event.systemPrompt ?? ""}\n\n${delivery.text}` };
  }));
}
