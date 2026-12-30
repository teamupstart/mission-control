import type { Session, SessionGoal, SessionQueue, TrackedGap } from "@shared/types.ts";
import { isPaused } from "@shared/pause.ts";
import { resolvedSessionIntent } from "@shared/goal.ts";
import type { ReportBucket } from "@shared/session.ts";
import { autoWrapupPayload, isWrapupPayload, wrapupTriggerOn } from "@shared/queue.ts";
import type { WrapupMode, WrapupTrigger } from "@shared/queue.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import { VERIFY_FAILURE_CAP, hasPane } from "./queue-machine.ts";
import { hasBlocker, isAwaiting, settledIdle } from "@shared/session.ts";
import { heldBySnoozedPlan } from "@shared/async-input.ts";
import type { QueueVerdict } from "./queue-machine.ts";
import { automaticWrapupBlock } from "./wrapup-eligibility.ts";
import type { AutomaticWrapupBlock } from "./wrapup-eligibility.ts";

// The `prompted` wrap-up trigger's decision core: the human typed straight into the
// pane, the agent worked, and it has parked - is this session finished, and should
// Foreman ship it?
//
// Zero I/O and `now` always injected, exactly like queue-machine.ts, so the whole
// policy is unit-testable as a table and the worker holds none of it.
//
// WHY THIS IS A SEPARATE MODULE, AND A TWO-STEP ONE
//
// The drain trigger can decide in a single pure pass because every item it fires on
// was ALREADY judged: an item only reaches `verified` through the verifier. This
// trigger has no item and therefore no verdict, so "the session is idle" is all it
// starts with - and idle is not finished. An agent that stopped to think, that
// answered a question without touching code, or that gave up halfway all look
// identical to a settled `Stop` hook.
//
// So the decision splits around the one thing that can tell those apart, a `claude -p`
// over the diff:
//
//   1. `decidePromptedWrapup` - cheap, pure, and STRICT. Is this session even a
//      candidate worth spending a model call on? Everything that can be known without
//      one is decided here.
//   2. the worker gathers evidence and runs the SAME verifier the queue uses.
//   3. `planPromptedWrapup` - pure again. Given the verdict, ask or type or hold.
//
// This mirrors `decideQueueTick` -> `runVerify` -> `planFromVerify`, deliberately: the
// queue already established that shape, and a second shape for the same question would
// be a second place for the gates to drift.

/** The knobs this trigger reads. A projection of ForemanConfig, like QueueConfig. */
export interface PromptedConfig {
  /** Which moments are armed. This trigger does nothing unless `prompted` is among them. */
  triggers: readonly WrapupTrigger[];
  /** What to send when it fires. */
  wrapup: WrapupMode;
  /** How long a session must sit idle before its work counts as settled. */
  settleMs: number;
  /** Whether scout tasks stop before every automatic wrap-up action. */
  skipScoutWrapup: boolean;
  /** Whether review-only artifacts stop before every automatic wrap-up action. */
  skipReviewArtifactWrapup: boolean;
}

/**
 * The prompted trigger's eligibility question, asked once by `decidePromptedWrapup` before any
 * evidence exists and again by the worker once it has read the completed diff.
 *
 * One builder for both asks, so the second check can only ever ADD the diff: the task kind,
 * Workflow, objective and safeguard switches it answers to are the first check's, and the two
 * cannot disagree about a completion for any reason but what the session actually changed.
 */
export function promptedWrapupBlock(
  session: Pick<Session, "task">,
  objective: string | null,
  cfg: Pick<PromptedConfig, "skipScoutWrapup" | "skipReviewArtifactWrapup">,
  automaticBinding: boolean,
  changedPaths: readonly string[] | null = null,
): AutomaticWrapupBlock | null {
  return automaticWrapupBlock({
    taskKind: session.task?.kind ?? null,
    workflowId: session.task?.workflowId ?? null,
    automaticBinding,
    objective,
    changedPaths,
    skipScoutWrapup: cfg.skipScoutWrapup,
    skipReviewArtifactWrapup: cfg.skipReviewArtifactWrapup,
  });
}

