import type {
  PersonaVerdict,
  SessionActionAttemptState,
  SessionActionBlockCode,
  SessionActionContinuationExpectation,
  SessionActionDeliveryAnchor,
  SessionActionWaitReason,
  SessionActionWarning,
  WorkflowCheckOutcome,
  WorkflowCheckStatus,
  WorkflowNodeAttempt,
  WorkflowNodeAttemptState,
  WorkflowRunDetail,
  WorkflowSubmission,
} from "./workflow.ts";
import { sessionActionContinuationReachesOnlyEnd, workflowRunIsOpen } from "./workflow.ts";
import {
  SessionActionAttemptStateSchema,
  SessionActionCompletedOutputSchema,
  WorkflowCheckOutcomeSchema,
} from "./protocol.ts";
import type {
  SessionActionStageMember,
  Stage,
  StageMember,
  StageNode,
  StagePersonaNames,
  StagePipeline,
  StageSessionActionNames,
} from "./workflow-stages.ts";
import { checkLabel, nodeLabel, projectStages, stageMembers, stageName } from "./workflow-stages.ts";

/**
 * What each stage of a workflow run's current round is doing, as one status per member and one
 * folded status per stage.
 *
 * This is the dashboard's stage ladder reduced to the part that decides a TONE, kept here rather
 * than in the web bundle so the daemon can say the same thing about a run that the Board says.
 * The home-dispatch inbox is planned to read `workflowStageProgress` to draw a run's stages in a
 * Claude Code pane, and the dashboard's `WorkflowLadderPeek` reads `walkWorkflowStages` to draw
 * its meter, so the two cannot drift: there is one walk and one fold. Sentences, tooltips beyond the status
 * itself, clocks and everything else a person reads stay in `src/web/workflows/run-model.ts`.
 */

/**
 * Status tones are the vocabulary `workflow-chip` already carries across the fleet layouts
 * (`.workflow-running` / `-waiting` / `-passed` / `-failed`), so a chip drawn here and a chip
 * drawn on a session card cannot drift into two colour languages.
 *
 * `stopped` is the fifth and the newest, and it is a genuinely different claim rather than a
 * shade of the other four: NOTHING HAPPENED HERE. A stage that was CANCELLED where it stood is
 * one way to arrive at it - `orphanBinding` marks a lost session's queued reviewer attempts
 * `cancelled`, and until this tone existed the chip for them read amber `Reviewers`, which says
 * "these are about to run" about attempts that are dead. A stage CARRIED FORWARD from an
 * earlier round is the other: it did not run here either, and the same amber lie was being told
 * about it. Grey, because absence is what actually happened in both - failed would blame the
 * reviewers for a session that disappeared underneath them, and passed would credit a carried
 * stage with an execution this round never gave it.
 */

/**
 * `skipped` is a sixth tone that only `workflowStageProgress` produces: a stage or member that
 * resolved without running here, carried from an earlier round (`carried_pass`) or advanced
 * without being earned (`degraded`). `PipelineStatus` itself never carries it, so the dashboard's
 * chips and ladders keep reading `stopped`/`waiting` plus `skipKind`/`degraded` exactly as before;
 * the tone exists so a surface that has only a tone, the home-dispatch inbox, can tell "did not
 * run" from "has not run yet" (`waiting`) and "was cancelled where it stood" (`stopped`).
 */
export const PIPELINE_STATUS_TONES = ["running", "waiting", "passed", "failed", "stopped", "skipped"] as const;
export type PipelineStatusTone = (typeof PIPELINE_STATUS_TONES)[number];

export interface PipelineStatus {
  tone: PipelineStatusTone;
  label: string;
  /** Why this status was skipped or otherwise needs more context. */
  tooltip?: string;
  /** Machine-readable reason for a deliberate skip; labels remain presentation only. */
  skipKind?: "carried_pass" | "unconfigured_check" | "unavailable_check" | "budget_check" | "judge_repair_limit";
  /**
   * This advanced the pipeline without being earned - a check that was skipped or could not
   * run, rather than one that ran and succeeded.
   *
   * A flag rather than a fifth tone because the colour vocabulary is shared with the fleet's
   * `workflow-chip`, and because the thing a reader needs is the SENTENCE. It exists so the
   * stage fold can say "Passed, 2 not run" without pattern-matching on label text.
   */
  degraded?: boolean;
}

/**
 * Execution order, which is now two keys deep.
 *
 * `segment` before `createdAt` because it is the durable ordering the runtime wrote, and two
 * segments of one round can share a millisecond: a continuation reserves its child row inside
 * the same transaction that closes the parent's action attempt.
 */
export function byRound(a: WorkflowSubmission, b: WorkflowSubmission): number {
  return a.round - b.round || a.segment - b.segment || a.createdAt - b.createdAt;
}

export function orderedSubmissions(detail: WorkflowRunDetail): WorkflowSubmission[] {
  return [...detail.submissions].sort(byRound);
}

/**
 * The submission the reader is scoped to: the requested one when it still exists, else the
 * latest.
 *
 * Falling back rather than showing an empty round matters because run detail is reloaded on
 * every mutation and over SSE-driven selection changes, so a round id held in component
 * state can outlive the run it came from.
 */
export function selectedSubmission(
  detail: WorkflowRunDetail,
  requestedId: string | null,
): WorkflowSubmission | null {
  const rounds = orderedSubmissions(detail);
  return rounds.find((submission) => submission.id === requestedId) ?? rounds.at(-1) ?? null;
}

export const attemptsFor = (
  detail: WorkflowRunDetail,
  submissionId: string,
): WorkflowNodeAttempt[] =>
  detail.attempts.filter((attempt) => attempt.submissionId === submissionId);

