/**
 * The provider read-access contract for recovery capture.
 *
 * After Phase 1 records a verified shutdown for an ended episode, the capture worker asks
 * the checkout's provider for read-only maintenance access to the exact volume that holds
 * that checkout generation. The adapter fences a guest restart, proves the volume is detached
 * from every writer and opens it for this reader. A grant is keyed by repository, episode,
 * volume and checkout generation; the worker refuses a grant that names anything else.
 *
 * A grant never authorizes mutation. Capture keeps its scratch, pins and fetch writes in
 * maintenance-owned storage, and Phase 3 rechecks generation, exclusion and the source
 * fingerprint before any reset or removal.
 */
export interface RecoveryReadRequest {
  repoRoot: string;
  episodeId: string;
  /** The checkout path recorded for the owned generation. */
  volume: string;
  generation: string;
}

export interface RecoveryReadGrantOk {
  ok: true;
  /** Where the maintenance reader can read the checkout. Not necessarily `volume`. */
  path: string;
  volume: string;
  generation: string;
  /** Still valid now. The worker rechecks before publication. */
  valid(): boolean;
  release(): void | Promise<void>;
}

export type RecoveryReadGrant = RecoveryReadGrantOk | { ok: false; reason: string };

export type RecoveryReadAccess = (request: RecoveryReadRequest) => Promise<RecoveryReadGrant>;

/**
 * No production provider supplies a detached-volume reader yet, so production enrollment of
 * checkout-owning episodes stays closed. Phase 3 replaces this with the native and disposable
 * Git adapters before admission opens.
 */
export const openRecoveryReadAccess: RecoveryReadAccess = async () => ({
  ok: false,
  reason: "No detached-volume reader is available for this checkout provider yet.",
});
