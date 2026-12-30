import { InspectorUnitSchema, InspectorVerdictSchema } from "./inspector-review.ts";
import {
  RepositoryPathSchema,
  RepositoryGlobSchema,
  approvedPath,
} from "./repository-policy.ts";
export {
  RepositoryPathSchema,
  RepositoryGlobSchema,
} from "./repository-policy.ts";
import { z } from "zod";
import { boundedRecord } from "./zod-shapes.ts";
import { WORKFLOW_FINDING_REASONS } from "./workflow-reasons.ts";
import { WORKFLOW_COMMAND_TIMEOUT_MAX_MS, WORKFLOW_EXECUTION_LIMITS } from "./workflow.ts";
import {
  RepositoryEvidenceReferenceSchema,
  PersonaSnapshotSchema,
  PersonaVerdictSchema,
  WorkflowContextEvidenceRefSchema,
  WorkflowRequestedChangeSchema,
} from "./protocol.ts";

import { PERSONA_REPOSITORY_ACCESS_MODES } from "./workflow.ts";
export { PERSONA_REPOSITORY_ACCESS_MODES };
export const PersonaRepositoryAccessSchema = z
  .enum(PERSONA_REPOSITORY_ACCESS_MODES)
  .default("none");
export const REPOSITORY_OPERATION_IDS = [
  "read",
  "search",
  "glob",
  "git_status",
  "git_diff",
  "git_show",
  "git_log",
  "git_blame",
] as const;
export type RepositoryOperation = (typeof REPOSITORY_OPERATION_IDS)[number];
const id = z.string().min(1).max(200);
const count = z.number().int().nonnegative();
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const cursor = z.string().max(4096).optional();
const revision = z.union([z.literal("HEAD"), oid]);
export const RepositoryOperationSchemas = {
  read: z.strictObject({
    path: RepositoryPathSchema,
    layer: z.enum(["worktree", "index"]).default("worktree"),
    unit: z.enum(["line", "byte"]).default("line"),
    start: count.default(0),
    length: z.number().int().min(1).max(65536).default(200),
    verifyAbsence: z.boolean().optional().describe("When true, report exact path absence in the captured worktree."),
    cursor,
  }),
  search: z.strictObject({
    query: z.string().min(1).max(1000),
    caseSensitive: z.boolean(),
    glob: RepositoryGlobSchema.default("**"),
    context: z.number().int().min(0).max(5).default(0),
    cursor,
  }),
  glob: z.strictObject({ glob: RepositoryGlobSchema.default("**"), cursor }),
  git_status: z.strictObject({
    glob: RepositoryGlobSchema.default("**"),
    cursor,
  }),
  git_diff: z.strictObject({
    pair: z.enum([
      "base_head",
      "head_index",
      "index_worktree",
      "base_worktree",
    ]),
    paths: z.array(RepositoryPathSchema).max(100).optional(),
    cursor,
  }),
  git_show: z.strictObject({
    revision,
    patch: z.boolean().default(false),
    cursor,
  }),
  git_log: z.strictObject({
    revision: revision.default("HEAD"),
    path: RepositoryPathSchema.optional(),
    cursor,
  }),
  git_blame: z
    .strictObject({
      revision,
      path: RepositoryPathSchema,
      startLine: z.number().int().positive(),
      endLineExclusive: z.number().int().positive(),
      cursor,
    })
    .refine(
      (v) =>
        v.endLineExclusive > v.startLine &&
        v.endLineExclusive - v.startLine <= 1000,
    ),
} satisfies Record<RepositoryOperation, z.ZodType>;
// Synthesis receives only the old extents assigned by the verified planner.
export const InspectorOldRangesSchema = z.array(z.strictObject({
  path: RepositoryPathSchema, start: count, end: count, digest: sha,
}).refine(r => r.end > r.start)).min(1).max(4096);
export type InspectorOldRanges = z.infer<typeof InspectorOldRangesSchema>;
const synthesisRead = RepositoryOperationSchemas.read.extend({
  layer: z.enum(["worktree", "index", "base"]).default("worktree"),
});
export function repositoryReadSchema(unit?: InspectorUnitDescriptor): z.ZodType<z.infer<typeof synthesisRead>> {
  return unit?.oldRanges ? synthesisRead : RepositoryOperationSchemas.read;
}