/**
 * Node id -> the newest attempt on it in one submission.
 *
 * The only attempt whose state is current, and - the reason this is exported rather than
 * private to the status map - the only one whose runner and model are. A retry resolves the
 * provider again, so reading the status off the newest attempt while reading `runner · model`
 * off the first one puts a live chip beside stale metadata about a call that is over.
 */
export function latestAttemptsFor(
  detail: WorkflowRunDetail,
  submissionId: string | null,
): Map<string, WorkflowNodeAttempt> {
  const newest = new Map<string, WorkflowNodeAttempt>();
  if (!submissionId) return newest;
  for (const attempt of attemptsFor(detail, submissionId)) {
    const previous = newest.get(attempt.nodeId);
    if (previous && previous.attempt > attempt.attempt) continue;
    newest.set(attempt.nodeId, attempt);
  }
  return newest;
}

const JUDGE_REPAIR_SKIPPED = "judge_repair_skipped";

export function judgeRepairSkipped(attempt: WorkflowNodeAttempt): boolean {
  const { output } = attempt;
  return attempt.state === "completed" && output !== null && typeof output === "object"
    && !Array.isArray(output) && typeof output.judgeRepairSkip === "number";
}

/** Whether a prior attempt is a pass this round is entitled to carry forward. */
export function priorAttemptPassed(
  kind: "persona" | "check" | "session_action",
  attempt: WorkflowNodeAttempt | undefined,
): boolean {
  if (!attempt) return false;
  if (kind === "check") return checkOutcomeOf(attempt)?.status === "passed";
  if (kind === "session_action") return sessionActionProgress(attempt)?.complete === true;
  return !judgeRepairSkipped(attempt) && verdictOf(attempt)?.verdict === "pass";
}

/**
 * The submissions a round may inherit an outcome FROM, nearest first.
 *
 * Two shapes of submission legitimately leave an authored node with no attempt of its own,
 * and they are the only two - a repair round restarts the graph at Session and queues every
 * node again, so it inherits nothing and must never borrow a chip:
 *
 * - a CONTINUATION segment (`segment > 0`) resumes from one action's `complete` route, so the
 *   stages above it keep the attempts they earned on the evidence they actually reviewed. Its
 *   provenance is the durable `parentSubmissionId` chain rather than "whatever came before",
 *   because ordering alone cannot tell a parent from an unrelated sibling round;
 * - an INSPECTOR-ONLY round is inserted already complete with zero attempts, and the round it
 *   bypasses is the newest full-workflow one before it.
 *
 * The `seen` guard is not defensive noise: this walks persisted ids, and a cycle in them would
 * otherwise hang the reader rather than degrade it.
 */
function inheritanceSources(
  detail: WorkflowRunDetail,
  submission: WorkflowSubmission,
): WorkflowSubmission[] {
  if (submission.mode === "inspector_only") {
    const ordered = orderedSubmissions(detail);
    const index = ordered.findIndex((candidate) => candidate.id === submission.id);
    if (index < 1) return [];
    const previous = ordered.slice(0, index).reverse()
      .find((candidate) => candidate.mode === "full_workflow");
    return previous ? [previous] : [];
  }
  if (submission.segment === 0) return [];
  const byId = new Map(detail.submissions.map((candidate) => [candidate.id, candidate]));
  const chain: WorkflowSubmission[] = [];
  const seen = new Set<string>([submission.id]);
  let parentId = submission.parentSubmissionId;
  while (parentId !== null && !seen.has(parentId)) {
    const parent = byId.get(parentId);
    if (!parent) break;
    seen.add(parent.id);
    chain.push(parent);
    parentId = parent.parentSubmissionId;
  }
  return chain;
}

/** One node's outcome, earned in an earlier submission and still standing in this one. */
export interface InheritedPass {
  attempt: WorkflowNodeAttempt;
  /** The submission that earned it. The scrub target, so the proof is one click away. */
  submission: WorkflowSubmission;
  /** `Round 1 · evidence 1` - the round a reader has to be able to name and reach. */
  roundLabel: string;
}

/**
 * Node id -> the NEAREST attempt an earlier submission recorded for it, pass or not.
 *
 * This is the display fallback, and it is deliberately wider than `inheritedPasses`: a Check
 * whose command is not configured on this machine recorded `skipped` rather than `passed`, and
 * a round that inherits nothing for it drops the one sentence saying WHY it is amber. The
 * reader would get a bare wait where an explanation used to be.
 *
 * A node with an attempt in THIS submission inherits nothing - its own outcome is the truth,
 * whatever it is. And the walk stops at the first source that holds an attempt even when that
 * attempt failed, because the nearest recorded outcome is the current one; searching past it
 * for an older pass would resurrect a result the run has already superseded.
 */
export function inheritedAttempts(
  detail: WorkflowRunDetail,
  submission: WorkflowSubmission | null,
): Map<string, InheritedPass> {
  const inherited = new Map<string, InheritedPass>();
  const graph = detail.version?.graph;
  if (!submission || !graph) return inherited;
  const sources = inheritanceSources(detail, submission).map((source) => ({
    submission: source,
    attempts: latestAttemptsFor(detail, source.id),
  }));
  if (sources.length === 0) return inherited;
  const current = latestAttemptsFor(detail, submission.id);
  for (const node of graph.nodes) {
    if (node.kind !== "persona" && node.kind !== "check" && node.kind !== "session_action") {
      continue;
    }
    if (current.has(node.id)) continue;
    for (const source of sources) {
      const attempt = source.attempts.get(node.id);
      if (!attempt) continue;
      inherited.set(node.id, {
        attempt,
        submission: source.submission,
        roundLabel: submissionRoundLabel(detail, source.submission),
      });
      break;
    }
  }
  return inherited;
}