export interface PromptedInput {
  session: Session;
  /** The session's bucket, computed cross-session (a parked gate needs the other sessions). */
  bucket: ReportBucket;
  /**
   * The FULL queue for this session's checkout, or null when it has none. The full
   * one, not the card summary: this needs the consumed generation, which the summary omits.
   */
  queue: SessionQueue | null;
  /** Full reconciled intent. The card summary deliberately omits its completion contract. */
  intent: SessionGoal | null;
  cfg: PromptedConfig;
  now: number;
  /**
   * Whether an active Foreman Complete binding stands in for the task's explicit Workflow
   * (`AutomaticWrapupInput.automaticBinding`). The worker resolves it once per decision and
   * hands the same value to the with-diff ask, so the two asks cannot disagree about it.
   */
  automaticBinding: boolean;
  /**
   * Whether a completed workflow run has already published an associated pull request for this
   * session's task, so post-PR commits or repairs must not re-run verification or start another
   * automatic workflow run.
   */
  completedWorkflowPr?: boolean;
  /** Whether a V2 workflow owns this session, whose session submits its own work (`workflowSubmitsFor`). */
  workflowSubmits?: boolean;
}

/** Step 1's answer: spend a model call on this session, or say why not. */
export type PromptedCandidate =
  /**
   * Not a candidate. `why` is for the log - every skip is explicable. `operatorHold` marks the
   * one skip that never heals on its own: the generation stays armed until the operator sends
   * a release, so the worker records it once rather than leaving the session silent (#1807).
   */
  | { kind: "skip"; why: string; operatorHold?: true }
  /** A finished non-shipping generation to consume without verification or a wrap-up action. */
  | {
      kind: "retire";
      episodeKey: string;
      logicalKey: string;
      generation: number;
      objective: string;
      objectiveVersion: number;
      promptRevision: number;
      why: string;
    }
  /**
   * Worth verifying. Carries both the verifier's intent guard and the completed
   * generation, so neither can come from a different read of a session that moved.
   */
  | {
      kind: "check";
      /** Independent intent staleness guard. */
      episodeKey: string;
      /** Durable completed lifecycle identity consumed by every outcome. */
      logicalKey: string;
      generation: number;
      /** Durable completion contract. */
      objective: string;
      /** Latest steering instruction, never a replacement completion target. */
      focus: string | null;
      objectiveVersion: number;
      promptRevision: number;
    };

export function promptedIntentKey(intent: SessionGoal): string {
  return resolvedSessionIntent(intent)?.episodeKey ??
    `intent:${intent.objectiveVersion}:${intent.promptRevision}`;
}

/** Durable verifier history that is safe to carry into a later completed generation. */
export function promptedVerificationHistory(
  queue: SessionQueue | null,
  candidate: Extract<PromptedCandidate, { kind: "check" }>,
): { round: number; priorGaps: TrackedGap[] } {
  const decision = queue?.promptedDecision;
  if (
    decision?.outcome !== "held"
    || decision.episodeKey !== candidate.episodeKey
    || decision.generation >= candidate.generation
    || !Number.isSafeInteger(decision.heldRound)
    || (decision.heldRound ?? 0) < 1
  ) {
    return { round: 0, priorGaps: [] };
  }

  const round = decision.heldRound!;
  const priorGaps = decision.gaps.flatMap((gap): TrackedGap[] => {
    if (
      !gap.kind
      || !gap.severity
      || !Number.isSafeInteger(gap.strikes)
      || (gap.strikes ?? -1) < 0
    ) return [];
    return [{
      id: gap.id,
      severity: gap.severity,
      kind: gap.kind,
      path: gap.path,
      detail: gap.detail,
      // Only the verifier-history rendering consumes this projection. The fix and
      // first-seen fields are queue-item delivery facts and are not persisted here.
      fix: gap.detail,
      strikes: gap.strikes!,
      firstSeenRound: Math.max(0, round - 1),
    }];
  });
  return { round, priorGaps };
}

/**
 * Is this session a candidate for a prompted wrap-up? Every branch is an early
 * return and the order is the policy.
 *
 * Strictness here is not politeness about tokens, though it is that too. Each gate
 * below is a case where firing would be WRONG, and the model call cannot save us from
 * any of them - it judges whether the work is done, not whether it was Foreman's to
 * finish.
 */
