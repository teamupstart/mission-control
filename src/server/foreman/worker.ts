import { sessionSpendContext, type LlmSpendContext } from "@shared/llm-spend.ts";
import "../service-bundle-watch.ts";
import { isActiveTask } from "@shared/task-status.ts";
import {
  heldGapRecoveryApplies,
  planStartsWorkflowOnCompletion,
  type PlanPublicationContext,
} from "@shared/plan-publication.ts";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ForemanConfig,
  InspectorFindingsResponse,
  PromptedCompletionDisposition,
  PromptedRecoveryClaim,
} from "@shared/protocol.ts";
import {
  PROMPTED_DECISION_GAPS_MAX,
  PROMPTED_DECISION_GAP_DETAIL_MAX,
  PROMPTED_DECISION_GAP_ID_MAX,
  PROMPTED_DECISION_GAP_PATH_MAX,
  PROMPTED_DECISION_SUMMARY_MAX,
} from "@shared/protocol.ts";
import { taskCompletionContract, workflowEvidenceRegistrationRequired } from "@shared/task-completion.ts";
import { planPublicationStillCurrent, withPlanPublicationGuard } from "./plan-publication.ts";
import { recordCompletionDecision } from "./decision-log.ts";
import type {
  AgentType,
  PromptedCompletionGap,
  PromptedDirectHandoffKind,
  ReviewItem,
  SessionIntentGuard,
  Session,
  SessionDiff,
  SessionQueue,
  TrackedGap,
  TranscriptMessage,
  WorkItem,
} from "@shared/types.ts";
import { shipRecoveryMarker } from "@shared/ship-recovery.ts";
import type { ProviderModelCatalogIds } from "@shared/model.ts";
import { activePaneDialog, reportBucket, settledIdle } from "@shared/session.ts";
import {
  ForemanClient,
  WrapupAnswerError,
  describeWrapupWriteFailure,
  foremanClaudeTransportFallback,
  foremanCodexTransportFallback,
  foremanGeminiTransportFallback,
  flushPendingSpend,
  loadSpendOutbox,
  sweepSpendOutbox,
  withForemanLiveSettlement,
} from "./client.ts";
import { setLlmSpendSink } from "../llm/spend.ts";
import { ForemanHealthTracker, ForemanHealthPublisher } from "./health.ts";
import type { ForemanHealthOperation } from "@shared/foreman-health.ts";
import { reviewSession } from "./review.ts";
import { FOREMAN_MODEL_ROLES, resolveForemanRunner, resolveForemanModel } from "@shared/foreman-models.ts";
import type { ForemanModelRole } from "@shared/foreman-models.ts";
import { EvaluationDebounce } from "../util/debounce.ts";
import { classifyPending } from "./pending.ts";
import type { Pending } from "./pending.ts";
import { parsePaneDialog } from "../discovery/pane-dialog.ts";
import type { PaneDialog } from "../discovery/pane-dialog.ts";
import { dialogSpecFor } from "../harness/index.ts";
import { foremanTriageAuthorized } from "./authorization.ts";
import type { CapturedInputs, ReviewInput } from "./prompt.ts";
import {
  applyVerdict,
  episodeFromPlan,
  foremanMayActLive,
  menuBlocksAnswer,
  planFromVerdict,
  planLeavesAMark,
  ReviewFailureTracker,
} from "./verdict.ts";
import type { ReviewContext, Verdict } from "./verdict.ts";
import { cheapActionOf, classifyDivergence, triagePosture, triageSession } from "./triage.ts";
import type { TriageDeps, TriageOutcome } from "./triage.ts";
import type { CheapAction, Divergence } from "@shared/foreman.ts";
import { continuationSource, resolvedSessionIntent, sessionIntentMatches } from "@shared/goal.ts";
import {
  VERIFY_FAILURE_CAP,
  decideQueueTick,
  diffMayIncludeOtherWork,
  hasPane,
  inFlightItem,
  planFromVerify,
  queueDrained,
  reconcileGaps,
  tickTargets,
} from "./queue-machine.ts";
import type { QueueConfig } from "./queue-machine.ts";
import {
  PromptedFailureTracker,
  PromptedHoldLog,
  decidePromptedWrapup,
  planPromptedWrapup,
  promptedVerificationHistory,
  promptedWrapupBlock,
} from "./prompted-wrapup.ts";
import type { PromptedCandidate, PromptedConfig } from "./prompted-wrapup.ts";
import {
  InjectError,
  applyQueueAction,
  noteKeyOf,
  paneKeyOf,
  resolveLiveSession,
} from "./queue-apply.ts";
import type { QueueActions } from "./queue-apply.ts";
import {
  ROUTINE_FOLLOWUP_SKIPS,
  activeWorkflowOwnsSession,
  advanceFollowupMark,
  decideReviewFollowup,
  foremanSettleMs,
  heldFindingsCount,
  heldSkipReason,
  reviewFollowupPrs,
  workflowHoldsReviewFollowup,
  workflowReleasedFollowupOnly,
} from "./review-followup.ts";
import type { AdoptedInspection, FollowupMark, FollowupPr } from "./review-followup.ts";
import { inspectorSummaryOf } from "@shared/inspector.ts";
import { PLAN_FAILURE_CAP, assignRefusalParksSession, decideBacklogTick } from "./backlog-machine.ts";
import type { BacklogConfig } from "./backlog-machine.ts";
import { backlogModel, planBacklog } from "./backlog-plan.ts";
import { BacklogPlannerCircuit } from "./planner-circuit.ts";
import { verifyItem } from "./queue-verify.ts";
import type { RegisteredEvidenceInput, RegisteredEvidenceItem } from "./queue-prompt.ts";
import type { StandardsBundle } from "../standards.ts";
import { configureLlmAdmission, DEFAULT_LLM_RUNNER_ID, llmRunner } from "../llm/index.ts";
import { LiveRunDraining } from "../live-run.ts";
import { configureClaudeRunnerTransport } from "../llm/claude.ts";
import { configureCodexRunnerTransport } from "../llm/codex.ts";
import { configureGeminiRunnerTransport } from "../llm/gemini.ts";
import {
  resolveLlmEffort,
  visibleLlmRunners,
  type ClaudeTransport,
  type CodexTransport,
  type GeminiTransport,
  type LlmRunnerId,
} from "@shared/llm.ts";
import type { ThinkingLevel } from "@shared/types.ts";
import { installForemanShutdown } from "./shutdown.ts";
import {
  drainCompletionClaim,
  promptedCompletionClaim,
  tryWorkflowCompletionClaim,
} from "./workflow-claim.ts";
import { operatorAnswersDigest } from "../workflows/operator-answers.ts";
import {
  automaticWrapupBlock,
  diffChangedPaths as changedPaths,
  diffReviewPaths,
  kindRequiresExplicitWorkflow,
} from "./wrapup-eligibility.ts";
import type { AutomaticWrapupBlock } from "./wrapup-eligibility.ts";
import { runPipelineTriage } from "./pipeline-triage.ts";
import { reviewShipRecovery } from "./ship-recovery-review.ts";
import { draftProposedIntent, intentDraftFallback } from "./intent-draft.ts";
import { EDITABLE_INTENT_FLAG_ID, WORKFLOW_AUTO_SUBMIT_FLAG_ID, WORKFLOWS_V2_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { unstartedAdmitsChat, type WorkflowUnstartedView } from "@shared/workflow-unstarted.ts";
import { resolveFeatureFlag } from "@shared/feature-flags.ts";
import type { IntentMismatchTrigger } from "@shared/intent.ts";
import {
  decideImmediateHeldGapDelivery,
  recoveryPr,
  decideShipShepherd,
  intentMismatchGate,
  shipRecoveryBrief,
  shipRecoveryHumanOwnsSession,
} from "./ship-shepherd.ts";
import type {
  ShipRecoveryDeliveryOutcome,
  ShipShepherdDecision,
} from "./ship-shepherd.ts";
import type { WorkflowSessionEvidenceList } from "@shared/workflow.ts";
import { initializeExecutableEnvironment } from "../executables/locator.ts";

/**
 * The menu on a pane, read with that agent's own grammar - or null when this harness draws
 * none we can read.
 *
 * Null and "no menu on screen" collapse deliberately: the reviewer's fallback for both is
 * to answer in prose rather than by selecting a row, which is the correct behaviour for a
 * screen we cannot navigate. What must not happen is a Codex pane being read with Claude's
 * cursor glyph, or skipped for being Codex when its rows are perfectly legible.
 */
function dialogMenu(agent: AgentType, pane: string | null): PaneDialog | null {
  const spec = dialogSpecFor(agent);
  return spec ? parsePaneDialog(pane, spec) : null;
}

/**
 * The ask this session is parked on, whichever way it got here - the ONE object every tier
 * is shown and every answer is checked against.
 *
 * Keyed on where the dialog CAME FROM, never on the session's runtime or its agent. A
 * driver reports its request as data and the registry has already put it on the session, so
 * re-reading a screen for it would be asking a question that has an authoritative answer; a
 * pane's menu exists nowhere but the capture, so it has to be parsed. Reading the session's
 * field first is also what makes this correct for a session with BOTH (there is none today,
 * and if one arrives the structured ask is the one with a correlation id to answer against).
 *
 * Getting this wrong is silent in the expensive direction: `ctx.menu` null for a driver
 * session means `planFromVerdict` sees no ask, so a verdict naming an option is delivered as
 * TYPED PROSE - a new turn the agent reads while still blocked on the request nobody
 * answered.
 */
function askOnScreen(session: Session, pane: string | null): PaneDialog | null {
  const reported = activePaneDialog(session);
  if (reported?.source === "driver") return reported;
  return dialogMenu(session.agent, pane);
}

// The Foreman worker: a standalone loop (run via `npm run foreman`) that drains
// the sessions' needs-you queue AND feeds each session's work queue, one session at
// a time, reviewing each in a FRESH tool-less model call so context never bleeds
// between sessions. It reaches the daemon only over the localhost API - it never
// touches the DB directly - so it is a plain client that can run in its own
// terminal, exactly as designed.
//
// In front of the full reviewer sits the cheap TRIAGE tier (see
// docs/plans/foreman-watcher/plan.md): a pure-code Tier 0 gate + a Haiku Tier 1
// router that dispose the easy cases and route only the hard ones up to the full
// (Tier 2) review. The `triage` config picks the posture: `off` (always Tier 2),
// `on` (cheap tier decides, full review only on route-up), or `shadow` (run both,
// act on the full review, log every divergence so the cheap tier is measured
// before it's trusted).

/** How often to poll while idle or disabled. */
const IDLE_MS = 4000;
/** Small breather between processing two sessions. */
const BETWEEN_MS = 400;
/**
 * How often to look for spend reports abandoned by an exited peer.
 *
 * A recovery interval, not a poll of anything live: what it finds belongs to runs that have
 * already finished and been paid for, so arriving half a minute late costs nothing, while
 * scanning on every pass of a loop that can spin at `BETWEEN_MS` would read the state
 * directory dozens of times a minute for no benefit.
 */
const SPEND_SWEEP_MS = 30_000;
let lastSpendSweepAt = 0;
/**
 * Minimum wall-clock gap between two full reviews of the *same* session. The marker
 * idempotency check already skips an unchanged episode for free; this floor stops a
 * session whose marker flaps (e.g. a terminal keyed on a moving `lastActivity`) from
 * starting a fresh model call every loop. Overridable for tests/tuning; default 60s.
 */
const EVAL_DEBOUNCE_MS = Number(process.env.FOREMAN_EVAL_DEBOUNCE_MS || 60_000);
/**
 * The Tier 1 router's own wall-clock cap, well under the full reviewer's 120s: this is Haiku
 * emitting one small object over a trimmed window, not Opus reading a 60-turn window (head
 * plus tail - see `client.transcript`) with the whole POLICY. The budgets must differ because `on` mode runs the two SERIALLY (the router, then the
 * full review on route-up), so sharing Tier 2's cap would let a degraded API double the serial
 * queue's worst case rather than fail fast. A timeout is just a provider failure to `triageSession`,
 * which routes up - i.e. degrades to exactly the pre-triage cost.
 */
const TRIAGE_TIMEOUT_MS = Number(process.env.FOREMAN_TRIAGE_TIMEOUT_MS || 30_000);

/**
 * Operational timings. Anything a human should reason about is ForemanConfig
 * (persisted, surfaced in ForemanBar); these are module constants with an env
 * override, following the FOREMAN_REVIEW_TIMEOUT_MS precedent.
 */
const SETTLE_MS = foremanSettleMs();
const PICKUP_TIMEOUT_MS = Number(process.env.FOREMAN_QUEUE_PICKUP_MS || 45_000);
/** How often the background timer renews the lease (3 misses = expiry). */
const LEASE_RENEW_MS = 30_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Consecutive review-failure strikes, so a transient blip retries instead of a permanent skip. */
const reviewFailures = new ReviewFailureTracker();
const workerHealth = new ForemanHealthTracker();
let healthPublisher: ForemanHealthPublisher | null = null;

function observeModel<T>(
  role: ForemanModelRole, cfg: ForemanConfig, session: Session | undefined,
  run: () => Promise<T>, operation: ForemanHealthOperation = role,
): Promise<T> {
  const runner = roleRunnerIds[role];
  return workerHealth.observe({
    operation, runner, model: resolveForemanModel(role, cfg, process.env, runner, providerModelIds).id, session,
  }, run);
}
/** Per-session cooldown so a flapping marker can't trigger back-to-back reviews. */
const evaluations = new EvaluationDebounce(EVAL_DEBOUNCE_MS);

/** Consecutive prompted-wrap-up attempts that got nowhere - see PromptedFailureTracker. */
const promptedFailures = new PromptedFailureTracker();
/** One pending-handoff line per held generation; see `PromptedHoldLog`. */
const promptedHolds = new PromptedHoldLog();

/** Log a held generation once, and forget holds that no longer exist. */
function notePromptedHold(session: Session, live: readonly Session[], candidate: PromptedCandidate): void {
  promptedHolds.retainOnly(new Set(live.map((s) => s.agentSessionId ?? s.id)));
  const cycle = session.workCycle;
  if (!cycle) return;
  if (candidate.kind !== "skip" || !candidate.operatorHold) {
    promptedHolds.forget(cycle.logicalKey);
    return;
  }
  if (!promptedHolds.shouldLog(cycle.logicalKey, cycle.generation)) return;
  log(`${session.name}: prompted automatic wrap-up pending - ${candidate.why}; send Resume automatic handoff to release it`);
}

/** Pre-claim reviewer failures are not recovery sends, so bound them separately. */
const SHIP_RECOVERY_REVIEW_FAILURE_CAP = 3;
const SHIP_RECOVERY_REVIEW_RETRY_MS = Number(
  process.env.FOREMAN_SHIP_RECOVERY_REVIEW_RETRY_MS || 60_000,
);
const shipRecoveryReviewFailures = new Map<string, {
  noteKey: string;
  strikes: number;
  nextAt: number;
  reason: string;
}>();
/** Reviewer terminal verdicts awaiting the daemon's required durable note write. */
const shipRecoveryReviewEscalations = new Map<string, {
  noteKey: string;
  summary: string;
}>();

/**
 * Consume one completed generation: the write that disarms the trigger, and the ONLY thing that clears
 * the strikes. Answers whether it landed, because every caller must abort on false - a
 * tick whose only write failed changed nothing, so reporting it as progress is what
 * makes the loop skip its IDLE_MS sleep and come straight back.
 */
async function consumePromptedCycle(
  client: ForemanClient,
  session: Session,
  candidate: Extract<PromptedCandidate, { kind: "check" | "retire" }>,
  /**
   * WHY this generation is being consumed. Required at every call site, because the
   * generation and its reason are one durable fact - see `SessionQueue.promptedDecision`.
   */
  decision: PromptedCompletionDisposition,
  opts?: { ask?: boolean; directHandoff?: PromptedDirectHandoffKind; expectedPlanPublication?: PlanPublicationContext },
): Promise<boolean> {
  const expectedIntent = {
    objective: candidate.objective,
    objectiveVersion: candidate.objectiveVersion,
    promptRevision: candidate.promptRevision,
    episodeKey: candidate.episodeKey,
  };
  // One bounded value for both the durable write and its audit line, so the log can never
  // carry a gap id or count the stored decision does not.
  const bounded = boundedDecision(decision);
  try {
    await client.consumePromptedGeneration(
      session.id,
      candidate.logicalKey,
      candidate.generation,
      expectedIntent,
      bounded,
      opts,
    );
    promptedFailures.onConsumed(candidate.logicalKey);
    noteDecisionLogWrite(recordCompletionDecision({
      at: Date.now(),
      sessionId: session.id,
      sessionName: session.name,
      taskKind: session.task?.kind ?? null,
      generation: candidate.generation,
      episodeKey: candidate.episodeKey,
      outcome: bounded.outcome,
      summary: bounded.summary,
      gaps: bounded.gaps,
    }));
    return true;
  } catch (err) {
    const failures = promptedFailures.onFailure(candidate.logicalKey, candidate.generation);
    log(
      `${session.name}: prompted wrap-up aborted - could not consume generation ` +
        `(${failures}x): ${String(err)}`,
    );
    return false;
  }
}

/** The last decision-log write failure reported, so a persistent one is logged once. */
let decisionLogFailure: string | null = null;

/**
 * Surface a `foreman.log` write failure without failing the tick that already consumed the
 * generation. Logged on the first failure, on a different failure, and on recovery - a CHANGE
 * is news, the same unwritable directory on every decision is not.
 */
function noteDecisionLogWrite(error: string | null): void {
  if (error === decisionLogFailure) return;
  if (error) log(`could not record a completion decision in foreman.log: ${error}`);
  else log("recording completion decisions in foreman.log again");
  decisionLogFailure = error;
}

/** This process's identity for the lease. New per start, by design. */
const WORKER_ID = `${process.pid}-${randomUUID().slice(0, 8)}`;
/** Whether we currently hold the worker lease. Owned by the renewal timer. */
let isLeader = false;
let foremanDraining = false;

/**
 * Renew the lease on a BACKGROUND TIMER, not from the loop. This is the
 * difference between a lease that works and one that hands the sessions to two
 * workers mid-verify.
 *
 * The loop blocks on a model call for up to 2 * REVIEW_TIMEOUT_MS = 240s, so a
 * lease renewed only by loop progress would have to outlive that - and a
 * "comfortably longer than one tick" TTL would expire mid-verify, let a standby
 * acquire, and run both workers. A model call is async I/O, so the event loop is
 * free throughout a verify and this timer fires ~8 times during one. That makes
 * the lease mean "this worker process is alive" rather than "this worker recently
 * finished a session", and keeps failover fast (90s, not 300s).
 */
function startLeaseRenewal(client: ForemanClient): void {
  const beat = async (): Promise<void> => {
    const r = await client.heartbeat(WORKER_ID);
    const was = isLeader;
    // A daemon we cannot reach means we CANNOT claim leadership: assuming it
    // because the ask failed is exactly how two workers end up draining the queue.
    isLeader = r?.leader ?? false;
    if (r) foremanDraining = r.liveRun === "draining";
    if (was && !isLeader) log("lost the lease - standing by");
    if (!was && isLeader) log("acquired the lease - this worker is the leader");
    // A heartbeat republishes even unchanged diagnostics after a daemon restart.
    if (isLeader) await healthPublisher?.flush(true);
  };
  void beat();
  setInterval(() => void beat(), LEASE_RENEW_MS).unref?.();
}

async function runAdmittedForemanWork<T>(client: ForemanClient, run: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  try {
    return await client.runWithLiveAdmission(WORKER_ID, run);
  } catch (error) {
    if (error instanceof LiveRunDraining) foremanDraining = true;
    throw error;
  }
}

async function main(): Promise<void> {
  // A standalone Foreman has no Electron parent to enrich its environment. Initialize the
  // same contract before any model runner can resolve or launch an agent CLI.
  await initializeExecutableEnvironment();
  const client = new ForemanClient();
  configureLlmAdmission((run) => runAdmittedForemanWork(client, run));
  healthPublisher = new ForemanHealthPublisher(workerHealth, async (snapshot) => {
    if (!isLeader) throw new Error("not the Foreman leader");
    await client.reportHealth(WORKER_ID, snapshot);
  });
  workerHealth.onChange = () => { void healthPublisher?.flush(); };
  // The daemon installs the same runner with a DB-backed resolver. This separate process
  // must not import that config module, so its resolver closes over the HTTP-refreshed
  // value below instead. It is installed before any path can spend.
  configureClaudeRunnerTransport(() => claudeTransport);
  // And Codex's, for the same reason and at the same moment. A worker that installed only
  // Claude's would answer the operator's saved transport correctly on one provider and
  // silently ignore it on the other - which is worse than not offering the choice, because
  // the panel says the choice took.
  configureCodexRunnerTransport(() => codexTransport);
  // And Gemini's, for the same reason again.
  configureGeminiRunnerTransport(() => geminiTransport);
  // This process's half of usage accounting, installed before anything can spend. The
  // worker never opens the database, so its runs reach the ledger the way everything else
  // it does reaches it - over a route. `void` rather than await: the runner reports on the
  // way out of a call that has already produced its answer, and blocking a review on an
  // accounting POST would let a slow daemon slow the loop down.
  setLlmSpendSink((report) => void client.reportSpend(report));
  // Anything a previous worker spent but never managed to report - it crashed, or was
  // restarted while the daemon was down. This is the moment that spend either reaches the
  // ledger or is lost for good, so it happens before the loop rather than on the first
  // report of this process's own.
  const recovered = loadSpendOutbox();
  if (recovered > 0) {
    log(`recovered ${recovered} undelivered spend report(s) from a previous run`);
    void flushPendingSpend();
  }
  installForemanShutdown(client, WORKER_ID, log);
  startLeaseRenewal(client);
  log(`Foreman worker started (${WORKER_ID}); watching the needs-you queue + session work queues.`);

  for (;;) {
    // Recovery for a peer that died while THIS worker kept running. Startup adoption cannot
    // cover that: the abandoned spool would sit unreported until some future process
    // happened to boot, which on a machine whose worker simply stays up is never.
    //
    // The cadence is the worker's rather than the client's, because this loop spins as fast
    // as BETWEEN_MS when it is busy and a scan on every pass would read the state directory
    // dozens of times a minute for reports that are in no hurry - they belong to runs that
    // already finished. Placed before the config read so it still runs while the daemon is
    // unreachable, and not gated on leadership: a standby that outlives the leader is
    // exactly who should be carrying the leader's last reports.
    if (Date.now() - lastSpendSweepAt >= SPEND_SWEEP_MS) {
      lastSpendSweepAt = Date.now();
      sweepSpendOutbox();
    }
    let cfg: ForemanConfig;
    try {
      cfg = await workerHealth.observe({ operation: "daemon" }, () => client.getConfig());
    } catch (err) {
      log(`daemon unreachable (${String(err)}); retrying…`);
      await sleep(IDLE_MS);
      continue;
    }

    // Foreman's own runner pick wins, and only when it HAS one. An unset `runner` is not
    // "claude" - it means the operator never chose here, so the answer is the app-wide
    // ladder (config, then `MISSION_LLM_RUNNER`, then the default), which only the daemon
    // can resolve because only it can see the config layer. Defaulting to a literal here
    // silently drops the env layer for the one subsystem that runs in its own process.
    //
    // Kept on the last known answer when the daemon can't say, rather than reset to the
    // default: a blip must not silently move the cheap tier onto a provider the operator
    // did not pick, and the next pass asks again anyway.
    // The Claude transport has no Foreman-local override. It follows the daemon's resolved
    // app-wide answer so a Settings edit reaches both processes on the next pass. One status
    // request carries both facts, and a transient failure retains both last-known values.
    const llmSelection = await client.llmSelection().catch(() => null);
    // Before the role resolution below, which walks past any provider missing from it.
    if (llmSelection) {
      availableRunners = llmSelection.availableRunners;
      providerModelIds = llmSelection.providerModelIds;
    }
    // PER ROLE. The app-wide rung is whatever the daemon last told us; the two above it -
    // the role's own provider and Foreman's group-level one - are read straight off the
    // config this pass already fetched. When the daemon cannot answer, this role's previous
    // resolution stands in as that bottom rung, which is what keeps a blip from moving a
    // role onto a provider the operator did not pick.
    roleRunnerIds = Object.fromEntries(
      FOREMAN_MODEL_ROLES.map((role) => [
        role,
        resolveForemanRunner(role, cfg, {
          id: llmSelection?.runner ?? roleRunnerIds[role],
          source: "config",
          unknown: null,
        }, (runner) => availableRunners.includes(runner)).id,
      ]),
    ) as Record<ForemanModelRole, LlmRunnerId>;
    for (const role of FOREMAN_MODEL_ROLES) {
      const runner = roleRunnerIds[role];
      const model = resolveForemanModel(role, cfg, process.env, runner, providerModelIds).id;
      workerHealth.useModel(role, runner, model);
      if (role === "review") workerHealth.useModel("ship-recovery", runner, model);
    }
    if (llmSelection) {
      claudeTransport = llmSelection.claudeTransport;
      codexTransport = llmSelection.codexTransport;
      geminiTransport = llmSelection.geminiTransport;
    }
    await syncBacklogPlanner(client, cfg, roleRunnerIds.backlog);
    if (isLeader) await publishBacklogPlannerHealth(client);

    // Identity and retry control are observed even while disabled, above. That way a
    // provider/model edit retires the old circuit immediately and the next enable starts
    // with the promised probe instead of reviving stale strikes.
    if (!cfg.enabled) {
      await sleep(IDLE_MS);
      continue;
    }

    // A non-leader IDLES, it does not exit - so it takes over cleanly when the
    // leader's lease expires (a crash, a Ctrl-C), which is the whole point of an
    // expiring lease. The lease gates the WHOLE loop, including triage: two
    // workers double-answering a needs-you prompt is a real harm too, and
    // pendingStillLive narrows that window without closing it (both can pass the
    // re-check and then both send).
    if (!isLeader || foremanDraining) {
      await sleep(IDLE_MS);
      continue;
    }

    // Once per pass, over HTTP like every other read: the worker never opens SQLite. An unread
    // flag is off, which is today's behaviour.
    const flags = await client.featureFlags().catch(() => null);
    const previews: PassPreviews = {
      editableIntent: flags !== null && resolveFeatureFlag(EDITABLE_INTENT_FLAG_ID, flags),
      workflowAutoSubmit: flags !== null && resolveFeatureFlag(WORKFLOW_AUTO_SUBMIT_FLAG_ID, flags),
      workflowsV2: flags !== null && resolveFeatureFlag(WORKFLOWS_V2_FLAG_ID, flags),
    };

    let targets: Session[] = [];
    let reviews: ReviewItem[] = [];
    try {
      const sessions = await client.sessions();
      reviews = await client.reviews();
      targets = tickTargets(sessions, cfg.wrapupTriggers);
      await sweepOrphanedQueues(client);
      workerHealth.success({ operation: "snapshot" });
    } catch (err) {
      workerHealth.failure({ operation: "snapshot" }, err);
      log(`snapshot failed (${String(err)})`);
      await sleep(IDLE_MS);
      continue;
    }

    // Whether this pass actually moved anything. A non-empty `targets` is NOT the
    // same question, and conflating them spins the loop at BETWEEN_MS forever:
    // `queueWantsATick` selects on `openCount > 0`, which is "this queue has
    // unfinished items", not "the machine can advance it" - and the summary it reads
    // can't tell those apart (a drafted item's `approvedAt` isn't in it). Every
    // NORMAL steady state of the feature is a target that decides `none` every tick:
    // a draft waiting on an Approve, an agent working, a delivered prompt inside its
    // pickup window. The needs-you half has the same shape once a prompt's marker is
    // handled. So the honest place to notice "nothing here right now" is the outcome,
    // not the selector - a pass that changed nothing has, by definition, nothing to
    // hurry back for, and IDLE_MS is the same latency an idle set of sessions already accepts.
    let advanced = false;

    // The FLEET-level step, run before the per-session ones and outside the
    // "no targets" bail below. The backlog is about sessions that DO NOT EXIST YET, so
    // gating it on `tickTargets` finding a live session with something to decide is
    // exactly backwards: the pass where the whole fleet is quiet is the pass most likely
    // to have capacity to launch into.
    try {
      if (await workerHealth.observe({ operation: "autopilot" }, () =>
        withForemanLiveSettlement(() => runBacklogAutopilot(client, cfg)))) advanced = true;
    } catch (err) {
      if (!(err instanceof LiveRunDraining)) log(`backlog autopilot failed (${String(err)})`);
    } finally {
      await publishBacklogPlannerHealth(client);
    }
    if (foremanDraining) continue;

    // A fleet-level loop over external engine halts. The Conductor switch is independent of
    // backlog autopilot, but the worker lease and Foreman's own master switch still gate it.
    try {
      if (await workerHealth.observe({ operation: "pipeline" }, () => runPipelineTriage(client))) advanced = true;
    } catch (err) {
      log(`pipeline triage failed (${String(err)})`);
    }

    // Also fleet-level, and outside the "no targets" bail for the same reason: a session
    // whose PR needs following through has, by definition, parked - it is exactly the
    // quiet fleet this pass most needs to look at, and it is never a `tickTargets` pick.
    //
    // Returns the sessions it typed into, so the per-target loop below can leave them
    // alone THIS pass: `promptedWantsATick` keeps a prompted-armed idle session selected
    // forever (the card summary can't see it is already wrapped up), so a session can be
    // both a follow-through nudge here and a wrap-up target below - and typing both into
    // one pane in one pass is the double-send the whole worker is built to avoid. The
    // follow-up wins; next pass the session is working on it and the wrap-up correctly
    // stands down on its own.
    let nudgedThisPass = new Set<string>();
    try {
      nudgedThisPass = await workerHealth.observe({ operation: "followup" }, () => runReviewFollowup(client, cfg));
      if (nudgedThisPass.size > 0) advanced = true;
    } catch (err) {
      log(`review follow-through failed (${String(err)})`);
    }

    // Pre-PR recovery is the last fleet-level pane owner. It runs after review
    // follow-through so an existing pull request always wins, and receives that pass's
    // claimed ids so no session can get both instructions. Its daemon claim repeats every
    // ownership/current-state check immediately before delivery and remains unknown on a
    // lost response, so a worker restart cannot turn uncertainty into a double-send.
    try {
      const recovered = await workerHealth.observe({ operation: "ship-recovery" }, () =>
        withForemanLiveSettlement(() => runShipShepherd(client, cfg, nudgedThisPass, previews)));
      for (const id of recovered) nudgedThisPass.add(id);
      if (recovered.size > 0) advanced = true;
    } catch (err) {
      if (!(err instanceof LiveRunDraining)) log(`pre-PR ship recovery failed (${String(err)})`);
    }

    // Beside the shepherd, the unstarted-workflow net's due-time pass: a bound workflow whose
    // countdown ran out is submitted through the daemon's claim route, which re-checks everything
    // and wins only the record the shepherd's send armed. It never types into a pane.
    try {
      const submitted = await workerHealth.observe({ operation: "ship-recovery" }, () => runUnstartedAutoSubmit(client, cfg, previews, nudgedThisPass));
      for (const id of submitted) nudgedThisPass.add(id);
      if (submitted.size > 0) advanced = true;
    } catch (err) {
      log(`unstarted-workflow auto-submit failed (${String(err)})`);
    }

    if (targets.length === 0) {
      if (!advanced) await sleep(IDLE_MS);
      continue;
    }

    for (const session of targets) {
      // Skip a session the follow-through pass already typed into this pass - see
      // `nudgedThisPass`. Its wrap-up (if any) waits one pass rather than landing a second
      // instruction in the same pane.
      if (nudgedThisPass.has(session.id)) continue;
      // Honour a mid-drain disable/mode change without finishing the whole list.
      try {
        cfg = await workerHealth.observe({ operation: "daemon" }, () => client.getConfig());
      } catch {
        break;
      }
      if (!cfg.enabled || !isLeader || foremanDraining) break;

      try {
        if (await workerHealth.observe({ operation: "session", session }, () =>
          withForemanLiveSettlement(() => processTarget(client, cfg, session, reviews, nudgedThisPass, previews)))) advanced = true;
      } catch (err) {
        if (err instanceof LiveRunDraining) break;
        log(`error processing ${session.name} (${session.id}): ${String(err)}`);
      }
      await sleep(BETWEEN_MS);
    }

    if (!advanced) await sleep(IDLE_MS);
  }
}

/**
 * How long a task autopilot just acted on stays off the table.
 *
 * A belt-and-braces guard on top of the daemon's own: `POST /api/tasks/:id/dispatch`
 * flips the task out of `backlog` before it answers, so the ordinary read already sees
 * it as taken. This covers the cases where that is not enough - a response that never
 * arrives (leaving us unsure whether it landed), a daemon restart mid-launch - because
 * the failure it prevents is two agents and two worktrees on one task, which is far
 * more expensive than a task waiting an extra minute.
 */
const ACTED_TTL_MS = 60_000;
/**
 * How long serial mode lasts before the planner is given another chance.
 *
 * Exhaustion has to be TIME-BOXED. The cap is there to stop a broken planner burning a
 * model call every few seconds, and the states that trip it - an API outage, a rate
 * limit - are overwhelmingly transient, so a permanent latch would mean a two-minute
 * blip degrades scheduling until somebody notices and restarts the worker. Long enough
 * that a genuinely broken planner is still costing a call per interval, not per tick.
 */
const PLAN_RETRY_MS = Number(process.env.FOREMAN_BACKLOG_RETRY_MS || 10 * 60_000);
/** First wait after the daemon refuses a plan write; doubles per consecutive failure. */
const PLAN_STORE_BACKOFF_MS = Number(process.env.FOREMAN_BACKLOG_STORE_BACKOFF_MS || 15_000);
/** Ceiling on that doubling, so a long outage still retries at a sane rate. */
const PLAN_STORE_BACKOFF_MAX_MS = 10 * 60_000;
const backlogPlanner = new BacklogPlannerCircuit({
  failureCap: PLAN_FAILURE_CAP,
  retryMs: PLAN_RETRY_MS,
  storeBackoffMs: PLAN_STORE_BACKOFF_MS,
  storeBackoffMaxMs: PLAN_STORE_BACKOFF_MAX_MS,
});
/** Task id -> when autopilot last acted on it. Deliberately in memory: see ACTED_TTL_MS. */
const recentlyActed = new Map<string, number>();
/**
 * How long a session that refused an assign stays off the target list.
 *
 * Longer than `ACTED_TTL_MS` because the refusals are a different kind of fact. A task
 * stamp guards a request whose outcome we never learned, which resolves itself in
 * seconds; an assign refusal is a STATE - a checkout holding uncommitted work, a wedged
 * pane - that a human has to change. Retrying it every minute would put a `git status`
 * and a `rev-list` on that session forever for no chance of a different answer, and the
 * moment the human does clear it the session is picked up on the next expiry anyway.
 */
const REFUSED_TTL_MS = 10 * 60_000;
/** Session id -> when it last refused an assign. See `REFUSED_TTL_MS`. */
const refusedAssign = new Map<string, number>();
/** Last operator retry signal observed from the daemon. */
let backlogRetryGeneration = 0;
/** Daemon instance that holds the last accepted health projection. */
let backlogProjectionEpoch = "";
/** Last health projection the daemon accepted, so a steady state costs no extra POSTs. */
let publishedPlannerHealth = "";
/**
 * The last thing the backlog said, so a steady state is logged ONCE.
 *
 * Without this the ordinary resting state of the feature - "at the agent ceiling",
 * "the backlog is empty" - writes a line every IDLE_MS, forever, which is how a log
 * stops being read at all. A CHANGE is news; the same answer for the ninth time is not.
 */
let lastBacklogNote = "";

/** Drop expired entries, then hand the machine the ids that are still off the table. */
function actedTaskIds(now: number): Set<string> {
  for (const [id, at] of recentlyActed) {
    if (now - at >= ACTED_TTL_MS) recentlyActed.delete(id);
  }
  return new Set(recentlyActed.keys());
}

/** Drop expired entries, then hand the machine the sessions still off the target list. */
function refusedSessionIds(now: number): Set<string> {
  for (const [id, at] of refusedAssign) {
    if (now - at >= REFUSED_TTL_MS) refusedAssign.delete(id);
  }
  return new Set(refusedAssign.keys());
}

/** Resolve effective planner changes and process a manual retry signal once per worker. */
async function syncBacklogPlanner(
  client: ForemanClient,
  cfg: ForemanConfig,
  runner: LlmRunnerId,
): Promise<void> {
  const identity = { runner, model: backlogModel(cfg, runner, providerModelIds) };
  const changed = backlogPlanner.setIdentity(identity);
  if (changed === "changed") {
    lastBacklogNote = "";
    log(`backlog: provider/model changed to ${identity.runner}/${identity.model}; probing now`);
  }

  const control = await client.plannerControl().catch(() => null);
  if (control && control.projectionEpoch !== backlogProjectionEpoch) {
    backlogProjectionEpoch = control.projectionEpoch;
    publishedPlannerHealth = "";
  }
  if (control && control.retryGeneration !== backlogRetryGeneration) {
    if (control.retryGeneration === 0) {
      backlogRetryGeneration = 0;
    } else if (control.retryClaimedBy === WORKER_ID) {
      // Also covers a lost claim response: the daemon's assignment is the durable fact
      // for this daemon/worker lifetime, and this process has not handled it locally yet.
      backlogRetryGeneration = control.retryGeneration;
      backlogPlanner.requestProbe();
      lastBacklogNote = "";
      log("backlog: operator requested an immediate dependency-planner retry");
    } else if (control.retryClaimedBy) {
      // A previous worker already consumed this generation. Remember it locally so a
      // worker-only restart cannot replay an old click forever.
      backlogRetryGeneration = control.retryGeneration;
    } else if (
      await client.claimPlannerRetry(WORKER_ID, control.retryGeneration).catch(() => false)
    ) {
      backlogRetryGeneration = control.retryGeneration;
      backlogPlanner.requestProbe();
      lastBacklogNote = "";
      log("backlog: operator requested an immediate dependency-planner retry");
    }
  }
}

/** Publish only changes, retrying a missed projection on the next ordinary worker pass. */
async function publishBacklogPlannerHealth(client: ForemanClient, now = Date.now()): Promise<void> {
  const health = backlogPlanner.health(now);
  if (!health) return;
  const serialized = JSON.stringify(health);
  if (serialized === publishedPlannerHealth) return;
  try {
    await client.reportPlannerHealth(WORKER_ID, health);
    publishedPlannerHealth = serialized;
  } catch {
    // Projection only. A down daemon already stops scheduling through the normal reads,
    // and the unchanged report is attempted again next pass.
  }
}

/**
 * Whether the daemon's answer positively means nothing was typed and nothing started.
 *
 * The documented refusals only: 404 for a task that is gone, 409 for a state conflict
 * (already dispatched, agent busy, wrong repo, pane locked). Those leave the task
 * exactly where it was, so the guard can be released and the item tried again at once.
 *
 * Anything else HOLDS the guard, and a 500 is the case that matters: `TaskManager.assign`
 * types the prompt before it claims the row, and the claim is a synchronous SQLite write
 * that can throw. That answer means the agent may already be working on the task while
 * the row still reads `backlog` - releasing there would type the same task into the same
 * pane again on the very next tick.
 */
function taskRefused(status: number): boolean {
  return status === 404 || status === 409;
}

/** Log a backlog outcome only when it differs from the last one. */
function noteBacklog(msg: string): void {
  if (!msg || msg === lastBacklogNote) return;
  lastBacklogNote = msg;
  log(`backlog: ${msg}`);
}

/** Policy knobs from config; timings from the module constants, as the queue does. */
function backlogConfig(cfg: ForemanConfig): BacklogConfig {
  return {
    enabled: cfg.autoBacklog,
    maxSessions: cfg.maxSessions,
    allowlist: cfg.repoAllowlist,
    // The SAME gate the queue's sends and the auto-wrap-up clear. Launching an agent and
    // typing a task into someone's pane are both live acts; neither happens in dry-run.
    mayActLive: cfg.mode === "live",
    settleMs: SETTLE_MS,
    respectOpenPrs: cfg.backlogRespectOpenPrs,
    planExhausted: backlogPlanner.serial(),
  };
}

/**
 * The backlog's tick: ask the pure machine what to do, then do exactly that one thing.
 *
 * Same decide-then-act shape as `processTarget`, and for the same reason - all the
 * precedence lives in `decideBacklogTick`, so it can be read as a table and cannot
 * drift into the loop. This function only performs I/O and reports whether anything
 * moved.
 *
 * "Anything moved" is judged strictly. A refused assign, a failed plan write and a
 * failed launch all return FALSE even though work was attempted: the loop reads a true
 * as "come straight back", and every one of those states persists, so claiming progress
 * for them turns a broken daemon route into a request storm - and, on the plan path, a
 * model call every BETWEEN_MS.
 */
async function runBacklogAutopilot(client: ForemanClient, cfg: ForemanConfig): Promise<boolean> {
  if (!cfg.autoBacklog) return false;

  // The operator's launch hold: Pause all with launches held, or a priority session. Asked
  // first and on its own, so a paused fleet costs one GET a tick and no plan. A daemon that
  // predates the route answers with an error, which holds nothing; the daemon's own refusal
  // in `TaskManager` is the backstop either way.
  const pause = await client.pauseState().catch(() => null);
  if (pause && ((pause.fleet?.holdDispatch ?? false) || pause.priority !== null)) {
    noteBacklog(pause.priority ? "holding launches while a priority session runs" : "holding launches while everything is paused");
    return false;
  }

  // Three reads, concurrently - all cheap loopback GETs against state the daemon already
  // holds in memory. A failed read decides nothing: the machine's inputs would be
  // partial, and a partial task list reads as spare capacity.
  const snapshot = await Promise.all([
    client.sessions(),
    client.tasks(),
    client.backlogPlan().catch(() => null),
  ]).catch(() => null);
  if (!snapshot) return false;
  const [sessions, tasks, storedPlan] = snapshot;

  const now = Date.now();
  // Read before the re-arm starts its probe, so a plan that lands can say the degradation
  // ended rather than letting the in-flight recovery erase the transition worth announcing.
  const degradedBefore = backlogPlanner.health(now)?.state === "degraded";
  if (backlogPlanner.rearm(now)) {
    lastBacklogNote = "";
    log(
      `backlog: retrying the dependency read after ${Math.round(PLAN_RETRY_MS / 1000)}s ` +
        `of scheduling one at a time`,
    );
  }
  // A provider/model edit or operator retry must probe even when the old stored plan still
  // covers every task. Feeding null through the existing stale-plan decision is the narrow
  // way to request that read without adding a second scheduling path.
  const plan = backlogPlanner.shouldProbe() ? null : storedPlan;
  const action = decideBacklogTick({
    tasks,
    sessions,
    plan,
    cfg: backlogConfig(cfg),
    now,
    // The machine skips these and takes the next item it can act on. Kept here rather
    // than in the machine because it is a fact about THIS PROCESS's recent history, not
    // about the state of the world.
    recentlyActed: actedTaskIds(now),
    // Same reasoning, one level over: sessions that have already turned an assign down.
    // Without this a sticky refusal picks the same pair every tick and the backlog never
    // reaches the dispatch that would have moved it. See `unassignable`.
    unassignable: refusedSessionIds(now),
  });

  if (action.kind === "none") {
    noteBacklog(action.why);
    return false;
  }

  if (action.kind === "plan") {
    if (now < backlogPlanner.storeRetryAt()) {
      noteBacklog("waiting to retry the plan - the daemon refused the last write");
      return false;
    }
    const identity = backlogPlanner.health(now);
    if (!identity) return false;
    const effort = roleEffort(cfg, "backlog", identity.runner, identity.model);
    const result = await workerHealth.observe(
      { operation: "backlog", runner: identity.runner, model: identity.model },
      () => planBacklog(
        action.tasks, identity.model, identity.runner,
        effort,
      ),
      // planBacklog builds zero/one-task plans locally. Observe every failure, but only
      // a real provider call can establish recovery from a previous model error.
      { recoverOnSuccess: action.tasks.length >= 2 },
    );
    if (result.kind === "failed") {
      backlogPlanner.onPlanningFailure(result.reason, Date.now());
      const health = backlogPlanner.health(Date.now())!;
      noteBacklog(
        `could not read the dependencies (${health.failureCount}x): ${health.lastError}` +
          (health.state === "degraded" ? " - scheduling one at a time instead" : ""),
      );
      return false;
    }
    try {
      await workerHealth.observe({ operation: "backlog" }, () => client.putBacklogPlan(result.plan));
    } catch (err) {
      // NOT a planning failure - the model answered fine, the daemon refused the write.
      // Counted and backed off separately so a broken route does not spend the
      // planner's strikes, though at its own cap it degrades the same way.
      backlogPlanner.onStoreFailure(err, Date.now());
      const health = backlogPlanner.health(Date.now())!;
      const retrySeconds = Math.max(
        0,
        Math.round((backlogPlanner.storeRetryAt() - Date.now()) / 1000),
      );
      noteBacklog(
        `planned the backlog but could not store it (${health.failureCount}x, retrying in ` +
          `${retrySeconds}s)` +
          (health.state === "degraded"
            ? " - scheduling one at a time meanwhile"
            : "") +
          `: ${health.lastError}`,
      );
      return false;
    }
    backlogPlanner.onSuccess();
    // Reset the change-only log: the next outcome is news whatever it says, because the
    // whole picture just moved.
    lastBacklogNote = "";
    log(
      `backlog: read ${result.plan.entries.length} item(s)` +
        (result.plan.note ? ` - ${result.plan.note}` : ""),
    );
    if (degradedBefore) log("backlog: scheduling from the plan again, not one at a time");
    return true;
  }

  if (action.kind === "assign") {
    // Stamped BEFORE the call, not after: the failure this guards against is a request
    // whose outcome we never learn, and a stamp that only happens on success is exactly
    // the one that is missing then.
    recentlyActed.set(action.task.id, now);
    const r = await client.assignTask(action.task.id, action.session.id);
    if (!r.ok) {
      // Released only on a documented refusal, which is positive knowledge that nothing
      // was typed; held on anything that leaves us unsure whether text reached the pane.
      // Holding it always would walk the whole ready set out of reach one item per tick
      // while a single pane stayed locked.
      if (taskRefused(r.status)) recentlyActed.delete(action.task.id);
      // The session, not the task, is what was wrong with this pairing - the same task
      // is very likely fine on the next agent, or in a fresh worktree. Stamped on a
      // documented refusal only: a 5xx or a dropped connection says nothing about the
      // session, and could have typed. And only when the daemon attributes the refusal
      // to the session, since a task that left the backlog says nothing about the agent
      // that was offered it - see `assignRefusalParksSession`.
      if (taskRefused(r.status) && assignRefusalParksSession(r.scope)) {
        refusedAssign.set(action.session.id, now);
      }
      noteBacklog(`could not hand "${oneLine(action.task.title)}" over - ${r.error}`);
      return false;
    }
    refusedAssign.delete(action.session.id);
    lastBacklogNote = "";
    log(`backlog: handed "${oneLine(action.task.title)}" to ${action.session.name} (${action.why})`);
    return true;
  }

  recentlyActed.set(action.task.id, now);
  const r = await client.dispatchTask(
    action.task.id,
    cfg.backlogDefaultModel[action.task.agent] ?? null,
  );
  if (!r.ok) {
    if (taskRefused(r.status)) recentlyActed.delete(action.task.id);
    noteBacklog(`could not launch "${oneLine(action.task.title)}" - ${r.error}`);
    return false;
  }
  lastBacklogNote = "";
  log(`backlog: launched an agent for "${oneLine(action.task.title)}" (${action.why})`);
  return true;
}

/**
 * Session id -> PR key -> what we have already relayed about that pull request (see
 * `FollowupMark`).
 *
 * Two levels rather than one, because a session can own several pull requests at once - a
 * multi-repo task opens one per repository it changed - and their review histories are
 * independent. A flat session-keyed map made each pull request's mark evict its sibling's:
 * the evicted one then reads as never-nudged, its feedback is relayed again, and it evicts
 * the first back. The outer key is pruned to the live fleet; the inner map is pruned to the
 * pull requests that are still open, which is what the flat map's eviction used to do.
 *
 * In-memory, like `recentlyActed` and the failure trackers, and justified the same way:
 * the lease guarantees a single worker, so this is the only reader/writer, and the cost
 * of losing it on a restart is bounded to ONE re-nudge per PR still carrying feedback - a
 * duplicate "go fix your PR" typed at an idle agent. That is low harm next to the DB
 * column, route and migration a durable version would cost, and unlike the prompted
 * wrap-up's marker this action does not PUSH, so a rare double is a repeated instruction,
 * not a repeated pull request. Pruned to the live session set each pass so it cannot grow
 * without bound.
 */
const reviewNudged = new Map<string, Map<string, FollowupMark>>();

/**
 * The reasons already logged for each session's pull request in its current Inspector round, so
 * a held PR is logged once per round and reason rather than every pass. Keyed by `noteKeyOf`, so
 * a re-minted session id does not log the same hold again.
 */
const heldLogged = new Map<string, Map<string, { round: number; reasons: Set<string> }>>();

/**
 * Forget departed sessions, and, once the adoption read succeeded, the held PRs no card follows
 * through on any more. Pruned against every card sharing a note key, because an exited card and
 * its re-minted successor can follow different PRs, and pruning each alone would erase the
 * other's history every pass.
 */
function pruneHeldLogged(sessions: readonly Session[], adopted: AdoptedInspection[] | null): void {
  const followed = new Map<string, Set<string>>();
  for (const session of sessions) {
    const key = noteKeyOf(session);
    const prKeys = followed.get(key) ?? new Set<string>();
    if (adopted) for (const pr of reviewFollowupPrs(session, adopted)) prKeys.add(pr.prKey);
    followed.set(key, prKeys);
  }
  for (const [key, logged] of heldLogged) {
    const prKeys = followed.get(key);
    if (!prKeys) {
      heldLogged.delete(key);
      continue;
    }
    if (!adopted) continue;
    for (const prKey of logged.keys()) if (!prKeys.has(prKey)) logged.delete(prKey);
    if (logged.size === 0) heldLogged.delete(key);
  }
}

function logHeldFindings(session: Session, pr: FollowupPr, why: string, open: number): void {
  if (open === 0 || ROUTINE_FOLLOWUP_SKIPS.has(why)) return;
  const round = pr.inspector?.round ?? 0;
  const key = noteKeyOf(session);
  const logged = heldLogged.get(key) ?? new Map<string, { round: number; reasons: Set<string> }>();
  heldLogged.set(key, logged);
  let held = logged.get(pr.prKey);
  // Rounds only advance; a card whose summary lags would otherwise reset the newer history every pass.
  if (held && round < held.round) return;
  if (!held || held.round !== round) {
    held = { round, reasons: new Set() };
    logged.set(pr.prKey, held);
  }
  if (held.reasons.has(why)) return;
  held.reasons.add(why);
  log(`${session.name}: holding ${open} GitHub Inspector finding(s) on ${pr.prKey} (round ${round}) - ${why}`);
}

/**
 * Fold this pass's observation into every one of a session's open pull requests, and forget
 * the ones that are no longer open. Returns the session's marks, which is also what the map
 * now holds for it.
 *
 * Every open pull request, not only the one about to be nudged, for the reason
 * `advanceFollowupMark` gives: a CI recovery seen while the session was working has to be
 * remembered so the next failure re-arms once it parks.
 */
function observeFollowupMarks(
  sessionId: string,
  prs: FollowupPr[],
  keepUnseen = false,
): Map<string, FollowupMark> {
  const prior = reviewNudged.get(sessionId);
  // An unseen PR is not a closed one when the adoption read failed, and dropping its mark
  // would relay the same round again once the read recovers.
  const next = new Map<string, FollowupMark>(keepUnseen ? prior : undefined);
  for (const pr of prs) next.set(pr.prKey, advanceFollowupMark(prior?.get(pr.prKey) ?? null, pr));
  reviewNudged.set(sessionId, next);
  return next;
}

let adoptedReadFailing = false;

/**
 * The open pull requests the Inspector adopted, projected for `reviewFollowupPrs`, or null when
 * either read failed. A failure is logged once per streak, and the pass follows through on
 * session cards alone.
 */
async function readAdoptedInspections(client: ForemanClient): Promise<AdoptedInspection[] | null> {
  try {
    const [rows, inspectorCfg] = await Promise.all([client.openInspections(), client.inspectorConfig()]);
    adoptedReadFailing = false;
    return rows.map((row) => ({ row, inspector: inspectorSummaryOf(row, inspectorCfg) }));
  } catch (err) {
    if (!adoptedReadFailing) {
      log(
        `could not read the GitHub Inspector's open pull requests - following through on ` +
          `session cards only until it recovers (${String(err)})`,
      );
    }
    adoptedReadFailing = true;
    return null;
  }
}

/**
 * The review follow-through pass: nudge each parked session whose OPEN pull request
 * carries feedback nobody is acting on - unresolved Inspector comments, a failing CI, or
 * both - back onto it.
 *
 * Decide-then-act, like every other step: all the precedence lives in
 * `decideReviewFollowup` (pure, testable), and this only reads the fleet and types.
 * Immediately before each send it re-reads the session and config and repeats the same
 * decision against the fresh fleet.
 *
 * A nudge that includes findings needs their text, which the snapshot does not carry. That
 * read happens BEFORE the freshness recheck, never after it: every request between the
 * recheck and the inject is a window in which the session can start working, need a human,
 * gain a queue or a workflow, and a gate decided on the older state would not see it. So the
 * order is read the findings, re-read the fleet, decide once on both, then type. The fresh
 * decision also refuses findings read for a different Inspector round than the snapshot it
 * stamps (see `ReviewFollowupInput.findingsRound`).
 *
 * A failed findings read is logged and holds: nothing is stamped or typed, and the next pass
 * reads again. Findings resolved by the time of the read drop out of the decision; with
 * nothing else new to say it skips, again without stamping.
 *
 * Returns the ids of the sessions whose pane it claimed this pass - a send that landed,
 * or one that threw but MAY have reached the composer - so the caller can both judge
 * progress (a non-empty set means come straight back) and keep the per-target loop from
 * landing a second instruction in a pane this pass already touched. Only a send the
 * daemon POSITIVELY reports as undelivered is left out, which frees that session to be
 * retried next pass and typed into by the target loop now; it is also the one case whose
 * marker is restored, so the same feedback remains actionable. A pass that claims no pane
 * lets the loop sleep IDLE_MS rather than spinning - and a claimed-but-unconfirmed pane
 * cannot spin either, because its marker is kept, so the next pass sees "already nudged"
 * and does nothing.
 */
export async function runReviewFollowup(
  client: ForemanClient,
  cfg: ForemanConfig,
  holdsLease: () => boolean = () => isLeader,
): Promise<Set<string>> {
  const nudged = new Set<string>();

  const sessions = await client.sessions().catch(() => null);
  if (!sessions) return nudged;

  // Drop markers for sessions that have gone away, so the map tracks the live fleet.
  const liveIds = new Set(sessions.map((s) => s.id));
  for (const id of reviewNudged.keys()) if (!liveIds.has(id)) reviewNudged.delete(id);
  const adopted = await readAdoptedInspections(client);
  pruneHeldLogged(sessions, adopted);
  const shipping = await client.shippingConfig().catch(() => null);
  const now = Date.now();
  for (const session of sessions) {
    // No open PR anywhere: forget this session's marks - a merged/closed PR is done, and a
    // later new PR starts fresh. Everything below is scoped to pull requests a mark can be
    // keyed to.
    const prs = reviewFollowupPrs(session, adopted ?? []);
    if (prs.length === 0) {
      if (adopted) reviewNudged.delete(session.id);
      continue;
    }

    // Fold this pass's observation (a CI recovery, or a new PR) into every mark and PERSIST
    // them, for EVERY open pull request - not only the one about to be nudged - because that
    // recovery is what re-arms CI once the session parks. See `advanceFollowupMark`.
    const marks = observeFollowupMarks(session.id, prs, adopted === null);

    // A workflow is another writer to this pane and checkout. Failure to read ownership
    // is a reason to hold, never permission to type across an owner we could not observe.
    // One read for the session, not one per pull request: the ownership it answers is the
    // session's, and the pull requests below share the pane it is about.
    const workflowRuns = await client.workflowRuns(noteKeyOf(session)).catch(() => null);
    if (!workflowRuns) continue;

    // AT MOST ONE NUDGE PER SESSION PER PASS, primary repository first. The pull requests
    // share one pane and one turn, so relaying two at once would interleave two instructions
    // into a turn expecting neither - the same rule phase 3 gave concurrent review runs'
    // deliveries. The rest keep their feedback pending and are offered on a later pass, once
    // this one has been acted on and the session parks again.
    for (const pr of prs) {
      const decision = decideReviewFollowup({
        session,
        pr,
        // The real fleet, not a one-element list: `reportBucket` needs it to tell a gate
        // this session is driving from one that needs a human.
        bucket: reportBucket(session, sessions),
        mayActLive: foremanMayActLive(cfg, session.cwd, session.repoRoot),
        workflowOwnsSession: workflowHoldsReviewFollowup(workflowRuns),
        mark: marks.get(pr.prKey) ?? null,
        // A session only a released run owns is followed through on without CodeRabbit and
        // stack prompts, whose inject guards still refuse while any run is open.
        cfg: {
          trackReviewComments: cfg.trackReviewFeedback,
          codeRabbitAutoResolve: shipping?.codeRabbitAutoResolve === true && !workflowReleasedFollowupOnly(workflowRuns),
          trackCiFailures: cfg.trackCiFailures,
          stackPrompts: !workflowReleasedFollowupOnly(workflowRuns),
          settleMs: SETTLE_MS,
        },
        now,
      });
      if (decision.kind === "skip") {
        logHeldFindings(session, pr, decision.why, heldFindingsCount(pr));
        continue;
      }

      // The findings' text, read before the freshness recheck below so that recheck is the
      // last thing observed before typing. A failed read holds the whole session this pass.
      let read: InspectorFindingsResponse | null = null;
      if (decision.kind === "read-findings") {
        read = await readReviewFindings(client, session, decision.prKey);
        if (!read) break;
      }

      // The adopted rows are re-read with the fleet, so an adopted-only PR that closed in the
      // window is noticed exactly as a card PR would be.
      const [freshCfg, freshSessions, freshShipping, freshAdopted] = await Promise.all([
        client.getConfig().catch(() => null),
        client.sessions().catch(() => null),
        client.shippingConfig().catch(() => null),
        readAdoptedInspections(client),
      ]);
      if (!freshCfg || !freshSessions || !holdsLease()) break;

      const fresh = resolveLiveSession(freshSessions, noteKeyOf(session));
      if (!fresh || paneKeyOf(fresh) !== paneKeyOf(session)) break;

      // Re-read workflow ownership at the same freshness boundary as session/config. A run
      // may have been bound after the first decision but before this pane was about to move.
      const freshWorkflowRuns = await client.workflowRuns(noteKeyOf(fresh)).catch(() => null);
      if (!freshWorkflowRuns) break;

      // Re-observe against the fresh snapshot, carrying the marks across an id re-mint. This
      // is what stops the freshness recheck from discarding a recovery the first read saw.
      // The pull request has to still be there: it may have merged, or been closed, in the
      // window this recheck exists to notice.
      if (fresh.id !== session.id) {
        const carried = reviewNudged.get(session.id);
        if (carried && !reviewNudged.has(fresh.id)) reviewNudged.set(fresh.id, carried);
        reviewNudged.delete(session.id);
      }
      const freshPrs = reviewFollowupPrs(fresh, freshAdopted ?? []);
      const freshPr = freshPrs.find((candidate) => candidate.prKey === pr.prKey);
      if (!freshPr) break;
      const freshMarks = observeFollowupMarks(fresh.id, freshPrs, freshAdopted === null);
      const freshMark = freshMarks.get(freshPr.prKey) ?? null;

      const freshDecision = decideReviewFollowup({
        session: fresh,
        pr: freshPr,
        bucket: reportBucket(fresh, freshSessions),
        mayActLive: foremanMayActLive(freshCfg, fresh.cwd, fresh.repoRoot),
        workflowOwnsSession: workflowHoldsReviewFollowup(freshWorkflowRuns),
        mark: freshMark,
        cfg: {
          trackReviewComments: freshCfg.trackReviewFeedback,
          codeRabbitAutoResolve: freshShipping?.codeRabbitAutoResolve === true && !workflowReleasedFollowupOnly(freshWorkflowRuns),
          trackCiFailures: freshCfg.trackCiFailures,
          stackPrompts: !workflowReleasedFollowupOnly(freshWorkflowRuns),
          settleMs: SETTLE_MS,
        },
        now: Date.now(),
        ...(read ? { findings: read.findings, findingsRound: read.pr.round } : {}),
      });
      // Findings that appeared between the two reads are the next pass's to send: this pass
      // read none, so it has no text to type.
      if (freshDecision.kind === "skip") {
        logHeldFindings(
          fresh,
          freshPr,
          heldSkipReason(freshPr, freshDecision.why, read?.pr.round, freshCfg.trackReviewFeedback),
          heldFindingsCount(freshPr, read?.findings, read?.pr.round),
        );
      }
      if (freshDecision.kind !== "nudge" || !holdsLease()) break;

      // Stamp BEFORE the inject, then retract ONLY on positive evidence nothing landed -
      // the `recentlyActed` discipline. A request whose outcome we never learn keeps the
      // stamp, because a lost response must not become a second nudge; a delivery the
      // daemon reports as refused restores the pre-nudge mark to retry on a later pass.
      freshMarks.set(freshDecision.prKey, freshDecision.mark);
      try {
        await client.inject(fresh.id, freshDecision.payload, freshDecision.codeRabbit, freshDecision.stack);
      } catch (err) {
        // Only a delivery the daemon POSITIVELY reported as undelivered frees this session:
        // its previous mark is restored so it re-nudges, and it is NOT claimed, so the
        // target loop may act on it now. Any other failure - a lost response, an unrecognised
        // throw - is treated as "may have reached the composer" (the same conservative
        // reading `queue-apply`'s `mayHaveLanded` makes): keep the mark and claim the pane,
        // so nothing types a wrap-up on top of a follow-up that might already be sitting there.
        const confirmedUndelivered = err instanceof InjectError && !err.mayHaveLanded;
        if (confirmedUndelivered) {
          if (freshMark) freshMarks.set(freshDecision.prKey, freshMark);
          else freshMarks.delete(freshDecision.prKey);
        } else {
          nudged.add(session.id);
          nudged.add(fresh.id);
        }
        log(`${fresh.name}: could not nudge the PR follow-through (${String(err)})`);
        break;
      }
      nudged.add(session.id);
      nudged.add(fresh.id);
      log(`${fresh.name}: nudged to follow through on its PR - ${freshDecision.reason}`);
      break;
    }
  }
  return nudged;
}

/**
 * One pull request's findings for the relay, or null when the read failed. Logged, so a
 * held follow-through says why; the caller stamps and types nothing on null.
 */
async function readReviewFindings(
  client: ForemanClient,
  session: Session,
  prKey: string,
): Promise<InspectorFindingsResponse | null> {
  try {
    return await client.inspectorFindings(prKey);
  } catch (err) {
    log(
      `${session.name}: could not read GitHub Inspector's findings on ${prKey} - ` +
        `holding the PR follow-through for the next pass (${String(err)})`,
    );
    return null;
  }
}

/**
 * The previews a pass read once from the daemon, over HTTP, and hands down explicitly to each
 * decision that depends on them. `editableIntent` is the `editable-intent` preview
 * (docs/plans/editable-intent, phase 4); a failed read is off, which is today's behaviour.
 */
export interface PassPreviews {
  editableIntent: boolean;
  /**
   * The `foreman-workflow-auto-submit` preview: the unstarted-workflow net's continuation and its
   * due-time submit. Absent is off.
   */
  workflowAutoSubmit?: boolean;
  /** The `workflows-v2` preview: a session can have a workflow that it submits its own work to. */
  workflowsV2?: boolean;
}

/** Every preview off: today's behaviour, for a caller that read no flags. */
export const PREVIEWS_OFF: PassPreviews = Object.freeze({ editableIntent: false, workflowAutoSubmit: false });

/** The unstarted-workflow views by session, for one pass. */
export type UnstartedViews = ReadonlyMap<string, WorkflowUnstartedView>;

const NO_UNSTARTED_VIEWS: UnstartedViews = new Map();

/**
 * Read the daemon's unstarted-workflow views once, when the net can act at all: the preview on and
 * the setting on. Any failed read is no views, which sends no continuation and claims nothing.
 */
async function readUnstartedViews(
  client: ForemanClient,
  cfg: Pick<ForemanConfig, "autoSubmitUnstartedWorkflows">,
  previews: PassPreviews,
): Promise<UnstartedViews> {
  if (!previews.workflowAutoSubmit || cfg.autoSubmitUnstartedWorkflows === false) return NO_UNSTARTED_VIEWS;
  const views = await client.workflowUnstartedViews().catch(() => null);
  if (!views || views === "disabled") return NO_UNSTARTED_VIEWS;
  return new Map(views.map((view) => [view.sessionId, view]));
}

/**
 * Submit every bound workflow whose countdown ran out, once, through the daemon's claim route.
 *
 * The view is advisory: it picks which sessions to ask about. The daemon recomputes the
 * classification, re-reads Foreman's authority, the flag, the setting and the Hold, requires the
 * session settled idle, and wins only an `armed` record, so a replay after a lost response
 * answers with the run it already started. A refusal is logged once per session, episode,
 * generation and code, because the next pass asks again.
 */
async function runUnstartedAutoSubmit(
  client: ForemanClient,
  cfg: ForemanConfig,
  previews: PassPreviews,
  alreadyTouched: ReadonlySet<string>,
): Promise<Set<string>> {
  const submitted = new Set<string>();
  if (cfg.mode !== "live") return submitted;
  const views = await readUnstartedViews(client, cfg, previews);
  const now = Date.now();
  for (const view of views.values()) {
    const result = view.result;
    if (!result || alreadyTouched.has(view.sessionId)) continue;
    if (result.mode !== "auto" || !result.armed || result.heldAt !== null || result.dueAt === null || result.dueAt > now) continue;
    const expected = {
      bindingId: result.bindingId,
      workflowVersionId: result.workflowVersionId,
      episodeKey: result.episodeKey,
      generation: result.generation,
    };
    const claimed = await client.claimUnstartedWorkflow(view.sessionId, expected);
    const key = `${view.sessionId}:${result.episodeKey}:${result.generation}`;
    if (claimed.ok) {
      unstartedRefusalsLogged.delete(key);
      submitted.add(view.sessionId);
      log(`${view.sessionId}: auto-submitted ${result.workflowName} v${result.workflowVersion} (${result.cause}), run ${claimed.runId}${claimed.idempotent ? " (already started)" : ""}`);
      continue;
    }
    const code = claimed.code ?? `http_${claimed.status}`;
    if (unstartedRefusalsLogged.get(key) !== code) {
      unstartedRefusalsLogged.set(key, code);
      log(`${view.sessionId}: unstarted-workflow auto-submit refused (${code}: ${claimed.error})`);
    }
  }
  for (const key of unstartedRefusalsLogged.keys()) {
    if (!views.has(key.slice(0, key.indexOf(":")))) unstartedRefusalsLogged.delete(key);
  }
  return submitted;
}

/** The last refusal code logged per session, episode and generation, so a repeated refusal logs once. */
const unstartedRefusalsLogged = new Map<string, string>();

/** One gap as a card line: its path, when it names one, and what is missing. */
function intentGapLine(gap: { path?: string | null; detail: string }): string {
  return oneLine(`${gap.path ? `${gap.path}: ` : ""}${gap.detail}`, 1_000);
}

/**
 * Draft a replacement intent and file Foreman's mismatch card for the episode `intent` names. A
 * draft that leaves the intent's wording as it is, and a failed draft (which falls back to the
 * current intent), have nothing to offer: the daemon refuses to file that card, so the operator is
 * not asked and the next verification that finds the intent stale drafts again.
 * `asked` when the operator now has a card for the conversation: this one, or one the daemon says is
 * already open. `unknown` when the daemon never answered, so the card may have been stored: the
 * caller holds, and a later pass reads the state. Any other refusal changes nothing and returns
 * `not-asked`, so the caller goes on as the preview off would.
 */
async function fileIntentMismatchCard(
  client: ForemanClient,
  cfg: ForemanConfig,
  session: Session,
  intent: SessionIntentGuard,
  trigger: IntentMismatchTrigger,
  reason: string,
  gaps: string[],
  transcript: TranscriptMessage[],
): Promise<"asked" | "not-asked" | "unknown"> {
  const drafted = await observeModel("review", cfg, session, () => draftProposedIntent({
    currentIntent: intent.objective,
    reason,
    gaps,
    transcript,
  }, ...roleModelOptions(cfg, "review", session)));
  if (drafted.kind === "failed") {
    log(`${session.name}: could not draft a replacement intent (${drafted.reason}); with no new wording to offer, the daemon files no card`);
  }
  // The fallback for a failed draft is the current intent, for which the daemon files no card.
  const proposedIntent = drafted.kind === "draft" ? drafted.proposedIntent : intentDraftFallback(intent.objective);
  if (proposedIntent === null) {
    log(`${session.name}: intent mismatch card not filed (the current intent cut to fit would lift the operator's handoff hold)`);
    return "not-asked";
  }
  const filing = await client.fileIntentMismatch(session.id, {
    expectedIntent: intent,
    trigger,
    // The filing refuses a blank reason or gap line, so a verdict that left one blank still files.
    reason: oneLine(reason, 2_000) || "Foreman's verifier found the work and the intent apart.",
    gaps: gaps.filter((line) => line.trim() !== "").slice(0, 10),
    proposedIntent,
  });
  if (filing.kind === "filed") {
    log(`${session.name}: asked the operator whether the intent is out of date (${trigger}, review ${filing.reviewId})`);
    return "asked";
  }
  if (filing.kind === "refused" && filing.state === "open") return "asked";
  if (filing.kind === "refused" && filing.status === 0) {
    log(`${session.name}: intent mismatch card outcome unknown (the daemon did not answer); holding`);
    return "unknown";
  }
  log(`${session.name}: intent mismatch card not filed (${filing.kind === "disabled" ? "the preview is off" : filing.error})`);
  return "not-asked";
}

/**
 * The mismatch gate in front of a pre-PR held-gap delivery (plan section 4c; the rules are
 * `intentMismatchGate`'s). With the preview on, `none` drafts and files the card in place of a
 * spent-budget escalation; a filing the daemon refused lets the escalation go ahead, as the preview
 * off would, and one it never answered holds for a later pass. The recovery budget itself is untouched. True when the delivery goes ahead.
 */
async function heldGapDeliveryProceeds(
  client: ForemanClient,
  cfg: ForemanConfig,
  candidate: ShipRecoveryCandidate,
  previews: PassPreviews,
): Promise<boolean> {
  const { decision, session } = candidate;
  // Decided without a read when it cannot matter: the preview is off, the gaps are not held gaps, or
  // there is no intent episode a card could be filed for.
  if (!previews.editableIntent || decision.reason !== "held_gaps" || decision.episodeKey === null) return true;
  const read = await client.intentMismatch(session.id).catch(() => null);
  const gate = intentMismatchGate(decision, read, previews.editableIntent,
    { now: Date.now(), quietMs: cfg.shipRecoveryMinutes * 60_000 });
  if (gate !== "file" || read === null || read === "disabled" || decision.kind !== "escalate") return gate === "proceed";
  const [goal, window] = await Promise.all([
    client.goal(session.id).catch(() => null),
    client.transcript(session.id).catch(() => null),
  ]);
  const intent = resolvedSessionIntent(goal);
  if (!intent || intent.episodeKey !== read.episodeKey || !window || window.unavailable) return false;
  return await fileIntentMismatchCard(client, cfg, session, intent, "budget_spent",
    decision.summary, (decision.decision?.gaps ?? []).map(intentGapLine), window.messages) === "not-asked";
}

/**
 * Pre-PR shepherd and immediate held-gap delivery on either side of publication.
 *
 * The pure policy decides from one observation. The daemon then repeats that decision and
 * compare-and-sets the exact attempt before this process types, so this worker is only the
 * orchestrator: it never owns recovery state and cannot broaden eligibility. Unknown
 * delivery remains claimed. Only an InjectError that positively says nothing landed is
 * released for the exact same-attempt retry.
 */
type ShipRecoveryDeliveryRoute = NonNullable<PromptedRecoveryClaim["deliveryRoute"]>;

interface ShipRecoveryCandidate {
  session: Session;
  task: NonNullable<Session["task"]>;
  queue: SessionQueue;
  diff: SessionDiff;
  decision: Exclude<ShipShepherdDecision, { kind: "skip" }>;
  workflowEvidenceEligible: boolean;
  artifactAggregateBlocked?: boolean;
}

/** Resolve the worker's advisory recovery snapshot through one shared set of reads. */
async function resolveShipRecoveryCandidate(
  client: ForemanClient,
  cfg: ForemanConfig,
  session: Session,
  sessions: Session[],
  deliveryRoute: ShipRecoveryDeliveryRoute,
  /** The pass's unstarted-workflow views; empty when the net is off. */
  views: UnstartedViews = NO_UNSTARTED_VIEWS,
  onSkip?: (why: string) => void,
): Promise<ShipRecoveryCandidate | null> {
  const skip = (why: string): null => {
    onSkip?.(why);
    return null;
  };
  const task = session.task;
  if (!task) return skip("task no longer bound");
  // A plan qualifies only while its `foreman_complete` workflow is still waiting on Foreman's
  // claim. The ownership read is live, and a failed read holds: it never becomes permission.
  let planStartsWorkflow = false;
  if (task.kind === "plan" && isActiveTask(task.status)) {
    const publication = await client.planPublicationContext(session.id).catch(() => null);
    planStartsWorkflow = planStartsWorkflowOnCompletion(task, publication);
  }
  const unstarted = views.get(session.id) ?? null;
  if (!heldGapRecoveryApplies(task.kind, planStartsWorkflow) && !unstartedAdmitsChat(task.kind, unstarted?.autoBound ?? false)) {
    return skip("task is no longer eligible");
  }

  // Queue and Workflow are durable owners outside the card snapshot. Failure to read
  // either holds this candidate: missing evidence can never become permission to type.
  const [queue, workflowRuns, goal, evidence] = await Promise.all([
    client.queue(session.id).catch(() => undefined),
    client.workflowRuns(noteKeyOf(session)).catch(() => undefined),
    client.goal(session.id).catch(() => null),
    client.workflowEvidence(session.id).catch(() => null),
  ]);
  if (!queue || !workflowRuns || !evidence) return skip("queue, workflow ownership or evidence unavailable");

  // Diff errors also hold. Treating "could not inspect" as empty would route a dirty,
  // ambiguous checkout into the structural empty instruction and erase the only branch
  // that requires judgment.
  const diff = await client.diff(session.id).catch(() => null);
  if (!diff?.ok) return skip("checkout diff unavailable");

  const previous = continuationSource(goal);
  const input = {
    earlierContinuationEvidence: Boolean(previous && [...evidence.images, ...evidence.artifacts].some(item => item.episodeKey === previous)),
    session,
    queue,
    episodeKey: resolvedSessionIntent(goal)?.episodeKey ?? null,
    humanOwnsSession: shipRecoveryHumanOwnsSession(session, sessions),
    workflowOwnsSession: activeWorkflowOwnsSession(workflowRuns),
    workflowEvidenceEligible: evidence.registrationEligible,
    artifactAggregateBlocked: evidence.artifactAggregateBlocked,
    planStartsWorkflowOnCompletion: planStartsWorkflow,
    diffHasChanges: diff.filesChanged > 0 || diff.insertions > 0 || diff.deletions > 0,
    featureEnabled: cfg.keepShipTasksMoving,
    mayActLive: foremanMayActLive(cfg, session.cwd, session.repoRoot),
    recoveryMinutes: cfg.shipRecoveryMinutes,
    unstarted,
    now: Date.now(),
  };
  const decision = deliveryRoute === "immediate-held"
    ? decideImmediateHeldGapDelivery(input)
    : decideShipShepherd(input);
  return decision.kind === "skip" ? skip(decision.why) : {
    session, task, queue, diff, decision,
    workflowEvidenceEligible: evidence.registrationEligible,
    artifactAggregateBlocked: evidence.artifactAggregateBlocked,
  };
}

async function runShipShepherd(
  client: ForemanClient,
  cfg: ForemanConfig,
  alreadyTouched: ReadonlySet<string>,
  previews: PassPreviews,
): Promise<Set<string>> {
  const touched = new Set<string>();
  const sessions = await client.sessions().catch(() => null);
  if (!sessions) return touched;
  const views = await readUnstartedViews(client, cfg, previews);
  const liveNoteKeys = new Set(sessions.map(noteKeyOf));
  for (const [key, failure] of shipRecoveryReviewFailures) {
    if (!liveNoteKeys.has(failure.noteKey)) shipRecoveryReviewFailures.delete(key);
  }
  for (const [key, escalation] of shipRecoveryReviewEscalations) {
    if (!liveNoteKeys.has(escalation.noteKey)) shipRecoveryReviewEscalations.delete(key);
  }

  for (const session of sessions) {
    if (alreadyTouched.has(session.id)) continue;
    const candidate = await resolveShipRecoveryCandidate(
      client,
      cfg,
      session,
      sessions,
      "shepherd",
      views,
    );
    if (!candidate) continue;
    const { task, queue, diff } = candidate;
    let { decision } = candidate;

    let payload = decision.kind === "recover" ? decision.payload : null;
    let terminalSummary = decision.kind === "escalate" ? decision.summary : null;
    if (decision.kind === "recover" && decision.needsReview) {
      const failureKey = [task.id, queue!.noteKey, decision.generation, decision.attempt].join(":");
      const pendingEscalation = shipRecoveryReviewEscalations.get(failureKey);
      if (pendingEscalation) terminalSummary = pendingEscalation.summary;
      if (!terminalSummary) {
        const priorFailure = shipRecoveryReviewFailures.get(failureKey)
          ?? restoredShipRecoveryReviewFailure(session, decision);
        if (priorFailure) shipRecoveryReviewFailures.set(failureKey, priorFailure);
        if (priorFailure && Date.now() < priorFailure.nextAt) continue;
        let reviewFailure: string | null = null;
        const goal = await client.goal(session.id).catch(() => null);
        if (!goal?.objective) {
          terminalSummary = "The durable task objective is unavailable, so bounded recovery cannot choose a safe next turn.";
        } else {
          const [window, standards] = await Promise.all([
            client.transcript(session.id).catch(() => null),
            client.standards(session.id, changedPaths(diff.patch)).catch(() => null),
          ]);
          if (!window || !standards) {
            reviewFailure = "the bounded task evidence could not be read safely";
          } else {
            const objective = goal.objective;
            const reviewed = await observeModel("review", cfg, session, async () => reviewShipRecovery({
              objective,
              focus: goal.focus,
              diff: diff.patch,
              diffTruncated: diff.truncated,
              transcript: window.messages,
              transcriptTruncated: window.truncated,
              standards: standards.docs,
              standardsTruncated: standards.truncated,
              completionContract: taskCompletionContract(task.kind, task.workflowId !== null, task.planPolicy?.storage)!,
              workflowEvidenceEligible: candidate.workflowEvidenceEligible,
              artifactAggregateBlocked: candidate.artifactAggregateBlocked,
              idleMinutes: (Date.now() - (session.lastActivity ?? session.firstSeen)) / 60_000,
              priorRecoverySummary: queue?.promptedRecovery?.payloadSummary ?? null,
            }, ...roleModelOptions(cfg, "review", session)), "ship-recovery");
            if (reviewed.kind === "failed") {
              reviewFailure = reviewed.reason;
            } else if (reviewed.verdict.action === "escalate") {
              shipRecoveryReviewFailures.delete(failureKey);
              terminalSummary = reviewed.verdict.reason;
            } else {
              shipRecoveryReviewFailures.delete(failureKey);
              payload = reviewed.verdict.instruction;
            }
          }
        }
        if (reviewFailure) {
          const strikes = (priorFailure?.strikes ?? 0) + 1;
          shipRecoveryReviewFailures.set(failureKey, {
            noteKey: queue!.noteKey,
            strikes,
            nextAt: Date.now() + SHIP_RECOVERY_REVIEW_RETRY_MS,
            reason: reviewFailure,
          });
          if (strikes < SHIP_RECOVERY_REVIEW_FAILURE_CAP) {
            await recordShipRecoveryReviewFailure(client, session, decision, strikes, reviewFailure);
            log(`${session.name}: bounded recovery review failed ${strikes}/${SHIP_RECOVERY_REVIEW_FAILURE_CAP}; will retry (${reviewFailure})`);
            continue;
          }
          shipRecoveryReviewFailures.delete(failureKey);
          terminalSummary = `The bounded recovery reviewer failed ${strikes} times: ${reviewFailure}`;
        }
      }
      if (terminalSummary) {
        shipRecoveryReviewEscalations.set(failureKey, {
          noteKey: queue!.noteKey,
          summary: terminalSummary,
        });
        decision = terminalRecoveryDecision(decision, task.id, queue!.noteKey, terminalSummary);
        // Reviewer-directed escalation is audited directly and never submitted as a
        // claim. The claim route derives exhaustion only from durable attempt state; a
        // caller-supplied terminal flag must not be able to manufacture attempt four. The
        // note write is required: until the daemon durably accepts the exact terminal
        // marker, the cached verdict is retried without another model call and this pass
        // does not treat the recovery as complete.
        await recordShipRecovery(client, session, decision, {
          delivery: "escalated",
          detail: decision.summary,
          sentText: null,
        }, { requireDurableNote: true });
        shipRecoveryReviewEscalations.delete(failureKey);
        touched.add(session.id);
        log(`${session.name}: escalated pre-PR recovery (${reasonLabel(decision.reason)})`);
        continue;
      }
    }

    if (!await heldGapDeliveryProceeds(client, cfg, { ...candidate, decision }, previews)) continue;
    const delivered = await deliverShipRecovery(
      client,
      { ...candidate, decision },
      payload,
      "shepherd",
    );
    for (const id of delivered) touched.add(id);
  }

  return touched;
}

/**
 * The single claim -> refresh -> inject -> resolve -> audit delivery path. Both the
 * quiet-window shepherd and prompted hold route spend attempts through this helper.
 */
async function deliverShipRecovery(
  client: ForemanClient,
  candidate: ShipRecoveryCandidate,
  payload: string | null,
  deliveryRoute: ShipRecoveryDeliveryRoute,
): Promise<Set<string>> {
  const touched = new Set<string>();
  const { session, task, queue, decision } = candidate;
  if (decision.kind === "recover" && !payload) return touched;

  const summary = oneLine(
    decision.kind === "escalate" ? decision.summary : payload!,
    600,
  );
  const claim = recoveryClaim(task.id, queue.noteKey, decision, summary, deliveryRoute);
  const postPr = claim.postPr;
  const label = postPr ? `post-PR hold generation=${claim.generation}` : "pre-PR recovery";
  const claimedQueue = await client.claimShipRecovery(session.id, claim).catch((err) => {
    log(`${session.name}: ${label} ${postPr ? "skipped: " : ""}claim refused (${String(err)})`);
    return null;
  });
  if (!claimedQueue) return touched;

  if (decision.kind === "escalate") {
    touched.add(session.id);
    await recordShipRecovery(client, session, decision, {
      delivery: "escalated",
      detail: decision.summary,
      sentText: null,
    });
    log(`${session.name}: escalated pre-PR recovery (${reasonLabel(decision.reason)})`);
    return touched;
  }

  // One last delivery-channel/owner check after the durable mark and immediately before
  // injection. Embedded sessions have no pane token: their supervisor handle is the
  // reachable channel, so pane identity is conditional just as it is for queue delivery.
  // Since the claim is already unknown, aborting here must positively release it. A
  // later pre-PR pass can retry the same identity. A post-PR hold gets no second try.
  const [freshCfg, freshSessions] = await Promise.all([
    client.getConfig().catch(() => null),
    client.sessions().catch(() => null),
  ]);
  const fresh = freshSessions ? resolveLiveSession(freshSessions, noteKeyOf(session)) : null;
  const freshRuns = fresh
    ? await client.workflowRuns(noteKeyOf(fresh)).catch(() => null)
    : null;
  const freshQueue = fresh ? await client.queue(fresh.id).catch(() => null) : null;
  const freshEvidence = fresh ? await client.workflowEvidence(fresh.id).catch(() => null) : null;
  const freshPr = fresh ? recoveryPr(fresh) : null;
  const settleMs = deliveryRoute === "immediate-held"
    ? 0
    : (freshCfg?.shipRecoveryMinutes ?? 0) * 60_000;
  if (
    !freshCfg
    || !freshSessions
    || !fresh
    || !freshRuns
    || !freshQueue
    || !freshEvidence
    || freshEvidence.registrationEligible !== candidate.workflowEvidenceEligible
    || freshEvidence.artifactAggregateBlocked !== candidate.artifactAggregateBlocked
    || !isLeader
    || !freshCfg.enabled
    || !freshCfg.keepShipTasksMoving
    || fresh.task?.id !== task.id
    || !isActiveTask(fresh.task.status)
    || fresh.foremanInvite === null
    || !fresh.hooksSeen
    || !hasPane(fresh)
    || (paneKeyOf(session) !== null && paneKeyOf(fresh) !== paneKeyOf(session))
    || shipRecoveryHumanOwnsSession(fresh, freshSessions)
    || activeWorkflowOwnsSession(freshRuns)
    || freshPr?.refusal
    || freshPr?.url !== postPr?.url
    || fresh.pendingTurns.length > 0
    || freshQueue.items.length > 0
    || freshQueue.promptedRecovery?.marker !== claim.marker
    || freshQueue.promptedRecovery?.lastDelivery !== "unknown"
    || fresh.workCycle?.logicalKey !== claim.logicalKey
    || fresh.workCycle.generation !== claim.generation
    || fresh.workCycle.active
    || fresh.workCycle.completedAt === null
    || !settledIdle(fresh, Date.now(), settleMs)
    || !foremanMayActLive(freshCfg, fresh.cwd, fresh.repoRoot)
  ) {
    if (postPr) {
      const why = freshPr?.refusal ?? (freshPr?.url !== postPr.url ? "pull request changed"
        : !freshRuns ? "workflow ownership unavailable"
        : activeWorkflowOwnsSession(freshRuns) ? "an active workflow owns the session"
        : fresh?.state !== "idle" || fresh.workCycle?.active ? "session busy"
        : "delivery eligibility changed after claim");
      log(`${session.name}: ${label} skipped: ${why}`);
    }
    await releaseShipRecovery(client, session.id, claim);
    await recordShipRecovery(client, session, decision, {
      delivery: "confirmed undelivered",
      detail: payload!,
      sentText: null,
    });
    return touched;
  }

  try {
    await client.inject(fresh.id, payload!, undefined, undefined, postPr ? claim.marker : undefined);
  } catch (err) {
    const confirmedUndelivered = err instanceof InjectError && !err.mayHaveLanded;
    if (confirmedUndelivered) {
      await releaseShipRecovery(client, fresh.id, claim);
    } else {
      touched.add(session.id);
      touched.add(fresh.id);
    }
    await recordShipRecovery(client, fresh, decision, {
      delivery: confirmedUndelivered ? "confirmed undelivered" : "delivery unknown",
      detail: payload!,
      sentText: null,
    });
    const outcome = postPr ? (confirmedUndelivered ? "skipped" : "delivery unknown") : "delivery failed";
    log(`${fresh.name}: ${label} ${outcome} (${String(err)})`);
    return touched;
  }

  // Confirmation is useful audit, but its failure never frees the already-unknown claim.
  // The child received the turn; a second send would be the harmful side of the ambiguity.
  await client.resolveShipRecoveryDelivery(fresh.id, {
    ...claim,
    delivery: "delivered",
  });
  touched.add(session.id);
  touched.add(fresh.id);
  await recordShipRecovery(client, fresh, decision, {
    delivery: "delivered",
    detail: payload!,
    sentText: payload!,
  });
  log(postPr ? `${fresh.name}: ${label} sent (${postPr.fingerprint})`
    : `${fresh.name}: sent pre-PR recovery attempt ${decision.attempt}/3 (${reasonLabel(decision.reason)})`);
  return touched;
}

function restoredShipRecoveryReviewFailure(
  session: Session,
  decision: Extract<ShipShepherdDecision, { kind: "recover" }>,
): { noteKey: string; strikes: number; nextAt: number; reason: string } | null {
  const note = session.note;
  const prefix = `${decision.marker}:review-failure:`;
  if (!note?.handledMarker?.startsWith(prefix)) return null;
  const strikes = Number(note.handledMarker.slice(prefix.length));
  if (!Number.isInteger(strikes) || strikes < 1 || strikes >= SHIP_RECOVERY_REVIEW_FAILURE_CAP) {
    return null;
  }
  return {
    noteKey: noteKeyOf(session),
    strikes,
    nextAt: note.updatedAt + SHIP_RECOVERY_REVIEW_RETRY_MS,
    reason: note.brief?.split("\n", 1)[0] || "the prior bounded recovery review failed",
  };
}

async function recordShipRecoveryReviewFailure(
  client: ForemanClient,
  session: Session,
  decision: Extract<ShipShepherdDecision, { kind: "recover" }>,
  strike: number,
  reason: string,
): Promise<void> {
  const marker = `${decision.marker}:review-failure:${strike}`;
  const purpose = `Pre-PR ship recovery review failed safely (${strike}/${SHIP_RECOVERY_REVIEW_FAILURE_CAP}).`;
  const brief = `${reason}\n\nNo recovery attempt was claimed or sent. The bounded reviewer will retry after its cooldown.`;
  await client.putNote(session.id, {
    purpose,
    brief,
    recommendation: null,
    disposition: "skipped",
    lastAction: "Held pre-PR recovery after a bounded reviewer failure",
    handledMarker: marker,
  }).catch((err) => log(`${session.name}: could not update the recovery-failure note (${String(err)})`));
  await client.recordEpisode(session.id, {
    marker,
    situation: "ship-recovery",
    surface: "terminal",
    question: "Choose one bounded next implementation turn for an ambiguous idle checkout.",
    pane: null,
    purpose,
    brief,
    recommendation: null,
    classification: `ambiguous review failure ${strike}/${SHIP_RECOVERY_REVIEW_FAILURE_CAP}`,
    confidence: null,
    tier: 2,
    triageReason: reason,
    skipReason: null,
    disposition: "skipped",
    lastAction: "No recovery attempt claimed or sent",
    sentText: null,
    sentOption: null,
    sentBy: null,
  });
}

function terminalRecoveryDecision(
  decision: Extract<ShipShepherdDecision, { kind: "recover" }>,
  taskId: string,
  logicalKey: string,
  summary: string,
): Extract<ShipShepherdDecision, { kind: "escalate" }> {
  return {
    kind: "escalate",
    reason: decision.reason,
    generation: decision.generation,
    episodeKey: decision.episodeKey,
    attempt: 4,
    marker: shipRecoveryMarker({
      taskId,
      logicalKey,
      generation: decision.generation,
      reason: decision.reason,
      attempt: 4,
    }),
    summary,
    decision: decision.decision,
  };
}

function recoveryClaim(
  taskId: string,
  logicalKey: string,
  decision: Exclude<ShipShepherdDecision, { kind: "skip" }>,
  payloadSummary: string,
  deliveryRoute: ShipRecoveryDeliveryRoute,
): PromptedRecoveryClaim {
  return {
    taskId,
    logicalKey,
    // The recovery generation belongs to the current completed work cycle, not necessarily
    // the prompted decision: direct handoff intentionally recovers a later settled cycle.
    generation: decision.generation,
    episodeKey: decision.episodeKey,
    decisionGeneration: decision.decision?.generation ?? null,
    decisionOutcome: decision.decision?.outcome ?? null,
    reason: decision.reason,
    attempt: decision.attempt,
    marker: decision.marker,
    ...(decision.kind === "recover" && decision.postPr ? { postPr: decision.postPr } : {}),
    payloadSummary,
    deliveryRoute,
  };
}

async function releaseShipRecovery(
  client: ForemanClient,
  sessionId: string,
  claim: PromptedRecoveryClaim,
): Promise<void> {
  await client.resolveShipRecoveryDelivery(sessionId, {
    ...claim,
    delivery: "confirmed_undelivered",
  });
}

async function recordShipRecovery(
  client: ForemanClient,
  session: Session,
  decision: Exclude<ShipShepherdDecision, { kind: "skip" }>,
  result: {
    delivery: ShipRecoveryDeliveryOutcome;
    detail: string;
    sentText: string | null;
  },
  options: { requireDurableNote?: boolean } = {},
): Promise<void> {
  const postPr = decision.kind === "recover" && decision.postPr;
  const attempt = postPr ? "one-shot relay" : decision.kind === "escalate" ? "escalation" : `attempt ${decision.attempt}/3`;
  const label = postPr ? "Post-PR hold" : "Pre-PR recovery";
  const quietMinutes = Math.max(
    0,
    Math.floor((Date.now() - (session.lastActivity ?? session.firstSeen)) / 60_000),
  );
  const next = postPr ? "no retry" : recoveryNextLabel(decision, result.delivery);
  const purpose = `${postPr ? label : "Pre-PR ship recovery"}: ${reasonLabel(decision.reason)}, ${attempt}, ${result.delivery}, ${next}.`;
  // Keep this presentation rule in the shepherd's pure helper, independently testable
  // from worker orchestration: it decides whether an already-delivered instruction is
  // printed to the operator a second time.
  const brief = shipRecoveryBrief({
    detail: result.detail,
    decisionSummary: decision.decision?.summary ?? null,
    quietMinutes,
    delivery: result.delivery,
    next,
    sentText: result.sentText,
  });
  const disposition = result.delivery === "escalated"
    ? "escalated" as const
    : result.delivery === "confirmed undelivered"
      ? "skipped" as const
      : "answered" as const;
  try {
    await client.putNote(session.id, {
      purpose,
      brief,
      recommendation: null,
      disposition,
      lastAction: result.delivery === "delivered"
        ? `Sent bounded ${reasonLabel(decision.reason)} recovery ${attempt}`
        : `${label} ${result.delivery}`,
      handledMarker: decision.marker,
    });
  } catch (err) {
    log(`${session.name}: could not update the recovery note (${String(err)})`);
    if (options.requireDurableNote) throw err;
  }
  await client.recordEpisode(session.id, {
    marker: decision.marker,
    situation: "ship-recovery",
    surface: "terminal",
    question: postPr ? "Relay held completion gaps on an open pull request."
      : `Keep managed task moving before its first pull request: ${reasonLabel(decision.reason)}.`,
    pane: null,
    purpose,
    brief,
    recommendation: null,
    classification: `${reasonLabel(decision.reason)}; ${attempt}; ${result.delivery}`,
    confidence: decision.kind === "recover" && decision.needsReview ? null : 1,
    tier: decision.kind === "recover" && decision.needsReview ? 2 : 0,
    triageReason: null,
    skipReason: null,
    disposition,
    lastAction: `${label} ${result.delivery}`,
    sentText: result.sentText,
    sentOption: null,
    sentBy: result.delivery === "delivered" ? "foreman" : null,
  });
}

function recoveryNextLabel(
  decision: Exclude<ShipShepherdDecision, { kind: "skip" }>,
  delivery: ShipRecoveryDeliveryOutcome,
): string {
  if (delivery === "confirmed undelivered") return "same attempt ready to retry";
  if (decision.kind === "escalate") return "stopped for human attention";
  if (decision.attempt === 1) return "next attempt after 40 minutes";
  if (decision.attempt === 2) return "next attempt after 80 minutes";
  return "attempt budget exhausted; escalation is next";
}

function reasonLabel(reason: Exclude<ShipShepherdDecision, { kind: "skip" }>["reason"]): string {
  switch (reason) {
    case "held_gaps": return "held completion gaps";
    case "idle_empty": return "empty idle checkout";
    case "idle_ambiguous": return "ambiguous idle checkout";
    case "direct_handoff_missing_pr": return "missing direct-handoff PR";
    case "verification_failed": return "verification failure";
    case "workflow_unstarted": return "unstarted bound workflow";
  }
}

/**
 * Terminalize the in-flight item of any queue whose session is gone.
 *
 * The machine's "exited -> escalate" row needs a LIVE session with that key to
 * drive it, so once the session is evicted from the snapshot an item stuck
 * mid-cycle would strand forever - and its row would keep holding the partial
 * unique index, permanently blocking a re-attached queue behind a phantom.
 *
 * Only the in-flight item is escalated. Waiting items are deliberately left
 * INTACT: escalating them would defeat the re-attach affordance, and resuming a
 * queue is the entire point. That matters most on the `/clear` case, where the
 * human clears context on a live pane fully intending to keep working - escalating
 * their untouched backlog out from under them would be a bug wearing a safety hat.
 */
async function sweepOrphanedQueues(client: ForemanClient): Promise<void> {
  const orphans = await client.orphanedQueues().catch(() => [] as SessionQueue[]);
  for (const q of orphans) {
    const flight = inFlightItem(q.items);
    if (!flight) continue;
    // The item's own session is gone - that IS the finding - so this addresses the
    // write by queue key. The session-scoped route can't serve it: there is no
    // session left for it to resolve.
    await client
      .setItemStateByKey(q.noteKey, flight.id, {
        state: "escalated",
        escalationReason: "the session vanished while this item was in flight",
      })
      .catch(() => {});
    log(`swept an orphaned in-flight item from queue ${q.noteKey}`);
  }
}

/**
 * Whether an active Foreman Complete binding stands in for this session's explicit Workflow
 * (`AutomaticWrapupInput.automaticBinding`).
 *
 * The console bind chip attaches a binding in the workflow store and never writes
 * `task.workflowId`, so a chip-bound chat or resident task reads as "no explicit Workflow"
 * from the task row alone and was retired as human-ended before its Workflow could start.
 * The daemon's publication-ownership answer is the one place that sees the binding, and it
 * is the same read the plan path already makes.
 *
 * Answers `bound: false` without a read for every kind that does not need one, and for a task
 * that already selected a Workflow, so only an unselected chat or resident pays for the request.
 * Answers `unreadable` with its reason when ownership cannot be read: the daemon's own reason for
 * a paused, orphaned or unreadable binding, or the failed request's error. Those need different
 * fixes, so the reason is kept for the log. A `human_ended` block CONSUMES the completion, so
 * every caller holds on `unreadable` and asks again next tick rather than retiring a completion
 * whose binding might still own it.
 */
export type AutomaticBindingAnswer = { bound: boolean } | { unreadable: string };

export async function automaticBindingFor(
  client: Pick<ForemanClient, "planPublicationContext">,
  session: Pick<Session, "id" | "task">,
): Promise<AutomaticBindingAnswer> {
  const task = session.task;
  if (!task || !kindRequiresExplicitWorkflow(task.kind) || task.workflowId !== null) return { bound: false };
  const read = await client.planPublicationContext(session.id).then(
    (context) => ({ context }),
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
  );
  if ("error" in read) return { unreadable: `the ownership read failed (${read.error})` };
  if (read.context.owner === "unavailable") return { unreadable: read.context.reason };
  return { bound: read.context.owner === "workflow" && read.context.triggerMode === "foreman_complete" };
}

/**
 * Whether a V2 workflow owns this session. Its session submits the work itself, so Foreman neither
 * judges nor ships it. With the preview off, or after a failed read, the answer is no: the daemon
 * still answers a claim on that session with `already_claimed`, which ships nothing.
 */
export async function workflowSubmitsFor(
  client: Pick<ForemanClient, "planPublicationContext">,
  session: Pick<Session, "id">,
  previews: Pick<PassPreviews, "workflowsV2">,
): Promise<boolean> {
  if (!previews.workflowsV2) return false;
  const context = await client.planPublicationContext(session.id).catch(() => null);
  return context?.owner === "workflow" && context.engine === "v2";
}

/**
 * Whether this session's active binding is a Foreman Complete one that a review-artifact retire
 * would leave waiting (`PromptedCompletionDecision.bindingPending`), for any task kind. Null when
 * the ownership read failed. A paused or orphaned binding answers false: it starts nothing either
 * way, and its own ownership notice is how the operator learns about it.
 */
export async function bindingPendingFor(
  client: Pick<ForemanClient, "planPublicationContext">,
  session: Pick<Session, "id">,
): Promise<boolean | null> {
  const context = await client.planPublicationContext(session.id).catch(() => null);
  if (!context) return null;
  return context.owner === "workflow" && context.triggerMode === "foreman_complete";
}

/** True only for an answer that names an active Foreman Complete binding. */
function boundAnswer(answer: AutomaticBindingAnswer): boolean {
  return "bound" in answer && answer.bound;
}

/** The reason a binding answer could not be read, or null when it was. */
function unreadableReason(answer: AutomaticBindingAnswer): string | null {
  return "unreadable" in answer ? answer.unreadable : null;
}

/**
 * Whether a direct-ship latch must prove, in the daemon's own write, that no binding owns the
 * session.
 *
 * A chat or resident can reach direct shipping only through an explicit Workflow, and a chip
 * binding is one. The worker's reads of that binding are observations, not locks: a binding
 * attached after the last read would otherwise get the direct-ship instruction typed beside
 * it. Sending `owner: "skill"` makes the consume statement refuse the latch whenever any
 * non-archived binding exists for the note (`consumePromptedGeneration` in `db.ts`), so a
 * refused write types nothing. Only the direct-ship write carries it: a held consume records
 * no handoff and must not be refused for a binding.
 */
function directShipNeedsUnboundOwner(session: Pick<Session, "task">, plan: "auto-wrapup" | "hold"): boolean {
  return plan === "auto-wrapup" && kindRequiresExplicitWorkflow(session.task?.kind);
}

/** Logs a held binding read once per completed generation rather than once per tick. */
const bindingHolds = new PromptedHoldLog();

function noteBindingHold(session: Session, live: readonly Session[], reason: string | null): void {
  bindingHolds.retainOnly(new Set(live.map((s) => s.agentSessionId ?? s.id)));
  const key = session.agentSessionId ?? session.id;
  if (reason === null) {
    bindingHolds.forget(key);
    return;
  }
  if (!bindingHolds.shouldLog(key, session.workCycle?.generation ?? 0)) return;
  log(`${session.name}: automatic wrap-up held - the workflow binding's ownership could not be read: ${reason}`);
}

/**
 * The evidence read a drained queue's completion takes before any card or Workflow claim.
 *
 * The pure machines catch durable task kind and explicit output contracts before reaching
 * this point. This read adds the last case they cannot see: a completed diff made entirely of
 * conventional review artifacts. It runs whether or not the session has a resolved Goal - with
 * none, the drain judges the completed items, and a ship task's artifact-only diff is the only
 * thing that can retire it - and it must stay before `tryWorkflowCompletionClaim`, because
 * even an `ask-wrapup` action claims an existing Foreman-complete binding before it would
 * render the card.
 */
export async function drainCompletionEvidence(
  client: Pick<ForemanClient, "diff" | "transcriptSize">,
  cfg: Pick<ForemanConfig, "skipScoutWrapup" | "skipReviewArtifactWrapup">,
  session: Pick<Session, "id" | "task">,
  objective: string | null,
  automaticBinding: boolean,
): Promise<{ diff: SessionDiff | null; transcriptAnchor: number | null; block: AutomaticWrapupBlock | null }> {
  const [diff, transcriptAnchor] = await Promise.all([
    client.diff(session.id).catch(() => null),
    client.transcriptSize(session.id).catch(() => null),
  ]);
  const block = automaticWrapupBlock({
    taskKind: session.task?.kind ?? null,
    workflowId: session.task?.workflowId ?? null,
    automaticBinding,
    objective,
    // A truncated patch is not a complete file list. Treating its visible prefix as
    // exhaustive could hide a later source file and incorrectly classify a mixed change.
    // A block the parser cannot name is the same: the unseen file could be source.
    changedPaths: diff?.ok && !diff.truncated ? diffReviewPaths(diff.patch) : null,
    skipScoutWrapup: cfg.skipScoutWrapup,
    skipReviewArtifactWrapup: cfg.skipReviewArtifactWrapup,
  });
  return { diff, transcriptAnchor, block };
}

/**
 * One session's tick: ask the pure machine what to do, then do it. All the policy
 * lives in `decideQueueTick` - this only performs I/O, so the precedence can never
 * drift into the loop.
 *
 * Returns whether it ACTUALLY advanced anything, which is what lets the loop tell
 * "there is work here" from "there are items here". See the `advanced` flag.
 */
async function processTarget(
  client: ForemanClient,
  cfg: ForemanConfig,
  session: Session,
  reviews: ReviewItem[],
  touchedThisPass: Set<string>,
  previews: PassPreviews,
): Promise<boolean> {
  // Re-resolve the target against a FRESH session list before deciding ANYTHING - including
  // whether this session is here because it needs you - through the same
  // `resolveLiveSession` the send guard uses, for the same reason: a pass walks its
  // targets serially and any one of them can block on a model call for up to 240s,
  // so the snapshot this target was selected with can be minutes old. Deciding from
  // it reads a long-dead `state: "idle"` against a fresh `now`, which makes
  // `settledIdle` trivially true and fires a verify at an agent that went back to
  // work - and unlike a send, a verify has no guard of its own to catch it.
  //
  // A FAILED read is not evidence of anything, so it decides nothing: skip the
  // target and re-decide next tick. Falling back to the stale `session` would
  // reintroduce the exact bug this re-resolve exists to close, and a one-element
  // fallback would also lie to `reportBucket`, whose classification uses fleet context.
  const live = await client.sessions().catch(() => null);
  if (!live) return false;
  // A successful read that no longer lists this session (or lists it as exited) says
  // the sessions moved on under us. Say nothing about it from a stale snapshot: if it's
  // really gone the orphan sweep owns its in-flight item - and unlike this path, that
  // sweep waits out the exit linger before calling anything orphaned.
  const fresh = resolveLiveSession(live, noteKeyOf(session));
  if (!fresh) return false;

  // The FULL queue: Session.queue is only the compact card summary, while the
  // machine needs gaps, baseSha, transcriptAnchor, round, revision and strikes.
  // One extra loopback round-trip per target per tick - noise next to a model call.
  //
  // A FAILED read has to stay distinguishable from a successful one, because `null` is
  // ALSO the legitimate answer for "this session has no queue" - and the two mean
  // opposite things to the prompted path. Coercing a throw to `null` hands
  // `decidePromptedWrapup` a null queue on a transient daemon blip, which silently
  // disarms both of its double-fire guards at once: the overlap rule that hands a queued
  // session to the drain trigger, and the consumed-generation guard. The
  // result is a second wrap-up pushing the same branch.
  //
  // Distinguishable, but NOT fatal to the whole tick - the bail belongs on the prompted
  // path alone, and hoisting it above everything cost far more than it bought: triage
  // needs the queue only for `queueItemContext`, which is optional by construction, so a
  // flaky GET on this one endpoint left every session with an unanswered question
  // untriaged for as long as it stayed broken. See the branch below.
  const read = await client.queue(fresh.id).then((queue) => ({ queue }), () => null);
  const queue = read?.queue ?? null;

  if (!queue || queue.items.length === 0) {
    // No queue: this session is here because it needs you...
    //
    // Reached on a failed read too, deliberately. Triage's evidence is the session list
    // and the transcript, neither of which this read touches, and a human waiting on an
    // answer is the case least able to afford a stall. Worst case the queue did have
    // items, and triage runs without knowing what Foreman commissioned - which is
    // exactly the `queueItemContext: undefined` path it already supports.
    if (reportBucket(fresh, live) === "needs-you" || fresh.state === "awaiting_input") {
      return await processSession(client, cfg, fresh, reviews);
    }
    // ...or because it took a prompt straight into the pane, worked, and parked, and
    // the `prompted` wrap-up trigger is armed. Below the needs-you check on purpose:
    // an unanswered question is not a finished session, and triage owns that case.
    //
    // THIS is what the failed read must not reach: an unread queue is not an empty one,
    // and the trigger's guards both live in the row we failed to read. Decide nothing
    // and re-decide next tick.
    if (!read) return false;
    return await processPromptedWrapup(client, cfg, fresh, live, queue, touchedThisPass, previews);
  }

  const qcfg = queueConfig(cfg);
  const goalRead = await client.goal(fresh.id).then((goal) => ({ goal }), () => null);
  const intent = goalRead?.goal ?? null;
  const actions = queueActions(client, cfg, resolvedSessionIntent(intent));
  // Only the drained-queue wrap-up reads the binding, so only a drained queue pays for it.
  const wrapsUp = queueDrained(queue.items) && queue.wrapupAskedAt === null;
  const bindingAnswer: AutomaticBindingAnswer = wrapsUp ? await automaticBindingFor(client, fresh) : { bound: false };
  const automaticBinding = boundAnswer(bindingAnswer);
  const workflowSubmits = wrapsUp && await workflowSubmitsFor(client, fresh, previews);

  const action = decideQueueTick({
    session: fresh,
    bucket: reportBucket(fresh, live),
    queue,
    intent,
    cfg: qcfg,
    mayActLive: foremanMayActLive(cfg, fresh.cwd, fresh.repoRoot),
    now: Date.now(),
    automaticBinding,
    workflowSubmits,
  });

  if (action.kind === "triage") {
    // An unanswered question blocks the item anyway. Tell triage what the queue
    // commissioned, or the two subsystems actively fight: the reviewer can answer
    // "no, don't do that" to a question about the very item Foreman commissioned,
    // or escalate something it could have answered trivially had it known.
    const flight = inFlightItem(queue.items);
    return await processSession(client, cfg, fresh, reviews, queueItemContext(flight));
  }

  if (action.kind === "verify") {
    await runVerify(client, cfg, fresh, action.item, queue, qcfg);
    return true;
  }

  if (!goalRead && (action.kind === "ask-wrapup" || action.kind === "skip-wrapup" || action.kind === "auto-wrapup")) {
    return false;
  }
  // An unreadable binding decides no wrap-up: a skip would consume the drain on a completion
  // the binding may still own, and an ask or a direct instruction could race it.
  const wrapupAction = action.kind === "ask-wrapup" || action.kind === "skip-wrapup" || action.kind === "auto-wrapup";
  const bindingHold = wrapupAction ? unreadableReason(bindingAnswer) : null;
  noteBindingHold(fresh, live, bindingHold);
  if (bindingHold !== null) return false;
  if (action.kind === "ask-wrapup" || action.kind === "auto-wrapup") {
    const completionIntent = action.kind === "auto-wrapup"
      ? action.intentGuard
      : resolvedSessionIntent(intent);
    const { diff, transcriptAnchor, block } = await drainCompletionEvidence(
      client,
      cfg,
      fresh,
      completionIntent?.objective ?? null,
      automaticBinding,
    );
    if (block) {
      // The same settled-idle evidence the queue machine's own retirement waits for: an
      // `ask-wrapup` reaches here without it, and a skip consumes the drain, so retiring an
      // artifact-only diff mid-turn would leave later source work with no wrap-up at all.
      if (!settledIdle(fresh, Date.now(), qcfg.settleMs)) return false;
      const outcome = await applyQueueAction(
        actions,
        fresh,
        { kind: "skip-wrapup", queue: action.queue, reason: block.reason },
        qcfg,
        Date.now(),
      );
      log(`${fresh.name}: ${block.reason}; skipped automatic wrap-up`);
      return outcome.kind !== "noop";
    }
    if (completionIntent) {
      const claim = await tryWorkflowCompletionClaim(
        client,
        fresh.id,
        drainCompletionClaim(
          action.queue,
          diff?.ok ? diff.headSha : null,
          transcriptAnchor,
          completionIntent,
        ),
      );
      if (claim.kind === "failed") {
        log(`${fresh.name}: workflow completion claim failed closed (${claim.error})`);
        return false;
      }
      if (claim.kind === "claimed") {
        log(`${fresh.name}: workflow claimed queue completion for run ${claim.result.runId}`);
        return true;
      }
      // The binding was this chat's only explicit Workflow. Removed between the read and the
      // claim, it leaves a human-ended task: hold, and the next tick's read retires it rather
      // than typing a shipping instruction the operator never chose.
      if (automaticBinding && claim.result.reason === "no_binding") {
        log(`${fresh.name}: automatic wrap-up held - the workflow binding was removed before its claim`);
        return false;
      }
      if (claim.result.reason === "manual_trigger") {
        // A Manual binding is an existing operator choice. It may own PR creation itself,
        // so direct shipping must not race it on the same branch. Degrade to the Ship it?
        // card and let the operator choose which path owns the completion.
        const outcome = await applyQueueAction(
          actions,
          fresh,
          { kind: "ask-wrapup", queue: action.queue },
          qcfg,
          Date.now(),
        );
        log(`${fresh.name}: existing workflow is Manual - asked about wrapping up`);
        return outcome.kind !== "noop";
      }
    }
  }

  if (
    action.kind === "auto-wrapup" &&
    !sessionIntentMatches(await client.goal(fresh.id).catch(() => null), action.intentGuard)
  ) return false;

  const apply = () => applyQueueAction(actions, fresh, action, qcfg, Date.now());
  // Keep the grant through a delivery's receipt or the refund of a refused send.
  const outcome = action.kind === "send" || action.kind === "resend" || action.kind === "auto-wrapup"
    ? await runAdmittedForemanWork(client, apply)
    : await apply();
  if (outcome.kind === "sent") log(`${fresh.name}: sent item "${oneLine(outcome.item.intent)}"`);
  else if (outcome.kind === "proposed")
    log(`${fresh.name}: drafted item "${oneLine(outcome.item.intent)}" (awaiting Approve)`);
  else if (outcome.kind === "aborted") log(`${fresh.name}: held off - ${outcome.why}`);
  else if (outcome.kind === "done") log(`${fresh.name}: ${outcome.what}`);
  return outcome.kind !== "noop";
}

/** Policy knobs from config; timings from the module constants. */
function queueConfig(cfg: ForemanConfig): QueueConfig {
  return {
    maxFixAttempts: cfg.maxFixAttempts,
    maxFixRounds: cfg.maxFixRounds,
    settleMs: SETTLE_MS,
    pickupTimeoutMs: PICKUP_TIMEOUT_MS,
    wrapupTriggers: cfg.wrapupTriggers,
    wrapup: cfg.wrapup,
    skipScoutWrapup: cfg.skipScoutWrapup,
    skipReviewArtifactWrapup: cfg.skipReviewArtifactWrapup,
  };
}

/** The same projection for the prompted trigger. Same `settleMs`, deliberately. */
function promptedConfig(cfg: ForemanConfig): PromptedConfig {
  return {
    triggers: cfg.wrapupTriggers,
    wrapup: cfg.wrapup,
    settleMs: SETTLE_MS,
    skipScoutWrapup: cfg.skipScoutWrapup,
    skipReviewArtifactWrapup: cfg.skipReviewArtifactWrapup,
  };
}

function revalidatedPacket(staged: WorkflowSessionEvidenceList, episodeKey: string) {
  const result = staged.continuation;
  return result?.status === "revalidated" && result.episodeKey === episodeKey ? result : null;
}

/** Compare the admitted registration, including identity and bytes, across a verifier call.
 * Ignore capture timestamps: reserving the same proof does not change what was judged.
 * Other episodes and coverage-only edits are not inputs to this completion verifier.
 */
function promptedEvidenceSnapshot(evidence: WorkflowSessionEvidenceList, episodeKey: string): string {
  const packet = revalidatedPacket(evidence, episodeKey);
  const items = [...evidence.images, ...evidence.artifacts]
    .filter(item => item.episodeKey === episodeKey || (packet && item.episodeKey === packet.sourceEpisode))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ updatedAt: _updatedAt, ...item }) => item);
  const excludedCount = items.length === 0 ? evidence.images.length + evidence.artifacts.length : 0;
  return JSON.stringify([evidence.continuation, evidence.artifactAggregateBlocked, excludedCount, items]);
}

