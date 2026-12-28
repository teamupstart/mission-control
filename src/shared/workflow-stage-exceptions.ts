import { z } from "zod";
import type { SkipWorkflowStage } from "./protocol.ts";
import { checkOutcomeOf, inheritedAttemptHistory, latestAttemptsFor, orderedSubmissions, verdictOf } from "./workflow-stage-status.ts";
import { projectStages, stageMembers } from "./workflow-stages.ts";
import { WORKFLOW_COMMAND_INTERPRETERS, WORKFLOW_EXECUTION_FAILURE_KINDS, WORKFLOW_LIMITS, disabledWorkflowMembers, isVerdictNode, verdictAuthor, wasWorkflowMemberDisabled,
  type PublishedWorkflowNode, type WorkflowCheckSlot, type WorkflowNodeAttempt, type WorkflowRunDetail, type WorkflowVerdictNode } from "./workflow.ts";

export const stageExceptionSchema = z.object({
  runId: z.string(), requestId: z.string(), submissionId: z.string(), failedSubmissionId: z.string(),
  versionId: z.string(), stopKey: z.string(), revision: z.number(), nodeId: z.string(), name: z.string(),
  failedAttemptId: z.string(), reason: z.enum(WORKFLOW_EXECUTION_FAILURE_KINDS),
  repoRoot: z.string(), checkout: z.string(), round: z.number(), failedRound: z.number(),
  grant: z.union([z.literal(0), z.literal(1)]), acceptedAt: z.number(),
  actor: z.literal("operator"), surface: z.enum(["inbox", "headless"]),
  exclusions: z.array(z.string()),
  excludedNodeIds: z.array(z.string()),
  liftedAt: z.number().optional(),
});
export type WorkflowStageException = z.infer<typeof stageExceptionSchema>;

export function stageExceptionReceipt(operation: WorkflowStageException, status: string | undefined): string {
  const progress = status === "capturing" ? "queued"
    : status === "failed" || status === "cancelled" || status === undefined ? "stopped. See run history for recovery"
    : "started";
  const scope = operation.liftedAt === undefined
    ? `${operation.name} skipped for the remaining rounds of this run.`
    : `${operation.name} was re-enabled for future attempts.`;
  return `Round ${operation.round} ${progress}. ${scope}`;
}

export function canAuthorStageException(node: PublishedWorkflowNode | { kind: "persona" } | { kind: "check"; slot: WorkflowCheckSlot }): boolean {
  return node.kind === "persona" || (node.kind === "check" && WORKFLOW_COMMAND_INTERPRETERS[node.slot] === "exit_code");
}

interface StageExceptionOffer {
  node: WorkflowVerdictNode;
  attempt: WorkflowNodeAttempt;
  parameters: SkipWorkflowStage;
  round: number;
  explanation: string;
  exclusions: string[];
}

type StageExceptionDecision = { offer: StageExceptionOffer } | { unavailable: string };