/**
 * Node id -> the pass this round carries forward rather than re-earning.
 *
 * This replaces the reader's trip to the previous round. A node that did not run here reads
 * "Not re-run" beside the round its pass came from, and neither the chip nor the sentence
 * claims the stage ran again: the tone stays neutral and the provenance line carries the tick.
 *
 * A SESSION ACTION is excluded, and not as an oversight. An action judges nothing - this app is
 * emphatic that nothing about one ever reads Passed, Failed or Changes requested - so
 * "✓ Passed in Round 1 · evidence 1" is the one vocabulary it must never be given. It is also
 * the wrong claim about the wrong node: a continuation segment exists BECAUSE that action
 * completed, so the reader's question there is "what did the action do", which its own lifecycle
 * chip already answers with `Complete`.
 */
export function inheritedPasses(
  detail: WorkflowRunDetail,
  submission: WorkflowSubmission | null,
): Map<string, InheritedPass> {
  const passes = new Map<string, InheritedPass>();
  const graph = detail.version?.graph;
  if (!graph) return passes;
  const kinds = new Map(graph.nodes.map((node) => [node.id, node.kind]));
  for (const [nodeId, inherited] of inheritedAttempts(detail, submission)) {
    const kind = kinds.get(nodeId);
    if (kind !== "persona" && kind !== "check") continue;
    if (priorAttemptPassed(kind, inherited.attempt)) passes.set(nodeId, inherited);
  }
  // A repair round records its own receipt-bearing attempt while naming the earned pass.
  // Resolve that provenance even when a later action segment inherited the reused attempt.
  const candidates = new Map([
    ...[...passes].map(([nodeId, pass]) => [nodeId, pass.attempt] as const),
    ...latestAttemptsFor(detail, submission?.id ?? ""),
  ]);
  for (const [nodeId, candidate] of candidates) {
    const output = candidate.output;
    if (candidate.state !== "completed" || !output || typeof output !== "object" || Array.isArray(output)) continue;
    const source = detail.attempts.find((attempt) => attempt.id === output.reusedPassAttemptId);
    const sourceSubmission = source && detail.submissions.find((item) => item.id === source.submissionId);
    if (kinds.get(nodeId) !== "persona" || source?.nodeId !== nodeId || !sourceSubmission
      || !priorAttemptPassed("persona", source)) continue;
    passes.set(nodeId, {
      attempt: source,
      submission: sourceSubmission,
      roundLabel: submissionRoundLabel(detail, sourceSubmission),
    });
  }
  return passes;
}

const CARRIED_TOOLTIP_LEAD = "Not re-run in this round.";

/**
 * The chip for a stage this round did not run because an earlier one already passed it.
 *
 * The tone is deliberately NEUTRAL rather than green. A pass chip on a node that did not
 * execute is the same false assurance `degraded` exists to prevent, and the reader's actual
 * question - "did this pass, and where do I see it?" - is answered by the provenance line
 * beside it, which names the round and links to it. Amber `waiting`, the status this replaces,
 * was worse than either: it promised a stage was about to run that never will.
 */
export function carriedStatus(roundLabel: string): PipelineStatus {
  return {
    tone: "stopped",
    label: "Not re-run",
    tooltip: `${CARRIED_TOOLTIP_LEAD} It passed in ${roundLabel}, and that pass still stands.`,
    skipKind: "carried_pass",
  };
}

/** The stage-header chip for a stage whose every member was carried forward. */
export function carriedStageStatus(roundLabels: readonly string[]): PipelineStatus {
  const distinct = [...new Set(roundLabels)];
  if (distinct.length === 1) return carriedStatus(distinct[0]!);
  return {
    tone: "stopped",
    label: "Not re-run",
    tooltip: `${CARRIED_TOOLTIP_LEAD} Every member passed in an earlier round, and those`
      + " passes still stand.",
    skipKind: "carried_pass",
  };
}

export function verdictOf(attempt: WorkflowNodeAttempt): PersonaVerdict | null {
  return attempt.verdict as unknown as PersonaVerdict | null;
}

/**
 * Node id -> runtime status for ONE submission.
 *
 * The verdict wins over the attempt state when there is one, because "completed" says the
 * reviewer or command finished and says nothing about whether the member passed. Taking a
 * submission id rather than digging out the newest one is the round scrubber's whole
 * premise: an attempt from round 1 says nothing about a node in round 3, and a map merged
 * across rounds shows a member as passed while it is being re-run.
 */
export function nodeStatusesForSubmission(
  detail: WorkflowRunDetail,
  submissionId: string | null,
): Record<string, string> {
  const statuses: Record<string, string> = {};
  for (const [nodeId, attempt] of latestAttemptsFor(detail, submissionId)) {
    statuses[nodeId] = judgeRepairSkipped(attempt) ? JUDGE_REPAIR_SKIPPED : verdictOf(attempt)?.verdict ?? attempt.state;
  }
  for (const [nodeId, { attempt }] of inheritedAttempts(detail, detail.submissions.find(({ id }) => id === submissionId) ?? null)) {
    if (!(nodeId in statuses) && judgeRepairSkipped(attempt)) statuses[nodeId] = JUDGE_REPAIR_SKIPPED;
  }
  // The action that authorized this segment, carried across from the parent - see
  // `continuationSourceAttempt` for why a strictly scoped map is not enough here.
  const source = continuationSourceAttempt(detail, submissionId);
  if (source && !(source.nodeId in statuses)) statuses[source.nodeId] = source.state;
  return statuses;
}

/**
 * The action attempt whose completion AUTHORIZED this segment, or null at segment zero.
 *
 * A continuation segment holds no attempt for that action: it ran against the PARENT
 * evidence, and keeping it there is exactly what makes the split honest - upstream work is
 * not relabelled as having reviewed evidence it never saw. But every surface scoped strictly
 * to the viewed segment then draws the stage that produced this very evidence as never having
 * happened: "Not started" on the newest view of a finished run, and no attempt card at all.
 *
 * So the one deliberate cross-submission read is shared here rather than repeated at each
 * surface. The link is the submission's OWN columns, written by the runtime inside the
 * continuation transaction - this is server-recorded provenance, not a relationship inferred
 * from ordering or timestamps. Both the named attempt AND its parent submission are checked,
 * so a corrupt row cannot pull an unrelated node into the segment.
 */