export function decidePromptedWrapup(input: PromptedInput): PromptedCandidate {
  const { session, bucket, queue, intent, cfg, now } = input;

  // 1. The trigger is off. First because it is the cheapest and because an unarmed
  //    trigger must reach no other branch - including the ones that WRITE.
  if (!wrapupTriggerOn(cfg.triggers, "prompted")) {
    return { kind: "skip", why: "the prompted trigger is off" };
  }

  // 2. Only a harness Foreman can actually drive, and only a live session. No
  //    `workQueue` capability means no hooks, no goal capture and no queue - there is
  //    nothing here to judge finished; an exited session has nothing left to type into.
  if (!capabilitiesFor(session.agent).workQueue) {
    return { kind: "skip", why: `${AGENT_IDENTITY[session.agent].label} sessions can't hold a queue` };
  }
  if (session.state === "exited") return { kind: "skip", why: "the session exited" };

  // 3. THE OVERLAP RULE: a checkout with a work queue belongs to the drain trigger,
  //    full stop. Both triggers can be armed at once, and on a queued session they
  //    would otherwise both fire - two wrap-ups racing to push one branch, which is
  //    the exact harm `auto-wrapup`'s mark-before-type ordering exists to prevent,
  //    arriving by a door that ordering cannot close (the two guards are different
  //    fields, so neither retires the other).
  //
  //    Gated on ITEMS, not on the row's existence: `ensureQueue` writes a row for any
  //    session the moment anything touches its wrap-up state - including this trigger
  //    itself - so "has a row" would be true for every session this ever fired on and
  //    would disarm it permanently after one use.
  if (queue && queue.items.length > 0) {
    return { kind: "skip", why: "this checkout has a work queue - the drain trigger owns it" };
  }

  // 3b. A V2 workflow's session submits its own work, so there is nothing for Foreman to judge or
  //     ship. A skip, so the generation is still there once the workflow has finished.
  if (input.workflowSubmits) return { kind: "skip", why: "its V2 workflow has the work reviewed" };

  // 4. Something needs a human. `needs-you` means an unanswered question, and an agent
  //    waiting on an answer is stopped, not finished. Triage owns this session until it doesn't.
  if (bucket === "needs-you") return { kind: "skip", why: "the session needs a human" };
  // A plan form the operator snoozed: the daemon refuses its completion anyway (the completion
  // hold), and nothing is typed into an agent stopped on an unapproved plan.
  if (heldBySnoozedPlan(session)) return { kind: "skip", why: "the session is holding on a plan you snoozed" };
  if (session.state === "awaiting_input") {
    return { kind: "skip", why: "the session is waiting on input" };
  }
  // 4b. The session reported a durable blocker: it is waiting on someone else, not finished.
  //     A skip consumes nothing, so the generation is still there to complete once cleared.
  if (hasBlocker(session)) return { kind: "skip", why: "the session is blocked" };
  // 4c. The session declared a wait on a background process (CI, a build, a monitor) and is
  //     inside its deadline: it is idle on purpose and will resume on its own. Also a skip, so
  //     the generation survives the wait. Past the deadline it is judged like any other.
  if (isAwaiting(session, now)) return { kind: "skip", why: "the session is awaiting a background process" };
  if (isPaused(session)) return { kind: "skip", why: "the session is paused" };

  // 5. No hooks, ever: no completion signal exists for this session, so its `idle` is
  //    the rebuild default rather than a claim anyone made. `hooksSeen`, NOT
  //    `instrumented` - the same distinction step 3 of `decideQueueTick` documents at
  //    length: `instrumented` is a 30-minute freshness window, and a healthy session
  //    that simply went quiet (which is EXACTLY what a finished one looks like) flips
  //    it false.
  if (!session.hooksSeen) return { kind: "skip", why: "the session is not hook-instrumented" };

  // 6. ...but freshness is still required before ACTING, and here it is required
  //    outright rather than degraded to an ask. This is where this trigger is stricter
  //    than the drain one, on purpose.
  //
  //    On drain there is a real event - the last item went terminal - so a stale
  //    overlay still leaves something true to tell the human about, and step 5 of
  //    `decideQueueTick` degrades to `ask-wrapup`. Here the "event" IS the freshness:
  //    with no recent signal there is no evidence the agent ever stopped, and the card
  //    would be asking "shall I ship this?" about a session that may have been mid-turn
  //    for an hour. An ask nobody can answer correctly is worse than silence.
  //
  //    A fresh signal is a fresh hook (`instrumented`) OR a fresh transcript read by the
  //    passive poller (`stateConfirmed`). The registry sets `stateConfirmed` only from one
  //    of those two, so a session whose hooks went quiet for the overlay TTL - which is
  //    what a finished session looks like, and what every session looks like right after
  //    a daemon restart - is still judged when its transcript says it stopped. That is
  //    evidence, not an absence of it: the passive state is an observed `idle`, and the
  //    rebuild default it replaces is `working`, never `idle`. `settledIdle` below still
  //    asks for the settle window, and the daemon re-checks `idle` before it reserves a
  //    claim, so a stale read cannot start a run on a session that went back to work.
  if (!session.instrumented && !session.stateConfirmed) {
    return { kind: "skip", why: "no recent signal from this session" };
  }
  if (!settledIdle(session, now, cfg.settleMs)) return { kind: "skip", why: "still working" };

  // 7. Nowhere to type. Unlike the queue - which escalates an undeliverable item so it
  //    doesn't sit forever - there is nothing here to escalate: no item, no promise
  //    made to anyone. Say nothing.
  if (!hasPane(session)) return { kind: "skip", why: "no pane to type into" };

  // 8. No durable objective means there is no completion contract to verify. A newest prompt
  //    still being reconciled is equally ineligible: shipping against the previous objective
  //    would race the very decision that says whether the human replaced it.
  const resolvedIntent = resolvedSessionIntent(intent);
  if (!intent || !resolvedIntent) {
    return { kind: "skip", why: "the latest instruction has unresolved intent" };
  }
  const objective = resolvedIntent.objective;

  // 9. THE LOOP GUARD. The goal is one of our own wrap-up instructions, which means
  //    the last prompt this session took was typed by Foreman, goal capture stored it,
  //    and the run has now finished. Firing again here is the infinite loop - see
  //    `isWrapupPayload`, which exists for this line.
  if (intent.prompt && isWrapupPayload(intent.prompt.trim())) {
    return { kind: "skip", why: "the last prompt was Foreman's own wrap-up" };
  }

  const episodeKey = resolvedIntent.episodeKey;

  // 10. THE DIRECT-SHIPPING LATCH. Foreman already handed this intent episode to the
  //     direct PR instruction, so the question "should Foreman ship this?" has been
  //     asked and answered for it. Nothing below - no verifier, no verdict - can make
  //     asking it a second time correct.
  //
  //     WHY STEP 9 IS NOT ENOUGH, and why this is not the same guard twice. Step 9 asks
  //     whether the Goal text IS Foreman's payload, which only holds where goal capture
  //     stored Foreman's own prompt as the objective. It does not on the SDK sessions
  //     this bug was reported on: the injected payload arrives with origin `foreman` and
  //     is correctly excluded from the human-owned Goal, so the Goal stays the human's
  //     original ask and the text comparison finds nothing. Step 9 stays as the
  //     compatibility backstop for rows written before this latch existed and for any
  //     path that does capture the payload; this is the durable guard.
  //
  //     WHY THE EPISODE AND NOT THE GENERATION. The instruction Foreman typed makes the
  //     agent commit, push, open a PR and follow CI, and then park - which completes a
  //     LATER generation under completely unchanged human intent. Latching on the
  //     generation that authorized the handoff would therefore re-arm on the very turn
  //     the handoff caused, which is this bug. Human intent is the thing that actually
  //     authorizes a shipping handoff, so the episode key is the thing that latches.
  //
  //     RE-ARM IS THE COMPARISON, not a sweep: a later accepted human prompt advances
  //     `promptRevision` and so the episode key, and a context clear rotates the logical
  //     key onto a different queue row. Both leave this false without anything clearing it.
  //
  //     A `skip`, deliberately, and not a `retire`: retiring would consume the later
  //     generation, and the generation is not what is stale here - the episode is. This
  //     costs one structural comparison per tick and no model call, and the moment intent
  //     advances the trigger is armed again.
  if (queue?.promptedDirectHandoff?.episodeKey === episodeKey) {
    return { kind: "skip", why: "Foreman already handed this instruction to direct shipping" };
  }
  if (input.completedWorkflowPr) {
    return { kind: "skip", why: "a completed workflow already published a pull request for this task" };
  }

  const logicalKey = session.agentSessionId ?? session.id;
  const cycle = session.workCycle;
  if (
    !cycle ||
    cycle.logicalKey !== logicalKey ||
    cycle.generation < 1 ||
    cycle.active ||
    cycle.completedAt === null
  ) {
    return { kind: "skip", why: "no completed work cycle is current for this session" };
  }
  if (
    queue?.promptedConsumedGeneration != null &&
    queue.promptedConsumedGeneration > cycle.generation
  ) {
    return { kind: "skip", why: "the prompted completion generation is inconsistent" };
  }
  if (queue?.promptedConsumedGeneration === cycle.generation) {
    return { kind: "skip", why: "already handled this completed work cycle" };
  }
  if (
    queue?.promptedLegacyCutoverGeneration != null &&
    queue.promptedLegacyCutoverGeneration >= cycle.generation
  ) {
    return { kind: "skip", why: "the legacy prompted completion boundary is ambiguous" };
  }

  // A scout or an explicit review-artifact objective is complete when its report or design
  // output is ready, not when it has become a PR. Retire the episode without spending a
  // verifier call: no verdict can make an ineligible completion safe to hand to a Workflow
  // or the direct shipping prompt.
  const block = promptedWrapupBlock(session, objective, cfg, input.automaticBinding);
  if (block?.kind === "operator_hold") return { kind: "skip", why: block.reason, operatorHold: true };
  if (block) {
    return {
      kind: "retire",
      episodeKey,
      logicalKey,
      generation: cycle.generation,
      objective,
      objectiveVersion: resolvedIntent.objectiveVersion,
      promptRevision: resolvedIntent.promptRevision,
      why: block.reason,
    };
  }

  return {
    kind: "check",
    episodeKey,
    logicalKey,
    generation: cycle.generation,
    objective,
    focus: intent.prompt,
    objectiveVersion: resolvedIntent.objectiveVersion,
    promptRevision: resolvedIntent.promptRevision,
  };
}

