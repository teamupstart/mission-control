import type { LegacyRetentionCheck, WorkflowStore } from "./store.ts";
import {
  TEST_EVIDENCE_PREFLIGHT_EVENT_KINDS,
  aggregateTestEvidenceAudit,
  type TestEvidencePreflightEventRow,
} from "./test-evidence-audit.ts";

export type WorkflowRead =
  | LegacyRetentionCheck
  | { kind: "shipping"; batch: ReturnType<WorkflowStore["reserveShippingGates"]> }
  | { kind: "page"; input: Parameters<WorkflowStore["listRunSummaryPage"]>[0] }
  | { kind: "retention"; input: ReturnType<WorkflowStore["retentionRequest"]> }
  | { kind: "audit"; limit: number };

export interface WorkflowReadResults {
  legacyRetention: boolean;
  shipping: ReturnType<WorkflowStore["readShippingGates"]>;
  page: ReturnType<WorkflowStore["listRunSummaryPage"]>;
  retention: ReturnType<WorkflowStore["retentionCandidates"]>;
  audit: ReturnType<typeof aggregateTestEvidenceAudit>;
}

export interface SerializedWorkflowReadError {
  name: string;
  message: string;
  stack?: string;
  code?: string | number;
  errcode?: number;
  errstr?: string;
}

export type WorkflowReadReply =
  | { ok: true; result: WorkflowReadResults[keyof WorkflowReadResults] }
  | { ok: false; error: SerializedWorkflowReadError };

/** Preserve node:sqlite error metadata (`code`, `errcode`, `errstr`) across Worker postMessage. */
export function serializeWorkflowReadError(error: unknown): SerializedWorkflowReadError {
  const err = error instanceof Error ? error : new Error(String(error));
  const record = err as Error & { code?: unknown; errcode?: unknown; errstr?: unknown };
  return {
    name: err.name,
    message: err.message,
    ...(err.stack !== undefined ? { stack: err.stack } : {}),
    ...(typeof record.code === "string" || typeof record.code === "number" ? { code: record.code } : {}),
    ...(typeof record.errcode === "number" ? { errcode: record.errcode } : {}),
    ...(typeof record.errstr === "string" ? { errstr: record.errstr } : {}),
  };
}

export function deserializeWorkflowReadError(serialized: SerializedWorkflowReadError): Error {
  const err = new Error(serialized.message) as Error & {
    code?: string | number;
    errcode?: number;
    errstr?: string;
  };
  err.name = serialized.name;
  if (serialized.stack !== undefined) err.stack = serialized.stack;
  if (serialized.code !== undefined) err.code = serialized.code;
  if (serialized.errcode !== undefined) err.errcode = serialized.errcode;
  if (serialized.errstr !== undefined) err.errstr = serialized.errstr;
  return err;
}

export function readWorkflow(store: WorkflowStore, request: WorkflowRead) {
  switch (request.kind) {
    case "shipping": return store.readShippingGates(request.batch);
    case "legacyRetention": return store.legacyDeletionAllowed(request);
    case "page": return store.listRunSummaryPage(request.input);
    case "retention": return store.retentionCandidates(request.input);
    case "audit": return readAudit(store, request.limit);
  }
}

function readAudit(store: WorkflowStore, limit: number) {
  const window = store.listEventsOfKind("test_evidence_audit", limit);
  const preflightWindow = store.listEventsOfKinds(
    TEST_EVIDENCE_PREFLIGHT_EVENT_KINDS,
    limit,
  );
  return aggregateTestEvidenceAudit(window.rows, {
    scanLimit: limit,
    truncated: window.truncated,
  }, preflightWindow.rows as TestEvidencePreflightEventRow[], {
    truncated: preflightWindow.truncated,
  });
}
