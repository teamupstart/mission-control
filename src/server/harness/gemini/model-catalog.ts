import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  HARNESS_MODEL_CATALOG_LIMITS,
  ModelIdSchema,
  type HarnessModelCatalogChoice,
  type HarnessModelCatalogProblem,
} from "@shared/protocol.ts";
import { MODEL_CATALOG, modelLabel } from "@shared/model.ts";
import type { ModelCatalogDiscoveryResult } from "../types.ts";
import { agentSubprocessEnv, cleanupAgentSubprocessEnv } from "../../agent-subprocess-env.ts";
import { resolveBinPath, run, type RunResult } from "../../util/exec.ts";

export const GEMINI_MODEL_CATALOG_BOUNDS = {
  timeoutMs: 10_000,
  maxBuffer: 64 * 1024,
  rows: HARNESS_MODEL_CATALOG_LIMITS.choices,
} as const;

export interface GeminiModelCatalogDeps {
  resolve?: (executable: string) => Promise<string | null>;
  exec?: (
    executable: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxBuffer: number },
  ) => Promise<RunResult>;
  env?: () => NodeJS.ProcessEnv;
  bounds?: Partial<typeof GEMINI_MODEL_CATALOG_BOUNDS>;
  signal?: AbortSignal;
}

function failure(problem: HarnessModelCatalogProblem): ModelCatalogDiscoveryResult {
  return { ok: false, problem };
}

function geminiConfigDir(env: NodeJS.ProcessEnv): string {
  const configured = env.GEMINI_CLI_HOME?.trim();
  const base = configured
    ? configured.replace(/^~(?=$|[/\\])/, homedir())
    : env.HOME?.trim() || homedir();
  return join(base, ".gemini");
}

function readGeminiSettings(configDir: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function hasGeminiCredentials(env: NodeJS.ProcessEnv, configDir: string, settings: Record<string, unknown> | null): boolean {
  if (
    env.GEMINI_API_KEY?.trim() ||
    env.GOOGLE_API_KEY?.trim() ||
    env.GOOGLE_APPLICATION_CREDENTIALS?.trim() ||
    env.GOOGLE_GENAI_USE_VERTEXAI?.trim()
  ) {
    return true;
  }
  if (existsSync(join(configDir, "oauth_creds.json")) || existsSync(join(configDir, "google_accounts.json"))) {
    return true;
  }
  const security = settings?.security;
  const auth = security && typeof security === "object" && !Array.isArray(security)
    ? (security as Record<string, unknown>).auth
    : undefined;
  if (auth && typeof auth === "object" && !Array.isArray(auth)) {
    const selected = (auth as Record<string, unknown>).selectedType;
    if (typeof selected === "string" && selected.trim()) return true;
  }
  if (typeof settings?.selectedAuthType === "string" && settings.selectedAuthType.trim()) {
    return true;
  }
  return false;
}

function configuredGeminiModel(settings: Record<string, unknown> | null): string | null {
  if (!settings) return null;
  const model = settings.model;
  let candidate: unknown = null;
  if (typeof model === "string") candidate = model;
  else if (model && typeof model === "object" && !Array.isArray(model)) {
    candidate = (model as Record<string, unknown>).name;
  }
  if (typeof candidate !== "string") return null;
  const id = candidate.trim();
  return id && ModelIdSchema.safeParse(id).success ? id : null;
}

/**
 * Prompt-free, zero-token Gemini CLI model catalog probe.
 *
 * Verifies the configured `gemini` binary runs (`--version`) through `ExecutableLocator` /
 * `resolveBinPath` and checks whether Google credentials or Gemini CLI sign-in are present
 * on this host. Returns `{ ok: false, problem: "unavailable" }` when signed out so the UI
 * renders `modelProviderSignIn`, and returns the shipped Gemini catalog (plus any valid
 * custom model configured in `~/.gemini/settings.json`) when signed in.
 */
export async function discoverGeminiModels(
  configuredExecutable: string,
  deps: GeminiModelCatalogDeps = {},
): Promise<ModelCatalogDiscoveryResult> {
  if (deps.signal?.aborted) return failure("process_failed");
  const bounds = { ...GEMINI_MODEL_CATALOG_BOUNDS, ...deps.bounds };

  let executable: string | null;
  try {
    executable = await (deps.resolve ?? resolveBinPath)(configuredExecutable);
  } catch {
    return failure("process_failed");
  }
  if (!executable || deps.signal?.aborted) return failure("process_failed");

  const baseEnv = deps.env ? deps.env() : process.env;
  const childEnv = agentSubprocessEnv(baseEnv);
  try {
    const result = await (deps.exec ?? run)(executable, ["--version"], {
      cwd: tmpdir(),
      env: childEnv,
      timeoutMs: bounds.timeoutMs,
      maxBuffer: bounds.maxBuffer,
    });
    if (deps.signal?.aborted) return failure("process_failed");
    if (result.outcomeUnknown) return failure("timeout");
    if (result.code !== 0) return failure("process_failed");
  } catch {
    return failure("process_failed");
  } finally {
    cleanupAgentSubprocessEnv(childEnv);
  }

  const configDir = geminiConfigDir(baseEnv);
  const settings = readGeminiSettings(configDir);
  if (!hasGeminiCredentials(baseEnv, configDir, settings)) {
    return failure("unavailable");
  }

  const choices: HarnessModelCatalogChoice[] = MODEL_CATALOG.gemini.map((entry) => ({
    ...entry,
    inputModes: [...entry.inputModes],
  }));
  const custom = configuredGeminiModel(settings);
  if (custom && !choices.some((choice) => choice.id === custom)) {
    choices.unshift({
      id: custom,
      label: modelLabel(custom) ?? custom,
      hint: "Configured in Gemini CLI settings",
      provider: null,
      contextWindow: 1_048_576,
      reasoning: true,
      inputModes: ["text", "image"],
    });
  }
  if (choices.length > bounds.rows) return failure("output_limit");
  return { ok: true, choices };
}
