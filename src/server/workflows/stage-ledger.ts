import { WORKFLOW_INBOX_CARDS_FLAG_ID, WORKFLOW_STAGE_LEDGER_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { stageExceptionDecision } from "@shared/workflow-stage-exceptions.ts";
import { workflowStageLedger } from "@shared/workflow-stage-status.ts";
import type { WorkflowRunDetail } from "@shared/workflow.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { scrubSecrets } from "../util/scrub-secrets.ts";
import { CommandArtifactReadError } from "./command-artifacts.ts";
import type { WorkflowManager } from "./manager.ts";

export function workflowStageLedgerEnabled(): boolean {
  return featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID) && featureEnabled(WORKFLOW_STAGE_LEDGER_FLAG_ID);
}

export function redactStageEvidence(text: string): string {
  return scrubSecrets(text
    // eslint-disable-next-line no-control-regex -- discard terminal CSI sequences before redaction
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[^\P{Cc}\n\t]|[\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*/g, "[redacted]")
    .replace(/^[\t ]*(?:environment|env dump|system prompt|user prompt|raw prompt)\s*[:=][\s\S]*/gim, "[redacted]")
    .replace(/^[\t ]*(?:export\s+)?[A-Z][A-Z_0-9]*\s*=.*$/gm, "[redacted]")
    .replace(/\b(password|passwd|secret|token|api[-_]?key|authorization)\s*[:=]\s*(?:bearer\s+|basic\s+)?(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, "$1=[redacted]")
    .replace(/(?:[A-Za-z]:\\|(?<![\w/:])(?:~\/|\/(?!\/)))[^\s"'\x60<>]+/g, "[path]"));
}

export function projectInboxStageLedger(
  manager: Pick<WorkflowManager, "readCommandOutput">,
  detail: WorkflowRunDetail,
  audience: "operator" | "session",
) {
  const ledger = workflowStageLedger(detail, {
    redact: redactStageEvidence,
    readArtifact(attemptId, artifactId) {
      try {
        const page = manager.readCommandOutput({ runId: detail.run.id, attemptId, artifactId, limit: 4096 }, audience);
        if (!page) return { state: "unavailable" };
        // The first page keeps the start of the retained stream, including any sensitive
        // block header. A page cut at the other end can leave an incomplete final line.
        const excerpt = page.nextCursor ? page.text.slice(0, Math.max(0, page.text.lastIndexOf("\n"))) : page.text;
        return {
          state: page.artifact.retainedBytes === 0 ? "empty" : "available",
          excerpt,
          truncated: !!page.nextCursor || page.artifact.captureState === "partial" || page.artifact.droppedBytes > 0,
        };
      } catch (error) {
        if (error instanceof CommandArtifactReadError) {
          if (error.code === "command_output_encoding" || error.code === "command_output_path") return { state: "corrupt" };
          if (error.code === "command_output_not_found" || error.code === "command_output_pruned") return { state: "stale" };
        }
        return { state: "unavailable" };
      }
    },
  });
  if (!ledger || detail.summary.attention?.need !== "hard" || detail.run.currentPhase === "capture_interrupted") return ledger;
  const decision = stageExceptionDecision(detail);
  return "unavailable" in decision ? { ...ledger, skipUnavailable: decision.unavailable } : ledger;
}