export const RepositoryHistoryPolicyV1Schema = z.strictObject({
  version: z.literal(1),
  root: z.literal("captured_head"),
  traversal: z.literal("all_parent_breadth_first"),
  maxCommits: z.literal(2048),
  maxUniqueBlobBytes: z.literal(536870912),
  overflow: z.literal("stop_before_overflow"),
  timestampCutoff: z.null(),
});
export const REPOSITORY_HISTORY_POLICY_V1 =
  RepositoryHistoryPolicyV1Schema.parse({
    version: 1,
    root: "captured_head",
    traversal: "all_parent_breadth_first",
    maxCommits: 2048,
    maxUniqueBlobBytes: 536870912,
    overflow: "stop_before_overflow",
    timestampCutoff: null,
  });
// New artifacts expose HEAD history metadata and keep a distinct base for comparisons.
const SubmissionHistoryPolicySchema = z.strictObject({
  version: z.literal(2),
  traversal: z.literal("head_only"),
});
export const SUBMISSION_HISTORY_POLICY = SubmissionHistoryPolicySchema.parse({
  version: 2, traversal: "head_only",
});
/**
 * The largest object a repository snapshot can hold. Capture refuses anything larger, and the
 * reader buffers one blob up to this size so a small window into a large file can be served.
 * It bounds daemon memory, not what a call returns: `callBytes` still pages every response.
 */
export const REPOSITORY_MAX_BLOB_BYTES = 64 * 1024 * 1024;
const maxRepositoryQueries = 128;
export const RepositoryBudgetsSchema = z.strictObject({
  callBytes: z.number().int().min(4096).max(1048576).default(1048576),
  callItems: z.number().int().min(1).max(1000).default(100),
  callMs: z.number().int().min(1).max(30000).default(10000),
  attemptCalls: z.number().int().min(1).max(maxRepositoryQueries).default(maxRepositoryQueries),
  attemptBytes: z.number().int().min(4096).max(33554432).default(33554432),
  attemptMs: z.number().int().min(1).max(WORKFLOW_COMMAND_TIMEOUT_MAX_MS).default(15 * 60_000),
});
export const REPOSITORY_DEFAULT_BUDGETS = RepositoryBudgetsSchema.parse({});
export const RepositoryPolicySchema = z.strictObject({
  version: z.literal(1),
  operations: z.tuple(
    REPOSITORY_OPERATION_IDS.map((v) => z.literal(v)) as [
      z.ZodLiteral<"read">,
      z.ZodLiteral<"search">,
      z.ZodLiteral<"glob">,
      z.ZodLiteral<"git_status">,
      z.ZodLiteral<"git_diff">,
      z.ZodLiteral<"git_show">,
      z.ZodLiteral<"git_log">,
      z.ZodLiteral<"git_blame">,
    ],
  ),
});
const entry = z.strictObject({
  path: RepositoryPathSchema,
  kind: z.enum(["file", "symlink", "submodule"]),
  blob: oid.nullable(),
  binary: z.boolean(),
  classifications: z
    .array(
      z.enum([
        "committed",
        "staged",
        "unstaged",
        "untracked",
        "deleted",
        "sensitive_denied",
      ]),
    )
    .max(6),
});
export const MAX_REPOSITORY_VIEW_ENTRIES = 200_000;
export const MAX_REPOSITORY_REVISION_PARENTS = 100;

/** Append only the first distinct revisions that can still enter the breadth-first prefix. */
export function enqueueHistoryParents(queue: string[], scheduled: Set<string>, parents: readonly string[], limit: number) {
  for (const parent of parents) {
    if (queue.length >= limit) break;
    if (!scheduled.has(parent)) {
      scheduled.add(parent);
      queue.push(parent);
    }
  }
}

export const RepositoryViewFieldsSchema = z
  .strictObject({
    version: z.literal(1),
    snapshotDigest: sha,
    policyVersion: z.literal(1),
    // Opaque lease-local locator. Only the trusted materializer maps this to a directory.
    objectView: id,
    head: oid.nullable(),
    base: oid.nullable(),
    indexTree: oid,
    worktreeTree: oid,
    worktreeDiffTree: oid.optional(),
    historyPolicy: z.discriminatedUnion("version", [RepositoryHistoryPolicyV1Schema, SubmissionHistoryPolicySchema]),
    retainedRevisions: z
      .array(
        z.strictObject({ id: oid, parents: z.array(oid).max(MAX_REPOSITORY_REVISION_PARENTS), tree: oid }),
      )
      .max(2048),
    frontier: z
      .array(
        z.strictObject({
          revision: oid,
          omittedParents: z.array(oid).max(MAX_REPOSITORY_REVISION_PARENTS),
        }),
      )
      .max(2048),
    retainedCommitCount: count.max(2048),
    retainedBlobBytes: count.max(536870912),
    worktree: z.array(entry).max(MAX_REPOSITORY_VIEW_ENTRIES),
    index: z.array(entry).max(MAX_REPOSITORY_VIEW_ENTRIES),
  });