/**
 * Admit current-episode evidence and an explicitly revalidated continuation packet.
 *
 * A missing stamp is a legacy row, not proof of current work. The split between metadata and
 * content mirrors the prompt's trust fence: only the former may render above it.
 */
function promptedRegisteredEvidence(
  staged: WorkflowSessionEvidenceList,
  episodeKey: string,
): RegisteredEvidenceInput {
  const packet = revalidatedPacket(staged, episodeKey);
  const admitted = (item: { episodeKey: string | null }) => item.episodeKey === episodeKey ||
    (packet && item.episodeKey === packet.sourceEpisode);
  const items: Array<{ id: string; item: RegisteredEvidenceItem }> = [
    ...staged.images
      .filter(admitted)
      .map((item) => ({
        id: item.id,
        item: {
          metadata: {
            evidenceKind: "image" as const,
            workGeneration: item.generation,
            createdAt: item.createdAt,
            bytes: item.bytes,
          },
          content: {
            displayName: item.displayName,
            sourceLocator: item.sourceLocator,
            caption: item.caption,
          },
        },
      })),
    ...staged.artifacts
      .filter(admitted)
      .map((item) => ({
        id: item.id,
        item: {
          metadata: {
            evidenceKind: item.sourceKind === "command" ? "command" as const : "artifact" as const,
            workGeneration: item.generation,
            createdAt: item.createdAt,
            bytes: item.bytes,
          },
          content: {
            displayName: item.displayName,
            sourceLocator: item.sourceLocator,
            caption: item.caption,
          },
        },
      })),
  ].sort((a, b) => a.item.metadata.createdAt - b.item.metadata.createdAt || a.id.localeCompare(b.id));
  return {
    registrationEligible: staged.registrationEligible,
    artifactAggregateBlocked: staged.artifactAggregateBlocked === true,
    excludedCount: staged.images.length + staged.artifacts.length - items.length,
    continuationStatus: staged.continuation?.episodeKey === episodeKey ? staged.continuation.status : undefined,
    items: items.map(({ item }) => item), totalCount: items.length, truncated: false,
  };
}