/** Step 3's answer, once the verifier has judged the work. */
export type PromptedPlan =
  /** Complete, but the human decides: mark the moment so the Ship it? card renders. */
  | { kind: "ask-wrapup"; goal: string }
  /** Complete, automated, and cleared to type. Carries the exact payload. */
  | { kind: "auto-wrapup"; goal: string; payload: string }
  /** Not finished (or we could not tell). Type nothing; consume the generation. */
  | { kind: "hold"; goal: string; why: string };

/**
 * What a verdict means for a prompted session.
 *
 * Note what is NOT here: a fix round. The queue answers an incomplete verdict by
 * typing the gaps back at the agent, because it commissioned that work and owns it.
 * This trigger commissioned nothing - it is a bystander to a conversation between a
 * human and their agent - so this plan only records the hold. The worker may separately
 * deliver that durable decision through managed-ship recovery after rechecking every
 * recovery owner and authority gate; task-less human sessions remain silent.
 *
 * `hold` still consumes the observed work-cycle generation, same as a fire. A later
 * normalized completion advances that generation and creates one new opportunity even
 * when human intent remains unchanged.
 */
export function planPromptedWrapup(
  goal: string,
  verdict: QueueVerdict,
  cfg: PromptedConfig,
  /** Whether Foreman is cleared to type here (live + allowlisted) - the same gate a send passes. */
  mayActLive: boolean,
): PromptedPlan {
  // The verifier's primary axis. `complete: false` is the agent's work being
  // unfinished, which is the human's business and not ours.
  if (!verdict.complete) {
    return { kind: "hold", goal, why: verdict.summary || "the work looks unfinished" };
  }

  // Complete, but with something blocking still open, is a verdict contradicting
  // itself - the same shape `planFromVerify` refuses to act on, and for the same
  // reason. There it retries because an item is waiting on an answer; here nothing is
  // waiting, so it simply declines. Declining is free and shipping on a self-
  // contradictory verdict is not.
  const blocking = verdict.gaps.filter((g) => g.severity === "blocking");
  if (blocking.length > 0) {
    return {
      kind: "hold",
      goal,
      why: `complete, but ${blocking.length} blocking gap(s) remain: ${blocking[0]?.detail ?? ""}`,
    };
  }

  const payload = autoWrapupPayload(cfg.wrapup);

  // Nothing to automate (`ask`), or Foreman may not type here. Same fallback as the
  // drain path and the same argument: the instruction PUSHES, so a dry-run that typed
  // it would be a dry-run that shipped. The Wrapup card IS the proposal - it prefills
  // this exact text and puts it one click away - which is why dry-run degrades to the
  // ask rather than to anything that writes.
  if (!payload || !mayActLive) return { kind: "ask-wrapup", goal };

  return { kind: "auto-wrapup", goal, payload };
}