export const RepositoryViewDescriptorSchema = RepositoryViewFieldsSchema.extend({
  // A replacement can hide disjoint sets of deleted HEAD and index leaves.
  // Each layer has its own entry bound. These records only describe status.
  statusDeletions: z.array(z.strictObject({
    path: RepositoryPathSchema,
    classifications: entry.shape.classifications.refine(values => values.includes("deleted")),
  })).max(2 * MAX_REPOSITORY_VIEW_ENTRIES).optional(),
}).superRefine((v, ctx) => {
    const ids = new Set(v.retainedRevisions.map((r) => r.id));
    if (
      (v.historyPolicy.version === 2 && (ids.size > 1 || v.retainedBlobBytes !== 0)) ||
      ids.size !== v.retainedRevisions.length ||
      ids.size !== v.retainedCommitCount ||
      (v.head !== null && v.retainedRevisions[0]?.id !== v.head)
    )
      ctx.addIssue({
        code: "custom",
        message: "Invalid retained revision set",
      });
    if (v.head === null && v.retainedRevisions.length)
      ctx.addIssue({
        code: "custom",
        message: "Unborn view cannot retain history",
      });
    const queue = v.head ? [v.head] : [];
    const scheduled = new Set(queue);
    let ordinal = 0;
    while (ordinal < queue.length && ordinal < v.retainedRevisions.length) {
      const next = queue[ordinal];
      const record = v.retainedRevisions[ordinal++];
      if (!record || record.id !== next) {
        ctx.addIssue({
          code: "custom",
          message: "History is not a breadth-first prefix",
        });
        break;
      }
      enqueueHistoryParents(queue, scheduled, record.parents, v.retainedRevisions.length);
    }
    if (ordinal !== v.retainedRevisions.length)
      ctx.addIssue({
        code: "custom",
        message: "Retained history contains disconnected revisions",
      });
    const frontier = v.retainedRevisions
      .filter((r) => r.parents.some((p) => !ids.has(p)))
      .map((r) => ({
        revision: r.id,
        omittedParents: r.parents.filter((p) => !ids.has(p)),
      }));
    if (JSON.stringify(frontier) !== JSON.stringify(v.frontier))
      ctx.addIssue({ code: "custom", message: "Invalid history frontier" });
    for (const layer of [v.worktree, v.index]) {
      const names = new Set(layer.map((e) => e.path));
      for (const entry of layer) {
        const parts = entry.path.split("/");
        for (let i = 1; i < parts.length; i++)
          if (names.has(parts.slice(0, i).join("/")))
            ctx.addIssue({
              code: "custom",
              message: "Manifest traverses a leaf entry",
            });
      }
    }
    for (const layer of [v.worktree, v.index])
      if (new Set(layer.map((e) => e.path)).size !== layer.length)
        ctx.addIssue({ code: "custom", message: "Duplicate manifest path" });
    if (v.statusDeletions) {
      const paths = new Set(v.worktree.map(entry => entry.path));
      for (const deletion of v.statusDeletions) {
        if (paths.has(deletion.path))
          ctx.addIssue({ code: "custom", message: "Duplicate status path" });
        paths.add(deletion.path);
      }
    }
  });
export type RepositoryViewDescriptor = z.infer<
  typeof RepositoryViewDescriptorSchema
>;
const lineRangeSchema = z.strictObject({
  kind: z.literal("line"),
  startLine: count.min(1),
  endLineExclusive: count.min(1),
}).refine((v) => v.endLineExclusive > v.startLine);
export const RepositoryRangeSchema = z.discriminatedUnion("kind", [
  lineRangeSchema,
  z
    .strictObject({
      kind: z.literal("byte"),
      startByte: count,
      endByteExclusive: count,
      encoding: z.literal("raw"),
      // Serial worktree reads also need to reconcile byte handles with line-based search hits.
      lines: lineRangeSchema.optional(),
    })
    .refine((v) => v.endByteExclusive > v.startByte),
  z
    .strictObject({
      kind: z.literal("diff"),
      oldStartLine: count.min(1),
      oldEndLineExclusive: count.min(1),
      newStartLine: count.min(1),
      newEndLineExclusive: count.min(1),
    })
    .refine(
      (v) =>
        v.oldEndLineExclusive >= v.oldStartLine &&
        v.newEndLineExclusive >= v.newStartLine,
    ),
]);
export const RepositoryEvidenceHandleIdSchema = z.string().uuid();
export const RepositoryEvidenceHandleSchema = z.strictObject({
  evidenceHandleId: RepositoryEvidenceHandleIdSchema,
  snapshotDigest: sha,
  workloadId: id,
  attemptId: id,
  operationId: z.string().uuid(),
  operation: z.enum(REPOSITORY_OPERATION_IDS),
  itemOrdinal: count,
  path: RepositoryPathSchema,
  policyVersion: z.literal(1),
  truncated: z.boolean(),
  range: RepositoryRangeSchema,
});
export type RepositoryEvidenceHandle = z.infer<
  typeof RepositoryEvidenceHandleSchema
