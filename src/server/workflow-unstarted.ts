// The daemon's half of the unstarted-workflow safety net: it reads the live inputs the shared
// classifier needs, projects one row per bound session whose Foreman Complete workflow has not
// started after finished work, and owns the submit that starts it.
//
// The Foreman worker never calls this module: it is the daemon's, and the only writer of the
// record and the completion decision it settles. See
// docs/plans/foreman-unstarted-workflow-safety-net/plan.md, sections 5.2 to 5.4.

import { hasOperatorHandoffHold } from "@shared/goal.ts";
import type { WorkflowUnstartedFacts } from "@shared/stall.ts";
import type { PromptedCompletionOutcome, Session } from "@shared/types.ts";
import { workflowRunIsOpen } from "@shared/workflow.ts";
import {
  matchesUnstartedExpected,
  recordFor,
  unstartedRequestId,
  workflowUnstarted,
  type WorkflowAutoSubmitRecord,
  type WorkflowUnstarted,
  type WorkflowUnstartedExpected,
} from "@shared/workflow-unstarted.ts";
import {
  beginWorkflowUnstartedSubmit,
  getQueueRow,
  readWorkflowAutoSubmit,
  settleWorkflowUnstartedSubmit,
} from "./db.ts";
import { recordCompletionDecision } from "./foreman/decision-log.ts";
import { getForemanConfig, leaderAlive } from "./foreman/config.ts";
import { followupPrs } from "./foreman/review-followup.ts";
import { foremanMayActLive } from "./foreman/verdict.ts";
import { explicitHandoffRestriction } from "./goal/handoff-restrictions.ts";
import { noteKeyFor, type Registry } from "./registry.ts";
import type { WorkflowManager } from "./workflows/manager.ts";

/** The longest objective quoted on the row, which is a confirm line rather than the full record. */
const OBJECTIVE_QUOTE_MAX = 600;

export type UnstartedRegistry = Pick<
  Registry,
  "getSession" | "sessionList" | "getGoal" | "getQueue" | "acceptGoalObjective" | "openIntentProposal"
>;

export interface UnstartedDeps {
  registry: UnstartedRegistry;
  workflows: Pick<WorkflowManager, "store" | "enqueueSubmit">;
}

/** Everything the projection read for one session, so a submit can compare against it. */
interface UnstartedReading {
  session: Session;
  noteKey: string;
  result: WorkflowUnstarted;
  record: WorkflowAutoSubmitRecord | null;
  /** The decision a consumed generation holds, or null when it was unconsumed. */
  consumedOutcome: PromptedCompletionOutcome | null;
  workflowName: string;
  workflowVersion: number;
  objective: string | null;
}

/**
 * Classify one session from live state, or null when nothing is stuck. Cheap for the common
 * case: a session that is not idle, or has no active Foreman Complete binding, reads nothing else.
 */
function readUnstarted(
  deps: UnstartedDeps,
  session: Session,
  now: number,
  acceptedIntent = false,
): UnstartedReading | null {
  if (session.state !== "idle") return null;
  const noteKey = noteKeyFor(session);
  const store = deps.workflows.store;
  const binding = store.activeBindingForNote(noteKey);
  if (!binding || binding.triggerMode !== "foreman_complete") return null;
  const summary = store.bindingSummary(binding.id);
  if (!summary) return null;
  const latest = store.latestRunForBinding(binding.id);
  const row = getQueueRow(noteKey);
  const goal = deps.registry.getGoal(session.id);
  const objective = goal?.objective?.trim() || null;
  const record = readWorkflowAutoSubmit(noteKey);
  const cfg = getForemanConfig();
  const consumedGeneration = row?.promptedConsumedGeneration ?? null;
  const result = workflowUnstarted({
    session,
    binding,
    runOpen: latest !== null && workflowRunIsOpen(latest.status),
    latestRunStartedAt: latest?.startedAt ?? null,
    queue: row
      ? { consumedGeneration, decision: row.promptedDecision, recovery: row.promptedRecovery ?? null }
      : null,
    goal,
    operatorHold: hasOperatorHandoffHold(objective) || Boolean(explicitHandoffRestriction(objective)),
    hasTaskOwnedOpenPr: followupPrs(session).length > 0,
    foremanLive: foremanMayActLive(cfg, session.cwd, session.repoRoot),
    // Phase 2 builds the notice only. The auto-submit phase replaces this constant with the
    // preview flag and the `autoSubmitUnstartedWorkflows` setting, and adds arming.
    autoSubmitEnabled: false,
    quietMs: cfg.shipRecoveryMinutes * 60_000,
    record,
    acceptedIntent,
    now,
  });
  if (!result) return null;
  const consumed = consumedGeneration !== null && consumedGeneration >= result.generation;
  return {
    session,
    noteKey,
    result,
    record,
    consumedOutcome: consumed ? row?.promptedDecision?.outcome ?? null : null,
    workflowName: summary.workflowName,
    workflowVersion: summary.workflowVersion,
    objective,
  };
}