export function continuationSourceAttempt(
  detail: WorkflowRunDetail,
  submissionId: string | null,
): WorkflowNodeAttempt | null {
  const submission = detail.submissions.find((candidate) => candidate.id === submissionId);
  if (!submission?.continuationNodeId || !submission.continuationNodeAttemptId) return null;
  return detail.attempts.find((attempt) =>
    attempt.id === submission.continuationNodeAttemptId
    && attempt.nodeId === submission.continuationNodeId
    && attempt.submissionId === submission.parentSubmissionId) ?? null;
}

export function submissionIsVerifiedShipping(
  detail: WorkflowRunDetail,
  submission: WorkflowSubmission,
): boolean {
  if (
    submission.refinementReason !== "session_action"
    || submission.continuationNodeId === null
    || detail.version === null
  ) return false;
  const continuation = continuationSourceAttempt(detail, submission.id);
  const progress = continuation ? sessionActionProgress(continuation) : null;
  const proof = provenPullRequest(progress);
  return continuation?.state === "completed"
    && proof?.acceptedContentTreeOid != null
    && progress?.warnings.length === 0
    && sessionActionContinuationReachesOnlyEnd(
      detail.version.graph,
      submission.continuationNodeId,
    );
}

export function segmentCounts(submissions: readonly WorkflowSubmission[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const submission of submissions) {
    counts.set(submission.round, (counts.get(submission.round) ?? 0) + 1);
  }
  return counts;
}

export function roundLabelFor(
  submission: WorkflowSubmission,
  continued: boolean,
  verifiedShipping = false,
): string {
  return `Round ${submission.round}`
    + (submission.mode === "inspector_only" ? " · GitHub Inspector" : "")
    // One-based for a human. `segment` is a durable zero-based index and stays that way in the
    // field beside this; the label is the only place it is counted for reading.
    + (continued
      ? verifiedShipping ? " · verified shipping" : ` · evidence ${submission.segment + 1}`
      : "");
}

/**
 * One submission's round label, for a surface that names a round it is not currently showing.
 *
 * Shared with the scrubber rather than reimplemented beside it: a carried stage that cites
 * "Round 1 · evidence 1" and a scrubber tab reading something else for the same submission
 * would be two dialects for one fact, and the link between them would look broken.
 */
export function submissionRoundLabel(
  detail: WorkflowRunDetail,
  submission: WorkflowSubmission,
): string {
  const counts = segmentCounts(detail.submissions);
  return roundLabelFor(
    submission,
    (counts.get(submission.round) ?? 1) > 1,
    submissionIsVerifiedShipping(detail, submission),
  );
}

const REVIEWER_STATUSES: Record<
  WorkflowNodeAttemptState | PersonaVerdict["verdict"] | typeof JUDGE_REPAIR_SKIPPED,
  PipelineStatus
> = {
  [JUDGE_REPAIR_SKIPPED]: {
    tone: "stopped", label: "Skipped", tooltip: "This judge reached its repair limit.",
    skipKind: "judge_repair_limit", degraded: true,
  },
  pass: { tone: "passed", label: "Passed" },
  fail: { tone: "failed", label: "Changes requested" },
  queued: { tone: "waiting", label: "Queued" },
  running: { tone: "running", label: "Reviewing" },
  retry_wait: { tone: "waiting", label: "Retrying" },
  // A reviewer never waits on a session, so this row exists only because the state tuple is
  // shared. It reads as a wait rather than an outcome so a mislabelled row can never appear
  // to be an earned pass.
  waiting: { tone: "waiting", label: "Waiting" },
  // Completed with no verdict is a reply the verdict parser rejected; the attempt row below
  // the strip carries the reason, so the chip only has to stop claiming an outcome.
  completed: { tone: "waiting", label: "No verdict" },
  error: { tone: "failed", label: "Provider error" },
  cancelled: { tone: "waiting", label: "Cancelled" },
};

const CHECK_STATUSES: Record<
  WorkflowNodeAttemptState | PersonaVerdict["verdict"],
  PipelineStatus
> = {
  pass: { tone: "passed", label: "Passed" },
  fail: { tone: "failed", label: "Failed" },
  queued: { tone: "waiting", label: "Queued" },
  running: { tone: "running", label: "Running" },
  retry_wait: { tone: "waiting", label: "Retrying" },
  waiting: { tone: "waiting", label: "Waiting" },
  completed: { tone: "waiting", label: "No result" },
  error: { tone: "failed", label: "Command failed to run" },
  cancelled: { tone: "waiting", label: "Cancelled" },
};

/**
 * One reviewer's chip. An absent status is a reviewer this round has not reached, which is
 * a different thing from one that finished with nothing to say.
 */
export function reviewerStatus(raw: string | undefined): PipelineStatus {
  if (!raw) return { tone: "waiting", label: "Not started" };
  return REVIEWER_STATUSES[raw as keyof typeof REVIEWER_STATUSES]
    ?? { tone: "waiting", label: raw.replaceAll("_", " ") };
}

/**
 * The chip for a check whose gate did NOT actually run, which is a different claim from
 * "passed" and must never be collapsed into it.
 *
 * Three of the four check outcomes advance the graph (`checkOutcomePasses`), and only ONE of
 * them means the command ran and succeeded. A slot with no command configured is `skipped`,
 * and a build with no execution runtime records `unavailable` - both pass so a workflow is
 * not broken on an unconfigured machine, and both would otherwise render as a green "Passed"
 * telling an operator that typecheck and test succeeded when neither was ever spawned. That
 * is precisely the assurance the shipped No-Mistakes Review v2 must not fake, so the outcome
 * travels to the chip rather than being reduced to the attempt's synthetic verdict.
 *
 * `degraded` marks "this advanced the pipeline without being earned", which is what lets the
 * stage fold below say so without matching on label text.
 */
