import { normalizeRecoveryDiffRetentionDays, normalizeTaskRetentionDays } from "@shared/worktree-retention.ts";
import { normalizeAutomaticCleanup } from "@shared/worktree-automatic-cleanup.ts";
import {
  WorktreesConfigSchema,
  type WorktreeClaim,
  type WorktreesConfig,
  type WorktreesConfigPatch,
} from "@shared/protocol.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { getAppConfig, setAppConfig } from "../db.ts";

const CONFIG_ENTRY = APP_CONFIG_ENTRIES.worktrees;

/** Resolved policy for one physical Git common directory. */
export interface WorktreePolicy {
  enabled: boolean;
  maxSlots: number;
  preservePaths?: readonly string[];
  setupArgv: readonly string[] | null;
  /**
   * The pool's dependency claim, or null when none is configured. Optional so a focused
   * caller describing a pool with no claim need not spell the field out.
   */
  claim?: WorktreeClaim | null;
}

/** The current policy, with default-on and max-16 defaults applied on every read. */
export function getWorktreesConfig(): WorktreesConfig {
  const stored = getAppConfig(CONFIG_ENTRY);
  return WorktreesConfigSchema.parse({
    ...stored,
    taskRetentionDays: normalizeTaskRetentionDays(stored?.taskRetentionDays),
    recoveryDiffRetentionDays: normalizeRecoveryDiffRetentionDays(stored?.recoveryDiffRetentionDays),
    automaticCleanup: normalizeAutomaticCleanup(stored?.automaticCleanup),
  });
}

/**
 * Merge a bounded patch without replacing repository overrides the caller did not name.
 * Null removes one override; null setup argv or claim removes only that field. A claim is
 * replaced whole, never merged step by step: its steps are one ordered unit.
 */
export function setWorktreesConfig(patch: WorktreesConfigPatch): WorktreesConfig {
  const current = getWorktreesConfig();
  const repositories: WorktreesConfig["repositories"] = { ...current.repositories };
  for (const [commonDirectory, repositoryPatch] of Object.entries(patch.repositories ?? {})) {
    if (repositoryPatch === null) {
      delete repositories[commonDirectory];
      continue;
    }
    const { setupArgv, claim, ...scalarPatch } = repositoryPatch;
    // The retired review marker is dropped on the next save of its repository.
    const { setupPreservationPending: _retired, ...prior } = repositories[commonDirectory] ?? {};
    const next: typeof prior = { ...prior, ...scalarPatch };
    if (setupArgv === null) delete next.setupArgv;
    else if (setupArgv !== undefined) next.setupArgv = setupArgv;
    if (claim === null) delete next.claim;
    else if (claim !== undefined) next.claim = claim;
    if (next.preservePaths?.length === 0 && Object.keys(next).length === 1) delete repositories[commonDirectory];
    else repositories[commonDirectory] = next;
  }
  const resolved = WorktreesConfigSchema.parse({
    ...current,
    ...patch,
    automaticCleanup: { ...current.automaticCleanup, ...patch.automaticCleanup },
    repositories,
  });
  const { automaticCleanup } = resolved;
  setAppConfig(CONFIG_ENTRY, {
    ...resolved,
    automaticCleanup: {
      ...automaticCleanup,
      ...(automaticCleanup.mode === "on" && automaticCleanup.pauseRetention === true && { pauseRetentionInOnMode: true }),
    },
  });
  return resolved;
}

/** Resolve a repository override over the global defaults, keyed only by physical common dir. */
export function resolveWorktreePolicy(
  commonDirectory: string,
  config = getWorktreesConfig(),
): WorktreePolicy {
  const override = config.repositories[commonDirectory];
  return {
    enabled: override?.enabled ?? config.enabled,
    maxSlots: override?.maxSlots ?? config.maxSlots,
    setupArgv: override?.setupArgv ?? null,
    ...(override?.preservePaths && { preservePaths: override.preservePaths }),
    claim: override?.claim ?? null,
  };
}