>;
export const REPOSITORY_FAILURE_CODES = [
  "invalid_request",
  "denied_path",
  "revision_out_of_range",
  "history_boundary",
  "unavailable",
  "invalid_cursor",
  "budget_exhausted",
  "cancelled",
  "timeout",
  "audit_unavailable",
  // A blob larger than REPOSITORY_MAX_BLOB_BYTES. It fails only its own call.
  "oversized",
] as const;
export const RepositoryQueryAuditMetadataSchema = z
  .strictObject({
    operationId: z.string().uuid(),
    workloadId: id,
    attemptId: id,
    snapshotDigest: sha,
    operation: z.enum(REPOSITORY_OPERATION_IDS),
    readLayer: synthesisRead.shape.layer.unwrap().optional(),
    absentWorktreePath: RepositoryPathSchema.optional(),
    inputHash: sha,
    status: z.enum(["ok", "denied", "failed", "cancelled"]),
    code: z.enum(REPOSITORY_FAILURE_CODES).nullable(),
    // Earlier audit records did not identify which signal cancelled a query.
    cancellationScope: z.enum(["call", "workload"]).optional(),
    bytes: count,
    items: count.max(1000),
    durationMs: count,
    truncated: z.boolean(),
    hasNextPage: z.boolean().optional(),
    continued: z.boolean().optional(),
    handles: z.array(RepositoryEvidenceHandleSchema).max(1000),
  })
  .superRefine((audit, ctx) => {
    if (audit.cancellationScope !== undefined && (
      audit.status !== "cancelled" || audit.code !== "cancelled" ||
      audit.bytes !== 0 || audit.items !== 0 || audit.truncated || audit.hasNextPage
    )) ctx.addIssue({ code: "custom", message: "Cancellation scope requires an empty cancelled query" });
    if (audit.readLayer !== undefined && audit.operation !== "read")
      ctx.addIssue({ code: "custom", message: "Only a read query has a checkout layer" });
    if (audit.absentWorktreePath !== undefined && (
      audit.operation !== "read" || audit.readLayer !== "worktree" || audit.status !== "ok"
      || audit.code !== null || audit.items !== 1 || audit.truncated || audit.hasNextPage
      || audit.handles.length > 0 || !approvedPath(audit.absentWorktreePath)
    )) ctx.addIssue({ code: "custom", message: "Invalid worktree absence evidence" });
    const ids = new Set<string>();
    const ordinals = new Set<number>();
    if (audit.status !== "ok" && audit.handles.length)
      ctx.addIssue({
        code: "custom",
        message: "Failed query cannot mint evidence",
      });
    for (const handle of audit.handles) {
      if (
        handle.operationId !== audit.operationId ||
        handle.operation !== audit.operation ||
        handle.snapshotDigest !== audit.snapshotDigest ||
        handle.workloadId !== audit.workloadId ||
        handle.attemptId !== audit.attemptId ||
        handle.truncated !== audit.truncated ||
        handle.itemOrdinal >= audit.items ||
        ids.has(handle.evidenceHandleId) ||
        ordinals.has(handle.itemOrdinal) ||
        !approvedPath(handle.path)
      )
        ctx.addIssue({ code: "custom", message: "Invalid evidence binding" });
      ids.add(handle.evidenceHandleId);
      ordinals.add(handle.itemOrdinal);
    }
  });
export type RepositoryQueryAuditMetadata = z.infer<
  typeof RepositoryQueryAuditMetadataSchema
