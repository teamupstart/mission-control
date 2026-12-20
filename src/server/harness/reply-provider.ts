import { createHash } from "node:crypto";
import {
  DEFAULT_GEMINI_TRANSPORT,
  GEMINI_TRANSPORT_ENV,
  isGeminiTransport,
  type LlmRunnerId,
} from "@shared/llm.ts";
import type { Session } from "@shared/types.ts";
import type { ReplyGenerationEvidence, ReplyProviderContext, ReplyProviderSpec, VerifiedReplyProvider } from "./types.ts";

// Capability-backed verified original provider & account/endpoint provenance for Focused Inbox
// Phase 5 automatic summaries.
//
// Security contract:
// - Never infer provenance from an agent call sign, session display name, background default,
//   or historical transcript scan.
// - Never persist raw secrets, API keys, emails, or endpoint URLs: `provenanceKey` is strictly
//   an opaque SHA-256 digest of the canonical provider + account/endpoint scope.
// - Fail closed (return null) on unknown providers, custom proxies that don't match the offline
//   runner, mixed-provider turns, or unverified account boundaries (notably Pi with separate auth).

export function opaqueProvenanceKey(parts: readonly string[]): string {
  return "prov:v1:" + createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

function optionalHash(value: string | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed) return "";
  return createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
}

function normalizeEndpoint(value: string | null | undefined): string {
  return value?.trim().replace(/\/+$/u, "").toLowerCase() ?? "";
}

function truthyEnv(value: string | undefined): boolean {
  return value !== undefined && /^(?:1|true|yes)$/i.test(value.trim());
}

/**
 * Compute the daemon's current opaque account/endpoint provenance for a given offline `LlmRunnerId`.
 * Recomputed before execution and compared against the provenance stamped at Reply verification
 * so any account, transport, proxy, or endpoint change invalidates the match and falls back locally.
 */
export function currentRunnerProvenance(
  runner: LlmRunnerId,
  env: NodeJS.ProcessEnv = process.env,
  geminiTransport?: string,
): { provenanceKey: string; providerLabel: string; endpointHash: string } {
  switch (runner) {
    case "claude": {
      const bedrock = truthyEnv(env.CLAUDE_CODE_USE_BEDROCK) ? "bedrock" : "";
      const vertex = truthyEnv(env.CLAUDE_CODE_USE_VERTEX) ? "vertex" : "";
      const foundry = truthyEnv(env.CLAUDE_CODE_USE_FOUNDRY) ? "foundry" : "";
      const baseUrl = normalizeEndpoint(env.ANTHROPIC_BASE_URL || env.ANTHROPIC_FOUNDRY_BASE_URL);
      const endpointHash = optionalHash(baseUrl);
      const configDirHash = optionalHash(env.CLAUDE_CONFIG_DIR);
      const apiKeyHash = optionalHash(env.ANTHROPIC_API_KEY);
      const authTokenHash = optionalHash(env.ANTHROPIC_AUTH_TOKEN);
      const vertexProjectHash = optionalHash(env.ANTHROPIC_VERTEX_PROJECT_ID);
      const provenanceKey = opaqueProvenanceKey([
        "claude",
        bedrock,
        vertex,
        foundry,
        endpointHash,
        configDirHash,
        apiKeyHash,
        authTokenHash,
        vertexProjectHash,
      ]);
      return { provenanceKey, providerLabel: "Claude Code", endpointHash };
    }
    case "codex": {
      const baseUrl = normalizeEndpoint(env.OPENAI_BASE_URL);
      const endpointHash = optionalHash(baseUrl);
      const codexHomeHash = optionalHash(env.CODEX_HOME);
      const apiKeyHash = optionalHash(env.OPENAI_API_KEY);
      const provenanceKey = opaqueProvenanceKey([
        "codex",
        endpointHash,
        codexHomeHash,
        apiKeyHash,
      ]);
      return { provenanceKey, providerLabel: "Codex", endpointHash };
    }
    case "gemini": {
      const envTransport = env[GEMINI_TRANSPORT_ENV]?.trim() ?? "";
      const transport = geminiTransport && isGeminiTransport(geminiTransport)
        ? geminiTransport
        : isGeminiTransport(envTransport)
          ? envTransport
          : DEFAULT_GEMINI_TRANSPORT;
      const vertex = truthyEnv(env.GOOGLE_GENAI_USE_VERTEXAI) ? "vertex" : "";
      const projectHash = optionalHash(env.GOOGLE_CLOUD_PROJECT);
      const locationHash = optionalHash(env.GOOGLE_CLOUD_LOCATION);
      const apiKeyHash = optionalHash(env.GEMINI_API_KEY || env.GOOGLE_API_KEY);
      const provenanceKey = opaqueProvenanceKey([
        "gemini",
        transport,
        vertex,
        projectHash,
        locationHash,
        apiKeyHash,
      ]);
      return { provenanceKey, providerLabel: "Gemini", endpointHash: optionalHash(vertex ? `${env.GOOGLE_CLOUD_PROJECT ?? ""}/${env.GOOGLE_CLOUD_LOCATION ?? ""}` : "") };
    }
  }
}

