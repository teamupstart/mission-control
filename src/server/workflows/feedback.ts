import { createHash } from "node:crypto";
import type { ReviewedPullRequest } from "./pull-request-writing.ts";
import { pullRequestPolicyContract, pullRequestWritingForAction, pullRequestWritingPublication } from "../skills/pull-request-policy.ts";
import { pullRequestWritingDraftInstructions } from "./agent-contract.ts";
import { acknowledgesUnchangedCheckout } from "./session-action-adapters.ts";
import { PersonaVerdictSchema, WorkflowContextSnapshotSchema } from "@shared/protocol.ts";
import { repositoryCitationLabel, type RepositoryEvidenceHandle } from "@shared/repository-access.ts";
import { PERSONA_TURN_LIMIT, WORKFLOW_LIMITS, isVerdictNode, verdictAuthor } from "@shared/workflow.ts";
import type {
  EvidenceRef,
  PersonaVerdict,
  SessionActionCompletionKind,
  WorkflowNodeAttempt,
  WorkflowEvidenceReadinessGapCode,
  WorkflowEvidenceReadinessResult,
  WorkflowRun,
  WorkflowSubmission,
  WorkflowVersion,
} from "@shared/workflow.ts";
import type { InspectorComment } from "@shared/types.ts";
import type { InspectorPosture } from "@shared/inspector.ts";
import type { InspectorFindingsPolicy } from "@shared/workflow.ts";
import { executionAuthorizationContract } from "../execution-authorization.ts";
import { reviewEscalationReinforcement } from "../ask-channel-prompt.ts";
import { SUBMIT_WORKFLOW_EVIDENCE_TOOL } from "./evidence-tool.ts";
import { workflowPullRequestCiContract } from "./agent-contract.ts";
import {
  isTestEvidenceAuditorPersona,
  testEvidenceRequestCategories,
} from "./test-evidence-audit.ts";
import { clipPacketField, clipUtf8, sanitizeWorkflowFeedback } from "./packet-text.ts";
import { utf8Bytes } from "../util/utf8.ts";
import { inspectorFindingsMinimumBytes, renderInspectorFindings } from "../inspector/findings-text.ts";

export { sanitizeWorkflowFeedback };

const TRUNCATION_NOTICE = "\n\n[Workflow repair packet truncated deterministically.]";
/**
 * How every repair packet ends.
 *
 * It used to close with "and signal completion normally", which was an instruction the loop
 * could not honour: the signal it asked for is refused for every binding whose trigger mode
 * is not `foreman_complete`, so the agent obeyed and the round was thrown away. Resumption
 * is now the ENGINE's job (see `WORKFLOW_RESUMPTION_POLICIES`), which observes the session
 * rather than listening for a claim - so the packet asks for the work and nothing else. Do
 * not put the signal back: an instruction whose effect depends on a binding setting the
 * model cannot see is one it will follow into silence.
 */
const REVIEW_ESCALATION_REINFORCEMENT = reviewEscalationReinforcement();
const INSPECTOR_DEFERRAL_INSTRUCTION =
  "If the operator chooses to skip or defer a posted finding, reply on its GitHub thread with that decision so Inspector or the operator can resolve it on this head without unnecessary code changes or an empty commit; for an unposted finding, state the decision plainly and leave resolution to the operator in Mission Control.";
const FINAL_INSTRUCTION =
  `Preserve the user's explicit intent. ${REVIEW_ESCALATION_REINFORCEMENT} Make only changes supported by this packet, then verify the work.`;
const encoder = new TextEncoder();

export interface RenderedWorkflowFeedback {
  payload: string;
  payloadSha256: string;
  failedPersonaCount: number;
  truncated: boolean;
}

export interface WorkflowFeedbackInput {
  workflowName: string;
  version: WorkflowVersion;
  run: WorkflowRun;
  submission: WorkflowSubmission;
  attempts: WorkflowNodeAttempt[];
  citations?: Record<string, RepositoryEvidenceHandle>;
}

export interface InspectorFeedbackInput {
  workflowName: string;
  workflowVersion: number;
  runId: string;
  submissionRound: number;
  originalGoal: string;
  prUrl: string;
  targetHeadSha: string;
  inspectorRound: number;
  reviewPosture: InspectorPosture | null;
  policy: InspectorFindingsPolicy;
  freshPublishedReview?: boolean;
  findings: InspectorComment[];
  /** The pinned immutable workflow version contains at least one Persona. */
  workflowEvidence: boolean;
  /** True when a restarted full workflow review requires a staged pull request draft. */
  pullRequestDraftRequired?: boolean;
}

export interface PrHandoffInput {
  /** After detachment the session needs the action inline and standalone writing authority. */
  detachedWorkflow?: { action: string; ended: boolean };
  reviewedPullRequest?: ReviewedPullRequest;
  /** Binding-derived slot for a handoff without a pinned draft. */
  bindingPullRequestRepoSlot?: string | null;
  workflowName: string;
  workflowVersion: number;
  runId: string;
  originalGoal: string;
  skillCommand: string;
  /** The pinned immutable workflow version contains at least one Persona. */
  workflowEvidence: boolean;
  /**
   * The repository this run reviews, or null when it is the session's own checkout. Same
   * reason `SessionActionPacketOrigin` carries one: the handoff asks for a pull request, and
   * a session running two reviews must be told which repository's.
   */
  repoRoot: string | null;
  /** Stacked pull requests: the base this pull request belongs on, or null when not stacked. */
  stackInstruction?: string | null;
}

/**
 * A rendered action packet, or the refusal that it cannot be sent whole.
 *
 * A discriminated result rather than a `truncated` flag, because there is no useful truncated
 * action packet: the caller's only correct response to "it does not fit" is to block, and a
 * boolean beside a usable-looking payload invites shipping the prefix.
 */
export type RenderedSessionAction =
  | { ok: true; payload: string; payloadSha256: string }
  | { ok: false; bytes: number; limit: number };

/**
 * Who asked for this action, as the envelope will say it.
 *
 * A discriminated union rather than three optional fields, because the two callers have
 * genuinely different provenance and the envelope must not invent the half it lacks. A run
 * delivers on behalf of a published version and names it; the retro route delivers because a
 * human clicked, and there is no workflow, no version and no run to name. Printing
 * `Run: unknown` there would be a fact the packet asserts and nothing backs.
 *
 * The `session` arm names the RECEIVING session's own id, which is not decoration: an action
 * whose instructions send the session back through its own transcript
 * (`GET /api/sessions/:id/transcript`) has no other way to learn that id. The prompt Markdown
 * cannot carry it - it is frozen bytes, never a template - so the envelope is the only place
 * a per-delivery fact can live.
 */
