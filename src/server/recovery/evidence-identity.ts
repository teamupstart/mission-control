/** What identifies one piece of recovery evidence for a return: capture, kind, fingerprint, digest. */
export interface RecoveryEvidenceIdentity {
  captureId: string;
  kind: "published" | "empty";
  fingerprint: string;
  /** The digest the saved item's bytes were verified against; null for a clean proof. */
  digest: string | null;
}

/**
 * The one evidence identity comparison. A return intent's recorded binding (replay) and the
 * recovery worker's revalidation of held evidence (every provider boundary) both ask it, so they
 * cannot disagree about what "the same evidence" means.
 */
export function sameRecoveryEvidence(a: RecoveryEvidenceIdentity, b: RecoveryEvidenceIdentity): boolean {
  return a.captureId === b.captureId && a.kind === b.kind && a.fingerprint === b.fingerprint && a.digest === b.digest;
}