const CHECK_OUTCOME_STATUSES: Record<WorkflowCheckStatus, PipelineStatus | null> = {
  // Ran and succeeded: the ordinary verdict mapping already says it correctly.
  passed: null,
  failed: null,
  skipped: {
    tone: "waiting",
    label: "Skipped",
    tooltip: "Skipped because this machine configures nothing for this Command.",
    skipKind: "unconfigured_check",
    degraded: true,
  },
  unavailable: {
    tone: "waiting",
    label: "Not run",
    tooltip: "This Command could not run. Open the run details for its recorded reason.",
    skipKind: "unavailable_check",
    degraded: true,
  },
  // Configured, authorized, and genuinely run earlier in THIS run - so the tooltip names the
  // cap and where to change it rather than describing an absence. Still `degraded`: the stage
  // fold must keep counting this as a gate that did not run, because it did not.
  budget_spent: {
    tone: "waiting",
    label: "Skipped",
    tooltip: "Already ran the most times this run allows. Change the limit in Library › "
      + "Commands.",
    skipKind: "budget_check",
    degraded: true,
  },
};

/**
 * One check's chip.
 *
 * `outcome` is the status the runner recorded, when this attempt carries one. It WINS over
 * the attempt state, because a check that never ran still finishes as a passing attempt and
 * the attempt state alone cannot tell that apart from a command that ran green.
 */
export function checkStatus(
  raw: string | undefined,
  outcome: WorkflowCheckStatus | null = null,
): PipelineStatus {
  const degraded = outcome ? CHECK_OUTCOME_STATUSES[outcome] : null;
  if (degraded) return degraded;
  if (!raw) return { tone: "waiting", label: "Not started" };
  return CHECK_STATUSES[raw as keyof typeof CHECK_STATUSES]
    ?? { tone: "waiting", label: raw.replaceAll("_", " ") };
}

/**
 * A stage's own chip, folded from its members: the worst thing that happened wins, then
 * whatever is still moving, and "passed" only once every member of the stage passed - which
 * is exactly the all-pass rule the stage is compiled from.
 *
 * A member that advanced without running is neither: the stage is finished, so calling it
 * "Waiting" would read as still in flight, and calling it "All passed" would launder the very
 * claim the member chip refuses to make. It gets its own sentence, and the count is what an
 * operator needs to know how much of the gate was real.
 *
 * A degraded red chip - a disabled member - is excluded from the failed fold on purpose:
 * disabling is how an operator forces the stage PAST a member, and a stage that still read
 * "Failed" afterwards would say the toggle did nothing.
 */
export function stageStatus(
  members: readonly PipelineStatus[],
  /**
   * Which kind of stage these members belong to. Omitting it reads as an evaluation wave,
   * which is what every caller predating session actions is.
   */
  kind: Stage["kind"] = "evaluation",
): PipelineStatus {
  // A session action stage IS its one member, so the fold is the identity. Running it through
  // the all-pass logic below turned a finished action into a stage headed "Passed" - the
  // exact claim the member's own chip refuses to make, restated one line above it.
  if (kind === "session_action") return members[0] ?? { tone: "waiting", label: "Not started" };
  if (members.length === 0) return { tone: "waiting", label: "No members" };
  if (members.some((status) => status.tone === "failed" && !status.degraded)) {
    return { tone: "failed", label: "Failed" };
  }
  if (members.some((status) => status.tone === "running")) {
    return { tone: "running", label: "Running" };
  }
  const notRun = members.filter((status) => status.degraded).length;
  if (members.every((status) => status.tone === "passed" || status.degraded)) {
    if (notRun === 0) {
      return { tone: "passed", label: members.length > 1 ? "All passed" : "Passed" };
    }
    const skipped = members.filter((status) =>
      status.skipKind === "unconfigured_check").length;
    const allSkipped = skipped === members.length;
    const judgeSkipped = members.some((status) => status.skipKind === "judge_repair_limit");
    const tooltip = allSkipped
      ? "Skipped because this machine configures nothing for the Commands in this stage."
      : judgeSkipped ? "A judge reached its repair limit. Hover each member for its result."
        : "One or more Commands in this stage did not run. Hover each one for its reason.";
    return notRun === members.length
      ? {
          tone: "waiting",
          label: allSkipped ? "Skipped" : notRun > 1 ? "None ran" : "Did not run",
          tooltip,
          ...(allSkipped ? { skipKind: "unconfigured_check" as const } : {}),
          degraded: true,
        }
      : {
          tone: "waiting",
          label: `Passed, ${notRun} ${skipped === notRun ? "skipped" : "not run"}`,
          tooltip,
          degraded: true,
        };
  }
  return { tone: "waiting", label: "Waiting" };
}

/**
 * The CHIP a waiting session action carries, in two or three words.
 *
 * A separate table from `REVIEWER_STATUSES` and `CHECK_STATUSES`, and the separation is the
 * point of this whole axis: those two answer "what did it decide", and an action decides
 * nothing. Every label here is a stage of one turn's lifecycle, and none of them is a
 * verdict - there is no Passed, no Failed and no "Changes requested" in this table, because
 * a chip that said any of them would claim the action judged the work.
 *
 * `capturing` is the one worth reading twice: it is the moment between "the turn finished"
 * and "the stages below can start", and calling it Complete there would put a finished mark
 * on a stage whose downstream evidence does not exist yet.
 */