const CLAUDE_MODEL_RE = /^(?:claude[-_/]|anthropic\.claude)/iu;
const OPENAI_MODEL_RE = /^(?:gpt-|o[1-9](?:$|[-.])|codex[-_])/iu;
const GEMINI_MODEL_RE = /^(?:gemini[-_]|models\/gemini[-_])/iu;

function normalizeProviderToken(raw: string | null | undefined): string {
  return raw?.trim().toLowerCase() ?? "";
}

function generationEndpointMismatch(
  generation: ReplyGenerationEvidence | null,
  expectedBaseUrl: string | undefined,
): boolean {
  if (!generation?.endpoint) return false;
  return normalizeEndpoint(generation.endpoint) !== normalizeEndpoint(expectedBaseUrl);
}

const PROVIDER_AUTH_ENV_NAMES: Record<LlmRunnerId, ReadonlySet<string>> = {
  claude: new Set([
    "CLAUDE_CONFIG_DIR",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_FOUNDRY_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "ANTHROPIC_VERTEX_PROJECT_ID",
  ]),
  codex: new Set([
    "CODEX_HOME",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_ORG_ID",
    "OPENAI_PROJECT",
  ]),
  gemini: new Set([
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_GEMINI_BASE_URL",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
  ]),
};

/**
 * True when saved agent-environment names include any provider auth, config-dir, or endpoint
 * override for `runner`. Launched SDK sessions receive those overrides via `namedEnvironment`,
 * whereas daemon one-shot runners read only the daemon's own `process.env`, so account/endpoint
 * equivalence cannot be proven while such an override is configured.
 */
export function hasProviderAgentEnvOverride(
  runner: LlmRunnerId,
  agentEnvNames: readonly string[] | undefined,
): boolean {
  if (!agentEnvNames || agentEnvNames.length === 0) return false;
  const watched = PROVIDER_AUTH_ENV_NAMES[runner];
  return agentEnvNames.some((name) => watched.has(name.trim()));
}

/** Claude harness: verifies a daemon-managed SDK session's final was served by Claude on the daemon's own account/endpoint. */
export const claudeReplyProvider: ReplyProviderSpec = {
  resolve(context: ReplyProviderContext): VerifiedReplyProvider | null {
    if (context.mixedProviders) return null;
    if (context.session.runtime !== "sdk") return null;
    if (hasProviderAgentEnvOverride("claude", context.agentEnvNames)) return null;
    const gen = context.generation;
    if (!gen) return null;
    const provider = normalizeProviderToken(gen.provider);
    if (provider && provider !== "anthropic" && provider !== "claude") return null;
    const model = gen.model?.trim() ?? "";
    if (!model || !CLAUDE_MODEL_RE.test(model)) return null;
    if (generationEndpointMismatch(gen, context.env.ANTHROPIC_BASE_URL || context.env.ANTHROPIC_FOUNDRY_BASE_URL)) {
      return null;
    }
    const scope = currentRunnerProvenance("claude", context.env);
    return {
      runner: "claude",
      provenanceKey: scope.provenanceKey,
      providerLabel: scope.providerLabel,
    };
  },
};

