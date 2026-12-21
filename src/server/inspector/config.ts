import { existsSync } from "node:fs";
import { GEMINI_INTEGRATION_FLAG_ID, LOCAL_INSPECTOR_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { normalizeHarnessModelSelection } from "@shared/harness-capabilities.ts";
import type { InspectorPr, LocalReviewCapability, ThinkingLevel } from "@shared/types.ts";
import {
  isRepositoryReviewProvider,
  type RepositoryCapabilityReason,
  type WorkloadProvider,
} from "@shared/repository-access.ts";
import { persistConfigPatch } from "../config-patch-storage.ts";
import { getAppConfig } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { envVar } from "@shared/harness-runtime.mjs";
import { INSPECTOR_MODEL_ENV, inspectorEffortChoice, resolveInspectorModel } from "@shared/inspector.ts";
import type { InspectorCall, ResolvedInspectorModel } from "@shared/inspector.ts";
import { AGY_MODEL_CATALOG, providerOwningModel } from "@shared/model.ts";
import { honourStoredLlmRunner, resolveLlmEffort } from "@shared/llm.ts";
import type { GeminiTransport, ResolvedLlmRunner } from "@shared/llm.ts";
import { InspectorConfigSchema } from "@shared/protocol.ts";
import type { InspectorConfig, InspectorConfigPatch } from "@shared/protocol.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { executableChildEnv, locateExecutable } from "../executables/locator.ts";
import { AgyVersionError, requireAgyVersion } from "../agy/version.ts";
import {
  AGY_NOT_INSTALLED_REMEDY,
  AGY_QUOTA_REMEDY,
  AGY_SIGNED_OUT_REMEDY,
  AGY_TOO_OLD_REMEDY,
  classifyGeminiFailure,
  geminiFailureRemedy,
  type GeminiFailureKind,
} from "../harness/gemini/auth-diagnosis.ts";
import {
  clearGeminiAuthState,
  geminiSdkCredentialDigest,
  getGeminiAuthState,
  recordGeminiAuthFailure,
  recordGeminiAuthVerified,
  type GeminiAuthFailureKind,
} from "../llm/gemini-auth-state.ts";
import { geminiGenAiAuth, GEMINI_SDK_NO_CREDENTIAL } from "../llm/gemini-sdk.ts";
import { geminiTransportChoice, liveLlmRunnerAvailable, llmRunnerChoice } from "../llm/config.ts";
import { codexProviderModelIds, ensureProviderModelCatalog } from "../harness/model-catalog-service.ts";
import { isGeminiLocalInspectorActive } from "../workflows/persona-workload/contracts.ts";

export {
  clearGeminiAuthState,
  geminiSdkCredentialDigest,
  recordGeminiAuthFailure,
  recordGeminiAuthVerified,
  type GeminiAuthFailureKind,
};

// The Inspector's config: a schema-validated blob over the `app_config` KV, so a new
// key needs no migration - Zod's defaults are applied on every read, and a blob written
// by an older build gains new fields for free.

const CONFIG_ENTRY = APP_CONFIG_ENTRIES.inspector;

/** Read saved settings, including the defaults written when a new installation starts. */
function storedInspectorConfig(): InspectorConfig {
  const parsed = InspectorConfigSchema.safeParse(getAppConfig(CONFIG_ENTRY) ?? {});
  return parsed.success ? parsed.data : InspectorConfigSchema.parse({});
}

export function getInspectorConfig(): InspectorConfig {
  const cfg = storedInspectorConfig();
  return featureEnabled(LOCAL_INSPECTOR_FLAG_ID) ? cfg : { ...cfg, localReview: false };
}

/** Merge a patch over the current config, persist, and return the result. */
export function setInspectorConfig(patch: InspectorConfigPatch): InspectorConfig {
  const cur = storedInspectorConfig();
  const writablePatch = { ...patch };
  if (!featureEnabled(LOCAL_INSPECTOR_FLAG_ID)) delete writablePatch.localReview;
  const next = InspectorConfigSchema.parse({ ...cur, ...writablePatch, ...pinInspectorProvider(cur, writablePatch) });
  persistConfigPatch(CONFIG_ENTRY, cur, next, writablePatch);
  if (cur.runner !== next.runner) clearGeminiAuthState();
  return getInspectorConfig();
}

/**
 * Record a provider when a model is saved with none of its own - the `foreman` blob's
 * `pinRoleProviders` rule, for the one slot this blob owns.
 *
 * Without it the Inspector is the asymmetric case: a Claude model chosen while its provider
 * was inherited stores only half a pair, and the missing half is then whatever the app-wide
 * ladder resolves to later. Move the app-wide radio to Codex and the review call is a Codex
 * provider holding a Claude model id - and this is the call that writes where other people
 * read. Resolution refuses that pair, so nothing incompatible is ever spawned; pinning is
 * what stops the operator's actual choice from being the thing thrown away.
 *
 * Only writes that TOUCH the model pin, so an unrelated `enabled` or `mode` change never
 * converts an inheriting slot into a pinned one - the same restriction, for the same reason,
 * that `pinRoleProviders` applies.
 */
function pinInspectorProvider(
  before: InspectorConfig,
  patch: InspectorConfigPatch,
): Partial<InspectorConfig> {
  if (!Object.prototype.hasOwnProperty.call(patch, "model")) return {};
  const merged = { ...before, ...patch };
  const model = merged.model?.trim() ?? "";
  if (!model) return {};
  // An explicit provider always wins: one already stored, or one this same patch names.
  if (merged.runner?.trim()) return {};
  // The provider the model POSITIVELY belongs to, else the one in force before this write -
  // a custom or newly released id belongs to nobody the catalog knows, and the provider the
  // operator was looking at when they picked it is the only evidence there is.
  return { runner: providerOwningModel(model) ?? inspectorRunner(before).id };
}

/**
 * What the Inspector will spawn with, and which layer chose it.
 *
 * Here rather than in the worker because the ROUTE needs it too - the settings panel
 * cannot resolve the env layer itself - and a status route reaching into the worker to
 * ask would make the review loop a dependency of rendering a text box. The env lookup is
 * this side of the shared/server line for the usual reason: `envVar` reads `node:os`.
 *
 * Resolved per call, never captured: the config is editable at runtime through
 * `PUT /api/inspector/config`, and a value read at module load would need a restart.
 */
export function inspectorModel(
  cfg: InspectorConfig = getInspectorConfig(),
  runner = inspectorRunner(cfg).id,
): ResolvedInspectorModel {
  return resolveInspectorModel(cfg, envVar(INSPECTOR_MODEL_ENV), runner, codexProviderModelIds());
}

/**
 * What one Inspector call spawns with.
 *
 * `call` matters only for effort. The operator's saved effort wins; with none saved the call
 * takes its shipped default (`inspectorEffortChoice`). Either way the level is passed only when
 * the provider offers it for the resolved model.
 */
export function inspectorExecution(
  cfg: InspectorConfig = getInspectorConfig(),
  call: InspectorCall = "review",
) {
  const runner = inspectorRunner(cfg);
  const model = inspectorModel(cfg, runner.id);
  const effort =
    resolveLlmEffort(runner.id, model.id, inspectorEffortChoice(cfg.effort, call)).level ?? undefined;
  return { runner, model, effort };
}

export async function liveInspectorExecution(cfg: InspectorConfig = getInspectorConfig(), call: InspectorCall = "review") {
  await ensureProviderModelCatalog(inspectorRunner(cfg).id);
  return inspectorExecution(cfg, call);
}

/**
 * Which provider the Inspector spawns through, and which layer chose it.
 *
 * Two rungs: the Inspector's own choice, then the app-wide ladder. This used to bottom out
 * at a literal `"claude"`, which is not the same thing at all - it made the Inspector the one
 * subsystem in the app that ignored `MISSION_LLM_RUNNER` and the app-wide setting whenever
 * its own provider was unset. An operator who had pinned the whole app to a provider got a
 * Claude review anyway, with nothing on screen saying so.
 *
 * An unreadable stored id is reported through `unknown` and then inherits, exactly as
 * `llmJobRunner` and `resolveForemanRunner` do: a silent replacement reads back as the
 * operator's own pick.
 *
 * Resolved per call, never captured - the config is editable at runtime through
 * `PUT /api/inspector/config`, and a value read at module load would need a restart.
 */
export function inspectorRunner(cfg: InspectorConfig = getInspectorConfig()): ResolvedLlmRunner {
  const asked = cfg.runner?.trim() ?? "";
  if (!asked) return llmRunnerChoice();
  return honourStoredLlmRunner(asked, "config", liveLlmRunnerAvailable, () => llmRunnerChoice());
}
export function inspectorCheckout(pr: Pick<InspectorPr, "cwd" | "repoRoot">): string | null {
  if (pr.cwd && existsSync(pr.cwd)) return pr.cwd;
  if (pr.repoRoot && existsSync(pr.repoRoot)) return pr.repoRoot;
  return null;
}

function ensureSentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function geminiAuthFailureRemedy(kind: GeminiFailureKind | undefined): string {
  switch (kind) {
    case "interactive-prompt":
    case "unsupported-account":
    case "signed-out":
    case "authentication":
      return geminiFailureRemedy(kind) ?? AGY_SIGNED_OUT_REMEDY;
    default:
      return AGY_SIGNED_OUT_REMEDY;
  }
}

export interface ResolveLocalInspectorCapabilityOptions {
  cfg?: InspectorConfig;
  execution?: {
    runner: ResolvedLlmRunner;
    model: ResolvedInspectorModel;
    effort?: ThinkingLevel;
  };
  transport?: GeminiTransport;
  /** Zero-token cached Antigravity model ids (from `HarnessModelCatalogService.cachedModelIds("gemini")`). */
  offeredAgyModelIds?: readonly string[];
  env?: NodeJS.ProcessEnv;
  active?: boolean;
  locateAgy?: () => Promise<{ path: string } | null>;
  checkAgyVersion?: (binary: string) => Promise<string>;
}

/**
 * Read-only readiness projection for Local Inspector, shared between workflow preflight
 * diagnostics and Settings status views. Never invokes a model or spends tokens.
 */
export async function resolveLocalInspectorCapability(
  options: ResolveLocalInspectorCapabilityOptions = {},
): Promise<LocalReviewCapability> {
  const execution = options.execution ?? inspectorExecution(options.cfg ?? getInspectorConfig(), "review");
  const { runner, model, effort } = execution;

  if (runner.unknown) {
    if (runner.unknown === "gemini" && !featureEnabled(GEMINI_INTEGRATION_FLAG_ID)) {
      return {
        status: "unavailable",
        transport: null,
        authState: "not_applicable",
        blocksExecution: true,
        message: "Local Inspector is configured to use Gemini, but the Gemini integration preview is switched off.",
        detail: "Enable Gemini integration in Settings > Feature flags, or choose Claude Code or Codex for the Inspector in Settings > Models.",
      };
    }
    return {
      status: "unavailable",
      transport: null,
      authState: "not_applicable",
      blocksExecution: true,
      message: `Local Inspector is configured to use an unavailable provider ("${runner.unknown}").`,
      detail: "Choose Claude Code or Codex for the Inspector in Settings > Models.",
    };
  }

  const provider = runner.id;
  if (!isRepositoryReviewProvider(provider, "inspector_review")) {
    return {
      status: "unavailable",
      transport: null,
      authState: "not_applicable",
      blocksExecution: true,
      message: `Local Inspector cannot run on provider "${provider}".`,
      detail: "Choose Claude Code or Codex for the Inspector in Settings > Models.",
    };
  }
  if (provider !== "gemini") {
    return {
      status: "ready",
      transport: null,
      authState: "not_applicable",
      blocksExecution: false,
      message: null,
      detail: null,
    };
  }

  const transport = options.transport ?? geminiTransportChoice();
  const active = options.active ?? isGeminiLocalInspectorActive(options.env ?? process.env);
  if (!active) {
    const label = transport === "sdk" ? "Gen AI SDK" : "Antigravity CLI headless";
    return {
      status: "unavailable",
      transport,
      authState: "not_applicable",
      blocksExecution: true,
      message: `Local Inspector does not yet support Gemini (${label} transport) in this build.`,
      detail: "Choose Claude Code or Codex for the Inspector in Settings > Models.",
    };
  }

  if (transport === "sdk") {
    const sdkEnv = options.env ?? executableChildEnv(process.env);
    const auth = geminiGenAiAuth(sdkEnv);
    if (!auth) {
      return {
        status: "unavailable",
        transport: "sdk",
        authState: "missing",
        blocksExecution: true,
        message: GEMINI_SDK_NO_CREDENTIAL,
        detail: "Set GEMINI_API_KEY (or Vertex AI credentials) in Mission Control's environment, switch the Gemini transport to headless, or choose Claude Code or Codex for the Inspector in Settings > Models.",
      };
    }
    const digest = geminiSdkCredentialDigest(auth, sdkEnv);
    const entry = getGeminiAuthState("sdk");
    if (entry?.state === "failed" && entry.credentialDigest === digest) {
      return {
        status: "unavailable",
        transport: "sdk",
        authState: "missing",
        blocksExecution: false,
        message: ensureSentence(entry.message || "Gemini SDK rejected the configured credentials."),
        detail: "Update GEMINI_API_KEY (or Vertex AI credentials) in Mission Control's environment, or switch providers in Settings > Models. Retrying a review after updating credentials re-verifies automatically.",
      };
    }
    if (entry?.state === "verified" && entry.credentialDigest === digest) {
      return {
        status: "ready",
        transport: "sdk",
        authState: "verified",
        blocksExecution: false,
        message: null,
        detail: null,
      };
    }
    return {
      status: "ready",
      transport: "sdk",
      authState: "unverified",
      blocksExecution: false,
      message: null,
      detail: "Gemini SDK credentials are configured and will be verified on the first Local Inspector review run.",
    };
  }

  // Headless (`agy acp`) transport readiness.
  const agy = await (options.locateAgy ?? (() => locateExecutable("agy")))();
  if (!agy) {
    return {
      status: "unavailable",
      transport: "headless",
      authState: "missing",
      blocksExecution: true,
      message: "Local Inspector on Gemini (headless transport) requires the Antigravity CLI (agy).",
      detail: `${AGY_NOT_INSTALLED_REMEDY}. Or switch the Gemini transport to sdk or choose Claude Code or Codex in Settings > Models.`,
    };
  }
  try {
    await (options.checkAgyVersion ?? ((binary: string) => requireAgyVersion(binary)))(agy.path);
  } catch (error) {
    return {
      status: "unavailable",
      transport: "headless",
      authState: "not_applicable",
      blocksExecution: true,
      message: error instanceof AgyVersionError
        ? error.message
        : "Local Inspector could not verify the Antigravity CLI (agy) version.",
      detail: `${AGY_TOO_OLD_REMEDY}. Or switch the Gemini transport to sdk or choose Claude Code or Codex in Settings > Models.`,
    };
  }

  const entry = getGeminiAuthState("headless");
  if (entry?.state === "failed") {
    return {
      status: "unavailable",
      transport: "headless",
      authState: "missing",
      blocksExecution: false,
      message: ensureSentence(geminiAuthFailureRemedy(entry.kind)),
      detail: "Running another Local Inspector review after signing in re-verifies Antigravity automatically.",
    };
  }

  const authState = entry?.state === "verified" ? "verified" : "unverified";
  const normalizedModel = normalizeHarnessModelSelection("gemini", model.id, effort ?? null).model ?? model.id;
  const offered = options.offeredAgyModelIds ?? [];
  if (offered.length > 0) {
    if (offered.includes(normalizedModel)) {
      return {
        status: "ready",
        transport: "headless",
        authState,
        blocksExecution: false,
        message: null,
        detail: authState === "unverified"
          ? "Antigravity CLI is installed and will verify sign-in on the first Local Inspector review run."
          : null,
      };
    }
    return {
      status: "warning",
      transport: "headless",
      authState,
      blocksExecution: false,
      message: `Antigravity CLI does not offer "${normalizedModel}" on this account; Local Inspector will fall back to the account's default model.`,
      detail: "Actual model usage will be recorded on the review. Choose an offered Antigravity model or switch to the Gemini SDK transport in Settings > Models to pin this model.",
    };
  }

  const shippedOnAgy = AGY_MODEL_CATALOG.some((choice) => choice.id === normalizedModel);
  if (!shippedOnAgy) {
    return {
      status: "warning",
      transport: "headless",
      authState,
      blocksExecution: false,
      message: `Model "${normalizedModel}" is not a shipped Antigravity CLI model; Local Inspector will fall back to the account's default model on the headless transport.`,
      detail: "Actual model usage will be recorded on the review. Switch to the Gemini SDK transport or choose a different provider in Settings > Models if you need this exact model.",
    };
  }

  return {
    status: "warning",
    transport: "headless",
    authState,
    blocksExecution: false,
    message: `The account's offered Antigravity model list is not yet cached; Local Inspector may fall back to the account's default model if this account does not offer "${normalizedModel}".`,
    detail: "Model availability updates automatically once Antigravity discovers your account's models.",
  };
}

/** Combine a blocking `LocalReviewCapability` into one actionable daemon-authored sentence. */
export function formatLocalReviewCapabilityDiagnostic(capability: LocalReviewCapability): string {
  return [capability.message, capability.detail]
    .filter((part): part is string => Boolean(part && part.trim()))
    .map(ensureSentence)
    .join(" ");
}

/** Daemon-authored capability diagnostic for runtime `capability_mismatch` workload failures. */
export function localInspectorCapabilityDiagnostic(
  reason: RepositoryCapabilityReason | undefined,
  provider: WorkloadProvider,
  transport?: GeminiTransport | null,
): string {
  const transportLabel = provider === "gemini"
    ? ` (${(transport ?? "headless") === "sdk" ? "Gen AI SDK" : "Antigravity CLI headless"} transport)`
    : "";
  switch (reason) {
    case "missing_binary":
      if (provider === "gemini") {
        return `Local Inspector on Gemini${transportLabel} requires the Antigravity CLI (agy). ${AGY_NOT_INSTALLED_REMEDY}. Or switch the Gemini transport to sdk or choose Claude Code or Codex in Settings > Models.`;
      }
      return `Local Inspector could not find the ${provider} CLI binary. Install it or choose another provider in Settings > Models.`;
    case "unverified_build":
      if (provider === "gemini") {
        return `Local Inspector on Gemini${transportLabel} requires a newer Antigravity CLI (agy). ${AGY_TOO_OLD_REMEDY}. Or switch the Gemini transport to sdk or choose Claude Code or Codex in Settings > Models.`;
      }
      return `Local Inspector requires a newer ${provider} CLI version. Update it or choose another provider in Settings > Models.`;
    case "unsupported_transport":
      return `Local Inspector does not support ${provider === "gemini" ? `Gemini${transportLabel}` : provider} in this build. Choose Claude Code or Codex for the Inspector in Settings > Models.`;
    case "unsupported_provider":
      return `Local Inspector cannot run on provider "${provider}". Choose Claude Code or Codex for the Inspector in Settings > Models.`;
    case "unsupported_purpose":
      return `Local Inspector rejected the workload purpose for ${provider}. Choose Claude Code or Codex for the Inspector in Settings > Models.`;
    case "tool_inventory":
      return `Local Inspector refused ${provider}${transportLabel} because its tool or MCP inventory did not match the read-only repository policy. Check your CLI setup or choose another provider in Settings > Models.`;
    case "unsupported_effort":
      return `Local Inspector refused ${provider}${transportLabel} because the configured reasoning effort is unsupported. Adjust effort or model in Settings > Models.`;
    default:
      return `Local Inspector cannot run with the configured ${provider}${transportLabel} setup. Check Settings > Models.`;
  }
}

/** Daemon-authored authentication repair guidance for Gemini Local Inspector failures. */
export function localInspectorGeminiAuthDiagnostic(
  transport: GeminiTransport | undefined,
  error: unknown,
): string {
  if (transport === "sdk") {
    return "Gemini SDK authentication failed. Verify GEMINI_API_KEY (or Vertex AI credentials) in Mission Control's environment, or switch the Gemini transport to headless or choose another provider in Settings > Models, then retry.";
  }
  const classified = classifyGeminiFailure(error);
  const remedy = geminiAuthFailureRemedy(classified.kind);
  return `${ensureSentence(remedy)} Or switch to the Gemini SDK transport or choose Claude Code or Codex in Settings > Models.`;
}

/** Daemon-authored quota exhaustion guidance for Local Inspector failures. */
export function localInspectorQuotaDiagnostic(
  provider: WorkloadProvider,
  transport: GeminiTransport | undefined,
  resetAt?: number,
): string {
  const resetHint = resetAt && Number.isFinite(resetAt)
    ? ` Quota resets around ${new Date(resetAt).toISOString()}.`
    : "";
  if (provider === "gemini") {
    if (transport === "sdk") {
      return `Gemini API quota is exhausted for this review.${resetHint} Check API billing and quota limits, or choose another model or provider in Settings > Models, then submit again.`;
    }
    return `Antigravity quota is exhausted for this review.${resetHint} ${AGY_QUOTA_REMEDY}. Or switch to the Gemini SDK transport or choose another provider in Settings > Models.`;
  }
  return `Provider quota is exhausted for this review.${resetHint} Check provider quota and submit again.`;
}

/**
 * Staged-accurate refusal message for repository-reading Personas (`repositoryAccess: "read"`).
 * While `isGeminiLocalInspectorActive()` is `false` (Phases 2-4), never claims Gemini Local
 * Inspector is already active.
 */
export function personaRepositoryProviderRefusal(active: boolean = isGeminiLocalInspectorActive()): string {
  if (!active) {
    return "This Persona reads the repository, which currently requires Claude Code or Codex. Choose Claude Code or Codex for this Persona in Settings > Models or on the Persona.";
  }
  return "Repository-reading Personas currently require Claude Code or Codex (Gemini is supported for Local Inspector reviews only). Choose Claude Code or Codex for this Persona in Settings > Models or on the Persona.";
}