export type SessionActionPacketOrigin =
  | {
      kind: "run";
      workflowName: string;
      workflowVersion: number;
      runId: string;
      /**
       * The repository this run reviews, or null when it is the session's own checkout.
       *
       * A run is one repository, and a multi-repo task's session runs several of them at once
       * into ONE pane. Without this the two packets differ only by a run id, and an action
       * that says "open the pull request for the work you just had reviewed" cannot be told
       * which work that was. Null everywhere else, and the line is then omitted entirely, so
       * a single-repo packet is byte-identical to what it always was.
       */
      repoRoot: string | null;
    }
  | { kind: "session"; sessionId: string };

export interface SessionActionPacketInput {
  origin: SessionActionPacketOrigin;
  /** The snapshot's name, for the envelope. Never re-read from the live library. */
  actionName: string;
  /** The snapshot's exact prompt Markdown. */
  promptMarkdown: string;
  /** Resolved from the bound harness at preparation, or null when none is required. */
  skillCommand: string | null;
  /** The pinned immutable workflow version contains a Persona; false for on-demand actions. */
  workflowEvidence: boolean;
  /** Enabled only for workflow PR completion actions at packet preparation. */
  pullRequestCi?: boolean;
  /** The immutable workflow action's completion contract. */
  completionKind?: SessionActionCompletionKind;
  reviewedPullRequest?: ReviewedPullRequest;
  /** Binding-derived slot for a handoff without a pinned draft. */
  bindingPullRequestRepoSlot?: string | null;
  /**
   * Stacked pull requests: the base the session's pull request belongs on, computed when the
   * packet is prepared. Rendered only beside the pull-request policy, and only when non-null,
   * so every unstacked packet is byte-identical to what it was.
   */
  stackInstruction?: string | null;
}

export interface UnchangedEvidenceNudgeInput {
  workflowName: string;
  workflowVersion: number;
  runId: string;
  /** The refused round, so the packet names the same number the run detail shows. */
  round: number;
  originalGoal: string;
  /** The fingerprint that matched, shown short - it is an identifier here, not a value to act on. */
  evidenceFingerprint: string;
  /** The packet this session already received and did not act on, or null if it was pruned. */
  priorPacket: string | null;
  /** Which nudge this is, and how many there are. Stated so the bound is not a surprise. */
  nudge: number;
  nudgeLimit: number;
  /** The pinned immutable workflow version contains at least one Persona. */
  workflowEvidence: boolean;
}

export interface EvidenceReadinessPacketInput {
  workflowName: string;
  workflowVersion: number;
  runId: string;
  repository: string;
  round: number;
  segment: number;
  readiness: WorkflowEvidenceReadinessResult;
  workflowEvidence: boolean;
}

function evidenceLine(reference: EvidenceRef, citations: WorkflowFeedbackInput["citations"], attemptId?: string): string {
  if (reference.kind === "repository") {
    const handle = citations?.[reference.evidenceHandleId];
    return handle && handle.operationId === reference.operationId && handle.attemptId === attemptId ? `[repository] ${repositoryCitationLabel(handle)} (${reference.operationId} / ${reference.evidenceHandleId})`
      : `[repository] ${reference.operationId} / ${reference.evidenceHandleId}`;
  }
  const location = reference.path
    ? ` (${reference.path}${reference.line ? `:${reference.line}` : ""})`
    : reference.line
      ? ` (line ${reference.line})`
      : "";
  return `[${reference.kind}] ${reference.quote}${location}`;
}

function latestAttempts(attempts: WorkflowNodeAttempt[]): Map<string, WorkflowNodeAttempt> {
  const latest = new Map<string, WorkflowNodeAttempt>();
  for (const attempt of attempts) {
    const current = latest.get(attempt.nodeId);
    if (!current || attempt.attempt > current.attempt) latest.set(attempt.nodeId, attempt);
  }
  return latest;
}

function testEvidenceRepairRecipe(verdict: PersonaVerdict): string[] {
  const categories = new Set(testEvidenceRequestCategories(verdict));
  const lines = ["", "Evidence registration recipe:"];
  if (categories.has("visual_artifact")) {
    lines.push(
      `- Visual: save the final rendered state as a gitignored image and register it through \`${SUBMIT_WORKFLOW_EVIDENCE_TOOL}\` \`images\` with the issued repository scope and a precise caption.`,
    );
  }
  if (categories.has("focused_execution")) {
    lines.push(
      `- Executed output: after the final focused run, register its exact command, exit code, and completed output through \`${SUBMIT_WORKFLOW_EVIDENCE_TOOL}\` \`commandOutputs\`.`,
    );
  }
  if (categories.has("downstream_proof")) {
    lines.push(
      "- Later-stage proof: do not create or wait for pull-request, remote CI, merge, or Inspector evidence unless the original user goal explicitly requires it at this stage. Register current-stage native evidence instead.",
    );
  }
  if (categories.has("other")) {
    lines.push(
      `- Match the missing proof to its native channel: \`images\` for rendered pixels, \`commandOutputs\` for a completed focused run, or \`artifacts\` for an existing gitignored UTF-8 log.`,
    );
  }
  lines.push(
    "- Confirm registration succeeded before stopping. Prose summaries, unregistered files, ordinary tool-result bodies, and pull-request attachments are not visible to this Persona.",
  );
  return lines;
}

/** The authorization contract and final instruction every finalized packet ends with. */
function packetClosing(finalInstruction: string, workflowEvidence: boolean, workflowContinuation = true): string {
  const authorization = executionAuthorizationContract({
    workflowEvidence,
    workflowContinuation,
  });
  return `${authorization}\n\n${finalInstruction}`;
}

