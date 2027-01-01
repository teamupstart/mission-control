import { inspectorRefusal } from "./contracts.ts";
import { repositoryCredentialKeys, ReviewCredentialMemory, type ReviewCredentialRequest } from "./credentials.ts";
import {
  geminiSdkCredentialDigest,
  recordGeminiAuthFailure,
  recordGeminiAuthVerified,
  type GeminiAuthFailureKind,
} from "../../llm/gemini-auth-state.ts";
import { geminiGenAiAuth } from "../../llm/gemini-sdk.ts";
import { ProviderFailure } from "../../llm/provider-failure.ts";
import { LiveRunDraining } from "../../live-run.ts";
import { FIXED_OS_EXECUTABLES } from "../../executables/catalog.ts";
import { openRepositoryAuditJournal } from "./audit-journal.ts";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  REPOSITORY_EVIDENCE_CAPABILITY, INSPECTOR_UNIT_CAPABILITY,
  PersonaWorkloadRequestSchema,
  PersonaWorkloadResultSchema,
  parseRepositoryWorkloadVerdict,
  RepositoryViewDescriptorSchema,
  type PersonaWorkloadEvent,
  type PersonaWorkloadRequest,
  type PersonaWorkloadResult,
  type PersonaWorkloadReconciliation,
  type WorkloadBilling,
  type WorkloadProvider,
} from "@shared/repository-access.ts";
import type {
  PersonaWorkloadExecutor,
  PersonaWorkloadSinks,
  RepositoryArtifactMaterializer,
  RepositoryViewLease,
} from "./contracts.ts";
import { REPOSITORY_PROVIDERS, repositoryProviderError, type RepositoryProvider } from "./providers.ts";

/** The only PATH any repository reviewer process starts with. Probes import it so they test what runs. */
export const REPOSITORY_CONFINED_PATH = "/usr/bin:/bin";