/** The stall facts one reading draws: what the row, the chip and the alert say. */
function projectionOf(reading: UnstartedReading, foremanRunning: boolean): WorkflowUnstartedFacts {
  const { result, record } = reading;
  const current = recordFor(record, result);
  const objective = reading.objective;
  return {
    bindingId: result.bindingId,
    workflowVersionId: result.workflowVersionId,
    workflowName: reading.workflowName,
    workflowVersion: reading.workflowVersion,
    episodeKey: result.episodeKey,
    generation: result.generation,
    cause: result.cause,
    // An `auto` result with no armed record is drawn exactly like a notice: Submit now, no
    // countdown. Nothing arms a record before the auto-submit phase.
    mode: result.dueAt === null ? "notice" : result.mode,
    dueAt: result.dueAt,
    heldAt: current?.heldAt ?? null,
    refusal: current?.state === "refused" ? current.refusal : null,
    refusalCode: current?.state === "refused" ? current.refusalCode : null,
    objective: objective && objective.length > OBJECTIVE_QUOTE_MAX
      ? `${objective.slice(0, OBJECTIVE_QUOTE_MAX - 1)}…`
      : objective,
    foremanRunning,
    completedAt: reading.session.workCycle?.completedAt ?? 0,
  };
}

/**
 * One projection per session whose bound workflow has not started, for the away watcher's stall
 * pass. The caller gates on the preview flag; a failed read for one session costs only its row.
 */
export function unstartedProjections(
  deps: UnstartedDeps,
  sessions: readonly Session[],
  now = Date.now(),
): Map<string, WorkflowUnstartedFacts> {
  const out = new Map<string, WorkflowUnstartedFacts>();
  let running: boolean | null = null;
  for (const session of sessions) {
    let reading: UnstartedReading | null;
    try {
      reading = readUnstarted(deps, session, now);
    } catch (error) {
      console.error(`[workflow-unstarted] could not classify ${session.id}:`, error);
      continue;
    }
    if (!reading) continue;
    running ??= leaderAlive(now);
    out.set(session.id, projectionOf(reading, running));
  }
  return out;
}

export type UnstartedSubmitOrigin = "operator";

export type UnstartedSubmitResult =
  | { ok: true; record: WorkflowAutoSubmitRecord; runId: string; idempotent: boolean }
  | {
      ok: false;
      status: 404 | 409;
      code: string;
      error: string;
      record: WorkflowAutoSubmitRecord | null;
      /** The intent card that refused it, for `intent_proposal_open`. */
      reviewId?: string;
    };

const STALE = "This session's workflow is no longer waiting on the same finished work. Reload and try again.";

/**
 * Start the bound workflow that Foreman's own pass did not, for one session.
 *
 * 1. Recompute the classification from live state and compare `bindingId`, `workflowVersionId`,
 *    `episodeKey` and `generation` with what the caller saw.
 * 2. Win the record in one transaction (`beginWorkflowUnstartedSubmit`), settling the
 *    generation's completion decision with `operator_submitted` in the same transaction. That
 *    decision records the operator's request, not its result: the record and the `foreman.log`
 *    line say whether the run started, and a refused start keeps the row with Submit now.
 * 3. Submit through the existing bound-version path with the deterministic request id, so a
 *    replay never starts a second run and an open run refuses with `run_active`.
 * 4. Record `submitted` with the run, or `refused` with the reason's code and message. A submit
 *    that throws settles `refused` too, so the record never stays `submitting` behind it.
 *
 * The run carries the session's registered workflow evidence the way a Foreman claim does: the
 * capture reserves every staged item of the conversation under the submission's evidence group,
 * whatever started it, so there is no second evidence path here.
 */