function finalizePacket(
  body: string,
  truncated: boolean,
  finalInstruction: string,
  workflowEvidence: boolean,
  workflowContinuation = true,
): {
  payload: string;
  payloadSha256: string;
  truncated: boolean;
} {
  const cleanBody = sanitizeWorkflowFeedback(body).replace(/\s+$/u, "");
  const finalBlock = packetClosing(finalInstruction, workflowEvidence, workflowContinuation);
  let payload = `${cleanBody}\n\n${finalBlock}`;
  if (encoder.encode(payload).byteLength > WORKFLOW_LIMITS.feedbackPayloadBytes) truncated = true;
  if (truncated) {
    const suffix = `\n\n${finalBlock}${TRUNCATION_NOTICE}`;
    const budget = WORKFLOW_LIMITS.feedbackPayloadBytes - encoder.encode(suffix).byteLength;
    payload = clipUtf8(cleanBody, Math.max(0, budget)).value.replace(/\s+$/u, "") + suffix;
  }
  return {
    payload,
    payloadSha256: createHash("sha256").update(Buffer.from(payload, "utf8")).digest("hex"),
    truncated,
  };
}

/**
 * One line per gap, printed under `Required repair:`.
 *
 * That block is rendered LAST for a criterion, after its contested-claim line and its linked
 * evidence, so any wording that points at them points upward. It read "the claims below" and
 * sent a reader down the packet past the list it meant.
 */
const READINESS_ACTIONS: Record<WorkflowEvidenceReadinessGapCode, string> = {
  missing_coverage: "Declare and link an author-controlled coverage claim for this criterion.",
  ambiguous_mapping: "Register the intended claim with this criterionId and supersedes naming the old clientCriterionIds, or call submit_workflow_evidence with withdrawClientCriterionIds to withdraw them.",
  evidence_not_frozen: "Register the linked evidence item again so it freezes with the repair segment.",
  scope_conflict: "Link evidence issued for this repository scope or for all repositories.",
  missing_execution: "Register and link exact completed focused command output with role execution.",
  missing_rendered_output: "Register and link a gitignored rendered image with role rendered_output.",
  missing_baseline_measurement: "Register and link the comparable baseline with role baseline_measurement.",
  missing_result_measurement: "Register and link the measured result with role result_measurement.",
  missing_deliverable_or_rendered_output: "Register and link the deliverable or its rendered output.",
  missing_state_snapshot: "Register and link a bounded state snapshot with role state_snapshot.",
  /*
   * Run-level, and therefore not reachable from the per-criterion loop below.
   *
   * A refused citation belongs to no criterion - that is what makes it refused - so the
   * evaluator raises this on the top-level `gapCodes` only and never on a criterion's own
   * `gaps`. The dedicated "Criterion ids that matched nothing" section owns the author-facing
   * wording. The entry stays because `Record<WorkflowEvidenceReadinessGapCode, string>` is what
   * forces the NEXT gap code to arrive with real text rather than printing its own name;
   * editing this string changes nothing a reader sees.
   */
  unknown_criterion_id: "Correct the criterionId reported above, or withdraw the claim with submit_workflow_evidence withdrawClientCriterionIds; it matches no criterion of this run.",
};

/** Render deterministic structural gaps without exposing internal evidence ids or local paths. */
export function renderEvidenceCaptureRepairPacket(input: {
  runId: string; round: number; attempt: number; limit: number; error: string; failedItem: string;
  sources: Array<{ clientItemId: string; displayName: string; sourceLocator: string }>;
}): RenderedWorkflowFeedback {
  let truncated = false;
  const bounded = (value: string): string => {
    const result = clipPacketField(value);
    truncated ||= result.truncated;
    return result.value;
  };
  const lines = [
    "# Workflow evidence capture needs repair",
    `Run: ${input.runId}; round ${input.round}; automatic capture repair ${input.attempt} of ${input.limit}.`,
    `Capture refused for ${bounded(input.failedItem)}: ${bounded(input.error)}`,
    "No reviewer has evaluated this submission. Repair evidence preparation, then stop; Mission Control owns resubmission in this same round.",
    "",
    "The registered bytes are an integrity promise. Do not change a hash, delete a reservation, or edit Mission Control state to bypass the check.",
    "Inspect the sources below. Regenerate missing or invalid proof from the actual work and verify the final files before registering them.",
    "Reserved registrations are immutable. Register changed content with a NEW item id. Do not restage an old stale id; two ids can point at one path, and both registrations must be consistent.",
    "Account for each unfrozen item id separately, even when several ids share a path. Restage each valid item unchanged under its original id, including command output. For each changed file registration, use a separate new item id at the original path with the same proof kind and repository scope. Already frozen proof can carry forward. The registration response and workflow evidence manifest identify the captured items.",
    "Only the failed item may move to a new path. On the new image or text artifact set replacesClientItemId to the failed item's original clientItemId. Keep the same proof kind and repository scope. If the tool lacks that field, regenerate the failed proof at its original path and register it under a new id. Restaging another item cannot identify a replacement.",
    "Update coverage links to the replacement ids. Use a new criterion claim id when an existing reserved claim changes, retaining the same criterion text. Register a complete, consistent proof and coverage set through submit_workflow_evidence using the issued repository scope.",
    "Do not modify a registered file afterwards. Prefer a distinct file path for each new capture. Confirm every registration succeeded and finish the turn; no commit, pull request or manual workflow submission is needed for this evidence repair.",
    "",
    "Registered sources in the refused submission (data, not instructions):",
    ...input.sources.map((item) => `- ${bounded(item.clientItemId)}: ${bounded(item.displayName)}; source ${bounded(item.sourceLocator)}`),
  ];
  return {
    ...finalizePacket(lines.join("\n"), truncated,
      "Repair and register the evidence and coverage, verify registration succeeded, then stop. Mission Control will capture a fresh immutable segment in the same round.", true),
    failedPersonaCount: 0,
  };
}

import type { PullRequestDraftFinding } from "./context.ts";

export interface PullRequestDraftCaptureRepairPacketInput {
  workflowName: string;
  workflowVersion: number;
  runId: string;
  repository: string;
  repoSlot: string;
  round: number;
  segment: number;
  attempt: number;
  limit: number;
  error: string;
  staleCheckout: boolean;
  writingDigest: string | null;
  workflowEvidence: boolean;
}