/**
 * Re-read every prompted safety gate after evidence work, especially after a verifier call.
 *
 * Running the pure decision again keeps queue precedence, human-attention, instrumentation,
 * settled-idle, logical-key, generation, and intent policy in one place. A changed result is
 * discarded without consuming either the observed or newest generation.
 */
/**
 * Whether a non-chat task's active workflow has already completed and produced an associated
 * pull request, so post-PR commits or repairs skip verification instead of starting another
 * automatic workflow run.
 *
 * Single-repo tasks check the primary PR directly; multi-repo tasks skip only when every repo
 * entry on `task.repoPrs` already has an open or merged PR and a completed run, leaving
 * partially published multi-repo tasks to the daemon's per-binding claim latch.
 */
function prKeyFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(url);
  return match ? `${match[1]}/${match[2]}#${match[3]}`.toLowerCase() : null;
}

export async function completedWorkflowPrFor(
  client: Pick<ForemanClient, "workflowRuns">,
  session: Session,
): Promise<boolean> {
  if (!session.task || session.task.kind === "chat") return false;
  const repoPrs = session.task.repoPrs ?? [];
  const hasPrimaryPr = Boolean(session.prUrl && (session.prState === "open" || session.prState === "merged"));
  if (repoPrs.length === 0 && !hasPrimaryPr) return false;
  if (repoPrs.some((entry) => !entry.prUrl || (entry.prState !== "open" && entry.prState !== "merged"))) {
    return false;
  }
  if (typeof client.workflowRuns !== "function") return false;
  const runs = await client.workflowRuns(noteKeyOf(session)).catch(() => null);
  if (!runs || activeWorkflowOwnsSession(runs)) return false;
  // A V2 run covers every repository of its task, and one that has finished leaves later work alone.
  // The pull requests above are the ones it asked for.
  if (runs.some((run) => run.engine === "v2" && run.status === "completed" && run.bindingState !== "archived")) return true;
  const completed = runs.filter((run) => run.status === "completed" && run.bindingState === "active" && Boolean(run.publishedPrKey));
  if (completed.length === 0) return false;
  const matchesPr = (run: (typeof completed)[number], prUrl: string | null | undefined): boolean => {
    const expectedKey = prKeyFromUrl(prUrl);
    return Boolean(expectedKey && run.publishedPrKey?.toLowerCase() === expectedKey);
  };
  if (repoPrs.length === 0) {
    return completed.some((run) => (!run.repoRoot || run.repoRoot === session.repoRoot) && matchesPr(run, session.prUrl));
  }
  return repoPrs.every((entry) => completed.some((run) =>
    (run.repoRoot ?? session.repoRoot) === entry.repoRoot && matchesPr(run, entry.prUrl)));
}