/** Codex harness: verifies a daemon-managed SDK session's final was served by OpenAI/Codex on the daemon's own account/endpoint. */
export const codexReplyProvider: ReplyProviderSpec = {
  resolve(context: ReplyProviderContext): VerifiedReplyProvider | null {
    if (context.mixedProviders) return null;
    if (context.session.runtime !== "sdk") return null;
    if (hasProviderAgentEnvOverride("codex", context.agentEnvNames)) return null;
    const gen = context.generation;
    if (!gen) return null;
    const provider = normalizeProviderToken(gen.provider);
    // Reject custom/third-party model_provider values (e.g. ollama, openrouter, local-proxy).
    if (provider && provider !== "openai" && provider !== "codex") return null;
    const model = gen.model?.trim() ?? "";
    if (!provider && (!model || !OPENAI_MODEL_RE.test(model))) return null;
    if (model && !OPENAI_MODEL_RE.test(model)) return null;
    if (generationEndpointMismatch(gen, context.env.OPENAI_BASE_URL)) {
      return null;
    }
    const scope = currentRunnerProvenance("codex", context.env);
    return {
      runner: "codex",
      provenanceKey: scope.provenanceKey,
      providerLabel: scope.providerLabel,
    };
  },
};

/** Gemini harness: verifies a daemon-managed SDK session's final was served by Gemini on the daemon's own transport/account. */
export const geminiReplyProvider: ReplyProviderSpec = {
  resolve(context: ReplyProviderContext): VerifiedReplyProvider | null {
    if (context.mixedProviders) return null;
    if (context.session.runtime !== "sdk") return null;
    if (hasProviderAgentEnvOverride("gemini", context.agentEnvNames)) return null;
    const gen = context.generation;
    if (!gen) return null;
    const provider = normalizeProviderToken(gen.provider);
    if (provider && provider !== "google" && provider !== "gemini") return null;
    const model = gen.model?.trim() ?? "";
    if (!provider && (!model || !GEMINI_MODEL_RE.test(model))) return null;
    if (model && !GEMINI_MODEL_RE.test(model)) return null;
    const scope = currentRunnerProvenance("gemini", context.env, context.geminiTransport);
    return {
      runner: "gemini",
      provenanceKey: scope.provenanceKey,
      providerLabel: scope.providerLabel,
    };
  },
};

/**
 * Pi harness: Pi manages its own auth store (`~/.pi/agent/auth.json`, OAuth, and custom provider
 * routing) independently of the daemon's Claude/Codex/Gemini runners, so daemon env keys cannot
 * prove Pi authenticated against the same account or endpoint. Always fail closed to Local preview.
 */
export const piReplyProvider: ReplyProviderSpec = {
  resolve(): VerifiedReplyProvider | null {
    return null;
  },
};

/** Resolve verified reply provider provenance through the session's harness capability. */
export function resolveSessionReplyProvider(
  harnessReplyProvider: ReplyProviderSpec | null,
  session: Pick<Session, "id" | "agent" | "runtime">,
  generation: ReplyGenerationEvidence | null,
  mixedProviders: boolean,
  env: NodeJS.ProcessEnv = process.env,
  geminiTransport?: string,
  agentEnvNames?: readonly string[],
): VerifiedReplyProvider | null {
  if (!harnessReplyProvider) return null;
  return harnessReplyProvider.resolve({ session, generation, mixedProviders, env, geminiTransport, agentEnvNames });
}