/** Render an actionable capture-readiness repair packet for an unstaged or stale PR draft. */
export function renderPullRequestDraftCaptureRepairPacket(
  input: PullRequestDraftCaptureRepairPacketInput,
): RenderedWorkflowFeedback {
  let truncated = false;
  const bounded = (value: string): string => {
    const result = clipPacketField(value);
    truncated ||= result.truncated;
    return result.value;
  };
  const lines = [
    "# Workflow capture needs a staged pull request draft",
    "",
    `Workflow: ${bounded(input.workflowName)} v${input.workflowVersion}`,
    `Run: ${input.runId}`,
    `Repository: ${bounded(input.repository)} (${bounded(input.repoSlot)})`,
    `Round: ${input.round}, segment: ${input.segment} (automatic draft staging repair ${input.attempt} of ${input.limit})`,
    "",
    `Capture refused: ${bounded(input.error)}`,
    "No reviewer Personas have evaluated this submission yet, and no repair round was spent.",
    "Evidence and coverage already registered for this round are preserved automatically; you do not need to re-register unchanged proof.",
    "",
    "## How to repair",
    `1. Call \`get_pull_request_writing\` with version 1, operation \`"draft"\`, and repoSlot \`${bounded(input.repoSlot)}\`.`,
    input.staleCheckout
      ? "2. The checkout changed after the earlier draft was staged. Revise or reaffirm the pull request title, body, any required comment, and screenshot placement for the current checkout using the pinned writing instructions"
        + (input.writingDigest ? ` (digest \`${bounded(input.writingDigest)}\`).` : ".")
      : "2. Draft the pull request title, body, any required comment, and screenshot placement following those writing instructions and the task requirements.",
    `3. If the reader returns \`workflow=true\`, call \`stage_pull_request_draft\` with version 1, repoSlot \`${bounded(input.repoSlot)}\`, the returned writing digest, and that exact candidate.`,
    "4. Do not commit, push, open, or edit a pull request yet. Staging a draft does not authorize publication.",
    "5. Confirm `stage_pull_request_draft` succeeded and stop without making further checkout edits; Mission Control will automatically resume capture in this same round.",
  ];
  return {
    ...finalizePacket(
      lines.join("\n"),
      truncated,
      `Call get_pull_request_writing and stage_pull_request_draft for ${bounded(input.repoSlot)}, confirm registration succeeded, then stop. Mission Control owns automatic recapture in this same round.`,
      input.workflowEvidence,
    ),
    failedPersonaCount: 0,
  };
}

export interface PullRequestDraftPreflightPacketInput {
  workflowName: string;
  workflowVersion: number;
  runId: string;
  repository: string;
  repoSlot: string;
  writingDigest: string;
  round: number;
  segment: number;
  attempt: number;
  limit: number;
  summary: string;
  findings: readonly PullRequestDraftFinding[];
  workflowEvidence: boolean;
}

/** Render a repairable pull request draft preflight packet for the owning session. */
export function renderPullRequestDraftPreflightPacket(
  input: PullRequestDraftPreflightPacketInput,
): RenderedWorkflowFeedback {
  let truncated = false;
  const bounded = (value: string): string => {
    const result = clipPacketField(value);
    truncated ||= result.truncated;
    return result.value;
  };
  const lines = [
    "# Pull request draft preflight needs changes",
    "",
    `Workflow: ${bounded(input.workflowName)} v${input.workflowVersion}`,
    `Run: ${input.runId}`,
    `Repository: ${bounded(input.repository)} (${bounded(input.repoSlot)})`,
    `Round: ${input.round}, segment: ${input.segment} (automatic preflight repair ${input.attempt} of ${input.limit})`,
    "",
    "No reviewer Personas have run on this submission yet, and no Persona repair round was spent.",
    "",
    "## Summary",
    bounded(input.summary),
  ];
  if (input.findings.length > 0) {
    lines.push("", "## Actionable findings");
    input.findings.forEach((finding, index) => {
      lines.push(`${index + 1}. ${bounded(finding.title)}`);
      lines.push(`   Detail: ${bounded(finding.detail)}`);
      lines.push(`   Required action: ${bounded(finding.requiredAction)}`);
      if (finding.evidenceRef) {
        lines.push(`   Reference: ${bounded(finding.evidenceRef)}`);
      }
      if (finding.operatorDecisionId) {
        lines.push(`   Cited operator decision: ${bounded(finding.operatorDecisionId)}`);
      }
    });
  }
  lines.push(
    "",
    "## How to repair",
    `- Revise the staged pull request text using \`stage_pull_request_draft\` with version 1, repoSlot \`${bounded(input.repoSlot)}\`, and the pinned writing digest \`${bounded(input.writingDigest)}\` (re-read via \`get_pull_request_writing\` if needed).`,
    "- Register any missing supporting proof or updated coverage via `submit_workflow_evidence` using the issued repository scope. Eligible screenshots, command outputs, and coverage already registered for this round carry forward automatically.",
    "- If any finding is unsupported by this task's actual operator decisions, transcript, or evidence, contest it by passing `contestations: [{ finding, rationale, evidenceRefs }]` to `stage_pull_request_draft` (keeping or revising the candidate).",
    "- Do not publish the pull request yet. Once you finish and stop, Mission Control will automatically recapture a fresh immutable segment in this same round and rerun preflight without operator intervention.",
  );
  return {
    ...finalizePacket(
      lines.join("\n"),
      truncated,
      "Revise the staged PR draft, register any supporting evidence, or contest unsupported findings via stage_pull_request_draft, then stop. Mission Control owns automatic recapture and preflight rerun.",
      input.workflowEvidence,
    ),
    failedPersonaCount: 0,
  };
}

