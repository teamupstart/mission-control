import type { WorktreeProvider } from "@shared/types.ts";

/**
 * The provider capability that guarded return of a managed checkout depends on.
 *
 * A destructive return (a native slot's hard reset and clean, or `git worktree remove` of a
 * dirty disposable generation) is safe only when nothing outside the maintenance worker can
 * write to the checkout from the moment its final fingerprint is taken until the next tenant
 * receives it. That includes writes through file descriptors and writable mappings that were
 * already open before the fence, which no path lock, rename, occupancy scan or final rehash can
 * stop. Only the backing storage can enforce it: a volume attached exclusively to one guest,
 * detached from that guest and reattached to the maintenance worker alone.
 *
 * An adapter acquires that exclusion for the exact checkout generation and reports whether it is
 * still in force. A refusal carries the operator-facing reason, and the coordinator keeps the
 * checkout held with that reason. A capability probe result is bound to the provider, backend
 * version and storage configuration, so a changed configuration invalidates it.
 *
 * No deployment this repository ships passes that probe. Ordinary filesystems, including the
 * shared-directory native pool and disposable `git worktree` checkouts, cannot exclude writes
 * through an open descriptor, so their adapters refuse and production enrollment of
 * checkout-owning episodes stays closed (`supportsGuardedEpisodeReturn`).
 */
export interface WriteExclusionTarget {
  provider: WorktreeProvider;
  repoRoot: string;
  path: string;
  episodeId: string;
  generation: string;
}

export interface WriteExclusion {
  /** True while the provider still guarantees exclusion for this exact generation. */
  valid(): boolean;
  release(): void | Promise<void>;
}

export type WriteExclusionResult = { ok: true; exclusion: WriteExclusion } | { ok: false; reason: string };

export type AcquireWriteExclusion = (target: WriteExclusionTarget) => Promise<WriteExclusionResult>;

/** The identity a capability probe result is bound to. Any change invalidates the probe. */
export interface ProviderProbeKey {
  provider: WorktreeProvider;
  backend: string;
  storage: string;
}

/** Why every return on this build is held: the storage, not the checkout. */
export const ORDINARY_FILESYSTEM_HOLD =
  "This checkout is on an ordinary shared filesystem, which cannot block writes through files that are " +
  "already open. Mission Control keeps it in place rather than reset or remove it.";



/**
 * The probe key for a checkout on ordinary local storage. It is reported for diagnostics only:
 * no probe result exists for it, because the capability it would have to prove is absent.
 */
export function ordinaryProbeKey(provider: WorktreeProvider): ProviderProbeKey {
  return { provider, backend: `${process.platform}-local`, storage: "shared-directory" };
}

/** Production adapters: every provider this build supports runs on ordinary storage. */
export const acquireManagedWriteExclusion: AcquireWriteExclusion = async () => ({ ok: false, reason: ORDINARY_FILESYSTEM_HOLD });

/**
 * Whether a provider has a passing capability probe for its current configuration. Admission of
 * a checkout-owning managed episode requires it. No production configuration has one.
 */
export function providerAdmitted(_key: ProviderProbeKey): boolean {
  return false;
}