async function refreshPromptedCandidate(
  client: ForemanClient,
  pcfg: PromptedConfig,
  expected: Extract<PromptedCandidate, { kind: "check" | "retire" }>,
): Promise<{
  session: Session;
  candidate: Extract<PromptedCandidate, { kind: "check" | "retire" }>;
} | null> {
  const sessions = await client.sessions().catch(() => null);
  if (!sessions) return null;
  const session = resolveLiveSession(sessions, expected.logicalKey);
  if (!session) return null;
  const [queueRead, intent] = await Promise.all([
    client.queue(session.id).then((queue) => ({ ok: true as const, queue }), () => null),
    client.goal(session.id).catch(() => null),
  ]);
  if (!queueRead) return null;
  // Re-read, not carried: a binding detached while the verifier ran must turn a chip-bound
  // chat back into a human-ended one here, or the no-binding claim below would fall through
  // to direct shipping on a task the operator never sent to automatic shipping.
  const bindingAnswer = await automaticBindingFor(client, session);
  if (unreadableReason(bindingAnswer) !== null) return null;
  const automaticBinding = boundAnswer(bindingAnswer);
  const completedWorkflowPr = await completedWorkflowPrFor(client, session);
  const current = decidePromptedWrapup({
    session,
    bucket: reportBucket(session, sessions),
    queue: queueRead.queue,
    intent,
    cfg: pcfg,
    now: Date.now(),
    automaticBinding,
    completedWorkflowPr,
  });
  if (
    current.kind !== expected.kind ||
    current.logicalKey !== expected.logicalKey ||
    current.generation !== expected.generation ||
    current.episodeKey !== expected.episodeKey ||
    current.objective !== expected.objective ||
    current.objectiveVersion !== expected.objectiveVersion ||
    current.promptRevision !== expected.promptRevision
  ) return null;
  return { session, candidate: current };
}

