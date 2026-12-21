import {
  DAEMON_PROTOCOL_CAPABILITIES,
  daemonHealthSupports,
  workflowEvidenceNeedsCriterionMappedCapability,
} from "@shared/daemon-protocol.ts";
import type {
  WorkflowEvidenceProofClass,
  WorkflowEvidenceProofRole,
} from "@shared/workflow.ts";

type WorkflowEvidenceToolInput = {
  images?: Array<{
    clientItemId: string;
    replacesClientItemId?: string;
    path: string;
    caption: string;
    repositoryScope: string;
  }>;
  artifacts?: Array<{
    clientItemId: string;
    replacesClientItemId?: string;
    path: string;
    caption: string;
    repositoryScope: string;
  }>;
  commandOutputs?: Array<{
    clientItemId: string;
    command: string;
    exitCode: number;
    output: string;
    caption: string;
    repositoryScope: string;
  }>;
  withdrawClientItemIds?: string[];
  withdrawClientCriterionIds?: string[];
  coverage?: Array<{
    clientCriterionId: string;
    criterion: string;
    criterionId?: string;
    supersedes?: string[];
    proofClass: WorkflowEvidenceProofClass;
    repositoryScope: string;
    links: Array<{ clientItemId: string; role: WorkflowEvidenceProofRole }>;
  }>;
};

type WorkflowEvidenceIdentity = {
  env: unknown;
  sessionId: string | null | undefined;
  cwd: string | null | undefined;
};

export interface WorkflowEvidenceToolResult {
  text: string;
  isError: boolean;
}

export type WorkflowEvidenceRequest = (
  path: string,
  method: string,
  body?: unknown,
) => Promise<Response>;

/**
 * Submit evidence through the independently versioned daemon boundary.
 *
 * Legacy-shaped evidence remains usable with an older daemon. Requests using Phase 1 fields
 * first prove the named wire capability so coverage cannot be silently stripped and signed
 * exit codes cannot be rejected by the older schema.
 */
export async function submitWorkflowEvidenceToDaemon(
  input: WorkflowEvidenceToolInput,
  identity: WorkflowEvidenceIdentity,
  request: WorkflowEvidenceRequest,
): Promise<WorkflowEvidenceToolResult> {
  const { images, artifacts, commandOutputs, coverage, withdrawClientCriterionIds, withdrawClientItemIds } = input;
  const needsMutations = Boolean(withdrawClientCriterionIds?.length
    || coverage?.some((claim) => claim.criterionId || claim.supersedes?.length));
  try {
    const needsReplacement = [...images ?? [], ...artifacts ?? []].some(item => item.replacesClientItemId !== undefined);
    const needsCoverage = needsMutations || workflowEvidenceNeedsCriterionMappedCapability({ coverage, commandOutputs });
    if (needsReplacement || needsCoverage || withdrawClientItemIds?.length) {
      const health = await request("/api/health", "GET");
      const status: unknown = health.ok ? await health.json() : null;
      if (withdrawClientItemIds?.length && !daemonHealthSupports(status, DAEMON_PROTOCOL_CAPABILITIES.workflowTextWithdrawals)) {
        return {
          text: "The running daemon cannot withdraw staged text. Restart Mission Control before replacing evidence.",
          isError: true,
        };
      }
      if (needsReplacement && !daemonHealthSupports(status, DAEMON_PROTOCOL_CAPABILITIES.workflowEvidenceReplacements)) {
        return {
          text: "The running daemon cannot preserve evidence replacement links. Restart Mission Control before registering proof at a new path.",
          isError: true,
        };
      }
      if (needsCoverage && !daemonHealthSupports(status,
        needsMutations ? DAEMON_PROTOCOL_CAPABILITIES.workflowCoverageMutations
          : DAEMON_PROTOCOL_CAPABILITIES.criterionMappedWorkflowEvidence,
      )) {
        return {
          text: "Mission Control's running daemon does not support criterion-mapped workflow evidence. "
            + "Restart Mission Control so the daemon and agent evidence tool use the same build.",
          isError: true,
        };
      }
    }

    const res = await request("/mcp/workflow-evidence", "POST", {
      ...identity,
      images: (images ?? []).map((image) => ({ kind: "agent" as const, ...image })),
      artifacts: (artifacts ?? []).map((artifact) => ({ kind: "text" as const, ...artifact })),
      commandOutputs: (commandOutputs ?? []).map((artifact) => ({
        kind: "command" as const,
        ...artifact,
      })),
      coverage: coverage ?? [],
      ...(withdrawClientItemIds?.length ? { withdrawClientItemIds } : {}),
      ...(withdrawClientCriterionIds ? { withdrawClientCriterionIds } : {}),
    });
    if (!res.ok) {
      return {
        text: `Mission Control refused the workflow evidence (${res.status}): ${await res.text()}`,
        isError: true,
      };
    }
    const body = (await res.json()) as { generation?: number };
    /*
     * Count what THIS call registered, never what the tray happens to hold.
     *
     * The daemon answers with the staged tray, and the tray is the wrong number in both
     * directions: an item that froze into a submission leaves it and stops being counted, while
     * a claim the daemon accepted but could not freeze stays and IS counted. An author reading
     * the old wording got a confirmation number that rose when registration had least effect,
     * which is how a dropped claim came to be reported as registered. Staging is one
     * transaction, so a 2xx means every item in this call was accepted and a non-2xx above
     * means none were - the submitted lengths are therefore exact.
     */
    return {
      text: `Registered ${images?.length ?? 0} image(s), `
        + `${(artifacts?.length ?? 0) + (commandOutputs?.length ?? 0)} text artifact(s), `
        + `and ${coverage?.length ?? 0} coverage claim(s) at generation ${body.generation ?? 0}.`
        + (withdrawClientItemIds?.length ? ` Requested withdrawal of ${withdrawClientItemIds.length} staged text item(s).` : "")
        + (withdrawClientCriterionIds?.length ? ` Requested withdrawal of ${withdrawClientCriterionIds.length} id(s); unknown ids are ignored.` : ""),
      isError: false,
    };
  } catch (error) {
    return { text: `Could not reach Mission Control: ${String(error)}`, isError: true };
  }
}