export function stageExceptionDecision(detail: WorkflowRunDetail): StageExceptionDecision {
  const unavailable = (reason: string): StageExceptionDecision => ({ unavailable: reason });
  const { run, binding, version, summary } = detail;
  const latest = orderedSubmissions(detail).at(-1);
  if (!["command_action_required", "infrastructure_error"].includes(run.currentPhase)) {
    return unavailable("This stop does not record an eligible execution error.");
  }
  if (!version || !latest || latest.status !== "failed" || latest.mode !== "full_workflow"
    || latest.segment !== 0 || latest.round !== summary.round || summary.attention?.need !== "hard"
    || run.status !== "blocked") return unavailable("The current full review attempt could not be verified.");
  if (binding.state !== "active" || !binding.sessionId || !binding.sessionCwd
    || !binding.sessionRepoRoot || detail.externalSource) return unavailable("This run has no active session checkout for a scoped rerun.");

  const gate = run.gateState;
  if (!gate || typeof gate !== "object" || Array.isArray(gate) || typeof gate.nodeId !== "string"
    || typeof gate.failedAttemptId !== "string") return unavailable("No failed member was recorded for this stop.");
  const attempts = latestAttemptsFor(detail, latest.id);
  const attempt = attempts.get(gate.nodeId);
  if (!attempt || attempt.id !== gate.failedAttemptId || attempt.state !== "error" || attempt.verdict !== null) return unavailable("The current failure has no matching execution error.");
  const node = version.graph.nodes.find(candidate => candidate.id === attempt.nodeId);
  if (!node || !isVerdictNode(node)) return unavailable("The failed member could not be located in the pinned workflow.");
  if (!canAuthorStageException(node) || node.optionalForRecovery !== true) {
    return unavailable("The pinned workflow does not permit skipping this member.");
  }
  if (attempt.failureKind !== (node.kind === "check" ? "command_timeout" : "judge_provider")) {
    return unavailable("The attempt does not record an eligible timeout or provider error.");
  }
  if (!detail.stageExceptionFreshnessKnown || run.intentState === "unreadable") {
    return unavailable("The checkout evidence needed for a scoped rerun is unavailable.");
  }

  // The ladder gives each executable member exactly one position on the success path.
  // A structural join has no executor or failure of its own and confers no group exception.
  const pipeline = projectStages(version.graph);
  const members = pipeline?.stages.flatMap(stageMembers).map(member => member.nodeId) ?? [];
  if (!members.includes(node.id)) return unavailable("The failed member has no position on the pinned success path.");
  const disabled = new Set(disabledWorkflowMembers(run));
  if (disabled.has(node.id)) return unavailable("This member is already excluded.");
  const reviewers = version.graph.nodes.filter(isVerdictNode)
    .filter(member => members.includes(member.id) && member.id !== node.id && !disabled.has(member.id));
  if (!reviewers.some(member => member.kind === "persona" || member.optionalForRecovery !== true)) {
    return unavailable("Skipping this member would leave insufficient review coverage.");
  }
  // A prior adverse result needs a later earned pass before this member may be omitted.
  let latestPass = -Infinity;
  let latestFinding = -Infinity;
  for (const previous of detail.attempts) {
    if (previous.nodeId !== node.id) continue;
    const verdict = verifiedMemberVerdict(node.kind, previous);
    if (verdict === "fail") latestFinding = Math.max(latestFinding, previous.finishedAt ?? Infinity);
    else if (verdict === "pass") latestPass = Math.max(latestPass, previous.finishedAt ?? -Infinity);
  }
  if (latestFinding !== -Infinity && latestFinding >= latestPass) return unavailable("This member has an unresolved finding.");
  const grant = latest.round > run.maxRepairRounds ? 1 : 0;
  if (latest.round > run.maxRepairRounds + grant || run.maxRepairRounds + grant > WORKFLOW_LIMITS.repairRoundsMax) {
    return unavailable("The repair round limit leaves no budget for this rerun.");
  }
  const round = latest.round + 1;
  const name = verdictAuthor(node);
  const repo = binding.sessionRepoRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? "this repository";
  const exclusions = version.graph.nodes.filter(isVerdictNode).filter(member => disabled.has(member.id)).map(verdictAuthor);
  return { offer: {
    node, attempt, round, exclusions,
    parameters: {
      requestId: `recovery-${run.id}:stage-${attempt.id}-${summary.updatedAt}`,
      nodeId: node.id, failedAttemptId: attempt.id, expectedRevision: summary.updatedAt,
      expectedStopKey: summary.attention.stopKey, expectedRound: round, expectedDisabledNodeIds: [...disabled], grant,
    },
    explanation: `Starts round ${round}${grant ? " and grants one repair round" : " with the current budget"}. Skips only ${name} in ${repo} for the rest of this run.`
      + (exclusions.length ? ` This run also excludes ${exclusions.join(", ")}.` : ""),
  } };
}

export function stageExceptionOffer(detail: WorkflowRunDetail): StageExceptionOffer | null {
  const decision = stageExceptionDecision(detail);
  return "offer" in decision ? decision.offer : null;
}

function attemptOutput(attempt: WorkflowNodeAttempt | undefined) {
  const output = attempt?.output;
  return output && typeof output === "object" && !Array.isArray(output) ? output : null;
}

