import { harnessAvailable } from "@shared/harness-capabilities.ts";
import { factoryDispatchReleaseVerified } from "./factory-release.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { AGENT_TYPES, type AgentType } from "@shared/types.ts";
import type { LlmRunnerId } from "@shared/llm.ts";
import { providerModelDefault, type ProviderModelCatalogIds } from "@shared/model.ts";
import {
  HARNESS_MODEL_CATALOG_LIMITS,
  HarnessModelChoiceSchema,
  type HarnessModelCatalog,
  type HarnessModelCatalogChoice,
  type HarnessModelCatalogs,
} from "@shared/protocol.ts";
import { HARNESSES } from "./index.ts";
import type { ModelCatalogDiscover, ModelCatalogSpec } from "./types.ts";

/** Ordinary reads remain fresh for five minutes; forced reads bypass only this check. */
export const HARNESS_MODEL_CATALOG_FRESH_FOR_MS = 5 * 60 * 1_000;

export interface HarnessModelCatalogServiceDeps {
  specs?: Record<AgentType, ModelCatalogSpec>;
  now?: () => number;
  freshForMs?: number;
  onCodexDefaultChange?: () => void;
  discoveryEnabled?: (agent: AgentType) => boolean;
}

export type ModelCatalogSpecs = Record<AgentType, ModelCatalogSpec>;

type CacheEntry = {
  choices: HarnessModelCatalogChoice[];
  refreshedAtMs: number;
};

function defaultSpecs(): Record<AgentType, ModelCatalogSpec> {
  return Object.fromEntries(
    AGENT_TYPES.map((agent) => [agent, HARNESSES[agent].models]),
  ) as Record<AgentType, ModelCatalogSpec>;
}

export class HarnessModelCatalogService {
  private readonly specs: Record<AgentType, ModelCatalogSpec>;
  private readonly discoveryEnabled: (agent: AgentType) => boolean;
  private readonly now: () => number;
  private readonly freshForMs: number;
  private readonly cache = new Map<AgentType, CacheEntry>();
  private readonly inFlight = new Map<AgentType, Promise<HarnessModelCatalog>>();
  private readonly controllers = new Map<AgentType, AbortController>();
  private readonly choiceListeners = new Set<() => void>();
  private stopped = false;
  private codexProbe: { checkedAtMs: number; problem: HarnessModelCatalog["problem"] } | null = null;
  private readonly probeProblems = new Map<AgentType, HarnessModelCatalog["problem"]>();
  private readonly onCodexDefaultChange?: () => void;

  constructor(deps: HarnessModelCatalogServiceDeps = {}) {
    const specs = deps.specs ?? defaultSpecs();
    this.specs = Object.fromEntries(
      AGENT_TYPES.map((agent) => [agent, specs[agent]]),
    ) as Record<AgentType, ModelCatalogSpec>;
    this.discoveryEnabled = deps.discoveryEnabled ?? (() => true);
    this.now = deps.now ?? Date.now;
    this.freshForMs = deps.freshForMs ?? HARNESS_MODEL_CATALOG_FRESH_FOR_MS;
    this.onCodexDefaultChange = deps.onCodexDefaultChange;
  }

  /** The same discovered choices the dashboard has seen, without starting a provider probe. */
  cachedModelIds(agent: AgentType): string[] {
    return this.cache.get(agent)?.choices.map(choice => choice.id) ?? [];
  }

  /** Choices available immediately, including the shipped fallback before the first discovery. */
  modelChoicesSnapshot(agent: AgentType): readonly HarnessModelCatalogChoice[] {
    const cached = this.discoveryEnabled(agent) ? this.cache.get(agent) : undefined;
    return cached?.choices ?? this.specs[agent].shipped;
  }

  /** Re-read the snapshot after discovery replaces cached choices. */
  onModelChoicesChanged(listener: () => void): () => void {
    this.choiceListeners.add(listener);
    return () => { this.choiceListeners.delete(listener); };
  }

  /** Execution uses shipped defaults if the latest probe failed, even if pickers retain stale rows. */
  codexModelIds(): string[] | undefined {
    if (!this.codexProbe || this.codexProbe.problem) return undefined;
    return this.cachedModelIds("codex");
  }