const ACTION_WAIT_STATUSES: Record<SessionActionWaitReason, PipelineStatus> = {
  preparing: { tone: "waiting", label: "Preparing" },
  awaiting_send: { tone: "waiting", label: "Ready to send" },
  awaiting_pickup: { tone: "running", label: "Sent" },
  working: { tone: "running", label: "Session working" },
  // Amber-as-attention, the tone the fleet uses for a gate a human has to clear. Deliberately
  // not "failed": nobody has decided anything, the turn is simply parked on a question.
  needs_operator: { tone: "waiting", label: "Needs you" },
  awaiting_proof: { tone: "running", label: "Verifying" },
  capturing: { tone: "running", label: "Capturing evidence" },
  // Both are `awaiting_proof` with the pull request's own vocabulary, and both stay in the
  // running tone: neither is a gate a human has to clear. The split exists because the two
  // point at different work - one is "no pull request yet", the other is "the commit has not
  // reached the pull request" - and a single "Verifying" chip left an operator with no way to
  // tell a session that never ran the skill from one whose push had not landed.
  awaiting_pull_request: { tone: "running", label: "Awaiting PR" },
  awaiting_pushed_head: { tone: "running", label: "Awaiting push" },
  // The one pair here that is NOT the running tone. Everything else in this table is the
  // runtime working and needing nothing; these two are a turn that finished and put its pull
  // request somewhere else, which no amount of waiting corrects on its own. Amber-as-attention
  // is the tone the fleet already uses for that - and deliberately not "failed", because
  // nothing has judged the work and a later adoption can still resolve it.
  pull_request_wrong_repository: { tone: "waiting", label: "PR on another repo" },
  pull_request_wrong_branch: { tone: "waiting", label: "PR on another branch" },
  // The RUNNING tone, not the waiting one, and the distinction is the same one `awaiting_send`
  // draws: this action is authorized and its turn is coming. A multi-repo task's reviews share
  // one pane, so one of them holds the turn and the rest queue - which is the runtime working,
  // not a gate anybody has to clear. Amber here would put "needs you" on the majority of a
  // two-repo task's life and teach an operator to ignore the colour.
  queued_for_conversation: { tone: "running", label: "Queued" },
};

/**
 * One session action's chip.
 *
 * `wait` wins over the attempt state when there is one, because `waiting` alone is the
 * runtime saying "the observer owns this now" and says nothing about how far the turn has
 * got. A completed attempt is Complete rather than Passed - the action ran, and running is
 * all it ever claims.
 */
export function sessionActionStatus(
  raw: string | undefined,
  wait: SessionActionWaitReason | null = null,
): PipelineStatus {
  if (wait) return ACTION_WAIT_STATUSES[wait];
  switch (raw) {
    case undefined: return { tone: "waiting", label: "Not started" };
    case "queued": return { tone: "waiting", label: "Queued" };
    case "running": return { tone: "running", label: "Preparing" };
    case "retry_wait": return { tone: "waiting", label: "Retrying" };
    // Waiting with no reason attached: an attempt written by an older daemon, or one read
    // before its state landed. Honest and non-committal rather than guessed at.
    case "waiting": return { tone: "waiting", label: "Waiting" };
    case "completed": return { tone: "passed", label: "Complete" };
    case "error": return { tone: "failed", label: "Could not run" };
    case "cancelled": return { tone: "waiting", label: "Cancelled" };
    default: return { tone: "waiting", label: raw.replaceAll("_", " ") };
  }
}

/**
 * A durable action attempt's observation state, or null when this attempt is not one.
 *
 * Parsed rather than cast, for `checkOutcomeOf`'s reason: this is `output_json` written by a
 * daemon that may be older or newer than the browser reading it, and the render walks into
 * `blocked.code` and `anchor.deliveredAt`. An unreadable shape is reported as absent, which
 * every caller already draws, instead of taking the run view down.
 *
 * This reads the WAITING shape, which a block also keeps (`blockSessionActionAttempt` writes
 * `{...state, blocked}`). A COMPLETED attempt carries a different record entirely - see
 * `sessionActionProgress`, which is what every surface should call.
 */
export function sessionActionStateOf(
  attempt: Pick<WorkflowNodeAttempt, "output">,
): SessionActionAttemptState | null {
  const parsed = SessionActionAttemptStateSchema.safeParse(attempt.output);
  return parsed.success ? (parsed.data as SessionActionAttemptState) : null;
}

/**
 * How far one action attempt got, whichever of the two durable shapes it carries.
 *
 * The runtime writes `output_json` twice and differently: the observation state while the
 * action is waiting (and again, with `blocked` added, when it stops), then a record of what
 * HAPPENED when it completes. One reader for both, because every caller wants the same four
 * facts and the alternative is what shipped first: surfaces that parsed only the waiting
 * shape, so a finished action printed the bare attempt-state word "completed" and threw away
 * the anchor the store had deliberately preserved for exactly this line, and a blocked one -
 * which the runtime records as `state: "error"` - never reached the sentence explaining why.
 */
export interface SessionActionProgress {
  /** What it is waiting FOR, or null once it is no longer waiting. */
  wait: SessionActionWaitReason | null;
  /** Why it stopped, or null. */
  blocked: { code: SessionActionBlockCode; detail: string } | null;
  anchor: SessionActionDeliveryAnchor | null;
  pickedUpAt: number | null;
  settledAt: number | null;
  /**
   * What the completion adapter requires of the capture, or has already proven.
   *
   * The same field on both durable shapes, which is what lets one card explain a waiting
   * action and a finished one without asking which it is reading. `{ kind: "none" }` and null
   * are both "nothing to show" - a `session_turn` action constrains nothing, and a row written
   * by an older daemon recorded nothing.
   */
  expectation: SessionActionContinuationExpectation | null;
  /** The action ran to completion and authorized a continuation segment. */
  complete: boolean;
  /** Durable advisories that did not stop the action from advancing. */
  warnings: SessionActionWarning[];
}

