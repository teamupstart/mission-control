import { claudeProviderFailure, ProviderFailure } from "../../llm/provider-failure.ts";
import { runWithProviderEvents } from "../../llm/codex-sdk.ts";
import { execFile } from "node:child_process";
import { z } from "zod";
import { Codex } from "@openai/codex-sdk";
import { query } from "@anthropic-ai/claude-agent-sdk";
import {
  REPOSITORY_OPERATION_IDS,
  repositoryResultContract,
  PersonaWorkloadResultSchema, parseRepositoryWorkloadVerdict,
  type PersonaWorkloadRequest, type PersonaWorkloadResult,
  type RepositoryReviewProvider,
  type WorkloadProvider,
} from "@shared/repository-access.ts";
import { providerJsonSchema } from "../../llm/json-schema.ts";
import { validateLlmImages } from "../../llm/images.ts";
import {
  GEMINI_LOCAL_INSPECTOR_READY,
  isGeminiLocalInspectorActive,
  ProviderTelemetryError,
  RepositoryCapabilityError,
  type RepositoryProvider,
  type RepositoryProviderLaunch,
  type RepositoryProviderResult,
} from "./contracts.ts";
import { runGeminiSdkRepositoryWorkload } from "./gemini-sdk-provider.ts";
import { runGeminiAgyRepositoryWorkload } from "./gemini-agy-provider.ts";

export {
  GEMINI_LOCAL_INSPECTOR_READY,
  isGeminiLocalInspectorActive,
  ProviderTelemetryError,
  RepositoryCapabilityError,
  type RepositoryProvider,
  type RepositoryProviderLaunch,
  type RepositoryProviderResult,
};

const failedResultShape = PersonaWorkloadResultSchema.options[1].shape;

function sanitizedFailureTelemetry(
  telemetry: ProviderFailure["telemetry"],
): Partial<
  Pick<
    Extract<PersonaWorkloadResult, { status: "failed" }>,
    "usage" | "actualModel" | "billing" | "providerAuthFailure"
  >
> {
  if (!telemetry) return {};
  const usage = telemetry.usage !== undefined
    ? failedResultShape.usage.safeParse(telemetry.usage)
    : undefined;
  const actualModel = telemetry.actualModel !== undefined
    ? failedResultShape.actualModel.safeParse(telemetry.actualModel)
    : undefined;
  const billing = telemetry.billing !== undefined
    ? failedResultShape.billing.safeParse(telemetry.billing)
    : undefined;
  const providerAuthFailure = telemetry.authFailureKind !== undefined
    ? failedResultShape.providerAuthFailure.safeParse(telemetry.authFailureKind)
    : undefined;
  return {
    ...(usage?.success && usage.data ? { usage: usage.data } : {}),
    ...(actualModel?.success && actualModel.data ? { actualModel: actualModel.data } : {}),
    ...(billing?.success && billing.data ? { billing: billing.data } : {}),
    ...(providerAuthFailure?.success && providerAuthFailure.data
      ? { providerAuthFailure: providerAuthFailure.data }
      : {}),
  };
}

/** The worker and the in-process executor report the same bounded, scrubbed failure. */
export function repositoryProviderError(error: unknown): Extract<PersonaWorkloadResult, {status: "failed"}> {
  if (error instanceof RepositoryCapabilityError) {
    return { status: "failed", code: "capability_mismatch", capabilityReason: error.reason };
  }
  const telemetry = error instanceof ProviderFailure || error instanceof ProviderTelemetryError
    ? error.telemetry
    : undefined;
  const failure = error instanceof ProviderFailure ? error : new ProviderFailure(
    error instanceof Error ? error.message : "Repository provider worker failed");
  return {
    status: "failed",
    code: failure.kind === "authentication" ? "provider_authentication_required" : "provider_unavailable",
    diagnostic: failure.message,
    ...(failure.resetAt && { resetAt: failure.resetAt }),
    ...(error instanceof ProviderFailure || failure.kind === "authentication" ? { providerFailure: failure.kind } : {}),
    ...sanitizedFailureTelemetry(telemetry),
  };
}

export const REPOSITORY_TOOL_NAMES = REPOSITORY_OPERATION_IDS.map(
  (name) => `mcp__repository__${name}`,
);
const outputSchemas = new WeakMap<z.ZodType, ReturnType<typeof providerJsonSchema>>();
export function repositoryOutputSchema(request: PersonaWorkloadRequest) {
  const { providerSchema } = repositoryResultContract(request);
  let schema = outputSchemas.get(providerSchema);
  if (!schema) {
    schema = providerJsonSchema(providerSchema);
    outputSchemas.set(providerSchema, schema);
  }
  return schema;
}