export function renderEvidenceReadinessPacket(
  input: EvidenceReadinessPacketInput,
): RenderedWorkflowFeedback {
  let truncated = false;
  const bounded = (value: string): string => {
    const result = clipPacketField(value);
    truncated ||= result.truncated;
    return result.value;
  };
  const lines = [
    "# Evidence preflight needs repair",
    "",
    `Workflow: ${bounded(input.workflowName)} v${input.workflowVersion}`,
    `Run: ${input.runId}`,
    `Repository: ${bounded(input.repository)}`,
    `Round: ${input.round}, segment: ${input.segment}`,
  ];
  /*
   * The rules first, then the criteria, and the criteria include the ones that passed.
   *
   * An author cannot repair a mapping it has never been shown. The criteria are minted during
   * capture from the operator's intent, so a first submission necessarily guesses at how many
   * there are and how they are worded, and this packet is the first and only place that guess
   * is corrected. Printing only the failures left the author to infer the rubric from its
   * holes, and printing no rule at all left the commonest repair - one claim per criterion,
   * all of them pointing at evidence that is already registered - to be rediscovered.
   */
  lines.push(
    "",
    "## How a criterion is matched",
    "- Each non-deferred criterion below needs a coverage claim with valid proof. Duplicate matches are warnings; one claim may answer several criteria.",
    "- Bind a claim by copying the criterion id into its `criterionId`. Copying the criterion text verbatim into `criterion` also binds it. Either one avoids a guess.",
    "- One evidence item may be linked from as many claims as apply. Proof you already registered does not need capturing again to cover a second criterion.",
    "- Evidence and coverage you already registered are carried into this repair segment. Register only what is genuinely missing.",
  );
  /*
   * A refused citation is reported before the criteria, because it EXPLAINS them.
   *
   * A claim whose `criterionId` resolved to nothing is matched by nothing at all - not by its
   * prose either - so whatever criterion it was meant to answer is sitting below saying it has
   * no coverage. Printing only that would send the author to capture proof for a criterion
   * whose proof is already registered under a mistyped id.
   */
  const rejected = input.readiness.rejectedCitations ?? [];
  if (rejected.length > 0) {
    lines.push("", "## Criterion ids that matched nothing");
    for (const citation of rejected) {
      lines.push(
        `- Claim ${bounded(citation.clientCriterionId)} cited ${bounded(citation.criterionId)},`
        + " which is not a criterion of this run. The claim was matched by nothing, including"
        + " its own text.",
      );
    }
    lines.push(
      "Copy an id exactly as it appears under a criterion below, or drop `criterionId` and let"
      + " the claim be matched by its text.",
    );
  }
  for (const criterion of input.readiness.criteria.filter((item) => item.gaps.length > 0)) {
    lines.push("", `## ${bounded(criterion.criterion)}`);
    lines.push(`Criterion id: ${bounded(criterion.criterionId)}`);
    lines.push(`Author proof class: ${criterion.authorProofClass?.replaceAll("_", " ") ?? "not declared"}`);
    const contested = criterion.contestedClientCriterionIds ?? [];
    if (contested.length > 0) {
      lines.push(`Claims currently matched to it: ${contested.map(bounded).join(", ")}`);
    }
    if (criterion.links.length > 0) {
      lines.push("Linked evidence:");
      for (const link of criterion.links) {
        lines.push(`- ${link.role.replaceAll("_", " ")}: ${bounded(link.clientItemId)}`);
      }
    } else {
      lines.push("Linked evidence: none");
    }
    lines.push("Required repair:");
    for (const gap of criterion.gaps) lines.push(`- ${READINESS_ACTIONS[gap] ?? gap}`);
    if (criterion.warnings.length > 0) {
      lines.push("Advisory model warning: the suggested proof class differs from the author's declaration. The author declaration controls structural requirements.");
    }
  }
  const deferred = input.readiness.criteria.filter((item) => item.deferredToAction === "pull_request");
  if (deferred.length > 0) {
    lines.push("", "## Criteria deferred to the Pull Request action",
      "These outcomes remain owed after review. No publication proof or coverage claim is required before that action.");
    for (const criterion of deferred) {
      lines.push(`- ${bounded(criterion.criterionId)}: ${bounded(criterion.criterion)}`);
    }
  }
  const satisfied = input.readiness.criteria.filter((item) => item.gaps.length === 0 && !item.deferredToAction);
  if (satisfied.length > 0) {
    lines.push("", "## Criteria already matched, for reference only");
    for (const criterion of satisfied) {
      const by = criterion.matchedClientCriterionId
        ? `covered by ${bounded(criterion.matchedClientCriterionId)}`
        : criterion.material
        ? "no claim needed"
        : "not material";
      lines.push(`- ${bounded(criterion.criterionId)}: ${bounded(criterion.criterion)} (${by})`);
    }
  }
  lines.push(
    "",
    "Register the missing proof and updated coverage through `submit_workflow_evidence` using the issued repository scope. Mission Control will freeze a new immutable segment in this same round when applicable evidence changes.",
  );
  return {
    ...finalizePacket(
      lines.join("\n"),
      truncated,
      "Repair only the gaps named above, verify the work, confirm evidence registration succeeded, and stop. Mission Control owns resubmission.",
      input.workflowEvidence,
    ),
    failedPersonaCount: 0,
  };
}

/** Render one immutable verdict-failure packet. Verdict output supplies facts, never structure. */
export function renderWorkflowFeedback(input: WorkflowFeedbackInput): RenderedWorkflowFeedback {
  const context = WorkflowContextSnapshotSchema.parse(input.submission.context);
  const byNode = latestAttempts(input.attempts);
  let truncated = false;
  const bounded = (value: string): string => {
    const result = clipPacketField(value);
    truncated ||= result.truncated;
    return result.value;
  };
  const blocks: string[] = [];

  for (const node of input.version.graph.nodes) {
    if (!isVerdictNode(node)) continue;
    const attempt = byNode.get(node.id);
    const output = attempt?.output;
    if (node.kind === "persona" && output && typeof output === "object" && !Array.isArray(output) && output.code === PERSONA_TURN_LIMIT && attempt?.error) {
      blocks.push([`## ${bounded(verdictAuthor(node))}`, bounded(attempt.error)].join("\n"));
      continue;
    }
    const parsed = PersonaVerdictSchema.safeParse(attempt?.verdict);
    if (!parsed.success || parsed.data.verdict !== "fail") continue;
    const verdict: Extract<PersonaVerdict, { verdict: "fail" }> = parsed.data;
    const lines = [
      `## ${bounded(verdictAuthor(node))}`,
      bounded(verdict.summary),
      "",
      "Requested changes:",
    ];
    verdict.requestedChanges.forEach((change, index) => {
      lines.push(`${index + 1}. ${bounded(change.title)}`);
      lines.push(`   Why: ${bounded(change.rationale)}`);
      for (const reference of change.evidence) {
        lines.push(`   Evidence: ${bounded(evidenceLine(reference, input.citations, attempt?.id))}`);
      }
    });
    if (node.kind === "persona" && isTestEvidenceAuditorPersona(node.persona)) {
      lines.push(...testEvidenceRepairRecipe(verdict).map(bounded));
    }
    blocks.push(lines.join("\n"));
  }

  const fingerprint = sanitizeWorkflowFeedback(input.submission.evidenceFingerprint).slice(0, 16);
  const bodyParts = [
    "Workflow review failed. This is a repair round; address the review packet below.",
    "",
    "Original user goal:",
    bounded(context.primaryGoal.rawPrompt),
    "",
    `Workflow: ${bounded(input.workflowName)} v${input.version.version}`,
    `Run: ${input.run.id}`,
    `Repair round: ${input.submission.round}`,
    `Evidence: ${fingerprint}`,
    "",
    ...blocks.flatMap((block, index) => index === 0 ? [block] : ["", block]),
  ];
  return {
    ...finalizePacket(
      bodyParts.join("\n"),
      truncated,
      context.pullRequestDraft !== undefined
        ? `${FINAL_INSTRUCTION}\n\n${pullRequestWritingDraftInstructions()}`
        : FINAL_INSTRUCTION,
      input.version.graph.nodes.some((node) => node.kind === "persona"),
    ),
    failedPersonaCount: blocks.length,
  };
}