export function sessionActionProgress(
  attempt: Pick<WorkflowNodeAttempt, "output">,
): SessionActionProgress | null {
  const waiting = sessionActionStateOf(attempt);
  if (waiting) {
    return {
      wait: waiting.blocked ? null : waiting.wait,
      blocked: waiting.blocked,
      anchor: waiting.anchor,
      pickedUpAt: waiting.pickedUpAt,
      settledAt: waiting.settledAt,
      expectation: waiting.expectation,
      complete: false,
      warnings: waiting.warnings ?? [],
    };
  }
  const done = SessionActionCompletedOutputSchema.safeParse(attempt.output);
  if (!done.success) return null;
  return {
    wait: null,
    blocked: null,
    anchor: done.data.anchor,
    pickedUpAt: done.data.pickedUpAt,
    settledAt: done.data.settledAt,
    expectation: done.data.expectation,
    complete: true,
    warnings: done.data.warnings,
  };
}

/**
 * The pull request an action proved, or null when this action proved no such thing.
 *
 * One narrowing helper rather than a `expectation?.kind === "pull_request"` check at each
 * surface, so the ladder, the peek and the run card cannot disagree about when there is a
 * pull request to name.
 */
export function provenPullRequest(
  state: SessionActionProgress | null,
): Extract<SessionActionContinuationExpectation, { kind: "pull_request" }> | null {
  return state?.expectation?.kind === "pull_request" ? state.expectation : null;
}

/**
 * The check outcome an attempt recorded, or null when this attempt is not a check.
 *
 * Read from `output_json` rather than re-derived from the synthetic verdict's prose: the
 * exit code and the omitted-byte count are facts the runner measured, and parsing them back
 * out of a sentence is how a display and a gate come to disagree.
 */
export function checkOutcomeOf(
  attempt: Pick<WorkflowNodeAttempt, "output">,
): WorkflowCheckOutcome | null {
  const parsed = WorkflowCheckOutcomeSchema.safeParse(attempt.output);
  return parsed.success ? parsed.data : null;
}

/** One member of one stage in the round being read, with every fact its status was decided from. */
export interface StageWalkMember {
  member: StageMember | SessionActionStageMember;
  /** What a person calls the member: its persona, command or action, or what is missing. */
  name: string;
  /** The member's graph node, or undefined when the version no longer holds it. */
  node: StageNode | undefined;
  /** The newest attempt on the member in the round being read. */
  attempt: WorkflowNodeAttempt | undefined;
  /** The earlier pass this round carries instead of re-running the member, or null. */
  carried: InheritedPass | null;
  /** The recorded check outcome, when the member is a check that has one. */
  outcome: WorkflowCheckOutcome | null;
  /** How far the action got, when the member is a session action with an attempt. */
  actionState: SessionActionProgress | null;
  /** The node's recorded status in this round, before it is folded into a chip. */
  raw: string | undefined;
  status: PipelineStatus;
}

export interface StageWalkStage {
  stage: Stage;
  index: number;
  name: string;
  members: StageWalkMember[];
  status: PipelineStatus;
}

export interface StageWalk {
  submission: WorkflowSubmission;
  pipeline: StagePipeline;
  attempts: Map<string, WorkflowNodeAttempt>;
  inherited: Map<string, InheritedPass>;
  personaNames: StagePersonaNames;
  actionNames: StageSessionActionNames;
  /** Null for an inspector-only round, which runs no stage of the graph. */
  stages: StageWalkStage[] | null;
}

/**
 * One member's status: a carried pass first, then the member kind's own chip read off the
 * round's node statuses. The one place that decision is made, for every surface that draws it.
 */
export function stageMemberStatus(
  member: StageMember | SessionActionStageMember,
  raw: string | undefined,
  carried: InheritedPass | null,
  outcome: WorkflowCheckOutcome | null,
  actionState: SessionActionProgress | null,
): PipelineStatus {
  if (carried) return carriedStatus(carried.roundLabel);
  if (member.kind === "session_action") return sessionActionStatus(raw, actionState?.wait ?? null);
  if (member.kind === "check") return checkStatus(raw, outcome?.status ?? null);
  return reviewerStatus(raw);
}

/**
 * A member's name: its node's label, else what the version no longer holds. The dashboard's
 * ladder and the Herdr app's stage overlay both read it from the walk.
 */
function memberName(
  graph: NonNullable<WorkflowRunDetail["version"]>["graph"],
  member: StageMember | SessionActionStageMember,
  node: StageNode | undefined,
  personaNames: StagePersonaNames,
  actionNames: StageSessionActionNames,
): string {
  if (node) return nodeLabel(graph, node, personaNames, actionNames);
  if (member.kind === "check") return checkLabel(member.slot);
  return member.kind === "session_action" ? "Missing session action" : "Missing persona";
}

/**
 * The latest round's stages, each member's status and each stage's fold.
 *
 * Null when there is nothing to walk: no published version, a graph that does not project into
 * stages, or a run with no submission yet.
 */
/**
 * The stages of one submission: the requested one when it still exists, else the latest. A
 * surface that shows every round walks each round's submission in turn.
 */
