import { realpath, lstat } from "node:fs/promises";
import type { GuidanceEvidence } from "@shared/guidance-matching.ts";
import type { ShapingRequest } from "@shared/shaping.ts";
import { collectGuidanceEvidence } from "../guidance-evidence/collector.ts";
import type { ShapingRunScope } from "../transports/types.ts";
import { readDecisions } from "./decisions-store.ts";
import { optedInSelector, type OptedInSelector } from "./selector.ts";

/**
 * The Gather side of the evidence collector: the same function setup calls, with the same policy
 * built from the same manifest setting, so identical checkouts give byte-identical packages.
 *
 * It runs only when both switches are on and an opted-in selector applies to the repository. With
 * either off it returns null before it lists a file, reads a manifest or opens the decisions file:
 * no inventory, no cache, no warning. The package is kept in the run's own scope under
 * `guidanceEvidenceKey` and nowhere else: it is not part of any `ShapingResult`, so no generic
 * consumer, prompt include, record or log can see it. Launches collect through the same function
 * with the same policy in cached dispatch (`./dispatch.ts`), which hands the package only to the
 * opted-in selector's call.
 */

/** The key a run's scope holds a repository slot's package under. */
export function guidanceEvidenceKey(slot: string): string {
  return `guidance-evidence:${slot}`;
}

export interface GuidanceGatherDeps {
  selector?: OptedInSelector;
  collect?: typeof collectGuidanceEvidence;
}

/** The repository's package, kept in `scope`, or null when the feature is off or nothing could be collected. Never throws. */
export async function gatherGuidanceEvidence(
  request: Pick<ShapingRequest, "repo" | "context">,
  ctx: { signal: AbortSignal; scope: Pick<ShapingRunScope, "shared"> },
  deps: GuidanceGatherDeps = {},
): Promise<GuidanceEvidence | null> {
  try {
    const selector = deps.selector ?? await optedInSelector(request.repo.name);
    if (selector.kind !== "one" || !request.repo.path || ctx.signal.aborted) return null;
    const root = await realpath(request.repo.path);
    if (!(await lstat(root)).isDirectory()) return null;
    // Only the reviewed description reaches the package: a flat facts file is never read here.
    const decisions = await readDecisions(root, ctx.signal);
    const description = decisions.state === "valid" ? decisions.file.description : undefined;
    const evidence = await (deps.collect ?? collectGuidanceEvidence)({
      root, repository: request.repo.name, policy: selector.policy, ...(description !== undefined ? { description } : {}), signal: ctx.signal,
    });
    ctx.scope.shared.set(guidanceEvidenceKey(request.context.target), evidence);
    return evidence;
  } catch (error) {
    // The cause goes to the daemon's log, never the package or any repository text.
    console.warn(`[guidance-setup] gather failed unexpectedly: ${error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : "not an error"}`);
    return null;
  }
}