/**
 * The `prompted` wrap-up trigger's tick: has this session finished the work a human
 * asked it for in the pane, and if so, ship it?
 *
 * Structured as decide -> verify -> plan -> act, mirroring `decideQueueTick` ->
 * `runVerify` -> `planFromVerify`. All the policy is in the two pure functions; this
 * only does I/O and ordering.
 *
 * THE ORDERING IS THE SAFETY ARGUMENT, and it is the same one `auto-wrapup` makes:
 * the write that CONSUMES the generation lands BEFORE the shipping instruction, so a crash
 * between "typed" and "recorded that we typed" must leave the trigger disarmed. Concretely:
 *
 *   verify -> consume expected generation -> type -> record the answer
 *
 * Every failure degrades toward the human: a consume that fails aborts before typing
 * (nothing happened, we retry next tick, and only so many times - see
 * `promptedFailures`); a type that fails leaves the generation consumed with the Ship it?
 * card as the recovery; a record that fails has the instruction visibly in the pane with
 * a human looking at it.
 *
 * A tick that aborts returns NOT advanced, always. The loop reads that as "nothing here
 * right now" and sleeps IDLE_MS; claiming progress for a write that failed re-selects
 * this same session every BETWEEN_MS instead, which on the paths below the verifier
 * means a model call per 400ms for as long as one endpoint stays broken.
 */