interface Job {
  request: PersonaWorkloadRequest;
  /** The owning dispatch's sinks. A replay observer cannot replace them. */
  sinks: PersonaWorkloadSinks | undefined;
  controller: AbortController;
  generation: number;
  events: PersonaWorkloadEvent[];
  done: Promise<void>;
  terminal: boolean;
}
export interface LocalPersonaWorkloadExecutorOptions {
  materializer: RepositoryArtifactMaterializer;
  repositoryMcpBundle: string;
  nodeBinary: string;
  /** Variables `nodeBinary` needs to run as Node.js, such as `ELECTRON_RUN_AS_NODE`. */
  nodeEnvironment?: Readonly<Record<string, string>>;
  gitBinary: string;
  providerBinary: (
    provider: WorkloadProvider,
    transport?: PersonaWorkloadRequest["execution"]["transport"],
  ) => Promise<string>;
  /** After registration the durable owner removes this home once its process group is empty. */
  ownWorkspace?: (workloadId: string, path: string) => void;
  /** Explicit provider authentication only. Never pass the daemon environment or Mission credentials. */
  providerEnvironment: (
    provider: WorkloadProvider, privateHome: string, review?: ReviewCredentialRequest,
  ) => Promise<Record<string, string>>;
  providers?: Partial<Record<WorkloadProvider, RepositoryProvider>>;
}
/** Unwired reference executor. Durable dispatch and reconciliation belong to Phase 3. */
export class LocalPersonaWorkloadExecutor implements PersonaWorkloadExecutor {
  readonly inspectorUnitCapability = INSPECTOR_UNIT_CAPABILITY;
  readonly repositoryEvidenceCapability = REPOSITORY_EVIDENCE_CAPABILITY;
  private readonly jobs = new Map<string, Job>();
  private readonly cancelled = new Map<string, number>();
  constructor(private readonly options: LocalPersonaWorkloadExecutorOptions) {}
  async *dispatch(
    raw: PersonaWorkloadRequest,
    signal: AbortSignal,
    sinks?: PersonaWorkloadSinks,
  ): AsyncIterable<PersonaWorkloadEvent> {
    const request = PersonaWorkloadRequestSchema.parse(raw);
    let job = this.jobs.get(request.workloadId);
    const ownsJob = job === undefined;
    if (job && JSON.stringify(job.request) !== JSON.stringify(request))
      throw Error("Conflicting workload replay");
    if (!job) {
      job = {
        request,
        sinks,
        controller: new AbortController(),
        generation: request.cancellationGeneration,
        events: [],
        done: Promise.resolve(),
        terminal: false,
      };
      this.jobs.set(request.workloadId, job);
      const abort = () => job!.controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      if (
        signal.aborted ||
        (this.cancelled.get(request.workloadId) ?? -1) >=
          request.cancellationGeneration
      )
        abort();
      job.done = this.run(job).finally(() =>
        signal.removeEventListener("abort", abort),
      );
    }
    // Only the creator owns cancellation. An observer can leave a live or completed replay.
    let position = 0;
    try {
      while (ownsJob || !signal.aborted) {
        if (position < job.events.length)
          yield structuredClone(job.events[position++]!);
        else if (job.terminal) return;
        else await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      if (ownsJob && !job.terminal) {
        job.controller.abort();
        await job.done;
      }
    }
  }
  async reconcile(
    workloadId: string,
    afterSequence: number,
  ): Promise<PersonaWorkloadReconciliation> {
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0)
      throw Error("Invalid replay cursor");
    const job = this.jobs.get(workloadId);
    return {
      workloadId,
      state: !job ? "unknown" : job.terminal ? "terminal" : "running",
      events:
        job?.events
          .filter((e) => e.sequence > afterSequence)
          .map((e) => structuredClone(e)) ?? [],
    };
  }
  async cancel(workloadId: string, generation: number): Promise<void> {
    if (!Number.isSafeInteger(generation) || generation < 0)
      throw Error("Invalid cancellation generation");
    const job = this.jobs.get(workloadId);
    if (
      generation < (this.cancelled.get(workloadId) ?? -1) ||
      (job && generation < job.generation)
    )
      return;
    this.cancelled.set(workloadId, generation);
    if (job) {
      job.generation = generation;
      job.controller.abort();
      await job.done;
    }
  }
  private async run(job: Job): Promise<void> {
    const { request } = job;
    let root: string | undefined;
    let registeredHome = false;
    let lease: RepositoryViewLease | undefined;
    const stamp = (payload: Record<string, unknown>) => ({
      ...payload,
      eventId: randomUUID(),
      workloadId: request.workloadId,
      attemptId: request.attemptId,
      sequence: job.events.length + 1,
      timestamp: Date.now(),
    } as PersonaWorkloadEvent);
    const emit = (payload: Record<string, unknown>) => job.events.push(stamp(payload));
    const remaining = Math.min(
      request.deadline - Date.now(),
      request.budgets.attemptMs,
    );
    let deadlineExpired = false;
    const timer = setTimeout(
      () => {
        deadlineExpired = true;
        job.controller.abort();
      },
      Math.max(0, remaining),
    );
    let journal:
      | Awaited<ReturnType<typeof openRepositoryAuditJournal>>
      | undefined;
    let auditTimer: ReturnType<typeof setInterval> | undefined;
    let auditFailed = false;
    let usage: Record<string, number> | undefined;
    let providerRunId: string | undefined;
    let actualModel: string | undefined;
    let billing: WorkloadBilling | undefined;
    let providerLaunched = false;
    let sdkCredentialDigest: string | undefined;
    let result: PersonaWorkloadResult = {
      status: "failed",
      code: "artifact_unavailable",
    };
    try {
      emit({ type: "accepted" });
      if (remaining <= 0) throw Error("deadline");
      job.controller.signal.throwIfAborted();
      const identity = {
        submissionId: request.submissionId,
        workloadId: request.workloadId,
        attemptId: request.attemptId,
        locator: request.artifact.locator,
        digest: request.artifact.digest,
      };
      root = await mkdtemp(join(tmpdir(), "mission-repository-workload-"));
      if (this.options.ownWorkspace) {
        this.options.ownWorkspace(request.workloadId, root);
        registeredHome = true;
      }
      const cwd = join(root, "provider");
      await mkdir(cwd);
      const privateHome = join(root, "credentials");
      await mkdir(privateHome, { mode: 0o700 });
      result = { status: "failed", code: "provider_unavailable" };
      const auth = await this.options.providerEnvironment(
        request.execution.provider,
        privateHome,
        {
          credentials: job.sinks?.credentials,
          signal: job.controller.signal,
          deadline: request.deadline,
          transport: request.execution.transport,
        },
      );
      const allowed = new Set(
        repositoryCredentialKeys(request.execution.provider, request.execution.transport),
      );
      if (Object.keys(auth).some((k) => !allowed.has(k)))
        throw Error("Unexpected provider credential family");
      if (request.execution.provider === "gemini" && request.execution.transport === "sdk") {
        const sdkAuth = geminiGenAiAuth(auth);
        if (sdkAuth) sdkCredentialDigest = geminiSdkCredentialDigest(sdkAuth, auth);
      }
      job.controller.signal.throwIfAborted();
      result = { status: "failed", code: "artifact_unavailable" };
      lease = await this.options.materializer.materialize(
        identity,
        job.controller.signal,
      );
      RepositoryViewDescriptorSchema.parse(lease.descriptor);
      if (
        Object.entries(identity).some(
          ([key, value]) =>
            lease!.identity[key as keyof typeof identity] !== value,
        ) ||
        lease.descriptor.snapshotDigest !== identity.digest
      )
        throw Error("artifact identity mismatch");
      job.controller.signal.throwIfAborted();
      emit({ type: "repository_verified" });
      const auditPath = join(root, "audit.jsonl"),
        descriptor = join(root, "descriptor.json");
      await writeFile(auditPath, "", { mode: 0o600 });
      await writeFile(
        descriptor,
        JSON.stringify({
          view: lease.descriptor,
          objectDirectory: lease.objectDirectory,
          gitBinary: this.options.gitBinary,
          workloadId: request.workloadId,
          attemptId: request.attemptId,
          budgets: request.budgets,
          auditPath,
          deadline: request.deadline,
          inspectorUnit: request.inspectorUnit,
          ...(request.accounting.purpose === "inspector_review" && !request.inspectorUnit
            ? { verifyWorktreeAbsenceByDefault: true } : {}),
        }),
        { mode: 0o600 },
      );
      journal = await openRepositoryAuditJournal(auditPath, request, (audit) =>
        emit({ type: "repository_query", audit }),
      );
      auditTimer = setInterval(() => {
        void journal!.drain().catch(() => {
          auditFailed = true;
          job.controller.abort();
        });
      }, 50);
      const nodeEnvironment = this.options.nodeEnvironment ?? {};
      let providerPath = REPOSITORY_CONFINED_PATH;
      if (isAbsolute(this.options.nodeBinary)) {
        // Resolve env-node launchers without exposing every executable next to the host's Node.
        const bin = join(root, "bin");
        await mkdir(bin);
        await symlink(this.options.nodeBinary, join(bin, "node"));
        providerPath = bin + ":" + providerPath;
      }
      const isGeminiHeadless =
        request.execution.provider === "gemini" && request.execution.transport === "headless";
      let agyGeminiDir: string | undefined;
      if (isGeminiHeadless) {
        agyGeminiDir = join(root, "agy-gemini-dir");
        await mkdir(agyGeminiDir, { mode: 0o700 });
      }
      const env = {
        ...auth,
        ...nodeEnvironment,
        // Phase 1 spike: `agy acp` 1.6.1 reads `$HOME/.gemini/antigravity-cli/antigravity-oauth-token`
        // for Google OAuth, so headless preserves real `HOME` while isolating `--gemini-dir` inside
        // `<workloadRoot>/agy-gemini-dir` (mode 0700).
        HOME: isGeminiHeadless ? (process.env.HOME || homedir()) : cwd,
        ...(agyGeminiDir ? { MISSION_AGY_GEMINI_DIR: agyGeminiDir } : {}),
        CODEX_HOME: privateHome,
        CLAUDE_CONFIG_DIR: cwd,
        PATH: providerPath,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      };
      result = { status: "failed", code: "provider_unavailable" };
      emit({ type: "persona_started" });
      providerLaunched = true;
      const runProvider = this.options.providers?.[request.execution.provider]
        ?? REPOSITORY_PROVIDERS[request.execution.provider];
      const output = await runProvider({
        request,
        binary: await this.options.providerBinary(
          request.execution.provider,
          request.execution.transport,
        ),
        cwd,
        env,
        mcp: {
          command: FIXED_OS_EXECUTABLES.env,
          args: [
            "-i",
            `PATH=${REPOSITORY_CONFINED_PATH}`,
            ...Object.entries(nodeEnvironment).map(([key, value]) => `${key}=${value}`),
            `REPOSITORY_MCP_DESCRIPTOR=${descriptor}`,
            this.options.nodeBinary,
            this.options.repositoryMcpBundle,
          ],
          env: {},
        },
        signal: job.controller.signal,
      });
      // Before anything judges the reply: a returned response has spent its execution even if
      // its usage, audit seal or verdict is rejected below. The supervisor's sink records it
      // durably in this same tick, before the stream can carry it, so it survives the daemon.
      const known = request.inspectorUnit && PersonaWorkloadResultSchema.options[0].shape.usage.safeParse(output.usage);
      const returned = stamp({ type: "persona_returned", ...(known?.success ? { usage: known.data } : {}) }) as Extract<PersonaWorkloadEvent, { type: "persona_returned" }>;
      try {
        job.sinks?.returned?.(structuredClone(returned), structuredClone(job.events));
      } catch {
        // The supervisor still records the queued event in order, or recovers it from replay.
      }
      job.events.push(returned);
      usage = PersonaWorkloadResultSchema.options[0].shape.usage.parse(
        output.usage,
      );
      providerRunId = output.providerRunId;
      actualModel = output.actualModel;
      billing = output.billing;
      // The provider owns the MCP child and closes it before returning. Drain only complete records.
      result = { status: "failed", code: "audit_unavailable" };
      clearInterval(auditTimer);
      auditTimer = undefined;
      await journal.finish(job.controller.signal);
      result = { status: "failed", code: "invalid_verdict",
        ...((output.unverifiedObligations || inspectorRefusal(request, output.verdict)) && { unverifiedObligations: true }) };
      const parsed = parseRepositoryWorkloadVerdict(request, output.verdict);
      if (!parsed.success) throw parsed.error;
      const verdict = parsed.data.kind === "persona_verdict" ? parsed.data.verdict : null;
      const evidence = !verdict ? [] : verdict.verdict === "pass"
        ? verdict.approvalDetails.evidence
        : verdict.requestedChanges.flatMap(c => c.evidence);
      const handles = journal.handles;
      for (const reference of evidence)
        if (
          reference.kind === "repository" &&
          !handles.some(
            (h) =>
              h.operationId === reference.operationId &&
              h.evidenceHandleId === reference.evidenceHandleId,
          )
        )
          throw Error("Invalid repository evidence reference");
      result = PersonaWorkloadResultSchema.parse({
        status: "completed",
        result: parsed.data,
        usage,
        ...(providerRunId ? { providerRunId } : {}),
        ...(actualModel ? { actualModel } : {}),
        ...(billing ? { billing } : {}),
      });
    } catch (error) {
      if (error instanceof LiveRunDraining) result = { status: "failed", code: "live_run_draining" };
      else if (error instanceof ProviderFailure || (result.status === "failed" && result.code === "provider_unavailable"))
        result = repositoryProviderError(error);
      if (providerLaunched && result.status === "failed" && result.providerFailure === "authentication") {
        const credentials = job.sinks?.credentials;
        credentials?.reject(result.diagnostic ?? result.code);
        if (credentials instanceof ReviewCredentialMemory && credentials.keychainRejected) delete result.diagnostic;
      }
    } finally {
      clearTimeout(timer);
      clearInterval(auditTimer);
      // Capture any failure telemetry before teardown (lease release, workspace removal,
      // abort/deadline, or audit drain) can replace `result` with an infrastructure failure.
      const priorUsage = result.status === "failed" ? result.usage : undefined;
      const priorActualModel = result.status === "failed" ? result.actualModel : undefined;
      const priorBilling = result.status === "failed" ? result.billing : undefined;
      await journal?.drain().catch(() => {
        auditFailed = true;
      });
      await journal?.close().catch(() => {
        auditFailed = true;
      });
      try {
        await lease?.release();
      } catch {
        result = { status: "failed", code: "artifact_unavailable" };
      }
      if (root && !registeredHome)
        await rm(root, { recursive: true, force: true }).catch(() => {
          result = { status: "failed", code: "artifact_unavailable" };
        });
      if (
        job.controller.signal.aborted ||
        deadlineExpired ||
        Date.now() >= request.deadline
      ) {
        emit({ type: "cancelled" });
        result = {
          status: "failed",
          code:
            deadlineExpired || Date.now() >= request.deadline
              ? "deadline"
              : "cancelled",
        };
      }
      if (auditFailed) result = { status: "failed", code: "audit_unavailable" };
      const finalUsage = usage ?? priorUsage;
      const finalActualModel = actualModel ?? priorActualModel;
      const finalBilling = billing ?? priorBilling;
      if (result.status === "failed" && (finalUsage || finalActualModel || finalBilling)) {
        result = {
          ...result,
          ...(finalUsage ? { usage: finalUsage } : {}),
          ...(providerRunId ? { providerRunId } : {}),
          ...(finalActualModel ? { actualModel: finalActualModel } : {}),
          ...(finalBilling ? { billing: finalBilling } : {}),
        };
      }
      if (
        request.execution.provider === "gemini" &&
        request.execution.transport === "sdk" &&
        providerLaunched &&
        sdkCredentialDigest
      ) {
        if (result.status === "completed") {
          recordGeminiAuthVerified("sdk", sdkCredentialDigest);
        } else if (result.status === "failed" && result.providerFailure === "authentication") {
          recordGeminiAuthFailure("sdk", "authentication", result.diagnostic ?? result.code, sdkCredentialDigest);
        }
      }
      if (
        request.execution.provider === "gemini" &&
        request.execution.transport === "headless" &&
        providerLaunched
      ) {
        if (result.status === "completed") {
          recordGeminiAuthVerified("headless");
        } else if (result.status === "failed" && result.providerFailure === "authentication") {
          const diagnostic = result.diagnostic ?? result.code;
          const kind: GeminiAuthFailureKind = result.providerAuthFailure ?? "signed-out";
          recordGeminiAuthFailure("headless", kind, diagnostic);
        }
      }
      emit({ type: "terminal", capability: request.requiredCapability, result });
      job.terminal = true;
    }
  }
}