export function walkWorkflowStages(detail: WorkflowRunDetail, submissionId: string | null = null): StageWalk | null {
  const submission = selectedSubmission(detail, submissionId);
  const pipeline = detail.version ? projectStages(detail.version.graph) : null;
  if (!pipeline || !submission || !detail.version) return null;
  const graph = detail.version.graph;
  const attempts = latestAttemptsFor(detail, submission.id);
  const inherited = inheritedPasses(detail, submission);
  // A continuation segment has no attempt for a check an earlier segment skipped, and a skip is
  // not a pass to carry, so the nearest recorded outcome is read back from the earlier segment.
  const inheritedOutcomes = inheritedAttempts(detail, submission);
  const personaNames = graph.nodes.flatMap((node) =>
    node.kind === "persona" && "persona" in node
      ? [{ id: node.persona.sourcePersonaId, name: node.persona.name }]
      : []);
  const actionNames = graph.nodes.flatMap((node) =>
    node.kind === "session_action" && "action" in node
      ? [{ id: node.action.sourceSessionActionId, name: node.action.name }]
      : []);
  const walk = { submission, pipeline, attempts, inherited, personaNames, actionNames };
  if (submission.mode === "inspector_only") return { ...walk, stages: null };

  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const statuses = nodeStatusesForSubmission(detail, submission.id);
  const stages = pipeline.stages.map((stage, index): StageWalkStage => {
    const members = stageMembers(stage).map((member): StageWalkMember => {
      const nodeId = member.nodeId;
      const attempt = nodeId ? attempts.get(nodeId) : undefined;
      const carried = nodeId ? inherited.get(nodeId) ?? null : null;
      const earlier = nodeId && !attempt && member.kind === "check" ? inheritedOutcomes.get(nodeId) : undefined;
      const outcome = attempt ? checkOutcomeOf(attempt) : earlier ? checkOutcomeOf(earlier.attempt) : null;
      // Not gated on `waiting`: a blocked action is `state: "error"` and still has a progress.
      const actionState = member.kind === "session_action" && attempt
        ? sessionActionProgress(attempt)
        : null;
      const node = nodeId ? nodes.get(nodeId) : undefined;
      return {
        member,
        name: memberName(graph, member, node, personaNames, actionNames),
        node,
        attempt,
        carried,
        outcome,
        actionState,
        raw: nodeId ? statuses[nodeId] : undefined,
        status: stageMemberStatus(member, nodeId ? statuses[nodeId] : undefined, carried, outcome, actionState),
      };
    });
    const carriedPasses = members.flatMap((member) => (member.carried ? [member.carried] : []));
    const stageCarried = members.length > 0 && carriedPasses.length === members.length;
    return {
      stage,
      index,
      name: stageName(stage, index, personaNames, actionNames),
      members,
      status: stageCarried
        ? carriedStageStatus(carriedPasses.map((pass) => pass.roundLabel))
        : stageStatus(members.map((member) => member.status), stage.kind),
    };
  });
  return { ...walk, stages };
}

/** What a stage member is: a Persona reviewer, a check (Command) or a session action. */
export type WorkflowStageMemberKind = "reviewer" | "check" | "action";

/** One reviewer, check or session action of a stage, as one tone. */
export interface WorkflowStageProgressMember {
  name: string;
  kind: WorkflowStageMemberKind;
  tone: PipelineStatusTone;
}

/** One member of a stage, as a surface with room for a line per member lists it. */
export interface WorkflowStageStep {
  name: string;
  tone: PipelineStatusTone;
  /** The status in words: "Passed", "Running", "Carried from round 1". */
  label: string;
  /** Why it was skipped or needs more context, or null when the label says it all. */
  reason: string | null;
}

/** A run's stages as one tone each, with their members, and which of them the run is on. */
export interface WorkflowStageProgress {
  stages: Array<{ name: string; tone: PipelineStatusTone; members: WorkflowStageProgressMember[]; steps: WorkflowStageStep[] }>;
  /**
   * The stage the run is on: the first that failed or is running, else the first still waiting
   * to run, else null once every stage has resolved. A stage carried from an earlier round, or
   * one that advanced without running, is resolved, not waiting.
   */
  current: number | null;
}

/**
 * Whether a waiting stage still has a member that can run.
 *
 * A carried pass is resolved, so a stage that mixes one with a fresh pass is finished even
 * though the fold reads it as waiting. A cancelled member can no longer execute, so it is not
 * work either. A stage with no members keeps its old reading.
 */
function stageHasWorkLeft(stage: StageWalkStage): boolean {
  if (stage.members.length === 0) return true;
  return stage.members.some(({ status, raw }) =>
    !(status.tone === "passed" || status.degraded || status.skipKind === "carried_pass" || raw === "cancelled"));
}

/** A status as one tone: resolved without running (carried or degraded) reads `skipped`. */
function progressTone(status: PipelineStatus): PipelineStatusTone {
  return status.skipKind === "carried_pass" || status.degraded ? "skipped" : status.tone;
}

const MEMBER_KINDS: Record<StageWalkMember["member"]["kind"], WorkflowStageMemberKind> = {
  persona: "reviewer",
  check: "check",
  session_action: "action",
};

/**
 * The stage a walked round is on: the first that failed or is running, else, while the round can
 * still move, the first waiting stage with work left. Null once every stage has resolved. One
 * rule for every surface that marks a current stage.
 */
export function currentStageIndex(stages: StageWalkStage[], canMove: boolean): number | null {
  const active = stages.find((stage) => stage.status.tone === "failed" || stage.status.tone === "running");
  const next = canMove
    ? stages.find((stage) =>
      stage.status.tone === "waiting" && !stage.status.degraded && stage.status.skipKind !== "carried_pass"
      && stageHasWorkLeft(stage))
    : undefined;
  return (active ?? next)?.index ?? null;
}

/** The latest round's stages for a surface with room for one segment per stage. */
export function workflowStageProgress(detail: WorkflowRunDetail): WorkflowStageProgress | null {
  const stages = walkWorkflowStages(detail)?.stages;
  if (!stages) return null;
  // A run that can no longer move has no stage still to run, whatever its stages read.
  const current = currentStageIndex(stages, workflowRunIsOpen(detail.run.status));
  return {
    stages: stages.map((stage) => ({
      name: stage.name,
      tone: progressTone(stage.status),
      members: stage.members.map((member) => ({
        name: member.name,
        kind: MEMBER_KINDS[member.member.kind],
        // A cancelled attempt can no longer run, so it is `stopped`, not a `waiting` one that will.
        tone: member.raw === "cancelled" ? "stopped" : progressTone(member.status),
      })),
      steps: stage.members.map(({ name, status }) => ({
        name,
        tone: status.tone,
        label: status.label,
        reason: status.tooltip ?? null,
      })),
    })),
    current,
  };
}