export async function processPromptedWrapup(
  client: ForemanClient,
  cfg: ForemanConfig,
  session: Session,
  live: Session[],
  queue: SessionQueue | null,
  touchedThisPass: Set<string>,
  previews: PassPreviews = PREVIEWS_OFF,
): Promise<boolean> {
  const pcfg = promptedConfig(cfg);

  // The goal is fetched BEFORE the decision because the decision needs it, but it is
  // one loopback GET and every cheap structural gate is inside `decidePromptedWrapup`
  // - so on a session that isn't a candidate this costs one request and no model call.
  // A failed read is not evidence of anything: decide nothing and retry next tick.
  const goal = await client.goal(session.id).catch(() => null);

  // A chip-bound chat or resident task has no `workflowId`; its binding is its explicit
  // Workflow. Resolved once here and handed to both eligibility asks below. An unreadable
  // answer holds rather than letting the decision retire the completion as human-ended.
  const bindingAnswer = await automaticBindingFor(client, session);
  const bindingHold = unreadableReason(bindingAnswer);
  noteBindingHold(session, live, bindingHold);
  if (bindingHold !== null) return false;
  const automaticBinding = boundAnswer(bindingAnswer);
  const completedWorkflowPr = await completedWorkflowPrFor(client, session);
  const workflowSubmits = await workflowSubmitsFor(client, session, previews);

  const candidate = decidePromptedWrapup({
    session,
    bucket: reportBucket(session, live),
    queue,
    intent: goal,
    cfg: pcfg,
    now: Date.now(),
    automaticBinding,
    completedWorkflowPr,
    workflowSubmits,
  });
  notePromptedHold(session, live, candidate);
  if (candidate.kind === "skip") return false;
  if (candidate.kind === "retire") {
    const current = await refreshPromptedCandidate(client, pcfg, candidate);
    if (
      !current ||
      !(await consumePromptedCycle(client, current.session, current.candidate, {
        outcome: "retired",
        summary: candidate.why,
        gaps: [],
      }))
    ) {
      return false;
    }
    log(`${session.name}: prompted automatic wrap-up skipped - ${candidate.why}`);
    return true;
  }

  // Foreman already gave up on this generation - see `promptedFailures`, which counts both
  // the failures below that can repeat forever. Checked HERE, above every read, because
  // the whole point of the cap is to stop spending on it: a check further down would
  // still pay for the evidence gather and the model call it exists to prevent.
  if (promptedFailures.gaveUp(candidate.logicalKey, candidate.generation)) return false;

  // --- evidence. Same discipline as runVerify: any gap in it is a verify-INFRASTRUCTURE
  // failure and must never reach the verifier, which would otherwise find no proof the
  // work was done and answer "incomplete" about work that is finished. Here that
  // mistake is cheap in the right direction (we hold, and type nothing), so each of
  // these returns WITHOUT consuming - the generation stays armed and retries next tick.

  // No base sha: the whole branch since it diverged is the unit of work, because a
  // pane-typed session has no per-item scope to anchor to. That is also why
  // `diffMayIncludeOtherWork` is true below - it always may.
  const planPublication = session.task?.kind === "plan"
    ? await client.planPublicationContext(session.id).catch(() => null)
    : null;
  if (session.task?.kind === "plan" && (!planPublication || planPublication.owner === "unavailable")) {
    log(`${session.name}: prompted wrap-up held - plan publication ownership is unavailable`);
    return false;
  }
  const completionContract = taskCompletionContract(session.task?.kind, planPublication?.owner === "workflow", session.task?.planPolicy?.storage);
  const [diff, transcriptRead, evidenceRead] = await Promise.all([
    client.diff(session.id).catch(() => null),
    client.transcriptSize(session.id).then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const, value: null }),
    ),
    completionContract
      ? client.workflowEvidence(session.id, true).then(
        (value) => ({ ok: true as const, value }),
        () => ({ ok: false as const, value: null }),
      )
      : Promise.resolve({ ok: true as const, value: null }),
  ]);
  if (!diff || !diff.ok) {
    log(`${session.name}: prompted wrap-up held - could not read the diff`);
    return false;
  }
  if (!transcriptRead.ok) {
    log(`${session.name}: prompted wrap-up held - could not read the transcript anchor`);
    return false;
  }
  if (!evidenceRead.ok || (completionContract && !evidenceRead.value)) {
    log(`${session.name}: prompted wrap-up held - could not read registered evidence`);
    return false;
  }
  const transcriptAnchor = transcriptRead.value;
  const registeredEvidence = completionContract && evidenceRead.value
    ? promptedRegisteredEvidence(evidenceRead.value, candidate.episodeKey)
    : null;

  const intentGuard = {
    objective: candidate.objective,
    objectiveVersion: candidate.objectiveVersion,
    promptRevision: candidate.promptRevision,
    episodeKey: candidate.episodeKey,
  };
  // An empty diff decides itself, and decides it WITHOUT a model call: the session
  // changed nothing, so there is nothing to commit, push or open a PR for. This is the
  // common case for a question-and-answer session ("what does this function do?"), and
  // it is exactly the case that would otherwise make this trigger obnoxious - a Ship
  // it? card on every conversation. Stamped, because the answer will not change while
  // the session sits idle.
  // Local plan bundles live outside Git. Their bound validation still needs the ordinary
  // verifier and completion claim, whose daemon gates enforce exact approval and evidence.
  const localPlanValidation = session.task?.kind === "plan"
    && session.task.planPolicy?.storage === "local" && planPublication?.owner === "workflow";
  if (!diff.patch.trim() && !localPlanValidation) {
    // The consume IS the whole tick here, so its result is the tick's result. Swallowing
    // it and claiming progress anyway would re-process this session every BETWEEN_MS -
    // four loopback reads a pass against the daemon's single synchronous handle, which
    // also serves hook ingest and SSE - for as long as the write stays broken.
    const current = await refreshPromptedCandidate(client, pcfg, candidate);
    if (
      !current ||
      // `empty`, never `held`: no verifier ever ran, so there is no summary to send back
      // and nothing for recovery to ask the session to finish. The distinction is the
      // whole reason the outcome vocabulary is wider than a boolean.
      !(await consumePromptedCycle(client, current.session, current.candidate, {
        outcome: "empty",
        summary: "the session changed nothing",
        gaps: [],
      }))
    ) {
      return false;
    }
    log(`${session.name}: prompted wrap-up held - the session changed nothing`);
    return true;
  }

  // The resolved objective gate above catches explicit mockup-style contracts. The diff
  // adds a content-shaped backstop for terse prompts whose only changes landed in the
  // repository's review-artifact paths. Retire before transcript gathering or verification:
  // the result cannot become eligible for automatic shipping later in this generation.
  const block = promptedWrapupBlock(
    session,
    candidate.objective,
    cfg,
    automaticBinding,
    diff.truncated ? null : diffReviewPaths(diff.patch),
  );
  if (block) {
    // R2: a review-artifact retire on a session whose Foreman Complete binding is still waiting
    // says so on the decision, which is what makes it visible as an unstarted workflow rather
    // than a silent retire. Read for any task kind; a failed read holds and retries next tick,
    // because the decision is written once and a missing mark would hide the workflow for good.
    const pending = block.kind === "review_artifact" ? await bindingPendingFor(client, session) : false;
    if (pending === null) {
      log(`${session.name}: prompted wrap-up held - the workflow binding's ownership could not be read`);
      return false;
    }
    const current = await refreshPromptedCandidate(client, pcfg, candidate);
    if (
      !current ||
      !(await consumePromptedCycle(client, current.session, current.candidate, {
        outcome: "retired",
        summary: block.reason,
        gaps: [],
        ...(pending ? { bindingPending: true as const } : {}),
      }))
    ) {
      return false;
    }
    log(`${session.name}: prompted automatic wrap-up skipped - ${block.reason}${pending ? " (its bound workflow has not started)" : ""}`);
    return true;
  }

  const window = await client.transcript(session.id).catch(() => null);
  if (!window || window.unavailable) {
    log(`${session.name}: prompted wrap-up held - could not read the transcript`);
    return false;
  }

  const { standards, instructions } = await judgingContext(client, session, diff.patch);
  const operatorAnswers = await client.workflowInputDecisions(session.id).catch(() => null);
  if (!operatorAnswers) {
    log(`${session.name}: prompted wrap-up held - could not read workflow input decisions`);
    return false;
  }
  const verifiedAnswersDigest = operatorAnswersDigest(operatorAnswers);
  const verificationHistory = promptedVerificationHistory(queue, candidate);
  const intentReview = previews.editableIntent;
  const operatorConfirmed = intentReview && goal?.operatorConfirmedAt !== undefined
    && goal.operatorConfirmedVersion === candidate.objectiveVersion
    ? { at: goal.operatorConfirmedAt, version: goal.operatorConfirmedVersion } : null;

  // The SAME verifier the queue uses, deliberately. "Did this diff satisfy the durable
  // objective, in light of the latest focus?" is one question, and a second prompt for it
  // would be a second thing to keep true.
  const result = await withPlanPublicationGuard(planPublication, () => observeModel("verify", cfg, session, async () => verifyItem({
    session: { name: session.name, cwd: session.cwd, gitBranch: session.gitBranch },
    intent: candidate.objective,
    focus: candidate.focus,
    round: verificationHistory.round,
    diff: diff.patch,
    diffTruncated: diff.truncated,
    // Always true here: with no per-item base sha the diff is the whole branch, which
    // may well carry work from before this intent episode. Telling the verifier so is
    // what stops it crediting - or blaming - this objective for someone else's commits.
    diffMayIncludeOtherWork: true,
    transcript: window.messages,
    transcriptTruncated: window.truncated,
    standards: standards.docs,
    standardsTruncated: standards.truncated,
    instructions,
    priorGaps: verificationHistory.priorGaps,
    // The trusted boundary this session's task was actually delivered, resolved
    // STRUCTURALLY from the durable task kind on the live session Foreman just re-read -
    // never from transcript prose, which is evidence being judged.
    //
    // This is what closes the reported deadlock. A dispatched ship task's objective very
    // often still says "open a reviewable pull request", while `withTaskKindContract` told
    // that agent in the same delivery not to. Without the contract the verifier is right
    // by its own lights and wrong about the boundary: it answers incomplete, the hold
    // spends the generation, and the bound workflow never gets the finished work.
    //
    // Ship/Bugfix always carry their implementation handoff. Plans carry a planning
    // handoff only under current workflow ownership; personal sessions carry neither.
    completionContract,
    registeredEvidence,
    operatorAnswers,
    // With the editable-intent preview on, the verifier is also asked whether the intent itself is
    // out of date, and told when the operator confirmed this version. With it off, neither key is
    // passed and the prompt is exactly today's.
    ...(intentReview ? { intentReview: true, ...(operatorConfirmed ? { operatorConfirmed } : {}) } : {}),
  }, ...roleModelOptions(cfg, "verify", session))), () => client.planPublicationContext(session.id));
  if (!result) {
    log(`${session.name}: prompted wrap-up held - plan publication ownership changed during verification`);
    return false;
  }
  if (result.kind === "failed") {
    // Unlike the queue there is no item to escalate, but the failure is bounded the
    // same way and for the same reason - see `PromptedFailureTracker`. Under the cap
    // the generation stays armed and retries next tick; at the cap Foreman consumes it.
    // A later completed generation gets a fresh bounded counter even when intent is unchanged.
    const failures = promptedFailures.onFailure(candidate.logicalKey, candidate.generation);
    if (failures >= VERIFY_FAILURE_CAP) {
      const current = await refreshPromptedCandidate(client, pcfg, candidate);
      if (current) {
        // `verification_failed`, and deliberately NOT `held`. A hold is a MODEL's verdict
        // that the work is unfinished; this is the verifier infrastructure failing enough
        // times to give up, and no one has judged this work at all. Labelling it `held`
        // would let a later recovery send "blocking gaps" that no verifier ever wrote.
        await consumePromptedCycle(client, current.session, current.candidate, {
          outcome: "verification_failed",
          summary: `verification failed ${failures}x: ${result.reason}`,
          gaps: [],
        });
      }
      log(
        `${session.name}: prompted wrap-up gave up - verify failed ${failures}x (${result.reason})`,
      );
      return false;
    }
    log(`${session.name}: prompted wrap-up held - verify failed (${result.reason})`);
    // NOT `advanced`: nothing was written and nothing changed. Reporting a failed tick
    // as progress makes the loop skip its IDLE_MS sleep and re-select this same session
    // on the very next pass - the generation is still armed - turning a broken verifier into a hot loop of model
    // calls separated only by BETWEEN_MS.
    return false;
  }

  let current = await refreshPromptedCandidate(client, pcfg, candidate);
  if (!current || current.candidate.kind !== "check") return false;

  const completionSessionId = current.session.id;
  if (planPublication && !await planPublicationStillCurrent(planPublication, () => client.planPublicationContext(completionSessionId))) {
    log(`${session.name}: prompted wrap-up held - plan publication ownership changed before completion`);
    return false;
  }

  // A workflow can be attached or removed while the verifier runs. Do not consume a verdict
  // judged against an evidence obligation that no longer applies (or has just become due).
  if (registeredEvidence) {
    const freshEvidence = await client.workflowEvidence(current.session.id, true).catch(() => null);
    if (!freshEvidence || freshEvidence.registrationEligible !== registeredEvidence.registrationEligible) {
      log(`${session.name}: prompted wrap-up held - workflow evidence eligibility changed or is unavailable`);
      return false;
    }
    if (evidenceRead.value && promptedEvidenceSnapshot(freshEvidence, candidate.episodeKey)
      !== promptedEvidenceSnapshot(evidenceRead.value, candidate.episodeKey)) {
      log(`${session.name}: prompted wrap-up held - workflow evidence changed during verification`);
      return false;
    }
  }

  const freshAnswers = await client.workflowInputDecisions(current.session.id).catch(() => null);
  if (!freshAnswers || operatorAnswersDigest(freshAnswers) !== verifiedAnswersDigest) {
    log(`${session.name}: prompted wrap-up held - workflow input decisions changed or are unavailable`);
    return false;
  }

  const registrationRequired = registeredEvidence && workflowEvidenceRegistrationRequired(
    registeredEvidence.registrationEligible, registeredEvidence.artifactAggregateBlocked,
  );
  // A clean model answer cannot turn excluded registrations into completion proof.
  if (registrationRequired && registeredEvidence.excludedCount &&
      registeredEvidence.totalCount === 0 && !result.verdict.gaps.some(gap => gap.severity === "blocking")) {
    result.verdict.complete = false;
    result.verdict.summary = "Earlier registrations require verified evidence for the current completion contract.";
    result.verdict.gaps.push({ id: "workflow-evidence-current-contract", severity: "blocking", kind: "unverified",
      path: "", detail: "Registered evidence could not be validated for the current contract.",
      fix: "Check the current checkout and register the verified packet through submit_workflow_evidence." });
  }
  const blockingGaps = result.verdict.gaps.filter((gap) => gap.severity === "blocking");
  const trackedDecisionGaps = reconcileGaps(
    verificationHistory.priorGaps,
    result.verdict,
    verificationHistory.round,
  );
  const verificationEvidenceFallback = Boolean(
    result.verdict.complete
    && registeredEvidence
    && registeredEvidence.registrationEligible
    && (registeredEvidence.totalCount > 0 || !registrationRequired)
    // A revalidated prior packet can support an ordinary clean verdict. The fallback
    // needs a registration or a daemon-recorded capacity refusal in this episode.
    && registeredEvidence.continuationStatus !== "revalidated"
    && blockingGaps.length > 0
    && blockingGaps.every((gap) => gap.kind === "unverified"),
  );
  if (result.verdict.complete && (blockingGaps.length === 0 || verificationEvidenceFallback)) {
    const claimSummary = verificationEvidenceFallback
      ? `verification-evidence fallback: ${result.verdict.summary}`
      : result.verdict.summary;
    const claim = await tryWorkflowCompletionClaim(
      client,
      current.session.id,
      promptedCompletionClaim({
        noteKey: current.candidate.logicalKey,
        workCycle: {
          logicalKey: current.candidate.logicalKey,
          generation: current.candidate.generation,
        },
        intent: intentGuard,
        headSha: diff.headSha,
        transcriptAnchor,
        summary: claimSummary,
        expectedOperatorAnswersDigest: verifiedAnswersDigest,
        ...(evidenceRead.value?.continuation?.status === "revalidated"
          ? { expectedContinuationPacket: evidenceRead.value.continuation.packet } : {}),
        ...(planPublication ? { expectedPlanPublication: planPublication } : {}),
      }),
    );
    if (claim.kind === "failed") {
      log(`${session.name}: workflow completion claim failed closed (${claim.error})`);
      return false;
    }
    if (claim.kind === "claimed") {
      noteDecisionLogWrite(recordCompletionDecision({
        at: Date.now(),
        sessionId: current.session.id,
        sessionName: current.session.name,
        taskKind: current.session.task?.kind ?? null,
        generation: current.candidate.generation,
        episodeKey: current.candidate.episodeKey,
        outcome: "workflow_claimed",
        summary: claimSummary,
        gaps: [],
        runId: claim.result.runId,
      }));
      log(`${session.name}: workflow claimed prompted completion for run ${claim.result.runId}`);
      return true;
    }
    if (registeredEvidence?.artifactAggregateBlocked && claim.result.reason === "no_binding") {
      log(`${session.name}: prompted wrap-up held - the workflow owning the text refusal could not claim it`);
      return false;
    }
    if (registeredEvidence?.continuationStatus === "revalidated" && claim.result.reason === "no_binding") {
      log(`${session.name}: prompted wrap-up held - the workflow owning the revalidated evidence could not claim it`);
      return false;
    }
    if (planPublication?.owner === "workflow" && claim.result.reason === "no_binding") {
      log(`${session.name}: prompted wrap-up held - the plan workflow was removed before its claim`);
      return false;
    }
    if (claim.result.reason === "manual_trigger" && !verificationEvidenceFallback) {
      // Preserve the active Manual binding and surface the verified boundary to the
      // human without starting direct PR shipping alongside that binding.
      current = await refreshPromptedCandidate(client, pcfg, candidate);
      if (
        !current ||
        !(await consumePromptedCycle(
          client,
          current.session,
          current.candidate,
          { outcome: "asked", summary: claimSummary, gaps: [] },
          { ask: true, ...(planPublication ? { expectedPlanPublication: planPublication } : {}) },
        ))
      ) return false;
      log(`${session.name}: existing workflow is Manual - asked about wrapping up`);
      return true;
    }
    // An evidence fallback is safe only when the authoritative Workflow was actually
    // claimed. A Manual binding or no binding cannot run those checks, so retain the
    // blocking unverified gaps and fall through to the ordinary hold plan below.
    current = await refreshPromptedCandidate(client, pcfg, candidate);
    if (!current || current.candidate.kind !== "check") return false;
  }
  if (session.task?.kind === "plan" && session.task.planPolicy?.storage === "local") {
    log(`${session.name}: local plan publication is waiting for its daemon receipt; no direct PR handoff`);
    return false;
  }
  const plan = planPromptedWrapup(
    candidate.episodeKey,
    result.verdict,
    pcfg,
    foremanMayActLive(cfg, current.session.cwd, current.session.repoRoot),
  );

  if (plan.kind === "ask-wrapup") {
    // The card and consumed generation are one durable fact: a failure must leave both
    // absent so this verified boundary remains retryable.
    if (
      !(await consumePromptedCycle(
        client,
        current.session,
        current.candidate,
        { outcome: "asked", summary: result.verdict.summary, gaps: [] },
        { ask: true, ...(planPublication ? { expectedPlanPublication: planPublication } : {}) },
      ))
    ) {
      return false;
    }
    log(`${session.name}: prompted work looks complete - asked about wrapping up`);
    return true;
  }

  // A no-binding claim is only an observation, not a reservation of direct publication.
  // Re-read after the claim and candidate refresh, immediately before authorizing the
  // direct handoff, so a newly attached workflow cannot inherit that stale fallback.
  const directHandoffSessionId = current.session.id;
  if (plan.kind === "auto-wrapup" && planPublication && !await planPublicationStillCurrent(
    planPublication, () => client.planPublicationContext(directHandoffSessionId),
  )) {
    log(`${session.name}: prompted wrap-up held - plan publication ownership changed before direct handoff`);
    return false;
  }

  // Consume the generation FIRST - before anything types - for the reason in the header.
  // A failed compare-and-set aborts: proceeding would be typing an instruction that pushes with
  // nothing recording that we did, so the next tick would do it again. It also aborts
  // as NOT advanced, and counts a strike: nothing was written, and the generation is still
  // armed, so claiming progress would spend a full evidence gather plus a model call
  // per BETWEEN_MS against a session whose only broken part is one endpoint.
  //
  // On the shipping path the SAME write also latches the direct handoff against this
  // intent episode. Consuming the generation alone is not enough to disarm this trigger,
  // and deliberately so: the instruction below makes the agent commit, push, open a PR
  // and follow CI, and its settled Stop completes a LATER generation under the human's
  // unchanged intent - so a generation-only guard re-arms on the very turn the injection
  // caused and types the instruction again. That was the loop. One request, so a crash
  // between "recorded" and "typed" leaves the handoff recorded rather than repeatable.
  if (
    !(await consumePromptedCycle(
      client,
      current.session,
      current.candidate,
      plan.kind === "auto-wrapup"
        ? { outcome: "direct_handoff", summary: result.verdict.summary, gaps: [] }
        // The hold's reason, stored rather than only logged. `plan.why` is the verifier's
        // own words for what is missing, and the blocking gaps beside it are what Phase 2
        // sends back - so this is the one outcome that carries them.
        : { outcome: "held", summary: plan.why, gaps: blockingDecisionGaps(trackedDecisionGaps) },
      {
        ...(plan.kind === "auto-wrapup" ? { directHandoff: "direct-ship" as const } : {}),
        ...(planPublication
          ? { expectedPlanPublication: planPublication }
          : directShipNeedsUnboundOwner(current.session, plan.kind)
            ? { expectedPlanPublication: { owner: "skill" as const } }
            : {}),
      },
    ))
  ) return false;

  if (plan.kind === "hold") {
    const pr = recoveryPr(current.session);
    const skipRelay = (why: string) => {
      if (pr.url || pr.refusal) log(`${session.name}: post-PR hold generation=${current.candidate.generation} skipped: ${why}`);
    };
    // The verifier judged the intent itself out of date (plan section 4c). The cycle is consumed as
    // held, as for any hold; then, once per episode, the operator is asked instead of the gaps going
    // to recovery. An episode the operator already answered is an ordinary hold, and so is a card the
    // daemon would not take: the next verification that judges the intent stale asks again.
    if (intentReview && result.verdict.intentStale) {
      const read = await client.intentMismatch(current.session.id).catch(() => null);
      if (read !== null && read !== "disabled" && read.episodeKey === candidate.episodeKey
        && (read.state === "open" || (read.state === "none" && await fileIntentMismatchCard(client, cfg, current.session,
          intentGuard, "stale", result.verdict.intentStale.reason, blockingDecisionGaps(trackedDecisionGaps).map(intentGapLine),
          window.messages) !== "not-asked"))) {
        skipRelay("intent review needs the operator");
        log(`${session.name}: prompted wrap-up held - the intent looks out of date; ${read.state === "none" ? "asked" : "waiting for"} the operator`);
        return true;
      }
    }
    // A bound chat session reaches its held-gap relay through the unstarted-workflow net, whose
    // views are read only for it: the ordinary kinds never need them here.
    const heldTask = current.session.task;
    const ordinaryHeld = Boolean(heldTask) && heldGapRecoveryApplies(
      heldTask!.kind,
      planStartsWorkflowOnCompletion(heldTask!, planPublication),
    );
    const heldViews = cfg.keepShipTasksMoving && heldTask?.kind === "chat"
      ? await readUnstartedViews(client, cfg, previews)
      : NO_UNSTARTED_VIEWS;
    if (
      cfg.keepShipTasksMoving
      && heldTask
      && (ordinaryHeld || unstartedAdmitsChat(heldTask.kind, heldViews.get(current.session.id)?.autoBound ?? false))
      && isActiveTask(heldTask.status)
    ) {
      const latestSessions = await client.sessions().catch(() => null);
      const latest = latestSessions
        ? resolveLiveSession(latestSessions, current.candidate.logicalKey)
        : null;
      if (!latest || !latestSessions) {
        skipRelay("live session unavailable");
      } else if (pr.refusal || pr.url !== recoveryPr(latest).url || latest.task?.id !== heldTask.id
        || latest.workCycle?.generation !== current.candidate.generation) {
        skipRelay(pr.refusal ?? recoveryPr(latest).refusal ?? "task, PR or generation changed");
      } else {
        const recovery = await resolveShipRecoveryCandidate(
          client,
          cfg,
          latest,
          latestSessions,
          "immediate-held",
          heldViews,
          skipRelay,
        );
        if (recovery && !await heldGapDeliveryProceeds(client, cfg, recovery, previews)) {
          skipRelay("intent mismatch");
        } else if (recovery) {
          const payload = recovery.decision.kind === "recover" ? recovery.decision.payload : null;
          const delivered = await deliverShipRecovery(
            client,
            recovery,
            payload,
            "immediate-held",
          );
          for (const id of delivered) touchedThisPass.add(id);
        }
      }
    } else {
      skipRelay(cfg.keepShipTasksMoving ? "no eligible managed task" : "recovery disabled");
    }
    log(`${session.name}: prompted wrap-up held - ${oneLine(plan.why)}`);
    return true;
  }

  try {
    await client.inject(current.session.id, plan.payload);
  } catch (err) {
    // Never retry: a retry IS the double-push. Fall back to the card, which is exactly
    // `ask` mode and puts this same text one click away.
    //
    // And correct the record while doing it. The generation was consumed with
    // `direct_handoff` a moment ago, before anything typed, because that ordering is what
    // stops the instruction being sent twice - so the mark cannot be rolled back now. What
    // it CAN stop doing is claiming the agent received something it never received, which
    // is the difference between a later reader seeing handed-over work and seeing work
    // still waiting on this card. Best-effort on purpose: it corrects a record, the card
    // above is the recovery, and this must not throw over the top of an injection failure
    // the caller is already reporting.
    log(`${session.name}: could not send the prompted wrap-up (${String(err)}) - asking instead`);
    // A lost response can hide a committed ask. Replaying it could clear a newer answer.
    await client.markWrapupAsked(current.session.id, { clearAnswer: true }).catch((error: unknown) => {
      log(`direct handoff recovery ask failed (${describeWrapupWriteFailure(error)})`);
    });
    await client.markPromptedHandoffUndelivered(
      current.session.id,
      current.candidate.logicalKey,
      current.candidate.generation,
    ).catch((error: unknown) => {
      log(`direct handoff correction failed (${describeWrapupWriteFailure(error)})`);
    });
    return true;
  }

  // Record WHAT was sent, but deliberately NOT `wrapupAskedAt`.
  //
  // The card renders on `wrapupAskedAt !== null && wrapupAnswer === null`, so stamping
  // the ask here would open a window - however brief, and unbounded if the write below
  // fails - in which the card offers to send an instruction the agent has already been
  // given. On the drain path that window is accepted because `wrapupAskedAt` is also
  // that trigger's once-only guard and has to be written. This trigger's guard is
  // the consumed work-cycle generation, already stamped above, so there is nothing
  // forcing the same trade-off: leaving the ask unstamped means no card can ever double-offer.
  const expectedDirectHandoff = {
    logicalKey: current.candidate.logicalKey,
    generation: current.candidate.generation,
  };
  // The daemon checks this guard on every write, including when the first response was lost.
  // Retry transport and server failures once. A refusal such as 409 ends the attempt.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await client.setWrapupAnswer(current.session.id, plan.payload, expectedDirectHandoff);
      break;
    } catch (err) {
      const retry = attempt === 0 && (!(err instanceof WrapupAnswerError) || err.status >= 500);
      log(`${session.name}: could not record the prompted wrap-up receipt (${String(err)})${retry ? " - retrying receipt" : ""}`);
      if (!retry) break;
      await sleep(BETWEEN_MS);
    }
  }
  log(`${session.name}: prompted work complete - sent "${plan.payload}"`);
  return true;
}

