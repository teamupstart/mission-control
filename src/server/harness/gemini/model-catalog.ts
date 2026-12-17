import { tmpdir } from "node:os";
import {
  HARNESS_MODEL_CATALOG_LIMITS,
  ModelIdSchema,
  type HarnessModelCatalogChoice,
  type HarnessModelCatalogProblem,
} from "@shared/protocol.ts";
import { AGY_MODEL_CATALOG, splitAgyModelId, stripAgyEffortLabel } from "@shared/model.ts";
import type { ModelCatalogDiscoveryResult } from "../types.ts";
import { agentSubprocessEnv, cleanupAgentSubprocessEnv } from "../../agent-subprocess-env.ts";
import { resolveBinPath, run, type RunResult } from "../../util/exec.ts";
import { agyContextWindowSize } from "./meta.ts";

// The Gemini harness's model catalog, read from the Antigravity CLI (`agy models`).
//
// `agy models` prints effort-suffixed variants (`gemini-4-neon-high\tGemini 4 Neon (High)`),
// while ACP selects the base model id (`gemini-4-neon`) and `thought_level` independently. We
// collapse effort-suffixed rows into their base model id and label in first-seen order so Gemini
// pickers match Claude and Codex (one model choice plus a separate Effort picker). `agy models`
// asks agy's backend for the account's list, so it fails when agy is signed out; it sends no
// prompt and spends no tokens. Its stdout is a "Fetching available models..." line, then one
// `<id>\t<name>` row per model.

export const AGY_MODEL_CATALOG_BOUNDS = {
  timeoutMs: 15_000,
  maxBuffer: 64 * 1024,
  rows: HARNESS_MODEL_CATALOG_LIMITS.choices,
} as const;

/**
 * agy's models as measured on 1.5.28 for a Google AI Pro account (spike answer 7), offered when
 * `agy models` cannot be asked. A session started on one of them still has agy's own refusal
 * if the account does not offer it. Shared with the browser (`AGY_MODEL_CATALOG`).
 */
export const AGY_SHIPPED_MODELS: readonly HarnessModelCatalogChoice[] = AGY_MODEL_CATALOG;

export interface AgyModelCatalogDeps {
  resolve?: (executable: string) => Promise<string | null>;
  exec?: (
    executable: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxBuffer: number },
  ) => Promise<RunResult>;
  env?: () => NodeJS.ProcessEnv;
  bounds?: Partial<typeof AGY_MODEL_CATALOG_BOUNDS>;
  signal?: AbortSignal;
}

function failure(problem: HarnessModelCatalogProblem): ModelCatalogDiscoveryResult {
  return { ok: false, problem };
}

/** One agy model as a catalog choice. The provider is agy's, so none is named. */
function agyChoice(id: string, label: string): HarnessModelCatalogChoice {
  return {
    id,
    label,
    hint: null,
    provider: null,
    contextWindow: agyContextWindowSize(id),
    reasoning: true,
    inputModes: ["text", "image"],
  };
}

/**
 * The `<id>\t<name>` rows `agy models` printed, collapsed to deduplicated base model ids without
 * effort suffixes, skipping its progress line and anything malformed.
 */
export function parseAgyModels(stdout: string): HarnessModelCatalogChoice[] {
  const seen = new Set<string>();
  const choices: HarnessModelCatalogChoice[] = [];
  for (const line of stdout.split("\n")) {
    const [rawId, rawName] = line.split("\t");
    const parsedId = rawId?.trim() ?? "";
    if (!parsedId || rawName === undefined || !ModelIdSchema.safeParse(parsedId).success) continue;
    const { baseId, effort } = splitAgyModelId(parsedId);
    if (!baseId || seen.has(baseId) || !ModelIdSchema.safeParse(baseId).success) continue;
    const label = stripAgyEffortLabel(rawName, effort).slice(0, HARNESS_MODEL_CATALOG_LIMITS.labelChars) || baseId;
    seen.add(baseId);
    choices.push(agyChoice(baseId, label));
  }
  return choices;
}

/** Signed-out agy says so on stdout or stderr; anything else is a failure to run. */
const SIGNED_OUT = /\bplease (?:sign|log) ?in\b|\bnot (?:signed|logged) in\b|\bauthentication required\b|\bunauthenticated\b/i;

/**
 * The account's models, from `agy models`. `unavailable` when agy is signed out, so the picker
 * shows `modelProviderSignIn`; `process_failed` when agy is missing or failed otherwise.
 */
export async function discoverAgyModels(
  configuredExecutable: string,
  deps: AgyModelCatalogDeps = {},
): Promise<ModelCatalogDiscoveryResult> {
  if (deps.signal?.aborted) return failure("process_failed");
  const bounds = { ...AGY_MODEL_CATALOG_BOUNDS, ...deps.bounds };

  let executable: string | null;
  try {
    executable = await (deps.resolve ?? resolveBinPath)(configuredExecutable);
  } catch {
    return failure("process_failed");
  }
  if (!executable || deps.signal?.aborted) return failure("process_failed");

  const baseEnv = deps.env ? deps.env() : process.env;
  const childEnv = agentSubprocessEnv(baseEnv);
  let result: RunResult;
  try {
    result = await (deps.exec ?? run)(executable, ["models"], {
      cwd: tmpdir(),
      env: childEnv,
      timeoutMs: bounds.timeoutMs,
      maxBuffer: bounds.maxBuffer,
    });
  } catch {
    return failure("process_failed");
  } finally {
    cleanupAgentSubprocessEnv(childEnv);
  }
  if (deps.signal?.aborted) return failure("process_failed");
  if (result.outcomeUnknown) return failure("timeout");
  if (result.overflowed) return failure("output_limit");
  if (result.code !== 0) {
    return failure(SIGNED_OUT.test(`${result.stdout}\n${result.stderr}`) ? "unavailable" : "process_failed");
  }
  const choices = parseAgyModels(result.stdout);
  if (choices.length === 0) return failure("process_failed");
  if (choices.length > bounds.rows) return failure("output_limit");
  return { ok: true, choices };
}
