import { normalizeRecoveryDiffRetentionDays, normalizeTaskRetentionDays } from "@shared/worktree-retention.ts";
import {
  WorktreesConfigSchema,
  type WorktreeClaim,
  type WorktreesConfig,
  type WorktreesConfigPatch,
} from "@shared/protocol.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { needsSetupPreservation } from "@shared/worktrees.ts";
import { getAppConfig, inTransaction, openDb, setAppConfig } from "../db.ts";
import { WorktreeStore } from "./store.ts";

const CONFIG_ENTRY = APP_CONFIG_ENTRIES.worktrees;

/** Resolved policy for one physical Git common directory. */
export interface WorktreePolicy {
  enabled: boolean;
  maxSlots: number;
  preservePaths?: readonly string[];
  setupPreservationPending?: true;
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
    const prior = repositories[commonDirectory] ?? {};
    if (repositoryPatch === null) {
      if (prior.setupArgv || prior.setupPreservationPending || prior.preservePaths !== undefined) {
        // Reset future provisioning without discarding the protections for existing slots.
        repositories[commonDirectory] = {
          ...(prior.preservePaths !== undefined && { preservePaths: prior.preservePaths }),
          setupPreservationPending: true,
        };
      } else {
        delete repositories[commonDirectory];
      }
      continue;
    }
    const { setupArgv, claim, ...scalarPatch } = repositoryPatch;
    const next = { ...prior, ...scalarPatch };
    if (setupArgv === null) delete next.setupArgv;
    else if (setupArgv !== undefined) next.setupArgv = setupArgv;
    if (scalarPatch.preservePaths !== undefined) {
      delete next.setupPreservationPending;
    } else if (setupArgv === null && prior.setupArgv && prior.preservePaths === undefined) {
      // Removing setup only affects future slots. Existing slots still have unreviewed output.
      next.setupPreservationPending = true;
    } else if (setupArgv !== undefined && setupArgv !== null && next.preservePaths !== undefined &&
        JSON.stringify(setupArgv) !== JSON.stringify(prior.setupArgv)) {
      next.setupPreservationPending = true;
    }
    if (claim === null) delete next.claim;
    else if (claim !== undefined) next.claim = claim;
    if (next.preservePaths?.length === 0 && Object.keys(next).length === 1) delete repositories[commonDirectory];
    else repositories[commonDirectory] = next;
  }
  const resolved = WorktreesConfigSchema.parse({
    ...current,
    ...patch,
    repositories,
  });
  inTransaction(() => {
    setAppConfig(CONFIG_ENTRY, resolved);
    const store = new WorktreeStore(openDb());
    for (const [commonDirectory, repositoryPatch] of Object.entries(patch.repositories ?? {})) {
      if (repositoryPatch?.preservePaths !== undefined) store.confirmSetupHistory(commonDirectory);
    }
  });
  return resolved;
}

/** Restoring provisioning settings does not confirm the paths needed by existing slots. */
export function restoreWorktreeSetupProtection(currentValue: unknown, restoredValue: unknown): WorktreesConfig {
  const current = WorktreesConfigSchema.parse(currentValue);
  const restored = WorktreesConfigSchema.parse(restoredValue);
  const repositories = { ...restored.repositories };
  const unknownSetup = new Set(new WorktreeStore(openDb()).pools()
    .filter(pool => !pool.setupHistoryKnown).map(pool => pool.gitCommonDirectory));
  const roots = new Set([...Object.keys(current.repositories), ...Object.keys(repositories)]);
  for (const root of roots) {
    const prior = current.repositories[root];
    const next = repositories[root];
    const keptPaths = new Set(next?.preservePaths);
    const dropsProtection = prior?.preservePaths?.some(path => !keptPaths.has(path));
    const setupChanged = JSON.stringify(prior?.setupArgv) !== JSON.stringify(next?.setupArgv);
    const pending = needsSetupPreservation({ ...prior, setupArgv: prior?.setupArgv ?? null }) ||
      (prior?.preservePaths === undefined && unknownSetup.has(root));
    if (!pending && !dropsProtection && !setupChanged) continue;
    for (const path of prior?.preservePaths ?? []) keptPaths.add(path);
    repositories[root] = {
      ...next,
      ...(keptPaths.size > 0 && { preservePaths: [...keptPaths] }),
      setupPreservationPending: true,
    };
  }
  return WorktreesConfigSchema.parse({ ...restored, repositories });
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
    ...(override?.setupPreservationPending && { setupPreservationPending: true }),
    claim: override?.claim ?? null,
  };
}