/**
 * Clamp a reason to the wire schema's bounds, HERE, before it can be rejected.
 *
 * The schema refuses over-long text rather than truncating it, and this reason travels
 * inside the consume - so an unbounded summary would not merely lose the reason, it would
 * fail the consume itself, leave the generation armed, and spend a full evidence gather
 * plus a model call every unhurried tick until the strike cap. Most of these summaries come
 * from the verifier and are already clamped; `verification_failed` carries a runner failure
 * reason, which is whatever a broken child process wrote to stderr, and that is exactly the
 * case where a reason must not be able to break the write it rides on.
 */
function boundedDecision(decision: PromptedCompletionDisposition): PromptedCompletionDisposition {
  const clamp = (value: string, max: number): string =>
    value.length > max ? value.slice(0, max) : value;
  return {
    outcome: decision.outcome,
    summary: clamp(decision.summary, PROMPTED_DECISION_SUMMARY_MAX),
    gaps: decision.gaps.slice(0, PROMPTED_DECISION_GAPS_MAX).map((gap) => ({
      id: clamp(gap.id, PROMPTED_DECISION_GAP_ID_MAX),
      severity: gap.severity,
      kind: gap.kind,
      path: clamp(gap.path, PROMPTED_DECISION_GAP_PATH_MAX),
      detail: clamp(gap.detail, PROMPTED_DECISION_GAP_DETAIL_MAX),
      strikes: gap.strikes,
    })),
    ...(decision.bindingPending ? { bindingPending: true as const } : {}),
  };
}

/**
 * The verdict's BLOCKING gaps, bounded, as the durable record of what is missing.
 *
 * Blocking only: an advisory gap is by definition something the human's request did not
 * depend on, and storing one would put "rename this variable" in front of Phase 2 as a
 * reason a task is stuck. The count and text bounds are the schema's, re-stated nowhere -
 * `PromptedCompletionDispositionSchema` refuses anything past them at the write boundary,
 * and the verifier has already clamped each field to the same lengths.
 */
function blockingDecisionGaps(gaps: TrackedGap[]): PromptedCompletionGap[] {
  return gaps
    .filter((gap) => gap.severity === "blocking")
    .slice(0, PROMPTED_DECISION_GAPS_MAX)
    .map((gap) => ({
      id: gap.id,
      severity: gap.severity,
      kind: gap.kind,
      path: gap.path,
      detail: gap.detail,
      strikes: gap.strikes,
    }));
}

/** What triage needs to know about the item Foreman commissioned, if any. */
function queueItemContext(item: WorkItem | null): ReviewInput["queueItem"] {
  if (!item) return undefined;
  return {
    intent: item.intent,
    round: item.round,
    openGaps: item.gaps.filter((g) => g.severity === "blocking").map((g) => g.detail),
  };
}

/** The daemon surface the apply layer needs, bound to this client. */
function queueActions(client: ForemanClient, _cfg: ForemanConfig, expectedIntent?: SessionIntentGuard | null): QueueActions {
  return {
    sessions: () => client.sessions(),
    getConfig: () => client.getConfig(),
    queue: (id) => client.queue(id),
    setItemState: (sid, iid, patch) => client.setItemState(sid, iid, patch),
    inject: (id, text) => client.inject(id, text),
    markSent: (sid, iid, sha, anchor) => client.markSent(sid, iid, sha, anchor),
    recoverItem: (sid, iid) => client.recoverItem(sid, iid),
    markWrapupAsked: (id, retire) => client.markWrapupAsked(id, { expectedIntent, retire }),
    setWrapupAnswer: (id, answer) => client.setWrapupAnswer(id, answer),
    captureScope: (s) => captureScope(client, s),
    holdsLease: () => isLeader,
  };
}

/**
 * The item's scope at delivery: HEAD now (so the diff shows only what THIS item
 * changes) and the transcript's current byte size (so the verify window starts
 * exactly at this item's first turn).
 */
async function captureScope(
  client: ForemanClient,
  session: Session,
): Promise<{ baseSha: string | null; transcriptAnchor: number | null }> {
  const [diff, size] = await Promise.all([
    client.diff(session.id).catch(() => null),
    client.transcriptSize(session.id).catch(() => null),
  ]);
  return { baseSha: diff?.headSha ?? null, transcriptAnchor: size };
}

/**
 * Verify one item: gather the evidence, ask a fresh tool-less reviewer, then apply
 * the plan. Read-only - it runs in ANY mode, so a dry-run shows real judgment
 * before Foreman ever types.
 *
 * The reviewer is tool-less (it cannot read the repo), so the worker gathers
 * everything it will see. That is a feature, not a limitation: the prompt embeds
 * untrusted repo content, and a tool-enabled reviewer would be steerable by it.
 */
async function runVerify(
  client: ForemanClient,
  cfg: ForemanConfig,
  session: Session,
  item: WorkItem,
  queue: SessionQueue,
  qcfg: QueueConfig,
): Promise<void> {
  await client
    .setItemState(session.id, item.id, { state: "verifying" })
    .catch(() => {});

  // --- evidence, and the two ways gathering it can fail HONESTLY ---

  const diff = await client.diff(session.id, item.baseSha).catch(() => null);
  if (!diff) return void (await failVerify(client, session, item, qcfg, "could not read the diff"));

  // ANY failed diff is verify-INFRASTRUCTURE broken, and must never reach the
  // verifier. `SessionDiff.patch` is a non-optional string that defaults to "" on
  // failure, so falling through renders "(no changes were made)" and the verifier
  // dutifully invents gaps for work that may well be done - the fail-open behavior
  // the whole evidence-first design exists to eliminate. Gating this on
  // `item.baseSha` left that door open for an item whose scope capture found no
  // HEAD (no cwd, or not a git repo): failed diff, null base, straight through.
  //
  // Retry-then-escalate rather than escalate-on-sight: a diff can fail transiently
  // (a concurrent index.lock, a busy worktree), and failVerify is exactly the
  // "retry a few times, then hand it to the human" shape that fits. A genuinely
  // unreachable base is not transient, so it just spends the three attempts and
  // escalates - with its own wording, since "the base commit is gone" is the one
  // cause a human can act on.
  if (!diff.ok) {
    const why = item.baseSha
      ? `${diff.error ?? "the base commit is gone"} - verify this item by hand`
      : diff.error ?? "could not read the diff";
    return void (await failVerify(client, session, item, qcfg, why));
  }

  const anchor = item.transcriptAnchor;
  const window =
    anchor !== null
      ? await client.transcriptSince(session.id, anchor).catch(() => null)
      : await client.transcript(session.id).catch(() => null);
  // `unavailable` is a 200, not a throw: the route answers "I couldn't resolve a
  // transcript path" with an EMPTY window rather than an error. It is the same
  // verify-infrastructure failure as `!window` and must be treated as one - left to
  // fall through it renders "(no transcript turns for this item)", the verifier
  // finds no evidence the work was done, and its invented gaps get typed back into
  // an agent that may well have finished. Triage already routes up on this flag
  // (see triage.ts's `no-transcript-file`); this is the same fact, same answer.
  if (!window || window.unavailable) {
    return void (await failVerify(client, session, item, qcfg, "could not read the transcript"));
  }

  // The file is now SHORTER than the anchor: the transcript was reset (a `/clear`),
  // so the anchor is meaningless. Judging the item against a near-empty window
  // would invent gaps for work that may well be done.
  if (window.reset) {
    await client.setItemState(session.id, item.id, {
      state: "escalated",
      escalationReason:
        "this session's transcript was cleared, so Foreman can't see what was done - verify by hand",
    });
    log(`${session.name}: transcript reset under the item's anchor; escalated`);
    return;
  }

  const { standards, instructions } = await judgingContext(client, session, diff.patch);

  const result = await observeModel("verify", cfg, session, async () => verifyItem({
    session: { name: session.name, cwd: session.cwd, gitBranch: session.gitBranch },
    intent: item.intent,
    round: item.round,
    diff: diff.patch,
    diffTruncated: diff.truncated,
    // The diff is cumulative whenever the agent doesn't commit, so an earlier item
    // delivered at this same base has its uncommitted work in here too.
    diffMayIncludeOtherWork: diffMayIncludeOtherWork(item, queue.items),
    transcript: window.messages,
    transcriptTruncated: window.truncated,
    standards: standards.docs,
    standardsTruncated: standards.truncated,
    instructions,
    priorGaps: item.gaps,
  }, ...roleModelOptions(cfg, "verify", session)));

  if (result.kind === "failed") {
    return void (await failVerify(client, session, item, qcfg, result.reason));
  }

  // A verdict the machine can't act on is the same event as a reviewer that never
  // produced one, so it takes the same retry-then-escalate path rather than a second
  // one of its own.
  const outcome = planFromVerify(
    item,
    result.verdict,
    foremanMayActLive(cfg, session.cwd, session.repoRoot),
    qcfg,
  );
  if (outcome.kind === "failed") {
    return void (await failVerify(client, session, item, qcfg, outcome.reason));
  }
  const plan = outcome.plan;
  await client.setItemState(session.id, item.id, {
    state: plan.state,
    round: plan.round,
    gaps: plan.gaps,
    escalationReason: plan.escalationReason,
    lastVerdict: plan.lastVerdict,
    // The draft lands in the SAME write as the state it belongs to, so the item is
    // never `proposed` with no text under it - the window in which Approve would
    // consent to a prompt the human never saw.
    proposedPayload: plan.proposedPayload,
    // A verdict is evidence about the work, so it clears the transient-failure
    // count - the same "onSuccess" shape ReviewFailureTracker uses.
    verifyFailures: 0,
  });
  log(
    `${session.name}: verified "${oneLine(item.intent)}" -> ${plan.state}` +
      (plan.state === "queued" || plan.state === "proposed" ? ` (round ${plan.round})` : ""),
  );
}

/**
 * A transient verify failure (spawn/timeout/parse-miss). Under the cap the item
 * goes back to `in_progress` to retry next tick; at the cap it escalates.
 *
 * The count is DURABLE, deliberately diverging from ReviewFailureTracker's
 * in-memory design. That tracker can live in memory because marker churn naturally
 * resets and bounds it; the queue has no marker churn, so an item in `verifying`
 * with a broken `claude` binary plus a crash-looping worker would reset the count
 * every restart and respawn forever. And a round is never consumed by a transient
 * failure, so maxFixRounds does not bound it either. Comment kept prominent
 * because someone will otherwise "fix" this back to in-memory.
 */
async function failVerify(
  client: ForemanClient,
  session: Session,
  item: WorkItem,
  qcfg: QueueConfig,
  reason: string,
): Promise<void> {
  const failures = item.verifyFailures + 1;
  if (failures >= VERIFY_FAILURE_CAP) {
    await client
      .setItemState(session.id, item.id, {
        state: "escalated",
        verifyFailures: failures,
        escalationReason: `Foreman could not verify this item (${failures} attempts): ${reason}`,
      })
      .catch(() => {});
    log(`${session.name}: verify failed ${failures}x; escalated (${reason})`);
    return;
  }
  await client
    .setItemState(session.id, item.id, { state: "in_progress", verifyFailures: failures })
    .catch(() => {});
  log(`${session.name}: verify failed, will retry (${reason})`);
}

/**
 * What a verify judges an item AGAINST: this repo's standards, and the operator's own
 * instructions. Shared by the two verify entry points (the work queue and the prompted
 * wrap-up), which call the same `verifyItem` with the same shape and had this block
 * byte-for-byte twice - including the fallback literal, which is the part that must not drift.
 *
 * Both degrade to ABSENT rather than holding the tick, and that rule is why it is worth one
 * function: a repo with no FOREMAN.md is the ordinary case and must verify exactly as it did
 * before the file existed, so a failed read has to be indistinguishable from "there is none".
 * Two copies of that reasoning are two chances for one of them to start holding the tick
 * instead.
 */
async function judgingContext(
  client: ForemanClient,
  session: Session,
  patch: string,
): Promise<{ standards: StandardsBundle; instructions: string }> {
  const [standards, instructions] = await Promise.all([
    client.standards(session.id, changedPaths(patch)).catch(() => ({ docs: [], truncated: false })),
    readInstructions(client),
  ]);
  return { standards, instructions };
}

/** Collapse whitespace and cap a string to one short line for a log. */
function oneLine(s: string, max = 60): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * Review + act on one session, unless we've already handled its current prompt.
 *
 * Returns whether it did any work. A session that stays `needs-you` after Foreman
 * has escalated it to the human remains a target forever, so "already handled" and
 * "debounced" are exactly the states the loop must not hurry back for.
 */