>;
// One metadata-only refusal can follow the last admitted serial query.
export function repositoryAuditPolicy(attemptCalls: number, serial: boolean) {
  const limit = attemptCalls + (serial ? 1 : 0);
  function refusal(index: number, operation: RepositoryOperation, layer?: RepositoryQueryAuditMetadata["readLayer"]) {
    if (index < attemptCalls || index >= limit) return;
    if (operation === "search" || (operation === "read" && (layer === "base" || layer === "worktree")))
      return { status: "failed", code: "budget_exhausted" } as const;
  }
  return {
    limit, refusal,
    accepts(index: number, record: RepositoryQueryAuditMetadata) {
      if (index < attemptCalls) return true;
      const expected = refusal(index, record.operation, record.readLayer);
      return !!expected && record.status === expected.status && record.code === expected.code &&
        !record.bytes && !record.items && !record.handles.length && !record.truncated && !record.hasNextPage && !record.continued;
    },
  };
}

export const RepositoryCursorMetadataSchema = z.strictObject({
  version: z.literal(1),
  snapshotDigest: sha,
  operation: z.enum(REPOSITORY_OPERATION_IDS),
  inputHash: sha,
  policyVersion: z.literal(1),
  position: count,
  scanIndex: count.optional(),
});
export const RepositoryResultSchema = z.strictObject({
  operationId: z.string().uuid(),
  operation: z.enum(REPOSITORY_OPERATION_IDS),
  status: z.enum(["ok", "denied", "failed", "cancelled"]),
  code: z.enum(REPOSITORY_FAILURE_CODES).nullable(),
  bytes: count,
  itemCount: count,
  truncated: z.boolean(),
  limit: z.enum(["bytes", "items", "time"]).nullable(),
  nextCursor: z.string().nullable(),
  historyTruncated: z.boolean(),
  items: z
    .array(
      z.strictObject({
        path: RepositoryPathSchema.optional(),
        text: z.string().optional(),
        metadata: boundedRecord(
          z.string().max(100),
          z.union([
            z.string().max(1048576),
            z.number().finite(),
            z.boolean(),
            z.null(),
            z.array(z.string().max(4096)).max(2048),
          ]),
          16,
        ).optional(),
        evidenceHandleId: RepositoryEvidenceHandleIdSchema.optional(),
      }),
    )
    .max(1000),
});
export type RepositoryResult = z.infer<typeof RepositoryResultSchema>;
export const REPOSITORY_EVIDENCE_CAPABILITY = "repository_evidence_v1" as const;
export const INSPECTOR_UNIT_QUERY_BYTES = 24 * 1024;
export const INSPECTOR_UNIT_LONG_CONTEXT_QUERY_BYTES = 128 * 1024;
export const INSPECTOR_UNIT_TOOL_FRAMING_BYTES = 7_424;
// Tool results plus framing share one reservation per serial call.
export const INSPECTOR_UNIT_TOOL_BYTES = INSPECTOR_UNIT_QUERY_BYTES + INSPECTOR_UNIT_TOOL_FRAMING_BYTES;
export const INSPECTOR_UNIT_CAPABILITY = "local_inspector_unit_v1" as const;
export const InspectorUnitDescriptorSchema = z.strictObject({
  capability: z.literal(INSPECTOR_UNIT_CAPABILITY),
  operation: sha, unitId: sha, generation: count.min(1),
  role: z.enum(["single", "content", "group", "integration"]),
  oldRanges: InspectorOldRangesSchema.optional(),
}).refine(unit => !unit.oldRanges || unit.role === "group" || unit.role === "integration",
  "Only synthesis may reopen assigned base ranges");
export type InspectorUnitDescriptor = z.infer<typeof InspectorUnitDescriptorSchema>;
export const PERSONA_WORKLOAD_PROMPT_CHARS = 2_000_000;

/**
 * The offline providers that can read a checkout through the repository MCP workload.
 *
 * `WORKLOAD_PROVIDERS` lists every provider the workload request schema can address.
 * Purpose-scoped allowlists keep repository-reading Personas (`persona_review`) restricted to
 * Claude Code and Codex while allowing Local Inspector (`inspector_review`) to address Gemini
 * as well.
 */
export const WORKLOAD_PROVIDERS = ["claude", "codex", "gemini"] as const;
export type WorkloadProvider = (typeof WORKLOAD_PROVIDERS)[number];
export const INSPECTOR_REPOSITORY_PROVIDERS = ["claude", "codex", "gemini"] as const;
export type InspectorRepositoryProvider = (typeof INSPECTOR_REPOSITORY_PROVIDERS)[number];
export const PERSONA_REPOSITORY_PROVIDERS = ["claude", "codex"] as const;
export const REPOSITORY_REVIEW_PROVIDERS = PERSONA_REPOSITORY_PROVIDERS;
export type RepositoryReviewProvider = (typeof REPOSITORY_REVIEW_PROVIDERS)[number];
export type RepositoryReviewPurpose = "inspector_review" | "persona_review";