export function submitUnstartedWorkflow(
  deps: UnstartedDeps,
  sessionId: string,
  expected: WorkflowUnstartedExpected,
  origin: UnstartedSubmitOrigin,
  now = Date.now(),
  /** Set only by Accept intent and start workflow, after it accepted this episode's intent. */
  acceptedIntent = false,
): UnstartedSubmitResult {
  const session = deps.registry.getSession(sessionId);
  if (!session || session.state === "exited") {
    return { ok: false, status: 404, code: "session_unavailable", error: "No such live session", record: null };
  }
  // The legacy prompted guard bootstraps here, as the claim path does before it decides.
  deps.registry.getQueue(session.id);
  const noteKey = noteKeyFor(session);
  // A replay of a submit that already won answers with its run rather than a stale refusal:
  // the record names exactly this expectation, so the click it repeats has already happened.
  const stored = readWorkflowAutoSubmit(noteKey);
  if (stored && matchesUnstartedExpected(stored, expected)) {
    if (stored.state === "submitted" && stored.runId) {
      return { ok: true, record: stored, runId: stored.runId, idempotent: true };
    }
    if (stored.state === "submitting") {
      return {
        ok: false,
        status: 409,
        code: "submit_in_progress",
        error: "Another submit for this workflow is already in progress or done.",
        record: stored,
      };
    }
  }
  const reading = readUnstarted(deps, session, now, acceptedIntent);
  if (!reading || !matchesUnstartedExpected(reading.result, expected)) {
    return { ok: false, status: 409, code: "stale_expectation", error: STALE, record: readWorkflowAutoSubmit(noteKey) };
  }
  const outcome = "operator_submitted" as const;
  const begun = beginWorkflowUnstartedSubmit({
    noteKey,
    sessionCwd: session.cwd,
    expected,
    cause: reading.result.cause,
    observedRecord: reading.record,
    consumedOutcome: reading.consumedOutcome,
    outcome,
    summary: `the operator asked to start ${reading.workflowName} v${reading.workflowVersion}`,
    now,
  });
  if (!begun.ok) {
    return {
      ok: false,
      status: 409,
      code: begun.reason === "record_changed" ? "submit_in_progress" : "generation_changed",
      error: begun.reason === "record_changed"
        ? "Another submit for this workflow is already in progress or done."
        : STALE,
      record: readWorkflowAutoSubmit(noteKey),
    };
  }
  const decisionLine = (runId?: string, refusedCode?: string) => recordCompletionDecision({
    at: now,
    sessionId: session.id,
    sessionName: session.name,
    taskKind: session.task?.kind ?? null,
    generation: expected.generation,
    episodeKey: expected.episodeKey,
    outcome,
    summary: runId
      ? `operator started the unstarted workflow (${reading.result.cause})`
      : `operator submit refused (${reading.result.cause})`,
    gaps: [],
    origin,
    ...(reading.consumedOutcome ? { previousOutcome: reading.consumedOutcome } : {}),
    ...(runId ? { runId } : {}),
    ...(refusedCode ? { refused: refusedCode } : {}),
  });
  let result: ReturnType<UnstartedDeps["workflows"]["enqueueSubmit"]>;
  try {
    result = deps.workflows.enqueueSubmit(expected.bindingId, { requestId: unstartedRequestId(expected) }, now);
  } catch (error) {
    // Settle what this call won, so the row returns with Submit now instead of hiding behind a
    // `submitting` record nothing will finish. The error still reaches the route.
    settleWorkflowUnstartedSubmit(noteKey, expected, {
      state: "refused",
      refusal: "The workflow could not be started. Try again.",
      refusalCode: "submit_failed",
    }, now);
    const logged = decisionLine(undefined, "submit_failed");
    if (logged) console.warn(`[workflow-unstarted] could not record the failed submit in foreman.log: ${logged}`);
    throw error;
  }
  if (!result.ok) {
    const record = settleWorkflowUnstartedSubmit(noteKey, expected, {
      state: "refused",
      refusal: result.message,
      refusalCode: result.reason,
    }, now);
    const logged = decisionLine(undefined, result.reason);
    if (logged) console.warn(`[workflow-unstarted] could not record the refusal in foreman.log: ${logged}`);
    const reviewId = result.reason === "intent_proposal_open"
      && result.current && typeof result.current === "object" && "reviewId" in result.current
      ? String((result.current as { reviewId: unknown }).reviewId)
      : undefined;
    return {
      ok: false,
      status: 409,
      code: `workflow_${result.reason}`,
      error: result.message,
      record,
      ...(reviewId ? { reviewId } : {}),
    };
  }
  const runId = result.value.run.id;
  const record = settleWorkflowUnstartedSubmit(noteKey, expected, { state: "submitted", runId }, now)
    ?? begun.record;
  const logged = decisionLine(runId);
  if (logged) console.warn(`[workflow-unstarted] could not record the submit in foreman.log: ${logged}`);
  console.log(`[workflow-unstarted] ${session.name}: ${origin} submitted ${reading.workflowName} run ${runId}`);
  return { ok: true, record, runId, idempotent: result.idempotent ?? false };
}