async function processSession(
  client: ForemanClient,
  cfg: ForemanConfig,
  session: Session,
  reviews: ReviewItem[],
  queueItem?: ReviewInput["queueItem"],
): Promise<boolean> {
  if (!foremanTriageAuthorized(session)) return false;
  const pending = classifyPending(session, reviews);

  // Idempotency: don't re-handle a prompt whose marker we've already stamped.
  const existing = await client.note(session.id).catch(() => null);
  if (existing?.handledMarker === pending.marker) return false;

  // Debounce: the check above skips an UNCHANGED episode for free, but a *changed*
  // marker (a new review, or a terminal whose `lastActivity` moved) would otherwise
  // spawn a full review immediately. Hold each session to at most one evaluation per
  // window so a flapping marker can't burn a model call on every loop; a session seen
  // for the first time is due at once, so genuinely new work is never delayed.
  if (!evaluations.claim(session.id)) return false;

  // ONE read of the child's screen, shared by the reviewer's prompt and by the check on
  // what it answers. Captured here rather than inside the review so those two cannot
  // disagree: the model must be judged against the same rows it was shown, or a menu that
  // repainted between two captures would have us validating an answer to a question the
  // model never saw. It also has to precede `decide`, because the CHEAP tier can answer an
  // access prompt too, and a menu it answered in prose must be caught by the same gate.
  // ONE read of the operator's FOREMAN.md per evaluation, threaded exactly like `pane`
  // above and for a related reason. Whichever tiers run must be reading the SAME
  // instructions - in `shadow` both run concurrently and their verdicts are compared, so
  // two independent reads could have them diverge over an edit that landed between them
  // and log it as a tier disagreement. It also spares a repeated `git rev-parse
  // --show-toplevel` subprocess: the route resolves the repo root per call and caches
  // nothing, so the `on` path used to pay for it twice whenever an ask routed up.
  //
  // Null on failure, like every other read of this file - see `ForemanClient.prefs`.
  const [pane, instructions] = await Promise.all([
    paneFor(client, session, pending),
    readInstructions(client),
  ]);
  const ctx: ReviewContext = {
    sessionId: session.id,
    promptMarker: pending.marker,
    inputReviewId: pending.inputReviewId,
    canSend: pending.canSend,
    // What "answering" means on this surface: a menu is selected, not typed at. Parsed
    // with this session's OWN grammar - the reviewer is shown whatever rows its agent drew,
    // and a harness we cannot read reports no menu rather than another agent's reading of
    // its screen.
    menu: askOnScreen(session, pane),
  };

  // Resolve the verdict through the tier ladder (off / shadow / on). A null here means
  // the outcome was already handled - a transient review failure that will retry, or a
  // give-up note that was already written - so there's nothing left to apply. That still
  // counts as work: a model call ran, so the loop must not hurry back.
  const decision = await decide(client, cfg, session, pending, ctx, {
    pane,
    // The SAME object `ctx.menu` holds when it is a driver's request, so what the reviewer
    // was shown and what its answer is checked against cannot be two different asks. Null
    // for a pane menu, which is rendered from `pane` and has no structured form.
    request: ctx.menu?.source === "driver" ? ctx.menu : null,
    instructions,
    queueItem,
  });
  if (!decision) return true;
  const { verdict, tier, shadow, reason: triageReason } = decision;

  let plan = planFromVerdict(
    verdict,
    ctx,
    foremanMayActLive(cfg, session.cwd, session.repoRoot),
    cfg.autoApproveAccess,
  );

  // The review may have run a fresh model call for up to two minutes, so
  // both the session snapshot and the config are stale by the time we're ready to act.
  // Before acting on it, re-confirm against a fresh session list that this session still
  // needs *this* exact prompt; if the human already handled it (answered, left
  // needs-you, or a newer prompt arrived), record the decision but leave no mark on the
  // session. Then, for a send, re-plan from a fresh config so every "toggle stops acting"
  // switch - disable, leaving live mode, dropping the repo from the allowlist, or turning
  // off access auto-approval - is honoured even for an in-flight review. Re-planning
  // (not just re-checking mayActLive) makes autoApproveAccess=false downgrade a live
  // access approval to an escalation mid-review. This applies identically whether the
  // verdict came from Tier 1 or the full Tier 2 review.
  //
  // The guard covers an ESCALATION and a DRAFT as well as a send, which is the half it used
  // to be missing: its doc said "reads are cheap, so we only guard the send path", quietly
  // assuming a note costs nothing to write. See `planLeavesAMark` for why it does.
  if (planLeavesAMark(plan)) {
    if (!(await pendingStillLive(client, session.id, pending))) {
      await client
        .putNote(session.id, { purpose: verdict.purpose, disposition: "skipped" })
        .catch(() => {});
      // Record it anyway, even though nothing was sent. This return is the one exit
      // from `processSession` that reaches a decision and writes no episode, and the
      // pane captured above is the ONLY copy of a terminal ask - so leaving without it
      // is exactly the loss the table was built to prevent, on a path where the note
      // says "left for you" and the drawer would then have no matching entry to open.
      //
      // `send: null` because nothing reached the child, which leaves `sentText` and
      // `sentBy` null through `episodeFromPlan`: a stale decision is one that delivered
      // nothing, and attributing one to it would be a lie in the record. The reviewer's
      // judgment is not lost - `episodeFromPlan` keeps the brief and the recommendation,
      // so a stale escalation is still readable in the drawer. It is only unpinned.
      await client
        .recordEpisode(
          session.id,
          episodeFromPlan({
            pending,
            ctx,
            pane,
            verdict,
            tier,
            // Kept on the stale path too: the comparison was MADE - both calls ran and
            // both answered - and what went stale is the session, not the measurement.
            // Dropping it here would silently thin the shadow sample by exactly the
            // decisions that took longest, which are the ones worth measuring.
            shadow,
            triageReason,
            // The one field this path exists to write, and the reason it was worth a
            // column. Everything else here says `skipped`, and `skipped` is the wrong
            // word for what happened: Foreman REACHED a verdict - it is right there in
            // the recommendation this same call preserves - and the session moved on
            // before it could be delivered. On a real 833-episode ledger that was 235 of
            // 318 skips, all of them rendered under a tile captioned "the asks Foreman
            // could not read", which describes none of them. The disposition stays
            // `skipped` because the NOTE's vocabulary is about who still owes an answer
            // and nobody does; this is what lets the RECORD say something truer than the
            // note without the two contradicting each other. See `episodeOutcome`.
            skipReason: "stale",
            plan: {
              note: {
                ...plan.note,
                disposition: "skipped",
                lastAction: "left for you (the session moved on during review)",
              },
              send: null,
            },
          }),
        )
        .catch(() => {});
      log(`${session.name}: dropped a stale ${plan.send ? "send" : plan.note.disposition} (session changed during review)`);
      return true;
    }
  }
  if (plan.send) {
    const freshCfg = await client.getConfig().catch(() => null);
    plan = planFromVerdict(
      verdict,
      ctx,
      !!freshCfg && foremanMayActLive(freshCfg, session.cwd, session.repoRoot),
      (freshCfg ?? cfg).autoApproveAccess,
    );
    if (!plan.send) {
      log(`${session.name}: config changed during review; drafting instead of sending`);
    }
  }

  await applyVerdict(client, ctx, plan);

  // Record what this decision WAS, now that we know how it ended.
  //
  // After `applyVerdict`, not before, for two reasons that point the same way. A send
  // that fails throws out of it, so nothing is recorded for a reply that never landed
  // - matching the note, which is also left unstamped there. And `plan.send` is only
  // truthful about what reached the child once it has been executed.
  //
  // This is the only place the pane is durable. It was captured at the top of this
  // function for the reviewer, and for a terminal ask it is the ONLY copy of the
  // question in existence - a blocked tool call is not yet a transcript turn (see
  // `prompt.ts`), so a tick that ends without writing it here loses that question for
  // good. Everything else here could be reconstructed later; that cannot.
  await client.recordEpisode(
    session.id,
    episodeFromPlan({ pending, ctx, pane, verdict, tier, shadow, triageReason, plan }),
  );

  log(
    `${session.name}: [tier ${tier}] ${verdict.action}/${verdict.classification} -> ${plan.note.disposition}` +
      (plan.send ? " (sent)" : ""),
  );
  return true;
}

/**
 * The verdict for one session + which tier produced it, or null when the outcome was already
 * fully handled (a transient failure that will retry, or a give-up note that was written).
 *
 * `shadow` is present on exactly one posture, and its absence elsewhere is meaningful
 * rather than incidental: `off` never asks the cheap tier, and under `on` the cheap tier
 * IS the decision, so in neither case is there a second opinion to compare against. The
 * episode row records that as null - "not measured" - rather than as agreement.
 */
type Decision = {
  verdict: Verdict;
  tier: 0 | 1 | 2;
  shadow?: { cheapAction: CheapAction; divergence: Divergence };
  /**
   * Why the ladder landed on this verdict - `TriageOutcome.reason`, carried out to the
   * episode row instead of being logged and dropped.
   *
   * Present wherever the cheap tier was consulted at all, which is `shadow` and `on`. Under
   * `off` the full review is the first and only reader, so there is no ladder decision to
   * report and this is absent - the same "not measured, not a value" distinction the shadow
   * pair makes, and for the same reason: a reason invented for a posture that never asked
   * would be the record answering a question nobody put.
   *
   * On a route-up it is the reason the CHEAP tier declined, not a claim about the full
   * review that followed, and that is exactly what makes it worth keeping: "escalated"
   * beside `low-confidence` and "escalated" beside `human-only-risky` are two different
   * stories about the same word, and the ledger has only ever been able to tell the word.
   */
  reason?: string;
} | null;

/**
 * Resolve a verdict for one session through the tier ladder, honouring the `triage` config.
 *
 * The posture is resolved by `triagePosture`, never by falling through: `on` is the only
 * posture where Tier 1's verdicts are APPLIED rather than merely logged, so it must be
 * reachable only by an exact match, and a missing or unrecognised value must land on a safe
 * posture. Switching exhaustively over the three known postures keeps it that way - it also
 * means adding a fourth is a compile error here rather than a silent new path into `on`.
 */
async function decide(
  client: ForemanClient,
  cfg: ForemanConfig,
  session: Session,
  pending: Pending,
  ctx: ReviewContext,
  /** What the caller captured once for this evaluation - see `processSession`. */
  captured: CapturedInputs,
): Promise<Decision> {
  switch (triagePosture(cfg.triage)) {
    case "off":
      return fullReviewOnly(client, cfg, session, pending, ctx, captured);
    case "shadow":
      return shadowBoth(client, cfg, session, pending, ctx, captured);
    case "on":
      return cheapTierDecides(client, cfg, session, pending, ctx, captured);
  }
}

/** `off`: the pre-triage behaviour - every new marker gets a full review. */
async function fullReviewOnly(
  client: ForemanClient,
  cfg: ForemanConfig,
  session: Session,
  pending: Pending,
  ctx: ReviewContext,
  /** What the caller captured once for this evaluation - see `processSession`. */
  captured: CapturedInputs,
): Promise<Decision> {
  const r = await fullReview(client, cfg, session, pending, ctx, captured);
  return r && { verdict: r.verdict, tier: 2 };
}

/**
 * `shadow`: run the cheap tier AND the full review, act on the full review, and RECORD the
 * divergence. Concurrent, so the cheap call adds no serial latency to the queue.
 *
 * The measurement used to end at `log()`. That made the posture the panel describes as
 * "run the cheap tier alongside, measure it" a feature nobody could read: it spent a
 * second model call per decision to produce a comparison, wrote it to stdout, and dropped
 * it on the next line. It is now returned with the verdict and lands on the episode row,
 * which is what makes "is the cheap tier safe to turn on?" answerable from the app rather
 * than by grepping a worker's output. The `log()` stays - stdout is still useful while
 * watching one session - but it is no longer the only sink. The recorded cheap outcome
 * models what `on` would actually do after its delivery gate: an answer the cheap tier
 * cannot deliver to a menu is a route-up, not an answer.
 */
async function shadowBoth(
  client: ForemanClient,
  cfg: ForemanConfig,
  session: Session,
  pending: Pending,
  ctx: ReviewContext,
  /** What the caller captured once for this evaluation - see `processSession`. */
  captured: CapturedInputs,
): Promise<Decision> {
  const [cheap, r] = await Promise.all([
    // The same `prefs` object to both, which is the point of reading it once: these two
    // verdicts are COMPARED below, so a tier reading different instructions than its
    // counterpart would surface as a divergence in the log rather than as what it is.
    triageSession(triageDeps(client, cfg, session), pending, session, cfg, captured),
    fullReview(client, cfg, session, pending, ctx, captured),
  ]);
  if (!r) return null; // full review failed + handled; don't act on the cheap tier
  const cheapUnderOn =
    cheap.kind === "dispose" && menuBlocksAnswer(cheap.verdict, ctx)
      ? ({ kind: "route-up", reason: "menu-needs-a-row" } as const)
      : cheap;
  const divergence = classifyDivergence(cheapUnderOn, r.verdict);
  log(
    `${session.name}: shadow ${divergence} ` +
      `(cheap=${describeCheap(cheap)} opus=${r.verdict.action}/${r.verdict.classification})`,
  );
  return {
    verdict: r.verdict,
    // Still 2: the full review is what acted. See `episodeFromPlan`.
    tier: 2,
    shadow: { cheapAction: cheapActionOf(cheapUnderOn), divergence },
    // The CHEAP tier's reason, on a row whose verdict came from the full review, and that
    // is the honest pairing under this posture: the divergence column already says the two
    // disagreed, and this is the only field that says what the cheap tier thought it was
    // looking at when it did. `cheapUnderOn` rather than `cheap`, so a delivery-blocked
    // answer reports `menu-needs-a-row` here exactly as it is scored above.
    reason: cheapUnderOn.reason,
  };
}

/** `on`: the cheap tier decides; the full review fires only on route-up. */
async function cheapTierDecides(
  client: ForemanClient,
  cfg: ForemanConfig,
  session: Session,
  pending: Pending,
  ctx: ReviewContext,
  /** What the caller captured once for this evaluation - see `processSession`. */
  captured: CapturedInputs,
): Promise<Decision> {
  const cheap = await triageSession(triageDeps(client, cfg, session), pending, session, cfg, captured);
  if (cheap.kind === "dispose" && !menuBlocksAnswer(cheap.verdict, ctx)) {
    log(`${session.name}: tier ${cheap.tier} disposed -> ${cheap.verdict.action} (${cheap.reason})`);
    return { verdict: cheap.verdict, tier: cheap.tier, reason: cheap.reason };
  }
  // A dispose this tier can't DELIVER is not a decision, it's a route-up. The router names no
  // row (its schema has no field for one), so on a menu every answer it reaches lands here -
  // and a menu is what a permission prompt is. Handing it to the full reviewer, which can name
  // a row, keeps the ask automated; treating it as final would escalate every routine approval
  // to a human when the tier is `on`. If the full review can't name a row either, `planFromVerdict`
  // escalates it there - the fallback stays, it just stops being the first stop.
  const why = cheap.kind === "route-up" ? cheap.reason : "menu-needs-a-row";
  log(`${session.name}: routed up to full review (${why})`);
  const r = await fullReviewOnly(client, cfg, session, pending, ctx, captured);
  // The route-up reason survives the escalation to the full review, and it is the half of
  // the story the tier column cannot tell. A row reading `tier: review` under the `on`
  // posture means the cheap tier declined and handed over - `why` is the only record of
  // WHAT it declined on, and the difference between `low-confidence` (the router was
  // unsure) and `no-transcript-context` (there was nothing for the safety backstop to
  // read) is the difference between tuning a threshold and fixing a transcript.
  return r && { ...r, reason: why };
}

/**
 * The full Tier 2 review: a fresh tool-less model call on the wide window (60 turns: a
 * `TRANSCRIPT_HEAD_TURNS` head the route always adds, plus the default 48-turn tail
 * `client.transcript` asks for) with the whole POLICY. Returns the verdict, or null when a transient failure was handled -
 * either a retry (nothing written, left queued) or, after repeated strikes, a
 * marker-stamped give-up skip so a persistently-broken reviewer stops re-spawning.
 */
async function fullReview(
  client: ForemanClient,
  cfg: ForemanConfig,
  session: Session,
  pending: Pending,
  ctx: ReviewContext,
  /** What the caller captured once for this evaluation - see `processSession`. */
  captured: CapturedInputs,
): Promise<{ verdict: Verdict } | null> {
  const window = await client
    .transcript(session.id)
    .catch(() => ({ messages: [], truncated: false }));
  const input: ReviewInput = {
    session: {
      // Which harness this is, so the prompt describes ITS screen - see `ReviewInput.session.agent`.
      agent: session.agent,
      // ...and how an answer reaches it, which decides whether there IS a screen to describe.
      runtime: session.runtime,
      name: session.name,
      cwd: session.cwd,
      gitBranch: session.gitBranch,
      state: session.state,
      activity: session.activity,
      // Read, never re-derived: the daemon refreshes this on every prompt, while a review
      // only happens when the session is STUCK.
      goal: session.goal?.text ?? null,
    },
    surface: pending.surface,
    question: pending.question,
    transcript: window.messages,
    truncated: window.truncated,
    // The screen the reviewer reads the actual ask from, the item Foreman itself
    // commissioned, and how this operator wants such calls made - all captured once by
    // `processSession` so every tier judges from the same evidence. Spread rather than
    // listed, so a new `CapturedInputs` field reaches the reviewer without a fourth
    // place to remember.
    ...captured,
  };

  const result = await observeModel("review", cfg, session,
    async () => reviewSession(input, ...roleModelOptions(cfg, "review", session)));
  if (result.kind === "failed") {
    // A transient reviewer failure (spawn/timeout/parse-miss) must NOT stamp the
    // marker, or the idempotency check would abandon this prompt forever after a
    // single blip. Leave it queued to retry; only after several consecutive failures
    // do we give up with a marker-stamped skip so a persistently-broken reviewer stops
    // starting another model call every loop.
    const outcome = reviewFailures.onFailure(ctx, result.reason);
    if (outcome.retry) {
      log(`${session.name}: review failed, will retry (${result.reason})`);
      return null;
    }
    await client.putNote(session.id, outcome.note).catch(() => {});
    log(`${session.name}: review failed repeatedly; giving up (skipped)`);
    return null;
  }
  reviewFailures.onSuccess(session.id);
  return { verdict: result.verdict };
}

/**
 * Foreman's standing instructions, or "" when they cannot be read.
 *
 * ONE fetch per evaluation, handed to whichever tiers run - the same rule `pane` follows, and
 * for a sharper reason here: in `shadow` mode both tiers run concurrently and their verdicts
 * are COMPARED, so two reads straddling an edit would be logged as a tier divergence when it
 * was really an input one.
 *
 * Empty on failure, and that is not a silent degrade: a daemon that cannot answer is
 * indistinguishable from an operator who cleared the box, and both mean "judge by your own
 * policy". It is logged on the transition into and out of failure rather than every tick,
 * because the loop revisits a session every BETWEEN_MS and a line per pass buries the one
 * that mattered.
 */
let instructionsUnreadable = false;
async function readInstructions(client: ForemanClient): Promise<string> {
  try {
    const text = await workerHealth.observe({ operation: "instructions" }, () => client.instructions());
    if (instructionsUnreadable) {
      instructionsUnreadable = false;
      log("Foreman instructions readable again");
    }
    return text;
  } catch (err) {
    if (!instructionsUnreadable) {
      instructionsUnreadable = true;
      log(`could NOT read Foreman's instructions (${String(err)}) - judging on policy alone`);
    }
    return "";
  }
}

/**
 * The provider each of Foreman's four roles spawns through, refreshed once per outer pass.
 *
 * One entry per ROLE, not one value for the pass. This was a single provider id, on the
 * rationale that every triage in a pass runs on the same one - true then, and beside the
 * point now: a role carries its own provider, so Review and Triage in the SAME pass can
 * legitimately differ. What survives of that rationale is why this is module state at all -
 * a provider is not a property of any one session, and threading it down five frames to
 * reach `triageDeps` would put a preference in five signatures.
 *
 * Refreshed per pass so a Settings change lands within a tick without a worker restart, and
 * seeded with the default so the very first pass has an answer even if the daemon is slow.
 */
let roleRunnerIds: Record<ForemanModelRole, LlmRunnerId> = Object.fromEntries(
  FOREMAN_MODEL_ROLES.map((role) => [role, DEFAULT_LLM_RUNNER_ID]),
) as Record<ForemanModelRole, LlmRunnerId>;

function roleEffort(
  cfg: ForemanConfig,
  role: ForemanModelRole,
  runner: LlmRunnerId,
  model: string,
): ThinkingLevel | undefined {
  return resolveLlmEffort(runner, model, cfg.efforts?.[role]).level ?? undefined;
}

/** How a role's call runs, and the session its spend is recorded against. */
function roleModelOptions(
  cfg: ForemanConfig, role: ForemanModelRole, session: Session,
): [string, LlmRunnerId, ThinkingLevel | undefined, LlmSpendContext] {
  const runner = roleRunnerIds[role];
  const model = resolveForemanModel(role, cfg, process.env, runner, providerModelIds).id;
  return [model, runner, roleEffort(cfg, role, runner, model), sessionSpendContext(session)];
}

/**
 * The Claude wire transport this worker process applies to all four Foreman call sites.
 *
 * Seeded from the worker's environment for rolling compatibility with a daemon that has
 * no `/api/llm/status` route yet. A successful status read replaces it with the daemon's
 * resolved config/env/default answer, keeping that daemon authoritative thereafter.
 */
let claudeTransport: ClaudeTransport = foremanClaudeTransportFallback();

/**
 * The Codex wire transport this worker applies wherever the cheap tier runs on Codex.
 *
 * Kept beside `claudeTransport` and refreshed from the same status read, because the two
 * answer one question - how this process talks to whichever provider it was told to use -
 * and splitting their refresh is how one of them goes stale unnoticed.
 */
let codexTransport: CodexTransport = foremanCodexTransportFallback();

/** The Gemini transport, refreshed from the same status read as the two above. */
let geminiTransport: GeminiTransport = foremanGeminiTransportFallback();

/**
 * The providers the daemon last said may run new work, so a role saved on a provider whose
 * preview flag is now off inherits instead of spawning it. Seeded with every flag OFF: until
 * the daemon has answered, a preview provider is not assumed to be on.
 */
let availableRunners: LlmRunnerId[] = visibleLlmRunners(false);
let providerModelIds: ProviderModelCatalogIds | undefined;

/**
 * Adapt the daemon client to the cheap tier's read-only dependency surface.
 *
 * `runModel` returns the model's TEXT with the provider envelope already off, which is what
 * `LlmRunner.run` guarantees and what `parseModelJson` on the other side tolerates either
 * way. It used to hand over `claude -p`'s raw `{result: …}` JSON.
 */
function triageDeps(client: ForemanClient, cfg: ForemanConfig, session: Session): TriageDeps {
  const runner = roleRunnerIds.triage;
  const context = { operation: "triage" as const, runner,
    model: resolveForemanModel("triage", cfg, process.env, runner, providerModelIds).id, session };
  return {
    onModelResult: (error) => {
      if (error) workerHealth.failure(context, error);
      else workerHealth.success(context);
    },
    transcript: (id, turns) => client.transcript(id, turns),
    runner,
    providerModels: providerModelIds,
    runModel: async (prompt, model, schema) =>
      llmRunner(runner).run(prompt, {
        model,
        effort: roleEffort(cfg, "triage", runner, model),
        timeoutMs: TRIAGE_TIMEOUT_MS,
        role: "foreman:triage",
        spendContext: sessionSpendContext(session),
        schema,
      }),
  };
}

/**
 * The child's screen for a review, or null when the surface can't have one.
 *
 * Scoped to the `terminal` surface because an `input-review` already carries its full body as
 * `Pending.question` - there is nothing on the screen the reviewer doesn't have, so capturing
 * it would spend a subprocess to learn nothing. A terminal session with no pane simply reads
 * back null (`capturePaneText` has no handle to use), so `terminal-no-pane` needs no case of
 * its own here.
 *
 * Called ONCE per session, by `processSession`, and the result is threaded down to whichever
 * tier ends up reviewing. It used to be captured inside the review, concurrently with the
 * transcript; that concurrency is gone on purpose, because the screen now decides how an
 * answer is DELIVERED (a menu is selected, not typed at) and not merely what the model reads.
 * Two captures would be two different screens, and the reviewer would be judged against rows
 * it was never shown.
 */
function paneFor(
  client: ForemanClient,
  session: Session,
  pending: Pending,
): Promise<string | null> {
  return pending.surface === "terminal" ? client.pane(session.id) : Promise.resolve(null);
}

/**
 * One-line description of a cheap-tier outcome, for the shadow-divergence log. The reason
 * is the point: shadow mode exists to measure the cheap tier before `on` is flipped, and
 * without it every route-up reads alike - a router that never spawns (`tier1-failed`) is
 * indistinguishable from one deferring on genuine judgment (`needs-judgment`).
 */
function describeCheap(cheap: TriageOutcome): string {
  return cheap.kind === "route-up"
    ? `route-up(${cheap.reason})`
    : `tier${cheap.tier}:${cheap.verdict.action}(${cheap.reason})`;
}

/**
 * Re-confirm, immediately before acting, that the session still needs this exact prompt.
 *
 * A fresh session list + reviews snapshot guards the decision against a queue that moved
 * while the (slow) review ran. Returns false if the session left needs-you, a newer prompt
 * arrived, the marker is already handled, or the re-check itself failed.
 *
 * Named for what it establishes rather than for one caller ("sendStillValid"), because it
 * now gates every outcome that leaves a mark: a send that would type into a child, and an
 * escalation or draft that would pin a decision on a human. Those are the same question -
 * is this episode still the live one? - and the answer must not depend on which of them is
 * about to happen.
 */
async function pendingStillLive(
  client: ForemanClient,
  sessionId: string,
  pending: Pending,
): Promise<boolean> {
  try {
    const [sessions, reviews] = await Promise.all([client.sessions(), client.reviews()]);
    const fresh = sessions.find((s) => s.id === sessionId);
    if (!fresh || reportBucket(fresh, sessions) !== "needs-you") return false;
    // The triage twin of `queueSendStillValid`'s invite re-check, and it belongs on the
    // same reasoning: the selection gate ran minutes ago, a review is slow, and Withdraw
    // is one click whose entire meaning is "stop acting in here". Re-asked on the fresh
    // snapshot so the click lands on the act already in flight, not merely the next one.
    if (fresh.foremanInvite === null) return false;
    if (classifyPending(fresh, reviews).marker !== pending.marker) return false;
    const note = await client.note(sessionId).catch(() => null);
    if (note?.handledMarker === pending.marker) return false;
    return true;
  } catch {
    return false;
  }
}

function log(msg: string): void {
  console.log(`[foreman] ${msg}`);
}

// Importing the orchestration must not acquire a lease or start the polling loop.
// Direct source and bundled launches still enter main through the same path.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[foreman] fatal:", err);
    process.exit(1);
  });
}

// Request the existing shutdown lifecycle before the Electron shell exits.
process.parentPort?.on("message", ({data}) => {
  if (data?.type === "mission:shutdown") process.emit("SIGTERM");
});