/**
 * Whether `value` is a supported repository-review provider for `purpose`.
 *
 * Defaults fail-closed to `"persona_review"` (`claude`, `codex` only) so callers that omit
 * `purpose` never accidentally allow Gemini on repository-reading Personas.
 */
export function isRepositoryReviewProvider(
  value: string,
  purpose?: "persona_review",
): value is RepositoryReviewProvider;
export function isRepositoryReviewProvider(
  value: string,
  purpose: "inspector_review",
): value is InspectorRepositoryProvider;
export function isRepositoryReviewProvider(
  value: string,
  purpose: RepositoryReviewPurpose,
): value is WorkloadProvider;
export function isRepositoryReviewProvider(
  value: string,
  purpose: RepositoryReviewPurpose = "persona_review",
): value is WorkloadProvider {
  const allowed: readonly string[] = purpose === "inspector_review"
    ? INSPECTOR_REPOSITORY_PROVIDERS
    : PERSONA_REPOSITORY_PROVIDERS;
  return allowed.includes(value);
}

/**
 * Canonical 5-field snake_case token usage emitted by both Gemini repository-workload adapters
 * on completed results and failure telemetry.
 */
export interface GeminiWorkloadUsage {
  input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

export const WORKLOAD_BILLING_MODES = ["quota-only", "api", "unknown"] as const;
export type WorkloadBilling = (typeof WORKLOAD_BILLING_MODES)[number];
const workloadBilling = z.enum(WORKLOAD_BILLING_MODES);
const workloadTransport = z.enum(["headless", "sdk"]);

export const PersonaWorkloadRequestSchema = z.strictObject({
  version: z.literal(1),
  workloadId: id,
  attemptId: id,
  submissionId: id,
  idempotencyKey: id,
  persona: PersonaSnapshotSchema.optional(),
  accounting: z.strictObject({
    callId: id,
    runId: id,
    purpose: z.enum(["persona_review", "inspector_review"]),
    attempt: count.min(1),
  }),
  execution: z.strictObject({
    provider: z.enum(WORKLOAD_PROVIDERS),
    model: id,
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
    transport: workloadTransport.optional(),
  }),
  prompt: z.string().max(PERSONA_WORKLOAD_PROMPT_CHARS + WORKFLOW_EXECUTION_LIMITS.verdictJsonBytes),
  /** UTF-16 boundary between the frozen prompt and its byte-limited citation correction. */
  citationCorrectionOffset: count.max(PERSONA_WORKLOAD_PROMPT_CHARS).optional(),
  images: z
    .array(
      z.strictObject({
        id,
        path: z.string().min(1),
        mimeType: z.enum([
          "image/png",
          "image/jpeg",
          "image/gif",
          "image/webp",
        ]),
        bytes: count,
        sha256: sha,
      }),
    )
    .max(20),
  artifact: z.strictObject({ locator: id, digest: sha }),
  policy: RepositoryPolicySchema,
  budgets: RepositoryBudgetsSchema,
  deadline: count,
  cancellationGeneration: count,
  requiredCapability: z.literal(REPOSITORY_EVIDENCE_CAPABILITY),
  inspectorUnit: InspectorUnitDescriptorSchema.optional(),
}).refine(r => !r.inspectorUnit || r.accounting.purpose === "inspector_review",
  "Unit reviews require Local Inspector").refine(request => (request.accounting.purpose === "persona_review") === Boolean(request.persona),
  "Persona workload identity must match the review purpose").refine(request =>
    isRepositoryReviewProvider(request.execution.provider, request.accounting.purpose),
  "Provider is not supported for this repository review purpose").refine(request =>
    request.execution.provider === "gemini"
      ? request.execution.transport !== undefined
      : request.execution.transport === undefined,
  "Execution transport is required for Gemini and forbidden for other providers").refine(request =>
    request.accounting.purpose === "inspector_review" || request.budgets.attemptMs <= REPOSITORY_DEFAULT_BUDGETS.attemptMs,
  "Persona repository attempt exceeds its time budget").refine(request => {
    const offset = request.citationCorrectionOffset;
    if (offset === undefined) return request.prompt.length <= PERSONA_WORKLOAD_PROMPT_CHARS;
    const length = request.prompt.length - offset;
    return request.accounting.purpose === "persona_review" && request.accounting.attempt === 2
      && length > 0 && length <= WORKFLOW_EXECUTION_LIMITS.verdictJsonBytes
      && new TextEncoder().encode(request.prompt.slice(offset)).length <= WORKFLOW_EXECUTION_LIMITS.verdictJsonBytes;
  }, "Only a second Persona call may append a bounded citation correction to its frozen prompt");
export type PersonaWorkloadRequest = z.infer<
  typeof PersonaWorkloadRequestSchema
>;
export { RepositoryEvidenceReferenceSchema } from "./protocol.ts";
// Strict providers express an omitted optional as null. Keep the output contract unchanged.
const wireOptional = <S extends z.ZodType>(schema: S) =>
  schema
    .nullable()
    .transform((value) => (value === null ? undefined : value))
    .optional();
const workloadContextEvidence = z
  .object({
    ...WorkflowContextEvidenceRefSchema.shape,
    path: wireOptional(WorkflowContextEvidenceRefSchema.shape.path),
    line: wireOptional(WorkflowContextEvidenceRefSchema.shape.line),
  })
  .pipe(WorkflowContextEvidenceRefSchema);
const workloadEvidence = z
  .array(z.union([workloadContextEvidence, RepositoryEvidenceReferenceSchema]))
  .max(WORKFLOW_EXECUTION_LIMITS.verdictEvidence);
export const PersonaWorkloadVerdictSchema = z
  .discriminatedUnion("verdict", [
    PersonaVerdictSchema.options[0].extend({
      approvalDetails:
        PersonaVerdictSchema.options[0].shape.approvalDetails.extend({
          evidence: workloadEvidence,
        }),
    }),
    PersonaVerdictSchema.options[1].extend({
      requestedChanges: z
        .array(
          WorkflowRequestedChangeSchema.extend({
            category: wireOptional(z.enum(WORKFLOW_FINDING_REASONS).optional()),
            basis: wireOptional(WorkflowRequestedChangeSchema.shape.basis),
            path: wireOptional(WorkflowRequestedChangeSchema.shape.path),
            line: wireOptional(WorkflowRequestedChangeSchema.shape.line),
            evidence: workloadEvidence.min(1),
          }),
        )
        .min(1)
        .max(WORKFLOW_EXECUTION_LIMITS.verdictChanges),
    }),
  ])
  .refine(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).length <=
      WORKFLOW_EXECUTION_LIMITS.verdictJsonBytes,
    "Persona verdict exceeds its UTF-8 budget",
  );
