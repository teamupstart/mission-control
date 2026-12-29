// Pure helpers for turning a raw model identifier into a friendly display name
// and inferring its context-window size, plus the shipped model catalog. Lives in
// `shared` because both the daemon (filling SessionMeta) and the web UI (the card's
// model pill and browser catalog fallback) need identical results. It is the single
// source of truth for how a model id like "claude-opus-4-8[1m]" becomes "Opus 4.8"
// + a 1M window, and for the rows available before or without live discovery.
//
// The only runtime import is `LLM_RUNNER_IDS`, a frozen tuple of string literals, so this
// stays free of behaviour at import time. `llm.ts` does not import back; the pairing guard
// below needs to enumerate the providers whose catalogs it compares.

import type { AgentType, ThinkingLevel } from "./types.ts";
import { LLM_RUNNER_IDS } from "./llm.ts";
import type { LlmRunnerId } from "./llm.ts";

/** Conservative context budget for an unknown model with no size hint. */
export const DEFAULT_CONTEXT_WINDOW = 200_000;
/** At or above this, a model is a "long context" (1M) variant. */
export const LONG_CONTEXT_THRESHOLD = 1_000_000;
/**
 * The standard context-window tiers a Claude model runs in, ascending. A session
 * is on exactly one of these; used to recover the real window when the id doesn't
 * carry a size marker (see `effectiveContextWindow`).
 */
export const CONTEXT_WINDOW_TIERS = [DEFAULT_CONTEXT_WINDOW, LONG_CONTEXT_THRESHOLD];

/**
 * Some model ids carry a delimited long-context marker (`[1m]`, `(1M)`) or a
 * trailing dated build (`-20251001`). Strip both so the name maps cleanly and the
 * window size is inferred separately.
 */
