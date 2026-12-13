import { basename, isAbsolute } from "node:path";
import { kindMissionMcpRequirement } from "./mission-mcp.ts";
import { missionToolsAvailability } from "./mission-tools.ts";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import type { AgentType, TaskKind } from "@shared/types.ts";
import { ensureGhDefaultRepository } from "./github/repository.ts";
import { resolveTaskAgent } from "./harnesses.ts";
import { isScanUnavailable, listRepos, resolveTaskRepoRoot, resolveTaskRepoSet } from "./repos.ts";

export type PreparedTaskRepositories =
  | { ok: true; repoRoot: string; extraRepoRoots: string[]; agent: AgentType }
  | { ok: false; status: 400 | 409; error: string };

export interface PrepareTaskRepositoriesInput {
  primary: string;
  extras: readonly string[];
  kind: TaskKind;
  agent?: AgentType | null;
  shortNameSelectors: "none" | "all" | "extras";
}

export async function resolveTaskRepositorySelector(selector: string): Promise<
  | { ok: true; path: string }
  | { ok: false; status: 400 | 409; error: string }
> {
  if (isAbsolute(selector)) return { ok: true, path: selector };

  // A short name is resolved once, at filing time. The cached list answers the common case
  // without a walk; a name it does not know may be a checkout cloned since that scan, which
  // only a walk started now can see (`fresh` would still answer from inside the TTL), so a
  // miss asks once more with `rescan` before refusing the name.
  const named = (repos: string[]): string[] => repos.filter((repo) => basename(repo) === selector);
  let matches: string[];
  try {
    matches = named(await listRepos({ fresh: true }));
    if (matches.length === 0) matches = named(await listRepos({ rescan: true }));
  } catch (error) {
    // No scan could run and none is held (a stalled mount): the name cannot be looked up
    // right now, which is not the same as there being no such repository.
    if (!isScanUnavailable(error)) throw error;
    return {
      ok: false,
      status: 409,
      error: `could not look up a repository named "${selector}": workspace scan unavailable: ${error.message}`,
    };
  }
  const candidates = new Set<string>();
  let unanswered: string | null = null;
  for (const match of matches) {
    const resolved = await resolveTaskRepoRoot(match);
    if (resolved.ok) candidates.add(resolved.repoRoot);
    else if (resolved.unanswered) unanswered ??= resolved.error;
  }
  const canonical = [...candidates].sort();
  // A match git did not answer for is neither missing nor ruled out, so it can make a sole
  // candidate ambiguous; only two answered candidates prove ambiguity without it.
  if (unanswered && canonical.length <= 1) return { ok: false, status: 409, error: unanswered };
  if (canonical.length === 0) {
    return {
      ok: false,
      status: 400,
      error: `no local repository named "${selector}"; use an absolute repository path`,
    };
  }
  if (canonical.length > 1) {
    return {
      ok: false,
      status: 409,
      error:
        `repository name "${selector}" is ambiguous; use one of these absolute paths: ` +
        canonical.join(", "),
    };
  }
  return { ok: true, path: canonical[0]! };
}

/**
 * Resolve a task's complete repository set and the harness that must be able to reach it.
 * Git identity stays in `repos.ts`; this module only coordinates selector addressing with
 * the existing task-kind default and multi-repository capability policy.
 */
export async function prepareTaskRepositories(
  input: PrepareTaskRepositoriesInput,
): Promise<PreparedTaskRepositories> {
  const selectors = [input.primary, ...input.extras];
  const paths: string[] = [];
  for (const [index, selector] of selectors.entries()) {
    const allowShortName =
      input.shortNameSelectors === "all" ||
      (input.shortNameSelectors === "extras" && index > 0);
    if (!allowShortName || isAbsolute(selector)) {
      paths.push(selector);
      continue;
    }
    const resolved = await resolveTaskRepositorySelector(selector);
    if (!resolved.ok) return resolved;
    paths.push(resolved.path);
  }

  const resolved = await resolveTaskRepoSet(paths[0]!, paths.slice(1));
  if (!resolved.ok) return { ok: false, status: 400, error: resolved.error };

  const agent = resolveTaskAgent(input.kind, input.agent);
  if (resolved.extraRepoRoots.length > 0 && !capabilitiesFor(agent).multiRepoDispatch) {
    return {
      ok: false,
      status: 400,
      error: `${agent} cannot be given write access to more than one repo`,
    };
  }
  if (kindMissionMcpRequirement({ kind: input.kind, workflowId: null }, null)) {
    const tools = await missionToolsAvailability(agent);
    if (!tools.available) return { ok: false, status: 400, error: tools.reason! };
  }
  // So an agent's bare `gh issue view 12` resolves to origin, not a fork's parent.
  for (const root of [resolved.repoRoot, ...resolved.extraRepoRoots]) await ensureGhDefaultRepository(root);
  return { ...resolved, agent };
}