// Append only: Phase 4 adds inspector_verdict at this discriminator, without a transport bump.
export const PERSONA_WORKLOAD_RESULT_KINDS = ["persona_verdict", "inspector_verdict", "inspector_unit_v1"] as const;
// Append only: never rename or reorder existing capability reasons.
export const REPOSITORY_CAPABILITY_REASONS = [
  "unverified_build",
  "tool_inventory",
  "unsupported_effort",
  "unsupported_provider",
  "unsupported_transport",
  "missing_binary",
  "unsupported_purpose",
] as const;
const capabilityReason = z.enum(REPOSITORY_CAPABILITY_REASONS);
export type RepositoryCapabilityReason = z.infer<typeof capabilityReason>;
// Append only: structured provider authentication failure categories preserved across the worker boundary.
export const PROVIDER_AUTH_FAILURE_KINDS = [
  "signed-out",
  "interactive-prompt",
  "unsupported-account",
  "authentication",
] as const;
const providerAuthFailureKind = z.enum(PROVIDER_AUTH_FAILURE_KINDS);
export type ProviderAuthFailureKind = z.infer<typeof providerAuthFailureKind>;
export const PersonaWorkloadResultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("completed"),
    providerRunId: id.optional(),
    actualModel: id.optional(),
    billing: workloadBilling.optional(),
    result: z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("persona_verdict"),
        verdict: PersonaWorkloadVerdictSchema,
      }),
      z.strictObject({ kind: z.literal("inspector_verdict"), verdict: InspectorVerdictSchema }),
      z.strictObject({ kind: z.literal("inspector_unit_v1"), verdict: InspectorUnitSchema }),
    ]),
    usage: boundedRecord(
      z.string().max(100),
      z.number().nonnegative().finite(),
      16,
    ),
  }),
  z.strictObject({
    status: z.literal("failed"),
    providerRunId: id.optional(),
    actualModel: id.optional(),
    billing: workloadBilling.optional(),
    capabilityReason: capabilityReason.optional(),
    unverifiedObligations: z.literal(true).optional(),
    resetAt: z.number().int().positive().optional(),
    providerFailure: z.enum(["retryable", "token_exhausted", "authentication", "turn_limit"]).optional(),
    providerAuthFailure: providerAuthFailureKind.optional(),
    diagnostic: z.string().max(300).optional(),
    usage: boundedRecord(
      z.string().max(100),
      z.number().nonnegative().finite(),
      16,
    ).optional(),
    code: z.enum([
      "invalid_request",
      "artifact_unavailable",
      "provider_unavailable",
      "live_run_draining",
      "invalid_verdict",
      "audit_unavailable",
      "cancelled",
      "deadline",
      "capability_mismatch",
      "provider_authentication_required",
    ]),
  }),
]);
export type PersonaWorkloadResult = z.infer<typeof PersonaWorkloadResultSchema>;
// Provider APIs require an object root; future result kinds append inside this envelope.
const [personaResultSchema, inspectorResultSchema, unitResultSchema] = PersonaWorkloadResultSchema.options[0].shape.result.options;
export const PersonaWorkloadProviderResultSchema = z.strictObject({ result: personaResultSchema });
export const InspectorWorkloadProviderResultSchema = z.strictObject({ result: inspectorResultSchema });