function providerVerdict(request: PersonaWorkloadRequest, value: unknown): unknown {
  const parsed = repositoryResultContract(request).providerSchema.safeParse(value);
  return parsed.success ? parsed.data.result.verdict : undefined;
}

/** One capability declaration translated into each provider's transport, never a general grant. */
export function codexRepositoryConfig(mcp: RepositoryProviderLaunch["mcp"]) {
  return {
    agents: { enabled: false },
    web_search: "disabled",
    features: {
      shell_tool: false,
      unified_exec: false,
      view_image: false,
      apps: false,
      browser_use: false,
      browser_use_external: false,
      computer_use: false,
      image_generation: false,
      multi_agent: false,
      plugins: false,
      skill_search: false,
      tool_suggest: false,
      goals: false,
      sleep_tool: false,
      hooks: false,
      code_mode: {
        enabled: true,
        excluded_tool_namespaces: ["functions", "clock", "collaboration", "message_user"],
      },
    },
    mcp_servers: {
      repository: {
        ...mcp,
        required: true,
        enabled_tools: [...REPOSITORY_OPERATION_IDS],
        default_tools_approval_mode: "auto",
      },
    },
  };
}
type RepositoryProviderName = RepositoryReviewProvider;
type ProviderVersion = readonly [major: number, minor: number, patch: number];
/**
 * The oldest build of each CLI whose read-only repository tool setup the executable probe
 * verified. Newer builds are trusted to keep that setup, so each one is accepted here and still
 * has to pass the startup tool-inventory, MCP server and effort checks, which refuse an extra
 * tool with their own reason. To raise a floor, run
 * `node --import tsx scripts/probe-repository-providers.mjs` against the new build and update
 * the version here once its isolation assertions pass.
 */
const MINIMUM_PROVIDER_BUILDS: Record<
  RepositoryProviderName,
  { pattern: RegExp; minimum: ProviderVersion }
> = {
  codex: { pattern: /^codex-cli (\d{1,9})\.(\d{1,9})\.(\d{1,9})$/, minimum: [0, 166, 0] },
  claude: { pattern: /^(\d{1,9})\.(\d{1,9})\.(\d{1,9}) \(Claude Code\)$/, minimum: [2, 1, 319] },
};
/**
 * Whether `--version` output names a build at or above the provider's floor. Components compare
 * numerically, so 2.1.1000 is newer than 2.1.319. Output in any other shape, including a
 * prerelease suffix or another CLI's banner, is refused.
 */
