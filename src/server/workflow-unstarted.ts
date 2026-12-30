// The daemon's half of the unstarted-workflow safety net: it reads the live inputs the shared
// classifier needs, projects one row per bound session whose Foreman Complete workflow has not
// started after finished work, and owns the submit that starts it.
//
// The Foreman worker never imports this module: it reaches it over the daemon's routes (the view,
// the recovery claim that arms a countdown, the claim that submits at its end). The daemon is the
// only writer of the record and the completion decision it settles. See
// docs/plans/foreman-unstarted-workflow-safety-net/plan.md, sections 5.2 to 5.4.

import { WORKFLOW_AUTO_SUBMIT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { hasOperatorHandoffHold } from "@shared/goal.ts";
import type { ForemanConfig, PromptedRecoveryClaim, PromptedRecoveryDelivery } from "@shared/protocol.ts";
import { settledIdle } from "@shared/session.ts";
import type { WorkflowUnstartedFacts } from "@shared/stall.ts";
import type { PromptedCompletionOutcome, Session } from "@shared/types.ts";
import {
  workflowRunIsOpen,
  type WorkflowBinding,
  type WorkflowBindingSummary,
  type WorkflowRun,
} from "@shared/workflow.ts";
import {
  armedRecordFor,
  matchesUnstartedExpected,
  recordFor,
  UNSTARTED_CONTINUATION_CAUSES,
  unstartedRequestId,
  workflowUnstarted,
  type WorkflowAutoSubmitRecord,
  type WorkflowUnstarted,
  type WorkflowUnstartedExpected,
  type WorkflowUnstartedView,
} from "@shared/workflow-unstarted.ts";
import {
  armWorkflowUnstarted,
  beginWorkflowUnstartedSubmit,
  getQueueRow,
  holdWorkflowUnstarted,
  readWorkflowAutoSubmit,
  settleWorkflowUnstartedArm,
  settleWorkflowUnstartedSubmit,
} from "./db.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import { recordCompletionDecision, recordUnstartedWorkflowEvent } from "./foreman/decision-log.ts";
import { getForemanConfig, leaderAlive } from "./foreman/config.ts";
import { followupPrs } from "./foreman/review-followup.ts";
import { foremanMayActLive } from "./foreman/verdict.ts";
import { explicitHandoffRestriction } from "./goal/handoff-restrictions.ts";
import { noteKeyFor, type Registry } from "./registry.ts";
import type {
  WorkflowEngineRouter,
  WorkflowRuntimeMutation,
} from "./workflow-engines/index.ts";

export interface UnstartedV1Workflows {
  store: {
    activeBindingForNote(noteKey: string): WorkflowBinding | null;
    bindingSummary(bindingId: string): WorkflowBindingSummary | null;
    latestRunForBinding(bindingId: string): Pick<WorkflowRun, "status" | "startedAt"> | null;
  };
  enqueueSubmit(
    bindingId: string,
    input: { requestId: string },
    now?: number,
  ): WorkflowRuntimeMutation<{ run: Pick<WorkflowRun, "id"> }>;
}

/** The longest objective quoted on the row, which is a confirm line rather than the full record. */
const OBJECTIVE_QUOTE_MAX = 600;

export type UnstartedRegistry = Pick<
  Registry,
  "getSession" | "sessionList" | "getGoal" | "getQueue" | "acceptGoalObjective" | "openIntentProposal"
>;

export interface UnstartedDeps {
  registry: UnstartedRegistry;
  workflows: UnstartedV1Workflows;
  /** Optional router: when present, skips sessions owned by any engine other than V1. */
  workflowRouter?: Pick<WorkflowEngineRouter, "ownership">;
  /**
   * Told after any write that moves a session's auto-submit record: arm, delivery settle, Hold
   * and every submit outcome. The record lives outside the registry, so its writes emit no
   * event, and the rows drawn from it (the Stuck row, the chip) would wait for the next clock
   * pass. The daemon passes the away watcher's stall pass. Each wrapper below owns this call, so
   * no route has to remember it.
   */
  onRecordChanged?: () => void;
}

/** Tell the deps the record moved. A failed listener costs only the early redraw. */
function recordChanged(deps: Pick<UnstartedDeps, "onRecordChanged">): void {
  try {
    deps.onRecordChanged?.();
  } catch (error) {
    console.error("[workflow-unstarted] could not refresh the rows after a record change:", error);
  }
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
  const owner = deps.workflowRouter?.ownership(noteKey) ?? null;
  if (owner && owner.engine !== "v1") return null;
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
    autoSubmitEnabled: autoSubmitEnabled(cfg),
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

/**
 * Whether Foreman may submit an unstarted workflow on its own at all: the preview flag and the
 * `autoSubmitUnstartedWorkflows` setting. Either off forces every row to a notice, refuses the
 * Foreman claim, and sends no continuation.
 */
export function autoSubmitEnabled(cfg: Pick<ForemanConfig, "autoSubmitUnstartedWorkflows">): boolean {
  return featureEnabled(WORKFLOW_AUTO_SUBMIT_FLAG_ID) && cfg.autoSubmitUnstartedWorkflows;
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
    // countdown, until the shepherd's precondition send arms it. A held one is too, with its
    // held line.
    mode: result.dueAt === null ? "notice" : result.mode,
    dueAt: result.dueAt,
    heldAt: result.heldAt,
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

export type UnstartedSubmitOrigin = "operator" | "foreman";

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
 *    `episodeKey` and `generation` with what the caller saw. For `origin: "foreman"` also require
 *    the preview flag and the setting, Foreman Live in a trusted repository, auto mode, no Hold,
 *    an armed countdown that has run out, and a session settled idle for a whole quiet window
 *    (`foremanSubmitRefusal`). A refusal there changes nothing.
 * 2. Win the record in one transaction (`beginWorkflowUnstartedSubmit`), settling the
 *    generation's completion decision with the origin's outcome (`operator_submitted`, or
 *    `auto_submitted` for Foreman, which may move only an armed record) in the same transaction. That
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
  if (origin === "foreman") {
    const refused = foremanSubmitRefusal(reading, getForemanConfig(), now);
    if (refused) return { ok: false, status: 409, ...refused, record: reading.record };
  }
  const outcome = origin === "foreman" ? "auto_submitted" as const : "operator_submitted" as const;
  const begun = beginWorkflowUnstartedSubmit({
    noteKey,
    sessionCwd: session.cwd,
    expected,
    cause: reading.result.cause,
    observedRecord: reading.record,
    consumedOutcome: reading.consumedOutcome,
    outcome,
    summary: origin === "foreman"
      ? `Foreman started ${reading.workflowName} v${reading.workflowVersion} at the end of its countdown`
      : `the operator asked to start ${reading.workflowName} v${reading.workflowVersion}`,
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
      ? `${origin} started the unstarted workflow (${reading.result.cause})`
      : `${origin} submit refused (${reading.result.cause})`,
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
    recordChanged(deps);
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
    recordChanged(deps);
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
  recordChanged(deps);
  const logged = decisionLine(runId);
  if (logged) console.warn(`[workflow-unstarted] could not record the submit in foreman.log: ${logged}`);
  console.log(`[workflow-unstarted] ${session.name}: ${origin} submitted ${reading.workflowName} run ${runId}`);
  return { ok: true, record, runId, idempotent: result.idempotent ?? false };
}

/**
 * Why Foreman may not submit this reading on its own now, or null when it may. Each check is the
 * daemon's own live read, never the worker's snapshot. None of them writes: an early, held,
 * unsettled or no-longer-authorized claim leaves the record as it is, and the row redraws from the
 * same live state (a setting turned off mid-countdown drops the countdown on the next pass).
 */
function foremanSubmitRefusal(
  reading: UnstartedReading,
  cfg: ForemanConfig,
  now: number,
): { code: string; error: string } | null {
  const { result, session } = reading;
  if (!featureEnabled(WORKFLOW_AUTO_SUBMIT_FLAG_ID)) {
    return { code: "auto_submit_disabled", error: "The foreman-workflow-auto-submit preview is off." };
  }
  if (!cfg.autoSubmitUnstartedWorkflows) {
    return { code: "auto_submit_off", error: "Auto-submit idle bound workflows is off." };
  }
  if (!foremanMayActLive(cfg, session.cwd, session.repoRoot)) {
    return { code: "not_live", error: "Foreman is not Live in a trusted repository." };
  }
  if (result.mode !== "auto") {
    return { code: "notice_only", error: "Only the operator can start this workflow." };
  }
  if (result.heldAt !== null) {
    return { code: "held", error: "Auto-submit is held for this instruction." };
  }
  const armed = armedRecordFor(reading.record, result);
  if (!armed || result.dueAt === null) {
    return { code: "not_armed", error: "Foreman has not sent this session its continuation yet." };
  }
  if (now < result.dueAt) {
    return { code: "not_due", error: "The countdown has not run out." };
  }
  // Settled idle for a whole quiet window: a session that did anything since it was armed (or since
  // the completion the countdown now waits on) waits out the window again before Foreman acts.
  if (!settledIdle(session, now, cfg.shipRecoveryMinutes * 60_000)) {
    return { code: "not_settled", error: "The session has been active since auto-submit was armed." };
  }
  return null;
}

/**
 * The view the Foreman worker reads for one session (`GET /api/workflow-unstarted`): whether its
 * active Foreman Complete binding may be auto-submitted at all, which is what admits a bound chat
 * session to the shepherd, and the classifier's answer with the names the continuation quotes.
 * Null for a session with no active Foreman Complete binding.
 */
export function unstartedView(
  deps: UnstartedDeps,
  session: Session,
  now = Date.now(),
): WorkflowUnstartedView | null {
  if (session.state === "exited") return null;
  const noteKey = noteKeyFor(session);
  const owner = deps.workflowRouter?.ownership(noteKey) ?? null;
  if (owner && owner.engine !== "v1") return null;
  const binding = deps.workflows.store.activeBindingForNote(noteKey);
  if (!binding || binding.triggerMode !== "foreman_complete") return null;
  const cfg = getForemanConfig();
  const reading = readUnstarted(deps, session, now);
  const result = reading?.result ?? null;
  return {
    sessionId: session.id,
    autoBound: autoSubmitEnabled(cfg) && session.task?.kind !== "resident",
    result: result && reading
      ? {
          cause: result.cause,
          mode: result.mode,
          dueAt: result.dueAt,
          heldAt: result.heldAt,
          armed: armedRecordFor(reading.record, result) !== null,
          bindingId: result.bindingId,
          workflowVersionId: result.workflowVersionId,
          episodeKey: result.episodeKey,
          generation: result.generation,
          workflowName: reading.workflowName,
          workflowVersion: reading.workflowVersion,
        }
      : null,
  };
}

/** Every live session's view; a failed read for one session costs only its entry. */
export function unstartedViews(
  deps: UnstartedDeps,
  sessions: readonly Session[],
  now = Date.now(),
): WorkflowUnstartedView[] {
  const out: WorkflowUnstartedView[] = [];
  for (const session of sessions) {
    try {
      const view = unstartedView(deps, session, now);
      if (view) out.push(view);
    } catch (error) {
      console.error(`[workflow-unstarted] could not read ${session.id} for Foreman:`, error);
    }
  }
  return out;
}

/**
 * Arm the countdown once the shepherd claimed its precondition send: the `workflow_unstarted`
 * continuation (causes 1, 2, 3 and unknown) or a held-gap relay (cause 6). A claimed send counts
 * as delivered until its worker positively releases it, so a lost response cannot loop sends; the
 * delivery confirmation re-stamps the time. Arms only an `auto` reading for exactly the claimed
 * generation and episode, and never over a Hold or a submit. Returns the armed record, or null.
 */
export function armUnstartedAfterRecoveryClaim(
  deps: UnstartedDeps,
  sessionId: string,
  claim: Pick<PromptedRecoveryClaim, "reason" | "generation" | "episodeKey">,
  now = Date.now(),
): WorkflowAutoSubmitRecord | null {
  if (claim.reason !== "workflow_unstarted" && claim.reason !== "held_gaps") return null;
  const session = deps.registry.getSession(sessionId);
  if (!session) return null;
  const reading = readUnstarted(deps, session, now);
  if (!reading) return null;
  const { result } = reading;
  const precondition = claim.reason === "held_gaps"
    ? result.cause === "held"
    : UNSTARTED_CONTINUATION_CAUSES.has(result.cause);
  if (
    !precondition
    || result.mode !== "auto"
    || result.heldAt !== null
    || result.generation !== claim.generation
    || result.episodeKey !== claim.episodeKey
  ) {
    return null;
  }
  const quietMs = getForemanConfig().shipRecoveryMinutes * 60_000;
  const armed = armWorkflowUnstarted(reading.noteKey, {
    bindingId: result.bindingId,
    workflowVersionId: result.workflowVersionId,
    episodeKey: result.episodeKey,
    generation: result.generation,
  }, result.cause, now, now + quietMs);
  if (!armed) return null;
  recordChanged(deps);
  const logged = recordUnstartedWorkflowEvent({
    at: now,
    event: "armed",
    origin: "foreman",
    sessionId: session.id,
    sessionName: session.name,
    generation: armed.generation,
    episodeKey: armed.episodeKey,
    cause: armed.cause,
    dueAt: armed.dueAt,
  });
  if (logged) console.warn(`[workflow-unstarted] could not record the arming in foreman.log: ${logged}`);
  return armed;
}

/**
 * Follow a recovery send's delivery onto the countdown it armed (`settleWorkflowUnstartedArm`).
 * Returns whether a countdown was re-stamped or disarmed. It needs no workflow manager, so it
 * takes only the record-changed listener.
 */
export function settleUnstartedArmDelivery(
  deps: Pick<UnstartedDeps, "onRecordChanged">,
  session: Session,
  delivery: Pick<PromptedRecoveryDelivery, "reason" | "generation" | "episodeKey" | "delivery">,
  now = Date.now(),
): boolean {
  if (delivery.reason !== "workflow_unstarted" && delivery.reason !== "held_gaps") return false;
  const changed = settleWorkflowUnstartedArm(
    noteKeyFor(session),
    { episodeKey: delivery.episodeKey, generation: delivery.generation },
    delivery.delivery,
    now,
    getForemanConfig().shipRecoveryMinutes * 60_000,
  ) !== null;
  if (changed) recordChanged(deps);
  return changed;
}

export type HoldUnstartedResult =
  | { ok: true; record: WorkflowAutoSubmitRecord; idempotent: boolean }
  | { ok: false; status: 404 | 409; code: string; error: string };

/**
 * The operator's **Hold**: stop Foreman's auto-submit for this instruction. It recomputes the
 * classification, requires the row the operator clicked, and records `held` for its episode. It
 * stops only the unattended submit: **Submit now** stays, and a new accepted human prompt opens a
 * new episode the Hold does not reach.
 */
export function holdUnstartedWorkflow(
  deps: UnstartedDeps,
  sessionId: string,
  expected: WorkflowUnstartedExpected,
  now = Date.now(),
): HoldUnstartedResult {
  const session = deps.registry.getSession(sessionId);
  if (!session || session.state === "exited") {
    return { ok: false, status: 404, code: "session_unavailable", error: "No such live session" };
  }
  const reading = readUnstarted(deps, session, now);
  if (!reading || !matchesUnstartedExpected(reading.result, expected)) {
    return { ok: false, status: 409, code: "stale_expectation", error: STALE };
  }
  if (reading.result.mode !== "auto") {
    return { ok: false, status: 409, code: "notice_only", error: "Foreman would not start this workflow on its own." };
  }
  const held = holdWorkflowUnstarted(reading.noteKey, expected, reading.result.cause, now);
  if (!held.ok) {
    return { ok: false, status: 409, code: "submit_in_progress", error: "This workflow is already starting." };
  }
  if (!held.idempotent) {
    recordChanged(deps);
    const logged = recordUnstartedWorkflowEvent({
      at: now,
      event: "held",
      origin: "operator",
      sessionId: session.id,
      sessionName: session.name,
      generation: expected.generation,
      episodeKey: expected.episodeKey,
      cause: reading.result.cause,
    });
    if (logged) console.warn(`[workflow-unstarted] could not record the hold in foreman.log: ${logged}`);
  }
  return { ok: true, record: held.record, idempotent: held.idempotent };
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
