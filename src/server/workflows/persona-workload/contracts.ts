import type {
  PersonaWorkloadRequest,
  PersonaWorkloadEvent,
  PersonaWorkloadReconciliation,
  RepositoryCapabilityReason,
  RepositoryViewDescriptor,
  WorkloadBilling,
  WorkloadProvider,
} from "@shared/repository-access.ts";
import type { ProviderFailureTelemetry } from "../../llm/provider-failure.ts";

/**
 * Internal merge-train activation gate for Gemini Local Inspector.
 *
 * Remains `false` through Phases 2-4 while the SDK and headless adapters land, and flips to
 * `true` in Phase 5 once both transports have recorded live verification and Settings UI
 * readiness is shipped. Re-exported from `providers.ts`.
 */
export const GEMINI_LOCAL_INSPECTOR_READY = false;

/** Whether Gemini Local Inspector execution is active in this process (or opted in for tests). */
export function isGeminiLocalInspectorActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return GEMINI_LOCAL_INSPECTOR_READY || env.MISSION_GEMINI_LOCAL_INSPECTOR_TEST === "1";
}

export interface RepositoryProviderLaunch {
  request: PersonaWorkloadRequest;
  binary: string;
  cwd: string;
  env: Record<string, string>;
  mcp: { command: string; args: string[]; env: Record<string, string> };
  signal: AbortSignal;
}

export interface RepositoryProviderResult {
  verdict: unknown;
  /**
   * The provider's own usage report, unvalidated. A provider that has its reply never throws
   * on reply content: the executor records the return first, then judges verdict and usage.
   */
  usage: unknown;
  providerRunId?: string;
  actualModel?: string;
  billing?: WorkloadBilling;
}

export type RepositoryProvider = (
  launch: RepositoryProviderLaunch,
) => Promise<RepositoryProviderResult>;

export class RepositoryCapabilityError extends Error {
  constructor(readonly reason: RepositoryCapabilityReason) {
    super(reason);
  }
}

/**
 * Non-retryable provider error carrying accumulated multi-turn usage/billing telemetry
 * (for example prompt safety blocks or mid-loop aborts after an earlier billable turn).
 */
export class ProviderTelemetryError extends Error {
  constructor(
    message: string,
    readonly telemetry?: ProviderFailureTelemetry,
  ) {
    super(message);
    this.name = "ProviderTelemetryError";
  }
}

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
  copy(credential: string, source: "login" | readonly string[], provider: WorkloadProvider): void;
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