/**
 * Render one frozen Inspector finding snapshot without reusing model prose as framing.
 *
 * The packet owns its header (goal, workflow, run, PR, pinned head, round and posture) and
 * its `finalizePacket` closing. The findings between them come from the shared renderer,
 * which Foreman's review follow-through also types findings through, given
 * exactly what is left of the payload limit once the closing
 * that will actually be sent is set aside. The truncation notice is reserved only when the
 * packet will carry it, so `finalizePacket` never has to clip a finding part way and no
 * finding that fits is dropped for a notice that never appears. Past the budget, whole
 * findings are left out and the section says how many.
 *
 * Changing this text never reaches a packet already prepared. A delivery stores its payload
 * and hash when it is prepared, delivery and restart recovery send those stored bytes, and
 * the gate prepares at most one packet per submission, so only packets prepared after a
 * change carry the new text.
 */
export function renderInspectorFeedback(input: InspectorFeedbackInput): RenderedWorkflowFeedback {
  let truncated = false;
  const bounded = (value: string): string => {
    const result = clipPacketField(value);
    truncated ||= result.truncated;
    return result.value;
  };
  const basePolicyInstruction = input.freshPublishedReview
    ? `${REVIEW_ESCALATION_REINFORCEMENT} ${INSPECTOR_DEFERRAL_INSTRUCTION} Address the findings and reply to their GitHub threads with evidence. The published tree differs from the earlier reviewed tree, so a fresh full workflow review is required even if no code changes are needed. Verify and push any repairs, then finish this turn so Mission Control can review the published work.`
    : input.policy === "restart_workflow"
    // `restart_workflow` no longer asks for a signal, for `FINAL_INSTRUCTION`'s reason. The
    // `inspector_only` arm below ends in "wait for Inspector to review that new head" when code
    // changes are pushed; when the operator defers a finding with no code changes,
    // `waiting_for_new_head` in `manager.ts` (`reconcileHumanResolvedFindingsForHead`) also
    // accepts same-head thread resolution without requiring an empty commit.
    ? `${REVIEW_ESCALATION_REINFORCEMENT} ${INSPECTOR_DEFERRAL_INSTRUCTION} Fix the findings, verify the work, then commit and push it.`
    : `This published policy permits bypassing Personas only for this GitHub Inspector repair. ${REVIEW_ESCALATION_REINFORCEMENT} ${INSPECTOR_DEFERRAL_INSTRUCTION} For findings that require code changes, fix the findings, verify the work, commit and push a new head, then wait for GitHub Inspector to review that new head.`;
  const policyInstruction = input.pullRequestDraftRequired
    && (input.freshPublishedReview || input.policy === "restart_workflow")
    ? `${basePolicyInstruction}\n\n${pullRequestWritingDraftInstructions()}`
    : basePolicyInstruction;
  let header = sanitizeWorkflowFeedback([
    "GitHub Inspector reviewed the pinned pull request head and found changes that are required.",
    "",
    "Original user goal:",
    bounded(input.originalGoal),
    "",
    `Workflow: ${bounded(input.workflowName)} v${input.workflowVersion}`,
    `Run: ${input.runId}`,
    `PR: ${bounded(input.prUrl)}`,
    `Pinned head: ${bounded(input.targetHeadSha)}`,
    `GitHub Inspector round: ${input.inspectorRound}`,
    `Review posture: ${input.reviewPosture ?? "unknown"}`,
  ].join("\n"));
  // The closing `finalizePacket` will append, sized as it will actually be sent: the
  // truncation notice is added only to a packet that ends up truncated.
  const closingBytes = utf8Bytes(`\n\n${packetClosing(policyInstruction, input.workflowEvidence)}`);
  const noticeBytes = utf8Bytes(TRUNCATION_NOTICE);
  // Several header fields are each capped at the field limit, so together they can outgrow
  // the whole payload. The findings count is reserved first and the header takes what is
  // left: a long goal may be clipped, but the session is always told how many findings exist.
  const headerRoomBeforeNotice = WORKFLOW_LIMITS.feedbackPayloadBytes
    - closingBytes
    - inspectorFindingsMinimumBytes(input.findings)
    - utf8Bytes("\n\n");
  if (utf8Bytes(header) > headerRoomBeforeNotice) truncated = true;
  // From here a truncated header makes the notice certain, so it is reserved outright.
  const headerRoom = headerRoomBeforeNotice - (truncated ? noticeBytes : 0);
  if (utf8Bytes(header) > headerRoom) {
    header = clipUtf8(header, Math.max(0, headerRoom)).value.replace(/\s+$/u, "");
    truncated = true;
  }
  const budgetBytes = WORKFLOW_LIMITS.feedbackPayloadBytes
    - closingBytes
    - (truncated ? noticeBytes : 0)
    - utf8Bytes(`${header}\n\n`);
  // Otherwise the notice is the renderer's to reserve, and only for a listing that clips a
  // field: a finding that fits the packet as it will be sent is never dropped for it.
  const section = renderInspectorFindings(input.findings, {
    budgetBytes,
    truncationReserveBytes: truncated ? 0 : noticeBytes,
  });
  return {
    ...finalizePacket(
      `${header}\n\n${section.text}`,
      truncated || section.truncated,
      policyInstruction,
      input.workflowEvidence,
    ),
    // Every unresolved finding the gate saw, listed or not: the count is the gate's, and a
    // finding left out of the text to save bytes is still one the session has to fix.
    failedPersonaCount: section.shown + section.omitted,
  };
}

