import type {
  PersonaWorkloadRequest,
  PersonaWorkloadEvent,
  PersonaWorkloadReconciliation,
  RepositoryViewDescriptor,
} from "@shared/repository-access.ts";

/**
 * Supervisor-owned sinks an in-process executor calls synchronously at a boundary that must
 * survive the supervisor's own process. An executor in another process reports the same facts
 * only through its event stream and replay.
 */
export interface PersonaWorkloadSinks {
  /**
   * The provider returned. Called with the stamped event before it is queued for the stream,
   * in the same tick the reply arrives, so a daemon that dies before reading the stream has
   * already recorded that the execution was spent. `history` is every event emitted before it,
   * in order, so the supervisor can hold the return to the same ordering rule as the stream.
   * A throw here never stops the workload.
   */
  returned?(
    event: Extract<PersonaWorkloadEvent, { type: "persona_returned" }>,
    history: readonly PersonaWorkloadEvent[],
  ): void;
  /** The review's credential ledger. An executor that ignores it records no refusal, so it never retries. */
  credentials?: ReviewCredentials;
}

/**
 * One review's record of the credentials it copied for its provider, spanning every workload of
 * that review. It owns the retry bound, so callers ask it rather than count refusals themselves.
 */
export interface ReviewCredentials {
  /** Record the credential copied for the provider; throws if the provider already refused it. */
  copy(credential: string, source: "login" | readonly string[], provider: "claude" | "codex"): void;
  /** The provider refused the credential this workload copied. */
  reject(diagnostic: string): void;
  /** Spend the review's retry if a refusal since the last retry earned one; false once it is spent. */
  takeRetry(): boolean;
  /** The provider also refused the fresh copy read for the retry. */
  readonly refusedAfterRetry: boolean;
}
export interface PersonaWorkloadExecutor {
  readonly inspectorUnitCapability?: string;
  readonly repositoryEvidenceCapability?: string;
  dispatch(
    request: PersonaWorkloadRequest,
    signal: AbortSignal,
    sinks?: PersonaWorkloadSinks,
  ): AsyncIterable<PersonaWorkloadEvent>;
  reconcile(
    workloadId: string,
    afterSequence: number,
  ): Promise<PersonaWorkloadReconciliation>;
  cancel(workloadId: string, generation: number): Promise<void>;
}
export interface RepositoryMaterializationRequest {
  submissionId: string;
  workloadId: string;
  attemptId: string;
  locator: string;
  digest: string;
}
export interface RepositoryViewLease {
  identity: RepositoryMaterializationRequest;
  descriptor: RepositoryViewDescriptor;
  objectDirectory: string;
  release(): Promise<void>;
}
/** Implementations must check all identity fields and active ownership before filesystem access. */
export interface RepositoryArtifactMaterializer {
  materialize(
    request: RepositoryMaterializationRequest,
    signal: AbortSignal,
  ): Promise<RepositoryViewLease>;
}