export function coreModelId(id: string): string {
  return id
    .replace(/^[a-z0-9-]+\//i, "") // provider prefix: openai/gpt-5.5 -> gpt-5.5 (Pi's qualified ids)
    .replace(/[[(]\s*\d+\s*[mk]\s*[\])]/i, "") // [1m], (200k)
    .replace(/-\d{6,}$/, "") // trailing YYYYMMDD build suffix
    .trim();
}

/**
 * Whether a billed model is the one that was asked for, and so ran at the requested effort.
 *
 * Claude also bills utility calls and subagents on other models, and nothing reports a level
 * for those. Ignores the long-context marker and build date, and accepts a bare family alias.
 */
export function isAskedModel(billed: string, asked: string | null | undefined): boolean {
  if (!asked) return false;
  const model = coreModelId(billed).toLowerCase();
  const wanted = coreModelId(asked).toLowerCase();
  return model === wanted || model.split("-").includes(wanted);
}

/** The effort one billed model ran at, or null when that was not recorded. */
export function billedEffort<Level>(billed: string, asked: {
  effort?: Level | null;
  model?: string | null;
  /** The run billed no other model, so this one ran at the level asked whatever name served it. */
  alone?: boolean;
}): Level | null {
  return asked.effort && (asked.alone || isAskedModel(billed, asked.model)) ? asked.effort : null;
}

/**
 * The model a live session runs, by the name its card shows: the model the session last reported,
 * else the one it was launched with. Null until either is known.
 */
export function sessionModelLabel(session: {
  meta: { model: string | null } | null;
  configuredModel?: string | null;
}): string | null {
  return session.meta?.model ?? modelLabel(session.configuredModel);
}

/**
 * Bare Claude family aliases accepted by Claude Code (`--model sonnet`, Agent SDK `model`).
 * Passing a family alias lets Claude Code resolve the latest model in that family at launch,
 * so a saved profile picks up newer releases automatically without a Mission Control change.
 */
export const CLAUDE_MODEL_FAMILIES = ["fable", "opus", "sonnet", "haiku"] as const;
export type ClaudeModelFamily = (typeof CLAUDE_MODEL_FAMILIES)[number];

/** Whether `id` is one of Claude Code's bare family aliases (`fable`, `opus`, `sonnet`, `haiku`). */
export function isClaudeModelFamily(id: string | null | undefined): id is ClaudeModelFamily {
  return typeof id === "string" && (CLAUDE_MODEL_FAMILIES as readonly string[]).includes(id.toLowerCase());
}

/**
 * Pickable Claude family-latest choices for surfaces (such as Residents) that follow the latest
 * model of a family rather than pinning one version. Order matches `MODEL_CATALOG.claude`.
 * Metadata fields stay null/empty here because a moving alias makes no static claim of its own;
 * `resolveResidentModelCatalog` inherits verified metadata from the newest catalog entry for each family.
 */
export const CLAUDE_FAMILY_MODEL_CHOICES: readonly ShippedHarnessModelChoice[] = [
  { id: "fable", label: "Fable (latest)", hint: "follows latest Fable", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
  { id: "opus", label: "Opus (latest)", hint: "follows latest Opus", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
  { id: "sonnet", label: "Sonnet (latest)", hint: "follows latest Sonnet", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
  { id: "haiku", label: "Haiku (latest)", hint: "follows latest Haiku", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
];

/** Family-latest choices keyed by harness so callers never branch on a concrete harness id. */
export const HARNESS_FAMILY_MODEL_CHOICES: Partial<Record<AgentType, readonly ShippedHarnessModelChoice[]>> = {
  claude: CLAUDE_FAMILY_MODEL_CHOICES,
};

/** Title-case a lowercase family token: "opus" -> "Opus". */
function cap(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

/**
 * Friendly model name for a raw id, or null when there's nothing to show.
 * Recognizes the Claude and GPT/o-series families; unknown ids fall back to a
 * lightly prettified form rather than being dropped, so a new model still reads
 * sensibly on the card.
 */
export function modelLabel(id: string | null | undefined): string | null {
  if (!id) return null;
  const core = coreModelId(id);
  if (!core) return null;

  // Bare Claude family alias: "sonnet" -> "Sonnet (latest)".
  if (isClaudeModelFamily(core)) {
    return `${cap(core.toLowerCase())} (latest)`;
  }

  // claude-opus-4-8 -> "Opus 4.8"; claude-sonnet-5 -> "Sonnet 5".
  const claude = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?/i.exec(core);
  if (claude) {
    const [, family, major, minor] = claude;
    const version = minor ? `${major}.${minor}` : major;
    return `${cap(family!.toLowerCase())} ${version}`;
  }

  // gpt-5-codex -> "GPT-5 Codex"; gpt-4o -> "GPT-4o"; gpt-5 -> "GPT-5".
  const gpt = /^gpt-([\w.]+)(?:-(\w+))?$/i.exec(core);
  if (gpt) {
    const [, ver, variant] = gpt;
    const base = `GPT-${ver}`;
    return variant ? `${base} ${cap(variant.toLowerCase())}` : base;
  }

  // o3 / o4-mini and other OpenAI reasoning ids read fine as-is.
  if (/^o\d/i.test(core)) return core;

  // gemini-2.5-pro -> "Gemini 2.5 Pro"; gemini-2.5-flash-lite -> "Gemini 2.5 Flash Lite";
  // gemini-3.1-pro-preview -> "Gemini 3.1 Pro Preview".
  const gemini = /^gemini-(\d+(?:\.\d+)?)(?:-(.+))?$/i.exec(core);
  if (gemini) {
    const [, ver, rest] = gemini;
    if (!rest) return `Gemini ${ver}`;
    const tail = rest
      .split(/[-_]/)
      .filter(Boolean)
      .map((w) => (/\d/.test(w) ? w : cap(w.toLowerCase())))
      .join(" ");
    return `Gemini ${ver} ${tail}`;
  }

  // Unknown: turn "some-new-model" into "Some New Model".
  return core
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => (/\d/.test(w) ? w : cap(w)))
    .join(" ");
}

// ---- the pickable model catalog (dispatch-time model selection) ----

/**
 * A model the operator can pick for a dispatched agent. `id` is passed verbatim to
 * the agent binary's `--model` flag; `label` is what the picker shows.
 */
export interface ModelChoice {
  id: string;
  label: string;
  /** One short line on when to reach for it, shown beside the label in the picker. */
  hint: string;
}

/** The input media a discovered model explicitly reports accepting. */
export const HARNESS_MODEL_INPUT_MODES = ["text", "image"] as const;
export type HarnessModelInputMode = (typeof HARNESS_MODEL_INPUT_MODES)[number];

/**
 * The browser-safe presentation record returned by the harness model-catalog API.
 *
 * This preserves the long-standing `ModelChoice` fields so existing synchronous picker
 * data remains structurally compatible while Phase 2 can use the additional live metadata.
 * Null means the harness did not make a trustworthy claim; an empty input list has the
 * same meaning for input media.
 */
export interface HarnessModelChoice extends Omit<ModelChoice, "hint"> {
  hint: string | null;
  provider: string | null;
  contextWindow: number | null;
  reasoning: boolean | null;
  inputModes: HarnessModelInputMode[];
}

/** Shipped rows retain the original non-null hint contract used by synchronous pickers. */
export interface ShippedHarnessModelChoice extends ModelChoice {
  provider: string | null;
  contextWindow: number | null;
  reasoning: boolean | null;
  inputModes: HarnessModelInputMode[];
}

/**
 * The models each harness offers, best-first.
 *
 * This is the shipped, synchronous catalog and the immediate/failure fallback while
 * each configured installation is queried through the daemon. Keeping it in shared code lets existing
 * render paths stay synchronous and keeps a missing or older Pi binary from blocking
 * dispatch. Browser pickers merge stored values through their catalog resolver;
 * synchronous callers can use `modelChoicesFor` for the same shipped-only behavior.
 *
 * Order matters: the picker renders it as written, so the most capable model per
 * harness leads. Ids only - no `[1m]` markers - because these are pasted onto a
 * command line (`ModelIdSchema` in protocol.ts enforces that shape).
 */
export const MODEL_CATALOG: Record<AgentType, readonly ShippedHarnessModelChoice[]> = {
  claude: [
    { id: "claude-fable-5-1", label: "Fable 5.1", hint: "most capable, hardest work", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "claude-opus-5-6", label: "Opus 5.6", hint: "strong all-rounder", provider: null, contextWindow: LONG_CONTEXT_THRESHOLD, reasoning: true, inputModes: ["text", "image"] },
    { id: "claude-opus-5-5", label: "Opus 5.5", hint: "strong all-rounder", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "claude-fable-5", label: "Fable 5", hint: "previous-generation Fable", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "claude-opus-5", label: "Opus 5", hint: "previous-generation Opus", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "claude-opus-4-8", label: "Opus 4.8", hint: "previous-generation Opus", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "claude-sonnet-5-6", label: "Sonnet 5.6", hint: "fast, balanced everyday work", provider: null, contextWindow: LONG_CONTEXT_THRESHOLD, reasoning: true, inputModes: ["text", "image"] },
    { id: "claude-sonnet-5-5", label: "Sonnet 5.5", hint: "near-Opus, cheaper", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "claude-sonnet-5", label: "Sonnet 5", hint: "previous-generation Sonnet", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "claude-haiku-5-5", label: "Haiku 5.5", hint: "fastest, simple tasks", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "claude-haiku-4-5", label: "Haiku 4.5", hint: "previous-generation Haiku", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
  ],
  codex: [
    { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", hint: "most capable, hardest end-to-end work", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", hint: "strong everyday workhorse", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", hint: "balanced agentic work", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    // Retired for ChatGPT-account Codex on 2026-12-01. Kept so a stored choice stays selectable
    // and accounts that still serve them can pick them.
    { id: "gpt-6-astra", label: "GPT-6 Astra", hint: "previous generation", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "gpt-6-sol", label: "GPT-6 Sol", hint: "previous generation", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "gpt-6-luna", label: "GPT-6 Luna", hint: "fastest, focused work", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "gpt-5.6-sol", label: "GPT-5.6 Sol", hint: "reliable everyday workhorse", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "gpt-5.6-terra", label: "GPT-5.6 Terra", hint: "balanced", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "gpt-5.6-luna", label: "GPT-5.6 Luna", hint: "fastest", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
    { id: "gpt-5.5", label: "GPT-5.5", hint: "previous generation", provider: null, contextWindow: null, reasoning: null, inputModes: [] },
  ],
  // Pi is multi-provider, so even fallback ids are provider-qualified. The live daemon
  // catalog mirrors the configured account; these three current tiers are deliberately a
  // compact usable fallback rather than a checked-in copy of Pi's full catalog.
  pi: [
    { id: "openai/gpt-6-astra", label: "GPT-6 Astra", hint: "most capable", provider: "openai", contextWindow: null, reasoning: null, inputModes: [] },
    { id: "openai/gpt-6-sol", label: "GPT-6 Sol", hint: "strong everyday workhorse", provider: "openai", contextWindow: null, reasoning: null, inputModes: [] },
    { id: "openai/gpt-6-luna", label: "GPT-6 Luna", hint: "fastest", provider: "openai", contextWindow: null, reasoning: null, inputModes: [] },
  ],
  factory: [],
  gemini: [
    { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro Preview", hint: "most capable preview", provider: null, contextWindow: 1_048_576, reasoning: true, inputModes: ["text", "image"] },
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", hint: "strong all-rounder", provider: null, contextWindow: 1_048_576, reasoning: true, inputModes: ["text", "image"] },
    { id: "gemini-3-flash-preview", label: "Gemini 3 Flash Preview", hint: "fast next-generation preview", provider: null, contextWindow: 1_048_576, reasoning: true, inputModes: ["text", "image"] },
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", hint: "fast, balanced everyday work", provider: null, contextWindow: 1_048_576, reasoning: true, inputModes: ["text", "image"] },
    { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash Lite", hint: "fastest, lightweight tasks", provider: null, contextWindow: 1_048_576, reasoning: true, inputModes: ["text", "image"] },
  ],
};

const AGY_EFFORT_ID_SUFFIX = /^(.+)-(low|medium|high|xhigh|max)$/i;
const AGY_EFFORT_LABEL_SUFFIX = /\s*\((?:low|medium|high|xhigh|extra(?:\s+high)?|max)\)\s*$/i;

/**
 * Split an Antigravity CLI effort-suffixed model id (`gemini-4-neon-high`) into its base model id
 * (`gemini-4-neon`) and embedded effort (`high`). Base ids without an effort suffix
 * (`gemini-4-neon`, `gemini-pro-orchestrator-neon`) return `{ baseId, effort: null }`.
 */
export function splitAgyModelId(id: string): { baseId: string; effort: ThinkingLevel | null } {
  const trimmed = id.trim();
  const match = AGY_EFFORT_ID_SUFFIX.exec(trimmed);
  if (!match) return { baseId: trimmed, effort: null };
  return { baseId: match[1]!, effort: match[2]!.toLowerCase() as ThinkingLevel };
}

/**
 * Remove a trailing parenthetical effort suffix (`Gemini 4 Neon (High)` -> `Gemini 4 Neon`)
 * when its model id carried an effort suffix, leaving non-effort qualifiers such as
 * `Orchestrator (Neon)` untouched.
 */
export function stripAgyEffortLabel(label: string, effort: ThinkingLevel | null): string {
  const trimmed = label.trim();
  if (!effort) return trimmed;
  return trimmed.replace(AGY_EFFORT_LABEL_SUFFIX, "").trim() || trimmed;
}

/** One agy model as a shipped choice: Gemini 4 models take 1,048,576 tokens, Claude 1,000,000. */
function agyModel(id: string, label: string, hint: string): ShippedHarnessModelChoice {
  return { id, label, hint, provider: null, contextWindow: id.startsWith("claude-") ? 1_000_000 : 1_048_576, reasoning: true, inputModes: ["text", "image"] };
}

/**
 * The Gemini harness's shipped models: the Antigravity CLI's base model ids without effort
 * suffixes, matching agy's own ACP `configOptions.model` selector. Effort is chosen separately
 * and sent via ACP `thought_level`, just like Claude and Codex. `MODEL_CATALOG.gemini` above
 * stays the Gemini CLI's list for the offline runner.
 */
export const AGY_MODEL_CATALOG: readonly ShippedHarnessModelChoice[] = [
  agyModel("gemini-4-neon", "Gemini 4 Neon", "most capable"),
  agyModel("gemini-4-carbon", "Gemini 4 Carbon", "balanced everyday work"),
  agyModel("gemini-4-hydrogen", "Gemini 4 Hydrogen", "fast, lightweight"),
  agyModel("claude-opus-5-5", "Claude Opus 5.5", "Claude through Antigravity"),
  agyModel("claude-sonnet-5-5", "Claude Sonnet 5.5", "Claude through Antigravity"),
];

/**
 * Each harness's shipped session models: what a session of that harness can be started on.
 * Equal to `MODEL_CATALOG` except Gemini, whose sessions run on agy (`AGY_MODEL_CATALOG`).
 * Session pickers and the harness registry read this; the offline runners read `MODEL_CATALOG`.
 */
export const HARNESS_MODEL_CATALOG: Record<AgentType, readonly ShippedHarnessModelChoice[]> = {
  ...MODEL_CATALOG,
  gemini: AGY_MODEL_CATALOG,
};

/**
 * The shipped catalog for one harness, with `extra` folded in when it isn't already there.
 *
 * The `extra` argument is what keeps a hand-maintained catalog from silently eating
 * a stored value: a default set on a newer build (or typed straight into the config
 * route) would otherwise be absent from the `<select>`, which renders as "no model
 * chosen" and would overwrite the real setting on the next unrelated edit. Passing
 * the stored id here keeps it selectable and honest about being off-catalog.
 */
export function modelChoicesFor(
  agent: AgentType,
  extra?: string | null,
): readonly ModelChoice[] {
  const known = HARNESS_MODEL_CATALOG[agent];
  if (!extra || known.some((c) => c.id === extra)) return known;
  return [...known, { id: extra, label: modelLabel(extra) ?? extra, hint: "not in this build" }];
}

/**
 * Whether this id is one some OTHER harness ships and this one does not.
 *
 * The narrow question on purpose, and the same one the settings panels already answer when
 * they decide whether an agent change strands a model: a model id is free text, because a
 * newer build's id and every model Pi mirrors from its account are legitimate values this
 * build's table has never heard of. Refusing everything absent from `MODEL_CATALOG[agent]`
 * would refuse those. Refusing an id that positively belongs somewhere else refuses only
 * the pairing that can never work - `claude-opus-4-8` on Codex, which reaches the CLI as a
 * `--model` flag naming a model it has never heard of.
 */
export function modelBelongsToAnotherHarness(agent: AgentType, modelId: string): boolean {
  const owns = (harness: AgentType, choices: readonly ShippedHarnessModelChoice[]) =>
    choices.some((choice) => choice.id === modelId) ||
    (HARNESS_FAMILY_MODEL_CHOICES[harness]?.some((choice) => choice.id === modelId) ?? false);
  if (owns(agent, HARNESS_MODEL_CATALOG[agent])) return false;
  return Object.entries(HARNESS_MODEL_CATALOG).some(
    ([other, choices]) => other !== agent && owns(other as AgentType, choices),
  );
}

/** Compare two numeric version vectors component by component, treating omitted components as zero. */
function compareVersionParts(a: readonly bigint[], b: readonly bigint[]): number {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index++) {
    const left = a[index] ?? 0n;
    const right = b[index] ?? 0n;
    if (left !== right) return left > right ? 1 : -1;
  }
  return 0;
}

/** Codex versions use dotted numeric components, with omitted components equal to zero. */
function newestCodexFamilyModel(ids: readonly string[], family: "sol" | "luna"): string | undefined {
  const pattern = family === "sol" ? /^gpt-(\d+(?:\.\d+)*)-sol$/ : /^gpt-(\d+(?:\.\d+)*)-luna$/;
  let newest: { id: string; version: bigint[] } | undefined;
  for (const id of ids) {
    const match = pattern.exec(id);
    if (!match) continue;
    const version = match[1]!.split(".").map(BigInt);
    if (newest && compareVersionParts(version, newest.version) <= 0) continue;
    newest = { id, version };
  }
  return newest?.id;
}

/** Claude family versions use dash-separated numeric components, with optional trailing YYYYMMDD build dates. */
export function newestClaudeFamilyModel(ids: readonly string[], family: ClaudeModelFamily): string | undefined {
  const pattern = new RegExp(`^claude-${family}-(\\d{1,3}(?:-\\d{1,3})*)(?:-\\d{6,})?$`);
  let newest: { id: string; version: bigint[]; dated: boolean } | undefined;
  for (const id of ids) {
    const match = pattern.exec(id);
    if (!match) continue;
    const version = match[1]!.split("-").map(BigInt);
    const dated = /-\d{6,}$/.test(id);
    if (newest) {
      const cmp = compareVersionParts(version, newest.version);
      if (cmp < 0) continue;
      if (cmp === 0 && (dated || !newest.dated)) continue;
    }
    newest = { id, version, dated };
  }
  return newest?.id;
}

function newestClaudeHaikuModel(ids: readonly string[]): string | undefined {
  return newestClaudeFamilyModel(ids, "haiku");
}

/** Gemini Hydrogen versions use dotted numeric components (e.g. `gemini-4-hydrogen`). */
function newestGeminiHydrogenModel(ids: readonly string[]): string | undefined {
  let newest: { id: string; version: bigint[] } | undefined;
  for (const id of ids) {
    const match = /^gemini-(\d+(?:\.\d+)*)-hydrogen$/.exec(id);
    if (!match) continue;
    const version = match[1]!.split(".").map(BigInt);
    if (newest && compareVersionParts(version, newest.version) <= 0) continue;
    newest = { id, version };
  }
  return newest?.id;
}

const SHIPPED_CLAUDE_HAIKU = newestClaudeHaikuModel(MODEL_CATALOG.claude.map(({ id }) => id))!;
const SHIPPED_CODEX_SOL = newestCodexFamilyModel(MODEL_CATALOG.codex.map(({ id }) => id), "sol")!;
const SHIPPED_CODEX_LUNA = newestCodexFamilyModel(MODEL_CATALOG.codex.map(({ id }) => id), "luna")!;
const SHIPPED_GEMINI_HYDROGEN = newestGeminiHydrogenModel(AGY_MODEL_CATALOG.map(({ id }) => id))!;

/** Visible discovered model ids keyed by offline runner provider. */
export type ProviderModelCatalogIds = Partial<Record<LlmRunnerId, readonly string[]>>;

function catalogIdsFor(
  provider: LlmRunnerId,
  providerModels?: readonly string[] | ProviderModelCatalogIds,
): readonly string[] | undefined {
  if (!providerModels) return undefined;
  if (Array.isArray(providerModels)) return provider === "codex" ? providerModels : undefined;
  return (providerModels as ProviderModelCatalogIds)[provider];
}

/** Provider-compatible defaults for Mission Control's own model calls. */
export function providerModelDefault(
  provider: LlmRunnerId,
  tier: "deep" | "balanced" | "cheap",
  /** Visible ids from the Codex account catalog (or per-provider catalogs), when available. */
  providerModels?: readonly string[] | ProviderModelCatalogIds,
): string {
  if (provider === "codex") {
    const codexIds = catalogIdsFor("codex", providerModels) ?? [];
    return tier === "cheap"
      ? newestCodexFamilyModel(codexIds, "luna") ?? SHIPPED_CODEX_LUNA
      : newestCodexFamilyModel(codexIds, "sol") ?? SHIPPED_CODEX_SOL;
  }
  if (provider === "gemini") {
    return tier === "deep" ? "gemini-2.5-pro" : tier === "balanced" ? "gemini-2.5-flash" : "gemini-2.5-flash-lite";
  }
  const claudeIds = catalogIdsFor("claude", providerModels) ?? [];
  return tier === "deep"
    ? "claude-opus-5-5"
    : tier === "balanced"
      ? "claude-sonnet-5"
      : newestClaudeHaikuModel(claudeIds) ?? SHIPPED_CLAUDE_HAIKU;
}

/**
 * Default model for the `voice-routing` job on each provider: the latest fast routing model
 * for that provider (Haiku on Claude, GPT Luna on Codex, Gemini Hydrogen on Gemini).
 */
export function voiceRoutingModelDefault(
  provider: LlmRunnerId,
  providerModels?: readonly string[] | ProviderModelCatalogIds,
): string {
  if (provider === "gemini") {
    return newestGeminiHydrogenModel(catalogIdsFor("gemini", providerModels) ?? []) ?? SHIPPED_GEMINI_HYDROGEN;
  }
  return providerModelDefault(provider, "cheap", providerModels);
}

/** A model id a provider can actually run, and the one it could not, when they differ. */
export interface GuardedProviderModel {
  /** The id to spawn with. Never empty. */
  id: string;
  /**
   * The id that was asked for and could not be honoured, or null when nothing was dropped.
   *
   * Reported rather than swallowed, the same contract `ResolvedLlmRunner.unknown` and
   * `ResolvedSessionRuntime.unsupported` keep: a substituted default is indistinguishable
   * from an unset field once it is silent, and the operator would read it as their own pick.
   */
  unsupported: string | null;
}

/**
 * Refuse a (provider, model) pair no provider can honour, and say what was dropped.
 *
 * This is where the pairing invariant LIVES - at resolution, not at the write path. Every
 * slot in the app that pairs a provider with a model resolves through here, so it is the
 * only layer that covers all the ways the two can drift apart: an upgrade that changes what
 * a stored model means, a hand-edited blob, a second writer, and `MISSION_LLM_RUNNER`
 * moving between daemon restarts - which shifts the effective provider with no config write
 * at all, so no write-path fix could ever reach it. A rule enforced only where the config is
 * written has as many back doors as it has writers.
 *
 * NARROW on purpose. It acts only on an id POSITIVELY KNOWN to belong to another provider -
 * present in another runner's catalog and absent from this one. Model ids are free text
 * (`resolveModelChoice`), and `modelChoicesFor` deliberately keeps an id it does not
 * recognise rather than discarding it, so an id in no catalog is a new or custom model and
 * passes through untouched. Rejecting those would be a worse failure than the one prevented.
 *
 * Only the RUNNER catalogs (`LLM_RUNNER_IDS`) are consulted, never `pi`'s: `pi` is a harness, not a
 * provider the app's own calls can spawn through, and its provider-qualified ids belong to
 * nobody here.
 */
const AGY_GEMINI_ONLY_MODELS = AGY_MODEL_CATALOG.filter((choice) => choice.id.startsWith("gemini-"));

function runnerCatalogChoices(runner: LlmRunnerId): readonly ShippedHarnessModelChoice[] {
  const family = HARNESS_FAMILY_MODEL_CHOICES[runner] ?? [];
  return runner === "gemini"
    ? [...MODEL_CATALOG.gemini, ...AGY_GEMINI_ONLY_MODELS, ...family]
    : [...MODEL_CATALOG[runner], ...family];
}

function runnerOwnsModel(
  runner: LlmRunnerId,
  id: string,
  providerModels?: readonly string[] | ProviderModelCatalogIds,
): boolean {
  if (runnerCatalogChoices(runner).some((choice) => choice.id === id)) return true;
  if (runner === "gemini" && !id.startsWith("gemini-")) return false;
  return (catalogIdsFor(runner, providerModels) ?? []).includes(id);
}

/**
 * Which provider a model id POSITIVELY belongs to, or null when nobody can claim it.
 *
 * The other half of `guardProviderModel`'s question, asked before a pair exists rather than
 * after: the guard is told a provider and refuses a model that belongs elsewhere, and this is
 * for the write path that has only a model and needs to record the provider it came with.
 *
 * Exactly as narrow, and for the same reason. An id in no catalog is a new or custom model,
 * not a mistake, so it is unowned rather than assigned to a guess - a caller that gets null
 * keeps whatever provider it would have used anyway. An id in more than one catalog belongs to
 * neither for this purpose: recording one of them would be picking a side no evidence supports.
 */
export function providerOwningModel(modelId: string): LlmRunnerId | null {
  const asked = modelId.trim();
  if (!asked) return null;
  const owners = LLM_RUNNER_IDS.filter((runner) =>
    runnerCatalogChoices(runner).some((choice) => choice.id === asked),
  );
  return owners.length === 1 ? owners[0]! : null;
}

export function guardProviderModel(
  provider: LlmRunnerId,
  modelId: string,
  /**
   * Which tier the SUBSTITUTE comes from when a pair has to be refused.
   *
   * `cheap` because every caller was a background job when this was written, and every one of
   * those is cheap by design. Foreman's roles are not: substituting Haiku for a Review whose
   * operator asked for Opus would silently downgrade the most consequential judgement in the
   * system while reporting only that a model id was dropped. The slot knows its own tier -
   * it already picks its shipped fallback from one - so it says so here too, and the
   * substitute lands in the same class as the choice it is replacing.
   */
  tier: "deep" | "balanced" | "cheap" = "cheap",
  providerModels?: readonly string[] | ProviderModelCatalogIds,
): GuardedProviderModel {
  const asked = modelId.trim();
  if (!asked) return { id: providerModelDefault(provider, tier, providerModels), unsupported: null };
  if (runnerOwnsModel(provider, asked, providerModels)) {
    return { id: asked, unsupported: null };
  }
  const belongsElsewhere = LLM_RUNNER_IDS.some(
    (other) => other !== provider && runnerOwnsModel(other, asked, providerModels),
  );
  if (!belongsElsewhere) return { id: asked, unsupported: null };
  return { id: providerModelDefault(provider, tier, providerModels), unsupported: asked };
}

/**
 * Infer a model's context-window size from its id. Prefer an explicit size that
 * a caller already has (e.g. Claude's statusLine payload or Codex's rollout);
 * this is the fallback for the transcript path, where only the raw id is known.
 * Recognizes a delimited `[1m]` / `(200k)` marker; otherwise falls back to the
 * model family's default window. `longContext` is derived from the resolved size.
 */
export function parseContextWindowSize(id: string | null | undefined): {
  size: number;
  longContext: boolean;
} {
  const size = defaultWindowForModel(id);
  return { size, longContext: isLongContext(size) };
}

/**
 * Fallback when only a model id is available, as in Inspector. A family default
 * estimates context capacity. A provider's actual runtime window takes precedence,
 * even when smaller (for example, a Codex rollout for Terra).
 */
export function defaultWindowForModel(id: string | null | undefined): number {
  if (!id) return DEFAULT_CONTEXT_WINDOW;
  const explicit = windowFromId(id);
  if (explicit !== null) return explicit;

  const core = coreModelId(id.trim()).toLowerCase();
  // Match the family immediately after the version, never a substring like "solar".
  if (/^gpt-(?:\d+(?:\.\d+)*-)?(?:terra|sol|astra)(?:-|$)/.test(core)) return LONG_CONTEXT_THRESHOLD;
  if (/^(?:anthropic\.)?claude(?:-|$)/.test(core) || /^(?:opus|sonnet|haiku|fable)$/.test(core)) {
    return LONG_CONTEXT_THRESHOLD;
  }

  // The boundary after 2.5 admits patch versions such as 2.5.1 but excludes 2.50.
  const geminiMajor = /^gemini-(\d+)\b/.exec(core)?.[1];
  if (/^gemini-2\.5\b/.test(core) || Number(geminiMajor) >= 3 || /^gemini-pro-orchestrator(?:-|$)/.test(core)) {
    return 1_048_576;
  }
  return DEFAULT_CONTEXT_WINDOW;
}

/** The size a delimited marker in the id encodes (1m -> 1e6, 200k -> 2e5), else null. */
function windowFromId(id: string | null | undefined): number | null {
  if (!id) return null;
  const m = /[[(]\s*(\d+)\s*([mk])\s*[\])]/i.exec(id);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  return m[2]!.toLowerCase() === "m" ? n * 1_000_000 : n * 1_000;
}

/** True when a resolved window size counts as a long-context (1M) model. */
export function isLongContext(size: number | null | undefined): boolean {
  return typeof size === "number" && size >= LONG_CONTEXT_THRESHOLD;
}

/**
 * Raise an inferred window when observed usage proves it too small. For example,
 * an unknown model starts at 200k, but a transcript with 490k tokens in context
 * puts it in the 1M tier. Use the raw count if usage exceeds every tier.
 */
export function effectiveContextWindow(
  idSize: number,
  observedTokens: number | null | undefined,
): number {
  if (typeof observedTokens !== "number" || observedTokens <= idSize) return idSize;
  return CONTEXT_WINDOW_TIERS.find((t) => t >= observedTokens) ?? observedTokens;
}