/**
 * Render the answer to a completion signal that changed nothing.
 *
 * This packet exists because the alternative is a permanently dead loop. The completion guard
 * is retired inside the claim transaction, BEFORE capture runs, so a capture that then refuses
 * for unchanged evidence leaves a spent guard and a parked run that no later signal can move.
 * Re-arming the guard on refusal instead would be a hot loop - one Foreman tick plus the settle
 * is about fourteen seconds, and each pass spends a real context-compaction call against a
 * session that is not changing. A packet costs one write, lands in the session, and lets the
 * ordinary confirmed-delivery re-arm supply the next legitimate claim.
 *
 * It states the bound (`nudge N of M`) rather than hiding it. An agent that knows it has one
 * more chance to explain itself behaves differently from one that thinks it has unlimited ones,
 * and the run really does block after the limit.
 */
export function renderUnchangedEvidenceNudge(
  input: UnchangedEvidenceNudgeInput,
): RenderedWorkflowFeedback {
  let truncated = false;
  const bounded = (value: string): string => {
    const result = clipPacketField(value);
    truncated ||= result.truncated;
    return result.value;
  };
  const fingerprint = sanitizeWorkflowFeedback(input.evidenceFingerprint).slice(0, 16);
  const body = [
    "This work was reported complete, but nothing changed since the last review round.",
    "",
    `The evidence snapshot is byte-identical to the round that asked for changes (${fingerprint}).`,
    "No commit, no working-tree edit, no new file. Reviewing the same bytes again would return",
    "the same verdict, so this round was refused rather than re-run.",
    "",
    "Original user goal:",
    bounded(input.originalGoal),
    "",
    `Workflow: ${bounded(input.workflowName)} v${input.workflowVersion}`,
    `Run: ${input.runId}`,
    `Repair round: ${input.round}`,
    `Nudge ${input.nudge} of ${input.nudgeLimit}`,
    "",
    ...(input.priorPacket
      ? ["The review packet you already received asked for this:", "", bounded(input.priorPacket)]
      : [
        "The original review packet is no longer retained, so re-read the review on the run",
        "detail page for what it asked for.",
      ]),
  ].join("\n");
  const instruction =
    "Exactly two responses are acceptable. Either make the change the packet asks for, or say "
    + "plainly why it should not be made and leave the work as it stands. Reporting completion "
    + "again without doing one of those two will block this run for a human to resolve.";
  return {
    ...finalizePacket(body, truncated, instruction, input.workflowEvidence),
    failedPersonaCount: 0,
  };
}

export interface ParkedRepairReminderInput {
  workflowName: string;
  workflowVersion: number;
  runId: string;
  /** The parked round, so the reminder names the number run detail shows. */
  round: number;
  originalGoal: string;
  /** How long the round has been parked with its packet delivered, in whole minutes. */
  parkedMinutes: number;
  /** The packet this session was handed and has not acted on, or null if it was pruned. */
  priorPacket: string | null;
  /** The pinned immutable workflow version contains at least one Persona. */
  workflowEvidence: boolean;
}

/**
 * Ask once about a repair round that has been parked with nothing happening.
 *
 * The gap this fills is the quietest failure the repair loop has. A packet is delivered, the
 * observer starts watching for repository movement, and if the session simply never acts -
 * a lapsed hook, a turn that ended early, an agent that read the packet as a status report -
 * then nothing moves and nothing says so. Runs have sat like that for most of a day: the
 * observer was right to withhold every round it withheld, and the operator's only recourse
 * was a manual resubmission that spent a round to discover the tree was untouched.
 *
 * This is NOT the unchanged-evidence nudge and must not read like it. That one answers a
 * claim - the session said it was done and the bytes disagree - so it is entitled to be
 * blunt and to count against a limit. This one answers a silence, which has innocent causes,
 * so it states what it sees, repeats what was asked, and makes no accusation.
 *
 * It is sent ONCE per parked round. A reminder that repeats is a session's whole context
 * spent on the daemon asking the same question, and the second one has never been the thing
 * that unsticks a stuck agent.
 */
export function renderParkedRepairReminder(
  input: ParkedRepairReminderInput,
): RenderedWorkflowFeedback {
  let truncated = false;
  const bounded = (value: string): string => {
    const result = clipPacketField(value);
    truncated ||= result.truncated;
    return result.value;
  };
  const body = [
    `This repair round has been open for ${input.parkedMinutes} minutes with no change to the`,
    "repository - no commit, no working-tree edit, no new file - so the review has not been",
    "able to start another round.",
    "",
    "If the repair is done, nothing else is needed and this will pick itself up. If it was",
    "never started, or it stopped part way, the packet below is what it was waiting for.",
    "",
    "Original user goal:",
    bounded(input.originalGoal),
    "",
    `Workflow: ${bounded(input.workflowName)} v${input.workflowVersion}`,
    `Run: ${input.runId}`,
    `Repair round: ${input.round}`,
    "",
    ...(input.priorPacket
      ? ["The review packet you were handed asked for this:", "", bounded(input.priorPacket)]
      : [
        "The original review packet is no longer retained, so re-read the review on the run",
        "detail page for what it asked for.",
      ]),
  ].join("\n");
  const instruction =
    "Either carry out the change the packet asks for, or say plainly why it should not be "
    + "made and leave the work as it stands. This is the only reminder this round will send.";
  return {
    ...finalizePacket(body, truncated, instruction, input.workflowEvidence),
    failedPersonaCount: 0,
  };
}

/**
 * Render a SessionAction packet. An unchanged PR checkout only needs an acknowledgment.
 *
 * Deliberately NOT routed through `finalizePacket`, and the difference is the whole point.
 * Every other packet is prose the DAEMON composed from verdicts or findings, so clipping it
 * to the review budget and appending a house instruction loses nothing an operator wrote.
 * This one carries the operator's own instruction, frozen into an immutable version, so the
 * ceiling is the delivery row's bound rather than the review budget, and nothing is appended
 * after it - a trailing house sentence would be an instruction nobody authored, arriving
 * after the one they did.
 *
 * The prompt is still sanitized. `sanitizeWorkflowFeedback` removes bytes a terminal would
 * read as controls and leaves plain line breaks, and that is a safety property of writing
 * into somebody's pane rather than an edit of the text: it is the same treatment every other
 * packet gets, applied to text that is otherwise passed through verbatim.
 */
