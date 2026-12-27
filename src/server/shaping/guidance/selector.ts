import { GUIDANCE_MATCHING_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { guidanceEvidencePolicy, type GuidanceEvidencePolicy, type GuidanceMatchingSetting } from "@shared/guidance-matching.ts";
import { resolveShapers, SHAPING_LIMITS, type ResolvedShaper, type ShapingConfig, type DiscoveredShaper } from "@shared/shaping.ts";
import { taskKindLaunchesHarness } from "@shared/task.ts";
import { TASK_KINDS } from "@shared/types.ts";
import { featureEnabled } from "../../feature-flags/index.ts";
import { discoverShapers } from "../discovery.ts";
import { getShapingConfig } from "../index.ts";
import type { ShaperOf } from "../transports/types.ts";

/**
 * Which selector, if any, has opted in to guidance matching. The one reader of the two switches:
 * the `guidance-matching` preview flag and a selector manifest's `guidanceMatching.enabled`. Both
 * must be on, and Task shaping itself must be on, because a shaper is never called without it.
 * With any of them off the answer is `none`, and nothing else is read: setup and Gather behave
 * exactly as they do without this feature.
 */

export type OptedInSelector =
  | { kind: "none" }
  | { kind: "ambiguous"; ids: string[] }
  | { kind: "one"; resolved: ResolvedShaper & { shaper: ShaperOf<"mcp"> }; setting: GuidanceMatchingSetting; policy: GuidanceEvidencePolicy };

/** Whether the preview flag and Task shaping are on. Checked before any configuration is read. */
export function guidanceMatchingFlagsOn(): boolean {
  return featureEnabled(GUIDANCE_MATCHING_FLAG_ID) && featureEnabled("task-shaping");
}

export interface SelectorLookupDeps {
  config?: ShapingConfig;
  discovered?: readonly DiscoveredShaper[];
  /** Overrides both flags, for tests. */
  flagsOn?: boolean;
}

/**
 * The opted-in selector for a repository named `repositoryName`, among the shapers that would run
 * for a launch there. Two opted-in selectors are ambiguous and give none: one integration at a
 * time (`docs/task-shaping.md#guidance-matching`).
 */
export async function optedInSelector(repositoryName: string, deps: SelectorLookupDeps = {}): Promise<OptedInSelector> {
  if (!(deps.flagsOn ?? guidanceMatchingFlagsOn())) return { kind: "none" };
  const config = deps.config ?? getShapingConfig();
  const discovered = deps.discovered ?? await discoverShapers({ config });
  // Setup is not a launch of any one kind, so a selector counts if it would serve any kind that
  // launches a harness worker.
  const byId = new Map<string, ResolvedShaper>();
  for (const kind of TASK_KINDS.filter((candidate) => taskKindLaunchesHarness(candidate))) {
    for (const entry of resolveShapers(config, discovered, { kind, repositories: [{ name: repositoryName }] })) byId.set(entry.shaper.id, entry);
  }
  const resolved = [...byId.values()];
  const opted = resolved.filter((entry): entry is ResolvedShaper & { shaper: ShaperOf<"mcp"> } =>
    entry.shaper.stage === "select" && entry.shaper.transport.type === "mcp" && entry.shaper.guidanceMatching?.enabled === true);
  if (opted.length === 0) return { kind: "none" };
  if (opted.length > 1) return { kind: "ambiguous", ids: opted.map((entry) => entry.shaper.id).slice(0, SHAPING_LIMITS.overlapListed) };
  const only = opted[0]!;
  const setting = only.shaper.guidanceMatching!;
  return { kind: "one", resolved: only, setting, policy: guidanceEvidencePolicy(setting) };
}
