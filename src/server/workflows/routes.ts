import type { Context, Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { TypeOf, ZodTypeAny } from "zod";
import {
  EDITABLE_INTENT_FLAG_ID,
  WORKFLOW_DECISION_RECORDING_FLAG,
  WORKFLOW_INBOX_CARDS_FLAG_ID,
} from "@shared/feature-flag-registry.ts";
import {
  ArchiveWorkflowSchema,
  CancelAndPublishSchema,
  CancelWorkflowRunSchema,
  CreateWorkflowSchema,
  DeleteWorkflowSchema,
  GrantWorkflowRepairRoundsSchema,
  IntentAdoptSchema,
  OverrideWorkflowEvidenceReadinessSchema,
  PublishWorkflowSchema,
  ReadWorkflowCommandOutputSchema,
  ReattachWorkflowBindingSchema,
  RecheckWorkflowInspectorSchema,
  WaiveWorkflowInspectorSchema,
  RecordWorkflowDecisionSchema,
  RemoveWorkflowPersonaDirectiveSchema,
  RestartFullWorkflowSchema,
  ResubmitWorkflowSchema,
  RetryWorkflowDeliverySchema,
  RetryWorkflowEvidenceReadinessSchema,
  RetryWorkflowRunSchema,
  ResolveWorkflowDeliverySchema,
  SetWorkflowNodesDisabledSchema,
  SetWorkflowPersonaDirectiveSchema,
  SkipWorkflowStageSchema,
  ShipReviewSchema,
  SubmitWorkflowSchema,
  UnarchiveWorkflowSchema,
  UpdateBuiltinWorkflowRoundLimitSchema,
  UpdateWorkflowSchema,
  ValidateWorkflowSchema,
  WorkflowEvidenceCoverageClaimSchema,
  WorkflowRetainedEvidenceLocatorSchema,
  WorkflowRunActionSchema,
} from "@shared/protocol.ts";
import { TASK_KIND_INFO, type HarnessLaunchedTaskKind } from "@shared/task.ts";
import {
  JSON_UTF8_MAX_BYTES_PER_CHAR,
  WORKFLOW_BODY_MAX_BYTES,
  WORKFLOW_EVIDENCE_COVERAGE_LIMITS,
  WORKFLOW_LIMITS,
  WORKFLOW_RUN_STATUSES,
  type TestEvidenceAuditAggregate,
} from "@shared/workflow.ts";
import { isRecoveryRequestOfRun, resubmitMoveName } from "@shared/workflow-recovery-moves.ts";
import { WORKFLOW_DECISION_DESKTOP_REQUIRED } from "@shared/session-control-authorization.ts";
import { featureEnabled, type requireFeature as RequireFeatureFn } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import type { QueueManager } from "../queue.ts";
import type { WorkflowEngineRouter } from "../workflow-engines/index.ts";
import { sessionControlActor, sessionControlCallerRefusal } from "../session-control.ts";
import { sessionControlAuthorization, type AuthorizeSessionControl, type AuthorizeWorkflowDecision } from "../session-control-authorization.ts";
import { offeredWorkflows } from "./config.ts";
import { mergedPage } from "./mcp.ts";
import { CommandArtifactReadError } from "./command-artifacts.ts";
import { readSubmissionImageBody, WorkflowImageEvidenceError } from "./images.ts";
import type {
  WorkflowDeleteMutation,
  WorkflowManager,
  WorkflowMutation,
  WorkflowPublishMutation,
  WorkflowRuntimeMutation,
  WorkflowValidationMutation,
} from "./manager.ts";
import { postRecovery, reattachmentOrigin, workflowAuthorization } from "./recovery-move.ts";
import { redactUnverifiedResponse } from "./session-redaction.ts";
import { projectInboxStageLedger, workflowStageLedgerEnabled } from "./stage-ledger.ts";
import { decodeWorkflowRunCursor } from "./store.ts";
import { TEST_EVIDENCE_AUDIT_SCAN_LIMIT } from "./test-evidence-audit.ts";

const WORKFLOW_READINESS_RETRY_BODY_MAX_BYTES = 200 * JSON_UTF8_MAX_BYTES_PER_CHAR + 1024;
const WORKFLOW_READINESS_OVERRIDE_BODY_MAX_BYTES =
  (200 + WORKFLOW_LIMITS.readinessOverrideReason) * JSON_UTF8_MAX_BYTES_PER_CHAR + 1024;
const WORKFLOW_EVIDENCE_COVERAGE_BODY_MAX_BYTES =
  WORKFLOW_EVIDENCE_COVERAGE_LIMITS.aggregateJsonBytes * JSON_UTF8_MAX_BYTES_PER_CHAR
  + 8 * 1024;

export interface V1WorkflowRouteDeps {
  workflowManager: () => WorkflowManager | null;
  workflowRouter: () => Pick<WorkflowEngineRouter, "runs" | "shipReview"> | null;
  queues: QueueManager;
  authorizeSessionControl?: AuthorizeSessionControl;
  authorizeWorkflowDecision: AuthorizeWorkflowDecision;
  isOperatorDashboardRequest: (c: Context) => boolean;
  isIntentOperator: (c: Context) => boolean;
  trustedLoopbackJsonRequest: (c: Context) => boolean;
  requireFeature: typeof RequireFeatureFn;
}

export function workflowRuntimeFailure(
  c: Context,
  result: Exclude<WorkflowRuntimeMutation<unknown>, { ok: true }>,
) {
  const status =
    result.reason === "not_found" ? 404
    : result.reason === "session_unavailable" ? 404
    : result.reason === "unsupported_mode" ? 422
    : result.reason === "stale_capture" ? 409
    : 409;
  return c.json({
    error: result.message,
    code: `workflow_${result.reason}`,
    current: result.current ?? null,
  }, status);
}

export function workflowImageFailure(
  c: Context,
  error: unknown,
  fallback: string,
) {
  const known = error instanceof WorkflowImageEvidenceError ? error : null;
  return c.json({
    error: known?.message ?? fallback,
    code: known?.code ?? "workflow_evidence_failed",
  }, (known?.status ?? 409) as 400 | 403 | 404 | 409 | 410);
}

/**
 * Registers the Workflow Library definition routes and all V1-only runtime routes:
 * `/api/workflows/*` (status, audit, CRUD, publish), V1 binding evidence/submit/reattach routes,
 * `/api/sessions/:id/workflow-review`, `/api/sessions/:id/workflow-input-decisions`,
 * `/api/sessions/:id/workflow-evidence/coverage*`, `/api/sessions/:id/workflow-evidence/:clientItemId`,
 * and every `/api/workflow-runs*` route.
 *
 * Must be mounted after `/api/workflows/config` and `/api/workflows/trust` so literal paths
 * match before `/api/workflows/:id`.
 */
export function registerV1WorkflowRoutes(app: Hono, deps: V1WorkflowRouteDeps): void {
  const {
    workflowManager,
    workflowRouter,
    queues,
    authorizeSessionControl,
    authorizeWorkflowDecision,
    isOperatorDashboardRequest,
    isIntentOperator,
    trustedLoopbackJsonRequest,
    requireFeature,
  } = deps;

  const workflowFailure = (
    c: Context,
    result: Exclude<
      WorkflowMutation | WorkflowDeleteMutation | WorkflowPublishMutation | WorkflowValidationMutation,
      { ok: true }
    >,
    expectedRevision?: number,
  ) => {
    if (result.reason === "not_found") {
      return c.json({ error: "no such workflow", code: "workflow_not_found" }, 404);
    }
    if (result.reason === "engine_off") {
      return c.json({
        error: "Turn on Workflows V2 in Settings > Feature flags to create a V2 workflow.",
        code: "workflow_engine_off",
      }, 403);
    }
    const current = result.current;
    const manager = workflowManager();
    const currentSummary = current && manager ? manager.store.summary(current) : null;
    const body = {
      error: result.reason.replaceAll("_", " "),
      code: `workflow_${result.reason}`,
      expectedRevision: expectedRevision ?? null,
      currentRevision: current?.draftRevision ?? null,
      current: currentSummary,
    };
    if (result.reason === "builtin") {
      return c.json({
        ...body,
        error: "this workflow ships with Mission Control: only its maximum repair rounds can be "
          + "changed, and it cannot be edited, published, archived, restored, or deleted. "
          + "Duplicate it to make a copy you own.",
      }, 409);
    }
    if (result.reason === "not_builtin") {
      return c.json({
        ...body,
        error: "only a built-in workflow takes a round limit in place: edit this workflow's draft "
          + "and publish it instead.",
      }, 409);
    }
    return c.json(body, 409);
  };

  const kindDefaultFailure = (
    c: Context,
    kinds: readonly HarnessLaunchedTaskKind[],
    verb: "archiving" | "deleting",
  ) =>
    c.json({
      error: `Used as the dispatch default for ${kinds.map((kind) => TASK_KIND_INFO[kind].label).join(", ")}. `
        + `Choose another dispatch default before ${verb} this workflow`,
    }, 409);

  app.get("/api/workflows", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const raw = c.req.query("includeArchived");
    if (raw !== undefined && raw !== "true" && raw !== "false") {
      return c.json({ error: "includeArchived must be true or false" }, 400);
    }
    return c.json(offeredWorkflows(manager.list(raw === "true")));
  });

  app.get("/api/workflows/status", (c) => {
    const manager = workflowManager();
    return manager
      ? c.json(manager.status())
      : c.json({ error: "Workflow manager unavailable" }, 503);
  });

  // Read-only advisory telemetry over events the engine already appended, on a literal
  // path registered before `/api/workflows/:id` so the id route cannot swallow it.
  app.get("/api/workflows/test-evidence-audit", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const raw = c.req.query("limit");
    const limit = raw === undefined ? TEST_EVIDENCE_AUDIT_SCAN_LIMIT : Number(raw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > TEST_EVIDENCE_AUDIT_SCAN_LIMIT) {
      return c.json({
        error: `limit must be an integer from 1 through ${TEST_EVIDENCE_AUDIT_SCAN_LIMIT}`,
      }, 400);
    }
    return c.json(await manager.testEvidenceAudit(limit) satisfies TestEvidenceAuditAggregate);
  });

  app.post("/api/workflows", bodyLimit({
    maxSize: WORKFLOW_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "Workflow request is too large" }, 413),
  }), async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, CreateWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.create(parsed.data);
    return result.ok ? c.json({ workflow: result.workflow, summary: result.summary }, 201) : workflowFailure(c, result);
  });
  app.get("/api/workflows/:id/versions", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const versions = manager.versions(c.req.param("id"));
    return versions ? c.json(versions) : c.json({ error: "no such workflow" }, 404);
  });
  app.get("/api/workflows/:id/versions/:version", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const versionNumber = Number(c.req.param("version"));
    if (!Number.isSafeInteger(versionNumber) || versionNumber < 1) {
      return c.json({ error: "version must be a positive integer" }, 400);
    }
    const version = manager.version(c.req.param("id"), versionNumber);
    return version ? c.json(version) : c.json({ error: "no such workflow version" }, 404);
  });
  app.get("/api/workflows/:id/versions/:version/export", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const versionNumber = Number(c.req.param("version"));
    if (!Number.isSafeInteger(versionNumber) || versionNumber < 1) {
      return c.json({ error: "version must be a positive integer" }, 400);
    }
    const exported = manager.exportVersion(c.req.param("id"), versionNumber);
    if (!exported) return c.json({ error: "no such workflow version" }, 404);
    c.header("Content-Disposition", `attachment; filename="workflow-version-${versionNumber}.json"`);
    return c.json(exported);
  });
  app.get("/api/workflows/:id", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const detail = manager.get(c.req.param("id"));
    return detail ? c.json(detail) : c.json({ error: "no such workflow" }, 404);
  });
  app.patch("/api/workflows/:id", bodyLimit({
    maxSize: WORKFLOW_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "Workflow request is too large" }, 413),
  }), async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, UpdateWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.update(c.req.param("id"), parsed.data);
    return result.ok ? c.json({ workflow: result.workflow, summary: result.summary }) : workflowFailure(c, result, parsed.data.expectedDraftRevision);
  });
  app.put("/api/workflows/:id/round-limit", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, UpdateBuiltinWorkflowRoundLimitSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.setBuiltinRoundLimit(c.req.param("id"), parsed.data.maxRepairRounds,
      undefined, parsed.data.judgeRepairPolicy);
    return result.ok ? c.json({ workflow: result.workflow, summary: result.summary }) : workflowFailure(c, result);
  });
  app.delete("/api/workflows/:id", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, ArchiveWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.archive(c.req.param("id"), parsed.data.expectedDraftRevision);
    if (!result.ok && result.reason === "kind_default") return kindDefaultFailure(c, result.kinds, "archiving");
    return result.ok ? c.json({ workflow: result.workflow, summary: result.summary }) : workflowFailure(c, result, parsed.data.expectedDraftRevision);
  });
  app.post("/api/workflows/:id/unarchive", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, UnarchiveWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.unarchive(c.req.param("id"), parsed.data.expectedDraftRevision);
    return result.ok ? c.json({ workflow: result.workflow, summary: result.summary }) : workflowFailure(c, result, parsed.data.expectedDraftRevision);
  });
  app.post("/api/workflows/:id/delete", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, DeleteWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.remove(c.req.param("id"), parsed.data.expectedDraftRevision);
    if (!result.ok && result.reason === "kind_default") return kindDefaultFailure(c, result.kinds, "deleting");
    return result.ok ? c.json({ ok: true, id: result.id }) : workflowFailure(c, result, parsed.data.expectedDraftRevision);
  });
  app.post("/api/workflows/:id/validate", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, ValidateWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.validate(c.req.param("id"), parsed.data.expectedDraftRevision);
    if (!result.ok) return workflowFailure(c, result, parsed.data.expectedDraftRevision);
    return result.valid
      ? c.json({ valid: true, diagnostics: result.diagnostics })
      : c.json({ valid: false, diagnostics: result.diagnostics }, 422);
  });
  app.post("/api/workflows/:id/publish", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, PublishWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.publish(c.req.param("id"), parsed.data.expectedDraftRevision, undefined, parsed.data.requestId,
      { source: "library" });
    if (!result.ok && result.reason === "validation") {
      return c.json({ error: "workflow validation failed", code: "workflow_validation", diagnostics: result.diagnostics ?? [] }, 422);
    }
    return result.ok
      ? c.json({ workflow: result.workflow, summary: result.summary, version: result.version, idempotent: result.idempotent })
      : workflowFailure(c, result, parsed.data.expectedDraftRevision);
  });

  // --- V1-only evidence, submission, reattach, and run routes ---
  app.get("/api/workflow-bindings/:id/evidence", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const staged = manager.stagedEvidence(c.req.param("id"));
    return staged ? c.json(staged) : c.json({ error: "no such workflow binding" }, 404);
  });
  app.post(
    "/api/workflow-bindings/:id/evidence/coverage",
    bodyLimit({
      maxSize: WORKFLOW_EVIDENCE_COVERAGE_BODY_MAX_BYTES,
      onError: (c) => c.json({ error: "Workflow coverage request is too large" }, 413),
    }),
    async (c) => {
      const manager = workflowManager();
      if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
      const parsed = await parseBody(c, WorkflowEvidenceCoverageClaimSchema);
      if (!parsed.ok) return parsed.res;
      try {
        const staged = await manager.stageCoverage(c.req.param("id"), [parsed.data]);
        return staged ? c.json(staged) : c.json({ error: "no such workflow binding" }, 404);
      } catch (error) {
        return workflowImageFailure(c, error, "Workflow coverage could not be staged");
      }
    },
  );
  app.delete("/api/workflow-bindings/:id/evidence/coverage/:clientCriterionId", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const staged = manager.removeStagedCoverage(
      c.req.param("id"),
      c.req.param("clientCriterionId"),
    );
    return staged ? c.json(staged) : c.json({ error: "no such workflow binding" }, 404);
  });
  app.delete("/api/workflow-bindings/:id/evidence/:clientItemId", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    try {
      const staged = manager.removeStagedEvidence(
        c.req.param("id"),
        c.req.param("clientItemId"),
      );
      return staged ? c.json(staged) : c.json({ error: "no such workflow binding" }, 404);
    } catch (error) {
      return workflowImageFailure(c, error, "Remove criterion links before removing evidence");
    }
  });
  app.get("/api/sessions/:id/workflow-input-decisions", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const result = manager.completionOperatorAnswers(c.req.param("id"));
    return result.ok ? c.json(result.value) : workflowRuntimeFailure(c, result);
  });
  app.post(
    "/api/sessions/:id/workflow-evidence/coverage",
    bodyLimit({
      maxSize: WORKFLOW_EVIDENCE_COVERAGE_BODY_MAX_BYTES,
      onError: (c) => c.json({ error: "Workflow coverage request is too large" }, 413),
    }),
    async (c) => {
      const manager = workflowManager();
      if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
      const parsed = await parseBody(c, WorkflowEvidenceCoverageClaimSchema);
      if (!parsed.ok) return parsed.res;
      try {
        const staged = await manager.stageCoverageForSession(c.req.param("id"), [parsed.data]);
        return staged ? c.json(staged) : c.json({ error: "no such live workflow session" }, 404);
      } catch (error) {
        return workflowImageFailure(c, error, "Workflow coverage could not be staged");
      }
    },
  );
  app.delete("/api/sessions/:id/workflow-evidence/coverage/:clientCriterionId", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const staged = manager.removeStagedCoverageForSession(
      c.req.param("id"),
      c.req.param("clientCriterionId"),
    );
    return staged ? c.json(staged) : c.json({ error: "no such live workflow session" }, 404);
  });
  app.delete("/api/sessions/:id/workflow-evidence/:clientItemId", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    try {
      const staged = manager.removeStagedEvidenceForSession(
        c.req.param("id"),
        c.req.param("clientItemId"),
      );
      return staged ? c.json(staged) : c.json({ error: "no such live workflow session" }, 404);
    } catch (error) {
      return workflowImageFailure(c, error, "Remove criterion links before removing evidence");
    }
  });
  app.post("/api/workflow-bindings/:id/evidence/reattach", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, WorkflowRetainedEvidenceLocatorSchema);
    if (!parsed.ok) return parsed.res;
    try {
      return c.json(manager.reattachRetainedEvidence(c.req.param("id"), parsed.data));
    } catch (error) {
      const known = error instanceof WorkflowImageEvidenceError ? error : null;
      return c.json({
        error: known?.message ?? "Historical workflow evidence could not be staged",
        code: known?.code ?? "workflow_evidence_failed",
      }, (known?.status ?? 409) as 400 | 403 | 404 | 409 | 410);
    }
  });
  postRecovery(app, "submit", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, SubmitWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    try {
      const prior = featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID) ? manager.store.latestRunForBinding(c.req.param("id")!) : null;
      const runAgain = prior?.status === "failed" && manager.store.runSummary(prior.id)?.recovery?.primary === "run-again";
      const result = manager.enqueueSubmit(c.req.param("id")!, parsed.data);
      if (!result.ok) return workflowRuntimeFailure(c, result);
      const response = c.json(
        { ...manager.presentRunResult(result.value), idempotent: result.idempotent ?? false },
        result.idempotent ? 200 : 202,
      );
      return runAgain && prior.id !== result.value.run.id
        ? { store: manager.store, result, response, runId: prior.id, move: "run-again" }
        : response;
    } catch (error) {
      return workflowImageFailure(c, error, "Workflow evidence could not be staged");
    }
  });
  app.post("/api/sessions/:id/workflow-review", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, ShipReviewSchema);
    if (!parsed.ok) return parsed.res;
    const sessionId = c.req.param("id");
    // V2 reviews what the session submits, so it has no use for images attached here.
    const onV2 = workflowRouter()?.shipReview(sessionId, parsed.data.requestId, parsed.data.engine);
    const started = onV2 ? null : await manager.startBuiltinReview(sessionId, parsed.data);
    const result = onV2 ?? (started!.ok ? { ...started!, value: manager.presentRunResult(started!.value) } : started!);
    if (!result.ok) return workflowRuntimeFailure(c, result);
    const queue = queues.get(sessionId);
    if (queue) queues.setWrapupAnswer(queue.noteKey, "workflow:no-mistakes-review");
    return c.json({ ...result.value, idempotent: result.idempotent ?? false });
  });
  app.post("/api/workflow-bindings/:id/reattach", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, ReattachWorkflowBindingSchema);
    if (!parsed.ok) return parsed.res;
    if (workflowAuthorization(c)?.() === false) return c.json({ error: "Workflow authority changed" }, 403);
    const origin = reattachmentOrigin(c, isOperatorDashboardRequest(c));
    const result = manager.reattach(c.req.param("id"), parsed.data.sessionId, Date.now(), origin);
    return result.ok ? c.json(result.value) : workflowRuntimeFailure(c, result);
  });

  const agentRunView: MiddlewareHandler = async (c, next) => {
    await next();
    if (!isOperatorDashboardRequest(c)) c.res = await redactUnverifiedResponse(c.res);
  };
  app.use("/api/workflow-runs", agentRunView);
  app.use("/api/workflow-runs/*", agentRunView);
  app.get("/api/workflow-runs", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      return c.json({ error: "limit must be an integer from 1 through 200" }, 400);
    }
    const rawCursor = c.req.query("cursor");
    if (rawCursor && rawCursor.length > 512) {
      return c.json({ error: "cursor is invalid" }, 400);
    }
    const cursor = rawCursor ? decodeWorkflowRunCursor(rawCursor) : null;
    if (rawCursor && !cursor) return c.json({ error: "cursor is invalid" }, 400);
    const rawStatus = c.req.query("status");
    if (rawStatus && !(WORKFLOW_RUN_STATUSES as readonly string[]).includes(rawStatus)) {
      return c.json({ error: "status is invalid" }, 400);
    }
    const workflowId = c.req.query("workflowId") || undefined;
    const session = c.req.query("session") || undefined;
    if ((workflowId?.length ?? 0) > 200 || (session?.length ?? 0) > 200) {
      return c.json({ error: "filter is too long" }, 400);
    }
    const status = rawStatus as (typeof WORKFLOW_RUN_STATUSES)[number] | undefined;
    const page = await manager.runPage({ limit, cursor, status, workflowId, session });
    // The pages come from V1's tables. Whoever asks for one session's runs, as Foreman does before it
    // asks about wrapping up, also gets that session's V2 runs, in the same order and page size.
    if (!session) return c.json(page);
    const v2 = (workflowRouter()?.runs({ noteKey: session, sessionId: session }) ?? [])
      .filter((run) => run.engine === "v2" && (!status || run.status === status) && (!workflowId || run.workflowId === workflowId));
    return c.json(mergedPage(page, v2, cursor, limit));
  });
  app.get("/api/workflow-runs/:id/repository-queries", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const rawAfter = c.req.query("after");
    const after = rawAfter === undefined ? 0 : Number(rawAfter);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 20 : Number(rawLimit);
    if (!Number.isSafeInteger(after) || after < 0) {
      return c.json({ error: "after must be a non-negative event id" }, 400);
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
      return c.json({ error: "limit must be an integer from 1 through 20" }, 400);
    }
    const page = manager.store.repositoryQueries(c.req.param("id"), after, limit);
    return page ? c.json(page) : c.json({ error: "no such workflow run" }, 404);
  });
  app.get("/api/workflow-runs/:id/events", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const rawAfter = c.req.query("after");
    const after = rawAfter === undefined ? 0 : Number(rawAfter);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 200 : Number(rawLimit);
    if (!Number.isSafeInteger(after) || after < 0) {
      return c.json({ error: "after must be a non-negative event id" }, 400);
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      return c.json({ error: "limit must be an integer from 1 through 200" }, 400);
    }
    const page = manager.events(c.req.param("id"), after, limit);
    return page ? c.json(page) : c.json({ error: "no such workflow run" }, 404);
  });
  app.get("/api/workflow-runs/:id/calls", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 200 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      return c.json({ error: "limit must be an integer from 1 through 200" }, 400);
    }
    const after = c.req.query("after") || null;
    if ((after?.length ?? 0) > 200) {
      return c.json({ error: "after is invalid" }, 400);
    }
    const page = manager.llmCalls(c.req.param("id"), after, limit);
    return page ? c.json(page) : c.json({ error: "no such workflow run" }, 404);
  });
  app.get("/api/workflow-runs/:id/export", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const exported = manager.exportRun(c.req.param("id"));
    if (!exported) return c.json({ error: "no such workflow run" }, 404);
    c.header("Content-Disposition", `attachment; filename="workflow-run-${c.req.param("id")}.json"`);
    return c.json(exported);
  });
  app.get("/api/workflow-runs/:id", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const result = manager.run(c.req.param("id"));
    if (result.kind === "found") {
      const detail = result.detail;
      const stageLedger = c.req.query("inbox") === "stage-ledger" && workflowStageLedgerEnabled()
        && isOperatorDashboardRequest(c) ? projectInboxStageLedger(manager, detail, "operator") : null;
      return c.json(stageLedger ? { ...detail, stageLedger } : detail);
    }
    return result.kind === "corrupt"
      ? c.json({
          error: "workflow run data is malformed",
          code: "workflow_run_corrupt",
        }, 500)
      : c.json({
          error: "no such workflow run",
          code: "workflow_run_not_found",
        }, 404);
  });
  app.get(
    "/api/workflow-runs/:id/attempts/:attemptId/command-output/:artifactId",
    (c) => {
      const manager = workflowManager();
      if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
      const rawLimit = c.req.query("limit");
      const parsed = ReadWorkflowCommandOutputSchema.safeParse({
        runId: c.req.param("id"),
        attemptId: c.req.param("attemptId"),
        artifactId: c.req.param("artifactId"),
        cursor: c.req.query("cursor") ?? null,
        ...(rawLimit === undefined ? {} : { limit: Number(rawLimit) }),
      });
      if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
      try {
        const page = manager.readCommandOutput(parsed.data, c.req.query("audience") === "session" || !isOperatorDashboardRequest(c) ? "session" : "operator");
        return page ? c.json(page) : c.json({ error: "Command output service unavailable" }, 503);
      } catch (error) {
        const known = error instanceof CommandArtifactReadError ? error : null;
        return c.json({
          error: known?.message ?? "Retained Command output could not be read",
          code: known?.code ?? "command_output_failed",
        }, (known?.status ?? 409) as 400 | 404 | 409 | 410);
      }
    },
  );
  app.get("/api/workflow-runs/:id/images/:imageId", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    try {
      const body = readSubmissionImageBody(
        manager.store,
        c.req.param("id"),
        c.req.param("imageId"),
      );
      c.header("Content-Type", body.image.mimeType);
      c.header("Content-Length", String(body.image.bytes));
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Content-Security-Policy", "default-src 'none'; sandbox");
      c.header("Cache-Control", "private, no-store");
      return c.body(Uint8Array.from(body.data).buffer);
    } catch (error) {
      const known = error instanceof WorkflowImageEvidenceError ? error : null;
      return c.json({
        error: known?.message ?? "Workflow evidence image could not be read",
        code: known?.code ?? "workflow_evidence_failed",
      }, (known?.status ?? 409) as 400 | 403 | 404 | 409 | 410);
    }
  });
  app.post("/api/workflow-runs/:id/record-decision", bodyLimit({
    maxSize: WORKFLOW_LIMITS.eventPayloadBytes * 6 + 1024,
  }), async (c) => {
    if (!trustedLoopbackJsonRequest(c) || sessionControlActor(c.req.raw) || sessionControlCallerRefusal(c)
        || c.req.header("x-mission-operation-actor") === "foreman") {
      return c.json({ error: "Only the operator can record a workflow decision" }, 403);
    }
    if (!featureEnabled(WORKFLOW_DECISION_RECORDING_FLAG)) {
      return c.json({ error: "Workflow decision recording is turned off in Settings > Feature flags" }, 403);
    }
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, RecordWorkflowDecisionSchema);
    if (!parsed.ok) return parsed.res;
    const runId = c.req.param("id");
    if (!await authorizeWorkflowDecision({ runId, ...parsed.data })) {
      return c.json({ error: WORKFLOW_DECISION_DESKTOP_REQUIRED }, 403);
    }
    const result = manager.recordOperatorDecision(runId, parsed.data);
    return result.ok ? c.json(result.value, result.idempotent ? 200 : 201) : workflowRuntimeFailure(c, result);
  });
  app.post("/api/workflow-runs/:id/adopt-intent", requireFeature(EDITABLE_INTENT_FLAG_ID), async (c) => {
    if (!isIntentOperator(c)) return c.json({ error: "Only the operator can apply an intent to a workflow run." }, 403);
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, IntentAdoptSchema);
    if (!parsed.ok) return parsed.res;
    const runId = c.req.param("id");
    const run = manager.store.getRun(runId);
    const sessionId = run ? manager.store.getBinding(run.bindingId)?.sessionId ?? null : null;
    const click = parsed.data.intentClick;
    const desktop = !!click && !!sessionId && await (authorizeSessionControl ?? sessionControlAuthorization())({
      requestId: click, enabled: true, sessionId, intentClick: true,
    });
    const result = manager.adoptIntent(runId, parsed.data.expectedObjectiveVersion,
      { actor: "human", surface: desktop ? "desktop" : "browser" });
    return result.ok
      ? c.json({ adoption: result.adoption, run: result.run })
      : c.json({ error: result.error }, result.status);
  });

  function runRecovery<S extends ZodTypeAny, T>(
    schema: S,
    execute: (manager: WorkflowManager, id: string, data: TypeOf<S>, c: Context) =>
      WorkflowRuntimeMutation<T> | Promise<WorkflowRuntimeMutation<T>>,
    present: (manager: WorkflowManager, value: T) => object,
  ) {
    return async (c: Context) => {
      const manager = workflowManager();
      if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
      const parsed = await parseBody(c, schema);
      if (!parsed.ok) return parsed.res;
      if (workflowAuthorization(c)?.() === false) return c.json({ error: "Workflow authority changed" }, 403);
      const result = await execute(manager, c.req.param("id")!, parsed.data, c);
      if (!result.ok) return workflowRuntimeFailure(c, result);
      const response = c.json({ ...present(manager, result.value), idempotent: result.idempotent ?? false });
      return { store: manager.store, result, response };
    };
  }

  postRecovery(app, "resubmit", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, ResubmitWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    try {
      const result = await manager.resubmit(c.req.param("id")!, parsed.data);
      if (!result.ok) return workflowRuntimeFailure(c, result);
      const response = c.json({ ...manager.presentRunResult(result.value), idempotent: result.idempotent ?? false });
      return { store: manager.store, result, response, move: resubmitMoveName(parsed.data) };
    } catch (error) {
      return workflowImageFailure(c, error, "Workflow evidence could not be staged");
    }
  });

  function evidenceLimit(message: string, maxSize = WORKFLOW_READINESS_RETRY_BODY_MAX_BYTES) {
    return bodyLimit({ maxSize, onError: (c) => c.json({ error: message }, 413) });
  }
  postRecovery(app, "recover-evidence", runRecovery(RetryWorkflowEvidenceReadinessSchema,
    (manager, id, data, c) => manager.recoverEvidence(id, c.req.param("submissionId")!, data.requestId),
    (manager, value) => manager.presentRunResult(value)),
    evidenceLimit("Workflow evidence recovery request is too large"));
  postRecovery(app, "retry-evidence-readiness", runRecovery(RetryWorkflowEvidenceReadinessSchema,
    (manager, id, data, c) => manager.retryEvidenceReadiness(id, c.req.param("submissionId")!, data.requestId),
    (manager, value) => manager.presentRunResult(value)),
    evidenceLimit("Workflow evidence readiness retry is too large"));
  postRecovery(app, "override-evidence-readiness", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, OverrideWorkflowEvidenceReadinessSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.overrideEvidenceReadiness(
      c.req.param("id")!,
      c.req.param("submissionId")!,
      parsed.data.requestId,
      parsed.data.reason,
      parsed.data.acknowledgedRisk,
    );
    if (result.ok) {
      const response = c.json({ override: result.override, idempotent: result.idempotent });
      return { store: manager.store, result, response };
    }
    switch (result.reason) {
      case "not_found":
        return c.json({
          error: "The workflow run or submission was not found.",
          code: "workflow_evidence_readiness_override_not_found",
        }, 404);
      case "policy_off":
        return c.json({
          error: "This workflow version does not enforce evidence readiness.",
          code: "workflow_evidence_readiness_override_policy_off",
        }, 409);
      case "request_conflict":
        return c.json({
          error: "That request id already names a different evidence readiness override.",
          code: "workflow_evidence_readiness_override_request_conflict",
        }, 409);
      case "conflict":
        return c.json({
          error: "This submission is no longer waiting for an evidence readiness override.",
          code: "workflow_evidence_readiness_override_conflict",
        }, 409);
    }
  }, evidenceLimit("Workflow evidence readiness override is too large", WORKFLOW_READINESS_OVERRIDE_BODY_MAX_BYTES));

  postRecovery(app, "retry", runRecovery(RetryWorkflowRunSchema,
    (manager, id, data) => manager.retry(id, data),
    (manager, value) => manager.presentRunResult(value)));
  postRecovery(app, "cancel-and-publish", runRecovery(CancelAndPublishSchema,
    (manager, id, data, c) => manager.cancelAndPublish(id, data, workflowAuthorization(c)),
    (_manager, value) => value));
  postRecovery(app, "cancel", runRecovery(CancelWorkflowRunSchema,
    (manager, id, data) => manager.cancel(id, data.requestId),
    (manager, run) => ({ run: manager.presentRun(run) })));
  postRecovery(app, "grant-rounds", runRecovery(GrantWorkflowRepairRoundsSchema,
    (manager, id, data) => manager.grantRepairRounds(id, data),
    (manager, run) => ({ run: manager.presentRun(run) })));
  postRecovery(app, "prepare-pr", runRecovery(WorkflowRunActionSchema,
    (manager, id, data) => manager.preparePr(id, data.requestId),
    (_manager, delivery) => ({ delivery })));
  app.post("/api/workflow-runs/:id/waive-inspector", async (c) => {
    if (!isOperatorDashboardRequest(c) || !isIntentOperator(c)) {
      return c.json({ error: "Only the operator dashboard can waive an Inspector review." }, 403);
    }
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, WaiveWorkflowInspectorSchema);
    if (!parsed.ok) return parsed.res;
    const { requestId, prKey, head } = parsed.data;
    const result = await manager.waiveInspector(c.req.param("id"), requestId, prKey, head);
    return result.ok ? c.json({ run: manager.presentRun(result.value), idempotent: result.idempotent ?? false })
      : workflowRuntimeFailure(c, result);
  });
  postRecovery(app, "recheck-inspector", runRecovery(RecheckWorkflowInspectorSchema,
    (manager, id, data) => data.recoverStaleGrant
      ? manager.recoverStaleInspectorGrant(id, data.requestId, data.recoverStaleGrant)
      : manager.recheckInspector(id, data.requestId, Date.now(), data.retryHead && data.retryAt
        ? { retryHead: data.retryHead, retryAt: data.retryAt } : undefined),
    (manager, run) => ({ run: manager.presentRun(run) })));
  postRecovery(app, "skip-stage", runRecovery(SkipWorkflowStageSchema,
    (manager, id, data, c) => {
      const fromHeadless = c.env?.workflowOrigin?.surface === "headless";
      return manager.skipStage(id, data, fromHeadless ? "headless" : "inbox",
        () => fromHeadless ? workflowAuthorization(c)?.() === true : !c.env?.workflowOrigin && isIntentOperator(c));
    },
    (_manager, value) => value));
  postRecovery(app, "set-nodes-disabled", runRecovery(SetWorkflowNodesDisabledSchema,
    (manager, id, data) => data.disabled && workflowStageLedgerEnabled() && isRecoveryRequestOfRun(data.requestId, id)
      ? { ok: false, reason: "conflict", message: "Stage skips are unavailable in workflow Inbox recovery." }
      : manager.setNodesDisabled(id, data),
    (manager, run) => ({ run: manager.presentRun(run) })));
  app.post("/api/workflow-runs/:id/set-persona-directive", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, SetWorkflowPersonaDirectiveSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.setPersonaDirective(c.req.param("id"), parsed.data);
    return result.ok
      ? c.json({ ...manager.presentRunResult(result.value), idempotent: result.idempotent ?? false })
      : workflowRuntimeFailure(c, result);
  });
  app.post("/api/workflow-runs/:id/remove-persona-directive", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, RemoveWorkflowPersonaDirectiveSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.removePersonaDirective(c.req.param("id"), parsed.data);
    return result.ok
      ? c.json({ ...manager.presentRunResult(result.value), idempotent: result.idempotent ?? false })
      : workflowRuntimeFailure(c, result);
  });
  postRecovery(app, "restart-full", runRecovery(RestartFullWorkflowSchema,
    (manager, id, data) => manager.restartFull(id, data),
    (manager, value) => manager.presentRunResult(value)));
  postRecovery(app, "retry-delivery", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, RetryWorkflowDeliverySchema);
    if (!parsed.ok) return parsed.res;
    const result = await manager.retryDelivery(c.req.param("id")!, parsed.data);
    if (!result.ok) return workflowRuntimeFailure(c, result);
    const response = c.json({ delivery: result.value, idempotent: result.idempotent ?? false });
    return { store: manager.store, result, response, runId: result.value.runId };
  });
  postRecovery(app, "resolve-delivery", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, ResolveWorkflowDeliverySchema);
    if (!parsed.ok) return parsed.res;
    const result = await manager.resolveDelivery(c.req.param("id")!, parsed.data);
    if (!result.ok) return workflowRuntimeFailure(c, result);
    const runId = "run" in result.value ? result.value.run.id : result.value.runId;
    const value = "run" in result.value ? manager.presentRunResult(result.value) : result.value;
    const response = c.json({ value, idempotent: result.idempotent ?? false });
    return { store: manager.store, result, response, runId, move: parsed.data.resolution };
  });
}