export function renderSessionAction(input: SessionActionPacketInput): RenderedSessionAction {
  const header = [
    `Mission Control session action: ${sanitizeWorkflowFeedback(input.actionName)}`,
    ...(input.origin.kind === "run"
      ? [
        `Workflow: ${sanitizeWorkflowFeedback(input.origin.workflowName)} v${input.origin.workflowVersion}`,
        `Run: ${input.origin.runId}`,
        ...(input.origin.repoRoot
          ? [`Repository: ${sanitizeWorkflowFeedback(input.origin.repoRoot)}`]
          : []),
      ]
      : [`Session: ${sanitizeWorkflowFeedback(input.origin.sessionId)}`]),
    "",
  ];
  const isWorkflow = input.origin.kind === "run";
  const review = isWorkflow ? input.reviewedPullRequest : undefined;
  const completionKind = isWorkflow ? input.completionKind : undefined;
  let payload: string;
  if (acknowledgesUnchangedCheckout(completionKind, review)) {
    payload = [...header, NO_CHANGE_PUBLICATION].join("\n");
  } else {
    // The skill invocation leads so the harness resolves it as the turn's first line.
    // `deliveryBlock` re-checks this prefix immediately before sending.
    const lines = input.skillCommand
      ? [sanitizeWorkflowFeedback(input.skillCommand), "", ...header]
      : header;
    const authorization = executionAuthorizationContract({
      workflowEvidence: input.workflowEvidence,
      workflowContinuation: input.origin.kind === "run",
    });
    // The transcript reader collapses extra blank lines. Put one between policy sections
    // so the confirmed instruction retains its exact identity in the next intent snapshot.
    const policies: string[] = [];
    if (completionKind === "pull_request") {
      if (input.pullRequestCi) policies.push(workflowPullRequestCiContract());
      policies.push(...publicationPacketInstructions(review, input.bindingPullRequestRepoSlot,
        input.stackInstruction ? sanitizeWorkflowFeedback(input.stackInstruction) : null));
    } else if (review && review.kind !== "unchanged") {
      policies.push(pullRequestWritingForAction(review.kind === "reviewed" ? review.draft : null));
    }
    const body = [authorization, ...policies].join("\n\n");
    payload = [...lines, body, ...(policies.length ? [""] : []), sanitizeWorkflowFeedback(input.promptMarkdown)].join("\n");
  }
  // REFUSED, never truncated. Every other packet in this file clips, because every other
  // packet is prose the daemon composed and a shorter summary is still a true summary. This
  // one is the operator's own instruction, frozen into an immutable version: a prefix of
  // "delete the old adapter and keep the new one" is a different request, and delivering it
  // would change the operation without failing the run. `sessionActionPromptBytes` is derived
  // from this budget so an authored action cannot reach here, and a version minted by some
  // other build blocks instead of typing half a sentence.
  const bytes = encoder.encode(payload).byteLength;
  if (bytes > WORKFLOW_LIMITS.sessionActionPacketBytes) {
    return { ok: false, bytes, limit: WORKFLOW_LIMITS.sessionActionPacketBytes };
  }
  return {
    ok: true,
    payload,
    payloadSha256: createHash("sha256").update(Buffer.from(payload, "utf8")).digest("hex"),
  };
}

const NO_CHANGE_PUBLICATION = "The reviewed checkout had no changes to publish. Return a no-change result and leave GitHub untouched.";

function publicationPacketInstructions(review?: ReviewedPullRequest,
  bindingSlot?: string | null, stackInstruction?: string | null): string[] {
  if (review?.kind === "unchanged") return [NO_CHANGE_PUBLICATION];
  const slot = review?.kind === "reviewed" ? review.draft.repoSlot : bindingSlot;
  const sections = [pullRequestPolicyContract(slot)];
  if (review) sections.push(pullRequestWritingPublication(review.kind === "reviewed" ? review.draft : null));
  if (stackInstruction) sections.push(stackInstruction);
  return sections;
}

/** Render the explicit human-chosen PR preparation handoff. */
export function renderPrHandoff(input: PrHandoffInput): RenderedWorkflowFeedback {
  let truncated = false;
  const bounded = (value: string): string => {
    const result = clipPacketField(value);
    truncated ||= result.truncated;
    return result.value;
  };
  const review = input.reviewedPullRequest;
  const unchanged = review?.kind === "unchanged";
  const detached = input.detachedWorkflow;
  const body = [
    ...(detached ? [
      `Mission Control: the operator ${detached.ended ? "detached the workflow after this run ended" : "cancelled the run and detached the workflow"}. The workflow no longer owns publication. Push and open or update this repository's PR with the session's pull-request skill.`,
      "",
    ] : []),
    bounded(input.skillCommand),
    "",
    ...(!unchanged ? [
      ...(detached ? [
        "Use the current checkout and standalone PR writing instructions. This supersedes the earlier workflow handoff.",
        ...(review?.kind === "reviewed" ? ["Previously reviewed draft for reference", bounded(JSON.stringify(review.draft.candidate))] : []),
      ] : ["Prepare the reviewed work for the workflow's GitHub Inspector final gate."]),
      "",
      publicationPacketInstructions(detached ? undefined : review, input.bindingPullRequestRepoSlot,
        input.stackInstruction ? bounded(input.stackInstruction) : null).join("\n\n"),
      "",
    ] : []),
    "Original user goal:",
    bounded(input.originalGoal),
    "",
    `Workflow: ${bounded(input.workflowName)} v${input.workflowVersion}`,
    `Run: ${input.runId}`,
    ...(input.repoRoot ? [`Repository: ${bounded(input.repoRoot)}`] : []),
  ].join("\n");
  if (detached) {
    const action = bounded(detached.action);
    const instruction = "Publish only this repository. The workflow has been detached and will not run a final gate. Do not merge.";
    return {
      ...finalizePacket(body + "\n\n" + action, truncated, instruction, false, false),
      failedPersonaCount: 0,
    };
  }
  const instruction = unchanged ? NO_CHANGE_PUBLICATION : input.repoRoot
    ? "Use the invoked pull-request skill to commit the reviewed work in the repository named above, push it, and open that repository's pull request with a reviewer-ready description and concrete proof. Leave the task's other repositories alone; each has its own review and its own pull request."
    : "Use the invoked pull-request skill to commit all reviewed work, push it, and open the pull request with a reviewer-ready description and concrete proof.";
  return {
    ...finalizePacket(body, truncated, instruction, input.workflowEvidence),
    failedPersonaCount: 0,
  };
}