  /** Latest successful discovered model ids per offline runner provider, when available. */
  providerModelIds(): ProviderModelCatalogIds | undefined {
    const out: ProviderModelCatalogIds = {};
    const codex = this.codexModelIds();
    if (codex) out.codex = codex;
    for (const agent of ["claude", "gemini"] as const) {
      if (this.cache.has(agent) && !this.probeProblems.get(agent)) {
        out[agent] = this.cachedModelIds(agent);
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  /** Resolve before a Codex call even if no dashboard has opened the catalog. */
  async ensureCodexCatalog(): Promise<void> {
    await this.readOne("codex", false);
  }

  /** Resolve these providers' lists, so what follows can compare a model with them. */
  async ensureCatalogs(agents: readonly AgentType[]): Promise<void> {
    await Promise.all(agents.map((agent) => this.readOne(agent, false)));
  }

  async getCatalogs(options: { refresh?: boolean } = {}): Promise<HarnessModelCatalogs> {
    const refresh = options.refresh === true;
    const entries = await Promise.all(
      AGENT_TYPES.map(async (agent) => [agent, await this.readOne(agent, refresh)] as const),
    );
    return Object.fromEntries(entries) as HarnessModelCatalogs;
  }

  /** Abort and drain every daemon-owned discovery child before process shutdown. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const controller of this.controllers.values()) controller.abort();
    await Promise.allSettled(this.inFlight.values());
  }

  private async readOne(agent: AgentType, refresh: boolean): Promise<HarnessModelCatalog> {
    const spec = this.specs[agent];
    if (!spec.discover || !this.discoveryEnabled(agent)) {
      return {
        choices: [...spec.shipped],
        source: "shipped",
        refreshedAt: null,
        problem: null,
      };
    }

    if (this.stopped) return this.degraded(agent, spec, "process_failed");

    const running = this.inFlight.get(agent);
    if (running) return await running;

    const cached = this.cache.get(agent);
    const now = this.now();
    if (agent === "codex" && !refresh && this.codexProbe?.problem &&
        now >= this.codexProbe.checkedAtMs && now - this.codexProbe.checkedAtMs < this.freshForMs) {
      return this.degraded(agent, spec, this.codexProbe.problem);
    }
    if (
      !refresh &&
      cached &&
      now >= cached.refreshedAtMs &&
      now - cached.refreshedAtMs < this.freshForMs
    ) {
      return {
        choices: [...cached.choices],
        source: "cached",
        refreshedAt: new Date(cached.refreshedAtMs).toISOString(),
        problem: null,
      };
    }

    const probe = agent === "codex" ? this.refreshCodex(spec) : this.refresh(agent, spec);
    this.inFlight.set(agent, probe);
    try {
      return await probe;
    } finally {
      if (this.inFlight.get(agent) === probe) this.inFlight.delete(agent);
    }
  }

  private async refreshCodex(spec: ModelCatalogSpec): Promise<HarnessModelCatalog> {
    const previous = providerModelDefault("codex", "balanced", this.codexModelIds());
    const result = await this.refresh("codex", spec);
    this.codexProbe = { checkedAtMs: this.now(), problem: result.problem };
    const current = providerModelDefault("codex", "balanced", this.codexModelIds());
    if (current !== previous) this.onCodexDefaultChange?.();
    return result;
  }

  private async refresh(agent: AgentType, spec: ModelCatalogSpec): Promise<HarnessModelCatalog> {
    const discover = spec.discover;
    if (!discover) {
      return { choices: [...spec.shipped], source: "shipped", refreshedAt: null, problem: null };
    }

    const controller = new AbortController();
    this.controllers.set(agent, controller);
    let result: Awaited<ReturnType<ModelCatalogDiscover>>;
    try {
      result = await discover(controller.signal);
    } catch {
      result = { ok: false, problem: "process_failed" };
    } finally {
      if (this.controllers.get(agent) === controller) this.controllers.delete(agent);
    }

    if (result.ok) {
      const parsed = HarnessModelChoiceSchema.array()
        .min(1)
        .max(HARNESS_MODEL_CATALOG_LIMITS.choices)
        .safeParse(result.choices);
      if (parsed.success) {
        const refreshedAtMs = this.now();
        const choices = parsed.data;
        this.cache.set(agent, { choices, refreshedAtMs });
        this.probeProblems.set(agent, null);
        for (const listener of this.choiceListeners) {
          try {
            listener();
          } catch (error) {
            console.warn("[model-catalog] change listener failed", error);
          }
        }
        return {
          choices: [...choices],
          source: "live",
          refreshedAt: new Date(refreshedAtMs).toISOString(),
          problem: null,
        };
      }
      result = { ok: false, problem: "invalid_response" };
    }

    this.probeProblems.set(agent, result.problem);
    return this.degraded(agent, spec, result.problem);
  }

  private degraded(
    agent: AgentType,
    spec: ModelCatalogSpec,
    problem: HarnessModelCatalog["problem"],
  ): HarnessModelCatalog {
    const cached = this.cache.get(agent);
    if (cached) {
      return {
        choices: [...cached.choices],
        source: "cached",
        refreshedAt: new Date(cached.refreshedAtMs).toISOString(),
        problem,
      };
    }
    return {
      choices: [...spec.shipped],
      source: "fallback",
      refreshedAt: null,
      problem,
    };
  }
}

let daemonCatalogs: HarnessModelCatalogService | undefined;

export function configureDaemonModelCatalogs(onCodexDefaultChange: () => void): HarnessModelCatalogService {
  daemonCatalogs = new HarnessModelCatalogService({
    onCodexDefaultChange,
    discoveryEnabled: (agent) => harnessAvailable(agent, featureEnabled, factoryDispatchReleaseVerified()),
  });
  return daemonCatalogs;
}

export function codexProviderModelIds(): string[] | undefined {
  return daemonCatalogs?.codexModelIds();
}

export function daemonProviderModelIds(): ProviderModelCatalogIds | undefined {
  return daemonCatalogs?.providerModelIds();
}

export function ensureProviderModelCatalog(runner: LlmRunnerId): Promise<void> | undefined {
  return runner === "codex" ? daemonCatalogs?.ensureCodexCatalog() : undefined;
}

export async function ensureProviderModelCatalogs(runners: readonly LlmRunnerId[]): Promise<void> {
  await daemonCatalogs?.ensureCatalogs(runners);
}