/**
 * Consecutive FAILED ATTEMPTS per logical session, alongside the generation they belong to, and the
 * cap that ends one. The queue path bounds the same thing with `failVerify` and the
 * item's durable `verifyFailures`; this path has no item to hold a count, so it keeps
 * one here - in memory, exactly like `ReviewFailureTracker`, and for the same reason: a
 * later completed work cycle advances the generation, which is precisely when the strikes
 * should reset.
 *
 * WHAT COUNTS AS AN ATTEMPT is the load-bearing part, and it is deliberately wider than
 * "the verifier failed". A generation stays armed until its compare-and-set consumption, so the
 * two ways a tick can spend real work and leave the generation exactly where it found it
 * are a failed verify AND a failed consume write. Counting only the first bounds only the
 * cheaper loop: a daemon 500ing on the consume endpoint re-runs the whole evidence gather
 * plus a `claude -p` every tick, and a counter that reset on each successful verdict
 * would never see it. "This tick got nowhere" is the honest unit, and both failures are
 * that - which is why the count is cleared only by `onConsumed`, the one event that makes
 * the next tick cheap.
 *
 * Keyed by LOGICAL SESSION with the generation stored beside it rather than by both,
 * so the re-arm falls out of the comparison instead of needing a sweep, and the map holds
 * one entry per session rather than one per generation ever seen.
 */