export type AcceptAndStartResult =
  | { ok: true; accepted: true; submit: UnstartedSubmitResult }
  | { ok: false; status: 404 | 409; code: string; error: string; reviewId?: string };

/**
 * Accept the session's current intent as its objective, then start the bound workflow on it, as
 * one request. The objective accepted is the one the run freezes: acceptance resolves the episode
 * without moving its version or revision, so the same expectation names the same episode after
 * it. The answer reports both results; a refused submit keeps the acceptance.
 */
export function acceptAndStartUnstartedWorkflow(
  deps: UnstartedDeps,
  sessionId: string,
  expected: WorkflowUnstartedExpected,
  operatorConfirmed: boolean,
  now = Date.now(),
): AcceptAndStartResult {
  const session = deps.registry.getSession(sessionId);
  if (!session || session.state === "exited") {
    return { ok: false, status: 404, code: "session_unavailable", error: "No such live session" };
  }
  // A replay of an accept-and-start that already won answers with its run: the acceptance and
  // the start both happened, and the row they cleared no longer classifies.
  const stored = readWorkflowAutoSubmit(noteKeyFor(session));
  if (stored?.state === "submitted" && matchesUnstartedExpected(stored, expected)) {
    return { ok: true, accepted: true, submit: submitUnstartedWorkflow(deps, sessionId, expected, "operator", now, true) };
  }
  const reading = readUnstarted(deps, session, now);
  if (
    !reading
    || reading.result.cause !== "unresolved_intent"
    || !matchesUnstartedExpected(reading.result, expected)
  ) {
    return { ok: false, status: 409, code: "stale_expectation", error: STALE };
  }
  const card = deps.registry.openIntentProposal(noteKeyFor(session));
  if (card) {
    return {
      ok: false,
      status: 409,
      code: "intent_proposal_open",
      error: "An intent card is open for this session. Answer it in the inbox.",
      reviewId: card.reviewId,
    };
  }
  const accepted = deps.registry.acceptGoalObjective(sessionId, now, operatorConfirmed);
  if (!accepted) return { ok: false, status: 404, code: "no_goal", error: "No goal for this session" };
  if (!accepted.accepted) {
    return {
      ok: false,
      status: 409,
      code: accepted.reason === "handoff_pending" ? "handoff_pending" : "no_objective",
      error: accepted.reason === "handoff_pending"
        ? "The operator's handoff instruction is still being reconciled."
        : "This session has no objective to accept yet.",
    };
  }
  return { ok: true, accepted: true, submit: submitUnstartedWorkflow(deps, sessionId, expected, "operator", now, true) };
}
