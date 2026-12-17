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

export type WorkflowReadReply =
  | { ok: true; result: WorkflowReadResults[keyof WorkflowReadResults] }
  | { ok: false; error: Error };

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