/** A result from this member's execution. Routing and reuse have their own coverage categories. */
export function verifiedMemberVerdict(kind: WorkflowVerdictNode["kind"], attempt: WorkflowNodeAttempt | undefined): "pass" | "fail" | null {
  if (attempt?.state !== "completed" || wasWorkflowMemberDisabled(attempt)) return null;
  const output = attemptOutput(attempt);
  if (output?.reusedPassAttemptId !== undefined || output?.judgeRepairSkip !== undefined) return null;
  if (kind === "persona") {
    const verdict = verdictOf(attempt)?.verdict;
    return attempt.runner !== null && (verdict === "pass" || verdict === "fail") ? verdict : null;
  }
  const status = checkOutcomeOf(attempt)?.status;
  return status === "passed" ? "pass" : status === "failed" ? "fail" : null;
}

/** The latest round's persisted omissions, independent of the current toggle state. */
export function workflowCoverage(detail: Pick<WorkflowRunDetail, "version" | "submissions" | "attempts" | "stageExceptions">) {
  const submissions = orderedSubmissions(detail);
  const latest = submissions.at(-1);
  const reviewed = latest?.mode === "inspector_only"
    ? submissions.findLast(submission => submission.mode === "full_workflow") : latest;
  const version = detail.version;
  if (!latest || !reviewed || !version) return null;
  const current = latestAttemptsFor(detail, reviewed.id);
  const ancestors = inheritedAttemptHistory(detail, reviewed);
  const sameRound = ancestors.filter(source => source.submission.round === reviewed.round);
  const counts = { earned: 0, carried: 0, failed: 0, skipped: 0, unrun: 0 };
  const omitted: Array<{ name: string; nodeId: string; failedRound?: number }> = [];
  for (const node of version.graph.nodes.filter(isVerdictNode)) {
    const local = current.get(node.id);
    const previous = local ? undefined : ancestors.find(source => source.attempts.has(node.id))?.attempts.get(node.id);
    // A later segment can re-enable a member and still skip execution. Preserve the scoped
    // omission until this round records a real result for that member.
    const scoped = detail.stageExceptions?.length ? [local, ...sameRound.map(source => source.attempts.get(node.id))].find(attempt => attempt && (
      (wasWorkflowMemberDisabled(attempt) && typeof attemptOutput(attempt)?.stageExceptionRequestId === "string")
      || verifiedMemberVerdict(node.kind, attempt) !== null
    )) : undefined;
    const attempt = wasWorkflowMemberDisabled(scoped) ? scoped : local ?? previous;
    const data = attemptOutput(attempt);
    const verdict = verifiedMemberVerdict(node.kind, attempt);
    if (wasWorkflowMemberDisabled(attempt) || typeof data?.judgeRepairSkip === "number") {
      const exception = detail.stageExceptions?.find(item => item.requestId === data?.stageExceptionRequestId);
      omitted.push({
        name: verdictAuthor(node), nodeId: node.id, ...(exception && { failedRound: exception.failedRound }),
      });
      counts.skipped++;
    } else if (attempt?.state === "completed" && typeof data?.reusedPassAttemptId === "string") counts.carried++;
    else if (attempt?.state === "error" || verdict === "fail") counts.failed++;
    else if (verdict === "pass") {
      if (previous) counts.carried++;
      else counts.earned++;
    } else if (data?.status && data.status !== "passed") counts.skipped++;
    else counts.unrun++;
  }
  return { round: reviewed.round, omitted, counts };
}

export function workflowCoverageNotice(coverage: ReturnType<typeof workflowCoverage>, completed = false): string | null {
  if (!coverage?.omitted.length) return null;
  const omissions = coverage.omitted.map(item => item.failedRound
    ? `${item.name} was skipped by the operator after round ${item.failedRound}`
    : `${item.name} was skipped`);
  return `${completed ? "Completed with reduced coverage" : "Reduced coverage"} · ${omissions.join(". ")}.`;
}

/** The exact accepted request can continue an interrupted reservation without reserving again. */
export function stageExceptionReplay(operation: WorkflowStageException): SkipWorkflowStage {
  return {
    requestId: operation.requestId, nodeId: operation.nodeId, failedAttemptId: operation.failedAttemptId,
    expectedRevision: operation.revision, expectedStopKey: operation.stopKey, expectedRound: operation.round,
    expectedDisabledNodeIds: operation.excludedNodeIds, grant: operation.grant,
  };
}