export class PromptedFailureTracker {
  private bySession = new Map<string, { generation: number; failures: number }>();

  /** Strikes against THIS lifecycle completion; a later generation starts at zero. */
  strikes(logicalKey: string, generation: number): number {
    const seen = this.bySession.get(logicalKey);
    return seen && seen.generation === generation ? seen.failures : 0;
  }

  /** Record one attempt that got nowhere; answer how many in a row that makes. */
  onFailure(logicalKey: string, generation: number): number {
    const failures = this.strikes(logicalKey, generation) + 1;
    this.bySession.set(logicalKey, { generation, failures });
    return failures;
  }

  /** The generation is consumed, so the next tick is cheap: forget the strikes. */
  onConsumed(logicalKey: string): void {
    this.bySession.delete(logicalKey);
  }

  /**
   * Has Foreman given up on this generation? Read BEFORE any evidence is gathered - a check
   * further down the tick would still pay for the work the cap exists to prevent.
   */
  gaveUp(logicalKey: string, generation: number): boolean {
    return this.strikes(logicalKey, generation) >= VERIFY_FAILURE_CAP;
  }
}

/**
 * Which generation of each logical session already logged its operator-hold skip.
 *
 * A held generation is re-decided every tick and stays armed until the operator sends a
 * release, so logging every skip would flood the log, and logging none is what left #1807's
 * stuck mission run with no trace. One line per generation sits between the two.
 *
 * Bounded by the live fleet: `retainOnly` drops every key no live session holds, and `forget`
 * drops a session's key once it is decided anything but a hold, so an entry never outlives the
 * hold it describes. In memory, like `PromptedFailureTracker`: a restarted worker logging each
 * standing hold once more is the cheap, correct answer.
 */
export class PromptedHoldLog {
  private bySession = new Map<string, number>();

  /** True exactly once per held generation: the caller logs on true. */
  shouldLog(logicalKey: string, generation: number): boolean {
    if (this.bySession.get(logicalKey) === generation) return false;
    this.bySession.set(logicalKey, generation);
    return true;
  }

  /** The session is no longer held. */
  forget(logicalKey: string): void {
    this.bySession.delete(logicalKey);
  }

  /** Drop every session that left the fleet. */
  retainOnly(liveKeys: ReadonlySet<string>): void {
    for (const key of this.bySession.keys()) if (!liveKeys.has(key)) this.bySession.delete(key);
  }

  get size(): number {
    return this.bySession.size;
  }
}