export function isSupportedProviderBuild(
  provider: RepositoryProviderName,
  versionOutput: string,
): boolean {
  const { pattern, minimum } = MINIMUM_PROVIDER_BUILDS[provider];
  const match = pattern.exec(versionOutput.trim());
  if (!match) return false;
  const version = match.slice(1, 4).map(Number);
  for (const [index, floor] of minimum.entries()) {
    const component = version[index]!;
    if (component !== floor) return component > floor;
  }
  return true;
}
function providerProbe(
  executable: string,
  args: string[],
  launch: RepositoryProviderLaunch,
  maxBuffer: number,
): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(
      executable,
      args,
      {
        cwd: launch.cwd,
        env: launch.env,
        signal: launch.signal,
        timeout: 10000,
        maxBuffer,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        if (args[0] !== "mcp" || launch.signal.aborted) return reject(error);
        // execFile errors echo all config arguments, including the MCP environment.
        if (/^\s*(?:\d+: )?TOML parse error\b/im.test(stderr))
          return reject(new Error("Codex mcp list --json failed to parse the configuration. Correct the TOML syntax and run the repository provider isolation probe."));
        if (/^\s*(?:\d+: )?failed to read config(?:uration)? file\b/im.test(stderr))
          return reject(new Error("Codex mcp list --json could not read the configuration file. Check its location and read permissions, then run the repository provider isolation probe."));
        const field = /unknown configuration field `([a-zA-Z0-9_.-]{1,100})`/.exec(stderr)?.[1];
        reject(new Error(`Codex mcp list --json failed${field ? ` (unknown configuration field ${field})` : ""}. Check the Codex CLI version and run the repository provider isolation probe.`));
      },
    ),
  );
}
async function verifyProviderBuild(launch: RepositoryProviderLaunch) {
  const provider = launch.request.execution.provider;
  if (provider !== "claude" && provider !== "codex") {
    throw new RepositoryCapabilityError("unsupported_provider");
  }
  const stdout = await providerProbe(
    launch.binary,
    ["--version"],
    launch,
    4096,
  );
  if (!isSupportedProviderBuild(provider, stdout))
    throw new RepositoryCapabilityError("unverified_build");
}
function toml(value: unknown): string {
  if (
    typeof value === "string" ||
    typeof value === "boolean" ||
    typeof value === "number"
  )
    return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(toml).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .map(([key, item]) => `${JSON.stringify(key)}=${toml(item)}`)
      .join(",")}}`;
  throw Error("Invalid provider configuration");
}
async function verifyCodexMcpInventory(launch: RepositoryProviderLaunch) {
  const args = Object.entries(codexRepositoryConfig(launch.mcp)).flatMap(
    ([key, value]) => ["-c", `${key}=${toml(value)}`],
  );
  const stdout = await providerProbe(
    launch.binary,
    ["mcp", "list", "--json", ...args],
    launch,
    1048576,
  );
  let servers;
  try {
    servers = z.array(z.object({ name: z.string().max(200), enabled: z.boolean() }))
      .max(64).parse(JSON.parse(stdout));
  } catch {
    throw new RepositoryCapabilityError("tool_inventory");
  }
  const enabled = servers.filter((s) => s.enabled);
  if (enabled.length !== 1 || enabled[0]?.name !== "repository")
    throw new RepositoryCapabilityError("tool_inventory");
}
export async function runCodexRepositoryWorkload(
  launch: RepositoryProviderLaunch,
  deps: {
    createClient?: (
      options: ConstructorParameters<typeof Codex>[0],
    ) => Pick<Codex, "startThread">;
  } = {},
): Promise<RepositoryProviderResult> {
  await verifyProviderBuild(launch);
  validateLlmImages(launch.request.images);
  await verifyCodexMcpInventory(launch);
  launch.signal.throwIfAborted();
  const client = (deps.createClient ?? ((options) => new Codex(options)))({
    apiKey: launch.env.OPENAI_API_KEY,
    codexPathOverride: launch.binary,
    env: launch.env,
    config: codexRepositoryConfig(launch.mcp),
  });
  const thread = client.startThread({
    model: launch.request.execution.model,
    modelReasoningEffort: launch.request.execution.effort,
    workingDirectory: launch.cwd,
    skipGitRepoCheck: true,
    sandboxMode: "read-only",
    approvalPolicy: "never",
    webSearchMode: "disabled",
    networkAccessEnabled: false,
  });
  const result = await runWithProviderEvents(thread,
    [
      ...launch.request.images.map((i) => ({
        type: "local_image" as const,
        path: i.path,
      })),
      { type: "text", text: launch.request.prompt },
    ],
    { signal: launch.signal, outputSchema: repositoryOutputSchema(launch.request) },
    "await_terminal",
  );
  // The provider has returned its reply. A reply that is not JSON, or a usage report that is
  // not a token record, is a returned but invalid reply: it reaches the executor, which records
  // the return before rejecting it, instead of failing here as if the provider never answered.
  let reply: unknown;
  try {
    reply = JSON.parse(result.finalResponse);
  } catch {
    reply = undefined;
  }
  return {
    verdict: providerVerdict(launch.request, reply),
    ...(thread.id ? { providerRunId: thread.id } : {}),
    usage: result.usage ?? {},
  };
}
export const runClaudeRepositoryWorkload: RepositoryProvider = async (
  launch,
) => {
  await verifyProviderBuild(launch);
  const images = validateLlmImages(launch.request.images);
  const controller = new AbortController();
  const abort = () => controller.abort();
  launch.signal.addEventListener("abort", abort, { once: true });
  if (launch.signal.aborted) controller.abort();
  async function* prompt() {
    yield {
      type: "user" as const,
      parent_tool_use_id: null,
      session_id: "",
      message: {
        role: "user" as const,
        content: [
          ...images.map((i) => ({
            type: "image" as const,
            source: {
              type: "base64" as const,
              media_type: i.mimeType,
              data: i.data.toString("base64"),
            },
          })),
          { type: "text" as const, text: launch.request.prompt },
        ],
      },
    };
  }
  const run = query({
    prompt: prompt(),
    options: {
      pathToClaudeCodeExecutable: launch.binary,
      cwd: launch.cwd,
      env: launch.env,
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      mcpServers: { repository: launch.mcp },
      // Every accepted build (2.1.319 and newer) reads `--mcp-config`; the server carries no secret.
      mcpServersDelivery: "argv",
      canUseTool: async (name, input) =>
        REPOSITORY_TOOL_NAMES.includes(name)
          ? { behavior: "allow", updatedInput: input }
          : {
              behavior: "deny",
              message: "Repository workload does not grant this tool",
            },
      model: launch.request.execution.model,
      effort: launch.request.execution.effort,
      maxTurns: launch.request.budgets.attemptCalls + 3,
      abortController: controller,
      outputFormat: { type: "json_schema", schema: repositoryOutputSchema(launch.request) },
    },
  });
  try {
    let ready = false;
    for await (const frame of run) {
      if (frame.type === "system" && frame.subtype === "init") {
        const expected = new Set([
          ...REPOSITORY_TOOL_NAMES,
          "StructuredOutput",
        ]);
        if (
          frame.tools.some((name) => !expected.has(name)) ||
          REPOSITORY_TOOL_NAMES.some((name) => !frame.tools.includes(name)) ||
          frame.mcp_servers.length !== 1 ||
          frame.mcp_servers.some(
            (server) =>
              server.name !== "repository" || server.status !== "connected",
          )
        )
          throw new RepositoryCapabilityError("tool_inventory");
        ready = true;
      }
      if (frame.type === "result") {
        const refusal = claudeProviderFailure(frame);
        if (refusal) throw refusal;
        if (!ready) throw new RepositoryCapabilityError("tool_inventory");
        if (frame.subtype !== "success" || frame.is_error)
          throw Error("Invalid provider result");
        // A successful result without structured output is a returned reply with no verdict.
        return {
          verdict: frame.structured_output === undefined ? undefined : providerVerdict(launch.request, frame.structured_output),
          providerRunId: frame.session_id,
          usage: {
            input_tokens: frame.usage.input_tokens,
          cache_read_input_tokens: frame.usage.cache_read_input_tokens ?? 0,
          cache_creation_input_tokens: frame.usage.cache_creation_input_tokens ?? 0,
            output_tokens: frame.usage.output_tokens,
            total_cost_usd: frame.total_cost_usd,
          },
        };
      }
    }
    throw Error("Missing provider result");
  } finally {
    launch.signal.removeEventListener("abort", abort);
    run.close();
  }
};
export const runGeminiRepositoryWorkload: RepositoryProvider = async (launch) => {
  if (launch.request.accounting.purpose !== "inspector_review") {
    throw new RepositoryCapabilityError("unsupported_purpose");
  }
  if (!isGeminiLocalInspectorActive()) {
    throw new RepositoryCapabilityError("unsupported_transport");
  }
  const transport = launch.request.execution.transport;
  if (transport === "sdk") return runGeminiSdkRepositoryWorkload(launch);
  if (transport === "headless") return runGeminiAgyRepositoryWorkload(launch);
  throw new RepositoryCapabilityError("unsupported_transport");
};

/**
 * The provider worker's report of a returned reply. A reply whose verdict, or whose usage, the
 * workload result cannot carry is still a reply that was returned, so it is reported as
 * `invalid_verdict`, which the daemon charges, never as a provider failure, which it refunds.
 */
export function repositoryWorkerResult(request: PersonaWorkloadRequest, output: RepositoryProviderResult): PersonaWorkloadResult {
  const verdict = parseRepositoryWorkloadVerdict(request, output.verdict);
  const accounting = {
    usage: output.usage,
    ...(output.providerRunId ? { providerRunId: output.providerRunId } : {}),
    ...(output.actualModel ? { actualModel: output.actualModel } : {}),
    ...(output.billing ? { billing: output.billing } : {}),
  };
  const reported = PersonaWorkloadResultSchema.safeParse(verdict.success
    ? { status: "completed", result: verdict.data, ...accounting }
    : { status: "failed", code: "invalid_verdict", ...accounting });
  return reported.success ? reported.data : { status: "failed", code: "invalid_verdict" };
}

export const REPOSITORY_PROVIDERS: Record<WorkloadProvider, RepositoryProvider> = {
  claude: runClaudeRepositoryWorkload,
  codex: runCodexRepositoryWorkload,
  gemini: runGeminiRepositoryWorkload,
} as const;