export const InspectorUnitProviderResultSchema = z.strictObject({ result: unitResultSchema });

/** The validated request selects one envelope for both SDKs, the worker and the supervisor. */
export function repositoryResultContract(request: PersonaWorkloadRequest) {
  const providerSchema = request.inspectorUnit ? InspectorUnitProviderResultSchema
    : request.accounting.purpose === "inspector_review" ? InspectorWorkloadProviderResultSchema
    : PersonaWorkloadProviderResultSchema;
  const resultSchema = providerSchema.shape.result;
  return { providerSchema, resultSchema, kind: resultSchema.shape.kind.value };
}

export function parseRepositoryWorkloadVerdict(request: PersonaWorkloadRequest, verdict: unknown) {
  const { resultSchema, kind } = repositoryResultContract(request);
  return resultSchema.safeParse({ kind, verdict });
}
const eventBase = {
  eventId: z.string().uuid(),
  workloadId: id,
  attemptId: id,
  sequence: count.min(1),
  timestamp: count,
};
export const PersonaWorkloadEventSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...eventBase, type: z.literal("accepted") }),
  z.strictObject({ ...eventBase, type: z.literal("repository_verified") }),
  z.strictObject({ ...eventBase, type: z.literal("persona_started") }),
  // The provider returned a response. Everything after this point - verdict parsing, audit
  // sealing, repository-evidence checks - judges a reply that was actually bought, so the
  // daemon's execution accounting reads this event, never the verdict's fate.
  z.strictObject({ ...eventBase, type: z.literal("persona_returned"), usage: PersonaWorkloadResultSchema.options[0].shape.usage.optional() }),
  z.strictObject({ ...eventBase, type: z.literal("cancelled") }),
  z.strictObject({
    ...eventBase,
    type: z.literal("repository_query"),
    audit: RepositoryQueryAuditMetadataSchema,
  }),
  z.strictObject({
    ...eventBase,
    capability: z.literal(REPOSITORY_EVIDENCE_CAPABILITY),
    type: z.literal("terminal"),
    result: PersonaWorkloadResultSchema,
  }),
]);
export type PersonaWorkloadEvent = z.infer<typeof PersonaWorkloadEventSchema>;
export const PersonaWorkloadReconciliationSchema = z.strictObject({
  workloadId: id,
  state: z.enum(["unknown", "running", "terminal"]),
  // Journal plus accepted, repository_verified, persona_started, persona_returned, cancelled and terminal.
  events: z.array(PersonaWorkloadEventSchema).max(repositoryAuditPolicy(maxRepositoryQueries, true).limit + 6),
});
export type PersonaWorkloadReconciliation = z.infer<
  typeof PersonaWorkloadReconciliationSchema
>;

export function repositoryCitationLabel(handle: RepositoryEvidenceHandle): string {
  const range = handle.range;
  if (range.kind === "line") return `${handle.path} · lines [${range.startLine}, ${range.endLineExclusive})`;
  if (range.kind === "byte") return `${handle.path} · bytes [${range.startByte}, ${range.endByteExclusive})`;
  return `${handle.path} · old [${range.oldStartLine}, ${range.oldEndLineExclusive}), new [${range.newStartLine}, ${range.newEndLineExclusive})`;
}
