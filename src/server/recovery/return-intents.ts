import type { DatabaseSync } from "node:sqlite";
import { sameRecoveryEvidence, type RecoveryEvidenceIdentity } from "./evidence-identity.ts";

/**
 * Whether an authorized managed return intent names this native lease, so only the guarded return
 * coordinator may finish that slot's interrupted return. The managed-return schema is read here,
 * beside its owner, and pool reconciliation receives the answer as a dependency.
 */
export function managedReturnAuthorizedForLease(db: DatabaseSync, leaseId: string): boolean {
  try {
    return !!db.prepare("SELECT 1 FROM managed_return_intents WHERE lease_id=? AND state='authorized'").get(leaseId);
  } catch (error) {
    // A pool database without the managed tables (a bare allocator fixture) has no managed returns.
    if (/no such table/.test(String(error))) return false;
    throw error;
  }
}

/** The recovery evidence a return intent was authorized under, as the intent records it. */
export interface IntentEvidenceBinding {
  evidence_id: string;
  evidence_kind: string;
  fingerprint: string;
  evidence_digest: string | null;
}

/**
 * Whether evidence held now is exactly the evidence an intent was authorized under, by the recovery
 * worker's one identity comparison: the same capture, kind, fingerprint and verified digest (null
 * for a clean proof). Every replay that requires the original evidence asks this one question.
 */
export function intentBindsEvidence(intent: IntentEvidenceBinding, evidence: RecoveryEvidenceIdentity): boolean {
  return sameRecoveryEvidence({ captureId: intent.evidence_id, kind: intent.evidence_kind as RecoveryEvidenceIdentity["kind"],
    fingerprint: intent.fingerprint, digest: intent.evidence_digest }, evidence);
}
